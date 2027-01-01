/**
 * What a transaction keeps back is shown here and in no room yet: `acked` and `whenAcked()` count it
 * as any other write that is still out. A handle and a seat run the same script.
 */
import { effect, Injector, runInInjectionContext } from '@angular/core';
import { SIGNAL } from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  type Relay,
  type RelayOptions,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  createTransaction,
  onTransactionClose,
  store,
  transactionHold,
  type WritableSignalStore,
} from '@mmstack/primitives/core';
import { agentSeat } from './agent-seat';
import { meshSync } from './mesh-sync';
import { mapJournalStore } from './testing/journal-kv';
import { directTransport } from './transport';

type Doc = { title: string; v: number; more: Record<string, { n: number }> };
const initial = (): Doc => ({ title: '', v: 0, more: {} });
const room = 'r';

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

/** A relay that answers a write once `answer()` was called; without `slow` it answers at once. */
const gated = (opt: Partial<RelayOptions> = {}) => {
  const waiting: (() => void)[] = [];
  let slow = false;
  const relay = createRelay({
    ...opt,
    onCommit: () =>
      slow ? new Promise<void>((yes) => waiting.push(yes)) : undefined,
  });
  return {
    relay,
    slow: () => (slow = true),
    answer: () => {
      slow = false;
      for (const yes of waiting.splice(0)) yes();
    },
  };
};

type Over = { readonly look?: (where: string) => void };
const make = (
  kind: 'mesh' | 'seat',
  relay: Relay,
  writer: string,
  over: Over = {},
) => {
  const { look } = over;
  const plain = directTransport(relay, { writer });
  let deliver: (msg: ServerMsg) => void = () => undefined;
  const eject = (reason: string): void =>
    deliver({ t: 'eject', room, writer, reason });
  const opt = {
    room,
    writer,
    hold: transactionHold({ onLost: () => look?.('lost') }),
    emit: {
      added: () => {
        look?.('added');
        return 'whole' as const;
      },
    },
    transport: () => {
      const t = plain();
      return {
        ...t,
        send: (msg: Parameters<typeof t.send>[0]) => {
          look?.(`send ${msg.t}`);
          t.send(msg);
        },
        onMessage: (cb: (msg: ServerMsg) => void) => {
          deliver = cb;
          return t.onMessage(cb);
        },
      };
    },
  };
  return TestBed.runInInjectionContext(() => {
    if (kind === 'seat') {
      const seat = agentSeat<Doc>(initial(), opt);
      return {
        ...seat,
        eject,
        doc: seat.doc as unknown as WritableSignalStore<Doc>,
      };
    }
    const doc = store<Doc>(initial());
    const mesh = meshSync(doc, opt);
    return { ...mesh, eject, doc };
  });
};

