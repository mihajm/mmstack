import {
  computed,
  Injector,
  isDevMode,
  signal,
  type ResourceStatus,
  type WritableSignal,
} from '@angular/core';
import { createWatch } from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import {
  createWorkerHost,
  storeFrontierEquals,
  type CreateWorkerHostOptions,
  type WorkerEnvelope,
  type WorkerPortLike,
} from '@mmstack/worker/host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { manualLink } from '../testing/harness';
import {
  connectWorker,
  WorkerCrashedError,
  type ConnectWorkerOptions,
  type WorkerRef,
} from './connect-worker';
import {
  workerStore,
  type WorkerStoreOptions,
  type WorkerStoreRef,
} from './worker-store';

// What one fault may cost: a watcher or a handler that raises, a value that cannot be sent, a host
// that hangs up, a recipe that raises, and a status that travels apart from its value. The real
// host and the real replica; nothing moves between them until a test delivers it.

type Room = { cells: Record<string, unknown>; other: number };
type Replica = WorkerStoreRef<Room, true>;
type Line = ReturnType<typeof manualLink>;

const start = (): Room => ({ cells: {}, other: 0 });
const bad = () => ({ f: () => 1 });
const task = () => new Promise<void>((r) => setTimeout(r));
const types = (queue: readonly WorkerEnvelope[]) => queue.map((m) => m.type);
const setCell =
  (key: string, value: unknown = 1) =>
  (d: Replica['store']): void =>
    d.cells.update((c) => ({ ...c, [key]: value }));

const attempt = (f: () => void): string | null => {
  try {
    f();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
};

let hosts: { dispose(): void }[] = [];

function serve(options: CreateWorkerHostOptions) {
  const host = createWorkerHost(options);
  hosts.push(host);
  return host;
}

function owner(room: WritableSignal<Room> = signal(start())) {
  const other = signal({ n: 0 });
  const host = serve({
    stores: { room, other },
    tasks: { never: () => new Promise(() => undefined) },
  });
  return { host, room, other };
}

type Host = { connect(port: WorkerPortLike): unknown };

function client(host: Host, opt?: ConnectWorkerOptions) {
  const injector = TestBed.inject(Injector);
  const lines: Line[] = [];
  const worker = connectWorker(
    () => {
      const l = manualLink();
      lines.push(l);
      host.connect(l.host);
      return l.client;
    },
    { injector, ...opt },
  );
  return {
    worker,
    lines,
    line: () => lines[lines.length - 1],
    replica: <T extends object = Room>(
      key = 'room',
      o?: WorkerStoreOptions<T>,
    ) => workerStore<T>(worker, key, { injector, ...o }),
  };
}

/** Delivers what is queued until nothing moves; hands back what was raised on the way. */
async function settle(...on: readonly Line[]): Promise<string[]> {
  const raised: string[] = [];
  await task();
  for (let guard = 0; guard < 200; guard++) {
    let moved = false;
    for (const l of on)
      for (const dir of ['up', 'down'] as const) {
        if (l[dir].length === 0) continue;
        const message = attempt(() => l.deliver(dir));
        if (message !== null) raised.push(message);
        moved = true;
        await task();
      }
    if (!moved) return raised;
  }
  throw new Error('settle: messages keep coming');
}

async function live(host: Host, opt?: ConnectWorkerOptions) {
  const c = client(host, opt);
  const replica = c.replica();
  await settle(c.line());
  expect(replica.status()).toBe('resolved');
  return { ...c, replica };
}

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
  return { arm: () => void (armed = true), armed: () => armed };
}

function follow(promise: Promise<unknown>) {
  const told: { state: string; error?: unknown } = { state: 'pending' };
  promise.then(
    () => (told.state = 'resolved'),
    (error: unknown) => {
      told.state = 'rejected';
      told.error = error;
    },
  );
  return told;
}

/** A disconnect hook that raises, once. */
function raiseOnDisconnect(worker: WorkerRef): void {
  let raised = false;
  worker._onDisconnect(() => {
    if (raised) return;
    raised = true;
    throw new Error('hook raised');
  });
}

const expectSame = (
  o: ReturnType<typeof owner>,
  ...replicas: readonly Replica[]
): void => {
  for (const r of replicas) {
    expect(r.status()).toBe('resolved');
    expect(r.error()).toBeUndefined();
    expect(r.value()).toEqual(o.room());
    expect(storeFrontierEquals(o.host.frontiers['room'](), r.applied())).toBe(
      true,
    );
  }
};

