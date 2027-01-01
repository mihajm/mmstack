import { signal, type WritableSignal } from '@angular/core';
import { createTransaction } from '../concurrent/transaction';
import { seenLimits } from './array-stamps';
import {
  keyedArray,
  type MergeFn,
  type OpEnvelope,
  type OpSync,
  opSync,
  type OpSyncCheckpoint,
  syncedFork,
} from './op-sync';
import { createStoreContext, toStore } from './store';
import { transactionHold } from './transaction-hold';

type Row = { readonly id: number; readonly a: number; readonly b?: number };
type Doc = { list: readonly Row[] };
const LIST: readonly Row[] = [1, 2, 3].map((id) => ({ id, a: 0 }));
const keyed = (item?: MergeFn) => [
  { path: 'list', merge: keyedArray((r) => (r as Row).id, { item }) },
];

const replica = (
  origin: string,
  isKeyed = false,
  isHeld = false,
  equal: (a: Doc, b: Doc) => boolean = Object.is,
  item?: MergeFn,
) => {
  let at = 0;
  const s = toStore(
    signal<Doc>({ list: LIST }, { equal }),
    createStoreContext(),
  );
  const sync: OpSync<Doc> = opSync<Doc>(s as unknown as WritableSignal<Doc>, {
    origin,
    writer: origin,
    driver: () => ({ destroy: () => undefined }),
    policies: item ? keyed(item) : isKeyed ? keyed() : [],
    clock: {
      next: () => ({ p: ++at, l: 0 }),
      observe: ({ p }: { p: number }) => void (at = Math.max(at, p)),
    } as never,
    ...(isHeld ? { hold: transactionHold() } : {}),
  });
  const out: OpEnvelope[] = [];
  sync.subscribe((e) => out.push(JSON.parse(JSON.stringify(e)) as OpEnvelope));
  const edit = (change: (rows: readonly Row[]) => readonly Row[]): void => {
    s.list.set(change(s().list as readonly Row[]) as never);
    sync.flush();
  };
  return {
    s,
    sync,
    out,
    edit,
    set: (id: number, a: number) => edit(put(id, a)),
    list: () => s().list as readonly Row[],
    take: (from: { out: OpEnvelope[] }) => from.out.forEach(sync.receive),
    fork: () => syncedFork(sync as unknown as OpSync, s as never),
  };
};
type Rep = ReturnType<typeof replica>;
const put = (id: number, a: number) => (rows: readonly Row[]) =>
  rows.map((r) => (r.id === id ? { ...r, a } : r));
const drop = (id: number) => (rows: readonly Row[]) =>
  rows.filter((r) => r.id !== id);
const amounts = (r: Rep): number[] => r.list().map((x) => x.a);
const reload = (to: Rep, from: Rep): void =>
  to.sync.hydrate(
    JSON.parse(JSON.stringify(from.sync.snapshot())) as OpSyncCheckpoint<Doc>,
  );
const all = (...reps: Rep[]): void =>
  reps.forEach((to) => reps.forEach((from) => from !== to && to.take(from)));

