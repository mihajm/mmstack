import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OpPolicy, PolicyRoomInfo, PolicyViolation } from './policy';
import {
  createRelay,
  type CutRow,
  type RelayOptions,
  type RelayRow,
  type RelaySocket,
  type RoomSnapshot,
  type RoomState,
} from './relay';
import { createRegisterStore } from './register';
import {
  MESH_PROTO_VERSION,
  type GenerationState,
  type HelloMsg,
  type OpEnvelope,
  type RegisterCheckpoint,
  type SeqEnvelope,
  type ServerMsg,
  type SyncOp,
} from './wire';

// Who creates a room, what every generation carries and what a restored checkpoint keeps, held
// against the real relay. Everything is read where it left the relay: what a socket received and
// what a persistence hook was handed, with the room state beside it.

type Gate = { resolve(): void; reject(cause: unknown): void };
type Welcome = Extract<ServerMsg, { t: 'welcome' }>;
type Drop = Extract<ServerMsg, { t: 'drop' }>;

const flush = async (turns = 50): Promise<void> => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

const rootSeed: readonly RegisterCheckpoint[] = [
  {
    path: [],
    siblings: [
      {
        kind: 'set',
        value: { k: {} },
        writer: 'z',
        origin: 'z',
        hlc: { p: 1, l: 0 },
        epoch: 0,
      },
    ],
    water: {},
  },
];

const genesis = (
  over: Partial<Record<keyof GenerationState, unknown>> = {},
): GenerationState =>
  ({
    instance: 'g0',
    lineage: 'L0',
    index: 0,
    replayBase: 0,
    seq: 0,
    reason: 'genesis',
    policy: 'discard',
    extent: {},
    preCutMax: {},
    firstStamps: {},
    receipts: {},
    ...over,
  }) as GenerationState;

/** A checkpoint built from what a hook was handed, captured inside the hook. */
const checkpointOf = (state: RoomState): RoomSnapshot => ({
  seq: state.seq,
  registers: state.checkpoint(),
  ranges: state.ranges,
  settled: state.settled,
  schemaVersion: state.schemaVersion,
  generation: state.generation,
  everMax: state.everMax,
  refused: state.refused,
  empty: state.empty,
});

const welcomes = (got: readonly ServerMsg[]): Welcome[] =>
  got.filter((m): m is Welcome => m.t === 'welcome');
const drops = (got: readonly ServerMsg[]): Drop[] =>
  got.filter((m): m is Drop => m.t === 'drop');
const fieldsOf = (w: Welcome | undefined) =>
  w && {
    instance: w.instance,
    lineage: w.lineage,
    index: w.index,
    replayBase: w.replayBase,
    empty: w.empty,
  };

type Mode = 'gated' | 'void';
type Opts = {
  readonly commit?: Mode;
  readonly row?: Mode;
  readonly policy?: OpPolicy;
  readonly snapshot?: RoomSnapshot;
};

function harness(o: Opts = {}) {
  const gates: Gate[] = [];
  const rowGates: Gate[] = [];
  const events: string[] = [];
  const commits: { env: SeqEnvelope; state: RoomState; cp: RoomSnapshot }[] =
    [];
  const rows: { row: RelayRow; state: RoomState; cp: RoomSnapshot }[] = [];
  const dropped: string[] = [];
  const rejected: [string, number | undefined][] = [];
  const violations: PolicyViolation[] = [];
  const failed: unknown[] = [];
  const gate = (into: Gate[]) =>
    new Promise<void>((resolve, reject) => into.push({ resolve, reject }));
  const options: RelayOptions = {
    policy: o.policy ?? { verifyCitations: true },
    onCommit: (_r, env, state) => {
      events.push(`commit ${env.seq}`);
      commits.push({ env, state, cp: checkpointOf(state) });
      return o.commit === 'gated' ? gate(gates) : undefined;
    },
    onRow: (_r, row, state) => {
      events.push(`row ${row.kind} ${row.seq}`);
      rows.push({ row, state, cp: checkpointOf(state) });
      return o.row === 'gated' ? gate(rowGates) : undefined;
    },
    onDrop: (_r, _env, reason) => void dropped.push(reason),
    onReject: (_r, _ctx, reason, expected) =>
      void rejected.push([reason, expected]),
    onViolation: (_r, v) => void violations.push(v),
    onDurabilityFailed: (_r, env) => void failed.push(env),
    onRowDurabilityFailed: (_r, row) => void failed.push(row),
  };
  const relay = createRelay(options);
  if (o.snapshot) expect(relay.hydrate('r', o.snapshot)).toBe(true);

  let rid = 0;
  const open = (origin: string, writer = origin) => {
    const got: ServerMsg[] = [];
    const socket: RelaySocket = {
      send: (m) => {
        got.push(m);
        events.push(`${origin} ${m.t}`);
      },
      close: () => undefined,
    };
    const conn = relay.connect(socket, { writer });
    const hello = (h: Partial<Record<keyof HelloMsg, unknown>> = {}): void =>
      conn.receive({
        t: 'hello',
        room: 'r',
        origin,
        proto: MESH_PROTO_VERSION,
        policyVersion: 0,
        rid: ++rid,
        ...h,
      } as HelloMsg);
    const inst = (): string => welcomes(got).at(-1)?.instance ?? 'unwelcomed';
    const send = (env: OpEnvelope): void =>
      conn.receive({ t: 'env', room: 'r', env });
    const env = (
      version: number,
      ops: readonly SyncOp[],
      over: Partial<OpEnvelope> = {},
    ): OpEnvelope => ({
      proto: MESH_PROTO_VERSION,
      instance: inst(),
      origin,
      writer,
      version,
      hlc: { p: version * 10, l: origin.charCodeAt(0) },
      policyVersion: 0,
      ops,
      ...over,
    });
    const seed = (version: number, over: Partial<OpEnvelope> = {}) =>
      env(version, [rootSet(origin)], { seed: true, ...over });
    const write = (
      version: number,
      key: string,
      over: Partial<OpEnvelope> = {},
    ) => env(version, [leafSet(key, version)], over);
    return { got, conn, hello, inst, send, env, seed, write, origin };
  };
  const join = (
    origin: string,
    h: Partial<Record<keyof HelloMsg, unknown>> = {},
  ) => {
    const p = open(origin);
    p.hello(h);
    return p;
  };
  return {
    relay,
    gates,
    rowGates,
    events,
    commits,
    rows,
    dropped,
    rejected,
    violations,
    failed,
    open,
    join,
  };
}

const rootSet = (origin: string): SyncOp => ({
  kind: 'set',
  path: [],
  next: { by: origin, k: {} },
  cites: [],
  epoch: 0,
});
const leafSet = (key: string, value: unknown): SyncOp => ({
  kind: 'set',
  path: ['k', key],
  next: value,
  cites: [],
  epoch: 0,
});
const citingUnknown = (key: string): SyncOp => ({
  kind: 'set',
  path: ['k', key],
  next: 1,
  cites: [{ origin: 'nobody', hlc: { p: 999, l: 0 } }],
  epoch: 0,
});

const cutRows = (rows: readonly { row: RelayRow }[]): CutRow[] =>
  rows.flatMap((r) => (r.row.kind === 'cut' ? [r.row] : []));

