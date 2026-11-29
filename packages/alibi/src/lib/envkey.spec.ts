import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { version as viteVersion } from 'vite';
import { createVitest, version as vitestVersion } from 'vitest/node';
import {
  ABSENT,
  CORE_ENTRIES,
  envChanges,
  extendsOf,
  readJsonc,
  envKey,
  expandBraces,
  hasher,
  keptConfig,
  keyGlobs,
  matcher,
  matches,
  plain,
  walk,
  toolPart,
  type EnvInput,
  type StatCache,
} from './envkey';
import { addonStamp } from './plugin';
import { serialize } from './store';

const WORKTREE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../..',
);
const SCRATCH = '/tmp/alibi-envkey/spec';
const DEFAULTS = ['**/package.json', '**/{vitest,vite}.config.*'];

type Pm = ((
  globs: string | string[],
  options: { dot: boolean },
) => (path: string) => boolean) & {
  isMatch(
    path: string,
    glob: string | string[],
    options: { dot: boolean },
  ): boolean;
};
const picomatch = createRequire(
  join(realpathSync(join(WORKTREE, 'node_modules/vitest')), 'package.json'),
)('picomatch') as Pm;

const vitestMatch = (globs: string[], path: string) =>
  picomatch(globs, { dot: true })(path);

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

describe('the matcher against vitest picomatch (dot: true)', () => {
  const root = '/w/root';
  const paths = [
    'package.json',
    'a/package.json',
    '.github/package.json',
    'a/.hidden/package.json',
    '.config/vitest.config.mts',
    'vite.config.ts',
    'pkg/vitest.config.ts',
    'pkg/vite.config.mjs',
    'pkg/vitest.workspace.ts',
    'src/x.json',
    '.github/.cache/x.json',
    'x/.cache/y/z.json',
    'a/b.yaml',
    '.x.json',
    'tsconfig.json',
    'pkg/tsconfig.spec.json',
    '.n/tsconfig.base.json',
    'pnpm-lock.yaml',
    'sub/pnpm-lock.yaml',
    'q/r.txt',
  ];
  const cases: Array<[string, string[]]> = [
    ['default triggers', DEFAULTS],
    ['braces', ['**/*.{json,yaml}', '{src,.github}/**/x.json']],
    ['negation', ['**/package.json', '!**/a/**']],
    ['dot-folder', ['.github/**', '**/.cache/**']],
    ['leading ./', ['./src/x.json']],
    ['tool globs', keyGlobs([])],
  ];
  for (const [label, globs] of cases)
    it(`${label}: every path vitest matches is matched`, () => {
      const m = matcher(globs);
      const missed = paths.filter(
        (p) =>
          (vitestMatch(globs, `${root}/${p}`) || vitestMatch(globs, p)) &&
          !matches(m, p, `${root}/${p}`),
      );
      expect(missed).toEqual([]);
    });

  it('matches what vitest matches and nothing more for the default triggers', () => {
    const m = matcher(DEFAULTS);
    const got = paths.filter((p) => matches(m, p, `${root}/${p}`));
    const want = paths.filter((p) => vitestMatch(DEFAULTS, `${root}/${p}`));
    expect(got).toEqual(want);
    expect(got).toContain('.github/package.json');
    expect(got).toContain('.config/vitest.config.mts');
  });

  it('takes every file for a negation, which picomatch matches against nearly any path', () => {
    expect(vitestMatch(['!**/a/**'], `${root}/q/r.txt`)).toBe(true);
    expect(matcher(['!**/a/**']).all).toBe(true);
    expect(matcher(['**/[.]rc.json']).all).toBe(true);
    expect(matcher(['**/@(a|b).json']).all).toBe(true);
    expect(matcher(DEFAULTS).all).toBe(false);
  });

  it('matches a pattern with .. where vitest matches nothing, since a walked path holds no ..', () => {
    const globs = [
      'src/../src/x.json',
      `${root}/../root/src/x.json`,
      '**/../src/x.json',
    ];
    for (const g of globs) {
      expect(vitestMatch([g], `${root}/src/x.json`)).toBe(false);
      expect(matches(matcher([g]), 'src/x.json', `${root}/src/x.json`)).toBe(
        true,
      );
    }
  });

  it('writes braces out, nested ones included', () => {
    expect(expandBraces('**/{vitest,vite}.config.*')).toEqual([
      '**/vitest.config.*',
      '**/vite.config.*',
    ]);
    expect(expandBraces('{a,{b,.c}}/x')).toEqual(['a/x', 'b/x', '.c/x']);
    expect(expandBraces('{1..3}.json')).toEqual(['{1..3}.json']);
  });

  it('never matches less than picomatch on random globs and paths', () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const pick = <T>(xs: readonly T[]) => xs[rand(xs.length)]!;
    const names = [
      'a',
      'b',
      'A',
      '.a',
      '.b',
      'x.json',
      '.x.json',
      'ab.ts',
      'package.json',
      'Package.json',
    ];
    const segs = [
      '*',
      '**',
      '?',
      'a',
      '.a',
      '*.json',
      '.*',
      'a*',
      '{a,.b}',
      '{x.json,b}',
      'package.json',
      '?.json',
    ];
    let compared = 0;
    let more = 0;
    let both = 0;
    for (let n = 0; n < 20000; n++) {
      const glob = Array.from({ length: 1 + rand(3) }, () => pick(segs)).join(
        '/',
      );
      const path = Array.from({ length: 1 + rand(4) }, () => pick(names)).join(
        '/',
      );
      const want =
        vitestMatch([glob], `${root}/${path}`) || vitestMatch([glob], path);
      const got = matches(matcher([glob]), path, `${root}/${path}`);
      compared++;
      if (got && !want) more++;
      if (got && want) both++;
      if (want) expect([glob, path, got]).toEqual([glob, path, true]);
    }
    console.log(
      `random globs: ${compared} compared, ${both} matched by both, ${more} by the tool only`,
    );
  });
});

