import {
  createRegisterStore,
  MESH_PROTO_VERSION,
  type Dot,
  type Hlc,
  type Key,
  type OpEnvelope,
  type SyncOp,
} from '@mmstack/mesh-protocol';
import { createConvergingApply } from '@mmstack/primitives/core';
import { describe, expect, it } from 'vitest';

// The gate companion of `compaction.model.spec.ts`: the same harness with the switches and reach
// counters a cold audit of the local-collection proof added (2026-12-10), kept as permanent tests.
const report = async (_label: string, _data: unknown): Promise<void> => {};
// The twin proof lives here because it needs both halves: the relay's register store and the
// client fold. The protocol package stays dependency-free.

// ─────────────────────────────────────────────────────────────────────────────
// Compaction proof — "garbage collection may remove representation, but must preserve every
// distinction that a future valid operation can observe" (`_mesh-frontier-design.md` §0).
//
// Subjects are the REAL relay register store and the REAL client fold. Each replica runs as a
// twin: U never collects garbage, C collects with the candidate rule at random points. Both
// receive the same envelopes, per-origin FIFO, arbitrary interleaving across origins (no
// cross-origin causal delivery), with duplicates and snapshot round trips. Observations are
// compared after every step: materialization, the stamp a future op would get (cites + epoch),
// the relay's admission answers (`covers` modulo the settled exemption, `maxEpoch`), and what a
// joiner seeded from each checkpoint materializes.
//
// Teeth: the same harness is run with an over-eager collection (every origin taken as settled at
// every stamp), which is the old frontier rule's mistake in one line; it must be observable.
// ─────────────────────────────────────────────────────────────────────────────

type Fold = ReturnType<typeof createConvergingApply>;
type Store = ReturnType<typeof createRegisterStore>;

const compareHlc = (a: Hlc, b: Hlc): number =>
  a.p !== b.p ? a.p - b.p : a.l - b.l;

const env = (
  origin: string,
  version: number,
  hlc: Hlc,
  ops: readonly SyncOp[],
): OpEnvelope => ({
  proto: MESH_PROTO_VERSION,
  instance: 'g',
  policyVersion: 0,
  origin,
  writer: origin,
  version,
  hlc,
  ops,
});

