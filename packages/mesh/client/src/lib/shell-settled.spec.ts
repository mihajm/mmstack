/**
 * Pins that `acked` and `whenAcked()` wait while the document shows something that is not sent: what
 * a call that raised could not take back. `isSettled(store)` tells the application of it. The raise
 * comes from `emit.added` inside an override; the document refuses to be set back while the test
 * holds its comparator. A handle and a seat run the same script.
 */
import { computed } from '@angular/core';
import { SIGNAL } from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import { createRelay, type Relay } from '@mmstack/mesh-protocol';
import { isSettled, store } from '@mmstack/primitives/core';
import { agentSeat } from './agent-seat';
import { meshSync } from './mesh-sync';
import { directTransport } from './transport';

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

const told = (p: Promise<void>): { said: string } => {
  const out = { said: 'waits' };
  p.then(
    () => (out.said = 'resolved'),
    (e: Error) => (out.said = e.message),
  );
  return out;
};

const shells = {
  mesh: (relay: Relay, added: () => 'whole') =>
    TestBed.runInInjectionContext(() => {
      const doc = store<Doc>(initial());
      const mesh = meshSync(doc, {
        room: 'r',
        writer: 'a',
        transport: directTransport(relay, { writer: 'a' }),
        emit: { added },
      });
      return { ...mesh, doc, stable: undefined };
    }),
  seat: (relay: Relay, added: () => 'whole') => {
    const seat = agentSeat<Doc>(initial(), {
      room: 'r',
      writer: 'a',
      transport: directTransport(relay, { writer: 'a' }),
      emit: { added },
    });
    return { ...seat, stable: () => seat.stableSnapshot() };
  },
};

describe.each(['mesh', 'seat'] as const)(
  '%s: a change shown and not sent',
  (kind) => {
    const world = async () => {
      const relay = createRelay();
      const on = { raises: false, refuses: false };
      const a = shells[kind](relay, () => {
        if (on.raises) throw new Error('the emit option raised');
        return 'whole';
      });
      const node = (
        a.doc as unknown as {
          [SIGNAL]: { equal: (x: unknown, y: unknown) => boolean };
        }
      )[SIGNAL];
      const equal = node.equal;
      node.equal = (x, y) => on.refuses || equal(x, y);
      await settle();
      expect(a.acked()).toBe(true);
      /** The change of an override that raised stays on the document until `mend`. */
      const leave = (): void => {
        on.raises = true;
        expect(() =>
          a.sync.override(() => {
            a.doc.items.set({ k: { n: 1 } });
            on.refuses = true;
          }),
        ).toThrow('the emit option raised');
        on.raises = false;
        expect(isSettled(a.doc)).toBe(false);
      };
      const mend = (): void => {
        on.refuses = false;
        // a call of the engine that tells the session nothing
        a.sync.captureFrontier();
        expect(isSettled(a.doc)).toBe(true);
      };
      return { relay, a, leave, mend };
    };

    it('is not acknowledged until it is taken back, and a waiter is told then', async () => {
      const { a, leave, mend } = await world();
      const seen = computed(() => a.acked());
      leave();
      expect(a.acked()).toBe(false);
      if (kind === 'mesh') expect(seen()).toBe(false);
      if (a.stable) expect(a.stable()).toBe(null);
      const waiter = told(a.whenAcked());
      await settle();
      expect(waiter.said).toBe('waits');
      mend();
      await settle();
      expect(waiter.said).toBe('resolved');
      expect(a.acked()).toBe(true);
      if (kind === 'mesh') expect(seen()).toBe(true);
      if (a.stable) expect(a.stable()?.doc).toEqual(initial());
      a.close();
    });

    it('a write beside it lands, and still waits with it', async () => {
      const { relay, a, leave, mend } = await world();
      leave();
      a.doc.title.set('mine');
      const waiter = told(a.whenAcked());
      await settle();
      expect({ acked: a.acked(), said: waiter.said }).toEqual({
        acked: false,
        said: 'waits',
      });
      mend();
      await settle();
      expect(waiter.said).toBe('resolved');
      const peer = agentSeat<Doc>(initial(), {
        room: 'r',
        writer: 'b',
        transport: directTransport(relay, { writer: 'b' }),
      });
      await settle();
      expect(peer.snapshot()).toEqual(a.doc());
      peer.close();
      a.close();
    });

    it('a waiter asked before it waits for the write, and then for it', async () => {
      const { a, leave, mend } = await world();
      a.doc.title.set('mine');
      const waiter = told(a.whenAcked());
      leave();
      await settle();
      expect(waiter.said).toBe('waits');
      mend();
      await settle();
      expect(waiter.said).toBe('resolved');
      a.close();
    });

    it('closed with it: not acknowledged, for good', async () => {
      const { a, leave } = await world();
      leave();
      const waiter = told(a.whenAcked());
      a.close();
      const later = told(a.whenAcked());
      await settle();
      expect({
        acked: a.acked(),
        waiter: waiter.said,
        later: later.said,
      }).toEqual({ acked: false, waiter: 'closed', later: 'closed' });
    });
  },
);
