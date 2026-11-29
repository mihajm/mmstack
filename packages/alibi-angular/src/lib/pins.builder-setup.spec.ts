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

/** A workspace with one project `p`: `test` is the step with the tool, `plain` the Angular executor without it. */
function workspace(files: Files, o: Made = {}): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-builder-setup-')));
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

const RENDER = (name: string) =>
  `import { TestBed } from '@angular/core/testing';\nimport { C } from './c';\nimport { WORD } from './token';\nit('${name} renders', () => {\n  const f = TestBed.createComponent(C);\n  f.detectChanges();\n  expect(f.nativeElement.textContent.trim()).toBe('one');\n});\nit('${name} word', () => {\n  expect(TestBed.inject(WORD)).toBe('ok');\n});\n`;

const TESTBED = {
  'token.ts':
    "import { InjectionToken } from '@angular/core';\nexport const WORD = new InjectionToken<string>('word', { factory: () => 'ok' });\n",
  'c.ts':
    "import { Component } from '@angular/core';\n@Component({ selector: 'x-c', template: '<b>one</b>' })\nexport class C {}\n",
  'a.spec.ts': RENDER('a'),
  'b.spec.ts': RENDER('b'),
};

const SPECS = {
  'packages/p/tsconfig.spec.json': json({
    extends: ['./tsconfig.json', '../../tsconfig.spec.json'],
    include: ['src/**/*.spec.ts', 'src/providers.ts'],
  }),
};

const NAMES = ['a renders', 'a word', 'b renders', 'b word'];

describe(
  'a project whose options name a providers file',
  { timeout: 600_000 },
  () => {
    const fresh = () =>
      workspace(
        {
          ...TESTBED,
          'providers.ts':
            "import { WORD } from './token';\nexport default [{ provide: WORD, useValue: 'ok' }];\n",
        },
        {
          options: { providersFile: 'packages/p/src/providers.ts' },
          extra: SPECS,
        },
      );

    it('the second run takes every test from the store', () => {
      const dir = fresh();
      const first = run(dir);
      expect(first.code).toBe(0);
      expect(Object.keys(first.tests).sort()).toEqual(NAMES);
      const second = run(dir);
      expect(second.code).toBe(0);
      expect(second.cached).toEqual(NAMES);
      expect(second.built).toBe(false);
    });

    it('an edit of the providers file that fails a test: the run equals a full run', () => {
      const dir = fresh();
      run(dir);
      run(dir);
      edit(
        dir,
        'packages/p/src/providers.ts',
        "useValue: 'ok'",
        "useValue: 'no'",
      );
      const { tool, full } = both(dir);
      expect(full.code).toBe(1);
      expect(full.tests['a word']).toMatch(/^failed/);
      expect(tool.code).toBe(full.code);
      expect(tool.tests).toEqual(full.tests);
    });

    it('an edit of the providers file that no test can see: every spec file runs once, then comes from the store', () => {
      const dir = fresh();
      run(dir);
      run(dir);
      edit(
        dir,
        'packages/p/src/providers.ts',
        "useValue: 'ok'",
        "useValue: 'o' + 'k'",
      );
      const third = run(dir);
      expect(third.code).toBe(0);
      expect(Object.keys(third.tests).sort()).toEqual(NAMES);
      expect(third.cached).toEqual([]);
      const fourth = run(dir);
      expect(fourth.cached).toEqual(NAMES);
      expect(fourth.built).toBe(false);
    });

    it('with a setup file too: the second run takes every test from the store', () => {
      const dir = workspace(
        {
          ...TESTBED,
          'providers.ts':
            "import { WORD } from './token';\nexport default [{ provide: WORD, useValue: 'ok' }];\n",
          'setup.ts':
            "(globalThis as Record<string, unknown>)['setUp'] = true;\nexport {};\n",
        },
        {
          options: {
            providersFile: 'packages/p/src/providers.ts',
            setupFiles: ['packages/p/src/setup.ts'],
          },
          extra: {
            'packages/p/tsconfig.spec.json': json({
              extends: ['./tsconfig.json', '../../tsconfig.spec.json'],
              include: ['src/**/*.spec.ts', 'src/providers.ts', 'src/setup.ts'],
            }),
          },
        },
      );
      expect(run(dir).code).toBe(0);
      const second = run(dir);
      expect(second.code).toBe(0);
      expect(second.cached).toEqual(NAMES);
      expect(second.built).toBe(false);
    });
  },
);

const SERVICE = {
  'svc.ts':
    "import { InjectionToken } from '@angular/core';\nexport const SVC = new InjectionToken<{ v: string; say(): string }>('svc');\n",
  'mock.ts':
    "export class Mock {\n  v = 'ok';\n  say() {\n    return 'ok';\n  }\n}\n",
  'providers.ts':
    "import { SVC } from './svc';\nimport { Mock } from './mock';\nexport default [{ provide: SVC, useClass: Mock }];\n",
  'a.spec.ts':
    "import { TestBed } from '@angular/core/testing';\nimport { SVC } from './svc';\nit('a field', () => {\n  expect(TestBed.inject(SVC).v).toBe('ok');\n});\nit('a says', () => {\n  expect(TestBed.inject(SVC).say()).toBe('ok');\n});\n",
  'b.spec.ts':
    "import { TestBed } from '@angular/core/testing';\nimport { SVC } from './svc';\nit('b says', () => {\n  expect(TestBed.inject(SVC).say()).toBe('ok');\n});\n",
};

