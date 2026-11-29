import { createHash } from 'node:crypto';
import {
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  type Dirent,
} from 'node:fs';
import {
  dirname,
  isAbsolute,
  join,
  matchesGlob,
  relative,
  resolve,
  sep,
} from 'node:path';
import { parseSync } from 'vite';
import type { Addon, KeyBlock } from './addon';
import { serialize } from './store';

/** The tool's own trigger globs, beside vitest's `forceRerunTriggers`. */
export const TOOL_GLOBS: readonly string[] = ['**/tsconfig*.json'];

/** Lockfiles, matched at the workspace root only. */
export const LOCKFILES: readonly string[] = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
];

/** Every glob the walk answers: the triggers as given, the tool's own, the lockfiles. */
export const keyGlobs = (forceRerunTriggers: readonly string[]): string[] => [
  ...forceRerunTriggers,
  ...TOOL_GLOBS,
  ...LOCKFILES,
];

// node's matcher never lets a wildcard match a segment that starts with a dot; picomatch with
// `dot: true` does. A leading dot becomes this ordinary character in both the pattern and the path.
const DOT = '';
const undot = (path: string) =>
  path.replace(/(^|\/)\.(?!\.?(?:\/|$))/g, (_, at: string) => `${at}${DOT}`);

/** `{a,b}` alternatives written out, nested ones included; a brace with no top-level comma stays. */
export function expandBraces(pattern: string): string[] {
  let depth = 0;
  let open = -1;
  const commas: number[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') i++;
    else if (c === '{') {
      if (depth++ === 0) {
        open = i;
        commas.length = 0;
      }
    } else if (c === '}' && depth > 0) {
      if (--depth === 0 && commas.length > 0) {
        const head = pattern.slice(0, open);
        const tail = pattern.slice(i + 1);
        const cuts = [open, ...commas, i];
        const out: string[] = [];
        for (let k = 0; k + 1 < cuts.length; k++)
          for (const alt of expandBraces(
            `${head}${pattern.slice(cuts[k]! + 1, cuts[k + 1])}${tail}`,
          ))
            out.push(alt);
        return out;
      }
    } else if (c === ',' && depth === 1) commas.push(i);
  }
  return [pattern];
}

export type Matcher = {
  /** A glob node cannot match as picomatch would: every file is taken. */
  all: boolean;
  patterns: string[];
};

/**
 * The globs as node patterns that match every path picomatch (`dot: true`) matches, and possibly
 * more: a negation, a class, an extglob, an escape or a brace left after expansion takes every file.
 */
