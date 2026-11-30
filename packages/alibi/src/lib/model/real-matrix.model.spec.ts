/**
 * The reference interpreter against node, exhaustively over a small space
 * instead of at random: every kind of value the toy language has, through
 * every construct it has. Random programs seldom put a class where a number
 * is expected; this does, once for every pair.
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
  make,
  mod,
  num,
  obj,
  program,
  ref,
  ret,
  self,
  set,
  stmt,
  str,
  type Expr,
  type Item,
  type Stmt,
} from './lang';
import { settle } from './truth';
import { bun, differences, runBun, runVitest } from './real';

let holes = 0;
const hole = (): Expr => ({ t: 'hole', id: holes++ });
const idx = (of: Expr, key: Expr): Expr => ({ t: 'idx', of, key });
const cond = (c: Expr, a: Expr, b: Expr): Expr => ({ t: 'cond', c, a, b });
const undef: Expr = { t: 'undef' };

/** What the spec files import: the things that have to be declared rather than written in place. */
const lib = () =>
  mod('lib', [
    func('f0', [], [], true),
    func('f2', ['a', { name: 'b', def: num(1) }], [ret(ref('a'))], true),
    decl('named', fn([], [ret(num(1))], 'nm'), { exported: true }),
    decl('n', num(5), { exported: true }),
    cls('C', {
      statics: [{ key: 's', value: num(3) }],
      fields: [{ key: 'a', value: num(1) }],
      methods: [
        { key: 'm', fn: fn(['p'], [ret(get(self, 'a'))]) },
        { key: 'g', fn: fn([], [ret(num(7))]), getter: true },
      ],
    }),
    cls('D', { base: 'C', fields: [{ key: 'b', value: num(2) }] }),
    cls('R', { ctor: fn([], [ret(obj({ a: num(8) }))]) }),
    cls('P', { ctor: fn([], [ret(num(5))]) }),
    cls('Q', { base: 'R', fields: [{ key: 'b', value: num(2) }] }),
  ]);

const imports = (): Item[] => [
  ...['f0', 'f2', 'named', 'n', 'C', 'D', 'R', 'P', 'Q'].map((name) =>
    imp('lib', name),
  ),
  item({ t: 'importNs', from: 'lib', local: 'ns' }),
];

/** Every kind of value, made anew each time it is used. */
const VALUES: [string, () => Expr][] = [
  ['undefined', () => undef],
  ['0', () => num(0)],
  ['-0', () => num(-0)],
  ['1', () => num(1)],
  ['NaN', () => num(NaN)],
  ['Infinity', () => num(Infinity)],
  ["''", () => str('')],
  ["'a'", () => str('a')],
  ["'1'", () => str('1')],
  ['{}', () => obj({})],
  ['{a:1}', () => obj({ a: num(1) })],
  ['{valueOf:()=>2}', () => obj({ valueOf: fn([], [ret(num(2))]) })],
  ['{toString:()=>"x"}', () => obj({ toString: fn([], [ret(str('x'))]) })],
  ['{toString:0}', () => obj({ toString: num(0) })],
  [
    '{valueOf:()=>({}),toString:()=>"s"}',
    () =>
      obj({
        valueOf: fn([], [ret(obj({}))]),
        toString: fn([], [ret(str('s'))]),
      }),
  ],
  [
    '{valueOf:()=>({}),toString:()=>({})}',
    () =>
      obj({
        valueOf: fn([], [ret(obj({}))]),
        toString: fn([], [ret(obj({}))]),
      }),
  ],
  ['{m:x=>x}', () => obj({ m: fn(['x'], [ret(ref('x'))]) })],
  ['()=>1', () => fn([], [ret(num(1))])],
  ['f0', () => ref('f0')],
  ['f2', () => ref('f2')],
  ['named', () => ref('named')],
  ['C', () => ref('C')],
  ['D', () => ref('D')],
  ['new C', () => make(ref('C'))],
  ['new D', () => make(ref('D'))],
  ['new R, whose constructor returns an object', () => make(ref('R'))],
  ['new P, whose constructor returns a number', () => make(ref('P'))],
  ['new Q, which extends R', () => make(ref('Q'))],
  ['ns', () => ref('ns')],
  ['n', () => ref('n')],
];

