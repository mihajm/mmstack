import { describe, expect, it } from 'vitest';
import { createRelay, type RelaySocket } from './relay';
import {
  MESH_PROTO_VERSION,
  type HelloMsg,
  type OpEnvelope,
  type RegisterCheckpoint,
  type ServerMsg,
} from './wire';

// The relay's side of the handshake, asserted on what each socket received: the answer to a hello
// takes its place in the release queue, with its content, before any join callback runs; the
// answer's kind follows the generation the hello names; a later hello of one origin on another
// connection displaces the earlier one and tells it so; an outdated schema is answered behind
// what the room has not made durable yet.

type Gate = { resolve(): void; reject(cause: unknown): void };

const flush = async (turns = 50): Promise<void> => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

const rootSeed: readonly RegisterCheckpoint[] = [
  {
    path: [],
    siblings: [
      {
        kind: 'set',
        value: { seeded: true },
        writer: 'z',
        origin: 'z',
        hlc: { p: 1, l: 0 },
        epoch: 0,
      },
    ],
    water: {},
  },
];

const envelope = (
  instance: string,
  origin: string,
  version: number,
  over?: Partial<OpEnvelope>,
): OpEnvelope => ({
  proto: MESH_PROTO_VERSION,
  instance,
  origin,
  writer: origin,
  version,
  hlc: { p: version, l: 0 },
  policyVersion: 0,
  ops: [
    version === 1
      ? { kind: 'set', path: [], next: { k: {} }, cites: [], epoch: 0 }
      : {
          kind: 'set',
          path: ['k', `${origin}${version}`],
          next: version,
          cites: [],
          epoch: 0,
        },
  ],
  ...over,
});

type Welcome = Extract<ServerMsg, { t: 'welcome' }>;
const welcomes = (got: readonly ServerMsg[]): Welcome[] =>
  got.filter((m): m is Welcome => m.t === 'welcome');
const ridOf = (m: ServerMsg): unknown => (m as Record<string, unknown>)['rid'];
const pathsOf = (w: Welcome | undefined): string[] =>
  w?.mode === 'snapshot'
    ? (w.registers ?? []).map((r) => JSON.stringify(r.path))
    : [];

function harness(o: { commit?: 'gated'; row?: 'gated' } = {}) {
  const gates: Gate[] = [];
  const rowGates: Gate[] = [];
  const hooks: {
    join?: () => void;
    row?: () => void;
    reject?: () => void;
  } = {};
  const rejected: string[] = [];
  const expected: (number | undefined)[] = [];
  const gate = (into: Gate[]) =>
    new Promise<void>((resolve, reject) => into.push({ resolve, reject }));
  const relay = createRelay({
    policy: { verifyCitations: true },
    onCommit: () => (o.commit === 'gated' ? gate(gates) : undefined),
    onRow: () => {
      hooks.row?.();
      return o.row === 'gated' ? gate(rowGates) : undefined;
    },
    onJoin: () => hooks.join?.(),
    onReject: (_room, _ctx, reason, at) => {
      rejected.push(reason);
      expected.push(at);
      hooks.reject?.();
    },
  });
  const open = (
    origin: string,
    s: { close?: false; react?: (m: ServerMsg) => void } = {},
  ) => {
    const got: ServerMsg[] = [];
    const log: string[] = [];
    let auto = 0;
    const socket: RelaySocket = {
      send: (m) => {
        got.push(m);
        log.push(m.t === 'reject' ? `reject ${m.reason}` : m.t);
        s.react?.(m);
      },
      ...(s.close === false ? {} : { close: () => void log.push('close') }),
    };
    const conn = relay.connect(socket, { writer: origin });
    const hello = (h: Partial<Record<keyof HelloMsg, unknown>> = {}): void =>
      conn.receive({
        t: 'hello',
        room: 'r',
        origin,
        proto: MESH_PROTO_VERSION,
        policyVersion: 0,
        rid: ++auto,
        ...h,
      } as HelloMsg);
    const inst = (): string => welcomes(got).at(-1)?.instance ?? 'unwelcomed';
    let version = 0;
    const write = (over?: Partial<OpEnvelope>): void =>
      conn.receive({
        t: 'env',
        room: 'r',
        env: envelope(inst(), origin, ++version, over),
      });
    return { got, log, conn, hello, inst, write, origin };
  };
  const releaseAll = async (): Promise<void> => {
    for (let i = 0; i < 50 && (gates.length || rowGates.length); i++) {
      (gates.shift() ?? rowGates.shift())?.resolve();
      await flush();
    }
  };
  return {
    relay,
    gates,
    rowGates,
    hooks,
    rejected,
    expected,
    open,
    releaseAll,
  };
}

