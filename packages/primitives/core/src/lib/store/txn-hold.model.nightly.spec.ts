import { describe, expect, it, vi } from 'vitest';
import {
  DEEPER,
  DROPPED,
  every,
  EXTRA,
  faultsOf,
  ITEM_KINDS,
  KINDS,
  MORE,
  NOT_THERE,
  RENAMES,
  RULES,
  type Rules,
  SMALL,
  sweep,
  type Tally,
  UNMADE,
} from './testing/txn-hold.model';

vi.setConfig({ testTimeout: 3_600_000 });

// The long sweeps of `txn-hold.model.spec.ts`.

const LOST = 'a saved write is lost and named';

describe('every history of four acts out of fifteen, ended both ways, keeps the promises', () => {
  const [, keyed, unkeyed, again, elsewhere, leaf, renamed] = SMALL;
  const run = (k: (typeof SMALL)[number], over: Partial<Rules> = {}): Tally => {
    const t = every(k, { ...RULES, ...over });
    expect(faultsOf(t)).toEqual({});
    return t;
  };
  /** How many histories; what is lost, dropped with a transaction, ended below a removal. */
  const counts = (t: Tally) => [
    t.histories,
    ...[LOST, DROPPED, UNMADE].map((name) => t.named.get(name) ?? 0),
  ];

  it('over rows with a key', () => {
    expect(counts(run(keyed))).toEqual([71_968, 107, 1173, 0]);
  });
  it('over rows with no key, followed by content and told by place', () => {
    const [one, two] = [run(unkeyed), run(unkeyed, { rows: 'place' })];
    expect(counts(one)).toEqual([71_968, 110, 1173, 0]);
    expect([one, two].map((t) => t.named.get(NOT_THERE) ?? 0)).toEqual([
      0, 114,
    ]);
  });
  it('over a row put back under its key', () => {
    expect(counts(run(again))).toEqual([88_128, 10, 96, 92]);
  });
  it('over rows given another key', () => {
    expect(run(renamed).histories).toBe(359_680);
  });
  it('over rows put elsewhere', () => {
    expect(counts(run(elsewhere))).toEqual([81_250, 284, 3098, 0]);
  });
  it('over a record replaced by a leaf', () => {
    expect(counts(run(leaf))).toEqual([88_128, 25, 196, 180]);
  });
});

describe('random histories keep the promises', () => {
  const kinds = [
    ...KINDS,
    ...MORE,
    ...DEEPER,
    ...EXTRA,
    ...RENAMES,
    ...ITEM_KINDS,
  ];
  const sweeps = (n: number, rules: Rules, seed: number) => {
    for (const k of kinds)
      for (const how of ['end', 'mixed', 'abort'] as const)
        expect([
          k.name,
          how,
          faultsOf(sweep({ ...k, how }, n, rules, seed)),
        ]).toEqual([k.name, how, {}]);
  };
  for (const seed of [12, 21, 31, 41, 51])
    it(`with the rules, from seed ${seed}`, () => sweeps(1200, RULES, seed));
  it('with a row with no key told by place', () =>
    sweeps(300, { ...RULES, rows: 'place' }, 11));
});