describe.each([
  ['by position', false],
  ['by key', true],
])('arrays several people write at the same time, %s', (_, isKeyed) => {
  const three = () => ['A', 'B', 'C'].map((o) => replica(o, isKeyed));

  it('two own writes stand beside a write made without having seen them', () => {
    const [a, b] = three();
    a.set(1, 10);
    a.set(2, 20);
    b.set(3, 30);
    all(a, b);
    expect(amounts(a)).toEqual([10, 20, 30]);
    expect(b.list()).toEqual(a.list());
  });

  it('an edit passed on by somebody else stands beside one who saw neither', () => {
    const [a, b, c] = three();
    c.set(1, 10);
    a.take(c);
    a.set(2, 20);
    b.set(3, 30);
    all(a, b, c);
    for (const r of [a, b, c]) expect(amounts(r)).toEqual([10, 20, 30]);
  });

  it('a fork keeps the row its own replica changed meanwhile, and says so before', () => {
    const [a, b] = three();
    const fork = a.fork();
    fork.store['list'].set(put(1, 10)(a.list()) as never);
    a.set(2, 20);
    b.set(3, 30);
    a.take(b);
    expect(fork.ops().map((op) => op.path)).toEqual([['list', 0, 'a']]);
    fork.commit();
    expect(amounts(a)).toEqual([10, 20, 30]);
    all(a, b);
    expect(b.list()).toEqual(a.list());
    expect(fork.ops()).toEqual([]);
  });

  it('a fork that was rebased has seen what the base shows', () => {
    const [a, b] = three();
    const fork = a.fork();
    fork.store['list'].set(put(1, 10)(a.list()) as never);
    b.set(1, 30);
    a.take(b);
    fork.rebase();
    fork.commit();
    all(a, b);
    expect(amounts(a)).toEqual([10, 0, 0]);
    expect(amounts(b)).toEqual([10, 0, 0]);
  });

  it('a fork that writes on keeps what came in since its first write', () => {
    const [a, b] = three();
    const fork = a.fork();
    fork.store['list'].set(put(1, 10)(a.list()) as never);
    b.set(2, 20);
    a.take(b);
    const drafted = (fork.store as unknown as () => Doc)().list;
    fork.store['list'].set(put(3, 30)(drafted) as never);
    fork.commit();
    expect(amounts(a)).toEqual([10, 20, 30]);
  });

  it('an override stands beside a fork that had not met it, until the fork is rebased', () => {
    const [a, b] = three();
    const fork = a.fork();
    const again = a.fork();
    for (const { store } of [fork, again])
      store['list'].set(put(1, 10)(a.list()) as never);
    b.sync.override(() => b.set(1, 30));
    a.take(b);
    fork.commit();
    expect(amounts(a)).toEqual([30, 0, 0]);
    again.rebase();
    again.commit();
    expect(amounts(a)).toEqual([10, 0, 0]);
  });

  it('a transaction that aborts gives the fork its start back', () => {
    const [a, b] = three();
    const fork = a.fork();
    fork.store['list'].set(put(1, 10)(a.list()) as never);
    b.set(2, 20);
    a.take(b);
    const txn = createTransaction();
    txn.enter(() => fork.rebase());
    txn.restore();
    fork.commit();
    expect(amounts(a)).toEqual([10, 20, 0]);
  });

  it('a fork from before the document was started anew is merged by what it changed', () => {
    const [a, b] = three();
    b.set(2, 20);
    a.take(b);
    const fork = a.fork();
    fork.store['list'].set(put(1, 10)(a.list()) as never);
    const value = { list: put(3, 30)(a.list()) };
    a.sync.hydrate({
      proto: 8,
      root: value as Doc,
      wm: {},
      registers: [
        {
          path: [],
          water: {},
          siblings: [
            {
              kind: 'set',
              value,
              writer: 'S',
              origin: 'S',
              hlc: { p: 50, l: 0 },
              epoch: 0,
            },
          ],
        },
      ],
    });
    fork.commit();
    expect(amounts(a)).toEqual([10, 20, 30]);
  });

  it('a fork kept open while more went than a write tells of is still of this document', () => {
    const was = { ...seenLimits };
    Object.assign(seenLimits, { count: 2, ms: 1 });
    try {
      const [a, ...peers] = ['A', 'B', 'C', 'D', 'E', 'F'].map((o) =>
        replica(o, true),
      );
      const write = (by: Rep, id: number, value: number): void => {
        const from = by.out.length;
        by.set(id, value);
        for (const e of by.out.slice(from))
          for (const x of [a, ...peers]) if (x !== by) x.sync.receive(e);
      };
      write(peers[0], 2, 1);
      const fork = a.fork();
      fork.store.set({ list: drop(1)(a.list()) } as never);
      peers.slice(1).forEach((by, i) => write(by, 2, 10 + i));
      // there and back: only its stamp tells that somebody wrote the row
      write(peers[1], 1, 5);
      write(peers[1], 1, 0);
      const last = a.sync.liveAt(['list'])[0].st;
      expect(last?.origins).not.toContain('B');
      fork.commit();
      expect(a.list()).toContainEqual({ id: 1, a: 0 });
    } finally {
      Object.assign(seenLimits, was);
    }
  });

  it.each([
    ['two changes of its length', 2, false],
    ['a checkpoint that was loaded', 2, true],
    ['more changes of shape than are kept', 20, false],
  ])(
    'a prepared list is not mixed with another one of its length, after %s',
    (_, shapes, isLoaded) => {
      for (const isNamed of [false, true]) {
        const [a, b, c] = three();
        if (isNamed) c.edit((rows) => [...rows, { id: 4, a: 0 }]);
        all(a, b, c);
        const prev = a.list();
        const frontier = a.sync.captureFrontier();
        for (let i = 0; i < shapes; i++)
          b.edit((rows) =>
            i % 2 ? [...rows, { id: 9, a: 0 }] : rows.slice(1),
          );
        b.edit((rows) => rows.map((_, i) => ({ id: 70 + i, a: 7 })));
        if (isLoaded) reload(a, b);
        else a.take(b);
        const next = put(2, 5)(prev);
        a.sync.commitScope(frontier, () =>
          a.sync.emitOps([{ kind: 'set', path: ['list'], next, prev }]),
        );
        b.take(a);
        expect(b.list()).toEqual(a.list());
        if (isKeyed) expect(a.list()).toContainEqual({ id: 2, a: 5 });
        else expect(a.list()).toEqual(next);
      }
    },
  );

  it('a clock that is far ahead does not let a write grow with everyone who ever wrote', () => {
    const was = { ...seenLimits };
    Object.assign(seenLimits, { count: 2, most: 5 });
    try {
      const [a] = three();
      for (let i = 0; i < 12; i++) {
        const by = replica(`page-${i}`, isKeyed);
        by.take(a);
        by.set(1, i + 1);
        a.take(by);
      }
      a.set(1, 100);
      expect(a.out.at(-1)?.ops[0].st?.seen?.length).toBe(5);
    } finally {
      Object.assign(seenLimits, was);
    }
  });

  it('stamps handed in with an op are not sent', () => {
    const [a] = three();
    const next = put(1, 10)(a.list());
    a.sync.emitOps([
      { kind: 'set', path: ['list'], next, st: { base: 'old' } } as never,
      { kind: 'set', path: ['other'], next: 1, st: { base: 'old' } } as never,
    ]);
    const [list, other] = a.out[0].ops;
    expect(list.st?.base).not.toBe('old');
    expect(other.st).toBeUndefined();
  });

  it('a checkpoint with stamps nobody can read counts as one without', () => {
    const [a, b] = three();
    a.set(1, 10);
    const state = JSON.parse(
      JSON.stringify(a.sync.snapshot()),
    ) as OpSyncCheckpoint<Doc>;
    for (const { siblings } of state.registers)
      for (const s of siblings) (s as { st: unknown }).st = { dots: 5 };
    b.sync.hydrate(state);
    b.set(2, 20);
    expect(amounts(b)).toEqual([10, 20, 0]);
  });
});

