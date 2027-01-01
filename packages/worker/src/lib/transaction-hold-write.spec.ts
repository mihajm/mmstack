/**
 * `write()` on a replica that keeps back what a transaction writes: its promise is for the owner's
 * answer to what the transaction sent, not for the moment nothing was sent yet.
 */
import { computed, Injector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  createTransaction,
  toStore,
  transactionHold,
} from '@mmstack/primitives/core';
import { createWorkerHost } from '@mmstack/worker/host';
import {
  storeFrontierEquals,
  type StoreFrontier,
} from '@mmstack/worker/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { manualLink } from '../testing/harness';
import { connectWorker } from './connect-worker';
import { workerStore } from './worker-store';

type Doc = {
  a: number;
  b: number;
  c?: unknown;
  more: Record<string, { n: number; m?: number }>;
};
const initial = (): Doc => ({ a: 0, b: 0, more: {} });

const told = (p: Promise<void>): { said: string } => {
  const out = { said: 'waits' };
  p.then(
    () => (out.said = 'resolved'),
    (e: Error) => (out.said = e.name),
  );
  return out;
};

async function setup() {
  const injector = TestBed.inject(Injector);
  const docs: ReturnType<typeof signal<Doc>>[] = [];
  const lines: ReturnType<typeof manualLink>[] = [];
  const worker = connectWorker(
    () => {
      const link = manualLink();
      const doc = signal<Doc>(docs.at(-1)?.() ?? initial());
      docs.push(doc);
      const host = createWorkerHost({
        stores: { doc },
        published: {
          shown: ({ frontiers }) =>
            computed(() => ({ a: doc().a, of: frontiers.doc() })),
        },
        hold: transactionHold(),
      });
      lines.push(link);
      host.connect(link.host);
      return link.client;
    },
    { injector, restart: 'manual' },
  );
  const replica = workerStore<Doc>(worker, 'doc', {
    injector,
    hold: transactionHold(),
  });
  const shown = workerStore<{ a: number; of: StoreFrontier }>(worker, 'shown', {
    injector,
  });
  const isDescribed = () => {
    const of = shown.value()?.of;
    return !!of && storeFrontierEquals(of, replica.applied());
  };
  const line = () => lines[lines.length - 1];
  const settle = async () => {
    await line().task();
    await line().pump();
  };
  await settle();
  /** Makes the owner refuse the write that was sent last. */
  const refuse = () => {
    const sent = line().up.pop();
    if (sent?.type !== 'store:sync') throw new Error('no write was sent');
    line().up.push({ ...sent, env: { ...sent.env, proto: -1 } });
  };
  const sent = () => line().up.filter((m) => m.type === 'store:sync').length;
  const owner = () => docs[docs.length - 1];
  const doc = () => owner()();
  return {
    doc,
    owner,
    worker,
    replica,
    shown,
    isDescribed,
    line,
    settle,
    refuse,
    sent,
  };
}

