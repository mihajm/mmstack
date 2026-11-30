/**
 * Facts about the runner and the loader that were first measured by hand,
 * each as a small program held to vitest itself, and to node and bun where
 * the fact is the language's. Random programs do not tell these apart: with
 * a fact turned around in the reference runner on purpose, the random
 * comparison still agreed. Every expected value here is the one the
 * reference runner observed, so a fact it has wrong fails under the real
 * thing.
 */
import { describe, expect, it } from 'vitest';
import {
  add,
  call,
  cls,
  decl,
  ex,
  expectToBe,
  fn,
  func,
  get,
  imp,
  item,
  local,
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
  showProgram,
  stmt,
  str,
  test,
  type Expr,
  type Item,
  type Program,
} from './lang';
import {
  bun,
  comparable,
  comparableWithVitest,
  differences,
  runBun,
  runReal,
  runVitest,
} from './real';
import { settle } from './truth';

let holes = 100_000;
/** An expectation left open: the reference runner's own value is written in. */
const seen = (actual: Expr) => expectToBe(actual, { t: 'hole', id: holes++ });
const undef: Expr = { t: 'undef' };
const boom = (msg: string) => call(ref('boom'), str(msg));
const say = (what: string) => call(ref('note'), str(what));
const note: Item[] = [
  decl('order', str(''), { kind: 'let' }),
  func(
    'note',
    ['what'],
    [ex(set(ref('order'), add(ref('order'), ref('what')))), ret(num(1))],
  ),
];
const hook = (name: string, body: Expr[], undo?: Expr[]): Item =>
  stmt(
    call(
      ref(name),
      fn(
        [],
        [
          ...body.map((e) => ex(e)),
          ...(undo
            ? [
                ret(
                  fn(
                    [],
                    undo.map((e) => ex(e)),
                  ),
                ),
              ]
            : []),
        ],
      ),
    ),
  );
const suite = (name: string, items: Item[]): Item =>
  stmt(
    call(
      ref('describe'),
      str(name),
      fn(
        [],
        items.map((i) => ex((i as Item & { t: 'stmt' }).e)),
      ),
    ),
  );
const inside = (i: Item) => ex((i as Item & { t: 'stmt' }).e);
const spec = (items: Item[], others: Parameters<typeof program>[0] = []) =>
  program([...others, mod('a.spec', items)]);
const order = (name: string) => test(name, [seen(ref('order'))]);

