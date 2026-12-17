import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Vitest } from 'vitest/node';
import type {
  Entry,
  Hasher,
  Hazard,
  Plan,
  Previewed,
} from '@mmstack/alibi/addon';
import type { Layout } from './builder';
import type { Handoff, Handover, Untrusted } from './placed';

/** The options of the Angular unit-test executor, as nx hands them over: the files' and the command line's. */
export type Options = Record<string, unknown>;

/** What the step takes of nx's executor context. */
export type Context = {
  root: string;
  cwd?: string;
  isVerbose?: boolean;
  projectName?: string;
  targetName?: string;
  configurationName?: string;
  /** The target as the project names it, before nx made the options of it. */
  target?: {
    options?: Options;
    configurations?: Record<string, Options>;
    defaultConfiguration?: string;
  };
  projectsConfigurations?: {
    projects: Record<string, { root: string; sourceRoot?: string }>;
  };
};

export type Result = { success: boolean };

/** How the step runs the builder for the tool that started it. */
export type Runner = {
  /** The workspace root, as the tool gives it. */
  root: string;
  /** The options in force, from those the step was handed; throws what the tool throws when they do not meet the builder's schema. */
  options(given: Options): Options;
  run(options: Options): AsyncIterable<Result>;
  /** Says an error of the options as the tool says it. */
  sayError(e: unknown): void;
};

/** What the step decides with: how it runs the builder, and the project and target the tool started it for. */
export type Door = Runner & {
  layout: Layout;
  project: string;
  /** The project's folder and its source folder, from the workspace root; none when the tool knows no folder for the project. */
  folder: string | undefined;
  sourceRoot: string | undefined;
  target: string | undefined;
  configuration: string | undefined;
  /** The builder's defaults laid under options read from the files. */
  defaults(options: Options): Promise<Options>;
};

/** What of a door the step decides with: the project and target, not how the builder runs. */
export type Deciding = Pick<
  Door,
  | 'root'
  | 'layout'
  | 'project'
  | 'folder'
  | 'sourceRoot'
  | 'target'
  | 'configuration'
  | 'defaults'
>;

/** The part of the key the step sees, by what it is made of. */
export type Outside = {
  options: string;
  environment: string;
  /** The variables of `SESSION`: compared only when no note says which of them the last run read. */
  session: string;
  terminal: string;
  versions: string;
  tool: string;
};

/**
 * What the step decided. `report`: no test has to run, and every spec file is reported from the store.
 * `build`: the builder runs with every spec file, or with `include` alone; `line` says why, when the step
 * must say it. `untrusted`: the file that keeps the project from being built in part, once the tree is there;
 * `cycle`: the import cycle that does, and the statement that reads across it while its module loads.
 */
export type Before =
  | {
      kind: 'report';
      project: string;
      workspace: string;
      files: (Previewed & { entry: Entry })[];
      /** What a build hands the run, when the report cannot be made. */
      handoff: Handoff;
      untrusted?: Untrusted;
      cycle?: Cycle;
    }
  | {
      kind: 'build';
      line?: string;
      /** Why nothing could be decided, for `alibi why`. */
      reason?: string;
      handoff?: Handoff;
      files?: Previewed[];
      /** The builder's spec files, once found. */
      specs?: string[];
      /** The only spec files the builder is handed: those with something to run. */
      include?: string[];
      untrusted?: Untrusted;
      cycle?: Cycle;
    };

/** An import cycle whose order a test can see: its files, and the statement that reads across it. */
export type Cycle = { files: string[]; hazard: Hazard };

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

const sha = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/** The tool's own modules, imported while a module loader that follows their imports is open. */
async function lib() {
  const [core, placed, words, made] = await Promise.all([
    import('./core'),
    import('./placed'),
    import('./words.built'),
    import('./angular'),
  ]);
  const angular = made.angular();
  return { core, placed, words, angular };
}

/**
 * Variables a terminal, a shell or nx sets per session or per task, by which no test run is configured: each
 * is keyed only once a run read it by name.
 */
export const SESSION: readonly string[] = [
  'COLUMNS',
  'ITERM_SESSION_ID',
  'LINES',
  'NX_INVOCATION_ANCESTOR_PIDS',
  'NX_TASK_HASH',
  'OLDPWD',
  'PWD',
  'SHLVL',
  'TERM_SESSION_ID',
  '_',
];

const sorted = (env: NodeJS.ProcessEnv, keep: (name: string) => boolean) =>
  Object.fromEntries(
    Object.entries(env)
      .filter(([k]) => keep(k))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );

