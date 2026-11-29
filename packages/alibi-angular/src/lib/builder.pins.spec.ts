import { describe, expect, it } from 'vitest';
import {
  base,
  differ,
  edit,
  json,
  moved,
  run,
  STEP,
  write,
  type Files,
  type Ran,
} from './builder.check.support';

type Options = {
  lib?: Files;
  pkg?: object;
  test?: object;
};

const project = (options: object) =>
  json({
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
      test: { executor: STEP, options },
      plain: { executor: '@nx/angular:unit-test', options },
    },
  });

/** A workspace with one builder project `p` and a workspace package `@w/lib` it bundles through tsconfig paths. */
function workspace(files: Files, o: Options = {}): string {
  const dir = base();
  write(dir, {
    'package.json': json({ name: 'w', private: true }),
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'nx.json': json({
      targetDefaults: {
        '@nx/angular:unit-test': { options: { watch: false } },
        [STEP]: { options: { watch: false } },
      },
    }),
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
        paths: { '@w/lib': ['./packages/lib/src/index.ts'] },
      },
    }),
    'packages/p/package.json': json(o.pkg ?? { name: '@w/p' }),
    'packages/p/project.json': project(o.test ?? {}),
    'packages/p/ng-package.json': json({
      dest: '../../dist/packages/p',
      lib: { entryFile: 'src/index.ts' },
    }),
    'packages/p/src/index.ts': 'export {};\n',
    'packages/p/tsconfig.json': json({
      extends: '../../tsconfig.base.json',
      files: [],
      include: [],
    }),
    'packages/p/tsconfig.lib.json': json({
      extends: './tsconfig.json',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.spec.ts'],
    }),
    'packages/p/tsconfig.spec.json': json({
      extends: './tsconfig.json',
      compilerOptions: { types: ['vitest/globals'] },
      include: ['src/**/*.ts'],
    }),
    'packages/lib/package.json': json({ name: '@w/lib' }),
    'packages/lib/src/index.ts': 'export const lib = 1;\n',
    ...Object.fromEntries(
      Object.entries(files).map(([k, v]) => [`packages/p/src/${k}`, v]),
    ),
    ...Object.fromEntries(
      Object.entries(o.lib ?? {}).map(([k, v]) => [`packages/lib/src/${k}`, v]),
    ),
  });
  return dir;
}

const tool = (dir: string) => run(dir, 'p', true);
const full = (dir: string) => run(dir, 'p', false);

/** The run with the tool and a full run of the same tree: every test with the same state and messages. */
function same(dir: string): { tool: Ran; full: Ran } {
  const t = tool(dir);
  const f = full(dir);
  expect(f.tests.size, f.text.slice(-2000)).toBeGreaterThan(0);
  expect(differ(t, f)).toEqual([]);
  return { tool: t, full: f };
}

/** Records the tree, makes the edit, and holds the tool's report of the edited tree against a full run of it. */
function afterEdit(dir: string, change: () => void, expectMoved = true) {
  const before = same(dir);
  change();
  const after = same(dir);
  if (expectMoved) expect(moved(before.full, after.full)).not.toEqual([]);
  return { before, after };
}

const p = (path: string) => `packages/p/src/${path}`;

const COMPONENT = (decorator: string, body = '') =>
  `import { Component, Injectable, inject } from '@angular/core';\n${body}@Component(${decorator})\nexport class C {\n  n = 0;\n  readonly s = inject(Svc);\n}\n`;

const SERVICE =
  "@Injectable({ providedIn: 'root', useFactory: () => new Svc(1) })\nexport class Svc {\n  constructor(readonly v: number) {}\n}\n";

const MOUNT = `import { TestBed } from '@angular/core/testing';
import { C } from './c';
async function mount() {
  const f = TestBed.createComponent(C);
  f.detectChanges();
  await f.whenStable();
  return f;
}
`;