function handTree(): string {
  const root = freshDir('tree');
  for (const rel of [
    'package.json',
    'a/package.json',
    '.github/package.json',
    'x/.hidden/package.json',
    'node_modules/p/package.json',
    'a/node_modules/q/package.json',
    'vite.config.ts',
    'sub/vitest.config.mts',
    'sub/vitest.workspace.ts',
    'tsconfig.json',
    'tsconfig.base.json',
    'pkg/tsconfig.spec.json',
    'pkg/src/index.ts',
    'pnpm-lock.yaml',
    'sub/pnpm-lock.yaml',
    'target/package.json',
  ])
    put(root, rel, `{"at":"${rel}"}`);
  symlinkSync(
    join(root, 'target/package.json'),
    join(root, 'sub/package.json'),
  );
  symlinkSync(join(root, 'target'), join(root, 'linked'));
  return root;
}

describe('the walk', () => {
  it('answers the matching files of a hand-made tree, node_modules left out', () => {
    const root = handTree();
    const w = walk(root, keyGlobs(DEFAULTS));
    expect(w.root).toBe(root);
    expect(w.unreadable).toEqual([]);
    expect(w.files).toEqual([
      '.github/package.json',
      'a/package.json',
      'package.json',
      'pkg/tsconfig.spec.json',
      'pnpm-lock.yaml',
      'sub/package.json',
      'sub/vitest.config.mts',
      'target/package.json',
      'tsconfig.base.json',
      'tsconfig.json',
      'vite.config.ts',
      'x/.hidden/package.json',
    ]);
  });

  it('names a folder it cannot list, so the key does not leave it out silently', () => {
    const root = handTree();
    put(root, 'shut/package.json', '{}');
    chmodSync(join(root, 'shut'), 0o000);
    try {
      const w = walk(root, keyGlobs(DEFAULTS));
      expect(w.unreadable).toEqual(['shut']);
      const parts = envKey(keyTree().input, w, hasher()).parts.map(([n]) => n);
      expect(parts).toContain('unreadable shut');
    } finally {
      chmodSync(join(root, 'shut'), 0o755);
    }
  });
});

const touchOld = (path: string, seconds: number) =>
  utimesSync(path, seconds, seconds);

describe('the stat cache', () => {
  const later = () => Date.now() + 60_000;

  it('confirms an unchanged file by its stamp and reads it again when it changed', () => {
    const root = freshDir('stat');
    const f = join(root, 'f.json');
    writeFileSync(f, 'aaaa');
    const first = hasher({}, later);
    const h1 = first.hash(f);
    expect(first.reads()).toBe(1);
    const again = hasher(first.cache(), later);
    expect(again.hash(f)).toBe(h1);
    expect(again.reads()).toBe(0);
    writeFileSync(f, 'aaab');
    const third = hasher(again.cache(), later);
    expect(third.hash(f)).not.toBe(h1);
    expect(third.reads()).toBe(1);
  });

  it('sees a change of the same size within the same millisecond, by nanoseconds and ctime', () => {
    const root = freshDir('stat');
    const f = join(root, 'f.json');
    let sameMs = 0;
    for (let n = 0; n < 50; n++) {
      writeFileSync(f, 'aaaa');
      const a = hasher({}, later);
      const ha = a.hash(f);
      const before = statSync(f, { bigint: true });
      writeFileSync(f, 'bbbb');
      const after = statSync(f, { bigint: true });
      if (before.mtimeMs === after.mtimeMs) sameMs++;
      expect(hasher(a.cache(), later).hash(f)).not.toBe(ha);
    }
    console.log(
      `same-size rewrites inside one millisecond: ${sameMs} of 50, all seen`,
    );
    expect(sameMs).toBeGreaterThan(0);
  });

  it('sees a change whose modification time was set back, by ctime', () => {
    const root = freshDir('stat');
    const f = join(root, 'f.json');
    writeFileSync(f, 'aaaa');
    touchOld(f, 1_700_000_000);
    const a = hasher({}, later);
    const ha = a.hash(f);
    writeFileSync(f, 'bbbb');
    touchOld(f, 1_700_000_000);
    expect(hasher(a.cache(), later).hash(f)).not.toBe(ha);
  });

  it('trusts a stamp that matches size, times and inode: the limit, shown with a stamp that lies', () => {
    const root = freshDir('stat');
    const f = join(root, 'f.json');
    writeFileSync(f, 'aaaa');
    const a = hasher({}, later);
    a.hash(f);
    const lying: StatCache = {};
    for (const [p, s] of Object.entries(a.cache()))
      lying[p] = { ...s, hash: 'stale' };
    expect(hasher(lying, later).hash(f)).toBe('stale');
  });

  it('keeps no stamp for a file changed in the last two seconds', () => {
    const root = freshDir('stat');
    const f = join(root, 'f.json');
    writeFileSync(f, 'aaaa');
    const a = hasher();
    a.hash(f);
    expect(a.cache()).toEqual({});
  });

  it('hashes a missing file and a folder to their own words', () => {
    const root = freshDir('stat');
    expect(hasher().hash(join(root, 'none'))).toBe(ABSENT);
    expect(hasher().hash(root)).toBe('not a file');
  });
});

