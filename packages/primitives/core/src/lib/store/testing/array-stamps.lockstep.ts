import {
  type ArrayMarks,
  type ArrayPolicy,
  type ArraySibling,
  type ArrayStamps,
  type ArrayView,
  commitArray,
  faultOf,
  foldArrays,
  type LaidOver,
  meet,
  type Met,
  metIn,
  seenLimits,
  stampArray,
  viewArray,
  type WriteDot,
  writeStamps,
} from '../array-stamps';
import type { Hlc } from '../hlc';
import { keyedArray, positional } from '../op-sync';
import {
  BY_ID as BY_KEY,
  closed,
  type Dot,
  type Entry,
  type Env,
  get,
  isRec,
  LIMITS,
  LIST,
  LIST_KEY,
  listOf,
  type Marks,
  type Merge,
  type Mix,
  MIXES,
  type Policy,
  POSITION,
  randomSteps,
  Replica,
  type Res,
  rng,
  root,
  same,
  type Seen,
  type Shown,
  type Sib,
  type Stamps,
  type Step,
} from './array-stamps.model';

/** The model has one number for a time, the library a clock of two. */
const clockOf = (t: number): Hlc => ({ p: Math.floor(t / 3), l: t % 3 });
const dotFrom = ({ o, t, e }: Pick<Sib, 'o' | 't' | 'e'>): WriteDot => ({
  origin: o,
  hlc: clockOf(t),
  epoch: e,
});
const siblingFrom = (s: Sib): ArraySibling => ({
  ...dotFrom(s),
  value: s.value,
  prev: s.prev,
  st: s.st as unknown as ArrayStamps | undefined,
});

const BY_ID = BY_KEY as Extract<Policy, { by: 'identity' }>;
const policies = new Map<Policy, ArrayPolicy>();
const policyFrom = (policy: Policy): ArrayPolicy => {
  let out = policies.get(policy);
  if (!out) {
    const ctx = { path: LIST };
    const item = policy.by === 'identity' ? policy.item : undefined;
    const merge =
      policy.by === 'position'
        ? positional
        : keyedArray(policy.id, item && { item });
    out = {
      identity: policy.by === 'identity' ? policy.id : undefined,
      item,
      merge: (a, m, t) => merge(a, m, t, ctx),
    };
    policies.set(policy, out);
  }
  return out;
};

const viewFrom = (shown: { value: unknown; marks: unknown }): ArrayView => ({
  value: shown.value,
  marks: shown.marks as ArrayMarks,
});

/**
 * The model's replica with every decision about the array made by the library. The registers, what a
 * write cites and its epoch stay the model's: they are no part of what is compared.
 */
export class LibraryReplica extends Replica {
  /** What the library is made to get wrong, for the control. */
  static fault: ((view: ArrayView) => ArrayView) | undefined;

