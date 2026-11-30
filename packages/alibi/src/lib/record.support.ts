import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  realpathSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { loadavg } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { Plugin } from 'vite';
import { createVitest } from 'vitest/node';
import type { TestModule } from 'vitest/node';
import { runCached, type Report } from './model/cache';
import { PKG, type Program } from './model/lang';
import { toSource } from './model/real';
import { RULES, type Rules, type Tree as ModelTree } from './model/units';
import type { Recording } from './recording';
import type { Tree } from './tree';
import { packageKey, print, type Printed } from './tree.parity.print';

export const SCRATCH = '/tmp/alibi-t2-check';
export const WORKTREE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../..',
);
export const ALL = process.env['ALIBI_RECORD'] === 'all';

export type Outcome = {
  tests: Map<string, string>;
  suites: Map<string, string>;
  modules: Map<string, string>;
  unhandled: string[];
  metas: number;
  /** vitest's test id to the key of the test in `tests`. */
  ids: Map<string, string>;
};

const errorText = (e: unknown): string => {
  const x = e as { name?: unknown; message?: unknown } | undefined;
  return `${String(x?.name)}: ${String(x?.message)}`;
};

const numbered = (into: Map<string, string>, key: string, value: string) => {
  let k = key;
  for (let n = 1; into.has(k); n++) k = `${key} #${n}`;
  into.set(k, value);
  return k;
};

export function outcome(
  modules: readonly TestModule[],
  unhandled: readonly unknown[],
  root: string,
): Outcome {
  const out: Outcome = {
    tests: new Map(),
    suites: new Map(),
    modules: new Map(),
    unhandled: unhandled.map(errorText).sort(),
    metas: 0,
    ids: new Map(),
  };
  const sorted = [...modules].sort((a, b) =>
    a.moduleId.localeCompare(b.moduleId),
  );
  for (const m of sorted) {
    const file = relative(root, m.moduleId);
    numbered(out.modules, file, JSON.stringify(m.errors().map(errorText)));
    for (const s of m.children.allSuites())
      numbered(
        out.suites,
        `${file} > ${s.fullName}`,
        JSON.stringify(s.errors().map(errorText)),
      );
    for (const t of m.children.allTests()) {
      const r = t.result();
      if (Object.keys(t.meta()).length > 0) out.metas++;
      out.ids.set(
        t.id,
        numbered(
          out.tests,
          `${file} > ${t.fullName}`,
          `${r.state} ${JSON.stringify((r.errors ?? []).map(errorText))}`,
        ),
      );
    }
  }
  return out;
}

/** Every place two outcomes differ, one line each. */
export function differ(plain: Outcome, marked: Outcome): string[] {
  const lines: string[] = [];
  const maps = ['tests', 'suites', 'modules'] as const;
  for (const kind of maps) {
    const a = plain[kind];
    const b = marked[kind];
    for (const [k, v] of a) {
      const w = b.get(k);
      if (w === undefined) lines.push(`${kind} ${k}: only in the plain run`);
      else if (w !== v) lines.push(`${kind} ${k}: plain ${v} | marked ${w}`);
    }
    for (const k of b.keys())
      if (!a.has(k)) lines.push(`${kind} ${k}: only in the marked run`);
  }
  if (JSON.stringify(plain.unhandled) !== JSON.stringify(marked.unhandled))
    lines.push(
      `unhandled: plain ${JSON.stringify(plain.unhandled)} | marked ${JSON.stringify(marked.unhandled)}`,
    );
  return lines;
}

export type RunSpec = {
  root: string;
  cacheDir: string;
  include: string[];
  exclude?: string[];
  plugins: Plugin[];
  globals?: boolean;
  passWithNoTests?: boolean;
  setupFiles?: string[];
  testTimeout?: number;
  testNamePattern?: string;
  env?: Record<string, string>;
  limitMs: number;
};

export type Run = { outcome: Outcome; ms: number; modules: TestModule[] };

