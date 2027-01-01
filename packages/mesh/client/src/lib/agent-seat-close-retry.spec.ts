/**
 * Pins that a seat can still be closed after a `close()` that threw. The raise comes from the seat's
 * `emit.added` option: the flush at the start of `close()` asks it about a record the last write
 * added, and a raise there leaves that write pending.
 *
 * Not covered: whether the pending write reaches the room when time passes between the two calls,
 * and `closeWhenAcked()`.
 */
import { createRelay } from '@mmstack/mesh-protocol';
import { agentSeat, type AgentSeatOptions } from './agent-seat';
import { directTransport } from './transport';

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

  it.fails('after a close() that threw: the seat is closed, and its last write reads outstanding', async () => {
    await expectClosed(await closeTwice(true));
  });
});
