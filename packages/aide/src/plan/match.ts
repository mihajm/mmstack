// Names and footprints. A plan name is one ref segment; a footprint is a list of paths or globs
// matched against repository-relative file paths.
import { Refusal } from './git.ts';

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Refuses a plan name that is not one plain ref segment. */
export const checkName = (name: unknown): string => {
  if (typeof name !== 'string' || name === '')
    throw new Refusal('aide-plan: a plan needs a name');
  if (name.includes('/'))
    throw new Refusal(`aide-plan: plan name "${name}" contains a slash`);
  if (/\s/.test(name))
    throw new Refusal(`aide-plan: plan name "${name}" contains a space`);
  if (name.includes('..'))
    throw new Refusal(`aide-plan: plan name "${name}" contains ".."`);
  if (
    !NAME.test(name) ||
    name.endsWith('.lock') ||
    name.endsWith('.') ||
    name.length > 100
  ) {
    throw new Refusal(
      `aide-plan: plan name "${name}" must start with a letter or digit and use only letters, digits, ".", "_" and "-"`,
    );
  }
  return name;
};

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** Refuses a branch name git would refuse, or one that could read as an option. */
export const checkBranch = (branch: string): string => {
  const bad =
    !BRANCH.test(branch) ||
    branch.includes('..') ||
    branch.includes('//') ||
    branch.endsWith('/') ||
    branch.endsWith('.lock') ||
    branch.endsWith('.') ||
    branch.split('/').some((s) => s.startsWith('.'));
  if (bad)
    throw new Refusal(`aide-plan: "${branch}" is not a usable branch name`);
  return branch;
};

/** Refuses a revision that is empty or could read as a git option. */
export const checkRev = (rev: string, what: string): string => {
  if (rev === '' || rev.startsWith('-') || /\s/.test(rev)) {
    throw new Refusal(`aide-plan: "${rev}" is not a usable ${what}`);
  }
  return rev;
};

const escape = (c: string) => (/[\\^$.|+(){}]/.test(c) ? `\\${c}` : c);

/**
 * A footprint entry as an anchored regular expression. `**` crosses folders, `*` and `?` stay in one
 * segment, `[...]` is a class; whatever the entry matches, it also matches everything under it (as a
 * git pathspec does), so `libs/table` and `libs/table/**` are the same footprint.
 */
export const globRegex = (pattern: string): RegExp => {
  const p = pattern
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  let out = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i] ?? '';
    if (c === '*' && p[i + 1] === '*') {
      const slashAfter = p[i + 2] === '/';
      const atStart = i === 0 || p[i - 1] === '/';
      if (atStart && slashAfter) {
        out += '(?:.*/)?';
        i += 2;
      } else {
        out += '.*';
        i += 1;
      }
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (c === '[') {
      const end = p.indexOf(']', i + 2);
      if (end < 0) out += '\\[';
      else {
        const body = p
          .slice(i + 1, end)
          .replace(/^!/, '^')
          .replace(/\\/g, '\\\\');
        out += `[${body}]`;
        i = end;
      }
    } else out += escape(c);
  }
  // `a/**` leaves `a/.*`; the trailing group below already covers everything under `a`.
  out = out.replace(/\/\.\*$/, '');
  return new RegExp(`^${out}(?:/.*)?$`);
};

/** A matcher over the whole footprint; an empty footprint matches nothing. */
export const footprint = (
  patterns: readonly string[],
): ((file: string) => boolean) => {
  const res = patterns.filter((p) => p.trim() !== '').map(globRegex);
  return (file) => res.some((r) => r.test(file));
};
