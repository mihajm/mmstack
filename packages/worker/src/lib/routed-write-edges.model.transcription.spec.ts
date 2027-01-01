import {
  computed,
  Injector,
  isDevMode,
  signal,
  type WritableSignal,
} from '@angular/core';
import {
  createWatch,
  SIGNAL,
  type SignalNode,
} from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import {
  OP_PROTO_VERSION,
  validateEnvelope,
  type OpEnvelope,
} from '@mmstack/primitives/core';
import {
  createWorkerHost,
  PROTO_VERSION,
  serializeError,
  storeFrontierEquals,
  UNKNOWN_FRONTIER,
  type EnvelopeOf,
  type WorkerEnvelope,
  type WorkerPortLike,
} from '@mmstack/worker/host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { manualLink } from '../testing/harness';
import {
  connectWorker,
  WorkerCrashedError,
  WorkerWriteRefusedError,
  type ConnectWorkerOptions,
} from './connect-worker';
import { workerStore, type WorkerStoreRef } from './worker-store';

// The edges of a routed write on the real host and the real replica: what the owner answers and
// relays for each kind of arrival, what is left when taking an envelope raises on either side,
// several replicas on one connection, a peer of another protocol version, and a write that
// arrives from a connection that has dropped. Nothing moves between the two ends until a scenario
// delivers it, so each scenario decides the order of arrivals.
//
// A scenario listed in `RED` is one the code does not meet yet: it runs under `it.fails`, so the
// file is green while the defect stands and turns red when the defect is fixed. Fixing one means
// removing its name from `RED`.
//
// Every write has its own key, so a document shows which writes it holds. Every scenario ends with
// a check of what each client really posted: on one connection the versions of one origin rise,
// and none is posted twice.
//
// NON-COVERAGE: when a write is held or posted, the other outcomes of `write()` and the list of
// failed writes beyond who is listed, a value a replica cannot send, a checkpoint that cannot be
// loaded, a message lost on a live port, and an owner replaced by a new one.

const RED: ReadonlySet<string> = new Set<string>();

type Room = { cells: Record<string, number>; bad: Record<string, unknown> };
type Sync = EnvelopeOf<'store:sync'>;
type Replica = WorkerStoreRef<Room, true>;

const start = (): Room => ({ cells: {}, bad: {} });

const OTHER_VERSION = PROTO_VERSION + 1;

type Line = ReturnType<typeof manualLink> & {
  readonly posted: WorkerEnvelope[];
  readonly byHand: (m: WorkerEnvelope) => void;
  readonly closed: () => number;
};

/** One connection. `posted` is what the client itself sent; `byHand` adds a message of the spec's. */
function line(): Line {
  const link = manualLink();
  const byHand = link.client.postMessage;
  const posted: WorkerEnvelope[] = [];
  let closed = 0;
  link.client.postMessage = (m) => {
    byHand(m);
    posted.push(structuredClone(m) as WorkerEnvelope);
  };
  link.client.close = () => void closed++;
  const l: Line = {
    ...link,
    posted,
    byHand: (m) => byHand(m),
    closed: () => closed,
  };
  lines.push(l);
  return l;
}

let lines: Line[] = [];
let hosts: { dispose(): void }[] = [];

const task = () => new Promise<void>((r) => setTimeout(r));

const microtasks = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** Delivers what is queued, oldest first and upstream first, until nothing moves. */
async function settle(...on: readonly Line[]): Promise<void> {
  await task();
  for (let guard = 0; guard < 200; guard++) {
    let moved = false;
    for (const l of on)
      for (const dir of ['up', 'down'] as const)
        if (l.deliver(dir)) {
          moved = true;
          await task();
        }
    if (!moved) return;
  }
  throw new Error('settle: messages keep coming');
}

function owner(room: WritableSignal<Room> = signal(start())) {
  const host = createWorkerHost({
    stores: { room },
    published: {
      size: computed(() => ({ cells: Object.keys(room().cells).length })),
    },
    tasks: { double: (n: number) => n * 2 },
  });
  hosts.push(host);
  return { host, room };
}

type Host = { connect(port: WorkerPortLike): unknown };

/** A client whose n-th connection goes to `to(n)`, or to nobody: then the spec plays the host. */
function client(to: (n: number) => Host | null, opt?: ConnectWorkerOptions) {
  const injector = TestBed.inject(Injector);
  const own: Line[] = [];
  const worker = connectWorker(
    () => {
      const l = line();
      to(own.push(l) - 1)?.connect(l.host);
      return l.client;
    },
    { injector, ...opt },
  );
  return {
    worker,
    lines: own,
    line: () => own[own.length - 1],
    replica: (): Replica => workerStore<Room>(worker, 'room', { injector }),
  };
}

async function live(host: Host) {
  const c = client(() => host);
  const replica = c.replica();
  await settle(c.line());
  expect(replica.status()).toBe('resolved');
  return { ...c, replica };
}

type Told = { state: 'pending' | 'resolved' | 'rejected'; error?: unknown };

/** What a promise has told so far. */
function follow(promise: Promise<unknown>): Told {
  const told: Told = { state: 'pending' };
  promise.then(
    () => (told.state = 'resolved'),
    (error: unknown) => {
      told.state = 'rejected';
      told.error = error;
    },
  );
  return told;
}

const setCell = (key: string) => (d: Replica['store']) =>
  d.cells.update((c) => ({ ...c, [key]: 1 }));

