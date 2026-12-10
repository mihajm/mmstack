// Top-level units, dynamic-import landings, package uses and doc comments stay equal to a full
// extraction under incremental refresh. One deterministic case per fact kind; each was seen to fail
// against a deliberately broken copy of the planner.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProjectConfig } from './config.ts';
import { extractProject } from './extract.ts';
import { indexOf } from './facts-index.ts';
import { makeStore, type Fresh } from './store.ts';

const PREFIX = join(tmpdir(), 'aide-units-refresh-');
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

const get = (): Fresh => {
  settle();
  return store.get(config);
};

const pick = (f: Fresh['facts']) => ({
  decls: f.decls,
  uses: f.uses,
  packageUses: f.packageUses,
  loads: f.loads,
  tokens: f.tokens,
});

/** The provider entries of every token, in order. */
const kinds = (fresh: Fresh) =>
  fresh.facts.tokens.flatMap((t) => t.provide.map((s) => s.provider));

/** Whether H's whole import of a.ts is a lazy-only edge. */
const lazy = (fresh: Fresh) =>
  indexOf(fresh.facts).lazyEdges.has('src/h.ts::H|src/a.ts::default');

/** The refreshed facts equal a fresh full extraction, for every kind of fact the queries read. */
const same = (fresh: Fresh) => {
  const full = extractProject(config);
  expect(pick(fresh.facts)).toEqual(pick(full));
  return fresh;
};

beforeEach(() => {
  root = mkdtempSync(PREFIX);
  config = {
    name: 'u',
    root,
    tsconfigs: [join(root, 'tsconfig.json')],
    exclude: [],
  };
  store = makeStore({ cacheDir: join(root, '.cache', 'queries') });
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
      include: ['src/**/*.ts'],
    }),
  );
  write(
    'node_modules/@acme/kit/package.json',
    '{ "name": "@acme/kit", "types": "index.d.ts" }',
  );
  write(
    'node_modules/@acme/kit/index.d.ts',
    'export declare const A: 1;\nexport declare const B: 2;\n',
  );
});

afterEach(() => {
  if (root.startsWith(PREFIX)) rmSync(root, { recursive: true, force: true });
});

