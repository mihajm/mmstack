import { signal, type WritableSignal } from '@angular/core';
import type { Hlc } from '../hlc';
import { applyOps, type StoreOp } from '../op-log';
import {
  keyedArray,
  type OpEnvelope,
  type OpSync,
  opSync,
  type OpSyncCheckpoint,
  type SyncedFork,
  syncedFork,
} from '../op-sync';
import { createStoreContext, toStore } from '../store';
import type { WritableSignalStore } from '../types';
import {
  ABSENT,
  BY_ID,
  closed,
  type Entry,
  type Env,
  get,
  isRec,
  keyOf,
  LIST,
  LIST_KEY,
  listOf,
  type Mix,
  type Policy,
  POSITION,
  randomSteps,
  type Raw,
  Replica,
  rng,
  root,
  same,
  type Stamps,
  type Step,
} from './array-stamps.model';
import { LOCKSTEP_KINDS, MANY_KINDS } from './array-stamps.lockstep';

type Doc = Record<string, unknown>;

const policiesOf = (policy: Policy) => {
  if (policy.by === 'position') return [];
  const { id, item } = policy;
  const merge = item && ((a: unknown, m: unknown, t: unknown) => item(a, m, t));
  return [{ path: LIST, merge: keyedArray(id, merge && { item: merge }) }];
};

// three writes to one tick of the clock on the wall, as the model has it
const hlcOf = (t: number): Hlc => ({ p: Math.floor(t / 3), l: t % 3 });
const timeOf = ({ p, l }: Hlc): number => p * 3 + l;

/** A store with its sync, driven by the clock of the model. */
export class RealReplica {
  static fault: ((env: OpEnvelope) => OpEnvelope) | undefined;
  readonly sent: OpEnvelope[] = [];
  readonly doc: WritableSignalStore<Doc>;
  readonly sync: OpSync<Doc>;
  at = 0;
  constructor(
    readonly me: string,
    policy: Policy,
    base: unknown,
  ) {
    const source = signal<Doc>(base as Doc);
    this.doc = toStore(source, { ...createStoreContext() } as never) as never;
    this.sync = opSync<Doc>(this.doc as unknown as WritableSignal<Doc>, {
      origin: me,
      writer: me,
      policies: policiesOf(policy),
      driver: () => ({ destroy: () => undefined }),
      clock: {
        next: () => hlcOf(++this.at),
        observe: (hlc: Hlc) => void (this.at = Math.max(this.at, timeOf(hlc))),
      } as never,
    });
    this.sync.subscribe((env) =>
      this.sent.push(JSON.parse(JSON.stringify(env)) as OpEnvelope),
    );
  }
  take(env: OpEnvelope | undefined): void {
    if (!env) return;
    const given = RealReplica.fault?.(env) ?? env;
    if (env.origin === this.me) this.sync.restore([given]);
    else this.sync.receive(given);
  }
  isBeneathOverride(env: OpEnvelope | undefined): boolean {
    const op = env?.ops.find((x) => keyOf(x.path) === LIST_KEY);
    const [list] = this.sync
      .snapshot()
      .registers.filter((reg) => keyOf(reg.path) === LIST_KEY);
    return !!op && !!list?.siblings.some((s) => s.epoch > op.epoch);
  }
  root(): Doc {
    return (this.doc as unknown as () => Doc)();
  }
  list(): unknown {
    return listOf(this.root());
  }
  fork(): SyncedFork<Doc> {
    return syncedFork(
      this.sync as unknown as OpSync,
      this.doc as never,
    ) as never;
  }
}

const opOf = ({ path, value }: Raw): StoreOp =>
  value === ABSENT
    ? { kind: 'delete', path, prev: undefined }
    : { kind: 'set', path, next: value };

const changed = (doc: Doc, raw: readonly Raw[]): Doc =>
  applyOps(doc, raw.map(opOf));
const isList = ([{ path }]: readonly Raw[]): boolean =>
  keyOf(path) === LIST_KEY;

