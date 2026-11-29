import {
  parse,
  resolveAll,
  specifiers,
  tree,
  type FileSummary,
  type Pipeline,
  type Project,
  type Tree,
} from '@mmstack/alibi/addon';
import { knownGlobals, summarize } from '@mmstack/alibi/testing';
import {
  bundledPipeline,
  layoutPart,
  namedBy,
  tsconfigPaths,
  untrustedOf,
  type Disk,
} from './placed';
import { BUILT_FACTS } from './bundled';

const OPTIONS = { known: knownGlobals(true), runnerGlobals: true };
const ROOT = '/w/packages/a';

type Files = Record<string, string>;

function disk(
  files: Files,
): Disk & { read(path: string): Uint8Array | undefined } {
  return {
    isFile: (p) => p in files,
    isDir: (p) => Object.keys(files).some((f) => f.startsWith(`${p}/`)),
    text: (p) => files[p],
    real: (p) => p,
    read: (p) => (p in files ? new TextEncoder().encode(files[p]) : undefined),
  };
}

/**
 * A builder project from files under `src/` of `/w/packages/a`, its spec files those the builder is handed;
 * `outside` files by their absolute paths, and the id the run's resolution answers for a bare specifier.
 */
async function project(
  files: Files,
  paths: Record<string, string[]> = {},
  exclude: string[] = [],
  o: { outside?: Files; ask?: Record<string, string> } = {},
): Promise<Project> {
  const all: Files = {
    '/w/tsconfig.base.json': JSON.stringify({ compilerOptions: { paths } }),
    ...o.outside,
  };
  for (const [k, v] of Object.entries(files)) all[`${ROOT}/src/${k}`] = v;
  const d = disk(all);
  const summaryOf = (abs: string) => {
    const parsed = parse(abs.slice(ROOT.length + 1), all[abs] ?? '');
    return parsed && summarize(parsed, OPTIONS);
  };
  const summaries = new Map<string, FileSummary | 'does not parse'>();
  for (const abs of Object.keys(all))
    if (abs.startsWith(`${ROOT}/`) && abs.endsWith('.ts'))
      summaries.set(
        abs.slice(ROOT.length + 1),
        summaryOf(abs) ?? 'does not parse',
      );
  const base: Pipeline = {
    ask: async (spec) => {
      const id = o.ask?.[spec];
      return id === undefined ? null : { id };
    },
    externalized: () => true,
    read: d.read,
    specifiers: (abs) => {
      const s = summaryOf(abs);
      return s ? specifiers(s) : [];
    },
  };
  const pairs: [string, string][] = [];
  for (const [key, s] of summaries)
    if (s !== 'does not parse')
      for (const spec of specifiers(s)) pairs.push([key, spec]);
  const res = await resolveAll({
    root: ROOT,
    workspace: '/w',
    env: 'e',
    files: [...summaries.keys()],
    pairs,
    pipeline: bundledPipeline(
      base,
      tsconfigPaths('/w/tsconfig.base.json', d.text),
      d,
    ),
  });
  return {
    files: summaries,
    resolve: res.targets,
    specs: [...summaries.keys()]
      .filter((k) => k.endsWith('.spec.ts') && !exclude.includes(k))
      .reverse(),
    setup: [],
    facts: BUILT_FACTS,
    installed: res.installed,
  };
}

const keyOf = async (
  files: Files,
  paths?: Record<string, string[]>,
  exclude?: string[],
) => tree(await project(files, paths, exclude)).layoutKey();

const LOG =
  'export const log = (n: string) => ((globalThis as any).__l ??= []).push(n);\n';

/** The probe the real builder was measured on, as files. */
const BASE: Files = {
  'log.ts': LOG,
  'one.spec.ts':
    "import { a } from './a';\nimport { b } from './b';\nit('one', () => {\n  expect(a() + b()).toBeTruthy();\n});\n",
  'two.spec.ts':
    "import { b } from './b';\nimport { c } from './c';\nimport * as ns from './ns';\nit('two', () => {\n  expect(b() + c() + Object.keys(ns).length).toBeTruthy();\n});\n",
  'three.spec.ts':
    "import { d } from './d';\nimport { useLater } from './later';\nimport { W } from './w';\nit('three', async () => {\n  expect(d() + (await useLater()) + (W ? 1 : 0)).toBeTruthy();\n});\n",
  'a.ts':
    "import { log } from './log';\nimport { b } from './b';\nimport { c } from './c';\nlog('a');\nexport function a() {\n  return b() + c() + 1;\n}\n",
  'b.ts':
    "import { log } from './log';\nlog('b');\nexport function b() {\n  return 2;\n}\nexport const B0 = 1;\nexport const bf = () => {\n  return 9;\n};\n",
  'c.ts':
    "import { log } from './log';\nlog('c');\nexport function c() {\n  return 3;\n}\n",
  'd.ts':
    "import { log } from './log';\nimport { u } from './u';\nlog('d');\nexport function d() {\n  return u();\n}\n",
  'u.ts':
    "import { log } from './log';\nlog('u');\nexport function u() {\n  return 4;\n}\n",
  'ns.ts': "export * from './e';\nexport { f } from './f';\n",
  'e.ts': "import { log } from './log';\nlog('e');\nexport const ev = 1;\n",
  'f.ts': 'export const f = () => 6;\n',
  'g.ts': "import { log } from './log';\nlog('g');\nexport const gv = 7;\n",
  'c2.ts':
    "import { log } from './log';\nimport { u } from './u';\nlog('c2');\nexport function c2() {\n  return 8;\n}\n",
  'later.ts':
    "export async function useLater() {\n  const m = await import('./dyn');\n  return m.dv();\n}\n",
  'dyn.ts':
    "import { log } from './log';\nlog('dyn');\nexport const dv = () => 5;\n",
  'w.ts':
    "import { Component } from '@angular/core';\n@Component({ selector: 'w-x', template: '<p>hi</p>' })\nexport class W {}\n",
  'alt1.ts': 'export const alt = 1;\n',
  'alt2.ts': 'export const alt = 2;\n',
};

