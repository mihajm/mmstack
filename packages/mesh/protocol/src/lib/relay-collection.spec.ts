import { describe, expect, it } from 'vitest';
import {
  admits,
  createRelay,
  type CutRow,
  type RelaySocket,
  type RoomState,
} from './relay';
import { createRegisterStore, pathKey, type RegisterStore } from './register';
import {
  MESH_PROTO_VERSION,
  type Dot,
  type DropMsg,
  type Hlc,
  type Key,
  type OpEnvelope,
  type RegisterCheckpoint,
  type ServerMsg,
  type SyncOp,
} from './wire';

const mulberry32 = (seed: number): (() => number) => {
  let a = (seed + 0x6d2b79f5) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const ROOM = 'r';
const at = (p: number, l = 0): Hlc => ({ p, l });
const later = (a: Hlc, b: Hlc): boolean =>
  a.p > b.p || (a.p === b.p && a.l > b.l);
let rids = 0;

const set = (path: Key[], next: unknown, cites: Dot[] = []): SyncOp => ({
  kind: 'set',
  path,
  next,
  cites,
  epoch: 0,
});
const del = (path: Key[], cites: Dot[]): SyncOp => ({
  kind: 'delete',
  path,
  prev: undefined,
  cites,
  epoch: 0,
});

/** A connection that stamps what it is told to and remembers everything the relay sent it. */
function client(relay: ReturnType<typeof createRelay>, origin: string) {
  const sent: ServerMsg[] = [];
  const sock: RelaySocket = { send: (m) => sent.push(m) };
  const conn = relay.connect(sock, { writer: origin });
  let version = 0;
  const instance = (): string => {
    for (let i = sent.length - 1; i >= 0; i--) {
      const m = sent[i];
      if (m.t === 'welcome') return m.instance;
    }
    throw new Error(`${origin} was never welcomed`);
  };
  const make = (
    hlc: Hlc,
    ops: SyncOp[],
    extra: Partial<OpEnvelope> = {},
  ): OpEnvelope => ({
    proto: MESH_PROTO_VERSION,
    instance: instance(),
    origin,
    writer: origin,
    version: ++version,
    hlc,
    policyVersion: 0,
    ops,
    ...extra,
  });
  return {
    origin,
    sent,
    hello: () =>
      conn.receive({
        t: 'hello',
        room: ROOM,
        origin,
        proto: MESH_PROTO_VERSION,
        policyVersion: 0,
        rid: ++rids,
      }),
    make,
    send: (env: OpEnvelope): void =>
      conn.receive({ t: 'env', room: ROOM, env }),
    write: (
      hlc: Hlc,
      ops: SyncOp[],
      extra: Partial<OpEnvelope> = {},
    ): OpEnvelope => {
      const env = make(hlc, ops, extra);
      conn.receive({ t: 'env', room: ROOM, env });
      return env;
    },
    drops: (): DropMsg[] => sent.filter((m): m is DropMsg => m.t === 'drop'),
    leave: () => conn.disconnect(),
  };
}

const storeOf = (regs: readonly RegisterCheckpoint[]): RegisterStore => {
  const s = createRegisterStore();
  s.load(regs);
  return s;
};
/** A full pass over a copy: what the sweep would leave. */
const swept = (
  regs: readonly RegisterCheckpoint[],
  bound: Readonly<Record<string, Hlc>>,
): RegisterCheckpoint[] => {
  const s = storeOf(regs);
  s.settle(bound);
  return s.checkpoint();
};
/** Register state as a comparable string: order of registers, siblings and watermarks ignored. */
const canon = (regs: readonly RegisterCheckpoint[]): string =>
  regs
    .map((r) =>
      JSON.stringify([
        pathKey(r.path),
        [...r.siblings]
          .sort((a, b) => (a.origin < b.origin ? -1 : 1))
          .map((s) => [s.origin, s.hlc, s.kind, s.value ?? null, s.epoch]),
        Object.entries(r.water).sort(([a], [b]) => (a < b ? -1 : 1)),
        r.epoch ?? 0,
      ]),
    )
    .sort()
    .join('\n');
const boundOf = (state: RoomState): Record<string, Hlc> => {
  const out: Record<string, Hlc> = { ...state.generation.preCutMax };
  for (const [o, h] of Object.entries(state.settled))
    if (!out[o] || later(h, out[o])) out[o] = h;
  return out;
};
const superseded = (regs: readonly RegisterCheckpoint[]): number =>
  regs.reduce(
    (n, r) =>
      n +
      Object.keys(r.water).length +
      r.siblings.filter(
        (s) => r.water[s.origin] && !later(s.hlc, r.water[s.origin]),
      ).length,
    0,
  );

const PATHS: readonly Key[][] = [
  [],
  ['a'],
  ['a', 'x'],
  ['a', 'y'],
  ['b'],
  ['b', 'z'],
  ['c'],
];

describe('relay collection at the write: as good as a sweep over a store that never collects', () => {
  type Reach = {
    steps: number;
    cuts: number;
    rollbacks: number;
    citations: number;
    stamps: number;
    citesAhead: number;
    collected: number;
    gateChecks: number;
    uncompared: number;
  };
  const run = (seed: number, verify: boolean, reach: Reach): void => {
    const rnd = mulberry32(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
    let state: RoomState | undefined;
    let commits = 0;
    const written = new Set<string>();
    const dotKey = (d: Dot): string => `${d.origin}@${d.hlc.p}.${d.hlc.l}`;
    let twin = createRegisterStore();
    /** What the never-collecting twin enters a supplied cut with. */
    let suppliedU: readonly RegisterCheckpoint[] | undefined;
    const fail: string[] = [];
    const relay = createRelay({
      policy: verify ? { verifyCitations: true } : undefined,
      journalLimit: pick([1000, 3, 0]),
      onCommit: (_room, env, s) => {
        state = s;
        commits++;
        written.add(dotKey(env));
        twin.ingest(env);
      },
      onRow: (_room, row, s) => {
        state = s;
        if (row.kind !== 'cut') return;
        const enteringU = suppliedU ?? twin.compactionSeed();
        suppliedU = undefined;
        const fromU = swept(enteringU, row.record.preCutMax);
        if (canon(fromU) !== canon(row.record.seed))
          fail.push(
            `cut at ${row.seq}: the seed differs from the uncollected twin's`,
          );
        if (superseded(row.record.seed) > 0)
          fail.push(
            `cut at ${row.seq}: the seed holds a superseded value or a watermark`,
          );
        twin = storeOf(enteringU);
      },
    });
    const clients = ['A', 'B', 'C'].map((o) => client(relay, o));
    for (const c of clients) c.hello();
    const clock = new Map(clients.map((c) => [c.origin, 0]));
    let now = 0;
    const tick = (origin: string): Hlc => {
      now += 1 + Math.floor(rnd() * 2);
      clock.set(origin, now);
      return at(now);
    };
    const history = new Map<string, Dot[]>();
    const stash: {
      u: readonly RegisterCheckpoint[];
      c: readonly RegisterCheckpoint[];
    }[] = [];

    const opsFor = (
      origin: string,
      hlc: Hlc,
      ahead?: { path: Key[]; dot: Dot },
    ) => {
      const ops: SyncOp[] = [];
      const used = new Set<string>();
      for (let n = 1 + Math.floor(rnd() * 2); n > 0; n--) {
        const path = ahead && n === 1 ? ahead.path : pick(PATHS);
        if (used.has(pathKey(path))) continue;
        used.add(pathKey(path));
        const cites: Dot[] = [];
        for (const s of twin.siblings(path))
          if (rnd() < 0.8) cites.push({ origin: s.origin, hlc: s.hlc });
        const past = history.get(pathKey(path)) ?? [];
        if (past.length && rnd() < 0.2) cites.push(pick(past));
        // a cite of a write nobody made (never of the writer's own future: that is malformed)
        if (verify && rnd() < 0.04)
          cites.push({
            origin: pick(['A', 'B', 'C'].filter((o) => o !== origin)),
            hlc: at(now + 50),
          });
        if (ahead && ahead.path === path) cites.push(ahead.dot);
        // a writer never cites its own write from after the one it is making
        const fine = cites.filter(
          (c) => c.origin !== origin || later(hlc, c.hlc),
        );
        cites.length = 0;
        cites.push(...fine);
        const r = rnd();
        ops.push(
          path.length === 0
            ? set(path, { a: { x: 1 }, b: {} }, cites)
            : r < 0.55
              ? set(path, rnd() < 0.3 ? { x: 1, y: 2, z: 3 } : now, cites)
              : r < 0.8
                ? del(path, cites)
                : { kind: 'clear', path, cites, epoch: 0 },
        );
        history.set(pathKey(path), [...past, { origin, hlc }]);
      }
      return ops;
    };

    const check = (where: string): void => {
      if (!state) return;
      const held = state.checkpoint();
      const expected = swept(twin.checkpoint(), boundOf(state));
      if (canon(held) !== canon(expected))
        fail.push(
          `${where}: the collected store is not a full pass over the uncollected twin`,
        );
      reach.collected += superseded(twin.checkpoint()) - superseded(held);
    };
    /** The citation gate asked of the uncollected twin, with the room's own context. */
    const gateU = (env: OpEnvelope): boolean => {
      if (!state) return true;
      const g = state.generation;
      const ctx = {
        extent: g.extent,
        preCutMax: g.preCutMax,
        firstStamp: (o: string) => g.firstStamps[o],
        settled: (o: string) => state?.settled[o],
      };
      return env.ops.every((op) =>
        op.cites.every(
          (c) =>
            (c.origin === env.origin &&
              !later(c.hlc, env.hlc) &&
              !later(env.hlc, c.hlc)) ||
            admits(twin, ctx, op.path, c),
        ),
      );
    };
    const send = (c: ReturnType<typeof client>, env: OpEnvelope): void => {
      const expectU = verify ? gateU(env) : true;
      // a cite of a dot the room never admitted, below its origin's first stamp of the
      // generation, is covered by an older value only while that value is held: a known
      // difference of every collection, sweep included, so such an envelope is not compared
      const forgedBelowFirst = env.ops.some((op) =>
        op.cites.some((c) => {
          const first = state?.generation.firstStamps[c.origin];
          return !written.has(dotKey(c)) && (!first || later(first, c.hlc));
        }),
      );
      const before = c.drops().length;
      const committed = commits;
      c.send(env);
      const drop = c.drops().slice(before)[0];
      const admitted = commits > committed;
      if (c.sent.some((m) => m.t === 'eject'))
        fail.push(`${c.origin} was ejected`);
      if (drop?.reason === 'citation') reach.citations++;
      if (drop?.reason === 'order') reach.stamps++;
      if (forgedBelowFirst) reach.uncompared++;
      else if (verify && (admitted || drop?.reason === 'citation')) {
        reach.gateChecks++;
        if (expectU !== admitted)
          fail.push(
            `${env.origin}#${env.version}: the citation gate answers differently over the uncollected twin`,
          );
      }
    };

    for (let step = 0; step < 70; step++) {
      reach.steps++;
      const r = rnd();
      if (r < 0.06 && verify && state && step > 3) {
        stash.push({ u: twin.checkpoint(), c: state.checkpoint() });
        if (relay.cut(ROOM, { reason: 'compaction' })) reach.cuts++;
      } else if (r < 0.1 && verify && stash.length) {
        const old = pick(stash);
        suppliedU = old.u;
        // the relay returns to its own checkpoint, or to one that never collected (an older relay's)
        if (
          relay.cut(ROOM, {
            reason: 'rollback',
            seed: rnd() < 0.5 ? old.c : old.u,
          })
        )
          reach.rollbacks++;
        else suppliedU = undefined;
      } else if (r < 0.25 && step > 0) {
        // a cite of a write the relay has not seen yet: sent first, then the write it cites
        const [first, second] = [pick(clients), pick(clients)];
        if (first === second) continue;
        const path = pick(PATHS.slice(1));
        const hlcA = tick(first.origin);
        const target = first.make(
          hlcA,
          opsFor(first.origin, hlcA, {
            path,
            dot: { origin: first.origin, hlc: hlcA },
          }),
        );
        const hlcB = tick(second.origin);
        const citing = second.make(
          hlcB,
          opsFor(second.origin, hlcB, {
            path,
            dot: { origin: first.origin, hlc: hlcA },
          }),
        );
        reach.citesAhead++;
        send(second, citing);
        check(`seed ${seed} step ${step} (cite ahead)`);
        send(first, target);
      } else {
        const c = step === 0 ? clients[0] : pick(clients);
        // one writer's clock sometimes runs behind its own last stamp
        const behind =
          c.origin === 'C' && rnd() < 0.15 && (clock.get('C') ?? 0) > 2;
        const hlc = behind
          ? at((clock.get('C') ?? 0) - Math.floor(rnd() * 2))
          : tick(c.origin);
        const ops =
          step === 0
            ? [set([], { a: { x: 1 }, b: {} })]
            : opsFor(c.origin, hlc);
        send(c, c.make(hlc, ops));
      }
      check(`seed ${seed} step ${step}`);
      if (fail.length) break;
    }
    expect(fail, `seed ${seed} (verify ${verify})`).toEqual([]);
  };

  it('every step, relay first, with and without the citation gate, with cuts and rollbacks', () => {
    const reach: Reach = {
      steps: 0,
      cuts: 0,
      rollbacks: 0,
      citations: 0,
      stamps: 0,
      citesAhead: 0,
      collected: 0,
      gateChecks: 0,
      uncompared: 0,
    };
    for (let seed = 1; seed <= 120; seed++) run(seed, seed % 3 !== 0, reach);
    expect(reach.cuts).toBeGreaterThan(100);
    expect(reach.rollbacks).toBeGreaterThan(50);
    expect(reach.citations).toBeGreaterThan(100);
    expect(reach.stamps).toBeGreaterThan(50);
    expect(reach.citesAhead).toBeGreaterThan(500);
    expect(reach.collected).toBeGreaterThan(500);
    expect(reach.gateChecks).toBeGreaterThan(2000);
  });
});

describe("the stamp gate: a write stamped at or below its origin's last admitted stamp", () => {
  const room = () => {
    const drops: string[] = [];
    const rows: string[] = [];
    const relay = createRelay({
      policy: { verifyCitations: true },
      onDrop: (_r, env, reason) =>
        drops.push(`${env.origin}#${env.version}:${reason}`),
      onRow: (_r, row) => {
        rows.push(row.kind);
      },
    });
    const person = client(relay, 'person');
    person.hello();
    person.write(at(10), [set([], { doc: {} })]);
    return { relay, person, drops, rows };
  };

  it('is refused as out of order, and is not journaled', () => {
    const r = room();
    r.person.write(at(10), [set(['doc', 'a'], 1)]);
    r.person.write(at(9), [set(['doc', 'a'], 2)]);
    r.person.write(at(10, 1), [set(['doc', 'a'], 3)]);
    expect(r.drops).toEqual(['person#2:order', 'person#3:order']);
    expect(r.rows).toEqual([]);
    expect(r.person.drops().map((d) => d.reason)).toEqual(['order', 'order']);
  });

  it('a resend of an admitted write is still answered as a duplicate', () => {
    const r = room();
    const first = r.person.write(at(11), [set(['doc', 'a'], 1)]);
    r.person.write(at(12), [set(['doc', 'a'], 2)]);
    r.person.send(first);
    expect(r.drops).toEqual(['person#2:duplicate']);
  });

  it('a resend of a refused write is answered with its refusal, not the stamp', () => {
    const r = room();
    const forged = r.person.write(at(11), [
      set(['doc', 'a'], 1, [{ origin: 'nobody', hlc: at(5) }]),
    ]);
    r.person.write(at(12), [set(['doc', 'a'], 2)]);
    r.person.send(forged);
    expect(r.drops).toEqual(['person#2:citation', 'person#2:citation']);
  });

  it('after a cut, starts from the highest stamp the room held before it', () => {
    const r = room();
    const agent = client(r.relay, 'agent');
    agent.hello();
    agent.write(at(50), [set(['doc', 'b'], 1)]);
    expect(r.relay.cut(ROOM, { reason: 'compaction' })).toBe(true);
    agent.write(at(50), [set(['doc', 'b'], 2)]);
    agent.write(at(40), [set(['doc', 'b'], 3)]);
    agent.write(at(51), [set(['doc', 'b'], 4)]);
    expect(r.drops).toEqual(['agent#2:order', 'agent#3:order']);
    expect(agent.sent.filter((m) => m.t === 'env').length).toBe(2);
  });

  it('after a restore without its record, starts from the highest stamp that entered', () => {
    const drops: string[] = [];
    const watched = createRelay({
      policy: { verifyCitations: true },
      onDrop: (_r, env, reason) =>
        drops.push(`${env.origin}#${env.version}:${reason}`),
    });
    expect(
      watched.hydrate(ROOM, {
        seq: 2,
        registers: [
          {
            path: [],
            siblings: [
              {
                kind: 'set',
                value: { doc: {} },
                writer: 'person',
                origin: 'person',
                hlc: at(19),
                epoch: 0,
              },
            ],
            water: {},
          },
        ],
      }),
    ).toBe(true);
    const person = client(watched, 'person');
    person.hello();
    person.write(at(19), [set(['doc', 'a'], 1)]);
    person.write(at(20), [set(['doc', 'a'], 2)]);
    expect(drops).toEqual(['person#1:order']);
  });
});

describe('a migration envelope under collection', () => {
  it('is admitted and receipted, echoed, then cuts, and the re-welcome carries live values only', () => {
    const trace: string[] = [];
    const relay = createRelay({
      policy: { verifyCitations: true },
      onCommit: (_r, env, state) => {
        const receipted = state.generation.receipts[env.origin]?.some(
          ([a, b]) => a <= env.version && env.version <= b,
        );
        trace.push(
          `commit ${env.origin}#${env.version} receipted:${receipted} instance:${state.instance === env.instance ? 'same' : 'new'}`,
        );
      },
    });
    const person = client(relay, 'person');
    person.hello();
    person.write(at(1), [set([], { doc: {}, forks: {} })]);
    const agent = client(relay, 'agent');
    agent.hello();
    const written = agent.write(at(2), [
      set(['forks', 'f1'], { big: 'y'.repeat(500) }),
    ]);
    person.write(at(3), [
      del(['forks', 'f1'], [{ origin: 'agent', hlc: written.hlc }]),
    ]);
    const before = person.sent.length;

    person.write(
      at(4),
      [
        set([], { doc: { migrated: true } }, [
          { origin: 'person', hlc: at(1) },
        ]),
      ],
      {
        schemaVersion: 1,
      },
    );

    const after = person.sent.slice(before).map((m) => m.t);
    expect(after).toEqual(['env', 'welcome']);
    expect(trace.at(-1)).toBe('commit person#3 receipted:true instance:new');
    const welcome = person.sent.at(-1);
    if (welcome?.t !== 'welcome' || welcome.mode !== 'snapshot')
      throw new Error('no snapshot');
    const seed = welcome.seed ?? [];
    expect(seed.map((r) => r.path)).toEqual([[]]);
    expect(seed.every((r) => Object.keys(r.water).length === 0)).toBe(true);
    expect(seed[0].siblings.map((s) => s.origin)).toEqual(['person']);
    expect(JSON.stringify(seed)).not.toContain('yyyy');
    // a joiner after the cut is handed the same live state
    const joiner = client(relay, 'joiner');
    joiner.hello();
    const joined = joiner.sent.find((m) => m.t === 'welcome');
    if (joined?.t !== 'welcome' || joined.mode !== 'snapshot')
      throw new Error('no snapshot');
    expect(canon(joined.registers ?? joined.seed ?? [])).toBe(canon(seed));
  });

  it('a rollback seed with a watermark and no sibling of its origin: the stamp bounds that origin', () => {
    const cuts: CutRow[] = [];
    const drops: string[] = [];
    const relay = createRelay({
      policy: { verifyCitations: true },
      onRow: (_r, row) => {
        if (row.kind === 'cut') cuts.push(row);
      },
      onDrop: (_r, env, reason) =>
        drops.push(`${env.origin}#${env.version}:${reason}`),
    });
    const person = client(relay, 'person');
    person.hello();
    person.write(at(1), [set([], { doc: {} })]);
    const seed: RegisterCheckpoint[] = [
      {
        path: [],
        siblings: [
          {
            kind: 'set',
            value: { doc: {} },
            writer: 'person',
            origin: 'person',
            hlc: at(1),
            epoch: 0,
          },
        ],
        water: {},
      },
      {
        path: ['doc', 'n'],
        siblings: [
          {
            kind: 'delete',
            writer: 'person',
            origin: 'person',
            hlc: at(2),
            epoch: 0,
          },
        ],
        water: { ghost: at(500) },
      },
    ];
    expect(relay.cut(ROOM, { reason: 'rollback', seed })).toBe(true);

    expect(cuts[0].record.preCutMax).toEqual({ person: at(2), ghost: at(500) });
    expect(
      cuts[0].record.seed.every((r) => Object.keys(r.water).length === 0),
    ).toBe(true);

    const ghost = client(relay, 'ghost');
    ghost.hello();
    ghost.write(at(500), [set(['doc', 'g'], 1)]);
    ghost.write(at(499), [set(['doc', 'g'], 2)]);
    ghost.write(at(501), [set(['doc', 'g'], 3)]);
    expect(drops).toEqual(['ghost#1:order', 'ghost#2:order']);
  });
});

describe('a restore with its record', () => {
  it('runs one full pass: a superseded value its evidence settles is not handed to a joiner', () => {
    const relay = createRelay({ policy: { verifyCitations: true } });
    expect(
      relay.hydrate(ROOM, {
        seq: 3,
        registers: [
          {
            path: [],
            siblings: [
              {
                kind: 'set',
                value: { forks: {} },
                writer: 'person',
                origin: 'person',
                hlc: at(1),
                epoch: 0,
              },
            ],
            water: {},
          },
          {
            path: ['forks', 'f1'],
            siblings: [
              {
                kind: 'set',
                value: { big: 'y'.repeat(500) },
                writer: 'agent',
                origin: 'agent',
                hlc: at(2),
                epoch: 0,
              },
              {
                kind: 'delete',
                writer: 'person',
                origin: 'person',
                hlc: at(3),
                epoch: 0,
              },
            ],
            water: { agent: at(2) },
          },
        ],
        ranges: { person: [[1, 2]], agent: [[1, 1]] },
        settled: { person: at(3), agent: at(2) },
        generation: {
          lineage: 'l',
          instance: 'g',
          index: 0,
          replayBase: 0,
          seq: 0,
          reason: 'genesis',
          policy: 'discard',
          extent: {},
          preCutMax: {},
          firstStamps: { person: at(1), agent: at(2) },
          receipts: { person: [[1, 2]], agent: [[1, 1]] },
          floor: 0,
          passing: {},
        },
        everMax: { person: at(3), agent: at(2) },
      }),
    ).toBe(true);
    const joiner = client(relay, 'joiner');
    joiner.hello();
    const welcome = joiner.sent.find((m) => m.t === 'welcome');
    if (welcome?.t !== 'welcome' || welcome.mode !== 'snapshot')
      throw new Error('no snapshot');
    const regs = welcome.registers ?? [];
    expect(JSON.stringify(regs)).not.toContain('yyyy');
    expect(regs.every((r) => Object.keys(r.water).length === 0)).toBe(true);
  });
});
