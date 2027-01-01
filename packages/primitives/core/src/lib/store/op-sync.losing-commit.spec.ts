import { signal, type WritableSignal } from '@angular/core';
import { describe, expect, it } from 'vitest';
import { createTransaction } from '../concurrent/transaction';
import { type OpEnvelope, opSync, syncedFork } from './op-sync';
import { createStoreContext, toStore } from './store';
import { transactionHold } from './transaction-hold';

type Row = { a: number; b: number };
type Doc = { l: Row[] };
const START: Doc = {
  l: [
    { a: 0, b: 0 },
    { a: 0, b: 0 },
  ],
};

const world = () => {
  let p = 0;
  return (origin: string, isHeld = false) => {
    const root = signal<Doc>(START);
    const doc = toStore(root, createStoreContext());
    const sync = opSync(doc as unknown as WritableSignal<Doc>, {
      origin,
      writer: origin,
      emit: { arrays: 'index' },
      driver: () => ({ destroy: () => undefined }),
      clock: { next: () => ({ p: ++p, l: 0 }), observe: () => undefined },
      ...(isHeld && { hold: transactionHold() }),
    });
    const sent: OpEnvelope[] = [];
    sync.subscribe((env) => sent.push(structuredClone(env)));
    return { doc, sync, sent, list: () => doc().l };
  };
};

describe('a commit that loses to an override its fork had not met takes nothing away', () => {
  const run = (isOverride: boolean, isHeld: boolean) => {
    const make = world();
    const [me, peer, other] = [make('D', isHeld), make('B'), make('C')];
    const cell = () =>
      me.sync.emitOps([{ kind: 'set', path: ['l', 0, 'a'], next: 102 }]);
    if (isOverride) me.sync.override(cell);
    else cell();
    const fork = syncedFork(me.sync, me.doc);
    fork.store.l.set([
      { a: 102, b: 103 },
      { a: 0, b: 0 },
      { a: 9, b: 9 },
    ]);
    const whole = [
      { a: 0, b: 7 },
      { a: 0, b: 0 },
    ];
    peer.sync.override(() =>
      peer.sync.emitOps([{ kind: 'set', path: ['l'], next: whole }]),
    );
    me.sync.receive(peer.sent[0]);
    const before = me.list();
    expect(before[0]).toEqual({ a: 102, b: 7 });
    if (isHeld) {
      const txn = createTransaction();
      txn.enter(() => fork.commit());
      txn.clear();
    } else fork.commit();
    me.sync.flush();
    const envs = [me.sent[0], peer.sent[0], ...me.sent.slice(1)];
    for (const env of envs) other.sync.receive(env);
    expect(me.list()).toEqual(before);
    expect(other.list()).toEqual(before);
    return me.sent.slice(1).flatMap((e) => e.ops);
  };

  for (const isHeld of [false, true])
    for (const isOverride of [true, false])
      it(`an index write beneath stays (${isOverride ? 'an override' : 'a plain one'}${isHeld ? ', in a held transaction' : ''})`, () => {
        const ops = run(isOverride, isHeld);
        expect(ops.map(({ kind, epoch }) => [kind, epoch])).toEqual([
          ['set', 0],
        ]);
      });
});

type Tree = { q?: unknown; r?: unknown };
const TREE: Tree = { q: 0, r: { x: { a: 0 } } };

