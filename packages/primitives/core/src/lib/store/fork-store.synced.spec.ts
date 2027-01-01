import { signal, untracked, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { createTransaction } from '../concurrent/transaction';
import { forkStore, merge3 } from './fork-store';
import { createHlcClock } from './hlc';
import { opSync, syncedFork, type OpEnvelope, type OpSync } from './op-sync';
import { extendStore, store } from './store';
import type { WritableSignalStore } from './types';

type Doc = Record<string, any>;

const storeOf = (value: Doc): WritableSignalStore<Doc> =>
  TestBed.runInInjectionContext(() => store<Doc>(value));

const replica = (origin: string, doc: WritableSignalStore<Doc>) => {
  let refuses = false;
  let left = Infinity;
  const sync = opSync(doc, {
    writer: `${origin}-writer`,
    origin,
    clock: createHlcClock(() => {
      if (refuses || left-- <= 0) throw new Error('no clock');
      return 1;
    }),
    driver: () => ({ destroy: () => undefined }),
  }) as OpSync;
  const out: OpEnvelope[] = [];
  sync.subscribe((env) => out.push(env));
  return {
    doc,
    sync,
    out,
    /** From now on nothing can be stamped, or can again. */
    refuse: (to: boolean) => {
      refuses = to;
    },
    /** So many more writes can be stamped. */
    allow: (writes: number) => {
      left = writes;
    },
  };
};

const pair = (value: Doc, doc = storeOf(value)) => {
  const me = replica('me', doc);
  const peer = replica('peer', storeOf(value));
  me.sync.seed();
  let toPeer = 0;
  let toMe = 0;
  const exchange = () => {
    me.sync.flush();
    peer.sync.flush();
    while (toPeer < me.out.length) peer.sync.receive(me.out[toPeer++]);
    while (toMe < peer.out.length) me.sync.receive(peer.out[toMe++]);
  };
  exchange();
  return { me, peer, exchange };
};

const writersAt = (sync: OpSync, key: string) =>
  sync
    .liveAt([key])
    .map((s) => s.origin)
    .sort();

describe('syncedFork: a commit whose call throws', () => {
  it('before it was stamped: the edits stay, the base is as before, and a retry sends them', () => {
    const { me } = pair({ x: 0, y: 0 });
    const fork = syncedFork(me.sync, me.doc);
    fork.store['x'].set(1);
    const sent = me.out.length;

    me.refuse(true);
    expect(() => fork.commit()).toThrow('no clock');
    expect(untracked(me.doc)).toEqual({ x: 0, y: 0 });
    expect(untracked(fork.store)).toEqual({ x: 1, y: 0 });
    me.doc['x'].set(7);
    me.doc['x'].set(0);
    expect(untracked(fork.store)).toEqual({ x: 1, y: 0 });

    me.refuse(false);
    fork.commit();
    expect(untracked(me.doc)).toEqual({ x: 1, y: 0 });
    expect(me.out.length).toBe(sent + 1);
  });

  it('before it was stamped, and code that is only asked read the fork meanwhile: the edits stay', () => {
    const doc = storeOf({ x: 0 });
    let read: (() => unknown) | undefined;
    const sync = opSync(doc, {
      writer: 'w',
      origin: 'me',
      clock: createHlcClock(() => {
        if (!read) return 1;
        read();
        throw new Error('no clock');
      }),
      driver: () => ({ destroy: () => undefined }),
    }) as OpSync;
    sync.seed();
    const fork = syncedFork(sync, doc);
    fork.store['x'].set(1);
    read = () => untracked(fork.store);
    expect(() => fork.commit()).toThrow('no clock');
    expect(untracked(fork.store)).toEqual({ x: 1 });
  });

  it('as its own write is stamped, after an older one was taken up as it opened: the edits stay', () => {
    const { me } = pair({ x: 0, y: 0 });
    const fork = syncedFork(me.sync, me.doc);
    fork.store['x'].set(1);
    me.doc['y'].set(5);
    const number = me.sync.watermark()['me'];
    me.allow(1);
    expect(() => fork.commit()).toThrow('no clock');
    expect(me.sync.watermark()['me']).toBe(number + 1);
    expect(untracked(me.doc)).toEqual({ x: 0, y: 5 });
    expect(untracked(fork.store)).toEqual({ x: 1, y: 5 });
  });

  it('as it opens, after an older write was taken up: the edits stay', () => {
    const { me } = pair({ x: 0, y: 0 });
    const fork = syncedFork(me.sync, me.doc);
    fork.store['x'].set(1);
    let told = 0;
    me.sync.subscribe(() => {
      if (++told === 1) throw new Error('told');
    });
    me.doc['y'].set(5);
    expect(() => fork.commit()).toThrow('told');
    expect(untracked(me.doc)).toEqual({ x: 0, y: 5 });
    expect(untracked(fork.store)).toEqual({ x: 1, y: 5 });
    fork.commit();
    expect(untracked(me.doc)).toEqual({ x: 1, y: 5 });
  });

  it('after it was stamped, by a subscriber: it was taken, and the fork is as a new one', () => {
    const { me, peer, exchange } = pair({ x: 0 });
    const fork = syncedFork(me.sync, me.doc);
    peer.sync.override(() => peer.doc['x'].set(9));
    fork.store['x'].set(1);
    exchange();
    const sent = me.out.length;
    me.sync.subscribe(() => {
      throw new Error('told');
    });
    expect(() => fork.commit()).toThrow('told');
    expect(me.out.length).toBe(sent + 1);
    expect(untracked(fork.store)).toEqual({ x: 9 });
    expect(writersAt(me.sync, 'x')).toEqual(['me', 'peer']);
    // it has observed the peer's write by now
    fork.store['x'].set(2);
    expect(() => fork.commit()).toThrow('told');
    expect(writersAt(me.sync, 'x')).toEqual(['me']);
  });
});

describe('syncedFork: a subscriber that uses the fork as its commit is told', () => {
  it('reads it: the fork shows the base, also when the commit lost', () => {
    const { me, peer, exchange } = pair({ x: 0 });
    const fork = syncedFork(me.sync, me.doc);
    fork.store['x'].set(1);
    peer.sync.override(() => peer.doc['x'].set(9));
    exchange();
    const seen: unknown[] = [];
    me.sync.subscribe(() => seen.push(untracked(fork.store), fork.ops()));
    fork.commit();
    expect(seen).toEqual([{ x: 9 }, []]);
  });

  it('writes it: that is an edit of a new fork and stays', () => {
    const { me } = pair({ x: 0, y: 0 });
    const fork = syncedFork(me.sync, me.doc);
    fork.store['x'].set(1);
    let told = 0;
    me.sync.subscribe(() => {
      if (++told === 1) fork.store['y'].set(2);
    });
    fork.commit();
    me.doc['x'].set(5);
    expect(untracked(fork.store)).toEqual({ x: 5, y: 2 });
    fork.commit();
    expect(untracked(me.doc)).toEqual({ x: 5, y: 2 });
  });

  it('writes and commits it: both writes go out, the second having observed what was there', () => {
    const { me, peer, exchange } = pair({ x: 0 });
    const fork = syncedFork(me.sync, me.doc);
    fork.store['x'].set(1);
    peer.sync.override(() => peer.doc['x'].set(9));
    exchange();
    let told = 0;
    me.sync.subscribe(() => {
      if (++told > 1) return;
      fork.store['x'].set(3);
      fork.commit();
    });
    fork.commit();
    expect(untracked(me.doc)).toEqual({ x: 3 });
    expect(untracked(fork.store)).toBe(untracked(me.doc));
    expect(writersAt(me.sync, 'x')).toEqual(['me']);
  });

  it('discards it: what it then shows is the base', () => {
    const { me } = pair({ x: 0 });
    const fork = syncedFork(me.sync, me.doc);
    fork.store['x'].set(1);
    me.sync.subscribe(() => fork.discard());
    fork.commit();
    me.doc['x'].set(4);
    expect(untracked(fork.store)).toEqual({ x: 4 });
  });
});

describe('syncedFork: a base that keeps a part it cannot give back', () => {
  it('the commit throws, that part is sent, and every edit stays', () => {
    const doc = extendStore(storeOf({ x: 0 }), {
      own: 0,
    }) as unknown as WritableSignalStore<Doc>;
    const { me } = pair({ x: 0, own: 0 }, doc);
    const fork = syncedFork(me.sync, doc);
    fork.store.set({ own: 0, q: 1 });
    expect(() => fork.commit()).toThrow('did not take the commit');
    expect(untracked(doc)).toEqual({ x: 0, own: 0, q: 1 });
    doc['x'].set(3);
    expect(untracked(fork.store)).toEqual({ own: 0, q: 1 });
  });
});

describe('syncedFork: a rebase and a discard that throw', () => {
  it.each(['rebase', 'discard'] as const)(
    'a %s that cannot observe the base leaves the fork as it was',
    (act) => {
      const { me } = pair({ x: 0, y: 0 });
      const fork = syncedFork(me.sync, me.doc);
      fork.store['x'].set(1);
      fork.store['y'].set(1);
      me.doc['x'].set(1);
      me.refuse(true);
      expect(() => fork[act]()).toThrow('no clock');
      me.refuse(false);
      me.doc['x'].set(5);
      expect(untracked(fork.store)).toEqual({ x: 1, y: 1 });
    },
  );
});

describe('syncedFork: a checkpoint is loaded while the fork is open', () => {
  const afterLoad = (load: (r: ReturnType<typeof pair>) => void) => {
    const r = pair({ x: 0 });
    const { me, peer, exchange } = r;
    peer.sync.override(() => peer.doc['x'].set(9));
    exchange();
    const fork = syncedFork(me.sync, me.doc);
    expect(untracked(fork.store)).toEqual({ x: 9 });
    fork.store['x'].set(1);
    load(r);
    fork.commit();
    return { x: untracked(me.doc)['x'], writers: writersAt(me.sync, 'x') };
  };

  it('control, nothing is loaded: the commit replaces the value the fork was made over', () => {
    expect(afterLoad(() => undefined)).toEqual({ x: 1, writers: ['me'] });
  });

  it('a hydrate with what the fork already saw: the commit still replaces that value', () => {
    expect(
      afterLoad(({ me, peer }) => me.sync.hydrate(peer.sync.snapshot())),
    ).toEqual({ x: 1, writers: ['me'] });
  });

  it('a hydrate with a write the fork has not seen: both stay, and the fold decides', () => {
    const { writers } = afterLoad(({ me, peer }) => {
      peer.sync.override(() => peer.doc['x'].set(10));
      me.sync.hydrate(peer.sync.snapshot());
    });
    expect(writers).toEqual(['me', 'peer']);
  });

  it('a hydrate inside the commit: what the fork saw is still replaced', () => {
    const { me, peer, exchange } = pair({ x: 0, y: 0 });
    peer.sync.override(() => peer.doc['x'].set(9));
    exchange();
    const seen = me.sync.captureFrontier();
    me.sync.commitScope(seen, () => {
      me.sync.hydrate(peer.sync.snapshot());
      me.doc['x'].set(1);
    });
    expect(untracked(me.doc)['x']).toBe(1);
    expect(writersAt(me.sync, 'x')).toEqual(['me']);
  });

  it('two hydrates: what the fork saw is still replaced', () => {
    const load = ({ me, peer }: ReturnType<typeof pair>) =>
      me.sync.hydrate(peer.sync.snapshot());
    expect(
      afterLoad((r) => {
        load(r);
        load(r);
      }),
    ).toEqual({ x: 1, writers: ['me'] });
  });

  it('a seed: the commit still replaces that value', () => {
    expect(afterLoad(({ me }) => me.sync.seed())).toEqual({
      x: 1,
      writers: ['me'],
    });
  });
});

describe('syncedFork: a strategy of its own', () => {
  it('a rebase moves what was observed and nothing the fork holds', () => {
    const { me, peer, exchange } = pair({ x: 0, y: 0 });
    const fork = syncedFork(me.sync, me.doc, { strategy: merge3 });
    fork.store['x'].set(1);
    peer.doc['x'].set(7);
    exchange();
    fork.rebase();
    expect(untracked(fork.store)).toEqual({ x: 1, y: 0 });
    fork.commit();
    expect(writersAt(me.sync, 'x')).toEqual(['me']);
    expect(untracked(fork.store)).toBe(untracked(me.doc));
  });
});

describe('forkStore: a transaction around some of the writes of a fork', () => {
  it('an abort takes back its own edits and keeps the ones made outside it', () => {
    const base = storeOf({ a: 0, b: 0, k: { m: 0, n: 0 } });
    const fork = forkStore(base);
    fork.store['b'].set(1);
    const tx = createTransaction();
    tx.enter(() => {
      fork.store['a'].set(2);
      fork.store['b'].set(2);
      fork.store['k']['m'].set(2);
    });
    fork.store['k']['n'].set(3);
    tx.enter(() => fork.store['k']['m'].set(4));
    tx.restore();
    expect(untracked(fork.store)).toEqual({ a: 0, b: 1, k: { m: 0, n: 3 } });
    base.set({ a: 8, b: 8, k: { m: 8, n: 8 } });
    expect(untracked(fork.store)).toEqual({ a: 8, b: 1, k: { m: 8, n: 3 } });
  });

  it('an abort leaves an edit made outside it at the same place', () => {
    const base = storeOf({ a: 0 });
    const fork = forkStore(base);
    const tx = createTransaction();
    tx.enter(() => fork.store['a'].set(2));
    fork.store['a'].set(3);
    tx.restore();
    expect(untracked(fork.store)).toEqual({ a: 3 });
  });

  it('a commit inside, an edit outside after it, and an abort: both drafts are there', () => {
    const base = storeOf({ a: 0, b: 0 });
    const fork = forkStore(base);
    fork.store['a'].set(1);
    const tx = createTransaction();
    tx.enter(() => fork.commit());
    fork.store['b'].set(1);
    tx.restore();
    expect(untracked(base)).toEqual({ a: 0, b: 0 });
    expect(untracked(fork.store)).toEqual({ a: 1, b: 1 });
  });
});

describe('forkStore: an abort beside a write in a record held as one edit', () => {
  it('a record the base has none of: the field of the transaction goes back, the other stays', () => {
    const base = storeOf({ items: {} });
    const fork = forkStore(base);
    fork.store['items']['k'].set({ title: 'a', age: 0, tags: { x: 1, y: 1 } });
    const tx = createTransaction();
    tx.set(fork.store['items']['k']['title'], 't');
    tx.set(fork.store['items']['k']['tags']['x'], 9);
    fork.store['items']['k']['age'].set(2);
    fork.store['items']['k']['tags']['y'].set(2);
    tx.restore();
    expect(untracked(fork.store)).toEqual({
      items: { k: { title: 'a', age: 2, tags: { x: 1, y: 2 } } },
    });
  });

  it('a record written over null', () => {
    const base = storeOf({ draft: null });
    const fork = forkStore(base);
    fork.store['draft'].set({ title: '', body: '' });
    const tx = createTransaction();
    tx.set(fork.store['draft']['title'], 'a guess');
    fork.store['draft']['body'].set('typed');
    tx.restore();
    fork.commit();
    expect(untracked(base)).toEqual({ draft: { title: '', body: 'typed' } });
  });

  it('a value that is no record: the last write stays, also when it equals the one taken back', () => {
    const base = storeOf({ a: 0 });
    const fork = forkStore(base);
    fork.store['a'].set(5);
    const tx = createTransaction();
    tx.set(fork.store['a'], 1);
    fork.store['a'].set(2);
    fork.store['a'].set(1);
    tx.restore();
    expect(untracked(fork.store)).toEqual({ a: 1 });
  });
});

describe('syncedFork: a rebase by someone else while a transaction is open', () => {
  it('the abort takes back the edits all the same', () => {
    const { me } = pair({ x: 0, y: 0 });
    const fork = syncedFork(me.sync, me.doc);
    fork.store['y'].set(4);
    const tx = createTransaction();
    tx.set(fork.store['x'], 1);
    fork.rebase();
    tx.restore();
    expect(untracked(fork.store)).toEqual({ x: 0, y: 4 });
  });

  it('it ended the edit of the transaction: the draft from before is back', () => {
    const { me } = pair({ x: 0, y: 0, k: { z: 0 } });
    const fork = syncedFork(me.sync, me.doc);
    fork.store['x'].set(5);
    fork.store['k']['z'].set(5);
    const tx = createTransaction();
    tx.set(fork.store['x'], 0);
    tx.set(fork.store['k']['z'], 0);
    fork.rebase();
    fork.store['y'].set(7);
    fork.rebase();
    tx.restore();
    expect(untracked(fork.store)).toEqual({ x: 5, y: 7, k: { z: 5 } });
  });

  it('it ended an edit the transaction had no part in: that one is over', () => {
    const { me } = pair({ x: 0, y: 0 });
    const fork = syncedFork(me.sync, me.doc);
    fork.store['x'].set(5);
    const tx = createTransaction();
    tx.set(fork.store['y'], 1);
    me.doc['x'].set(5);
    fork.rebase();
    tx.restore();
    me.doc['x'].set(6);
    expect(untracked(fork.store)).toEqual({ x: 6, y: 0 });
  });

  it('it ended an edit another wrote over the one of the transaction: that one is over too', () => {
    const { me } = pair({ x: 0 });
    const fork = syncedFork(me.sync, me.doc);
    const tx = createTransaction();
    tx.set(fork.store['x'], 1);
    fork.store['x'].set(3);
    me.doc['x'].set(3);
    fork.rebase();
    tx.restore();
    me.doc['x'].set(4);
    expect(untracked(fork.store)).toEqual({ x: 4 });
  });

  it('it split the record of the transaction: the record goes', () => {
    const { me } = pair({ k: { a: 0, b: 0 } });
    const fork = syncedFork(me.sync, me.doc);
    fork.store['k'].set(3);
    const tx = createTransaction();
    tx.set(fork.store['k'], { a: 1, b: 1 });
    fork.rebase();
    me.doc['k']['a'].set(1);
    fork.rebase();
    tx.restore();
    expect(untracked(fork.store)).toEqual({ k: 3 });
  });

  it('it ended edits of two transactions: each abort brings its draft back', () => {
    const { me } = pair({ x: 0, y: 0 });
    const fork = syncedFork(me.sync, me.doc);
    fork.store.set({ x: 5, y: 5 });
    const first = createTransaction();
    const second = createTransaction();
    first.set(fork.store['x'], 0);
    second.set(fork.store['y'], 0);
    fork.rebase();
    first.restore();
    expect(untracked(fork.store)).toEqual({ x: 5, y: 0 });
    second.restore();
    expect(untracked(fork.store)).toEqual({ x: 5, y: 5 });
  });

  it('a discard after it: nothing comes back', () => {
    const { me } = pair({ x: 0, y: 0 });
    const fork = syncedFork(me.sync, me.doc);
    fork.store['x'].set(5);
    const tx = createTransaction();
    tx.set(fork.store['x'], 0);
    fork.rebase();
    fork.discard();
    fork.store['y'].set(1);
    tx.restore();
    expect(untracked(fork.store)).toEqual({ x: 0, y: 1 });
  });
});

describe('forkStore: values and their objects', () => {
  it('a symbol key stays when a key beside it is removed or changed', () => {
    const tag = Symbol('tag');
    const tagOf = (value: Doc) => value['k'][tag as unknown as string];
    const base = storeOf({ k: { a: 1, b: 1, c: 1, [tag]: 'mine' } });
    const fork = forkStore(base);
    fork.store['k'].update(({ b: _, ...rest }: Doc) => rest);
    expect(tagOf(untracked(fork.store))).toBe('mine');
    fork.store['k']['a'].set(2);
    fork.commit();
    expect(untracked(base)['k']).toEqual({ a: 2, c: 1, [tag]: 'mine' });

    const turned = storeOf({ k: null });
    const over = forkStore(turned);
    over.store['k'].set({ a: 1, b: 1, [tag]: 'mine' });
    turned['k'].set({ b: 0, a: 0 });
    expect(Object.keys(untracked(over.store)['k'])).toEqual(['b', 'a']);
    expect(tagOf(untracked(over.store))).toBe('mine');

    const whole = forkStore(storeOf({ k: null }));
    whole.store['k'].set({ a: 1, b: 1, [tag]: 'mine' });
    const tx = createTransaction();
    tx.set(whole.store['k']['a'], 2);
    whole.store['k'].update(({ b: _, ...rest }: Doc) => rest);
    tx.restore();
    expect(untracked(whole.store)['k']).toEqual({ a: 1, [tag]: 'mine' });
  });

  it('a part that did not change keeps its object when the base changes elsewhere', () => {
    const base = storeOf({ x: 0, k: { m: 0, n: { p: 0 } }, l: [1] });
    const fork = forkStore(base);
    fork.store['k']['m'].set(1);
    const k = untracked(fork.store['k']);
    base['x'].set(1);
    fork.store['x'].set(2);
    expect(untracked(fork.store['k'])).toBe(k);
    expect(k.n).toBe(untracked(base)['k'].n);
    expect(untracked(fork.store)['l']).toBe(untracked(base)['l']);
  });

  it('a removed key and a key that holds undefined are different edits', () => {
    const base = storeOf({ a: 1, b: 1 });
    const fork = forkStore(base);
    fork.store.set({ b: undefined });
    expect(Object.keys(untracked(fork.store))).toEqual(['b']);
    expect(fork.ops()).toEqual([
      { kind: 'delete', path: ['a'], prev: 1 },
      { kind: 'set', path: ['b'], next: undefined, prev: 1 },
    ]);
    fork.commit();
    expect(Object.keys(untracked(base))).toEqual(['b']);
  });

  it('an edit the base meets in its own order: the fork shows the object of the base', () => {
    const base = storeOf({ l: [0] });
    const fork = forkStore(base);
    fork.store['k'].set({ b: { c: [1] }, a: 1 });
    fork.store['l'].set([1]);
    base.set({ l: [1], k: { a: 1, b: { c: [1] } } });
    expect(untracked(fork.store)).toBe(untracked(base));
    base.set({ l: [1], k: { a: 2, b: { c: [1] } } });
    expect(untracked(fork.store)).toEqual({
      l: [1],
      k: { a: 1, b: { c: [1] } },
    });
    expect(untracked(fork.store)['k'].b).toBe(untracked(base)['k'].b);
  });

  it('a fresh copy of an array, written: that is no edit', () => {
    const base = storeOf({ l: [{ a: 1 }] });
    const fork = forkStore(base);
    fork.store['l'].set([{ a: 1 }]);
    base['l'].set([{ a: 2 }]);
    expect(untracked(fork.store)).toBe(untracked(base));
  });

  it('a record written whole keeps its own order for when the base holds none', () => {
    const base = storeOf({});
    const fork = forkStore(base);
    fork.store['k'].set({ b: 2, a: 1 });
    base.set({ k: { a: 0, b: 0 } });
    fork.store['k']['a'].set(3);
    expect(Object.keys(untracked(fork.store)['k'])).toEqual(['a', 'b']);
    base.set({});
    expect(untracked(fork.store)).toEqual({ k: { a: 3, b: 2 } });
    expect(Object.keys(untracked(fork.store)['k'])).toEqual(['b', 'a']);
  });

  it('an own key named __proto__ stays a key, over a record and in a new one', () => {
    const text = '{"a":0,"k":{"__proto__":{"z":1},"c":1}}';
    const base = storeOf(JSON.parse('{"a":0,"k":{"__proto__":{"z":0}}}'));
    const fork = forkStore(base);
    fork.store.set(JSON.parse(text));
    expect(JSON.stringify(untracked(fork.store))).toBe(text);
    base['a'].set(5);
    expect(Object.getPrototypeOf(untracked(fork.store)['k'])).toBe(
      Object.prototype,
    );
    expect(untracked(fork.store)['k'].z).toBeUndefined();

    const bare = storeOf({ k: { c: 1 } });
    const other = forkStore(bare);
    other.store.set(JSON.parse('{"k":{"c":1,"__proto__":{"z":1}}}'));
    expect(untracked(other.store)['k'].z).toBeUndefined();
    expect(Object.hasOwn(untracked(other.store)['k'], '__proto__')).toBe(true);
  });

  it('a value that is no plain data is an edit by its reference', () => {
    const at = new Date(0);
    const base = storeOf({ at, k: { at } });
    const fork = forkStore(base);
    fork.store['at'].set(new Date(0));
    expect(untracked(fork.store)['at']).not.toBe(at);
    expect(untracked(fork.store)['k']).toBe(untracked(base)['k']);
  });

  it('a fork of a fork commits into the edits of the first', () => {
    const base = storeOf({ x: 0, y: 0 });
    const first = forkStore(base);
    const second = forkStore(first.store);
    second.store['x'].set(1);
    second.commit();
    expect(untracked(base)).toEqual({ x: 0, y: 0 });
    base['x'].set(5);
    expect(untracked(second.store)).toEqual({ x: 1, y: 0 });
    first.commit();
    expect(untracked(base)).toEqual({ x: 1, y: 0 });
  });

  it('a write that is not taken says so, and names what a store may do with it', () => {
    const base = TestBed.runInInjectionContext(() =>
      store<Doc>({ x: 0 }, { equal: () => true }),
    );
    const fork = forkStore(base);
    fork.store['x'].set(1);
    expect(() => fork.commit()).toThrow('the store did not take the commit');
    expect(untracked(fork.store)).toEqual({ x: 1 });
  });
});

describe('createTransaction: two slices that wrote one store', () => {
  it('another writer puts the value of the first slice back over the second: an abort leaves it', () => {
    const doc = storeOf({ x: 0, k: { z: 0 }, y: 0 });
    const tx = createTransaction();
    tx.enter(() => doc.set({ x: 1, k: { z: 1 }, y: 1 }));
    tx.enter(() => doc.set({ x: 2, k: { z: 2 }, y: 1 }));
    doc['x'].set(1);
    doc['k']['z'].set(1);
    tx.restore();
    expect(untracked(doc)).toEqual({ x: 1, k: { z: 1 }, y: 0 });
  });

  it('the same over three slices, one of which wrote the value of the last before', () => {
    const doc = storeOf({ x: 0 });
    const tx = createTransaction();
    for (const to of [1, 2, 1, 2]) tx.enter(() => doc['x'].set(to));
    doc['x'].set(1);
    tx.restore();
    expect(untracked(doc)).toEqual({ x: 1 });
  });

  it('the same, and another wrote that place between the slices too', () => {
    const doc = storeOf({ x: 0 });
    const tx = createTransaction();
    tx.set(doc['x'], 1);
    doc['x'].set(5);
    tx.set(doc['x'], 2);
    doc['x'].set(1);
    tx.restore();
    expect(untracked(doc)).toEqual({ x: 1 });
  });

  it('the same, and a slice that did not write that place stands between', () => {
    const doc = storeOf({ x: 0, y: 0 });
    const tx = createTransaction();
    tx.set(doc['x'], 1);
    doc['x'].set(5);
    tx.set(doc['y'], 1);
    doc['y'].set(5);
    tx.set(doc['x'], 2);
    doc['x'].set(1);
    tx.restore();
    expect(untracked(doc)).toEqual({ x: 1, y: 5 });
  });

  it('another writer replaced what the first slice wrote: an abort leaves all of it', () => {
    const doc = storeOf({ sel: { id: 0, n: 0 } });
    const tx = createTransaction();
    tx.set(doc['sel'], null);
    doc['sel'].set({ id: 2, n: 1 });
    tx.set(doc['sel']['n'], 0);
    doc['sel']['n'].set(2);
    tx.restore();
    expect(untracked(doc)).toEqual({ sel: { id: 2, n: 2 } });
  });

  it('three slices replaced a record and another writer removed a key of it: the rest is as before', () => {
    const doc = storeOf({ u: { m: 0, n: 0 } });
    const tx = createTransaction();
    tx.set(doc['u'], { m: 1, n: 1 });
    tx.set(doc['u'], 1);
    tx.set(doc['u'], { m: 0, n: 0 });
    doc['u'].set({ m: 0 });
    tx.restore();
    expect(untracked(doc)).toEqual({ u: { m: 0 } });
  });

  it('the write of another transaction between them stays, and goes when that one aborts too', () => {
    const doc = storeOf({ x: 0, y: 0, z: 0 });
    const first = createTransaction();
    const second = createTransaction();
    first.set(doc['x'], 1);
    second.set(doc['x'], 2);
    second.set(doc['y'], 2);
    first.set(doc['x'], 3);
    first.set(doc['z'], 3);
    first.restore();
    expect(untracked(doc)).toEqual({ x: 2, y: 2, z: 0 });
    second.restore();
    expect(untracked(doc)['y']).toBe(0);
  });

  it('another transaction wrote over a slice, hands its value back, and the first aborts too', () => {
    const doc = storeOf({ a: { p: 0, q: 0 } });
    const first = createTransaction();
    const second = createTransaction();
    first.set(doc['a']['p'], 1);
    doc['a']['q'].set(2);
    first.set(doc['a'], { p: 3, q: 4 });
    second.set(doc['a'], { p: 5, q: 6 });
    first.set(doc['a']['p'], 7);
    second.restore();
    expect(untracked(doc)).toEqual({ a: { p: 7, q: 4 } });
    first.restore();
    expect(untracked(doc)['a']['q']).toBe(2);
  });

  it('others wrote elsewhere between two slices that replaced a record: it is as before', () => {
    const doc = storeOf({ u: { m: 0, n: 0 }, y: 0 });
    const tx = createTransaction();
    tx.set(doc['u'], 2);
    doc['y'].set(1);
    tx.set(doc['u'], { m: 1, n: 1 });
    doc['u']['n'].set(5);
    tx.restore();
    expect(untracked(doc)).toEqual({ u: { m: 0, n: 5 }, y: 1 });
  });

  it('slices that are recorded each in their own way are undone each in their own way', () => {
    type Merge = (...of: unknown[]) => unknown;
    const undo = (
      slices: readonly (readonly [Doc, Merge | undefined])[],
      after?: Doc,
    ) => {
      const sig = signal<unknown>({ a: 0, b: 0 });
      const tx = createTransaction();
      for (const [value, reconcile] of slices)
        tx.enter(() => {
          tx.record(sig, reconcile && { reconcile });
          sig.set(value);
        });
      if (after) sig.set(after);
      tx.restore();
      return sig();
    };
    const merge = merge3 as Merge;
    const keep: Merge = (_mine, current) => current;

    const between = [
      [{ a: 1, b: 0 }, merge],
      [{ a: 2, b: 0 }, undefined],
      [{ a: 3, b: 0 }, merge],
    ] as const;
    expect(undo(between)).toEqual({ a: 0, b: 0 });
    // the middle one holds no more what it wrote, so it is left, and the value it found with it
    expect(undo(between, { a: 3, b: 9 })).toEqual({ a: 2, b: 9 });
    expect(
      undo([
        [{ a: 1, b: 0 }, merge],
        [{ a: 1, b: 1 }, keep],
      ]),
    ).toEqual({ a: 0, b: 1 });
  });

  it('how often the merge is asked goes by how often others wrote, not by the slices, and grows with it in line', () => {
    const asked = (slices: number, others: readonly number[]) => {
      let calls = 0;
      const reconcile = (mine: unknown, current: unknown, pre: unknown) => {
        calls++;
        return merge3(mine, current, pre);
      };
      const sig = signal<Doc>({ x: 0, y: 0 });
      const tx = createTransaction();
      for (let i = 1; i <= slices; i++) {
        tx.enter(() => {
          tx.record(sig as WritableSignal<unknown>, { reconcile });
          sig.update((v) => ({ ...v, x: i }));
        });
        if (others.includes(i)) sig.update((v) => ({ ...v, y: i }));
      }
      tx.restore();
      expect(sig()).toEqual({ x: 0, y: others.at(-1) ?? 0 });
      return calls;
    };
    expect(asked(400, [])).toBe(1);
    expect(asked(400, [400])).toBe(1);
    const four = [1, 100, 200, 399];
    expect(asked(400, four)).toBe(asked(1600, four));
    const every = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    expect(asked(400, every(400))).toBeLessThanOrEqual(7 * 400);
  });

  it('a plain signal is untouched by that', () => {
    const sig = signal(0);
    const tx = createTransaction();
    tx.set(sig, 1);
    tx.set(sig, 2);
    tx.restore();
    expect(untracked(sig)).toBe(0);
  });
});