describe.each(['mesh', 'seat'] as const)('%s: a write kept back', (kind) => {
  const world = async () => {
    const gate = gated();
    const a = make(kind, gate.relay, 'a');
    const b = make('mesh', gate.relay, 'b');
    await settle();
    expect(a.acked()).toBe(true);
    return { ...gate, a, b };
  };

  it('is not acknowledged until the transaction has ended well and the room has it', async () => {
    const { a, b, slow, answer } = await world();
    slow();
    const txn = createTransaction();
    txn.enter(() => a.doc.title.set('draft'));
    expect(a.acked()).toBe(false);
    const waiter = told(a.whenAcked());
    await settle();
    expect([a.acked(), waiter.said]).toEqual([false, 'waits']);
    txn.clear();
    expect(a.acked()).toBe(false);
    await settle();
    expect([a.acked(), waiter.said, b.doc.title()]).toEqual([
      false,
      'waits',
      '',
    ]);
    answer();
    await settle();
    expect([a.acked(), waiter.said, b.doc.title()]).toEqual([
      true,
      'resolved',
      'draft',
    ]);
  });

  it('leaves nothing to wait for after an abort', async () => {
    const { a } = await world();
    const txn = createTransaction();
    txn.enter(() => a.doc.title.set('draft'));
    const waiter = told(a.whenAcked());
    await settle();
    expect(waiter.said).toBe('waits');
    txn.restore();
    expect(a.acked()).toBe(true);
    await settle();
    expect(waiter.said).toBe('resolved');
  });

  it('is waited for beside a write that is sent, whichever lands first', async () => {
    const { a, slow, answer } = await world();
    slow();
    a.doc.v.set(1);
    const waiter = told(a.whenAcked());
    const txn = createTransaction();
    txn.enter(() => a.doc.title.set('draft'));
    await settle();
    answer();
    await settle();
    expect([a.acked(), waiter.said]).toEqual([false, 'waits']);
    txn.clear();
    await settle();
    expect([a.acked(), waiter.said]).toEqual([true, 'resolved']);
  });

  it('a waiter waits while a second transaction still keeps something back', async () => {
    const { a } = await world();
    const [one, two] = [createTransaction(), createTransaction()];
    one.enter(() => a.doc.title.set('one'));
    two.enter(() => a.doc.v.set(2));
    const waiter = told(a.whenAcked());
    one.clear();
    await settle();
    expect([a.acked(), waiter.said]).toEqual([false, 'waits']);
    two.restore();
    await settle();
    expect([a.acked(), waiter.said]).toEqual([true, 'resolved']);
  });

  it('closeWhenAcked() closes after the end, with the write in the room', async () => {
    const { a, b } = await world();
    const txn = createTransaction();
    txn.enter(() => a.doc.title.set('last'));
    const closed = told(a.closeWhenAcked());
    await settle();
    expect([closed.said, a.status()]).toEqual(['waits', 'live']);
    txn.clear();
    await settle();
    expect([closed.said, a.status(), b.doc.title()]).toEqual([
      'resolved',
      'closed',
      'last',
    ]);
    expect(a.acked()).toBe(true);
  });

  it('counts as outstanding for good when the handle is closed or cleared over it', async () => {
    for (const how of ['close', 'clear'] as const) {
      const { a, b } = await world();
      const txn = createTransaction();
      txn.enter(() => a.doc.title.set('draft'));
      const waiter = told(a.whenAcked());
      if (how === 'close') a.close();
      else void a.clearOutbox();
      const why = how === 'close' ? 'closed' : 'cleared';
      await settle();
      expect([how, a.acked(), waiter.said]).toEqual([how, false, why]);
      txn.clear();
      await settle();
      expect([a.acked(), told(a.whenAcked()), b.doc.title()]).toEqual([
        false,
        { said: 'waits' },
        '',
      ]);
      const later = told(a.whenAcked());
      await settle();
      expect(later.said).toBe(why);
    }
  });

  it('an eject over it answers with its reason, for good', async () => {
    const { a } = await world();
    const txn = createTransaction();
    txn.enter(() => a.doc.title.set('draft'));
    const waiter = told(a.whenAcked());
    a.eject('banned');
    await settle();
    expect([a.status(), a.acked(), waiter.said]).toEqual([
      'ejected',
      false,
      'banned',
    ]);
    txn.restore();
    await settle();
    expect(a.acked()).toBe(false);
  });

  it('made after an eject it reads false at once, true again after an abort, and false for good after a good end', async () => {
    const { a } = await world();
    a.eject('banned');
    await settle();
    expect([a.status(), a.acked()]).toEqual(['ejected', true]);
    const one = createTransaction();
    one.enter(() => a.doc.title.set('draft'));
    await settle();
    expect(a.acked()).toBe(false);
    const refused = told(a.whenAcked());
    await settle();
    expect(refused.said).toBe('banned');
    one.restore();
    await settle();
    expect(a.acked()).toBe(true);
    const fine = told(a.whenAcked());
    await settle();
    expect(fine.said).toBe('resolved');

    const two = createTransaction();
    two.enter(() => a.doc.title.set('draft'));
    two.clear();
    expect(a.acked()).toBe(false);
    await settle();
    expect(a.acked()).toBe(false);
    a.close();
    expect(a.acked()).toBe(false);
  });

  it('held at a close that follows an eject it stays unacknowledged', async () => {
    const { a } = await world();
    a.eject('banned');
    await settle();
    const txn = createTransaction();
    txn.enter(() => a.doc.title.set('draft'));
    a.close();
    await settle();
    const later = told(a.whenAcked());
    await settle();
    expect([a.acked(), later.said]).toEqual([false, 'banned']);
  });

  it('no reader sees "all saved" on the way, and none sees it taken back', async () => {
    const seen: string[] = [];
    let a: ReturnType<typeof make> | undefined;
    let isLooking = false;
    const look = (where: string): void => {
      // a seat's answer flushes, which code that is only asked may not
      if (!a || !isLooking) return;
      isLooking = false;
      seen.push(`${where}: ${a.acked()}`);
      isLooking = true;
    };
    const { relay, slow, answer } = gated();
    a = make(kind, relay, 'a', { look });
    const { doc } = a;
    await settle();
    const node = (
      doc as unknown as {
        [SIGNAL]: { equal: (x: unknown, y: unknown) => boolean };
      }
    )[SIGNAL];
    const { equal } = node;
    node.equal = (x, y) => {
      look('equal');
      return equal(x, y);
    };
    runInInjectionContext(TestBed.inject(Injector), () =>
      effect(() => {
        doc();
        look('effect on the document');
      }),
    );
    if (kind === 'mesh')
      runInInjectionContext(TestBed.inject(Injector), () =>
        effect(() => void seen.push(`effect: ${a?.acked()}`)),
      );
    await settle();
    expect(seen.filter((s) => s.endsWith('false'))).toEqual([]);
    seen.length = 0;

    slow();
    const txn = createTransaction();
    txn.enter(() => {
      doc.more.set({ k: { n: 1 } });
      isLooking = true;
      look('in the slice');
    });
    onTransactionClose(txn, () => look('closing'));
    await settle();
    txn.clear();
    look('after the end');
    await settle();
    expect(seen.filter((s) => s.endsWith('true'))).toEqual([]);
    const places = new Set(seen.map((s) => s.split(':')[0]));
    for (const place of [
      'in the slice',
      'equal',
      'added',
      'closing',
      'after the end',
      'effect on the document',
      'send env',
    ])
      expect([...places]).toContain(place);
    isLooking = false;
    seen.length = 0;
    answer();
    await settle();
    look('last');
    expect(a.acked()).toBe(true);
    expect(seen.filter((s) => s.endsWith('false'))).toEqual([]);
  });
});

