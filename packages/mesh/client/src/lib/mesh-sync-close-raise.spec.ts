/**
 * Pins that a `meshSync` handle's close runs all of its steps when one raises, then throws the first
 * raise (or reports it, when the injector's destroy closed the handle), and that what the close could
 * not take up reads outstanding for good. A raise comes from the `emit.added` option (asked by the
 * closing flush, and before the boot by the read of the held writes), from the transport's `close()`
 * or from a synchronous watcher of a signal of the handle. Each script also runs with nothing
 * raising. A close made where no signal can be written (inside a computed) completes too.
 * `closeWhenAcked()` is covered for a raise before its wait and one after it.
 *
 * Not covered: a write policy that raises, and what becomes of the replica after a `close()` made by
 * `emit.added` itself outside a close, where the replica refuses to end.
 */
import {
  computed,
  createEnvironmentInjector,
  DestroyRef,
  EnvironmentInjector,
} from '@angular/core';
import { createWatch } from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import { createRelay, type ServerMsg } from '@mmstack/mesh-protocol';
import { store, type JournalStore } from '@mmstack/primitives/core';
import { agentSeat } from './agent-seat';
import { meshSync, type MeshSyncOptions } from './mesh-sync';
import { installFakeLocks } from './testing/fake-locks';
import { mapJournalStore } from './testing/journal-kv';
import { directTransport, type MeshTransportFactory } from './transport';

type Doc = { title: string; items: Record<string, { n: number }> };
const initial = (): Doc => ({ title: 'init', items: {} });

const settle = async (): Promise<void> => {
  for (let k = 0; k < 3; k++) {
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
      TestBed.tick();
    }
    await new Promise<void>((r) => setTimeout(r, 0));
  }
};

const outcome = (p: Promise<void>): Promise<string> =>
  p.then(
    () => 'resolved',
    (e: Error) => e.message,
  );

const failure = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
};

/** Runs `fn` with the global `reportError` recording, and returns the messages it was given. */
const reportedIn = async (fn: () => Promise<void>): Promise<string[]> => {
  const g = globalThis as { reportError?: (e: unknown) => void };
  const prev = Object.getOwnPropertyDescriptor(g, 'reportError');
  const seen: string[] = [];
  Object.defineProperty(g, 'reportError', {
    configurable: true,
    writable: true,
    value: (e: unknown) => void seen.push((e as Error).message),
  });
  try {
    await fn();
  } finally {
    if (prev) Object.defineProperty(g, 'reportError', prev);
    else delete g.reportError;
  }
  return seen;
};

const RAISE = 'the emit option raised';

/** A handle whose emit option, transport and ending the test steers, and a peer that sees its room. */
function world(over: Partial<MeshSyncOptions> = {}) {
  const relay = createRelay();
  const on = {
    /** Run once, by the next call of `emit.added`. */
    added: undefined as (() => void) | undefined,
    transportClose: undefined as (() => void) | undefined,
    eject: undefined as (() => void) | undefined,
    canWrite: true,
  };
  let asked = 0;
  let deliver: ((m: ServerMsg) => void) | undefined;
  const base = directTransport(relay, { writer: 'a' });
  const transport: MeshTransportFactory = () => {
    const t = base();
    return {
      send: (m) => t.send(m),
      onMessage: (cb) => {
        deliver = cb;
        return t.onMessage(cb);
      },
      onClose: (cb) => t.onClose(cb),
      close: () => {
        t.close();
        on.transportClose?.();
      },
    };
  };
  const injector = createEnvironmentInjector(
    [],
    TestBed.inject(EnvironmentInjector),
  );
  const doc = TestBed.runInInjectionContext(() => store<Doc>(initial()));
  const mesh = meshSync(doc, {
    room: 'c',
    writer: 'a',
    transport,
    injector,
    emit: {
      added: () => {
        asked++;
        const run = on.added;
        on.added = undefined;
        run?.();
        return 'whole';
      },
    },
    policy: { canWrite: () => on.canWrite },
    onEject: () => on.eject?.(),
    ...over,
  });
  const peer = agentSeat<Doc>(initial(), {
    room: 'c',
    writer: 'b',
    transport: directTransport(relay, { writer: 'b' }),
  });
  const put = (key: string): void =>
    doc.items.set({ ...doc().items, [key]: { n: 1 } });
  return {
    mesh,
    injector,
    on,
    put,
    raiseNext: () => {
      on.added = () => {
        throw new Error(RAISE);
      };
    },
    push: (m: ServerMsg) => deliver?.(m),
    /** What the closed handle answers, and whether anything of it still runs. */
    after: async () => {
      const status = mesh.status();
      const acked = mesh.acked();
      let waited = 'pending';
      void outcome(mesh.whenAcked()).then((v) => (waited = v));
      await settle();
      peer.write(() => peer.doc.title.set('from-b'));
      await settle();
      const received = doc().title === 'from-b';
      const before = asked;
      put('late');
      await settle();
      const watched = asked > before;
      const sent = Object.keys(peer.snapshot().items);
      peer.close();
      return { status, acked, waited, received, watched, sent };
    },
  };
}

