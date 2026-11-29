/**
 * The static half of the cache: splits a program into units, gives each a
 * text to hash, and resolves what each unit refers to. Nothing here runs a
 * program. Written from the prose rules, without reading the interpreter's
 * scoping code.
 */
import {
  PKG,
  written,
  writtenData,
  ALWAYS,
  unparsable,
  type Expr,
  type FnExpr,
  type Item,
  type Module,
  type Program,
  type Keep,
  type Stmt,
} from './lang';

/** Every rule that can be switched off to show the counterexample it exists for. */
export type Rules = {
  /** The closure starts from top-level statements, not only from functions that ran. */
  statementsStartClosure: boolean;
  /** A namespace object brings in every export of its module. */
  namespaceExpansion: boolean;
  /** Types and annotation comments that a compiler reads stay in the hash. */
  keepCompilerInputs: boolean;
  /** A file read at transform time is part of the unit that reads it. */
  transformInputs: boolean;
  /** A declaration is tracked by reference only if evaluating it cannot throw. */
  strictTotality: boolean;
  /** Load order is an input: the statements of a spec file's modules, in evaluation order. */
  loadOrder: boolean;
  /** In an import cycle, the order in which module bodies run is an input, statements or not. */
  cycleOrder: boolean;
  /** A by-reference declaration is hashed with its position among the statements of its module. */
  slots: boolean;
  /** A function that is referred to but not run still contributes its name and parameters. */
  shells: boolean;
  /** A patched or linked package is keyed by content, not by version. */
  packageContent: boolean;
  /** Calls of the runner's `test` and `describe`, modifiers included, are registrations, not statements. */
  registrations: boolean;
  /** The marker fires when a function is called, before its parameter defaults. */
  markerAtEntry: boolean;
  /** What ran while a module was loading counts for every test of the file. */
  loadWindowIsFileLevel: boolean;
  /** How tests that share state are grouped. */
  stateGroups: 'exposure' | 'off';
  /** A test that joins a group while running pulls the rest of the group into the run. */
  groupCompletion: boolean;
  /** The order of a group's members in the file is a dependency. */
  groupOrder: boolean;
  /** If one test of a file must run, all run. */
  wholeFile: boolean;
  /**
   * How a run of some tests leaves the others out. `tests`: each unselected
   * test is skipped and every suite's `beforeAll` and `afterAll` run as in a
   * full run. `suites`: a suite with no selected test is skipped whole, which
   * is cheaper and lets a test miss what another suite's hook set up.
   */
  partial: 'suites' | 'tests';
  /**
   * When a failed assertion may be reported again without running. `second
   * pass`: after the failure repeats in a fresh worker. `same worker`: after it
   * repeats right away. `unconfirmed`: at once. `never`.
   */
  failures: 'second pass' | 'same worker' | 'unconfirmed' | 'never';
  /** A worker that ran another spec file before this one switches the cache off. */
  canary: boolean;
  /** Tests the runner says it will run interleaved are selected together, before any of them runs. */
  batches: boolean;
  /** Tests seen with their windows open at the same moment are one group. */
  overlaps: boolean;
  /** What stands next to a test the runner marks to run with others is one of its inputs: neighbors decide who runs together. */
  batchPlace: boolean;
  /**
   * A file with a suite the tool cannot place runs as a whole: a suite whose
   * body is no `describe` registration, or two suites with one name.
   */
  opaqueSuites: boolean;
  /** In a file that carries the opt-out mark somewhere, a test that comes from no registration counts as marked. */
  looseMarks: boolean;
  /**
   * An argument of a registration that is named through a binding must be a
   * primitive constant. The runner turns a name into a string and formats
   * the rows of a table, which runs whatever function the value carries.
   */
  plainData: boolean;
  /**
   * A run of some tests of a file whose load and collection did something
   * the record does not hold (ran a function, read a file, imported a
   * module) is thrown away and the file runs in full.
   */
  fileWindowGuard: boolean;
  /**
   * A test that reads the runner's own list of tests carries the whole
   * order of statements, registrations and suite edges of its file as a
   * fact: a test added or removed anywhere changes what it sees.
   */
  reflection: boolean;
  /**
   * The order of a module's exports is part of its export set where the
   * pipeline shows it: under vite a namespace lists them as written, so
   * code that walks a namespace sees two exports change places.
   */
  exportOrder: boolean;
  /**
   * A name a module neither declares nor re-exports by name can come
   * through any of its `export *`: under vite a star hands on whatever is
   * on its source's object, a property code put there included, and the
   * first star that has the name wins. So every star of the module is on
   * the name's way, whether or not a declaration stands behind it.
   */
  starEdges: boolean;
};

export const RULES: Rules = {
  statementsStartClosure: true,
  namespaceExpansion: true,
  keepCompilerInputs: true,
  transformInputs: true,
  strictTotality: true,
  loadOrder: true,
  cycleOrder: true,
  slots: true,
  shells: true,
  packageContent: true,
  registrations: true,
  markerAtEntry: true,
  loadWindowIsFileLevel: true,
  stateGroups: 'exposure',
  groupCompletion: true,
  groupOrder: true,
  wholeFile: false,
  partial: 'tests',
  failures: 'second pass',
  canary: true,
  batches: true,
  overlaps: true,
  batchPlace: true,
  opaqueSuites: true,
  looseMarks: true,
  plainData: true,
  fileWindowGuard: true,
  reflection: true,
  exportOrder: true,
  starEdges: true,
};

