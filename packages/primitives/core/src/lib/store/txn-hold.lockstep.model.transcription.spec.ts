import { describe, expect, it, vi } from 'vitest';
import {
  DEEPER,
  EXTRA,
  ITEM_KINDS,
  KINDS,
  MORE,
  type Rec,
  RENAMES,
} from './testing/txn-hold.model';
import {
  differing,
  lockstep,
  ON_THE_WAY,
  onTheWay,
  PINS,
} from './testing/txn-hold.lockstep';

vi.setConfig({ testTimeout: 240_000 });

// `TxnHold` beside the replica of `txn-hold.model.ts`, on the same histories. After every act both
// show the same document, have settled the same one, have sent the same envelopes (values, what each
// replaced, what each cites, epochs), answer `holding` and `behind` alike, and have named the same
// changes as lost. What the model leaves out is in `txn-hold.spec.ts`; the long runs are in
// `txn-hold.lockstep.model.nightly.spec.ts`.
//
// NON-COVERAGE: why a change was lost; the index of a row that no key tells, in a name; the order of
// the keys of a record.

describe('the hold does what its model does', () => {
  for (const k of [
    ...KINDS,
    ...MORE,
    ...EXTRA,
    ...DEEPER,
    ...RENAMES,
    ...ITEM_KINDS,
  ])
    it(k.name, () => {
      const { found, counts } = differing(k, 60, 3);
      expect(found).toBe('');
      expect(!!counts.get('held')).toBe(k.name !== 'no transaction');
    });
  for (const value of [{ n: 5 }, { x: 1 }] as readonly Rec[])
    it(`a write below a ${'n' in value ? 'leaf' : 'gap'} in an older value`, () => {
      const setup = { keyed: false, start: ON_THE_WAY };
      for (const acts of onTheWay(value))
        for (const how of ['end', 'abort'] as const)
          expect(lockstep(acts, setup, how)).toBeUndefined();
    });
  for (const [name, acts] of Object.entries(PINS))
    it(name, () => {
      for (const how of ['end', 'mixed', 'abort'] as const)
        expect(lockstep(acts, { keyed: true }, how)).toBeUndefined();
    });
});
