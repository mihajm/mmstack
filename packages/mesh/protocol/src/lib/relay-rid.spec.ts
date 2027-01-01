import { describe, expect, it } from 'vitest';
import { createRelay, type RelayConnection } from './relay';
import {
  MESH_PROTO_VERSION,
  type HelloMsg,
  type OpEnvelope,
  type ServerMsg,
} from './wire';

// Every hello carries a request id, a positive safe integer. The relay copies it onto the welcome
// that answers that hello, captured with the welcome's content when the hello is handled, and puts
// none on a welcome it sends unprompted. A hello without a valid one joins nothing. A hello without
// a sequence number, or naming no generation, is answered with a snapshot. These specs hold the
// real relay, with a commit hook the spec settles by hand where the queue matters.

type Gate = { resolve(): void };

const flush = async (turns = 50): Promise<void> => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

function harness(o: { gated?: boolean } = {}) {
  const gates: Gate[] = [];
  const relay = createRelay({
    policy: { verifyCitations: true },
    onCommit: () => {
      if (!o.gated) return undefined;
      return new Promise<void>((resolve) => gates.push({ resolve }));
    },
  });
  const join = (origin: string) => {
    const got: ServerMsg[] = [];
    const conn: RelayConnection = relay.connect(
      { send: (m) => got.push(m) },
      { writer: origin },
    );
    const hello = (h: {
      seq?: number;
      rid?: unknown;
      instance?: unknown;
      room?: string;
      proto?: number;
      policyVersion?: number;
      schemaVersion?: number;
    }): void =>
      conn.receive({
        t: 'hello',
        room: 'r',
        origin,
        proto: MESH_PROTO_VERSION,
        policyVersion: 0,
        ...h,
      } as HelloMsg);
    const send = (env: OpEnvelope): void =>
      conn.receive({ t: 'env', room: 'r', env });
    return { got, conn, hello, send };
  };
  const release = async (): Promise<void> => {
    for (let i = 0; i < 20 && gates.length; i++) {
      gates.shift()!.resolve();
      await flush();
    }
  };
  return { relay, gates, join, release };
}

const welcomes = (got: readonly ServerMsg[]) =>
  got.filter((m) => m.t === 'welcome');
const ridOf = (m: ServerMsg): unknown => (m as Record<string, unknown>)['rid'];
const answers = (got: readonly ServerMsg[]) =>
  welcomes(got).map((m) => ({
    mode: (m as { mode: string }).mode,
    rid: ridOf(m),
  }));

const envelope = (
  instance: string,
  origin: string,
  version: number,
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
          path: ['k', version],
          next: version,
          cites: [],
          epoch: 0,
        },
  ],
});

const instanceOf = (got: readonly ServerMsg[]): string => {
  const w = welcomes(got).at(-1);
  return w?.t === 'welcome' ? w.instance : '';
};

/** A room at seq 3 written by `w`, with its journal. */
function seeded() {
  const h = harness();
  const w = h.join('w');
  w.hello({ rid: 1 });
  const inst = instanceOf(w.got);
  for (const v of [1, 2, 3]) w.send(envelope(inst, 'w', v));
  return { ...h, inst };
}

describe('relay: a hello request id comes back on the welcome that answers it', () => {
  it('the empty room answers a seq-less hello with a snapshot carrying the hello rid', () => {
    const h = harness();
    const a = h.join('a');
    a.hello({ rid: 4 });
    expect(answers(a.got)).toEqual([{ mode: 'snapshot', rid: 4 }]);
  });

  it('up-to-date at the room seq: the answer carries the rid', () => {
    const h = seeded();
    const a = h.join('a');
    a.hello({ seq: 3, rid: 5, instance: h.inst });
    expect(answers(a.got)).toEqual([{ mode: 'up-to-date', rid: 5 }]);
  });

  it('delta: a hello behind the room is answered from the journal with its rid', () => {
    const h = seeded();
    const a = h.join('a');
    a.hello({ seq: 1, rid: 6, instance: h.inst });
    expect(answers(a.got)).toEqual([{ mode: 'delta', rid: 6 }]);
  });

  it('snapshot: a hello without seq is answered with a snapshot carrying its rid', () => {
    const h = seeded();
    const a = h.join('a');
    a.hello({ rid: 7 });
    expect(answers(a.got)).toEqual([{ mode: 'snapshot', rid: 7 }]);
  });

  it('an unprompted cut welcome carries no rid, while the answer before it does', () => {
    const h = seeded();
    const a = h.join('a');
    a.hello({ rid: 9 });
    expect(h.relay.cut('r', { reason: 'compaction' })).toBe(true);
    const ws = welcomes(a.got);
    expect(ws).toHaveLength(2);
    expect(ridOf(ws[0])).toBe(9);
    expect(Object.hasOwn(ws[1], 'rid')).toBe(false);
  });
});

