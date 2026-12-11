import {
  admits,
  createRegisterStore,
  extentOf,
  MESH_PROTO_VERSION,
  type CoverContext,
  type Hlc,
  type Key,
  type OpEnvelope,
} from '@mmstack/mesh-protocol';
import { createConvergingApply } from '@mmstack/primitives/core';
import { describe, expect, it } from 'vitest';

// ─────────────────────────────────────────────────────────────────────────────
// Local collection across generation cuts.
//
// `compaction.model.spec.ts` delivers envelopes straight from author to replica and has no cut.
// Here everything goes through a relay with a log: clients send, the relay judges (generation
// fence, duplicate, remembered refusal, version order, stamp order, the real `admits`), and
// clients read the log in order. A cut replaces the relay's registers with the real
// `compactionSeed`, clears the generation's admission evidence and re-welcomes every client with a
// snapshot; a client installs it and replays the own writes the relay has not receipted.
//
// Subjects are the real register store and the real client fold, each as a twin: U never collects,
// C collects after every ingest on the registers that envelope wrote. A cut and a snapshot are the
// same operation on both. A client that installs a snapshot loads U from the relay's U and C from
// the relay's C, so what a collected snapshot can change is compared too.
//
// The bound a replica collects with: per origin, the later of its settled stamp (the highest
// version admitted in this generation) and the cut's `preCutMax` (the highest stamp the room
// admitted from it before the cut).
// ─────────────────────────────────────────────────────────────────────────────

type Fold = ReturnType<typeof createConvergingApply>;
type Store = ReturnType<typeof createRegisterStore>;
type Regs = ReturnType<Store['checkpoint']>;
type Stamps = Record<string, Hlc>;

type Rules = {
  /** The collection bound includes `preCutMax`. */
  readonly cutBound: boolean;
  /** After a cut the stamp gate starts from `preCutMax`, on the relay and in what a client installs. */
  readonly cutFloor: boolean;
  /** A client does not replay an own pending write the snapshot's evidence already rules out. */
  readonly replayBarrier: boolean;
  readonly cuts: boolean;
  /**
   * A client may restart under a new origin while writes of its earlier origin are still pending:
   * one session, two origins. Only then can a write cite a refused dot of another origin.
   */
  readonly restarts?: boolean;
  /**
   * Cuts whose seed is supplied instead of read from the room: a migration's root write, an
   * earlier checkpoint of the room (a rollback), or a checkpoint that enters with the room's
   * evidence gone (a restore without its record). Clients discard their pending writes.
   */
  readonly supplied?: boolean;
  /**
   * What a supplied seed's watermarks count toward: the collection bound and the stamp-gate
   * floor, or neither (`preCutMax` as the relay computes it today).
   */
  readonly seedWater: 'both' | 'none';
  /** The collected store runs one full pass where a supplied seed enters. */
  readonly boundaryPass: boolean;
  /**
   * What the uncollected twin of a client starts a generation with as its emission floors: the
   * epochs of its own values the seed holds live, or (`raw`) of every own value the seed holds,
   * superseded ones included, as the fold's `load` recovers them.
   */
  readonly baselineFloors: 'live' | 'raw';
  /** Writers may stamp an epoch below the one their fold computed. */
  readonly forgedEpochs: boolean;
  /** A writer's clock may run behind the room's; it never stamps at or below its own last stamp. */
  readonly clockBack?: boolean;
};
const RULES: Rules = {
  cutBound: true,
  cutFloor: true,
  replayBarrier: true,
  cuts: true,
  seedWater: 'both',
  boundaryPass: true,
  baselineFloors: 'live',
  forgedEpochs: true,
};

const compareHlc = (a: Hlc, b: Hlc): number =>
  a.p !== b.p ? a.p - b.p : a.l - b.l;

