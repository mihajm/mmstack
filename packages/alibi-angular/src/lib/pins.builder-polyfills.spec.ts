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
  patch?: (name: string, text: string) => string,
) {
  const tool = toolFiles(from, entries);
  for (const file of typeof tool === 'string' ? [] : tool) {
    const at = join(to, relative(from, file));
    mkdirSync(dirname(at), { recursive: true });
    const text = readFileSync(file, 'utf8');
    const own = patch?.(relative(from, file), text) ?? text;
    if (own === text && !text.includes(ENTRY)) copyFileSync(file, at);
    else
      writeFileSync(
        at,
        own.replaceAll(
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
  /** A change to an add-on file as it is copied, by its path in the add-on's folder. */
  patch?: (name: string, text: string) => string;
  /** Targets beside `build`, `test` and `plain`. */
  targets?: Record<string, unknown>;
};

/** A workspace with one project `p`: `test` is the step with the tool, `plain` the Angular executor without it. */
function workspace(files: Files, o: Made = {}): string {
  const dir = realpathSync(
    mkdtempSync(join(tmpdir(), 'alibi-builder-polyfills-')),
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
    o.patch,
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
        plain: target(
          '@nx/angular:unit-test',
          o.plain === undefined ? undefined : 'plain.config.mts',
        ),
        ...o.targets,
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

function edit(dir: string, path: string, from: string, to: string) {
  const file = join(dir, path);
  const text = readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`${from} is not in ${path}`);
  writeFileSync(file, text.replace(from, to));
}

/** The tool's run and a full run of the plain target with the same environment and arguments. */
function both(
  dir: string,
  env: Record<string, string> = {},
  args: string[] = [],
) {
  return {
    tool: run(dir, 'test', env, args),
    full: run(dir, 'plain', env, args),
  };
}

/** The tsconfig of the spec files, holding the spec files and the given files of `src`. */
const including = (...files: string[]): Files => ({
  'packages/p/tsconfig.spec.json': json({
    extends: ['./tsconfig.json', '../../tsconfig.spec.json'],
    include: ['src/**/*.spec.ts', ...files.map((f) => `src/${f}`)],
  }),
});

/** A build target of the application builder with these polyfills, and the test targets taking their base from it. */
const app = (polyfills: string[]): Made => ({
  options: { buildTarget: 'p:app' },
  targets: {
    app: {
      executor: '@angular/build:application',
      options: { tsConfig: 'packages/p/tsconfig.lib.json', polyfills },
    },
  },
});

const POLY = {
  'polyfills.ts':
    "(globalThis as Record<string, unknown>)['poly'] = 1;\nexport {};\n",
  'a.spec.ts':
    "it('a reads', () => {\n  expect((globalThis as Record<string, unknown>)['poly']).toBe(1);\n});\n",
  'b.spec.ts': "it('b', () => {\n  expect(1).toBe(1);\n});\n",
};

const LOCAL = app(['packages/p/src/polyfills.ts']);

describe(
  'a project whose build target names a polyfills file of its own',
  { timeout: 600_000 },
  () => {
    it('the second run takes every test from the store', () => {
      const dir = workspace(POLY, {
        ...LOCAL,
        extra: including('polyfills.ts'),
      });
      expect(run(dir).code).toBe(0);
      const second = run(dir);
      expect(second.code).toBe(0);
      expect(second.cached).toEqual(['a reads', 'b']);
      expect(second.built).toBe(false);
    });

    it('beside a package among the polyfills: the second run takes every test from the store, and an edit of the file equals a full run', () => {
      const dir = workspace(POLY, {
        ...app(['@angular/compiler', 'packages/p/src/polyfills.ts']),
        extra: including('polyfills.ts'),
      });
      expect(run(dir).code).toBe(0);
      const second = run(dir);
      expect(second.code).toBe(0);
      expect(second.cached, second.text).toEqual(['a reads', 'b']);
      expect(second.built).toBe(false);
      edit(dir, 'packages/p/src/polyfills.ts', '= 1', '= 2');
      const { tool, full } = both(dir);
      expect(full.code).toBe(1);
      expect(tool.code).toBe(full.code);
      expect(tool.tests).toEqual(full.tests);
    });

    it('the file edited so that a test fails: the run equals a full run', () => {
      const dir = workspace(POLY, {
        ...LOCAL,
        extra: including('polyfills.ts'),
      });
      expect(run(dir).code).toBe(0);
      expect(run(dir).code).toBe(0);
      edit(dir, 'packages/p/src/polyfills.ts', '= 1', '= 2');
      const { tool, full } = both(dir);
      expect(full.code).toBe(1);
      expect(full.tests['a reads']).toMatch(/^failed/);
      expect(tool.code).toBe(full.code);
      expect(tool.tests).toEqual(full.tests);
    });

    it('the file edited in a way no test can see: every spec file runs once, then comes from the store', () => {
      const dir = workspace(POLY, {
        ...LOCAL,
        extra: including('polyfills.ts'),
      });
      expect(run(dir).code).toBe(0);
      expect(run(dir).code).toBe(0);
      edit(
        dir,
        'packages/p/src/polyfills.ts',
        'export {};',
        "(globalThis as Record<string, unknown>)['other'] = 2;\nexport {};",
      );
      const { tool, full } = both(dir);
      expect(full.code).toBe(0);
      expect(tool.code).toBe(0);
      expect(tool.cached).toEqual([]);
      expect(tool.tests).toEqual(full.tests);
      const after = run(dir);
      expect(after.code).toBe(0);
      expect(after.cached).toEqual(['a reads', 'b']);
    });

    it('a helper the file imports edited so that a test fails: the run equals a full run', () => {
      const dir = workspace(
        {
          ...POLY,
          'poly-value.ts': 'export const VALUE = 1;\n',
          'polyfills.ts':
            "import { VALUE } from './poly-value';\n(globalThis as Record<string, unknown>)['poly'] = VALUE;\nexport {};\n",
        },
        { ...LOCAL, extra: including('polyfills.ts', 'poly-value.ts') },
      );
      expect(run(dir).code).toBe(0);
      expect(run(dir).cached).toEqual(['a reads', 'b']);
      edit(dir, 'packages/p/src/poly-value.ts', '= 1', '= 2');
      const { tool, full } = both(dir);
      expect(full.code).toBe(1);
      expect(full.tests['a reads']).toMatch(/^failed/);
      expect(tool.code).toBe(full.code);
      expect(tool.tests).toEqual(full.tests);
    });

    it('with a providers file and a setup file too: the second run takes every test from the store', () => {
      const dir = workspace(
        {
          ...POLY,
          'token.ts':
            "import { InjectionToken } from '@angular/core';\nexport const WORD = new InjectionToken<string>('word', { factory: () => 'ok' });\n",
          'providers.ts':
            "import { WORD } from './token';\nexport default [{ provide: WORD, useValue: 'ok' }];\n",
          'x.setup.ts':
            "(globalThis as Record<string, unknown>)['word'] = 'ok';\nexport {};\n",
          'c.spec.ts':
            "import { TestBed } from '@angular/core/testing';\nimport { WORD } from './token';\nit('c word', () => {\n  expect(TestBed.inject(WORD)).toBe('ok');\n  expect((globalThis as Record<string, unknown>)['word']).toBe('ok');\n});\n",
        },
        {
          options: {
            ...LOCAL.options,
            providersFile: 'packages/p/src/providers.ts',
            setupFiles: ['packages/p/src/x.setup.ts'],
          },
          targets: LOCAL.targets,
          extra: including('polyfills.ts', 'providers.ts', 'x.setup.ts'),
        },
      );
      expect(run(dir).code).toBe(0);
      const second = run(dir);
      expect(second.code).toBe(0);
      expect(second.cached).toEqual(['a reads', 'b', 'c word']);
      expect(second.built).toBe(false);
    });
  },
);

describe(
  'a setup entry whose bindings the map cannot key',
  { timeout: 600_000 },
  () => {
    it('every spec file runs as a whole file when anything it depends on changes', () => {
      const standIn = (name: string, text: string) => {
        if (name !== 'bundled.ts') return text;
        const at = '  const binds = b.bindings(parsed);\n';
        if (!text.includes(at)) throw new Error(`${at} is not in ${name}`);
        return text.replace(
          at,
          `${at}  if (id.endsWith('polyfills.js')) binds.unmarked.push('a stand-in');\n`,
        );
      };
      const dir = workspace(
        {
          ...POLY,
          'polyfills.ts':
            "export function poly() {\n  return 1;\n}\n(globalThis as Record<string, unknown>)['poly'] = poly();\n",
          'math.ts':
            'export function add(a: number, b: number) {\n  return a + b;\n}\nexport function mul(a: number, b: number) {\n  return a * b;\n}\n',
          'c.spec.ts':
            "import { add, mul } from './math';\nit('c add', () => {\n  expect(add(1, 2)).toBe(3);\n});\nit('c mul', () => {\n  expect(mul(2, 3)).toBe(6);\n});\n",
        },
        { ...LOCAL, patch: standIn, extra: including('polyfills.ts') },
      );
      expect(run(dir).code).toBe(0);
      expect(run(dir).cached).toEqual(['a reads', 'b', 'c add', 'c mul']);
      edit(dir, 'packages/p/src/math.ts', 'return a * b;', 'return b * a;');
      const third = run(dir);
      expect(third.code).toBe(0);
      expect(third.cached).toEqual(['a reads', 'b']);
    });
  },
);