  protected override anew(
    ...of: ConstructorParameters<typeof Replica>
  ): Replica {
    return new LibraryReplica(...of);
  }
  override result(key: string): Res | 'delete' | undefined {
    if (key !== LIST_KEY) return super.result(key);
    const live = this.live(key);
    const [top] = live;
    if (!top || top.kind !== 'set' || !Array.isArray(top.value))
      return super.result(key);
    const arrays = live.filter(
      (s) => s.e === top.e && s.kind === 'set' && Array.isArray(s.value),
    );
    const view = foldArrays(arrays.map(siblingFrom), policyFrom(this.policy));
    const { value, marks } = LibraryReplica.fault?.(view) ?? view;
    return {
      kind: 'set',
      value,
      marks: marks as unknown as Marks,
      top,
      many: arrays.length > 1,
    };
  }
  override met(liveAt = (key: string): Sib[] => this.live(key)): Seen {
    const live = liveAt(LIST_KEY).map((s) => ({
      ...siblingFrom(s),
      kind: s.kind,
    }));
    const met = metIn(live, policyFrom(this.policy));
    for (const key of this.under(LIST_KEY))
      for (const s of liveAt(key))
        if (s.kind !== 'clear') meet(met, s.o, clockOf(s.t));
    return met as unknown as Seen;
  }
  view(): ArrayView {
    const value = this.list();
    const r = this.result(LIST_KEY);
    const laid = this.under(LIST_KEY).flatMap((key): LaidOver[] => {
      const at = this.result(key);
      const place = this.reg_(key).path.slice(LIST.length);
      return at &&
        at !== 'delete' &&
        Array.isArray(value) &&
        (place[0] as number) < value.length
        ? [{ place, dot: dotFrom(at.top) }]
        : [];
    });
    const under =
      r && r !== 'delete' && r.marks
        ? viewFrom({ value: r.value, marks: r.marks })
        : { value: listOf(this.document(LIST_KEY)) };
    return viewArray(value, under, laid, this.met() as unknown as Met);
  }
  override shown(): Shown | undefined {
    const view = this.view();
    return Array.isArray(view.value) ? (view as unknown as Shown) : undefined;
  }
  protected override marksOf(value: unknown, own: Dot): Marks {
    return stampArray(
      this.view(),
      value,
      dotFrom(own),
      policyFrom(this.policy),
    ) as unknown as Marks;
  }
  protected override sent(
    shown: { value: unknown; marks: Marks },
    own: Dot,
  ): { st?: Stamps } {
    const st = writeStamps(viewFrom(shown), dotFrom(own));
    return st ? { st: st as unknown as Stamps } : {};
  }
  protected override sentBeside(liveAt: (key: string) => Sib[]): {
    st?: Stamps;
  } {
    const met = this.met(liveAt) as unknown as Met;
    return this.sent(
      { value: undefined, marks: { seen: met } as unknown as Marks },
      { o: this.me, t: 0, e: 0 },
    );
  }
  protected override commit(
    value: unknown,
    own: Dot,
    fork: Replica,
  ): { value: unknown; marks: Marks } | undefined {
    return commitArray(
      (fork as LibraryReplica).view(),
      value,
      this.view(),
      dotFrom(own),
      policyFrom(this.policy),
      this.isCutSince(fork),
    ) as unknown as ReturnType<Replica['commit']>;
  }
}

/** The model's stamps with the clock of the library. */
const stampsFrom = (st: Stamps | undefined): ArrayStamps | undefined => {
  if (!st) return undefined;
  const { dots, seen, ...rest } = st;
  const at = (o: number, t: number) => [o, clockOf(t).p, clockOf(t).l] as const;
  return {
    ...rest,
    ...(dots && {
      dots: dots.map(([o, t, e]) =>
        e ? ([...at(o, t), e] as const) : at(o, t),
      ),
    }),
    ...(seen && {
      seen: seen.map(([o, t, lived]) =>
        lived === undefined ? at(o, t) : ([...at(o, t), lived] as const),
      ),
    }),
  };
};

const say = (what: string, a: unknown, b: unknown): string | null =>
  same(a, b)
    ? null
    : `${what}: the model ${JSON.stringify(a)}, the library ${JSON.stringify(b)}`;

const envsDiffer = (a: Env, b: Env): string | null => {
  const found = say(
    'sent',
    a.ops.map((op) => ({ ...op, st: stampsFrom(op.st) })),
    b.ops.map((op) => ({ ...op, st: op.st })),
  );
  if (found) return found;
  for (const { kind, value, e, st } of b.ops) {
    const fault = faultOf({ kind, next: value, epoch: e, st }, clockOf(b.t));
    if (fault) return `the library refuses its own write: ${fault}`;
  }
  return null;
};

/** What both show, and every stamp of it, as a next author would send it back unchanged. */
const showsDiffer = (a: Replica, b: LibraryReplica): string | null => {
  const [x, y] = [a.shown(), b.shown()];
  const found = say('shown', a.list(), b.list());
  if (found || !x || !y) return found;
  const own: Dot = { o: '~', t: 1e6, e: 1e6 };
  return say('stamps', stampsFrom(a['sent'](x, own).st), b['sent'](y, own).st);
};

type Kind = {
  readonly mix: Mix;
  /** So many writes at the start carry no stamps. */
  readonly old?: number;
};

