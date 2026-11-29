import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configDefaults } from 'vitest/config';
import {
  UNREAD_FIELDS,
  VITEST_TRIGGERS,
  NAMED_MAPS,
  envChanges,
  envKey,
  hasher,
  keyGlobs,
  loadingOf,
  walk,
  type EnvInput,
  type Hasher,
  type StatCache,
} from './envkey';
import { differ, edit, go, view, workspace, type Go } from './packages.support';
import { Store, storeDir } from './store';

const SCRATCH = process.env['ALIBI_PKGKEY_SCRATCH'] ?? '/tmp/alibi-pkgkey';

let fresh = 0;
function freshDir(kind: string): string {
  for (;;) {
    const dir = join(SCRATCH, `${kind}-${process.pid}-${fresh++}`);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      return realpathSync(dir);
    }
  }
}

const put = (root: string, rel: string, text: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};

const BASE: Record<string, unknown> = {
  name: '@x/pkg',
  version: '1.0.0',
  type: 'module',
  main: './main.js',
  exports: { '.': { import: './a.js', default: './b.js' } },
  scripts: { build: 'x' },
};

function tree(pkg: Record<string, unknown> = BASE) {
  const root = freshDir('pkg');
  put(root, 'package.json', '{ "name": "ws", "version": "0.0.0" }');
  put(root, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
  put(root, 'pkg/package.json', JSON.stringify(pkg));
  put(root, 'pkg/vite.config.ts', 'export default {}');
  const input: EnvInput = {
    alibi: '0.0.0',
    format: 2,
    vitest: '5.1.0',
    vite: '8.3.8',
    node: '26.13.1',
    pipeline: 'vitest',
    config: { root: join(root, 'pkg') },
    defines: '',
    pool: 'forks',
    isolate: true,
    configFile: join(root, 'pkg/vite.config.ts'),
    configImports: [],
    globalSetup: [],
    extra: [],
  };
  return { root, input };
}

const keyed = (
  root: string,
  input: EnvInput,
  triggers: readonly string[] | null = VITEST_TRIGGERS,
  files: Hasher = hasher(),
) =>
  envKey(
    input,
    {
      ...walk(root, keyGlobs(triggers ?? VITEST_TRIGGERS)),
      ...(triggers === null ? {} : { triggers }),
    },
    files,
  );

const moved = (
  change: (pkg: Record<string, unknown>) => Record<string, unknown>,
  triggers?: readonly string[] | null,
) => {
  const { root, input } = tree();
  const t = triggers === undefined ? VITEST_TRIGGERS : triggers;
  const a = keyed(root, input, t);
  put(root, 'pkg/package.json', JSON.stringify(change({ ...BASE })));
  return envChanges(a, keyed(root, input, t));
};

describe("a package.json in the key by vitest's default trigger", () => {
  it("names vitest's own defaults", () => {
    expect(VITEST_TRIGGERS).toEqual(configDefaults.forceRerunTriggers);
  });

  const kept: Array<[string, unknown]> = [
    ['name', '@x/other'],
    ['type', 'commonjs'],
    ['main', './other.js'],
    ['module', './m.js'],
    ['browser', './br.js'],
    ['exports', './only.js'],
    ['imports', { '#a': './a.js' }],
    ['sideEffects', false],
    ['peerDependenciesMeta', { a: { optional: true } }],
    ['bundleDependencies', ['a']],
    ['workspaces', ['p/*']],
    ['packageManager', 'pnpm@12.21.0'],
    ['pnpm', { overrides: { a: '1' } }],
    ['overrides', { a: '1' }],
    ['resolutions', { a: '1' }],
    ['jsnext:main', './j.js'],
    ['jsnext', './j.js'],
    ['style', './s.css'],
    ['sass', './s.scss'],
    ['less', './s.less'],
    ['es2015', './e.js'],
    ['es2020', './e.js'],
    ['script', './s.js'],
    ['types', './t.d.ts'],
    ['typings', './t.d.ts'],
    ['typesVersions', { '*': { '*': ['t/*'] } }],
    ['publishConfig', { directory: 'dist', linkDirectory: true }],
    ['files', ['dist']],
    ['nx', { targets: {} }],
  ];
  for (const [field, value] of kept)
    it(`moves with ${field}, named by the file`, () => {
      expect(moved((p) => ({ ...p, [field]: value }))).toEqual([
        'file pkg/package.json',
      ]);
    });

  for (const map of NAMED_MAPS) {
    const at = (value: unknown) => (p: Record<string, unknown>) => ({
      ...p,
      [map]: value,
    });
    it(`${map}: moves with a name added or gone, not with a range`, () => {
      const base = { a: '^1.0.0', b: 'workspace:*' };
      const from = (to: unknown) => {
        const { root, input } = tree(at(base)({ ...BASE }));
        const a = keyed(root, input);
        put(root, 'pkg/package.json', JSON.stringify(at(to)({ ...BASE })));
        return envChanges(a, keyed(root, input));
      };
      expect(moved(at({ a: '1' }))).toEqual(['file pkg/package.json']);
      expect(from({ ...base, c: '1' })).toEqual(['file pkg/package.json']);
      expect(from({ a: '^1.0.0' })).toEqual(['file pkg/package.json']);
      expect(from({ a: '^2.0.0', b: 'workspace:*' })).toEqual([]);
      expect(from({ b: 'workspace:^', a: '^1.0.0' })).toEqual([]);
      expect(from({ a: 'link:../a', b: 'file:../b' })).toEqual([]);
      expect(from({ a: '', b: 'workspace:*' })).toEqual([
        'file pkg/package.json',
      ]);
      expect(from(['a', 'b'])).toEqual(['file pkg/package.json']);
    });
  }

  it('keeps a dependency map that is no plain object as it is', () => {
    expect(loadingOf('{ "dependencies": ["a"] }')).not.toBe(
      loadingOf('{ "dependencies": ["b"] }'),
    );
    expect(loadingOf('{ "dependencies": { "a": "1" } }')).toBe(
      loadingOf('{ "dependencies": { "a": "2" } }'),
    );
    expect(loadingOf('{ "dependencies": { "a": "1" } }')).not.toBe(
      loadingOf('{ "dependencies": { "$names": ["a"] } }'),
    );
  });

  const unread: Array<[string, unknown]> = [
    ['version', '1.0.1'],
    ['description', 'd'],
    ['keywords', ['k']],
    ['author', 'a'],
    ['license', 'ISC'],
    ['repository', 'r'],
    ['homepage', 'h'],
    ['bugs', 'b'],
    ['funding', 'f'],
    ['scripts', { build: 'y', test: 'z' }],
    ['engines', { node: '>=99' }],
  ];
  it('drops exactly the fields this table drops', () => {
    expect([...UNREAD_FIELDS].sort()).toEqual(unread.map(([f]) => f).sort());
  });
  for (const [field, value] of unread)
    it(`does not move with ${field}`, () => {
      expect(moved((p) => ({ ...p, [field]: value }))).toEqual([]);
    });

  it('does not move when the fields change places', () => {
    expect(
      moved((p) => Object.fromEntries(Object.entries(p).reverse())),
    ).toEqual([]);
  });

  it('moves when the conditions inside exports change places', () => {
    expect(
      moved((p) => ({
        ...p,
        exports: { '.': { default: './b.js', import: './a.js' } },
      })),
    ).toEqual(['file pkg/package.json']);
  });

  it('moves with a field gone, and with null in place of a value', () => {
    expect(moved(({ main: _, ...p }) => p)).toEqual(['file pkg/package.json']);
    expect(moved((p) => ({ ...p, main: null }))).toEqual([
      'file pkg/package.json',
    ]);
  });
});

describe('a package.json keyed by its bytes, as before', () => {
  it('when the config names it beside the defaults', () => {
    for (const named of ['pkg/package.json', '**/package.json/**', '**/*.json'])
      expect(
        moved((p) => ({ ...p, version: '2.0.0' }), [...VITEST_TRIGGERS, named]),
      ).toEqual(['file pkg/package.json']);
  });

  it("when the config's own list replaces the defaults", () => {
    expect(
      moved((p) => ({ ...p, version: '2.0.0' }), ['**/package.json/**']),
    ).toEqual(['file pkg/package.json']);
  });

  it('when the walk does not say which triggers chose it', () => {
    expect(moved((p) => ({ ...p, version: '2.0.0' }), null)).toEqual([
      'file pkg/package.json',
    ]);
  });

  it('when it does not parse, or is no JSON object', () => {
    for (const [from, to] of [
      ['{ "version": "1.0.0", }', '{ "version": "1.0.1", }'],
      ['[{ "version": "1.0.0" }]', '[{ "version": "1.0.1" }]'],
      ['﻿{ "version": "1.0.0" }', '﻿{ "version": "1.0.1" }'],
      ['{ "version": "1.0.0" }', '{ "version": "1.0.0" '],
    ]) {
      const { root, input } = tree();
      put(root, 'pkg/package.json', from!);
      const a = keyed(root, input);
      put(root, 'pkg/package.json', to!);
      expect(envChanges(a, keyed(root, input))).toEqual([
        'file pkg/package.json',
      ]);
    }
    expect(loadingOf('{ "a": 1, }')).toBeUndefined();
    expect(loadingOf('"text"')).toBeUndefined();
    expect(loadingOf('{ "a": 1 }')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps every other file of the walk by its bytes', () => {
    const { root, input } = tree();
    const a = keyed(root, input);
    put(root, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n# x\n");
    put(root, 'pkg/vite.config.ts', 'export default { }');
    expect(envChanges(a, keyed(root, input))).toEqual([
      'config file pkg/vite.config.ts',
      'file pkg/vite.config.ts',
      'file pnpm-lock.yaml',
    ]);
  });
});

describe("a package.json among the builder's files", () => {
  const built = (root: string, input: EnvInput): EnvInput => ({
    ...input,
    addons: [
      {
        name: 'angular',
        answers: true,
        block: {
          parts: [],
          files: [
            { path: join(root, 'pkg/project.json') },
            { path: join(root, 'pkg/package.json'), loading: true },
          ],
          drops: [],
        },
      },
    ],
  });

  it('is keyed by its fields, and every other file of the builder by its bytes', () => {
    const { root, input } = tree();
    put(root, 'pkg/project.json', '{ "name": "pkg" }');
    const a = keyed(root, built(root, input));
    put(
      root,
      'pkg/package.json',
      JSON.stringify({ ...BASE, version: '2.0.0', description: 'x' }),
    );
    expect(envChanges(a, keyed(root, built(root, input)))).toEqual([]);
    put(
      root,
      'pkg/package.json',
      JSON.stringify({ ...BASE, sideEffects: false }),
    );
    const b = keyed(root, built(root, input));
    expect(envChanges(a, b).sort()).toEqual([
      'addon angular file pkg/package.json',
      'file pkg/package.json',
    ]);
    put(root, 'pkg/project.json', '{ "name": "pkg", "tags": [] }');
    expect(envChanges(b, keyed(root, built(root, input)))).toEqual([
      'addon angular file pkg/project.json',
    ]);
  });
});

describe('the stat cache of a package.json by its fields', () => {
  const later = () => Date.now() + 60_000;

  it('keeps the fields hash in the stamp, so a second invocation reads nothing', () => {
    const { root, input } = tree();
    const first = hasher({}, later);
    const a = keyed(root, input, VITEST_TRIGGERS, first);
    const second = hasher(first.cache(), later);
    expect(keyed(root, input, VITEST_TRIGGERS, second)).toEqual(a);
    expect(second.reads()).toBe(0);
  });

  it('reads a stamp of an older store once, one without the fields hash', () => {
    const { root, input } = tree();
    const first = hasher({}, later);
    const a = keyed(root, input, VITEST_TRIGGERS, first);
    const old: StatCache = {};
    for (const [p, s] of Object.entries(first.cache())) {
      const { loading: _, ...rest } = s;
      old[p] = rest;
    }
    const second = hasher(old, later);
    expect(keyed(root, input, VITEST_TRIGGERS, second)).toEqual(a);
    expect(second.reads()).toBe(2);
    const third = hasher(second.cache(), later);
    keyed(root, input, VITEST_TRIGGERS, third);
    expect(third.reads()).toBe(0);
  });
});

const keyOf = (dir: string) => new Store(storeDir(dir)).envs('')?.current;

const SPEC = (body: string, head = '') =>
  `${head}\nimport { expect, it } from 'vitest';\n${body}\n`;

function project(): string {
  return workspace(
    'pkgkey',
    {
      'package.json':
        '{ "name": "proj", "version": "1.0.0", "type": "module", "scripts": { "t": "x" } }\n',
      'nested/package.json': '{ "name": "nested", "version": "1.0.0" }\n',
      'other/package.json': '{ "name": "other", "version": "1.0.0" }\n',
      'lib.ts': 'export const one = () => 1;\n',
      'a.spec.ts': SPEC(
        "it('a1', () => { expect(one()).toBe(1); });",
        "import { one } from './lib';",
      ),
      'c.spec.ts': SPEC("it('c1', () => { expect(3).toBe(3); });"),
      'v.spec.ts': SPEC(
        "it('v1', () => { expect(pkg.version).toBe('1.0.0'); });",
        "import pkg from './package.json';",
      ),
      'r.spec.ts': SPEC(
        "it('r1', () => { expect(JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')).version).toBe('0.0.0'); });",
        "import { readFileSync } from 'node:fs';\nimport { join } from 'node:path';",
      ),
    },
    'proj',
  );
}

const ALL = ['a.spec.ts', 'c.spec.ts', 'r.spec.ts', 'v.spec.ts'];

async function step(dir: string, o: Go, change: () => void) {
  const before = keyOf(dir);
  change();
  const tool = await go(dir, o);
  const plain = await go(dir, { ...o, plugin: false });
  const after = keyOf(dir);
  return {
    ran: tool.ran,
    moved:
      before !== undefined && after !== undefined && before.key !== after.key,
    parts: before && after ? envChanges(before, after) : ['no key'],
    d: differ(view(tool), view(plain)),
    failed: plain.totals['failed'],
  };
}

describe('through the whole tool', () => {
  it(
    "a version bump of a package.json in the key by vitest's default trigger runs nothing",
    { timeout: 600_000 },
    async () => {
      const dir = project();
      const ws = dirname(dir);
      const o: Go = {};
      expect((await go(dir, o)).ran).toEqual(ALL);
      expect((await go(dir, o)).ran).toEqual([]);

      const bump = await step(dir, o, () => {
        edit(dir, 'nested/package.json', '"1.0.0"', '"1.0.1"');
        edit(
          dir,
          'nested/package.json',
          '"name"',
          '"scripts": { "b": "x" }, "name"',
        );
        edit(
          dir,
          'nested/package.json',
          '"name"',
          '"description": "d", "name"',
        );
      });
      expect(bump).toEqual({
        ran: [],
        moved: false,
        parts: [],
        d: [],
        failed: 0,
      });

      const imported = await step(dir, o, () =>
        edit(dir, 'package.json', '"t": "x"', '"t": "y"'),
      );
      expect(imported).toEqual({
        ran: ['v.spec.ts'],
        moved: false,
        parts: [],
        d: [],
        failed: 0,
      });

      const own = await step(dir, o, () =>
        edit(dir, 'package.json', '"1.0.0"', '"1.0.1"'),
      );
      expect(own).toEqual({
        ran: ['v.spec.ts'],
        moved: false,
        parts: [],
        d: [],
        failed: 1,
      });
      edit(dir, 'package.json', '"1.0.1"', '"1.0.0"');
      expect((await go(dir, o)).ran).toEqual(['v.spec.ts']);

      const read = await step(dir, o, () =>
        edit(ws, 'package.json', '"0.0.0"', '"0.0.1"'),
      );
      expect(read).toEqual({
        ran: ['r.spec.ts'],
        moved: false,
        parts: [],
        d: [],
        failed: 1,
      });
      edit(ws, 'package.json', '"0.0.1"', '"0.0.0"');
      expect((await go(dir, o)).ran).toEqual(['r.spec.ts']);

      const kept = await step(dir, o, () =>
        edit(
          dir,
          'nested/package.json',
          '"name"',
          '"sideEffects": false, "name"',
        ),
      );
      expect(kept).toEqual({
        ran: ALL,
        moved: true,
        parts: ['file proj/nested/package.json'],
        d: [],
        failed: 0,
      });
      expect((await go(dir, o)).ran).toEqual([]);
    },
  );

  it(
    'a version bump of a package.json the config names moves the key',
    { timeout: 600_000 },
    async () => {
      const dir = project();
      const o: Go = {
        test: {
          forceRerunTriggers: [...VITEST_TRIGGERS, '**/nested/package.json'],
        },
      };
      expect((await go(dir, o)).ran).toEqual(ALL);
      expect((await go(dir, o)).ran).toEqual([]);
      const bump = await step(dir, o, () =>
        edit(dir, 'nested/package.json', '"1.0.0"', '"1.0.1"'),
      );
      expect(bump).toEqual({
        ran: ALL,
        moved: true,
        parts: ['file proj/nested/package.json'],
        d: [],
        failed: 0,
      });
      const other = await step(dir, o, () =>
        edit(dir, 'other/package.json', '"1.0.0"', '"1.0.1"'),
      );
      expect(other).toEqual({
        ran: [],
        moved: false,
        parts: [],
        d: [],
        failed: 0,
      });
    },
  );
});