/** Every construct that takes one value. */
const ONE: [string, (v: Expr) => Expr][] = [
  ['v ? 1 : 0', (v) => cond(v, num(1), num(0))],
  ['v.a', (v) => get(v, 'a')],
  ['v.b', (v) => get(v, 'b')],
  ['v.s', (v) => get(v, 's')],
  ['v.g', (v) => get(v, 'g')],
  ['v.n', (v) => get(v, 'n')],
  ['v.name', (v) => get(v, 'name')],
  ['v.length', (v) => get(v, 'length')],
  ["v['a']", (v) => idx(v, str('a'))],
  ['v[0]', (v) => idx(v, num(0))],
  ['v[undefined]', (v) => idx(v, undef)],
  [
    'o[v], v as a key',
    (v) =>
      idx(
        obj({
          a: num(1),
          x: num(2),
          s: num(3),
          undefined: num(4),
          '1': num(5),
          NaN: num(6),
          '[object Object]': num(7),
        }),
        v,
      ),
  ],
  ['v()', (v) => call(v)],
  ['v(1, 2)', (v) => call(v, num(1), num(2))],
  ['v.m(4)', (v) => call(get(v, 'm'), num(4))],
  ["v['m'](4)", (v) => call(idx(v, str('m')), num(4))],
  ['v.g()', (v) => call(get(v, 'g'))],
  ['new v()', (v) => make(v)],
  ['(new v()).a', (v) => get(make(v), 'a')],
  [
    '(({a}) => a)(v)',
    (v) => call(fn([{ name: 'p', pattern: ['a'] }], [ret(ref('a'))]), v),
  ],
  [
    '(({a} = {a:5}) => a)(v)',
    (v) =>
      call(
        fn(
          [{ name: 'p', pattern: ['a'], def: obj({ a: num(5) }) }],
          [ret(ref('a'))],
        ),
        v,
      ),
  ],
  [
    '((p = 7) => p)(v)',
    (v) => call(fn([{ name: 'p', def: num(7) }], [ret(ref('p'))]), v),
  ],
  [
    '((x) => { x.z = 9; return x.z })(v)',
    (v) =>
      call(
        fn(
          ['x'],
          [ex(set(get(ref('x'), 'z'), num(9))), ret(get(ref('x'), 'z'))],
        ),
        v,
      ),
  ],
  ['arity(v)', (v) => call(ref('arity'), v)],
  ['shape(v)', (v) => call(ref('shape'), v)],
  ['keys(v)', (v) => call(ref('keys'), v)],
  ['v + 1', (v) => add(v, num(1))],
  ["v + 'a'", (v) => add(v, str('a'))],
  ['1 + v', (v) => add(num(1), v)],
];

const check = (name: string, e: Expr): Item =>
  stmt(call(ref('test'), str(name), fn([], [expectToBe(e, hole())])));

function matrix(assignments = true, throughVite = false) {
  // A function or a class in a sum becomes its source text: reflection on
  // source, which the claim leaves out, and the toy does not model.
  const source = new Set(['()=>1', 'f0', 'f2', 'named', 'C', 'D']);
  const one: Item[] = [];
  for (const [vn, v] of VALUES)
    for (const [cn, c] of ONE)
      // Two things about a namespace object are vite's, not the language's:
      // the order of its keys, and that it takes new properties. Only the
      // comparison with vitest holds those.
      if (
        !(source.has(vn) && cn.includes('+')) &&
        !(
          vn === 'ns' &&
          !throughVite &&
          (cn === 'keys(v)' || cn.includes('x.z = 9'))
        )
      )
        one.push(check(`${cn} with v = ${vn}`, c(v())));
  const sums: Item[] = [];
  const same: Item[] = [];
  for (const [an, a] of VALUES)
    for (const [bn, b] of VALUES) {
      if (!source.has(an) && !source.has(bn))
        sums.push(check(`${an} + ${bn}`, add(a(), b())));
      same.push(
        stmt(
          call(
            ref('test'),
            str(`expect(${an}).toBe(${bn})`),
            fn([], [expectToBe(a(), b())]),
          ),
        ),
      );
    }
  // A binding of every kind given another value, each in a file of its
  // own: the value stays changed for whatever runs after it.
  const assigned = ['f0', 'named', 'n', 'C', 'ns'].map((name) =>
    mod(`assign-${name}.spec`, [
      ...imports(),
      func('local', [], []),
      cls('Local', {}, false),
      decl('fixed', num(1)),
      decl('loose', num(1), { kind: 'let' }),
      check(`${name} = 2, an import`, set(ref(name), num(2))),
      check('local = 2, a function', set(ref('local'), num(2))),
      check('Local = 2, a class', set(ref('Local'), num(2))),
      check('fixed = 2, a const', set(ref('fixed'), num(2))),
      check('loose = 2, a let', set(ref('loose'), num(2))),
      check('local after', cond(ref('local'), num(1), num(0))),
      check('Local after', add(ref('Local'), num(0))),
      check('loose after', ref('loose')),
    ]),
  );
  const body = (name: string, items: Item[]) =>
    mod(name, [...imports(), ...items]);
  return program([
    lib(),
    body('one.spec', one),
    body('sums.spec', sums),
    body('same.spec', same),
    ...(assignments ? assigned : []),
  ]);
}