function keyTree() {
  const root = handTree();
  put(root, 'tsconfig.base.json', '{"compilerOptions":{"target":"es2022"}}');
  put(root, 'pkg/tsconfig.json', '{"extends":"../tsconfig.base.json"}');
  put(root, 'pkg/vite.config.ts', 'export default {}');
  put(root, 'pkg/shared.ts', 'export const x = 1');
  put(root, 'pkg/gs.ts', "import './gdep'");
  put(root, 'pkg/gdep.ts', 'export {}');
  put(root, 'pkg/vite.tsconfig.json', '{}');
  const input: EnvInput = {
    alibi: '0.0.0',
    format: 2,
    vitest: '5.1.0',
    vite: '8.3.8',
    node: '26.13.1',
    pipeline: 'vitest',
    config: {
      root: join(root, 'pkg'),
      testNamePattern: /a/,
      shard: { index: 1, count: 2 },
      maxWorkers: 4,
      minWorkers: 1,
      fileParallelism: true,
      coverage: {
        reportsDirectory: '/r/coverage',
        coverageFilesDirectory: '/r/coverage/.tmp',
        provider: 'v8',
        enabled: false,
      },
      bail: 0,
      retry: 0,
      testTimeout: 5000,
      deps: { web: { transformGlobPattern: /a/ } },
      sequence: { shuffle: false, seed: 1, hooks: 'stack' },
      env: { VITE_A: '1' },
    },
    defines: 'globalThis.X = 1',
    pool: 'forks',
    isolate: true,
    configFile: join(root, 'pkg/vite.config.ts'),
    configImports: [join(root, 'pkg/shared.ts')],
    globalSetup: [join(root, 'pkg/gs.ts'), join(root, 'pkg/gdep.ts')],
    extra: [join(root, 'pkg/vite.tsconfig.json')],
  };
  return { root, input };
}

const keyOf = (root: string, input: EnvInput, cache: StatCache = {}) =>
  envKey(input, walk(root, keyGlobs(DEFAULTS)), hasher(cache));

