import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createRunnableDevEnvironment,
  resolveConfig,
  searchForWorkspaceRoot,
  version as viteVersion,
} from 'vite';
import type { RunnerTestFile } from 'vitest';
import {
  experimental_getRunnerTask,
  type Reporter,
  type TestCase,
  type TestModule,
  type TestProject,
  type TestSequencerConstructor,
  type TestSpecification,
  type Vitest,
} from 'vitest/node';
import { passDecision, settled, type Again } from './confirm';
import { decide, guard, rerun, type Plan, type Tripped } from './decide';
import { KEY, PROVIDED, decisionPath, type SpecDecision } from './decision';
import { disk, type Disk } from './disk';
import {
  addonKey,
  envChanges,
  envKey,
  hasher,
  keyGlobs,
  matcher,
  matches,
  plain,
  walk,
  type EnvInput,
  type EnvKey,
  type Hasher,
  type StatCache,
  type Walk,
} from './envkey';
import { knownGlobals } from './forms';
import { Hold } from './hold';
import { parse } from './parse';
import {
  fileOfUnit,
  record,
  toConfirm,
  treeMarks,
  uncovered,
  type FsFact,
  type Marks,
  type Result,
  type Settle,
  type SpecRecord,
} from './record';
import type { FileRecording, TestWindow } from './recorder';
import type { SelfTest } from './reads';
import { recording, type Recording } from './recording';
import {
  cachedSummary,
  dropLogs,
  cutTest,
  injectTree,
  raisedOutsideTests,
  rebuildTree,
  SNAPSHOT,
  storeTree,
  UNCHECKED,
  type StoreOptions,
  type StoredTask,
} from './report';
import { isCounts, Totals, type Counts } from './snapshots';
import { resolveAll, type Kept, type Pipeline } from './resolve';
import {
  combine,
  globTest,
  loadSettings,
  parseSettings,
  type Loaded,
  type Resolved,
  type Settings,
} from './settings';
import {
  budgetOf,
  checked,
  choose,
  inOrder,
  rechecked,
  saved,
  testsOf,
  shadowDecision,
  staleness,
  type Reported,
} from './shadow';
import {
  FORMAT as STORE_FORMAT,
  Store,
  fresh as askedFresh,
  storeDir,
  type Entry,
} from './store';
import { settingsRoot } from './workspace';
import type {
  Addon,
  Building,
  Built,
  Edges,
  Inside,
  NamedFile,
  ProjectPlatform,
} from './addon';
import { moveErrors } from './errors';
import { missingInternals, type Internal } from './internals';
import {
  Cancelled,
  Substitute,
  cancelledFile,
  failedFile,
  making,
  transplant,
} from './substitute';
import { hitCall } from './instrument';
import { specifiers, summarize, type FileSummary } from './summary';
import {
  globKey,
  READ,
  SOURCE_FACTS,
  tree,
  plainKey,
  type Project,
  type Target,
  type Tree,
  type TreeFacts,
} from './tree';
import { asideWords, envPart, otherWords, type Aside } from './words';

/** How a specifier written in a file resolves; paths relative to the root, with `/`. */
export type Resolver = (
  from: string,
  specifier: string,
  root: string,
) => Target;

/** What arrived from the workers for one spec file. */
export type Arrival = {
  project: string;
  moduleId: string;
  /** The file's path relative to the root, with `/`: the prefix of its marker keys. */
  key: string;
  /** The file's text when it ended, to turn vitest's locations into offsets. */
  text: string;
  recording: FileRecording | undefined;
  /** By vitest's test id. */
  windows: Map<string, TestWindow>;
  /** The fact of every path the file's run read, taken from the disk when it ended. */
  facts?: ReadonlyMap<string, string>;
  /** The file ran in another vite environment than the one the tool reads its project's code in. */
  elsewhere?: true;
};

const aside = (a: Aside) => asideWords(a);

type Phase = 'before' | 'after';

/** One named function of the settings, as every project that names it shares it. */
type Step = {
  phase: Phase;
  name: string;
  run: () => unknown;
  always: boolean;
  states: ProjectState[];
  /** The file that defines it: the settings file, or the project's config for its plugin options. */
  file: string | undefined;
};

/** The sentences the run prints, each from the table of words. */
export const WORDS = {
  aside: (why: string) => otherWords({ kind: 'aside', why }),
  skipped: (project: string, why: string) =>
    otherWords({ kind: 'project aside', project, why }),
  update: aside({ kind: 'update' }),
  changed: aside({ kind: 'changed' }),
  coverage: aside({ kind: 'coverage' }),
  watch: aside({ kind: 'watch' }),
  typecheck: (project: string) => aside({ kind: 'typecheck', project }),
  browser: (project: string) => aside({ kind: 'browser', project }),
  internals: (i: Internal) =>
    aside({ kind: 'internals', name: i.name, for: i.for }),
  lines: aside({ kind: 'lines' }),
  ids: aside({ kind: 'ids' }),
  names: aside({ kind: 'names' }),
  tags: aside({ kind: 'tags' }),
  tripped: (file: string, t: Tripped, why?: string, reported = false) =>
    otherWords({
      kind: 'tripped',
      file,
      guard: t.guard,
      about: t.about,
      ...(why === undefined ? {} : { why }),
      reported,
    }),
  notHeld: otherWords({ kind: 'not held' }),
  noReport: otherWords({ kind: 'no report' }),
  unknownEvent: (event: string) => otherWords({ kind: 'unknown event', event }),
  unrecorded: (file: string, why: string) =>
    otherWords({ kind: 'unrecorded', file, why }),
  vm: (project: string) => aside({ kind: 'vm', project }),
  deprecation: aside({ kind: 'deprecation' }),
  optimizer: (project: string) => aside({ kind: 'optimizer', project }),
  moduleRunner: (project: string) => aside({ kind: 'module runner', project }),
  resolver: aside({ kind: 'resolver' }),
  claimedTwice: (project: string, addons: readonly [string, string]) =>
    aside({ kind: 'claimed twice', project, addons }),
  unseenEdges: (project: string, addon: string, other: string) =>
    aside({ kind: 'unseen edges', project, addon, other }),
  builtFirst: aside({ kind: 'built first' }),
  blind: (missed: readonly string[]) => aside({ kind: 'blind', missed }),
  unmarked: (project: string, module: string) =>
    aside({ kind: 'unmarked', project, module }),
  unmarkedKept: (project: string, module: string) =>
    otherWords({ kind: 'unmarked', project, module }),
  noIsolate: (_project: string) =>
    otherWords({
      kind: 'said',
      says: otherWords({ kind: 'shared worker' }),
    }),
  alarm: otherWords({ kind: 'alarm' }),
  cacheOff: otherWords({ kind: 'cache off' }),
  notBuilt: (setting: string) =>
    otherWords({
      kind: 'said',
      says: otherWords({ kind: 'not built', setting }),
    }),
  flaky: (test: string) =>
    otherWords({ kind: 'said', says: otherWords({ kind: 'flaky', test }) }),
  mismatch: (test: string) =>
    otherWords({
      kind: 'said',
      says: otherWords({ kind: 'shadow mismatch', test }),
    }),
  depends: (test: string) =>
    otherWords({
      kind: 'said',
      says: otherWords({ kind: 'shadow depends', test }),
    }),
  verified: (runs: number) =>
    otherWords({ kind: 'said', says: otherWords({ kind: 'verified', runs }) }),
  stepRan: (phase: Phase, name: string) =>
    otherWords({ kind: 'step ran', phase, name }),
  stepSkipped: (phase: Phase, name: string) =>
    otherWords({ kind: 'step skipped', phase, name }),
  stepFailed: (phase: Phase, name: string, message: string) =>
    otherWords({ kind: 'step failed', phase, name, message }),
};

export const keyOf = (root: string, path: string) =>
  relative(root, path).split(sep).join('/');

/** The files an environment key hashes, from the workspace root: every record of the project depends on them. */
const envFiles = (env: EnvKey | undefined): string[] =>
  (env?.parts ?? []).flatMap(([name]) => {
    const p = envPart(name);
    return 'path' in p ? [p.path] : [];
  });

/** A unit's id with its path taken from `dir` instead of its project's root. */
const under = (dir: string, unit: string) =>
  dir === '' ? unit : unit.replace(/^([a-z]+:)?/, (kind) => `${kind}${dir}/`);

const EXTENSIONS = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
];

const packageName = (specifier: string) =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');

/** Relative specifiers to files of the project, with or without an extension or `/index`; anything else a package. */
export const relativeOnly: Resolver = (from, specifier, root) => {
  if (!specifier.startsWith('.'))
    return {
      k: 'package',
      name: packageName(specifier),
      key: '',
      inlined: false,
    };
  const base = join(root, dirname(from), specifier);
  const bases = [base, base.replace(/\.[cm]?js$/, '')];
  for (const b of bases)
    for (const end of [
      ...EXTENSIONS,
      ...EXTENSIONS.slice(1).map((e) => `/index${e}`),
    ]) {
      const path = `${b}${end}`;
      if (existsSync(path) && statSync(path).isFile())
        return { k: 'file', path: keyOf(root, path) };
    }
  return { k: 'missing' };
};

const SOURCE = /\.[cm]?[jt]sx?$/;
const DECLARATION = /\.d\.[cm]?ts$/;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    if (d.name === 'node_modules' || d.name.startsWith('.')) return [];
    const path = join(dir, d.name);
    if (d.isDirectory()) return sources(path);
    return SOURCE.test(d.name) && !DECLARATION.test(d.name) ? [path] : [];
  });
}

const sha = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/** Summaries kept between runs, by a hash of the file's bytes and of what they were made with. */
export type Summaries = {
  get(hash: string): FileSummary | undefined;
  keep(hash: string, summary: FileSummary): void;
};

export const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

type Sources = {
  project: Project;
  /** A file's summary by its path, made or taken from the kept ones once; `text` stands in for a file that is not on disk. */
  summaryOf(path: string, text?: string): FileSummary | undefined;
  /** The hash each summarized file's summary is kept by, by the file's key. */
  hashes: Map<string, string>;
  /** The text each summarized file had, by its key. */
  texts: Map<string, string>;
};

/** The spec and setup files a platform hands vitest, as keys from the root: given, not found by vitest's globs; and how its loader behaves. */
type Given = {
  specs: readonly string[];
  setup: readonly string[];
  facts: TreeFacts;
};

/** What summarizing a project's files takes from its config: `globals`, and vitest's question "is this a spec file"; and the project's edges hooks, in order of the add-on's name. */
export type Summarizing = {
  globals: boolean;
  spec?: (key: string, text: string) => boolean;
  setupFiles?: readonly string[];
  edges: readonly Edges[];
};

const summarizing = (
  p: TestProject,
  edges: readonly Edges[] = [],
): Summarizing => ({
  globals: p.config.globals,
  spec: (key, text) => p.matchesTestGlob(join(p.config.root, key), () => text),
  setupFiles: p.config.setupFiles,
  edges,
});

export function summarized(
  how: Summarizing,
  root: string,
  summaries: Summaries | undefined,
  version: string,
  given?: Given,
): Sources {
  const options = {
    known: knownGlobals(how.globals),
    runnerGlobals: how.globals,
    named: how.edges,
  };
  const ids = how.edges.map((e) => e.id);
  const memo = new Map<string, FileSummary | undefined>();
  const hashes = new Map<string, string>();
  const texts = new Map<string, string>();
  const summaryOf = (path: string, text?: string) => {
    const key = keyOf(root, path);
    if (memo.has(key)) return memo.get(key);
    let body = text;
    try {
      body ??= readFileSync(path, 'utf8');
    } catch {
      memo.set(key, undefined);
      return undefined;
    }
    const hash = sha(
      JSON.stringify(
        ids.length === 0
          ? [version, key, how.globals, body]
          : [version, key, how.globals, body, ids],
      ),
    );
    hashes.set(key, hash);
    texts.set(key, body);
    let summary = summaries?.get(hash);
    if (summary === undefined) {
      const parsed = parse(key, body);
      summary = parsed && summarize(parsed, options);
      if (summary !== undefined) summaries?.keep(hash, summary);
    }
    memo.set(key, summary);
    return summary;
  };
  const project: Project = {
    files: new Map(),
    resolve: new Map(),
    specs: given === undefined ? [] : [...given.specs],
    setup:
      given === undefined
        ? (how.setupFiles ?? []).map((f) => keyOf(root, real(f)))
        : [...given.setup],
    facts: factsOf(given?.facts ?? SOURCE_FACTS, how.edges),
  };
  for (const path of sources(root)) {
    const key = keyOf(root, path);
    const text = readFileSync(path, 'utf8');
    if (given === undefined && how.spec?.(key, text) === true)
      project.specs.push(key);
    project.files.set(key, summaryOf(path, text) ?? 'does not parse');
  }
  for (const key of given?.setup ?? [])
    if (!project.files.has(key))
      project.files.set(key, summaryOf(join(root, key)) ?? 'does not parse');
  return { project, summaryOf, hashes, texts };
}

/** A project with an edges hook names files beyond its imports, whatever its platform's facts say. */
const factsOf = (facts: TreeFacts, edges: readonly Edges[]): TreeFacts =>
  edges.length > 0 && !facts.named ? { ...facts, named: true } : facts;

/**
 * The files the summaries name, keyed by the naming file's key, a newline, the hook's `id`, a newline, the name as
 * written: each asked of the hook that named it, the first hook of an `id`.
 */
export function namedFiles(
  root: string,
  files: Project['files'],
  hooks: readonly Edges[],
): Map<string, NamedFile> {
  const out = new Map<string, NamedFile>();
  const byId = new Map<string, Edges>();
  for (const hook of hooks) if (!byId.has(hook.id)) byId.set(hook.id, hook);
  if (byId.size === 0) return out;
  for (const [key, s] of files) {
    if (s === 'does not parse') continue;
    for (const [id, named] of Object.entries(s.named ?? {})) {
      const hook = byId.get(id);
      if (hook === undefined) continue;
      for (const name of named.names)
        out.set(`${key}\n${id}\n${name}`, hook.file(root, key, name));
    }
  }
  return out;
}