describe('relay: every welcome carries the generation fields and emptiness', () => {
  it('at creation: snapshot, up-to-date and delta all carry lineage, index 0, replay base 0 and empty', () => {
    const h = harness();
    const a = h.join('a');
    const [w0] = welcomes(a.got);
    expect(w0).toMatchObject({
      mode: 'snapshot',
      seq: 0,
      index: 0,
      replayBase: 0,
      empty: true,
    });
    expect(typeof w0.lineage).toBe('string');
    expect(w0.lineage.length).toBeGreaterThan(0);
    expect(w0.lineage).not.toBe(w0.instance);
    const b = h.join('b', { seq: 0, instance: w0.instance });
    expect(welcomes(b.got)[0]).toMatchObject({
      mode: 'up-to-date',
      ...fieldsOf(w0),
    });
    a.send(a.seed(1));
    const c = h.join('c', { seq: 0, instance: w0.instance });
    expect(welcomes(c.got)[0]).toMatchObject({
      mode: 'delta',
      seq: 1,
      ...fieldsOf(w0),
      empty: false,
    });
    const d = h.join('d');
    expect(welcomes(d.got)[0]).toMatchObject({
      mode: 'snapshot',
      ...fieldsOf(w0),
      empty: false,
    });
    expect(h.commits[0].state.generation).toMatchObject({
      instance: w0.instance,
      lineage: w0.lineage,
      index: 0,
      replayBase: 0,
    });
    expect(h.commits[0].state.empty).toBe(false);
  });

  it('a replay cut keeps the lineage and the replay base; a discard cut and a migration set it to their own index', () => {
    const h = harness();
    const a = h.join('a');
    const lineage = welcomes(a.got)[0].lineage;
    a.send(a.seed(1));
    const check = (
      index: number,
      replayBase: number,
      reason: string,
    ): Welcome => {
      const w = welcomes(a.got).at(-1) as Welcome;
      expect(w).toMatchObject({
        mode: 'snapshot',
        lineage,
        index,
        replayBase,
        empty: false,
        reason,
      });
      expect(h.relay.room('r')?.instance).toBe(w.instance);
      // a later hello of that generation is answered with the same fields
      const late = h.join(`late${index}`, { seq: w.seq, instance: w.instance });
      expect(welcomes(late.got)[0]).toMatchObject({
        mode: 'up-to-date',
        ...fieldsOf(w),
      });
      return w;
    };
    expect(h.relay.cut('r', { reason: 'compaction' })).toBe(true);
    const w1 = check(1, 0, 'compaction');
    expect(cutRows(h.rows).at(-1)?.record).toMatchObject({
      instance: w1.instance,
      lineage,
      index: 1,
      replayBase: 0,
      policy: 'replay',
    });
    expect(h.relay.cut('r', { reason: 'rollback', seed: rootSeed })).toBe(true);
    const w2 = check(2, 2, 'rollback');
    expect(cutRows(h.rows).at(-1)?.record).toMatchObject({
      instance: w2.instance,
      lineage,
      index: 2,
      replayBase: 2,
      policy: 'discard',
    });
    expect(h.relay.cut('r', { reason: 'consensus' })).toBe(true);
    check(3, 2, 'consensus');
    a.send(a.env(2, [rootSet('a')], { schemaVersion: 1 }));
    const w4 = check(4, 4, 'migration');
    expect(h.commits.at(-1)?.state.generation).toMatchObject({
      instance: w4.instance,
      lineage,
      index: 4,
      replayBase: 4,
      reason: 'migration',
    });
  });

  it('a fresh relay over what the host was handed answers with the same fields and hands the host nothing', () => {
    const h = harness();
    const a = h.join('a');
    a.send(a.seed(1));
    h.relay.cut('r', { reason: 'compaction' });
    h.relay.cut('r', { reason: 'rollback', seed: rootSeed });
    h.relay.cut('r', { reason: 'compaction' });
    a.send(a.write(2, 'x'));
    const live = welcomes(a.got).at(-1) as Welcome;
    expect(live).toMatchObject({ index: 3, replayBase: 2 });
    const handed = h.commits.at(-1)?.cp as RoomSnapshot;
    const back = harness({ snapshot: handed });
    const b = back.join('b');
    expect(welcomes(b.got)[0]).toMatchObject({
      mode: 'snapshot',
      seq: handed.seq,
      ...fieldsOf(live),
      empty: false,
    });
    const c = back.join('c', { seq: handed.seq, instance: live.instance });
    expect(welcomes(c.got)[0]).toMatchObject({
      mode: 'up-to-date',
      ...fieldsOf(live),
    });
    expect(back.rows).toEqual([]);
    expect(back.relay.room('r')?.seq).toBe(handed.seq);
  });

  it('a cut that installs a supplied seed ends emptiness; a replay cut and a refusal do not', () => {
    const h = harness();
    const a = h.join('a');
    a.send(a.env(1, [citingUnknown('x')]));
    expect(h.rows.at(-1)?.state.empty).toBe(true);
    expect(h.relay.cut('r', { reason: 'rollback', seed: rootSeed })).toBe(true);
    expect(h.rows.at(-1)?.state.empty).toBe(false);
    expect(welcomes(a.got).at(-1)).toMatchObject({
      reason: 'rollback',
      empty: false,
    });
    a.send(a.seed(2));
    expect(drops(a.got).map((d) => d.reason)).toEqual(['citation', 'seeded']);
  });

  it('a checkpoint with sound fields restores the stored emptiness, and none stored as not empty', () => {
    const stored = harness({
      snapshot: { seq: 2, generation: genesis(), empty: true },
    });
    expect(welcomes(stored.join('a').got)[0]).toMatchObject({ empty: true });
    const absent = harness({ snapshot: { seq: 2, generation: genesis() } });
    const b = absent.join('b');
    expect(welcomes(b.got)[0]).toMatchObject({ empty: false });
    b.send(b.seed(1));
    expect(drops(b.got).map((d) => d.reason)).toEqual(['seeded']);
    expect(absent.rows.map((r) => r.state.empty)).toEqual([false]);
  });

  it('a room that only refused restores empty from what the host was handed, and its seed is admitted', () => {
    const h = harness();
    const a = h.join('a');
    a.send(a.env(1, [citingUnknown('x')]));
    expect(h.rows.map((r) => r.row.kind)).toEqual(['refuse']);
    const handed = h.rows[0].cp;
    expect(handed).toMatchObject({ seq: 1, empty: true });
    const back = harness({ snapshot: handed });
    const b = back.join('b');
    expect(welcomes(b.got)[0]).toMatchObject({ seq: 1, empty: true });
    b.send(b.seed(1));
    expect(drops(b.got)).toEqual([]);
    expect(back.commits.map((c) => c.env.seq)).toEqual([2]);
    expect(back.rows).toEqual([]);
  });

  it('the replay base over a run of cuts is the index of the last discard cut, or 0', () => {
    const policies = [
      'replay',
      'replay',
      'discard',
      'replay',
      'discard',
      'discard',
      'replay',
      'replay',
      'replay',
      'discard',
      'replay',
    ] as const;
    const h = harness();
    const a = h.join('a');
    const lineage = welcomes(a.got)[0].lineage;
    a.send(a.seed(1));
    let lastDiscard = 0;
    policies.forEach((policy, i) => {
      const index = i + 1;
      expect(
        policy === 'replay'
          ? h.relay.cut('r', { reason: 'compaction' })
          : h.relay.cut('r', { reason: 'rollback', seed: rootSeed }),
      ).toBe(true);
      if (policy === 'discard') lastDiscard = index;
      const w = welcomes(a.got).at(-1) as Welcome;
      expect([w.lineage, w.index, w.replayBase]).toEqual([
        lineage,
        index,
        lastDiscard,
      ]);
      const record = cutRows(h.rows).at(-1)?.record;
      expect(record).toMatchObject({
        instance: w.instance,
        lineage,
        index,
        replayBase: lastDiscard,
      });
      expect(h.rows.at(-1)?.state.generation).toMatchObject({
        instance: w.instance,
        lineage,
        index,
        replayBase: lastDiscard,
      });
    });
  });
});

