import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import {
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  resolve as resolvePath,
  sep,
} from 'node:path';
import { createFilter } from 'vite';
import {
  RELATIVE,
  extendsOf,
  keyOf,
  listed,
  listing,
  namedFiles,
  plain,
  readJsonc,
  realPath as real,
  relativeOnly,
  resolveAll,
  serialize,
  specifiers,
  summarized,
  tree,
  type Answer,
  type Context,
  type EnvKey,
  type FileSummary,
  type Folder,
  type Hazard,
  type Inside,
  type KeyBlock,
  type Kept,
  type Pipeline,
  type Resolved,
  type SourceMap,
  type Store,
  type Summaries,
  type Summarizing,
  type Tree,
} from '@mmstack/alibi/addon';
import {
  EXECUTORS,
  angularFile,
  angularFolder,
  builderTarget,
  builderVersions,
  layoutOf,
  projectFolder,
  readText,
  type BuilderTarget,
  type Layout,
  type Read,
} from './builder';
import { BUILT_FACTS, sourceFiles } from './bundled';

const sha = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex');

const isObject = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x);

/** Config fields that only choose spec files under the builder: it hands vitest its own list. */
export const BUILDER_CHOOSING: readonly string[] = ['include', 'exclude'];

/** Builder options that only choose which spec files and tests run, or whether the run watches. */
export const CHOOSING_OPTIONS: readonly string[] = [
  'include',
  'exclude',
  'filter',
  'watch',
  'listTests',
];

/**
 * Builder options that only say how results are reported: the reporters and the file the first writes to, the
 * build's progress and its summary in the console, and the reporters and colors of a coverage report.
 */
export const REPORTING_OPTIONS: readonly string[] = [
  'reporters',
  'outputFile',
  'progress',
  'quiet',
  'coverageReporters',
  'coverageWatermarks',
];

/** The builder's options as key parts: every option but those that only choose what runs or say how it is reported. */
export function keptOptions(
  options: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out = { ...options };
  for (const k of [...CHOOSING_OPTIONS, ...REPORTING_OPTIONS]) delete out[k];
  return out;
}

/** A tsconfig's `paths`, as the bundler reads them through `extends`, and the folder their targets are taken from. */
export type TsPaths = { base: string; paths: Record<string, string[]> };

/** How a bundled build finds files: the disk, as the bundler's resolution reads it. */
export type Disk = {
  isFile(path: string): boolean;
  isDir(path: string): boolean;
  /** A file's text, or nothing. */
  text(path: string): string | undefined;
  /** The path the bundler names a file by: its real path. */
  real(path: string): string;
};

/** The bundler's resolve extensions, in its order, and its rewrite of a written extension, as the Angular builder sets them. */
export const BUNDLED_EXTENSIONS: readonly string[] = [
  '.ts',
  '.tsx',
  '.mjs',
  '.js',
  '.cjs',
];
const REWRITTEN: Record<string, readonly string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.ts', '.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};
const MAIN_FIELDS = ['es2020', 'es2015', 'browser', 'module', 'main'];

const isObj = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x);

const extOf = (path: string) => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot);
};

/**
 * A path as the bundler loads it: the file itself, the path with each resolve extension, a `.js` that names
 * a `.ts`, then a folder: its `package.json` main fields, then its `index`.
 */
export function bundledFile(
  path: string,
  disk: Disk,
  depth = 0,
): string | undefined {
  if (disk.isFile(path)) return path;
  for (const e of BUNDLED_EXTENSIONS)
    if (disk.isFile(`${path}${e}`)) return `${path}${e}`;
  const ext = extOf(path);
  for (const e of REWRITTEN[ext] ?? []) {
    const p = `${path.slice(0, -ext.length)}${e}`;
    if (disk.isFile(p)) return p;
  }
  if (!disk.isDir(path)) return undefined;
  const text = disk.text(join(path, 'package.json'));
  const pkg = text === undefined ? undefined : readJsonc(text);
  if (isObj(pkg) && depth < 8)
    for (const field of MAIN_FIELDS) {
      const main = pkg[field];
      if (typeof main !== 'string' || main === '') continue;
      const found = bundledFile(join(path, main), disk, depth + 1);
      if (found !== undefined) return found;
    }
  for (const e of BUNDLED_EXTENSIONS)
    if (disk.isFile(join(path, `index${e}`))) return join(path, `index${e}`);
  return undefined;
}

/**
 * The `paths` a tsconfig ends with through its `extends` chain: the last config in the chain that sets them,
 * from its `baseUrl` when one is set, else from that config's folder. `undefined` when some file of the chain
 * cannot be read, or the chain names a package.
 */
