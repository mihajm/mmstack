import { createHash } from 'node:crypto';
import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { Target } from './tree';

/** What the pipeline answered for one import: its id, or nothing. */
export type Answer = { id: string; external?: boolean } | null;

/** The pipeline's own steps, handed in. */
export type Pipeline = {
  /** The run's resolution: `pluginContainer.resolveId(specifier, absoluteImporter)` of the test environment. */
  ask(specifier: string, importer: string): Promise<Answer>;
  /** vitest's own decision that node, not the pipeline, loads this id. */
  externalized(id: string): boolean | Promise<boolean>;
  /** A file's bytes, or nothing when it cannot be read. */
  read(path: string): Uint8Array | undefined;
  /** The specifiers of a source file the project's walk did not list. */
  specifiers(path: string): readonly string[];
};

/** One kept answer: the pipeline's id, and vitest's externalize decision once it was needed. */
export type KeptAnswer = { id: string; externalized?: boolean } | null;

/** The answers of one decision and what they were made under. */
export type Kept = {
  env: string;
  /** Sorted: the tree's files, the project's and those reached beyond them. */
  files: string[];
  /** The tree's files reached beyond the project's, sorted. */
  reached: string[];
  /** By the importer's key, a newline, the specifier. */
  answers: Record<string, KeptAnswer>;
};

export type Resolution = {
  /** By the importer's key, a newline, the specifier: the key `Project.resolve` takes. */
  targets: Map<string, Target>;
  /**
   * Source files the targets reach that are not among `files`, sorted: outside
   * the project root and inside the workspace root, or a spelling of a path the
   * walk did not list (a disk that folds case). Each is a file of the tree, its
   * own imports resolved here too.
   */
  reached: string[];
  kept: Kept;
  /** How many questions went to the pipeline. */
  asked: number;
  /** The file each pair whose target is an installed package or a file outside the workspace was resolved to. */
  installed: Map<string, string>;
};

export type Input = {
  /** The project's root, a real path. */
  root: string;
  /** The workspace root, a real path. */
  workspace: string;
  /** The environment key the answers are made under. */
  env: string;
  /** The keys of the project's source files. */
  files: readonly string[];
  /** Importer key and specifier. */
  pairs: Iterable<readonly [string, string]>;
  pipeline: Pipeline;
  kept?: Kept;
  /**
   * A kept answer for a bare specifier this holds for stays valid while the environment key stands, whatever
   * files came or went.
   */
  stays?: (specifier: string) => boolean;
  /** The folders beside the kept answers gained or lost a file: only the answers `stays` keeps are reused. */
  moved?: boolean;
};

const SOURCE = /\.[cm]?[jt]sx?$/;
const DECLARATION = /\.d\.[cm]?ts$/;

const keyOf = (root: string, path: string) =>
  relative(root, path).split(sep).join('/');

const sha = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

const within = (dir: string, path: string) =>
  path === dir || path.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

const sortedUnique = (xs: Iterable<string>) => [...new Set(xs)].sort();

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The target of every pair as the run will load it, from the pipeline's
 * answers; the answers kept from the last decision are reused while the
 * environment key and the tree's files are the same, and then only new pairs
 * are asked.
 */