const FACTS: Record<string, Program> = {
  'cleanups run after the after-hooks, last one first': spec([
    ...note,
    hook('beforeEach', [say('A')], [say('a')]),
    hook('beforeEach', [say('B')], [say('b')]),
    hook('afterEach', [say('X')]),
    hook('afterEach', [say('Y')]),
    test('t', [ex(say('t'))]),
    order('second'),
  ]),
  // The failing hook fails every test it runs after, so the order is read
  // by a test outside the suite.
  'a failing after-hook leaves the cleanups uncalled': spec([
    ...note,
    suite('s', [
      hook('beforeEach', [say('A')], [say('a')]),
      hook('afterEach', [say('X'), boom('after')]),
      hook('afterEach', [say('Y')]),
      test('t', [ex(say('t'))]),
    ]),
    order('after'),
  ]),
  'a failing cleanup leaves the ones still to come uncalled and fails the test':
    spec([
      ...note,
      suite('s', [
        hook('beforeEach', [say('A')], [say('a')]),
        hook('beforeEach', [say('B')], [say('b'), boom('undo')]),
        hook('beforeEach', [say('C')], [say('c')]),
        test('t', [ex(say('t'))]),
      ]),
      order('after'),
    ]),
  'a failing before-hook: the after-hooks and the cleanups so far still run':
    spec([
      ...note,
      hook('beforeEach', [say('A')], [say('a')]),
      hook('beforeEach', [say('B'), boom('before')]),
      hook('beforeEach', [say('C')], [say('c')]),
      hook('afterEach', [say('X')]),
      test('t', [ex(say('t'))]),
      order('second'),
    ]),
  'a cleanup runs after a failing test too; what is no function is dropped; an after-hook returns nothing of use':
    spec([
      ...note,
      stmt(call(ref('beforeEach'), fn([], [ret(num(5))]))),
      stmt(call(ref('beforeEach'), fn([], [ret(str('x'))]))),
      hook('beforeEach', [say('A')], [say('a')]),
      hook('afterEach', [say('X')], [say('never')]),
      test('t', [ex(say('t')), expectToBe(num(1), num(2))]),
      order('second'),
    ]),
  'beforeAll cleanups run after the afterAll hooks, last one first': spec([
    ...note,
    suite('s', [
      hook('beforeAll', [say('A')], [say('a')]),
      hook('beforeAll', [say('B')], [say('b')]),
      hook('afterAll', [say('X')]),
      hook('afterAll', [say('Y')]),
      test('t', [ex(say('t'))]),
    ]),
    order('after'),
  ]),
  'a failing beforeAll cleanup is an error of the file and stops the others':
    spec([
      ...note,
      suite('s', [
        hook('beforeAll', [say('A')], [say('a')]),
        hook('beforeAll', [say('B')], [say('b'), boom('undo')]),
        test('t', [ex(say('t'))]),
      ]),
      order('after'),
    ]),
  'a failing afterAll hook leaves the beforeAll cleanups uncalled': spec([
    ...note,
    suite('s', [
      hook('beforeAll', [say('A')], [say('a')]),
      hook('afterAll', [say('X'), boom('after')]),
      test('t', [ex(say('t'))]),
    ]),
    order('after'),
  ]),
  'a failing beforeAll: the afterAll hooks and the cleanups so far still run':
    spec([
      ...note,
      suite('s', [
        hook('beforeAll', [say('A')], [say('a')]),
        hook('beforeAll', [say('B'), boom('before')]),
        hook('afterAll', [say('X')]),
        test('t', [ex(say('t'))]),
      ]),
      order('after'),
    ]),
  'a class that extends nothing sets its fields before its constructor binds its parameters':
    spec([
      decl('n', num(0), { kind: 'let' }),
      cls(
        'C',
        {
          fields: [{ key: 'x', value: set(ref('n'), num(1)) }],
          ctor: fn(
            [{ name: 'p', def: ref('n') }],
            [ex(set(get(self, 'p'), ref('p')))],
          ),
        },
        false,
      ),
      test('t', [seen(get(make(ref('C')), 'p'))]),
    ]),
  'a derived constructor: parameters, the class above, fields, body; no `this` before the class above':
    spec([
      ...note,
      cls('B', { ctor: fn([], [ex(say('b'))]) }, false),
      cls(
        'D',
        {
          base: 'B',
          fields: [{ key: 'f', value: say('f') }],
          ctor: fn([{ name: 'p', def: say('d') }], [ex(say('c'))]),
        },
        false,
      ),
      cls('E', { base: 'B', ctor: fn([{ name: 'p', def: self }], []) }, false),
      test('order', [ex(make(ref('D'))), seen(ref('order'))]),
      test('this too early', [ex(make(ref('E')))]),
      test('this not read', [ex(make(ref('E'), num(1)))]),
    ]),
  'both sides of a sum are worked out before either is made a primitive': spec([
    decl('n', num(0), { kind: 'let' }),
    decl('a', obj({ valueOf: fn([], [ret(ref('n'))]) })),
    test('t', [seen(add(ref('a'), set(ref('n'), num(1))))]),
  ]),
  'a method named each on an ordinary object is an ordinary call': spec([
    decl('o', obj({ each: fn([], [ret(fn([], [ret(num(1))]))]) })),
    test('t', [seen(call(call(get(ref('o'), 'each'), obj({}))))]),
  ]),
  '`export { z } from` reads the source object each time it is read': spec(
    [
      item({ t: 'importNs', from: 'lib', local: 'ns' }),
      imp('barrel', 'z'),
      test('before', [seen(ref('z'))]),
      test('write', [ex(set(get(ref('ns'), 'z'), num(1)))]),
      test('after', [seen(ref('z'))]),
    ],
    [
      mod('lib', []),
      mod('barrel', [
        item({ t: 'reexport', from: 'lib', imported: 'z', exported: 'z' }),
      ]),
    ],
  ),
  'of two `export *` the first that has the name wins, a property code put there included':
    spec(
      [
        item({ t: 'importNs', from: 'lib', local: 'ns' }),
        item({ t: 'importNs', from: 'barrel', local: 'b' }),
        imp('barrel', 'z'),
        test('before', [seen(ref('z')), seen(call(ref('keys'), ref('b')))]),
        test('write', [ex(set(get(ref('ns'), 'z'), num(1)))]),
        test('after', [seen(ref('z'))]),
      ],
      [
        mod('lib', []),
        mod('early', [
          item({ t: 'importNs', from: 'lib', local: 'ns' }),
          stmt(set(get(ref('ns'), 'z'), undef)),
        ]),
        mod('other', [
          decl('z', str('other'), { exported: true }),
          decl('y', str('y'), { exported: true }),
        ]),
        mod('barrel', [
          item({ t: 'importFx', from: 'early' }),
          item({ t: 'exportAll', from: 'lib' }),
          item({ t: 'exportAll', from: 'other' }),
        ]),
      ],
    ),
  '`export *` hands on no `default` and nothing put there after the import was done':
    spec(
      [
        item({ t: 'importNs', from: 'barrel', local: 'b' }),
        item({ t: 'importNs', from: 'lib', local: 'ns' }),
        test('t', [
          seen(get(ref('b'), 'default')),
          seen(get(ref('b'), 'q')),
          ex(set(get(ref('ns'), 'late'), num(3))),
          seen(get(ref('b'), 'late')),
          seen(call(ref('keys'), ref('b'))),
          seen(call(ref('keys'), ref('ns'))),
        ]),
      ],
      [
        mod('lib', [decl('own', num(0), { exported: true })]),
        mod('early', [
          item({ t: 'importNs', from: 'lib', local: 'ns' }),
          stmt(set(get(ref('ns'), 'default'), num(1))),
          stmt(set(get(ref('ns'), 'q'), num(2))),
        ]),
        mod('barrel', [
          item({ t: 'importFx', from: 'early' }),
          item({ t: 'exportAll', from: 'lib' }),
        ]),
      ],
    ),
  'a getter on a module object cannot be written over; a property put there can':
    spec(
      [
        item({ t: 'importNs', from: 'lib', local: 'ns' }),
        item({ t: 'importNs', from: 'barrel', local: 'b' }),
        test('own export', [ex(set(get(ref('ns'), 'a'), num(5)))]),
        test('named re-export', [ex(set(get(ref('b'), 'r'), num(5)))]),
        test('through a star', [ex(set(get(ref('b'), 'a'), num(5)))]),
        test('put there', [
          ex(set(get(ref('ns'), 'z'), num(1))),
          ex(set(get(ref('ns'), 'z'), num(2))),
          seen(get(ref('ns'), 'z')),
        ]),
      ],
      [
        mod('lib', [decl('a', num(1), { exported: true })]),
        mod('barrel', [
          item({ t: 'reexport', from: 'lib', imported: 'a', exported: 'r' }),
          item({ t: 'exportAll', from: 'lib' }),
        ]),
      ],
    ),
  'a package keeps a real namespace: nothing can be put on it, its keys are sorted, a missing name is undefined':
    {
      ...spec(
        [
          item({ t: 'importNs', from: `${PKG}p0`, local: 'pkg' }),
          item({ t: 'importNs', from: 'barrel', local: 'b' }),
          imp(`${PKG}p0`, 'z'),
          test('write', [ex(set(get(ref('pkg'), 'z'), num(5)))]),
          test('read', [
            seen(ref('z')),
            seen(get(ref('pkg'), 'z')),
            seen(call(ref('keys'), ref('pkg'))),
            seen(call(ref('keys'), ref('b'))),
          ]),
        ],
        [
          mod('barrel', [
            item({ t: 'exportAll', from: `${PKG}p0` }),
            decl('own', num(0), { exported: true }),
          ]),
        ],
      ),
      packages: { p0: { version: '1', deps: [], exports: { v: 1, b: 2 } } },
    },
};