export function tsconfigPaths(
  file: string,
  text: (path: string) => string | undefined,
): TsPaths | undefined {
  type Found = { paths?: { from: string; value: unknown }; baseUrl?: string };
  const load = (at: string, seen: Set<string>): Found | undefined => {
    if (seen.has(at)) return undefined;
    seen.add(at);
    const body = text(at);
    const json = body === undefined ? undefined : readJsonc(body);
    const links = body === undefined ? null : extendsOf(body);
    if (!isObj(json) || links === null) return undefined;
    let found: Found = {};
    for (const link of links) {
      if (!RELATIVE.test(link) && !isAbsolute(link)) return undefined;
      const target = resolvePath(dirname(at), link);
      const next =
        load(target, seen) ??
        (target.endsWith('.json') ? undefined : load(`${target}.json`, seen));
      if (next === undefined) return undefined;
      found = {
        ...found,
        ...(next.paths ? { paths: next.paths } : {}),
        ...(next.baseUrl !== undefined ? { baseUrl: next.baseUrl } : {}),
      };
    }
    const options = isObj(json['compilerOptions'])
      ? json['compilerOptions']
      : {};
    if (options['paths'] !== undefined)
      found.paths = { from: dirname(at), value: options['paths'] };
    if (typeof options['baseUrl'] === 'string')
      found.baseUrl = resolvePath(dirname(at), options['baseUrl']);
    return found;
  };
  const found = load(resolvePath(file), new Set());
  if (found === undefined) return undefined;
  const paths: Record<string, string[]> = {};
  const value = found.paths?.value;
  if (isObj(value))
    for (const [k, v] of Object.entries(value))
      if (Array.isArray(v)) paths[k] = v.filter((x) => typeof x === 'string');
  return { base: found.baseUrl ?? found.paths?.from ?? dirname(file), paths };
}

/** The candidates a tsconfig's `paths` give a bare specifier: the exact key, else the longest `prefix*suffix` that matches. */
export function pathTargets(spec: string, p: TsPaths): string[] | undefined {
  const exact = p.paths[spec];
  if (exact !== undefined) return exact.map((t) => resolve(p.base, t));
  let best: { key: string; star: string } | undefined;
  for (const key of Object.keys(p.paths)) {
    const at = key.indexOf('*');
    if (at < 0) continue;
    const head = key.slice(0, at);
    const tail = key.slice(at + 1);
    if (
      spec.length >= head.length + tail.length &&
      spec.startsWith(head) &&
      spec.endsWith(tail) &&
      (best === undefined || head.length > best.key.indexOf('*'))
    )
      best = { key, star: spec.slice(head.length, spec.length - tail.length) };
  }
  if (best === undefined) return undefined;
  const star = best.star;
  return (p.paths[best.key] ?? []).map((t) =>
    resolve(p.base, t.replace('*', star)),
  );
}

/**
 * The run's resolution as a bundler with these `paths` makes it: a relative or absolute specifier is a file
 * the bundler finds on disk, a bare one that `paths` maps is the first target found; anything else, a query
 * included, is answered by `base`.
 */
export function bundledPipeline(
  base: Pipeline,
  paths: TsPaths | undefined,
  disk: Disk,
): Pipeline {
  const found = (path: string): Answer => {
    const hit = bundledFile(path, disk);
    return hit === undefined ? null : { id: disk.real(hit) };
  };
  return {
    ...base,
    ask: async (specifier, importer) => {
      if (specifier.includes('?')) return base.ask(specifier, importer);
      if (RELATIVE.test(specifier))
        return found(resolve(dirname(importer), specifier));
      if (isAbsolute(specifier)) return found(specifier);
      const targets = paths && pathTargets(specifier, paths);
      for (const t of targets ?? []) {
        const hit = found(t);
        if (hit !== null) return hit;
      }
      return base.ask(specifier, importer);
    },
  };
}

/** A project under the Angular builder, as its files place it: its folder, the builder's spec files, its target. */
export type Placed = {
  workspace: string;
  folder: string;
  /** Absolute paths, as the builder hands them to vitest. */
  specs: string[];
  target: BuilderTarget;
  paths: TsPaths;
};

const stat = (path: string) => {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
};

let BUNDLER_DISK: Disk | undefined;
const bundlerDisk = (): Disk =>
  (BUNDLER_DISK ??= {
    isFile: (path) => stat(path)?.isFile() ?? false,
    isDir: (path) => stat(path)?.isDirectory() ?? false,
    text: readText,
    real,
  });

/** The `package.json` nearest above a file, inside the workspace. */
function nearestPackage(
  file: string,
  workspace: string,
  read: Read,
): string | undefined {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const r = relative(workspace, dir);
    if (r.startsWith('..') || isAbsolute(r)) return undefined;
    const path = join(dir, 'package.json');
    if (read(path) !== undefined) return path;
    if (r === '') return undefined;
  }
}

const declaresSideEffects = (text: string | undefined) => {
  try {
    const got: unknown = JSON.parse(text ?? '');
    return got !== null && typeof got === 'object' && 'sideEffects' in got;
  } catch {
    return true;
  }
};