describe(
  'the tool under the Angular builder against a full run of the same tree',
  { timeout: 900_000 },
  () => {
    describe('an enum member edited in another file', () => {
      const fresh = () =>
        workspace({
          'kinds.ts':
            'export enum Color {\n  Red = 1,\n  Green = 2,\n}\nexport const enum Size {\n  S = 1,\n  M = 2,\n}\n',
          'use.ts':
            "import { Color, Size } from './kinds';\nexport function red() {\n  return Color.Red;\n}\nexport function small() {\n  return Size.S;\n}\n",
          'kinds.spec.ts':
            "import { red, small } from './use';\nit('red', () => {\n  expect(red()).toBe(1);\n});\nit('small', () => {\n  expect(small()).toBe(1);\n});\n",
        });
      it('a plain enum', () => {
        const dir = fresh();
        afterEdit(dir, () => edit(dir, p('kinds.ts'), 'Red = 1', 'Red = 5'));
      });
      it('a const enum', () => {
        const dir = fresh();
        afterEdit(dir, () => edit(dir, p('kinds.ts'), 'S = 1', 'S = 7'));
      });
    });

    it('a namespace that gains a name, read by a test that walks it', () => {
      const dir = workspace({
        'ns.ts': 'export const a = 1;\n',
        'walk.spec.ts':
          "import * as ns from './ns';\nit('walks', () => {\n  expect(Object.keys(ns)).toEqual(['a']);\n});\nit('other', () => {\n  expect(1).toBe(1);\n});\n",
      });
      afterEdit(dir, () =>
        edit(
          dir,
          p('ns.ts'),
          'export const a = 1;',
          'export const a = 1;\nexport const b = 2;',
        ),
      );
    });

    describe('a component', () => {
      const fresh = () =>
        workspace({
          'c.ts': COMPONENT(
            "{\n  selector: 'w-c',\n  template: '<b>one</b><i>{{ s.v }}</i><button (click)=\"n = n + 1\"></button><u class=\"x\"></u>',\n  host: { '[attr.data-n]': 'n' },\n}",
            SERVICE,
          ),
          'c.spec.ts': `${MOUNT}it('text', async () => {
  expect((await mount()).nativeElement.querySelector('b').textContent).toBe('one');
});
it('listener and host binding', async () => {
  const f = await mount();
  f.nativeElement.querySelector('button').click();
  f.detectChanges();
  await f.whenStable();
  expect(f.nativeElement.getAttribute('data-n')).toBe('1');
});
it('factory', async () => {
  expect((await mount()).nativeElement.querySelector('i').textContent).toBe('1');
});
it('plain', () => {
  expect(2).toBe(2);
});
`,
        });
      it('an inline template edited', () => {
        const dir = fresh();
        afterEdit(dir, () => edit(dir, p('c.ts'), '<b>one</b>', '<b>two</b>'));
      });
      it('a template listener edited in the decorator', () => {
        const dir = fresh();
        afterEdit(dir, () => edit(dir, p('c.ts'), 'n = n + 1', 'n = n + 2'));
      });
      it('a host binding edited in the decorator', () => {
        const dir = fresh();
        afterEdit(dir, () =>
          edit(
            dir,
            p('c.ts'),
            "'[attr.data-n]': 'n'",
            "'[attr.data-n]': 'n * 10'",
          ),
        );
      });
      it('a factory that injection runs, edited in the decorator', () => {
        const dir = fresh();
        afterEdit(dir, () => edit(dir, p('c.ts'), 'new Svc(1)', 'new Svc(3)'));
      });
    });

    describe('a component with a template file and a style file', () => {
      const fresh = () =>
        workspace({
          'c.ts': COMPONENT(
            "{\n  selector: 'w-c',\n  templateUrl: './c.html',\n  styleUrl: './c.css',\n}",
            SERVICE,
          ),
          'c.html': '<b>one</b>\n',
          'c.css': 'b {\n  color: red;\n}\n',
          'c.spec.ts': `${MOUNT}it('text', async () => {
  expect((await mount()).nativeElement.querySelector('b').textContent).toBe('one');
});
it('style', async () => {
  await mount();
  expect(document.head.innerHTML).toContain('red');
});
`,
        });
      it('the template file edited', () => {
        const dir = fresh();
        afterEdit(dir, () => edit(dir, p('c.html'), 'one', 'two'));
      });
      it('the style file edited', () => {
        const dir = fresh();
        afterEdit(dir, () => edit(dir, p('c.css'), 'red', 'blue'));
      });
      it('a second run with nothing changed reports every test from the store, and the template edit runs the tests of c.spec.ts', () => {
        const dir = fresh();
        const tests = [
          'packages/p/src/c.spec.ts > style',
          'packages/p/src/c.spec.ts > text',
        ];
        same(dir);
        const again = tool(dir);
        expect([again.code, [...again.tests.keys()].sort(), again.ran]).toEqual(
          [0, tests, []],
        );
        edit(dir, p('c.html'), 'one', 'two');
        expect(same(dir).tool.ran).toEqual(tests);
      });
    });

    it('a file of another workspace package, bundled through tsconfig paths, edited', () => {
      const dir = workspace(
        {
          'l.spec.ts':
            "import { label } from '@w/lib';\nit('label', () => {\n  expect(label()).toBe('w');\n});\nit('other', () => {\n  expect(1).toBe(1);\n});\n",
        },
        {
          lib: { 'index.ts': "export function label() {\n  return 'w';\n}\n" },
        },
      );
      afterEdit(dir, () =>
        edit(dir, 'packages/lib/src/index.ts', "return 'w';", "return 'v';"),
      );
    });

    it('a spec file added elsewhere, in a project that does not declare "sideEffects": false: every test runs', () => {
      const dir = workspace({
        'a.spec.ts': "it('a', () => {\n  expect(1).toBe(1);\n});\n",
      });
      const { after } = afterEdit(dir, () =>
        write(dir, {
          [p('deep/b.spec.ts')]: "it('b', () => {\n  expect(1).toBe(2);\n});\n",
        }),
      );
      expect(after.tool.ran).toEqual([...after.full.tests.keys()].sort());
    });

    it('a spec file added elsewhere, in a trusted project: only its own tests run', () => {
      const dir = workspace(
        { 'a.spec.ts': "it('a', () => {\n  expect(1).toBe(1);\n});\n" },
        { pkg: { name: '@w/p', sideEffects: false } },
      );
      const { after } = afterEdit(dir, () =>
        write(dir, {
          [p('deep/b.spec.ts')]: "it('b', () => {\n  expect(1).toBe(2);\n});\n",
        }),
      );
      expect(after.tool.ran).toEqual(['packages/p/src/deep/b.spec.ts > b']);
    });

    it('"sideEffects" false taken out of a trusted project: every test runs', () => {
      const dir = workspace(
        {
          'u.ts':
            '(globalThis as { u?: number }).u = 1;\nexport function u() {\n  return 1;\n}\n',
          'c2.ts':
            "import { u } from './u';\nexport function c2() {\n  return 2;\n}\n",
          'two.spec.ts':
            "import { c2 } from './c2';\nit('two', () => {\n  expect([c2(), (globalThis as { u?: number }).u]).toEqual([2, 1]);\n});\nit('other', () => {\n  expect(1).toBe(1);\n});\n",
        },
        { pkg: { name: '@w/p', sideEffects: false } },
      );
      const { after } = afterEdit(dir, () =>
        write(dir, { 'packages/p/package.json': json({ name: '@w/p' }) }),
      );
      expect(after.tool.ran).toEqual([...after.full.tests.keys()].sort());
    });

    it('a "sideEffects" flip in a package.json that did not declare it', () => {
      const dir = workspace({
        'u.ts':
          '(globalThis as { u?: number }).u = 1;\nexport function u() {\n  return 1;\n}\n',
        'c2.ts':
          "import { u } from './u';\nexport function c2() {\n  return 2;\n}\n",
        'two.spec.ts':
          "import { c2 } from './c2';\nit('two', () => {\n  expect([c2(), (globalThis as { u?: number }).u]).toEqual([2, 1]);\n});\n",
      });
      afterEdit(dir, () =>
        write(dir, {
          'packages/p/package.json': json({ name: '@w/p', sideEffects: false }),
        }),
      );
    });

    it('a builder option changed in project.json', () => {
      const dir = workspace({
        'setup.ts': '(globalThis as { k?: number }).k = 1;\n',
        'k.spec.ts':
          "it('k', () => {\n  expect((globalThis as { k?: number }).k).toBe(1);\n});\n",
      });
      afterEdit(dir, () =>
        write(dir, {
          'packages/p/project.json': project({
            setupFiles: ['packages/p/src/setup.ts'],
          }),
        }),
      );
    });

    it('a setup file edited', () => {
      const dir = workspace(
        {
          'setup.ts': '(globalThis as { k?: number }).k = 1;\n',
          'k.spec.ts':
            "it('k', () => {\n  expect((globalThis as { k?: number }).k).toBe(1);\n});\n",
        },
        { test: { setupFiles: ['packages/p/src/setup.ts'] } },
      );
      afterEdit(dir, () => edit(dir, p('setup.ts'), 'k = 1', 'k = 2'));
    });

    it('a dynamic import() of a project file whose target is edited', () => {
      const dir = workspace({
        'lazy.ts': 'export function v() {\n  return 1;\n}\n',
        'd.spec.ts':
          "it('lazy', async () => {\n  const m = await import('./lazy');\n  expect(m.v()).toBe(1);\n});\nit('other', () => {\n  expect(1).toBe(1);\n});\n",
      });
      afterEdit(dir, () => edit(dir, p('lazy.ts'), 'return 1;', 'return 2;'));
    });

    it('a test that fails, is reported from the store, and is fixed', () => {
      const dir = workspace({
        'f.ts': 'export function f() {\n  return 1;\n}\n',
        'f.spec.ts':
          "import { f } from './f';\nit('f', () => {\n  expect(f()).toBe(2);\n});\nit('other', () => {\n  expect(1).toBe(1);\n});\n",
      });
      const first = same(dir);
      expect(first.full.tests.get('packages/p/src/f.spec.ts > f')?.state).toBe(
        'failed',
      );
      same(dir);
      edit(dir, p('f.ts'), 'return 1;', 'return 2;');
      const fixed = same(dir);
      expect(fixed.tool.tests.get('packages/p/src/f.spec.ts > f')?.state).toBe(
        'passed',
      );
    });
  },
);