const edit = (files: Files, name: string, from: string, to: string): Files => {
  const text = files[name];
  if (text === undefined || !text.includes(from))
    throw new Error(`${name}: ${from}`);
  return { ...files, [name]: text.replace(from, to) };
};

/** two.spec also loads `c2.ts`, which imports `u` without using it. */
const VIA_C2 = edit(
  edit(
    BASE,
    'two.spec.ts',
    "import { c } from './c';",
    "import { c } from './c';\nimport { c2 } from './c2';",
  ),
  'two.spec.ts',
  'b() + c()',
  'b() + c() + c2()',
);

/**
 * Edits measured on the real builder with splitting on: whether the build's layout moved, and whether the key
 * moves. A key that moves where the layout did not is coarse and sound; the other way round is a wrong report.
 */
const MEASURED: {
  edit: string;
  before: Files;
  after: Files;
  layout: boolean;
  key: boolean;
}[] = [
  {
    edit: 'a function body',
    before: BASE,
    after: edit(BASE, 'b.ts', 'return 2;', 'return 2 + 20;'),
    layout: false,
    key: false,
  },
  {
    edit: 'a function body that refers to the same names after',
    before: BASE,
    after: edit(
      BASE,
      'a.ts',
      'return b() + c() + 1;',
      'return b() * c() + 10;',
    ),
    layout: false,
    key: false,
  },
  {
    edit: 'a body reads another member of a namespace import',
    before: edit(BASE, 'two.spec.ts', 'Object.keys(ns).length', 'ns.ev'),
    after: edit(BASE, 'two.spec.ts', 'Object.keys(ns).length', 'ns.f()'),
    layout: true,
    key: true,
  },
  {
    edit: 'an unused declaration that refers to an import becomes a call of it',
    before: edit(
      edit(
        BASE,
        'b.ts',
        "import { log } from './log';",
        "import { log } from './log';\nimport { u } from './u';",
      ),
      'b.ts',
      'export const B0 = 1;',
      'export const B0 = 1;\nexport const kb = u;',
    ),
    after: edit(
      edit(
        BASE,
        'b.ts',
        "import { log } from './log';",
        "import { log } from './log';\nimport { u } from './u';",
      ),
      'b.ts',
      'export const B0 = 1;',
      'export const B0 = 1;\nexport const kb = u();',
    ),
    layout: true,
    key: true,
  },
  {
    edit: 'the body of a function held by a const',
    before: BASE,
    after: edit(BASE, 'b.ts', 'return 9;', 'return 9 + 1;'),
    layout: false,
    key: false,
  },
  {
    edit: 'a declaration’s initializer',
    before: BASE,
    after: edit(BASE, 'b.ts', 'B0 = 1', 'B0 = 7'),
    layout: false,
    key: false,
  },
  {
    edit: 'an inline template',
    before: BASE,
    after: edit(BASE, 'w.ts', '<p>hi</p>', '<p>hello</p>'),
    layout: false,
    key: false,
  },
  {
    edit: 'a comment',
    before: BASE,
    after: edit(BASE, 'a.ts', "log('a');", "// a note\nlog('a');"),
    layout: false,
    key: false,
  },
  {
    edit: 'an import added in a spec file',
    before: BASE,
    after: edit(
      edit(
        BASE,
        'one.spec.ts',
        "import { b } from './b';",
        "import { b } from './b';\nimport { c } from './c';",
      ),
      'one.spec.ts',
      'a() + b()',
      'a() + b() + c()',
    ),
    layout: false,
    key: true,
  },
  {
    edit: 'an import removed from a spec file',
    before: BASE,
    after: edit(
      edit(BASE, 'two.spec.ts', "import * as ns from './ns';\n", ''),
      'two.spec.ts',
      ' + Object.keys(ns).length',
      '',
    ),
    layout: true,
    key: true,
  },
  {
    edit: 'imports reordered in a spec file',
    before: BASE,
    after: edit(
      BASE,
      'two.spec.ts',
      "import { b } from './b';\nimport { c } from './c';",
      "import { c } from './c';\nimport { b } from './b';",
    ),
    layout: false,
    key: true,
  },
  {
    edit: 'an import added in a shared file',
    before: BASE,
    after: edit(
      edit(
        BASE,
        'c.ts',
        "import { log } from './log';",
        "import { log } from './log';\nimport { u } from './u';",
      ),
      'c.ts',
      'return 3;',
      'return 3 + u();',
    ),
    layout: true,
    key: true,
  },
  {
    edit: 'imports reordered in a shared file',
    before: BASE,
    after: edit(
      BASE,
      'a.ts',
      "import { b } from './b';\nimport { c } from './c';",
      "import { c } from './c';\nimport { b } from './b';",
    ),
    layout: true,
    key: true,
  },
  {
    edit: 'a re-export added',
    before: BASE,
    after: edit(
      BASE,
      'ns.ts',
      "export { f } from './f';",
      "export { f } from './f';\nexport { u } from './u';",
    ),
    layout: true,
    key: true,
  },
  {
    edit: 'an export * added',
    before: BASE,
    after: edit(
      BASE,
      'ns.ts',
      "export { f } from './f';",
      "export { f } from './f';\nexport * from './g';",
    ),
    layout: true,
    key: true,
  },
  {
    edit: 'a literal import() added in a function body',
    before: BASE,
    after: edit(BASE, 'c.ts', 'return 3;', "void import('./g');\n  return 3;"),
    layout: true,
    key: true,
  },
  {
    edit: 'a computed import() added in a function body',
    before: BASE,
    after: edit(
      BASE,
      'c.ts',
      'return 3;',
      "const n = './g';\n  void import(n);\n  return 3;",
    ),
    layout: false,
    key: false,
  },
  {
    edit: 'a spec file added',
    before: BASE,
    after: {
      ...BASE,
      'four.spec.ts':
        "import { c } from './c';\nit('four', () => {\n  expect(c()).toBeTruthy();\n});\n",
    },
    layout: true,
    key: true,
  },
  {
    edit: 'a spec file renamed',
    before: BASE,
    after: Object.fromEntries(
      Object.entries(BASE).map(([k, v]) => [
        k === 'one.spec.ts' ? 'uno.spec.ts' : k,
        v,
      ]),
    ),
    layout: true,
    key: true,
  },
  {
    edit: 'a module emptied, only types left',
    before: BASE,
    after: edit(
      BASE,
      'e.ts',
      "import { log } from './log';\nlog('e');\nexport const ev = 1;\n",
      'export type E = number;\n',
    ),
    layout: true,
    key: true,
  },
  {
    edit: 'a body edit that leaves an export unused',
    before: BASE,
    after: edit(BASE, 'd.ts', 'return u();', 'return 4;'),
    layout: true,
    key: true,
  },
  {
    edit: 'a used pure file gains a side effect',
    before: BASE,
    after: edit(
      BASE,
      'f.ts',
      'export const f',
      "console.log('f');\nexport const f",
    ),
    layout: false,
    key: true,
  },
  {
    edit: 'a body edit in a shared file starts using a name another spec already uses',
    before: VIA_C2,
    after: edit(VIA_C2, 'c2.ts', 'return 8;', 'return 8 + u();'),
    layout: false,
    key: true,
  },
  {
    edit: 'a body edit stops using a name, and another spec reaches its module only through an unused import',
    before: VIA_C2,
    after: edit(VIA_C2, 'd.ts', 'return u();', 'return 4;'),
    layout: true,
    key: true,
  },
];

