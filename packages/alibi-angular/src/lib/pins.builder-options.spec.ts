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
import { basename, dirname, join, relative, resolve } from 'node:path';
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
  const dir = realpathSync(
    mkdtempSync(join(tmpdir(), 'alibi-builder-options-')),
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

/** The parts of the project's current environment key, by name. */
function keyParts(dir: string): Record<string, string> {
  const envs = stored(dir).find(([p]) => p.startsWith('envs/'))?.[1] as
    | { current?: { parts?: [string, string][] } }
    | undefined;
  return Object.fromEntries(envs?.current?.parts ?? []);
}

const SETUP = {
  'x.setup.ts':
    "(globalThis as Record<string, unknown>)['word'] = 'ok';\nexport {};\n",
  'a.spec.ts':
    "it('a reads', () => {\n  expect((globalThis as Record<string, unknown>)['word']).toBe('ok');\n});\n",
  'b.spec.ts': "it('b', () => {\n  expect(1).toBe(1);\n});\n",
};

describe(
  'a setup file named only on the command line',
  { timeout: 600_000 },
  () => {
    const args = ['--setup-files=packages/p/src/x.setup.ts'];

    it('the second run takes every test from the store; the file edited so that a test fails: the run equals a full run', () => {
      const dir = workspace(SETUP, { extra: including('x.setup.ts') });
      expect(run(dir, 'test', {}, args).code).toBe(0);
      const second = run(dir, 'test', {}, args);
      expect(second.code).toBe(0);
      expect(second.cached).toEqual(['a reads', 'b']);
      expect(second.built).toBe(false);
      edit(dir, 'packages/p/src/x.setup.ts', "'ok'", "'no'");
      const { tool, full } = both(dir, {}, args);
      expect(full.code).toBe(1);
      expect(full.tests['a reads']).toMatch(/^failed/);
      expect(tool.code).toBe(full.code);
      expect(tool.tests).toEqual(full.tests);
    });

    it('when the decision before the build fails, the run still keys the option it was given', () => {
      const dir = workspace(SETUP, { extra: including('x.setup.ts') });
      expect(run(dir, 'test', {}, args).code).toBe(0);
      const [path, h] = stored(dir).find(([, v]) => v['id'] === 'handover\np')!;
      const text = JSON.parse(h['text'] as string) as Record<string, unknown>;
      text['envFiles'] = [42];
      writeFileSync(
        join(dir, 'node_modules/.cache/alibi', path),
        JSON.stringify({ ...h, text: JSON.stringify(text) }),
      );
      const second = run(dir, 'test', {}, args);
      expect(second.text).toContain('alibi: the build runs:');
      expect(second.code).toBe(0);
      expect(second.built).toBe(true);
      expect(
        Object.keys(keyParts(dir)).some((n) => n.endsWith('option setupFiles')),
      ).toBe(true);
    });
  },
);

const RENDER = (name: string) =>
  `import { TestBed } from '@angular/core/testing';\nimport { C } from './c';\nimport { WORD } from './token';\nit('${name} renders', () => {\n  const f = TestBed.createComponent(C);\n  f.detectChanges();\n  expect(f.nativeElement.textContent.trim()).toBe('one');\n});\nit('${name} word', () => {\n  expect(TestBed.inject(WORD)).toBe('ok');\n});\n`;

const PROVIDING = (word: string) =>
  `import { WORD } from './token';\nexport default [{ provide: WORD, useValue: '${word}' }];\n`;

const TESTBED = {
  'token.ts':
    "import { InjectionToken } from '@angular/core';\nexport const WORD = new InjectionToken<string>('word', { factory: () => 'ok' });\n",
  'c.ts':
    "import { Component } from '@angular/core';\n@Component({ selector: 'x-c', template: '<b>one</b>' })\nexport class C {}\n",
  'a.spec.ts': RENDER('a'),
  'b.spec.ts': RENDER('b'),
  'providers.ts': PROVIDING('ok'),
  'other.ts': PROVIDING('ok'),
};

const NAMES = ['a renders', 'a word', 'b renders', 'b word'];

describe(
  'a providers file named on the command line',
  { timeout: 600_000 },
  () => {
    const args = ['--providers-file=packages/p/src/other.ts'];

    it('the project names none: the second run takes every test from the store; its value edited so that a test fails: the run equals a full run', () => {
      const dir = workspace(TESTBED, {
        extra: including('providers.ts', 'other.ts'),
      });
      expect(run(dir, 'test', {}, args).code).toBe(0);
      const second = run(dir, 'test', {}, args);
      expect(second.code).toBe(0);
      expect(second.cached).toEqual(NAMES);
      expect(second.built).toBe(false);
      edit(dir, 'packages/p/src/other.ts', "useValue: 'ok'", "useValue: 'no'");
      const { tool, full } = both(dir, {}, args);
      expect(full.code).toBe(1);
      expect(full.tests['a word']).toMatch(/^failed/);
      expect(tool.code).toBe(full.code);
      expect(tool.tests).toEqual(full.tests);
    });

    it("the project names another: an edit of the project's one changes nothing, an edit of the command line's one is seen", () => {
      const dir = workspace(TESTBED, {
        options: { providersFile: 'packages/p/src/providers.ts' },
        extra: including('providers.ts', 'other.ts'),
      });
      expect(run(dir, 'test', {}, args).code).toBe(0);
      expect(run(dir, 'test', {}, args).cached).toEqual(NAMES);
      edit(
        dir,
        'packages/p/src/providers.ts',
        "useValue: 'ok'",
        "useValue: 'no'",
      );
      const third = both(dir, {}, args);
      expect(third.full.code).toBe(0);
      expect(third.tool.code).toBe(0);
      expect(third.tool.built).toBe(false);
      expect(third.tool.cached).toEqual(NAMES);
      expect(third.tool.tests).toEqual(third.full.tests);
      edit(dir, 'packages/p/src/other.ts', "useValue: 'ok'", "useValue: 'no'");
      const { tool, full } = both(dir, {}, args);
      expect(full.code).toBe(1);
      expect(full.tests['a word']).toMatch(/^failed/);
      expect(tool.code).toBe(full.code);
      expect(tool.tests).toEqual(full.tests);
    });
  },
);

describe(
  'a second tsconfig named on the command line',
  { timeout: 600_000 },
  () => {
    it('a run with it after runs without it: the run equals a full run', () => {
      const dir = workspace(
        {
          'fields.spec.ts':
            "class C {\n  x?: number;\n}\nit('own field', () => {\n  expect(Object.hasOwn(new C(), 'x')).toBe(true);\n});\n",
          'b.spec.ts': "it('b', () => {\n  expect(1).toBe(1);\n});\n",
        },
        {
          extra: {
            'packages/p/tsconfig.loose.json': json({
              extends: './tsconfig.spec.json',
              compilerOptions: { useDefineForClassFields: false },
            }),
          },
        },
      );
      expect(run(dir).code).toBe(0);
      expect(run(dir).cached).toEqual(['b', 'own field']);
      const { tool, full } = both(dir, {}, [
        '--tsConfig=packages/p/tsconfig.loose.json',
      ]);
      expect(full.code).toBe(1);
      expect(full.tests['own field']).toMatch(/^failed/);
      expect(tool.code).toBe(full.code);
      expect(tool.tests).toEqual(full.tests);
    });
  },
);

describe(
  'a project whose options name its setup, providers and tsconfig files, with no option on the command line',
  { timeout: 600_000 },
  () => {
    it('the second run takes every test from the store', () => {
      const dir = workspace(
        {
          ...TESTBED,
          'x.setup.ts':
            "(globalThis as Record<string, unknown>)['word'] = 'ok';\nexport {};\n",
        },
        {
          options: {
            providersFile: 'packages/p/src/providers.ts',
            setupFiles: ['packages/p/src/x.setup.ts'],
            tsConfig: 'packages/p/tsconfig.spec.json',
          },
          extra: including('providers.ts', 'x.setup.ts'),
        },
      );
      expect(run(dir).code).toBe(0);
      const second = run(dir);
      expect(second.code).toBe(0);
      expect(second.cached).toEqual(NAMES);
      expect(second.built).toBe(false);
      const dump = process.env['ALIBI_KEY_DUMP'];
      if (dump !== undefined)
        writeFileSync(
          dump,
          json({
            parts: keyParts(dir),
            programs: stored(dir)
              .filter(([, v]) => 'tree' in v)
              .map(([, v]) => {
                const r = v['record'] as {
                  programs?: unknown;
                  facts?: Record<string, unknown>;
                };
                return [v['spec'], r.programs, r.facts?.['load']];
              }),
          }),
        );
    });
  },
);

/** Adds a second build target `alt` to the project, run by `executor`, whose package file is `ng-package.alt.json`. */
function altBuild(dir: string, executor: string, ngPackage: object = {}) {
  const project = join(dir, 'packages/p/project.json');
  const p = JSON.parse(readFileSync(project, 'utf8')) as {
    targets: Record<string, unknown>;
  };
  p.targets['alt'] = {
    executor,
    options: {
      project: 'packages/p/ng-package.alt.json',
      tsConfig: 'packages/p/tsconfig.lib.json',
    },
  };
  writeFileSync(project, json(p));
  write(dir, {
    'packages/p/ng-package.alt.json': json({
      dest: '../../dist/packages/p',
      lib: { entryFile: 'src/index.ts' },
      ...ngPackage,
    }),
  });
}

/** The add-on's key parts that differ between two keys, a file part by the file's name. */
const movedParts = (a: Record<string, string>, b: Record<string, string>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((n) => n.startsWith('addon angular') && a[n] !== b[n])
    .map((n) =>
      n.startsWith('addon angular file ')
        ? `file ${basename(n.slice('addon angular file '.length))}`
        : n,
    )
    .sort();

const STYLED = {
  's.ts':
    "import { Component } from '@angular/core';\n@Component({\n  selector: 'x-s',\n  template: '<span>s</span>',\n  styles: ['$c: red; :host { color: $c; display: block; }'],\n})\nexport class S {}\n",
  's.spec.ts':
    "import { TestBed } from '@angular/core/testing';\nimport { S } from './s';\nit('styled', () => {\n  TestBed.createComponent(S).detectChanges();\n  const css = [...document.querySelectorAll('style')].map((s) => s.textContent).join('\\n');\n  expect(css).toMatch(/color:\\s*red/);\n});\n",
  'b.spec.ts': "it('b', () => {\n  expect(1).toBe(1);\n});\n",
};

describe(
  'a build target named only on the command line',
  { timeout: 600_000 },
  () => {
    const args = ['--buildTarget=p:alt'];

    it('its executor changed: the key moves', () => {
      const dir = workspace({ 'b.spec.ts': SETUP['b.spec.ts'] });
      altBuild(dir, '@nx/angular:package');
      expect(run(dir, 'test', {}, args).code).toBe(0);
      const before = keyParts(dir);
      edit(
        dir,
        'packages/p/project.json',
        '"executor": "@nx/angular:package",\n      "options": {\n        "project": "packages/p/ng-package.alt.json"',
        '"executor": "@angular/build:ng-packagr",\n      "options": {\n        "project": "packages/p/ng-package.alt.json"',
      );
      expect(run(dir, 'test', {}, args).code).toBe(0);
      expect(movedParts(before, keyParts(dir))).toEqual(['file project.json']);
    });

    it('an option nx.json lays under it changed: the key moves', () => {
      const dir = workspace({ 'b.spec.ts': SETUP['b.spec.ts'] });
      altBuild(dir, '@angular/build:ng-packagr');
      const nx = join(dir, 'nx.json');
      const defaults = (poll: number) => {
        const j = JSON.parse(readFileSync(nx, 'utf8')) as {
          targetDefaults: Record<string, unknown>;
        };
        j.targetDefaults['@angular/build:ng-packagr'] = { options: { poll } };
        writeFileSync(nx, json(j));
      };
      defaults(1000);
      expect(run(dir, 'test', {}, args).code).toBe(0);
      const before = keyParts(dir);
      defaults(2000);
      expect(run(dir, 'test', {}, args).code).toBe(0);
      expect(movedParts(before, keyParts(dir))).toEqual(['file nx.json']);
    });

    it('its package file changed what an inline style is written in: the run equals a full run', () => {
      const dir = workspace(STYLED);
      altBuild(dir, '@angular/build:ng-packagr', {
        inlineStyleLanguage: 'scss',
      });
      expect(run(dir, 'test', {}, args).code).toBe(0);
      const second = run(dir, 'test', {}, args);
      expect(second.code).toBe(0);
      expect(second.cached).toEqual(['b', 'styled']);
      edit(dir, 'packages/p/ng-package.alt.json', '"scss"', '"css"');
      const { tool, full } = both(dir, {}, args);
      expect(full.code).toBe(1);
      expect(tool.code).toBe(full.code);
      expect(tool.tests).toEqual(full.tests);
    });
  },
);
