/**
 * Programs on which the cached run once disagreed with a full run. Each is
 * kept so it cannot come back.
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
  ret,
  mod,
  num,
  obj,
  program,
  ref,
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
import { isolated } from './check';
import { RULES, type Rules } from './units';

function probe(
  before: Program,
  change: (p: Program) => void,
  rules: Rules = RULES,
  from?: Store,
) {
  const after = clone(before);
  change(after);
  const first = from ? { store: from } : runCached(before, new Map(), rules);
  const second = runCached(after, first.store, rules);
  const truth = runFull(after, rules);
  const diffs = compare(second.report, truth);
  const out = {
    builds: builds(before) && builds(after),
    isoBefore: isolated(before, first.store, rules),
    isoAfter: isolated(after, second.store, rules),
    diffs,
    ran: [...second.report.values()].flatMap((x) => x.ran),
    report: [...second.report.values()].flatMap((x) =>
      [...x.tests].map(([id, res]) => `${id}=${res.s}`),
    ),
  };
  return { ...out, after, store: second.store };
}

const items = (p: Program, path: string) => p.modules[path]!.items;

describe('wrong reports, each now agrees with a full run', () => {
  it('two export stars that both provide a name, swapped', () => {
    const before = program([
      mod('one', [decl('n', num(1), { exported: true })]),
      mod('two', [decl('n', num(2), { exported: true })]),
      mod('top', [
        item({ t: 'exportAll', from: 'one' }),
        item({ t: 'exportAll', from: 'two' }),
      ]),
      mod('a.spec', [
        imp('top', 'n'),
        test('reads', [expectToBe(ref('n'), num(1))]),
      ]),
    ]);
    const r = probe(before, (p) => void items(p, 'top').reverse());
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs).toEqual([]);
  });

  it('a test registered by a helper, moved across a suite whose afterAll writes what it reads', () => {
    const before = program([
      mod('a.spec', [
        decl('x', num(0), { kind: 'let' }),
        stmt(
          call(
            ref('describe'),
            str('s'),
            fn(
              [],
              [
                ex(call(ref('afterAll'), fn([], [ex(set(ref('x'), num(1)))]))),
                ex(call(ref('test'), str('in'), fn([], []))),
              ],
            ),
          ),
        ),
        func(
          'mk',
          ['name'],
          [
            ex(
              call(
                ref('test'),
                ref('name'),
                fn([], [expectToBe(ref('x'), num(1))]),
              ),
            ),
          ],
        ),
        stmt(call(ref('mk'), str('out'))),
      ]),
    ]);
    const r = probe(before, (p) => {
      const its = items(p, 'a.spec');
      const last = its.pop()!;
      its.splice(1, 0, last);
    });
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs).toEqual([]);
  });

  it('a concurrent test from a helper, moved next to another concurrent test', () => {
    const wait: Stmt = { t: 'await' };
    const before = program([
      mod('a.spec', [
        decl('x', num(0), { kind: 'let' }),
        together('A', [
          ex(set(ref('x'), num(1))),
          wait,
          ex(set(ref('x'), num(0))),
        ]),
        test('mid', []),
        func(
          'mkc',
          ['name'],
          [
            ex(
              call(
                get(ref('test'), 'concurrent'),
                ref('name'),
                fn([], [expectToBe(ref('x'), num(0))]),
              ),
            ),
          ],
        ),
        stmt(call(ref('mkc'), str('B'))),
      ]),
    ]);
    const r = probe(before, (p) => {
      const its = items(p, 'a.spec');
      const last = its.pop()!;
      its.splice(2, 0, last);
    });
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs.length).toBe(0);
  });

  it('two concurrent tests, both from helpers, made neighbors by moving one helper call across a plain test', () => {
    const wait: Stmt = { t: 'await' };
    const helper = (name: string, body: Stmt[]) =>
      func(
        name,
        ['label'],
        [ex(call(get(ref('test'), 'concurrent'), ref('label'), fn([], body)))],
      );
    const before = program([
      mod('a.spec', [
        decl('x', num(0), { kind: 'let' }),
        helper('mkA', [
          ex(set(ref('x'), num(1))),
          wait,
          ex(set(ref('x'), num(0))),
        ]),
        helper('mkB', [expectToBe(ref('x'), num(0))]),
        stmt(call(ref('mkA'), str('A'))),
        test('mid', []),
        stmt(call(ref('mkB'), str('B'))),
      ]),
    ]);
    const r = probe(before, (p) => {
      const its = items(p, 'a.spec');
      const last = its.pop()!;
      its.splice(4, 0, last);
    });
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs).toEqual([]);
  });

  it('a __FILE__ macro in a parameter default of a describe callback', () => {
    const before = program(
      [
        mod('a.spec', [
          stmt(
            call(
              ref('describe'),
              str('s'),
              fn(
                ['t', { name: 'v', def: { t: 'macro', file: 'f' } }],
                [
                  ex(
                    call(
                      ref('test'),
                      str('x'),
                      fn([], [expectToBe(ref('v'), str('A'))]),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ]),
      ],
      { files: { f: 'A' } },
    );
    const r = probe(before, (p) => void (p.files['f'] = 'B'));
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs).toEqual([]);
  });

  it('an inject parameter on a describe callback', () => {
    const before = program([
      mod('a.spec', [
        decl('A', num(1)),
        stmt(
          call(
            ref('describe'),
            str('s'),
            fn(
              ['t', { name: 'dep', inject: 'A' }],
              [
                ex(
                  call(
                    ref('test'),
                    str('x'),
                    fn([], [expectToBe(ref('dep'), num(1))]),
                  ),
                ),
              ],
            ),
          ),
        ),
      ]),
    ]);
    const r = probe(
      before,
      (p) => void (items(p, 'a.spec')[0] = decl('A', num(2))),
    );
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs).toEqual([]);
  });

  it('a test.each row whose name equals a plain test name, swapped with it', () => {
    const each = (table: Expr, name: string, body: Stmt[]): Item =>
      stmt(
        call(
          call(get(ref('test'), 'each'), table),
          str(name),
          fn(['row'], body),
        ),
      );
    const before = program([
      mod('a.spec', [
        each(obj({ b: num(1) }), 'a', [expectToBe(num(1), num(1))]),
        test('a b', [expectToBe(num(1), num(2))]),
      ]),
    ]);
    const r = probe(before, (p) => void items(p, 'a.spec').reverse());
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs.length).toBe(0);
  });

  it('a label with " > " equal to a nested test path, swapped with the suite', () => {
    const before = program([
      mod('a.spec', [
        stmt(
          call(
            ref('describe'),
            str('s'),
            fn(
              [],
              [
                ex(
                  call(
                    ref('test'),
                    str('x'),
                    fn([], [expectToBe(num(1), num(1))]),
                  ),
                ),
              ],
            ),
          ),
        ),
        test('s > x', [expectToBe(num(1), num(2))]),
      ]),
    ]);
    const r = probe(before, (p) => void items(p, 'a.spec').reverse());
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs.length).toBe(0);
  });
});

describe('wrong reports, part 2', () => {
  it('a nested function that reads the same file erases the outer function input', () => {
    const f: Expr = { t: 'macro', file: 'f' };
    const before = program(
      [
        mod('a.spec', [
          test('reads', [
            local('g', fn([], [ret(f)])),
            expectToBe(f, str('A')),
          ]),
        ]),
      ],
      { files: { f: 'A' } },
    );
    const r = probe(before, (p) => void (p.files['f'] = 'B'));
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs).toEqual([]);
  });

  it('a test label read from a let, moved across the statement that reassigns it', () => {
    const before = program([
      mod('a.spec', [
        decl('L', str('x'), { kind: 'let' }),
        stmt(call(ref('test'), ref('L'), fn([], [expectToBe(num(1), num(1))]))),
        stmt(set(ref('L'), str('y'))),
      ]),
    ]);
    const r = probe(
      before,
      (p) =>
        void items(p, 'a.spec').splice(
          1,
          2,
          items(p, 'a.spec')[2]!,
          items(p, 'a.spec')[1]!,
        ),
    );
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs).toEqual([]);
  });

  it('a test.each table that a statement extends, moved across it', () => {
    const before = program([
      mod('a.spec', [
        decl('T', obj({ a: num(1) })),
        stmt(
          call(
            call(get(ref('test'), 'each'), ref('T')),
            str('n'),
            fn(['row'], [expectToBe(ref('row'), num(1))]),
          ),
        ),
        stmt(set(get(ref('T'), 'b'), num(2))),
      ]),
    ]);
    const r = probe(
      before,
      (p) =>
        void items(p, 'a.spec').splice(
          1,
          2,
          items(p, 'a.spec')[2]!,
          items(p, 'a.spec')[1]!,
        ),
    );
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs).toEqual([]);
  });

  const viaGlobalSetup = (value: Expr) =>
    program(
      [
        mod('gs', [stmt(call(ref('provide'), str('k'), value))]),
        mod('a.spec', [
          test('injected', [
            expectToBe(call(ref('inject'), str('k')), str('A')),
          ]),
        ]),
      ],
      { globalSetup: ['gs'], files: { cfg: 'A' } },
    );

  it('outside the claim: global setup provides a value it read from a file at run time, and the cache reports a stale pass', () => {
    const before = viaGlobalSetup(call(ref('readFile'), str('cfg')));
    const r = probe(before, (p) => void (p.files['cfg'] = 'B'));
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs.length).toBeGreaterThan(0);
  });

  it('global setup provides a constant whose __FILE__ macro sits in a total declaration', () => {
    const before = program(
      [
        mod('gs', [
          decl('v', { t: 'macro', file: 'cfg' }),
          stmt(call(ref('provide'), str('k'), ref('v'))),
        ]),
        mod('a.spec', [
          test('injected', [
            expectToBe(call(ref('inject'), str('k')), str('A')),
          ]),
        ]),
      ],
      { globalSetup: ['gs'], files: { cfg: 'A' } },
    );
    const r = probe(before, (p) => void (p.files['cfg'] = 'B'));
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs).toEqual([]);
  });

  it('global setup provides a value from a __FILE__ macro', () => {
    const before = viaGlobalSetup({ t: 'macro', file: 'cfg' });
    const r = probe(before, (p) => void (p.files['cfg'] = 'B'));
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs.length).toBe(0);
  });
});

describe('wrong reports, part 3', () => {
  it('a test.each row key that makes its name equal a nested test path, swapped with the suite', () => {
    const before = program([
      mod('a.spec', [
        stmt(
          call(
            ref('describe'),
            str('s'),
            fn(
              [],
              [
                ex(
                  call(
                    ref('test'),
                    str('x'),
                    fn([], [expectToBe(num(1), num(1))]),
                  ),
                ),
              ],
            ),
          ),
        ),
        stmt(
          call(
            call(get(ref('test'), 'each'), obj({ '> "x"': num(2) })),
            str('s'),
            fn(['row'], [expectToBe(ref('row'), num(1))]),
          ),
        ),
      ]),
    ]);
    const r = probe(before, (p) => void items(p, 'a.spec').reverse());
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs).toEqual([]);
  });

  it('a dynamic import whose load throws, so the probe never hears of the module', () => {
    const before = program([
      mod('m', [decl('v', call(ref('boom'), str('no')))]),
      mod('a.spec', [
        test('the import fails', [
          ex(
            call(
              get(
                call(ref('expect'), fn([], [ex({ t: 'dyn', spec: str('m') })])),
                'toThrow',
              ),
            ),
          ),
        ]),
      ]),
    ]);
    const r = probe(before, (p) => void (items(p, 'm')[0] = decl('v', num(1))));
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs).toEqual([]);
  });

  for (const platform of ['vitest', 'bundled'] as const) {
    it(`a label constant moved below the registration that reads it (${platform})`, () => {
      const before = program(
        [
          mod('a.spec', [
            decl('L', str('x')),
            stmt(
              call(ref('test'), ref('L'), fn([], [expectToBe(num(1), num(1))])),
            ),
          ]),
        ],
        { platform },
      );
      const r = probe(before, (p) => void items(p, 'a.spec').reverse());
      expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
      expect(r.diffs).toEqual([]);
    });
  }

  it('the platform switched from vitest to bundled', () => {
    const before = program([
      mod('one', [decl('n', num(1), { exported: true })]),
      mod('two', [decl('n', num(2), { exported: true })]),
      mod('top', [
        item({ t: 'exportAll', from: 'one' }),
        item({ t: 'exportAll', from: 'two' }),
      ]),
      mod('a.spec', [
        imp('top', 'n'),
        test('reads', [expectToBe(ref('n'), num(1))]),
      ]),
    ]);
    const r = probe(before, (p) => void (p.platform = 'bundled'));
    expect(r.builds && r.isoBefore && r.isoAfter).toBe(true);
    expect(r.diffs).toEqual([]);
  });
});

const together = (name: string, body: Stmt[]): Item =>
  stmt(call(get(ref('test'), 'concurrent'), str(name), fn([], body)));