describe('a transaction that is held removes a row somebody edits meanwhile', () => {
  type Edit = (rows: readonly Row[]) => readonly Row[];
  const history = (
    edits: readonly Edit[],
    between?: (a: Rep) => void,
    inTxn: Edit = drop(1),
  ): readonly Rep[] => {
    const [a, b] = [replica('A', true, true), replica('B', true, true)];
    const txn = createTransaction();
    txn.enter(() => a.edit(inTxn));
    edits.forEach((e) => b.edit(e));
    a.take(b);
    between?.(a);
    txn.clear();
    a.sync.flush();
    all(a, b);
    expect(a.list()).toEqual(b.list());
    return [a, b];
  };
  const nine = { id: 1, a: 9 };

  it.each<[string, readonly Edit[]]>([
    ['that row alone', [put(1, 9)]],
    ['another row too, in one write', [(rows) => put(2, 9)(put(1, 9)(rows))]],
    ['another row too, in a second write', [put(1, 9), put(2, 9)]],
  ])('the row stays with the edit: %s', (_, edits) => {
    for (const { list } of history(edits)) expect(list()).toContainEqual(nine);
  });

  it('what the peer did not touch goes, and what the transaction edited stands beside', () => {
    const [a] = history([put(1, 9), put(2, 9)], undefined, (rows) =>
      put(2, 5)(drop(3)(rows)),
    );
    expect(a.list()).toEqual([nine, { id: 2, a: 5 }]);
  });

  it('a transaction that has nothing left to say sends nothing', () => {
    const [a] = history(
      [(rows) => put(3, 9)(put(2, 9)(rows))],
      undefined,
      drop(3),
    );
    expect(a.out).toEqual([]);
    expect(a.sync.behind()).toBe(false);
    a.set(3, 1);
    expect(a.out.length).toBe(1);
  });

  it('also beside a plain write of ours that had met the edit', () => {
    const [a] = history([put(1, 9), put(2, 9)], (x) =>
      x.edit((rows) => put(3, 7)(rows)),
    );
    expect(a.list()).toContainEqual(nine);
  });

  // the row reads as if the transaction had set the peer's field back: what it is compared with is the
  // row of now, not the one its author had seen
  it('also when the transaction removes the row and puts it back', () => {
    const [a, b] = [replica('A', true, true), replica('B', true, true)];
    const txn = createTransaction();
    txn.enter(() => a.edit(drop(1)));
    b.set(1, 9);
    a.take(b);
    txn.enter(() => a.edit((rows) => [{ id: 1, a: 0, b: 5 }, ...rows]));
    txn.clear();
    a.sync.flush();
    all(a, b);
    expect(a.list()).toContainEqual({ id: 1, a: 9, b: 5 });
  });
});

