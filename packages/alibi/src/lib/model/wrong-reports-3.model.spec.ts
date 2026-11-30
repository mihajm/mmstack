/**
 * Each case here was a wrong report of the cache, or a place where the
 * reference runner and the rules were wrong about JavaScript in the same way.
 * Each is kept as an agreement, with its rule switched off where a rule
 * answers it.
 */
import { describe, expect, it } from 'vitest';
import {
  add,
  call,
  clone,
  cls,
  decl,
  ex,
  expectToBe,
  fn,
  func,
  get,
  imp,
  item,
  make,
  mod,
  num,
  obj,
  PKG,
  program,
  ref,
  ret,
  self,
  set,
  stmt,
  str,
  test,
  type Expr,
  type Program,
} from './lang';
import { compare, runCached, runFull } from './cache';
import { step } from './check';
import { toSource } from './real';
import { RULES, type Rules } from './units';

const items = (p: Program, path: string) => p.modules[path]!.items;
/** With vitest's default a suite with nothing in it fails its file; these cases need the setting that allows it. */
const EMPTY_SUITES_ALLOWED = { config: 'default passWithNoTests' };
const regSet = (key: string, value: Expr) =>
  call(get(ref('reg'), 'set'), str(key), value);
const regGet = (key: string) => call(get(ref('reg'), 'get'), str(key));
const boom = (msg: string) => call(ref('boom'), str(msg));

function run(
  before: Program,
  change: (p: Program) => void,
  rules: Rules = RULES,
) {
  const after = clone(before);
  change(after);
  const first = runCached(before, new Map(), rules);
  const second = runCached(after, first.store, rules);
  const truth = runFull(after, rules);
  return {
    after,
    truth: truth.get('a.spec')!,
    diffs: compare(second.report, truth),
    ran: second.report.get('a.spec')!.ran,
    store: second.store.get('a.spec')!,
  };
}

describe('what a value can do without being called', () => {
  const arity = () =>
    program([
      mod('a.spec', [
        func('f', ['a'], []),
        test('arity', [expectToBe(call(ref('arity'), ref('f')), num(1))]),
      ]),
    ]);
  const giveDefault = (p: Program) =>
    void (items(p, 'a.spec')[0] = func('f', [{ name: 'a', def: num(0) }], []));

  it('a parameter gains a default: the length of the function changes, though it never runs', () => {
    const r = run(arity(), giveDefault);
    expect(r.truth.tests.get('"arity"')).toEqual({
      s: 'fail',
      kind: 'assert',
      msg: 'expected 0 to be 1',
    });
    expect(r.ran).toEqual(['"arity"']);
    expect(r.diffs).toEqual([]);
  });

  it('needs shells: a parameter gains a default', () => {
    expect(
      run(arity(), giveDefault, { ...RULES, shells: false }).diffs,
    ).not.toEqual([]);
  });

  const label = () =>
    program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        decl('label', obj({})),
        stmt(call(ref('test'), ref('label'), fn([], []))),
        test('read', [expectToBe(ref('n'), num(0))]),
      ]),
    ]);
  const giveToString = (p: Program) =>
    void (items(p, 'a.spec')[1] = decl(
      'label',
      obj({
        toString: fn([], [ex(set(ref('n'), num(1))), ret(str('x'))]),
      }),
    ));

  it('the runner turns a test name into a string: a name that is an object runs its toString at collection', () => {
    const r = run(label(), giveToString);
    expect(r.truth.tests.get('"read"')).toEqual({
      s: 'fail',
      kind: 'assert',
      msg: 'expected 1 to be 0',
    });
    expect(r.diffs).toEqual([]);
  });

  it('needs plainData or the file window guard: a name that is an object with a toString', () => {
    const off = (rules: Partial<Rules>) =>
      run(label(), giveToString, { ...RULES, ...rules }).diffs;
    expect(off({ plainData: false })).toEqual([]);
    expect(off({ fileWindowGuard: false })).toEqual([]);
    expect(off({ plainData: false, fileWindowGuard: false })).toEqual([
      'a.spec > "read": reported pass, truth fail(assert: expected 1 to be 0) (cached)',
    ]);
  });

  const sum = () =>
    program([
      mod('a.spec', [
        decl('a', num(1)),
        decl('s', add(ref('a'), num(1))),
        test('t', []),
      ]),
    ]);
  const giveValueOf = (p: Program) =>
    void (items(p, 'a.spec')[0] = decl(
      'a',
      obj({ valueOf: fn([], [ex(boom('valueOf')), ret(num(1))]) }),
    ));

  it('a sum turns an object into a primitive: a sum nobody reads can throw while the module loads', () => {
    const r = run(sum(), giveValueOf);
    expect(r.truth.fileError).toBe('"valueOf"');
    expect(r.diffs).toEqual([]);
  });

  it('needs strictTotality: a sum over an object with a valueOf', () => {
    expect(
      run(sum(), giveValueOf, { ...RULES, strictTotality: false }).diffs,
    ).not.toEqual([]);
  });

  const unusedSubclass = () =>
    program([
      mod('a.spec', [
        cls('Base', {}, false),
        cls('Unused', { base: 'Base' }, false),
        test('t', []),
      ]),
    ]);
  const baseBecomesNumber = (p: Program) =>
    void (items(p, 'a.spec')[0] = decl('Base', num(0)));

  it('a class nobody uses extends a name that stops being a class: the module does not load', () => {
    const r = run(unusedSubclass(), baseBecomesNumber);
    expect(r.truth.fileError).toBe('Base is not a class');
    expect(r.diffs).toEqual([]);
  });

  it('needs strictTotality: a class that extends what is no class', () => {
    expect(
      run(unusedSubclass(), baseBecomesNumber, {
        ...RULES,
        strictTotality: false,
      }).diffs,
    ).not.toEqual([]);
  });
});

describe('what a record is keyed by', () => {
  it('a file that is absent and a file whose content is the word the record uses for absent', () => {
    const before = program([
      mod('a.spec', [
        test('missing', [
          ex(
            call(
              get(
                call(
                  ref('expect'),
                  fn([], [ex(call(ref('readFile'), str('x')))]),
                ),
                'toThrow',
              ),
            ),
          ),
        ]),
      ]),
    ]);
    const r = run(before, (p) => void (p.files['x'] = 'absent'));
    expect(r.truth.tests.get('"missing"')).toEqual({
      s: 'fail',
      kind: 'assert',
      msg: 'expected the function to throw',
    });
    expect(r.ran).toEqual(['"missing"']);
    expect(r.diffs).toEqual([]);
  });

  const injected = (gs: Program['modules'][string], files = {}) =>
    program(
      [
        gs,
        mod('a.spec', [
          test('t', [expectToBe(call(ref('inject'), str('k')), num(1))]),
        ]),
      ],
      { globalSetup: ['gs'], files },
    );

  it('global setup: the default of a constructor parameter is part of its source', () => {
    const C = (v: number) =>
      cls(
        'C',
        {
          ctor: fn(
            [{ name: 'v', def: num(v) }],
            [ex(set(get(self, 'x'), ref('v')))],
          ),
        },
        false,
      );
    const before = injected(
      mod('gs', [
        C(1),
        stmt(call(ref('provide'), str('k'), get(make(ref('C')), 'x'))),
      ]),
    );
    const r = run(before, (p) => void (items(p, 'gs')[0] = C(2)));
    expect(r.ran).toEqual(['"t"']);
    expect(r.diffs).toEqual([]);
  });

  it('global setup: a file read at transform time whose name has a quote in it', () => {
    const before = program(
      [
        mod('gs', [
          decl('v', { t: 'macro', file: 'x"y' }),
          stmt(call(ref('provide'), str('k'), ref('v'))),
        ]),
        mod('a.spec', [
          test('t', [expectToBe(call(ref('inject'), str('k')), str('1'))]),
        ]),
      ],
      { globalSetup: ['gs'], files: { 'x"y': '1' } },
    );
    const r = run(before, (p) => void (p.files['x"y'] = '2'));
    expect(r.ran).toEqual(['"t"']);
    expect(r.diffs).toEqual([]);
  });

  it('the opt-out mark on a test that a helper registers, when the helper is loaded with import()', () => {
    const p = program([
      mod('h', [
        func(
          'register',
          [],
          [
            {
              t: 'expr',
              e: call(
                ref('test'),
                str('reads the clock'),
                fn([], [expectToBe(call(ref('tick')), num(0))]),
              ),
              always: true,
            },
          ],
          true,
        ),
      ]),
      mod('a.spec', [
        stmt(call(get({ t: 'dyn', spec: str('h') }, 'register'))),
      ]),
    ]);
    const second = (rules: Rules) => {
      const clock = { now: 0 };
      const first = runCached(p, new Map(), rules, { clock });
      return runCached(p, first.store, rules, { clock }).report.get('a.spec')!
        .ran;
    };
    expect(second(RULES)).toEqual(['"reads the clock"~0']);
    expect(second({ ...RULES, looseMarks: false })).toEqual([]);
  });
});

