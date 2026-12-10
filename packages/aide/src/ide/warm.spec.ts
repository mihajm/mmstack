// The SessionStart client: returns at once while its detached child checks; a before-edit run that
// arrives meanwhile shares the compilers (each project compiled once); afterwards the before-edit
// run reuses fresh results. No process is left behind.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readBaseline } from './session.ts';
import { copyFixture, fixtureConfig, strays } from './testing.ts';
import type { IdeConfig } from './config.ts';
import { takeBaselines } from './ops.ts';
import { lastResult } from './check.ts';
import { readStatus, warmUp } from './warm.ts';

let work: string;
let config: IdeConfig;
let configPath: string;
let runLog: string;
const ws = () => join(work, 'ws');

const hookInput = (event: string, session: string) =>
  JSON.stringify({
    session_id: session,
    cwd: ws(),
    hook_event_name: event,
    source: 'startup',
    tool_name: 'Edit',
    tool_input: { file_path: join(ws(), 'one/src/count.ts') },
  });

const runHook = (kind: 'start' | 'pre', session: string) => {
  const t0 = Date.now();
  const got = spawnSync(
    'node',
    [
      join(import.meta.dirname, `hook-${kind}.ts`),
      '--config',
      configPath,
      '--cache',
      config.cacheDir,
      '--budget',
      '20',
    ],
    {
      encoding: 'utf8',
      input: hookInput(
        kind === 'start' ? 'SessionStart' : 'PreToolUse',
        session,
      ),
      timeout: 30_000,
      env: { ...process.env, AIDE_IDE_RUN_LOG: runLog },
    },
  );
  return { status: got.status, stdout: got.stdout, ms: Date.now() - t0 };
};

const waitWarm = async () => {
  for (let i = 0; i < 300; i++) {
    const s = readStatus(config.cacheDir, ws());
    if (s?.finishedAt !== undefined) return s;
    // polling
    await new Promise<void>((done) => setTimeout(done, 50));
  }
  throw new Error('warm-up did not finish');
};

const runs = () =>
  existsSync(runLog) ? readFileSync(runLog, 'utf8').trim().split('\n') : [];

beforeAll(() => {
  work = copyFixture();
  config = fixtureConfig(work);
  configPath = join(work, 'ide.json');
  runLog = join(work, 'runs.log');
  writeFileSync(
    configPath,
    JSON.stringify({
      root: ws(),
      projects: [
        { name: 'one', tsconfig: 'one/tsconfig.json' },
        { name: 'two', tsconfig: 'two/tsconfig.json' },
      ],
    }),
  );
});
afterAll(() => {
  expect(strays(work)).toEqual([]);
  rmSync(work, { recursive: true, force: true });
});

describe('warm-up', () => {
  it('returns at once, prints nothing, and the checks finish after it returned', async () => {
    const hook = runHook('start', 'w1');
    const returned = Date.now();
    expect({ status: hook.status, stdout: hook.stdout }).toEqual({
      status: 0,
      stdout: '',
    });
    expect(hook.ms).toBeLessThan(1500);
    const status = await waitWarm();
    expect(status.finishedAt ?? 0).toBeGreaterThan(returned);
    expect(
      status.projects.map((p) => `${p.name}:${p.status}`).toSorted(),
    ).toEqual(['one:done', 'two:done']);
    expect(runs()).toHaveLength(2);
  });

  it('a before-edit run right after it takes its baselines from fresh results, quickly', () => {
    const pre = runHook('pre', 'w2');
    expect(pre.status).toBe(0);
    expect(pre.ms).toBeLessThan(1500);
    expect(runs()).toHaveLength(2);
    expect(
      config.projects.map(
        (p) => readBaseline(config.cacheDir, 'w2', p)?.status,
      ),
    ).toEqual(['taken', 'taken']);
  });

  it('a before-edit run during the warm-up shares its compilers: each project compiled once', async () => {
    writeFileSync(
      join(ws(), 'one/src/count.ts'),
      'export const makeCount = (n: number): number => n + 5;\n',
    );
    const before = runs().length;
    runHook('start', 'w3');
    const pre = runHook('pre', 'w3');
    expect(pre.status).toBe(0);
    await waitWarm();
    expect(
      runs()
        .slice(before)
        .map((l) => l.split(' ')[0])
        .toSorted(),
    ).toEqual(['one', 'two']);
    expect(
      config.projects.map(
        (p) => readBaseline(config.cacheDir, 'w3', p)?.status,
      ),
    ).toEqual(['taken', 'taken']);
    expect(strays(work)).toEqual([]);
  });

  it('a before-edit run that finds the lock held by the warm-up waits and uses its result', async () => {
    writeFileSync(
      join(ws(), 'one/src/count.ts'),
      'export const makeCount = (n: number): number => n + 6;\n',
    );
    const env = process.env as Record<string, string | undefined>;
    env['AIDE_IDE_RUN_LOG'] = runLog;
    const before = runs().length;
    try {
      // warmUp takes the first project's lock before its first await.
      const warm = warmUp(config);
      const got = await takeBaselines(
        config,
        'w4',
        [join(ws(), 'one/src/count.ts')],
        {
          deadline: Date.now() + 10_000,
        },
      );
      await warm;
      expect(got).toEqual({ one: 'taken', two: 'taken' });
    } finally {
      delete env['AIDE_IDE_RUN_LOG'];
    }
    expect(
      runs()
        .slice(before)
        .map((l) => l.split(' ')[0])
        .toSorted(),
    ).toEqual(['one', 'two']);
    for (const p of config.projects) {
      expect(readBaseline(config.cacheDir, 'w4', p)?.takenAt).toBe(
        lastResult(config.cacheDir, p)?.startedAt,
      );
    }
  });
});