describe(
  'a providers file whose default export names a class of another file',
  { timeout: 600_000 },
  () => {
    it.each([
      ['a method body', "return 'ok';", "return 'no';", 'a says'],
      ['a field initializer', "v = 'ok';", "v = 'no';", 'a field'],
    ])(
      'an edit of %s in that file that fails a test: the run equals a full run',
      (_, from, to, fails) => {
        const dir = workspace(SERVICE, {
          options: { providersFile: 'packages/p/src/providers.ts' },
          extra: SPECS,
        });
        expect(run(dir).code).toBe(0);
        expect(run(dir).cached).toEqual(['a field', 'a says', 'b says']);
        edit(dir, 'packages/p/src/mock.ts', from, to);
        const { tool, full } = both(dir);
        expect(full.code).toBe(1);
        expect(full.tests[fails]).toMatch(/^failed/);
        expect(tool.code).toBe(full.code);
        expect(tool.tests).toEqual(full.tests);
      },
    );
  },
);

describe(
  'a component whose template is a file of its own',
  { timeout: 600_000 },
  () => {
    it('the second run takes the test from the store; an edit of the template that fails it: the run equals a full run', () => {
      const dir = workspace({
        ...TESTBED,
        'c.ts':
          "import { Component } from '@angular/core';\n@Component({ selector: 'x-c', templateUrl: './c.html' })\nexport class C {}\n",
        'c.html': '<b>one</b>\n',
      });
      expect(run(dir).code).toBe(0);
      const second = run(dir);
      expect(second.built).toBe(false);
      expect(second.cached).toEqual(NAMES);
      edit(dir, 'packages/p/src/c.html', 'one', 'two');
      const { tool, full } = both(dir);
      expect(full.code).toBe(1);
      expect(full.tests['a renders']).toMatch(/^failed/);
      expect(tool.code).toBe(full.code);
      expect(tool.tests).toEqual(full.tests);
    });
  },
);

/** The project's tests take scss as the language of inline styles, from an ng-packagr build target. */
function inlineScss(dir: string) {
  const project = join(dir, 'packages/p/project.json');
  const p = JSON.parse(readFileSync(project, 'utf8')) as {
    targets: Record<
      string,
      { executor?: string; options: Record<string, unknown> }
    >;
  };
  p.targets['ngbuild'] = {
    executor: '@angular/build:ng-packagr',
    options: {
      project: 'packages/p/ng-package.json',
      tsConfig: 'packages/p/tsconfig.lib.json',
    },
  };
  for (const t of ['test', 'plain'])
    p.targets[t]!.options['buildTarget'] = 'p:ngbuild';
  writeFileSync(project, json(p));
  const ng = join(dir, 'packages/p/ng-package.json');
  writeFileSync(
    ng,
    json({
      ...JSON.parse(readFileSync(ng, 'utf8')),
      inlineStyleLanguage: 'scss',
    }),
  );
}

describe(
  'an inline style that pulls in another style file',
  { timeout: 600_000 },
  () => {
    it('the spec file that loads it runs every time; the pulled-in file edited so that a test fails: the run equals a full run', () => {
      const dir = workspace({
        'theme.scss': '$c: red;\n',
        's.ts':
          "import { Component } from '@angular/core';\n@Component({\n  selector: 'x-s',\n  template: '<span>s</span>',\n  styles: ['@use \"./theme\" as t; :host { color: t.$c; display: block; }'],\n})\nexport class S {}\n",
        's.spec.ts':
          "import { TestBed } from '@angular/core/testing';\nimport { S } from './s';\nit('styled', () => {\n  TestBed.createComponent(S).detectChanges();\n  const css = [...document.querySelectorAll('style')].map((s) => s.textContent).join('\\n');\n  expect(css).toMatch(/color:\\s*red/);\n});\n",
        'other.spec.ts': "it('other', () => {\n  expect(1).toBe(1);\n});\n",
      });
      inlineScss(dir);
      expect(run(dir, 'plain').tests).toEqual({
        styled: 'passed',
        other: 'passed',
      });
      expect(run(dir).code).toBe(0);
      expect(run(dir).cached).toEqual(['other']);
      edit(dir, 'packages/p/src/theme.scss', 'red', 'blue');
      const { tool, full } = both(dir);
      expect(full.code).toBe(1);
      expect(full.tests['styled']).toMatch(/^failed/);
      expect(tool.code).toBe(full.code);
      expect(tool.tests).toEqual(full.tests);
    });
  },
);