describe('relay: a hello without a valid rid is rejected as malformed and joins nothing', () => {
  for (const [label, rid] of [
    ['missing', undefined],
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['a string', '3'],
    ['past the safe integers', 2 ** 53],
  ] as const)
    it(`rid ${label}: a 'malformed' reject, no welcome, and the other members hear no join`, () => {
      const h = seeded();
      const watcher = h.join('b');
      watcher.hello({ rid: 1 });
      const heard = watcher.got.length;
      const a = h.join('a');
      a.hello(rid === undefined ? {} : { rid });
      expect({
        rejects: a.got
          .filter((m) => m.t === 'reject')
          .map((m) => (m as { reason: string }).reason),
        welcomes: welcomes(a.got).length,
        joins: watcher.got
          .slice(heard)
          .filter((m) => m.t === 'member' && m.origin === 'a').length,
      }).toEqual({ rejects: ['malformed'], welcomes: 0, joins: 0 });
    });
});

describe('relay: the rid is captured with the content, at the hello', () => {
  it('a welcome held behind an undurable row keeps its rid until release', async () => {
    const h = harness({ gated: true });
    const w = h.join('w');
    w.hello({ rid: 1 });
    w.send(envelope(instanceOf(w.got), 'w', 1));
    const a = h.join('a');
    a.hello({ rid: 11 });
    await flush();
    expect(welcomes(a.got)).toEqual([]);
    await h.release();
    expect(answers(a.got)).toEqual([{ mode: 'snapshot', rid: 11 }]);
  });

  it('two members with hellos in flight each get their own rid', async () => {
    const h = harness({ gated: true });
    const w = h.join('w');
    w.hello({ rid: 1 });
    w.send(envelope(instanceOf(w.got), 'w', 1));
    const a = h.join('a');
    const b = h.join('b');
    a.hello({ rid: 21 });
    b.hello({ rid: 22 });
    await h.release();
    expect(answers(a.got)).toEqual([{ mode: 'snapshot', rid: 21 }]);
    expect(answers(b.got)).toEqual([{ mode: 'snapshot', rid: 22 }]);
  });

  it('a second hello while the first answer waits behind durability: the one welcome sent pairs the later rid with the later content', async () => {
    const h = harness({ gated: true });
    const w = h.join('w');
    w.hello({ rid: 1 });
    const inst = instanceOf(w.got);
    w.send(envelope(inst, 'w', 1));
    const a = h.join('a');
    a.hello({ rid: 31 });
    w.send(envelope(inst, 'w', 2));
    a.hello({ rid: 32 });
    await h.release();
    const ws = welcomes(a.got);
    expect(
      ws.map((m) => ({ rid: ridOf(m), seq: m.t === 'welcome' && m.seq })),
    ).toEqual([{ rid: 32, seq: 2 }]);
  });
});

describe('relay: a hydrated checkpoint at seq 0', () => {
  it('an empty checkpoint at seq 0 stays at seq 0 and a seq-less hello is answered with a snapshot', () => {
    const h = harness();
    expect(
      h.relay.hydrate('r', {
        seq: 0,
        registers: [],
        generation: {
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
          floor: 0,
          passing: {},
        },
      }),
    ).toBe(true);
    const a = h.join('a');
    a.hello({ rid: 2 });
    expect(
      welcomes(a.got).map((m) => m.t === 'welcome' && [m.mode, m.seq]),
    ).toEqual([['snapshot', 0]]);
  });
});

const rejectsOf = (got: readonly ServerMsg[]) =>
  got.flatMap((m) => (m.t === 'reject' ? [m.reason] : []));