describe('the layout key of a builder project', () => {
  it.each(MEASURED)(
    '$edit: the key moves exactly as measured, and wherever the layout moved',
    async (row) => {
      const moved = (await keyOf(row.before)) !== (await keyOf(row.after));
      expect(moved).toBe(row.key);
      if (row.layout) expect(moved).toBe(true);
    },
  );

  it('the same files give the same key, whatever order the builder lists the spec files in', async () => {
    const p = await project(BASE);
    const again = { ...p, specs: [...p.specs].reverse() };
    expect(tree(again).layoutKey()).toBe(tree(p).layoutKey());
    expect(tree(p).layoutKey()).toBe(await keyOf(BASE));
  });

  it('a spec file removed, or excluded by the builder, moves the key the same way', async () => {
    const { ['three.spec.ts']: _, ...rest } = BASE;
    const removed = await keyOf(rest);
    expect(removed).not.toBe(await keyOf(BASE));
    const excluded = tree(
      await project(BASE, {}, ['src/three.spec.ts']),
    ).layout();
    expect(excluded.specs).toEqual(['src/one.spec.ts', 'src/two.spec.ts']);
    expect(excluded.files.map((f) => f.path)).not.toContain(
      'src/three.spec.ts',
    );
  });

  it('a paths entry pointed at another file moves the key; the same entry twice does not', async () => {
    const files = edit(
      edit(
        BASE,
        'one.spec.ts',
        "import { b } from './b';",
        "import { b } from './b';\nimport { alt } from '@m/alt';",
      ),
      'one.spec.ts',
      'a() + b()',
      'a() + b() + alt',
    );
    const at = (file: string) => ({ '@m/alt': [`./packages/a/src/${file}`] });
    expect(await keyOf(files, at('alt1.ts'))).not.toBe(
      await keyOf(files, at('alt2.ts')),
    );
    expect(await keyOf(files, at('alt1.ts'))).toBe(
      await keyOf(files, at('alt1.ts')),
    );
  });

  it('holds every file the spec files reach, through import() too, and nothing they do not', async () => {
    const t = tree(await project(BASE));
    const files = t.layout().files.map((f) => f.path);
    expect(files).toContain('src/dyn.ts');
    expect(files).toContain('src/u.ts');
    expect(files).not.toContain('src/g.ts');
    expect(files).not.toContain('src/c2.ts');
    const later = t.layout().files.find((f) => f.path === 'src/later.ts')!;
    expect(later.dynamic).toEqual([['./dyn', 'src/dyn.ts']]);
  });
});

/** A cycle in which `c3.ts` reads `c1.ts`'s `K1` while it loads. */
const CYCLE: Files = {
  'c1.ts':
    "import { c2 } from './c2';\nexport const K1 = 'one';\nexport function c1() {\n  return typeof c2;\n}\n",
  'c2.ts':
    "import { c3 } from './c3';\nexport function c2() {\n  return typeof c3;\n}\n",
  'c3.ts':
    "import { c1, K1 } from './c1';\nexport const k3 = K1;\nexport function c3() {\n  return typeof c1 + k3;\n}\n",
  'self.ts': "import * as me from './self';\nexport const s = () => me;\n",
  'free.ts': "import { c1 } from './c1';\nexport const f = () => c1();\n",
  'one.spec.ts':
    "import { c1 } from './c1';\nimport { f } from './free';\nit('one', () => {\n  expect(c1() + f()).toBeTruthy();\n});\n",
  'two.spec.ts':
    "import { s } from './self';\nit('two', () => {\n  expect(s()).toBeTruthy();\n});\n",
};

