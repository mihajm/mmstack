import { untracked, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createTransaction } from '../concurrent/transaction';
import {
  forkStore,
  merge3,
  type Fork,
  type ForkStoreOptions,
  type ReconcileFn,
} from './fork-store';
import { createHlcClock } from './hlc';
import { applyOps, type StoreOp } from './op-log';
import {
  opSync,
  syncedFork,
  type OpEnvelope,
  type OpSync,
  type SyncedFork,
} from './op-sync';
import { transactionHold } from './transaction-hold';
import { extendStore, store } from './store';
import type { WritableSignalStore } from './types';

vi.setConfig({ testTimeout: 120_000 });

// The checks of `fork-intent.model.spec.ts`, pointed at the real `forkStore` and `syncedFork`.
//
// A history is a list of acts: a write to the fork, a change of the base, a read, a discard, a
// commit, a rebase, a transaction around some of them. It is played on a real base with a real
// fork over it. The model's own rule functions (`shows`, `written`, `rebased`) are copied here and
// follow the same history: they hold the edits a fork should hold, and say over the real base what
// the fork should show.
//
// Checked over random histories:
//   the rules  what the fork shows is the base with the edits written in, with a read after every
//              act and with only the reads a history holds. It is how the checks on the edits
//              themselves (W2, W4, W5, W6, W10, W12, W16, W17) are seen from outside
//   W1   reads added anywhere change no value
//   W3   after a commit that returned the fork is a fresh fork over the same base, whatever follows
//   W7   a rebase changes nothing the fork shows, the order of keys included
//   W9   a write is read back
//   W11  a write of one key moves no key
//   W13  a transaction that aborts puts the edits back; the base is as before but for what another
//        hand wrote, and nothing was sent
//   W14  what a commit sends is the difference between the base and what the fork showed, values
//        included, in one envelope, and none when there is no difference
//   W15  a transaction that ends well leaves what the same acts leave without it
//   W18  what no edit touches is the base's own object
//   W19  the keys the base and the fork both hold stand in the base's order, the fork's own after them
// and the histories the model pins, by name, with the values the rules give.
//
// A fork's edits cannot be read from outside, so each check goes by values: what the fork shows
// then, and after the base has changed again.
//
// There are three setups. `forkStore` is a fork of a plain store. The two others are a
// `syncedFork` of a replica in step with a peer; they differ in who changes the base, the peer or
// the replica itself.
//
// A scenario listed in `RED` is one the code does not meet yet: it runs under `it.fails`, so the
// file is green while the defect stands and turns red when the defect is fixed. Fixing one means
// removing its name from `RED`. A name stands for the scenario on every setup it runs on. A check
// over random histories is listed as a whole; the smallest histories that break it are scenarios of
// their own.
//
// NON-COVERAGE: what the model lists, and here also
//   - a commit whose call raises: at the opening, at the closing take-up, or in a subscriber, and a
//     subscriber that writes the fork as the commit is told: in `fork-store.synced.spec.ts`, by
//     example. Here "a commit that was not taken loses nothing" is checked for a base that drops
//     the write
//   - a rebase of a plain `forkStore`: it has none
//   - W2 as two worlds, one with a base moved under an edit: the comparison with the rules sees it
//   - a base that drops a write, a reconcile function of its own, `'coarse'`, and the siblings a
//     commit leaves: in scenarios, in no random history
//   - an edit at the root path but for one scenario, a transaction inside a transaction, a
//     mutable base, reactivity
//   - another hand's write on the replica itself while a transaction is open: what the fork shows is
//     checked, not when that write is sent
//   - two transactions on one fork, where the second commits what the first wrote and both abort, the
//     first one first: in `concurrent/transaction-order.spec.ts`, by example
//   - a peer's write after a commit in a transaction that ends well, beside the same acts without the
//     transaction: the peer has not seen the commit in the one and has in the other

// ── values, as in the model ─────────────────────────────────────────────────

type Val = number | readonly number[] | Rec;
interface Rec {
  readonly [key: string]: Val;
}
const ABSENT = Symbol('absent');
type Slot = Val | typeof ABSENT;
type Path = readonly string[];

const isArr = (v: Slot): v is readonly number[] => Array.isArray(v);
const isRec = (v: Slot): v is Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const same = (a: Slot, b: Slot): boolean => {
  if (a === b) return true;
  if (isArr(a) || isArr(b))
    return (
      isArr(a) &&
      isArr(b) &&
      a.length === b.length &&
      a.every((x, i) => x === b[i])
    );
  if (!isRec(a) || !isRec(b)) return false;
  const ka = Object.keys(a);
  return (
    ka.length === Object.keys(b).length &&
    ka.every((k) => Object.hasOwn(b, k) && same(a[k], b[k]))
  );
};

const slot = (r: Rec, key: string): Slot =>
  Object.hasOwn(r, key) ? r[key] : ABSENT;

const at = (root: Slot, path: Path): Slot => {
  let cur = root;
  for (const key of path) {
    if (!isRec(cur)) return ABSENT;
    cur = slot(cur, key);
  }
  return cur;
};

/** Every step of the path above its last key is a plain record. */
const reaches = (root: Rec, path: Path): boolean =>
  path.every((_, i) => isRec(at(root, path.slice(0, i))));

/** The record with one path written; the record itself when that changes nothing. */
const put = (node: Rec, path: Path, to: Slot): Rec => {
  const [key, ...rest] = path;
  const cur = slot(node, key);
  const next = rest.length ? put(cur as Rec, rest, to) : to;
  if (next === cur || (!rest.length && same(cur, next))) return node;
  if (next === ABSENT) {
    const { [key]: _gone, ...others } = node;
    return others;
  }
  return { ...node, [key]: next };
};

/** The keys of every record, in their order, values left out. */
const order = (v: Slot): string =>
  isRec(v) ? `{${Object.keys(v).map((k) => k + order(v[k]))}}` : '';

type Diff = { readonly path: Path; readonly to: Slot };

const diff = (a: Slot, b: Slot, path: Path = []): Diff[] => {
  if (same(a, b)) return [];
  if (!isRec(a) || !isRec(b)) return [{ path, to: b }];
  return [...new Set([...Object.keys(b), ...Object.keys(a)])].flatMap((k) =>
    diff(slot(a, k), slot(b, k), [...path, k]),
  );
};

/** `value` with the keys it shares with `base` in the base's order, and its other keys after. */
const inBaseOrder = (base: Slot, value: Slot): Slot => {
  if (value === base || !isRec(base) || !isRec(value)) return value;
  const keys = [
    ...Object.keys(base).filter((k) => Object.hasOwn(value, k)),
    ...Object.keys(value).filter((k) => !Object.hasOwn(base, k)),
  ];
  const out: Record<string, Val> = {};
  let changed = false;
  for (const k of keys) {
    const child = inBaseOrder(slot(base, k), value[k]) as Val;
    if (child !== value[k]) changed = true;
    out[k] = child;
  }
  const had = Object.keys(value);
  return changed || Object.keys(out).some((k, i) => k !== had[i]) ? out : value;
};

const isIndex = (key: string): boolean => /^(0|[1-9]\d*)$/.test(key);

/** W19, without `inBaseOrder`. A key that is a whole number is left aside: the language places it. */
const inOrder = (base: Slot, value: Slot): boolean => {
  if (!isRec(base) || !isRec(value)) return true;
  const named = Object.keys(value).filter((k) => !isIndex(k));
  const shared = named.filter((k) => Object.hasOwn(base, k));
  const want = Object.keys(base).filter(
    (k) => !isIndex(k) && Object.hasOwn(value, k),
  );
  return (
    shared.every((k, i) => k === want[i] && k === named[i]) &&
    Object.keys(value).every((k) => inOrder(slot(base, k), value[k]))
  );
};

const text = (v: Slot): string => (v === ABSENT ? 'absent' : JSON.stringify(v));

const eq = (p: Path, q: Path): boolean =>
  p.length === q.length && p.every((k, i) => k === q[i]);
/** `p` lies strictly under `q`. */
const under = (p: Path, q: Path): boolean =>
  p.length > q.length && q.every((k, i) => k === p[i]);
const meets = (p: Path, q: Path): boolean =>
  eq(p, q) || under(p, q) || under(q, p);

// ── the rules, as in the model ──────────────────────────────────────────────

type Edit = { readonly path: Path; readonly next: Slot };

/** The base with every edit that applies written in, in the base's order. */
const shows = (base: Rec, edits: readonly Edit[]): Rec =>
  inBaseOrder(
    base,
    edits.reduce(
      (value, e) =>
        reaches(base, e.path) ? put(value, e.path, e.next) : value,
      base,
    ),
  ) as Rec;

/** What a write leaves, from what the fork showed and what was written. */
const written = (edits: readonly Edit[], showed: Rec, wrote: Rec): Edit[] => {
  let out = [...edits];
  for (const d of diff(showed, wrote)) {
    const here = out.find((e) => eq(e.path, d.path));
    const above = out.find((e) => under(d.path, e.path));
    const touched: Edit =
      !here && above
        ? {
            path: above.path,
            next: put(above.next as Rec, d.path.slice(above.path.length), d.to),
          }
        : { path: d.path, next: d.to };
    // the touched edit stands where the first edit it replaces stood, so no key moves
    let placed = false;
    const next: Edit[] = [];
    for (const e of out) {
      if (e !== here && e !== above && !under(e.path, d.path)) next.push(e);
      else if (!placed) {
        next.push(touched);
        placed = true;
      }
    }
    if (!placed) next.push(touched);
    out = next;
  }
  return out;
};

