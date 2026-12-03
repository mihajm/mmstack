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
import { dirname, join, relative, resolve } from 'node:path';
import type { Plugin } from 'vite';
import { createVitest } from 'vitest/node';
import { knownGlobals } from './forms';
import { parse } from './parse';
import {
  resolveAll,
  type Answer,
  type Kept,
  type Pipeline,
  type Resolution,
} from './resolve';
import { specifiers, summarize } from './summary';
import type { Target } from './tree';

const W = '/w';
const ROOT = '/w/p';
const bytes = (text: string) => new TextEncoder().encode(text);
const sha = (text: string) =>
  createHash('sha256').update(bytes(text)).digest('hex');

type Fake = {
  pipeline: Pipeline;
  disk: Map<string, string>;
  answers: Map<string, Answer>;
  asks: string[];
  inFlight: { now: number; most: number };
};

/** A pipeline whose answers are a table by (specifier, absolute importer) and whose disk is a map. */
function fake(
  answers: Record<string, Answer>,
  disk: Record<string, string>,
  imports: Record<string, string[]> = {},
  externalized: string[] = [],
): Fake {
  const f: Fake = {
    disk: new Map(Object.entries(disk)),
    answers: new Map(Object.entries(answers)),
    asks: [],
    inFlight: { now: 0, most: 0 },
    pipeline: {
      async ask(specifier, importer) {
        f.asks.push(`${importer} ${specifier}`);
        f.inFlight.now++;
        f.inFlight.most = Math.max(f.inFlight.most, f.inFlight.now);
        await new Promise((done) => setTimeout(done, 5));
        f.inFlight.now--;
        return f.answers.get(`${importer} ${specifier}`) ?? null;
      },
      externalized: (id) => externalized.includes(id),
      read: (path) => {
        const text = f.disk.get(path);
        return text === undefined ? undefined : bytes(text);
      },
      specifiers: (path) => imports[path] ?? [],
    },
  };
  return f;
}

const SPEC = 'src/m.spec.ts';
const AT = join(ROOT, SPEC);

function every(): Fake {
  return fake(
    {
      [`${AT} ./a`]: { id: '/w/p/src/a.ts' },
      [`${AT} ../../shared/o`]: { id: '/w/shared/o.ts' },
      [`/w/shared/o.ts ./o2`]: { id: '/w/shared/o2.ts' },
      [`/w/shared/o2.ts ./o`]: { id: '/w/shared/o.ts' },
      [`${AT} pk`]: {
        id: '/w/node_modules/.pnpm/pk@2.0.0/node_modules/pk/dist/i.js',
      },
      [`${AT} @sc/x/deep`]: { id: '/w/node_modules/@sc/x/d/deep.js' },
      [`${AT} pnotype`]: { id: '/w/node_modules/pnotype/i.js' },
      [`${AT} anon`]: { id: '/w/node_modules/anon/lib/i.js' },
      [`${AT} fs`]: { id: 'fs', external: true },
      [`${AT} node:path`]: { id: 'node:path', external: true },
      [`${AT} far`]: { id: '/elsewhere/far.js' },
      [`${AT} ./d.json`]: { id: '/w/p/src/d.json' },
      [`${AT} ./t.txt?raw`]: { id: '/w/p/src/t.txt?raw' },
      [`${AT} ./t.txt?url`]: { id: '/w/p/src/t.txt?url' },
      [`${AT} virtual:v`]: { id: '\0virtual:v' },
      [`${AT} /@fake`]: { id: '/@fake' },
    },
    {
      '/w/p/src/a.ts': 'a',
      '/w/shared/o.ts': 'o',
      '/w/shared/o2.ts': 'o2',
      '/w/node_modules/.pnpm/pk@2.0.0/node_modules/pk/dist/i.js': 'pk',
      '/w/node_modules/.pnpm/pk@2.0.0/node_modules/pk/dist/package.json':
        '{"type":"module"}',
      '/w/node_modules/.pnpm/pk@2.0.0/node_modules/pk/package.json':
        '{"name":"pk","version":"2.0.0"}',
      '/w/node_modules/@sc/x/d/deep.js': 'deep',
      '/w/node_modules/@sc/x/package.json':
        '{"name":"@sc/x","version":"8.0.0"}',
      '/w/node_modules/pnotype/i.js': 'export const x = 1',
      '/w/node_modules/pnotype/package.json':
        '{"name":"pnotype","version":"1.0.0"}',
      '/w/node_modules/anon/lib/i.js': 'anon',
      '/w/package.json': '{"name":"workspace","version":"1.0.0"}',
      '/elsewhere/far.js': 'far',
      '/w/p/src/d.json': '{"v":1}',
      '/w/p/src/t.txt': 'text',
    },
    { '/w/shared/o.ts': ['./o2'], '/w/shared/o2.ts': ['./o'] },
    [
      '/w/node_modules/.pnpm/pk@2.0.0/node_modules/pk/dist/i.js',
      '/w/node_modules/@sc/x/d/deep.js',
      '/w/node_modules/anon/lib/i.js',
    ],
  );
}

