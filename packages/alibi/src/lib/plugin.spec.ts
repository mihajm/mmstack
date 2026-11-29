import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mergeConfig, searchForWorkspaceRoot, type Plugin } from 'vite';
import { createVitest } from 'vitest/node';
import type { InlineConfig, TestCase, TestRunResult } from 'vitest/node';
import {
  alibi,
  refusal,
  relativeOnly,
  type AlibiPlugin,
  type Arrival,
  type Options,
} from './plugin';
import { recording, type Recording } from './recording';
import { Store, storeDir } from './store';
import { tree, type Project } from './tree';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

type Files = Record<string, string>;
type Run = {
  dir: string;
  plugin: AlibiPlugin;
  arrivals: Arrival[];
  result: TestRunResult;
  files: Files;
};

/** A real `node_modules` of links to the worktree's entries: the store lands in the project, not the worktree. */
function modules(dir: string) {
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
}

/** Empties the project's store, so a second run in the same folder records again. */
const forget = (dir: string) => new Store(storeDir(dir)).clear();

function project(dir: string, files: Files) {
  mkdirSync(dir, { recursive: true });
  modules(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

async function vitest(
  dir: string,
  test: InlineConfig,
  plugins: Plugin[],
): Promise<TestRunResult> {
  const exitCode = process.exitCode;
  const v = await createVitest(
    { root: dir, config: false, reporters: [], watch: false },
    {
      plugins,
      cacheDir: join(dir, '.vite'),
      logLevel: 'silent',
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 1,
        ...test,
      },
    },
  );
  try {
    return await v.runTestSpecifications(
      await v.globTestSpecifications(),
      true,
    );
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
}

async function run(
  files: Files,
  test: InlineConfig = {},
  options: Options = {},
): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), 'alibi-plugin-'));
  project(dir, files);
  const plugin = alibi(options);
  const result = await vitest(dir, test, [plugin]);
  return { dir, plugin, arrivals: plugin.arrivals, result, files };
}

function recordingsOf(plugin: AlibiPlugin): Map<string, Recording> {
  const t = plugin.tree();
  const out = new Map<string, Recording>();
  if (t === undefined) return out;
  for (const a of plugin.arrivals)
    if (a.recording)
      out.set(a.key, recording(t, a.key, a.recording, a.windows, a.text));
  return out;
}

const recordings = (r: Run) => recordingsOf(r.plugin);

/** Every pair the tree looks up in its resolution map that the map was never given. */
function askedNotOffered(p: Project): string[] {
  const asked = new Set<string>();
  class Guarded extends Map<
    string,
    Project['resolve'] extends Map<string, infer T> ? T : never
  > {
    override get(key: string) {
      if (!this.has(key)) asked.add(key);
      return super.get(key);
    }
  }
  const t = tree({ ...p, resolve: new Guarded(p.resolve) });
  const paths = [...p.files.keys()];
  t.projectKey();
  t.loadProgram(paths);
  t.closure([...t.units.keys()], paths, paths);
  for (const path of paths) {
    t.exportNames(path);
    const s = p.files.get(path);
    if (s === undefined || s === 'does not parse') continue;
    for (const n of [...s.tops, ...s.imports.map((i) => i.local)])
      t.watchedKey(path, n);
  }
  return [...asked].sort();
}

function one(r: Run, spec = 'a.spec.ts'): Recording {
  const rec = recordings(r).get(spec);
  if (rec === undefined) throw new Error(`no recording for ${spec}`);
  return rec;
}

const states = (r: TestRunResult) =>
  Object.fromEntries(
    r.testModules.flatMap((m) =>
      [...m.children.allTests()].map((t: TestCase) => [
        t.fullName,
        t.result().state,
      ]),
    ),
  );

const fns = (rec: Recording, test: string) =>
  (rec.tests[test]?.fns ?? []).filter((u) => !u.startsWith('fn:a.spec.ts'));

const LIB = [
  'export function used() { return 1; }',
  'export function other() { return 2; }',
  'export function atLoad() { return 3; }',
  'export function each() { return 4; }',
  'export function once() { return 5; }',
  '',
].join('\n');

