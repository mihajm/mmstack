// What the facts were extracted from, cheap to recheck on every call: the own sources, every folder that
// may hold own source, the tsconfig files (with what they extend), and the git HEAD. A difference names
// what changed, so the store can tell an edit (incremental refresh) from a config change (full).
import { readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { dirPredicate, ownPredicate, type Scope } from './paths.ts';

export interface Fingerprint {
  /** Absolute file path -> `mtimeMs:size`, or `missing`. Own sources only. */
  readonly files: Readonly<Record<string, string>>;
  /** Absolute tsconfig path (entries and what they extend) -> `mtimeMs:size`, or `missing`. */
  readonly configs: Readonly<Record<string, string>>;
  /**
   * Absolute folder path -> its mtime and the names of the source-like files directly in it. Every
   * folder that may hold own source is here, with or without sources in it.
   */
  readonly dirs: Readonly<
    Record<string, { readonly mtime: number; readonly names: string }>
  >;
  /** `ref@commit`, a bare commit when detached, or null outside git. */
  readonly head: string | null;
}

const statOf = (path: string): string => {
  const s = statSync(path, { throwIfNoEntry: false });
  return s ? `${s.mtimeMs}:${s.size}` : 'missing';
};

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};

/** A tsconfig's `extends`, read leniently: comments and trailing commas are allowed in tsconfig. */
const extendsOf = (text: string): string[] => {
  const json = text
    .replace(
      /("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
      (_, str: string | undefined) => str ?? '',
    )
    .replace(/,(\s*[}\]])/g, '$1');
  try {
    const ext = (JSON.parse(json) as { extends?: unknown }).extends;
    const list =
      typeof ext === 'string' ? [ext] : Array.isArray(ext) ? ext : [];
    return list.filter((e): e is string => typeof e === 'string');
  } catch {
    return [];
  }
};

/** The tsconfig files a project reads: each entry and, transitively, what it extends. */
export const configFiles = (tsconfigs: readonly string[]): string[] => {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readText(file);
    if (text === undefined) return;
    for (const ext of extendsOf(text)) {
      const dir = dirname(file);
      if (ext.startsWith('.') || isAbsolute(ext)) {
        const target = resolve(dir, ext);
        visit(target.endsWith('.json') ? target : `${target}.json`);
        continue;
      }
      // A package: look for it in node_modules folders upward.
      for (let d = dir; ; d = dirname(d)) {
        const candidate = join(d, 'node_modules', ext);
        const target = candidate.endsWith('.json')
          ? candidate
          : join(candidate, 'tsconfig.json');
        if (statSync(target, { throwIfNoEntry: false })) {
          visit(target);
          break;
        }
        if (dirname(d) === d) break;
      }
    }
  };
  for (const t of tsconfigs) visit(t);
  return [...seen].toSorted();
};

/** Reads HEAD without running git: `.git` may be a folder or, in a worktree, a `gitdir:` file. */
export const gitHead = (root: string): string | null => {
  for (let d = root; ; d = dirname(d)) {
    const dotGit = join(d, '.git');
    const s = statSync(dotGit, { throwIfNoEntry: false });
    if (s) {
      const gitDir = s.isDirectory()
        ? dotGit
        : resolve(
            d,
            (readText(dotGit) ?? '').replace(/^gitdir:\s*/, '').trim(),
          );
      return headOf(gitDir);
    }
    if (dirname(d) === d) return null;
  }
};

const headOf = (gitDir: string): string | null => {
  const head = readText(join(gitDir, 'HEAD'))?.trim();
  if (!head) return null;
  if (!head.startsWith('ref:')) return head;
  const ref = head.slice(4).trim();
  const common = readText(join(gitDir, 'commondir'))?.trim();
  const dirs = common ? [gitDir, resolve(gitDir, common)] : [gitDir];
  for (const dir of dirs) {
    const loose = readText(join(dir, ref))?.trim();
    if (loose) return `${ref}@${loose}`;
  }
  for (const dir of dirs) {
    const packed = readText(join(dir, 'packed-refs'))
      ?.split('\n')
      .find((line) => line.endsWith(` ${ref}`));
    if (packed) return `${ref}@${packed.split(' ')[0]}`;
  }
  return `${ref}@unborn`;
};

