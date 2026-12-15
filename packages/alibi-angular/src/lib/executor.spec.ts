import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CORE_ENTRIES,
  Store,
  storeDir,
  type ProjectPlatform,
} from '@mmstack/alibi/addon';
import type * as Step from './executor';
import type { Handoff } from './placed';
import { toolFiles, main } from '@mmstack/alibi/testing';
import { angular } from './angular';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../../..');
const SOURCE = process.env['ALIBI_T_SRC'] ?? HERE;
const CORE = resolve(HERE, '../../../alibi/src/lib');
const PACKAGE = resolve(HERE, '../..');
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

/** Copies the files `entries` reach from `from` into `to`; an import of the core's entry points at `core`'s `addon`. */
function copyTool(
  from: string,
  entries: readonly string[],
  to: string,
  core: string,
) {
  const tool = toolFiles(from, entries);
  for (const file of typeof tool === 'string' ? [] : tool) {
    const at = join(to, relative(from, file));
    mkdirSync(dirname(at), { recursive: true });
    const text = readFileSync(file, 'utf8');
    if (!text.includes(ENTRY)) copyFileSync(file, at);
    else
      writeFileSync(
        at,
        text.replaceAll(
          ENTRY,
          `'${relative(dirname(at), join(core, 'addon'))}'`,
        ),
      );
  }
}

const CONFIG = `import { existsSync } from 'node:fs';
import { alibi } from './alibi/lib/plugin';
import { angular } from './alibi-angular/lib/angular';
const moved = existsSync(new URL('./moved.txt', import.meta.url));
export default {
  plugins: [alibi({ addons: [angular()] })],
  test: { testTimeout: process.env['NX_ALIBI_T_MOVE'] === undefined ? 5000 : 4000, hookTimeout: moved ? 6000 : 10000 },
};
`;

const MARKER = `import { appendFileSync } from 'node:fs';
export default {
  name: 'marker',
  setup(build) {
    build.onStart(() => appendFileSync(new URL('./built.txt', import.meta.url), 'built\\n'));
  },
};
`;

/**
 * A workspace with one project `p` whose `test` target is the step (`./alibi-angular:unit-test`) and whose `plain`
 * target is the Angular executor without the tool; the core's sources copied into `alibi/lib/`, the addon's into
 * `alibi-angular/lib/`, the addon's package declared in `alibi-angular/` as nx finds it.
 */
function workspace(files: Files, o: { trusted?: boolean } = {}): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-step-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(join(ROOT, 'node_modules')))
    if (CACHES.has(name)) mkdirSync(join(dir, 'node_modules', name));
    else
      symlinkSync(
        join(ROOT, 'node_modules', name),
        join(dir, 'node_modules', name),
      );
  const core = join(dir, 'alibi/lib');
  copyTool(CORE, CORE_ENTRIES, core, core);
  copyTool(
    SOURCE,
    angular().tool?.entries ?? [],
    join(dir, 'alibi-angular/lib'),
    core,
  );
  const own = JSON.parse(
    readFileSync(join(PACKAGE, 'executors.json'), 'utf8'),
  ) as { executors: Record<string, { implementation: string }> };
  own.executors['unit-test']!.implementation = './lib/executor.ts';
  const options = {
    isolate: true,
    runnerConfig: 'runner.config.mts',
    plugins: ['marker.mjs'],
    dumpVirtualFiles: true,
    reporters: ['default', 'json'],
    outputFile: 'report.json',
  };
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
      test: { executor: './alibi-angular:unit-test', options },
      plain: {
        executor: '@nx/angular:unit-test',
        options: { ...options, runnerConfig: undefined },
      },
    },
  };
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
  };
  write(dir, {
    'package.json': json({ name: 'w', private: true }),
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'nx.json': json({
      targetDefaults: {
        '@nx/angular:unit-test': { options: { watch: false } },
        './alibi-angular:unit-test': { options: { watch: false } },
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
    'runner.config.mts': CONFIG,
    'alibi.config.mjs':
      "import { angular } from './alibi-angular/lib/angular';\nexport default { addons: [angular()] };\n",
    'marker.mjs': MARKER,
    'packages/p/package.json': json(
      o.trusted === true
        ? { name: '@w/p', sideEffects: false }
        : { name: '@w/p' },
    ),
    'packages/p/project.json': json(project),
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
    ...under('packages/p/src/', files),
  });
  return dir;
}

type Ran = {
  code: number | null;
  text: string;
  /** The builder ran: its line, the marker plugin's mark, a write in `.angular`. */
  built: { line: boolean; marked: boolean; cache: boolean };
  tests: Map<string, { state: string; cached: boolean }>;
  ran: string[];
};

let reports = 0;

/** The newest write under a folder, in ms; 0 when there is none. */
function newest(dir: string): number {
  if (!existsSync(dir)) return 0;
  let at = 0;
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true }))
    if (e.isFile())
      at = Math.max(at, statSync(join(e.parentPath, e.name)).mtimeMs);
  return at;
}

/** One run of a target through nx's own binary, under a time limit. */
function run(
  dir: string,
  target = 'test',
  env: Record<string, string> = {},
  args: string[] = [],
): Ran {
  const out = join(dir, `report-${++reports}.json`);
  const marks = join(dir, 'built.txt');
  const before = existsSync(marks) ? readFileSync(marks, 'utf8').length : 0;
  const cacheBefore = newest(join(dir, '.angular'));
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
      `p:${target}`,
      '--outputStyle=stream',
      ...args,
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
        NX_CACHE_DIRECTORY: join(dir, '.nx-cache'),
        NX_WORKSPACE_DATA_DIRECTORY: join(dir, '.nx-data'),
        ...env,
      },
    },
  );
  const text = `${got.stdout}${got.stderr}`.replace(COLOR, '');
  const tests: Ran['tests'] = new Map();
  try {
    copyFileSync(join(dir, 'report.json'), out);
    writeFileSync(join(dir, 'report.json'), '');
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
  const after = existsSync(marks) ? readFileSync(marks, 'utf8').length : 0;
  const ran = [...tests].filter(([, t]) => !t.cached).map(([n]) => n);
  return {
    code: got.status,
    text,
    built: {
      line: text.includes('bundle generation complete'),
      marked: after > before,
      cache: newest(join(dir, '.angular')) > cacheBefore,
    },
    tests,
    ran: ran.sort(),
  };
}

function edit(dir: string, path: string, from: string, to: string) {
  const file = join(dir, path);
  const text = readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`${from} is not in ${path}`);
  writeFileSync(file, text.replace(from, to));
}

