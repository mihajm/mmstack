// What moved between a base and the main branch's tip, and which of it touches a footprint.
import { readOk } from './git.ts';
import { footprint } from './match.ts';

export interface Change {
  /** Git's status letter with score (M, A, D, R100, C075, T). */
  readonly status: string;
  readonly path: string;
  /** The old path of a rename or copy. */
  readonly from?: string;
}

export interface Commit {
  readonly hash: string;
  readonly short: string;
  readonly date: string;
  readonly subject: string;
  readonly changes: readonly Change[];
}

export interface Touch extends Commit {
  /** The changes whose path (or old path) lies in the footprint. */
  readonly matched: readonly Change[];
}

export interface Range {
  /** Every commit in base..tip, newest first (merge commits included, with no changes of their own). */
  readonly commits: readonly Commit[];
  /** The commits with at least one change in the footprint; every commit when the footprint is empty. */
  readonly touching: readonly Touch[];
  readonly emptyFootprint: boolean;
}

/** One commit's short hash, date (committer, YYYY-MM-DD) and subject. */
export const describeCommit = (
  root: string,
  hash: string,
): { short: string; date: string; subject: string } => {
  const out = readOk(root, [
    'log',
    '-1',
    '--no-walk',
    '--format=%h%x1f%cs%x1f%s',
    hash,
    '--',
  ]);
  const [short = '', date = '', subject = ''] = out
    .replace(/\n$/, '')
    .split('\x1f');
  return { short, date, subject };
};

/**
 * Parses `git log -z --format=%x1e<fields> --name-status`: records start with \x1e, the header ends
 * with \0, then \n and NUL-separated tokens (status, path, and a second path for R/C).
 */
const parseLog = (out: string): Commit[] => {
  const commits: Commit[] = [];
  for (const chunk of out.split('\x1e')) {
    if (!chunk) continue;
    const headerEnd = chunk.indexOf('\0');
    const header = headerEnd < 0 ? chunk : chunk.slice(0, headerEnd);
    const [hash = '', short = '', date = '', subject = ''] =
      header.split('\x1f');
    const tokens = (headerEnd < 0 ? '' : chunk.slice(headerEnd + 1))
      .replace(/^\n/, '')
      .split('\0')
      .filter((t, i, all) => t !== '' || i < all.length - 1);
    const changes: Change[] = [];
    for (let i = 0; i < tokens.length;) {
      const status = (tokens[i++] ?? '').trim();
      if (!status) continue;
      if (status.startsWith('R') || status.startsWith('C')) {
        const from = tokens[i++] ?? '';
        changes.push({ status, path: tokens[i++] ?? '', from });
      } else changes.push({ status, path: tokens[i++] ?? '' });
    }
    commits.push({ hash, short, date, subject, changes });
  }
  return commits;
};

/** The commits in base..tip with their changed files (renames detected). */
export const commitsBetween = (
  root: string,
  base: string,
  tip: string,
): Commit[] =>
  parseLog(
    readOk(root, [
      'log',
      '-z',
      '--format=%x1e%H%x1f%h%x1f%cs%x1f%s',
      '--name-status',
      '-M',
      '--no-ext-diff',
      '--no-textconv',
      `${base}..${tip}`,
      '--',
    ]),
  );

export const rangeOf = (
  root: string,
  base: string,
  tip: string,
  paths: readonly string[],
): Range => {
  const commits = commitsBetween(root, base, tip);
  const inside = footprint(paths);
  const emptyFootprint = !paths.some((p) => p.trim() !== '');
  const touching: Touch[] = [];
  for (const c of commits) {
    const matched = emptyFootprint
      ? c.changes
      : c.changes.filter(
          (ch) => inside(ch.path) || (ch.from !== undefined && inside(ch.from)),
        );
    if (emptyFootprint || matched.length) touching.push({ ...c, matched });
  }
  return { commits, touching, emptyFootprint };
};

const changeLine = (ch: Change) =>
  ch.from === undefined
    ? `    ${ch.status} ${ch.path}`
    : `    ${ch.status} ${ch.from} -> ${ch.path}`;

/** The touching commits as text, each with its matching files. */
export const renderTouching = (range: Range): string =>
  range.touching
    .map((t) =>
      [
        `  ${t.short} ${t.date} ${t.subject}`,
        ...t.matched.map(changeLine),
      ].join('\n'),
    )
    .join('\n');
