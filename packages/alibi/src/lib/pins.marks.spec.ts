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
import { dirname, join, relative, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { transformWithOxc, type Plugin, type PluginOption } from 'vite';
import { createVitest, type TestCase } from 'vitest/node';
import { alibi } from './plugin';
import { environmentOf } from './run';
import { Store, storeDir } from './store';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');
/** A folder to write what each run saw into, as JSON per case. */
const DUMP = process.env['ALIBI_MARKS_DUMP'];
const VERSION = 'pins-marks';
const PREFIX = 'alibi-marks-';

type Files = Record<string, string>;
type Plugins = { before: PluginOption[]; after: PluginOption[] };
type Seen = {
  lines: string[];
  states: Record<string, string>;
  /** Per module of the project the run served, whether its served code holds a call of the tool's recorder. */
  marked: Record<string, boolean>;
  /** With a dump folder: each spec file's record as the run left it. */
  records?: Record<string, unknown>;
};

function project(files: Files): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), PREFIX)));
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
  const config = join(dir, 'vite.config.ts');
  const v = existsSync(config)
    ? await createVitest(
        'test',
        { root: dir, config, reporters: [], watch: false },
        {},
        { stdout: out, stderr: out },
      )
    : await createVitest(
        'test',
        { root: dir, config: false, reporters: [], watch: false },
        {
          root: dir,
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
    const marked: Record<string, boolean> = {};
    const p = v.projects[0]!;
    const env = p.vite.environments[environmentOf(p)];
    for (const m of env?.moduleGraph.idToModuleMap.values() ?? []) {
      const id = m.id ?? '';
      if (!id.startsWith(`${dir}/`) || id.includes('/node_modules/')) continue;
      const code = m.transformResult?.code;
      if (code !== undefined) marked[relative(dir, id)] = /__alibi_/.test(code);
    }
    const seen: Seen = { lines, states, marked };
    if (DUMP !== undefined) {
      const store = new Store(storeDir(dir));
      seen.records = Object.fromEntries(
        result.testModules.map((m) => {
          const key = relative(dir, m.moduleId);
          return [key, store.entry('p', key)?.record ?? 'no entry'];
        }),
      );
    }
    return seen;
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
}

type Case = {
  files: Files;
  plugins: () => Plugins | Promise<Plugins>;
  edit: [string, string];
  test?: Record<string, unknown>;
  /** One more run before the edit: what a run learns at its end reaches the records of the run after it. */
  settle?: boolean;
};

/** Two runs, an edit, a third run, and a full run of the third run's files on an empty store. */
async function differential(c: Case, name: string) {
  const test = c.test ?? {};
  const dir = project(c.files);
  const go = async () => run(dir, await c.plugins(), test);
  const first = await go();
  const second = await go();
  const settled = c.settle === true ? await go() : undefined;
  writeFileSync(join(dir, c.edit[0]), c.edit[1]);
  const third = await go();
  const files: Files = {};
  for (const f of Object.keys(c.files))
    files[f] = readFileSync(join(dir, f), 'utf8');
  const full = await run(project(files), await c.plugins(), test);
  const wrong = Object.keys(full.states).filter(
    (t) => third.states[t] !== full.states[t],
  );
  const got = { first, second, settled, third, full, wrong };
  if (DUMP !== undefined)
    writeFileSync(
      join(DUMP, `marks-${name.replaceAll(/[^a-z0-9]+/gi, '-')}.json`),
      JSON.stringify(got, null, 2),
    );
  return got;
}

const SPEC_F =
  "import { expect, it } from 'vitest';\nimport { f } from './dep';\nit('two', () => expect(f()).toBe(2));\n";
const SPEC_G =
  "import { expect, it } from 'vitest';\nimport { g } from './other';\nit('five', () => expect(g()).toBe(5));\n";

const FILES: Files = {
  'dep.ts': 'export function f(): number {\n  return 2;\n}\n',
  'other.ts': 'export function g(): number {\n  return 5;\n}\n',
  'b.spec.ts': SPEC_F,
  'a.spec.ts': SPEC_G,
};
const DEP_EDIT: [string, string] = [
  'dep.ts',
  'export function f(): number {\n  return 3;\n}\n',
];
const OTHER_EDIT: [string, string] = [
  'other.ts',
  'export function g(): number {\n  return 6;\n}\n',
];

const kept = (module: string) =>
  `alibi: nothing is kept for project "p": a plugin replaces the code of ${module} after alibi has marked it`;
const aside = (module: string) =>
  `alibi steps aside for this run (a plugin of project "p" replaces the code of ${module} after alibi has marked it, so alibi can't tell what its tests run): every test runs and nothing is kept.`;
const SERVED = ['dep.ts', 'other.ts'];
/** The run's own line that it kept nothing for the project, naming one of `modules`. */
const keptNothing = (lines: string[], modules = SERVED) =>
  expect(lines).toContainEqual(expect.toBeOneOf(modules.map(kept)));
/** The run's line that it steps aside, naming one of `modules`. */
const steppedAside = (lines: string[], modules = SERVED) =>
  expect(lines).toContainEqual(expect.toBeOneOf(modules.map(aside)));

/**
 * A plugin that serves, for the project's source files, its own compile of the file as it is on disk, and
 * drops the code vite hands it.
 */
const fromDisk = (o: { pre: boolean; watch: boolean; only?: string }) => {
  const p: Plugin = {
    name: 'serves the file from disk',
    async transform(_code, id) {
      if (!id.includes(`/${PREFIX}`) || id.includes('/node_modules/')) return;
      if (!id.endsWith('.ts') || id.endsWith('.spec.ts')) return;
      if (o.only !== undefined && !id.endsWith(`/${o.only}`)) return;
      if (o.watch) this.addWatchFile(id);
      const got = await transformWithOxc(readFileSync(id, 'utf8'), id, {
        lang: 'ts',
      });
      return { code: got.code, map: null };
    },
  };
  return (): Plugins =>
    o.pre
      ? { before: [{ ...p, enforce: 'pre' }], after: [] }
      : { before: [], after: [p] };
};

describe(
  'a plugin that serves a module without the marks the tool put in',
  { timeout: 600_000 },
  () => {
    for (const watch of [false, true])
      it(`after the tool, ${watch ? 'reporting' : 'not reporting'} the file it read: the first run keeps nothing, the runs after it step aside, so an edit of a function body that a test observes reruns that test`, async () => {
        const d = await differential(
          {
            files: FILES,
            plugins: fromDisk({ pre: false, watch }),
            edit: DEP_EDIT,
          },
          `after the tool watch ${watch}`,
        );
        keptNothing(d.first.lines);
        steppedAside(d.second.lines);
        steppedAside(d.third.lines);
        expect(d.full.states['two']).toBe('failed');
        expect(d.wrong).toEqual([]);
      });

    it('before the tool: the marks go in after it, and an edit of a function body reruns the test that observes it', async () => {
      const d = await differential(
        {
          files: FILES,
          plugins: fromDisk({ pre: true, watch: false }),
          edit: DEP_EDIT,
        },
        'before the tool',
      );
      expect(d.third.marked['dep.ts']).toBe(true);
      expect(d.second.lines).toContain(
        '0 ran, 2 cached (nothing they depend on changed)',
      );
      expect(d.third.lines).toContain(
        '1 ran, 1 cached (nothing they depend on changed)',
      );
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
    });

    it('for one file of several: the first run keeps nothing, the runs after it step aside, so an edit of a function body in that file reruns the test that observes it', async () => {
      const d = await differential(
        {
          files: FILES,
          plugins: fromDisk({ pre: false, watch: false, only: 'dep.ts' }),
          edit: DEP_EDIT,
        },
        'one file of several, the replaced one edited',
      );
      keptNothing(d.first.lines, ['dep.ts']);
      steppedAside(d.second.lines, ['dep.ts']);
      steppedAside(d.third.lines, ['dep.ts']);
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
    });

    it('for one file of several: the project steps aside, also for an edit of a function body in a file it leaves alone', async () => {
      const d = await differential(
        {
          files: FILES,
          plugins: fromDisk({ pre: false, watch: false, only: 'dep.ts' }),
          edit: OTHER_EDIT,
        },
        'one file of several, the other one edited',
      );
      expect(d.third.marked['other.ts']).toBe(true);
      keptNothing(d.first.lines, ['dep.ts']);
      steppedAside(d.third.lines, ['dep.ts']);
      expect(d.full.states['five']).toBe('failed');
      expect(d.wrong).toEqual([]);
    });

    it('that drops the mark of one function and keeps the others: the project steps aside, so an edit of that function body reruns the test that observes it', async () => {
      const dropsOne: Plugin = {
        name: 'drops the first mark of dep.ts',
        transform(code, id) {
          if (!id.endsWith('/dep.ts') || id.includes('/node_modules/')) return;
          return {
            code: code.replace(/globalThis\.__alibi_h\([^)]*\);?/, ''),
            map: null,
          };
        },
      };
      const d = await differential(
        {
          files: {
            ...FILES,
            'dep.ts':
              'export function f(): number {\n  return 2;\n}\nexport function h(): number {\n  return 4;\n}\n',
          },
          plugins: () => ({ before: [], after: [dropsOne] }),
          edit: [
            'dep.ts',
            'export function f(): number {\n  return 3;\n}\nexport function h(): number {\n  return 4;\n}\n',
          ],
        },
        'drops one mark',
      );
      expect(d.third.marked['dep.ts']).toBe(true);
      keptNothing(d.first.lines, ['dep.ts']);
      steppedAside(d.third.lines, ['dep.ts']);
      expect(d.full.states['two']).toBe('failed');
      expect(d.wrong).toEqual([]);
    });

    it("with vitest's file cache on: a run in which no plugin hook is called still finds the module served without the marks", async () => {
      const dir = project(FILES);
      const calls: string[] = [];
      const counts: Plugin = {
        name: 'counts the transforms',
        enforce: 'pre',
        transform(_code, id) {
          if (id.includes(`/${PREFIX}`) && !id.includes('/node_modules/'))
            calls.push(relative(dir, id));
        },
      };
      const plugins = (): Plugins => ({
        before: [counts],
        after: fromDisk({ pre: false, watch: false, only: 'dep.ts' })().after,
      });
      const test = { fsModuleCache: true, fsModuleCachePath: join(dir, '.vc') };
      keptNothing((await run(dir, plugins(), test)).lines, ['dep.ts']);
      expect(calls).toContain('dep.ts');
      rmSync(join(storeDir(dir), 'unmarked'), { recursive: true, force: true });
      calls.length = 0;
      const second = await run(dir, plugins(), test);
      expect(calls).toEqual([]);
      keptNothing(second.lines, ['dep.ts']);
    });

    it('after the plugin is taken out of the config file: the next run decides again, and the run after it reuses its results', async () => {
      const config = (plugins: string) =>
        [
          "import { readFileSync } from 'node:fs';",
          "import { transformWithOxc } from 'vite';",
          `import { alibi } from ${JSON.stringify(resolve(import.meta.dirname, 'plugin.ts'))};`,
          'const replaces = {',
          "  name: 'serves dep.ts from disk',",
          '  async transform(_code, id) {',
          "    if (!id.endsWith('/dep.ts') || id.includes('/node_modules/')) return;",
          "    const got = await transformWithOxc(readFileSync(id, 'utf8'), id, { lang: 'ts' });",
          '    return { code: got.code, map: null };',
          '  },',
          '};',
          'export default {',
          "  root: import.meta.dirname, cacheDir: import.meta.dirname + '/.vite', logLevel: 'silent',",
          `  plugins: [${plugins}],`,
          "  test: { name: 'p', include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 1 },",
          '};',
          '',
        ].join('\n');
      const dir = project({
        ...FILES,
        'vite.config.ts': config(`alibi({}, '${VERSION}'), replaces`),
      });
      const none = (): Plugins => ({ before: [], after: [] });
      keptNothing((await run(dir, none(), {})).lines, ['dep.ts']);
      steppedAside((await run(dir, none(), {})).lines, ['dep.ts']);
      writeFileSync(
        join(dir, 'vite.config.ts'),
        config(`alibi({}, '${VERSION}')`),
      );
      const decided = await run(dir, none(), {});
      expect(decided.lines.filter((l) => l.startsWith('alibi'))).toEqual([]);
      expect(Object.values(decided.states)).toEqual(['passed', 'passed']);
      expect((await run(dir, none(), {})).lines).toContain(
        '0 ran, 2 cached (nothing they depend on changed)',
      );
    });
  },
);

