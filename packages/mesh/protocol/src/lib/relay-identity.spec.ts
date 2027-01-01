import { describe, expect, it } from 'vitest';
import type { PolicyViolation } from './policy';
import {
  createRelay,
  type RelayOptions,
  type RelayRow,
  type RelaySocket,
} from './relay';
import { validateEnvelope } from './validate';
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
  const violations: PolicyViolation[] = [];
  const relay = createRelay({
    onRow: (_r, row) => void rows.push(row),
    onCommit: (_r, env) => void commits.push(env),
    onViolation: (_r, v) => void violations.push(v),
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
    const root = (over: Partial<OpEnvelope> = {}) =>
      env({
        ops: [{ kind: 'set', path: [], next: { k: {} }, cites: [], epoch: 0 }],
        ...over,
      });
    const seed = () => send(root({ seed: true }));
    const drops = () => got.filter((m): m is Drop => m.t === 'drop');
    const raw = (m: unknown) => conn.receive(m as ClientMsg);
    const of = (t: ServerMsg['t']) => got.filter((m) => m.t === t);
    return {
      got,
      conn,
      hello,
      welcome,
      env,
      root,
      send,
      seed,
      drops,
      raw,
      of,
      isClosed: () => closed,
    };
  };
  return { relay, rows, commits, violations, open };
}

// the gate of the README's example, the same code
const readmeGate = (): NonNullable<RelayOptions['canJoin']> => {
  const owners = new Map<string, string>();
  return (ctx, _room, origin) => {
    const owner = owners.get(origin);
    if (owner === undefined) owners.set(origin, ctx.writer);
    return owner === undefined || owner === ctx.writer;
  };
};

describe('a schema version on an envelope is a safe integer', () => {
  const bad: [string, unknown][] = [
    ['a string', '9'],
    ['a fraction', 1.5],
    ['NaN', NaN],
    ['null', null],
    ['2^53', 2 ** 53],
  ];
  it.each(bad)(
    "%s is malformed with the code 'schema-version'",
    (_label, value) => {
      const env = {
        proto: MESH_PROTO_VERSION,
        instance: 'g',
        origin: 'o',
        writer: 'w',
        version: 1,
        hlc: { p: 1, l: 0 },
        policyVersion: 0,
        ops: [],
        schemaVersion: value,
      } as unknown as OpEnvelope;
      expect(validateEnvelope(env)).toBe('schema-version');
    },
  );

  it.each([
    ['absent', undefined],
    ['zero', 0],
    ['negative', -1],
    ['positive', 7],
  ])('%s is well formed', (_label, value) => {
    const env = {
      proto: MESH_PROTO_VERSION,
      instance: 'g',
      origin: 'o',
      writer: 'w',
      version: 1,
      hlc: { p: 1, l: 0 },
      policyVersion: 0,
      ops: [],
      schemaVersion: value,
    } as unknown as OpEnvelope;
    expect(validateEnvelope(env)).toBeNull();
  });

  it.each(bad)(
    '%s ejects the sender as malformed and leaves the room as it was',
    (_label, value) => {
      const h = rig();
      const a = h.open('a');
      a.hello();
      a.seed();
      const before = h.relay.room('r');
      a.send(a.root({ schemaVersion: value as number }));
      expect(h.violations).toEqual([
        { writer: 'a', reason: 'malformed', detail: 'schema-version' },
      ]);
      expect(h.commits).toHaveLength(1);
      expect(h.relay.room('r')?.instance).toBe(before?.instance);
      const b = h.open('b');
      b.hello({ schemaVersion: 0 });
      expect(b.welcome()?.instance).toBe(before?.instance);
    },
  );

  it("a negative whole number is well formed, and below the room's version it is dropped 'schema'", () => {
    const h = rig();
    const a = h.open('a');
    a.hello();
    a.seed();
    a.send(a.env({ schemaVersion: -1 }));
    expect(h.violations).toEqual([]);
    expect(a.drops().map((d) => d.reason)).toEqual(['schema']);
    expect(h.commits).toHaveLength(1);
  });
});

describe('a cut seed holding an origin named __proto__', () => {
  it('keeps that origin in the generation extent', () => {
    let extent: Record<string, Record<string, unknown>> = {};
    const h = rig({
      onRow: (_r, _row, s) => void (extent = s.generation.extent),
    });
    const a = h.open('a');
    a.hello();
    a.seed();
    const hlc = { p: 5, l: 0 };
    const cut = h.relay.cut('r', {
      reason: 'migration',
      seed: [
        {
          path: [],
          siblings: [
            {
              kind: 'set',
              value: { k: {} },
              origin: '__proto__',
              hlc,
            } as never,
          ],
          water: {},
        },
      ],
    });
    expect(cut).toBe(true);
    const root = extent[''];
    expect(Object.getPrototypeOf(root)).toBe(Object.prototype);
    expect(Object.keys(root)).toEqual(['__proto__']);
    expect(JSON.parse(JSON.stringify(extent))).toEqual(
      JSON.parse('{"":{"__proto__":{"p":5,"l":0}}}'),
    );
  });
});

