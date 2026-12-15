import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import type { Plugin } from 'vite';
import { createVitest } from 'vitest/node';
import type { InlineConfig, JsonTestResults, Vitest } from 'vitest/node';
import { alibi } from './plugin';
import { Session, WORDS } from './run';
import { Store, storeDir } from './store';
import { otherWords } from './words';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');
const PLUGIN = resolve(import.meta.dirname, 'plugin.ts');

type Files = Record<string, string>;

function write(dir: string, files: Files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** The run log of a project, beside its workspace: a write inside it would touch every read of a folder above. */
const logs = new Map<string, string>();

/** A workspace in a fresh folder with a real `node_modules` of links; the project at `at` below it. */
function workspace(files: Files, at = ''): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-loads-')));
  mkdirSync(join(root, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(root, 'node_modules', name));
  write(root, { 'package.json': '{ "type": "module" }\n' });
  if (at !== '')
    write(root, {
      'pnpm-workspace.yaml': `packages:\n  - ${at}\n`,
      [`${at}/package.json`]: '{ "type": "module" }\n',
    });
  const dir = join(root, at);
  write(dir, files);
  logs.set(dir, `${root}.loads.txt`);
  return dir;
}

const edit = (dir: string, path: string, from: string, to: string) => {
  const text = readFileSync(join(dir, path), 'utf8');
  if (!text.includes(from)) throw new Error(`${path} holds no ${from}`);
  writeFileSync(join(dir, path), text.replace(from, to));
};

const LOG = [
  "import { appendFileSync } from 'node:fs';",
  "const log = (s: string) => appendFileSync(process.env['LOADS']!, `${s}\\n`);",
].join('\n');

const spec = (name: string, body: string, head = '') =>
  `${LOG}\n${head}\nimport { describe, expect, it } from 'vitest';\nlog('load ${name}');\n${body}\n`;

const t = (name: string, check = 'expect(1).toBe(1);', async = false) =>
  `it('${name}', ${async ? 'async ' : ''}() => { log('ran ${name}'); ${check} });`;

type Go = {
  plugin?: boolean;
  test?: InlineConfig;
  /** A config file of the project, relative to it; it reads `ALIBI_OFF` to leave the plugin out. */
  config?: string;
  before?: Plugin[];
  after?: Plugin[];
  vite?: Record<string, unknown>;
  /** Set in the main process for the run. */
  env?: Record<string, string>;
};

type Out = {
  code: number | string | undefined;
  out: string;
  loaded: string[];
  ran: string[];
  tests: Record<string, string>;
  totals: Record<string, number | boolean>;
  vitest: Vitest;
};

async function go(dir: string, o: Go = {}): Promise<Out> {
  let out = '';
  const sink = new Writable({
    write(chunk, _e, done) {
      out += String(chunk);
      done();
    },
  });
  const json = join(dir, '.r.json');
  const loads = logs.get(dir) ?? join(dir, '.loads.txt');
  writeFileSync(loads, '');
  rmSync(json, { force: true });
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  const off = o.plugin === false;
  if (off) process.env['ALIBI_OFF'] = '1';
  const env = Object.entries(o.env ?? {});
  for (const [k, value] of env) process.env[k] = value;
  const v = await createVitest(
    {
      root: dir,
      config: o.config === undefined ? false : join(dir, o.config),
      watch: false,
      reporters: ['json'],
      outputFile: { json },
    },
    {
      plugins: [
        ...(o.before ?? []),
        ...(off || o.config !== undefined ? [] : [alibi()]),
        ...(o.after ?? []),
      ],
      cacheDir: join(dir, '.vite'),
      logLevel: 'silent',
      ...o.vite,
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 2,
        env: { LOADS: loads },
        ...o.test,
      },
    },
    { stdout: sink, stderr: sink },
  );
  let code: Out['code'];
  try {
    await v.start([]);
  } finally {
    await v.close();
    code = process.exitCode;
    process.exitCode = exitCode;
    delete process.env['ALIBI_OFF'];
    for (const [k] of env) delete process.env[k];
  }
  const log = readFileSync(loads, 'utf8').split('\n').filter(Boolean);
  const tests: Record<string, string> = {};
  const totals: Record<string, number | boolean> = {};
  if (existsSync(json)) {
    const r = JSON.parse(readFileSync(json, 'utf8')) as JsonTestResults;
    for (const f of r.testResults) {
      const file = f.name.slice(dir.length + 1);
      tests[`${file} (file)`] = `${f.status} ${f.message.split('\n')[0]}`;
      for (const a of f.assertionResults)
        tests[`${file} > ${a.fullName}`] =
          `${a.status} ${(a.failureMessages ?? []).map((m) => m.split('\n')[0]).join(' | ')}`;
    }
    totals['tests'] = r.numTotalTests;
    totals['passed'] = r.numPassedTests;
    totals['failed'] = r.numFailedTests;
    totals['success'] = r.success;
  }
  return {
    code,
    out,
    loaded: [
      ...new Set(
        log.filter((l) => l.startsWith('load ')).map((l) => l.slice(5)),
      ),
    ].sort(),
    ran: log
      .filter((l) => l.startsWith('ran '))
      .map((l) => l.slice(4))
      .sort(),
    tests,
    totals,
    vitest: v,
  };
}

