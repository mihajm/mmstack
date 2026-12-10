// `check`: one project, one compiler run, shared across processes through the cache folder.
// - At most one run per project at a time: a lock file created exclusively (`wx`) holds the runner's pid.
// - A request that finds a run going waits for it, then reuses its result when no file changed since
//   that run started; a request that finds a fresh earlier result reuses it at once.
// - "No file changed" = every watched path (the program's own files outside node_modules, their
//   folders, the tsconfig and the configs it extends) has an mtime before the run started. A folder's
//   mtime moves when an entry is added or removed, so new and deleted files are caught too.
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { IdeProject } from './config.ts';
import { alive } from './proc.ts';
import { runTsc, type Diagnostic } from './tsc.ts';

export interface Keyed extends Diagnostic {
  /** Identity that survives lines shifting: file, code, message and the text of the error's line. */
  readonly key: string;
}

export interface CheckResult {
  readonly project: string;
  readonly startedAt: number;
  readonly ms: number;
  readonly diagnostics: readonly Keyed[];
  /** The program's own files (outside node_modules), absolute. */
  readonly files: readonly string[];
  /** Paths whose mtimes decide freshness. */
  readonly watched: readonly string[];
}

export type Checked =
  | {
      readonly status: 'done';
      readonly result: CheckResult;
      readonly reused: boolean;
    }
  | { readonly status: 'timeout' | 'failed'; readonly detail: string };

export interface CheckOptions {
  readonly cacheDir: string;
  /** Use `--incremental` with a build-info file in the cache folder. */
  readonly incremental?: boolean;
  /** Wall-clock deadline (Date.now() ms) for waiting plus running. */
  readonly deadline?: number;
  /** Counts compiler starts, for tests. */
  readonly onRun?: (project: string) => void;
}

const POLL_MS = 40;
const clock = performance as unknown as {
  readonly timeOrigin: number;
  now(): number;
};
/** Epoch time with sub-millisecond precision, comparable with file mtimes. */
const preciseNow = () => clock.timeOrigin + clock.now();
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export const projectDir = (cacheDir: string, project: IdeProject) =>
  join(cacheDir, 'projects', `${project.name}-${project.id}`);

const readJson = <T>(path: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
};

export const lastResult = (
  cacheDir: string,
  project: IdeProject,
): CheckResult | undefined =>
  readJson<CheckResult>(join(projectDir(cacheDir, project), 'last.json'));

/** True when nothing watched changed since the run started. */
export const isFresh = (result: CheckResult): boolean =>
  result.watched.every((path) => {
    const s = statSync(path, { throwIfNoEntry: false });
    return !!s && s.mtimeMs < result.startedAt;
  });

/** The tsconfig and the relative configs it extends (comments stripped; anything odd ends the chain). */
export const configChain = (tsconfig: string): readonly string[] => {
  const chain: string[] = [];
  let at: string | undefined = tsconfig;
  while (at && !chain.includes(at) && chain.length < 10) {
    chain.push(at);
    const doc: { extends?: unknown } | undefined = readJson<{
      extends?: unknown;
    }>(at);
    const next: unknown = doc?.extends;
    at =
      typeof next === 'string' && next.startsWith('.')
        ? resolve(dirname(at), next)
        : undefined;
    if (at && !at.endsWith('.json')) at += '.json';
  }
  return chain;
};

const lineText = (
  cache: Map<string, readonly string[]>,
  file: string,
  line: number,
): string => {
  if (!file) return '';
  let lines = cache.get(file);
  if (!lines) {
    try {
      lines = readFileSync(file, 'utf8').split('\n');
    } catch {
      lines = [];
    }
    cache.set(file, lines);
  }
  return (lines[line - 1] ?? '').trim();
};

export const keyed = (diagnostics: readonly Diagnostic[]): readonly Keyed[] => {
  const cache = new Map<string, readonly string[]>();
  return diagnostics.map((d) => ({
    ...d,
    key: `${d.file}\u0000${d.code}\u0000${d.message}\u0000${lineText(cache, d.file, d.line)}`,
  }));
};

const tryLock = (lock: string): boolean => {
  try {
    writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }), {
      flag: 'wx',
    });
    return true;
  } catch {
    const held = readJson<{ pid?: number }>(lock);
    // A lock whose owner is gone (killed past its budget) is stale: take it over.
    if (held?.pid && !alive(held.pid)) {
      try {
        unlinkSync(lock);
      } catch {
        // someone else removed it first
      }
    }
    return false;
  }
};

const unlock = (lock: string) => {
  try {
    unlinkSync(lock);
  } catch {
    // already gone
  }
};

const run = async (
  project: IdeProject,
  options: CheckOptions,
  dir: string,
): Promise<Checked> => {
  options.onRun?.(project.name);
  // Tests across processes count compiler starts through this file.
  const runLog = process.env['AIDE_IDE_RUN_LOG'];
  if (runLog)
    appendFileSync(runLog, `${project.name} ${project.root} ${process.pid}\n`);
  const startedAt = preciseNow();
  const remaining =
    options.deadline === undefined
      ? undefined
      : Math.floor(options.deadline - startedAt);
  if (remaining !== undefined && remaining <= 0)
    return { status: 'timeout', detail: 'no time left' };
  const tsc = await runTsc({
    cwd: project.root,
    tsconfig: project.tsconfig,
    buildInfo: options.incremental ? join(dir, 'build.tsbuildinfo') : undefined,
    timeoutMs: remaining,
  });
  if (tsc.status !== 'done') {
    return {
      status: tsc.status,
      detail: tsc.stderr.trim().slice(0, 500) || `exit ${tsc.exit}`,
    };
  }
  const files = tsc.files.filter((f) => !f.includes('/node_modules/'));
  const watched = [...new Set([...files, ...files.map((f) => dirname(f))])];
  watched.push(...configChain(project.tsconfig));
  const result: CheckResult = {
    project: project.name,
    startedAt,
    ms: tsc.ms,
    diagnostics: keyed(tsc.diagnostics),
    files,
    watched,
  };
  const target = join(dir, 'last.json');
  writeFileSync(`${target}.${process.pid}`, JSON.stringify(result));
  // Atomic replace, so a reader never sees half a file.
  renameSync(`${target}.${process.pid}`, target);
  return { status: 'done', result, reused: false };
};

/** Checks one project, sharing a running or fresh result. */
export const check = async (
  project: IdeProject,
  options: CheckOptions,
): Promise<Checked> => {
  const dir = projectDir(options.cacheDir, project);
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'lock');
  for (;;) {
    const last = lastResult(options.cacheDir, project);
    if (last && isFresh(last))
      return { status: 'done', result: last, reused: true };
    if (tryLock(lock)) {
      try {
        // Another run may have finished between the freshness test and taking the lock.
        const again = lastResult(options.cacheDir, project);
        if (again && again.startedAt !== last?.startedAt && isFresh(again)) {
          return { status: 'done', result: again, reused: true };
        }
        // one run at a time, by design
        return await run(project, options, dir);
      } finally {
        unlock(lock);
      }
    }
    if (options.deadline !== undefined && Date.now() >= options.deadline) {
      return { status: 'timeout', detail: 'waited for a running check' };
    }
    // one run at a time, by design
    await sleep(POLL_MS);
  }
};