/** `e`, after a note that it was reached. */
const then = (what: string, e: Expr): Expr => ({
  t: 'cond',
  c: say(what),
  a: e,
  b: e,
});
const at = (of: Expr, key: Expr): Expr => ({ t: 'idx', of, key });
/** A test, and one after it that reads what order things happened in, also when the first one threw. */
const ordered = (name: string, e: Expr): Item[] => [
  test(name, [ex(e)]),
  test(`${name}: order`, [
    local('was', ref('order')),
    ex(set(ref('order'), str(''))),
    seen(ref('was')),
  ]),
];
const noting = (what: string, method: string, result: Expr) =>
  obj({ [method]: fn([], [ex(say(what)), ret(result)]) });

FACTS['the order in which JavaScript works things out'] = spec([
  ...note,
  decl('u', undef),
  decl('n', num(5)),
  decl('o', obj({ a: num(1) })),
  decl('key', noting('K', 'toString', str('a'))),
  decl('bad', obj({ toString: fn([], [ex(say('K')), ex(boom('key'))]) })),
  decl('f', obj({ a: fn([], [ret(num(1))]) })),
  decl('left', noting('A', 'valueOf', num(1))),
  decl('right', noting('B', 'valueOf', num(1))),
  decl('text', noting('S', 'toString', str('x'))),
  decl('byNumber', obj({ '1': str('one'), '0': str('zero'), NaN: str('nan') })),
  func(
    'defaults',
    [
      { name: 'a', def: say('a') },
      { name: 'p', pattern: ['b'], def: then('b', obj({ b: num(2) })) },
      { name: 'c', def: say('c') },
    ],
    [ret(add(add(ref('a'), ref('b')), ref('c')))],
  ),
  ...ordered(
    'a computed key is made a string after the value is worked out',
    set(at(then('o', ref('o')), then('e', ref('key'))), say('v')),
  ),
  ...ordered(
    'reading: the object, the key, then its string',
    at(then('o', ref('o')), then('e', ref('key'))),
  ),
  ...ordered(
    'setting a member of undefined works the value out first',
    set(get(ref('u'), 'x'), say('v')),
  ),
  ...ordered(
    'reading a computed member of undefined neither',
    at(ref('u'), then('e', ref('key'))),
  ),
  ...ordered(
    'a key that throws when made a string throws after the value',
    set(at(ref('o'), ref('bad')), say('v')),
  ),
  ...ordered(
    'setting a computed member of a number asks the key first, then fails',
    set(at(ref('n'), then('e', ref('key'))), say('v')),
  ),
  ...ordered(
    'calling a method of undefined throws before the arguments',
    call(get(ref('u'), 'm'), say('a')),
  ),
  ...ordered(
    'calling what is no function works the arguments out first',
    call(ref('n'), say('a')),
  ),
  ...ordered(
    'a computed method call: the object, the key, its string, the arguments',
    call(at(then('o', ref('f')), then('e', ref('key'))), say('x')),
  ),
  ...ordered(
    'new on what is no class works the arguments out first',
    make(then('c', ref('n')), say('a')),
  ),
  ...ordered(
    'a sum: left, right, then each made a primitive in that order',
    add(then('l', ref('left')), then('r', ref('right'))),
  ),
  ...ordered(
    'an object literal, in the order written',
    obj({ a: say('a'), b: say('b') }),
  ),
  ...ordered(
    'parameter defaults left to right, a pattern taken apart in its turn',
    call(ref('defaults')),
  ),
  test('values', [
    seen(add(ref('text'), num(1))),
    seen(at(ref('byNumber'), num(1))),
    seen(at(ref('byNumber'), num(-0))),
    seen(at(ref('byNumber'), add(undef, num(0)))),
    seen(at(ref('byNumber'), undef)),
    seen(call(ref('defaults'))),
  ]),
]);