describe('alibi on small projects', { timeout: 60_000 }, () => {
  it('puts a function in the record of the test that called it, and load and hooks in the right place', async () => {
    const r = await run({
      'lib.ts': LIB,
      'a.spec.ts': [
        "import { it, beforeEach, beforeAll } from 'vitest';",
        "import { used, other, atLoad, each, once } from './lib';",
        'atLoad();',
        'beforeAll(() => { once(); });',
        'beforeEach(() => { each(); });',
        "it('one', () => { used(); });",
        "it('two', () => { other(); });",
        '',
      ].join('\n'),
    });
    expect(states(r.result)).toEqual({ one: 'passed', two: 'passed' });
    const rec = one(r);
    expect(fns(rec, 'one').sort()).toEqual([
      'fn:lib.ts#each',
      'fn:lib.ts#used',
    ]);
    expect(fns(rec, 'two').sort()).toEqual([
      'fn:lib.ts#each',
      'fn:lib.ts#other',
    ]);
    expect(rec.fns).toContain('fn:lib.ts#atLoad');
    expect(rec.fns).toContain('fn:lib.ts#once');
    expect(rec.fns).not.toContain('fn:lib.ts#used');
    expect(Object.keys(rec.hooks).sort()).toEqual(['@after', '@before']);
    expect(rec.tests['one']?.cb).toBeDefined();
    expect(rec.lost).toEqual([]);
    expect(rec.dropped).toEqual([]);
  });

  it('gives a skipped test and a todo no window and no record, and the run ends cleanly', async () => {
    const r = await run({
      'lib.ts': LIB,
      'a.spec.ts': [
        "import { it } from 'vitest';",
        "import { used, other } from './lib';",
        "it('runs', () => { used(); });",
        "it.skip('skipped', () => { other(); });",
        "it.todo('later');",
        '',
      ].join('\n'),
    });
    expect(states(r.result)).toEqual({
      runs: 'passed',
      skipped: 'skipped',
      later: 'skipped',
    });
    expect(r.result.unhandledErrors).toEqual([]);
    const a = r.arrivals[0]!;
    expect(
      a.recording?.collected.map((c) => [c.path.join(' > '), c.run]),
    ).toEqual([
      ['runs', 1],
      ['skipped', 0],
      ['later', 0],
    ]);
    expect(a.windows.size).toBe(1);
    const rec = one(r);
    expect(rec.tests['skipped']).toMatchObject({ skipped: true, fns: [] });
    expect(rec.tests['skipped']?.cb).toBeDefined();
    expect(rec.tests['later~0']).toMatchObject({ skipped: true, fns: [] });
  });

  it('records an it.fails test, one window for every attempt of a retried test, and marks a timeout', async () => {
    const r = await run({
      'lib.ts': LIB,
      'a.spec.ts': [
        "import { it } from 'vitest';",
        "import { used, other, each } from './lib';",
        "it.fails('fails', () => { used(); throw new Error('no'); });",
        'let attempt = 0;',
        "it('retried', { retry: 2 }, () => { attempt++; if (attempt === 1) { other(); throw new Error('first'); } each(); });",
        "it('slow', async () => { await new Promise((ok) => setTimeout(ok, 300)); }, 30);",
        "it.fails('slow and fails', async () => { await new Promise((ok) => setTimeout(ok, 300)); }, 30);",
        '',
      ].join('\n'),
    });
    expect(states(r.result)).toEqual({
      fails: 'passed',
      retried: 'passed',
      slow: 'failed',
      'slow and fails': 'passed',
    });
    const rec = one(r);
    expect(fns(rec, 'fails')).toEqual(['fn:lib.ts#used']);
    expect(fns(rec, 'retried').sort()).toEqual([
      'fn:lib.ts#each',
      'fn:lib.ts#other',
    ]);
    expect(r.arrivals[0]!.windows.size).toBe(4);
    expect(rec.tests['slow']?.timedOut).toBe(true);
    expect(rec.tests['slow and fails']?.timedOut).toBe(true);
    expect(rec.tests['fails']?.timedOut).toBe(false);
    expect(rec.tests['retried']?.timedOut).toBe(false);
  });

  it('notes concurrent tests that overlap and the sets the runner runs together', async () => {
    const wait = 'await new Promise((ok) => setTimeout(ok, 20));';
    const r = await run({
      'a.spec.ts': [
        "import { it, describe } from 'vitest';",
        `it.concurrent('c1', async () => { ${wait} });`,
        `it.concurrent('c2', async () => { ${wait} });`,
        "it('s1', () => {});",
        `it.concurrent('c3', async () => { ${wait} });`,
        `describe.concurrent('D', () => { it('d1', async () => { ${wait} }); });`,
        `describe.concurrent('E', () => { it('e1', async () => { ${wait} }); });`,
        "describe('F', () => { it('f1', () => {}); });",
        '',
      ].join('\n'),
    });
    const rec = one(r);
    expect(rec.batches).toEqual([
      ['c1', 'c2'],
      ['c3', 'D > d1', 'E > e1'],
    ]);
    for (const id of ['c1', 'c2', 'c3', 'D > d1', 'E > e1', 's1', 'F > f1'])
      expect(rec.tests[id]?.cb, id).toBeDefined();
    expect(rec.loose).toBe(false);
    expect(rec.notes).toEqual([]);
    const seen = rec.overlaps.flat();
    expect(rec.overlaps).toContainEqual(['c1', 'c2']);
    expect(seen).toContain('D > d1');
    expect(seen).toContain('E > e1');
    expect(seen).not.toContain('s1');
    expect(seen).not.toContain('F > f1');
    expect(rec.batches.flat()).not.toContain('s1');
  });

  it('puts an import() call in the test and what the loaded module runs at load in the file', async () => {
    const r = await run({
      'lib.ts': LIB,
      'late.ts':
        "import { atLoad } from './lib';\natLoad();\nexport const v = 1;\n",
      'a.spec.ts': [
        "import { it } from 'vitest';",
        "import { used } from './lib';",
        "it('imports', async () => { used(); const m = await import('./late'); if (m.v !== 1) throw new Error('v'); });",
        "it('after', () => {});",
        '',
      ].join('\n'),
    });
    expect(states(r.result)).toEqual({ imports: 'passed', after: 'passed' });
    const a = r.arrivals[0]!;
    const text = r.files['a.spec.ts']!;
    const key = `a.spec.ts:${text.indexOf("import('./late')")}`;
    const win = [...a.windows.values()][0]!;
    expect(win.dyn).toEqual([`${key}\n./late`]);
    expect(win.unnamed).toBe(0);
    const rec = one(r);
    expect(fns(rec, 'imports')).toEqual(['fn:lib.ts#used']);
    expect(rec.fns).toContain('fn:lib.ts#atLoad');
    expect(rec.unplaced).toEqual([]);
    expect(rec.tests['imports']).toMatchObject({
      expands: ['late.ts'],
      unnamed: false,
    });
    expect(rec.dynRoots).toEqual(['late.ts']);
  });

  it('shows exposed and wrote on the right tests for a watched binding', async () => {
    const r = await run({
      'state.ts': [
        'export let state = 0;',
        'export function set(v: number) { state = v; }',
        'export function get() { return state; }',
        '',
      ].join('\n'),
      'a.spec.ts': [
        "import { it, beforeAll } from 'vitest';",
        "import { set, get } from './state';",
        'beforeAll(() => { get(); });',
        "it('writes', () => { set(1); });",
        "it('reads', () => { get(); });",
        '',
      ].join('\n'),
    });
    const rec = one(r);
    const key = 'decl:state.ts#state';
    expect(rec.tests['writes']?.access).toEqual({
      [key]: { exposed: false, wrote: true },
    });
    expect(rec.tests['reads']?.access).toEqual({
      [key]: { exposed: true, wrote: false },
    });
    expect(rec.hooks['@before']).toEqual({
      [key]: { exposed: true, wrote: false },
    });
    expect(rec.fns).toContain('fn:state.ts#get');
    expect(rec.stray).toBe(false);
  });

  it('shows no exposed test for a let in a describe that a beforeEach assigns', async () => {
    const r = await run({
      'a.spec.ts': [
        "import { it, describe, beforeEach } from 'vitest';",
        "describe('s', () => {",
        '  let fixture: number[] = [];',
        '  beforeEach(() => { fixture = [1]; });',
        "  it('one', () => { fixture.push(2); });",
        "  it('two', () => { if (fixture.length !== 1) throw new Error('shared'); });",
        '});',
        '',
      ].join('\n'),
    });
    expect(states(r.result)).toEqual({
      's > one': 'passed',
      's > two': 'passed',
    });
    const rec = one(r);
    const local = Object.keys(rec.tests['s > one']?.access ?? {});
    expect(local).toHaveLength(1);
    expect(local[0]).toMatch(/^suite:a\.spec\.ts#.*#fixture$/);
    for (const id of ['s > one', 's > two'])
      expect(Object.values(rec.tests[id]?.access ?? {})).toEqual([
        { exposed: false, wrote: true },
      ]);
  });

  it('refuses a project that already sets a runner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'alibi-plugin-'));
    project(dir, {
      'r.ts':
        "import { TestRunner } from 'vitest';\nexport default class R extends TestRunner {}\n",
      'a.spec.ts': "import { it } from 'vitest';\nit('t', () => {});\n",
    });
    const runner = join(dir, 'r.ts');
    await expect(vitest(dir, { runner }, [alibi()])).rejects.toThrow(
      refusal('', runner),
    );
  });

  it('changes the transform cache key when its version string does', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'alibi-plugin-'));
    project(dir, {
      'lib.ts': LIB,
      'a.spec.ts':
        "import { it } from 'vitest';\nimport { used } from './lib';\nit('t', () => { used(); });\n",
    });
    const cache = {
      fsModuleCache: true,
      fsModuleCachePath: join(dir, '.fs-cache'),
    };
    const pass = async (version: string) => {
      let transformed = 0;
      const count: Plugin = {
        name: 'count',
        enforce: 'pre',
        transform(_code, id) {
          if (id.endsWith('/lib.ts')) transformed++;
        },
      };
      const plugin = alibi({}, version);
      forget(dir);
      await vitest(dir, cache, [count, plugin]);
      const w = [...(plugin.arrivals[0]?.windows.values() ?? [])][0];
      return { transformed, fns: w?.fns.filter((k) => k.startsWith('lib.ts')) };
    };
    const first = await pass('1.0.0');
    expect(first.transformed).toBe(1);
    expect(await pass('1.0.0')).toEqual({ transformed: 0, fns: first.fns });
    expect(await pass('1.0.1')).toEqual({ transformed: 1, fns: first.fns });
  });

  it('gives one two-file project the same recording under isolate false and in each of the four pools', async () => {
    const files: Files = {
      'lib.ts': LIB,
      'boot.ts':
        "import { atLoad } from './lib';\natLoad();\nexport const ready = true;\n",
      'a.spec.ts': [
        "import { it, beforeEach } from 'vitest';",
        "import { used, each } from './lib';",
        "import { ready } from './boot';",
        'beforeEach(() => { each(); });',
        "it('a1', () => { if (ready) used(); });",
        "it.concurrent('a2', async () => {});",
        "it.concurrent('a3', async () => {});",
        '',
      ].join('\n'),
      'b.spec.ts': [
        "import { it } from 'vitest';",
        "import { other } from './lib';",
        "import { ready } from './boot';",
        "it('b1', () => { if (ready) other(); });",
        "it.skip('b2', () => {});",
        '',
      ].join('\n'),
    };
    const dir = mkdtempSync(join(tmpdir(), 'alibi-plugin-'));
    project(dir, files);
    const pass = async (test: InlineConfig) => {
      const plugin = alibi({ internalRecordOnly: true });
      forget(dir);
      await vitest(dir, test, [plugin]);
      const t = plugin.tree()!;
      return new Map(
        plugin.arrivals.map((a) => [
          a.key,
          {
            rec: recording(t, a.key, a.recording!, a.windows, a.text),
            before: a.recording!.modulesBefore,
          },
        ]),
      );
    };
    const base = await pass({ pool: 'forks' });
    expect([...base.values()].map((x) => x.before)).toEqual([0, 0]);
    expect(base.get('a.spec.ts')?.rec.fns).toContain('fn:lib.ts#atLoad');
    const comparable = (r: Recording) => ({
      ...r,
      tests: Object.fromEntries(
        Object.entries(r.tests).map(([k, v]) => [k, { ...v, task: '' }]),
      ),
    });
    for (const pool of ['threads', 'vmThreads', 'vmForks'] as const) {
      const other = await pass({ pool });
      for (const spec of ['a.spec.ts', 'b.spec.ts'])
        expect(comparable(other.get(spec)!.rec), `${pool} ${spec}`).toEqual(
          comparable(base.get(spec)!.rec),
        );
    }
    const shared = await pass({ pool: 'forks', isolate: false });
    const [first, second] = [...shared.entries()].sort(
      (x, y) => x[1].before - y[1].before,
    );
    expect([first![1].before, second![1].before]).toEqual([0, 1]);
    expect(comparable(first![1].rec)).toEqual(
      comparable(base.get(first![0])!.rec),
    );
    const later = comparable(second![1].rec);
    const want = comparable(base.get(second![0])!.rec);
    expect(later.fns).not.toContain('fn:lib.ts#atLoad');
    expect({ ...later, fns: [], shared: false }).toEqual({
      ...want,
      fns: [],
      shared: false,
    });
    expect(later.shared).toBe(true);
  });

  it('delivers the file record when more than the update interval passed since the last update', async () => {
    const r = await run({
      'a.spec.ts': [
        "import { it, beforeAll } from 'vitest';",
        'beforeAll(() => async () => { await new Promise((ok) => setTimeout(ok, 250)); });',
        "it('quick', () => {});",
        '',
      ].join('\n'),
    });
    expect(states(r.result)).toEqual({ quick: 'passed' });
    expect(r.arrivals.map((a) => a.recording?.collected.length)).toEqual([1]);
  });

  it('brackets each suite hook phase under its own suite, nested suites included', async () => {
    const r = await run({
      'state.ts': [
        'export let state = 0;',
        'export function set(v: number) { state = v; }',
        'export function get() { return state; }',
        '',
      ].join('\n'),
      'a.spec.ts': [
        "import { it, describe, beforeAll, afterAll } from 'vitest';",
        "import { set, get } from './state';",
        "describe('outer', () => {",
        '  beforeAll(() => { get(); });',
        "  describe('inner', () => {",
        '    afterAll(() => { set(2); });',
        "    it('t', () => {});",
        '  });',
        "  it('u', () => {});",
        '});',
        "describe.skip('off', () => { beforeAll(() => { set(3); }); it('v', () => {}); });",
        '',
      ].join('\n'),
    });
    const rec = one(r);
    const key = 'decl:state.ts#state';
    expect(rec.hooks).toEqual({
      '@before': {},
      'outer@before': { [key]: { exposed: true, wrote: false } },
      'outer > inner@before': {},
      'outer > inner@after': { [key]: { exposed: false, wrote: true } },
      'outer@after': {},
      '@after': {},
    });
    expect(rec.stray).toBe(false);
  });

  it('watches a binding another file writes a property through, and keys it by its home declaration', async () => {
    const r = await run({
      'store.ts':
        'export const cache: Record<string, number> = {};\nexport const quiet = { n: 0 };\n',
      'a.spec.ts': [
        "import { it } from 'vitest';",
        "import { cache, quiet } from './store';",
        "it('writes', () => { cache.x = 1; });",
        "it('reads', () => { if (cache.x === undefined && quiet.n) throw new Error('no'); });",
        '',
      ].join('\n'),
    });
    const t = r.plugin.tree()!;
    expect(t.watchedKey('a.spec.ts', 'cache')).toBe('decl:store.ts#cache');
    expect(t.watchedKey('store.ts', 'cache')).toBe('decl:store.ts#cache');
    expect(t.watchedKey('a.spec.ts', 'quiet')).toBeUndefined();
    const rec = one(r);
    const key = 'decl:store.ts#cache';
    expect(rec.tests['writes']?.access).toEqual({
      [key]: { exposed: true, wrote: true },
    });
    expect(rec.tests['reads']?.access).toEqual({
      [key]: { exposed: true, wrote: false },
    });
    expect(rec.dropped).toEqual([]);
  });

  it('keys a file in the transform cache by what other files write of its imports', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'alibi-plugin-'));
    const spec =
      "import { it } from 'vitest';\nimport { n, peek } from './lib';\nit('t', () => { peek(n); });\n";
    project(dir, {
      'lib.ts':
        'export let n = 0;\nexport function peek(v: number) { return v; }\n',
      'a.spec.ts': spec,
    });
    const cache = {
      fsModuleCache: true,
      fsModuleCachePath: join(dir, '.fs-cache'),
    };
    const pass = async () => {
      let transformed = 0;
      const count: Plugin = {
        name: 'count',
        enforce: 'pre',
        transform(_code, id) {
          if (id.endsWith('/a.spec.ts')) transformed++;
        },
      };
      const plugin = alibi();
      forget(dir);
      await vitest(dir, cache, [count, plugin]);
      const w = [...(plugin.arrivals[0]?.windows.values() ?? [])][0];
      return { transformed, access: w?.access };
    };
    expect(await pass()).toEqual({ transformed: 1, access: [] });
    expect(await pass()).toEqual({ transformed: 0, access: [] });
    writeFileSync(
      join(dir, 'lib.ts'),
      'export let n = 0;\nexport function peek(v: number) { return v; }\nexport const later = () => { n = 2; };\n',
    );
    expect(await pass()).toEqual({
      transformed: 1,
      access: [['decl:lib.ts#n', 1, 0]],
    });
  });

  it('keys a file in the transform cache by what other files write of a namespace member it reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'alibi-plugin-'));
    project(dir, {
      'lib.ts':
        'export let x = 0;\nexport function peek(v: number) { return v; }\n',
      'a.spec.ts':
        "import { it } from 'vitest';\nimport * as ns from './lib';\nit('t', () => { ns.peek(ns.x); });\n",
    });
    const cache = {
      fsModuleCache: true,
      fsModuleCachePath: join(dir, '.fs-cache'),
    };
    const pass = async () => {
      let transformed = 0;
      const count: Plugin = {
        name: 'count',
        enforce: 'pre',
        transform(_code, id) {
          if (id.endsWith('/a.spec.ts')) transformed++;
        },
      };
      const plugin = alibi();
      forget(dir);
      await vitest(dir, cache, [count, plugin]);
      const w = [...(plugin.arrivals[0]?.windows.values() ?? [])][0];
      return { transformed, access: w?.access };
    };
    expect(await pass()).toEqual({ transformed: 1, access: [] });
    expect(await pass()).toEqual({ transformed: 0, access: [] });
    writeFileSync(
      join(dir, 'lib.ts'),
      'export let x = 0;\nexport function peek(v: number) { return v; }\nexport const later = () => { x = 2; };\n',
    );
    expect(await pass()).toEqual({
      transformed: 1,
      access: [['decl:lib.ts#x', 1, 0]],
    });
  });

  it('says the file has a suite it cannot place', async () => {
    const placed = await run({
      'a.spec.ts':
        "import { it, describe } from 'vitest';\ndescribe('s', () => { it('t', () => {}); });\n",
    });
    expect(one(placed).opaque).toBe(false);
    const computed = await run({
      'a.spec.ts':
        "import { it, describe } from 'vitest';\nconst name = ['s'].join('');\ndescribe(name, () => { it('t', () => {}); });\n",
    });
    expect(one(computed).opaque).toBe(true);
    const twins = await run({
      'a.spec.ts':
        "import { it, describe } from 'vitest';\ndescribe('s', () => { it('t', () => {}); });\ndescribe('s', () => { it('u', () => {}); });\n",
    });
    expect(twins.arrivals[0]?.recording?.opaque).toBe(1);
    expect(one(twins).opaque).toBe(true);
  });

  it('marks a window whose dynamic import has a computed specifier', async () => {
    const r = await run({
      'late.ts': 'export const v = 1;\n',
      'a.spec.ts': [
        "import { it } from 'vitest';",
        "it('named', async () => { await import('./late'); });",
        "it('computed', async () => { const at = ['.', 'late'].join('/'); await import(/* @vite-ignore */ at); });",
        '',
      ].join('\n'),
    });
    expect(states(r.result)).toEqual({ named: 'passed', computed: 'passed' });
    const rec = one(r);
    expect(rec.tests['named']).toMatchObject({
      unnamed: false,
      expands: ['late.ts'],
    });
    expect(rec.tests['computed']).toMatchObject({ unnamed: true, expands: [] });
  });

  it('notes hook phases of sibling concurrent suites that are open at once', async () => {
    const wait = 'await new Promise((ok) => setTimeout(ok, 30));';
    const r = await run({
      'state.ts':
        'export let state = 0;\nexport function set(v: number) { state = v; }\n',
      'a.spec.ts': [
        "import { it, describe, beforeAll } from 'vitest';",
        "import { set } from './state';",
        `describe.concurrent('A', () => { beforeAll(async () => { ${wait} set(1); }); it('a', async () => {}); });`,
        `describe.concurrent('B', () => { beforeAll(async () => { ${wait} }); it('b', async () => {}); });`,
        '',
      ].join('\n'),
    });
    expect(states(r.result)).toEqual({ 'A > a': 'passed', 'B > b': 'passed' });
    const rec = one(r);
    expect(rec.hooksOverlap).toBe(true);
    expect(rec.hooks).toEqual({
      '@before': {},
      'A@before': {},
      'B@before': { 'decl:state.ts#state': { exposed: false, wrote: true } },
      'B@after': {},
      '@after': {},
    });
  });

  it('resolves every specifier the summary lists, also those a text scan would miss, and the tree asks for no other', async () => {
    const offered: string[] = [];
    const r = await run(
      {
        'lib.ts': 'export function used() { return 1; }\nexport const n = 2;\n',
        'ns.ts': 'export const inner = 3;\n',
        'mocked.ts': 'export const real = true;\n',
        're.ts': "export * as ns from /* the namespace */ './ns';\n",
        'a.spec.ts': [
          "import { it, vi } from 'vitest';",
          'import {',
          '  used,',
          '  n,',
          '} from',
          "  './lib';",
          "import { ns } from './re';",
          "import { real } from './mocked';",
          'vi.mock(`./mocked`, () => ({ real: false }));',
          "it('t', async () => { const late = await import(/* @vite-ignore */ './lib'); if (used() + n + ns.inner + late.n !== 8 || real) throw new Error('no'); });",
          '',
        ].join('\n'),
      },
      {},
      {
        resolve: (from, specifier, root) => {
          offered.push(`${from}\n${specifier}`);
          return relativeOnly(from, specifier, root);
        },
      },
    );
    expect(states(r.result)).toEqual({ t: 'passed' });
    const p = r.plugin.tree()!.p;
    const target = (from: string, spec: string) =>
      p.resolve.get(`${from}\n${spec}`);
    expect(target('a.spec.ts', './lib')).toEqual({ k: 'file', path: 'lib.ts' });
    expect(target('re.ts', './ns')).toEqual({ k: 'file', path: 'ns.ts' });
    expect(target('a.spec.ts', './mocked')).toEqual({
      k: 'file',
      path: 'mocked.ts',
    });
    expect(offered.sort()).toEqual([...p.resolve.keys()].sort());
    expect(askedNotOffered(p)).toEqual([]);
    expect(fns(one(r), 't')).toContain('fn:lib.ts#used');
  });

  it('passes a file the summary takes coarsely through untouched, and loses nothing', async () => {
    const deep = `export const a = ${'['.repeat(1000)}${']'.repeat(1000)};\nexport function f() { return 7; }\n`;
    const r = await run({
      'deep.ts': deep,
      'a.spec.ts':
        "import { it } from 'vitest';\nimport { f } from './deep';\nit('t', () => { if (f() !== 7) throw new Error('no'); });\n",
    });
    const s = r.plugin.tree()!.p.files.get('deep.ts');
    expect(s !== 'does not parse' && s?.coarse).toBe('depth');
    expect(
      r.result.testModules.flatMap((m) => m.errors().map((e) => e.message)),
    ).toEqual([]);
    expect(states(r.result)).toEqual({ t: 'passed' });
    const rec = one(r);
    expect(rec.lost).toEqual([]);
    expect(rec.tests['t']?.fns.some((u) => u.includes('deep.ts'))).toBe(false);
    expect(rec.tests['t']?.window).toBe(true);
  });
});

