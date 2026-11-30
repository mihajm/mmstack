import { editProgram, genProgram, type GenOptions } from './model/gen';
import {
  call,
  clone,
  cls,
  decl,
  ex,
  fn,
  func,
  imp,
  make,
  mod,
  num,
  program,
  ref,
  test,
  unparsable,
  writtenData,
  type FnExpr,
  type Item,
  type Platform,
  type Program,
} from './model/lang';
import type * as Units from './model/units';
import { RULES, Tree as ModelTree, type Rules } from './model/units';
import { tree, type Tree as RealTree } from './tree';
import { inDomain, print } from './tree.parity.print';

/**
 * The model's own spec files build their programs inline. They are loaded
 * into this file below, and every program they hand to the model's `Tree`
 * is recorded under the name of the test that built it.
 */
const pinned = vi.hoisted(() => ({
  recorded: new Map<string, unknown[]>(),
  own: new Set<string>(),
}));

vi.mock('./model/units', async (importOriginal) => {
  const actual = await importOriginal<typeof Units>();
  class Recording extends actual.Tree {
    constructor(p: Program, rules?: Rules) {
      super(p, rules);
      const name = expect.getState().currentTestName;
      if (name === undefined || [...pinned.own].some((x) => name.includes(x)))
        return;
      const list = pinned.recorded.get(name) ?? [];
      if (!list.includes(p)) list.push(p);
      pinned.recorded.set(name, list);
    }
  }
  return { ...actual, Tree: Recording };
});

const SEEDS = Number(process.env['ALIBI_SEEDS'] ?? 300);
const EDITS = 6;
const PLATFORMS: Platform[] = ['vitest', 'bundled'];

vi.setConfig({ testTimeout: Math.max(60_000, SEEDS * 400) });

type AnyTree = ModelTree | RealTree;
type UnitView = { text: string; deps: string[]; expands: string[] };

/** A sequence string split back into its tokens, from the tokens it can hold. */
function tokens(text: string, known: Iterable<string>): string[] | undefined {
  const pool = [...new Set(['s', '(', ')', ...known])].sort(
    (a, b) => b.length - a.length,
  );
  const out: string[] = [];
  let at = 0;
  while (at < text.length) {
    const hit = pool.find(
      (t) =>
        text.startsWith(t, at) &&
        (at + t.length === text.length || text[at + t.length] === ' '),
    );
    if (hit === undefined) return undefined;
    out.push(hit);
    at += hit.length + 1;
  }
  return out;
}

/**
 * A target that resolves to nothing is keyed `missing:<specifier>` in the
 * real tree; the model names it by the module path, which is the specifier.
 */
