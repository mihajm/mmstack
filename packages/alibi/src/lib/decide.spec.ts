import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decide,
  guard,
  locationOf,
  places,
  rerun,
  type After,
  type NodeOf,
  type Plan,
} from './decide';
import { DECISION_FORMAT, type SpecDecision } from './decision';
import { pick, type Seen } from './pick';
import { knownGlobals } from './forms';
import { parse } from './parse';
import {
  confirmation,
  record,
  toConfirm,
  treeMarks,
  why,
  type Decision,
  type FsFact,
  type Result,
  type Run,
  type SpecRecord,
} from './record';
import { offsetAt, type Recording, type TestRecording } from './recording';
import type { Entry } from './store';
import { specifiers, summarize, type FileSummary } from './summary';
import { NATIVE_FACTS } from './facts.support';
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
const S = 'a.spec.ts';
const PASS: Result = { state: 'pass', errors: [] };
const SKIP: Result = { state: 'skip', errors: [] };
const THROWN: Result = {
  state: 'fail',
  errors: [{ name: 'TypeError', message: 'x is not a function' }],
};
const COUNTER = 'decl:lib.ts#counter';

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
  facts: Project['facts'] = SOURCE_FACTS,
): Tree {
  const files: Record<string, string> = { 'lib.ts': lib, [S]: spec };
  const resolve = resolver(files);
  const p: Project = {
    files: new Map(),
    resolve: new Map(),
    specs: [S],
    setup: [],
    facts,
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

const unitAt = (t: Tree, from: string) => {
  const unit = t.fnUnit.get(`lib.ts:${LIB.indexOf(from)}`);
  if (unit === undefined) throw new Error(`no unit at ${from}`);
  return unit;
};
const lib = (t: Tree, name: string) => unitAt(t, `function ${name}`);
const cbs = (t: Tree) => t.registered(S);

type T = Partial<TestRecording> & { name: string };

const test = (t: T): TestRecording => ({
  task: `task:${t.name}`,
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
});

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

const ran = (
  r: Recording,
  results: Record<string, Result> = {},
  only: string[] = r.order,
) => new Map(only.map((id) => [id, results[id] ?? PASS]));

const rec = (
  t: Tree,
  r: Recording,
  results = ran(r),
  old?: SpecRecord,
  kind: Run = { run: old ? 'part' : 'full', pin: false },
  wholeFile = false,
) => record(t, S, r, results, old, 1, kind, treeMarks(t), wholeFile);

/** The stored tree of these tests: one node per task, as the report keeps it. */
const entryOf = (r: SpecRecord, drop: string[] = []): Entry => ({
  record: r,
  tree: {
    nodes: Object.fromEntries(
      Object.keys(r.tests)
        .filter((id) => !drop.includes(id))
        .map((id) => [`task:${id}`, { name: id, result: r.tests[id]?.result }]),
    ),
  },
  tasks: Object.fromEntries(
    Object.keys(r.tests).map((id) => [id, `task:${id}`]),
  ),
});

const nodeOf: NodeOf = (stored, task) =>
  (stored as { nodes: Record<string, Record<string, unknown>> }).nodes[task];

/** `decide`, and the check that its answer is plain data. */
function plan(
  t: Tree,
  text: string,
  entry: Entry | undefined,
  over: { wholeFile?: boolean; part?: boolean; fs?: FsFact } = {},
): Plan {
  const out = decide({
    tree: t,
    spec: S,
    text,
    entry,
    marks: treeMarks(t),
    wholeFile: over.wholeFile ?? false,
    part: over.part ?? true,
    node: nodeOf,
    ...(over.fs === undefined ? {} : { fs: over.fs }),
  });
  expect(JSON.parse(JSON.stringify(out))).toStrictEqual(out);
  return out;
}

const decisionOf = (t: Tree, r: SpecRecord, wholeFile = false): Decision => {
  const d = why(t, S, r, treeMarks(t), wholeFile);
  if ('file' in d) throw new Error('decided as a whole file');
  return d;
};

/** `guard`, and the check that its answer is plain data. */
function judge(a: Partial<After> & Pick<After, 'old' | 'recording' | 'rec'>) {
  const out = guard({
    why: { reasons: {}, gone: [], fresh: [], stale: [] },
    results: ran(a.recording),
    errored: false,
    wholeFile: false,
    passWithNoTests: false,
    ...a,
  });
  expect(JSON.parse(JSON.stringify(out ?? null))).toStrictEqual(out ?? null);
  return out;
}

describe('places', () => {
  it('a location is the inverse of offsetAt at every offset, also on empty lines, CRLF and a leading newline', () => {
    for (const text of ['', 'a', '\nab\n\ncd', 'x\r\ny\r\n', 'one\ntwo']) {
      for (let o = 0; o <= text.length; o++) {
        const [line, column] = locationOf(text, o).split(':').map(Number);
        expect(offsetAt(text, line!, column!)).toBe(o);
      }
    }
    expect(locationOf('ab\ncd', 4)).toBe('2:2');
  });

  it('every test registration to the registration a recorded test names, and nothing else', () => {
    const text = `${HEAD}it('a', () => {});\nit.each([1, 2])('e %i', (v) => {}); it('b', () => {});\ndescribe('s', () => {\n  it\n    .concurrent('c', () => {});\n});\nconst helper = () => it('h', () => {});\n`;
    const t = build(text);
    const got = places(t, S, text);
    expect(Object.keys(got)).toEqual(['3:1', '4:16', '4:37', '7:6']);
    expect(Object.values(got)).toEqual(cbs(t));
    for (const [at, cb] of Object.entries(got)) {
      const [line, column] = at.split(':').map(Number);
      const r = t.registrationAt(S, offsetAt(text, line!, column!));
      expect(r?.kind).toBe('test');
      expect(t.regTest.get(r!.callback)).toBe(cb);
    }
  });

  it("under the bundler a place that follows a ')' is also known at that ')', so a test located there is picked by its registration; under plain vitest it is not", () => {
    const text = `${HEAD}it.each([1, 2])('e %i', () => {});\nit('b', () => {});\n`;
    const seen = (column: number): Seen[] =>
      ['e 1', 'e 2'].map((n) => ({
        path: [n],
        line: 3,
        column,
        skipped: false,
      }));
    const bundled = build(text, LIB, NATIVE_FACTS);
    const [each, b] = cbs(bundled);
    expect(text.split('\n')[2]!.slice(14, 16)).toBe(')(');
    expect(places(bundled, S, text)).toEqual({
      '3:16': each,
      '3:15': each,
      '4:1': b,
    });
    const decision = (t: Tree): SpecDecision => ({
      format: DECISION_FORMAT,
      places: places(t, S, text),
      tests: {
        'e 1': { cb: each!, replay: { name: 'e 1', result: PASS } },
        'e 2': { cb: each!, replay: { name: 'e 2', result: PASS } },
      },
    });
    const got = pick(decision(bundled), seen(15), []);
    expect(got.run).toEqual(new Map());
    expect([...got.replay.keys()]).toEqual([0, 1]);
    const plain = build(text);
    expect(cbs(plain)).toEqual([each, b]);
    expect(places(plain, S, text)).toEqual({ '3:16': each, '4:1': b });
    expect(pick(decision(plain), seen(15), []).run).toEqual(
      new Map([
        [0, 'not tied'],
        [1, 'not tied'],
      ]),
    );
    expect(pick(decision(plain), seen(16), []).run).toEqual(new Map());
  });
});

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const SOURCE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    if (d.name === 'node_modules' || d.name.startsWith('.')) return [];
    const path = join(dir, d.name);
    if (d.isDirectory()) return sources(path);
    return SOURCE.test(d.name) && !d.name.endsWith('.d.ts') ? [path] : [];
  });
}

