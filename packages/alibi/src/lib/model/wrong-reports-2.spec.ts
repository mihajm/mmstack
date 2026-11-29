/**
 * More programs on which the cached run once disagreed with a full run. Each
 * wrong report is kept as an agreement, with its rule switched off where a rule
 * answers it. What stays outside the claim is pinned as what it is.
 */
import { describe, expect, it } from 'vitest';
import {
  call,
  clone,
  decl,
  ex,
  expectToBe,
  fn,
  func,
  get,
  imp,
  item,
  local,
  mod,
  num,
  obj,
  program,
  ref,
  ret,
  set,
  stmt,
  str,
  test,
  type Expr,
  type Item,
  type Program,
  type Stmt,
} from './lang';
import { builds } from './truth';
import { compare, runCached, runFull, type Store } from './cache';
import { allowedParts, standsAlone, step } from './check';
import { RULES, type Rules } from './units';

const items = (p: Program, path: string) => p.modules[path]!.items;
const idx = (of: Expr, key: Expr): Expr => ({ t: 'idx', of, key });
const add = (a: Expr, b: Expr): Expr => ({ t: 'add', a, b });
const dyn = (spec: Expr): Expr => ({ t: 'dyn', spec });
const regSet = (key: string, value: Expr) =>
  call(get(ref('reg'), 'set'), str(key), value);
const regGet = (key: string) => call(get(ref('reg'), 'get'), str(key));
const noop: Stmt = ex(num(0));
const later = (work: Expr[]) =>
  call(
    ref('later'),
    fn(
      [],
      work.map((e) => ex(e)),
    ),
  );
const inner = (name: string, body: Stmt[]): Stmt =>
  ex(call(ref('test'), str(name), fn([], body)));
const hook = (name: string, body: Stmt[]): Stmt =>
  ex(call(ref(name), fn([], body)));
const suiteOf = (label: Expr, body: Stmt[]): Item =>
  stmt(call(ref('describe'), label, fn([], body)));

type Call = { e: { args: [Expr, { body: Stmt[] }] } };
/** The body of the callback of a registration statement. */
const bodyOf = (s: Item | Stmt) => (s as unknown as Call).e.args[1].body;

/** Records `before`, then runs each edited tree through the cache with the store carried along. */
function history(
  before: Program,
  edits: ((p: Program) => void)[],
  rules: Rules = RULES,
) {
  const first = runCached(before, new Map(), rules);
  let store: Store = first.store;
  let report = first.report;
  const trees = [before];
  const every: string[][] = [];
  for (const change of edits) {
    const after = clone(trees[trees.length - 1]!);
    change(after);
    const out = runCached(after, store, rules);
    store = out.store;
    report = out.report;
    every.push(compare(report, runFull(after, rules)));
    trees.push(after);
  }
  return {
    diffs: every[every.length - 1]!,
    every,
    builds: trees.every(builds),
    alone: trees.every((t) => t.specs.every((s) => standsAlone(t, s, rules))),
    last: trees[trees.length - 1]!,
    ran: [...report.values()].flatMap((r) => r.ran),
    store,
  };
}

