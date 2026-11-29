import { createHash } from 'node:crypto';
import {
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
import { Writable } from 'node:stream';
import type { Plugin } from 'vite';
import { createVitest, type TestCase } from 'vitest/node';
import { alibi, type Options } from './plugin';
import { Store, storeDir } from './store';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');
/** A folder to write what each run saw into, as JSON per case. */
const DUMP = process.env['ALIBI_C2_DUMP'];
const VERSION = 'pins-reads';

type Files = Record<string, string>;
type Plugins = { before: Plugin[]; after: Plugin[] };
type Seen = {
  lines: string[];
  states: Record<string, string>;
  /** Per spec file, the run counter each test of its record last really ran at. */
  verified: Record<string, Record<string, number>>;
  dump?: unknown;
};

function project(files: Files): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-reads-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }\n');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const sha = (text: string | Buffer) =>
  createHash('sha256').update(text).digest('hex');

/** The store's lists of plugin-read files, each named by the file whose summary or bytes it is kept by. */
function watchedLists(dir: string, files: Files) {
  const names = new Map<string, string>();
  for (const key of Object.keys(files)) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(dir, key));
    } catch {
      continue;
    }
    names.set(
      sha(JSON.stringify([VERSION, key, false, bytes.toString('utf8')])),
      `summary ${key}`,
    );
    names.set(
      sha(JSON.stringify([VERSION, 'other', key, sha(bytes)])),
      `other ${key}`,
    );
  }
  const out: Record<string, unknown> = {};
  const folder = join(storeDir(dir), 'watched');
  let entries: string[] = [];
  try {
    entries = readdirSync(folder);
  } catch {
    return out;
  }
  for (const name of entries.sort()) {
    const hash = name.replace(/\.json$/, '');
    const got = JSON.parse(readFileSync(join(folder, name), 'utf8')) as {
      files: string[];
    };
    out[names.get(hash) ?? `unknown ${hash.slice(0, 8)}`] = got.files;
  }
  return out;
}

