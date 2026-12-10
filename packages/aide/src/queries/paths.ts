// What counts as a project's own source, and how a file is named as a part. Derived from paths and the
// project's config only: no repo-specific knowledge.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Folder names that are never own source, at any depth: dependencies and build output. */
const ALWAYS_EXCLUDED = new Set([
  'node_modules',
  'dist',
  'out-tsc',
  '.angular',
  '.nx',
  'coverage',
]);
const WORKTREES = '/.claude/worktrees/';

/** Files that mark the root of a library: the folder a part is named after. */
export const LIB_MARKERS = ['package.json', 'project.json', 'ng-package.json'];

const escape = (c: string) => (/[.+^${}()|\\]/.test(c) ? `\\${c}` : c);

/** A glob over `/`-separated paths: `**` any folders, `*` within one segment, `?` one character. */
export const globToRegExp = (glob: string): RegExp => {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
    if (c === '*' && glob.charAt(i + 1) === '*') {
      const slash = glob.charAt(i + 2) === '/';
      out += slash ? '(?:[^/]*/)*' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (c === '[' && glob.includes(']', i)) {
      const end = glob.indexOf(']', i);
      out += `[${glob.slice(i + 1, end).replace(/^!/, '^')}]`;
      i = end;
    } else out += escape(c);
  }
  return new RegExp(`^${out}(?:/.*)?$`);
};

/**
 * Exclude rules in order, gitignore style: a path is excluded when the last rule that matches it is a
 * plain one; a rule starting with `!` takes a path back in.
 */
export const excluder = (globs: readonly string[]) => {
  const rules = globs.map((g) => ({
    keep: g.startsWith('!'),
    re: globToRegExp(g.replace(/^!/, '').replace(/^\.\//, '')),
  }));
  return (relPath: string): boolean => {
    let excluded = false;
    for (const r of rules) if (r.re.test(relPath)) excluded = !r.keep;
    return excluded;
  };
};

const lower = (p: string) => p.toLowerCase();

export interface Scope {
  /** Absolute project root, without a trailing slash. */
  readonly root: string;
  /** Extra folder names to treat as build output (from the tsconfigs' outDir). */
  readonly outDirs: readonly string[];
  readonly exclude: readonly string[];
}

/** Path relative to the root when the file is under it, else undefined. Case-insensitive on the root. */
export const relativeTo = (root: string, path: string): string | undefined => {
  const prefix = `${lower(root)}/`;
  return lower(path).startsWith(prefix) ? path.slice(prefix.length) : undefined;
};

/** True when a file is the project's own source: under the root and not excluded. */
export const ownPredicate = (scope: Scope) => {
  const excluded = excluder(scope.exclude);
  const outDirs = scope.outDirs.map(lower);
  return (path: string): boolean => {
    const rel = relativeTo(scope.root, path);
    if (rel === undefined) return false;
    if (`/${lower(rel)}`.includes(WORKTREES)) return false;
    const segments = rel.split('/');
    if (segments.slice(0, -1).some((s) => ALWAYS_EXCLUDED.has(s))) return false;
    const relLower = lower(rel);
    if (
      outDirs.some((d) => d && (relLower === d || relLower.startsWith(`${d}/`)))
    )
      return false;
    return !excluded(rel);
  };
};

/** The literal folder prefix of a glob: `libs/builders/` for `!libs/builders/**`. */
const literalPrefix = (glob: string) => {
  const at = glob.search(/[*?[]/);
  return at < 0 ? glob : glob.slice(0, glob.lastIndexOf('/', at) + 1);
};

/**
 * True when a folder may hold own source, so the freshness check watches it. Prunes what can never
 * hold own source: dependencies, build output, `.git`, worktrees, and excluded folders (unless a `!`
 * rule takes something under them back in).
 */
export const dirPredicate = (scope: Scope) => {
  const excluded = excluder(scope.exclude);
  const outDirs = scope.outDirs.map(lower);
  const kept = scope.exclude
    .filter((g) => g.startsWith('!'))
    .map((g) => literalPrefix(g.slice(1).replace(/^\.\//, '')));
  return (path: string): boolean => {
    if (lower(path) === lower(scope.root)) return true;
    const rel = relativeTo(scope.root, path);
    if (rel === undefined) return false;
    if (`/${lower(rel)}/`.includes(WORKTREES)) return false;
    if (rel.split('/').some((s) => ALWAYS_EXCLUDED.has(s) || s === '.git'))
      return false;
    const relLower = lower(rel);
    if (
      outDirs.some((d) => d && (relLower === d || relLower.startsWith(`${d}/`)))
    )
      return false;
    if (!excluded(`${rel}/__aide_probe__.ts`)) return true;
    return kept.some((k) => k.startsWith(`${rel}/`));
  };
};

/**
 * Names the part a file belongs to: `<library>:<first folder under the library's source root>`, where
 * the library is the nearest folder (up to the project root) holding a package or project manifest,
 * named by its path from the root, and the source root is its `src/lib` or `src` folder. A file directly
 * in the source root is `(entry)`. When no folder holds a manifest, the library is the project itself.
 */
export const partNamer = (root: string, projectName: string) => {
  const libOfDir = new Map<string, string>();
  const libRoot = (dir: string): string => {
    const known = libOfDir.get(dir);
    if (known !== undefined) return known;
    const found =
      dir.length <= root.length ||
      LIB_MARKERS.some((m) => existsSync(join(dir, m)))
        ? dir
        : libRoot(dirname(dir));
    libOfDir.set(dir, found);
    return found;
  };
  return (relPath: string): string => {
    const lib = libRoot(dirname(join(root, relPath)));
    const libRel = lib.length > root.length ? lib.slice(root.length + 1) : '';
    const inLib = (libRel ? relPath.slice(libRel.length + 1) : relPath).split(
      '/',
    );
    let rest = inLib;
    if (rest[0] === 'src')
      rest =
        rest[1] === 'lib' && rest.length > 2 ? rest.slice(2) : rest.slice(1);
    const folder = rest.length > 1 ? rest[0] : '(entry)';
    return `${libRel || projectName}:${folder}`;
  };
};
