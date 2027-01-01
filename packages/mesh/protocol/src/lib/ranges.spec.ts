import { describe, expect, it } from 'vitest';
import {
  createRanges,
  cutOrigins,
  recordAdmission,
  type AdmissionEvidence,
} from './ranges';
import type { Hlc, RegisterCheckpoint } from './wire';

describe('recordAdmission', () => {
  const fresh = (): AdmissionEvidence => ({
    ranges: new Map(),
    settled: new Map(),
  });
  const at = (origin: string, version: number, p: number) => ({
    origin,
    version,
    hlc: { p, l: 0 },
  });

  it('opens an origin on its first admitted version and settles it as the run grows', () => {
    const evidence = fresh();
    recordAdmission(evidence, at('a', 7, 70));
    recordAdmission(evidence, at('a', 8, 80));
    expect(evidence.ranges.get('a')?.toJSON()).toEqual([[7, 8]]);
    expect(evidence.settled.get('a')).toEqual({ p: 80, l: 0 });
  });

  it('a hole does not hold the settled stamp back: it follows the highest admitted version', () => {
    const evidence = fresh();
    recordAdmission(evidence, at('a', 1, 10));
    recordAdmission(evidence, at('a', 3, 30));
    expect(evidence.ranges.get('a')?.toJSON()).toEqual([
      [1, 1],
      [3, 3],
    ]);
    expect(evidence.settled.get('a')).toEqual({ p: 30, l: 0 });
  });

  it('continues from restored evidence exactly as the room that never stopped would', () => {
    const live = fresh();
    for (let v = 2; v <= 6; v++) recordAdmission(live, at('a', v, v * 10));
    const restored: AdmissionEvidence = {
      ranges: new Map([['a', createRanges([[2, 4]])]]),
      settled: new Map([['a', { p: 40, l: 0 }]]),
    };
    recordAdmission(restored, at('a', 5, 50));
    recordAdmission(restored, at('a', 6, 60));
    expect(restored.ranges.get('a')?.toJSON()).toEqual(
      live.ranges.get('a')?.toJSON(),
    );
    expect(restored.settled).toEqual(live.settled);
  });

  it('everMax holds the highest stamp per origin, the logical counter included, whatever the arrival order', () => {
    const evidence: AdmissionEvidence = { ...fresh(), everMax: new Map() };
    const stamps = [
      { p: 5, l: 0 },
      { p: 5, l: 2 },
      { p: 4, l: 9 },
      { p: 5, l: 1 },
    ];
    stamps.forEach((hlc, i) =>
      recordAdmission(evidence, { origin: 'a', version: i + 1, hlc }),
    );
    expect(evidence.everMax?.get('a')).toEqual({ p: 5, l: 2 });
    recordAdmission(evidence, { origin: 'a', version: 5, hlc: { p: 6, l: 0 } });
    expect(evidence.everMax?.get('a')).toEqual({ p: 6, l: 0 });
  });

  it('minimal evidence takes an envelope that names its generation', () => {
    const evidence = fresh();
    expect(() =>
      recordAdmission(evidence, { ...at('a', 1, 10), instance: 'g' }),
    ).not.toThrow();
    expect(evidence.ranges.get('a')?.toJSON()).toEqual([[1, 1]]);
  });
});

