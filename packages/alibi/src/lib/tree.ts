import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { NamedFile } from './addon';
import type { Atom, Verdict } from './forms';
import type {
  Code,
  FileSummary,
  Fn,
  Glob,
  Item,
  Places,
  Ref,
  Statement,
  SuiteReg,
  TestReg,
} from './summary';

export type Target =
  | { k: 'file'; path: string }
  | { k: 'package'; name: string; key: string; inlined: boolean }
  | { k: 'other'; path: string; query: string; hash: string }
  | { k: 'missing' };

export type TreeFacts = {
  /**
   * `loader`: a module's namespace is an object the loader builds: its names come in the order written, a
   * test can put a property on it, and of two `export *` that give one name the first wins.
   * `native`: the language's own: names sorted, nothing can be put on it, and a name two `export *` give
   * differently is not exported.
   */
  namespaces: 'loader' | 'native';
  /** Files a module names beyond its imports count: `Project.named` answers for each, and a name it does not hold makes the module run whole. */
  named: boolean;
  /** A registration made by a call on a call's result, `it.each(table)(...)`, is located one character early, on the `)` of the first call. */
  callOnCallEarly: boolean;
};

/** The facts of a run vitest loads from source. */
export const SOURCE_FACTS: TreeFacts = {
  namespaces: 'loader',
  named: false,
  callOnCallEarly: false,
};

export type Project = {
  files: Map<string, FileSummary | 'does not parse'>;
  resolve: Map<string, Target>;
  specs: string[];
  setup: string[];
  facts: TreeFacts;
  /** The files each `import.meta.glob` matches, sorted; key: the importing path, a newline, the pattern (a list of patterns as JSON). */
  globs?: Map<string, string[]>;
  /** The key of the environment a record is valid for. */
  env?: string;
  /** Every file path under the root, of any extension, where a `__mocks__` file is looked for; else the keys of `files`. */
  listing?: readonly string[];
  /**
   * The files a plugin read while the last run transformed a module, by the module's path: each an import of
   * the module that is not source, its target in `resolve` under the module's path and the file's.
   */
  reads?: Map<string, string[]>;
  /**
   * When the facts say `named`: each file a module names through an edges hook, by the naming file's path, a
   * newline, the hook's `id`, a newline, the name as written. A file of the tree whose names are not all here runs
   * whole, as one that names an opaque file.
   */
  named?: Map<string, NamedFile>;
  /** Where the build resolved packages to files: the file a `package` target was resolved to, absolute, by the key `resolve` takes. */
  installed?: Map<string, string>;
};

/**
 * What one file says that decides where a bundler puts the modules a build reaches: each static and dynamic
 * specifier in order with the key it resolves to, its imports and exports, and for each top-level statement
 * the names its code refers to.
 */
export type LayoutFile = {
  path: string;
  state: 'module' | 'does not parse' | 'missing';
  loads: [spec: string, target: string][];
  dynamic: [spec: string, target: string][];
  imports: string[];
  exports: string[];
  uses: string[];
};

/** The spec and setup files a build is made of, and every file they reach, in path order. */
export type Layout = { specs: string[]; setup: string[]; files: LayoutFile[] };

/**
 * A statement of an import cycle's member that reads across the cycle while its module loads: the file and
 * line, the name read and the member it reaches; `reads` and `from` absent where what it reads cannot be told.
 */
export type Hazard = {
  file: string;
  line: number;
  reads: string | undefined;
  from: string | undefined;
};

export type Unit = {
  id: string;
  text: string;
  deps: string[];
  expands: string[];
};

type Info = {
  path: string;
  s: FileSummary;
  load: Unit;
  regs: Unit;
  loadText: string[];
  order: string[];
  sequence: string[];
  imports: Map<string, { from: string; imported: string }>;
};

type Ctx = { m: Info; unit: Unit; path: string };

type Tokens = (string | Tokens)[];

type Declared = { path: string; local: string };

const ALWAYS = '/* alibi-always-run */ ';
const PURE = '/* @__PURE__ */ ';
const PKG = 'pkg:';

/**
 * What the key of a file a plugin read starts with, before its path and query: no path holds a NUL, so a read is
 * never the key of the module of the same path.
 */
export const READ = '\0read:';

/** The path and query of a read's key; any other key as it is. */
export const plainKey = (key: string) =>
  key.startsWith(READ) ? key.slice(READ.length) : key;

const MOCKS = '__mocks__';
const BARE = /^(?![a-zA-Z]:)[\w@](?!.*:\/\/)/;
const PREFIXED = new Set([
  'node:sea',
  'node:sqlite',
  'node:test',
  'node:test/reporters',
]);

/** The name the runner looks a package's mock up by: `node:` dropped except where the builtin needs it. */
const external = (spec: string) =>
  spec.startsWith('node:') && !PREFIXED.has(spec) ? spec.slice(5) : spec;

const bareName = (name: string) => posix.basename(name, posix.extname(name));

/** JSON of a value with its keys sorted: a summary read back from the store has them sorted. */
const stableJson = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) =>
    v === null || typeof v !== 'object' || Array.isArray(v)
      ? v
      : Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        ),
  );

export const testName = (path: string[]) => path.join(' > ');

/** The literal specifiers of every `import()` in these items, in the order they are written. */
function dynamicSpecifiers(items: readonly Item[]): string[] {
  const out: string[] = [];
  const visit = (x: unknown): void => {
    if (Array.isArray(x)) return x.forEach(visit);
    if (typeof x !== 'object' || x === null) return;
    const r = x as Partial<Ref>;
    if (r.k === 'dyn' && typeof r.from === 'string') out.push(r.from);
    else Object.values(x).forEach(visit);
  };
  visit(items);
  return out;
}

/** The names a reference can lead a bundler to another statement or module through. */
const refName = (r: Partial<Ref>): string | undefined =>
  r.k === 'top' && typeof r.name === 'string'
    ? `top:${r.name}`
    : r.k === 'imp' && typeof r.local === 'string'
      ? `imp:${r.local}`
      : r.k === 'member' &&
          typeof r.local === 'string' &&
          typeof r.name === 'string'
        ? `member:${r.local}.${r.name}`
        : undefined;

/**
 * What a top-level statement refers to, nested functions included, sorted; with its writing when it refers
 * to something and is neither a function nor a decorated class (which the compiler always keeps), since
 * whether a bundler keeps an unused one follows its shape.
 */
function uses(item: Item, decorated: ReadonlySet<string>): string[] {
  if (
    item.t !== 'decl' &&
    item.t !== 'func' &&
    item.t !== 'class' &&
    item.t !== 'stmt'
  )
    return [];
  const refs = new Set<string>();
  const visit = (x: unknown): void => {
    if (Array.isArray(x)) return x.forEach(visit);
    if (typeof x !== 'object' || x === null) return;
    const name = refName(x as Partial<Ref>);
    if (name !== undefined) refs.add(name);
    else Object.values(x).forEach(visit);
  };
  visit(item.code);
  if (item.t === 'func') visit(item.fn);
  if (item.t === 'stmt') visit(item.reg);
  const names =
    item.t === 'decl' ? item.names : item.t === 'stmt' ? [] : [item.name];
  const kept =
    item.t === 'func' || (item.t === 'class' && decorated.has(item.name));
  const shape = refs.size > 0 && !kept ? item.text : '';
  return [JSON.stringify([item.t, names, [...refs].sort(), shape])];
}

/** The key `Project.globs` holds a glob's files under: the importing path, a newline, the pattern (a list as JSON). */
export const globKey = (path: string, g: Pick<Glob, 'patterns'>) =>
  `${path}\n${g.patterns?.length === 1 ? g.patterns[0] : JSON.stringify(g.patterns ?? null)}`;

