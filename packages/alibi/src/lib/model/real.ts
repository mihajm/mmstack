/**
 * The toy language as real JavaScript. A program is written out as ES
 * modules and run by node itself, with a small runner that registers and
 * runs tests the way the reference runner does. Comparing the two is how the
 * reference interpreter is held to the language it stands for: an
 * expression, a call, a class or a conversion that means something else in
 * the toy than in JavaScript shows up as a test with two results.
 *
 * What the comparison leaves out, because the toy gives it a meaning of its
 * own or because it belongs to the module loader and the runner (which were
 * mapped against vite and vitest instead): see `comparable`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runFull } from './cache';
import { outside } from './truth';
import {
  PKG,
  type Expr,
  type FnExpr,
  type Item,
  type Module,
  type Param,
  type Program,
  type Stmt,
} from './lang';

const WORD = /^[A-Za-z_$][\w$]*$/;

/**
 * How a package is imported. As a file beside the others it is a module
 * like them; under vitest it has to be a real package in `node_modules`,
 * because only that keeps a real namespace there.
 */
let bare = false;
const file = (path: string) =>
  path.startsWith(PKG) && bare
    ? `pkg_${path.slice(PKG.length)}`
    : `./${path.startsWith(PKG) ? `pkg_${path.slice(PKG.length)}` : path}.mjs`;

/** The callee is the runner's `test` or `describe`, or something read off them. */
const runnerRoot = (e: Expr): boolean =>
  e.t === 'get' || e.t === 'call'
    ? runnerRoot(e.t === 'get' ? e.of : e.fn)
    : e.t === 'ref' && (e.name === 'test' || e.name === 'describe');

function num(v: number): string {
  if (Number.isNaN(v)) return '(0/0)';
  if (v === Infinity) return '(1/0)';
  if (v === -Infinity) return '(-1/0)';
  if (Object.is(v, -0)) return '(-0)';
  return v < 0 ? `(${v})` : String(v);
}

const param = (p: Param, files: Record<string, string>): string =>
  `${p.pattern ? `{ ${p.pattern.join(', ')} }` : p.name}${p.def ? ` = ${expr(p.def, files)}` : ''}`;

const params = (f: FnExpr, files: Record<string, string>) =>
  f.params.map((p) => param(p, files)).join(', ');

function expr(e: Expr, files: Record<string, string>): string {
  const x = (y: Expr) => expr(y, files);
  switch (e.t) {
    case 'num':
      return num(e.v);
    case 'str':
      return JSON.stringify(e.v);
    case 'undef':
      return '(void 0)';
    case 'ref':
      return e.name;
    case 'get':
      return WORD.test(e.prop)
        ? `(${x(e.of)}).${e.prop}`
        : `(${x(e.of)})[${JSON.stringify(e.prop)}]`;
    case 'idx':
      return `(${x(e.of)})[${x(e.key)}]`;
    case 'call': {
      // The toy's `test.each` takes an object and names each row by its
      // key; a helper both runtimes define registers the rows in that way.
      if (
        e.fn.t === 'call' &&
        e.fn.fn.t === 'get' &&
        e.fn.fn.prop === 'each' &&
        e.fn.args.length === 1 &&
        runnerRoot(e.fn.fn.of)
      )
        return `__each(${x(e.fn.fn.of)}, ${x(e.fn.args[0]!)})(${e.args.map(x).join(', ')})`;
      const callee =
        e.fn.t === 'ref' || e.fn.t === 'get' || e.fn.t === 'idx'
          ? x(e.fn)
          : `(${x(e.fn)})`;
      return `${callee}(${e.args.map(x).join(', ')})`;
    }
    case 'obj':
      return `({ ${e.props.map((p) => `${JSON.stringify(p.key)}: ${x(p.value)}`).join(', ')} })`;
    case 'fn': {
      // Written with a name it is a function expression, with a `this` of
      // its own; without one it is an arrow.
      // A body that waits has to be async to be JavaScript at all.
      const kind =
        e.async || e.body.some((s) => s.t === 'await') ? 'async ' : '';
      return e.name === undefined
        ? `(${kind}(${params(e, files)}) => ${block(e.body, files)})`
        : `(${kind}function ${e.name}(${params(e, files)}) ${block(e.body, files)})`;
    }
    case 'set':
      return `(${x(e.to)} = ${x(e.value)})`;
    case 'add':
      return `(${x(e.a)} + ${x(e.b)})`;
    case 'cond':
      return `(${x(e.c)} ? ${x(e.a)} : ${x(e.b)})`;
    case 'dyn':
      return `(await import(${x(e.spec)}))`;
    case 'macro':
      return e.file in files
        ? JSON.stringify(files[e.file])
        : `(() => { throw new Error("transform: no such file"); })()`;
    case 'hole':
      return `__hole_${e.id}`;
    case 'new':
      return `(new (${x(e.cls)})(${e.args.map(x).join(', ')}))`;
    case 'this':
      return 'this';
  }
}