const snapshotTaker = () => {
  let state: Record<string, unknown> = {};
  const take = (s: Parameters<NonNullable<RelayOptions['onRow']>>[2]): void => {
    const { checkpoint, ...rest } = s;
    state = JSON.parse(JSON.stringify({ ...rest, registers: checkpoint() }));
  };
  return { take, state: () => state };
};

describe('an envelope is admitted only under the origin its connection said hello with', () => {
  it("another member's origin ejects the sender, records nothing, and the owner's write at that version is still admitted", () => {
    const saved = snapshotTaker();
    const commits: string[] = [];
    const rows: unknown[] = [];
    const h = rig({
      onCommit: (_r, e, s) => {
        commits.push(`${e.origin}@${e.version}`);
        saved.take(s);
      },
      onRow: (_r, row, s) => {
        rows.push(row);
        saved.take(s);
      },
    });
    const alice = h.open('alice', 'tab-a');
    const mallory = h.open('mallory', 'tab-m');
    alice.hello();
    alice.seed();
    mallory.hello();
    const before = { ...h.relay.room('r') };
    const state = JSON.stringify(saved.state());
    mallory.send(mallory.env({ origin: 'tab-a', version: 2 }));
    expect(h.violations).toEqual([
      { writer: 'mallory', reason: 'origin-mismatch' },
    ]);
    expect(mallory.of('eject')).toHaveLength(1);
    expect(commits).toEqual(['tab-a@1']);
    expect(rows).toEqual([]);
    expect(JSON.stringify(saved.state())).toBe(state);
    expect(h.relay.room('r')).toMatchObject({
      seq: before.seq,
      instance: before.instance,
    });
    alice.send(alice.env({ version: 2 }));
    expect(alice.drops()).toEqual([]);
    expect(commits).toEqual(['tab-a@1', 'tab-a@2']);
    const late = h.open('late');
    late.hello();
    const w = late.welcome() as { ranges?: object };
    expect(Object.keys(w.ranges ?? {})).toEqual(['tab-a']);
    const { generation } = saved.state() as {
      generation: { receipts: object };
    };
    expect(Object.keys(generation.receipts)).toEqual(['tab-a']);
  });

  it('after a restart from the saved state, the owner writes that version without a duplicate', () => {
    const saved = snapshotTaker();
    const h = rig({ onCommit: (_r, _e, s) => saved.take(s) });
    const alice = h.open('alice', 'tab-a');
    alice.hello();
    alice.seed();
    const mallory = h.open('mallory', 'tab-m');
    mallory.hello();
    mallory.send(mallory.env({ origin: 'tab-a', version: 2 }));
    const fresh = rig();
    expect(fresh.relay.hydrate('r', saved.state() as never)).toBe(true);
    const back = fresh.open('alice', 'tab-a');
    back.hello();
    back.send(back.env({ version: 2 }));
    expect(back.drops()).toEqual([]);
    expect(fresh.commits.map((c) => `${c.origin}@${c.version}`)).toEqual([
      'tab-a@2',
    ]);
  });

  it('an origin nobody holds ejects the sender and records nothing', () => {
    const h = rig();
    const a = h.open('a');
    a.hello();
    a.seed();
    a.send(a.env({ origin: 'nobody' }));
    expect(h.violations).toEqual([{ writer: 'a', reason: 'origin-mismatch' }]);
    expect(h.commits).toHaveLength(1);
    expect(h.rows).toEqual([]);
    const late = h.open('late');
    late.hello();
    const w = late.welcome() as { ranges?: object };
    expect(Object.keys(w.ranges ?? {})).toEqual(['a']);
  });

  it('a connection that said hello again under a new origin cannot write under the old one', () => {
    const h = rig();
    const a = h.open('a', 'o1');
    a.hello();
    a.seed();
    a.hello({ origin: 'o2' });
    a.send(a.env({ origin: 'o1' }));
    expect(h.violations).toEqual([{ writer: 'a', reason: 'origin-mismatch' }]);
    expect(h.commits).toHaveLength(1);
  });

  it("a wrong writer and a wrong origin together are the writer's fault", () => {
    const h = rig();
    const a = h.open('a');
    a.hello();
    a.seed();
    a.send(a.env({ origin: 'b', writer: 'b' }));
    expect(h.violations).toEqual([{ writer: 'a', reason: 'writer-mismatch' }]);
  });
});