describe('write() inside a transaction that is kept back', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves when the owner holds what the transaction sent', async () => {
    const { doc, replica, line, settle, sent } = await setup();
    const txn = createTransaction();
    const one = txn.enter(() => told(replica.write((d) => d.a.set(1))));
    const two = txn.enter(() => told(replica.write((d) => d.b.set(2))));
    await settle();
    expect([one.said, two.said, doc().a]).toEqual(['waits', 'waits', 0]);
    txn.clear();
    await line().task();
    expect([one.said, two.said, sent()]).toEqual(['waits', 'waits', 1]);
    await settle();
    expect([one.said, two.said]).toEqual(['resolved', 'resolved']);
    expect(doc()).toEqual({ a: 1, b: 2, more: {} });
  });

  it('resolves after an abort: nothing of it is owed', async () => {
    const { doc, replica, settle } = await setup();
    const txn = createTransaction();
    const one = txn.enter(() => told(replica.write((d) => d.a.set(1))));
    await settle();
    expect(one.said).toBe('waits');
    txn.restore();
    await settle();
    expect([one.said, doc().a, replica.store.a()]).toEqual(['resolved', 0, 0]);
  });

  it('rejects when the owner refuses what the transaction sent, and is not listed', async () => {
    const { replica, line, settle, refuse } = await setup();
    const txn = createTransaction();
    const one = txn.enter(() => told(replica.write((d) => d.a.set(1))));
    txn.clear();
    await line().task();
    refuse();
    await settle();
    expect(one.said).toBe('WorkerWriteRefusedError');
    expect(replica.failedWrites()).toEqual([]);
    expect(replica.store.a()).toBe(0);
  });

  it('rejects when what the transaction sent cannot cross the port, whoever flushes it', async () => {
    for (const how of ['the tick', 'a later write()'] as const) {
      const { replica, settle } = await setup();
      const txn = createTransaction();
      const one = txn.enter(() => told(replica.write((d) => d.c.set(() => 1))));
      txn.clear();
      const later =
        how === 'the tick' ? undefined : told(replica.write((d) => d.b.set(2)));
      await settle();
      expect([how, one.said]).toEqual([how, 'DataCloneError']);
      if (later) expect(later.said).toBe('resolved');
      expect(replica.failedWrites()).toEqual([]);
    }
  });

  it('a store edit made before it in the task goes out by itself, and settles nothing', async () => {
    const { doc, replica, settle } = await setup();
    const txn = createTransaction();
    replica.store.b.set(5);
    const one = txn.enter(() => told(replica.write((d) => d.a.set(1))));
    await settle();
    expect([one.said, doc()]).toEqual(['waits', { a: 0, b: 5, more: {} }]);
    txn.clear();
    await settle();
    expect([one.said, doc().a]).toEqual(['resolved', 1]);
  });

  it('store edits that fail while it is kept back are listed, and do not reject it', async () => {
    const { doc, replica, line, settle, refuse } = await setup();
    const txn = createTransaction();
    replica.store.c.set(() => 1);
    const one = txn.enter(() => told(replica.write((d) => d.a.set(1))));
    await settle();
    replica.store.b.set(5);
    await line().task();
    refuse();
    await settle();
    expect(replica.failedWrites().map((f) => f.outcome)).toEqual([
      'unsent',
      'refused',
    ]);
    expect(one.said).toBe('waits');
    txn.clear();
    await settle();
    expect([one.said, doc()]).toEqual(['resolved', { a: 1, b: 0, more: {} }]);
  });

  it('is told by the end of its own transaction, not of another one', async () => {
    const { replica, settle } = await setup();
    const [one, two] = [createTransaction(), createTransaction()];
    const first = one.enter(() => told(replica.write((d) => d.a.set(1))));
    const second = two.enter(() => told(replica.write((d) => d.b.set(2))));
    one.clear();
    await settle();
    expect([first.said, second.said]).toEqual(['resolved', 'waits']);
    two.restore();
    await settle();
    expect(second.said).toBe('resolved');
  });

  it('a write beside an open transaction is told by its own envelope', async () => {
    const { doc, replica, settle } = await setup();
    const txn = createTransaction();
    txn.enter(() => replica.store.a.set(1));
    const one = told(replica.write((d) => d.b.set(2)));
    const nothing = told(replica.write(() => undefined));
    await settle();
    expect([one.said, nothing.said, doc()]).toEqual([
      'resolved',
      'resolved',
      { a: 0, b: 2, more: {} },
    ]);
    txn.restore();
  });

  it('a write that is kept back only in part waits for that part', async () => {
    const { doc, replica, settle } = await setup();
    for (const how of ['clear', 'restore'] as const) {
      const key = how;
      const txn = createTransaction();
      txn.enter(() => replica.store.more[key].set({ n: 1 }));
      const one = told(
        replica.write((d) => {
          d.b.set(2);
          d.more[key].m.set(3);
        }),
      );
      await settle();
      expect([how, one.said, doc().b]).toEqual([how, 'waits', 2]);
      txn[how]();
      await settle();
      expect([how, one.said]).toEqual([how, 'resolved']);
      expect(doc().more[key]).toEqual(
        how === 'clear' ? { n: 1, m: 3 } : undefined,
      );
      replica.store.b.set(0);
      await settle();
    }
  });

  it('a recipe that opens the transaction itself waits for its end', async () => {
    const { replica, settle } = await setup();
    const txn = createTransaction();
    const one = told(
      replica.write((d) => {
        txn.enter(() => d.a.set(1));
      }),
    );
    await settle();
    expect(one.said).toBe('waits');
    txn.clear();
    await settle();
    expect(one.said).toBe('resolved');
  });

  it('a transaction that ends without a net change leaves nothing to wait for', async () => {
    const { replica, settle, sent } = await setup();
    const txn = createTransaction();
    const one = txn.enter(() => told(replica.write((d) => d.a.set(1))));
    txn.enter(() => replica.store.a.set(0));
    txn.clear();
    expect(sent()).toBe(0);
    await settle();
    expect(one.said).toBe('resolved');
  });

  it('a recipe that throws leaves nothing kept back', async () => {
    const { doc, replica, settle } = await setup();
    const txn = createTransaction();
    txn.enter(() => {
      replica.store.b.set(2);
      expect(() =>
        replica.write((d) => {
          d.a.set(1);
          throw new Error('recipe');
        }),
      ).toThrow('recipe');
    });
    expect([replica.store.a(), replica.store.b()]).toEqual([0, 2]);
    await settle();
    expect(doc()).toEqual(initial());
    txn.clear();
    await settle();
    expect(doc()).toEqual({ a: 0, b: 2, more: {} });
  });

  describe('a worker that goes down', () => {
    it('while the write is kept back: the promise waits for the next worker', async () => {
      const { doc, worker, replica, line, settle } = await setup();
      const txn = createTransaction();
      const one = txn.enter(() => told(replica.write((d) => d.a.set(1))));
      worker.restart();
      await line().task();
      expect([one.said, replica.heldWrites()]).toEqual(['waits', 0]);
      await settle();
      expect([one.said, replica.store.a(), doc().a]).toEqual(['waits', 1, 0]);
      txn.clear();
      await settle();
      expect([one.said, doc().a, replica.failedWrites()]).toEqual([
        'resolved',
        1,
        [],
      ]);
    });

    it('and is still down when the transaction ends: sent after the next checkpoint', async () => {
      const { doc, worker, replica, line, settle } = await setup();
      const txn = createTransaction();
      const one = txn.enter(() => told(replica.write((d) => d.a.set(1))));
      worker.restart();
      txn.clear();
      await line().task();
      expect([one.said, replica.heldWrites()]).toEqual(['waits', 1]);
      worker.restart(); // what was never sent is still to be sent
      await line().task();
      expect([one.said, replica.heldWrites()]).toEqual(['waits', 1]);
      await settle();
      expect([one.said, doc().a, replica.heldWrites()]).toEqual([
        'resolved',
        1,
        0,
      ]);
    });

    it('drops it with a write() that waits on the same envelope: both reject', async () => {
      const { worker, replica, line } = await setup();
      replica.store.c.set(() => 1); // cannot be sent: the replica asks for a checkpoint
      await line().task();
      const txn = createTransaction();
      const one = txn.enter(() => told(replica.write((d) => d.a.set(1))));
      txn.clear();
      const two = told(replica.write(() => undefined));
      worker.restart();
      await line().task();
      expect([one.said, two.said, replica.heldWrites()]).toEqual([
        'WorkerCrashedError',
        'WorkerCrashedError',
        0,
      ]);
    });

    it('after it was sent and before the answer: it rejects', async () => {
      const { worker, replica, line } = await setup();
      const txn = createTransaction();
      const one = txn.enter(() => told(replica.write((d) => d.a.set(1))));
      txn.clear();
      await line().task();
      worker.restart();
      await line().task();
      expect([one.said, replica.failedWrites()]).toEqual([
        'WorkerCrashedError',
        [],
      ]);
    });
  });

  it('a replica that is destroyed over it rejects, and the end changes nothing', async () => {
    const { replica, settle } = await setup();
    const txn = createTransaction();
    const one = txn.enter(() => told(replica.write((d) => d.a.set(1))));
    replica.destroy();
    await settle();
    expect(one.said).toBe('AbortError');
    txn.clear();
    await settle();
    expect(one.said).toBe('AbortError');
  });

  it('a published result does not describe a replica that shows what it keeps back', async () => {
    const { replica, settle, isDescribed } = await setup();
    replica.store.b.set(1);
    await settle();
    expect(isDescribed()).toBe(true);
    const txn = createTransaction();
    txn.enter(() => replica.store.a.set(1));
    expect(isDescribed()).toBe(false);
    await settle();
    expect(isDescribed()).toBe(false);
    txn.clear();
    await settle();
    expect(isDescribed()).toBe(true);
  });

  it('nor does one that was computed from what the owner keeps back', async () => {
    const { owner, replica, settle, shown, isDescribed } = await setup();
    const doc = toStore(owner(), { injector: TestBed.inject(Injector) });
    const txn = createTransaction();
    txn.enter(() => doc.a.set(1));
    await settle();
    expect([shown.value()?.a, replica.store.a()]).toEqual([1, 0]);
    expect(isDescribed()).toBe(false);
    txn.clear();
    await settle();
    expect([shown.value()?.a, replica.store.a()]).toEqual([1, 1]);
    expect(isDescribed()).toBe(true);
  });
});