const mulberry32 = (seed: number): (() => number) => {
  let a = (seed + 0x9e3779b9) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const PATHS: readonly (readonly Key[])[] = [
  ['a'],
  ['b'],
  ['b', 'c'],
  ['d'],
  ['d', 'e'],
  ['d', 'e', 'f'],
];

const keyOf = (e: OpEnvelope): string => `${e.origin}#${e.version}`;
const regKey = (path: readonly Key[]): string => JSON.stringify(path);

const storeFrom = (regs: Regs): Store => {
  const st = createRegisterStore();
  st.load(regs);
  return st;
};
const foldFrom = (regs: Regs, origin: string, floors?: Fold): Fold => {
  const f = createConvergingApply({ origin });
  f.load(regs);
  if (floors) f.restoreFloors(floors.emissionFloors());
  return f;
};
type Floors = ReturnType<Fold['emissionFloors']>;
/** A fold over `regs` whose emission floors are exactly `floors`. */
const foldWith = (regs: Regs, origin: string, floors: Floors): Fold => {
  const f = createConvergingApply({ origin });
  f.load(regs);
  f.clearFloors();
  f.restoreFloors(floors);
  return f;
};
/** The epochs of `origin`'s own values that `regs` holds live. */
const liveFloors = (regs: Regs, origin: string): Floors =>
  regs.flatMap((r) => {
    const own = r.siblings.find((x) => x.origin === origin);
    const w = r.water[origin];
    return own && own.epoch > 0 && (!w || compareHlc(own.hlc, w) > 0)
      ? [{ path: r.path, epoch: own.epoch }]
      : [];
  });
/** The registers a collection after `e` visits: the ones it wrote. */
const pathsOf = (e: OpEnvelope): readonly (readonly Key[])[] =>
  e.ops.map((op) => op.path);
const retainedOf = (regs: Regs): string =>
  JSON.stringify(
    regs
      .filter((r) => r.siblings.length + Object.keys(r.water).length > 0)
      .map((r) => ({
        path: regKey(r.path),
        siblings: r.siblings
          .map((x) => `${x.origin}@${x.hlc.p}.${x.hlc.l}:${x.kind}:${x.epoch}`)
          .sort(),
        water: Object.entries(r.water)
          .map(([o, h]) => `${o}@${h.p}.${h.l}`)
          .sort(),
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  );
const seedOf = (regs: Regs): string =>
  JSON.stringify(
    [...regs]
      .map((r) => ({
        ...r,
        path: regKey(r.path),
        // the order siblings are held in is not part of a seed
        siblings: r.siblings.map((x) => JSON.stringify(x)).sort(),
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  );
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
const materializeFrom = (regs: Regs): string => {
  const fold = createConvergingApply();
  fold.load(regs);
  return JSON.stringify(fold.materialize());
};
const stampOf = (fold: Fold): string =>
  JSON.stringify(
    PATHS.map((path) =>
      fold.stamp([{ kind: 'set', path, next: 0 }]).map((op) => ({
        cites: op.cites,
        epoch: op.epoch,
        kind: op.kind,
        path: op.path,
      })),
    ),
  );

type Snapshot = {
  readonly gen: number;
  /** The log position a client that installs it reads on from. */
  at: number;
  readonly regsU: Regs;
  readonly regsC: Regs;
  readonly settled: Stamps;
  readonly lastStamp: Stamps;
  readonly maxVersion: ReadonlyMap<string, number>;
  readonly receipts: ReadonlySet<string>;
  readonly preCutMax: Stamps;
  /** The first generation whose pending writes a client may still replay. */
  readonly replayBase: number;
};
type Entry =
  | { readonly kind: 'env'; readonly gen: number; readonly env: OpEnvelope }
  | { readonly kind: 'cut'; readonly snapshot: Snapshot };

type Relay = {
  gen: number;
  u: Store;
  c: Store;
  settled: Stamps;
  lastStamp: Stamps;
  firstStamp: Stamps;
  everMax: Stamps;
  preCutMax: Stamps;
  extentU: ReturnType<typeof extentOf>;
  extentC: ReturnType<typeof extentOf>;
  replayBase: number;
  maxVersion: Map<string, number>;
  receipts: Set<string>;
  refused: Set<string>;
  log: Entry[];
};
type Client = {
  origin: string;
  /** Every origin this session has written as. */
  owned: Set<string>;
  restarts: number;
  gen: number;
  u: Fold;
  c: Fold;
  settled: Stamps;
  lastStamp: Stamps;
  maxVersion: Map<string, number>;
  preCutMax: Stamps;
  held: Set<string>;
  /** Own writes the relay has not receipted, in version order. */
  pending: OpEnvelope[];
  sent: number;
  cursor: number;
  version: number;
};

const reach = {
  cuts: 0,
  migrations: 0,
  rollbacks: 0,
  recordless: 0,
  discarded: 0,
  passNeeded: 0,
  waterNeeded: 0,
  installs: 0,
  replayed: 0,
  barred: 0,
  refusals: 0,
  citationRefusals: 0,
  generationDrops: 0,
  stampRefusals: 0,
  boundNeeded: 0,
  restarts: 0,
  garbageU: 0,
  garbageC: 0,
};
const resetReach = (): void => {
  for (const k of Object.keys(reach) as (keyof typeof reach)[]) reach[k] = 0;
};

function run(seed: number, steps: number, rules: Rules): string | null {
  const rnd = mulberry32(seed);
  let clock = 100;
  let violation: string | null = null;
  const fail = (what: string): void => {
    violation ??= `seed ${seed}: ${what}`;
  };

  const boundOf = (settled: Stamps, preCutMax: Stamps): Stamps => {
    if (!rules.cutBound) return settled;
    const out: Stamps = { ...preCutMax };
    for (const [o, h] of Object.entries(settled)) {
      const pre = out[o];
      if (!pre || compareHlc(h, pre) > 0) out[o] = h;
    }
    return out;
  };

  const relay: Relay = {
    gen: 0,
    u: createRegisterStore(),
    c: createRegisterStore(),
    settled: {},
    lastStamp: {},
    firstStamp: {},
    everMax: {},
    preCutMax: {},
    extentU: {},
    extentC: {},
    replayBase: 0,
    maxVersion: new Map(),
    receipts: new Set(),
    refused: new Set(),
    log: [],
  };
  const clients = ['A', 'B', 'C'].map((origin): Client => ({
    origin,
    owned: new Set([origin]),
    restarts: 0,
    gen: 0,
    u: createConvergingApply({ origin }),
    c: createConvergingApply({ origin }),
    settled: {},
    lastStamp: {},
    maxVersion: new Map(),
    preCutMax: {},
    held: new Set(),
    pending: [],
    sent: 0,
    cursor: 0,
    version: 0,
  }));
  /** The one session whose clock is broken; what it sees of its own refused writes is not compared. */
  const faulty = rules.clockBack ? clients[2] : undefined;

  const collectStore = (store: Store, bound: Stamps, e: OpEnvelope): Store => {
    store.settle(bound, pathsOf(e));
    return store;
  };
  const collectClient = (x: Client, e: OpEnvelope): void => {
    x.c.settle(boundOf(x.settled, x.preCutMax), pathsOf(e));
  };

  const snapshotOf = (): Snapshot => ({
    gen: relay.gen,
    at: relay.log.length,
    regsU: relay.u.checkpoint(),
    regsC: relay.c.checkpoint(),
    settled: { ...relay.settled },
    lastStamp: { ...relay.lastStamp },
    maxVersion: new Map(relay.maxVersion),
    receipts: new Set(relay.receipts),
    preCutMax: { ...relay.preCutMax },
    replayBase: relay.replayBase,
  });

  const coverCtx = (extent: Relay['extentU']): CoverContext => ({
    extent,
    preCutMax: relay.preCutMax,
    firstStamp: (o) => relay.firstStamp[o],
    settled: (o) => relay.settled[o],
  });
  const gate = (
    store: Store,
    extent: Relay['extentU'],
    e: OpEnvelope,
  ): boolean =>
    e.ops.every((op) =>
      (op.cites ?? []).every(
        (c) =>
          (c.origin === e.origin && compareHlc(c.hlc, e.hlc) === 0) ||
          admits(store, coverCtx(extent), op.path, c),
      ),
    );

  /** One envelope reaches the relay, sent by a client that holds generation `gen`. */
  const judge = (e: OpEnvelope, gen: number): void => {
    const key = keyOf(e);
    if (gen !== relay.gen) {
      reach.generationDrops++;
      return;
    }
    if (relay.receipts.has(key) || relay.refused.has(key)) return;
    if (e.version < (relay.maxVersion.get(e.origin) ?? 0)) return;
    const last = relay.lastStamp[e.origin];
    if (last && compareHlc(e.hlc, last) <= 0) {
      reach.stampRefusals++;
      return;
    }
    const byU = gate(relay.u, relay.extentU, e);
    const byC = gate(relay.c, relay.extentC, e);
    if (byU !== byC)
      fail(
        `the citation gate answers ${byU} uncollected and ${byC} collected for ${key}`,
      );
    if (!byC) {
      relay.refused.add(key);
      reach.citationRefusals++;
      return;
    }
    if (rnd() < 0.06) {
      relay.refused.add(key);
      reach.refusals++;
      return;
    }
    relay.receipts.add(key);
    relay.maxVersion.set(e.origin, e.version);
    relay.lastStamp[e.origin] = e.hlc;
    relay.settled[e.origin] = e.hlc;
    relay.everMax[e.origin] = e.hlc;
    relay.firstStamp[e.origin] ??= e.hlc;
    relay.u.ingest(e);
    relay.c.ingest(e);
    relay.c = collectStore(relay.c, boundOf(relay.settled, relay.preCutMax), e);
    relay.log.push({ kind: 'env', gen: relay.gen, env: e });
  };

  const own = (x: Client, e: OpEnvelope): void => {
    x.u.ingest(e, { local: true });
    x.c.ingest(e, { local: true });
    const had = x.settled[e.origin];
    if (x !== faulty || !had || compareHlc(e.hlc, had) > 0) {
      x.settled[e.origin] = e.hlc;
      x.lastStamp[e.origin] = e.hlc;
    }
    x.maxVersion.set(e.origin, e.version);
    x.held.add(keyOf(e));
    collectClient(x, e);
  };

  const install = (x: Client, snap: Snapshot): void => {
    reach.installs++;
    const cut = snap.gen !== x.gen;
    const discard = x.gen < snap.replayBase;
    // a generation change drops the emission floors; the same generation keeps them
    x.u =
      rules.baselineFloors === 'live'
        ? foldWith(
            snap.regsU,
            x.origin,
            cut ? liveFloors(snap.regsU, x.origin) : x.u.emissionFloors(),
          )
        : foldFrom(snap.regsU, x.origin, cut ? undefined : x.u);
    x.c = foldFrom(snap.regsC, x.origin, cut ? undefined : x.c);
    x.gen = snap.gen;
    x.settled = { ...snap.settled };
    x.lastStamp = { ...snap.lastStamp };
    x.maxVersion = new Map(snap.maxVersion);
    x.preCutMax = { ...snap.preCutMax };
    x.held = new Set();
    x.cursor = snap.at;
    x.sent = 0;
    if (discard) reach.discarded += x.pending.length;
    const replay = discard
      ? []
      : x.pending.filter((e) => !snap.receipts.has(keyOf(e)));
    x.pending = [];
    for (const e of replay) {
      const last = x.lastStamp[e.origin];
      const ruledOut =
        e.version < (x.maxVersion.get(e.origin) ?? 0) ||
        (!!last && compareHlc(e.hlc, last) <= 0);
      if (rules.replayBarrier && ruledOut) {
        reach.barred++;
        continue;
      }
      reach.replayed++;
      x.pending.push(e);
      own(x, e);
    }
  };

  const cut = (): void => {
    reach.cuts++;
    const seedU = relay.u.compactionSeed();
    const seedC = relay.c.compactionSeed();
    if (seedOf(seedU) !== seedOf(seedC))
      fail(`the cut's seed differs: ${seedOf(seedU)} vs ${seedOf(seedC)}`);
    relay.preCutMax = { ...relay.everMax };
    relay.u = storeFrom(seedU);
    relay.c = storeFrom(seedC);
    relay.extentU = extentOf(seedC);
    relay.extentC = extentOf(seedC);
    relay.settled = {};
    relay.firstStamp = {};
    relay.maxVersion = new Map();
    relay.refused = new Set();
    relay.lastStamp = rules.cutFloor ? { ...relay.preCutMax } : {};
    relay.gen++;
    const snapshot = snapshotOf();
    relay.log.push({ kind: 'cut', snapshot });
    snapshot.at = relay.log.length;
  };

  /** Earlier checkpoints of the room a rollback may return to, each twin's own. */
  let stash: { readonly u: Regs; readonly c: Regs }[] = [];
  const keep = (): void => {
    stash.push({ u: relay.u.checkpoint(), c: relay.c.checkpoint() });
    if (stash.length > 4) stash.shift();
  };

  /**
   * A cut whose seed is supplied. What enters sets the bound and the floor: per origin, the highest
   * stamp among the room's own maxima and the entering siblings and watermarks. The collected
   * store then runs one full pass; the extent is frozen from what each twin holds after it.
   */
  const suppliedCut = (): void => {
    const k = rnd();
    let seedU: Regs;
    let seedC: Regs;
    if (k < 0.3 || stash.length === 0) {
      reach.migrations++;
      clock += 1;
      const origin = `M${relay.gen}`;
      const minted = createRegisterStore();
      minted.ingest({
        proto: MESH_PROTO_VERSION,
        instance: 'g',
        policyVersion: 0,
        origin,
        writer: origin,
        version: 1,
        hlc: { p: clock, l: 0 },
        ops: createConvergingApply({ origin }).stamp([
          { kind: 'set', path: [], next: {} },
        ]),
      });
      seedU = seedC = minted
        .checkpoint()
        .filter((r) => r.siblings.length > 0)
        .map((r) => ({ ...r, water: {} }));
    } else {
      const old = stash[Math.floor(rnd() * stash.length)];
      if (k < 0.65) {
        reach.rollbacks++;
        seedU = old.u;
        seedC = old.c;
      } else {
        // the registers enter and nothing that judged them does: both twins are handed the same
        // checkpoint, and no checkpoint from before this point can be returned to. Whoever wrote
        // it collected by evidence that is gone: some superseded values are missing, their
        // watermarks still there
        reach.recordless++;
        seedU = seedC = old.u.map((r) => ({
          ...r,
          siblings: r.siblings.filter((x) => {
            const w = r.water[x.origin];
            return !w || compareHlc(x.hlc, w) > 0 || rnd() < 0.1;
          }),
        }));
        relay.everMax = {};
        relay.receipts = new Set();
        stash = [];
      }
    }
    const entering = (water: boolean): Stamps => {
      const out: Stamps = { ...relay.everMax };
      const raise = (o: string, h: Hlc): void => {
        const cur = out[o];
        if (!cur || compareHlc(h, cur) > 0) out[o] = h;
      };
      for (const r of seedC) {
        for (const s of r.siblings) raise(s.origin, s.hlc);
        if (water) for (const [o, h] of Object.entries(r.water)) raise(o, h);
      }
      return out;
    };
    relay.preCutMax = entering(rules.seedWater !== 'none');
    const floor = entering(rules.seedWater === 'both');
    {
      const withWater = entering(true);
      const without = entering(false);
      const live = new Set(clients.map((x) => x.origin));
      if (
        Object.entries(withWater).some(
          ([o, h]) =>
            live.has(o) && (!without[o] || compareHlc(h, without[o]) > 0),
        )
      )
        reach.waterNeeded++;
    }
    relay.everMax = { ...relay.preCutMax };
    relay.u = storeFrom(seedU);
    relay.c = storeFrom(seedC);
    if (rules.boundaryPass) {
      const before = retainedOf(relay.c.checkpoint());
      relay.c.settle(relay.preCutMax);
      if (retainedOf(relay.c.checkpoint()) !== before) reach.passNeeded++;
    }
    relay.extentU = extentOf(relay.u.checkpoint());
    relay.extentC = extentOf(relay.c.checkpoint());
    relay.settled = {};
    relay.firstStamp = {};
    relay.maxVersion = new Map();
    relay.refused = new Set();
    relay.lastStamp = rules.cutFloor ? floor : {};
    relay.gen++;
    relay.replayBase = relay.gen;
    const snapshot = snapshotOf();
    relay.log.push({ kind: 'cut', snapshot });
    snapshot.at = relay.log.length;
  };

  const deliver = (x: Client): void => {
    const entry = relay.log[x.cursor];
    if (!entry) return;
    x.cursor++;
    if (entry.kind === 'cut') {
      if (entry.snapshot.gen > x.gen) install(x, entry.snapshot);
      return;
    }
    if (entry.gen !== x.gen) return;
    const e = entry.env;
    if (x.owned.has(e.origin)) {
      const at = x.pending.findIndex((p) => keyOf(p) === keyOf(e));
      if (at >= 0) {
        x.pending.splice(at, 1);
        if (at < x.sent) x.sent--;
      }
      return;
    }
    if (x.held.has(keyOf(e))) return;
    const last = x.lastStamp[e.origin];
    if (
      e.version < (x.maxVersion.get(e.origin) ?? 0) ||
      (last && compareHlc(e.hlc, last) <= 0)
    ) {
      install(x, snapshotOf());
      return;
    }
    x.held.add(keyOf(e));
    x.maxVersion.set(e.origin, e.version);
    x.lastStamp[e.origin] = e.hlc;
    x.settled[e.origin] = e.hlc;
    x.u.ingest(e);
    x.c.ingest(e);
    collectClient(x, e);
  };

  const author = (x: Client, path: readonly Key[], root = false): void => {
    const k = rnd();
    const base = root
      ? ({ kind: 'set', path: [], next: {} } as const)
      : k < 0.6
        ? ({ kind: 'set', path, next: Math.floor(rnd() * 5) } as const)
        : k < 0.85
          ? ({ kind: 'delete', path, prev: undefined } as const)
          : ({ kind: 'clear', path } as const);
    let ops = x.u.stamp([base], { bump: rnd() < 0.15 });
    if (rnd() < 0.25 && rules.forgedEpochs)
      ops = ops.map((op) => ({
        ...op,
        epoch: Math.floor(rnd() * (op.epoch + 1)),
      }));
    clock += 1 + Math.floor(rnd() * 3);
    let p = clock;
    // behind the room, deaf to the stamps it loaded and to the ones it wrote
    if (x === faulty && rnd() < 0.4) p = clock - Math.floor(rnd() * 60);
    const e: OpEnvelope = {
      proto: MESH_PROTO_VERSION,
      instance: 'g',
      policyVersion: 0,
      origin: x.origin,
      writer: x.origin,
      version: ++x.version,
      hlc: { p, l: 0 },
      ops,
    };
    x.pending.push(e);
    own(x, e);
  };

  /** The session comes back under a new origin, its state and its pending writes as they were. */
  const restart = (x: Client): void => {
    if (x.restarts >= 2) return;
    reach.restarts++;
    x.restarts++;
    const next = `${x.origin[0]}${x.restarts + 1}`;
    x.u = foldFrom(x.u.checkpoint(), next);
    x.c = foldFrom(x.c.checkpoint(), next);
    x.origin = next;
    x.owned.add(next);
    x.version = 0;
  };

  const send = (x: Client): void => {
    const e = x.pending[x.sent];
    if (!e) return;
    x.sent++;
    judge(e, x.gen);
  };

  /** A full pass over the uncollected twin, with the replica's bound, is what the collected twin holds. */
  const asGoodAsASweep = (): void => {
    const check = (name: string, u: Regs, c: Regs, bound: Stamps): void => {
      const swept = storeFrom(u);
      swept.settle(bound);
      const full = swept.checkpoint();
      if (retainedOf(full) === retainedOf(c)) return;
      fail(
        `${name} holds what a full pass takes: ${retainedOf(c)} vs ${retainedOf(full)}`,
      );
    };
    check(
      'the relay',
      relay.u.checkpoint(),
      relay.c.checkpoint(),
      boundOf(relay.settled, relay.preCutMax),
    );
    for (const x of clients)
      if (x !== faulty)
        check(
          x.origin,
          x.u.checkpoint(),
          x.c.checkpoint(),
          boundOf(x.settled, x.preCutMax),
        );
  };
  const observe = (): void => {
    for (const x of clients) {
      if (x === faulty) continue;
      const mu = JSON.stringify(x.u.materialize());
      const mc = JSON.stringify(x.c.materialize());
      if (mu !== mc) fail(`${x.origin} materializes ${mu} vs collected ${mc}`);
      if (stampOf(x.u) !== stampOf(x.c))
        fail(`${x.origin} stamps differ: ${stampOf(x.u)} vs ${stampOf(x.c)}`);
      if (
        materializeFrom(x.u.checkpoint()) !== materializeFrom(x.c.checkpoint())
      )
        fail(`a joiner from ${x.origin} sees a different document`);
    }
    for (const path of [[], ...PATHS]) {
      if (relay.u.maxEpoch(path) !== relay.c.maxEpoch(path))
        fail(`relay maxEpoch(${regKey(path)}) differs`);
    }
    if (
      materializeFrom(relay.u.checkpoint()) !==
      materializeFrom(relay.c.checkpoint())
    )
      fail('a joiner from the relay sees a different document');
    asGoodAsASweep();
    // is the cut's bound doing anything: would the generation's settled stamps alone leave more?
    const narrow = storeFrom(relay.u.checkpoint());
    narrow.settle(relay.settled);
    const wide = storeFrom(relay.u.checkpoint());
    wide.settle(boundOf(relay.settled, relay.preCutMax));
    if (retainedOf(narrow.checkpoint()) !== retainedOf(wide.checkpoint()))
      reach.boundNeeded++;
  };

  // the room starts as a real one does: one root write, admitted, and everyone holds it
  author(clients[0], [], true);
  send(clients[0]);
  for (const x of clients) while (x.cursor < relay.log.length) deliver(x);

  for (let step = 0; step < steps && !violation; step++) {
    const x = clients[Math.floor(rnd() * clients.length)];
    const r = rnd();
    if (r < 0.3) author(x, PATHS[Math.floor(rnd() * PATHS.length)]);
    else if (r < 0.33) author(x, [], true);
    else if (r < 0.6) send(x);
    else if (r < 0.92) deliver(x);
    else if (r < 0.96) install(x, snapshotOf());
    else if (r < 0.975 && rules.restarts) restart(x);
    else if (rules.cuts) {
      if (rules.supplied && rnd() < 0.5) suppliedCut();
      else cut();
    }
    if (rules.supplied && rnd() < 0.08) keep();
    observe();
    if (violation) return `${violation} (step ${step})`;
  }

  // drain: everything sent, everything read, until nothing moves
  for (let round = 0; round < 6; round++) {
    for (const x of clients) {
      while (x.cursor < relay.log.length) deliver(x);
      while (x.sent < x.pending.length) send(x);
    }
  }
  for (const x of clients) while (x.cursor < relay.log.length) deliver(x);
  observe();
  if (violation) return `${violation} (after the drain)`;
  reach.garbageU += garbageOf(relay.u.checkpoint());
  reach.garbageC += garbageOf(relay.c.checkpoint());
  for (const x of clients) {
    reach.garbageU += garbageOf(x.u.checkpoint());
    reach.garbageC += garbageOf(x.c.checkpoint());
  }
  return null;
}

const failures = (seeds: number, rules: Rules): string[] => {
  const out: string[] = [];
  for (let seed = 0; seed < seeds; seed++) {
    const v = run(seed, 120, rules);
    if (v) out.push(v);
  }
  return out;
};

describe('local collection across generation cuts', () => {
  it('without cuts: unobservable through a relay with the citation gate, and as good as a sweep', () => {
    resetReach();
    expect(failures(300, { ...RULES, cuts: false }).slice(0, 3)).toEqual([]);
    expect(reach.installs).toBeGreaterThan(300);
    expect(reach.citationRefusals + reach.refusals).toBeGreaterThan(300);
  }, 300_000);

  it('with cuts and the cut bound: unobservable, the seed is the same, and as good as a sweep', () => {
    resetReach();
    expect(failures(600, RULES).slice(0, 3)).toEqual([]);
    expect(reach.cuts).toBeGreaterThan(600);
    expect(reach.replayed).toBeGreaterThan(600);
    expect(reach.generationDrops).toBeGreaterThan(300);
    // the bound from the cut did collect what the generation's own settled stamps could not
    expect(reach.boundNeeded).toBeGreaterThan(300);
  }, 600_000);

  it('the cut bound rests on the stamp gate starting from the cut: without that floor it is observable', () => {
    expect(failures(300, { ...RULES, cutFloor: false }).length).toBeGreaterThan(
      0,
    );
  }, 300_000);

  it('without the cut bound a seeded value is left for a full pass, and nothing else breaks', () => {
    // a value seeded by the cut is superseded while its origin has no settled stamp in the new
    // generation; when that origin writes elsewhere a full pass could take it and no touch does
    const broken = failures(300, { ...RULES, cutBound: false });
    expect(broken.length).toBeGreaterThan(100);
    expect(
      broken.filter((v) => !v.includes('holds what a full pass takes')),
    ).toEqual([]);
  }, 600_000);

  const SESSIONS: Rules = { ...RULES, restarts: true };

  it('sessions with two origins: unobservable, and as good as a sweep with nothing left over', () => {
    resetReach();
    expect(failures(600, SESSIONS).slice(0, 3)).toEqual([]);
    expect(reach.restarts).toBeGreaterThan(600);
    expect(reach.barred).toBeGreaterThan(100);
  }, 600_000);

  it('the replay barrier is needed: without it a refused write replayed under a later version is observable', () => {
    const broken = failures(600, { ...SESSIONS, replayBarrier: false });
    expect(broken.length).toBeGreaterThan(0);
    // a difference a person could see, not leftover garbage
    expect(
      broken.filter((v) => /materializes|stamps differ|joiner/.test(v)).length,
    ).toBeGreaterThan(0);
  }, 600_000);

  const SUPPLIED: Rules = { ...RULES, supplied: true };
  const leftover = (v: string): boolean =>
    v.includes('holds what a full pass takes');

  it('supplied seeds (a migration, a rollback, a checkpoint without its evidence): unobservable, and as good as a sweep', () => {
    resetReach();
    expect(failures(600, SUPPLIED).slice(0, 3)).toEqual([]);
    expect(reach.migrations).toBeGreaterThan(100);
    expect(reach.rollbacks).toBeGreaterThan(100);
    expect(reach.recordless).toBeGreaterThan(100);
    expect(reach.discarded).toBeGreaterThan(300);
    // the pass at the boundary did collect, and the entering watermarks did raise the bound
    expect(reach.passNeeded).toBeGreaterThan(50);
    expect(reach.waterNeeded).toBeGreaterThan(5);
  }, 600_000);

  it('without the pass at the boundary a supplied seed keeps what a full pass takes, and nothing else breaks', () => {
    const broken = failures(300, { ...SUPPLIED, boundaryPass: false });
    expect(broken.length).toBeGreaterThan(20);
    expect(broken.filter((v) => !leftover(v))).toEqual([]);
  }, 600_000);

  it('without the entering watermarks in the bound a watermark is left for a full pass, and nothing else breaks', () => {
    resetReach();
    const broken = failures(600, { ...SUPPLIED, seedWater: 'none' });
    expect(broken.length).toBeGreaterThan(0);
    expect(broken.filter((v) => !leftover(v))).toEqual([]);
  }, 600_000);

  it('an uncollected seed hands a client a floor from its own superseded value; only a forged epoch can show it', () => {
    const raw: Rules = { ...SUPPLIED, baselineFloors: 'raw' };
    const broken = failures(600, raw);
    expect(broken.length).toBeGreaterThan(0);
    expect(broken.filter((v) => !v.includes('stamps differ'))).toEqual([]);
    expect(failures(600, { ...raw, forgedEpochs: false })).toEqual([]);
  }, 600_000);

  it('supplied seeds with sessions of two origins: unobservable, and as good as a sweep', () => {
    resetReach();
    expect(failures(600, { ...SUPPLIED, restarts: true }).slice(0, 3)).toEqual(
      [],
    );
    expect(reach.restarts).toBeGreaterThan(600);
    expect(reach.recordless).toBeGreaterThan(100);
  }, 600_000);

  const BEHIND: Rules = { ...SUPPLIED, clockBack: true };

  it('supplied seeds with writers whose clocks run behind: unobservable, and as good as a sweep', () => {
    resetReach();
    expect(failures(600, BEHIND).slice(0, 3)).toEqual([]);
    expect(reach.stampRefusals).toBeGreaterThan(300);
  }, 600_000);

  it('the entering watermarks must raise the floor with the bound: a write under a collected watermark differs', () => {
    // not found by the random runs (4000 seeds): the writer must stamp under its own earlier
    // stamp, at the one register whose watermark the pass took. Shown directly on the store.
    const at = (p: number): Hlc => ({ p, l: 0 });
    const held = (origin: string, p: number, value: unknown) =>
      ({
        kind: 'set',
        value,
        writer: origin,
        origin,
        hlc: at(p),
        epoch: 0,
      }) as const;
    const seed: Regs = [
      { path: [], siblings: [held('A', 1, {})], water: {} },
      // B's value at 7 was superseded by A and is gone; its watermark is all that entered of B
      { path: ['a'], siblings: [held('A', 9, 1)], water: { B: at(7) } },
    ];
    const uncollected = storeFrom(seed);
    const collected = storeFrom(seed);
    collected.settle({ A: at(9), B: at(7) });
    // a floor read from the siblings alone holds nothing for B, so this write is admitted
    const late: OpEnvelope = {
      proto: MESH_PROTO_VERSION,
      instance: 'g',
      policyVersion: 0,
      origin: 'B',
      writer: 'B',
      version: 1,
      hlc: at(5),
      ops: [{ kind: 'set', path: ['a'], next: 2, cites: [], epoch: 0 }],
    };
    uncollected.ingest(late);
    collected.ingest(late);
    expect(uncollected.siblings(['a']).map((x) => x.origin)).toEqual(['A']);
    expect(
      collected
        .siblings(['a'])
        .map((x) => x.origin)
        .sort(),
    ).toEqual(['A', 'B']);
    expect(stampOf(foldFrom(uncollected.checkpoint(), 'X'))).not.toEqual(
      stampOf(foldFrom(collected.checkpoint(), 'X')),
    );
  });
});