describe('without a host gate, a hello under a held origin displaces the holder whoever sends it', () => {
  it("another writer's hello takes the seat and the holder is told 'displaced'", () => {
    const h = rig();
    const alice = h.open('alice', 'tab-a');
    alice.hello();
    alice.seed();
    const mallory = h.open('mallory', 'tab-a');
    mallory.hello();
    expect(mallory.welcome()).toBeDefined();
    expect(alice.of('reject')).toEqual([
      { t: 'reject', room: 'r', reason: 'displaced' },
    ]);
    expect(alice.isClosed()).toBe(true);
    expect(h.relay.room('r')?.members).toBe(1);
  });

  it("the same writer's hello on another connection still takes the seat", () => {
    const h = rig();
    const one = h.open('alice', 'tab-a');
    one.hello();
    const two = h.open('alice', 'tab-a');
    two.hello();
    expect(one.of('reject')).toEqual([
      { t: 'reject', room: 'r', reason: 'displaced' },
    ]);
    expect(two.welcome()).toBeDefined();
  });

  it('a second hello of another writer on one connection lets its earlier seat go and takes the held one', () => {
    const h = rig();
    const alice = h.open('alice', 'tab-a');
    alice.hello();
    const mallory = h.open('mallory', 'tab-m');
    mallory.hello();
    mallory.hello({ origin: 'tab-a' });
    expect(mallory.of('reject')).toEqual([]);
    expect(alice.of('reject')).toEqual([
      { t: 'reject', room: 'r', reason: 'displaced' },
    ]);
    expect(h.relay.room('r')?.members).toBe(1);
  });
});

describe("the host's canJoin gate at the hello", () => {
  const gated = (allow: (writer: string, origin: string) => boolean) => {
    const asked: string[] = [];
    const rejects: string[] = [];
    const joins: string[] = [];
    const h = rig({
      canJoin: (ctx, room, origin) => {
        asked.push(`${ctx.writer} ${room} ${origin}`);
        return allow(ctx.writer, origin);
      },
      onReject: (_r, ctx, reason) =>
        void rejects.push(`${ctx.writer} ${reason}`),
      onJoin: (_r, ctx, origin) => void joins.push(`${ctx.writer} ${origin}`),
    });
    return { h, asked, rejects, joins };
  };
  const unauthorized = [{ t: 'reject', room: 'r', reason: 'unauthorized' }];

  it("a refused first hello is rejected 'unauthorized', told to onReject, and leaves no room behind", () => {
    const { h, asked, rejects, joins } = gated(() => false);
    const a = h.open('a', 'tab-a');
    a.hello();
    expect(asked).toEqual(['a r tab-a']);
    expect(a.got).toEqual(unauthorized);
    expect(rejects).toEqual(['a unauthorized']);
    expect(joins).toEqual([]);
    expect(h.relay.room('r')).toBeUndefined();
  });

  it('a refused hello under a held origin leaves the holder its seat, and nobody hears of it', () => {
    const { h, rejects } = gated((w) => w !== 'mallory');
    const alice = h.open('alice', 'tab-a');
    alice.hello();
    alice.seed();
    const bob = h.open('bob', 'tab-b');
    bob.hello();
    const heard = [alice.got.length, bob.got.length];
    const mallory = h.open('mallory', 'tab-a');
    mallory.hello();
    expect(mallory.got).toEqual(unauthorized);
    expect(rejects).toEqual(['mallory unauthorized']);
    expect([alice.got.length, bob.got.length]).toEqual(heard);
    expect(alice.isClosed()).toBe(false);
    expect(h.relay.room('r')?.members).toBe(2);
    alice.send(alice.env());
    expect(h.commits.map((c) => `${c.origin}@${c.version}`)).toEqual([
      'tab-a@1',
      'tab-a@2',
    ]);
  });

  it('a refused second hello on one connection keeps its earlier seat, and nobody hears of it', () => {
    const { h } = gated((_w, origin) => origin !== 'tab-x');
    const a = h.open('a', 'tab-a');
    a.hello();
    a.seed();
    const b = h.open('b');
    b.hello();
    const heard = b.got.length;
    a.hello({ origin: 'tab-x' });
    expect(a.of('reject')).toEqual(unauthorized);
    expect(b.got.length).toBe(heard);
    expect(h.relay.room('r')?.members).toBe(2);
    a.send(a.env());
    expect(h.commits).toHaveLength(2);
  });

  it('is asked at a reconnect, and a refusal there takes no seat', () => {
    let open = true;
    const { h, asked } = gated(() => open);
    const a = h.open('a');
    a.hello();
    a.seed();
    a.conn.disconnect();
    open = false;
    const back = h.open('a');
    back.hello();
    expect(asked).toEqual(['a r a', 'a r a']);
    expect(back.got).toEqual(unauthorized);
    expect(h.relay.room('r')).toMatchObject({ members: 0, empty: false });
  });

  it('is asked at a second hello on one connection and at a hello under a held origin', () => {
    const { h, asked } = gated(() => true);
    const a = h.open('a');
    a.hello();
    a.hello({ origin: 'a2' });
    const b = h.open('b', 'a2');
    b.hello();
    expect(asked).toEqual(['a r a', 'a r a2', 'b r a2']);
    expect(a.of('reject')).toEqual([
      { t: 'reject', room: 'r', reason: 'displaced' },
    ]);
  });

  it('is not asked for a hello that another check rejects', () => {
    const { h, asked } = gated(() => true);
    const owner = h.open('owner');
    owner.hello();
    owner.send(owner.root({ seed: true, schemaVersion: 2 }));
    const x = h.open('x');
    x.hello({ proto: -1 });
    x.hello({ origin: '' });
    x.hello({ policyVersion: 9 });
    x.hello({ schemaVersion: 1 });
    const bad = h.open('bad');
    bad.hello();
    bad.send(bad.env({ writer: 'other' }));
    bad.hello();
    expect(asked).toEqual(['owner r owner', 'bad r bad']);
  });

  it('a gate that throws: the throw reaches the caller, no seat is taken, and a later hello is answered', () => {
    let fail = false;
    const { h, rejects, joins } = gated(() => {
      if (fail) throw new Error('user store down');
      return true;
    });
    const alice = h.open('alice', 'tab-a');
    alice.hello();
    const heard = alice.got.length;
    fail = true;
    const other = h.open('other', 'tab-a');
    expect(() => other.hello()).toThrow('user store down');
    expect(other.got).toEqual([]);
    expect(alice.got.length).toBe(heard);
    expect(h.relay.room('r')?.members).toBe(1);
    const fresh = h.open('z', 'z', 'q');
    expect(() => fresh.hello()).toThrow('user store down');
    expect(h.relay.room('q')).toBeUndefined();
    expect(rejects).toEqual([]);
    expect(joins).toEqual(['alice tab-a']);
    fail = false;
    other.hello();
    expect(other.welcome()).toBeDefined();
  });
});

