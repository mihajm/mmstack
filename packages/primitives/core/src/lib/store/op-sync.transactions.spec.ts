import { Injector, signal, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import {
  createTransaction,
  type Transaction,
  transactional,
} from '../concurrent/transaction';
import { tabSync } from '../tab-sync';
import { opSync, type OpEnvelope, syncedFork } from './op-sync';
import { createStoreContext, toStore } from './store';
import { transactionHold } from './transaction-hold';

type Doc = { a: number; b: number; c: number; l: number[] };
const START: Doc = { a: 0, b: 0, c: 0, l: [0, 0] };

const replica = (
  origin: string,
  isHeld = false,
  root: WritableSignal<Doc> = signal<Doc>(START),
) => {
  const doc = toStore(root, createStoreContext());
  const sync = opSync(doc as unknown as WritableSignal<Doc>, {
    origin,
    writer: origin,
    driver: () => ({ destroy: () => undefined }),
    ...(isHeld && { hold: transactionHold() }),
  });
  const sent: OpEnvelope[] = [];
  sync.subscribe((env) => sent.push(structuredClone(env)));
  return {
    doc,
    sync,
    sent,
    paths: () => sent.flatMap((e) => e.ops.map((op) => op.path.join('.'))),
  };
};
type Replica = ReturnType<typeof replica>;
const fromPeer = (write: (doc: Replica['doc']) => void): OpEnvelope => {
  const peer = replica('B');
  write(peer.doc);
  peer.sync.flush();
  return peer.sent[0];
};
const inside = (txn: Transaction, fn: () => void): void => {
  txn.enter(fn);
};
const abort = (txn: Transaction, me: Replica): void => {
  txn.restore();
  me.sync.flush();
};

describe('what a replica takes in is no write of an open transaction', () => {
  it.each([false, true])(
    'a peer write received inside a slice stays after the abort, and is not sent back (a hold: %s)',
    (isHeld) => {
      const me = replica('A', isHeld);
      const env = fromPeer((doc) => doc.a.set(7));
      const txn = createTransaction();
      inside(txn, () => me.sync.receive(env));
      abort(txn, me);
      expect(me.doc()).toEqual({ ...START, a: 7 });
      expect(me.sent).toEqual([]);
    },
  );

  it.each([false, true])(
    'own writes around it go with the abort, and the peer write stays (a hold: %s)',
    (isHeld) => {
      const me = replica('A', isHeld);
      const env = fromPeer((doc) => doc.a.set(7));
      const txn = createTransaction();
      inside(txn, () => {
        me.doc.b.set(1);
        me.sync.receive(env);
        me.doc.c.set(2);
      });
      expect(me.doc()).toEqual({ ...START, a: 7, b: 1, c: 2 });
      abort(txn, me);
      expect(me.doc()).toEqual({ ...START, a: 7 });
      expect(me.paths()).not.toContain('a');
    },
  );

  it('an own write over what came in goes back to that', () => {
    const me = replica('A');
    const env = fromPeer((doc) => doc.a.set(7));
    const txn = createTransaction();
    inside(txn, () => {
      me.sync.receive(env);
      me.doc.a.set(8);
    });
    abort(txn, me);
    expect(me.doc()).toEqual({ ...START, a: 7 });
  });

  it('a checkpoint loaded inside a slice stays after the abort', () => {
    const me = replica('A');
    const peer = replica('B');
    peer.doc.a.set(7);
    peer.sync.flush();
    const txn = createTransaction();
    inside(txn, () => me.sync.hydrate(peer.sync.snapshot()));
    abort(txn, me);
    expect(me.doc()).toEqual({ ...START, a: 7 });
    expect(me.sent).toEqual([]);
  });

  it('a tail restored inside a slice stays after the abort', () => {
    const before = replica('A');
    before.doc.a.set(7);
    before.sync.flush();
    const me = replica('A');
    const txn = createTransaction();
    inside(txn, () => me.sync.restore(before.sent));
    abort(txn, me);
    expect(me.doc()).toEqual({ ...START, a: 7 });
    expect(me.paths()).not.toContain('a');
  });

  it('a document set right again after a raise stays so after the abort', () => {
    const root = signal<Doc>(START);
    const set = root.set.bind(root);
    let isBroken = false;
    root.set = (next) => {
      if (!isBroken) return set(next);
      isBroken = false;
      set({ ...next, b: 99 });
      throw new Error('the document raises');
    };
    const me = replica('A', false, root);
    const env = fromPeer((doc) => doc.a.set(7));
    const txn = createTransaction();
    isBroken = true;
    inside(txn, () => expect(() => me.sync.receive(env)).toThrow('raises'));
    expect(me.doc()).toEqual(START);
    abort(txn, me);
    expect(me.doc()).toEqual(START);
    expect(me.sent).toEqual([]);
  });

  it('a sync of the signal beneath a store keeps the peer write too', () => {
    const root = signal<Doc>(START);
    const doc = toStore(root, createStoreContext());
    const sync = opSync(root, {
      origin: 'A',
      writer: 'A',
      driver: () => ({ destroy: () => undefined }),
    });
    const env = fromPeer((peer) => peer.a.set(7));
    const txn = createTransaction();
    inside(txn, () => {
      doc.b.set(1);
      sync.receive(env);
      doc.c.set(2);
    });
    txn.restore();
    expect(doc()).toEqual({ ...START, a: 7 });
  });

  it('a plain signal keeps what another tab wrote', () => {
    let tell: (value: number) => void = () => undefined;
    const count = transactional(signal(0));
    tabSync(count, {
      id: 'count',
      injector: TestBed.inject(Injector),
      bus: {
        subscribe: (_: string, listen: typeof tell) => {
          tell = listen;
          return { unsub: () => undefined, post: () => undefined };
        },
      } as never,
    });
    const txn = createTransaction();
    inside(txn, () => tell(7));
    txn.restore();
    expect(count()).toBe(7);
  });

  it('what the replica sends itself in a slice still goes with the abort', () => {
    const me = replica('A');
    const txn = createTransaction();
    inside(txn, () =>
      me.sync.emitOps([{ kind: 'set', path: ['a'], next: 5, prev: 0 }]),
    );
    expect(me.doc().a).toBe(5);
    abort(txn, me);
    expect(me.doc()).toEqual(START);

    const fork = syncedFork(me.sync, me.doc);
    fork.store.b.set(6);
    const other = createTransaction();
    inside(other, () => fork.commit());
    expect(me.doc().b).toBe(6);
    abort(other, me);
    expect(me.doc()).toEqual(START);
  });
});