/** The spec bundles of the last build, as the builder dumped them; `chunk-` its shared chunks. */
function bundles(dir: string, prefix = 'spec-'): string[] {
  const cache = join(dir, '.angular/cache');
  const out: string[] = [];
  for (const version of existsSync(cache) ? readdirSync(cache) : []) {
    for (const folder of ['unit-test', 'nx-angular-unit-test']) {
      const files = join(cache, version, 'p', folder, 'output-files');
      if (existsSync(files))
        out.push(
          ...readdirSync(files).filter(
            (f) => f.startsWith(prefix) && f.endsWith('.js'),
          ),
        );
    }
  }
  return out.sort();
}

const states = (r: Ran) =>
  Object.fromEntries([...r.tests].map(([n, t]) => [n, t.state]));

const NOT_BUILT = { line: false, marked: false, cache: false };

const MATH =
  'export function add(a: number, b: number) {\n  return a + b;\n}\nexport function mul(a: number, b: number) {\n  return a * b;\n}\n';

const SPECS: Files = {
  'math.ts': MATH,
  'add.spec.ts':
    "import { add } from './math';\nit('adds', () => {\n  expect(add(1, 2)).toBe(3);\n});\nit('adds zero', () => {\n  expect(add(4, 0)).toBe(4);\n});\n",
  'mul.spec.ts':
    "import { mul } from './math';\nit('multiplies', () => {\n  expect(mul(2, 3)).toBe(6);\n});\n",
};

const ALL = ['adds', 'adds zero', 'multiplies'];

/** What `alibi why` prints in the workspace, line by line. */
async function why(dir: string): Promise<string[]> {
  const out: string[] = [];
  const code = await main(['why'], join(dir, 'packages/p'), {
    out: (l) => out.push(l),
    err: (l) => out.push(`error: ${l}`),
  });
  expect(code).toBe(0);
  return out;
}

