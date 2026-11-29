import {
  appendFileSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { Plugin } from 'vite';
import {
  SCRATCH,
  classify,
  copyPackage,
  fresh,
  go,
  graphEdges,
  loadedBy,
  namedBy,
  workspace,
  write,
  type Loaded,
  type Named,
  type Out,
} from './packages.support';

const LOG = join(SCRATCH, 'loads.results.txt');
const note = (line: string) => appendFileSync(LOG, `${line}\n`);

/** A program of WebAssembly that exports `add(a, b)`. */
const WASM = Buffer.from(
  '0061736d0100000001070160027f7f017f030201000707010361646400000a09010700200020016a0b',
  'hex',
);

const virtual: Plugin = {
  name: 'alibi-virtual',
  resolveId: (s) => (s === 'virtual:alibi' ? '\0virtual:alibi' : undefined),
  load: (id) =>
    id === '\0virtual:alibi' ? 'export const v = 1;\n' : undefined,
};

const it1 = (name: string, body: string, head: string) =>
  `import { expect, it } from 'vitest';\n${head}\nit('${name}', async () => { ${body} });\n`;

/** A workspace holding a project with an import of every kind, one spec file per kind. */
function handMade(): { dir: string; ws: string; o: Parameters<typeof go>[1] } {
  const outer = fresh('outer');
  write(outer, { 'far.ts': 'export const far = 1;\n' });
  const dir = workspace(
    'hand',
    {
      'tsconfig.json':
        '{ "compilerOptions": { "paths": { "@p/*": ["./src/paths/*"] } } }\n',
      'src/aliased/al.ts':
        "export { two } from './two';\nexport const al = 1;\n",
      'src/aliased/two.ts': 'export const two = 2;\n',
      'src/paths/p.ts': 'export const p = 1;\n',
      'src/rootrel.ts': 'export const rr = 1;\n',
      'src/dyn.ts': 'export const d = 1;\n',
      'data.json': '{ "v": 1 }\n',
      't.txt': 'one',
      'img.png': 'not really a png',
      'style.css': '.a { color: red; }\n',
      'setup.ts': "import { mark } from './setup-helper';\nmark();\n",
      'setup-helper.ts':
        'export const mark = () => { (globalThis as Record<string, unknown>)["alibiMark"] = 1; };\n',
      'node_modules/cond-pkg/package.json': JSON.stringify({
        name: 'cond-pkg',
        version: '1.2.3',
        type: 'module',
        exports: {
          '.': {
            node: './node.js',
            import: './import.js',
            default: './default.js',
          },
          './sub': './sub.js',
        },
      }),
      'node_modules/cond-pkg/node.js': "export const which = 'node';\n",
      'node_modules/cond-pkg/import.js': "export const which = 'import';\n",
      'node_modules/cond-pkg/default.js': "export const which = 'default';\n",
      'node_modules/cond-pkg/sub.js': "export const sub = 'sub';\n",
      'node_modules/@scope/pkg/package.json': JSON.stringify({
        name: '@scope/pkg',
        version: '0.4.0',
        type: 'module',
        exports: './index.js',
      }),
      'node_modules/@scope/pkg/index.js': 'export const scoped = 1;\n',
      'node_modules/esm-no-type/package.json': JSON.stringify({
        name: 'esm-no-type',
        version: '2.0.0',
        main: 'index.js',
      }),
      'node_modules/esm-no-type/index.js': 'export const esm = 1;\n',
      'kinds/alias.spec.ts': it1(
        'alias',
        'expect(al + two).toBe(3);',
        "import { al, two } from '#al/al';",
      ),
      'kinds/paths.spec.ts': it1(
        'paths',
        'expect(p).toBe(1);',
        "import { p } from '@p/p';",
      ),
      'kinds/rootrel.spec.ts': it1(
        'rootrel',
        'expect(rr).toBe(1);',
        "import { rr } from '/src/rootrel.ts';",
      ),
      'kinds/conditions.spec.ts': it1(
        'conditions',
        "expect(which).toBe('node'); expect(sub).toBe('sub');",
        "import { which } from 'cond-pkg';\nimport { sub } from 'cond-pkg/sub';",
      ),
      'kinds/scoped.spec.ts': it1(
        'scoped',
        'expect(scoped).toBe(1);',
        "import { scoped } from '@scope/pkg';",
      ),
      'kinds/inlined.spec.ts': it1(
        'inlined',
        'expect(esm).toBe(1);',
        "import { esm } from 'esm-no-type';",
      ),
      'kinds/linked.spec.ts': it1(
        'linked',
        'expect(linked + helper).toBe(3);',
        "import { linked, helper } from 'linked';",
      ),
      'kinds/json.spec.ts': it1(
        'json',
        'expect(data.v).toBe(1);',
        "import data from '../data.json';",
      ),
      'kinds/raw.spec.ts': it1(
        'raw',
        "expect(raw).toBe('one');",
        "import raw from '../t.txt?raw';",
      ),
      'kinds/url.spec.ts': it1(
        'url',
        "expect(typeof url).toBe('string');",
        "import url from '../img.png?url';",
      ),
      'kinds/css.spec.ts': it1(
        'css',
        'expect(1).toBe(1);',
        "import '../style.css';",
      ),
      'kinds/wasm.spec.ts': it1(
        'wasm',
        'expect((w as unknown as { add: (a: number, b: number) => number }).add(1, 2)).toBe(3);',
        "import * as w from '../add.wasm';",
      ),
      'kinds/wasm-init.spec.ts': it1(
        'wasm init',
        'const i = await init(); expect((i.exports as unknown as { add: (a: number, b: number) => number }).add(1, 2)).toBe(3);',
        "import init from '../add.wasm?init';",
      ),
      'kinds/virtual.spec.ts': it1(
        'virtual',
        'expect(v).toBe(1);',
        "import { v } from 'virtual:alibi';",
      ),
      'kinds/outside.spec.ts': it1(
        'outside',
        'expect(o).toBe(1);',
        "import { o } from '../../outside/o';",
      ),
      'kinds/far.spec.ts': it1(
        'far',
        'expect(far).toBe(1);',
        "import { far } from '#far/far';",
      ),
      'kinds/missing.spec.ts': it1(
        'missing',
        "expect(await import('../nope').then(() => 'found', () => 'none')).toBe('none');",
        '',
      ),
      'kinds/dynamic.spec.ts': it1(
        'dynamic',
        "const m = await import('../src/dyn'); expect(m.d).toBe(1);",
        '',
      ),
      'kinds/setup.spec.ts': it1(
        'setup',
        "expect((globalThis as Record<string, unknown>)['alibiMark']).toBe(1);",
        '',
      ),
    },
    'proj',
  );
  writeFileSync(join(dir, 'add.wasm'), WASM);
  const ws = dirname(dir);
  write(ws, {
    'outside/o.ts': 'export const o = 1;\n',
    'linked-src/package.json': JSON.stringify({
      name: 'linked',
      version: '3.0.0',
      main: 'index.js',
    }),
    'linked-src/index.js':
      "export { helper } from './helper.js';\nexport const linked = 1;\n",
    'linked-src/helper.js': 'export const helper = 2;\n',
  });
  symlinkSync(join(ws, 'linked-src'), join(dir, 'node_modules', 'linked'));
  return {
    dir,
    ws,
    o: {
      before: [virtual],
      vite: {
        resolve: {
          alias: { '#al': join(dir, 'src/aliased'), '#far': outer },
          tsconfigPaths: true,
        },
      },
      test: { css: true, setupFiles: ['./setup.ts'] },
    },
  };
}

type Judged = {
  specs: number;
  modules: number;
  loaded: Map<string, number>;
  unloaded: Map<string, number>;
  allowed: Map<string, number>;
  findings: string[];
  failing: string[];
};

const bump = (m: Map<string, number>, k: string, n = 1) =>
  m.set(k, (m.get(k) ?? 0) + n);

const inside = (root: string, path: string) =>
  !relative(root, path).startsWith('..');

/** Each spec file's real loads against what the tree named for it before the run. */
function judge(r: Out, dir: string, ws: string): Judged {
  const j: Judged = {
    specs: 0,
    modules: 0,
    loaded: new Map(),
    unloaded: new Map(),
    allowed: new Map(),
    findings: [],
    failing: [],
  };
  const t = r.tree;
  if (!t) {
    j.findings.push('the tool built no tree before the run');
    return j;
  }
  const edges = graphEdges(r.vitest);
  for (const [k, s] of Object.entries(r.tests))
    if (!s.startsWith('passed') && !s.startsWith('skipped'))
      j.failing.push(`${k}: ${s}`);
  for (const spec of t.p.specs) {
    j.specs++;
    const evaluated = r.deps.get(spec);
    if (evaluated === undefined) {
      j.findings.push(`${spec}: vitest recorded no load of it in a full run`);
      continue;
    }
    const named = namedBy(t, spec, dir);
    const files = onlyFiles(edges, dir);
    const loaded = loadedBy(spec, dir, evaluated, files, t.p.setup);
    appendFileSync(
      `${LOG}.details`,
      `${JSON.stringify({ spec, loaded, named })}\n`,
    );
    const used = new Set<Named>();
    for (const l of loaded) {
      j.modules++;
      bump(j.loaded, l.kind);
      const hit = match(l, named, dir, ws);
      if (typeof hit === 'string') {
        bump(j.allowed, hit);
        continue;
      }
      if (hit === undefined && addedByMock(l, loaded, files)) {
        bump(j.allowed, ADDED_BY_MOCK);
        continue;
      }
      if (hit === undefined) {
        j.findings.push(
          `${spec}: loaded ${l.kind} ${l.key} (${l.id}), not named; named: ${JSON.stringify(named)}`,
        );
        continue;
      }
      used.add(hit);
    }
    for (const n of named) if (!used.has(n)) bump(j.unloaded, n.kind);
  }
  return j;
}

/** The run's edges, kept only out of source files: a package, a virtual module or an import that is not source is named as one unit. */
function onlyFiles(edges: Map<string, Set<string>>, dir: string) {
  const out = new Map<string, Set<string>>();
  for (const [id, to] of edges) {
    if (classify(id, dir).kind === 'file') out.set(id, to);
  }
  return out;
}

export const ADDED_BY_MOCK =
  'the import of vitest that vitest’s own transform adds to a file that calls vi.mock';

/**
 * A module that loaded and was not named is this one exactly when it is the
 * package `vitest` itself and every file that holds an edge to it calls
 * `vi.mock` or `vitest.mock` in its text.
 */
function addedByMock(
  l: Loaded,
  loaded: Loaded[],
  edges: Map<string, Set<string>>,
): boolean {
  if (
    l.kind !== 'package' ||
    l.key.slice(0, l.key.lastIndexOf('@')) !== 'vitest'
  )
    return false;
  const holders = loaded.filter(
    (x) => x.kind === 'file' && edges.get(x.id)?.has(l.id) === true,
  );
  return (
    holders.length > 0 &&
    holders.every((h) =>
      /\b(?:vi|vitest)\s*\.\s*mock\s*\(/.test(readFileSync(h.id, 'utf8')),
    )
  );
}

function match(
  l: Loaded,
  named: Named[],
  dir: string,
  ws: string,
): Named | string | undefined {
  switch (l.kind) {
    case 'file': {
      const hit = named.find((n) => n.kind === 'file' && n.key === l.key);
      if (hit) return hit;
      if (!inside(ws, join(dir, l.key)))
        return named.find((n) => n.kind === 'package' && n.key !== 'builtin');
      return undefined;
    }
    case 'package':
      return named.find((n) => n.kind === 'package' && n.key === l.key);
    case 'other':
      return named.find((n) => n.kind === 'other' && n.key === l.key);
    case 'builtin':
      return named.find((n) => n.kind === 'builtin' && n.key === l.key);
    case 'virtual':
      return named.find((n) => n.kind === 'package' && n.name === l.id);
    case 'helper':
      return 'a helper module the pipeline adds to a transformed import';
    case 'tool':
      return undefined;
  }
}

const show = (name: string, j: Judged) =>
  `${name}: ${j.specs} spec files, ${j.modules} loaded modules ${JSON.stringify(Object.fromEntries(j.loaded))}; named and not loaded ${JSON.stringify(Object.fromEntries(j.unloaded))}; allowed ${JSON.stringify(Object.fromEntries(j.allowed))}; ${j.findings.length} findings; ${j.failing.length} failing tests`;

const ALIBI_SAMPLE = (
  process.env['ALIBI_PACKAGES_ALL'] === undefined
    ? [
        'parse',
        'normal',
        'words',
        'scope',
        'pick',
        'sourcemap',
        'written',
        'stray',
        'forms',
        'summary',
      ]
    : []
).map((n) => `src/lib/${n}.spec.ts`);

describe('what loads: every module a spec file really loaded was named by the tree before the run', () => {
  it(
    'a hand-made project with every kind of import',
    { timeout: 300_000 },
    async () => {
      const { dir, ws, o } = handMade();
      const r = await go(dir, o);
      const j = judge(r, dir, ws);
      note(show('hand-made', j));
      for (const f of j.findings) note(`  MISMATCH ${f}`);
      for (const f of j.failing) note(`  failing ${f}`);
      expect(j.failing).toEqual([]);
      expect(j.specs).toBe(19);
      expect(j.findings).toEqual([]);
    },
  );

  it(
    'the allowance for the import vi.mock adds takes vitest and no other package',
    { timeout: 300_000 },
    async () => {
      const dir = workspace(
        'mocked',
        {
          'lib.ts': 'export const one = () => 1;\n',
          'node_modules/@scope/pkg/package.json': JSON.stringify({
            name: '@scope/pkg',
            version: '0.4.0',
            type: 'module',
            exports: './index.js',
          }),
          'node_modules/@scope/pkg/index.js': 'export const scoped = 1;\n',
          'm.spec.ts':
            "// alibi-inject\nimport { one } from './lib';\nvi.mock('./lib', () => ({ one: () => 2 }));\nit('m', () => { expect(one()).toBe(2); });\n",
        },
        'proj',
      );
      const inject: Plugin = {
        name: 'alibi-inject',
        transform: (code, id) =>
          id.endsWith('.spec.ts') && code.includes('alibi-inject')
            ? `import '@scope/pkg';\n${code}`
            : undefined,
      };
      const r = await go(dir, { before: [inject], test: { globals: true } });
      const j = judge(r, dir, dirname(dir));
      note(show('allowance control', j));
      for (const f of j.findings) note(`  MISMATCH (expected) ${f}`);
      expect(j.failing).toEqual([]);
      expect(j.allowed.get(ADDED_BY_MOCK)).toBe(1);
      expect(j.findings).toHaveLength(1);
      expect(j.findings[0]).toContain('loaded package @scope/pkg@0.4.0');
    },
  );

  it.each([
    {
      name: 'packages/alibi',
      include: ALIBI_SAMPLE.length ? ALIBI_SAMPLE : ['src/**/*.spec.ts'],
      extra: {},
    },
    {
      name: 'packages/mesh/protocol',
      include: ['src/**/*.spec.ts'],
      extra: {},
    },
    {
      name: 'packages/translate-tools',
      include: ['src/**/*.spec.ts'],
      extra: { passWithNoTests: true },
    },
  ])(
    'a copy of $name',
    { timeout: 600_000 },
    async ({ name, include, extra }) => {
      const dir = copyPackage(name, 'pkg');
      const ws = dir.slice(0, dir.length - name.length - 1);
      const r = await go(dir, {
        test: { globals: true, environment: 'node', include, ...extra },
        limitMs: 540_000,
      });
      const j = judge(r, dir, ws);
      note(show(name, j));
      for (const f of j.findings) note(`  MISMATCH ${f}`);
      for (const f of j.failing.slice(0, 20)) note(`  failing ${f}`);
      expect(j.specs).toBeGreaterThan(0);
      expect(j.findings).toEqual([]);
    },
  );
});