function stmt(s: Stmt, files: Record<string, string>): string {
  switch (s.t) {
    case 'expr':
      return `${expr(s.e, files)};`;
    case 'local':
      return `${s.kind} ${s.name} = ${expr(s.init, files)};`;
    case 'ret':
      return `return ${expr(s.e, files)};`;
    case 'await':
      return 'await 0;';
    case 'if':
      return `if (${expr(s.c, files)}) ${block(s.then, files)} else ${block(s.else, files)}`;
  }
}

const block = (body: Stmt[], files: Record<string, string>): string =>
  `{ ${body.map((s) => stmt(s, files)).join(' ')} }`;

function item(i: Item, files: Record<string, string>): string {
  const exp = 'exported' in i && i.exported ? 'export ' : '';
  switch (i.t) {
    case 'import':
      return i.typeOnly
        ? ''
        : `import { ${i.imported} as ${i.local} } from ${JSON.stringify(file(i.from))};`;
    case 'importNs':
      return `import * as ${i.local} from ${JSON.stringify(file(i.from))};`;
    case 'importFx':
      return `import ${JSON.stringify(file(i.from))};`;
    case 'exportAll':
      return `export * from ${JSON.stringify(file(i.from))};`;
    case 'reexport':
      return `export { ${i.imported} as ${i.exported} } from ${JSON.stringify(file(i.from))};`;
    case 'decl':
      return `${exp}${i.kind} ${i.name} = ${expr(i.init, files)};`;
    case 'func':
      return `${exp}${i.fn.async ? 'async ' : ''}function ${i.name}(${params(i.fn, files)}) ${block(i.fn.body, files)}`;
    case 'class': {
      const member = (key: string, value: Expr) =>
        `[${JSON.stringify(key)}] = ${expr(value, files)};`;
      // The constructor as JavaScript has it, return value and all. The toy
      // hands a base class the same arguments, so a derived one starts with
      // that call.
      const ctor = i.ctor
        ? [
            `constructor(${params(i.ctor, files)}) { ${i.base === undefined ? '' : 'super(...arguments); '}${i.ctor.body.map((x) => stmt(x, files)).join(' ')} }`,
          ]
        : [];
      const body = [
        ...i.statics.map((x) => `static ${member(x.key, x.value)}`),
        ...i.fields.map((x) => member(x.key, x.value)),
        ...ctor,
        ...i.methods.map(
          (x) =>
            `${x.getter ? 'get ' : ''}${x.fn.async ? 'async ' : ''}[${JSON.stringify(x.key)}](${params(x.fn, files)}) ${block(x.fn.body, files)}`,
        ),
      ];
      const decorated = i.decorated
        ? ` globalThis.reg.set(${JSON.stringify(`decorated:${i.name}`)}, 1);`
        : '';
      return `${exp}class ${i.name}${i.base === undefined ? '' : ` extends ${i.base}`} { ${body.join(' ')} }${decorated}`;
    }
    case 'stmt':
      return `${expr(i.e, files)};`;
  }
}

/**
 * Every module and package of the program as the source of a real ES module.
 * `packages: 'bare'`: packages are imported by name, as `pkg_<name>`.
 */
export function toSource(
  p: Program,
  prologue?: string,
  packages: 'files' | 'bare' = 'files',
): Map<string, string> {
  bare = packages === 'bare';
  try {
    return sources(p, prologue);
  } finally {
    bare = false;
  }
}

