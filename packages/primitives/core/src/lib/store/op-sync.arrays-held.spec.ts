import { signal, type WritableSignal } from '@angular/core';
import { createTransaction } from '../concurrent/transaction';
import {
  type DotFrontier,
  keyedArray,
  type OpEnvelope,
  type OpSync,
  opSync,
  type OpSyncCheckpoint,
  type SyncedFork,
  syncedFork,
} from './op-sync';
import { createStoreContext, toStore } from './store';
import { transactionHold } from './transaction-hold';

// What a list ends as when several people write it while a transaction is held, a fork is open or a
// scope has a frontier of its own. Each history is as short as it can be: without the one rule it is
// about, an edit goes that nobody who was shown it took away. Random histories of the same are in
// `array-stamps.hold.model.spec.ts`.

type Row = { readonly id: number; readonly a: number; readonly b?: number };
type Rows = readonly Row[];
type Doc = { list: Rows };
type Edit = (rows: Rows) => Rows;
type Item = (ancestor: unknown, mine: unknown, theirs: unknown) => unknown;

const put =
  (id: number, to: Partial<Row>): Edit =>
  (rows) =>
    rows.map((r) => (r.id === id ? { ...r, ...to } : r));
const drop =
  (id: number): Edit =>
  (rows) =>
    rows.filter((r) => r.id !== id);
const first =
  (row: Row): Edit =>
  (rows) => [row, ...rows];
const last =
  (row: Row): Edit =>
  (rows) => [...rows, row];
const moveToEnd =
  (id: number): Edit =>
  (rows) => [
    ...rows.filter((r) => r.id !== id),
    ...rows.filter((r) => r.id === id),
  ];
const moveToStart =
  (id: number): Edit =>
  (rows) => [
    ...rows.filter((r) => r.id === id),
    ...rows.filter((r) => r.id !== id),
  ];
const row = (id: number, a = 0, b = 0): Row => ({ id, a, b });

class Person {
  readonly sent: OpEnvelope[] = [];
  readonly told: string[] = [];
  private at = 0;
  private readonly store;
  readonly sync: OpSync<Doc>;
  private readonly taken = new Map<Person, number>();
  private txn = createTransaction();
  private draft: SyncedFork<Doc> | undefined;
  private frontier: DotFrontier | undefined;

  constructor(origin: string, rows: Rows, item?: Item) {
    this.store = toStore(signal<Doc>({ list: rows }), createStoreContext());
    this.sync = opSync<Doc>(this.store as unknown as WritableSignal<Doc>, {
      origin,
      writer: origin,
      driver: () => ({ destroy: () => undefined }),
      policies: [
        { path: 'list', merge: keyedArray((r) => (r as Row).id, { item }) },
      ],
      clock: {
        next: () => ({ p: ++this.at, l: 0 }),
        observe: ({ p }: { p: number }) =>
          void (this.at = Math.max(this.at, p)),
      } as never,
      hold: transactionHold({
        onLost: ({ why }) => this.told.push(why),
      }),
    });
    this.sync.subscribe((e) => this.sent.push(JSON.parse(JSON.stringify(e))));
  }
  list(): Rows {
    return this.store().list as Rows;
  }
  private set(edit: Edit): void {
    this.store.list.set(edit(this.list()) as never);
  }
  write(edit: Edit): void {
    this.set(edit);
    this.sync.flush();
  }
  /** Written in the open transaction. */
  hold(edit: Edit): void {
    this.txn.enter(() => this.set(edit));
    this.sync.flush();
  }
  end(): void {
    this.txn.clear();
    this.txn = createTransaction();
    this.sync.flush();
  }
  abort(): void {
    this.txn.restore();
    this.txn = createTransaction();
    this.sync.flush();
  }
  fork(edit: Edit): void {
    this.draft ??= syncedFork(
      this.sync as unknown as OpSync,
      this.store as never,
    ) as unknown as SyncedFork<Doc>;
    const { store } = this.draft;
    store.set({ list: edit((store() as Doc).list) } as never);
  }
  commit(): void {
    this.draft?.commit();
    this.sync.flush();
  }
  commitInTransaction(): void {
    this.txn.enter(() => this.draft?.commit());
    this.sync.flush();
  }
  /** What it is shown now is what a scope is written under later. */
  look(): void {
    this.frontier = this.sync.captureFrontier();
  }
  writeInScope(edit: Edit): void {
    const next = edit(this.list());
    this.sync.commitScope(this.frontier as DotFrontier, () =>
      this.sync.emitOps([{ kind: 'set', path: ['list'], next } as never]),
    );
  }
  /** The same as a write of the store, and not as an op. */
  setInScope(edit: Edit, isInTransaction = false): void {
    this.sync.commitScope(this.frontier as DotFrontier, () =>
      isInTransaction ? this.hold(edit) : this.write(edit),
    );
  }
  take(from: Person): void {
    from.sent.slice(this.taken.get(from) ?? 0).forEach(this.sync.receive);
    this.taken.set(from, from.sent.length);
  }
}