/** After a rebase the fork holds what it shows against the base, and nothing else. */
const rebased = (base: Rec, edits: readonly Edit[]): Edit[] =>
  diff(base, shows(base, edits)).map((d) => ({
    path: d.path,
    next: d.to,
  }));

// ── the real base and the real fork ─────────────────────────────────────────

const PLAIN = 'forkStore';
const PEER = 'syncedFork, a peer changes the base';
const OWN = 'syncedFork, its own replica changes the base';
type Setup = typeof PLAIN | typeof PEER | typeof OWN;
const EVERY: readonly Setup[] = [PLAIN, PEER, OWN];
const BOTH: readonly Setup[] = [PLAIN, PEER];
const SYNCED: readonly Setup[] = [PEER, OWN];

type Base = WritableSignalStore<Rec>;
/** A write through the node at the path, as a control does, or of the whole value. */
type Door = 'node' | 'whole';

const makeStore = (value: Rec): Base =>
  TestBed.runInInjectionContext(() => store<Rec>(value));

/** A base whose set keeps every key it has: a commit that removes one is taken in part. */
const keepsKeys = ({ own, ...rest }: Rec): Base =>
  extendStore(makeStore(rest), { own }) as unknown as Base;

/** A base that calls 0 and 1 equal: a set from the one to the other is dropped. */
const dropsOne = (value: Rec): Base => {
  const blur = (v: Rec): string => text(v).replaceAll('1', '0');
  return TestBed.runInInjectionContext(() =>
    store<Rec>(value, { equal: (a, b) => blur(a) === blur(b) }),
  );
};

const nodeAt = (root: Base, path: Path): WritableSignal<Val> =>
  path.reduce<unknown>(
    (node, key) => (node as Record<string, unknown>)[key],
    root,
  ) as WritableSignal<Val>;

const writeTo = (target: Base, path: Path, to: Slot, door: Door): void => {
  if (to !== ABSENT && door === 'node') nodeAt(target, path).set(to);
  else target.set(put(untracked(target), path, to));
};

type Replica = {
  readonly doc: Base;
  readonly sync: OpSync;
  readonly out: OpEnvelope[];
};
// whether the scenarios run on a sync that keeps the writes of a transaction back
let isHeld = false;

const replica = (origin: string, doc: Base): Replica => {
  const sync = opSync(doc, {
    hold: isHeld && transactionHold(),
    writer: `${origin}-writer`,
    origin,
    clock: createHlcClock(() => 1),
    driver: () => ({ destroy: () => undefined }),
  }) as OpSync;
  const out: OpEnvelope[] = [];
  sync.subscribe((env) => out.push(env));
  return { doc, sync, out };
};

type Real = {
  readonly base: () => Rec;
  readonly shown: () => Rec;
  readonly write: (path: Path, to: Slot, door: Door) => void;
  /** Another hand writes the base. `wins`: a peer writes it so that a concurrent commit loses. */
  readonly change: (path: Path, to: Slot, wins?: boolean) => void;
  readonly commit: () => void;
  readonly discard: () => void;
  readonly rebase: () => void;
  readonly ops: () => StoreOp[];
  /** Puts a new fork over the same base in the place of the used one. */
  readonly renew: () => void;
  readonly settle: () => void;
  /** Every envelope the replica has sent. */
  readonly sent: readonly OpEnvelope[];
  /** The replica's own number: how many envelopes it has stamped. */
  readonly number: () => number;
  /** Who holds a live write at a path. */
  readonly writers: (path: Path) => string[];
  /** A write of the replica's own that it has not taken up yet. */
  readonly pending: (path: Path, to: Slot) => void;
  readonly subscribe: (told: () => void) => void;
};

const open = (
  setup: Setup,
  value: Rec,
  opt?: ForkStoreOptions<Rec>,
  make: (value: Rec) => Base = makeStore,
): Real => {
  const doc = make(value);
  if (setup === PLAIN) {
    let fork: Fork<Rec> = forkStore(doc, opt);
    return {
      base: () => untracked(doc),
      shown: () => untracked(fork.store),
      write: (path, to, door) => writeTo(fork.store, path, to, door),
      change: (path, to) => writeTo(doc, path, to, 'whole'),
      commit: () => fork.commit(),
      discard: () => fork.discard(),
      rebase: () => {
        throw new Error('a plain fork has no rebase');
      },
      ops: () => fork.ops(),
      renew: () => {
        fork = forkStore(doc, opt);
      },
      settle: () => undefined,
      sent: [],
      number: () => 0,
      writers: () => [],
      pending: (path, to) => writeTo(doc, path, to, 'whole'),
      subscribe: () => undefined,
    };
  }
  const mine = replica('me', doc);
  const peer = replica('peer', makeStore(value));
  let toPeer = 0;
  let toMine = 0;
  const exchange = (): void => {
    mine.sync.flush();
    peer.sync.flush();
    while (toPeer < mine.out.length) peer.sync.receive(mine.out[toPeer++]);
    while (toMine < peer.out.length) mine.sync.receive(peer.out[toMine++]);
  };
  mine.sync.seed();
  exchange();
  let fork: SyncedFork<Rec> = syncedFork(mine.sync, mine.doc, opt);
  return {
    base: () => untracked(mine.doc),
    shown: () => untracked(fork.store),
    write: (path, to, door) => writeTo(fork.store, path, to, door),
    change: (path, to, wins) => {
      exchange();
      const by = setup === PEER ? peer : mine;
      if (!reaches(untracked(by.doc), path)) return;
      const write = (): void => writeTo(by.doc, path, to, 'whole');
      if (wins) by.sync.override(write);
      else write();
      exchange();
    },
    commit: () => fork.commit(),
    discard: () => fork.discard(),
    rebase: () => fork.rebase(),
    ops: () => fork.ops(),
    renew: () => {
      fork = syncedFork(mine.sync, mine.doc, opt);
    },
    settle: () => mine.sync.flush(),
    sent: mine.out,
    number: () => mine.sync.watermark()['me'] ?? 0,
    writers: (path) =>
      mine.sync
        .liveAt(path)
        .map((s) => s.origin)
        .sort(),
    pending: (path, to) => writeTo(doc, path, to, 'whole'),
    subscribe: (told) => {
      mine.sync.subscribe(told);
    },
  };
};

// ── histories ───────────────────────────────────────────────────────────────

type Act =
  | { readonly t: 'write'; readonly path: Path; readonly to: Slot }
  | {
      readonly t: 'base';
      readonly path: Path;
      readonly to: Slot;
      /** A peer's write that a concurrent commit loses to. */
      readonly wins?: boolean;
    }
  | { readonly t: 'read' }
  | { readonly t: 'discard' }
  | { readonly t: 'rebase' }
  | { readonly t: 'commit' }
  | {
      readonly t: 'txn';
      readonly acts: readonly Act[];
      readonly abort: boolean;
      /** The acts between two writes of another hand share one slice, or each has its own. */
      readonly together?: boolean;
    };

const say = (act: Act): string =>
  act.t === 'write' || act.t === 'base'
    ? `${act.t} ${act.path.join('.')} = ${text(act.to)}${act.t === 'base' && act.wins ? ' (wins)' : ''}`
    : act.t === 'txn'
      ? `transaction that ${act.abort ? 'aborts' : 'ends well'}${act.together ? ', in one slice' : ''} [${act.acts.map(say).join('; ')}]`
      : act.t;

type World = {
  readonly real: Real;
  /** What the fork should hold by the rules. */
  edits: readonly Edit[];
  /** The value the last write wrote, over what the real fork showed. */
  wrote?: { readonly from: Rec; readonly to: Rec };
  /** Hears each act inside a transaction, with the base before and after it. */
  inside?: (act: Act, before: Rec, after: Rec) => void;
};

const world = (
  setup: Setup,
  value: Rec = START,
  opt?: ForkStoreOptions<Rec>,
  make?: (value: Rec) => Base,
): World => ({ real: open(setup, value, opt, make), edits: [] });

const perform = (w: World, act: Act, door: Door): void => {
  const { real } = w;
  if (act.t === 'read') real.shown();
  else if (act.t === 'write') {
    const showed = shows(real.base(), w.edits);
    if (reaches(showed, act.path))
      w.edits = written(w.edits, showed, put(showed, act.path, act.to));
    const from = real.shown();
    if (!reaches(from, act.path)) return;
    w.wrote = { from, to: put(from, act.path, act.to) };
    real.write(act.path, act.to, door);
  } else if (act.t === 'base') {
    if (reaches(real.base(), act.path)) real.change(act.path, act.to, act.wins);
  } else if (act.t === 'discard') {
    real.discard();
    w.edits = [];
  } else if (act.t === 'rebase') {
    real.rebase();
    w.edits = rebased(real.base(), w.edits);
  } else if (act.t === 'commit') {
    real.commit();
    w.edits = [];
  } else {
    const then = w.edits;
    const tx = createTransaction();
    // another hand's write is not the transaction's: it lands between two of its slices
    const run = (inner: Act): void => {
      const before = real.base();
      perform(w, inner, door);
      w.inside?.(inner, before, real.base());
    };
    let slice: Act[] = [];
    const enter = (): void => {
      const acts = slice;
      slice = [];
      if (acts.length) tx.enter(() => acts.forEach(run));
    };
    for (const inner of act.acts) {
      if (inner.t === 'base') {
        enter();
        run(inner);
        continue;
      }
      slice.push(inner);
      if (!act.together) enter();
    }
    enter();
    if (act.abort) {
      tx.restore();
      w.edits = then;
    } else tx.clear();
    real.settle();
  }
};

