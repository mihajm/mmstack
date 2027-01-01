import { signal, untracked, type WritableSignal } from '@angular/core';
import { createWatch } from '@angular/core/primitives/signals';
import { createTransaction } from '../concurrent/transaction';
import {
  keyedArray,
  type MergeFn,
  mergeThree,
  type MergePolicyEntry,
  type DotFrontier,
  type OpEnvelope,
  type OpSync,
  opSync,
  type OpSyncCheckpoint,
  preserve,
  syncedFork,
} from './op-sync';
import { type StoreOp } from './op-log';
import { createStoreContext, toStore } from './store';
import { transactionHold } from './transaction-hold';
import { type LostWrite } from './txn-hold-document';

// What an author is taken to have known of a list, where that is easy to get wrong: a list that came
// with its parent or from a loaded state, a write that came after a later one of its author, a row the
// transaction itself had put in. Taken to know too much, they take away what they never saw.

type Row = {
  readonly id: number;
  readonly t?: string;
  readonly u?: string;
  readonly n?: number;
};
type Doc = { n: number; list: readonly Row[]; names: readonly string[] };
const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const keyed = (item?: MergeFn): MergePolicyEntry[] => [
  { path: 'list', merge: keyedArray((r) => (r as Row).id, { item }) },
];

const START: Doc = {
  n: 0,
  list: [{ id: 1 }, { id: 2 }, { id: 3 }],
  names: ['a', 'b', 'c'],
};

const replica = (
  origin: string,
  policies: MergePolicyEntry[] = [],
  isHeld = false,
  { isByIndex = false, isOneMoment = false } = {},
) => {
  let at = 0;
  let within = 0;
  const s = toStore(signal<Doc>(START), createStoreContext());
  const lost: LostWrite[] = [];
  const sync = opSync<Doc>(s as unknown as WritableSignal<Doc>, {
    origin,
    writer: origin,
    driver: () => ({ destroy: () => undefined }),
    policies,
    clock: {
      next: () => (isOneMoment ? { p: 1, l: within++ } : { p: ++at, l: 0 }),
      observe: ({ p }: { p: number }) => void (at = Math.max(at, p)),
    } as never,
    ...(isByIndex ? { emit: { arrays: 'index' as const } } : {}),
    ...(isHeld
      ? { hold: transactionHold({ onLost: (l) => void lost.push(l) }) }
      : {}),
  });
  const out: OpEnvelope[] = [];
  sync.subscribe((e) => out.push(wire(e)));
  const list = () => untracked(s).list as readonly Row[];
  const set = (rows: readonly Row[]): void => s.list.set(rows as never);
  return {
    s,
    sync,
    out,
    lost,
    list,
    set,
    write: (rows: readonly Row[]): OpEnvelope => {
      set(rows);
      sync.flush();
      return out[out.length - 1];
    },
    take: (from: { out: OpEnvelope[] }) =>
      from.out.forEach((e) => sync.receive(wire(e))),
    load: (state: unknown) =>
      sync.hydrate(wire(state) as OpSyncCheckpoint<Doc>, []),
    names: () => untracked(s).names as readonly string[],
    rename: (names: readonly string[]): void => {
      s.names.set(names as never);
      sync.flush();
    },
    /** Hands in a list prepared under a frontier. */
    handIn: (frontier: DotFrontier, op: StoreOp) =>
      sync.commitScope(frontier, () => sync.emitOps([op])),
  };
};
type Rep = ReturnType<typeof replica>;
const put = (rows: readonly Row[], id: number, to: Partial<Row>) =>
  rows.map((r) => (r.id === id ? { ...r, ...to } : r));
const all = (...reps: Rep[]): void => {
  reps.forEach((r) => r.sync.flush());
  reps.forEach((to) => reps.forEach((from) => from !== to && to.take(from)));
};
const bare = (e: OpEnvelope): OpEnvelope => ({
  ...e,
  ops: e.ops.map(({ st: _, ...op }) => op),
});

