import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRelay,
  type RelayOptions,
  type RelayRow,
  type RelaySocket,
} from './relay';
import {
  MESH_PROTO_VERSION,
  type ClientMsg,
  type HelloMsg,
  type OpEnvelope,
  type SeqEnvelope,
  type ServerMsg,
} from './wire';

type Welcome = Extract<ServerMsg, { t: 'welcome' }>;
type Drop = Extract<ServerMsg, { t: 'drop' }>;

function rig(o: RelayOptions = {}) {
  const rows: RelayRow[] = [];
  const commits: SeqEnvelope[] = [];
  const relay = createRelay({
    onRow: (_r, row) => void rows.push(row),
    onCommit: (_r, env) => void commits.push(env),
    ...o,
  });
  const open = (writer: string, origin = writer, room = 'r') => {
    const got: ServerMsg[] = [];
    let closed = false;
    let rid = 0;
    const socket: RelaySocket = {
      send: (m) => void got.push(m),
      close: () => void (closed = true),
    };
    const conn = relay.connect(socket, { writer });
    const hello = (h: Partial<Record<keyof HelloMsg, unknown>> = {}) =>
      conn.receive({
        t: 'hello',
        room,
        origin,
        proto: MESH_PROTO_VERSION,
        policyVersion: 0,
        rid: ++rid,
        ...h,
      } as HelloMsg);
    const welcome = (): Welcome | undefined =>
      got.filter((m): m is Welcome => m.t === 'welcome').at(-1);
    let version = 0;
    const env = (over: Partial<OpEnvelope> = {}): OpEnvelope => {
      version = over.version ?? version + 1;
      return {
        proto: MESH_PROTO_VERSION,
        instance: welcome()?.instance ?? '',
        origin,
        writer,
        version,
        hlc: { p: 1000 + version, l: 0 },
        policyVersion: 0,
        ops: [
          {
            kind: 'set',
            path: ['k', `${origin}-${version}`],
            next: version,
            cites: [],
            epoch: 0,
          },
        ],
        ...over,
      };
    };
    const send = (e: OpEnvelope) => conn.receive({ t: 'env', room, env: e });
    const seed = () =>
      send(
        env({
          seed: true,
          ops: [
            { kind: 'set', path: [], next: { k: {} }, cites: [], epoch: 0 },
          ],
        }),
      );
    const drops = () => got.filter((m): m is Drop => m.t === 'drop');
    const raw = (m: unknown) => conn.receive(m as ClientMsg);
    const members = () =>
      got
        .filter((m) => m.t === 'member')
        .map((m) => {
          const said = m as { origin: unknown; gone?: boolean };
          return `${said.gone ? 'gone' : 'joined'} ${String(said.origin)}`;
        });
    return {
      got,
      conn,
      hello,
      welcome,
      env,
      send,
      seed,
      drops,
      raw,
      members,
      isClosed: () => closed,
    };
  };
  return { relay, rows, commits, open };
}

describe('room info says whether the room is empty', () => {
  it('is empty before the first admitted write, after a refused one, and not after an admitted one', () => {
    const h = rig({ policy: { canBump: () => false } });
    const a = h.open('a');
    a.hello();
    expect(h.relay.room('r')?.empty).toBe(true);
    a.send(
      a.env({
        ops: [{ kind: 'set', path: ['k'], next: 1, cites: [], epoch: 3 }],
      }),
    );
    expect(a.drops().map((d) => d.reason)).toEqual(['epoch-bump']);
    expect(h.relay.room('r')?.empty).toBe(true);
    a.seed();
    expect(h.relay.room('r')?.empty).toBe(false);
    expect(h.relay.room('r')?.empty).toBe(a.welcome()?.empty === false);
  });

  it('reads what the welcome reads after a cut', () => {
    const h = rig();
    const a = h.open('a');
    a.hello();
    expect(
      h.relay.cut('r', {
        reason: 'rollback',
        seed: [
          {
            path: [],
            siblings: [
              {
                kind: 'set',
                writer: 'host',
                origin: 'host',
                hlc: { p: 1, l: 0 },
                epoch: 0,
                value: {},
              },
            ],
            water: {},
          },
        ],
      }),
    ).toBe(true);
    const late = h.open('late');
    late.hello();
    expect(late.welcome()?.empty).toBe(false);
    expect(h.relay.room('r')?.empty).toBe(false);
  });
});