export type Unit = {
  id: string;
  text: string;
  deps: string[];
  expands: string[];
};

type Info = {
  path: string;
  module: Module;
  tops: Map<string, Item & { t: 'decl' | 'func' | 'class' }>;
  imports: Map<string, Item & { t: 'import' | 'importNs' }>;
  index: Map<string, number>;
  load: Unit;
  /** What the arguments of every registration of the file refer to: the names and tables the runner is given. */
  regs: Unit;
  loadText: string[];
  order: string[];
  /** The same order with the start and end of every suite marked, and the header of every suite, also of one with nothing in it. */
  sequence: string[];
};

type Ctx = { m: Info; unit: Unit; scopes: Set<string>[]; path: string };

const KNOWN_GLOBALS = new Set([
  'test',
  'describe',
  'beforeAll',
  'afterAll',
  'beforeEach',
  'afterEach',
  'expect',
  'boom',
  'readFile',
  'exists',
  'readDir',
  'keys',
  'arity',
  'sourceOf',
  'reg',
  'inject',
  'provide',
  'tick',
  'later',
  'tasks',
  'shape',
]);

export const testName = (path: string[]) => path.join(' > ');

/** An import statement that makes its target load. `import type` does not. */
const loads = (i: Item): i is Item & { from: string } =>
  'from' in i && !(i.t === 'import' && i.typeOnly === true);

type Tokens = (string | Tokens)[];

/** The expression names something outside itself. */
const refers = (e: Expr): boolean =>
  e.t === 'ref' ||
  (e.t === 'obj' && e.props.some((p) => refers(p.value))) ||
  ((e.t === 'add' || e.t === 'cond') &&
    Object.values(e).some((x) => typeof x === 'object' && refers(x as Expr)));

/** Every node of a module's syntax tree, whatever it is nested in. */
function eachNode(
  at: unknown,
  visit: (node: Record<string, unknown>) => void,
): void {
  if (Array.isArray(at)) return at.forEach((x) => eachNode(x, visit));
  if (typeof at !== 'object' || at === null) return;
  visit(at as Record<string, unknown>);
  Object.values(at).forEach((x) => eachNode(x, visit));
}

export class Tree {
  readonly units = new Map<string, Unit>();
  /** The unit of every function node that has one. */
  readonly fnUnit = new Map<FnExpr, string>();
  /** The unit of every callback handed to a `test` registration. */
  readonly regTest = new Map<FnExpr, string>();
  /** The key of every binding declared directly in a `describe` body. */
  readonly suiteLocal = new Map<Stmt, string>();
  /** Registration callbacks marked to run every time. */
  readonly always = new Set<string>();
  /** The callback of every `describe` registration: the suite bodies the tool knows from the source. */
  readonly suiteBody = new Set<FnExpr>();
  private readonly marks = new Map<string, boolean>();
  private readonly mods = new Map<string, Info>();
  private readonly reach = new Map<string, Set<string>>();
  /** How the texts that get hashed are written: nested functions as a caller sees them, compiler inputs as the rule says. */
  private readonly keep: Keep;

  constructor(
    readonly p: Program,
    readonly rules: Rules = RULES,
  ) {
    this.keep = { bodies: false, compilerInputs: rules.keepCompilerInputs };
    for (const m of Object.values(p.modules)) if (!unparsable(m)) this.index(m);
    for (const info of this.mods.values()) this.split(info);
  }

  private index(m: Module) {
    const info: Info = {
      path: m.path,
      module: m,
      tops: new Map(),
      imports: new Map(),
      index: new Map(),
      load: { id: `load:${m.path}`, text: '', deps: [], expands: [] },
      regs: { id: `regs:${m.path}`, text: '', deps: [], expands: [] },
      loadText: [],
      order: [],
      sequence: [],
    };
    m.items.forEach((i, n) => {
      if (i.t === 'decl' || i.t === 'func' || i.t === 'class') {
        info.tops.set(i.name, i);
        info.index.set(i.name, n);
      }
      if ((i.t === 'import' && !i.typeOnly) || i.t === 'importNs')
        info.imports.set(i.local, i);
    });
    this.mods.set(m.path, info);
  }

  /** A function's own text: its parameters with their defaults and its body, nested functions as a caller sees them. */
  private fnText(f: FnExpr): string {
    return written(f, this.keep);
  }

  /** An item's text. For a function declaration that is its shell: the function is nested in the item. */
  private itemText(i: Item): string {
    return written(i, this.keep);
  }

  private add(unit: Unit): Unit {
    let id = unit.id;
    for (let n = 1; this.units.has(id); n++) id = `${unit.id}~${n}`;
    unit.id = id;
    this.units.set(id, unit);
    return unit;
  }

