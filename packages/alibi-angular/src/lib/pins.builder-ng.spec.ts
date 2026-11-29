import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CORE_ENTRIES, storeDir, type Io } from '@mmstack/alibi/addon';
import { toolFiles, main } from '@mmstack/alibi/testing';
import { angular } from './angular';
import { builtAside } from './words.built';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../../..');
const SOURCE = process.env['ALIBI_T_SRC'] ?? HERE;
const CORE = resolve(HERE, '../../../alibi/src/lib');
const PACKAGE = resolve(HERE, '../..');
const ENTRY = "'@mmstack/alibi/addon'";
const CACHES = new Set(['.vite', '.vite-temp', '.vitest-cache', '.cache']);
const LEFT_OUT = new Set(['nx', '@nx', '.bin']);
const COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

type Files = Record<string, string>;

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

function write(dir: string, files: Files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

const PLUGIN =
  "import { alibi } from './alibi/lib/plugin';\nimport { angular } from './alibi-angular/lib/angular';\n";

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

/** Runs one target through the Angular CLI's architect, as `ng run` does, with the options given as overrides. */
const ARCHITECT = `const { createRequire } = require('node:module');
const { join } = require('node:path');
const [, , root, project, target, configuration, overrides] = process.argv;
const ws = createRequire(join(root, 'package.json'));
const build = createRequire(ws.resolve('@angular/build/package.json'));
const { Architect } = build('@angular-devkit/architect');
const { WorkspaceNodeModulesArchitectHost } = build('@angular-devkit/architect/node');
const { workspaces, logging, schema } = ws('@angular-devkit/core');
const { NodeJsSyncHost } = ws('@angular-devkit/core/node');
(async () => {
  const host = workspaces.createWorkspaceHost(new NodeJsSyncHost());
  const { workspace } = await workspaces.readWorkspace(root, host);
  const registry = new schema.CoreSchemaRegistry();
  registry.addPostTransform(schema.transforms.addUndefinedDefaults);
  registry.useXDeprecatedProvider((m) => console.warn(m));
  const architect = new Architect(new WorkspaceNodeModulesArchitectHost(workspace, root), registry);
  const logger = new logging.Logger('pin');
  logger.subscribe((e) => console.log(e.message));
  const t = { project, target, ...(configuration === '-' ? {} : { configuration }) };
  const run = await architect.scheduleTarget(t, JSON.parse(overrides), { logger });
  const result = await run.result;
  await run.stop();
  process.exit(result.success ? 0 : 1);
})().catch((e) => {
  console.error(e.stack);
  process.exit(2);
});
`;

type Made = {
  options?: Record<string, unknown>;
  /** Fields of the `test` target laid over its own: its builder, its configurations. */
  test?: Record<string, unknown>;
  /** The runner config of the tool's targets. */
  runner?: string;
  extra?: Files;
};

/**
 * An Angular CLI workspace with no nx: one library `p` in `angular.json`; `test` is the tool's builder, `plain`
 * the Angular builder with the tool's runner config, `bare` the Angular builder without it.
 */
function workspace(files: Files, o: Made = {}): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-builder-ng-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(join(ROOT, 'node_modules')))
    if (CACHES.has(name)) mkdirSync(join(dir, 'node_modules', name));
    else if (!LEFT_OUT.has(name))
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
    readFileSync(join(PACKAGE, 'builders.json'), 'utf8'),
  ) as { builders: Record<string, { implementation: string }> };
  own.builders['unit-test']!.implementation = './lib/ng.ts';
  const options = {
    tsConfig: 'projects/p/tsconfig.spec.json',
    watch: false,
    isolate: true,
    runnerConfig: 'runner.config.mts',
    reporters: ['default', 'json'],
    outputFile: 'report.json',
    ...o.options,
  };
  write(dir, {
    'package.json': json({ name: 'w', private: true }),
    'angular.json': json({
      version: 1,
      cli: { analytics: false },
      newProjectRoot: 'projects',
      projects: {
        p: {
          projectType: 'library',
          root: 'projects/p',
          sourceRoot: 'projects/p/src',
          prefix: 'lib',
          architect: {
            build: {
              builder: '@angular/build:ng-packagr',
              options: {
                project: 'projects/p/ng-package.json',
                tsConfig: 'projects/p/tsconfig.lib.json',
              },
              configurations: { development: {} },
              defaultConfiguration: 'development',
            },
            test: {
              builder: './alibi-angular:unit-test',
              options,
              ...o.test,
            },
            plain: { builder: '@angular/build:unit-test', options },
            bare: {
              builder: '@angular/build:unit-test',
              options: { ...options, runnerConfig: false },
            },
          },
        },
      },
    }),
    'alibi/package.json': json({ name: '@mmstack/alibi', type: 'module' }),
    'alibi-angular/package.json': json({
      name: '@mmstack/alibi-angular',
      type: 'module',
      builders: './builders.json',
    }),
    'alibi-angular/builders.json': json(own),
    'alibi-angular/builder.schema.json': readFileSync(
      join(PACKAGE, 'builder.schema.json'),
      'utf8',
    ),
    'architect.cjs': ARCHITECT,
    'tsconfig.json': json({
      compilerOptions: {
        isolatedModules: true,
        verbatimModuleSyntax: true,
        experimentalDecorators: true,
        sourceMap: true,
        target: 'es2022',
        moduleResolution: 'bundler',
        module: 'preserve',
        lib: ['esnext', 'dom'],
        skipLibCheck: true,
      },
    }),
    'runner.config.mts':
      o.runner ??
      `${PLUGIN}export default { plugins: [alibi({ addons: [angular()] })] };\n`,
    'projects/p/package.json': json({ name: 'p', version: '0.0.0' }),
    'projects/p/ng-package.json': json({
      dest: '../../dist/p',
      lib: { entryFile: 'src/index.ts' },
    }),
    'projects/p/tsconfig.lib.json': json({
      extends: '../../tsconfig.json',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.spec.ts'],
    }),
    'projects/p/tsconfig.spec.json': json({
      extends: '../../tsconfig.json',
      compilerOptions: { types: ['vitest/globals'] },
      include: ['src/**/*.ts'],
    }),
    'projects/p/src/index.ts': 'export {};\n',
    ...Object.fromEntries(
      Object.entries(files).map(([k, v]) => [`projects/p/src/${k}`, v]),
    ),
    ...o.extra,
  });
  return dir;
}

