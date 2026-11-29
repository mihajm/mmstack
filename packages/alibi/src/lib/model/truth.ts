/**
 * The reference interpreter and test runner. A full run of a program through
 * this file is the truth every cache rule is judged against. It knows nothing
 * of units, hashes or records; the only seam is the probe, which stands for
 * the instrumentation a real recorder can install.
 */
import {
  PKG,
  showFn,
  unparsable,
  type Expr,
  type FnExpr,
  type Item,
  type Module,
  type Program,
  type Stmt,
} from './lang';

export type Value =
  | number
  | string
  | undefined
  | Obj
  | Closure
  | Builtin
  | Ns
  | Cls;
type Obj = {
  k: 'obj';
  props: Map<string, Value>;
  hole?: number;
  cls?: Cls;
  /** An object the runner hands out (a test's context, what `expect` returns): it has members the toy does not. */
  runner?: true;
};
type Cls = {
  k: 'cls';
  item: Item & { t: 'class' };
  env: Env;
  statics: Map<string, Value>;
  /** The class it extends, fixed when the class is defined. */
  base?: Cls;
  /** Its methods as functions, each made once. */
  made?: Map<string, Closure>;
};
const THIS = '#this';
/** `method`: a class method or constructor, which takes `this` from the call. Any other function is an arrow and keeps the `this` around it. */
type Closure = {
  k: 'fn';
  node: FnExpr;
  env: Env;
  method?: true;
  /**
   * A function with a `this` of its own: a function declaration or a
   * function expression written with a name. Called through an object it
   * gets that object, called bare it gets undefined, and `new` can make an
   * object with it. Any other function expression is an arrow.
   */
  own?: true;
  /** A function expression written with a name: the name is a constant of its own inside the body. */
  named?: true;
  /** A function is an object: properties can be put on it. */
  props?: Map<string, Value>;
};
type Builtin = {
  k: 'builtin';
  name: string;
  call: (args: Value[]) => Value;
  props?: Record<string, Value>;
};
type Ns = { k: 'ns'; mod: string };

type Cell = { v: Value; ready: boolean; writable: boolean; top?: Binding };
const local = (site: Stmt, suite: boolean): Binding => ({ local: site, suite });
type Env = { vars: Map<string, Cell>; parent?: Env; inst?: Instance };
type Instance = {
  path: string;
  state: 'loading' | 'done' | 'failed';
  error?: Thrown;
  env: Env;
  module?: Module;
  imports: Map<string, Item>;
  /** The modules this one has finished importing. Under vite an import cannot be read before that. */
  linked: Set<string>;
};

/** A top-level binding of a module, or a binding declared by a statement inside a function. */
export type Binding =
  | { mod: string; name: string }
  | { local: Stmt; suite: boolean };
export type Mode = 'run' | 'skip' | 'only' | 'fails';
export type Collected = {
  ordinal: number;
  path: string[];
  fn: FnExpr | undefined;
  mode: Mode;
  /** Decided by the runner once collection is over: this test will not run. */
  skipped: boolean;
  /** Decided by the runner once collection is over: the tests it will run interleaved with this one share a number. */
  batch?: number;
  concurrent: boolean;
  /**
   * The suites around the test, outermost first: a number that tells one
   * suite of the file from another, and the function the runner ran as its
   * body.
   */
  within: { id: number; body: FnExpr | undefined }[];
};
export type Result =
  | { s: 'pass' }
  | { s: 'skip' }
  | { s: 'fail'; kind: 'assert' | 'error' | 'timeout'; msg: string };
export type FileReport = {
  tests: { test: Collected; result: Result }[];
  fileError?: string;
};

export interface Probe {
  /**
   * The earliest point of a call a source transform can mark: the first
   * parameter default that is evaluated, or else the first statement of the
   * body. A parameter pattern that throws does so before it.
   */
  enter?(fn: FnExpr): void;
  /** The first statement of a function body is about to run. */
  body?(fn: FnExpr): void;
  loadStart?(mod: string): void;
  loadEnd?(mod: string): void;
  /** A dynamic import resolved to this module. */
  dyn?(mod: string): void;
  fs?(kind: 'file' | 'dir' | 'exists', path: string): void;
  /** `touch` is a property write through the binding: the object is kept, so it is also a read. */
  access?(binding: Binding, kind: 'read' | 'write' | 'touch'): void;
  /**
   * Collection is over; nothing has run yet. `bare`: how many suites the
   * runner will run although they hold no test (without `passWithNoTests`
   * each of them fails the file).
   */
  collected?(tests: Collected[], bare: number): void;
  testStart?(test: Collected): void;
  testEnd?(test: Collected, timedOut: boolean): void;
  /**
   * Every `beforeAll` hook of this suite, or every `afterAll` hook, runs
   * between the two calls. `chain`: the numbers of the suite and of the
   * suites around it, outermost first; the file's own suite is 0.
   */
  hookStart?(suite: string[], phase: 'before' | 'after', chain: number[]): void;
  hookEnd?(): void;
  /**
   * The run reached something the toy gives a meaning of its own, not
   * JavaScript's or the runner's: a member every value inherits, the text
   * of a function, a registration form the toy has no word for. The
   * reference's answer for such a program is not evidence about the real
   * thing, and the comparisons leave it out.
   */
  outside?(why: string): void;
  /** How many spec files this worker ran before this one. Above zero, module state is shared. */
  canary?(filesBefore: number): void;
  /** Work a test scheduled and did not wait for runs between the two calls, after its test. */
  late?(phase: 'start' | 'end'): void;
  /** The program read the runner's own list of the file's suites and tests, names included (a test can, through the context it is handed). */
  reflect?(): void;
}

/** A worker that keeps its modules from one spec file to the next. */
export type Worker = { world?: unknown; files: number };

export type RunOptions = {
  /** What `tick()` returns: stands for everything a test can read that no record holds. */
  time?: number;
  /** Run a test that failed an assertion a second time right away, in the same worker. */
  confirmInPlace?: boolean;
  /** Reuse this worker instead of starting a fresh one. */
  worker?: Worker;
  /**
   * How a run of some tests leaves the others out. `suites`: a suite with no
   * selected test is skipped, hooks included. `tests`: only the tests are
   * skipped, so every suite that has a test the runner would run still runs
   * its `beforeAll` and `afterAll`. With nothing selected nothing runs.
   */
  partial?: 'suites' | 'tests';
};

/** Under a bundler one unresolved import or one file that does not parse fails the build of every spec file. */
export function builds(p: Program): boolean {
  if (p.platform !== 'bundled') return true;
  const exported = (
    path: string,
    name: string,
    seen = new Set<string>(),
  ): boolean => {
    if (path.startsWith(PKG))
      return name in (p.packages[path.slice(PKG.length)]?.exports ?? {});
    const m = p.modules[path];
    if (!m || seen.has(`${path}#${name}`)) return false;
    seen.add(`${path}#${name}`);
    return m.items.some(
      (i) =>
        ((i.t === 'decl' || i.t === 'func' || i.t === 'class') &&
          i.exported &&
          i.name === name) ||
        (i.t === 'reexport' &&
          i.exported === name &&
          exported(i.from, i.imported, seen)) ||
        (i.t === 'exportAll' && exported(i.from, name, seen)),
    );
  };
  return Object.values(p.modules).every(
    (m) =>
      !unparsable(m) &&
      m.items.every((i) => {
        if (!('from' in i)) return true;
        if (!i.from.startsWith(PKG) && !p.modules[i.from]) return false;
        if (i.t === 'import') return i.typeOnly || exported(i.from, i.imported);
        return i.t !== 'reexport' || exported(i.from, i.imported);
      }),
  );
}

export class Thrown {
  constructor(
    readonly kind: 'assert' | 'error' | 'timeout',
    readonly msg: string,
  ) {}
}

const FUEL = 4000;
const DEPTH = 150;

const fail = (msg: string): never => {
  throw new Thrown('error', msg);
};

function render(v: Value): string {
  if (v === undefined) return 'undefined';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return JSON.stringify(v);
  if (v.k === 'cls') return '[class]';
  return v.k === 'obj'
    ? '[object Object]'
    : v.k === 'ns'
      ? '[object Module]'
      : '[function]';
}