describe('relay: every invalid request id shape is malformed, joins nothing and leaves no room behind', () => {
  for (const [label, rid] of [
    ['missing', undefined],
    ['null', null],
    ['zero', 0],
    ['negative', -1],
    ['minus zero', -0],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['a numeric string', '3'],
    ['a boolean', true],
    ['an object', { rid: 1 }],
    ['past the safe integers', 2 ** 53],
    ['the max safe integer plus one', Number.MAX_SAFE_INTEGER + 1],
  ] as const) {
    it(`rid ${label} in a seeded room: 'malformed', no welcome, no join heard`, () => {
      const h = seeded();
      const watcher = h.join('b');
      watcher.hello({ rid: 1 });
      const heard = watcher.got.length;
      const a = h.join('a');
      a.hello(rid === undefined ? {} : { rid });
      expect({
        rejects: rejectsOf(a.got),
        welcomes: welcomes(a.got).length,
        heard: watcher.got.slice(heard),
        members: h.relay.room('r')?.members,
      }).toEqual({
        rejects: ['malformed'],
        welcomes: 0,
        heard: [],
        members: 2,
      });
    });

    it(`rid ${label} on a fresh room: 'malformed', and the room it opened is evicted`, () => {
      const h = harness();
      const a = h.join('a');
      a.hello(rid === undefined ? {} : { rid });
      expect(rejectsOf(a.got)).toEqual(['malformed']);
      expect(h.relay.room('r')).toBeUndefined();
    });
  }

  it('the max safe integer is a valid id', () => {
    const h = harness();
    const a = h.join('a');
    a.hello({ rid: Number.MAX_SAFE_INTEGER });
    expect(answers(a.got)).toEqual([
      { mode: 'snapshot', rid: Number.MAX_SAFE_INTEGER },
    ]);
  });

  it('a reject carries no request id, nor any field beyond its reason', () => {
    const h = harness();
    const a = h.join('a');
    a.hello({ rid: 0 });
    expect(a.got).toEqual([{ t: 'reject', room: 'r', reason: 'malformed' }]);
  });

  it('a malformed hello fires onReject with the reason and no expected value', () => {
    const seen: unknown[][] = [];
    const relay = createRelay({
      onReject: (room, ctx, reason, expected) =>
        seen.push([room, ctx.writer, reason, expected]),
    });
    relay.connect({ send: () => undefined }, { writer: 'w' }).receive({
      t: 'hello',
      room: 'r',
      origin: 'o',
      proto: MESH_PROTO_VERSION,
      policyVersion: 0,
      rid: -3,
    });
    expect(seen).toEqual([['r', 'w', 'malformed', undefined]]);
  });
});

