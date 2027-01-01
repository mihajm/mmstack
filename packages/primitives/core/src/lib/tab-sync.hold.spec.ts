import {
  createEnvironmentInjector,
  EnvironmentInjector,
  type WritableSignal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { createTransaction } from './concurrent/transaction';
import { isHolding, store, transactionHold } from './store/public_api';
import { tabSync, type TabSyncBus } from './tab-sync';

type Doc = { title: string; x: number };

const tabs = () => {
  const listeners = new Set<(value: unknown) => void>();
  const sent: unknown[] = [];
  const bus = (): TabSyncBus => ({
    subscribe: (_id, cb) => {
      const own = cb as (value: unknown) => void;
      listeners.add(own);
      return {
        unsub: () => void listeners.delete(own),
        post: (value) => {
          sent.push(value);
          for (const other of [...listeners]) if (other !== own) other(value);
        },
      };
    },
  });
  const open = () => {
    const injector = createEnvironmentInjector(
      [],
      TestBed.inject(EnvironmentInjector),
    );
    const doc = store<Doc>({ title: '', x: 0 }, { injector });
    tabSync(doc as unknown as WritableSignal<Doc>, {
      id: 'doc',
      injector,
      bus: bus(),
      helloTimeoutMs: 0,
      hold: transactionHold(),
    });
    vi.advanceTimersByTime(300);
    return doc;
  };
  return { open, sent };
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('tabSync given a hold', () => {
  it('sends what a transaction wrote once it ends well, and nothing of one that aborts', () => {
    const { open, sent } = tabs();
    const [here, there] = [open(), open()];
    TestBed.tick();
    const before = sent.length;
    const txn = createTransaction();
    txn.enter(() => here.title.set('draft'));
    TestBed.tick();
    expect([isHolding(here), there.title(), sent.length]).toEqual([
      true,
      '',
      before,
    ]);
    txn.clear();
    TestBed.tick();
    expect([isHolding(here), there.title(), sent.length]).toEqual([
      false,
      'draft',
      before + 1,
    ]);
    const other = createTransaction();
    other.enter(() => here.x.set(1));
    TestBed.tick();
    other.restore();
    TestBed.tick();
    expect([here.x(), there.x(), sent.length]).toEqual([0, 0, before + 1]);
  });
});