/** A write the owner's door refuses: its path holds a control character. */
const setBad = (key: string) => (d: Replica['store']) =>
  d.bad.update((b) => ({ ...b, [`${key}\u0001`]: 1 }));

const ownerCell = (room: WritableSignal<Room>, key: string): void =>
  room.update((d) => ({ ...d, cells: { ...d.cells, [key]: 1 } }));

const isSync = (m: WorkerEnvelope | undefined): m is Sync =>
  m?.type === 'store:sync';

/** The next message going up, which has to be a write; it stays queued. */
function nextWrite(l: Line): OpEnvelope {
  const msg = l.up[0];
  if (!isSync(msg)) throw new Error(`expected a write, got ${msg?.type}`);
  return msg.env;
}

/** Makes the replica emit a real write and takes it off the port before it arrives. */
function takenOff(c: { replica: Replica; line: () => Line }, key: string) {
  follow(c.replica.write(setCell(key)));
  const env = nextWrite(c.line());
  c.line().up.shift();
  return env;
}

const types = (queue: readonly WorkerEnvelope[]) => queue.map((m) => m.type);

const answerTo = (env: OpEnvelope, refused?: string) => ({
  type: 'store:answer',
  store: 'room',
  origin: env.origin,
  version: env.version,
  ...(refused === undefined ? {} : { refused }),
});

/** The message of what `f` raised, or null. */
const attempt = (f: () => void): string | null => {
  try {
    f();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
};

const expectSame = (
  o: ReturnType<typeof owner>,
  ...replicas: readonly Replica[]
): void => {
  for (const r of replicas) {
    expect(r.status()).toBe('resolved');
    expect(r.value()).toEqual(o.room());
    expect(storeFrontierEquals(o.host.frontiers.room(), r.applied())).toBe(
      true,
    );
  }
};

const expectRehydrating = (r: Replica, l: Line): void => {
  expect(r.applied()).toEqual(UNKNOWN_FRONTIER);
  expect(r.status()).toBe('reloading');
  expect(types(l.up)).toEqual(['store:subscribe']);
};

function expectPostedInOrder(): void {
  for (const l of lines) {
    const last = new Map<string, number>();
    for (const m of l.posted) {
      if (!isSync(m)) continue;
      expect(m.env.version).toBeGreaterThan(last.get(m.env.origin) ?? 0);
      last.set(m.env.origin, m.env.version);
    }
  }
}

function scenario(name: string, body: () => Promise<void>): void {
  (RED.has(name) ? it.fails : it)(name, async () => {
    await body();
    expectPostedInOrder();
  });
}

let logged: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  lines = [];
  hosts = [];
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  for (const host of hosts) host.dispose();
  vi.restoreAllMocks();
});

describe('the owner answers each write once', () => {
  scenario(
    'a good write is answered once on its own port, ahead of the relay to every subscriber',
    async () => {
      const o = owner();
      const a = await live(o.host);
      const b = await live(o.host);
      const idle = client(() => o.host);
      await settle(idle.line());
      const write = follow(a.replica.write(setCell('w1')));
      const env = nextWrite(a.line());
      a.line().deliver('up');
      expect(a.line().down).toEqual([
        answerTo(env),
        { type: 'store:sync', store: 'room', env },
      ]);
      expect(b.line().down).toEqual([
        { type: 'store:sync', store: 'room', env },
      ]);
      expect(idle.line().down).toEqual([]);
      expect(o.room().cells).toEqual({ w1: 1 });
      await settle(a.line(), b.line());
      expect(write.state).toBe('resolved');
      expectSame(o, a.replica, b.replica);
    },
  );

  scenario(
    'an owner write that was pending does not come between the answer and the relay of the client write',
    async () => {
      const o = owner();
      const a = await live(o.host);
      follow(a.replica.write(setCell('w1')));
      const env = nextWrite(a.line());
      ownerCell(o.room, 'o1');
      a.line().deliver('up');
      const { down } = a.line();
      const answers = down.filter((m) => m.type === 'store:answer');
      expect(answers).toEqual([answerTo(env)]);
      const relays = down.filter(isSync).map((m) => m.env.origin);
      expect(relays).toEqual([`${o.host.hostId}:room`, env.origin]);
      const relay = down.findIndex(
        (m) => isSync(m) && m.env.origin === env.origin,
      );
      expect(relay).toBe(down.indexOf(answers[0]) + 1);
      await settle(a.line());
      expect(o.room().cells).toEqual({ w1: 1, o1: 1 });
      expectSame(o, a.replica);
    },
  );

  scenario(
    'a refused write is answered once with the reason and relayed to nobody',
    async () => {
      const o = owner();
      const a = await live(o.host);
      const b = await live(o.host);
      follow(a.replica.write(setBad('x1')));
      const env = nextWrite(a.line());
      expect(validateEnvelope(env)).toBe('path-control');
      a.line().deliver('up');
      expect(a.line().down).toEqual([answerTo(env, 'path-control')]);
      expect(b.line().down).toEqual([]);
      expect(o.room()).toEqual(start());
    },
  );
});