describe('import cycles among what the spec files reach', () => {
  it('each cycle once, its files sorted; a file that imports itself is one; a file that only imports into a cycle is none', async () => {
    const t = tree(await project(CYCLE));
    expect(t.cycles(['src/one.spec.ts', 'src/two.spec.ts'])).toEqual([
      ['src/c1.ts', 'src/c2.ts', 'src/c3.ts'],
      ['src/self.ts'],
    ]);
    expect(t.cycles(['src/one.spec.ts'])).toEqual([
      ['src/c1.ts', 'src/c2.ts', 'src/c3.ts'],
    ]);
  });

  it('none in files that only import in one direction', async () => {
    const t = tree(await project(BASE));
    expect(t.cycles(t.p.specs)).toEqual([]);
  });
});

const NONE = JSON.stringify({ name: 'a', sideEffects: false });

/** The `package.json` files of the workspace, by path, for a reader of files. */
const reader = (pkgs: Files) => (path: string) => pkgs[path];

describe('a project is trusted when every file its spec files reach declares "sideEffects": false', () => {
  it('trusted: no layout key, no package in the key; untrusted: the first file and its package, and the whole layout', async () => {
    const t = tree(await project(BASE));
    const trusted = reader({ '/w/packages/a/package.json': NONE });
    expect(untrustedOf(t, ROOT, '/w', trusted)).toBeUndefined();
    expect(layoutPart(t, ROOT, '/w', trusted)).toEqual({
      key: undefined,
      packages: [],
      untrusted: undefined,
      cycles: [],
    });
    for (const value of [true, ['*.css'], 'false', undefined]) {
      const read = reader({
        '/w/packages/a/package.json': JSON.stringify({
          name: 'a',
          sideEffects: value,
        }),
      });
      const part = layoutPart(t, ROOT, '/w', read);
      expect(part.untrusted).toEqual({
        file: `${ROOT}/src/a.ts`,
        package: '/w/packages/a/package.json',
      });
      expect(part.key).toBe(t.layoutKey(value !== undefined));
      expect(part.packages).toEqual(['/w/packages/a/package.json']);
    }
    expect(untrustedOf(t, ROOT, '/w', reader({}))).toEqual({
      file: `${ROOT}/src/a.ts`,
      package: undefined,
    });
    expect(
      untrustedOf(t, ROOT, '/w', reader({ '/w/package.json': NONE })),
    ).toBeUndefined();
    expect(
      untrustedOf(
        t,
        ROOT,
        '/w',
        reader({ '/w/packages/a/package.json': '{ "sideEffects": false' }),
      )?.package,
    ).toBe('/w/packages/a/package.json');
  });

  it('a trusted project that reaches a cycle keeps the spec files and the imports in its key, not the exports or the names', async () => {
    const read = reader({ '/w/packages/a/package.json': NONE });
    const part = async (files: Files) =>
      layoutPart(tree(await project(files)), ROOT, '/w', read).key;
    const base = await part(CYCLE);
    expect(base).toBeDefined();
    expect(
      await part({ ...CYCLE, 'three.spec.ts': "it('t', () => {});\n" }),
    ).not.toBe(base);
    expect(
      await part(
        edit(
          CYCLE,
          'free.ts',
          "import { c1 } from './c1';",
          "import { c1 } from './c1';\nimport { c2 } from './c2';",
        ),
      ),
    ).not.toBe(base);
    expect(
      await part(
        edit(
          CYCLE,
          'c3.ts',
          'export function c3',
          'export const more = 1;\nexport function c3',
        ),
      ),
    ).toBe(base);
    expect(await part(edit(CYCLE, 'free.ts', 'c1()', '1'))).toBe(base);
  });

  it('without a cycle, a spec file added, an import added and an export added each leave the trusted key as it was', async () => {
    const read = reader({ '/w/packages/a/package.json': NONE });
    const part = async (files: Files) =>
      layoutPart(tree(await project(files)), ROOT, '/w', read);
    const base = await part(BASE);
    for (const files of [
      {
        ...BASE,
        'four.spec.ts':
          "import { c } from './c';\nit('f', () => {\n  expect(c()).toBe(3);\n});\n",
      },
      edit(
        BASE,
        'c.ts',
        "import { log } from './log';",
        "import { log } from './log';\nimport { u } from './u';",
      ),
      edit(
        BASE,
        'ns.ts',
        "export { f } from './f';",
        "export { f } from './f';\nexport { u } from './u';",
      ),
    ])
      expect(await part(files)).toEqual(base);
  });
});

const NM = '/w/node_modules/@fake';

const pkgJson = (name: string, field?: unknown) =>
  JSON.stringify({
    name,
    version: '1.0.0',
    ...(field === undefined ? {} : { sideEffects: field }),
  });

const uses = (spec: string): Files => ({
  'a.spec.ts': `import { v } from '${spec}';\nit('a', () => {\n  expect(v).toBe(1);\n});\n`,
});