const declaresNone = (text: string | undefined) => {
  try {
    const got: unknown = JSON.parse(text ?? '');
    return isObject(got) && got['sideEffects'] === false;
  } catch {
    return false;
  }
};

/** A file the spec files reach whose package does not declare `"sideEffects": false`, with its nearest `package.json`. */
export type Untrusted = { file: string; package: string | undefined };

/**
 * The `package.json` files that speak for an installed file: the nearest above it (esbuild's) and the one of
 * its package's folder under `node_modules` (vite's), when there are.
 */
function installedPackages(file: string, read: Read): string[] {
  const parts = file.split('/');
  const at = parts.lastIndexOf('node_modules');
  const top = parts
    .slice(0, at + ((parts[at + 1] ?? '').startsWith('@') ? 3 : 2))
    .join('/');
  const found: string[] = [];
  for (let dir = dirname(file); dir.length >= top.length; dir = dirname(dir)) {
    const path = join(dir, 'package.json');
    if (read(path) === undefined) continue;
    if (found.length === 0 || dir === top) found.push(path);
  }
  return found;
}

const SPECIAL = new Set('\\^$.+|()[]{}');

/** A `sideEffects` pattern as esbuild reads it: joined to the package's folder, with `*`, `?` and `**` only. */
function esbuildPattern(dir: string, pattern: string): RegExp {
  const glob = posix
    .join(dir, pattern.includes('/') ? pattern : `**/${pattern}`)
    .replace(/(.)\/+$/, '$1');
  let re = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (SPECIAL.has(c)) re += `\\${c}`;
    else if (c === '?') re += '[^/]';
    else if (c !== '*') re += c;
    else if (
      glob[i + 1] === '*' &&
      (i + 2 === glob.length || glob[i + 2] === '/') &&
      (i === 0 || glob[i - 1] === '/')
    ) {
      re += '(?:[^/]*(?:/|$))*';
      i += 2;
    } else re += '[^/]*';
  }
  return new RegExp(`${re}$`);
}

/**
 * Whether an installed file is one its package's `sideEffects` array names, as esbuild or vite takes it: a
 * pattern with no `/` matches at any depth; vite's filter is its own, esbuild's knows no braces or classes and
 * joins every pattern to the package's folder.
 */
export function namedBy(
  patterns: readonly string[],
  dir: string,
  file: string,
): boolean {
  if (patterns.length === 0) return false;
  if (patterns.some((p) => esbuildPattern(dir, p).test(file))) return true;
  const vite = createFilter(
    patterns.map((p) => (p.includes('/') ? p : `**/${p}`)),
    null,
    { resolve: dir },
  );
  return vite(file);
}

/** An installed file reached: untrusted unless each `package.json` that speaks for it declares `false`, or an array that does not name it. */
function installedUntrusted(
  file: string,
  read: Read,
  fields: Map<string, unknown>,
): Untrusted | undefined {
  const pkgs = installedPackages(file, read);
  if (pkgs.length === 0) return { file, package: undefined };
  for (const pkg of pkgs) {
    if (!fields.has(pkg)) {
      let field: unknown;
      try {
        const got: unknown = JSON.parse(read(pkg) ?? '');
        field = isObject(got) ? got['sideEffects'] : undefined;
      } catch {
        field = undefined;
      }
      fields.set(pkg, field);
    }
    const field = fields.get(pkg);
    const free =
      field === false ||
      (Array.isArray(field) &&
        field.every((p) => typeof p === 'string') &&
        !namedBy(field, dirname(pkg), file));
    if (!free) return { file, package: pkg };
  }
  return undefined;
}

const isInstalled = (file: string) => file.split('/').includes('node_modules');

/**
 * The first file the spec and setup files of the tree reach, in path order, whose package does not declare
 * `"sideEffects"` as `false`, then the first package they import that does not; none when every one does. A
 * file of the workspace answers to its nearest `package.json` there. An installed package answers for the file
 * an import of it resolves to, and its own imports are not followed: `false`, or an array none of whose
 * patterns names that file. A file outside the workspace under no installed package is untrusted. Its
 * package's word is what lets the build hold or drop its modules, and order those that do not import one
 * another, with no change a test sees.
 */