describe('relay: lineage and instance ids', () => {
  afterEach(() => vi.unstubAllGlobals());

  const mint = () => {
    const lineages = new Set<string>();
    const instances: string[] = [];
    for (let room = 0; room < 25; room++) {
      const h = harness();
      const a = h.join('a');
      const first = welcomes(a.got)[0];
      lineages.add(first.lineage);
      instances.push(first.instance);
      a.send(a.seed(1));
      for (let c = 0; c < 4; c++) {
        h.relay.cut('r', { reason: c % 2 ? 'compaction' : 'consensus' });
        const w = welcomes(a.got).at(-1) as Welcome;
        expect(w.lineage).toBe(first.lineage);
        instances.push(w.instance);
      }
    }
    return { lineages, instances };
  };

  it('never repeat across rooms and cuts, and a cut keeps its lineage', () => {
    const { lineages, instances } = mint();
    expect(lineages.size).toBe(25);
    expect(new Set(instances).size).toBe(instances.length);
    for (const id of [...lineages, ...instances]) expect(id).not.toBe('');
    for (const l of lineages) expect(instances).not.toContain(l);
  });

  it('never repeat without crypto.randomUUID either', () => {
    vi.stubGlobal('crypto', {});
    const { lineages, instances } = mint();
    expect(lineages.size).toBe(25);
    expect(new Set(instances).size).toBe(instances.length);
    for (const id of [...lineages, ...instances]) expect(id).not.toBe('');
  });
});

describe('relay: the marked seed', () => {
  it("two seeds in one tick: the first is admitted, the second hears 'seeded' only once the first is durable", async () => {
    const h = harness({ commit: 'gated' });
    const a = h.join('a');
    const b = h.join('b');
    const sa = a.seed(1);
    const sb = b.seed(1);
    a.send(sa);
    b.send(sb);
    expect(h.dropped).toEqual(['seeded']);
    expect(h.rows.map((r) => r.row)).toEqual([
      {
        kind: 'refuse',
        seq: 2,
        instance: sb.instance,
        origin: 'b',
        version: 1,
        reason: 'seeded',
      },
    ]);
    expect(h.rows[0].state).toMatchObject({
      seq: 2,
      empty: false,
      refused: { 'b#1': 'seeded' },
    });
    expect(drops(b.got)).toEqual([]);
    expect(b.got.map((m) => m.t)).toEqual(['welcome']);
    h.gates[0].resolve();
    await flush();
    expect(b.got.map((m) => m.t)).toEqual(['welcome', 'env', 'drop']);
    expect(drops(b.got)).toEqual([
      {
        t: 'drop',
        room: 'r',
        origin: 'b',
        version: 1,
        instance: sb.instance,
        reason: 'seeded',
        seq: 2,
      },
    ]);
    expect(b.got.some((m) => m.t === 'eject')).toBe(false);
    // the loser stays a member and writes on
    b.send(b.write(2, 'b2'));
    expect(h.commits.map((c) => c.env.seq)).toEqual([1, 3]);
  });

  it("'seeded' waits for its own row's durability", async () => {
    const h = harness({ row: 'gated' });
    const a = h.join('a');
    const b = h.join('b');
    a.send(a.seed(1));
    b.send(b.seed(1));
    expect(drops(b.got)).toEqual([]);
    h.rowGates[0].resolve();
    await flush();
    expect(drops(b.got).map((d) => [d.reason, d.seq])).toEqual([['seeded', 2]]);
  });

  it('a seed into a room whose first envelope was refused is admitted: the sequence is above 0 and the room still empty', () => {
    const h = harness();
    const a = h.join('a');
    a.send(a.env(1, [citingUnknown('x')]));
    expect(drops(a.got).map((d) => d.reason)).toEqual(['citation']);
    const c = h.join('c');
    expect(welcomes(c.got)[0]).toMatchObject({ seq: 1, empty: true });
    a.send(a.seed(2));
    expect(drops(a.got).map((d) => d.reason)).toEqual(['citation']);
    expect(h.commits.map((x) => [x.env.seq, x.env.seed])).toEqual([[2, true]]);
    expect(h.commits[0].state.empty).toBe(false);
  });

  it("a seed below a version its origin already had admitted hears 'order', not 'seeded', and writes no row", () => {
    const h = harness();
    const a = h.join('a');
    const b = h.join('b');
    a.send(a.seed(1));
    b.send(b.write(2, 'b2'));
    const late = b.seed(1);
    b.send(late);
    expect(drops(b.got)).toEqual([
      {
        t: 'drop',
        room: 'r',
        origin: 'b',
        version: 1,
        instance: late.instance,
        reason: 'order',
        seq: 2,
      },
    ]);
    expect(h.rows).toEqual([]);
  });

  it("a resent winning seed is 'duplicate', never 'seeded'; a resent losing seed is 'seeded' again from one row", () => {
    const h = harness();
    const a = h.join('a');
    const b = h.join('b');
    const sa = a.seed(1);
    const sb = b.seed(1);
    a.send(sa);
    b.send(sb);
    a.send(sa);
    b.send(sb);
    expect(drops(a.got).map((d) => [d.reason, d.instance])).toEqual([
      ['duplicate', sa.instance],
    ]);
    expect(drops(b.got).map((d) => [d.reason, d.seq])).toEqual([
      ['seeded', 2],
      ['seeded', 2],
    ]);
    expect(h.rows.map((r) => r.row.kind)).toEqual(['refuse']);
    expect(h.relay.room('r')?.seq).toBe(2);
  });

  it("after a cut the lineage's receipts answer a resent seed and a resent write 'duplicate'", () => {
    const h = harness();
    const a = h.join('a');
    const b = h.join('b');
    a.send(a.seed(1));
    a.send(a.write(2, 'a2'));
    b.send(b.seed(1));
    expect(h.relay.cut('r', { reason: 'compaction' })).toBe(true);
    const seq = h.relay.room('r')?.seq;
    a.send(a.seed(1));
    a.send(a.write(2, 'a2'));
    expect(drops(a.got).map((d) => [d.reason, d.instance])).toEqual([
      ['duplicate', a.inst()],
      ['duplicate', a.inst()],
    ]);
    expect(h.relay.room('r')?.seq).toBe(seq);
    // the loser's refusal was the old generation's: judged again, it loses again
    b.send(b.seed(1));
    expect(drops(b.got).map((d) => [d.reason, d.instance])).toEqual([
      ['seeded', welcomes(b.got)[0].instance],
      ['seeded', b.inst()],
    ]);
    expect(h.rows.map((r) => r.row.kind)).toEqual(['refuse', 'cut', 'refuse']);
  });

  it("a seed above the room's version is admitted without a cut and raises the version", async () => {
    const h = harness();
    const a = h.join('a');
    const w0 = welcomes(a.got)[0];
    a.send(a.seed(1, { schemaVersion: 2 }));
    expect(h.rows).toEqual([]);
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0].state).toMatchObject({
      seq: 1,
      schemaVersion: 2,
      empty: false,
    });
    expect(h.commits[0].state.generation).toMatchObject({
      instance: w0.instance,
      lineage: w0.lineage,
      index: 0,
      replayBase: 0,
      reason: 'genesis',
    });
    expect(welcomes(a.got)).toHaveLength(1);
    expect(h.relay.room('r')?.instance).toBe(w0.instance);
    const b = h.join('b', { schemaVersion: 2 });
    expect(welcomes(b.got)[0]).toMatchObject({
      schemaVersion: 2,
      index: 0,
      instance: w0.instance,
    });
    const old = h.join('old', { schemaVersion: 1 });
    await flush();
    expect(old.got).toEqual([
      { t: 'reject', room: 'r', reason: 'schema', expected: 2 },
    ]);
  });

  it("a seed below the room's version is dropped 'schema' without a row; the room stays empty and the next good seed wins", () => {
    const h = harness({
      snapshot: {
        seq: 0,
        schemaVersion: 1,
        empty: true,
        generation: genesis(),
      },
    });
    const a = h.join('a');
    const low = a.seed(1, { schemaVersion: 0 });
    a.send(low);
    expect(drops(a.got)).toEqual([
      {
        t: 'drop',
        room: 'r',
        origin: 'a',
        version: 1,
        instance: low.instance,
        reason: 'schema',
        seq: 0,
      },
    ]);
    expect(h.rows).toEqual([]);
    expect(h.relay.room('r')?.seq).toBe(0);
    const b = h.join('b');
    expect(welcomes(b.got)[0]).toMatchObject({ empty: true, schemaVersion: 1 });
    b.send(b.seed(1, { schemaVersion: 1 }));
    expect(h.commits.map((c) => [c.env.origin, c.state.schemaVersion])).toEqual(
      [['b', 1]],
    );
    // resent, the low seed is still judged at the schema step: nothing was remembered
    a.send(low);
    expect(drops(a.got).map((d) => d.reason)).toEqual(['schema', 'schema']);
  });

  it("a seed without a version is not tested at the schema step and leaves the room's version", () => {
    const h = harness({
      snapshot: {
        seq: 0,
        schemaVersion: 3,
        empty: true,
        generation: genesis(),
      },
    });
    const a = h.join('a');
    a.send(a.seed(1));
    expect(drops(a.got)).toEqual([]);
    expect(h.commits[0].state).toMatchObject({
      schemaVersion: 3,
      empty: false,
    });
    expect(welcomes(h.join('b').got)[0]).toMatchObject({ schemaVersion: 3 });
  });

  it("a 'schema' drop that rests on a raise not yet durable is not heard until the raise is", async () => {
    const h = harness({ commit: 'gated' });
    const a = h.join('a');
    const b = h.join('b');
    a.send(a.seed(1, { schemaVersion: 2 }));
    const stale = b.seed(1, { schemaVersion: 1 });
    b.send(stale);
    expect(h.dropped).toEqual(['schema']);
    expect(drops(b.got)).toEqual([]);
    h.gates[0].resolve();
    await flush();
    expect(b.got.map((m) => m.t)).toEqual(['welcome', 'env', 'drop']);
    expect(drops(b.got)).toEqual([
      {
        t: 'drop',
        room: 'r',
        origin: 'b',
        version: 1,
        instance: stale.instance,
        reason: 'schema',
        seq: 1,
      },
    ]);
  });

  it("a 'schema' drop behind a raise whose durability fails is never heard: the room stalls", async () => {
    const h = harness({ commit: 'gated' });
    const a = h.join('a');
    const b = h.join('b');
    a.send(a.seed(1, { schemaVersion: 2 }));
    b.send(b.seed(1, { schemaVersion: 1 }));
    h.gates[0].reject(new Error('lost'));
    await flush();
    expect(h.relay.room('r')?.stalled).toBe(true);
    expect(h.failed).toHaveLength(1);
    expect(drops(b.got)).toEqual([]);
    expect(b.got.map((m) => m.t)).toEqual(['welcome']);
  });
});