/** The tree of every source file under the project's root, its imports resolved by `resolver`. */
export function projectTree(
  p: TestProject,
  resolver: Resolver,
  summaries?: Summaries,
  version = '',
  edges: readonly Edges[] = [],
): Tree {
  const root = real(p.config.root);
  const { project } = summarized(
    summarizing(p, edges),
    root,
    summaries,
    version,
  );
  for (const [key, summary] of project.files)
    for (const specifier of summary === 'does not parse'
      ? []
      : specifiers(summary))
      project.resolve.set(
        `${key}\n${specifier}`,
        resolver(key, specifier, root),
      );
  if (edges.length > 0) project.named = namedFiles(root, project.files, edges);
  return tree(project);
}

const CLIENT = new Set(['jsdom', 'happy-dom']);

/** The vite environment vitest runs the project's tests in, as it chooses one from the project's environment. */
export const environmentOf = (p: TestProject): string =>
  CLIENT.has(p.config.environment) && p.vite.environments['client']
    ? 'client'
    : 'ssr';

/**
 * Whether vitest gets the project's tests as other code than their files: the test environment's plugins
 * answer `load` for one of `files` (every spec file when none are given) with other text than the file's.
 * A `load` that throws, or none, cannot tell: yes.
 */
export async function builtFirst(
  p: TestProject,
  files?: readonly string[],
): Promise<boolean> {
  const container = p.vite.environments[environmentOf(p)]?.pluginContainer;
  if (container === undefined) return false;
  try {
    const asked = files ?? [...(await p.globTestFiles()).testFiles].sort();
    if (asked.length === 0) return false;
    if (typeof container.load !== 'function') return true;
    for (const file of asked) {
      const got = await container.load(file);
      const code = typeof got === 'string' ? got : got?.code;
      if (
        code !== undefined &&
        code !== null &&
        code !== readFileSync(file, 'utf8')
      )
        return true;
    }
    return false;
  } catch {
    return true;
  }
}

type Internals = {
  _resolver?: { shouldExternalize?: (id: string) => Promise<unknown> };
};

/** The run's own resolution and externalizing, or nothing when this vitest does not show them. */
export function pipelineOf(
  p: TestProject,
  summaryOf: (path: string) => FileSummary | undefined,
): Pipeline | undefined {
  const container = p.vite.environments[environmentOf(p)]?.pluginContainer;
  const externalize = (p as unknown as Internals)._resolver?.shouldExternalize;
  if (
    typeof container?.resolveId !== 'function' ||
    typeof externalize !== 'function'
  )
    return undefined;
  const resolver = (p as unknown as Internals)._resolver!;
  return {
    ask: async (specifier, importer) => {
      const got = await container.resolveId(specifier, importer);
      return got ? { id: got.id } : null;
    },
    externalized: async (id) =>
      typeof (await externalize.call(resolver, id)) === 'string',
    read: (path) => {
      try {
        return readFileSync(path);
      } catch {
        return undefined;
      }
    },
    specifiers: (path) => {
      const s = summaryOf(path);
      return s === undefined ? [] : specifiers(s);
    },
  };
}

const within = (dir: string, path: string) =>
  dir === '' || path === dir || path.startsWith(`${dir}/`);

const inDotFolder = (rel: string) =>
  rel
    .split('/')
    .slice(0, -1)
    .some((s) => s.startsWith('.'));

/**
 * Every file, of any extension, under the project root and under each folder that holds a file reached
 * beyond it, `node_modules` and dot folders left out: what kept answers are valid beside. None when a
 * folder lies beyond the walk, whose files are then not seen.
 */
export function listing(
  all: Walk,
  root: string,
  reached: readonly string[],
  links: Links,
): string | undefined {
  const seen = listed(all, root, reached, links);
  return seen && sha(JSON.stringify([seen.dirs, seen.files, seen.links]));
}

/** The symbolic links under a folder of the workspace, by path from its root, each with its own text. */
type Links = (dir: string) => readonly (readonly [string, string])[];

/**
 * Every symbolic link under `dir`, to a file or to a folder, with the text it holds: a folder link is
 * listed and not followed; `node_modules` and dot folders below `dir` are left out, as the listing has them.
 */
export function linksUnder(
  root: string,
  dir: string,
): (readonly [string, string])[] {
  const out: [string, string][] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const at = stack.pop()!;
    let names;
    try {
      names = readdirSync(join(root, at), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of names) {
      if (d.name === 'node_modules') continue;
      const rel = at === '' ? d.name : `${at}/${d.name}`;
      if (d.isSymbolicLink()) {
        let text: string;
        try {
          text = readlinkSync(join(root, rel));
        } catch {
          text = '';
        }
        out.push([rel, text]);
      } else if (d.isDirectory() && !d.name.startsWith('.')) stack.push(rel);
    }
  }
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

const below = (outer: string, inner: string) =>
  outer !== inner &&
  within(outer, inner) &&
  !(outer === '' ? inner : inner.slice(outer.length + 1))
    .split('/')
    .some((s) => s.startsWith('.') || s === 'node_modules');

export function listed(
  all: Walk,
  root: string,
  reached: readonly string[],
  links: Links,
):
  | { dirs: string[]; files: string[]; links: (readonly [string, string])[] }
  | undefined {
  const dirs = [root, ...reached.map((k) => dirname(join(root, k)))].map((d) =>
    keyOf(all.root, d),
  );
  if (dirs.some((d) => d === '..' || d.startsWith('../'))) return undefined;
  const files = all.files.filter((f) =>
    dirs.some(
      (d) => within(d, f) && !inDotFolder(d === '' ? f : f.slice(d.length + 1)),
    ),
  );
  const unique = [...new Set(dirs)].sort();
  const found = new Map<string, string>();
  for (const d of unique)
    if (!unique.some((o) => below(o, d)))
      for (const [path, text] of links(d)) found.set(path, text);
  return {
    dirs: unique,
    files,
    links: [...found].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

/** An import a transform wrote, as a specifier of the file: none for a package, `import` taken off the query. */
function globUrl(url: string): string[] {
  if (url.includes('/node_modules/') || url.startsWith('\0')) return [];
  const [path, query] = url.split(/\?(.*)/s);
  const rest = (query ?? '')
    .split('&')
    .filter((p) => p !== '' && p !== 'import');
  return [rest.length === 0 ? path! : `${path}?${rest.join('&')}`];
}

/**
 * The key of an import of code a pipeline served, from the url its import analysis wrote: none for a package,
 * a builtin, a virtual id or vite's client; `import` and `t=` taken off the query.
 */
function servedKey(root: string, url: string): string[] {
  if (/^(\0|\/@id\/__x00__|\/@vite\/)/.test(url)) return [];
  const [raw, query] = url.split(/\?(.*)/s) as [string, string | undefined];
  let path: string;
  if (raw.startsWith('/@fs/')) {
    const rest = raw.slice('/@fs/'.length);
    path = isAbsolute(rest) ? rest : `/${rest}`;
  } else if (raw.startsWith('/@id/')) path = raw.slice('/@id/'.length);
  else if (raw.startsWith('/')) path = join(root, raw);
  else return [];
  if (!isAbsolute(path) || path.split(sep).includes('node_modules')) return [];
  const rest = (query ?? '')
    .split('&')
    .filter((p) => p !== '' && p !== 'import' && !p.startsWith('t='));
  return [`${keyOf(root, path)}${rest.length > 0 ? `?${rest.join('&')}` : ''}`];
}

/** vite's rule for a CSS module request, which vite does not export. */
const CSS_MODULE =
  /\.module\.(css|less|sass|scss|styl|stylus|pcss|postcss|sss)(?:$|\?)/;

type Hook = (this: unknown, code: string, id: string) => unknown;

/**
 * Whether vitest leaves a CSS file unprocessed, as its own `vitest:css-disable` plugin answers: it empties
 * such a file. Without that plugin every file counts as processed.
 */
function cssSkipped(
  plugins: readonly { name: string; transform?: unknown }[],
): (id: string) => Promise<boolean> {
  const hook = plugins.find((p) => p.name === 'vitest:css-disable')?.transform;
  const fn = (
    typeof hook === 'function'
      ? hook
      : (hook as { handler?: unknown } | undefined)?.handler
  ) as Hook | undefined;
  return async (id) => {
    if (typeof fn !== 'function') return false;
    const got = (await fn.call({}, '', id)) as { code?: unknown } | undefined;
    return got?.code === '';
  };
}

/**
 * The hash of what the environment's own transform makes of a module now; one that matches no other when
 * the transform fails, so nothing made under it is reused.
 */
async function made(
  env: {
    transformRequest(id: string): Promise<{ code: string } | null>;
    moduleGraph: {
      getModuleById(id: string): unknown;
      invalidateModule(mod: never): void;
    };
  },
  id: string,
): Promise<string | undefined> {
  try {
    const got = await env.transformRequest(id);
    return got === null ? undefined : sha(JSON.stringify(['made', got.code]));
  } catch {
    return sha(JSON.stringify(['made', 'failed', randomUUID()]));
  } finally {
    const mod = env.moduleGraph.getModuleById(id);
    if (mod !== undefined) env.moduleGraph.invalidateModule(mod as never);
  }
}

const isObject = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x);

const UNDEFINED = '$undefined';

/** An input of the key as JSON keeps it: a config field set to `undefined`, which the key has a part for, kept by a mark. */
export function stored(input: EnvInput): Inside {
  const { addons: _, ...rest } = input;
  const config: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input.config))
    config[k] = v === undefined ? { [UNDEFINED]: true } : plain(v);
  return { ...(plain(rest) as Inside), config };
}

/** A stored input of the key as the key takes it. */
export function unstored(input: Inside): Inside {
  const config: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input.config))
    config[k] = isObject(v) && v[UNDEFINED] === true ? undefined : v;
  return { ...input, config };
}

/** The folder of the tool's own modules as they are loaded: its source folder, its built folder, or the installed package's. */
export const TOOL_DIR = dirname(fileURLToPath(import.meta.url));

/** What a project's `alwaysRun` and `wholeFile` globs say, matched on paths from the workspace root. */
export type Globs = {
  notes: string[];
  marks(t: Tree): Marks;
  wholeFile(key: string): boolean;
};

export function globsOf(
  settings: Pick<Resolved, 'alwaysRun' | 'wholeFile'>,
  workspace: string,
  root: string,
): Globs {
  const always = globTest('alwaysRun', settings.alwaysRun, workspace);
  const whole = globTest('wholeFile', settings.wholeFile, workspace);
  const offset = keyOf(workspace, root);
  const fromWorkspace = (key: string) =>
    offset === '' ? key : `${offset}/${key}`;
  return {
    notes: [...always.notes, ...whole.notes],
    marks: (t) =>
      settings.alwaysRun.length === 0
        ? treeMarks(t)
        : treeMarks(t, (key) => always.test(fromWorkspace(key))),
    wholeFile: (key) =>
      settings.wholeFile.length > 0 && whole.test(fromWorkspace(key)),
  };
}

/** The core's own platform: vitest loads the project's source from disk. */
function ownPlatform(state: ProjectState): ProjectPlatform {
  return {
    get root() {
      return state.project.config.root;
    },
    pipeline: 'vitest',
    facts: SOURCE_FACTS,
    keysTransforms: true,
    reportsOutside: true,
    build: (i) => state.buildFromSource(i),
  };
}

/** One project of the invocation, as one plugin object configured it. */
export class ProjectState {
  /** The runner is set and the project's files are instrumented. */
  readonly recorded: boolean;
  /** Why the tool leaves the project out of this invocation: its files all run and nothing of it is kept. */
  skipped: string | undefined;
  /** The tree is being built and asks the pipeline to transform files: the tool's own transform stands aside. */
  probing = false;
  /** The hash of each tree file's summary, by its key: what the files a plugin read are kept by. */
  hashes: Map<string, string> | undefined;
  /** Modules no run has told what a plugin read for: their transform cache key says so. */
  readonly unknownReads = new Set<string>();
  /** What a plugin read for modules transformed while the tree was built, by summary hash. */
  readonly readsFound = new Map<string, string[]>();
  /**
   * Every import of the tree that is not source and every file a plugin read, by its key (path and query; a
   * read's key starts with `READ`), with the hash its own list of read files is kept by: its key, its bytes and
   * the tool's version. Never a summary's hash, also for a read of a file the tree holds as a module.
   */
  readonly others = new Map<string, string>();
  /** The plugin-read files of imports that are not source, as this decision took them from the store. */
  readonly otherLists = new Map<string, string[]>();
  /** Each CSS module the tree reached, by its key, with the hash of what the pipeline made of it; none when it is not processed. */
  private readonly made = new Map<string, string | undefined>();
  private built: Tree | undefined;
  treeMs: number | undefined;
  /** The key the project's records are made under, once the run knows its global setup's files. */
  env: EnvKey | undefined;
  /** The answers of this decision to keep, and the listing they were made beside. */
  resolved: { kept: Kept; listing: string } | undefined;
  private real: string | undefined;
  /** The settings of the project: its plugin options over the root settings file. */
  settings: Resolved = combine(undefined, undefined);
  private loaded: Loaded | undefined;
  private own: Settings = {};
  private globbed: Globs = globsOf(combine(undefined, undefined), '', '');
  private offset = '';
  /** How the project's run is put together. Not read-only: two of the tool's own specs put `marks` on it. */
  platform: ProjectPlatform;
  /** The step before the build saw nothing move and this run's key moved: nothing stored is used. */
  distrusted = false;

  /** The tree, when it was built. */
  builtTree(): Tree | undefined {
    return this.built;
  }