const LOST = {
  status: 'closed',
  acked: false,
  waited: 'closed',
  received: false,
  watched: false,
  sent: [],
};
const CLEAN = { ...LOST, acked: true, waited: 'resolved' };

describe('meshSync: a close completes when a step of it raises', () => {
  for (const raises of [false, true]) {
    const name = raises ? 'raises' : 'does not raise (control)';

    it(`the closing flush ${name}: closed, the last write reads outstanding`, async () => {
      const w = world();
      await settle();
      w.put('k');
      if (raises) w.raiseNext();
      expect(failure(() => w.mesh.close())).toBe(raises ? RAISE : undefined);
      expect(await w.after()).toEqual(LOST);
      expect(failure(() => w.mesh.close())).toBeUndefined();
      expect(w.mesh.acked()).toBe(false);
    });

    it(`the closing flush of the injector's destroy ${name}: reported, and the hook after it runs`, async () => {
      const w = world();
      await settle();
      let later = false;
      w.injector.get(DestroyRef).onDestroy(() => (later = true));
      w.put('k');
      if (raises) w.raiseNext();
      let raised: string | undefined;
      const reported = await reportedIn(async () => {
        raised = failure(() => w.injector.destroy());
      });
      expect({ raised, later }).toEqual({ raised: undefined, later: true });
      expect(reported).toEqual(raises ? [RAISE] : []);
      expect(await w.after()).toEqual(LOST);
    });

    it(`closed before the boot, the read of the held writes ${name}: closed, they read outstanding`, async () => {
      const w = world();
      w.put('k');
      let waiter = 'pending';
      void outcome(w.mesh.whenAcked()).then((v) => (waiter = v));
      if (raises) w.raiseNext();
      expect(failure(() => w.mesh.close())).toBe(raises ? RAISE : undefined);
      expect(w.mesh.status()).toBe('closed');
      expect(w.mesh.acked()).toBe(false);
      await settle();
      expect(waiter).toBe('closed');
      expect(await w.after()).toEqual(LOST);
    });

    it(`closed while the boot holds the outbox lock, the read of the held writes ${name}: the lock goes to the next handle`, async () => {
      const locks = installFakeLocks();
      try {
        const disk = mapJournalStore(new Map<string, unknown>());
        let answer!: () => void;
        const slow: JournalStore = {
          ...disk,
          del: () => new Promise<void>((r) => (answer = r)),
        };
        const first = world({ outbox: { key: 'k', store: slow } });
        for (let i = 0; i < 10; i++) await Promise.resolve();
        expect(locks.held.size).toBe(1);
        first.put('k');
        let waiter = 'pending';
        void outcome(first.mesh.whenAcked()).then((v) => (waiter = v));
        if (raises) first.raiseNext();
        expect(failure(() => first.mesh.close())).toBe(
          raises ? RAISE : undefined,
        );
        answer();
        await settle();
        const next = world({ outbox: { key: 'k', store: disk } });
        await settle();
        expect({
          status: first.mesh.status(),
          waiter,
          next: next.mesh.status(),
        }).toEqual({ status: 'closed', waiter: 'closed', next: 'live' });
        next.mesh.close();
        expect(await first.after()).toEqual(LOST);
      } finally {
        locks.restore();
      }
    });

    it(`the transport's close() ${name}: a promise already out rejects, and the raise is reported`, async () => {
      const w = world();
      await settle();
      w.put('k');
      let waiter = 'pending';
      void outcome(w.mesh.whenAcked()).then((v) => (waiter = v));
      let wait = 'pending';
      void outcome(w.mesh.closeWhenAcked()).then((v) => (wait = v));
      expect(w.mesh.members()).toHaveLength(1);
      if (raises)
        w.on.transportClose = () => {
          throw new Error('the transport raised');
        };
      let raised: string | undefined;
      const reported = await reportedIn(async () => {
        raised = failure(() => w.mesh.close());
        await settle();
      });
      expect({ waiter, wait, members: w.mesh.members() }).toEqual({
        waiter: 'closed',
        wait: 'closed',
        members: [],
      });
      expect(raised).toBeUndefined();
      expect(reported).toEqual(raises ? ['the transport raised'] : []);
      expect(await w.after()).toMatchObject({ status: 'closed', acked: false });
    });

    for (const what of ['acked', 'status'] as const)
      it(`a synchronous watcher of ${what} ${name} as the close begins: closed, and nothing is marked outstanding`, async () => {
        const w = world();
        await settle();
        let armed = false;
        const watch = createWatch(
          () => void w.mesh[what](),
          () => {
            if (!armed) return;
            armed = false;
            throw new Error('the watcher raised');
          },
          true,
        );
        watch.run();
        armed = raises;
        expect(failure(() => w.mesh.close())).toBe(
          raises ? 'the watcher raised' : undefined,
        );
        watch.destroy();
        expect(await w.after()).toEqual(CLEAN);
      });

    it(`a synchronous watcher ${name} as a close before the boot begins: the waiter settles, and the next handle gets the lock`, async () => {
      const locks = installFakeLocks();
      try {
        const disk = mapJournalStore(new Map<string, unknown>());
        let answer!: () => void;
        const slow: JournalStore = {
          ...disk,
          del: () => new Promise<void>((r) => (answer = r)),
        };
        const first = world({ outbox: { key: 'k', store: slow } });
        for (let i = 0; i < 10; i++) await Promise.resolve();
        let waiter = 'pending';
        void outcome(first.mesh.whenAcked()).then((v) => (waiter = v));
        let armed = false;
        const watch = createWatch(
          () => void first.mesh.status(),
          () => {
            if (!armed) return;
            armed = false;
            throw new Error('the watcher raised');
          },
          true,
        );
        watch.run();
        armed = raises;
        expect(failure(() => first.mesh.close())).toBe(
          raises ? 'the watcher raised' : undefined,
        );
        watch.destroy();
        answer();
        await settle();
        const next = world({ outbox: { key: 'k', store: disk } });
        await settle();
        expect({
          status: first.mesh.status(),
          waiter,
          next: next.mesh.status(),
        }).toEqual({ status: 'closed', waiter: 'resolved', next: 'live' });
        next.mesh.close();
        expect(await first.after()).toEqual(CLEAN);
      } finally {
        locks.restore();
      }
    });

    it(`ejected before a close whose flush ${name}: the ending's status and reason stand`, async () => {
      const w = world();
      await settle();
      w.push({ t: 'eject', room: 'c', writer: 'a', reason: 'kicked' });
      await settle();
      expect(w.mesh.status()).toBe('ejected');
      expect(w.mesh.acked()).toBe(true);
      w.put('k');
      if (raises) w.raiseNext();
      expect(failure(() => w.mesh.close())).toBe(raises ? RAISE : undefined);
      expect(await w.after()).toEqual({
        ...LOST,
        status: 'ejected',
        waited: 'kicked',
      });
      expect(w.mesh.health()).toMatchObject({
        status: 'ejected',
        reason: 'kicked',
      });
    });

    it(`cleared before a close whose flush ${name}: the ending's status and reason stand`, async () => {
      const w = world();
      await settle();
      const cleared = outcome(w.mesh.clearOutbox());
      await settle();
      expect(await cleared).toBe('resolved');
      w.put('k');
      if (raises) w.raiseNext();
      expect(failure(() => w.mesh.close())).toBe(raises ? RAISE : undefined);
      expect(await w.after()).toEqual({ ...LOST, waited: 'cleared' });
    });

    it(`closeWhenAcked(), its first flush ${name}: a raise closes nothing, and a later call sends and closes`, async () => {
      const w = world();
      await settle();
      w.put('k');
      if (raises) {
        w.raiseNext();
        expect(failure(() => w.mesh.closeWhenAcked())).toBe(RAISE);
        expect(w.mesh.status()).toBe('live');
      }
      const closing = outcome(w.mesh.closeWhenAcked());
      await settle();
      expect(await closing).toBe('resolved');
      expect(await w.after()).toEqual({ ...CLEAN, sent: ['k'] });
    });

    it(`closeWhenAcked(), the close after its wait ${name}: the promise tells it, and the handle is closed`, async () => {
      const w = world();
      await settle();
      const closing = outcome(w.mesh.closeWhenAcked());
      w.put('k');
      if (raises) w.raiseNext();
      expect(await closing).toBe(raises ? RAISE : 'resolved');
      expect(await w.after()).toEqual(LOST);
    });
  }

  it('a close() made by the emit option inside the closing flush does nothing, and the outer one completes', async () => {
    const w = world();
    await settle();
    w.put('k');
    let inner: string | undefined = 'not called';
    w.on.added = () => (inner = failure(() => w.mesh.close()));
    const raised = failure(() => w.mesh.close());
    expect({ raised, ...(await w.after()) }).toEqual({
      raised: undefined,
      ...LOST,
    });
    expect(inner).toBeUndefined();
  });

  it('a close() made by onEject inside the closing flush does nothing, and the outer one completes', async () => {
    const w = world();
    await settle();
    w.put('k');
    w.on.canWrite = false;
    let inner: string | undefined = 'not called';
    w.on.eject = () => (inner = failure(() => w.mesh.close()));
    expect(failure(() => w.mesh.close())).toBeUndefined();
    expect(inner).toBeUndefined();
    expect(await w.after()).toEqual({
      ...LOST,
      status: 'ejected',
      waited: 'can-write',
    });
  });

  it('a close() the replica refuses to end in: closed, and the write being taken up reads outstanding', async () => {
    const w = world();
    await settle();
    w.put('k');
    let inner: string | undefined;
    w.on.added = () => (inner = failure(() => w.mesh.close()));
    const waited = outcome(w.mesh.whenAcked());
    expect(inner).toContain('destroy was called by code that is only asked');
    expect({
      status: w.mesh.status(),
      acked: w.mesh.acked(),
      waited: await waited,
      later: await outcome(w.mesh.whenAcked()),
    }).toEqual({
      status: 'closed',
      acked: false,
      waited: 'closed',
      later: 'closed',
    });
  });
  it('after a close() the replica refused to end in, no answer asks the emit option again', async () => {
    const w = world();
    await settle();
    w.put('k');
    w.on.added = () => void failure(() => w.mesh.close());
    void outcome(w.mesh.whenAcked());
    w.put('k2');
    w.raiseNext();
    const raised = [
      failure(() => w.mesh.acked()),
      failure(() => void outcome(w.mesh.whenAcked())),
    ];
    w.on.added = undefined;
    expect(raised).toEqual([undefined, undefined]);
  });

  it.each(['close', 'closeWhenAcked', 'the injector'] as const)(
    'after a close() the replica refused to end in, %s ends it',
    async (again) => {
      const w = world();
      await settle();
      w.put('k');
      const inner: (string | undefined)[] = [];
      w.on.added = () => {
        inner.push(failure(() => w.mesh.close()));
        inner.push(failure(() => w.mesh.close()));
      };
      void outcome(w.mesh.whenAcked());
      expect(inner).toHaveLength(2);
      // both are refused, the second one as well
      for (const why of inner)
        expect(String(why)).toContain('destroy was called by code');
      if (again === 'close')
        expect(failure(() => w.mesh.close())).toBe(undefined);
      else if (again === 'closeWhenAcked')
        expect(await outcome(w.mesh.closeWhenAcked())).toBe('closed');
      else
        expect(await reportedIn(async () => w.injector.destroy())).toEqual([]);
      expect(await w.after()).toEqual(LOST);
    },
  );

  it('a close() the replica refuses to end in never reads as if all were in the room', async () => {
    const w = world();
    await settle();
    w.put('k');
    const seen: boolean[] = [];
    w.on.transportClose = () => void seen.push(w.mesh.acked());
    w.on.added = () => void failure(() => w.mesh.close());
    void outcome(w.mesh.whenAcked());
    expect(seen).toEqual([false]);
  });

  it('a watcher that raises as the reads of a boot closed meanwhile are in: the waiter settles', async () => {
    const disk = mapJournalStore(new Map<string, unknown>());
    let answer!: () => void;
    const reads = new Promise<void>((r) => (answer = r));
    const slow: JournalStore = {
      ...disk,
      get: async (key) => {
        await reads;
        return disk.get(key);
      },
    };
    const w = world({ outbox: { key: 'k', store: slow, crossTab: 'off' } });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    let waiter = 'pending';
    void outcome(w.mesh.whenAcked()).then((v) => (waiter = v));
    w.mesh.close();
    const watch = createWatch(
      () => void w.mesh.acked(),
      () => {
        throw new Error('the watcher raised');
      },
      true,
    );
    watch.run();
    const reported = await reportedIn(async () => {
      answer();
      await settle();
    });
    watch.destroy();
    expect({ waiter, reported }).toEqual({
      waiter: 'resolved',
      reported: ['the watcher raised'],
    });
  });

  it('a close() made by the emit option as the boot reads the held writes: closed, they read outstanding', async () => {
    const w = world();
    w.put('k');
    let waiter = 'pending';
    void outcome(w.mesh.whenAcked()).then((v) => (waiter = v));
    let inner: string | undefined = 'not called';
    w.on.added = () => (inner = failure(() => w.mesh.close()));
    await settle();
    expect({ inner, waiter, ...(await w.after()) }).toEqual({
      inner: undefined,
      waiter: 'closed',
      ...LOST,
    });
  });

  it('a close() made inside a computed, where a signal may not be written, completes', async () => {
    const w = world();
    await settle();
    const closes = computed(() => failure(() => w.mesh.close()));
    expect(closes()).toBeUndefined();
    expect(await w.after()).toEqual(CLEAN);
  });
});