  private macros(e: Expr | Stmt[], out: string[] = []): string[] {
    const walk = (x: Expr) => {
      switch (x.t) {
        case 'macro':
          out.push(x.file);
          break;
        case 'get':
          walk(x.of);
          break;
        case 'idx':
          walk(x.of);
          walk(x.key);
          break;
        case 'call':
          walk(x.fn);
          x.args.forEach(walk);
          break;
        case 'obj':
          x.props.forEach((p) => walk(p.value));
          break;
        case 'set':
          walk(x.to);
          walk(x.value);
          break;
        case 'add':
          walk(x.a);
          walk(x.b);
          break;
        case 'cond':
          walk(x.c);
          walk(x.a);
          walk(x.b);
          break;
        case 'dyn':
          walk(x.spec);
          break;
        case 'new':
          walk(x.cls);
          x.args.forEach(walk);
          break;
        default:
          break;
      }
    };
    const block = (body: Stmt[]) => {
      for (const s of body) {
        if (s.t === 'expr' || s.t === 'ret') walk(s.e);
        else if (s.t === 'local') walk(s.init);
        else if (s.t === 'if') {
          walk(s.c);
          block(s.then);
          block(s.else);
        }
      }
    };
    if (Array.isArray(e)) block(e);
    else walk(e);
    return out;
  }

  /** The content of every file the unit's own text reads at transform time. */
  private inputs(files: string[]): string {
    if (!this.rules.transformInputs) return '';
    return files
      .map((f) => {
        const content = this.p.files[f];
        return ` «${JSON.stringify(f)}${content === undefined ? ' absent' : `=${JSON.stringify(content)}`}»`;
      })
      .join('');
  }

  private cyclic(from: string, to: string): boolean {
    const reachOf = (start: string): Set<string> => {
      const have = this.reach.get(start);
      if (have) return have;
      const seen = new Set<string>();
      const todo = [start];
      while (todo.length) {
        const at = todo.pop()!;
        for (const i of this.mods.get(at)?.module.items ?? []) {
          if (loads(i) && !seen.has(i.from)) {
            seen.add(i.from);
            todo.push(i.from);
          }
        }
      }
      this.reach.set(start, seen);
      return seen;
    };
    return reachOf(to).has(from);
  }

  private total(e: Expr, m: Info, at: number): boolean {
    const strict = this.rules.strictTotality;
    switch (e.t) {
      case 'num':
      case 'str':
      case 'undef':
      case 'fn':
        return true;
      case 'macro':
        return e.file in this.p.files;
      case 'obj':
        return e.props.every((p) => this.total(p.value, m, at));
      case 'add':
        return (
          this.total(e.a, m, at) &&
          this.total(e.b, m, at) &&
          (!strict || this.primitive(e, m))
        );
      case 'cond':
        return (
          this.total(e.c, m, at) &&
          this.total(e.a, m, at) &&
          this.total(e.b, m, at)
        );
      case 'ref': {
        if (!strict) return true;
        const top = m.tops.get(e.name);
        if (top) return top.t === 'func' || m.index.get(e.name)! < at;
        const via = m.imports.get(e.name);
        if (via) return !this.cyclic(m.path, via.from);
        return KNOWN_GLOBALS.has(e.name);
      }
      case 'get': {
        if (!strict) return this.total(e.of, m, at);
        const via =
          e.of.t === 'ref' && !m.tops.has(e.of.name)
            ? m.imports.get(e.of.name)
            : undefined;
        return via?.t === 'importNs' && !this.cyclic(m.path, via.from);
      }
      default:
        return false;
    }
  }

  /** The declaration an exported name of a module ends at, when every way to it ends at the same one. */
  private declared(
    path: string,
    name: string,
    seen = new Set<string>(),
  ): { m: Info; item: Item & { t: 'decl' | 'func' | 'class' } } | undefined {
    if (seen.has(`${path}#${name}`)) return undefined;
    seen.add(`${path}#${name}`);
    const m = this.mods.get(path);
    if (!m) return undefined;
    for (const i of m.module.items) {
      if (
        (i.t === 'decl' || i.t === 'func' || i.t === 'class') &&
        i.exported &&
        i.name === name
      )
        return { m, item: i };
      if (i.t === 'reexport' && i.exported === name)
        return this.declared(i.from, i.imported, seen);
    }
    const found = m.module.items.flatMap((i) => {
      if (i.t !== 'exportAll') return [];
      const hit = this.declared(i.from, name, new Set(seen));
      return hit ? [hit] : [];
    });
    return new Set(found.map((f) => f.item)).size === 1 ? found[0] : undefined;
  }