/** The stamps in words of their own: nobody promises the order of origins. */
const told = (
  st: { readonly [K in keyof Stamps]?: unknown } | undefined,
  timeOf: (at: readonly number[]) => string,
  /** How many numbers a clock takes. */
  size: number,
): unknown => {
  if (!st) return null;
  const s = st as unknown as {
    base?: string;
    origins?: string[];
    dots?: number[][];
    places?: unknown[][];
    seen?: number[][];
  };
  const name = ([o, ...at]: number[]) => `${s.origins?.[o]} ${timeOf(at)}`;
  // when it went is told by the last number, and by its lack: this very write took it away
  const metName = ([o, ...at]: number[]) =>
    `${s.origins?.[o]} ${timeOf(at.slice(0, size))} ${at[size] ?? 'now'}`;
  const names = ['own', ...(s.dots ?? []).map(name)];
  return {
    base: s.base ?? null,
    places: (s.places ?? [])
      .flatMap((list, i) => list.map((p) => `${JSON.stringify(p)} ${names[i]}`))
      .sort(),
    seen: (s.seen ?? []).map(metName).sort(),
  };
};
const modelTime = ([t, e]: readonly number[]) => `${t} ${e || 0}`;
const realTime = ([p, l, e]: readonly number[]) => `${p * 3 + l} ${e || 0}`;

const say = (what: string, a: unknown, b: unknown): string | null =>
  same(a, b)
    ? null
    : `${what}: the model ${JSON.stringify(a) ?? String(a)}, the store ${JSON.stringify(b) ?? String(b)}`;

const opsDiffer = (a: Env, b: OpEnvelope | undefined): string | null => {
  const byPath = (x: readonly { path: readonly unknown[] }[]) =>
    [...x].sort((p, q) => (String(p.path) < String(q.path) ? -1 : 1));
  const cites = (x: readonly (readonly [string, number])[]) =>
    x.map(([o, t]) => `${o} ${t}`).sort();
  return say(
    'sent',
    byPath(
      a.ops.map(({ path, kind, value, cites: c, e, st }) => ({
        path,
        kind,
        value: value ?? null,
        cites: cites(c),
        e,
        st: told(st, modelTime, 1),
      })),
    ),
    byPath(
      (b?.ops ?? []).map((op) => ({
        path: op.path,
        kind: op.kind,
        value: op.kind === 'set' ? (op.next ?? null) : null,
        cites: cites(op.cites.map((c) => [c.origin, timeOf(c.hlc)])),
        e: op.epoch,
        st: told(op.st, realTime, 2),
      })),
    ),
  );
};

const isListClear = (op: {
  readonly kind: string;
  readonly path: readonly unknown[];
}): boolean => op.kind === 'clear' && keyOf(op.path as never) === LIST_KEY;
/** The same was sent, but the list's clear tells of fewer or older writes, or was not sent. */
const clearsLess = (a: Env, b: OpEnvelope | undefined): boolean => {
  const mine = a.ops.find(isListClear);
  if (!mine || !b) return false;
  const rest = { ops: b.ops.filter((op) => !isListClear(op)) };
  const others = { ...a, ops: a.ops.filter((op) => !isListClear(op)) };
  if (opsDiffer(others, { ...b, ...rest })) return false;
  const theirs = b.ops.find(isListClear);
  if (!theirs) return true;
  const [all, some] = [
    told(mine.st, modelTime, 1),
    told(theirs.st, realTime, 2),
  ].map((st) => (st as { seen: string[] } | null)?.seen ?? []);
  return some.every((x) => {
    const [origin, time, epoch] = x.split(' ');
    return all.some((y) => {
      const [o, t, e] = y.split(' ');
      return o === origin && e === epoch && Number(time) <= Number(t);
    });
  });
};

const listsDiffer = (a: Replica, b: RealReplica): string | null => {
  const shown = [a.list(), b.list()].map((v) => (v === ABSENT ? null : v));
  return say('shown', shown[0], shown[1]);
};

type Pair = { readonly a: Replica; readonly b: RealReplica };
type Log = { readonly a: Entry; readonly b: OpEnvelope | undefined }[];