describe('createRanges', () => {
  it('grows one range from 1 under in-order admission; the prefix is the maximum', () => {
    const r = createRanges();
    expect(r.max()).toBe(0);
    expect(r.prefix()).toBe(0);
    for (let v = 1; v <= 5; v++) expect(r.add(v)).toBe(true);
    expect(r.toJSON()).toEqual([[1, 5]]);
    expect(r.prefix()).toBe(5);
    expect(r.add(3)).toBe(false); // already admitted
    expect(r.has(3)).toBe(true);
    expect(r.has(6)).toBe(false);
  });

  it('keeps a hole as two ranges and closes it when the missing version arrives', () => {
    const r = createRanges();
    r.add(1);
    r.add(3);
    expect(r.toJSON()).toEqual([
      [1, 1],
      [3, 3],
    ]);
    expect(r.prefix()).toBe(1);
    expect(r.max()).toBe(3);
    expect(r.has(2)).toBe(false);
    r.add(2);
    expect(r.toJSON()).toEqual([[1, 3]]);
    expect(r.prefix()).toBe(3);
  });

  it('restores from persisted ranges; the prefix is the end of the first run, wherever it starts', () => {
    const r = createRanges([
      [4, 6],
      [2, 2],
    ]);
    expect(r.toJSON()).toEqual([
      [2, 2],
      [4, 6],
    ]);
    // an origin that entered the generation at 2 settles from 2: nothing below an admitted
    // version is admitted later, so where the run starts takes nothing from what it proves
    expect(r.prefix()).toBe(2);
    expect(r.max()).toBe(6);
    r.add(3);
    expect(r.toJSON()).toEqual([[2, 6]]);
    expect(r.prefix()).toBe(6);
  });

  it('an origin whose first admitted version is above 1 has a prefix from its first version on', () => {
    const r = createRanges();
    r.add(58);
    expect(r.prefix()).toBe(58);
    r.add(59);
    expect(r.prefix()).toBe(59);
    r.add(61);
    expect(r.prefix()).toBe(59);
  });
});

describe('recordAdmission: who keeps no outbox', () => {
  const fresh = () => ({
    ranges: new Map(),
    settled: new Map(),
    receipts: new Map(),
    passing: new Map<string, number>(),
  });
  const at = (origin: string, version: number) => ({
    origin,
    version,
    hlc: { p: version, l: 0 },
  });

  it('lists an origin at its first write, under the generation it wrote in, and not again', () => {
    const evidence = fresh();
    recordAdmission(evidence, at('tab', 1), { passing: true, generation: 3 });
    expect([...evidence.passing]).toEqual([['tab', 3]]);
    recordAdmission(evidence, at('tab', 2), { passing: true, generation: 5 });
    expect([...evidence.passing]).toEqual([['tab', 3]]);
  });

  it('never lists an origin whose first write came with an outbox', () => {
    const evidence = fresh();
    recordAdmission(evidence, at('saved', 1), {
      passing: false,
      generation: 0,
    });
    recordAdmission(evidence, at('saved', 2), { passing: true, generation: 0 });
    expect(evidence.passing.size).toBe(0);
  });

  it('takes an origin off the list when it writes with an outbox', () => {
    const evidence = fresh();
    recordAdmission(evidence, at('tab', 1), { passing: true, generation: 0 });
    recordAdmission(evidence, at('tab', 2), { passing: false, generation: 1 });
    expect(evidence.passing.size).toBe(0);
  });

  it('leaves the list alone when nobody says who wrote', () => {
    const evidence = fresh();
    evidence.passing.set('tab', 2);
    recordAdmission(evidence, at('tab', 1));
    recordAdmission(evidence, at('other', 1));
    expect([...evidence.passing]).toEqual([['tab', 2]]);
  });
});