export function matcher(globs: readonly string[]): Matcher {
  const patterns = new Set<string>();
  let all = false;
  for (const glob of globs) {
    if (/^!(?!\()/.test(glob)) all = true;
    for (const one of expandBraces(glob)) {
      if (/[[\]()\\{}]/.test(one)) all = true;
      else
        // picomatch lets a trailing `/**` match nothing at all: `a/**` matches `a`.
        for (let p = one.replace(/^(\.\/)+/, ''); ; p = p.slice(0, -3)) {
          patterns.add(undot(p));
          if (!p.endsWith('/**') || p === '/**') break;
        }
    }
  }
  return { all, patterns: [...patterns] };
}

export function matches(m: Matcher, rel: string, abs: string): boolean {
  if (m.all) return true;
  const r = undot(rel);
  const a = undot(abs);
  return m.patterns.some((p) => matchesGlob(r, p) || matchesGlob(a, p));
}

export type Walk = {
  /** The real path of the root; `files` and `unreadable` are relative to it, with `/`. */
  root: string;
  files: string[];
  unreadable: string[];
  /** vitest's `forceRerunTriggers` the files were chosen by; without them every file is keyed by its bytes. */
  triggers?: readonly string[];
};

/** vitest's own `forceRerunTriggers` when the config names none. */
export const VITEST_TRIGGERS: readonly string[] = [
  '**/package.json',
  '**/{vitest,vite}.config.*',
];

/** The fields of a `package.json` that no resolver, transform or bundler of a test's code reads. */
export const UNREAD_FIELDS: readonly string[] = [
  'version',
  'description',
  'keywords',
  'author',
  'license',
  'repository',
  'homepage',
  'bugs',
  'funding',
  'scripts',
  'engines',
];

const posix = (path: string) =>
  sep === '/' ? path : path.split(sep).join('/');

/**
 * One pass over `root` that leaves every `node_modules` folder out and answers the files the globs
 * match. A link to a file counts as that file; a link to a folder is not followed.
 */
export function walk(root: string, globs: readonly string[]): Walk {
  const real = realpathSync(root);
  const m = matcher(globs);
  const files: string[] = [];
  const unreadable: string[] = [];
  const stack = [''];
  while (stack.length > 0) {
    const at = stack.pop()!;
    let names;
    try {
      names = readdirSync(join(real, at), { withFileTypes: true });
    } catch {
      unreadable.push(at);
      continue;
    }
    for (const d of names) {
      if (d.name === 'node_modules' && !d.isFile()) continue;
      const rel = at === '' ? d.name : `${at}/${d.name}`;
      let file = d.isFile();
      if (d.isDirectory()) stack.push(rel);
      else if (d.isSymbolicLink())
        try {
          file = statSync(join(real, rel)).isFile();
        } catch {
          file = false;
        }
      if (file && matches(m, rel, posix(join(real, rel)))) files.push(rel);
    }
  }
  return { root: real, files: files.sort(), unreadable: unreadable.sort() };
}

const isObject = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x);

/** What a file looked like when its bytes were last hashed: `bigint` stats as text. */
export type Stamp = {
  size: string;
  mtime: string;
  ctime: string;
  ino: string;
  hash: string;
  /** What the file's `extends` names, once asked for; `null` when the scan cannot read it. */
  links?: string[] | null;
  /** The hash of what the file says about loading code, once asked for. */
  loading?: string;
};

/** The store's part of the stat cache: path to stamp, a plain value read and written by the caller. */
export type StatCache = Record<string, Stamp>;

export const ABSENT = 'absent';
export const NOT_A_FILE = 'not a file';
export const UNREADABLE = 'unreadable';

// A stamp taken this close to the file's last change is not kept: a write in the same tick of a
// coarse file system clock would leave size and times as they were.
export const RACY_MS = 2000;

export type Hasher = {
  /** The sha256 of the file's bytes, or `ABSENT`, `NOT_A_FILE`, `UNREADABLE`. */
  hash(path: string): string;
  /** What the file's `extends` names, read with its bytes; `null` when the scan cannot read it, `undefined` when there is no readable file. */
  links(path: string): readonly string[] | null | undefined;
  /** A `package.json` by its fields but those no reader of code reads; by its bytes when it is no JSON object. */
  loading?(path: string): string;
  /** The stamps of the files this hasher hashed or confirmed, for the store to keep. */
  cache(): StatCache;
  /** How many files were read rather than confirmed by their stamp. */
  reads(): number;
};

const sha = (data: string | Uint8Array) =>
  createHash('sha256').update(data).digest('hex');

/**
 * JSON with `//` and `/* *\/` comments outside strings, trailing commas before `}` or `]`, and a
 * leading byte order mark; anything else that is not JSON gives `undefined`.
 */
export function readJsonc(text: string): unknown {
  const bare = scan(text.replace(/^\uFEFF/, ''), (rest) => {
    if (rest.startsWith('//')) {
      const end = rest.indexOf('\n');
      return end < 0 ? rest.length : end;
    }
    if (rest.startsWith('/*')) {
      const end = rest.indexOf('*/', 2);
      return end < 0 ? undefined : end + 2;
    }
    return 0;
  });
  const json =
    bare === undefined
      ? undefined
      : scan(bare, (rest) => (/^,\s*[}\]]/.test(rest) ? 1 : 0));
  if (json === undefined) return undefined;
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