describe('a list without keys that was prepared earlier keeps what a peer wrote in it since', () => {
  const NEW = { ...START, names: ['p', 'q', 'r'] };
  const at = (names: readonly string[], n: number, to: string) =>
    names.map((v, i) => (i === n ? to : v));
  const older = (b: Rep, names: readonly string[]): void => {
    b.rename(names);
    b.out.push(bare(b.out.pop() as OpEnvelope));
  };
  const cases: readonly [string, (a: Rep, b: Rep) => void, boolean][] = [
    ['when nothing was there before', () => undefined, false],
    [
      'when it came with what holds it',
      (a, b) => {
        b.rename(['x']);
        b.sync.emitOps([{ kind: 'set', path: [], next: NEW, prev: b.s() }]);
        b.sync.flush();
        a.take(b);
      },
      false,
    ],
    [
      'when a state was loaded that knows of no write of it',
      (a, b) => {
        b.rename(['x']);
        a.take(b);
        const state = { ...b.sync.snapshot(), root: NEW, registers: [] };
        a.load(state);
        b.load(state);
      },
      false,
    ],
    [
      'when an older peer had written it',
      (a, b) => {
        older(b, at(b.names(), 1, 'old'));
        a.take(b);
      },
      false,
    ],
    [
      'when an older peer writes it now',
      (a, b) => {
        a.rename(at(a.names(), 1, 'own'));
        b.take(a);
      },
      true,
    ],
  ];
  it.each(cases)('%s', (_, before, isOlder) => {
    const [a, b, c] = ['A', 'B', 'C'].map((o) => replica(o));
    before(a, b);
    all(a, b, c);
    const prev = a.names();
    const frontier = a.sync.captureFrontier();
    if (isOlder) older(b, at(b.names(), 0, 'peer'));
    else {
      // somebody who has it by its stamps
      const by = c.names().join() === prev.join() ? c : b;
      by.rename(at(prev, 0, 'peer'));
      a.take(by);
    }
    a.take(b);
    a.handIn(frontier, {
      kind: 'set',
      path: ['names'],
      next: at(prev, 2, 'mine'),
      prev,
    });
    all(a, b, c);
    expect(a.names()).toEqual(['peer', prev[1], 'mine']);
    if (prev[0] === 'a') expect(b.names()).toEqual(a.names());
  });
});

it.each([
  ['by key', keyed()],
  ['by position', []],
])(
  'a write that came after a later one of its author was not seen before it came, %s',
  (_, policies) => {
    const [a, b, c] = ['A', 'B', 'C'].map((o) => replica(o, policies));
    c.write(put(c.list(), 1, { u: 'c' }));
    b.write(put(b.list(), 1, { t: 'b' }));
    b.s.n.set(1);
    b.sync.flush();
    a.sync.receive(b.out[1]);
    const frontier = a.sync.captureFrontier();
    const mine = put(a.list(), 1, { n: 7 });
    a.load(b.sync.snapshot());
    a.take(c);
    a.handIn(frontier, { kind: 'set', path: ['list'], next: mine });
    b.take(c);
    b.take(a);
    expect(a.list()[0]).toEqual({ id: 1, n: 7, t: 'b', u: 'c' });
    expect(b.list()).toEqual(a.list());
  },
);

