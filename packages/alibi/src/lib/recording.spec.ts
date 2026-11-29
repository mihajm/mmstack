import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Plugin } from 'vite';
import { createVitest } from 'vitest/node';
import { locationOf } from './decide';
import { factsOf } from './disk';
import { knownGlobals } from './forms';
import { alibi } from './plugin';
import { ROOT } from './recorder';
import { parse } from './parse';
import type { Collected, FileRecording, TestWindow } from './recorder';
import { fsParts, offsetAt, readsOf, recording } from './recording';
import { summarize } from './summary';
import { NATIVE_FACTS } from './facts.support';
import { SOURCE_FACTS, tree, type Project, type Tree } from './tree';

const LIB = [
  'export function used() { return 1; }',
  'export let counter = 0;',
  'export const bump = () => { counter++; };',
  '',
].join('\n');

const SPEC = [
  "import { it, describe } from 'vitest';",
  "import { used } from './lib';",
  "it('same', () => { used(); });",
  "it('same', () => {});",
  "describe('s', () => {",
  '  let fixture = 0;',
  "  it('t', () => { fixture = 1; });",
  '});',
  '',
].join('\n');

function build(): Tree {
  const p: Project = {
    files: new Map(),
    resolve: new Map(),
    specs: ['a.spec.ts'],
    setup: [],
    facts: SOURCE_FACTS,
  };
  const options = { known: knownGlobals(true), runnerGlobals: true };
  for (const [path, text] of [
    ['lib.ts', LIB],
    ['a.spec.ts', SPEC],
  ] as const)
    p.files.set(path, summarize(parse(path, text)!, options));
  p.resolve.set('a.spec.ts\n./lib', { k: 'file', path: 'lib.ts' });
  p.resolve.set('a.spec.ts\n./late', { k: 'file', path: 'lib.ts' });
  p.resolve.set('a.spec.ts\nvitest', {
    k: 'package',
    name: 'vitest',
    key: '5.1.0',
    inlined: false,
  });
  return tree(p);
}

const t = build();
const at = (path: string, text: string, from: string) =>
  `${path}:${text.indexOf(from)}`;
const USED = at('lib.ts', LIB, 'function used');
const BUMP = at('lib.ts', LIB, '() => { counter');
const SAME1 = at('a.spec.ts', SPEC, '() => { used(); }');
const SAME2 = at('a.spec.ts', SPEC, '() => {});');
const SUITE = at('a.spec.ts', SPEC, '() => {\n  let');
const T = at('a.spec.ts', SPEC, '() => { fixture');
const FIXTURE = at('a.spec.ts', SPEC, 'fixture = 0');

const test = (
  id: string,
  path: string[],
  extra: Partial<Collected> = {},
): Collected => ({
  id,
  path,
  line: 0,
  column: 0,
  run: 1,
  concurrent: 0,
  ...extra,
});

const win = (fns: string[], extra: Partial<TestWindow> = {}): TestWindow => ({
  fns,
  dyn: [],
  unnamed: 0,
  access: [],
  timedOut: 0,
  ...extra,
});

const file = (
  collected: Collected[],
  extra: Partial<FileRecording> = {},
): FileRecording => ({
  format: 1,
  collected,
  suites: [],
  file: { fns: [], dyn: [] },
  hooks: [],
  overlaps: [],
  together: [],
  stray: 0,
  hooksOverlap: 0,
  opaque: 0,
  modulesBefore: 0,
  ...extra,
});

const rec = (f: FileRecording, w: Map<string, TestWindow> = new Map()) =>
  recording(t, 'a.spec.ts', f, w, SPEC);

const L3 = { line: 3, column: 1 };
const L4 = { line: 4, column: 1 };
const L7 = { line: 7, column: 3 };