describe('the step before the build', { timeout: 600_000 }, () => {
  describe('one project', () => {
    const dir = workspace(SPECS);

    it('records through the builder, then builds nothing and reports every test from the store', () => {
      const first = run(dir);
      expect(first.code).toBe(0);
      expect(first.built.line && first.built.marked && first.built.cache).toBe(
        true,
      );
      expect(first.ran).toEqual(ALL);
      const second = run(dir);
      expect(second.code).toBe(0);
      expect(second.built).toEqual(NOT_BUILT);
      expect(second.ran).toEqual([]);
      expect([...second.tests.keys()].sort()).toEqual(ALL);
      expect(Object.values(states(second))).toEqual([
        'passed',
        'passed',
        'passed',
      ]);
      expect(second.text).toContain('0 ran, 3 cached');
    });

    it('`alibi why` says what the next run then does: nothing to run', async () => {
      const lines = await why(dir);
      expect(lines).toEqual([
        '|p| src/add.spec.ts: nothing to run, 2 cached',
        '|p| src/mul.spec.ts: nothing to run, 1 cached',
        'the build holds every spec file and a change to its layout runs every test: src/add.spec.ts is in the package of package.json, which does not declare "sideEffects": false',
        'the environment of the last run is not compared here: a variable it read by name that differs when the tests run changes this',
      ]);
      expect(run(dir).built).toEqual(NOT_BUILT);
    });

    it('a body edit: the builder runs with every spec file, the holder runs, the results equal a full run', async () => {
      edit(dir, 'packages/p/src/math.ts', 'return a * b;', 'return b * a;');
      expect(await why(dir)).toEqual([
        '|p| src/add.spec.ts: nothing to run, 2 cached',
        '|p| src/mul.spec.ts: 1 to run, 0 cached',
        '  "multiplies": changed: src/math.ts#mul',
        'the build holds every spec file and a change to its layout runs every test: src/add.spec.ts is in the package of package.json, which does not declare "sideEffects": false',
        'the environment of the last run is not compared here: a variable it read by name that differs when the tests run changes this',
      ]);
      const r = run(dir);
      expect(r.built.line).toBe(true);
      expect(bundles(dir)).toHaveLength(2);
      expect(r.ran).toEqual(['multiplies']);
      expect(states(r)).toEqual(states(run(dir, 'plain')));
      expect(run(dir).built).toEqual(NOT_BUILT);
    });

    it('the step decides as the run does: what the step plans to run for an edit is what the run runs', async () => {
      const { before, withDefaults } = (await import(
        join(dir, 'alibi-angular/lib/executor.ts')
      )) as typeof Step;
      const project = JSON.parse(
        readFileSync(join(dir, 'packages/p/project.json'), 'utf8'),
      ) as { targets: { test: { options: Record<string, unknown> } } };
      const ask = () =>
        before(
          withDefaults({ ...project.targets.test.options, watch: false }, dir),
          {
            root: dir,
            projectName: 'p',
            targetName: 'test',
            projectsConfigurations: {
              projects: {
                p: { root: 'packages/p', sourceRoot: 'packages/p/src' },
              },
            },
          },
          true,
        );
      const planned = async () => {
        const got = await ask();
        const files = got.kind === 'report' ? got.files : (got.files ?? []);
        return files
          .flatMap((f) => {
            const tests = Object.keys(f.entry?.record.tests ?? {});
            const plan = f.plan;
            if (plan === undefined || plan.run === 'full') return tests;
            if (plan.run === 'cached') return [];
            return tests.filter(
              (id) =>
                'reasons' in plan.why && Object.hasOwn(plan.why.reasons, id),
            );
          })
          .sort();
      };
      for (const [from, to] of [
        ['return a + b;', 'return b + a;'],
        ['return b + a;', 'return a + b;'],
      ]) {
        edit(dir, 'packages/p/src/math.ts', from!, to!);
        const want = await planned();
        expect(want).toEqual(['adds', 'adds zero']);
        expect(run(dir).ran).toEqual(want);
        expect(await planned()).toEqual([]);
      }
    });

    it('a stored failure: reported from the store, exit code 1, nothing built', () => {
      edit(dir, 'packages/p/src/mul.spec.ts', 'toBe(6)', 'toBe(7)');
      const failing = run(dir);
      expect(failing.code).toBe(1);
      expect(failing.built.line).toBe(true);
      const again = run(dir);
      expect(again.built).toEqual(NOT_BUILT);
      expect(again.code).toBe(1);
      expect(states(again)['multiplies']).toBe('failed');
      expect(again.text).toContain('failed (cached)');
      edit(dir, 'packages/p/src/mul.spec.ts', 'toBe(7)', 'toBe(6)');
      expect(run(dir).code).toBe(0);
    });

    it('the outside part moved (an option on the command line): the builder runs and every test runs', () => {
      expect(run(dir).built).toEqual(NOT_BUILT);
      const r = run(dir, 'test', {}, ['--headless=true']);
      expect(r.built.line).toBe(true);
      expect(r.ran).toEqual(ALL);
    });

    it('the outside part moved (an environment variable): the builder runs and every test runs', () => {
      run(dir);
      expect(run(dir).built).toEqual(NOT_BUILT);
      const r = run(dir, 'test', { VITE_ALIBI_T: '1' });
      expect(r.built.line).toBe(true);
      expect(r.ran).toEqual(ALL);
    });

    it.each(['runner.config.mts', 'pnpm-lock.yaml'])(
      'the outside part moved (%s): the builder runs and every test runs',
      (file) => {
        run(dir);
        expect(run(dir).built).toEqual(NOT_BUILT);
        const path = join(dir, file);
        writeFileSync(path, `${readFileSync(path, 'utf8')}\n`);
        const r = run(dir);
        expect(r.built.line).toBe(true);
        expect(r.ran).toEqual(ALL);
      },
    );

    it('the inside part moved with the outside part equal: every test runs, nothing stored is reported', () => {
      expect(run(dir).built).toEqual(NOT_BUILT);
      edit(dir, 'packages/p/src/math.ts', 'return b * a;', 'return a * b;');
      writeFileSync(join(dir, 'moved.txt'), '');
      const r = run(dir);
      expect(r.built.line).toBe(true);
      expect(r.ran).toEqual(ALL);
      expect(r.text).toContain(
        'alibi: the environment of project "p" moved where the step before the build cannot see it (the test setting hookTimeout): nothing stored is used in this run',
      );
    });

    it('an unrelated variable set, then changed: the builder runs once for each value, and no test of a run that reads none runs', () => {
      run(dir);
      for (const value of ['1', '2']) {
        const r = run(dir, 'test', { ALIBI_T_OTHER: value });
        expect(r.built.line).toBe(true);
        expect(r.ran).toEqual([]);
        expect([...r.tests.keys()].sort()).toEqual(ALL);
        expect(run(dir, 'test', { ALIBI_T_OTHER: value }).built).toEqual(
          NOT_BUILT,
        );
      }
    });

    it('a variable the runner config reads by name changed: the builder runs and every test runs', () => {
      run(dir);
      expect(run(dir).built).toEqual(NOT_BUILT);
      const r = run(dir, 'test', { NX_ALIBI_T_MOVE: '1' });
      expect(r.built.line).toBe(true);
      expect(r.ran).toEqual(ALL);
      expect(run(dir, 'test', { NX_ALIBI_T_MOVE: '1' }).built).toEqual(
        NOT_BUILT,
      );
    });

    it('`CI` set: the builder runs', () => {
      run(dir);
      expect(run(dir).built).toEqual(NOT_BUILT);
      expect(run(dir, 'test', { CI: 'true' }).built.line).toBe(true);
      expect(run(dir, 'test', { CI: 'true' }).built).toEqual(NOT_BUILT);
      expect(run(dir).built.line).toBe(true);
    });

    it('a `VITE_` variable changed: the builder runs', () => {
      run(dir, 'test', { VITE_ALIBI_T: '1' });
      expect(run(dir, 'test', { VITE_ALIBI_T: '1' }).built).toEqual(NOT_BUILT);
      expect(run(dir, 'test', { VITE_ALIBI_T: '2' }).built.line).toBe(true);
    });

    it('`alibi why` does not compare the environment: a variable the last run read by name, set here, changes nothing it says', async () => {
      run(dir);
      expect(run(dir).built).toEqual(NOT_BUILT);
      process.env['NX_ALIBI_T_MOVE'] = '1';
      try {
        expect(await why(dir)).toEqual([
          '|p| src/add.spec.ts: nothing to run, 2 cached',
          '|p| src/mul.spec.ts: nothing to run, 1 cached',
          'the build holds every spec file and a change to its layout runs every test: src/add.spec.ts is in the package of package.json, which does not declare "sideEffects": false',
          'the environment of the last run is not compared here: a variable it read by name that differs when the tests run changes this',
        ]);
      } finally {
        delete process.env['NX_ALIBI_T_MOVE'];
      }
    });

    it('a store with no note of what the last run read: a variable a terminal sets per session counts too', async () => {
      run(dir);
      expect(run(dir).built).toEqual(NOT_BUILT);
      new Store(storeDir(dir), 'p').addon('angular').write('note\np', '');
      const r = run(dir, 'test', { TERM_SESSION_ID: '3' });
      expect(r.built.line).toBe(true);
      expect(r.ran).toEqual([]);
      expect(run(dir, 'test', { TERM_SESSION_ID: '4' }).built).toEqual(
        NOT_BUILT,
      );
    });
  });

  describe('a trusted project: every file its spec files reach declares "sideEffects": false', () => {
    const SHARED =
      "import { add } from './math';\nexport function twice(n: number) {\n  return add(n, n);\n}\nexport function one() {\n  return add(0, 1);\n}\n";
    const dir = workspace(
      {
        ...SPECS,
        'shared.ts': SHARED,
        'extra.ts': 'export function three() {\n  return 3;\n}\n',
        'twice.spec.ts':
          "import { one, twice } from './shared';\nit('twice', () => {\n  expect(twice(2)).toBe(4);\n});\nit('one', () => {\n  expect(one()).toBe(1);\n});\n",
      },
      { trusted: true },
    );
    const EVERY = ['adds', 'adds zero', 'multiplies', 'one', 'twice'];
    const each = () => [...run(dir, 'plain').tests.keys()].sort();

    it('records through the builder, then builds nothing; `alibi why` names no file that keeps it whole', async () => {
      expect(run(dir).ran).toEqual(EVERY);
      expect(run(dir).built).toEqual(NOT_BUILT);
      expect(await why(dir)).toEqual([
        '|p| src/add.spec.ts: nothing to run, 2 cached',
        '|p| src/mul.spec.ts: nothing to run, 1 cached',
        '|p| src/twice.spec.ts: nothing to run, 2 cached',
        'the environment of the last run is not compared here: a variable it read by name that differs when the tests run changes this',
      ]);
    });

    it("one spec file's test edited: only that file is built, the report holds every test, equal to a full run", () => {
      edit(dir, 'packages/p/src/mul.spec.ts', 'toBe(6)', 'toBe(2 * 3)');
      const r = run(dir);
      expect(r.built.line).toBe(true);
      expect(bundles(dir)).toEqual(['spec-mul.js']);
      expect(r.ran).toEqual(['multiplies']);
      expect([...r.tests.keys()].sort()).toEqual(EVERY);
      expect(r.text).not.toContain('did not see its bundle');
      expect(states(r)).toEqual(states(run(dir, 'plain')));
      expect(run(dir).built).toEqual(NOT_BUILT);
    });

    it('a spec file added: only it is built and only its tests run', () => {
      write(dir, {
        'packages/p/src/three.spec.ts':
          "import { three } from './extra';\nit('three', () => {\n  expect(three()).toBe(3);\n});\n",
      });
      const r = run(dir);
      expect(bundles(dir)).toEqual(['spec-three.js']);
      expect(r.ran).toEqual(['three']);
      expect([...r.tests.keys()].sort()).toEqual([...EVERY, 'three'].sort());
      expect(states(r)).toEqual(states(run(dir, 'plain')));
      expect(run(dir).built).toEqual(NOT_BUILT);
    });

    it('an import added to a shared file: what the tree says runs, and no more', async () => {
      edit(
        dir,
        'packages/p/src/shared.ts',
        "import { add } from './math';",
        "import { add } from './math';\nimport { three } from './extra';",
      );
      edit(
        dir,
        'packages/p/src/shared.ts',
        'return add(n, n);',
        'return add(n, n) + three() - 3;',
      );
      expect((await why(dir)).slice(0, 4)).toEqual([
        '|p| src/add.spec.ts: nothing to run, 2 cached',
        '|p| src/mul.spec.ts: nothing to run, 1 cached',
        '|p| src/three.spec.ts: nothing to run, 1 cached',
        '|p| src/twice.spec.ts: 1 to run, 1 cached',
      ]);
      const r = run(dir);
      expect(bundles(dir)).toEqual(['spec-twice.js']);
      expect(r.ran).toEqual(['twice']);
      expect(states(r)).toEqual(states(run(dir, 'plain')));
      expect(run(dir).built).toEqual(NOT_BUILT);
    });

    it('a body edit that stops using a name: only its own tests run', () => {
      edit(dir, 'packages/p/src/shared.ts', 'return add(0, 1);', 'return 1;');
      const r = run(dir);
      expect(bundles(dir)).toEqual(['spec-twice.js']);
      expect(r.ran).toEqual(['one']);
      expect(states(r)).toEqual(states(run(dir, 'plain')));
      expect(each()).toEqual([...EVERY, 'three'].sort());
    });

    it('"sideEffects" no longer false: every test runs once, the build holds every spec file, and `alibi why` names the file', async () => {
      expect(run(dir).built).toEqual(NOT_BUILT);
      write(dir, { 'packages/p/package.json': json({ name: '@w/p' }) });
      const r = run(dir);
      expect(r.ran).toEqual([...EVERY, 'three'].sort());
      expect(bundles(dir)).toHaveLength(4);
      expect((await why(dir)).at(-2)).toBe(
        'the build holds every spec file and a change to its layout runs every test: src/add.spec.ts is in the package of package.json, which does not declare "sideEffects": false',
      );
      edit(dir, 'packages/p/src/math.ts', 'return a * b;', 'return b * a;');
      expect(run(dir).ran).toEqual(['multiplies']);
      expect(bundles(dir)).toHaveLength(4);
      write(dir, {
        'packages/p/package.json': json({ name: '@w/p', sideEffects: false }),
      });
      expect(run(dir).ran).toEqual([...EVERY, 'three'].sort());
    });

    it('the inside part moved with the outside part equal under a build of a part: the build runs again with every spec file and every test runs', () => {
      expect(run(dir).built).toEqual(NOT_BUILT);
      edit(dir, 'packages/p/src/math.ts', 'return b * a;', 'return a * b;');
      writeFileSync(join(dir, 'moved.txt'), '');
      const r = run(dir);
      expect(r.text).toContain(
        'alibi: the run could not report 3 spec files kept out of the build from the store, so the build runs again with every spec file',
      );
      expect(bundles(dir)).toHaveLength(4);
      expect(r.ran).toEqual([...EVERY, 'three'].sort());
      expect(states(r)).toEqual(states(run(dir, 'plain')));
    });
  });

  describe('a trusted project whose spec files reach an import cycle', () => {
    const dir = workspace(
      {
        'c1.ts':
          "import { c2 } from './c2';\nexport const K1 = 1;\nexport function c1() {\n  return 1 + c2.length;\n}\n",
        'c2.ts':
          "import { c1, K1 } from './c1';\nexport function c2() {\n  return typeof c1 + K1;\n}\n",
        'c1.spec.ts':
          "import { c1 } from './c1';\nit('c1', () => {\n  expect(c1()).toBe(1);\n});\n",
        'c2.spec.ts':
          "import { c2 } from './c2';\nit('c2', () => {\n  expect(c2()).toBe('function1');\n});\n",
      },
      { trusted: true },
    );

    it('whose members use one another only in bodies: a body edit builds only the spec file that runs, and the report holds every test', async () => {
      expect(run(dir).ran).toEqual(['c1', 'c2']);
      expect(run(dir).built).toEqual(NOT_BUILT);
      edit(
        dir,
        'packages/p/src/c2.ts',
        'return typeof c1 + K1;',
        "return typeof c1 + K1 + '';",
      );
      const r = run(dir);
      expect(bundles(dir)).toEqual(['spec-c2.js']);
      expect(r.ran).toEqual(['c2']);
      expect([...r.tests.keys()].sort()).toEqual(['c1', 'c2']);
      expect(states(r)).toEqual(states(run(dir, 'plain')));
      expect((await why(dir)).join('\n')).not.toContain('import cycle');
    });

    it('a top-level read across added: every test runs once and the guard is back; a body edit then builds every spec file, a spec file added runs every test', async () => {
      expect(run(dir).built).toEqual(NOT_BUILT);
      edit(
        dir,
        'packages/p/src/c2.ts',
        "import { c1, K1 } from './c1';",
        "import { c1, K1 } from './c1';\nexport const k2 = K1;",
      );
      const r = run(dir);
      expect(r.ran).toEqual(['c1', 'c2']);
      expect(bundles(dir)).toHaveLength(2);
      expect((await why(dir)).at(-2)).toBe(
        'the build holds every spec file and a change to its layout runs every test: the import cycle of src/c1.ts, src/c2.ts is entered in an order that follows the files built, and src/c2.ts:2 reads K1 from src/c1.ts while its module loads',
      );
      edit(
        dir,
        'packages/p/src/c2.ts',
        "return typeof c1 + K1 + '';",
        'return typeof c1 + k2;',
      );
      const body = run(dir);
      expect(bundles(dir)).toHaveLength(2);
      expect(body.ran).toEqual(['c2']);
      write(dir, {
        'packages/p/src/c3.spec.ts':
          "it('c3', () => {\n  expect(3).toBe(3);\n});\n",
      });
      expect(run(dir).ran).toEqual(['c1', 'c2', 'c3']);
    });
  });

  describe('a trusted project whose spec files import an installed package', () => {
    const fake = (dir: string, files: Files) =>
      write(join(dir, 'node_modules/@fake'), files);
    const pkg = (name: string, field?: unknown) =>
      json({
        name,
        version: '1.0.0',
        type: 'module',
        main: 'index.js',
        ...(field === undefined ? {} : { sideEffects: field }),
      });
    const USES = (from: string) => ({
      ...SPECS,
      'add.spec.ts': `import { v } from '${from}';\n${SPECS['add.spec.ts']!.replace('toBe(3)', 'toBe(2 + v)')}`,
    });
    const V = {
      'index.js': 'export const v = 1;\n',
      'index.d.ts': 'export declare const v: number;\n',
    };

    it('an array that names none of the files its imports resolve to: trusted, a spec file edited builds only itself; an import of a file it names: every spec file is built', async () => {
      const dir = workspace(USES('@fake/c'), { trusted: true });
      fake(dir, {
        'c/package.json': pkg('@fake/c', ['**/global/*.js']),
        ...under('c/', V),
        'c/global/fr.js': 'globalThis.fr = 1;\n',
      });
      expect(run(dir).ran).toEqual(ALL);
      edit(dir, 'packages/p/src/mul.spec.ts', 'toBe(6)', 'toBe(2 * 3)');
      const part = run(dir);
      expect(bundles(dir)).toEqual(['spec-mul.js']);
      expect(part.ran).toEqual(['multiplies']);
      expect(states(part)).toEqual(states(run(dir, 'plain')));
      edit(
        dir,
        'packages/p/src/add.spec.ts',
        "import { v } from '@fake/c';",
        "import { v } from '@fake/c';\nimport '@fake/c/global/fr.js';",
      );
      const named = run(dir);
      expect(named.ran).toEqual(ALL);
      expect(bundles(dir)).toHaveLength(2);
      expect((await why(dir)).at(-2)).toBe(
        'the build holds every spec file and a change to its layout runs every test: ../../node_modules/@fake/c/global/fr.js is in the package of ../../node_modules/@fake/c/package.json, which does not declare "sideEffects": false',
      );
      edit(dir, 'packages/p/src/mul.spec.ts', 'toBe(2 * 3)', 'toBe(3 * 2)');
      const strict = run(dir);
      expect(bundles(dir)).toHaveLength(2);
      expect(strict.ran).toEqual(['multiplies']);
      expect(states(strict)).toEqual(states(run(dir, 'plain')));
    });

    it('a package that declares nothing, then gains "sideEffects": false: every spec file is built, every test runs once, then a spec file edited builds only itself', async () => {
      const dir = workspace(USES('@fake/x'), { trusted: true });
      fake(dir, { 'x/package.json': pkg('@fake/x'), ...under('x/', V) });
      expect(run(dir).ran).toEqual(ALL);
      expect((await why(dir)).at(-2)).toBe(
        'the build holds every spec file and a change to its layout runs every test: ../../node_modules/@fake/x/index.js is in the package of ../../node_modules/@fake/x/package.json, which does not declare "sideEffects": false',
      );
      edit(dir, 'packages/p/src/mul.spec.ts', 'toBe(6)', 'toBe(2 * 3)');
      const strict = run(dir);
      expect(bundles(dir)).toHaveLength(2);
      expect(strict.ran).toEqual(['multiplies']);
      fake(dir, { 'x/package.json': pkg('@fake/x', false) });
      const flipped = run(dir);
      expect(flipped.ran).toEqual(ALL);
      expect(run(dir).built).toEqual(NOT_BUILT);
      edit(dir, 'packages/p/src/mul.spec.ts', 'toBe(2 * 3)', 'toBe(3 * 2)');
      const part = run(dir);
      expect(bundles(dir)).toEqual(['spec-mul.js']);
      expect(part.ran).toEqual(['multiplies']);
      expect(states(part)).toEqual(states(run(dir, 'plain')));
    });

    it('a file outside the workspace: every spec file is built, and `alibi why` says it is under no package.json', async () => {
      const away = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-away-')));
      write(away, V);
      const dir = workspace(USES(join(away, 'index.js')), { trusted: true });
      expect(run(dir).ran).toEqual(ALL);
      edit(dir, 'packages/p/src/mul.spec.ts', 'toBe(6)', 'toBe(2 * 3)');
      const strict = run(dir);
      expect(bundles(dir)).toHaveLength(2);
      expect(strict.ran).toContain('multiplies');
      expect(states(strict)).toEqual(states(run(dir, 'plain')));
      expect((await why(dir)).at(-2)).toBe(
        `the build holds every spec file and a change to its layout runs every test: ${relative(join(dir, 'packages/p'), join(away, 'index.js'))} is under no package.json`,
      );
    });
  });

  describe('a spec file that uses an exported enum or a namespace at run time', () => {
    const dir = workspace({
      'colors.ts': 'export enum Color {\n  Red,\n  Green,\n}\n',
      'colors.spec.ts':
        "import { Color } from './colors';\nit('green', () => {\n  expect(Color.Green).toBe(1);\n});\nit('named', () => {\n  expect(Color[Color.Red]).toBe('Red');\n});\n",
      'ns.ts':
        'export namespace N {\n  export const k = 2;\n  export function f() {\n    return k;\n  }\n}\n',
      'ns.spec.ts':
        "import { N } from './ns';\nit('ns', () => {\n  expect(N.f()).toBe(2);\n});\n",
      'other.spec.ts': "it('other', () => {\n  expect(1).toBe(1);\n});\n",
    });

    it('nothing changed: nothing is built and nothing runs', async () => {
      expect(run(dir).ran).toEqual(['green', 'named', 'ns', 'other']);
      const again = run(dir);
      expect(again.built).toEqual(NOT_BUILT);
      expect(again.ran).toEqual([]);
      expect(await why(dir)).toContain(
        '|p| src/colors.spec.ts: nothing to run, 2 cached',
      );
    });

    it("a member's value edited: the enum's tests run and the report equals a full run", () => {
      edit(dir, 'packages/p/src/colors.ts', '  Red,', '  Red = 5,');
      const r = run(dir);
      expect(r.ran).toEqual(['green', 'named']);
      expect(states(r)).toEqual(states(run(dir, 'plain')));
      expect(r.tests.get('green')?.state).toBe('failed');
      expect(run(dir).built).toEqual(NOT_BUILT);
    });

    it("a namespace's value edited: its tests run and the report equals a full run", () => {
      edit(dir, 'packages/p/src/ns.ts', 'k = 2', 'k = 3');
      const r = run(dir);
      expect(r.ran).toEqual(['ns']);
      expect(states(r)).toEqual(states(run(dir, 'plain')));
      expect(r.tests.get('ns')?.state).toBe('failed');
    });
  });

  describe("the tool's own files", () => {
    const dir = workspace(SPECS);

    it('an option on the command line reaches the builder with the type its schema gives it: `--splitting=false` builds no chunk', () => {
      const SHARED: Files = {
        'add.spec.ts': `${SPECS['add.spec.ts']!}import { mul } from './math';\nit('mul too', () => {\n  expect(mul(1, 1)).toBe(1);\n});\n`,
      };
      write(dir, under('packages/p/src/', SHARED));
      run(dir);
      expect(bundles(dir, 'chunk-')).not.toEqual([]);
      run(dir, 'test', {}, ['--splitting=false']);
      expect(bundles(dir, 'chunk-')).toEqual([]);
      write(
        dir,
        under('packages/p/src/', { 'add.spec.ts': SPECS['add.spec.ts']! }),
      );
    });

    it('an edit of a module only the worker loads runs every test once; a spec file added to the tool does not', () => {
      expect(run(dir).ran).toEqual(ALL);
      expect(run(dir).built).toEqual(NOT_BUILT);
      const runner = join(dir, 'alibi/lib/runner.ts');
      writeFileSync(runner, `${readFileSync(runner, 'utf8')}\nexport {};\n`);
      expect(run(dir).ran).toEqual(ALL);
      expect(run(dir).built).toEqual(NOT_BUILT);
      writeFileSync(
        join(dir, 'alibi/lib/extra.spec.ts'),
        "it('x', () => {});\n",
      );
      expect(run(dir).built).toEqual(NOT_BUILT);
    });
  });

  describe('nx.json and project.json by what of them reaches the target', () => {
    const dir = workspace(SPECS);
    const change = (path: string, f: (j: Record<string, any>) => void) => {
      const file = join(dir, path);
      const j = JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>;
      f(j);
      writeFileSync(file, json(j));
    };

    it('another targetDefaults entry, generators, tags, another target: nothing is built, every test is reported from the store', () => {
      expect(run(dir).ran).toEqual(ALL);
      expect(run(dir).built).toEqual(NOT_BUILT);
      change('nx.json', (j) => {
        j['targetDefaults']['@nx/angular:unit-test'].options.quiet = true;
        j['targetDefaults']['@nx/oxlint:lint'] = { cache: true };
        j['generators'] = { '@nx/angular:library': { linter: 'none' } };
      });
      change('packages/p/project.json', (j) => {
        j['tags'] = ['scope:p'];
        j['targets']['plain'].options.quiet = true;
      });
      const r = run(dir);
      expect(r.built).toEqual(NOT_BUILT);
      expect(r.ran).toEqual([]);
      expect([...r.tests.keys()].sort()).toEqual(ALL);
    });

    it.each([
      [
        'the picked entry',
        'nx.json',
        (j: Record<string, any>) => {
          j['targetDefaults']['./alibi-angular:unit-test'].inputs = ['default'];
        },
      ],
      [
        'the test target',
        'packages/p/project.json',
        (j: Record<string, any>) => {
          j['targets']['test'].inputs = ['default'];
        },
      ],
      [
        'ng-package.json, which the build target names',
        'packages/p/ng-package.json',
        (j: Record<string, any>) => {
          j['lib'].styleIncludePaths = [];
        },
      ],
    ])('%s: the builder runs and every test runs', (_, path, f) => {
      run(dir);
      expect(run(dir).built).toEqual(NOT_BUILT);
      change(path, f);
      const r = run(dir);
      expect(r.built.line).toBe(true);
      expect(r.ran).toEqual(ALL);
    });
  });

  describe('tests that run every time: `alibi why` names the reason the record holds', () => {
    const count = join(
      realpathSync(mkdtempSync(join(tmpdir(), 'alibi-flip-'))),
      'count',
    );
    const dir = workspace({
      'wait.ts':
        'export const later = () => Promise.resolve(1);\n\n/** Waits a turn. */\nexport const settle = (function () {\n  return async (rounds = 1): Promise<number> => {\n    let n = 0;\n    for (let r = 0; r < rounds; r++) n += await later();\n    return n;\n  };\n})();\n',
      'wait.spec.ts':
        "import { settle } from './wait';\nit('settles', async () => {\n  expect(await settle()).toBe(1);\n});\n",
      'flip.spec.ts': `const { existsSync, readFileSync, writeFileSync } = (globalThis as any).process.getBuiltinModule('node:fs');\nconst at = ${JSON.stringify(count)};\nit('flips', () => {\n  const n = existsSync(at) ? Number(readFileSync(at, 'utf8')) : 0;\n  writeFileSync(at, String(n + 1));\n  expect(n).toBeGreaterThan(0);\n});\n`,
    });

    it('each test it plans to run, with the reason in its words, and the line of a place it could not place', async () => {
      run(dir);
      run(dir);
      expect(await why(dir)).toEqual([
        '|p| src/flip.spec.ts: 1 to run, 0 cached',
        '  "flips": last result cannot be reused: it is flaky (it gave another result on the same inputs)',
        '|p| src/wait.spec.ts: 1 to run, 0 cached',
        '  "settles": last result cannot be reused: its last run held code alibi could not place (src/wait.spec.ts, at offset 125 of its built code)',
        'the build holds every spec file and a change to its layout runs every test: src/flip.spec.ts is in the package of package.json, which does not declare "sideEffects": false',
        'the environment of the last run is not compared here: a variable it read by name that differs when the tests run changes this',
      ]);
    });
  });

  describe('a project whose files import a package', () => {
    const dir = workspace({
      ...SPECS,
      'add.spec.ts': `import { expect, it } from 'vitest';\n${SPECS['add.spec.ts']!}`,
      'mul.spec.ts': `import { label } from '@w/q';\n${SPECS['mul.spec.ts']!}it('labels', () => {\n  expect(label()).toBe('q');\n});\n`,
    });
    const base = JSON.parse(
      readFileSync(join(dir, 'tsconfig.base.json'), 'utf8'),
    ) as { compilerOptions: Record<string, unknown> };
    write(dir, {
      'tsconfig.base.json': json({
        compilerOptions: {
          ...base.compilerOptions,
          paths: { '@w/q': ['./packages/q/src/index.ts'] },
        },
      }),
      'packages/q/package.json': json({ name: '@w/q' }),
      'packages/q/src/index.ts':
        "export function label() {\n  return 'q';\n}\n",
    });
    const EVERY = ['adds', 'adds zero', 'labels', 'multiplies'];

    it('a file the key hashes edited: `alibi why` names it, the builder runs and every test runs', async () => {
      expect(run(dir).ran).toEqual(EVERY);
      expect(run(dir).built).toEqual(NOT_BUILT);
      const path = join(dir, 'pnpm-lock.yaml');
      writeFileSync(path, `${readFileSync(path, 'utf8')}\n`);
      expect(await why(dir)).toEqual([
        '|p| src/add.spec.ts: every test runs',
        '|p| src/mul.spec.ts: every test runs',
        '  the environment moved since the last run the step before the build started (pnpm-lock.yaml), so every test runs',
        'the environment of the last run is not compared here: a variable it read by name that differs when the tests run changes this',
      ]);
      const r = run(dir);
      expect(r.built.line).toBe(true);
      expect(r.ran).toEqual(EVERY);
    });

    it("a spec file added to a folder another package's imports resolve in: nothing is built, every test is reported from the store, and the next edit of a function still runs its tests", async () => {
      run(dir);
      expect(run(dir).built).toEqual(NOT_BUILT);
      writeFileSync(
        join(dir, 'packages/q/src/index.spec.ts'),
        "it('q', () => {\n  expect(1).toBe(1);\n});\n",
      );
      expect(await why(dir)).toEqual([
        '|p| src/add.spec.ts: nothing to run, 2 cached',
        '|p| src/mul.spec.ts: nothing to run, 2 cached',
        'the build holds every spec file and a change to its layout runs every test: ../q/src/index.ts is in the package of ../q/package.json, which does not declare "sideEffects": false',
        'the environment of the last run is not compared here: a variable it read by name that differs when the tests run changes this',
      ]);
      const r = run(dir);
      expect(r.built).toEqual(NOT_BUILT);
      expect(r.ran).toEqual([]);
      expect([...r.tests.keys()].sort()).toEqual(EVERY);
      edit(dir, 'packages/q/src/index.ts', "return 'q';", "return 'q' + '';");
      const e = run(dir);
      expect(e.built.line).toBe(true);
      expect(e.ran).toEqual(['labels']);
      expect(run(dir).built).toEqual(NOT_BUILT);
    });
  });

  describe('the root settings file: which one exists is compared with the one the last run loaded', () => {
    const SETTINGS =
      "import { angular } from './alibi-angular/lib/angular';\nexport default { addons: [angular()] };\n";
    const CACHED = /\d+ ran, \d+ cached/;

    const stored = (dir: string) => {
      expect(run(dir).code).toBe(0);
      const again = run(dir);
      expect(again.built).toEqual(NOT_BUILT);
      expect(again.ran).toEqual([]);
    };

    it('a settings file added: the run sees its failing before step and its alwaysRun', () => {
      const dir = workspace(SPECS);
      rmSync(join(dir, 'alibi.config.mjs'));
      stored(dir);
      writeFileSync(
        join(dir, 'alibi.config.mjs'),
        "import { angular } from './alibi-angular/lib/angular';\nexport default { addons: [angular()], alwaysRun: ['packages/p/src/mul.spec.ts'], before: { check: { run: () => { throw new Error('the check fails'); }, always: true } } };\n",
      );
      const r = run(dir);
      expect(r.text).not.toMatch(CACHED);
      expect(r.text).toContain('the check fails');
      expect(r.code).toBe(1);
      expect(r.ran).toEqual([]);
    });

    it('the loaded settings file removed: every test runs', () => {
      const dir = workspace(SPECS);
      stored(dir);
      rmSync(join(dir, 'alibi.config.mjs'));
      const r = run(dir);
      expect(r.text).not.toMatch(CACHED);
      expect(r.code).toBe(0);
      expect(r.ran).toEqual(ALL);
    });

    it('a second settings file beside the first: the run refuses both', () => {
      const dir = workspace(SPECS);
      stored(dir);
      writeFileSync(join(dir, 'alibi.config.ts'), SETTINGS);
      const r = run(dir);
      expect(r.text).not.toMatch(CACHED);
      expect(r.text).toContain('more than one settings file');
      expect(r.code).not.toBe(0);
    });

    it('the same settings file under another of its names: every test runs', () => {
      const dir = workspace(SPECS);
      stored(dir);
      rmSync(join(dir, 'alibi.config.mjs'));
      writeFileSync(join(dir, 'alibi.config.mts'), SETTINGS);
      const r = run(dir);
      expect(r.text).not.toMatch(CACHED);
      expect(r.code).toBe(0);
      expect(r.ran).toEqual(ALL);
    });
  });

  it('a project it cannot place: the step says so and the builder runs', async () => {
    const dir = workspace(SPECS);
    writeFileSync(
      join(dir, 'packages/p/tsconfig.spec.json'),
      json({ extends: '@w/no-such-tsconfig/tsconfig.json' }),
    );
    const { before, withDefaults } = await import('./executor');
    const got = await before(
      withDefaults({ isolate: true, watch: false }, dir),
      {
        root: dir,
        projectName: 'p',
        targetName: 'test',
        projectsConfigurations: {
          projects: { p: { root: 'packages/p', sourceRoot: 'packages/p/src' } },
        },
      },
    );
    expect(got).toEqual({
      kind: 'build',
      line: 'alibi: the step before the build cannot place project "p" (the tsconfig it is built with cannot be read), so the build runs and the run decides',
      specs: [
        join(dir, 'packages/p/src/add.spec.ts'),
        join(dir, 'packages/p/src/mul.spec.ts'),
      ],
    });
  });
});