describe('the proof and the flip rule', () => {
  it("in whole-file mode the file is one part: a stale report after two tests swap is the tool's fault, not the program's", () => {
    const before = program([
      mod('a.spec', [
        test('A', [ex(regSet('n', num(1)))]),
        test('B', [expectToBe(regGet('n'), num(1))]),
      ]),
    ]);
    const after = clone(before);
    items(after, 'a.spec').reverse();
    const off: Rules = { ...RULES, wholeFile: true, groupOrder: false };
    expect(step(before, after, off).verdict.kind).toBe('unsound');
    expect(
      step(before, after, { ...RULES, wholeFile: true }).verdict.kind,
    ).toBe('sound');
  });

  const dependent = () =>
    program([
      mod('a.spec', [
        test('setup', [ex(regSet('ready', num(1)))]),
        test('throws', [
          ex({ t: 'cond', c: regGet('ready'), a: boom('error'), b: num(0) }),
        ]),
        test('other', []),
      ]),
    ]);

  it('a flip is judged per test: another test of the file changing does not hide it', () => {
    const r = run(dependent(), (p) => {
      const other = items(p, 'a.spec')[2] as unknown as {
        e: { args: [Expr, { body: unknown[] }] };
      };
      other.e.args[1].body.push(ex(num(0)));
    });
    expect(r.store).toMatchObject({ flaky: ['"throws"'], pinned: true });
    expect(r.ran).toEqual(['"setup"', '"throws"', '"other"']);
    expect(r.diffs).toEqual([]);
  });

  it('a test whose result changes because a new test writes what it reads is not called flaky', () => {
    const before = program([
      mod('a.spec', [
        decl('x', num(1), { kind: 'let' }),
        test('R', [ex({ t: 'cond', c: ref('x'), a: boom('set'), b: num(0) })]),
      ]),
    ]);
    const r = run(
      before,
      (p) =>
        void items(p, 'a.spec').splice(
          1,
          0,
          test('W', [ex(set(ref('x'), num(0)))]),
        ),
    );
    expect(r.store).toMatchObject({ flaky: [], pinned: false });
    expect(r.diffs).toEqual([]);
  });
});

describe('a value is not what its initializer says', () => {
  const later = () =>
    program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        decl('o', obj({})),
        stmt(
          set(
            get(ref('o'), 'toString'),
            fn([], [ex(set(ref('n'), num(1))), ret(str('x'))]),
          ),
        ),
        test('read', [expectToBe(ref('n'), num(0))]),
      ]),
    ]);
  const nameWithIt = (p: Program) =>
    void items(p, 'a.spec').splice(
      3,
      0,
      stmt(call(ref('test'), ref('o'), fn([], []))),
    );
  const addToIt = (p: Program) =>
    void items(p, 'a.spec').splice(3, 0, decl('unused', add(ref('o'), num(1))));

  it('an object gets its toString from a later statement, then a new test is named with it', () => {
    const r = run(later(), nameWithIt);
    expect(r.truth.tests.get('"read"')).toEqual({
      s: 'fail',
      kind: 'assert',
      msg: 'expected 1 to be 0',
    });
    expect(r.diffs).toEqual([]);
  });

  it('needs plainData or the file window guard: a new test named with such an object', () => {
    const off = (rules: Partial<Rules>) =>
      run(later(), nameWithIt, { ...RULES, ...rules }).diffs;
    expect(off({ plainData: false })).toEqual([]);
    expect(off({ fileWindowGuard: false })).toEqual([]);
    expect(off({ plainData: false, fileWindowGuard: false })).not.toEqual([]);
  });

  it('the same object in a new sum nobody reads: nothing would run, so only the static rule can see it', () => {
    const r = run(later(), addToIt);
    expect(r.truth.tests.get('"read"')).toEqual({
      s: 'fail',
      kind: 'assert',
      msg: 'expected 1 to be 0',
    });
    expect(r.diffs).toEqual([]);
    expect(
      run(later(), addToIt, { ...RULES, strictTotality: false }).diffs,
    ).toEqual([
      'a.spec > "read": reported pass, truth fail(assert: expected 1 to be 0) (cached)',
    ]);
  });

  const sumOf = (o: Expr) =>
    program([mod('a.spec', [decl('unused', add(o, num(1))), test('t', [])])]);

  it('an object whose toString is no function cannot be turned into a primitive: the sum throws', () => {
    const before = sumOf(obj({}));
    const r = run(
      before,
      (p) =>
        void (items(p, 'a.spec')[0] = decl(
          'unused',
          add(obj({ toString: num(0) }), num(1)),
        )),
    );
    expect(runFull(before).get('a.spec')!.fileError).toBeUndefined();
    expect(r.truth.fileError).toBe('cannot convert object to primitive value');
    expect(r.diffs).toEqual([]);
  });

  const reassigned = () =>
    program([
      mod('a.spec', [
        cls('Base', {}, false),
        stmt(set(ref('Base'), num(0))),
        test('t', []),
      ]),
    ]);
  const extendIt = (p: Program) =>
    void items(p, 'a.spec').splice(
      2,
      0,
      cls('Unused', { base: 'Base' }, false),
    );

  it('a class binding given another value, then a new class extends it', () => {
    expect(runFull(reassigned()).get('a.spec')!.fileError).toBeUndefined();
    const r = run(reassigned(), extendIt);
    expect(r.truth.fileError).toBe('Base is not a class');
    expect(r.diffs).toEqual([]);
    expect(
      run(reassigned(), extendIt, { ...RULES, strictTotality: false }).diffs,
    ).not.toEqual([]);
  });

  it('a test that passes because collection now does more is not called flaky', () => {
    const before = program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        decl('o', obj({})),
        stmt(
          set(
            get(ref('o'), 'toString'),
            fn([], [ex(set(ref('n'), num(1))), ret(str('x'))]),
          ),
        ),
        test('read', [
          ex({ t: 'cond', c: ref('n'), a: num(0), b: boom('zero') }),
        ]),
      ]),
    ]);
    const r = run(before, nameWithIt);
    expect(r.store).toMatchObject({ flaky: [], pinned: false });
    expect(r.diffs).toEqual([]);
  });

  it('the rows of an each table are formatted by the runner: a row that is an object runs its toString', () => {
    const table = (row: Expr) =>
      program([
        mod('a.spec', [
          decl('n', num(0), { kind: 'let' }),
          stmt(
            call(
              call(get(ref('test'), 'each'), obj({ a: row })),
              str('row'),
              fn(['r'], []),
            ),
          ),
          test('read', [expectToBe(ref('n'), num(0))]),
        ]),
      ]);
    const r = run(
      table(num(1)),
      (p) =>
        void (items(p, 'a.spec')[1] = items(
          table(
            obj({
              toString: fn([], [ex(set(ref('n'), num(1))), ret(str('x'))]),
            }),
          ),
          'a.spec',
        )[1]!),
    );
    expect(r.truth.tests.get('"read"')).toEqual({
      s: 'fail',
      kind: 'assert',
      msg: 'expected 1 to be 0',
    });
    expect(r.diffs).toEqual([]);
  });
});

describe('what a test can read of the runner', () => {
  const lists = () =>
    program([
      mod('a.spec', [
        test('read', [expectToBe(call(ref('tasks')), str('"read"'))]),
      ]),
    ]);
  const addOne = (p: Program) => void items(p, 'a.spec').push(test('new', []));
  const stale =
    'a.spec > "read": reported pass, truth fail(assert: expected "\\"read\\" | \\"new\\"" to be "\\"read\\"") (cached)';

  it('a test reads which tests its file has; another test is added', () => {
    const r = run(lists(), addOne);
    expect(r.truth.tests.get('"read"')).toMatchObject({ s: 'fail' });
    expect(r.ran).toEqual(['"read"', '"new"']);
    expect(r.diffs).toEqual([]);
  });

  it('needs reflection: a test that reads which tests its file has', () => {
    expect(run(lists(), addOne, { ...RULES, reflection: false }).diffs).toEqual(
      [stale],
    );
  });

  it('a hook reads it: the order of everything is a fact of the file', () => {
    const before = program([
      mod('a.spec', [
        decl('seen', str(''), { kind: 'let' }),
        stmt(
          call(
            ref('beforeAll'),
            fn([], [ex(set(ref('seen'), call(ref('tasks'))))]),
          ),
        ),
        test('read', [expectToBe(ref('seen'), str('"read"'))]),
      ]),
    ]);
    const r = run(before, addOne);
    expect(r.ran).toEqual(['"read"', '"new"']);
    expect(r.diffs).toEqual([]);
  });

  it('a test that does not read it is left alone when a test is added', () => {
    const before = program([mod('a.spec', [test('plain', [])])]);
    expect(run(before, addOne).ran).toEqual(['"new"']);
  });

  const named = (name: string, reader: Expr) =>
    program([
      mod('a.spec', [
        decl('name', str(name)),
        stmt(call(ref('test'), ref('name'), fn([], []))),
        test('read', [expectToBe(reader, str('"a" | "read"'))]),
      ]),
    ]);
  const rename = (p: Program) =>
    void (items(p, 'a.spec')[0] = decl('name', str('b')));

  it('a test reads the names of the other tests; a name held in a constant changes', () => {
    const r = run(named('a', call(ref('tasks'))), rename);
    expect(r.truth.tests.get('"read"')).toMatchObject({ s: 'fail' });
    expect(r.ran).toEqual(['"b"', '"read"']);
    expect(r.diffs).toEqual([]);
  });

  it('a test that does not read them is left alone by the rename', () => {
    const r = run(named('a', str('"a" | "read"')), rename);
    expect(r.ran).toEqual(['"b"']);
    expect(r.diffs).toEqual([]);
  });

  it('a module reads the list while it loads inside a test: that belongs to the file, not to the test that happened to load it', () => {
    const dyn: Expr = { t: 'dyn', spec: str('dep') };
    const before = program([
      mod('dep', [decl('n', call(ref('tasks')), { exported: true })]),
      mod('a.spec', [
        test('load', [ex(dyn)]),
        test('read', [expectToBe(get(dyn, 'n'), str('"load" | "read"'))]),
      ]),
    ]);
    const r = run(
      before,
      (p) => void items(p, 'a.spec').push(test('extra', [])),
    );
    expect(r.truth.tests.get('"read"')).toMatchObject({ s: 'fail' });
    expect(r.diffs).toEqual([]);
  });
});