/** A package as `plugin.ts` summarizes a project, with a resolver of relative specifiers only. */
function packageTree(root: string): { t: Tree; texts: Map<string, string> } {
  const key = (path: string) => relative(root, path).split(sep).join('/');
  const p: Project = {
    files: new Map(),
    resolve: new Map(),
    specs: [],
    setup: [],
    facts: SOURCE_FACTS,
  };
  const texts = new Map<string, string>();
  for (const path of sources(root)) {
    const k = key(path);
    const text = readFileSync(path, 'utf8');
    if (k.endsWith('.spec.ts')) {
      p.specs.push(k);
      texts.set(k, text);
    }
    const parsed = parse(k, text);
    const s = parsed ? summarize(parsed, OPTIONS) : undefined;
    p.files.set(k, s ?? 'does not parse');
    for (const sp of s ? specifiers(s) : []) {
      let target: Target = { k: 'missing' };
      if (!sp.startsWith('.'))
        target = { k: 'package', name: sp, key: '', inlined: false };
      else
        for (const end of ['', '.ts', '.tsx', '.js', '/index.ts']) {
          const file = join(root, dirname(k), `${sp}${end}`);
          if (existsSync(file) && statSync(file).isFile()) {
            target = { k: 'file', path: key(file) };
            break;
          }
        }
      p.resolve.set(`${k}\n${sp}`, target);
    }
  }
  return { t: tree(p), texts };
}