const play = (w: World, acts: readonly Act[], door: Door = 'node'): World => {
  for (const act of acts) perform(w, act, door);
  return w;
};

/** What the fork shows after a history that holds no read but its own. */
const ends = (setup: Setup, acts: readonly Act[]): Rec =>
  play(world(setup), acts).real.shown();

/** What the fork shows after each act. */
const values = (setup: Setup, acts: readonly Act[]): Rec[] => {
  const w = world(setup);
  return acts.map((act) => {
    perform(w, act, 'node');
    return w.real.shown();
  });
};

// ── generators, as in the model ─────────────────────────────────────────────

const random = (seed: number): (() => number) => {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 16), 0x85ebca6b);
    t = Math.imul(t ^ (t >>> 13), 0xc2b2ae35);
    return ((t ^ (t >>> 16)) >>> 0) / 4294967296;
  };
};

const START: Rec = { x: 0, k: { z: 0, w: 0, m: { p: 0 } } };
const PATHS: readonly Path[] = [
  ['x'],
  ['k'],
  ['k', 'z'],
  ['k', 'w'],
  ['k', 'm'],
  ['k', 'm', 'p'],
  ['k', 'e'],
  ['q'],
];
const VALUES: readonly Slot[] = [
  0,
  1,
  2,
  ABSENT,
  { z: 1 },
  { z: 0, w: 0, m: { p: 0 } },
  { z: 0, w: 0, m: { p: 1 } },
  { m: { p: 0 }, w: 0, z: 0 },
  { w: 1, z: 0 },
  { p: 1 },
  {},
  [1],
  [2],
  [1, 2],
  [2, 1],
];

type Mix = {
  readonly reads?: boolean;
  readonly commits?: boolean;
  readonly rebases?: boolean;
  readonly transactions?: boolean;
};

const generator = (seed: number, setup: Setup, mix: Mix) => {
  const rnd = random(seed);
  const pick = <X>(xs: readonly X[]): X => xs[Math.floor(rnd() * xs.length)];
  const rebases = mix.rebases && setup !== PLAIN;
  const write = (): Act => ({
    t: 'write',
    path: pick(PATHS),
    to: pick(VALUES),
  });
  const base = (): Act => ({
    t: 'base',
    path: pick(PATHS),
    to: pick(VALUES),
    ...(setup === PEER && rnd() < 0.2 ? { wins: true } : {}),
  });
  const transaction = (abort: boolean): Act => {
    const together = rnd() < 0.5;
    if (mix.commits && rnd() < 0.2) {
      // two commits at one path and then another hand there, which chance seldom makes
      const path = pick(PATHS);
      const first = pick(VALUES);
      return {
        t: 'txn',
        acts: [
          { t: 'write', path, to: first },
          { t: 'commit' },
          { t: 'write', path, to: pick(VALUES) },
          { t: 'commit' },
          { t: 'base', path, to: rnd() < 0.6 ? first : pick(VALUES) },
        ],
        abort,
        together,
      };
    }
    return {
      t: 'txn',
      acts: Array.from({ length: 1 + Math.floor(rnd() * 4) }, (): Act => {
        const kind = rnd();
        if (kind < 0.45) return write();
        if (kind < 0.6) return base();
        if (kind < 0.8) return mix.commits ? { t: 'commit' } : write();
        if (kind < 0.87) return { t: 'read' };
        if (kind < 0.94) return rebases ? { t: 'rebase' } : write();
        return { t: 'discard' };
      }),
      abort,
      together,
    };
  };
  // a kind the mix leaves out is a write
  const act = (): Act => {
    const roll = rnd();
    if (roll < 0.4) return write();
    if (roll < 0.75) return base();
    if (roll < 0.83) return mix.reads ? { t: 'read' } : write();
    if (roll < 0.9) return mix.commits ? { t: 'commit' } : write();
    if (roll < 0.94) return rebases ? { t: 'rebase' } : write();
    if (roll < 0.96) return { t: 'discard' };
    return mix.transactions ? transaction(rnd() < 0.6) : write();
  };
  return { rnd, write, base, transaction, act };
};

type History = (seed: number, setup: Setup) => Act[];
const histories =
  (length: number, mix: Mix): History =>
  (seed, setup) => {
    const g = generator(seed, setup, mix);
    return Array.from({ length }, g.act);
  };

const ALL: Mix = {
  reads: true,
  commits: true,
  rebases: true,
  transactions: true,
};

/** Plays a history and says what is wrong, or nothing. */
type Probe = (
  setup: Setup,
  acts: readonly Act[],
  door: Door,
) => string | undefined;

/** The history with one act left out, at every place, a transaction's own acts included. */
const shorter = (acts: readonly Act[]): (readonly Act[])[] =>
  acts.flatMap((act, i) => {
    const rest = (instead: readonly Act[]): readonly Act[] => [
      ...acts.slice(0, i),
      ...instead,
      ...acts.slice(i + 1),
    ];
    return act.t === 'txn'
      ? [
          rest([]),
          rest(act.acts),
          ...shorter(act.acts)
            .filter((inner) => inner.length > 0)
            .map((inner) => rest([{ ...act, acts: inner }])),
        ]
      : [rest([])];
  });

/** The first random history a probe finds wrong, made as short as it goes. */
const search = (
  setup: Setup,
  runs: number,
  history: History,
  probe: Probe,
): string | undefined => {
  for (let seed = 1; seed <= runs; seed++) {
    const door: Door = seed % 2 ? 'node' : 'whole';
    let acts: readonly Act[] = history(seed, setup);
    let wrong = probe(setup, acts, door);
    if (wrong === undefined) continue;
    for (let found = true; found;) {
      found = false;
      for (const candidate of shorter(acts)) {
        const still = probe(setup, candidate, door);
        if (still === undefined) continue;
        acts = candidate;
        wrong = still;
        found = true;
        break;
      }
    }
    return `seed ${seed}, ${door}: ${acts.map(say).join('; ')} | ${wrong}`;
  }
  return undefined;
};

const differs = (what: string, is: Slot, rules: Slot): string | undefined =>
  same(is, rules) ? undefined : `${what}: ${text(is)}, expected ${text(rules)}`;

const againstRules = (w: World): string | undefined =>
  differs('the fork shows', w.real.shown(), shows(w.real.base(), w.edits));

/** The rules, with a read after every act. */
const readEverywhere: Probe = (setup, acts, door) => {
  const w = world(setup);
  for (const act of acts) {
    perform(w, act, door);
    const wrong = againstRules(w);
    if (wrong) return wrong;
  }
  return undefined;
};

/** The rules, compared where the history reads the fork anyway, and at its end. */
const readNowhere: Probe = (setup, acts, door) => {
  const w = world(setup);
  for (const act of acts) {
    perform(w, act, door);
    if (act.t !== 'read' && act.t !== 'write' && act.t !== 'discard') continue;
    const wrong = againstRules(w);
    if (wrong) return wrong;
  }
  return againstRules(w);
};

/** W1. */
const readsMatter: Probe = (setup, acts, door) => {
  const plain = play(world(setup), acts, door);
  const read = play(
    world(setup),
    acts.flatMap((act): Act[] => [act, { t: 'read' }]),
    door,
  );
  return differs(
    'with reads the fork shows',
    read.real.shown(),
    plain.real.shown(),
  );
};

/** W3: from the first commit on, beside a world that puts a new fork there. */
const freshAfterCommit: Probe = (setup, acts, door) => {
  const first = acts.findIndex((act) => act.t === 'commit');
  if (first < 0) return undefined;
  const used = play(world(setup), acts.slice(0, first + 1), door);
  const fresh = play(world(setup), acts.slice(0, first + 1), door);
  fresh.real.renew();
  for (const act of acts.slice(first + 1)) {
    perform(used, act, door);
    perform(fresh, act, door);
    const wrong = differs('the base is', used.real.base(), fresh.real.base());
    if (wrong) return wrong;
  }
  return differs('the fork shows', used.real.shown(), fresh.real.shown());
};

/** W7, first half. */
const rebaseMoves: Probe = (setup, acts, door) => {
  const w = world(setup);
  for (const act of acts) {
    const before = act.t === 'rebase' ? w.real.shown() : undefined;
    perform(w, act, door);
    if (!before) continue;
    const after = w.real.shown();
    if (!same(before, after) || order(before) !== order(after))
      return `a rebase made ${text(before)} into ${text(after)}`;
  }
  return undefined;
};

/** W9 and W11. */
const notReadBack: Probe = (setup, acts, door) => {
  const w = world(setup);
  for (const act of acts) {
    const held = w.edits;
    w.wrote = undefined;
    perform(w, act, door);
    if (act.t !== 'write' || !w.wrote) continue;
    const { from, to } = w.wrote;
    const after = w.real.shown();
    const wrong = differs('after a write the fork shows', after, to);
    if (wrong) return wrong;
    // a key that comes back stands where it stood; a record over a record is taken key by key
    const back =
      at(from, act.path) === ABSENT &&
      (at(w.real.base(), act.path) !== ABSENT ||
        held.some((e) => meets(e.path, act.path)));
    const one = diff(from, to);
    // the keys inside the written value are W19's
    const level = (v: Rec): Rec =>
      act.to === ABSENT ? v : put(v, act.path, 0);
    if (
      one.length === 1 &&
      eq(one[0].path, act.path) &&
      !back &&
      order(level(after)) !== order(level(to))
    )
      return `a write moved a key: ${order(after)}, written ${order(to)}`;
  }
  return undefined;
};