type Ran = {
  code: number | null;
  text: string;
  /** Whether the builder bundled the spec files. */
  built: boolean;
  /** Each test's state and first error line, and whether it came from the store. */
  tests: Record<string, string>;
  cached: string[];
};

let reports = 0;

/** One run of a target through the Angular CLI's architect, as `ng run` starts it, under a time limit. */
const run = (
  dir: string,
  target = 'test',
  configuration?: string,
  overrides: Record<string, unknown> = {},
): Ran =>
  spawned(dir, [
    join(dir, 'architect.cjs'),
    dir,
    'p',
    target,
    configuration ?? '-',
    JSON.stringify(overrides),
  ]);

/** One `ng run` of the project's test target through the Angular CLI itself, its arguments parsed by the CLI. */
const ng = (dir: string, ...args: string[]): Ran =>
  spawned(dir, [
    join(dir, 'node_modules/@angular/cli/bin/ng.js'),
    'run',
    'p:test',
    ...args,
  ]);

const BUILT = 'Application bundle generation complete';

function spawned(dir: string, argv: string[]): Ran {
  const report = join(dir, 'report.json');
  if (existsSync(report)) writeFileSync(report, '');
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) =>
        !k.startsWith('VITEST') && !k.startsWith('NX_') && k !== 'NODE_OPTIONS',
    ),
  );
  const got = spawnSync(
    '/usr/bin/perl',
    ['-e', 'alarm shift; exec @ARGV', '240', process.execPath, ...argv],
    {
      cwd: dir,
      encoding: 'utf8',
      env: { ...inherited, NG_CLI_ANALYTICS: 'false', CI: '1' },
    },
  );
  const tests: Ran['tests'] = {};
  const cached: string[] = [];
  try {
    const kept = join(dir, `report-${++reports}.json`);
    copyFileSync(report, kept);
    const r = JSON.parse(readFileSync(kept, 'utf8')) as {
      testResults: {
        assertionResults: {
          fullName: string;
          status: string;
          failureMessages?: string[];
          meta?: { alibi?: { cached?: boolean } };
        }[];
      }[];
    };
    for (const f of r.testResults)
      for (const a of f.assertionResults) {
        const error = (a.failureMessages ?? [])[0]?.replace(COLOR, '');
        tests[a.fullName] =
          `${a.status}${error === undefined ? '' : `: ${error.split('\n')[0]}`}`;
        if (a.meta?.alibi?.cached === true) cached.push(a.fullName);
      }
  } catch {}
  const text = `${got.stdout}${got.stderr}`.replace(COLOR, '');
  return {
    code: got.status,
    text,
    built: text.includes(BUILT),
    tests,
    cached: cached.sort(),
  };
}

/** The line a run the step did not start prints, as many times as it is in the output. */
const asides = (r: Ran) =>
  r.text.split(builtAside({ kind: 'direct', project: 'p' })).length - 1;