describe('recording', () => {
  it('knows the keys it was built for', () => {
    expect(t.fnUnit.get(USED)).toBe('fn:lib.ts#used');
    expect(t.fnUnit.has(BUMP)).toBe(true);
    expect([SAME1, SAME2, T].every((k) => t.regTest.has(k))).toBe(true);
    expect(t.suiteBody.has(SUITE)).toBe(true);
    expect(t.suiteLocal.has(FIXTURE)).toBe(true);
    expect(t.registrationAt('a.spec.ts', offsetAt(SPEC, 3, 1))?.callback).toBe(
      SAME1,
    );
    expect(t.registrationAt('a.spec.ts', offsetAt(SPEC, 5, 1))?.callback).toBe(
      SUITE,
    );
  });

  it('turns marker keys into units and lists the keys the tree does not know as lost', () => {
    const r = rec(
      file([test('t1', ['same'], L3)], {
        file: { fns: [SUITE, USED, 'a.spec.ts:9999'], dyn: [] },
      }),
      new Map([['t1', win([SAME1, USED, BUMP, 'lib.ts:4242'])]]),
    );
    expect(r.fns).toEqual(['fn:lib.ts#used']);
    expect(r.tests['same']?.fns).toEqual([
      t.regTest.get(SAME1),
      'fn:lib.ts#used',
      'fn:lib.ts#bump',
    ]);
    expect(r.lost.sort()).toEqual(['a.spec.ts:9999', 'lib.ts:4242']);
    expect(r.dropped).toEqual([]);
  });

  it('ties tests by their location first, also when their windows overlapped', () => {
    const r = rec(
      file(
        [
          test('t1', ['same'], L3),
          test('t2', ['same'], L4),
          test('t3', ['s', 't'], L7),
        ],
        {
          overlaps: [[0, 1]],
        },
      ),
      new Map([
        ['t1', win([SAME1, SAME2])],
        ['t2', win([SAME1, SAME2])],
        ['t3', win([T])],
      ]),
    );
    expect(r.order).toEqual(['same', 'same#1', 's > t']);
    expect(r.tests['same']?.cb).toBe(t.regTest.get(SAME1));
    expect(r.tests['same#1']?.cb).toBe(t.regTest.get(SAME2));
    expect(r.tests['s > t']?.cb).toBe(t.regTest.get(T));
    expect(r.notes).toEqual([]);
    expect(r.loose).toBe(false);
  });

  it('takes the location and notes it when a test alone fired another callback', () => {
    const r = rec(
      file([test('t1', ['same'], L3)]),
      new Map([['t1', win([SAME2])]]),
    );
    expect(r.tests['same']?.cb).toBe(t.regTest.get(SAME1));
    expect(r.notes).toEqual([`same: location ${SAME1}, fired ${SAME2}`]);
  });

  it('does not tie a test without a location, also when exactly one callback fired', () => {
    const r = rec(
      file([test('t1', ['same']), test('t2', ['same']), test('t3', ['same'])]),
      new Map([
        ['t1', win([SAME1])],
        ['t2', win([SAME1, SAME2])],
        ['t3', win([])],
      ]),
    );
    expect(r.order).toEqual(['same~0', 'same~1', 'same~2']);
    expect(Object.values(r.tests).map((x) => x.cb)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(r.tests['same~0']?.fns).toEqual([t.regTest.get(SAME1)]);
    expect(r.notes).toEqual([]);
    expect(r.loose).toBe(true);
  });

  it('does not tie a test whose location is no test registration by the callback that fired', () => {
    const r = rec(
      file([test('t1', ['same'], { line: 5, column: 1 })]),
      new Map([['t1', win([SAME1])]]),
    );
    expect(r.order).toEqual(['same~0']);
    expect(r.tests['same~0']?.cb).toBeUndefined();
    expect(r.notes).toEqual([]);
  });

  it('keeps the location and the note when the location and the one callback that fired disagree, among untied equals', () => {
    const r = rec(
      file([test('t0', ['same']), test('t1', ['same'], L3)]),
      new Map([
        ['t0', win([SAME2])],
        ['t1', win([SAME2])],
      ]),
    );
    expect(r.order).toEqual(['same~0', 'same']);
    expect(r.tests['same']?.cb).toBe(t.regTest.get(SAME1));
    expect(r.notes).toEqual([`same: location ${SAME1}, fired ${SAME2}`]);
  });

  it('ties a test that never ran by its location', () => {
    const tied = rec(file([test('t2', ['same'], { run: 0, ...L4 })]));
    expect(tied.order).toEqual(['same']);
    expect(tied.tests['same']).toMatchObject({
      skipped: true,
      fns: [],
      cb: t.regTest.get(SAME2),
    });
    const untied = rec(file([test('t2', ['same'], { run: 0 })]));
    expect(untied.order).toEqual(['same~0']);
    expect(untied.loose).toBe(true);
  });

  it('numbers names among equals by what collection gives: the tied among the tied, the untied among the untied', () => {
    const r = rec(
      file([
        test('a', ['same'], L3),
        test('b', ['same']),
        test('c', ['same']),
        test('d', ['same'], L4),
        test('e', ['same']),
      ]),
      new Map([
        ['a', win([SAME1])],
        ['b', win([SAME2])],
        ['c', win([])],
        ['d', win([SAME2])],
        ['e', win([SAME1])],
      ]),
    );
    expect(r.order).toEqual(['same', 'same~0', 'same~1', 'same#1', 'same~2']);
    expect(r.tests['same#1']?.cb).toBe(t.regTest.get(SAME2));
  });

  it('places suites by their location and says when one cannot be placed', () => {
    const suite = (path: string[], line: number, column: number) => ({
      id: path.join(),
      path,
      line,
      column,
      bare: 0 as const,
    });
    expect(rec(file([], { suites: [suite(['s'], 5, 1)] })).opaque).toBe(false);
    expect(rec(file([], { suites: [suite(['s'], 0, 0)] })).opaque).toBe(true);
    expect(rec(file([], { suites: [suite(['x'], 3, 1)] })).opaque).toBe(true);
    expect(
      rec(file([], { suites: [suite(['s'], 5, 1)], opaque: 1 })).opaque,
    ).toBe(true);
  });

  it('maps binding keys, hooks, anchors, sets and the file flags', () => {
    const r = rec(
      file(
        [
          test('t1', ['same'], { concurrent: 1, ...L3 }),
          test('t2', ['same'], { concurrent: 1, ...L4 }),
          test('t3', ['s', 't'], L7),
        ],
        {
          hooks: [
            ['s', 'before', [[FIXTURE, 0, 1]]],
            [
              '',
              'after',
              [
                ['decl:lib.ts#counter', 1, 0],
                ['lib.ts:1', 1, 1],
              ],
            ],
          ],
          together: [[0, 1]],
          stray: 1,
          hooksOverlap: 1,
          modulesBefore: 2,
        },
      ),
      new Map([
        [
          't1',
          win([SAME1], {
            access: [['decl:lib.ts#counter', 0, 1]],
            timedOut: 1,
          }),
        ],
        ['t2', win([SAME2], { access: [['decl:lib.ts#counter', 1, 0]] })],
        ['t3', win([T], { access: [[FIXTURE, 0, 1]] })],
      ]),
    );
    const local = t.suiteLocal.get(FIXTURE)!;
    expect(r.tests['same']).toMatchObject({
      concurrent: true,
      timedOut: true,
      access: { 'decl:lib.ts#counter': { exposed: false, wrote: true } },
    });
    expect(r.tests['s > t']?.access).toEqual({
      [local]: { exposed: false, wrote: true },
    });
    expect(r.hooks).toEqual({
      's@before': { [local]: { exposed: false, wrote: true } },
      '@after': { 'decl:lib.ts#counter': { exposed: true, wrote: false } },
    });
    expect(r.anchors).toEqual({
      s: [t.regTest.get(T), t.regTest.get(T)],
      '': [t.regTest.get(SAME1), t.regTest.get(T)],
    });
    expect(r.batches).toEqual([['same', 'same#1']]);
    expect(r).toMatchObject({
      stray: true,
      hooksOverlap: true,
      shared: true,
      bare: 0,
    });
    expect(r.lost).toEqual([]);
    expect(r.dropped).toEqual(['lib.ts:1']);
  });

  it('resolves a literal dynamic import from the importing file, and marks one without a specifier', () => {
    const r = rec(
      file([test('t1', ['same'], L3)], {
        file: { fns: [], dyn: ['a.spec.ts:7\n./nope'] },
      }),
      new Map([
        [
          't1',
          win([SAME1], {
            dyn: ['a.spec.ts:50\n./late', 'a.spec.ts:60'],
            unnamed: 1,
          }),
        ],
      ]),
    );
    expect(r.tests['same']).toMatchObject({
      expands: ['lib.ts'],
      unnamed: true,
    });
    expect(r.dynRoots).toEqual(['lib.ts']);
    expect(r.unplaced).toEqual(['a.spec.ts:7\n./nope']);
    expect(r.unnamed).toBe(false);
  });

  it('tells a test that had a window and fired nothing from a test that had no window', () => {
    const r = rec(
      file([
        test('ran', ['same'], L3),
        test('not', ['same'], { ...L4, run: 0 }),
      ]),
      new Map([['ran', win([])]]),
    );
    expect(r.tests['same']).toMatchObject({
      fns: [],
      window: true,
      skipped: false,
    });
    expect(r.tests['same#1']).toMatchObject({
      fns: [],
      window: false,
      skipped: true,
    });
  });

  it('carries the runner’s word that a suite around a test shuffles, ran or not, and nothing for the others', () => {
    const r = rec(
      file([
        test('a', ['same'], { ...L3, shuffled: 1 }),
        test('b', ['same'], { ...L4, run: 0, shuffled: 1 }),
        test('c', ['s', 't']),
      ]),
      new Map([['a', win([])]]),
    );
    expect(r.tests['same']?.shuffled).toBe(true);
    expect(r.tests['same#1']?.shuffled).toBe(true);
    expect(r.tests['s > t~0']).not.toHaveProperty('shuffled');
  });
});

const EACH = [
  "import { it, test, describe } from 'vitest';",
  "it.each([1, 2])('one line %i', (n) => { void n; });",
  'it.each([',
  '  [1, 2],',
  "])('many lines %i', (a, b) => { void a; void b; });",
  'it.each([3] as const)(',
  "  'name below %i',",
  '  (n) => { void n; },',
  ');',
  "test.for([4])('test for %i', (n) => { void n; });",
  "it.skip.each([5])('skip each %i', (n) => { void n; });",
  "it.concurrent.each([6])('concurrent each %i', (n) => { void n; });",
  "it.each([7]) ('blank before the call %i', (n) => { void n; });",
  "describe.each([8])('describe each %i', (n) => {",
  "  it('inside', () => { void n; });",
  '});',
  "describe.for([9])('describe for %i', (n) => { void n; });",
  'it.each`',
  '  a',
  '  ${10}',
  "`('template $a', ({ a }) => { void a; });",
  "it('plain', () => { void [].at(0); });",
  '',
].join('\n');

const FORMS = [
  ['one line', "('one line"],
  ['many lines', "('many lines"],
  ['name below', "(\n  'name below"],
  ['test for', "('test for"],
  ['skip each', "('skip each"],
  ['concurrent each', "('concurrent each"],
  ['blank before the call', " ('blank before"],
] as const;

function eachTree(facts: Project['facts']): Tree {
  const p: Project = {
    files: new Map(),
    resolve: new Map(),
    specs: ['e.spec.ts'],
    setup: [],
    facts,
  };
  const options = { known: knownGlobals(true), runnerGlobals: true };
  p.files.set('e.spec.ts', summarize(parse('e.spec.ts', EACH)!, options));
  p.resolve.set('e.spec.ts\nvitest', {
    k: 'package',
    name: 'vitest',
    key: '5.1.0',
    inlined: false,
  });
  return tree(p);
}

const lineColumn = (offset: number) => {
  const [line, column] = locationOf(EACH, offset).split(':').map(Number);
  return { line: line!, column: column! };
};

describe('a call on what a call returns, located one column early under the bundler', () => {
  const bundled = eachTree(NATIVE_FACTS);
  const plain = eachTree(SOURCE_FACTS);
  const placeOf = (marker: string) => {
    const at = EACH.indexOf(marker);
    expect(at).toBeGreaterThan(0);
    return at;
  };
  const tiedAt = (t: Tree, offset: number) => {
    const r = recording(
      t,
      'e.spec.ts',
      file([test('x', ['x'], lineColumn(offset))]),
      new Map(),
      EACH,
    );
    return r.tests['x']?.cb;
  };
  const suiteAt = (t: Tree, offset: number, path: string[]) =>
    recording(
      t,
      'e.spec.ts',
      file([], {
        suites: [{ id: 's', path, ...lineColumn(offset), bare: 0 }],
      }),
      new Map(),
      EACH,
    ).opaque;

  it('has each form placed where the runner locates it under plain vitest, on the `(` after the `)`', () => {
    for (const [, marker] of FORMS) {
      const place = placeOf(marker);
      expect(EACH[place - 1]).toBe(')');
      expect(plain.registrationAt('e.spec.ts', place)?.kind).toBe('test');
      expect(tiedAt(plain, place)).toBeDefined();
    }
  });

  it('ties every form located on that `)` to the registration at the next offset, under the bundler only', () => {
    for (const [name, marker] of FORMS) {
      const place = placeOf(marker);
      const cb = tiedAt(bundled, place);
      expect([name, tiedAt(bundled, place - 1)]).toEqual([name, cb]);
      expect(cb).toBeDefined();
      expect([name, tiedAt(plain, place - 1)]).toEqual([name, undefined]);
    }
  });

  it('places a suite of describe.each and describe.for on that `)` too, and never a test there', () => {
    for (const [marker, path] of [
      ["('describe each", ['describe each 8']],
      ["('describe for", ['describe for 9']],
    ] as const) {
      const place = placeOf(marker);
      expect(suiteAt(bundled, place - 1, [...path])).toBe(false);
      expect(suiteAt(plain, place - 1, [...path])).toBe(true);
      expect(suiteAt(plain, place, [...path])).toBe(false);
      expect(tiedAt(bundled, place - 1)).toBeUndefined();
    }
  });

  it('leaves untied a location one column early that is not on a `)`, and a `)` with no place after it', () => {
    const plainIt = placeOf("it('plain'");
    expect(tiedAt(bundled, plainIt)).toBeDefined();
    expect(EACH[plainIt - 1]).toBe('\n');
    expect(tiedAt(bundled, plainIt - 1)).toBeUndefined();
    const template = bundled
      .placements('e.spec.ts')
      .find((p) => p.offset > EACH.indexOf('it.each`'))!;
    expect(EACH[template.offset - 1]).not.toBe(')');
    expect(tiedAt(bundled, template.offset - 1)).toBeUndefined();
    const closing = EACH.indexOf(
      ')',
      plainIt + "it('plain', () => { void [].at(0".length,
    );
    expect(EACH.slice(closing, closing + 3)).toBe('); ');
    expect(tiedAt(bundled, closing)).toBeUndefined();
  });
});

describe('the reads a recording names', () => {
  it('per test and for the file, by kind, with the paths the run wrote', () => {
    const r = rec(
      file([test('t1', ['same'], L3), test('t2', ['same'], L4)], {
        reads: ['content:__snapshots__/a.spec.ts.snap', 'presence:data/x'],
        wrote: ['out/a.txt'],
      }),
      new Map([
        [
          't1',
          win([SAME1], {
            reads: ['content:data/a.txt', 'listing:data', 'subtree:data'],
          }),
        ],
        ['t2', win([SAME2], { reads: ['presence:data/b.txt'] })],
      ]),
    );
    expect(r.tests['same']?.fs).toEqual([
      'content:data/a.txt',
      'listing:data',
      'subtree:data',
    ]);
    expect(r.tests['same#1']?.fs).toEqual(['presence:data/b.txt']);
    expect(r.fs).toEqual([
      'content:__snapshots__/a.spec.ts.snap',
      'presence:data/x',
    ]);
    expect(r.wrote).toEqual(['out/a.txt']);
    expect(readsOf(r)).toEqual([
      'content:__snapshots__/a.spec.ts.snap',
      'content:data/a.txt',
      'listing:data',
      'presence:data/b.txt',
      'presence:data/x',
      'subtree:data',
    ]);
  });

  it('adds no field when nothing was read or written', () => {
    const r = rec(
      file([test('t1', ['same'], L3)]),
      new Map([['t1', win([SAME1])]]),
    );
    expect('fs' in r).toBe(false);
    expect('wrote' in r).toBe(false);
    expect('blind' in r).toBe(false);
    expect('fs' in r.tests['same']!).toBe(false);
    expect(readsOf(r)).toEqual([]);
  });

  it('names nothing for a key no recorder makes, or a path outside the root', () => {
    const r = rec(
      file([test('t1', ['same'], L3)], {
        reads: [
          'content:/etc/passwd',
          'content:../up.txt',
          'other:a',
          'nokind',
        ],
        wrote: ['/abs.txt', 'a/../../b'],
      }),
      new Map([['t1', win([SAME1], { reads: ['listing:', 'presence:./a'] })]]),
    );
    expect(readsOf(r)).toEqual([]);
    expect('wrote' in r).toBe(false);
    expect(fsParts('content:.')).toEqual({ kind: 'content', path: '.' });
    expect(fsParts('contents:a/b')).toEqual({ kind: 'contents', path: 'a/b' });
  });

  it('names a read of where a path leads by its own kind, beside its presence', () => {
    const r = rec(
      file([test('t1', ['same'], L3)], { reads: ['real:d/l', 'link:d/l'] }),
      new Map([
        ['t1', win([SAME1], { reads: ['link:d/l', 'presence:d/l', 'real:.'] })],
      ]),
    );
    expect(r.fs).toEqual(['real:d/l', 'link:d/l']);
    expect(r.tests['same']?.fs).toEqual(['link:d/l', 'presence:d/l', 'real:.']);
    expect(fsParts('link:d/l')).toEqual({ kind: 'link', path: 'd/l' });
    expect(fsParts('real:.')).toEqual({ kind: 'real', path: '.' });
    expect(fsParts('real:/abs')).toBeUndefined();
  });

  it('names what stat gives by its own kind, beside its presence', () => {
    const r = rec(
      file([test('t1', ['same'], L3)], { reads: ['stat:d'] }),
      new Map([['t1', win([SAME1], { reads: ['stat:d/f', 'presence:d/f'] })]]),
    );
    expect(r.fs).toEqual(['stat:d']);
    expect(r.tests['same']?.fs).toEqual(['stat:d/f', 'presence:d/f']);
    expect(fsParts('stat:d/f')).toEqual({ kind: 'stat', path: 'd/f' });
  });

  it('says so when the worker could not see the disk', () => {
    expect(rec(file([test('t1', ['same'], L3)], { blind: 1 })).blind).toBe(
      true,
    );
  });
});

const WORKTREE_MODULES = resolve(
  import.meta.dirname,
  '../../../../node_modules',
);

const READER = String.raw`
import { it, expect, beforeAll } from 'vitest';
import { readFileSync, existsSync, promises, createReadStream, readdirSync } from 'node:fs';
const at = (n: string) => new URL('./' + n, import.meta.url).pathname;
const loaded = readFileSync(at('data/load.txt'), 'utf8');
beforeAll(() => void existsSync(at('data/hook.txt')));
it('sync', () => { expect(readFileSync(at('data/sync.txt'), 'utf8')).toBe('sync'); });
it('promise', async () => { expect(await promises.readFile(at('data/promise.txt'), 'utf8')).toBe('promise'); });
it('stream', () => new Promise((done) => createReadStream(at('data/stream.txt')).on('data', () => {}).on('end', done)));
it('exists', () => { expect(existsSync(at('data/none.txt'))).toBe(false); });
it('outside', () => { readFileSync(process.env['ALIBI_OUTSIDE'] + '/out.txt'); readFileSync(at('node_modules/pkg/index.js')); });
it('tree', () => { readdirSync(at('data'), { recursive: true }); readdirSync(at('data')); });
it('linked', () => { readFileSync(process.env['ALIBI_OUTSIDE'] + '/link/linked.txt'); });
it('filesnap', async () => { await expect('file snapshot').toMatchFileSnapshot('./snaps/one.txt'); });
it('snap', () => { expect({ loaded }).toMatchSnapshot(); });
`;

/** A project of its own with a real `node_modules` folder of links, and a folder outside it that links in. */
function readerProject(): { dir: string; outside: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-reads-e2e-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-reads-out-')));
  mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
  for (const name of readdirSync(WORKTREE_MODULES))
    if (name === '.pnpm' || !name.startsWith('.'))
      symlinkSync(
        join(WORKTREE_MODULES, name),
        join(dir, 'node_modules', name),
      );
  writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), '1');
  mkdirSync(join(dir, 'data'));
  for (const n of ['load', 'hook', 'sync', 'promise', 'stream', 'linked'])
    writeFileSync(join(dir, 'data', `${n}.txt`), n);
  writeFileSync(join(dir, 'reader.spec.ts'), READER);
  writeFileSync(join(outside, 'out.txt'), 'out');
  symlinkSync(join(dir, 'data'), join(outside, 'link'));
  return { dir, outside };
}