const names = (o: object) => Object.getOwnPropertyNames(o);
/** What every JavaScript value of a kind inherits. The toy has none of it. */
const INHERITED = {
  obj: new Set(names(Object.prototype)),
  fn: new Set([
    ...names(Function.prototype),
    ...names(Object.prototype),
    'prototype',
  ]),
  str: new Set([...names(String.prototype), ...names(Object.prototype)]),
  num: new Set([...names(Number.prototype), ...names(Object.prototype)]),
};
/** Names JavaScript, the module wrapper or the runner define and the toy does not. */
const REAL_GLOBALS = new Set([
  ...names(globalThis),
  ...'arguments exports module require __filename __dirname it suite vi vitest assert expectTypeOf assertType onTestFinished onTestFailed'.split(
    ' ',
  ),
]);
/** The order JavaScript lists an object's keys in: whole numbers first, ascending, then the rest as they came. */
const ordered = (keys: string[]) => {
  const index = (k: string) =>
    /^(0|[1-9]\d*)$/.test(k) && Number(k) < 4294967295;
  return [
    ...keys.filter(index).sort((a, b) => Number(a) - Number(b)),
    ...keys.filter((k) => !index(k)),
  ];
};
const callable = (v: Value) =>
  typeof v === 'object' && (v.k === 'fn' || v.k === 'builtin' || v.k === 'cls');

/** What `toBe` compares with: `Object.is`, so NaN is NaN and -0 is not 0. */
const same = (a: Value, b: Value) =>
  Object.is(a, b) ||
  (typeof a === 'object' &&
    typeof b === 'object' &&
    a.k === 'ns' &&
    b.k === 'ns' &&
    a.mod === b.mod);

/** One property of the object vite makes of a module. */
type Slot =
  | { t: 'own'; name: string }
  | { t: 'via'; from: string; name: string }
  | { t: 'data'; v: Value };

/** The namespace object of a module as a thing that can be written to and read: no name of the module can be `*`. */
const spaceOf = (mod: string): Binding => ({ mod, name: '*' });

/** A function's `length`: its parameters before the first one with a default. */
function arityOf(f: FnExpr): number {
  const firstDefault = f.params.findIndex((p) => p.def !== undefined);
  return firstDefault < 0 ? f.params.length : firstDefault;
}

const truthy = (v: Value) =>
  !(v === undefined || v === 0 || v === '' || Number.isNaN(v));

/** A computed key as a property name: `o['a']` is `o.a`. */
const keyText = (v: Value) => (typeof v === 'string' ? v : render(v));

type TestTask = { kind: 'test'; info: Collected; fn: Value; arg?: Value };
type Hooks = {
  beforeAll: Value[];
  afterAll: Value[];
  beforeEach: Value[];
  afterEach: Value[];
};
type Suite = {
  kind: 'suite';
  id: number;
  skip: boolean;
  /** `describe.only`: while any suite or test of the file carries it, everything outside those is switched off. */
  only?: boolean;
  body?: Value;
  path: string[];
  tasks: (TestTask | Suite)[];
  hooks: Hooks;
};

const bodyOf = (s: Suite) =>
  typeof s.body === 'object' && s.body.k === 'fn' ? s.body.node : undefined;

const suite = (path: string[], skip = false, id = 0): Suite => ({
  skip,
  id,
  kind: 'suite',
  path,
  tasks: [],
  hooks: { beforeAll: [], afterAll: [], beforeEach: [], afterEach: [] },
});

class World {
  readonly mods = new Map<string, Instance>();
  readonly reg = new Map<string, Value>();
  /**
   * What vite makes of a module: an object with one property for each
   * export, every one a getter. An own export reads the module's binding.
   * `export { a } from` reads the source's object each time it is read.
   * `export *` gives such a getter for every name that is on the source's
   * object when that import is done, `default` left out, and never over a
   * name that is already there: the first one wins. Code can put further
   * properties on the object, state every importer shares; a getter cannot
   * be written over. A package keeps a real namespace, which takes nothing
   * (all measured on vitest 5.1). Kept in the order the properties came.
   */
  readonly spaces = new Map<string, Map<string, Slot>>();
  /** Modules whose namespace object takes no new property: packages. */
  readonly sealed = new Set<string>();

  /**
   * Reads a name off a module's object the way vite's getters do: down to
   * a binding, or to a property code put there, or to nothing. `space` is
   * the module whose object the answer hangs on when code could change it.
   */
  private lookup(
    mod: string,
    name: string,
    seen = new Set<string>(),
  ): { cell: Cell } | { value: Value; space?: string } {
    const slot = this.spaces.get(mod)?.get(name);
    if (!slot)
      return this.sealed.has(mod)
        ? { value: undefined }
        : { value: undefined, space: mod };
    if (slot.t === 'data') return { value: slot.v, space: mod };
    if (slot.t === 'own')
      return { cell: this.mods.get(mod)!.env.vars.get(slot.name)! };
    // A loop of re-exports: vite's getter swallows what it throws.
    if (seen.has(`${mod}#${name}`)) return { value: undefined };
    seen.add(`${mod}#${name}`);
    return this.lookup(slot.from, slot.name, seen);
  }
  /** A `beforeAll` or `afterAll` hook is running: a test registered now is dropped without a word. */
  inAll = false;

  private out(why: string) {
    this.probe.outside?.(why);
  }

  root = suite([]);
  stack: Suite[] = [this.root];
  readonly globals = new Map<string, Value>();
  collecting = true;
  ordinal = 0;
  suites = 0;
  fuel = FUEL;
  depth = 0;
  time = 0;
  /** The callbacks the runner called as suite bodies: bindings declared directly in them live as long as the file. */
  readonly suiteBodies = new Set<FnExpr>();
  /** Work scheduled with `later` and not yet run. */
  late: Value[] = [];

  constructor(
    readonly p: Program,
    public probe: Probe,
    readonly provided: Map<string, Value>,
    public holes: Map<number, Value> | undefined,
    readonly isGlobalSetup: boolean,
  ) {
    this.installGlobals();
  }

  private builtin(
    name: string,
    callFn: (args: Value[]) => Value,
    props?: Record<string, Value>,
  ): Builtin {
    const b: Builtin = {
      k: 'builtin',
      name,
      call: callFn,
      ...(props ? { props } : {}),
    };
    return b;
  }