  /**
   * The value is a primitive by syntax: a literal, a sum or a conditional of
   * primitives, or a `const` whose initializer is one, followed through
   * imports. A primitive cannot be changed after it is made and carries no
   * function, so turning it into a string or adding to it runs no code of
   * the program and cannot throw. An object held in a binding is never one:
   * whatever its initializer says, a later statement may have given it a
   * `toString`, and an object whose `toString` is no function throws.
   */
  private primitive(e: Expr, m: Info, open = new Set<string>()): boolean {
    switch (e.t) {
      case 'num':
      case 'str':
      case 'undef':
      case 'macro':
        return true;
      case 'add':
        return this.primitive(e.a, m, open) && this.primitive(e.b, m, open);
      case 'cond':
        return (
          this.primitive(e.c, m, open) &&
          this.primitive(e.a, m, open) &&
          this.primitive(e.b, m, open)
        );
      case 'ref': {
        const top = m.tops.get(e.name);
        const via = top ? undefined : m.imports.get(e.name);
        const hit = top
          ? { m, item: top }
          : via?.t === 'import'
            ? this.declared(via.from, via.imported)
            : undefined;
        if (hit?.item.t !== 'decl' || hit.item.kind !== 'const') return false;
        const key = `${hit.m.path}#${hit.item.name}`;
        if (open.has(key)) return false;
        open.add(key);
        const is = this.primitive(hit.item.init, hit.m, open);
        open.delete(key);
        return is;
      }
      default:
        return false;
    }
  }

  /** Some code of the module assigns to the name. A class or a function declaration can be given another value. */
  private assigned(m: Info, name: string): boolean {
    let found = false;
    eachNode(m.module, (node) => {
      const to = node['to'] as Expr | undefined;
      if (node['t'] === 'set' && to?.t === 'ref' && to.name === name)
        found = true;
    });
    return found;
  }

  /**
   * The name is certain to hold a class: a class declared earlier in this
   * module, or imported from a module that has finished loading, and never
   * assigned to.
   */
  private classRef(name: string, m: Info, at: number): boolean {
    const top = m.tops.get(name);
    if (top)
      return (
        top.t === 'class' && m.index.get(name)! < at && !this.assigned(m, name)
      );
    const via = m.imports.get(name);
    if (via?.t !== 'import' || this.cyclic(m.path, via.from)) return false;
    const hit = this.declared(via.from, via.imported);
    return hit?.item.t === 'class' && !this.assigned(hit.m, hit.item.name);
  }

  /**
   * An argument of a registration call that cannot run code: a primitive
   * (named through `const` bindings or not), or an object written in place
   * whose values are such. The runner turns a name into a string and formats
   * the rows of a table, so an object that anything else can reach could
   * have been given a function to run there.
   */
  private plain(e: Expr, c: Ctx, at: number): boolean {
    switch (e.t) {
      case 'num':
      case 'str':
      case 'undef':
        return true;
      case 'obj':
        return e.props.every((p) => this.plain(p.value, c, at));
      case 'add':
        return (
          this.plain(e.a, c, at) &&
          this.plain(e.b, c, at) &&
          (!this.rules.plainData || this.primitive(e, c.m))
        );
      case 'ref':
        return (
          !c.scopes.some((s) => s.has(e.name)) &&
          this.total(e, c.m, at) &&
          (!this.rules.plainData || this.primitive(e, c.m))
        );
      default:
        return false;
    }
  }

  /**
   * A call whose callee is the runner's `test` or `describe`, or anything
   * reached from them by property access and calls (`test.only`,
   * `test.each(table)`), with a function as its last argument and no other
   * argument that can run code. The tool never reads what a modifier means.
   */
  private registration(
    e: Expr,
    c: Ctx,
    at: number,
  ):
    | { kind: 'test' | 'describe'; header: string; cb: FnExpr; args: Expr[] }
    | undefined {
    if (!this.rules.registrations || !this.p.specs.includes(c.m.path))
      return undefined;
    if (e.t !== 'call' || e.args.length !== 2) return undefined;
    const [label, cb] = e.args;
    if (!label || cb?.t !== 'fn') return undefined;
    const args = [label];
    let root = e.fn;
    while (root.t === 'get' || root.t === 'call') {
      if (root.t === 'call') args.push(...root.args);
      root = root.t === 'call' ? root.fn : root.of;
    }
    if (root.t !== 'ref') return undefined;
    const name = root.name;
    if (name !== 'test' && name !== 'describe') return undefined;
    if (
      c.scopes.some((s) => s.has(name)) ||
      c.m.tops.has(name) ||
      c.m.imports.has(name)
    )
      return undefined;
    if (!args.every((a) => this.plain(a, c, at))) return undefined;
    const defaults = cb.params.flatMap((p) =>
      p.def ? this.macros(p.def) : [],
    );
    const params =
      name === 'describe' && cb.params.length
        ? ` (${written(cb.params, this.keep, false)})${this.inputs(defaults)}`
        : '';
    const placed = args.some((a) => refers(a))
      ? ` @${c.m.loadText.length}`
      : '';
    const header = `${written(e.fn, this.keep, false)}(${written(label, this.keep, false)})${params}${placed}`;
    return { kind: name, header, cb, args };
  }

