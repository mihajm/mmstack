import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LibraryReplica,
  lockstep,
  LOCKSTEP_KINDS,
  LOCKSTEP_PINS,
  MANY_KINDS,
  parted,
  withBound,
} from './testing/array-stamps.lockstep';
import { BOUND_PLANTS, CASES, flaws } from './testing/array-stamps.model';

vi.setConfig({ testTimeout: 120_000 });

// `array-stamps.ts` beside `testing/array-stamps.model.ts`, on the same histories. After every write,
// commit, fold, snapshot and collection both show the same list, would send the same stamps for it,
// and have sent the same write. The long runs are in
// `array-stamps.lockstep.model.nightly.spec.ts`.
//
// NON-COVERAGE: the registers, what a write cites and its epoch are the model's on both sides, so
// nothing here speaks for the store that will call the module; the order of the keys of a record;
// values JSON cannot carry, opaque values and hostile stamps are in `array-stamps.spec.ts`.

describe('the stamps of arrays do what their model does', () => {
  afterEach(() => {
    LibraryReplica.fault = undefined;
    flaws.clear();
  });

  it.each(CASES.map((c) => [c[0], c] as const))(
    '%s',
    (_, [, policy, base, steps]) => {
      expect(lockstep(base, steps, policy, 7)).toBeNull();
    },
  );

  it.each(Object.keys(LOCKSTEP_KINDS))('%s', (name) => {
    expect(parted(LOCKSTEP_KINDS[name], 1, 101)).toBeNull();
  });

  it.each(LOCKSTEP_PINS)(
    '%s, seed %i: a history that was red once',
    (name, seed) => {
      expect(parted(LOCKSTEP_KINDS[name], seed, seed + 1)).toBeNull();
    },
  );

  const all = { ...LOCKSTEP_KINDS, ...MANY_KINDS };
  it.each(Object.keys(all))('with a bound of two: %s', (name) => {
    expect(withBound(2, () => parted(all[name], 1, 101))).toBeNull();
  });

  it.each(BOUND_PLANTS)('with a bound of two, is red with: %s', (name) => {
    flaws.add(name);
    const found = Object.values(MANY_KINDS).map((kind) =>
      withBound(2, () => parted(kind, 1, 201)),
    );
    expect(found.some((x) => x !== null)).toBe(true);
  });

  it.each(Object.keys(LOCKSTEP_KINDS))(
    'is red when the library forgets a stamp: %s',
    (name) => {
      LibraryReplica.fault = ({ value, marks }) => ({
        value,
        marks: { ...marks, rows: marks.rows.slice(1) },
      });
      expect(parted(LOCKSTEP_KINDS[name], 1, 101)).not.toBeNull();
    },
  );

  it.each(Object.keys(LOCKSTEP_KINDS))(
    'is red when the model lets the earlier write win: %s',
    (name) => {
      flaws.add('lowest stamp wins');
      // a row function is asked for most rows two sides changed, and there the order says nothing
      expect(parted(LOCKSTEP_KINDS[name], 1, 2001)).not.toBeNull();
    },
  );
});
