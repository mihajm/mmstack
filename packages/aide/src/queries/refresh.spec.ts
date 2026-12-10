// Each kind of change must re-extract on the next call; an untouched project must not.
// Works on a copy of the alpha fixture in a temporary folder, with a stand-in .git folder.
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseConfig, type ProjectConfig } from './config.ts';
import { openSession } from './extract.ts';
import type { Facts } from './facts.ts';
import { gitHead } from './fingerprint.ts';
import { findDeclaration } from './queries.ts';
import { makeStore, type Fresh } from './store.ts';

const PREFIX = join(tmpdir(), 'aide-refresh-');
let work: string;
let config: ProjectConfig;
let extractions = 0;
let store: ReturnType<typeof makeStore>;

/** Lets the clock move past the last write, so a file is not mistaken for one written mid-extraction. */
const settle = () => {
  const until = Date.now() + 15;
  while (Date.now() < until) {
    // busy wait: tests are synchronous
  }
};

const write = (rel: string, text: string) => {
  writeFileSync(join(work, rel), text);
  settle();
};

const get = (): Fresh => store.get(config);
const has = (facts: Facts, name: string) =>
  findDeclaration([{ project: 'alpha', facts }], { name }).length > 0;

beforeAll(() => {
  work = mkdtempSync(PREFIX);
  cpSync(join(import.meta.dirname, 'fixtures', 'alpha'), work, {
    recursive: true,
  });
  mkdirSync(join(work, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(work, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(
    join(work, '.git', 'refs', 'heads', 'main'),
    `${'a'.repeat(40)}\n`,
  );
  writeFileSync(
    join(work, '.git', 'refs', 'heads', 'other'),
    `${'b'.repeat(40)}\n`,
  );
  // The relative root: the config says ".", and the working folder is the copy.
  [config] = parseConfig(
    JSON.stringify({
      projects: [
        {
          name: 'alpha',
          root: '.',
          tsconfig: 'tsconfig.json',
          exclude: ['vendor/**'],
        },
      ],
    }),
    work,
  ) as [ProjectConfig];
  store = makeStore({
    cacheDir: join(work, '.cache'),
    open: (c) => {
      extractions++;
      return openSession(c);
    },
  });
  settle();
});

afterAll(() => {
  if (work?.startsWith(PREFIX)) rmSync(work, { recursive: true, force: true });
});

describe('refresh', () => {
  it('resolves the relative root against the working folder', () => {
    expect(config.root).toBe(work);
    expect(config.tsconfigs).toEqual([join(work, 'tsconfig.json')]);
  });

  it('extracts on the first call and not again while nothing changes', () => {
    expect(get()).toMatchObject({ refreshed: true, reason: 'no facts yet' });
    expect(get().reason).toBeUndefined();
    expect(get().refreshed).toBe(false);
    expect(extractions).toBe(1);
  });

  it('reads the facts back from the cache folder in a new server', () => {
    const second = makeStore({
      cacheDir: join(work, '.cache'),
      open: () => {
        throw new Error('must not extract');
      },
    });
    expect(second.get(config).refreshed).toBe(false);
  });

  it('re-extracts after an edited file', () => {
    write(
      'src/shapes/circle.ts',
      'export const PI = 3;\nexport function edited(): number {\n  return PI;\n}\n',
    );
    const fresh = get();
    expect(fresh).toMatchObject({
      refreshed: true,
      reason: expect.stringMatching(/circle\.ts changed/),
    });
    expect(has(fresh.facts, 'edited')).toBe(true);
    expect(get().refreshed).toBe(false);
  });

  it('re-extracts after a new file', () => {
    write('src/shapes/triangle.ts', 'export const sides = 3;\n');
    const fresh = get();
    expect(fresh).toMatchObject({
      refreshed: true,
      reason: expect.stringMatching(/added to or removed/),
    });
    expect(has(fresh.facts, 'sides')).toBe(true);
    expect(get().refreshed).toBe(false);
  });

  it('re-extracts after a new file in a new folder', () => {
    mkdirSync(join(work, 'src', 'extra'), { recursive: true });
    write('src/extra/more.ts', 'export const more = 1;\n');
    const fresh = get();
    expect(fresh.refreshed).toBe(true);
    expect(has(fresh.facts, 'more')).toBe(true);
  });

  it('re-extracts after a deleted file', () => {
    unlinkSync(join(work, 'src/shapes/triangle.ts'));
    settle();
    const fresh = get();
    expect(fresh.refreshed).toBe(true);
    expect(has(fresh.facts, 'sides')).toBe(false);
    expect(get().refreshed).toBe(false);
  });

  it('re-extracts after a changed tsconfig', () => {
    write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          allowImportingTsExtensions: true,
          lib: ['ES2024'],
          noEmit: true,
          strict: true,
          types: [],
        },
        include: ['src/shapes/**/*.ts'],
      }),
    );
    const fresh = get();
    expect(fresh).toMatchObject({
      refreshed: true,
      reason: expect.stringMatching(/tsconfig\.json changed/),
    });
    expect(has(fresh.facts, 'greet')).toBe(false);
    expect(get().refreshed).toBe(false);
  });

  it('re-extracts after a branch switch', () => {
    expect(gitHead(work)).toBe(`refs/heads/main@${'a'.repeat(40)}`);
    write('.git/HEAD', 'ref: refs/heads/other\n');
    expect(get()).toMatchObject({
      refreshed: true,
      reason: expect.stringMatching(/git HEAD moved/),
    });
    expect(get().refreshed).toBe(false);
  });

  it('re-extracts when the project entry in the config changes', () => {
    const wider = { ...config, exclude: [] };
    expect(store.get(wider)).toMatchObject({
      refreshed: true,
      reason: 'project config changed',
    });
  });
});