const later = (ms: number, what: string) =>
  new Promise<never>((_, reject) =>
    setTimeout(
      () => reject(new Error(`${what} ran over its limit of ${ms} ms`)),
      ms,
    ).unref(),
  );

/** One run of a project through `vitest/node`: its own instance, no reporter, no config file. */
export async function runOnce(spec: RunSpec): Promise<Run> {
  const exitCode = process.exitCode;
  const t0 = performance.now();
  const v = await createVitest(
    {
      root: spec.root,
      config: false,
      reporters: [],
      watch: false,
      globals: spec.globals ?? true,
      environment: 'node',
      include: spec.include,
      ...(spec.exclude ? { exclude: spec.exclude } : {}),
      passWithNoTests: spec.passWithNoTests ?? false,
      allowOnly: true,
      fsModuleCache: false,
      ...(spec.setupFiles ? { setupFiles: spec.setupFiles } : {}),
      ...(spec.testTimeout ? { testTimeout: spec.testTimeout } : {}),
      ...(spec.testNamePattern
        ? { testNamePattern: spec.testNamePattern }
        : {}),
      ...(spec.env ? { env: spec.env } : {}),
    },
    {
      plugins: spec.plugins,
      cacheDir: spec.cacheDir,
      logLevel: 'silent',
    },
  );
  try {
    const run = (async () => {
      const specs = await v.globTestSpecifications();
      return v.runTestSpecifications(specs, true);
    })();
    const r = await Promise.race([run, later(spec.limitMs, spec.root)]);
    const ms = performance.now() - t0;
    return {
      outcome: outcome(r.testModules, r.unhandledErrors, spec.root),
      ms,
      modules: [...r.testModules],
    };
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
}

export const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

export type Twice = {
  plain: Outcome;
  marked: Outcome;
  differences: string[];
  plainMs: number;
  markedMs: number;
  load: number[];
};

/** The project run plain and with the plugin, in `pairs` alternating pairs; outcomes of the first pair. */
export async function twice(
  base: Omit<RunSpec, 'plugins' | 'cacheDir'>,
  plugins: () => Plugin[],
  cache: string,
  pairs = 3,
): Promise<Twice> {
  const plainMs: number[] = [];
  const markedMs: number[] = [];
  let first: { plain: Outcome; marked: Outcome } | undefined;
  for (let n = 0; n < pairs; n++) {
    const a = await runOnce({
      ...base,
      plugins: [],
      cacheDir: `${cache}-plain`,
    });
    const b = await runOnce({
      ...base,
      plugins: plugins(),
      cacheDir: `${cache}-marked`,
    });
    plainMs.push(a.ms);
    markedMs.push(b.ms);
    first ??= { plain: a.outcome, marked: b.outcome };
  }
  return {
    ...first!,
    differences: differ(first!.plain, first!.marked),
    plainMs: median(plainMs),
    markedMs: median(markedMs),
    load: loadavg(),
  };
}

/**
 * A copy of a package under `base`, at the same path as in the worktree and
 * with the worktree's root `tsconfig*.json` files beside it, so the package's own
 * tsconfig resolves; `node_modules` holds links to the worktree's entries.
 */
export function copyPackage(from: string, base: string): string {
  const to = join(realpathSync(base), from);
  for (const name of readdirSync(WORKTREE))
    if (/^tsconfig.*\.json$/.test(name))
      writeText(join(base, name), readText(join(WORKTREE, name)));
  if (!existsSync(to)) {
    mkdirSync(dirname(to), { recursive: true });
    cpSync(join(WORKTREE, from), to, {
      recursive: true,
      filter: (src) => !/[\\/](node_modules|\.[^\\/]*)$/.test(src),
    });
  }
  linkModules(to);
  return to;
}

/**
 * A real `node_modules` holding a link to each of the worktree's entries, so
 * what a run writes under it (the tool's store, a toy package) stays in the copy.
 */
export function linkModules(dir: string) {
  const from = join(WORKTREE, 'node_modules');
  const nm = join(dir, 'node_modules');
  mkdirSync(nm, { recursive: true });
  const have = new Set(readdirSync(nm));
  for (const name of readdirSync(from))
    if (
      (!name.startsWith('.') || name === '.bin' || name === '.pnpm') &&
      !have.has(name)
    )
      symlinkSync(join(from, name), join(nm, name));
}

/** Source files of a package (not specs), relative to its root. */
export function sourceFiles(root: string, dir = 'src'): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    for (const name of readdirSync(join(root, at))) {
      const rel = `${at}/${name}`;
      if (statSync(join(root, rel)).isDirectory()) walk(rel);
      else if (/\.ts$/.test(name) && !/\.(spec|test)\.ts$/.test(name))
        out.push(rel);
    }
  };
  walk(dir);
  return out.sort();
}