const PAIRS = [
  './a',
  '../../shared/o',
  'pk',
  '@sc/x/deep',
  'pnotype',
  'anon',
  'fs',
  'node:path',
  'far',
  './d.json',
  './t.txt?raw',
  './t.txt?url',
  'virtual:v',
  '/@fake',
  './nope',
].map((s) => [SPEC, s] as const);

const decide = (f: Fake, files: string[], kept?: Kept, env = 'e') =>
  resolveAll({
    root: ROOT,
    workspace: W,
    env,
    files,
    pairs: PAIRS,
    pipeline: f.pipeline,
    kept,
  });

describe('resolving with the pipeline handed in', () => {
  it('answers a target of each kind', async () => {
    const r = await decide(every(), [SPEC, 'src/a.ts']);
    const got = Object.fromEntries(
      [...r.targets].map(([k, t]) => [k.replace(`${SPEC}\n`, ''), t]),
    );
    const want: Record<string, Target> = {
      './a': { k: 'file', path: 'src/a.ts' },
      '../../shared/o': { k: 'file', path: '../shared/o.ts' },
      '../shared/o.ts\n./o2': { k: 'file', path: '../shared/o2.ts' },
      '../shared/o2.ts\n./o': { k: 'file', path: '../shared/o.ts' },
      pk: { k: 'package', name: 'pk', key: 'pk@2.0.0', inlined: false },
      '@sc/x/deep': {
        k: 'package',
        name: '@sc/x',
        key: '@sc/x@8.0.0',
        inlined: false,
      },
      pnotype: {
        k: 'package',
        name: 'pnotype',
        key: 'pnotype@1.0.0',
        inlined: true,
      },
      anon: { k: 'package', name: 'anon', key: 'anon@', inlined: false },
      fs: { k: 'package', name: 'node:fs', key: 'builtin', inlined: false },
      'node:path': {
        k: 'package',
        name: 'node:path',
        key: 'builtin',
        inlined: false,
      },
      far: {
        k: 'package',
        name: '../../elsewhere/far.js',
        key: `sha256:${sha('far')}`,
        inlined: true,
      },
      './d.json': {
        k: 'other',
        path: 'src/d.json',
        query: '',
        hash: sha('{"v":1}'),
      },
      './t.txt?raw': {
        k: 'other',
        path: 'src/t.txt',
        query: '?raw',
        hash: sha('text'),
      },
      './t.txt?url': {
        k: 'other',
        path: 'src/t.txt',
        query: '?url',
        hash: sha('text'),
      },
      'virtual:v': {
        k: 'package',
        name: '\0virtual:v',
        key: 'virtual',
        inlined: true,
      },
      '/@fake': { k: 'package', name: '/@fake', key: 'virtual', inlined: true },
      './nope': { k: 'missing' },
    };
    expect(got).toStrictEqual(want);
    expect(r.reached).toEqual(['../shared/o.ts', '../shared/o2.ts']);
    expect(r.kept.files).toEqual([
      '../shared/o.ts',
      '../shared/o2.ts',
      'src/a.ts',
      SPEC,
    ]);
    expect(r.asked).toBe(17);
  });

  it('a file the walk did not list under that spelling is a file of the tree, followed', async () => {
    const f = fake(
      {
        [`${AT} ./A`]: { id: '/w/p/src/A.ts' },
        [`/w/p/src/A.ts ./b`]: { id: '/w/p/src/b.ts' },
      },
      { '/w/p/src/A.ts': 'a', '/w/p/src/b.ts': 'b' },
      { '/w/p/src/A.ts': ['./b'] },
    );
    const r = await resolveAll({
      root: ROOT,
      workspace: W,
      env: 'e',
      files: [SPEC, 'src/a.ts', 'src/b.ts'],
      pairs: [[SPEC, './A']],
      pipeline: f.pipeline,
    });
    expect([...r.targets]).toStrictEqual([
      [`${SPEC}\n./A`, { k: 'file', path: 'src/A.ts' }],
      ['src/A.ts\n./b', { k: 'file', path: 'src/b.ts' }],
    ]);
    expect(r.reached).toEqual(['src/A.ts']);
  });

  it('a question whose resolution throws is answered as unresolved, and the rest are still asked', async () => {
    const f = fake(
      { [`${AT} ./a`]: { id: '/w/p/src/a.ts' } },
      { '/w/p/src/a.ts': 'a' },
    );
    const ask = f.pipeline.ask;
    f.pipeline.ask = async (specifier, importer) => {
      if (specifier === 'vitest/suite')
        throw new Error('"./suite" is not exported');
      return ask(specifier, importer);
    };
    const r = await resolveAll({
      root: ROOT,
      workspace: W,
      env: 'e',
      files: [SPEC, 'src/a.ts'],
      pairs: [
        [SPEC, 'vitest/suite'],
        [SPEC, './a'],
      ],
      pipeline: f.pipeline,
    });
    expect(Object.fromEntries(r.targets)).toStrictEqual({
      [`${SPEC}\nvitest/suite`]: { k: 'missing' },
      [`${SPEC}\n./a`]: { k: 'file', path: 'src/a.ts' },
    });
    expect(r.kept.answers[`${SPEC}\nvitest/suite`]).toBeNull();
  });

  it('asks every question of a wave at once', async () => {
    const f = every();
    await decide(f, [SPEC]);
    expect(f.inFlight.most).toBe(PAIRS.length);
  });

  it('reuses kept answers but reads the bytes again', async () => {
    const f = every();
    const one = await decide(f, [SPEC, 'src/a.ts']);
    f.disk.set('/w/p/src/d.json', '{"v":2}');
    f.asks.length = 0;
    const two = await decide(f, [SPEC, 'src/a.ts'], one.kept);
    expect(two.asked).toBe(0);
    expect(two.targets.get(`${SPEC}\n./d.json`)).toStrictEqual({
      k: 'other',
      path: 'src/d.json',
      query: '',
      hash: sha('{"v":2}'),
    });
    expect(two.kept).toStrictEqual(one.kept);
  });
});