type People = { readonly a: Person; readonly b: Person; readonly c: Person };
/** What all of them see at the end, and somebody who comes late. */
const endOf = (
  history: (x: People) => void,
  item?: Item,
): { end: Rows; told: string[] } => {
  const rows = [row(1), row(2)];
  const [a, b, c] = ['A', 'B', 'C'].map((o) => new Person(o, rows, item));
  history({ a, b, c });
  const all = [a, b, c];
  for (const to of all) for (const from of all) if (to !== from) to.take(from);
  const late = new Person('D', [], item);
  late.sync.hydrate(
    JSON.parse(JSON.stringify(a.sync.snapshot())) as OpSyncCheckpoint<Doc>,
  );
  for (const other of [b, c, late]) expect(other.list()).toEqual(a.list());
  return { end: a.list(), told: a.told };
};

describe('a held removal that a peer wrote under', () => {
  it('a row that is put back stands where it was put, with what both changed', () => {
    const { end, told } = endOf(({ a, b }) => {
      a.hold(drop(1));
      b.write(put(1, { a: 9 }));
      a.take(b);
      a.hold(last(row(1, 0, 5)));
      a.end();
    });
    expect(end).toEqual([row(2), row(1, 9, 5)]);
    expect(told).toEqual([]);
  });

  it('a row that is put back after a plain removal keeps what a peer wrote meanwhile', () => {
    const { end } = endOf(({ a, b }) => {
      a.hold(last(row(3, 7)));
      a.write(drop(1));
      a.hold(first(row(1, 0, 5)));
      b.write(put(1, { a: 9 }));
      a.take(b);
      a.end();
    });
    expect(end).toEqual([row(1, 9, 5), row(2), row(3, 7)]);
  });

  it('so does one that a plain write puts back while the removal is held', () => {
    const { end } = endOf(({ a, b }) => {
      a.hold(drop(1));
      b.write(put(1, { a: 9 }));
      a.take(b);
      a.write(last(row(1, 0, 5)));
      // the write ends the removal, so the row is where it was: here, and in what is sent
      expect(a.list().map((r) => r.id)).toEqual([1, 2]);
      a.abort();
    });
    expect(end).toEqual([row(1, 9, 5), row(2)]);
  });

  it('a held value in a row that is taken out and put back with it is sent', () => {
    const { end } = endOf(({ a, b }) => {
      a.hold(put(1, { a: 5 }));
      a.hold(drop(1));
      b.write(put(1, { b: 8 }));
      a.take(b);
      a.hold(first(row(1, 5)));
      a.end();
    });
    expect(end).toEqual([row(1, 5, 8), row(2)]);
  });

  it('a row that is put back as it was stays beside a removal of the one before', () => {
    const { end } = endOf(({ a, b }) => {
      a.hold(put(1, { a: 5 }));
      a.write(drop(2));
      a.hold(last(row(2)));
      b.write(drop(2));
      a.end();
    });
    expect(end).toEqual([row(1, 5), row(2)]);
  });

  it('a move of a peer that it hides is no edit: the row goes', () => {
    const { end, told } = endOf(({ a, b }) => {
      a.hold(moveToStart(2));
      b.write(moveToEnd(1));
      a.take(b);
      a.hold(drop(1));
      a.end();
    });
    expect(end).toEqual([row(2)]);
    expect(told).toEqual([]);
  });

  it('an edit that comes in after such a move keeps the row, and that is told', () => {
    const { end, told } = endOf(({ a, b }) => {
      a.hold(moveToStart(2));
      b.write(moveToEnd(1));
      a.take(b);
      a.hold(drop(1));
      b.write(put(1, { a: 9 }));
      a.take(b);
      a.end();
    });
    expect(end).toEqual([row(2), row(1, 9)]);
    expect(told).toEqual(['undone']);
  });

  it('a field taken out of a row of its own goes, though a peer had put in one of that key', () => {
    const { end, told } = endOf(({ a, b }) => {
      a.hold(last(row(3, 7)));
      b.write(first(row(3, 8)));
      a.take(b);
      a.hold((rows) =>
        rows.map((r) => (r.id === 3 ? { id: r.id, a: r.a } : r)),
      );
      b.write(drop(3));
      a.take(b);
      a.end();
    });
    expect(end).toEqual([row(1), row(2), { id: 3, a: 7 }]);
    expect(told).toEqual([]);
  });
});

