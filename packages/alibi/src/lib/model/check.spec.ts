/**
 * The independent check, pinned directly. `allowedParts` is the stated rule
 * written a second time, apart from the cache; the properties only use its
 * answer when the cache is wrong, so a change to it can go unseen (a
 * mutation run showed 27 such changes). Each case here says what the rule
 * lets the tests of one file share, worked out by hand from §5.6.
 */
import { describe, expect, it } from 'vitest';
import {
  call,
  decl,
  ex,
  expectToBe,
  fn,
  func,
  get,
  local,
  mod,
  num,
  program,
  ref,
  ret,
  set,
  stmt,
  str,
  test,
  type Expr,
  type Item,
  type Stmt,
} from './lang';
import { allowedParts, standsAlone, step } from './check';
import { RULES, type Rules } from './units';

const SUITES: Rules = { ...RULES, partial: 'suites' };
const TESTS: Rules = { ...RULES, partial: 'tests' };
const x = ref('x');
const letX = decl('x', num(0), { kind: 'let' });
const write = (name: string, to: Expr = x) => test(name, [ex(set(to, num(1)))]);
const read = (name: string, of: Expr = x) => test(name, [ex(of)]);
const hook = (name: string, body: Expr[]): Item =>
  stmt(
    call(
      ref(name),
      fn(
        [],
        body.map((e) => ex(e)),
      ),
    ),
  );
const inside = (i: Item): Stmt => ex((i as Item & { t: 'stmt' }).e);
const suite = (name: string, body: Stmt[]): Item =>
  stmt(call(ref('describe'), str(name), fn([], body)));
const parts = (items: Item[], rules: Rules = TESTS) =>
  allowedParts(program([mod('a.spec', items)]), 'a.spec', rules);

describe('what the claim lets the tests of one file share', () => {
  it('a test exposed to a binding and another test that writes it belong together; bindings are told apart', () => {
    expect(
      parts([
        letX,
        decl('y', num(0), { kind: 'let' }),
        write('wx'),
        write('wy', ref('y')),
        read('rx'),
        read('ry', ref('y')),
        test('alone', []),
      ]),
    ).toEqual([['"wx"', '"rx"'], ['"wy"', '"ry"'], ['"alone"']]);
  });

  it('a test that reads and then writes shares with nobody; two of them share with each other', () => {
    const bump = (name: string) => test(name, [ex(x), ex(set(x, num(1)))]);
    expect(parts([letX, bump('a'), test('b', [])])).toEqual([['"a"'], ['"b"']]);
    expect(parts([letX, bump('a'), bump('b')])).toEqual([['"a"', '"b"']]);
  });

  it('a test whose first access is a write is not exposed: a reset in each test forms no group', () => {
    const reset = (name: string) =>
      test(name, [ex(set(x, num(0))), expectToBe(x, num(0))]);
    expect(parts([letX, reset('a'), reset('b')])).toEqual([['"a"'], ['"b"']]);
  });

  it('bindings declared in two suite bodies are two bindings, whatever their name', () => {
    const body = () => [
      local('s', num(0), 'let'),
      inside(write('w', ref('s'))),
      inside(read('r', ref('s'))),
    ];
    expect(parts([suite('one', body()), suite('two', body())])).toEqual([
      ['"one" > "w"', '"one" > "r"'],
      ['"two" > "w"', '"two" > "r"'],
    ]);
  });

  it('tests the runner runs interleaved belong together, shared state or not', () => {
    const together = (name: string): Item =>
      stmt(call(get(ref('test'), 'concurrent'), str(name), fn([], [])));
    expect(
      parts([together('a'), together('b'), test('c', []), together('d')]),
    ).toEqual([['"a"', '"b"'], ['"c"'], ['"d"']]);
  });
});

describe('when the file is one part', () => {
  it('a hook that is exposed to what a test writes', () => {
    expect(parts([letX, hook('afterAll', [x]), write('w'), read('r')])).toBe(
      'whole',
    );
  });

  it('but not a hook that writes it first, nor one that reads what no test writes', () => {
    expect(
      parts([
        letX,
        hook('beforeAll', [set(x, num(5)), x]),
        write('w'),
        read('r'),
      ]),
    ).toEqual([['"w"', '"r"']]);
    expect(parts([letX, hook('afterAll', [x]), read('a'), read('b')])).toEqual([
      ['"a"'],
      ['"b"'],
    ]);
  });

  it('work that runs outside every test and every hook, once collection is over', () => {
    expect(
      parts([
        letX,
        test('a', [ex(call(ref('later'), fn([], [ex(set(x, num(1)))])))]),
        test('b', []),
      ]),
    ).toBe('whole');
  });

  it('whole-file mode, by the setting', () => {
    expect(parts([test('a', [])], { ...RULES, wholeFile: true })).toBe('whole');
  });

  const feeds = (outsider: Item[]) => [
    letX,
    suite('s', [
      inside(hook('beforeAll', [set(x, num(5))])),
      inside(read('in')),
    ]),
    ...outsider,
  ];

  it('running suites whole: a suite hook that writes what a test outside the suite is exposed to', () => {
    expect(parts(feeds([read('out')]), SUITES)).toBe('whole');
    expect(parts(feeds([test('out', [])]), SUITES)).toEqual([
      ['"s" > "in"'],
      ['"out"'],
    ]);
  });

  it('or what a hook outside the suite is exposed to', () => {
    expect(parts(feeds([hook('afterAll', [x]), test('out', [])]), SUITES)).toBe(
      'whole',
    );
  });

  it('running single tests, hooks run for every selection, so neither makes the file one part', () => {
    expect(parts(feeds([read('out')]), TESTS)).toEqual([
      ['"s" > "in"'],
      ['"out"'],
    ]);
  });
});