let logged: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  hosts = [];
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  for (const host of hosts) host.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a raise in one place takes nothing from the others', () => {
  it('a replica that raises on a message does not keep it from the next replica', async () => {
    const o = owner();
    const c = client(o.host);
    const [first, second] = [c.replica(), c.replica()];
    await settle(c.line());
    const watcher = raisingOnce(() => first.value());
    o.room.update((d) => ({ ...d, other: 1 }));
    await task();
    watcher.arm();
    expect(attempt(() => c.line().deliver('down'))).toBe('watcher raised');
    expectSame(o, first, second);
  });

  it('a disconnect hook that raises stops neither the other replicas nor the restart', async () => {
    const o = owner();
    const c = client(o.host);
    const [first, second] = [c.replica(), c.replica()];
    await settle(c.line());
    const write = follow(second.write(setCell('b')));
    const watcher = raisingOnce(() => first.applied());
    watcher.arm();
    expect(attempt(() => c.worker.restart())).toBe('watcher raised');
    expect(c.lines).toHaveLength(2);
    expect(second.applied().instance).toBe('');
    await settle(c.line());
    expect(write.state).toBe('rejected');
    expectSame(o, first, second);
  });

  it('a watcher of `connected` that raises at a restart stops nothing', async () => {
    const o = owner();
    const a = await live(o.host);
    const run = follow(a.worker.runTask('never', null));
    const watcher = raisingOnce(() => a.worker.connected());
    watcher.arm();
    expect(attempt(() => a.worker.restart())).toBe('watcher raised');
    expect(a.lines).toHaveLength(2);
    expect(a.replica.applied().instance).toBe('');
    await settle(a.line());
    expect(run.error).toBeInstanceOf(WorkerCrashedError);
    expectSame(o, a.replica);
  });

  it('a watcher of `connected` that raises at the handshake does not keep a replica from asking', async () => {
    const o = owner();
    const c = client(o.host);
    const replica = c.replica();
    const watcher = raisingOnce(() => c.worker.connected());
    watcher.arm();
    expect(await settle(c.line())).toEqual(['watcher raised']);
    expectSame(o, replica);
  });

  it('a watcher that raises as the worker fails to start does not stop the respawn', () => {
    vi.useFakeTimers();
    const spawned: { onerror: (() => void) | null }[] = [];
    const worker = connectWorker(
      () => {
        const port = { onmessage: null, onerror: null, postMessage: () => {} };
        spawned.push(port);
        return port;
      },
      { injector: TestBed.inject(Injector), restartDelay: () => 5 },
    );
    raiseOnDisconnect(worker);
    expect(attempt(() => spawned[0].onerror?.())).toBe('hook raised');
    vi.advanceTimersByTime(5);
    expect(spawned).toHaveLength(2);
  });

  it('a hook that raises at a refused handshake does not keep it from `onError`', () => {
    const onError = vi.fn();
    const l = manualLink();
    const worker = connectWorker(() => l.client, {
      injector: TestBed.inject(Injector),
      onError,
    });
    raiseOnDisconnect(worker);
    l.host.postMessage({
      type: 'fatal',
      error: { name: 'Error', message: 'no' },
    });
    expect(attempt(() => l.deliver('down'))).toBe('hook raised');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('a hook that raises as the connection is destroyed still lets the port close', () => {
    const close = vi.fn();
    const worker = connectWorker(
      () => ({ onmessage: null, postMessage: () => undefined, close }),
      { injector: TestBed.inject(Injector) },
    );
    raiseOnDisconnect(worker);
    expect(attempt(() => worker.destroy())).toBe('hook raised');
    expect(close).toHaveBeenCalled();
  });

  it('a watcher of the status that raises on a new connection does not keep the replica from asking', async () => {
    const o = owner();
    const a = await live(o.host);
    a.worker.restart();
    const watcher = raisingOnce(() => a.replica.status());
    watcher.arm();
    expect(await settle(a.line())).toEqual(['watcher raised']);
    expectSame(o, a.replica);
  });

  it("a watcher of the host's frontier that raises keeps an owner write from no connection", async () => {
    const o = owner();
    const a = await live(o.host);
    const b = await live(o.host);
    const watcher = raisingOnce(() => o.host.frontiers['room']());
    watcher.arm();
    o.room.update((d) => ({ ...d, other: 1 }));
    expect(attempt(() => o.host.flush())).toBe('watcher raised');
    await settle(a.line(), b.line());
    expectSame(o, a.replica, b.replica);
  });

  it('a watcher of `applied` that raises as an own write is stamped does not keep it from the owner', async () => {
    const o = owner();
    const a = await live(o.host);
    const watcher = raisingOnce(() => a.replica.applied());
    watcher.arm();
    expect(attempt(() => void a.replica.write(setCell('w1')))).toBe(
      'watcher raised',
    );
    expect(types(a.line().up)).toEqual(['store:sync']);
    await settle(a.line());
    expect(o.room().cells).toEqual({ w1: 1 });
    expectSame(o, a.replica);
  });
});