/** Everybody starts with the same document, or takes it in as a first write of somebody else. */
const FIRST = 'first';
const pairOf = (me: string, policy: Policy, base: unknown, isSent: boolean) => {
  const pair: Pair = {
    a: new Replica(me, policy, isSent ? {} : root(base)),
    b: new RealReplica(me, policy, isSent ? {} : root(base)),
  };
  if (isSent) {
    const value = root(base);
    pair.a.ingest({
      o: FIRST,
      t: 0,
      ops: [{ path: [], kind: 'set', value, cites: [], e: 0 }],
    });
    pair.b.sync.receive({
      proto: 8,
      instance: '',
      origin: FIRST,
      writer: FIRST,
      version: 1,
      hlc: { p: 0, l: 0 },
      policyVersion: 0,
      ops: [{ kind: 'set', path: [], next: value, cites: [], epoch: 0 }],
    });
  }
  return pair;
};
const take = ({ a, b }: Pair, x: Log[number]): void => {
  a.ingest(x.a.env);
  b.take(x.b);
};

const writeBoth = (
  { a, b }: Pair,
  step: Step,
  n: number,
): { env: Env; sent: OpEnvelope | undefined } => {
  const raw = step.act(a.document(), 100 + n);
  const env = a.write(raw, { bump: !!step.bump });
  b.at = env.t - 1;
  const next = changed(b.root(), raw);
  const run = (): void => {
    if (isList(raw) && !same(next, b.root())) b.doc.set(next as never);
    else
      b.sync.emitOps(
        raw
          .map(opOf)
          .map((op) =>
            op.kind === 'set' && isList(raw) ? { ...op, prev: b.list() } : op,
          ),
      );
    b.sync.flush();
  };
  if (step.bump) b.sync.override(run);
  else run();
  return { env, sent: b.sent.at(-1) };
};

/** One history on stores and in the model, compared after every write, fold, snapshot and collection. */
export const lockstepOfSyncs = (
  base: unknown,
  steps: readonly Step[],
  policy: Policy,
  seed: number,
  isSent: boolean,
): string | null => {
  const log: Log = [];
  const ofA = (): Entry[] => log.map((x) => x.a);
  for (const [n, step] of steps.entries()) {
    const own = log.flatMap((x, i) => (x.a.env.o === step.by ? [i] : []));
    const saw = closed(ofA(), [...step.saw, ...own]);
    const me = pairOf(step.by, policy, base, isSent);
    let env: Env;
    let sent: OpEnvelope | undefined;
    if (step.fork) {
      const byFork = closed(ofA(), step.fork);
      byFork.forEach((i) => take(me, log[i]));
      const fork = pairOf(step.by, policy, base, isSent).a;
      byFork.forEach((i) => fork.ingest(log[i].a.env));
      const raw = step.act(fork.document(), 100 + n);
      const frontier = me.b.sync.captureFrontier();
      const draft = me.b.fork();
      const isDraft = isList(raw);
      if (isDraft)
        draft.store.set(
          changed((draft.store as never as () => Doc)(), raw) as never,
        );
      saw.forEach((i) => byFork.has(i) || take(me, log[i]));
      const before = listsDiffer(me.a, me.b);
      if (before) return `before write ${n}, ${before}`;
      const was = listOf(fork.document());
      const [{ value }] = raw;
      if (isDraft && (same(was, value) || ![was, value].some(Array.isArray))) {
        // a fork that wrote nothing has nothing to commit, and one that only put a plain value over
        // another one holds no array: the store sends that beside what came in, as any other value
        env = { o: step.by, t: ++me.a.clock, ops: [] };
        log.push({
          a: { env, had: saw } as unknown as Entry,
          b: undefined,
        });
        continue;
      }
      env = me.a.write(raw, { bump: !!step.bump, fork });
      me.b.at = env.t - 1;
      const doc = me.b.root();
      let meant: readonly StoreOp[] = [];
      if (step.bump) me.b.sync.override(() => (meant = draft.ops()));
      else meant = draft.ops();
      const count = me.b.sent.length;
      const run = (): void => {
        if (isDraft) draft.commit();
        else
          me.b.sync.commitScope(frontier, () =>
            me.b.sync.emitOps(raw.map(opOf)),
          );
      };
      if (step.bump) me.b.sync.override(run);
      else run();
      sent = me.b.sent[count];
      // what is sent beneath an override it had not met does not show
      if (isDraft && !me.b.isBeneathOverride(sent)) {
        const said = say(
          'what a commit would change',
          me.b.list(),
          listOf(applyOps(doc, meant)),
        );
        if (said) return `write ${n}, ${said}`;
      }
    } else {
      saw.forEach((i) => take(me, log[i]));
      const before = listsDiffer(me.a, me.b);
      if (before) return `before write ${n}, ${before}`;
      ({ env, sent } = writeBoth(me, step, n));
    }
    // a scope that had met only a clear, beside a value it had not met, clears it once more: the store
    // asks what all live writes show. It changes nothing, but what follows is another history
    const isClear = (op: { kind: string }): boolean => op.kind === 'clear';
    if (
      step.fork &&
      !env.ops.some(isClear) &&
      sent?.ops.some((op) => isClear(op) && keyOf(op.path) === LIST_KEY)
    )
      return null;
    // a scope clears what it replaces. The store names what is still live of what its frontier had met,
    // the model all of it. What is not named lies under a later write of its own author, or under an
    // override: the documents are the same, but what follows is another history
    if (step.fork && clearsLess(env, sent) && opsDiffer(env, sent))
      return listsDiffer(me.a, me.b);
    const found = opsDiffer(env, sent) ?? listsDiffer(me.a, me.b);
    if (found) return `write ${n}, ${found}`;
    // each store of an origin counts from what it restored, so the numbers go on by themselves
    log.push({ a: { env, had: saw } as unknown as Entry, b: sent });
  }
  return (
    readersDiffer(log, policy, base, seed, isSent) ??
    cutDiffers(log, policy, base, isSent)
  );
};

