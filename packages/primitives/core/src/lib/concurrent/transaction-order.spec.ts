import {
  Injector,
  signal,
  untracked,
  type WritableSignal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { mutable } from '../mutable';
import { forkStore } from '../store/fork-store';
import { type OpEnvelope, opSync } from '../store/op-sync';
import { mutableStore, store } from '../store/store';
import { transactional } from './active-transaction';
import { createTransaction, type Transaction } from './transaction';

/** A place transactions write, each whole value a new number. */
type Place = {
  write(txn: Transaction, value: number): void;
  /** A write no transaction records. */
  outside?(value: number): void;
  read(): number;
};

const inCtx = <T>(fn: () => T): T => TestBed.runInInjectionContext(fn);

const PLACES: Record<string, () => Place> = {
  'a plain signal': () => {
    const s = signal(0);
    return {
      write: (txn, v) => txn.set(s, v),
      outside: (v) => s.set(v),
      read: s,
    };
  },
  'a transactional signal': () => {
    const raw = signal(0);
    const s = transactional(raw);
    return {
      write: (txn, v) => txn.enter(() => s.set(v)),
      outside: (v) => raw.set(v),
      read: s,
    };
  },
  'a mutable signal, written in place': () => {
    const raw = mutable({ v: 0 });
    const s = transactional(raw);
    return {
      write: (txn, v) => txn.enter(() => s.mutate((o) => ((o.v = v), o))),
      outside: (v) => raw.set({ v }),
      read: () => s().v,
    };
  },
  'a store field': () => {
    const s = inCtx(() => store({ a: 0, b: 0 }));
    return {
      write: (txn, v) => txn.enter(() => s.a.set(v)),
      outside: (v) => s.a.set(v),
      read: s.a,
    };
  },
  'a mutable store field': () => {
    const s = inCtx(() => mutableStore({ a: 0, b: 0 }));
    return {
      write: (txn, v) => txn.enter(() => s.a.set(v)),
      read: s.a,
    };
  },
};

const ordersOf = <T>(xs: readonly T[]): T[][] =>
  xs.length < 2
    ? [[...xs]]
    : xs.flatMap((x, i) =>
        ordersOf(xs.filter((_, j) => j !== i)).map((rest) => [x, ...rest]),
      );

describe.each(Object.entries(PLACES))('ending in any order: %s', (_, make) => {
  it('the older of two aborts first: nothing either wrote is left', () => {
    const p = make();
    const [older, newer] = [createTransaction(), createTransaction()];
    p.write(older, 1);
    p.write(newer, 2);
    older.restore();
    expect(untracked(p.read)).toBe(2);
    newer.restore();
    expect(untracked(p.read)).toBe(0);
  });

  it('the newer of two aborts first: nothing either wrote is left', () => {
    const p = make();
    const [older, newer] = [createTransaction(), createTransaction()];
    p.write(older, 1);
    p.write(newer, 2);
    newer.restore();
    expect(untracked(p.read)).toBe(1);
    older.restore();
    expect(untracked(p.read)).toBe(0);
  });

  // an unrecorded in-place write cannot be told from the transaction's own
  const outsideAt = make().outside ? [0, 1, 2, 3] : [0];

  it('three transactions: at every step the newest write that still stands is shown', () => {
    const wrong: string[] = [];
    for (const at of outsideAt)
      for (const order of ordersOf([1, 2, 3]))
        for (let commits = 0; commits < 8; commits++) {
          const p = make();
          const txns = [1, 2, 3].map(() => createTransaction());
          let standing: number[] = [0];
          for (const n of [1, 2, 3]) {
            p.write(txns[n - 1], n);
            standing.push(n);
            if (n !== at) continue;
            p.outside?.(9);
            standing.push(9);
          }
          for (const n of order) {
            if (commits & (1 << (n - 1))) txns[n - 1].clear();
            else {
              txns[n - 1].restore();
              standing = standing.filter((v) => v !== n);
            }
            const shown = untracked(p.read);
            if (shown === standing.at(-1)) continue;
            wrong.push(
              `outside after ${at}, order ${order}, commits ${commits}: ${shown} after ${n}, not ${standing.at(-1)}`,
            );
          }
        }
    expect(wrong).toEqual([]);
  });

  it('several slices of each, taking turns', () => {
    for (const order of ordersOf([0, 1])) {
      const p = make();
      const txns = [createTransaction(), createTransaction()];
      for (let i = 0; i < 6; i++) p.write(txns[i % 2], i + 1);
      txns[order[0]].restore();
      expect(untracked(p.read)).toBe(order[0] === 1 ? 5 : 6);
      txns[order[1]].restore();
      expect(untracked(p.read)).toBe(0);
    }
  });
});

describe('ending in any order: one store, several fields', () => {
  it('the older aborts first: a field only it wrote stays as it was before it', () => {
    const s = inCtx(() => store({ a: 0, b: 0, c: 0 }));
    const [older, newer] = [createTransaction(), createTransaction()];
    older.enter(() => s.a.set(1));
    newer.enter(() => s.b.set(2));
    older.restore();
    expect(s()).toEqual({ a: 0, b: 2, c: 0 });
    newer.restore();
    expect(s()).toEqual({ a: 0, b: 0, c: 0 });
  });

  it('one that commits between them does not hide the older from the newer', () => {
    const s = inCtx(() => store({ a: 0, b: 0 }));
    const [older, saved, newer] = [1, 2, 3].map(() => createTransaction());
    older.enter(() => s.a.set(1));
    saved.enter(() => s.b.set(5));
    saved.clear();
    newer.enter(() => s.a.set(3));
    older.restore();
    expect(s()).toEqual({ a: 3, b: 5 });
    newer.restore();
    expect(s()).toEqual({ a: 0, b: 5 });
  });

  it('LIMIT: a saved write equal to the older one is taken for it, whoever aborts first', () => {
    for (const isOlderFirst of [true, false]) {
      const s = inCtx(() => store({ a: 0 }));
      const plain = signal(0);
      const write = (txn: Transaction, value: number): void => {
        txn.enter(() => s.a.set(value));
        txn.set(plain, value);
      };
      const [older, saved, again, newer] = [1, 2, 3, 4].map(() =>
        createTransaction(),
      );
      write(older, 1);
      write(saved, 2);
      saved.clear();
      write(again, 1);
      again.clear();
      write(newer, 4);
      for (const txn of isOlderFirst ? [older, newer] : [newer, older])
        txn.restore();
      expect(s()).toEqual({ a: 0 }); // the saved 1 is lost
      expect(plain()).toBe(1);
    }
  });

  it.each(['fine', 'coarse'] as const)(
    'a fork (%s) the newer commits, with an edit of the older in it',
    (strategy) => {
      const base = inCtx(() => store({ a: 0 }));
      const fork = inCtx(() => forkStore(base, { strategy }));
      const [older, newer] = [createTransaction(), createTransaction()];
      older.enter(() => fork.store.a.set(1));
      newer.enter(() => fork.commit());
      older.restore();
      newer.restore();
      expect([base(), fork.store()]).toEqual([{ a: 0 }, { a: 0 }]);
    },
  );

  it('a synced store with no hold: a peer is not sent the aborted value again', () =>
    inCtx(() => {
      const doc = store({ a: 0 });
      const sync = opSync(doc, {
        writer: 'w',
        injector: TestBed.inject(Injector),
      });
      const sent: unknown[] = [];
      sync.subscribe((env: OpEnvelope) => {
        for (const op of env.ops) if ('next' in op) sent.push(op.next);
      });
      const [older, newer] = [createTransaction(), createTransaction()];
      older.enter(() => doc.a.set(1));
      sync.flush();
      newer.enter(() => doc.a.set(2));
      sync.flush();
      older.restore();
      sync.flush();
      newer.restore();
      sync.flush();
      expect(doc()).toEqual({ a: 0 });
      expect(sent).toEqual([1, 2, 0]);
    }));
});

// ─── random histories ────────────────────────────────────────────────────────────────────

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

type Row = { x: number; y: number };
const KEYS = ['s0', 's1', 'm', 'a', 'b', 'r.x', 'r.y'] as const;
type Key = (typeof KEYS)[number];

/** One world of signals and store fields, and what each should show by the writes that stand. */
function play(seed: number, commitRate: number, outsideRate: number) {
  const r = mulberry32(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const signals = { s0: signal(0), s1: signal(0) };
  const raw = mutable({ v: 0 });
  const m = transactional(raw);
  const doc = inCtx(() =>
    store<{ a: number; b: number; r: Row }>({
      a: 0,
      b: 0,
      r: { x: 0, y: 0 },
    }),
  );
  const leaf = (key: Key): WritableSignal<number> => {
    if (key === 's0' || key === 's1') return signals[key];
    if (key === 'r.x') return doc.r.x;
    if (key === 'r.y') return doc.r.y;
    return key === 'a' ? doc.a : doc.b;
  };
  const shown = (key: Key): number =>
    untracked(() => (key === 'm' ? m().v : leaf(key)()));

  type Write = { key: Key; value: number; by: Transaction | null };
  let writes: Write[] = [];
  let n = 0;
  const write = (by: Transaction | null, key: Key) => {
    const value = ++n;
    writes.push({ key, value, by });
    if (key !== 'm')
      return by ? by.set(leaf(key), value) : leaf(key).set(value);
    if (by) by.enter(() => m.mutate((o) => ((o.v = value), o)));
    else raw.set({ v: value });
  };
  const replaceRow = (by: Transaction) => {
    const row = { x: ++n, y: ++n };
    writes.push({ key: 'r.x', value: row.x, by });
    writes.push({ key: 'r.y', value: row.y, by });
    by.set(doc.r as unknown as WritableSignal<Row>, row);
  };

  const wrong: string[] = [];
  const look = (what: string) => {
    for (const key of KEYS) {
      const want = writes.findLast((w) => w.key === key)?.value ?? 0;
      if (shown(key) !== want)
        wrong.push(`seed ${seed}, ${what}: ${key} ${shown(key)}, not ${want}`);
    }
  };
  let open: Transaction[] = [];
  let olderFirst = 0;
  const end = () => {
    const txn = pick(open);
    if (txn !== open.at(-1)) olderFirst++;
    open = open.filter((t) => t !== txn);
    const isCommit = r() < commitRate;
    if (isCommit) txn.clear();
    else {
      txn.restore();
      writes = writes.filter((w) => w.by !== txn);
    }
    look(isCommit ? 'commit' : 'abort');
  };
  for (let i = 0; i < 24; i++) {
    const x = r();
    if (!open.length || (x < 0.2 && open.length < 4))
      open.push(createTransaction());
    else if (x < outsideRate) write(null, pick(KEYS));
    else if (x < 0.8) {
      const txn = pick(open);
      txn.enter(() => {
        for (let k = 1 + Math.floor(r() * 3); k > 0; k--)
          if (r() < 0.15) replaceRow(txn);
          else write(txn, pick(KEYS));
      });
    } else end();
  }
  while (open.length) end();
  return { wrong, olderFirst, end: KEYS.map(shown) };
}

describe('ending in any order: random histories', () => {
  const sweep = (commitRate: number, outsideRate: number) => {
    const wrong: string[] = [];
    let olderFirst = 0;
    const ends: number[][] = [];
    for (let seed = 1; seed <= 400; seed++) {
      const h = play(seed, commitRate, outsideRate);
      wrong.push(...h.wrong);
      olderFirst += h.olderFirst;
      ends.push(h.end);
    }
    expect(olderFirst).toBeGreaterThan(400);
    expect(wrong.slice(0, 3)).toEqual([]);
    return ends;
  };

  it('all abort and nobody else wrote: every value is what it was at the start', () => {
    for (const end of sweep(0, 0)) expect(end).toEqual(KEYS.map(() => 0));
  });

  it('some commit: what they wrote stays, and nothing of the others does', () => {
    sweep(0.4, 0);
  });

  it('some commit and others write outside: each value is the newest write that stands', () => {
    sweep(0.4, 0.35);
  });
});