export const readText = (p: string) => readFileSync(p, 'utf8');
export const writeText = (p: string, text: string) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
};

/** A fresh folder under scratch: a counter makes the name, so nothing is ever reused or removed. */
export function freshDir(kind: string): string {
  const base = join(SCRATCH, 'runs');
  mkdirSync(base, { recursive: true });
  for (let n = 0; ; n++) {
    const dir = join(base, `${kind}-${process.pid}-${n}`);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      return dir;
    }
  }
}

/** A project folder: a real `node_modules` of links to the worktree's entries, a `package.json` that makes it ESM. */
export function projectDir(kind: string): string {
  const dir = realpathSync(freshDir(kind));
  linkModules(dir);
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
  return dir;
}

/**
 * The toy's builtins that are no part of vitest, as `real.ts` writes them
 * for its own vitest run (that module is not exported, so its text is
 * repeated here), plus `test.each` over an object table, keyed by row.
 */
export const toyGlobals = (files: Record<string, string>, each: boolean) =>
  String.raw`
const files = ${JSON.stringify(files)};
const isClass = (v) => typeof v === 'function' && /^class\b/.test(Function.prototype.toString.call(v));
const label = (v) =>
  typeof v === 'string' ? JSON.stringify(v)
  : typeof v === 'function' ? (isClass(v) ? '[class]' : '[function]')
  : v !== null && typeof v === 'object' ? ((s) => (s.startsWith('[object ') ? s : JSON.stringify(s)))(String(v))
  : String(v);
const reg = new Map();
const __each = (t, table) => (name, fn) => {
  if (table === null || typeof table !== 'object') throw new Error('test.each needs a table');
  for (const [key, row] of Object.entries(table)) {
    String(row);
    t(String(name) + ' ' + key, () => fn(row));
  }
};
Object.assign(globalThis, {
  __each,
  boom: (msg) => { throw new Error(String(msg)); },
  readFile: (path) => {
    if (!(String(path) in files)) throw new Error('no such file');
    return files[String(path)];
  },
  exists: (path) => (String(path) in files ? 1 : 0),
  readDir: (dir) => {
    const prefix = String(dir).endsWith('/') ? String(dir) : String(dir) + '/';
    return Object.keys(files)
      .filter((f) => f.startsWith(prefix) && !f.slice(prefix.length).includes('/'))
      .map((f) => f.slice(prefix.length)).sort().join(',');
  },
  keys: (v) => (v !== null && typeof v === 'object' ? Object.keys(v).join(',') : ''),
  arity: (v) => (typeof v === 'function' && !isClass(v) ? v.length : 0),
  shape: (v) =>
    typeof v !== 'function' || isClass(v) ? ''
    : v.constructor.name === 'AsyncFunction' ? 'async function' : 'function',
  reg: { set: (k, v) => void reg.set(label(k), v), get: (k) => reg.get(label(k)) },
});
${each ? 'for (const t of [globalThis.test, globalThis.it]) { try { Object.defineProperty(t, "each", { configurable: true, value: (table) => __each(t, table) }); } catch {} }' : ''}
`;