describe('a checkpoint that cannot be loaded', () => {
  async function unloadable() {
    const o = owner();
    const c = client(o.host);
    const replica = c.replica();
    await task();
    c.line().deliver('up'); // hello
    c.line().deliver('down');
    c.line().deliver('up'); // subscribe
    const message = c.line().down[0] as Extract<
      WorkerEnvelope,
      { type: 'store:checkpoint' }
    >;
    expect(message.type).toBe('store:checkpoint');
    c.line().down[0] = {
      ...message,
      checkpoint: { ...message.checkpoint, proto: 99 },
    };
    return { o, c, replica };
  }

  it('gives the replica the error status, and a later one that loads makes it live', async () => {
    const { o, c, replica } = await unloadable();
    expect(attempt(() => c.line().deliver('down'))).toBe(null);
    expect(replica.status()).toBe('error');
    expect(replica.isLoading()).toBe(false);
    expect((replica.error() as Error).message).toContain('protocol 99');
    expect(replica.hasValue()).toBe(false);

    c.worker.restart();
    await settle(c.line());
    expectSame(o, replica);
  });

  it('starts over as loading on the next connection', async () => {
    const { c, replica } = await unloadable();
    c.line().deliver('down');
    c.worker.restart();
    c.line().deliver('up');
    c.line().deliver('down');
    expect(replica.status()).toBe('loading');
    expect(replica.error()).toBeUndefined();
  });

  it('is not hidden by a status that follows it', async () => {
    const { c, replica } = await unloadable();
    c.line().deliver('down');
    for (const status of ['reloading', 'resolved'] as const) {
      c.line().host.postMessage({
        type: 'store:status',
        store: 'room',
        status,
      });
      c.line().deliver('down');
      expect(replica.status()).toBe('error');
    }
  });

  it('one that was taken though a watcher raised is taken', async () => {
    const o = owner();
    const a = await live(o.host);
    a.worker.restart();
    o.room.update((d) => ({ ...d, other: 1 }));
    const watcher = raisingOnce(() => a.replica.value());
    watcher.arm();
    expect(await settle(a.line())).toEqual(['watcher raised']);
    expectSame(o, a.replica);
    await Promise.all([a.replica.write(setCell('w1')), settle(a.line())]);
    expectSame(o, a.replica);
  });
});

