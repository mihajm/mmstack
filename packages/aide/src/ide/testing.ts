// Test helpers: a copy of the fixture workspace in a temporary folder (sources are stored as
// `*.ts.fixture` so the package's own typecheck skips them), a config over it, and a stray-process probe.
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
} from 'node:fs';
import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parseIdeConfig, type IdeConfig } from './config.ts';

export const FIXTURE = join(import.meta.dirname, 'fixtures', 'ws');

const walk = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path, { throwIfNoEntry: false })?.isDirectory())
      walk(path, out);
    else out.push(path);
  }
  return out;
};

/** Copies the fixture workspace to a fresh temp folder; returns its real path. */
export const copyFixture = (): string => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'aide-ide-')));
  const ws = join(work, 'ws');
  cpSync(FIXTURE, ws, { recursive: true });
  for (const file of walk(ws)) {
    if (file.endsWith('.fixture'))
      renameSync(file, file.slice(0, -'.fixture'.length));
  }
  return work;
};

export const fixtureConfig = (work: string): IdeConfig =>
  parseIdeConfig(
    JSON.stringify({
      root: 'ws',
      projects: [
        { name: 'one', tsconfig: 'one/tsconfig.json' },
        { name: 'two', tsconfig: 'two/tsconfig.json' },
      ],
    }),
    work,
    join(work, 'cache'),
  );

/** Every file under a folder with its bytes, keyed by relative path. */
export const snapshot = (dir: string): ReadonlyMap<string, string> =>
  new Map(walk(dir).map((f) => [relative(dir, f), readFileSync(f, 'utf8')]));

/** Compiler processes whose command line mentions the folder (language servers: see `lspPids`). */
export const strays = (folder: string): readonly string[] =>
  execFileSync('ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line.includes(folder) && /\btsc\b|typescript/.test(line));

/** Which of these pids still run. */
export const running = (pids: readonly number[]): readonly number[] => {
  const live = new Set(
    execFileSync('ps', ['-A', '-o', 'pid='], { encoding: 'utf8' })
      .split('\n')
      .map((l) => Number(l.trim())),
  );
  return pids.filter((p) => live.has(p));
};

/** A second root standing in for a worktree: a copy of the fixture at `ws/.claude/worktrees/<name>`. */
export const addWorktree = (work: string, name = 'wt'): string => {
  const wt = join(work, 'ws', '.claude', 'worktrees', name);
  cpSync(FIXTURE, wt, { recursive: true });
  for (const file of walk(wt)) {
    if (file.endsWith('.fixture'))
      renameSync(file, file.slice(0, -'.fixture'.length));
  }
  return wt;
};
