import { retainedBy } from './journal-seam';
import {
  computed,
  isSignal,
  signal,
  untracked,
  type WritableSignal,
} from '@angular/core';
import { SIGNAL } from '@angular/core/primitives/signals';
import { describe, expect, it } from 'vitest';
import { mutable } from '../mutable';
import {
  createStoreContext,
  extendStore,
  mutableStore,
  toStore,
} from '../store/store';
import { transactional } from './active-transaction';
import { createTransaction } from './transaction';
import {
  createTransactionJournal,
  type JournaledTransaction,
  type TransactionJournalEntry,
} from './transaction-journal';

// ─── real-only pins: limits and the defaults taken where the semantics are silent ────────

describe('createTransactionJournal: limits and defaults', () => {
  it('limit: a plain transaction is an invisible writer (no link; the undo consults and keeps)', () => {
    const s = signal(0);
    const journal = createTransactionJournal();
    const tx = journal.begin();
    tx.set(s, 1);
    const plain = createTransaction();
    plain.set(s, 2);
    expect(journal.chainOf(s).map((l) => l.kind)).toEqual(['entry']);
    expect(tx.undo(tx.entries()[0])).toBe('kept');
    expect(untracked(s)).toBe(2);
    plain.restore(); // the plain transaction restores its own pre: the journal's undone write comes back
    expect(untracked(s)).toBe(1);
  });

  it('limit: cross-path — values, not invariants', () => {
    const a = signal(1);
    const doubled = computed(() => a() * 2);
    const copy = signal(0);
    const tx = createTransactionJournal().begin();
    tx.set(a, 5);
    copy.set(untracked(doubled)); // somebody wrote FROM the journaled value
    tx.restore();
    expect([untracked(a), untracked(doubled), untracked(copy)]).toEqual([
      1, 2, 10,
    ]);
  });

  it('a mutable signal: pre is a snapshot, an in-place update cannot reach it', () => {
    const m = mutable({ n: 1 });
    const tx = createTransactionJournal().begin();
    tx.update(m, (v) => {
      v.n = 2;
      return v;
    });
    expect(tx.entries()[0].pre).toEqual({ n: 1 });
    expect(tx.restore().map((r) => r.provenance)).toEqual(['restored']);
    expect(untracked(m)).toEqual({ n: 1 });
  });

  it('an entry carries its write tag, else the transaction tag', () => {
    const s = signal(0);
    const tx = createTransactionJournal().begin('outer');
    tx.set(s, 1);
    tx.set(s, 2, 'mine');
    tx.update(s, (v) => v + 1);
    expect(tx.entries().map((e) => [e.tag, e.mine])).toEqual([
      ['outer', 1],
      ['mine', 2],
      ['outer', 3],
    ]);
    expect(tx.tag).toBe('outer');
  });

  it('closed transactions refuse writes and folds; closing twice is a no-op', () => {
    const s = signal(0);
    const journal = createTransactionJournal();
    const outer = journal.begin();
    const inner = journal.begin();
    inner.set(s, 1);
    const moved = inner.entries()[0];
    expect(() => inner.fold(inner)).toThrow(/itself/);
    expect(() => inner.fold(createTransactionJournal().begin())).toThrow(
      /another journal/,
    );
    inner.fold(outer);
    expect([inner.closed, moved.open, outer.entries()[0]]).toEqual([
      true,
      true,
      moved,
    ]);
    expect(() => inner.undo(moved)).toThrow(/another transaction/);
    expect(() => inner.set(s, 2)).toThrow(/closed/);
    expect(() => inner.fold(outer)).toThrow(/closed/);
    expect(inner.restore()).toEqual([]);
    outer.clear();
    outer.clear();
    expect(() => journal.begin().fold(outer)).toThrow(/closed/);
    expect([outer.undo(moved), untracked(s)]).toEqual(['removed', 1]);
  });

  it('the clock must strictly increase; a refused write never lands', () => {
    const s = signal(0);
    let t = 10;
    const tx = createTransactionJournal({ seq: () => t }).begin();
    tx.set(s, 1);
    expect(() => tx.set(s, 2)).toThrow(/strictly increase/);
    expect([untracked(s), tx.entries().length]).toEqual([1, 1]);
    t = 11;
    tx.set(s, 3);
    expect(tx.entries().map((e) => e.seq)).toEqual([10, 11]);
  });

  it('a chain keeps nothing older than its oldest live entry; journal.write draws no seq', () => {
    const s = signal(0);
    const journal = createTransactionJournal();
    journal.write(s, 1); // not held: no link
    const a = journal.begin();
    const b = journal.begin();
    a.set(s, 2);
    journal.write(s, 3);
    b.set(s, 4);
    expect(
      journal
        .chainOf(s)
        .map((l) => (l.kind === 'entry' ? `e${l.entry.seq}` : l.kind)),
    ).toEqual(['e1', 'known', 'e2']);
    expect(a.undo(a.entries()[0])).toBe('kept');
    expect(journal.chainOf(s).map((l) => l.kind)).toEqual(['entry']); // the known link went with it
    b.restore();
    expect([journal.chainOf(s), journal.isHeld(s), untracked(s)]).toEqual([
      [],
      false,
      3,
    ]);
  });

  it('onRelease is synchronous, once per hold span, and sees the transaction closing', () => {
    const s = signal(0);
    const seen: unknown[] = [];
    let tx: JournaledTransaction | undefined;
    const journal = createTransactionJournal({
      onRelease: (_, value) => seen.push([value, tx?.closed]),
    });
    tx = journal.begin();
    tx.set(s, 1);
    tx.set(s, 2);
    expect(journal.committedValue(s)).toBe(0);
    tx.restore();
    tx = journal.begin();
    tx.set(s, 5);
    tx.clear();
    expect(seen).toEqual([
      [0, true],
      [5, true],
    ]);
  });
});

