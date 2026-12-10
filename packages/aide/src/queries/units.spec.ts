// On the gamma fixture: references made outside a named declaration, users of a symbol imported
// from a package, `reach` stopping at injection tokens, and declarations with their own doc comments.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectConfig } from './config.ts';
import { extractProject } from './extract.ts';
import {
  findDeclaration,
  reach,
  references,
  type ProjectFacts,
} from './queries.ts';
import { makeService } from './service.ts';
import { makeStore } from './store.ts';

const ROOT = join(import.meta.dirname, 'fixtures', 'gamma');
const GAMMA: ProjectConfig = {
  name: 'gamma',
  root: ROOT,
  tsconfigs: [join(ROOT, 'tsconfig.json')],
  exclude: ['vendor/**'],
};

let gamma: ProjectFacts[];
let cacheDir: string;

beforeAll(() => {
  gamma = [{ project: 'gamma', facts: extractProject(GAMMA) }];
  cacheDir = mkdtempSync(join(tmpdir(), 'aide-units-'));
});

afterAll(() => {
  if (cacheDir?.startsWith(join(tmpdir(), 'aide-units-')))
    rmSync(cacheDir, { recursive: true, force: true });
});

type Row = {
  name: string;
  file: string;
  via?: string;
  doc?: string;
  use?: string;
};
const rows = (answer: unknown): Row[] => {
  if (Array.isArray(answer)) return answer as Row[];
  return rows((answer as { rows: unknown }).rows);
};
const at = (answer: unknown) => rows(answer).map((r) => `${r.file}::${r.name}`);

describe('references made outside a named declaration', () => {
  it('an export default expression is a unit named default', () => {
    expect(at(references(gamma, { name: 'ROW_SCOPE' }))).toEqual(
      expect.arrayContaining(['src/widget.ts::default']),
    );
    expect(at(references(gamma, { name: 'Widget' }))).toEqual([
      'src/widget.ts::default',
    ]);
    expect(findDeclaration(gamma, { name: 'default' })).toEqual([
      expect.objectContaining({
        file: 'src/widget.ts',
        kind: 'default-export',
        exported: true,
      }),
    ]);
  });

  it('other top-level statements are one unit per file named (top-level)', () => {
    expect(at(references(gamma, { name: 'ROW_SCOPE' }))).toContain(
      'src/side.ts::(top-level)',
    );
    expect(at(references(gamma, { name: 'seen' }))).toEqual([
      'src/side.ts::(top-level)',
    ]);
  });

  it('a whole dynamic import lands on the default export; a stepped one on what it steps into', () => {
    expect(
      at(references(gamma, { name: 'default', file: 'src/widget.ts' })),
    ).toEqual(['src/loaders.ts::LOADERS']);
    expect(at(references(gamma, { name: 'ROW_SCOPE' }))).toContain(
      'src/loaders.ts::LOADERS',
    );
  });
});

describe('users of a symbol imported from a package', () => {
  it('are found through re-exports and namespace steps when the package is named', () => {
    const r = references(gamma, {
      name: 'sensitiveEqual',
      package: '@acme/kit',
    });
    expect(at(r).toSorted()).toEqual([
      'src/ns.ts::viaNamespace',
      'src/plain.ts::plain',
    ]);
    expect(rows(r)[0]).toMatchObject({ use: 'runtime' });
  });

  it('list the candidate packages when none is named', () => {
    expect(references(gamma, { name: 'sensitiveEqual' })).toMatchObject({
      error: expect.stringMatching(/package/),
      candidates: [{ project: 'gamma', package: '@acme/kit', users: 2 }],
    });
  });

  it('do not include members reached through a type', () => {
    expect(references(gamma, { name: 'shout' })).toMatchObject({
      error: /no top-level/,
    });
  });
});

type Boundary = Record<string, unknown> & {
  providers: unknown[];
  arrivedThrough: unknown[];
};
type Reach = { rows: Row[]; boundaries: Boundary[]; unlisted: number };
const walk = (args: Parameters<typeof reach>[1]) =>
  reach(gamma, args) as unknown as Reach;

/** The three provider entries for REGISTRY: an override, a provider function, the default factory. */
const PROVIDERS = [
  {
    declaration: 'OVERRIDE',
    file: 'src/override.ts',
    kind: 'class',
    multi: false,
  },
  {
    declaration: 'provideEditors',
    file: 'src/provide.ts',
    kind: 'value',
    multi: true,
  },
  {
    declaration: 'REGISTRY',
    file: 'src/registry.ts',
    kind: 'default-factory',
    multi: false,
  },
];