function sources(p: Program, prologue?: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of Object.values(p.modules))
    out.set(
      file(m.path),
      m.broken
        ? 'this is not a program ('
        : [
            ...(prologue !== undefined && p.specs.includes(m.path)
              ? [`import ${JSON.stringify(prologue)};`]
              : []),
            ...m.items.map((i) => item(i, p.files)),
          ].join('\n'),
    );
  for (const [name, pkg] of Object.entries(p.packages))
    out.set(
      file(PKG + name),
      [
        ...pkg.deps.map((d) => `import ${JSON.stringify(file(PKG + d))};`),
        ...Object.entries(pkg.exports).map(
          ([key, v]) =>
            `export const ${key} = ${typeof v === 'number' ? num(v) : JSON.stringify(v)};`,
        ),
      ].join('\n'),
    );
  return out;
}

/** The reference says of itself that a run of this program left the toy: its answer is no evidence. */
const left = (p: Program): string | undefined => {
  const why = outside(p);
  return why === undefined
    ? undefined
    : `outside the toy: ${why.replace(/ \(.*\)$/, '')}`;
};

/**
 * Why a program is left out of the comparison, or undefined when it is in.
 * Left out: what the toy gives a meaning of its own (an injected parameter,
 * the clock, a function's source, an async function that returns its value
 * at once, a dynamic import that does not wait); what belongs to the module
 * loader under vite rather than to the language (a cycle, two `export *`
 * that may name one export, a statement a bundler drops, an import of a
 * name that is not exported); and what belongs to the runner's
 * scheduling (tests that run interleaved, work that outlives its test,
 * global setup).
 */
export function comparable(p: Program): string | undefined {
  if (p.globalSetup.length > 0) return 'global setup';
  let why: string | undefined;
  const visit = (at: unknown): void => {
    if (why !== undefined) return;
    if (Array.isArray(at)) return at.forEach(visit);
    if (typeof at !== 'object' || at === null) return;
    const node = at as Record<string, unknown>;
    if (node['inject'] !== undefined) why = 'an injected parameter';
    if (node['async'] === true) why = 'an async function';
    if (node['t'] === 'dyn') why = 'a dynamic import';
    if (node['t'] === 'await') why = 'a test that waits';
    if (node['t'] === 'exportAll') why = 'export *';
    if (node['t'] === 'hole') why = 'an open expectation';
    if (node['broken'] === true) why = 'a module that does not parse';
    if (node['pure'] === true) why = 'a statement a bundler drops';
    if (
      node['t'] === 'call' &&
      ['beforeAll', 'afterAll'].includes(
        String((node['fn'] as { name?: string }).name),
      ) &&
      (
        (node['args'] as { params?: { pattern?: unknown }[] }[])[0]?.params ??
        []
      ).slice(0, 1).length > 0
    )
      why = "vitest's rule on the first parameter of an all-hook";
    if (
      node['t'] === 'importNs' &&
      JSON.stringify(p.modules).includes('"name":"keys"')
    )
      why = "the order of a namespace's keys, which is vite's";
    if (
      node['t'] === 'ref' &&
      ['later', 'tick', 'sourceOf', 'inject', 'provide'].includes(
        String(node['name']),
      )
    )
      why = `the builtin ${String(node['name'])}`;
    if (node['t'] === 'get' && node['prop'] === 'concurrent')
      why = 'tests that run interleaved';
    Object.values(node).forEach(visit);
  };
  visit(p.modules);
  // vite's object for a module takes new properties; a real namespace throws.
  for (const m of Object.values(p.modules)) {
    const spaces = new Set(
      m.items.flatMap((i) => (i.t === 'importNs' ? [i.local] : [])),
    );
    const writes = (at: unknown): boolean => {
      if (Array.isArray(at)) return at.some(writes);
      if (typeof at !== 'object' || at === null) return false;
      const node = at as { t?: string; to?: Expr };
      const to = node.t === 'set' ? node.to : undefined;
      return (
        ((to?.t === 'get' || to?.t === 'idx') &&
          to.of.t === 'ref' &&
          spaces.has(to.of.name)) ||
        Object.values(at).some(writes)
      );
    };
    if (writes(m.items)) why ??= 'a write to a namespace object';
    // vite turns an assignment to an imported name into a write on the
    // source's object; in JavaScript it throws.
    const imported = new Set(
      m.items.flatMap((i) => (i.t === 'import' ? [i.local] : [])),
    );
    const assigns = (at: unknown): boolean => {
      if (Array.isArray(at)) return at.some(assigns);
      if (typeof at !== 'object' || at === null) return false;
      const node = at as { t?: string; to?: Expr };
      return (
        (node.t === 'set' &&
          node.to?.t === 'ref' &&
          imported.has(node.to.name)) ||
        Object.values(at).some(assigns)
      );
    };
    if (assigns(m.items)) why ??= 'an assignment to an imported name';
  }
  const cyclic = (path: string, trail: string[]): boolean => {
    if (trail.includes(path)) return true;
    const m: Module | undefined = p.modules[path];
    return (m?.items ?? []).some(
      (i) => 'from' in i && cyclic(i.from, [...trail, path]),
    );
  };
  if (why === undefined && Object.keys(p.modules).some((m) => cyclic(m, [])))
    why = 'an import cycle';
  // vite turns an import into a property read, so a name the module does not
  // export is undefined there; node refuses to link the module.
  const exported = (path: string, name: string): boolean =>
    path.startsWith(PKG)
      ? name in (p.packages[path.slice(PKG.length)]?.exports ?? {})
      : (p.modules[path]?.items ?? []).some(
          (i) =>
            ('exported' in i && i.exported === true && i.name === name) ||
            (i.t === 'reexport' && i.exported === name),
        );
  for (const m of Object.values(p.modules))
    for (const i of m.items) {
      if (!('from' in i)) continue;
      const known = i.from.startsWith(PKG)
        ? i.from.slice(PKG.length) in p.packages
        : i.from in p.modules;
      if (!known) why ??= 'an import of a module that is not there';
      else if (
        (i.t === 'import' && !i.typeOnly && !exported(i.from, i.imported)) ||
        (i.t === 'reexport' && !exported(i.from, i.imported))
      )
        why ??= 'an import of a name the module does not export';
    }
  return why ?? left(p);
}