describe('kept answers', () => {
  const files = [SPEC, 'src/a.ts'];
  const asked = async (
    change: (f: Fake) => { files?: string[]; env?: string; more?: string },
  ) => {
    const f = every();
    const one = await decide(f, files);
    const c = change(f);
    const pairs = c.more ? [...PAIRS, [SPEC, c.more] as const] : PAIRS;
    const two = await resolveAll({
      root: ROOT,
      workspace: W,
      env: c.env ?? 'e',
      files: c.files ?? files,
      pairs,
      pipeline: f.pipeline,
      kept: one.kept,
    });
    return { one: one.asked, two: two.asked };
  };

  it('nothing changed: no question', async () => {
    expect(await asked(() => ({}))).toEqual({ one: 17, two: 0 });
  });

  it('one file gained one import: one question', async () => {
    expect(await asked(() => ({ more: './new' }))).toEqual({ one: 17, two: 1 });
  });

  it('a file added: every question', async () => {
    expect(await asked(() => ({ files: [...files, 'src/added.ts'] }))).toEqual({
      one: 17,
      two: 17,
    });
  });

  it('a file outside the root gone: every question', async () => {
    expect(
      await asked((f) => {
        f.disk.delete('/w/shared/o2.ts');
        f.answers.delete('/w/shared/o.ts ./o2');
        return {};
      }),
    ).toEqual({ one: 17, two: 16 });
  });

  it('another environment key: every question', async () => {
    expect(await asked(() => ({ env: 'e2' }))).toEqual({ one: 17, two: 17 });
  });

  it('an answer kept for a pair no longer asked is dropped', async () => {
    const f = every();
    const one = await decide(f, files);
    const two = await resolveAll({
      root: ROOT,
      workspace: W,
      env: 'e',
      files,
      pairs: PAIRS.filter(([, s]) => s !== './a'),
      pipeline: f.pipeline,
      kept: one.kept,
    });
    expect(two.asked).toBe(0);
    expect(Object.keys(two.kept.answers)).not.toContain(`${SPEC}\n./a`);
    expect(Object.keys(one.kept.answers)).toContain(`${SPEC}\n./a`);
  });
});

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');
const VITEST = JSON.parse(
  readFileSync(join(MODULES, 'vitest/package.json'), 'utf8'),
).version as string;