  private installGlobals() {
    const g = (
      name: string,
      callFn: (args: Value[]) => Value,
      props?: Record<string, Value>,
    ) => this.globals.set(name, this.builtin(name, callFn, props));
    this.globals.set('undefined', undefined);
    this.globals.set('NaN', NaN);
    this.globals.set('Infinity', Infinity);
    const add = (
      mode: Mode,
      label: string,
      body: Value,
      arg?: Value,
      concurrent = false,
    ) => {
      // Inside a `beforeAll` or `afterAll` hook the runner drops it silently.
      if (!this.collecting && this.inAll) return;
      if (!this.collecting) fail('a test cannot be registered while tests run');
      const top = this.stack[this.stack.length - 1]!;
      const node =
        typeof body === 'object' && body.k === 'fn' ? body.node : undefined;
      top.tasks.push({
        kind: 'test',
        info: {
          ordinal: this.ordinal++,
          path: [...top.path, label],
          fn: node,
          mode,
          skipped: false,
          concurrent,
          within: this.stack
            .slice(1)
            .map((s) => ({ id: s.id, body: bodyOf(s) })),
        },
        fn: body,
        ...(arg === undefined ? {} : { arg }),
      });
    };
    // The runner also takes a test without a function (a todo), options as
    // a second argument and a timeout as a third. The toy has none of them.
    const formOf = (args: Value[]) => {
      if (!callable(args[1]) || args.length > 2)
        this.out('a registration form the toy does not have');
    };
    const register = (mode: Mode) => (args: Value[]) => {
      formOf(args);
      add(mode, this.label(args[0]), args[1]);
      return undefined;
    };
    g('test', register('run'), {
      skip: this.builtin('test.skip', register('skip')),
      only: this.builtin('test.only', register('only')),
      fails: this.builtin('test.fails', register('fails')),
      concurrent: this.builtin('test.concurrent', (args) => {
        add('run', this.label(args[0]), args[1], undefined, true);
        return undefined;
      }),
      each: this.builtin('test.each', ([table]) =>
        this.builtin('test.each()', ([name, body]) => {
          const rows =
            typeof table === 'object' && table.k === 'obj'
              ? [...table.props]
              : fail('test.each needs a table');
          for (const [key, row] of rows) {
            this.primitive(row, 'toString');
            add('run', `${this.label(name)} ${key}`, body, row);
          }
          return undefined;
        }),
      ),
    });
    const group =
      (skip: boolean, only = false) =>
      (args: Value[]) => {
        formOf(args);
        if (!this.collecting && this.inAll) return undefined;
        if (!this.collecting)
          fail('a suite cannot be registered while tests run');
        const top = this.stack[this.stack.length - 1]!;
        const child = suite(
          [...top.path, this.label(args[0])],
          skip,
          ++this.suites,
        );
        child.body = args[1];
        if (only) child.only = true;
        top.tasks.push(child);
        return undefined;
      };
    g('describe', group(false), {
      skip: this.builtin('describe.skip', group(true)),
      only: this.builtin('describe.only', group(false, true)),
    });
    for (const hook of [
      'beforeAll',
      'afterAll',
      'beforeEach',
      'afterEach',
    ] as const) {
      g(hook, ([body]) => {
        // A hook that is handed no function is refused where it is registered.
        if (!callable(body)) fail(`${hook} needs a function`);
        if (this.collecting)
          this.stack[this.stack.length - 1]!.hooks[hook].push(body);
        return undefined;
      });
    }
    g('expect', ([actual]) => ({
      k: 'obj',
      runner: true,
      props: new Map<string, Value>([
        [
          'toBe',
          this.builtin('toBe', ([expected]) => {
            if (
              typeof expected === 'object' &&
              expected.k === 'obj' &&
              expected.hole !== undefined
            ) {
              this.holes?.set(expected.hole, actual);
              return undefined;
            }
            if (!same(actual, expected))
              throw new Thrown(
                'assert',
                `expected ${render(actual)} to be ${render(expected)}`,
              );
            return undefined;
          }),
        ],
        [
          'toThrow',
          this.builtin('toThrow', () => {
            // Only a function can be asked to throw; a class counts (it
            // throws when called without `new`).
            const callable =
              typeof actual === 'object' &&
              actual.k !== 'obj' &&
              actual.k !== 'ns';
            if (!callable)
              throw new Thrown(
                'assert',
                `expected ${render(actual)} to be a function`,
              );
            try {
              this.call(actual, []);
            } catch (e) {
              if (e instanceof Thrown && e.kind !== 'timeout') return undefined;
              throw e;
            }
            throw new Thrown('assert', 'expected the function to throw');
          }),
        ],
      ]),
    }));
    const text = (v: Value) => keyText(this.primitive(v, 'toString'));
    g('boom', ([msg]) => fail(render(this.primitive(msg, 'toString'))));
    g('readFile', ([given]) => {
      const path = text(given);
      this.probe.fs?.('file', path);
      return this.p.files[path] ?? fail(`no such file ${path}`);
    });
    g('exists', ([given]) => {
      const path = text(given);
      this.probe.fs?.('exists', path);
      return path in this.p.files ? 1 : 0;
    });
    g('readDir', ([given]) => {
      const dir = text(given);
      this.probe.fs?.('dir', dir);
      return listDir(this.p, dir).join(',');
    });
    g('keys', ([v]) => {
      if (typeof v !== 'object') return '';
      if (v.k === 'ns') {
        if (this.bundled) return this.exportNames(v.mod).join(',');
        if (!this.sealed.has(v.mod))
          this.probe.access?.(spaceOf(v.mod), 'read');
        return ordered([...(this.spaces.get(v.mod)?.keys() ?? [])]).join(',');
      }
      return v.k === 'obj' ? ordered([...v.props.keys()]).join(',') : '';
    });
    const looked = (v: Value) => {
      if (typeof v === 'object' && v.k === 'builtin')
        this.out(`a builtin of the toy looked into (${v.name})`);
    };
    g('arity', ([v]) => {
      looked(v);
      return typeof v === 'object' && v.k === 'fn' ? arityOf(v.node) : 0;
    });
    g('shape', ([v]) => {
      looked(v);
      return typeof v !== 'object' || v.k !== 'fn'
        ? ''
        : v.node.async
          ? 'async function'
          : 'function';
    });
    g('sourceOf', ([v]) =>
      typeof v === 'object' && v.k === 'fn' ? showFn(v.node) : '',
    );
    this.globals.set('reg', {
      k: 'obj',
      props: new Map<string, Value>([
        [
          'set',
          this.builtin(
            'reg.set',
            ([k, v]) =>
              void this.reg.set(render(this.primitive(k, 'toString')), v),
          ),
        ],
        [
          'get',
          this.builtin('reg.get', ([k]) =>
            this.reg.get(render(this.primitive(k, 'toString'))),
          ),
        ],
      ]),
    });
    g('inject', ([k]) => this.provided.get(render(k)));
    g('tick', () => this.time);
    g('tasks', () => {
      this.probe.reflect?.();
      const list = (s: Suite): string[] =>
        s.tasks.flatMap((t) =>
          t.kind === 'test'
            ? [t.info.path.join(' > ')]
            : [`${t.path.join(' > ')} {`, ...list(t), '}'],
        );
      return list(this.root).join(' | ');
    });
    g('later', ([work]) => {
      this.late.push(work);
      return undefined;
    });
    g('provide', ([k, v]) => {
      if (!this.isGlobalSetup)
        fail('provide is only available in global setup');
      this.provided.set(render(k), typeof v === 'object' ? undefined : v);
      return undefined;
    });
  }

  /**
   * What an object turns into where a primitive is wanted: its `valueOf`
   * and its `toString` are tried in turn, each called if it is a function,
   * until one gives a primitive. This runs the program's own code. An object
   * that has neither keeps the built-in `toString` (it comes back as it is,
   * to be shown as an object); one whose own methods give no primitive
   * throws.
   */
  private primitive(v: Value, first: 'valueOf' | 'toString'): Value {
    if (typeof v !== 'object') return v;
    if (v.k === 'builtin') {
      this.out('a builtin of the toy made a primitive');
      return v;
    }
    const inStatics = (c: Cls | undefined, key: string): boolean =>
      c !== undefined && (c.statics.has(key) || inStatics(c.base, key));
    const other = first === 'valueOf' ? 'toString' : 'valueOf';
    for (const key of [first, other]) {
      const own =
        v.k === 'obj'
          ? v.props.has(key) ||
            (v.cls !== undefined && this.method(v.cls, key) !== undefined)
          : v.k === 'fn'
            ? v.props?.has(key) === true
            : v.k === 'cls'
              ? inStatics(v, key)
              : !this.bundled &&
                !this.sealed.has(v.mod) &&
                this.spaces.get(v.mod)?.has(key) === true;
      if (!own) {
        // What every object inherits: `valueOf` hands the object back, so
        // the other one is tried; `toString` gives a text. A module object
        // inherits nothing, and a function's text is its source, which the
        // toy does not have.
        if (key === 'valueOf') continue;
        if (v.k === 'ns') break;
        if (v.k !== 'obj') this.out('the text of a function or a class');
        return v;
      }
      const f = this.member(v, key);
      if (typeof f === 'object' && f.k === 'builtin') {
        this.out('a builtin of the toy as a conversion method');
        continue;
      }
      if (typeof f !== 'object' || f.k !== 'fn') continue;
      const got = this.call(f, [], v);
      if (typeof got !== 'object') return got;
    }
    return fail('cannot convert object to primitive value');
  }

  /** The name the runner gives a test or a suite: anything that is no string is turned into one. */
  private label(v: Value): string {
    if (typeof v !== 'string')
      this.out('a test or suite name that is no string');
    return render(this.primitive(v, 'toString'));
  }

  /** Starts a new spec file in this worker: a new suite tree, the same modules. */
  begin(probe: Probe, holes: Map<number, Value> | undefined, time: number) {
    this.probe = probe;
    this.holes = holes;
    this.time = time;
    this.root = suite([]);
    this.stack = [this.root];
    this.collecting = true;
    this.ordinal = 0;
    this.suites = 0;
  }

  /**
   * Runs the bodies of the suites registered so far: after the whole spec
   * module, each suite's body in full before the bodies of its children.
   */
  collectSuites(s: Suite = this.root) {
    for (const t of [...s.tasks]) {
      if (t.kind !== 'suite') continue;
      this.stack.push(t);
      try {
        if (typeof t.body === 'object' && t.body.k === 'fn')
          this.suiteBodies.add(t.body.node);
        // The `test` a suite's callback is handed belongs to that suite: in
        // vitest, called while another suite is collected, it still adds
        // to its own.
        const global = this.globals.get('test') as Builtin;
        const mine = this.builtin(
          'test',
          (args) => {
            if (this.stack[this.stack.length - 1] !== t)
              this.out("a suite's own test called from another suite");
            return global.call(args);
          },
          global.props,
        );
        this.call(t.body, [mine]);
      } finally {
        this.stack.pop();
      }
      this.collectSuites(t);
    }
  }