describe('places on every spec file of this repository', () => {
  it('each place finds its registration again through offsetAt and registrationAt', () => {
    let specs = 0;
    let placed = 0;
    let registered = 0;
    const wrong: string[] = [];
    for (const name of readdirSync(PACKAGES)) {
      const root = join(PACKAGES, name);
      if (!statSync(root).isDirectory()) continue;
      const { t, texts } = packageTree(root);
      for (const [spec, text] of texts) {
        specs++;
        registered += t.registered(spec).length;
        for (const [at, cb] of Object.entries(places(t, spec, text))) {
          placed++;
          const [line, column] = at.split(':').map(Number);
          const r = t.registrationAt(spec, offsetAt(text, line!, column!));
          if (r?.kind !== 'test' || t.regTest.get(r.callback) !== cb)
            wrong.push(`${name}/${spec} ${at}`);
        }
      }
    }
    console.log(
      `places over the repository: ${specs} spec files, ${registered} test registrations, ${placed} places, ${wrong.length} wrong`,
    );
    expect(wrong).toEqual([]);
    expect(specs).toBeGreaterThan(100);
    expect(placed).toBeGreaterThan(1000);
    expect(placed).toBeLessThanOrEqual(registered);
  }, 300_000);
});

const THREE = `${HEAD}it('a', () => { used(); });\nit('b', () => { other(); });\nit('c', () => { idle(); });\n`;

function three(text = THREE) {
  const t = build(text);
  const [a, b, c] = cbs(t) as [string, string, string];
  const r = recording({
    a: { name: 'a', cb: a, fns: [a, lib(t, 'used'), lib(t, 'helper')] },
    b: { name: 'b', cb: b, fns: [b, lib(t, 'other')] },
    c: { name: 'c', cb: c, fns: [c, lib(t, 'idle')] },
  });
  return { t, a, b, c, r };
}

const otherEdited = (text = THREE) =>
  build(text, LIB.replace('return 2;', 'return 20;'));