/** What untrustedOf says of a project whose bare specifiers resolve as `ask` says, with `outside` on disk. */
async function installed(
  files: Files,
  outside: Files,
  ask: Record<string, string>,
) {
  const t = tree(await project(files, {}, [], { outside, ask }));
  return untrustedOf(
    t,
    ROOT,
    '/w',
    reader({ '/w/packages/a/package.json': NONE, ...outside }),
  );
}

/** esbuild 0.28.2 keeping a side-effect-only import of the file, vite 8.3.8's filter matching it: measured. */
const MATCHED: [string, string, boolean, boolean][] = [
  ['**/global/*.js', 'global/x.js', true, true],
  ['**/global/*.js', 'locales/global/fr.js', true, true],
  ['**/global/*.js', 'a/global/c/d.js', false, false],
  ['**/global/*.js', 'global.js', false, false],
  ['**/global/*.js', 'xglobal/y.js', false, false],
  ['**/global/*.js', 'global/.dot.js', true, true],
  ['**/global/*.js', 'global/x.mjs', false, false],
  ['closure-locale.*', 'closure-locale.js', true, true],
  ['closure-locale.*', 'sub/closure-locale.mjs', true, true],
  ['closure-locale.*', 'closure-locale.x.js', true, true],
  ['closure-locale.*', 'xclosure-locale.js', false, false],
  ['./src/a.js', 'src/a.js', true, true],
  ['./src/a.js', 'lib/src/a.js', false, false],
  ['src/*.js', 'src/b.js', true, true],
  ['src/*.js', 'x/src/b.js', false, false],
  ['src/*.js', 'src/deep/b.js', false, false],
  ['src/?.js', 'src/c.js', true, true],
  ['src/?.js', 'src/cc.js', false, false],
  ['{a,b}.js', 'a.js', false, true],
  ['{a,b}.js', 'b.js', false, true],
  ['{a,b}.js', 'c.js', false, false],
  ['src/[ab]1.js', 'src/a1.js', false, true],
  ['src/[ab]1.js', 'src/c1.js', false, false],
  ['**/pkgname/src/*.js', 'src/z.js', false, true],
  ['*.js', 'top.js', true, true],
  ['*.js', 'deep/deeper/top2.js', true, true],
  ['src/**', 'src/q/r.js', true, true],
  ['src/**', 'src/s.js', true, true],
  ['/abs.js', 'abs.js', true, false],
  ['SRC/u.js', 'src/u.js', false, false],
  ['src/**/x.js', 'src/x.js', true, true],
  ['src/**/x.js', 'src/a/b/x.js', true, true],
  ['src/**/x.js', 'srcx/x.js', false, false],
  ['a**b.js', 'aZZb.js', true, true],
  ['a**b.js', 'a/q/b.js', false, false],
  ['**', 'any.js', true, true],
  ['**', 'd/e.js', true, true],
  ['./src/', 'src/f.js', false, false],
  ['lib/../src/g.js', 'src/g.js', true, true],
  ['src//h.js', 'src/h.js', true, true],
  ['x+y(1).js', 'x+y(1).js', true, false],
  ['*.{js}', 'k.js', false, false],
  ['!(n).js', 'm.js', false, true],
];

