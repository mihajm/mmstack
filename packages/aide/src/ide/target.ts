// Roots and the session's target root. A root is the main checkout or one of its worktrees: a folder
// in which every tsconfig of the project list resolves. Caches, program lists, build-info files and
// baselines are per root (project ids hash the root). A session has one target root, held in its
// meta; it is set by (a) the `target` tool, else (b) AIDE_IDE_ROOT, else (c) the first edited file
// that a listed project may contain. Edits in other roots are not checked.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { atRoot, type IdeConfig } from './config.ts';
import { ancestors, real } from './proc.ts';
import {
  membership,
  readMeta,
  writeMeta,
  type SessionMeta,
} from './session.ts';

export const ENV_ROOT = 'AIDE_IDE_ROOT';

export const validRoot = (config: IdeConfig, root: string): boolean =>
  config.projects.every((p) => existsSync(resolve(root, p.rel)));

const under = (root: string, path: string) =>
  path === root || path.startsWith(`${root}/`);

/**
 * The starting root, the git worktrees of its repository (`git worktree list`, read-only) and the
 * folders under `<root>/.claude/worktrees/`, each kept only if the project list resolves in it.
 */
export const knownRoots = (
  config: IdeConfig,
  extra: readonly string[] = [],
): readonly string[] => {
  const found = [config.root, ...extra];
  const git = spawnSync(
    'git',
    ['-C', config.root, 'worktree', 'list', '--porcelain'],
    {
      encoding: 'utf8',
      timeout: 3000,
    },
  );
  if (git.status === 0) {
    for (const line of git.stdout.split('\n')) {
      if (line.startsWith('worktree '))
        found.push(line.slice('worktree '.length));
    }
  }
  const nested = join(config.root, '.claude', 'worktrees');
  try {
    for (const name of readdirSync(nested)) found.push(join(nested, name));
  } catch {
    // no worktrees folder
  }
  const roots = new Set<string>();
  for (const r of found) {
    if (!existsSync(r)) continue;
    const abs = real(r);
    if (validRoot(config, abs)) roots.add(abs);
  }
  return [...roots];
};

/** The deepest root that holds the path (worktrees sit inside the main checkout). */
export const rootOf = (
  roots: readonly string[],
  path: string,
): string | undefined =>
  roots
    .filter((r) => under(r, path))
    .toSorted((a, b) => b.length - a.length)[0];

/** The root a path names: the path itself when it is a root, else the root that holds it. */
export const rootFor = (
  config: IdeConfig,
  path: string,
): string | undefined => {
  if (!existsSync(path)) return undefined;
  const abs = real(path);
  if (validRoot(config, abs)) return abs;
  return rootOf(knownRoots(config), abs);
};

const pendingPath = (cacheDir: string, pid: number) =>
  join(cacheDir, 'targets', `${pid}.json`);

/** The `target` tool's choice for one Claude Code process, for sessions it has not met yet. */
export const writePending = (cacheDir: string, pid: number, target: string) => {
  mkdirSync(join(cacheDir, 'targets'), { recursive: true });
  writeFileSync(
    pendingPath(cacheDir, pid),
    JSON.stringify({ target, at: Date.now() }),
  );
};

export const readPending = (
  cacheDir: string,
  pids: readonly number[],
): string | undefined => {
  for (const pid of pids) {
    try {
      const doc = JSON.parse(
        readFileSync(pendingPath(cacheDir, pid), 'utf8'),
      ) as {
        target?: string;
      };
      if (doc.target) return doc.target;
    } catch {
      // none for this pid
    }
  }
  return undefined;
};