/** File names TypeScript may read as source. Tool caches (json, logs, maps) are never among them. */
const SOURCE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;

const lister = (scope: Scope) => {
  const own = ownPredicate(scope);
  const keep = dirPredicate(scope);
  /** The source-like own files directly in a folder, and the subfolders that may hold own source. */
  const list = (dir: string) => {
    const names: string[] = [];
    const subdirs: string[] = [];
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // gone, or not readable: no names
    }
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (keep(path)) subdirs.push(path);
      } else if (e.isFile() && SOURCE.test(e.name) && own(path))
        names.push(e.name);
    }
    return { names: names.toSorted().join('/'), subdirs };
  };
  return list;
};

/**
 * Lists every folder that may hold own source. Taken before the programs open, so that a source added
 * while the extraction runs shows as a change on the next call.
 */
export const watchDirs = (
  root: string,
  exclude: readonly string[],
): Fingerprint['dirs'] => {
  // Build output folders are not pruned here (the programs are not open yet); dist and out-tsc are
  // pruned by name. A file written into another build folder costs one refresh that re-reads nothing.
  const scope = { root, exclude, outDirs: [] };
  const dirs: Record<string, { mtime: number; names: string }> = {};
  const list = lister(scope);
  const stack = [scope.root];
  while (stack.length) {
    const dir = stack.pop() ?? scope.root;
    // The mtime is read before the listing, so an entry added in between shows as a change.
    const mtime = statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? -1;
    const { names, subdirs } = list(dir);
    dirs[dir] = { mtime, names };
    stack.push(...subdirs);
  }
  return dirs;
};

export const fingerprint = (
  scope: Pick<Scope, 'root' | 'exclude'>,
  sources: readonly string[],
  tsconfigs: readonly string[],
  dirs: Fingerprint['dirs'] = watchDirs(scope.root, scope.exclude),
): Fingerprint => {
  const configs: Record<string, string> = {};
  for (const f of configFiles(tsconfigs)) configs[f] = statOf(f);
  const files: Record<string, string> = {};
  for (const s of sources)
    files[join(scope.root, s)] = statOf(join(scope.root, s));
  return { files, configs, dirs, head: gitHead(scope.root) };
};

/** What changed since a fingerprint was taken. */
export interface Difference {
  /** Human-readable: the first change found. */
  readonly reason: string;
  readonly head: boolean;
  /** Changed tsconfig files: these need a full extraction. */
  readonly configs: readonly string[];
  /** Own sources (absolute) whose stat differs or that are gone. */
  readonly files: readonly string[];
  /** Folders that gained or lost a source-like file, or a subfolder holding one. */
  readonly dirs: readonly string[];
}

/** True when a folder new since the fingerprint holds a source-like own file, at any depth. */
const holdsSource = (list: ReturnType<typeof lister>, dir: string): boolean => {
  const { names, subdirs } = list(dir);
  return names !== '' || subdirs.some((d) => holdsSource(list, d));
};

/** Rechecks a fingerprint: stats only, plus a listing of each folder whose mtime moved. */
export const recheck = (
  root: string,
  exclude: readonly string[],
  then: Fingerprint,
) => {
  const configs = Object.keys(then.configs).filter(
    (f) => statOf(f) !== then.configs[f],
  );
  const files = Object.keys(then.files).filter(
    (f) => statOf(f) !== then.files[f],
  );
  const list = lister({ root, exclude, outDirs: [] });
  const dirs: string[] = [];
  for (const [dir, was] of Object.entries(then.dirs)) {
    const mtime = statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? -1;
    if (mtime === was.mtime) continue;
    const { names, subdirs } = list(dir);
    const grew = subdirs.some((d) => !(d in then.dirs) && holdsSource(list, d));
    if (names !== was.names || grew) dirs.push(dir);
  }
  const head = gitHead(root) !== then.head;
  const reason =
    (configs[0] && `${configs[0]} changed`) ??
    (files[0] && `${files[0]} changed`) ??
    (dirs[0] && `a source was added to or removed from ${dirs[0]}`) ??
    (head ? `git HEAD moved (${then.head} -> ${gitHead(root)})` : undefined);
  return reason
    ? ({ reason, head, configs, files, dirs } satisfies Difference)
    : undefined;
};