// Copies `text` with strings kept whole; outside a string, `drop` says how many characters to leave
// out at that point, or `undefined` when the text cannot be read.
function scan(
  text: string,
  drop: (rest: string) => number | undefined,
): string | undefined {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      out += text.slice(start, ++i);
      continue;
    }
    const n = drop(text.slice(i));
    if (n === undefined) return undefined;
    if (n > 0) i += n;
    else out += text[i++];
  }
  return out;
}

/** The `extends` of a tsconfig's text: `[]` when it has none, `null` when the scan cannot read it. */
export function extendsOf(text: string): string[] | null {
  const json = readJsonc(text);
  if (!isObject(json)) return null;
  const e = json['extends'];
  if (e === undefined) return [];
  if (typeof e === 'string') return [e];
  if (Array.isArray(e) && e.every((x) => typeof x === 'string')) return e;
  return null;
}

const isHash = (h: string) => /^[0-9a-f]{64}$/.test(h);

/**
 * The hash of a `package.json`'s text without the fields no reader of code reads, the order of its fields
 * left out and the order inside each kept; `undefined` when the text is no JSON object.
 */
export function loadingOf(text: string): string | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(json)) return undefined;
  const kept = Object.keys(json)
    .filter((k) => !UNREAD_FIELDS.includes(k))
    .sort()
    .map((k) => [k, NAMED_MAPS.includes(k) ? names(json[k]) : json[k]]);
  return sha(JSON.stringify(kept));
}

/** The dependency maps a reader of code reads by their names alone: the installed versions are the lockfile's. */
export const NAMED_MAPS: readonly string[] = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];

/**
 * A dependency map by its names, sorted; an empty range is kept, since vite reads a peer whose range is empty as
 * no peer. A value that is no plain object is kept as it is.
 */
const names = (map: unknown): unknown =>
  isObject(map)
    ? {
        $names: Object.keys(map)
          .sort()
          .map((k) => (map[k] === '' ? [k, ''] : k)),
      }
    : map;

const same = (a: Stamp, b: Omit<Stamp, 'hash' | 'links' | 'loading'>) =>
  a.size === b.size &&
  a.mtime === b.mtime &&
  a.ctime === b.ctime &&
  a.ino === b.ino;

type Extra = 'links' | 'loading';

type Got = Pick<Stamp, 'hash' | Extra>;

const holds = (got: Got, extra: Extra | undefined) =>
  extra === undefined ||
  (extra === 'links'
    ? got.links !== undefined
    : typeof got.loading === 'string');

/** Hashes a file's bytes again only when its size, times or inode moved since `cache` saw it. */
export function hasher(
  cache: Readonly<StatCache> = {},
  now: () => number = Date.now,
): Hasher {
  const kept: StatCache = {};
  const memo = new Map<string, Got>();
  let reads = 0;
  const one = (path: string, extra: Extra | undefined): Got => {
    const started = now();
    let s;
    try {
      s = statSync(path, { bigint: true });
    } catch {
      return { hash: ABSENT };
    }
    if (!s.isFile()) return { hash: NOT_A_FILE };
    const stamp = {
      size: String(s.size),
      mtime: String(s.mtimeNs),
      ctime: String(s.ctimeNs),
      ino: String(s.ino),
    };
    const old = cache[path];
    const unmoved = old !== undefined && same(old, stamp);
    if (unmoved && holds(old, extra)) {
      kept[path] = old;
      return old;
    }
    let bytes;
    try {
      bytes = readFileSync(path);
    } catch {
      return { hash: UNREADABLE };
    }
    reads++;
    const got: Got = { hash: sha(bytes) };
    if (extra === 'links') got.links = extendsOf(bytes.toString('utf8'));
    if (extra === 'loading')
      got.loading = loadingOf(bytes.toString('utf8')) ?? got.hash;
    if (s.ctimeNs < BigInt(started - RACY_MS) * 1_000_000n)
      kept[path] = { ...(unmoved ? old : {}), ...stamp, ...got };
    return got;
  };
  const get = (path: string, extra: Extra | undefined) => {
    let got = memo.get(path);
    if (got === undefined || (!holds(got, extra) && isHash(got.hash))) {
      const fresh = one(path, extra);
      got =
        got !== undefined && got.hash === fresh.hash
          ? { ...got, ...fresh }
          : fresh;
      memo.set(path, got);
    }
    return got;
  };
  return {
    hash: (path) => get(path, undefined).hash,
    links: (path) => get(path, 'links').links,
    loading: (path) => {
      const got = get(path, 'loading');
      return got.loading ?? got.hash;
    },
    cache: () => ({ ...kept }),
    reads: () => reads,
  };
}