describe('an installed package the spec files import speaks for the file the import resolves to', () => {
  const X = {
    [`${NM}/x/index.js`]: 'export const v = 1;\n',
  };
  const ASK_X = { '@fake/x': `${NM}/x/index.js` };

  it.each([
    [false, true],
    [true, false],
    [undefined, false],
    ['false', false],
    [[1], false],
    [{}, false],
  ] as const)('"sideEffects": %j: trusted %s', async (field, trusted) => {
    const got = await installed(
      uses('@fake/x'),
      { ...X, [`${NM}/x/package.json`]: pkgJson('@fake/x', field) },
      ASK_X,
    );
    expect(got).toEqual(
      trusted
        ? undefined
        : { file: `${NM}/x/index.js`, package: `${NM}/x/package.json` },
    );
  });

  it('an array: trusted unless one of its patterns names the file the import resolves to', async () => {
    const C = {
      [`${NM}/c/package.json`]: pkgJson('@fake/c', [
        '**/global/*.js',
        '**/closure-locale.*',
      ]),
      [`${NM}/c/fesm2022/c.mjs`]: 'export const v = 1;\n',
      [`${NM}/c/locales/global/fr.js`]: 'export const v = 1;\n',
      [`${NM}/c/locales/fr.js`]: 'export const v = 1;\n',
      [`${NM}/c/closure-locale.js`]: 'export const v = 1;\n',
    };
    const ask = {
      '@fake/c': `${NM}/c/fesm2022/c.mjs`,
      '@fake/c/locales/fr': `${NM}/c/locales/fr.js`,
      '@fake/c/locales/global/fr': `${NM}/c/locales/global/fr.js`,
      '@fake/c/closure-locale': `${NM}/c/closure-locale.js`,
    };
    expect(await installed(uses('@fake/c'), C, ask)).toBeUndefined();
    expect(await installed(uses('@fake/c/locales/fr'), C, ask)).toBeUndefined();
    for (const spec of ['@fake/c/locales/global/fr', '@fake/c/closure-locale'])
      expect(await installed(uses(spec), C, ask)).toEqual({
        file: ask[spec as keyof typeof ask],
        package: `${NM}/c/package.json`,
      });
    const empty = { ...C, [`${NM}/c/package.json`]: pkgJson('@fake/c', []) };
    expect(
      await installed(uses('@fake/c/locales/global/fr'), empty, ask),
    ).toBeUndefined();
    const odd = {
      ...C,
      [`${NM}/c/package.json`]: pkgJson('@fake/c', ['*.css', 3]),
    };
    expect((await installed(uses('@fake/c'), odd, ask))?.package).toBe(
      `${NM}/c/package.json`,
    );
  });

  it('names a file as esbuild or vite would: every measured pattern', () => {
    for (const [pattern, file, esbuild, vite] of MATCHED)
      expect([
        pattern,
        file,
        namedBy(
          [pattern],
          '/p/node_modules/pkgname',
          `/p/node_modules/pkgname/${file}`,
        ),
      ]).toEqual([pattern, file, esbuild || vite]);
  });

  it('the nearest package.json and the one of the package folder both speak', async () => {
    const files = (top: unknown, sub: unknown): Files => ({
      [`${NM}/n/package.json`]: pkgJson('@fake/n', top),
      [`${NM}/n/sub/package.json`]: pkgJson('@fake/n-sub', sub),
      [`${NM}/n/sub/index.js`]: 'export const v = 1;\n',
    });
    const ask = { '@fake/n/sub': `${NM}/n/sub/index.js` };
    expect(
      await installed(uses('@fake/n/sub'), files(false, false), ask),
    ).toBeUndefined();
    expect(
      (await installed(uses('@fake/n/sub'), files(undefined, false), ask))
        ?.package,
    ).toBe(`${NM}/n/package.json`);
    expect(
      (await installed(uses('@fake/n/sub'), files(false, undefined), ask))
        ?.package,
    ).toBe(`${NM}/n/sub/package.json`);
  });

  it("through a literal import() too; not through a file no spec file reaches; not the package's own imports", async () => {
    const none = { ...X, [`${NM}/x/package.json`]: pkgJson('@fake/x') };
    const later = {
      'a.spec.ts':
        "it('a', async () => {\n  expect((await import('@fake/x')).v).toBe(1);\n});\n",
    };
    expect(await installed(later, none, ASK_X)).toEqual({
      file: `${NM}/x/index.js`,
      package: `${NM}/x/package.json`,
    });
    const lone = {
      'a.spec.ts': "it('a', () => {\n  expect(1).toBe(1);\n});\n",
      'lone.ts': "export { v } from '@fake/x';\n",
    };
    expect(await installed(lone, none, ASK_X)).toBeUndefined();
    const free = {
      [`${NM}/x/package.json`]: pkgJson('@fake/x', false),
      [`${NM}/x/index.js`]: "export { v } from '@fake/y';\n",
      [`${NM}/y/package.json`]: pkgJson('@fake/y'),
      [`${NM}/y/index.js`]: 'export const v = 1;\n',
    };
    expect(await installed(uses('@fake/x'), free, ASK_X)).toBeUndefined();
  });

  it('a file outside the workspace: untrusted unless it is in an installed package; a builtin is not a package', async () => {
    const away = { '/elsewhere/lib.js': 'export const v = 1;\n' };
    expect(
      await installed(uses('lib'), away, { lib: '/elsewhere/lib.js' }),
    ).toEqual({ file: '/elsewhere/lib.js', package: undefined });
    const linked = {
      '/store/node_modules/q/package.json': pkgJson('q', false),
      '/store/node_modules/q/index.js': 'export const v = 1;\n',
    };
    expect(
      await installed(uses('q'), linked, {
        q: '/store/node_modules/q/index.js',
      }),
    ).toBeUndefined();
    expect(
      await installed(uses('node:fs'), {}, { 'node:fs': 'node:fs' }),
    ).toBeUndefined();
  });

  it('a package whose file the run does not know: untrusted, at the importer', async () => {
    const p = await project(uses('@fake/x'), {}, [], {
      outside: { ...X, [`${NM}/x/package.json`]: pkgJson('@fake/x', false) },
      ask: ASK_X,
    });
    delete p.installed;
    expect(
      untrustedOf(
        tree(p),
        ROOT,
        '/w',
        reader({ '/w/packages/a/package.json': NONE }),
      ),
    ).toEqual({ file: `${ROOT}/src/a.spec.ts`, package: undefined });
  });
});

/** A member that imports the other member's export `name` and uses it only inside a function. */
const user = (name: string, from = './b') =>
  `import { ${name} } from '${from}';\nexport const KA = 'ka';\nexport const f = () => ${name};\n`;

const TYPE_A =
  "import { kb } from './b';\nexport type A = { x: number };\nexport const ka = kb + 1;\n";

/**
 * The kinds of import cycle measured on the real builder (splitting on, every subset of four spec files):
 * whether some part build gave a spec file another value than the full build, with `verbatimModuleSyntax` on
 * and off, and what the rule says: no cycle, harmless, or the statement that reads across.
 */