describe('new facts under incremental refresh', () => {
  it('a default export that becomes a bare name re-points its importer', () => {
    write('src/m.ts', 'export const A = 1;\nexport default [A];\n');
    write('src/user.ts', "import D from './m.ts';\nexport const U = D;\n");
    expect(get().facts.uses).toContainEqual([
      'src/user.ts::U',
      'src/m.ts::default',
      'value',
    ]);
    write('src/m.ts', 'export const A = 1;\nexport default A;\n');
    const fresh = same(get());
    expect(fresh).toMatchObject({ mode: 'incremental' });
    expect(fresh.facts.uses).toContainEqual([
      'src/user.ts::U',
      'src/m.ts::A',
      'value',
    ]);
  });

  it('a whole dynamic import follows the loaded module to its new default', () => {
    write('src/m.ts', 'export default [1];\n');
    write('src/x.ts', "export const L = () => import('./m.ts');\n");
    expect(get().facts.uses).toContainEqual([
      'src/x.ts::L',
      'src/m.ts::default',
      'value',
    ]);
    write('src/m.ts', 'export const A = 1;\nexport default A;\n');
    const fresh = same(get());
    expect(fresh).toMatchObject({ mode: 'incremental' });
    expect(fresh.facts.uses).toContainEqual([
      'src/x.ts::L',
      'src/m.ts::A',
      'value',
    ]);
  });

  it('a package re-export re-pointed in a barrel reaches the importer', () => {
    write('src/barrel.ts', "export { A as X } from '@acme/kit';\n");
    write(
      'src/user.ts',
      "import { X } from './barrel.ts';\nexport const U = X;\n",
    );
    expect(get().facts.packageUses).toEqual([
      ['src/user.ts::U', '@acme/kit', 'A', 'value'],
    ]);
    write('src/barrel.ts', "export { B as X } from '@acme/kit';\n");
    const fresh = same(get());
    expect(fresh).toMatchObject({ mode: 'incremental' });
    expect(fresh.facts.packageUses).toEqual([
      ['src/user.ts::U', '@acme/kit', 'B', 'value'],
    ]);
  });

  it('an edit to a doc comment alone is seen', () => {
    write('src/d.ts', '/** First words. */\nexport const A = 1;\n');
    expect(get().facts.decls).toEqual([
      expect.objectContaining({ name: 'A', doc: 'First words.' }),
    ]);
    write('src/d.ts', '/** Second words. */\nexport const A = 1;\n');
    const fresh = same(get());
    expect(fresh.facts.decls).toEqual([
      expect.objectContaining({ doc: 'Second words.' }),
    ]);
  });

  it('a provider entry that changes kind and value is seen', () => {
    write(
      'src/t.ts',
      "export const T = 'token';\nexport const X = 1;\nexport const Y = 2;\n",
    );
    write(
      'src/p.ts',
      "import { T, X, Y } from './t.ts';\nexport const P = [{ provide: T, useValue: X }, Y];\n",
    );
    expect(kinds(get())).toEqual([
      { kind: 'value', multi: false, provides: ['src/t.ts::X'] },
    ]);
    write(
      'src/p.ts',
      "import { T, X, Y } from './t.ts';\nexport const P = [{ provide: T, useExisting: Y, multi: true }, X];\n",
    );
    const fresh = same(get());
    expect(kinds(fresh)).toEqual([
      { kind: 'existing', multi: true, provides: ['src/t.ts::Y'] },
    ]);
  });

  it('a whole load that gains a static reference to its landing is no longer lazy-only', () => {
    write('src/a.ts', 'export default [1];\n');
    write(
      'src/h.ts',
      "import D from './a.ts';\nexport const H = () => import('./a.ts');\n",
    );
    expect(get().facts.loads).toEqual([
      ['src/h.ts::H', 'src/a.ts', 'src/a.ts::default', false, true],
    ]);
    expect(lazy(get())).toBe(true);
    write(
      'src/h.ts',
      "import D from './a.ts';\nexport const H = () => [D, import('./a.ts')];\n",
    );
    const fresh = same(get());
    expect(fresh).toMatchObject({ mode: 'incremental', files: 1 });
    expect(fresh.facts.loads).toEqual([
      ['src/h.ts::H', 'src/a.ts', 'src/a.ts::default', true, true],
    ]);
    expect(lazy(fresh)).toBe(false);
  });

  it('a stepped load follows a re-export re-pointed in the loaded barrel', () => {
    write('src/a.ts', 'export const A = 1;\nexport const B = 2;\n');
    write('src/barrel.ts', "export { A as X } from './a.ts';\n");
    write(
      'src/h.ts',
      "export const H = async () => (await import('./barrel.ts')).X;\n",
    );
    expect(get().facts.loads).toEqual([
      ['src/h.ts::H', 'src/barrel.ts', 'src/a.ts::A', false, false],
    ]);
    write('src/barrel.ts', "export { B as X } from './a.ts';\n");
    const fresh = same(get());
    expect(fresh).toMatchObject({ mode: 'incremental' });
    expect(fresh.facts.loads).toEqual([
      ['src/h.ts::H', 'src/barrel.ts', 'src/a.ts::B', false, false],
    ]);
  });

  it('a body edit to a top-level statement re-reads one file', () => {
    write('src/a.ts', 'export const A = 1;\nexport const B = 2;\n');
    write(
      'src/side.ts',
      "import { A, B } from './a.ts';\nconst seen: number[] = [];\nseen.push(A);\n",
    );
    expect(get().facts.uses).toContainEqual([
      'src/side.ts::(top-level)',
      'src/a.ts::A',
      'value',
    ]);
    write(
      'src/side.ts',
      "import { A, B } from './a.ts';\nconst seen: number[] = [];\nseen.push(B);\n",
    );
    const fresh = same(get());
    expect(fresh).toMatchObject({ mode: 'incremental', files: 1 });
    expect(fresh.facts.uses).toContainEqual([
      'src/side.ts::(top-level)',
      'src/a.ts::B',
      'value',
    ]);
  });
});
