// On the delta fixture: `reach` stops at a dynamic import() (a lazy loader) the way it stops at
// an injection token, and lists the loader with both halves: what it loads and who uses it.
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ProjectConfig } from './config.ts';
import { extractProject } from './extract.ts';
import { reach, type ProjectFacts } from './queries.ts';

const ROOT = join(import.meta.dirname, 'fixtures', 'delta');
const DELTA: ProjectConfig = {
  name: 'delta',
  root: ROOT,
  tsconfigs: [join(ROOT, 'tsconfig.json')],
  exclude: [],
};

let delta: ProjectFacts[];
beforeAll(() => {
  delta = [{ project: 'delta', facts: extractProject(DELTA) }];
});

type Row = { name: string; file: string; via: string; stop?: string };
type Boundary = Record<string, unknown> & { name: string; reason: string };
type Reach = { rows: Row[]; boundaries: Boundary[]; unlisted: number };
const walk = (args: Parameters<typeof reach>[1]) =>
  reach(delta, args) as unknown as Reach;
/** The boundary kinds LAZY_PAGE is listed under. */
const kinds = (r: Reach) =>
  r.boundaries.filter((b) => b.name === 'LAZY_PAGE').map((b) => b.reason);
const at = (r: Reach) => r.rows.map((x) => `${x.file}::${x.name}`);

const LOADS = [
  { file: 'src/card.ts', lands: 'Card', whole: true },
  { file: 'src/list.ts', lands: 'List', whole: true },
  { file: 'src/page.ts', lands: 'default', whole: true },
];
const USERS = [
  { declaration: 'openCard', file: 'src/users.ts' },
  { declaration: 'openPage', file: 'src/users.ts' },
];

describe('the facts record dynamic imports', () => {
  it('one load per landing unit, marked when beside a static reference and when whole', () => {
    expect(delta[0]?.facts.loads).toEqual([
      [
        'src/loaders.ts::LOADERS',
        'src/card.ts',
        'src/card.ts::Card',
        false,
        true,
      ],
      [
        'src/loaders.ts::LOADERS',
        'src/list.ts',
        'src/list.ts::List',
        false,
        true,
      ],
      [
        'src/loaders.ts::LOADERS',
        'src/page.ts',
        'src/page.ts::default',
        false,
        true,
      ],
      [
        'src/mixed.ts::MIXED',
        'src/inner.ts',
        'src/inner.ts::Inner',
        true,
        false,
      ],
      [
        'src/stepped.ts::STEPPED',
        'src/inner.ts',
        'src/inner.ts::Inner',
        false,
        false,
      ],
      [
        'src/stepped.ts::STEPPED',
        'src/list.ts',
        'src/list.ts::List',
        false,
        false,
      ],
      [
        'src/token.ts::LAZY_PAGE',
        'src/card.ts',
        'src/card.ts::Card',
        false,
        true,
      ],
    ]);
  });
});

describe('reach and lazy loaders', () => {
  it('walking users stops at the loader map and lists both halves', () => {
    const r = walk({ name: 'Inner', mode: 'any' });
    expect(at(r)).toEqual([
      'src/page.ts::default',
      'src/mixed.ts::MIXED',
      'src/stepped.ts::STEPPED',
      'src/loaders.ts::LOADERS',
    ]);
    expect(r.rows.find((x) => x.name === 'LOADERS')).toMatchObject({
      stop: 'lazy',
      via: 'src/page.ts::default',
    });
    // A static reference beside a stepped import of the same export is walked as before.
    expect(r.rows.find((x) => x.name === 'MIXED')).not.toHaveProperty('stop');
    expect(r.boundaries.map((b) => b.name)).toEqual(['LOADERS', 'STEPPED']);
    expect(r.boundaries.slice(0, 1)).toEqual([
      {
        name: 'LOADERS',
        file: 'src/loaders.ts',
        depth: 2,
        reason: 'lazy',
        fan: 2,
        beyond: 2,
        arrivedThrough: [
          {
            through: 'import',
            from: 'src/page.ts::default',
            file: 'src/page.ts',
          },
        ],
        loadCount: 3,
        loads: LOADS,
        userCount: 2,
        users: USERS,
      },
    ]);
    expect(r.unlisted).toBe(3);
  });

  it('a table of imports stepped into in place is a lazy boundary landing on the named exports', () => {
    const r = walk({ name: 'List', mode: 'any' });
    expect(at(r)).toEqual([
      'src/loaders.ts::LOADERS',
      'src/stepped.ts::STEPPED',
    ]);
    expect(r.boundaries.find((b) => b.name === 'STEPPED')).toEqual({
      name: 'STEPPED',
      file: 'src/stepped.ts',
      depth: 1,
      reason: 'lazy',
      fan: 1,
      beyond: 1,
      arrivedThrough: [
        { through: 'import', from: 'src/list.ts::List', file: 'src/list.ts' },
      ],
      loadCount: 2,
      loads: [
        { file: 'src/inner.ts', lands: 'Inner', whole: false },
        { file: 'src/list.ts', lands: 'List', whole: false },
      ],
      userCount: 1,
      users: [{ declaration: 'useStepped', file: 'src/stepped.ts' }],
    });
    const on = walk({ name: 'List', mode: 'any', throughLazy: true });
    expect(on.rows.find((x) => x.name === 'useStepped')?.via).toBe(
      'src/stepped.ts::STEPPED',
    );
    expect(on.boundaries).toEqual([]);
  });

  it('throughLazy walks on to the users of the map', () => {
    const r = walk({ name: 'Inner', mode: 'any', throughLazy: true });
    expect(at(r)).toContain('src/users.ts::openPage');
    expect(at(r)).toContain('src/users.ts::openCard');
    expect(r.boundaries).toEqual([]);
    expect(r.unlisted).toBe(0);
  });

  it('walking uses from a user of the map stops at the map', () => {
    const r = walk({ name: 'openPage', direction: 'uses', mode: 'any' });
    expect(at(r)).toEqual(['src/loaders.ts::LOADERS']);
    expect(r.boundaries).toEqual([
      expect.objectContaining({
        name: 'LOADERS',
        reason: 'lazy',
        beyond: 4,
        arrivedThrough: [
          { through: 'reference', from: 'src/users.ts::openPage' },
        ],
        loads: LOADS,
        users: USERS,
      }),
    ]);
    expect(
      walk({ name: 'openPage', direction: 'uses', throughLazy: true }).rows,
    ).toHaveLength(5);
  });

  it('a token that holds a dynamic import is both a token and a lazy boundary', () => {
    const users = walk({ name: 'Card', mode: 'any' });
    expect(users.rows.find((x) => x.name === 'LAZY_PAGE')?.stop).toBe('token');
    expect(kinds(users).toSorted()).toEqual(['lazy', 'token']);
    const uses = walk({ name: 'readPage', direction: 'uses', mode: 'any' });
    expect(kinds(uses).toSorted()).toEqual(['lazy', 'token']);
    expect(
      kinds(walk({ name: 'readPage', direction: 'uses', throughLazy: true })),
    ).toEqual(['token']);
  });

  it('is independent of throughTokens', () => {
    const r = walk({ name: 'Card', mode: 'any', throughTokens: true });
    expect(r.boundaries.map((b) => `${b.name}:${b.reason}`)).toEqual([
      'LOADERS:lazy',
      'LAZY_PAGE:lazy',
    ]);
  });
});
