/**
 * One small pair of programs per rule: the edit that the rule exists for.
 * With every rule on, the cached run must agree with a full run. With the
 * named rule off, it must disagree, or the rule is not carrying weight.
 */
import {
  PKG,
  add,
  call,
  clone,
  cls,
  make,
  self,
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
import {
  compare,
  doctor,
  runCached,
  runFull,
  shadow,
  uncovered,
  why,
} from './cache';
import { isolated } from './check';
import { RULES, Tree, type Rules } from './units';

const dyn = (path: string): Expr => ({ t: 'dyn', spec: str(path) });
const wait: Stmt = { t: 'await' };
const together = (name: string, body: Stmt[]): Item =>
  stmt(call(get(ref('test'), 'concurrent'), str(name), fn([], body)));
const later = (body: Stmt[]): Stmt => ex(call(ref('later'), fn([], body)));
const regSet = (key: string, value: Expr) =>
  call(get(ref('reg'), 'set'), str(key), value);
const regGet = (key: string) => call(get(ref('reg'), 'get'), str(key));
const sideEffect = (from: string): Item => item({ t: 'importFx', from });

function run(before: Program, after: Program, rules: Rules = RULES) {
  const first = runCached(before, new Map(), rules);
  const second = runCached(after, first.store, rules);
  const diffs = compare(second.report, runFull(after, rules));
  const ran = [...second.report.values()].flatMap((r) => r.ran);
  return { diffs, ran, first, second };
}

/** Builds the edited tree from a copy of the recorded one, so items keep their identity. */
function edited(before: Program, change: (p: Program) => void): Program {
  const after = clone(before);
  change(after);
  return after;
}

const items = (p: Program, path: string) => p.modules[path]!.items;

type Hunt = {
  name: string;
  neuter?: Partial<Rules>;
  before: Program;
  change: (p: Program) => void;
};

const hunts: Hunt[] = [
  {
    name: 'a constant handed to a top-level registration call',
    neuter: { statementsStartClosure: false },
    before: program([
      mod('a.spec', [
        decl('value', num(1)),
        stmt(regSet('x', ref('value'))),
        test('reads it back', [expectToBe(regGet('x'), num(1))]),
      ]),
    ]),
    change: (p) => void (items(p, 'a.spec')[0] = decl('value', num(2))),
  },
  {
    name: 'an object patched from a constant at load',
    neuter: { statementsStartClosure: false },
    before: program([
      mod('m', [
        decl('o', obj({ a: num(0) }), { exported: true }),
        decl('value', num(1)),
        stmt(set(get(ref('o'), 'a'), ref('value'))),
      ]),
      mod('a.spec', [
        imp('m', 'o'),
        test('sees the patch', [expectToBe(get(ref('o'), 'a'), num(1))]),
      ]),
    ]),
    change: (p) => void (items(p, 'm')[1] = decl('value', num(2))),
  },
  {
    name: 'a class reached only through a dynamic import, with no function run',
    neuter: { namespaceExpansion: false },
    before: program([
      mod('c', [decl('C', obj({ x: num(1) }), { exported: true })]),
      mod('a.spec', [
        test('reads a field', [
          local('m', dyn('c')),
          expectToBe(get(get(ref('m'), 'C'), 'x'), num(1)),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'c')[0] = decl('C', obj({ x: num(2) }), {
        exported: true,
      })),
  },
  {
    name: 'a namespace import passed around as a value',
    neuter: { namespaceExpansion: false },
    before: program([
      mod('c', [decl('x', num(1), { exported: true })]),
      mod('a.spec', [
        item({ t: 'importNs', from: 'c', local: 'ns' }),
        func('pick', ['space'], [ret(get(ref('space'), 'x'))]),
        test('reads through the object', [
          expectToBe(call(ref('pick'), ref('ns')), num(1)),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'c')[0] = decl('x', num(2), { exported: true })),
  },
  {
    name: 'the keys of a namespace object after an export is added',
    before: program([
      mod('c', [decl('a', num(1), { exported: true })]),
      mod('a.spec', [
        test('lists exports', [
          expectToBe(call(ref('keys'), dyn('c')), str('a')),
        ]),
      ]),
    ]),
    change: (p) =>
      void items(p, 'c').push(decl('b', num(2), { exported: true })),
  },
  {
    name: 'a parameter type the compiler reads as an injection token',
    neuter: { keepCompilerInputs: false },
    before: program([
      mod('m', [
        decl('A', num(1)),
        decl('B', num(2)),
        func('make', [{ name: 'dep', inject: 'A' }], [ret(ref('dep'))], true),
      ]),
      mod('a.spec', [
        imp('m', 'make'),
        test('gets the token', [expectToBe(call(ref('make')), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm')[2] = func(
        'make',
        [{ name: 'dep', inject: 'B' }],
        [ret(ref('dep'))],
        true,
      )),
  },
  {
    name: 'an annotation comment that lets the bundler drop a call',
    neuter: { keepCompilerInputs: false },
    before: program(
      [
        mod('m', [item({ t: 'stmt', e: regSet('k', num(5)), pure: true })]),
        mod('a.spec', [
          sideEffect('m'),
          test('sees no registration', [
            expectToBe(regGet('k'), { t: 'undef' }),
          ]),
        ]),
      ],
      { platform: 'bundled' },
    ),
    change: (p) => void (items(p, 'm')[0] = stmt(regSet('k', num(5)))),
  },
  {
    name: 'a constant replaced at transform time from a file',
    neuter: { transformInputs: false },
    before: program(
      [
        mod('m', [
          func('version', [], [ret({ t: 'macro', file: 'version.txt' })], true),
        ]),
        mod('a.spec', [
          imp('m', 'version'),
          test('reads the version', [
            expectToBe(call(ref('version')), str('1')),
          ]),
        ]),
      ],
      { files: { 'version.txt': '1' } },
    ),
    change: (p) => void (p.files['version.txt'] = '2'),
  },
  {
    name: 'a declaration nothing refers to that throws when the module loads',
    neuter: { strictTotality: false },
    before: program([
      mod('m', [
        decl('o', obj({ a: num(1) })),
        decl('unused', num(1)),
        func('f', [], [ret(num(1))], true),
      ]),
      mod('a.spec', [
        imp('m', 'f'),
        test('calls f', [expectToBe(call(ref('f')), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm')[1] = decl(
        'unused',
        get(get(ref('o'), 'missing'), 'deep'),
      )),
  },
  {
    name: 'two imports with side effects, swapped',
    neuter: { loadOrder: false },
    before: program([
      mod('a', [stmt(regSet('k', num(1)))]),
      mod('b', [stmt(regSet('k', num(2)))]),
      mod('a.spec', [
        sideEffect('a'),
        sideEffect('b'),
        test('last write wins', [expectToBe(regGet('k'), num(2))]),
      ]),
    ]),
    change: (p) =>
      void items(p, 'a.spec').splice(
        0,
        2,
        items(p, 'a.spec')[1]!,
        items(p, 'a.spec')[0]!,
      ),
  },
  {
    name: 'two statements of one module, swapped',
    neuter: { loadOrder: false },
    before: program([
      mod('a.spec', [
        stmt(regSet('k', num(1))),
        stmt(regSet('k', num(2))),
        test('last write wins', [expectToBe(regGet('k'), num(2))]),
      ]),
    ]),
    change: (p) =>
      void items(p, 'a.spec').splice(
        0,
        2,
        items(p, 'a.spec')[1]!,
        items(p, 'a.spec')[0]!,
      ),
  },
  {
    name: 'an import redirected so that two modules form a cycle',
    neuter: { cycleOrder: false },
    before: program([
      mod('lib', []),
      mod('m2', [
        item({ t: 'importNs', from: 'lib', local: 'ns' }),
        decl('f', fn([], [ret(num(1))]), { exported: true }),
      ]),
      mod('m3', [
        imp('m2', 'f'),
        decl('made', call(ref('f')), { exported: true }),
      ]),
      mod('a.spec', [
        sideEffect('m2'),
        imp('m3', 'made'),
        test('is made', [expectToBe(ref('made'), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm2')[0] = item({
        t: 'importNs',
        from: 'm3',
        local: 'ns',
      })),
  },
  {
    name: 'a module that imports dynamically while its own body runs, and a declaration moved behind that import',
    neuter: { slots: false },
    before: program([
      mod('m2', [
        decl('f', fn([], [ret(num(1))]), { exported: true }),
        stmt(dyn('m3')),
      ]),
      mod('m3', [
        imp('m2', 'f'),
        decl('made', call(ref('f')), { exported: true }),
      ]),
      mod('a.spec', [
        sideEffect('m2'),
        test('loads', [expectToBe(get(dyn('m3'), 'made'), num(1))]),
      ]),
    ]),
    change: (p) => void items(p, 'm2').push(items(p, 'm2').shift()!),
  },
  {
    name: 'a declaration moved across the statement that feeds it',
    neuter: { slots: false },
    before: program([
      mod('m', [
        decl('n', num(0), { kind: 'let' }),
        stmt(set(ref('n'), num(5))),
        decl('a', ref('n'), { exported: true }),
      ]),
      mod('a.spec', [
        imp('m', 'a'),
        test('reads the copy', [expectToBe(ref('a'), num(5))]),
      ]),
    ]),
    change: (p) =>
      void items(p, 'm').splice(1, 2, items(p, 'm')[2]!, items(p, 'm')[1]!),
  },
  {
    name: 'a constant moved behind the call that reads it while loading',
    neuter: { slots: false },
    before: program([
      mod('m', [
        decl('cfg', num(1)),
        func('init', [], [ret(ref('cfg'))]),
        decl('made', call(ref('init')), { exported: true }),
      ]),
      mod('a.spec', [
        imp('m', 'made'),
        test('is initialized', [expectToBe(ref('made'), num(1))]),
      ]),
    ]),
    change: (p) => void items(p, 'm').push(items(p, 'm').shift()!),
  },
  {
    name: 'the parameter count of a function that is referred to but never run',
    neuter: { shells: false },
    before: program([
      mod('m', [func('f', ['a'], [ret(num(1))], true)]),
      mod('a.spec', [
        imp('m', 'f'),
        test('checks the arity', [
          expectToBe(call(ref('arity'), ref('f')), num(1)),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm')[0] = func('f', ['a', 'b'], [ret(num(1))], true)),
  },
  {
    name: 'a patched package with an unchanged version',
    neuter: { packageContent: false },
    before: program(
      [
        mod('a.spec', [
          imp(`${PKG}lib`, 'v'),
          test('reads the package', [expectToBe(ref('v'), num(1))]),
        ]),
      ],
      {
        packages: {
          lib: { version: '1.0.0', exports: { v: 1 }, deps: [], patched: true },
        },
      },
    ),
    change: (p) => void (p.packages['lib']!.exports['v'] = 2),
  },
  {
    name: 'a parameter default that throws before the body starts',
    neuter: { markerAtEntry: false },
    before: program([
      mod('m', [
        func('fail', [], [ret(call(ref('boom'), str('no')))]),
        func('f', [{ name: 'a', def: call(ref('fail')) }], [ret(num(1))], true),
      ]),
      mod('a.spec', [
        imp('m', 'f'),
        test('expects a throw', [
          ex(call(get(call(ref('expect'), ref('f')), 'toThrow'))),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm')[1] = func(
        'f',
        [{ name: 'a', def: num(2) }],
        [ret(num(1))],
        true,
      )),
  },
  {
    name: 'a module loaded by one test and read by the next',
    neuter: { loadWindowIsFileLevel: false },
    before: program([
      mod('lazy', [
        func('compute', [], [ret(num(1))]),
        decl('value', call(ref('compute')), { exported: true }),
      ]),
      mod('a.spec', [
        test('loads it', [ex(dyn('lazy'))]),
        test('reads it', [expectToBe(get(dyn('lazy'), 'value'), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'lazy')[0] = func('compute', [], [ret(num(2))])),
  },
  {
    name: 'a let written by one test and read by the next',
    neuter: { stateGroups: 'off' },
    before: program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        test('first', [ex(set(ref('n'), num(1)))]),
        test('second', [expectToBe(ref('n'), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'a.spec')[1] = test('first', [ex(set(ref('n'), num(2)))])),
  },
  {
    name: 'a property written by one test and read by the next',
    neuter: { stateGroups: 'off' },
    before: program([
      mod('m', [
        decl('o', obj({ a: num(0) }), { exported: true }),
        func('bump', ['by'], [ex(set(get(ref('o'), 'a'), ref('by')))], true),
      ]),
      mod('a.spec', [
        imp('m', 'o'),
        imp('m', 'bump'),
        test('first', [ex(call(ref('bump'), num(1)))]),
        test('second', [expectToBe(get(ref('o'), 'a'), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'a.spec')[2] = test('first', [
        ex(call(ref('bump'), num(2))),
      ])),
  },
  {
    name: 'a let in a describe body written by one test and read by the next',
    neuter: { stateGroups: 'off' },
    before: program([
      mod('a.spec', [
        stmt(
          call(
            ref('describe'),
            str('suite'),
            fn(
              [],
              [
                local('n', num(0), 'let'),
                ex(
                  call(
                    ref('test'),
                    str('first'),
                    fn([], [ex(set(ref('n'), num(1)))]),
                  ),
                ),
                ex(
                  call(
                    ref('test'),
                    str('second'),
                    fn([], [expectToBe(ref('n'), num(1))]),
                  ),
                ),
              ],
            ),
          ),
        ),
      ]),
    ]),
    change: (p) => {
      const suite = (
        items(p, 'a.spec')[0] as {
          e: { args: { body: { e: { args: { body: unknown[] }[] } }[] }[] };
        }
      ).e.args[1]!;
      suite.body[1]!.e.args[1]!.body = [ex(set(ref('n'), num(2)))];
    },
  },
  {
    name: 'a describe callback that takes the test function as a parameter: its bindings are still watched',
    neuter: { stateGroups: 'off' },
    before: program([
      mod('a.spec', [
        stmt(
          call(
            ref('describe'),
            str('suite'),
            fn(
              ['t'],
              [
                local('n', num(0), 'let'),
                ex(
                  call(
                    ref('test'),
                    str('first'),
                    fn([], [ex(set(ref('n'), num(1)))]),
                  ),
                ),
                ex(
                  call(
                    ref('test'),
                    str('second'),
                    fn([], [expectToBe(ref('n'), num(1))]),
                  ),
                ),
              ],
            ),
          ),
        ),
      ]),
    ]),
    change: (p) => {
      const suite = (
        items(p, 'a.spec')[0] as {
          e: { args: { body: { e: { args: { body: unknown[] }[] } }[] }[] };
        }
      ).e.args[1]!;
      suite.body[1]!.e.args[1]!.body = [ex(set(ref('n'), num(2)))];
    },
  },
  {
    name: 'a describe behind an annotation comment: plain vitest still runs it, and its bindings are still watched',
    neuter: { stateGroups: 'off' },
    before: program([
      mod('a.spec', [
        item({
          t: 'stmt',
          pure: true,
          e: call(
            ref('describe'),
            str('suite'),
            fn(
              [],
              [
                local('n', num(0), 'let'),
                ex(
                  call(
                    ref('test'),
                    str('first'),
                    fn([], [ex(set(ref('n'), num(1)))]),
                  ),
                ),
                ex(
                  call(
                    ref('test'),
                    str('second'),
                    fn([], [expectToBe(ref('n'), num(1))]),
                  ),
                ),
              ],
            ),
          ),
        }),
      ]),
    ]),
    change: (p) => {
      const suite = (
        items(p, 'a.spec')[0] as {
          e: { args: { body: { e: { args: { body: unknown[] }[] } }[] }[] };
        }
      ).e.args[1]!;
      suite.body[1]!.e.args[1]!.body = [ex(set(ref('n'), num(2)))];
    },
  },
  {
    name: 'a new test that writes what an old test reads',
    neuter: { groupCompletion: false },
    before: program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        test('reads', [expectToBe(ref('n'), num(0))]),
      ]),
    ]),
    change: (p) =>
      void items(p, 'a.spec').splice(
        1,
        0,
        test('writes', [ex(set(ref('n'), num(1)))]),
      ),
  },
  {
    name: 'two tests that share a let, swapped',
    neuter: { groupOrder: false },
    before: program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        test('first', [ex(set(ref('n'), num(1)))]),
        test('second', [expectToBe(ref('n'), num(1))]),
      ]),
    ]),
    change: (p) =>
      void items(p, 'a.spec').splice(
        1,
        2,
        items(p, 'a.spec')[2]!,
        items(p, 'a.spec')[1]!,
      ),
  },
  {
    name: 'a parameter pattern that throws before any marker can fire',
    neuter: { shells: false },
    before: program([
      mod('m', [
        func('f', [{ name: 'o', pattern: ['a'] }], [ret(num(1))], true),
      ]),
      mod('a.spec', [
        imp('m', 'f'),
        test('expects a throw', [
          ex(call(get(call(ref('expect'), ref('f')), 'toThrow'))),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm')[0] = func('f', ['o'], [ret(num(1))], true)),
  },
  {
    name: 'an import that stops being type-only, so its module starts to load',
    before: program([
      mod('fx', [
        decl('x', num(1), { exported: true }),
        stmt(regSet('k', num(1))),
      ]),
      mod('a.spec', [
        item({
          t: 'import',
          from: 'fx',
          imported: 'x',
          local: 'x',
          typeOnly: true,
        }),
        test('sees no side effect', [expectToBe(regGet('k'), { t: 'undef' })]),
      ]),
    ]),
    change: (p) => void (items(p, 'a.spec')[0] = imp('fx', 'x')),
  },
  {
    name: 'a second export star that stops providing a name the first one provides',
    before: program([
      mod('one', [decl('n', num(1), { exported: true })]),
      mod('two', [decl('n', num(7), { exported: true })]),
      mod('top', [
        item({ t: 'exportAll', from: 'one' }),
        item({ t: 'exportAll', from: 'two' }),
      ]),
      mod('a.spec', [
        imp('top', 'n'),
        test('reads', [
          ex(regSet('seen', ref('n'))),
          expectToBe(regGet('seen'), regGet('seen')),
        ]),
      ]),
      mod('b.spec', [
        imp('top', 'n'),
        test('counts', [
          expectToBe(add(ref('n'), num(0)), add(ref('n'), num(0))),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'two')[0] = decl('other', num(7), { exported: true })),
  },
  {
    name: 'a describe moved above a top-level statement: its body still runs after the statement',
    before: program([
      mod('a.spec', [
        stmt(regSet('k', num(1))),
        stmt(
          call(
            ref('describe'),
            str('group'),
            fn(
              [],
              [
                ex(
                  call(
                    ref('test'),
                    str('sees the statement'),
                    fn([], [expectToBe(regGet('k'), num(1))]),
                  ),
                ),
              ],
            ),
          ),
        ),
      ]),
    ]),
    change: (p) => void items(p, 'a.spec').reverse(),
  },
  {
    name: 'a statement inside a describe body that feeds a top-level test',
    before: program([
      mod('a.spec', [
        stmt(
          call(
            ref('describe'),
            str('group'),
            fn(
              [],
              [
                ex(regSet('k', num(1))),
                ex(call(ref('test'), str('inside'), fn([], []))),
              ],
            ),
          ),
        ),
        test('outside', [expectToBe(regGet('k'), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'a.spec')[0] = stmt(
        call(
          ref('describe'),
          str('group'),
          fn(
            [],
            [
              ex(regSet('k', num(2))),
              ex(call(ref('test'), str('inside'), fn([], []))),
            ],
          ),
        ),
      )),
  },
  {
    name: 'a test moved across a suite whose afterAll sets what the test reads',
    before: program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        stmt(
          call(
            ref('describe'),
            str('group'),
            fn(
              [],
              [
                ex(call(ref('afterAll'), fn([], [ex(set(ref('n'), num(4)))]))),
                ex(call(ref('test'), str('inside'), fn([], []))),
              ],
            ),
          ),
        ),
        test('outside', [expectToBe(ref('n'), num(4))]),
      ]),
    ]),
    change: (p) =>
      void items(p, 'a.spec').splice(
        1,
        2,
        items(p, 'a.spec')[2]!,
        items(p, 'a.spec')[1]!,
      ),
  },
  {
    name: 'the same move when the hook and the test meet in a place no rule sees',
    before: program([
      mod('a.spec', [
        stmt(
          call(
            ref('describe'),
            str('group'),
            fn(
              [],
              [
                ex(call(ref('afterAll'), fn([], [ex(regSet('k', num(4)))]))),
                ex(call(ref('test'), str('inside'), fn([], []))),
              ],
            ),
          ),
        ),
        test('outside', [expectToBe(regGet('k'), num(4))]),
      ]),
    ]),
    change: (p) => void items(p, 'a.spec').reverse(),
  },
  {
    name: 'a skipped suite switched on, whose beforeAll changes what a test outside it sees',
    before: program([
      mod('a.spec', [
        stmt(
          call(
            get(ref('describe'), 'skip'),
            str('group'),
            fn(
              [],
              [
                ex(call(ref('beforeAll'), fn([], [ex(regSet('k', num(5)))]))),
                ex(call(ref('test'), str('inside'), fn([], []))),
              ],
            ),
          ),
        ),
        test('outside', [expectToBe(regGet('k'), { t: 'undef' })]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'a.spec')[0] = stmt(
        call(
          ref('describe'),
          str('group'),
          fn(
            [],
            [
              ex(call(ref('beforeAll'), fn([], [ex(regSet('k', num(5)))]))),
              ex(call(ref('test'), str('inside'), fn([], []))),
            ],
          ),
        ),
      )),
  },
  {
    name: 'a suite switched off, whose beforeAll a test outside it relied on',
    before: program([
      mod('a.spec', [
        stmt(
          call(
            ref('describe'),
            str('group'),
            fn(
              [],
              [
                ex(call(ref('beforeAll'), fn([], [ex(regSet('k', num(5)))]))),
                ex(call(ref('test'), str('inside'), fn([], []))),
              ],
            ),
          ),
        ),
        test('outside', [expectToBe(regGet('k'), num(5))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'a.spec')[0] = stmt(
        call(
          get(ref('describe'), 'skip'),
          str('group'),
          fn(
            [],
            [
              ex(call(ref('beforeAll'), fn([], [ex(regSet('k', num(5)))]))),
              ex(call(ref('test'), str('inside'), fn([], []))),
            ],
          ),
        ),
      )),
  },
  {
    name: 'a class handed to a registry, built from there, with a field initializer and no method call',
    neuter: { statementsStartClosure: false },
    before: program([
      mod('r', [
        cls('C', { fields: [{ key: 'x', value: num(1) }] }),
        stmt(regSet('cls', ref('C'))),
      ]),
      mod('a.spec', [
        sideEffect('r'),
        test('builds one', [
          local('K', regGet('cls')),
          expectToBe(get(make(ref('K')), 'x'), num(1)),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'r')[0] = cls('C', {
        fields: [{ key: 'x', value: num(2) }],
      })),
  },
  {
    name: 'a class reached only through a dynamic import and built there',
    neuter: { namespaceExpansion: false },
    before: program([
      mod('c', [cls('C', { fields: [{ key: 'x', value: num(1) }] })]),
      mod('a.spec', [
        test('builds one', [
          expectToBe(get(make(get(dyn('c'), 'C')), 'x'), num(1)),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'c')[0] = cls('C', {
        fields: [{ key: 'x', value: num(2) }],
      })),
  },
  {
    name: 'a field initializer that reads a constant',
    before: program([
      mod('m', [
        decl('n', num(1)),
        cls('C', { fields: [{ key: 'x', value: ref('n') }] }),
      ]),
      mod('a.spec', [
        imp('m', 'C'),
        test('reads the field', [expectToBe(get(make(ref('C')), 'x'), num(1))]),
      ]),
    ]),
    change: (p) => void (items(p, 'm')[0] = decl('n', num(2))),
  },
  {
    name: 'a getter',
    before: program([
      mod('m', [
        cls('C', {
          methods: [{ key: 'g', fn: fn([], [ret(num(1))]), getter: true }],
        }),
      ]),
      mod('a.spec', [
        imp('m', 'C'),
        test('reads the getter', [
          expectToBe(get(make(ref('C')), 'g'), num(1)),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm')[0] = cls('C', {
        methods: [{ key: 'g', fn: fn([], [ret(num(2))]), getter: true }],
      })),
  },
  {
    name: 'the parameter count of a method that is looked at and never called',
    before: program([
      mod('m', [
        cls('C', { methods: [{ key: 'm', fn: fn(['a'], [ret(num(1))]) }] }),
      ]),
      mod('a.spec', [
        imp('m', 'C'),
        test('checks the arity', [
          expectToBe(call(ref('arity'), get(make(ref('C')), 'm')), num(1)),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm')[0] = cls('C', {
        methods: [{ key: 'm', fn: fn(['a', 'b'], [ret(num(1))]) }],
      })),
  },
  {
    name: 'a field and a method inherited from a base class',
    before: program([
      mod('m', [
        cls('B', {
          fields: [{ key: 'x', value: num(1) }],
          methods: [
            {
              key: 'twice',
              fn: fn([], [ret(add(get(self, 'x'), get(self, 'x')))]),
            },
          ],
        }),
        cls('D', { base: 'B' }),
      ]),
      mod('a.spec', [
        imp('m', 'D'),
        test('uses the base', [
          expectToBe(call(get(make(ref('D')), 'twice')), num(2)),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm')[0] = cls('B', {
        fields: [{ key: 'x', value: num(2) }],
        methods: [
          {
            key: 'twice',
            fn: fn([], [ret(add(get(self, 'x'), get(self, 'x')))]),
          },
        ],
      })),
  },
  {
    name: 'an inherited method whose body changes',
    before: program([
      mod('m', [
        cls('B', { methods: [{ key: 'm', fn: fn([], [ret(num(1))]) }] }),
        cls('D', { base: 'B' }),
      ]),
      mod('a.spec', [
        imp('m', 'D'),
        test('calls it', [expectToBe(call(get(make(ref('D')), 'm')), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm')[0] = cls('B', {
        methods: [{ key: 'm', fn: fn([], [ret(num(2))]) }],
      })),
  },
  {
    name: 'a class that changes its base',
    before: program([
      mod('m', [
        cls('B', { fields: [{ key: 'x', value: num(1) }] }),
        cls('B2', { fields: [{ key: 'x', value: num(2) }] }),
        cls('D', { base: 'B' }),
      ]),
      mod('a.spec', [
        imp('m', 'D'),
        test('reads the field', [expectToBe(get(make(ref('D')), 'x'), num(1))]),
      ]),
    ]),
    change: (p) => void (items(p, 'm')[2] = cls('D', { base: 'B2' })),
  },
  {
    name: 'a decorator added to a class',
    before: program([
      mod('m', [cls('C')]),
      mod('a.spec', [
        sideEffect('m'),
        test('sees no registration', [
          expectToBe(regGet('decorated:C'), { t: 'undef' }),
        ]),
      ]),
    ]),
    change: (p) => void (items(p, 'm')[0] = cls('C', { decorated: true })),
  },
  {
    name: 'a static field read without building the class',
    before: program([
      mod('m', [cls('C', { statics: [{ key: 's', value: num(1) }] })]),
      mod('a.spec', [
        imp('m', 'C'),
        test('reads the static', [expectToBe(get(ref('C'), 's'), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm')[0] = cls('C', {
        statics: [{ key: 's', value: num(2) }],
      })),
  },
  {
    name: 'a constructor body',
    before: program([
      mod('m', [
        cls('C', { ctor: fn(['v'], [ex(set(get(self, 'y'), ref('v')))]) }),
      ]),
      mod('a.spec', [
        imp('m', 'C'),
        test('keeps the argument', [
          expectToBe(get(make(ref('C'), num(3)), 'y'), num(3)),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm')[0] = cls('C', {
        ctor: fn(['v'], [ex(set(get(self, 'y'), add(ref('v'), num(1))))]),
      })),
  },
  {
    name: 'a class moved behind the statement that builds it',
    neuter: { slots: false },
    before: program([
      mod('m', [
        cls('C', { fields: [{ key: 'x', value: num(1) }] }, false),
        decl('made', make(ref('C')), { exported: true }),
      ]),
      mod('a.spec', [
        imp('m', 'made'),
        test('reads the field', [expectToBe(get(ref('made'), 'x'), num(1))]),
      ]),
    ]),
    change: (p) => void items(p, 'm').reverse(),
  },
  {
    name: "two tests that run interleaved: one writes between the other's write and its read",
    before: program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        together('a', [
          ex(set(ref('n'), num(1))),
          wait,
          expectToBe(ref('n'), num(2)),
        ]),
        together('b', [
          ex(set(ref('n'), num(2))),
          wait,
          expectToBe(ref('n'), num(2)),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'a.spec')[2] = together('b', [
        ex(set(ref('n'), num(3))),
        wait,
        expectToBe(ref('n'), num(3)),
      ])),
  },
  {
    name: 'a test that starts to run interleaved with a test the cache was not going to run',
    neuter: { batches: false, batchPlace: false },
    before: program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        test('a', [
          ex(set(ref('n'), num(1))),
          wait,
          expectToBe(ref('n'), num(1)),
        ]),
        together('b', [
          ex(set(ref('n'), num(2))),
          wait,
          expectToBe(ref('n'), num(2)),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'a.spec')[1] = together('a', [
        ex(set(ref('n'), num(1))),
        wait,
        expectToBe(ref('n'), num(1)),
      ])),
  },
  {
    name: 'a test moved from between two concurrent tests, so that they become neighbors and interleave',
    neuter: { batchPlace: false },
    before: program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        together('a', [
          ex(set(ref('n'), num(1))),
          wait,
          expectToBe(ref('n'), num(1)),
        ]),
        test('between', []),
        together('b', [
          ex(set(ref('n'), num(2))),
          wait,
          expectToBe(ref('n'), num(2)),
        ]),
      ]),
    ]),
    change: (p) =>
      void items(p, 'a.spec').push(items(p, 'a.spec').splice(2, 1)[0]!),
  },
  {
    name: 'a test moved in between two concurrent tests, so that they stop interleaving',
    neuter: { batchPlace: false },
    before: program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        together('a', [
          ex(set(ref('n'), num(1))),
          wait,
          expectToBe(ref('n'), num(2)),
        ]),
        together('b', [
          ex(set(ref('n'), num(2))),
          wait,
          expectToBe(ref('n'), num(2)),
        ]),
        test('other', []),
      ]),
    ]),
    change: (p) =>
      void items(p, 'a.spec').splice(2, 0, items(p, 'a.spec').pop()!),
  },
  {
    // The same with the second of the pair needing the first.
    name: 'a test moved in between two concurrent tests, where the second one needed the first',
    neuter: { batchPlace: false },
    before: program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        together('a', [wait, ex(set(ref('n'), num(1)))]),
        together('b', [
          ex(set(ref('n'), num(0))),
          wait,
          expectToBe(ref('n'), num(1)),
        ]),
        test('end', []),
        test('other', []),
      ]),
    ]),
    change: (p) =>
      void items(p, 'a.spec').splice(2, 0, items(p, 'a.spec').pop()!),
  },
  {
    name: 'work a test schedules and does not wait for, which writes what the next test reads',
    before: program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        test('schedules', [later([ex(set(ref('n'), num(1)))])]),
        test('reads', [expectToBe(ref('n'), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'a.spec')[1] = test('schedules', [
        later([ex(set(ref('n'), num(2)))]),
      ])),
  },
  {
    name: 'a constant read with no function call',
    before: program([
      mod('m', [decl('n', num(1), { exported: true })]),
      mod('a.spec', [
        imp('m', 'n'),
        test('reads', [expectToBe(ref('n'), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm')[0] = decl('n', num(2), { exported: true })),
  },
  {
    name: 'a constant reached through a re-export and an export star',
    before: program([
      mod('deep', [decl('n', num(1), { exported: true })]),
      mod('mid', [item({ t: 'exportAll', from: 'deep' })]),
      mod('top', [
        item({
          t: 'reexport',
          from: 'mid',
          imported: 'n',
          exported: 'renamed',
        }),
      ]),
      mod('a.spec', [
        imp('top', 'renamed'),
        test('reads', [expectToBe(ref('renamed'), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'deep')[0] = decl('n', num(2), { exported: true })),
  },
  {
    name: 'an export star that starts to shadow the name another one provided',
    before: program([
      mod('one', [decl('other', num(0), { exported: true })]),
      mod('two', [decl('n', num(1), { exported: true })]),
      mod('top', [
        item({ t: 'exportAll', from: 'one' }),
        item({ t: 'exportAll', from: 'two' }),
      ]),
      mod('a.spec', [
        imp('top', 'n'),
        test('reads', [expectToBe(ref('n'), num(1))]),
      ]),
    ]),
    change: (p) =>
      void items(p, 'one').push(decl('n', num(7), { exported: true })),
  },
  {
    name: 'a new top-level binding that captures a name which was a global',
    before: program([
      mod('a.spec', [
        test('uses the registry', [expectToBe(regGet('k'), { t: 'undef' })]),
      ]),
    ]),
    change: (p) =>
      void items(p, 'a.spec').unshift(
        decl('reg', obj({ get: fn(['k'], [ret(num(5))]) })),
      ),
  },
  {
    name: 'a local that starts to shadow a top-level constant',
    before: program([
      mod('m', [decl('n', num(1)), func('f', [], [ret(ref('n'))], true)]),
      mod('a.spec', [
        imp('m', 'f'),
        test('reads', [expectToBe(call(ref('f')), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm')[1] = func(
        'f',
        [],
        [local('n', num(9)), ret(ref('n'))],
        true,
      )),
  },
  {
    name: 'a function passed across modules and called later',
    before: program([
      mod('a', [func('late', [], [ret(num(1))], true)]),
      mod('b', [func('apply', ['cb'], [ret(call(ref('cb')))], true)]),
      mod('a.spec', [
        imp('a', 'late'),
        imp('b', 'apply'),
        test('calls back', [
          expectToBe(call(ref('apply'), ref('late')), num(1)),
        ]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'a')[0] = func('late', [], [ret(num(2))], true)),
  },
  {
    name: 'a token provided in one file and consumed in another',
    before: program([
      mod('provide', [
        decl('impl', num(1)),
        stmt(regSet('token', ref('impl'))),
      ]),
      mod('consume', [func('use', [], [ret(regGet('token'))], true)]),
      mod('a.spec', [
        sideEffect('provide'),
        imp('consume', 'use'),
        test('injects', [expectToBe(call(ref('use')), num(1))]),
      ]),
    ]),
    change: (p) => void (items(p, 'provide')[0] = decl('impl', num(2))),
  },
  {
    name: 'a value passed from global setup',
    before: program(
      [
        mod('gs', [
          decl('port', num(1)),
          stmt(call(ref('provide'), str('port'), ref('port'))),
        ]),
        mod('a.spec', [
          test('injects', [
            expectToBe(call(ref('inject'), str('port')), num(1)),
          ]),
        ]),
      ],
      { globalSetup: ['gs'] },
    ),
    change: (p) => void (items(p, 'gs')[0] = decl('port', num(2))),
  },
  {
    name: 'a setup file that changes what every test sees',
    before: program(
      [
        mod('setup', [
          stmt(call(ref('beforeEach'), fn([], [ex(regSet('k', num(1)))]))),
        ]),
        mod('a.spec', [test('reads', [expectToBe(regGet('k'), num(1))])]),
      ],
      { setup: ['setup'] },
    ),
    change: (p) =>
      void (items(p, 'setup')[0] = stmt(
        call(ref('beforeEach'), fn([], [ex(regSet('k', num(2)))])),
      )),
  },
  {
    name: 'a file that stops parsing',
    before: program([
      mod('m', [decl('n', num(1), { exported: true })]),
      mod('a.spec', [
        imp('m', 'n'),
        test('reads', [expectToBe(ref('n'), num(1))]),
      ]),
    ]),
    change: (p) => void (p.modules['m']!.broken = true),
  },
  {
    name: 'a file read from disk, and a file that appears in a listed folder',
    before: program(
      [
        mod('a.spec', [
          test('reads', [
            expectToBe(call(ref('readFile'), str('d/a')), str('A')),
          ]),
          test('lists', [expectToBe(call(ref('readDir'), str('d')), str('a'))]),
        ]),
      ],
      {
        files: { 'd/a': 'A' },
      },
    ),
    change: (p) => void ((p.files['d/a'] = 'B'), (p.files['d/b'] = '')),
  },
  {
    name: 'a file whose absence was observed',
    before: program([
      mod('a.spec', [
        test('finds nothing', [
          expectToBe(call(ref('exists'), str('d/a')), num(0)),
        ]),
      ]),
    ]),
    change: (p) => void (p.files['d/a'] = ''),
  },
  {
    name: 'a package loaded only through another package',
    before: program(
      [
        mod('a.spec', [
          imp(`${PKG}outer`, 'v'),
          test('reads', [expectToBe(ref('v'), num(1))]),
        ]),
      ],
      {
        packages: {
          outer: { version: '1.0.0', exports: { v: 1 }, deps: ['inner'] },
          inner: { version: '1.0.0', exports: {}, deps: [] },
        },
      },
    ),
    change: (p) => void (p.packages['inner']!.version = '1.0.1'),
  },
  {
    name: 'a test marked to fail whose body stops failing',
    before: program([
      mod('m', [decl('n', num(1), { exported: true })]),
      mod('a.spec', [
        imp('m', 'n'),
        test('known failure', [expectToBe(ref('n'), num(2))], 'fails'),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'm')[0] = decl('n', num(2), { exported: true })),
  },
  {
    name: 'only added to one test',
    before: program([
      mod('a.spec', [
        test('one', [expectToBe(num(1), num(1))]),
        test('two', [expectToBe(num(1), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'a.spec')[0] = test(
        'one',
        [expectToBe(num(1), num(1))],
        'only',
      )),
  },
  {
    name: 'a describe body whose local constant feeds its tests',
    before: program([
      mod('a.spec', [
        stmt(
          call(
            ref('describe'),
            str('suite'),
            fn(
              [],
              [
                local('k', num(1)),
                ex(
                  call(
                    ref('test'),
                    str('reads'),
                    fn([], [expectToBe(ref('k'), num(1))]),
                  ),
                ),
              ],
            ),
          ),
        ),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'a.spec')[0] = stmt(
        call(
          ref('describe'),
          str('suite'),
          fn(
            [],
            [
              local('k', num(2)),
              ex(
                call(
                  ref('test'),
                  str('reads'),
                  fn([], [expectToBe(ref('k'), num(1))]),
                ),
              ),
            ],
          ),
        ),
      )),
  },
  {
    name: 'a hook that writes what a test outside its suite reads',
    before: program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        stmt(
          call(
            ref('describe'),
            str('writer'),
            fn(
              [],
              [
                ex(call(ref('afterAll'), fn([], [ex(set(ref('n'), num(1)))]))),
                ex(
                  call(
                    ref('test'),
                    str('inside'),
                    fn([], [expectToBe(num(1), num(1))]),
                  ),
                ),
              ],
            ),
          ),
        ),
        test('outside', [expectToBe(ref('n'), num(1))]),
      ]),
    ]),
    change: (p) =>
      void (items(p, 'a.spec')[2] = test('outside', [
        expectToBe(add(ref('n'), num(0)), num(1)),
      ])),
  },
];

describe('hunts: one edit per rule', () => {
  for (const h of hunts) {
    it(`agrees with a full run: ${h.name}`, () => {
      expect(run(h.before, edited(h.before, h.change)).diffs).toEqual([]);
    });
    it(`agrees when suites with no selected test are skipped whole: ${h.name}`, () => {
      const rules: Rules = { ...RULES, partial: 'suites' };
      expect(run(h.before, edited(h.before, h.change), rules).diffs).toEqual(
        [],
      );
    });
    it(`agrees when a bundler joins the modules first: ${h.name}`, () => {
      const before: Program = { ...h.before, platform: 'bundled' };
      expect(run(before, edited(before, h.change)).diffs).toEqual([]);
    });
    const neuter = h.neuter;
    if (!neuter) continue;
    it(`needs ${Object.keys(neuter).join(', ')}: ${h.name}`, () => {
      expect(
        run(h.before, edited(h.before, h.change), { ...RULES, ...neuter })
          .diffs,
      ).not.toEqual([]);
    });
  }
});

describe('precision: what must not run', () => {
  const shared = () =>
    program([
      mod('m', [
        func('f', [], [ret(num(1))], true),
        func('g', [], [ret(num(2))], true),
      ]),
      mod('a.spec', [
        imp('m', 'f'),
        imp('m', 'g'),
        decl('fixture', { t: 'undef' }, { kind: 'let' }),
        stmt(
          call(ref('beforeEach'), fn([], [ex(set(ref('fixture'), num(0)))])),
        ),
        test('uses f', [
          ex(set(ref('fixture'), call(ref('f')))),
          expectToBe(ref('fixture'), num(1)),
        ]),
        test('uses g', [
          expectToBe(add(ref('fixture'), call(ref('g'))), num(2)),
        ]),
      ]),
    ]);

  it('runs only the tests that executed the edited function', () => {
    const before = shared();
    const { ran, diffs } = run(
      before,
      edited(
        before,
        (p) => void (items(p, 'm')[1] = func('g', [], [ret(num(3))], true)),
      ),
    );
    expect(diffs).toEqual([]);
    expect(ran).toEqual(['"uses g"']);
  });

  it('forms no group when every test resets the shared binding before reading it', () => {
    const { first } = run(shared(), shared());
    expect(first.store.get('a.spec')!.groups).toEqual([]);
  });

  it('forms no group for the fixture pattern inside a describe body', () => {
    const p = program([
      mod('a.spec', [
        stmt(
          call(
            ref('describe'),
            str('suite'),
            fn(
              [],
              [
                local('fixture', { t: 'undef' }, 'let'),
                ex(
                  call(
                    ref('beforeEach'),
                    fn([], [ex(set(ref('fixture'), obj({ a: num(1) })))]),
                  ),
                ),
                ex(
                  call(
                    ref('test'),
                    str('reads'),
                    fn([], [expectToBe(get(ref('fixture'), 'a'), num(1))]),
                  ),
                ),
                ex(
                  call(
                    ref('test'),
                    str('writes'),
                    fn(
                      [],
                      [
                        ex(set(get(ref('fixture'), 'a'), num(2))),
                        expectToBe(get(ref('fixture'), 'a'), num(2)),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ]),
    ]);
    const { store } = runCached(p, new Map());
    expect(store.get('a.spec')).toMatchObject({ groups: [], wholeFile: false });
    expect(isolated(p, store)).toBe(true);
  });

  it('runs a new test alone', () => {
    const before = shared();
    const { ran, diffs } = run(
      before,
      edited(
        before,
        (p) =>
          void items(p, 'a.spec').push(
            test('new', [expectToBe(call(ref('f')), num(1))]),
          ),
      ),
    );
    expect(diffs).toEqual([]);
    expect(ran).toEqual(['"new"']);
  });

  it('runs the whole file for a new test when registrations are plain statements', () => {
    const before = shared();
    const after = edited(
      before,
      (p) =>
        void items(p, 'a.spec').push(
          test('new', [expectToBe(call(ref('f')), num(1))]),
        ),
    );
    expect(
      run(before, after, { ...RULES, registrations: false }).ran,
    ).toHaveLength(3);
  });

  it('moving a test across a suite without hooks runs nothing; across a suite with a hook it runs that test', () => {
    const file = (hook: boolean) =>
      program([
        mod('a.spec', [
          stmt(
            call(
              ref('describe'),
              str('group'),
              fn(
                [],
                [
                  ...(hook ? [ex(call(ref('beforeAll'), fn([], [])))] : []),
                  ex(call(ref('test'), str('inside'), fn([], []))),
                ],
              ),
            ),
          ),
          test('outside', []),
          test('other', []),
        ]),
      ]);
    const moved = (p: Program) =>
      edited(
        p,
        (x) =>
          void items(x, 'a.spec').unshift(items(x, 'a.spec').splice(1, 1)[0]!),
      );
    expect(run(file(false), moved(file(false)))).toMatchObject({
      diffs: [],
      ran: [],
    });
    expect(run(file(true), moved(file(true)))).toMatchObject({
      diffs: [],
      ran: ['"outside"'],
    });
  });

  it('a method body runs the tests that called it and no others; a method nobody calls runs nothing', () => {
    const file = (used: number, unused: number) =>
      program([
        mod('m', [
          cls('C', {
            fields: [{ key: 'x', value: num(1) }],
            methods: [
              { key: 'used', fn: fn([], [ret(num(used))]) },
              { key: 'unused', fn: fn([], [ret(num(unused))]) },
            ],
          }),
        ]),
        mod('a.spec', [
          imp('m', 'C'),
          test('calls a method', [
            expectToBe(call(get(make(ref('C')), 'used')), num(1)),
          ]),
          test('reads a field', [expectToBe(get(make(ref('C')), 'x'), num(1))]),
        ]),
      ]);
    expect(run(file(1, 1), file(1, 2))).toMatchObject({ diffs: [], ran: [] });
    expect(run(file(1, 1), file(2, 1)).ran).toEqual(['"calls a method"']);
  });

  it('runs nothing when a test is removed, renamed tests run alone', () => {
    const before = shared();
    expect(
      run(
        before,
        edited(before, (p) => void items(p, 'a.spec').pop()),
      ).ran,
    ).toEqual([]);
    const renamed = edited(
      before,
      (p) =>
        void (items(p, 'a.spec')[5] = test('renamed', [
          expectToBe(add(ref('fixture'), call(ref('g'))), num(2)),
        ])),
    );
    expect(run(before, renamed).ran).toEqual(['"renamed"']);
  });

  it('runs nothing for a comment, an erased type, or a new import of a module without statements', () => {
    const before = shared();
    const after = edited(before, (p) => {
      items(p, 'm')[0]!.prose = 'explains f';
      (
        items(p, 'm')[1] as { fn: { params: unknown[]; prose?: string } }
      ).fn.prose = 'explains g';
      p.modules['pure'] = mod('pure', [
        decl('unused', num(1), { exported: true }),
      ]);
      items(p, 'm').unshift(imp('pure', 'unused'));
    });
    expect(run(before, after)).toMatchObject({ diffs: [], ran: [] });
  });

  it('runs nothing for a new declaration or a new function in a loaded module', () => {
    const before = shared();
    const after = edited(
      before,
      (p) =>
        void items(p, 'm').push(
          decl('extra', num(1), { exported: true }),
          func('h', [], [ret(num(1))], true),
        ),
    );
    expect(run(before, after)).toMatchObject({ diffs: [], ran: [] });
  });

  it('names what changed for every test it would run', () => {
    const before = shared();
    const after = edited(
      before,
      (p) => void (items(p, 'm')[1] = func('g', [], [ret(num(3))], true)),
    );
    const { first } = run(before, before);
    expect(
      why(new Tree(after), 'a.spec', first.store.get('a.spec')),
    ).toMatchObject({
      reasons: new Map([['"uses g"', ['fn:m#g']]]),
      fresh: [],
    });
  });
});

describe('registrations: the runner says which tests exist and which will not run', () => {
  const eachTest = (table: Expr, expected: Expr) =>
    stmt(
      call(
        call(get(ref('test'), 'each'), table),
        str('row'),
        fn(['row'], [expectToBe(ref('row'), expected)]),
      ),
    );

  /** Runs a history through one store and returns what ran at each step after the first. */
  function history(...trees: Program[]) {
    let store = runCached(trees[0]!, new Map()).store;
    return trees.slice(1).map((tree) => {
      const out = runCached(tree, store);
      expect(compare(out.report, runFull(tree))).toEqual([]);
      store = out.store;
      return [...out.report.values()].flatMap((r) => r.ran);
    });
  }

  const three = (first?: 'only' | 'skip' | 'fails', value = 1) =>
    program([
      mod('m', [func('f', [], [ret(num(value))], true)]),
      mod('a.spec', [
        imp('m', 'f'),
        test('one', [expectToBe(num(1), num(1))], first),
        test('two', [expectToBe(call(ref('f')), num(1))]),
        test('three', [expectToBe(num(1), num(1))]),
      ]),
    ]);

  it('only added to one test and taken away again: the others come back without running', () => {
    expect(history(three(), three('only'), three())).toEqual([
      ['"one"'],
      ['"one"'],
    ]);
  });

  it("a test skipped by another test's only does not keep a result its dependencies outlived", () => {
    const ran = history(
      three(),
      three('only'),
      three('only', 2),
      three(undefined, 2),
    );
    expect(ran[2]).toContain('"two"');
  });

  it('two tests with one name: a modifier on the first does not hand its old result to either', () => {
    const twins = (first?: 'fails') =>
      program([
        mod('a.spec', [
          test('same', [expectToBe(num(1), num(1))], first),
          test('same', [expectToBe(num(1), num(1))]),
        ]),
      ]);
    expect(history(twins(), twins('fails'), twins())).toHaveLength(2);
  });

  it('a removed only: the tests it had switched off run', () => {
    const before = three('only');
    const after = edited(before, (p) => void items(p, 'a.spec').splice(1, 1));
    expect(history(before, after)).toEqual([['"two"', '"three"']]);
  });

  it('a removed plain test: the file is collected and nothing runs', () => {
    const before = three();
    const after = edited(before, (p) => void items(p, 'a.spec').splice(1, 1));
    const out = runCached(after, runCached(before, new Map()).store);
    expect(out.report.get('a.spec')).toMatchObject({ imported: true, ran: [] });
  });

  it('nothing changed: the file is not even loaded', () => {
    const p = three();
    expect(
      runCached(p, runCached(p, new Map()).store).report.get('a.spec'),
    ).toMatchObject({ imported: false, ran: [] });
  });

  it('a table held in a constant is a statement (an object anything can reach may carry a function): a change of the table runs the file', () => {
    const withRows = (rows: Record<string, Expr>) =>
      program([
        mod('a.spec', [
          decl('cases', obj(rows)),
          eachTest(ref('cases'), num(1)),
          test('other', [expectToBe(num(1), num(1))]),
        ]),
      ]);
    const ran = history(
      withRows({ a: num(1) }),
      withRows({ a: num(1), b: num(1) }),
      withRows({ b: num(1) }),
    );
    expect(ran).toEqual([
      ['"row" a~0', '"row" b~0', '"other"'],
      ['"row" b~0', '"other"'],
    ]);
  });

  it('a table written in place: every row runs again when a row changes, other tests do not', () => {
    const withRows = (rows: Record<string, Expr>) =>
      program([
        mod('a.spec', [
          eachTest(obj(rows), num(1)),
          test('other', [expectToBe(num(1), num(1))]),
        ]),
      ]);
    expect(
      history(withRows({ a: num(1) }), withRows({ a: num(1), b: num(2) })),
    ).toEqual([['"row" a', '"row" b']]);
  });

  it('a suite switched off and on again: only its tests are touched', () => {
    const suite = (skip: boolean) =>
      program([
        mod('a.spec', [
          stmt(
            call(
              skip ? get(ref('describe'), 'skip') : ref('describe'),
              str('group'),
              fn(
                [],
                [
                  ex(
                    call(
                      ref('test'),
                      str('inside'),
                      fn([], [expectToBe(num(1), num(1))]),
                    ),
                  ),
                ],
              ),
            ),
          ),
          test('outside', [expectToBe(num(1), num(1))]),
        ]),
      ]);
    expect(history(suite(false), suite(true), suite(false))).toEqual([
      ['"group" > "inside"'],
      ['"group" > "inside"'],
    ]);
  });

  it('a registration whose name runs code stays a plain statement: the whole file runs', () => {
    const named = (n: number) =>
      program([
        mod('a.spec', [
          func('label', [], [ret(str(`t${n}`))]),
          stmt(
            call(
              ref('test'),
              call(ref('label')),
              fn([], [expectToBe(num(1), num(1))]),
            ),
          ),
          test('other', [expectToBe(num(1), num(1))]),
        ]),
      ]);
    expect(history(named(1), named(2))[0]).toHaveLength(2);
  });
});

describe('results: what may be reported again without running', () => {
  const tick = call(ref('tick'));
  const pair = (body: Stmt[]) =>
    program([
      mod('a.spec', [
        test('fails', body),
        test('passes', [expectToBe(num(1), num(1))]),
      ]),
    ]);

  function twice(p: Program, rules: Rules = RULES) {
    const clock = { now: 0 };
    const first = runCached(p, new Map(), rules, { clock });
    return { first, second: runCached(p, first.store, rules, { clock }) };
  }

  it('a failed assertion that repeats is reported again with its message, and nothing runs', () => {
    const { first, second } = twice(pair([expectToBe(num(1), num(2))]));
    const failure = first.report.get('a.spec')!.tests.get('"fails"');
    expect(failure).toEqual({
      s: 'fail',
      kind: 'assert',
      msg: 'expected 1 to be 2',
    });
    expect(second.report.get('a.spec')).toMatchObject({
      ran: [],
      imported: false,
    });
    expect(second.report.get('a.spec')!.tests.get('"fails"')).toEqual(failure);
  });

  it('a plain throw runs every time', () => {
    expect(
      twice(pair([ex(call(ref('boom'), str('broken')))])).second.report.get(
        'a.spec',
      )!.ran,
    ).toEqual(['"fails"']);
  });

  it('a failure that does not repeat in the second pass is never reported from the record, and its file runs as a whole', () => {
    const { first, second } = twice(pair([expectToBe(tick, num(1))]));
    expect(first.store.get('a.spec')).toMatchObject({
      flaky: ['"fails"'],
      pinned: true,
    });
    expect(second.report.get('a.spec')!.ran).toEqual(['"fails"', '"passes"']);
  });

  it('with failures never kept, a failed assertion runs every time', () => {
    const { second } = twice(pair([expectToBe(num(1), num(2))]), {
      ...RULES,
      failures: 'never',
    });
    expect(second.report.get('a.spec')!.ran).toEqual(['"fails"']);
  });

  it('confirming in the same worker feeds the next test the failing body twice; the second pass does not', () => {
    const p = program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        test('fails and writes', [
          ex(set(ref('n'), add(ref('n'), num(1)))),
          expectToBe(ref('n'), num(5)),
        ]),
        test('reads', [expectToBe(ref('n'), num(1))]),
      ]),
    ]);
    const against = (failures: Rules['failures']) =>
      compare(
        runCached(p, new Map(), { ...RULES, failures }).report,
        runFull(p),
      );
    expect(against('second pass')).toEqual([]);
    expect(against('same worker')).toEqual([
      'a.spec > "reads": reported fail(assert: expected 2 to be 1), truth pass (ran)',
    ]);
  });
});

describe('the opt-out mark: a test, a block or a file that always runs', () => {
  const tick = call(ref('tick'));
  const clockTest = (always: boolean) =>
    item({
      t: 'stmt',
      e: call(
        ref('test'),
        str('reads the clock'),
        fn([], [expectToBe(tick, num(0))]),
      ),
      always,
    });
  const steady = test('steady', [expectToBe(num(1), num(1))]);

  function twice(p: Program) {
    const clock = { now: 0 };
    const first = runCached(p, new Map(), RULES, { clock });
    return { first, second: runCached(p, first.store, RULES, { clock }) };
  }

  it('without the mark a test that reads the clock is reported from the record, wrongly', () => {
    const { second } = twice(
      program([mod('a.spec', [clockTest(false), steady])]),
    );
    expect(second.report.get('a.spec')).toMatchObject({ ran: [] });
    expect(second.report.get('a.spec')!.tests.get('"reads the clock"')).toEqual(
      { s: 'pass' },
    );
  });

  it('with the mark it runs every time, alone, is not confirmed and is not called flaky', () => {
    const p = program([mod('a.spec', [clockTest(true), steady])]);
    const { first, second } = twice(p);
    expect(second.report.get('a.spec')!.ran).toEqual(['"reads the clock"']);
    expect(second.report.get('a.spec')!.tests.get('"reads the clock"')).toEqual(
      { s: 'fail', kind: 'assert', msg: 'expected 1 to be 0' },
    );
    expect(second.store.get('a.spec')).toMatchObject({
      flaky: [],
      pinned: false,
    });
    expect(why(new Tree(p), 'a.spec', first.store.get('a.spec'))).toMatchObject(
      { reasons: new Map([['"reads the clock"', ['always runs (marked)']]]) },
    );
  });

  it('a mark on a describe covers every test in it; a mark on the file runs the file', () => {
    const block = program([
      mod('a.spec', [
        item({
          t: 'stmt',
          e: call(
            ref('describe'),
            str('timing'),
            fn(
              [],
              [
                ex(call(ref('test'), str('one'), fn([], []))),
                ex(call(ref('test'), str('two'), fn([], []))),
              ],
            ),
          ),
          always: true,
        }),
        steady,
      ]),
    ]);
    expect(twice(block).second.report.get('a.spec')!.ran).toEqual([
      '"timing" > "one"',
      '"timing" > "two"',
    ]);
    const file = program([
      { ...mod('a.spec', [steady, test('other', [])]), always: true },
    ]);
    expect(twice(file).second.report.get('a.spec')!.ran).toEqual([
      '"steady"',
      '"other"',
    ]);
  });

  it('adding the mark runs only the marked test', () => {
    const before = program([mod('a.spec', [clockTest(false), steady])]);
    const after = program([mod('a.spec', [clockTest(true), steady])]);
    expect(
      runCached(after, runCached(before, new Map()).store).report.get('a.spec')!
        .ran,
    ).toEqual(['"reads the clock"']);
  });
});

describe('tests that run interleaved, and work that outlives its test', () => {
  const pair = () =>
    program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        together('a', [
          ex(set(ref('n'), num(1))),
          wait,
          expectToBe(ref('n'), num(2)),
        ]),
        together('b', [
          ex(set(ref('n'), num(2))),
          wait,
          expectToBe(ref('n'), num(2)),
        ]),
        test('alone', [expectToBe(num(1), num(1))]),
      ]),
    ]);

  it('the toy runner interleaves at each await: the first test reads what the second wrote', () => {
    expect(
      [...runFull(pair()).get('a.spec')!.tests].map(
        ([id, r]) => `${id}: ${r.s}`,
      ),
    ).toEqual(['"a": pass', '"b": pass', '"alone": pass']);
  });

  it('the two form one group, by what the runner said at collection and by what was seen; neither reads before it writes', () => {
    const rec = runCached(pair(), new Map()).store.get('a.spec')!;
    expect(rec).toMatchObject({
      batches: [['"a"', '"b"']],
      overlaps: [['"a"', '"b"']],
      groups: [['"a"', '"b"']],
    });
    const bare = runCached(pair(), new Map(), {
      ...RULES,
      batches: false,
      overlaps: false,
    }).store.get('a.spec')!;
    expect(bare.groups).toEqual([]);
    expect(bare.tests['"a"']!.fns).toContain(bare.tests['"b"']!.cb);
  });

  it('what runs while two windows are open counts for both, so an edit to one test selects the other', () => {
    const before = pair();
    const after = edited(
      before,
      (p) =>
        void (items(p, 'a.spec')[2] = together('b', [
          ex(set(ref('n'), num(3))),
          wait,
          expectToBe(ref('n'), num(3)),
        ])),
    );
    const bare = { ...RULES, batches: false, overlaps: false };
    const out = run(before, after, bare);
    expect(out.diffs).toEqual([]);
    expect(out.ran).toEqual(expect.arrayContaining(['"a"', '"b"']));
  });

  it('an unhandled error after a test: the test passed, the file failed, nothing of the file is kept', () => {
    const p = program([
      mod('a.spec', [
        test('schedules', [later([ex(call(ref('boom'), str('late')))])]),
        test('other', []),
      ]),
    ]);
    const first = runCached(p, new Map());
    expect(first.report.get('a.spec')).toMatchObject({
      fileError: 'unhandled: "late"',
    });
    expect([...first.report.get('a.spec')!.tests.values()]).toEqual([
      { s: 'pass' },
      { s: 'pass' },
    ]);
    expect(first.store.get('a.spec')!.uncacheable).toBe(true);
    expect(runCached(p, first.store).report.get('a.spec')!.ran).toEqual([
      '"schedules"',
      '"other"',
    ]);
  });

  it('work outside every test that touches a watched binding makes the file run as a whole', () => {
    const p = program([
      mod('a.spec', [
        decl('n', num(0), { kind: 'let' }),
        test('schedules', [later([ex(set(ref('n'), num(1)))])]),
        test('reads', [expectToBe(ref('n'), num(1))]),
      ]),
    ]);
    const { store } = runCached(p, new Map());
    expect(store.get('a.spec')).toMatchObject({ stray: true, wholeFile: true });
    expect(isolated(p, store)).toBe(true);
  });
});

describe('a result that changes on the same inputs', () => {
  const dependent = () =>
    program([
      mod('a.spec', [
        test('sets up', [ex(regSet('ready', num(1)))]),
        test('throws when set up', [
          ex({
            t: 'cond',
            c: regGet('ready'),
            a: call(ref('boom'), str('already set up')),
            b: num(0),
          }),
        ]),
      ]),
    ]);

  it('a test that threw in the full run and passes when run alone: the file is pinned and run as a whole at once', () => {
    const p = dependent();
    const first = runCached(p, new Map());
    const second = runCached(p, first.store);
    expect(compare(second.report, runFull(p))).toEqual([]);
    expect(second.report.get('a.spec')!.ran).toEqual([
      '"sets up"',
      '"throws when set up"',
    ]);
    expect(second.store.get('a.spec')).toMatchObject({
      flaky: ['"throws when set up"'],
      pinned: true,
      wholeFile: true,
    });
  });

  it('is not raised when something the file depends on changed', () => {
    const before = program([
      mod('m', [func('f', [], [ret(num(1))], true)]),
      mod('a.spec', [
        imp('m', 'f'),
        test('follows f', [
          ex({
            t: 'cond',
            c: call(ref('f')),
            a: call(ref('boom'), str('truthy')),
            b: num(0),
          }),
        ]),
      ]),
    ]);
    const after = edited(
      before,
      (p) => void (items(p, 'm')[0] = func('f', [], [ret(num(0))], true)),
    );
    const second = runCached(after, runCached(before, new Map()).store);
    expect(compare(second.report, runFull(after))).toEqual([]);
    expect(second.store.get('a.spec')).toMatchObject({
      flaky: [],
      pinned: false,
    });
  });
});

describe('shadow and doctor: the checks that find what no rule sees', () => {
  const tick = call(ref('tick'));

  it('shadow finds a pass that does not repeat: the test is marked and its file pinned', () => {
    const p = program([
      mod('a.spec', [
        test('time bomb', [
          expectToBe({ t: 'cond', c: tick, a: num(1), b: num(0) }, num(0)),
        ]),
      ]),
    ]);
    const clock = { now: 0 };
    const first = runCached(p, new Map(), RULES, { clock });
    const checked = shadow(p, first.store, 10, RULES, { clock });
    expect(checked.mismatches).toEqual(['a.spec > "time bomb"']);
    expect(checked.store.get('a.spec')).toMatchObject({
      flaky: ['"time bomb"'],
      pinned: true,
    });
    expect(
      runCached(p, checked.store, RULES, { clock }).report.get('a.spec')!.ran,
    ).toEqual(['"time bomb"']);
  });

  it("shadow finds the stale pass that reading a function's source leaves behind, and the next run is right", () => {
    const before = program([
      mod('m', [func('f', [], [ret(num(1))], true)]),
      mod('a.spec', [
        imp('m', 'f'),
        test('reads the source', [
          expectToBe(
            call(ref('sourceOf'), ref('f')),
            str('(() => { return 1; })'),
          ),
        ]),
      ]),
    ]);
    const after = edited(
      before,
      (p) => void (items(p, 'm')[0] = func('f', [], [ret(num(2))], true)),
    );
    const stale = runCached(after, runCached(before, new Map()).store);
    expect(compare(stale.report, runFull(after))).toHaveLength(1);
    const checked = shadow(after, stale.store, 10);
    expect(checked.mismatches).toEqual(['a.spec > "reads the source"']);
    expect(
      compare(runCached(after, checked.store).report, runFull(after)),
    ).toEqual([]);
  });

  it('with a budget of one, every recorded result of a file is seen again within as many passes as the file has tests', () => {
    const p = program([
      mod(
        'a.spec',
        ['a', 'b', 'c'].map((name) => test(name, [expectToBe(num(1), num(1))])),
      ),
    ]);
    const clock = { now: 0 };
    let store = runCached(p, new Map(), RULES, { clock }).store;
    const seen = new Set<string>();
    for (let pass = 0; pass < 3; pass++) {
      const out = shadow(p, store, 1, RULES, { clock });
      expect(out.checked).toHaveLength(1);
      out.checked.forEach((id) => seen.add(id));
      store = out.store;
    }
    expect(seen.size).toBe(3);
  });

  it('doctor pins a file whose tests share state through a method call; after that an edit needs no assumption', () => {
    const before = program([
      mod('m', [func('f', [], [ret(num(1))], true)]),
      mod('a.spec', [
        imp('m', 'f'),
        test('first', [ex(regSet('seen', call(ref('f'))))]),
        test('second', [expectToBe(regGet('seen'), num(1))]),
      ]),
    ]);
    const after = edited(
      before,
      (p) => void (items(p, 'm')[0] = func('f', [], [ret(num(2))], true)),
    );
    expect(
      compare(
        runCached(after, runCached(before, new Map()).store).report,
        runFull(after),
      ),
    ).not.toEqual([]);
    const { store, notes } = doctor(before);
    expect(store.get('a.spec')).toMatchObject({
      pinned: true,
      wholeFile: true,
    });
    expect(notes).toEqual([
      'a.spec > "second": does not give its result when run alone',
    ]);
    expect(compare(runCached(after, store).report, runFull(after))).toEqual([]);
  });

  it('doctor marks a test that gives two results in two runs, and a stable test carries no mark', () => {
    const flaky = program([
      mod('a.spec', [
        test('depends on time', [expectToBe(tick, num(0))]),
        test('steady', [expectToBe(num(1), num(1))]),
      ]),
    ]);
    const { store, notes } = doctor(flaky);
    expect(store.get('a.spec')!.flaky).toEqual(['"depends on time"']);
    expect(notes).toEqual([
      'a.spec > "depends on time": two runs, two results',
    ]);
    expect(runCached(flaky, store).report.get('a.spec')!.ran).toEqual([
      '"depends on time"',
    ]);
  });
});

describe('the canary: a worker that keeps its modules from one spec file to the next', () => {
  const sharing = () => ({ worker: { files: 0 } });
  const feeding = (value: number) =>
    program([
      mod('m', [
        decl('n', num(0), { kind: 'let' }),
        func('put', ['v'], [ex(set(ref('n'), ref('v')))], true),
        func('read', [], [ret(ref('n'))], true),
      ]),
      mod('a.spec', [
        imp('m', 'put'),
        test('writes', [ex(call(ref('put'), num(value)))]),
      ]),
      mod('b.spec', [
        imp('m', 'read'),
        test('reads', [expectToBe(call(ref('read')), num(1))]),
      ]),
    ]);

  it('without the canary the cache reports a stale pass for the file that was fed by the other', () => {
    const rules = { ...RULES, canary: false };
    const first = runCached(feeding(1), new Map(), rules, sharing());
    const second = runCached(feeding(2), first.store, rules, sharing());
    expect(
      compare(second.report, runFull(feeding(2), rules, undefined, sharing())),
    ).toEqual([
      'b.spec > "reads": reported pass, truth fail(assert: expected 2 to be 1) (cached)',
    ]);
  });

  it('with the canary nothing is recorded and everything runs, until an invocation sees no sharing', () => {
    const first = runCached(feeding(1), new Map(), RULES, sharing());
    expect(first.distrust).toBe(true);
    expect(first.store.size).toBe(0);
    const second = runCached(feeding(2), first.store, RULES, {
      ...sharing(),
      distrust: first.distrust,
    });
    expect(
      compare(second.report, runFull(feeding(2), RULES, undefined, sharing())),
    ).toEqual([]);
    expect(second.distrust).toBe(true);
    const third = runCached(feeding(2), second.store, RULES, {
      distrust: second.distrust,
    });
    expect(third.distrust).toBe(false);
    expect(third.store.size).toBe(0);
    expect(
      runCached(feeding(2), third.store, RULES, { distrust: third.distrust })
        .store.size,
    ).toBe(2);
  });
});

describe('the toy runner against vitest: facts from the code map, pinned', () => {
  const log = (mark: string) => regSet('log', add(regGet('log'), str(mark)));
  const hook = (name: string, body: Stmt[]) =>
    stmt(call(ref(name), fn([], body)));
  const results = (p: Program) =>
    [...runFull(p).get('a.spec')!.tests].map(([id, r]) => `${id}: ${r.s}`);

  it('a describe body runs after the whole spec module, a parent before its children', () => {
    const p = program([
      mod('a.spec', [
        stmt(
          call(
            ref('describe'),
            str('a'),
            fn(
              [],
              [
                ex(log('A')),
                ex(
                  call(
                    ref('describe'),
                    str('inner'),
                    fn(
                      [],
                      [
                        ex(log('I')),
                        ex(call(ref('test'), str('t'), fn([], []))),
                      ],
                    ),
                  ),
                ),
                ex(log('a')),
              ],
            ),
          ),
        ),
        stmt(log('T')),
        hook('afterAll', [expectToBe(regGet('log'), str('undefinedTAaI'))]),
      ]),
    ]);
    expect(runFull(p).get('a.spec')!.fileError).toBeUndefined();
  });

  it('afterEach hooks run last registered first, and one that throws stops the rest', () => {
    const order = program([
      mod('a.spec', [
        hook('afterEach', [ex(log('1'))]),
        hook('afterEach', [ex(log('2'))]),
        test('t', []),
        hook('afterAll', [expectToBe(regGet('log'), str('undefined21'))]),
      ]),
    ]);
    expect(runFull(order).get('a.spec')!.fileError).toBeUndefined();
    const thrown = program([
      mod('a.spec', [
        hook('afterEach', [ex(log('1'))]),
        hook('afterEach', [ex(call(ref('boom'), str('cleanup')))]),
        test('t', []),
        hook('afterAll', [expectToBe(regGet('log'), { t: 'undef' })]),
      ]),
    ]);
    expect(runFull(thrown).get('a.spec')!.fileError).toBeUndefined();
    expect(results(thrown)).toEqual(['"t": fail']);
  });

  it('a failing beforeAll leaves its tests skipped, fails the file, and afterAll still runs', () => {
    const p = program([
      mod('a.spec', [
        hook('beforeAll', [ex(call(ref('boom'), str('setup')))]),
        hook('afterAll', [ex(log('after'))]),
        test('t', []),
        test('u', []),
      ]),
    ]);
    expect(results(p)).toEqual(['"t": skip', '"u": skip']);
    expect(runFull(p).get('a.spec')!.fileError).toBe('beforeAll: "setup"');
  });

  it('a hook registered while tests run is dropped without an error', () => {
    const p = program([
      mod('a.spec', [
        test('registers late', [
          ex(
            call(
              ref('beforeEach'),
              fn([], [ex(call(ref('boom'), str('late')))]),
            ),
          ),
        ]),
        test('next', []),
      ]),
    ]);
    expect(results(p)).toEqual(['"registers late": pass', '"next": pass']);
  });

  it('a test marked to fail that passes is a plain error, and one that times out is a pass that is not kept', () => {
    const p = program([
      mod('a.spec', [
        func('spin', [], [ret(call(ref('spin')))]),
        test('passes', [], 'fails'),
        test('spins', [ex(call(ref('spin')))], 'fails'),
      ]),
    ]);
    const first = runCached(p, new Map());
    expect([...first.report.get('a.spec')!.tests.values()]).toEqual([
      { s: 'fail', kind: 'error', msg: 'Expect test to fail' },
      { s: 'pass' },
    ]);
    expect(runCached(p, first.store).report.get('a.spec')!.ran).toEqual([
      '"passes"',
      '"spins"',
    ]);
  });

  it("an import read before its module finished gives undefined; the module's own early read throws unless bundled", () => {
    const cycle = (platform: 'vitest' | 'bundled') =>
      program(
        [
          mod('a', [
            imp('b', 'fromB'),
            decl('early', ref('late'), { exported: true }),
            decl('late', num(1)),
          ]),
          mod('b', [
            imp('a', 'early'),
            decl('fromB', ref('early'), { exported: true }),
          ]),
          mod('a.spec', [
            imp('b', 'fromB'),
            test('reads', [expectToBe(ref('fromB'), { t: 'undef' })]),
          ]),
        ],
        { platform },
      );
    expect(runFull(cycle('vitest')).get('a.spec')!.fileError).toBe(
      'late is not initialized',
    );
    expect(runFull(cycle('bundled')).get('a.spec')!.fileError).toBeUndefined();
    expect([
      ...runFull(cycle('bundled')).get('a.spec')!.tests.values(),
    ]).toEqual([{ s: 'pass' }]);
  });

  it('a missing named import is undefined under vitest and fails the build when bundled', () => {
    const p = (platform: 'vitest' | 'bundled') =>
      program(
        [
          mod('m', []),
          mod('a.spec', [
            imp('m', 'gone'),
            test('reads', [expectToBe(ref('gone'), { t: 'undef' })]),
          ]),
        ],
        { platform },
      );
    expect([...runFull(p('vitest')).get('a.spec')!.tests.values()]).toEqual([
      { s: 'pass' },
    ]);
    expect(runFull(p('bundled')).get('a.spec')!.fileError).toBe(
      'the build failed',
    );
  });

  it('a name two export stars provide: the first wins under vitest, nobody wins when bundled', () => {
    const p = (platform: 'vitest' | 'bundled') =>
      program(
        [
          mod('one', [decl('n', num(1), { exported: true })]),
          mod('two', [decl('n', num(2), { exported: true })]),
          mod('top', [
            item({ t: 'exportAll', from: 'one' }),
            item({ t: 'exportAll', from: 'two' }),
          ]),
          mod('a.spec', [
            item({ t: 'importNs', from: 'top', local: 'ns' }),
            test('reads', [
              expectToBe(add(get(ref('ns'), 'n'), str('')), str('1')),
            ]),
          ]),
        ],
        { platform },
      );
    expect([...runFull(p('vitest')).get('a.spec')!.tests.values()]).toEqual([
      { s: 'pass' },
    ]);
    expect(
      [...runFull(p('bundled')).get('a.spec')!.tests.values()][0],
    ).toMatchObject({ s: 'fail' });
  });

  it("skipping tests one by one keeps every suite hook running; skipping whole suites lets a test miss another suite's beforeAll", () => {
    const p = (value: number) =>
      program([
        mod('m', [func('f', [], [ret(num(value))], true)]),
        mod('a.spec', [
          imp('m', 'f'),
          stmt(
            call(
              ref('describe'),
              str('writer'),
              fn(
                [],
                [
                  ex(call(ref('beforeAll'), fn([], [ex(regSet('k', num(1)))]))),
                  ex(call(ref('test'), str('inside'), fn([], []))),
                ],
              ),
            ),
          ),
          test('outside', [
            expectToBe(
              add(regGet('k'), call(ref('f'))),
              add(num(1), call(ref('f'))),
            ),
          ]),
        ]),
      ]);
    const partial = (mode: Rules['partial']) => {
      const rules = { ...RULES, partial: mode };
      const second = runCached(
        p(2),
        runCached(p(1), new Map(), rules).store,
        rules,
      );
      return {
        diffs: compare(second.report, runFull(p(2), rules)),
        ran: second.report.get('a.spec')!.ran,
        pinned: second.store.get('a.spec')!.pinned,
      };
    };
    expect(partial('tests')).toEqual({
      diffs: [],
      ran: ['"outside"'],
      pinned: false,
    });
    expect(partial('suites').diffs).toEqual([
      'a.spec > "outside": reported fail(assert: expected NaN to be 3), truth pass (ran)',
    ]);
  });
});

describe('changes no test covers, and the key that lets a hook be skipped', () => {
  const base = () =>
    program([
      mod('m', [
        func('used', [], [ret(num(1))], true),
        func('unused', [], [ret(num(1))], true),
        decl('idle', num(1)),
      ]),
      mod('orphan', [stmt(regSet('k', num(1)))]),
      mod('a.spec', [
        imp('m', 'used'),
        test('calls', [expectToBe(call(ref('used')), num(1))]),
      ]),
    ]);

  it('names an edited function that no test runs, a declaration nothing reaches and a module no spec file loads', () => {
    const before = base();
    const after = edited(before, (p) => {
      items(p, 'm')[1] = func('unused', [], [ret(num(2))], true);
      items(p, 'm')[2] = decl('idle', num(2));
      items(p, 'orphan')[0] = stmt(regSet('k', num(2)));
    });
    const { store } = runCached(before, new Map());
    expect(uncovered(new Tree(before), new Tree(after), store)).toEqual([
      'decl:m#idle',
      'fn:m#unused',
      'statements:orphan',
    ]);
    expect(run(before, after)).toMatchObject({ diffs: [], ran: [] });
  });

  it('does not name an edit that a test depends on', () => {
    const before = base();
    const after = edited(
      before,
      (p) => void (items(p, 'm')[0] = func('used', [], [ret(num(2))], true)),
    );
    expect(
      uncovered(
        new Tree(before),
        new Tree(after),
        runCached(before, new Map()).store,
      ),
    ).toEqual([]);
  });

  it('keeps the project key through a comment and an erased type, and changes it on any unit, file or package', () => {
    const before = program(
      [
        mod('m', [
          func('f', ['a'], [ret({ t: 'macro', file: 'v.txt' })], true),
        ]),
      ],
      {
        files: { 'v.txt': '1', 'other.txt': '1' },
        packages: { lib: { version: '1.0.0', exports: {}, deps: [] } },
      },
    );
    const key = (p: Program) => new Tree(p).projectKey();
    const inert = edited(before, (p) => {
      items(p, 'm')[0]!.prose = 'a note';
      (
        items(p, 'm')[0] as { fn: { params: { type?: string }[] } }
      ).fn.params[0]!.type = 'number';
      p.files['other.txt'] = '2';
    });
    expect(key(inert)).toBe(key(before));
    expect(
      key(
        edited(
          before,
          (p) =>
            void (items(p, 'm')[0] = func('f', ['a'], [ret(num(1))], true)),
        ),
      ),
    ).not.toBe(key(before));
    expect(key(edited(before, (p) => void (p.files['v.txt'] = '2')))).not.toBe(
      key(before),
    );
    expect(
      key(edited(before, (p) => void (p.packages['lib']!.version = '1.0.1'))),
    ).not.toBe(key(before));
    expect(
      key(edited(before, (p) => void (p.modules['m']!.broken = true))),
    ).not.toBe(key(before));
  });
});

describe('boundaries: what the claim does not cover, pinned', () => {
  it('a function whose source is read without running it: the cache reports a stale pass', () => {
    const before = program([
      mod('m', [func('f', [], [ret(num(1))], true)]),
      mod('a.spec', [
        imp('m', 'f'),
        test('reads the source', [
          expectToBe(
            call(ref('sourceOf'), ref('f')),
            str('(() => { return 1; })'),
          ),
        ]),
      ]),
    ]);
    const after = edited(
      before,
      (p) => void (items(p, 'm')[0] = func('f', [], [ret(num(2))], true)),
    );
    expect(run(before, after).diffs).toHaveLength(1);
  });

  it('state shared through a method call: invisible to the group rule, found by running each test alone', () => {
    const p = program([
      mod('a.spec', [
        test('first', [ex(regSet('seen', num(1)))]),
        test('second', [expectToBe(regGet('seen'), num(1))]),
      ]),
    ]);
    const { store } = runCached(p, new Map());
    expect(store.get('a.spec')!.groups).toEqual([]);
    expect(isolated(p, store)).toBe(false);
  });

  it('an afterAll that needs every test to have run: found by running each test alone, not by any order', () => {
    const p = program([
      mod('a.spec', [
        test('a', [ex(regSet('a', num(1)))]),
        test('b', [ex(regSet('b', num(1)))]),
        stmt(
          call(
            ref('afterAll'),
            fn([], [expectToBe(add(regGet('a'), regGet('b')), num(2))]),
          ),
        ),
      ]),
    ]);
    const { store } = runCached(p, new Map());
    expect(isolated(p, store)).toBe(false);
  });

  it('an afterAll that reads what a test wrote, in a suite whose beforeAll reset it first', () => {
    const p = program([
      mod('a.spec', [
        decl('last', num(0), { kind: 'let' }),
        stmt(call(ref('beforeAll'), fn([], [ex(set(ref('last'), num(0)))]))),
        stmt(call(ref('afterAll'), fn([], [expectToBe(ref('last'), num(2))]))),
        test('quiet', []),
        test('writes', [ex(set(ref('last'), num(2)))]),
      ]),
    ]);
    const { store } = runCached(p, new Map());
    expect(store.get('a.spec')).toMatchObject({
      uncacheable: false,
      wholeFile: true,
    });
    expect(isolated(p, store)).toBe(true);
  });

  it('a partial run that raises an error outside a test pins the file to whole-file mode', () => {
    const before = program([
      mod('m', [func('f', [], [ret(num(1))], true)]),
      mod('a.spec', [
        imp('m', 'f'),
        test('a', [ex(regSet('a', call(ref('f'))))]),
        test('b', [ex(regSet('b', num(1)))]),
        stmt(
          call(
            ref('afterAll'),
            fn([], [expectToBe(add(regGet('a'), regGet('b')), num(2))]),
          ),
        ),
      ]),
    ]);
    const after = edited(
      before,
      (p) =>
        void (items(p, 'm')[0] = func(
          'f',
          [],
          [local('one', num(1)), ret(ref('one'))],
          true,
        )),
    );
    const { diffs, ran, second } = run(before, after);
    expect(diffs).toEqual([]);
    expect(ran).toEqual(['"a"', '"b"']);
    expect(second.store.get('a.spec')).toMatchObject({
      pinned: true,
      wholeFile: true,
    });
  });

  it('the same afterAll over a let: the hook rule makes the file run as a whole', () => {
    const p = program([
      mod('a.spec', [
        decl('seen', num(0), { kind: 'let' }),
        test('a', [ex(set(ref('seen'), add(ref('seen'), num(1))))]),
        test('b', [ex(set(ref('seen'), add(ref('seen'), num(1))))]),
        stmt(call(ref('afterAll'), fn([], [expectToBe(ref('seen'), num(2))]))),
      ]),
    ]);
    const { store } = runCached(p, new Map());
    expect(store.get('a.spec')).toMatchObject({
      uncacheable: false,
      wholeFile: true,
    });
    expect(isolated(p, store)).toBe(true);
  });
});