/** Where the ops write, an array being one value. */
const places = (ops: readonly StoreOp[], ...roots: readonly Rec[]): string[] =>
  [
    ...new Set(
      ops.map(({ path }) => {
        const keys = path.map(String);
        const cut = keys.findIndex((_, i) =>
          roots.some((root) => isArr(at(root, keys.slice(0, i)))),
        );
        return (cut < 0 ? keys : keys.slice(0, cut)).join('.');
      }),
    ),
  ].sort();

/** What ops write, place by place, with the value each place then holds. */
const writes = (ops: readonly StoreOp[], base: Rec, showed: Rec): string => {
  const made = applyOps(base, ops);
  return places(ops, base, showed)
    .map((p) => `${p} = ${text(at(made, p ? p.split('.') : []))}`)
    .join(', ');
};

/** An envelope's writes. A clear marks what a set wipes beneath it: it is no write of the fork's. */
const opsOf = (envelopes: readonly OpEnvelope[]): StoreOp[] =>
  envelopes
    .flatMap((e) => e.ops)
    .filter((op) => op.kind !== 'clear') as StoreOp[];

/** W14, and on a plain base that it then shows what the fork showed. */
const sendsOther: Probe = (setup, acts, door) => {
  const w = world(setup);
  for (const act of acts) {
    if (act.t !== 'commit') {
      perform(w, act, door);
      continue;
    }
    const base = w.real.base();
    const showed = w.real.shown();
    const due = diff(base, showed)
      .map((d) => `${d.path.join('.')} = ${text(d.to)}`)
      .sort()
      .join(', ');
    const would = writes(w.real.ops(), base, showed);
    if (would !== due) return `ops() writes [${would}], due is [${due}]`;
    const before = w.real.sent.length;
    perform(w, act, door);
    if (setup === PLAIN) {
      const wrong = differs('after the commit the base', w.real.base(), showed);
      if (wrong) return wrong;
      continue;
    }
    const envelopes = w.real.sent.slice(before);
    const sent = writes(opsOf(envelopes), base, showed);
    if (sent !== due || envelopes.length !== (due ? 1 : 0))
      return `${envelopes.length} envelopes write [${sent}], due is [${due}]`;
    if (!due && !same(w.real.base(), base))
      return 'the base changed and nothing was sent';
  }
  return undefined;
};

/** W13, the base: as before the transaction, but for what another hand wrote. */
const abortMovesBase: Probe = (setup, acts, door) => {
  const w = world(setup);
  for (const act of acts) {
    const then = w.real.base();
    const made: Diff[] = [];
    let hands = 0;
    let live = then;
    let last: { readonly path: Path; readonly to: Slot } | undefined;
    w.inside = (inner, before, after) => {
      live = after;
      last = undefined;
      if (inner.t === 'commit') made.unshift(...diff(before, after));
      if (inner.t !== 'base') return;
      hands++;
      if (!same(at(before, inner.path), inner.to)) last = inner;
    };
    perform(w, act, door);
    if (act.t !== 'txn' || !act.abort) continue;
    const base = w.real.base();
    if (!hands) {
      const wrong = differs('after an abort the base is', base, then);
      if (wrong) return wrong;
    }
    if (!last) continue;
    const { path, to } = last;
    // held, and written into what only a commit of the transaction had put there: it goes with that. A list
    // written over a list, or a record over a record, is a change of it
    const isIn = (d: Diff): boolean => {
      const way = path.slice(0, d.path.length).join('.') === d.path.join('.');
      const isChange = (isArr(d.to) && isArr(to)) || (isRec(d.to) && isRec(to));
      return way && (at(then, d.path) === ABSENT || isChange);
    };
    if (isHeld && made.some(isIn)) continue;
    const here = made.filter((d) => meets(d.path, path));
    // a commit's own value cannot be told from the same value written by another hand: where one
    // still shows, and no later one at, over or under its path has gone, nothing is asked
    const still = (d: Diff): boolean =>
      reaches(live, d.path) && same(at(live, d.path), d.to);
    const told = here.some(
      (d) =>
        still(d) &&
        !made
          .slice(0, made.indexOf(d))
          .some((f) => !still(f) && meets(f.path, d.path)),
    );
    if (told || !same(at(live, path), to) || !reaches(base, path)) continue;
    const wrong = differs(
      `another hand wrote ${path.join('.')}, and after the abort it is`,
      at(base, path),
      to,
    );
    if (wrong) return wrong;
  }
  return undefined;
};

/** W13: nothing of it was stamped or sent. */
const abortSends: Probe = (setup, acts, door) => {
  const w = world(setup);
  for (const act of acts) {
    const sent = w.real.sent.length;
    const number = w.real.number();
    perform(w, act, door);
    if (act.t !== 'txn' || !act.abort) continue;
    if (setup === OWN && act.acts.some((a) => a.t === 'base')) continue;
    if (w.real.sent.length !== sent || w.real.number() !== number)
      return `an aborted transaction sent ${w.real.sent.length - sent} envelopes`;
  }
  return undefined;
};

/** W19. */
const outOfOrder: Probe = (setup, acts, door) => {
  const w = world(setup);
  for (const act of acts) {
    perform(w, act, door);
    const base = w.real.base();
    const shown = w.real.shown();
    if (!inOrder(base, shown))
      return `the base holds ${order(base)}, the fork shows ${order(shown)}`;
  }
  return undefined;
};

/** W15: the same acts with the transaction around them taken away. */
const transactionChanges: Probe = (setup, history, door) => {
  // a peer that writes after a commit has seen it only when no transaction holds it
  const acts = history.map((act): Act => {
    if (act.t !== 'txn' || setup !== PEER) return act;
    const commit = act.acts.findIndex((a) => a.t === 'commit');
    return {
      ...act,
      acts: act.acts.filter(
        (a, i) => a.t !== 'base' || commit < 0 || i < commit,
      ),
    };
  });
  const flat = acts.flatMap((act) => (act.t === 'txn' ? act.acts : [act]));
  const inside = world(setup);
  const committed: Rec[] = [];
  inside.inside = (act, _before, after) => {
    if (act.t === 'commit') committed.push(after);
  };
  const one = play(inside, acts, door).real;
  const outside = world(setup);
  const alone: Rec[] = [];
  for (const act of flat) {
    perform(outside, act, door);
    if (act.t === 'commit') alone.push(outside.real.base());
  }
  const other = outside.real;
  // held: that a commit loses to a bump it had not seen shows once it is sent: until then the fork is
  // written on another document
  const isBumped = isHeld && flat.some((act) => act.t === 'base' && act.wins);
  const known = alone.slice(alone.length - committed.length);
  if (isBumped && committed.some((doc, i) => !same(doc, known[i])))
    return undefined;
  return (
    differs('the base is', one.base(), other.base()) ??
    differs('the fork shows', one.shown(), other.shown())
  );
};

/** W18. */
const copies: Probe = (setup, acts, door) => {
  const w = world(setup);
  for (const act of acts) {
    perform(w, act, door);
    const base = w.real.base();
    const shown = w.real.shown();
    const applying = w.edits.filter((e) => reaches(base, e.path));
    const walk = (node: Val, path: Path): string | undefined => {
      if (typeof node !== 'object') return undefined;
      if (!applying.some((e) => meets(e.path, path)))
        return at(shown, path) === node
          ? undefined
          : `not the base's own object at [${path.join('.')}]`;
      if (isRec(node))
        for (const k of Object.keys(node)) {
          const wrong = walk(node[k], [...path, k]);
          if (wrong) return wrong;
        }
      return undefined;
    };
    const wrong = walk(base, []);
    if (wrong) return wrong;
  }
  return undefined;
};

// ── the scenarios ───────────────────────────────────────────────────────────

const RED: ReadonlySet<string> = new Set<string>([
  // rule 10: the replica takes up no own write of an open transaction. That is what a hold is for:
  // without one a commit is stamped and sent at once, and the undo goes out after it
  'W13: a transaction that aborts has sent nothing',
  'while a transaction is open its commit has not left the replica; it leaves when the transaction ends',
  'an abort around a commit: nothing was sent, and the own number is as before',
  'an abort around a commit: a write of a peer received inside, before the commit, is shown and still live',
  'a commit after an abort around the same commit: it sends the same writes with the same citations',
]);

const named = new Set<string>();
const scenario = (
  name: string,
  setups: readonly Setup[],
  body: (setup: Setup) => void,
): void => {
  for (const setup of setups) {
    named.add(name);
    if (isHeld && setup === PLAIN) continue; // nothing is synced there
    (RED.has(name) && !isHeld ? it.fails : it)(`${setup}: ${name}`, () =>
      body(setup),
    );
  }
};

const W = (path: string, to: Slot): Act => ({
  t: 'write',
  path: path.split('.'),
  to,
});
const B = (path: string, to: Slot): Act => ({
  t: 'base',
  path: path.split('.'),
  to,
});
/** A peer's write that a commit which did not see it loses to. */
const WINS = (path: string, to: Slot): Act => ({
  t: 'base',
  path: path.split('.'),
  to,
  wins: true,
});
const READ: Act = { t: 'read' };
const COMMIT: Act = { t: 'commit' };
const DISCARD: Act = { t: 'discard' };
const REBASE: Act = { t: 'rebase' };
const ABORTS = (...acts: Act[]): Act => ({ t: 'txn', acts, abort: true });
const ENDS_WELL = (...acts: Act[]): Act => ({ t: 'txn', acts, abort: false });
const TOGETHER = (act: Act): Act =>
  act.t === 'txn' ? { ...act, together: true } : act;

