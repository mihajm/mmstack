// Incremental refresh: the cases that must take the full path, the freshness blind spots that must
// be seen, and tool caches in the project root that must not trigger a refresh.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProjectConfig } from './config.ts';
import { extractProject } from './extract.ts';
import { cacheFile, makeStore, type Fresh } from './store.ts';

const PREFIX = join(tmpdir(), 'aide-fallback-');
let root: string;
let config: ProjectConfig;
let store: ReturnType<typeof makeStore>;

const settle = () => {
  const until = Date.now() + 5;
  while (Date.now() < until) {
    // busy wait: tests are synchronous
  }
};

const write = (rel: string, text: string) => {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), text);
};

const tsconfig = (include: readonly string[]) =>
  write(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        lib: ['ES2024'],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        noEmit: true,
        strict: true,
        types: [],
      },
      include,
    }),
  );

const git = (commit: string) => {
  mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
  write('.git/HEAD', 'ref: refs/heads/main\n');
  write('.git/refs/heads/main', `${commit.repeat(40)}\n`);
};

const get = (): Fresh => {
  settle();
  return store.get(config);
};

const names = (fresh: Fresh) => fresh.facts.decls.map((d) => d.name).toSorted();

/** A lazy load of m1.ts in x.ts, read by y.ts; then a body edit in m1.ts. */
const setup = (load: string) => {
  write('src/m1.ts', 'export const C = 1;\n');
  write('src/x.ts', `export const L = () => ${load};\n`);
  write('src/y.ts', "import { L } from './x.ts';\nexport const Y = L;\n");
  get();
  write('src/m1.ts', 'export const C = 2;\n');
  return get();
};

/** The refreshed declarations and uses equal a fresh full extraction. */
const same = (fresh: Fresh) => {
  const full = extractProject(config);
  expect({ decls: fresh.facts.decls, uses: fresh.facts.uses }).toEqual({
    decls: full.decls,
    uses: full.uses,
  });
  return fresh;
};

beforeEach(() => {
  root = mkdtempSync(PREFIX);
  config = {
    name: 'f',
    root,
    tsconfigs: [join(root, 'tsconfig.json')],
    exclude: [],
  };
  store = makeStore({ cacheDir: join(root, '.cache', 'queries') });
  tsconfig(['**/*.ts']);
  git('a');
  write('src/a.ts', "import { b } from './b.ts';\nexport const a = b;\n");
  write('src/b.ts', 'export const b = 1;\n');
  expect(get()).toMatchObject({ refreshed: true, mode: 'full' });
});

afterEach(() => {
  if (root.startsWith(PREFIX)) rmSync(root, { recursive: true, force: true });
});

describe('the full path', () => {
  it('is taken after a tsconfig change', () => {
    tsconfig(['src/**/*.ts']);
    expect(get()).toMatchObject({
      refreshed: true,
      mode: 'full',
      reason: expect.stringMatching(/tsconfig\.json changed/),
    });
  });

  it('is taken after a branch switch that changes many files', () => {
    for (let i = 0; i < 60; i++)
      write(`src/many/m${i}.ts`, `export const m${i} = ${i};\n`);
    expect(get()).toMatchObject({ refreshed: true, mode: 'full' });
    git('b');
    for (let i = 0; i < 60; i++)
      write(`src/many/m${i}.ts`, `export const m${i} = ${i + 1};\n`);
    expect(get()).toMatchObject({
      refreshed: true,
      mode: 'full',
      reason: expect.stringMatching(/full extraction: 60 files changed/),
    });
  });

  it('is not taken by a commit that changed no source', () => {
    git('c');
    expect(get()).toMatchObject({
      refreshed: true,
      mode: 'incremental',
      files: 0,
      reason: expect.stringMatching(/HEAD moved/),
    });
    expect(get().refreshed).toBe(false);
  });

  it('is taken when the stored facts are in an older format', () => {
    const file = cacheFile(join(root, '.cache', 'queries'), config);
    const entry = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(
      file,
      JSON.stringify({
        ...entry,
        facts: { ...entry.facts, meta: { ...entry.facts.meta, version: 1 } },
      }),
    );
    const fresh = makeStore({ cacheDir: join(root, '.cache', 'queries') });
    expect(fresh.get(config)).toMatchObject({
      refreshed: true,
      mode: 'full',
      reason: 'facts stored in an older format',
    });
  });

  it('is taken when a changed file declares into the global scope', () => {
    write('src/globals.d.ts', 'declare const G: number;\n');
    expect(get()).toMatchObject({
      refreshed: true,
      mode: 'full',
      reason: expect.stringMatching(
        /globals\.d\.ts declares into the global scope/,
      ),
    });
    write('src/globals.d.ts', 'declare const H: number;\n');
    expect(get()).toMatchObject({ mode: 'full' });
  });

  it('is available on request', () => {
    expect(store.get(config, { full: true })).toMatchObject({
      refreshed: true,
      mode: 'full',
      files: 2,
    });
  });
});