export function untrustedOf(
  t: Tree,
  root: string,
  workspace: string,
  read: Read = readText,
): Untrusted | undefined {
  const byDir = new Map<string, string | undefined>();
  const declares = new Map<string, boolean>();
  const fields = new Map<string, unknown>();
  const roots = [...t.p.setup, ...t.p.specs];
  for (const key of [...t.reaches(roots)].sort()) {
    const file = join(root, key.split('?')[0]!);
    if (isInstalled(file)) {
      const found = installedUntrusted(file, read, fields);
      if (found !== undefined) return found;
      continue;
    }
    const dir = dirname(file);
    if (!byDir.has(dir)) byDir.set(dir, nearestPackage(file, workspace, read));
    const pkg = byDir.get(dir);
    if (pkg === undefined) return { file, package: undefined };
    if (!declares.has(pkg)) declares.set(pkg, declaresNone(read(pkg)));
    if (!declares.get(pkg)) return { file, package: pkg };
  }
  for (const p of t.packagesReached(roots)) {
    if (p.target.key === 'builtin' || p.target.key === 'virtual') continue;
    if (p.file === undefined)
      return { file: join(root, p.from), package: undefined };
    const found = isInstalled(p.file)
      ? installedUntrusted(p.file, read, fields)
      : { file: p.file, package: undefined };
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * `verbatimModuleSyntax` as a tsconfig ends with through its `extends` chain: `null` when no file of the chain
 * sets it, `undefined` when some file of it cannot be read or the chain names a package.
 */
export function verbatimOf(
  file: string,
  read: Read = readText,
  seen: ReadonlySet<string> = new Set(),
): boolean | null | undefined {
  if (seen.has(file)) return undefined;
  const body = read(file);
  const json = body === undefined ? undefined : readJsonc(body);
  const links = body === undefined ? null : extendsOf(body);
  if (!isObject(json) || links === null) return undefined;
  const inner = new Set([...seen, file]);
  let found: boolean | null = null;
  for (const link of links) {
    if (!link.startsWith('.') && !isAbsolute(link)) return undefined;
    const target = resolve(dirname(file), link);
    const direct = verbatimOf(target, read, inner);
    const next =
      direct !== undefined || target.endsWith('.json')
        ? direct
        : verbatimOf(`${target}.json`, read, inner);
    if (next === undefined) return undefined;
    if (next !== null) found = next;
  }
  const own = isObject(json['compilerOptions'])
    ? json['compilerOptions']['verbatimModuleSyntax']
    : undefined;
  return typeof own === 'boolean' ? own : found;
}

/** The tsconfig the builder bundles a placed project with, absolute; none when its target names none. */
export const tsconfigOf = (placed: Placed): string | undefined =>
  placed.target.tsConfig === undefined
    ? undefined
    : join(placed.workspace, placed.target.tsConfig);

/**
 * The layout of a build as one part of the key. A project every reached file of which is in a package that
 * declares `"sideEffects": false` is trusted: under that word neither which modules a build holds nor the order
 * of modules that do not import one another changes a result, so it has no layout, only the fact. Where its
 * spec files reach an import cycle the order the cycle is entered in follows the files built; that order is
 * seen only by what can run while a member loads, so a cycle in which nothing then reaches across (`hazard`)
 * is as no cycle, and for any other the spec files and the imports stay. An import of `type` specifiers alone
 * is no edge unless the tsconfig keeps it (`verbatimModuleSyntax`, or a chain that cannot be read). Any other
 * project: the whole layout, and the `package.json` nearest each file it reaches; what the statements refer
 * to only when one of those declares `sideEffects`.
 */
export function layoutPart(
  t: Tree,
  root: string,
  workspace: string,
  read: Read = readText,
  tsconfig?: string,
): {
  key: string | undefined;
  packages: string[];
  untrusted: Untrusted | undefined;
  cycles: string[][];
  hazard?: Hazard;
} {
  const untrusted = untrustedOf(t, root, workspace, read);
  if (untrusted === undefined) {
    const verbatim =
      tsconfig === undefined ? undefined : verbatimOf(tsconfig, read);
    const erased = verbatim === false || verbatim === null;
    const kept = t
      .cycles([...t.p.setup, ...t.p.specs], erased)
      .flatMap((files) => {
        const h = t.hazard(files);
        return h === undefined ? [] : [{ files, hazard: h }];
      });
    return {
      key: kept.length === 0 ? undefined : t.layoutKey(false, false),
      packages: [],
      untrusted,
      cycles: kept.map((k) => k.files),
      ...(kept[0] === undefined ? {} : { hazard: kept[0].hazard }),
    };
  }
  const packages = new Set<string>();
  for (const f of t.layout(false).files) {
    const found = nearestPackage(join(root, f.path), workspace, read);
    if (found !== undefined) packages.add(found);
  }
  const names = [...packages].some((p) => declaresSideEffects(read(p)));
  return {
    key: t.layoutKey(names),
    packages: [...packages].sort(),
    untrusted,
    cycles: [],
  };
}

/** What the tree of a project under the builder is built from, inside the run or in the step before it. */
export type PlacedIn = {
  name: string;
  root: string;
  placed: Placed;
  how: Summarizing;
  version: string;
  summaries: Summaries | undefined;
  ctx: Context | undefined;
  store: Store;
  /** The key the kept answers are valid under, made once the summaries are there; `''` without one. */
  env: () => string;
  /** How a package resolves; none when the run cannot say. */
  base: (
    summaryOf: (path: string) => FileSummary | undefined,
  ) => Pipeline | undefined;
  measure?: (parts: Record<string, number>) => void;
};

export type PlacedTree = {
  tree: Tree;
  /** `false`: no pipeline answers packages, and only relative imports were followed. */
  resolver: boolean;
  hashes: Map<string, string>;
  texts: Map<string, string>;
  resolved?: { kept: Kept; listing: string };
  ms: number;
};

/** The key of the module that stands for the builder's own setup module: no path on disk can be it. */
export const INIT_KEY = '\0angular:test-bed-init.ts';

/**
 * What the builder's own setup module takes from the project, as a module the tree can read: the default export
 * of the providers file, read while it loads. `undefined` without a providers file.
 */
export function initModule(
  providers: string | undefined,
): { key: string; specifier: string; text: string } | undefined {
  if (providers === undefined) return undefined;
  const specifier = `./${providers}`;
  return {
    key: INIT_KEY,
    specifier,
    text: `import providers from ${JSON.stringify(specifier)};\n[...providers];\n`,
  };
}

/**
 * The tree as the Angular builder's bundler sees it: the project's folder, the builder's spec and setup files,
 * imports resolved as the bundler resolves them, the files decorators name.
 */
export async function placedTree(i: PlacedIn): Promise<PlacedTree> {
  const { root, placed, ctx } = i;
  const start = performance.now();
  const src = summarized(i.how, root, i.summaries, i.version, {
    specs: placed.specs.map((f) => keyOf(root, real(f))),
    setup: [...placed.target.polyfills, ...placed.target.setup].map((f) =>
      keyOf(root, real(join(placed.workspace, f))),
    ),
    facts: BUILT_FACTS,
  });
  const files = src.project.files;
  const providers =
    placed.target.providers === undefined
      ? undefined
      : keyOf(root, real(join(placed.workspace, placed.target.providers)));
  const init = initModule(providers);
  if (init !== undefined) {
    if (!files.has(providers!))
      files.set(
        providers!,
        src.summaryOf(join(root, providers!)) ?? 'does not parse',
      );
    files.set(
      init.key,
      src.summaryOf(join(root, init.key), init.text) ?? 'does not parse',
    );
    src.project.setup.splice(placed.target.polyfills.length, 0, init.key);
  }
  const initTarget = () => {
    if (init !== undefined)
      src.project.resolve.set(`${init.key}\n${init.specifier}`, {
        k: 'file',
        path: providers!,
      });
  };
  const pairs: [string, string][] = [];
  for (const [key, summary] of files)
    if (summary !== 'does not parse' && key !== init?.key)
      for (const specifier of specifiers(summary)) pairs.push([key, specifier]);
  const base = i.base((path) => src.summaryOf(path));
  if (base === undefined) {
    for (const [key, specifier] of pairs)
      src.project.resolve.set(
        `${key}\n${specifier}`,
        relativeOnly(key, specifier, root),
      );
    initTarget();
    return {
      tree: tree(src.project),
      resolver: false,
      hashes: src.hashes,
      texts: src.texts,
      ms: performance.now() - start,
    };
  }
  const summarizedAt = performance.now();
  const env = i.env();
  const keyedAt = performance.now();
  const stored = ctx && i.store.resolutions(i.name);
  const kept =
    ctx !== undefined &&
    stored !== undefined &&
    env !== '' &&
    stored.env === env
      ? stored
      : undefined;
  const moved =
    kept !== undefined &&
    i.store.listing(i.name) !==
      listing(ctx!.all, root, kept.reached, ctx!.links);
  const res = await resolveAll({
    root,
    workspace: placed.workspace,
    env,
    files: [...files.keys()].filter((k) => k !== init?.key),
    pairs,
    pipeline: bundledPipeline(base, placed.paths, bundlerDisk()),
    ...(kept === undefined
      ? {}
      : {
          kept,
          moved,
          stays: (s: string) => pathTargets(s, placed.paths) === undefined,
        }),
  });
  const resolvedAt = performance.now();
  for (const key of res.reached)
    files.set(key, src.summaryOf(join(root, key)) ?? 'does not parse');
  src.project.resolve = res.targets;
  initTarget();
  src.project.installed = res.installed;
  if (i.how.edges.length > 0)
    src.project.named = namedFiles(root, files, i.how.edges);
  const seen = ctx && listed(ctx.all, root, res.reached, ctx.links);
  if (seen !== undefined)
    src.project.listing = seen.files.map((f) =>
      keyOf(root, join(ctx!.all.root, f)),
    );
  const built = tree(src.project);
  const now = performance.now();
  const after = ctx && listing(ctx.all, root, res.reached, ctx.links);
  i.measure?.({
    summaries: summarizedAt - start,
    key: keyedAt - summarizedAt,
    resolutions: resolvedAt - keyedAt,
    tree: now - resolvedAt,
    asked: res.asked,
  });
  return {
    tree: built,
    resolver: true,
    hashes: src.hashes,
    texts: src.texts,
    ...(after === undefined
      ? {}
      : { resolved: { kept: res.kept, listing: after } }),
    ms: now - start,
  };
}

const partHash = (v: unknown) => sha(serialize(plain(v)));

/**
 * The builder's part of the key, from the options the target runs with; the layout of the build once the tree is
 * there. The files `fields` names are keyed by what of them reaches the target, a `package.json` by what it says of
 * loading.
 */
export function placedInput(
  placed: Placed,
  root: string,
  t: Tree | undefined,
): KeyBlock {
  const layout =
    t && layoutPart(t, root, placed.workspace, readText, tsconfigOf(placed));
  const tsconfig = placed.target.tsConfig;
  const kept = keptOptions(placed.target.options);
  const fields = placed.target.fields;
  return {
    parts: [
      ['versions', partHash(builderVersions(placed.workspace))],
      ...Object.keys(kept)
        .sort()
        .map((k): [string, string] => [`option ${k}`, partHash(kept[k])]),
      ['build', partHash(placed.target.build)],
      ...(layout?.key === undefined
        ? []
        : [['layout', partHash(layout.key)] as [string, string]]),
      ...(layout !== undefined && layout.untrusted === undefined
        ? [['trusted', partHash(true)] as [string, string]]
        : []),
    ],
    files: [
      ...placed.target.files,
      ...(tsconfig === undefined ? [] : [join(placed.workspace, tsconfig)]),
      ...(layout?.packages ?? []),
    ].map((path) =>
      Object.hasOwn(fields, path)
        ? { path, hash: fields[path]! }
        : path.endsWith('/package.json')
          ? { path, loading: true }
          : { path },
    ),
    drops: [...BUILDER_CHOOSING],
  };
}

/** The step before the build, to the run it starts in the same process: the part of the key it sees, and the key it expected. */
export type Handoff = {
  project: string;
  /** The target the step was started for, and its configuration, as the step was told them. */
  target?: string;
  configuration?: string;
  /** Which files describe the project, as the step was started: the run reads them alike. */
  layout?: Layout;
  /** The project's folder, absolute, as the step was told it. */
  folder?: string;
  /** None when the step could not decide: the run then writes no handover. */
  outside?: string;
  /** What the outside part is made of, each hashed. */
  parts?: Readonly<Record<string, string>>;
  /** The builder's options as the step was handed them, the command line's included. */
  options: Readonly<Record<string, unknown>>;
  expected?: string;
  /** Every spec file of the project, when the builder is handed only some of them: the tree is made of all. */
  specs?: readonly string[];
  /** The spec files kept out of the build because nothing of them runs: the run reports them from the store. */
  unbuilt?: readonly string[];
  /** Of `unbuilt`, those the run did not report from the store: all of them until the run says which. */
  owed?: string[];
};

const HANDOFF = Symbol.for('@mmstack/alibi.handoff');

type Host = { [HANDOFF]?: Handoff };

/** Hands the run the step starts what the step made; `undefined` takes it back. */
export function handOff(h: Handoff | undefined): void {
  (globalThis as Host)[HANDOFF] = h;
}

export const handed = (project: string): Handoff | undefined => {
  const h = (globalThis as Host)[HANDOFF];
  return h?.project === project ? h : undefined;
};

/** What the step before the build takes from the last run it started, beside the store's records and summaries. */
export type Handover = {
  /** The part of the key the step saw. */
  outside: string;
  parts: Readonly<Record<string, string>>;
  /** vite's env files for the run's mode, each with its hash then. */
  envFiles: [path: string, hash: string][];
  /** The key the run made, with its parts. */
  env: EnvKey;
  /** What that key was made of inside the run, the add-ons' parts left out. */
  inside: Inside;
  /** The same for the key the kept answers of the bundler's resolution were made under, before the tree. */
  pre: Inside;
  /** vitest's `forceRerunTriggers`: which files the key hashes. */
  triggers: string[];
  version: string;
  globals: boolean;
  settings: Pick<
    Resolved,
    'cacheFailures' | 'testOutput' | 'wholeFile' | 'alwaysRun'
  > & { shadow: boolean; steps: number };
  /** The name of the root settings file the run loaded, `null` for none; absent in a handover written before it was kept. */
  settingsFile?: string | null;
  shares: boolean;
  part: boolean;
};

export const HANDOVER = (project: string) => `handover\n${project}`;

/** The handover the last run the step started wrote for a project. */
export function handover(
  folder: Folder,
  project: string,
): Handover | undefined {
  const text = folder.read(HANDOVER(project));
  try {
    const got: unknown = text === undefined ? undefined : JSON.parse(text);
    return isObject(got) &&
      typeof got['outside'] === 'string' &&
      ['parts', 'env', 'inside', 'pre', 'settings'].every((k) =>
        isObject(got[k]),
      ) &&
      Array.isArray(got['envFiles']) &&
      Array.isArray(got['triggers'])
      ? (got as Handover)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The name the step before the build is reached by, when the package is installed. */
export const STEP_EXECUTOR = '@mmstack/alibi-angular:unit-test';

const PACKAGE = '@mmstack/alibi-angular';

/** The step's own executor: by its name, or by a path to this package's folder as nx takes a local one. */
export function ownExecutor(
  executor: unknown,
  workspace: string,
  read: Read = readText,
): boolean {
  if (executor === STEP_EXECUTOR) return true;
  if (typeof executor !== 'string' || !executor.endsWith(':unit-test'))
    return false;
  const folder = executor.slice(0, -':unit-test'.length);
  if (!folder.startsWith('.')) return false;
  const text = read(join(workspace, folder, 'package.json'));
  try {
    return (JSON.parse(text ?? '') as { name?: unknown }).name === PACKAGE;
  } catch {
    return false;
  }
}

/**
 * The files as the builder's own executor would see them when the step's executor wraps it: its targets as
 * the Angular one, and the one `targetDefaults` entry nx picks for the step's executor in place of the
 * Angular one's.
 */
function asBuilder(workspace: string, folder: string, read: Read): Read {
  const projectFile = join(folder, 'project.json');
  const nxFile = join(workspace, 'nx.json');
  const project = readJsonc(read(projectFile) ?? '');
  if (!isObject(project) || !isObject(project['targets'])) return read;
  const targets = project['targets'];
  const own = Object.keys(targets).filter((k) => {
    const t = targets[k];
    return isObject(t) && ownExecutor(t['executor'], workspace, read);
  });
  if (own.length === 0) return read;
  const names = new Set(
    own.map((k) => (targets[k] as Record<string, unknown>)['executor']),
  );
  const viewed = {
    ...project,
    targets: Object.fromEntries(
      Object.entries(targets).map(([k, v]) =>
        own.includes(k) && isObject(v)
          ? [k, { ...v, executor: EXECUTORS[0] }]
          : [k, v],
      ),
    ),
  };
  const nx = readJsonc(read(nxFile) ?? '');
  const defaults =
    isObject(nx) && isObject(nx['targetDefaults']) ? nx['targetDefaults'] : {};
  const mine = [...names].find((n) => typeof n === 'string' && n in defaults);
  const rest = Object.fromEntries(
    Object.entries(defaults).filter(([k]) => k !== EXECUTORS[0]),
  );
  const nxViewed = isObject(nx)
    ? {
        ...nx,
        targetDefaults:
          mine === undefined
            ? rest
            : { ...rest, [EXECUTORS[0]!]: defaults[mine as string] },
      }
    : nx;
  return (path) =>
    path === projectFile
      ? JSON.stringify(viewed)
      : path === nxFile && nxViewed !== undefined
        ? JSON.stringify(nxViewed)
        : read(path);
}

/** The Angular builder, which the step's own builder is read as in `angular.json`. */
const ANGULAR_BUILDER = '@angular/build:unit-test';

/** `angular.json` as the builder would see it when the step's own builder wraps it: the project's targets on the step's builder read as the Angular one. */
function asAngularBuilder(
  workspace: string,
  project: string | undefined,
  read: Read,
): Read {
  const file = angularFile(workspace, read);
  const ws = file === undefined ? undefined : readJsonc(read(file) ?? '');
  const projects =
    isObject(ws) && isObject(ws['projects']) ? ws['projects'] : {};
  const entry =
    project !== undefined && Object.hasOwn(projects, project)
      ? projects[project]
      : undefined;
  if (!isObject(entry)) return read;
  let own = false;
  const view = (targets: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(targets).map(([k, t]) => {
        if (!isObject(t) || !ownExecutor(t['builder'], workspace, read))
          return [k, t];
        own = true;
        return [k, { ...t, builder: ANGULAR_BUILDER }];
      }),
    );
  const viewed = Object.fromEntries(
    Object.entries(entry).map(([k, v]) =>
      (k === 'architect' || k === 'targets') && isObject(v)
        ? [k, view(v)]
        : [k, v],
    ),
  );
  if (!own) return read;
  const text = JSON.stringify({
    ...(ws as Record<string, unknown>),
    projects: { ...projects, [project!]: viewed },
  });
  return (path) => (path === file ? text : read(path));
}

/** The builder target of the project in `folder` as its files show it, the step's own executor read as the Angular one. */
export function targetOf(
  workspace: string,
  folder: string,
  options: Parameters<typeof builderTarget>[2] = {},
  read: Read = readText,
): BuilderTarget | undefined {
  const layout = options.layout ?? layoutOf(workspace, read);
  return builderTarget(
    workspace,
    folder,
    { ...options, layout },
    layout === 'angular'
      ? asAngularBuilder(workspace, options.project, read)
      : asBuilder(workspace, folder, read),
  );
}

/**
 * Where a project under the builder is, from its files; what is missing, when it cannot be told. Under nx's files
 * the project is the one whose folder holds its spec files; under `angular.json` the one named `project`, in the
 * folder handed, else the one `angular.json` gives it. `handed`: the options the step was handed, which the target
 * then runs with.
 */
export function placeOf(
  workspace: string,
  specs: string[],
  options: Parameters<typeof builderTarget>[2] & { folder?: string },
  read: Read = readText,
): Placed | 'project' | 'target' | 'tsconfig' {
  const { folder: handed, ...asked } = options;
  const layout = asked.layout ?? layoutOf(workspace, read);
  const folder =
    layout === 'nx'
      ? projectFolder(specs, workspace)
      : (handed ??
        (asked.project === undefined
          ? undefined
          : angularFolder(workspace, asked.project, read)));
  if (folder === undefined) return 'project';
  const found = targetOf(workspace, folder, { ...asked, layout }, read);
  if (found === undefined) return 'target';
  const paths =
    found.tsConfig === undefined
      ? undefined
      : tsconfigPaths(join(workspace, found.tsConfig), read);
  if (paths === undefined) return 'tsconfig';
  return { workspace, folder, specs, target: found, paths };
}

const ENTRIES = Symbol.for('@mmstack/alibi.entries');

/**
 * A built entry as its map and code show it: the files it holds, absolute, and the outputs it imports as
 * written: they are served from the folder of the build's outputs, not from the spec file's.
 */
type EntryFacts = { sources: string[]; imports: string[] };

export const entries = (): Map<string, EntryFacts> => {
  const g = globalThis as { [ENTRIES]?: Map<string, EntryFacts> };
  return (g[ENTRIES] ??= new Map());
};

const OUTPUT_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.{1,2}\/[^"'\n]+?\.js)\1/g;

/** Keeps what a built entry holds and imports, for the check after the run. */
export function noteEntry(id: string, code: string, map: SourceMap): void {
  const sources = sourceFiles(map, id).filter((s) => s !== undefined);
  const imports = [...code.matchAll(OUTPUT_IMPORT)].map((m) => m[2]!);
  entries().set(id, { sources, imports });
}

/**
 * A spec file's entry and every output it imports, through their own imports, each import found in `outputs`,
 * the folder the build's outputs are served from; none when its entry was not seen.
 */
export function entryClosure(
  id: string,
  outputs: string,
): string[] | undefined {
  const all = entries();
  if (!all.has(id)) return undefined;
  const seen = new Set<string>();
  const todo = [id];
  while (todo.length > 0) {
    const at = todo.pop()!;
    if (seen.has(at)) continue;
    seen.add(at);
    for (const i of all.get(at)?.imports ?? []) todo.push(resolve(outputs, i));
  }
  return [...seen].sort();
}

/** The setup entries vitest loads before every spec file, and the outputs they import, each found in `outputs`. */
export function setupClosure(
  setup: readonly string[],
  outputs: string,
): Set<string> {
  return new Set(
    setup.flatMap((id) => entryClosure(resolve(outputs, id), outputs) ?? []),
  );
}

const SETUP_REACH = new WeakMap<object, Set<string>>();

/**
 * The first source, in key order, that a built entry holds and the tree does not reach: of the spec file's entry and
 * the outputs it imports, from the spec file; of the setup entries (`setup`, the built files vitest loads before
 * every spec file) and the outputs they import, from the tree's setup files. `undefined` when the spec file's
 * entry was not seen, `null` when every source is reached.
 */
export function unreached(
  t: Pick<Tree, 'reaches' | 'p'>,
  root: string,
  key: string,
  moduleId: string,
  setup: readonly string[],
  outputs: string,
): string | null | undefined {
  const ids = entryClosure(moduleId, outputs);
  if (ids === undefined) return undefined;
  const out = new Set<string>();
  const check = (closure: Iterable<string>, holds: ReadonlySet<string>) => {
    for (const id of closure)
      for (const source of entries().get(id)?.sources ?? []) {
        // A package's file is the package's: the key holds what is installed, the tree no file of it.
        if (source.split(sep).includes('node_modules')) continue;
        const k = keyOf(root, source);
        if (!holds.has(k)) out.add(k);
      }
  };
  check(ids, t.reaches([key]));
  const setupIds = setupClosure(setup, outputs);
  if (setupIds.size > 0) {
    let holds = SETUP_REACH.get(t);
    if (holds === undefined) SETUP_REACH.set(t, (holds = t.reaches(t.p.setup)));
    check(setupIds, holds);
  }
  return [...out].sort()[0] ?? null;
}
