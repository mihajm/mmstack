import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { storeDir } from '@mmstack/alibi/addon';
import { keptOf } from './bundled';
import { entryClosure, noteEntry } from './placed';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../../..');
const SOURCE = process.env['ALIBI_T_SRC'] ?? HERE;
const CORE = resolve(HERE, '../../../alibi/src/lib');
const PACKAGE = resolve(HERE, '../..');
const STEP = './alibi-angular:unit-test';
const ENTRY = "'@mmstack/alibi/addon'";
const CACHES = new Set(['.vite', '.vite-temp', '.vitest-cache', '.cache']);
const COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

type Files = Record<string, string>;

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

function write(dir: string, files: Files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

const under = (prefix: string, files: Files): Files =>
  Object.fromEntries(Object.entries(files).map(([k, v]) => [prefix + k, v]));

const CONFIG = `import { appendFileSync } from 'node:fs';
import { alibi } from './alibi/plugin';
import { angular } from './alibi-angular/angular';
const g = globalThis as { __load?: number; __envs?: Map<object, number> };
const load = (g.__load = (g.__load ?? 0) + 1);
const envs = (g.__envs ??= new Map());
const a = alibi({ addons: [angular()] });
const count = process.env['ALIBI_T_COUNT'];
const transform = a.transform as (this: { environment?: object }, code: string, id: string) => unknown;
if (count !== undefined)
  a.transform = function (code: string, id: string) {
    const out = transform.call(this, code, id);
    const env = this.environment ?? {};
    if (!envs.has(env)) envs.set(env, envs.size);
    if (out) appendFileSync(count, load + ' ' + String(envs.get(env)) + ' ' + id + '\\n');
    return out;
  } as never;
export default { plugins: [a] };
`;

type Shape = {
  /** Changes the text of an alibi source as it is copied in: a stand-in for what no real build makes. */
  patch?: (name: string, text: string) => string;
  /** The project's targets in its `package.json`, as nx reads them there, and no `project.json`. */
  inPackageJson?: boolean;
  /** The runner config the builder is run with. */
  config?: string;
};

/**
 * A workspace with one builder project `p` and a workspace package `@w/lib` it bundles through tsconfig paths:
 * `test` is the step, `plain` the Angular builder's own.
 */
function workspace(
  files: Files,
  lib: Files = {},
  pkg: object = { name: '@w/p', sideEffects: false },
  shape: Shape = {},
): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-builder-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(join(ROOT, 'node_modules')))
    if (CACHES.has(name)) mkdirSync(join(dir, 'node_modules', name));
    else
      symlinkSync(
        join(ROOT, 'node_modules', name),
        join(dir, 'node_modules', name),
      );
  for (const [from, to] of [
    [CORE, 'alibi'],
    [SOURCE, 'alibi-angular'],
  ] as const) {
    mkdirSync(join(dir, to));
    for (const name of readdirSync(from))
      if (name.endsWith('.ts') && !/\.(spec|support)\.ts$/.test(name)) {
        const text = readFileSync(join(from, name), 'utf8');
        const entry = text.replaceAll(ENTRY, "'../alibi/addon'");
        const patched = shape.patch?.(name, entry) ?? entry;
        if (patched === text)
          copyFileSync(join(from, name), join(dir, to, name));
        else writeFileSync(join(dir, to, name), patched);
      }
  }
  const project = {
    name: 'p',
    sourceRoot: 'packages/p/src',
    projectType: 'library',
    targets: {
      build: {
        executor: '@nx/angular:package',
        options: {
          project: 'packages/p/ng-package.json',
          tsConfig: 'packages/p/tsconfig.lib.json',
        },
        configurations: { development: {} },
      },
      test: { executor: STEP },
      plain: { executor: '@nx/angular:unit-test' },
    },
  };
  const own = JSON.parse(
    readFileSync(join(PACKAGE, 'executors.json'), 'utf8'),
  ) as { executors: Record<string, { implementation: string }> };
  own.executors['unit-test']!.implementation = './executor.ts';
  const base = {
    isolatedModules: true,
    verbatimModuleSyntax: true,
    experimentalDecorators: true,
    sourceMap: true,
    target: 'es2025',
    moduleResolution: 'bundler',
    module: 'preserve',
    lib: ['esnext', 'dom'],
    skipLibCheck: true,
    paths: { '@w/lib': ['./packages/lib/src/index.ts'] },
  };
  write(dir, {
    'package.json': json({ name: 'w', private: true }),
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'nx.json': json({
      targetDefaults: {
        '@nx/angular:unit-test': { options: { watch: false } },
        [STEP]: { options: { watch: false } },
      },
    }),
    'alibi/package.json': json({ name: '@mmstack/alibi', type: 'module' }),
    'alibi-angular/package.json': json({
      name: '@mmstack/alibi-angular',
      type: 'module',
      executors: './executors.json',
    }),
    'alibi-angular/executors.json': json(own),
    'alibi-angular/executor.schema.json': readFileSync(
      join(PACKAGE, 'executor.schema.json'),
      'utf8',
    ),
    'tsconfig.base.json': json({ compilerOptions: base }),
    'tsconfig.spec.json': json({
      compilerOptions: { types: ['vitest/globals'] },
    }),
    'tsconfig.lib.json': json({ compilerOptions: {} }),
    'runner.config.mts': shape.config ?? CONFIG,
    ...(shape.inPackageJson
      ? { 'packages/p/package.json': json({ ...pkg, nx: project }) }
      : {
          'packages/p/package.json': json(pkg),
          'packages/p/project.json': json(project),
        }),
    'packages/p/ng-package.json': json({
      dest: '../../dist/packages/p',
      lib: { entryFile: 'src/index.ts' },
    }),
    'packages/p/tsconfig.json': json({
      extends: '../../tsconfig.base.json',
      files: [],
      include: [],
    }),
    'packages/p/tsconfig.lib.json': json({
      extends: ['./tsconfig.json', '../../tsconfig.lib.json'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.spec.ts'],
    }),
    'packages/p/tsconfig.spec.json': json({
      extends: ['./tsconfig.json', '../../tsconfig.spec.json'],
      include: ['src/**/*.spec.ts'],
    }),
    'packages/p/src/index.ts': 'export {};\n',
    'packages/lib/package.json': json({ name: '@w/lib', sideEffects: false }),
    ...under('packages/p/src/', files),
    ...under('packages/lib/src/', lib),
  });
  return dir;
}