describe('the reason of a refusal', () => {
  /** Posts what `change` makes of a real write that never arrived, and hands over what came back. */
  async function posted(
    change: (msg: Sync, o: ReturnType<typeof owner>) => WorkerEnvelope,
  ) {
    const o = owner();
    const a = await live(o.host);
    const b = await live(o.host);
    const env = takenOff(a, 'w1');
    expect(validateEnvelope(env)).toBe(null);
    const before = o.host.frontiers.room();
    const msg = change({ type: 'store:sync', store: 'room', env }, o);
    a.line().byHand(msg);
    const raised = attempt(() => a.line().deliver('up'));
    // whatever came in, the owner holds nothing of it and nobody else hears of it
    const untouched = () => {
      expect(o.room()).toEqual(start());
      expect(o.host.frontiers.room()).toEqual(before);
      expect(b.line().down).toEqual([]);
    };
    return { env, msg, raised, down: a.line().down, untouched };
  }

  scenario(
    "a store the host does not have is refused with 'store'",
    async () => {
      const p = await posted((msg) => ({ ...msg, store: 'nowhere' }));
      expect(p.raised).toBe(null);
      expect(p.down).toEqual([
        { ...answerTo(p.env, 'store'), store: 'nowhere' },
      ]);
      p.untouched();
    },
  );

  scenario("a published store is refused with 'store'", async () => {
    const p = await posted((msg) => ({ ...msg, store: 'size' }));
    expect(p.raised).toBe(null);
    expect(p.down).toEqual([{ ...answerTo(p.env, 'store'), store: 'size' }]);
    p.untouched();
  });

  scenario(
    "an envelope that names the owner's own origin is refused with 'origin'",
    async () => {
      const o = owner();
      const a = await live(o.host);
      const env = takenOff(a, 'w1');
      ownerCell(o.room, 'o1');
      o.host.flush();
      const own = a.line().down.shift();
      if (!isSync(own)) throw new Error('the owner write was not posted');
      const forged = { ...env, origin: own.env.origin, version: 9 };
      expect(validateEnvelope(forged)).toBe(null);
      a.line().byHand({ type: 'store:sync', store: 'room', env: forged });
      a.line().deliver('up');
      expect(a.line().down).toEqual([answerTo(forged, 'origin')]);
      expect(o.room().cells).toEqual({ o1: 1 });
    },
  );

  scenario("another op protocol is refused with 'proto'", async () => {
    const p = await posted((msg) => ({
      ...msg,
      env: { ...msg.env, proto: OP_PROTO_VERSION + 1 },
    }));
    expect(p.raised).toBe(null);
    expect(p.down).toEqual([answerTo(p.env, 'proto')]);
    p.untouched();
  });

  scenario(
    "a copy of a write the owner took is refused with 'order' and relayed to nobody",
    async () => {
      const o = owner();
      const a = await live(o.host);
      const b = await live(o.host);
      follow(a.replica.write(setCell('w1')));
      const env = structuredClone(nextWrite(a.line()));
      await settle(a.line(), b.line());
      const before = o.room();
      const frontier = o.host.frontiers.room();
      expect(before.cells).toEqual({ w1: 1 });
      a.line().byHand({ type: 'store:sync', store: 'room', env });
      a.line().deliver('up');
      expect(a.line().down).toEqual([answerTo(env, 'order')]);
      expect(b.line().down).toEqual([]);
      expect(o.room()).toBe(before);
      expect(o.host.frontiers.room()).toEqual(frontier);
    },
  );

  for (const version of [0, -1])
    scenario(`a version of ${version} is refused with 'order'`, async () => {
      const p = await posted((msg) => ({
        ...msg,
        env: { ...msg.env, version },
      }));
      expect(p.raised).toBe(null);
      expect(p.down).toEqual([answerTo({ ...p.env, version }, 'order')]);
      p.untouched();
    });

  const malformed: readonly (readonly [
    string,
    (env: OpEnvelope) => unknown,
  ])[] = [
    [
      'path-empty',
      (env) => ({
        ...env,
        ops: env.ops.map((op) => ({ ...op, path: ['bad', ''] })),
      }),
    ],
    ['dup-path', (env) => ({ ...env, ops: [...env.ops, ...env.ops] })],
    ['ops', (env) => ({ ...env, ops: undefined })],
  ];
  for (const [reason, change] of malformed)
    scenario(
      `a malformed envelope is refused with the validator's own reason: ${reason}`,
      async () => {
        const p = await posted((msg) => {
          const env = change(msg.env) as OpEnvelope;
          expect(validateEnvelope(env)).toBe(reason);
          return { ...msg, env };
        });
        expect(p.raised).toBe(null);
        expect(p.down).toEqual([answerTo(p.env, reason)]);
        p.untouched();
      },
    );

  const unanswerable: readonly (readonly [
    string,
    (env: OpEnvelope) => unknown,
  ])[] = [
    ['no envelope', () => undefined],
    ['an origin that is not a string', (env) => ({ ...env, origin: 5 })],
    ['a version that is not a number', (env) => ({ ...env, version: '1' })],
  ];
  for (const [what, change] of unanswerable)
    scenario(
      `a message with ${what} gets no answer and raises nothing`,
      async () => {
        const p = await posted((msg) => ({
          ...msg,
          env: change(msg.env) as OpEnvelope,
        }));
        expect(p.raised).toBe(null);
        expect(p.down).toEqual([]);
        p.untouched();
      },
    );
});