describe('the decision for one spec file', () => {
  const { t, a, b, c, r } = three();
  const first = rec(t, r);

  it('no entry: the whole file, no record', () => {
    expect(plan(t, THREE, undefined)).toEqual({
      run: 'full',
      why: { file: [{ kind: 'no record' }] },
    });
  });

  it('a file-level change: the whole file, with its reasons', () => {
    const text = `${THREE}console.log(1);\n`;
    expect(plan(build(text), text, entryOf(first))).toEqual({
      run: 'full',
      why: { file: [{ kind: 'statement', module: S }] },
    });
  });

  it('nothing changed: nothing runs', () => {
    expect(plan(t, THREE, entryOf(first))).toEqual({
      run: 'cached',
      why: { reasons: {}, gone: [], fresh: [], stale: [] },
    });
  });

  it('an entry whose stored tree lacks a node the record needs is no entry', () => {
    const none = { run: 'full', why: { file: [{ kind: 'no record' }] } };
    expect(plan(t, THREE, entryOf(first, ['b']))).toEqual(none);
    const { b: _, ...tasks } = entryOf(first).tasks;
    expect(plan(t, THREE, { ...entryOf(first), tasks })).toEqual(none);
    const failed = rec(t, r, ran(r, { b: THROWN }));
    expect(plan(t, THREE, entryOf(failed, ['b']))).toMatchObject({
      run: 'part',
    });
  });

  it('a change: a run in part; a test with no reason and a result is replayed from its node', () => {
    const edited = otherEdited();
    const got = plan(edited, THREE, entryOf(first));
    expect(got).toEqual({
      run: 'part',
      why: {
        reasons: { b: [{ kind: 'changed', unit: lib(t, 'other') }] },
        gone: [],
        fresh: [],
        stale: ['b'],
      },
      decision: {
        format: DECISION_FORMAT,
        places: places(edited, S, THREE),
        tests: {
          a: { cb: a, replay: { name: 'a', result: PASS } },
          b: { cb: b, run: true },
          c: { cb: c, replay: { name: 'c', result: PASS } },
        },
      },
    });
  });

  it('each recorded test carries exactly one of: a reason to run, a node to replay, or neither', () => {
    const skipped = rec(
      t,
      recording({ ...r.tests, c: { ...r.tests['c']!, skipped: true } }),
      ran(r, { c: SKIP }),
    );
    const got = plan(otherEdited(), THREE, entryOf(skipped));
    expect(got.run === 'part' && got.decision.tests).toEqual({
      a: { cb: a, replay: { name: 'a', result: PASS } },
      b: { cb: b, run: true },
      c: { cb: c },
    });
    if (got.run !== 'part') return;
    const back = JSON.parse(
      JSON.stringify(got.decision),
    ) as typeof got.decision;
    expect(back).toStrictEqual(got.decision);
    for (const d of Object.values(back.tests))
      expect(d.run === true && d.replay !== undefined).toBe(false);
  });

  it('where a run in part is not allowed: the whole file, with the test-level decision', () => {
    const got = plan(otherEdited(), THREE, entryOf(first), { part: false });
    expect(got).toMatchObject({
      run: 'full',
      why: { reasons: { b: [{ kind: 'changed' }] } },
    });
    expect(plan(t, THREE, entryOf(first), { part: false })).toMatchObject({
      run: 'cached',
    });
  });

  it('a gone test is not in the decision; a fresh registration alone runs the file in part', () => {
    const text = THREE.replace("it('b', () => { other(); });\n", '');
    const got = plan(build(text), text, entryOf(first));
    expect(got).toMatchObject({ run: 'part', why: { gone: ['b'] } });
    if (got.run !== 'part') return;
    expect(Object.keys(got.decision.tests)).toEqual(['a', 'c']);
    const more = `${THREE}it('n', () => {});\n`;
    const fresh = plan(build(more), more, entryOf(first));
    expect(fresh).toMatchObject({ run: 'part', why: { reasons: {} } });
    if (fresh.run !== 'part') return;
    expect(fresh.why.fresh).toHaveLength(1);
    expect(Object.values(fresh.decision.tests).every((d) => d.replay)).toBe(
      true,
    );
  });

  it('a skipped test is replayed only when it has a result; with none, the worker decides', () => {
    const skipped = rec(
      t,
      recording({ ...r.tests, c: { ...r.tests['c']!, skipped: true } }),
      ran(r, { c: SKIP }),
    );
    const got = plan(otherEdited(), THREE, entryOf(skipped));
    expect(got).toMatchObject({ run: 'part' });
    if (got.run !== 'part') return;
    expect(got.decision.tests['c']).toEqual({ cb: c });
    expect(plan(t, THREE, entryOf(skipped))).toMatchObject({ run: 'cached' });
    expect(plan(t, THREE, entryOf(skipped, ['c']))).toMatchObject({
      run: 'full',
    });
    const kept = structuredClone(first);
    kept.tests['c']!.skipped = true;
    const again = plan(otherEdited(), THREE, entryOf(kept));
    expect(again.run === 'part' && again.decision.tests['c']).toEqual({
      cb: c,
      replay: { name: 'c', result: PASS },
    });
  });

  it('a result that cannot be reused runs, the others are replayed', () => {
    const failed = rec(t, r, ran(r, { b: THROWN }));
    const got = plan(t, THREE, entryOf(failed));
    expect(got).toMatchObject({
      run: 'part',
      why: { reasons: { b: [{ kind: 'not reusable' }] } },
    });
    if (got.run !== 'part') return;
    expect(got.decision.tests['b']).toEqual({ cb: b, run: true });
    expect(Object.keys(got.decision.tests['a']!)).toEqual(['cb', 'replay']);
  });

  it('the user’s whole-file setting: a change runs every test, nothing is replayed', () => {
    const got = plan(otherEdited(), THREE, entryOf(first), { wholeFile: true });
    expect(got).toMatchObject({ run: 'part' });
    if (got.run !== 'part') return;
    expect(Object.keys(got.why.reasons).sort()).toEqual(['a', 'b', 'c']);
    expect(Object.values(got.decision.tests).some((d) => d.replay)).toBe(false);
    expect(Object.values(got.decision.tests).every((d) => d.run)).toBe(true);
  });

  it('a moved registration: the places follow the file as it is now', () => {
    const text = `${HEAD}it('b', () => { other(); });\nit('a', () => { used(); });\nit('c', () => { idle(); });\n`;
    const moved = build(text, LIB.replace('return 3;', 'return 30;'));
    const got = plan(moved, text, entryOf(first));
    expect(got).toMatchObject({
      run: 'part',
      why: { reasons: { c: [{ kind: 'changed' }] } },
    });
    if (got.run !== 'part') return;
    expect(got.decision.places).toEqual({ '3:1': b, '4:1': a, '5:1': c });
    expect(places(t, S, THREE)).toEqual({ '3:1': a, '4:1': b, '5:1': c });
  });
});