/** Phase 2: the units, load programs and closures of a project, from its summaries. */
export class Tree {
  readonly units = new Map<string, Unit>();
  /** The unit of every function that has one, by `${path}:${start}`. */
  readonly fnUnit = new Map<string, string>();
  /** The unit of every callback handed to a `test` registration, by `${path}:${start}`. */
  readonly regTest = new Map<string, string>();
  /** The key of every binding declared directly in a `describe` body, by `${path}:${start}` of its identifier. */
  readonly suiteLocal = new Map<string, string>();
  /** Registration callbacks marked to run every time. */
  readonly always = new Set<string>();
  /** The callback of every `describe` registration, by `${path}:${start}`. */
  readonly suiteBody = new Set<string>();
  private readonly marks = new Map<string, boolean>();
  private readonly mods = new Map<string, Info>();
  private readonly reach = new Map<string, Set<string>>();
  private readonly targets = new Map<string, Target>();
  private readonly mocked = new Set<string>();
  private unreadableMock = false;
  private readonly placed = new Map<
    string,
    { kind: 'test' | 'describe'; callback: string }[]
  >();
  private watched: Set<string> | undefined;
  private listed: Set<string> | undefined;
  private folders: Map<string, Set<string>> | undefined;
  private readonly redirected = new Map<string, string[]>();
  private readonly mockLines = new Map<string, string>();
  private readonly unknownMock = new Set<string>();
  private readonly dynamic = new Map<string, string[]>();
  private readonly whole = new Map<string, boolean>();

  constructor(readonly p: Project) {
    for (const [path, s] of p.files)
      if (s !== 'does not parse') this.index(path, s);
    for (const info of this.mods.values()) {
      if (info.s.unreadableMock) this.unreadableMock = true;
      for (const spec of info.s.mocks)
        this.mocked.add(this.key(info.path, spec));
    }
    for (const info of this.mods.values()) this.split(info);
  }

  private index(path: string, s: FileSummary) {
    this.mods.set(path, {
      path,
      s,
      load: { id: `load:${path}`, text: '', deps: [], expands: [] },
      regs: { id: `regs:${path}`, text: '', deps: [], expands: [] },
      loadText: [],
      order: [],
      sequence: [],
      imports: new Map(s.imports.map((i) => [i.local, i])),
    });
  }

  /** The key a specifier of a file resolves to: a path, `pkg:` and a name, a path and query, or `missing:`. */
  private key(from: string, spec: string): string {
    const t = this.p.resolve.get(`${from}\n${spec}`) ?? { k: 'missing' };
    const key =
      t.k === 'file'
        ? t.path
        : t.k === 'package'
          ? `${PKG}${t.name}`
          : t.k === 'other'
            ? `${t.path}${t.query}`
            : `missing:${spec}`;
    if (t.k !== 'file' && !this.targets.has(key)) this.targets.set(key, t);
    return key;
  }

  /** The key of a file the module `from` read (an entry of `Project.reads`): a read's key, or `missing:`. */
  private readKey(from: string, file: string): string {
    const t = this.p.resolve.get(`${from}\n${file}`) ?? { k: 'missing' };
    const key =
      t.k === 'other' ? `${READ}${t.path}${t.query}` : `missing:${file}`;
    if (!this.targets.has(key)) this.targets.set(key, t);
    return key;
  }

  private readsOf(key: string): string[] {
    return (this.p.reads?.get(key) ?? []).map((f) => this.readKey(key, f));
  }

  private target(key: string): Target {
    return this.targets.get(key) ?? { k: 'file', path: key };
  }

  /**
   * The keys the module's own text leads to that the code a pipeline serves for it imports: its imports, its
   * literal `import()`s and every glob's matches; no mock, no `__mocks__` file, no read. None for a key that is no
   * module.
   */
  ownEdges(path: string): Set<string> {
    const m = this.mods.get(path);
    if (m === undefined) return new Set();
    return new Set([
      ...[...m.s.loads, ...dynamicSpecifiers(m.s.items)].map((spec) =>
        this.key(path, spec),
      ),
      ...m.s.globs.flatMap((_, n) => this.matches(m, n)),
    ]);
  }

  /** The files some module takes whole, by their bytes: what a plugin read, an import that is not source. */
  wholeFiles(): Set<string> {
    const out = new Set<string>();
    for (const t of this.p.resolve.values())
      if (t.k === 'other') out.add(t.path);
    return out;
  }

  private edges(m: Info): string[] {
    const out = m.s.loads.map((spec) => this.key(m.path, spec));
    for (let n = m.s.globs.length - 1; n >= 0; n--) {
      const g = m.s.globs[n];
      if (g?.eager) out.splice(g.at, 0, ...this.matches(m, n));
    }
    return [...out, ...this.redirects(m), ...this.readsOf(m.path)];
  }

  /** Every key the module's own text leads the tree to: its imports, `import()`s, globs' matches and mock files. */
  expected(path: string): Set<string> {
    const m = this.mods.get(path);
    if (m === undefined) return new Set();
    const specs = new Set([...m.s.loads, ...m.s.mocks]);
    const visit = (x: unknown): void => {
      if (Array.isArray(x)) return x.forEach(visit);
      if (typeof x !== 'object' || x === null) return;
      const from = (x as Record<string, unknown>)['from'];
      if (typeof from === 'string') specs.add(from);
      Object.values(x).forEach(visit);
    };
    visit(m.s);
    return new Set([
      ...[...specs].map((spec) => this.key(path, spec)),
      ...m.s.globs.flatMap((_, n) => this.matches(m, n)),
      ...this.redirects(m),
    ]);
  }

  /**
   * The files a glob of the file matches, as `Project.globs` gives them; one `Project.resolve` holds for the
   * importer is resolved. None for a glob it gives none for, or one whose arguments are no literals: a file
   * that loads it runs whole.
   */
  private matches(m: Info, n: number): string[] {
    const g = m.s.globs[n];
    const found = g && !g.unreadable && this.p.globs?.get(globKey(m.path, g));
    if (!found) return [];
    return found.map((x) =>
      this.p.resolve.has(`${m.path}\n${x}`) ? this.key(m.path, x) : x,
    );
  }

  private list(): Set<string> {
    return (this.listed ??= new Set(this.p.listing ?? this.p.files.keys()));
  }

  /** The names right inside a folder of the listing. */
  private folder(dir: string): Iterable<string> {
    if (this.folders === undefined) {
      const folders = new Map<string, Set<string>>();
      for (const path of this.list()) {
        const parts = path.split('/');
        for (let i = 0; i < parts.length; i++) {
          const at = i === 0 ? '.' : parts.slice(0, i).join('/');
          const names = folders.get(at) ?? new Set<string>();
          names.add(parts[i]!);
          folders.set(at, names);
        }
      }
      this.folders = folders;
    }
    return this.folders.get(dir) ?? [];
  }

  /** What the runner's lookup in a mock folder finds: a file of that name with any extension, or a folder's `index`. */
  private found(dir: string, base: string): string[] {
    const out: string[] = [];
    for (const name of this.folder(dir)) {
      if (bareName(name) !== base) continue;
      const path = dir === '.' ? name : `${dir}/${name}`;
      if (this.list().has(path)) out.push(path);
      else out.push(...this.found(path, 'index'));
    }
    return out.sort();
  }

  private rootMock(path: string): string[] {
    return this.found(
      posix.join(MOCKS, posix.dirname(path)),
      posix.basename(path),
    );
  }

  /**
   * The `__mocks__` files the runner can load for a mock with no factory: beside a file of the project, the
   * same name; for a package, a builtin or an import that does not resolve, any extension under the root's
   * `__mocks__`; a bare import of a file tries that first. `undefined` where the lookup is not followed.
   */
  private mockFiles(from: string, spec: string): string[] | undefined {
    const t = this.p.resolve.get(`${from}\n${spec}`) ?? { k: 'missing' };
    if (t.k === 'other' && t.query !== '') return undefined;
    const local = t.k === 'file' || t.k === 'other' ? t.path : undefined;
    if (local === undefined || local.split('/').includes('node_modules'))
      return this.rootMock(external(spec));
    if (BARE.test(spec)) {
      const root = this.rootMock(spec);
      if (root.length > 0) return root;
    }
    const beside = posix.join(
      posix.dirname(local),
      MOCKS,
      posix.basename(local),
    );
    return this.list().has(beside) ? [beside] : [];
  }