/** A toy program written the way `real.ts` writes it for vitest, under `dir`; the spec paths, in order. */
export function writeToy(p: Program, dir: string): string[] {
  writeText(join(dir, '__globals.mjs'), toyGlobals(p.files, false));
  writeText(
    join(dir, '__pre.mjs'),
    ['./__globals.mjs', ...p.setup.map((s) => `./${s}.mjs`)]
      .map((x) => `import ${JSON.stringify(x)};`)
      .join('\n'),
  );
  for (const [path, text] of toSource(p, './__pre.mjs', 'bare')) {
    if (!path.startsWith('pkg_')) {
      writeText(join(dir, path), text);
      continue;
    }
    const home = join(dir, 'node_modules', path);
    writeText(
      join(home, 'package.json'),
      JSON.stringify({ name: path, type: 'module', exports: './index.mjs' }),
    );
    writeText(join(home, 'index.mjs'), text);
  }
  return p.specs.map((s) => join(dir, `${s}.mjs`));
}

/**
 * A toy program as the printer writes it (the text the real tree is built
 * from), runnable: each spec file first imports the toy's builtins (a
 * package, so it is never instrumented) and the program's setup modules.
 */
export function writePrinted(p: Program, dir: string): Printed {
  const printed = print(p, 'vitest');
  const lead = ['__g', ...p.setup]
    .map((x) => `import ${JSON.stringify(x)};`)
    .join(' ');
  for (const [path, text] of printed.files) {
    const spec = p.specs.some((s) => `${s}.ts` === path);
    writeText(join(dir, path), spec ? `${lead}\n${text}` : text);
  }
  for (const [path, text] of toSource(p, undefined, 'bare'))
    if (path.startsWith('pkg_')) {
      writeText(
        join(dir, 'node_modules', path, 'package.json'),
        JSON.stringify({ name: path, type: 'module', exports: './index.mjs' }),
      );
      writeText(join(dir, 'node_modules', path, 'index.mjs'), text);
    }
  writeText(
    join(dir, 'node_modules', '__g', 'index.mjs'),
    toyGlobals(p.files, true),
  );
  return printed;
}

/** Where a toy specifier written in a program's folder resolves, for vite and for the plugin's tree. */
export function toyTarget(
  p: Program,
  folder: string,
  specifier: string,
): { file: string } | { pkg: string; dir: string; key: string } | undefined {
  if (specifier in p.modules) return { file: `${folder}/${specifier}.ts` };
  if (specifier === '__g') return { pkg: '__g', dir: '__g', key: '' };
  if (specifier.startsWith(PKG)) {
    const name = specifier.slice(PKG.length);
    return {
      pkg: name,
      dir: `pkg_${name}`,
      key: packageKey(p, name) ?? 'missing',
    };
  }
  return undefined;
}

export const toyResolver = (
  root: string,
  programs: Map<string, Program>,
): Plugin => ({
  name: 'toy-resolve',
  enforce: 'pre',
  resolveId(source, importer) {
    if (!importer?.startsWith(`${root}/`)) return undefined;
    const folder = relative(root, importer).split('/')[0]!;
    const p = programs.get(folder);
    const t = p && toyTarget(p, folder, source);
    if (!t) return undefined;
    return 'file' in t
      ? join(root, t.file)
      : join(root, folder, 'node_modules', t.dir, 'index.mjs');
  },
});

export type Bits = [exposed: 0 | 1, wrote: 0 | 1];
export type Norm = {
  tests: {
    name: string;
    suite: string[];
    fns: string[];
    dyn: string[];
    access: Record<string, Bits>;
  }[];
  file: { fns: string[]; dyn: string[] };
  hooks: Record<string, Record<string, Bits>>;
  overlaps: number[][];
  together: number[][];
  stray: 0 | 1;
};

const bits = (a: { exposed: boolean; wrote: boolean }): Bits => [
  a.exposed ? 1 : 0,
  a.wrote ? 1 : 0,
];
const bitsOf = (m: Record<string, { exposed: boolean; wrote: boolean }>) =>
  Object.fromEntries(Object.entries(m).map(([k, a]) => [k, bits(a)]));