const mulberry32 = (seed: number): (() => number) => {
  let a = (seed + 0x9e3779b9) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

// ─── the harness ─────────────────────────────────────────────────────────────

type Replica = {
  readonly origin: string;
  /** Delivered-contiguously stamp per origin (the local settled vector). */
  readonly settled: Record<string, Hlc>;
  readonly nextVersion: Map<string, number>;
  readonly admitted: Set<string>;
  u: Fold;
  c: Fold;
};

type Admission = {
  settled: Record<string, Hlc>;
  nextVersion: Map<string, number>;
  admitted: Set<string>;
};

/** What the run varies about the admission rule, to show which parts of it the theorem rests on. */
type Rule = {
  readonly orderGate: boolean;
  /**
   * The relay refuses some versions for good (a journaled refusal): nobody but their author ever
   * ingests them, so the origin's admitted versions have a hole.
   */
  readonly refusals?: boolean;
  /**
   * The settled stamp follows the origin's highest admitted version instead of its first
   * contiguous run. Sound for the same reason the first-run anchor is: with the order gate nothing
   * below an admitted version is ever admitted later, so a hole never fills.
   */
  readonly settleAtMax?: boolean;
  /**
   * A version stamped at or below its origin's last admitted stamp is refused, like a version below
   * the maximum: the settled stamp claims nothing at or below it can still arrive, and only this
   * gate makes that true of a writer whose clock went back.
   */
  readonly stampGate?: boolean;
};
const RELAY_RULE: Rule = { orderGate: true };

type RelayPair = Admission & {
  u: Store;
  c: Store;
  /** Every envelope admitted, in sequence order: the journal recovery replays. */
  readonly log: OpEnvelope[];
  /** A checkpoint taken earlier: registers of the collecting twin + admission evidence at that point. */
  checkpoint?: {
    at: number;
    registers: ReturnType<Store['checkpoint']>;
    uRegisters: ReturnType<Store['checkpoint']>;
    admission: Admission;
  };
  /** The recovered twin: rebuilt from `checkpoint` + replay, then kept in step with the live pair. */
  r?: { store: Store; admission: Admission };
};
/** Per admission state, each origin's last admitted stamp: what the stamp gate compares with. */
const lastStamps = new WeakMap<object, Record<string, Hlc>>();
const lastStampsOf = (a: object): Record<string, Hlc> => {
  let held = lastStamps.get(a);
  if (!held) lastStamps.set(a, (held = {}));
  return held;
};
const cloneAdmission = (a: Admission): Admission => {
  const copy: Admission = {
    settled: { ...a.settled },
    nextVersion: new Map(a.nextVersion),
    admitted: new Set(a.admitted),
  };
  lastStamps.set(copy, { ...lastStampsOf(a) });
  return copy;
};

const keyOfEnv = (e: OpEnvelope) => `${e.origin}#${e.version}`;

/** The highest version of an origin this side has admitted, 0 when none. */
const maxOf = (r: Admission, origin: string): number => {
  let max = 0;
  for (const key of r.admitted) {
    const [o, v] = key.split('#');
    if (o === origin) max = Math.max(max, Number(v));
  }
  return max;
};

/**
 * Deliver with the relay's rule. A duplicate is refused; a version below the origin's maximum is
 * refused as out of order; anything else is admitted. The settled stamp follows the origin's FIRST
 * contiguous run of admitted versions, wherever that run starts: an origin that enters a
 * generation at version n (it lived through a cut, or its first envelope was the cut) settles
 * from n, not from 1. That anchor is sound only because of the order gate — nothing below an
 * admitted version is ever admitted later — and `rule.orderGate: false` exists to show it.
 * Returns whether the envelope was admitted.
 */
const admit = (
  r: Admission,
  e: OpEnvelope,
  rule: Rule = RELAY_RULE,
): boolean => {
  if (r.admitted.has(keyOfEnv(e))) return false;
  if (rule.orderGate && e.version < maxOf(r, e.origin)) return false;
  const last = lastStampsOf(r)[e.origin];
  if (rule.stampGate && last && compareHlc(e.hlc, last) <= 0) return false;
  lastStampsOf(r)[e.origin] = e.hlc;
  r.admitted.add(keyOfEnv(e));
  const next = r.nextVersion.get(e.origin);
  if (next === undefined || e.version === next || rule.settleAtMax) {
    r.nextVersion.set(e.origin, e.version + 1);
    r.settled[e.origin] = e.hlc;
  }
  return true;
};
const stamps = new Map<string, Hlc>();

const PATHS: readonly (readonly Key[])[] = [
  ['a'],
  ['b'],
  ['b', 'c'],
  ['d'],
  ['d', 'e'],
  ['d', 'e', 'f'],
];

const materializeFrom = (regs: ReturnType<Store['checkpoint']>): unknown => {
  const fold = createConvergingApply();
  fold.load(regs);
  return fold.materialize();
};

const stampOf = (fold: Fold): unknown =>
  PATHS.map((path) =>
    fold.stamp([{ kind: 'set', path, next: 0 }]).map((op) => ({
      cites: op.cites,
      epoch: op.epoch,
      kind: op.kind,
      path: op.path,
    })),
  );

/** Retained representation: siblings + watermarks across every register (what GC removes). */
const sizeOf = (regs: ReturnType<Store['checkpoint']>): number =>
  regs.reduce((n, r) => n + r.siblings.length + Object.keys(r.water).length, 0);
const collected = { u: 0, c: 0, recovered: 0, stale: 0, lateEntries: 0 };

// ─── local collection: the rule applied only to the registers an envelope wrote ──────────────

type Regs = ReturnType<Store['checkpoint']>;
/**
 * How a run collects on its C twins. `points`: a full pass at random steps (the proof above).
 * `touched`: after every ingest, the candidate rule on the registers that envelope wrote and on no
 * other. `first-op`: the same on the first op's register alone, which leaves the registers a group
 * of clears wrote, to show the comparison with a full pass has teeth.
 */
type Collect = 'points' | 'touched' | 'first-op';

const regKey = (path: readonly Key[]): string => JSON.stringify(path);
const storeFrom = (regs: Regs): Store => {
  const st = createRegisterStore();
  st.load(regs);
  return st;
};
const foldFrom = (regs: Regs, origin: string, floors: Fold): Fold => {
  const f = createConvergingApply({ origin });
  f.load(regs);
  f.restoreFloors(floors.emissionFloors());
  return f;
};
/** The registers a collection after `e` visits. */
const pathsOf = (e: OpEnvelope, how: Collect): readonly (readonly Key[])[] =>
  (how === 'first-op' ? e.ops.slice(0, 1) : e.ops).map((op) => op.path);
/** What a register state retains, in one order: the siblings and watermarks of every register. */
const retainedOf = (regs: Regs): string =>
  JSON.stringify(
    regs
      .filter((r) => r.siblings.length + Object.keys(r.water).length > 0)
      .map((r) => ({
        path: regKey(r.path),
        siblings: r.siblings
          .map((x) => `${x.origin}@${x.hlc.p}.${x.hlc.l}:${x.kind}`)
          .sort(),
        water: Object.entries(r.water)
          .map(([o, h]) => `${o}@${h.p}.${h.l}`)
          .sort(),
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  );
/** Superseded siblings and watermarks: what a register state holds that no fold reads. */
const garbageOf = (regs: Regs): number =>
  regs.reduce(
    (n, r) =>
      n +
      Object.keys(r.water).length +
      r.siblings.filter((x) => {
        const w = r.water[x.origin];
        return !!w && compareHlc(x.hlc, w) <= 0;
      }).length,
    0,
  );
const local = { garbageU: 0, garbageC: 0, groups: 0, citesAhead: 0, holes: 0 };

// ─── audit: switches and reach counters (not in the proof under audit) ──────────────────────
type Audit = {
  /** Replicas receive only what the relay admitted; the relay runs the real citation gate. */
  readonly relayFirst?: boolean;
  /** Collect at every k-th ingest only. */
  readonly collectEvery?: number;
  /** The root path is one of the written paths. */
  readonly withRoot?: boolean;
  /** Recovery loads the UNcollected twin's checkpoint (a relay older than the change). */
  readonly oldCheckpoint?: boolean;
  /** ...and runs one full pass at load. */
  readonly passAtLoad?: boolean;
  /** The ghost sometimes sends its NEXT version stamped below its previous one. */
  readonly ghostClockBack?: boolean;
};
const reach = {
  runs: 0,
  authored: 0,
  authoredGroups: 0,
  deliveredGroups: 0,
  citesAheadOld: 0,
  citesAheadTrue: 0,
  refusedThenSupersededSibling: 0,
  originsLastRefused: 0,
  refusedCitedByAuthor: 0,
  refusedCitedByAuthorDelivered: 0,
  rootOps: 0,
  tombOverOrUnderLiveSet: 0,
  localRunsWithRecovered: 0,
  recoveredIngests: 0,
  roundTripWhileCiteAhead: 0,
  citationRefusals: 0,
  verdictFlips: 0,
  verdictFlipsOnRefusedDot: 0,
  cVsSweptU: 0,
  nVsU: 0,
  appliedNvsC: 0,
  firstVsSweptU: '',
  firstNvsU: '',
  firstApplied: '',
};
const resetReach = (): void => {
  for (const k of Object.keys(reach) as (keyof typeof reach)[])
    (reach as Record<string, unknown>)[k] =
      typeof reach[k] === 'string' ? '' : 0;
};
const dotId = (o: string, h: Hlc): string => `${o}@${h.p}.${h.l}`;

function run(
  seed: number,
  steps: number,
  withSettle: boolean,
  rule: Rule = RELAY_RULE,
  collect: Collect = 'points',
  audit: Audit = {},
): string | null {
  const rnd = mulberry32(seed);
  stamps.clear();
  reach.runs++;
  const paths: readonly (readonly Key[])[] = audit.withRoot
    ? [[], ...PATHS]
    : PATHS;
  /** dot id → envelope key, to tell a cite whose write has not arrived at a target */
  const dotEnv = new Map<string, string>();
  /** per target, the envelope keys a delivered cite named before they arrived */
  const waiting = new Map<string, Set<string>>();
  let ingests = 0;
  const shouldCollect = (): boolean =>
    !audit.collectEvery || ++ingests % audit.collectEvery === 0;
  /** the relay's first stamp per origin (the exemption's floor) */
  const firstStamp: Record<string, Hlc> = {};
  /** shadow admission under each settled rule, for verdict comparison */
  const shadowContig: Admission = {
    settled: {},
    nextVersion: new Map(),
    admitted: new Set(),
  };
  const shadowMax: Admission = {
    settled: {},
    nextVersion: new Map(),
    admitted: new Set(),
  };
  const origins = ['A', 'B', 'C'];
  const replicas = new Map<string, Replica>();
  /** N: never collected, never reloaded except at a real snapshot round trip */
  const never = new Map<string, Fold>();
  for (const o of origins) {
    never.set(o, createConvergingApply({ origin: o }));
    replicas.set(o, {
      origin: o,
      settled: {},
      nextVersion: new Map(),
      admitted: new Set(),
      u: createConvergingApply({ origin: o }),
      c: createConvergingApply({ origin: o }),
    });
  }
  const relay: RelayPair = {
    settled: {},
    nextVersion: new Map(),
    admitted: new Set(),
    u: createRegisterStore(),
    c: createRegisterStore(),
    log: [],
  };
  /** Every authored envelope, in per-origin order; delivery queues per (origin → target). */
  const authored = new Map<string, OpEnvelope[]>(origins.map((o) => [o, []]));
  const cursor = new Map<string, number>(); // `${from}>${to}` → next index to deliver
  const allDots: { path: readonly Key[]; dot: Dot }[] = [];
  let clock = 100;
  // an origin need not enter the generation at version 1: one that lived through a cut carries its
  // counter on, and a room's creator enters at 2 because its first envelope was the cut
  const entry = (): number => [0, 0, 1, 4, 9][Math.floor(rnd() * 5)];
  const versions = new Map<string, number>(origins.map((o) => [o, entry()]));
  // a writer with no fold of its own, whose configuration breaks per-origin order: now and then it
  // sends a version BELOW the one it entered at, stamped older than everything it sent since
  const GHOST = 'G';
  const ghostEntry = 5 + Math.floor(rnd() * 4);
  let ghostVersion = ghostEntry;
  let ghostStale = 0;
  authored.set(GHOST, []);

  const observe = (): string | null => {
    for (const r of replicas.values()) {
      const mu = JSON.stringify(r.u.materialize());
      const mc = JSON.stringify(r.c.materialize());
      if (mu !== mc)
        return `seed ${seed}: ${r.origin} materializes ${mu} vs compacted ${mc}`;
      const su = JSON.stringify(stampOf(r.u));
      const sc = JSON.stringify(stampOf(r.c));
      if (su !== sc)
        return `seed ${seed}: ${r.origin} stamps ${su} vs compacted ${sc}`;
      // snapshot round trip: a joiner seeded from each checkpoint sees the same document
      const ju = JSON.stringify(materializeFrom(r.u.checkpoint()));
      const jc = JSON.stringify(materializeFrom(r.c.checkpoint()));
      if (ju !== jc)
        return `seed ${seed}: joiner from ${r.origin} sees ${ju} vs ${jc}`;
    }
    for (const path of paths) {
      if (relay.u.maxEpoch(path) !== relay.c.maxEpoch(path)) {
        return `seed ${seed}: relay maxEpoch(${path}) ${relay.u.maxEpoch(path)} vs ${relay.c.maxEpoch(path)}`;
      }
    }
    for (const { path, dot } of allDots) {
      const exempt =
        !!relay.settled[dot.origin] &&
        compareHlc(dot.hlc, relay.settled[dot.origin]) <= 0;
      const au = relay.u.covers(path, dot) || exempt;
      const ac = relay.c.covers(path, dot) || exempt;
      if (au !== ac)
        return `seed ${seed}: relay admission for ${dot.origin}@${dot.hlc.p} on ${path}: ${au} vs ${ac}`;
    }
    const ru = JSON.stringify(materializeFrom(relay.u.checkpoint()));
    const rc = JSON.stringify(materializeFrom(relay.c.checkpoint()));
    if (ru !== rc) return `seed ${seed}: joiner from relay sees ${ru} vs ${rc}`;
    if (relay.r) {
      const rr = JSON.stringify(materializeFrom(relay.r.store.checkpoint()));
      if (rr !== ru)
        return `seed ${seed}: joiner from RECOVERED relay sees ${rr} vs ${ru}`;
      for (const path of PATHS) {
        if (relay.r.store.maxEpoch(path) !== relay.u.maxEpoch(path)) {
          return `seed ${seed}: recovered maxEpoch(${path}) ${relay.r.store.maxEpoch(path)} vs ${relay.u.maxEpoch(path)}`;
        }
      }
      for (const { path, dot } of allDots) {
        const exempt =
          !!relay.settled[dot.origin] &&
          compareHlc(dot.hlc, relay.settled[dot.origin]) <= 0;
        const au = relay.u.covers(path, dot) || exempt;
        const ar = relay.r.store.covers(path, dot) || exempt;
        if (au !== ar)
          return `seed ${seed}: recovered admission for ${dot.origin}@${dot.hlc.p} on ${path}: ${ar} vs ${au}`;
      }
      if (
        JSON.stringify(relay.r.admission.settled) !==
        JSON.stringify(relay.settled)
      ) {
        return `seed ${seed}: recovered settled ${JSON.stringify(relay.r.admission.settled)} vs ${JSON.stringify(relay.settled)}`;
      }
      if (
        [...relay.r.admission.admitted].sort().join() !==
        [...relay.admitted].sort().join()
      ) {
        return `seed ${seed}: recovered admission ranges differ`;
      }
    }
    return null;
  };

  /** Audit-only comparisons; they count, never fail the run. */
  const auditObserve = (): void => {
    if (collect === 'points') return;
    for (const r of replicas.values()) {
      const n = never.get(r.origin) as Fold;
      const view = (f: Fold) =>
        JSON.stringify([
          f.materialize(),
          stampOf(f),
          materializeFrom(f.checkpoint()),
          retainedOf(f.checkpoint()),
        ]);
      const vn = view(n);
      const vu = view(r.u);
      if (vn !== vu) {
        reach.nVsU++;
        if (!reach.firstNvsU)
          reach.firstNvsU = `seed ${seed} ${r.origin}: ${vn} vs ${vu}`;
      }
      const an = JSON.stringify(n.appliedFrontier());
      const ac = JSON.stringify(r.c.appliedFrontier());
      if (an !== ac) {
        reach.appliedNvsC++;
        if (!reach.firstApplied)
          reach.firstApplied = `seed ${seed} ${r.origin}: ${an} vs ${ac}`;
      }
      const swept = foldFrom(r.u.checkpoint(), r.origin, r.u);
      swept.settle(r.settled);
      if (retainedOf(swept.checkpoint()) !== retainedOf(r.c.checkpoint())) {
        reach.cVsSweptU++;
        if (!reach.firstVsSweptU)
          reach.firstVsSweptU = `seed ${seed} ${r.origin}: sweep(U) ${retainedOf(swept.checkpoint())} vs C ${retainedOf(r.c.checkpoint())}`;
      }
    }
    const swept = storeFrom(relay.u.checkpoint());
    swept.settle(relay.settled);
    if (retainedOf(swept.checkpoint()) !== retainedOf(relay.c.checkpoint())) {
      reach.cVsSweptU++;
      if (!reach.firstVsSweptU)
        reach.firstVsSweptU = `seed ${seed} relay: sweep(U) ${retainedOf(swept.checkpoint())} vs C ${retainedOf(relay.c.checkpoint())}`;
    }
  };

  /** The store after the candidate rule ran, in place, on the registers `e` wrote. */
  const storeCollected = (
    store: Store,
    settled: Record<string, Hlc>,
    e: OpEnvelope,
  ): Store => {
    store.settle(settled, pathsOf(e, collect));
    return store;
  };
  /** After `to` ingested `e`: collect in place on its C twin; U never collects. */
  const collectLocal = (to: Replica | RelayPair, e: OpEnvelope): void => {
    if (collect === 'points' || !shouldCollect()) return;
    if ('origin' in to) to.c.settle(to.settled, pathsOf(e, collect));
    else to.c = storeCollected(to.c, to.settled, e);
  };
  /** A full pass over a locally collected state finds nothing left to take. */
  const sweepFindsNothing = (): string | null => {
    if (collect === 'points') return null;
    for (const r of replicas.values()) {
      const regs = r.c.checkpoint();
      const swept = foldFrom(regs, r.origin, r.c);
      swept.settle(r.settled);
      if (retainedOf(regs) !== retainedOf(swept.checkpoint()))
        return `seed ${seed}: ${r.origin} holds what a full pass takes: ${retainedOf(regs)} vs ${retainedOf(swept.checkpoint())}`;
    }
    const sides: [string, Store, Record<string, Hlc>][] = [
      ['relay', relay.c, relay.settled],
    ];
    if (relay.r)
      sides.push(['recovered relay', relay.r.store, relay.r.admission.settled]);
    for (const [name, store, settled] of sides) {
      const regs = store.checkpoint();
      const swept = storeFrom(regs);
      swept.settle(settled);
      if (retainedOf(regs) !== retainedOf(swept.checkpoint()))
        return `seed ${seed}: the ${name} holds what a full pass takes: ${retainedOf(regs)} vs ${retainedOf(swept.checkpoint())}`;
    }
    return null;
  };

  /** Versions the relay refused for good: only their author holds them. */
  const refused = new Set<string>();
  /** The relay's `admits` over a store, with the settled exemption floored at the first stamp. */
  const admitsCite = (
    store: Store,
    settled: Record<string, Hlc>,
    path: readonly Key[],
    c: Dot,
  ): boolean => {
    if (store.covers(path, c)) return true;
    const done = settled[c.origin];
    const floor = firstStamp[c.origin];
    return (
      !!done &&
      compareHlc(c.hlc, done) <= 0 &&
      !!floor &&
      compareHlc(floor, c.hlc) <= 0
    );
  };
  const gateOk = (e: OpEnvelope, store: Store, settled: Record<string, Hlc>) =>
    e.ops.every((op) =>
      (op.cites ?? []).every(
        (c) =>
          (c.origin === e.origin && compareHlc(c.hlc, e.hlc) === 0) ||
          admitsCite(store, settled, op.path, c),
      ),
    );
  const deliver = (e: OpEnvelope, to: Replica | RelayPair) => {
    if (refused.has(keyOfEnv(e))) return;
    const isRelay = !('origin' in to);
    if (isRelay && audit.relayFirst) {
      const fresh =
        !to.admitted.has(keyOfEnv(e)) && e.version >= maxOf(to, e.origin);
      if (fresh) {
        // verdict under both settled rules, over the uncollected store
        const vc = gateOk(e, to.u, shadowContig.settled);
        const vm = gateOk(e, to.u, shadowMax.settled);
        if (vc !== vm) {
          reach.verdictFlips++;
          const onRefused = e.ops.some((op) =>
            (op.cites ?? []).some((c) =>
              refused.has(dotEnv.get(dotId(c.origin, c.hlc)) ?? ''),
            ),
          );
          if (onRefused) reach.verdictFlipsOnRefusedDot++;
        }
        if (!gateOk(e, to.c, to.settled)) {
          refused.add(keyOfEnv(e));
          reach.citationRefusals++;
          return;
        }
      }
    }
    if (isRelay && to.r && admit(to.r.admission, e, rule)) {
      to.r.store.ingest(e); // C8: the recovered twin keeps pace
      reach.recoveredIngests++;
      if (collect !== 'points' && shouldCollect())
        to.r.store = storeCollected(to.r.store, to.r.admission.settled, e);
    }
    if (isRelay) {
      // refused version below, and this write lands on a register holding its origin's
      // superseded sibling
      const holeBelow = [...refused].some((k) => {
        const [o, v] = k.split('#');
        return o === e.origin && Number(v) < e.version;
      });
      if (holeBelow && !to.admitted.has(keyOfEnv(e))) {
        const regs = to.u.checkpoint();
        const hit = e.ops.some((op) => {
          const reg = regs.find((r) => regKey(r.path) === regKey(op.path));
          const s = reg?.siblings.find((x) => x.origin === e.origin);
          const w = reg?.water[e.origin];
          return !!s && !!w && compareHlc(s.hlc, w) <= 0;
        });
        if (hit) reach.refusedThenSupersededSibling++;
      }
    }
    if (!admit(to, e, rule)) return; // C5: duplicate or out-of-order refused, never ingested
    if (isRelay) {
      if (!firstStamp[e.origin]) firstStamp[e.origin] = e.hlc;
      admit(shadowContig, e, RELAY_RULE);
      admit(shadowMax, e, { orderGate: true, settleAtMax: true });
    }
    const tname = isRelay ? 'relay' : (to as Replica).origin;
    const wait = waiting.get(tname) ?? new Set<string>();
    waiting.set(tname, wait);
    wait.delete(keyOfEnv(e));
    for (const op of e.ops)
      for (const c of op.cites ?? []) {
        const k = dotEnv.get(dotId(c.origin, c.hlc));
        if (c.origin !== e.origin && k && !to.admitted.has(k)) {
          reach.citesAheadTrue++;
          wait.add(k);
        }
      }
    if (e.ops.length > 1) reach.deliveredGroups++;
    if (
      e.origin !== GHOST &&
      e.ops.some((op) =>
        (op.cites ?? []).some(
          (c) =>
            c.origin === e.origin &&
            refused.has(dotEnv.get(dotId(c.origin, c.hlc)) ?? ''),
        ),
      )
    )
      reach.refusedCitedByAuthorDelivered++;
    if (!isRelay) never.get((to as Replica).origin)?.ingest(e);
    if (collect !== 'points') {
      if (e.ops.length > 1) local.groups++;
      const ahead = e.ops.some((op) =>
        (op.cites ?? []).some((c) => {
          const done = to.settled[c.origin];
          return (
            c.origin !== e.origin && (!done || compareHlc(c.hlc, done) > 0)
          );
        }),
      );
      if (ahead) local.citesAhead++;
    }
    to.u.ingest(e);
    to.c.ingest(e);
    collectLocal(to, e);
    if (!('origin' in to)) to.log.push(e);
  };

  for (let step = 0; step < steps; step++) {
    const r = rnd();
    if (r < 0.35) {
      // author: cites and epoch come from the replica's own (uncompacted) fold
      const o = origins[Math.floor(rnd() * origins.length)];
      const rep = replicas.get(o) as Replica;
      const path = paths[Math.floor(rnd() * paths.length)];
      const k = rnd();
      const base =
        k < 0.6
          ? ({ kind: 'set', path, next: Math.floor(rnd() * 5) } as const)
          : k < 0.85
            ? ({ kind: 'delete', path, prev: undefined } as const)
            : ({ kind: 'clear', path } as const);
      let ops = rep.u.stamp([base], { bump: rnd() < 0.15 });
      // the protocol does not enforce epoch carry: a citing op may carry a LOWER epoch than the
      // sibling it supersedes (the relay only gates upward bumps). Generate what is admissible,
      // not what a well-behaved client emits.
      if (rnd() < 0.25)
        ops = ops.map((op) => ({
          ...op,
          epoch: Math.floor(rnd() * (op.epoch + 1)),
        }));
      clock += 1 + Math.floor(rnd() * 3);
      const v = (versions.get(o) as number) + 1;
      versions.set(o, v);
      const hlc = { p: clock, l: 0 };
      const e = env(o, v, hlc, ops);
      stamps.set(keyOfEnv(e), hlc);
      dotEnv.set(dotId(o, hlc), keyOfEnv(e));
      reach.authored++;
      if (ops.length > 1) reach.authoredGroups++;
      for (const op of ops) {
        if (op.path.length === 0) reach.rootOps++;
        if (
          op.cites.some(
            (c) =>
              c.origin === o &&
              refused.has(dotEnv.get(dotId(c.origin, c.hlc)) ?? ''),
          )
        )
          reach.refusedCitedByAuthor++;
        if (op.kind !== 'set') {
          const ancestors = op.path.map((_, i) => op.path.slice(0, i));
          const above = ancestors.some((p) =>
            rep.u.liveAt(p).some((s) => s.kind === 'set'),
          );
          const under = rep.u
            .liveUnder(op.path)
            .some(
              (r) =>
                r.path.length > op.path.length &&
                r.siblings.some((s) => s.kind === 'set'),
            );
          if (above || under) reach.tombOverOrUnderLiveSet++;
        }
      }
      (authored.get(o) as OpEnvelope[]).push(e);
      for (const op of ops)
        allDots.push({ path: op.path, dot: { origin: o, hlc } });
      // local ingest on both twins (the author applies its own write at once)
      rep.admitted.add(keyOfEnv(e));
      rep.u.ingest(e, { local: true });
      rep.c.ingest(e, { local: true });
      never.get(o)?.ingest(e, { local: true });
      const next = rep.nextVersion.get(o);
      if (next === undefined || v === next) {
        rep.nextVersion.set(o, v + 1);
        rep.settled[o] = hlc;
      }
      collectLocal(rep, e);
      if (rule.refusals && rnd() < 0.08) {
        refused.add(keyOfEnv(e));
        local.holes++;
      }
    } else if (r < 0.42) {
      // the ghost writes: usually its next version, sometimes a stale one from below its entry
      const path = PATHS[Math.floor(rnd() * PATHS.length)];
      const stale =
        ghostVersion > ghostEntry && ghostStale < ghostEntry - 1 && rnd() < 0.3;
      clock += 1;
      const v = stale ? ++ghostStale : ++ghostVersion;
      const back = !stale && audit.ghostClockBack && rnd() < 0.3;
      const hlc = stale
        ? { p: 1 + ghostStale, l: 0 }
        : back
          ? { p: Math.max(50, clock - 1 - Math.floor(rnd() * 15)), l: 0 }
          : { p: clock, l: 0 };
      const ops: SyncOp[] = [
        { kind: 'set', path, next: `ghost-${v}`, cites: [], epoch: 0 },
      ];
      const e = env(GHOST, v, hlc, ops);
      stamps.set(keyOfEnv(e), hlc);
      dotEnv.set(dotId(GHOST, hlc), keyOfEnv(e));
      (authored.get(GHOST) as OpEnvelope[]).push(e);
      allDots.push({ path, dot: { origin: GHOST, hlc } });
    } else if (r < 0.8) {
      // deliver the next envelope from one origin to one target (per-origin FIFO, arbitrary across origins)
      const senders = [...origins, GHOST];
      const from = senders[Math.floor(rnd() * senders.length)];
      const targets: (Replica | RelayPair)[] = [...replicas.values()].filter(
        (x) => x.origin !== from,
      );
      targets.push(relay);
      const to = targets[Math.floor(rnd() * targets.length)];
      const key = `${from}>${'origin' in to ? to.origin : 'relay'}`;
      const i = cursor.get(key) ?? 0;
      const queue = authored.get(from) as OpEnvelope[];
      // relay-first: a replica gets an envelope only once the relay has judged it
      const judged = (j: number): boolean =>
        !audit.relayFirst ||
        !('origin' in to) ||
        (cursor.get(`${from}>relay`) ?? 0) > j;
      if (i < queue.length && judged(i)) {
        if (
          !audit.relayFirst ||
          !('origin' in to) ||
          relay.admitted.has(keyOfEnv(queue[i]))
        )
          deliver(queue[i], to);
        cursor.set(key, i + 1);
      }
      // sometimes re-deliver an older one (a duplicate)
      if (rnd() < 0.2 && i > 0) {
        const dup = queue[Math.floor(rnd() * i)];
        if (
          !audit.relayFirst ||
          !('origin' in to) ||
          relay.admitted.has(keyOfEnv(dup))
        )
          deliver(dup, to);
      }
    } else if (r < 0.93) {
      // collect garbage on one C twin with the candidate rule (or the old rule, to show teeth)
      const targets: (Replica | RelayPair)[] = [...replicas.values(), relay];
      const to = targets[Math.floor(rnd() * targets.length)];
      if (collect !== 'points') {
        // local collection has no pass of its own: the step is spent
      } else if (withSettle) {
        to.c.settle(to.settled);
        if (!('origin' in to) && to.r && rnd() < 0.5)
          to.r.store.settle(to.r.admission.settled);
      } else {
        // over-eager: every origin taken as settled at the latest stamp seen, received or not
        const latest = [...stamps.values()].reduce<Hlc>(
          (m, h) => (compareHlc(h, m) > 0 ? h : m),
          { p: 0, l: 0 },
        );
        to.c.settle({ A: latest, B: latest, C: latest, G: latest });
      }
    } else if (r < 0.975) {
      // C8: checkpoint the collecting relay twin now, or recover from an earlier checkpoint by
      // replaying the envelopes admitted since (in sequence order, through the same admission
      // rule, collecting at its own points) — the recovered twin then runs alongside
      if (!relay.checkpoint || rnd() < 0.5) {
        relay.checkpoint = {
          at: relay.log.length,
          registers: relay.c.checkpoint(),
          uRegisters: relay.u.checkpoint(),
          admission: cloneAdmission(relay),
        };
      } else {
        let store = createRegisterStore();
        store.load(
          audit.oldCheckpoint
            ? relay.checkpoint.uRegisters
            : relay.checkpoint.registers,
        );
        const admission = cloneAdmission(relay.checkpoint.admission);
        if (audit.passAtLoad) store.settle(admission.settled);
        for (const e of relay.log.slice(relay.checkpoint.at)) {
          if (!admit(admission, e, rule)) continue;
          store.ingest(e);
          reach.recoveredIngests++;
          if (collect !== 'points' && shouldCollect())
            store = storeCollected(store, admission.settled, e);
          else if (rnd() < 0.3) store.settle(admission.settled);
        }
        relay.r = { store, admission };
      }
    } else {
      // snapshot round trip on one replica's C twin (and U, symmetrically)
      const rep = [...replicas.values()][Math.floor(rnd() * replicas.size)];
      // a reload: registers from the snapshot, and the replica's own emission floors from local
      // persistence (C4's client half — a floor whose own sibling was collected has no other source)
      const fresh = (from: Fold) => {
        const f = createConvergingApply({ origin: rep.origin });
        f.load(from.checkpoint());
        f.restoreFloors(from.emissionFloors());
        return f;
      };
      if ((waiting.get(rep.origin)?.size ?? 0) > 0)
        reach.roundTripWhileCiteAhead++;
      rep.u = fresh(rep.u);
      rep.c = fresh(rep.c);
      never.set(rep.origin, fresh(never.get(rep.origin) as Fold));
      if (rnd() < 0.5) {
        if ((waiting.get('relay')?.size ?? 0) > 0)
          reach.roundTripWhileCiteAhead++;
        const freshStore = (from: Store) => {
          const st = createRegisterStore();
          st.load(from.checkpoint());
          return st;
        };
        relay.u = freshStore(relay.u);
        relay.c = freshStore(relay.c);
      }
    }
    const violation = observe() ?? sweepFindsNothing();
    if (violation) return violation + ` (step ${step})`;
    auditObserve();
  }
  for (const o of origins) {
    const q = authored.get(o) as OpEnvelope[];
    if (q.length && refused.has(keyOfEnv(q[q.length - 1])))
      reach.originsLastRefused++;
  }
  if (collect !== 'points' && relay.r) reach.localRunsWithRecovered++;
  if (collect !== 'points') {
    // drain: everything authored reaches everyone, then nothing dead is left anywhere
    const everyone: (Replica | RelayPair)[] = audit.relayFirst
      ? [relay, ...replicas.values()]
      : [...replicas.values(), relay];
    for (const [from, queue] of authored) {
      for (const to of everyone) {
        if ('origin' in to && to.origin === from) continue;
        const key = `${from}>${'origin' in to ? to.origin : 'relay'}`;
        for (let i = cursor.get(key) ?? 0; i < queue.length; i++)
          if (
            !audit.relayFirst ||
            !('origin' in to) ||
            relay.admitted.has(keyOfEnv(queue[i]))
          )
            deliver(queue[i], to);
        cursor.set(key, queue.length);
      }
    }
    const violation = observe() ?? sweepFindsNothing();
    if (violation) return violation + ' (after the drain)';
    for (const to of everyone) {
      local.garbageU += garbageOf(to.u.checkpoint());
      local.garbageC += garbageOf(to.c.checkpoint());
    }
  }
  for (const r of replicas.values()) {
    collected.u += sizeOf(r.u.checkpoint());
    collected.c += sizeOf(r.c.checkpoint());
  }
  collected.u += sizeOf(relay.u.checkpoint());
  collected.c += sizeOf(relay.c.checkpoint());
  if (relay.r) collected.recovered += 1;
  collected.stale += ghostStale;
  collected.lateEntries += origins.filter(
    (o) => (authored.get(o) as OpEnvelope[])[0]?.version > 1,
  ).length;
  return null;
}

// ─── the audit ───────────────────────────────────────────────────────────────

const HOLES: Rule = { orderGate: true, refusals: true };
const AT_MAX: Rule = { orderGate: true, refusals: true, settleAtMax: true };

const categoryOf = (v: string): string =>
  /full pass takes/.test(v)
    ? 'sweep'
    : /RECOVERED|recovered/.test(v)
      ? 'recovered'
      : /materializes/.test(v)
        ? 'materialize'
        : /stamps/.test(v)
          ? 'stamp'
          : /joiner/.test(v)
            ? 'joiner'
            : /admission/.test(v)
              ? 'admission'
              : /maxEpoch/.test(v)
                ? 'epoch'
                : 'other';

const sweepSeeds = (
  seeds: number,
  rule: Rule,
  collect: Collect,
  audit: Audit = {},
) => {
  resetReach();
  local.citesAhead = 0;
  local.garbageC = 0;
  local.garbageU = 0;
  const cats: Record<string, number> = {};
  let first = '';
  for (let seed = 0; seed < seeds; seed++) {
    const v = run(seed, 80, true, rule, collect, audit);
    if (v) {
      const c = categoryOf(v);
      cats[c] = (cats[c] ?? 0) + 1;
      if (!first) first = v.slice(0, 400);
    }
  }
  return {
    cats,
    first,
    reach: { ...reach, citesAheadOld: local.citesAhead },
    garbageC: local.garbageC,
    garbageU: local.garbageU,
  };
};

describe('audit: local collection proof', () => {
  // Q3 reach, and Q1/Q2: the proof's own setting (touched, relay rule, no refusals)
  it('reach, emulation fidelity and a stronger store check, relay rule', async () => {
    const out = sweepSeeds(600, RELAY_RULE, 'touched');
    await report('touched/RELAY_RULE', out);
    expect(out.cats).toEqual({});
    const r = out.reach;
    expect(r.authoredGroups).toBeGreaterThan(2000);
    expect(r.citesAheadTrue).toBeGreaterThan(2000);
    expect(r.tombOverOrUnderLiveSet).toBeGreaterThan(2000);
    expect(r.localRunsWithRecovered).toBeGreaterThan(300);
    expect(r.roundTripWhileCiteAhead).toBeGreaterThan(50);
    // vacuous for the root: the generator never writes the root path (PATHS has no [])
    expect(r.rootOps).toBe(0);
    // reloading a fold changes nothing observe() reads: N (never reloaded) equals U at every step
    expect(r.nVsU).toBe(0);
    // stronger than the fixpoint check: locally collected C equals a full pass over U, every step
    expect(r.cVsSweptU).toBe(0);
    // but the reload drops appliedFrontier knowledge that an in-place collection keeps; observe() never reads it
    expect(r.appliedNvsC).toBeGreaterThan(1000);
  }, 300_000);

  it("reach with refusals, settle at max (the proof's D3 setting)", async () => {
    const out = sweepSeeds(600, AT_MAX, 'touched');
    await report('touched/AT_MAX', out);
    expect(out.cats).toEqual({});
    expect(out.garbageC).toBe(0);
    expect(out.reach.refusedThenSupersededSibling).toBeGreaterThan(100);
    expect(out.reach.originsLastRefused).toBeGreaterThan(50);
    // the model admits every cite of a refused dot: the real relay (citation gate) refuses the first ones
    expect(out.reach.refusedCitedByAuthorDelivered).toBeGreaterThan(1000);
    expect(out.reach.cVsSweptU).toBe(0);
  }, 300_000);

  // Q4: with the real citation gate and relay-first delivery
  it('relay-first with the citation gate: still unobservable, and settle-at-max changes relay verdicts', async () => {
    const max = sweepSeeds(600, AT_MAX, 'touched', { relayFirst: true });
    await report('relayFirst/AT_MAX', max);
    expect(max.cats).toEqual({});
    expect(max.garbageC).toBe(0);
    // the switch of recordAdmission is an admission change too: cites of a refused dot flip from
    // refused to admitted once a later version is admitted; the proof has no gate and cannot see it
    expect(max.reach.verdictFlips).toBeGreaterThan(100);
    expect(max.reach.verdictFlipsOnRefusedDot).toBe(max.reach.verdictFlips);
    const contig = sweepSeeds(600, HOLES, 'touched', { relayFirst: true });
    await report('relayFirst/HOLES', contig);
    expect(contig.cats).toEqual({});
    // today's rule refuses every later cite of a refused dot: a cascade the model never produces
    expect(contig.reach.refusedCitedByAuthorDelivered).toBe(0);
    expect(contig.reach.citationRefusals).toBeGreaterThan(
      max.reach.citationRefusals,
    );
  }, 300_000);

  // Q5: the switches
  it('collecting at every other ingest is caught only by the fixpoint check, never by an observation', async () => {
    const out = sweepSeeds(300, AT_MAX, 'touched', { collectEvery: 2 });
    await report('every2/AT_MAX', out);
    expect(Object.keys(out.cats)).toEqual(['sweep']);
  }, 300_000);

  it('first-op teeth trip the fixpoint check only; the order-gate teeth trip observations', async () => {
    const first = sweepSeeds(200, RELAY_RULE, 'first-op');
    await report('teeth/first-op', first);
    expect(Object.keys(first.cats)).toEqual(['sweep']);
    const gate = sweepSeeds(200, { ...AT_MAX, orderGate: false }, 'touched');
    await report('teeth/noOrderGate/AT_MAX', gate);
    expect(gate.cats['stamp'] ?? 0).toBeGreaterThan(0);
  }, 300_000);

  it('the pass at hydrate is needed, and the proof under audit never loads an uncollected checkpoint', async () => {
    const noPass = sweepSeeds(300, AT_MAX, 'touched', { oldCheckpoint: true });
    await report('oldCheckpoint/noPass', noPass);
    expect(noPass.cats['sweep'] ?? 0).toBeGreaterThan(0);
    const pass = sweepSeeds(300, AT_MAX, 'touched', {
      oldCheckpoint: true,
      passAtLoad: true,
    });
    await report('oldCheckpoint/pass', pass);
    expect(pass.cats).toEqual({});
  }, 300_000);

  it('the root path, when written, breaks nothing', async () => {
    const out = sweepSeeds(600, AT_MAX, 'touched', { withRoot: true });
    await report('root/AT_MAX', out);
    expect(out.cats).toEqual({});
    expect(out.reach.rootOps).toBeGreaterThan(1000);
  }, 300_000);

  // A writer whose clock went back. Version order alone does not stop it, and the settled stamp
  // then claims what has not arrived; the stamp gate refuses the write.
  it('with the stamp gate a writer whose later version carries a lower stamp changes nothing', async () => {
    const out = sweepSeeds(300, { ...AT_MAX, stampGate: true }, 'touched', {
      ghostClockBack: true,
    });
    expect(out.cats).toEqual({});
    expect(out.garbageC).toBe(0);
  }, 300_000);

  it('with the stamp gate and the citation gate, relay first: unobservable and nothing dead stays', async () => {
    const out = sweepSeeds(300, { ...AT_MAX, stampGate: true }, 'touched', {
      ghostClockBack: true,
      relayFirst: true,
      withRoot: true,
    });
    expect(out.cats).toEqual({});
    expect(out.garbageC).toBe(0);
  }, 300_000);

  it('without the stamp gate that writer is observable, under full passes at random points too (today), and far more often under local collection', async () => {
    const pts = sweepSeeds(300, RELAY_RULE, 'points', { ghostClockBack: true });
    await report('ghostClockBack/points/RELAY_RULE', pts);
    const loc = sweepSeeds(300, AT_MAX, 'touched', { ghostClockBack: true });
    const n = (c: Record<string, number>) =>
      Object.values(c).reduce((a, b) => a + b, 0);
    expect(n(pts.cats)).toBeGreaterThan(0);
    expect(n(loc.cats)).toBeGreaterThan(n(pts.cats));
  }, 300_000);
});