export async function resolveAll(input: Input): Promise<Resolution> {
  const { root, workspace, env, pipeline } = input;
  const kept = input.kept;
  const stays = input.stays;
  const reuse =
    kept !== undefined &&
    kept.env === env &&
    input.moved !== true &&
    same(
      kept.files,
      sortedUnique([
        ...input.files,
        ...kept.reached.filter(
          (k) => pipeline.read(join(root, k)) !== undefined,
        ),
      ]),
    );
  const answers = new Map<string, KeptAnswer>();
  const targets = new Map<string, Target>();
  const listed = new Set(input.files);
  const reached = new Set<string>();
  const named = new Map<string, { name: string; version: string }>();
  const installed = new Map<string, string>();
  let asked = 0;

  const packageOf = (path: string) => {
    const dir = dirname(path);
    let found = named.get(dir);
    if (found === undefined) {
      found = nearestNamed(dir, path, pipeline.read);
      named.set(dir, found);
    }
    return found;
  };

  const externalized = async (pk: string, a: { id: string }) => {
    const have = answers.get(pk);
    if (have?.externalized !== undefined) return have.externalized;
    const is = await pipeline.externalized(a.id);
    answers.set(pk, { id: a.id, externalized: is });
    return is;
  };

  const target = async (pk: string, a: KeptAnswer): Promise<Target> => {
    if (a === null) return { k: 'missing' };
    const id = a.id;
    if (!id.startsWith('/')) {
      if (isBuiltin(id))
        return {
          k: 'package',
          name: id.startsWith('node:') ? id : `node:${id}`,
          key: 'builtin',
          inlined: false,
        };
      return virtual(id);
    }
    const q = id.indexOf('?');
    const path = q < 0 ? id : id.slice(0, q);
    const query = q < 0 ? '' : id.slice(q);
    const bytes = pipeline.read(path);
    if (bytes === undefined) return virtual(id);
    const key = keyOf(root, path);
    if (query !== '' || !SOURCE.test(path) || DECLARATION.test(path))
      return { k: 'other', path: key, query, hash: sha(bytes) };
    if (path.split('/').includes('node_modules')) {
      installed.set(pk, path);
      const { name, version } = packageOf(path);
      return {
        k: 'package',
        name,
        key: `${name}@${version}`,
        inlined: !(await externalized(pk, a)),
      };
    }
    if (!within(workspace, path)) {
      installed.set(pk, path);
      return {
        k: 'package',
        name: key,
        key: `sha256:${sha(bytes)}`,
        inlined: !(await externalized(pk, a)),
      };
    }
    return { k: 'file', path: key };
  };

  let wave = [...input.pairs].map(([from, spec]) => `${from}\n${spec}`);
  while (wave.length > 0) {
    const next: string[] = [];
    await Promise.all(
      sortedUnique(wave)
        .filter((pk) => !answers.has(pk))
        .map(async (pk) => {
          const at = pk.indexOf('\n');
          const from = pk.slice(0, at);
          const spec = pk.slice(at + 1);
          const old =
            kept === undefined
              ? undefined
              : reuse ||
                  (kept.env === env &&
                    stays !== undefined &&
                    isBare(spec) &&
                    stays(spec))
                ? kept.answers[pk]
                : undefined;
          let a: KeptAnswer;
          if (old !== undefined) a = old;
          else {
            asked++;
            let got: Answer;
            try {
              got = await pipeline.ask(spec, join(root, from));
            } catch {
              got = null;
            }
            a = got === null ? null : { id: got.id };
          }
          if (!answers.has(pk)) answers.set(pk, a);
          const t = await target(pk, a);
          targets.set(pk, t);
          if (t.k === 'file' && !listed.has(t.path) && !reached.has(t.path)) {
            reached.add(t.path);
            for (const s of pipeline.specifiers(join(root, t.path)))
              next.push(`${t.path}\n${s}`);
          }
        }),
    );
    wave = next;
  }

  const out = sortedUnique(reached);
  return {
    targets,
    reached: out,
    kept: {
      env,
      files: sortedUnique([...input.files, ...out]),
      reached: out,
      answers: Object.fromEntries(
        [...answers].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      ),
    },
    asked,
    installed,
  };
}

// Another plugin's module: what it holds is that plugin's to say, so nothing that reads it counts as settled.
const virtual = (id: string): Target => ({
  k: 'package',
  name: id,
  key: 'virtual',
  inlined: true,
});

/**
 * Name and version from the nearest `package.json` that has a name, walking
 * up from a file's folder to the folder right under `node_modules`.
 */
function nearestNamed(
  start: string,
  path: string,
  read: Pipeline['read'],
): { name: string; version: string } {
  const parts = path.split('/');
  const at = parts.lastIndexOf('node_modules');
  const first = parts[at + 1] ?? '';
  const scoped = first.startsWith('@');
  const top = parts.slice(0, at + (scoped ? 3 : 2)).join('/');
  for (let dir = start; within(top, dir); dir = dirname(dir)) {
    const bytes = read(join(dir, 'package.json'));
    let json: unknown;
    try {
      json = bytes && JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      json = undefined;
    }
    if (json !== null && typeof json === 'object') {
      const { name, version } = json as Record<string, unknown>;
      if (typeof name === 'string' && name !== '')
        return { name, version: typeof version === 'string' ? version : '' };
    }
    if (dir === top) break;
  }
  return {
    name: scoped ? `${first}/${parts[at + 2] ?? ''}` : first,
    version: '',
  };
}

export const RELATIVE = /^\.\.?(\/|$)/;

const isBare = (specifier: string) =>
  !RELATIVE.test(specifier) && !isAbsolute(specifier);