describe('the setup entries of a run under the builder', () => {
  it('a source of a setup entry that the tree does not reach from its setup files: every spec file is refused; once reached, none is', async () => {
    const { builderPlatform } = await import('./platform.built');
    const { handOff, noteEntry } = await import('./placed');
    const { builtWords } = await import('./words.built');
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-setup-entry-')));
    write(dir, {
      'nx.json': json({}),
      'packages/p/project.json': json({
        name: 'p',
        targets: { test: { executor: '@nx/angular:unit-test', options: {} } },
      }),
      'packages/p/tsconfig.spec.json': json({}),
    });
    const src = join(dir, 'packages/p/src');
    const specs = [join(src, 'a.spec.ts'), join(src, 'b.spec.ts')];
    const init = join(dir, 'init-testbed.js');
    const map = (sources: string[]) =>
      ({ version: 3, sources, names: [], mappings: '' }) as never;
    for (const s of specs) noteEntry(s, '', map([relative(src, s)]));
    noteEntry(init, 'import "./chunk-S.js";\n', map([]));
    noteEntry(
      join(dir, 'chunk-S.js'),
      '',
      map(['packages/p/src/providers.ts']),
    );
    handOff({ project: 'p', options: {} });
    const platform = builderPlatform({ transformCache: false }).open({
      project: {
        name: 'p',
        config: { include: specs, root: dir, setupFiles: [init] },
        vite: { config: { plugins: [] } },
      },
      workspace: dir,
    } as never) as ProjectPlatform;
    handOff(undefined);
    const tree = (fromSetup: string[]) =>
      ({
        p: { setup: ['\0init'] },
        reaches: (roots: Iterable<string>) => {
          const r = [...roots];
          return new Set(r[0] === '\0init' ? [...r, ...fromSetup] : r);
        },
      }) as never;
    const refused = (fromSetup: string[]) =>
      ['src/a.spec.ts', 'src/b.spec.ts'].map((key, i) =>
        platform.refuses!(key, specs[i]!, tree(fromSetup)),
      );
    const words = builtWords({
      kind: 'not reached',
      source: 'src/providers.ts',
    });
    expect(refused([])).toEqual([words, words]);
    expect(refused(['src/providers.ts'])).toEqual([undefined, undefined]);
  });
});