// an array field can be anything the function makes of it: only both sides have to make the same
const sum: Merge = (a, m, t) =>
  isRec(a) && isRec(m) && isRec(t)
    ? {
        ...m,
        b: t['b'] === a['b'] ? m['b'] : t['b'],
        a: Number(m['a']) + Number(t['a']) - Number(a['a']),
      }
    : m;
const DOUBLES: typeof BY_ID = {
  by: 'identity',
  id: (row) => Number(get(row, 'id')) % 2,
};
const every = { shapes: true, forks: true, bumps: true } as const;

/** The kinds of the model, and what only this file runs: the laws of the model do not reach them. */
export const LOCKSTEP_KINDS: Readonly<Record<string, Kind>> = {
  ...Object.fromEntries(
    Object.entries(MIXES).map(([name, mix]) => [name, { mix }]),
  ),
  'a row function': { mix: { policy: { ...BY_ID, item: sum }, ...every } },
  'a row function over whole lists': {
    mix: { policy: { ...BY_ID, item: sum }, ...every, whole: true },
  },
  'rows with one key': { mix: { policy: DOUBLES, ...every } },
  'rows with one key and a row function': {
    mix: { policy: { ...DOUBLES, item: sum }, ...every },
  },
  'writes from before, by position': {
    mix: { policy: POSITION, ...every },
    old: 3,
  },
  'writes from before, by identity': {
    mix: { policy: BY_ID, ...every },
    old: 3,
  },
  'index writes over changes of shape by position': {
    mix: { policy: POSITION, ...every, index: true },
  },
  'index writes over changes of shape by identity': {
    mix: { policy: BY_ID, ...every, index: true },
  },
  'index writes in arrays within rows by position': {
    mix: { policy: POSITION, ...every, inner: true },
  },
  'index writes in arrays within rows by identity': {
    mix: { policy: BY_ID, ...every, inner: true },
  },
};

/** Many page loads that write one list: what each had met has to stay within the bound. */
export const MANY_KINDS: Readonly<Record<string, Kind>> = Object.fromEntries(
  (['here', 'away', 'two away'] as const).flatMap((many) =>
    [BY_ID, POSITION].map((policy) => [
      `many page loads, ${many}, by ${policy.by}`,
      { mix: { policy, ...every, many } },
    ]),
  ),
);

/** Runs `run` with both sides holding no more than the last `count` to go, and what went in one tick. */
export const withBound = <R>(count: number, run: () => R): R => {
  const [was, wasModel] = [{ ...seenLimits }, { ...LIMITS }];
  Object.assign(seenLimits, { count, ms: 1 });
  Object.assign(LIMITS, { count, span: 1 });
  try {
    return run();
  } finally {
    Object.assign(seenLimits, was);
    Object.assign(LIMITS, wasModel);
  }
};

type Pair = { readonly a: Replica; readonly b: LibraryReplica };
type Log = { readonly a: Entry; readonly b: Entry }[];

const pairOf = (
  me: string,
  policy: Policy,
  base: unknown,
  old = false,
): Pair => ({
  a: new Replica(me, policy, root(base), old),
  b: new LibraryReplica(me, policy, root(base), old),
});
const take = ({ a, b }: Pair, { a: x, b: y }: Log[number]): void => {
  a.ingest(x.env);
  b.ingest(y.env);
};

/** One history in both, compared after every write, fold, commit, snapshot and collection. */
export const lockstep = (
  base: unknown,
  steps: readonly Step[],
  policy: Policy,
  seed: number,
  old = 0,
): string | null => {
  const log: Log = [];
  const ofA = (): Entry[] => log.map((x) => x.a);
  for (const [n, step] of steps.entries()) {
    const own = log.flatMap((x, i) => (x.a.env.o === step.by ? [i] : []));
    const saw = closed(ofA(), [...step.saw, ...own]);
    const byFork = step.fork ? closed(ofA(), step.fork) : undefined;
    const me = pairOf(step.by, policy, base, n < old);
    saw.forEach((i) => take(me, log[i]));
    const fork = byFork && pairOf(step.by, policy, base, n < old);
    byFork?.forEach((i) => take(fork as Pair, log[i]));
    const before =
      showsDiffer(me.a, me.b) ?? (fork && showsDiffer(fork.a, fork.b));
    if (before) return `before write ${n}, ${before}`;
    const raw = step.act((fork ?? me).a.document(), 100 + n);
    const bump = !!step.bump;
    const a = me.a.write(raw, { bump, fork: fork?.a });
    const b = me.b.write(raw, { bump, fork: fork?.b });
    const found = envsDiffer(a, b) ?? showsDiffer(me.a, me.b);
    if (found) return `write ${n}, ${found}`;
    const entry = { had: saw } as unknown as Entry;
    log.push({ a: { ...entry, env: a }, b: { ...entry, env: b } });
  }
  return (
    readersDiffer(log, policy, base, seed) ?? cutDiffers(log, policy, base)
  );
};

