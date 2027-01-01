/**
 * Pins that a seat's `close()` runs all of its steps when one raises, then throws the first raise,
 * and that what the close could not take up reads outstanding for good. The raise comes from the
 * seat's `emit.added` option (asked by the closing flush, and before the start by the read of the
 * writes held since the seat was made) or from the transport's `close()`. Each script also runs
 * with nothing raising. `closeWhenAcked()` is covered for a raise before its wait and one after it.
 * A `close()` made by `emit.added` itself outside a close, where the replica refuses to end, can be
 * made again once the replica is done.
 *
 * Not covered: a write policy that raises.
 */
import { createRelay, type ServerMsg } from '@mmstack/mesh-protocol';
import { agentSeat, type AgentSeatOptions } from './agent-seat';
import { directTransport, type MeshTransportFactory } from './transport';

type Doc = { title: string; items: Record<string, { n: number }> };
const initial = (): Doc => ({ title: 'init', items: {} });

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise<void>((r) => setTimeout(r, 0));
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const outcome = (p: Promise<void>): Promise<string> =>
  p.then(
    () => 'resolved',
    (e: Error) => e.message,
  );

async function closeTwice(raises: boolean) {
  const relay = createRelay();
  const join = (writer: string, emit?: AgentSeatOptions['emit']) =>
    agentSeat<Doc>(initial(), {
      room: 'c',
      writer,
      transport: directTransport(relay, { writer, kind: 'agent' }),
      emit,
    });
  let raising = false;
  let asked = 0;
  const seat = join('a', {
    added: () => {
      asked++;
      if (raising) throw new Error('the emit option raised');
      return 'whole';
    },
  });
  await settle();
  const other = join('b');
  await settle();
  expect(seat.status()).toBe('live');
  expect(other.status()).toBe('live');

  seat.doc.items.set({ k: { n: 1 } });
  raising = raises;
  let raised: string | undefined;
  try {
    seat.close();
  } catch (error) {
    raised = (error as Error).message;
  }
  raising = false;
  seat.close();
  const status = seat.status();
  const acked = seat.acked();
  const waited = outcome(seat.whenAcked());
  await settle();

  other.write(() => other.doc.title.set('from-b'));
  await settle();
  const received = seat.snapshot().title === 'from-b';

  const before = asked;
  seat.doc.items.set({ ...seat.snapshot().items, late: { n: 2 } });
  await settle();
  const sent = 'late' in other.snapshot().items;
  const watched = asked > before;
  other.close();
  return { raised, status, acked, waited, received, sent, watched };
}

type Closed = Awaited<ReturnType<typeof closeTwice>>;

const expectClosed = async (out: Closed): Promise<void> => {
  expect(out.status).toBe('closed');
  expect({
    received: out.received,
    sent: out.sent,
    watched: out.watched,
  }).toEqual({ received: false, sent: false, watched: false });
  expect(out.acked).toBe(false);
  expect(await out.waited).toBe('closed');
};

describe('agentSeat: close() called again', () => {
  it('after a close() that did not throw: the seat is closed, and its last write reads outstanding', async () => {
    const out = await closeTwice(false);
    expect(out.raised).toBeUndefined();
    await expectClosed(out);
  });

  it('a raise of the flush in close() reaches its caller', async () => {
    expect((await closeTwice(true)).raised).toBe('the emit option raised');
  });

  it('after a close() that threw: the seat is closed, and its last write reads outstanding', async () => {
    await expectClosed(await closeTwice(true));
  });
});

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

/** A seat whose emit option, transport and ending the test steers, and a peer that sees its room. */
function world() {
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
  const seat = agentSeat<Doc>(initial(), {
    room: 'c',
    writer: 'a',
    transport,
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
  });
  const peer = agentSeat<Doc>(initial(), {
    room: 'c',
    writer: 'b',
    transport: directTransport(relay, { writer: 'b' }),
  });
  const put = (key: string): void =>
    seat.doc.items.set({ ...seat.snapshot().items, [key]: { n: 1 } });
  return {
    seat,
    on,
    put,
    raiseNext: () => {
      on.added = () => {
        throw new Error(RAISE);
      };
    },
    push: (m: ServerMsg) => deliver?.(m),
    /** What the closed seat answers, and whether anything of it still runs. */
    after: async () => {
      const status = seat.status();
      const acked = seat.acked();
      const waited = await outcome(seat.whenAcked());
      const stable = seat.stableSnapshot() !== null;
      peer.write(() => peer.doc.title.set('from-b'));
      await settle();
      const received = seat.snapshot().title === 'from-b';
      const before = asked;
      put('late');
      await settle();
      const watched = asked > before;
      const sent = Object.keys(peer.snapshot().items);
      peer.close();
      return { status, acked, waited, stable, received, watched, sent };
    },
  };
}

const LOST = {
  status: 'closed',
  acked: false,
  waited: 'closed',
  stable: false,
  received: false,
  watched: false,
  sent: [],
};