  private get bundled() {
    return this.p.platform === 'bundled';
  }

  load(path: string): Instance {
    const have = this.mods.get(path);
    if (have) {
      if (have.state === 'failed') throw have.error;
      return have;
    }
    const inst: Instance = {
      path,
      state: 'loading',
      env: { vars: new Map() },
      imports: new Map(),
      linked: new Set(),
    };
    inst.env.inst = inst;
    this.mods.set(path, inst);
    this.probe.loadStart?.(path);
    try {
      if (path.startsWith(PKG)) this.loadPackage(inst);
      else this.loadModule(inst);
      inst.state = 'done';
    } catch (e) {
      inst.state = 'failed';
      inst.error = e instanceof Thrown ? e : fail(`internal: ${String(e)}`);
      throw inst.error;
    } finally {
      this.probe.loadEnd?.(path);
    }
    return inst;
  }

  private loadPackage(inst: Instance) {
    const pkg = this.p.packages[inst.path.slice(PKG.length)];
    if (!pkg) return fail(`cannot find package ${inst.path}`);
    for (const dep of pkg.deps) this.load(PKG + dep);
    for (const [name, v] of Object.entries(pkg.exports))
      inst.env.vars.set(name, { v, ready: true, writable: false });
    this.sealed.add(inst.path);
    this.spaces.set(
      inst.path,
      new Map(
        [...inst.env.vars.keys()]
          .sort()
          .map((name): [string, Slot] => [name, { t: 'own', name }]),
      ),
    );
  }

  private loadModule(inst: Instance) {
    const m = this.p.modules[inst.path];
    if (!m) return fail(`cannot find module ${inst.path}`);
    if (unparsable(m)) return fail(`cannot parse ${inst.path}`);
    inst.module = m;
    // vite writes the getters of a module's own exports and of its named
    // re-exports before anything else of the module runs.
    const mine = new Map<string, Slot>();
    for (const i of m.items) {
      if ((i.t === 'decl' || i.t === 'func' || i.t === 'class') && i.exported)
        mine.set(i.name, { t: 'own', name: i.name });
      if (i.t === 'reexport')
        mine.set(i.exported, { t: 'via', from: i.from, name: i.imported });
    }
    this.spaces.set(m.path, mine);
    for (const i of m.items) {
      const top = 'name' in i ? { mod: m.path, name: i.name } : undefined;
      if (i.t === 'decl' || i.t === 'class')
        inst.env.vars.set(i.name, {
          v: undefined,
          ready: false,
          writable: i.t === 'class' || i.kind === 'let',
          top: top!,
        });
      if (i.t === 'func')
        inst.env.vars.set(i.name, {
          v: { k: 'fn', node: i.fn, env: inst.env, own: true },
          ready: true,
          writable: true,
          top: top!,
        });
      if ((i.t === 'import' && !i.typeOnly) || i.t === 'importNs')
        inst.imports.set(i.local, i);
    }
    for (const i of m.items)
      if ('from' in i && !(i.t === 'import' && i.typeOnly)) {
        this.load(i.from);
        inst.linked.add(i.from);
        if (i.t === 'exportAll')
          for (const name of [...(this.spaces.get(i.from)?.keys() ?? [])])
            if (name !== 'default' && name !== '__esModule' && !mine.has(name))
              mine.set(name, { t: 'via', from: i.from, name });
      }
    for (const i of m.items) {
      if (i.t === 'decl') {
        const cell = inst.env.vars.get(i.name)!;
        cell.v = this.eval(i.init, inst.env);
        cell.ready = true;
      }
      if (i.t === 'stmt' && !(i.pure && this.bundled)) this.eval(i.e, inst.env);
      if (i.t === 'class') {
        // Inside a class its name is a constant of its own, set before the
        // statics run; `this` in a static is the class. What it extends is
        // fixed here, once.
        const scope: Env = { vars: new Map(), parent: inst.env };
        const made: Cls = {
          k: 'cls',
          item: i,
          env: scope,
          statics: new Map(),
        };
        scope.vars.set(i.name, {
          v: made,
          ready: true,
          writable: false,
          top: { mod: m.path, name: i.name },
        });
        if (i.base !== undefined)
          made.base = this.classOf(this.read(inst.env, i.base), i.base);
        const own: Env = {
          vars: new Map([[THIS, { v: made, ready: true, writable: false }]]),
          parent: scope,
        };
        for (const st of i.statics) {
          if (st.key === 'prototype')
            fail('a class may not have a static named prototype');
          made.statics.set(st.key, this.eval(st.value, own));
        }
        if (i.decorated) this.reg.set(render(`decorated:${i.name}`), 1);
        const cell = inst.env.vars.get(i.name)!;
        cell.v = made;
        cell.ready = true;
      }
    }
  }

  /** A real namespace, as a bundler links it: a name is the binding it was declared as, found before anything runs. */
  private resolveExport(
    path: string,
    name: string,
    seen = new Set<string>(),
  ): Cell | undefined {
    if (seen.has(`${path}#${name}`)) return undefined;
    seen.add(`${path}#${name}`);
    const inst = this.mods.get(path);
    if (!inst) return undefined;
    if (!inst.module) return inst.env.vars.get(name);
    for (const i of inst.module.items) {
      if (
        (i.t === 'decl' || i.t === 'func' || i.t === 'class') &&
        i.exported &&
        i.name === name
      )
        return inst.env.vars.get(name);
      if (i.t === 'reexport' && i.exported === name)
        return this.resolveExport(i.from, i.imported, seen);
    }
    const stars = new Set<Cell>();
    for (const i of inst.module.items) {
      if (i.t !== 'exportAll') continue;
      const found = this.resolveExport(i.from, name, new Set(seen));
      if (found) stars.add(found);
    }
    return stars.size === 1 ? [...stars][0] : undefined;
  }

  private exportNames(path: string, seen = new Set<string>()): string[] {
    if (seen.has(path)) return [];
    seen.add(path);
    const inst = this.mods.get(path);
    if (!inst) return [];
    if (!inst.module) return [...inst.env.vars.keys()].sort();
    // Under vite a namespace lists a module's own exports in the order
    // they are written, then what each `export *` brings, in its order
    // (measured on vitest 5.1). A bundler builds a real namespace, sorted.
    const own: string[] = [];
    const starred: string[] = [];
    for (const i of inst.module.items) {
      if ((i.t === 'decl' || i.t === 'func' || i.t === 'class') && i.exported)
        own.push(i.name);
      if (i.t === 'reexport') own.push(i.exported);
      if (i.t === 'exportAll') starred.push(...this.exportNames(i.from, seen));
    }
    const names = [...new Set([...own, ...starred])];
    return this.bundled ? names.sort() : names;
  }

  private find(
    env: Env,
    name: string,
  ): {
    cell?: Cell;
    value?: Value;
    found: boolean;
    imported?: boolean;
    /** The module whose namespace object the value was read from, when it is no export. */
    space?: string;
    /** An imported name under vite: the module and the name it is a property read of. */
    from?: { mod: string; name: string };
  } {
    for (let e: Env | undefined = env; e; e = e.parent) {
      const cell = e.vars.get(name);
      if (cell) return { cell, found: true };
      const via = e.inst?.imports.get(name);
      // vite turns an import into a variable that is set once the import
      // is done. A function of this module that another module of a cycle
      // calls before that reads it too early and throws (measured on
      // vitest 5.1). A bundler links names directly and has no such moment.
      if (
        via &&
        'from' in via &&
        !this.bundled &&
        !e.inst!.linked.has(via.from)
      )
        return fail(`cannot access ${name} before initialization`);
      if (via?.t === 'importNs')
        return {
          value: { k: 'ns', mod: via.from },
          found: true,
          imported: true,
        };
      if (via?.t === 'import') {
        if (this.bundled) {
          const target = this.resolveExport(via.from, via.imported);
          return target
            ? { cell: target, found: true, imported: true }
            : { value: undefined, found: true, imported: true };
        }
        // Under vite every use of an imported name is a property read of
        // the source's object, so it sees what code put there.
        const hit = this.lookup(via.from, via.imported);
        const from = { mod: via.from, name: via.imported };
        return 'cell' in hit
          ? { cell: hit.cell, found: true, imported: true, from }
          : {
              value: hit.value,
              found: true,
              imported: true,
              space: hit.space,
              from,
            };
      }
    }
    if (this.globals.has(name))
      return { value: this.globals.get(name), found: true };
    return { found: false };
  }