describe('the reference interpreter against node, value by construct', () => {
  it('every kind of value through every construct gets the same result under node', () => {
    const p = settle(matrix());
    const { compared, lines } = differences([{ name: 'matrix', p }]);
    console.log(`compared ${compared} tests; ${lines.length} differ`);
    expect(compared).toBeGreaterThan(1800);
    expect(lines.slice(0, 60)).toEqual([]);
  });

  it.skipIf(bun() === undefined)('and under bun, a second engine', () => {
    // Without the files that assign to an import or a const: bun's
    // transpiler refuses such a file before it runs, where V8 and vite
    // throw when the assignment is reached.
    const p = settle(matrix(false));
    const { compared, lines } = differences([{ name: 'matrix', p }], runBun);
    console.log(`bun: compared ${compared} tests; ${lines.length} differ`);
    expect(compared).toBeGreaterThan(1800);
    expect(lines.slice(0, 60)).toEqual([]);
  });

  it('and under vitest, where the code goes through vite first', () => {
    const p = settle(matrix(true, true));
    const { compared, lines } = differences([{ name: 'matrix', p }], runVitest);
    console.log(`vitest: compared ${compared} tests; ${lines.length} differ`);
    expect(compared).toBeGreaterThan(1800);
    expect(lines.slice(0, 60)).toEqual([]);
  }, 120_000);

  it('a function body: this, a default that reads an earlier parameter, a local read before it is set', () => {
    const tests: [string, Stmt[]][] = [
      [
        'a default reads the parameter before it',
        [
          expectToBe(
            call(
              fn(
                ['a', { name: 'b', def: add(ref('a'), num(1)) }],
                [ret(ref('b'))],
              ),
              num(1),
            ),
            hole(),
          ),
        ],
      ],
      [
        'a default reads the parameter after it',
        [
          expectToBe(
            call(fn([{ name: 'a', def: ref('b') }, 'b'], [ret(ref('a'))])),
            hole(),
          ),
        ],
      ],
      [
        'a local read before it is set',
        [
          expectToBe(
            call(
              fn(
                [],
                [
                  ex(ref('late')),
                  { t: 'local', kind: 'const', name: 'late', init: num(1) },
                  ret(ref('late')),
                ],
              ),
            ),
            hole(),
          ),
        ],
      ],
      [
        'this in an arrow called as a method',
        [
          expectToBe(
            call(get(obj({ k: num(7), f: fn([], [ret(self)]) }), 'f')),
            hole(),
          ),
        ],
      ],
      [
        'a method taken off its object and called bare',
        [
          {
            t: 'local',
            kind: 'const',
            name: 'm',
            init: get(make(ref('C')), 'm'),
          },
          expectToBe(call(ref('m'), num(1)), hole()),
        ],
      ],
      [
        'a derived constructor: its default, then the base, then its field, then its body',
        [ex(make(ref('Above'))), expectToBe(ref('order'), hole())],
      ],
      [
        'more arguments than parameters, fewer arguments than parameters',
        [
          expectToBe(
            add(call(ref('f2'), num(1), num(2), num(3)), call(ref('f2'))),
            hole(),
          ),
        ],
      ],
    ];
    const p = settle(
      program([
        lib(),
        mod('body.spec', [
          ...imports(),
          decl('order', str(''), { kind: 'let' }),
          func(
            'note',
            ['what'],
            [
              ex(set(ref('order'), add(ref('order'), ref('what')))),
              ret(num(1)),
            ],
          ),
          cls(
            'Below',
            { ctor: fn([], [ex(call(ref('note'), str(' base-body')))]) },
            false,
          ),
          cls(
            'Above',
            {
              base: 'Below',
              fields: [{ key: 'f', value: call(ref('note'), str(' field')) }],
              ctor: fn(
                [{ name: 'p', def: call(ref('note'), str(' default')) }],
                [ex(call(ref('note'), str(' body')))],
              ),
            },
            false,
          ),
          ...tests.map(([name, body]) =>
            stmt(call(ref('test'), str(name), fn([], body))),
          ),
        ]),
      ]),
    );
    const { compared, lines } = differences([{ name: 'bodies', p }]);
    expect(compared).toBe(tests.length);
    expect(lines).toEqual([]);
  });
});