describe('relay: a misshapen seed mark ejects its sender', () => {
  const misshapen: [
    string,
    (p: ReturnType<ReturnType<typeof harness>['open']>) => OpEnvelope,
  ][] = [
    ['seed: false', (p) => p.seed(1, { seed: false as unknown as true })],
    ['a string mark', (p) => p.seed(1, { seed: 'yes' as unknown as true })],
    [
      'two ops',
      (p) => p.env(1, [rootSet(p.origin), leafSet('x', 1)], { seed: true }),
    ],
    ['a nested path', (p) => p.env(1, [leafSet('x', 1)], { seed: true })],
    [
      'a cite',
      (p) =>
        p.env(
          1,
          [
            {
              ...rootSet(p.origin),
              cites: [{ origin: 'z', hlc: { p: 1, l: 0 } }],
            },
          ],
          { seed: true },
        ),
    ],
    [
      'a non-zero epoch',
      (p) => p.env(1, [{ ...rootSet(p.origin), epoch: 1 }], { seed: true }),
    ],
  ];

  it.each(misshapen)(
    "%s: 'malformed' with detail 'seed-shape', in an empty room",
    (_, make) => {
      const h = harness();
      const a = h.join('a');
      const b = h.join('b');
      a.send(make(a));
      expect(a.got.at(-1)).toEqual({
        t: 'eject',
        room: 'r',
        writer: 'a',
        reason: 'malformed',
      });
      expect(h.violations).toEqual([
        { writer: 'a', reason: 'malformed', detail: 'seed-shape' },
      ]);
      expect(h.relay.room('r')?.seq).toBe(0);
      expect(h.commits).toEqual([]);
      expect(h.rows).toEqual([]);
      expect(welcomes(h.join('c').got)[0]).toMatchObject({ empty: true });
      expect(b.got.filter((m) => m.t === 'eject')).toHaveLength(1);
    },
  );

  it('a misshapen seed of another generation ejects before the generation fence', () => {
    const h = harness();
    const a = h.join('a');
    a.send(
      a.seed(1, { seed: false as unknown as true, instance: 'elsewhere' }),
    );
    expect(h.dropped).toEqual([]);
    expect(h.violations).toEqual([
      { writer: 'a', reason: 'malformed', detail: 'seed-shape' },
    ]);
  });

  it('an envelope both malformed and a misshapen seed is ejected with the general fault', () => {
    const h = harness();
    const a = h.join('a');
    a.send(a.seed(0, { seed: false as unknown as true }));
    expect(h.violations).toEqual([
      { writer: 'a', reason: 'malformed', detail: 'version' },
    ]);
  });
});

describe('relay: the room policy and the seed', () => {
  const infos: PolicyRoomInfo[] = [];
  // a guest may never write the root; an agent may only create the room
  const policy: OpPolicy = {
    verifyCitations: true,
    canWrite: (ctx, path, _room, info) => {
      if (info) infos.push(info);
      if (path.length > 0) return true;
      if (ctx.kind === 'guest') return false;
      return ctx.kind !== 'agent' || info?.empty === true;
    },
  };
  const as = (h: ReturnType<typeof harness>, origin: string, kind: string) => {
    const got: ServerMsg[] = [];
    let rid = 1000;
    const conn = h.relay.connect(
      { send: (m) => void got.push(m), close: () => undefined },
      { writer: origin, kind },
    );
    conn.receive({
      t: 'hello',
      room: 'r',
      origin,
      proto: MESH_PROTO_VERSION,
      policyVersion: 0,
      rid: ++rid,
    });
    const inst = () => welcomes(got).at(-1)?.instance ?? '';
    const seed = (version: number): OpEnvelope => ({
      proto: MESH_PROTO_VERSION,
      instance: inst(),
      origin,
      writer: origin,
      version,
      hlc: { p: version * 10, l: 0 },
      policyVersion: 0,
      ops: [rootSet(origin)],
      seed: true,
    });
    return {
      got,
      send: (env: OpEnvelope) => conn.receive({ t: 'env', room: 'r', env }),
      seed,
      inst,
    };
  };

  it('is told the room is empty: an agent creates a room after a refusal, at a sequence above 0', () => {
    infos.length = 0;
    const h = harness({ policy });
    const a = h.join('a');
    a.send(a.env(1, [citingUnknown('x')]));
    const agent = as(h, 'ag', 'agent');
    agent.send(agent.seed(1));
    expect(infos.at(-1)).toMatchObject({ seq: 1, empty: true });
    expect(h.commits.map((c) => c.env.origin)).toEqual(['ag']);
    a.send(a.write(2, 'x'));
    expect(infos.at(-1)).toMatchObject({ seq: 2, empty: false });
  });

  it("a seed the policy forbids in an empty room ejects; a losing seed hears 'seeded' before the policy is asked", () => {
    infos.length = 0;
    const h = harness({ policy });
    const guest = as(h, 'gu', 'guest');
    guest.send(guest.seed(1));
    expect(guest.got.at(-1)).toMatchObject({ t: 'eject', reason: 'can-write' });
    const a = h.join('a');
    a.send(a.seed(1));
    const late = as(h, 'gl', 'guest');
    const asked = infos.length;
    late.send(late.seed(1));
    expect(infos.length).toBe(asked);
    expect(drops(late.got).map((d) => d.reason)).toEqual(['seeded']);
    expect(late.got.some((m) => m.t === 'eject')).toBe(false);
  });
});