  private read(env: Env, name: string): Value {
    const hit = this.find(env, name);
    if (!hit.found) {
      if (REAL_GLOBALS.has(name))
        this.out(`a name the toy does not define (${name})`);
      return fail(`${name} is not defined`);
    }
    if (!hit.cell) {
      if (hit.space !== undefined && !this.bundled)
        this.probe.access?.(spaceOf(hit.space), 'read');
      return hit.value;
    }
    if (!hit.cell.ready) {
      const moduleLevel = hit.cell.top !== undefined && 'mod' in hit.cell.top;
      if (hit.imported || (moduleLevel && this.bundled)) return undefined;
      return fail(`${name} is not initialized`);
    }
    if (hit.cell.top) this.probe.access?.(hit.cell.top, 'read');
    return hit.cell.v;
  }

  private classOf(v: Value, name: string): Cls {
    if (typeof v === 'object' && v.k === 'cls') return v;
    if (typeof v === 'object' && v.k === 'fn' && v.own)
      this.out('a class that extends a plain function');
    return fail(`${name} is not a class`);
  }

  private method(
    c: Cls,
    key: string,
  ): { fn: FnExpr; getter: boolean; owner: Cls } | undefined {
    const own = c.item.methods.findLast((m) => m.key === key);
    if (own) return { fn: own.fn, getter: own.getter === true, owner: c };
    return c.base ? this.method(c.base, key) : undefined;
  }

  private construct(c: Cls, args: Value[]): Value {
    // A constructor that returns an object hands that object back in
    // place of the one being built, and a class that extends it goes on
    // with it. A derived constructor may return nothing else but undefined.
    type Built = Exclude<Value, number | string | undefined>;
    const put = (on: Built, key: string, v: Value) => {
      if (on.k === 'obj') on.props.set(key, v);
      else if (on.k === 'fn') (on.props ??= new Map()).set(key, v);
      else if (on.k === 'cls') on.statics.set(key, v);
      else fail(`cannot set ${key}`);
    };
    // The order JavaScript has. A class that extends nothing: its fields
    // are set, then the constructor's parameters are bound, defaults
    // included, then its body runs. A class that extends another: the
    // parameters are bound first, with no `this` to read yet; then the
    // class above is built; then this class's fields are set; then the
    // body runs.
    const build = (k: Cls): Built => {
      const derived = k.base !== undefined;
      const above = (): Built => {
        const self: Built = derived
          ? build(k.base!)
          : { k: 'obj', props: new Map(), cls: c };
        const env: Env = {
          vars: new Map([[THIS, { v: self, ready: true, writable: false }]]),
          parent: k.env,
        };
        for (const f of k.item.fields)
          put(self, f.key, this.eval(f.value, env));
        return self;
      };
      if (!k.item.ctor) return above();
      let self: Built | undefined = derived ? undefined : above();
      const got = this.call(
        { k: 'fn', node: k.item.ctor, env: k.env, method: true },
        args,
        self,
        derived ? () => (self = above()) : undefined,
      );
      if (typeof got === 'object') return got;
      if (got !== undefined && derived)
        return fail(
          'a derived constructor may only return an object or undefined',
        );
      return self!;
    };
    return build(c);
  }

  /**
   * A member no value of the toy has and every value of JavaScript
   * inherits (`toString`, `constructor`, `call`, `charAt`): the reference
   * has no answer for it, and says so.
   */
  private inherited(kind: keyof typeof INHERITED, key: string): undefined {
    if (INHERITED[kind].has(key))
      this.out(`a member every JavaScript value inherits (${key})`);
    return undefined;
  }

  private member(target: Value, key: string): Value {
    if (target === undefined) return fail(`cannot read ${key} of undefined`);
    if (typeof target === 'string') {
      if (key === 'length') return target.length;
      return /^(0|[1-9]\d*)$/.test(key)
        ? target[Number(key)]
        : this.inherited('str', key);
    }
    if (typeof target !== 'object') return this.inherited('num', key);
    if (target.k === 'cls') {
      if (key === 'name' && !target.statics.has(key)) return target.item.name;
      if (key === 'length' && !target.statics.has(key))
        return target.item.ctor ? arityOf(target.item.ctor) : 0;
      // A class inherits the static members of the class it extends.
      for (let c: Cls | undefined = target; c; c = c.base)
        if (c.statics.has(key)) return c.statics.get(key);
      return this.inherited('fn', key);
    }
    if (target.k === 'obj' && target.cls && !target.props.has(key)) {
      const m = this.method(target.cls, key);
      if (!m) return this.inherited('obj', key);
      // A method is one function: the same for every instance, every time.
      const made = (m.owner.made ??= new Map<string, Closure>());
      const f: Closure = made.get(key) ?? {
        k: 'fn',
        node: m.fn,
        env: m.owner.env,
        method: true,
      };
      made.set(key, f);
      return m.getter ? this.call(f, [], target) : f;
    }
    if (target.k === 'obj') {
      if (target.props.has(key)) return target.props.get(key);
      if (target.runner)
        this.out(`a member of an object the runner hands out (${key})`);
      return this.inherited('obj', key);
    }
    if (target.k === 'fn') {
      if (key === 'name') {
        if (target.node.name === undefined)
          this.out('the name of a function written without one');
        return target.node.name ?? '';
      }
      if (key === 'length') return arityOf(target.node);
      return target.props?.has(key)
        ? target.props.get(key)
        : this.inherited('fn', key);
    }
    if (target.k === 'builtin') {
      if (target.props && Object.hasOwn(target.props, key))
        return target.props[key];
      this.out(`a builtin of the toy looked into (${target.name}.${key})`);
      return undefined;
    }
    if (target.k === 'ns') {
      const cell = this.bundled
        ? this.resolveExport(target.mod, key)
        : undefined;
      const hit = this.bundled
        ? cell
          ? { cell }
          : { value: undefined }
        : this.lookup(target.mod, key);
      if (!('cell' in hit)) {
        if ('space' in hit && hit.space !== undefined)
          this.probe.access?.(spaceOf(hit.space), 'read');
        return hit.value;
      }
      if (!hit.cell.ready) return undefined;
      if (hit.cell.top) this.probe.access?.(hit.cell.top, 'read');
      return hit.cell.v;
    }
    return undefined;
  }

  /**
   * A computed key as a property name. Its expression has been worked out
   * already; it is turned into a string only when the property is reached,
   * and `undefined` has none: that throws first.
   */
  private keyOf(target: Value, key: Value): string {
    if (target === undefined) return fail('cannot use a property of undefined');
    return keyText(this.primitive(key, 'toString'));
  }

  /** Puts a property on a module's object: only where no getter is, and never on a package. */
  private put(mod: string, key: string, v: Value): Value {
    const space = this.bundled ? undefined : this.spaces.get(mod);
    const slot = space?.get(key);
    if (!space || this.sealed.has(mod) || (slot && slot.t !== 'data'))
      return fail(`cannot set ${key}`);
    space.set(key, { t: 'data', v });
    this.probe.access?.(spaceOf(mod), 'touch');
    return v;
  }