  /**
   * The first module of this project the run served without every mark the tool puts in it: of each module the
   * tree marks, the served code must call the recorder for each of its functions. `undefined` when every one does.
   */
  servedUnmarked(): string | undefined {
    // An addon's platform marks the code it builds itself, and answers for what it could not mark.
    if (this.addon !== undefined) return undefined;
    const t = this.built;
    const env = this.project.vite.environments[environmentOf(this.project)];
    if (t === undefined || env === undefined) return undefined;
    const fns = new Map<string, string[]>();
    for (const k of t.fnUnit.keys()) {
      const path = k.slice(0, k.lastIndexOf(':'));
      const list = fns.get(path);
      if (list === undefined) fns.set(path, [k]);
      else list.push(k);
    }
    for (const mod of env.moduleGraph.idToModuleMap.values()) {
      const code = mod.transformResult?.code;
      if (code == null || mod.id == null || !isAbsolute(mod.id)) continue;
      const key = keyOf(this.root, mod.id);
      const summary = t.p.files.get(key);
      if (summary === undefined || summary === 'does not parse') continue;
      if (summary.coarse) continue;
      if ((fns.get(key) ?? []).some((k) => !code.includes(hitCall(k))))
        return key;
    }
    return undefined;
  }

  constructor(
    readonly session: Session,
    readonly project: TestProject,
    readonly arrivals: Arrival[],
    private readonly resolver: Resolver | undefined,
    private readonly version: string,
    recorded: boolean,
    platform?: ProjectPlatform,
    /** The add-on whose platform answers for the project. */
    readonly addon?: Addon,
  ) {
    this.recorded = recorded;
    this.platform = platform ?? ownPlatform(this);
  }

  get name(): string {
    return this.project.name;
  }

  /** The tool decides for the project's files and keeps what they give. */
  get decided(): boolean {
    return this.recorded && this.skipped === undefined;
  }

  /** The edges hook of each add-on the project lists, and of the one whose platform answers for it, in order of name. */
  edges(): readonly Edges[] {
    const all = [...this.settings.addons];
    const a = this.addon;
    if (a !== undefined && !all.some((x) => x.name === a.name)) all.push(a);
    return all
      .sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
      .flatMap((x) => {
        const e = x.edges;
        if (e === undefined) return [];
        return [
          {
            id: e.id,
            names: (parsed) => addonCall(x.name, () => e.names(parsed)),
            file: (root, from, name) => e.file(root, from, name),
          } satisfies Edges,
        ];
      });
  }

  /** The project's root as a real path: the pipeline answers real paths. */
  get root(): string {
    return (this.real ??= real(this.platform.root));
  }

  /** Takes the project's settings; globs are matched on paths from the workspace root. */
  settle(
    loaded: Loaded,
    settings: Resolved,
    workspace: string,
    own: Settings = {},
  ) {
    this.loaded = loaded;
    this.settings = settings;
    this.own = own;
    this.globbed = globsOf(settings, workspace, this.root);
    this.offset = keyOf(workspace, this.root);
  }

  /** The name of the root settings file the run loaded; none when the root has none. */
  get settingsFile(): string | undefined {
    return this.loaded?.path === undefined
      ? undefined
      : basename(this.loaded.path);
  }

  /** The file that defines a step the project names. */
  definedIn(phase: Phase, name: string): string | undefined {
    return this.own[phase]?.[name] !== undefined
      ? this.project.vite.config.configFile
      : this.loaded?.path;
  }

  /** The project's root as a path from the workspace root. */
  get place(): string {
    return this.offset;
  }

  /** The glob notes of the project's settings. */
  notes(): string[] {
    return this.globbed.notes;
  }

  /** The marks a decision of the project takes: the tree's, and the files `alwaysRun` matches. */
  marks(t: Tree): Marks {
    return this.globbed.marks(t);
  }

  /** `wholeFile` matches the spec file. */
  wholeFile(key: string): boolean {
    return this.globbed.wholeFile(key);
  }

  private lent(): ProjectState | undefined {
    const lent = this.session.owner?.states.get(this.name);
    return lent !== undefined && lent.root === this.root ? lent : undefined;
  }

  tree(): Tree {
    this.built ??= this.lent()?.tree();
    if (this.built === undefined && this.recorded && !this.resolver)
      throw new Error(
        `alibi: the tree of project "${this.name}" was asked for before the run resolved its imports`,
      );
    if (this.built === undefined) {
      const start = performance.now();
      this.built = projectTree(
        this.project,
        this.resolver ?? relativeOnly,
        this.session.summaries(),
        this.version,
        this.edges(),
      );
      this.treeMs = performance.now() - start;
    }
    return this.built;
  }

  /** Builds the tree through the project's platform, where the run can wait for it. */
  async build(): Promise<void> {
    const lent = this.lent();
    if (lent !== undefined) this.platform.borrow?.(lent.platform);
    if (this.built !== undefined || lent !== undefined) return;
    if (!this.recorded) return;
    const s = this.session;
    const ctx = await s.context();
    const got = await this.platform.build({
      ctx,
      summaries: () => s.summaries(),
      key: () =>
        ctx === undefined
          ? ''
          : envKey(this.envInput([]), ctx.keys, ctx.hashes).key,
      inside: () => stored(this.insideInput([])),
      pipeline: (summaryOf) => pipelineOf(this.project, summaryOf),
      measure: (parts) => s.measure(parts),
      edges: this.edges(),
    });
    if (got === undefined) return;
    if (!got.resolver) {
      s.skip(this, WORDS.resolver);
      this.built = got.tree;
      return;
    }
    this.hashes = got.hashes;
    this.built = got.tree;
    if (got.resolved !== undefined) this.resolved = got.resolved;
    this.treeMs = got.ms;
  }

  /** The tree of the project, its named files filled first when it has edges hooks: a plugin's reads can add files. */
  private treeOf(project: Project, edges: readonly Edges[]): Tree {
    if (edges.length > 0)
      project.named = namedFiles(this.root, project.files, edges);
    return tree(project);
  }

  /**
   * Builds the tree with the run's own resolution: the answers kept from the last decision are reused while
   * the key and the listing of files are the same.
   */
  async buildFromSource(i: Building): Promise<Built | undefined> {
    const s = this.session;
    const builtFirstAside = (): Built => {
      s.skip(this, WORDS.builtFirst);
      this.built = projectTree(
        this.project,
        relativeOnly,
        s.summaries(),
        this.version,
        i.edges,
      );
      return { tree: this.built, resolver: false };
    };
    if (await builtFirst(this.project)) return builtFirstAside();
    if (this.resolver !== undefined) return undefined;
    const ctx = i.ctx;
    const start = performance.now();
    const src = summarized(
      summarizing(this.project, i.edges),
      this.root,
      s.summaries(),
      this.version,
    );
    const pipeline = pipelineOf(this.project, (path) => src.summaryOf(path));
    if (pipeline === undefined) {
      s.skip(this, WORDS.resolver);
      this.built = projectTree(
        this.project,
        relativeOnly,
        s.summaries(),
        this.version,
        i.edges,
      );
      return { tree: this.built, resolver: false };
    }
    const summarizedAt = performance.now();
    const env =
      ctx === undefined ? '' : envKey(this.envInput([]), ctx.keys, ctx.hashes);
    const keyedAt = performance.now();
    const stored = ctx && s.store.resolutions(this.name);
    const kept =
      ctx !== undefined &&
      stored !== undefined &&
      typeof env !== 'string' &&
      stored.env === env.key &&
      s.store.listing(this.name) ===
        listing(ctx.all, this.root, stored.reached, ctx.links)
        ? stored
        : undefined;
    const files = src.project.files;
    const pairs: [string, string][] = [];
    for (const [key, summary] of files)
      if (summary !== 'does not parse')
        for (const specifier of specifiers(summary))
          pairs.push([key, specifier]);
    const globbedAt = performance.now();
    const globs = await this.globs(files);
    for (const [key, list] of globs)
      for (const url of list)
        pairs.push([key.slice(0, key.indexOf('\n')), url]);
    src.project.globs = globs;
    s.measure({ globs: performance.now() - globbedAt });
    const res = await resolveAll({
      root: this.root,
      workspace: ctx?.workspace ?? s.workspaceOf(this.root),
      env: typeof env === 'string' ? env : env.key,
      files: [...files.keys()],
      pairs,
      pipeline,
      ...(kept === undefined ? {} : { kept }),
    });
    const resolvedAt = performance.now();
    for (const key of res.reached)
      files.set(key, src.summaryOf(join(this.root, key)) ?? 'does not parse');
    src.project.resolve = res.targets;
    if (await builtFirst(this.project, await this.unasked(files.keys())))
      return builtFirstAside();
    const madeAt = performance.now();
    const css = await this.make(res.targets);
    s.measure({ 'css modules': performance.now() - madeAt });
    const seen = ctx && listed(ctx.all, this.root, res.reached, ctx.links);
    if (seen !== undefined)
      src.project.listing = seen.files.map((f) =>
        keyOf(this.root, join(ctx!.all.root, f)),
      );
    this.hashes = src.hashes;
    const reads = new Map<string, string[]>();
    src.project.reads = reads;
    const others = this.others;
    const hashOf = (key: string) => src.hashes.get(key) ?? others.get(key);
    const unknown: string[] = [];
    const learn = (keys: Iterable<string>) => {
      for (const key of keys) {
        const hash = hashOf(key);
        const list = hash === undefined ? undefined : s.store.watched(hash);
        if (list === undefined) unknown.push(key);
        else {
          this.useReads(src.project, key, list);
          if (others.has(key)) this.otherLists.set(hash!, list);
        }
      }
      return this.newOthers(src.project);
    };
    for (let next = learn(files.keys()); next.length > 0;) next = learn(next);
    for (const [pair, target] of css) src.project.resolve.set(pair, target);
    this.built = this.treeOf(src.project, i.edges);
    const readAt = performance.now();
    for (
      let asking = stored === undefined ? [] : [...unknown];
      asking.length > 0;
    ) {
      const found = await this.readsNow(asking, this.built);
      for (const [key, list] of found) {
        this.useReads(src.project, key, list);
        this.readsFound.set(hashOf(key)!, list);
      }
      this.built = this.treeOf(src.project, i.edges);
      const before = unknown.length;
      for (let next = this.newOthers(src.project); next.length > 0;)
        next = learn(next);
      asking = unknown.slice(before);
      if (asking.length > 0) this.built = this.treeOf(src.project, i.edges);
    }
    for (const key of unknown)
      if (!reads.has(key) && !this.readsFound.has(hashOf(key) ?? ''))
        this.unknownReads.add(key);
    s.measure({ 'plugin reads': performance.now() - readAt });
    const now = performance.now();
    const after = ctx && listing(ctx.all, this.root, res.reached, ctx.links);
    if (after !== undefined) this.resolved = { kept: res.kept, listing: after };
    this.treeMs = now - start;
    s.measure({
      summaries: summarizedAt - start,
      key: keyedAt - summarizedAt,
      resolutions: resolvedAt - keyedAt,
      tree: now - resolvedAt,
      asked: res.asked,
    });
    return {
      tree: this.built,
      resolver: true,
      hashes: src.hashes,
      resolved: this.resolved,
      ms: this.treeMs,
    };
  }

  /** The tree's files that `builtFirst` did not ask about as spec files, by their paths. */
  private async unasked(keys: Iterable<string>): Promise<string[]> {
    let specs: string[];
    try {
      specs = [...(await this.project.globTestFiles()).testFiles];
    } catch {
      specs = [];
    }
    const asked = new Set(specs.map((f) => keyOf(this.root, real(f))));
    return [...keys]
      .filter((key) => !asked.has(key))
      .sort()
      .map((key) => join(this.root, key));
  }

  /**
   * The answers that are CSS modules the pipeline processes, each with the hash of what the pipeline's own
   * transform makes of it now: it holds what the module takes from other files, which no graph edge shows.
   */
  private async make(
    targets: ReadonlyMap<string, Target>,
  ): Promise<Map<string, Target>> {
    const out = new Map<string, Target>();
    const env = this.project.vite.environments[environmentOf(this.project)];
    if (typeof env?.transformRequest !== 'function') return out;
    const skipped = cssSkipped(env.config.plugins);
    const byKey = this.made;
    this.probing = true;
    try {
      for (const [pair, t] of targets) {
        if (t.k !== 'other') continue;
        const key = `${t.path}${t.query}`;
        if (!CSS_MODULE.test(key)) continue;
        if (!byKey.has(key)) {
          const id = `${join(this.root, t.path)}${t.query}`;
          byKey.set(key, (await skipped(id)) ? undefined : await made(env, id));
        }
        const hash = byKey.get(key);
        if (hash !== undefined) out.set(pair, { ...t, hash });
      }
    } finally {
      this.probing = false;
    }
    return out;
  }

  /**
   * What the transform cache key of a CSS module holds: the hash of what the pipeline made of it, a constant
   * for one it does not process, `false` (not to be cached) for one the tree never reached; nothing for
   * any other file.
   */
  cssKey(key: string): string | false | undefined {
    if (!CSS_MODULE.test(key)) return undefined;
    const lent = this.lent();
    if (lent !== undefined) return lent.cssKey(key);
    if (!this.made.has(key)) return false;
    return this.made.get(key) ?? 'not processed';
  }

  /** The imports that are not source and the files a plugin read the project's answers now hold and `others` did not. */
  private newOthers(project: Project): string[] {
    const fresh: string[] = [];
    for (const [pair, t] of project.resolve) {
      if (t.k !== 'other') continue;
      const at = pair.indexOf('\n');
      const read =
        project.reads?.get(pair.slice(0, at))?.includes(pair.slice(at + 1)) ===
        true;
      const key = `${read ? READ : ''}${t.path}${t.query}`;
      if (this.others.has(key)) continue;
      this.others.set(
        key,
        sha(JSON.stringify([this.version, 'other', key, t.hash])),
      );
      fresh.push(key);
    }
    return fresh;
  }

  /** A module's plugin-read files, each an import that is not source, by the file's bytes now. */
  private useReads(project: Project, key: string, list: readonly string[]) {
    if (list.length === 0) return;
    project.reads?.set(key, [...list]);
    for (const f of list) {
      const [path, query] = f.split(/(?=\?)/s);
      let bytes: Buffer | undefined;
      try {
        bytes = readFileSync(join(this.root, path!));
      } catch {
        bytes = undefined;
      }
      project.resolve.set(
        `${key}\n${f}`,
        bytes === undefined
          ? { k: 'missing' }
          : {
              k: 'other',
              path: path!,
              query: query ?? '',
              hash: createHash('sha256').update(bytes).digest('hex'),
            },
      );
    }
  }