describe('a row that was seen and is not in the list handed in stays out', () => {
  const NEW = { id: 4 };
  const without = (rows: readonly Row[]) => rows.filter((r) => r.id !== 4);
  const handIn = (a: Rep, frontier: DotFrontier, next: readonly Row[]) => {
    a.handIn(frontier, { kind: 'set', path: ['list'], next });
    return a.list().map((r) => r.id);
  };

  it('beside a write its author made in the same moment, and that came late', () => {
    const a = replica('A', keyed());
    const b = replica('B', keyed(), false, { isOneMoment: true });
    a.sync.receive(b.write([...b.list(), NEW]));
    const mine = without(a.list());
    b.write(put(b.list(), 1, { t: 'late' }));
    b.s.n.set(1);
    b.sync.flush();
    a.sync.receive(b.out[2]);
    const frontier = a.sync.captureFrontier();
    a.load(b.sync.snapshot());
    expect(handIn(a, frontier, mine)).toEqual([1, 2, 3]);
    expect(a.list()[0]).toEqual({ id: 1, t: 'late' });
  });

  it('when an older state is loaded in between', () => {
    const [a, b] = ['A', 'B'].map((o) => replica(o, keyed()));
    a.sync.receive(b.write([...b.list(), NEW]));
    const older = wire(a.sync.snapshot());
    a.sync.receive(b.write(put(b.list(), 1, { t: 'b' })));
    const frontier = a.sync.captureFrontier();
    const mine = without(a.list());
    a.load(older);
    expect(handIn(a, frontier, mine)).toEqual([1, 2, 3]);
  });

  it('when that state has an older write of the same author', () => {
    const [a, b] = ['A', 'B'].map((o) => replica(o, keyed()));
    a.sync.receive(b.write(put(b.list(), 1, { t: 'b' })));
    const older = wire(a.sync.snapshot());
    a.sync.receive(b.write([...b.list(), NEW]));
    const frontier = a.sync.captureFrontier();
    const mine = without(a.list());
    a.load(older);
    a.load(b.sync.snapshot());
    expect(handIn(a, frontier, mine)).toEqual([1, 2, 3]);
  });

  it('when a state brings an older write of its author, that another one had replaced', () => {
    const [a, b, c] = ['A', 'B', 'C'].map((o) =>
      replica(o, keyed(), false, { isByIndex: true }),
    );
    b.write(put(b.list(), 2, { t: 'b' }));
    c.take(b);
    c.write(put(c.list(), 2, { t: 'c' }));
    const older = wire(c.sync.snapshot());
    b.take(c);
    b.write(put(b.list(), 1, { t: 'new' }));
    a.load(b.sync.snapshot());
    const frontier = a.sync.captureFrontier();
    const mine = a.list().filter((r) => r.id !== 1);
    a.load(older);
    expect(handIn(a, frontier, mine)).toEqual([2, 3]);
  });

  it('when a peer still has the write that was let go here', () => {
    const [a, b, c] = ['A', 'B', 'C'].map((o) => replica(o, keyed()));
    b.write([...b.list(), NEW]);
    c.take(b);
    c.write(put(c.list(), 1, { t: 'c' }));
    a.take(b);
    a.take(c);
    a.sync.settle(a.sync.appliedFrontier());
    const frontier = a.sync.captureFrontier();
    const mine = without(a.list());
    a.load(c.sync.snapshot());
    c.write(put(c.list(), 2, { t: 'c' }));
    a.take(c);
    expect(handIn(a, frontier, mine)).toEqual([1, 2, 3]);
  });
});

describe('a list without keys, with writes by index', () => {
  const three = () =>
    ['A', 'B', 'C'].map((o) => replica(o, [], false, { isByIndex: true }));
  const withAt = (r: Rep, n: number, to: string) =>
    r.names().map((v, i) => (i === n ? to : v));
  const at = (r: Rep, n: number, to: string): void =>
    r.rename(withAt(r, n, to));
  const handIn = (
    a: Rep,
    frontier: DotFrontier,
    prev: readonly string[],
    isGiven: boolean,
  ) => {
    a.handIn(frontier, {
      kind: 'set',
      path: ['names'],
      next: prev.map((v, i) => (i === 2 ? 'mine' : v)),
      ...(isGiven ? { prev } : {}),
    } as StoreOp);
    return a.names();
  };

  it.each([true, false])(
    'keeps those a peer made since, also after a loaded state (told what it was: %s)',
    (isGiven) => {
      for (const isLoaded of [true, false]) {
        const [a, b] = three();
        const [frontier, prev] = [a.sync.captureFrontier(), a.names()];
        at(b, 0, 'peer');
        // as a relay hands it out: with no name for a list that no write holds
        const { registers, ...rest } = b.sync.snapshot();
        const nameless = registers.map(({ base: _, ...reg }) => reg);
        if (isLoaded) a.load({ ...rest, root: START, registers: nameless });
        else a.take(b);
        at(b, 1, 'more');
        a.take(b);
        expect(handIn(a, frontier, prev, isGiven)).toEqual([
          'peer',
          'more',
          'mine',
        ]);
      }
    },
  );

  it.each(['came with what holds it', 'was written by an older peer'])(
    'is not mixed with another list that stands there by now, where it %s',
    (how) => {
      const isWhole = how.startsWith('was');
      const [a, b, c] = isWhole
        ? ['A', 'B', 'C'].map((o) => replica(o))
        : three();
      if (!isWhole) {
        const next = { ...START, names: ['p', 'q', 'r'] };
        b.sync.emitOps([{ kind: 'set', path: [], next, prev: b.s() }]);
        b.sync.flush();
        all(a, b, c);
        at(c, 1, 'c');
      } else {
        b.rename(withAt(b, 1, 'old'));
        b.out.push(bare(b.out.pop() as OpEnvelope));
      }
      all(a, b, c);
      const [frontier, prev] = [a.sync.captureFrontier(), a.names()];
      b.rename(['x']);
      b.rename(['7', '8', '9']);
      a.take(b);
      const mine = prev.map((v, i) => (i === 2 ? 'mine' : v));
      expect(handIn(a, frontier, prev, true)).toEqual(mine);
    },
  );
});