const KINDS: Record<string, string> = {
  'src/a.ts': `export const a = 'a';\n`,
  'src/b/index.ts': `export const b = 'b';\n`,
  'src/both.js': `export const both = 'both-js';\n`,
  'src/both.ts': `export const both = 'both-ts';\n`,
  'src/both/index.ts': `export const both = 'both-index';\n`,
  'src/c.ts': `export const c = 'c-ts';\n`,
  'src/aliased/al.ts': `export const al = 'al';\n`,
  'src/rootrel.ts': `export const r = 'r';\n`,
  'src/data.json': `{ "v": 1 }\n`,
  'src/t.txt': `raw text\n`,
  'src/m.spec.ts': [
    `import { expect, test } from 'vitest';`,
    `import { a } from './a';`,
    `import { a as a2 } from './a.ts';`,
    `import { b } from './b';`,
    `import { b as b2 } from './b/index';`,
    `import { both } from './both';`,
    `import { c } from './c.js';`,
    `import { al } from '#al/al';`,
    `import { r } from '/src/rootrel';`,
    `import { who } from 'fakepkg';`,
    `import { sub } from 'fakepkg/sub';`,
    `import { sc } from '@sc/pkg';`,
    `import { anon } from 'pnoname';`,
    `import { nt } from 'pnotype';`,
    `import { readFileSync } from 'node:fs';`,
    `import { v } from 'virtual:thing';`,
    `import data from './data.json';`,
    `import raw from './t.txt?raw';`,
    `import url from './t.txt?url';`,
    `import { o } from '../../shared/out';`,
    `test('every kind loads', () => {`,
    `  expect({ a, a2, b, b2, both, c, al, r, who, sub, sc, anon, nt, rf: typeof readFileSync, v, data, raw, url, o }).toEqual({`,
    `    a: 'a', a2: 'a', b: 'b', b2: 'b', both: 'both-js', c: 'c-ts', al: 'al', r: 'r', who: 'node', sub: 'sub',`,
    `    sc: 'sc', anon: 'anon', nt: 'nt', rf: 'function', v: 'virtual', data: { v: 1 }, raw: 'raw text\\n',`,
    `    url: '/src/t.txt', o: 'out:out2' });`,
    `});`,
  ].join('\n'),
  'src/miss.spec.ts': `import { test } from 'vitest';\nimport { x } from './nope';\ntest('x', () => x);\n`,
  '../shared/out.ts': `import { o2 } from './out2';\nexport const o = 'out:' + o2;\n`,
  '../shared/out2.ts': `export const o2 = 'out2';\n`,
  'node_modules/fakepkg/package.json': JSON.stringify({
    name: 'fakepkg',
    version: '1.2.3',
    type: 'module',
    exports: {
      '.': {
        browser: './browser.js',
        node: './node.js',
        default: './index.js',
      },
      './sub': './lib/sub.js',
    },
  }),
  'node_modules/fakepkg/node.js': `export const who = 'node';\n`,
  'node_modules/fakepkg/browser.js': `export const who = 'browser';\n`,
  'node_modules/fakepkg/index.js': `export const who = 'default';\n`,
  'node_modules/fakepkg/lib/sub.js': `export const sub = 'sub';\n`,
  'node_modules/@sc/pkg/package.json': JSON.stringify({
    name: '@sc/pkg',
    version: '8.0.0',
    type: 'module',
    main: 'i.js',
  }),
  'node_modules/@sc/pkg/i.js': `export const sc = 'sc';\n`,
  'node_modules/pnoname/package.json': JSON.stringify({
    name: 'pnoname',
    version: '3.0.0',
    type: 'module',
    exports: './dist/index.js',
  }),
  'node_modules/pnoname/dist/package.json': JSON.stringify({ type: 'module' }),
  'node_modules/pnoname/dist/index.js': `export const anon = 'anon';\n`,
  'node_modules/pnotype/package.json': JSON.stringify({
    name: 'pnotype',
    version: '2.0.0',
    main: 'index.js',
  }),
  'node_modules/pnotype/index.js': `export const nt = 'nt';\n`,
};