  /** What a plugin read for these modules, from the pipeline's own transform of each now. */
  private async readsNow(
    keys: readonly string[],
    t: Tree,
  ): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    const env = this.project.vite.environments[environmentOf(this.project)];
    if (typeof env?.transformRequest !== 'function') return out;
    this.probing = true;
    try {
      for (const key of keys) {
        const id = join(this.root, plainKey(key));
        try {
          // As vitest's own fetch does: a `load` hook's `addWatchFile` is kept only on a module the graph has.
          await env.moduleGraph.ensureEntryFromUrl(id);
          await env.transformRequest(id);
          const list = this.unpredicted(key, t);
          if (list !== undefined) out.set(key, list);
        } catch {
          continue;
        } finally {
          const mod = env.moduleGraph.getModuleById(id);
          if (mod !== undefined) env.moduleGraph.invalidateModule(mod);
        }
      }
    } finally {
      this.probing = false;
    }
    return out;
  }

  /**
   * What a transformed module depends on beyond what its own text leads the tree to, each to be taken by its
   * bytes: every file a plugin reported reading (`addWatchFile`), whether or not the module also imports it,
   * and every import of the code the pipeline served that the tree does not predict. For a read or another
   * import that is not source there is no prediction: every import of its served code and every file it
   * reported. Virtual ids (the helpers a transform injects, `\0@oxc-project+runtime…`), ids that are no path,
   * and packages are none. Without the served code's imports, the module graph's edges the tree does not
   * expect. `undefined` for a module the run did not transform.
   */
  unpredicted(key: string, t: Tree): string[] | undefined {
    const path = plainKey(key);
    // A CSS module's key is the hash of what the pipeline made of it, which covers every file it takes from.
    if (!key.startsWith(READ) && this.made.get(path) !== undefined) return [];
    const env = this.project.vite.environments[environmentOf(this.project)];
    const mod = env?.moduleGraph.getModuleById(join(this.root, path));
    if (mod === undefined || mod.transformResult == null) return undefined;
    const own = key.startsWith(READ) ? new Set<string>() : t.ownEdges(key);
    const self = path.split('?')[0]!;
    const imported = new Set<string>();
    for (const m of mod.importedModules) {
      const id = m.id ?? m.file;
      if (id == null || id.startsWith('\0') || !isAbsolute(id)) continue;
      if (id.split(sep).includes('node_modules')) continue;
      imported.add(keyOf(this.root, id));
    }
    const result = mod.transformResult;
    if (result.deps === undefined) {
      const expected = key.startsWith(READ) ? own : t.expected(key);
      return [...imported].filter((k) => k !== self && !expected.has(k)).sort();
    }
    const served = new Set(
      [...result.deps, ...(result.dynamicDeps ?? [])].flatMap((url) =>
        servedKey(this.root, url),
      ),
    );
    const out = new Set<string>();
    for (const k of imported) if (!served.has(k)) out.add(k);
    for (const k of served) if (!own.has(k)) out.add(k);
    out.delete(self);
    out.delete(path);
    return [...out].sort();
  }

  /**
   * The imports each `import.meta.glob` of a file became, from the pipeline's own transform of the file: an
   * eager glob's in its static imports, a lazy one's in its dynamic ones, every glob of a kind in a file given
   * all of that kind (vite says nothing of which call made which). A file the pipeline cannot transform gives
   * no entry, and the tree runs whatever loads it whole.
   */
  private async globs(files: Project['files']): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    const env = this.project.vite.environments[environmentOf(this.project)];
    if (typeof env?.transformRequest !== 'function') return out;
    this.probing = true;
    try {
      for (const [key, summary] of files) {
        if (summary === 'does not parse') continue;
        const readable = summary.globs.filter((g) => !g.unreadable);
        if (readable.length === 0) continue;
        const id = join(this.root, key);
        let got: { deps?: string[]; dynamicDeps?: string[] } | null;
        try {
          got = await env.transformRequest(id);
        } catch {
          continue;
        } finally {
          const mod = env.moduleGraph.getModuleById(id);
          if (mod !== undefined) env.moduleGraph.invalidateModule(mod);
        }
        if (got === null) continue;
        const urls = (list: string[] | undefined) =>
          [...new Set((list ?? []).flatMap(globUrl))].sort();
        const eager = urls(got.deps);
        const lazy = urls(got.dynamicDeps);
        for (const g of readable)
          out.set(globKey(key, g), g.eager ? eager : lazy);
      }
    } finally {
      this.probing = false;
    }
    return out;
  }

  /**
   * What the project's environment key is made of; `globalSetup` the files of its global setup's closure. The
   * add-ons that take part: the one whose platform answers, with its block, and each other listed one that gives `edges`.
   */
  envInput(globalSetup: readonly string[]): EnvInput {
    const a = this.addon;
    const addons = [
      ...(a === undefined
        ? []
        : [addonKey(a, this.platform.key?.(this.built), true)]),
      ...this.settings.addons
        .filter((x) => x.edges !== undefined && x.name !== a?.name)
        .map((x) => addonKey(x, undefined, false)),
    ];
    return {
      ...this.insideInput(globalSetup),
      ...(addons.length === 0 ? {} : { addons }),
    };
  }

  /** The part of the key only the run itself knows: vitest's resolved config, versions and files. */
  insideInput(globalSetup: readonly string[]): Inside {
    const p = this.project;
    const config = p.serializedConfig as unknown as Record<string, unknown>;
    const own = p.vite.config;
    const top = p.vitest.vite.config;
    const tsconfig = (own as { tsconfig?: unknown }).tsconfig;
    return {
      alibi: this.version,
      format: STORE_FORMAT,
      vitest: p.vitest.version,
      vite: viteVersion,
      node: process.version,
      pipeline: this.platform.pipeline,
      tool: TOOL_DIR,
      config,
      defines: String(config['serializedDefines'] ?? ''),
      pool: p.config.pool,
      isolate: p.config.isolate,
      configFile: own.configFile,
      configImports: [
        ...new Set([
          ...(top.configFileDependencies ?? []),
          ...(own.configFileDependencies ?? []),
        ]),
      ],
      globalSetup,
      extra: [
        ...(typeof tsconfig === 'string'
          ? [join(p.config.root, tsconfig)]
          : []),
        ...(this.loaded?.path === undefined
          ? []
          : [this.loaded.path, ...this.loaded.dependencies]),
      ],
    };
  }

  /** Where replaying some tests of a file, and running it again in full when a guard trips, is measured. */
  part(): boolean {
    return (
      this.project.config.pool === 'forks' &&
      this.project.config.isolate === true &&
      (this.session.vitest.config.bail ?? 0) === 0
    );
  }

  /** A worker may carry modules from one spec file to the next: nothing of the project is reused. */
  shares(): boolean {
    const c = this.project.config;
    return c.isolate === false && (c.pool === 'forks' || c.pool === 'threads');
  }

  /** A hash of every binding some file of the project writes. */
  watchedHash(): string {
    this.watched ??= sha(JSON.stringify([...this.tree().watchedSet()].sort()));
    return this.watched;
  }

  private watched: string | undefined;
}

/** The files of a global setup and everything they imported in the main process, `node_modules` left out. */
function setupClosure(p: TestProject): string[] {
  const graph = p.vite.environments['__vitest__']?.moduleGraph;
  const out = new Set<string>();
  const queue = [...(p.config.globalSetup ?? [])].map((f) => real(f));
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (out.has(file) || file.split(sep).includes('node_modules')) continue;
    out.add(file);
    for (const m of graph?.getModulesByFile(file) ?? [])
      for (const d of m.importedModules)
        if (d.file !== null && d.file !== undefined) queue.push(d.file);
  }
  return [...out].sort();
}

const SESSION = Symbol.for('@mmstack/alibi.session');
const ROOT_SETTINGS = Symbol.for('@mmstack/alibi.root-settings');

/**
 * `decide` is the tool. `record` only records: no store is read or written,
 * nothing is decided, no line is printed. Not a setting: the tool's own tests
 * of the recorder use it, and so does a full run of one file in a second instance.
 */
export type Mode = 'decide' | 'record';

type Planned = {
  state: ProjectState;
  key: string;
  plan: Plan;
  entry: Entry | undefined;
  pattern: RegExp | string | undefined;
  /** `testOutput` is on and the entry was made without what its tests printed: the file runs once to keep it. */
  noOutput: boolean;
};

type Ended = { cancelling: boolean; arrival: Arrival };

type Settled =
  | { entry: Entry }
  | { tripped: Tripped; why?: string; reported?: boolean }
  | { failed: string }
  | undefined;

/** What the deciding step answers for one spec file, before a run. */
export type Previewed = {
  project: string;
  moduleId: string;
  /** `undefined`: the tool does not decide for the file, and it runs as without the tool. */
  plan: Plan | undefined;
  entry: Entry | undefined;
  /** The project's workers carry modules from one spec file to the next. */
  shares: boolean;
  /** Why the tool leaves the file's project out of this invocation. */
  skipped?: string;
  /** The names of the environment's parts that changed since the record was made. */
  env?: string[];
  /** The file runs because its entry holds no console output and `testOutput` is on. */
  noOutput?: boolean;
  /** `cacheFailures` is off for the project. */
  failuresOff?: true;
};

/** `aside`: the tool stands aside for the whole invocation, and every file runs. `uncovered`: the lines about changes no test covers. */
export type Preview = {
  aside?: string;
  files: Previewed[];
  uncovered?: string[];
};

/** A file that ran in part, a guard tripped, and a full run of it in a second instance replaced its report. */
export type Replaced = { key: string; guard: Tripped['guard']; ms: number };

/**
 * A second pass of a file's fresh failures: the tests it ran, what came back the same and what did not, how
 * long it took, and whether the file's report was still held. `ran: false`: it could not run.
 */
export type Confirmed = {
  key: string;
  tests: string[];
  repeated: string[];
  flipped: string[];
  held: boolean;
  ran: boolean;
  ms: number;
};

/**
 * One shadow pass of a file reported from the store: whether it ran every test, the tests it ran, those whose
 * stored result it compared and those that gave another, its estimate and its measured time. `ran: false`: it
 * could not run.
 */
export type ShadowPass = {
  key: string;
  whole: boolean;
  tests: string[];
  checked: string[];
  mismatches: string[];
  ran: boolean;
  estimate: number;
  ms: number;
  /** After a mismatch in a part: the whole file's run once more, its time, and the tests that depend on others. */
  rerun?: { ran: boolean; ms: number; depends: string[] };
};

/** A file of this run reported wholly or in part from the store; `notRun`: none of its tests ran. */
type Reporting = {
  state: ProjectState;
  key: string;
  moduleId: string;
  notRun?: boolean;
};

/**
 * Shadow mode in one project of one invocation: the time the cache saved, the part of it the passes could
 * spend, what they spent, and how many runs ago the least recently verified result held then was seen again.
 */
export type Shadowed = {
  project: string;
  savedMs: number;
  budgetMs: number;
  spentMs: number;
  passes: ShadowPass[];
  oldest?: number;
};

/** How long one `sort` took, the trees it built included, and the parts of the deciding step in ms. */
export type Timing = {
  files: number;
  treeMs: number;
  sortMs: number;
  parts: Record<string, number>;
};

/** What every project of one invocation shares: the workspace root, its one walk, the files of the keys. */
export type Context = {
  workspace: string;
  /** Every file under the workspace root, `node_modules` left out. */
  all: Walk;
  /** The files the environment keys hash. */
  keys: Walk;
  hashes: Hasher;
  /** The links under a folder of the workspace, read once per invocation. */
  links: Links;
};

/** The workspace's one walk, the files the keys hash by vitest's triggers, and the links, read once. */
export function contextOf(
  workspace: string,
  triggers: readonly string[],
  stats: StatCache,
): Context {
  const all = walk(workspace, ['**']);
  const m = matcher(keyGlobs(triggers));
  const keys: Walk = {
    root: all.root,
    files: all.files.filter((f) => matches(m, f, join(all.root, f))),
    unreadable: all.unreadable,
    triggers,
  };
  const links = new Map<string, (readonly [string, string])[]>();
  return {
    workspace: all.root,
    all,
    keys,
    hashes: hasher(stats),
    links: (dir) => {
      let got = links.get(dir);
      if (got === undefined) {
        got = linksUnder(all.root, dir);
        links.set(dir, got);
      }
      return got;
    },
  };
}

const DEPRECATION = /^--(pending|throw)-deprecation$/;

const deprecating = (args: readonly string[]) =>
  [...args, ...(process.env['NODE_OPTIONS'] ?? '').split(/\s+/)].some((a) =>
    DEPRECATION.test(a),
  );

const SELF_TEST = Symbol.for('@mmstack/alibi.selfTest');