async function readerRun(dir: string, outside: string) {
  const plugin = alibi();
  const provide: Plugin = {
    name: 'alibi-test-root',
    configureVitest({ project }) {
      project.provide(ROOT as never, dir as never);
    },
  };
  const exitCode = process.exitCode;
  const was = process.env['ALIBI_OUTSIDE'];
  process.env['ALIBI_OUTSIDE'] = join(outside);
  const v = await createVitest(
    { root: dir, config: false, watch: false, reporters: [] },
    {
      plugins: [plugin, provide],
      cacheDir: join(dir, '.vite'),
      logLevel: 'silent',
      test: {
        include: ['*.spec.ts'],
        fsModuleCache: false,
        pool: 'threads',
        maxWorkers: 1,
      },
    },
  );
  try {
    const result = await v.start();
    const states = [...result.testModules[0]!.children.allTests()].map(
      (x) => `${x.name} ${x.result().state}`,
    );
    const t = plugin.tree()!;
    const a = plugin.arrivals.find((x) => x.recording !== undefined)!;
    return {
      states,
      file: a.recording!,
      rec: recording(t, a.key, a.recording!, a.windows, a.text),
    };
  } finally {
    await v.close();
    process.exitCode = exitCode;
    if (was === undefined) delete process.env['ALIBI_OUTSIDE'];
    else process.env['ALIBI_OUTSIDE'] = was;
  }
}