describe.each([
  ['in dev mode', true],
  ['in production', false],
])('a value the owner cannot send, %s', (_, dev) => {
  beforeEach(() => {
    if (!dev) vi.stubGlobal('ngDevMode', false);
    expect(isDevMode()).toBe(dev);
  });

  const cell = (o: ReturnType<typeof owner>, key: string, value: unknown) =>
    o.room.update((d) => ({ ...d, cells: { ...d.cells, [key]: value } }));

  it('a replica that asks hears an error, and is live once the owner has mended the value', async () => {
    const o = owner(signal<Room>({ cells: { x: bad() }, other: 0 }));
    const c = client(o.host);
    const replica = c.replica();
    expect(await settle(c.line())).toHaveLength(1);
    expect(replica.status()).toBe('error');
    expect((replica.error() as Error).message).toContain("store 'room'");

    // the envelope and the register still carry the replaced value
    cell(o, 'x', 1);
    expect(attempt(() => o.host.flush())).toBe(null);
    await settle(c.line());
    expectSame(o, replica);
    o.room.update((d) => ({ ...d, other: 2 }));
    await settle(c.line());
    expectSame(o, replica);
  });

  it('a live replica hears an error, still takes the writes of others, and is mended with the value', async () => {
    const o = owner();
    const a = await live(o.host);
    const b = await live(o.host);
    cell(o, 'x', bad());
    expect(attempt(() => o.host.flush())).not.toBe(null);
    await settle(a.line(), b.line());
    expect([a.replica.status(), b.replica.status()]).toEqual([
      'error',
      'error',
    ]);

    const write = follow(a.replica.write((d) => d.other.set(7)));
    expect(await settle(a.line(), b.line())).toEqual([]);
    expect(write.state).toBe('resolved');
    expect(b.replica.value()).toEqual({ cells: {}, other: 7 });
    expect(b.replica.status()).toBe('error');

    // a good owner write is no second failure, and it cannot reach them yet
    cell(o, 'y', 1);
    expect(attempt(() => o.host.flush())).toBe(null);
    await settle(a.line(), b.line());
    expect(b.replica.status()).toBe('error');

    cell(o, 'x', 1);
    expect(attempt(() => o.host.flush())).toBe(null);
    await settle(a.line(), b.line());
    expectSame(o, a.replica, b.replica);
  });

  it('never shows the old value as resolved while it is mended', async () => {
    const o = owner();
    const a = await live(o.host);
    cell(o, 'x', bad());
    attempt(() => o.host.flush());
    cell(o, 'x', 2);
    o.host.flush();
    while (a.line().down.length > 0) {
      a.line().deliver('down');
      if (a.replica.status() === 'resolved')
        expect(a.replica.value()?.cells).toEqual({ x: 2 });
    }
    expectSame(o, a.replica);
  });

  it('a client that replaces the value mends it too', async () => {
    const o = owner();
    const a = await live(o.host);
    const b = await live(o.host);
    cell(o, 'x', bad());
    attempt(() => o.host.flush());
    await settle(a.line(), b.line());
    const write = follow(a.replica.write(setCell('x', 5)));
    expect(await settle(a.line(), b.line())).toEqual([]);
    expect(write.state).toBe('resolved');
    expect(o.room().cells).toEqual({ x: 5 });
    expectSame(o, a.replica, b.replica);
    follow(b.replica.write(setCell('x', 6)));
    await settle(a.line(), b.line());
    expect(o.room().cells).toEqual({ x: 6 });
    expectSame(o, a.replica, b.replica);
  });

  it('a client that asks later gets the mended document', async () => {
    const o = owner();
    cell(o, 'x', bad());
    attempt(() => o.host.flush());
    cell(o, 'x', 1);
    attempt(() => o.host.flush());
    const b = await live(o.host);
    expectSame(o, b.replica);
    const c = await live(o.host);
    await Promise.all([
      c.replica.write(setCell('x', 9)),
      settle(b.line(), c.line()),
    ]);
    expectSame(o, b.replica, c.replica);
  });

  it('does not stop the other stores of the host', async () => {
    const o = owner();
    const a = await live(o.host);
    const other = a.replica as unknown as WorkerStoreRef<{ n: number }>;
    expect(other).toBeDefined();
    const second = workerStore<{ n: number }>(a.worker, 'other', {
      injector: TestBed.inject(Injector),
    });
    await settle(a.line());
    cell(o, 'x', bad());
    o.other.set({ n: 1 });
    expect(attempt(() => o.host.flush())).not.toBe(null);
    await settle(a.line());
    expect(second.value()).toEqual({ n: 1 });
    expect(second.status()).toBe('resolved');
  });

  it('does not let a derivation of another store run ahead of that store', () => {
    const room = signal<unknown>({});
    const other = signal({ n: 0 });
    const host = serve({
      stores: { room: room as WritableSignal<object>, other },
      published: {
        view: ({ frontiers }) =>
          computed(() => ({ n: other().n, of: frontiers['other']() })),
      },
    });
    const l = manualLink();
    host.connect(l.host);
    const ask = (store: string) => {
      l.client.postMessage({ type: 'store:subscribe', store, clientId: 'c' });
      return attempt(() => l.deliver('up'));
    };
    ask('room');
    room.set({ x: bad() });
    other.set({ n: 1 });
    l.down.length = 0;
    expect(ask('view')).not.toBe(null);
    const checkpoint = l.down.find((m) => m.type === 'store:checkpoint');
    expect(checkpoint?.checkpoint.root).toEqual({
      n: 1,
      of: host.frontiers['other'](),
    });
    expect(Object.keys(host.frontiers['other']().applied)).toHaveLength(1);
  });

  it('a value that is mended in part stays: no older value comes back', async () => {
    const o = owner();
    const a = await live(o.host);
    cell(o, 'x', { p: 1 });
    await settle(a.line());
    cell(o, 'x', { p: { ...bad(), v: 2 } });
    expect(attempt(() => o.host.flush())).not.toBe(null);
    await settle(a.line());
    cell(o, 'x', { p: { v: 2 } }); // leaves as the removal of `f` alone
    expect(attempt(() => o.host.flush())).toBe(null);
    expect(o.room().cells).toEqual({ x: { p: { v: 2 } } });
    await settle(a.line());
    expectSame(o, a.replica);
  });

  it('a value that is mended in part does not lose to a write it had won over', async () => {
    const o = owner();
    const a = await live(o.host);
    const b = await live(o.host);
    follow(a.replica.write(setCell('x', 'older')));
    cell(o, 'x', { ...bad(), v: 2 });
    expect(attempt(() => o.host.flush())).not.toBe(null);
    await settle(a.line(), b.line());
    cell(o, 'x', { v: 2 });
    o.host.flush();
    expect(o.room().cells).toEqual({ x: { v: 2 } });
    await settle(a.line(), b.line());
    expectSame(o, a.replica, b.replica);
  });

  it('with nobody connected, is raised once and not for the write that replaces it', () => {
    const o = owner();
    cell(o, 'x', bad());
    expect(attempt(() => o.host.flush()) !== null).toBe(dev);
    cell(o, 'x', 1);
    expect(attempt(() => o.host.flush())).toBe(null);
  });

  it('a derivation that gives one is an error until it gives another', async () => {
    const source = signal<{ v: unknown }>({ v: 1 });
    const host = serve({ published: { view: computed(() => source()) } });
    const c = client(host);
    const view = c.replica<{ v: unknown }>('view');
    await settle(c.line());
    expect(view.value()).toEqual({ v: 1 });
    source.set({ v: bad() });
    expect(attempt(() => host.flush())).not.toBe(null);
    await settle(c.line());
    expect(view.status()).toBe('error');
    source.set({ v: 2 });
    expect(attempt(() => host.flush())).toBe(null);
    await settle(c.line());
    expect(view.status()).toBe('resolved');
    expect(view.value()).toEqual({ v: 2 });
    source.set({ v: 3 });
    await settle(c.line());
    expect(view.value()).toEqual({ v: 3 });
  });
});