describe('relay: the answer to a hello is reserved before the join callbacks run', () => {
  it('onJoin cuts the room: the answer arrives first and holds none of the cut', () => {
    const h = harness();
    const w = h.open('w');
    w.hello();
    w.write();
    w.write();
    const before = { ...h.relay.room('r') };
    h.hooks.join = () => {
      h.hooks.join = undefined;
      expect(h.relay.cut('r', { reason: 'rollback', seed: rootSeed })).toBe(
        true,
      );
    };
    const a = h.open('a');
    a.hello({ rid: 7 });
    const after = h.relay.room('r');
    const ws = welcomes(a.got);
    expect(
      ws.map((m) => ({
        rid: ridOf(m),
        instance: m.instance,
        seq: m.seq,
        mode: m.mode,
        seed: m.mode === 'snapshot' && m.seed !== undefined,
      })),
    ).toEqual([
      {
        rid: 7,
        instance: before.instance,
        seq: 2,
        mode: 'snapshot',
        seed: false,
      },
      {
        rid: undefined,
        instance: after?.instance,
        seq: 3,
        mode: 'snapshot',
        seed: true,
      },
    ]);
    expect(after?.instance).not.toBe(before.instance);
    expect(Object.hasOwn(ws[1], 'rid')).toBe(false);
    expect(pathsOf(ws[0])).toEqual(['[]', '["k","w2"]']);
    expect(ws[0].mode === 'snapshot' && ws[0].index).toBe(0);
  });

  it('onJoin cuts while the cut row waits for durability: the answer is not held behind it', async () => {
    const h = harness({ row: 'gated' });
    const w = h.open('w');
    w.hello();
    w.write();
    h.hooks.join = () => {
      h.hooks.join = undefined;
      h.relay.cut('r', { reason: 'rollback', seed: rootSeed });
    };
    const a = h.open('a');
    a.hello({ rid: 3 });
    expect(welcomes(a.got).map(ridOf)).toEqual([3]);
    await h.releaseAll();
    expect(welcomes(a.got).map(ridOf)).toEqual([3, undefined]);
  });

  it('a member that cuts the room when it hears the join: the joiner still gets its answer first', () => {
    const h = harness();
    let armed = false;
    const w = h.open('w', {
      react: (m) => {
        if (armed && m.t === 'member' && m.origin === 'a' && !m.gone) {
          armed = false;
          h.relay.cut('r', { reason: 'rollback', seed: rootSeed });
        }
      },
    });
    w.hello();
    w.write();
    const before = h.relay.room('r')?.instance;
    armed = true;
    const a = h.open('a');
    a.hello({ rid: 4 });
    const ws = welcomes(a.got);
    expect(ws.map((m) => [ridOf(m), m.instance === before, m.seq])).toEqual([
      [4, true, 1],
      [undefined, false, 2],
    ]);
  });

  it('onJoin makes another member write: the answer does not hold the write, and the joiner hears its echo after the answer', () => {
    const h = harness();
    const w = h.open('w');
    w.hello();
    w.write();
    h.hooks.join = () => {
      h.hooks.join = undefined;
      w.write();
    };
    const a = h.open('a');
    a.hello({ rid: 2 });
    expect(
      a.got.map((m) =>
        m.t === 'welcome'
          ? `welcome ${m.seq}`
          : m.t === 'env'
            ? `env ${m.env.seq}`
            : m.t,
      ),
    ).toEqual(['welcome 1', 'env 2']);
    expect(pathsOf(welcomes(a.got)[0])).toEqual(['[]']);
  });

  it('an envelope admitted between the reservation and the release is not in the welcome and is echoed after it', async () => {
    const h = harness({ commit: 'gated' });
    const w = h.open('w');
    w.hello();
    w.write();
    const a = h.open('a');
    a.hello({ rid: 11 });
    w.write();
    await flush();
    expect(a.got).toEqual([]);
    await h.releaseAll();
    expect(
      a.got.map((m) =>
        m.t === 'welcome'
          ? `welcome ${m.seq} rid ${String(ridOf(m))}`
          : m.t === 'env'
            ? `env ${m.env.seq}`
            : m.t,
      ),
    ).toEqual(['welcome 1 rid 11', 'env 2']);
    expect(pathsOf(welcomes(a.got)[0])).toEqual(['[]']);
  });

  it('a welcome held behind an undurable row keeps its rid, its seq and its rows until release', async () => {
    const h = harness({ commit: 'gated' });
    const w = h.open('w');
    w.hello();
    w.write();
    w.write();
    const a = h.open('a');
    a.hello({ rid: 40 });
    w.write();
    h.gates[0].resolve();
    await flush();
    expect(a.got).toEqual([]);
    await h.releaseAll();
    const [answer] = welcomes(a.got);
    expect({
      rid: ridOf(answer),
      seq: answer?.seq,
      wm: answer?.mode === 'snapshot' && answer.wm,
      paths: pathsOf(answer),
    }).toEqual({ rid: 40, seq: 2, wm: { w: 2 }, paths: ['[]', '["k","w2"]'] });
  });

  it('an onJoin that throws leaves no place open: a later hello is still answered', () => {
    const h = harness();
    h.hooks.join = () => {
      h.hooks.join = undefined;
      throw new Error('audit adapter down');
    };
    const a = h.open('a');
    expect(() => a.hello()).toThrow('audit adapter down');
    const b = h.open('b');
    b.hello({ rid: 5 });
    expect(welcomes(b.got).map(ridOf)).toEqual([5]);
  });

  it('a roster change between reservation and release is read at release', async () => {
    const h = harness({ commit: 'gated' });
    const w = h.open('w');
    w.hello();
    w.write();
    const a = h.open('a');
    a.hello();
    const b = h.open('b');
    b.hello();
    await h.releaseAll();
    expect(welcomes(a.got)[0]?.members).toEqual(['w', 'b']);
  });
});