describe('relay: eviction reads emptiness', () => {
  const handedSeqs = (h: ReturnType<typeof harness>): number[] =>
    h.events.flatMap((e) => {
      const m = /^(?:row \w+|commit) (\d+)$/.exec(e);
      return m ? [Number(m[1])] : [];
    });

  it('an empty room whose refusal row the host was handed is kept when its last member leaves; the next join is the same lineage and the next row the next sequence', () => {
    const h = harness();
    const a = h.join('a');
    const lineage = welcomes(a.got)[0].lineage;
    a.send(a.env(1, [citingUnknown('x')]));
    expect(h.relay.room('r')?.seq).toBe(1);
    a.conn.disconnect();
    expect(h.relay.room('r')).toMatchObject({ seq: 1, members: 0 });
    const b = h.join('b');
    expect(welcomes(b.got)[0]).toMatchObject({ seq: 1, empty: true, lineage });
    b.send(b.seed(1));
    expect(h.events.filter((e) => !/^[ab] /.test(e))).toEqual([
      'row refuse 1',
      'commit 2',
    ]);
  });

  it('a room the host knows nothing of is evicted when its last member leaves; the next join is a new lineage', () => {
    const h = harness();
    const a = h.join('a');
    const lineage = welcomes(a.got)[0].lineage;
    a.conn.disconnect();
    expect(h.relay.room('r')).toBeUndefined();
    const b = h.join('b');
    expect(welcomes(b.got)[0]).toMatchObject({ seq: 0, empty: true });
    expect(welcomes(b.got)[0].lineage).not.toBe(lineage);
  });

  it.each([
    ['a protocol-5 hello', { proto: 5 }],
    ['a hello without a valid request id', { rid: 0 }],
    ['a hello at another policy version', { policyVersion: 7 }],
    ['a hello below the schema version', { schemaVersion: -1 }],
  ] as const)(
    '%s rejected right after hydrating an empty room leaves the hydrated room in place',
    (_, hello) => {
      const h = harness({
        snapshot: { seq: 4, registers: [], empty: true, generation: genesis() },
      });
      const x = h.open('x');
      x.hello(hello);
      expect(x.got.map((m) => m.t)).toEqual(['reject']);
      expect(h.relay.room('r')).toMatchObject({ seq: 4, instance: 'g0' });
      const a = h.join('a');
      expect(fieldsOf(welcomes(a.got)[0])).toMatchObject({
        instance: 'g0',
        lineage: 'L0',
        empty: true,
      });
      a.send(a.seed(1));
      expect(handedSeqs(h)).toEqual([5]);
    },
  );

  it('across a long mixed run the rows handed for one room never repeat a sequence number', () => {
    const h = harness();
    let state = 7;
    const next = (n: number): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state >>> 16) % n;
    };
    const origins = ['a', 'b', 'c'];
    const versions = new Map<string, number>();
    const version = (o: string): number => {
      const v = (versions.get(o) ?? 0) + 1;
      versions.set(o, v);
      return v;
    };
    const held = new Map<string, ReturnType<typeof h.open>>();
    const rejects: Partial<Record<keyof HelloMsg, unknown>>[] = [
      { proto: 5 },
      { rid: 0 },
      { policyVersion: 7 },
    ];
    let seeded = false;
    for (let step = 0; step < 600; step++) {
      const o = origins[next(origins.length)];
      const p = held.get(o);
      const act = next(8);
      if (!p || act === 0) {
        const fresh = h.open(o);
        if (next(4) === 0) fresh.hello(rejects[next(rejects.length)]);
        else {
          fresh.hello();
          held.set(o, fresh);
        }
      } else if (act <= 2) {
        p.send(p.env(version(o), [citingUnknown(`x${step}`)]));
      } else if (act === 3 && step > 400) {
        seeded = true;
        p.send(p.seed(version(o)));
      } else if (act <= 5 && seeded) {
        p.send(p.write(version(o), `k${step}`));
      } else {
        p.conn.disconnect();
        held.delete(o);
      }
    }
    const seqs = handedSeqs(h);
    expect(seqs.length).toBeGreaterThan(20);
    expect(h.commits.length).toBeGreaterThan(0);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it('a room that admitted is kept, and so is one that ejected a member', () => {
    const h = harness();
    const a = h.join('a');
    a.send(a.seed(1));
    a.conn.disconnect();
    expect(h.relay.room('r')).toBeDefined();
    const g = harness();
    const x = g.join('x');
    const y = g.join('y');
    x.send(x.seed(1, { seed: false as unknown as true }));
    y.conn.disconnect();
    expect(g.relay.room('r')).toBeDefined();
  });
});