describe('a commit of a record or a plain value that loses to an override its fork had not met', () => {
  const rooms = (isHeld = false, start: Tree = TREE) => {
    let p = 0;
    const make = (origin: string, held = false) => {
      const root = signal<Tree>(start);
      const doc = toStore(root, createStoreContext());
      const sync = opSync(doc as unknown as WritableSignal<Tree>, {
        origin,
        writer: origin,
        driver: () => ({ destroy: () => undefined }),
        clock: { next: () => ({ p: ++p, l: 0 }), observe: () => undefined },
        ...(held && { hold: transactionHold() }),
      });
      const sent: OpEnvelope[] = [];
      sync.subscribe((env) => sent.push(structuredClone(env)));
      const set = (path: (string | number)[], next: unknown) =>
        sync.emitOps([{ kind: 'set', path, next }]);
      return { doc: doc as any, sync, sent, set, at: () => root() };
    };
    return { me: make('D', isHeld), peer: make('B'), make };
  };
  type Room = ReturnType<typeof rooms>['me'];
  const pass = (from: Room, to: Room) => to.sync.receive(from.sent.at(-1)!);
  const within = (isHeld: boolean, run: () => void) => {
    if (!isHeld) return run();
    const txn = createTransaction();
    txn.enter(run);
    txn.clear();
  };
  const told = (envs: readonly OpEnvelope[]) =>
    envs.flatMap((e) =>
      e.ops.map((o) => `${o.kind} ${o.path.join('.')} ${o.epoch}`),
    );
  /** Every order that keeps the writes of each author in theirs, on somebody who starts with nothing. */
  const orders = (mine: OpEnvelope[], theirs: OpEnvelope[]): OpEnvelope[][] =>
    !mine.length || !theirs.length
      ? [[...mine, ...theirs]]
      : [
          ...orders(mine.slice(1), theirs).map((o) => [mine[0], ...o]),
          ...orders(mine, theirs.slice(1)).map((o) => [theirs[0], ...o]),
        ];
  const isSameEverywhere = (
    { me, peer, make }: ReturnType<typeof rooms>,
    want: unknown,
  ) => {
    me.sync.flush();
    expect(me.at()).toEqual(want);
    orders(me.sent, peer.sent).forEach((envs, i) => {
      const other = make(`C${i}`);
      for (const env of envs) other.sync.receive(env);
      expect(other.at()).toEqual(want);
    });
  };
  const WHOLE = { x: { a: 0, b: 7 } };
  const AFTER = { q: 0, r: { x: { a: 102, b: 7 } } };

  for (const isHeld of [false, true])
    for (const isOverride of [true, false]) {
      const name = `${isOverride ? 'an override' : 'a plain write'} beneath${isHeld ? ', in a held transaction' : ''}`;
      const start = () => {
        const all = rooms(isHeld);
        const { me, peer } = all;
        const cell = () => me.set(['r', 'x', 'a'], 102);
        if (isOverride) me.sync.override(cell);
        else cell();
        const fork = syncedFork(me.sync, me.doc) as any;
        return {
          ...all,
          fork,
          override: () => {
            peer.sync.override(() => peer.set(['r'], WHOLE));
            pass(peer, me);
            expect(me.at()).toEqual(AFTER);
          },
        };
      };
      it(`a plain value over a record: ${name}`, () => {
        const all = start();
        all.fork.store.r.set(5);
        all.override();
        within(isHeld, () => all.fork.commit());
        isSameEverywhere(all, AFTER);
        expect(told(all.me.sent.slice(1))).toEqual(['set r 0']);
      });
      it(`a scope: ${name}`, () => {
        const all = start();
        const frontier = all.me.sync.captureFrontier();
        all.override();
        within(isHeld, () =>
          all.me.sync.commitScope(frontier, () => all.me.set(['r'], 5)),
        );
        isSameEverywhere(all, AFTER);
      });
      it(`one that wins clears what it did: ${name}`, () => {
        const all = start();
        all.fork.store.r.set(5);
        all.peer.set(['r'], WHOLE);
        pass(all.peer, all.me);
        within(isHeld, () => all.fork.commit());
        all.me.sync.flush();
        expect(told(all.me.sent.slice(1))).toEqual([
          'set r 0',
          `clear r.x.a ${isOverride ? 1 : 0}`,
        ]);
        expect(all.me.at()).toEqual({ q: 0, r: 5 });
      });
      it(`one whose fork had met the override wins: ${name}`, () => {
        const all = start();
        all.override();
        all.fork.rebase();
        all.fork.store.r.set(5);
        within(isHeld, () => all.fork.commit());
        all.me.sync.flush();
        expect(told(all.me.sent.slice(1))).toEqual([
          'set r 1',
          `clear r.x.a ${isOverride ? 1 : 0}`,
        ]);
        expect(all.me.at()).toEqual({ q: 0, r: 5 });
      });
    }

  it('a field a commit changed inside an overridden record shows, as a plain write does', () => {
    const all = rooms();
    const { me, peer } = all;
    me.set(['q'], 1);
    const fork = syncedFork(me.sync, me.doc) as any;
    fork.store.r.y.set(3);
    peer.sync.override(() => peer.set(['r'], WHOLE));
    pass(peer, me);
    fork.commit();
    isSameEverywhere(all, { q: 1, r: { ...WHOLE, y: 3 } });
  });

  it('a commit that wins takes nothing away beneath an override it did not meet', () => {
    const all = rooms();
    const { me, peer } = all;
    me.set(['r', 'x', 'a'], 102);
    const frontier = me.sync.captureFrontier();
    peer.sync.override(() => peer.set(['r', 'x'], { a: 0, b: 7 }));
    pass(peer, me);
    me.sync.commitScope(frontier, () => me.set(['r'], { x: { a: 1 }, z: 1 }));
    isSameEverywhere(all, { q: 0, r: { x: { a: 102, b: 7 }, z: 1 } });
  });

  it('a plain write over an override the fork had met does not count as one', () => {
    const { me, peer, make } = rooms();
    peer.sync.override(() => peer.set(['r'], WHOLE));
    pass(peer, me);
    const fork = syncedFork(me.sync, me.doc) as any;
    fork.store.r.y.set(1);
    const third = make('E');
    pass(peer, third);
    third.set(['r'], { x: 3 });
    pass(third, me);
    fork.commit();
    expect(me.at()).toEqual({ q: 0, r: { x: 3, y: 1 } });
  });

  it('a checkpoint loaded meanwhile does not make a met override an unmet one', () => {
    const { me, peer } = rooms();
    peer.sync.override(() => peer.set(['r'], WHOLE));
    pass(peer, me);
    const fork = syncedFork(me.sync, me.doc) as any;
    fork.store.r.y.set(1);
    me.sync.hydrate(peer.sync.snapshot());
    fork.commit();
    expect(me.at()).toEqual({ q: 0, r: { ...WHOLE, y: 1 } });
  });

  it('what is typed before anything of the room came is not taken away by an old override', () => {
    const { me, peer } = rooms();
    peer.sync.override(() => peer.set(['r'], WHOLE));
    const frontier = me.sync.captureFrontier();
    me.sync.hydrate(peer.sync.snapshot());
    me.sync.commitScope(frontier, () => me.set(['r', 'y'], 1));
    expect(me.at()).toEqual({ q: 0, r: { ...WHOLE, y: 1 } });
  });

  it('a commit that is an override itself goes over one it had not met', () => {
    const { me, peer } = rooms();
    const fork = syncedFork(me.sync, me.doc) as any;
    fork.store.r.set({ y: 1 });
    peer.sync.override(() => peer.set(['r'], WHOLE));
    pass(peer, me);
    me.sync.override(() => fork.commit());
    expect(me.at()).toEqual({ q: 0, r: { y: 1 } });
  });

  it('a plain write beside an override it had not met shows, as before', () => {
    const { me, peer } = rooms();
    me.set(['r', 'y'], 1);
    peer.sync.override(() => peer.set(['r'], WHOLE));
    pass(peer, me);
    expect(me.at()).toEqual({ q: 0, r: { ...WHOLE, y: 1 } });
  });
});
