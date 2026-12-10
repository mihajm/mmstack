// The SessionStart warm-up: bring every project's result for one root up to date, one project at a
// time, through `check` (so the per-project locks are the same as everyone else's: a before-edit
// run that arrives meanwhile waits for the running compiler instead of starting a second one).
// The hook client hands the work to a detached child and returns at once (hooks docs: a
// SessionStart hook delays Claude's first response until it finishes). The child is not a daemon:
// it does the checks and exits. A status file per root says when it ran and which pid runs it.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { check, lastResult } from './check.ts';
import { projectId, type IdeConfig } from './config.ts';
import { alive, node } from './proc.ts';

// Beside this file, as source (.ts) or as built output (.mjs).
export const CHILD = join(
  import.meta.dirname,
  `warm-child${extname(import.meta.filename)}`,
);

/** Per-project cap for a warm-up check (a hung compiler must not keep the child alive). */
const PROJECT_CAP_MS = 120_000;

export interface WarmStatus {
  readonly root: string;
  readonly pid: number;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly projects: readonly {
    name: string;
    status: string;
    reused: boolean;
    ms: number;
  }[];
}

export const statusPath = (cacheDir: string, root: string) =>
  join(cacheDir, 'warm', `${projectId(root, 'warm')}.json`);

export const readStatus = (
  cacheDir: string,
  root: string,
): WarmStatus | undefined => {
  try {
    return JSON.parse(
      readFileSync(statusPath(cacheDir, root), 'utf8'),
    ) as WarmStatus;
  } catch {
    return undefined;
  }
};

const writeStatus = (cacheDir: string, status: WarmStatus) => {
  mkdirSync(join(cacheDir, 'warm'), { recursive: true });
  writeFileSync(statusPath(cacheDir, status.root), JSON.stringify(status));
};

/** True while a warm-up child for this root is still running. */
export const warming = (cacheDir: string, root: string): boolean => {
  const s = readStatus(cacheDir, root);
  return !!s && s.finishedAt === undefined && alive(s.pid);
};

/** Runs the warm-up in this process: every project of the root, cheapest first. */
export const warmUp = async (
  config: IdeConfig,
  incremental = true,
): Promise<WarmStatus> => {
  const startedAt = Date.now();
  const done: { name: string; status: string; reused: boolean; ms: number }[] =
    [];
  const base = { root: config.root, pid: process.pid, startedAt };
  writeStatus(config.cacheDir, { ...base, projects: done });
  const order = config.projects.toSorted(
    (a, b) =>
      (lastResult(config.cacheDir, a)?.ms ?? 1e9) -
      (lastResult(config.cacheDir, b)?.ms ?? 1e9),
  );
  for (const p of order) {
    const t0 = Date.now();
    // one compiler at a time, by design
    const got = await check(p, {
      cacheDir: config.cacheDir,
      incremental,
      deadline: Date.now() + PROJECT_CAP_MS,
    });
    done.push({
      name: p.name,
      status: got.status,
      reused: got.status === 'done' && got.reused,
      ms: Date.now() - t0,
    });
    writeStatus(config.cacheDir, { ...base, projects: done });
  }
  const status = { ...base, finishedAt: Date.now(), projects: done };
  writeStatus(config.cacheDir, status);
  return status;
};

/** Starts the warm-up child for a root, detached with its output going nowhere; returns at once. */
export const startWarmUp = (
  configPath: string,
  root: string,
  cacheDir: string,
  incremental: boolean,
): number | undefined => {
  if (warming(cacheDir, root)) return undefined;
  const args = [
    CHILD,
    '--config',
    configPath,
    '--root',
    root,
    '--cache',
    cacheDir,
  ];
  if (!incremental) args.push('--no-incremental');
  const child = spawn(node.execPath, args, { detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid;
};