/** A package's version as the workspace's own `node_modules` holds it, whatever `NODE_PATH` says. */
function versionOf(workspace: string, name: string): string {
  try {
    const text = readFileSync(
      join(workspace, 'node_modules', name, 'package.json'),
      'utf8',
    );
    return String((JSON.parse(text) as { version?: unknown }).version);
  } catch {
    return '';
  }
}

/**
 * The part of the key the step sees: the options as given but those that only choose what runs or say how it is
 * reported, the process environment, the terminal, the versions.
 */
export async function outsideOf(
  options: Options,
  workspace: string,
  env: NodeJS.ProcessEnv = process.env,
  files?: Hasher,
): Promise<Outside> {
  const { core, placed } = await lib();
  const value = (v: unknown) => sha(core.serialize(core.plain(v)));
  const kept = placed.keptOptions(options);
  const versions = Object.fromEntries(
    ['vitest', 'vite', '@angular/build', '@nx/angular', 'esbuild'].map((n) => [
      n,
      versionOf(workspace, n),
    ]),
  );
  return {
    options: value(kept),
    environment: value(sorted(env, (k) => !SESSION.includes(k))),
    session: value(sorted(env, (k) => SESSION.includes(k))),
    terminal: value(process.stdout.isTTY === true),
    versions: value(versions),
    tool: value([
      core.VERSION,
      core.FORMAT,
      process.version,
      core.toolPart(core.TOOL_DIR, files ?? core.hasher(), core.CORE_ENTRIES),
    ]),
  };
}

/** The one string the run keeps of the outside part. */
export const outsideKey = (o: Outside) =>
  sha(JSON.stringify(Object.entries(o)));

/** Variables read by the pattern of their name: vite's and vitest's own. */
const BY_PATTERN = (name: string) =>
  name.startsWith('VITE_') || name.startsWith('VITEST_');

/** The variables of `names` and those read by pattern, each with its value or `null` when it is not set, hashed. */
export function environmentOf(
  env: NodeJS.ProcessEnv,
  names: readonly string[],
): string {
  const all = new Set(names);
  for (const k of Object.keys(env)) if (BY_PATTERN(k)) all.add(k);
  return sha(
    JSON.stringify([...all].sort().map((k) => [k, env[k] ?? null] as const)),
  );
}

/** What the step noted of the last run it started: the variables read by name, keyed with their values then. */
export type Note = { outside: string; names: string[]; environment: string };

const NOTE = (project: string) => `note\n${project}`;

