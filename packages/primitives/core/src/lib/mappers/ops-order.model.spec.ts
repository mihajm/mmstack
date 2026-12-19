import { computed, signal, type WritableSignal } from '@angular/core';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  insertElement,
  moveElement,
  orderedEntries,
  POS_SEGMENT,
  removeElement,
} from '../store/keyed-container';
import { diffOps, invertBatch, type StoreOp } from '../store/op-log';
import { mapArray } from './map-array';

// the searches run for seconds; the default limit is too close when the whole suite runs beside them
vi.setConfig({ testTimeout: 60_000 });

// Can the rows of a keyed container be kept in reading order from the ops of each write?
//
// Today a keyed container reaches a list in two steps: `orderedEntries` sorts the whole record, and
// `mapArray` matches every row by its key. The model below keeps the order between writes and takes
// each change from the ops: an op names the element it touched, and only that element is placed
// again, by a binary search. The rule it must hold against the two steps, after any run of writes:
//
//   the same keys in the same order, the same values, and an entry kept exactly where they keep one
//
// A run is a list of writes through the container's own helpers, each diffed by the store's `diffOps`,
// with undo by `invertBatch`. Some writes are read at once and some are left to pile up, so the model
// also takes several writes in one go. No hit in a bounded search is evidence, not a proof.
//
// NON-COVERAGE:
// - ops that reach the list through a merge with another replica
// - an index per row: an insert at the head moves every index, so a model that offers one cannot
//   touch a single entry
// - elements without a `~pos`, duplicate positions, arrays inside a row
// - cost: this checks that the answers agree, never how long either takes
//
// Values are compared by content. A write that changes nothing makes a new object and no op, so the
// two steps hold the new object and the model the old one, with the same content.

type Row = Record<string, unknown>;
type Container = Record<string, Row>;
type Entry = { readonly key: string; readonly value: WritableSignal<Row> };

const posOf = (row: Row | undefined): string => {
  const pos = row?.[POS_SEGMENT];
  return typeof pos === 'string' ? pos : '';
};

type Kept = {
  rows(): readonly Entry[];
  take(ops: readonly StoreOp[], now: Container): void;
  readonly rebuilds: number;
};

/**
 * `rebuildOver`: a batch of more ops than this is taken by sorting once. `followMoves: false` is the
 * control: it leaves an element where it was when its position changes.
 */