describe('the owner raises while it takes a write', () => {
  scenario(
    "the owner document raises before it is set: the write is refused with 'error' and the replica goes back to the owner's document",
    async () => {
      let armed = false;
      const o = owner(
        signal(start(), {
          equal: (x, y) => {
            if (armed) {
              armed = false;
              throw new Error('comparator raised');
            }
            return Object.is(x, y);
          },
        }),
      );
      const a = await live(o.host);
      const b = await live(o.host);
      const write = follow(a.replica.write(setCell('w1')));
      const env = nextWrite(a.line());
      armed = true;
      expect(attempt(() => a.line().deliver('up'))).toBe('comparator raised');
      expect(o.room()).toEqual(start());
      expect(o.host.frontiers.room().applied[env.origin]).toBe(undefined);
      expect(a.line().down).toEqual([answerTo(env, 'error')]);
      expect(b.line().down).toEqual([]);
      a.line().deliver('down');
      await microtasks();
      expect(write.state).toBe('rejected');
      expect(write.error).toBeInstanceOf(WorkerWriteRefusedError);
      expect(write.error).toHaveProperty('reason', 'error');
      expectRehydrating(a.replica, a.line());
      await settle(a.line(), b.line());
      expect(a.replica.value()).toEqual(start());
      expectSame(o, a.replica, b.replica);
    },
  );

  scenario(
    'the owner document raises after it was set: the write is taken, relayed and on both documents',
    async () => {
      const room = signal(start());
      const set = room.set.bind(room);
      let armed = false;
      room.set = (value) => {
        set(value);
        if (!armed) return;
        armed = false;
        throw new Error('setter raised');
      };
      const o = owner(room);
      const a = await live(o.host);
      const b = await live(o.host);
      const write = follow(a.replica.write(setCell('w1')));
      const env = nextWrite(a.line());
      armed = true;
      expect(attempt(() => a.line().deliver('up'))).toBe('setter raised');
      expect(o.room().cells).toEqual({ w1: 1 });
      expect(o.host.frontiers.room().applied[env.origin]).toEqual(env.hlc);
      expect(a.line().down[0]).toEqual(answerTo(env));
      expect(types(a.line().down)).toEqual(['store:answer', 'store:sync']);
      expect(types(b.line().down)).toEqual(['store:sync']);
      await settle(a.line(), b.line());
      expect(write.state).toBe('resolved');
      expectSame(o, a.replica, b.replica);
    },
  );

  scenario(
    'an owner write that cannot be cloned is pending: the client write is taken all the same',
    async () => {
      const o = owner();
      const a = await live(o.host);
      const b = await live(o.host);
      const write = follow(a.replica.write(setCell('w1')));
      const env = nextWrite(a.line());
      o.room.update((d) => ({ ...d, bad: { f: () => 1 } }));
      expect(() => structuredClone(o.room())).toThrow();
      expect(attempt(() => a.line().deliver('up'))).toContain('cannot be sent');
      expect(o.room().cells).toEqual({ w1: 1 });
      expect(o.host.frontiers.room().applied[env.origin]).toEqual(env.hlc);
      const answers = a.line().down.filter((m) => m.type === 'store:answer');
      expect(answers).toEqual([answerTo(env)]);
      // the others are told that the owner's own write cannot come, and still get the client's
      expect(b.line().down).toEqual([
        expect.objectContaining({ type: 'store:status', status: 'error' }),
        { type: 'store:sync', store: 'room', env },
      ]);
      while (a.line().down.length > 0) a.line().deliver('down');
      await microtasks();
      expect(write.state).toBe('resolved');
      expect(a.replica.value()?.cells).toEqual({ w1: 1 });
    },
  );
});

describe('the replica raises while it takes an owner write', () => {
  /** A live replica with one owner write waiting on its port. */
  async function arriving() {
    const o = owner();
    const a = await live(o.host);
    ownerCell(o.room, 'o1');
    await task();
    expect(types(a.line().down)).toEqual(['store:sync']);
    return { o, a };
  }

  async function recovers(w: Awaited<ReturnType<typeof arriving>>) {
    expect(w.a.replica.value()).toEqual(start());
    expectRehydrating(w.a.replica, w.a.line());
    await settle(w.a.line());
    expect(w.a.replica.value()?.cells).toEqual({ o1: 1 });
    expectSame(w.o, w.a.replica);
  }

  scenario(
    'an envelope that raises when it is read is not taken, and the replica rehydrates',
    async () => {
      const w = await arriving();
      const frame = w.a.line().down.shift() as Sync;
      const op = { ...frame.env.ops[0] };
      Object.defineProperty(op, 'next', {
        enumerable: true,
        get: () => {
          throw new Error('getter raised');
        },
      });
      const data = { ...frame, env: { ...frame.env, ops: [op] } };
      expect(attempt(() => w.a.line().client.onmessage?.({ data }))).toBe(
        'getter raised',
      );
      await recovers(w);
    },
  );

  scenario(
    'a document that raises before it is set does not take the envelope, and the replica rehydrates',
    async () => {
      const w = await arriving();
      const node = w.a.replica.value[SIGNAL] as SignalNode<unknown>;
      const equal = node.equal;
      node.equal = () => {
        node.equal = equal;
        throw new Error('comparator raised');
      };
      expect(attempt(() => w.a.line().deliver('down'))).toBe(
        'comparator raised',
      );
      expect(node.equal).toBe(equal);
      await recovers(w);
    },
  );

  scenario(
    'a document that raises after it was set has taken the envelope, and `applied` says so',
    async () => {
      const w = await arriving();
      const env = (w.a.line().down[0] as Sync).env;
      let armed = false;
      const watch = createWatch(
        () => void w.a.replica.value(),
        () => {
          if (!armed) return;
          armed = false;
          throw new Error('watcher raised');
        },
        false,
      );
      watch.run();
      armed = true;
      expect(attempt(() => w.a.line().deliver('down'))).toBe('watcher raised');
      watch.destroy();
      expect(w.a.replica.value()?.cells).toEqual({ o1: 1 });
      expect(w.a.replica.applied().applied[env.origin]).toEqual(env.hlc);
      expect(w.a.line().up).toEqual([]);
      expectSame(w.o, w.a.replica);
      ownerCell(w.o.room, 'o2');
      await settle(w.a.line());
      expect(w.a.replica.value()?.cells).toEqual({ o1: 1, o2: 1 });
      expectSame(w.o, w.a.replica);
    },
  );
});

