import { createRelay, type Relay } from '@mmstack/mesh-protocol';
import { describe, expect, it } from 'vitest';
import { agentSeat, type AgentSeat, type SeatEvent } from './agent-seat';
import { directTransport, type MeshTransportFactory } from './transport';

// Per-origin order over the real relay on `directTransport`: a listener that writes while the relay
// is still fanning out an envelope re-enters the relay synchronously. Every member must still see
// each origin in order and converge with a late joiner.

type XY = { x: number; y: number };

const seatOn =
  (relay: Relay) =>
  <T extends object>(
    init: T,
    writer: string,
    transport?: MeshTransportFactory,
  ) =>
    agentSeat<T>(init, {
      room: 'r',
      writer,
      transport: transport ?? directTransport(relay, { writer }),
    });

const changeSeqs = (seat: AgentSeat<XY>): number[] => {
  const seqs: number[] = [];
  seat.changes((e: SeatEvent) => {
    if (e.kind === 'change') seqs.push(e.seq);
  });
  return seqs;
};

// a seat starts a moment after it is created (its journal loads), and an own write is sent once
// its record is stored
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise<void>((r) => setTimeout(r, 0));
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const strictlyIncreasing = (xs: readonly number[]): boolean =>
  xs.every((x, i) => i === 0 || xs[i - 1] < x);

describe('session order: a synchronous reaction inside the relay fan-out', () => {
  it("a write on A from B's change listener reaches a later member after A's first write (per-origin order)", async () => {
    const relay = createRelay();
    const mk = seatOn(relay);
    const a = mk<XY>({ x: 0, y: 0 }, 'a');
    const b = mk<XY>({ x: 0, y: 0 }, 'b');
    const c = mk<XY>({ x: 0, y: 0 }, 'c');
    await settle();
    const seen = changeSeqs(c);
    let reacted = false;
    b.changes((e) => {
      if (e.kind !== 'change' || reacted) return;
      reacted = true;
      a.setAtPath('y', 2);
    });
    a.setAtPath('x', 1);
    await settle();
    expect(reacted).toBe(true);
    const late = mk<XY>({ x: 0, y: 0 }, 'd');
    await settle();
    expect(late.snapshot()).toEqual({ x: 1, y: 2 });
    for (const s of [a, b, c]) expect(s.snapshot()).toEqual(late.snapshot());
    expect(seen.length).toBe(2);
    expect(strictlyIncreasing(seen)).toBe(true);
    expect(c.stableSnapshot()).toEqual({
      seq: late.stableSnapshot()?.seq,
      doc: { x: 1, y: 2 },
    });
    for (const s of [a, b, c, late]) s.close();
  });

  it("B's own listener writes when it sees A's change: a later member's `changes` seqs strictly increase", async () => {
    const relay = createRelay();
    const mk = seatOn(relay);
    const a = mk<XY>({ x: 0, y: 0 }, 'a');
    const b = mk<XY>({ x: 0, y: 0 }, 'b');
    const c = mk<XY>({ x: 0, y: 0 }, 'c');
    await settle();
    const seen = changeSeqs(c);
    let once = false;
    b.changes((e) => {
      if (e.kind !== 'change' || once) return;
      once = true;
      b.setAtPath('y', e.seq);
    });
    a.setAtPath('x', 1);
    await settle();
    expect(once).toBe(true);
    expect(seen.length).toBe(2);
    expect(strictlyIncreasing(seen)).toBe(true);
    const late = mk<XY>({ x: 0, y: 0 }, 'd');
    await settle();
    for (const s of [a, b, c]) expect(s.snapshot()).toEqual(late.snapshot());
    for (const s of [a, b, c, late]) s.close();
  });

  it('a replay sent from inside a cut re-welcome reaches a later member after its own welcome', async () => {
    const relay = createRelay({ policy: { verifyCitations: true } as never });
    const mk = seatOn(relay);
    let hold = false;
    const base = directTransport(relay, { writer: 'a' });
    const lossy: MeshTransportFactory = () => {
      const t = base();
      return {
        ...t,
        send: (m) => {
          if (hold && m.t === 'env') return;
          t.send(m);
        },
      };
    };
    type TN = { title: string; n: number };
    const a = mk<TN>({ title: 'init', n: 0 }, 'a', lossy);
    const c = mk<TN>({ title: 'init', n: 0 }, 'c');
    await settle();
    a.setAtPath('title', 'one');
    await settle();
    hold = true;
    a.setAtPath('n', 7); // lost on the wire: still in a's outbox
    await settle();
    hold = false;
    expect(a.acked()).toBe(false);
    expect(relay.cut('r', { reason: 'compaction' })).toBeTruthy();
    await settle();
    expect(a.acked()).toBe(true);
    const late = mk<TN>({ title: 'init', n: 0 }, 'd');
    await settle();
    expect(late.snapshot()).toEqual({ title: 'one', n: 7 });
    expect(c.snapshot()).toEqual(late.snapshot());
    expect(c.stableSnapshot()?.doc).toEqual({ title: 'one', n: 7 });
    for (const s of [a, c, late]) s.close();
  });
});