type Ran = {
  code: number | null;
  text: string;
  tests: Map<string, { state: string; cached: boolean }>;
  ran: string[];
};

let reports = 0;

/** One run of the step through nx's own binary, under a time limit; `tool` false: a full run of the Angular builder without alibi. */
function run(
  dir: string,
  env: Record<string, string> = {},
  isolate = true,
  tool = true,
): Ran {
  const out = join(dir, `report-${++reports}.json`);
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) =>
        !k.startsWith('VITEST') && !k.startsWith('NX_') && k !== 'NODE_OPTIONS',
    ),
  );
  const got = spawnSync(
    '/usr/bin/perl',
    [
      '-e',
      'alarm shift; exec @ARGV',
      '240',
      join(dir, 'node_modules/.bin/nx'),
      'run',
      tool ? 'p:test' : 'p:plain',
      ...(tool ? ['--runnerConfig=runner.config.mts'] : []),
      `--isolate=${isolate}`,
      '--outputStyle=stream',
      '--reporters=default',
      '--reporters=json',
      `--outputFile=${out}`,
    ],
    {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...inherited,
        NX_DAEMON: 'false',
        NX_NO_CLOUD: 'true',
        NX_SKIP_NX_CACHE: 'true',
        NX_TUI: 'false',
        CI: 'true',
        NX_CACHE_DIRECTORY: join(dir, '.nx-cache'),
        NX_WORKSPACE_DATA_DIRECTORY: join(dir, '.nx-data'),
        ...env,
      },
    },
  );
  const text = `${got.stdout}${got.stderr}`.replace(COLOR, '');
  const tests: Ran['tests'] = new Map();
  try {
    const report = JSON.parse(readFileSync(out, 'utf8')) as {
      testResults: {
        assertionResults: {
          fullName: string;
          status: string;
          meta?: { alibi?: { cached?: boolean } };
        }[];
      }[];
    };
    for (const f of report.testResults)
      for (const a of f.assertionResults)
        tests.set(a.fullName, {
          state: a.status,
          cached: a.meta?.alibi?.cached === true,
        });
  } catch {}
  const ran = [...tests].filter(([, t]) => !t.cached).map(([n]) => n);
  return { code: got.status, text, tests, ran: ran.sort() };
}