describe('what a function is, without running it', () => {
  const kind = (async: boolean) =>
    program([
      mod('a.spec', [
        item({
          t: 'func',
          name: 'f',
          fn: { ...fn([], [], 'f'), async },
          exported: false,
        }),
        test('shape', [
          expectToBe(call(ref('shape'), ref('f')), str('function')),
        ]),
      ]),
    ]);
  const makeAsync = (p: Program) =>
    void (items(p, 'a.spec')[0] = items(kind(true), 'a.spec')[0]!);

  it('a function becomes async: what it is changes, though it never runs', () => {
    const r = run(kind(false), makeAsync);
    expect(r.truth.tests.get('"shape"')).toEqual({
      s: 'fail',
      kind: 'assert',
      msg: 'expected "async function" to be "function"',
    });
    expect(r.ran).toEqual(['"shape"']);
    expect(r.diffs).toEqual([]);
  });

  it('needs shells: a function becomes async', () => {
    expect(
      run(kind(false), makeAsync, { ...RULES, shells: false }).diffs,
    ).not.toEqual([]);
  });
});

describe('names: of suites, of functions, of keys', () => {
  const emptySuite = (name: string) =>
    program(
      [
        mod('a.spec', [
          stmt(call(ref('describe'), str(name), fn([], []))),
          test('read', [
            expectToBe(call(ref('tasks')), str('"a" { | } | "read"')),
          ]),
        ]),
      ],
      EMPTY_SUITES_ALLOWED,
    );
  const renameSuite = (p: Program) =>
    void (items(p, 'a.spec')[0] = items(emptySuite('b'), 'a.spec')[0]!);

  it('a test reads the list of suites and tests; a suite with nothing in it gets another name', () => {
    const r = run(emptySuite('a'), renameSuite);
    expect(runFull(emptySuite('a')).get('a.spec')!.tests.get('"read"')).toEqual(
      { s: 'pass' },
    );
    expect(r.truth.tests.get('"read"')).toMatchObject({ s: 'fail' });
    expect(r.ran).toEqual(['"read"']);
    expect(r.diffs).toEqual([]);
  });

  it('a test that does not read the list is left alone by that rename', () => {
    const before = program(
      [
        mod('a.spec', [
          stmt(call(ref('describe'), str('a'), fn([], []))),
          test('plain', []),
        ]),
      ],
      EMPTY_SUITES_ALLOWED,
    );
    const r = run(before, renameSuite);
    expect(r.ran).toEqual([]);
    expect(r.diffs).toEqual([]);
  });

  it('a function expression keeps the name it was written with, and code can read it without a call', () => {
    const named = (name: string) =>
      program([
        mod('a.spec', [
          decl('f', fn([], [], name)),
          test('read', [expectToBe(get(ref('f'), 'name'), str('a'))]),
        ]),
      ]);
    const r = run(
      named('a'),
      (p) => void (items(p, 'a.spec')[0] = items(named('b'), 'a.spec')[0]!),
    );
    expect(r.truth.tests.get('"read"')).toEqual({
      s: 'fail',
      kind: 'assert',
      msg: 'expected "b" to be "a"',
    });
    expect(r.ran).toEqual(['"read"']);
    expect(r.diffs).toEqual([]);
  });

  it('one key that reads like two properties is not two properties', () => {
    const keys = (o: Expr) =>
      program([
        mod('a.spec', [
          decl('o', o),
          test('read', [
            expectToBe(call(ref('keys'), ref('o')), str('a: 1, b')),
          ]),
        ]),
      ]);
    const r = run(
      keys(obj({ 'a: 1, b': num(2) })),
      (p) =>
        void (items(p, 'a.spec')[0] = decl('o', obj({ a: num(1), b: num(2) }))),
    );
    expect(r.truth.tests.get('"read"')).toEqual({
      s: 'fail',
      kind: 'assert',
      msg: 'expected "a,b" to be "a: 1, b"',
    });
    expect(r.ran).toEqual(['"read"']);
    expect(r.diffs).toEqual([]);
  });

  it('a name that is no identifier is no program: the module does not parse', () => {
    const p = program([
      mod('a.spec', [decl('x = 1; const y', num(2)), test('t', [])]),
    ]);
    expect(runFull(p).get('a.spec')!.fileError).toBe('cannot parse a.spec');
  });
});

describe('what a program is: describe.only, new, undefined, reserved words', () => {
  it('describe.only on a suite with nothing in it switches every test of the file off', () => {
    const suite = (only: boolean) =>
      program(
        [
          mod('a.spec', [
            stmt(
              call(
                only ? get(ref('describe'), 'only') : ref('describe'),
                str('empty'),
                fn([], []),
              ),
            ),
            test('t', []),
          ]),
        ],
        EMPTY_SUITES_ALLOWED,
      );
    const r = run(
      suite(false),
      (p) => void (items(p, 'a.spec')[0] = items(suite(true), 'a.spec')[0]!),
    );
    expect(r.truth.tests.get('"t"')).toEqual({ s: 'skip' });
    expect(r.ran).toEqual([]);
    expect(r.diffs).toEqual([]);
    const back = run(
      suite(true),
      (p) => void (items(p, 'a.spec')[0] = items(suite(false), 'a.spec')[0]!),
    );
    expect(back.truth.tests.get('"t"')).toEqual({ s: 'pass' });
    expect(back.ran).toEqual(['"t"']);
    expect(back.diffs).toEqual([]);
  });

  it('new (f())() and (new f())() are two programs', () => {
    const body = (e: Expr) =>
      program([
        mod('a.spec', [
          cls('C', {}, false),
          func('f', [], [ret(ref('C'))]),
          test('t', [ex(e)]),
        ]),
      ]);
    const r = run(
      body(make(call(ref('f')))),
      (p) =>
        void (items(p, 'a.spec')[2] = items(
          body(call(make(ref('f')))),
          'a.spec',
        )[2]!),
    );
    expect(
      runFull(body(make(call(ref('f')))))
        .get('a.spec')!
        .tests.get('"t"'),
    ).toEqual({ s: 'pass' });
    expect(r.truth.tests.get('"t"')).toMatchObject({ s: 'fail' });
    expect(r.diffs).toEqual([]);
  });

  it('the value undefined and a local binding named undefined are two things', () => {
    const body = (actual: Expr) =>
      program([
        mod('a.spec', [
          test('t', [
            { t: 'local', kind: 'const', name: 'undefined', init: num(1) },
            expectToBe(actual, num(1)),
          ]),
        ]),
      ]);
    const r = run(
      body(ref('undefined')),
      (p) =>
        void (items(p, 'a.spec')[0] = items(
          body({ t: 'undef' }),
          'a.spec',
        )[0]!),
    );
    expect(r.truth.tests.get('"t"')).toEqual({
      s: 'fail',
      kind: 'assert',
      msg: 'expected undefined to be 1',
    });
    expect(r.ran).toEqual(['"t"']);
    expect(r.diffs).toEqual([]);
  });

  it('a word the language keeps for itself is no name: the module does not parse', () => {
    for (const name of ['this', 'new', 'import', '__FILE__']) {
      const p = program([mod('a.spec', [decl(name, num(1)), test('t', [])])]);
      expect(runFull(p).get('a.spec')!.fileError).toBe('cannot parse a.spec');
    }
  });
});