const early = (reads: Item[]) =>
  spec(
    [
      item({ t: 'importNs', from: 'a', local: 'a' }),
      item({ t: 'importNs', from: 'b', local: 'b' }),
      test('t', [
        seen(get(ref('b'), 'seen')),
        seen(get(ref('a'), 'x')),
        seen(call(ref('keys'), ref('a'))),
        seen(call(ref('keys'), ref('b'))),
      ]),
    ],
    [
      mod('a', [
        item({ t: 'importFx', from: 'b' }),
        decl('x', num(1), { exported: true }),
        func('late', [], [ret(num(2))], true),
      ]),
      mod('b', [item({ t: 'importNs', from: 'a', local: 'a' }), ...reads]),
    ],
  );
FACTS['in a cycle, a name read off a module object before its binding is set'] =
  early([decl('seen', get(ref('a'), 'x'), { exported: true })]);
FACTS['in a cycle, a named import read before its binding is set'] = early([
  imp('a', 'x'),
  decl('seen', ref('x'), { exported: true }),
]);
FACTS['in a cycle, the keys of a module object that is still loading'] = early([
  decl('seen', call(ref('keys'), ref('a')), { exported: true }),
]);
FACTS['in a cycle, a hoisted function of a module that is still loading'] =
  early([decl('seen', call(get(ref('a'), 'late')), { exported: true })]);
