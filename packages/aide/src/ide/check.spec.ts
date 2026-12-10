// The one-shot compiler check: parsing, sharing one run between simultaneous requests, freshness,
// and nothing written into the checked workspace.
import { rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { check, configChain, isFresh, projectDir } from './check.ts';
import type { IdeConfig, IdeProject } from './config.ts';
import { copyFixture, fixtureConfig, snapshot, strays } from './testing.ts';
import { parseTscOutput, runTsc } from './tsc.ts';

let work: string;
let config: IdeConfig;
let one: IdeProject;
let two: IdeProject;
const runs: string[] = [];
const options = () => ({
  cacheDir: config.cacheDir,
  onRun: (p: string) => runs.push(p),
});

beforeAll(() => {
  work = copyFixture();
  config = fixtureConfig(work);
  [one, two] = config.projects as [IdeProject, IdeProject];
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('parseTscOutput', () => {
  it('reads located, global and continued diagnostics and the file list', () => {
    const out = [
      "src/a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.",
      '  The rest of the chain.',
      "error TS5097: An import path can only end with a '.ts' extension.",
      '/abs/src/a.ts',
      '/abs/src/b.ts',
    ].join('\n');
    const { diagnostics, files } = parseTscOutput(out, '/abs');
    expect(diagnostics).toEqual([
      {
        file: '/abs/src/a.ts',
        line: 1,
        col: 14,
        code: 2322,
        message:
          "Type 'string' is not assignable to type 'number'.\n  The rest of the chain.",
      },
      {
        file: '',
        line: 0,
        col: 0,
        code: 5097,
        message: "An import path can only end with a '.ts' extension.",
      },
    ]);
    expect(files).toEqual(['/abs/src/a.ts', '/abs/src/b.ts']);
  });
});

describe('check', () => {
  it('reports the pre-existing error and the program, including the aliased source', async () => {
    const got = await check(two, options());
    expect(got.status).toBe('done');
    if (got.status !== 'done') return;
    const errs = got.result.diagnostics.map(
      (d) => `${d.file.slice(work.length)}:${d.code}`,
    );
    expect(errs).toEqual(['/ws/one/src/bad.ts:2322']);
    expect(got.result.files).toContain(join(work, 'ws/one/src/count.ts'));
    expect(got.result.watched).toContain(join(work, 'ws/tsconfig.base.json'));
  });

  it('starts one compiler run for two simultaneous requests', async () => {
    writeFileSync(
      join(work, 'ws/one/src/extra.ts'),
      'export const extra = 1;\n',
    );
    runs.length = 0;
    const [a, b] = await Promise.all([
      check(one, options()),
      check(one, options()),
    ]);
    expect(runs).toEqual(['one']);
    expect(a.status === 'done' && b.status === 'done').toBe(true);
    if (a.status === 'done' && b.status === 'done') {
      expect(a.result.startedAt).toBe(b.result.startedAt);
      expect(a.result.files).toContain(join(work, 'ws/one/src/extra.ts'));
    }
  });

  it('reuses a fresh result and reruns after a change, an added and a deleted file', async () => {
    runs.length = 0;
    await check(one, options());
    expect(runs).toEqual([]);
    writeFileSync(
      join(work, 'ws/one/src/count.ts'),
      'export const makeCount = (n: number): number => n + 2;\n',
    );
    await check(one, options());
    expect(runs).toEqual(['one']);
    writeFileSync(join(work, 'ws/one/src/new.ts'), 'export const fresh = 1;\n');
    const added = await check(one, options());
    expect(runs).toEqual(['one', 'one']);
    unlinkSync(join(work, 'ws/one/src/new.ts'));
    if (added.status === 'done') expect(isFresh(added.result)).toBe(false);
    await check(one, options());
    expect(runs).toEqual(['one', 'one', 'one']);
  });

  it('times out past the deadline and leaves no compiler running', async () => {
    writeFileSync(
      join(work, 'ws/one/src/count.ts'),
      'export const makeCount = (n: number): number => n;\n',
    );
    const got = await check(one, { ...options(), deadline: Date.now() + 1 });
    expect(got.status).toBe('timeout');
    expect(strays(work)).toEqual([]);
  });

  it('writes nothing into the workspace, also with --incremental', async () => {
    const before = snapshot(join(work, 'ws'));
    writeFileSync(
      join(work, 'ws/one/src/count.ts'),
      before.get('one/src/count.ts') ?? '',
    );
    const after = snapshot(join(work, 'ws'));
    await check(one, { ...options(), incremental: true });
    await check(two, { ...options(), incremental: true });
    expect(snapshot(join(work, 'ws'))).toEqual(after);
  });

  it('follows the extends chain of a tsconfig', () => {
    expect(configChain(one.tsconfig)).toEqual([
      one.tsconfig,
      join(work, 'ws/tsconfig.base.json'),
    ]);
  });

  it('reports the same errors with --incremental as without, across edits', async () => {
    const buildInfo = join(config.cacheDir, 'two.tsbuildinfo');
    const both = async () => {
      const plain = await runTsc({ cwd: two.root, tsconfig: two.tsconfig });
      const incr = await runTsc({
        cwd: two.root,
        tsconfig: two.tsconfig,
        buildInfo,
      });
      return { plain: plain.diagnostics, incr: incr.diagnostics };
    };
    const first = await both();
    expect(first.incr).toEqual(first.plain);
    writeFileSync(
      join(work, 'ws/one/src/count.ts'),
      'export const makeCount = (n: number): string => `${n}`;\n',
    );
    const broken = await both();
    expect(broken.incr).toEqual(broken.plain);
    expect(broken.plain.length).toBe(3);
    writeFileSync(
      join(work, 'ws/one/src/count.ts'),
      'export const makeCount = (n: number): number => n;\n',
    );
    const fixed = await both();
    expect(fixed.incr).toEqual(fixed.plain);
    expect(fixed.plain.length).toBe(1);
  });

  it('takes over a lock whose owner is gone', async () => {
    writeFileSync(
      join(work, 'ws/one/src/count.ts'),
      'export const makeCount = (n: number): number => n * 2;\n',
    );
    writeFileSync(
      join(projectDir(config.cacheDir, one), 'lock'),
      JSON.stringify({ pid: 2 ** 22 + 7 }),
    );
    const got = await check(one, {
      ...options(),
      deadline: Date.now() + 20_000,
    });
    expect(got.status).toBe('done');
  });
});