describe('values and calls that look alike, and suites moved', () => {
  it('the number Infinity and a local binding named Infinity are two things', () => {
    const body = (actual: Expr) =>
      program([
        mod('a.spec', [
          test('t', [
            { t: 'local', kind: 'const', name: 'Infinity', init: num(1) },
            expectToBe(actual, num(1)),
          ]),
        ]),
      ]);
    for (const value of [Infinity, NaN]) {
      const name = String(value);
      const withName = (e: Expr) => {
        const p = body(e);
        const local = (
          items(p, 'a.spec')[0] as unknown as {
            e: { args: [Expr, { body: { name: string }[] }] };
          }
        ).e.args[1].body[0]!;
        local.name = name;
        return p;
      };
      const r = run(
        withName(ref(name)),
        (p) =>
          void (items(p, 'a.spec')[0] = items(
            withName(num(value)),
            'a.spec',
          )[0]!),
      );
      expect(r.truth.tests.get('"t"')).toMatchObject({ s: 'fail' });
      expect(r.ran).toEqual(['"t"']);
      expect(r.diffs).toEqual([]);
    }
  });

  it('zero and minus zero are two numbers to the cache', () => {
    const body = (v: number) =>
      program([mod('a.spec', [decl('z', num(v)), test('t', [ex(ref('z'))])])]);
    const r = run(
      body(0),
      (p) => void (items(p, 'a.spec')[0] = decl('z', num(-0))),
    );
    expect(r.ran).toEqual(['"t"']);
  });

  it('o["m"]() calls m with o as this, like o.m()', () => {
    const access = (callee: Expr) =>
      program([
        mod('a.spec', [
          cls(
            'C',
            {
              fields: [{ key: 'x', value: num(1) }],
              methods: [{ key: 'x-y', fn: fn([], [ret(get(self, 'x'))]) }],
            },
            false,
          ),
          test('t', [
            { t: 'local', kind: 'const', name: 'o', init: make(ref('C')) },
            expectToBe(call(callee), num(1)),
          ]),
        ]),
      ]);
    const viaGet = access(get(ref('o'), 'x-y'));
    const viaIndex = access({ t: 'idx', of: ref('o'), key: str('x-y') });
    expect(runFull(viaGet).get('a.spec')!.tests.get('"t"')).toEqual({
      s: 'pass',
    });
    expect(runFull(viaIndex).get('a.spec')!.tests.get('"t"')).toEqual({
      s: 'pass',
    });
    const r = run(
      viaGet,
      (p) => void (items(p, 'a.spec')[1] = items(viaIndex, 'a.spec')[1]!),
    );
    expect(r.diffs).toEqual([]);
  });

  it('a suite moved out of the suite it was in makes the file collect', () => {
    const nested = program(
      [
        mod('a.spec', [
          stmt(
            call(
              ref('describe'),
              str('a'),
              fn([], [ex(call(ref('describe'), str('b'), fn([], [])))]),
            ),
          ),
          test('t', []),
        ]),
      ],
      EMPTY_SUITES_ALLOWED,
    );
    const flat = program(
      [
        mod('a.spec', [
          stmt(call(ref('describe'), str('a'), fn([], []))),
          stmt(call(ref('describe'), str('b'), fn([], []))),
          test('t', []),
        ]),
      ],
      EMPTY_SUITES_ALLOWED,
    );
    const first = runCached(nested, new Map());
    const second = runCached(flat, first.store);
    expect(second.report.get('a.spec')).toMatchObject({
      imported: true,
      ran: [],
    });
    expect(compare(second.report, runFull(flat))).toEqual([]);
    const still = runCached(flat, second.store);
    expect(still.report.get('a.spec')).toMatchObject({ imported: false });
  });

  it('two trees that differ only in something the old printer dropped get two texts', () => {
    const tree = (p: Program) => runCached(p, new Map()).tree;
    const text = (p: Program, id: string) => tree(p).units.get(id)!.text;
    const withFn = (change: (f: { name?: string }) => void) => {
      const p = program([mod('m', [func('f', [], [], true)])]);
      change((items(p, 'm')[0] as unknown as { fn: { name?: string } }).fn);
      return p;
    };
    expect(
      text(
        withFn((f) => void (f.name = 'a')),
        'decl:m#f',
      ),
    ).not.toBe(
      text(
        withFn((f) => void (f.name = 'b')),
        'decl:m#f',
      ),
    );
  });
});

describe('numbers, patterns and toBe', () => {
  it('a patched package whose export goes from Infinity to -Infinity', () => {
    const pkg = (x: number) =>
      program(
        [
          mod('a.spec', [
            { ...imp('pkg:p', 'x') },
            test('t', [expectToBe(ref('x'), num(Infinity))]),
          ]),
        ],
        {
          packages: {
            p: { version: '1.0.0', exports: { x }, deps: [], patched: true },
          },
        },
      );
    const r = run(pkg(Infinity), (p) => {
      p.packages['p']!.exports['x'] = -Infinity;
    });
    expect(runFull(pkg(Infinity)).get('a.spec')!.tests.get('"t"')).toEqual({
      s: 'pass',
    });
    expect(r.truth.tests.get('"t"')).toMatchObject({ s: 'fail' });
    expect(r.ran).toEqual(['"t"']);
    expect(r.diffs).toEqual([]);
  });

  const injected = (token: string, a: Expr) =>
    program([
      mod('a.spec', [
        decl('A', a),
        decl('B', obj({})),
        func('f', [{ name: 'arg', pattern: [], inject: token }], []),
        test('t', [ex(call(get(call(ref('expect'), ref('f')), 'toThrow')))]),
      ]),
    ]);

  it('a pattern applied to an injected binding throws before any marker: the binding belongs to the shell', () => {
    const before = injected('A', { t: 'undef' });
    expect(runFull(before).get('a.spec')!.tests.get('"t"')).toEqual({
      s: 'pass',
    });
    const other = run(
      before,
      (p) =>
        void (items(p, 'a.spec')[2] = items(
          injected('B', { t: 'undef' }),
          'a.spec',
        )[2]!),
    );
    expect(other.truth.tests.get('"t"')).toMatchObject({ s: 'fail' });
    expect(other.diffs).toEqual([]);
    const value = run(
      before,
      (p) => void (items(p, 'a.spec')[0] = decl('A', obj({}))),
    );
    expect(value.truth.tests.get('"t"')).toMatchObject({ s: 'fail' });
    expect(value.diffs).toEqual([]);
  });

  it('toBe compares as Object.is does: NaN is NaN, and -0 is not 0', () => {
    const p = program([
      mod('a.spec', [
        test('nan', [expectToBe(num(NaN), num(NaN))]),
        test('zero', [expectToBe(num(-0), num(0))]),
      ]),
    ]);
    const tests = runFull(p).get('a.spec')!.tests;
    expect(tests.get('"nan"')).toEqual({ s: 'pass' });
    expect(tests.get('"zero"')).toMatchObject({ s: 'fail' });
  });
});

describe('parameters, patterns and package data', () => {
  it('a package export called uid is data, not a field of the tree', () => {
    const pkg = (uid: number) =>
      program(
        [
          mod('a.spec', [
            imp('pkg:p', 'uid'),
            test('t', [expectToBe(ref('uid'), num(1))]),
          ]),
        ],
        {
          packages: {
            p: { version: '1.0.0', exports: { uid }, deps: [], patched: true },
          },
        },
      );
    const r = run(pkg(1), (p) => {
      p.packages['p']!.exports['uid'] = 2;
    });
    expect(r.truth.tests.get('"t"')).toMatchObject({ s: 'fail' });
    expect(r.ran).toEqual(['"t"']);
    expect(r.diffs).toEqual([]);
  });

  it('a test callback whose second parameter is a pattern throws before any marker: the callback is in the record all the same', () => {
    const fails = (pattern: boolean) =>
      program([
        mod('a.spec', [
          stmt(
            call(
              get(ref('test'), 'fails'),
              str('t'),
              fn(
                ['context', { name: 'p', ...(pattern ? { pattern: [] } : {}) }],
                [],
              ),
            ),
          ),
        ]),
      ]);
    expect(runFull(fails(true)).get('a.spec')!.tests.get('"t"')).toEqual({
      s: 'pass',
    });
    const r = run(
      fails(true),
      (p) => void (items(p, 'a.spec')[0] = items(fails(false), 'a.spec')[0]!),
    );
    expect(r.truth.tests.get('"t"')).toMatchObject({ s: 'fail' });
    expect(r.diffs).toEqual([]);
  });

  it('a default cannot read a parameter that comes after it', () => {
    const p = program([
      mod('a.spec', [
        decl('x', num(1)),
        func(
          'f',
          [
            { name: 'a', def: ref('x') },
            { name: 'x', def: num(0) },
          ],
          [ret(ref('a'))],
        ),
        test('t', [expectToBe(call(ref('f')), num(1))]),
      ]),
    ]);
    expect(runFull(p).get('a.spec')!.tests.get('"t"')).toEqual({
      s: 'fail',
      kind: 'error',
      msg: 'x is not initialized',
    });
  });

  it('a parameter pattern reads through a getter', () => {
    const C = (v: number) =>
      cls(
        'C',
        { methods: [{ key: 'x', fn: fn([], [ret(num(v))]), getter: true }] },
        false,
      );
    const before = program([
      mod('a.spec', [
        C(1),
        func('f', [{ name: 'o', pattern: ['x'] }], [ret(ref('x'))]),
        test('t', [expectToBe(call(ref('f'), make(ref('C'))), num(1))]),
      ]),
    ]);
    expect(runFull(before).get('a.spec')!.tests.get('"t"')).toEqual({
      s: 'pass',
    });
    const r = run(before, (p) => void (items(p, 'a.spec')[0] = C(2)));
    expect(r.truth.tests.get('"t"')).toMatchObject({ s: 'fail' });
    expect(r.ran).toEqual(['"t"']);
    expect(r.diffs).toEqual([]);
  });

  it('NaN is falsy', () => {
    const p = program([
      mod('a.spec', [
        test('t', [
          expectToBe({ t: 'cond', c: num(NaN), a: num(1), b: num(0) }, num(0)),
        ]),
      ]),
    ]);
    expect(runFull(p).get('a.spec')!.tests.get('"t"')).toEqual({ s: 'pass' });
  });
});