  private assign(to: Expr, value: Expr, env: Env): Value {
    if (to.t === 'ref') {
      const v = this.eval(value, env);
      const hit = this.find(env, to.name);
      if (!hit.found) return fail(`${to.name} is not defined`);
      // Under vite an assignment to an imported name is a write to the
      // source's object: it puts a property there unless a getter is in
      // the way (measured on vitest 5.1).
      if (hit.from && !this.bundled)
        return this.put(hit.from.mod, hit.from.name, v);
      if (!hit.cell || hit.imported || !hit.cell.writable)
        return fail(`cannot assign to ${to.name}`);
      if (
        !hit.cell.ready &&
        !(this.bundled && hit.cell.top && 'mod' in hit.cell.top)
      )
        return fail(`${to.name} is not initialized`);
      hit.cell.v = v;
      if (hit.cell.top) this.probe.access?.(hit.cell.top, 'write');
      return v;
    }
    if (to.t !== 'get' && to.t !== 'idx')
      return fail('invalid assignment target');
    // The order JavaScript has: the object, the key's expression, the
    // value; only then is a computed key turned into a string, and not at
    // all when there is nothing to set it on.
    const target = this.eval(to.of, env);
    const computed = to.t === 'idx' ? this.eval(to.key, env) : undefined;
    const v = this.eval(value, env);
    const key = to.t === 'get' ? to.prop : this.keyOf(target, computed);
    if (key === '__proto__') this.out('__proto__');
    if (typeof target === 'object' && target.k === 'fn') {
      if (key === 'name' || key === 'length') return fail(`cannot set ${key}`);
      if (key === 'prototype') this.out('a prototype given to a function');
      (target.props ??= new Map()).set(key, v);
    } else if (typeof target === 'object' && target.k === 'cls') {
      // `prototype` cannot be set, nor `name` and `length` unless the
      // class declares a static of that name.
      if (
        key === 'prototype' ||
        ((key === 'name' || key === 'length') && !target.statics.has(key))
      )
        return fail(`cannot set ${key}`);
      target.statics.set(key, v);
    } else if (typeof target === 'object' && target.k === 'ns')
      this.put(target.mod, key, v);
    else if (typeof target === 'object' && target.k === 'builtin') {
      this.out(`a builtin of the toy written to (${target.name}.${key})`);
      return fail(`cannot set ${key}`);
    } else if (typeof target !== 'object' || target.k !== 'obj')
      return fail(`cannot set ${key}`);
    else if (
      !target.props.has(key) &&
      target.cls &&
      this.method(target.cls, key)?.getter
    )
      return fail(`cannot set ${key}: it has only a getter`);
    else target.props.set(key, v);
    let root: Expr = to.of;
    while (root.t === 'get' || root.t === 'idx') root = root.of;
    if (root.t === 'ref') {
      const hit = this.find(env, root.name);
      if (hit.cell?.top) this.probe.access?.(hit.cell.top, 'touch');
    }
    return v;
  }

  eval(e: Expr, env: Env): Value {
    switch (e.t) {
      case 'num':
      case 'str':
        return e.v;
      case 'undef':
        return undefined;
      case 'ref':
        return this.read(env, e.name);
      case 'get':
        return this.member(this.eval(e.of, env), e.prop);
      case 'idx': {
        const target = this.eval(e.of, env);
        return this.member(target, this.keyOf(target, this.eval(e.key, env)));
      }
      case 'call': {
        const callee = e.fn;
        const self =
          callee.t === 'get' || callee.t === 'idx'
            ? this.eval(callee.of, env)
            : undefined;
        const f =
          callee.t === 'get'
            ? this.member(self, callee.prop)
            : callee.t === 'idx'
              ? this.member(self, this.keyOf(self, this.eval(callee.key, env)))
              : this.eval(callee, env);
        return this.call(
          f,
          e.args.map((a) => this.eval(a, env)),
          self,
        );
      }
      case 'new': {
        const c = this.eval(e.cls, env);
        const args = e.args.map((a) => this.eval(a, env));
        if (typeof c === 'object' && c.k === 'fn' && c.own) {
          if (c.node.async)
            return fail('an async function is not a constructor');
          // A plain function as a constructor: a new object is its `this`,
          // and is the result unless the function returns an object.
          const made: Obj = { k: 'obj', props: new Map() };
          const got = this.call(c, args, made);
          return typeof got === 'object' ? got : made;
        }
        if (typeof c !== 'object' || c.k !== 'cls')
          return fail(`${render(c)} is not a constructor`);
        return this.construct(c, args);
      }
      case 'this': {
        for (let at: Env | undefined = env; at; at = at.parent) {
          const cell = at.vars.get(THIS);
          if (cell)
            return cell.ready
              ? cell.v
              : fail("must call super constructor before accessing 'this'");
        }
        return undefined;
      }
      case 'obj':
        if (e.props.some((p) => p.key === '__proto__')) this.out('__proto__');
        return {
          k: 'obj',
          props: new Map(e.props.map((p) => [p.key, this.eval(p.value, env)])),
        };
      case 'fn':
        return e.name === undefined
          ? { k: 'fn', node: e, env }
          : { k: 'fn', node: e, env, own: true, named: true };
      case 'set':
        return this.assign(e.to, e.value, env);
      case 'add': {
        // Both sides are worked out before either is made a primitive.
        const left = this.eval(e.a, env);
        const right = this.eval(e.b, env);
        const a = this.primitive(left, 'valueOf');
        const b = this.primitive(right, 'valueOf');
        const text = (v: Value) => (typeof v === 'string' ? v : render(v));
        // With a string on either side, or with anything left that is no
        // primitive, `+` joins text. Otherwise it adds numbers, and
        // undefined counts as NaN.
        if (typeof a === 'string' || typeof b === 'string')
          return text(a) + text(b);
        if (typeof a === 'object' || typeof b === 'object')
          return text(a) + text(b);
        return (a ?? NaN) + (b ?? NaN);
      }
      case 'cond':
        return truthy(this.eval(e.c, env))
          ? this.eval(e.a, env)
          : this.eval(e.b, env);
      case 'dyn': {
        const spec = this.eval(e.spec, env);
        if (typeof spec !== 'string') return fail('import() needs a path');
        this.probe.dyn?.(spec);
        this.load(spec);
        return { k: 'ns', mod: spec };
      }
      case 'macro':
        return (
          this.p.files[e.file] ?? fail(`transform: no such file ${e.file}`)
        );
      case 'hole':
        return { k: 'obj', props: new Map(), hole: e.id };
    }
  }

  /**
   * `first`: what a derived constructor does where its body begins, once
   * its parameters are bound: the constructor above it runs, and what that
   * built is `this` from then on. Until then `this` cannot be read.
   */
  call(f: Value, args: Value[], self?: Value, first?: () => Value): Value {
    if (typeof f !== 'object' || (f.k !== 'fn' && f.k !== 'builtin'))
      return fail(`${render(f)} is not a function`);
    if (f.k === 'builtin') return f.call(args);
    if (--this.fuel < 0 || this.depth >= DEPTH)
      throw new Thrown('timeout', 'the test ran out of time');
    this.depth++;
    try {
      const env: Env = { vars: new Map(), parent: f.env };
      if (f.named)
        env.vars.set(f.node.name!, { v: f, ready: true, writable: false });
      // A method or a function with its own `this` never sees the `this`
      // around it: called bare, it has none.
      if (f.method || f.own)
        env.vars.set(THIS, {
          v: self,
          ready: first === undefined,
          writable: false,
        });
      let entered = false;
      const enter = () => {
        if (!entered) this.probe.enter?.(f.node);
        entered = true;
      };
      // Every parameter is in scope from the start and cannot be read
      // before its turn: a default that names a later parameter throws.
      for (const p of f.node.params)
        for (const name of p.pattern ?? [p.name])
          env.vars.set(name, { v: undefined, ready: false, writable: true });
      f.node.params.forEach((p, i) => {
        let v = args[i];
        if (v === undefined && p.def) {
          enter();
          v = this.eval(p.def, env);
        } else if (v === undefined && p.inject !== undefined) {
          let top = f.env;
          while (!top.inst && top.parent) top = top.parent;
          v = this.read(top, p.inject);
        }
        if (!p.pattern)
          return void env.vars.set(p.name, { v, ready: true, writable: true });
        // Only undefined cannot be destructured; a number or a string
        // simply has none of the names.
        if (v === undefined) fail('cannot destructure undefined');
        for (const key of p.pattern)
          env.vars.set(key, {
            v: this.member(v, key),
            ready: true,
            writable: true,
          });
      });
      enter();
      this.probe.body?.(f.node);
      if (first)
        env.vars.set(THIS, { v: first(), ready: true, writable: false });
      return this.block(f.node.body, env, this.suiteBodies.has(f.node))?.v;
    } finally {
      this.depth--;
    }
  }

  private declare(body: Stmt[], parent: Env, suite = false): Env {
    const env: Env = { vars: new Map(), parent };
    for (const s of body) {
      if (s.t === 'local')
        env.vars.set(s.name, {
          v: undefined,
          ready: false,
          writable: s.kind === 'let',
          top: local(s, suite),
        });
    }
    return env;
  }

  private exec(s: Stmt, env: Env): { v: Value } | undefined {
    if (s.t === 'expr') this.eval(s.e, env);
    else if (s.t === 'ret') return { v: this.eval(s.e, env) };
    else if (s.t === 'local') {
      const cell = env.vars.get(s.name)!;
      cell.v = this.eval(s.init, env);
      cell.ready = true;
    } else if (s.t === 'if')
      return this.block(truthy(this.eval(s.c, env)) ? s.then : s.else, env);
    return undefined;
  }

