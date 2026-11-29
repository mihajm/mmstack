import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { createRunnableDevEnvironment, resolveConfig } from 'vite';
import type { Addon } from './addon';
import { matcher, matches } from './envkey';
import { WORDS } from './words';

/** A step run before or after the tests: it fails the run when it throws or rejects. */
export type Step = () => unknown;

/** A named step; `always: true` runs it every time instead of only after a structural change. */
export type Hook = Step | { run: Step; always?: boolean };

export type Shadow = 'off' | 'all' | { share: number };

/** What a root `alibi.config.ts` exports, and what plugin options give a project over it. */
export type Settings = {
  cacheFailures?: boolean;
  wholeFile?: string[];
  alwaysRun?: string[];
  shadow?: Shadow;
  before?: Record<string, Hook>;
  after?: Record<string, Hook>;
  testOutput?: boolean;
  addons?: readonly Addon[];
};

export type Resolved = {
  cacheFailures: boolean;
  wholeFile: string[];
  alwaysRun: string[];
  shadow: Shadow;
  before: Record<string, Hook>;
  after: Record<string, Hook>;
  testOutput: boolean;
  addons: readonly Addon[];
};

export const DEFAULTS: Readonly<Resolved> = Object.freeze({
  cacheFailures: true,
  wholeFile: [],
  alwaysRun: [],
  shadow: 'off',
  before: {},
  after: {},
  testOutput: false,
  addons: [],
});

export const SETTING_KEYS: readonly (keyof Settings)[] = [
  'cacheFailures',
  'wholeFile',
  'alwaysRun',
  'shadow',
  'before',
  'after',
  'testOutput',
  'addons',
];

/** The names a root settings file may have, in the order they are looked for. */
export const CONFIG_NAMES: readonly string[] = [
  'alibi.config.ts',
  'alibi.config.mts',
  'alibi.config.js',
  'alibi.config.mjs',
];

/** The names, not paths, of the root settings files that exist at `root`, in the order they are looked for. */
export const settingsFiles = (root: string): string[] =>
  CONFIG_NAMES.filter((n) => existsSync(join(root, n)));

const isRecord = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x);

const known = new Set<string>(SETTING_KEYS);

function globs(key: string, value: unknown, problems: string[]) {
  if (!Array.isArray(value)) {
    problems.push(`"${key}" must be a list of globs`);
    return;
  }
  value.forEach((g, i) => {
    if (typeof g !== 'string' || g === '')
      problems.push(
        `"${key}[${i}]" must be a glob, a string that is not empty`,
      );
  });
}

function shadow(value: unknown, problems: string[]) {
  if (value === 'off' || value === 'all') return;
  if (!isRecord(value)) {
    problems.push(`"shadow" must be 'off', 'all' or { share }`);
    return;
  }
  for (const k of Object.keys(value))
    if (k !== 'share') problems.push(`"shadow.${k}" is not part of shadow`);
  const share = value['share'];
  if (
    typeof share !== 'number' ||
    !Number.isFinite(share) ||
    share < 0 ||
    share > 1
  )
    problems.push(`"shadow.share" must be a number from 0 to 1`);
}

function steps(key: string, value: unknown, problems: string[]) {
  if (!isRecord(value)) {
    problems.push(`"${key}" must be an object of named functions`);
    return;
  }
  for (const [name, step] of Object.entries(value)) {
    const at = `${key}.${name}`;
    if (typeof step === 'function') continue;
    if (!isRecord(step) || typeof step['run'] !== 'function') {
      problems.push(`"${at}" must be a function or { run, always: true }`);
      continue;
    }
    for (const k of Object.keys(step))
      if (k !== 'run' && k !== 'always')
        problems.push(`"${at}.${k}" is not part of a step`);
    if ('always' in step && typeof step['always'] !== 'boolean')
      problems.push(`"${at}.always" must be true or false`);
  }
}

const ADDON_NAME = /^[a-z0-9-]+$/;

function addons(value: unknown, problems: string[]) {
  if (!Array.isArray(value)) {
    problems.push(`"addons" must be a list of addons`);
    return;
  }
  const seen = new Map<string, number>();
  value.forEach((a, i) => {
    if (!isRecord(a) || typeof a['name'] !== 'string') {
      problems.push(`"addons[${i}]" must be an addon, an object with a name`);
      return;
    }
    const name = a['name'];
    if (!ADDON_NAME.test(name)) {
      problems.push(
        `"addons[${i}].name" must be lower-case letters, digits and -`,
      );
      return;
    }
    const first = seen.get(name);
    if (first !== undefined)
      problems.push(
        `"addons[${i}].name" repeats "addons[${first}].name" ("${name}"): list an addon once`,
      );
    else seen.set(name, i);
  });
}

/**
 * The settings in `value`, checked. `source` names where they come from in
 * the error; `ignore` names keys that sit beside the settings (other plugin
 * options) and are not looked at.
 */
export function parseSettings(
  value: unknown,
  source: string,
  ignore: readonly string[] = [],
): Settings {
  if (!isRecord(value))
    throw new Error(`alibi: ${source} must give an object of settings`);
  const problems: string[] = [];
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (ignore.includes(key)) continue;
    if (!known.has(key)) {
      problems.push(`"${key}" is not a setting of alibi`);
      continue;
    }
    if (v === undefined) continue;
    const before = problems.length;
    switch (key as keyof Settings) {
      case 'cacheFailures':
      case 'testOutput':
        if (typeof v !== 'boolean')
          problems.push(`"${key}" must be true or false`);
        break;
      case 'wholeFile':
      case 'alwaysRun':
        globs(key, v, problems);
        break;
      case 'shadow':
        shadow(v, problems);
        break;
      case 'before':
      case 'after':
        steps(key, v, problems);
        break;
      case 'addons':
        addons(v, problems);
        break;
    }
    if (problems.length === before) out[key] = v;
  }
  if (problems.length > 0)
    throw new Error(
      `alibi: the settings in ${source} are not valid:\n${problems.map((p) => `  ${p}`).join('\n')}`,
    );
  return out as Settings;
}