describe('the reference interpreter held to node (real-js.model.spec.ts): what it found', () => {
  const result = (items: Parameters<typeof mod>[1], name = '"t"') =>
    runFull(program([mod('a.spec', items)]))
      .get('a.spec')!
      .tests.get(name);

  it('undefined + 0 is NaN, not text', () => {
    expect(
      result([test('t', [expectToBe(add({ t: 'undef' }, num(0)), num(NaN))])]),
    ).toEqual({ s: 'pass' });
  });

  it('a pattern takes a number apart without throwing; only undefined throws', () => {
    expect(
      result([
        func('f', [{ name: 'p', pattern: ['a'] }], [ret(ref('a'))]),
        test('t', [expectToBe(call(ref('f'), num(4)), { t: 'undef' })]),
      ]),
    ).toEqual({ s: 'pass' });
    expect(
      result([
        func('f', [{ name: 'p', pattern: ['a'] }], [ret(ref('a'))]),
        test('t', [ex(call(get(call(ref('expect'), ref('f')), 'toThrow')))]),
      ]),
    ).toEqual({ s: 'pass' });
  });

  it('a module namespace cannot be turned into a primitive', () => {
    const p = program([
      mod('m', [decl('x', num(1), { exported: true })]),
      mod('a.spec', [
        item({ t: 'importNs', from: 'm', local: 'ns' }),
        test('t', [ex(add(ref('ns'), num(1)))]),
      ]),
    ]);
    expect(runFull(p).get('a.spec')!.tests.get('"t"')).toEqual({
      s: 'fail',
      kind: 'error',
      msg: 'cannot convert object to primitive value',
    });
  });

  it('a function is an object: a property can be put on it and read back', () => {
    expect(
      result([
        func('f', [], []),
        test('t', [
          ex(set(get(ref('f'), 'b'), num(4))),
          expectToBe(get(ref('f'), 'b'), num(4)),
        ]),
      ]),
    ).toEqual({ s: 'pass' });
  });

  it('a class inherits the static members of the class it extends', () => {
    expect(
      result([
        cls('Base', { statics: [{ key: 's', value: num(2) }] }, false),
        cls('Sub', { base: 'Base' }, false),
        test('t', [expectToBe(get(ref('Sub'), 's'), num(2))]),
      ]),
    ).toEqual({ s: 'pass' });
  });

  it('a getter that takes a parameter is no program', () => {
    const p = program([
      mod('a.spec', [
        cls(
          'C',
          { methods: [{ key: 'g', fn: fn(['q'], []), getter: true }] },
          false,
        ),
        test('t', []),
      ]),
    ]);
    expect(runFull(p).get('a.spec')!.fileError).toBe('cannot parse a.spec');
  });
});

describe('the reference runner held to vitest (real-vitest.model.spec.ts): what it found', () => {
  const walks = (first: string, second: string) =>
    program([
      mod('lib', [
        decl(first, num(1), { exported: true }),
        decl(second, num(2), { exported: true }),
      ]),
      mod('a.spec', [
        item({ t: 'importNs', from: 'lib', local: 'ns' }),
        test('t', [expectToBe(call(ref('keys'), ref('ns')), str('b,a'))]),
      ]),
    ]);
  const swap = (p: Program) => void items(p, 'lib').reverse();

  it('under vite a namespace lists exports in the order they are written: two exports change places', () => {
    expect(runFull(walks('b', 'a')).get('a.spec')!.tests.get('"t"')).toEqual({
      s: 'pass',
    });
    const r = run(walks('b', 'a'), swap);
    expect(r.truth.tests.get('"t"')).toEqual({
      s: 'fail',
      kind: 'assert',
      msg: 'expected "a,b" to be "b,a"',
    });
    expect(r.ran).toEqual(['"t"']);
    expect(r.diffs).toEqual([]);
  });

  it('needs exportOrder: two exports change places', () => {
    expect(
      run(walks('b', 'a'), swap, { ...RULES, exportOrder: false }).diffs,
    ).toEqual([
      'a.spec > "t": reported pass, truth fail(assert: expected "a,b" to be "b,a") (cached)',
    ]);
  });
});

describe('the reference runner held to vitest: the runner itself', () => {
  const file = (items: Parameters<typeof mod>[1], config = 'default') =>
    runFull(program([mod('a.spec', items)], { config })).get('a.spec')!;

  it('a suite with nothing in it fails its file, after its hooks ran, unless passWithNoTests is set', () => {
    const items = () => [
      decl('ran', num(0), { kind: 'let' }),
      stmt(
        call(
          ref('describe'),
          str('empty'),
          fn(
            [],
            [ex(call(ref('beforeAll'), fn([], [ex(set(ref('ran'), num(1)))])))],
          ),
        ),
      ),
      test('t', [expectToBe(ref('ran'), num(1))]),
    ];
    expect(file(items()).fileError).toBe('no test found in suite "empty"');
    const lenient = file(items(), 'default passWithNoTests');
    expect(lenient.fileError).toBeUndefined();
    expect(lenient.tests.get('"t"')).toEqual({ s: 'pass' });
  });

  it('a file with no test at all fails, unless passWithNoTests is set', () => {
    expect(file([decl('x', num(1))]).fileError).toBe(
      'no test suite found in file',
    );
    expect(
      file([decl('x', num(1))], 'default passWithNoTests').fileError,
    ).toBeUndefined();
  });

  it('beforeAll with a first parameter that is no object pattern fails when it is about to run', () => {
    const hook = (first: Parameters<typeof fn>[0][number]) =>
      file([stmt(call(ref('beforeAll'), fn([first], []))), test('t', [])]);
    expect(hook('a').fileError).toMatch(/object destructuring/);
    // A pattern that names something asks for a fixture, which a bare
    // all-hook cannot give; only an empty pattern passes (measured on
    // vitest 5.1; this pin once said a named pattern passes, unmeasured).
    expect(hook({ name: 'p', pattern: ['task'] }).fileError).toMatch(
      /fixtures/,
    );
    expect(hook({ name: 'p', pattern: [] }).fileError).toBeUndefined();
    expect(
      file([stmt(call(ref('beforeEach'), fn(['a'], []))), test('t', [])])
        .fileError,
    ).toBeUndefined();
  });

  it("a test callback gets the runner's context as its first argument: a default there never applies", () => {
    expect(
      file([
        stmt(
          call(
            ref('test'),
            str('t'),
            fn(
              [{ name: 'q', def: num(4) }],
              [
                expectToBe(
                  {
                    t: 'cond',
                    c: add(ref('q'), str('')),
                    a: num(1),
                    b: num(0),
                  },
                  num(1),
                ),
              ],
            ),
          ),
        ),
      ]).tests.get('"t"'),
    ).toEqual({ s: 'pass' });
  });

  it('toThrow on something that is no function is a failed assertion', () => {
    expect(
      file([
        test('t', [ex(call(get(call(ref('expect'), num(5)), 'toThrow')))]),
      ]).tests.get('"t"'),
    ).toEqual({
      s: 'fail',
      kind: 'assert',
      msg: 'expected 5 to be a function',
    });
  });

  it("in an import cycle a function called before its module finished importing cannot read that module's imports", () => {
    const p = program([
      mod('a', [imp('b', 'v'), func('f', [], [ret(ref('v'))], true)]),
      mod('b', [
        imp('a', 'f'),
        decl('v', num(1), { exported: true }),
        decl('early', call(ref('f')), { exported: true }),
      ]),
      mod('a.spec', [imp('a', 'f'), test('t', [])]),
    ]);
    expect(runFull(p).get('a.spec')!.fileError).toBe(
      'cannot access v before initialization',
    );
    expect(
      runFull({ ...p, platform: 'bundled' }).get('a.spec')!.fileError,
    ).toBeUndefined();
  });
});