describe('two replicas of one key on one connection', () => {
  async function pair() {
    const o = owner();
    const c = client(() => o.host);
    const first = c.replica();
    const second = c.replica();
    await settle(c.line());
    expectSame(o, first, second);
    return { o, first, second, line: c.line() };
  }

  const seen = (r: Replica) => ({
    value: r.value(),
    applied: r.applied(),
    status: r.status(),
    failed: r.failedWrites(),
  });

  scenario(
    'an answer settles the write of the replica it names and changes nothing in the other',
    async () => {
      const { o, first, second, line: l } = await pair();
      const one = follow(first.write(setCell('a1')));
      const two = follow(second.write(setCell('b1')));
      const [a, b] = l.up.filter(isSync).map((m) => m.env);
      // the same number under two origins
      expect([a.version, b.version]).toEqual([1, 1]);
      expect(a.origin).not.toBe(b.origin);
      l.deliver('up');
      const before = seen(second);
      expect(l.deliver('down')).toEqual(answerTo(a));
      await microtasks();
      expect(one.state).toBe('resolved');
      expect(two.state).toBe('pending');
      expect(seen(second)).toEqual(before);
      await settle(l);
      expect(two.state).toBe('resolved');
      expect(o.room().cells).toEqual({ a1: 1, b1: 1 });
      expectSame(o, first, second);
    },
  );

  scenario(
    "a refusal is listed by the writer only, and both replicas end on the owner's document",
    async () => {
      const { o, first, second, line: l } = await pair();
      setBad('x1')(first.store);
      await task();
      setCell('b1')(second.store);
      await task();
      const [bad, good] = l.up.filter(isSync).map((m) => m.env);
      expect(validateEnvelope(bad)).toBe('path-control');
      expect(validateEnvelope(good)).toBe(null);
      expect([bad.version, good.version]).toEqual([1, 1]);
      await settle(l);
      expect(first.failedWrites()).toEqual([
        {
          version: 1,
          outcome: 'refused',
          error: expect.any(WorkerWriteRefusedError),
        },
      ]);
      expect(second.failedWrites()).toEqual([]);
      expect(o.room()).toEqual({ cells: { b1: 1 }, bad: {} });
      expectSame(o, first, second);
    },
  );

  scenario(
    'a checkpoint that one of them asked for is taken by both',
    async () => {
      const { o, first, second, line: l } = await pair();
      ownerCell(o.room, 'o1');
      await task();
      // without the owner's envelope only the checkpoint can show the write
      expect(l.down.splice(0)).toHaveLength(1);
      const asked = l.posted.filter((m) => m.type === 'store:subscribe');
      expect(asked).toHaveLength(2);
      l.byHand(asked[0]);
      l.deliver('up');
      expect(types(l.down)).toEqual(['store:checkpoint']);
      l.deliver('down');
      expect(first.value()?.cells).toEqual({ o1: 1 });
      expect(second.value()?.cells).toEqual({ o1: 1 });
      expectSame(o, first, second);
    },
  );
});

const bothVersions = (message: string): void => {
  expect(message).toMatch(new RegExp(`\\b${PROTO_VERSION}\\b`));
  expect(message).toMatch(new RegExp(`\\b${OTHER_VERSION}\\b`));
};

describe('a host that meets another protocol version', () => {
  scenario(
    'the host posts one fatal with both versions, answers nothing more on that connection, and serves the next one',
    async () => {
      const o = owner();
      const l = line();
      o.host.connect(l.host);
      const hello = (proto: number) =>
        l.byHand({ type: 'hello', proto, clientId: 'other' });
      hello(OTHER_VERSION);
      l.deliver('up');
      expect(types(l.down)).toEqual(['fatal']);
      bothVersions((l.down[0] as EnvelopeOf<'fatal'>).error.message);
      expect(logged).toHaveBeenCalledTimes(1);

      const good = await live(o.host);
      const env = takenOff(good, 'w1');
      l.byHand({ type: 'store:subscribe', store: 'room', clientId: 'other' });
      l.byHand({ type: 'store:sync', store: 'room', env });
      l.byHand({ type: 'task:run', runId: 1, task: 'double', input: 2 });
      hello(OTHER_VERSION);
      hello(PROTO_VERSION);
      while (l.deliver('up')) await task();
      expect(types(l.down)).toEqual(['fatal']);
      expect(o.room()).toEqual(start());
      expect(logged).toHaveBeenCalledTimes(1);

      ownerCell(o.room, 'o1');
      await settle(good.line());
      expect(types(l.down)).toEqual(['fatal']);
      expect(good.replica.value()?.cells['o1']).toBe(1);
    },
  );
});