  /** The `__mocks__` files the module's mocks can load, which load wherever the mocks apply. */
  private redirects(m: Info): string[] {
    const have = this.redirected.get(m.path);
    if (have) return have;
    const out = new Set<string>();
    for (const spec of m.s.redirects) {
      const found = this.mockFiles(m.path, spec);
      if (found === undefined) this.unknownMock.add(m.path);
      else found.forEach((f) => out.add(f));
    }
    const list = [...out].sort();
    this.redirected.set(m.path, list);
    return list;
  }

  /** The text of everything a `__mocks__` file's exports lead to: what a test reads through the mocked module. */
  private mockLine(path: string): string {
    let line = this.mockLines.get(path);
    if (line === undefined) {
      line = createHash('sha256')
        .update(JSON.stringify([...this.closure([], [path], [])].sort()))
        .digest('hex');
      this.mockLines.set(path, line);
    }
    return line;
  }

  /** What the module decides loads in a way no reading of the files follows: a file that can load it runs whole. */
  private unfollowed(m: Info): boolean {
    return (
      m.s.lateMock ||
      m.s.unreadableMock ||
      m.s.globs.some(
        (g) =>
          g.unreadable || this.p.globs?.get(globKey(m.path, g)) === undefined,
      ) ||
      this.redirects(m).some((r) => !this.mods.has(r)) ||
      this.unknownMock.has(m.path) ||
      this.unfollowedNamed(m)
    );
  }

  /** The names the module's hooks give, in order of the hook's `id` and then of the file. */
  private namesOf(m: Info): { id: string; name: string }[] {
    const by = m.s.named ?? {};
    return Object.keys(by)
      .sort()
      .flatMap((id) => by[id]!.names.map((name) => ({ id, name })));
  }

  /** The files the module names, as the project has them; `undefined` for one it does not have. */
  private namedOf(m: Info): (NamedFile | undefined)[] {
    if (!this.p.facts.named) return [];
    return this.namesOf(m).map(({ id, name }) =>
      this.p.named?.get(`${m.path}\n${id}\n${name}`),
    );
  }

  /** When the facts say `named`: the module names a file it cannot read the name of, one the project does not have, or an opaque one. */
  private unfollowedNamed(m: Info): boolean {
    if (!this.p.facts.named || m.s.named === undefined) return false;
    return (
      Object.values(m.s.named).some((n) => n.unreadable) ||
      this.namedOf(m).some((r) => r === undefined || r.opaque)
    );
  }

  /** What a module can load while it runs: the targets of its literal `import()` and its globs' matches. */
  private later(m: Info): string[] {
    const have = this.dynamic.get(m.path);
    if (have) return have;
    const out: string[] = [];
    const visit = (x: unknown): void => {
      if (Array.isArray(x)) return x.forEach(visit);
      if (typeof x !== 'object' || x === null) return;
      const r = x as Partial<Ref>;
      if (r.k === 'dyn' && typeof r.from === 'string')
        out.push(this.key(m.path, r.from));
      else if (r.k === 'glob' && typeof r.n === 'number')
        out.push(...this.matches(m, r.n));
      else Object.values(x).forEach(visit);
    };
    visit(m.s.items);
    this.dynamic.set(m.path, out);
    return out;
  }

  private add(unit: Unit): Unit {
    let id = unit.id;
    for (let n = 1; this.units.has(id); n++) id = `${unit.id}~${n}`;
    unit.id = id;
    this.units.set(id, unit);
    return unit;
  }

  private cyclic(from: string, to: string): boolean {
    const reachOf = (start: string): Set<string> => {
      const have = this.reach.get(start);
      if (have) return have;
      const seen = new Set<string>();
      const todo = [start];
      while (todo.length) {
        const at = todo.pop()!;
        const m = this.mods.get(at);
        for (const next of m ? this.edges(m) : []) {
          if (!seen.has(next)) {
            seen.add(next);
            todo.push(next);
          }
        }
      }
      this.reach.set(start, seen);
      return seen;
    };
    return reachOf(to).has(from);
  }

  /** Reading an import of that module cannot throw or run code. */
  /** A read of an import cannot throw or run code: every module the read names lead through is settled. */
  private settled(m: Info, spec: string): boolean {
    const key = this.key(m.path, spec);
    const read = m.s.imports.filter((i) => i.from === spec);
    if (read.length === 0)
      return this.space(key).every((k) => this.settledWith(m, k));
    return read.every((i) =>
      (i.imported === '*' ? this.space(key) : this.way(key, i.imported)).every(
        (k) => this.settledWith(m, k),
      ),
    );
  }

  /** One module, as the importer sees it: not mocked, no unreadable mock, no inlined package, no CommonJS file, no cycle. */
  private settledWith(m: Info, key: string): boolean {
    if (this.unreadableMock || this.mocked.has(key)) return false;
    const t = this.target(key);
    if (t.k === 'package') return !t.inlined;
    if (t.k !== 'file') return true;
    return !this.cyclic(m.path, key) && this.mods.get(key)?.s.commonJs !== true;
  }

  private holds(v: Verdict, m: Info, open = new Set<string>()): boolean {
    return v !== false && v.every((a) => this.atom(a, m, open));
  }

  private atom(a: Atom, m: Info, open: Set<string>): boolean {
    if (a.k === 'settled') return this.settled(m, a.from);
    const from = this.key(m.path, a.from);
    if (!this.way(from, a.name).every((k) => this.settledWith(m, k)))
      return false;
    const hit = this.declared(from, a.name);
    if (hit === undefined) return false;
    const there = this.mods.get(hit.path);
    if (!there) return false;
    if (a.k === 'class') {
      const c = there.s.classes.find((x) => x.name === hit.local);
      return c !== undefined && !c.assigned && !c.decorated;
    }
    const c = there.s.consts.find((x) => x.name === hit.local);
    const key = `${hit.path}#${hit.local}`;
    if (c === undefined || open.has(key)) return false;
    open.add(key);
    const is = this.holds(c.verdict, there, open);
    open.delete(key);
    return is;
  }

  /** Every module a name's way passes: each re-export and star, the module an exported import comes from, and the home. */
  private way(path: string, name: string): string[] {
    const seen = new Set<string>();
    const modules = new Set<string>();
    const visit = (path: string, name: string): void => {
      const k = `${path}#${name}`;
      if (seen.has(k)) return;
      seen.add(k);
      modules.add(path);
      const m = this.mods.get(path);
      if (!m) return;
      const own = m.s.exports.find((e) => e.k !== 'star' && e.name === name);
      if (own === undefined) {
        for (const e of m.s.exports)
          if (e.k === 'star') visit(this.key(path, e.from), name);
        return;
      }
      if (own.k === 'from') visit(this.key(path, own.from), own.imported);
      else if (own.k === 'ns')
        this.space(this.key(path, own.from)).forEach((x) => modules.add(x));
      else if (own.k === 'import') {
        const via = m.imports.get(own.local);
        if (via === undefined) return;
        const key = this.key(path, via.from);
        if (via.imported === '*')
          this.space(key).forEach((x) => modules.add(x));
        else visit(key, via.imported);
      }
    };
    visit(path, name);
    return [...modules];
  }

  /** Every module a namespace is made of: the module and everything its exports lead to. */
  private space(path: string): string[] {
    const modules = new Set<string>([path]);
    const todo = [path];
    while (todo.length) {
      const m = this.mods.get(todo.pop() ?? '');
      if (!m) continue;
      for (const e of m.s.exports) {
        const from =
          e.k === 'star' || e.k === 'from' || e.k === 'ns'
            ? e.from
            : e.k === 'import'
              ? m.imports.get(e.local)?.from
              : undefined;
        if (from === undefined) continue;
        const key = this.key(m.path, from);
        if (!modules.has(key)) {
          modules.add(key);
          todo.push(key);
        }
      }
    }
    return [...modules];
  }