const PLAIN_FILES = {
  'math.ts':
    'export function add(a: number, b: number) {\n  return a + b;\n}\n',
  'a.spec.ts':
    "import { add } from './math';\nit('a adds', () => {\n  expect(add(1, 2)).toBe(3);\n});\n",
  'b.spec.ts': "it('b', () => {\n  expect(1).toBe(1);\n});\n",
};

describe(
  'an Angular CLI workspace with no nx, the Angular builder started directly with the runner config',
  { timeout: 600_000 },
  () => {
    it('every test runs on every run, the run says why once, and the results equal a run without the tool', () => {
      const dir = workspace(PLAIN_FILES);
      const full = run(dir, 'bare');
      expect([full.code, Object.keys(full.tests).sort()]).toEqual([
        0,
        ['a adds', 'b'],
      ]);
      const runs = [0, 1].map(() => run(dir, 'plain'));
      expect(runs.map((r) => [r.code, r.cached])).toEqual([
        [0, []],
        [0, []],
      ]);
      for (const r of runs) expect(r.tests).toEqual(full.tests);
      expect(runs.map(asides)).toEqual([1, 1]);
    });
  },
);

function edit(dir: string, path: string, from: string, to: string) {
  const file = join(dir, path);
  const text = readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`${from} is not in ${path}`);
  writeFileSync(file, text.replace(from, to));
}

const SETUP = {
  'setup-x.ts': "(globalThis as Record<string, unknown>)['SETUP'] = 'x';\n",
  'setup-y.ts': "(globalThis as Record<string, unknown>)['SETUP'] = 'y';\n",
  's.spec.ts':
    "it('setup', () => {\n  expect((globalThis as Record<string, unknown>)['SETUP']).toBe('y');\n});\n",
};

const setupOf = (name: string) => ({
  setupFiles: [`projects/p/src/setup-${name}.ts`],
});

describe(
  'an Angular CLI workspace with no nx, through the step',
  { timeout: 600_000 },
  () => {
    it('a first run stores, and a second run takes every test from the store and builds nothing', () => {
      const dir = workspace(PLAIN_FILES);
      const first = run(dir);
      expect([first.code, first.built, first.cached], first.text).toEqual([
        0,
        true,
        [],
      ]);
      expect(Object.keys(first.tests).sort()).toEqual(['a adds', 'b']);
      expect(asides(first)).toBe(0);
      const second = run(dir);
      expect([second.code, second.built, second.cached], second.text).toEqual([
        0,
        false,
        ['a adds', 'b'],
      ]);
      expect(second.tests).toEqual(first.tests);
    });

    it('a source edit that makes a test fail: the run equals a full run', () => {
      const dir = workspace(PLAIN_FILES);
      expect(run(dir).code).toBe(0);
      expect(run(dir).built).toBe(false);
      edit(dir, 'projects/p/src/math.ts', 'a + b', 'a - b');
      const tool = run(dir);
      const full = run(dir, 'bare');
      expect(tool.built, tool.text).toBe(true);
      expect(tool.tests['a adds']).toMatch(/^failed: /);
      expect([tool.code, tool.tests]).toEqual([full.code, full.tests]);
      expect(tool.cached).not.toContain('a adds');
    });

    it('an option on the command line is taken by the CLI, and the run decides with it', () => {
      const dir = workspace(SETUP);
      const option = '--setup-files=projects/p/src/setup-y.ts';
      const first = ng(dir, option);
      expect([first.code, first.built, first.tests], first.text).toEqual([
        0,
        true,
        { setup: 'passed' },
      ]);
      const second = ng(dir, option);
      expect([second.code, second.built, second.cached], second.text).toEqual([
        0,
        false,
        ['setup'],
      ]);
      edit(
        dir,
        'projects/p/src/setup-y.ts',
        "'y';",
        "'y';\n(globalThis as Record<string, unknown>)['EDITED'] = true;",
      );
      const third = ng(dir, option);
      expect([third.code, third.built, third.cached], third.text).toEqual([
        0,
        true,
        [],
      ]);
      const without = ng(dir);
      expect([without.built, without.tests['setup']]).toEqual([
        true,
        expect.stringMatching(/^failed: /),
      ]);
    });

    it('a configuration and a default configuration of the test target: each is decided apart', () => {
      const dir = workspace(SETUP, {
        test: {
          configurations: { x: setupOf('x'), y: setupOf('y') },
          defaultConfiguration: 'x',
        },
      });
      const byDefault = run(dir);
      expect([byDefault.built, byDefault.tests['setup']]).toEqual([
        true,
        expect.stringMatching(/^failed: /),
      ]);
      expect(run(dir).cached).toEqual(['setup']);
      const listed = run(dir, 'test', 'x,y');
      expect([listed.code, listed.built, listed.tests], listed.text).toEqual([
        0,
        true,
        { setup: 'passed' },
      ]);
      expect(run(dir, 'test', 'x,y').cached).toEqual(['setup']);
      edit(
        dir,
        'projects/p/src/setup-x.ts',
        "'x';",
        "'x';\n(globalThis as Record<string, unknown>)['EDITED'] = true;",
      );
      const xEdited = run(dir, 'test', 'x,y');
      expect([xEdited.built, xEdited.cached], xEdited.text).toEqual([
        false,
        ['setup'],
      ]);
      edit(
        dir,
        'projects/p/src/setup-y.ts',
        "'y';",
        "'y';\n(globalThis as Record<string, unknown>)['EDITED'] = true;",
      );
      const yEdited = run(dir, 'test', 'x,y');
      expect([yEdited.code, yEdited.built, yEdited.cached]).toEqual([
        0,
        true,
        [],
      ]);
    });
  },
);