describe('a client that meets another protocol version', () => {
  const ready = (proto: number): WorkerEnvelope => ({
    type: 'ready',
    proto,
    hostId: 'by-hand',
    stores: ['room'],
    published: [],
    tasks: ['double'],
  });

  /** Posts `msg` as the host of `l` and delivers it. */
  const answer = (l: Line, msg: WorkerEnvelope): void => {
    l.host.postMessage(msg);
    while (l.deliver('down'));
  };

  type Client = ReturnType<typeof client>;

  /** The connection has ended, by itself nothing starts it again, and a new task hears why. */
  async function expectEnded(c: Client, spawned: number) {
    const l = c.lines[spawned - 1];
    expect(c.worker.connected()).toBe(false);
    expect(l.closed()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.lines).toHaveLength(spawned);
    const asked = follow(c.worker.runTask('double', 1));
    await microtasks();
    expect(asked.state).toBe('rejected');
    expect(asked.error).toBeInstanceOf(WorkerCrashedError);
    return (asked.error as Error).message;
  }

  /** One more connection, to a real host, and everything works again. */
  async function expectRestarts(c: Client, spawned: number) {
    c.worker.restart();
    expect(c.lines).toHaveLength(spawned + 1);
    vi.useRealTimers();
    await settle(c.line());
    expect(c.worker.connected()).toBe(true);
    const asked = follow(c.worker.runTask('double', 21));
    await settle(c.line());
    expect(asked.state).toBe('resolved');
  }

  const fakeTimers = () =>
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  for (const restart of ['auto', 'manual'] as const)
    scenario(
      `restart '${restart}': a ready of another version ends the connection until restart() is called`,
      async () => {
        const o = owner();
        const errors: unknown[] = [];
        fakeTimers();
        const c = client((n) => (n === 0 ? null : o.host), {
          restart,
          onError: (e) => errors.push(e),
        });
        const pending = follow(c.worker.runTask('double', 1));
        answer(c.line(), ready(OTHER_VERSION));
        await microtasks();
        expect(pending.state).toBe('rejected');
        expect(pending.error).toBeInstanceOf(WorkerCrashedError);
        const message = await expectEnded(c, 1);
        bothVersions(message);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toBeInstanceOf(WorkerCrashedError);
        expect((errors[0] as Error).message).toBe(message);
        expect(logged).not.toHaveBeenCalled();
        await expectRestarts(c, 1);
        expect(errors).toHaveLength(1);
      },
    );

  scenario(
    'without onError a ready of another version is logged once',
    async () => {
      fakeTimers();
      const c = client(() => null);
      answer(c.line(), ready(OTHER_VERSION));
      bothVersions(await expectEnded(c, 1));
      expect(logged).toHaveBeenCalledTimes(1);
    },
  );

  scenario(
    'onError hears of another version once the connection has ended, so it can call restart()',
    async () => {
      const o = owner();
      const heard: { connected: boolean; closed: number }[] = [];
      const c = client((n) => (n === 0 ? null : o.host), {
        onError: () => {
          heard.push({
            connected: c.worker.connected(),
            closed: c.lines[0].closed(),
          });
          c.worker.restart();
        },
      });
      answer(c.lines[0], ready(OTHER_VERSION));
      expect(heard).toEqual([{ connected: false, closed: 1 }]);
      expect(c.lines).toHaveLength(2);
      await settle(c.line());
      expect(c.worker.connected()).toBe(true);
      expect(heard).toHaveLength(1);
    },
  );

  scenario(
    'another version on a port that restart() opened ends it the same way, and a later ready on that port does not connect',
    async () => {
      const o = owner();
      const errors: unknown[] = [];
      const c = client((n) => (n === 1 ? null : o.host), {
        onError: (e) => errors.push(e),
      });
      await settle(c.line());
      expect(c.worker.connected()).toBe(true);
      fakeTimers();
      c.worker.restart();
      expect(c.lines).toHaveLength(2);
      answer(c.lines[1], ready(OTHER_VERSION));
      bothVersions(await expectEnded(c, 2));
      expect(errors).toHaveLength(1);
      answer(c.lines[1], ready(PROTO_VERSION));
      expect(c.worker.connected()).toBe(false);
      await expectRestarts(c, 2);
      expect(errors).toHaveLength(1);
    },
  );

  scenario(
    "a fatal before ready ends the connection with the host's message",
    async () => {
      const o = owner();
      const errors: unknown[] = [];
      fakeTimers();
      const c = client((n) => (n === 0 ? null : o.host), {
        onError: (e) => errors.push(e),
      });
      const text = 'this host cannot serve you';
      answer(c.line(), {
        type: 'fatal',
        error: serializeError(new Error(text)),
      });
      expect(await expectEnded(c, 1)).toContain(text);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(WorkerCrashedError);
      expect((errors[0] as Error).message).toContain(text);
      answer(c.lines[0], ready(PROTO_VERSION));
      expect(c.worker.connected()).toBe(false);
      await expectRestarts(c, 1);
    },
  );

  scenario(
    'a real host that reads another version in the hello ends the connection of a real client',
    async () => {
      const o = owner();
      const errors: unknown[] = [];
      fakeTimers();
      const c = client(() => o.host, { onError: (e) => errors.push(e) });
      const hello = c.line().up[0] as EnvelopeOf<'hello'>;
      hello.proto = OTHER_VERSION;
      c.line().deliver('up');
      while (c.line().deliver('down'));
      bothVersions(await expectEnded(c, 1));
      expect(errors).toHaveLength(1);
      await expectRestarts(c, 1);
    },
  );

  scenario(
    'a fatal after ready is a host that hangs up: the connection ends and nothing respawns',
    async () => {
      const o = owner();
      const c = client(() => o.host);
      const replica = c.replica();
      await settle(c.line());
      answer(c.line(), {
        type: 'fatal',
        error: serializeError(new Error('late')),
      });
      expect(c.worker.connected()).toBe(false);
      expect(c.line().closed()).toBe(1);
      expect(c.lines).toHaveLength(1);
      expect(replica.applied()).toEqual(UNKNOWN_FRONTIER);
      c.worker.restart();
      await settle(c.line());
      expectSame(o, replica);
    },
  );

  scenario('the same version on both ends connects', async () => {
    const o = owner();
    const errors: unknown[] = [];
    const c = client(() => o.host, { onError: (e) => errors.push(e) });
    expect(c.line().up[0]).toMatchObject({
      type: 'hello',
      proto: PROTO_VERSION,
    });
    c.line().deliver('up');
    expect(c.line().down[0]).toMatchObject({
      type: 'ready',
      proto: PROTO_VERSION,
    });
    c.line().deliver('down');
    expect(c.worker.connected()).toBe(true);
    expect(errors).toEqual([]);
    expect(logged).not.toHaveBeenCalled();
    expect(c.line().closed()).toBe(0);
  });
});