function keptOrder(
  start: Container,
  rebuildOver = Infinity,
  followMoves = true,
): Kept {
  let order: { key: string; pos: string }[] = [];
  let entries = new Map<string, Entry>();
  let rebuilds = 0;

  const slot = (pos: string, key: string): number => {
    let lo = 0;
    let hi = order.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const at = order[mid];
      if (at.pos < pos || (at.pos === pos && at.key < key)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const rebuild = (now: Container): void => {
    const next = new Map<string, Entry>();
    order = orderedEntries(now).map(({ key, pos, value }) => {
      const kept = entries.get(key);
      if (kept) kept.value.set(value);
      next.set(key, kept ?? { key, value: signal(value) });
      return { key, pos };
    });
    entries = next;
  };

  const place = (key: string, now: Container): void => {
    const entry = entries.get(key);
    const row = Object.hasOwn(now, key) ? now[key] : undefined;
    const held = entry ? slot(posOf(entry.value()), key) : -1;
    if (!row) {
      if (entry) order.splice(held, 1);
      entries.delete(key);
      return;
    }
    const pos = posOf(row);
    if (!entry) {
      entries.set(key, { key, value: signal(row) });
      order.splice(slot(pos, key), 0, { key, pos });
      return;
    }
    entry.value.set(row);
    if (order[held].pos === pos || !followMoves) return;
    order.splice(held, 1);
    order.splice(slot(pos, key), 0, { key, pos });
  };

  rebuild(start);
  return {
    rows: () => order.map((at) => entries.get(at.key) as Entry),
    take(ops, now) {
      if (ops.length > rebuildOver || ops.some((op) => !op.path.length)) {
        rebuilds++;
        rebuild(now);
        return;
      }
      for (const op of ops) place(String(op.path[0]), now);
    },
    get rebuilds() {
      return rebuilds;
    },
  };
}

type Write =
  | { readonly do: 'edit' | 'nest'; readonly at: number; readonly n: number }
  | { readonly do: 'move'; readonly at: number; readonly to: number }
  | { readonly do: 'insert'; readonly to: number; readonly n: number }
  | { readonly do: 'remove'; readonly at: number }
  | { readonly do: 'undo' };

type Step = { readonly write: Write; readonly read: boolean };

const START = 4;

const writes: fc.Arbitrary<Write> = fc.oneof(
  fc.record({
    do: fc.constantFrom('edit' as const, 'nest' as const),
    at: fc.nat(9),
    n: fc.nat(3),
  }),
  fc.record({ do: fc.constant('move' as const), at: fc.nat(9), to: fc.nat(9) }),
  fc.record({
    do: fc.constant('insert' as const),
    to: fc.nat(9),
    n: fc.nat(3),
  }),
  fc.record({ do: fc.constant('remove' as const), at: fc.nat(9) }),
  fc.constant({ do: 'undo' as const }),
);

const steps = fc.array(
  fc.record({
    write: writes,
    read: fc.oneof(
      { weight: 2, arbitrary: fc.constant(true) },
      { weight: 1, arbitrary: fc.constant(false) },
    ),
  }),
  { maxLength: 40, size: 'max' },
);

type Played = {
  /** The first read where the two disagree, or `null`. */
  readonly difference: string | null;
  readonly reads: number;
  readonly moves: number;
  readonly undone: number;
  readonly piled: number;
  readonly rebuilds: number;
  readonly keptAcross: number;
};

function play(
  run: readonly Step[],
  rebuildOver = Infinity,
  followMoves = true,
): Played {
  const doc = signal<Container>({});
  for (let i = 0; i < START; i++) insertElement<Row>(doc, `s${i}`, { n: 0 });
  let minted = 0;

  const judge = mapArray(
    computed(() => orderedEntries(doc())),
    (entry) => ({ key: entry().key, entry }),
    { key: (entry) => entry.key },
  );
  const kept = keptOrder(doc(), rebuildOver, followMoves);

  let lastJudge = new Map(judge().map((row) => [row.key, row] as const));
  let lastKept = new Map(kept.rows().map((row) => [row.key, row] as const));
  const history: { before: Container; ops: StoreOp[] }[] = [];
  let pending: StoreOp[] = [];
  const out = {
    reads: 0,
    moves: 0,
    undone: 0,
    piled: 0,
    keptAcross: 0,
  };

  const apply = (write: Write): void => {
    const before = doc();
    if (write.do === 'undo') {
      const last = history.pop();
      if (!last) return;
      doc.set(last.before);
      pending.push(...invertBatch(last.ops));
      out.undone++;
      return;
    }
    const keys = orderedEntries(before).map((entry) => entry.key);
    const key = 'at' in write ? keys[write.at % (keys.length || 1)] : undefined;
    if (write.do === 'insert')
      insertElement<Row>(
        doc,
        `n${minted++}`,
        { n: write.n },
        write.to % (keys.length + 1),
      );
    else if (!key) return;
    else if (write.do === 'remove') removeElement(doc, key);
    else if (write.do === 'move') moveElement(doc, key, write.to % keys.length);
    else if (write.do === 'edit')
      doc.update((c) => ({ ...c, [key]: { ...c[key], n: write.n } }));
    else
      doc.update((c) => ({ ...c, [key]: { ...c[key], meta: { x: write.n } } }));
    const ops = diffOps(before, doc(), { arrays: 'unit' });
    if (!ops.length) return;
    if (ops.some((op) => op.path[1] === POS_SEGMENT)) out.moves++;
    history.push({ before, ops });
    pending.push(...ops);
  };

  const compare = (): string | null => {
    if (pending.length > 1) out.piled++;
    kept.take(pending, doc());
    pending = [];
    out.reads++;
    const expected = judge();
    const actual = kept.rows();
    const keys = (rows: readonly { key: string }[]): string =>
      rows.map((row) => row.key).join(' ');
    if (keys(expected) !== keys(actual))
      return `order: ${keys(expected)} | kept: ${keys(actual)}`;
    for (let i = 0; i < expected.length; i++) {
      const { key } = expected[i];
      const [value, keptValue] = [
        JSON.stringify(expected[i].entry().value),
        JSON.stringify(actual[i].value()),
      ];
      if (value !== keptValue)
        return `value of ${key}: ${value} | kept: ${keptValue}`;
      const same = lastJudge.get(key) === expected[i];
      if (same !== (lastKept.get(key) === actual[i]))
        return `entry of ${key}: ${same ? 'the same one' : 'a new one'} | kept: ${same ? 'a new one' : 'the same one'}`;
      if (same) out.keptAcross++;
    }
    lastJudge = new Map(expected.map((row) => [row.key, row] as const));
    lastKept = new Map(actual.map((row) => [row.key, row] as const));
    return null;
  };

  let difference: string | null = null;
  for (const step of run) {
    apply(step.write);
    if (step.read) difference = compare();
    if (difference) break;
  }
  difference ??= compare();
  return { difference, ...out, rebuilds: kept.rebuilds };
}

const SEED = 20261218;

/** Searches for a run where the two disagree; returns the shrunk difference, or `null`. */
function search(
  numRuns: number,
  rebuildOver = Infinity,
  followMoves = true,
): string | null {
  const out = fc.check(
    fc.property(
      steps,
      (run) => play(run, rebuildOver, followMoves).difference === null,
    ),
    { numRuns, seed: SEED },
  );
  if (!out.failed) return null;
  const run = (out.counterexample as [Step[]])[0];
  const { difference } = play(run, rebuildOver, followMoves);
  // a run that failed without a difference that replays is a fault of this search, never a result
  if (!difference)
    throw new Error(
      `the search stopped on a run that shows no difference when replayed\n${String((out as { errorInstance?: unknown }).errorInstance ?? '')}`,
    );
  return `${difference}\n${JSON.stringify(run)}`;
}

describe('rows kept in order from the ops of each write', () => {
  it('builds runs with moves, undone writes, several writes before a read, and entries kept across reads', () => {
    const total = { runs: 0, reads: 0, moves: 0, undone: 0, piled: 0, kept: 0 };
    fc.assert(
      fc.property(steps, (run) => {
        const out = play(run);
        total.runs++;
        total.reads += out.reads;
        total.moves += out.moves;
        total.undone += out.undone;
        total.piled += out.piled;
        total.kept += out.keptAcross;
      }),
      { numRuns: 300, seed: SEED },
    );
    expect(total.reads / total.runs).toBeGreaterThan(6);
    expect(total.moves / total.runs).toBeGreaterThan(2);
    expect(total.undone / total.runs).toBeGreaterThan(2);
    expect(total.piled / total.runs).toBeGreaterThan(2);
    expect(total.kept / total.reads).toBeGreaterThan(2);
  });

  it('agrees with ordering the record and matching by key', () => {
    expect(search(3000)).toBeNull();
  });

  it('agrees when a pile of more than two ops is taken by sorting once', () => {
    let rebuilds = 0;
    fc.assert(
      fc.property(steps, (run) => {
        rebuilds += play(run, 2).rebuilds;
      }),
      { numRuns: 100, seed: SEED },
    );
    expect(rebuilds).toBeGreaterThan(40);
    expect(search(2000, 2)).toBeNull();
  });

  it('a model that leaves a moved element where it was is caught', () => {
    expect(search(1000, Infinity, false)).not.toBeNull();
  });

  it('pinned: a move is one op at the position of one element, and only that element is placed again', () => {
    const doc = signal<Container>({});
    for (const key of ['a', 'b', 'c']) insertElement<Row>(doc, key, { n: 0 });
    const before = doc();
    const kept = keptOrder(before);
    const entries = kept.rows();
    moveElement(doc, 'c', 0);
    const ops = diffOps(before, doc(), { arrays: 'unit' });
    expect(ops.map((op) => op.path)).toEqual([['c', POS_SEGMENT]]);
    kept.take(ops, doc());
    expect(kept.rows().map((row) => row.key)).toEqual(['c', 'a', 'b']);
    expect(kept.rows()).toEqual([entries[2], entries[0], entries[1]]);
  });
});