/**
 * The runner the real modules register with. It follows the reference
 * runner's order of things (suite bodies after the module, each suite before
 * its children; hooks; skip, only, fails; each) and nothing of its
 * interpreter: every expression is evaluated by node.
 */
const RUNTIME = String.raw`
class Assert extends Error {}
const isClass = (v) => typeof v === 'function' && /^class\b/.test(Function.prototype.toString.call(v));
const label = (v) =>
  typeof v === 'string' ? JSON.stringify(v)
  : typeof v === 'function' ? (isClass(v) ? '[class]' : '[function]')
  : v !== null && typeof v === 'object' ? ((s) => (s.startsWith('[object ') ? s : JSON.stringify(s)))(String(v))
  : String(v);

export function install(files, mayBeEmpty) {
  const suite = (path, skip = false, only = false) => ({
    kind: 'suite', path, skip, only, tasks: [], body: undefined,
    hooks: { beforeAll: [], afterAll: [], beforeEach: [], afterEach: [] },
  });
  const root = suite([]);
  const stack = [root];
  const reg = new Map();
  // Inside a beforeAll or afterAll hook a registration is dropped without a word.
  let inAll = false;
  const hookFn = (name, f) => { if (typeof f !== 'function') throw new TypeError(name + ' needs a function'); return f; };
  let collecting = true;
  const top = () => stack[stack.length - 1];
  const add = (mode, name, fn, arg) => {
    if (!collecting && inAll) return;
    if (!collecting) throw new Error('a test cannot be registered while tests run');
    top().tasks.push({ kind: 'test', path: [...top().path, name], mode, fn, arg, skipped: false });
  };
  const register = (mode) => (name, fn) => add(mode, label(name), fn);
  const test = register('run');
  test.skip = register('skip');
  test.only = register('only');
  test.fails = register('fails');
  const each = (_test, table) => (name, fn) => {
    if (table === null || typeof table !== 'object') throw new Error('test.each needs a table');
    for (const [key, row] of Object.entries(table)) {
      String(row);
      add('run', label(name) + ' ' + key, fn, [row]);
    }
  };
  const group = (skip, only) => (name, body) => {
    if (!collecting && inAll) return;
    if (!collecting) throw new Error('a suite cannot be registered while tests run');
    const child = suite([...top().path, label(name)], skip, only);
    child.body = body;
    top().tasks.push(child);
  };
  const describe = group(false, false);
  describe.skip = group(true, false);
  describe.only = group(false, true);
  const tests = (s) => s.tasks.flatMap((t) => (t.kind === 'test' ? [t] : tests(t)));
  const list = (s) => s.tasks.flatMap((t) =>
    t.kind === 'test' ? [t.path.join(' > ')] : [t.path.join(' > ') + ' {', ...list(t), '}']);
  Object.assign(globalThis, {
    test, describe, __each: each,
    beforeAll: (f) => void (hookFn('beforeAll', f), collecting && top().hooks.beforeAll.push(f)),
    afterAll: (f) => void (hookFn('afterAll', f), collecting && top().hooks.afterAll.push(f)),
    beforeEach: (f) => void (hookFn('beforeEach', f), collecting && top().hooks.beforeEach.push(f)),
    afterEach: (f) => void (hookFn('afterEach', f), collecting && top().hooks.afterEach.push(f)),
    expect: (actual) => ({
      toBe(expected) {
        if (!Object.is(actual, expected)) throw new Assert('toBe');
      },
      toThrow() {
        if (typeof actual !== 'function') throw new Assert('expected a function');
        try { actual(); } catch { return; }
        throw new Assert('expected the function to throw');
      },
    }),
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
    tasks: () => list(root).join(' | '),
  });

  const collect = (s) => {
    for (const t of [...s.tasks]) {
      if (t.kind !== 'suite') continue;
      stack.push(t);
      try { t.body(test); } finally { stack.pop(); }
      collect(t);
    }
  };
  const guarded = (f) => {
    try { f(); return undefined; } catch (e) { return e ?? new Error('thrown'); }
  };

  return {
    run() {
      collect(root);
      collecting = false;
      const all = tests(root);
      const onlySuite = (s) => s.tasks.some((t) => t.kind === 'suite' && (t.only || onlySuite(t)));
      const onlyMode = all.some((t) => t.mode === 'only') || onlySuite(root);
      const settle = (s, off, chosen) => {
        for (const t of s.tasks) {
          if (t.kind === 'suite') settle(t, off || t.skip, chosen || t.only);
          else t.skipped = off || t.mode === 'skip' || (onlyMode && t.mode !== 'only' && !chosen);
        }
      };
      settle(root, false, false);
      if (all.length === 0 && !mayBeEmpty) return { fileError: true, tests: [] };
      const holdsOnly = (s) => s.tasks.some((t) => (t.kind === 'test' ? t.mode === 'only' : t.only || holdsOnly(t)));
      const on = new Set();
      const mark = (s, off, chosen) => {
        const below = s.tasks.map((t) => (t.kind === 'test' ? !t.skipped : mark(t, off || t.skip, chosen || t.only)));
        const runs = !off && !(onlyMode && !chosen && !holdsOnly(s)) && (s.tasks.length === 0 || below.some(Boolean));
        if (runs) on.add(s);
        return runs;
      };
      mark(root, false, false);
      const out = new Map();
      let fileError = false;
      const put = (t, status) => out.set(t, status);
      // A function a before-hook returns is a cleanup: called with nothing once the
      // after-hooks are through, last one first; not at all after a failing after-hook.
      const keep = (cleanups, returned) => void (typeof returned === 'function' && cleanups.unshift(returned));
      const phase = (hooks, cleanups, before) => {
        inAll = true;
        try {
          for (const h of hooks) if (guarded(() => (before ? keep(cleanups, h({})) : h({})))) return true;
          if (!before) for (const c of cleanups) if (guarded(() => c())) return true;
          return false;
        } finally {
          inAll = false;
        }
      };
      const runSuite = (s, before, after) => {
        const mine = tests(s);
        if (!on.has(s)) {
          for (const t of mine) put(t, 'skip');
          return;
        }
        const cleanups = [];
        const broken = phase(s.hooks.beforeAll, cleanups, true);
        if (broken) fileError = true;
        const each = [...before, ...s.hooks.beforeEach];
        const eachAfter = [...[...s.hooks.afterEach].reverse(), ...after];
        for (const t of s.tasks) {
          if (t.kind === 'suite') {
            if (!broken) runSuite(t, each, eachAfter);
            else for (const x of tests(t)) put(x, 'skip');
          } else if (t.skipped || broken) put(t, 'skip');
          else {
            const errors = [];
            const attempt = (f) => { const e = guarded(f); if (e) errors.push(e); return e; };
            const undo = [];
            const ctx = {};
            for (const h of each) if (errors.length === 0) attempt(() => keep(undo, h(ctx)));
            if (errors.length === 0) attempt(() => (t.arg === undefined ? t.fn(ctx) : t.fn(...t.arg)));
            if (!eachAfter.some((h) => attempt(() => h(ctx)))) undo.some((c) => attempt(() => c()));
            const err = errors.length > 0;
            const kind = errors.every((e) => e instanceof Assert) ? 'assert' : 'error';
            put(t, t.mode === 'fails' ? (err ? 'pass' : 'fail:error') : err ? 'fail:' + kind : 'pass');
          }
        }
        if (phase([...s.hooks.afterAll].reverse(), cleanups, false)) fileError = true;
        if (mine.length === 0 && !mayBeEmpty) fileError = true;
      };
      runSuite(root, [], []);
      return { fileError, tests: all.map((t) => out.get(t)) };
    },
  };
}
`;

