// Test helpers: a throwaway repository under the system temp folder, and a guard that everything in
// it outside refs/aide/ is unchanged. State-changing git runs here only, never in a real repository.
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect } from 'vitest';

let clock = 1_800_000_000;

const clean = () => {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  return env;
};

/** Runs git in a throwaway repository, isolated from the user's and the system's config. */
export const sh = (root: string, ...args: string[]): string => {
  if (!root.startsWith(realpathSync(tmpdir())))
    throw new Error(`not a temp repo: ${root}`);
  clock += 60;
  const date = `${clock} +0000`;
  const r = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    cwd: root,
    env: {
      ...clean(),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
      GIT_OPTIONAL_LOCKS: '0',
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};

/** A fresh repository with branch develop and one commit; returns its real path. */
export const makeRepo = (): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aide-plan-')));
  sh(root, 'init', '-q', '-b', 'develop');
  commit(root, 'initial', { 'README.md': 'hello\n' });
  return root;
};

export const dropRepo = (root: string) => {
  if (root.startsWith(realpathSync(tmpdir())))
    rmSync(root, { recursive: true, force: true });
};

/** Writes (or with null deletes) files, commits them, returns the commit hash. */
export const commit = (
  root: string,
  message: string,
  files: Record<string, string | null>,
) => {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) sh(root, 'rm', '-q', path);
    else {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
      sh(root, 'add', path);
    }
  }
  sh(root, 'commit', '-q', '--allow-empty', '-m', message);
  return head(root);
};

export const head = (root: string, rev = 'HEAD') =>
  sh(root, 'rev-parse', rev).trim();

const bytes = (path: string) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '(absent)';
  }
};

/** Everything the plan tool must never change. */
export const outside = (root: string) => ({
  refs: sh(root, 'for-each-ref', '--format=%(refname) %(objectname)')
    .split('\n')
    .filter((l) => l && !l.startsWith('refs/aide/')),
  headFile: bytes(join(root, '.git', 'HEAD')),
  head: sh(root, 'rev-parse', 'HEAD'),
  status: sh(root, 'status', '--porcelain', '--untracked-files=all'),
  stash: sh(root, 'stash', 'list'),
  config: bytes(join(root, '.git', 'config')),
  index: bytes(join(root, '.git', 'index')),
  worktrees: sh(root, 'worktree', 'list', '--porcelain'),
});

/** Runs the operation and asserts nothing outside refs/aide/ changed; returns its result. */
export const guarded = <T>(root: string, run: () => T): T => {
  const before = outside(root);
  let result: T;
  try {
    result = run();
  } finally {
    expect(outside(root)).toEqual(before);
  }
  return result;
};

/** `guarded` for an operation that finishes later (a server conversation). */
export const guardedAsync = async <T>(
  root: string,
  run: () => Promise<T>,
): Promise<T> => {
  const before = outside(root);
  const result = await run();
  expect(outside(root)).toEqual(before);
  return result;
};

/** The refs under refs/aide/, as `ref hash` lines. */
export const planRefs = (root: string) =>
  sh(root, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/aide/')
    .split('\n')
    .filter(Boolean);