  /**
   * The declaration an exported name of a module ends at, when every way to it ends at the same one.
   * `export *` never brings `default`.
   */
  private declared(path: string, name: string): Declared | undefined {
    const memo = new Map<string, Declared | undefined>();
    const open = new Set<string>();
    let cyclic = false;
    const go = (path: string, name: string): Declared | undefined => {
      const k = `${path}#${name}`;
      if (open.has(k)) {
        cyclic = true;
        return undefined;
      }
      if (memo.has(k)) return memo.get(k);
      open.add(k);
      const found = this.declaredStep(path, name, go);
      open.delete(k);
      memo.set(k, found);
      return found;
    };
    const found = go(path, name);
    return cyclic ? this.declaredPaths(path, name) : found;
  }

  private declaredStep(
    path: string,
    name: string,
    next: (path: string, name: string) => Declared | undefined,
  ): Declared | undefined {
    const m = this.mods.get(path);
    if (!m) return undefined;
    for (const e of m.s.exports) {
      if (e.k === 'star' || e.name !== name) continue;
      if (e.k === 'local') return { path, local: e.local };
      if (e.k === 'from') return next(this.key(path, e.from), e.imported);
      if (e.k === 'ns') return undefined;
      const via = m.imports.get(e.local);
      return via === undefined || via.imported === '*'
        ? undefined
        : next(this.key(path, via.from), via.imported);
    }
    if (name === 'default') return undefined;
    const found = m.s.exports.flatMap((e) => {
      if (e.k !== 'star') return [];
      const hit = next(this.key(path, e.from), name);
      return hit ? [hit] : [];
    });
    return new Set(found.map((f) => `${f.path}#${f.local}`)).size === 1
      ? found[0]
      : undefined;
  }

  /** The same answer walked way by way: needed only where a cycle of stars makes it depend on the way. */
  private declaredPaths(
    path: string,
    name: string,
    seen = new Set<string>(),
  ): Declared | undefined {
    if (seen.has(`${path}#${name}`)) return undefined;
    seen.add(`${path}#${name}`);
    const m = this.mods.get(path);
    if (!m) return undefined;
    for (const e of m.s.exports) {
      if (e.k === 'star' || e.name !== name) continue;
      if (e.k === 'local') return { path, local: e.local };
      if (e.k === 'from')
        return this.declaredPaths(this.key(path, e.from), e.imported, seen);
      if (e.k === 'ns') return undefined;
      const via = m.imports.get(e.local);
      return via === undefined || via.imported === '*'
        ? undefined
        : this.declaredPaths(this.key(path, via.from), via.imported, seen);
    }
    if (name === 'default') return undefined;
    const found = m.s.exports.flatMap((e) => {
      if (e.k !== 'star') return [];
      const hit = this.declaredPaths(
        this.key(path, e.from),
        name,
        new Set(seen),
      );
      return hit ? [hit] : [];
    });
    return new Set(found.map((f) => `${f.path}#${f.local}`)).size === 1
      ? found[0]
      : undefined;
  }

  private ref(r: Ref, c: Ctx) {
    const { m, unit } = c;
    const top = (name: string) => unit.deps.push(`decl:${m.path}#${name}`);
    const imp = (local: string) => {
      unit.deps.push(`imp:${m.path}#${local}`);
      const via = m.imports.get(local);
      if (via?.imported === '*') unit.expands.push(this.key(m.path, via.from));
    };
    switch (r.k) {
      case 'top':
        return top(r.name);
      case 'imp':
        return imp(r.local);
      case 'member': {
        const via = m.imports.get(r.local);
        unit.deps.push(`imp:${m.path}#${r.local}`);
        if (via) {
          const from = this.key(m.path, via.from);
          const way = this.chain(from, r.name);
          unit.deps.push(...way);
          unit.expands.push(...this.unexported(from, way));
        }
        return;
      }
      case 'dyn':
        unit.expands.push(this.key(m.path, r.from));
        return;
      case 'glob':
        unit.expands.push(...this.matches(m, r.n));
        return;
      case 'jsx':
        m.s.tops.forEach(top);
        m.imports.forEach((_, local) => imp(local));
        return;
    }
  }

  private code(code: Code, c: Ctx, units: Unit[] = [c.unit]) {
    for (const unit of units)
      for (const r of code.refs) this.ref(r, { ...c, unit });
    for (const f of code.fns) this.fn(f, c);
  }

  private fn(f: Fn, c: Ctx, name = f.name): Unit {
    const unit = this.add({
      id: `fn:${c.path}${name}`,
      text: f.text,
      deps: [],
      expands: [],
    });
    this.fnUnit.set(`${c.m.path}:${f.at}`, unit.id);
    this.code(f, { m: c.m, unit, path: `${unit.id.slice(3)}/` });
    return unit;
  }

  /** A declaration's unit. A name declared by more than one statement leads to each of them. */
  private decl(m: Info, name: string, text: string): Unit {
    const id = `decl:${m.path}#${name}`;
    const first = this.units.get(id);
    const unit = this.add({ id, text, deps: [], expands: [] });
    if (first) first.deps.push(unit.id);
    return unit;
  }

  private split(m: Info) {
    const base: Ctx = { m, unit: m.load, path: `${m.path}#` };
    const spec = this.p.specs.includes(m.path);
    const chosen = (r: TestReg | SuiteReg | undefined) =>
      r !== undefined && spec && this.holds(r.conditions, m) ? r : undefined;
    const suiteScope = (
      body: (Item | Statement)[],
      c: Ctx,
      suite: string[],
      always: boolean,
      order: Tokens,
    ) => {
      const bodies: (() => void)[] = [];
      for (const s of body) {
        const top = suite.length === 0;
        const reg = chosen('reg' in s ? s.reg : undefined);
        if (reg === undefined) {
          if (top) this.item(s as Item, m, base, order);
          else {
            m.loadText.push(`${testName(suite)}: ${s.text}`);
            order.push('s');
            this.code((s as Statement).code, c);
          }
          continue;
        }
        const marked = always || reg.mark;
        const placed = reg.refers ? ` @${m.loadText.length}` : '';
        const prefix = `${marked ? ALWAYS : ''}${reg.pure ? PURE : ''}`;
        if (reg.kind === 'test') {
          const header = `${prefix}${reg.head}${placed}`;
          const unit = this.fn(reg.fn, c, `test ${header}`);
          this.code({ refs: reg.code.refs, fns: [] }, c);
          for (const r of reg.args) {
            this.ref(r, { ...c, unit });
            this.ref(r, { ...c, unit: m.regs });
          }
          this.regTest.set(`${m.path}:${reg.fn.at}`, unit.id);
          this.place(m, reg.pos, 'test', `${m.path}:${reg.fn.at}`);
          if (marked) this.always.add(unit.id);
          order.push(`t:${unit.id}`);
          continue;
        }
        const header = `${prefix}${reg.head}${reg.params}${placed}`;
        const inner = [...suite, header];
        this.suiteBody.add(`${m.path}:${reg.at}`);
        this.place(m, reg.pos, 'describe', `${m.path}:${reg.at}`);
        this.code(reg.code, c);
        for (const l of reg.locals)
          this.suiteLocal.set(
            `${m.path}:${l.at}`,
            `suite:${m.path}#${testName(inner)}#${l.name}`,
          );
        for (const r of reg.args) {
          this.ref(r, c);
          this.ref(r, { ...c, unit: m.regs });
        }
        const within: Tokens = [`d:${header}`];
        order.push(within);
        const ctx: Ctx = { ...c, path: `${m.path}#${testName(inner)}$` };
        bodies.push(() => suiteScope(reg.body, ctx, inner, marked, within));
      }
      for (const run of bodies) run();
    };
    const order: Tokens = [];
    suiteScope(m.s.items, base, [], m.s.fileMark, order);
    const marked = (tokens: Tokens): string[] =>
      tokens.flatMap((t) =>
        typeof t === 'string' ? [t] : ['(', ...marked(t), ')'],
      );
    m.sequence = marked(order);
    m.order = m.sequence.filter(
      (t) => t !== '(' && t !== ')' && !t.startsWith('d:'),
    );
    if (m.s.notes.length > 0)
      m.loadText.push(`comments: ${JSON.stringify(m.s.notes)}`);
    const named = this.namedOf(m);
    if (named.length > 0)
      m.loadText.push(
        `resources: ${JSON.stringify(
          this.namesOf(m).map(({ name }, i) => [name, named[i]?.hash ?? null]),
        )}`,
      );
    this.units.set(m.load.id, m.load);
  }