/** What the model's recorder noted for each spec file, from the records of a first run, and the run's results. */
export function modelRecordings(
  p: Program,
  rules: Rules = RULES,
): { norms: Map<string, Norm>; report: Report } {
  const { store, report } = runCached(p, new Map(), rules);
  const norms = new Map<string, Norm>();
  for (const [spec, rec] of store) {
    const at = new Map(rec.order.map((id, n) => [id, n]));
    const indices = (sets: string[][]) =>
      sets.map((s) => s.map((id) => at.get(id)!).sort((a, b) => a - b));
    norms.set(spec, {
      tests: rec.order.map((id) => {
        const t = rec.tests[id]!;
        return {
          name: id,
          suite: t.suite,
          fns: t.skipped ? [] : [...t.fns].sort(),
          dyn: [...t.expands].sort(),
          access: bitsOf(t.access),
        };
      }),
      file: { fns: [...rec.fns].sort(), dyn: [...rec.expands].sort() },
      hooks: Object.fromEntries(
        Object.entries(rec.hooks)
          .filter(([, h]) => Object.keys(h).length > 0)
          .map(([k, h]) => [k, bitsOf(h)]),
      ),
      overlaps: indices(rec.overlaps),
      together: indices(rec.batches),
      stray: rec.stray ? 1 : 0,
    });
  }
  return { norms, report };
}

export type Gap = {
  kind: 'less' | 'more';
  what: string;
  where: string;
  id: string;
};

const pairsOf = (sets: number[][]) => {
  const out = new Set<string>();
  for (const s of sets)
    for (const a of s) for (const b of s) if (a < b) out.add(`${a},${b}`);
  return out;
};

/** Where the real recording holds less than the model's, and where it holds more. */
export function gaps(model: Norm, real: Norm): Gap[] {
  const out: Gap[] = [];
  const sets = (where: string, what: string, m: string[], r: string[]) => {
    for (const id of m)
      if (!r.includes(id)) out.push({ kind: 'less', what, where, id });
    for (const id of r)
      if (!m.includes(id)) out.push({ kind: 'more', what, where, id });
  };
  const access = (
    where: string,
    m: Record<string, Bits>,
    r: Record<string, Bits>,
  ) => {
    for (const [k, [e, w]] of Object.entries(m)) {
      const have = r[k];
      if (!have) out.push({ kind: 'less', what: 'access', where, id: k });
      else {
        if (e > have[0])
          out.push({ kind: 'less', what: 'exposed', where, id: k });
        if (e < have[0])
          out.push({ kind: 'more', what: 'exposed', where, id: k });
        if (w > have[1])
          out.push({ kind: 'less', what: 'wrote', where, id: k });
        if (w < have[1])
          out.push({ kind: 'more', what: 'wrote', where, id: k });
      }
    }
    for (const k of Object.keys(r))
      if (!(k in m)) out.push({ kind: 'more', what: 'access', where, id: k });
  };
  if (model.tests.length !== real.tests.length)
    out.push({
      kind: 'less',
      what: 'tests',
      where: 'file',
      id: `${model.tests.length} vs ${real.tests.length}`,
    });
  model.tests.forEach((t, n) => {
    const r = real.tests[n];
    if (!r) return;
    const where = `test ${n} ${t.name}`;
    sets(where, 'fn', t.fns, r.fns);
    sets(where, 'dyn', t.dyn, r.dyn);
    access(where, t.access, r.access);
  });
  sets('file', 'fn', model.file.fns, real.file.fns);
  sets('file', 'dyn', model.file.dyn, real.file.dyn);
  for (const k of new Set([
    ...Object.keys(model.hooks),
    ...Object.keys(real.hooks),
  ]))
    access(`hook ${k}`, model.hooks[k] ?? {}, real.hooks[k] ?? {});
  for (const [what, m, r] of [
    ['overlap', model.overlaps, real.overlaps],
    ['together', model.together, real.together],
  ] as const) {
    const pm = pairsOf(m);
    const pr = pairsOf(r);
    for (const x of pm)
      if (!pr.has(x)) out.push({ kind: 'less', what, where: 'file', id: x });
    for (const x of pr)
      if (!pm.has(x)) out.push({ kind: 'more', what, where: 'file', id: x });
  }
  if (model.stray > real.stray)
    out.push({ kind: 'less', what: 'stray', where: 'file', id: '' });
  if (model.stray < real.stray)
    out.push({ kind: 'more', what: 'stray', where: 'file', id: '' });
  return out;
}