describe('relay: the answer kind follows the generation the hello names', () => {
  const seededRoom = () => {
    const h = harness();
    const w = h.open('w');
    w.hello();
    w.write();
    w.write();
    w.write();
    return { h, inst: w.inst() };
  };
  let joiners = 0;
  const modeFor = (
    h: ReturnType<typeof harness>,
    hello: Partial<Record<keyof HelloMsg, unknown>>,
  ) => {
    const a = h.open(`a${++joiners}`);
    a.hello(hello);
    const [w] = welcomes(a.got);
    return w?.mode === 'delta'
      ? `delta ${w.envs.map((e) => e.seq).join(',')}`
      : w?.mode;
  };

  it('the same seq: up-to-date with the room instance, a snapshot with another or with none', () => {
    const { h, inst } = seededRoom();
    expect(modeFor(h, { seq: 3, instance: inst })).toBe('up-to-date');
    expect(modeFor(h, { seq: 3, instance: 'other' })).toBe('snapshot');
    expect(modeFor(h, { seq: 3 })).toBe('snapshot');
  });

  it('a seq inside the journal: a delta with the room instance, a snapshot with another or with none', () => {
    const { h, inst } = seededRoom();
    expect(modeFor(h, { seq: 1, instance: inst })).toBe('delta 2,3');
    expect(modeFor(h, { seq: 1, instance: 'other' })).toBe('snapshot');
    expect(modeFor(h, { seq: 1 })).toBe('snapshot');
  });

  it('the room instance without a seq is a snapshot', () => {
    const { h, inst } = seededRoom();
    expect(modeFor(h, { instance: inst })).toBe('snapshot');
  });

  it("a seq above the room's with the room instance is a snapshot", () => {
    const { h, inst } = seededRoom();
    expect(modeFor(h, { seq: 4, instance: inst })).toBe('snapshot');
    expect(modeFor(h, { seq: 9, instance: inst })).toBe('snapshot');
  });

  it('a fresh room: its own instance at seq 0 is up-to-date; a seq-less hello is a snapshot', () => {
    const h = harness();
    const first = h.open('f');
    first.hello();
    expect(welcomes(first.got)[0]?.mode).toBe('snapshot');
    expect(modeFor(h, { seq: 0, instance: first.inst() })).toBe('up-to-date');
  });

  it('the instance of a generation that was cut away is answered with a snapshot, even at the room seq', () => {
    const { h, inst } = seededRoom();
    expect(h.relay.cut('r', { reason: 'rollback', seed: rootSeed })).toBe(true);
    const now = h.relay.room('r');
    expect(now?.instance).not.toBe(inst);
    expect(modeFor(h, { seq: now?.seq, instance: inst })).toBe('snapshot');
    expect(modeFor(h, { seq: 3, instance: inst })).toBe('snapshot');
    expect(modeFor(h, { seq: now?.seq, instance: now?.instance })).toBe(
      'up-to-date',
    );
  });

  for (const [label, instance] of [
    ['an empty string', ''],
    ['a number', 5],
    ['null', null],
    ['an object', { id: 'g' }],
    ['a boolean', true],
  ] as const) {
    it(`an instance that is ${label}: 'malformed', no welcome, no join heard, the fresh room evicted`, () => {
      const h = harness();
      const a = h.open('a');
      a.hello({ instance });
      expect(a.got).toEqual([{ t: 'reject', room: 'r', reason: 'malformed' }]);
      expect(h.relay.room('r')).toBeUndefined();

      const s = seededRoom();
      const watcher = s.h.open('b');
      watcher.hello();
      const heard = watcher.got.length;
      const c = s.h.open('c');
      c.hello({ seq: 3, instance });
      expect(c.got.map((m) => m.t)).toEqual(['reject']);
      expect(watcher.got.slice(heard)).toEqual([]);
    });
  }
});