function edit(dir: string, path: string, from: string, to: string) {
  const file = join(dir, path);
  const text = readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`${from} is not in ${path}`);
  writeFileSync(file, text.replace(from, to));
}

const passed = (r: Ran) =>
  [...r.tests.values()].every((t) => t.state === 'passed');

const MATH =
  'export function add(a: number, b: number) {\n  return a + b;\n}\nexport function mul(a: number, b: number) {\n  return a * b;\n}\n';

describe('under the Angular builder', { timeout: 600_000 }, () => {
  describe('a project with a workspace package', () => {
    const dir = workspace(
      {
        'math.ts': MATH,
        'shared.ts':
          "import { add } from './math';\nexport function twice(n: number) {\n  return add(n, n);\n}\n",
        'extra.ts': 'export const extra = 1;\n',
        'add.spec.ts':
          "import { add } from './math';\nit('adds', () => {\n  expect(add(1, 2)).toBe(3);\n});\n",
        'mul.spec.ts':
          "import { mul } from './math';\nit('multiplies', () => {\n  expect(mul(2, 3)).toBe(6);\n});\n",
        'twice.spec.ts':
          "import { label } from '@w/lib';\nimport { twice } from './shared';\nit('twice', () => {\n  expect(twice(2)).toBe(4);\n});\nit('labels', () => {\n  expect(label()).toBe('w');\n});\n",
      },
      { 'index.ts': "export function label() {\n  return 'w';\n}\n" },
    );
    const ALL = ['adds', 'labels', 'multiplies', 'twice'];

    it('records every spec file, then runs nothing and reports every test from the store', () => {
      const first = run(dir);
      expect([first.code, first.ran, passed(first)]).toEqual([0, ALL, true]);
      expect(first.text).not.toContain('nothing is kept');
      const second = run(dir);
      expect([second.code, second.ran, passed(second)]).toEqual([0, [], true]);
      expect(second.text).toContain('0 ran, 4 cached');
    });

    it('a body edit runs the tests whose records hold the function', () => {
      edit(dir, 'packages/p/src/math.ts', 'return a * b;', 'return b * a;');
      const r = run(dir);
      expect([r.code, r.ran, passed(r)]).toEqual([0, ['multiplies'], true]);
    });

    it('an edit of the workspace package the bundler takes through paths runs the tests that call it', () => {
      edit(dir, 'packages/lib/src/index.ts', "return 'w';", "return 'w' + '';");
      const r = run(dir);
      expect([r.code, r.ran]).toEqual([0, ['labels']]);
    });

    it('an import added to a shared file of a trusted project runs what the tree says: here nothing, the module it loads has no effect', () => {
      edit(
        dir,
        'packages/p/src/shared.ts',
        "import { add } from './math';",
        "import { add } from './math';\nimport './extra';",
      );
      const r = run(dir);
      expect([r.code, r.ran, passed(r)]).toEqual([0, [], true]);
    });
  });

  describe.each([
    [
      'declares no side effects and has one: the declaration is trusted, and the result the build dropped is reported from the store',
      { name: '@w/p', sideEffects: false },
      ['three'],
      'passed',
    ],
    ['says nothing of side effects', { name: '@w/p' }, ['three'], 'passed'],
  ])('a package that %s', (_, pkg, after, two) => {
    const dir = workspace(
      {
        'u.ts':
          '(globalThis as { u?: number }).u = 1;\nexport function u() {\n  return 1;\n}\n',
        'c2.ts':
          "import { u } from './u';\nexport function c2() {\n  return 2;\n}\n",
        'd.ts':
          "import { u } from './u';\nexport function d() {\n  return u();\n}\n",
        'two.spec.ts':
          "import { c2 } from './c2';\nit('two', () => {\n  expect([c2(), (globalThis as { u?: number }).u]).toEqual([2, 1]);\n});\n",
        'three.spec.ts':
          "import { d } from './d';\nit('three', () => {\n  expect(d()).toBeTruthy();\n});\n",
      },
      {},
      pkg,
    );

    it('a body edit that stops using a name runs what the bundler may have moved, and no more', () => {
      expect(run(dir).ran).toEqual(['three', 'two']);
      edit(dir, 'packages/p/src/d.ts', 'return u();', 'return 4;');
      const r = run(dir);
      expect(r.ran).toEqual(after);
      expect(r.tests.get('two')?.state).toBe(two);
    });
  });

  describe('a bundle that holds a file the tree does not reach', () => {
    const dir = workspace({
      'side.ts': 'export const v = 1;\n',
      'guarded.spec.ts':
        "declare const require: (path: string) => { v: number };\nconst m = require('./side');\nit('reads side', () => {\n  expect(m.v).toBe(1);\n});\n",
      'plain.spec.ts': "it('plain', () => {\n  expect(1).toBe(1);\n});\n",
    });

    it('keeps no record of the spec file and names the file in one line', () => {
      const first = run(dir);
      expect(first.code).toBe(0);
      expect(first.text).toContain(
        'alibi: nothing is kept for src/guarded.spec.ts: its bundle holds src/side.ts, which alibi did not find it importing',
      );
      expect(run(dir).ran).toEqual(['reads side']);
    });

    it('with isolate off says the line it says under plain vitest and reuses nothing', () => {
      const off = run(dir, {}, false);
      expect(off.text).toContain('module state is shared between spec files');
      expect(off.ran).toEqual(['plain', 'reads side']);
    });
  });

  describe('a shared chunk that holds a file the tree does not reach', () => {
    const REQ =
      "export {};\ndeclare const require: (path: string) => { v: number };\nconst m = require('./side');\n";
    const dir = workspace({
      'side.ts': 'export const v = 1;\n',
      'one.spec.ts': `${REQ}it('one reads side', () => {\n  expect(m.v).toBe(1);\n});\n`,
      'two.spec.ts': `${REQ}it('two reads side', () => {\n  expect(m.v).toBe(1);\n});\n`,
      'plain.spec.ts': "it('plain', () => {\n  expect(1).toBe(1);\n});\n",
    });

    it('trips the guard for every spec file whose bundle imports the chunk', () => {
      const first = run(dir);
      expect(first.code, first.text.slice(-3000)).toBe(0);
      for (const spec of ['one', 'two'])
        expect(first.text).toContain(
          `alibi: nothing is kept for src/${spec}.spec.ts: its bundle holds src/side.ts, which alibi did not find it importing`,
        );
      expect(run(dir).ran).toEqual(['one reads side', 'two reads side']);
    });
  });

  it('the outputs a spec bundle imports are found where the build serves them, through their own imports', () => {
    const map = (sources: string[]) => ({
      version: 3,
      sources,
      names: [],
      mappings: '',
    });
    noteEntry(
      '/w/packages/p/src/a.spec.ts',
      'import { x } from "./chunk-A.js";\n',
      map(['a.spec.ts']) as never,
    );
    noteEntry(
      '/w/chunk-A.js',
      'import "./chunk-B.js";\n',
      map(['packages/p/src/x.ts']) as never,
    );
    noteEntry('/w/chunk-B.js', '', map(['packages/p/src/y.ts']) as never);
    expect(entryClosure('/w/packages/p/src/a.spec.ts', '/w')).toEqual([
      '/w/chunk-A.js',
      '/w/chunk-B.js',
      '/w/packages/p/src/a.spec.ts',
    ]);
  });

  describe('a guard that trips in a run in part', () => {
    const dir = workspace({
      'one.ts': 'export function one() {\n  return 1;\n}\n',
      'maybe.spec.ts':
        "import { one } from './one';\nit('g one', () => {\n  expect(one()).toBe(1);\n});\nif (!(globalThis as { process?: { env: Record<string, string> } }).process?.env['ALIBI_T_LOST'])\n  it('g maybe', () => {\n    expect(2).toBe(2);\n  });\n",
    });

    it('a full run in the second instance replaces it in the one report, each entry transformed by one alibi', () => {
      expect(run(dir).ran).toEqual(['g maybe', 'g one']);
      edit(dir, 'packages/p/src/one.ts', 'return 1;', 'return 1 + 0;');
      const count = join(dir, 'transforms.txt');
      writeFileSync(count, '');
      const r = run(dir, { ALIBI_T_LOST: '1', ALIBI_T_COUNT: count });
      expect([r.code, [...r.tests.keys()], r.ran]).toEqual([
        0,
        ['g one'],
        ['g one'],
      ]);
      expect(r.text).not.toContain('a guard tripped');
      const lines = readFileSync(count, 'utf8').trim().split('\n');
      const loads = new Set(lines.map((l) => l.split(' ')[0]));
      const byEntry = new Map<string, Set<string>>();
      for (const l of lines) {
        const [load, env, id] = l.split(' ');
        const k = `${env} ${id}`;
        byEntry.set(k, new Set([...(byEntry.get(k) ?? []), load!]));
      }
      expect(loads.size).toBe(1);
      expect([...byEntry.values()].every((s) => s.size === 1)).toBe(true);
      expect(
        new Set(lines.map((l) => l.split(' ')[1])).size,
      ).toBeGreaterThanOrEqual(2);
    });
  });

  describe('a project with a test made by it.each', () => {
    const dir = workspace({
      'words.ts':
        "export function one() {\n  return 'one';\n}\nexport function two() {\n  return 'two';\n}\n",
      'each.spec.ts':
        "import { one, two } from './words';\nit.each([\n  [1, 'one'],\n  [2, 'two'],\n])('row %i', (n, w) => {\n  expect(n === 1 ? one() : two()).toBe(w);\n});\nit('beside', () => {\n  expect(1).toBe(1);\n});\n",
      'other.spec.ts':
        "import { one } from './words';\nit('other', () => {\n  expect(one()).toBe('one');\n});\n",
    });
    const states = (r: Ran) =>
      Object.fromEntries([...r.tests].map(([n, t]) => [n, t.state]));

    it('runs nothing the second time, and an edit of the function one row calls runs that row, as a full run reports', () => {
      const first = run(dir);
      expect([first.code, first.ran]).toEqual([
        0,
        ['beside', 'other', 'row 1', 'row 2'],
      ]);
      const second = run(dir);
      expect([second.code, second.ran]).toEqual([0, []]);
      expect(second.text).toContain('0 ran, 4 cached');
      edit(dir, 'packages/p/src/words.ts', "return 'two';", "return 'two!';");
      const r = run(dir);
      expect(r.ran).toContain('row 2');
      expect(r.ran.filter((n) => !n.startsWith('row '))).toEqual([]);
      const full = run(dir, {}, true, false);
      expect(full.ran).toEqual(['beside', 'other', 'row 1', 'row 2']);
      expect(states(r)).toEqual(states(full));
      expect(states(r)['row 2']).toBe('failed');
    });
  });

  describe('a spec whose built entry has bindings the map cannot key', () => {
    const standIn = (name: string, text: string) => {
      if (name !== 'bundled.ts') return text;
      const at = '  const binds = b.bindings(parsed);\n';
      if (!text.includes(at)) throw new Error(`${at} is not in ${name}`);
      return text.replace(
        at,
        `${at}  if (id.endsWith('opaque.spec.ts')) binds.unmarked.push('a stand-in');\n`,
      );
    };
    const both = (n: string) =>
      `import { add, mul } from './math';\nit('${n} add', () => {\n  expect(add(1, 2)).toBe(3);\n});\nit('${n} mul', () => {\n  expect(mul(2, 3)).toBe(6);\n});\n`;
    const dir = workspace(
      {
        'math.ts': MATH,
        'opaque.spec.ts': both('o'),
        'clear.spec.ts': both('c'),
      },
      {},
      undefined,
      { patch: standIn },
    );

    it('runs as a whole file when anything it depends on changes', () => {
      expect(run(dir).ran).toEqual(['c add', 'c mul', 'o add', 'o mul']);
      expect(run(dir).ran).toEqual([]);
      edit(dir, 'packages/p/src/math.ts', 'return a * b;', 'return b * a;');
      expect(run(dir).ran).toEqual(['c mul', 'o add', 'o mul']);
    });
  });

  describe('a project nx reads from its package.json, with no project.json', () => {
    const dir = workspace(
      {
        'math.ts': MATH,
        'add.spec.ts':
          "import { add } from './math';\nit('adds', () => {\n  expect(add(1, 2)).toBe(3);\n});\n",
      },
      {},
      undefined,
      { inPackageJson: true },
    );

    it('steps aside with its line, runs every test and keeps nothing', () => {
      const first = run(dir);
      expect([first.code, first.ran]).toEqual([0, ['adds']]);
      expect(first.text).toContain(
        'project "p" runs under the Angular builder, and no one target of its project.json runs the builder',
      );
      const second = run(dir);
      expect([second.code, second.ran]).toEqual([0, ['adds']]);
      expect(second.text).not.toContain('cached');
    });
  });

  describe('the add-on told not to keep its marked output', () => {
    const FILES = {
      'math.ts': MATH,
      'add.spec.ts':
        "import { add } from './math';\nit('adds', () => {\n  expect(add(1, 2)).toBe(3);\n});\n",
    };
    const OFF = CONFIG.replace(
      'angular()',
      'angular({ transformCache: false })',
    );
    const keptOutputs = (dir: string): number => {
      const count = (at: string): number =>
        readdirSync(at, { withFileTypes: true }).reduce(
          (n, e) =>
            n +
            (e.isDirectory()
              ? count(join(at, e.name))
              : e.name.endsWith('.json') &&
                  keptOf(
                    String(
                      (
                        JSON.parse(readFileSync(join(at, e.name), 'utf8')) as {
                          text?: unknown;
                        }
                      ).text,
                    ),
                  ) !== undefined
                ? 1
                : 0),
          0,
        );
      try {
        return count(join(storeDir(dir), 'addons', 'angular'));
      } catch {
        return 0;
      }
    };

    it('keeps no marked output of built code, where the default keeps some, and runs the same', () => {
      const off = workspace(FILES, {}, undefined, { config: OFF });
      const on = workspace(FILES);
      const without = run(off);
      const kept = run(on);
      expect([without.code, without.ran, passed(without)]).toEqual([
        0,
        ['adds'],
        true,
      ]);
      expect(kept.tests).toEqual(without.tests);
      expect(keptOutputs(off)).toBe(0);
      expect(keptOutputs(on)).toBeGreaterThan(0);
    });
  });
});