describe('a fork over a list a transaction holds changes of', () => {
  const nine = { id: 1, a: 9 };
  const begun = (equal?: (a: Doc, b: Doc) => boolean) => {
    const [a, b] = [replica('A', true, true, equal), replica('B', true, true)];
    return { a, b, txn: createTransaction() };
  };
  const write = (fork: ReturnType<Rep['fork']>, id: number, to: number) => {
    const shown = (fork.store as unknown as () => Doc)().list;
    fork.store['list'].set(put(id, to)(shown) as never);
  };

  it('its commit is taken, though the transaction shows its removal again after it', () => {
    const { a, b, txn } = begun();
    const fork = a.fork();
    write(fork, 2, 20);
    txn.enter(() => a.edit(drop(1)));
    expect(() => fork.commit()).not.toThrow();
    expect(fork.ops()).toEqual([]);
    expect(a.list().map((r) => [r.id, r.a])).toEqual([
      [2, 20],
      [3, 0],
    ]);
    txn.clear();
    a.sync.flush();
    b.take(a);
    expect(b.list()).toEqual(a.list());
  });

  it('a store that does not take the write still says so', () => {
    const { a, txn } = begun((_, next) => next.list.some((r) => r.a === 99));
    const fork = a.fork();
    txn.enter(() => a.edit(drop(1)));
    write(fork, 2, 99);
    expect(() => fork.commit()).toThrow();
    expect(fork.ops().length).toBe(1);
    expect(a.out).toEqual([]);
  });

  it.each([
    ['ends well', false],
    ['aborts', true],
  ])(
    'a fork begun while an edit was hidden does not stand over it: the transaction %s',
    (_, isAborted) => {
      const { a, b, txn } = begun();
      txn.enter(() => a.edit(drop(1)));
      b.edit(put(1, 9));
      a.take(b);
      const fork = a.fork();
      write(fork, 2, 20);
      fork.commit();
      if (isAborted) txn.restore();
      else txn.clear();
      a.sync.flush();
      all(a, b);
      expect(a.list()).toContainEqual(nine);
      expect(a.list()).toContainEqual({ id: 2, a: 20 });
      expect(b.list()).toEqual(a.list());
    },
  );
});