describe('relay: a later hello of the same origin on another connection displaces the earlier one', () => {
  it("the earlier connection hears 'displaced', then is closed; the later one is answered", () => {
    const h = harness();
    const old = h.open('o');
    old.hello();
    const fresh = h.open('o');
    fresh.hello();
    expect(old.log).toEqual(['welcome', 'reject displaced', 'close']);
    expect(old.got.at(-1)).toEqual({
      t: 'reject',
      room: 'r',
      reason: 'displaced',
    });
    expect(fresh.log).toEqual(['welcome']);
    expect(h.relay.room('r')?.members).toBe(1);
  });

  it("a socket without close still hears 'displaced'", () => {
    const h = harness();
    const old = h.open('o', { close: false });
    old.hello();
    const fresh = h.open('o');
    expect(() => fresh.hello()).not.toThrow();
    expect(old.log).toEqual(['welcome', 'reject displaced']);
    expect(welcomes(fresh.got)).toHaveLength(1);
  });

  it('a socket whose send throws on the displacement does not stop the later hello', () => {
    const h = harness();
    const got: ServerMsg[] = [];
    const conn = h.relay.connect(
      {
        send: (m) => {
          if (m.t === 'reject') throw new Error('gone');
          got.push(m);
        },
      },
      { writer: 'o' },
    );
    conn.receive({
      t: 'hello',
      room: 'r',
      origin: 'o',
      proto: MESH_PROTO_VERSION,
      policyVersion: 0,
      rid: 1,
    });
    const fresh = h.open('o');
    fresh.hello();
    expect(welcomes(fresh.got)).toHaveLength(1);
  });

  it('nothing the displaced connection sends afterwards is admitted, answered or echoed', () => {
    const h = harness({});
    const old = h.open('o');
    old.hello();
    old.write();
    const peer = h.open('p');
    peer.hello();
    const fresh = h.open('o');
    fresh.hello();
    const seq = h.relay.room('r')?.seq;
    const marks = [old.got.length, fresh.got.length, peer.got.length];
    old.write();
    old.write({ version: 1 });
    old.write({ instance: 'elsewhere' });
    old.conn.receive({ t: 'presence', room: 'r', data: 'here' });
    old.conn.receive({ t: 'direct', room: 'r', to: 'p', v: 1, data: 'hi' });
    old.conn.receive({ t: 'signal', room: 'r', to: 'p', data: 'sdp' });
    expect(h.relay.room('r')?.seq).toBe(seq);
    expect([
      old.got.slice(marks[0]),
      fresh.got.slice(marks[1]),
      peer.got.slice(marks[2]),
    ]).toEqual([[], [], []]);
  });

  it('an answer the displaced connection was still waiting for is never sent to it', async () => {
    const h = harness({ commit: 'gated' });
    const w = h.open('w');
    w.hello();
    w.write();
    const old = h.open('o');
    old.hello();
    const fresh = h.open('o');
    fresh.hello();
    expect(old.log).toEqual(['reject displaced', 'close']);
    await h.releaseAll();
    expect(old.log).toEqual(['reject displaced', 'close']);
    expect(welcomes(fresh.got)).toHaveLength(1);
  });

  it('an echo the displaced connection would have heard is not sent to it', async () => {
    const h = harness({ commit: 'gated' });
    const old = h.open('o');
    old.hello();
    old.write();
    const fresh = h.open('o');
    fresh.hello();
    await h.releaseAll();
    expect(old.log).toEqual(['welcome', 'reject displaced', 'close']);
  });

  it('a hello buffered on the displaced connection retakes the seat and displaces the later connection in turn', () => {
    const h = harness();
    const old = h.open('o');
    old.hello();
    const fresh = h.open('o');
    fresh.hello();
    old.hello();
    expect(old.log).toEqual([
      'welcome',
      'reject displaced',
      'close',
      'welcome',
    ]);
    expect(ridOf(welcomes(old.got)[1])).toBe(2);
    expect(fresh.log).toEqual(['welcome', 'reject displaced', 'close']);
    const seq = h.relay.room('r')?.seq ?? -1;
    old.write();
    expect(h.relay.room('r')?.seq).toBe(seq + 1);
    fresh.write();
    expect(h.relay.room('r')?.seq).toBe(seq + 1);
  });

  it('the displaced presence is withdrawn and the other members hear no departure of the origin', () => {
    const h = harness();
    const peer = h.open('p');
    peer.hello();
    const old = h.open('o');
    old.hello();
    old.conn.receive({ t: 'presence', room: 'r', data: 'here' });
    const mark = peer.got.length;
    h.open('o').hello();
    expect(
      peer.got
        .slice(mark)
        .map((m) =>
          m.t === 'member'
            ? `member ${m.origin}${m.gone ? ' gone' : ''}`
            : m.t === 'presence'
              ? `presence${m.gone ? ' gone' : ''}`
              : m.t,
        ),
    ).toEqual(['presence gone', 'member o']);
  });

  it('a malformed hello of the seated origin on another connection displaces nobody', () => {
    const h = harness();
    const seated = h.open('o');
    seated.hello();
    const intruder = h.open('o');
    intruder.hello({ rid: 0 });
    expect(intruder.got).toEqual([
      { t: 'reject', room: 'r', reason: 'malformed' },
    ]);
    expect(seated.log).toEqual(['welcome']);
    seated.write();
    expect(seated.log).toEqual(['welcome', 'env']);
  });

  it('a hello of the seated origin rejected for its schema displaces nobody', () => {
    const h = harness();
    const seated = h.open('o');
    seated.hello();
    seated.write({ schemaVersion: 1 });
    const outdated = h.open('o');
    outdated.hello({ schemaVersion: 0 });
    expect(outdated.log).toEqual(['reject schema']);
    expect(seated.log).not.toContain('reject displaced');
    expect(seated.log).not.toContain('close');
  });

  it('a second hello on the same connection is not a displacement: nothing is rejected or closed', async () => {
    const h = harness({ commit: 'gated' });
    const w = h.open('w');
    w.hello();
    w.write();
    const a = h.open('a');
    a.hello({ rid: 1 });
    a.hello({ rid: 2 });
    await h.releaseAll();
    expect(a.log).toEqual(['welcome']);
    expect(ridOf(welcomes(a.got)[0])).toBe(2);
    expect(h.relay.room('r')?.members).toBe(2);
  });

  it('a second hello on the same connection with nothing queued: two answers, nothing rejected or closed', () => {
    const h = harness();
    const a = h.open('a');
    a.hello({ rid: 1 });
    a.hello({ rid: 2 });
    expect(a.log).toEqual(['welcome', 'welcome']);
    expect(welcomes(a.got).map(ridOf)).toEqual([1, 2]);
  });

  it("'displaced' is not reported through onReject", () => {
    const h = harness();
    h.open('o').hello();
    h.open('o').hello();
    expect(h.rejected).toEqual([]);
  });

  it("a later hello delivered from inside the restore row's hook holds the seat, the earlier one hears 'displaced', and the restore row is ahead of every welcome", () => {
    const h = harness();
    expect(h.relay.hydrate('r', { seq: 3, registers: rootSeed })).toBe(true);
    const order: string[] = [];
    const first = h.open('o', {
      react: (m) => void order.push(`first ${m.t}`),
    });
    const later = h.open('o', {
      react: (m) => void order.push(`later ${m.t}`),
    });
    h.hooks.row = () => {
      order.push('row');
      h.hooks.row = () => void order.push('row');
      later.hello();
    };
    first.hello();
    expect(first.log).toEqual(['reject displaced', 'close']);
    expect(later.log).toEqual(['welcome']);
    expect(order).toEqual(['row', 'first reject', 'later welcome']);
    expect(h.relay.room('r')?.members).toBe(1);
  });
});