/** Readers in an order of their own, with duplicates, snapshots and collections. */
const readersDiffer = (
  log: Log,
  policy: Policy,
  base: unknown,
  seed: number,
): string | null => {
  const r = rng(seed);
  let reader = pairOf('reader', policy, base);
  const left = [...log.keys()];
  const took: number[] = [];
  const done = new Map<string, number>();
  const feed = (k: number): string | null => {
    take(reader, log[k]);
    return showsDiffer(reader.a, reader.b);
  };
  while (left.length) {
    const x = r();
    let found: string | null = null;
    if (x < 0.15 && took.length)
      found = feed(took[Math.floor(r() * took.length)]);
    else if (x < 0.3) {
      const { a, b } = reader;
      reader = pairOf('reader', policy, base);
      reader.a.load(JSON.parse(a.save()) as never);
      reader.b.load(JSON.parse(b.save()) as never);
      found = showsDiffer(reader.a, reader.b);
    } else {
      const first = left.filter((k) =>
        left.every((j) => j >= k || log[j].a.env.o !== log[k].a.env.o),
      );
      const k = first[Math.floor(r() * first.length)];
      left.splice(left.indexOf(k), 1);
      took.push(k);
      found = feed(k);
      const { o, t } = log[k].a.env;
      done.set(o, Math.max(t, done.get(o) ?? 0));
    }
    if (found) return `a reader, ${found}`;
  }
  reader.a.settle(done);
  reader.b.settle(done);
  return showsDiffer(reader.a, reader.b);
};

/** The document started anew, and a fork from before that is committed after it. */
const cutDiffers = (log: Log, policy: Policy, base: unknown): string | null => {
  const [now, fork] = [pairOf('A', policy, base), pairOf('F', policy, base)];
  log.forEach((x, i) => {
    take(now, x);
    if (i < log.length / 2) take(fork, x);
  });
  const meant = fork.a.list();
  const cut = { a: now.a.cut('F'), b: now.b.cut('F') as LibraryReplica };
  const rows = Array.isArray(meant)
    ? meant.map((row: unknown, i) =>
        !i && isRec(row) ? { ...row, b: 900 } : row,
      )
    : [{ id: 900, a: 900 }];
  const a = cut.a.write([{ path: LIST, value: rows }], { fork: fork.a });
  const b = cut.b.write([{ path: LIST, value: rows }], { fork: fork.b });
  const found = envsDiffer(a, b) ?? showsDiffer(cut.a, cut.b);
  return found && `after a cut, ${found}`;
};

/** Histories that were red once in the model, or in the library. */
export const LOCKSTEP_PINS: readonly (readonly [string, number])[] = [
  ['commits by position', 2931],
  ['forks by position', 4803],
  ['forks by identity', 2890],
  ['index writes, overrides and commits by position', 172],
  ['index writes, overrides and commits by position', 27001],
  ['whole lists by position', 45208],
  ['whole lists by identity', 23269],
  ['whole lists by identity', 103810],
  ['whole lists by identity', 201021],
  ['a row function', 2723],
  ['rows with one key', 1237],
];

/** The first history of a kind where the two part. */
export const parted = (
  { mix, old }: Kind,
  from: number,
  to: number,
): string | null => {
  for (let seed = from; seed < to; seed++) {
    const { base, steps } = randomSteps(seed, mix);
    const found = lockstep(base, steps, mix.policy, seed, old);
    if (found) return `seed ${seed}: ${found}`;
  }
  return null;
};
