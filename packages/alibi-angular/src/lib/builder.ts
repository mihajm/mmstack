import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import {
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { readJsonc } from '@mmstack/alibi/addon';

/** The plugin the Angular unit-test builder serves its in-memory build through: a project that has it runs under the builder. */
export const IN_MEMORY = 'angular:test-in-memory-provider';

/** The executors that run the Angular unit-test builder. */
export const EXECUTORS: readonly string[] = [
  '@nx/angular:unit-test',
  '@angular/build:unit-test',
];

/** The pipeline's name in the environment key. */
export const PIPELINE = 'angular builder';

/** A file's text, or nothing when it cannot be read. */
export type Read = (path: string) => string | undefined;

export const readText: Read = (path) => {
  try {
    return statSync(path).isFile() ? readFileSync(path, 'utf8') : undefined;
  } catch {
    return undefined;
  }
};

const isObject = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x);

const json = (
  read: Read,
  path: string,
): Record<string, unknown> | undefined => {
  const text = read(path);
  const got = text === undefined ? undefined : readJsonc(text);
  return isObject(got) ? got : undefined;
};

const posix = (path: string) =>
  sep === '/' ? path : path.split(sep).join('/');

/** The project's plugins hold the builder's in-memory provider. */
export function underBuilder(plugins: readonly { name?: unknown }[]): boolean {
  return plugins.some((p) => p?.name === IN_MEMORY);
}

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * The spec files of a builder run: the files the builder hands vitest as `include`, as absolute paths, sorted.
 * Up to 22.2 it handed absolute paths; from 22.3 it hands them relative to `root`, the workspace root it gives
 * vitest. A relative entry that names no file is a pattern of the project's own config and is left out.
 */
export function specsOf(
  include: readonly string[],
  root: string,
  file: (path: string) => boolean = isFile,
): string[] {
  const paths = include.flatMap((p) => {
    if (isAbsolute(p)) return [p];
    const at = resolve(root, p);
    return file(at) ? [at] : [];
  });
  return [...new Set(paths.map(posix))].sort();
}

/** The deepest folder that holds every one of the paths. */
function commonFolder(paths: readonly string[]): string | undefined {
  const split = paths.map((p) => dirname(p).split('/'));
  const first = split[0];
  if (first === undefined) return undefined;
  let n = first.length;
  for (const parts of split)
    for (let i = 0; i < n; i++)
      if (parts[i] !== first[i]) {
        n = i;
        break;
      }
  const out = first.slice(0, n).join('/');
  return out === '' ? '/' : out;
}

/**
 * The project the spec files belong to: the folder of the nearest `project.json` above every one of them,
 * else of the nearest `package.json`; none inside `workspace` when neither is there.
 */
export function projectFolder(
  specs: readonly string[],
  workspace: string,
  read: Read = readText,
): string | undefined {
  const start = commonFolder(specs);
  if (start === undefined) return undefined;
  const inside = (dir: string) => {
    const r = relative(workspace, dir);
    return r === '' || (!r.startsWith('..') && !isAbsolute(r));
  };
  for (const name of ['project.json', 'package.json'])
    for (let dir = start; inside(dir); dir = dirname(dir)) {
      if (read(join(dir, name)) !== undefined) return dir;
      if (dir === workspace) break;
    }
  return undefined;
}

/** Which files describe the workspace's projects: nx's `project.json` and `nx.json`, or the Angular CLI's `angular.json`. */
export type Layout = 'nx' | 'angular';

/** The names the Angular CLI reads its workspace file by, in the order it looks for them. */
const WORKSPACE_FILES = ['angular.json', '.angular.json'];

/** The workspace's file of the Angular CLI, absolute; none when there is none. */
export function angularFile(
  workspace: string,
  read: Read = readText,
): string | undefined {
  return WORKSPACE_FILES.map((n) => join(workspace, n)).find(
    (p) => read(p) !== undefined,
  );
}

/** The reader of a workspace's files when no run says which: nx's when `nx.json` is at the root, else the Angular CLI's when its workspace file is. */
export function layoutOf(workspace: string, read: Read = readText): Layout {
  if (read(join(workspace, 'nx.json')) !== undefined) return 'nx';
  return angularFile(workspace, read) === undefined ? 'nx' : 'angular';
}