/** A value as JSON-safe data that keeps what JSON would lose: a pattern, a function's name, a bigint. */
export function plain(value: unknown): unknown {
  if (value instanceof RegExp)
    return { $regexp: value.source, flags: value.flags };
  if (typeof value === 'function') return { $function: value.name };
  if (typeof value === 'bigint') return { $bigint: String(value) };
  if (typeof value === 'symbol') return { $symbol: String(value) };
  if (value instanceof Date) return { $date: value.toISOString() };
  if (value instanceof Map) return { $map: [...value].map(plain) };
  if (value instanceof Set) return { $set: [...value].map(plain) };
  if (Array.isArray(value)) return value.map((v) => plain(v) ?? null);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = plain(v);
  return out;
}

/**
 * Fields that only choose which tests run, how many files run at once or when the run stops, and
 * `coverage`, whose settings change no test's result while it is off (the tool steps aside while it
 * is on) and which carries the shard: what one test gives does not depend on them.
 */
export const CHOOSING: readonly string[] = [
  'testNamePattern',
  'shard',
  'maxWorkers',
  'minWorkers',
  'fileParallelism',
  'bail',
  'coverage',
];

/** The serialized config without the choosing fields, and without `sequence.seed` unless `sequence.shuffle` is on. */
export function keptConfig(
  config: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const kept = { ...config };
  for (const field of CHOOSING) delete kept[field];
  const sequence = config['sequence'];
  if (!isObject(sequence) || sequence['shuffle']) return kept;
  const rest = { ...sequence };
  delete rest['seed'];
  return { ...kept, sequence: rest };
}

/** What the environment key of one project is made of, as plain data from vitest. */
export type EnvInput = {
  alibi: string;
  format: number;
  vitest: string;
  vite: string;
  node: string;
  pipeline: string;
  /** `project.serializedConfig`. */
  config: Readonly<Record<string, unknown>>;
  /** The text of the serialized defines script. */
  defines: string;
  pool: string;
  isolate: boolean;
  configFile: string | undefined;
  /** `configFileDependencies`: the files the config file imports. */
  configImports: readonly string[];
  /** The global setup files and their import closure. */
  globalSetup: readonly string[];
  /** Files the caller names beside these, such as vite's own `tsconfig` option. */
  extra: readonly string[];
  /** The add-ons that take part in the project. */
  addons?: readonly AddonKey[];
  /** The folder of the tool's own modules, as they are loaded. */
  tool?: string;
};

/** An add-on as the key takes it. `answers`: its platform answers for the project, so its `drops` apply. */
export type AddonKey = {
  name: string;
  tool?: { dir: string; entries: readonly string[] };
  block?: KeyBlock;
  answers: boolean;
};

export const addonKey = (
  addon: Pick<Addon, 'name' | 'tool'>,
  block: KeyBlock | undefined,
  answers: boolean,
): AddonKey => ({
  name: addon.name,
  ...(addon.tool === undefined ? {} : { tool: addon.tool }),
  ...(block === undefined ? {} : { block }),
  answers,
});

/** A named part of the key and its hash; a file's part is named by its path from the root. */
export type Part = readonly [name: string, hash: string];

export type EnvKey = { key: string; parts: Part[] };

const value = (v: unknown) => sha(serialize(plain(v)));

const named = (root: string, path: string) => {
  const r = relative(root, path);
  return r === '' || r === '..' || r.startsWith(`..${sep}`) || isAbsolute(r)
    ? posix(path)
    : posix(r);
};