describe('a write that arrives from a connection that has dropped', () => {
  /** Write 1 is still on its way when the connection drops; the replica is live on the next one. */
  async function dropped() {
    const o = owner();
    const a = await live(o.host);
    const lost = follow(a.replica.write(setCell('w1')));
    const old = a.line();
    const env = nextWrite(old);
    a.worker.restart();
    await microtasks();
    expect(lost.state).toBe('rejected');
    await settle(a.line());
    expect(a.lines).toHaveLength(2);
    expect(o.room()).toEqual(start());
    expectSame(o, a.replica);
    return { o, a, old, env };
  }

  scenario(
    "below the owner's number it is answered 'order' on its own port and changes nothing",
    async () => {
      const { o, a, old, env } = await dropped();
      follow(a.replica.write(setCell('w2')));
      expect(nextWrite(a.line()).version).toBeGreaterThan(env.version);
      await settle(a.line());
      const before = o.room();
      const applied = a.replica.applied();
      expect(before.cells).toEqual({ w2: 1 });
      old.down.length = 0;
      old.deliver('up');
      expect(old.down).toEqual([answerTo(env, 'order')]);
      old.deliver('down');
      expect(a.line().down).toEqual([]);
      expect(a.line().up).toEqual([]);
      expect(o.room()).toBe(before);
      expect(a.replica.applied()).toEqual(applied);
      expectSame(o, a.replica);
    },
  );

  scenario(
    "above the owner's number it is taken and relayed, and the live replica of its origin rehydrates",
    async () => {
      const { o, a, old, env } = await dropped();
      old.down.length = 0;
      old.deliver('up');
      expect(o.room().cells).toEqual({ w1: 1 });
      expect(old.down[0]).toEqual(answerTo(env));
      expect(a.line().down).toEqual([
        { type: 'store:sync', store: 'room', env },
      ]);
      a.line().deliver('down');
      expectRehydrating(a.replica, a.line());
      await settle(a.line());
      expect(a.replica.value()?.cells).toEqual({ w1: 1 });
      expectSame(o, a.replica);
    },
  );

  scenario(
    'a late write that is taken ahead of a newer one makes the replica rehydrate, and both writes stay',
    async () => {
      const { o, a, old, env } = await dropped();
      const write = follow(a.replica.write(setCell('w2')));
      expect(nextWrite(a.line()).version).toBeGreaterThan(env.version);
      old.deliver('up');
      expect(types(a.line().down)).toEqual(['store:sync']);
      a.line().deliver('down');
      expect(a.replica.applied()).toEqual(UNKNOWN_FRONTIER);
      expect(types(a.line().up)).toEqual(['store:sync', 'store:subscribe']);
      await settle(a.line());
      expect(write.state).toBe('resolved');
      expect(o.room().cells).toEqual({ w1: 1, w2: 1 });
      expectSame(o, a.replica);
    },
  );
});