describe('the guards after a run in part, each alone (a record with overlapping hooks keeps none, so a hook "appears" after each of its runs in part: accepted as cost)', () => {
  const { t, r } = three();
  const first = rec(t, r);
  const base = { old: first, recording: r, rec: first };
  const without = (id: string) =>
    recording(
      Object.fromEntries(Object.entries(r.tests).filter(([k]) => k !== id)),
    );

  it('nothing tripped: what the run reported stands', () => {
    expect(judge(base)).toBeUndefined();
  });

  it('an error outside every test: pinned', () => {
    expect(judge({ ...base, errored: true })).toEqual({
      guard: 'error',
      pin: true,
      keep: 'old',
      about: [],
    });
  });

  it('a recorded test gone unexplained: pinned; explained by a selected test of its registration: none', () => {
    const r2 = without('b');
    expect(judge({ ...base, recording: r2 })).toEqual({
      guard: 'lost',
      pin: true,
      keep: 'old',
      about: ['b'],
    });
    const why = {
      reasons: { b: [{ kind: 'not reusable' as const }] },
      gone: [],
      fresh: [],
      stale: [],
    };
    expect(judge({ ...base, recording: r2, why })).toBeUndefined();
    const gone = { ...why, reasons: {}, gone: ['b'] };
    expect(judge({ ...base, recording: r2, why: gone })).toBeUndefined();
  });

  it('the file’s window grew: its functions, its import targets, its roots', () => {
    const used = lib(t, 'used');
    for (const [over, about] of [
      [{ fns: [used] }, `fns:${used}`],
      [{ expands: ['x.ts'] }, 'expands:x.ts'],
      [{ dynRoots: ['x.ts'] }, 'dynRoots:x.ts'],
    ] as [Partial<Recording>, string][]) {
      expect(judge({ ...base, recording: recording(r.tests, over) })).toEqual({
        guard: 'grew',
        pin: false,
        keep: 'old',
        about: [about],
      });
    }
    const held = {
      ...first,
      fns: [used],
      expands: ['x.ts'],
      dynRoots: ['x.ts'],
    };
    const same = recording(r.tests, {
      fns: [used],
      expands: ['x.ts'],
      dynRoots: ['x.ts'],
    });
    expect(judge({ ...base, old: held, recording: same })).toBeUndefined();
  });

  it('a dependency the run lost that the record does not hold: an unnamed import, an unplaced one, a lost marker', () => {
    for (const [over, about] of [
      [{ unnamed: true }, 'unnamed'],
      [{ unplaced: ['a.spec.ts:1\n./x'] }, 'unplaced:a.spec.ts:1\n./x'],
      [{ lost: ['m.ts:9'] }, 'lost:m.ts:9'],
    ] as [Partial<Recording>, string][]) {
      expect(judge({ ...base, recording: recording(r.tests, over) })).toEqual({
        guard: 'lost dependency',
        pin: false,
        keep: 'new',
        about: [about],
      });
    }
    const held = {
      ...first,
      unnamed: true,
      unplaced: ['a.spec.ts:1\n./x'],
      lost: ['m.ts:9'],
    };
    const same = recording(r.tests, {
      unnamed: true,
      unplaced: ['a.spec.ts:1\n./x'],
      lost: ['m.ts:9'],
    });
    expect(judge({ ...base, old: held, recording: same })).toBeUndefined();
    const inTest = recording({
      ...r.tests,
      b: { ...r.tests['b']!, unnamed: true },
    });
    expect(judge({ ...base, recording: inTest })).toBeUndefined();
  });

  it('a suite with no test in it: unless the project passes with no tests', () => {
    const bare = recording(r.tests, { bare: 1 });
    expect(judge({ ...base, recording: bare })).toMatchObject({
      guard: 'bare',
      pin: false,
    });
    expect(
      judge({ ...base, recording: bare, passWithNoTests: true }),
    ).toBeUndefined();
  });

  it('a hook phase that appeared', () => {
    const hooked = recording(r.tests, { hooks: { 's@before': {} } });
    expect(judge({ ...base, recording: hooked })).toEqual({
      guard: 'hook appeared',
      pin: false,
      keep: 'old',
      about: ['s@before'],
    });
    const had = { ...first, hooks: { 's@before': {} } };
    expect(judge({ ...base, old: had, recording: hooked })).toBeUndefined();
  });

  it('a suite with hooks that has no test that runs any more', () => {
    const anchored = { ...first, anchors: { s: ['x'], '': ['y'] } };
    expect(judge({ ...base, old: anchored })).toEqual({
      guard: 'hook vanished',
      pin: false,
      keep: 'old',
      about: ['s'],
    });
    const inside = (skipped: boolean) =>
      recording({
        ...r.tests,
        's > d': { name: 's > d', suite: ['s'], skipped },
      });
    expect(
      judge({ ...base, old: anchored, recording: inside(false) }),
    ).toBeUndefined();
    expect(
      judge({ ...base, old: anchored, recording: inside(true) }),
    ).toMatchObject({ guard: 'hook vanished' });
    const prefix = recording({ ...r.tests, 'sx > d': { name: 'sx > d' } });
    expect(judge({ ...base, old: anchored, recording: prefix })).toMatchObject({
      guard: 'hook vanished',
    });
  });

  it('a whole-file record, or the user’s setting, after a run in part: the new record’s pin', () => {
    const whole = { ...first, wholeFile: true };
    const some = ran(r, {}, ['a']);
    expect(judge({ ...base, rec: whole, results: some })).toEqual({
      guard: 'whole file',
      pin: false,
      keep: 'new',
      about: ['b', 'c'],
    });
    expect(judge({ ...base, results: some, wholeFile: true })).toMatchObject({
      guard: 'whole file',
    });
    expect(judge({ ...base, rec: whole, results: new Map() })).toBeUndefined();
    expect(judge({ ...base, rec: whole })).toBeUndefined();
  });

  it('a group of the new record of which some members ran and some did not', () => {
    const grouped = { ...first, groups: [['a', 'b']] };
    expect(
      judge({ ...base, rec: grouped, results: ran(r, {}, ['a']) }),
    ).toEqual({ guard: 'group', pin: false, keep: 'new', about: ['b'] });
    expect(
      judge({ ...base, rec: grouped, results: ran(r, {}, ['c']) }),
    ).toBeUndefined();
    expect(
      judge({ ...base, rec: grouped, results: ran(r, {}, ['a', 'b']) }),
    ).toBeUndefined();
  });
});

