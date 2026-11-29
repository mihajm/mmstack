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
import { storeDir } from './store';
import { main } from './why';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');
const PLUGIN = resolve(import.meta.dirname, 'plugin.ts');
/** A folder to write what each run saw into, as JSON per case. */
const DUMP = process.env['ALIBI_C3_DUMP'];
const VERSION = 'pins-environment';

type Files = Record<string, string>;
type Plugins = { before: Plugin[]; after: Plugin[] };
type Seen = {
  lines: string[];
  states: Record<string, string>;
  watched?: unknown[];
};

function project(files: Files): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-environment-')));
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

/** The store's lists of plugin-read files, as they stand after a run. */
function watched(dir: string): unknown[] {
  const folder = join(storeDir(dir), 'watched');
  try {
    return readdirSync(folder)
      .sort()
      .map(
        (n) =>
          (
            JSON.parse(readFileSync(join(folder, n), 'utf8')) as {
              files: unknown;
            }
          ).files,
      );
  } catch {
    return [];
  }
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
      plugins: [...before, alibi({}, VERSION), ...after],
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
    const seen: Seen = { lines, states };
    if (DUMP !== undefined) seen.watched = watched(dir);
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
  test: Record<string, unknown>;
};

/** Two runs, an edit, a third run, and a full run of the third run's files on an empty store. */
async function differential(c: Case, name: string) {
  const dir = project(c.files);
  const plugins = c.plugins();
  const go = () => run(dir, plugins, c.test);
  const first = await go();
  const second = await go();
  writeFileSync(join(dir, c.edit[0]), c.edit[1]);
  const third = await go();
  const files: Files = {};
  for (const f of Object.keys(c.files))
    files[f] = readFileSync(join(dir, f), 'utf8');
  const full = await run(project(files), c.plugins(), c.test);
  const wrong = Object.keys(full.states).filter(
    (t) => third.states[t] !== full.states[t],
  );
  const got = { first, second, third, full, wrong };
  if (DUMP !== undefined)
    writeFileSync(
      join(DUMP, `pin-${name.replaceAll(/[^a-z0-9]+/gi, '-')}.json`),
      JSON.stringify(got, null, 2),
    );
  return got;
}

const CACHED = /^0 ran, 2 cached/;
const ONE_CACHED = /^1 ran, 1 cached/;
const said = (r: Seen, pattern: RegExp) =>
  r.lines.filter((l) => pattern.test(l));

const A_PLAIN =
  "import { expect, it } from 'vitest';\nit('one', () => expect(1).toBe(1));\n";

const onB = (id: string) => id.endsWith('/b.spec.ts');

type Environment = 'client' | 'ssr';

/** A project whose config picks one environment, and its `b.spec.ts` whose docblock picks the other. */
const SIDES = [
  { project: 'node', docblock: 'happy-dom', runs: 'client' },
  { project: 'happy-dom', docblock: 'node', runs: 'ssr' },
] as const;

const headed = (docblock: string, body: string) =>
  `/**\n * @vitest-environment ${docblock}\n */\n${body}`;

const B_PLAIN =
  "import { expect, it } from 'vitest';\nit('two', () => expect(2).toBe(2));\n";

const B_DEP =
  "import { expect, it } from 'vitest';\nimport { v } from './dep';\nit('two', () => expect(v).toBe(2));\n";

const FURTHER = {
  'dep.ts': "export { v } from './deeper';\n",
  'deeper.ts': 'export const v = 2;\n',
  'a.spec.ts': A_PLAIN,
};
const FURTHER_EDIT: [string, string] = ['deeper.ts', 'export const v = 3;\n'];
const HIDDEN_EDIT: [string, string] = ['hidden.ts', 'export const h = 3;\n'];

type Acting = (name: string | undefined) => boolean;
const nameOf = (ctx: unknown) =>
  (ctx as { environment?: { name?: string } }).environment?.name;

const served = (acts: Acting): Plugins => ({
  before: [
    {
      name: 'serves other code',
      enforce: 'pre',
      load(id) {
        if (!onB(id) || !acts(nameOf(this))) return undefined;
        const hidden = readFileSync(
          join(dirname(id), 'hidden.ts'),
          'utf8',
        ).replace(/export\s+/g, '');
        return `${readFileSync(id, 'utf8').replace('expect(2)', 'expect(h)')}\n${hidden}`;
      },
    },
  ],
  after: [],
});

