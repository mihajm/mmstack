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
import type * as Step from './executor';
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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-builder-step-')));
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

/** The spec bundles of the last build, as the builder dumped them. */
function bundles(dir: string): string[] {
  const cache = join(dir, '.angular/cache');
  const out: string[] = [];
  for (const version of existsSync(cache) ? readdirSync(cache) : []) {
    for (const folder of ['unit-test', 'nx-angular-unit-test']) {
      const files = join(cache, version, 'p', folder, 'output-files');
      if (existsSync(files))
        out.push(
          ...readdirSync(files).filter(
            (f) => f.startsWith('spec-') && f.endsWith('.js'),
          ),
        );
    }
  }
  return out.sort();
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

const SLOW = {
  'slow.spec.ts':
    "it('slow', async () => {\n  await new Promise((r) => setTimeout(r, 400));\n  expect(1).toBe(1);\n});\n",
  'fast.spec.ts': "it('fast', () => {\n  expect(1).toBe(1);\n});\n",
};

const READS = {
  'vite loadEnv': [
    "import { loadEnv } from 'vite';\n",
    "loadEnv('test', process.cwd(), '')['MY_T']",
  ],
  'a spread': ['', "({ ...process.env })['MY_T']"],
  'Object.entries': [
    '',
    "Object.fromEntries(Object.entries(process.env))['MY_T']",
  ],
  'a loop over Object.keys': [
    '',
    "(() => { const o: Record<string, string | undefined> = {}; for (const k of Object.keys(process.env)) if (k.startsWith('MY_')) o[k] = process.env[k]; return o['MY_T']; })()",
  ],
} as const;

describe(
  'a runner config that reads a variable from a copy of the environment',
  { timeout: 600_000 },
  () => {
    it.each(Object.keys(READS) as (keyof typeof READS)[])(
      'through %s: the variable changed, the step builds and the run equals a full run',
      (shape) => {
        const [head, read] = READS[shape];
        const config = (plugin: boolean) =>
          `${head}${plugin ? PLUGIN : ''}const t = Number(${read} ?? 5000);\nexport default { ${plugin ? 'plugins: [alibi({ addons: [angular()] })], ' : ''}test: { testTimeout: t } };\n`;
        const dir = workspace(SLOW, {
          config: config(true),
          plain: config(false),
        });
        expect(run(dir).code).toBe(0);
        expect(run(dir).built).toBe(false);
        const { tool, full } = both(dir, { MY_T: '100' });
        expect(full.code).toBe(1);
        expect(full.tests['slow']).toMatch(
          /^failed: (?:TestTimeout)?Error: Test timed out in 100ms/,
        );
        expect(tool.built).toBe(true);
        expect(tool.code).toBe(full.code);
        expect(tool.tests).toEqual(full.tests);
        const longer = both(dir, { MY_T: '3000' });
        expect(longer.tool.built).toBe(true);
        expect(longer.tool.code).toBe(0);
        expect(longer.tool.tests).toEqual(longer.full.tests);
        expect(run(dir, 'test', { MY_T: '3000' }).built).toBe(false);
      },
    );

    it('a variable a terminal sets per session, which nothing reads by name: nothing is built; read by name, it is keyed', () => {
      const dir = workspace(SLOW);
      run(dir, 'test', { TERM_SESSION_ID: 'one', SHLVL: '1' });
      const other = run(dir, 'test', { TERM_SESSION_ID: 'two', SHLVL: '3' });
      expect(other.built).toBe(false);
      expect(other.cached).toEqual(['fast', 'slow']);
      const by = workspace(SLOW, {
        config: `${PLUGIN}export default { plugins: [alibi({ addons: [angular()] })], test: { testTimeout: process.env['TERM_SESSION_ID'] === 'two' ? 100 : 5000 } };\n`,
      });
      run(by, 'test', { TERM_SESSION_ID: 'one' });
      expect(run(by, 'test', { TERM_SESSION_ID: 'one' }).built).toBe(false);
      const read = run(by, 'test', { TERM_SESSION_ID: 'two' });
      expect(read.built).toBe(true);
      expect(read.code).toBe(1);
    });
  },
);

const ABC = {
  'a.spec.ts': "it('a', () => {\n  expect(1).toBe(1);\n});\n",
  'b.spec.ts': "it('b', () => {\n  expect(1).toBe(1);\n});\n",
  'c.spec.ts': "it('c', () => {\n  expect(1).toBe(2);\n});\n",
};

describe('an array option on the command line', { timeout: 600_000 }, () => {
  const dir = workspace(ABC);

  it.each([
    ['a comma list', ['--include=**/a.spec.ts,**/b.spec.ts']],
    ['a single value', ['--include=**/a.spec.ts']],
    ['the flag twice', ['--include=**/a.spec.ts', '--include=**/b.spec.ts']],
    ['a comma list of exclusions', ['--exclude=**/c.spec.ts,**/b.spec.ts']],
  ])(
    '%s becomes the array nx makes of it for the Angular executor',
    (_, args) => {
      run(dir);
      const { tool, full } = both(dir, {}, args);
      expect(Object.keys(full.tests).length).toBeGreaterThan(0);
      expect(tool.code).toBe(full.code);
      expect(tool.tests).toEqual(full.tests);
    },
  );
});

describe('options the Angular executor refuses', { timeout: 600_000 }, () => {
  it.each([
    [
      'a value of another type in the target',
      { outputFile: { json: 'report.json' } },
      [],
      "Property 'outputFile' does not match the schema.",
    ],
    [
      'an option the schema does not have, on the command line',
      {},
      ['--unknownThing=1'],
      "'unknownThing' is not found in schema",
    ],
  ])(
    '%s: the step fails as the plain target does, and reports nothing from the store',
    (_, options, args, said) => {
      const dir = workspace({ 'a.spec.ts': ABC['a.spec.ts'] });
      expect(run(dir).code).toBe(0);
      expect(run(dir).built).toBe(false);
      const project = join(dir, 'packages/p/project.json');
      const p = JSON.parse(readFileSync(project, 'utf8')) as {
        targets: Record<string, { options: Record<string, unknown> }>;
      };
      for (const t of ['test', 'plain'])
        Object.assign(p.targets[t]!.options, options);
      writeFileSync(project, json(p));
      const { tool, full } = both(dir, {}, args);
      expect(full.code).toBe(1);
      expect(full.text).toContain(said);
      expect(tool.code).toBe(1);
      expect(tool.text).toContain(said);
      expect(tool.built).toBe(false);
      expect(tool.tests).toEqual({});
      expect(tool.text).not.toContain('cached');
    },
  );
});

describe(
  'options that only say how results are reported',
  { timeout: 600_000 },
  () => {
    const dir = workspace(ABC);

    it.each([
      ['another output file', ['--outputFile=other.json'], 'other.json'],
      [
        'other reporters',
        ['--reporters=json', '--outputFile=report.json'],
        'report.json',
      ],
      ['the build progress shown', ['--progress=false'], 'report.json'],
      ['the build summary quiet', ['--quiet=false'], 'report.json'],
    ])(
      '%s: nothing is built, every test is reported from the store',
      (_, args, file) => {
        run(dir);
        run(dir);
        const r = run(dir, 'test', {}, args);
        expect(r.built).toBe(false);
        const report = JSON.parse(readFileSync(join(dir, file), 'utf8')) as {
          numTotalTests: number;
          numFailedTests: number;
        };
        expect([report.numTotalTests, report.numFailedTests]).toEqual([3, 1]);
        expect(r.code).toBe(1);
      },
    );
  },
);

const ORDER = {
  'z.ts': 'export const state = { n: 0 };\n',
  'x.ts': "import { state } from './z';\nstate.n = 1;\nexport const x = 1;\n",
  'y.ts':
    "import { state } from './z';\nexport const seen = state.n;\nexport function now() {\n  return state.n;\n}\n",
  'a.spec.ts':
    "import { x } from './x';\nimport { seen } from './y';\nit('a sees', () => {\n  expect(x + seen).toBe(1);\n});\n",
  'b.spec.ts':
    "import { now } from './y';\nit('b now', () => {\n  expect(now()).toBe(1);\n});\n",
  'c.spec.ts':
    "import { now } from './y';\nit('c now', () => {\n  expect(now()).toBe(1);\n});\n",
};

describe(
  'a module that writes another module while it loads, in a package that declares no side effects',
  { timeout: 600_000 },
  () => {
    it('the stated limit: the declaration is false, and a build of a part reports a result a full run does not', () => {
      const dir = workspace(ORDER, {
        pkg: { name: '@w/p', sideEffects: false },
      });
      run(dir);
      edit(dir, 'packages/p/src/a.spec.ts', 'toBe(1)', 'toBe(0 + 1)');
      const { tool, full } = both(dir);
      expect(full.tests['a sees']).toBe('passed');
      expect(tool.tests['a sees']).toMatch(/^failed: /);
    });

    it('its twin, the field removed from its package.json: the run reports what a full run reports', () => {
      const dir = workspace(ORDER);
      run(dir);
      edit(dir, 'packages/p/src/a.spec.ts', 'toBe(1)', 'toBe(0 + 1)');
      const { tool, full } = both(dir);
      expect(full.tests['a sees']).toBe('passed');
      expect(tool.tests).toEqual(full.tests);
      expect(tool.code).toBe(full.code);
    });
  },
);

describe(
  'an installed package that does not declare "sideEffects": false',
  { timeout: 600_000 },
  () => {
    it('a project that reaches one is not trusted: the build holds every spec file, and the run reports what a full run reports', () => {
      const dir = workspace(
        {
          'y.ts':
            "import { state } from '@fake/z';\nexport const seen = state.n;\nexport function now() {\n  return state.n;\n}\n",
          'a.spec.ts':
            "import { x } from '@fake/x';\nimport { seen } from './y';\nit('a sees', () => {\n  expect(x + seen).toBe(1);\n});\n",
          'b.spec.ts': ORDER['b.spec.ts'],
          'c.spec.ts': ORDER['c.spec.ts'],
        },
        {
          pkg: { name: '@w/p', sideEffects: false },
          options: { dumpVirtualFiles: true },
        },
      );
      mkdirSync(join(dir, 'node_modules/@fake'));
      write(join(dir, 'node_modules/@fake'), {
        'z/package.json': json({
          name: '@fake/z',
          version: '1.0.0',
          type: 'module',
          main: 'index.js',
          sideEffects: false,
        }),
        'z/index.js': 'export const state = { n: 0 };\n',
        'z/index.d.ts': 'export declare const state: { n: number };\n',
        'x/package.json': json({
          name: '@fake/x',
          version: '1.0.0',
          type: 'module',
          main: 'index.js',
        }),
        'x/index.js':
          "import { state } from '@fake/z';\nstate.n = 1;\nexport const x = 1;\n",
        'x/index.d.ts': 'export declare const x: number;\n',
      });
      run(dir);
      edit(dir, 'packages/p/src/a.spec.ts', 'toBe(1)', 'toBe(0 + 1)');
      const tool = run(dir);
      expect(bundles(dir)).toEqual(['spec-a.js', 'spec-b.js', 'spec-c.js']);
      const full = run(dir, 'plain');
      expect(full.tests['a sees']).toBe('passed');
      expect(tool.tests).toEqual(full.tests);
      expect(tool.code).toBe(full.code);
    });
  },
);

const spec = (name: string, pass: boolean) =>
  `it('${name}', () => {\n  expect(1).toBe(${pass ? 1 : 2});\n});\n`;

/** Every record file of the workspace's store, with its parsed content. */
function records(
  dir: string,
): [string, { tree?: { id?: string; tasks?: { name?: string }[] } }][] {
  const out: [string, never][] = [];
  const walk = (at: string) => {
    for (const name of existsSync(at)
      ? readdirSync(at, { withFileTypes: true })
      : []) {
      const path = join(at, name.name);
      if (name.isDirectory()) walk(path);
      else if (name.name.endsWith('.json')) {
        const v = JSON.parse(readFileSync(path, 'utf8')) as never;
        if (typeof v === 'object' && v !== null && 'tree' in v)
          out.push([path, v]);
      }
    }
  };
  walk(join(dir, 'node_modules/.cache/alibi'));
  return out;
}

describe(
  'spec files under folders whose names hold glob characters',
  { timeout: 600_000 },
  () => {
    it('a spec file with a function the build drops because nothing calls it: the second run takes every test from the store', () => {
      const dir = workspace({
        'a.spec.ts':
          "function unused(): number {\n  return 1;\n}\ntype Unused = ReturnType<typeof unused>;\nit('a', () => {\n  const n: Unused = 1;\n  expect(n).toBe(1);\n});\n",
        'b.spec.ts': "it('b', () => {\n  expect(1).toBe(1);\n});\n",
      });
      const first = run(dir);
      expect(first.code, first.text).toBe(0);
      const second = run(dir);
      expect(second.text).not.toContain('steps aside');
      expect(second.built, second.text).toBe(false);
      expect(second.cached).toEqual(['a', 'b']);
    });

    it('folders the build keeps records for: nothing changed, nothing is built and every test is reported, the stored failure included', () => {
      const dir = workspace({
        '@a/d.spec.ts': spec('d', true),
        'a+b/e.spec.ts': spec('e', true),
        's*/j.spec.ts': spec('j', false),
        'sx/k.spec.ts': spec('k', true),
      });
      const first = run(dir);
      expect(first.code).toBe(1);
      const second = run(dir);
      expect(second.built).toBe(false);
      expect(second.cached).toEqual(['d', 'e', 'j', 'k']);
      expect(second.tests).toEqual(first.tests);
      expect(second.code).toBe(first.code);
    });

    const escaped = {
      '[id]': 'id',
      '(group)': 'group',
      '{a}': 'brace',
      '!n': 'bang',
      'a b': 'space',
      'p%c': 'percent',
      'a%5Bb': 'escaped',
      é: 'accent',
    };
    const names = Object.values(escaped).sort();

    function escapedRun() {
      const dir = workspace(
        Object.fromEntries(
          Object.entries(escaped).map(([f, n]) => [
            `${f}/x.spec.ts`,
            spec(n, n !== 'id'),
          ]),
        ),
      );
      return { dir, first: run(dir) };
    }

    it('folders whose names the bundle map escapes, a literal % and a name that only looks escaped among them: each file is stored under its own path', () => {
      const { dir, first } = escapedRun();
      expect(first.code).toBe(1);
      expect(first.text).not.toContain('nothing is kept for');
      expect(Object.keys(first.tests).sort()).toEqual(names);
      const kept = records(dir).map(([, v]) => [
        v.tree?.tasks?.[0]?.name,
        (v as { record?: { modules?: string[] } }).record?.modules,
      ]);
      expect(Object.fromEntries(kept)).toEqual(
        Object.fromEntries(
          Object.entries(escaped).map(([f, n]) => [n, [`src/${f}/x.spec.ts`]]),
        ),
      );
    });

    // vite's module runner reads the map's escaped sources as plain paths, so vitest gives these tests no location.
    it.fails('those folders, a second run: nothing is built and every test is reported from the store, the stored failure included', () => {
      const { dir, first } = escapedRun();
      expect(first.code).toBe(1);
      const second = run(dir);
      expect(second.built, second.text).toBe(false);
      expect(second.cached).toEqual(names);
      expect(second.tests).toEqual(first.tests);
      expect(second.code).toBe(first.code);
    });
  },
);

describe(
  'a stored file the report cannot rebuild',
  { timeout: 600_000 },
  () => {
    it('the step builds, says so once, and the run reports what the first run did', () => {
      const dir = workspace({
        'a.spec.ts': spec('a', true),
        'b.spec.ts': spec('b', false),
      });
      const first = run(dir);
      expect(first.code).toBe(1);
      expect(run(dir).built).toBe(false);
      const kept = records(dir).filter(([, v]) =>
        v.tree?.tasks?.some((t) => t.name === 'b'),
      );
      expect(kept).toHaveLength(1);
      const [path, v] = kept[0]!;
      writeFileSync(
        path,
        `${JSON.stringify({ ...v, tree: { ...v.tree, id: 'another' } })}\n`,
      );
      const second = run(dir);
      expect(second.code).toBe(first.code);
      expect(second.built).toBe(true);
      expect(
        second.text.split(
          "couldn't report a spec file from the store, so the build runs",
        ),
      ).toHaveLength(2);
      expect(second.tests).toEqual(first.tests);
      expect(second.code).toBe(first.code);
    });
  },
);

describe(
  'the report of the step before the build',
  { timeout: 600_000 },
  () => {
    async function stored() {
      const dir = workspace({
        'plain/fine.spec.ts': spec('fine', true),
        'plain/broken.spec.ts': spec('broken', false),
      });
      expect(run(dir).code).toBe(1);
      const step = (await import(
        join(dir, 'alibi-angular/lib/executor.ts')
      )) as typeof Step;
      const project = JSON.parse(
        readFileSync(join(dir, 'packages/p/project.json'), 'utf8'),
      ) as {
        targets: { test: { options: Record<string, unknown> } };
      };
      const got = await step.before(
        step.withDefaults(
          { ...project.targets.test.options, watch: false },
          dir,
        ),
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
      if (got.kind !== 'report')
        throw new Error(`the step decided ${got.kind}`);
      const broken = got.files.find((f) =>
        f.moduleId.endsWith('broken.spec.ts'),
      )!;
      const report = (files: typeof got.files) =>
        step.report(
          { ...got, files },
          { reporters: ['default'] },
          join(dir, 'packages/p'),
        );
      const as = (
        f: typeof broken,
        moduleId: string,
        id: string,
      ): typeof broken => ({
        ...f,
        moduleId,
        entry: { ...f.entry, tree: { ...(f.entry.tree as object), id } },
      });
      const others = got.files.filter((f) => f !== broken);
      return { dir, got, broken, others, report, as };
    }

    async function taskIds(dir: string): Promise<Map<string, string>> {
      const { createVitest } = await import('vitest/node');
      const v = await createVitest(
        'test',
        {
          root: dir,
          config: false,
          watch: false,
          name: 'p',
          include: ['**/*.spec.ts'],
          reporters: [],
        } as never,
        { server: { watch: null } } as never,
      );
      try {
        return new Map(
          (await v.globTestSpecifications()).map((s) => [s.moduleId, s.taskId]),
        );
      } finally {
        await v.close();
      }
    }

    it('a path given to vitest as a glob matches that file and no other', async () => {
      const { literal } = await import('./executor');
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-literal-')));
      const folders = [
        '[id]',
        'i',
        'd',
        '(group)',
        'group',
        '!n',
        'n',
        '{a,b}',
        'a',
        'b',
        's*',
        'sx',
        '@(y)',
        'y',
        '+(x)',
        'x',
        'q?',
        'qq',
        'a|b',
        'p%c',
        'a%5Bb',
        'a b',
        'é',
      ];
      for (const f of folders) write(dir, { [`${f}/one.spec.ts`]: '' });
      const { createVitest } = await import('vitest/node');
      for (const f of folders) {
        const file = join(dir, f, 'one.spec.ts');
        const v = await createVitest(
          'test',
          {
            root: dir,
            config: false,
            watch: false,
            include: [literal(dir, file)],
            reporters: [],
          } as never,
          { server: { watch: null } } as never,
        );
        try {
          expect(
            (await v.globTestSpecifications()).map((s) => s.moduleId),
            f,
          ).toEqual([file]);
        } finally {
          await v.close();
        }
      }
    });

    it('a stored failure in a folder whose name a glob reads as a pattern is reported as a failure', async () => {
      const { dir, got, broken, others, report, as } = await stored();
      for (const folder of ['!n', '[id]', '(group)', 'p%c']) {
        const moved = join(dir, folder, 'broken.spec.ts');
        mkdirSync(dirname(moved), { recursive: true });
        copyFileSync(broken.moduleId, moved);
        const id = (await taskIds(dir)).get(moved)!;
        expect(id, folder).toBeDefined();
        expect(
          await report([...others, as(broken, moved, id)]),
          folder,
        ).toEqual({ kind: 'failed' });
      }
      expect(await report(got.files)).toEqual({ kind: 'failed' });
    });

    it('a stored failure whose record vitest gives another id is not answered as a pass: nothing is reported', async () => {
      const { got, broken, others, report, as } = await stored();
      expect(
        await report([...others, as(broken, broken.moduleId, 'another')]),
      ).toEqual({
        kind: 'cannot',
        files: 1,
      });
      expect(await report(got.files)).toEqual({ kind: 'failed' });
    });
  },
);
