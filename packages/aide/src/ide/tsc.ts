// One run of the TypeScript compiler on one project: `tsc -p <tsconfig> --noEmit --pretty false
// --listFiles`, with this package's own TypeScript. Nothing is written into the project: --noEmit, and
// the build-info file (only with `incremental`) goes where the caller says, which is the cache folder.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { node } from './proc.ts';

const manifest = createRequire(import.meta.url).resolve(
  'typescript/package.json',
);
export const TSC = join(dirname(manifest), 'bin', 'tsc');

const versionIn = (path: string): string | undefined => {
  try {
    return (JSON.parse(readFileSync(path, 'utf8')) as { version?: string })
      .version;
  } catch {
    return undefined;
  }
};

/** The version of the TypeScript every check runs with. */
export const COMPILER = versionIn(manifest) ?? 'unknown';

/** Set when the TypeScript found beside this package is older than 7: its `tsc` cannot do the work. */
export const WRONG_COMPILER =
  Number(COMPILER.split('.')[0]) >= 7
    ? undefined
    : `aide needs TypeScript 7 or newer installed beside it and found ${COMPILER} (${dirname(manifest)})`;

/** The version of the TypeScript a workspace resolves for itself, if it has one. */
export const ownCompiler = (root: string): string | undefined => {
  try {
    return versionIn(
      createRequire(join(root, 'package.json')).resolve(
        'typescript/package.json',
      ),
    );
  } catch {
    return undefined;
  }
};

export interface Diagnostic {
  /** Absolute path; '' for a diagnostic with no file (options, config). */
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly code: number;
  readonly message: string;
}

export interface TscRun {
  readonly status: 'done' | 'timeout' | 'failed';
  readonly diagnostics: readonly Diagnostic[];
  /** Every file in the program, absolute (lib and node_modules files included). */
  readonly files: readonly string[];
  readonly ms: number;
  readonly exit: number | null;
  readonly stderr: string;
}

export interface TscOptions {
  readonly cwd: string;
  readonly tsconfig: string;
  /** Build-info path; when set, the run is `--incremental`. */
  readonly buildInfo?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

const ERROR = /^(.+)\((\d+),(\d+)\): error TS(\d+): (.*)$/;
const GLOBAL = /^error TS(\d+): (.*)$/;

/** Parses `--pretty false --listFiles` output. Continuation lines of a message are indented. */
export const parseTscOutput = (out: string, cwd: string) => {
  const diagnostics: Diagnostic[] = [];
  const files: string[] = [];
  let last: { -readonly [K in keyof Diagnostic]: Diagnostic[K] } | undefined;
  for (const raw of out.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line) continue;
    const located = ERROR.exec(line);
    if (located) {
      const [, path = '', l = '0', c = '0', code = '0', message = ''] = located;
      last = {
        file: isAbsolute(path) ? path : resolve(cwd, path),
        line: Number(l),
        col: Number(c),
        code: Number(code),
        message,
      };
      diagnostics.push(last);
      continue;
    }
    const global = GLOBAL.exec(line);
    if (global) {
      last = {
        file: '',
        line: 0,
        col: 0,
        code: Number(global[1]),
        message: global[2] ?? '',
      };
      diagnostics.push(last);
      continue;
    }
    if (/^\s/.test(line) && last) {
      last.message += `\n${line}`;
      continue;
    }
    if (isAbsolute(line)) {
      files.push(line);
      last = undefined;
    }
  }
  return { diagnostics, files };
};

/** Process groups of the runs still going in this process. */
const active = new Set<number>();

/** Kills the run's whole process group (the launcher execs the native binary, but be sure). */
const killGroup = (pid: number | undefined) => {
  if (!pid) return;
  active.delete(pid);
  try {
    node.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
};

/** Kills every run still going; for a client that is told to stop. */
export const killActive = () => {
  for (const pid of Array.from(active)) killGroup(pid);
};

export const runTsc = (options: TscOptions): Promise<TscRun> =>
  new Promise((done) => {
    const started = performance.now();
    if (WRONG_COMPILER) {
      done({
        status: 'failed',
        diagnostics: [],
        files: [],
        ms: 0,
        exit: null,
        stderr: WRONG_COMPILER,
      });
      return;
    }
    const args = [
      '-p',
      options.tsconfig,
      '--noEmit',
      '--pretty',
      'false',
      '--listFiles',
    ];
    if (options.buildInfo)
      args.push('--incremental', '--tsBuildInfoFile', options.buildInfo);
    else args.push('--incremental', 'false');
    const child = spawn(TSC, args, {
      cwd: options.cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (child.pid) active.add(child.pid);
    let out = '';
    let err = '';
    let status: TscRun['status'] = 'done';
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      err += chunk.toString();
    });
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            status = 'timeout';
            killGroup(child.pid);
          }, options.timeoutMs);
    let settled = false;
    const finish = (exit: number | null) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      killGroup(child.pid);
      const parsed = parseTscOutput(out, options.cwd);
      // tsc exits 0 (clean) or 1/2 (errors reported). Anything else, or no file list, is a failure.
      if (
        status === 'done' &&
        (!parsed.files.length || (exit !== 0 && exit !== 1 && exit !== 2))
      ) {
        status = 'failed';
      }
      done({
        status,
        ...parsed,
        ms: Math.round(performance.now() - started),
        exit,
        stderr: err,
      });
    };
    child.on('close', finish);
    child.on('error', (e) => {
      err += String(e);
      status = 'failed';
      finish(null);
    });
  });