const unmissing = (id: string) =>
  id.replace(/^missing:/, '').replace(/([#:])missing:/, '$1');

/**
 * How the ids of one tree are read as the model's: a registration's header
 * is a writing of real syntax, so the ids that embed one are paired with the
 * model's by the order of registrations and suites.
 */
class Pairing {
  readonly exact = new Map<string, string>();
  readonly back = new Map<string, string>();
  private prefixes: [string, string][] = [];
  private backPrefixes: [string, string][] = [];
  readonly problems: string[] = [];
  /** Per spec: [model id, own id] of every registered test, and of every suite header with its occurrence. */
  readonly tests = new Map<string, [string, string][]>();
  readonly suites = new Map<string, [string, string][]>();

  static identity(): Pairing {
    return new Pairing();
  }

  static of(m: ModelTree, r: RealTree, specs: string[]): Pairing {
    const out = new Pairing();
    for (const spec of specs) {
      const tm = m.registered(spec);
      const tr = r.registered(spec);
      if (tm.length !== tr.length) {
        out.problems.push(
          `${spec}: ${tm.length} registered tests in the model, ${tr.length} in the real tree\n  model ${JSON.stringify(tm)}\n  real  ${JSON.stringify(tr)}`,
        );
        continue;
      }
      out.tests.set(
        spec,
        tm.map((x, n) => [x, tr[n]!]),
      );
      tm.forEach((x, n) => {
        out.pair(tr[n]!, x, true);
        out.prefix(`${tr[n]!}/`, `${x}/`);
      });
      const sm = m.suitesOf(spec);
      const sr = r.suitesOf(spec);
      const kinds = (xs: string[]) =>
        xs.map((x) => (x.startsWith('d:') ? 'd' : x)).join('');
      if (kinds(sm) !== kinds(sr)) {
        out.problems.push(
          `${spec}: the suites differ in shape\n  model ${JSON.stringify(sm)}\n  real  ${JSON.stringify(sr)}`,
        );
        continue;
      }
      const stackM: string[] = [];
      const stackR: string[] = [];
      const seen = new Map<string, number>();
      const pairs: [string, string][] = [];
      sm.forEach((x, n) => {
        const y = sr[n]!;
        if (x === ')') {
          stackM.pop();
          stackR.pop();
          return;
        }
        if (!x.startsWith('d:')) return;
        out.pair(y, x, true);
        stackM.push(x.slice(2));
        stackR.push(y.slice(2));
        const pm = stackM.join(' > ');
        const pr = stackR.join(' > ');
        out.prefix(`fn:${spec}#${pr}$`, `fn:${spec}#${pm}$`);
        out.prefix(`suite:${spec}#${pr}#`, `suite:${spec}#${pm}#`);
        const count = (seen.get(y) ?? 0) + 1;
        seen.set(y, count);
        pairs.push([`${x}#${count}`, `${y}#${count}`]);
      });
      out.suites.set(spec, pairs);
    }
    out.prefixes.sort((a, b) => b[0].length - a[0].length);
    out.backPrefixes.sort((a, b) => b[0].length - a[0].length);
    return out;
  }

  private pair(own: string, model: string, both: boolean) {
    const was = this.exact.get(own);
    if (was !== undefined && was !== model)
      this.problems.push(
        `the real ${JSON.stringify(own)} stands for two of the model's: ${JSON.stringify(was)} and ${JSON.stringify(model)}`,
      );
    this.exact.set(own, model);
    if (!both) return;
    const back = this.back.get(model);
    if (back !== undefined && back !== own)
      this.problems.push(
        `the model's ${JSON.stringify(model)} stands for two real ones: ${JSON.stringify(back)} and ${JSON.stringify(own)}`,
      );
    this.back.set(model, own);
  }

  private prefix(own: string, model: string) {
    this.prefixes.push([own, model]);
    this.backPrefixes.push([model, own]);
  }

  private static through(
    id: string,
    exact: Map<string, string>,
    prefixes: [string, string][],
  ): string {
    const hit = exact.get(id);
    if (hit !== undefined) return hit;
    for (const [from, to] of prefixes)
      if (id.startsWith(from)) return to + id.slice(from.length);
    return id;
  }

  toModel = (id: string) =>
    unmissing(Pairing.through(id, this.exact, this.prefixes));
  toOwn = (id: string) => Pairing.through(id, this.back, this.backPrefixes);
}

type SpecView = {
  registered: string[];
  suites: string[];
  sequence: string[] | string;
  order: string[] | string;
  orderOnly: string[] | string;
  neighbors: Map<string, string[] | string>;
  marked: boolean;
  alwaysFile: boolean;
  loadModules: string[];
  loadText: string;
  loadSpecText: string;
  reflectedSequence: string[] | string;
  reflectedMade: Map<string, string>;
};

/** Everything parity compares, with ids read as the model's. Texts are only ever compared against the same side. */
type View = {
  units: Map<string, UnitView>;
  always: string[];
  specs: Map<string, SpecView>;
  exportNames: Map<string, string[]>;
  closures: Map<string, Map<string, string>>;
  all: Map<string, string>;
  key: string;
  pairing: Pairing;
};

const sorted = (xs: Iterable<string>) => [...new Set(xs)].sort();

/** The model's project key without the environment key, which is not the tree's. */
const modelKey = (m: ModelTree) =>
  JSON.stringify([
    [...m.all()].sort(),
    writtenData(Object.entries(m.p.packages).sort()),
  ]);

function view(
  t: AnyTree,
  p: Program,
  pairing: Pairing,
  key: string,
  loadTree: AnyTree = t,
  drop: ReadonlySet<string> = new Set(),
): View {
  const to = pairing.toModel;
  const own = pairing.toOwn;
  const token = (x: string) =>
    x.startsWith('t:')
      ? `t:${to(x.slice(2))}`
      : x.startsWith('d:')
        ? (pairing.exact.get(x) ?? x)
        : x;
  const units = new Map<string, UnitView>();
  for (const [id, u] of t.units)
    if (!drop.has(id))
      units.set(to(id), {
        text: u.text,
        deps: sorted(u.deps.map(to)),
        expands: sorted(u.expands.map(unmissing)),
      });
  const specs = new Map<string, SpecView>();
  for (const spec of p.specs) {
    const registered = t.registered(spec);
    const suites = t.suitesOf(spec);
    const known = [...registered.map((x) => `t:${x}`), ...suites];
    const split = (text: string): string[] | string =>
      tokens(text, known)?.map(token) ?? `unreadable: ${text}`;
    const load = t.loadProgram([...p.setup, spec]);
    const reflected = JSON.parse(t.reflected(spec)) as [
      string,
      [string, string][],
    ];
    specs.set(spec, {
      registered: registered.map(to),
      suites: suites.map(token),
      sequence: split(t.sequenceOf(spec)),
      order: split(t.orderOf(spec, registered, true)),
      orderOnly: split(t.orderOf(spec, registered.slice(0, 2), false)),
      neighbors: new Map(
        registered.map((x) => {
          const text = t.neighbors(spec, x);
          const at = [...known, '^', 's', '(', ')']
            .filter((k) => text.startsWith(`${k} | `))
            .sort((a, b) => b.length - a.length)[0];
          const after =
            at === undefined ? undefined : text.slice(at.length + 3);
          const side = (k: string) => (k === '^' || k === '$' ? k : token(k));
          return [
            to(x),
            at !== undefined &&
            after !== undefined &&
            ['$', 's', '(', ')', ...known].includes(after)
              ? [side(at), side(after)]
              : `unreadable: ${text}`,
          ] as const;
        }),
      ),
      marked: t.marked(spec),
      alwaysFile: t.alwaysFile(spec),
      loadModules: load.modules,
      loadText: loadTree.loadProgram([...p.setup, spec]).text,
      loadSpecText: loadTree.loadProgram([spec]).text,
      reflectedSequence: split(reflected[0]),
      reflectedMade: new Map(reflected[1].map(([k, v]) => [to(k), v])),
    });
  }
  const exportNames = new Map<string, string[]>();
  for (const path of Object.keys(p.modules))
    exportNames.set(path, t.exportNames(path));
  const closures = new Map<string, Map<string, string>>();
  const mapped = (m: Map<string, string>) =>
    new Map([...m].map(([k, v]) => [to(k), v]));
  for (const [spec, s] of specs) {
    const roots = [...p.setup, spec];
    const modules = t.loadProgram(roots).modules;
    for (const cb of s.registered)
      closures.set(`test ${cb}`, mapped(t.closure([own(cb)], [], modules)));
    closures.set(`load ${spec}`, mapped(t.closure([], [], modules)));
  }
  for (const path of Object.keys(p.modules))
    closures.set(`namespace ${path}`, mapped(t.closure([], [path], [])));
  for (const id of [...t.units.keys()].filter((x) => x.startsWith('fn:')))
    closures.set(`function ${to(id)}`, mapped(t.closure([id], [], [])));
  const always = 'always' in t ? [...(t.always as Set<string>)].map(to) : [];
  return {
    units,
    always: sorted(always),
    specs,
    exportNames,
    closures,
    all: new Map([...mapped(t.all())].filter(([k]) => !drop.has(k))),
    key,
    pairing,
  };
}

const moduleOf = (id: string): string => {
  const rest = id.slice(id.indexOf(':') + 1);
  const at = rest.indexOf('#');
  return at < 0 ? rest : rest.slice(0, at);
};

const show = (x: unknown) =>
  JSON.stringify(x, (_k, v: unknown) =>
    v instanceof Map ? Object.fromEntries(v) : v,
  );

/**
 * The places where the real tree is allowed to be coarser than the model,
 * each named: the file mark also stands in the first item's text, and a
 * class whose imported base is decorated is a statement.
 */
type Allowance = { name: string; modules: Set<string>; ids?: Set<string> };

const itemIds = (path: string, i: Item): string[] =>
  i.t === 'decl' || i.t === 'func' || i.t === 'class'
    ? [`decl:${path}#${i.name}`]
    : i.t === 'import' || i.t === 'importNs'
      ? [`imp:${path}#${i.local}`]
      : i.t === 'reexport'
        ? [`rex:${path}#${i.exported}`]
        : i.t === 'exportAll'
          ? [`xall:${path}#${i.from}`]
          : [];

/**
 * A parameter default the recorder cannot mark is written whole in its
 * function's shape: every default of a function written in place as a call
 * argument or as a property value of an object literal, or whose first
 * parameter is an object pattern; a default whose target is a pattern; a
 * default that is an anonymous function. Per function (by the model's unit
 * id), the writing of each such default, and the unit whose text holds the
 * function's shape.
 */
function unmarked(
  p: Program,
): Map<string, { holder: string; defs: (string | undefined)[] }> {
  const m = new ModelTree(p, RULES);
  const out = new Map<
    string,
    { holder: string; defs: (string | undefined)[] }
  >();
  const visit = (
    at: unknown,
    holder: string,
    place: 'argument' | 'property' | 'other',
  ): void => {
    if (Array.isArray(at)) return at.forEach((x) => visit(x, holder, place));
    if (typeof at !== 'object' || at === null) return;
    const node = at as Record<string, unknown>;
    if (node['t'] === 'fn') {
      const f = node as unknown as FnExpr;
      const own = m.fnUnit.get(f);
      const asText = place !== 'other' || f.params[0]?.pattern !== undefined;
      if (own !== undefined)
        out.set(own, {
          holder,
          defs: f.params.map((q) =>
            q.def !== undefined &&
            (asText ||
              q.pattern !== undefined ||
              (q.def.t === 'fn' && q.def.name === undefined))
              ? JSON.stringify(q.def)
              : undefined,
          ),
        });
      const inner = own ?? holder;
      for (const q of f.params) visit(q.def, inner, 'other');
      visit(f.body, inner, 'other');
      return;
    }
    if (node['t'] === 'call') {
      visit(node['fn'], holder, 'other');
      visit(node['args'], holder, 'argument');
      return;
    }
    if (node['t'] === 'obj') {
      for (const prop of node['props'] as { value: unknown }[])
        visit(prop.value, holder, 'property');
      return;
    }
    for (const [key, x] of Object.entries(node))
      if (key !== 'uid') visit(x, holder, 'other');
  };
  for (const mod of Object.values(p.modules))
    for (const i of mod.items) {
      const holder =
        i.t === 'decl' || i.t === 'func' || i.t === 'class'
          ? `decl:${mod.path}#${i.name}`
          : `statements:${mod.path}`;
      if (i.t === 'class') {
        for (const x of [...i.statics, ...i.fields])
          visit(x.value, holder, 'other');
        for (const x of i.methods) visit(x.fn, holder, 'other');
        if (i.ctor) visit(i.ctor, holder, 'other');
      } else visit(i, holder, 'other');
    }
  return out;
}

/** The units whose text holds the shape of a function one of whose unmarkable defaults the edit changed. */
function unmarkedChanges(p0: Program, p1: Program): Set<string> {
  const a = unmarked(p0);
  const b = unmarked(p1);
  const out = new Set<string>();
  for (const [id, x] of a) {
    const y = b.get(id);
    if (!y || x.holder !== y.holder) continue;
    if (
      x.defs.some(
        (d, n) => d !== undefined && y.defs[n] !== undefined && d !== y.defs[n],
      )
    )
      out.add(x.holder);
  }
  return out;
}

function allowances(...ps: Program[]): Allowance[] {
  const mark = new Set<string>();
  const decorated = new Set<string>();
  const decoratedClass = (
    p: Program,
    path: string,
    name: string,
    n = 0,
  ): boolean => {
    if (n > 8) return false;
    for (const i of p.modules[path]?.items ?? []) {
      if (i.t === 'class' && i.name === name && i.exported)
        return i.decorated === true;
      if (i.t === 'reexport' && i.exported === name)
        return decoratedClass(p, i.from, i.imported, n + 1);
    }
    return (p.modules[path]?.items ?? []).some(
      (i) => i.t === 'exportAll' && decoratedClass(p, i.from, name, n + 1),
    );
  };
  for (const p of ps)
    for (const m of Object.values(p.modules)) {
      const head = m.items[0];
      if (head && (m.always || (head.t === 'stmt' && head.always === true))) {
        itemIds(m.path, head).forEach((x) => mark.add(x));
        mark.add(`file:${m.path}`);
      }
      const imports = new Map(
        m.items.flatMap((i) =>
          i.t === 'import' && !i.typeOnly ? [[i.local, i] as const] : [],
        ),
      );
      m.items.forEach((i, n) => {
        if (i.t !== 'class' || i.base === undefined) return;
        const via = imports.get(i.base);
        const local = m.items.find((j) => j.t === 'class' && j.name === i.base);
        const base = via
          ? decoratedClass(p, via.from, via.imported)
          : local?.t === 'class' && local.decorated === true;
        if (!base) return;
        for (const later of m.items.slice(n))
          if (later.t === 'decl' || later.t === 'class')
            decorated.add(`decl:${m.path}#${later.name}`);
        decorated.add(`load:${m.path}`);
        decorated.add(`statements:${m.path}`);
      });
    }
  const ctors = new Set<string>();
  const [first, ...rest] = ps;
  for (const p of ps)
    for (const m of Object.values(p.modules))
      for (const i of m.items) {
        if (i.t !== 'class' || !i.ctor) continue;
        const flips = [first, ...rest].some((q) =>
          q?.modules[m.path]?.items.some(
            (j) =>
              j.t === 'class' &&
              j.name === i.name &&
              (j.decorated === true) !== (i.decorated === true),
          ),
        );
        if (flips) ctors.add(`fn:${m.path}#${i.name}.constructor`);
      }
  return [
    { name: 'file mark', modules: new Set(), ids: mark },
    { name: 'decorated base', modules: new Set(), ids: decorated },
    {
      name: 'a changed default the recorder cannot mark',
      modules: new Set(),
      ids: ps.length === 2 ? unmarkedChanges(ps[0]!, ps[1]!) : new Set(),
    },
    {
      name: 'constructor of a class that gains or loses a decorator',
      modules: new Set(),
      ids: ctors,
    },
  ];
}

const allowedFor = (as: Allowance[], id: string) =>
  as.find((a) => a.modules.has(moduleOf(id)) || a.ids?.has(id) === true)?.name;

function same(where: string, m: unknown, r: unknown, out: string[]) {
  const a = show(m);
  const b = show(r);
  if (a !== b) out.push(`${where}\n  model ${a}\n  real  ${b}`);
}

/** What must be equal between the model's view and the real one of one program. */
function equal(vm: View, vr: View, as: Allowance[]): string[] {
  const out: string[] = [...vr.pairing.problems];
  same('unit ids', sorted(vm.units.keys()), sorted(vr.units.keys()), out);
  for (const [id, u] of vm.units) {
    const r = vr.units.get(id);
    if (!r) continue;
    const extra = r.deps.filter((d) => !u.deps.includes(d));
    const coarse =
      id.startsWith('load:') &&
      u.deps.every((d) => r.deps.includes(d)) &&
      extra.every((d) => allowedFor(as, d) === 'decorated base');
    if (!coarse) same(`deps of ${id}`, u.deps, r.deps, out);
    same(`expands of ${id}`, u.expands, r.expands, out);
  }
  const firstMark = (spec: string) =>
    allowedFor(as, `file:${spec}`) === 'file mark';
  const anyFirst = [...vm.specs.keys()].some(firstMark);
  if (!(anyFirst && vm.always.every((x) => vr.always.includes(x))))
    same('always', vm.always, vr.always, out);
  for (const [spec, s] of vm.specs) {
    const r = vr.specs.get(spec)!;
    const loose = allowedFor(as, `load:${spec}`) === 'decorated base';
    for (const k of ['registered', 'suites', 'marked', 'loadModules'] as const)
      same(`${k} of ${spec}`, s[k], r[k], out);
    if (!(firstMark(spec) && r.alwaysFile))
      same(`alwaysFile of ${spec}`, s.alwaysFile, r.alwaysFile, out);
    if (!loose)
      for (const k of [
        'sequence',
        'order',
        'orderOnly',
        'neighbors',
        'reflectedSequence',
      ] as const)
        same(`${k} of ${spec}`, s[k], r[k], out);
    same(
      `reflected keys of ${spec}`,
      sorted(s.reflectedMade.keys()),
      sorted(r.reflectedMade.keys()),
      out,
    );
  }
  for (const [path, names] of vm.exportNames)
    same(`exportNames of ${path}`, names, vr.exportNames.get(path), out);
  const statements = as.some(
    (a) => a.name === 'decorated base' && (a.ids?.size ?? 0) > 0,
  );
  for (const [start, c] of vm.closures) {
    const r = vr.closures.get(start);
    const wider =
      statements && r !== undefined && [...c.keys()].every((k) => r.has(k));
    if (!wider)
      same(
        `closure keys from ${start}`,
        sorted(c.keys()),
        r ? sorted(r.keys()) : 'none',
        out,
      );
  }
  same('all() keys', sorted(vm.all.keys()), sorted(vr.all.keys()), out);
  return out;
}

/** The model and the real tree agree on what an edit changes: a text differs in one exactly when it differs in the other. */
function together(
  m0: View,
  m1: View,
  r0: View,
  r1: View,
  as: Allowance[],
): { out: string[]; allowed: Map<string, number> } {
  const out: string[] = [];
  const allowed = new Map<string, number>();
  const deferred: string[] = [];
  const one = (
    where: string,
    a0: string | undefined,
    a1: string | undefined,
    b0: string | undefined,
    b1: string | undefined,
    id?: string,
  ) => {
    if (
      a0 === undefined ||
      a1 === undefined ||
      b0 === undefined ||
      b1 === undefined
    )
      return;
    const m = a0 !== a1;
    const r = b0 !== b1;
    if (m === r) return;
    if (m && allowedFor(as, id ?? '') === 'decorated base') {
      allowed.set('decorated base', (allowed.get('decorated base') ?? 0) + 1);
      return;
    }
    if (m) {
      out.push(
        `${where}: the model changes, the real tree does not (FINER)\n  model ${a0}\n     -> ${a1}\n  real  ${b0}`,
      );
      return;
    }
    const why = id === undefined ? undefined : allowedFor(as, id);
    if (why !== undefined) {
      allowed.set(why, (allowed.get(why) ?? 0) + 1);
      return;
    }
    const text = `${where}: the real tree changes, the model does not (coarser)\n  model ${a0}\n  real  ${b0}\n     -> ${b1}`;
    if (id === undefined) deferred.push(text);
    else out.push(text);
  };
  const maps = (
    where: string,
    a0: Map<string, string>,
    a1: Map<string, string>,
    b0: Map<string, string>,
    b1: Map<string, string>,
  ) => {
    for (const [k, v] of a0)
      one(`${where} ${k}`, v, a1.get(k), b0.get(k), b1.get(k), k);
  };
  const texts = (v: View) => new Map([...v.units].map(([k, u]) => [k, u.text]));
  maps('text of', texts(m0), texts(m1), texts(r0), texts(r1));
  maps('all()', m0.all, m1.all, r0.all, r1.all);
  for (const [start, c] of m0.closures)
    maps(
      `closure from ${start}:`,
      c,
      m1.closures.get(start) ?? new Map(),
      r0.closures.get(start) ?? new Map(),
      r1.closures.get(start) ?? new Map(),
    );
  for (const [spec, s] of m0.specs) {
    const s1 = m1.specs.get(spec);
    const t0 = r0.specs.get(spec);
    const t1 = r1.specs.get(spec);
    if (!s1 || !t0 || !t1) continue;
    one(
      `load program of ${spec}`,
      s.loadText,
      s1.loadText,
      t0.loadText,
      t1.loadText,
    );
    one(
      `load program of ${spec} alone`,
      s.loadSpecText,
      s1.loadSpecText,
      t0.loadSpecText,
      t1.loadSpecText,
    );
    maps(
      `reflected of ${spec}:`,
      s.reflectedMade,
      s1.reflectedMade,
      t0.reflectedMade,
      t1.reflectedMade,
    );
  }
  one('projectKey()', m0.key, m1.key, r0.key, r1.key);
  if (deferred.length && allowed.size === 0) out.push(...deferred);
  else if (deferred.length)
    allowed.set('a whole that holds an allowed text', deferred.length);
  return { out, allowed };
}

/** A header changes in the model exactly when it changes in the real tree. */
function headers(v0: View, v1: View, as: Allowance[]): string[] {
  const out: string[] = [];
  const check = (
    what: string,
    a: [string, string][],
    b: [string, string][],
  ) => {
    const ownTo0 = new Map(a.map(([m, r]) => [r, m]));
    const ownTo1 = new Map(b.map(([m, r]) => [r, m]));
    const modelTo0 = new Map(a);
    const modelTo1 = new Map(b);
    for (const [r, m] of ownTo0) {
      const m1 = ownTo1.get(r);
      if (m1 !== undefined && m1 !== m)
        out.push(
          `${what}: the real ${JSON.stringify(r)} stays, the model's goes from ${JSON.stringify(m)} to ${JSON.stringify(m1)}`,
        );
    }
    for (const [m, r] of modelTo0) {
      const r1 = modelTo1.get(m);
      if (r1 !== undefined && r1 !== r)
        out.push(
          `${what}: the model's ${JSON.stringify(m)} stays, the real one goes from ${JSON.stringify(r)} to ${JSON.stringify(r1)}`,
        );
    }
  };
  const marked = (spec: string) =>
    allowedFor(as, `file:${spec}`) === 'file mark';
  for (const [spec, a] of v0.pairing.tests)
    if (!marked(spec))
      check(`test of ${spec}`, a, v1.pairing.tests.get(spec) ?? []);
  for (const [spec, a] of v0.pairing.suites)
    if (!marked(spec))
      check(`suite of ${spec}`, a, v1.pairing.suites.get(spec) ?? []);
  return out;
}

const withoutPackageDeps = (p: Program): Program => {
  const q = clone(p);
  for (const pkg of Object.values(q.packages)) pkg.deps = [];
  return q;
};

type Built = { m: View; r: View; unexported: number };

const UNEXPORTED =
  'a name that resolves to no export reads its module’s export set';

/**
 * The real tree's edge the model has no rule for: a name of a module that resolves to no export (the module
 * parses, has no `export *`, and exports no such name) is a property of the module's object, which code can
 * put there, so the unit that reads it expands the module, as a namespace read whole does. The readers are an
 * import or a re-export of such a name, and the unit that holds a member read `ns.name` of a namespace import
 * of the module. The model's units get the same edges by this rule, from the program alone, before anything
 * is compared; every comparison after stays exact. Returns how many edges were added.
 */
function unexported(m: ModelTree, p: Program): number {
  const none = (from: string, name: string) => {
    const mod = p.modules[from];
    return (
      mod !== undefined &&
      !unparsable(mod) &&
      !mod.items.some((i) => i.t === 'exportAll') &&
      !m.exportNames(from).includes(name)
    );
  };
  let added = 0;
  const add = (id: string, from: string) => {
    const u = m.units.get(id);
    if (u === undefined || u.expands.includes(from)) return;
    u.expands.push(from);
    added++;
  };
  for (const mod of Object.values(p.modules)) {
    if (unparsable(mod)) continue;
    const spaces = new Map<string, string>();
    const tops = new Set<string>();
    for (const i of mod.items) {
      if (i.t === 'import' && !i.typeOnly && none(i.from, i.imported))
        add(`imp:${mod.path}#${i.local}`, i.from);
      if (i.t === 'reexport' && none(i.from, i.imported))
        add(`rex:${mod.path}#${i.exported}`, i.from);
      if (i.t === 'importNs') spaces.set(i.local, i.from);
      if (i.t === 'decl' || i.t === 'func' || i.t === 'class') tops.add(i.name);
    }
    if (spaces.size === 0) continue;
    const visit = (at: unknown, holder: string): void => {
      if (Array.isArray(at)) return at.forEach((x) => visit(x, holder));
      if (typeof at !== 'object' || at === null) return;
      const node = at as Record<string, unknown>;
      const inner =
        node['t'] === 'fn'
          ? (m.fnUnit.get(node as unknown as FnExpr) ?? holder)
          : holder;
      const of = node['of'] as Record<string, unknown> | undefined;
      if (node['t'] === 'get' && of?.['t'] === 'ref') {
        const name = String(of['name']);
        const from = spaces.get(name);
        if (
          from !== undefined &&
          !tops.has(name) &&
          none(from, String(node['prop']))
        )
          add(holder, from);
      }
      for (const [key, x] of Object.entries(node))
        if (key !== 'uid') visit(x, inner);
    };
    for (const i of mod.items)
      visit(
        i,
        i.t === 'decl' || i.t === 'func' || i.t === 'class'
          ? `decl:${mod.path}#${i.name}`
          : `load:${mod.path}`,
      );
  }
  return added;
}

/**
 * The model gives `import type` a unit that no rule reaches (its `item` does
 * not look at `typeOnly`, and references and loads skip such an import); the
 * real writing removes the declaration. Those units are left out of the
 * model's side.
 */
const typeOnlyUnits = (p: Program) =>
  new Set(
    Object.values(p.modules).flatMap((m) =>
      m.items.flatMap((i) =>
        i.t === 'import' && i.typeOnly ? [`imp:${m.path}#${i.local}`] : [],
      ),
    ),
  );

/**
 * A control for the comparison itself: with ALIBI_PARITY_SABOTAGE set, one
 * part of the real side is spoiled, and the comparison of that part must go
 * red somewhere on the seeds.
 */
const SABOTAGE = process.env['ALIBI_PARITY_SABOTAGE'];

function sabotage(v: View, side: 0 | 1) {
  const first = <K, V>(
    m: Map<K, V>,
    ok: (x: V, k: K) => boolean = () => true,
  ) => [...m].find(([k, x]) => ok(x, k));
  const spec = first(v.specs)?.[1];
  switch (SABOTAGE) {
    case 'ids': {
      const hit = first(v.units, (_u, k) => !k.startsWith('load:'));
      if (hit) v.units.delete(hit[0]);
      return;
    }
    case 'deps':
      first(v.units, (u) => u.deps.length > 0)?.[1].deps.pop();
      return;
    case 'expands':
      first(v.units)?.[1].expands.push('x');
      return;
    case 'finer':
      for (const u of v.units.values()) u.text = 'same';
      return;
    case 'coarser':
      for (const u of v.units.values()) u.text = `${u.text}${side}`;
      return;
    case 'registered':
      spec?.registered.reverse();
      return;
    case 'suites':
      spec?.suites.push(')');
      return;
    case 'sequence':
      if (spec) spec.sequence = [];
      return;
    case 'order':
      if (spec) spec.order = [];
      return;
    case 'orderOnly':
      if (spec) spec.orderOnly = ['s'];
      return;
    case 'neighbors':
      if (spec) spec.neighbors = new Map();
      return;
    case 'marked':
      if (spec) spec.marked = !spec.marked;
      return;
    case 'alwaysFile':
      if (spec) spec.alwaysFile = !spec.alwaysFile;
      return;
    case 'loadModules':
      spec?.loadModules.pop();
      return;
    case 'loadText':
      if (spec) spec.loadText = `${spec.loadText}${side}`;
      return;
    case 'reflected':
      if (spec) spec.reflectedMade = new Map();
      return;
    case 'exportNames':
      first(v.exportNames, (x) => x.length > 1)?.[1].reverse();
      return;
    case 'closure':
      first(v.closures, (c) => c.size > 0)?.[1].clear();
      return;
    case 'all':
      v.all.clear();
      return;
    case 'key':
      v.key = `${v.key}${side}`;
      return;
    case 'always':
      v.always.push('x');
      return;
    case 'headers': {
      const tests = first(v.pairing.tests)?.[1];
      if (tests?.[0] && side === 1) tests[0][1] = 'other';
      return;
    }
  }
}

function build(p: Program, platform: Platform, side: 0 | 1): Built {
  const q: Program = { ...p, platform };
  const m = new ModelTree(q, RULES);
  const added = unexported(m, q);
  const loads = new ModelTree(withoutPackageDeps(q), RULES);
  const r = tree(print(q, platform).project);
  const real = view(r, q, Pairing.of(m, r, q.specs), r.projectKey());
  if (SABOTAGE !== undefined) sabotage(real, side);
  return {
    m: view(m, q, Pairing.identity(), modelKey(m), loads, typeOnlyUnits(q)),
    r: real,
    unexported: added,
  };
}

type Outcome = { problems: string[]; allowed: Map<string, number> };

/** Parity on one program and one edit of it, on both platforms. */
function parity(p: Program, edited: Program): Outcome {
  const problems: string[] = [];
  const allowed = new Map<string, number>();
  for (const platform of PLATFORMS) {
    const at = (x: string) => `[${platform}] ${x}`;
    const as = allowances(p, edited);
    const b0 = build(p, platform, 0);
    const b1 = build(edited, platform, 1);
    problems.push(
      ...equal(b0.m, b0.r, as).map(at),
      ...equal(b1.m, b1.r, as).map(at),
    );
    const t = together(b0.m, b1.m, b0.r, b1.r, as);
    problems.push(...t.out.map(at), ...headers(b0.r, b1.r, as).map(at));
    for (const [k, n] of t.allowed) allowed.set(k, (allowed.get(k) ?? 0) + n);
    const edges = b0.unexported + b1.unexported;
    if (edges > 0)
      allowed.set(UNEXPORTED, (allowed.get(UNEXPORTED) ?? 0) + edges);
  }
  return { problems, allowed };
}

type Tally = {
  programs: number;
  edits: number;
  inDomain: number;
  out: Map<string, number>;
  allowed: Map<string, number>;
  kinds: Map<string, number>;
  failures: string[];
  firstSeed: number | undefined;
};

const bump = (m: Map<string, number>, k: string, n = 1) =>
  m.set(k, (m.get(k) ?? 0) + n);

function sweep(fragment: GenOptions['fragment']): Tally {
  const o: GenOptions = { fragment };
  const tally: Tally = {
    programs: 0,
    edits: 0,
    inDomain: 0,
    out: new Map(),
    allowed: new Map(),
    kinds: new Map(),
    failures: [],
    firstSeed: undefined,
  };
  for (let seed = 0; seed < SEEDS; seed++) {
    const p = genProgram(seed, o);
    tally.programs++;
    const why = inDomain(p);
    for (let e = 0; e < EDITS; e++) {
      const { p: edited, kind } = editProgram(p, seed * 31 + e, o);
      tally.edits++;
      const reason = why ?? inDomain(edited);
      if (reason !== undefined) {
        bump(tally.out, reason);
        continue;
      }
      tally.inDomain++;
      bump(tally.kinds, kind);
      let outcome: Outcome;
      try {
        outcome = parity(p, edited);
      } catch (error) {
        outcome = {
          problems: [`threw: ${(error as Error).stack ?? String(error)}`],
          allowed: new Map(),
        };
      }
      for (const [k, n] of outcome.allowed) bump(tally.allowed, k, n);
      if (outcome.problems.length) {
        tally.firstSeed ??= seed;
        tally.failures.push(
          `seed ${seed} (${fragment}), edit ${e} (seed ${seed * 31 + e}) "${kind}": ${outcome.problems.length} differences\n${outcome.problems.slice(0, 4).join('\n')}`,
        );
      }
    }
  }
  return tally;
}

const report = (t: Tally) =>
  JSON.stringify({
    programs: t.programs,
    edits: t.edits,
    inDomain: t.inDomain,
    out: Object.fromEntries(t.out),
    allowed: Object.fromEntries(t.allowed),
    kinds: Object.fromEntries(t.kinds),
    failing: t.failures.length,
    firstSeed: t.firstSeed,
  });

const GENERATED = 'the real tree against the model on generated programs';
const PINNED = "the real tree against the model on the model's pinned programs";
pinned.own.add(GENERATED).add(PINNED).add('programs pinned for a rule');

describe.each(['direct', 'any'] as const)(`${GENERATED} (%s)`, (fragment) => {
  it(`agrees on ${SEEDS} programs and ${EDITS} edits of each`, () => {
    const t = sweep(fragment);
    console.log(`parity ${fragment} ${report(t)}`);
    if (t.failures.length)
      throw new Error(
        `${t.failures.length} failing pairs, the first at seed ${t.firstSeed}\n\n${t.failures.slice(0, 3).join('\n\n')}`,
      );
    expect(t.inDomain).toBeGreaterThan(0);
  });
});

/** Programs for a rule the generators reach too rarely: each pair needs the rule. */
const RULE_PAIRS: { rule: string; before: Program; after: Program }[] = (() => {
  const injected = (value: number) =>
    program([
      mod('m', [
        decl('tok', num(value), { exported: true }),
        cls('C', {
          decorated: true,
          ctor: fn([{ name: 'v', inject: 'tok' }], []),
        }),
      ]),
      mod('a.spec', [imp('m', 'C'), test('t', [ex(make(ref('C')))])]),
    ]);
  const defaults = (value: number) =>
    program([
      mod('m', [
        func('g', [{ name: 'a', def: num(value) }], [], true),
        decl('h', fn([{ name: 'a', pattern: ['a'], def: num(value) }], []), {
          exported: true,
        }),
      ]),
      mod('a.spec', [
        imp('m', 'g'),
        imp('m', 'h'),
        test('t', [ex(call(ref('g'))), ex(call(ref('h')))]),
      ]),
    ]);
  return [
    { rule: 'keepCompilerInputs', before: injected(1), after: injected(2) },
    {
      rule: 'a markable default and an unmarkable one, changed',
      before: defaults(1),
      after: defaults(2),
    },
  ];
})();

describe('the real tree against the model on programs pinned for a rule', () => {
  it.each(RULE_PAIRS.map((x) => [x.rule, x] as const))('%s', (_rule, x) => {
    expect(inDomain(x.before)).toBeUndefined();
    expect(inDomain(x.after)).toBeUndefined();
    const outcome = parity(x.before, x.after);
    expect(outcome.problems).toEqual([]);
  });
});

await import('./model/hunts.model.spec');
await import('./model/wrong-reports.model.spec');
await import('./model/wrong-reports-2.model.spec');
await import('./model/wrong-reports-3.model.spec');

describe(PINNED, () => {
  it('agrees on every program of the four spec files that is in the domain, alone and with the next one its test built', () => {
    const seen = new Set<string>();
    const out = new Map<string, number>();
    let programs = 0;
    let inside = 0;
    let pairs = 0;
    const failures: string[] = [];
    const allowed = new Map<string, number>();
    for (const [name, list] of pinned.recorded) {
      const ps = (list as Program[]).filter((p) => {
        const key = JSON.stringify(p, (_k, v: unknown) =>
          typeof v === 'number' && !Number.isFinite(v) ? String(v) : v,
        );
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      programs += ps.length;
      const ins = ps.map((p) => {
        const why = inDomain(p);
        if (why !== undefined) bump(out, why);
        else inside++;
        return why === undefined;
      });
      ps.forEach((p, n) => {
        if (!ins[n]) return;
        const next = ps[n + 1] !== undefined && ins[n + 1] ? ps[n + 1]! : p;
        if (next !== p) pairs++;
        let outcome: Outcome;
        try {
          outcome = parity(p, next);
        } catch (error) {
          outcome = {
            problems: [`threw: ${(error as Error).stack ?? String(error)}`],
            allowed: new Map(),
          };
        }
        for (const [k, c] of outcome.allowed) bump(allowed, k, c);
        if (outcome.problems.length)
          failures.push(
            `"${name}", program ${n}${next !== p ? ` and ${n + 1}` : ''}: ${outcome.problems.length} differences\n${outcome.problems.slice(0, 4).join('\n')}`,
          );
      });
    }
    console.log(
      `pinned ${JSON.stringify({ tests: pinned.recorded.size, programs, inDomain: inside, pairs, out: Object.fromEntries(out), allowed: Object.fromEntries(allowed), failing: failures.length })}`,
    );
    if (failures.length)
      throw new Error(
        `${failures.length} failing pinned programs\n\n${failures.slice(0, 3).join('\n\n')}`,
      );
    expect(inside).toBeGreaterThan(0);
  });
});
