import { describe, expect, it } from 'vitest';
import type { Result, SpecRecord, TestRecord } from './record';
import {
  budgetOf,
  candidates,
  checked,
  choose,
  inOrder,
  loadOf,
  rechecked,
  saved,
  staleness,
  type Reported,
} from './shadow';
import type { Entry } from './store';

const PASS: Result = { state: 'pass', errors: [] };
const FAIL: Result = {
  state: 'fail',
  errors: [{ name: 'AssertionError', message: 'expected 1 to be 2' }],
};

const test = (over: Partial<TestRecord> = {}): TestRecord => ({
  result: PASS,
  last: PASS,
  skipped: false,
  concurrent: false,
  name: 'x',
  suite: [],
  fns: [],
  expands: [],
  fs: [],
  unnamed: false,
  access: {},
  reflects: false,
  facts: {},
  ...over,
});

function rec(
  tests: Record<string, Partial<TestRecord>>,
  verified: Record<string, number>,
  groups: string[][] = [],
): SpecRecord {
  return {
    uncacheable: false,
    fns: [],
    expands: [],
    dynRoots: [],
    fs: [],
    unnamed: false,
    unplaced: [],
    lost: [],
    programs: {},
    hooks: {},
    anchors: {},
    batches: [],
    overlaps: [],
    stray: false,
    hooksOverlap: false,
    loose: false,
    reflects: false,
    suites: [],
    opaque: false,
    facts: {},
    tests: Object.fromEntries(
      Object.entries(tests).map(([id, t]) => [id, test(t)]),
    ),
    order: Object.keys(tests),
    groups,
    groupOrder: [],
    wholeFile: false,
    modules: [],
    pinned: false,
    flaky: [],
    verified,
    notes: [],
  };
}

/** An entry whose stored tree gives each test the duration named, and the file `load` ms before its tests. */
function entry(r: SpecRecord, ms: Record<string, number>, load = 100): Entry {
  const ids = r.order;
  return {
    record: r,
    tree: {
      id: 'f',
      type: 'suite',
      name: 'a.spec.ts',
      mode: 'run',
      prepareDuration: load / 2,
      collectDuration: load / 2,
      setupDuration: 0,
      tasks: ids.map((id, i) => ({
        id: `f_${i}`,
        type: 'test',
        name: id,
        mode: 'run',
        result: { state: 'pass', duration: ms[id] ?? 0 },
      })),
    },
    tasks: Object.fromEntries(ids.map((id, i) => [id, `f_${i}`])),
  };
}

const file = (
  key: string,
  r: SpecRecord,
  ms: Record<string, number>,
  load?: number,
): Reported => ({ key, entry: entry(r, ms, load) });

describe('which stored results a shadow pass may check', () => {
  it('those held and not skipped that did not run in this run, least recently verified first, file order on ties', () => {
    const r = rec(
      {
        a: {},
        b: {},
        c: {},
        ran: {},
        skipped: { skipped: true },
        none: { result: undefined },
      },
      { a: 3, b: 1, c: 3, ran: 5, skipped: 0, none: 0 },
    );
    expect(candidates(r, 5)).toEqual(['b', 'a', 'c']);
    expect(candidates({ ...r, uncacheable: true }, 5)).toEqual([]);
  });

  it('a result with no verified run counts as the oldest', () => {
    expect(candidates(rec({ a: {}, b: {} }, { a: 2 }), 5)).toEqual(['b', 'a']);
  });
});

describe('the budget', () => {
  it('the saved time is the stored durations of the results reported without running', () => {
    const r = rec({ a: {}, b: {}, ran: {} }, { a: 1, b: 1, ran: 4 });
    expect(saved([file('a.spec.ts', r, { a: 30, b: 70, ran: 500 })], 4)).toBe(
      100,
    );
  });

  it('a file that did not run at all also saves its stored load; a file that ran in part saves only the durations of the tests reported from the store', () => {
    const whole = rec({ a: {}, b: {} }, { a: 1, b: 1 });
    const part = rec({ c: {}, ran: {} }, { c: 1, ran: 4 });
    const kept: Reported = {
      ...file('a.spec.ts', whole, { a: 3, b: 4 }, 200),
      notRun: true,
    };
    const ranPart: Reported = {
      ...file('b.spec.ts', part, { c: 5, ran: 500 }, 300),
      notRun: false,
    };
    expect(saved([kept], 4)).toBe(207);
    expect(saved([ranPart], 4)).toBe(5);
    expect(saved([kept, ranPart], 4)).toBe(212);
  });

  it("'off' spends nothing, 'all' has no limit, a share is that part of the saved time", () => {
    expect(budgetOf('off', 1000)).toBe(0);
    expect(budgetOf('all', 0)).toBe(Infinity);
    expect(budgetOf({ share: 0.1 }, 1000)).toBeCloseTo(100);
  });

  it("a file's load is its stored preparation, environment, setup and collection", () => {
    expect(loadOf(entry(rec({ a: {} }, {}), {}, 120))).toBe(120);
  });
});

