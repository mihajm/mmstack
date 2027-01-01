import { signal, untracked, type WritableSignal } from '@angular/core';
import {
  createTransaction,
  type Transaction,
} from '../../concurrent/transaction';
import { transactional } from '../../concurrent/active-transaction';
import {
  compareSiblings,
  keyedArray,
  type DotFrontier,
  type FoldFn,
  type MergeFn,
  OP_PROTO_VERSION,
  type OpEnvelope,
  type OpSync,
  opSync,
  positional,
} from '../op-sync';
import { createStoreContext, toStore } from '../store';
import { transactionHold } from '../transaction-hold';
import { type LostWrite, settledOf } from '../txn-hold-document';
import {
  ABSENT,
  type Act,
  Clock,
  type Cond,
  type Env,
  generate,
  type Kinds,
  type Rec,
  Replica,
  RULES,
  said,
  type Setup,
  shrunk,
  START,
  type Who,
  type Wrote,
  written,
} from './txn-hold.model';

// The model beside real stores, transactions and syncs over a hand-driven wire, compared after
// every act: shown, settled, each envelope, what is held back, and what is named as lost.

/**
 * A list folded from its values alone, as an app's own fold does it: its writes carry no stamps. The
 * model of the hold folds lists so, and what the hold does around them is the same. What people see
 * of a list that folds by its stamps, held or not, is in `array-stamps.*`.
 */
export const byValues =
  (merge: MergeFn): FoldFn =>
  (siblings, ctx) => {
    const [top, ...rest] = [...siblings].sort((a, b) => compareSiblings(b, a));
    if (top.kind !== 'set') return { kind: top.kind };
    const value = rest
      .filter((s) => s.kind === 'set' && s.epoch === top.epoch)
      .reduce((out, s) => merge(s.prev, out, s.value, ctx), top.value);
    return { kind: 'set', value };
  };
const LISTS = ['rows', 'n', 'tags', 'in'];
const byId = keyedArray((r) => (r as Rec)['id']);

/**
 * How a history is written. `set`, `update`: each write alone. `slice`: the writes a transaction makes
 * in a row, and its end after them, are one slice. `within`: that end is called by the updater of
 * the last of them. `raw`: a slice of writes of the signal the store is made of.
 */
export type By = 'set' | 'update' | 'slice' | 'within' | 'raw';

class Peer {
  readonly root: WritableSignal<Rec> = signal<Rec>({});
  readonly raw = transactional(this.root);
  readonly doc = toStore(this.root, createStoreContext());
  readonly sent: OpEnvelope[] = [];
  readonly lost: string[] = [];
  readonly txns = new Map<number, Transaction>();
  readonly sync: OpSync<Rec>;
  mark: DotFrontier | undefined;
  constructor(
    readonly origin: string,
    keyed: boolean,
    stamps: { at: number },
    start: OpEnvelope,
  ) {
    this.sync = opSync<Rec>(this.doc as unknown as WritableSignal<Rec>, {
      origin,
      writer: origin,
      policyVersion: 0,
      driver: () => ({ destroy: () => undefined }),
      clock: {
        next: () => ({ p: ++stamps.at, l: 0 }),
        observe: () => undefined,
      } as never,
      policies: keyed ? [{ path: 'rows', merge: byId }] : [],
      folds: LISTS.map((path) => ({
        path,
        fold: byValues(keyed && path === 'rows' ? byId : positional),
      })),
      hold: transactionHold({
        onLost: ({ places, why }) =>
          this.lost.push(...places.map(({ path }) => `${nameOf(path)} ${why}`)),
      }),
    });
    this.sync.subscribe((env) => this.sent.push(env));
    this.sync.receive(start);
  }
  txnOf(n: number): Transaction {
    const txn = this.txns.get(n) ?? createTransaction();
    this.txns.set(n, txn);
    return txn;
  }
  write(
    act: Extract<Act, { t: 'write' }>,
    by: By,
    end: () => void = () => undefined,
  ): void {
    const set = (): void => {
      const now = untracked(this.root);
      const wrote: Wrote | undefined = written(act.w)(now);
      if (!wrote) return;
      if (by === 'raw' && act.txn !== undefined) {
        this.raw.set(wrote.doc);
        return;
      }
      let node: any = this.doc;
      let value: any = wrote.doc;
      const path: (string | number)[] = [];
      for (const key of wrote.path) {
        // a key is taken out by a write of the node that had it
        if (!Object.hasOwn(value, key)) break;
        path.push(key as string);
        node = node[key];
        value = value[key];
      }
      if (by !== 'update' && by !== 'within') {
        node.set(value);
        return;
      }
      node.update((had: unknown) => {
        end();
        const again = written(act.w)(untracked(this.root));
        return again ? path.reduce((v: any, key) => v?.[key], again.doc) : had;
      });
    };
    let run = set;
    if (act.txn !== undefined) {
      const txn = this.txnOf(act.txn);
      run = () => txn.enter(set);
    }
    const { mark } = this;
    if (act.bump) {
      const inner = run;
      run = () => this.sync.override(inner);
    }
    if (act.scoped && mark) {
      const inner = run;
      run = () => this.sync.commitScope(mark, inner);
    }
    run();
  }
}

