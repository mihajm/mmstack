import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Writable } from 'node:stream';
import type { Plugin } from 'vite';
import { createVitest } from 'vitest/node';
import type { InlineConfig, JsonTestResults, Vitest } from 'vitest/node';
import { alibi } from './plugin';
import { Session } from './run';
import type { Tree } from './tree';

export const SCRATCH =
  process.env['ALIBI_PACKAGES_SCRATCH'] ?? '/tmp/alibi-s4-check';
export const ROOT = resolve(import.meta.dirname, '../../../..');
export const MODULES = join(ROOT, 'node_modules');
export const TOOL = realpathSync(import.meta.dirname);
export const PLUGIN = join(import.meta.dirname, 'plugin.ts');

export type Files = Record<string, string>;

export function write(dir: string, files: Files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

export const readText = (p: string) => readFileSync(p, 'utf8');

export function edit(dir: string, path: string, from: string, to: string) {
  const text = readText(join(dir, path));
  if (!text.includes(from)) throw new Error(`${path} holds no ${from}`);
  writeFileSync(join(dir, path), text.replace(from, to));
}

/** A fresh folder under scratch: a counter makes the name, so nothing is reused or removed. */
export function fresh(kind: string): string {
  const base = join(SCRATCH, 'runs');
  mkdirSync(base, { recursive: true });
  for (let n = 0; ; n++) {
    const dir = join(base, `${kind}-${process.pid}-${n}`);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      return realpathSync(dir);
    }
  }
}

/** A real `node_modules` of links to each entry of the tool's: what a run writes there stays in the copy. */
export function linkModules(dir: string) {
  const nm = join(dir, 'node_modules');
  mkdirSync(nm, { recursive: true });
  const have = new Set(readdirSync(nm));
  for (const name of readdirSync(MODULES))
    if (
      (!name.startsWith('.') || name === '.bin' || name === '.pnpm') &&
      !have.has(name)
    )
      symlinkSync(realpathSync(join(MODULES, name)), join(nm, name));
}

/** A workspace in a fresh folder: a lockfile, a `node_modules` of links, the project at `at` below it. */
export function workspace(kind: string, files: Files, at = ''): string {
  const root = fresh(kind);
  linkModules(root);
  write(root, {
    'package.json': '{ "name": "ws", "version": "0.0.0", "type": "module" }\n',
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  });
  if (at !== '')
    write(root, {
      'pnpm-workspace.yaml': `packages:\n  - ${at}\n`,
      [`${at}/package.json`]: '{ "type": "module" }\n',
    });
  const dir = join(root, at);
  write(dir, files);
  return dir;
}

/**
 * A copy of one of the repository's packages in a fresh workspace: the root's
 * `package.json`, lockfile and `tsconfig*.json` beside it, a `node_modules` of
 * links at the workspace root and in the package.
 */
export function copyPackage(from: string, kind: string): string {
  const base = fresh(kind);
  for (const name of readdirSync(ROOT))
    if (/^tsconfig.*\.json$|^package\.json$|^pnpm-lock\.yaml$/.test(name))
      writeFileSync(join(base, name), readText(join(ROOT, name)));
  writeFileSync(join(base, 'pnpm-workspace.yaml'), `packages:\n  - ${from}\n`);
  linkModules(base);
  const to = join(base, from);
  mkdirSync(dirname(to), { recursive: true });
  cpSync(join(ROOT, from), to, {
    recursive: true,
    filter: (src) => !/[\\/](node_modules|\.[^\\/]*)$/.test(src),
  });
  linkModules(to);
  return to;
}

/** Every file below `dir`, relative to it, `node_modules` and dot folders left out. */
export function filesUnder(dir: string, at = ''): string[] {
  const out: string[] = [];
  for (const d of readdirSync(join(dir, at), { withFileTypes: true })) {
    const rel = at === '' ? d.name : `${at}/${d.name}`;
    if (d.isDirectory()) {
      if (d.name === 'node_modules' || d.name.startsWith('.')) continue;
      out.push(...filesUnder(dir, rel));
    } else out.push(rel);
  }
  return out.sort();
}

export const sha = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex');

export type Go = {
  plugin?: boolean;
  test?: InlineConfig;
  vite?: Record<string, unknown>;
  /** A config file of the project, relative to it; it reads `ALIBI_OFF` to leave the plugin out. */
  config?: string;
  filters?: string[];
  cli?: Record<string, unknown>;
  before?: Plugin[];
  env?: Record<string, string>;
  limitMs?: number;
  /** Reporters beside the json one the harness reads. */
  reporters?: unknown[];
};