  private block(
    body: Stmt[],
    parent: Env,
    suite = false,
  ): { v: Value } | undefined {
    const env = this.declare(body, parent, suite);
    for (const s of body) {
      const done = this.exec(s, env);
      if (done) return done;
    }
    return undefined;
  }

  /**
   * A test body that can be run a piece at a time: each call runs up to the
   * next `await` at the top of the body and says whether the body is over.
   */
  stepper(f: Value, args: Value[]): () => boolean {
    if (typeof f !== 'object' || f.k !== 'fn' || f.node.params.length > 0) {
      return () => {
        this.call(f, args);
        return true;
      };
    }
    const body = f.node.body;
    let scope: Env | undefined;
    let at = 0;
    return () => {
      if (!scope) {
        this.probe.enter?.(f.node);
        this.probe.body?.(f.node);
        scope = this.declare(body, { vars: new Map(), parent: f.env });
      }
      while (at < body.length) {
        const s = body[at++]!;
        if (s.t === 'await') return false;
        if (this.exec(s, scope)) return true;
      }
      return true;
    };
  }
}

export function listDir(p: Program, dir: string): string[] {
  const prefix = dir.endsWith('/') ? dir : `${dir}/`;
  return Object.keys(p.files)
    .filter(
      (f) => f.startsWith(prefix) && !f.slice(prefix.length).includes('/'),
    )
    .map((f) => f.slice(prefix.length))
    .sort();
}

const asMsg = (e: unknown) =>
  e instanceof Thrown ? e.msg : `internal: ${String(e)}`;

function provided(p: Program): Map<string, Value> {
  const values = new Map<string, Value>();
  if (p.globalSetup.length === 0) return values;
  const world = new World(p, {}, values, undefined, true);
  for (const path of p.globalSetup) world.load(path);
  return values;
}

function tests(s: Suite): TestTask[] {
  return s.tasks.flatMap((t) => (t.kind === 'test' ? [t] : tests(t)));
}

/**
 * Runs one spec file in a fresh world. Without `select` this is a full run.
 * With it, only the selected tests are reported; the others do not run, and
 * neither do their hooks.
 */