const view = (o: Out) => ({ code: o.code, totals: o.totals, tests: o.tests });

/** A run with the tool, then a plain run of the same files without it: states, messages, totals, exit code. */
async function both(dir: string, o: Go = {}): Promise<Out> {
  const tool = await go(dir, o);
  const plain = await go(dir, { ...o, plugin: false });
  expect(view(tool), tool.out).toEqual(view(plain));
  return tool;
}

/** Nothing changed since the last run: no spec file is loaded, and the report is a plain run's. */
async function still(dir: string, o: Go = {}) {
  const r = await both(dir, o);
  expect(r.loaded.filter((l) => !l.startsWith('lib'))).toEqual([]);
  expect(r.ran).toEqual([]);
}

/**
 * `path` edited from `from` to `to`, which a test sees, and back: each time exactly the spec files
 * `files` load, and with nothing changed after, none.
 */
async function round(
  dir: string,
  o: Go,
  path: string,
  from: string,
  to: string,
  files: string[],
) {
  edit(dir, path, from, to);
  expect((await both(dir, o)).loaded).toEqual(files);
  edit(dir, path, to, from);
  expect((await both(dir, o)).loaded).toEqual(files);
  await still(dir, o);
}

/** The tests a run ran, one that failed an assertion twice: such a failure runs once more in the second pass. */
const withPass = (r: Out, ran: string[]) =>
  [
    ...ran,
    ...ran.filter((name) =>
      Object.entries(r.tests).some(
        ([k, v]) =>
          k.endsWith(` > ${name}`) && v.startsWith('failed AssertionError'),
      ),
    ),
  ].sort();

/** `apply` changes what some tests see and `undo` puts it back: each time exactly the tests `ran` run. */
async function change(
  dir: string,
  o: Go,
  apply: () => void,
  undo: () => void,
  ran: string[],
) {
  apply();
  const applied = await both(dir, o);
  expect(applied.ran).toEqual(withPass(applied, ran));
  undo();
  const undone = await both(dir, o);
  expect(undone.ran).toEqual(withPass(undone, ran));
  await still(dir, o);
}

const configFile = (body: string, head = '') =>
  `import { alibi } from ${JSON.stringify(PLUGIN)};\n${head}\nexport default { plugins: process.env.ALIBI_OFF ? [] : [alibi()], ${body} };\n`;