  private split(m: Info) {
    const base: Ctx = { m, unit: m.load, scopes: [], path: `${m.path}#` };
    const suiteScope = (
      body: Stmt[] | Item[],
      c: Ctx,
      suite: string[],
      always: boolean,
      order: Tokens,
    ) => {
      const bodies: (() => void)[] = [];
      for (const s of body) {
        const e = s.t === 'expr' || s.t === 'stmt' ? s.e : undefined;
        const at =
          suite.length === 0 && 'uid' in s
            ? m.module.items.indexOf(s)
            : Number.POSITIVE_INFINITY;
        const reg = e ? this.registration(e, c, at) : undefined;
        const dropped =
          'pure' in s && s.pure === true ? '/* @__PURE__ */ ' : '';
        const marked =
          always || ((s.t === 'expr' || s.t === 'stmt') && s.always === true);
        const header = reg
          ? `${marked ? ALWAYS : ''}${dropped}${reg.header}`
          : '';
        if (reg?.kind === 'test') {
          const unit = this.fn(reg.cb, c, `test ${header}`);
          for (const a of reg.args) {
            this.expr(a, { ...c, unit });
            this.expr(a, { ...c, unit: m.regs });
          }
          this.regTest.set(reg.cb, unit.id);
          if (marked) this.always.add(unit.id);
          order.push(`t:${unit.id}`);
        } else if (reg) {
          const inner = [...suite, header];
          this.suiteBody.add(reg.cb);
          const scope = new Set([
            ...reg.cb.params.flatMap((p) => p.pattern ?? [p.name]),
            ...reg.cb.body.flatMap((x) => (x.t === 'local' ? [x.name] : [])),
          ]);
          for (const p of reg.cb.params) {
            if (p.def) this.expr(p.def, c);
            if (p.inject !== undefined && this.rules.keepCompilerInputs)
              this.topRef(p.inject, c);
          }
          for (const x of reg.cb.body) {
            if (x.t === 'local')
              this.suiteLocal.set(
                x,
                `suite:${m.path}#${testName(inner)}#${x.name}`,
              );
          }
          for (const a of reg.args) {
            this.expr(a, c);
            this.expr(a, { ...c, unit: m.regs });
          }
          const within: Tokens = [`d:${header}`];
          order.push(within);
          const ctx = {
            ...c,
            scopes: [...c.scopes, scope],
            path: `${m.path}#${testName(inner)}$`,
          };
          bodies.push(() =>
            suiteScope(reg.cb.body, ctx, inner, marked, within),
          );
        } else if (
          s.t === 'expr' ||
          s.t === 'local' ||
          s.t === 'ret' ||
          s.t === 'if' ||
          s.t === 'await'
        ) {
          m.loadText.push(
            `${testName(suite)}: ${written(s, this.keep, false)}${this.inputs(this.macros([s]))}`,
          );
          order.push('s');
          this.stmt(s, c);
        } else {
          this.item(s, m, c, order);
        }
      }
      for (const run of bodies) run();
    };
    const order: Tokens = [];
    suiteScope(m.module.items, base, [], m.module.always === true, order);
    const marked = (tokens: Tokens): string[] =>
      tokens.flatMap((t) =>
        typeof t === 'string' ? [t] : ['(', ...marked(t), ')'],
      );
    m.sequence = marked(order);
    m.order = m.sequence.filter(
      (t) => t !== '(' && t !== ')' && !t.startsWith('d:'),
    );
    this.units.set(m.load.id, m.load);
  }

  private item(i: Item, m: Info, base: Ctx, order: Tokens) {
    const at = m.module.items.indexOf(i);
    const text = this.itemText(i);
    switch (i.t) {
      case 'import':
        this.add({
          id: `imp:${m.path}#${i.local}`,
          text,
          deps: this.chain(i.from, i.imported),
          expands: [],
        });
        return;
      case 'importNs':
      case 'importFx':
        if (i.t === 'importNs')
          this.add({
            id: `imp:${m.path}#${i.local}`,
            text,
            deps: [],
            expands: [],
          });
        return;
      case 'exportAll': {
        const nth = m.module.items
          .filter((x) => x.t === 'exportAll')
          .indexOf(i);
        this.add({
          id: `xall:${m.path}#${i.from}`,
          text: `${text} #${nth}`,
          deps: [],
          expands: [],
        });
        return;
      }
      case 'reexport':
        this.add({
          id: `rex:${m.path}#${i.exported}`,
          text,
          deps: this.chain(i.from, i.imported),
          expands: [],
        });
        return;
      case 'func': {
        const unit = this.add({
          id: `decl:${m.path}#${i.name}`,
          text: this.rules.shells ? text : '',
          deps: [],
          expands: [],
        });
        this.fn(i.fn, { ...base, unit }, i.name);
        return;
      }
      case 'decl': {
        const total = this.total(i.init, m, at);
        const slot = total && this.rules.slots ? ` @${m.loadText.length}` : '';
        const unit = this.add({
          id: `decl:${m.path}#${i.name}`,
          text: `${text}${slot}${this.inputs(this.macros(i.init))}`,
          deps: [],
          expands: [],
        });
        this.expr(i.init, { ...base, unit }, i.name);
        if (!total) {
          m.loadText.push(unit.text);
          order.push('s');
          m.load.deps.push(unit.id);
        }
        return;
      }
      case 'stmt':
        m.loadText.push(`${text}${this.inputs(this.macros(i.e))}`);
        order.push('s');
        this.expr(i.e, base);
        return;
      case 'class': {
        const total =
          !i.decorated &&
          i.statics.every((x) => this.total(x.value, m, at)) &&
          (i.base === undefined ||
            (this.total({ t: 'ref', name: i.base }, m, at) &&
              (!this.rules.strictTotality || this.classRef(i.base, m, at))));
        const slot = total && this.rules.slots ? ` @${m.loadText.length}` : '';
        const files = [...i.fields, ...i.statics].flatMap((x) =>
          this.macros(x.value),
        );
        const unit = this.add({
          id: `decl:${m.path}#${i.name}`,
          text: `${text}${slot}${this.inputs(files)}`,
          deps: [],
          expands: [],
        });
        const shell = { ...base, unit };
        if (i.base !== undefined) this.topRef(i.base, shell);
        for (const x of [...i.statics, ...i.fields])
          this.expr(x.value, shell, `${i.name}.${x.key}`);
        for (const x of i.methods) this.fn(x.fn, shell, `${i.name}.${x.key}`);
        if (i.ctor) this.fn(i.ctor, shell, `${i.name}.constructor`);
        if (!total) {
          m.loadText.push(unit.text);
          order.push('s');
          m.load.deps.push(unit.id);
        }
        return;
      }
    }
  }