const raises = (run: () => void): boolean => {
  try {
    run();
    return false;
  } catch {
    return true;
  }
};

const rules = (): void => {
  describe('over random histories', () => {
    const over = (
      name: string,
      setups: readonly Setup[],
      history: History,
      probe: Probe,
      runs = 2000,
    ): void =>
      scenario(name, setups, (setup) =>
        expect(search(setup, runs, history, probe)).toBeUndefined(),
      );

    over(
      'what the fork shows is what the rules say, with a read after every act',
      EVERY,
      histories(14, ALL),
      readEverywhere,
    );
    over(
      'what the fork shows is what the rules say, with no read but its own',
      EVERY,
      histories(14, ALL),
      readNowhere,
    );
    over(
      'W1: reads added anywhere change no value',
      EVERY,
      histories(8, { ...ALL, reads: false }),
      readsMatter,
    );
    over(
      'W3: after a commit that returned the fork is a fresh fork, whatever follows',
      EVERY,
      histories(10, ALL),
      freshAfterCommit,
    );
    over(
      'W7: a rebase changes nothing the fork shows, the order of keys included',
      SYNCED,
      histories(14, ALL),
      rebaseMoves,
    );
    over(
      'W9, W11: a write is read back, and a write of one key moves no key',
      EVERY,
      histories(14, ALL),
      notReadBack,
    );
    over(
      'W13: a transaction that aborts puts the edits back',
      EVERY,
      (seed, setup) => {
        const g = generator(seed, setup, ALL);
        return [
          ...Array.from({ length: Math.floor(g.rnd() * 3) }, g.write),
          g.transaction(true),
          g.base(),
        ];
      },
      (setup, acts, door) => againstRules(play(world(setup), acts, door)),
    );
    over(
      'W13: a transaction that aborts leaves the base as before, but for what another hand wrote',
      EVERY,
      histories(8, ALL),
      abortMovesBase,
    );
    over(
      'W13: a transaction that aborts has sent nothing',
      SYNCED,
      histories(8, ALL),
      abortSends,
    );
    over(
      'W14: a commit sends the difference between the base and what the fork showed',
      EVERY,
      histories(14, ALL),
      sendsOther,
    );
    over(
      'W15: a transaction that ends well leaves what the same acts leave without it',
      EVERY,
      (seed, setup) => {
        const g = generator(seed, setup, ALL);
        return [g.act(), g.act(), g.act(), g.transaction(false), g.base()].map(
          (act) => (act.t === 'txn' ? { ...act, abort: false } : act),
        );
      },
      transactionChanges,
    );
    over(
      'W18: what no edit touches is the base object itself',
      EVERY,
      histories(14, ALL),
      copies,
    );
    over(
      'W19: the keys the base holds too stand in its order',
      EVERY,
      histories(14, ALL),
      outOfOrder,
    );

    scenario(
      'W8: where no edit is met by the base, hidden, or a record over a record, the fork shows what the rules say, reads anywhere',
      EVERY,
      (setup) => {
        let compared = 0;
        let conflicts = 0;
        const probe: Probe = (_, acts, door) => {
          const w = world(setup);
          for (const [i, act] of acts.entries()) {
            perform(w, act, door);
            const base = w.real.base();
            const excluded = w.edits.some(
              (e) =>
                !reaches(base, e.path) ||
                same(at(base, e.path), e.next) ||
                (isRec(e.next) && isRec(at(base, e.path))),
            );
            if (excluded) return undefined;
            compared++;
            if (
              act.t === 'base' &&
              w.edits.some(
                (e) => eq(e.path, act.path) || under(act.path, e.path),
              )
            )
              conflicts++;
            if (act.t !== 'read' && i % 2) continue;
            const wrong = againstRules(w);
            if (wrong) return wrong;
          }
          return undefined;
        };
        expect(
          search(setup, 1500, histories(12, { reads: true }), probe),
        ).toBeUndefined();
        expect(compared).toBeGreaterThan(3000);
        expect(conflicts).toBeGreaterThan(100);
      },
    );

    scenario('the histories reach what the rules are about', EVERY, (setup) => {
      const reach: Record<string, number> = {};
      const reached = (what: string, when = true): void => {
        if (when) reach[what] = (reach[what] ?? 0) + 1;
      };
      for (let seed = 1; seed <= 600; seed++) {
        const w = world(setup);
        for (const act of histories(14, ALL)(seed, setup)) {
          const held = w.edits;
          const showed = shows(w.real.base(), held);
          perform(w, act, 'node');
          const base = w.real.base();
          const hidden = w.edits.some((e) => !reaches(base, e.path));
          const met = w.edits.some((e) => same(at(base, e.path), e.next));
          reached('hidden', hidden);
          reached('met', met);
          reached(`${act.t} over edits`, held.length > 0);
          if (act.t === 'commit')
            reached('commit that lost', held.length > 0 && !same(base, showed));
          if (act.t === 'txn') reached(act.abort ? 'aborts' : 'ends well');
        }
      }
      for (const what of [
        'hidden',
        'met',
        'base over edits',
        'commit over edits',
        'discard over edits',
        'aborts',
        'ends well',
        ...(setup === PLAIN ? [] : ['rebase over edits']),
        ...(setup === PEER ? ['commit that lost'] : []),
      ])
        expect(reach[what] ?? 0, what).toBeGreaterThan(20);
    });
  });

  describe('pinned: an edit is kept', () => {
    scenario(
      'the base passes through the edit and back, and nobody reads the fork at that moment: the edit stays',
      BOTH,
      (setup) => {
        expect(ends(setup, [W('x', 1), B('x', 1), B('x', 0)])['x']).toBe(1);
      },
    );

    scenario(
      'the base passes through the edit and back, with a read in the gap: the edit stays',
      BOTH,
      (setup) => {
        expect(ends(setup, [W('x', 1), B('x', 1), READ, B('x', 0)])['x']).toBe(
          1,
        );
      },
    );

    scenario(
      'typed back after the base moved: it is an edit',
      BOTH,
      (setup) => {
        expect(ends(setup, [W('x', 1), B('x', 2), W('x', 0)])).toEqual({
          ...START,
          x: 0,
        });
      },
    );

    scenario(
      'typed back just before the base moves: it is an edit, the same as just after',
      BOTH,
      (setup) => {
        expect(ends(setup, [W('x', 1), W('x', 0), B('x', 2)])).toEqual({
          ...START,
          x: 0,
        });
      },
    );

    scenario('a write of what the fork shows adds nothing', BOTH, (setup) => {
      const history = [W('x', 0), W('k', { z: 0, w: 0, m: { p: 0 } })];
      expect(ends(setup, [...history, B('x', 2), B('k.z', 3)])).toEqual({
        x: 2,
        k: { z: 3, w: 0, m: { p: 0 } },
      });
    });

    scenario(
      'a fresh copy of what the fork shows, written: the fork still shows the base object itself',
      BOTH,
      (setup) => {
        const { real } = play(world(setup), [
          W('k', { z: 0, w: 0, m: { p: 0 } }),
        ]);
        expect(real.shown()).toBe(real.base());
      },
    );
  });

  describe('pinned: an edit beneath a record the base removed or replaced', () => {
    scenario(
      'the base removes the record: the edit is hidden',
      BOTH,
      (setup) => {
        expect(ends(setup, [W('k.z', 1), B('k', ABSENT)])).toEqual({ x: 0 });
      },
    );

    scenario(
      'the base makes the record a number: the edit is hidden',
      BOTH,
      (setup) => {
        expect(ends(setup, [W('k.z', 1), B('k', 7)])).toEqual({ x: 0, k: 7 });
      },
    );

    scenario(
      'the record is back, and nobody read the fork meanwhile: the edit shows again, over the new record',
      BOTH,
      (setup) => {
        expect(
          ends(setup, [W('k.z', 1), B('k', ABSENT), B('k', { z: 5, w: 5 })]),
        ).toEqual({ x: 0, k: { z: 1, w: 5 } });
      },
    );

    scenario(
      'the record is back, with a read of the fork meanwhile: the edit shows again, over the new record',
      BOTH,
      (setup) => {
        expect(
          ends(setup, [
            W('k.z', 1),
            B('k', ABSENT),
            READ,
            B('k', { z: 5, w: 5 }),
          ]),
        ).toEqual({ x: 0, k: { z: 1, w: 5 } });
      },
    );

    scenario('a commit sends nothing for a hidden edit', BOTH, (setup) => {
      const { real } = play(world(setup), [W('k.z', 1), B('k', ABSENT)]);
      expect(real.ops()).toEqual([]);
      real.commit();
      expect(real.base()).toEqual({ x: 0 });
    });

    scenario('a commit ends a hidden edit', BOTH, (setup) => {
      expect(
        ends(setup, [
          W('k.z', 1),
          B('k', ABSENT),
          COMMIT,
          B('k', ABSENT),
          B('k', { z: 5 }),
        ]),
      ).toEqual({ x: 0, k: { z: 5 } });
    });
  });

  describe('pinned: a write over a record and under one', () => {
    scenario(
      'a write over a record replaces the edits under it, and that place stays covered',
      BOTH,
      (setup) => {
        expect(
          ends(setup, [
            W('k.z', 1),
            W('k', 5),
            B('k.z', 2),
            W('k', { z: 0, w: 0, m: { p: 0 } }),
            B('k.w', 9),
          ])['k'],
        ).toEqual({ z: 0, w: 0, m: { p: 0 } });
      },
    );

    scenario(
      'W8: a number and then a record written over a record is one edit: a key the base adds is not shown',
      BOTH,
      (setup) => {
        expect(
          ends(setup, [W('k', 5), W('k', { z: 1 }), B('k.e', 9)])['k'],
        ).toEqual({ z: 1 });
      },
    );

    scenario('and a commit removes that key', BOTH, (setup) => {
      const { real } = play(world(setup), [
        W('k', 5),
        W('k', { z: 1 }),
        B('k.e', 9),
        COMMIT,
      ]);
      expect(real.base()['k']).toEqual({ z: 1 });
    });

    scenario(
      'a write under an edit that set a whole record goes into that edit',
      BOTH,
      (setup) => {
        expect(
          ends(setup, [
            B('k', ABSENT),
            W('k', { z: 1 }),
            W('k.z', 2),
            W('k.e', 1),
            B('k', { z: 0, w: 9 }),
          ])['k'],
        ).toEqual({ z: 2, e: 1 });
      },
    );

    scenario(
      'both sides made the record: a key the base adds to it later is not shown, read or not',
      BOTH,
      (setup) => {
        expect(
          ends(setup, [
            B('k', ABSENT),
            W('k', { z: 1 }),
            B('k', { z: 0 }),
            READ,
            B('k.e', 9),
          ])['k'],
        ).toEqual({ z: 1 });
      },
    );

    scenario('a write is taken key by key at any depth', BOTH, (setup) => {
      expect(
        ends(setup, [
          B('k.m', { z: 0, w: 0, m: { p: 0 } }),
          W('k.m', { z: 0, w: 0, m: { p: 1 } }),
          B('k.m.z', 5),
          B('k.m.m.e', 7),
        ])['k'],
      ).toEqual({ z: 0, w: 0, m: { z: 5, w: 0, m: { p: 1, e: 7 } } });
    });

    scenario(
      'an array is one value, compared by what it holds and in which order',
      BOTH,
      (setup) => {
        expect(ends(setup, [W('x', [1]), W('x', [2])])['x']).toEqual([2]);
        const turned = [B('x', [1, 2]), W('x', [2, 1])];
        expect(ends(setup, turned)['x']).toEqual([2, 1]);
        expect(ends(setup, [...turned, B('x', [1, 3])])['x']).toEqual([2, 1]);
      },
    );

    scenario('keys keep their order as the user types', BOTH, (setup) => {
      expect(
        order(ends(setup, [W('k.e', 1), W('q', 1), W('r', 1), W('k.e', 2)])),
      ).toBe('{x,k{z,w,m{p},e},q,r}');
      expect(
        order(ends(setup, [W('q', 1), W('r', 1), W('q', 2), B('x', 3)])),
      ).toBe('{x,k{z,w,m{p}},q,r}');
    });
  });

  describe('pinned: a commit', () => {
    scenario(
      'nobody read the fork after its commit: it follows the base all the same',
      BOTH,
      (setup) => {
        expect(ends(setup, [W('x', 1), COMMIT, B('x', 5)])['x']).toBe(5);
        expect(ends(setup, [W('x', 1), COMMIT, READ, B('x', 5)])['x']).toBe(5);
      },
    );

    scenario(
      'a commit that lost its fold: the fork shows the base, and then follows it',
      [PEER],
      (setup) => {
        expect(
          values(setup, [W('x', 1), WINS('x', 9), COMMIT, B('x', 2)]).map(
            (v) => v['x'],
          ),
        ).toEqual([1, 1, 9, 2]);
      },
    );

    scenario(
      'a commit that lost its fold is not sent again by the next one',
      [PEER],
      (setup) => {
        const { real } = play(world(setup), [
          W('x', 1),
          WINS('x', 9),
          COMMIT,
          COMMIT,
        ]);
        expect(real.sent.filter((e) => !e.seed).length).toBe(1);
      },
    );

    scenario(
      'after a commit the next one supersedes what the fork saw by then, as a fresh fork does',
      [PEER],
      (setup) => {
        const history = [WINS('k.z', 9), W('x', 1), COMMIT];
        const fresh = play(world(setup), history);
        fresh.real.renew();
        const next = [W('k.z', 2), COMMIT];
        expect(at(play(fresh, next).real.base(), ['k', 'z'])).toBe(2);
        expect(
          at(play(world(setup), [...history, ...next]).real.base(), ['k', 'z']),
        ).toBe(2);
      },
    );

    scenario(
      'what a commit would send is the difference, not the edits',
      BOTH,
      (setup) => {
        const would = (acts: readonly Act[]): string[] => {
          const { real } = play(world(setup), acts);
          return places(real.ops(), real.base(), real.shown());
        };
        expect(would([W('x', 1), B('x', 1)])).toEqual([]);
        expect(would([W('k', 5), W('k', { z: 1 })])).toEqual([
          'k.m',
          'k.w',
          'k.z',
        ]);
      },
    );

    const DRAFT = [W('x', ABSENT), W('own', 1)];
    const partial = (setup: Setup, acts: readonly Act[] = DRAFT): Real =>
      play(world(setup, { x: 0, own: 0 }, undefined, keepsKeys), acts).real;
    const dropping = (setup: Setup): Real =>
      play(world(setup, { x: 0 }, undefined, dropsOne), [W('x', 1)]).real;

    scenario(
      'a base that drops the write: the commit raises',
      EVERY,
      (setup) => {
        const real = dropping(setup);
        expect(raises(real.commit)).toBe(true);
      },
    );

    scenario(
      'a base that drops the write: the edit stays, nothing is sent, and the own number is as before',
      EVERY,
      (setup) => {
        const real = dropping(setup);
        const before = [real.sent.length, real.number()];
        raises(real.commit);
        expect(real.base()).toEqual({ x: 0 });
        expect(real.shown()).toEqual({ x: 1 });
        real.settle();
        expect([real.sent.length, real.number()]).toEqual(before);
      },
    );

    scenario(
      'a base that keeps a key the commit removes: the commit raises',
      EVERY,
      (setup) => {
        const real = partial(setup, [W('x', ABSENT)]);
        expect(raises(real.commit)).toBe(true);
      },
    );

    scenario(
      'a base that keeps a key the commit removes has not taken it: the edit stays',
      EVERY,
      (setup) => {
        const real = partial(setup, [W('x', ABSENT)]);
        raises(real.commit);
        expect(real.base()).toEqual({ x: 0, own: 0 });
        expect(real.shown()).toEqual({ own: 0 });
        real.change(['x'], 3);
        expect(real.shown()).toEqual({ own: 0 });
      },
    );

    scenario(
      'a base that takes a part of a commit: the commit raises',
      EVERY,
      (setup) => {
        expect(raises(partial(setup).commit)).toBe(true);
      },
    );

    scenario(
      'a base that takes a part of a commit: every edit stays',
      EVERY,
      (setup) => {
        const real = partial(setup);
        raises(real.commit);
        real.change(['own'], 2);
        expect(real.shown()).toEqual({ own: 1 });
      },
    );

    scenario(
      'a base that takes a part of a commit, and the fork is read: every edit stays',
      EVERY,
      (setup) => {
        const real = partial(setup);
        raises(real.commit);
        expect(real.shown()).toEqual({ own: 1 });
        real.change(['own'], 2);
        expect(real.shown()).toEqual({ own: 1 });
      },
    );

    scenario(
      'a synced base that takes a part of a commit: it goes back whole, nothing is sent, and the own number is as before',
      SYNCED,
      (setup) => {
        const real = partial(setup);
        const before = [real.sent.length, real.number()];
        raises(real.commit);
        real.settle();
        expect(real.base()).toEqual({ x: 0, own: 0 });
        expect([real.sent.length, real.number()]).toEqual(before);
      },
    );

    scenario(
      'a fork of a node whose parent is gone: the base drops the commit, and the edit stays',
      [PLAIN],
      () => {
        const root = TestBed.runInInjectionContext(() =>
          store<{ a: { n: { x: number } } | null }>({ a: null }),
        );
        const node = nodeAt(root as unknown as Base, ['a', 'n']);
        const fork = forkStore(node as unknown as Base);
        fork.store.set({ x: 1 });
        raises(() => fork.commit());
        expect(untracked(root)).toEqual({ a: null });
        expect(untracked(fork.store)).toEqual({ x: 1 });
        root.set({ a: { n: { x: 5 } } });
        expect(untracked(fork.store)).toEqual({ x: 1 });
      },
    );

    // the second older write is made as the first is told, so it waits for the end of the commit
    for (const [when, last] of [
      ['opens', 1],
      ['closes', 2],
    ] as const)
      scenario(
        `a commit with nothing to send, and a subscriber told of an older write as it ${when} writes the fork: that edit is kept`,
        SYNCED,
        (setup) => {
          const { real } = play(world(setup), [W('x', 1), B('x', 1)]);
          let told = 0;
          real.subscribe(() => {
            told++;
            if (told < last) real.pending(['q'], last);
            else if (told === last) real.write(['k', 'z'], 2, 'node');
          });
          real.pending(['q'], 1);
          real.commit();
          expect(told).toBeGreaterThanOrEqual(last);
          expect(real.shown()).toEqual({
            x: 1,
            k: { z: 2, w: 0, m: { p: 0 } },
            q: last,
          });
        },
      );
  });

  describe('pinned: a discard and a rebase', () => {
    scenario('a discard ends a met edit and a hidden one', BOTH, (setup) => {
      expect(
        ends(setup, [
          W('x', 1),
          W('k.z', 1),
          B('x', 1),
          B('k', ABSENT),
          DISCARD,
          B('x', 2),
          B('k', { z: 5 }),
        ]),
      ).toEqual({ x: 2, k: { z: 5 } });
    });

    scenario('a rebase ends an edit the base shows', SYNCED, (setup) => {
      expect(ends(setup, [W('x', 1), B('x', 1), REBASE, B('x', 2)])['x']).toBe(
        2,
      );
    });

    scenario('a rebase ends a hidden edit', SYNCED, (setup) => {
      expect(
        ends(setup, [W('k.m.p', 1), B('k.m', 3), REBASE, B('k.m', { p: 0 })])[
          'k'
        ],
      ).toEqual({ z: 0, w: 0, m: { p: 0 } });
    });

    scenario(
      'a rebase ends the edits the base shows and the hidden ones, and keeps the rest',
      SYNCED,
      (setup) => {
        expect(
          ends(setup, [
            W('x', 1),
            W('k.z', 1),
            W('k.m.p', 1),
            B('x', 1),
            B('k.m', 3),
            REBASE,
            B('x', 2),
            B('k.m', { p: 0 }),
          ]),
        ).toEqual({ x: 2, k: { z: 1, w: 0, m: { p: 0 } } });
      },
    );

    scenario(
      'both sides made the record, and the base removes it again: the record stays whole',
      BOTH,
      (setup) => {
        expect(
          ends(setup, [
            B('k', ABSENT),
            W('k', { z: 1 }),
            B('k', { z: 0 }),
            B('k', ABSENT),
          ])['k'],
        ).toEqual({ z: 1 });
      },
    );

    scenario(
      'a rebase narrows that record to the keys that differ, so it goes with the base record',
      SYNCED,
      (setup) => {
        expect(
          ends(setup, [
            B('k', ABSENT),
            W('k', { z: 1 }),
            B('k', { z: 0 }),
            REBASE,
            B('k', ABSENT),
          ]),
        ).toEqual({ x: 0 });
      },
    );

    scenario(
      'a rebase moves no key, of a record written whole either',
      SYNCED,
      (setup) => {
        const history = [
          W('k.m', [1, 2]),
          W('k.m', { z: 0, w: 0, m: { p: 0 } }),
          W('k.m.p', {}),
        ];
        expect(order(ends(setup, [...history, REBASE]))).toBe(
          order(ends(setup, history)),
        );
      },
    );

    scenario(
      'a rebase of one new key, a whole number: a key the base adds later stays',
      SYNCED,
      (setup) => {
        const { real } = play(world(setup, { k: { a: 1 } }), [
          W('k.1', 2),
          REBASE,
          B('k.new', 3),
        ]);
        const before = real.sent.length;
        const [base, showed] = [real.base(), real.shown()];
        real.commit();
        expect(real.base()).toEqual({ k: { 1: 2, a: 1, new: 3 } });
        expect(writes(opsOf(real.sent.slice(before)), base, showed)).toBe(
          'k.1 = 2',
        );
      },
    );

    scenario(
      'a rebase of a record written whole ends the keys the base meets: the base changes one later, and a commit leaves it',
      SYNCED,
      (setup) => {
        const { real } = play(world(setup, {}), [
          W('k', { b: 2, a: 1 }),
          B('k', { a: 1, b: 0 }),
          REBASE,
          B('k.a', 9),
        ]);
        const before = real.sent.length;
        const [base, showed] = [real.base(), real.shown()];
        real.commit();
        expect(real.base()).toEqual({ k: { a: 9, b: 2 } });
        expect(writes(opsOf(real.sent.slice(before)), base, showed)).toBe(
          'k.b = 2',
        );
      },
    );
  });

  describe('pinned: the order of keys is never an edit', () => {
    scenario(
      'a record written over the same record in another order: the fork shows the base object itself',
      BOTH,
      (setup) => {
        const { real } = play(world(setup), [
          W('k', { m: { p: 0 }, w: 0, z: 0 }),
        ]);
        expect(real.shown()).toBe(real.base());
      },
    );

    scenario(
      'a key the fork adds to a record it wrote whole: the base keys stand first, in their order',
      BOTH,
      (setup) => {
        expect(
          order(
            ends(setup, [
              W('k.m', [1, 2]),
              W('k.m', { z: 0, w: 0, m: { p: 0 } }),
              W('k.m.p', {}),
            ]),
          ),
        ).toBe('{x,k{z,w,m{p{},z,w,m{p}}}}');
      },
    );

    scenario(
      'a record the base then meets in its own order, and a key of it written: no key moves',
      BOTH,
      (setup) => {
        const w = world(setup, {});
        const orders = [
          W('k', { b: 2, a: 1 }),
          B('k', { a: 1, b: 2 }),
          W('k.a', 3),
        ].map((act) => {
          perform(w, act, 'node');
          return order(w.real.shown());
        });
        expect(orders).toEqual(['{k{b,a}}', '{k{a,b}}', '{k{a,b}}']);
      },
    );

    scenario(
      'nested, at a rebase: the order of the base before and after it',
      SYNCED,
      (setup) => {
        const w = play(world(setup, {}), [
          W('k', { m: { b: 2, a: 1 }, n: 4 }),
          B('k', { m: { a: 1, b: 2 }, n: 0 }),
        ]);
        expect(order(w.real.shown())).toBe('{k{m{a,b},n}}');
        play(w, [REBASE]);
        expect(order(w.real.shown())).toBe('{k{m{a,b},n}}');
        play(w, [B('k.m.b', 7)]);
        expect(w.real.shown()).toEqual({ k: { m: { a: 1, b: 7 }, n: 4 } });
      },
    );
  });

  describe('pinned: a transaction around the fork', () => {
    scenario(
      'a write in a transaction that aborts leaves no edit',
      BOTH,
      (setup) => {
        expect(ends(setup, [ABORTS(W('x', 1)), B('x', 2)])['x']).toBe(2);
      },
    );

    scenario(
      'the base moved before the abort: the old value is not written to the fork',
      BOTH,
      (setup) => {
        expect(ends(setup, [ABORTS(W('x', 1), B('x', 2))])['x']).toBe(2);
      },
    );

    scenario(
      'the base moved elsewhere before the abort: the fork shows the base object itself again',
      BOTH,
      (setup) => {
        const { real } = play(world(setup), [ABORTS(W('x', 1), B('k.z', 2))]);
        expect(real.shown()).toEqual({ x: 0, k: { z: 2, w: 0, m: { p: 0 } } });
        expect(real.shown()).toBe(real.base());
      },
    );

    scenario(
      'a commit inside a transaction that aborts: the draft is back, and the base is as before',
      BOTH,
      (setup) => {
        const { real } = play(world(setup), [W('x', 1), ABORTS(COMMIT)]);
        expect(real.base()['x']).toBe(0);
        expect(real.shown()['x']).toBe(1);
      },
    );

    scenario(
      'the same, with a read of the fork after the commit: the draft is back',
      BOTH,
      (setup) => {
        expect(ends(setup, [W('x', 1), ABORTS(COMMIT, READ)])['x']).toBe(1);
      },
    );

    scenario(
      'the same, with a write of the fork after the commit: the draft is back',
      BOTH,
      (setup) => {
        expect(ends(setup, [W('x', 1), ABORTS(COMMIT, W('q', 1))])).toEqual({
          ...START,
          x: 1,
        });
      },
    );

    scenario(
      'a discard inside a transaction that aborts: the draft is back',
      BOTH,
      (setup) => {
        expect(ends(setup, [W('x', 1), ABORTS(DISCARD)])['x']).toBe(1);
      },
    );

    scenario(
      'a rebase inside a transaction that aborts: the edit the base showed is back',
      SYNCED,
      (setup) => {
        expect(
          ends(setup, [W('x', 1), B('x', 1), ABORTS(REBASE), B('x', 2)])['x'],
        ).toBe(1);
      },
    );

    scenario(
      'an abort leaves what another hand wrote beside the commit',
      BOTH,
      (setup) => {
        const { real } = play(world(setup), [
          W('x', 1),
          ABORTS(COMMIT, B('k.z', 5)),
        ]);
        expect(real.base()).toEqual({ x: 0, k: { z: 5, w: 0, m: { p: 0 } } });
        expect(real.shown()['x']).toBe(1);
      },
    );

    scenario(
      'an abort leaves what another hand wrote over the commit',
      BOTH,
      (setup) => {
        const { real } = play(world(setup), [
          W('x', 1),
          ABORTS(COMMIT, B('x', 7)),
        ]);
        expect(real.base()['x']).toBe(7);
        expect(real.shown()['x']).toBe(1);
      },
    );

    const TWO = [W('x', 1), COMMIT, W('x', 2), COMMIT];
    const slices = [
      ['in one slice', TOGETHER],
      ['each in its own slice', (act: Act): Act => act],
    ] as const;
    for (const [how, as] of slices) {
      scenario(
        `an abort around two commits, ${how}: the base is as before`,
        EVERY,
        (setup) => {
          const { real } = play(world(setup, { x: 0 }), [as(ABORTS(...TWO))]);
          expect(real.base()).toEqual({ x: 0 });
          expect(real.shown()).toEqual({ x: 0 });
        },
      );
      scenario(
        `an abort around two commits, ${how}, and another hand then writes the value of the first: it stays`,
        EVERY,
        (setup) => {
          const { real } = play(world(setup, { x: 0 }), [
            as(ABORTS(...TWO, B('x', 1))),
          ]);
          expect(real.base()).toEqual({ x: 1 });
        },
      );
    }

    scenario(
      'while a transaction is open its commit has not left the replica; it leaves when the transaction ends',
      SYNCED,
      (setup) => {
        const { real } = play(world(setup), [W('x', 1)]);
        const before = [real.sent.length, real.number()];
        const tx = createTransaction();
        tx.enter(() => real.commit());
        real.settle();
        expect(real.base()['x']).toBe(1);
        expect([real.sent.length, real.number()]).toEqual(before);
        tx.clear();
        real.settle();
        expect(real.sent.length).toBe(before[0] + 1);
      },
    );

    scenario(
      'an abort around a commit: nothing was sent, and the own number is as before',
      SYNCED,
      (setup) => {
        const { real } = play(world(setup), [W('x', 1)]);
        const before = [real.sent.length, real.number()];
        play({ real, edits: [] }, [ABORTS(COMMIT)]);
        expect(real.shown()['x']).toBe(1);
        expect([real.sent.length, real.number()]).toEqual(before);
      },
    );

    scenario(
      'an abort around a commit: a write of a peer received inside, before the commit, is shown and still live',
      [PEER],
      (setup) => {
        const { real } = play(world(setup), [
          W('x', 1),
          ABORTS(B('x', 7), COMMIT),
        ]);
        expect(real.base()['x']).toBe(7);
        expect(real.writers(['x'])).toEqual(['peer']);
      },
    );

    scenario(
      'an abort around a commit: a write of a peer received inside, after the commit, is shown and still live',
      [PEER],
      (setup) => {
        const { real } = play(world(setup), [
          W('x', 1),
          ABORTS(COMMIT, B('x', 7)),
        ]);
        expect(real.base()['x']).toBe(7);
        expect(real.writers(['x'])).toEqual(['peer']);
      },
    );

    const opsOfLast = (setup: Setup, acts: readonly Act[]) => {
      const { real } = play(world(setup), acts);
      const before = real.sent.length;
      real.commit();
      const envelopes = real.sent.slice(before);
      return {
        writers: real.writers(['x']),
        version: envelopes.map((e) => e.version),
        ops: envelopes.map((e) => e.ops),
      };
    };
    const SEEN_BY_NONE = [W('x', 1), W('k.z', 1), B('x', 7)];

    scenario(
      'a commit after an abort around the same commit: it sends the same writes with the same citations',
      [PEER],
      (setup) => {
        const first = opsOfLast(setup, SEEN_BY_NONE);
        expect(first.ops.length).toBe(1);
        expect(first.writers).toEqual(['me', 'peer']);
        expect(opsOfLast(setup, [...SEEN_BY_NONE, ABORTS(COMMIT)])).toEqual(
          first,
        );
      },
    );

    scenario(
      'a rebase inside a transaction that aborts: a later commit cites what it would have cited without it',
      [PEER],
      (setup) => {
        expect(opsOfLast(setup, [...SEEN_BY_NONE, ABORTS(REBASE)])).toEqual(
          opsOfLast(setup, SEEN_BY_NONE),
        );
      },
    );

    scenario(
      'a transaction that ends well around a commit sends one envelope, the one the commit sends without it',
      SYNCED,
      (setup) => {
        const sent = (act: Act): readonly OpEnvelope[] => {
          const { real } = play(world(setup), SEEN_BY_NONE);
          const before = real.sent.length;
          play({ real, edits: [] }, [act]);
          return real.sent.slice(before);
        };
        const plain = sent(COMMIT);
        expect(plain.length).toBe(1);
        if (!isHeld) return expect(sent(ENDS_WELL(COMMIT))).toEqual(plain);
        // held, what the replica itself has sent counts as seen once the transaction ends: it is
        // cited, and replaced either way
        const withoutOwn = (envs: readonly OpEnvelope[]) =>
          envs.map((env) => ({
            ...env,
            ops: env.ops.map((op) => ({
              ...op,
              cites: op.cites?.filter((c) => c.origin !== env.origin),
            })),
          }));
        expect(withoutOwn(sent(ENDS_WELL(COMMIT)))).toEqual(withoutOwn(plain));
      },
    );

    scenario('a transaction that ends well keeps the edit', BOTH, (setup) => {
      expect(ends(setup, [ENDS_WELL(W('x', 1)), B('x', 2)])['x']).toBe(1);
    });
  });

  describe('a fork with a reconcile function of its own', () => {
    const merging: ReconcileFn<Rec> = (a, m, t) => merge3(a, m, t);

    scenario(
      'it shows its own value while the base has not changed, and what the function says once it has',
      BOTH,
      (setup) => {
        const { real } = play(world(setup, START, { strategy: merging }), [
          W('x', 1),
        ]);
        expect(real.shown()).toEqual({ ...START, x: 1 });
        real.change(['k', 'z'], 2);
        expect(real.shown()).toEqual({ x: 1, k: { z: 2, w: 0, m: { p: 0 } } });
      },
    );

    scenario(
      'the base passes through the edit and back, with a read in the gap: the anchor stays at the write',
      BOTH,
      (setup) => {
        const { real } = play(world(setup, START, { strategy: merging }), [
          W('x', 1),
          B('x', 1),
          READ,
          B('x', 0),
        ]);
        expect(real.shown()['x']).toBe(1);
      },
    );

    scenario(
      'the function is given the base as it was at the last write, not as it was last read',
      BOTH,
      (setup) => {
        const ancestors: Val[] = [];
        const strategy: ReconcileFn<Rec> = (a, m, t) => {
          ancestors.push(at(a, ['k', 'z']) as Val);
          return merge3(a, m, t);
        };
        const { real } = play(world(setup, START, { strategy }), [
          W('x', 1),
          B('k.z', 1),
          READ,
          B('k.z', 2),
        ]);
        real.shown();
        expect(ancestors.at(-1)).toBe(0);
      },
    );

    scenario(
      'the base is back at the same object: it has changed, and the function is asked',
      [PLAIN],
      () => {
        const doc = makeStore(START);
        const fork = forkStore(doc, {
          strategy: (a: Rec, m: Rec, t: Rec) => ({
            ...merge3(a, m, t),
            asked: 1,
          }),
        });
        fork.store.set({ ...START, x: 1 });
        expect(untracked(fork.store)['asked']).toBeUndefined();
        doc.set({ ...START, x: 5 });
        doc.set(START);
        expect(untracked(fork.store)['asked']).toBe(1);
      },
    );

    scenario(
      'a write moves the anchor: what the fork took from the base then is no edit',
      BOTH,
      (setup) => {
        const { real } = play(world(setup, START, { strategy: merging }), [
          W('x', 1),
          B('k.z', 2),
          W('q', 3),
          B('k.z', 0),
        ]);
        expect(real.shown()).toEqual({ ...START, x: 1, q: 3 });
      },
    );

    scenario('a commit moves the anchor, read or not', BOTH, (setup) => {
      const { real } = play(world(setup, START, { strategy: merging }), [
        W('x', 1),
        COMMIT,
        B('x', 5),
      ]);
      expect(real.shown()['x']).toBe(5);
    });

    scenario('a discard moves the anchor', BOTH, (setup) => {
      const { real } = play(world(setup, START, { strategy: merging }), [
        B('k.z', 2),
        W('x', 1),
        DISCARD,
        B('k.z', 0),
      ]);
      expect(real.shown()).toEqual(START);
    });

    scenario(
      "'coarse': any base change drops the staged value whole",
      BOTH,
      (setup) => {
        const { real } = play(world(setup, START, { strategy: 'coarse' }), [
          W('x', 1),
        ]);
        expect(real.shown()['x']).toBe(1);
        real.change(['k', 'z'], 2);
        expect(real.shown()).toBe(real.base());
      },
    );
  });

  describe('a later base write at the path of an edit', () => {
    scenario(
      'of another origin: both are held as siblings, and the fold decides',
      [PEER],
      (setup) => {
        const later = play(world(setup), [W('x', 1), B('x', 7), COMMIT]).real;
        expect(later.writers(['x'])).toEqual(['me', 'peer']);
        expect(later.base()['x']).toBe(1);
        const lost = play(world(setup), [W('x', 1), WINS('x', 7), COMMIT]).real;
        expect(lost.writers(['x'])).toEqual(['me', 'peer']);
        expect(lost.base()['x']).toBe(7);
      },
    );

    scenario(
      'of the own origin: the commit replaces it, and no sibling is kept',
      [OWN],
      (setup) => {
        const { real } = play(world(setup), [W('x', 1), B('x', 7), COMMIT]);
        expect(real.writers(['x'])).toEqual(['me']);
        expect(real.base()['x']).toBe(1);
      },
    );

    scenario(
      'that already shows the edit: the commit writes nothing, so nothing is replaced',
      SYNCED,
      (setup) => {
        const { real } = play(world(setup), [W('x', 1), B('x', 1)]);
        const before = [real.sent.length, real.number(), real.writers(['x'])];
        real.commit();
        expect([real.sent.length, real.number(), real.writers(['x'])]).toEqual(
          before,
        );
      },
    );
  });

  it('every name listed as red is a scenario of this file', () => {
    expect([...RED].filter((name) => !named.has(name))).toEqual([]);
  });
};

describe.each([
  { sync: 'a sync with no hold', held: false },
  { sync: 'a sync with a hold', held: true },
])(
  'the fork, an edit kept until its commit is taken: the real forkStore and syncedFork, on $sync',
  ({ held }) => {
    isHeld = held;
    beforeAll(() => {
      isHeld = held;
    });
    rules();
  },
);