describe('the reference runner held to vitest: a namespace object takes new properties under vite', () => {
  const shared = () =>
    program([
      mod('lib', [decl('x', num(1), { exported: true })]),
      mod('a.spec', [
        item({ t: 'importNs', from: 'lib', local: 'ns' }),
        test('A', [ex(set(get(ref('ns'), 'z'), num(9)))]),
        test('B', [expectToBe(get(ref('ns'), 'z'), num(9))]),
      ]),
    ]);

  it('a property put on a namespace is state its importers share: the two tests are one group', () => {
    const first = runCached(shared(), new Map());
    expect(first.report.get('a.spec')!.tests.get('"B"')).toEqual({ s: 'pass' });
    expect(first.store.get('a.spec')!.groups).toEqual([['"A"', '"B"']]);
    const r = run(shared(), (p) => {
      const b = items(p, 'a.spec')[2] as unknown as {
        e: { args: [Expr, { body: unknown[] }] };
      };
      b.e.args[1].body.push(ex(num(0)));
    });
    expect(r.ran).toEqual(['"A"', '"B"']);
    expect(r.diffs).toEqual([]);
  });

  it("an export itself cannot be assigned through the namespace, and a bundler's namespace takes nothing", () => {
    const tries = (prop: string, platform: 'vitest' | 'bundled') =>
      runFull(
        program(
          [
            mod('lib', [decl('x', num(1), { exported: true })]),
            mod('a.spec', [
              item({ t: 'importNs', from: 'lib', local: 'ns' }),
              test('t', [ex(set(get(ref('ns'), prop), num(9)))]),
            ]),
          ],
          { platform },
        ),
      )
        .get('a.spec')!
        .tests.get('"t"');
    expect(tries('x', 'vitest')).toMatchObject({ s: 'fail', kind: 'error' });
    expect(tries('z', 'vitest')).toEqual({ s: 'pass' });
    expect(tries('z', 'bundled')).toMatchObject({ s: 'fail', kind: 'error' });
  });
});

describe('the reference runner held to vitest: what the cache then got wrong', () => {
  it("a suite with nothing in it starts to run when the only test loses its mark: the file error is the full run's", () => {
    const before = program([
      mod('a.spec', [
        stmt(call(ref('describe'), str('empty'), fn([], []))),
        test('chosen', [], 'only'),
        test('other', []),
      ]),
    ]);
    expect(runFull(before).get('a.spec')!.fileError).toBeUndefined();
    const r = run(before, (p) => void items(p, 'a.spec').splice(1, 1));
    expect(r.truth.fileError).toBe('no test found in suite "empty"');
    expect(r.diffs).toEqual([]);
    const suites = run(before, (p) => void items(p, 'a.spec').splice(1, 1), {
      ...RULES,
      partial: 'suites',
    });
    expect(suites.diffs).toEqual([]);
  });

  it('a suite with nothing in it is added to a file that has a record', () => {
    const before = program([mod('a.spec', [test('t', [])])]);
    const r = run(
      before,
      (p) =>
        void items(p, 'a.spec').push(
          stmt(call(ref('describe'), str('empty'), fn([], []))),
        ),
    );
    expect(r.truth.fileError).toBe('no test found in suite "empty"');
    expect(r.diffs).toEqual([]);
  });
});

describe('constructors, namespace imports and errors in hooks', () => {
  const read = (items: Parameters<typeof mod>[1]) =>
    runFull(program([mod('a.spec', items)]))
      .get('a.spec')!
      .tests.get('"t"');

  it('a constructor that returns an object hands that object back; a derived one may return nothing else', () => {
    const C = (value: Expr, base?: string) =>
      cls(
        'C',
        { ...(base ? { base } : {}), ctor: fn([], [ret(value)]) },
        false,
      );
    expect(
      read([
        C(obj({ x: num(1) })),
        test('t', [expectToBe(get(make(ref('C')), 'x'), num(1))]),
      ]),
    ).toEqual({ s: 'pass' });
    expect(
      read([
        C(num(5)),
        test('t', [expectToBe(get(make(ref('C')), 'x'), { t: 'undef' })]),
      ]),
    ).toEqual({ s: 'pass' });
    expect(
      read([
        cls('B', {}, false),
        C(num(5), 'B'),
        test('t', [ex(make(ref('C')))]),
      ]),
    ).toMatchObject({ s: 'fail', kind: 'error' });
  });

  const viaImport = (value: Expr) =>
    program([
      mod('lib', []),
      mod('a.spec', [
        item({ t: 'importNs', from: 'lib', local: 'ns' }),
        imp('lib', 'z'),
        test('write', [ex(set(get(ref('ns'), 'z'), value))]),
        test('read', [expectToBe(ref('z'), { t: 'undef' })]),
      ]),
    ]);

  it('a named import of a name the module does not export reads what was put on the namespace', () => {
    const before = viaImport({ t: 'undef' });
    const first = runCached(before, new Map());
    expect(first.store.get('a.spec')!.groups).toEqual([['"write"', '"read"']]);
    const r = run(
      before,
      (p) =>
        void (items(p, 'a.spec')[2] = items(viaImport(num(1)), 'a.spec')[2]!),
    );
    expect(r.truth.tests.get('"read"')).toMatchObject({ s: 'fail' });
    expect(r.ran).toEqual(['"write"', '"read"']);
    expect(r.diffs).toEqual([]);
  });

  it('an assertion failure followed by an error in a hook is not an assertion failure: it is never kept', () => {
    const p = program([
      mod('a.spec', [
        stmt(call(ref('afterEach'), fn([], [ex(boom('cleanup'))]))),
        test('t', [expectToBe(num(1), num(2))]),
      ]),
    ]);
    const first = runCached(p, new Map());
    expect(first.report.get('a.spec')!.tests.get('"t"')).toEqual({
      s: 'fail',
      kind: 'error',
      msg: 'expected 1 to be 2 | "cleanup"',
    });
    expect(first.store.get('a.spec')!.tests['"t"']!.result).toBeUndefined();
    expect(runCached(p, first.store).report.get('a.spec')!.ran).toEqual([
      '"t"',
    ]);
  });
});

describe('export *, derived constructors and object keys', () => {
  const barrel = (value: Expr) =>
    program([
      mod('lib', []),
      mod('early', [
        item({ t: 'importNs', from: 'lib', local: 'ns' }),
        stmt(set(get(ref('ns'), 'z'), { t: 'undef' })),
      ]),
      mod('barrel', [
        item({ t: 'importFx', from: 'early' }),
        item({ t: 'exportAll', from: 'lib' }),
      ]),
      mod('a.spec', [
        item({ t: 'importNs', from: 'lib', local: 'ns' }),
        imp('barrel', 'z'),
        test('write', [ex(set(get(ref('ns'), 'z'), value))]),
        test('read', [expectToBe(ref('z'), { t: 'undef' })]),
      ]),
    ]);

  it('export * hands on a property that was on the namespace when the re-exporting module loaded', () => {
    const before = barrel({ t: 'undef' });
    expect(runCached(before, new Map()).store.get('a.spec')!.groups).toEqual([
      ['"write"', '"read"'],
    ]);
    const r = run(
      before,
      (p) => void (items(p, 'a.spec')[2] = items(barrel(num(1)), 'a.spec')[2]!),
    );
    expect(r.truth.tests.get('"read"')).toMatchObject({ s: 'fail' });
    expect(r.diffs).toEqual([]);
  });

  it('a derived constructor binds its parameters before the class above it is built', () => {
    const p = program([
      mod('a.spec', [
        decl('order', str(''), { kind: 'let' }),
        func(
          'note',
          ['what'],
          [ex(set(ref('order'), add(ref('order'), ref('what')))), ret(num(1))],
        ),
        cls('B', { ctor: fn([], [ex(call(ref('note'), str('b')))]) }, false),
        cls(
          'D',
          {
            base: 'B',
            fields: [{ key: 'f', value: call(ref('note'), str('f')) }],
            ctor: fn(
              [{ name: 'p', def: call(ref('note'), str('d')) }],
              [ex(call(ref('note'), str('c')))],
            ),
          },
          false,
        ),
        test('t', [ex(make(ref('D'))), expectToBe(ref('order'), str('dbfc'))]),
      ]),
    ]);
    expect(runFull(p).get('a.spec')!.tests.get('"t"')).toEqual({ s: 'pass' });
  });

  it('an object used as a key is turned into a string by its toString', () => {
    const p = program([
      mod('a.spec', [
        decl('key', obj({ toString: fn([], [ret(str('x'))]) })),
        decl('o', obj({ '[object Object]': num(1), x: num(2) })),
        test('t', [
          expectToBe({ t: 'idx', of: ref('o'), key: ref('key') }, num(2)),
        ]),
      ]),
    ]);
    expect(runFull(p).get('a.spec')!.tests.get('"t"')).toEqual({ s: 'pass' });
  });
});