describe(
  'imports resolved as the run resolves them',
  { timeout: 120_000 },
  () => {
    it('an alias and a tsconfig paths import, each edited behind it', async () => {
      const dir = workspace({
        'src/aliased/al.ts': 'export const al = 1;\n',
        'src/paths/p.ts': 'export const p = 1;\n',
        'tsconfig.json':
          '{ "compilerOptions": { "paths": { "@p/*": ["./src/paths/*"] } } }\n',
        'a.spec.ts': spec(
          'a',
          t('al', 'expect(al).toBe(1);'),
          "import { al } from '#al/al';",
        ),
        'p.spec.ts': spec(
          'p',
          t('p', 'expect(p).toBe(1);'),
          "import { p } from '@p/p';",
        ),
        'o.spec.ts': spec('o', t('o')),
      });
      const vite = {
        resolve: {
          alias: { '#al': join(dir, 'src/aliased') },
          tsconfigPaths: true,
        },
      };
      await both(dir, { vite });
      await still(dir, { vite });
      await round(dir, { vite }, 'src/aliased/al.ts', '= 1', '= 2', ['a']);
      await round(dir, { vite }, 'src/paths/p.ts', '= 1', '= 2', ['p']);
    });

    it('a package whose version and code change: its importers run; with the lockfile changed too, everything runs, by the key', async () => {
      const pkg = (version: string, v: number): Files => ({
        'node_modules/hand/package.json': `{ "name": "hand", "version": "${version}", "type": "module", "main": "index.js" }\n`,
        'node_modules/hand/index.js': `export const v = ${v};\n`,
      });
      const lock = (version: string): Files => ({
        'pnpm-lock.yaml': `lockfileVersion: '9.0'\nhand: ${version}\n`,
      });
      const dir = workspace({
        ...pkg('1.0.0', 1),
        ...lock('1.0.0'),
        'h.spec.ts': spec(
          'h',
          t('h', 'expect(v).toBe(1);'),
          "import { v } from 'hand';",
        ),
        'o.spec.ts': spec('o', t('o')),
      });
      await both(dir);
      await still(dir);
      write(dir, pkg('1.0.1', 2));
      expect((await both(dir)).ran).toEqual(['h', 'h']);
      write(dir, pkg('1.0.2', 1));
      expect((await both(dir)).ran).toEqual(['h']);
      await still(dir);
      write(dir, { ...pkg('1.0.3', 2), ...lock('1.0.3') });
      expect((await both(dir)).ran).toEqual(['h', 'h', 'o']);
      write(dir, { ...pkg('1.0.4', 1), ...lock('1.0.4') });
      expect((await both(dir)).ran).toEqual(['h', 'o']);
      await still(dir);
    });

    it('a JSON import and a ?raw import, each edited', async () => {
      const dir = workspace({
        'data.json': '{ "v": 1 }\n',
        't.txt': 'one',
        'j.spec.ts': spec(
          'j',
          t('j', 'expect(data.v).toBe(1);'),
          "import data from './data.json';",
        ),
        'r.spec.ts': spec(
          'r',
          t('r', "expect(raw).toBe('one');"),
          "import raw from './t.txt?raw';",
        ),
        'o.spec.ts': spec('o', t('o')),
      });
      await both(dir);
      await still(dir);
      await round(dir, {}, 'data.json', '1', '2', ['j']);
      await round(dir, {}, 't.txt', 'one', 'two', ['r']);
    });

    it('a file added that changes what an import resolves to: x.js beside x.ts, y.json where ./y was missing', async () => {
      const dir = workspace({
        'x.ts': 'export const x = 1;\n',
        'x.spec.ts': spec(
          'x',
          t('x', 'expect(x).toBe(1);'),
          "import { x } from './x';",
        ),
        'y.spec.ts': spec(
          'y',
          t(
            'y',
            "expect(await import('./y').then((m) => 'found', () => 'none')).toBe('none');",
            true,
          ),
        ),
        'o.spec.ts': spec('o', t('o')),
      });
      await both(dir);
      await still(dir);
      write(dir, { 'x.js': 'export const x = 2;\n' });
      expect((await both(dir)).loaded).toEqual(['x']);
      write(dir, { 'x.js': 'export const x = 1;\n' });
      expect((await both(dir)).loaded).toEqual(['x']);
      await still(dir);
      write(dir, { 'y.json': '{ "y": 1 }\n' });
      expect((await both(dir)).loaded).toEqual(['y']);
      rmSync(join(dir, 'y.json'));
      expect((await both(dir)).loaded).toEqual(['y']);
      await still(dir);
    });

    it('a sibling source file outside the project root, behind an alias, edited', async () => {
      const dir = workspace(
        {
          's.spec.ts': spec(
            's',
            t('s', 'expect(s).toBe(1);'),
            "import { s } from '#s/s';",
          ),
          'o.spec.ts': spec('o', t('o')),
        },
        'proj',
      );
      const shared = join(dir, '..', 'shared');
      write(shared, { 's.ts': 'export const s = 1;\n' });
      const vite = { resolve: { alias: { '#s': shared } } };
      await both(dir, { vite });
      await still(dir, { vite });
      edit(shared, 's.ts', '= 1', '= 2');
      expect((await both(dir, { vite })).loaded).toEqual(['s']);
      edit(shared, 's.ts', '= 2', '= 1');
      expect((await both(dir, { vite })).loaded).toEqual(['s']);
      await still(dir, { vite });
    });
  },
);