// ─── closing boundary and callback safety ────────────────────────────────────────────────

describe('createTransactionJournal: closing boundary and release callbacks', () => {
  it('no close during a write: an updater that clears its transaction is refused; the write completes', () => {
    const s = signal(0);
    const journal = createTransactionJournal();
    const tx = journal.begin();
    tx.set(s, 5);
    let refused = '';
    tx.update(s, () => {
      try {
        tx.clear();
      } catch (e) {
        refused = (e as Error).message;
      }
      return 1;
    });
    expect(refused).toMatch(/during a write/);
    expect([
      untracked(s),
      journal.isHeld(s),
      tx.entries().length,
      tx.closed,
    ]).toEqual([1, true, 2, false]);
  });

  it("no close during a write: a signal's equal hook that clears the transaction is refused", () => {
    const journal = createTransactionJournal();
    const tx = journal.begin();
    let refused = '';
    const s = signal(0, {
      equal: (a, b) => {
        try {
          tx.clear();
        } catch (e) {
          refused = (e as Error).message;
        }
        return Object.is(a, b);
      },
    });
    tx.update(s, () => 1);
    expect(refused).toMatch(/during a write/);
    expect([
      untracked(s),
      tx.closed,
      tx.entries().length,
      journal.isHeld(s),
    ]).toEqual([1, false, 1, true]);
    expect(tx.restore().map((r) => r.provenance)).toEqual(['restored']);
  });

  it("updater side effects are the caller's: a mutation stays, the assignment is skipped", () => {
    const m = mutable({ n: 0 });
    const journal = createTransactionJournal();
    const tx = journal.begin();
    expect(() =>
      tx.update(m, (v) => {
        v.n = 5;
        tx.clear(); // refused: throws out of the updater
        return v;
      }),
    ).toThrow(/during a write/);
    expect([
      untracked(m),
      tx.entries().length,
      journal.isHeld(m),
      tx.closed,
    ]).toEqual([{ n: 5 }, 0, false, false]);
  });

  it('two-phase clear: every hold is settled before any callback; a callback write starts a new hold', () => {
    const a = signal(0);
    const b = signal(0);
    const seen: string[] = [];
    const journal = createTransactionJournal({
      onRelease: (t, v) => {
        const name = t === a ? 'A' : 'B';
        seen.push(`${name}:${String(v)}`);
        if (t !== a) return;
        seen.push(
          `in A: held(b)=${journal.isHeld(b)} committed(b)=${journal.committedValue(b)}`,
        );
        try {
          tx.set(a, 9);
        } catch (e) {
          seen.push(`T refused: ${/releas|closed/.test((e as Error).message)}`);
        }
        u.set(b, 2);
        seen.push(
          `after U: held(b)=${journal.isHeld(b)} committed(b)=${journal.committedValue(b)}`,
        );
      },
    });
    const tx = journal.begin();
    const u = journal.begin();
    tx.set(a, 1);
    tx.set(b, 1);
    tx.clear();
    expect([
      untracked(b),
      journal.isHeld(b),
      journal.committedValue(b),
    ]).toEqual([2, true, 1]);
    u.restore();
    expect(seen).toEqual([
      'A:1',
      'in A: held(b)=false committed(b)=1',
      'T refused: true',
      'after U: held(b)=true committed(b)=1',
      'B:1',
      'B:1',
    ]);
    expect([
      untracked(a),
      untracked(b),
      journal.isHeld(a),
      journal.isHeld(b),
    ]).toEqual([1, 1, false, false]);
  });

  it('hook contract: a throwing equals does not strand the walk; its errors join the aggregate', () => {
    const a = signal(0);
    const b = signal(0);
    const journal = createTransactionJournal({
      equals: () => {
        throw new Error('equals threw');
      },
    });
    const tx = journal.begin();
    tx.set(a, 1);
    tx.set(b, 1);
    let caught: unknown;
    try {
      tx.restore();
    } catch (e) {
      caught = e;
    }
    expect(
      (caught as AggregateError).errors.map((e) => (e as Error).message),
    ).toEqual(['equals threw', 'equals threw']);
    expect([
      tx.closed,
      tx.entries(),
      journal.isHeld(a),
      journal.isHeld(b),
    ]).toEqual([true, [], false, false]);
    expect([
      journal.chainOf(a),
      journal.chainOf(b),
      untracked(a),
      untracked(b),
    ]).toEqual([[], [], 1, 1]);
  });

  for (const how of ['restore', 'clear', 'undo'] as const) {
    it(`${how}: runs to completion whatever onRelease throws; errors rethrown once, aggregated`, () => {
      const a = signal(0);
      const b = signal(0);
      const calls: unknown[] = [];
      const journal = createTransactionJournal({
        onRelease: (t, v) => {
          calls.push(v);
          throw new Error(`boom ${String(v)}`);
        },
      });
      const tx = journal.begin();
      tx.set(a, 1);
      tx.set(b, 2);
      const act = () => {
        if (how === 'restore') tx.restore();
        else if (how === 'clear') tx.clear();
        else for (const e of [...tx.entries()].reverse()) tx.undo(e);
      };
      let caught: unknown;
      try {
        act();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(AggregateError);
      const expected =
        how === 'clear' ? [1, 2] : how === 'restore' ? [0, 0] : [0];
      expect((caught as AggregateError).errors.length).toBe(
        how === 'undo' ? 1 : 2,
      );
      expect(calls).toEqual(expected);
      if (how === 'undo') {
        // the first undo threw after completing; the second entry is still there to undo
        expect([journal.isHeld(a), journal.isHeld(b)]).toEqual([true, false]);
        expect(() => tx.undo(tx.entries()[0])).toThrow(AggregateError);
      }
      const final = how === 'clear' ? [1, 2] : [0, 0];
      expect([
        untracked(a),
        untracked(b),
        journal.isHeld(a),
        journal.isHeld(b),
      ]).toEqual([...final, false, false]);
      expect(tx.entries()).toEqual([]);
    });
  }

  it('a callback may not re-enter the releasing transaction; other transactions and the journal are fine', () => {
    const a = signal(0);
    const c = signal(0);
    const d = signal(0);
    const outcomes: string[] = [];
    const journal = createTransactionJournal({
      onRelease: (t) => {
        if (t !== a) return;
        for (const [name, f] of [
          ['set', () => tx.set(c, 1)],
          ['undo', () => tx.undo(tx.entries()[0])],
          ['restore', () => tx.restore()],
          ['clear', () => tx.clear()],
        ] as const) {
          try {
            f();
            outcomes.push(`${name}: ok`);
          } catch (e) {
            outcomes.push(
              `${name}: ${(e as Error).message.includes('releas') ? 'refused' : 'other'}`,
            );
          }
        }
        other.set(c, 7);
        journal.write(d, 3);
      },
    });
    const tx = journal.begin(); // the callback runs later, after both exist
    const other = journal.begin();
    tx.set(a, 1);
    tx.set(d, 2);
    tx.undo(tx.entries()[0]); // releases a; the callback runs while tx is releasing
    expect(outcomes).toEqual([
      'set: refused',
      'undo: refused',
      'restore: refused',
      'clear: refused',
    ]);
    expect([untracked(a), untracked(c), untracked(d)]).toEqual([0, 7, 3]);
    expect([tx.closed, tx.entries().length, journal.isHeld(c)]).toEqual([
      false,
      1,
      true,
    ]);
    expect(tx.restore().map((r) => r.provenance)).toEqual(['kept']); // the journal's write stands
  });
});

// ─── values that are not strings: mutable signals, signal equality, a custom `equals` ───────

describe('createTransactionJournal: object values', () => {
  it('mutable signal, in-place updaters: hand-over keeps continuity through cloned pres', () => {
    const journal = createTransactionJournal();
    const m = journal.track(mutable({ n: 0 }));
    const a = journal.begin();
    const b = journal.begin();
    const bump = (v: { n: number }) => {
      v.n++;
      return v;
    };
    a.update(m, bump); // n: 1, pre { n: 0 } (a clone)
    b.update(m, bump); // n: 2, pre { n: 1 } (a clone)
    expect(b.entries()[0].pre).toEqual({ n: 1 });
    expect(a.undo(a.entries()[0])).toBe('transferred');
    expect(b.entries()[0].pre).toEqual({ n: 0 });
    expect(b.undo(b.entries()[0])).toBe('restored'); // current is still mine: the same object
    expect(untracked(m)).toEqual({ n: 0 });
  });

  it('a tracked mutable written in place outside a transaction leaves a visitor link', () => {
    const journal = createTransactionJournal();
    const m = journal.track(mutable({ n: 0 })) as ReturnType<
      typeof mutable<{ n: number }>
    >;
    const tx = journal.begin();
    tx.set(m, { n: 1 });
    m.mutate((v) => {
      v.n = 5;
      return v;
    });
    expect(journal.chainOf(m).map((l) => l.kind)).toEqual(['entry', 'visitor']);
    // limit: the in-place visitor changed the very object `mine` names, so the consult sees `mine`
    expect(tx.restore().map((r) => r.provenance)).toEqual(['restored']);
    expect(untracked(m)).toEqual({ n: 0 });
  });

  it("signal equality suppresses a write: the consult compares with the journal's equals", () => {
    const same = (a: { n: number }, b: { n: number }) => a.n === b.n;
    for (const equals of [
      undefined,
      (a: unknown, b: unknown) => same(a as never, b as never),
    ]) {
      const s = signal({ n: 1 }, { equal: same });
      const before = untracked(s);
      const tx = createTransactionJournal(equals ? { equals } : {}).begin();
      tx.set(s, { n: 1 }); // equal by the signal: the signal keeps `before`, the entry says `mine`
      expect(untracked(s)).toBe(before);
      const p = tx.restore().map((r) => r.provenance);
      // Object.is: current is not `mine`, so the undo keeps; the journal's equals agrees with the
      // signal's and restores (to an equal value)
      expect(p).toEqual([equals ? 'restored' : 'kept']);
    }
  });

  it('extension: a structural equals restores where Object.is (the reference rule) keeps', () => {
    const consult = (equals?: (a: unknown, b: unknown) => boolean) => {
      const journal = createTransactionJournal(equals ? { equals } : {});
      const s = journal.track(signal<{ n: number }>({ n: 0 }));
      const tx = journal.begin();
      tx.set(s, { n: 1 });
      s.set({ n: 1 }); // a visitor: a distinct, structurally equal value
      return [tx.restore()[0].provenance, untracked(s)];
    };
    expect(consult()).toEqual(['kept', { n: 1 }]);
    expect(consult((a, b) => JSON.stringify(a) === JSON.stringify(b))).toEqual([
      'restored',
      { n: 0 },
    ]);
  });

  it('a custom equals decides the consult (structural ABA)', () => {
    const journal = createTransactionJournal({
      equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    });
    const s = journal.track(signal<{ n: number }>({ n: 0 }));
    const tx = journal.begin();
    tx.set(s, { n: 1 });
    s.set({ n: 1 }); // a visitor writes a structurally equal value
    expect(tx.restore().map((r) => r.provenance)).toEqual(['restored']);
    expect(untracked(s)).toEqual({ n: 0 });
  });

  it('an explicit null tag counts as absent', () => {
    const tx = createTransactionJournal().begin('outer');
    tx.set(signal(0), 1, null);
    expect(tx.entries()[0].tag).toBe('outer');
  });

  it('track: same value, a signal to Angular, idempotent; the original stays unseen', () => {
    const journal = createTransactionJournal();
    const s = signal(1);
    const t = journal.track(s);
    expect([
      isSignal(t),
      journal.track(s) === t,
      journal.track(t) === t,
    ]).toEqual([true, true, true]);
    const doubled = computed(() => t() * 2);
    const tx = journal.begin();
    tx.set(s, 2); // the original names the same target
    expect([untracked(doubled), tx.entries()[0].target === t]).toEqual([
      4,
      true,
    ]);
    s.set(3); // unseen: no link
    expect(journal.chainOf(t).map((l) => l.kind)).toEqual(['entry']);
    t.set(4); // seen: a visitor
    expect(journal.chainOf(s).map((l) => l.kind)).toEqual(['entry', 'visitor']);
  });
});

// ─── journal-wide write guard: updaters and hooks never write ────────────────────────────

describe('createTransactionJournal: one write at a time per journal', () => {
  it("another transaction's write from inside an updater is refused; propagated, nothing lands", () => {
    const s = signal(0);
    const journal = createTransactionJournal();
    const u = journal.begin();
    const t = journal.begin();
    expect(() =>
      u.update(s, () => {
        t.set(s, 1);
        return 2;
      }),
    ).toThrow(/during a write/);
    expect([
      untracked(s),
      u.entries(),
      t.entries(),
      journal.isHeld(s),
      journal.chainOf(s),
    ]).toEqual([0, [], [], false, []]);
  });

  it('caught by the updater, the refusal leaves the outer write to complete in seq order', () => {
    const s = signal(0);
    const journal = createTransactionJournal();
    const u = journal.begin();
    const t = journal.begin();
    u.update(s, () => {
      try {
        t.set(s, 1);
      } catch {
        // refused
      }
      return 2;
    });
    expect([untracked(s), u.entries().length, t.entries().length]).toEqual([
      2, 1, 0,
    ]);
    expect(u.restore().map((r) => r.provenance)).toEqual(['restored']);
    expect([untracked(s), journal.isHeld(s)]).toEqual([0, false]);
  });

  it('journal.write from inside an updater is refused', () => {
    const s = signal(0);
    const other = signal(0);
    const journal = createTransactionJournal();
    const u = journal.begin();
    expect(() =>
      u.update(s, () => {
        journal.write(other, 5);
        return 1;
      }),
    ).toThrow(/during a write/);
    expect([untracked(s), untracked(other), u.entries().length]).toEqual([
      0, 0, 0,
    ]);
  });

  it("a tracked signal's set from inside a signal equal hook is refused", () => {
    const journal = createTransactionJournal();
    const watched = journal.track(signal(0));
    let refused = '';
    const s = signal(0, {
      equal: (a, b) => {
        try {
          watched.set(7);
        } catch (e) {
          refused = (e as Error).message;
        }
        return Object.is(a, b);
      },
    });
    const tx = journal.begin();
    tx.set(s, 1);
    expect(refused).toMatch(/during a write/);
    expect([untracked(s), untracked(watched), tx.entries().length]).toEqual([
      1, 0, 1,
    ]);
  });
});

/**
 * A tracked signal shares its source's reactive node, so whatever keys on the node (an equality
 * lookup, a dependency read) sees one signal, and tracking is idempotent per journal. A change to
 * how the tracked form is built keeps this or changes these pins on purpose.
 */
describe('createTransactionJournal: the node identity of a tracked signal', () => {
  /** What mmstack's internal `getSignalEquality` reads: the node's own `equal`, else `Object.is`. */
  const equalityOf = (sig: WritableSignal<unknown>) => {
    const node = (sig as unknown as Record<symbol, { equal?: unknown }>)[
      SIGNAL
    ];
    return typeof node?.equal === 'function' ? node.equal : Object.is;
  };

  it('the face and its source are ONE reactive node; the face’s equality is the source’s own', () => {
    const journal = createTransactionJournal();
    const equal = (a: unknown, b: unknown) =>
      JSON.stringify(a) === JSON.stringify(b);
    const source = signal<unknown>({ n: 1 }, { equal });
    const face = journal.track(source);
    expect(face).not.toBe(source);
    expect((face as unknown as Record<symbol, unknown>)[SIGNAL]).toBe(
      (source as unknown as Record<symbol, unknown>)[SIGNAL],
    );
    expect(equalityOf(face)).toBe(equal);
    const plain = signal(0);
    expect(equalityOf(journal.track(plain))).toBe(equalityOf(plain));
  });

  it('tracking is idempotent per journal: the same source, or the face itself, gives the one face back', () => {
    const journal = createTransactionJournal();
    const source = signal(0);
    const face = journal.track(source);
    expect(journal.track(source)).toBe(face);
    expect(journal.track(face)).toBe(face);
  });
});

/**
 * Every write is its own entry, so the undo of one entry costs O(1), and an
 * entry the journal did not hand out is refused, never located by a search that can miss.
 */
describe('createTransactionJournal: cost per entry and entry identity', () => {
  type ChainNode = { prev: ChainNode | null; next: ChainNode | null };
  /** What an undo could walk: the links of the chain, and the entries of the transaction. */
  type Walked = {
    readonly lines: readonly { readonly node: ChainNode }[];
    readonly owner: { entries: Set<unknown> };
  };

  /** Calls `visited` each time a link's neighbor is read. */
  const watchLinks = (first: ChainNode, visited: () => void): void => {
    let node: ChainNode | null = first;
    while (node) {
      const following: ChainNode | null = node.next;
      for (const side of ['prev', 'next'] as const) {
        let at = node[side];
        Object.defineProperty(node, side, {
          get: () => {
            visited();
            return at;
          },
          set: (to: ChainNode | null) => {
            at = to;
          },
        });
      }
      node = following;
    }
  };

  /** Every method that may walk the set counts as a walk over the whole of it; so does a new set. */
  const watchEntries = (
    log: Walked['owner'],
    visited: (n: number) => void,
  ): void => {
    const watched = (set: Set<unknown>): Set<unknown> => {
      for (const name of Reflect.ownKeys(Set.prototype)) {
        const method: unknown = Object.getOwnPropertyDescriptor(
          Set.prototype,
          name,
        )?.value;
        if (typeof method !== 'function') continue;
        if (['constructor', 'has', 'add', 'delete'].some((k) => k === name))
          continue;
        Object.defineProperty(set, name, {
          value: (...args: unknown[]) => {
            visited(set.size);
            return Reflect.apply(method, set, args);
          },
        });
      }
      return set;
    };
    let entries = watched(log.entries);
    Object.defineProperty(log, 'entries', {
      get: () => entries,
      set: (to: Set<unknown>) => {
        visited(to.size);
        entries = watched(to);
      },
    });
  };

  /**
   * How many links and entries `run` visits, from the chain and the transaction of `first` on. A
   * count and not a time: a ratio of times goes red on a busy machine with nothing wrong.
   */
  const visits = (first: TransactionJournalEntry, run: () => void): number => {
    let seen = 0;
    const { lines, owner } = first as unknown as Walked;
    watchLinks(lines[0].node, () => {
      seen++;
    });
    watchEntries(owner, (n) => {
      seen += n;
    });
    run();
    return seen;
  };

  const linearIn = (cost: (n: number) => number) => {
    const small = cost(1_000) / 1_000;
    const large = cost(10_000) / 10_000;
    expect(small).toBeGreaterThan(0);
    // per entry: linear stays where it is, quadratic goes up tenfold
    expect(large).toBeLessThan(1.1 * small);
  };

  it('restore of many entries on one target visits a number of links and entries linear in them', () => {
    linearIn((n) => {
      const journal = createTransactionJournal();
      const x = journal.track(signal(0));
      const txn = journal.begin();
      for (let i = 1; i <= n; i++) txn.set(x, i);
      const seen = visits(txn.entries()[0], () => txn.restore());
      expect(untracked(x)).toBe(0);
      expect(journal.isHeld(x)).toBe(false);
      return seen;
    });
  });

  it('undoing many entries one by one, oldest first, visits a number of links and entries linear in them', () => {
    linearIn((n) => {
      const journal = createTransactionJournal();
      const x = journal.track(signal(0));
      const txn = journal.begin();
      for (let i = 1; i <= n; i++) txn.set(x, i);
      const all = txn.entries();
      const seen = visits(all[0], () => {
        for (const entry of all) txn.undo(entry);
      });
      expect(untracked(x)).toBe(0);
      expect(txn.entries()).toEqual([]);
      return seen;
    });
  });

  it('an undo does not rescan the links before it: anchor, N known and N visitor links, 100 append/undo cycles visit the same number whatever N is', () => {
    const cycles = (n: number): number => {
      const journal = createTransactionJournal();
      const x = journal.track(signal(0));
      const anchor = journal.begin();
      anchor.set(x, -1);
      for (let i = 0; i < n; i++) {
        journal.write(x, i);
        // two visitor writes in a row are one link
        x.set(-i);
        x.set(-i - 1);
      }
      expect(
        journal.chainOf(x).filter((link) => link.kind === 'visitor'),
      ).toHaveLength(n);
      const txn = journal.begin();
      return visits(anchor.entries()[0], () => {
        for (let i = 0; i < 100; i++) {
          txn.set(x, n + i);
          txn.undo(txn.entries()[0]);
        }
      });
    };
    expect(cycles(1_000)).toBe(cycles(10));
  });

  it('control: a walk over the chain is counted', () => {
    const journal = createTransactionJournal();
    const x = journal.track(signal(0));
    const txn = journal.begin();
    for (let i = 1; i <= 100; i++) txn.set(x, i);
    const seen = visits(txn.entries()[0], () => {
      expect(journal.chainOf(x)).toHaveLength(100);
    });
    expect(seen).toBe(100);
  });

  it('a copied entry is refused; the chain and the entries are untouched', () => {
    const journal = createTransactionJournal();
    const x = journal.track(signal(0));
    const txn = journal.begin();
    txn.set(x, 1);
    txn.set(x, 2);
    const [first] = txn.entries();
    expect(() => txn.undo({ ...first })).toThrow(
      /not an entry of this journal/,
    );
    expect(journal.chainOf(x).map((link) => link.kind)).toEqual([
      'entry',
      'entry',
    ]);
    expect(txn.entries().map((entry) => entry.mine)).toEqual([1, 2]);
    expect(txn.restore().map((each) => each.provenance)).toEqual([
      'restored',
      'restored',
    ]);
    expect(untracked(x)).toBe(0);
  });

  it('an entry of another journal is refused too', () => {
    const a = createTransactionJournal();
    const b = createTransactionJournal();
    const ta = a.begin();
    const tb = b.begin();
    ta.set(a.track(signal(0)), 1);
    expect(() => tb.undo(ta.entries()[0])).toThrow(
      /not an entry of this journal/,
    );
  });
});

// ─── store members: one root, addressed by path ──────────────────────────────────────────

describe('createTransactionJournal: a store and its members are one root', () => {
  const kinds = (links: readonly { kind: string }[]) =>
    links.map((l) => l.kind);
  const tracked = <T extends object>(value: T) => {
    const journal = createTransactionJournal();
    const raw = signal(value);
    const root = journal.track(raw);
    const st = toStore(root, createStoreContext());
    return { journal, raw, root, st };
  };

  it('a member of a store on a tracked signal is written, undone and restored', () => {
    const { journal, st } = tracked({ city: 'a', zip: '1' });
    const tx = journal.begin();
    tx.set(st.city, 'b');
    expect([untracked(st), tx.entries().length]).toEqual([
      { city: 'b', zip: '1' },
      1,
    ]);
    expect(tx.entries()[0].target).toBe(st.city);
    expect(tx.restore().map((r) => r.provenance)).toEqual(['restored']);
    expect(untracked(st)).toEqual({ city: 'a', zip: '1' });
  });

  it('a field write between leaves the chain of another member alone; its undo still restores', () => {
    const { journal, st } = tracked({ city: 'a', zip: '1' });
    const tx = journal.begin();
    tx.set(st.city, 'b');
    st.zip.set('2');
    expect([kinds(journal.chainOf(st.city)), journal.chainOf(st.zip)]).toEqual([
      ['entry'],
      [],
    ]);
    st.city.set('c');
    st.city.set('b');
    expect(kinds(journal.chainOf(st.city))).toEqual(['entry', 'visitor']);
    expect(tx.undo(tx.entries()[0])).toBe('restored');
    expect(untracked(st)).toEqual({ city: 'a', zip: '2' });
  });

  it('a write to a record is a write to each part it changes: one part handed on, the other taken back', () => {
    const { journal, st } = tracked({ x: 0, y: 0 });
    const parent = journal.begin();
    const child = journal.begin();
    parent.set(st, { x: 1, y: 1 });
    child.set(st.x, 2);
    const [entry] = parent.entries();
    expect(parent.undo(entry)).toBe('restored');
    expect(untracked(st)).toEqual({ x: 2, y: 0 });
    expect(entry.undone).toEqual([
      { path: ['x'], provenance: 'transferred' },
      { path: ['y'], provenance: 'restored' },
    ]);
    expect(child.entries()[0].pre).toBe(0);
  });

  it('a journaled write is not recorded by an ambient transaction; a tracked write outside the journal is', () => {
    const plainSignal = transactional(signal(0));
    const { journal, st } = tracked({ a: 0 });
    const jtx = journal.begin();
    const ambient = createTransaction();
    ambient.enter(() => {
      jtx.set(plainSignal, 1);
      jtx.set(st.a, 1);
    });
    ambient.restore();
    expect([untracked(plainSignal), untracked(st.a)]).toEqual([1, 1]);
    const outside = createTransaction();
    outside.enter(() => st.a.set(5));
    expect(kinds(journal.chainOf(st.a))).toEqual(['entry', 'visitor']);
    outside.restore();
    expect(untracked(st.a)).toBe(1);
  });

  it('a mutable store is one value: a member write is an entry at its root', () => {
    const journal = createTransactionJournal();
    const ms = mutableStore({ a: 0, b: 0 }, createStoreContext());
    const tx = journal.begin();
    tx.set(ms.a, 1);
    expect(tx.entries()[0].target).toBe(ms.a);
    expect([kinds(journal.chainOf(ms.b)), journal.isHeld(ms.b)]).toEqual([
      ['entry'],
      true,
    ]);
    expect(journal.committedValue(ms)).toEqual({ a: 0, b: 0 });
    expect(tx.restore().map((r) => r.provenance)).toEqual(['restored']);
    expect(untracked(ms)).toEqual({ a: 0, b: 0 });
  });

  it('a plain signal holding a record is one value: a visitor writing an equal field keeps the undo', () => {
    const journal = createTransactionJournal();
    const s = journal.track(signal({ x: 0, y: 0 }));
    const tx = journal.begin();
    tx.set(s, { x: 1, y: 0 });
    s.set({ x: 1, y: 5 });
    expect(kinds(journal.chainOf(s))).toEqual(['entry', 'visitor']);
    expect(tx.restore().map((r) => r.provenance)).toEqual(['kept']);
    expect(untracked(s)).toEqual({ x: 1, y: 5 });
  });

  it('a member inside a plain array is the array', () => {
    const { journal, st } = tracked({ rows: [{ name: 'a' }, { name: 'z' }] });
    const first = untracked(st).rows;
    const one = journal.begin();
    const two = journal.begin();
    one.set(st.rows[1].name, 'b');
    two.set(st.rows[1].name, 'b');
    expect(kinds(journal.chainOf(st.rows[0]))).toEqual(['entry', 'entry']);
    expect(one.undo(one.entries()[0])).toBe('transferred');
    expect(untracked(st).rows).toEqual([{ name: 'a' }, { name: 'b' }]);
    expect(one.entries()).toEqual([]);
    expect(two.undo(two.entries()[0])).toBe('restored');
    expect(untracked(st).rows).toBe(first);
    const three = journal.begin();
    three.set(st.rows[0].name, 'q');
    st.rows[1].name.set('w');
    expect(three.restore().map((r) => r.provenance)).toEqual(['kept']);
    expect(untracked(st).rows).toEqual([{ name: 'q' }, { name: 'w' }]);
  });

  it('a store on the raw signal and one on its tracked form do not share members', () => {
    const journal = createTransactionJournal();
    const raw = signal({ a: { b: 1 } });
    const ctx = createStoreContext();
    const plain = toStore(raw, ctx);
    const seen = toStore(journal.track(raw), ctx);
    expect(plain.a).not.toBe(seen.a);
    expect(plain.a.b).not.toBe(seen.a.b);
    const tx = journal.begin();
    tx.set(seen.a.b, 5);
    plain.a.b.set(6); // unseen: no link
    seen.a.b.set(7); // seen: a visitor
    expect(kinds(journal.chainOf(seen.a.b))).toEqual(['entry', 'visitor']);
  });

  it('a member nobody holds is not kept by the journal', () => {
    const { journal, st } = tracked({ a: { b: 0 }, c: 0 });
    const tx = journal.begin();
    tx.set(st.a.b, 1);
    st.c.set(2);
    tx.restore();
    expect(retainedBy(journal)).toMatchObject({
      chains: 0,
      links: 0,
      visitorLinks: 0,
      frozen: 0,
      entries: 0,
    });
  });

  it('extendStore: an inherited key of a scope is the parent store at its path', () => {
    const { journal, st } = tracked({ a: 0, b: 0 });
    const scope = extendStore(st, { local: 0 });
    const tx = journal.begin();
    tx.set(st.a, 1);
    scope.a.set(2);
    expect(kinds(journal.chainOf(st.a))).toEqual(['entry', 'visitor']);
    tx.set(scope.b, 3);
    expect(tx.entries()[1].target).toBe(st.b);
    expect(kinds(journal.chainOf(st.b))).toEqual(['entry']);
    scope.local.set(9); // local: not the parent's
    expect(tx.restore().map((r) => r.provenance)).toEqual(['restored', 'kept']);
    expect(untracked(st)).toEqual({ a: 2, b: 0 });
  });
});

describe('createTransactionJournal: a journaled write under a plain transaction', () => {
  const kinds = {
    'a tracked signal written with tx.set': () => {
      const journal = createTransactionJournal();
      const target = journal.track(signal<unknown>(0));
      return { journal, target, read: () => untracked(target), merged: false };
    },
    'a tracked transactional signal': () => {
      const journal = createTransactionJournal();
      const target = journal.track(transactional(signal<unknown>(0)));
      return { journal, target, read: () => untracked(target), merged: false };
    },
    'an untracked signal': () => {
      const journal = createTransactionJournal();
      const target = signal<unknown>(0);
      return { journal, target, read: () => untracked(target), merged: false };
    },
    'a member of a store on a tracked signal': () => {
      const journal = createTransactionJournal();
      const store = toStore(
        journal.track(signal({ v: 0 as unknown, w: 0 })),
        createStoreContext(),
      );
      return {
        journal,
        target: store.v as WritableSignal<unknown>,
        read: () => untracked(store.v),
        merged: true,
      };
    },
  };

  for (const [name, make] of Object.entries(kinds)) {
    it(`${name}: the journal writes inside the slice that wrote first, and the abort leaves the journal’s value`, () => {
      const { journal, target, read } = make();
      const tx = journal.begin();
      const plain = createTransaction();
      plain.enter(() => {
        plain.set(target, 5);
        const recorded = plain.entries().length;
        tx.set(target, 1);
        expect(plain.entries().length).toBe(recorded);
      });
      plain.restore();
      expect(read()).toBe(1);
    });

    // a store's abort merges by value at each path and knows no owner: an equal value goes back with it
    const equalValue = (merged: boolean) => (merged ? 0 : 5);

    it(`${name}: the journal writes the value the plain transaction left, and the abort ${name.includes('store') ? 'takes it back (a store merges by value)' : 'still leaves it'}`, () => {
      const { journal, target, read, merged } = make();
      const tx = journal.begin();
      const plain = createTransaction();
      plain.set(target, 5);
      tx.set(target, 5);
      plain.restore();
      expect(read()).toBe(equalValue(merged));
    });

    it(`${name}: the plain transaction writes after the journal, and its abort lands the journal’s value`, () => {
      const { journal, target, read } = make();
      const tx = journal.begin();
      const plain = createTransaction();
      plain.enter(() => {
        plain.set(target, 5);
        tx.set(target, 1);
        plain.set(target, 8);
      });
      plain.restore();
      expect(read()).toBe(1);
    });

    it(`${name}: an undo that writes back is not recorded by the plain transaction${name.includes('store') ? '; its equal value goes back with the abort (a store merges by value)' : ' and ends its claim'}`, () => {
      const { journal, target, read, merged } = make();
      const tx = journal.begin();
      const plain = createTransaction();
      plain.set(target, 5);
      tx.set(target, 1);
      const recorded = plain.entries().length;
      plain.enter(() => {
        expect(tx.undo(tx.entries()[0])).toBe('restored');
      });
      expect(plain.entries().length).toBe(recorded);
      expect(read()).toBe(5);
      plain.restore();
      expect(read()).toBe(equalValue(merged));
    });

    it(`${name}: a write the journal is told of is not recorded by the plain transaction and ends its claim`, () => {
      const { journal, target, read } = make();
      const plain = createTransaction();
      plain.enter(() => {
        plain.set(target, 5);
        const recorded = plain.entries().length;
        journal.write(target, 1);
        expect(plain.entries().length).toBe(recorded);
      });
      plain.restore();
      expect(read()).toBe(1);
    });
  }

  it('a store member: the plain transaction’s other member still reverts beside the journal’s', () => {
    const journal = createTransactionJournal();
    const store = toStore(
      journal.track(signal({ v: 0, w: 0 })),
      createStoreContext(),
    );
    const tx = journal.begin();
    const plain = createTransaction();
    plain.enter(() => {
      plain.set(store.w, 5);
      tx.set(store.v, 1);
    });
    plain.restore();
    expect(untracked(store)).toEqual({ v: 1, w: 0 });
  });

  it('a transaction entered inside the journal’s own write records as usual', () => {
    const journal = createTransactionJournal();
    const other = transactional(signal(0));
    const inner = createTransaction();
    const target = signal(0, {
      equal: (a, b) => {
        if (!inner.closed) inner.enter(() => other.set(7));
        return a === b;
      },
    });
    journal.begin().set(target, 1);
    expect(inner.entries().length).toBe(1);
    inner.restore();
    expect(untracked(other)).toBe(0);
  });
});