const KINDS: {
  kind: string;
  files: Files;
  entries?: string[];
  differs: [on: boolean, off: boolean];
  on: 'none' | 'harmless' | string;
  off?: 'none' | 'harmless' | string;
}[] = [
  {
    kind: 'members that use one another only in function bodies',
    files: {
      'a.ts':
        "import { fb } from './b';\nexport function fa() {\n  return 'a' + fb();\n}\n",
      'b.ts':
        "import { fa } from './a';\nexport function fb() {\n  return typeof fa;\n}\n",
    },
    differs: [false, false],
    on: 'harmless',
  },
  {
    kind: '`import type` closing the cycle',
    files: {
      'a.ts': TYPE_A,
      'b.ts':
        "import type { A } from './a';\nexport const kb = 1;\nexport const tb: A | undefined = undefined;\n",
    },
    differs: [false, false],
    on: 'none',
  },
  {
    kind: '`export type … from` closing the cycle',
    files: {
      'a.ts': TYPE_A,
      'b.ts': "export type { A } from './a';\nexport const kb = 1;\n",
    },
    differs: [false, false],
    on: 'none',
  },
  {
    kind: 'an import all of whose specifiers are marked `type`',
    files: {
      'a.ts': TYPE_A,
      'b.ts':
        "import { type A } from './a';\nexport const kb = 1;\nexport const tb: A | undefined = undefined;\n",
    },
    differs: [true, false],
    on: 'src/a.ts:3 reads kb from src/b.ts',
    off: 'none',
  },
  {
    kind: 'a re-export all of whose specifiers are marked `type`',
    files: {
      'a.ts': TYPE_A,
      'b.ts': "export { type A } from './a';\nexport const kb = 1;\n",
    },
    differs: [true, false],
    on: 'src/a.ts:3 reads kb from src/b.ts',
  },
  {
    kind: 'an import whose name is used only as a type, not marked',
    files: {
      'a.ts':
        "import { kb } from './b';\nexport class A {\n  x = 1;\n}\nexport const ka = kb + 1;\n",
      'b.ts':
        "import { A } from './a';\nexport const kb = 1;\nexport const tb: A | undefined = undefined;\n",
    },
    differs: [true, false],
    on: 'src/a.ts:5 reads kb from src/b.ts',
  },
  {
    kind: '`class B extends A` across the cycle',
    files: {
      'a.ts':
        "import { B } from './b';\nexport class A {}\nexport const mk = () => new B();\n",
      'b.ts': "import { A } from './a';\nexport class B extends A {}\n",
    },
    differs: [true, true],
    on: 'src/b.ts:2 reads A from src/a.ts',
  },
  {
    kind: 'a decorator argument',
    files: {
      'a.ts': user('B'),
      'b.ts':
        "import { KA } from './a';\nconst tag = (v: unknown) => (c: unknown) => c as never;\n@tag(KA)\nexport class B {}\n",
    },
    differs: [true, true],
    on: 'src/b.ts:3 reads KA from src/a.ts',
  },
  {
    kind: 'a static field',
    files: {
      'a.ts': user('B'),
      'b.ts':
        "import { KA } from './a';\nexport class B {\n  static s = KA;\n}\n",
    },
    differs: [true, true],
    on: 'src/b.ts:2 reads KA from src/a.ts',
  },
  {
    kind: 'a static block',
    files: {
      'a.ts': user('B'),
      'b.ts':
        "import { KA } from './a';\nexport class B {\n  static s: string;\n  static {\n    B.s = String(KA);\n  }\n}\n",
    },
    differs: [true, true],
    on: 'src/b.ts:2 reads KA from src/a.ts',
  },
  {
    kind: 'an instance field initializer (runs at construction)',
    files: {
      'a.ts': user('B'),
      'b.ts': "import { KA } from './a';\nexport class B {\n  f = KA;\n}\n",
    },
    differs: [false, false],
    on: 'harmless',
  },
  {
    kind: 'a top-level `const x = other.y`',
    files: {
      'a.ts': user('kb'),
      'b.ts': "import { KA } from './a';\nexport const kb = String(KA);\n",
    },
    differs: [true, true],
    on: 'src/b.ts:2 reads KA from src/a.ts',
  },
  {
    kind: 'a top-level call of a function of the same module whose body reads across',
    files: {
      'a.ts': user('kb'),
      'b.ts':
        "import { KA } from './a';\nfunction rd() {\n  return String(KA);\n}\nexport const kb = rd();\n",
    },
    differs: [true, true],
    on: 'src/b.ts:5 reads KA from src/a.ts',
  },
  {
    kind: 'a default parameter value',
    files: {
      'a.ts': user('fb'),
      'b.ts':
        "import { KA } from './a';\nexport function fb(p = KA) {\n  return String(p);\n}\n",
    },
    differs: [false, false],
    on: 'harmless',
  },
  {
    kind: 'a function handed to a call that runs it',
    files: {
      'a.ts': user('kb'),
      'b.ts':
        "import { KA } from './a';\nconst at = (f: () => string) => f();\nexport const kb = at(() => String(KA));\n",
    },
    differs: [true, true],
    on: 'src/b.ts:3 reads KA from src/a.ts',
  },
  {
    kind: 'a barrel that re-exports a member, used in bodies',
    files: {
      'index.ts': "export * from './a';\nexport { kb, fb } from './b';\n",
      'a.ts':
        "import { fb } from '.';\nexport function fa() {\n  return 'a' + fb();\n}\n",
      'b.ts':
        "export const kb = 'kb';\nexport function fb() {\n  return 'b';\n}\n",
    },
    entries: ['index', 'a'],
    differs: [false, false],
    on: 'harmless',
  },
  {
    kind: "a top-level read of a module outside the cycle through the cycle's barrel",
    files: {
      'index.ts': "export * from './a';\nexport { kb } from './b';\n",
      'a.ts': "import { kb } from '.';\nexport const ka = String(kb);\n",
      'b.ts': "export const kb = 'kb';\n",
    },
    entries: ['index', 'a'],
    differs: [true, true],
    on: 'src/a.ts:2 reads kb from src/index.ts',
  },
  {
    kind: 'an enum read across at the top level',
    files: {
      'a.ts':
        "import { kb } from './b';\nexport enum E {\n  X = 7,\n}\nexport const f = () => kb;\n",
      'b.ts': "import { E } from './a';\nexport const kb = String(E.X);\n",
    },
    differs: [false, false],
    on: 'src/b.ts:2 reads E from src/a.ts',
  },
  {
    kind: 'an enum read across in a body',
    files: {
      'a.ts':
        "import { fb } from './b';\nexport enum E {\n  X = 7,\n}\nexport const f = () => fb();\n",
      'b.ts':
        "import { E } from './a';\nexport function fb() {\n  return String(E.X);\n}\n",
    },
    differs: [false, false],
    on: 'harmless',
  },
  {
    kind: 'an object literal at the top level with a getter that reads across',
    files: {
      'a.ts': user('ob'),
      'b.ts':
        "import { KA } from './a';\nexport const ob = {\n  get v() {\n    return String(KA);\n  },\n};\n",
    },
    differs: [false, false],
    on: 'harmless',
  },
  {
    kind: 'a top-level read of a function declaration across',
    files: {
      'a.ts':
        "import { kb } from './b';\nexport function fa() {\n  return 'a';\n}\nexport const f = () => kb;\n",
      'b.ts': "import { fa } from './a';\nexport const kb = typeof fa;\n",
    },
    differs: [false, false],
    on: 'src/b.ts:2 reads fa from src/a.ts',
  },
];