const importing = (acts: Acting): Plugins => ({
  before: [],
  after: [
    {
      name: 'adds an import',
      transform(code, id) {
        if (!onB(id) || !code.includes('expect(2)') || !acts(nameOf(this)))
          return undefined;
        return {
          code: `${code.replace('expect(2)', 'expect(v)')}import { v } from './dep';\n`,
          map: null,
        };
      },
    },
  ],
});

const reporting = (acts: Acting): Plugins => ({
  before: [],
  after: [
    {
      name: 'inlines and reports',
      transform(code, id) {
        if (!onB(id) || !code.includes('expect(2)') || !acts(nameOf(this)))
          return undefined;
        const path = join(dirname(id), 'hidden.ts');
        this.addWatchFile(path);
        const hidden = readFileSync(path, 'utf8').replace(/export\s+/g, '');
        return {
          code: `${code.replace('expect(2)', 'expect(h)')}\n${hidden}`,
          map: null,
        };
      },
    },
  ],
});

const redirecting = (acts: Acting): Plugins => ({
  before: [
    {
      name: 'resolves elsewhere',
      enforce: 'pre',
      resolveId(source, importer) {
        if (source !== './dep' || importer === undefined || !onB(importer))
          return undefined;
        if (!acts(nameOf(this))) return undefined;
        return join(dirname(importer), 'other.ts');
      },
    },
  ],
  after: [],
});

const shapes = (docblock: string) =>
  [
    {
      what: 'a load hook serves the spec file as code read from a hidden file, and that file changes',
      files: {
        'hidden.ts': 'export const h = 2;\n',
        'a.spec.ts': A_PLAIN,
        'b.spec.ts': headed(docblock, B_PLAIN),
      },
      plugins: served,
      edit: HIDDEN_EDIT,
    },
    {
      what: 'a transform adds an import of a file that re-exports from another, and that other file changes',
      files: { ...FURTHER, 'b.spec.ts': headed(docblock, B_PLAIN) },
      plugins: importing,
      edit: FURTHER_EDIT,
    },
    {
      what: 'a transform inlines a file and reports it read, and that file changes',
      files: {
        'hidden.ts': 'export const h = 2;\n',
        'a.spec.ts': A_PLAIN,
        'b.spec.ts': headed(docblock, B_PLAIN),
      },
      plugins: reporting,
      edit: HIDDEN_EDIT,
    },
    {
      what: 'a resolver sends an import the spec file names to another file, and that file changes',
      files: {
        'dep.ts': 'export const v = 2;\n',
        'other.ts': 'export const v = 2;\n',
        'a.spec.ts': A_PLAIN,
        'b.spec.ts': headed(
          docblock,
          "import { expect, it } from 'vitest';\nimport { v } from './dep';\nit('two', () => expect(v).toBe(2));\n",
        ),
      },
      plugins: redirecting,
      edit: ['other.ts', 'export const v = 3;\n'] as [string, string],
    },
  ] as const;

