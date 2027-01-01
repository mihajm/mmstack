import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  faults,
  HOLD_KINDS,
  holdPart,
} from './testing/array-stamps.hold.histories';

vi.setConfig({ testTimeout: 120_000 });

// Random histories of lists on real stores, with transactions that are held and forks. The laws and how
// they are judged are in the support file.
//
// A history that broke a rule once is written out step by step in `op-sync.arrays-held.spec.ts`. Its
// seed is no pin: any new draw in the generator turns it into another history.
//
// NON-COVERAGE: see `HOLD_KINDS` for what is asked of the kinds with lists inside lists, rows that share
// a key, overrides and cuts: there an edit can be lost by rule, so only the other laws hold.
//  - An edit beside a row that was taken out and put in again may lose to the new row, so a rule by
//    which it stands is not asked for here; nor is where such a row stands.
//  - Ops handed in under a frontier (`emitOps` in a `commitScope`) are drawn by no kind: a scope
//    writes the store.
//  - A row that a fork takes out can be back when a transaction was held as the fork was committed: where
//    the list shown had no such row by then, or held an edit in it, and the transaction then aborts or
//    ends with the edit. That is not asked for here.
//  - What is told by `onLost` excuses a loss; that nothing is told without need is not judged.
const ALONE = 'three, by key, nothing beside a transaction';
const ALL = Object.keys(HOLD_KINDS);

describe('lists several people write while transactions are held', () => {
  beforeEach(() => vi.spyOn(console, 'warn').mockReturnValue(undefined));
  afterEach(() => {
    faults.clear();
    vi.restoreAllMocks();
  });

  it.each(ALL)('%s: no edit is lost, and nothing aborted is left', (name) => {
    expect(holdPart(name, 1, 300)).toBeNull();
  });

  it('control: red when the stamps are lost on the way, and when an abort counts', () => {
    faults.add('stamps are lost');
    expect(holdPart(ALONE, 1, 400)).not.toBeNull();
    faults.clear();
    faults.add('an abort counts');
    expect(holdPart(ALONE, 1, 400)).not.toBeNull();
  });
});