describe('class construction, hook cleanups and re-exports', () => {
  const result = (p: Program, name = '"t"') =>
    runFull(p).get('a.spec')!.tests.get(name);
  const undef: Expr = { t: 'undef' };
  const note = [
    decl('order', str(''), { kind: 'let' }),
    func(
      'note',
      ['what'],
      [ex(set(ref('order'), add(ref('order'), ref('what')))), ret(num(1))],
    ),
  ];
  const say = (what: string) => call(ref('note'), str(what));

  it('a class that extends nothing sets its fields before its constructor binds its parameters', () => {
    const p = (field: number) =>
      program([
        mod('a.spec', [
          decl('n', num(0), { kind: 'let' }),
          cls(
            'C',
            {
              fields: [{ key: 'x', value: set(ref('n'), num(field)) }],
              ctor: fn(
                [{ name: 'p', def: ref('n') }],
                [ex(set(get(self, 'p'), ref('p')))],
              ),
            },
            false,
          ),
          test('t', [expectToBe(get(make(ref('C')), 'p'), num(0))]),
        ]),
      ]);
    expect(result(p(0))).toEqual({ s: 'pass' });
    const r = run(
      p(0),
      (after) => void (items(after, 'a.spec')[1] = items(p(1), 'a.spec')[1]!),
    );
    expect(r.truth.tests.get('"t"')).toMatchObject({ s: 'fail' });
    expect(r.diffs).toEqual([]);
  });

  it('a derived constructor cannot read `this` before the class above it is built', () => {
    const p = program([
      mod('a.spec', [
        cls('B', {}, false),
        cls(
          'D',
          { base: 'B', ctor: fn([{ name: 'p', def: self }], []) },
          false,
        ),
        test('t', [ex(make(ref('D')))]),
        test('given', [ex(make(ref('D'), num(1)))]),
      ]),
    ]);
    expect(result(p)).toMatchObject({ s: 'fail', kind: 'error' });
    expect(result(p, '"given"')).toEqual({ s: 'pass' });
  });

  it('a function a beforeEach hook returns is its cleanup: an edit to it runs the test again', () => {
    const p = (body: Expr[]) =>
      program([
        mod('a.spec', [
          stmt(
            call(
              ref('beforeEach'),
              fn(
                [],
                [
                  ret(
                    fn(
                      [],
                      body.map((e) => ex(e)),
                    ),
                  ),
                ],
              ),
            ),
          ),
          test('t', []),
        ]),
      ]);
    expect(result(p([]))).toEqual({ s: 'pass' });
    const r = run(
      p([]),
      (after) =>
        void (items(after, 'a.spec')[0] = items(
          p([boom('cleanup')]),
          'a.spec',
        )[0]!),
    );
    expect(r.truth.tests.get('"t"')).toMatchObject({
      s: 'fail',
      kind: 'error',
    });
    expect(r.ran).toEqual(['"t"']);
    expect(r.diffs).toEqual([]);
  });

  it('cleanups run after the after-hooks, the last one returned first; a failing after-hook leaves them uncalled', () => {
    const hook = (name: string, body: Expr[], undo?: Expr) =>
      stmt(
        call(
          ref(name),
          fn(
            [],
            [
              ...body.map((e) => ex(e)),
              ...(undo ? [ret(fn([], [ex(undo)]))] : []),
            ],
          ),
        ),
      );
    const p = (after: Expr[], order: string) =>
      program([
        mod('a.spec', [
          ...note,
          hook('beforeEach', [say('A')], say('a')),
          hook('beforeEach', [say('B')], say('b')),
          hook('afterEach', [say('X'), ...after]),
          hook('afterEach', [say('Y')]),
          test('t', [ex(say('t'))]),
          test('second', [expectToBe(ref('order'), str(order))]),
        ]),
      ]);
    expect(result(p([], 'ABtYXbaAB'), '"second"')).toEqual({ s: 'pass' });
    const broken = p([boom('after')], 'ABtYXAB');
    expect(result(broken)).toEqual({
      s: 'fail',
      kind: 'error',
      msg: '"after"',
    });
    expect(result(broken, '"second"')).toEqual({
      s: 'fail',
      kind: 'error',
      msg: '"after"',
    });
  });

  it('a function a beforeAll hook returns is called after the afterAll hooks; when it throws the file has an error', () => {
    const p = (undo: Expr) =>
      program([
        mod('a.spec', [
          stmt(call(ref('beforeAll'), fn([], [ret(fn([], [ex(undo)]))]))),
          test('t', []),
        ]),
      ]);
    expect(runFull(p(num(1))).get('a.spec')!.fileError).toBeUndefined();
    const r = run(
      p(num(1)),
      (after) =>
        void (items(after, 'a.spec')[0] = items(
          p(boom('cleanup')),
          'a.spec',
        )[0]!),
    );
    expect(r.truth.fileError).toBe('afterAll: "cleanup"');
    expect(r.truth.tests.get('"t"')).toEqual({ s: 'pass' });
    expect(r.diffs).toEqual([]);
  });

  const forwarded = (value: Expr, barrel: Parameters<typeof mod>[1]) =>
    program([
      mod('lib', []),
      mod('early', [
        item({ t: 'importNs', from: 'lib', local: 'ns' }),
        stmt(set(get(ref('ns'), 'z'), undef)),
      ]),
      mod('other', [decl('z', str('other'), { exported: true })]),
      mod('barrel', barrel),
      mod('a.spec', [
        item({ t: 'importNs', from: 'lib', local: 'ns' }),
        imp('barrel', 'z'),
        test('write', [ex(set(get(ref('ns'), 'z'), value))]),
        test('read', [expectToBe(ref('z'), undef)]),
      ]),
    ]);
  const writerEdited = (barrel: Parameters<typeof mod>[1]) => {
    const before = forwarded(undef, barrel);
    const groups = runCached(before, new Map()).store.get('a.spec')!.groups;
    const r = run(
      before,
      (p) =>
        void (items(p, 'a.spec')[2] = items(
          forwarded(num(1), barrel),
          'a.spec',
        )[2]!),
    );
    return { groups, r };
  };

  it('`export { z } from` reads the source object each time: a name the source does not export is what code put there', () => {
    const { groups, r } = writerEdited([
      item({ t: 'reexport', from: 'lib', imported: 'z', exported: 'z' }),
    ]);
    expect(groups).toEqual([['"write"', '"read"']]);
    expect(r.truth.tests.get('"read"')).toMatchObject({ s: 'fail' });
    expect(r.ran).toEqual(['"write"', '"read"']);
    expect(r.diffs).toEqual([]);
  });

  it('of two `export *` the first one that has the name wins, a property code put there included', () => {
    const { groups, r } = writerEdited([
      item({ t: 'importFx', from: 'early' }),
      item({ t: 'exportAll', from: 'lib' }),
      item({ t: 'exportAll', from: 'other' }),
    ]);
    expect(groups).toEqual([['"write"', '"read"']]);
    expect(r.truth.tests.get('"read"')).toMatchObject({ s: 'fail' });
    expect(r.diffs).toEqual([]);
  });

  it('`export *` hands on no `default`, and nothing a module wrote there after the import was done', () => {
    const p = program([
      mod('lib', []),
      mod('early', [
        item({ t: 'importNs', from: 'lib', local: 'ns' }),
        stmt(set(get(ref('ns'), 'default'), num(1))),
        stmt(set(get(ref('ns'), 'q'), num(2))),
      ]),
      mod('barrel', [
        item({ t: 'importFx', from: 'early' }),
        item({ t: 'exportAll', from: 'lib' }),
      ]),
      mod('a.spec', [
        item({ t: 'importNs', from: 'barrel', local: 'b' }),
        item({ t: 'importNs', from: 'lib', local: 'ns' }),
        test('t', [
          expectToBe(get(ref('b'), 'default'), undef),
          expectToBe(get(ref('b'), 'q'), num(2)),
          ex(set(get(ref('ns'), 'late'), num(3))),
          expectToBe(get(ref('b'), 'late'), undef),
          expectToBe(call(ref('keys'), ref('b')), str('q')),
        ]),
      ]),
    ]);
    expect(result(p)).toEqual({ s: 'pass' });
  });

  it('a getter on a module object cannot be written over, and a package takes nothing at all', () => {
    const p = program(
      [
        mod('lib', [decl('a', num(1), { exported: true })]),
        mod('a.spec', [
          item({ t: 'importNs', from: 'lib', local: 'ns' }),
          item({ t: 'importNs', from: `${PKG}p0`, local: 'pkg' }),
          imp(`${PKG}p0`, 'z'),
          test('own', [ex(set(get(ref('ns'), 'a'), num(5)))]),
          test('package', [ex(set(get(ref('pkg'), 'z'), num(5)))]),
          test('missing', [
            expectToBe(ref('z'), undef),
            expectToBe(call(ref('keys'), ref('pkg')), str('b,v')),
          ]),
        ]),
      ],
      { packages: { p0: { version: '1', deps: [], exports: { v: 1, b: 2 } } } },
    );
    expect(result(p, '"own"')).toMatchObject({ s: 'fail', kind: 'error' });
    expect(result(p, '"package"')).toMatchObject({ s: 'fail', kind: 'error' });
    expect(result(p, '"missing"')).toEqual({ s: 'pass' });
  });

  it('both sides of a sum are worked out before either is made a primitive', () => {
    const p = program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        decl('a', obj({ valueOf: fn([], [ret(ref('n'))]) })),
        test('t', [expectToBe(add(ref('a'), set(ref('n'), num(1))), num(2))]),
      ]),
    ]);
    expect(result(p)).toEqual({ s: 'pass' });
  });

  it('the comparison prints a method named `each` on an ordinary object as the call it is', () => {
    const p = program([
      mod('a.spec', [
        decl('o', obj({ each: fn([], [ret(fn([], [ret(num(1))]))]) })),
        test('t', [
          expectToBe(call(call(get(ref('o'), 'each'), obj({}))), num(1)),
        ]),
      ]),
    ]);
    expect(result(p)).toEqual({ s: 'pass' });
    expect([...toSource(p).values()].join('\n')).not.toContain('__each');
  });
});