describe("the README's gate binds an origin to its first writer in every room", () => {
  it('a room and origin that spell the same key as another seat lock nobody out', () => {
    const h = rig({ canJoin: readmeGate() });
    const mallory = h.open('mallory', 'b/c', 'a');
    mallory.hello();
    expect(mallory.welcome()).toBeDefined();
    const bob = h.open('bob', 'c', 'a/b');
    bob.hello();
    expect(bob.welcome()).toBeDefined();
    expect(bob.of('reject')).toEqual([]);
  });

  it('a writer that claims, in a second room, an origin it saw in another room is refused', () => {
    const h = rig({ canJoin: readmeGate() });
    const alice = h.open('alice', 'tab-a', 'one');
    alice.hello();
    const mallory = h.open('mallory', 'tab-a', 'two');
    mallory.hello();
    expect(mallory.got).toEqual([
      { t: 'reject', room: 'two', reason: 'unauthorized' },
    ]);
    const back = h.open('alice', 'tab-a', 'two');
    back.hello();
    expect(back.welcome()).toBeDefined();
  });

  it('one writer under one origin is let into two rooms', () => {
    const h = rig({ canJoin: readmeGate() });
    const one = h.open('alice', 'tab-a', 'one');
    one.hello();
    const two = h.open('alice', 'tab-a', 'two');
    two.hello();
    expect(one.welcome()).toBeDefined();
    expect(two.welcome()).toBeDefined();
  });
});