/** A run in part as the worker makes it: the tests in `run` ran, the others were replayed and opened no window. */
function partRun(
  t: Tree,
  old: SpecRecord,
  r: Recording,
  run: string[],
  over: Partial<After> = {},
) {
  const r2 = {
    ...r,
    tests: Object.fromEntries(
      Object.entries(r.tests).map(([id, x]) => [
        id,
        { ...x, window: run.includes(id) },
      ]),
    ),
  };
  const results = ran(r2, {}, run);
  const made = rec(t, r2, results, old);
  return judge({
    old,
    why: decisionOf(t, old),
    recording: r2,
    results,
    rec: made,
    ...over,
  });
}

describe('composed', () => {
  const EACH = `${HEAD}it.each([1, 2])('e %i', (v) => { if (v === 1) used(); else other(); });\nit('z', () => { idle(); });\n`;

  it('a test gone at run time, explained by a selected row of its registration; and gone unexplained', () => {
    const t = build(EACH);
    const [e, z] = cbs(t) as [string, string];
    const r = recording({
      'e 1': { name: 'e 1', cb: e, fns: [e, lib(t, 'used'), lib(t, 'helper')] },
      'e 2': { name: 'e 2', cb: e, fns: [e, lib(t, 'other')] },
      z: { name: 'z', cb: z, fns: [z, lib(t, 'idle')] },
    });
    const first = rec(t, r);
    const { 'e 1': _, ...rest } = r.tests;
    const r2 = recording(rest);
    const edited = build(EACH, LIB.replace('return 2;', 'return 20;'));
    expect(decisionOf(edited, first).reasons).toEqual({
      'e 2': [{ kind: 'changed', unit: lib(t, 'other') }],
    });
    expect(partRun(edited, first, r2, ['e 2'])).toBeUndefined();
    const elsewhere = build(EACH, LIB.replace('return 3;', 'return 30;'));
    expect(partRun(elsewhere, first, r2, ['z'])).toEqual({
      guard: 'lost',
      pin: true,
      keep: 'old',
      about: ['e 1'],
    });
  });

  it('a concurrent set with one member that must run: both run, nothing trips', () => {
    const text = `${HEAD}it.concurrent('a', () => { used(); });\nit.concurrent('b', () => { other(); });\nit('c', () => { idle(); });\n`;
    const t = build(text);
    const [a, b, c] = cbs(t) as [string, string, string];
    const r = recording(
      {
        a: {
          name: 'a',
          cb: a,
          concurrent: true,
          fns: [a, lib(t, 'used'), lib(t, 'helper')],
        },
        b: { name: 'b', cb: b, concurrent: true, fns: [b, lib(t, 'other')] },
        c: { name: 'c', cb: c, fns: [c, lib(t, 'idle')] },
      },
      { batches: [['a', 'b']] },
    );
    const first = rec(t, r);
    const edited = build(text, LIB.replace('return 1;', 'return 10;'));
    const got = plan(edited, text, entryOf(first));
    expect(got.run === 'part' && got.decision.tests).toEqual({
      a: { cb: a, run: true },
      b: { cb: b, run: true },
      c: { cb: c, replay: { name: 'c', result: PASS } },
    });
    expect(partRun(edited, first, r, ['a', 'b'])).toBeUndefined();
    expect(partRun(edited, first, r, ['a'])).toMatchObject({
      guard: 'group',
      about: ['b'],
    });
  });

  it('a file that became whole-file in the run: the whole file runs, from the new record', () => {
    const { t, r } = three();
    const first = rec(t, r);
    const edited = otherEdited();
    expect(partRun(edited, first, r, ['b'])).toBeUndefined();
    const stray = recording(r.tests, { stray: true });
    expect(partRun(edited, first, stray, ['b'])).toEqual({
      guard: 'whole file',
      pin: false,
      keep: 'new',
      about: ['a', 'c'],
    });
  });

  it('a group formed by this run with one member not run', () => {
    const text = `${HEAD}it('w', () => { bump(); });\nit('r', () => { peek(); });\nit('x', () => { idle(); });\n`;
    const t = build(text);
    const [w, rd, x] = cbs(t) as [string, string, string];
    const BUMP = unitAt(t, '() => { counter');
    const PEEK = unitAt(t, '() => counter');
    const tests = (wrote: boolean): Record<string, T> => ({
      w: {
        name: 'w',
        cb: w,
        fns: [w, BUMP],
        access: wrote ? { [COUNTER]: { exposed: false, wrote: true } } : {},
      },
      r: {
        name: 'r',
        cb: rd,
        fns: [rd, PEEK],
        access: { [COUNTER]: { exposed: true, wrote: false } },
      },
      x: { name: 'x', cb: x, fns: [x, lib(t, 'idle')] },
    });
    const first = rec(t, recording(tests(false)));
    expect(first.groups).toEqual([]);
    const edited = build(text, LIB.replace('counter++;', 'counter += 2;'));
    expect(Object.keys(decisionOf(edited, first).reasons)).toEqual(['w']);
    expect(partRun(edited, first, recording(tests(true)), ['w'])).toEqual({
      guard: 'group',
      pin: false,
      keep: 'new',
      about: ['r'],
    });
    expect(
      partRun(edited, first, recording(tests(true)), ['w', 'r']),
    ).toBeUndefined();
  });

  it('a result that cannot be reused: it runs; the same result again trips nothing, another on the same inputs is a flip and the file runs whole', () => {
    const { t, r } = three();
    const failed = rec(t, r, ran(r, { b: THROWN }));
    expect(plan(t, THREE, entryOf(failed))).toMatchObject({ run: 'part' });
    const r2 = {
      ...r,
      tests: {
        ...r.tests,
        a: { ...r.tests['a']!, window: false },
        c: { ...r.tests['c']!, window: false },
      },
    };
    const after = (results: Map<string, Result>) => {
      const made = rec(t, r2, results, failed);
      return {
        made,
        tripped: judge({
          old: failed,
          why: decisionOf(t, failed),
          recording: r2,
          results,
          rec: made,
        }),
      };
    };
    const flip = after(ran(r2, {}, ['b']));
    expect([flip.made.flaky, flip.made.pinned]).toEqual([['b'], true]);
    expect(flip.tripped).toEqual({
      guard: 'whole file',
      pin: false,
      keep: 'new',
      about: ['a', 'c'],
    });
    const again = after(ran(r2, { b: THROWN }, ['b']));
    expect(again.tripped).toBeUndefined();
    expect([again.made.flaky, again.made.pinned]).toEqual([[], false]);
    expect(plan(t, THREE, entryOf(again.made))).toMatchObject({ run: 'part' });
  });
});