/** The Angular CLI's workspace file, parsed, and one project's entry in it. */
function angularProject(
  workspace: string,
  name: string,
  read: Read,
):
  | {
      file: string;
      ws: Record<string, unknown>;
      entry: Record<string, unknown>;
    }
  | undefined {
  const file = angularFile(workspace, read);
  const ws = file === undefined ? undefined : json(read, file);
  const projects = isObject(ws?.['projects']) ? ws['projects'] : {};
  const entry = Object.hasOwn(projects, name) ? projects[name] : undefined;
  return ws === undefined ||
    !isObject(entry) ||
    typeof entry['root'] !== 'string'
    ? undefined
    : { file: file!, ws, entry };
}

/** A project's folder in an Angular CLI workspace: its `root` there, by its name. */
export function angularFolder(
  workspace: string,
  name: string,
  read: Read = readText,
): string | undefined {
  const p = angularProject(workspace, name, read);
  return p === undefined ? undefined : join(workspace, String(p.entry['root']));
}

/** One builder target: what the workspace's files say of it, and what it runs with. */
export type BuilderTarget = {
  /** The target's name in its project. */
  target: string;
  /** The executor or builder the target names. */
  executor: string;
  /** The configuration whose options were laid over the target's, if any; under `angular.json` a list, comma-separated. */
  configuration: string | undefined;
  /** The options in force: those handed over when there are, else `fileOptions`. Every field below is read from them, of the build target they name. */
  options: Record<string, unknown>;
  /** The one `nx.json` `targetDefaults` entry nx picks (none under `angular.json`), the target's options, the configuration's: in that order. */
  fileOptions: Record<string, unknown>;
  /** The options of the build target the builder takes its base options from. */
  build: Record<string, unknown>;
  /** `splitting` as the builder takes it: on unless set to `false`. */
  splitting: boolean;
  /** The tsconfig the builder bundles with, from the workspace root; none when no file is named or found. */
  tsConfig: string | undefined;
  /** Files the builder loads before every spec file, from the workspace root, in the order they run. */
  setup: string[];
  /** The providers file, from the workspace root: the builder's own setup module imports its default export. */
  providers: string | undefined;
  /** The build target's polyfills that are files of the workspace, from its root, in order: the builder runs them before its own setup modules. */
  polyfills: string[];
  /** The files the options were read from, and the `ng-package.json` the build target names, absolute: hashed as files. */
  files: string[];
  /** Of `files`, those keyed by what of them reaches the target rather than by their bytes: the hash of that part. */
  fields: Record<string, string>;
};

const targetsOf = (project: Record<string, unknown>) =>
  isObject(project['targets']) ? project['targets'] : {};

const optionsOf = (x: unknown): Record<string, unknown> =>
  isObject(x) && isObject(x['options']) ? x['options'] : {};

/**
 * A target's options with its configuration laid over them: the one named, else its default one. `list`: the name
 * is a comma-separated list, laid in order, as the Angular CLI takes it.
 */
function configured(
  target: Record<string, unknown>,
  configuration: string | undefined,
  list = false,
): { options: Record<string, unknown>; configuration: string | undefined } {
  const name =
    configuration ??
    (typeof target['defaultConfiguration'] === 'string'
      ? target['defaultConfiguration']
      : undefined);
  const all = isObject(target['configurations'])
    ? target['configurations']
    : {};
  const names =
    name === undefined
      ? []
      : list
        ? name.split(',').map((n) => n.trim())
        : [name];
  const laid = names.filter((n) => Object.hasOwn(all, n) && isObject(all[n]));
  return {
    options: Object.assign(
      { ...optionsOf(target) },
      ...laid.map((n) => all[n] as Record<string, unknown>),
    ),
    configuration: laid.length === 0 ? undefined : laid.join(','),
  };
}

const globOf = (key: string) =>
  new RegExp(
    `^${key
      .split('*')
      .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`,
  );

/** The key of the one `targetDefaults` entry nx lays under a target, as `defaultsFor` describes. */
function pickedKey(
  defaults: Record<string, unknown>,
  executor: string,
  name: string,
): string | undefined {
  const globs = Object.keys(defaults)
    .filter((k) => k.includes('*') && globOf(k).test(name))
    .sort((a, b) => b.length - a.length);
  return [executor, name, ...globs].find((k) => k in defaults);
}

/**
 * The options of the one `targetDefaults` entry nx lays under a target: the executor's key when there is one,
 * else the target name's, else the longest glob key that matches the name; `undefined` when an entry is a list
 * with filters, which files alone do not decide.
 */