describe('the key', () => {
  it('is the same for the same tree twice, with and without the stat cache', () => {
    const { root, input } = keyTree();
    const a = keyOf(root, input);
    const files = hasher({}, () => Date.now() + 60_000);
    const b = envKey(input, walk(root, keyGlobs(DEFAULTS)), files);
    const c = envKey(
      input,
      walk(root, keyGlobs(DEFAULTS)),
      hasher(files.cache()),
    );
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(envChanges(a, b)).toEqual([]);
  });

  const values: Array<[string, (i: EnvInput) => EnvInput, string[]]> = [
    ['alibi', (i) => ({ ...i, alibi: '0.0.1' }), ['alibi']],
    ['format', (i) => ({ ...i, format: 3 }), ['format']],
    ['vitest', (i) => ({ ...i, vitest: '5.1.1' }), ['vitest']],
    ['vite', (i) => ({ ...i, vite: '8.3.9' }), ['vite']],
    ['node', (i) => ({ ...i, node: '26.13.2' }), ['node']],
    ['pipeline', (i) => ({ ...i, pipeline: 'bundler' }), ['pipeline']],
    [
      'a config value',
      (i) => ({ ...i, config: { ...i.config, env: { VITE_A: '2' } } }),
      ['config.env'],
    ],
    [
      'a config pattern',
      (i) => ({
        ...i,
        config: { ...i.config, deps: { web: { transformGlobPattern: /b/ } } },
      }),
      ['config.deps'],
    ],
    [
      'the retries',
      (i) => ({ ...i, config: { ...i.config, retry: 2 } }),
      ['config.retry'],
    ],
    [
      'the test timeout',
      (i) => ({ ...i, config: { ...i.config, testTimeout: 9000 } }),
      ['config.testTimeout'],
    ],
    ['defines', (i) => ({ ...i, defines: 'globalThis.X = 2' }), ['defines']],
    ['pool', (i) => ({ ...i, pool: 'threads' }), ['pool']],
    ['isolate', (i) => ({ ...i, isolate: false }), ['isolate']],
  ];
  for (const [label, change, names] of values)
    it(`changes with ${label} alone, and names it`, () => {
      const { root, input } = keyTree();
      const a = keyOf(root, input);
      const b = keyOf(root, change(input));
      expect(b.key).not.toBe(a.key);
      expect(envChanges(a, b)).toEqual(names);
    });

  const edits: Array<[string, string, string[]]> = [
    [
      'the config file, a trigger too',
      'pkg/vite.config.ts',
      ['config file pkg/vite.config.ts', 'file pkg/vite.config.ts'],
    ],
    [
      'what the config imports',
      'pkg/shared.ts',
      ['config import pkg/shared.ts'],
    ],
    ['a global setup file', 'pkg/gs.ts', ['global setup pkg/gs.ts']],
    [
      'a file of the global setup closure',
      'pkg/gdep.ts',
      ['global setup pkg/gdep.ts'],
    ],
    [
      'a tsconfig another one extends',
      'tsconfig.base.json',
      [
        'file tsconfig.base.json',
        'extends tsconfig.base.json',
        'unreadable extends tsconfig.base.json',
      ],
    ],
    [
      'a package.json in a dot-folder',
      '.github/package.json',
      ['file .github/package.json'],
    ],
    ['the lockfile', 'pnpm-lock.yaml', ['file pnpm-lock.yaml']],
  ];
  for (const [label, rel, names] of edits)
    it(`changes with ${label} alone, and names it`, () => {
      const { root, input } = keyTree();
      const a = keyOf(root, input);
      put(root, rel, 'changed');
      const b = keyOf(root, input);
      expect(b.key).not.toBe(a.key);
      expect(envChanges(a, b)).toEqual(names);
    });

  it('changes with a new package.json in a sub-folder, named as new', () => {
    const { root, input } = keyTree();
    const a = keyOf(root, input);
    put(root, 'pkg/deep/package.json', '{}');
    const b = keyOf(root, input);
    expect(b.key).not.toBe(a.key);
    expect(envChanges(a, b)).toEqual(['file pkg/deep/package.json']);
  });

  it('changes when a file moves with its bytes: the path is hashed', () => {
    const { root, input } = keyTree();
    const a = keyOf(root, input);
    const moved = { ...input, configImports: [join(root, 'pkg/shared2.ts')] };
    put(root, 'pkg/shared2.ts', 'export const x = 1');
    const b = keyOf(root, moved);
    expect(b.key).not.toBe(a.key);
    expect(envChanges(a, b)).toEqual([
      'config import pkg/shared2.ts',
      'config import pkg/shared.ts',
    ]);
  });

  it('changes with a file that went, named as gone', () => {
    const { root, input } = keyTree();
    const a = keyOf(root, input);
    const b = keyOf(root, { ...input, configImports: [] });
    expect(envChanges(a, b)).toEqual(['config import pkg/shared.ts']);
  });

  it('does not change with a file under node_modules, nor with a file no glob matches', () => {
    const { root, input } = keyTree();
    const a = keyOf(root, input);
    put(root, 'node_modules/p/package.json', 'changed');
    put(root, 'a/node_modules/q/package.json', 'changed');
    put(root, 'pkg/src/index.ts', 'changed');
    put(root, 'sub/pnpm-lock.yaml', 'changed');
    expect(keyOf(root, input)).toEqual(a);
  });

  it('does not change with the seed alone, unless shuffle is on', () => {
    const { root, input } = keyTree();
    const seeded = (seed: number, shuffle: boolean): EnvInput => ({
      ...input,
      config: { ...input.config, sequence: { shuffle, seed, hooks: 'stack' } },
    });
    expect(keyOf(root, seeded(2, false))).toEqual(
      keyOf(root, seeded(3, false)),
    );
    const a = keyOf(root, seeded(2, true));
    const b = keyOf(root, seeded(3, true));
    expect(b.key).not.toBe(a.key);
    expect(envChanges(a, b)).toEqual(['config.sequence']);
    expect(keptConfig({ sequence: { shuffle: false, seed: 1 } })).toEqual({
      sequence: { shuffle: false },
    });
  });

  const coverage = (over: Record<string, unknown>) => ({
    reportsDirectory: '/r/coverage',
    coverageFilesDirectory: '/r/coverage/.tmp',
    provider: 'v8',
    enabled: false,
    ...over,
  });
  const choosing: Array<[string, string, unknown]> = [
    ['testNamePattern', 'testNamePattern', /b/],
    ['shard', 'shard', { index: 2, count: 2 }],
    ['maxWorkers', 'maxWorkers', 1],
    ['minWorkers', 'minWorkers', 2],
    ['fileParallelism', 'fileParallelism', false],
    [
      'the coverage directory',
      'coverage',
      coverage({
        reportsDirectory: '/r/other',
        coverageFilesDirectory: '/r/other/.tmp-1-2',
      }),
    ],
    ['the coverage provider', 'coverage', coverage({ provider: 'istanbul' })],
    ['coverage enabled', 'coverage', coverage({ enabled: true })],
    ['bail', 'bail', 1],
  ];
  for (const [label, field, other] of choosing)
    it(`does not change with ${label} alone, which only chooses which tests run, how many files run at once, when the run stops, or what coverage does`, () => {
      const { root, input } = keyTree();
      const a = keyOf(root, input);
      const b = keyOf(root, {
        ...input,
        config: { ...input.config, [field]: other },
      });
      const without = { ...input.config };
      delete without[field];
      const c = keyOf(root, { ...input, config: without });
      expect(b).toEqual(a);
      expect(c).toEqual(a);
      expect(envChanges(a, b)).toEqual([]);
      expect(a.parts.some(([n]) => n === `config.${field}`)).toBe(false);
    });

  it('keeps what JSON would lose', () => {
    expect(
      plain({ p: /a/g, f: function named() {}, n: 1n, u: undefined }),
    ).toEqual({
      p: { $regexp: 'a', flags: 'g' },
      f: { $function: 'named' },
      n: { $bigint: '1' },
      u: undefined,
    });
  });
});