/** A workspace in scratch: the project in `p/`, a sibling folder `shared/`, a real `node_modules` of links. */
function workspace(): { ws: string; root: string } {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-resolve-')));
  const root = join(ws, 'p');
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  for (const name of readdirSync(MODULES))
    if (name === '.pnpm' || !name.startsWith('.'))
      symlinkSync(join(MODULES, name), join(root, 'node_modules', name));
  for (const [path, text] of Object.entries(KINDS)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { ws, root };
}

const OPTIONS = { known: knownGlobals(false), runnerGlobals: false };

function specifiersOf(path: string): string[] {
  const parsed = parse(path, readFileSync(path, 'utf8'));
  return parsed ? specifiers(summarize(parsed, OPTIONS)) : [];
}

const fromDisk = (path: string): Uint8Array | undefined => {
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
};

/** The source files of the project, as the tree lists them. */
function sources(root: string, dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    if (d.name === 'node_modules' || d.name.startsWith('.')) return [];
    const path = join(dir, d.name);
    if (d.isDirectory()) return sources(root, path);
    return /\.[cm]?[jt]sx?$/.test(d.name) ? [relative(root, path)] : [];
  });
}

/**
 * What a target names, in the words a module graph id is put into below. The
 * graph holds no module for a builtin, and an import left unresolved as written.
 */
function named(root: string, spec: string, t: Target): string | undefined {
  if (t.k === 'file') return join(root, t.path);
  if (t.k === 'other') return join(root, t.path) + t.query;
  if (t.k === 'missing') return spec;
  if (t.key === 'builtin') return undefined;
  if (t.key === 'virtual') return t.name;
  if (t.key.startsWith('sha256:')) return join(root, t.name);
  return `pkg:${t.key}`;
}

/** A graph id: a package file as its package's name and version, read here from disk. */
function seen(id: string): string {
  const parts = id.split('/');
  const at = parts.lastIndexOf('node_modules');
  if (at < 0) return id;
  for (let dir = dirname(id); dir.length > 1; dir = dirname(dir)) {
    const json = fromDisk(join(dir, 'package.json'));
    const p =
      json &&
      (JSON.parse(new TextDecoder().decode(json)) as {
        name?: string;
        version?: string;
      });
    if (p?.name) return `pkg:${p.name}@${p.version ?? ''}`;
  }
  return id;
}

type Graph = {
  getModuleById(
    id: string,
  ): { importedModules: Set<{ id: string | null }> } | undefined;
};

/** Per importer of the tree that the run loaded: what the graph holds and the targets did not name, and back. */
function mismatches(
  root: string,
  targets: Map<string, Target>,
  graph: Graph,
): string[] {
  const want = new Map<string, Set<string>>();
  for (const [pk, t] of targets) {
    const [from = '', spec = ''] = pk.split('\n');
    const n = named(root, spec, t);
    if (!want.has(from)) want.set(from, new Set());
    if (n !== undefined) want.get(from)?.add(n);
  }
  const out: string[] = [];
  for (const [from, names] of want) {
    const mod = graph.getModuleById(join(root, from));
    if (mod === undefined) {
      out.push(`${from}: not in the graph`);
      continue;
    }
    const got = new Set([...mod.importedModules].map((m) => seen(m.id ?? '')));
    for (const g of got)
      if (!names.has(g)) out.push(`${from}: the graph has ${g}`);
    for (const n of names)
      if (!got.has(n)) out.push(`${from}: the targets name ${n}`);
  }
  return out.sort();
}

type Run = {
  root: string;
  ws: string;
  before: Resolution;
  graph: Graph;
  errors: string[];
  states: Record<string, string>;
};