describe('relay: a request id is greater than every id its connection used, in any room', () => {
  it('a repeated id is malformed and the seat it would have replaced stays', () => {
    const h = seeded();
    const a = h.join('a');
    a.hello({ rid: 5 });
    a.hello({ rid: 5 });
    expect(rejectsOf(a.got)).toEqual(['malformed']);
    expect(welcomes(a.got)).toHaveLength(1);
    a.send(envelope(h.inst, 'a', 1));
    expect(a.got.at(-1)).toMatchObject({ t: 'env', env: { seq: 4 } });
  });

  it('a lower id is malformed; the next id above the highest used is answered', () => {
    const h = seeded();
    const a = h.join('a');
    a.hello({ rid: 5 });
    a.hello({ rid: 3 });
    a.hello({ rid: 4 });
    a.hello({ rid: 6 });
    expect(rejectsOf(a.got)).toEqual(['malformed', 'malformed']);
    expect(answers(a.got).map((w) => w.rid)).toEqual([5, 6]);
  });

  it('a malformed id is not recorded: an id past the safe integers leaves the next small id valid', () => {
    const h = harness();
    const a = h.join('a');
    a.hello({ rid: 2 ** 53 + 2 });
    a.hello({ rid: 2 });
    expect(rejectsOf(a.got)).toEqual(['malformed']);
    expect(answers(a.got)).toEqual([{ mode: 'snapshot', rid: 2 }]);
  });

  it('ids across two rooms on one connection: one sequence for both', () => {
    const h = harness();
    const a = h.join('a');
    a.hello({ room: 'r1', rid: 5 });
    a.hello({ room: 'r2', rid: 5 });
    a.hello({ room: 'r2', rid: 6 });
    a.hello({ room: 'r1', rid: 3 });
    a.hello({ room: 'r1', rid: 7 });
    expect(
      a.got.map((m) =>
        m.t === 'welcome'
          ? `${m.room} welcome ${String(ridOf(m))}`
          : m.t === 'reject'
            ? `${m.room} reject ${m.reason}`
            : m.t,
      ),
    ).toEqual([
      'r1 welcome 5',
      'r2 reject malformed',
      'r2 welcome 6',
      'r1 reject malformed',
      'r1 welcome 7',
    ]);
  });

  it('another connection keeps its own sequence: the same id is valid there', () => {
    const h = harness();
    const a = h.join('a');
    const b = h.join('b');
    a.hello({ rid: 9 });
    b.hello({ rid: 9 });
    expect(answers(b.got)).toEqual([{ mode: 'snapshot', rid: 9 }]);
  });

  for (const [label, over, reason] of [
    ['schema', { schemaVersion: 0 }, 'schema'],
    ['policy-version', { policyVersion: 7 }, 'policy-version'],
    ['proto', { proto: MESH_PROTO_VERSION - 1 }, 'proto'],
  ] as const) {
    it(`an id on a hello rejected '${label}' counts as used: the same id again is malformed, the next one is answered`, () => {
      const relay = createRelay();
      expect(relay.hydrate('r', { seq: 0, schemaVersion: 1 })).toBe(true);
      const got: ServerMsg[] = [];
      const conn = relay.connect({ send: (m) => got.push(m) }, { writer: 'a' });
      const base = {
        t: 'hello',
        room: 'r',
        origin: 'a',
        proto: MESH_PROTO_VERSION,
        policyVersion: 0,
        schemaVersion: 1,
      } as const;
      conn.receive({ ...base, ...over, rid: 5 });
      conn.receive({ ...base, rid: 5 });
      conn.receive({ ...base, rid: 6 });
      expect(rejectsOf(got)).toEqual([reason, 'malformed']);
      expect(answers(got).map((w) => w.rid)).toEqual([6]);
    });
  }
});

describe('relay: where the request id is checked among the hello checks', () => {
  const base = {
    t: 'hello',
    room: 'r',
    origin: 'a',
    proto: MESH_PROTO_VERSION,
    policyVersion: 0,
  } as const;
  const one = (
    hello: Record<string, unknown>,
    setup?: (relay: ReturnType<typeof createRelay>) => void,
  ) => {
    const relay = createRelay();
    setup?.(relay);
    const got: ServerMsg[] = [];
    relay
      .connect({ send: (m) => got.push(m) }, { writer: 'a' })
      .receive({ ...base, ...hello } as HelloMsg);
    return rejectsOf(got);
  };

  it("a protocol-5 hello without a request id still hears 'proto'", () => {
    expect(one({ proto: 5 })).toEqual(['proto']);
  });

  it("an ejected writer hears 'unauthorized' before its id is read", () => {
    const relay = createRelay();
    const got: ServerMsg[] = [];
    const conn = relay.connect({ send: (m) => got.push(m) }, { writer: 'a' });
    conn.receive({ ...base, rid: 1 });
    conn.receive({
      t: 'env',
      room: 'r',
      env: { ...envelope(instanceOf(got), 'a', 1), writer: 'someone-else' },
    });
    const again: ServerMsg[] = [];
    relay
      .connect({ send: (m) => again.push(m) }, { writer: 'a' })
      .receive({ ...base, rid: 0 } as HelloMsg);
    expect(rejectsOf(again)).toEqual(['unauthorized']);
  });

  it("a bad id wins over a wrong policy version: 'malformed'", () => {
    expect(one({ rid: 0, policyVersion: 9 })).toEqual(['malformed']);
  });

  it("a bad id wins over an outdated schema: 'malformed'", () => {
    expect(
      one({ rid: 0, schemaVersion: 0 }, (r) =>
        r.hydrate('r', { seq: 0, schemaVersion: 2 }),
      ),
    ).toEqual(['malformed']);
  });

  it("control: a valid id with a wrong policy version hears 'policy-version'", () => {
    expect(one({ rid: 1, policyVersion: 9 })).toEqual(['policy-version']);
  });
});