describe('the run under the builder places what the step hands it', () => {
  const opening = (dir: string, specs: string[]) =>
    ({
      project: {
        name: 'p',
        config: { include: specs, root: dir, setupFiles: [] },
        vite: { config: { plugins: [] } },
      },
      workspace: dir,
    }) as never;
  const opened = async (
    dir: string,
    specs: string[],
    h: Handoff | undefined,
    env: Record<string, string> = {},
  ) => {
    const { builderPlatform } = await import('./platform.built');
    const { handOff } = await import('./placed');
    const was = Object.fromEntries(
      Object.keys(env).map((k) => [k, process.env[k]]),
    );
    Object.assign(process.env, env);
    handOff(h);
    try {
      return builderPlatform({ transformCache: false }).open(
        opening(dir, specs),
      ) as ProjectPlatform | string;
    } finally {
      handOff(undefined);
      for (const [k, v] of Object.entries(was))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
  };

  it('the target and configuration come from the step: nx’s variables naming another target are not read', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-handed-')));
    write(dir, {
      'nx.json': json({}),
      'packages/p/project.json': json({
        name: 'p',
        targets: {
          test: { executor: '@mmstack/alibi-angular:unit-test', options: {} },
          direct: { executor: '@nx/angular:unit-test', options: {} },
          e2e: { executor: 'nx:run-commands', options: {} },
        },
      }),
      'packages/p/tsconfig.spec.json': json({}),
    });
    const specs = [join(dir, 'packages/p/src/a.spec.ts')];
    const got = await opened(
      dir,
      specs,
      {
        project: 'p',
        options: {},
        target: 'test',
        layout: 'nx',
        folder: join(dir, 'packages/p'),
      },
      { NX_TASK_TARGET_TARGET: 'e2e', NX_TASK_TARGET_CONFIGURATION: 'ci' },
    );
    const { builtAside } = await import('./words.built');
    const unnamed = await opened(
      dir,
      specs,
      { project: 'p', options: {}, layout: 'nx' },
      { NX_TASK_TARGET_TARGET: 'test' },
    );
    expect([
      typeof got === 'string' ? got : got.root,
      typeof unnamed === 'string' ? unnamed : unnamed.root,
    ]).toEqual([
      join(dir, 'packages/p'),
      builtAside({ kind: 'unplaced', project: 'p', missing: 'target' }),
    ]);
  });

  it('under angular.json the project is the one the step names, in the folder angular.json gives it, the step’s own builder read as the Angular one', async () => {
    const { placeOf } = await import('./placed');
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-handed-ng-')));
    write(dir, {
      'package.json': json({ name: 'w', private: true }),
      'angular.json': json({
        version: 1,
        projects: {
          p: {
            root: 'projects/p',
            architect: {
              test: {
                builder: '@mmstack/alibi-angular:unit-test',
                options: {},
              },
              plain: { builder: '@angular/build:unit-test', options: {} },
            },
          },
        },
      }),
      'projects/p/tsconfig.spec.json': json({}),
    });
    const specs = [join(dir, 'projects/p/src/a.spec.ts')];
    const folder = join(dir, 'projects/p');
    const placed = placeOf(dir, specs, {
      project: 'p',
      layout: 'angular',
      target: 'test',
    });
    expect(
      typeof placed === 'string'
        ? placed
        : [placed.folder, placed.target.target, placed.target.executor],
    ).toEqual([folder, 'test', '@angular/build:unit-test']);
    const got = await opened(dir, specs, {
      project: 'p',
      options: {},
      target: 'test',
      layout: 'angular',
      folder,
    });
    expect(typeof got === 'string' ? got : got.root).toBe(folder);
    const { builtAside } = await import('./words.built');
    const none = await opened(dir, specs, {
      project: 'p',
      options: {},
      target: 'none',
      layout: 'angular',
      folder,
    });
    expect(none).toBe(
      builtAside({ kind: 'unplaced angular', project: 'p', missing: 'target' }),
    );
  });
});

describe('a step that cannot name its project', () => {
  it('does not decide: it says so as for a project it cannot place', async () => {
    const dir = workspace(SPECS);
    const step = (await import('./executor')) as typeof Step & {
      nxDoor?: (c: Step.Context) => unknown;
    };
    const got = await step.before(
      step.withDefaults({ isolate: true, watch: false }, dir),
      {
        root: dir,
        targetName: 'test',
        projectsConfigurations: {
          projects: {
            '': { root: 'packages/p', sourceRoot: 'packages/p/src' },
          },
        },
      },
    );
    expect(got).toEqual({
      kind: 'build',
      line: 'alibi: the step before the build cannot place project "" (no project.json or package.json holds all its spec files), so the build runs and the run decides',
    });
    expect(step.nxDoor?.({ root: dir }) ?? 'none').toBe('none');
    expect(typeof step.nxDoor).toBe('function');
  });
});
