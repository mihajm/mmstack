// Rename and move oracles on a copy of the fixture: same diagnostics before and after, no stale
// name left, files outside the edit untouched, and rename-and-back byte-identical (fast-check).
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { check } from './check.ts';
import type { IdeConfig } from './config.ts';
import { lspPids } from './lsp.ts';
import { applyEdits, findName, moveFile, rename } from './refactor.ts';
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

/** Every project's errors as a set of identities with the workspace path cut off. */
const diagnostics = async (): Promise<readonly string[]> => {
  const keys: string[] = [];
  for (const p of config.projects) {
    // one run at a time, by design
    const got = await check(p, { cacheDir: config.cacheDir });
    if (got.status !== 'done')
      throw new Error(`check ${p.name}: ${got.status}`);
    keys.push(
      ...got.result.diagnostics.map(
        (d) => `${p.name} ${d.key.slice(ws().length)}`,
      ),
    );
  }
  return keys.toSorted();
};

const changedFiles = (
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
) =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((k) => before.get(k) !== after.get(k))
    .toSorted();

const words = (name: string) =>
  [...snapshot(ws())]
    .filter(([, text]) => new RegExp(`\\b${name}\\b`).test(text))
    .map(([k]) => k)
    .toSorted();

beforeAll(async () => {
  work = copyFixture();
  config = fixtureConfig(work);
  await diagnostics();
});
afterAll(() => {
  expect(running(lspPids)).toEqual([]);
  expect(strays(work)).toEqual([]);
  rmSync(work, { recursive: true, force: true });
});

const edit = (l: number, a: number, b: number, t: string) => ({
  range: { start: { line: l, character: a }, end: { line: l, character: b } },
  newText: t,
});

describe('helpers', () => {
  it('applies edits from the end, and finds a whole word', () => {
    expect(
      applyEdits('ab cd\nef', [edit(0, 0, 2, 'X'), edit(1, 0, 2, 'YY')]),
    ).toBe('X cd\nYY');
    expect(findName('const replyTwice = reply;', 'reply')).toEqual({
      line: 0,
      character: 19,
    });
  });
});

describe('rename', () => {
  it('renames a re-exported name through the barrel and its users, leaving the unrelated one', async () => {
    const before = snapshot(ws());
    const errs = await diagnostics();
    const dry = await rename(config, {
      file: f('one/src/answer.ts'),
      name: 'reply',
      newName: 'answer',
      dryRun: true,
    });
    expect(snapshot(ws())).toEqual(before);
    const got = await rename(config, {
      file: f('one/src/answer.ts'),
      name: 'reply',
      newName: 'answer',
    });
    expect(got).toEqual(dry);
    if (!got.ok) return;
    expect(got.files.map((x) => x.file)).toEqual([
      'one/src/answer.ts',
      'one/src/index.ts',
      'one/src/sub/deep.ts',
      'two/src/alias.ts',
      'two/src/use.ts',
    ]);
    const after = snapshot(ws());
    expect(changedFiles(before, after)).toEqual(got.files.map((x) => x.file));
    expect(after.get('one/src/index.ts')).toContain(
      "export { answer } from './answer';",
    );
    expect(after.get('two/src/alias.ts')).toContain(
      'import { answer as respond }',
    );
    expect(words('reply')).toEqual(['two/src/local.ts']);
    expect(await diagnostics()).toEqual(errs);
    await rename(config, {
      file: f('one/src/answer.ts'),
      name: 'answer',
      newName: 'reply',
    });
    expect(snapshot(ws())).toEqual(before);
  });

  it('refuses, changing nothing, where the server cannot rename', async () => {
    const before = snapshot(ws());
    const got = await rename(config, {
      file: f('one/src/bad.ts'),
      line: 1,
      col: 1,
      newName: 'x',
    });
    expect(got.ok).toBe(false);
    expect(snapshot(ws())).toEqual(before);
  });

  it('rename to a fresh name and back leaves every file byte-identical', async () => {
    const targets = [
      { file: 'one/src/answer.ts', name: 'reply' },
      { file: 'two/src/alias.ts', name: 'respond' },
      { file: 'one/src/count.ts', name: 'makeCount' },
    ] as const;
    const before = snapshot(ws());
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...targets),
        fc.stringMatching(/^q[a-z]{3,8}$/),
        async (target, fresh) => {
          const there = await rename(config, {
            file: f(target.file),
            name: target.name,
            newName: fresh,
          });
          expect(there.ok).toBe(true);
          const back = await rename(config, {
            file: f(target.file),
            name: fresh,
            newName: target.name,
          });
          expect(back.ok).toBe(true);
          expect(snapshot(ws())).toEqual(before);
        },
      ),
      { numRuns: 6 },
    );
  }, 60_000);
});

describe('move_file', () => {
  it('moves a file and fixes the imports above and below it', async () => {
    const errs = await diagnostics();
    const got = await moveFile(config, {
      from: f('one/src/answer.ts'),
      to: f('one/src/sub/answer.ts'),
    });
    expect(got.ok).toBe(true);
    const after = snapshot(ws());
    expect(after.has('one/src/answer.ts')).toBe(false);
    expect(after.get('one/src/index.ts')).toContain("from './sub/answer'");
    expect(after.get('one/src/sub/deep.ts')).toContain("from './answer'");
    expect(await diagnostics()).toEqual(errs);
    expect(readFileSync(f('one/src/sub/answer.ts'), 'utf8')).toContain(
      'export const reply',
    );
  });
});