describe('a held edit in a row that a peer took out', () => {
  it('brings back nothing but itself: an edit of a third person stands beside it', () => {
    const { end } = endOf(({ a, b, c }) => {
      a.hold(put(1, { a: 5 }));
      b.write(drop(1));
      a.take(b);
      a.end();
      c.write(put(1, { b: 8 }));
    });
    expect(end).toEqual([row(1, 5, 8), row(2)]);
  });

  it('goes on in the row a fork puts back in the same transaction', () => {
    const { end } = endOf(({ a, b }) => {
      a.fork(put(1, { b: 6 }));
      a.hold(put(1, { a: 5 }));
      b.write(drop(1));
      a.take(b);
      a.commitInTransaction();
      a.end();
    });
    expect(end).toEqual([row(1, 5, 6), row(2)]);
  });

  it('is over where a fork wrote over it and puts the row back', () => {
    const { end } = endOf(({ a, b }) => {
      a.hold(put(1, { a: 5 }));
      a.fork(put(1, { a: 6 }));
      b.write(drop(1));
      a.take(b);
      a.commit();
      a.end();
    });
    expect(end).toEqual([row(1, 6), row(2)]);
  });

  it('comes back as it was last, not as an older fork was shown it', () => {
    const { end } = endOf(({ a, b, c }) => {
      a.fork(put(2, { a: 6 }));
      b.write(put(1, { a: 9 }));
      c.take(b);
      a.take(b);
      a.hold(put(1, { b: 5 }));
      b.write(drop(1));
      c.write(put(1, { a: 8 }));
      a.take(b);
      a.commitInTransaction();
      a.end();
    });
    expect(end).toEqual([row(1, 8, 5), row(2, 6)]);
  });
});

describe('a fork that began, or is committed, over held values', () => {
  it('leaves the later write in a cell it did not change', () => {
    const { end } = endOf(({ a }) => {
      a.hold(put(1, { a: 5 }));
      a.fork(put(1, { b: 6 }));
      a.write(put(1, { a: 7 }));
      a.hold(drop(1));
      a.commit();
      a.abort();
    });
    expect(end).toEqual([row(1, 7, 6), row(2)]);
  });

  it('its commit is taken where a removal is held of a row it changed', () => {
    const { end } = endOf(({ a }) => {
      a.hold(drop(1));
      a.fork(last(row(1, 6)));
      expect(() => a.commit()).not.toThrow();
      expect(a.list()).toEqual([row(1, 6), row(2)]);
      a.end();
    });
    expect(end).toEqual([row(1, 6), row(2)]);
  });

  it('a held row keeps its place, so the commit does not wait for it', () => {
    const { end } = endOf(({ a }) => {
      a.fork(put(1, { a: 6 }));
      a.hold(([one, two]) => [one, row(3, 7), two]);
      a.commit();
      expect(a.sent.length).toBe(1);
      a.end();
    });
    expect(end).toEqual([row(1, 6), row(3, 7), row(2)]);
  });

  it('a row it puts back over a held removal keeps what a peer wrote meanwhile', () => {
    const { end } = endOf(({ a, b }) => {
      a.hold(last(row(3, 7)));
      a.fork(put(2, { a: 6 }));
      a.hold(drop(2));
      b.write(put(2, { b: 8 }));
      a.end();
      a.commit();
    });
    expect(end).toEqual([row(1), row(2, 6, 8), row(3, 7)]);
  });

  it('a row of its start that went before anything was held keeps it too', () => {
    const { end } = endOf(({ a, b }) => {
      a.fork(put(2, { a: 6 }));
      a.write(drop(2));
      b.write(put(2, { b: 8 }));
      a.hold(last(row(3, 7)));
      a.commitInTransaction();
      a.end();
    });
    expect(end).toEqual([row(1), row(3, 7), row(2, 6, 8)]);
  });

  it('a row that only an aborted transaction showed again is not all its own', () => {
    const { end } = endOf(({ a, b, c }) => {
      a.hold(put(2, { a: 5 }));
      b.write(drop(1));
      a.take(b);
      a.hold(first(row(1)));
      a.fork(put(1, { b: 6 }));
      a.abort();
      a.commit();
      c.write(put(1, { a: 8 }));
    });
    expect(end).toEqual([row(1, 8, 6), row(2)]);
  });

  it('what is held in a row that was taken out and put back since stands beside its own', () => {
    const { end } = endOf(({ a }) => {
      a.fork(put(1, { a: 6 }));
      a.write(drop(1));
      a.hold(first(row(1, 0, 5)));
      a.commit();
      a.end();
    });
    expect(end).toEqual([row(1, 6, 5), row(2)]);
  });

  it('what is held stays after the document was started anew', () => {
    const { end } = endOf(({ a, b, c }) => {
      b.write(put(2, { b: 3 }));
      a.take(b);
      c.take(b);
      a.fork(put(1, { a: 6 }));
      a.hold(put(2, { a: 5 }));
      b.sync.seed();
      const state = JSON.stringify(b.sync.snapshot());
      a.sync.hydrate(JSON.parse(state));
      c.sync.hydrate(JSON.parse(state));
      a.commit();
      a.end();
    });
    expect(end).toEqual([row(1, 6), row(2, 5, 3)]);
  });
});