describe('who may migrate is the policy hook canMigrate', () => {
  const migrating = (canMigrate?: (...a: unknown[]) => boolean) => {
    const asked: unknown[][] = [];
    const h = rig({
      policy: canMigrate
        ? {
            canMigrate: (...a: unknown[]) => {
              asked.push(a);
              return canMigrate(...a);
            },
          }
        : {},
    });
    const a = h.open('a');
    a.hello();
    a.seed();
    const before = h.relay.room('r');
    return { h, a, asked, before };
  };

  it("a denied migration ejects the sender 'can-migrate' and leaves the room as it was", () => {
    const { h, a, asked, before } = migrating(() => false);
    a.send(a.root({ schemaVersion: 1 }));
    expect(asked).toEqual([
      [{ writer: 'a' }, 'r', { from: 0, to: 1, seed: false }],
    ]);
    expect(h.violations).toEqual([{ writer: 'a', reason: 'can-migrate' }]);
    expect(h.commits).toHaveLength(1);
    expect(h.rows).toEqual([]);
    expect(h.relay.room('r')).toMatchObject({
      seq: before?.seq,
      instance: before?.instance,
    });
    const b = h.open('b');
    b.hello({ schemaVersion: 0 });
    expect(b.welcome()).toMatchObject({
      instance: before?.instance,
      schemaVersion: 0,
    });
  });

  it('a granted migration cuts the room, asked once', () => {
    const { h, a, asked, before } = migrating(() => true);
    a.send(a.root({ schemaVersion: 2 }));
    expect(asked).toEqual([
      [{ writer: 'a' }, 'r', { from: 0, to: 2, seed: false }],
    ]);
    expect(h.violations).toEqual([]);
    expect(h.relay.room('r')?.instance).not.toBe(before?.instance);
    const b = h.open('b');
    b.hello({ schemaVersion: 2 });
    expect(b.welcome()?.schemaVersion).toBe(2);
  });

  it('without the hook every writer the policy admits may migrate', () => {
    const { h, a, before } = migrating();
    a.send(a.root({ schemaVersion: 1 }));
    expect(h.violations).toEqual([]);
    expect(h.relay.room('r')?.instance).not.toBe(before?.instance);
  });

  it('is not asked for an ordinary write, a seed not above the room, a seed into a room that is not empty, or a write the policy refuses first', () => {
    const asked: unknown[] = [];
    const h = rig({
      policy: {
        canWrite: (_c, path) => path[0] !== 'no',
        canMigrate: (...a) => asked.push(a) < 0,
      },
    });
    const a = h.open('a');
    a.hello();
    a.send(a.root({ seed: true, schemaVersion: 0 }));
    a.send(a.env());
    expect(h.commits).toHaveLength(2);
    const b = h.open('b');
    b.hello();
    b.send(b.root({ seed: true, schemaVersion: 3 }));
    expect(b.drops().map((d) => d.reason)).toEqual(['seeded']);
    b.send(
      b.env({
        schemaVersion: 4,
        ops: [
          { kind: 'set', path: [], next: {}, cites: [], epoch: 0 },
          { kind: 'set', path: ['no'], next: 1, cites: [], epoch: 0 },
        ],
      }),
    );
    expect(h.violations.map((v) => v.reason)).toEqual(['can-write']);
    expect(asked).toEqual([]);
  });

  it('a seed above the room version is asked as a seed, and a denial ejects the sender and leaves the room empty at its version', () => {
    const deployed = 1;
    const asked: unknown[][] = [];
    const h = rig({
      canJoin: readmeGate(),
      policy: {
        canMigrate: (ctx, room, change) => {
          asked.push([ctx, room, change]);
          return change.to <= deployed;
        },
      },
    });
    const alice = h.open('alice', 'tab-a');
    alice.hello({ schemaVersion: 1 });
    const mallory = h.open('mallory', 'tab-m');
    mallory.hello({ schemaVersion: 1 });
    const top = Number.MAX_SAFE_INTEGER;
    mallory.send(mallory.root({ seed: true, schemaVersion: top }));
    expect(asked).toEqual([
      [{ writer: 'mallory' }, 'r', { from: 0, to: top, seed: true }],
    ]);
    expect(h.violations).toEqual([
      { writer: 'mallory', reason: 'can-migrate' },
    ]);
    expect(mallory.of('eject')).toHaveLength(1);
    expect(h.commits).toEqual([]);
    expect(h.rows).toEqual([]);
    expect(h.relay.room('r')).toMatchObject({ seq: 0, empty: true });
    expect(alice.of('env')).toEqual([]);
    alice.send(alice.root({ seed: true, schemaVersion: 1 }));
    expect(asked.at(-1)).toEqual([
      { writer: 'alice' },
      'r',
      { from: 0, to: 1, seed: true },
    ]);
    expect(alice.drops()).toEqual([]);
    expect(h.commits.map((e) => e.origin)).toEqual(['tab-a']);
    const carol = h.open('carol', 'tab-c');
    carol.hello({ schemaVersion: 1 });
    expect(carol.welcome()?.schemaVersion).toBe(1);
  });

  it.each(['writer', 'connection'] as const)(
    'with ejection %s a denied seed leaves no trace in a room with another member, and the next seed is let in',
    (ejection) => {
      const asked: unknown[] = [];
      const h = rig({
        ejection,
        policy: {
          canMigrate: (ctx, _r, change) => {
            asked.push({ writer: ctx.writer, ...change });
            return ctx.writer !== 'mallory';
          },
        },
      });
      const alice = h.open('alice', 'tab-a');
      alice.hello({ schemaVersion: 2 });
      const mallory = h.open('mallory', 'tab-m');
      mallory.hello();
      const top = Number.MAX_SAFE_INTEGER;
      mallory.send(mallory.root({ seed: true, schemaVersion: top }));
      expect(mallory.of('eject')).toHaveLength(1);
      expect(h.relay.room('r')).toMatchObject({
        seq: 0,
        empty: true,
        members: 1,
        journal: 0,
      });
      expect(h.rows).toEqual([]);
      alice.send(alice.root({ seed: true, schemaVersion: 2 }));
      expect(alice.of('env')).toHaveLength(1);
      const carol = h.open('carol', 'tab-c');
      carol.hello({ schemaVersion: 2 });
      expect(carol.welcome()).toMatchObject({
        schemaVersion: 2,
        empty: false,
        wm: { 'tab-a': 1 },
      });
      expect(asked).toEqual([
        { writer: 'mallory', from: 0, to: top, seed: true },
        { writer: 'alice', from: 0, to: 2, seed: true },
      ]);
    },
  );

  it('a granted seed above the room version raises it in the same generation, asked once', () => {
    const asked: unknown[][] = [];
    const h = rig({
      policy: { canMigrate: (...a) => asked.push(a) > 0 },
    });
    const a = h.open('a');
    a.hello();
    const instance = h.relay.room('r')?.instance;
    a.send(a.root({ seed: true, schemaVersion: 2 }));
    expect(asked).toEqual([
      [{ writer: 'a' }, 'r', { from: 0, to: 2, seed: true }],
    ]);
    expect(h.violations).toEqual([]);
    expect(h.relay.room('r')).toMatchObject({ instance, empty: false });
    const b = h.open('b');
    b.hello({ schemaVersion: 2 });
    expect(b.welcome()?.schemaVersion).toBe(2);
  });
});