const isPath = (link: string) => /^(\.{1,2}(\/|\\|$)|\/)/.test(link);

/**
 * Every file the tsconfigs' `extends` names by a relative or absolute path, followed to the end; a
 * name without `.json` stands for itself and for that name with `.json`, as TypeScript tries both.
 * A bare name is a package, which the lockfile covers.
 */
export function followExtends(
  tsconfigs: readonly string[],
  files: Hasher,
): { files: string[]; unreadable: string[] } {
  const seen = new Set(tsconfigs);
  const queue = [...tsconfigs];
  const out = new Set<string>();
  const unreadable = new Set<string>();
  while (queue.length > 0) {
    const at = queue.pop()!;
    const links = files.links(at);
    if (links === null) unreadable.add(at);
    for (const link of links ?? []) {
      if (!isPath(link)) continue;
      const target = resolve(dirname(at), link);
      for (const t of target.endsWith('.json')
        ? [target]
        : [target, `${target}.json`]) {
        out.add(t);
        if (!seen.has(t)) {
          seen.add(t);
          queue.push(t);
        }
      }
    }
  }
  return { files: [...out], unreadable: [...unreadable] };
}

/**
 * Whether a walked file is a `package.json` that is in the key only by vitest's own default trigger: no
 * trigger the config names beside vitest's defaults matches it.
 */
export function defaultOnly(
  walked: Walk,
): (rel: string, abs: string) => boolean {
  const triggers = walked.triggers;
  if (triggers === undefined || !triggers.includes('**/package.json'))
    return () => false;
  const named = triggers
    .filter((g) => !VITEST_TRIGGERS.includes(g))
    .map((g) => matcher([g]));
  return (rel, abs) =>
    rel.slice(rel.lastIndexOf('/') + 1) === 'package.json' &&
    !named.some((m) => matches(m, rel, posix(abs)));
}

const NOT_TOOL = /\.(spec|test|support)\.[cm]?[jt]sx?$|\.md$|\.map$/;

const MODULE = /\.[cm]?[jt]sx?$/;

/** The modules the core is loaded through: by the runner config, by vitest, by an add-on. */
export const CORE_ENTRIES: readonly string[] = ['plugin', 'runner', 'addon'];

const LOOKED_FOR = [
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.json',
];

const parsedImports = new Map<
  string,
  { at: string; specs: string[] | undefined }
>();

