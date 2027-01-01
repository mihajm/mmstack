import { signal, untracked, type WritableSignal } from '@angular/core';
import {
  declareRecordOptions,
  recordWrite,
} from '../concurrent/active-transaction';
import type { RecordOptions } from '../concurrent/transaction';
import type { ArrayRoad, ArrayStart } from './array-writes';
import { diffOps } from './op-log';

type Path = readonly (string | number)[];
type Starts = ReadonlyMap<string, readonly [Path, ArrayStart]>;

/** An abort puts back what the transaction took away. What it added is harmless: see `wrote`. */
const takenBack = (
  mine: Starts | undefined,
  now: Starts | undefined,
  before: Starts | undefined,
): Starts => {
  const out = new Map(now);
  for (const [key, was] of before ?? [])
    if (out.get(key) === mine?.get(key)) out.set(key, was);
  return out;
};

/**
 * What a fork of a synced store found at each array it holds an edit in, as it first wrote there.
 * Its commit says by that what the fork changed and what it had seen.
 */
export const arrayStarts = (
  road: ArrayRoad,
  /** Whether the fork holds an edit at a path, or at something around it. */
  holdsAt: (path: Path) => boolean,
) => {
  const starts = signal<Starts>(new Map());
  declareRecordOptions(starts as WritableSignal<unknown>, {
    reconcile: takenBack as RecordOptions['reconcile'],
  });
  const keep = (next: Starts): void => {
    recordWrite(starts as WritableSignal<unknown>);
    starts.set(next);
  };
  return {
    /** Before a write that leads from `showed` to `wrote`, over `base`. */
    wrote: (base: unknown, showed: unknown, wrote: unknown): void => {
      if (Object.is(showed, wrote)) return;
      let next: Map<string, readonly [Path, ArrayStart]> | undefined;
      for (const op of diffOps(showed, wrote, { arrays: 'unit' })) {
        const isArray =
          (op.kind === 'set' && Array.isArray(op.next)) ||
          (op.kind !== 'clear' && Array.isArray(op.prev));
        // a start from an edit that has ended is of no use to this one
        if (!isArray || holdsAt(op.path)) continue;
        const start = road.startAt(base, op.path);
        if (!start) continue;
        next ??= new Map(untracked(starts));
        next.set(JSON.stringify(op.path), [op.path, start]);
      }
      if (next) keep(next);
    },
    /** After the fork looked at `base` again: each edit it still holds starts from there. */
    rebased: (base: unknown): void => {
      if (!untracked(starts).size) return;
      const next = new Map<string, readonly [Path, ArrayStart]>();
      for (const [key, [path]] of untracked(starts)) {
        const start = holdsAt(path) && road.startAt(base, path);
        if (start) next.set(key, [path, start]);
      }
      keep(next);
    },
    clear: (): void => {
      if (untracked(starts).size) keep(new Map());
    },
    /** What a commit of `value` over `base` writes. */
    resolve: <V>(base: V, value: V): V =>
      road.resolve(base, value, untracked(starts).values()) as V,
  };
};