describe('a list written in a scope with a frontier of its own', () => {
  it('a row it had been shown goes, whatever its writer wrote since', () => {
    const { end } = endOf(({ a, b }) => {
      b.write(put(1, { a: 9 }));
      a.take(b);
      a.look();
      b.write(put(2, { a: 8 }));
      a.take(b);
      a.writeInScope(drop(1));
    });
    expect(end).toEqual([row(2, 8)]);
  });

  it('a row that was edited since stays', () => {
    const { end } = endOf(({ a, b }) => {
      a.look();
      b.write(put(1, { a: 9 }));
      a.take(b);
      a.writeInScope(drop(1));
    });
    expect(end).toEqual([row(2), row(1, 9)]);
  });

  it('so does it where a transaction holds something else, or takes the row out itself', () => {
    for (const isInTransaction of [false, true]) {
      const { end, told } = endOf(({ a, b }) => {
        a.look();
        a.hold(put(1, { b: 3 }));
        b.write(put(2, { a: 9 }));
        a.take(b);
        a.setInScope(drop(2), isInTransaction);
        a.end();
      });
      expect(end).toEqual([row(1, 0, 3), row(2, 9)]);
      expect(told).toEqual(['undone']);
    }
  });

  it('so does one with an edit that was hidden then and is shown now', () => {
    const { end } = endOf(({ a, b }) => {
      a.hold(put(1, { a: 6 }));
      b.write(put(1, { a: 9 }));
      a.take(b);
      a.look();
      a.abort();
      a.hold(put(2, { b: 3 }));
      a.setInScope(drop(1));
      a.end();
    });
    expect(end).toEqual([row(1, 9), row(2, 0, 3)]);
  });

  it('a field it takes out of a row goes, though another field was edited since', () => {
    const { end, told } = endOf(({ a, b }) => {
      a.look();
      a.hold(put(2, { b: 3 }));
      b.write(put(1, { a: 9 }));
      a.take(b);
      a.setInScope((rows) =>
        rows.map((r) => (r.id === 1 ? { id: r.id, a: r.a } : r)),
      );
      a.end();
    });
    expect(end).toEqual([{ id: 1, a: 9 }, row(2, 0, 3)]);
    expect(told).toEqual([]);
  });

  it.each([
    ['', false],
    [', also while an edit is hidden', true],
  ])('its own writes since are met%s', (_, isHidden) => {
    const { end } = endOf(({ a, b }) => {
      if (isHidden) {
        a.hold(put(1, { a: 5 }));
        b.write(put(1, { a: 9 }));
        a.take(b);
      }
      a.look();
      a.write(put(2, { b: 3 }));
      b.write(put(1, { b: 8 }));
      a.take(b);
      a.writeInScope(drop(2));
      a.end();
    });
    expect(end).toEqual([isHidden ? row(1, 5, 8) : row(1, 0, 8)]);
  });

  it('what was hidden as the frontier was captured is not met', () => {
    const { end } = endOf(({ a, b, c }) => {
      a.hold(put(1, { a: 6 }));
      b.write(put(1, { a: 9 }));
      a.take(b);
      a.look();
      c.write(put(2, { b: 4 }));
      a.take(c);
      a.abort();
      a.writeInScope(drop(1));
    });
    expect(end).toEqual([row(2, 0, 4), row(1, 9)]);
  });

  it('with all of it met, a list that says nothing new is sent as it was given', () => {
    endOf(({ a }) => {
      a.look();
      a.writeInScope((rows) => rows);
      expect(a.sent.length).toBe(1);
    });
  });
});

