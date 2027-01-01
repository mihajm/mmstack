import { Injector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  createStoreContext,
  createTransaction,
  isHolding,
  store,
  transactionHold,
} from '@mmstack/primitives/core';
import { createWorkerHost, type WorkerPortLike } from '@mmstack/worker/host';
import { describe, expect, it, vi } from 'vitest';
import { connectWorker } from './connect-worker';
import { workerStore } from './worker-store';

type Model = { name: string; age: number };

const tick = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setTimeout(r, 1));
};

const wire = async () => {
  const owned = store<Model>({ name: '', age: 0 }, createStoreContext());
  const { port1, port2 } = new MessageChannel();
  createWorkerHost({
    stores: { app: owned },
    published: { shown: owned.asReadonly() },
    port: port2,
    hold: transactionHold(),
  });
  const injector = TestBed.inject(Injector);
  const replica = TestBed.runInInjectionContext(() =>
    workerStore<Model>(
      connectWorker(() => port1 as unknown as WorkerPortLike, { injector }),
      'app',
      { injector, hold: transactionHold() },
    ),
  );
  await tick();
  return { owned, replica: replica.store };
};

describe('a worker store given a hold', () => {
  it.each(['the replica', 'the owner'])(
    'sends what a transaction wrote once it ends well, and nothing of one that aborts: %s writes',
    async (who) => {
      const warn = vi.spyOn(console, 'warn');
      const { owned, replica } = await wire();
      const [here, there] =
        who === 'the owner' ? [owned, replica] : [replica, owned];
      const seen: string[] = [];
      const look = async () => {
        await tick();
        seen.push(`${there.name()} ${there.age()}`);
      };
      const txn = createTransaction();
      txn.enter(() => here.name.set('ada'));
      await look();
      expect(isHolding(here)).toBe(true);
      txn.clear();
      await look();
      const other = createTransaction();
      other.enter(() => here.age.set(36));
      await look();
      other.restore();
      await look();
      expect(seen).toEqual([' 0', 'ada 0', 'ada 0', 'ada 0']);
      expect(here()).toEqual({ name: 'ada', age: 0 });
      // a published derivation is no store of the app's: it is asked for no hold
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    },
  );
});