export type Test = string;

export type Out = {
  code: number | string | undefined;
  out: string;
  /** The json reporter's view: each test and file with its state and first message line. */
  tests: Record<string, Test>;
  totals: Record<string, number | boolean>;
  /** Spec files vitest ran, relative to the project, from its own dependency records. */
  ran: string[];
  /** vitest's own dependency record of each spec file that ran, ids as the worker evaluated them. */
  deps: Map<string, string[]>;
  /** The tool's recordings handed to the session, by spec file relative to the project. */
  recordings: Map<string, Record<string, unknown>>;
  /** The tool's tree as it stood when the run started, before any spec file ran. */
  tree: Tree | undefined;
  /** The log written by projects that log their loads. */
  log: string[];
  vitest: Vitest;
};

const later = (ms: number, what: string) =>
  new Promise<never>((_, reject) =>
    setTimeout(
      () => reject(new Error(`${what} ran over its limit of ${ms} ms`)),
      ms,
    ).unref(),
  );

/** One run of a project in this process, with the tool or without, and what vitest and the tool saw. */
export async function go(dir: string, o: Go = {}): Promise<Out> {
  let out = '';
  const sink = new Writable({
    write(chunk, _e, done) {
      out += String(chunk);
      done();
    },
  });
  const tag = sha(dir).slice(0, 16);
  const json = join(SCRATCH, 'reports', `${tag}.json`);
  mkdirSync(dirname(json), { recursive: true });
  rmSync(json, { force: true });
  const loads = join(SCRATCH, 'reports', `${tag}.loads.txt`);
  writeFileSync(loads, '');
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  const off = o.plugin === false;
  if (off) process.env['ALIBI_OFF'] = '1';
  const env = Object.entries(o.env ?? {});
  const before = new Map(env.map(([k]) => [k, process.env[k]]));
  for (const [k, value] of env) process.env[k] = value;
  const deps = new Map<string, string[]>();
  const recordings = new Map<string, Record<string, unknown>>();
  let tree: Tree | undefined;
  const capture: Plugin = {
    name: 'alibi-capture',
    configureVitest({ vitest }) {
      const d = (vitest as unknown as { cache: { _dependencies: Deps } }).cache
        ._dependencies;
      const record = d.record.bind(d);
      d.record = (p, f, ids) => {
        deps.set(relative(dir, f), [...ids]);
        record(p, f, ids);
      };
      if (off) return;
      const files = (
        Session.of(vitest) as unknown as {
          files: Map<string, Record<string, unknown>>;
        }
      ).files;
      const set = files.set.bind(files);
      files.set = (k, r) => {
        recordings.set(relative(dir, k.slice(k.indexOf('\n') + 1)), r);
        return set(k, r);
      };
    },
  };
  const early = {
    onTestRunStart() {
      if (off) return;
      tree = Session.of(v).states.get('')?.tree();
    },
  };
  const cfg = o.config === undefined ? false : join(dir, o.config);
  const v = await createVitest(
    {
      root: dir,
      config: cfg,
      watch: false,
      ...o.cli,
      reporters: [
        ['json', { outputFile: json }],
        early as never,
        ...((o.reporters ?? []) as never[]),
      ],
    } as never,
    {
      plugins: [
        ...(o.before ?? []),
        ...(off || o.config !== undefined ? [] : [alibi()]),
        capture,
      ],
      cacheDir: join(dir, 'node_modules', '.vite-alibi'),
      logLevel: 'silent',
      ...o.vite,
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 2,
        env: { LOADS: loads },
        experimental: { recordDependencies: true },
        ...o.test,
      },
    },
    { stdout: sink, stderr: sink },
  );
  let code: Out['code'];
  try {
    await Promise.race([
      v.start(o.filters ?? []),
      later(o.limitMs ?? 300_000, dir),
    ]);
  } finally {
    await v.close();
    code = process.exitCode;
    process.exitCode = exitCode;
    delete process.env['ALIBI_OFF'];
    for (const [k, was] of before)
      if (was === undefined) delete process.env[k];
      else process.env[k] = was;
  }
  const tests: Record<string, Test> = {};
  const totals: Record<string, number | boolean> = {};
  if (existsSync(json)) {
    const r = JSON.parse(readText(json)) as JsonTestResults;
    for (const f of r.testResults) {
      const file = relative(dir, f.name);
      tests[`${file} (file)`] = `${f.status} ${f.message.split('\n')[0]}`;
      for (const a of f.assertionResults)
        tests[`${file} > ${[...a.ancestorTitles, a.title].join(' > ')}`] =
          `${a.status} ${(a.failureMessages ?? []).map((m) => m.split('\n')[0]).join(' | ')}`;
    }
    totals['tests'] = r.numTotalTests;
    totals['passed'] = r.numPassedTests;
    totals['failed'] = r.numFailedTests;
    totals['pending'] = r.numPendingTests;
    totals['todo'] = r.numTodoTests;
    totals['success'] = r.success;
  }
  return {
    code,
    out,
    tests,
    totals,
    ran: [...deps.keys()].sort(),
    deps,
    recordings,
    tree,
    log: readText(loads).split('\n').filter(Boolean),
    vitest: v,
  };
}

