// Baselines and deltas on a copy of the fixture: callers in the other project, by inference too,
// the pre-existing error kept out of "introduced", new and deleted files, a missing baseline.
import { readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IdeConfig } from './config.ts';
import {
  isEmpty,
  render,
  report,
  resetBaselines,
  takeBaselines,
  type Outcome,
} from './ops.ts';
import { mergeDeltas } from './session.ts';
import { copyFixture, fixtureConfig, strays } from './testing.ts';

let work: string;
let config: IdeConfig;
const f = (rel: string) => join(work, 'ws', rel);
const edit = (rel: string, text: string) => writeFileSync(f(rel), text);

beforeAll(() => {
  work = copyFixture();
  config = fixtureConfig(work);
});
afterAll(() => {
  expect(strays(work)).toEqual([]);
  rmSync(work, { recursive: true, force: true });
});

const introduced = (outcomes: readonly Outcome[]) =>
  mergeDeltas(outcomes.flatMap((o) => (o.kind === 'delta' ? [o.delta] : [])))
    .introduced.map(
      (d) => `${d.file.slice(f('').length + 1)}:${d.line} TS${d.code}`,
    )
    .toSorted();
const fixed = (outcomes: readonly Outcome[]) =>
  mergeDeltas(outcomes.flatMap((o) => (o.kind === 'delta' ? [o.delta] : [])))
    .fixed.map((d) => `${d.file.slice(f('').length + 1)}:TS${d.code}`)
    .toSorted();

const after = (rels: readonly string[], session = 's1') =>
  report(config, session, rels.map(f), { markMissing: true });

describe('baseline and delta', () => {
  it('takes a baseline in every project that may contain the file, before the edit', async () => {
    const got = await takeBaselines(config, 's1', [f('one/src/count.ts')], {});
    expect(got).toEqual({ one: 'taken', two: 'taken' });
    const out = await after(['one/src/count.ts']);
    expect(isEmpty(out)).toBe(true);
    expect(out.map((o) => o.project).toSorted()).toEqual(['one', 'two']);
  });

  it('reports the callers a broken return type breaks in the other project, by inference too', async () => {
    edit(
      'one/src/count.ts',
      'export const makeCount = (n: number): string => `${n}`;\n',
    );
    const out = await after(['one/src/count.ts']);
    expect(introduced(out)).toEqual([
      'two/src/leaf.ts:4 TS2362',
      'two/src/use.ts:3 TS2322',
    ]);
    const text = render(f(''), out);
    expect(text).toContain('two/src/leaf.ts:4:24 TS2362');
    expect(text).not.toContain('bad.ts');
  });

  it('keeps the pre-existing error out of "introduced" after lines are inserted above it', async () => {
    const bad = readFileSync(f('one/src/bad.ts'), 'utf8');
    edit('one/src/bad.ts', `// one\n// two\n// three\n${bad}`);
    const out = await after(['one/src/bad.ts']);
    expect(introduced(out)).toEqual([
      'two/src/leaf.ts:4 TS2362',
      'two/src/use.ts:3 TS2322',
    ]);
    const head = render(f(''), out).split('\n')[0];
    expect(head).toMatch(
      /2 introduced, 0 fixed, 1 unchanged since the session baseline \(.+\); checked with TypeScript \d/,
    );
    expect(render(f(''), out)).not.toContain('unchanged:');
    const listed = render(f(''), out, { unchanged: true });
    expect(listed).toContain(
      'unchanged:\none/src/bad.ts:\n  one/src/bad.ts:5:14 TS2322',
    );
  });

  it('counts an unchanged error once across projects, and different ones each', () => {
    const at = (key: string, line: number) => ({
      key,
      file: f('one/src/bad.ts'),
      line,
      col: 1,
      code: 1,
      message: key,
    });
    const of = (...unchanged: ReturnType<typeof at>[]) => ({
      introduced: [],
      fixed: [],
      unchanged,
    });
    const merged = mergeDeltas([
      of(at('a', 1), at('b', 2)),
      of(at('a', 1), at('c', 3)),
    ]);
    expect(merged.unchanged.map((d) => d.key)).toEqual(['a', 'b', 'c']);
  });

  it('reports the fix as fixed', async () => {
    edit(
      'one/src/count.ts',
      'export const makeCount = (n: number): number => n + 1;\n',
    );
    const out = await after(['one/src/count.ts']);
    expect(isEmpty(out)).toBe(true);
    edit(
      'two/src/use.ts',
      readFileSync(f('two/src/use.ts'), 'utf8').replace('number', 'string'),
    );
    await takeBaselines(config, 's3', [f('two/src/use.ts')], {});
    edit(
      'two/src/use.ts',
      readFileSync(f('two/src/use.ts'), 'utf8').replace('string', 'number'),
    );
    const fixedOut = await report(config, 's3', [f('two/src/use.ts')], {
      markMissing: true,
    });
    expect(fixed(fixedOut)).toEqual(['two/src/use.ts:TS2322']);
    expect(render(f(''), fixedOut)).toContain('fixed:');
  });

  it('reports an error in a new file', async () => {
    await takeBaselines(config, 's1', [f('two/src/fresh.ts')], {});
    edit('two/src/fresh.ts', "export const fresh: number = 'x';\n");
    const out = await after(['two/src/fresh.ts']);
    expect(introduced(out)).toEqual(['two/src/fresh.ts:1 TS2322']);
    unlinkSync(f('two/src/fresh.ts'));
  });

  it('reports what deleting an imported file breaks', async () => {
    const mid = readFileSync(f('two/src/mid.ts'), 'utf8');
    unlinkSync(f('two/src/mid.ts'));
    const out = await after(['two/src/mid.ts']);
    expect(introduced(out)).toEqual(['two/src/leaf.ts:1 TS2307']);
    edit('two/src/mid.ts', mid);
    expect(isEmpty(await after(['two/src/mid.ts']))).toBe(true);
  });

  it('without a baseline before the edit, says missing and never folds the break into one', async () => {
    edit(
      'one/src/count.ts',
      'export const makeCount = (n: number): string => `${n}`;\n',
    );
    const out = await after(['one/src/count.ts'], 's2');
    expect(out.map((o) => o.kind)).toEqual(['missing', 'missing']);
    const text = render(f(''), out);
    expect(text).toContain('baseline missing');
    expect(text).not.toContain('unchanged');
    // The next before-edit run must not take a baseline over the broken state.
    await takeBaselines(config, 's2', [f('one/src/count.ts')], {});
    const again = await after(['one/src/count.ts'], 's2');
    expect(again.map((o) => o.kind)).toEqual(['missing', 'missing']);
    expect(await resetBaselines(config, 's2', undefined, {})).toContain(
      'baseline reset',
    );
    expect(isEmpty(await after(['one/src/count.ts'], 's2'))).toBe(true);
    edit(
      'one/src/count.ts',
      'export const makeCount = (n: number): number => n + 1;\n',
    );
  });

  it('marks a baseline missing when the before-edit check runs out of time', async () => {
    edit(
      'one/src/count.ts',
      'export const makeCount = (n: number): number => n + 3;\n',
    );
    const got = await takeBaselines(config, 's4', [f('one/src/count.ts')], {
      deadline: Date.now() + 1,
    });
    expect(Object.values(got)).toEqual(['missing', 'missing']);
  });

  it('ignores files no listed project contains', async () => {
    expect(
      await takeBaselines(config, 's1', [join(work, 'elsewhere.ts')], {}),
    ).toEqual({});
    expect(await takeBaselines(config, 's1', [f('one/README.md')], {})).toEqual(
      {},
    );
  });
});