async function run(
  dir: string,
  { before, after }: Plugins,
  test: Record<string, unknown>,
  files: Files,
  options: Options = {},
): Promise<Seen> {
  const lines: string[] = [];
  const out = new Writable({
    write(chunk: Buffer, _e, done) {
      lines.push(
        ...chunk
          .toString()
          .split('\n')
          .filter((l) => l !== ''),
      );
      done();
    },
  });
  const exitCode = process.exitCode;
  const tool = alibi(options, VERSION);
  const v = await createVitest(
    'test',
    { root: dir, config: false, reporters: [], watch: false },
    {
      plugins: [...before, tool, ...after],
      cacheDir: join(dir, '.vite'),
      logLevel: 'silent',
      test: {
        name: 'p',
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 1,
        ...test,
      },
    },
    { stdout: out, stderr: out },
  );
  try {
    const result = await v.runTestSpecifications(
      await v.globTestSpecifications(),
      true,
    );
    const states: Record<string, string> = {};
    for (const m of result.testModules)
      for (const t of m.children.allTests() as Iterable<TestCase>)
        states[t.name] = t.result().state;
    const specs = Object.keys(files).filter((f) => f.endsWith('.spec.ts'));
    const store = new Store(storeDir(dir));
    const verified = Object.fromEntries(
      specs.map((s) => [s, { ...store.entry('p', s)?.record.verified }]),
    );
    const seen: Seen = { lines, states, verified };
    if (DUMP !== undefined) {
      const t = tool.tree();
      seen.dump = {
        reads: t?.p.reads === undefined ? null : Object.fromEntries(t.p.reads),
        load: Object.fromEntries(
          specs.map((s) => [s, t?.loadProgram([s]).text.split('\n') ?? null]),
        ),
        watched: watchedLists(dir, files),
        programs: Object.fromEntries(
          specs.map((s) => {
            const e = store.entry('p', s);
            return [
              s,
              e === undefined
                ? 'no entry'
                : Object.fromEntries(
                    Object.entries(e.record.programs).map(([k, p]) => [
                      k,
                      p.map(([m]) => m),
                    ]),
                  ),
            ];
          }),
        ),
      };
    }
    return seen;
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
}

type Case = {
  files: Files;
  plugins: () => Plugins;
  edit: [string, string];
  test?: Record<string, unknown>;
  /** Written before the second run: a change of a file's text that changes nothing it does. */
  touch?: [string, string];
  /** After the third run: a run, the edit undone, two runs, the edit made again, a run. */
  again?: boolean;
  /** One more run before the edit: what a run learns at its end reaches the records of the run after it. */
  settle?: boolean;
};

/**
 * Two runs, an edit, a third run, and a full run of the third run's files on an empty store: what each test
 * must give in the third run. With `again`, the seventh run is held to the full run too.
 */
async function differential(c: Case, name: string) {
  const test = c.test ?? {};
  const dir = project(c.files);
  const plugins = c.plugins();
  const go = () => run(dir, plugins, test, c.files);
  const first = await go();
  if (c.touch !== undefined) writeFileSync(join(dir, c.touch[0]), c.touch[1]);
  const second = await go();
  const settled = c.settle === true ? await go() : undefined;
  writeFileSync(join(dir, c.edit[0]), c.edit[1]);
  const third = await go();
  const files: Files = {};
  for (const f of Object.keys(c.files))
    files[f] = readFileSync(join(dir, f), 'utf8');
  const full = await run(project(files), c.plugins(), test, files);
  const differ = (r: Seen) =>
    Object.keys(full.states).filter((t) => r.states[t] !== full.states[t]);
  const wrong = differ(third);
  const later: Seen[] = [];
  if (c.again === true) {
    later.push(await go());
    writeFileSync(join(dir, c.edit[0]), c.files[c.edit[0]]!);
    later.push(await go(), await go());
    writeFileSync(join(dir, c.edit[0]), c.edit[1]);
    later.push(await go());
    wrong.push(...differ(later[3]!).filter((t) => !wrong.includes(t)));
  }
  const got = { first, second, settled, third, full, later, wrong };
  if (DUMP !== undefined)
    writeFileSync(
      join(DUMP, `pin-${name.replaceAll(/[^a-z0-9]+/gi, '-')}.json`),
      JSON.stringify(got, null, 2),
    );
  return got;
}

const said = (runs: Seen[], pattern: RegExp) =>
  runs.flatMap((r) => r.lines).filter((l) => pattern.test(l));

const CACHED = /^0 ran, 2 cached/;

const A_PLAIN =
  "import { expect, it } from 'vitest';\nit('one', () => expect(1).toBe(1));\n";
const B_PLAIN =
  "import { expect, it } from 'vitest';\nit('two', () => expect(2).toBe(2));\n";

const onB = (id: string) => id.endsWith('/b.spec.ts');

const plugin = (pre: boolean, p: Plugin): Plugins =>
  pre
    ? { before: [{ ...p, enforce: 'pre' }], after: [] }
    : { before: [], after: [p] };

const FURTHER = {
  'dep.ts': "export { v } from './deeper';\n",
  'deeper.ts': 'export const v = 2;\n',
  'a.spec.ts': A_PLAIN,
};
const FURTHER_EDIT: [string, string] = ['deeper.ts', 'export const v = 3;\n'];

const F_FILES = {
  'dep.ts': 'export function f() {\n  return 2;\n}\n',
  'a.spec.ts': A_PLAIN,
  'b.spec.ts':
    "import { expect, it } from 'vitest';\nimport { f } from './dep';\nit('two', () => expect(f()).toBe(2));\n",
};
const F_EDIT: [string, string] = [
  'dep.ts',
  'export function f() {\n  return 3;\n}\n',
];

const inlineF = (watch: boolean) =>
  plugin(false, {
    name: 'inlines',
    transform(code, id) {
      if (!onB(id)) return undefined;
      const re = /import\s*\{\s*f\s*\}\s*from\s*['"]\.\/dep(\.ts)?['"];?/;
      const m = re.exec(code);
      if (m === null) return undefined;
      const path = join(dirname(id), 'dep.ts');
      if (watch) this.addWatchFile(path);
      const dep = readFileSync(path, 'utf8').replace(/export\s+/g, '');
      return {
        code: `${code.replace(re, ' '.repeat(m[0].length))}\n${dep}`,
        map: null,
      };
    },
  });

const HIDDEN_FILES = {
  'hidden.ts': 'export const h = 2;\n',
  'a.spec.ts': A_PLAIN,
  'b.spec.ts': B_PLAIN,
};
const HIDDEN_EDIT: [string, string] = ['hidden.ts', 'export const h = 3;\n'];

const inlineHidden = (watchIn: 'load' | 'transform' | 'nowhere'): Plugins => ({
  before:
    watchIn === 'load'
      ? [
          {
            name: 'serves its own text',
            enforce: 'pre',
            load(id) {
              if (!onB(id)) return undefined;
              this.addWatchFile(join(dirname(id), 'hidden.ts'));
              return readFileSync(id, 'utf8');
            },
          },
        ]
      : [],
  after: [
    {
      name: 'inlines',
      transform(code, id) {
        if (!onB(id) || !code.includes('expect(2)')) return undefined;
        const path = join(dirname(id), 'hidden.ts');
        if (watchIn === 'transform') this.addWatchFile(path);
        const hidden = readFileSync(path, 'utf8').replace(/export\s+/g, '');
        return {
          code: `${code.replace('expect(2)', 'expect(h)')}\n${hidden}`,
          map: null,
        };
      },
    },
  ],
});

describe(
  'a file a plugin reads or adds as an import, followed to what that file imports',
  { timeout: 600_000 },
  () => {
    it('reruns a spec file when a loader serves a file it imports as code that imports a source file, and a file behind that one changes', async () => {
      const d = await differential(
        {
          files: {
            ...FURTHER,
            'q.data': 'v\n',
            'b.spec.ts':
              "import { expect, it } from 'vitest';\nimport { v } from './q.data';\nit('two', () => expect(v).toBe(2));\n",
          },
          plugins: () =>
            plugin(true, {
              name: 'data loader',
              load: (id) =>
                id.endsWith('.data')
                  ? `export { ${readFileSync(id, 'utf8').trim()} } from './dep';\n`
                  : undefined,
            }),
          edit: FURTHER_EDIT,
        },
        'loader one module further',
      );
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
    });

    for (const pre of [true, false])
      it(`reruns a spec file when a transform ${pre ? 'before' : 'after'} the tool's adds an import of a file that re-exports from another, and that other file changes`, async () => {
        const d = await differential(
          {
            files: { ...FURTHER, 'b.spec.ts': B_PLAIN },
            plugins: () =>
              plugin(pre, {
                name: 'adds an import',
                transform: (code, id) =>
                  onB(id) && code.includes('expect(2)')
                    ? {
                        code: `${code.replace('expect(2)', 'expect(v)')}import { v } from './dep';\n`,
                        map: null,
                      }
                    : undefined,
              }),
            edit: FURTHER_EDIT,
          },
          `transform adds an import ${pre ? 'before' : 'after'}`,
        );
        expect(d.full.states['two']).toBe('failed');
        expect(d.wrong).toEqual([]);
      });

    it('reruns a spec file when a transform adds an import of a file whose re-exports lead two files further, to a file that holds only a constant, and that constant changes', async () => {
      const d = await differential(
        {
          files: {
            'x.ts': "export { v } from './y';\n",
            'y.ts': "export { v } from './z';\n",
            'z.ts': 'export const v = 2;\n',
            'a.spec.ts': A_PLAIN,
            'b.spec.ts': B_PLAIN,
          },
          plugins: () =>
            plugin(false, {
              name: 'adds an import',
              transform: (code, id) =>
                onB(id) && code.includes('expect(2)')
                  ? {
                      code: `${code.replace('expect(2)', 'expect(v)')}import { v } from './x';\n`,
                      map: null,
                    }
                  : undefined,
            }),
          edit: ['z.ts', 'export const v = 3;\n'],
        },
        'three files deep',
      );
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
    });

    it('reruns a spec file when a transform inlines a function of a file the spec imports, reports that file, and the function body changes', async () => {
      const d = await differential(
        { files: F_FILES, plugins: () => inlineF(true), edit: F_EDIT },
        'inlines a function and reports the file',
      );
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
    });

    it('reruns a spec file when a file it imports is also reported read by a plugin for another module it loads, and a file behind that file changes', async () => {
      const d = await differential(
        {
          files: {
            'deeper.ts': '(globalThis as any).flag = 2;\nexport const w = 1;\n',
            'dep.ts': "import './deeper';\nexport const k = 1;\n",
            'first.ts': 'export const f = 1;\n',
            'a.spec.ts': A_PLAIN,
            'b.spec.ts':
              "import { expect, it } from 'vitest';\nimport './first';\nimport './dep';\nit('two', () => expect((globalThis as any).flag).toBe(2));\n",
          },
          plugins: () =>
            plugin(true, {
              name: 'reports a file',
              transform(code, id) {
                if (!id.endsWith('/first.ts')) return undefined;
                this.addWatchFile(join(dirname(id), 'dep.ts'));
                return { code, map: null };
              },
            }),
          edit: [
            'deeper.ts',
            '(globalThis as any).flag = 3;\nexport const w = 1;\n',
          ],
        },
        'imported and read by another module',
      );
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
    });

    it('reruns a spec file whose dynamic import with a template literal reaches a file that re-exports from another, when that other file changes', async () => {
      const d = await differential(
        {
          files: {
            'deeper.ts': 'export const v = 2;\n',
            'globbed/one.ts': "export { v } from '../deeper';\n",
            'a.spec.ts': A_PLAIN,
            'b.spec.ts':
              "import { expect, it } from 'vitest';\nconst load = (n: string) => import(`./globbed/${n}.ts`);\nit('two', async () => expect((await load('one')).v).toBe(2));\n",
          },
          plugins: () => ({ before: [], after: [] }),
          edit: FURTHER_EDIT,
        },
        'template import one module further',
      );
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
      expect(said([d.third], /is flaky|no test executes it/)).toEqual([]);
    });

    it('reruns a spec file whose load hook reports a file, after the spec file was edited without a change of what it does, when that file changes', async () => {
      const d = await differential(
        {
          files: HIDDEN_FILES,
          plugins: () => inlineHidden('load'),
          touch: ['b.spec.ts', `${B_PLAIN}// touched\n`],
          edit: HIDDEN_EDIT,
        },
        'load reports a file after a touch',
      );
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
    });
  },
);

describe(
  'the known limit: a plugin that reads a file while it transforms and does not tell vite',
  { timeout: 600_000 },
  () => {
    it.fails('known limit, expected to fail: a transform that inlines a function of an imported file and reports nothing gives the stored result after the function changes', async () => {
      const d = await differential(
        { files: F_FILES, plugins: () => inlineF(false), edit: F_EDIT },
        'limit inlines a function and reports nothing',
      );
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
    });

    it.fails('known limit, expected to fail: a transform that reads a file it does not import and reports nothing gives the stored result after that file changes', async () => {
      const d = await differential(
        {
          files: HIDDEN_FILES,
          plugins: () => inlineHidden('nowhere'),
          edit: HIDDEN_EDIT,
        },
        'limit reads a file and reports nothing',
      );
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
    });
  },
);

const DEP = { 'dep.ts': 'export const v = 2;\n' };
const DEP_EDIT: [string, string] = ['dep.ts', 'export const v = 3;\n'];
const spec = (body: string) =>
  `import { expect, it, vi } from 'vitest';\n${body}`;

const CONTROLS: [string, Files, [string, string]][] = [
  [
    'a spec file that mocks the file it imports',
    {
      ...DEP,
      'b.spec.ts': spec(
        "import { v } from './dep';\nvi.mock('./dep', async (original) => ({ ...(await original<object>()), w: 1 }));\nit('two', () => expect(v).toBe(2));\n",
      ),
    },
    DEP_EDIT,
  ],
  [
    'a spec file with a hoisted value',
    {
      ...DEP,
      'b.spec.ts': spec(
        "import { v } from './dep';\nconst { n } = vi.hoisted(() => ({ n: 2 }));\nit('two', () => expect(v).toBe(n));\n",
      ),
    },
    DEP_EDIT,
  ],
  [
    'a named import used only as a type, without verbatimModuleSyntax',
    {
      ...DEP,
      'tsconfig.json':
        '{ "compilerOptions": { "verbatimModuleSyntax": false } }\n',
      'types.ts': 'export type T = number;\nexport const unused = 1;\n',
      'b.spec.ts': spec(
        "import { T } from './types';\nimport { v } from './dep';\nconst x: T = v;\nit('two', () => expect(x).toBe(2));\n",
      ),
    },
    DEP_EDIT,
  ],
  [
    'an eager import.meta.glob',
    {
      'globbed/one.ts': 'export const v = 2;\n',
      'b.spec.ts': spec(
        "const m = import.meta.glob<{ v: number }>('./globbed/*.ts', { eager: true });\nit('two', () => expect(m['./globbed/one.ts']!.v).toBe(2));\n",
      ),
    },
    ['globbed/one.ts', 'export const v = 3;\n'],
  ],
  [
    'a css import',
    {
      ...DEP,
      'style.css': '.a { color: red; }\n',
      'b.spec.ts': spec(
        "import './style.css';\nimport { v } from './dep';\nit('two', () => expect(v).toBe(2));\n",
      ),
    },
    DEP_EDIT,
  ],
  [
    'a raw import',
    {
      'note.txt': '2\n',
      'b.spec.ts': spec(
        "import note from './note.txt?raw';\nit('two', () => expect(note.trim()).toBe('2'));\n",
      ),
    },
    ['note.txt', '3\n'],
  ],
];

describe(
  'imports reused once a run has learned what they depend on',
  { timeout: 600_000 },
  () => {
    for (const [title, files, edit] of CONTROLS)
      it(`reuses every result on the second run and reruns on an edit: ${title}`, async () => {
        const d = await differential(
          {
            files: { 'a.spec.ts': A_PLAIN, ...files },
            plugins: () => ({ before: [], after: [] }),
            edit,
          },
          `control ${title}`,
        );
        expect(d.full.states['two']).toBe('failed');
        expect(d.wrong).toEqual([]);
        expect(said([d.second], CACHED)).toHaveLength(1);
      });

    it('reuses the other spec file from the second run on and runs every time a test whose dynamic import has a template literal', async () => {
      const d = await differential(
        {
          files: {
            'a.spec.ts': A_PLAIN,
            'globbed/one.ts': 'export const v = 2;\n',
            'b.spec.ts': spec(
              "const load = (n: string) => import(`./globbed/${n}.ts`);\nit('two', async () => expect((await load('one')).v).toBe(2));\n",
            ),
          },
          plugins: () => ({ before: [], after: [] }),
          edit: ['globbed/one.ts', 'export const v = 3;\n'],
          settle: true,
        },
        'control template import',
      );
      const runs = [d.first, d.second, d.settled!, d.third];
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
      expect(runs.map((r) => r.verified['a.spec.ts']!['one'])).toEqual(
        Array(4).fill(d.first.verified['a.spec.ts']!['one']),
      );
      expect(
        new Set(runs.map((r) => r.verified['b.spec.ts']!['two'])).size,
      ).toBe(4);
      expect(said(runs.slice(1), /^1 ran, 1 cached/)).toHaveLength(3);
      expect(said(runs, /is flaky|no test executes it/)).toEqual([]);
    });
  },
);

const VARIABLE_B = spec(
  "const load = (p: string) => import(p);\nit('two', async () => expect((await load('./globbed/one.ts')).v).toBe(2));\n",
);
const BEHIND = {
  'deeper.ts': 'export const v = 2;\n',
  'globbed/one.ts': "export { v } from '../deeper';\n",
};
const LIB = {
  'lib.ts':
    'export function used() {\n  return 1;\n}\nexport function unused() {\n  return 1;\n}\n',
  'a.spec.ts':
    "import { expect, it } from 'vitest';\nimport { used } from './lib';\nit('one', () => expect(used()).toBe(1));\n",
};
const LIB_EDIT: [string, string] = [
  'lib.ts',
  'export function used() {\n  return 1;\n}\nexport function unused() {\n  return 2;\n}\n',
];

describe('a test that cannot name what it loads', { timeout: 600_000 }, () => {
  it('runs every time and is not called flaky, and the file behind its import is not called untested, when that file changes', async () => {
    const d = await differential(
      {
        files: { ...BEHIND, 'a.spec.ts': A_PLAIN, 'b.spec.ts': VARIABLE_B },
        plugins: () => ({ before: [], after: [] }),
        edit: FURTHER_EDIT,
      },
      'variable import one module further',
    );
    expect(d.full.states['two']).toBe('failed');
    expect(d.wrong).toEqual([]);
    expect(said([d.second, d.third], /is flaky/)).toEqual([]);
    expect(said([d.second, d.third], /no test executes it/)).toEqual([]);
  });

  it('says nothing about untested changes while a test of the project cannot name what it loads, also of a function no test calls', async () => {
    const d = await differential(
      {
        files: { ...BEHIND, ...LIB, 'b.spec.ts': VARIABLE_B },
        plugins: () => ({ before: [], after: [] }),
        edit: LIB_EDIT,
      },
      'variable import holds back untested changes',
    );
    expect(d.wrong).toEqual([]);
    expect(said([d.third], /no test executes it/)).toEqual([]);
  });

  it('says a function no test calls is untested when every test names what it loads', async () => {
    const d = await differential(
      {
        files: { ...BEHIND, ...LIB, 'b.spec.ts': B_PLAIN },
        plugins: () => ({ before: [], after: [] }),
        edit: LIB_EDIT,
      },
      'named imports report untested changes',
    );
    expect(d.wrong).toEqual([]);
    expect(said([d.third], /no test executes it/)).toEqual([
      'you changed `lib.ts#unused`; no test executes it',
    ]);
  });
});

const DEFINES = {
  ...FURTHER,
  'define.ts':
    "import { expect, it } from 'vitest';\nimport { v } from './dep';\nexport const define = () => it('two', () => expect(v).toBe(2));\n",
};

describe(
  'the alwaysRun globs over the files a spec file loads',
  { timeout: 600_000 },
  () => {
    const thrice = async (
      files: Files,
      plugins: Plugins,
      options: Options = { alwaysRun: ['dep.ts'] },
    ) => {
      const dir = project(files);
      const first = await run(dir, plugins, {}, files, options);
      const second = await run(dir, plugins, {}, files, options);
      const third = await run(dir, plugins, {}, files, options);
      return [first, second, third];
    };

    it('leave a test from no registration cached when no glob matches what its spec file imports', async () => {
      const runs = await thrice(
        {
          ...DEFINES,
          'b.spec.ts': "import { define } from './define';\ndefine();\n",
        },
        { before: [], after: [] },
        {},
      );
      expect(runs.map((r) => r.states['two'])).toEqual(Array(3).fill('passed'));
      expect(said(runs.slice(1), CACHED)).toHaveLength(2);
    });

    it('run a test from no registration every time when its spec file imports a matched file', async () => {
      const runs = await thrice(
        {
          ...DEFINES,
          'b.spec.ts': "import { define } from './define';\ndefine();\n",
        },
        { before: [], after: [] },
      );
      expect(runs.map((r) => r.states['two'])).toEqual(Array(3).fill('passed'));
      expect(
        new Set(runs.map((r) => r.verified['b.spec.ts']!['two~0'])).size,
      ).toBe(3);
      expect(said(runs.slice(1), /^1 ran, 1 cached/)).toHaveLength(2);
    });

    it('run a test from no registration every time when a plugin adds to its spec file an import of a matched file', async () => {
      const runs = await thrice(
        { ...DEFINES, 'b.spec.ts': "import { it } from 'vitest';\n" },
        plugin(false, {
          name: 'adds an import',
          transform: (code, id) =>
            onB(id) && !code.includes('define()')
              ? {
                  code: `${code}import { define } from './define';\ndefine();\n`,
                  map: null,
                }
              : undefined,
        }),
      );
      expect(runs.map((r) => r.states['two'])).toEqual(Array(3).fill('passed'));
      expect(
        new Set(runs.map((r) => r.verified['b.spec.ts']!['two~0'])).size,
      ).toBe(3);
      expect(said(runs.slice(1), /^1 ran, 1 cached/)).toHaveLength(2);
    });
  },
);

/** Every file of the store, rewritten as the store format before this one wrote it. */
function asFormatBefore(dir: string) {
  const visit = (at: string) => {
    for (const e of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, e.name);
      if (e.isDirectory()) visit(path);
      else if (e.name === 'format') writeFileSync(path, '9\n');
      else if (e.name.endsWith('.json')) {
        const got = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        if (typeof got === 'object' && got !== null && 'format' in got)
          writeFileSync(path, JSON.stringify({ ...got, format: 9 }));
      }
    }
  };
  visit(storeDir(dir));
}

describe(
  'a store an older version of the tool wrote',
  { timeout: 600_000 },
  () => {
    it('is not read: the first run after it reuses no result', async () => {
      const files = { 'a.spec.ts': A_PLAIN, 'b.spec.ts': B_PLAIN };
      const dir = project(files);
      const none: Plugins = { before: [], after: [] };
      await run(dir, none, {}, files);
      const second = await run(dir, none, {}, files);
      expect(said([second], CACHED)).toHaveLength(1);
      asFormatBefore(dir);
      const third = await run(dir, none, {}, files);
      expect(said([third], /cached/)).toEqual([]);
      expect(third.states).toEqual({ one: 'passed', two: 'passed' });
    });
  },
);