describe('the reads of a spec file under the installed vitest, through the plugin as it is', () => {
  it("names each read in its test, the load, hook and .snap reads as the file's, and what the first run wrote", async () => {
    const { dir, outside } = readerProject();
    const first = await readerRun(dir, outside);
    expect(first.states).toEqual([
      'sync passed',
      'promise passed',
      'stream passed',
      'exists passed',
      'outside passed',
      'tree passed',
      'linked passed',
      'filesnap passed',
      'snap passed',
    ]);
    expect(first.rec.wrote).toEqual(
      expect.arrayContaining([
        '__snapshots__/reader.spec.ts.snap',
        'snaps/one.txt',
      ]),
    );
    const second = await readerRun(dir, outside);
    const fs = (name: string) => second.rec.tests[name]?.fs ?? [];
    expect(fs('sync')).toEqual(['content:data/sync.txt']);
    expect(fs('promise')).toEqual(['content:data/promise.txt']);
    expect(fs('stream')).toEqual(['content:data/stream.txt']);
    expect(fs('exists')).toEqual(['presence:data/none.txt']);
    expect(fs('outside')).toEqual([]);
    expect(fs('tree')).toEqual(['subtree:data', 'listing:data']);
    expect(fs('linked')).toContain('content:data/linked.txt');
    expect(fs('linked').every((k) => k.endsWith(':data/linked.txt'))).toBe(
      true,
    );
    expect(fs('filesnap')).toEqual(
      expect.arrayContaining(['content:snaps/one.txt']),
    );
    expect(fs('snap')).toEqual([]);
    expect(second.rec.fs).toEqual(
      expect.arrayContaining([
        'content:data/load.txt',
        'presence:data/hook.txt',
        'content:__snapshots__/reader.spec.ts.snap',
      ]),
    );
    expect(
      (second.rec.fs ?? []).filter(
        (k) => k.includes('data/') && !/load|hook/.test(k),
      ),
    ).toEqual([]);
    expect(second.rec.wrote).toBeUndefined();
    expect(second.rec.blind).toBeUndefined();
  }, 120_000);

  it('names where a link leads as a read of its own, whose fact follows the link while its presence does not', async () => {
    const { dir, outside } = readerProject();
    const d = (n: string) => join(dir, 'data', n);
    writeFileSync(d('t1'), 'same');
    writeFileSync(d('t2'), 'same');
    for (const n of ['rl', 'rl2', 'ls', 'nat']) symlinkSync('t1', d(n));
    writeFileSync(
      join(dir, 'reader.spec.ts'),
      String.raw`
import { it, expect } from 'vitest';
import { lstatSync, readlinkSync, realpathSync, promises } from 'node:fs';
const at = (n: string) => new URL('./data/' + n, import.meta.url).pathname;
it('real', () => { expect(realpathSync(at('rl')).endsWith('t1')).toBe(true); });
it('native', async () => { expect(realpathSync.native(at('nat')).endsWith('t1')).toBe(true); expect((await promises.realpath(at('nat'))).endsWith('t1')).toBe(true); });
it('readlink', () => { expect(readlinkSync(at('rl2'))).toBe('t1'); });
it('lstat', () => { expect(lstatSync(at('ls')).isSymbolicLink()).toBe(true); });
`,
    );
    const run = await readerRun(dir, outside);
    expect(run.states).toEqual([
      'real passed',
      'native passed',
      'readlink passed',
      'lstat passed',
    ]);
    const fs = (name: string) => run.rec.tests[name]?.fs ?? [];
    expect(fs('real')).toContain('real:data/rl');
    expect(fs('native')).toContain('real:data/nat');
    expect(fs('readlink')).toEqual(['link:data/rl2']);
    expect(fs('lstat')).toEqual(['stat:data/ls']);
    const keys = [
      'real:data/rl',
      'real:data/nat',
      'link:data/rl2',
      'presence:data/rl',
      'presence:data/ls',
    ];
    const was = factsOf(dir, keys);
    const relink = (to: string) => {
      for (const n of ['rl', 'rl2', 'ls', 'nat']) {
        unlinkSync(d(n));
        symlinkSync(to, d(n));
      }
    };
    relink('t2');
    const moved = factsOf(dir, keys);
    expect(keys.filter((k) => moved.get(k) !== was.get(k))).toEqual([
      'real:data/rl',
      'real:data/nat',
      'link:data/rl2',
    ]);
    relink('t1');
    expect(factsOf(dir, keys)).toEqual(was);
  }, 120_000);

  it('names what stat gives as a read of its own, whose fact moves with the size where presence does not', async () => {
    const { dir, outside } = readerProject();
    const d = (n: string) => join(dir, 'data', n);
    for (const n of ['size', 'big', 'prom', 'fh', 'lt'])
      writeFileSync(d(n), 'four');
    symlinkSync('lt', d('ln'));
    writeFileSync(
      join(dir, 'reader.spec.ts'),
      String.raw`
import { it, expect } from 'vitest';
import { existsSync, lstatSync, statSync, promises } from 'node:fs';
const at = (n: string) => new URL('./data/' + n, import.meta.url).pathname;
it('size', () => { expect(statSync(at('size')).size).toBe(4); });
it('bigint', () => { expect(statSync(at('big'), { bigint: true }).size).toBe(4n); expect(statSync(at('nothing'), { throwIfNoEntry: false })).toBeUndefined(); });
it('promise', async () => { expect((await promises.stat(at('prom'))).size).toBe(4); });
it('handle', async () => { const h = await promises.open(at('fh')); try { expect((await h.stat()).size).toBe(4); } finally { await h.close(); } });
it('lstat', () => { expect(lstatSync(at('ln')).isSymbolicLink()).toBe(true); });
it('exists', () => { expect(existsSync(at('size'))).toBe(true); });
`,
    );
    const run = await readerRun(dir, outside);
    expect(run.states).toEqual([
      'size passed',
      'bigint passed',
      'promise passed',
      'handle passed',
      'lstat passed',
      'exists passed',
    ]);
    const fs = (name: string) => run.rec.tests[name]?.fs ?? [];
    expect(fs('size')).toEqual(['stat:data/size']);
    expect(fs('bigint')).toEqual(['stat:data/big', 'stat:data/nothing']);
    expect(fs('promise')).toEqual(['stat:data/prom']);
    expect(fs('handle')).toEqual(['content:data/fh', 'stat:data/fh']);
    expect(fs('lstat')).toEqual(['stat:data/ln']);
    expect(fs('exists')).toEqual(['presence:data/size']);
    const keys = [
      'stat:data/size',
      'stat:data/prom',
      'stat:data/fh',
      'stat:data/ln',
      'presence:data/size',
    ];
    const was = factsOf(dir, keys);
    for (const n of ['size', 'prom', 'fh', 'lt']) writeFileSync(d(n), 'four!');
    const moved = factsOf(dir, keys);
    expect(keys.filter((k) => moved.get(k) !== was.get(k))).toEqual([
      'stat:data/size',
      'stat:data/prom',
      'stat:data/fh',
      'stat:data/ln',
    ]);
  }, 120_000);
});