/** The reads recorder's self-test, once per process. */
function selfTestOnce(): Promise<SelfTest> {
  const host = globalThis as unknown as Record<symbol, Promise<SelfTest>>;
  return (host[SELF_TEST] ??= (async () => {
    const dir = mkdtempSync(join(tmpdir(), 'alibi-reads-'));
    try {
      return await (await import('./reads')).selfTest(dir);
    } catch (e) {
      return {
        missed: [e instanceof Error ? e.message : String(e)],
        coarse: [],
        unknown: [],
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })());
}

const isStored = (t: unknown): t is StoredTask =>
  typeof t === 'object' && t !== null && Array.isArray((t as StoredTask).tasks);

const isCached = (meta: object) =>
  (meta as { alibi?: { cached?: unknown } }).alibi?.cached === true;

const SKIP: Result = { state: 'skip', errors: [] };

export function resultsOf(
  r: Recording,
  cases: TestCase[],
): Map<string, Result> {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const out = new Map<string, Result>();
  for (const id of r.order) {
    const t = r.tests[id];
    const c = t && byId.get(t.task);
    if (t === undefined || c === undefined || isCached(c.meta())) continue;
    const got = c.result();
    if (t.skipped || got.state === 'skipped') out.set(id, SKIP);
    else if (got.state === 'passed') out.set(id, { state: 'pass', errors: [] });
    else if (got.state === 'failed')
      out.set(id, {
        state: 'fail',
        errors: (got.errors ?? []).map((e) => ({
          name: e.name ?? '',
          message: e.message,
        })),
      });
  }
  return out;
}

/** The recording of a file that never reached its tests. */
const noRecording = (spec: string): Recording => ({
  spec,
  tests: {},
  order: [],
  fns: [],
  expands: [],
  unnamed: false,
  dynRoots: [],
  hooks: {},
  anchors: {},
  batches: [],
  overlaps: [],
  stray: false,
  hooksOverlap: false,
  opaque: false,
  loose: false,
  bare: 0,
  shared: false,
  lost: [],
  dropped: [],
  unplaced: [],
  notes: [],
});

function deciding(
  session: Session,
  Previous: TestSequencerConstructor,
): TestSequencerConstructor {
  return class extends Previous {
    constructor(ctx: Vitest) {
      super(ctx);
      const previous = this.sort.bind(this);
      this.sort = async (specs) => session.sort(await previous(specs), specs);
    }
  };
}

/** What deciding one spec file of a project takes. */
export type FilePlanIn = {
  tree: Tree;
  store: Store;
  project: string;
  root: string;
  moduleId: string;
  /** Nothing stored is read: every file runs. */
  off: boolean;
  env: string | undefined;
  settings: Pick<Resolved, 'testOutput' | 'cacheFailures'>;
  marks: () => Marks;
  wholeFile: (key: string) => boolean;
  part: boolean;
  now?: Disk;
};

/** The decision for one spec file, from the store and the tree; none when the tool does not decide for it. */
export function planFile(
  i: FilePlanIn,
):
  | { key: string; plan: Plan; entry: Entry | undefined; noOutput: boolean }
  | undefined {
  const t = i.tree;
  const key = keyOf(i.root, i.moduleId);
  if (!t.p.specs.includes(key)) return undefined;
  let text: string;
  try {
    text = readFileSync(i.moduleId, 'utf8');
  } catch {
    return undefined;
  }
  const entry = i.off ? undefined : i.store.entry(i.project, key);
  const output = i.settings.testOutput;
  const noOutput = output && entry !== undefined && entry.output !== true;
  const now = i.now;
  const plan: Plan =
    entry !== undefined && entry.env !== i.env
      ? { run: 'full', why: { file: [{ kind: 'environment' }] } }
      : noOutput
        ? { run: 'full', why: { file: [{ kind: 'no record' }] } }
        : decide({
            tree: t,
            spec: key,
            text,
            entry,
            marks: i.marks(),
            wholeFile: i.wholeFile(key),
            part: i.part,
            cacheFailures: i.settings.cacheFailures,
            node: (stored, id) => {
              const node = isStored(stored) ? cutTest(stored, id) : undefined;
              if (node !== undefined && !output) delete node['logs'];
              return node;
            },
            ...(now === undefined ? {} : { fs: (k: string) => now.fact(k) }),
          });
  return { key, plan, entry, noOutput };
}

const moduleKey = (project: string, moduleId: string) =>
  `${project}\n${moduleId}`;

/** `call`'s answer; what it throws, rethrown with the addon named. */
export function addonCall<T>(addon: string, call: () => T): T {
  try {
    return call();
  } catch (e) {
    throw new Error(
      otherWords({
        kind: 'addon failed',
        addon,
        message: e instanceof Error ? e.message : String(e),
      }),
      { cause: e },
    );
  }
}

/** The main process's side of one invocation: the store, the decisions, the entries written at the end. */
export class Session {
  /** The session the tool's plugin made for an instance, if it made one. */
  static existing(vitest: Vitest): Session | undefined {
    return (vitest as unknown as Record<symbol, Session | undefined>)[SESSION];
  }

  /**
   * The session of an instance; a second instance the tool makes only records, and borrows its owner's trees.
   * `scope`: the project whose process alone writes the store's workspace-wide files, under the builder.
   */
  /**
   * The root settings file of an instance's workspace, loaded once before its session exists, so the add-ons it
   * lists are known when they are asked to claim a project. A second instance the tool makes reads its owner's.
   */
  static rootOf(vitest: Vitest): Promise<Loaded> {
    const existing = Session.existing(vitest);
    const owner =
      existing !== undefined
        ? existing.owner
        : (making() as Session | undefined);
    if (owner !== undefined) return owner.root();
    const host = vitest as unknown as Record<
      symbol,
      Promise<Loaded> | undefined
    >;
    const known = host[ROOT_SETTINGS];
    if (known !== undefined) return known;
    const loading = loadSettings(settingsRoot(vitest.config.root), {
      resolveConfig,
      createRunnableDevEnvironment,
    });
    host[ROOT_SETTINGS] = loading;
    vitest.onClose(async () => {
      await (await loading.catch(() => undefined))?.close?.();
    });
    return loading;
  }

  static of(vitest: Vitest, mode: Mode = 'decide', scope?: string): Session {
    const host = vitest as unknown as Record<symbol, Session | undefined>;
    // A config file loaded again is a second copy of this module: its session is no instance of this class.
    const owner = making() as Session | undefined;
    return (host[SESSION] ??= new Session(vitest, owner, mode, scope));
  }

  readonly store: Store;
  readonly states = new Map<string, ProjectState>();
  readonly timings: Timing[] = [];
  readonly replaced: Replaced[] = [];
  readonly confirmed: Confirmed[] = [];
  readonly shadowed: Shadowed[] = [];
  readonly decides: boolean;
  aside: string | undefined;
  /** How long the last end of a run took to find the changes no test covers, in ms. */
  changesMs: number | undefined;
  private folder: string | undefined;
  private readonly provided = new Set<TestProject>();
  private planned = new Map<string, Planned>();
  private ended = new Map<string, Ended>();
  private judged = new Map<string, Settled>();
  private readonly pending = new Map<string, TestWindow>();
  private readonly files = new Map<string, FileRecording>();
  private kept: Map<string, FileSummary> | undefined;
  private readonly hold: Hold;
  private readonly snaps = new Map<string, Counts>();
  private readonly totals: Totals;
  private readonly own: ReadonlySet<object>;
  private second: Substitute | undefined;
  /** The folder of the second passes' decision files, apart from the first instance's. */
  private passes: string | undefined;
  /** The lines about tests that became flaky in this invocation, said after the summary. */
  private flips = new Set<string>();
  /** The files of this run reported wholly or in part from the store: what shadow mode checks. */
  private reported: Reporting[] = [];
  /** The projects whose spec files kept out of the build were reported. */
  private readonly unbuiltDone = new Set<string>();
  /** The lines of the shadow passes, said after the summary. */
  private shadowLines: string[] = [];
  private at: number | undefined;
  private ctx: Promise<Context | undefined> | undefined;
  private shared: Context | undefined;
  /** The last run saw sharing where the configuration says there is none: nothing is reused this time. */
  private readonly off: boolean;
  private readonly fresh: boolean;
  private parts: Record<string, number> = {};
  private disks: Disk[] = [];
  private stats: StatCache | undefined;
  private readonly said = new Set<string>();
  /** The tool's own end of the run, which the summary line waits for. */
  private ending: Promise<void> | undefined;
  /** The lines about changes no test covers, said after the summary. */
  private noticed: string[] = [];

  private constructor(
    readonly vitest: Vitest,
    readonly owner: Session | undefined,
    mode: Mode,
    scope: string | undefined,
  ) {
    const c = vitest.config;
    this.store = new Store(storeDir(c.root), scope);
    this.decides = mode === 'decide' && owner === undefined;
    this.fresh = this.decides && askedFresh();
    this.off = this.fresh || (this.decides && this.store.off());
    this.totals = new Totals(vitest);
    const reporter = this.reporter();
    const line = cachedSummary();
    const summary: Reporter = {
      onTestRunEnd: async (modules, errors, reason) => {
        await this.ending?.catch(() => {});
        if (this.aside !== undefined) return;
        await line.onTestRunEnd?.(modules, errors, reason);
        for (const l of [...this.flips, ...this.shadowLines, ...this.noticed])
          vitest.logger.log(l);
        this.flips = new Set();
        this.shadowLines = [];
        this.noticed = [];
      },
    };
    this.own = new Set([reporter, summary]);
    this.hold = new Hold(
      vitest,
      this.own,
      (event) => vitest.logger.log(WORDS.unknownEvent(event)),
      (event, args) => this.scrub(event, args),
    );
    if (!this.decides) {
      c.reporters.push(reporter);
      return;
    }
    const missing = missingInternals(vitest)[0];
    const why = c.watch
      ? WORDS.watch
      : c.snapshotOptions.updateSnapshot === 'all'
        ? WORDS.update
        : c.changed
          ? WORDS.changed
          : c.coverage.enabled
            ? WORDS.coverage
            : missing !== undefined
              ? WORDS.internals(missing)
              : deprecating(process.execArgv)
                ? WORDS.deprecation
                : undefined;
    if (why !== undefined) this.stepAside(why);
    else c.sequence.sequencer = deciding(this, c.sequence.sequencer);
    if (why === undefined && this.off && !this.fresh)
      vitest.logger.log(WORDS.cacheOff);
    c.reporters.push(reporter, summary);
  }

  /** The workspace root, its walk and the self-test, once per invocation; none while the tool stands aside. */
  context(): Promise<Context | undefined> {
    if (this.owner !== undefined) return this.owner.context();
    if (!this.decides || this.aside !== undefined)
      return Promise.resolve(undefined);
    return (this.ctx ??= this.prepare());
  }

  private async prepare(): Promise<Context | undefined> {
    const start = performance.now();
    const sight = await selfTestOnce();
    const tested = performance.now();
    if (sight.missed.length > 0) {
      this.stepAside(WORDS.blind(sight.missed));
      return undefined;
    }
    if (sight.coarse.length > 0)
      this.once(otherWords({ kind: 'coarse', cases: sight.coarse }));
    if (sight.unknown.length > 0)
      this.once(
        otherWords({ kind: 'unknown members', members: sight.unknown }),
      );
    const workspace = this.workspaceOf(this.vitest.config.root);
    this.stats = this.store.stats();
    this.shared = contextOf(
      workspace,
      this.vitest.config.forceRerunTriggers ?? [],
      this.stats,
    );
    this.measure({
      selfTest: tested - start,
      walk: performance.now() - tested,
    });
    return this.shared;
  }

  /** The workspace root of `dir`, as a real path. */
  workspaceOf(dir: string): string {
    return real(searchForWorkspaceRoot(real(dir)));
  }

  /** The root under which the workers record disk reads, once the self-test passed. */
  readsRoot(): string | undefined {
    if (this.owner !== undefined) return this.owner.readsRoot();
    return this.aside === undefined ? this.shared?.workspace : undefined;
  }

  /** Adds the time of parts of the deciding step. */
  measure(parts: Record<string, number>) {
    for (const [k, v] of Object.entries(parts))
      this.parts[k] = (this.parts[k] ?? 0) + v;
  }

  /** The root settings file of the workspace, loaded once per invocation. */
  root(): Promise<Loaded> {
    if (this.owner !== undefined) return this.owner.root();
    return Session.rootOf(this.vitest);
  }

  /**
   * Gives a project its settings: its plugin options, checked, over the root file's. A setting that is not
   * built yet is said once, when it is set to more than its default; so is a glob that covers every file.
   */
  async settle(
    state: ProjectState,
    options: Record<string, unknown>,
    internal: readonly string[],
  ): Promise<void> {
    const loaded = await this.root();
    const own = parseSettings(
      options,
      otherWords({ kind: 'plugin options', project: state.name }),
      internal,
    );
    const settings = combine(loaded.settings, own);
    state.settle(
      loaded,
      settings,
      this.workspaceOf(this.vitest.config.root),
      own,
    );
    if (!this.decides || this.aside !== undefined) return;
    for (const note of state.notes()) this.once(note);
  }

  /** Prints a line of the tool's once per invocation. */
  once(line: string) {
    if (this.said.has(line)) return;
    this.said.add(line);
    this.vitest.logger.log(line);
  }

  stepAside(why: string) {
    if (this.aside !== undefined) return;
    this.aside = why;
    if (this.decides) this.vitest.logger.log(WORDS.aside(why));
  }

  /** Leaves one project out of the deciding: its files all run and nothing of it is kept; the others decide as usual. */
  skip(state: ProjectState, why: string) {
    if (state.skipped !== undefined) return;
    state.skipped = why;
    if (this.decides && this.aside === undefined)
      this.vitest.logger.log(WORDS.skipped(state.name, why));
  }

  add(
    project: TestProject,
    arrivals: Arrival[],
    resolver: Resolver | undefined,
    version: string,
    claimed?: Addon,
    unanswered?: string,
  ): ProjectState {
    const c = project.config;
    const off = c.typecheck.enabled
      ? WORDS.typecheck(project.name)
      : c.browser.enabled
        ? WORDS.browser(project.name)
        : c.experimental?.viteModuleRunner === false
          ? WORDS.moduleRunner(project.name)
          : undefined;
    const optimized = (
      c.deps.optimizer as Record<string, { enabled?: boolean } | undefined>
    )?.[environmentOf(project)]?.enabled;
    const less =
      c.pool === 'vmThreads' || c.pool === 'vmForks'
        ? WORDS.vm(project.name)
        : deprecating(c.execArgv ?? [])
          ? WORDS.deprecation
          : optimized === true
            ? WORDS.optimizer(project.name)
            : undefined;
    let platform: ProjectPlatform | undefined;
    let unplaced = false;
    let refused: string | undefined;
    if (off === undefined && unanswered !== undefined) {
      refused = unanswered;
      unplaced = true;
    } else if (off === undefined && claimed?.platform !== undefined) {
      const got = claimed.platform.open({
        project,
        workspace: this.workspaceOf(this.vitest.config.root),
        version,
        store: this.store,
        folder: this.store.addon(claimed.name),
      });
      if (typeof got === 'string') {
        refused = got;
        unplaced = true;
      } else platform = got;
    }
    const state = new ProjectState(
      this,
      project,
      arrivals,
      resolver,
      version,
      off === undefined && !unplaced,
      platform,
      platform === undefined ? undefined : claimed,
    );
    this.states.set(project.name, state);
    const skipped = off ?? less ?? refused;
    if (skipped !== undefined) this.skip(state, skipped);
    if (
      this.decides &&
      this.aside === undefined &&
      state.skipped === undefined &&
      state.shares()
    )
      this.once(WORDS.noIsolate(project.name));
    return state;
  }

  summaries(): Summaries | undefined {
    if (!this.decides || this.aside !== undefined) return undefined;
    const kept = (this.kept ??= new Map());
    return {
      get: (hash) => {
        const s = this.store.summary(hash);
        if (s !== undefined) kept.set(hash, s);
        return s;
      },
      keep: (hash, s) => void kept.set(hash, s),
    };
  }

  private filtered(specs: TestSpecification[]): string | undefined {
    if ((this.vitest.config.tagsFilter?.length ?? 0) > 0) return WORDS.tags;
    for (const s of specs) {
      if ((s.testLines?.length ?? 0) > 0) return WORDS.lines;
      if ((s.testIds?.length ?? 0) > 0) return WORDS.ids;
      if ((s.testNames?.length ?? 0) > 0) return WORDS.names;
      if ((s.testTagsFilter?.length ?? 0) > 0) return WORDS.tags;
    }
    return undefined;
  }

  private plan(state: ProjectState, spec: TestSpecification, now?: Disk) {
    if (state.shares()) return undefined;
    const t = state.tree();
    if (state.skipped !== undefined) return undefined;
    const got = planFile({
      tree: t,
      store: this.store,
      project: state.name,
      root: state.root,
      moduleId: spec.moduleId,
      off: this.off || state.distrusted,
      env: state.env?.key,
      settings: state.settings,
      marks: () => state.marks(t),
      wholeFile: (key) => state.wholeFile(key),
      part: state.part(),
      ...(now === undefined ? {} : { now }),
    });
    if (got === undefined) return undefined;
    const pattern =
      spec.testNamePattern ?? this.vitest.getGlobalTestNamePattern();
    return { state, pattern, ...got } satisfies Planned;
  }

  /**
   * Decides every specification of the run: drops and reports a cached file, writes a decision for a part.
   * `given`: the run's own list, which the run's end reports the modules of: a spec file kept out of the build
   * is added to it once reported.
   */
  async sort(
    sorted: TestSpecification[],
    given?: TestSpecification[],
  ): Promise<TestSpecification[]> {
    if (this.aside !== undefined) return sorted;
    const filter = this.filtered(sorted);
    if (filter !== undefined) {
      this.stepAside(filter);
      return sorted;
    }
    const start = performance.now();
    const ctx = await this.context();
    this.keyed(ctx);
    this.servedUnmarkedBefore();
    const keyed = performance.now();
    const now = ctx && disk(ctx.workspace, this.stats);
    if (now !== undefined) this.disks.push(now);
    const keep: TestSpecification[] = [];
    const drop: RunnerTestFile[] = [];
    for (const spec of sorted) {
      const state = this.states.get(spec.project.name);
      const planned = state?.decided ? this.plan(state, spec, now) : undefined;
      if (planned === undefined) {
        keep.push(spec);
        continue;
      }
      if (planned.plan.run === 'cached') {
        const stored = planned.entry?.tree;
        const file = isStored(stored)
          ? rebuildTree(stored, spec, { testNamePattern: planned.pattern })
          : undefined;
        if (file !== undefined) {
          drop.push(state!.settings.testOutput ? file : dropLogs(file));
          this.reported.push({
            state: state!,
            key: planned.key,
            moduleId: spec.moduleId,
            notRun: true,
          });
          continue;
        }
        planned.plan = { run: 'full', why: planned.plan.why };
      }
      if (planned.plan.run === 'part') {
        this.writeDecision(spec, planned.plan.decision);
        if (!this.hold.installed) this.hold.install();
        this.hold.hold(spec.taskId);
        this.totals.hold(spec.moduleId);
        this.reported.push({
          state: state!,
          key: planned.key,
          moduleId: spec.moduleId,
        });
      }
      this.planned.set(moduleKey(spec.project.name, spec.moduleId), planned);
      keep.push(spec);
    }
    for (const state of this.states.values()) {
      const absent =
        this.decides && state.decided ? state.platform.absent?.() : undefined;
      if (absent === undefined || this.unbuiltDone.has(state.name)) continue;
      this.unbuiltDone.add(state.name);
      const owed: string[] = [];
      for (const moduleId of absent) {
        const spec = state.project.createSpecification(moduleId);
        const planned = this.plan(state, spec, now);
        const stored =
          planned?.plan.run === 'cached' ? planned.entry?.tree : undefined;
        const file = isStored(stored)
          ? rebuildTree(stored, spec, { testNamePattern: planned!.pattern })
          : undefined;
        if (file === undefined || given === undefined) {
          owed.push(moduleId);
          continue;
        }
        drop.push(state.settings.testOutput ? file : dropLogs(file));
        given.push(spec);
        this.reported.push({
          state,
          key: planned!.key,
          moduleId,
          notRun: true,
        });
      }
      state.platform.owed?.(owed);
    }
    const decided = performance.now();
    for (const file of drop) {
      await injectTree(this.vitest, file);
      this.totals.injected(file as never, file.filepath, SNAPSHOT, UNCHECKED);
    }
    const end = performance.now();
    const treeMs = [...this.states.values()].reduce(
      (n, s) => n + (s.treeMs ?? 0),
      0,
    );
    this.measure({
      'global setup key': keyed - start,
      'entries and why': decided - keyed,
      injection: end - decided,
    });
    this.timings.push({
      files: sorted.length,
      treeMs,
      sortMs: end - start,
      parts: this.parts,
    });
    this.parts = {};
    return keep;
  }

  /** Leaves out each project whose plugins served a module without the tool's marks under its environment key now. */
  private servedUnmarkedBefore() {
    for (const state of this.states.values()) {
      if (state.env === undefined) continue;
      const fact = this.store.unmarked(state.name);
      if (fact === undefined || fact.env !== state.env.key) continue;
      this.skip(state, WORDS.unmarked(state.name, fact.module));
    }
  }

  /**
   * The projects whose plugins served a module of this run without the tool's marks, each kept with its
   * environment key and, in a run that decided, said.
   */
  private servedUnmarkedNow(): Set<string> {
    const found = new Set<string>();
    for (const state of this.states.values()) {
      if (!state.decided || state.env === undefined) continue;
      const module = state.servedUnmarked();
      if (module === undefined) continue;
      found.add(state.name);
      this.store.writeUnmarked(state.name, state.env.key, module);
      if (this.aside === undefined)
        this.vitest.logger.log(WORDS.unmarkedKept(state.name, module));
    }
    return found;
  }

  /** Gives every decided project its environment key, now that its global setup was loaded. */
  private keyed(ctx: Context | undefined) {
    for (const state of this.states.values())
      if (ctx !== undefined && state.recorded && state.env === undefined) {
        const input = state.envInput(setupClosure(state.project));
        state.env = envKey(input, ctx.keys, ctx.hashes);
        Object.assign(state.tree().p, { env: state.env.key });
        const why = state.platform.keyed?.(state.env, stored(input));
        if (why !== undefined) {
          state.distrusted = true;
          this.once(why);
        }
      }
  }

  /**
   * What `sort` would decide for these specifications, by the same steps, with nothing written, dropped or
   * reported: for `alibi why`, which has the global setup files loaded first.
   */
  async preview(specs: TestSpecification[]): Promise<Preview> {
    if (this.aside !== undefined) return { aside: this.aside, files: [] };
    const ctx = await this.context();
    if (this.aside !== undefined) return { aside: this.aside, files: [] };
    this.keyed(ctx);
    this.servedUnmarkedBefore();
    const now = ctx && disk(ctx.workspace, this.stats);
    const files = specs.map((spec): Previewed => {
      const state = this.states.get(spec.project.name);
      const planned = state?.decided ? this.plan(state, spec, now) : undefined;
      const base = {
        project: spec.project.name,
        moduleId: spec.moduleId,
        shares: state?.shares() ?? false,
        ...(state?.skipped === undefined ? {} : { skipped: state.skipped }),
      };
      if (state === undefined || planned === undefined)
        return { ...base, plan: undefined, entry: undefined };
      const was = planned.entry?.env;
      const envs = this.store.envs(state.name);
      const before = [envs?.current, envs?.previous].find(
        (k) => k !== undefined && k.key === was,
      );
      return {
        ...base,
        plan: planned.plan,
        entry: planned.entry,
        ...(planned.noOutput ? { noOutput: true } : {}),
        ...(state.settings.cacheFailures ? {} : { failuresOff: true as const }),
        ...(before === undefined || state.env === undefined
          ? {}
          : { env: envChanges(before, state.env) }),
      };
    });
    const running = new Set(
      files.flatMap((f) => {
        const state = this.states.get(f.project);
        return f.plan?.run === 'cached' || state === undefined
          ? []
          : [moduleKey(f.project, keyOf(state.root, f.moduleId))];
      }),
    );
    return { files, uncovered: this.changes(false, running) };
  }

  private writeDecision(
    spec: TestSpecification,
    decision: Extract<Plan, { run: 'part' }>['decision'],
  ) {
    this.folder ??= this.store.openRun();
    if (!this.provided.has(spec.project)) {
      spec.project.provide(PROVIDED as never, this.folder as never);
      this.provided.add(spec.project);
    }
    this.store.writeDecision(
      decisionPath(this.folder, spec.project.name, spec.moduleId),
      decision,
    );
  }

  private reporter(): Reporter {
    return {
      onInit: () => {
        if (this.decides) this.hold.install();
      },
      onTestRunStart: async (specs) => {
        this.totals.install();
        if (!this.decides) return;
        if (!this.hold.installed) this.hold.install();
        await this.steps(
          'before',
          this.aside === undefined && this.filtered([...specs]) === undefined,
        );
      },
      onTestCaseResult: (test) => {
        if (!this.decides) this.window(test);
        else this.scrub('onTestCaseResult', [test]);
      },
      onTestModuleEnd: (module) => {
        this.scrub('onTestModuleEnd', [module]);
        return this.moduleEnd(module);
      },
      onTestRunEnd: (modules, errors) => {
        this.ending = (async () => {
          this.scrub('onTestRunEnd', [modules]);
          await this.hold.flush();
          const kept = this.aside === undefined;
          await this.end(modules, errors.length);
          if (this.decides) await this.steps('after', kept);
        })();
        return this.ending;
      },
    };
  }

  /** The steps of a phase, each function once with every project that names it. */
  private stepsOf(phase: Phase): Step[] {
    const out: Step[] = [];
    for (const s of this.states.values())
      for (const [name, hook] of Object.entries(s.settings[phase])) {
        const run = typeof hook === 'function' ? hook : hook.run;
        const found = out.find((x) => x.name === name && x.run === run);
        if (found !== undefined) found.states.push(s);
        else
          out.push({
            phase,
            name,
            run,
            always: typeof hook !== 'function' && hook.always === true,
            states: [s],
            file: s.definedIn(phase, name),
          });
      }
    return out;
  }

  /** What a step's skip is keyed by: its name, its file's text, and every unit, read file and package of its projects. */
  private stepKey(step: Step): string {
    let text = '';
    try {
      text = step.file === undefined ? '' : readFileSync(step.file, 'utf8');
    } catch {
      text = 'unreadable';
    }
    const projects = step.states
      .map((s) => [s.name, sha(s.tree().projectKey())])
      .sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0));
    return sha(JSON.stringify([step.phase, step.name, text, projects]));
  }

  /**
   * Runs the named functions of a phase, in order; one skipped while its key is the one of its last success, unless
   * it always runs or the run is fresh. `keep`: keys are read and written (not while the tool steps aside: nothing
   * is kept then). One that throws or rejects fails the run.
   */
  private async steps(phase: Phase, keep: boolean) {
    for (const step of this.stepsOf(phase)) {
      const id = [
        phase,
        step.name,
        ...step.states.map((s) => s.name).sort(),
      ].join('\n');
      const key = keep && !step.always ? this.stepKey(step) : undefined;
      if (key !== undefined && !this.fresh && this.store.step(id) === key) {
        this.vitest.logger.log(WORDS.stepSkipped(phase, step.name));
        continue;
      }
      try {
        await step.run();
      } catch (e) {
        process.exitCode = 1;
        throw new Error(
          WORDS.stepFailed(
            phase,
            step.name,
            e instanceof Error ? e.message : String(e),
          ),
          { cause: e },
        );
      }
      this.vitest.logger.log(WORDS.stepRan(phase, step.name));
      if (key !== undefined) this.store.writeStep(id, key);
    }
  }

  /** What arrived for a module of this instance, taken once: a full run in a second instance hands it over. */
  take(project: string, moduleId: string): Ended | undefined {
    const k = moduleKey(project, moduleId);
    const e = this.ended.get(k);
    this.ended.delete(k);
    return e;
  }

  private cancelling(): boolean {
    return (this.vitest as unknown as { isCancelling: boolean }).isCancelling;
  }

  /** The reporters this session pushed itself. */
  ownReporters(): ReadonlySet<object> {
    return this.own;
  }

  /** A test's window, kept where the tool reads it; the task's `meta` is not touched. */
  private window(test: TestCase): TestWindow | undefined {
    const meta = experimental_getRunnerTask(test).meta as Record<
      string,
      unknown
    >;
    const w = meta[KEY];
    if (w === null || typeof w !== 'object' || !('fns' in w)) return undefined;
    this.pending.set(test.id, w as TestWindow);
    return w as TestWindow;
  }

  /**
   * Takes the recorder's data off the tasks an event is about, before any other reporter reads them, so their
   * `meta` reads as a plain run's; only the mark of a test reported without running stays.
   */
  private scrub(event: string, args: unknown[]) {
    if (!this.decides) return;
    const test = (t: TestCase) => {
      const meta = experimental_getRunnerTask(t).meta as Record<
        string,
        unknown
      >;
      const mark = meta[KEY] as Record<string, unknown> | undefined;
      const counts = mark?.[SNAPSHOT];
      if (isCounts(counts)) this.snaps.set(t.id, counts);
      if (this.window(t) !== undefined) delete meta[KEY];
      else if (mark !== undefined && SNAPSHOT in mark) {
        const rest = { ...mark };
        delete rest[SNAPSHOT];
        meta[KEY] = rest;
      }
    };
    const module = (m: TestModule) => {
      const meta = experimental_getRunnerTask(m).meta as Record<
        string,
        unknown
      >;
      const r = meta[KEY];
      if (r !== undefined && !isCached(meta)) {
        this.files.set(
          moduleKey(m.project.name, m.moduleId),
          r as FileRecording,
        );
        delete meta[KEY];
      }
      for (const t of m.children.allTests()) test(t);
    };
    const first = args[0];
    if (event === 'onTestRunEnd')
      for (const m of first as ReadonlyArray<TestModule>) module(m);
    else if (event === 'onTestModuleEnd') module(first as TestModule);
    else if (event === 'onTestCaseResult') test(first as TestCase);
  }

  private counter(): number {
    return (this.at ??= this.store.countRun());
  }

  private async moduleEnd(module: TestModule) {
    const k = moduleKey(module.project.name, module.moduleId);
    if (this.judged.has(k)) return;
    const windows = new Map<string, TestWindow>();
    for (const t of module.children.allTests()) {
      const w = this.pending.get(t.id);
      if (w === undefined) continue;
      windows.set(t.id, w);
      this.pending.delete(t.id);
    }
    let text = '';
    try {
      text = readFileSync(module.moduleId, 'utf8');
    } catch {}
    const recording = this.decides
      ? this.files.get(k)
      : (module.meta() as { alibi?: FileRecording }).alibi;
    const root = this.readsRoot();
    const arrival: Arrival = {
      project: module.project.name,
      moduleId: module.moduleId,
      key: keyOf(
        this.states.get(module.project.name)?.root ??
          real(module.project.config.root),
        module.moduleId,
      ),
      text,
      recording,
      windows,
      ...(root === undefined || this.aside !== undefined
        ? {}
        : { facts: this.factsOf(root, recording, windows) }),
      ...(module.viteEnvironment?.name === environmentOf(module.project)
        ? {}
        : { elsewhere: true }),
    };
    this.files.delete(k);
    if (this.owner === undefined)
      this.states.get(module.project.name)?.arrivals.push(arrival);
    const e = { cancelling: this.cancelling(), arrival };
    this.ended.set(k, e);
    const p = this.planned.get(k);
    if (p === undefined || p.plan.run !== 'part') return;
    try {
      this.judged.set(k, await this.judge(p, module, e));
    } finally {
      this.totals.settle(module.moduleId, false);
      this.hold.release(module.id, true).catch(() => {});
    }
  }

  /** What a stored tree of a module keeps of its snapshots: its tests' counts, its keys no test checked. */
  private snapshotsOf(module: TestModule): StoreOptions {
    const s = Session.of(module.project.vitest);
    return {
      counts: (id) => s.snaps.get(id),
      unchecked: s.totals.files.get(module.moduleId),
    };
  }

  /** The fact of every path a file's run read, from the disk as it is now that the run ended. */
  private factsOf(
    root: string,
    file: FileRecording | undefined,
    windows: ReadonlyMap<string, TestWindow>,
  ): Map<string, string> {
    const keys = new Set(file?.reads ?? []);
    for (const w of windows.values())
      for (const r of w.reads ?? []) keys.add(r);
    const d = disk(root, this.owner?.stats ?? this.stats);
    (this.owner ?? this).disks.push(d);
    return new Map([...keys].sort().map((key) => [key, d.fact(key)]));
  }

  /** What a record is told about a read path: the fact taken when the file ended, else the disk now. */
  private fsOf(e: Ended): FsFact | undefined {
    const root = this.readsRoot();
    const facts = e.arrival.facts;
    if (root === undefined || facts === undefined) return undefined;
    let now: Disk | undefined;
    return (key) =>
      facts.get(key) ?? (now ??= disk(root, this.stats)).fact(key);
  }

  /**
   * A file that ran in part, judged when it ends, before its report is released: its report stands, with its
   * fresh failures run once more, or a full run replaces it.
   */
  private async judge(p: Planned, module: TestModule, e: Ended) {
    const cases = [...module.children.allTests()];
    if (
      e.cancelling ||
      unfinished(cases, e.arrival.windows) ||
      leftOut(p.pattern, cases)
    )
      return undefined;
    const old = p.entry?.record;
    if (old === undefined || p.plan.run !== 'part') return undefined;
    let kept: SpecRecord;
    let tripped: Tripped | undefined;
    try {
      const t = p.state.tree();
      const task = experimental_getRunnerTask(module);
      const file = e.arrival.recording;
      const errored =
        file === undefined ||
        raisedOutsideTests(task) ||
        e.arrival.elsewhere === true;
      const r = file
        ? recording(t, p.key, file, e.arrival.windows, e.arrival.text)
        : noRecording(p.key);
      if (p.state.platform.opaque?.(e.arrival.moduleId) === true)
        r.opaque = true;
      const results = errored ? new Map<string, Result>() : resultsOf(r, cases);
      const how = { run: 'part', pin: false } as const;
      const make = this.making(p, e, r, results, old, how);
      const failures = p.state.settings.cacheFailures;
      const rec = errored ? old : make({ cacheFailures: failures });
      const wholeFile = p.state.wholeFile(p.key);
      tripped = guard({
        old,
        why: p.plan.why,
        recording: r,
        results,
        errored,
        rec,
        wholeFile,
        passWithNoTests: this.vitest.config.passWithNoTests,
      });
      kept = tripped?.keep === 'old' ? old : rec;
      if (tripped === undefined) {
        const tree = storeTree(task, {
          testOutput: p.state.settings.testOutput,
          ...this.snapshotsOf(module),
        });
        const done = await this.confirm(p, e, r, results, tree, make, true);
        tripped = rerun({ rec: done, recording: r, results, wholeFile });
        kept = done;
        if (tripped === undefined)
          return { entry: entryOf(done, tree, r, p.state.settings.testOutput) };
      }
    } catch (err) {
      return { failed: err instanceof Error ? err.message : String(err) };
    }
    return this.replace(p, module, tripped, kept);
  }

  /** The run's `record` call with every argument but what the second pass settles. */
  private making(
    p: Planned,
    e: Ended,
    r: Recording,
    results: ReadonlyMap<string, Result>,
    old: SpecRecord | undefined,
    how: { run: 'full' | 'part'; pin: boolean },
  ) {
    const t = p.state.tree();
    const root = this.readsRoot();
    const fs = this.fsOf(e);
    return (settle: Settle) =>
      record(
        t,
        p.key,
        r,
        results,
        old,
        this.counter(),
        how,
        p.state.marks(t),
        p.state.wholeFile(p.key),
        fs,
        root && keyOf(root, e.arrival.moduleId),
        settle,
      );
  }

  /** The record of a finished run once its fresh failures ran a second time, with their groups, in the second instance. */
  private async confirm(
    p: Planned,
    e: Ended,
    r: Recording,
    results: ReadonlyMap<string, Result>,
    tree: StoredTask | undefined,
    make: (settle: Settle) => SpecRecord,
    held: boolean,
  ): Promise<SpecRecord> {
    const t = p.state.tree();
    const failures = p.state.settings.cacheFailures;
    const start = performance.now();
    let ran = false;
    const done = await settled(
      make,
      (rec) => toConfirm(t, p.key, r, results, rec, p.state.marks(t), failures),
      results,
      async (tests) => {
        const got = await this.pass(p, e, r, tree, tests);
        ran = got !== undefined;
        return got;
      },
      failures,
    );
    if (done.ask !== undefined)
      this.confirmed.push({
        key: p.key,
        tests: done.ask.tests,
        repeated: done.confirmed?.repeated ?? [],
        flipped: done.confirmed?.flipped ?? [],
        held,
        ran,
        ms: performance.now() - start,
      });
    return done.rec;
  }

  /** Runs exactly `tests` of the file in the second instance, silently, and maps what they gave. */
  private async pass(
    p: Planned,
    e: Ended,
    r: Recording,
    tree: StoredTask | undefined,
    tests: readonly string[],
  ): Promise<Again | undefined> {
    const { project, moduleId, text } = e.arrival;
    const t = p.state.tree();
    return this.again(t, p.key, project, moduleId, () =>
      passDecision(t, p.key, text, r, tree, tests),
    );
  }

  /** Runs one file in the second instance as a decision picks, silently, and maps what its tests gave. */
  private async again(
    t: Tree,
    key: string,
    project: string,
    moduleId: string,
    decision: () => SpecDecision,
  ): Promise<Again | undefined> {
    if (this.cancelling()) return undefined;
    try {
      this.passes ??= this.store.openRun();
      this.store.writeDecision(
        decisionPath(this.passes, project, moduleId),
        decision(),
      );
      const ran = await this.substitute().run(project, moduleId, this.passes);
      if (this.cancelling()) return undefined;
      const got = Session.of(ran.module.project.vitest).take(project, moduleId);
      const file = got?.arrival.recording;
      if (got === undefined || file === undefined)
        return { again: new Map(), errored: true };
      const again = resultsOf(
        recording(t, key, file, got.arrival.windows, got.arrival.text),
        [...ran.module.children.allTests()],
      );
      const errored =
        ran.unhandled.length > 0 ||
        raisedOutsideTests(experimental_getRunnerTask(ran.module));
      return { again, errored };
    } catch {
      return undefined;
    }
  }

  private substitute(): Substitute {
    return (this.second ??= new Substitute(this.vitest, this, (v) =>
      Session.of(v).ownReporters(),
    ));
  }

  /**
   * After the entries are written: the results this run reported from the store run again in the second
   * instance, least recently verified first, within each project's budget, and are compared. A mismatch in a
   * part of a file runs the whole file once more: when that gives the stored results, the file is pinned and
   * nothing fails. Any other mismatch makes its test flaky, pins its file and fails the run.
   */
  private async shadow(reported: Reporting[]) {
    const byState = new Map<ProjectState, typeof reported>();
    for (const r of reported)
      if (r.state.settings.shadow !== 'off')
        byState.set(r.state, [...(byState.get(r.state) ?? []), r]);
    let failed = false;
    let oldest: number | undefined;
    for (const [state, files] of byState) {
      if (this.cancelling()) return;
      const moduleOf = new Map(files.map((f) => [f.key, f.moduleId]));
      const got: Reported[] = [];
      for (const f of new Set(files.map((f) => f.key))) {
        const entry = this.store.entry(state.name, f);
        const notRun = files.every((r) => r.key !== f || r.notRun === true);
        if (entry !== undefined) got.push({ key: f, entry, notRun });
      }
      if (got.length === 0) continue;
      const now = this.counter();
      const t = state.tree();
      const savedMs = saved(got, now);
      const out: Shadowed = {
        project: state.name,
        savedMs,
        budgetMs: budgetOf(state.settings.shadow, savedMs),
        spentMs: 0,
        passes: [],
      };
      this.shadowed.push(out);
      const after = new Map(got.map((f) => [f.key, f.entry.record]));
      for (const f of inOrder(got, now)) {
        const pick = choose(f, now, out.budgetMs - out.spentMs);
        if (pick === undefined) continue;
        const moduleId = moduleOf.get(f.key)!;
        const run = (tests: readonly string[]) =>
          this.again(t, f.key, state.name, moduleId, () =>
            shadowDecision(
              t,
              f.key,
              readFileSync(moduleId, 'utf8'),
              f.entry,
              tests,
            ),
          );
        const start = performance.now();
        const again = await run(pick.tests);
        const ms = performance.now() - start;
        out.spentMs += ms;
        const pass: ShadowPass = {
          key: f.key,
          ...pick,
          checked: [],
          mismatches: [],
          ran: again !== undefined,
          ms,
        };
        out.passes.push(pass);
        if (again === undefined) continue;
        let c = checked(
          f.entry.record,
          pick.tests,
          again.again,
          again.errored,
          now,
        );
        if (!pick.whole && c.mismatches.length > 0) {
          const begin = performance.now();
          const whole = await run(testsOf(f.entry.record));
          const r =
            whole &&
            rechecked(f.entry.record, c, whole.again, whole.errored, now);
          pass.rerun = {
            ran: r !== undefined,
            ms: performance.now() - begin,
            depends: r?.depends ?? [],
          };
          out.spentMs += pass.rerun.ms;
          for (const id of pass.rerun.depends)
            this.shadowLines.push(WORDS.depends(`${f.key} > ${id}`));
          if (r !== undefined) c = r;
        }
        pass.checked = c.checked;
        pass.mismatches = c.mismatches;
        after.set(f.key, c.rec);
        this.store.writeEntry(state.name, f.key, { ...f.entry, record: c.rec });
        for (const id of c.mismatches) {
          this.shadowLines.push(WORDS.mismatch(`${f.key} > ${id}`));
          failed = true;
        }
      }
      const n = staleness([...after.values()], now);
      if (n !== undefined) out.oldest = n;
      if (n !== undefined) oldest = Math.max(oldest ?? n, n);
    }
    if (oldest !== undefined) this.shadowLines.push(WORDS.verified(oldest));
    if (failed) process.exitCode = 1;
  }

  /** The held report of a file is dropped and a full run of it in a second instance is reported instead. */
  private async replace(
    p: Planned,
    module: TestModule,
    tripped: Tripped,
    kept: SpecRecord,
  ): Promise<Settled> {
    if (!this.hold.isHeld(module.id)) return { tripped, why: WORDS.notHeld };
    const k = moduleKey(module.project.name, module.moduleId);
    if (this.cancelling()) return this.cancelled(module, k);
    const start = performance.now();
    let file: RunnerTestFile | undefined;
    let settled: Settled;
    try {
      const ran = await this.substitute().run(
        module.project.name,
        module.moduleId,
      );
      const e = Session.of(ran.module.project.vitest).take(
        module.project.name,
        module.moduleId,
      );
      file = transplant(
        experimental_getRunnerTask(ran.module),
        { taskId: module.id, moduleId: module.moduleId },
        { testNamePattern: p.pattern },
      );
      if (e === undefined || file === undefined)
        return this.unreplaced(p, module, tripped, WORDS.noReport);
      this.ended.set(k, e);
      moveErrors(this.vitest, module.moduleId, ran.unhandled);
      this.totals.settle(
        module.moduleId,
        true,
        Session.of(ran.module.project.vitest).totals.files.get(module.moduleId),
      );
      settled =
        this.cancelling() || ran.unhandled.length > 0
          ? undefined
          : await this.full(p, ran.module, e, kept, tripped.pin, true);
    } catch (err) {
      if (err instanceof Cancelled) return this.cancelled(module, k);
      return this.unreplaced(
        p,
        module,
        tripped,
        err instanceof Error ? err.message : String(err),
      );
    }
    this.judged.set(k, settled);
    await this.hold.release(module.id, false);
    await injectTree(this.vitest, file);
    this.hold.dropTail(module.id);
    this.replaced.push({
      key: p.key,
      guard: tripped.guard,
      ms: performance.now() - start,
    });
    return settled;
  }

  /** The run was cancelled before the full run of a held file started: it is reported as a cancelled file, nothing kept. */
  private async cancelled(module: TestModule, k: string): Promise<Settled> {
    const file = cancelledFile(experimental_getRunnerTask(module), {
      taskId: module.id,
      moduleId: module.moduleId,
    });
    this.judged.set(k, undefined);
    this.totals.settle(module.moduleId, true);
    await this.hold.release(module.id, false);
    if (file !== undefined) await injectTree(this.vitest, file);
    this.hold.dropTail(module.id);
    return undefined;
  }

  /** No full run stands in for a held file: its held report is dropped and it is reported as failed with the tool's words. */
  private async unreplaced(
    p: Planned,
    module: TestModule,
    tripped: Tripped,
    why: string,
  ): Promise<Settled> {
    const file = failedFile(
      experimental_getRunnerTask(module),
      { taskId: module.id, moduleId: module.moduleId },
      WORDS.tripped(p.key, tripped, why, true),
    );
    if (file === undefined) return { tripped, why };
    await this.hold.release(module.id, false);
    await injectTree(this.vitest, file);
    this.hold.dropTail(module.id);
    return { tripped, why, reported: true };
  }

  private async end(modules: ReadonlyArray<TestModule>, unhandled: number) {
    const planned = this.planned;
    const ended = this.ended;
    const judged = this.judged;
    this.provided.clear();
    if (this.folder !== undefined) this.store.closeRun(this.folder);
    this.folder = undefined;
    if (!this.decides) return;
    this.planned = new Map();
    this.ended = new Map();
    this.judged = new Map();
    const reported = this.reported;
    this.reported = [];
    try {
      if (await this.writeEntries(modules, unhandled, planned, ended, judged))
        await this.shadow(reported);
    } finally {
      this.at = undefined;
      await this.closeSecond();
    }
  }

  private async writeEntries(
    modules: ReadonlyArray<TestModule>,
    unhandled: number,
    planned: Map<string, Planned>,
    ended: Map<string, Ended>,
    judged: Map<string, Settled>,
  ): Promise<boolean> {
    const unmarked = this.servedUnmarkedNow();
    if (this.aside !== undefined) return false;
    if (![...this.states.values()].some((s) => s.decided)) return false;
    const loud = (key: string, out: Settled) => {
      if (out === undefined || !('tripped' in out)) return;
      this.vitest.logger.error(
        WORDS.tripped(key, out.tripped, out.why, out.reported === true),
      );
      process.exitCode = 1;
    };
    const sharing = [...ended.values()].filter(
      (e) => (e.arrival.recording?.modulesBefore ?? 0) > 0,
    );
    const alarm = sharing.some(
      (e) => this.states.get(e.arrival.project)?.shares() === false,
    );
    if (alarm) {
      for (const module of modules) {
        const k = moduleKey(module.project.name, module.moduleId);
        const p = planned.get(k);
        if (p !== undefined && judged.has(k)) loud(p.key, judged.get(k));
      }
      this.store.setOff(true);
      this.vitest.logger.error(WORDS.alarm);
      process.exitCode = 1;
      this.at = undefined;
      return false;
    }
    if (this.off) this.store.setOff(false);
    const shared = sharing.length > 0;
    if (this.kept !== undefined) {
      const lists = new Map<string, string[]>();
      for (const state of this.states.values()) {
        if (unmarked.has(state.name)) continue;
        for (const [hash, list] of state.readsFound) lists.set(hash, list);
        const t = state.decided ? state.builtTree() : undefined;
        if (t === undefined || state.hashes === undefined) continue;
        for (const [key, hash] of state.hashes) {
          const list = this.kept.has(hash) && state.unpredicted(key, t);
          if (list) lists.set(hash, list);
        }
        for (const [key, hash] of state.others) {
          const seen = [
            state.unpredicted(key, t),
            state.readsFound.get(hash),
            state.otherLists.get(hash),
          ].filter((l) => l !== undefined);
          if (seen.length > 0)
            lists.set(hash, [...new Set(seen.flat())].sort());
        }
      }
      this.store.writeSummaries(this.kept, new Set(lists.keys()));
      this.store.writeWatched(lists);
    }
    for (const state of this.states.values()) {
      if (unmarked.has(state.name) || state.skipped !== undefined) continue;
      if (state.resolved !== undefined)
        this.store.writeResolutions(
          state.name,
          state.resolved.kept,
          state.resolved.listing,
        );
      if (state.env !== undefined) this.store.writeEnv(state.name, state.env);
      if (state.env !== undefined && this.shared !== undefined)
        state.platform.finished?.({
          env: state.env,
          hashes: this.shared.hashes,
          settings: state.settings,
          settingsFile: state.settingsFile,
          shares: state.shares(),
          part: state.part(),
        });
    }
    this.writeStats();
    let complete = unhandled === 0 && !shared && unmarked.size === 0;
    for (const module of modules) {
      const k = moduleKey(module.project.name, module.moduleId);
      const p = planned.get(k);
      const e = ended.get(k);
      if (p === undefined || e === undefined) continue;
      const settled = judged.get(k);
      if (judged.has(k)) loud(p.key, settled);
      if (settled !== undefined && 'tripped' in settled)
        this.store.removeEntry(p.state.name, p.key);
      if (unhandled > 0 || shared || unmarked.has(p.state.name)) continue;
      const out = judged.has(k)
        ? judged.get(k)
        : e.cancelling || leftOut(p.pattern, [...module.children.allTests()])
          ? undefined
          : await this.full(p, module, e, p.entry?.record, false, false);
      this.flipsOf(p, out);
      if (out === undefined || !('entry' in out)) complete = false;
      if (out === undefined) continue;
      const refused =
        'entry' in out
          ? p.state.platform.refuses?.(
              p.key,
              e.arrival.moduleId,
              p.state.tree(),
            )
          : undefined;
      if ('failed' in out)
        this.vitest.logger.error(WORDS.unrecorded(p.key, out.failed));
      else if (refused !== undefined) {
        this.vitest.logger.log(WORDS.unrecorded(p.key, refused));
        this.store.removeEntry(p.state.name, p.key);
        complete = false;
      } else if ('entry' in out)
        this.store.writeEntry(p.state.name, p.key, {
          ...out.entry,
          ...(p.state.env === undefined ? {} : { env: p.state.env.key }),
        });
    }
    if (complete && !this.cancelling()) {
      const start = performance.now();
      this.noticed = this.changes(true);
      this.changesMs = performance.now() - start;
    }
    return unhandled === 0 && !shared;
  }

  /**
   * One line per unit that changed since the last decision of its projects and that no record of them depends
   * on, a unit that is gone left out; `keep` makes this tree the last decision. Nothing is said for projects
   * with no tree kept yet or no record at all.
   */
  private changes(keep: boolean, running?: ReadonlySet<string>): string[] {
    const byPlace = new Map<string, ProjectState[]>();
    for (const s of this.states.values()) {
      if (!s.decided || s.shares()) continue;
      byPlace.set(s.place, [...(byPlace.get(s.place) ?? []), s]);
    }
    const out = new Set<string>();
    for (const [place, group] of byPlace) {
      const t = group[0]!.tree();
      const now = new Map([...t.all()].map(([id, text]) => [id, sha(text)]));
      const was = this.store.tree(place);
      const records = group.flatMap((s) =>
        s.tree().p.specs.flatMap((spec) => {
          const got = this.store.entry(s.name, spec);
          return got === undefined ? [] : [got.record];
        }),
      );
      if (keep) this.store.writeTree(now, place);
      if (was === undefined || records.length === 0) continue;
      const keyed = new Set(group.flatMap((s) => envFiles(s.env)));
      const fromWorkspace = (file: string) =>
        place === '' ? file : `${place}/${file}`;
      const shown = keyOf(real(this.vitest.config.root), group[0]!.root);
      const whole = new Set(group.flatMap((s) => [...s.tree().wholeFiles()]));
      const hashed = { all: () => now, wholeFiles: () => whole };
      const own = (file: string) =>
        group[0]!.platform.reportsOutside || !file.startsWith('../');
      for (const unit of uncovered(was, hashed, records)) {
        const file = fileOfUnit(unit);
        if (!now.has(unit) || keyed.has(fromWorkspace(file)) || !own(file))
          continue;
        if (group.some((s) => running?.has(moduleKey(s.name, file)))) continue;
        out.add(otherWords({ kind: 'uncovered', unit: under(shown, unit) }));
      }
    }
    return [...out].sort();
  }

  /** The stamps of every file hashed this invocation, beside those of files not seen again. */
  private writeStats() {
    const ctx = this.shared;
    if (ctx === undefined) return;
    const stamps: StatCache = { ...this.stats };
    for (const c of [ctx.hashes.cache(), ...this.disks.map((d) => d.cache())])
      Object.assign(stamps, c);
    this.disks = [];
    this.store.writeStats(stamps);
  }

  /**
   * What is kept of a file that ran in full and finished: an entry, or nothing. Its fresh failures run once
   * more first; `held`: its report is not out yet. Nothing more runs after it.
   */
  private async full(
    p: Planned,
    module: TestModule,
    e: Ended,
    old: SpecRecord | undefined,
    pin: boolean,
    held: boolean,
  ): Promise<Settled> {
    const cases = [...module.children.allTests()];
    if (e.cancelling || unfinished(cases, e.arrival.windows)) return undefined;
    const t = p.state.tree();
    const task = experimental_getRunnerTask(module);
    const file = e.arrival.recording;
    const how = { run: 'full', pin } as const;
    const output = p.state.settings.testOutput;
    try {
      if (
        file === undefined ||
        raisedOutsideTests(task) ||
        e.arrival.elsewhere === true
      ) {
        const empty = record(
          t,
          p.key,
          noRecording(p.key),
          new Map(),
          old,
          this.counter(),
          how,
          p.state.marks(t),
          p.state.wholeFile(p.key),
        );
        return {
          entry: {
            record: {
              ...empty,
              uncacheable: true,
              ...(e.arrival.elsewhere === true ? { elsewhere: true } : {}),
            },
            tree: null,
            tasks: {},
          },
        };
      }
      const r = recording(t, p.key, file, e.arrival.windows, e.arrival.text);
      if (p.state.platform.opaque?.(e.arrival.moduleId) === true)
        r.opaque = true;
      const results = resultsOf(r, cases);
      const tree = storeTree(task, {
        testOutput: output,
        ...this.snapshotsOf(module),
      });
      const make = this.making(p, e, r, results, old, how);
      const rec = await this.confirm(p, e, r, results, tree, make, held);
      return { entry: entryOf(rec, tree, r, output) };
    } catch (err) {
      return { failed: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Says once each test the entry made flaky that the record it was decided from did not hold. */
  private flipsOf(p: Planned, out: Settled) {
    if (out === undefined || !('entry' in out)) return;
    const was = new Set(p.entry?.record.flaky ?? []);
    for (const id of out.entry.record.flaky)
      if (!was.has(id)) this.flips.add(WORDS.flaky(`${p.key} > ${id}`));
  }

  private async closeSecond() {
    const second = this.second;
    this.second = undefined;
    await second?.close();
    if (this.passes !== undefined) this.store.closeRun(this.passes);
    this.passes = undefined;
  }
}

/** A test left pending, or skipped with a note while it did not skip itself: the run was cut short. */
const unfinished = (
  cases: TestCase[],
  windows: ReadonlyMap<string, TestWindow>,
) =>
  cases.some((c) => {
    const r = c.result();
    return (
      r.state === 'pending' ||
      (r.state === 'skipped' &&
        r.note !== undefined &&
        windows.get(c.id)?.ended !== 'skip')
    );
  });

/** A name filter left a test out: its state is not the test's own. */
const leftOut = (pattern: RegExp | string | undefined, cases: TestCase[]) =>
  pattern !== undefined &&
  pattern !== '' &&
  cases.some((c) => !experimental_getRunnerTask(c).fullTestName.match(pattern));

/** The runner's state of every test in a stored tree, by the runner's id. */
function states(node: StoredTask, into = new Map<string, unknown>()) {
  for (const t of node.tasks ?? []) {
    if (t.type === 'suite') states(t, into);
    else
      into.set(t.id, (t['result'] as { state?: unknown } | undefined)?.state);
  }
  return into;
}

/**
 * A test the record keeps an older result for (skipped in this run) has no node in this run's tree that
 * reports that result: the entry names no node for it, so the next decision runs the file in full.
 */
function entryOf(
  rec: SpecRecord,
  tree: StoredTask | undefined,
  r: Recording,
  testOutput: boolean,
): Entry {
  const now = tree === undefined ? new Map<string, unknown>() : states(tree);
  const tasks: Record<string, string> = {};
  for (const [id, kept] of Object.entries(rec.tests)) {
    const t = r.tests[id];
    if (t === undefined) continue;
    if (kept.result !== undefined && now.get(t.task) !== kept.result.state)
      continue;
    tasks[id] = t.task;
  }
  return {
    record: rec,
    tree: tree ?? null,
    tasks,
    ...(testOutput ? { output: true } : {}),
  };
}