describe('what a pass runs', () => {
  const r = rec(
    { w: {}, rd: {}, s1: {}, s2: {} },
    { w: 2, rd: 1, s1: 2, s2: 2 },
    [['w', 'rd']],
  );
  const f = file('a.spec.ts', r, { w: 1, rd: 1, s1: 500, s2: 500 }, 100);

  it('the whole file when its stored tests fit', () => {
    expect(choose(f, 9, 1102)).toEqual({
      whole: true,
      tests: ['w', 'rd', 's1', 's2'],
      estimate: 1102,
    });
  });

  it('else the least recently verified first, each with its group, while it fits', () => {
    expect(choose(f, 9, 1101)).toEqual({
      whole: false,
      tests: ['w', 'rd', 's1'],
      estimate: 602,
    });
    expect(choose(f, 9, 601)).toEqual({
      whole: false,
      tests: ['w', 'rd'],
      estimate: 102,
    });
  });

  it('nothing when not even the oldest fits', () => {
    expect(choose(f, 9, 101)).toBeUndefined();
  });

  it('a file in whole-file mode runs whole or not at all', () => {
    const pinned = file(
      'a.spec.ts',
      { ...r, wholeFile: true },
      {
        w: 1,
        rd: 1,
        s1: 500,
        s2: 500,
      },
    );
    expect(choose(pinned, 9, 1101)).toBeUndefined();
    expect(choose(pinned, 9, 1102)?.whole).toBe(true);
  });

  it('a candidate that does not fit is passed over, and the next ones are tried', () => {
    const slow = rec({ slow: {}, f1: {}, f2: {} }, { slow: 1, f1: 1, f2: 1 });
    const g = file('a.spec.ts', slow, { slow: 400, f1: 1, f2: 1 }, 100);
    expect(choose(g, 9, 250)).toEqual({
      whole: false,
      tests: ['f1', 'f2'],
      estimate: 102,
    });
    expect(choose(g, 9, 101)).toEqual({
      whole: false,
      tests: ['f1'],
      estimate: 101,
    });
  });

  it('the files whose oldest candidate is oldest go first; a file with none is left out', () => {
    const old = file('z.spec.ts', rec({ a: {} }, { a: 1 }), {});
    const young = file('a.spec.ts', rec({ a: {} }, { a: 3 }), {});
    const none = file('n.spec.ts', rec({ a: {} }, { a: 9 }), {});
    expect(inOrder([young, none, old], 9).map((x) => x.key)).toEqual([
      'z.spec.ts',
      'a.spec.ts',
    ]);
  });
});

describe('what the results do to the record', () => {
  const r = rec(
    { a: {}, b: { result: FAIL, last: FAIL }, c: {} },
    {
      a: 1,
      b: 1,
      c: 1,
    },
  );

  it('a result seen again: verified moves to this run, nothing else changes', () => {
    const out = checked(
      r,
      ['a', 'b'],
      new Map([
        ['a', PASS],
        ['b', FAIL],
      ]),
      false,
      7,
    );
    expect(out.checked).toEqual(['a', 'b']);
    expect(out.mismatches).toEqual([]);
    expect(out.rec).toEqual({ ...r, verified: { a: 7, b: 7, c: 1 } });
    expect(r.verified).toEqual({ a: 1, b: 1, c: 1 });
  });

  it('another result: the test is flaky once, its result is dropped, the file pinned and whole', () => {
    const was = { ...structuredClone(r), flaky: ['b'] };
    const out = checked(
      was,
      ['a', 'c'],
      new Map([
        ['a', FAIL],
        ['c', PASS],
      ]),
      false,
      7,
    );
    expect(out.mismatches).toEqual(['a']);
    expect(out.rec.flaky).toEqual(['b', 'a']);
    expect(out.rec.tests['a']?.result).toBeUndefined();
    expect(out.rec.tests['a']?.last).toEqual(PASS);
    expect(out.rec.pinned).toBe(true);
    expect(out.rec.wholeFile).toBe(true);
    expect(out.rec.verified).toEqual({ a: 1, b: 1, c: 7 });
  });

  it('a test that did not come back is a mismatch', () => {
    expect(checked(r, ['a'], new Map(), false, 7).mismatches).toEqual(['a']);
  });

  it('an error outside every test: every test compared is a mismatch and none is verified', () => {
    const out = checked(
      r,
      ['a', 'c'],
      new Map([
        ['a', PASS],
        ['c', PASS],
      ]),
      true,
      7,
    );
    expect(out.mismatches).toEqual(['a', 'c']);
    expect(out.rec.verified).toEqual(r.verified);
  });

  it('a test of the pass with no stored result is not compared', () => {
    const s = rec({ a: {}, n: { result: undefined } }, { a: 1 });
    const out = checked(
      s,
      ['a', 'n'],
      new Map([
        ['a', PASS],
        ['n', FAIL],
      ]),
      false,
      4,
    );
    expect(out.checked).toEqual(['a']);
    expect(out.mismatches).toEqual([]);
  });
});