describe('relay: restoring a checkpoint without valid generation fields', () => {
  const legacy: RoomSnapshot = {
    seq: 4,
    registers: rootSeed,
    schemaVersion: 1,
    ranges: { a: [[1, 3]] },
    settled: { a: { p: 30, l: 0 } },
    everMax: { a: { p: 99, l: 0 }, q: { p: 5, l: 0 } },
    refused: { 'b#1': 'citation' },
    generation: {
      instance: 'old',
      seq: 2,
      index: 3,
      reason: 'compaction',
      policy: 'replay',
      extent: {},
      preCutMax: { a: { p: 20, l: 0 } },
      firstStamps: { a: { p: 10, l: 0 } },
      receipts: { a: { old: [[1, 3]] } },
    } as unknown as GenerationState,
  };

  it('owes one restore row at the next sequence, handed to the host before any welcome is sent', () => {
    const h = harness({ snapshot: legacy });
    expect(h.rows).toEqual([]);
    expect(h.relay.room('r')?.seq).toBe(5);
    const a = h.join('a');
    expect(h.events).toEqual(['row cut 5', 'a welcome']);
    const [{ row, state }] = h.rows;
    const cut = row as CutRow;
    expect(cut).toMatchObject({ kind: 'cut', seq: 5, dropped: 0 });
    expect(cut.record).toEqual({
      ...state.generation,
      seed: rootSeed,
    });
    expect(cut.record).toMatchObject({
      seq: 5,
      index: 0,
      replayBase: 0,
      reason: 'restore',
      policy: 'discard',
      extent: {},
      preCutMax: {},
      firstStamps: {},
      receipts: {},
    });
    expect(cut.record.lineage).not.toBe('');
    expect(cut.record.instance).not.toBe('old');
    expect(cut.record.lineage).not.toBe(cut.record.instance);
    expect(state).toMatchObject({
      seq: 5,
      empty: false,
      schemaVersion: 1,
      ranges: {},
      wm: {},
      settled: {},
      everMax: {},
      refused: {},
    });
    expect(h.rows[0].cp.registers).toEqual(rootSeed);
    expect(welcomes(a.got)[0]).toMatchObject({
      mode: 'snapshot',
      seq: 5,
      instance: cut.record.instance,
      lineage: cut.record.lineage,
      index: 0,
      replayBase: 0,
      empty: false,
      schemaVersion: 1,
      wm: {},
      receipts: {},
      registers: rootSeed,
    });
    // a second member names nothing new: one row only
    h.join('b');
    expect(h.rows).toHaveLength(1);
  });

  it('every welcome waits for the restore row to be durable', async () => {
    const h = harness({ snapshot: legacy, row: 'gated' });
    const a = h.join('a');
    expect(welcomes(a.got)).toEqual([]);
    h.rowGates[0].resolve();
    await flush();
    expect(welcomes(a.got)).toHaveLength(1);
  });

  it('a restore row whose durability fails stalls the room: nothing names the lineage', async () => {
    const h = harness({ snapshot: legacy, row: 'gated' });
    const a = h.join('a');
    h.rowGates[0].reject(new Error('lost'));
    await flush();
    expect(h.relay.room('r')?.stalled).toBe(true);
    expect(h.failed).toEqual([h.rows[0].row]);
    expect(welcomes(a.got)).toEqual([]);
    h.join('b');
    await flush();
    expect(h.rows).toHaveLength(1);
  });

  it("a 'generation' drop goes out at once while the restore row is pending, echoing the sender's stale instance", () => {
    const h = harness({ snapshot: legacy, row: 'gated' });
    const a = h.join('a');
    const stale = a.write(4, 'x', { instance: 'old' });
    a.send(stale);
    expect(a.got).toEqual([
      {
        t: 'drop',
        room: 'r',
        origin: 'a',
        version: 4,
        instance: 'old',
        reason: 'generation',
        seq: 5,
      },
    ]);
  });

  it('a hello with the old sequence and instance is answered with a snapshot', () => {
    const h = harness({ snapshot: legacy });
    const a = h.join('a', { seq: 4, instance: 'old' });
    expect(welcomes(a.got)[0]).toMatchObject({ mode: 'snapshot', seq: 5 });
  });

  it("a host's cut before any hello comes behind the restore row, in the new lineage", () => {
    const h = harness({ snapshot: legacy });
    expect(h.relay.cut('r', { reason: 'rollback', seed: rootSeed })).toBe(true);
    const [restore, cut] = cutRows(h.rows);
    expect(restore).toMatchObject({ seq: 5, record: { reason: 'restore' } });
    expect(cut).toMatchObject({
      seq: 6,
      record: {
        reason: 'rollback',
        index: 1,
        replayBase: 1,
        lineage: restore.record.lineage,
      },
    });
    expect(h.rows[0].state.generation.reason).toBe('restore');
    expect(h.rows).toHaveLength(2);
  });

  it('forgets admissions, receipts and refusals: resends are judged again in the new lineage', () => {
    const h = harness({ snapshot: legacy });
    const a = h.join('a');
    const b = h.join('b');
    a.send(a.write(3, 'again'));
    // b#1 was refused 'citation' in the old lineage; its cite is covered by the registers now
    b.send(
      b.env(1, [
        {
          kind: 'set',
          path: [],
          next: 1,
          cites: [{ origin: 'z', hlc: { p: 1, l: 0 } }],
          epoch: 0,
        },
      ]),
    );
    expect(drops(a.got)).toEqual([]);
    expect(drops(b.got)).toEqual([]);
    expect(h.commits.map((c) => [c.env.origin, c.env.seq])).toEqual([
      ['a', 6],
      ['b', 7],
    ]);
    expect(h.commits[1].state.generation.receipts).toEqual({
      a: [[3, 3]],
      b: [[1, 1]],
    });
    // what entered bounds `z`, the root's writer, so the room's maxima start with it
    expect(Object.keys(h.commits[1].state.everMax).sort()).toEqual([
      'a',
      'b',
      'z',
    ]);
    expect(h.commits[1].state.everMax['a']).toEqual({ p: 30, l: 97 });
  });

  it("keeps the stored emptiness of a room with no document: empty restores empty and admits a seed; absent restores not empty and answers 'seeded'", () => {
    const empty = harness({
      snapshot: { ...legacy, registers: [], empty: true },
    });
    const a = empty.join('a');
    expect(welcomes(a.got)[0]).toMatchObject({ empty: true });
    a.send(a.seed(1));
    expect(empty.commits.map((c) => c.env.seq)).toEqual([6]);
    const full = harness({ snapshot: legacy });
    const b = full.join('b');
    expect(welcomes(b.got)[0]).toMatchObject({ empty: false });
    b.send(b.seed(1));
    expect(drops(b.got).map((d) => [d.reason, d.seq])).toEqual([['seeded', 6]]);
  });

  const valid = genesis({
    instance: 'kept',
    lineage: 'Lk',
    index: 4,
    replayBase: 2,
    seq: 3,
  });
  const shapes: [string, Record<string, unknown>][] = [
    ['lineage missing', { lineage: undefined }],
    ['replay base missing', { replayBase: undefined }],
    ['instance missing', { instance: undefined }],
    ['index missing', { index: undefined }],
    ['an empty lineage', { lineage: '' }],
    ['a numeric lineage', { lineage: 7 }],
    ['an empty instance', { instance: '' }],
    ['a negative index', { index: -1 }],
    ['a fractional index', { index: 1.5 }],
    ['an unsafe index', { index: 2 ** 53 }],
    ['a replay base above the index', { replayBase: 5 }],
    ['a negative replay base', { replayBase: -1 }],
    ['a fractional replay base', { replayBase: 0.5 }],
    ['a string index', { index: '4' }],
  ];

  it.each(shapes)('%s restores as a new lineage', (_, over) => {
    const generation = { ...valid, ...over } as GenerationState;
    const h = harness({
      snapshot: { seq: 3, registers: rootSeed, generation, empty: false },
    });
    const a = h.join('a', { seq: 3, instance: 'kept' });
    const [cut] = cutRows(h.rows);
    expect(cut).toMatchObject({
      seq: 4,
      record: { reason: 'restore', index: 0, replayBase: 0 },
    });
    expect(cut.record.lineage).not.toBe('Lk');
    expect(cut.record.instance).not.toBe('kept');
    expect(welcomes(a.got)[0]).toMatchObject({
      mode: 'snapshot',
      seq: 4,
      instance: cut.record.instance,
      lineage: cut.record.lineage,
    });
  });

  it('a record with all four fields sound restores exactly, writes nothing and advances nothing', () => {
    const h = harness({
      snapshot: {
        seq: 3,
        registers: rootSeed,
        generation: valid,
        empty: false,
      },
    });
    const a = h.join('a', { seq: 3, instance: 'kept' });
    expect(welcomes(a.got)[0]).toMatchObject({
      mode: 'up-to-date',
      seq: 3,
      instance: 'kept',
      lineage: 'Lk',
      index: 4,
      replayBase: 2,
      empty: false,
    });
    expect(h.rows).toEqual([]);
    const edge = harness({
      snapshot: {
        seq: 3,
        generation: genesis({ index: 2, replayBase: 2 }),
      },
    });
    edge.join('b');
    expect(edge.rows).toEqual([]);
  });
});

const documentSeed: readonly RegisterCheckpoint[] = [
  ...rootSeed,
  {
    path: ['k', 'x'],
    siblings: [
      {
        kind: 'set',
        value: 7,
        writer: 'a',
        origin: 'a',
        hlc: { p: 20, l: 0 },
        epoch: 2,
      },
    ],
    water: { b: { p: 3, l: 0 } },
    epoch: 2,
  },
];