describe('the parts of an add-on', () => {
  const names = (k: { parts: readonly (readonly [string, string])[] }) =>
    k.parts.map(([n]) => n);
  const block = (
    parts: [string, string][],
    files: { path: string; hash?: string }[] = [],
    drops: string[] = [],
  ) => ({ parts, files, drops });

  it('come after extra, its own files first, then its parts, then its files', () => {
    const { root, input } = keyTree();
    const plainKey = names(keyOf(root, input));
    const got = names(
      keyOf(root, {
        ...input,
        addons: [
          {
            name: 'b',
            answers: true,
            block: block([['x', 'h']], [{ path: join(root, 'pkg/shared.ts') }]),
          },
        ],
      }),
    );
    expect(plainKey.at(-1)).toBe('extra pkg/vite.tsconfig.json');
    expect(got).toEqual([
      ...plainKey,
      'addon b',
      'addon b: x',
      'addon b file pkg/shared.ts',
    ]);
  });

  it('are in the order of the add-ons’ names, whatever the order of the list', () => {
    const { root, input } = keyTree();
    const z = { name: 'z', answers: false, block: block([['p', '1']]) };
    const a = { name: 'a', answers: true, block: block([['p', '2']]) };
    const one = keyOf(root, { ...input, addons: [z, a] });
    expect(keyOf(root, { ...input, addons: [a, z] })).toEqual(one);
    expect(names(one).filter((n) => n.startsWith('addon '))).toEqual([
      'addon a',
      'addon a: p',
      'addon z',
      'addon z: p',
    ]);
  });

  it('are none for a listed add-on with no block, no own files and no platform that answers', () => {
    const { root, input } = keyTree();
    expect(
      keyOf(root, { ...input, addons: [{ name: 'n', answers: false }] }),
    ).toEqual(keyOf(root, input));
  });

  it('take config fields out only for the add-on whose platform answers', () => {
    const { root, input } = keyTree();
    const got = names(
      keyOf(root, {
        ...input,
        addons: [
          { name: 'a', answers: true, block: block([], [], ['testTimeout']) },
          { name: 'b', answers: false, block: block([], [], ['retry']) },
        ],
      }),
    );
    expect(got).not.toContain('config.testTimeout');
    expect(got).toContain('config.retry');
  });

  it('name its own files by what its entry modules reach, not by every file of its folder', () => {
    const { root, input } = keyTree();
    const dir = freshDir('addon-tool');
    put(dir, 'entry.ts', "import { d } from './dep';\nexport const e = d;\n");
    put(dir, 'dep.ts', 'export const d = 1;\n');
    put(dir, 'other.ts', 'export const o = 1;\n');
    const keyed = () =>
      keyOf(root, {
        ...input,
        addons: [
          { name: 't', answers: true, tool: { dir, entries: ['entry'] } },
        ],
      });
    const a = keyed();
    put(dir, 'other.ts', 'export const o = 2;\n');
    expect(envChanges(a, keyed())).toEqual([]);
    put(dir, 'dep.ts', 'export const d = 2;\n');
    expect(envChanges(a, keyed())).toEqual(['addon t']);
  });
});