const FS =
  "import { existsSync, promises, readdirSync, readFileSync, writeFileSync } from 'node:fs';\nconst at = (p: string) => `${import.meta.dirname}/${p}`;";

describe('files a test reads from disk', { timeout: 120_000 }, () => {
  it('read with readFileSync and fs.promises, a folder listed, a file checked: edited, added, removed; exactly the tests that read it run', async () => {
    const dir = workspace({
      'data/a.txt': 'a',
      'data/b.txt': 'b',
      'data/dir/one.txt': '1',
      'r.spec.ts': spec(
        'r',
        [
          t(
            'sync',
            "expect(readFileSync(at('data/a.txt'), 'utf8')).toBe('a');",
          ),
          t(
            'promise',
            "expect(await promises.readFile(at('data/b.txt'), 'utf8')).toBe('b');",
            true,
          ),
          t(
            'list',
            "expect(readdirSync(at('data/dir'))).toEqual(['one.txt']);",
          ),
          t('exists', "expect(existsSync(at('data/maybe.txt'))).toBe(false);"),
          t('none'),
        ].join('\n'),
        FS,
      ),
    });
    await both(dir);
    await still(dir);
    const put = (p: string, text: string) => () => write(dir, { [p]: text });
    const gone = (p: string) => () => rmSync(join(dir, p));
    await change(dir, {}, put('data/a.txt', 'A'), put('data/a.txt', 'a'), [
      'sync',
    ]);
    await change(dir, {}, put('data/b.txt', 'B'), put('data/b.txt', 'b'), [
      'promise',
    ]);
    await change(
      dir,
      {},
      put('data/dir/two.txt', '2'),
      gone('data/dir/two.txt'),
      ['list'],
    );
    await change(dir, {}, put('data/maybe.txt', 'm'), gone('data/maybe.txt'), [
      'exists',
    ]);
    await change(dir, {}, gone('data/a.txt'), put('data/a.txt', 'a'), ['sync']);
  });

  it("a .snap edited by hand runs the file's tests; a file snapshot edited runs its test", async () => {
    const dir = workspace({
      's.spec.ts': spec(
        's',
        [t('snap', "expect('value').toMatchSnapshot();"), t('beside')].join(
          '\n',
        ),
      ),
      'f.spec.ts': spec(
        'f',
        [
          t(
            'fsnap',
            "await expect('file value').toMatchFileSnapshot('./snaps/one.txt');",
            true,
          ),
          t('other'),
        ].join('\n'),
      ),
    });
    await both(dir);
    await both(dir);
    await still(dir);
    const snap = '__snapshots__/s.spec.ts.snap';
    await change(
      dir,
      {},
      () => edit(dir, snap, '"value"', '"changed"'),
      () => edit(dir, snap, '"changed"', '"value"'),
      ['beside', 'snap'],
    );
    await change(
      dir,
      {},
      () => edit(dir, 'snaps/one.txt', 'file value', 'other value'),
      () => edit(dir, 'snaps/one.txt', 'other value', 'file value'),
      ['fsnap'],
    );
  });

  it('a test that writes a file and reads it back is never reused, and reports right', async () => {
    const dir = workspace({
      'w.spec.ts': spec(
        'w',
        [
          t(
            'wr',
            "writeFileSync(at('data/w.txt'), 'w'); expect(readFileSync(at('data/w.txt'), 'utf8')).toBe('w');",
          ),
          t('plain'),
        ].join('\n'),
        `${FS}\nimport { mkdirSync } from 'node:fs';\nmkdirSync(at('data'), { recursive: true });`,
      ),
    });
    for (let i = 0; i < 3; i++) {
      const r = await both(dir);
      expect(r.loaded).toEqual(['w']);
      expect(r.ran).toContain('wr');
    }
  });

  it('a project in a folder below its workspace root: a test that writes under the project and reads nothing of it is reused', async () => {
    const dir = workspace(
      {
        'w.spec.ts': spec(
          'w',
          [
            t('wr', "writeFileSync(at('out/w.txt'), 'w');"),
            t(
              'pkg',
              "expect(createRequire(import.meta.url).resolve('tslib')).toContain('tslib');",
            ),
          ].join('\n'),
          `${FS}\nimport { mkdirSync } from 'node:fs';\nimport { createRequire } from 'node:module';\nmkdirSync(at('out'), { recursive: true });\nexistsSync(import.meta.dirname);`,
        ),
      },
      'pkg',
    );
    expect((await both(dir)).loaded).toEqual(['w']);
    await still(dir);
  });
});