describe('a self-skip and a read of the runner list, as the recording says them', () => {
  it('carries how a test ended and that it reflects, per test and for the file', () => {
    const r = rec(
      file(
        [
          test('t1', ['same'], L3),
          test('t2', ['same'], L4),
          test('t3', ['s', 't'], L7),
        ],
        { reflects: 1 },
      ),
      new Map([
        ['t1', win([SAME1], { ended: 'skip', reflects: 1 })],
        ['t2', win([SAME2], { ended: 'none' })],
        ['t3', win([T])],
      ]),
    );
    expect(r.tests['same']).toMatchObject({ ended: 'skip', reflects: true });
    expect(r.tests['same#1']).toMatchObject({ ended: 'none' });
    expect('reflects' in r.tests['same#1']!).toBe(false);
    expect('ended' in r.tests['s > t']!).toBe(false);
    expect('reflects' in r.tests['s > t']!).toBe(false);
    expect(r.reflects).toBe(true);
  });

  it('says neither when there is nothing to say, nor for a value no recorder makes', () => {
    const r = rec(
      file([test('t1', ['same'], L3), test('t2', ['same'], L4)]),
      new Map([
        ['t1', win([SAME1])],
        ['t2', win([SAME2], { ended: 'later' as never })],
      ]),
    );
    for (const id of r.order) {
      expect('ended' in r.tests[id]!).toBe(false);
      expect('reflects' in r.tests[id]!).toBe(false);
    }
    expect('reflects' in r).toBe(false);
  });
});
