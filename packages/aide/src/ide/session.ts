// Per-(session, project) baselines, which projects contain a file, and the delta against a baseline.
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { lastResult, type Keyed } from './check.ts';
import type { IdeConfig, IdeProject } from './config.ts';

export type Baseline =
  | {
      readonly status: 'taken';
      readonly takenAt: number;
      readonly diagnostics: readonly Keyed[];
    }
  | {
      readonly status: 'missing';
      readonly takenAt: number;
      readonly reason: string;
    };

const safe = (id: string) =>
  id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100) || '_';

export const sessionDir = (cacheDir: string, session: string) =>
  join(cacheDir, 'sessions', safe(session));

const baselinePath = (cacheDir: string, session: string, project: IdeProject) =>
  join(sessionDir(cacheDir, session), `${project.name}-${project.id}.json`);

const readJson = <T>(path: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
};

const writeJson = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.${process.pid}`, JSON.stringify(value));
  renameSync(`${path}.${process.pid}`, path);
};

export const readBaseline = (
  cacheDir: string,
  session: string,
  project: IdeProject,
) => readJson<Baseline>(baselinePath(cacheDir, session, project));

export const writeBaseline = (
  cacheDir: string,
  session: string,
  project: IdeProject,
  baseline: Baseline,
) => writeJson(baselinePath(cacheDir, session, project), baseline);

export interface SessionMeta {
  readonly session: string;
  readonly root: string;
  /** Ancestor pids of the hook that first recorded the session (the Claude Code process among them). */
  readonly ancestors: readonly number[];
  readonly updatedAt: number;
  /** The session's target root (main checkout or a worktree) and how it was set. */
  readonly target?: string;
  readonly targetSource?: 'tool' | 'env' | 'edit';
  /** Roots for which the "not this session's target" line was already printed. */
  readonly notified?: readonly string[];
  /** Projects (`root:name`) the edit hook last showed with introduced errors. */
  readonly open?: readonly string[];
  /** Folders for which the "not covered by the project list" line was already printed. */
  readonly uncovered?: readonly string[];
}

export const writeMeta = (cacheDir: string, meta: SessionMeta) =>
  writeJson(join(sessionDir(cacheDir, meta.session), 'meta.json'), meta);

export const readMeta = (cacheDir: string, session: string) =>
  readJson<SessionMeta>(join(sessionDir(cacheDir, session), 'meta.json'));

/**
 * The session an MCP server serves: the one whose recorded hook ancestors include the server's parent
 * (both are children of the same Claude Code process), else the most recently active one on this root.
 * Read-only uses only: `target` writes go through `targetFor` in target.ts, which does not guess.
 */
export const findSession = (
  cacheDir: string,
  root: string,
  parent: number,
): string | undefined => {
  let names: string[];
  try {
    names = readdirSync(join(cacheDir, 'sessions'));
  } catch {
    return undefined;
  }
  const metas = names
    .map((n) =>
      readJson<SessionMeta>(join(cacheDir, 'sessions', n, 'meta.json')),
    )
    .filter((m): m is SessionMeta => !!m && m.root === root);
  const recent = metas.toSorted((a, b) => b.updatedAt - a.updatedAt);
  // After /clear one Claude Code process has several sessions: the most recently active one wins.
  const byParent = recent.find((m) => m.ancestors.includes(parent));
  if (byParent) return byParent.session;
  return recent[0]?.session;
};

const TS_FILE = /\.(c|m)?tsx?$/;

export interface Membership {
  /** Projects whose last program contains the file. */
  readonly members: readonly IdeProject[];
  /** Projects that may contain it (never checked, or the file is new to every list). */
  readonly candidates: readonly IdeProject[];
}

/** Which listed projects contain a file, from the program lists of their last checks. */
export const membership = (config: IdeConfig, file: string): Membership => {
  if (relative(config.root, file).startsWith('..'))
    return { members: [], candidates: [] };
  const lists = config.projects.map((p) => {
    const last = lastResult(config.cacheDir, p);
    return { p, files: last ? new Set(last.files) : undefined };
  });
  const members = lists.filter((l) => l.files?.has(file)).map((l) => l.p);
  if (members.length || !TS_FILE.test(file)) return { members, candidates: [] };
  const unknown = lists.filter((l) => !l.files).map((l) => l.p);
  // A file new to every list: the projects with files in its nearest folder that any project uses.
  const dirs = lists.map((l) => ({
    p: l.p,
    dirs: new Set([...(l.files ?? [])].map((f) => dirname(f))),
  }));
  for (
    let d = dirname(file);
    !relative(config.root, d).startsWith('..');
    d = dirname(d)
  ) {
    const near = dirs.filter((x) => x.dirs.has(d)).map((x) => x.p);
    if (near.length) return { members: [], candidates: [...near, ...unknown] };
    if (d === dirname(d)) break;
  }
  return { members: [], candidates: unknown };
};

export interface Delta {
  readonly introduced: readonly Keyed[];
  readonly fixed: readonly Keyed[];
  /** Baseline errors that are still there. */
  readonly unchanged: readonly Keyed[];
}

/** Multiset difference on error identities. */
export const delta = (
  before: readonly Keyed[],
  after: readonly Keyed[],
): Delta => {
  const left = new Map<string, number>();
  for (const d of before) left.set(d.key, (left.get(d.key) ?? 0) + 1);
  const introduced: Keyed[] = [];
  const unchanged: Keyed[] = [];
  for (const d of after) {
    const n = left.get(d.key) ?? 0;
    if (n > 0) {
      left.set(d.key, n - 1);
      unchanged.push(d);
    } else introduced.push(d);
  }
  const fixed: Keyed[] = [];
  for (const d of before) {
    const n = left.get(d.key) ?? 0;
    if (n > 0) {
      left.set(d.key, n - 1);
      fixed.push(d);
    }
  }
  return { introduced, fixed, unchanged };
};

/** One entry per (identity, position) across lists. */
const once = (lists: readonly (readonly Keyed[])[]) => {
  const seen = new Map<string, Keyed>();
  for (const list of lists)
    for (const d of list) seen.set(`${d.key}\u0000${d.line}:${d.col}`, d);
  return [...seen.values()];
};

/** Merges per-project deltas: an error seen by several projects counts once. */
export const mergeDeltas = (deltas: readonly Delta[]): Delta => {
  return {
    introduced: once(deltas.map((d) => d.introduced)),
    fixed: once(deltas.map((d) => d.fixed)),
    unchanged: once(deltas.map((d) => d.unchanged)),
  };
};

const firstLine = (message: string) => {
  const line = message.split('\n')[0] ?? '';
  return line.length > 240 ? `${line.slice(0, 240)}...` : line;
};

/** `file:line:col TSnnnn message`, grouped by file, at most `cap` lines of errors. */
export const formatList = (
  root: string,
  list: readonly Keyed[],
  cap: number,
): string[] => {
  const byFile = new Map<string, Keyed[]>();
  for (const d of list) byFile.set(d.file, [...(byFile.get(d.file) ?? []), d]);
  const out: string[] = [];
  let shown = 0;
  for (const [file, ds] of [...byFile].toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const rel = file ? relative(root, file) : '(no file)';
    out.push(`${rel}:`);
    for (const d of ds.toSorted((a, b) => a.line - b.line || a.col - b.col)) {
      if (shown >= cap) break;
      out.push(
        `  ${rel}:${d.line}:${d.col} TS${d.code} ${firstLine(d.message)}`,
      );
      shown++;
    }
    if (shown >= cap) break;
  }
  if (list.length > shown) out.push(`  ... and ${list.length - shown} more`);
  return out;
};

const TSCONFIG = /^tsconfig(\..+)?\.json$/;

export interface Uncovered {
  /** The nearest folder below the root that holds tsconfig files, none of them a listed project. */
  readonly folder: string;
  readonly tsconfigs: readonly string[];
}

/** The file's own project folder, when the project list has no tsconfig of it. */
export const uncovered = (
  config: IdeConfig,
  file: string,
): Uncovered | undefined => {
  if (!TS_FILE.test(file)) return undefined;
  for (
    let d = dirname(file);
    d !== config.root && !relative(config.root, d).startsWith('..');
    d = dirname(d)
  ) {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      names = [];
    }
    const tsconfigs = names.filter((n) => TSCONFIG.test(n)).toSorted();
    if (!tsconfigs.length) continue;
    return config.projects.some((p) => dirname(p.tsconfig) === d)
      ? undefined
      : { folder: d, tsconfigs };
  }
  return undefined;
};

/**
 * The line that says an edited file is not covered by the project list: checked by no listed
 * project, or only through projects that pull it in. Once per session and folder; '' otherwise.
 */
export const coverageNotice = (
  config: IdeConfig,
  session: string,
  file: string,
  checkedBy: readonly string[],
): string => {
  if (!TS_FILE.test(file)) return '';
  const gap = uncovered(config, file);
  if (checkedBy.length && !gap) return '';
  const meta = readMeta(config.cacheDir, session);
  const key = gap?.folder ?? dirname(file);
  if (!meta || meta.uncovered?.includes(key)) return '';
  writeMeta(config.cacheDir, {
    ...meta,
    uncovered: [...(meta.uncovered ?? []), key],
  });
  const rel = relative(config.root, file);
  const own = gap
    ? `${relative(config.root, gap.folder)} has ${gap.tsconfigs.join(', ')}, none of them in the project list`
    : '';
  if (!checkedBy.length) {
    return `aide-ide: ${rel} is in no listed project, so this edit was not checked${own ? ` (${own})` : ''}. Said once for this folder.`;
  }
  return `aide-ide: ${basename(file)} is checked only through ${checkedBy.join(', ')}: ${own}, so files that only its own projects contain (its specs, for one) are not checked. Said once for this folder.`;
};