describe('what a test read from disk, in the decision and the guard', () => {
  const { t, a, b, c } = three();
  const disk = new Map([['content:data.txt', 'one']]);
  const fs: FsFact = (key) => disk.get(key) ?? 'absent';
  const reads = recording(
    {
      a: { name: 'a', cb: a, fns: [a], fs: ['content:data.txt'] },
      b: { name: 'b', cb: b, fns: [b] },
      c: { name: 'c', cb: c, fns: [c] },
    },
    { fs: ['presence:setup.json'] },
  );
  const first = record(
    t,
    S,
    reads,
    ran(reads),
    undefined,
    1,
    { run: 'full', pin: false },
    treeMarks(t),
    false,
    fs,
  );

  it('decides on the facts it is given: nothing when they hold, a run in part of the reader when one moved', () => {
    expect(plan(t, THREE, entryOf(first), { fs })).toMatchObject({
      run: 'cached',
    });
    const moved: FsFact = (key) =>
      key === 'content:data.txt' ? 'two' : fs(key);
    const p = plan(t, THREE, entryOf(first), { fs: moved });
    expect(p).toMatchObject({
      run: 'part',
      why: {
        reasons: { a: [{ kind: 'changed', unit: 'fs:content:data.txt' }] },
      },
    });
    const file: FsFact = (key) =>
      key === 'presence:setup.json' ? 'file' : fs(key);
    expect(plan(t, THREE, entryOf(first), { fs: file })).toEqual({
      run: 'full',
      why: { file: [{ kind: 'changed', unit: 'fs:presence:setup.json' }] },
    });
  });

  it("the file's window grew by a read the record does not hold: a substitute run; one it holds: none", () => {
    const grown = recording(reads.tests, {
      fs: ['presence:setup.json', 'content:late.json'],
    });
    expect(judge({ old: first, recording: grown, rec: first })).toEqual({
      guard: 'grew',
      pin: false,
      keep: 'old',
      about: ['fs:content:late.json'],
    });
    expect(
      judge({
        old: first,
        recording: recording(reads.tests, { fs: ['presence:setup.json'] }),
        rec: first,
      }),
    ).toBeUndefined();
    expect(
      judge({ old: first, recording: recording(reads.tests), rec: first }),
    ).toBeUndefined();
  });

  it('a worker that could not see the disk is a dependency the run lost', () => {
    expect(
      judge({
        old: first,
        recording: recording(reads.tests, { blind: true }),
        rec: first,
      }),
    ).toEqual({
      guard: 'lost dependency',
      pin: false,
      keep: 'new',
      about: ['blind'],
    });
  });
});

