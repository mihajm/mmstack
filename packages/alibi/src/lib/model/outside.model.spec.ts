/**
 * Where the toy ends. The reference runner gives some things the toy's
 * meaning and not JavaScript's or vitest's: a member every value inherits,
 * the text of a function, a registration form the toy has no word for. It
 * says so when a run gets there (`Probe.outside`), and the comparisons with
 * the real thing leave such a program out. Each line here is one of those
 * things, found by reading the reference against node, vite and vitest.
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
  make,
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
} from './lang';
import { genProgram } from './gen';
import { outside } from './truth';

const why = (items: Item[]) => outside(program([mod('a.spec', items)]));
const inTest = (...es: Expr[]) => [
  test(
    't',
    es.map((e) => ex(e)),
  ),
];
const registers = (callee: Expr, ...args: Expr[]) => [
  stmt(call(callee, ...args)),
  test('t', []),
];

describe('the reference says when a run leaves the toy', () => {
  it.each<[string, Item[], RegExp]>([
    [
      'toString read off a plain object',
      inTest(get(obj({}), 'toString')),
      /inherits \(toString\)/,
    ],
    [
      'constructor read off an instance',
      [cls('C', {}, false), ...inTest(get(make(ref('C')), 'constructor'))],
      /inherits \(constructor\)/,
    ],
    [
      'call read off a function',
      [func('f', [], []), ...inTest(get(ref('f'), 'call'))],
      /inherits \(call\)/,
    ],
    [
      'a method of a number',
      inTest(get(num(1), 'toFixed')),
      /inherits \(toFixed\)/,
    ],
    [
      'a method of a string',
      inTest(get(str('a'), 'charAt')),
      /inherits \(charAt\)/,
    ],
    [
      '__proto__ in a literal',
      inTest({ t: 'obj', props: [{ key: '__proto__', value: num(1) }] }),
      /__proto__/,
    ],
    [
      '__proto__ assigned',
      [decl('o', obj({})), ...inTest(set(get(ref('o'), '__proto__'), num(1)))],
      /__proto__/,
    ],
    [
      'the name of a function written without one',
      [decl('f', fn([], []))].concat(inTest(get(ref('f'), 'name'))),
      /written without one/,
    ],
    [
      'a function as text',
      [func('f', [], []), ...inTest(add(ref('f'), str('')))],
      /text of a function/,
    ],
    [
      'a builtin as a conversion method',
      [
        decl('o', obj({ valueOf: ref('arity') })),
        ...inTest(add(ref('o'), num(1))),
      ],
      /conversion method/,
    ],
    [
      'a builtin looked into',
      inTest(call(ref('arity'), ref('boom'))),
      /builtin of the toy looked into/,
    ],
    [
      'a class that extends a plain function',
      [func('F', [], []), cls('D', { base: 'F' }, false), test('t', [])],
      /extends a plain function/,
    ],
    [
      'a global of JavaScript',
      inTest(ref('Object')),
      /does not define \(Object\)/,
    ],
    [
      'what the module wrapper defines',
      inTest(ref('require')),
      /does not define \(require\)/,
    ],
    [
      'arguments',
      [func('f', [], [ret(ref('arguments'))]), ...inTest(call(ref('f')))],
      /does not define \(arguments\)/,
    ],
    [
      'it, the other name of test',
      registers(ref('it'), str('x'), fn([], [])),
      /does not define \(it\)/,
    ],
    [
      'a test without a function',
      registers(ref('test'), str('todo')),
      /registration form/,
    ],
    [
      'options as a second argument',
      registers(ref('test'), str('x'), obj({ skip: num(1) }), fn([], [])),
      /registration form/,
    ],
    [
      'modifiers in a chain',
      registers(get(get(ref('test'), 'only'), 'fails'), str('x'), fn([], [])),
      /builtin of the toy looked into \(test\.only\.fails\)/,
    ],
    [
      'a name that is no string',
      registers(ref('test'), num(1), fn([], [])),
      /name that is no string/,
    ],
    [
      'a member of the context',
      [
        stmt(
          call(ref('test'), str('t'), fn(['c'], [ex(get(ref('c'), 'task'))])),
        ),
      ],
      /runner hands out \(task\)/,
    ],
    [
      'a matcher the toy does not have',
      inTest(get(call(ref('expect'), num(1)), 'toEqual')),
      /runner hands out \(toEqual\)/,
    ],
    [
      'a second parameter on an all-hook',
      [
        stmt(call(ref('beforeAll'), fn([{ name: 'p', pattern: [] }, 's'], []))),
        test('t', []),
      ],
      /second parameter/,
    ],
    [
      'a prototype given to a plain function',
      [
        func('F', [], []),
        ...inTest(set(get(ref('F'), 'prototype'), obj({ x: num(1) }))),
      ],
      /prototype given to a function/,
    ],
    [
      'a thenable handed back by a test',
      [
        test('t', [
          ret(obj({ then: fn(['resolve'], [ex(call(ref('resolve')))]) })),
        ]),
      ],
      /thenable/,
    ],
    [
      'a thenable handed back by a hook',
      [
        stmt(
          call(
            ref('beforeEach'),
            fn(
              [],
              [ret(obj({ then: fn(['resolve'], [ex(call(ref('resolve')))]) }))],
            ),
          ),
        ),
        test('t', []),
      ],
      /thenable/,
    ],
    [
      'only inside a describe.only',
      [
        stmt(
          call(
            get(ref('describe'), 'only'),
            str('s'),
            fn(
              [],
              [
                ex(call(get(ref('test'), 'only'), str('a'), fn([], []))),
                ex(call(ref('test'), str('b'), fn([], []))),
              ],
            ),
          ),
        ),
      ],
      /only inside a describe.only/,
    ],
  ])('%s', (_name, items, reason) => {
    expect(why(items)).toMatch(reason);
  });

  it('and says nothing of a program that stays inside', () => {
    expect(
      why([
        decl('o', obj({ toString: fn([], [ret(str('x'))]) })),
        func('f', ['a'], [ret(ref('a'))]),
        test('t', [
          expectToBe(add(ref('o'), str('')), str('x')),
          expectToBe(get(ref('f'), 'name'), str('f')),
          expectToBe(get(ref('f'), 'length'), num(1)),
        ]),
      ]),
    ).toBeUndefined();
  });

  it('the random programs stay inside', () => {
    const reasons: Record<string, number> = {};
    for (let seed = 0; seed < 300; seed++) {
      const out = outside(
        genProgram(seed, { fragment: seed % 2 ? 'any' : 'direct' }),
      );
      if (out !== undefined) reasons[out] = (reasons[out] ?? 0) + 1;
    }
    expect(reasons).toEqual({});
  });
});