describe("the tool's own part, reached through a link", () => {
  const built = () => {
    const ws = freshDir('tool-link');
    put(
      ws,
      'dist/alibi/package.json',
      JSON.stringify({ name: '@mmstack/alibi', version: '0.0.0' }),
    );
    put(ws, 'dist/alibi/plugin.mjs', "export * from './run-a.mjs';\n");
    put(ws, 'dist/alibi/run-a.mjs', 'export const r = 1;\n');
    mkdirSync(join(ws, 'node_modules/@mmstack'), { recursive: true });
    const link = join(ws, 'node_modules/@mmstack/alibi');
    symlinkSync(join(ws, 'dist/alibi'), link);
    return { ws, real: join(ws, 'dist/alibi'), link };
  };
  const part = (dir: string) => toolPart(dir, hasher(), CORE_ENTRIES);

  it('is the part of the folder the link points at', () => {
    const { real, link } = built();
    expect(part(link)).toBe(part(real));
  });

  it('moves with a changed byte of a built file', () => {
    const { real, link } = built();
    const before = part(link);
    put(real, 'run-a.mjs', 'export const r = 2;\n');
    expect(part(link)).not.toBe(before);
  });

  it("gives the add-on's stamp of built code the folder the link points at", () => {
    const { real, link } = built();
    expect(addonStamp({ dir: link, entries: CORE_ENTRIES })).toBe(
      addonStamp({ dir: real, entries: CORE_ENTRIES }),
    );
  });

  it('is made from the path as it is when the link points nowhere', () => {
    const { ws } = built();
    const nowhere = join(ws, 'node_modules/@mmstack/gone');
    symlinkSync(join(ws, 'dist/gone'), nowhere);
    expect(part(nowhere)).toBe(
      createHash('sha256').update(serialize(nowhere)).digest('hex'),
    );
  });
});

describe('the extends a tsconfig names', () => {
  const names = (
    k: { parts: readonly (readonly [string, string])[] },
    prefix: string,
  ) => k.parts.map(([n]) => n).filter((n) => n.startsWith(prefix));

  it('follows a chain under any name, and names a change at either end', () => {
    const { root, input } = keyTree();
    put(root, 'pkg2/tsconfig.json', '{ "extends": "./base.settings.json" }');
    put(
      root,
      'pkg2/base.settings.json',
      '{ "extends": "../shared/strict.json" }',
    );
    put(
      root,
      'shared/strict.json',
      '{ "compilerOptions": { "strict": true } }',
    );
    const a = keyOf(root, input);
    expect(names(a, 'extends ')).toEqual([
      'extends pkg2/base.settings.json',
      'extends shared/strict.json',
      'extends tsconfig.base.json',
    ]);
    put(
      root,
      'pkg2/base.settings.json',
      '{ "extends": "../shared/strict.json", "x": 1 }',
    );
    const b = keyOf(root, input);
    expect(envChanges(a, b)).toEqual(['extends pkg2/base.settings.json']);
    put(
      root,
      'shared/strict.json',
      '{ "compilerOptions": { "strict": false } }',
    );
    const c = keyOf(root, input);
    expect(envChanges(b, c)).toEqual(['extends shared/strict.json']);
  });

  it('reads extends past a comment and a trailing comma', () => {
    const text = [
      '\uFEFF{',
      '  // "extends": "./not-this.json",',
      '  /* a block, with "quotes" */ "extends": "./base.json", // after',
      '  "compilerOptions": { "paths": { "a/*": ["./src/*",], }, },',
      '  "s": "a // not a comment, nor /* this */ ,}",',
      '}',
    ].join('\n');
    expect(extendsOf(text)).toEqual(['./base.json']);
    expect(readJsonc('{ "a": "x\\"y", }')).toEqual({ a: 'x"y' });
    const { root, input } = keyTree();
    put(root, 'pkg2/tsconfig.json', text);
    put(root, 'pkg2/base.json', '{}');
    expect(names(keyOf(root, input), 'extends pkg2')).toEqual([
      'extends pkg2/base.json',
    ]);
  });

  it('follows an extends array, and a name without .json as TypeScript tries it', () => {
    const { root, input } = keyTree();
    put(root, 'pkg2/tsconfig.json', '{ "extends": ["./one.json", "../two"] }');
    put(root, 'pkg2/one.json', '{}');
    put(root, 'two.json', '{}');
    const a = keyOf(root, input);
    expect(names(a, 'extends ')).toEqual([
      'extends pkg2/one.json',
      'extends tsconfig.base.json',
      'extends two',
      'extends two.json',
    ]);
    put(root, 'two.json', '{"x":1}');
    expect(envChanges(a, keyOf(root, input))).toEqual(['extends two.json']);
  });

  it('adds nothing for an extends that names a package', () => {
    const { root, input } = keyTree();
    const a = names(keyOf(root, input), 'extends ');
    put(
      root,
      'pkg2/tsconfig.json',
      '{ "extends": ["@tsconfig/node22/tsconfig.json", "pkg"] }',
    );
    expect(names(keyOf(root, input), 'extends ')).toEqual(a);
  });

  it('ends on a cycle', () => {
    const { root, input } = keyTree();
    put(root, 'pkg2/tsconfig.json', '{ "extends": "./a.json" }');
    put(root, 'pkg2/a.json', '{ "extends": "./b.json" }');
    put(root, 'pkg2/b.json', '{ "extends": "./a.json" }');
    put(root, 'pkg3/tsconfig.json', '{ "extends": "./tsconfig.json" }');
    expect(names(keyOf(root, input), 'extends pkg')).toEqual([
      'extends pkg2/a.json',
      'extends pkg2/b.json',
      'extends pkg3/tsconfig.json',
    ]);
  });

  it('names an extends the scan cannot read', () => {
    const { root, input } = keyTree();
    put(root, 'pkg2/tsconfig.json', "{ 'extends': './a.json' }");
    const a = keyOf(root, input);
    expect(names(a, 'unreadable extends')).toEqual([
      'unreadable extends pkg2/tsconfig.json',
    ]);
    put(root, 'pkg2/tsconfig.json', "{ 'extends': './b.json' }");
    expect(envChanges(a, keyOf(root, input))).toEqual([
      'file pkg2/tsconfig.json',
    ]);
  });

  it('keeps what extends names in the stat cache, so a second invocation reads nothing', () => {
    const { root, input } = keyTree();
    put(root, 'pkg2/tsconfig.json', '{ "extends": "./one.json" }');
    put(root, 'pkg2/one.json', '{}');
    const w = walk(root, keyGlobs(DEFAULTS));
    const first = hasher({}, () => Date.now() + 60_000);
    const a = envKey(input, w, first);
    const second = hasher(first.cache(), () => Date.now() + 60_000);
    expect(envKey(input, w, second)).toEqual(a);
    expect(second.reads()).toBe(0);
    expect(names(a, 'extends pkg2')).toEqual(['extends pkg2/one.json']);
  });

  it('changes with an extra file the caller names', () => {
    const { root, input } = keyTree();
    const a = keyOf(root, input);
    expect(names(a, 'extra ')).toEqual(['extra pkg/vite.tsconfig.json']);
    put(root, 'pkg/vite.tsconfig.json', '{"x":1}');
    expect(envChanges(a, keyOf(root, input))).toEqual([
      'extra pkg/vite.tsconfig.json',
    ]);
  });
});