describe('a migration carries the document', () => {
  it('a write above the room version without the root write is ejected and cuts nothing', () => {
    const h = rig({
      policy: {
        canWrite: (ctx, path) => ctx.writer === 'owner' || path[0] === 'notes',
      },
    });
    const owner = h.open('owner');
    owner.hello();
    owner.seed();
    const before = h.relay.room('r');
    const w = h.open('w');
    w.hello();
    w.send(
      w.env({
        schemaVersion: 1,
        ops: [
          { kind: 'set', path: ['notes', 'n'], next: 1, cites: [], epoch: 0 },
        ],
      }),
    );
    expect(h.violations).toEqual([
      { writer: 'w', reason: 'can-migrate', detail: 'unrooted' },
    ]);
    expect(h.commits).toHaveLength(1);
    expect(h.rows).toEqual([]);
    expect(h.relay.room('r')).toMatchObject({
      seq: before?.seq,
      instance: before?.instance,
    });
    const late = h.open('late');
    late.hello({ schemaVersion: 0 });
    expect(late.welcome()).toMatchObject({
      instance: before?.instance,
      schemaVersion: 0,
    });
  });
});

const mulberry = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

type SweepConn = {
  readonly writer: string;
  readonly origin: string;
  readonly c: ReturnType<ReturnType<typeof createRelay>['connect']>;
  live: boolean;
  seated: boolean;
};