describe('a connection that says hello again in the same room', () => {
  it('under another origin lets its earlier member go before the new one joins', () => {
    const h = rig();
    const peer = h.open('p');
    peer.hello();
    const a = h.open('a', 'o1');
    a.hello();
    a.hello({ origin: 'o2' });
    expect(h.relay.room('r')?.members).toBe(2);
    expect(peer.members()).toEqual(['joined o1', 'gone o1', 'joined o2']);
    expect(a.got.filter((m) => m.t === 'reject')).toEqual([]);
    expect(a.isClosed()).toBe(false);
  });

  it('under another origin leaves no member behind once it disconnects, so the room can be unloaded', () => {
    const h = rig();
    const a = h.open('a', 'o1');
    a.hello();
    a.seed();
    a.hello({ origin: 'o2' });
    a.conn.disconnect();
    expect(h.relay.room('r')?.members).toBe(0);
    expect(h.relay.unload('r')).toBe(true);
  });

  it('under the same origin keeps one member and tells the others it joined again', () => {
    const h = rig();
    const peer = h.open('p');
    peer.hello();
    const a = h.open('a');
    a.hello();
    a.hello();
    expect(h.relay.room('r')?.members).toBe(2);
    expect(peer.members()).toEqual(['joined a', 'joined a']);
    expect(a.got.map((m) => m.t)).toEqual(['welcome', 'welcome']);
    expect(a.isClosed()).toBe(false);
    a.conn.disconnect();
    expect(h.relay.room('r')?.members).toBe(1);
  });
});

describe('a hello origin is checked as an envelope origin is', () => {
  it.each([
    ['empty', ''],
    ['an object', { x: 1 }],
    ['a control character', 'a\u0001b'],
    ['missing', undefined],
    ['a number', 7],
  ])(
    'a hello whose origin is %s is rejected malformed and leaves no room',
    (_what, origin) => {
      const h = rig();
      const bad = h.open('b');
      bad.hello({ origin });
      expect(bad.got).toEqual([
        { t: 'reject', room: 'r', reason: 'malformed' },
      ]);
      expect(h.relay.room('r')).toBeUndefined();
    },
  );

  it('a member hears nothing of a hello with a malformed origin', () => {
    const h = rig();
    const peer = h.open('p');
    peer.hello();
    const bad = h.open('b');
    bad.hello({ origin: '' });
    expect(peer.members()).toEqual([]);
    expect(h.relay.room('r')?.members).toBe(1);
  });
});

describe('a hello schema version is a safe integer', () => {
  const bad: [string, unknown][] = [
    ['a string', '9'],
    ['a fraction', 1.5],
    ['not a number', Number.NaN],
    ['null', null],
    ['above the safe range', 2 ** 53],
  ];

  it.each(bad)(
    'a hello whose schema version is %s is rejected malformed and leaves no room',
    (_what, schemaVersion) => {
      const h = rig();
      const a = h.open('a');
      a.hello({ schemaVersion });
      expect(a.got).toEqual([{ t: 'reject', room: 'r', reason: 'malformed' }]);
      expect(h.relay.room('r')).toBeUndefined();
    },
  );
});