describe('rule parts that had no case of their own', () => {
  it('a test once seen to flip keeps running, also after its file ran in full', () => {
    const before = program([
      mod('a.spec', [
        test('setup', [ex(regSet('ready', num(1)))]),
        test('throws', [
          ex({ t: 'cond', c: regGet('ready'), a: boom('error'), b: num(0) }),
        ]),
        test('other', []),
      ]),
    ]);
    const after = clone(before);
    items(after, 'a.spec')[2] = test('other', [ex(num(0))]);
    const first = runCached(before, new Map());
    const second = runCached(after, first.store);
    expect(second.store.get('a.spec')).toMatchObject({ flaky: ['"throws"'] });
    // An edit to the file's own statements makes it run in full.
    const edited = clone(after);
    items(edited, 'a.spec').unshift(stmt(regSet('unrelated', num(1))));
    const third = runCached(edited, second.store);
    expect(third.report.get('a.spec')!.ran).toHaveLength(3);
    expect(third.store.get('a.spec')!.flaky).toEqual(['"throws"']);
    const fourth = runCached(edited, third.store);
    expect(fourth.report.get('a.spec')!.ran).toContain('"throws"');
  });

  it('the names of a namespace include what `export *` brings: a new export of the source runs a test that walks the namespace', () => {
    const p = (more: boolean) =>
      program([
        mod('lib', [
          decl('a', num(1), { exported: true }),
          ...(more ? [decl('c', num(2), { exported: true })] : []),
        ]),
        mod('barrel', [item({ t: 'exportAll', from: 'lib' })]),
        mod('a.spec', [
          item({ t: 'importNs', from: 'barrel', local: 'b' }),
          test('t', [expectToBe(call(ref('keys'), ref('b')), str('a'))]),
        ]),
      ]);
    const first = runCached(p(false), new Map());
    const second = runCached(p(true), first.store);
    const truth = runFull(p(true));
    expect(truth.get('a.spec')!.tests.get('"t"')).toMatchObject({ s: 'fail' });
    expect(second.report.get('a.spec')!.ran).toEqual(['"t"']);
    expect(compare(second.report, truth)).toEqual([]);
  });
});

describe('the proof itself', () => {
  it('a mismatch is sorted by the files that mismatched: another file that breaks the assumption excuses nothing', () => {
    // b.spec shares state through the registry, which no rule sees: its
    // second test does not stand alone. a.spec is wrong because a rule is
    // switched off. Nothing of b.spec changed, so its report is right.
    const p = (written: number) =>
      program([
        mod('a.spec', [
          decl('x', num(0), { kind: 'let' }),
          test('write', [ex(set(ref('x'), num(written)))]),
          test('read', [expectToBe(ref('x'), num(1))]),
        ]),
        mod('b.spec', [
          test('write', [ex(regSet('k', num(1)))]),
          test('read', [expectToBe(regGet('k'), num(1))]),
        ]),
      ]);
    const off: Rules = { ...RULES, stateGroups: 'off' };
    expect(step(p(1), p(2), off).verdict).toMatchObject({ kind: 'unsound' });
    expect(step(p(1), p(2)).verdict).toMatchObject({ kind: 'sound' });
  });
});

describe('a name code put on a module object comes through export *', () => {
  const init = mod('init', [
    item({ t: 'importNs', from: 'lib', local: 'ns' }),
    stmt(set(get(ref('ns'), 'z'), num(1))),
  ]);
  const reader = (from: string) =>
    mod('a.spec', [
      item({ t: 'importFx', from: 'init' }),
      item({ t: 'importFx', from: 'init2' }),
      imp(from, 'z'),
      test('t', [expectToBe(ref('z'), num(1))]),
    ]);
  const star = (from: string) => item({ t: 'exportAll', from });
  const tree = (
    barrel: Parameters<typeof mod>[1],
    mid?: Parameters<typeof mod>[1],
  ) =>
    program([
      mod('lib', []),
      mod('lib2', []),
      init,
      mod('init2', [
        item({ t: 'importNs', from: 'lib2', local: 'ns' }),
        stmt(set(get(ref('ns'), 'z'), num(2))),
      ]),
      ...(mid ? [mod('mid', mid)] : []),
      mod('barrel', barrel),
      reader('barrel'),
    ]);
  const sound = (before: Program, after: Program, rules: Rules = RULES) => {
    const truth = runFull(after).get('a.spec')!.tests.get('"t"');
    const verdict = step(before, after, rules).verdict;
    return { truth: truth?.s, kind: verdict.kind };
  };

  it('without the rule the cache reports a pass that a full run does not give', () => {
    expect(
      sound(tree([star('lib')]), tree([]), { ...RULES, starEdges: false }),
    ).toEqual({ truth: 'fail', kind: 'unsound' });
  });

  it('a name that only code put on a module object still comes through `export *`: deleting the star runs the test', () => {
    expect(sound(tree([star('lib')]), tree([]))).toEqual({
      truth: 'fail',
      kind: 'sound',
    });
  });

  it('adding the star that brings it runs the test too', () => {
    expect(sound(tree([]), tree([star('lib')]))).toEqual({
      truth: 'pass',
      kind: 'sound',
    });
  });

  it('two stars swapped: the first that has the name wins, so the order is a dependency', () => {
    expect(
      sound(
        tree([star('lib'), star('lib2')]),
        tree([star('lib2'), star('lib')]),
      ),
    ).toEqual({ truth: 'fail', kind: 'sound' });
  });

  it('the same one module further away', () => {
    expect(
      sound(tree([star('mid')], [star('lib')]), tree([star('mid')], [])),
    ).toEqual({ truth: 'fail', kind: 'sound' });
    expect(
      sound(
        tree([star('mid')], [star('lib')]),
        tree([star('mid')], [star('lib2')]),
      ),
    ).toEqual({ truth: 'fail', kind: 'sound' });
  });

  it('a star added in front of the one that has the name', () => {
    expect(
      sound(tree([star('lib')]), tree([star('lib2'), star('lib')])),
    ).toEqual({ truth: 'fail', kind: 'sound' });
  });

  it('through a named re-export of a module that gets the name through a star', () => {
    const named = [
      item({ t: 'reexport', from: 'mid', imported: 'z', exported: 'z' }),
    ];
    expect(sound(tree(named, [star('lib')]), tree(named, []))).toEqual({
      truth: 'fail',
      kind: 'sound',
    });
  });

  it('read with a computed key', () => {
    const computed = (barrel: Parameters<typeof mod>[1]) => {
      const p = tree(barrel);
      p.modules['a.spec'] = mod('a.spec', [
        item({ t: 'importFx', from: 'init' }),
        item({ t: 'importNs', from: 'barrel', local: 'b' }),
        decl('key', str('z')),
        test('t', [
          expectToBe({ t: 'idx', of: ref('b'), key: ref('key') }, num(1)),
        ]),
      ]);
      return p;
    };
    expect(sound(computed([star('lib')]), computed([]))).toEqual({
      truth: 'fail',
      kind: 'sound',
    });
  });

  it('and read off the namespace, not through a named import', () => {
    const viaNs = (barrel: Parameters<typeof mod>[1]) => {
      const p = tree(barrel);
      p.modules['a.spec'] = mod('a.spec', [
        item({ t: 'importFx', from: 'init' }),
        item({ t: 'importNs', from: 'barrel', local: 'b' }),
        test('t', [expectToBe(get(ref('b'), 'z'), num(1))]),
      ]);
      return p;
    };
    expect(sound(viaNs([star('lib')]), viaNs([]))).toEqual({
      truth: 'fail',
      kind: 'sound',
    });
  });
});