function defaultsFor(
  defaults: Record<string, unknown>,
  executor: string,
  name: string,
): Record<string, unknown> | undefined {
  const key = pickedKey(defaults, executor, name);
  if (key === undefined) return {};
  const entry = defaults[key];
  if (!Array.isArray(entry)) return optionsOf(entry);
  if (entry.some((e) => isObject(e) && 'filter' in e)) return undefined;
  return Object.assign({}, ...entry.map(optionsOf));
}

/** A string option as a path from the workspace root, posix. */
const fromRoot = (v: unknown) =>
  typeof v === 'string' && v !== '' ? posix(v).replace(/^\.\//, '') : undefined;

/** How one reader sees a project's targets: by which field a target names what it runs, by which name a build target names the project. */
type Reader = {
  targets: Record<string, unknown>;
  field: 'executor' | 'builder';
  /** The project's name as a build target's `project:target:configuration` gives it. */
  self: unknown;
  /** A configuration is a comma-separated list. */
  list: boolean;
};

/** What a project's targets say for the asked one: its name and itself; none when it is not one that runs the builder. */
function asked(
  r: Reader,
  target: string | undefined,
): { name: string; target: Record<string, unknown> } | undefined {
  const runs = Object.keys(r.targets)
    .sort()
    .filter((k) => {
      const t = r.targets[k];
      return isObject(t) && EXECUTORS.includes(String(t[r.field]));
    });
  const name = target ?? (runs.length === 1 ? runs[0] : undefined);
  const t = name === undefined ? undefined : r.targets[name];
  return name === undefined || !isObject(t) || !runs.includes(name)
    ? undefined
    : { name, target: t };
}

/** The fields of a builder target both readers read alike, from the options in force. */
function inForce(
  workspace: string,
  folder: string,
  r: Reader,
  used: Record<string, unknown>,
  read: Read,
) {
  const build = buildOptions(r, used['buildTarget']);
  const spec = posix(relative(workspace, join(folder, 'tsconfig.spec.json')));
  const tsConfig =
    fromRoot(used['tsConfig']) ??
    (read(join(workspace, spec)) !== undefined ? spec : undefined) ??
    fromRoot(build['tsConfig']);
  const setup = (Array.isArray(used['setupFiles']) ? used['setupFiles'] : [])
    .map(fromRoot)
    .filter((x): x is string => x !== undefined);
  const ngPackage = fromRoot(build['project']);
  return {
    build,
    splitting: used['splitting'] !== false,
    tsConfig,
    setup,
    providers: fromRoot(used['providersFile']),
    polyfills: polyfillFiles(workspace, r, used['buildTarget'], build, read),
    ngPackage: ngPackage === undefined ? [] : [join(workspace, ngPackage)],
  };
}

/** What a builder target is asked for: its name and configuration, the project's name and the reader when known, the options in force. */
type Asked = {
  target?: string;
  configuration?: string;
  /** The options handed the step, the command line's included: the options in force. */
  handed?: Readonly<Record<string, unknown>>;
  /** The project's name: the Angular CLI's reader finds the project by it. */
  project?: string;
  /** The reader of the files; when not given, the one `layoutOf` picks. */
  layout?: Layout;
};

/**
 * The builder target of a project as its files show it: the one named, else the only target that runs the
 * builder; none when the project has no such target, or more than one and none is named. What it runs with is
 * read from `handed` when given, else from the files. Under the Angular CLI's reader the project is the one
 * `angular.json` names `project`, and `folder` is where it is.
 */
export function builderTarget(
  workspace: string,
  folder: string,
  options: Asked = {},
  read: Read = readText,
): BuilderTarget | undefined {
  return (options.layout ?? layoutOf(workspace, read)) === 'angular'
    ? angularTarget(workspace, folder, options, read)
    : nxTarget(workspace, folder, options, read);
}

function nxTarget(
  workspace: string,
  folder: string,
  options: Asked,
  read: Read,
): BuilderTarget | undefined {
  const projectFile = join(folder, 'project.json');
  const nxFile = join(workspace, 'nx.json');
  const project = json(read, projectFile);
  if (project === undefined) return undefined;
  const r: Reader = {
    targets: targetsOf(project),
    field: 'executor',
    self: project['name'],
    list: false,
  };
  const found = asked(r, options.target);
  if (found === undefined) return undefined;
  const { name, target } = found;
  const executor = String(target['executor']);
  const parsed = json(read, nxFile);
  const nx = parsed ?? {};
  const defaults = isObject(nx['targetDefaults']) ? nx['targetDefaults'] : {};
  const own = configured(target, options.configuration);
  const chosen = defaultsFor(defaults, executor, name);
  if (chosen === undefined) return undefined;
  const merged = { ...chosen, ...own.options };
  const used = options.handed === undefined ? merged : { ...options.handed };
  const { ngPackage, ...rest } = inForce(workspace, folder, r, used, read);
  const fields = fieldsOf(project, parsed, name, used['buildTarget']);
  return {
    target: name,
    executor,
    configuration: own.configuration,
    options: used,
    fileOptions: merged,
    ...rest,
    files: [projectFile, nxFile, ...ngPackage],
    fields: {
      [projectFile]: fields.project,
      ...(fields.nx === undefined ? {} : { [nxFile]: fields.nx }),
    },
  };
}

/** The targets of a project in `angular.json`: under `architect` or `targets`, the later one when both are there, as the CLI reads them. */
function angularTargets(
  entry: Record<string, unknown>,
): Record<string, unknown> {
  let out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry))
    if ((k === 'architect' || k === 'targets') && isObject(v)) out = v;
  return out;
}

