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
import { CORE_ENTRIES } from '@mmstack/alibi/addon';
import { toolFiles } from '@mmstack/alibi/testing';
import { angular } from './angular';
import { builtAside } from './words.built';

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

const MARKER = `import { appendFileSync } from 'node:fs';
export default {
  name: 'marker',
  setup(build) {
    build.onStart(() => appendFileSync(new URL('./built.txt', import.meta.url), 'built\\n'));
  },
};
`;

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

type Made = {
  /** The runner config of the tool's target, and of the plain one (none: no runner config). */
  config?: string;
  plain?: string;
  options?: Record<string, unknown>;
  pkg?: Record<string, unknown>;
  extra?: Files;
};

/**
 * A workspace with one project `p`: `test` is the step with the tool, `direct` the Angular executor with the
 * tool's runner config, `plain` the Angular executor without it.
 */
function workspace(files: Files, o: Made = {}): string {
  const dir = realpathSync(
    mkdtempSync(join(tmpdir(), 'alibi-builder-direct-')),
  );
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
    reporters: ['default', 'json'],
    outputFile: 'report.json',
    ...o.options,
  };
  const target = (executor: string, runnerConfig: string | undefined) => ({
    executor,
    options: { ...options, runnerConfig },
  });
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
    'tsconfig.base.json': json({
      compilerOptions: {
        isolatedModules: true,
        verbatimModuleSyntax: true,
        experimentalDecorators: true,
        sourceMap: true,
        target: 'es2025',
        moduleResolution: 'bundler',
        module: 'preserve',
        lib: ['esnext', 'dom'],
        skipLibCheck: true,
      },
    }),
    'tsconfig.spec.json': json({
      compilerOptions: { types: ['vitest/globals'] },
    }),
    'runner.config.mts':
      o.config ??
      `${PLUGIN}export default { plugins: [alibi({ addons: [angular()] })] };\n`,
    ...(o.plain === undefined ? {} : { 'plain.config.mts': o.plain }),
    'marker.mjs': MARKER,
    'packages/p/package.json': json(o.pkg ?? { name: '@w/p' }),
    'packages/p/project.json': json({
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
        test: target('./alibi-angular:unit-test', 'runner.config.mts'),
        direct: target('@nx/angular:unit-test', 'runner.config.mts'),
        plain: target(
          '@nx/angular:unit-test',
          o.plain === undefined ? undefined : 'plain.config.mts',
        ),
      },
    }),
    'tsconfig.lib.json': json({ compilerOptions: {} }),
    'packages/p/ng-package.json': json({
      dest: '../../dist/packages/p',
      lib: { entryFile: 'src/index.ts' },
    }),
    'packages/p/tsconfig.lib.json': json({
      extends: ['./tsconfig.json', '../../tsconfig.lib.json'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.spec.ts'],
    }),
    'packages/p/tsconfig.json': json({
      extends: '../../tsconfig.base.json',
      files: [],
      include: [],
    }),
    'packages/p/tsconfig.spec.json': json({
      extends: ['./tsconfig.json', '../../tsconfig.spec.json'],
      include: ['src/**/*.spec.ts'],
    }),
    'packages/p/src/index.ts': 'export {};\n',
    ...Object.fromEntries(
      Object.entries(files).map(([k, v]) => [`packages/p/src/${k}`, v]),
    ),
    ...o.extra,
  });
  return dir;
}

type Ran = {
  code: number | null;
  text: string;
  built: boolean;
  /** Each test's state and first error line, and whether it came from the store. */
  tests: Record<string, string>;
  cached: string[];
};

let reports = 0;

/** One run of a target through nx's own binary, under a time limit. */
function run(
  dir: string,
  target = 'test',
  env: Record<string, string> = {},
  args: string[] = [],
): Ran {
  const marks = join(dir, 'built.txt');
  const before = existsSync(marks) ? readFileSync(marks, 'utf8').length : 0;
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
  const after = existsSync(marks) ? readFileSync(marks, 'utf8').length : 0;
  return {
    code: got.status,
    text: `${got.stdout}${got.stderr}`.replace(COLOR, ''),
    built: after > before,
    tests,
    cached: cached.sort(),
  };
}

/** The tsconfig of the spec files, holding the spec files and the given files of `src`. */
const including = (...files: string[]): Files => ({
  'packages/p/tsconfig.spec.json': json({
    extends: ['./tsconfig.json', '../../tsconfig.spec.json'],
    include: ['src/**/*.spec.ts', ...files.map((f) => `src/${f}`)],
  }),
});