  private fn(f: FnExpr, c: Ctx, name: string): Unit {
    const files = [
      ...this.macros(f.body),
      ...f.params.flatMap((p) => (p.def ? this.macros(p.def) : [])),
    ];
    const unit = this.add({
      id: `fn:${c.path}${name}`,
      text: '',
      deps: [],
      expands: [],
    });
    this.fnUnit.set(f, unit.id);
    const inner: Ctx = {
      m: c.m,
      unit,
      scopes: [
        ...c.scopes,
        new Set(f.params.flatMap((p) => p.pattern ?? [p.name])),
      ],
      path: `${unit.id.slice(3)}/`,
    };
    for (const p of f.params) {
      if (p.def) this.expr(p.def, inner);
      if (p.inject !== undefined && this.rules.keepCompilerInputs) {
        this.topRef(p.inject, { ...c, unit, scopes: [] });
        // The injected binding is read, and a pattern applied to it can
        // throw, before any marker fires: the unit that holds this
        // function's shape depends on it too.
        this.topRef(p.inject, { ...c, scopes: [] });
      }
    }
    this.block(f.body, inner);
    unit.text = `${this.fnText(f)}${this.inputs(files)}`;
    return unit;
  }

  private block(body: Stmt[], c: Ctx) {
    const scope = new Set(
      body.flatMap((s) => (s.t === 'local' ? [s.name] : [])),
    );
    const inner = { ...c, scopes: [...c.scopes, scope] };
    for (const s of body) this.stmt(s, inner);
  }

  private stmt(s: Stmt, c: Ctx) {
    if (s.t === 'expr' || s.t === 'ret') this.expr(s.e, c);
    else if (s.t === 'local') this.expr(s.init, c, s.name);
    else if (s.t === 'if') {
      this.expr(s.c, c);
      this.block(s.then, c);
      this.block(s.else, c);
    }
  }

  private expr(e: Expr, c: Ctx, hint?: string) {
    switch (e.t) {
      case 'ref':
        if (!c.scopes.some((s) => s.has(e.name))) this.topRef(e.name, c);
        return;
      case 'get': {
        const of = e.of;
        if (
          of.t === 'ref' &&
          !c.scopes.some((s) => s.has(of.name)) &&
          !c.m.tops.has(of.name)
        ) {
          const via = c.m.imports.get(of.name);
          if (via?.t === 'importNs') {
            c.unit.deps.push(
              `imp:${c.m.path}#${of.name}`,
              ...this.chain(via.from, e.prop),
            );
            return;
          }
        }
        this.expr(of, c);
        return;
      }
      case 'idx':
        this.expr(e.of, c);
        this.expr(e.key, c);
        return;
      case 'call':
        this.expr(e.fn, c);
        e.args.forEach((a) => this.expr(a, c));
        return;
      case 'obj':
        e.props.forEach((p) =>
          this.expr(
            p.value,
            c,
            hint === undefined ? p.key : `${hint}.${p.key}`,
          ),
        );
        return;
      case 'fn':
        this.fn(e, c, e.name ?? hint ?? 'λ');
        return;
      case 'set':
        this.expr(e.to, c);
        this.expr(e.value, c);
        return;
      case 'add':
        this.expr(e.a, c);
        this.expr(e.b, c);
        return;
      case 'cond':
        this.expr(e.c, c);
        this.expr(e.a, c);
        this.expr(e.b, c);
        return;
      case 'dyn':
        if (e.spec.t === 'str') c.unit.expands.push(e.spec.v);
        this.expr(e.spec, c);
        return;
      case 'new':
        this.expr(e.cls, c);
        e.args.forEach((a) => this.expr(a, c));
        return;
      default:
        return;
    }
  }

  private topRef(name: string, c: Ctx) {
    if (c.m.tops.has(name)) c.unit.deps.push(`decl:${c.m.path}#${name}`);
    else {
      const via = c.m.imports.get(name);
      if (!via) return;
      c.unit.deps.push(`imp:${c.m.path}#${name}`);
      if (via.t === 'importNs') c.unit.expands.push(via.from);
    }
  }