const DRIVER = String.raw`
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
const jobs = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { install } = await import(pathToFileURL(join(process.argv[3], 'rt.mjs')).href);
const out = [];
for (const job of jobs) {
  const runner = install(job.files, job.mayBeEmpty);
  try {
    for (const path of [...job.setup, job.spec])
      await import(pathToFileURL(join(job.dir, path)).href);
    out.push(runner.run());
  } catch {
    out.push({ fileError: true, tests: [] });
  }
}
process.stdout.write(JSON.stringify(out));
`;

export type RealReport = {
  fileError: boolean;
  tests: string[];
  /** What the real runner said went wrong, for a reader of a difference. */
  note?: string;
};

/**
 * Runs every spec file of every program under node, each in a directory of
 * its own so that no module is shared, and returns the reports in order:
 * program by program, spec by spec.
 */
export function runReal(
  programs: Program[],
  runtime: string = process.execPath,
): RealReport[] {
  const root = mkdtempSync(join(tmpdir(), 'alibi-real-'));
  try {
    writeFileSync(join(root, 'rt.mjs'), RUNTIME);
    writeFileSync(join(root, 'driver.mjs'), DRIVER);
    const jobs: unknown[] = [];
    programs.forEach((p, at) => {
      const source = toSource(p);
      for (const spec of p.specs) {
        const dir = join(root, `p${at}_${spec}`);
        mkdirSync(dir);
        for (const [path, text] of source) writeFileSync(join(dir, path), text);
        jobs.push({
          dir,
          spec: file(spec),
          setup: p.setup.map(file),
          files: p.files,
          mayBeEmpty: p.config.includes('passWithNoTests'),
        });
      }
    });
    writeFileSync(join(root, 'jobs.json'), JSON.stringify(jobs));
    const stdout = execFileSync(
      runtime,
      [join(root, 'driver.mjs'), join(root, 'jobs.json'), root],
      { encoding: 'utf8', maxBuffer: 1 << 28 },
    );
    return JSON.parse(stdout) as RealReport[];
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Every test whose result under node differs from the reference runner's,
 * one line each, and how many tests were compared. A spec file in which the
 * reference runner ran out of time is left out: node has no such limit.
 */
export function differences(
  programs: { name: string; p: Program }[],
  run: (programs: Program[]) => RealReport[] = runReal,
): {
  compared: number;
  lines: string[];
} {
  const real = run(programs.map((x) => x.p));
  const lines: string[] = [];
  let compared = 0;
  let at = 0;
  for (const { name, p } of programs) {
    const report = runFull(p);
    for (const spec of p.specs) {
      const have = real[at++]!;
      const r = report.get(spec)!;
      const ids = [...r.tests.keys()];
      const want = [...r.tests.values()].map((t) =>
        t.s === 'fail' ? `fail:${t.kind}` : t.s,
      );
      if (want.includes('fail:timeout')) continue;
      compared += want.length;
      const fileError = r.fileError !== undefined;
      if (have.fileError !== fileError || have.tests.length !== want.length) {
        lines.push(
          `${name} ${spec}: reference ${fileError ? `file error (${r.fileError})` : `${want.length} tests`}, node ${have.fileError ? 'file error' : `${have.tests.length} tests`}${have.note ? ` [${have.note}]` : ''}`,
        );
        continue;
      }
      want.forEach((w, n) => {
        if (have.tests[n] !== w)
          lines.push(
            `${name} ${spec} > ${ids[n]}: reference ${w}, node ${have.tests[n]}${have.note ? ` [${have.note}]` : ''}`,
          );
      });
    }
  }
  return { compared, lines };
}

/** The builtins of the toy language that are no part of vitest, as a module each spec file imports first. */
const globalsModule = (files: Record<string, string>) => String.raw`
const files = ${JSON.stringify(files)};
const isClass = (v) => typeof v === 'function' && /^class\b/.test(Function.prototype.toString.call(v));
const label = (v) =>
  typeof v === 'string' ? JSON.stringify(v)
  : typeof v === 'function' ? (isClass(v) ? '[class]' : '[function]')
  : v !== null && typeof v === 'object' ? ((s) => (s.startsWith('[object ') ? s : JSON.stringify(s)))(String(v))
  : String(v);
const reg = new Map();
Object.assign(globalThis, {
  __each: (t, table) => (name, fn) => {
    if (table === null || typeof table !== 'object') throw new Error('test.each needs a table');
    for (const [key, row] of Object.entries(table)) {
      String(row);
      t(String(name) + ' ' + key, () => fn(row));
    }
  },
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
`;

/**
 * Why a program is left out of the comparison with vitest, or undefined
 * when it is in. Much less is left out than for bare node: cycles,
 * `export *`, a missing export, a statement a bundler would drop, tests that
 * run interleaved and modules that do not parse are all vitest's to decide.
 * Left out: what the toy gives a meaning of its own (an injected parameter,
 * the clock, a function's source, an async function, a dynamic import that
 * does not wait, work scheduled for after the test, the toy's own list of
 * tasks) and global setup, which vitest has once per project.
 */
export function comparableWithVitest(p: Program): string | undefined {
  if (p.globalSetup.length > 0) return 'global setup';
  let why: string | undefined;
  const visit = (at: unknown): void => {
    if (why !== undefined) return;
    if (Array.isArray(at)) return at.forEach(visit);
    if (typeof at !== 'object' || at === null) return;
    const node = at as Record<string, unknown>;
    if (node['inject'] !== undefined) why = 'an injected parameter';
    if (node['async'] === true) why = 'an async function';
    if (node['t'] === 'dyn') why = 'a dynamic import';
    if (node['t'] === 'hole') why = 'an open expectation';
    if (
      node['t'] === 'ref' &&
      ['later', 'tick', 'sourceOf', 'inject', 'provide', 'tasks'].includes(
        String(node['name']),
      )
    )
      why = `the builtin ${String(node['name'])}`;
    Object.values(node).forEach(visit);
  };
  visit(p.modules);
  return why ?? left(p);
}

/**
 * Runs every spec file of every program under the installed vitest, in one
 * run of one temporary project: a directory per program, vitest's own
 * isolation between spec files, its JSON reporter for the results.
 */
export function runVitest(programs: Program[]): RealReport[] {
  // `passWithNoTests` is one setting for a whole run, so programs that have
  // it and programs that do not are run apart.
  const lenient = (p: Program) => p.config.includes('passWithNoTests');
  if (programs.some(lenient) && !programs.every(lenient)) {
    const parts = [true, false].map((want) => {
      const mine = programs.filter((p) => lenient(p) === want);
      return { mine, reports: runVitest(mine) };
    });
    const next = new Map(parts.map((part) => [part, 0]));
    return programs.flatMap((p) => {
      const part = parts.find((x) => x.mine.includes(p))!;
      const from = next.get(part)!;
      next.set(part, from + p.specs.length);
      return part.reports.slice(from, from + p.specs.length);
    });
  }
  const passWithNoTests = programs.some(lenient);
  const require = createRequire(import.meta.url);
  const vitestDir = dirname(require.resolve('vitest/package.json'));
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-vitest-')));
  try {
    symlinkSync(dirname(vitestDir), join(root, 'node_modules'));
    writeFileSync(join(root, 'package.json'), '{ "type": "module" }');
    // A reporter of our own: the built-in JSON one does not say when a
    // suite inside a file failed (a hook, or a suite with no test).
    writeFileSync(
      join(root, 'reporter.mjs'),
      String.raw`
import { writeFileSync } from 'node:fs';
export default class {
  onTestRunEnd(modules) {
    const out = modules.map((m) => ({
      path: m.moduleId,
      errors: [...m.errors(), ...[...m.children.allSuites()].flatMap((s) => s.errors())].map((e) => String(e.message)),
      tests: [...m.children.allTests()].map((t) => {
        const r = t.result();
        return { state: r.state, errors: (r.errors ?? []).map((e) => String(e.name) + ': ' + String(e.message)) };
      }),
    }));
    writeFileSync(new URL('./out.json', import.meta.url), JSON.stringify(out));
  }
}
`,
    );
    writeFileSync(
      join(root, 'vitest.config.mjs'),
      `export default { cacheDir: './.vite', test: { globals: true, include: ['**/*.spec.mjs'], allowOnly: true, passWithNoTests: ${passWithNoTests}, watch: false, reporters: ['./reporter.mjs'] } };`,
    );
    const jobs: string[] = [];
    programs.forEach((p, at) => {
      const dir = join(root, `p${at}`);
      mkdirSync(dir);
      writeFileSync(join(dir, '__globals.mjs'), globalsModule(p.files));
      writeFileSync(
        join(dir, '__pre.mjs'),
        ['./__globals.mjs', ...p.setup.map(file)]
          .map((x) => `import ${JSON.stringify(x)};`)
          .join('\n'),
      );
      for (const [path, text] of toSource(p, './__pre.mjs', 'bare')) {
        if (!path.startsWith('pkg_')) {
          writeFileSync(join(dir, path), text);
          continue;
        }
        const home = join(dir, 'node_modules', path);
        mkdirSync(home, { recursive: true });
        writeFileSync(
          join(home, 'package.json'),
          JSON.stringify({
            name: path,
            type: 'module',
            exports: './index.mjs',
          }),
        );
        writeFileSync(join(home, 'index.mjs'), text);
      }
      for (const spec of p.specs) jobs.push(join(dir, file(spec)));
    });
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith('VITEST') && key !== 'NODE_ENV',
      ),
    );
    const ran = spawnSync(
      process.execPath,
      [join(vitestDir, 'vitest.mjs'), 'run', '--root', root],
      { cwd: root, env, encoding: 'utf8', maxBuffer: 1 << 28 },
    );
    if (!existsSync(join(root, 'out.json')))
      throw new Error(`vitest wrote no report:\n${ran.stdout}\n${ran.stderr}`);
    type Json = {
      path: string;
      errors: string[];
      tests: { state: string; errors: string[] }[];
    }[];
    const json = JSON.parse(
      readFileSync(join(root, 'out.json'), 'utf8'),
    ) as Json;
    const byFile = new Map(json.map((r) => [r.path, r]));
    return jobs.map((path) => {
      const r = byFile.get(path);
      if (!r) return { fileError: true, tests: [] };
      const tests = r.tests.map((t) =>
        t.state === 'passed'
          ? 'pass'
          : t.state === 'failed'
            ? `fail:${t.errors.every((e) => e.startsWith('AssertionError')) ? 'assert' : 'error'}`
            : 'skip',
      );
      const note = [...r.errors, ...r.tests.flatMap((t) => t.errors)]
        .filter(Boolean)
        .join(' | ')
        .slice(0, 300);
      return {
        fileError: r.errors.length > 0,
        tests,
        ...(note ? { note } : {}),
      };
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * A second JavaScript engine to hold the interpreter to, when one is
 * installed: bun (JavaScriptCore, where node is V8). `ALIBI_BUN` names the
 * binary; otherwise the usual place is tried. Only the language is compared
 * this way: bun's own test runner follows other rules than vitest's (a test
 * callback's parameter is a `done` callback there, a namespace's keys are
 * sorted), so it is no oracle for the runner.
 */
export function bun(): string | undefined {
  const named = process.env['ALIBI_BUN'];
  if (named) return named;
  const usual = join(homedir(), '.bun', 'bin', 'bun');
  return existsSync(usual) ? usual : undefined;
}

export const runBun = (programs: Program[]): RealReport[] =>
  runReal(programs, bun());