describe('wrong reports, now agreements', () => {
  const lateLoad = (spec: Item[]) =>
    program([
      mod('shared', [
        decl('n', num(0), { exported: true, kind: 'let' }),
        func('bump', [], [ex(set(ref('n'), add(ref('n'), num(1))))], true),
      ]),
      mod('m', [imp('shared', 'bump'), stmt(call(ref('bump')))]),
      mod('a.spec', [imp('shared', 'n'), ...spec]),
    ]);

  it('work a test left behind loads a module, and the load writes what a later test reads', () => {
    const before = lateLoad([
      test('A', [ex(later([dyn(str('m'))]))]),
      test('B', [expectToBe(ref('n'), num(1))]),
    ]);
    const r = history(before, [
      (p) => void bodyOf(items(p, 'a.spec')[2]!).push(noop),
    ]);
    expect(r.builds).toBe(true);
    expect(r.store.get('a.spec')).toMatchObject({
      stray: true,
      wholeFile: true,
    });
    expect(r.ran).toEqual(['"A"', '"B"']);
    expect(r.diffs).toEqual([]);
  });

  it('the same, with the work scheduled by the spec file itself', () => {
    const before = lateLoad([
      stmt(later([dyn(str('m'))])),
      test('A', []),
      test('B', [expectToBe(ref('n'), num(1))]),
    ]);
    const r = history(before, [
      (p) => void bodyOf(items(p, 'a.spec')[3]!).push(noop),
    ]);
    expect(r.ran).toEqual(['"A"', '"B"']);
    expect(r.diffs).toEqual([]);
  });

  it('scheduled work that runs after a hook and before the first test still counts as work outside every window', () => {
    const suites: Rules = { ...RULES, partial: 'suites' };
    const before = lateLoad([
      stmt(later([dyn(str('m'))])),
      suiteOf(str('S'), [hook('beforeAll', []), inner('a', [])]),
      test('B', [expectToBe(ref('n'), num(1))]),
    ]);
    const r = history(
      before,
      [(p) => void bodyOf(items(p, 'a.spec')[3]!).push(noop)],
      suites,
    );
    expect(r.store.get('a.spec')).toMatchObject({ stray: true });
    expect(r.diffs).toEqual([]);
  });

  const computedLabel = () =>
    program([
      mod('a.spec', [
        decl('Foo', obj({ name: str('Foo') })),
        suiteOf(get(ref('Foo'), 'name'), [
          local('c', num(0), 'let'),
          inner('A', [ex(set(ref('c'), num(1)))]),
          inner('B', [expectToBe(ref('c'), num(1))]),
        ]),
      ]),
    ]);
  const editB = (p: Program) =>
    void bodyOf(bodyOf(items(p, 'a.spec')[1]!)[2]!).push(noop);

  it('a describe whose label is computed (describe(Foo.name, ...)): what its body declares is not watched, so the file runs as a whole', () => {
    const r = history(computedLabel(), [editB]);
    expect(r.builds && r.alone).toBe(true);
    expect(allowedParts(r.last, 'a.spec')).toEqual([
      ['"Foo" > "A"~0', '"Foo" > "B"~0'],
    ]);
    expect(r.store.get('a.spec')).toMatchObject({
      opaque: true,
      wholeFile: true,
    });
    expect(r.ran).toEqual(['"Foo" > "A"~0', '"Foo" > "B"~0']);
    expect(r.diffs).toEqual([]);
  });

  it('needs opaqueSuites: a describe whose label is computed', () => {
    const off: Rules = { ...RULES, opaqueSuites: false };
    expect(history(computedLabel(), [editB], off).diffs).toEqual([
      'a.spec > "Foo" > "B"~0: reported fail(assert: expected 0 to be 1), truth pass (ran)',
    ]);
  });

  it('such a file still runs nothing when nothing changed', () => {
    expect(history(computedLabel(), [() => undefined]).ran).toEqual([]);
  });

  const helperSuite = () =>
    program([
      mod('a.spec', [
        func(
          'make',
          [],
          [
            ex(
              call(
                ref('describe'),
                str('S'),
                fn(
                  [],
                  [
                    local('c', num(0), 'let'),
                    inner('A', [ex(set(ref('c'), num(1)))]),
                    inner('B', [expectToBe(ref('c'), num(1))]),
                  ],
                ),
              ),
            ),
          ],
        ),
        stmt(call(ref('make'))),
      ]),
    ]);
  const editHelperB = (p: Program) => {
    const make = items(p, 'a.spec')[0] as Item & { t: 'func' };
    bodyOf(bodyOf(make.fn.body[0]!)[2]!).push(noop);
  };

  it('a suite registered by a helper function: the same', () => {
    const r = history(helperSuite(), [editHelperB]);
    expect(r.builds && r.alone).toBe(true);
    expect(r.ran).toEqual(['"S" > "A"~0', '"S" > "B"~0']);
    expect(r.diffs).toEqual([]);
    expect(
      history(helperSuite(), [editHelperB], { ...RULES, opaqueSuites: false })
        .diffs,
    ).not.toEqual([]);
  });

  const twins = () =>
    program([
      mod('a.spec', [
        decl('x', num(0), { kind: 'let' }),
        suiteOf(str('S'), [
          hook('beforeAll', [ex(set(ref('x'), num(1)))]),
          inner('a', []),
        ]),
        suiteOf(str('S'), [inner('T', [expectToBe(ref('x'), num(1))])]),
      ]),
    ]);
  const editT = (p: Program) =>
    void bodyOf(bodyOf(items(p, 'a.spec')[2]!)[0]!).push(noop);

  it('two suites with one name, whole suites skipped: a hook of the first feeds a test of the second', () => {
    const suites: Rules = { ...RULES, partial: 'suites' };
    const r = history(twins(), [editT], suites);
    expect(r.builds && r.alone).toBe(true);
    expect(allowedParts(r.last, 'a.spec', suites)).toBe('whole');
    expect(r.store.get('a.spec')).toMatchObject({ opaque: true });
    expect(r.diffs).toEqual([]);
  });

  it('needs opaqueSuites: two suites with one name, whole suites skipped', () => {
    const off: Rules = { ...RULES, partial: 'suites', opaqueSuites: false };
    expect(history(twins(), [editT], off).diffs).toEqual([
      'a.spec > "S" > "T": reported fail(assert: expected 0 to be 1), truth pass (ran)',
    ]);
  });

  it('two suites with one name, each with a hook: the hook of the first is not lost under the second', () => {
    const before = program([
      mod('a.spec', [
        decl('x', num(0), { kind: 'let' }),
        decl('seen', num(0), { kind: 'let' }),
        test('W', [ex(set(ref('x'), num(1)))]),
        suiteOf(str('S'), [
          hook('beforeAll', [ex(set(ref('seen'), ref('x')))]),
          inner('R', [expectToBe(ref('seen'), num(1))]),
        ]),
        suiteOf(str('S'), [hook('beforeAll', []), inner('other', [])]),
      ]),
    ]);
    const edit = (p: Program) =>
      void bodyOf(bodyOf(items(p, 'a.spec')[3]!)[1]!).push(noop);
    for (const rules of [RULES, { ...RULES, opaqueSuites: false }]) {
      const r = history(before, [edit], rules);
      expect(r.builds && r.alone).toBe(true);
      expect(r.diffs).toEqual([]);
    }
  });

  const provides = (value: Expr) =>
    program(
      [
        mod('cfg', [decl('v', num(1), { exported: true })]),
        mod('gs', [stmt(call(ref('provide'), str('k'), value))]),
        mod('a.spec', [
          test('injected', [expectToBe(call(ref('inject'), str('k')), num(1))]),
        ]),
      ],
      { globalSetup: ['gs'] },
    );
  const editCfg = (p: Program) =>
    void (items(p, 'cfg')[0] = decl('v', num(2), { exported: true }));

  it('global setup provides a value it got through import() of a written path', () => {
    const r = history(provides(get(dyn(str('cfg')), 'v')), [editCfg]);
    expect(r.builds && r.alone).toBe(true);
    expect(r.ran).toEqual(['"injected"']);
    expect(r.diffs).toEqual([]);
  });

  it('a name declared twice at the top of a module is no program: both runs say the file does not load', () => {
    const before = program([
      mod('m', [decl('x', num(1), { exported: true })]),
      mod('a.spec', [
        imp('m', 'x'),
        test('reads', [expectToBe(ref('x'), num(1))]),
      ]),
    ]);
    const r = history(before, [
      (p) => void items(p, 'm').push(decl('x', num(1), { exported: true })),
      (p) => void (items(p, 'm')[1] = decl('x', num(2), { exported: true })),
    ]);
    expect(r.every).toEqual([[], []]);
    expect(runFull(r.last).get('a.spec')!.fileError).toBe('cannot parse m');
  });

  it('the opt-out mark on a test the tool cannot tie to a registration still makes it run', () => {
    const p = program([
      mod('a.spec', [
        decl('Foo', obj({ name: str('Foo') })),
        suiteOf(get(ref('Foo'), 'name'), [
          {
            t: 'expr',
            e: call(
              ref('test'),
              str('reads the clock'),
              fn([], [expectToBe(call(ref('tick')), num(0))]),
            ),
            always: true,
          },
        ]),
      ]),
    ]);
    const second = (rules: Rules) => {
      const clock = { now: 0 };
      const first = runCached(p, new Map(), rules, { clock });
      return runCached(p, first.store, rules, { clock }).report.get('a.spec')!;
    };
    expect(second(RULES).ran).toEqual(['"Foo" > "reads the clock"~0']);
    expect(second(RULES).tests.get('"Foo" > "reads the clock"~0')).toEqual({
      s: 'fail',
      kind: 'assert',
      msg: 'expected 1 to be 0',
    });
    expect(second({ ...RULES, looseMarks: false }).ran).toEqual([]);
  });
});

