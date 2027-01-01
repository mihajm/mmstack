import {
  admits as relayAdmits,
  createRegisterStore,
  MESH_PROTO_VERSION,
  type Dot,
  type Hlc,
  type Key,
  type OpEnvelope,
  type RegisterCheckpoint,
  type RegisterStore,
  type StoreOp,
  type SyncOp,
} from '@mmstack/mesh-protocol';
import {
  createConvergingApply,
  type ConvergingApply,
} from '@mmstack/primitives/core';
import { describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 120_000 });

const SEP = '\u001f';
const keyOf = (p: readonly Key[]): string => p.map(String).join(SEP);
const cmp = (a: Hlc, b: Hlc): number => (a.p !== b.p ? a.p - b.p : a.l - b.l);

type Settled = Record<string, Hlc>;

const envOf = (
  origin: string,
  version: number,
  hlc: Hlc,
  ops: readonly SyncOp[],
): OpEnvelope => ({
  proto: MESH_PROTO_VERSION,
  instance: 'g',
  origin,
  writer: `w-${origin}`,
  version,
  hlc,
  policyVersion: 0,
  ops,
});

const norm = (regs: readonly RegisterCheckpoint[]) =>
  [...regs]
    .map((r) => ({
      key: keyOf(r.path),
      siblings: [...r.siblings].map((s) => JSON.stringify(s)).sort(),
      water: Object.entries(r.water).sort(([a], [b]) => (a < b ? -1 : 1)),
      epoch: r.epoch ?? 0,
    }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

type AnyStore = {
  checkpoint(): RegisterCheckpoint[];
  load(r: readonly RegisterCheckpoint[]): unknown;
  settle(s: Settled): void;
};

/** What a full settle over `regs` would still remove: empty when Claim B holds. */
const fullPassRemoves = <S extends AnyStore>(
  make: () => S,
  regs: RegisterCheckpoint[],
  settled: Settled,
): boolean => {
  const copy = make();
  copy.load(regs);
  copy.settle(settled);
  return JSON.stringify(norm(copy.checkpoint())) !== JSON.stringify(norm(regs));
};

const admit = (settled: Settled, env: OpEnvelope): void => {
  const cur = settled[env.origin];
  if (!cur || cmp(env.hlc, cur) > 0) settled[env.origin] = env.hlc;
};

/** A relay-side replica: the register store with a highest-admitted settled vector. */
class RelayReplica {
  store: RegisterStore = createRegisterStore();
  readonly settled: Settled = {};
  constructor(readonly collect: boolean) {}
  ingest(env: OpEnvelope): void {
    admit(this.settled, env);
    this.store.ingest(env);
    if (!this.collect) return;
    this.store.settle(
      this.settled,
      env.ops.map((o) => o.path),
    );
  }
  roundTrip(): void {
    const regs = this.store.checkpoint();
    this.store = createRegisterStore();
    this.store.load(regs);
    if (this.collect) this.store.settle(this.settled);
  }
  incomplete(): boolean {
    return fullPassRemoves(
      createRegisterStore,
      this.store.checkpoint(),
      this.settled,
    );
  }
}

/** A client fold replica: createConvergingApply with a highest-admitted settled vector. */
class FoldReplica {
  conv: ConvergingApply;
  readonly settled: Settled = {};
  constructor(
    readonly origin: string,
    readonly collect: boolean,
  ) {
    this.conv = createConvergingApply({ origin });
  }
  private fresh = (): ConvergingApply =>
    createConvergingApply({ origin: this.origin });
  private reload(regs: RegisterCheckpoint[]): void {
    const floors = this.conv.emissionFloors();
    this.conv = this.fresh();
    this.conv.restoreFloors(floors);
    this.conv.load(regs);
  }
  ingest(env: OpEnvelope, local = false): void {
    admit(this.settled, env);
    this.conv.ingest(env, { local });
    if (!this.collect) return;
    this.conv.settle(
      this.settled,
      env.ops.map((o) => o.path),
    );
  }
  roundTrip(): void {
    this.reload(this.conv.checkpoint());
    if (this.collect) this.conv.settle(this.settled);
  }
  incomplete(): boolean {
    return fullPassRemoves(this.fresh, this.conv.checkpoint(), this.settled);
  }
}

/** An author: one fold that may write under several origins (a session's own and journal origins). */
class Author {
  readonly conv: ConvergingApply;
  private readonly versions = new Map<string, number>();
  constructor(
    readonly name: string,
    readonly clock: { t: number },
  ) {
    this.conv = createConvergingApply({ origin: name });
  }
  write(
    ops: readonly StoreOp[],
    o?: { origin?: string; bump?: boolean },
  ): OpEnvelope {
    const origin = o?.origin ?? this.name;
    const version = (this.versions.get(origin) ?? 0) + 1;
    this.versions.set(origin, version);
    const env = envOf(
      origin,
      version,
      { p: ++this.clock.t, l: 0 },
      this.conv.stamp(ops, { bump: o?.bump }),
    );
    this.conv.ingest(env, { local: true });
    return env;
  }
  hear(env: OpEnvelope): void {
    this.conv.ingest(env);
  }
  skipVersion(origin: string, to: number): void {
    this.versions.set(origin, to - 1);
  }
}

const set = (path: readonly Key[], next: unknown): StoreOp =>
  ({ kind: 'set', path, next }) as StoreOp;
const del = (path: readonly Key[]): StoreOp =>
  ({ kind: 'delete', path }) as StoreOp;

/** Feed one schedule to a collecting/never-collecting pair of each kind; record every divergence. */
const run = (
  schedule: readonly OpEnvelope[],
  o?: { roundTripAt?: readonly number[]; ownOrigin?: string },
) => {
  const relay = { col: new RelayReplica(true), twin: new RelayReplica(false) };
  const own = o?.ownOrigin ?? 'observer';
  const fold = {
    col: new FoldReplica(own, true),
    twin: new FoldReplica(own, false),
  };
  const out = { a: [] as string[], b: [] as string[] };
  const written: { path: readonly Key[]; dot: Dot }[] = [];
  const paths = new Map<string, readonly Key[]>();
  schedule.forEach((env, i) => {
    const local = env.origin === own;
    for (const r of [relay.col, relay.twin]) r.ingest(env);
    for (const r of [fold.col, fold.twin]) r.ingest(env, local);
    for (const op of env.ops) {
      written.push({
        path: op.path,
        dot: { origin: env.origin, hlc: env.hlc },
      });
      paths.set(keyOf(op.path), op.path);
      for (let n = 0; n <= op.path.length; n++)
        paths.set(keyOf(op.path.slice(0, n)), op.path.slice(0, n));
    }
    if (o?.roundTripAt?.includes(i)) {
      relay.col.roundTrip();
      fold.col.roundTrip();
    }
    if (relay.col.incomplete()) out.b.push(`relay after #${i}`);
    if (fold.col.incomplete()) out.b.push(`fold after #${i}`);
    out.a.push(...diffA(relay, fold, written, [...paths.values()], i));
  });
  return out;
};

const stampView = (
  conv: ConvergingApply,
  path: readonly Key[],
  kind: 'set' | 'delete' | 'clear',
) =>
  JSON.stringify(
    conv
      .stamp([kind === 'set' ? set(path, 0) : ({ kind, path } as StoreOp)])
      .map((op) => ({
        path: keyOf(op.path),
        kind: op.kind,
        epoch: op.epoch,
        cites: [...op.cites]
          .map((c) => `${c.origin}@${c.hlc.p}.${c.hlc.l}`)
          .sort(),
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  );

const diffA = (
  relay: { col: RelayReplica; twin: RelayReplica },
  fold: { col: FoldReplica; twin: FoldReplica },
  written: readonly { path: readonly Key[]; dot: Dot }[],
  paths: readonly (readonly Key[])[],
  i: number,
): string[] => {
  const out: string[] = [];
  const at = `#${i}`;
  const m = (c: ConvergingApply) => JSON.stringify(c.materialize());
  if (m(fold.col.conv) !== m(fold.twin.conv))
    out.push(`${at} fold materialize`);
  const joiner = (regs: RegisterCheckpoint[]) => {
    const j = createConvergingApply({ origin: 'joiner' });
    j.load(regs);
    return m(j);
  };
  if (
    joiner(relay.col.store.checkpoint()) !==
    joiner(relay.twin.store.checkpoint())
  )
    out.push(`${at} joiner of relay checkpoint`);
  if (
    joiner(fold.col.conv.checkpoint()) !== joiner(fold.twin.conv.checkpoint())
  )
    out.push(`${at} joiner of fold checkpoint`);
  for (const p of paths) {
    for (const k of ['set', 'delete', 'clear'] as const) {
      if (!p.length && k !== 'set') continue;
      if (stampView(fold.col.conv, p, k) !== stampView(fold.twin.conv, p, k))
        out.push(`${at} stamp ${k} ${JSON.stringify(p)}`);
    }
    if (relay.col.store.maxEpoch(p) !== relay.twin.store.maxEpoch(p))
      out.push(`${at} maxEpoch ${JSON.stringify(p)}`);
    const sib = (s: RegisterStore) =>
      JSON.stringify([...s.siblings(p)].map((x) => JSON.stringify(x)).sort());
    if (sib(relay.col.store) !== sib(relay.twin.store))
      out.push(`${at} relay siblings ${JSON.stringify(p)}`);
  }
  for (const { path, dot } of written) {
    const s = relay.col.settled[dot.origin];
    const known = (st: RegisterStore) =>
      st.covers(path, dot) || (!!s && cmp(dot.hlc, s) <= 0);
    if (known(relay.col.store) !== known(relay.twin.store))
      out.push(
        `${at} covers ${JSON.stringify(path)} ${dot.origin}@${dot.hlc.p}`,
      );
  }
  return out;
};

describe('local collection probe: sanity of the rig', () => {
  it('a plain chain of overwrites keeps both claims', () => {
    const clock = { t: 0 };
    const a = new Author('a', clock);
    const b = new Author('b', clock);
    const e1 = a.write([set(['x'], 1)]);
    b.hear(e1);
    const e2 = b.write([set(['x'], 2)]);
    a.hear(e2);
    const e3 = a.write([set(['x'], 3)]);
    const res = run([e1, e2, e3]);
    expect(res).toEqual({ a: [], b: [] });
  });
});

describe('local collection probe: controls', () => {
  it('the A comparison sees a sweep that runs ahead of the truth', () => {
    const clock = { t: 0 };
    const a = new Author('a', clock);
    const b = new Author('b', clock);
    const e1 = a.write([set(['x'], 1)]);
    b.hear(e1);
    const e2 = b.write([set(['x'], 2)]);
    const fold = {
      col: new FoldReplica('obs', false),
      twin: new FoldReplica('obs', false),
    };
    const relay = {
      col: new RelayReplica(false),
      twin: new RelayReplica(false),
    };
    for (const e of [e2]) {
      fold.col.ingest(e);
      fold.twin.ingest(e);
      relay.col.ingest(e);
      relay.twin.ingest(e);
    }
    // a settled stamp of `a` past a write still in flight drops the watermark that kills it
    fold.col.conv.settle({ a: { p: 99, l: 0 } });
    relay.col.store.settle({ a: { p: 99, l: 0 } });
    for (const r of [fold.col, fold.twin]) r.conv.ingest(e1);
    for (const r of [relay.col, relay.twin]) r.store.ingest(e1);
    const diff = diffA(
      relay,
      fold,
      [{ path: ['x'], dot: { origin: 'a', hlc: e1.hlc } }],
      [['x']],
      0,
    );
    expect(diff).toContain('#0 stamp set ["x"]');
    expect(diff).toContain('#0 relay siblings ["x"]');
  });
});

describe('local collection probe: hand-built schedules', () => {
  // the cite of a refused write, by a second origin of the same author, reaches a client before
  // the origin's next admitted write lifts its settled stamp past it; that write never touches the register
  it.fails('B: a watermark of a refused dot, cited by a co-located origin, is left for a full pass', () => {
    const clock = { t: 0 };
    const author = new Author('o', clock);
    const e1 = author.write([set(['r'], 1)]);
    author.write([set(['r'], 2)]); // o v2: refused by the relay for good, ingested only by its author
    const e3 = author.write([set(['r'], 3)], { origin: 'p' }); // honest: cites (o, 2) from the author's own state
    const e4 = author.write([set(['s'], 4)]); // o v3: admitted, writes another register
    expect(e3.ops[0].cites).toEqual([{ origin: 'o', hlc: { p: 2, l: 0 } }]);
    const res = run([e1, e3, e4]);
    expect(res.a).toEqual([]);
    expect(res.b).toEqual([]);
  });

  it('the same schedule: A holds, and B fails exactly at the write that lifts o past the refused dot', () => {
    const clock = { t: 0 };
    const author = new Author('o', clock);
    const e1 = author.write([set(['r'], 1)]);
    author.write([set(['r'], 2)]);
    const e3 = author.write([set(['r'], 3)], { origin: 'p' });
    const e4 = author.write([set(['s'], 4)]);
    const res = run([e1, e3, e4]);
    expect(res.a).toEqual([]);
    expect(res.b).toEqual(['relay after #2', 'fold after #2']);
  });

  it('the relay cite gate refuses that citing write in that order, and admits it after o v3', () => {
    const clock = { t: 0 };
    const author = new Author('o', clock);
    const e1 = author.write([set(['r'], 1)]);
    author.write([set(['r'], 2)]);
    const e3 = author.write([set(['r'], 3)], { origin: 'p' });
    const e4 = author.write([set(['s'], 4)]);
    const relay = new RelayReplica(true);
    relay.ingest(e1);
    const ctx = (r: RelayReplica) => ({
      extent: {},
      preCutMax: {},
      firstStamp: (o: string) => (o === 'o' ? e1.hlc : undefined),
      settled: (o: string) => r.settled[o],
    });
    const dot = e3.ops[0].cites[0];
    expect(relayAdmits(relay.store, ctx(relay), ['r'], dot)).toBe(false);
    relay.ingest(e4);
    expect(relayAdmits(relay.store, ctx(relay), ['r'], dot)).toBe(true);
    relay.ingest(e3);
    expect(relay.incomplete()).toBe(false);
  });

  it('cite before write, the write later lifting settled: collected where it lands', () => {
    const clock = { t: 0 };
    const a = new Author('a', clock);
    const b = new Author('b', clock);
    const e1 = a.write([set(['x'], 1)]);
    b.hear(e1);
    const e2 = a.write([set(['x'], 2), set(['y'], 2)]);
    b.hear(e2);
    const e3 = b.write([set(['x'], 3), set(['y'], 3)]);
    expect(run([e1, e3, e2])).toEqual({ a: [], b: [] });
    expect(run([e3, e1, e2])).toEqual({ a: [], b: [] });
  });

  it('subtree replace with its clear group, the replace arriving before the writes it clears', () => {
    const clock = { t: 0 };
    const a = new Author('a', clock);
    const b = new Author('b', clock);
    const c = new Author('c', clock);
    const e1 = a.write([set(['doc'], { k: { m: 1 }, n: 1 })]);
    for (const x of [b, c]) x.hear(e1);
    const e2 = b.write([set(['doc', 'k', 'm'], 2)]);
    const e3 = c.write([set(['doc', 'n'], 3)]);
    a.hear(e2);
    a.hear(e3);
    const e4 = a.write([set(['doc'], { fresh: true })]);
    expect(e4.ops.length).toBe(3);
    b.hear(e3);
    b.hear(e4);
    const e5 = b.write([del(['doc', 'k', 'm'])]);
    for (const s of [
      [e1, e2, e3, e4, e5],
      [e1, e4, e2, e3, e5],
      [e4, e5, e3, e1, e2],
      [e5, e4, e1, e2, e3],
    ])
      expect(run(s)).toEqual({ a: [], b: [] });
  });
});

describe('local collection probe: epochs, roots, masks, round trips', () => {
  it('a bump, then a citing op at a lower epoch than the dot it cites', () => {
    const clock = { t: 0 };
    const a = new Author('a', clock);
    const b = new Author('b', clock);
    const e1 = a.write([set(['x'], 1)], { bump: true });
    const e1b = a.write([set(['x'], 11)], { bump: true });
    b.hear(e1);
    b.hear(e1b);
    const honest = b.write([set(['x'], 2)]);
    const low = envOf('b', 2, { p: ++clock.t, l: 0 }, [
      {
        kind: 'set',
        path: ['x'],
        next: 3,
        cites: honest.ops[0].cites,
        epoch: 0,
      } as SyncOp,
    ]);
    expect(honest.ops[0].epoch).toBe(2);
    for (const s of [
      [e1, e1b, honest, low],
      [honest, low, e1, e1b],
      [low, e1, e1b, honest],
    ]) {
      expect(run(s)).toEqual({ a: [], b: [] });
      expect(run(s, { roundTripAt: [0, 1, 2, 3] })).toEqual({ a: [], b: [] });
    }
  });

  it('the observer is itself a writer: own writes at once, own epochs carried as floors', () => {
    const clock = { t: 0 };
    const a = new Author('a', clock);
    const me = new Author('me', clock);
    const e1 = me.write([set(['x'], 1)], { bump: true });
    a.hear(e1);
    const e2 = a.write([set(['x'], 2)]);
    me.hear(e2);
    const e3 = me.write([set(['x', 'y'], 3)], { bump: true });
    a.hear(e3);
    const e4 = a.write([del(['x'])]);
    expect(run([e1, e2, e3, e4], { ownOrigin: 'me' })).toEqual({
      a: [],
      b: [],
    });
    expect(
      run([e1, e2, e3, e4], { ownOrigin: 'me', roundTripAt: [1, 3] }),
    ).toEqual({ a: [], b: [] });
  });

  it('root set, a delete over a set ancestor (a mask), deep writes under it, and rewrites', () => {
    const clock = { t: 0 };
    const a = new Author('a', clock);
    const b = new Author('b', clock);
    const c = new Author('c', clock);
    const all = [a, b, c];
    const log: OpEnvelope[] = [];
    const say = (who: Author, ops: StoreOp[]) => {
      const e = who.write(ops);
      for (const x of all) if (x !== who) x.hear(e);
      log.push(e);
      return e;
    };
    say(a, [set([], { p: { q: { r: 1 } } })]);
    say(b, [set(['p', 'q', 'r'], 2)]);
    say(c, [set(['p', 'q', 'z', 'w'], 3)]);
    say(a, [del(['p', 'q'])]);
    say(b, [set(['p', 'q', 'r'], 4)]);
    say(c, [set(['p'], { q: { r: 5 } })]);
    say(a, [set([], { other: 1 })]);
    say(a, [set(['p', 'q', 'r'], 6)]);
    expect(run(log)).toEqual({ a: [], b: [] });
    // only per-origin order matters: interleave origins in reverse where they allow it
    const byOrigin = new Map<string, OpEnvelope[]>();
    for (const e of log)
      byOrigin.set(e.origin, [...(byOrigin.get(e.origin) ?? []), e]);
    const shuffled: OpEnvelope[] = [];
    for (const o of ['c', 'b', 'a']) shuffled.push(...(byOrigin.get(o) ?? []));
    expect(run(shuffled)).toEqual({ a: [], b: [] });
    expect(run(shuffled, { roundTripAt: [2, 5] })).toEqual({ a: [], b: [] });
  });

  it('an origin that enters at a version above 1 and jumps its stamp', () => {
    const clock = { t: 0 };
    const a = new Author('a', clock);
    const b = new Author('b', clock);
    a.skipVersion('a', 7);
    const e1 = a.write([set(['x'], 1)]);
    b.hear(e1);
    clock.t += 1000;
    const e2 = b.write([set(['x'], 2)]);
    const e3 = a.write([set(['y'], 3)]);
    a.hear(e2);
    const e4 = a.write([set(['x'], 4), set(['y'], 4)]);
    for (const s of [
      [e1, e2, e3, e4],
      [e2, e1, e3, e4],
      [e2, e4, e1, e3],
    ]) {
      const ordered = s
        .filter((e) => e.origin === 'b')
        .concat(s.filter((e) => e.origin === 'a'));
      expect(run(ordered)).toEqual({ a: [], b: [] });
    }
  });
});

describe('local collection probe: the method itself', () => {
  // a reload resets the ingest sequence, so a frontier captured before it no longer scopes cites
  it.fails('a reload alone changes a frontier-scoped stamp (method artifact, not collection)', () => {
    const clock = { t: 0 };
    const a = new Author('a', clock);
    const e1 = a.write([set(['x'], 1)]);
    const twin = new FoldReplica('obs', false);
    const reloaded = new FoldReplica('obs', false);
    twin.ingest(e1);
    reloaded.ingest(e1);
    const f1 = twin.conv.captureFrontier();
    const f2 = reloaded.conv.captureFrontier();
    const e2 = a.write([set(['y'], 2)]);
    twin.ingest(e2);
    reloaded.ingest(e2);
    reloaded.roundTrip();
    const view = (c: ConvergingApply, f: { seq: number }) =>
      JSON.stringify(
        c.stamp([set(['y'], 3)], { frontier: f }).map((o) => o.cites),
      );
    expect(view(reloaded.conv, f2)).toBe(view(twin.conv, f1));
  });

  // collection in place keeps appliedFrontier; only a store reloaded from a collected checkpoint
  // rebuilds it from what was retained
  it('a collecting fold keeps every origin in appliedFrontier', () => {
    const clock = { t: 0 };
    const a = new Author('a', clock);
    const b = new Author('b', clock);
    const e1 = a.write([set(['x'], 1)]);
    b.hear(e1);
    const e2 = b.write([set(['x'], 2)]);
    const col = new FoldReplica('obs', true);
    const twin = new FoldReplica('obs', false);
    for (const e of [e1, e2]) {
      col.ingest(e);
      twin.ingest(e);
    }
    expect(col.conv.appliedFrontier()).toEqual(twin.conv.appliedFrontier());
  });
});

const rng = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const POOL: readonly (readonly Key[])[] = [
  [],
  ['x'],
  ['x', 'y'],
  ['x', 'y', 'z'],
  ['x', 'w'],
  ['v'],
  ['v', 'u'],
];

/** A random world; `coLocated` lets author `a` also write as `a2`, `refuse` drops writes for good. */
const world = (
  seed: number,
  o: { coLocated: boolean; refuse: number; steps: number },
) => {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const clock = { t: 0 };
  const authors = ['a', 'b', 'c'].map((n) => new Author(n, clock));
  const admitted = new Map<string, OpEnvelope[]>();
  const seen = authors.map(() => new Map<string, number>());
  for (let s = 0; s < o.steps; s++) {
    const i = Math.floor(r() * authors.length);
    const who = authors[i];
    if (r() < 0.5) {
      const queue = [...admitted.entries()].filter(
        ([origin, envs]) =>
          (seen[i].get(origin) ?? 0) < envs.length &&
          !envs[0].origin.startsWith(who.name),
      );
      if (queue.length) {
        const [origin, envs] = pick(queue);
        const at = seen[i].get(origin) ?? 0;
        who.hear(envs[at]);
        seen[i].set(origin, at + 1);
        continue;
      }
    }
    const n = 1 + Math.floor(r() * 2);
    const ops: StoreOp[] = [];
    const used = new Set<string>();
    for (let k = 0; k < n; k++) {
      const path = pick(POOL);
      if (used.has(keyOf(path))) continue;
      used.add(keyOf(path));
      ops.push(
        path.length && r() < 0.3
          ? del(path)
          : set(path, r() < 0.4 ? { y: { z: s }, w: s, u: s } : s),
      );
    }
    const origin =
      o.coLocated && who.name === 'a' && r() < 0.4 ? 'a2' : who.name;
    const env = who.write(ops, { origin, bump: r() < 0.15 });
    if (r() < o.refuse) continue;
    admitted.set(env.origin, [...(admitted.get(env.origin) ?? []), env]);
  }
  const queues = [...admitted.values()].map((q) => [...q]);
  const schedule: OpEnvelope[] = [];
  while (queues.some((q) => q.length))
    schedule.push(pick(queues.filter((q) => q.length)).shift() as OpEnvelope);
  const roundTripAt = schedule.map((_, k) => k).filter(() => r() < 0.15);
  return { schedule, roundTripAt };
};

describe('local collection probe: random search', () => {
  it('no refusals, no co-located origins: both claims hold', () => {
    const fails: string[] = [];
    for (let seed = 1; seed <= 250; seed++) {
      const w = world(seed, { coLocated: false, refuse: 0, steps: 22 });
      const res = run(w.schedule, { roundTripAt: w.roundTripAt });
      if (res.a.length || res.b.length)
        fails.push(`${seed}: ${JSON.stringify(res)}`);
    }
    expect(fails).toEqual([]);
  });

  it('refusals, no co-located origins: both claims hold', () => {
    const fails: string[] = [];
    for (let seed = 1; seed <= 250; seed++) {
      const w = world(seed, { coLocated: false, refuse: 0.2, steps: 22 });
      const res = run(w.schedule, { roundTripAt: w.roundTripAt });
      if (res.a.length || res.b.length)
        fails.push(`${seed}: ${JSON.stringify(res)}`);
    }
    expect(fails).toEqual([]);
  });

  it('refusals and co-located origins: A holds; B fails only in the refused-dot shape', () => {
    let bFails = 0;
    const aFails: string[] = [];
    for (let seed = 1; seed <= 250; seed++) {
      const w = world(seed, { coLocated: true, refuse: 0.2, steps: 22 });
      const res = run(w.schedule, { roundTripAt: w.roundTripAt });
      if (res.a.length) aFails.push(`${seed}: ${JSON.stringify(res.a)}`);
      if (res.b.length) bFails++;
    }
    expect(aFails).toEqual([]);
    expect(bFails).toBeGreaterThan(0);
  });
});

describe('local collection probe: random search, isolating the B shape', () => {
  it('co-located origins without refusals: both claims hold', () => {
    const fails: string[] = [];
    for (let seed = 1; seed <= 250; seed++) {
      const w = world(seed, { coLocated: true, refuse: 0, steps: 22 });
      const res = run(w.schedule, { roundTripAt: w.roundTripAt });
      if (res.a.length || res.b.length)
        fails.push(`${seed}: ${JSON.stringify(res)}`);
    }
    expect(fails).toEqual([]);
  });

  it('longer worlds, refusals, no co-location: both claims hold', () => {
    const fails: string[] = [];
    for (let seed = 1001; seed <= 1080; seed++) {
      const w = world(seed, { coLocated: false, refuse: 0.15, steps: 60 });
      const res = run(w.schedule, { roundTripAt: w.roundTripAt });
      if (res.a.length || res.b.length)
        fails.push(`${seed}: ${JSON.stringify(res)}`);
    }
    expect(fails).toEqual([]);
  });
});

describe('local collection probe: the search is not vacuous', () => {
  it('collection does drop state in the random worlds', () => {
    let dropped = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const w = world(seed, { coLocated: false, refuse: 0.2, steps: 22 });
      const col = new RelayReplica(true);
      const twin = new RelayReplica(false);
      for (const e of w.schedule) {
        col.ingest(e);
        twin.ingest(e);
      }
      const size = (r: RelayReplica) =>
        r.store
          .checkpoint()
          .reduce(
            (n, x) => n + x.siblings.length + Object.keys(x.water).length,
            0,
          );
      if (size(col) < size(twin)) dropped++;
    }
    expect(dropped).toBeGreaterThan(30);
  });
});
