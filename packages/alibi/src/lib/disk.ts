import { createHash } from 'node:crypto';
import {
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { hasher, type StatCache } from './envkey';
import { fsParts } from './recording';

export const ABSENT = 'absent';
export const NOT_A_FOLDER = 'not a folder';
export const UNREADABLE = 'unreadable';
export const NOT_A_LINK = 'not a link';

/** What a path read through `node:fs` depends on now, by its read key. */
export type Disk = {
  /** The fact of a read key: content as a hash, a listing, or presence; `ABSENT` is no content's. */
  fact(key: string): string;
  /** The stamps of the files whose bytes were hashed or confirmed, for the store to keep. */
  cache(): StatCache;
};

const sha = (text: string) =>
  `=${createHash('sha256').update(text).digest('hex')}`;

const code = (e: unknown) => (e as { code?: unknown } | null)?.code;

function names(path: string, recursive: boolean): string[] | string {
  try {
    return readdirSync(path, { recursive, encoding: 'utf8' })
      .map((n) => n.split(sep).join('/'))
      .sort();
  } catch (e) {
    return code(e) === 'ENOENT'
      ? ABSENT
      : code(e) === 'ENOTDIR'
        ? NOT_A_FOLDER
        : UNREADABLE;
  }
}

function kindOf(path: string, follow: boolean): string {
  try {
    const s = follow ? statSync(path) : lstatSync(path);
    return s.isSymbolicLink()
      ? 'link'
      : s.isFile()
        ? 'file'
        : s.isDirectory()
          ? 'folder'
          : 'other';
  } catch (e) {
    return code(e) === 'ENOENT' || code(e) === 'ENOTDIR' ? ABSENT : UNREADABLE;
  }
}

const missing = (e: unknown) => code(e) === 'ENOENT' || code(e) === 'ENOTDIR';

function linkText(path: string): string {
  try {
    return `-> ${readlinkSync(path, 'utf8')}`;
  } catch (e) {
    return missing(e) ? ABSENT : code(e) === 'EINVAL' ? NOT_A_LINK : UNREADABLE;
  }
}

/** The kind of thing, its size, its modification time and its mode; for a link the link's own, then its target's. */
function statOf(path: string): string {
  const one = (follow: boolean) => {
    try {
      const s = follow
        ? statSync(path, { bigint: true })
        : lstatSync(path, { bigint: true });
      const kind = s.isSymbolicLink()
        ? 'link'
        : s.isFile()
          ? 'file'
          : s.isDirectory()
            ? 'folder'
            : 'other';
      return `${kind} ${s.size} ${s.mtimeNs} ${s.mode.toString(8)}`;
    } catch (e) {
      return missing(e) ? ABSENT : UNREADABLE;
    }
  };
  const own = one(false);
  return own.startsWith('link ') ? `${own} to ${one(true)}` : own;
}

function realOf(path: string, realRoot: string): string {
  let p: string;
  try {
    p = realpathSync.native(path);
  } catch (e) {
    return missing(e) ? ABSENT : UNREADABLE;
  }
  const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  const rel =
    p === realRoot
      ? '.'
      : p.startsWith(prefix)
        ? p.slice(prefix.length).split(sep).join('/')
        : p;
  return `at ${rel}`;
}

/**
 * The disk under the workspace root as the read keys of a recording see it: `content` the sha256 of the
 * bytes (or why there are none), `listing` the sorted names of a folder's entries, `subtree` the sorted
 * relative paths of everything under it, `contents` those paths with each file's hash, `presence` absent,
 * a file, a folder or other, a link named as one; `stat` the kind, size, modification time and mode (of a
 * link and of its target); `link` the text a link holds, `real` where the path leads
 * with every link followed, relative to the real root inside it and absolute outside. Each file's bytes are
 * hashed once per `Disk`.
 */
export function disk(root: string, cache: Readonly<StatCache> = {}): Disk {
  const base = resolve(root);
  const files = hasher(cache);
  let realRoot: string | undefined;
  const rooted = () => {
    if (realRoot === undefined) {
      try {
        realRoot = realpathSync.native(base);
      } catch {
        realRoot = base;
      }
    }
    return realRoot;
  };
  const at = (path: string) => (path === '.' ? base : join(base, path));
  const take = (key: string): string => {
    const parts = fsParts(key);
    if (parts === undefined) throw new Error(`not a read key: ${key}`);
    const path = at(parts.path);
    switch (parts.kind) {
      case 'content':
        return files.hash(path);
      case 'listing':
      case 'subtree': {
        const got = names(path, parts.kind === 'subtree');
        return typeof got === 'string' ? got : sha(JSON.stringify(got));
      }
      case 'contents': {
        const got = names(path, true);
        if (typeof got === 'string') return got;
        return sha(
          JSON.stringify(
            got.map((n) => {
              const kind = kindOf(join(path, n), false);
              return [n, kind === 'file' ? files.hash(join(path, n)) : kind];
            }),
          ),
        );
      }
      case 'presence': {
        const own = kindOf(path, false);
        return own === 'link' ? `link to ${kindOf(path, true)}` : own;
      }
      case 'stat':
        return statOf(path);
      case 'link':
        return linkText(path);
      case 'real':
        return realOf(path, rooted());
    }
  };
  return {
    fact: take,
    cache: () => files.cache(),
  };
}

/** The facts of the given read keys, taken now. */
export function factsOf(
  root: string,
  keys: Iterable<string>,
  cache?: Readonly<StatCache>,
): Map<string, string> {
  const d = disk(root, cache);
  return new Map([...keys].map((k) => [k, d.fact(k)]));
}
