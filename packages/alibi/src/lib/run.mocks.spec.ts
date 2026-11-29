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

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-mocks-')));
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

const V = "import { vi } from 'vitest';";

describe(
  'a mock loads a file in place of the module',
  { timeout: 240_000 },
  () => {
    it('an automock served from __mocks__/', async () => {
      const dir = workspace({
        'm.spec.ts': spec(
          'm',
          `vi.mock('./a');\n${t('m', 'expect(v).toBe(1);')}`,
          `${V}\nimport { v } from './a';`,
        ),
        'a.ts': 'export const v = 0;\n',
        '__mocks__/a.ts': 'export const v = 1;\n',
        'o.spec.ts': spec('o', t('o')),
      });
      await both(dir);
      await still(dir);
      await round(dir, {}, '__mocks__/a.ts', '= 1', '= 2', ['m']);
    });

    it('a __mocks__ file added for a module mocked with no factory, and removed again', async () => {
      const dir = workspace({
        'm.spec.ts': spec(
          'm',
          `vi.mock('./a');\n${t('m', 'expect(v).toBe(0);')}`,
          `${V}\nimport { v } from './a';`,
        ),
        'a.ts': 'export const v = 0;\n',
        'o.spec.ts': spec('o', t('o')),
      });
      await both(dir);
      await still(dir);
      write(dir, { '__mocks__/a.ts': 'export const v = 1;\n' });
      expect((await both(dir)).loaded).toEqual(['m']);
      rmSync(join(dir, '__mocks__/a.ts'));
      expect((await both(dir)).loaded).toEqual(['m']);
      await still(dir);
    });

    it('a package mocked from the root __mocks__ folder', async () => {
      const dir = workspace({
        'node_modules/fakepkg/package.json':
          '{ "name": "fakepkg", "version": "1.0.0", "type": "module", "main": "index.js" }\n',
        'node_modules/fakepkg/index.js': 'export const p = 0;\n',
        '__mocks__/fakepkg.ts': 'export const p = 1;\n',
        'p.spec.ts': spec(
          'p',
          `vi.mock('fakepkg');\n${t('p', 'expect(p).toBe(1);')}`,
          `${V}\nimport { p } from 'fakepkg';`,
        ),
        'o.spec.ts': spec('o', t('o')),
      });
      await both(dir);
      await still(dir);
      await round(dir, {}, '__mocks__/fakepkg.ts', '= 1', '= 2', ['p']);
    });

    it('a factory mock: its value and its real module edited', async () => {
      const dir = workspace({
        'f.spec.ts': spec(
          'f',
          `vi.mock('./a', () => ({ v: 1 }));\n${t('f', 'expect(v).toBe(1);')}`,
          `${V}\nimport { v } from './a';`,
        ),
        'a.ts': 'export const v = 0;\n',
        '__mocks__/a.ts': 'export const v = 5;\n',
        'o.spec.ts': spec('o', t('o')),
      });
      await both(dir);
      await still(dir);
      await round(dir, {}, 'f.spec.ts', 'v: 1 }', 'v: 2 }', ['f']);
      edit(dir, 'a.ts', '= 0', '= 3');
      const r = await both(dir);
      expect(r.loaded.filter((l) => l !== 'f')).toEqual([]);
      await still(dir);
    });

    it('a mock in a helper and in a setup file apply to the whole spec file', async () => {
      const test = { setupFiles: ['./setup.ts'] };
      const dir = workspace({
        'h.spec.ts': spec(
          'h',
          t('h', 'expect(v).toBe(1);'),
          "import './helper';\nimport { v } from './a';",
        ),
        'helper.ts': `${V}\nvi.mock('./a');\n`,
        's.spec.ts': spec(
          's',
          t('s', 'expect(w).toBe(1);'),
          "import { w } from './b';",
        ),
        'setup.ts': `${V}\nvi.mock('./b');\n`,
        'a.ts': 'export const v = 0;\n',
        'b.ts': 'export const w = 0;\n',
        '__mocks__/a.ts': 'export const v = 1;\n',
        '__mocks__/b.ts': 'export const w = 1;\n',
        'o.spec.ts': spec('o', t('o')),
      });
      await both(dir, { test });
      await still(dir, { test });
      await round(dir, { test }, '__mocks__/a.ts', '= 1', '= 2', ['h']);
      await round(dir, { test }, '__mocks__/b.ts', '= 1', '= 2', [
        'h',
        'o',
        's',
      ]);
    });

    it('vi.doMock: the file runs whole every time, the others are reused', async () => {
      const dir = workspace({
        'd.spec.ts': spec(
          'd',
          t(
            'd',
            "vi.doMock('./a'); const { v } = await import('./a'); expect(v).toBe(1);",
            true,
          ),
          V,
        ),
        'a.ts': 'export const v = 0;\n',
        '__mocks__/a.ts': 'export const v = 1;\n',
        'o.spec.ts': spec('o', t('o')),
      });
      await both(dir);
      expect((await both(dir)).loaded).toEqual(['d']);
      edit(dir, '__mocks__/a.ts', '= 1', '= 2');
      expect((await both(dir)).loaded).toEqual(['d']);
    });
  },
);