it('a fork over an own write that a loaded state lacks takes none of its rows away', () => {
  const a = replica('A', keyed());
  const state = {
    ...replica('B', keyed()).sync.snapshot(),
    root: { ...START, list: [{ id: 8 }, { id: 9 }] },
  };
  a.write([{ id: 1 }]);
  const fork = syncedFork(a.sync as unknown as OpSync, a.s as never);
  (fork.store as unknown as Rep['s']).list.set([{ id: 1, t: 'mine' }] as never);
  a.load(state);
  fork.commit();
  expect(a.list()).toEqual(
    expect.arrayContaining([{ id: 1, t: 'mine' }, { id: 8 }, { id: 9 }]),
  );
});

describe('a list handed in without what it was made from, beside writes by index', () => {
  const ROWS = [1, 2].map((id) => ({ id, n: 0 }));
  const pair = (policies = keyed()) => {
    const [a, b] = ['A', 'B'].map((o) =>
      replica(o, policies, false, { isByIndex: true }),
    );
    a.sync.receive(b.write(ROWS));
    return [a, b] as const;
  };
  const beside = (
    [a, b]: readonly [Rep, Rep],
    mine: (rows: readonly Row[]) => readonly Row[],
    theirs: (rows: readonly Row[]) => readonly Row[],
  ) => {
    const frontier = a.sync.captureFrontier();
    const next = mine(a.list());
    a.sync.receive(b.write(theirs(b.list())));
    a.handIn(frontier, { kind: 'set', path: ['list'], next });
    all(a, b);
    expect(b.list()).toEqual(a.list());
    return a.list();
  };
  const five = (rows: readonly Row[]) => put(rows, 1, { n: 5 });

  it('keeps what a peer wrote in a row, wherever that row is by now', () => {
    const [one, two] = ROWS;
    const got = { id: 1, n: 5 };
    expect(beside(pair(), (r) => put(r, 2, { n: 7 }), five)).toEqual([
      got,
      { id: 2, n: 7 },
    ]);
    expect(beside(pair(), () => [two, one], five)).toEqual([two, got]);
    const NEW = { id: 9, n: 0 };
    expect(beside(pair(), (r) => [NEW, ...r], five)).toEqual([NEW, got, two]);
    expect(beside(pair(), () => [two], five)).toContainEqual(two);
  });

  it('keeps a field a peer added', () => {
    for (const policies of [keyed(), []])
      expect(
        beside(
          pair(policies),
          (r) => put(r, 2, { n: 7 }),
          (r) => put(r, 1, { t: 'new' }),
        ),
      ).toEqual([
        { id: 1, n: 0, t: 'new' },
        { id: 2, n: 7 },
      ]);
  });

  it('keeps a field a peer took out so', () => {
    const none = (rows: readonly Row[]) =>
      rows.map((r) => (r.id === 1 ? { id: 1 } : r));
    for (const policies of [keyed(), []])
      expect(beside(pair(policies), (r) => put(r, 2, { n: 7 }), none)).toEqual([
        { id: 1 },
        { id: 2, n: 7 },
      ]);
  });

  it.each<[string, (rows: readonly Row[]) => readonly Row[], number[][]]>([
    [
      'one place written twice, and seen before',
      (r) => put(r, 2, { n: 7 }),
      [[1], [2, 3]],
    ],
    [
      'an own edit where the peer goes back to what was there',
      (r) => put(r, 1, { n: 1 }),
      [[], [1, 0]],
    ],
    ['the rows in another order', (r) => [...r].reverse(), [[], [5]]],
    ['a row taken out', (r) => r.slice(1), [[4], [5, 6]]],
    ['a row put in first', (r) => [{ id: 9, n: 0 }, ...r], [[4], [5]]],
  ])('ends as one handed in with it: %s', (_, mine, [seen, unseen]) => {
    for (const policies of [keyed(), []]) {
      const [given, not] = [true, false].map((isGiven) => {
        const [a, b] = pair(policies);
        const write = (n: number) =>
          a.sync.receive(
            b.write(b.list().map((r, i) => (i ? r : { ...r, n }))),
          );
        seen.forEach(write);
        const [frontier, prev] = [a.sync.captureFrontier(), a.list()];
        unseen.forEach(write);
        const op = { kind: 'set', path: ['list'], next: mine(prev) } as const;
        a.handIn(frontier, isGiven ? { ...op, prev } : op);
        all(a, b);
        expect(b.list()).toEqual(a.list());
        return a.list();
      });
      expect(not).toEqual(given);
    }
  });

  it('finds a row by the key it had when the list was made', () => {
    const [a, b] = pair();
    const rows = beside(
      [a, b],
      (r) => put(r, 2, { t: 'mine' }),
      (r) => r.map((row) => (row.id === 1 ? { ...row, id: 5 } : row)),
    );
    expect(rows.map((r) => r.id).sort()).toEqual([2, 5]);
  });

  it('ends the same for both where a list had taken such a write in since', () => {
    const [a, b] = pair();
    const frontier = a.sync.captureFrontier();
    const next = [{ id: 1 }, { id: 2, n: 0 }];
    a.sync.receive(b.write(five(b.list())));
    a.write([...a.list(), { id: 3 }]);
    a.handIn(frontier, { kind: 'set', path: ['list'], next });
    all(a, b);
    expect(b.list()).toStrictEqual(a.list());
    expect(a.list().map((r) => Object.keys(r))).toEqual(
      b.list().map((r) => Object.keys(r)),
    );
  });

  it('keeps what its author put back where a peer writes there again', () => {
    for (const policies of [keyed(), []]) {
      const [a, b] = pair(policies);
      a.sync.receive(b.write(put(b.list(), 1, { n: 1 })));
      const back = (r: readonly Row[]) => put(r, 1, { n: 0 });
      expect(beside([a, b], back, five)).toEqual(ROWS);
    }
  });
});