/** The session's meta, created on first sight (with this process's ancestors), touched every time. */
export const sessionMeta = (
  config: IdeConfig,
  session: string,
): SessionMeta => {
  const old = readMeta(config.cacheDir, session);
  const meta: SessionMeta = old
    ? { ...old, updatedAt: Date.now() }
    : {
        session,
        root: config.root,
        ancestors: ancestors(process.pid),
        updatedAt: Date.now(),
      };
  // A target the tool set for this Claude Code process before the session was recorded.
  const pending =
    meta.targetSource === 'tool'
      ? undefined
      : readPending(config.cacheDir, meta.ancestors);
  const next = pending
    ? { ...meta, target: pending, targetSource: 'tool' as const }
    : meta;
  writeMeta(config.cacheDir, next);
  return next;
};

/** The session's target root, by precedence: tool, then AIDE_IDE_ROOT, then the first edit. */
export const sessionTarget = (
  config: IdeConfig,
  meta: SessionMeta | undefined,
): string | undefined => {
  if (meta?.target && meta.targetSource === 'tool') return meta.target;
  const env = process.env[ENV_ROOT];
  if (env) {
    const root = rootFor(config, resolve(config.root, env));
    if (root) return root;
  }
  return meta?.target;
};

export const setTarget = (
  config: IdeConfig,
  meta: SessionMeta,
  target: string,
  source: 'tool' | 'env' | 'edit',
): SessionMeta => {
  const next = { ...meta, target, targetSource: source, updatedAt: Date.now() };
  writeMeta(config.cacheDir, next);
  return next;
};

/** True the first time a session meets an edit in this non-target root (and records it). */
export const firstOutside = (
  config: IdeConfig,
  meta: SessionMeta,
  root: string,
): boolean => {
  const seen =
    readMeta(config.cacheDir, meta.session)?.notified ?? meta.notified ?? [];
  if (seen.includes(root)) return false;
  writeMeta(config.cacheDir, { ...meta, notified: [...seen, root] });
  return true;
};

/** The session whose recorded hook ancestors include this pid; no guessing (for writes). */
export const sessionOfParent = (
  config: IdeConfig,
  parent: number,
): string | undefined => {
  let names: string[];
  try {
    names = readdirSync(join(config.cacheDir, 'sessions'));
  } catch {
    return undefined;
  }
  return names
    .map((n) => readMeta(config.cacheDir, n))
    .filter((m): m is SessionMeta => !!m && m.ancestors.includes(parent))
    .toSorted((a, b) => b.updatedAt - a.updatedAt)[0]?.session;
};

export type Placement =
  | {
      readonly kind: 'ignore';
      /** Set when the file is inside a root but no listed project could contain it. */
      readonly root?: string;
    }
  | {
      readonly kind: 'outside';
      readonly root: string;
      readonly target: string;
      readonly first: boolean;
    }
  | {
      readonly kind: 'target';
      readonly config: IdeConfig;
      readonly meta: SessionMeta;
    };

/**
 * Where an edited file stands for a session: ignored (no listed project could contain it), in a
 * root other than the target, or in the target (whose config is returned). Sets the target from the
 * first edit when nothing else set it.
 */
export const place = (
  config: IdeConfig,
  session: string,
  file: string,
  notify: boolean,
): Placement => {
  const roots = knownRoots(config);
  let meta = sessionMeta(config, session);
  const target0 = sessionTarget(config, meta);
  const root = rootOf(target0 ? [...roots, target0] : roots, file);
  if (!root) return { kind: 'ignore' };
  const m = membership(atRoot(config, root), file);
  if (!m.members.length && !m.candidates.length)
    return { kind: 'ignore', root };
  let target = target0;
  if (!target) {
    meta = setTarget(config, meta, root, 'edit');
    target = root;
  } else if (meta.target !== target) {
    meta = setTarget(
      config,
      meta,
      target,
      process.env[ENV_ROOT] ? 'env' : 'edit',
    );
  }
  if (root !== target) {
    return {
      kind: 'outside',
      root,
      target,
      first: notify && firstOutside(config, meta, root),
    };
  }
  return { kind: 'target', config: atRoot(config, target), meta };
};