/** `documentSeed` restored without its record: `b`'s watermark is its only trace, so it is collected. */
const restoredSeed: readonly RegisterCheckpoint[] = [
  documentSeed[0],
  { ...documentSeed[1], water: {} },
];

/**
 * The registers a host rebuilds from what it was handed, in sequence order, starting from the
 * checkpoint it loaded: an envelope is ingested, a cut row's seed is loaded into a fresh store.
 */
const hostFold = (
  start: readonly RegisterCheckpoint[],
  h: {
    readonly commits: readonly { env: SeqEnvelope }[];
    readonly rows: readonly { row: RelayRow }[];
  },
): RegisterCheckpoint[] => {
  const handed: (SeqEnvelope | RelayRow)[] = [
    ...h.commits.map((c) => c.env),
    ...h.rows.map((r) => r.row),
  ].sort((x, y) => x.seq - y.seq);
  let store = createRegisterStore();
  store.load(start);
  for (const item of handed) {
    if (!('kind' in item)) store.ingest(item);
    else if (item.kind === 'cut') {
      store = createRegisterStore();
      store.load(item.record.seed);
    }
  }
  return store.checkpoint();
};

describe('relay: a legacy restore hands the host its document', () => {
  const legacy: RoomSnapshot = { seq: 4, registers: documentSeed };

  it("a host that loads a cut row's seed over its registers keeps the checkpoint's registers at the restore row", () => {
    const h = harness({ snapshot: legacy });
    const a = h.join('a');
    const [restore] = cutRows(h.rows);
    expect(restore.record.reason).toBe('restore');
    expect(restore.record.seed).toEqual(restoredSeed);
    expect(hostFold(documentSeed, h)).toEqual(restoredSeed);
    // stamped above what entered from `a` (p20): the restored room starts from there
    a.send(a.write(1, 'y', { hlc: { p: 30, l: 0 } }));
    expect(h.commits.map((c) => c.env.seq)).toEqual([6]);
    expect(hostFold(documentSeed, h)).toEqual(h.commits[0].cp.registers);
  });

  it('a fresh relay hydrated from the state handed beside the restore row serves the same document in the same lineage', () => {
    const h = harness({ snapshot: legacy });
    h.join('a');
    const [{ row, cp }] = h.rows;
    const restore = row as CutRow;
    const fresh = harness({ snapshot: cp });
    const b = fresh.join('b');
    expect(welcomes(b.got)[0]).toMatchObject({
      mode: 'snapshot',
      seq: 5,
      instance: restore.record.instance,
      lineage: restore.record.lineage,
      reason: 'restore',
      registers: restoredSeed,
    });
    expect(fresh.rows).toEqual([]);
  });
});

describe('relay: a stored empty beside a document is not believed', () => {
  // with its record nothing bounds `b`'s watermark; without it, what entered does
  const cases: [
    string,
    Partial<RoomSnapshot>,
    readonly RegisterCheckpoint[],
  ][] = [
    ['with sound generation fields', { generation: genesis() }, documentSeed],
    ['without generation fields', {}, restoredSeed],
  ];

  it.each(cases)(
    "%s: restores not empty; a seed hears 'seeded' and leaves the document; a compaction cut still reports not empty",
    (_, over, served) => {
      const h = harness({
        snapshot: { seq: 2, registers: documentSeed, empty: true, ...over },
      });
      const a = h.join('a');
      expect(welcomes(a.got)[0]).toMatchObject({
        mode: 'snapshot',
        empty: false,
        registers: served,
      });
      // stamped above what entered from `a` (p20), so only the seed rule can refuse it
      a.send(a.seed(1, { hlc: { p: 30, l: 0 } }));
      expect(drops(a.got).map((d) => d.reason)).toEqual(['seeded']);
      expect(h.commits).toEqual([]);
      expect(welcomes(h.join('b').got)[0]).toMatchObject({
        empty: false,
        registers: served,
      });
      expect(h.relay.cut('r', { reason: 'compaction' })).toBe(true);
      expect(h.rows.at(-1)?.row).toMatchObject({
        kind: 'cut',
        record: { reason: 'compaction' },
      });
      expect(h.rows.map((r) => r.state.empty)).toEqual(h.rows.map(() => false));
      expect(welcomes(a.got).at(-1)).toMatchObject({
        reason: 'compaction',
        empty: false,
      });
    },
  );

  it.each(cases)(
    "%s: a stored empty beside a single leaf set and no root restores not empty; a seed hears 'seeded'",
    (_, over) => {
      const leafOnly: readonly RegisterCheckpoint[] = [
        {
          path: ['k'],
          siblings: [
            {
              kind: 'set',
              value: 1,
              writer: 'z',
              origin: 'z',
              hlc: { p: 1, l: 0 },
              epoch: 0,
            },
          ],
          water: {},
        },
      ];
      const h = harness({
        snapshot: { seq: 2, registers: leafOnly, empty: true, ...over },
      });
      const a = h.join('a');
      expect(welcomes(a.got)[0]).toMatchObject({ empty: false });
      a.send(a.seed(1));
      expect(drops(a.got).map((d) => d.reason)).toEqual(['seeded']);
      expect(h.commits).toEqual([]);
    },
  );

  it('a stored empty beside registers with no live set (a lone delete, a set under its own watermark) restores empty', () => {
    const h = harness({
      snapshot: {
        seq: 2,
        generation: genesis(),
        empty: true,
        registers: [
          {
            path: ['k'],
            siblings: [
              {
                kind: 'delete',
                writer: 'a',
                origin: 'a',
                hlc: { p: 2, l: 0 },
                epoch: 0,
              },
            ],
            water: {},
          },
          {
            path: ['m'],
            siblings: [
              {
                kind: 'set',
                value: 1,
                writer: 'b',
                origin: 'b',
                hlc: { p: 3, l: 0 },
                epoch: 0,
              },
            ],
            water: { b: { p: 3, l: 0 } },
          },
        ],
      },
    });
    const a = h.join('a');
    expect(welcomes(a.got)[0]).toMatchObject({ empty: true });
    a.send(a.seed(1));
    expect(h.commits.map((c) => c.env.seq)).toEqual([3]);
  });
});

describe('relay: receipts that are not one list of ranges per origin make the record legacy', () => {
  const sound = genesis({
    instance: 'kept',
    lineage: 'Lk',
    index: 1,
    replayBase: 1,
    seq: 2,
  });
  const shapes: [string, unknown][] = [
    ['the per-instance shape of an older protocol', { a: { kept: [[1, 3]] } }],
    ['absent', undefined],
    ['null', null],
    ['a string', 'x'],
    ['a list', [[1, 3]]],
    ['a bare range', { a: [1, 3] }],
    ['a range of one number', { a: [[1]] }],
    ['a range from 0', { a: [[0, 2]] }],
    ['a reversed range', { a: [[3, 1]] }],
    ['a fractional bound', { a: [[1, 1.5]] }],
    ['a string bound', { a: [['1', 2]] }],
  ];

  it.each(shapes)(
    'receipts %s: hydrate does not throw and restores a new lineage with its restore row',
    (_, receipts) => {
      const h = harness({
        snapshot: {
          seq: 3,
          registers: rootSeed,
          ranges: { a: [[1, 3]] },
          generation: { ...sound, receipts } as GenerationState,
        },
      });
      const a = h.join('a', { seq: 3, instance: 'kept' });
      const [restore] = cutRows(h.rows);
      expect(restore).toMatchObject({
        seq: 4,
        record: { reason: 'restore', index: 0, replayBase: 0, receipts: {} },
      });
      expect(restore.record.lineage).not.toBe('Lk');
      expect(welcomes(a.got)[0]).toMatchObject({
        mode: 'snapshot',
        seq: 4,
        instance: restore.record.instance,
        receipts: {},
        ranges: {},
      });
    },
  );

  it('receipts that are one list of ranges per origin restore exactly', () => {
    const receipts = { a: [[1, 3]], b: [] } as GenerationState['receipts'];
    const h = harness({
      snapshot: {
        seq: 3,
        registers: rootSeed,
        generation: { ...sound, receipts },
      },
    });
    expect(
      welcomes(h.join('a', { seq: 3, instance: 'kept' }).got)[0],
    ).toMatchObject({
      mode: 'up-to-date',
      instance: 'kept',
    });
    expect(welcomes(h.join('b').got)[0]).toMatchObject({
      mode: 'snapshot',
      instance: 'kept',
      lineage: 'Lk',
      receipts: { b: [] },
    });
    expect(welcomes(h.join('a').got)[0]).toMatchObject({
      mode: 'snapshot',
      receipts: { a: [[1, 3]] },
    });
    expect(h.rows).toEqual([]);
  });
});