describe('hooks, the finer cases', () => {
  it("work that runs after a hook is over is no longer the hook's: outside every test it makes the file one part", () => {
    expect(
      parts([
        letX,
        hook('beforeAll', []),
        test('a', [ex(call(ref('later'), fn([], [ex(set(x, num(1)))])))]),
        test('b', []),
      ]),
    ).toBe('whole');
  });

  it('a suite hook that only reads feeds nobody', () => {
    expect(
      parts(
        [
          letX,
          suite('s', [inside(hook('beforeAll', [x])), inside(read('in'))]),
          read('out'),
        ],
        SUITES,
      ),
    ).toEqual([['"s" > "in"'], ['"out"']]);
  });

  it('one binding a suite hook writes and an outsider reads is enough, whatever else it writes', () => {
    expect(
      parts(
        [
          letX,
          decl('y', num(0), { kind: 'let' }),
          suite('s', [
            inside(hook('beforeAll', [set(x, num(5)), set(ref('y'), num(5))])),
            inside(read('in')),
          ]),
          read('out'),
        ],
        SUITES,
      ),
    ).toBe('whole');
  });

  it('a hook outside the suite that does not read what the suite hook writes changes nothing', () => {
    expect(
      parts(
        [
          letX,
          decl('y', num(0), { kind: 'let' }),
          suite('s', [
            inside(hook('beforeAll', [set(x, num(5))])),
            inside(read('in')),
          ]),
          hook('afterAll', [ref('y')]),
          test('out', []),
        ],
        SUITES,
      ),
    ).toEqual([['"s" > "in"'], ['"out"']]);
  });
});

describe('how a step is sorted', () => {
  const reg = (verb: string, ...args: Expr[]) =>
    call(get(ref('reg'), verb), str('k'), ...args);
  const one = (items: Item[]) => program([mod('a.spec', items)]);

  it('sound, with the number of tests that ran and the number there are', () => {
    const p = (n: number) =>
      one([test('a', [expectToBe(num(n), num(n))]), test('b', [])]);
    expect(step(p(1), p(2)).verdict).toEqual({
      kind: 'sound',
      ran: 1,
      total: 2,
    });
  });

  it('the recorded tree is blamed when the file that mismatched did not stand alone in it', () => {
    // The second test needs the first through the registry, which no rule sees.
    const p = (n: number) =>
      one([
        test('w', [ex(reg('set', num(n)))]),
        test('r', [expectToBe(reg('get'), num(1))]),
      ]);
    expect(step(p(1), p(2)).verdict).toEqual({
      kind: 'assumption',
      where: 'the recorded tree',
    });
  });

  it('the edited tree is blamed when the file stood alone before and does not now', () => {
    // After the edit a test reads, through a function, what another test
    // puts in the registry. The function changed, so the reader runs; the
    // writer did not, so it does not.
    const p = (value: Expr) =>
      one([
        func('f', [], [ret(value)]),
        test('w', [ex(reg('set', num(1)))]),
        test('r', [expectToBe(call(ref('f')), num(1))]),
      ]);
    expect(step(p(num(1)), p(reg('get'))).verdict).toEqual({
      kind: 'assumption',
      where: 'the edited tree',
    });
  });

  it('the selected run is blamed when every part stands alone and the parts that ran, together, do not', () => {
    // Alone, each test gives its full-run result: the last one fails, as
    // it does in a full run. Without the middle one, which puts the
    // registry back, it sees what the first left and passes. (A wrong
    // failure would not get this far: the cache runs the file again
    // before it reports one.)
    const p = (extra: Stmt[]) =>
      one([
        test('sets', [ex(reg('set', num(1))), ...extra]),
        test('resets', [ex(reg('set', num(0)))]),
        test('reads', [
          expectToBe(
            { t: 'cond', c: reg('get'), a: num(1), b: num(0) },
            num(1),
          ),
          ...extra,
        ]),
      ]);
    expect(standsAlone(p([]), 'a.spec')).toBe(true);
    expect(step(p([]), p([ex(num(0))])).verdict).toEqual({
      kind: 'assumption',
      where: 'the selected run',
    });
  });
});

describe('a file stands alone', () => {
  const p = (items: Item[]) => program([mod('a.spec', items)]);

  it('when every part, run alone, gives its full-run results', () => {
    expect(standsAlone(p([letX, write('w'), read('r')]), 'a.spec')).toBe(true);
  });

  it('not when a test needs another through something no rule sees', () => {
    const reg = (verb: string, ...args: Expr[]) =>
      call(get(ref('reg'), verb), str('k'), ...args);
    expect(
      standsAlone(
        p([
          test('w', [ex(reg('set', num(1)))]),
          test('r', [expectToBe(reg('get'), num(1))]),
        ]),
        'a.spec',
      ),
    ).toBe(false);
  });

  it('a file that is one part, a file with an error of its own, a file that is not there: nothing to hold against the program', () => {
    expect(
      standsAlone(
        p([letX, hook('afterAll', [x]), write('w'), read('r')]),
        'a.spec',
      ),
    ).toBe(true);
    expect(
      standsAlone(
        p([hook('beforeAll', [call(ref('boom'), str('no'))]), test('t', [])]),
        'a.spec',
      ),
    ).toBe(true);
    expect(standsAlone(p([test('t', [])]), 'gone.spec')).toBe(true);
  });
});