export type BreakableFn = {
  file: string;
  name: string;
  line: number;
  /** The function node, from its full start (trivia included) to its body. */
  from: number;
  to: number;
  /** The function's own text. */
  source: string;
  broken: string;
};

const fnName = (n: ts.Node): string => {
  const named = n as ts.Node & { name?: ts.Node };
  if (named.name) return named.name.getText();
  if (ts.isConstructorDeclaration(n)) return 'constructor';
  const p = n.parent;
  if (p && ts.isVariableDeclaration(p)) return p.name.getText();
  if (p && ts.isPropertyAssignment(p)) return p.name.getText();
  if (p && ts.isPropertyDeclaration(p)) return p.name.getText();
  return '(anonymous)';
};

/** Every function of a source file that has a body, each with the file's text where its body throws at once. */
export function functionsOf(file: string, text: string): BreakableFn[] {
  const sf = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const out: BreakableFn[] = [];
  const THROW = "throw new Error('broken');";
  const visit = (n: ts.Node) => {
    if (
      (ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n) ||
        ts.isConstructorDeclaration(n) ||
        ts.isGetAccessorDeclaration(n) ||
        ts.isSetAccessorDeclaration(n)) &&
      n.body
    ) {
      const body = n.body;
      let broken: string;
      if (ts.isBlock(body)) {
        let at = body.getStart(sf) + 1;
        for (const s of body.statements) {
          if (ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression))
            at = s.end;
          else break;
        }
        broken = `${text.slice(0, at)} ${THROW} ${text.slice(at)}`;
      } else {
        broken = `${text.slice(0, body.getStart(sf))}{ ${THROW} }${text.slice(body.end)}`;
      }
      out.push({
        file,
        name: fnName(n),
        line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
        from: n.pos,
        to: body.getStart(sf),
        source: text.slice(n.getStart(sf), n.end),
        broken,
      });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** A seeded sample of `n` items, in their order. */
export function sample<T>(xs: T[], n: number, seed: number): T[] {
  if (xs.length <= n) return xs;
  let s = seed >>> 0 || 1;
  const rnd = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
  const keys = xs.map((x, i) => ({ x, i, k: rnd() }));
  return keys
    .sort((a, b) => a.k - b.k)
    .slice(0, n)
    .sort((a, b) => a.i - b.i)
    .map((e) => e.x);
}

/** vitest processes whose parent is gone, as `ps` lists them. */
export function orphans(): string[] {
  const ps = execFileSync('ps', ['-Ao', 'pid,ppid,etime,%cpu,command'], {
    encoding: 'utf8',
  });
  return ps
    .split('\n')
    .filter((l) => /vitest/.test(l))
    .filter((l) => l.trim().split(/\s+/)[1] === '1');
}

/**
 * How the real tree's ids are read as the model's, for one printed program
 * under `prefix` (`p3/`): registrations and suites paired by order, the way
 * tree.model.parity.spec.ts pairs them, then the folder and the `.ts` taken off.
 */
export class Ids {
  private readonly exact = new Map<string, string>();
  private readonly prefixes: [string, string][] = [];
  readonly problems: string[] = [];

  constructor(
    m: ModelTree,
    r: Tree,
    specs: string[],
    private readonly prefix: string,
  ) {
    for (const spec of specs) {
      const own = `${prefix}${spec}.ts`;
      const tm = m.registered(spec);
      const tr = r.registered(own);
      if (tm.length !== tr.length) {
        this.problems.push(
          `${spec}: ${tm.length} registrations in the model, ${tr.length} in the real tree`,
        );
        continue;
      }
      tm.forEach((x, n) => {
        this.exact.set(tr[n]!, x);
        this.prefixes.push([`${tr[n]!}/`, `${x}/`]);
      });
      const sm = m.suitesOf(spec);
      const sr = r.suitesOf(own);
      if (sm.length !== sr.length) {
        this.problems.push(`${spec}: suites differ in shape`);
        continue;
      }
      const stackM: string[] = [];
      const stackR: string[] = [];
      sm.forEach((x, n) => {
        const y = sr[n]!;
        if (x === ')') {
          stackM.pop();
          stackR.pop();
          return;
        }
        if (!x.startsWith('d:')) return;
        stackM.push(x.slice(2));
        stackR.push(y.slice(2));
        const pm = stackM.join(' > ');
        const pr = stackR.join(' > ');
        this.prefixes.push([`fn:${own}#${pr}$`, `fn:${spec}#${pm}$`]);
        this.prefixes.push([`suite:${own}#${pr}#`, `suite:${spec}#${pm}#`]);
      });
    }
    this.prefixes.sort((a, b) => b[0].length - a[0].length);
  }

  to = (id: string): string => {
    let out = this.exact.get(id);
    if (out === undefined) {
      const hit = this.prefixes.find(([from]) => id.startsWith(from));
      out = hit ? hit[1] + id.slice(hit[0].length) : id;
    }
    return this.strip(out);
  };

  strip = (id: string): string =>
    id
      .split(this.prefix)
      .join('')
      .replace(/\.ts(?=[#:$/ ]|$)/g, '');
}

/** A recording through `recording.ts`, in the model's terms; tests by their order. */
export function realNorm(
  r: Recording,
  ids: Ids,
  suites: Map<string, string>,
): Norm {
  const at = new Map(r.order.map((id, n) => [id, n]));
  const indices = (sets: string[][]) =>
    sets.map((s) => s.map((id) => at.get(id)!).sort((a, b) => a - b));
  const accessOf = (m: Record<string, { exposed: boolean; wrote: boolean }>) =>
    Object.fromEntries(Object.entries(m).map(([k, a]) => [ids.to(k), bits(a)]));
  const sorted = (xs: string[]) => [...new Set(xs.map(ids.to))].sort();
  return {
    tests: r.order.map((id) => {
      const t = r.tests[id]!;
      return {
        name: id,
        suite: t.suite,
        fns: t.skipped ? [] : sorted([...t.fns, ...(t.cb ? [t.cb] : [])]),
        dyn: sorted(t.expands),
        access: accessOf(t.access),
      };
    }),
    file: { fns: sorted(r.fns), dyn: sorted(r.expands) },
    hooks: Object.fromEntries(
      Object.entries(r.hooks)
        .filter(([, h]) => Object.keys(h).length > 0)
        .map(([k, h]) => {
          const cut = k.lastIndexOf('@');
          const suite = k.slice(0, cut);
          return [
            `${suites.get(suite) ?? `unpaired:${suite}`}${k.slice(cut)}`,
            accessOf(h),
          ];
        }),
    ),
    overlaps: indices(r.overlaps),
    together: indices(r.batches),
    stray: r.stray ? 1 : 0,
  };
}

/** Real suite paths to the model's, from the suites around tests paired by order. */
export function suitePairs(
  model: readonly { suite: string[] }[],
  real: readonly { suite: string[] }[],
): Map<string, string> {
  const out = new Map<string, string>([['', '']]);
  model.forEach((m, n) => {
    const r = real[n];
    if (!r || r.suite.length !== m.suite.length) return;
    for (let k = 1; k <= m.suite.length; k++)
      out.set(r.suite.slice(0, k).join(' > '), m.suite.slice(0, k).join(' > '));
  });
  return out;
}