type Deps = {
  record: (project: unknown, file: string, ids: string[]) => void;
};

export const view = (o: Out) => ({
  code: o.code,
  totals: o.totals,
  tests: o.tests,
});

/** The tool's run, then a plain run of the same files; both views. */
export async function both(dir: string, o: Go = {}) {
  const tool = await go(dir, o);
  const plain = await go(dir, { ...o, plugin: false });
  return { tool, plain };
}

/** Lines where two views differ. */
export function differ(a: ReturnType<typeof view>, b: ReturnType<typeof view>) {
  const lines: string[] = [];
  if (a.code !== b.code) lines.push(`exit code ${a.code} | ${b.code}`);
  for (const k of new Set([...Object.keys(a.totals), ...Object.keys(b.totals)]))
    if (a.totals[k] !== b.totals[k])
      lines.push(`total ${k}: ${a.totals[k]} | ${b.totals[k]}`);
  for (const k of new Set([...Object.keys(a.tests), ...Object.keys(b.tests)]))
    if (a.tests[k] !== b.tests[k])
      lines.push(`${k}: ${a.tests[k] ?? 'absent'} | ${b.tests[k] ?? 'absent'}`);
  return lines;
}

const BUILTINS = new Set(builtinModules);
export const isBuiltin = (id: string) =>
  id.startsWith('node:') || BUILTINS.has(id) || BUILTINS.has(id.split('/')[0]!);

/** Name and version from the nearest `package.json` that has a name, walking up from the real path. */
export function packageOf(file: string): string | undefined {
  let at = dirname(realpathSync(file));
  for (;;) {
    const pj = join(at, 'package.json');
    if (existsSync(pj)) {
      const j = JSON.parse(readText(pj)) as { name?: string; version?: string };
      if (j.name !== undefined) return `${j.name}@${j.version ?? ''}`;
    }
    const up = dirname(at);
    if (up === at) return undefined;
    at = up;
  }
}

const SOURCE = /\.(m|c)?(t|j)sx?$/;

export type Kind =
  | 'file'
  | 'package'
  | 'other'
  | 'builtin'
  | 'virtual'
  | 'helper'
  | 'tool';

export type Loaded = { id: string; kind: Kind; key: string };

/** What one loaded id is, by the run's own terms: a source file, a package (name@version), a non-source import (path?query and bytes' hash), a builtin, a virtual module. */
export function classify(id: string, root: string): Loaded {
  if (id.startsWith('\0vite/')) return { id, kind: 'helper', key: id.slice(1) };
  if (
    id.startsWith('\0') ||
    id.startsWith('virtual:') ||
    id.startsWith('/@id/')
  )
    return { id, kind: 'virtual', key: id };
  if (isBuiltin(id))
    return { id, kind: 'builtin', key: id.replace(/^node:/, '') };
  const q = id.indexOf('?');
  const path = q < 0 ? id : id.slice(0, q);
  const query = q < 0 ? '' : id.slice(q);
  const file = path.startsWith('file://') ? new URL(path).pathname : path;
  if (file.startsWith(`${TOOL}${sep}`)) return { id, kind: 'tool', key: file };
  if (/[\\/]node_modules[\\/]/.test(file) || !existsSync(file))
    return {
      id,
      kind: 'package',
      key: existsSync(file) ? (packageOf(file) ?? `unnamed ${file}`) : file,
    };
  const real = realpathOr(file);
  if (query === '' && SOURCE.test(file))
    return { id, kind: 'file', key: relative(root, real) };
  return {
    id,
    kind: 'other',
    key: `${relative(root, real)}${query}#${sha(readFileSync(real))}`,
  };
}