describe('an origin named __proto__ keeps its admission evidence', () => {
  const run = (copy: (s: unknown) => Record<string, unknown>) => {
    let state: Record<string, unknown> = {};
    const h = rig({
      onCommit: (_r, _e, { checkpoint, ...s }) =>
        void (state = copy({ ...s, registers: checkpoint() })),
    });
    const a = h.open('a', '__proto__');
    a.hello();
    a.seed();
    return { h, a, state: () => state };
  };
  const keysOf = (v: unknown) => Object.keys(v as object);

  it.each([
    ['JSON', (s: unknown) => JSON.parse(JSON.stringify(s))],
    [
      'structuredClone',
      (s: unknown) => structuredClone(s) as Record<string, unknown>,
    ],
  ] as const)('in the state a host checkpoints, copied by %s', (_how, copy) => {
    const { state } = run(copy);
    const s = state() as {
      ranges: object;
      wm: object;
      generation: { receipts: object };
    };
    expect(keysOf(s.ranges)).toEqual(['__proto__']);
    expect(keysOf(s.wm)).toEqual(['__proto__']);
    expect(keysOf(s.generation.receipts)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(s.ranges)).toBe(Object.prototype);
  });

  it('so a restored room answers its resend as a duplicate', () => {
    const { a, state } = run((s) => JSON.parse(JSON.stringify(s)));
    const first = a.env({ version: 1 });
    const fresh = rig();
    expect(fresh.relay.hydrate('r', state() as never)).toBe(true);
    const back = fresh.open('a', '__proto__');
    back.hello({ instance: first.instance, seq: 1 });
    back.send(first);
    expect(back.drops().map((d) => d.reason)).toEqual(['duplicate']);
    expect(fresh.commits).toEqual([]);
  });

  it('in the snapshot it is welcomed back with', () => {
    const { h } = run((s) => s as Record<string, unknown>);
    const back = h.open('a', '__proto__');
    back.hello();
    const w = back.welcome();
    expect(w?.mode).toBe('snapshot');
    if (w?.mode !== 'snapshot') return;
    expect(keysOf(w.ranges)).toEqual(['__proto__']);
    expect(keysOf(w.wm)).toEqual(['__proto__']);
    expect(keysOf(w.receipts)).toEqual(['__proto__']);
  });
});

describe('a joiner that disconnects inside its own onJoin', () => {
  it('is not told to the others as joined after it is gone', () => {
    let joining: { conn: { disconnect(): void } } | undefined;
    const h = rig({
      onJoin: (_r, ctx) =>
        void (ctx.writer === 'j' && joining?.conn.disconnect()),
    });
    const peer = h.open('p');
    peer.hello();
    const j = h.open('j');
    joining = j;
    j.hello();
    expect(h.relay.room('r')?.members).toBe(1);
    expect(peer.members()).toEqual(['gone j']);
    expect(j.welcome()).toBeUndefined();
  });
});

describe('room ids where crypto.randomUUID is missing', () => {
  afterEach(() => void vi.unstubAllGlobals());
  const instances = () => {
    const h = rig();
    h.open('a', 'a', 'one').hello();
    h.open('b', 'b', 'two').hello();
    return [h.relay.room('one')?.instance, h.relay.room('two')?.instance];
  };

  it('are 32 hex characters from crypto.getRandomValues, and two differ', () => {
    const real = globalThis.crypto;
    vi.stubGlobal('crypto', {
      getRandomValues: real.getRandomValues.bind(real),
    });
    const [one, two] = instances();
    expect(one).toMatch(/^[0-9a-f]{32}$/);
    expect(two).toMatch(/^[0-9a-f]{32}$/);
    expect(one).not.toBe(two);
  });

  it('are still minted with no crypto at all', () => {
    vi.stubGlobal('crypto', undefined);
    const [one, two] = instances();
    expect(one).toEqual(expect.any(String));
    expect(one).not.toBe('');
    expect(one).not.toBe(two);
  });
});