describe('cutOrigins', () => {
  const stamp = (p: number): Hlc => ({ p, l: 0 });
  /** A room closing generation `closed`: `wrote` were admitted in it, `passing` is the list before. */
  const closing = (passing: Record<string, number>, wrote: string[] = []) => {
    const origins = [...Object.keys(passing), ...wrote, 'saved'];
    return {
      ranges: new Map(wrote.map((o) => [o, createRanges([[1, 1]])])),
      receipts: new Map(origins.map((o) => [o, createRanges([[1, 1]])])),
      passing: new Map(Object.entries(passing)),
      preCutMax: new Map(origins.map((o) => [o, stamp(1)])),
    };
  };
  const names = (m: ReadonlyMap<string, unknown>) => [...m.keys()].sort();
  const trace = (
    origin: string,
    where: 'sibling' | 'water',
  ): RegisterCheckpoint[] => [
    {
      path: ['k'],
      siblings:
        where === 'sibling'
          ? [
              {
                kind: 'set',
                value: 1,
                writer: origin,
                origin,
                hlc: stamp(1),
                epoch: 0,
              },
            ]
          : [],
      water: where === 'water' ? { [origin]: stamp(1) } : {},
    },
  ];

  it('an origin that wrote in the closed generation takes its index, a silent one keeps its own', () => {
    const evidence = closing({ wrote: 0, silent: 1 }, ['wrote']);
    const floor = cutOrigins(evidence, { closed: 4, floor: 0, seed: [] });
    expect(Object.fromEntries(evidence.passing)).toEqual({
      wrote: 4,
      silent: 1,
    });
    expect(floor).toBe(0);
    expect(names(evidence.receipts)).toEqual(['saved', 'silent', 'wrote']);
  });

  it('an origin with an outbox that wrote is not listed by the cut', () => {
    const evidence = closing({}, ['saved']);
    cutOrigins(evidence, { closed: 4, floor: 0, seed: [], afterCuts: 1 });
    expect(evidence.passing.size).toBe(0);
    expect(names(evidence.receipts)).toEqual(['saved']);
  });

  it('forgets an origin silent for longer than the limit, and only then raises the floor', () => {
    // closing 4 opens 5: with a limit of 2 an origin last seen in 3 stays, one last seen in 2 goes
    const evidence = closing({ edge: 3, gone: 2 });
    const floor = cutOrigins(evidence, {
      closed: 4,
      floor: 0,
      seed: [],
      afterCuts: 2,
    });
    expect(Object.fromEntries(evidence.passing)).toEqual({ edge: 3 });
    expect(names(evidence.receipts)).toEqual(['edge', 'saved']);
    expect(names(evidence.preCutMax)).toEqual(['edge', 'saved']);
    expect(floor).toBe(3);

    const kept = closing({ edge: 3 });
    expect(
      cutOrigins(kept, { closed: 4, floor: 1, seed: [], afterCuts: 2 }),
    ).toBe(1);
  });

  it('an origin that writes in the generation a cut closes is never forgotten by that cut', () => {
    const evidence = closing({ back: 0 }, ['back']);
    const floor = cutOrigins(evidence, {
      closed: 9,
      floor: 0,
      seed: [],
      afterCuts: 1,
    });
    expect(Object.fromEntries(evidence.passing)).toEqual({ back: 9 });
    expect(floor).toBe(0);
  });

  it.each(['sibling', 'water'] as const)(
    'keeps a silent origin with a %s in the seed, and the floor with it',
    (where) => {
      const evidence = closing({ gone: 0 });
      const floor = cutOrigins(evidence, {
        closed: 4,
        floor: 0,
        seed: trace('gone', where),
        afterCuts: 1,
      });
      expect(Object.fromEntries(evidence.passing)).toEqual({ gone: 0 });
      expect(names(evidence.receipts)).toEqual(['gone', 'saved']);
      expect(names(evidence.preCutMax)).toEqual(['gone', 'saved']);
      expect(floor).toBe(0);
    },
  );

  it('never lowers the floor', () => {
    const evidence = closing({ gone: 0 });
    expect(
      cutOrigins(evidence, { closed: 4, floor: 7, seed: [], afterCuts: 3 }),
    ).toBe(7);
    expect(evidence.passing.size).toBe(0);
  });

  it.each([undefined, 0, -1, 1.5, NaN, Infinity, '2' as unknown as number])(
    'a limit of %s is off: nobody is forgotten',
    (afterCuts) => {
      const evidence = closing({ gone: 0 });
      const floor = cutOrigins(evidence, {
        closed: 40,
        floor: 0,
        seed: [],
        afterCuts,
      });
      expect(Object.fromEntries(evidence.passing)).toEqual({ gone: 0 });
      expect(floor).toBe(0);
    },
  );
});