  /** The units a name passes through on its way to the declaration it resolves to. */
  private chain(
    path: string,
    name: string,
    seen = new Set<string>(),
  ): string[] {
    if (seen.has(`${path}#${name}`) || path.startsWith(PKG)) return [];
    seen.add(`${path}#${name}`);
    const m = this.p.modules[path];
    if (!m || unparsable(m)) return [];
    for (const i of m.items) {
      if (
        (i.t === 'decl' || i.t === 'func' || i.t === 'class') &&
        i.exported &&
        i.name === name
      )
        return [`decl:${path}#${name}`];
      if (i.t === 'reexport' && i.exported === name)
        return [`rex:${path}#${name}`, ...this.chain(i.from, i.imported, seen)];
    }
    const found: string[] = [];
    for (const i of m.items) {
      if (i.t !== 'exportAll') continue;
      const via = this.chain(i.from, name, new Set(seen));
      if (via.length || this.rules.starEdges)
        found.push(`xall:${path}#${i.from}`, ...via);
    }
    return found;
  }

  exportNames(path: string, seen = new Set<string>()): string[] {
    if (seen.has(path)) return [];
    seen.add(path);
    if (path.startsWith(PKG))
      return Object.keys(
        this.p.packages[path.slice(PKG.length)]?.exports ?? {},
      ).sort();
    const m = this.p.modules[path];
    if (!m || unparsable(m)) return [];
    const own: string[] = [];
    const starred: string[] = [];
    for (const i of m.items) {
      if ((i.t === 'decl' || i.t === 'func' || i.t === 'class') && i.exported)
        own.push(i.name);
      if (i.t === 'reexport') own.push(i.exported);
      if (i.t === 'exportAll') starred.push(...this.exportNames(i.from, seen));
    }
    const names = [...new Set([...own, ...starred])];
    const ordered = this.rules.exportOrder && this.p.platform !== 'bundled';
    return ordered ? names : names.sort();
  }

  /**
   * What loading these roots evaluates, in evaluation order: the statements of
   * every module reached, and every package on its first load. Also returns
   * the modules reached.
   */
  loadProgram(roots: string[]): { text: string; modules: string[] } {
    const seen = new Set<string>();
    const out: string[] = [];
    const modules: string[] = [];
    /** One entry of the load program: what it is, where, and its text, kept apart. */
    const line = (...parts: string[]) => {
      out.push(JSON.stringify(parts));
    };
    const visit = (path: string) => {
      if (seen.has(path)) return;
      seen.add(path);
      if (path.startsWith(PKG)) {
        const pkg = this.p.packages[path.slice(PKG.length)];
        if (!pkg) return line('missing', path);
        for (const dep of pkg.deps) visit(PKG + dep);
        const content =
          pkg.patched && this.rules.packageContent
            ? [writtenData(pkg.exports)]
            : [];
        return line('package', path, pkg.version, ...content);
      }
      const m = this.mods.get(path);
      if (!m)
        return line(this.p.modules[path] ? 'does not parse' : 'missing', path);
      modules.push(path);
      for (const i of m.module.items) if (loads(i)) visit(i.from);
      if (this.rules.cycleOrder && this.cyclic(path, path))
        line('body, in a cycle', path);
      for (const text of m.loadText) line('statement', path, text);
    };
    roots.forEach(visit);
    return {
      text: (this.rules.loadOrder ? out : [...out].sort()).join('\n'),
      modules,
    };
  }

  /** Every unit reachable from these functions, statements and namespaces, with its text. */
  closure(
    fns: Iterable<string>,
    expands: Iterable<string>,
    loadModules: Iterable<string>,
  ): Map<string, string> {
    const out = new Map<string, string>();
    const units = [...fns];
    const spaces = [...expands];
    const seenLoads = new Set<string>();
    if (this.rules.statementsStartClosure)
      for (const m of loadModules) units.push(`load:${m}`);
    while (units.length || spaces.length) {
      const id = units.pop();
      if (id !== undefined) {
        if (out.has(id) || seenLoads.has(id)) continue;
        const u = this.units.get(id);
        if (id.startsWith('load:')) seenLoads.add(id);
        else out.set(id, u ? u.text : 'missing');
        if (u) {
          units.push(...u.deps);
          spaces.push(...u.expands);
        }
        continue;
      }
      const space = spaces.pop()!;
      if (!this.rules.namespaceExpansion || out.has(`exports:${space}`))
        continue;
      const names = this.exportNames(space);
      out.set(`exports:${space}`, names.join(','));
      for (const n of names) units.push(...this.chain(space, n));
      // A namespace read as a whole also shows what code put on the objects
      // its stars lead to: every star on the way is a dependency. `*` is no
      // name of any module, so its way is exactly those stars.
      if (this.rules.starEdges) units.push(...this.chain(space, '*'));
    }
    return out;
  }

  /** The spec file carries the mark that opts all of it out of the cache. */
  alwaysFile(spec: string): boolean {
    return this.p.modules[spec]?.always === true;
  }