describe('what a scope replaces holds a list its frontier had met in part', () => {
  type Boxed = { box: { list?: readonly Row[]; n?: number } };
  const boxed = (origin: string) => {
    let at = 0;
    const s = toStore(
      signal<Boxed>({ box: { list: LIST } }),
      createStoreContext(),
    );
    const sync = opSync<Boxed>(s as unknown as WritableSignal<Boxed>, {
      origin,
      writer: origin,
      driver: () => ({ destroy: () => undefined }),
      policies: [{ path: 'box.list', merge: keyedArray((r) => (r as Row).id) }],
      clock: {
        next: () => ({ p: ++at, l: 0 }),
        observe: ({ p }: { p: number }) => void (at = Math.max(at, p)),
      } as never,
    });
    const out: OpEnvelope[] = [];
    sync.subscribe((e) => out.push(JSON.parse(JSON.stringify(e))));
    const set = (id: number, a: number): void => {
      s.box.list.set(put(id, a)(s().box.list ?? []) as never);
      sync.flush();
    };
    const take = (from: { out: OpEnvelope[] }) =>
      from.out.forEach(sync.receive);
    return { s, sync, out, set, take };
  };

  it.each<[string, 'set' | 'out' | undefined, boolean, string[] | undefined]>([
    ['a later write of the author that was met', undefined, false, undefined],
    ['the same, beside another one that was met', undefined, true, ['C']],
    ['an override', 'set', false, undefined],
    ['an override that takes the list out', 'out', false, undefined],
  ])('all replicas end alike beneath %s', (_, over, isBeside, named) => {
    const [a, b, c] = ['A', 'B', 'C'].map(boxed);
    b.set(1, 10);
    if (isBeside) c.set(3, 5);
    a.take(c);
    a.take(b);
    const frontier = a.sync.captureFrontier();
    if (over === 'set') b.sync.override(() => b.set(2, 20));
    else if (over) {
      b.s.box.set({ n: 2 });
      b.sync.override(() => b.sync.flush());
    } else b.set(2, 20);
    a.take(b);
    a.sync.commitScope(frontier, () =>
      a.sync.emitOps([{ kind: 'set', path: ['box'], next: { n: 1 } } as never]),
    );
    // what is hidden by now is not named
    const clear = a.out[0].ops.find((op) => op.kind === 'clear');
    expect(clear?.st?.origins).toEqual(named);
    [a, c].forEach(b.take);
    [a, b].forEach(c.take);
    const late = boxed('D');
    late.sync.hydrate(
      JSON.parse(JSON.stringify(c.sync.snapshot())) as OpSyncCheckpoint<Boxed>,
    );
    for (const r of [b, c, late]) expect(r.s()).toEqual(a.s());
    // and they go on alike
    late.set(3, 30);
    for (const r of [a, b, c]) {
      r.take(late);
      expect(r.s()).toEqual(late.s());
    }
  });
});

describe('a function that merges rows', () => {
  it('is not asked for a row that both have and only one changed', () => {
    const item = vi.fn((_: unknown, mine: unknown) => mine);
    const [a, b, c] = ['A', 'B', 'C'].map((o) =>
      replica(o, true, false, Object.is, item),
    );
    c.edit((rows) => [...rows, { id: 4, a: 0 }]);
    all(a, b, c);
    a.set(4, 1);
    a.set(1, 2);
    b.set(2, 3);
    all(a, b, c);
    for (const r of [a, b, c]) expect(amounts(r)).toEqual([2, 3, 0, 1]);
    expect(item).not.toHaveBeenCalled();
  });
});