/** The runner config and the settings file of a workspace whose add-ons the alibi command reads. */
const SETTINGS: Made = {
  runner:
    "import { alibi } from './alibi/lib/plugin';\nexport default { plugins: [alibi()] };\n",
  extra: {
    'alibi.config.mjs':
      "import { angular } from './alibi-angular/lib/angular.ts';\nexport default { addons: [angular()] };\n",
  },
};

/** Every file of the store and its bytes. */
function stored(dir: string): Files {
  const out: Files = {};
  const walk = (at: string) => {
    if (!existsSync(at)) return;
    for (const d of readdirSync(at, { withFileTypes: true }))
      if (d.isDirectory()) walk(join(at, d.name));
      else out[join(at, d.name)] = readFileSync(join(at, d.name), 'utf8');
  };
  walk(storeDir(dir));
  return out;
}

/** The alibi command in process, from the workspace root: its exit code and the lines it printed; it leaves the store as it was. */
async function cli(dir: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (l) => void out.push(l), err: (l) => void err.push(l) };
  const before = stored(dir);
  const code = await main(argv, dir, io);
  expect(stored(dir)).toEqual(before);
  return { code, out, err };
}

const NOT_COMPARED =
  'the environment of the last run is not compared here: a variable it read by name that differs when the tests run changes this';

describe(
  'the alibi command in an Angular CLI workspace with no nx',
  { timeout: 600_000 },
  () => {
    it('alibi why: before any run every spec file runs and it says why; after a kept run, from the store', async () => {
      const dir = workspace(PLAIN_FILES, SETTINGS);
      const files = ['projects/p/src/a.spec.ts', 'projects/p/src/b.spec.ts'];
      expect(await cli(dir, 'why', ...files)).toEqual({
        code: 0,
        out: [
          '|p| projects/p/src/a.spec.ts: every test runs',
          '|p| projects/p/src/b.spec.ts: every test runs',
          '  no run this step started was kept for the project yet, so nothing is decided before the build',
          NOT_COMPARED,
        ],
        err: [],
      });
      const kept = run(dir);
      expect([kept.code, kept.built], kept.text).toEqual([0, true]);
      const after = await cli(dir, 'why', 'projects/p/src/a.spec.ts');
      expect(after).toEqual({
        code: 0,
        out: [
          '|p| projects/p/src/a.spec.ts: nothing to run, 1 cached',
          'the build holds every spec file and a change to its layout runs every test: projects/p/src/a.spec.ts is in the package of projects/p/package.json, which does not declare "sideEffects": false',
          NOT_COMPARED,
        ],
        err: [],
      });
    });

    it('alibi why, for a target on the Angular builder itself: every file runs, because no step starts that run', async () => {
      const dir = workspace(PLAIN_FILES, {
        ...SETTINGS,
        test: { builder: '@angular/build:unit-test' },
      });
      expect(await cli(dir, 'why', 'projects/p/src/b.spec.ts')).toEqual({
        code: 0,
        out: [
          '|p| projects/p/src/b.spec.ts: every test runs',
          `  ${builtAside({ kind: 'direct', project: 'p' })}`,
        ],
        err: [],
      });
    });

    it('alibi doctor: the one line for the builder, and exit 1', async () => {
      const dir = workspace(PLAIN_FILES, SETTINGS);
      expect(await cli(dir, 'doctor', 'projects/p/src/a.spec.ts')).toEqual({
        code: 1,
        out: [],
        err: [
          'alibi doctor runs spec files in vitest, which project "p" only has inside its build; it cannot examine them',
        ],
      });
    });
  },
);