function angularTarget(
  workspace: string,
  folder: string,
  options: Asked,
  read: Read,
): BuilderTarget | undefined {
  if (options.project === undefined) return undefined;
  const p = angularProject(workspace, options.project, read);
  if (p === undefined) return undefined;
  const r: Reader = {
    targets: angularTargets(p.entry),
    field: 'builder',
    self: options.project,
    list: true,
  };
  const found = asked(r, options.target);
  if (found === undefined) return undefined;
  const { name, target } = found;
  const own = configured(target, options.configuration, true);
  const merged = own.options;
  const used = options.handed === undefined ? merged : { ...options.handed };
  const { ngPackage, ...rest } = inForce(workspace, folder, r, used, read);
  return {
    target: name,
    executor: String(target['builder']),
    configuration: own.configuration,
    options: used,
    fileOptions: merged,
    ...rest,
    files: [p.file, ...ngPackage],
    fields: {
      [p.file]: angularFields(p.ws, p.entry, r, name, used['buildTarget']),
    },
  };
}

/** The build target the builder takes its base options from, `::development` of `build` by default; none in another project. */
function buildTargetOf(
  self: unknown,
  spec: unknown,
): { name: string; configuration: string | undefined } | undefined {
  const parts = (typeof spec === 'string' ? spec : '::development').split(':');
  const [p = '', t = '', c = ''] = parts;
  if (p !== '' && p !== self) return undefined;
  return { name: t === '' ? 'build' : t, configuration: c || undefined };
}

/** The build target itself, as the reader finds it. */
function buildTargetIn(r: Reader, spec: unknown) {
  const b = buildTargetOf(r.self, spec);
  const target = b === undefined ? undefined : r.targets[b.name];
  return isObject(target) ? { ...b!, target } : undefined;
}

/** The options of the build target as the builder reads it. */
function buildOptions(r: Reader, spec: unknown): Record<string, unknown> {
  const b = buildTargetIn(r, spec);
  return b === undefined
    ? {}
    : configured(b.target, b.configuration, r.list).options;
}

/**
 * The polyfills of the build target the builder bundles that name a file of the workspace, as the builder tells
 * them from packages: not `zone.js`, with an extension, there from the workspace root. An `ng-packagr` build
 * target hands the builder no polyfills.
 */
function polyfillFiles(
  workspace: string,
  r: Reader,
  spec: unknown,
  build: Record<string, unknown>,
  read: Read,
): string[] {
  const b = buildTargetIn(r, spec);
  if (b?.target[r.field] === '@angular/build:ng-packagr') return [];
  const all = Array.isArray(build['polyfills']) ? build['polyfills'] : [];
  return all
    .filter(
      (p): p is string =>
        typeof p === 'string' && !p.startsWith('zone.js') && extname(p) !== '',
    )
    .map(fromRoot)
    .filter(
      (p): p is string =>
        p !== undefined && read(join(workspace, p)) !== undefined,
    );
}

/** Of the Angular CLI's workspace file, the fields it does not hand a builder. */
const NOT_WORKSPACE_EXTENSIONS = new Set(['$schema', 'version', 'projects']);