const union = (a: readonly string[], b: readonly string[]) => [
  ...new Set([...a, ...b]),
];

/**
 * The settings of one project: its own over the root's. Globs add up, so a
 * project can only add runs; steps combine by name, the project's over the
 * root's; every other setting is the project's when it gives one, the
 * add-on list whole (`[]` lists none).
 */
export function combine(
  root: Settings | undefined,
  project: Settings | undefined,
): Resolved {
  const r = root ?? {};
  const p = project ?? {};
  return {
    cacheFailures: p.cacheFailures ?? r.cacheFailures ?? DEFAULTS.cacheFailures,
    wholeFile: union(r.wholeFile ?? [], p.wholeFile ?? []),
    alwaysRun: union(r.alwaysRun ?? [], p.alwaysRun ?? []),
    shadow: p.shadow ?? r.shadow ?? DEFAULTS.shadow,
    before: { ...r.before, ...p.before },
    after: { ...r.after, ...p.after },
    testOutput: p.testOutput ?? r.testOutput ?? DEFAULTS.testOutput,
    addons: p.addons ?? r.addons ?? DEFAULTS.addons,
  };
}

export type Loaded = {
  /** The settings file, or `undefined` when the root has none. */
  path: string | undefined;
  settings: Settings | undefined;
  /** The files the settings file imported; the file itself is not among them. */
  dependencies: string[];
  /** Ends the runtime the file runs in; absent when no file was run. Twice is harmless. */
  close?: () => Promise<void>;
};

/** The two calls of vite that make the module runner, handed in so this module imports no vite. */
export type Vite = {
  resolveConfig: typeof resolveConfig;
  createRunnableDevEnvironment: typeof createRunnableDevEnvironment;
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const isObject = (x: unknown) =>
  Object.prototype.toString.call(x) === '[object Object]';

/** Node takes the `module-sync` condition exactly when it can require ES modules. */
const moduleSync = () => process.features.require_module === true;

/**
 * Runs `path` in a module runner made as vite's `runnerImport` makes it, but left open: the functions the file
 * gives may import while they run, until `close`.
 */
async function runFile(path: string, vite: Vite) {
  const environment = vite.createRunnableDevEnvironment(
    'inline',
    await vite.resolveConfig(
      {
        configFile: false,
        envDir: false,
        cacheDir: process.cwd(),
        logLevel: 'silent',
        environments: {
          inline: {
            consumer: 'server',
            dev: { moduleRunnerTransform: true },
            resolve: {
              external: true,
              mainFields: [],
              conditions: ['node', ...(moduleSync() ? ['module-sync'] : [])],
            },
          },
        },
      },
      'serve',
    ),
    { runnerOptions: { hmr: { logger: false } }, hot: false },
  );
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= environment.close());
  try {
    await environment.init();
    const module = await environment.runner.import(path);
    const dependencies = [
      ...environment.runner.evaluatedModules.urlToIdModuleMap.values(),
    ]
      .filter(
        (m) =>
          m.meta !== undefined &&
          !('externalize' in m.meta) &&
          m.exports !== module,
      )
      .map((m) => m.file);
    const exported: unknown = module['default'];
    const config: unknown = await (typeof exported === 'function'
      ? exported({ command: 'serve', mode: 'test' })
      : exported);
    if (!isObject(config))
      throw new Error('config must export or return an object.');
    return { config, dependencies, close };
  } catch (e) {
    await close();
    throw e;
  }
}

/**
 * The root settings file of the workspace, executed with vite's module
 * runner, which stays open until the caller closes it. A root with no
 * settings file has no settings.
 */
export async function loadSettings(root: string, vite: Vite): Promise<Loaded> {
  const found = settingsFiles(root).map((n) => join(root, n));
  const [path, ...more] = found;
  if (path === undefined)
    return { path: undefined, settings: undefined, dependencies: [] };
  if (more.length > 0)
    throw new Error(
      `alibi: the workspace has more than one settings file: ${found.join(', ')}; keep one`,
    );
  let got: Awaited<ReturnType<typeof runFile>>;
  try {
    got = await runFile(path, vite);
  } catch (e) {
    throw new Error(`alibi: ${path} cannot be loaded: ${message(e)}`, {
      cause: e,
    });
  }
  try {
    return {
      path,
      settings: parseSettings(got.config, path),
      dependencies: got.dependencies,
      close: got.close,
    };
  } catch (e) {
    await got.close();
    throw e;
  }
}

export type GlobTest = {
  /** Whether a path relative to the workspace root falls under the globs; never less than vitest's matcher. */
  test(path: string): boolean;
  /** One line per glob that cannot be matched exactly and so covers every file: printed once. */
  notes: string[];
};

/** A matcher for `wholeFile` or `alwaysRun`: it may take more files than the globs say, never fewer. */
export function globTest(
  key: 'wholeFile' | 'alwaysRun',
  list: readonly string[],
  root: string,
): GlobTest {
  const m = matcher(list);
  const notes = list
    .filter((g) => matcher([g]).all)
    .map((glob) =>
      WORDS.other['glob covers all'].say({
        kind: 'glob covers all',
        key,
        glob,
      }),
    );
  return {
    test: (path) => matches(m, path, join(root, path)),
    notes,
  };
}