/** Where no key tells a row the model names the row or its array, as it finds it: the array counts. */
const placeOf = (at: string, isKeyed: boolean): string =>
  isKeyed ? at : at.replace(/^rows\/.*(?= )/, 'rows');
/** What is named act by act: at one end a place is told once for a reason, whatever wrote there. */
const byAct = (isKeyed: boolean) => {
  const out: string[] = [];
  let seen: number[] = [];
  return (lists: readonly (readonly string[])[]): string => {
    const now = lists.flatMap((all, i) => all.slice(seen[i] ?? 0));
    seen = lists.map((all) => all.length);
    out.push(...[...new Set(now.map((at) => placeOf(at, isKeyed)))].sort());
    return out.join('; ');
  };
};
const nameOf = (path: LostWrite['places'][number]['path']): string => {
  const end = path.findIndex((s) => typeof s === 'number');
  return path
    .slice(0, end < 0 ? path.length : end)
    .map((s) => (typeof s === 'object' ? String(s.key) : s))
    .join('/');
};

const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join()}]`;
  if (v === undefined || typeof v === 'symbol') return 'absent';
  if (typeof v !== 'object' || v === null) return JSON.stringify(v);
  return `{${Object.entries(v)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, x]) => `${k}:${canonical(x)}`)
    .join()}}`;
};
const text = (
  version: number,
  ops: readonly {
    readonly kind: string;
    readonly path: readonly unknown[];
    readonly next?: unknown;
    readonly prev?: unknown;
    readonly epoch: number;
    readonly cites: readonly string[];
  }[],
): string =>
  `${version}\n${ops
    .map(
      (o) =>
        `${o.kind} ${o.path.join('.')} ${o.kind === 'set' ? canonical(o.next) : ''} was ${canonical(o.prev)} e${o.epoch} [${[...o.cites].sort().join()}]`,
    )
    .sort()
    .join('\n')}`;
const modelText = (e: Env): string =>
  text(
    e.version,
    e.ops.map((o) => ({ ...o, cites: o.cites.map((c) => `${c.o}${c.s}`) })),
  );
const realText = (e: OpEnvelope): string =>
  text(
    e.version,
    e.ops.map((o) => ({
      kind: o.kind,
      path: o.path,
      next: (o as { next?: unknown }).next,
      prev: (o as { prev?: unknown }).prev,
      epoch: o.epoch ?? 0,
      cites: (o.cites ?? []).map((c) => `${c.origin}${c.hlc.p}`),
    })),
  );

const isOwnCiteOnly = (e: Env, real: OpEnvelope): boolean =>
  modelText({
    ...e,
    ops: e.ops.map((o) => ({
      ...o,
      cites: o.cites.filter((c) => c.o !== e.o),
    })),
  }) ===
  realText({
    ...real,
    ops: real.ops.map((o) => ({
      ...o,
      cites: o.cites?.filter((c) => c.origin !== real.origin),
    })) as OpEnvelope['ops'],
  });

/** Runs one history on both; what differed first, and after which act. */
export const lockstepOfSyncs = (
  acts: readonly Act[],
  setup: Setup,
  how: 'end' | 'abort' | 'mixed' = 'end',
  by: By = 'set',
  counts: Map<string, number> = new Map(),
): string | undefined => {
  const first = setup.start ?? START;
  const start: Env = {
    o: '0',
    s: 0,
    version: 1,
    ops: [
      { kind: 'set', path: [], next: first, prev: ABSENT, cites: [], epoch: 0 },
    ],
  };
  const names = (['A', 'B', 'C'] as const).slice(0, setup.peers ?? 2);
  const clock = new Clock();
  const stamps = { at: 0 };
  const models = names.map(
    (o) =>
      new Replica(o, RULES, setup.keyed ? { rows: 'id' } : {}, clock, start),
  );
  const peers = names.map(
    (o) =>
      new Peer(o, !!setup.keyed, stamps, {
        proto: OP_PROTO_VERSION,
        instance: '',
        origin: '0',
        writer: '0',
        version: 1,
        hlc: { p: 0, l: 0 },
        policyVersion: 0,
        ops: [{ kind: 'set', path: [], next: first, cites: [], epoch: 0 }],
      } as OpEnvelope),
  );
  const told = names.map(() => ({
    model: byAct(!!setup.keyed),
    real: byAct(!!setup.keyed),
  }));
  const marks = new Map<Who, Cond>();
  const state = new Map<number, 'open' | 'over'>();
  const passed = new Map<string, number>();
  const seen = new Map<string, number>();
  const scopedBy = new Set(
    acts.flatMap((a) => (a.t === 'write' && a.scoped ? [a.at as string] : [])),
  );
  let made = 0;
  const at = (o: string): number => names.indexOf(o as Who);
  const tick = (i: number): void => {
    models[i].tick();
    peers[i].sync.flush();
  };

  /** The transaction whose slice runs, and what the stores are to do in it. */
  let slice: { readonly txn: number; readonly does: Act[] } | undefined;
  const onStore = (p: Peer, act: Act, next?: Act): boolean => {
    const end = (e: Act): void => {
      if (e.t === 'end') p.txnOf(e.txn).clear();
      if (e.t === 'abort') p.txnOf(e.txn).restore();
    };
    const isWithin = by === 'within' && !!next && next.t !== 'write';
    if (act.t === 'write') p.write(act, by, () => isWithin && end(next));
    else end(act);
    return act.t === 'write' && isWithin;
  };
  const inSlice = (p: Peer, txn: number, does: readonly Act[]): void =>
    p.txnOf(txn).enter(() => {
      for (let k = 0; k < does.length; k++)
        if (onStore(p, does[k], does[k + 1])) k++;
    });
  const isJoined = (a: Act | undefined, txn: number): boolean =>
    (a?.t === 'write' && a.txn === txn && !!a.now && !a.scoped && !a.bump) ||
    ((a?.t === 'end' || a?.t === 'abort') && a.txn === txn);

  const play = (act: Act): void => {
    const i = at(act.at);
    const [m, p] = [models[i], peers[i]];
    if (m.destroyed && act.t !== 'take') return;
    switch (act.t) {
      case 'write': {
        if (act.txn !== undefined && (state.get(act.txn) ?? 'open') !== 'open')
          return;
        if (!act.now) tick(i);
        // a write with nothing to write is no call of the store
        if (act.now && !written(act.w)(m.shown())) return;
        let wrote: Wrote | undefined;
        m.write(
          act.txn ?? null,
          made,
          (doc) => {
            wrote = written(act.w)(doc);
            if (wrote) made++;
            // the signal does not say where in the document it is written
            if (wrote && by === 'raw' && act.txn !== undefined)
              wrote = { doc: wrote.doc, path: [] };
            return wrote;
          },
          {
            bump: act.bump,
            frontier: act.scoped ? marks.get(act.at) : undefined,
          },
        );
        if (wrote && act.txn !== undefined) state.set(act.txn, 'open');
        if (slice) {
          if (wrote) slice.does.push(act);
        } else p.write(act, by);
        break;
      }
      case 'end':
      case 'abort': {
        if (state.get(act.txn) !== 'open') return;
        state.set(act.txn, 'over');
        if (act.t === 'end') m.endWell(act.txn);
        else m.abort(act.txn);
        if (slice) slice.does.push(act);
        else onStore(p, act);
        // the sync sends what is owed as the transaction ends, the model before the next act
        m['publishOwed']();
        break;
      }
      case 'tick':
        tick(i);
        break;
      case 'mark':
        marks.set(act.at, m.capturing());
        p.mark = p.sync.captureFrontier();
        break;
      case 'destroy':
        m.destroy();
        p.sync.destroy();
        for (const t of state.keys()) if (t < 10) state.set(t, 'over');
        break;
      case 'take': {
        const from = at(act.from);
        const pair = act.from + act.at;
        const n = passed.get(pair) ?? 0;
        // what is queued is told by the next call of the sender
        if (models[from].sent[n] && !peers[from].sent[n]) tick(from);
        if (!act.now && !m.destroyed) tick(i);
        const next = models[from].sent[n];
        if (!next) return;
        passed.set(pair, n + 1);
        if (m.destroyed) return;
        m.receive(next.env);
        p.sync.receive(structuredClone(peers[from].sent[n]));
        break;
      }
      case 'hydrate': {
        const from = at(act.from);
        m.hydrate(models[from]);
        p.sync.hydrate(peers[from].sync.snapshot());
        for (const x of models) {
          const pair = x.origin + act.at;
          const known = m.numbers.get(x.origin) ?? 0;
          passed.set(pair, Math.min(passed.get(pair) ?? 0, known));
        }
      }
    }
  };
  const compare = (isTold: boolean): string | undefined => {
    for (const [i, m] of models.entries()) {
      const p = peers[i];
      const of = (what: string, a: string, b: string) =>
        a === b ? undefined : `${m.origin} ${what}\n  model ${a}\n  real  ${b}`;
      const isPending =
        !m.held.length && canonical(m.shown()) !== canonical(m.settled());
      for (let k = seen.get(m.origin) ?? 0; k < p.sent.length; k++) {
        const e = m.sent[k];
        // a commit under a frontier does not cite an own write made since, which it replaces all the
        // same: the model cites it
        if (e && scopedBy.has(m.origin) && isOwnCiteOnly(e.env, p.sent[k]))
          continue;
        const bad = of(
          'sent',
          e ? modelText(e.env) : 'nothing',
          realText(p.sent[k]),
        );
        if (bad) return bad;
      }
      seen.set(m.origin, p.sent.length);
      const bad =
        // a document whose sync is gone keeps what is held, the model drops it
        (m.destroyed
          ? undefined
          : of('shown', canonical(m.shown()), canonical(untracked(p.root)))) ??
        (isPending || m.destroyed
          ? undefined
          : of(
              'settled',
              canonical(m.settled()),
              canonical(settledOf(p.root)),
            )) ??
        (m.destroyed
          ? undefined
          : of(
              'lost',
              told[i].model(
                [m.lost, m.unmade, m.dropped].map((all) =>
                  all.flatMap((l) => l.at.map((x) => `${x} ${l.why}`)),
                ),
              ),
              told[i].real([p.lost]),
            )) ??
        of('holding', String(m.holding()), String(p.sync.holding())) ??
        (m.behind() && !p.sync.behind()
          ? `${m.origin} is behind, and the sync does not say so`
          : undefined) ??
        (isTold
          ? of('number sent', String(m.sent.length), String(p.sent.length))
          : undefined);
      if (bad) return bad;
      if (m.held.length) counts.set('held', (counts.get('held') ?? 0) + 1);
    }
    return undefined;
  };
  let n = 0;
  const step = (act: Act, joined: readonly Act[] = []): string | undefined => {
    n += 1 + joined.length;
    try {
      if (joined.length && act.t === 'write') {
        slice = { txn: act.txn as number, does: [] };
        for (const a of [act, ...joined]) play(a);
        const { txn, does } = slice;
        slice = undefined;
        if (does.length) inSlice(peers[at(act.at)], txn, does);
      } else play(act);
      const bad = compare(false);
      return bad && `act ${n} ${act.t}: ${bad}`;
    } catch (e) {
      return `act ${n} ${act.t}: ${(e as Error).stack}`;
    }
  };
  const isSliced = by === 'slice' || by === 'within' || by === 'raw';
  for (let i = 0; i < acts.length; i++) {
    const act = acts[i];
    const joined: Act[] = [];
    if (isSliced && act.t === 'write' && act.txn !== undefined)
      if (!act.scoped && !act.bump)
        while (isJoined(acts[i + 1], act.txn)) joined.push(acts[++i]);
    const bad = step(act, joined);
    if (bad) return bad;
  }
  const open = [...state].filter(([, x]) => x === 'open').map(([t]) => t);
  for (const [i, txn] of open.entries()) {
    const t = how === 'mixed' ? (i % 2 ? 'end' : 'abort') : how;
    const bad = step({ t, at: txn > 10 ? 'B' : 'A', txn });
    if (bad) return bad;
  }
  for (let again = 0; again < 3; again++)
    for (const x of names)
      for (const y of names) {
        if (x === y) continue;
        for (;;) {
          const bad = step({ t: 'tick', at: x });
          if (bad) return bad;
          if ((passed.get(x + y) ?? 0) >= models[at(x)].sent.length) break;
          const worse = step({ t: 'take', at: y, from: x });
          if (worse) return worse;
        }
      }
  return compare(true);
};

const WAYS: readonly By[] = ['set', 'update', 'slice', 'within', 'raw'];

/** Runs `n` histories of a kind, each ended in three ways: the shortest of the first that differs. */
export const differingSyncs = async (
  k: Kinds,
  n: number,
  seed: number,
): Promise<{ readonly found: string; readonly held: number }> => {
  const counts = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    // a store makes weak references, and what they are made of lives until the running job ends
    if (i % 50 === 49) await new Promise((go) => setTimeout(go));
    for (const how of ['end', 'mixed', 'abort'] as const) {
      const acts = generate(k, seed * 1e6 + i);
      const by = WAYS[i % WAYS.length];
      const run = (h: readonly Act[]) => lockstepOfSyncs(h, k.setup, how, by);
      if (!lockstepOfSyncs(acts, k.setup, how, by, counts)) continue;
      const short = shrunk(acts, (h) => run(h) !== undefined);
      return {
        found: `${how}, by ${by}: ${said(short)}\n${run(short)}`,
        held: counts.get('held') ?? 0,
      };
    }
  }
  return { found: '', held: counts.get('held') ?? 0 };
};