describe('the tool’s own modules', { timeout: 60_000 }, () => {
  it('leaves a module of its own folder that the worker loads as it is, whatever its name', async () => {
    const mod = join(import.meta.dirname, 'normal.ts');
    const r = await run({
      'a.spec.ts': [
        "import { expect, it } from 'vitest';",
        `import { leftOut } from ${JSON.stringify(mod)};`,
        "import { used } from './lib';",
        "it('own', () => { expect(String(leftOut)).not.toContain('__alibi'); });",
        "it('user', () => { expect(String(used)).toContain('__alibi'); });",
        '',
      ].join('\n'),
      'lib.ts': LIB,
    });
    expect(states(r.result)).toEqual({ own: 'passed', user: 'passed' });
  });
});

describe('the folders vite may serve', () => {
  const own = import.meta.dirname;
  const added = (user: object) => {
    const hook = alibi().config as (u: object) => object;
    return mergeConfig(user, hook(user)) as {
      server?: { fs?: { allow?: string[] } };
    };
  };

  it('adds the tool’s own folder to the workspace root vite allows when the user names no folder', () => {
    const root = mkdtempSync(join(tmpdir(), 'alibi-allow-'));
    expect(added({ root }).server?.fs?.allow).toEqual([
      searchForWorkspaceRoot(root),
      own,
    ]);
  });

  it('keeps the folders the user names and adds its own after them', () => {
    expect(
      added({ server: { fs: { allow: ['/a', '/b'] } } }).server?.fs?.allow,
    ).toEqual(['/a', '/b', own]);
  });
});