/** Two spec files; `body` reads what the change is about, `o.spec.ts` reads nothing of it. */
const two = (body: string, head = ''): Files => ({
  'e.spec.ts': spec('e', t('e', body), head),
  'o.spec.ts': spec('o', t('o')),
});

const CLASS = [
  'let hit = false;',
  'class Base { set x(_v: number) { hit = true; } }',
  'class Sub extends Base { x = 1; }',
  'new Sub();',
].join('\n');

describe(
  'what a record is valid for: the environment key',
  { timeout: 120_000 },
  () => {
    const config = { config: 'vitest.config.mjs' };

    it('the config file edited, and a file it imports edited: everything runs', async () => {
      const dir = workspace({
        ...two(
          "expect(process.env['FROM_CONFIG']).toBe('a'); expect(process.env['FROM_IMPORT']).toBe('a');",
        ),
        'conf.mjs': "process.env.FROM_IMPORT = 'a';\n",
        'vitest.config.mjs': configFile(
          '',
          "import './conf.mjs';\nprocess.env.FROM_CONFIG = 'a';",
        ),
      });
      await both(dir, config);
      await still(dir, config);
      await round(
        dir,
        config,
        'vitest.config.mjs',
        "CONFIG = 'a'",
        "CONFIG = 'b'",
        ['e', 'o'],
      );
      await round(dir, config, 'conf.mjs', "'a'", "'b'", ['e', 'o']);
    });

    it('a tsconfig option that changes the output, and a tsconfig it extends, edited: everything runs', async () => {
      const dir = workspace({
        ...two('expect(hit).toBe(false);', CLASS),
        'tsconfig.json':
          '{ "extends": "./base.json", "compilerOptions": { "useDefineForClassFields": true } }\n',
        'base.json': '{ "compilerOptions": { "target": "es2022" } }\n',
      });
      await both(dir);
      await still(dir);
      await round(
        dir,
        {},
        'tsconfig.json',
        '"useDefineForClassFields": true',
        '"useDefineForClassFields": false',
        ['e', 'o'],
      );
      edit(
        dir,
        'tsconfig.json',
        ', "compilerOptions": { "useDefineForClassFields": true }',
        '',
      );
      write(dir, {
        'base.json':
          '{ "compilerOptions": { "useDefineForClassFields": true } }\n',
      });
      await both(dir);
      await still(dir);
      await round(dir, {}, 'base.json', 'true', 'false', ['e', 'o']);
    });

    it('a global setup and a file it imports, edited: everything runs', async () => {
      const dir = workspace({
        ...two(
          "expect(inject('k' as never)).toBe(1);",
          "import { inject } from 'vitest';",
        ),
        'gs.ts':
          "import { base } from './gk';\nexport default ({ provide }: { provide: (k: string, v: number) => void }) => { provide('k', base + 0); };\n",
        'gk.ts': 'export const base = 1;\n',
      });
      const o = { test: { globalSetup: ['./gs.ts'] } };
      await both(dir, o);
      await still(dir, o);
      await round(dir, o, 'gs.ts', 'base + 0', 'base + 1', ['e', 'o']);
      await round(dir, o, 'gk.ts', '= 1', '= 2', ['e', 'o']);
    });

    it('.env with a prefixed value edited, and define changed: everything runs', async () => {
      const dir = workspace({
        ...two(
          "expect(import.meta.env.VITE_X).toBe('a'); expect(__V__).toBe(1);",
          'declare const __V__: number;',
        ),
        '.env': 'VITE_X=a\n',
      });
      const at = (v: string) => ({ vite: { define: { __V__: v } } });
      await both(dir, at('1'));
      await still(dir, at('1'));
      await round(dir, at('1'), '.env', '=a', '=b', ['e', 'o']);
      expect((await both(dir, at('2'))).loaded).toEqual(['e', 'o']);
      expect((await both(dir, at('1'))).loaded).toEqual(['e', 'o']);
      await still(dir, at('1'));
    });
  },
);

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

const alibiLines = (o: Out) =>
  o.out.split('\n').filter((l) => l.startsWith('alibi'));

const PAIR = (): Files => ({
  'lib.ts': 'export const one = () => 1;\n',
  'a.spec.ts': spec(
    'a',
    t('a', 'expect(one()).toBe(1);'),
    "import { one } from './lib.ts';",
  ),
  'b.spec.ts': spec('b', t('b')),
});