/** Resolves every pair from `configureVitest` with the run's own resolver, then runs the project. */
async function runKinds(): Promise<Run> {
  const { ws, root } = workspace();
  let before: Resolution | undefined;
  const files = sources(root);
  const probe: Plugin = {
    name: 'resolve-probe',
    async configureVitest({ project }) {
      const env = project.vite.environments['ssr'];
      const resolver = (
        project as unknown as {
          _resolver: {
            shouldExternalize(id: string): Promise<string | false | undefined>;
          };
        }
      )._resolver;
      if (env === undefined) throw new Error('no ssr environment');
      before = await resolveAll({
        root,
        workspace: ws,
        env: 'e',
        files,
        pairs: files.flatMap((f) =>
          specifiersOf(join(root, f)).map((s) => [f, s] as const),
        ),
        pipeline: {
          ask: async (s, importer) => {
            const r = await env.pluginContainer.resolveId(s, importer);
            return r ? { id: r.id } : null;
          },
          externalized: async (id) =>
            typeof (await resolver.shouldExternalize(id)) === 'string',
          read: fromDisk,
          specifiers: specifiersOf,
        },
      });
    },
  };
  const virtual: Plugin = {
    name: 'virtual-thing',
    resolveId: (id) => (id === 'virtual:thing' ? '\0virtual:thing' : undefined),
    load: (id) =>
      id === '\0virtual:thing' ? `export const v = 'virtual';` : undefined,
  };
  const exitCode = process.exitCode;
  const v = await createVitest(
    { root, config: false, reporters: [], watch: false },
    {
      plugins: [virtual, probe],
      cacheDir: join(ws, '.vite'),
      logLevel: 'silent',
      resolve: { alias: { '#al': join(root, 'src/aliased') } },
      test: {
        include: ['src/**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 1,
      },
    },
  );
  try {
    const result = await v.runTestSpecifications(
      await v.globTestSpecifications(),
      true,
    );
    const graph = v.projects[0]?.vite.environments['ssr']
      ?.moduleGraph as unknown as Graph;
    if (before === undefined) throw new Error('configureVitest did not run');
    const states: Record<string, string> = {};
    const errors: string[] = [];
    for (const m of result.testModules) {
      states[relative(root, m.moduleId)] = m.state();
      for (const e of m.errors())
        errors.push(`${relative(root, m.moduleId)}: ${e.message}`);
      for (const t of m.children.allTests())
        for (const e of t.result().errors ?? [])
          errors.push(`${t.name}: ${e.message}`);
    }
    return { root, ws, before, graph, errors, states };
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
}

describe('against the run (a project in scratch, vitest in-process)', () => {
  let run: Run;
  beforeAll(async () => {
    run = await runKinds();
  }, 60_000);

  it('every module the graph holds for a file of the tree is what its targets named before the run', () => {
    expect(mismatches(run.root, run.before.targets, run.graph)).toEqual([]);
  });

  it('every kind is there', () => {
    const kinds = Object.fromEntries(
      [...run.before.targets].map(([pk, t]) => [
        pk.replace('\n', ' > '),
        t.k === 'package'
          ? `${t.k} ${t.key}${t.inlined ? ' inlined' : ''}`
          : t.k === 'other'
            ? `other ${t.path}${t.query}`
            : t.k === 'file'
              ? `file ${t.path}`
              : t.k,
      ]),
    );
    expect(kinds).toEqual({
      '../shared/out.ts > ./out2': 'file ../shared/out2.ts',
      'src/m.spec.ts > #al/al': 'file src/aliased/al.ts',
      'src/m.spec.ts > ../../shared/out': 'file ../shared/out.ts',
      'src/m.spec.ts > ./a': 'file src/a.ts',
      'src/m.spec.ts > ./a.ts': 'file src/a.ts',
      'src/m.spec.ts > ./b': 'file src/b/index.ts',
      'src/m.spec.ts > ./b/index': 'file src/b/index.ts',
      'src/m.spec.ts > ./both': 'file src/both.js',
      'src/m.spec.ts > ./c.js': 'file src/c.ts',
      'src/m.spec.ts > ./data.json': 'other src/data.json',
      'src/m.spec.ts > ./t.txt?raw': 'other src/t.txt?raw',
      'src/m.spec.ts > ./t.txt?url': 'other src/t.txt?url',
      'src/m.spec.ts > /src/rootrel': 'file src/rootrel.ts',
      'src/m.spec.ts > @sc/pkg': 'package @sc/pkg@8.0.0',
      'src/m.spec.ts > fakepkg': 'package fakepkg@1.2.3',
      'src/m.spec.ts > fakepkg/sub': 'package fakepkg@1.2.3',
      'src/m.spec.ts > node:fs': 'package builtin',
      'src/m.spec.ts > pnoname': 'package pnoname@3.0.0',
      'src/m.spec.ts > pnotype': 'package pnotype@2.0.0 inlined',
      'src/m.spec.ts > virtual:thing': 'package virtual inlined',
      'src/m.spec.ts > vitest': `package vitest@${VITEST}`,
      'src/miss.spec.ts > ./nope': 'missing',
      'src/miss.spec.ts > vitest': `package vitest@${VITEST}`,
    });
    expect(run.before.reached).toEqual([
      '../shared/out.ts',
      '../shared/out2.ts',
    ]);
  });

  it('the spec of every kind passes; the one that imports a missing file fails as node fails', () => {
    expect(run.states).toEqual({
      'src/m.spec.ts': 'passed',
      'src/miss.spec.ts': 'failed',
    });
    expect(run.errors.join('\n')).toMatch(/Cannot find module '\.\/nope'/);
  });
});