const SHAPES: Files = {
  'shapes.ts': [
    'export class Box {',
    '  constructor(private v = 1) {}',
    '  get value() { return this.v; }',
    '  twice(): number { return this.v * 2; }',
    '  static of(n: number) { return new Box(n); }',
    '}',
    'export const add = (a: number, b = 2) => a + b;',
    'export const ops = { neg(x: number) { return -x; }, sq: (x: number) => x * x };',
    'export function outer() { function inner() { return 3; } return inner(); }',
    "export default function () { return 'd'; }",
    '',
  ].join('\n'),
  'types.ts': 'export type T = { a: number };\nexport const v = 2;\n',
  'shapes.spec.ts': [
    "import { beforeEach, describe, expect, it } from 'vitest';",
    "import def, { Box, add, ops, outer } from './shapes';",
    "import { v, type T } from './types';",
    'let n = 0;',
    'beforeEach(() => { n++; });',
    "describe('box', () => {",
    "  it('twice', () => expect(Box.of(3).twice()).toBe(6));",
    "  it('value', function () { expect(new Box().value).toBe(1); });",
    '});',
    "it('add', async () => { const t: T = { a: v }; expect(add(t.a - 1)).toBe(3); });",
    "it('ops', () => { expect([ops.neg(1), ops.sq(2), outer(), def(), n > 0]).toEqual([-1, 4, 3, 'd', true]); });",
    '',
  ].join('\n'),
};