const names = (glob: string) =>
  `const mods = ${glob};\nconst seen = async () => (await Promise.all(Object.values(mods).map(async (l) => ((await (l as () => Promise<{ n: string }>)()).n)))).sort();`;

describe('import.meta.glob: the files it matches', { timeout: 240_000 }, () => {
  const g = {
    'g/a.ts': "export const n = 'a';\n",
    'g/b.ts': "export const n = 'b';\n",
    'g/skip.ts': "export const n = 'skip';\n",
    'h/c.ts': "export const n = 'c';\n",
  };

  it('lazy: a file added, removed and edited; several patterns with a negation, and an alias', async () => {
    const dir = workspace({
      ...g,
      'l.spec.ts': spec(
        'l',
        t('l', "expect(await seen()).toEqual(['a', 'b', 'c']);", true),
        names("import.meta.glob(['./g/*.ts', './h/*.ts', '!./g/skip.ts'])"),
      ),
      'al.spec.ts': spec(
        'al',
        t('al', "expect(await seen()).toEqual(['a', 'b', 'skip']);", true),
        names("import.meta.glob('#g/*.ts')"),
      ),
      'o.spec.ts': spec('o', t('o')),
    });
    const vite = { resolve: { alias: { '#g': join(dir, 'g') } } };
    await both(dir, { vite });
    await still(dir, { vite });
    write(dir, { 'h/d.ts': "export const n = 'd';\n" });
    expect((await both(dir, { vite })).loaded).toEqual(['l']);
    rmSync(join(dir, 'h/d.ts'));
    expect((await both(dir, { vite })).loaded).toEqual(['l']);
    await still(dir, { vite });
    write(dir, { 'g/e.ts': "export const n = 'e';\n" });
    expect((await both(dir, { vite })).loaded).toEqual(['al', 'l']);
    rmSync(join(dir, 'g/e.ts'));
    expect((await both(dir, { vite })).loaded).toEqual(['al', 'l']);
    await still(dir, { vite });
    await round(dir, { vite }, 'h/c.ts', "'c'", "'x'", ['l']);
    await round(dir, { vite }, 'g/skip.ts', "'skip'", "'y'", ['al']);
  });

  it('eager, with import: and a query: a file added, removed and edited', async () => {
    const dir = workspace({
      ...g,
      'e.spec.ts': spec(
        'e',
        t(
          'e',
          "expect(Object.values(mods).sort()).toEqual(['a', 'b', 'skip']);",
        ),
        "const mods = import.meta.glob('./g/*.ts', { eager: true, import: 'n' });",
      ),
      'r.spec.ts': spec(
        'r',
        t(
          'r',
          "expect(Object.values(raw).join('').includes('// one')).toBe(true);",
        ),
        "const raw = import.meta.glob('./h/*.ts', { eager: true, query: '?raw', import: 'default' });",
      ),
      'o.spec.ts': spec('o', t('o')),
    });
    write(dir, { 'h/c.ts': "// one\nexport const n = 'c';\n" });
    await both(dir);
    await still(dir);
    write(dir, { 'g/f.ts': "export const n = 'f';\n" });
    expect((await both(dir)).loaded).toEqual(['e']);
    rmSync(join(dir, 'g/f.ts'));
    expect((await both(dir)).loaded).toEqual(['e']);
    await still(dir);
    await round(dir, {}, 'g/b.ts', "'b'", "'z'", ['e']);
    await round(dir, {}, 'h/c.ts', '// one', '// two', ['r']);
  });
});