describe('a reflecting file, a stored failure, and what the second pass leaves to run', () => {
  const AS: Result = {
    state: 'fail',
    errors: [{ name: 'AssertionError', message: 'expected 1 to be 2' }],
  };
  const withReflects = (r: Recording, on: boolean): Recording =>
    on ? ({ ...r, reflects: true } as Recording) : r;

  it('the file’s window grew by a read of the runner’s list the record does not hold: a substitute run', () => {
    const { t, r } = three();
    const first = rec(t, r);
    const base = { old: first, recording: withReflects(r, true), rec: first };
    expect(judge(base)).toEqual({
      guard: 'grew',
      pin: false,
      keep: 'old',
      about: ['reflects'],
    });
    const held = rec(t, withReflects(r, true));
    expect(held.reflects).toBe(true);
    expect(judge({ ...base, old: held })).toBeUndefined();
    expect(judge({ ...base, old: held, recording: r })).toBeUndefined();
  });

  it('cacheFailures off: a stored failure runs; on, it is replayed from its node', () => {
    const { t, r } = three();
    const results = ran(r, { b: AS });
    const held = record(
      t,
      S,
      r,
      results,
      undefined,
      1,
      { run: 'full', pin: false },
      treeMarks(t),
      false,
      undefined,
      undefined,
      {
        confirmed: confirmation(
          toConfirm(t, S, r, results, rec(t, r, results))!,
          results,
          results,
          false,
        ),
      },
    );
    expect(held.tests['b']!.result).toEqual(AS);
    expect(plan(t, THREE, entryOf(held))).toMatchObject({ run: 'cached' });
    const off = decide({
      tree: t,
      spec: S,
      text: THREE,
      entry: entryOf(held),
      marks: treeMarks(t),
      wholeFile: false,
      part: true,
      node: nodeOf,
      cacheFailures: false,
    });
    expect(off.run === 'part' && off.decision.tests).toEqual({
      a: { cb: expect.any(String), replay: { name: 'a', result: PASS } },
      b: { cb: expect.any(String), run: true },
      c: { cb: expect.any(String), replay: { name: 'c', result: PASS } },
    });
  });

  it('composed: a failure in a run in part that does not repeat pins the file, and the rest of it runs in full in the same invocation, from the new record', () => {
    const { t, r } = three();
    const first = rec(t, r);
    const edited = otherEdited();
    const r2 = {
      ...r,
      tests: {
        ...r.tests,
        a: { ...r.tests['a']!, window: false },
        c: { ...r.tests['c']!, window: false },
      },
    };
    const results = ran(r2, { b: AS }, ['b']);
    const made = rec(edited, r2, results, first);
    expect(
      judge({
        old: first,
        why: decisionOf(edited, first),
        recording: r2,
        results,
        rec: made,
      }),
    ).toBeUndefined();
    const ask = toConfirm(edited, S, r2, results, made)!;
    expect(ask).toEqual({ failed: ['b'], tests: ['b'] });
    const pass = new Map([['b', PASS]]);
    const settled = record(
      edited,
      S,
      r2,
      results,
      first,
      1,
      { run: 'part', pin: false },
      treeMarks(edited),
      false,
      undefined,
      undefined,
      {
        confirmed: confirmation(ask, results, pass, false),
      },
    );
    expect([settled.flaky, settled.pinned, settled.wholeFile]).toEqual([
      ['b'],
      true,
      true,
    ]);
    expect(
      rerun({ rec: settled, recording: r2, results, wholeFile: false }),
    ).toEqual({
      guard: 'whole file',
      pin: false,
      keep: 'new',
      about: ['a', 'c'],
    });
    expect(
      rerun({ rec: made, recording: r2, results, wholeFile: false }),
    ).toBeUndefined();
    expect(
      rerun({
        rec: settled,
        recording: r2,
        results: ran(r2),
        wholeFile: false,
      }),
    ).toBeUndefined();
    expect(
      rerun({ rec: made, recording: r2, results, wholeFile: true }),
    ).toMatchObject({
      guard: 'whole file',
    });
    const repeated = record(
      edited,
      S,
      r2,
      results,
      first,
      1,
      { run: 'part', pin: false },
      treeMarks(edited),
      false,
      undefined,
      undefined,
      {
        confirmed: confirmation(ask, results, results, false),
      },
    );
    expect([repeated.flaky, repeated.tests['b']!.result]).toEqual([[], AS]);
    expect(plan(edited, THREE, entryOf(repeated))).toMatchObject({
      run: 'cached',
    });
  });
});