describe('relay: a record with any malformed restored part is legacy', () => {
  const stamp = { p: 1, l: 0 };
  const full = genesis({
    instance: 'kept',
    lineage: 'Lk',
    index: 2,
    replayBase: 1,
    seq: 2,
    reason: 'compaction',
    policy: 'replay',
    extent: { '': { z: stamp } },
    preCutMax: { z: stamp },
    firstStamps: { a: stamp },
    receipts: { a: [[1, 3]] },
    floor: 1,
    passing: { a: 2 },
  });
  const parts: [string, Partial<Record<keyof GenerationState, unknown>>][] = [
    ['seq missing', { seq: undefined }],
    ['a negative seq', { seq: -1 }],
    ['a fractional seq', { seq: 1.5 }],
    ['a string seq', { seq: '2' }],
    ['reason missing', { reason: undefined }],
    ['an unknown reason', { reason: 'restart' }],
    ['policy missing', { policy: undefined }],
    ['an unknown policy', { policy: 'keep' }],
    ['firstStamps missing', { firstStamps: undefined }],
    ['firstStamps null', { firstStamps: null }],
    ['firstStamps a list', { firstStamps: [stamp] }],
    ['a first stamp that is a number', { firstStamps: { a: 5 } }],
    ['a first stamp without l', { firstStamps: { a: { p: 1 } } }],
    ['a first stamp with a string p', { firstStamps: { a: { p: '1', l: 0 } } }],
    ['preCutMax missing', { preCutMax: undefined }],
    ['a preCutMax stamp that is null', { preCutMax: { z: null } }],
    [
      'a preCutMax stamp that is not finite',
      { preCutMax: { z: { p: NaN, l: 0 } } },
    ],
    ['extent missing', { extent: undefined }],
    ['extent a string', { extent: 'x' }],
    ['an extent entry that is a number', { extent: { '': 3 } }],
    ['an extent stamp that is a number', { extent: { '': { z: 5 } } }],
    [
      'an extent stamp that is not finite',
      { extent: { '': { z: { p: 1, l: Infinity } } } },
    ],
    ['a floor that is no count', { floor: -1 }],
    ['a floor that is a string', { floor: '1' }],
    ['a floor that is null', { floor: null }],
    ["a floor at the generation's index", { floor: 2 }],
    ['passing null', { passing: null }],
    ['passing a list', { passing: [1] }],
    ['a passing age that is no count', { passing: { a: 0.5 } }],
    ["a passing age above the generation's index", { passing: { a: 3 } }],
    ['a passing origin with no receipts', { passing: { z: 1 } }],
  ];

  it.each(parts)(
    '%s: hydrate does not throw and restores a new lineage with its restore row',
    (_, over) => {
      const h = harness({
        snapshot: {
          seq: 3,
          registers: rootSeed,
          ranges: { a: [[1, 3]] },
          generation: { ...full, ...over } as GenerationState,
        },
      });
      const a = h.join('a', { seq: 3, instance: 'kept' });
      const [restore] = cutRows(h.rows);
      expect(restore).toMatchObject({
        seq: 4,
        record: {
          reason: 'restore',
          policy: 'discard',
          index: 0,
          replayBase: 0,
          extent: {},
          preCutMax: {},
          firstStamps: {},
          receipts: {},
          floor: 0,
          passing: {},
        },
      });
      expect(restore.record.lineage).not.toBe('Lk');
      expect(welcomes(a.got)[0]).toMatchObject({
        mode: 'snapshot',
        seq: 4,
        instance: restore.record.instance,
      });
    },
  );

  it('a record with every part well formed restores exactly and writes nothing', () => {
    const h = harness({
      snapshot: { seq: 3, registers: rootSeed, generation: full },
    });
    expect(
      welcomes(h.join('a', { seq: 3, instance: 'kept' }).got)[0],
    ).toMatchObject({ mode: 'up-to-date', instance: 'kept' });
    expect(welcomes(h.join('a').got)[0]).toMatchObject({
      mode: 'snapshot',
      seq: 3,
      instance: 'kept',
      lineage: 'Lk',
      index: 2,
      replayBase: 1,
      reason: 'compaction',
      policy: 'replay',
      extent: full.extent,
      preCutMax: full.preCutMax,
      firstStamps: full.firstStamps,
      receipts: full.receipts,
      floor: 1,
    });
    expect(h.rows).toEqual([]);
  });

  it('a record from before the floor and the passing origins restores with neither', () => {
    const { floor: _f, passing: _p, ...older } = full;
    const h = harness({
      snapshot: {
        seq: 3,
        registers: rootSeed,
        generation: older as GenerationState,
      },
    });
    expect(welcomes(h.join('a').got)[0]).toMatchObject({
      mode: 'snapshot',
      lineage: 'Lk',
      floor: 0,
    });
    h.relay.cut('r', { reason: 'rollback', seed: rootSeed });
    const [cut] = cutRows(h.rows);
    expect(cut.record).toMatchObject({ lineage: 'Lk', floor: 0, passing: {} });
  });
});

describe('relay: handshake conventions', () => {
  it("'displaced' does not fire onReject: the displaced connection sent no hello", () => {
    const h = harness();
    const first = h.join('a');
    h.join('a');
    expect(first.got.at(-1)).toEqual({
      t: 'reject',
      room: 'r',
      reason: 'displaced',
    });
    expect(h.rejected).toEqual([]);
  });

  it("the hello's 'schema' reject fires onReject when it is judged, and its frame goes out at release", async () => {
    const h = harness({ commit: 'gated' });
    const a = h.join('a');
    a.send(a.seed(1, { schemaVersion: 2 }));
    const old = h.join('old', { schemaVersion: 1 });
    expect(h.rejected).toEqual([['schema', 2]]);
    expect(old.got).toEqual([]);
    h.gates[0].resolve();
    await flush();
    expect(old.got).toEqual([
      { t: 'reject', room: 'r', reason: 'schema', expected: 2 },
    ]);
  });

  it('a hello with a valid request id and a malformed instance still uses that id', () => {
    const h = harness();
    const a = h.open('a');
    a.hello({ rid: 5, instance: '' });
    a.hello({ rid: 5 });
    expect(a.got.map((m) => (m.t === 'reject' ? m.reason : m.t))).toEqual([
      'malformed',
      'malformed',
    ]);
    a.hello({ rid: 6 });
    expect(welcomes(a.got)).toHaveLength(1);
  });
});
