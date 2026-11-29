import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { disk } from './disk';
import { knownGlobals } from './forms';
import { parse } from './parse';
import {
  confirmation,
  record,
  sameResult,
  toConfirm,
  treeMarks,
  uncovered,
  why,
  type Confirm,
  type Settle,
  type Decision,
  type Run,
  type WholeFile,
  type Result,
  type SpecRecord,
} from './record';
import type { Recording, TestRecording } from './recording';
import { specifiers, summarize, type FileSummary } from './summary';
import {
  SOURCE_FACTS,
  tree,
  type Project,
  type Target,
  type Tree,
} from './tree';

const OPTIONS = { known: knownGlobals(true), runnerGlobals: true };
const HEAD =
  "import { describe, it, test, beforeAll } from 'vitest';\nimport { used, other, bump, peek, idle } from './lib';\n";
const LIB = [
  'export let counter = 0;',
  'function helper() { return 1; }',
  'export function used() { return helper(); }',
  'export function other() { return 2; }',
  'export function idle() { return 3; }',
  'export const bump = () => { counter++; };',
  'export const peek = () => counter;',
  '',
].join('\n');

function resolver(files: Record<string, string>) {
  return (from: string, spec: string): Target => {
    if (!spec.startsWith('.'))
      return { k: 'package', name: spec, key: '1.0.0', inlined: false };
    const dir = from.split('/').slice(0, -1).join('/');
    const base = `${dir ? `${dir}/` : ''}${spec.replace(/^\.\//, '')}`;
    for (const path of [base, `${base}.ts`])
      if (path in files) return { k: 'file', path };
    return { k: 'missing' };
  };
}

function build(
  spec: string,
  lib = LIB,
  extra: Record<string, string> = {},
  specs = ['a.spec.ts'],
  env?: string,
): Tree {
  const files: Record<string, string> = {
    'lib.ts': lib,
    'a.spec.ts': spec,
    ...extra,
  };
  const resolve = resolver(files);
  const p: Project = {
    files: new Map(),
    resolve: new Map(),
    specs,
    setup: [],
    facts: SOURCE_FACTS,
    ...(env === undefined ? {} : { env }),
  };
  for (const [path, text] of Object.entries(files)) {
    const parsed = parse(path, text);
    const s: FileSummary | 'does not parse' = parsed
      ? summarize(parsed, OPTIONS)
      : 'does not parse';
    p.files.set(path, s);
    if (s !== 'does not parse')
      for (const sp of specifiers(s))
        p.resolve.set(`${path}\n${sp}`, resolve(path, sp));
  }
  return tree(p);
}

const S = 'a.spec.ts';
const PASS: Result = { state: 'pass', errors: [] };
const SKIP: Result = { state: 'skip', errors: [] };

/** The unit of the function of `lib.ts` or the spec whose text starts at `from`. */
const unitAt = (t: Tree, path: string, text: string, from: string) => {
  const at = text.indexOf(from);
  if (at < 0) throw new Error(`no ${from}`);
  const unit = t.fnUnit.get(`${path}:${at}`);
  if (unit === undefined) throw new Error(`no unit at ${from}`);
  return unit;
};
const lib = (t: Tree, name: string) =>
  unitAt(t, 'lib.ts', LIB, `function ${name}`);
const BUMP = (t: Tree) => unitAt(t, 'lib.ts', LIB, '() => { counter');
const PEEK = (t: Tree) => unitAt(t, 'lib.ts', LIB, '() => counter');
const cbs = (t: Tree) => t.registered(S);
const COUNTER = 'decl:lib.ts#counter';

type T = Partial<TestRecording> & { name: string };

function test(t: T): TestRecording {
  return {
    task: t.name,
    suite: [],
    window: !(t.skipped ?? false),
    skipped: false,
    concurrent: false,
    fns: t.cb === undefined ? [] : [t.cb],
    expands: [],
    unnamed: false,
    access: {},
    timedOut: false,
    ...t,
  };
}

/** A recording by hand: tests by id, in file order. */
function recording(
  tests: Record<string, T>,
  over: Partial<Recording> = {},
): Recording {
  const all = Object.fromEntries(
    Object.entries(tests).map(([id, t]) => [id, test(t)]),
  );
  return {
    spec: S,
    tests: all,
    order: Object.keys(all),
    fns: [],
    expands: [],
    unnamed: false,
    dynRoots: [],
    hooks: {},
    anchors: {},
    batches: [],
    overlaps: [],
    stray: false,
    hooksOverlap: false,
    opaque: false,
    loose: Object.values(all).some((t) => t.cb === undefined),
    bare: 0,
    shared: false,
    lost: [],
    dropped: [],
    unplaced: [],
    notes: [],
    ...over,
  };
}

const ran = (r: Recording, results: Record<string, Result> = {}) =>
  new Map(r.order.map((id) => [id, results[id] ?? PASS]));

/** `record`, and the check that what it built is plain data. */
function rec(
  t: Tree,
  r: Recording,
  results: Map<string, Result> = ran(r),
  old?: SpecRecord,
  wholeFile = false,
  kind: Run = { run: old ? 'part' : 'full', pin: false },
): SpecRecord {
  const out = record(t, S, r, results, old, 1, kind, treeMarks(t), wholeFile);
  expect(JSON.parse(JSON.stringify(out))).toStrictEqual(out);
  return out;
}

const decide = (t: Tree, r: SpecRecord | undefined, wholeFile = false) => {
  const d = why(t, S, r, treeMarks(t), wholeFile);
  expect(JSON.parse(JSON.stringify(d))).toStrictEqual(d);
  return d;
};

const reasons = (d: Decision | WholeFile) => {
  if ('file' in d) throw new Error('decided as a whole file');
  return d.reasons;
};

const nothing = (d: Decision | WholeFile) => {
  expect(d).not.toHaveProperty('file');
  if ('file' in d) return;
  expect([d.reasons, d.gone, d.fresh]).toEqual([{}, [], []]);
};

const TWO = `${HEAD}it('a', () => { used(); });\nit('b', () => { other(); });\n`;

describe('facts and what a change selects', () => {
  const t = build(TWO);
  const [a, b] = cbs(t) as [string, string];
  const r = recording({
    a: { name: 'a', cb: a, fns: [a, lib(t, 'used'), lib(t, 'helper')] },
    b: { name: 'b', cb: b, fns: [b, lib(t, 'other')] },
  });
  const first = rec(t, r);

  it('a test’s facts hold the closure of what ran in its window, and its own callback', () => {
    const keys = Object.keys(first.tests['a']!.facts);
    expect(keys).toEqual(
      expect.arrayContaining([a, lib(t, 'used'), lib(t, 'helper')]),
    );
    expect(keys).not.toContain(lib(t, 'other'));
    expect(first.tests['a']!.result).toEqual(PASS);
    expect(
      Object.values(first.tests['a']!.facts).every((h) =>
        /^[0-9a-f]{64}$/.test(h),
      ),
    ).toBe(true);
    const silent = rec(t, recording({ a: { name: 'a', cb: a, fns: [] } }));
    expect(silent.tests['a']!.fns).toEqual([a]);
    expect(Object.keys(silent.tests['a']!.facts)).toContain(a);
  });

  it('nothing changed: nothing runs', () => {
    nothing(decide(t, first));
    expect(decide(t, undefined)).toEqual({ file: [{ kind: 'no record' }] });
    expect(decide(t, { ...first, uncacheable: true })).toEqual({
      file: [{ kind: 'not reusable' }],
    });
  });

  it('a changed function it ran makes it stale with that unit as the reason; an unrelated change does not', () => {
    const edited = build(TWO, LIB.replace('return 1;', 'return 10;'));
    const d = decide(edited, first);
    expect(reasons(d)).toEqual({
      a: [{ kind: 'changed', unit: lib(t, 'helper') }],
    });
    expect(d).toMatchObject({ stale: ['a'] });
    const elsewhere = build(TWO, LIB.replace('return 3;', 'return 30;'));
    nothing(decide(elsewhere, first));
  });

  it('a changed load program decides the whole file: which module’s statement, or the order', () => {
    expect(decide(build(`${TWO}console.log(1);\n`), first)).toEqual({
      file: [{ kind: 'statement', module: S }],
    });
    expect(
      decide(build(TWO, `${LIB}export const z = Math.random();\n`), first),
    ).toEqual({
      file: [
        { kind: 'changed', unit: 'decl:lib.ts#z' },
        { kind: 'statement', module: 'lib.ts' },
      ],
    });
    const extra = {
      'p.ts': 'console.log("p");\n',
      'q.ts': 'console.log("q");\n',
    };
    const pq = build(`import './p';\nimport './q';\n${TWO}`, LIB, extra);
    const ordered = rec(pq, r);
    const qp = build(`import './q';\nimport './p';\n${TWO}`, LIB, extra);
    expect(decide(qp, ordered)).toEqual({ file: [{ kind: 'load order' }] });
    expect(
      first.programs['load']!.every(([, h]) => /^[0-9a-f]{64}$/.test(h)),
    ).toBe(true);
    expect(ordered.programs['load']!.map(([m]) => m)).toEqual(
      expect.arrayContaining(['p.ts', 'q.ts', S]),
    );
  });

  it('a new registration is fresh; a removed one is gone', () => {
    const more = build(`${TWO}it('c', () => {});\n`);
    expect(decide(more, first)).toEqual({
      reasons: {},
      gone: [],
      fresh: [cbs(more)[2]],
      stale: [],
    });
    const fewer = build(`${HEAD}it('a', () => { used(); });\n`);
    expect(decide(fewer, first)).toEqual({
      reasons: {},
      gone: ['b'],
      fresh: [],
      stale: [],
    });
  });

  it('uncovered: a changed unit no record depends on', () => {
    const edited = build(
      TWO,
      LIB.replace('return 3;', 'return 30;').replace('return 2;', 'return 20;'),
    );
    expect(uncovered(t.all(), edited, [first])).toEqual([lib(t, 'idle')]);
    expect(uncovered(t.all(), t, [first])).toEqual([]);
  });
});