const readersDiffer = (
  log: Log,
  policy: Policy,
  base: unknown,
  seed: number,
  isSent: boolean,
): string | null => {
  const r = rng(seed);
  let reader = pairOf('reader', policy, base, isSent);
  const left = [...log.keys()];
  const took: number[] = [];
  const done = new Map<string, number>();
  while (left.length) {
    const x = r();
    if (x < 0.15 && took.length)
      take(reader, log[took[Math.floor(r() * took.length)]]);
    else if (x < 0.3) {
      const { a, b } = reader;
      const next = {
        a: new Replica('reader', policy, isSent ? {} : root(base)),
        b: new RealReplica('reader', policy, {}),
      };
      next.a.load(JSON.parse(a.save()) as never);
      next.b.sync.hydrate(
        JSON.parse(JSON.stringify(b.sync.snapshot())) as OpSyncCheckpoint<Doc>,
      );
      reader = next;
    } else {
      const first = left.filter((k) =>
        left.every((j) => j >= k || log[j].a.env.o !== log[k].a.env.o),
      );
      const k = first[Math.floor(r() * first.length)];
      left.splice(left.indexOf(k), 1);
      took.push(k);
      take(reader, log[k]);
      const { o, t } = log[k].a.env;
      done.set(o, Math.max(t, done.get(o) ?? 0));
    }
    const found = listsDiffer(reader.a, reader.b);
    if (found) return `a reader, ${found}`;
  }
  reader.a.settle(done);
  reader.b.sync.settle(
    Object.fromEntries([...done].map(([o, p]) => [o, hlcOf(p)])),
  );
  const found = listsDiffer(reader.a, reader.b);
  if (found) return `collected, ${found}`;
  const edit: Step = {
    by: 'reader',
    saw: [],
    act: (doc) => {
      const rows = listOf(doc);
      return [
        {
          path: LIST,
          value: Array.isArray(rows)
            ? rows.map((v, i) => (!i && isRec(v) ? { ...v, a: 800 } : v))
            : [],
        },
      ];
    },
  };
  const { env, sent } = writeBoth(reader, edit, 0);
  const last = opsDiffer(env, sent);
  return last && `the reader writes, ${last}`;
};