describe(
  'a project whose plugins keep the marks the tool put in',
  { timeout: 600_000 },
  () => {
    it('classes, methods, arrows, nested functions and suites: the second run reuses every result', async () => {
      const dir = project(SHAPES);
      const none = (): Plugins => ({ before: [], after: [] });
      const first = await run(dir, none(), {});
      expect(first.lines).toEqual([]);
      expect(Object.values(first.states)).toEqual([
        'passed',
        'passed',
        'passed',
        'passed',
      ]);
      expect((await run(dir, none(), {})).lines).toEqual([
        '0 ran, 4 cached (nothing they depend on changed)',
      ]);
    });
  },
);

const NG_TSCONFIG = `{
  "compilerOptions": {
    "strict": true,
    "target": "ES2022",
    "module": "esnext",
    "moduleResolution": "bundler",
    "experimentalDecorators": true,
    "isolatedModules": true,
    "useDefineForClassFields": false,
    "skipLibCheck": true,
    "lib": ["dom", "es2022"],
    "types": ["vitest/globals"]
  }
}
`;

const INLINE = `import { Component } from '@angular/core';

@Component({
  selector: 'p-inline',
  template: '<p>{{ text() }}</p>',
})
export class InlineComponent {
  text() {
    return 'hello inline';
  }
}
`;