/** The relative specifiers a module imports, re-exports or imports at run time with a literal; `undefined` when it does not parse. */
function relativeImports(path: string): string[] | undefined {
  let text: string;
  let at: string;
  try {
    const s = statSync(path);
    at = `${s.size}:${s.mtimeMs}`;
    const have = parsedImports.get(path);
    if (have?.at === at) return have.specs;
    text = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  let specs: string[] | undefined;
  try {
    const lang = /\.[cm]?tsx?$/.test(path)
      ? path.endsWith('x')
        ? 'tsx'
        : 'ts'
      : path.endsWith('x')
        ? 'jsx'
        : 'js';
    const got = parseSync(path, text, { lang });
    if (got.errors.length === 0) {
      const m = got.module;
      const literal = (start: number, end: number) => {
        const raw = text.slice(start, end).trim();
        return /^(['"`])[^'"`$]*\1$/.test(raw) ? raw.slice(1, -1) : undefined;
      };
      specs = [
        ...m.staticImports.map((i) => i.moduleRequest.value),
        ...m.staticExports.flatMap((e) =>
          e.entries.flatMap((x) =>
            x.moduleRequest ? [x.moduleRequest.value] : [],
          ),
        ),
        ...m.dynamicImports.flatMap((d) => {
          const v = literal(d.moduleRequest.start, d.moduleRequest.end);
          return v === undefined ? [''] : [v];
        }),
      ].filter((v) => v === '' || v.startsWith('.'));
    }
  } catch {
    specs = undefined;
  }
  parsedImports.set(path, { at, specs });
  return specs;
}

/** The file of the folder a relative specifier names, as a bundler or vite looks for it. */
function lookedUp(
  from: string,
  spec: string,
  files: ReadonlySet<string>,
): string | undefined {
  const base = resolve(dirname(from), spec);
  const tries = [
    base,
    ...LOOKED_FOR.map((e) => base + e),
    ...LOOKED_FOR.map((e) => join(base, `index${e}`)),
    ...(/\.[cm]?js$/.test(base) ? [base.replace(/js$/, 'ts')] : []),
  ];
  return tries.find((t) => files.has(t));
}

/**
 * Of a source folder's modules, those its entry modules reach by import: a module only spec files and their
 * helpers import is not what the tool runs. Every module when there is no entry module, or some module on the
 * way does not parse or imports a path that is not written out.
 */
function reachedModules(
  dir: string,
  modules: readonly string[],
  entries: readonly string[],
): string[] {
  const set = new Set(modules);
  const todo = modules.filter((f) => {
    const name = f.slice(f.lastIndexOf(sep) + 1);
    return (
      dirname(f) === dir &&
      entries.some((e) => MODULE.test(name) && name.replace(MODULE, '') === e)
    );
  });
  if (todo.length === 0) return [...modules];
  const seen = new Set(todo);
  while (todo.length > 0) {
    const f = todo.pop()!;
    const specs = relativeImports(f);
    if (specs === undefined || specs.includes('')) return [...modules];
    for (const spec of specs) {
      const to = lookedUp(f, spec, set);
      if (to !== undefined && !seen.has(to)) {
        seen.add(to);
        todo.push(to);
      }
    }
  }
  return modules.filter((f) => seen.has(f));
}

/**
 * The files of the tool's own folder that decide what it does, as loaded: when it is the source folder (it
 * holds `.ts` modules), the modules its entry modules reach by import and every file under it that is no
 * module, spec, test and support files, `.md` files and source maps left out; every file when it is a built
 * folder. Under `node_modules` no file: the package's `name@version`, as for any package.
 */
export function toolFiles(
  dir: string,
  entries: readonly string[],
): string[] | string {
  if (dir.split(sep).includes('node_modules')) {
    for (let d = dir; ; d = dirname(d)) {
      try {
        const got = JSON.parse(
          readFileSync(join(d, 'package.json'), 'utf8'),
        ) as {
          name?: unknown;
          version?: unknown;
        };
        return `${String(got.name)}@${String(got.version)}`;
      } catch {
        if (dirname(d) === d) return dir;
      }
    }
  }
  const all: string[] = [];
  const walk = (at: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const path = join(at, e.name);
      if (e.isDirectory()) walk(path);
      else if (e.isFile()) all.push(path);
    }
  };
  walk(dir);
  const source = all.some(
    (f) => /\.[cm]?ts$/.test(f) && !/\.d\.[cm]?ts$/.test(f),
  );
  if (!source) return all.sort();
  const kept = all.filter((f) => !NOT_TOOL.test(f));
  const modules = kept.filter(
    (f) => MODULE.test(f) && !/\.d\.[cm]?ts$/.test(f),
  );
  const reached = new Set(reachedModules(dir, modules, entries));
  return kept.filter((f) => !modules.includes(f) || reached.has(f)).sort();
}

/**
 * A tool's own files, each with its name in the folder; a package by name and version. Read from the folder a
 * link points at, so a linked workspace package counts by its files; a path that cannot be resolved is taken
 * as it is.
 */
export function toolNamed(
  dir: string,
  entries: readonly string[],
): string | [name: string, path: string][] {
  let real = dir;
  try {
    real = realpathSync(dir);
  } catch {
    // not resolvable: the path as it is
  }
  const got = toolFiles(real, entries);
  return typeof got === 'string' ? got : got.map((f) => [relative(real, f), f]);
}

/** The tool's own part of the key: its files by content, through the stat cache; a package by name and version. */
export function toolPart(
  dir: string,
  files: Hasher,
  entries: readonly string[],
): string {
  const got = toolNamed(dir, entries);
  return value(
    typeof got === 'string'
      ? got
      : got.map(([name, f]) => [name, files.hash(f)]),
  );
}

/** One hash over the project's environment, in a fixed order, with the hash of each part kept beside it. */
export function envKey(input: EnvInput, walked: Walk, files: Hasher): EnvKey {
  const parts: Part[] = [
    ['alibi', value(input.alibi)],
    ['format', value(input.format)],
    ['vitest', value(input.vitest)],
    ['vite', value(input.vite)],
    ['node', value(input.node)],
    ['pipeline', value(input.pipeline)],
  ];
  if (input.tool !== undefined)
    parts.push(['tool', toolPart(input.tool, files, CORE_ENTRIES)]);
  const addons = (input.addons ?? [])
    .filter((a) => a.answers || a.block !== undefined || a.tool !== undefined)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const config = keptConfig(input.config);
  for (const a of addons)
    if (a.answers) for (const k of a.block?.drops ?? []) delete config[k];
  for (const k of Object.keys(config).sort())
    parts.push([`config.${k}`, value(config[k])]);
  parts.push(
    ['defines', value(input.defines)],
    ['pool', value(input.pool)],
    ['isolate', value(input.isolate)],
  );
  const group = (
    label: string,
    paths: readonly string[],
    base = '',
    hash: (abs: string, name: string) => string = files.hash,
  ) => {
    const seen = new Map<string, string>();
    for (const p of paths) {
      const abs = base === '' ? p : join(base, p);
      seen.set(named(walked.root, abs), abs);
    }
    for (const n of [...seen.keys()].sort())
      parts.push([`${label} ${n}`, hash(seen.get(n)!, n)]);
  };
  const byDefault = defaultOnly(walked);
  const chain = followExtends(
    walked.files
      .filter((f) => /^tsconfig.*\.json$/.test(f.slice(f.lastIndexOf('/') + 1)))
      .map((f) => join(walked.root, f)),
    files,
  );
  group(
    'config file',
    input.configFile === undefined ? [] : [input.configFile],
  );
  group('config import', input.configImports);
  group('file', walked.files, walked.root, (abs, n) =>
    files.loading !== undefined && byDefault(n, abs)
      ? files.loading(abs)
      : files.hash(abs),
  );
  for (const u of walked.unreadable)
    parts.push([`unreadable ${u}`, UNREADABLE]);
  group('extends', chain.files);
  for (const n of chain.unreadable.map((p) => named(walked.root, p)).sort())
    parts.push([`unreadable extends ${n}`, UNREADABLE]);
  group('global setup', input.globalSetup);
  group('extra', input.extra);
  for (const a of addons) {
    parts.push([
      `addon ${a.name}`,
      a.tool === undefined
        ? value('')
        : toolPart(a.tool.dir, files, a.tool.entries),
    ]);
    for (const [n, h] of a.block?.parts ?? [])
      parts.push([`addon ${a.name}: ${n}`, h]);
    const byPath = new Map((a.block?.files ?? []).map((f) => [f.path, f]));
    group(`addon ${a.name} file`, [...byPath.keys()], '', (abs) => {
      const f = byPath.get(abs)!;
      return (
        f.hash ??
        (f.loading === true && files.loading !== undefined
          ? files.loading(abs)
          : files.hash(abs))
      );
    });
  }
  const key = sha(parts.map(([n, h]) => `${n}\t${h}\n`).join(''));
  return { key, parts };
}

/** The names of the parts that differ between two keys: changed, new, or gone. */
export function envChanges(before: EnvKey, after: EnvKey): string[] {
  if (before.key === after.key) return [];
  const old = new Map(before.parts);
  const now = new Map(after.parts);
  const out: string[] = [];
  for (const [n, h] of after.parts) if (old.get(n) !== h) out.push(n);
  for (const [n] of before.parts) if (!now.has(n)) out.push(n);
  return out;
}