/** A recording that says a worker carried modules over, handed to the session as the worker would. */
const carried = (): Plugin => ({
  name: 'carried',
  configureVitest({ vitest }) {
    const files = (
      Session.of(vitest) as unknown as { files: Map<string, object> }
    ).files;
    const set = files.set.bind(files);
    files.set = (k, r) => set(k, { ...r, modulesBefore: 1 });
  },
});

describe(
  'where the tool steps aside or does less',
  { timeout: 120_000 },
  () => {
    /** The condition's run is a plain run, says so once, and leaves the store as it was. */
    const aside = async (line: string, o: Go) => {
      const dir = workspace(PAIR());
      await both(dir);
      const before = stored(dir);
      expect(Object.keys(before).some((p) => p.includes('/records/'))).toBe(
        true,
      );
      const r = await both(dir, o);
      expect(alibiLines(r)).toEqual([line]);
      expect(r.loaded).toEqual(['a', 'b']);
      expect(stored(dir)).toEqual(before);
    };
    const project = (why: string) => WORDS.skipped('', why);
    const run = (why: string) => WORDS.aside(why);

    it('the vm pools', async () => {
      await aside(project(WORDS.vm('')), { test: { pool: 'vmThreads' } });
      await aside(project(WORDS.vm('')), { test: { pool: 'vmForks' } });
    });

    it('node started with --pending-deprecation or --throw-deprecation, in the workers or the main process', async () => {
      await aside(project(WORDS.deprecation), {
        test: { execArgv: ['--pending-deprecation'] },
      });
      await aside(project(WORDS.deprecation), {
        test: { execArgv: ['--throw-deprecation'] },
      });
      await aside(run(WORDS.deprecation), {
        env: { NODE_OPTIONS: '--pending-deprecation' },
      });
    });

    it('the dependency optimizer on for the test environment', () =>
      aside(project(WORDS.optimizer('')), {
        test: { deps: { optimizer: { ssr: { enabled: true } } } },
      }));

    it("without vite's module runner", () =>
      aside(project(WORDS.moduleRunner('')), {
        test: { experimental: { viteModuleRunner: false } },
      }));

    it('a reason of one project leaves only that project out: the other one comes from the store', async () => {
      const dir = workspace({
        'lib.ts': 'export const one = () => 1;\n',
        'n/a.spec.ts': spec(
          'a',
          t('a', 'expect(one()).toBe(1);'),
          "import { one } from '../lib.ts';",
        ),
        'v/b.spec.ts': spec('b', t('b')),
      });
      const o: Go = {
        test: {
          include: [],
          projects: [
            { extends: true, test: { name: 'n', include: ['n/*.spec.ts'] } },
            {
              extends: true,
              test: { name: 'v', include: ['v/*.spec.ts'], pool: 'vmThreads' },
            },
          ],
        },
      };
      const first = await both(dir, o);
      expect(alibiLines(first)).toEqual([WORDS.skipped('v', WORDS.vm('v'))]);
      const second = await both(dir, o);
      expect(second.loaded).toEqual(['b']);
      expect(second.ran).toEqual(['b']);
      const store = new Store(storeDir(dir));
      expect(store.entry('v', 'v/b.spec.ts')).toBeUndefined();
      expect(store.entry('n', 'n/a.spec.ts')).toBeDefined();
      edit(dir, 'lib.ts', '=> 1', '=> 2');
      const third = await both(dir, o);
      expect([...new Set(third.ran)]).toEqual(['a', 'b']);
      expect(third.tests['n/a.spec.ts > a']).toMatch(/^failed/);
    });

    it('isolate off in the forks or threads pool: every file runs in full, nothing is kept, said once', async () => {
      for (const pool of ['forks', 'threads'] as const) {
        const dir = workspace(PAIR());
        const o = { test: { pool, isolate: false } };
        for (let i = 0; i < 2; i++) {
          const r = await both(dir, o);
          expect(r.loaded).toEqual(['a', 'b']);
          expect(alibiLines(r)).toEqual([WORDS.noIsolate('')]);
          expect(
            Object.keys(stored(dir)).filter((p) => p.includes('/records/')),
          ).toEqual([]);
        }
      }
    });

    it('sharing seen where isolate is on: nothing is kept, the run fails, the next runs with the cache off, the one after reuses again', async () => {
      const dir = workspace(PAIR());
      await both(dir);
      const before = stored(dir);
      edit(dir, 'lib.ts', '=> 1', '=> 0 + 1');
      const tripped = await go(dir, { after: [carried()] });
      expect(tripped.code).toBe(1);
      expect(tripped.out).toContain(WORDS.alarm);
      expect(tripped.loaded).toEqual(['a']);
      const store = new Store(storeDir(dir));
      expect(store.off()).toBe(true);
      const off = Object.keys(stored(dir));
      expect(off.filter((p) => !(p in before))).toEqual([
        join(storeDir(dir), 'off'),
      ]);
      const full = await both(dir);
      expect(full.loaded).toEqual(['a', 'b']);
      expect(alibiLines(full)).toEqual([WORDS.cacheOff]);
      expect(store.off()).toBe(false);
      await still(dir);
    });

    it('ALIBI_FRESH runs every test once and keeps what they give; the run after reuses again', async () => {
      const dir = workspace(PAIR());
      await both(dir);
      await still(dir);
      const was = process.env['ALIBI_FRESH'];
      process.env['ALIBI_FRESH'] = '1';
      try {
        const full = await both(dir);
        expect(full.loaded).toEqual(['a', 'b']);
        expect(alibiLines(full)).toEqual([]);
      } finally {
        if (was === undefined) delete process.env['ALIBI_FRESH'];
        else process.env['ALIBI_FRESH'] = was;
      }
      await still(dir);
    });
  },
);