/** The members of a kind, with one spec file entering the cycle at each entry. */
const withSpecs = (k: (typeof KINDS)[number]): Files => {
  const files: Files = { ...k.files };
  (k.entries ?? ['a', 'b']).forEach((m, i) => {
    files[`s${i + 1}.spec.ts`] =
      `import * as M from './${m}';\nit('s${i + 1}', () => {\n  expect(Object.keys(M).length).toBeGreaterThan(0);\n});\n`;
  });
  return files;
};

describe('an import cycle in which nothing that runs while a member loads reaches another member is harmless', () => {
  const read = (verbatim: boolean) =>
    reader({
      '/w/packages/a/package.json': NONE,
      '/w/tsconfig.json': JSON.stringify({
        compilerOptions: { verbatimModuleSyntax: verbatim },
      }),
    });
  const said = (t: Tree, verbatim: boolean) => {
    const part = layoutPart(t, ROOT, '/w', read(verbatim), '/w/tsconfig.json');
    if (part.hazard === undefined)
      return t.cycles(t.p.specs, !verbatim).length === 0 ? 'none' : 'harmless';
    const h = part.hazard;
    return `${h.file}:${h.line} reads ${h.reads} from ${h.from}`;
  };

  for (const k of KINDS)
    it(`${k.kind}: ${k.on}${k.off === undefined ? '' : ` (without verbatimModuleSyntax: ${k.off})`}`, async () => {
      const t = tree(await project(withSpecs(k)));
      expect(said(t, true)).toBe(k.on);
      expect(said(t, false)).toBe(k.off ?? k.on);
      for (const [n, differs] of k.differs.entries())
        if (differs) expect(said(t, n === 0)).not.toMatch(/^(none|harmless)$/);
      const part = layoutPart(t, ROOT, '/w', read(true), '/w/tsconfig.json');
      expect(part.key === undefined).toBe(
        k.on === 'none' || k.on === 'harmless',
      );
    });

  it('a call of a function the tool cannot tell, at the top level or in a body a top-level name reaches, is not harmless', async () => {
    const cases: [string, string][] = [
      [
        "import { fa } from './a';\nexport const kb = unknownGlobal(1);\nexport const g = () => fa;\n",
        'src/b.ts:2 reads undefined from undefined',
      ],
      [
        "import { fa } from './a';\nfunction go(f: () => number) {\n  return f();\n}\nexport const kb = go;\nexport const g = () => fa;\n",
        'src/b.ts:5 reads undefined from undefined',
      ],
      [
        "import { fa } from './a';\nexport const kb = new Set([Symbol('k')]);\nexport const g = () => fa;\n",
        'harmless',
      ],
    ];
    for (const [b, want] of cases) {
      const t = tree(
        await project(
          withSpecs({
            kind: 'untold',
            files: { 'a.ts': user('kb'), 'b.ts': b },
            differs: [false, false],
            on: want,
          }),
        ),
      );
      expect(said(t, true)).toBe(want);
    }
  });

  it('a read through a re-export of the module itself counts the member the way passes', async () => {
    const self = tree(
      await project(
        withSpecs({
          kind: 'self',
          files: {
            'a.ts':
              "import { kb } from './a';\nexport { kb } from './b';\nexport const ka = String(kb);\n",
            'b.ts':
              "import { ka } from './a';\nexport const kb = 'kb';\nexport const g = () => ka;\n",
          },
          differs: [false, false],
          on: '',
        }),
      ),
    );
    expect(said(self, true)).toBe('src/a.ts:3 reads kb from src/b.ts');
  });

  it('the tsconfig read through its `extends` chain; one that cannot be read keeps every import an edge', async () => {
    const t = tree(await project(withSpecs(KINDS[3]!)));
    const chain = (base: unknown) =>
      reader({
        '/w/packages/a/package.json': NONE,
        '/w/tsconfig.json': JSON.stringify({ extends: './tsconfig.base.json' }),
        ...(base === undefined
          ? {}
          : { '/w/tsconfig.base.json': JSON.stringify(base) }),
      });
    const hazard = (base: unknown) =>
      layoutPart(t, ROOT, '/w', chain(base), '/w/tsconfig.json').hazard;
    expect(
      hazard({ compilerOptions: { verbatimModuleSyntax: true } }),
    ).toBeDefined();
    expect(hazard({ compilerOptions: {} })).toBeUndefined();
    expect(hazard(undefined)).toBeDefined();
    expect(layoutPart(t, ROOT, '/w', chain({})).hazard).toBeDefined();
  });
});