  private item(i: Item, m: Info, base: Ctx, order: Tokens) {
    switch (i.t) {
      case 'import': {
        const from = this.key(m.path, i.from);
        const deps = this.chain(from, i.imported);
        this.add({
          id: `imp:${m.path}#${i.local}`,
          text: i.text,
          deps,
          expands: this.unexported(from, deps),
        });
        return;
      }
      case 'importNs':
        this.add({
          id: `imp:${m.path}#${i.local}`,
          text: i.text,
          deps: [],
          expands: [],
        });
        return;
      case 'exportAll': {
        const nth = m.s.items.filter((x) => x.t === 'exportAll').indexOf(i);
        this.add({
          id: `xall:${m.path}#${this.key(m.path, i.from)}`,
          text: `${i.text} #${nth}`,
          deps: [],
          expands: [],
        });
        return;
      }
      case 'reexport': {
        const from = this.key(m.path, i.from);
        const deps = this.chain(from, i.imported);
        this.add({
          id: `rex:${m.path}#${i.exported}`,
          text: i.text,
          deps,
          expands: this.unexported(from, deps),
        });
        return;
      }
      case 'reexportNs':
        this.add({
          id: `rex:${m.path}#${i.exported}`,
          text: i.text,
          deps: [],
          expands: [this.key(m.path, i.from)],
        });
        return;
      case 'reexportLocal': {
        const unit = this.add({
          id: `rex:${m.path}#${i.exported}`,
          text: i.text,
          deps: [],
          expands: [],
        });
        this.ref({ k: 'imp', local: i.local }, { ...base, unit });
        return;
      }
      case 'func': {
        const unit = this.decl(m, i.name, i.text);
        this.code(i.code, { ...base, unit });
        this.fn(i.fn, { ...base, unit }, i.name);
        return;
      }
      case 'decl':
      case 'class': {
        const names = i.t === 'class' ? [i.name] : i.names;
        const total = names.length === 1 && this.holds(i.verdict, m);
        const slot = total ? ` @${m.loadText.length}` : '';
        const units = names.map((n) => this.decl(m, n, `${i.text}${slot}`));
        this.code(
          i.code,
          { ...base, unit: units[0] ?? m.load },
          units.length ? units : [m.load],
        );
        if (!total) {
          m.loadText.push(`${i.text}`);
          order.push('s');
          m.load.deps.push(...units.map((u) => u.id));
        }
        return;
      }
      case 'stmt':
        m.loadText.push(i.text);
        order.push('s');
        this.code(i.code, base);
        return;
    }
  }

  /**
   * A name of a module that resolves to no export is a property of the module's object, which code can put
   * there: it depends on the module's export set, as a namespace read whole does.
   */
  private unexported(path: string, way: string[]): string[] {
    return way.length === 0 && this.mods.has(path) ? [path] : [];
  }

  /** The units a name passes through on its way to the declaration it resolves to. */
  private chain(path: string, name: string): string[] {
    const once = this.chainOnce(path, name);
    if (once) return once;
    const seen = new Set<string>();
    return this.chainPaths(path, name)
      .reverse()
      .filter((id) => !seen.has(id) && seen.add(id) !== undefined)
      .reverse();
  }

  /**
   * The way walked once per module: the walk by ways with each unit kept at its last place, which is all a
   * closure reads (it takes the last first). `undefined` where a cycle of stars makes the way matter.
   */
  private chainOnce(path: string, name: string): string[] | undefined {
    const out: string[] = [];
    const emitted = new Set<string>();
    const done = new Set<string>();
    const open = new Set<string>();
    let cyclic = false;
    const emit = (id: string) => {
      if (emitted.has(id)) return;
      emitted.add(id);
      out.push(id);
    };
    const visit = (path: string, name: string): void => {
      const k = `${path}#${name}`;
      if (open.has(k)) {
        cyclic = true;
        return;
      }
      if (done.has(k)) return;
      open.add(k);
      const m = this.mods.get(path);
      const own = m?.s.exports.find((e) => e.k !== 'star' && e.name === name);
      if (m && own && own.k !== 'star') {
        if (own.k === 'local') emit(`decl:${path}#${own.local}`);
        else {
          if (own.k === 'from') visit(this.key(path, own.from), own.imported);
          emit(`rex:${path}#${name}`);
        }
      } else if (m) {
        const stars = m.s.exports.filter((e) => e.k === 'star');
        for (let i = stars.length - 1; i >= 0; i--) {
          const key = this.key(path, stars[i]?.from ?? '');
          visit(key, name);
          emit(`xall:${path}#${key}`);
        }
      }
      open.delete(k);
      done.add(k);
    };
    visit(path, name);
    return cyclic ? undefined : out.reverse();
  }

  /** The way walked way by way: needed only where a cycle of stars makes it depend on the way. */
  private chainPaths(
    path: string,
    name: string,
    seen = new Set<string>(),
  ): string[] {
    if (seen.has(`${path}#${name}`)) return [];
    seen.add(`${path}#${name}`);
    const m = this.mods.get(path);
    if (!m) return [];
    for (const e of m.s.exports) {
      if (e.k === 'star' || e.name !== name) continue;
      if (e.k === 'local') return [`decl:${path}#${e.local}`];
      if (e.k === 'from')
        return [
          `rex:${path}#${name}`,
          ...this.chainPaths(this.key(path, e.from), e.imported, seen),
        ];
      return [`rex:${path}#${name}`];
    }
    const found: string[] = [];
    for (const e of m.s.exports) {
      if (e.k !== 'star') continue;
      const key = this.key(path, e.from);
      found.push(
        `xall:${path}#${key}`,
        ...this.chainPaths(key, name, new Set(seen)),
      );
    }
    return found;
  }

  exportNames(path: string, seen = new Set<string>()): string[] {
    if (seen.has(path)) return [];
    seen.add(path);
    const m = this.mods.get(path);
    if (!m) return [];
    const own: string[] = [];
    const starred: string[] = [];
    for (const e of m.s.exports) {
      if (e.k === 'star')
        starred.push(...this.exportNames(this.key(path, e.from), seen));
      else own.push(e.name);
    }
    const names = [...new Set([...own, ...starred])];
    return this.p.facts.namespaces === 'native' ? names.sort() : names;
  }