const NG_FILES: Files = {
  'tsconfig.json': NG_TSCONFIG,
  'tsconfig.spec.json':
    '{ "extends": "./tsconfig.json", "include": ["src/**/*.ts"] }\n',
  'src/test-setup.ts': `import '@angular/compiler';
import { getTestBed } from '@angular/core/testing';
import { BrowserTestingModule, platformBrowserTesting } from '@angular/platform-browser/testing';

getTestBed().initTestEnvironment(BrowserTestingModule, platformBrowserTesting(), {
  teardown: { destroyAfterEach: true },
});
`,
  'src/inline.component.ts': INLINE,
  'src/inline.component.spec.ts': `import { TestBed } from '@angular/core/testing';
import { InlineComponent } from './inline.component';

it('greets', () => {
  const f = TestBed.createComponent(InlineComponent);
  f.detectChanges();
  expect(f.nativeElement.textContent.trim()).toBe('hello inline');
});
`,
};

const NG_CONFIG = `import angular from '@analogjs/vite-plugin-angular';
import { defineConfig } from 'vite';
import { alibi } from ${JSON.stringify(resolve(import.meta.dirname, 'plugin.ts'))};

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: import.meta.dirname + '/.vite',
  logLevel: 'silent',
  plugins: [angular(), alibi({}, '${VERSION}')],
  test: {
    name: 'p',
    environment: 'happy-dom',
    setupFiles: ['src/test-setup.ts'],
    globals: true,
    include: ['src/**/*.spec.ts'],
    fsModuleCache: false,
    maxWorkers: 1,
    pool: 'forks',
  },
});
`;

describe(
  'the Angular vite plugin, in the forks pool',
  { timeout: 600_000 },
  () => {
    it('the first run keeps nothing and the runs after it step aside, so an edit of a component method body reruns the test that renders it', async () => {
      const d = await differential(
        {
          files: { ...NG_FILES, 'vite.config.ts': NG_CONFIG },
          plugins: () => ({ before: [], after: [] }),
          edit: [
            'src/inline.component.ts',
            INLINE.replace("'hello inline'", "'hello inline!'"),
          ],
          settle: true,
        },
        'angular inline method body',
      );
      const ng = [
        'src/inline.component.ts',
        'src/inline.component.spec.ts',
        'src/test-setup.ts',
      ];
      keptNothing(d.first.lines, ng);
      steppedAside(d.third.lines, ng);
      expect(d.full.states['greets']).toBe('failed');
      expect(d.wrong).toEqual([]);
    });
  },
);