function sweep(seed: number, gated: boolean, steps = 400) {
  const r = mulberry(seed);
  const canJoin = readmeGate();
  const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)];
  const faults: string[] = [];
  const reached: Record<string, number> = {};
  const hit = (k: string) => void (reached[k] = (reached[k] ?? 0) + 1);
  const holder = new Map<string, SweepConn>();
  const lineageWriters = new Map<string, Map<string, string>>();
  const held = new Map<string, Map<string, number>>();
  let sending: SweepConn | null = null;
  let saved: Record<string, unknown> | undefined;
  let lineage = '';
  let granted = false;
  const keep = (s: Parameters<NonNullable<RelayOptions['onRow']>>[2]) => {
    const { checkpoint, ...rest } = s;
    lineage = s.generation.lineage;
    saved = structuredClone({ ...rest, registers: checkpoint() });
  };
  const options: RelayOptions = {
    ejection: 'connection',
    ...(gated ? { canJoin } : {}),
    policy: {
      canMigrate: (ctx) => (granted = ctx.writer === 'deploy'),
    },
    onRow: (_r, _row, s) => keep(s),
    onCommit: (_r, env, s) => {
      keep(s);
      if (holder.get(env.origin) !== sending)
        faults.push(`seat: ${env.origin}@${env.version} not from its seat`);
      if (env.origin !== sending?.origin)
        faults.push(`origin: ${env.origin}@${env.version} from another seat`);
      const by = lineageWriters.get(lineage) ?? new Map<string, string>();
      lineageWriters.set(lineage, by);
      if (gated && (by.get(env.origin) ?? env.writer) !== env.writer)
        faults.push(`writer: ${env.origin} has two writers in a lineage`);
      by.set(env.origin, env.writer);
      const mine = held.get(lineage) ?? new Map<string, number>();
      held.set(lineage, mine);
      mine.set(`${env.origin}#${env.version}`, env.hlc.p);
    },
  };
  let relay = createRelay(options);

  type Member = {
    readonly writer: string;
    readonly origin: string;
    conn: SweepConn | null;
    version: number;
    instance: string;
    seq: number;
    schema: number;
    empty: boolean;
    readonly pending: Map<number, OpEnvelope>;
  };
  const honest: Member[] = ['a', 'b', 'c', 'deploy'].map((w) => ({
    writer: w,
    origin: w,
    conn: null,
    version: 0,
    instance: '',
    seq: 0,
    schema: 0,
    empty: true,
    pending: new Map(),
  }));
  const hostile: SweepConn[] = [];

  const connect = (writer: string, origin: string, member?: Member) => {
    const box: { conn?: SweepConn } = {};
    const socket: RelaySocket = {
      send: (m) => box.conn && onMsg(box.conn, m, member),
      close: () => {
        if (box.conn) box.conn.live = false;
      },
    };
    const conn: SweepConn = {
      writer,
      origin,
      live: true,
      seated: false,
      c: relay.connect(socket, { writer }),
    };
    box.conn = conn;
    return conn;
  };
  const unseat = (conn: SweepConn) => {
    conn.seated = false;
    if (holder.get(conn.origin) === conn) holder.delete(conn.origin);
  };
  const deliver = (conn: SweepConn, msg: ClientMsg) => {
    if (!conn.live) return;
    const was = sending;
    sending = conn;
    try {
      conn.c.receive(msg);
    } finally {
      sending = was;
    }
  };
  let rid = 0;
  const hello = (conn: SweepConn, m?: Member) =>
    deliver(conn, {
      t: 'hello',
      room: 'r',
      origin: conn.origin,
      proto: MESH_PROTO_VERSION,
      policyVersion: 0,
      rid: ++rid,
      ...(m?.instance ? { instance: m.instance, seq: m.seq } : {}),
    });

  const onMsg = (conn: SweepConn, msg: ServerMsg, m?: Member) => {
    if (msg.t === 'welcome') {
      conn.seated = true;
      holder.set(conn.origin, conn);
      if (!m) return;
      if (msg.instance !== m.instance) m.pending.clear();
      m.instance = msg.instance;
      m.seq = msg.seq;
      m.schema = msg.schemaVersion;
      m.empty = msg.empty;
      return;
    }
    if (msg.t === 'reject') {
      if (msg.reason === 'displaced') {
        hit('displaced');
        if (m && sending && sending.writer !== conn.writer) {
          hit('honest: displaced by another writer');
          if (gated)
            faults.push(`displaced: ${conn.writer} by ${sending.writer}`);
        }
        unseat(conn);
        conn.live = false;
      } else if (!m) {
        if (msg.reason === 'unauthorized') hit('hostile: refused');
      } else if (gated) faults.push(`reject ${msg.reason} to ${m.writer}`);
      return;
    }
    if (msg.t === 'eject') {
      unseat(conn);
      conn.live = false;
      if (!m) hit(`hostile: ejected ${msg.reason}`);
      else if (gated) faults.push(`eject ${msg.reason} of ${m.writer}`);
      return;
    }
    if (!m) return;
    if (msg.t === 'env') {
      m.seq = Math.max(m.seq, msg.env.seq);
      // an echo lost in transit leaves the write pending, so a resend is its duplicate
      if (msg.env.origin === m.origin && r() < 0.7)
        m.pending.delete(msg.env.version);
      return;
    }
    if (msg.t === 'drop' && msg.origin === m.origin) {
      if (msg.reason === 'duplicate') {
        hit('honest: duplicate');
        const own = m.pending.get(msg.version);
        const at = held.get(lineage)?.get(`${m.origin}#${msg.version}`);
        if (gated && (!own || at !== own.hlc.p))
          faults.push(`duplicate: ${m.origin}@${msg.version} not its own`);
      }
      m.pending.delete(msg.version);
    }
  };

  const envelope = (m: Member, over: Partial<OpEnvelope> = {}): OpEnvelope => {
    m.version++;
    return {
      proto: MESH_PROTO_VERSION,
      instance: m.instance,
      origin: m.origin,
      writer: m.writer,
      version: m.version,
      hlc: { p: seed * 1_000_000 + m.version * 10 + honest.indexOf(m), l: 0 },
      policyVersion: 0,
      ops: [
        {
          kind: 'set',
          path: ['k', `${m.origin}-${m.version}`],
          next: m.version,
          cites: [],
          epoch: 0,
        },
      ],
      ...over,
    };
  };
  const rootOp = {
    kind: 'set',
    path: [],
    next: { k: {} },
    cites: [],
    epoch: 0,
  } as const;
  const send = (conn: SweepConn, env: OpEnvelope) =>
    deliver(conn, { t: 'env', room: 'r', env });
  const write = (m: Member, over: Partial<OpEnvelope> = {}) => {
    if (!m.conn?.seated || !m.conn.live) return;
    const env = envelope(m, m.empty ? { seed: true, ops: [rootOp] } : over);
    m.pending.set(env.version, env);
    send(m.conn, env);
  };
  const resend = (m: Member) => {
    if (!m.conn?.seated) return;
    for (const v of [...m.pending.keys()].sort((x, y) => x - y)) {
      const env = m.pending.get(v);
      if (env && env.instance === m.instance) send(m.conn, env);
    }
  };
  const join = (m: Member) => {
    m.conn = connect(m.writer, m.origin, m);
    hello(m.conn, m);
    resend(m);
  };
  const leave = (conn: SweepConn | null) => {
    if (!conn?.live) return;
    conn.live = false;
    unseat(conn);
    conn.c.disconnect();
  };

  const roomNow = () => ({
    instance: relay.room('r')?.instance,
    written: relay.room('r')?.empty === false,
    schema: (saved?.['schemaVersion'] as number | undefined) ?? 0,
  });

  for (const m of honest) join(m);
  for (let step = 0; step < steps; step++) {
    const before = roomNow();
    granted = false;
    let hostCut = false;
    const m = pick(honest);
    const act = r();
    if (act < 0.12) {
      if (!m.conn?.live) join(m);
    } else if (act < 0.4) write(m);
    else if (act < 0.46) resend(m);
    else if (act < 0.52) leave(m.conn);
    else if (act < 0.56 && m.conn?.seated) {
      hit('overlap');
      const old = m.conn;
      join(m);
      const env = envelope(m);
      m.pending.set(env.version, env);
      old.live = true;
      send(old, env);
      old.live = false;
      old.c.disconnect();
    } else if (act < 0.6) {
      const d = honest[3];
      if (d.conn?.seated && !d.empty) {
        hit('deploy: migration');
        write(d, { schemaVersion: d.schema + 1, ops: [rootOp] });
      }
    } else if (act < 0.68) {
      const target = pick(honest.slice(0, 3));
      const conn = connect('mallory', target.origin);
      const free = !target.conn?.seated;
      hello(conn);
      hit(
        free
          ? 'hostile: hello under a free origin'
          : 'hostile: hello under a held origin',
      );
      if (conn.seated) {
        hit("hostile: seated under a member's origin");
        send(conn, envelope({ ...target, writer: 'mallory' }));
      }
      hostile.push(conn);
    } else if (act < 0.76) {
      let own = hostile.find((c) => c.live && c.seated && c.origin === 'm');
      if (!own) {
        own = connect('mallory', 'm');
        hello(own);
        hostile.push(own);
      }
      const inst = (own && relay.room('r')?.instance) ?? '';
      const fake: Member = {
        writer: 'mallory',
        origin: 'm',
        conn: own,
        version: Math.floor(r() * 1e6),
        instance: inst,
        seq: 0,
        schema: 0,
        empty: false,
        pending: new Map(),
      };
      const kind = r();
      if (relay.room('r')?.empty) {
        hit('hostile: seed above the room version');
        send(
          own,
          envelope(fake, {
            seed: true,
            schemaVersion: before.schema + 1,
            ops: [rootOp],
          }),
        );
      } else if (kind < 0.3) send(own, envelope(fake));
      else if (kind < 0.5) {
        hit('hostile: another writer named');
        send(own, envelope(fake, { writer: pick(honest).writer }));
      } else if (kind < 0.75) {
        hit("hostile: under another member's origin");
        const target = pick(honest);
        send(
          own,
          envelope(
            { ...target, writer: 'mallory', instance: inst },
            { writer: 'mallory' },
          ),
        );
      } else {
        hit('hostile: migration');
        send(
          own,
          envelope(fake, { schemaVersion: before.schema + 1, ops: [rootOp] }),
        );
      }
    } else if (act < 0.8) {
      for (const c of hostile) leave(c);
      hostile.length = 0;
    } else if (act < 0.84) {
      if (relay.room('r') && !relay.room('r')?.empty) {
        hostCut = relay.cut('r', {
          reason: 'migration',
          seed: [
            {
              path: [],
              siblings: [
                {
                  kind: 'set',
                  value: { k: {} },
                  origin: 'host',
                  hlc: { p: step, l: 0 },
                } as never,
              ],
              water: {},
            },
          ],
        });
        if (hostCut) hit('host cut');
      }
    } else if (act < 0.88 && saved) {
      hit('restart');
      for (const x of honest) x.conn = null;
      hostile.length = 0;
      holder.clear();
      relay = createRelay(options);
      relay.hydrate('r', structuredClone(saved) as never);
    } else if (m.conn?.live) resend(m);
    const after = roomNow();
    if (after.schema !== before.schema && !granted)
      faults.push(
        `step ${step}: schema ${before.schema} -> ${after.schema} not granted`,
      );
    if (
      before.instance !== undefined &&
      before.written &&
      after.instance !== before.instance &&
      !granted &&
      !hostCut
    )
      faults.push(`step ${step}: instance changed, not granted`);
    if (granted) hit('granted');
  }
  return { faults, reached };
}