describe('on this repository, read-only', () => {
  it('walks the worktree once; the stat cache leaves every file unread the second time', () => {
    const t0 = performance.now();
    const w = walk(WORKTREE, keyGlobs(DEFAULTS));
    const walkMs = performance.now() - t0;
    const defaults = matcher(DEFAULTS);
    const kinds = new Map<string, number>();
    const count = (k: string) => kinds.set(k, (kinds.get(k) ?? 0) + 1);
    for (const f of w.files) {
      const base = f.slice(f.lastIndexOf('/') + 1);
      const kind =
        base === 'package.json'
          ? 'package.json'
          : /^(vitest|vite)\.config\./.test(base)
            ? 'vite/vitest config'
            : /^tsconfig.*\.json$/.test(base)
              ? 'tsconfig'
              : 'lockfile';
      count(kind);
      if (f.startsWith('tmp/')) count('all under tmp/');
      if (matches(defaults, f, join(w.root, f))) count('default triggers');
      if (matches(defaults, f, join(w.root, f)) && f.startsWith('tmp/'))
        count('default triggers under tmp/');
    }
    const cold = hasher({}, () => Date.now() + 60_000);
    const t1 = performance.now();
    for (const f of w.files) cold.hash(join(w.root, f));
    const coldMs = performance.now() - t1;
    const t2 = performance.now();
    const w2 = walk(WORKTREE, keyGlobs(DEFAULTS));
    const warm = hasher(cold.cache());
    for (const f of w2.files) warm.hash(join(w2.root, f));
    const warmMs = performance.now() - t2;
    console.log(
      JSON.stringify({
        files: w.files.length,
        unreadable: w.unreadable,
        kinds: Object.fromEntries(kinds),
        walkMs: Math.round(walkMs),
        coldHashMs: Math.round(coldMs),
        warmWalkAndHashMs: Math.round(warmMs),
        coldReads: cold.reads(),
        warmReads: warm.reads(),
      }),
    );
    expect(w2.files).toEqual(w.files);
    expect(warm.reads()).toBe(0);
    expect(w.files.every((f) => !f.split('/').includes('node_modules'))).toBe(
      true,
    );
  });

  it("gives packages/mesh/protocol's serialized config the same key from two vitest instances", async () => {
    const base = freshDir('repo');
    const nm = join(base, 'node_modules');
    mkdirSync(nm);
    for (const name of readdirSync(join(WORKTREE, 'node_modules')))
      symlinkSync(join(WORKTREE, 'node_modules', name), join(nm, name));
    for (const name of readdirSync(WORKTREE))
      if (/^tsconfig.*\.json$|^package\.json$|^pnpm-lock\.yaml$/.test(name))
        cpSync(join(WORKTREE, name), join(base, name));
    const root = join(base, 'packages/mesh/protocol');
    cpSync(join(WORKTREE, 'packages/mesh/protocol'), root, {
      recursive: true,
      filter: (src) => !src.split('/').includes('node_modules'),
    });
    const take = async (n: number) => {
      const v = await createVitest(
        'test',
        {
          config: join(root, 'vite.config.ts'),
          root,
          watch: false,
          reporters: [],
          fsModuleCache: false,
        },
        { cacheDir: join(base, `cache-${n}`), logLevel: 'silent' },
      );
      try {
        const p = v.projects[0]!;
        const config = p.serializedConfig as unknown as Record<string, unknown>;
        const input: EnvInput = {
          alibi: '0.0.0',
          format: 2,
          vitest: vitestVersion,
          vite: viteVersion,
          node: process.versions.node,
          pipeline: 'vitest',
          config,
          defines: String(config['serializedDefines'] ?? ''),
          pool: p.config.pool,
          isolate: p.config.isolate,
          configFile: p.vite.config.configFile,
          configImports: p.vite.config.configFileDependencies,
          globalSetup: [...(p.config.globalSetup ?? [])],
          extra: [],
        };
        return { input, triggers: [...v.config.forceRerunTriggers] };
      } finally {
        await v.close();
      }
    };
    const one = await take(1);
    const two = await take(2);
    const differ = (a: unknown, b: unknown, at: string, out: string[]) => {
      if (JSON.stringify(plain(a)) === JSON.stringify(plain(b))) return;
      if (a && b && typeof a === 'object' && typeof b === 'object')
        for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
          differ((a as never)[k], (b as never)[k], `${at}.${k}`, out);
      else out.push(at);
    };
    const raw: string[] = [];
    differ(one.input, two.input, 'input', raw);
    const w = walk(base, keyGlobs(one.triggers));
    const k1 = envKey(one.input, w, hasher());
    const k2 = envKey(two.input, walk(base, keyGlobs(two.triggers)), hasher());
    console.log(
      JSON.stringify({
        rawDifferences: raw,
        walked: w.files,
        configFile: one.input.configFile,
        configImports: one.input.configImports,
        parts: k1.parts.length,
        key: k1.key,
      }),
    );
    expect(raw).toEqual(['input.config.sequence.seed']);
    expect(k2.key).toBe(k1.key);
  }, 60_000);

  it('gives a real run with --shard=1/2 the key of the plain run', async () => {
    const root = freshDir('shard');
    const nm = join(root, 'node_modules');
    mkdirSync(nm);
    for (const name of readdirSync(join(WORKTREE, 'node_modules')))
      symlinkSync(join(WORKTREE, 'node_modules', name), join(nm, name));
    put(root, 'package.json', '{"name":"shard","type":"module"}');
    for (const n of ['a', 'b'])
      put(
        root,
        `${n}.spec.js`,
        "import { test } from 'vitest';\ntest('t', () => {});\n",
      );
    const take = async (n: number, shard?: string) => {
      const v = await createVitest(
        'test',
        {
          config: false,
          root,
          watch: false,
          reporters: [],
          include: ['*.spec.js'],
          ...(shard === undefined ? {} : { shard }),
        },
        { cacheDir: join(root, `cache-${n}`), logLevel: 'silent' },
      );
      try {
        const p = v.projects[0]!;
        const config = p.serializedConfig as unknown as Record<string, unknown>;
        return envKey(
          {
            alibi: '0.0.0',
            format: 2,
            vitest: vitestVersion,
            vite: viteVersion,
            node: process.versions.node,
            pipeline: 'vitest',
            config,
            defines: String(config['serializedDefines'] ?? ''),
            pool: p.config.pool,
            isolate: p.config.isolate,
            configFile: undefined,
            configImports: [],
            globalSetup: [],
            extra: [],
          },
          walk(root, keyGlobs([...v.config.forceRerunTriggers])),
          hasher(),
        );
      } finally {
        await v.close();
      }
    };
    const plainRun = await take(1);
    const sharded = await take(2, '1/2');
    expect(envChanges(plainRun, sharded)).toEqual([]);
    expect(sharded.key).toBe(plainRun.key);
  }, 60_000);
});