  /**
   * What loading these roots evaluates, in evaluation order: the statements of
   * every module reached, and every package and other file on its first load.
   * Also returns the modules reached, and the modules of the paths of the reads reached, which it takes by bytes.
   */
  loadProgram(roots: string[]): {
    text: string;
    modules: string[];
    readModules: string[];
  } {
    const seen = new Set<string>();
    const out: string[] = [];
    const modules: string[] = [];
    const readModules: string[] = [];
    const line = (...parts: string[]) => {
      out.push(JSON.stringify(parts));
    };
    const visit = (key: string) => {
      if (seen.has(key)) return;
      seen.add(key);
      const t = this.target(key);
      if (t.k === 'package') return line('package', key, t.key);
      if (t.k === 'other') {
        line('other', key, t.hash);
        if (key.startsWith(READ) && this.mods.has(t.path))
          readModules.push(t.path);
        this.readsOf(key).forEach(visit);
        return;
      }
      if (t.k === 'missing') return line('missing', key);
      const m = this.mods.get(key);
      if (!m)
        return line(this.p.files.has(key) ? 'does not parse' : 'missing', key);
      modules.push(key);
      if (this.p.specs.includes(key))
        line('environment', key, JSON.stringify(m.s.docblock));
      for (const next of this.edges(m)) visit(next);
      for (const r of this.redirects(m)) line('mock', r, this.mockLine(r));
      if (this.cyclic(key, key)) line('body, in a cycle', key);
      for (const text of m.loadText) line('statement', key, text);
    };
    roots.forEach(visit);
    return { text: out.join('\n'), modules, readModules };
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
      if (out.has(`exports:${space}`)) continue;
      const names = this.exportNames(space);
      out.set(`exports:${space}`, names.join(','));
      for (const n of names) units.push(...this.chain(space, n));
      // A namespace read as a whole also shows what code put on the objects
      // its stars lead to: `*` is no name of any module, so its way is exactly those stars.
      units.push(...this.chain(space, '*'));
    }
    return out;
  }

  /**
   * The spec file carries the mark that opts all of it out of the cache, or some module it can load, through
   * `import()` and its setup files too, decides what loads in a way no reading of the files follows.
   */
  alwaysFile(spec: string): boolean {
    if (this.mods.get(spec)?.s.fileMark === true) return true;
    let have = this.whole.get(spec);
    if (have === undefined) {
      have = false;
      const seen = new Set<string>();
      const todo = [...this.p.setup, spec];
      while (todo.length > 0 && !have) {
        const key = todo.pop()!;
        if (seen.has(key)) continue;
        seen.add(key);
        const t = this.target(key);
        if (t.k === 'other') {
          // A read decides as the module of its path would, but leads on only through its own reads.
          const m = key.startsWith(READ) ? this.mods.get(t.path) : undefined;
          if (m !== undefined) have = this.unfollowed(m);
          todo.push(...this.readsOf(key));
          continue;
        }
        const m = this.mods.get(key);
        if (m === undefined) continue;
        have = this.unfollowed(m);
        todo.push(...this.edges(m), ...this.later(m));
      }
      this.whole.set(spec, have);
    }
    return have;
  }

  /** Some module the spec file loads, through `import()` too, carries the opt-out mark somewhere. */
  marked(spec: string, dynRoots: Iterable<string> = []): boolean {
    const roots = [...this.p.setup, spec, ...[...dynRoots].sort()];
    const key = roots.join('\n');
    const have = this.marks.get(key);
    if (have !== undefined) return have;
    const { modules, readModules } = this.loadProgram(roots);
    const found = [...modules, ...readModules].some(
      (m) => this.mods.get(m)?.s.marked === true,
    );
    this.marks.set(key, found);
    return found;
  }

  /**
   * Every file loading these roots can bring in, through `import()` too: the modules, the files that are not
   * source, and the files their decorators name. Under a bundler what a bundle holds is among them.
   */
  reaches(roots: Iterable<string>): Set<string> {
    const out = new Set<string>();
    const seen = new Set<string>();
    const todo = [...roots];
    while (todo.length > 0) {
      const key = todo.pop()!;
      const t = this.target(key);
      if (t.k === 'package' || t.k === 'missing') continue;
      if (seen.has(key)) continue;
      seen.add(key);
      out.add(plainKey(key));
      if (t.k === 'other') {
        out.add(t.path);
        todo.push(...this.readsOf(key));
        continue;
      }
      const m = this.mods.get(key);
      if (m === undefined) continue;
      todo.push(...this.edges(m), ...this.later(m));
      for (const r of this.namedOf(m)) if (r) out.add(r.path);
    }
    return out;
  }

  /**
   * Each import and literal `import()` of a module these roots reach whose target is a package, in path order:
   * the importer, the specifier, the target and the file it was resolved to when the run knows it.
   */
  packagesReached(roots: Iterable<string>): {
    from: string;
    spec: string;
    target: Extract<Target, { k: 'package' }>;
    file: string | undefined;
  }[] {
    const out: ReturnType<Tree['packagesReached']> = [];
    for (const from of [...this.reaches(roots)].sort()) {
      const m = this.mods.get(from);
      if (m === undefined) continue;
      const specs = new Set(m.s.loads);
      const visit = (x: unknown): void => {
        if (Array.isArray(x)) return x.forEach(visit);
        if (typeof x !== 'object' || x === null) return;
        const r = x as Partial<Ref>;
        if (r.k === 'dyn' && typeof r.from === 'string') specs.add(r.from);
        else Object.values(x).forEach(visit);
      };
      visit(m.s.items);
      for (const spec of specs) {
        const at = `${from}\n${spec}`;
        const target = this.p.resolve.get(at);
        if (target?.k === 'package')
          out.push({ from, spec, target, file: this.p.installed?.get(at) });
      }
    }
    return out;
  }

  /** The unit of the function that starts at this offset of the file. */
  fnAt(path: string, offset: number): string | undefined {
    return this.fnUnit.get(`${path}:${offset}`);
  }

  /**
   * The innermost class of the file that holds this offset, as the record can name its shell: a class that is
   * a statement of the module by its declaration's unit, which the load program already holds (no marker); a
   * class written inside a function by that function's unit and marker key, since its shell is part of the
   * function's text; one in no function by the module's statements. `undefined` outside every class.
   */
  classAt(
    path: string,
    offset: number,
    places: Places,
  ): { unit: string; marker: string | undefined } | undefined {
    const holds = (s: { start: number; end: number }) =>
      s.start <= offset && offset < s.end;
    const inner = places.classes.filter(holds).at(-1);
    if (inner === undefined) return undefined;
    if (inner.top) {
      const id = `decl:${path}#${inner.name}`;
      return {
        unit: this.units.has(id) ? id : `load:${path}`,
        marker: undefined,
      };
    }
    const around = places.fns
      .filter((f) => f.start <= inner.start && inner.end <= f.end)
      .reverse()
      .find((f) => this.fnUnit.has(`${path}:${f.start}`));
    return around === undefined
      ? { unit: `load:${path}`, marker: undefined }
      : {
          unit: this.fnUnit.get(`${path}:${around.start}`)!,
          marker: `${path}:${around.start}`,
        };
  }

  /**
   * The key the record takes for an access of the binding declared at this offset of the file: a binding of a
   * `describe` body by its place (`suiteLocal`), a module-level one by its home declaration's unit when some
   * file writes it; `undefined` otherwise.
   */
  declarationAt(
    path: string,
    offset: number,
    places: Places,
  ): string | undefined {
    const place = `${path}:${offset}`;
    if (this.suiteLocal.has(place)) return place;
    const top = places.decls.find((d) => d.at === offset);
    return top === undefined ? undefined : this.watchedKey(path, top.name);
  }

  /** Every statement, registration and suite edge of a spec file, in order. */
  sequenceOf(spec: string): string {
    return (this.mods.get(spec)?.sequence ?? []).join(' ');
  }

  /** What code can learn by reading the runner's list of the file's tests. */
  reflected(spec: string): string {
    const regs = this.mods.get(spec)?.regs;
    const made = regs
      ? [...this.closure(regs.deps, regs.expands, [])].sort()
      : [];
    return JSON.stringify([this.sequenceOf(spec), made]);
  }

  /** What stands right before and right after a registration in its file. */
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

  /** The header of every `describe` registration of a spec file, in file order and with its nesting. */
  suitesOf(spec: string): string[] {
    return (this.mods.get(spec)?.sequence ?? []).filter(
      (t) => t.startsWith('d:') || t === '(' || t === ')',
    );
  }

  /** The headers of the `describe` registrations a `test` registration stands in, outermost first. */
  suitesAround(spec: string, callback: string): string[] {
    const open: string[] = [];
    let entering = false;
    for (const t of this.mods.get(spec)?.sequence ?? []) {
      if (t === '(') entering = true;
      else if (t === ')') open.pop();
      else if (entering) {
        open.push(t.slice(2));
        entering = false;
      } else if (t === `t:${callback}`) return open;
    }
    return [];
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

  /** Every unit of the project with its text, and the statements of every module. */
  all(): Map<string, string> {
    const out = new Map<string, string>();
    for (const [id, u] of this.units)
      if (!id.startsWith('load:') && !id.startsWith('regs:'))
        out.set(id, u.text);
    for (const m of this.mods.values())
      out.set(`statements:${m.path}`, m.loadText.join('\n'));
    for (const [path, s] of this.p.files)
      if (s === 'does not parse')
        out.set(`statements:${path}`, 'does not parse');
    return out;
  }

  /** One key for the whole project: changes only when some unit, statement, package or other file does. */
  projectKey(): string {
    const outside = [...this.p.resolve.values()]
      .filter((t) => t.k === 'package' || t.k === 'other')
      .map((t) => JSON.stringify(t));
    return JSON.stringify([
      [...this.all()].sort(),
      [...new Set(outside)].sort(),
    ]);
  }

  /**
   * Under a bundler that splits code, the modules shared by several spec files go into chunks with one
   * evaluation order for all of them, so the order a spec file's modules run in follows every file the
   * build reaches. And a module of a package that declares no side effects is in the build only while
   * some code that runs uses one of its exports: a function body that stops using a name can take a
   * module's statements out of another spec file's run. So the layout is the files built, and for every
   * file they reach its specifiers with their targets, its imports and exports, and what each of its
   * top-level statements refers to: an edit of a body that refers to the same names leaves it. `names`
   * false leaves out what statements refer to, for a build in which no package declares side effects;
   * `exports` false leaves out the exports, for a build whose modules may be dropped without a change a
   * test can see, where only the order of an import cycle still counts.
   */
  layout(names = true, exports = true): Layout {
    const specs = [...new Set(this.p.specs)].sort();
    const setup = [...this.p.setup];
    const seen = new Set<string>();
    const todo = [...setup, ...specs];
    const files: LayoutFile[] = [];
    while (todo.length > 0) {
      const key = todo.pop()!;
      if (seen.has(key)) continue;
      seen.add(key);
      if (this.target(key).k !== 'file') continue;
      const m = this.mods.get(key);
      if (m === undefined) {
        files.push({
          path: key,
          state: this.p.files.has(key) ? 'does not parse' : 'missing',
          loads: [],
          dynamic: [],
          imports: [],
          exports: [],
          uses: [],
        });
        continue;
      }
      const loads = m.s.loads.map((spec): [string, string] => [
        spec,
        this.key(key, spec),
      ]);
      const dynamic = dynamicSpecifiers(m.s.items).map(
        (spec): [string, string] => [spec, this.key(key, spec)],
      );
      for (const [, t] of [...loads, ...dynamic]) todo.push(t);
      const decorated = new Set(
        m.s.classes.filter((c) => c.decorated).map((c) => c.name),
      );
      files.push({
        path: key,
        state: 'module',
        loads,
        dynamic,
        imports: m.s.imports.map((i) => `${i.local} ${i.imported} ${i.from}`),
        exports: exports ? m.s.exports.map(stableJson) : [],
        uses: !names
          ? []
          : m.s.coarse === false
            ? [...new Set(m.s.items.flatMap((i) => uses(i, decorated)))].sort()
            : [`coarse ${m.s.coarse}`, ...m.loadText],
      });
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { specs, setup, files };
  }

  /** One hash of the layout: equal keys, equal placement of modules in the build. */
  layoutKey(names = true, exports = true): string {
    return createHash('sha256')
      .update(JSON.stringify(this.layout(names, exports)))
      .digest('hex');
  }

  /**
   * The import cycles among the modules these roots load by static import: each the files of one cycle, two
   * or more that import one another or one that imports itself, sorted; the cycles in order of their first file.
   * `typeOnly`: an import all of whose specifiers are marked `type` is no edge, as where the compiler erases it.
   */
  cycles(roots: Iterable<string>, typeOnly = false): string[][] {
    const index = new Map<string, number>();
    const low = new Map<string, number>();
    const stack: string[] = [];
    const on = new Set<string>();
    const out: string[][] = [];
    const next = (key: string) => {
      const m = this.mods.get(key);
      if (m === undefined) return [];
      const erased = new Set(
        typeOnly
          ? m.s.typeOnly.filter(
              (spec) =>
                m.s.loads.filter((l) => l === spec).length ===
                m.s.typeOnly.filter((l) => l === spec).length,
            )
          : [],
      );
      const kept =
        erased.size === 0
          ? m
          : {
              ...m,
              s: { ...m.s, loads: m.s.loads.filter((l) => !erased.has(l)) },
            };
      return this.edges(kept).filter((k) => this.mods.has(k));
    };
    for (const root of roots) {
      if (index.has(root) || !this.mods.has(root)) continue;
      const frames: { key: string; todo: string[] }[] = [];
      const enter = (key: string) => {
        index.set(key, index.size);
        low.set(key, index.get(key)!);
        stack.push(key);
        on.add(key);
        frames.push({ key, todo: next(key) });
      };
      enter(root);
      while (frames.length > 0) {
        const f = frames.at(-1)!;
        const to = f.todo.shift();
        if (to !== undefined) {
          if (!index.has(to)) enter(to);
          else if (on.has(to))
            low.set(f.key, Math.min(low.get(f.key)!, index.get(to)!));
          continue;
        }
        frames.pop();
        const up = frames.at(-1);
        if (up !== undefined)
          low.set(up.key, Math.min(low.get(up.key)!, low.get(f.key)!));
        if (low.get(f.key) !== index.get(f.key)) continue;
        const scc: string[] = [];
        for (let k = stack.pop(); k !== undefined; k = stack.pop()) {
          on.delete(k);
          scc.push(k);
          if (k === f.key) break;
        }
        if (scc.length > 1 || next(f.key).includes(f.key)) out.push(scc.sort());
      }
    }
    return out.sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
  }

  /**
   * What makes an import cycle's order matter: the first top-level statement of a member that, while its
   * module loads, can reach a binding of another member, or one the way to which passes another member;
   * `undefined` when there is none and the order in which the cycle is entered changes nothing a test sees.
   * A statement whose reach cannot be told (it calls, or reaches a name of the module that calls, a function
   * the tool cannot tell), a member that is no module of the tree or is CommonJS, counts.
   */
  hazard(cycle: readonly string[]): Hazard | undefined {
    const members = new Set(cycle);
    for (const path of cycle) {
      const m = this.mods.get(path);
      if (m === undefined || m.s.commonJs)
        return { file: path, line: 1, reads: undefined, from: undefined };
      for (const e of m.s.early) {
        if (e.refs === null)
          return {
            file: path,
            line: e.line,
            reads: undefined,
            from: undefined,
          };
        const found = this.across(m, e.refs, members);
        if (found) return { file: path, line: e.line, ...found };
      }
    }
    return undefined;
  }

  private across(
    m: Info,
    refs: readonly Ref[],
    members: ReadonlySet<string>,
  ): { reads: string | undefined; from: string | undefined } | undefined {
    const todo = [...refs];
    const tops = new Set<string>();
    while (todo.length > 0) {
      const r = todo.pop()!;
      if (r.k === 'top') {
        if (m.s.untold.includes(r.name))
          return { reads: undefined, from: undefined };
        if (!tops.has(r.name)) {
          tops.add(r.name);
          todo.push(...this.wholeOf(m, r.name));
        }
        continue;
      }
      if (r.k === 'jsx') {
        for (const name of m.s.tops) todo.push({ k: 'top', name });
        for (const local of m.imports.keys()) todo.push({ k: 'imp', local });
        continue;
      }
      if (r.k !== 'imp' && r.k !== 'member') continue;
      const via = m.imports.get(r.local);
      if (via === undefined) continue;
      const key = this.key(m.path, via.from);
      const passed =
        r.k === 'member'
          ? this.way(key, r.name)
          : via.imported === '*'
            ? this.space(key)
            : this.way(key, via.imported);
      const hit = passed.find((k) => k !== m.path && members.has(k));
      if (hit !== undefined)
        return {
          reads: r.k === 'member' ? `${r.local}.${r.name}` : r.local,
          from: hit,
        };
    }
    return undefined;
  }

  /** Everything the statements that declare a top-level name refer to, function bodies and methods included. */
  private wholeOf(m: Info, name: string): Ref[] {
    const out: Ref[] = [];
    const code = (c: Code | Fn) => {
      out.push(...c.refs);
      c.fns.forEach(code);
    };
    for (const i of m.s.items)
      if (
        (i.t === 'decl' && i.names.includes(name)) ||
        ((i.t === 'func' || i.t === 'class') && i.name === name)
      ) {
        code(i.code);
        if (i.t === 'func') code(i.fn);
      }
    return out;
  }

  private place(
    m: Info,
    offset: number,
    kind: 'test' | 'describe',
    callback: string,
  ) {
    const key = `${m.path}:${offset}`;
    this.placed.set(key, [...(this.placed.get(key) ?? []), { kind, callback }]);
  }

  /** The registration the runner reports at this offset of the file, when exactly one stands there. */
  registrationAt(
    path: string,
    offset: number,
  ): { kind: 'test' | 'describe'; callback: string } | undefined {
    const found = this.placed.get(`${path}:${offset}`);
    return found?.length === 1 ? found[0] : undefined;
  }

  /** Every offset of the file at which `registrationAt` answers, with its answer, in file order. */
  placements(
    path: string,
  ): { offset: number; kind: 'test' | 'describe'; callback: string }[] {
    const prefix = `${path}:`;
    const out: {
      offset: number;
      kind: 'test' | 'describe';
      callback: string;
    }[] = [];
    for (const [key, found] of this.placed) {
      const rest = key.slice(prefix.length);
      if (!key.startsWith(prefix) || !/^\d+$/.test(rest)) continue;
      if (found.length === 1) out.push({ offset: Number(rest), ...found[0]! });
    }
    return out.sort((a, b) => a.offset - b.offset);
  }

  /** The declaration a module-level name or an import of the file stands for: the import followed home. */
  private home(path: string, name: string): Declared | undefined {
    const m = this.mods.get(path);
    if (!m) return undefined;
    if (m.s.tops.includes(name)) return { path, local: name };
    const via = m.imports.get(name);
    if (via === undefined || via.imported === '*') return undefined;
    return this.declared(this.key(path, via.from), via.imported);
  }

  /**
   * The unit of the home declaration of a binding some file writes, or
   * `undefined` when no file writes it. A namespace import stands for its
   * module's object, `decl:<module>#*`, and so does an import of a name the
   * module's object has no getter for: watched when some file puts, deletes or
   * assigns a property there (never where namespaces are `native`, never for a package).
   * `<name>.<member>…` walks members while each one is a namespace and answers
   * for the last: an export's own binding, or a module's object.
   */
  watchedKey(path: string, name: string): string | undefined {
    type Found =
      | { k: 'binding'; key: string }
      | { k: 'ns'; mod: string }
      | { k: 'object'; mod: string };
    const vite = this.p.facts.namespaces === 'loader';
    const binding = (d: Declared | undefined): Found | undefined =>
      d && { k: 'binding', key: `decl:${d.path}#${d.local}` };
    const provides = (mod: string, member: string, seen: Set<string>) => {
      if (seen.has(mod)) return false;
      seen.add(mod);
      const m = this.mods.get(mod);
      if (!m) return false;
      return m.s.exports.some((e): boolean =>
        e.k === 'star'
          ? member !== 'default' &&
            provides(this.key(mod, e.from), member, seen)
          : e.name === member,
      );
    };
    const resolve = (
      mod: string,
      member: string,
      seen: Set<string>,
    ): Found | undefined => {
      if (seen.has(`${mod}#${member}`)) return undefined;
      seen.add(`${mod}#${member}`);
      const m = this.mods.get(mod);
      if (!m) return undefined;
      for (const e of m.s.exports) {
        if (e.k === 'star' || e.name !== member) continue;
        if (e.k === 'local')
          return { k: 'binding', key: `decl:${mod}#${e.local}` };
        if (e.k === 'ns') return { k: 'ns', mod: this.key(mod, e.from) };
        if (e.k === 'from')
          return resolve(this.key(mod, e.from), e.imported, seen);
        const via = m.imports.get(e.local);
        if (via === undefined) return undefined;
        return via.imported === '*'
          ? { k: 'ns', mod: this.key(mod, via.from) }
          : resolve(this.key(mod, via.from), via.imported, seen);
      }
      const stars = m.s.exports.flatMap((e) =>
        e.k === 'star' ? [this.key(mod, e.from)] : [],
      );
      if (vite) {
        const first =
          member === 'default'
            ? undefined
            : stars.find((s) => provides(s, member, new Set()));
        return first === undefined
          ? { k: 'object', mod }
          : resolve(first, member, seen);
      }
      const found = new Map<string, Found>();
      for (const s of stars) {
        const hit = resolve(s, member, new Set(seen));
        if (hit) found.set(JSON.stringify(hit), hit);
      }
      return found.size === 1 ? [...found.values()][0] : undefined;
    };
    const named = (from: string, local: string): Found | undefined => {
      const hit = binding(this.home(from, local));
      if (hit) return hit;
      const via = this.mods.get(from)?.imports.get(local);
      if (via === undefined) return undefined;
      const mod = this.key(from, via.from);
      return via.imported === '*'
        ? { k: 'ns', mod }
        : resolve(mod, via.imported, new Set());
    };
    const member = (mod: string, part: string): Found | undefined =>
      binding(this.declared(mod, part)) ?? resolve(mod, part, new Set());
    const names = (mod: string, seen: Set<string>): string[] => {
      if (seen.has(mod)) return [];
      seen.add(mod);
      return (this.mods.get(mod)?.s.exports ?? []).flatMap((e) =>
        e.k === 'star'
          ? names(this.key(mod, e.from), seen).filter((n) => n !== 'default')
          : [e.name],
      );
    };
    const within = (mod: string): string[] => {
      const out = new Set([mod]);
      const todo = [mod];
      while (todo.length) {
        const at = todo.pop()!;
        for (const n of new Set(names(at, new Set()))) {
          const hit = member(at, n);
          if (hit?.k === 'ns' && !out.has(hit.mod)) {
            out.add(hit.mod);
            todo.push(hit.mod);
          }
        }
      }
      return [...out];
    };
    const object = (mod: string | undefined) =>
      mod !== undefined &&
      vite &&
      this.mods.has(mod) &&
      this.target(mod).k === 'file'
        ? `decl:${mod}#*`
        : undefined;
    const keyOf = (f: Found | undefined) =>
      f === undefined ? undefined : f.k === 'binding' ? f.key : object(f.mod);
    if (this.watched === undefined) {
      const watched = new Set<string>();
      const add = (key: string | undefined) => key && watched.add(key);
      for (const m of this.mods.values()) {
        for (const own of m.s.writes.own) watched.add(`decl:${m.path}#${own}`);
        for (const local of m.s.writes.imports) {
          if (!m.imports.has(local)) continue;
          const hit = named(m.path, local);
          if (hit?.k === 'ns') within(hit.mod).forEach((x) => add(object(x)));
          else add(keyOf(hit));
        }
        for (const path of m.s.writes.paths) {
          const [local, ...parts] = path.split('.');
          if (!m.imports.has(local!)) continue;
          let hit = named(m.path, local!);
          for (const part of parts) {
            if (hit?.k !== 'ns') break;
            hit = member(hit.mod, part);
          }
          if (hit?.k === 'ns') within(hit.mod).forEach((x) => add(object(x)));
          else add(keyOf(hit));
        }
      }
      this.watched = watched;
    }
    const [head, ...rest] = name.split('.');
    let found = named(path, head!);
    for (const part of rest)
      found = found?.k === 'ns' ? member(found.mod, part) : undefined;
    const id = keyOf(found);
    return id !== undefined && this.watched.has(id) ? id : undefined;
  }

  /** Every unit `watchedKey` can answer: the home declaration of each binding some file writes. */
  watchedSet(): ReadonlySet<string> {
    if (this.watched === undefined) this.watchedKey('', '');
    return this.watched ?? new Set();
  }
}

export function tree(project: Project): Tree {
  return new Tree(project);
}