describe('the reference runner against JavaScript', () => {
  const reads = (p: Program) => runFull(p).get('a.spec')!.tests.get('"reads"');

  it('a module that re-exports its own binding under a second name', () => {
    const p = program([
      mod('X', [
        decl('m', num(1), { exported: true }),
        item({ t: 'reexport', from: 'X', imported: 'm', exported: 'n' }),
      ]),
      mod('a.spec', [
        imp('X', 'n'),
        test('reads', [expectToBe(ref('n'), num(1))]),
      ]),
    ]);
    expect(reads(p)).toEqual({ s: 'pass' });
    const r = history(p, [
      (q) => void (items(q, 'X')[0] = decl('m', num(2), { exported: true })),
    ]);
    expect(r.ran).toEqual(['"reads"']);
    expect(r.diffs).toEqual([]);
  });

  it('o["a"] is o.a', () => {
    const p = program([
      mod('a.spec', [
        decl('o', obj({ a: num(1) })),
        test('reads', [expectToBe(idx(ref('o'), str('a')), num(1))]),
      ]),
    ]);
    expect(reads(p)).toEqual({ s: 'pass' });
  });

  it('an arrow function keeps the this around it, whoever calls it', () => {
    const p = program([
      mod('a.spec', [
        decl('o', obj({ k: num(7), f: fn([], [ret({ t: 'this' })]) })),
        test('reads', [expectToBe(get(call(get(ref('o'), 'f')), 'k'), num(7))]),
      ]),
    ]);
    expect(reads(p)).toEqual({
      s: 'fail',
      kind: 'error',
      msg: 'cannot read k of undefined',
    });
  });
});