describe('the limit of a restore from a checkpoint older than the last commit', () => {
  const recorded = () => {
    const saves: Record<string, unknown>[] = [];
    const h = rig({
      onCommit: (_r, env, { checkpoint, ...s }) => {
        h.commits.push(env);
        saves.push(
          JSON.parse(JSON.stringify({ ...s, registers: checkpoint() })),
        );
      },
    });
    const a = h.open('a');
    a.hello();
    a.seed();
    a.send(a.env());
    return { h, a, saves };
  };

  it('the restored room gives a sequence number again that it gave before', () => {
    const { h, a, saves } = recorded();
    const fresh = rig();
    expect(
      fresh.relay.hydrate('r', { ...saves[0], journal: h.commits } as never),
    ).toBe(true);
    const b = fresh.open('b');
    b.hello();
    b.send({ ...b.env(), instance: a.welcome()?.instance ?? '' });
    expect(h.commits.map((e) => e.seq)).toEqual([1, 2]);
    expect(fresh.commits.map((e) => e.seq)).toEqual([2]);
  });

  it('a client that held the lost write is answered up to date at that sequence', () => {
    const { a, saves } = recorded();
    const instance = a.welcome()?.instance ?? '';
    const fresh = rig();
    fresh.relay.hydrate('r', saves[0] as never);
    const b = fresh.open('b');
    b.hello({ instance, seq: 1 });
    b.send({ ...b.env(), instance });
    const back = fresh.open('a');
    back.hello({ instance, seq: 2 });
    expect(back.welcome()?.mode).toBe('up-to-date');
  });
});

describe('an ejection whose onViolation throws', () => {
  it.each(['writer', 'connection'] as const)(
    'with ejection %s still ejects the sender, and the throw reaches the caller',
    (ejection) => {
      const h = rig({
        ejection,
        onViolation: () => {
          throw new Error('audit store down');
        },
      });
      const bob = h.open('bob', 'tab-b');
      bob.hello();
      bob.seed();
      const mallory = h.open('mallory', 'tab-m');
      mallory.hello();
      expect(() => mallory.send(mallory.env({ origin: 'tab-b' }))).toThrow(
        'audit store down',
      );
      expect(mallory.got.filter((m) => m.t === 'eject')).toHaveLength(1);
      expect(mallory.isClosed()).toBe(true);
      expect(h.relay.room('r')?.members).toBe(1);
      expect(bob.members()).toEqual(['joined tab-m', 'gone tab-m']);
      mallory.send(mallory.env());
      expect(h.commits.map((e) => e.origin)).toEqual(['tab-b']);
    },
  );
});

describe('a room the host knows nothing of, after its last member is ejected', () => {
  it("is dropped with ejection 'connection'", () => {
    const h = rig({ ejection: 'connection' });
    const m = h.open('mallory', 'tab-m', 'x');
    m.hello();
    m.send(m.env({ origin: 'someone-else' }));
    expect(m.got.filter((g) => g.t === 'eject')).toHaveLength(1);
    expect(h.relay.room('x')).toBeUndefined();
    m.hello();
    expect(m.got.at(-1)).toEqual({
      t: 'reject',
      room: 'x',
      reason: 'unauthorized',
    });
    expect(h.relay.room('x')).toBeUndefined();
  });

  it("is kept with ejection 'writer', for its blacklist", () => {
    const h = rig();
    const m = h.open('mallory', 'tab-m', 'x');
    m.hello();
    m.send(m.env({ origin: 'someone-else' }));
    expect(h.relay.room('x')).toMatchObject({ members: 0, empty: true });
    const again = h.open('mallory', 'tab-m', 'x');
    again.hello();
    expect(again.got).toEqual([
      { t: 'reject', room: 'x', reason: 'unauthorized' },
    ]);
  });

  it('is kept when it holds a write', () => {
    const h = rig({ ejection: 'connection' });
    const m = h.open('mallory', 'tab-m', 'x');
    m.hello();
    m.seed();
    m.send(m.env({ origin: 'someone-else' }));
    expect(h.relay.room('x')).toMatchObject({ members: 0, empty: false });
  });

  it("is dropped after a denied seed with ejection 'connection', still at its version", () => {
    const h = rig({
      ejection: 'connection',
      policy: { canMigrate: () => false },
    });
    const m = h.open('mallory', 'tab-m', 'x');
    m.hello();
    m.send({
      ...m.env(),
      seed: true,
      schemaVersion: 5,
      ops: [{ kind: 'set', path: [], next: { k: {} }, cites: [], epoch: 0 }],
    });
    expect(m.got.filter((g) => g.t === 'eject')).toHaveLength(1);
    expect(h.relay.room('x')).toBeUndefined();
    const a = h.open('a', 'tab-a', 'x');
    a.hello({ schemaVersion: 0 });
    expect(a.welcome()?.schemaVersion).toBe(0);
  });
});