FACTS['in a cycle, a property put on a module object that is still loading'] =
  early([
    stmt(set(get(ref('a'), 'z'), num(7))),
    decl('seen', get(ref('a'), 'z'), { exported: true }),
  ]);
FACTS['in a cycle, a write over the getter of a module that is still loading'] =
  early([
    stmt(set(get(ref('a'), 'x'), num(7))),
    decl('seen', num(0), { exported: true }),
  ]);

const named = (name: string, value: string) =>
  cls(
    name,
    {
      methods: [{ key: 'm', fn: fn([], [ret(str(value))]) }],
      statics: [{ key: 's', value: str(`${value}s`) }],
      fields: [{ key: 'f', value: str(`${value}f`) }],
    },
    false,
  );
const throws = (name: string, e: Expr) => test(name, [ex(e)]);

FACTS['classes as JavaScript has them'] = spec([
  named('B', 'B'),
  cls('D', { base: 'B' }, false),
  named('X', 'X'),
  stmt(set(ref('B'), ref('X'))),
  test('a class keeps the class it extended when it was defined', [
    seen(call(get(make(ref('D')), 'm'))),
    seen(get(ref('D'), 's')),
    seen(get(make(ref('D')), 'f')),
  ]),
  cls(
    'C',
    {
      methods: [
        { key: 'm', fn: fn([], [ret(get(ref('C'), 'name'))]) },
        { key: 'w', fn: fn([], [ex(set(ref('C'), num(1)))]) },
        { key: 'x', fn: fn([], [ret(num(1))]), getter: true },
      ],
      statics: [
        { key: 'a', value: get(ref('C'), 'name') },
        { key: 'b', value: self },
        { key: 'f', value: fn([], [ret(self)], 'f') },
      ],
      ctor: fn(['p'], []),
    },
    false,
  ),
  decl('c', make(ref('C'))),
  decl('kept', ref('C')),
  test('inside a class its name is a constant of its own', [
    ex(set(ref('C'), num(1))),
    seen(call(get(ref('c'), 'm'))),
    ex(set(ref('C'), ref('kept'))),
  ]),
  throws('and cannot be assigned from inside', call(get(ref('c'), 'w'))),
  test('a static sees the class, by name and as this', [
    seen(get(ref('kept'), 'a')),
    seen(get(get(ref('kept'), 'b'), 'name')),
  ]),
  test('a call through a class passes the class as this', [
    seen(get(call(get(ref('kept'), 'f')), 'name')),
  ]),
  test('a method is one function', [
    expectToBe(get(ref('c'), 'm'), get(make(ref('kept')), 'm')),
    ex(set(get(get(ref('c'), 'm'), 'mark'), num(7))),
    seen(get(get(make(ref('kept')), 'm'), 'mark')),
  ]),
  throws('a class name cannot be set', set(get(ref('kept'), 'name'), str('x'))),
  throws('nor its length', set(get(ref('kept'), 'length'), num(9))),
  throws('nor its prototype', set(get(ref('kept'), 'prototype'), num(9))),
  throws(
    'a getter without a setter cannot be assigned',
    set(get(ref('c'), 'x'), num(2)),
  ),
  cls('S', { statics: [{ key: 'name', value: str('own') }] }, false),
  test('a static named name can be set', [
    ex(set(get(ref('S'), 'name'), str('new'))),
    seen(get(ref('S'), 'name')),
  ]),
]);