const STATE = `${HEAD}it('w', () => { bump(); });\nit('r', () => { peek(); });\nit('x', () => { idle(); });\n`;

describe('tests that must run together', () => {
  const t = build(STATE);
  const [w, r, x] = cbs(t) as [string, string, string];
  const write = { [COUNTER]: { exposed: false, wrote: true } };
  const read = { [COUNTER]: { exposed: true, wrote: false } };
  const base = (over: Partial<Record<'w' | 'r' | 'x', Partial<T>>> = {}) =>
    recording({
      w: { name: 'w', cb: w, fns: [w, BUMP(t)], access: write, ...over.w },
      r: { name: 'r', cb: r, fns: [r, PEEK(t)], access: read, ...over.r },
      x: { name: 'x', cb: x, fns: [x, lib(t, 'idle')], ...over.x },
    });

  it('a group by exposure: one test writes a binding another reads first', () => {
    const got = rec(t, base());
    expect(got.groups).toEqual([['w', 'r']]);
    expect(got.wholeFile).toBe(false);
  });

  it('no group for a reset before the first read', () => {
    const reset = { [COUNTER]: { exposed: false, wrote: true } };
    expect(rec(t, base({ r: { access: reset } })).groups).toEqual([]);
  });

  it('a changed member makes the group stale and the others run with it', () => {
    const got = rec(t, base());
    const edited = build(STATE, LIB.replace('counter++;', 'counter += 2;'));
    const d = decide(edited, got);
    expect(reasons(d)).toEqual({
      w: [{ kind: 'changed', unit: BUMP(t) }],
      r: [{ kind: 'shares', with: ['w'] }],
    });
    expect(d).toMatchObject({ stale: ['r', 'w'] });
  });

  it('the order of a group’s members is a fact of the group', () => {
    const got = rec(t, base());
    const swapped = build(
      `${HEAD}it('r', () => { peek(); });\nit('w', () => { bump(); });\nit('x', () => { idle(); });\n`,
    );
    const d = decide(swapped, got);
    expect(reasons(d)).toEqual({
      w: [{ kind: 'order' }],
      r: [{ kind: 'order' }],
    });
    expect(d).toMatchObject({ stale: ['r', 'w'] });
  });

  it('a hook phase that reads what tests write makes the file whole', () => {
    const got = rec(t, recording(base().tests, { hooks: { '@before': read } }));
    expect(got.wholeFile).toBe(true);
    expect(got.groups).toEqual([['w', 'r', 'x']]);
    const edited = build(STATE, LIB.replace('return 3;', 'return 30;'));
    expect(reasons(decide(edited, got))).toEqual({
      x: [{ kind: 'changed', unit: lib(t, 'idle') }],
      w: [{ kind: 'shares', with: ['x'] }],
      r: [{ kind: 'shares', with: ['x'] }],
    });
    const more = build(`${STATE}it('n', () => {});\n`);
    expect(reasons(decide(more, got))).toEqual({
      w: [{ kind: 'whole file' }],
      r: [{ kind: 'whole file' }],
      x: [{ kind: 'whole file' }],
    });
  });

  it('stray, opaque and overlapping hooks each make the file whole', () => {
    expect(rec(t, recording(base().tests, { stray: true })).wholeFile).toBe(
      true,
    );
    expect(rec(t, recording(base().tests, { opaque: true })).wholeFile).toBe(
      true,
    );
    const overlapped = rec(
      t,
      recording(base().tests, {
        hooksOverlap: true,
        hooks: { '@before': read },
      }),
    );
    expect([overlapped.wholeFile, overlapped.hooks]).toEqual([true, {}]);
    const later = rec(t, base(), ran(base()), undefined);
    expect(later.wholeFile).toBe(false);
  });

  it('the user’s whole-file setting makes one group', () => {
    const got = rec(t, base({ r: { access: {} } }), undefined, undefined, true);
    expect(got.groups).toEqual([['w', 'r', 'x']]);
    expect(got.wholeFile).toBe(false);
    const edited = build(STATE, LIB.replace('return 3;', 'return 30;'));
    expect(Object.keys(reasons(decide(edited, got, true))).sort()).toEqual([
      'r',
      'w',
      'x',
    ]);
    const apart = rec(t, base({ r: { access: {} } }));
    expect(Object.keys(reasons(decide(edited, apart, false)))).toEqual(['x']);
  });
});

const suite = (hook: string) =>
  `describe('s', () => {\n  ${hook}it('b', () => {});\n  it('c', () => {});\n});\n`;
const placedFile = (hook: string, aFirst: boolean) =>
  aFirst
    ? `${HEAD}it('a', () => {});\n${suite(hook)}it('d', () => {});\n`
    : `${HEAD}${suite(hook)}it('a', () => {});\nit('d', () => {});\n`;

describe('where a test stands', () => {
  const ranSuite = (t: Tree, hook: boolean) => {
    const [a, b, c, d] = cbs(t) as [string, string, string, string];
    return recording(
      {
        a: { name: 'a', cb: a },
        's > b': { name: 's > b', suite: ['s'], cb: b },
        's > c': { name: 's > c', suite: ['s'], cb: c },
        d: { name: 'd', cb: d },
      },
      hook ? { anchors: { s: [b, c] }, hooks: { 's@before': {} } } : {},
    );
  };

  it('anchors: a test moved across a suite with a hook runs; across one without, nothing runs', () => {
    const hooked = build(placedFile('beforeAll(() => {});\n  ', true));
    const got = rec(hooked, ranSuite(hooked, true));
    expect(Object.keys(got.tests['a']!.facts)).toContain('position');
    const moved = build(placedFile('beforeAll(() => {});\n  ', false));
    expect(reasons(decide(moved, got))).toEqual({
      a: [{ kind: 'changed', unit: 'position' }],
    });
    const plain = build(placedFile('', true));
    const free = rec(plain, ranSuite(plain, false));
    nothing(decide(build(placedFile('', false)), free));
  });

  it('a suite whose hooks ran with no test placed makes the file whole', () => {
    const hooked = build(placedFile('beforeAll(() => {});\n  ', true));
    const r = ranSuite(hooked, true);
    const got = rec(hooked, { ...r, anchors: { s: [] } });
    expect(got.wholeFile).toBe(true);
  });

  it('neighbors of a concurrent test', () => {
    const file = (between: string) =>
      `${HEAD}it('a', () => {});\n${between}it.concurrent('b', () => {});\nit('c', () => {});\n`;
    const t = build(file(''));
    const [a, b, c] = cbs(t) as [string, string, string];
    const r = recording({
      a: { name: 'a', cb: a },
      b: { name: 'b', cb: b, concurrent: true },
      c: { name: 'c', cb: c },
    });
    const got = rec(t, r);
    const wedged = build(file("it('n', () => {});\n"));
    const d = decide(wedged, got);
    expect(reasons(d)).toEqual({
      b: [{ kind: 'changed', unit: 'neighbors' }],
    });
    expect(d).toMatchObject({ fresh: [cbs(wedged)[1]] });
    const lone = rec(
      t,
      recording({ ...r.tests, b: { ...r.tests['b']!, concurrent: false } }),
    );
    expect(reasons(decide(wedged, lone))).toEqual({});
  });

  it('tests that run together are one group (batches and overlaps)', () => {
    const t = build(TWO);
    const [a, b] = cbs(t) as [string, string];
    const r = recording({ a: { name: 'a', cb: a }, b: { name: 'b', cb: b } });
    expect(rec(t, { ...r, batches: [['a', 'b']] }).groups).toEqual([
      ['a', 'b'],
    ]);
    const seen = rec(t, { ...r, overlaps: [['b', 'a']] });
    expect(seen.groups).toEqual([['a', 'b']]);
    expect(
      rec(t, { ...r, overlaps: [['a', 'b']] }, ran(r), seen).overlaps,
    ).toEqual([['b', 'a']]);
  });

  it('two tests of one name from two registrations carry their order', () => {
    const file = (first: string, second: string) =>
      `${HEAD}${first}\n${second}\n`;
    const one = "it('t', () => { used(); });";
    const two = "test('t', () => { other(); });";
    const t = build(file(one, two));
    const [x, y] = cbs(t) as [string, string];
    const got = rec(
      t,
      recording({ t: { name: 't', cb: x }, 't#1': { name: 't', cb: y } }),
    );
    expect(Object.keys(got.tests['t']!.facts)).toContain('twins');
    const swapped = build(file(two, one));
    expect(reasons(decide(swapped, got))).toEqual({
      t: [{ kind: 'changed', unit: 'twins' }],
      't#1': [{ kind: 'changed', unit: 'twins' }],
    });
  });

  it('a recorded name whose callback is another registration: a new test, recorded afresh', () => {
    const t = build(`${HEAD}it('a', () => { used(); });\n`);
    const [x] = cbs(t) as [string];
    const first = rec(
      t,
      recording({ a: { name: 'a', cb: x, fns: [x, lib(t, 'used')] } }),
    );
    const v2 = build(
      `${HEAD}it.skip('a', () => {});\nit('a', () => { used(); });\n`,
    );
    const [y, same] = cbs(v2) as [string, string];
    expect(same).toBe(x);
    expect(decide(v2, first)).toMatchObject({
      reasons: {},
      gone: [],
      fresh: [y],
    });
    const r2 = recording({
      a: { name: 'a', cb: y, skipped: true },
      'a#1': { name: 'a', cb: x },
    });
    const got = rec(v2, r2, ran(r2, { a: SKIP }), first);
    expect(got.tests['a']).toMatchObject({ cb: y, skipped: true, fns: [y] });
    expect(got.tests['a']!.result).toBeUndefined();
    expect(got.tests['a#1']).toMatchObject({ cb: x, fns: [x], result: PASS });
  });
});