  /**
   * Some module the spec file loads, through `import()` too, carries the
   * opt-out mark somewhere. A test the tool cannot tie to a registration may
   * be the one the mark was written for.
   */
  marked(spec: string, dynRoots: Iterable<string> = []): boolean {
    const roots = [...this.p.setup, spec, ...[...dynRoots].sort()];
    const key = roots.join('\n');
    const have = this.marks.get(key);
    if (have !== undefined) return have;
    let found = false;
    for (const m of this.loadProgram(roots).modules)
      eachNode(this.p.modules[m], (node) => {
        if (node['always'] === true) found = true;
      });
    this.marks.set(key, found);
    return found;
  }

  /** Every statement, registration and suite edge of a spec file, in order. */
  sequenceOf(spec: string): string {
    return (this.mods.get(spec)?.sequence ?? []).join(' ');
  }

  /**
   * Everything code can learn by reading the runner's list of the file's
   * tests: which registrations there are and in what order, and the values
   * their names and tables are made of.
   */
  reflected(spec: string): string {
    const regs = this.mods.get(spec)?.regs;
    const made = regs
      ? [...this.closure(regs.deps, regs.expands, [])].sort()
      : [];
    return JSON.stringify([this.sequenceOf(spec), made]);
  }

  /** What stands right before and right after a registration in its file: a test, a statement, or the edge of a suite. */
  neighbors(spec: string, callback: string): string {
    const sequence = this.mods.get(spec)?.sequence ?? [];
    const at = sequence.indexOf(`t:${callback}`);
    return at < 0
      ? 'missing'
      : `${sequence[at - 1] ?? '^'} | ${sequence[at + 1] ?? '$'}`;
  }

  /** The callbacks of the `test` registrations of a spec file, in file order. */
  registered(spec: string): string[] {
    return (this.mods.get(spec)?.order ?? [])
      .filter((t) => t.startsWith('t:'))
      .map((t) => t.slice(2));
  }

  /** The header of every `describe` registration of a spec file, in file order and with its nesting, also of a suite with nothing in it. */
  suitesOf(spec: string): string[] {
    return (this.mods.get(spec)?.sequence ?? []).filter(
      (t) => t.startsWith('d:') || t === '(' || t === ')',
    );
  }

  /** The order of these registrations among each other and among the statements of the file. */
  orderOf(
    spec: string,
    callbacks: Iterable<string>,
    statements = true,
  ): string {
    const keep = new Set([...callbacks].map((t) => `t:${t}`));
    return (this.mods.get(spec)?.order ?? [])
      .filter((t) => (t === 's' ? statements : keep.has(t)))
      .join(' ');
  }

  /**
   * What every record is valid for: the configuration and everything global
   * setup loads, an `import()` of a written path included.
   */
  envKey(): string {
    const roots = [...this.p.globalSetup];
    let loaded = this.loadProgram(roots);
    for (;;) {
      const more = new Set<string>();
      for (const m of loaded.modules)
        eachNode(this.p.modules[m], (node) => {
          const spec = node['spec'] as Expr | undefined;
          if (
            node['t'] === 'dyn' &&
            spec?.t === 'str' &&
            !roots.includes(spec.v)
          )
            more.add(spec.v);
        });
      if (more.size === 0) break;
      roots.push(...more);
      loaded = this.loadProgram(roots);
    }
    const { modules, text } = loaded;
    const full: Keep = { bodies: true, compilerInputs: true };
    const source = modules.map((m) => written(this.p.modules[m]!.items, full));
    const inputs: string[] = [];
    for (const m of modules)
      eachNode(this.p.modules[m], (node) => {
        if (node['t'] === 'macro') inputs.push(String(node['file']));
      });
    return JSON.stringify([
      this.p.config,
      this.p.platform ?? 'vitest',
      this.p.globalSetup,
      source,
      text,
      this.inputs(inputs),
    ]);
  }

  fsNow(kind: 'file' | 'dir' | 'exists', path: string): string {
    if (kind === 'dir') {
      const prefix = path.endsWith('/') ? path : `${path}/`;
      return Object.keys(this.p.files)
        .filter(
          (f) => f.startsWith(prefix) && !f.slice(prefix.length).includes('/'),
        )
        .sort()
        .map((f) => JSON.stringify(f))
        .join(',');
    }
    const content = this.p.files[path];
    if (kind === 'exists') return String(content !== undefined);
    return content === undefined ? 'absent' : `=${content}`;
  }

  /** Every unit of the project with its text, and the statements of every module. */
  all(): Map<string, string> {
    const out = new Map<string, string>();
    for (const [id, u] of this.units)
      if (!id.startsWith('load:') && !id.startsWith('regs:'))
        out.set(id, u.text);
    for (const m of this.mods.values())
      out.set(`statements:${m.path}`, m.loadText.join('\n'));
    for (const m of Object.values(this.p.modules))
      if (unparsable(m)) out.set(`statements:${m.path}`, 'does not parse');
    return out;
  }

  /** One key for the whole project: changes only when some unit, statement, file read at transform time or package does. */
  projectKey(): string {
    return JSON.stringify([
      [...this.all()].sort(),
      writtenData(Object.entries(this.p.packages).sort()),
      this.envKey(),
    ]);
  }
}