export function noteOf(
  folder: { read(id: string): string | undefined },
  project: string,
): Note | undefined {
  try {
    const got = JSON.parse(folder.read(NOTE(project)) ?? '') as Partial<Note>;
    return typeof got.outside === 'string' &&
      typeof got.environment === 'string' &&
      Array.isArray(got.names) &&
      got.names.every((n) => typeof n === 'string')
      ? (got as Note)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The names a process reads of its environment one by one, as against a copy of the whole of it: a spread, an
 * `Object.entries`, a `for in` or `Object.keys` then each name in turn. A read of a name the last listing
 * returned, later in its order than the read before, in the same turn, is the copy's.
 */
export type Noting = { start: NodeJS.ProcessEnv; names: () => string[] };

const NOTING = Symbol.for('@mmstack/alibi.noting');

type Noted = { [NOTING]?: Noting };

/** Puts a proxy on `process.env` that notes each name read by name; the function it returns takes it off. */
export function noteReads(): () => void {
  const target = process.env;
  const start = { ...target };
  const names = new Set<string>();
  let listed: Map<string, number> | undefined;
  let at = -1;
  const listedRead = (k: string, ordered: boolean) => {
    const i = listed?.get(k);
    if (i === undefined || (ordered && i <= at)) return false;
    if (ordered) at = i;
    return true;
  };
  process.env = new Proxy(target, {
    get(t, k) {
      if (typeof k === 'string' && !listedRead(k, true)) names.add(k);
      return Reflect.get(t, k);
    },
    has(t, k) {
      if (typeof k === 'string') names.add(k);
      return Reflect.has(t, k);
    },
    set: (t, k, v) => Reflect.set(t, k, v),
    getOwnPropertyDescriptor(t, k) {
      if (typeof k === 'string' && !listedRead(k, false)) names.add(k);
      return Reflect.getOwnPropertyDescriptor(t, k);
    },
    ownKeys(t) {
      const keys = Reflect.ownKeys(t);
      const strings = keys.filter((k): k is string => typeof k === 'string');
      listed = new Map(strings.map((k, i) => [k, i]));
      at = -1;
      const now = listed;
      queueMicrotask(() => {
        if (listed === now) listed = undefined;
      });
      return keys;
    },
  });
  (globalThis as Noted)[NOTING] = { start, names: () => [...names].sort() };
  return () => {
    process.env = target;
    (globalThis as Noted)[NOTING] = undefined;
  };
}

const noting = (): Noting | undefined => (globalThis as Noted)[NOTING];

/** The builder's own discovery of a project's spec files, from the installed `@angular/build`. */
function specFiles(
  workspace: string,
  options: Options,
  sourceRoot: string,
): Promise<string[]> {
  const require = createRequire(join(workspace, 'package.json'));
  const pkg = require.resolve('@angular/build/package.json');
  const discovery = require(
    join(dirname(pkg), 'src/builders/unit-test/test-discovery.js'),
  ) as {
    findTests(
      include: string[],
      exclude: string[],
      workspaceRoot: string,
      projectSourceRoot: string,
    ): Promise<string[]>;
  };
  const list = (v: unknown, or: string[]) =>
    Array.isArray(v) ? v.map(String) : or;
  return discovery.findTests(
    list(options['include'], ['**/*.spec.ts']),
    list(options['exclude'], []),
    workspace,
    sourceRoot,
  );
}

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/** How long each part of the last decision took, in ms. */
export const stepTimes: Record<string, number> = {};

let mark = 0;

const lap = (part: string) => {
  const now = performance.now();
  stepTimes[part] = now - mark;
  mark = now;
};

/** The Angular executor's entry in `@nx/angular`'s own `executors.json`, from the workspace. */
function angularEntry(workspace: string) {
  const require = createRequire(join(workspace, 'package.json'));
  const dir = dirname(require.resolve('@nx/angular/package.json'));
  const table = require(join(dir, 'executors.json')) as {
    executors: Record<string, { implementation: string; schema: string }>;
  };
  return { require, dir, entry: table.executors['unit-test']! };
}

type Schema = { properties?: Record<string, unknown> };

/** nx's own handling of an executor's options: the functions it makes them with for every executor. */
type Params = {
  coerceTypesInOptions(o: Options, schema: Schema): Options;
  setDefaults(o: Options, schema: Schema): Options;
  combineOptionsForExecutor(
    commandLine: Options,
    configuration: string | undefined,
    target: NonNullable<Context['target']>,
    schema: Schema,
    project: string | undefined,
    relativeCwd: string,
    verbose: boolean,
  ): Options;
};

/** The Angular executor's schema and nx's functions for options, both from the workspace. */
function angularSchema(workspace: string) {
  const { require, dir, entry } = angularEntry(workspace);
  return {
    schema: require(join(dir, entry.schema)) as Schema,
    params: require('nx/src/utils/params.js') as Params,
    output: (
      require('nx/src/utils/output.js') as {
        output: { error(o: { title: string; bodyLines: string[] }): void };
      }
    ).output,
  };
}

/**
 * The options with the defaults of the Angular executor's schema and each value of the type that schema gives
 * it, as nx makes them for that executor.
 */
export function withDefaults(options: Options, workspace: string): Options {
  const { schema, params } = angularSchema(workspace);
  return structuredClone(
    params.setDefaults(
      params.coerceTypesInOptions(structuredClone(options), schema),
      schema,
    ),
  );
}

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/** The schema of the step's builder, as the package ships it beside its `package.json`. */
function builderSchema(): Record<string, unknown> {
  for (
    let dir = dirname(fileURLToPath(import.meta.url));
    ;
    dir = dirname(dir)
  ) {
    const file = join(dir, 'builder.schema.json');
    if (existsSync(file))
      return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (existsSync(join(dir, 'package.json')) || dirname(dir) === dir)
      throw new Error(`no builder.schema.json beside ${dir}`);
  }
}

/**
 * A value with what the Angular CLI fills in where it is not given: the schema's default, else an empty list or
 * object; every property of an object is set, to `undefined` when nothing fills it, as the CLI sets it.
 */
function filled(value: unknown, schema: unknown): unknown {
  if (!isObject(schema)) return value;
  const v = value ?? structuredClone(schema['default']);
  const t = schema['type'];
  const types = new Set(
    typeof t === 'string' ? [t] : Array.isArray(t) ? t : [],
  );
  const type =
    types.size === 1
      ? [...types][0]
      : types.size === 2 && types.has('array') && types.has('object')
        ? 'array'
        : undefined;
  if (type === 'array') return v ?? [];
  if (type !== 'object') return v;
  if (v !== undefined && !isObject(v)) return v;
  const out: Record<string, unknown> = { ...v };
  const properties = isObject(schema['properties']) ? schema['properties'] : {};
  for (const [k, sub] of Object.entries(properties))
    out[k] = filled(out[k], sub);
  return out;
}

/**
 * The options with what the Angular CLI lays under them against the step's builder schema before the builder
 * gets them: each option's default, else an empty list or object.
 */
export function builderDefaults(options: Options): Options {
  return filled(structuredClone(options), {
    ...builderSchema(),
    type: 'object',
  }) as Options;
}

/**
 * The options as nx makes them for the Angular executor's own schema, from the target as the project names it
 * and the values the command line gave: this step's own schema names no option, so nx hands those on as they
 * were written. Throws what nx throws for that executor when they do not meet its schema.
 */
export function asTheTarget(options: Options, context: Context): Options {
  const { schema, params } = angularSchema(context.root);
  const target = context.target ?? { options };
  const config = context.configurationName;
  const named = {
    ...(target.options ?? {}),
    ...(config === undefined ? {} : (target.configurations?.[config] ?? {})),
  };
  const given = Object.fromEntries(
    Object.entries(options).filter(([k, v]) => !same(named[k], v)),
  );
  return structuredClone(
    params.combineOptionsForExecutor(
      given,
      config,
      target,
      schema,
      context.projectName,
      relative(context.root, context.cwd ?? context.root),
      context.isVerbose === true,
    ),
  );
}

/** An error of the options, said as nx says it when it runs the Angular executor itself. */
function sayAsNx(workspace: string, e: unknown): void {
  const { output } = angularSchema(workspace);
  const text =
    typeof e === 'object' && e !== null && 'message' in e
      ? String((e as { message: unknown }).message)
      : String(e);
  const lines = text.split('\n');
  output.error({
    title: lines[0]!,
    bodyLines: [
      ...lines.slice(1),
      ...(e instanceof Error && e.stack
        ? ['Pass --verbose to see the stacktrace.']
        : []),
    ],
  });
}

/** How the step runs the builder under nx: nx's own handling of the options, and the Angular executor. */
function nxRunner(context: Context): Runner {
  return {
    root: context.root,
    options: (given) => asTheTarget(given, context),
    run: (options) => angular(options, context),
    sayError: (e) => sayAsNx(context.root, e),
  };
}

/** The step's door under nx; none when nx names no project. */
export function nxDoor(context: Context): Door | undefined {
  const project = context.projectName;
  if (project === undefined) return undefined;
  const conf = context.projectsConfigurations?.projects[project];
  return {
    ...nxRunner(context),
    layout: 'nx',
    project,
    folder: conf?.root,
    sourceRoot: conf?.sourceRoot,
    target: context.targetName,
    configuration: context.configurationName,
    defaults: async (options) => withDefaults(options, real(context.root)),
  };
}

/**
 * What the next run of the target would do, decided from the store and the source alone, the way the run
 * decides inside vitest. `why`: for `alibi why`, which is not started by nx: the environment and the
 * terminal are not compared (the task's are not this shell's).
 */
export function before(
  options: Options,
  context: Context,
  why = false,
): Promise<Before> {
  return decide(options, nxDoor(context), why);
}

/** What the run places the project by, as the door started the step: the target, its configuration, the files, the project's folder. */
function placing(
  door: Deciding,
  workspace: string,
): Pick<Handoff, 'target' | 'configuration' | 'layout' | 'folder'> {
  return {
    layout: door.layout,
    ...(door.target === undefined ? {} : { target: door.target }),
    ...(door.configuration === undefined
      ? {}
      : { configuration: door.configuration }),
    ...(door.folder === undefined
      ? {}
      : { folder: join(workspace, door.folder) }),
  };
}

/**
 * Options under which the step never answers for the run, so the builder runs: the run is not one
 * pass over every test (watch, debug, ui, a filter, a list), it measures the build (coverage), tests
 * share state (isolate off), or the runner is given arguments the step cannot read.
 */
export function alwaysBuilds(options: Options): boolean {
  const watch = options['watch'] ?? process.stdout.isTTY === true;
  const runnerArgs = options['runnerArgs'];
  return (
    watch === true ||
    options['debug'] === true ||
    options['listTests'] === true ||
    options['ui'] === true ||
    options['coverage'] === true ||
    options['isolate'] === false ||
    options['filter'] !== undefined ||
    (Array.isArray(runnerArgs) && runnerArgs.length > 0)
  );
}

/** `before` behind a door; a step whose door cannot name its project does not decide. */
export async function decide(
  options: Options,
  door: Deciding | undefined,
  why = false,
): Promise<Before> {
  for (const k of Object.keys(stepTimes)) delete stepTimes[k];
  mark = performance.now();
  const L = await lib();
  lap('load');
  const say = L.words.builtWords;
  const project = door?.project ?? '';
  const unplaced = (missing: 'project' | 'target' | 'tsconfig') => ({
    kind: 'build' as const,
    line: say({
      kind:
        door?.layout === 'angular' ? 'step unplaced angular' : 'step unplaced',
      project,
      missing,
    }),
  });
  if (door?.folder === undefined) return unplaced('project');
  const workspace = real(door.root);
  if (alwaysBuilds(options)) return { kind: 'build' };
  const folder = join(workspace, door.folder);
  const sourceRoot =
    door.sourceRoot === undefined
      ? join(folder, 'src')
      : join(workspace, door.sourceRoot);
  const specs = await specFiles(workspace, options, sourceRoot);
  lap('spec files');
  if (specs.length === 0) return { kind: 'build' };
  const found = await decideFor(L, options, door, why, workspace, specs);
  return found.kind === 'build' ? { ...found, specs } : found;
}

async function decideFor(
  L: Awaited<ReturnType<typeof lib>>,
  options: Options,
  door: Deciding,
  why: boolean,
  workspace: string,
  specs: string[],
): Promise<Before> {
  const say = L.words.builtWords;
  const project = door.project;
  const unplaced = (missing: 'project' | 'target' | 'tsconfig') => ({
    kind: 'build' as const,
    line: say({
      kind:
        door.layout === 'angular' ? 'step unplaced angular' : 'step unplaced',
      project,
      missing,
    }),
  });
  const at = placing(door, workspace);
  const placed = L.placed.placeOf(workspace, specs, {
    ...at,
    project,
    handed: options,
  });
  if (typeof placed === 'string') return unplaced(placed);
  const own = await door.defaults(placed.target.fileOptions);
  if (
    !same(own['include'], options['include']) ||
    !same(own['exclude'], options['exclude'])
  )
    return { kind: 'build' };
  const store = new L.core.Store(L.core.storeDir(door.root), project);
  const folder = store.addon(L.angular.name);
  const vars = noting()?.start ?? process.env;
  const outside = await outsideOf(
    options,
    workspace,
    vars,
    L.core.hasher(store.stats()),
  );
  const handoff: Handoff = {
    project,
    ...at,
    outside: outsideKey(outside),
    parts: outside,
    options,
  };
  const h: Handover | undefined = L.placed.handover(folder, project);
  lap('place and outside');
  if (h === undefined)
    return { kind: 'build', handoff, reason: say({ kind: 'step unknown' }) };
  const settingsNow = L.core.settingsFiles(L.core.settingsRoot(workspace));
  if (
    h.settingsFile === undefined ||
    settingsNow.length > 1 ||
    (settingsNow[0] ?? null) !== h.settingsFile
  )
    return { kind: 'build', handoff, reason: say({ kind: 'step settings' }) };
  const files = L.core.hasher(store.stats());
  const note = noteOf(folder, project);
  const environmentMoved =
    h.parts['environment'] !== outside.environment ||
    (note !== undefined && note.outside === h.outside
      ? environmentOf(vars, note.names) !== note.environment
      : h.parts['session'] !== outside.session);
  const moved =
    (why
      ? (['options', 'versions', 'tool'] as const).some(
          (k) => h.parts[k] !== outside[k],
        )
      : (['options', 'terminal', 'versions', 'tool'] as const).some(
          (k) => h.parts[k] !== outside[k],
        ) || environmentMoved) ||
    h.envFiles.some(([path, hash]) => files.hash(path) !== hash);
  if (moved)
    return { kind: 'build', handoff, reason: say({ kind: 'step moved' }) };
  if (h.shares || h.settings.shadow || h.settings.steps > 0)
    return { kind: 'build', handoff };
  const ctx = L.core.contextOf(workspace, h.triggers, store.stats());
  lap('walk');
  const root = real(placed.folder);
  const angular = L.angular;
  const keyed = (input: Handover['inside'], t?: unknown) =>
    L.core.envKey(
      {
        ...L.core.unstored(input),
        addons: [
          L.core.addonKey(
            angular,
            L.placed.placedInput(placed, root, t as never),
            true,
          ),
        ],
      },
      ctx.keys,
      ctx.hashes,
    );
  let asked = false;
  const { specifiers } = L.core;
  const pt = await L.placed.placedTree({
    name: project,
    root,
    placed,
    how: {
      globals: h.globals,
      edges: angular.edges === undefined ? [] : [angular.edges],
    },
    version: h.version,
    summaries: { get: (hash) => store.summary(hash), keep: () => {} },
    ctx,
    store,
    env: () => keyed(h.pre).key,
    base: (summaryOf) => ({
      ask: async () => {
        asked = true;
        return null;
      },
      externalized: () => {
        asked = true;
        return false;
      },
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
    }),
  });
  lap('tree');
  if (asked || !pt.resolver) {
    const was = new Map(h.env.parts);
    const parts = keyed(h.inside)
      .parts.filter(([n, x]) => was.get(n) !== x)
      .map(([n]) => n);
    return {
      kind: 'build',
      handoff,
      reason:
        parts.length > 0
          ? say({ kind: 'step environment', parts, addons: [angular] })
          : say({ kind: 'step unresolved' }),
    };
  }
  const env = keyed(h.inside, pt.tree);
  lap('key');
  Object.assign(pt.tree.p, { env: env.key });
  const now = L.core.disk(ctx.workspace, store.stats());
  const globs = L.core.globsOf(h.settings, workspace, root);
  const off = store.off() || L.core.fresh();
  const envs = store.envs(project);
  const decided: Previewed[] = specs.map((moduleId) => {
    const got = L.core.planFile({
      tree: pt.tree,
      store,
      project,
      root,
      moduleId,
      off,
      env: env.key,
      settings: h.settings,
      marks: () => globs.marks(pt.tree),
      wholeFile: (key) => globs.wholeFile(key),
      part: h.part,
      now,
    });
    const base = { project, moduleId, shares: false };
    if (got === undefined)
      return { ...base, plan: undefined, entry: undefined };
    const was = [envs?.current, envs?.previous].find(
      (k) => k !== undefined && k.key === got.entry?.env,
    );
    return {
      ...base,
      plan: got.plan as Plan,
      entry: got.entry,
      ...(got.noOutput ? { noOutput: true } : {}),
      ...(h.settings.cacheFailures ? {} : { failuresOff: true as const }),
      ...(was === undefined ? {} : { env: L.core.envChanges(was, env) }),
    };
  });
  lap('decision');
  const stored = (f: Previewed) =>
    f.plan?.run === 'cached' &&
    f.entry !== undefined &&
    typeof f.entry.tree === 'object' &&
    f.entry.tree !== null;
  const layout = L.placed.layoutPart(
    pt.tree,
    root,
    workspace,
    undefined,
    L.placed.tsconfigOf(placed),
  );
  const untrusted = {
    ...(layout.untrusted === undefined ? {} : { untrusted: layout.untrusted }),
    ...(layout.hazard === undefined
      ? {}
      : { cycle: { files: layout.cycles[0]!, hazard: layout.hazard } }),
  };
  const expected = { ...handoff, expected: env.key };
  if (decided.every(stored))
    return {
      kind: 'report',
      project,
      workspace: door.root,
      files: decided as (Previewed & { entry: Entry })[],
      handoff: expected,
      ...untrusted,
    };
  const unbuilt = decided.filter(stored).map((f) => f.moduleId);
  const include = decided.filter((f) => !stored(f)).map((f) => f.moduleId);
  if (
    layout.untrusted !== undefined ||
    layout.cycles.length > 0 ||
    unbuilt.length === 0 ||
    include.some((f) => PATTERN.test(f))
  )
    return { kind: 'build', handoff: expected, files: decided, ...untrusted };
  return {
    kind: 'build',
    handoff: { ...expected, specs, unbuilt, owed: [...unbuilt] },
    files: decided,
    include,
  };
}

/** A character that makes the builder read a path of `include` as a glob. */
const PATTERN = /[*?[\]{}()!+@]/;

/** A path under the root as a glob of vitest's `include` that matches only itself. */
export const literal = (root: string, path: string) =>
  relative(root, path)
    .split(sep)
    .join('/')
    .replace(/[()[\]{}*?|!+@\\]/g, '\\$&');

type Reporters = unknown[] | undefined;

/** The reporters and output file the builder's vitest would take: the options', else the runner config's. */
async function reportingOf(
  options: Options,
  workspace: string,
  folder: string,
): Promise<{ reporters: Reporters; outputFile: unknown }> {
  const given = options['reporters'];
  const reporters = Array.isArray(given) ? given : undefined;
  let file: string | undefined;
  const rc = options['runnerConfig'];
  if (typeof rc === 'string' && rc !== '') file = join(workspace, rc);
  else if (rc === true || rc === '')
    for (const dir of [folder, workspace])
      for (const ext of ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'])
        if (
          file === undefined &&
          existsSync(join(dir, `vitest-base.config.${ext}`))
        )
          file = join(dir, `vitest-base.config.${ext}`);
  let test: { reporters?: unknown; outputFile?: unknown } = {};
  if (
    file !== undefined &&
    (reporters === undefined || options['outputFile'] === undefined)
  ) {
    const { loadConfigFromFile } = await import('vite');
    const got = await loadConfigFromFile(
      { command: 'serve', mode: 'test' },
      file,
      workspace,
      'silent',
    );
    test = (got?.config as { test?: typeof test } | undefined)?.test ?? {};
  }
  const own = test.reporters;
  return {
    reporters:
      reporters ??
      (Array.isArray(own) ? own : own === undefined ? undefined : [own]),
    outputFile: options['outputFile'] ?? test.outputFile,
  };
}

/** What the report answered: `cannot` when some spec file it was handed could not be reported from the store. */
export type Reported =
  | { kind: 'passed' }
  | { kind: 'failed' }
  | { kind: 'cannot'; files: number };

/**
 * Reports every spec file of the project from the store through vitest's own reporters, with no test run and
 * nothing built: a bare vitest whose sequencer hands each stored file to the reporters and keeps none to run.
 * Before anything is reported, every spec file must be found by vitest and rebuilt from its record; when one is
 * not, nothing is reported and the answer is `cannot`.
 */
export async function report(
  b: Extract<Before, { kind: 'report' }>,
  options: Options,
  folder: string,
): Promise<Reported> {
  const { createVitest } = await import('vitest/node');
  const L = await lib();
  const { reporters, outputFile } = await reportingOf(
    options,
    b.workspace,
    folder,
  );
  const byId = new Map(b.files.map((f) => [f.moduleId, f]));
  const failing = (node: unknown): boolean => {
    const n = node as {
      result?: { state?: string; errors?: unknown[] };
      tasks?: unknown[];
    };
    return (
      n.result?.state === 'fail' ||
      (n.result?.errors?.length ?? 0) > 0 ||
      (n.tasks ?? []).some(failing)
    );
  };
  const failed = b.files.some((f) => failing(f.entry.tree));
  const rebuilt = new Map<
    string,
    NonNullable<ReturnType<typeof L.core.rebuildTree>>
  >();
  class Stored {
    constructor(private readonly vitest: Vitest) {}
    async shard<T>(files: T[]): Promise<T[]> {
      return files;
    }
    async sort(specs: { moduleId: string }[]) {
      for (const spec of specs) {
        const file = rebuilt.get(spec.moduleId);
        if (file !== undefined)
          await L.core.injectTree(this.vitest, L.core.dropLogs(file));
      }
      return [];
    }
  }
  const v = await createVitest(
    'test',
    {
      root: b.workspace,
      config: false,
      watch: false,
      name: b.project,
      include: b.files.map((f) => literal(b.workspace, f.moduleId)),
      reporters: [...(reporters ?? ['default']), L.core.cachedSummary()],
      ...(outputFile === undefined ? {} : { outputFile }),
      sequence: { sequencer: Stored },
      passWithNoTests: true,
    } as never,
    { server: { watch: null } } as never,
  );
  try {
    for (const spec of await v.globTestSpecifications()) {
      const f = byId.get(spec.moduleId);
      const file =
        f && L.core.rebuildTree(f.entry.tree as never, spec as never, {});
      if (file !== undefined) rebuilt.set(spec.moduleId, file);
    }
    const missed = b.files.filter((f) => !rebuilt.has(f.moduleId)).length;
    if (missed > 0) return { kind: 'cannot', files: missed };
    await v.start();
  } finally {
    await v.close();
  }
  return !failed && byId.size > 0 ? { kind: 'passed' } : { kind: 'failed' };
}

/** The Angular executor, found through `@nx/angular`'s own `executors.json`, from the workspace. */
async function* angular(
  options: Options,
  context: Context,
): AsyncGenerator<Result> {
  const { require, dir, entry } = angularEntry(context.root);
  const [file, name] = entry.implementation.split('#');
  const mod = require(join(dir, file!)) as Record<string, unknown>;
  const run = (name === undefined ? (mod['default'] ?? mod) : mod[name]) as (
    o: Options,
    c: Context,
  ) => AsyncIterable<Result> | Promise<Result>;
  const got = run(options, context);
  if (Symbol.asyncIterator in Object(got)) yield* got as AsyncIterable<Result>;
  else yield await (got as Promise<Result>);
}

/** The step under nx, then the report or the builder with every spec file and the options unchanged. */
export function step(
  options: Options,
  context: Context,
): AsyncGenerator<Result> {
  return stepThrough(options, nxRunner(context), nxDoor(context));
}

/** The step behind a door, then the report or the builder with every spec file and the options unchanged; with no door, the builder alone. */
export async function* stepThrough(
  options: Options,
  runner: Runner,
  door: Door | undefined,
): AsyncGenerator<Result> {
  const L = await lib();
  let b: Before;
  try {
    options = runner.options(options);
  } catch (e) {
    runner.sayError(e);
    yield { success: false };
    return;
  }
  try {
    b = await decide(options, door);
  } catch (e) {
    b = {
      kind: 'build',
      line: L.words.builtWords({
        kind: 'step builds',
        why: e instanceof Error ? e.message : String(e),
      }),
    };
  }
  if (b.kind === 'report') {
    const folder = join(real(runner.root), door?.folder ?? '');
    const r = await report(b, options, folder);
    if (r.kind !== 'cannot') {
      yield { success: r.kind === 'passed' };
      return;
    }
    const { untrusted, cycle } = b;
    b = {
      kind: 'build',
      line: L.words.builtWords({ kind: 'step unreported', files: r.files }),
      handoff: b.handoff,
      files: b.files,
      ...(untrusted === undefined ? {} : { untrusted }),
      ...(cycle === undefined ? {} : { cycle }),
    };
  }
  if (b.line !== undefined) console.log(b.line);
  const handoff =
    b.handoff ??
    (door === undefined
      ? undefined
      : {
          project: door.project,
          ...placing(door, real(runner.root)),
          options,
        });
  L.placed.handOff(handoff);
  let first = true;
  const part = b.include === undefined ? undefined : ([] as Result[]);
  try {
    for await (const r of runner.run(
      b.include === undefined ? options : { ...options, include: b.include },
    )) {
      if (first) writeNote(L, runner.root, handoff);
      first = false;
      if (part === undefined) yield r;
      else part.push(r);
    }
    if (part === undefined) return;
    const owed = b.handoff?.owed ?? [];
    if (owed.length === 0) {
      yield* part;
      return;
    }
    console.log(L.words.builtWords({ kind: 'step owed', files: owed.length }));
    const { unbuilt: _, owed: __, ...whole } = b.handoff!;
    L.placed.handOff(whole);
    yield* runner.run(options);
  } finally {
    L.placed.handOff(undefined);
  }
}

/** Notes what the run just started read by name, for the next decision; nothing when the step did not start it. */
function writeNote(
  L: Awaited<ReturnType<typeof lib>>,
  root: string,
  h: Handoff | undefined,
): void {
  const n = noting();
  if (h?.outside === undefined || n === undefined) return;
  const names = n.names();
  const note: Note = {
    outside: h.outside,
    names,
    environment: environmentOf(n.start, names),
  };
  new L.core.Store(L.core.storeDir(root), h.project)
    .addon(L.angular.name)
    .write(NOTE(h.project), JSON.stringify(note));
}

const VIA = Symbol.for('@mmstack/alibi.step');

/**
 * `@mmstack/alibi:unit-test`. Loaded by node from source, this file can import nothing of its own package
 * (its imports carry no extension): it loads itself again through vite, which follows them, for the run.
 */
export default async function* unitTest(
  options: Options,
  context: Context,
): AsyncGenerator<Result> {
  const g = globalThis as Record<symbol, unknown>;
  if (g[VIA] === true) {
    yield* step(options, context);
    return;
  }
  const unnote = noteReads();
  try {
    if (import.meta.url.endsWith('.ts')) yield* loaded(options, context);
    else yield* step(options, context);
  } finally {
    unnote();
  }
}

async function* loaded(
  options: Options,
  context: Context,
): AsyncGenerator<Result> {
  const g = globalThis as Record<symbol, unknown>;
  g[VIA] = true;
  const { createServer } = await import('vite');
  const server = await createServer({
    configFile: false,
    root: context.root,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const self = (await server.ssrLoadModule(
      fileURLToPath(import.meta.url),
    )) as { step: typeof step };
    yield* self.step(options, context);
  } finally {
    g[VIA] = undefined;
    await server.close();
  }
}
