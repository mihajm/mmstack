// Small process and path helpers shared by the IDE modules.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

interface NodeProcess {
  readonly ppid: number;
  readonly execPath: string;
  exitCode: number | undefined;
  kill(pid: number, signal: string | number): void;
  on(event: 'SIGTERM' | 'SIGINT' | 'exit', listener: () => void): void;
  readonly stdin: {
    on(event: 'data', listener: (chunk: { toString(): string }) => void): void;
    on(event: 'end', listener: () => void): void;
  };
}

export const node = process as unknown as NodeProcess;

/** True when a process with this pid exists. */
export const alive = (pid: number): boolean => {
  try {
    node.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means it exists but belongs to someone else.
    return (e as { code?: string }).code === 'EPERM';
  }
};

/** The real path of a file that may not exist yet: resolve the nearest existing ancestor. */
export const real = (path: string): string => {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(real(parent), basename(path));
};

/** This process's ancestors, nearest first (pid 1 excluded). */
export const ancestors = (pid: number): readonly number[] => {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number));
  const parent = new Map<number, number>();
  for (const [p = 0, pp = 0] of rows) parent.set(p, pp);
  const out: number[] = [];
  let at = parent.get(pid);
  while (at && at > 1 && out.length < 12) {
    out.push(at);
    at = parent.get(at);
  }
  return out;
};

/** Reads all of stdin as text. */
export const readStdin = (): Promise<string> =>
  new Promise((done) => {
    let text = '';
    node.stdin.on('data', (chunk) => {
      text += chunk.toString();
    });
    node.stdin.on('end', () => done(text));
  });