describe('a rejected first hello whose onReject throws', () => {
  it.each([
    ['proto', { proto: -1 }],
    ['malformed', { rid: 0 }],
    ['policy-version', { policyVersion: 9 }],
  ] as const)(
    'rejected %s leaves no room behind, and the throw reaches the caller',
    (reason, over) => {
      const h = rig({
        onReject: () => {
          throw new Error('audit store down');
        },
      });
      const a = h.open('a', 'tab-a', 'x');
      expect(() => a.hello(over)).toThrow('audit store down');
      expect(a.got.map((m) => (m as { reason?: string }).reason)).toEqual([
        reason,
      ]);
      expect(h.relay.room('x')).toBeUndefined();
    },
  );

  it('refused by canJoin leaves no room behind', () => {
    const h = rig({
      canJoin: () => false,
      onReject: () => {
        throw new Error('audit store down');
      },
    });
    const a = h.open('a', 'tab-a', 'x');
    expect(() => a.hello()).toThrow('audit store down');
    expect(h.relay.room('x')).toBeUndefined();
  });
});

describe('a hello that onViolation sends on the offending connection', () => {
  it.each(['writer', 'connection'] as const)(
    'with ejection %s is refused as an ejected one, and takes no seat',
    (ejection) => {
      let inside: (() => void) | undefined;
      const h = rig({
        ejection,
        onViolation: () => {
          const run = inside;
          inside = undefined;
          run?.();
        },
      });
      const bob = h.open('bob', 'tab-b');
      bob.hello();
      bob.seed();
      const mallory = h.open('mallory', 'tab-m');
      mallory.hello();
      inside = () => mallory.hello({ origin: 'tab-m2' });
      mallory.send(mallory.env({ origin: 'tab-b' }));
      expect(mallory.got.filter((m) => m.t === 'welcome')).toHaveLength(1);
      expect(mallory.got.filter((m) => m.t === 'reject')).toEqual([
        { t: 'reject', room: 'r', reason: 'unauthorized' },
      ]);
      expect(h.relay.room('r')?.members).toBe(1);
      mallory.send(mallory.env({ origin: 'tab-m2', version: 1 }));
      expect(h.commits.map((e) => e.origin)).toEqual(['tab-b']);
    },
  );
});

describe('a rejected hello and the room it named', () => {
  it('inside onReject a fresh room is already gone and a room with members is still there', () => {
    const seen: unknown[] = [];
    const box: { relay?: ReturnType<typeof createRelay> } = {};
    const h = rig({
      canJoin: (_c, _r, origin) => origin !== 'bad',
      onReject: (room) => void seen.push(box.relay?.room(room)?.members),
    });
    box.relay = h.relay;
    const a = h.open('a', 'a', 'q');
    a.hello();
    h.open('b', 'bad', 'q').hello();
    h.open('c', 'bad', 'fresh').hello();
    expect(seen).toEqual([1, undefined]);
    expect(h.relay.room('q')?.members).toBe(1);
  });

  it('refused for a second room on one connection, it drops only that room', () => {
    const h = rig({ canJoin: (_c, room) => room !== 'other' });
    const a = h.open('a', 'tab-a', 'q');
    a.hello();
    a.hello({ room: 'other' });
    expect(a.got.at(-1)).toEqual({
      t: 'reject',
      room: 'other',
      reason: 'unauthorized',
    });
    expect(h.relay.room('other')).toBeUndefined();
    expect(h.relay.room('q')?.members).toBe(1);
  });
});