describe("relay: the hello's schema reject goes through the release queue", () => {
  it('behind a migration that is not durable yet: nothing is heard until its row is durable, then schema', async () => {
    const h = harness({ commit: 'gated' });
    const m = h.open('m');
    m.hello();
    m.write({ schemaVersion: 1 });
    const outdated = h.open('x');
    outdated.hello({ schemaVersion: 0, rid: 9 });
    await flush();
    expect(outdated.got).toEqual([]);
    await h.releaseAll();
    expect(outdated.got).toEqual([
      { t: 'reject', room: 'r', reason: 'schema', expected: 1 },
    ]);
  });

  it('the reject goes out behind the migration it waits for: its echo reaches the members first', async () => {
    const h = harness({ commit: 'gated' });
    const order: string[] = [];
    const m = h.open('m', {
      react: (msg) => void order.push(`m ${msg.t}`),
    });
    m.hello();
    order.length = 0;
    m.write({ schemaVersion: 1 });
    const outdated = h.open('x', {
      react: (msg) => void order.push(`x ${msg.t}`),
    });
    outdated.hello({ schemaVersion: 0 });
    await h.releaseAll();
    expect(order.indexOf('m env')).toBeLessThan(order.indexOf('x reject'));
    expect(order).toContain('x reject');
  });

  it('a durability failure first: the room stalls and the reject is never sent', async () => {
    const h = harness({ commit: 'gated' });
    const m = h.open('m');
    m.hello();
    m.write({ schemaVersion: 1 });
    const outdated = h.open('x');
    outdated.hello({ schemaVersion: 0 });
    h.gates[0].reject(new Error('disk full'));
    await flush();
    expect(h.relay.room('r')?.stalled).toBe(true);
    expect(outdated.got).toEqual([]);
  });

  it('with nothing queued the reject leaves at once', () => {
    const h = harness();
    const m = h.open('m');
    m.hello();
    m.write({ schemaVersion: 2 });
    const outdated = h.open('x');
    outdated.hello({ schemaVersion: 1 });
    expect(outdated.got).toEqual([
      { t: 'reject', room: 'r', reason: 'schema', expected: 2 },
    ]);
  });

  it('the eviction check runs with the reject: a fresh room an outdated hello opened is evicted', () => {
    const h = harness();
    const x = h.open('x');
    x.hello({ schemaVersion: -1 });
    expect(x.got).toEqual([
      { t: 'reject', room: 'r', reason: 'schema', expected: 0 },
    ]);
    expect(h.relay.room('r')).toBeUndefined();
  });

  it('a reject queued for a connection that disconnects before its release is never sent', async () => {
    const h = harness({ commit: 'gated' });
    const m = h.open('m');
    m.hello();
    m.write({ schemaVersion: 1 });
    const outdated = h.open('x');
    outdated.hello({ schemaVersion: 0 });
    outdated.conn.disconnect();
    await h.releaseAll();
    expect(outdated.got).toEqual([]);
    expect(h.rejected).toEqual(['schema']);
  });

  it('an onReject that throws does not swallow the reject: it is queued before the observer runs', async () => {
    const h = harness({ commit: 'gated' });
    const m = h.open('m');
    m.hello();
    m.write({ schemaVersion: 2 });
    h.hooks.reject = () => {
      throw new Error('audit down');
    };
    const outdated = h.open('x');
    expect(() => outdated.hello({ schemaVersion: 1 })).toThrow('audit down');
    expect(outdated.got).toEqual([]);
    await h.releaseAll();
    expect(outdated.got).toEqual([
      { t: 'reject', room: 'r', reason: 'schema', expected: 2 },
    ]);
  });

  it("the reject's expected is the room's version at the hello, not at its release", async () => {
    const h = harness({ commit: 'gated' });
    const m = h.open('m');
    m.hello();
    m.write({ seed: true, schemaVersion: 1 });
    const outdated = h.open('x');
    outdated.hello({ schemaVersion: 0 });
    m.write({
      schemaVersion: 2,
      ops: [{ kind: 'set', path: [], next: { k: {} }, cites: [], epoch: 0 }],
    });
    await h.releaseAll();
    expect(welcomes(m.got).at(-1)?.schemaVersion).toBe(2);
    expect(outdated.got).toEqual([
      { t: 'reject', room: 'r', reason: 'schema', expected: 1 },
    ]);
    expect(h.expected).toEqual([1]);
  });

  it('the rejected hello joins nothing: the other members hear no join', async () => {
    const h = harness({ commit: 'gated' });
    const m = h.open('m');
    m.hello();
    m.write({ schemaVersion: 1 });
    const mark = m.got.length;
    h.open('x').hello({ schemaVersion: 0 });
    await h.releaseAll();
    expect(m.got.slice(mark).filter((msg) => msg.t === 'member')).toEqual([]);
    expect(h.relay.room('r')?.members).toBe(1);
  });
});