describe('an ordinary edit', () => {
  it('re-reads the file and what it reaches, and equals a full extraction', () => {
    write('src/c.ts', 'export const c = 2;\n');
    expect(get()).toMatchObject({ mode: 'incremental', files: 1 });
    write('src/b.ts', 'export const b = 2;\n');
    expect(get()).toMatchObject({ mode: 'incremental', files: 1 });
    write('src/b.ts', 'export const b2 = 2;\n');
    const renamed = get();
    expect(renamed).toMatchObject({ mode: 'incremental', files: 2 });
    expect(renamed.facts.decls).toEqual(extractProject(config).decls);
  });
});

describe('freshness', () => {
  it('sees a new top-level source folder', () => {
    write('lib2/z.ts', 'export const z = 1;\n');
    const fresh = get();
    expect(fresh).toMatchObject({ refreshed: true, mode: 'incremental' });
    expect(names(fresh)).toContain('z');
  });

  it('sees a new file in a folder that held no source', () => {
    write('src/assets/logo.json', '{}');
    expect(get().refreshed).toBe(false);
    // Fingerprint again with the folder in it: it now exists and holds no source.
    expect(store.get(config, { full: true }).refreshed).toBe(true);
    write('src/assets/icons.ts', 'export const icons = 1;\n');
    const fresh = get();
    expect(fresh).toMatchObject({
      refreshed: true,
      mode: 'incremental',
      files: 1,
    });
    expect(names(fresh)).toContain('icons');
  });

  it('sees a source put into a folder created empty earlier', () => {
    mkdirSync(join(root, 'pkg', 'src'), { recursive: true });
    expect(get().refreshed).toBe(false);
    write('pkg/src/p.ts', 'export const p = 1;\n');
    expect(names(get())).toContain('p');
  });

  it('does not refresh for tool caches written into the project root', () => {
    write('.cache/other-tool/state.json', '{}');
    write('tool.log', 'x');
    write('.tmp/run/out.txt', 'x');
    write('tsconfig.tsbuildinfo', '{}');
    expect(get().refreshed).toBe(false);
    expect(get().refreshed).toBe(false);
  });
});

describe('a module namespace let out into a value', () => {
  it('re-reads the files downstream when only a body changed', () => {
    write('src/m1.ts', 'export const C = 1;\n');
    write('src/m2.ts', 'export const C = 2;\n');
    write(
      'src/x.ts',
      "import * as n1 from './m1.ts';\nimport * as n2 from './m2.ts';\nexport const A = n1;\nexport const keep = n2;\n",
    );
    write('src/y.ts', "import { A } from './x.ts';\nexport const B = A.C;\n");
    const before = get();
    expect(before.facts.uses).toContainEqual([
      'src/y.ts::B',
      'src/m1.ts::C',
      'value',
    ]);
    // A body edit in x.ts: the same names and imports, so its shape is unchanged.
    write(
      'src/x.ts',
      "import * as n1 from './m1.ts';\nimport * as n2 from './m2.ts';\nexport const A = n2;\nexport const keep = n1;\n",
    );
    const after = get();
    expect(after).toMatchObject({ mode: 'incremental' });
    expect(after.facts.uses).toContainEqual([
      'src/y.ts::B',
      'src/m2.ts::C',
      'value',
    ]);
    expect(after.facts.uses).toEqual(extractProject(config).uses);
  });
});

describe('lazy loads', () => {
  it('stepped into in place let nothing out: a body edit upstream re-reads one file', () => {
    expect(setup("import('./m1.ts').then((m) => m.C)")).toMatchObject({
      mode: 'incremental',
      files: 1,
    });
  });

  it('a name re-pointed to another declaration of the same file reaches readers two files on', () => {
    write('src/m1.ts', 'export const C = 1;\n');
    write('src/m2.ts', 'export const C = 2;\n');
    write(
      'src/f.ts',
      "import * as n1 from './m1.ts';\nimport * as n2 from './m2.ts';\nexport const P = n1;\nexport const Q = n2;\n",
    );
    write('src/r.ts', "export { P as V } from './f.ts';\n");
    write('src/t.ts', "import { V } from './r.ts';\nexport const W = V;\n");
    write('src/u.ts', "import { W } from './t.ts';\nexport const Z = W.C;\n");
    expect(get().facts.uses).toContainEqual([
      'src/u.ts::Z',
      'src/m1.ts::C',
      'value',
    ]);
    write('src/r.ts', "export { Q as V } from './f.ts';\n");
    expect(same(get()).facts.uses).toContainEqual([
      'src/u.ts::Z',
      'src/m2.ts::C',
      'value',
    ]);
  });

  it('handed on whole: a rename in the loaded module reaches a reader of the namespace', () => {
    write('src/m1.ts', 'export const C = 1;\n');
    write('src/x.ts', "export const L = () => import('./m1.ts');\n");
    write(
      'src/y.ts',
      "import { L } from './x.ts';\nexport const Y = async () => (await L()).D;\n",
    );
    get();
    write('src/m1.ts', 'export const D = 1;\n');
    expect(same(get()).facts.uses).toContainEqual([
      'src/y.ts::Y',
      'src/m1.ts::D',
      'value',
    ]);
  });

  it('handed on whole re-read the files downstream', () => {
    const fresh = setup("import('./m1.ts').then((m) => m)");
    expect(fresh).toMatchObject({ mode: 'incremental', files: 3 });
    expect(fresh.facts.uses).toEqual(extractProject(config).uses);
  });
});