describe('a function that merges rows, and a row a transaction holds an edit in', () => {
  const added: Item = (ancestor, mine, theirs) => {
    const [was, m, t] = [ancestor, mine, theirs] as Row[];
    const sum = (f: 'a' | 'b') => (m[f] ?? 0) + (t[f] ?? 0) - (was[f] ?? 0);
    return { ...m, a: sum('a'), b: sum('b') };
  };
  const add =
    (id: number, a: number, b = 0): Edit =>
    (rows) =>
      rows.map((r) =>
        r.id === id ? { ...r, a: r.a + a, b: (r.b ?? 0) + b } : r,
      );

  it('is asked when the transaction ends, for what a peer wrote under it', () => {
    const { end, told } = endOf(({ a, b }) => {
      a.hold(add(1, 4));
      b.write(add(1, 10));
      a.take(b);
      expect(a.list()).toEqual([row(1, 4), row(2)]);
      a.end();
    }, added);
    expect(end).toEqual([row(1, 14), row(2)]);
    expect(told).toEqual([]);
  });

  it('counts each write once, however often either of them writes', () => {
    const { end } = endOf(({ a, b }) => {
      b.write(add(1, 1, 1));
      a.take(b);
      a.hold(add(1, 10));
      b.write(add(1, 100));
      a.take(b);
      a.hold(add(1, 1000, 10));
      b.write(add(1, 10_000, 100));
      a.take(b);
      a.hold(add(1, 100_000));
      a.end();
    }, added);
    expect(end).toEqual([row(1, 111_111, 111), row(2)]);
  });

  it('is not asked where the author saw what the peer wrote, nor after an abort', () => {
    const item = vi.fn(added);
    const { end } = endOf(({ a, b }) => {
      a.hold(add(1, 0, 4));
      b.write(add(1, 10));
      a.take(b);
      a.end();
      a.hold(add(2, 4));
      b.take(a);
      b.write(add(2, 10));
      a.take(b);
      a.abort();
    }, item);
    expect(end).toEqual([row(1, 10, 4), row(2, 10)]);
    expect(item).not.toHaveBeenCalled();
  });

  it('is asked for the commit of a fork that waits in the transaction', () => {
    const { end } = endOf(({ a, b }) => {
      a.fork(add(1, 4));
      a.commitInTransaction();
      b.write(add(1, 10));
      a.take(b);
      a.end();
    }, added);
    expect(end).toEqual([row(1, 14), row(2)]);
  });

  it('is asked for a row that was taken out and put in again', () => {
    const { end } = endOf(({ a, b }) => {
      a.hold(drop(1));
      b.write(add(1, 10));
      a.take(b);
      a.hold(last(row(1, 4)));
      a.end();
    }, added);
    expect(end).toEqual([row(2), row(1, 14)]);
  });

  it('merges the row field by field when it raises, and says so', () => {
    const error = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    let isBroken = false;
    const { end } = endOf(
      ({ a, b }) => {
        a.hold(put(1, { a: 4 }));
        b.write(put(1, { a: 10, b: 5 }));
        a.take(b);
        isBroken = true;
        a.end();
        isBroken = false;
      },
      (...rows) => {
        if (isBroken) throw new Error('no answer');
        return added(...rows);
      },
    );
    expect(end).toEqual([row(1, 4, 5), row(2)]);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it.each([1, 2, 3, 4])(
    'loses no count in random histories, part %i',
    (part) => {
      for (let seed = part * 1000; seed < part * 1000 + 100; seed++) {
        let s = seed;
        const int = (n: number): number => {
          s = (Math.imul(s ^ (s >>> 15), 0x85ebca6b) + 0x9e3779b9) >>> 0;
          return (s >>> 8) % n;
        };
        const want = [row(1), row(2)];
        const { end } = endOf(({ a, b }) => {
          let held: Edit[] = [];
          const settle = () => {
            a.end();
            for (const e of held) want.splice(0, 2, ...e(want));
            held = [];
            b.take(a);
          };
          for (let k = 0; k < 14; k++) {
            const by = 10 ** int(4) * (1 + int(9));
            const e = add(
              1 + int(2),
              ...((int(2) ? [by, 0] : [0, by]) as [number, number]),
            );
            const what = int(8);
            if (what < 3) {
              b.write(e);
              want.splice(0, 2, ...e(want));
              a.take(b);
            } else if (what < 7) {
              a.hold(e);
              held.push(e);
            } else if (int(4)) settle();
            else {
              a.abort();
              held = [];
            }
          }
          settle();
        }, added);
        expect({ seed, end }).toEqual({ seed, end: want });
      }
    },
  );
});