describe('outside the claim, pinned', () => {
  it('the assumption is about every set of parts: two tests each bump a counter the tool cannot see, a third passes at exactly one bump', () => {
    const bump: Stmt = ex(regSet('n', add(regGet('n'), num(1))));
    const before = program([
      mod('a.spec', [
        stmt(regSet('n', num(0))),
        test('A', [bump]),
        test('B', [bump]),
        test('T', [
          expectToBe(
            idx(
              obj({ '0': str('bad'), '1': str('ok'), '2': str('bad') }),
              regGet('n'),
            ),
            str('ok'),
          ),
        ]),
      ]),
    ]);
    const after = clone(before);
    bodyOf(items(after, 'a.spec')[1]!).push(noop);
    bodyOf(items(after, 'a.spec')[3]!).push(noop);
    expect(standsAlone(before, 'a.spec')).toBe(true);
    expect(standsAlone(after, 'a.spec')).toBe(true);
    const second = runCached(after, runCached(before, new Map()).store);
    expect(second.report.get('a.spec')!.ran).toEqual(['"A"', '"T"']);
    expect(compare(second.report, runFull(after))).toEqual([
      'a.spec > "T": reported pass, truth fail(assert: expected "bad" to be "ok") (ran)',
    ]);
    expect(step(before, after).verdict).toEqual({
      kind: 'assumption',
      where: 'the selected run',
    });
  });

  it('a binding a helper function declares, shared by the tests the helper registers, is watched by nobody', () => {
    const before = program([
      mod('a.spec', [
        func(
          'make',
          [],
          [
            local('c', num(0), 'let'),
            inner('A', [ex(set(ref('c'), num(1)))]),
            inner('B', [expectToBe(ref('c'), num(1))]),
          ],
        ),
        stmt(call(ref('make'))),
      ]),
    ]);
    const after = clone(before);
    const make = items(after, 'a.spec')[0] as Item & { t: 'func' };
    bodyOf(make.fn.body[2]!).push(noop);
    expect(allowedParts(after, 'a.spec')).toEqual([['"A"~0'], ['"B"~0']]);
    expect(standsAlone(after, 'a.spec')).toBe(false);
    const second = runCached(after, runCached(before, new Map()).store);
    expect(compare(second.report, runFull(after))).toEqual([
      'a.spec > "B"~0: reported fail(assert: expected 0 to be 1), truth pass (ran)',
    ]);
    expect(step(before, after).verdict).toMatchObject({ kind: 'assumption' });
  });

  for (const [what, read, path, want, got] of [
    ['exists', 'exists', 'd/f', num(1), '0'],
    ['readDir', 'readDir', 'd', str('f'), '""'],
  ] as const) {
    it(`outside the claim: global setup provides what ${what} saw at run time, the file goes away, and the cache reports a stale pass`, () => {
      const before = program(
        [
          mod('gs', [
            stmt(call(ref('provide'), str('k'), call(ref(read), str(path)))),
          ]),
          mod('a.spec', [
            test('injected', [expectToBe(call(ref('inject'), str('k')), want)]),
          ]),
        ],
        { globalSetup: ['gs'], files: { 'd/f': 'A' } },
      );
      const r = history(before, [(p) => void delete p.files['d/f']]);
      expect(r.ran).toEqual([]);
      expect(r.diffs).toEqual([
        `a.spec > "injected": reported pass, truth fail(assert: expected ${got} to be ${what === 'exists' ? '1' : '"f"'}) (cached)`,
      ]);
    });
  }

  it('outside the claim: global setup provides a value it got through import() of a computed path, and the cache reports a stale pass', () => {
    const before = program(
      [
        mod('cfg', [decl('v', num(1), { exported: true })]),
        mod('gs', [
          stmt(
            call(
              ref('provide'),
              str('k'),
              get(dyn(add(str('c'), str('fg'))), 'v'),
            ),
          ),
        ]),
        mod('a.spec', [
          test('injected', [expectToBe(call(ref('inject'), str('k')), num(1))]),
        ]),
      ],
      { globalSetup: ['gs'] },
    );
    const r = history(before, [
      (p) => void (items(p, 'cfg')[0] = decl('v', num(2), { exported: true })),
    ]);
    expect(r.ran).toEqual([]);
    expect(r.diffs).toEqual([
      'a.spec > "injected": reported pass, truth fail(assert: expected 2 to be 1) (cached)',
    ]);
  });
});