describe('what single faults planted in the change showed nothing was holding', () => {
  scenario(
    'an edit on the replica of a published store is never posted',
    async () => {
      const o = owner();
      const c = client(() => o.host);
      const injector = TestBed.inject(Injector);
      const size = workerStore<{ cells: number }>(c.worker, 'size', {
        injector,
      });
      await settle(c.line());
      expect(size.status()).toBe('resolved');
      size.store.cells.set(9);
      await settle(c.line());
      expect(c.line().posted.filter(isSync)).toEqual([]);
      expect(size.failedWrites()).toEqual([]);
    },
  );

  scenario(
    'a client that speaks version 1 is refused by the host',
    async () => {
      const o = owner();
      const l = line();
      o.host.connect(l.host);
      l.byHand({ type: 'hello', proto: 1, clientId: 'old' });
      l.deliver('up');
      expect(types(l.down)).toEqual(['fatal']);
    },
  );

  scenario(
    'without onError a mismatch is logged in production too',
    async () => {
      vi.stubGlobal('ngDevMode', false);
      try {
        expect(isDevMode()).toBe(false);
        const c = client(() => null);
        c.line().host.postMessage({
          type: 'ready',
          proto: OTHER_VERSION,
          hostId: 'by-hand',
          stores: ['room'],
          published: [],
          tasks: [],
        });
        c.line().deliver('down');
        expect(c.worker.connected()).toBe(false);
        expect(logged).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
});

describe("a watcher that raises as one of the replica's or the host's own signals is set", () => {
  /** A watcher of `of` that raises the next time it is notified after `arm()`, once. */
  function raisingOnce(of: () => unknown) {
    let armed = false;
    const watch = createWatch(
      () => void of(),
      () => {
        if (!armed) return;
        armed = false;
        throw new Error('watcher raised');
      },
      false,
    );
    watch.run();
    return { arm: () => void (armed = true), destroy: () => watch.destroy() };
  }

  scenario(
    'at a refusal: the checkpoint is still asked for and the write is still told',
    async () => {
      const o = owner();
      const a = await live(o.host);
      const write = follow(a.replica.write(setBad('x1')));
      a.line().deliver('up');
      const watcher = raisingOnce(() => a.replica.applied());
      watcher.arm();
      expect(attempt(() => a.line().deliver('down'))).toBe('watcher raised');
      watcher.destroy();
      await microtasks();
      expect(write.state).toBe('rejected');
      expect(write.error).toBeInstanceOf(WorkerWriteRefusedError);
      expectRehydrating(a.replica, a.line());
      await settle(a.line());
      expectSame(o, a.replica);
    },
  );

  scenario('at a refused store write: the write is still listed', async () => {
    const o = owner();
    const a = await live(o.host);
    setBad('x1')(a.replica.store);
    await task();
    a.line().deliver('up');
    const watcher = raisingOnce(() => a.replica.applied());
    watcher.arm();
    expect(attempt(() => a.line().deliver('down'))).toBe('watcher raised');
    watcher.destroy();
    expect(a.replica.failedWrites().map((f) => f.outcome)).toEqual(['refused']);
    expectRehydrating(a.replica, a.line());
    await settle(a.line());
    expectSame(o, a.replica);
  });

  scenario(
    'at a checkpoint: a write that was held is still posted',
    async () => {
      const o = owner();
      const a = await live(o.host);
      setBad('x1')(a.replica.store);
      await task();
      a.line().deliver('up');
      a.line().deliver('down');
      expectRehydrating(a.replica, a.line());
      setCell('w2')(a.replica.store);
      await task();
      a.line().deliver('up');
      expect(types(a.line().up)).toEqual([]);
      expect(types(a.line().down)).toEqual(['store:checkpoint']);
      const watcher = raisingOnce(() => a.replica.applied());
      watcher.arm();
      expect(attempt(() => a.line().deliver('down'))).toBe('watcher raised');
      watcher.destroy();
      expect(types(a.line().up)).toEqual(['store:sync']);
      expect(a.replica.status()).toBe('resolved');
      await settle(a.line());
      expect(o.room().cells).toEqual({ w2: 1 });
      expectSame(o, a.replica);
    },
  );

  scenario(
    'at a drop: a pending `write()` is still told and a posted store write is still listed',
    async () => {
      const o = owner();
      const a = await live(o.host);
      setCell('w1')(a.replica.store);
      await task();
      const write = follow(a.replica.write(setCell('w2')));
      const watcher = raisingOnce(() => a.replica.applied());
      watcher.arm();
      expect(attempt(() => a.worker.restart())).toBe('watcher raised');
      watcher.destroy();
      await microtasks();
      expect(write.state).toBe('rejected');
      expect(write.error).toBeInstanceOf(WorkerCrashedError);
      expect(a.replica.failedWrites().map((f) => f.outcome)).toEqual([
        'unanswered',
      ]);
      expect(a.replica.applied()).toEqual(UNKNOWN_FRONTIER);
    },
  );

  scenario(
    "on the host's frontier: the write is still answered and relayed",
    async () => {
      const o = owner();
      const a = await live(o.host);
      const b = await live(o.host);
      const write = follow(a.replica.write(setCell('w1')));
      const watcher = raisingOnce(() => o.host.frontiers.room());
      watcher.arm();
      expect(attempt(() => a.line().deliver('up'))).toBe('watcher raised');
      watcher.destroy();
      expect(types(a.line().down)).toEqual(['store:answer', 'store:sync']);
      expect(types(b.line().down)).toEqual(['store:sync']);
      await settle(a.line(), b.line());
      expect(write.state).toBe('resolved');
      expectSame(o, a.replica, b.replica);
    },
  );
});

describe('a routed write with no store named', () => {
  scenario('gets no answer and raises nothing', async () => {
    const o = owner();
    const a = await live(o.host);
    const env = takenOff(a, 'w1');
    a.line().byHand({ type: 'store:sync', env } as unknown as WorkerEnvelope);
    expect(attempt(() => a.line().deliver('up'))).toBe(null);
    expect(a.line().down).toEqual([]);
    expect(o.room()).toEqual(start());
  });
});