describe('reach and injection tokens', () => {
  it('stops at a token, lists it with both sides, and counts what lies beyond', () => {
    const r = walk({ name: 'Column', mode: 'any' });
    expect(at(r)).toContain('src/registry.ts::REGISTRY');
    expect(at(r)).not.toContain('src/registry.ts::Field');
    expect(r.boundaries).toEqual([
      {
        name: 'REGISTRY',
        file: 'src/registry.ts',
        depth: 3,
        reason: 'token',
        fan: 3,
        beyond: 5,
        arrivedThrough: [
          { through: 'declaration', from: 'src/registry.ts::BUILT_IN' },
        ],
        providerCount: 3,
        providers: PROVIDERS,
        injectorCount: 1,
        injectors: [{ declaration: 'Field', file: 'src/registry.ts' }],
      },
    ]);
    expect(r.unlisted).toBe(5);
    expect(rows(r).find((x) => x.name === 'ColumnsEditor')?.via).toBe(
      'src/columns.ts::Column',
    );
  });

  it('reaches the token from each provided member, through the entry that provides it', () => {
    const extra = walk({ name: 'EXTRA_EDITORS', mode: 'any' });
    expect(at(extra).toSorted()).toEqual([
      'src/provide.ts::provideEditors',
      'src/registry.ts::REGISTRY',
    ]);
    expect(rows(extra).find((x) => x.name === 'REGISTRY')?.via).toBe(
      'src/provide.ts::provideEditors',
    );
    expect(extra.boundaries[0]).toMatchObject({
      name: 'REGISTRY',
      providers: PROVIDERS,
      arrivedThrough: [
        {
          through: 'provider',
          provides: 'src/provide.ts::EXTRA_EDITORS',
          entry: PROVIDERS[1],
        },
      ],
    });
    const custom = walk({ name: 'CustomEditors', mode: 'any' });
    expect(custom.boundaries[0]).toMatchObject({
      name: 'REGISTRY',
      providers: PROVIDERS,
      arrivedThrough: [
        {
          through: 'provider',
          provides: 'src/override.ts::CustomEditors',
          entry: PROVIDERS[0],
        },
      ],
    });
    const builtIn = walk({ name: 'BUILT_IN', mode: 'any' });
    expect(builtIn.boundaries[0]).toMatchObject({
      name: 'REGISTRY',
      providers: PROVIDERS,
      arrivedThrough: [
        { through: 'declaration', from: 'src/registry.ts::BUILT_IN' },
      ],
    });
  });

  it('walking uses from an injector stops at the token and lists its providers', () => {
    const r = walk({ name: 'Field', direction: 'uses', mode: 'any' });
    expect(r.boundaries).toEqual([
      expect.objectContaining({
        name: 'REGISTRY',
        reason: 'token',
        providers: PROVIDERS,
        arrivedThrough: [
          { through: 'reference', from: 'src/registry.ts::Field' },
        ],
      }),
    ]);
    expect(at(r)).not.toContain('src/registry.ts::BUILT_IN');
  });

  it('walks through tokens on request, and stops at wide declarations when maxFan is given', () => {
    const through = walk({ name: 'Column', mode: 'any', throughTokens: true });
    expect(at(through)).toEqual(
      expect.arrayContaining(['src/editors.ts::textEditor']),
    );
    expect(through.boundaries).toEqual([]);
    expect(
      at(walk({ name: 'EXTRA_EDITORS', mode: 'any', throughTokens: true })),
    ).toEqual(['src/provide.ts::provideEditors']);
    const wide = walk({
      name: 'Column',
      mode: 'any',
      throughTokens: true,
      maxFan: 2,
    });
    expect(wide.boundaries).toEqual([
      expect.objectContaining({
        name: 'REGISTRY',
        reason: 'fan',
        fan: 3,
        beyond: 5,
      }),
    ]);
    expect(wide.boundaries[0]).not.toHaveProperty('providers');
  });
});

describe('a declaration with its own words', () => {
  it('find_declaration returns the first paragraph of the leading doc comment, as written', () => {
    expect(findDeclaration(gamma, { name: 'REGISTRY' })).toEqual([
      expect.objectContaining({ doc: 'The table of editors, by kind.' }),
    ]);
    expect(findDeclaration(gamma, { name: 'BUILT_IN' })[0]).not.toHaveProperty(
      'doc',
    );
  });

  it('references and reach leave it out unless asked', () => {
    expect(
      rows(references(gamma, { name: 'Column', mode: 'any' }))[0],
    ).not.toHaveProperty('doc');
    const asked = references(gamma, {
      name: 'BUILT_IN',
      mode: 'any',
      doc: true,
    });
    expect(rows(asked).find((x) => x.name === 'REGISTRY')?.doc).toBe(
      'The table of editors, by kind.',
    );
  });

  it('the server points at the packages when nothing own is declared', () => {
    const service = makeService(() => [GAMMA], makeStore({ cacheDir }));
    const answer = JSON.parse(
      service.call('find_declaration', { name: 'sensitiveEqual' }).text,
    );
    expect(answer.result).toEqual({
      declarations: [],
      packages: [{ project: 'gamma', package: '@acme/kit', users: 2 }],
    });
  });
});