const seeds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

describe('a random schedule of honest members and one hostile member, with a host that binds each origin to its first writer', () => {
  const total: Record<string, number> = {};
  it.each(seeds)('seed %i keeps every check', { timeout: 60_000 }, (seed) => {
    const { faults, reached } = sweep(seed, true);
    for (const [k, n] of Object.entries(reached))
      total[k] = (total[k] ?? 0) + n;
    expect(faults).toEqual([]);
  });
  it('reached every hostile act', () => {
    for (const k of [
      'hostile: hello under a held origin',
      'hostile: hello under a free origin',
      'hostile: refused',
      "hostile: under another member's origin",
      'hostile: ejected origin-mismatch',
      'hostile: another writer named',
      'hostile: migration',
      'hostile: seed above the room version',
      'deploy: migration',
      'granted',
      'overlap',
      'displaced',
      'host cut',
      'restart',
      'honest: duplicate',
    ])
      expect(total[k] ?? 0, k).toBeGreaterThan(0);
    expect(total["hostile: seated under a member's origin"] ?? 0).toBe(0);
  });
});

describe('the same schedule on a relay without canJoin', () => {
  const total: Record<string, number> = {};
  it.each(seeds)(
    'seed %i admits nothing from outside its seat and migrates only when granted',
    { timeout: 60_000 },
    (seed) => {
      const { faults, reached } = sweep(seed, false);
      for (const [k, n] of Object.entries(reached))
        total[k] = (total[k] ?? 0) + n;
      expect(faults).toEqual([]);
    },
  );
  it('reached a seat taken under a member origin and an envelope under another origin', () => {
    for (const k of [
      "hostile: seated under a member's origin",
      'honest: displaced by another writer',
      "hostile: under another member's origin",
      'hostile: ejected origin-mismatch',
      'restart',
      'granted',
    ])
      expect(total[k] ?? 0, k).toBeGreaterThan(0);
  });
});