describe(
  'a spec file whose docblock picks the other vite environment than its project',
  { timeout: 600_000 },
  () => {
    for (const side of SIDES) {
      const test = { environment: side.project };
      const where = `a ${side.project} project, a spec file that asks for ${side.docblock}`;
      const only: Acting = (n) => n === (side.runs satisfies Environment);
      const both: Acting = (n) => n === 'client' || n === 'ssr';

      for (const s of shapes(side.docblock)) {
        it(`${where}: reruns it when, in its own environment only, ${s.what}`, async () => {
          const d = await differential(
            {
              files: s.files,
              plugins: () => s.plugins(only),
              edit: s.edit,
              test,
            },
            `${side.project} only ${s.what}`,
          );
          expect(d.full.states['two']).toBe('failed');
          expect(d.wrong).toEqual([]);
        });

        it(`${where}: reruns it when, in both environments, ${s.what}`, async () => {
          const d = await differential(
            {
              files: s.files,
              plugins: () => s.plugins(both),
              edit: s.edit,
              test,
            },
            `${side.project} both ${s.what}`,
          );
          expect(d.full.states['two']).toBe('failed');
          expect(d.wrong).toEqual([]);
        });
      }

      it(`${where}: with no plugin, runs that spec file every time while the project's other spec files are still cached on run 2`, async () => {
        const d = await differential(
          {
            files: {
              ...FURTHER,
              'b.spec.ts': headed(side.docblock, B_DEP),
            },
            plugins: () => ({ before: [], after: [] }),
            edit: FURTHER_EDIT,
            test,
          },
          `${side.project} no plugin`,
        );
        expect(said(d.second, ONE_CACHED)).toHaveLength(1);
        expect(said(d.third, ONE_CACHED)).toHaveLength(1);
        expect(d.full.states['two']).toBe('failed');
        expect(d.wrong).toEqual([]);
      });
    }

    const custom = (name: string, vite: Environment) => ({
      [`node_modules/vitest-environment-${name}/package.json`]: JSON.stringify({
        name: `vitest-environment-${name}`,
        type: 'module',
        exports: './index.js',
      }),
      [`node_modules/vitest-environment-${name}/index.js`]: `export default { name: '${name}', viteEnvironment: '${vite}', setup() { return { teardown() {} }; } };\n`,
    });

    it("a node project, a spec file whose docblock names a custom environment that runs in the project's own vite environment: keeps it, cached on run 2", async () => {
      const d = await differential(
        {
          files: {
            ...FURTHER,
            ...custom('c-same', 'ssr'),
            'b.spec.ts': headed('c-same', B_DEP),
          },
          plugins: () => ({ before: [], after: [] }),
          edit: FURTHER_EDIT,
          test: { environment: 'node' },
        },
        'custom same',
      );
      expect(said(d.second, CACHED)).toHaveLength(1);
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
    });

    it('a node project, a spec file whose docblock names a custom environment that runs in the other vite environment: runs it every time', async () => {
      const d = await differential(
        {
          files: {
            ...FURTHER,
            ...custom('c-other', 'client'),
            'b.spec.ts': headed('c-other', B_DEP),
          },
          plugins: () => ({ before: [], after: [] }),
          edit: FURTHER_EDIT,
          test: { environment: 'node' },
        },
        'custom other',
      );
      expect(said(d.second, ONE_CACHED)).toHaveLength(1);
      expect(said(d.third, ONE_CACHED)).toHaveLength(1);
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
    });
  },
);

/** A run of the project's own config file. */
async function runConfig(dir: string) {
  const sink = new Writable({
    write(_chunk, _e, done) {
      done();
    },
  });
  const exitCode = process.exitCode;
  const v = await createVitest(
    'test',
    { root: dir, watch: false, run: true, reporters: [] },
    { logLevel: 'silent' },
    { stdout: sink, stderr: sink },
  );
  try {
    await v.start();
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
}

async function whyOf(dir: string, file: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(['why', file], dir, {
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
  });
  return { code, out, err };
}

describe('alibi why, for a spec file whose docblock picks the other vite environment than its project', () => {
  it(
    'says it ran in another environment; the other spec files, and one that raised an error outside its tests, keep their answers',
    { timeout: 300_000 },
    async () => {
      const dir = project({
        'vitest.config.mjs': `import { alibi } from ${JSON.stringify(PLUGIN)};\nexport default { plugins: [alibi()], test: { environment: 'node', include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 1 } };\n`,
        'a.spec.ts': A_PLAIN,
        'b.spec.ts': headed('happy-dom', B_PLAIN),
        'c.spec.ts':
          "import { afterAll, expect, it } from 'vitest';\nafterAll(() => {\n  throw new Error('after');\n});\nit('three', () => expect(3).toBe(3));\n",
      });
      await runConfig(dir);
      expect(await whyOf(dir, 'b.spec.ts')).toEqual({
        code: 0,
        out: [
          'b.spec.ts: every test runs',
          "  it ran in another environment than the project's, so alibi does not decide for it",
        ],
        err: [],
      });
      expect(await whyOf(dir, 'a.spec.ts')).toEqual({
        code: 0,
        out: ['a.spec.ts: nothing to run, 1 cached'],
        err: [],
      });
      expect(await whyOf(dir, 'c.spec.ts')).toEqual({
        code: 0,
        out: [
          'c.spec.ts: every test runs',
          '  last run held code alibi could not place',
        ],
        err: [],
      });
    },
  );
});