const realpathOr = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** The run's own import edges, from the module graph of every vite environment: id to the ids it imported. */
export function graphEdges(v: Vitest): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const project of v.projects)
    for (const env of Object.values(project.vite.environments)) {
      const g = (
        env as unknown as {
          moduleGraph?: {
            idToModuleMap: Map<
              string,
              {
                id: string | null;
                importedModules: Set<{ id: string | null }>;
                transformResult?: {
                  deps?: string[];
                  dynamicDeps?: string[];
                } | null;
              }
            >;
          };
        }
      ).moduleGraph;
      if (!g) continue;
      for (const [id, m] of g.idToModuleMap) {
        const to = out.get(id) ?? new Set<string>();
        for (const x of m.importedModules) if (x.id) to.add(x.id);
        for (const d of [
          ...(m.transformResult?.deps ?? []),
          ...(m.transformResult?.dynamicDeps ?? []),
        ])
          if (isBuiltin(d)) to.add(d);
        out.set(id, to);
      }
    }
  return out;
}

/**
 * What one spec file really loaded: every id vitest's worker evaluated for
 * it that is reachable from the spec file or a setup file through the run's
 * own import edges, and every builtin those modules imported.
 */
export function loadedBy(
  spec: string,
  root: string,
  evaluated: string[],
  edges: Map<string, Set<string>>,
  setup: string[],
): Loaded[] {
  const have = new Set(evaluated);
  const roots = [join(root, spec), ...setup.map((s) => join(root, s))];
  const seen = new Set<string>();
  const todo = roots.filter((r) => have.has(r) || edges.has(r));
  while (todo.length) {
    const id = todo.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of edges.get(id) ?? [])
      if (have.has(next) || isBuiltin(next)) todo.push(next);
  }
  return [...seen].sort().map((id) => classify(id, root));
}

/** A tree key read as the run's own terms (see `classify`). */
export type Named = {
  kind: Kind | 'missing' | 'does not parse';
  key: string;
  name?: string;
};

/**
 * Everything the tree names for one spec file before the run: its load
 * program from the setup files and the spec file, and, followed to the end,
 * the load program of every module an `import()` of a literal of any unit of
 * a named module leads to.
 */
export function namedBy(t: Tree, spec: string, root: string): Named[] {
  const roots = [...t.p.setup, spec];
  const out = new Map<string, Named>();
  const files = new Set<string>();
  for (;;) {
    const lp = t.loadProgram(roots);
    for (const m of lp.modules) files.add(m);
    for (const line of lp.text.split('\n')) {
      if (line === '') continue;
      const [what, key, extra] = JSON.parse(line) as string[];
      if (what === 'package')
        out.set(`p ${key}`, {
          name: key!.slice(4),
          kind:
            key!.startsWith('pkg:node:') || extra === 'builtin'
              ? 'builtin'
              : 'package',
          key:
            extra === 'builtin' ? key!.slice(4).replace(/^node:/, '') : extra!,
        });
      else if (what === 'other') {
        const q = key!.indexOf('?');
        const path = q < 0 ? key! : key!.slice(0, q);
        const abs = isAbsolute(path) ? path : join(root, path);
        out.set(`o ${key}`, {
          kind: 'other',
          key: `${relative(root, realpathOr(abs))}${q < 0 ? '' : key!.slice(q)}#${extra}`,
        });
      } else if (what === 'missing' || what === 'does not parse')
        out.set(`m ${key}`, { kind: what, key: key! });
    }
    const more = new Set<string>();
    for (const [id, u] of t.units) {
      const home = moduleOfUnit(id);
      if (!files.has(home)) continue;
      for (const x of u.expands) if (!roots.includes(x)) more.add(x);
    }
    if (more.size === 0) break;
    roots.push(...[...more].sort());
  }
  for (const f of files) {
    const abs = isAbsolute(f) ? f : join(root, f);
    out.set(`f ${f}`, { kind: 'file', key: relative(root, realpathOr(abs)) });
  }
  return [...out.values()];
}

const moduleOfUnit = (id: string): string => {
  const rest = id.slice(id.indexOf(':') + 1);
  const at = rest.indexOf('#');
  return at < 0 ? rest : rest.slice(0, at);
};

export const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();