const SELF_TEST = Symbol.for('@mmstack/alibi.selfTest');

describe('the reads recorder in the run', { timeout: 120_000 }, () => {
  it('a self-test that could not see a read turns the tool off for the run, with one line naming it', async () => {
    const dir = workspace(PAIR());
    await both(dir);
    const before = stored(dir);
    const host = globalThis as unknown as Record<symbol, unknown>;
    const had = host[SELF_TEST];
    host[SELF_TEST] = Promise.resolve({
      missed: ['readFileSync utf8'],
      coarse: [],
      unknown: [],
    });
    try {
      const r = await both(dir);
      expect(alibiLines(r)).toEqual([
        WORDS.aside(WORDS.blind(['readFileSync utf8'])),
      ]);
      expect(r.loaded).toEqual(['a', 'b']);
    } finally {
      host[SELF_TEST] = had;
    }
    expect(stored(dir)).toEqual(before);
  });

  it('a self-test that sees some reads only as calls, and binding members it does not know, keeps the tool on and says each once', async () => {
    const dir = workspace(PAIR());
    const host = globalThis as unknown as Record<symbol, unknown>;
    const had = host[SELF_TEST];
    host[SELF_TEST] = Promise.resolve({
      missed: [],
      coarse: ['readFile callback'],
      unknown: ['mkstemp'],
    });
    try {
      const first = await both(dir);
      expect(alibiLines(first)).toEqual([
        otherWords({ kind: 'coarse', cases: ['readFile callback'] }),
        otherWords({ kind: 'unknown members', members: ['mkstemp'] }),
      ]);
      await still(dir);
    } finally {
      host[SELF_TEST] = had;
    }
  });

  it('the full run that replaces a run in part records what its tests read', async () => {
    const dir = workspace({
      'state.ts':
        'let x = 0;\nexport const getX = () => x;\nexport const setX = (v: number) => { x = v; };\n',
      'data.txt': 'd',
      'g.spec.ts': spec(
        'g',
        [
          t('g reads', 'expect(getX()).toBe(0);'),
          t(
            'g file',
            "expect(readFileSync(at('data.txt'), 'utf8')).toBe('d');",
          ),
        ].join('\n'),
        `${FS}\nimport { getX, setX } from './state';`,
      ),
    });
    await both(dir);
    await still(dir);
    edit(
      dir,
      'g.spec.ts',
      "it('g reads'",
      `${t('g writes', 'setX(0);')}\nit('g reads'`,
    );
    const replaced = await both(dir);
    expect(Session.of(replaced.vitest).replaced.map((r) => r.guard)).toEqual([
      'group',
    ]);
    await still(dir);
    await change(
      dir,
      {},
      () => write(dir, { 'data.txt': 'e' }),
      () => write(dir, { 'data.txt': 'd' }),
      ['g file'],
    );
  });
});