describe('what may be reported again', () => {
  const t = build(TWO);
  const [a, b] = cbs(t) as [string, string];
  const r = recording({ a: { name: 'a', cb: a }, b: { name: 'b', cb: b } });
  const assertion: Result = {
    state: 'fail',
    errors: [{ name: 'AssertionError', message: 'expected 1 to be 2' }],
  };
  const thrown: Result = {
    state: 'fail',
    errors: [{ name: 'TypeError', message: 'x is not a function' }],
  };

  it('a marked test and a marked file', () => {
    const file = `${HEAD}it('a', () => { used(); });\n// alibi-always-run\nit('b', () => { other(); });\n`;
    const m = build(file);
    const [ma, mb] = cbs(m) as [string, string];
    const got = rec(
      m,
      recording({ a: { name: 'a', cb: ma }, b: { name: 'b', cb: mb } }),
    );
    expect([got.tests['a']!.result, got.tests['b']!.result]).toEqual([
      PASS,
      undefined,
    ]);
    expect(reasons(decide(m, got))).toEqual({ b: [{ kind: 'marked' }] });
    const whole = build(`// alibi-always-run\n${TWO}`);
    expect(
      decide(
        whole,
        rec(whole, recording({ a: { name: 'a', cb: cbs(whole)[0] } })),
      ),
    ).toEqual({ file: [{ kind: 'marked' }] });
  });

  it('a file that loads a mock the tool cannot follow runs whole for that reason, not as marked; the mark or a glob wins', () => {
    const mocked = `${HEAD}import { vi } from 'vitest';\nvi.mock(name);\nit('a', () => { used(); });\n`;
    const m = build(mocked);
    const got = rec(m, recording({ a: { name: 'a', cb: cbs(m)[0] } }));
    expect(decide(m, got)).toEqual({ file: [{ kind: 'unfollowed' }] });
    expect(
      why(
        m,
        S,
        got,
        treeMarks(m, (p) => p === S),
      ),
    ).toEqual({
      file: [{ kind: 'marked' }],
    });
    const both = build(`// alibi-always-run\n${mocked}`);
    expect(
      decide(
        both,
        rec(both, recording({ a: { name: 'a', cb: cbs(both)[0] } })),
      ),
    ).toEqual({ file: [{ kind: 'marked' }] });
  });

  it('the alwaysRun globs: a matched spec is a marked file; a matched module marks tests from no registration', () => {
    const r2 = recording({ 'h~0': { name: 'h' }, a: { name: 'a', cb: a } });
    const plain = rec(t, r2);
    expect(plain.tests['h~0']!.result).toEqual(PASS);
    const bySpec = treeMarks(t, (path) => path === S);
    expect(why(t, S, plain, bySpec)).toEqual({ file: [{ kind: 'marked' }] });
    const byLib = treeMarks(t, (path) => path === 'lib.ts');
    expect(byLib.file(S)).toBe(false);
    const got = record(
      t,
      S,
      r2,
      ran(r2),
      undefined,
      1,
      { run: 'full', pin: false },
      byLib,
    );
    expect([got.tests['h~0']!.result, got.tests['a']!.result]).toEqual([
      undefined,
      PASS,
    ]);
    expect(reasons(why(t, S, got, byLib))).toEqual({
      'h~0': [{ kind: 'marked' }],
    });
  });

  it('a test from no registration counts as marked when its file loads a mark', () => {
    const m = build(TWO, `// alibi-always-run\n${LIB}`);
    const got = rec(
      m,
      recording({ 'h~0': { name: 'h' }, a: { name: 'a', cb: cbs(m)[0] } }),
    );
    expect(got.loose).toBe(true);
    expect(got.tests['h~0']!.result).toBeUndefined();
    expect(reasons(decide(m, got))['h~0']).toEqual([{ kind: 'marked' }]);
  });

  it('a test with no reusable result, a fresh failure, a timed-out window', () => {
    const got = rec(t, r, ran(r, { a: thrown, b: assertion }));
    expect(got.tests['a']).toMatchObject({ last: thrown });
    expect(got.tests['b']).toMatchObject({ last: assertion });
    expect([got.tests['a']!.result, got.tests['b']!.result]).toEqual([
      undefined,
      undefined,
    ]);
    expect(reasons(decide(t, got))).toEqual({
      a: [{ kind: 'not reusable' }],
      b: [{ kind: 'not reusable' }],
    });
    const late = rec(
      t,
      recording({ ...r.tests, a: { ...r.tests['a']!, timedOut: true } }),
    );
    expect([late.tests['a']!.result, late.tests['a']!.last]).toEqual([
      undefined,
      PASS,
    ]);
    expect(late.tests['b']!.result).toEqual(PASS);
  });

  it('an unnamed import: in a test’s window, and at file level', () => {
    const own = rec(
      t,
      recording({ ...r.tests, a: { ...r.tests['a']!, unnamed: true } }),
    );
    expect([own.tests['a']!.result, own.tests['b']!.result]).toEqual([
      undefined,
      PASS,
    ]);
    const file = rec(t, recording(r.tests, { unnamed: true }));
    expect([file.tests['a']!.result, file.tests['b']!.result]).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('a skipped test keeps the record of its last real run', () => {
    const first = rec(t, r);
    const again = recording({
      ...r.tests,
      a: {
        ...r.tests['a']!,
        skipped: true,
        window: false,
        fns: [lib(t, 'idle')],
      },
    });
    const got = rec(t, again, ran(again, { a: SKIP }), first);
    expect(got.tests['a']).toMatchObject({
      skipped: true,
      result: PASS,
      last: PASS,
      fns: [a],
    });
  });

  it('records accumulate: a test that touched something new on unchanged inputs keeps both', () => {
    const first = rec(
      t,
      recording({
        a: { name: 'a', cb: a, fns: [a, lib(t, 'other')] },
        b: { name: 'b', cb: b },
      }),
    );
    nothing(decide(t, first));
    const second = recording({
      a: { name: 'a', cb: a, fns: [a, lib(t, 'used')] },
      b: { name: 'b', cb: b },
    });
    const got = rec(t, second, ran(second, {}), first);
    expect(got.tests['a']!.fns).toEqual(
      [a, lib(t, 'other'), lib(t, 'used')].sort(),
    );
    expect(Object.keys(got.tests['a']!.facts)).toEqual(
      expect.arrayContaining([
        lib(t, 'other'),
        lib(t, 'used'),
        'decl:lib.ts#helper',
      ]),
    );
    const edited = build(TWO, LIB.replace('return 2;', 'return 20;'));
    expect(reasons(decide(edited, got))).toEqual({
      a: [{ kind: 'changed', unit: lib(t, 'other') }],
    });
    const fresh = rec(edited, second, ran(second), got);
    expect(fresh.tests['a']!.fns).toEqual([a, lib(t, 'used')].sort());
    expect(fresh.verified).toEqual({ a: 1, b: 1 });
  });

  it('a part run: a test that did not run keeps its record; the pin is kept or set', () => {
    const first = rec(t, r);
    const part = rec(t, r, new Map([['a', PASS]]), first);
    expect(part.tests['b']).toEqual(first.tests['b']);
    expect(part.pinned).toBe(false);
    const pinned = rec(t, r, new Map([['a', PASS]]), first, false, {
      run: 'part',
      pin: true,
    });
    expect([pinned.pinned, pinned.wholeFile]).toEqual([true, true]);
    expect(() =>
      rec(t, r, ran(r), undefined, false, { run: 'part', pin: false }),
    ).toThrow(/no record/);
    const edited = build(`${TWO}console.log(1);\n`);
    expect(() =>
      rec(edited, r, ran(r), first, false, { run: 'part', pin: false }),
    ).toThrow(/whole file/);
  });

  it('a full run after a part decision starts over: only the pin and the flaky tests are carried', () => {
    const wide = recording({
      a: { name: 'a', cb: a, fns: [a, lib(t, 'other')] },
      b: { name: 'b', cb: b },
    });
    const first = rec(t, wide);
    const old = { ...first, flaky: ['b'] };
    const full = rec(t, r, new Map([['a', PASS]]), old, false, {
      run: 'full',
      pin: true,
    });
    expect(full.tests['b']).toBeUndefined();
    expect(full.tests['a']!.fns).toEqual([a]);
    expect([full.pinned, full.flaky, full.wholeFile]).toEqual([
      true,
      ['b'],
      true,
    ]);
    const kept = rec(t, r, ran(r), { ...first, pinned: true }, false, {
      run: 'full',
      pin: false,
    });
    expect(kept.pinned).toBe(true);
    expect(
      rec(t, r, ran(r), first, false, { run: 'full', pin: false }).pinned,
    ).toBe(false);
  });

  it('a pin set by a run that kept no record lasts through such runs: the next clean run is whole-file', () => {
    const first = rec(t, r);
    const none = recording({});
    const errored = {
      ...rec(t, none, new Map(), first, false, { run: 'full', pin: true }),
      uncacheable: true,
    };
    const again = {
      ...rec(t, none, new Map(), errored, false, { run: 'full', pin: false }),
      uncacheable: true,
    };
    expect([errored.pinned, again.pinned]).toEqual([true, true]);
    const clean = rec(t, r, ran(r), again, false, { run: 'full', pin: false });
    expect([clean.pinned, clean.wholeFile, clean.groups]).toEqual([
      true,
      true,
      [['a', 'b']],
    ]);
  });

  it('a failure with no error is not reusable', () => {
    const got = rec(t, r, ran(r, { a: { state: 'fail', errors: [] } }));
    expect(got.tests['a']!.result).toBeUndefined();
    expect(got.tests['a']!.last).toEqual({ state: 'fail', errors: [] });
  });

  it('an import target the tool could not place: no test of the file is reused', () => {
    const got = rec(
      t,
      recording(r.tests, { unplaced: ['a.spec.ts:40\n./gone'] }),
    );
    expect([got.tests['a']!.result, got.tests['b']!.result]).toEqual([
      undefined,
      undefined,
    ]);
    expect(got.unplaced).toEqual(['a.spec.ts:40\n./gone']);
    const noted = rec(t, recording(r.tests, { notes: ['n'] }));
    expect([noted.tests['a']!.result, noted.tests['b']!.result]).toEqual([
      PASS,
      PASS,
    ]);
  });

  it('a marker the tree does not know: no test of the file is reused, and why says so', () => {
    const got = rec(t, recording(r.tests, { lost: ['lib.ts:999'] }));
    expect([got.tests['a']!.result, got.tests['b']!.result]).toEqual([
      undefined,
      undefined,
    ]);
    expect(got.lost).toEqual(['lib.ts:999']);
    expect(reasons(decide(t, got))).toEqual({
      a: [{ kind: 'not reusable' }],
      b: [{ kind: 'not reusable' }],
    });
  });

  it('dropped binding keys change nothing in the record', () => {
    const plain = rec(t, r);
    const noted = rec(t, recording(r.tests, { dropped: ['a.spec.ts:77'] }));
    expect(noted).toStrictEqual(plain);
  });

  it('a result for a test with no window throws, naming it, unless it is a skip', () => {
    const closed = recording({
      ...r.tests,
      b: { ...r.tests['b']!, window: false },
    });
    expect(() => rec(t, closed)).toThrow(/"b"/);
    expect(() => rec(t, closed, ran(closed), rec(t, r))).toThrow(/"b"/);
    const skipped = rec(t, closed, ran(closed, { b: SKIP }));
    expect(skipped.tests['b']).toMatchObject({ fns: [b], skipped: false });
    const quiet = recording({ ...r.tests, b: { ...r.tests['b']!, fns: [] } });
    expect(rec(t, quiet).tests['b']!.fns).toEqual([b]);
    const unreported = rec(t, r, new Map([['a', PASS]]));
    expect(unreported.tests['b']).toBeUndefined();
    expect(unreported.order).toEqual(['a', 'b']);
  });

  it('a result for a test the recording does not hold throws, naming it', () => {
    const results = new Map([...ran(r), ['ghost', PASS]]);
    expect(() => rec(t, r, results)).toThrow(/"ghost"/);
    expect(() => rec(t, r, results, rec(t, r))).toThrow(/"ghost"/);
  });
});

describe('what a test read from disk', () => {
  const t = build(TWO);
  const [a, b] = cbs(t) as [string, string];
  const two = (
    readA: string[],
    readB: string[] = [],
    over: Partial<Recording> = {},
  ) =>
    recording(
      {
        a: {
          name: 'a',
          cb: a,
          fns: [a],
          ...(readA.length ? { fs: readA } : {}),
        },
        b: {
          name: 'b',
          cb: b,
          fns: [b],
          ...(readB.length ? { fs: readB } : {}),
        },
      },
      over,
    );
  const root = () => realpathSync(mkdtempSync(join(tmpdir(), 'alibi-reads-')));
  const now = (dir: string) => (key: string) => disk(dir).fact(key);
  const keep = (
    dir: string,
    r: Recording,
    old?: SpecRecord,
    results = ran(r),
  ) =>
    record(
      t,
      S,
      r,
      results,
      old,
      1,
      { run: old ? 'part' : 'full', pin: false },
      treeMarks(t),
      false,
      now(dir),
    );
  const ask = (dir: string, r: SpecRecord) =>
    why(t, S, r, treeMarks(t), false, now(dir));

  it('a test that read a file runs when it changes, with the fact as its reason; a test that did not read it does not', () => {
    const dir = root();
    writeFileSync(join(dir, 'data.txt'), 'one');
    const first = keep(dir, two(['content:data.txt']));
    expect(first.tests['a']!.result).toEqual(PASS);
    expect(first.tests['a']!.fs).toEqual(['content:data.txt']);
    expect(first.tests['a']!.facts['fs:content:data.txt']).toBe(
      disk(dir).fact('content:data.txt'),
    );
    nothing(ask(dir, first));
    writeFileSync(join(dir, 'data.txt'), 'two');
    expect(reasons(ask(dir, first))).toEqual({
      a: [{ kind: 'changed', unit: 'fs:content:data.txt' }],
    });
  });

  it('a listing runs again when a file is added, and a recursive listing when one is added deep down', () => {
    const dir = root();
    mkdirSync(join(dir, 'd', 'deep'), { recursive: true });
    const first = keep(dir, two(['listing:d'], ['subtree:d']));
    writeFileSync(join(dir, 'd', 'deep', 'x.txt'), 'x');
    expect(reasons(ask(dir, first))).toEqual({
      b: [{ kind: 'changed', unit: 'fs:subtree:d' }],
    });
    writeFileSync(join(dir, 'd', 'y.txt'), 'y');
    expect(reasons(ask(dir, first))).toEqual({
      a: [{ kind: 'changed', unit: 'fs:listing:d' }],
      b: [{ kind: 'changed', unit: 'fs:subtree:d' }],
    });
  });

  it('presence flips both ways', () => {
    const dir = root();
    const gone = keep(dir, two(['presence:p']));
    writeFileSync(join(dir, 'p'), '');
    expect(reasons(ask(dir, gone))).toEqual({
      a: [{ kind: 'changed', unit: 'fs:presence:p' }],
    });
    const there = keep(dir, two(['presence:p']));
    nothing(ask(dir, there));
    unlinkSync(join(dir, 'p'));
    expect(reasons(ask(dir, there))).toEqual({
      a: [{ kind: 'changed', unit: 'fs:presence:p' }],
    });
    mkdirSync(join(dir, 'p'));
    expect(reasons(ask(dir, there))).toEqual({
      a: [{ kind: 'changed', unit: 'fs:presence:p' }],
    });
    rmdirSync(join(dir, 'p'));
    nothing(ask(dir, gone));
  });

  it('a file that appears holding the word for absent is not the absent file the test read', () => {
    const dir = root();
    const first = keep(dir, two(['content:w.txt']));
    expect(first.tests['a']!.facts['fs:content:w.txt']).toBe('absent');
    writeFileSync(join(dir, 'w.txt'), 'absent');
    expect(reasons(ask(dir, first))).toEqual({
      a: [{ kind: 'changed', unit: 'fs:content:w.txt' }],
    });
  });

  it('a read of the file, in a hook or while a module loads, runs the whole file when it changes', () => {
    const dir = root();
    writeFileSync(join(dir, 'setup.json'), '{}');
    const first = keep(dir, two([], [], { fs: ['content:setup.json'] }));
    expect(first.fs).toEqual(['content:setup.json']);
    expect(first.facts['fs:content:setup.json']).toBeDefined();
    nothing(ask(dir, first));
    writeFileSync(join(dir, 'setup.json'), '{"a":1}');
    expect(ask(dir, first)).toEqual({
      file: [{ kind: 'changed', unit: 'fs:content:setup.json' }],
    });
  });

  it("a test that read a path its file's run wrote keeps no result, and says why; the next run that only reads does", () => {
    const dir = root();
    const r = two(
      ['content:out/a.txt', 'presence:out'],
      ['content:other.txt'],
      {
        wrote: ['out/a.txt'],
      },
    );
    const first = keep(dir, r);
    expect(first.tests['a']!.result).toBeUndefined();
    expect(first.tests['a']!.written).toEqual([
      'content:out/a.txt',
      'presence:out',
    ]);
    expect(first.tests['b']!.result).toEqual(PASS);
    expect(first.tests['b']).not.toHaveProperty('written');
    expect(reasons(ask(dir, first))).toEqual({ a: [{ kind: 'not reusable' }] });
    const again = keep(
      dir,
      two(['content:out/a.txt', 'presence:out'], ['content:other.txt']),
      first,
    );
    expect(again.tests['a']!.result).toEqual(PASS);
    expect(again.tests['a']).not.toHaveProperty('written');
  });

  it('a file-level read of a path the run wrote keeps no result of the file; a write under a listed folder counts too', () => {
    const dir = root();
    const r = two(['content:x.txt'], [], {
      fs: ['listing:__snapshots__'],
      wrote: ['__snapshots__/a.spec.ts.snap'],
    });
    const first = keep(dir, r);
    expect(first.written).toEqual(['listing:__snapshots__']);
    expect(first.tests['a']!.result).toBeUndefined();
    expect(first.tests['b']!.result).toBeUndefined();
    expect(reasons(ask(dir, first))).toEqual({
      a: [{ kind: 'not reusable' }],
      b: [{ kind: 'not reusable' }],
    });
    const next = keep(
      dir,
      two(['content:x.txt'], [], { fs: ['listing:__snapshots__'] }),
      first,
    );
    expect(next).not.toHaveProperty('written');
    expect(next.tests['a']!.result).toEqual(PASS);
    nothing(ask(dir, next));
  });

  it('a presence read of the workspace root, the folder that holds the spec, is not touched by a write below it', () => {
    const dir = root();
    const file = keep(
      dir,
      two(['content:x.txt'], [], {
        fs: ['presence:.'],
        wrote: ['out/x.txt'],
      }),
    );
    expect(file).not.toHaveProperty('written');
    expect(file.tests['a']!.result).toEqual(PASS);
    expect(file.tests['b']!.result).toEqual(PASS);
    nothing(ask(dir, file));
    const test = keep(dir, two(['presence:.'], [], { wrote: ['out/x.txt'] }));
    expect(test.tests['a']).not.toHaveProperty('written');
    expect(test.tests['a']!.result).toEqual(PASS);
  });

  it('a write to the workspace root itself still touches a presence read of it', () => {
    const dir = root();
    const file = keep(dir, two([], [], { fs: ['presence:.'], wrote: ['.'] }));
    expect(file.written).toEqual(['presence:.']);
    expect(file.tests['a']!.result).toBeUndefined();
    expect(file.tests['b']!.result).toBeUndefined();
    const test = keep(dir, two(['presence:.'], [], { wrote: ['.'] }));
    expect(test.tests['a']!.written).toEqual(['presence:.']);
    expect(test.tests['a']!.result).toBeUndefined();
  });

  it('a presence read of a folder that does not hold the spec is touched by a write below it', () => {
    const dir = root();
    const file = keep(
      dir,
      two([], [], { fs: ['presence:out'], wrote: ['out/x.txt'] }),
    );
    expect(file.written).toEqual(['presence:out']);
    expect(file.tests['a']!.result).toBeUndefined();
    expect(file.tests['b']!.result).toBeUndefined();
  });

  it('a read of the root other than its presence is touched by a write anywhere below it', () => {
    const dir = root();
    for (const kind of ['content', 'listing', 'subtree', 'contents']) {
      const file = keep(
        dir,
        two([], [], { fs: [`${kind}:.`], wrote: ['out/deep/x.txt'] }),
      );
      expect(file.written).toEqual([`${kind}:.`]);
      expect(file.tests['a']!.result).toBeUndefined();
      const test = keep(
        dir,
        two([`${kind}:.`], [], { wrote: ['out/deep/x.txt'] }),
      );
      expect(test.tests['a']!.written).toEqual([`${kind}:.`]);
      expect(test.tests['a']!.result).toBeUndefined();
    }
  });

  const at = (
    dir: string,
    r: Recording,
    specAt: string | undefined,
    old?: SpecRecord,
  ) =>
    record(
      t,
      S,
      r,
      ran(r),
      old,
      1,
      { run: old ? 'part' : 'full', pin: false },
      treeMarks(t),
      false,
      now(dir),
      specAt,
    );
  const HERE = 'pkg/src/a.spec.ts';
  const HOLDERS = ['.', 'pkg', 'pkg/src'];

  it.each(['presence', 'real', 'link'])(
    'a %s read of a folder that holds the spec is not touched by a write below it, for the file and a test',
    (kind) => {
      const dir = root();
      for (const folder of HOLDERS) {
        const key = `${kind}:${folder}`;
        const wrote = ['pkg/src/out/x.txt', 'pkg/out.txt'].filter(
          (w) => w.startsWith(`${folder}/`) || folder === '.',
        );
        const file = at(dir, two([], [], { fs: [key], wrote }), HERE);
        expect([key, file.written]).toEqual([key, undefined]);
        expect(file.tests['a']!.result).toEqual(PASS);
        const test = at(dir, two([key], [], { wrote }), HERE);
        expect([key, test.tests['a']!.written]).toEqual([key, undefined]);
        expect(test.tests['a']!.result).toEqual(PASS);
        const part = at(dir, two([key], [], { wrote }), HERE, test);
        expect([key, part.tests['a']!.written]).toEqual([key, undefined]);
      }
    },
  );

  it.each(['presence', 'real', 'link'])(
    'a %s read of a folder that holds the spec is touched by a write to it or above it',
    (kind) => {
      const dir = root();
      for (const [folder, w] of [
        ['pkg/src', 'pkg/src'],
        ['pkg/src', 'pkg'],
        ['pkg/src', '.'],
        ['pkg', 'pkg'],
        ['.', '.'],
      ] as const) {
        const key = `${kind}:${folder}`;
        const file = at(dir, two([], [], { fs: [key], wrote: [w] }), HERE);
        expect([key, w, file.written]).toEqual([key, w, [key]]);
        expect(file.tests['a']!.result).toBeUndefined();
        const test = at(dir, two([key], [], { wrote: [w] }), HERE);
        expect([key, w, test.tests['a']!.written]).toEqual([key, w, [key]]);
        expect(test.tests['a']!.result).toBeUndefined();
      }
    },
  );

  it.each(['presence', 'real', 'link'])(
    'a %s read of a folder that does not hold the spec, or of a path below a holder, is touched by a write below it',
    (kind) => {
      const dir = root();
      for (const folder of ['pkg/other', 'pkg/src/out', 'other']) {
        const key = `${kind}:${folder}`;
        const wrote = [`${folder}/x.txt`];
        const file = at(dir, two([], [], { fs: [key], wrote }), HERE);
        expect([key, file.written]).toEqual([key, [key]]);
        const test = at(dir, two([key], [], { wrote }), HERE);
        expect([key, test.tests['a']!.written]).toEqual([key, [key]]);
      }
    },
  );

  it.each(['content', 'listing', 'subtree', 'contents', 'stat'])(
    'a %s read of a folder that holds the spec keeps being touched by a write below it',
    (kind) => {
      const dir = root();
      for (const folder of HOLDERS) {
        const key = `${kind}:${folder}`;
        const wrote = ['pkg/src/out/x.txt'];
        const file = at(dir, two([], [], { fs: [key], wrote }), HERE);
        expect([key, file.written]).toEqual([key, [key]]);
        const test = at(dir, two([key], [], { wrote }), HERE);
        expect([key, test.tests['a']!.written]).toEqual([key, [key]]);
      }
    },
  );

  it("without the spec file's place, or with a place that is no path, only the root's presence is kept from a write below it", () => {
    const dir = root();
    for (const specAt of [undefined, '../a.spec.ts', '/abs/a.spec.ts', '']) {
      const keys = [
        'presence:.',
        'real:.',
        'link:.',
        'presence:pkg',
        'real:pkg',
      ];
      const r = two([], [], { fs: keys, wrote: ['pkg/src/x.txt'] });
      expect([specAt, at(dir, r, specAt).written]).toEqual([
        specAt,
        ['real:.', 'link:.', 'presence:pkg', 'real:pkg'],
      ]);
    }
  });

  it('a spec at the workspace root has the root alone as its folder', () => {
    const dir = root();
    const keys = ['presence:.', 'real:.', 'link:.', 'presence:out'];
    const r = two([], [], { fs: keys, wrote: ['out/x.txt'] });
    expect(at(dir, r, S).written).toEqual(['presence:out']);
  });

  it('with no way to take a fact, a test that read keeps no result and nothing of the disk is compared', () => {
    const r = two(['content:data.txt']);
    const out = rec(t, r);
    expect(out.tests['a']!.result).toBeUndefined();
    expect(out.tests['b']!.result).toEqual(PASS);
    expect(
      Object.keys(out.tests['a']!.facts).some((k) => k.startsWith('fs:')),
    ).toBe(false);
    const file = rec(t, two([], [], { fs: ['presence:x'] }));
    expect(file.tests['b']!.result).toBeUndefined();
  });

  it('a worker that could not see the disk keeps no result of the file', () => {
    const out = rec(t, two([], [], { blind: true }));
    expect(out.blind).toBe(true);
    expect(out.tests['a']!.result).toBeUndefined();
  });

  it('a test that runs again on unchanged inputs adds what it read now to what it read before', () => {
    const dir = root();
    for (const n of ['one', 'two', 'b'])
      writeFileSync(join(dir, `${n}.txt`), n);
    const first = keep(dir, two(['content:one.txt'], ['content:b.txt']));
    writeFileSync(join(dir, 'b.txt'), 'b!');
    expect(reasons(ask(dir, first))).toEqual({
      b: [{ kind: 'changed', unit: 'fs:content:b.txt' }],
    });
    const part = keep(dir, two(['content:two.txt'], ['content:b.txt']), first);
    expect(part.tests['a']!.fs).toEqual(['content:one.txt', 'content:two.txt']);
    expect(part.tests['b']!.fs).toEqual(['content:b.txt']);
    nothing(ask(dir, part));
    writeFileSync(join(dir, 'one.txt'), '1!');
    expect(reasons(ask(dir, part))).toEqual({
      a: [{ kind: 'changed', unit: 'fs:content:one.txt' }],
    });
  });
});

describe('a binding that gains or loses its first writer', () => {
  const OWN = (w: string) =>
    `${HEAD}let count = 0;\nit('w', () => { ${w} });\nit('r', () => { count; });\nit('x', () => { idle(); });\n`;
  const first = (t: Tree) => {
    const [w, r, x] = cbs(t) as [string, string, string];
    return rec(
      t,
      recording({
        w: { name: 'w', cb: w },
        r: { name: 'r', cb: r },
        x: { name: 'x', cb: x, fns: [x, lib(t, 'idle')] },
      }),
    );
  };
  const COUNT = `decl:${S}#count`;

  it('a module-level `let` of the spec file: its reader runs with the declaration as the reason', () => {
    const t = build(OWN(''));
    const was = first(t);
    const edited = build(OWN('count = 1;'));
    expect(reasons(decide(edited, was))).toEqual({
      w: expect.arrayContaining([{ kind: 'changed', unit: cbs(t)[0] }]),
      r: [{ kind: 'changed', unit: COUNT }],
    });
  });

  it('the other way: the last writer removed', () => {
    const t = build(OWN('count = 1;'));
    const was = first(t);
    const edited = build(OWN(''));
    expect(reasons(decide(edited, was))).toEqual({
      w: expect.arrayContaining([{ kind: 'changed', unit: cbs(t)[0] }]),
      r: [{ kind: 'changed', unit: COUNT }],
    });
  });

  it('an imported binding whose first write is added in its own module', () => {
    const LIB2 = (body: string) =>
      `export let n = 0;\nexport const get = () => n;\nexport function touch() { ${body}return 0; }\n`;
    const SPEC = `import { it } from 'vitest';\nimport { get, touch } from './lib';\nit('w', () => { touch(); });\nit('r', () => { get(); });\n`;
    const t = build(SPEC, LIB2(''));
    const [w, r] = cbs(t) as [string, string];
    const touch = unitAt(t, 'lib.ts', LIB2(''), 'function touch');
    const get = unitAt(t, 'lib.ts', LIB2(''), '() => n');
    const was = rec(
      t,
      recording({
        w: { name: 'w', cb: w, fns: [w, touch] },
        r: { name: 'r', cb: r, fns: [r, get] },
      }),
    );
    nothing(decide(build(SPEC, LIB2('')), was));
    expect(reasons(decide(build(SPEC, LIB2('n = 1; ')), was))).toEqual({
      w: expect.arrayContaining([{ kind: 'changed', unit: touch }]),
      r: [{ kind: 'changed', unit: 'decl:lib.ts#n' }],
    });
  });

  it('a property write through an imported `const` object', () => {
    const BOX = 'export const box = { x: 0 };\n';
    const SPEC = (w: string) =>
      `import { it } from 'vitest';\nimport { box } from './lib';\nit('w', () => { ${w} });\nit('r', () => { box.x; });\n`;
    const t = build(SPEC(''), BOX);
    const [w, r] = cbs(t) as [string, string];
    const was = rec(
      t,
      recording({ w: { name: 'w', cb: w }, r: { name: 'r', cb: r } }),
    );
    expect(reasons(decide(build(SPEC('box.x = 1;'), BOX), was))).toEqual({
      w: expect.arrayContaining([{ kind: 'changed', unit: w }]),
      r: [{ kind: 'changed', unit: 'decl:lib.ts#box' }],
    });
  });

  it('a module’s object written through a namespace: a test that read the namespace runs on its exports', () => {
    const SPEC = (w: string) =>
      `import { it } from 'vitest';\nimport * as ns from './lib';\nit('w', () => { ${w} });\nit('r', () => { Object.keys(ns); });\n`;
    const t = build(SPEC(''), 'export const a = 1;\n');
    const [w, r] = cbs(t) as [string, string];
    const was = rec(
      t,
      recording({
        w: { name: 'w', cb: w },
        r: { name: 'r', cb: r, expands: ['lib.ts'] },
      }),
    );
    expect(
      reasons(
        decide(
          build(SPEC('(ns as any).extra = 1;'), 'export const a = 1;\n'),
          was,
        ),
      ),
    ).toEqual({
      w: expect.arrayContaining([{ kind: 'changed', unit: w }]),
      r: [{ kind: 'changed', unit: 'exports:lib.ts' }],
    });
  });
});

describe('a spec file whose load reaches another spec file', () => {
  const O = 'o.spec.ts';
  const OTHER = `import { it } from 'vitest';\nit('two', () => {});\n`;
  const SPECS = [S, O];
  const mine = (t: Tree, over: Partial<Recording> = {}) => {
    const [a] = cbs(t) as [string];
    return rec(t, recording({ a: { name: 'a', cb: a } }, over));
  };
  const LOADS = { file: [{ kind: 'loads a spec', spec: O }] };

  it('a static import of a spec', () => {
    const t = build(
      `import './o.spec';\n${HEAD}it('a', () => {});\n`,
      LIB,
      { [O]: OTHER },
      SPECS,
    );
    expect(decide(t, mine(t))).toEqual(LOADS);
  });

  it('a spec reached through a helper module', () => {
    const t = build(
      `import './h';\n${HEAD}it('a', () => {});\n`,
      LIB,
      { [O]: OTHER, 'h.ts': "import './o.spec';\n" },
      SPECS,
    );
    expect(decide(t, mine(t))).toEqual(LOADS);
  });

  it('a spec loaded through `import()` in one test', () => {
    const t = build(`${HEAD}it('a', () => {});\n`, LIB, { [O]: OTHER }, SPECS);
    nothing(decide(t, mine(t)));
    expect(decide(t, mine(t, { dynRoots: [O] }))).toEqual(LOADS);
  });

  it('the imported spec alone is reusable', () => {
    const t = build(
      `import './o.spec';\n${HEAD}it('a', () => {});\n`,
      LIB,
      { [O]: OTHER },
      SPECS,
    );
    const [two] = t.registered(O) as [string];
    const r = recording({ two: { name: 'two', cb: two } }, { spec: O });
    const out = record(t, O, r, ran(r), undefined, 1, {
      run: 'full',
      pin: false,
    });
    expect(why(t, O, out)).toEqual({
      reasons: {},
      gone: [],
      fresh: [],
      stale: [],
    });
  });
});

describe('a test inside a suite that shuffles', () => {
  const run = (spec: string, tests: Record<string, T>) => {
    const t = build(spec);
    const [...all] = cbs(t);
    const named = Object.fromEntries(
      Object.entries(tests).map(([id, x], n) => [id, { ...x, cb: all[n] }]),
    );
    return decide(t, rec(t, recording(named)));
  };

  it('`describe.shuffle`: its tests always run; a test outside it is reusable', () => {
    const d = run(
      `${HEAD}describe.shuffle('s', () => {\n  it('a', () => {});\n  it('b', () => {});\n});\nit('c', () => {});\n`,
      {
        's > a': { name: 'a', suite: ['s'] },
        's > b': { name: 'b', suite: ['s'] },
        c: { name: 'c' },
      },
    );
    expect(reasons(d)).toEqual({
      's > a': [{ kind: 'shuffled' }],
      's > b': [{ kind: 'shuffled' }],
    });
  });

  it('nested suites: a test in a suite inside one that shuffles', () => {
    const d = run(
      `${HEAD}describe.shuffle('s', () => {\n  describe('in', () => {\n    it('a', () => {});\n  });\n});\ndescribe('t', () => {\n  it('b', () => {});\n});\n`,
      {
        's > in > a': { name: 'a', suite: ['s', 'in'] },
        't > b': { name: 'b', suite: ['t'] },
      },
    );
    expect(reasons(d)).toEqual({ 's > in > a': [{ kind: 'shuffled' }] });
  });

  it('`{ shuffle: true }` written in place', () => {
    const d = run(
      `${HEAD}describe('s', { shuffle: true }, () => {\n  it('a', () => {});\n});\nit('c', () => {});\n`,
      { 's > a': { name: 'a', suite: ['s'] }, c: { name: 'c' } },
    );
    expect(reasons(d)).toEqual({ 's > a': [{ kind: 'shuffled' }] });
  });

  const HELPED = `${HEAD}import { made } from './h';\nmade('s');\nit('c', () => {});\n`;

  it('the runner says so: the record keeps it and the test always runs, a test from no registration too', () => {
    const t = build(HELPED, LIB, {
      'h.ts': 'export const made = (n: string) => n;\n',
    });
    const [c] = cbs(t) as [string];
    const was = rec(
      t,
      recording({
        's > h~0': { name: 's > h', suite: ['s'], shuffled: true },
        's > x': { name: 's > x', suite: ['s'], cb: c, shuffled: true },
        c: { name: 'c', cb: c },
      }),
    );
    expect(was.tests['s > h~0']?.shuffled).toBe(true);
    expect(was.tests['s > x']?.shuffled).toBe(true);
    expect(was.tests['c']).not.toHaveProperty('shuffled');
    expect(reasons(decide(t, was))).toEqual({
      's > h~0': [{ kind: 'shuffled' }],
      's > x': [{ kind: 'shuffled' }],
    });
  });

  it('a part run takes the word of this collection, for a test that ran and one that did not', () => {
    const t = build(HELPED, LIB, {
      'h.ts': 'export const made = (n: string) => n;\n',
    });
    const [c] = cbs(t) as [string];
    const first = recording({
      's > x': { name: 's > x', suite: ['s'], cb: c },
      c: { name: 'c', cb: c },
    });
    const was = rec(t, first);
    nothing(decide(t, was));
    const now = recording({
      's > x': { name: 's > x', suite: ['s'], cb: c, shuffled: true },
      c: { name: 'c', cb: c, skipped: true, shuffled: true },
    });
    const next = rec(t, now, new Map([['s > x', PASS]]), was, false, {
      run: 'part',
      pin: false,
    });
    expect(next.tests['s > x']?.shuffled).toBe(true);
    expect(next.tests['c']?.shuffled).toBe(true);
    const back = rec(t, first, new Map([['s > x', PASS]]), next, false, {
      run: 'part',
      pin: false,
    });
    expect(back.tests['c']).not.toHaveProperty('shuffled');
  });
});

describe('an import of a name its module’s object has no getter for', () => {
  it('a test whose facts hold an export link of that module runs when the object becomes watched', () => {
    const LIB3 = "export * from './n';\n";
    const N = 'export const a = 1;\n';
    const SPEC = (w: string) =>
      `import { it } from 'vitest';\nimport { foo } from './lib';\nit('w', () => { ${w} });\nit('r', () => { foo; });\n`;
    const t = build(SPEC(''), LIB3, { 'n.ts': N });
    const [w, r] = cbs(t) as [string, string];
    const was = rec(
      t,
      recording({ w: { name: 'w', cb: w }, r: { name: 'r', cb: r } }),
    );
    expect(Object.keys(was.tests['r']!.facts)).toContain('xall:lib.ts#n.ts');
    const edited = build(SPEC('(foo as any).x = 1;'), LIB3, { 'n.ts': N });
    expect(edited.watchedSet().has('decl:lib.ts#*')).toBe(true);
    expect(reasons(decide(edited, was))['r']).toEqual([
      { kind: 'changed', unit: 'xall:lib.ts#n.ts' },
    ]);
  });

  const NONE = 'export const a = 1;\n';
  const decided = (spec: (w: string) => string, write: string, extra = {}) => {
    const t = build(spec(''), NONE, extra);
    const [w, r] = cbs(t) as [string, string];
    const was = rec(
      t,
      recording({ w: { name: 'w', cb: w }, r: { name: 'r', cb: r } }),
    );
    const edited = build(spec(write), NONE, extra);
    expect(edited.watchedSet().has('decl:lib.ts#*')).toBe(true);
    return { was, d: reasons(decide(edited, was)) };
  };

  it('from a module with no `export *`: the reader holds the module’s export set and runs when the object becomes watched', () => {
    const SPEC = (w: string) =>
      `import { it } from 'vitest';\nimport { foo } from './lib';\nit('w', () => { ${w} });\nit('r', () => { foo; });\n`;
    const { was, d } = decided(SPEC, '(foo as any).x = 1;');
    expect(Object.keys(was.tests['r']!.facts)).toContain('exports:lib.ts');
    expect(d['r']).toEqual([{ kind: 'changed', unit: 'exports:lib.ts' }]);
  });

  it('a member of a namespace import the module does not export', () => {
    const SPEC = (w: string) =>
      `import { it } from 'vitest';\nimport * as ns from './lib';\nit('w', () => { ${w} });\nit('r', () => { ns.foo; });\n`;
    const { was, d } = decided(SPEC, '(ns as any).foo = 1;');
    expect(Object.keys(was.tests['r']!.facts)).toContain('exports:lib.ts');
    expect(d['r']).toEqual([{ kind: 'changed', unit: 'exports:lib.ts' }]);
  });

  it('through a module that re-exports the name from one that does not export it', () => {
    const SPEC = (w: string) =>
      `import { it } from 'vitest';\nimport { foo } from './r';\nit('w', () => { ${w} });\nit('r', () => { foo; });\n`;
    const { was, d } = decided(SPEC, '(foo as any).x = 1;', {
      'r.ts': "export { foo } from './lib';\n",
    });
    expect(Object.keys(was.tests['r']!.facts)).toContain('exports:lib.ts');
    expect(d['r']).toEqual([{ kind: 'changed', unit: 'exports:lib.ts' }]);
  });

  it('an import that has a home is as before: its declaration, not the export set', () => {
    const SPEC = `import { it } from 'vitest';\nimport { a } from './lib';\nit('r', () => { a; });\n`;
    const t = build(SPEC, NONE);
    const [r] = cbs(t) as [string];
    const was = rec(t, recording({ r: { name: 'r', cb: r } }));
    expect(Object.keys(was.tests['r']!.facts).sort()).toEqual(
      [r, 'decl:lib.ts#a', `imp:${S}#a`].sort(),
    );
  });
});

describe('the environment a record is valid for', () => {
  const under = (env?: string) => build(TWO, LIB, {}, [S], env);
  const made = (env?: string) => {
    const t = under(env);
    const [a, b] = cbs(t) as [string, string];
    return rec(
      t,
      recording({ a: { name: 'a', cb: a }, b: { name: 'b', cb: b } }),
    );
  };
  const ENVIRONMENT = { file: [{ kind: 'environment' }] };

  it('the key is a file fact when the project has one, and absent when it has none', () => {
    expect(made('k1').facts['env']).toMatch(/^[0-9a-f]{64}$/);
    expect(made().facts).not.toHaveProperty('env');
  });

  it('the same key: reusable', () => {
    nothing(decide(under('k1'), made('k1')));
  });

  it('the key changed: the whole file, for the environment', () => {
    expect(decide(under('k2'), made('k1'))).toEqual(ENVIRONMENT);
  });

  it('a key appears: the whole file, for the environment', () => {
    expect(decide(under('k1'), made())).toEqual(ENVIRONMENT);
  });

  it('a key goes: the whole file, for the environment', () => {
    expect(decide(under(), made('k1'))).toEqual(ENVIRONMENT);
  });
});

const AS = (message: string): Result => ({
  state: 'fail',
  errors: [{ name: 'AssertionError', message }],
});

/** A recorder's word that this recording's type may not carry yet. */
const say = <X extends object>(x: X, more: object): X => ({ ...x, ...more });

/** `record` with what the run learned after it ended, and the check that it is plain data. */
function settled(
  t: Tree,
  r: Recording,
  results: Map<string, Result>,
  old: SpecRecord | undefined,
  settle: Settle,
  wholeFile = false,
  at = 1,
): SpecRecord {
  const out = record(
    t,
    S,
    r,
    results,
    old,
    at,
    { run: old ? 'part' : 'full', pin: false },
    treeMarks(t),
    wholeFile,
    undefined,
    undefined,
    settle,
  );
  expect(JSON.parse(JSON.stringify(out))).toStrictEqual(out);
  return out;
}

describe('a fresh failure, run a second time', () => {
  const t = build(TWO);
  const [a, b] = cbs(t) as [string, string];
  const r = recording({ a: { name: 'a', cb: a }, b: { name: 'b', cb: b } });
  const ask = (
    got: Recording,
    results: Map<string, Result>,
    tree = t,
    cacheFailures = true,
  ) =>
    toConfirm(
      tree,
      S,
      got,
      results,
      rec(tree, got, results),
      treeMarks(tree),
      cacheFailures,
    );

  it('which: every error an assertion error, no timeout, a record, not marked; with whom: alone, outside a group', () => {
    expect(ask(r, ran(r, { a: AS('expected 1 to be 2') }))).toEqual({
      failed: ['a'],
      tests: ['a'],
    });
    const two: Result = {
      state: 'fail',
      errors: [
        { name: 'AssertionError', message: 'x' },
        { name: 'AssertionError', message: 'y' },
      ],
    };
    expect(ask(r, ran(r, { a: two, b: two }))).toEqual({
      failed: ['a', 'b'],
      tests: ['a', 'b'],
    });
    const mixed: Result = {
      state: 'fail',
      errors: [
        { name: 'AssertionError', message: 'x' },
        { name: 'Error', message: 'from afterEach' },
      ],
    };
    for (const not of [
      mixed,
      { state: 'fail', errors: [] } as Result,
      {
        state: 'fail',
        errors: [{ name: 'TypeError', message: 'x' }],
      } as Result,
      PASS,
      SKIP,
    ])
      expect(ask(r, ran(r, { a: not }))).toBeUndefined();
    const late = recording({
      ...r.tests,
      a: { ...r.tests['a']!, timedOut: true },
    });
    expect(ask(late, ran(late, { a: AS('x') }))).toBeUndefined();
    const ended = recording({
      ...r.tests,
      a: say(r.tests['a']!, { ended: 'none' }),
    });
    expect(ask(ended, ran(ended, { a: AS('x') }))).toBeUndefined();
    const m = build(
      `${HEAD}it('a', () => { used(); });\n// alibi-always-run\nit('b', () => { other(); });\n`,
    );
    const [ma, mb] = cbs(m) as [string, string];
    const mr = recording({
      a: { name: 'a', cb: ma },
      b: { name: 'b', cb: mb },
    });
    expect(ask(mr, ran(mr, { a: AS('x'), b: AS('y') }), m)).toEqual({
      failed: ['a'],
      tests: ['a'],
    });
  });

  it('with cacheFailures off nothing is asked, and nothing confirmed is kept', () => {
    expect(ask(r, ran(r, { a: AS('x') }), t, false)).toBeUndefined();
    const off = settled(t, r, ran(r, { a: AS('x') }), undefined, {
      confirmed: { repeated: ['a'], flipped: [] },
      cacheFailures: false,
    });
    expect(off.tests['a']!.result).toBeUndefined();
  });

  it('with whom: its group in the record the run just made, and every test of a whole-file record', () => {
    const st = build(STATE);
    const [w, rd, x] = cbs(st) as [string, string, string];
    const g = recording({
      w: {
        name: 'w',
        cb: w,
        access: { [COUNTER]: { exposed: false, wrote: true } },
      },
      r: {
        name: 'r',
        cb: rd,
        access: { [COUNTER]: { exposed: true, wrote: false } },
      },
      x: { name: 'x', cb: x },
    });
    expect(ask(g, ran(g, { r: AS('x') }), st)).toEqual({
      failed: ['r'],
      tests: ['w', 'r'],
    });
    const whole = recording(r.tests, { stray: true });
    expect(ask(whole, ran(whole, { b: AS('x') }))).toEqual({
      failed: ['b'],
      tests: ['a', 'b'],
    });
  });

  it('the same state and every error the same by name and message, in order: repeated; anything else, or an error in the pass: flipped', () => {
    const first = new Map<string, Result>([['a', AS('x')]]);
    const q: Confirm = { failed: ['a'], tests: ['a'] };
    const said = (again: Result | undefined, errored = false) =>
      confirmation(q, first, new Map(again ? [['a', again]] : []), errored);
    expect(said(AS('x'))).toEqual({ repeated: ['a'], flipped: [] });
    const flipped = { repeated: [], flipped: ['a'] };
    expect(said(AS('y'))).toEqual(flipped);
    expect(
      said({ state: 'fail', errors: [{ name: 'Error', message: 'x' }] }),
    ).toEqual(flipped);
    expect(said(PASS)).toEqual(flipped);
    expect(said(undefined)).toEqual(flipped);
    expect(said(AS('x'), true)).toEqual(flipped);
    const pair: Result = {
      state: 'fail',
      errors: [
        { name: 'AssertionError', message: 'x' },
        { name: 'AssertionError', message: 'y' },
      ],
    };
    const swapped: Result = { ...pair, errors: [...pair.errors].reverse() };
    expect(
      confirmation(q, new Map([['a', pair]]), new Map([['a', swapped]]), false),
    ).toEqual(flipped);
    expect(sameResult(pair, structuredClone(pair))).toBe(true);
  });

  it('repeated: reported from the record from then on; flipped: flaky, never reported from the record, the file pinned', () => {
    const results = ran(r, { a: AS('x') });
    const fresh = rec(t, r, results);
    expect(fresh.tests['a']).toMatchObject({ last: AS('x') });
    expect(fresh.tests['a']!.result).toBeUndefined();
    const held = settled(t, r, results, undefined, {
      confirmed: { repeated: ['a'], flipped: [] },
    });
    expect(held.tests['a']!.result).toEqual(AS('x'));
    expect([held.flaky, held.pinned]).toEqual([[], false]);
    nothing(decide(t, held));
    expect(
      reasons(why(t, S, held, treeMarks(t), false, undefined, false)),
    ).toEqual({
      a: [{ kind: 'not reusable' }],
    });
    const flip = settled(t, r, results, undefined, {
      confirmed: { repeated: [], flipped: ['a'] },
    });
    expect(flip.tests['a']!.result).toBeUndefined();
    expect([flip.flaky, flip.pinned, flip.wholeFile]).toEqual([
      ['a'],
      true,
      true,
    ]);
    expect(reasons(decide(t, flip))).toEqual({
      a: [{ kind: 'not reusable' }],
      b: [{ kind: 'shares', with: ['a'] }],
    });
    const later = settled(t, r, ran(r), flip, {});
    expect([later.flaky, later.tests['a']!.result]).toEqual([['a'], undefined]);
  });

  it('a repeated failure the record could not reuse anyway stays unkept', () => {
    const own = recording({
      ...r.tests,
      a: { ...r.tests['a']!, unnamed: true },
    });
    const got = settled(t, own, ran(own, { a: AS('x') }), undefined, {
      confirmed: { repeated: ['a'], flipped: [] },
    });
    expect(got.tests['a']!.result).toBeUndefined();
  });

  it('verified: the run at which each result was last seen; a test that did not run keeps its own', () => {
    const first = settled(t, r, ran(r), undefined, {}, false, 3);
    const edited = build(TWO, LIB.replace('return 2;', 'return 20;'));
    const part = settled(
      edited,
      r,
      new Map([['b', PASS]]),
      first,
      {},
      false,
      7,
    );
    expect(part.verified).toEqual({ a: 3, b: 7 });
  });
});

describe('a flip: another result on the same inputs, in a run in part', () => {
  const t = build(TWO);
  const [a, b] = cbs(t) as [string, string];
  const r = recording({
    a: { name: 'a', cb: a, fns: [a, lib(t, 'used'), lib(t, 'helper')] },
    b: { name: 'b', cb: b, fns: [b, lib(t, 'other')] },
  });
  const THROWN: Result = {
    state: 'fail',
    errors: [{ name: 'TypeError', message: 'already set up' }],
  };
  const otherEdited = build(TWO, LIB.replace('return 2;', 'return 20;'));
  const part = (
    tree: Tree,
    old: SpecRecord,
    results: Record<string, Result>,
    got = r,
    wholeFile = false,
  ) => settled(tree, got, new Map(Object.entries(results)), old, {}, wholeFile);

  it('a test that threw in the full run and passes alone, nothing changed: flaky, the file pinned and whole', () => {
    const first = rec(t, r, ran(r, { b: THROWN }));
    const got = part(t, first, { b: PASS });
    expect([got.flaky, got.pinned, got.wholeFile]).toEqual([['b'], true, true]);
    expect(got.tests['b']!.result).toBeUndefined();
    const same = part(t, first, { b: THROWN });
    expect([same.flaky, same.pinned]).toEqual([[], false]);
  });

  it('its own input changed: no flip; a change elsewhere in the file hides nothing', () => {
    const own = part(otherEdited, rec(t, r, ran(r, { b: THROWN })), {
      b: PASS,
    });
    expect(own.flaky).toEqual([]);
    const elsewhere = part(otherEdited, rec(t, r, ran(r, { a: THROWN })), {
      a: PASS,
      b: PASS,
    });
    expect([elsewhere.flaky, elsewhere.pinned]).toEqual([['a'], true]);
  });

  it('a whole-file record: any change in the file hides it; no change does not', () => {
    const first = rec(t, r, ran(r, { a: THROWN }), undefined, true);
    expect(
      part(otherEdited, first, { a: PASS, b: PASS }, r, true).flaky,
    ).toEqual([]);
    expect(part(t, first, { a: PASS, b: PASS }, r, true).flaky).toEqual(['a']);
    const fewer = build(`${HEAD}it('a', () => { used(); });\n`);
    const left = (over: Partial<Recording> = {}) =>
      recording({ a: { ...r.tests['a']!, cb: cbs(fewer)[0]! } }, over);
    const thrown = rec(t, r, ran(r, { a: THROWN }));
    expect(part(fewer, thrown, { a: PASS }, left()).flaky).toEqual(['a']);
    const became = part(fewer, thrown, { a: PASS }, left({ stray: true }));
    expect([became.wholeFile, became.flaky]).toEqual([true, []]);
  });

  it('a marked test, a test skipped at collection, a test that ended without a result: never a flip', () => {
    const m = build(
      `${HEAD}it('a', () => { used(); });\n// alibi-always-run\nit('b', () => { other(); });\n`,
    );
    const [ma, mb] = cbs(m) as [string, string];
    const mr = recording({
      a: { name: 'a', cb: ma },
      b: { name: 'b', cb: mb },
    });
    const marked = settled(
      m,
      mr,
      new Map([['b', PASS]]),
      rec(m, mr, ran(mr, { b: AS('x') })),
      {},
    );
    expect([marked.flaky, marked.pinned]).toEqual([[], false]);
    const first = rec(t, r);
    const skipped = recording({
      ...r.tests,
      a: { ...r.tests['a']!, skipped: true, window: false },
    });
    expect(part(t, first, { a: SKIP }, skipped).flaky).toEqual([]);
    const ended = recording({
      ...r.tests,
      a: say(r.tests['a']!, { ended: 'none' }),
    });
    const gone = part(t, first, { a: SKIP }, ended);
    expect(gone.flaky).toEqual([]);
    expect([gone.tests['a']!.result, gone.tests['a']!.last]).toEqual([
      undefined,
      PASS,
    ]);
    const unrun = part(otherEdited, first, { b: PASS }, ended);
    expect(unrun.tests['a']!.result).toBeUndefined();
    const fresh = rec(t, ended, ran(ended, { a: SKIP }));
    expect(fresh.tests['a']).not.toHaveProperty('result');
    expect(fresh.tests['a']).not.toHaveProperty('last');
  });

  it('a new test that writes what it reads is a change: no flip; one that does not write is none', () => {
    const before = build(
      `${HEAD}it('r', () => { peek(); });\nit('x', () => { idle(); });\n`,
    );
    const [r0, x0] = cbs(before) as [string, string];
    const read = { [COUNTER]: { exposed: true, wrote: false } };
    const old = rec(
      before,
      recording({
        r: { name: 'r', cb: r0, fns: [r0, PEEK(before)], access: read },
        x: { name: 'x', cb: x0 },
      }),
      new Map([
        ['r', THROWN],
        ['x', PASS],
      ]),
    );
    const now = build(STATE);
    const [w, rd, x] = cbs(now) as [string, string, string];
    const after = (wrote: boolean) =>
      recording({
        w: {
          name: 'w',
          cb: w,
          fns: [w, BUMP(now)],
          access: wrote ? { [COUNTER]: { exposed: false, wrote: true } } : {},
        },
        r: { name: 'r', cb: rd, fns: [rd, PEEK(now)], access: read },
        x: { name: 'x', cb: x, window: false },
      });
    const joined = part(now, old, { w: PASS, r: PASS }, after(true));
    expect([joined.groups, joined.flaky]).toEqual([[['w', 'r']], []]);
    expect(part(now, old, { w: PASS, r: PASS }, after(false)).flaky).toEqual([
      'r',
    ]);
  });
});

describe('a test that reads the runner’s own list of tests, and one that skips itself', () => {
  const t = build(TWO);
  const [a, b] = cbs(t) as [string, string];
  const r = recording({
    a: say({ name: 'a', cb: a }, { reflects: true }),
    b: { name: 'b', cb: b },
  });
  const more = build(`${TWO}it('c', () => {});\n`);

  it('a reflecting test holds the order of everything in the file as a fact: a test added anywhere runs it', () => {
    const got = rec(t, r);
    expect([got.tests['a']!.reflects, got.tests['b']!.reflects]).toEqual([
      true,
      false,
    ]);
    expect(Object.keys(got.tests['a']!.facts)).toContain('sequence');
    expect(reasons(decide(more, got))).toEqual({
      a: [{ kind: 'changed', unit: 'sequence' }],
    });
    const plain = rec(
      t,
      recording({ a: { name: 'a', cb: a }, b: { name: 'b', cb: b } }),
    );
    expect(reasons(decide(more, plain))).toEqual({});
  });

  it('it stays reflecting on a later run that did not read the list; a skipped test reads nothing', () => {
    const first = rec(t, r);
    const quiet = recording({
      a: { name: 'a', cb: a },
      b: { name: 'b', cb: b },
    });
    expect(
      settled(t, quiet, new Map([['a', PASS]]), first, {}).tests['a']!.reflects,
    ).toBe(true);
    const skipped = recording({
      a: say(
        { name: 'a', cb: a, skipped: true, window: false },
        { reflects: true },
      ),
      b: { name: 'b', cb: b },
    });
    expect(
      rec(t, skipped, ran(skipped, { a: SKIP })).tests['a']!.reflects,
    ).toBe(false);
  });

  it('a name held in a constant is what a reflecting test reads', () => {
    const text = (name: string) =>
      `${HEAD}const name = '${name}';\nit(name, () => {});\nit('read', () => {});\n`;
    const was = build(text('a'));
    const [n, rd] = cbs(was) as [string, string];
    const reading = (flag: boolean) =>
      rec(
        was,
        recording({
          a: { name: 'a', cb: n },
          read: flag
            ? say({ name: 'read', cb: rd }, { reflects: true })
            : { name: 'read', cb: rd },
        }),
      );
    const d = decide(build(text('b')), reading(true));
    expect(reasons(d)['read']).toEqual([{ kind: 'changed', unit: 'sequence' }]);
    expect(
      reasons(decide(build(text('b')), reading(false)))['read'],
    ).toBeUndefined();
  });

  it('the file reflects (a hook, or the load): the order of everything is a fact of the file', () => {
    const got = rec(t, recording(r.tests, say({}, { reflects: true })));
    expect(got.reflects).toBe(true);
    expect(decide(more, got)).toEqual({ file: [{ kind: 'sequence' }] });
    expect(rec(t, r).reflects).toBe(false);
  });

  it('a test that skipped itself: its result is the skip, kept with what its window ran', () => {
    const self = recording({
      a: say({ name: 'a', cb: a, fns: [a, lib(t, 'used')] }, { ended: 'skip' }),
      b: { name: 'b', cb: b },
    });
    const got = rec(t, self, ran(self, { a: SKIP }));
    expect(got.tests['a']).toMatchObject({
      result: SKIP,
      last: SKIP,
      skipped: false,
    });
    expect(got.tests['a']!.fns).toContain(lib(t, 'used'));
    nothing(decide(t, got));
    const edited = build(
      TWO,
      LIB.replace('return helper();', 'return helper() + 0;'),
    );
    expect(reasons(decide(edited, got))).toEqual({
      a: [{ kind: 'changed', unit: lib(t, 'used') }],
    });
  });
});