/** Every JSON file of the workspace's store, parsed, by its path under the store. */
function stored(dir: string): [string, Record<string, unknown>][] {
  const top = join(dir, 'node_modules/.cache/alibi');
  const out: [string, Record<string, unknown>][] = [];
  const walk = (at: string) => {
    for (const e of existsSync(at)
      ? readdirSync(at, { withFileTypes: true })
      : []) {
      const path = join(at, e.name);
      if (e.isDirectory()) walk(path);
      else if (e.name.endsWith('.json'))
        out.push([
          relative(top, path),
          JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>,
        ]);
    }
  };
  walk(top);
  return out.sort(([a], [b]) => (a < b ? -1 : 1));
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

const PROVIDING = (word: string) =>
  `import { WORD } from './token';\nexport default [{ provide: WORD, useValue: '${word}' }];\n`;

const TESTBED = {
  'token.ts':
    "import { InjectionToken } from '@angular/core';\nexport const WORD = new InjectionToken<string>('word', { factory: () => 'ok' });\n",
  'a.spec.ts':
    "import { TestBed } from '@angular/core/testing';\nimport { WORD } from './token';\nit('a word', () => {\n  expect(TestBed.inject(WORD)).toBe('ok');\n});\n",
  'b.spec.ts': "it('b', () => {\n  expect(1).toBe(1);\n});\n",
  'other.ts': PROVIDING('no'),
};

const FIELDS = {
  'fields.spec.ts':
    "class C {\n  x?: number;\n}\nit('own field', () => {\n  expect(Object.hasOwn(new C(), 'x')).toBe(true);\n});\n",
  'b.spec.ts': "it('b', () => {\n  expect(1).toBe(1);\n});\n",
};

const LOOSE = {
  'packages/p/tsconfig.loose.json': json({
    extends: './tsconfig.spec.json',
    compilerOptions: { useDefineForClassFields: false },
  }),
};

describe(
  'the Angular builder started directly with the runner config',
  { timeout: 600_000 },
  () => {
    it('every test runs on every run, the run says why once, and the results equal a full run', () => {
      const dir = workspace(PLAIN_FILES);
      const full = run(dir, 'plain');
      expect(full.code).toBe(0);
      const runs = [0, 1, 2].map(() => run(dir, 'direct'));
      expect(runs.map((r) => [r.code, r.cached])).toEqual([
        [0, []],
        [0, []],
        [0, []],
      ]);
      for (const r of runs) expect(r.tests).toEqual(full.tests);
      expect(runs.map(asides)).toEqual([1, 1, 1]);
    });

    it('a second tsconfig named on the command line: the run equals a full run with it', () => {
      const dir = workspace(FIELDS, { extra: LOOSE });
      expect(run(dir, 'direct').code).toBe(0);
      expect(run(dir, 'direct').code).toBe(0);
      const args = ['--tsConfig=packages/p/tsconfig.loose.json'];
      const tool = run(dir, 'direct', {}, args);
      const full = run(dir, 'plain', {}, args);
      expect(full.code).toBe(1);
      expect(full.tests['own field']).toMatch(/^failed/);
      expect(tool.cached).toEqual([]);
      expect(tool.code).toBe(full.code);
      expect(tool.tests).toEqual(full.tests);
      expect(asides(tool)).toBe(1);
    });

    it('a providers file named on the command line: the run equals a full run with it', () => {
      const dir = workspace(TESTBED, { extra: including('other.ts') });
      expect(run(dir, 'direct').code).toBe(0);
      expect(run(dir, 'direct').code).toBe(0);
      const args = ['--providers-file=packages/p/src/other.ts'];
      const tool = run(dir, 'direct', {}, args);
      const full = run(dir, 'plain', {}, args);
      expect(full.code).toBe(1);
      expect(full.tests['a word']).toMatch(/^failed/);
      expect(tool.cached).toEqual([]);
      expect(tool.code).toBe(full.code);
      expect(tool.tests).toEqual(full.tests);
      expect(asides(tool)).toBe(1);
    });

    it('a run through the step after direct runs finds nothing of theirs in the store and decides as on a first run', () => {
      const dir = workspace(PLAIN_FILES);
      expect(run(dir, 'direct').code).toBe(0);
      expect(run(dir, 'direct').code).toBe(0);
      expect(stored(dir).filter(([, v]) => 'tree' in v)).toEqual([]);
      expect(
        stored(dir).filter(([, v]) => String(v['id']).startsWith('handover')),
      ).toEqual([]);
      const first = run(dir);
      expect(first.code).toBe(0);
      expect(first.built).toBe(true);
      expect(first.cached).toEqual([]);
      expect(first.text).not.toContain('cached');
    });
  },
);

describe(
  'through the step, with no option on the command line',
  { timeout: 600_000 },
  () => {
    it('a project that was kept: the second run takes every test from the store', () => {
      const dir = workspace(PLAIN_FILES);
      expect(run(dir).code).toBe(0);
      const second = run(dir);
      expect(second.code).toBe(0);
      expect(second.built).toBe(false);
      expect(second.cached).toEqual(['a adds', 'b']);
    });
  },
);