describe('a list without keys whose parent was put anew with another one', () => {
  it.each(['before', 'after'])(
    'is not mixed with that, where a state was loaded %s it was prepared',
    (when) => {
      const [a, b] = ['A', 'B'].map((o) =>
        replica(o, [], false, { isByIndex: true }),
      );
      const load = () => {
        const { registers, ...rest } = b.sync.snapshot();
        const nameless = registers.map(({ base: _, ...reg }) => reg);
        a.load({ ...rest, root: START, registers: nameless });
      };
      b.rename(['a', 'B', 'c']);
      if (when === 'before') load();
      const [frontier, prev] = [a.sync.captureFrontier(), a.names()];
      if (when === 'after') load();
      const next = { ...START, names: ['p', 'q', 's'] };
      b.sync.emitOps([{ kind: 'set', path: [], next, prev: b.s() }]);
      b.sync.flush();
      a.sync.receive(b.out.at(-1) as OpEnvelope);
      const mine = [prev[0], prev[1], 'mine'];
      a.handIn(frontier, { kind: 'set', path: ['names'], next: mine, prev });
      expect(a.names()).toEqual(mine);
    },
  );
});

describe('a transaction that is held', () => {
  const sum: MergeFn = (was, mine, theirs, ctx) => ({
    ...(mergeThree(was, mine, theirs, ctx) as Row),
    n: [mine, theirs].reduce<number>(
      (n, r) => n + ((r as Row).n ?? 0),
      -((was as Row | undefined)?.n ?? 0),
    ),
  });
  const two = (item?: MergeFn): [Rep, Rep] => [
    replica('A', keyed(item), true),
    replica('B', keyed(item)),
  ];
  const at = (r: Rep, id: number): Row | undefined =>
    r.list().find((x) => x.id === id);

  it.each([
    ['fields', undefined],
    ['a function', mergeThree],
    ['a function of its own', sum],
  ])(
    'keeps the row it put in, edited after a peer put one in too, by %s',
    (_, item) => {
      const [a, b] = two(item);
      const x = createTransaction();
      x.enter(() => a.set([...a.list(), { id: 5, t: 'mine', u: 'mine' }]));
      b.write([...b.list(), { id: 5, t: 'theirs', u: 'theirs' }]);
      a.take(b);
      x.enter(() => a.set(put(a.list(), 5, { u: 'last' })));
      x.clear();
      all(a, b);
      expect(at(a, 5)).toMatchObject({ t: 'mine', u: 'last' });
      expect(b.list()).toEqual(a.list());
    },
  );

  it('puts a new row over an edit it had made in the one before', () => {
    const [a, b] = two(sum);
    const x = createTransaction();
    x.enter(() => a.set(put(a.list(), 1, { n: 4 })));
    b.write(b.list().filter((r) => r.id !== 1));
    a.take(b);
    x.enter(() => a.set([...a.list(), { id: 1, t: 'new' }]));
    b.write([...b.list(), { id: 1, t: 'theirs' }]);
    a.take(b);
    x.clear();
    all(a, b);
    expect(at(a, 1)).toMatchObject({ t: 'new' });
    expect(b.list()).toEqual(a.list());
  });

  it('counts in a row another one put in, also when that one ended first', () => {
    const [a, b] = two(sum);
    const [x, y] = [createTransaction(), createTransaction()];
    x.enter(() => a.set([...a.list(), { id: 5, n: 0 }]));
    x.enter(() => a.set(put(a.list(), 5, { n: 1 })));
    y.enter(() => a.set(put(a.list(), 5, { n: 11 })));
    x.clear();
    all(a, b);
    b.write(put(b.list(), 5, { n: 101 }));
    a.take(b);
    y.clear();
    all(a, b);
    expect(at(a, 5)).toEqual({ id: 5, n: 111 });
    expect(b.list()).toEqual(a.list());
  });

  it.each(['t', 'u'] as const)(
    'writes over its own side of a conflict that was kept, not beside it (%s)',
    (field) => {
      const [a, b] = two(preserve);
      const [x, y] = [createTransaction(), createTransaction()];
      x.enter(() => a.set(put(a.list(), 1, { t: 'x' })));
      b.write(put(b.list(), 1, { t: 'theirs' }));
      a.take(b);
      y.enter(() => a.set(put(a.list(), 1, { [field]: 'y' })));
      x.clear();
      all(a, b);
      y.clear();
      all(a, b);
      const [kept] = a.list() as unknown as { siblings: Row[] }[];
      expect(kept.siblings).toEqual([
        { id: 1, t: 'x', [field]: 'y' },
        { id: 1, t: 'theirs' },
      ]);
      expect(Object.keys(kept)).not.toContain(field);
    },
  );

  it('takes a row out where a loaded state has nothing of the edit a peer had made in it', () => {
    const [a, b] = two();
    const before = wire(b.sync.snapshot());
    const x = createTransaction();
    x.enter(() => a.set(a.list().filter((r) => r.id !== 2)));
    b.write(put(b.list(), 2, { t: 'theirs' }));
    a.take(b);
    a.load(before);
    x.clear();
    a.sync.flush();
    expect(a.list().map((r) => r.id)).toEqual([1, 3]);
    expect(a.lost).toEqual([]);
  });

  it('takes a row out so, too, where it had edited that row before', () => {
    const [a, b] = two();
    const before = wire(b.sync.snapshot());
    const x = createTransaction();
    x.enter(() => a.set(put(a.list(), 2, { t: 'mine' })));
    b.write(put(b.list(), 2, { t: 'theirs' }));
    a.take(b);
    x.enter(() => a.set(a.list().filter((r) => r.id !== 2)));
    a.load(before);
    x.clear();
    a.sync.flush();
    expect(a.list().map((r) => r.id)).toEqual([1, 3]);
    expect(a.lost).toEqual([]);
  });

  it('keeps such a row where the state has another edit of that peer, that was hidden twice', () => {
    const [a, b] = two();
    const x = createTransaction();
    x.enter(() => a.set(put(a.list(), 2, { u: 'mine' })));
    a.sync.receive(b.write(put(b.list(), 2, { u: 'theirs' })));
    const before = wire(b.sync.snapshot());
    x.enter(() => a.set(put(a.list(), 2, { u: 'again' })));
    x.enter(() => a.set(put(a.list(), 2, { t: 'mine' })));
    b.write(put(b.list(), 2, { t: 'theirs' }));
    a.take(b);
    x.enter(() => a.set(a.list().filter((r) => r.id !== 2)));
    a.load(before);
    x.clear();
    a.sync.flush();
    expect(at(a, 2)).toEqual({ id: 2, u: 'theirs' });
    expect(a.lost).toHaveLength(1);
  });

  it.each([
    ['a function', mergeThree],
    ['a function of its own', sum],
    ['the one that keeps conflicts', preserve],
  ])(
    'keeps what it writes in a row after it gave that another key, by %s',
    (_, item) => {
      const [a, b] = two(item);
      const x = createTransaction();
      const row = (
        a.s.list as unknown as WritableSignal<Row>[]
      )[0] as never as {
        readonly id: WritableSignal<number>;
        readonly t: WritableSignal<string>;
      };
      x.enter(() => row.id.set(6));
      x.enter(() => row.t.set('mine'));
      x.clear();
      all(a, b);
      expect(at(a, 6)).toMatchObject({ id: 6, t: 'mine' });
      expect(b.list()).toEqual(a.list());
    },
  );

  it('counts beside a peer in a row that another one had put in anew and gave up', () => {
    const [a, b] = two(sum);
    const [x, y] = [createTransaction(), createTransaction()];
    x.enter(() => a.set(a.list().filter((r) => r.id !== 1)));
    x.enter(() => a.set([...a.list(), { id: 1, n: 5 }]));
    y.enter(() => a.set(put(a.list(), 1, { n: 15 })));
    b.write(put(b.list(), 1, { n: 100 }));
    a.take(b);
    x.restore();
    y.clear();
    all(a, b);
    expect(at(a, 1)?.n).toBe(115);
  });

  it('names an edit in a row that was gone where a new one was put in with something else', () => {
    for (const t of ['new', 'mine']) {
      const [a, b] = two();
      const x = createTransaction();
      x.enter(() => a.set(put(a.list(), 1, { t: 'mine' })));
      b.write(b.list().filter((r) => r.id !== 1));
      a.take(b);
      a.write([...a.list(), { id: 1, t }]);
      x.clear();
      all(a, b);
      expect(at(a, 1)).toEqual({ id: 1, t });
      const path = ['list', { key: 1 }, 't'];
      expect(a.lost).toEqual(
        t === 'mine'
          ? []
          : [{ why: 'undone', places: [{ path, value: 'mine' }] }],
      );
    }
  });

  it('takes a row it had put in out again where its next write of the list is without it', () => {
    const [a, b] = two();
    const x = createTransaction();
    x.enter(() => a.write([...a.list(), { id: 3, t: 'mine' }]));
    b.s.list.set(undefined as never);
    b.sync.flush();
    a.take(b);
    x.enter(() => a.write([{ id: 9, t: 'mine' }]));
    expect(a.list()).toEqual([{ id: 9, t: 'mine' }]);
    x.clear();
    all(a, b);
    expect(b.list()).toEqual([{ id: 9, t: 'mine' }]);
  });

  it('is sent once, also when somebody who watches raises as it goes out', () => {
    const [a, b] = two();
    let raises = 0;
    const watch = createWatch(
      () => void a.sync.behind(),
      () => {
        if (raises-- > 0) throw new Error('watcher');
      },
      false,
    );
    const run = () => watch.run();
    watch.notify();
    run();
    const x = createTransaction();
    x.enter(() => a.s.n.set(5));
    run();
    b.sync.override(() => b.s.n.set(100));
    b.sync.flush();
    a.take(b);
    run();
    raises = 2;
    expect(() => x.clear()).toThrow('watcher');
    run();
    for (let i = 0; i < 3; i++)
      try {
        a.sync.flush();
      } catch {
        run();
      }
    watch.destroy();
    b.take(a);
    expect([a.s.n(), b.s.n(), a.out.length]).toEqual([100, 100, 1]);
  });
});

describe('a field of a row set to undefined', () => {
  it.each([false, true])(
    'is one that was taken out, and all end the same (by index: %s)',
    (isByIndex) => {
      const of = (origin: string) =>
        replica(origin, keyed(), false, { isByIndex });
      const a = of('a');
      const b = of('b');
      const c = of('c');
      a.write([{ id: 1, t: 'a' }, { id: 2 }, { id: 3 }]);
      for (const s of [b, c]) s.take(a);
      c.write([{ id: 1, t: 'c' }, { id: 2 }, { id: 3 }]);
      b.rename(['later']);
      b.write([{ id: 1, t: undefined }, { id: 2 }, { id: 3 }]);
      b.write([{ id: 1, t: undefined }, { id: 2 }, { id: 3 }, { id: 4 }]);
      a.take(b);
      a.take(c);
      b.take(c);
      c.take(b);
      expect(wire(b.list())).toEqual(wire(a.list()));
      expect(wire(c.list())).toEqual(wire(a.list()));
      expect(a.list().map((r) => r.id)).toEqual([1, 2, 3, 4]);
      expect(a.list()[0].t).toBe('c');
    },
  );
});