FACTS['functions and conversions as JavaScript has them'] = {
  ...spec(
    [
      item({ t: 'importNs', from: 'lib', local: 'ns' }),
      func('g', [], []),
      stmt(set(get(ref('g'), 'h'), fn([], [ret(self)], 'h'))),
      stmt(set(get(ref('g'), 'valueOf'), fn([], [ret(num(5))]))),
      cls(
        'V',
        { statics: [{ key: 'valueOf', value: fn([], [ret(num(7))]) }] },
        false,
      ),
      decl('self2', fn([], [ret(get(ref('me'), 'name'))], 'me')),
      decl('path', obj({ toString: fn([], [ret(str('data/a.txt'))]) })),
      decl('a', obj({ toString: fn([], [ret(str('a'))]) })),
      decl('o', obj({ b: num(1) })),
      test('a call through a function or a module object passes it as this', [
        seen(get(call(get(ref('g'), 'h')), 'name')),
        expectToBe(call(get(ref('ns'), 'f')), ref('ns')),
      ]),
      test('a function and a class convert through a method of their own', [
        seen(add(ref('g'), num(1))),
        seen(add(ref('V'), num(1))),
      ]),
      test('a named function expression sees its own name', [
        seen(call(ref('self2'))),
      ]),
      test('builtins that take a text ask an object for its string', [
        seen(call(ref('exists'), ref('path'))),
        seen(call(ref('readFile'), ref('path'))),
        ex(call(get(ref('reg'), 'set'), ref('a'), num(1))),
        seen(call(get(ref('reg'), 'get'), str('a'))),
        ex(call(get(ref('reg'), 'set'), num(1), num(2))),
        seen(call(get(ref('reg'), 'get'), str('1'))),
      ]),
      test('keys list whole numbers first', [
        ex(set(at(ref('o'), str('1')), num(2))),
        ex(set(at(ref('o'), str('0')), num(3))),
        seen(call(ref('keys'), ref('o'))),
      ]),
      test('the names JavaScript has', [
        seen(ref('undefined')),
        seen(add(ref('NaN'), num(1))),
        seen(add(ref('Infinity'), num(1))),
      ]),
    ],
    [mod('lib', [func('f', [], [ret(self)], true)])],
  ),
  files: { 'data/a.txt': 'x' },
};

for (const [name, items] of Object.entries({
  'a local declared twice': [
    test('t', [local('a', num(1)), local('a', num(2))]),
  ],
  'a local with the name of a parameter': [
    func('g', ['a'], [local('a', num(1)), ret(ref('a'))]),
    test('t', []),
  ],
  'a parameter twice': [func('g', ['a', 'a'], [ret(ref('a'))]), test('t', [])],
  'a binding named arguments': [decl('arguments', num(1)), test('t', [])],
}))
  FACTS[`does not parse: ${name}`] = spec(items);

const lib = (items: Item[] = []) => mod('lib', items);
FACTS['a loop of named re-exports reads undefined'] = spec(
  [imp('a', 'x'), test('t', [seen(ref('x'))])],
  [
    mod('a', [
      item({ t: 'reexport', from: 'b', imported: 'x', exported: 'x' }),
    ]),
    mod('b', [
      item({ t: 'reexport', from: 'a', imported: 'x', exported: 'x' }),
    ]),
  ],
);
FACTS['an assignment to an imported name is a write on the source object'] =
  spec(
    [
      imp('lib', 'z'),
      imp('lib', 'a'),
      item({ t: 'importNs', from: 'lib', local: 'ns' }),
      test('a name the source lacks', [
        ex(set(ref('z'), num(5))),
        seen(get(ref('ns'), 'z')),
        seen(ref('z')),
        ex(set(ref('z'), num(6))),
        seen(ref('z')),
      ]),
      throws('a real export', set(ref('a'), num(1))),
      test('and it stays what it was', [seen(ref('a'))]),
    ],
    [lib([decl('a', num(0), { exported: true })])],
  );