/** The document started anew, and a fork from before that is committed after it. */
const cutDiffers = (
  log: Log,
  policy: Policy,
  base: unknown,
  isSent: boolean,
): string | null => {
  const now = pairOf('A', policy, base, isSent);
  const mine = pairOf('F', policy, base, isSent);
  log.forEach((x) => take(now, x));
  log.slice(0, Math.floor(log.length / 2)).forEach((x) => take(mine, x));
  const meant = mine.a.list();
  const rows = Array.isArray(meant)
    ? meant.map((row: unknown, i) =>
        !i && isRec(row) ? { ...row, b: 900 } : row,
      )
    : [{ id: 900, a: 900 }];
  // a fork that wrote nothing has nothing to commit
  if (same(rows, meant)) return null;
  const raw: Raw[] = [{ path: LIST, value: rows }];
  const draft = mine.b.fork();
  draft.store.set(changed(mine.b.root(), raw) as never);
  const cut = now.a.cut('F');
  const value = JSON.parse(JSON.stringify(now.b.root())) as Doc;
  const hlc = hlcOf(now.a.clock + 1);
  mine.b.sync.hydrate({
    proto: 8,
    root: value,
    registers: [
      {
        path: [],
        siblings: [
          { kind: 'set', value, writer: 'A', origin: 'A', hlc, epoch: 0 },
        ],
        water: {},
      },
    ],
    wm: {},
  });
  if (!isRec(get(value, 'box'))) return null;
  const a = cut.write(raw, { fork: mine.a });
  mine.b.at = a.t - 1;
  const count = mine.b.sent.length;
  draft.commit();
  const found = opsDiffer(a, mine.b.sent[count]) ?? listsDiffer(cut, mine.b);
  return found && `after a cut, ${found}`;
};

/** Lists of plain values, which the model has no kind for. */
const plainSteps = (seed: number): { base: number[]; steps: Step[] } => {
  const r = rng(seed);
  const int = (n: number): number => Math.floor(r() * n);
  const act = (): Step['act'] => {
    const [x, slot] = [r(), int(4)];
    return (doc, n) => {
      const shown = listOf(doc);
      const rows: unknown[] = Array.isArray(shown) ? [...shown] : [];
      const i = rows.length ? slot % rows.length : 0;
      if (x < 0.5) rows[i] = n;
      else if (x < 0.7) rows.splice(slot, 0, n);
      else if (x < 0.85) rows.splice(i, 1);
      else rows.unshift(...rows.splice(i));
      return [{ path: LIST, value: rows }];
    };
  };
  const steps = Array.from({ length: 4 + int(6) }, (_, k): Step => {
    const saw = Array.from({ length: k }, (_, i) => i).filter(() => r() < 0.4);
    return {
      by: 'ABCD'[int(4)],
      saw,
      act: act(),
      bump: r() < 0.1,
      ...(r() < 0.3 ? { fork: saw.filter(() => r() < 0.5) } : {}),
    };
  });
  return { base: [1, 2, 3].slice(0, 2 + int(2)), steps };
};

/** The kinds a store can be asked for: it has no mode in which it writes as protocol 7 did. */
export const SYNC_KINDS: Readonly<
  Record<string, { readonly mix: Mix; readonly isPlain?: boolean }>
> = {
  ...Object.fromEntries(
    Object.entries({ ...LOCKSTEP_KINDS, ...MANY_KINDS }).filter(
      ([, kind]) => !kind.old,
    ),
  ),
  'plain values by position': { mix: { policy: POSITION }, isPlain: true },
  'plain values by themselves as keys': {
    mix: { policy: BY_ID },
    isPlain: true,
  },
};

/** The first history of a kind where a store and the model part. */
export const syncsPart = (
  name: string,
  from: number,
  to: number,
): string | null => {
  const { mix, isPlain } = SYNC_KINDS[name];
  for (let seed = from; seed < to; seed++) {
    const { base, steps } = isPlain ? plainSteps(seed) : randomSteps(seed, mix);
    const isSent = seed % 2 === 1;
    const found = lockstepOfSyncs(base, steps, mix.policy, seed, isSent);
    if (found) return `seed ${seed}: ${found}`;
  }
  return null;
};