export function runSpec(
  p: Program,
  spec: string,
  probe: Probe = {},
  select?: (test: Collected) => boolean,
  holes?: Map<number, Value>,
  o: RunOptions = {},
): FileReport {
  let world: World;
  try {
    const kept = o.worker?.world as World | undefined;
    world = kept ?? new World(p, probe, provided(p), holes, false);
    world.begin(probe, holes, o.time ?? 0);
    if (o.worker) {
      o.worker.world = world;
      for (const path of p.setup) world.mods.delete(path);
    }
    probe.canary?.(o.worker ? o.worker.files++ : 0);
    if (!builds(p)) fail('the build failed');
    for (const path of p.setup) world.load(path);
    world.load(spec);
    world.collectSuites();
  } catch (e) {
    return { tests: [], fileError: asMsg(e) };
  }
  world.collecting = false;
  const report: FileReport = { tests: [] };
  const all = tests(world.root);
  all.forEach((t, at) => (t.info.ordinal = at));
  const onlySuite = (s: Suite): boolean =>
    s.tasks.some(
      (t) => t.kind === 'suite' && (t.only === true || onlySuite(t)),
    );
  const onlyMode =
    all.some((t) => t.info.mode === 'only') || onlySuite(world.root);
  let batches = 0;
  const settle = (s: Suite, off: boolean, chosen: boolean) => {
    let run: TestTask[] = [];
    const flush = () => {
      if (run.length > 1) {
        batches++;
        for (const t of run) t.info.batch = batches;
      }
      run = [];
    };
    for (const t of s.tasks) {
      if (t.kind === 'suite') {
        flush();
        settle(t, off || t.skip, chosen || t.only === true);
        continue;
      }
      t.info.skipped =
        off ||
        t.info.mode === 'skip' ||
        (onlyMode && t.info.mode !== 'only' && !chosen);
      if (t.info.concurrent) run.push(t);
      else flush();
    }
    flush();
  };
  settle(world.root, false, false);
  // Which suites the runner runs, hooks included (measured on vitest 5.1):
  // a suite is switched off when it is skipped, when `only` chose others, or
  // when it has tasks and none of them runs. A suite with nothing in it
  // stays on.
  const holdsOnly = (s: Suite): boolean =>
    s.tasks.some((t) =>
      t.kind === 'test'
        ? t.info.mode === 'only'
        : t.only === true || holdsOnly(t),
    );
  const on = new Set<Suite>();
  const mark = (s: Suite, off: boolean, chosen: boolean): boolean => {
    const below = s.tasks.map((t) =>
      t.kind === 'test'
        ? !t.info.skipped
        : mark(t, off || t.skip, chosen || t.only === true),
    );
    // Under a `describe.only` that holds an `only` below it vitest runs
    // only those; the toy runs the whole suite.
    if (s.only === true && holdsOnly(s))
      probe.outside?.('only inside a describe.only');
    const runs =
      !off &&
      !(onlyMode && !chosen && !holdsOnly(s)) &&
      (s.tasks.length === 0 || below.some(Boolean));
    if (runs) on.add(s);
    return runs;
  };
  mark(world.root, false, false);
  const bare = [...on].filter((x) => x !== world.root && tests(x).length === 0);
  probe.collected?.(
    all.map((t) => t.info),
    bare.length,
  );
  const reported = (t: TestTask) => select?.(t.info) ?? true;
  const willRun = (t: TestTask) => reported(t) && !t.info.skipped;
  const anyRuns = all.some(willRun);
  const active = (s: Suite) =>
    select === undefined
      ? on.has(s)
      : o.partial === 'tests'
        ? anyRuns && on.has(s)
        : tests(s).some(willRun) ||
          (anyRuns && on.has(s) && tests(s).length === 0);
  /** Without `passWithNoTests` a file or a suite that runs and holds no test is an error. */
  const mayBeEmpty = p.config.includes('passWithNoTests');
  if (all.length === 0 && !mayBeEmpty)
    return { tests: [], fileError: 'no test suite found in file' };
  const fileError = (msg: string) => (report.fileError ??= msg);
  const put = (t: TestTask, result: Result) =>
    report.tests.push({ test: t.info, result });

  const drain = () => {
    while (world.late.length > 0) {
      const work = world.late.shift();
      world.fuel = FUEL;
      probe.late?.('start');
      try {
        world.call(work, []);
      } catch (e) {
        fileError(`unhandled: ${asMsg(e)}`);
      }
      probe.late?.('end');
    }
  };

  /**
   * A test can end with more than one error: its own, and one from a hook
   * that ran after it. The runner keeps them all (measured on vitest 5.1).
   * The result is an assertion failure only when every one of them is.
   */
  const outcome = (t: TestTask, errors: Thrown[]) => {
    probe.testEnd?.(
      t.info,
      errors.some((e) => e.kind === 'timeout'),
    );
    const kind = errors.every((e) => e.kind === 'assert')
      ? 'assert'
      : errors.some((e) => e.kind === 'timeout')
        ? 'timeout'
        : 'error';
    const failed = errors.length > 0;
    if (t.info.mode === 'fails')
      put(
        t,
        failed
          ? { s: 'pass' }
          : { s: 'fail', kind: 'error', msg: 'Expect test to fail' },
      );
    else
      put(
        t,
        failed
          ? { s: 'fail', kind, msg: errors.map((e) => e.msg).join(' | ') }
          : { s: 'pass' },
      );
  };

  const guarded = (run: () => void): Thrown | undefined => {
    try {
      run();
      return undefined;
    } catch (e) {
      return e instanceof Thrown ? e : new Thrown('error', asMsg(e));
    }
  };

  /**
   * A function that a `beforeEach` or a `beforeAll` hook returns is a
   * cleanup: the runner calls it, with nothing, once the after-hooks of the
   * same kind are through, the last one returned first. A failing
   * after-hook leaves the cleanups uncalled, and a failing cleanup the ones
   * still to come; a value that is no function is dropped (measured on
   * vitest 5.1).
   */
  /** A thenable handed back to the runner is waited for, which runs its `then`. The toy drops it. */
  const thenable = (returned: Value) => {
    if (
      typeof returned === 'object' &&
      returned.k === 'obj' &&
      (returned.props.has('then') ||
        returned.cls?.item.methods.some((m) => m.key === 'then'))
    )
      probe.outside?.('a thenable handed back to the runner');
  };
  const keep = (cleanups: Value[], returned: Value) => {
    thenable(returned);
    if (
      typeof returned === 'object' &&
      (returned.k === 'fn' || returned.k === 'builtin' || returned.k === 'cls')
    )
      cleanups.unshift(returned);
  };

  /** What the runner hands a test or a hook as its first argument: an object of its own. */
  const context = (): Value => ({ k: 'obj', props: new Map(), runner: true });

  const runTest = (t: TestTask, before: Value[], after: Value[]) => {
    world.fuel = FUEL;
    probe.testStart?.(t.info);
    const once = () => {
      const errors: Thrown[] = [];
      // One context for the test and every hook around it.
      const ctx = context();
      const attempt = (run: () => void) => {
        const e = guarded(run);
        if (e) errors.push(e);
        return e;
      };
      const cleanups: Value[] = [];
      for (const h of before)
        if (errors.length === 0)
          attempt(() => keep(cleanups, world.call(h, [ctx])));
      if (errors.length === 0)
        attempt(() =>
          thenable(world.call(t.fn, [t.arg === undefined ? ctx : t.arg])),
        );
      for (const h of after)
        if (attempt(() => thenable(world.call(h, [ctx])))) return errors;
      for (const c of cleanups) if (attempt(() => world.call(c, []))) break;
      return errors;
    };
    const errors = once();
    if (
      o.confirmInPlace &&
      errors.length > 0 &&
      errors.every((e) => e.kind === 'assert')
    )
      once();
    outcome(t, errors);
    drain();
  };

  /** Tests the runner runs together: each goes on until its next `await`, then the next one has a turn. */
  const runBatch = (members: TestTask[], before: Value[], after: Value[]) => {
    world.fuel = FUEL * members.length;
    type Running = {
      t: TestTask;
      step: () => boolean;
      errors: Thrown[];
      cleanups: Value[];
      ctx: Value;
    };
    const running: Running[] = [];
    const close = (r: Running) => {
      const attempt = (run: () => void) => {
        const late = guarded(run);
        if (late) r.errors.push(late);
        return late;
      };
      if (!after.some((h) => attempt(() => world.call(h, [r.ctx]))))
        r.cleanups.some((c) => attempt(() => world.call(c, [])));
      outcome(r.t, r.errors);
    };
    for (const t of members) {
      probe.testStart?.(t.info);
      const ctx = context();
      const r: Running = {
        t,
        ctx,
        step: world.stepper(t.fn, [t.arg === undefined ? ctx : t.arg]),
        errors: [],
        cleanups: [],
      };
      for (const h of before) {
        if (r.errors.length > 0) break;
        const e = guarded(() => keep(r.cleanups, world.call(h, [r.ctx])));
        if (e) r.errors.push(e);
      }
      if (r.errors.length > 0) close(r);
      else running.push(r);
    }
    // A test that is over gets its after-hooks only once the others have
    // had their turn: the runner comes back to it later than they resume.
    while (running.length > 0) {
      const over: Running[] = [];
      for (const r of [...running]) {
        let done = false;
        const e = guarded(() => void (done = r.step()));
        if (e) r.errors.push(e);
        if (!done && !e) continue;
        running.splice(running.indexOf(r), 1);
        over.push(r);
      }
      over.forEach(close);
    }
    drain();
  };

  const phase = (
    s: Suite,
    hooks: Value[],
    which: 'before' | 'after',
    chain: number[],
    cleanups: Value[],
  ): string | undefined => {
    if (hooks.length === 0 && (which === 'before' || cleanups.length === 0))
      return undefined;
    let failed: string | undefined;
    probe.hookStart?.(s.path, which, chain);
    world.inAll = true;
    for (const h of hooks) {
      world.fuel = FUEL;
      try {
        // vitest reads the first parameter of a `beforeAll` or `afterAll`
        // callback as a list of fixtures when the hook is about to run:
        // anything but an object pattern fails it (measured on vitest 5.1).
        const first =
          typeof h === 'object' && h.k === 'fn' ? h.node.params[0] : undefined;
        if (first && !first.pattern)
          fail(
            'the 1st argument inside a fixture must use object destructuring pattern',
          );
        // A pattern that names something asks for a fixture, and a bare
        // all-hook has none to give (measured on vitest 5.1).
        if (first?.pattern?.length)
          fail('the hook uses fixtures but has no access to context');
        if (first?.def)
          probe.outside?.('a default on the first parameter of an all-hook');
        if (typeof h === 'object' && h.k === 'fn' && h.node.params.length > 1)
          probe.outside?.('a second parameter on an all-hook');
        const returned = world.call(h, [context()]);
        if (which === 'before') keep(cleanups, returned);
      } catch (e) {
        failed = `${which === 'before' ? 'beforeAll' : 'afterAll'}: ${asMsg(e)}`;
        break;
      }
    }
    if (which === 'after' && failed === undefined)
      for (const c of cleanups) {
        world.fuel = FUEL;
        try {
          world.call(c, []);
        } catch (e) {
          failed = `afterAll: ${asMsg(e)}`;
          break;
        }
      }
    world.inAll = false;
    probe.hookEnd?.();
    drain();
    return failed;
  };

  const runSuite = (
    s: Suite,
    before: Value[],
    after: Value[],
    above: number[],
  ) => {
    const chain = [...above, s.id];
    const mine = tests(s);
    if (!active(s)) {
      for (const t of mine) if (reported(t)) put(t, { s: 'skip' });
      return;
    }
    const cleanups: Value[] = [];
    const broken = phase(s, s.hooks.beforeAll, 'before', chain, cleanups);
    if (broken !== undefined) fileError(broken);
    const each = [...before, ...s.hooks.beforeEach];
    const eachAfter = [...[...s.hooks.afterEach].reverse(), ...after];
    const together = new Map<number, TestTask[]>();
    for (const t of s.tasks) {
      if (t.kind === 'suite') {
        if (broken === undefined) runSuite(t, each, eachAfter, chain);
        else for (const x of tests(t)) if (reported(x)) put(x, { s: 'skip' });
      } else if (!reported(t)) continue;
      else if (!willRun(t) || broken !== undefined) put(t, { s: 'skip' });
      else if (t.info.batch === undefined) runTest(t, each, eachAfter);
      else if (!together.has(t.info.batch)) {
        const members = s.tasks.filter(
          (x): x is TestTask =>
            x.kind === 'test' && x.info.batch === t.info.batch && willRun(x),
        );
        together.set(t.info.batch, members);
        runBatch(members, each, eachAfter);
      }
    }
    const late = phase(
      s,
      [...s.hooks.afterAll].reverse(),
      'after',
      chain,
      cleanups,
    );
    if (late !== undefined) fileError(late);
    if (mine.length === 0 && !mayBeEmpty)
      fileError(`no test found in suite ${s.path.join(' > ')}`);
  };

  try {
    runSuite(world.root, [], [], []);
  } catch (e) {
    fileError(asMsg(e));
  }
  report.tests.sort((a, b) => a.test.ordinal - b.test.ordinal);
  return report;
}

/** Runs every spec once with open expectations and writes the observed values in. */
export function settle(p: Program): Program {
  const holes = new Map<number, Value>();
  for (const spec of p.specs) runSpec(p, spec, {}, undefined, holes);
  const fill = (e: Expr): Expr => {
    if (e.t !== 'hole') return e;
    const v = holes.get(e.id);
    if (typeof v === 'number') return { t: 'num', v };
    if (typeof v === 'string') return { t: 'str', v };
    return holes.has(e.id) && v === undefined
      ? { t: 'undef' }
      : { t: 'str', v: '<opaque>' };
  };
  // Not through JSON: NaN and the infinities do not survive it.
  const copy = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(copy);
    if (typeof v !== 'object' || v === null) return v;
    if ((v as { t?: string }).t === 'hole') return fill(v as Expr);
    return Object.fromEntries(
      Object.entries(v).map(([key, x]) => [key, copy(x)]),
    );
  };
  return copy(p) as Program;
}

/**
 * Why the reference's answer for this program is no evidence about the real
 * thing, or undefined: some run of it reached what the toy gives a meaning
 * of its own.
 */
export function outside(p: Program): string | undefined {
  let why: string | undefined;
  for (const spec of p.specs)
    runSpec(p, spec, { outside: (w) => void (why ??= w) });
  return why;
}
