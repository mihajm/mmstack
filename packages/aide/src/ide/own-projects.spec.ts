// Rename and move of a file whose own library is not in the project list: a listed project pulls
// the file in, its own lib and spec projects sit behind a solution-style tsconfig. The users in its
// own spec project are edited too, and a file no loaded project contains is named, not passed over.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { check } from './check.ts';
import type { IdeConfig } from './config.ts';
import { lspPids } from './lsp.ts';
import { moveFile, rename } from './refactor.ts';
import {
  copyFixture,
  fixtureConfig,
  running,
  snapshot,
  strays,
} from './testing.ts';

let work: string;
let config: IdeConfig;
const ws = () => join(work, 'ws');
const f = (rel: string) => join(ws(), rel);
const put = (rel: string, text: string) => {
  mkdirSync(dirname(f(rel)), { recursive: true });
  writeFileSync(f(rel), text);
};

beforeAll(async () => {
  work = copyFixture();
  config = fixtureConfig(work);
  put(
    'three/tsconfig.json',
    JSON.stringify({
      extends: '../tsconfig.base.json',
      files: [],
      include: [],
      references: [
        { path: './tsconfig.lib.json' },
        { path: './tsconfig.spec.json' },
      ],
    }),
  );
  put(
    'three/tsconfig.lib.json',
    JSON.stringify({
      extends: './tsconfig.json',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.spec.ts'],
    }),
  );
  put(
    'three/tsconfig.spec.json',
    JSON.stringify({
      extends: './tsconfig.json',
      include: ['src/**/*.spec.ts'],
    }),
  );
  put('three/src/thing.ts', 'export const makeThing = (): number => 1;\n');
  put(
    'three/src/thing.spec.ts',
    "import { makeThing } from './thing';\n\nexport const made = makeThing();\n",
  );
  put(
    'two/src/pull.ts',
    "import { makeThing } from '../../three/src/thing';\n\nexport const pulled = makeThing();\n",
  );
  put('loose/far.ts', "export const note = 'makeThing lives in three';\n");
  put('loose/near.ts', "export const from = '../three/src/thing';\n");
  execFileSync('git', ['init', '-q'], { cwd: ws() });
  for (const p of config.projects) {
    // one run at a time, by design
    await check(p, { cacheDir: config.cacheDir });
  }
});
afterAll(() => {
  expect(running(lspPids)).toEqual([]);
  expect(strays(work)).toEqual([]);
  rmSync(work, { recursive: true, force: true });
});

describe('a file whose own projects are not listed', () => {
  it('rename reaches the users in its own spec project and names the files it could not see', async () => {
    const got = await rename(config, {
      file: f('three/src/thing.ts'),
      name: 'makeThing',
      newName: 'buildThing',
    });
    expect(got).toEqual({
      ok: true,
      files: [
        { file: 'three/src/thing.spec.ts', edits: 2 },
        { file: 'three/src/thing.ts', edits: 1 },
        { file: 'two/src/pull.ts', edits: 2 },
      ],
      unseen: ['loose/far.ts'],
      note: 'unseen: files that mention makeThing and are in no loaded project; they were not looked at',
    });
    const after = snapshot(ws());
    expect(after.get('three/src/thing.spec.ts')).not.toContain('makeThing');
    expect(after.get('loose/far.ts')).toContain('makeThing');
  });

  it('move fixes the import in its own spec project and names the files it could not see', async () => {
    const got = await moveFile(config, {
      from: f('three/src/thing.ts'),
      to: f('three/src/deep/thing.ts'),
    });
    expect(got).toMatchObject({
      ok: true,
      unseen: ['loose/near.ts'],
    });
    const after = snapshot(ws());
    expect(after.get('three/src/thing.spec.ts')).toContain(
      "from './deep/thing'",
    );
    expect(after.get('two/src/pull.ts')).toContain(
      "from '../../three/src/deep/thing'",
    );
  });
});