describe(
  'a file a plugin reads while transforming a module',
  { timeout: 240_000 },
  () => {
    it('side.txt edited, with the module cache on: the module is transformed again and its spec file runs', async () => {
      const dir = workspace({
        'side.txt': 'one\n',
        'a.ts': 'export const v = __SIDE__;\n',
        'k.ts':
          'function d(_t: unknown) {}\n@d\nclass K {}\nexport const k = K;\n',
        'tsconfig.json':
          '{ "compilerOptions": { "experimentalDecorators": true } }\n',
        's.spec.ts': spec(
          's',
          t('s', "expect([v, typeof k]).toEqual(['one', 'function']);"),
          "import { v } from './a';\nimport { k } from './k';",
        ),
        'o.spec.ts': spec('o', t('o')),
      });
      const side: Plugin = {
        name: 'side',
        enforce: 'pre',
        transform(code, id) {
          if (!id.endsWith('/a.ts')) return;
          const file = join(dir, 'side.txt');
          this.addWatchFile(file);
          return code.replace(
            '__SIDE__',
            JSON.stringify(readFileSync(file, 'utf8').trim()),
          );
        },
      };
      const cached = {
        before: [side],
        test: { fsModuleCache: true, fsModuleCachePath: `${dir}.fsc` },
      };
      const fresh = { before: [side], plugin: false };
      const vs = async () => {
        const tool = await go(dir, cached);
        expect(view(tool), tool.out).toEqual(view(await go(dir, fresh)));
        return tool;
      };
      await vs();
      const watched = join(dir, 'node_modules/.cache/alibi/watched');
      const lists = () =>
        readdirSync(watched).map(
          (f) =>
            (
              JSON.parse(readFileSync(join(watched, f), 'utf8')) as {
                files: string[];
              }
            ).files,
        );
      expect(lists().flat()).toEqual(['side.txt']);
      expect((await vs()).loaded).toEqual(['s']);
      expect((await vs()).loaded).toEqual([]);
      edit(dir, 'side.txt', 'one', 'two');
      expect((await vs()).loaded).toEqual(['s']);
      edit(dir, 'side.txt', 'two', 'one');
      expect((await vs()).loaded).toEqual(['s']);
      expect((await vs()).loaded).toEqual([]);
      edit(dir, 'a.ts', '__SIDE__;', '__SIDE__;\nexport const u = 1;');
      expect((await vs()).loaded).toEqual([]);
      edit(dir, 'side.txt', 'one', 'two');
      expect((await vs()).loaded).toEqual(['s']);
      edit(dir, 'side.txt', 'two', 'one');
      expect((await vs()).loaded).toEqual(['s']);
      rmSync(join(dir, 'node_modules/.cache/alibi'), { recursive: true });
      await vs();
      expect((await vs()).loaded).toEqual(['s']);
      edit(dir, 'side.txt', 'one', 'two');
      expect((await vs()).loaded).toEqual(['s']);
    });
  },
);