/** Of a project's entry, the fields the CLI hands a builder apart from its extensions. */
const NOT_PROJECT_EXTENSIONS = new Set([
  'architect',
  'targets',
  'prefix',
  'root',
  'sourceRoot',
]);

/**
 * What of `angular.json` reaches a run of the target, hashed: the project's metadata as the CLI hands it to the
 * builder (the project's own fields and extensions, and the workspace's extensions under them), the target and
 * the build target it takes its base from. Another project's entry is not part of it.
 */
function angularFields(
  ws: Record<string, unknown>,
  entry: Record<string, unknown>,
  r: Reader,
  name: string,
  buildTarget: unknown,
): string {
  const of = (x: Record<string, unknown>, out: Set<string>) =>
    Object.fromEntries(Object.entries(x).filter(([k]) => !out.has(k)));
  const metadata = {
    root: entry['root'],
    sourceRoot: entry['sourceRoot'],
    prefix: entry['prefix'],
    ...of(ws, NOT_WORKSPACE_EXTENSIONS),
    ...of(entry, NOT_PROJECT_EXTENSIONS),
  };
  return fieldsHash({
    metadata,
    target: r.targets[name],
    build: buildTargetIn(r, buildTarget)?.target,
  });
}

/** The fields of `project.json` that reach a run of the target, beside its targets. */
const PROJECT_FIELDS = [
  'name',
  'root',
  'sourceRoot',
  'projectType',
  'prefix',
  'i18n',
];

/** The names of `namedInputs` that `inputs` reach, through the named inputs they name in turn. */
function namedIn(inputs: unknown[], named: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const queue = [...inputs];
  while (queue.length > 0) {
    const i = queue.pop();
    const ref =
      typeof i === 'string'
        ? i.replace(/^\^/, '')
        : isObject(i) && typeof i['input'] === 'string'
          ? i['input']
          : undefined;
    if (ref === undefined || out.has(ref) || !(ref in named)) continue;
    out.add(ref);
    const more = named[ref];
    if (Array.isArray(more)) queue.push(...more);
  }
  return [...out].sort();
}

const inputsOf = (x: unknown): unknown[] =>
  isObject(x) && Array.isArray(x['inputs'])
    ? x['inputs']
    : Array.isArray(x)
      ? x.flatMap(inputsOf)
      : [];

const fieldsHash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');

/**
 * What of `project.json` and `nx.json` reaches a run of the target, each hashed: of `project.json` the fields
 * that place the project, the target and the build target it takes its base from; of `nx.json` the
 * `targetDefaults` entry nx picks for each of the two, and the `namedInputs` the target's entries name. A file
 * that does not parse is left out, to be keyed by its bytes.
 */
function fieldsOf(
  project: Record<string, unknown>,
  nx: Record<string, unknown> | undefined,
  name: string,
  buildTarget: unknown,
): { project: string; nx: string | undefined } {
  const targets = targetsOf(project);
  const target = targets[name];
  const b = buildTargetOf(project['name'], buildTarget);
  const build = b === undefined ? undefined : targets[b.name];
  const placing = Object.fromEntries(
    PROJECT_FIELDS.filter((k) => k in project).map((k) => [k, project[k]]),
  );
  const own = { ...placing, target, build };
  if (nx === undefined) return { project: fieldsHash(own), nx: undefined };
  const defaults = isObject(nx['targetDefaults']) ? nx['targetDefaults'] : {};
  const entry = (t: unknown, n: string | undefined) => {
    if (!isObject(t) || n === undefined) return undefined;
    const key = pickedKey(defaults, String(t['executor']), n);
    return key === undefined ? undefined : defaults[key];
  };
  const testEntry = entry(target, name);
  const named = isObject(nx['namedInputs']) ? nx['namedInputs'] : {};
  const names = namedIn([...inputsOf(testEntry), ...inputsOf(target)], named);
  return {
    project: fieldsHash(own),
    nx: fieldsHash({
      target: testEntry,
      build: entry(build, b?.name),
      namedInputs: names.map((n) => [n, named[n]]),
    }),
  };
}

/** The versions of the packages that make the pipeline, from the workspace's `node_modules`; `''` for one not there. */
export function builderVersions(
  workspace: string,
  read: Read = readText,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ['@angular/build', '@nx/angular', 'esbuild']) {
    const v = json(
      read,
      join(workspace, 'node_modules', name, 'package.json'),
    )?.['version'];
    out[name] = typeof v === 'string' ? v : '';
  }
  return out;
}