describe('a mismatch in a pass of a part of a file: the whole file runs once more', () => {
  const r = rec(
    { w: {}, rd: {}, c: { result: FAIL, last: FAIL } },
    {
      w: 1,
      rd: 1,
      c: 1,
    },
  );
  const part = checked(r, ['rd'], new Map([['rd', FAIL]]), false, 7);
  const all = (rd: Result, c: Result = FAIL) =>
    new Map([
      ['w', PASS],
      ['rd', rd],
      ['c', c],
    ]);

  it('the part alone: the test is flaky and the file pinned', () => {
    expect(part.mismatches).toEqual(['rd']);
    expect(part.rec.flaky).toEqual(['rd']);
  });

  it('the whole file gives every stored result: the test depends on others, the file is pinned whole, nothing is flaky, every result is verified', () => {
    const out = rechecked(r, part, all(PASS), false, 7);
    expect(out.depends).toEqual(['rd']);
    expect(out.mismatches).toEqual([]);
    expect(out.checked).toEqual(['w', 'rd', 'c']);
    expect(out.rec).toEqual({
      ...r,
      pinned: true,
      wholeFile: true,
      verified: { w: 7, rd: 7, c: 7 },
    });
  });

  it('the whole file gives another result: the report was wrong, as in a whole-file pass', () => {
    const out = rechecked(r, part, all(FAIL), false, 7);
    expect(out.depends).toEqual([]);
    expect(out.mismatches).toEqual(['rd']);
    expect(out.rec.flaky).toEqual(['rd']);
    expect(out.rec.tests['rd']?.result).toBeUndefined();
    expect([out.rec.pinned, out.rec.wholeFile]).toEqual([true, true]);
    expect(out.rec.verified).toEqual({ w: 7, rd: 1, c: 7 });
  });

  it('another result of a test the part did not run counts too', () => {
    const out = rechecked(r, part, all(PASS, PASS), false, 7);
    expect(out.depends).toEqual([]);
    expect(out.mismatches).toEqual(['c']);
    expect(out.rec.flaky).toEqual(['c']);
  });

  it('an error outside every test in the whole run: the report was wrong', () => {
    const out = rechecked(r, part, all(PASS), true, 7);
    expect(out.depends).toEqual([]);
    expect(out.mismatches).toEqual(['w', 'rd', 'c']);
  });
});

describe('over runs', () => {
  it('with room for one test a pass, every stored result is seen again within as many runs as the file has tests', () => {
    let r = rec({ a: {}, b: {}, c: {} }, { a: 1, b: 1, c: 1 });
    const seen: string[][] = [];
    for (let now = 2; now <= 4; now++) {
      const f = file('a.spec.ts', r, { a: 10, b: 10, c: 10 }, 0);
      const pick = choose(f, now, 15)!;
      seen.push(pick.tests);
      r = checked(
        r,
        pick.tests,
        new Map(pick.tests.map((id) => [id, PASS])),
        false,
        now,
      ).rec;
    }
    expect(seen).toEqual([['a'], ['b'], ['c']]);
    expect(staleness([r], 4)).toBe(2);
  });

  it('a slow oldest result that never fits does not starve the others: each fast one gets its turn', () => {
    let r = rec({ slow: {}, f1: {}, f2: {} }, { slow: 1, f1: 1, f2: 1 });
    const seen: string[][] = [];
    for (let now = 2; now <= 5; now++) {
      const pick = choose(
        file('a.spec.ts', r, { slow: 400, f1: 10, f2: 10 }, 0),
        now,
        15,
      )!;
      seen.push(pick.tests);
      r = checked(
        r,
        pick.tests,
        new Map(pick.tests.map((id) => [id, PASS])),
        false,
        now,
      ).rec;
    }
    expect(seen).toEqual([['f1'], ['f2'], ['f1'], ['f2']]);
    expect(r.verified).toEqual({ slow: 1, f1: 4, f2: 5 });
  });

  it('the statement: how many runs ago the least recently verified held result was seen', () => {
    const r = rec(
      { a: {}, b: {}, gone: { result: undefined } },
      { a: 2, b: 6, gone: 0 },
    );
    expect(staleness([r], 6)).toBe(4);
    expect(
      staleness([rec({ n: { result: undefined } }, {})], 6),
    ).toBeUndefined();
  });
});