describe('agentSeat: a close completes when a step of it raises', () => {
  for (const raises of [false, true]) {
    const name = raises ? 'raises' : 'does not raise (control)';

    it(`the closing flush ${name}: closed, the last write reads outstanding`, async () => {
      const w = world();
      await settle();
      w.put('k');
      if (raises) w.raiseNext();
      expect(failure(() => w.seat.close())).toBe(raises ? RAISE : undefined);
      expect(await w.after()).toEqual(LOST);
    });

    it(`closed before the start, the read of the held writes ${name}: closed, they read outstanding`, async () => {
      const w = world();
      w.put('k');
      const waiter = outcome(w.seat.whenAcked());
      if (raises) w.raiseNext();
      expect(failure(() => w.seat.close())).toBe(raises ? RAISE : undefined);
      expect(w.seat.status()).toBe('closed');
      expect(w.seat.acked()).toBe(false);
      await settle();
      expect(await waiter).toBe('closed');
      expect(await w.after()).toEqual(LOST);
    });

    it(`the transport's close() ${name}: a promise already out rejects, and the raise is reported`, async () => {
      const w = world();
      await settle();
      w.put('k');
      let waiter = 'pending';
      void outcome(w.seat.whenAcked()).then((v) => (waiter = v));
      let wait = 'pending';
      void outcome(w.seat.closeWhenAcked()).then((v) => (wait = v));
      if (raises)
        w.on.transportClose = () => {
          throw new Error('the transport raised');
        };
      let raised: string | undefined;
      const reported = await reportedIn(async () => {
        raised = failure(() => w.seat.close());
        await settle();
      });
      expect({ waiter, wait }).toEqual({ waiter: 'closed', wait: 'closed' });
      expect(raised).toBeUndefined();
      expect(reported).toEqual(raises ? ['the transport raised'] : []);
      expect(await w.after()).toMatchObject({ status: 'closed', acked: false });
    });

    it(`ejected before a close whose flush ${name}: the ending's status and reason stand`, async () => {
      const w = world();
      await settle();
      w.push({ t: 'eject', room: 'c', writer: 'a', reason: 'kicked' });
      await settle();
      expect(w.seat.status()).toBe('ejected');
      expect(w.seat.acked()).toBe(true);
      w.put('k');
      if (raises) w.raiseNext();
      expect(failure(() => w.seat.close())).toBe(raises ? RAISE : undefined);
      expect(await w.after()).toEqual({
        ...LOST,
        status: 'ejected',
        waited: 'kicked',
      });
    });

    it(`cleared before a close whose flush ${name}: the ending's status and reason stand`, async () => {
      const w = world();
      await settle();
      await w.seat.clearOutbox();
      w.put('k');
      if (raises) w.raiseNext();
      expect(failure(() => w.seat.close())).toBe(raises ? RAISE : undefined);
      expect(await w.after()).toEqual({ ...LOST, waited: 'cleared' });
    });

    it(`closeWhenAcked(), its first flush ${name}: a raise closes nothing, and a later call sends and closes`, async () => {
      const w = world();
      await settle();
      w.put('k');
      if (raises) {
        w.raiseNext();
        expect(failure(() => w.seat.closeWhenAcked())).toBe(RAISE);
        expect(w.seat.status()).toBe('live');
      }
      expect(await outcome(w.seat.closeWhenAcked())).toBe('resolved');
      expect(await w.after()).toEqual({
        ...LOST,
        acked: true,
        waited: 'resolved',
        sent: ['k'],
      });
    });

    it(`closeWhenAcked(), the close after its wait ${name}: the promise tells it, and the seat is closed`, async () => {
      const w = world();
      await settle();
      const closing = outcome(w.seat.closeWhenAcked());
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
    w.on.added = () => (inner = failure(() => w.seat.close()));
    expect(failure(() => w.seat.close())).toBeUndefined();
    expect(inner).toBeUndefined();
    expect(await w.after()).toEqual(LOST);
  });

  it('a close() made by onEject inside the closing flush does nothing, and the outer one completes', async () => {
    const w = world();
    await settle();
    w.put('k');
    w.on.canWrite = false;
    let inner: string | undefined = 'not called';
    w.on.eject = () => (inner = failure(() => w.seat.close()));
    expect(failure(() => w.seat.close())).toBeUndefined();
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
    w.on.added = () => (inner = failure(() => w.seat.close()));
    w.seat.acked();
    expect(inner).toContain('destroy was called by code that is only asked');
    expect({
      status: w.seat.status(),
      acked: w.seat.acked(),
      waited: await outcome(w.seat.whenAcked()),
      stable: w.seat.stableSnapshot(),
    }).toEqual({
      status: 'closed',
      acked: false,
      waited: 'closed',
      stable: null,
    });
  });

  it('after a close() the replica refused to end in, no answer asks the emit option again', async () => {
    const w = world();
    await settle();
    w.put('k');
    w.on.added = () => void failure(() => w.seat.close());
    w.seat.acked();
    w.put('k2');
    w.raiseNext();
    const raised = [
      failure(() => w.seat.acked()),
      failure(() => void outcome(w.seat.whenAcked())),
      failure(() => w.seat.stableSnapshot()),
    ];
    w.on.added = undefined;
    expect(raised).toEqual([undefined, undefined, undefined]);
  });

  it.each(['close', 'closeWhenAcked'] as const)(
    'after a close() the replica refused to end in, %s() ends it',
    async (again) => {
      const w = world();
      await settle();
      w.put('k');
      const inner: (string | undefined)[] = [];
      w.on.added = () => {
        inner.push(failure(() => w.seat.close()));
        inner.push(failure(() => w.seat.close()));
      };
      w.seat.acked();
      expect(inner).toHaveLength(2);
      // both are refused, the second one as well
      for (const why of inner)
        expect(String(why)).toContain('destroy was called by code');
      if (again === 'close')
        expect(failure(() => w.seat.close())).toBe(undefined);
      else expect(await outcome(w.seat.closeWhenAcked())).toBe('closed');
      expect(await w.after()).toEqual(LOST);
    },
  );

  it('a close() the replica refuses to end in never reads as if all were in the room', async () => {
    const w = world();
    await settle();
    w.put('k');
    const seen: boolean[] = [];
    w.on.transportClose = () => void seen.push(w.seat.acked());
    w.on.added = () => void failure(() => w.seat.close());
    w.seat.acked();
    expect(seen).toEqual([false]);
  });
});