FACTS[
  'the keys of a module object list whole numbers first; a toString put on it is used'
] = spec(
  [
    item({ t: 'importNs', from: 'lib', local: 'ns' }),
    test('keys', [
      ex(set(at(ref('ns'), str('1')), num(2))),
      seen(call(ref('keys'), ref('ns'))),
    ]),
    test('conversion', [
      ex(set(get(ref('ns'), 'toString'), fn([], [ret(str('x'))]))),
      seen(add(ref('ns'), str(''))),
    ]),
  ],
  [lib([decl('b', num(0), { exported: true })])],
);
FACTS['a hook that is handed no function fails the file'] = spec([
  stmt(call(ref('beforeEach'), num(5))),
  test('t', []),
]);
FACTS['one context for a test and the hooks around it'] = spec([
  decl('got', undef, { kind: 'let' }),
  stmt(
    call(
      ref('beforeEach'),
      fn(
        ['c'],
        [
          ex(set(get(ref('c'), 'x'), num(1))),
          ex(set(get(ref('c'), 'y'), num(0))),
        ],
      ),
    ),
  ),
  stmt(
    call(
      ref('afterEach'),
      fn(['c'], [ex(set(ref('got'), get(ref('c'), 'y')))]),
    ),
  ),
  stmt(
    call(
      ref('test'),
      str('t'),
      fn(
        ['c'],
        [seen(get(ref('c'), 'x')), ex(set(get(ref('c'), 'y'), num(2)))],
      ),
    ),
  ),
  stmt(
    call(
      ref('test'),
      str('next'),
      fn(['c'], [seen(ref('got')), seen(get(ref('c'), 'y'))]),
    ),
  ),
]);
FACTS[
  'an all-hook whose first parameter names a fixture fails; an empty pattern passes'
] = spec([
  suite('named', [
    ...[
      stmt(call(ref('beforeAll'), fn([{ name: 'p', pattern: ['a'] }], []))),
      test('t', []),
    ],
  ]),
  suite('named after', [
    stmt(call(ref('afterAll'), fn([{ name: 'p', pattern: ['a'] }], []))),
    test('t', []),
  ]),
  suite('empty', [
    stmt(call(ref('beforeAll'), fn([{ name: 'p', pattern: [] }], []))),
    test('t', []),
  ]),
]);
FACTS['a test registered inside an all-hook is dropped without a word'] = spec([
  stmt(call(ref('beforeAll'), fn([], [inside(test('lost', []))]))),
  stmt(call(ref('afterAll'), fn([], [inside(test('lost too', []))]))),
  test('t', []),
]);

/**
 * Engines differ on one thing here: V8 never asks the key of
 * `undefined[key] = value` for its string, JavaScriptCore does, after the
 * value, and then throws all the same (measured: node 26, bun 1.4). vitest
 * runs on node, so the reference runner follows V8, and bun is not asked.
 */
const V8_ONLY =
  'on V8, setting a computed member of undefined never asks the key for its string';
FACTS[V8_ONLY] = spec([
  ...note,
  decl('u', undef),
  decl('key', noting('K', 'toString', str('a'))),
  ...ordered(
    'setting a computed member of undefined never asks the key for its string',
    set(at(ref('u'), then('e', ref('key'))), say('v')),
  ),
]);

const rows = (fits: (p: Program) => string | undefined, skip: string[]) =>
  Object.entries(FACTS)
    .filter(([name]) => !skip.includes(name))
    .map(([name, p]) => ({
      name,
      p: settle({ ...p, platform: 'vitest' }),
    }))
    .filter((row) => fits(row.p) === undefined);

function agree(
  fits: (p: Program) => string | undefined,
  run: Parameters<typeof differences>[1],
  atLeast: number,
  skip: string[] = [],
) {
  const mine = rows(fits, skip);
  if (mine.length < atLeast)
    expect(
      Object.entries(FACTS)
        .map(([name, p]) => [name, fits(settle({ ...p, platform: 'vitest' }))])
        .filter(([, why]) => why !== undefined),
    ).toEqual([]);
  const { lines } = differences(mine, run);
  const first = lines[0];
  const shown = first ? mine.find((r) => first.startsWith(r.name)) : undefined;
  expect(lines.concat(shown ? [showProgram(shown.p)] : [])).toEqual([]);
}

describe('measured facts, held to the real thing', () => {
  it('every fact holds under vitest', { timeout: 120_000 }, () => {
    agree(comparableWithVitest, runVitest, Object.keys(FACTS).length);
  });

  it("the language's own hold under node", { timeout: 60_000 }, () => {
    agree(comparable, runReal, 10);
  });

  it.skipIf(bun() === undefined)('and under bun', { timeout: 60_000 }, () => {
    agree(comparable, runBun, 10, [V8_ONLY]);
  });
});