describe('the planner rules, one case each', () => {
  it('a rename carried through a chain of barrels reaches the importer at the end', () => {
    write('src/c.ts', 'export const X = 1;\n');
    write('src/inner.ts', "export * from './c.ts';\n");
    write('src/outer.ts', "export * from './inner.ts';\n");
    write(
      'src/user.ts',
      "import { X } from './outer.ts';\nexport const U = X;\n",
    );
    expect(get().facts.uses).toContainEqual([
      'src/user.ts::U',
      'src/c.ts::X',
      'value',
    ]);
    write('src/c.ts', 'export const Y = 1;\n');
    expect(same(get()).facts.uses).not.toContainEqual([
      'src/user.ts::U',
      'src/c.ts::X',
      'value',
    ]);
  });

  it('a rename that unblocks a conflicting re-export reaches the importer two barrels away', () => {
    // outer re-exports X from both sides: a conflict, so X resolves to nothing until c.ts drops it.
    write('src/c.ts', 'export const X = 1;\n');
    write('src/c2.ts', 'export const X = 2;\n');
    write('src/inner.ts', "export * from './c.ts';\n");
    write(
      'src/outer.ts',
      "export * from './inner.ts';\nexport * from './c2.ts';\n",
    );
    write(
      'src/user.ts',
      "import { X } from './outer.ts';\nexport const U = X;\n",
    );
    get();
    write('src/c.ts', 'export const Y = 1;\n');
    expect(same(get()).facts.uses).toContainEqual([
      'src/user.ts::U',
      'src/c2.ts::X',
      'value',
    ]);
  });

  it('a deleted file that a specifier resolved to hands it to the next candidate', () => {
    write('src/d/index.ts', 'export const N = 1;\n');
    write('src/d.ts', 'export const N = 2;\n');
    write('src/user.ts', "import { N } from './d';\nexport const U = N;\n");
    get();
    rmSync(join(root, 'src/d.ts'), { recursive: true, force: true });
    expect(same(get()).facts.uses).toContainEqual([
      'src/user.ts::U',
      'src/d/index.ts::N',
      'value',
    ]);
  });

  it('a re-export that names another declaration of the same file reaches its importers', () => {
    write('src/c.ts', 'export const X = 1;\nexport const Y = 2;\n');
    write('src/r.ts', "export { X as Z } from './c.ts';\n");
    write('src/user.ts', "import { Z } from './r.ts';\nexport const U = Z;\n");
    get();
    write('src/r.ts', "export { Y as Z } from './c.ts';\n");
    expect(same(get()).facts.uses).toContainEqual([
      'src/user.ts::U',
      'src/c.ts::Y',
      'value',
    ]);
  });

  it('a file added where a specifier resolved to nothing is picked up by its importer', () => {
    write('src/user.ts', "import { N } from './later';\nexport const U = N;\n");
    get();
    write('src/later.ts', 'export const N = 1;\n');
    expect(same(get()).facts.uses).toContainEqual([
      'src/user.ts::U',
      'src/later.ts::N',
      'value',
    ]);
  });

  it('a file added at a path alias target of another name is picked up by its importer', () => {
    write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          noEmit: true,
          types: [],
          paths: { '@lib': ['./lib/main.ts'] },
        },
        include: ['src/**/*.ts', 'lib/**/*.ts'],
      }),
    );
    write('src/user.ts', "import { N } from '@lib';\nexport const U = N;\n");
    expect(get()).toMatchObject({ mode: 'full' });
    write('lib/main.ts', 'export const N = 1;\n');
    expect(same(get())).toMatchObject({ mode: 'incremental' });
    expect(get().facts.uses).toContainEqual([
      'src/user.ts::U',
      'lib/main.ts::N',
      'value',
    ]);
  });

  it('a file added that shadows the one a specifier resolved to is picked up', () => {
    write('src/d/index.ts', 'export const N = 1;\n');
    write('src/user.ts', "import { N } from './d';\nexport const U = N;\n");
    get();
    write('src/d.ts', 'export const N = 2;\n');
    expect(same(get()).facts.uses).toContainEqual([
      'src/user.ts::U',
      'src/d.ts::N',
      'value',
    ]);
  });

  it('a deleted file drops the edges into it', () => {
    write('src/user.ts', "import { b } from './b.ts';\nexport const U = b;\n");
    get();
    rmSync(join(root, 'src/b.ts'), { recursive: true, force: true });
    expect(same(get()).facts.uses).not.toContainEqual([
      'src/user.ts::U',
      'src/b.ts::b',
      'value',
    ]);
  });
});