describe('mesh: a good end', () => {
  it('whose write cannot be taken up yet is still waited for', async () => {
    const { relay } = gated();
    let raises = false;
    const a = make('mesh', relay, 'a', {
      look: (where) => {
        if (raises && where === 'added') throw new Error('added raised');
      },
    });
    await settle();
    const txn = createTransaction();
    txn.enter(() => a.doc.more.set({ k: { n: 1 } }));
    const waiter = told(a.whenAcked());
    raises = true;
    txn.clear();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(waiter.said).toBe('waits');
    expect(a.acked()).toBe(false);
    raises = false;
    a.doc.v.set(1);
    await settle();
    expect([a.acked(), waiter.said]).toEqual([true, 'resolved']);
  });
});

describe.each(['mesh', 'seat'] as const)(
  '%s: a room generation cut',
  (kind) => {
    it('over a write kept back loses nothing of it: it has no number until the end', async () => {
      const relay = createRelay({ policy: { verifyCitations: true } });
      const a = make(kind, relay, 'a');
      const b = make('mesh', relay, 'b');
      await settle();
      b.doc.set({ title: 'seen', v: 1, more: {} });
      await settle();
      const txn = createTransaction();
      txn.enter(() => a.doc.title.set('draft'));
      await settle();
      expect(relay.cut(room, { reason: 'compaction' })).toBe(true);
      await settle();
      expect([a.doc.title(), a.acked(), b.doc.title()]).toEqual([
        'draft',
        false,
        'seen',
      ]);
      txn.clear();
      await settle();
      expect(a.acked()).toBe(true);
      expect([a.conflicts(), a.unstored()]).toEqual([[], []]);
      expect(b.doc()).toEqual({ title: 'draft', v: 1, more: {} });
    });
  },
);

describe('a transaction that was open before the boot had ended', () => {
  it('sends what it wrote by then as a plain edit, and its undo after an abort', async () => {
    const { relay } = gated();
    let go!: () => void;
    const ready = new Promise<void>((yes) => (go = yes));
    const b = make('mesh', relay, 'b');
    await settle();
    const doc = TestBed.runInInjectionContext(() => store<Doc>(initial()));
    const txn = createTransaction();
    const disk = mapJournalStore(new Map());
    const a = TestBed.runInInjectionContext(() =>
      meshSync(doc, {
        room,
        writer: 'a',
        transport: directTransport(relay, { writer: 'a' }),
        hold: transactionHold(),
        outbox: {
          key: 'k',
          crossTab: 'off',
          store: { ...disk, get: (key) => ready.then(() => disk.get(key)) },
        },
      }),
    );
    await settle();
    txn.enter(() => doc.title.set('draft'));
    go();
    await settle();
    expect(a.status()).toBe('live');
    expect([b.doc.title(), a.acked()]).toEqual(['draft', true]);
    txn.enter(() => doc.v.set(1));
    await settle();
    expect([b.doc.v(), a.acked()]).toEqual([0, false]);
    txn.restore();
    await settle();
    expect(doc()).toEqual(initial());
    expect(b.doc()).toEqual(initial());
    expect(a.acked()).toBe(true);
  });

  it('a seat too, for what is written before it has started', async () => {
    const { relay } = gated();
    const b = make('mesh', relay, 'b');
    await settle();
    const a = make('seat', relay, 'a');
    const txn = createTransaction();
    txn.enter(() => a.doc.title.set('draft'));
    await settle();
    expect([b.doc.title(), a.acked()]).toEqual(['draft', true]);
    txn.restore();
    await settle();
    expect([a.doc(), b.doc(), a.acked()]).toEqual([initial(), initial(), true]);
  });
});
