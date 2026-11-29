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
import { alibi } from './plugin';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

type Files = Record<string, string>;
type Plugins = { before: Plugin[]; after: Plugin[] };
type Seen = { lines: string[]; states: Record<string, string> };

function project(files: Files): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-served-')));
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

async function run(
  dir: string,
  { before, after }: Plugins,
  test: Record<string, unknown>,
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
  const v = await createVitest(
    'test',
    { root: dir, config: false, reporters: [], watch: false },
    {
      plugins: [...before, alibi({}), ...after],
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
    return { lines, states };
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
};

/**
 * Two runs, an edit, a third run, and a full run of the third run's files on an empty store: what each test
 * must give in the third run.
 */
async function differential(c: Case) {
  const test = c.test ?? {};
  const dir = project(c.files);
  const plugins = c.plugins();
  const first = await run(dir, plugins, test);
  const second = await run(dir, plugins, test);
  writeFileSync(join(dir, c.edit[0]), c.edit[1]);
  const third = await run(dir, plugins, test);
  const files: Files = {};
  for (const f of Object.keys(c.files))
    files[f] = readFileSync(join(dir, f), 'utf8');
  const full = await run(project(files), c.plugins(), test);
  const wrong = Object.keys(full.states).filter(
    (t) => third.states[t] !== full.states[t],
  );
  return { first, second, third, full, wrong, runs: [first, second, third] };
}

const said = (runs: Seen[], pattern: RegExp) =>
  runs.flatMap((r) => r.lines).filter((l) => pattern.test(l));

const NO_TEST = /no test executes it/;
const FLAKY = /is flaky/;

const A_PLAIN =
  "import { expect, it } from 'vitest';\nit('one', () => expect(1).toBe(1));\n";
const B_PLAIN =
  "import { expect, it } from 'vitest';\nit('two', () => expect(2).toBe(2));\n";
const B_IMPORTS_DEP =
  "import { expect, it } from 'vitest';\nimport { v } from './dep';\nit('two', () => expect(v).toBe(2));\n";
const B_CALLS_F =
  "import { expect, it } from 'vitest';\nimport { f } from './dep';\nit('two', () => expect(f()).toBe(2));\n";

const onB = (id: string) => id.endsWith('/b.spec.ts');

const served = (load: (id: string) => string | undefined): Plugins => ({
  before: [{ name: 'serves', enforce: 'pre', load }],
  after: [],
});

const transforming = (
  pre: boolean,
  transform: NonNullable<Plugin['transform']>,
): Plugins => {
  const p: Plugin = {
    name: 'rewrites',
    ...(pre ? { enforce: 'pre' as const } : {}),
    transform,
  };
  return pre ? { before: [p], after: [] } : { before: [], after: [p] };
};

const inlineF = (pre: boolean, watch = false) =>
  transforming(pre, function (code, id) {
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
  });

const inlineHidden = (pre: boolean) =>
  transforming(pre, function (code, id) {
    if (!onB(id) || !code.includes('expect(2)')) return undefined;
    const path = join(dirname(id), 'hidden.ts');
    this.addWatchFile(path);
    const hidden = readFileSync(path, 'utf8').replace(/export\s+/g, '');
    return {
      code: `${code.replace('expect(2)', 'expect(h)')}\n${hidden}`,
      map: null,
    };
  });

const F_FILES = {
  'dep.ts': 'export function f() {\n  return 2;\n}\n',
  'a.spec.ts': A_PLAIN,
  'b.spec.ts': B_CALLS_F,
};
const F_EDIT: [string, string] = [
  'dep.ts',
  'export function f() {\n  return 3;\n}\n',
];

describe(
  'the lines the tool prints about a spec file a plugin serves or rewrites',
  { timeout: 120_000 },
  () => {
    it('says no change is untested when a plugin serves a spec file with an import its file lacks', async () => {
      const d = await differential({
        files: {
          'dep.ts': 'export const v = 2;\n',
          'a.spec.ts': A_PLAIN,
          'b.spec.ts': B_PLAIN,
        },
        plugins: () => served((id) => (onB(id) ? B_IMPORTS_DEP : undefined)),
        edit: ['dep.ts', 'export const v = 3;\n'],
      });
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
      expect(said(d.runs, NO_TEST)).toEqual([]);
    });

    it('says no change is untested when the served spec file keeps every offset and adds an import', async () => {
      const d = await differential({
        files: {
          'dep.ts': 'export const v = 2;\n',
          'a.spec.ts': A_PLAIN,
          'b.spec.ts': B_PLAIN,
        },
        plugins: () =>
          served((id) =>
            onB(id)
              ? `${readFileSync(id, 'utf8').replace('expect(2)', 'expect(v)')}import { v } from './dep';\n`
              : undefined,
          ),
        edit: ['dep.ts', 'export const v = 3;\n'],
      });
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
      expect(said(d.runs, NO_TEST)).toEqual([]);
    });

    for (const pre of [true, false])
      it(`says a watched file a transform ${pre ? 'before' : 'after'} the tool's inlines is tested`, async () => {
        const d = await differential({
          files: {
            'hidden.ts': 'export const h = 2;\n',
            'a.spec.ts': A_PLAIN,
            'b.spec.ts': B_PLAIN,
          },
          plugins: () => inlineHidden(pre),
          edit: ['hidden.ts', 'export const h = 3;\n'],
        });
        expect(d.full.states['two']).toBe('failed');
        expect(d.wrong).toEqual([]);
        expect(said(d.runs, /hidden\.ts.*no test executes it/)).toEqual([]);
      });

    it('still says a changed function no test calls is untested when its module runs a statement at load', async () => {
      const dep = (g: number) =>
        `globalThis.loaded = true;\nexport function f() {\n  return 2;\n}\nexport function g() {\n  return ${g};\n}\n`;
      const d = await differential({
        files: {
          'dep.ts': dep(1),
          'a.spec.ts': A_PLAIN,
          'b.spec.ts': B_CALLS_F,
        },
        plugins: () => ({ before: [], after: [] }),
        edit: ['dep.ts', dep(3)],
      });
      expect(d.wrong).toEqual([]);
      expect(said([d.third], NO_TEST)).toEqual([
        'you changed `dep.ts#g`; no test executes it',
      ]);
    });

    it('says nothing is flaky or untested when an inlined function moves the marks of a spec file', async () => {
      const d = await differential({
        files: F_FILES,
        plugins: () => inlineF(true),
        edit: F_EDIT,
      });
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
      expect(said(d.runs, FLAKY)).toEqual([]);
      expect(said(d.runs, NO_TEST)).toEqual([]);
    });
  },
);

const BUILT = /built before vitest runs them/;
const CACHED = /^0 ran, 2 cached/;

describe(
  'a project whose plugins load other code than a file on disk',
  { timeout: 120_000 },
  () => {
    it('steps aside when a load hook serves a later spec file as code built from a file it reads itself', async () => {
      const d = await differential({
        files: {
          'hidden.ts': '2\n',
          'a.spec.ts': A_PLAIN,
          'b.spec.ts': B_PLAIN,
        },
        plugins: () =>
          served((id) =>
            onB(id)
              ? readFileSync(id, 'utf8').replace(
                  'expect(2)',
                  `expect(${readFileSync(join(dirname(id), 'hidden.ts'), 'utf8').trim()})`,
                )
              : undefined,
          ),
        edit: ['hidden.ts', '3\n'],
      });
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
      // The served text is the file's own until the edit.
      expect(d.runs.map((r) => said([r], BUILT).length)).toEqual([0, 0, 1]);
    });

    it('steps aside when a load hook serves a file the spec imports as code built from a file it reads itself', async () => {
      const d = await differential({
        files: {
          'hidden.ts': '1 + 1\n',
          'dep.ts': 'export const v = 2;\n',
          'a.spec.ts': A_PLAIN,
          'b.spec.ts': B_IMPORTS_DEP,
        },
        plugins: () =>
          served((id) =>
            id.endsWith('/dep.ts')
              ? `export const v = ${readFileSync(join(dirname(id), 'hidden.ts'), 'utf8').trim()};\n`
              : undefined,
          ),
        edit: ['hidden.ts', '1 + 2\n'],
      });
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
      expect(d.runs.map((r) => said([r], BUILT).length)).toEqual([1, 1, 1]);
    });

    it('reuses every result when a load hook serves each file exactly as it is on disk', async () => {
      const d = await differential({
        files: {
          'dep.ts': 'export const v = 2;\n',
          'a.spec.ts': A_PLAIN,
          'b.spec.ts': B_IMPORTS_DEP,
        },
        plugins: () =>
          served((id) =>
            /\.ts$/.test(id) ? readFileSync(id, 'utf8') : undefined,
          ),
        edit: ['dep.ts', 'export const v = 3;\n'],
      });
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
      expect(said(d.runs, BUILT)).toEqual([]);
      expect(said([d.second], CACHED)).toHaveLength(1);
    });

    it('reuses every result when a load hook answers only a virtual module of its own', async () => {
      const d = await differential({
        files: {
          'dep.ts': 'export const v = 2;\n',
          'a.spec.ts':
            "import { expect, it } from 'vitest';\nimport { w } from 'virtual:w';\nit('one', () => expect(w).toBe(1));\n",
          'b.spec.ts': B_IMPORTS_DEP,
        },
        plugins: () => ({
          before: [
            {
              name: 'virtual',
              enforce: 'pre',
              resolveId: (id) =>
                id === 'virtual:w' ? '\0virtual:w' : undefined,
              load: (id) =>
                id === '\0virtual:w' ? 'export const w = 1;\n' : undefined,
            },
          ],
          after: [],
        }),
        edit: ['dep.ts', 'export const v = 3;\n'],
      });
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
      expect(said(d.runs, BUILT)).toEqual([]);
      expect(said([d.second], CACHED)).toHaveLength(1);
    });
  },
);