describe('tried, held', () => {
  it('a spec file that imports another spec file, whose test writes what the importer reads', () => {
    const before = program([
      mod('s', [
        decl('x', num(0), { exported: true, kind: 'let' }),
        func('setX', ['v'], [ex(set(ref('x'), ref('v')))], true),
      ]),
      mod('a.spec', [
        imp('s', 'setX'),
        test('A', [ex(call(ref('setX'), num(1)))]),
      ]),
      mod('b.spec', [
        item({ t: 'importFx', from: 'a.spec' }),
        imp('s', 'x'),
        test('B', [expectToBe(ref('x'), num(1))]),
      ]),
    ]);
    const r = history(before, [
      (p) => void bodyOf(items(p, 'b.spec')[2]!).push(noop),
      (p) => void bodyOf(items(p, 'a.spec')[1]!).push(noop),
    ]);
    expect(r.builds && r.alone).toBe(true);
    expect(r.every).toEqual([[], []]);
  });

  const base = () =>
    program([
      mod('dep', [func('f', [], [ret(num(1))], true)]),
      mod('a.spec', [
        imp('dep', 'f'),
        decl('x', num(0), { kind: 'let' }),
        test('W', [ex(set(ref('x'), num(1)))]),
        test('R', [expectToBe(ref('x'), num(1))]),
        test('T', [expectToBe(call(ref('f')), num(1))]),
        test('O', []),
      ]),
    ]);
  const f = (v: number) => (p: Program) =>
    void (items(p, 'dep')[0] = func('f', [], [ret(num(v))], true));
  const mode = (at: number, m?: 'skip' | 'only') => (p: Program) => {
    const reg = items(p, 'a.spec')[at] as unknown as { e: { fn: Expr } };
    reg.e.fn = m ? get(ref('test'), m) : ref('test');
  };
  const touch = (at: number) => (p: Program) =>
    void bodyOf(items(p, 'a.spec')[at]!).push(noop);
  const swap = (p: Program) => {
    const its = items(p, 'a.spec');
    its.splice(2, 2, its[3]!, its[2]!);
  };
  const cases: [string, ((p: Program) => void)[]][] = [
    [
      'only elsewhere, a dependency changes while skipped, only removed',
      [mode(5, 'only'), f(2), mode(5)],
    ],
    [
      'only elsewhere, a dependency changes and changes back while skipped, only removed',
      [mode(5, 'only'), f(2), f(1), mode(5)],
    ],
    ['writer skipped, then unskipped', [mode(2, 'skip'), mode(2)]],
    [
      'reader skipped, writer edited, reader unskipped',
      [mode(3, 'skip'), touch(2), mode(3)],
    ],
    [
      'writer removed, then put back',
      [
        (p) => void items(p, 'a.spec').splice(2, 1),
        (p) =>
          void items(p, 'a.spec').splice(
            2,
            0,
            test('W', [ex(set(ref('x'), num(1)))]),
          ),
      ],
    ],
    [
      'reader marked only, writer edited, only removed',
      [mode(3, 'only'), touch(2), mode(3)],
    ],
    ['writer and reader swapped, swapped back', [swap, swap]],
    ['a dependency broken, fixed, broken again', [f(2), f(1), f(2)]],
  ];
  for (const [name, edits] of cases)
    it(name, () => {
      const r = history(base(), edits);
      expect(r.builds && r.alone).toBe(true);
      expect(r.every).toEqual(edits.map(() => []));
    });
});