describe('a host that hangs up', () => {
  it('dispose() ends the connection of each client: nothing it waits for stays pending', async () => {
    const o = owner();
    const onError = vi.fn();
    const a = await live(o.host, { onError });
    a.replica.store.other.set(1);
    await task();
    const write = follow(a.replica.write(setCell('w1')));
    const run = follow(a.worker.runTask('never', null));
    o.host.dispose();
    await settle(a.line());
    expect(a.worker.connected()).toBe(false);
    expect(write.error).toBeInstanceOf(WorkerCrashedError);
    expect(run.state).toBe('rejected');
    expect(a.replica.failedWrites().map((f) => f.outcome)).toEqual([
      'unanswered',
    ]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(WorkerCrashedError);
    expect(onError.mock.calls[0][0].message).toContain('hung up');
    expect(a.lines).toHaveLength(1);
  });

  it('a running task that was started is answered as aborted', async () => {
    const o = owner();
    const a = await live(o.host);
    const run = follow(a.worker.runTask('never', null));
    a.line().deliver('up');
    await task();
    o.host.dispose();
    await settle(a.line());
    expect((run.error as Error).name).toBe('AbortError');
  });

  it('the handle of connect() tells that client only, and restart() connects again', async () => {
    const o = owner();
    const handles: (() => void)[] = [];
    const host = {
      connect: (port: WorkerPortLike) => handles.push(o.host.connect(port)),
    };
    const a = await live(host);
    const b = await live(o.host);
    handles[0]();
    handles[0]();
    expect(types(a.line().down)).toEqual(['fatal']);
    expect(b.line().down).toEqual([]);
    await settle(a.line());
    expect(a.worker.connected()).toBe(false);
    expect(logged).toHaveBeenCalledTimes(1);
    a.worker.restart();
    await settle(a.line());
    expectSame(o, a.replica);
  });

  it('a client whose hello was not read yet hears it too', async () => {
    const o = owner();
    const onError = vi.fn();
    const c = client(o.host, { onError });
    o.host.dispose();
    await settle(c.line());
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('a client that connects to a host that was disposed hears it, and waits for nothing', async () => {
    const o = owner();
    const onError = vi.fn();
    const a = await live(o.host, { onError });
    o.host.dispose();
    await settle(a.line());
    a.worker.restart();
    const run = follow(a.worker.runTask('never', null));
    await settle(a.line());
    expect(a.lines).toHaveLength(2);
    expect(a.worker.connected()).toBe(false);
    expect(run.state).toBe('rejected');
    expect(onError).toHaveBeenCalledTimes(2);
  });
});

describe('a restart that is stopped', () => {
  it('a hook that destroys the connection leaves no worker behind', async () => {
    const o = owner();
    const c = await live(o.host);
    c.worker._onDisconnect(() => c.worker.destroy());
    c.worker.restart();
    expect(c.lines).toHaveLength(1);
  });

  it('a worker that cannot be spawned can be asked for again', async () => {
    const o = owner();
    let fails = false;
    const lines: Line[] = [];
    const worker = connectWorker(
      () => {
        if (fails) throw new Error('no worker');
        const l = manualLink();
        lines.push(l);
        o.host.connect(l.host);
        return l.client;
      },
      { injector: TestBed.inject(Injector) },
    );
    await settle(...lines);
    fails = true;
    expect(attempt(() => worker.restart())).toBe('no worker');
    expect(worker.connected()).toBe(false);
    fails = false;
    worker.restart();
    await settle(...lines);
    expect(worker.connected()).toBe(true);
  });
});

describe('a client that says hello again', () => {
  it('is served on its newest connection only, and a late write of the older one is still taken', async () => {
    const o = owner();
    const a = await live(o.host);
    const [old] = a.lines;
    follow(a.worker.runTask('never', null));
    follow(a.replica.write(setCell('late')));
    a.worker.restart();
    await settle(a.line());
    old.down.length = 0;
    o.room.update((d) => ({ ...d, other: 1 }));
    await task();
    expect(old.down).toEqual([]);
    expect(types(a.line().down)).toEqual(['store:sync']);
    await settle(old, a.line());
    expect(o.room()).toEqual({ cells: { late: 1 }, other: 1 });
    expectSame(o, a.replica);
  });

  it('is not dropped for the hello of its older connection, when that one is read last', async () => {
    const o = owner();
    const c = client(o.host);
    const replica = c.replica();
    c.worker.restart();
    const [old, line] = c.lines;
    await settle(line);
    expect(types(old.up)).toEqual(['hello']);
    await settle(old);
    o.room.update((d) => ({ ...d, other: 1 }));
    await settle(line);
    expectSame(o, replica);
  });

  it('has the running tasks of its older connection aborted', async () => {
    const signals: AbortSignal[] = [];
    const host = serve({
      tasks: {
        never: (_: unknown, ctx: { signal: AbortSignal }) => {
          signals.push(ctx.signal);
          return new Promise(() => undefined);
        },
      },
    });
    const c = client(host);
    await settle(c.line());
    follow(c.worker.runTask('never', null));
    await settle(c.line());
    c.worker.restart();
    await settle(c.line());
    expect(signals.map((s) => s.aborted)).toEqual([true]);
  });

  it('a second hello on the same connection keeps it', async () => {
    const o = owner();
    const a = await live(o.host);
    a.line().client.postMessage({
      type: 'hello',
      proto: 2,
      clientId: a.worker.clientId,
    });
    await settle(a.line());
    o.room.update((d) => ({ ...d, other: 1 }));
    await settle(a.line());
    expectSame(o, a.replica);
  });
});

describe('a recipe that raises', () => {
  const raise = (): never => {
    throw new Error('recipe raised');
  };

  it('leaves nothing: its edits are taken back and nothing is sent', async () => {
    const o = owner();
    const a = await live(o.host);
    const before = a.replica.value();
    expect(
      attempt(
        () =>
          void a.replica.write((d) => {
            setCell('w1')(d);
            raise();
          }),
      ),
    ).toBe('recipe raised');
    expect(a.replica.value()).toBe(before);
    await task();
    expect(a.line().up).toEqual([]);
    expectSame(o, a.replica);
  });

  it('keeps an edit made on the store before it, which leaves as a store write', async () => {
    const o = owner();
    const a = await live(o.host);
    a.replica.store.other.set(3);
    attempt(
      () =>
        void a.replica.write((d) => {
          setCell('w1')(d);
          d.other.set(4);
          raise();
        }),
    );
    expect(a.replica.value()).toEqual({ cells: {}, other: 3 });
    await settle(a.line());
    expect(o.room()).toEqual({ cells: {}, other: 3 });
    expectSame(o, a.replica);
  });

  it('inside another one, takes back its own edits only when the outer one goes on', async () => {
    const o = owner();
    const a = await live(o.host);
    let innermost: ReturnType<typeof follow> | undefined;
    const outer = follow(
      a.replica.write((d) => {
        setCell('outer')(d);
        attempt(
          () =>
            void a.replica.write((e) => {
              setCell('inner')(e);
              innermost = follow(a.replica.write(setCell('innermost')));
              raise();
            }),
        );
        setCell('after')(d);
      }),
    );
    await settle(a.line());
    expect(outer.state).toBe('resolved');
    expect(innermost?.error).toHaveProperty('message', 'recipe raised');
    expect(o.room().cells).toEqual({ outer: 1, after: 1 });
    expectSame(o, a.replica);
  });

  it('a call two deep settles with the outermost one', async () => {
    const o = owner();
    const a = await live(o.host);
    let innermost: ReturnType<typeof follow> | undefined;
    const outer = follow(
      a.replica.write(() => {
        void a.replica.write(() => {
          innermost = follow(a.replica.write(setCell('w1')));
        });
      }),
    );
    await task();
    expect([outer.state, innermost?.state]).toEqual(['pending', 'pending']);
    await settle(a.line());
    expect([outer.state, innermost?.state]).toEqual(['resolved', 'resolved']);
  });

  it('leaves nothing either when its write cannot be made ready to send', async () => {
    const o = owner();
    const c = client(o.host);
    let armed = false;
    const replica = c.replica<Room>('room', {
      emit: {
        added: () => {
          if (armed) throw new Error('emit raised');
          return 'whole';
        },
      },
    });
    await settle(c.line());
    const before = replica.value();
    armed = true;
    expect(attempt(() => void replica.write(setCell('w1', {})))).toBe(
      'emit raised',
    );
    armed = false;
    expect(replica.value()).toBe(before);
    await settle(c.line());
    expect(o.room()).toEqual(start());
    expectSame(o, replica);
  });
});

describe('a published status and the value it speaks of', () => {
  type View = { v: number; w?: number } | undefined;

  function publishing(first: View, state: ResourceStatus) {
    const value = signal<View>(first);
    const status = signal<ResourceStatus>(state);
    const error = signal<unknown>(undefined);
    const host = serve({
      published: {
        view: Object.assign(
          computed(() => value()),
          { status, error },
        ),
      },
    });
    const c = client(host);
    const view = c.replica<{ v: number }>('view');
    const seen: [ResourceStatus, number | undefined][] = [];
    /** Delivers message by message and records what the replica shows after each. */
    const watch = async () => {
      for (;;) {
        await task();
        if (c.line().up.length > 0) c.line().deliver('up');
        else if (c.line().down.length > 0) {
          c.line().deliver('down');
          seen.push([view.status(), view.value()?.v]);
        } else return seen.splice(0);
      }
    };
    return { value, status, error, host, c, view, watch };
  }

  it.each(['status first', 'value first'])(
    'an old value is never shown as resolved: %s',
    async (order) => {
      const p = publishing({ v: 1 }, 'resolved');
      await p.watch();
      p.status.set('reloading');
      expect(await p.watch()).toEqual([['reloading', 1]]);
      if (order === 'status first') p.status.set('resolved');
      p.value.set({ v: 2 });
      if (order === 'value first') p.status.set('resolved');
      const seen = await p.watch();
      expect(seen).not.toContainEqual(['resolved', 1]);
      expect(seen.at(-1)).toEqual(['resolved', 2]);
    },
  );

  it.each(['status first', 'value first', 'value flushed'])(
    'a value that is cleared as work starts is never shown as resolved: %s',
    async (order) => {
      const p = publishing({ v: 1 }, 'resolved');
      await p.watch();
      if (order === 'status first') p.status.set('loading');
      p.value.set(undefined);
      if (order !== 'status first') p.status.set('loading');
      if (order === 'value flushed') p.host.flush();
      const seen = await p.watch();
      expect(seen).not.toContainEqual(['resolved', undefined]);
      expect(seen.at(-1)).toEqual(['reloading', undefined]);
    },
  );

  it.each([
    ['reloading', 'reloading'],
    ['error', 'error'],
    ['resolved', 'resolved'],
  ] as const)(
    'a replica that joins while the source is %s shows its value as nothing else',
    async (state, shown) => {
      const p = publishing({ v: 1 }, state);
      const seen = await p.watch();
      const withValue = seen.filter(([, v]) => v !== undefined);
      expect(new Set(withValue.map(([s]) => s))).toEqual(new Set([shown]));
      expect(p.view.isLoading()).toBe(shown === 'reloading');
    },
  );

  it('a status that arrives while a checkpoint is awaited does not end the wait', async () => {
    const p = publishing({ v: 1 }, 'reloading');
    await p.watch();
    p.value.set({ v: 1, w: 0 }); // a gap shows only behind an envelope that arrived
    await p.watch();
    // the envelope with `v` is lost, so the one with `w` shows a gap and the replica asks
    p.value.set({ v: 2 });
    await task();
    p.c.line().down.length = 0;
    p.value.set({ v: 2, w: 1 });
    p.status.set('resolved');
    const seen = await p.watch();
    expect(seen).not.toContainEqual(['resolved', 1]);
    expect(seen.at(-1)).toEqual(['resolved', 2]);
  });

  it('a derivation that is mended never shows its old value as resolved', async () => {
    const p = publishing({ v: 1 }, 'resolved');
    await p.watch();
    p.value.set({ v: (() => 1) as unknown as number });
    attempt(() => p.host.flush());
    expect(await p.watch()).toEqual([['error', 1]]);
    p.value.set({ v: 2 });
    const seen = await p.watch();
    expect(seen).not.toContainEqual(['resolved', 1]);
    expect(seen.at(-1)).toEqual(['resolved', 2]);
  });

  it('a source whose value raises while it is in error still tells its error', async () => {
    const raised: (string | null)[] = [];
    const later = globalThis.queueMicrotask;
    vi.stubGlobal('queueMicrotask', (run: () => void) =>
      later(() => void raised.push(attempt(run))),
    );
    const status = signal<ResourceStatus>('resolved');
    const host = serve({
      published: {
        view: Object.assign(
          computed(() => {
            if (status() === 'error') throw new Error('no value');
            return { v: 1 };
          }),
          { status, error: signal(new Error('source failed')) },
        ),
      },
    });
    const c = client(host);
    const view = c.replica<{ v: number }>('view');
    await settle(c.line());
    status.set('error');
    await settle(c.line());
    expect(view.status()).toBe('error');
    expect((view.error() as Error).message).toBe('source failed');
    expect(raised).toContain('no value');
  });

  it('a client that joins while a source raises follows it, also back to the value it had', async () => {
    const later = globalThis.queueMicrotask;
    vi.stubGlobal('queueMicrotask', (run: () => void) =>
      later(() => void attempt(run)),
    );
    const status = signal<ResourceStatus>('resolved');
    const error = signal(new Error('first'));
    const host = serve({
      published: {
        view: Object.assign(
          computed(() => {
            if (status() === 'error') throw error();
            return { v: 1 };
          }),
          { status, error },
        ),
      },
    });
    status.set('error');
    const c = client(host);
    const view = c.replica<{ v: number }>('view');
    await settle(c.line());
    expect((view.error() as Error).message).toBe('first');
    error.set(new Error('second'));
    await settle(c.line());
    expect((view.error() as Error).message).toBe('second');
    status.set('resolved');
    await settle(c.line());
    expect([view.status(), view.value()]).toEqual(['resolved', { v: 1 }]);
  });

  it('a second failure reaches the replica, also with no other status between', async () => {
    const p = publishing({ v: 1 }, 'resolved');
    await p.watch();
    for (const message of ['first', 'second']) {
      p.error.set(new Error(message));
      p.status.set('error');
      await p.watch();
      expect((p.view.error() as Error).message).toBe(message);
    }
  });

  it('a status told to one client with its checkpoint does not hide the next change from it', async () => {
    const p = publishing({ v: 1 }, 'loading');
    await p.watch();
    const late = client(p.host);
    const view = late.replica<{ v: number }>('view');
    late.line().deliver('up');
    late.line().deliver('down');
    p.status.set('resolved');
    late.line().deliver('up'); // answered as resolved, before the others hear of it
    p.status.set('loading');
    await settle(late.line());
    expect(view.status()).toBe('reloading');
  });
});
