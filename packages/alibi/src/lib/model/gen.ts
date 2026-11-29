/**
 * Random programs and random edits for the proofs, and a shrinker that cuts
 * a failing pair of programs down to something a person can read.
 */
import {
  PKG,
  add,
  call,
  clone,
  decl,
  ex,
  expectToBe,
  fn,
  func,
  get,
  imp,
  item,
  local,
  num,
  obj,
  ref,
  ret,
  make,
  self,
  set,
  stmt,
  str,
  type Expr,
  type FnExpr,
  type Item,
  type Module,
  type Param,
  type Program,
  type Stmt,
} from './lang';
import { settle } from './truth';

export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = (seed * 2654435761 + 0x9e3779b9) >>> 0;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(xs: readonly T[]): T {
    return xs[this.int(xs.length)]!;
  }
  some<T>(xs: readonly T[], max: number): T[] {
    const pool = [...xs];
    const out: T[] = [];
    const want = Math.min(pool.length, this.int(max + 1));
    while (out.length < want)
      out.push(pool.splice(this.int(pool.length), 1)[0]!);
    return out;
  }
}

/**
 * `direct`: tests share state only by assigning top-level bindings or their
 * properties by name. `any`: also through the registry, dynamic imports and
 * import cycles, which the rules do not claim to see.
 */
export type GenOptions = { fragment: 'direct' | 'any' };

type Kind = 'n' | 'l' | 'o' | 'f' | 'ns' | 'c';
type Name = {
  name: string;
  kind: Kind;
  arity: number;
  own: boolean;
  exports?: Name[];
};

type Ctx = { r: Rng; o: GenOptions; files: string[]; hasGlobal: boolean };

const FILES = ['data/a.txt', 'data/b.txt'];
let hole = 0;
const open = (): Expr => ({ t: 'hole', id: hole++ });

/** Property names no generated module declares: what code may put on a namespace object. */
const SPARE = ['z', 'w', 'default'] as const;

function numExpr(c: Ctx, scope: Name[], locals: string[], depth = 0): Expr {
  const r = c.r;
  const of = (k: Kind) => scope.filter((n) => n.kind === k);
  const leaf = (): Expr => {
    const nums = [...of('n'), ...of('l')].map((n) => n.name).concat(locals);
    return nums.length && r.chance(0.7) ? ref(r.pick(nums)) : num(r.int(5));
  };
  if (depth > 2 || r.chance(0.3)) return leaf();
  if (of('c').length && r.chance(0.2)) {
    const name = r.pick(of('c')).name;
    const built = make(
      ref(name),
      ...(r.chance(0.3) ? [numExpr(c, scope, locals, depth + 1)] : []),
    );
    const y = r.int(5);
    if (y === 0) return get(built, 'a');
    if (y === 1) return get(built, 'b');
    if (y === 2)
      return call(get(built, 'm'), numExpr(c, scope, locals, depth + 1));
    return y === 3 ? get(built, 'g') : get(ref(name), 's');
  }
  const sub = () => numExpr(c, scope, locals, depth + 1);
  const x = r.int(20);
  const ownLets = scope.filter((n) => n.kind === 'l' && n.own);
  // An assignment as the right side of a sum: both sides are worked out
  // before either is made a primitive.
  if (x < 5 && ownLets.length && r.chance(0.1))
    return add(sub(), set(ref(r.pick(ownLets).name), num(r.int(4))));
  if (x < 5) return add(sub(), sub());
  if (x < 8 && of('o').length)
    return get(ref(r.pick(of('o')).name), r.pick(['a', 'b']));
  if (x < 12 && of('f').length) {
    const f = r.pick(of('f'));
    return call(
      ref(f.name),
      ...Array.from({ length: r.int(f.arity + 1) }, sub),
    );
  }
  if (x < 13) return { t: 'cond', c: sub(), a: sub(), b: sub() };
  if (x < 15 && of('ns').length) {
    const ns = r.pick(of('ns'));
    const nums = (ns.exports ?? []).filter(
      (n) => n.kind === 'n' || n.kind === 'l',
    );
    // A name the module may not export: whatever code put on its object.
    if (r.chance(0.3)) return get(ref(ns.name), r.pick(SPARE));
    if (nums.length) return get(ref(ns.name), r.pick(nums).name);
  }
  if (x < 16) return call(get(ref('reg'), 'get'), str(r.pick(['k0', 'k1'])));
  if (x < 17)
    return r.chance(0.5)
      ? call(ref('readFile'), str(r.pick(c.files)))
      : { t: 'macro', file: r.pick(c.files) };
  if (x < 18)
    return r.chance(0.5)
      ? call(ref('exists'), str(r.pick(c.files)))
      : call(ref('readDir'), str('data'));
  if (x < 19 && c.hasGlobal) return call(ref('inject'), str('g'));
  if (of('f').length)
    return call(
      ref(r.chance(0.3) ? 'shape' : 'arity'),
      ref(r.pick(of('f')).name),
    );
  return leaf();
}

function effect(
  c: Ctx,
  scope: Name[],
  locals: string[],
  top: boolean,
  localLets: string[] = [],
): Stmt | undefined {
  const r = c.r;
  const lets = [
    ...scope.filter((n) => n.kind === 'l' && n.own),
    ...localLets.map((name) => ({ name })),
  ];
  const objs = scope.filter((n) => n.kind === 'o');
  const fns = scope.filter((n) => n.kind === 'f');
  const x = r.int(10);
  if (x < 3 && lets.length) {
    const l = r.pick(lets).name;
    return ex(
      set(
        ref(l),
        r.chance(0.5)
          ? add(ref(l), num(1 + r.int(3)))
          : numExpr(c, scope, locals, 2),
      ),
    );
  }
  if (x < 5 && objs.length)
    return ex(
      set(
        get(ref(r.pick(objs).name), r.pick(['a', 'b'])),
        numExpr(c, scope, locals, 2),
      ),
    );
  if (x < 7 && fns.length) {
    const f = r.pick(fns);
    return ex(
      call(
        ref(f.name),
        ...Array.from({ length: r.int(f.arity + 1) }, () =>
          numExpr(c, scope, locals, 2),
        ),
      ),
    );
  }
  const spaces = scope.filter((n) => n.kind === 'ns');
  if (x === 9 && spaces.length) {
    const ns = r.pick(spaces);
    const taken = (ns.exports ?? []).map((n) => n.name);
    return ex(
      set(
        get(
          ref(ns.name),
          taken.length && r.chance(0.1) ? r.pick(taken) : r.pick(SPARE),
        ),
        numExpr(c, scope, locals, 2),
      ),
    );
  }
  if (x < 8 && (top || c.o.fragment === 'any'))
    return ex(
      call(
        get(ref('reg'), 'set'),
        str(r.pick(['k0', 'k1'])),
        numExpr(c, scope, locals, 2),
      ),
    );
  return undefined;
}

function genFn(
  c: Ctx,
  scope: Name[],
  modules: string[],
): { params: Param[]; body: Stmt[] } {
  const r = c.r;
  const nums = scope.filter((n) => n.kind === 'n' && n.own);
  const params: Param[] = ['a', 'b'].slice(0, r.int(3)).map((name) => {
    if (r.chance(0.06))
      return { name, pattern: [name], def: obj({ [name]: num(r.int(4)) }) };
    if (r.chance(0.2)) return { name, def: numExpr(c, scope, [], 2) };
    if (r.chance(0.08) && nums.length)
      return { name, inject: r.pick(nums).name };
    return r.chance(0.2)
      ? { name, type: r.pick(['number', 'string']) }
      : { name };
  });
  const locals = params.map((p) => p.name);
  const body: Stmt[] = [];
  for (let i = r.int(3); i > 0; i--) {
    const s = effect(c, scope, locals, false);
    if (s) body.push(s);
  }
  if (r.chance(0.2)) {
    body.push(local('t', numExpr(c, scope, locals, 1)));
    locals.push('t');
  }
  if (c.o.fragment === 'any' && modules.length && r.chance(0.08)) {
    body.push(local('d', { t: 'dyn', spec: str(r.pick(modules)) }));
    body.push(ret(call(ref('keys'), ref('d'))));
    return { params, body };
  }
  body.push(ret(numExpr(c, scope, locals)));
  return { params, body };
}

function genImports(
  c: Ctx,
  earlier: Map<string, Name[]>,
  scope: Name[],
  items: Item[],
  spec: boolean,
  exported: Name[],
) {
  const r = c.r;
  let n = 0;
  for (const [path, names] of earlier) {
    if (!r.chance(spec ? 0.8 : 0.55)) continue;
    const x = r.next();
    if (x < 0.6 || spec) {
      for (const name of r.some(names, 3)) {
        if (scope.some((s) => s.name === name.name)) continue;
        items.push(imp(path, name.name));
        scope.push({ ...name, own: false });
      }
      if (r.chance(0.08)) {
        const local = `zz${n++}`;
        items.push(imp(path, r.pick(['z', 'w']), local));
        scope.push({ name: local, kind: 'n', arity: 0, own: false });
      }
      if (
        !spec &&
        r.chance(0.06) &&
        !exported.some((e) => e.name === 'z') &&
        !names.some((e) => e.name === 'z')
      ) {
        items.push(
          item({ t: 'reexport', from: path, imported: 'z', exported: 'z' }),
        );
      }
      if (spec && r.chance(0.25)) {
        items.push(item({ t: 'importNs', from: path, local: `ns${n}` }));
        scope.push({
          name: `ns${n++}`,
          kind: 'ns',
          arity: 0,
          own: false,
          exports: names,
        });
      }
    } else if (x < 0.8) {
      items.push(item({ t: 'importNs', from: path, local: `ns${n}` }));
      scope.push({
        name: `ns${n++}`,
        kind: 'ns',
        arity: 0,
        own: false,
        exports: names,
      });
    } else if (x < 0.87) items.push(item({ t: 'importFx', from: path }));
    else if (x < 0.94) {
      items.push(item({ t: 'exportAll', from: path }));
      for (const name of names)
        if (!exported.some((e) => e.name === name.name)) exported.push(name);
    } else if (names.length) {
      const name = r.pick(names);
      if (exported.some((e) => e.name === `${name.name}r`)) continue;
      items.push(
        item({
          t: 'reexport',
          from: path,
          imported: name.name,
          exported: `${name.name}r`,
        }),
      );
      exported.push({ ...name, name: `${name.name}r` });
    }
  }
}

function genModule(
  c: Ctx,
  path: string,
  tag: string,
  earlier: Map<string, Name[]>,
  hasPkg: boolean,
): { m: Module; exported: Name[] } {
  const r = c.r;
  const items: Item[] = [];
  const scope: Name[] = [];
  const exported: Name[] = [];
  genImports(c, earlier, scope, items, false, exported);
  if (hasPkg && r.chance(0.3)) {
    items.push(imp(`${PKG}p1`, 'v', `n${tag}p`));
    scope.push({ name: `n${tag}p`, kind: 'n', arity: 0, own: false });
  }
  const declare = (name: Name, i: Item) => {
    items.push(i);
    scope.push(name);
    if ('exported' in i && i.exported) exported.push(name);
  };
  const count = 3 + r.int(5);
  for (let k = 0; k < count; k++) {
    const exp = r.chance(0.7);
    const x = r.int(22);
    if (x >= 20) {
      // Also a class from another module: whether the name is certain to
      // hold a class is then a question about that module.
      const bases = scope.filter((n) => n.kind === 'c');
      const name = `c${tag}${k}`;
      declare(
        { name, kind: 'c', arity: 0, own: true },
        item({
          t: 'class',
          name,
          exported: exp,
          ...(bases.length && r.chance(0.3)
            ? { base: r.pick(bases).name }
            : {}),
          fields: [
            {
              key: 'a',
              value: ((lets) =>
                lets.length && r.chance(0.15)
                  ? set(ref(r.pick(lets).name), num(r.int(4)))
                  : numExpr(c, scope, [], 2))(
                scope.filter((n) => n.kind === 'l' && n.own),
              ),
            },
            { key: 'b', value: num(r.int(4)) },
          ],
          statics: r.chance(0.4)
            ? [
                {
                  key: 's',
                  value: r.chance(0.7)
                    ? num(r.int(4))
                    : numExpr(c, scope, [], 2),
                },
              ]
            : [],
          methods: [
            {
              key: 'm',
              fn: fn(
                ['p'],
                [ret(add(get(self, 'a'), numExpr(c, scope, ['p'], 2)))],
              ),
            },
            ...(r.chance(0.5)
              ? [
                  {
                    key: 'g',
                    fn: fn([], [ret(add(get(self, 'b'), num(r.int(3))))]),
                    getter: true,
                  },
                ]
              : []),
          ],
          ...(r.chance(0.2) ? { decorated: true } : {}),
          ...(r.chance(0.3)
            ? {
                ctor: fn(
                  [
                    r.chance(0.35)
                      ? {
                          name: 'v',
                          def: r.chance(0.4)
                            ? get(self, 'a')
                            : numExpr(c, scope, [], 2),
                        }
                      : 'v',
                  ],
                  [ex(set(get(self, 'b'), numExpr(c, scope, ['v'], 2)))],
                ),
              }
            : {}),
        }),
      );
    } else if (x < 5)
      declare(
        { name: `n${tag}${k}`, kind: 'n', arity: 0, own: true },
        decl(`n${tag}${k}`, numExpr(c, scope, [], 1), { exported: exp }),
      );
    else if (x < 7)
      declare(
        { name: `l${tag}${k}`, kind: 'l', arity: 0, own: true },
        decl(`l${tag}${k}`, num(r.int(4)), { exported: exp, kind: 'let' }),
      );
    else if (x < 10)
      declare(
        { name: `o${tag}${k}`, kind: 'o', arity: 0, own: true },
        decl(
          `o${tag}${k}`,
          obj({ a: numExpr(c, scope, [], 2), b: num(r.int(4)) }),
          { exported: exp },
        ),
      );
    else if (x < 15) {
      const f = genFn(c, scope, [...earlier.keys()]);
      declare(
        { name: `f${tag}${k}`, kind: 'f', arity: f.params.length, own: true },
        func(`f${tag}${k}`, f.params, f.body, exp),
      );
    } else if (x < 16) {
      const f = genFn(c, scope, [...earlier.keys()]);
      declare(
        { name: `f${tag}${k}`, kind: 'f', arity: f.params.length, own: true },
        decl(`f${tag}${k}`, fn(f.params, f.body), { exported: exp }),
      );
    } else if (x < 18) {
      const s = effect(c, scope, [], true);
      if (s?.t === 'expr') items.push(stmt(s.e));
    } else {
      const fns = scope.filter((n) => n.kind === 'f');
      const objs = scope.filter((n) => n.kind === 'o');
      const init =
        fns.length && r.chance(0.5)
          ? call(ref(r.pick(fns).name))
          : objs.length
            ? get(ref(r.pick(objs).name), 'a')
            : undefined;
      if (init)
        declare(
          { name: `n${tag}${k}`, kind: 'n', arity: 0, own: true },
          decl(`n${tag}${k}`, init, { exported: exp }),
        );
    }
  }
  const own = exported.filter((n) => n.own);
  if (own.length && r.chance(0.05)) {
    const name = r.pick(own);
    items.push(
      item({
        t: 'reexport',
        from: path,
        imported: name.name,
        exported: `${name.name}s`,
      }),
    );
    exported.push({ ...name, name: `${name.name}s` });
  }
  return { m: { path, items }, exported };
}

function genSpec(
  c: Ctx,
  path: string,
  tag: string,
  modules: Map<string, Name[]>,
  hasPkg: boolean,
): Module {
  const r = c.r;
  const items: Item[] = [];
  const scope: Name[] = [];
  genImports(c, modules, scope, items, true, []);
  if (hasPkg && r.chance(0.25)) {
    items.push(imp(`${PKG}p0`, 'v', 'npv'));
    scope.push({ name: 'npv', kind: 'n', arity: 0, own: false });
  }
  if (r.chance(0.4)) {
    items.push(decl('lst', num(0), { kind: 'let' }));
    scope.push({ name: 'lst', kind: 'l', arity: 0, own: true });
    if (r.chance(0.5))
      items.push(
        stmt(call(ref('beforeEach'), fn([], [ex(set(ref('lst'), num(0)))]))),
      );
  }
  if (r.chance(0.12)) {
    const s = effect(c, scope, [], false);
    if (s) items.push(stmt(call(ref('beforeAll'), fn([], [s]))));
  }
  const lateLoad = (): Stmt | undefined =>
    c.o.fragment === 'any' && modules.size
      ? ex({ t: 'dyn', spec: str(r.pick([...modules.keys()])) })
      : undefined;
  if (r.chance(0.04)) {
    const work = lateLoad();
    if (work) items.push(stmt(call(ref('later'), fn([], [work]))));
  }
  const labels = r.chance(0.15) ? `N${tag}` : undefined;
  if (labels) items.push(decl(labels, obj({ name: str(`D${tag}`) })));
  if (r.chance(0.1))
    items.push(
      stmt(
        call(
          ref('afterAll'),
          fn([], [expectToBe(numExpr(c, scope, [], 1), open())]),
        ),
      ),
    );
  const testItem = (
    i: number,
    locals: string[],
    localLets: string[] = [],
  ): Expr => {
    const body: Stmt[] = [];
    for (let k = r.int(3); k > 0; k--) {
      const s = effect(c, scope, locals, false, localLets);
      if (s) body.push(s);
    }
    const nss = scope.filter((n) => n.kind === 'ns');
    const fns = scope.filter((n) => n.kind === 'f');
    const x = r.int(20);
    if (x < 2 && nss.length)
      body.push(expectToBe(call(ref('keys'), ref(r.pick(nss).name)), open()));
    else if (x < 3 && fns.length)
      body.push(
        ex(call(get(call(ref('expect'), ref(r.pick(fns).name)), 'toThrow'))),
      );
    else if (x < 4 && c.o.fragment === 'any' && modules.size) {
      const m = r.pick([...modules.keys()]);
      const names = modules.get(m)!.filter((n) => n.kind === 'n');
      body.push(local('d', { t: 'dyn', spec: str(m) }));
      body.push(
        expectToBe(
          names.length
            ? get(ref('d'), r.pick(names).name)
            : call(ref('keys'), ref('d')),
          open(),
        ),
      );
    }
    if (r.chance(0.06)) {
      const work = r.chance(0.2)
        ? ex(call(ref('boom'), str('late')))
        : ((r.chance(0.3) ? lateLoad() : undefined) ??
          effect(c, scope, locals, false, localLets));
      if (work) body.push(ex(call(ref('later'), fn([], [work]))));
    }
    if (r.chance(0.04)) body.push(expectToBe(call(ref('tasks')), open()));
    for (let k = 1 + r.int(2); k > 0; k--)
      body.push(expectToBe(numExpr(c, scope, locals), open()));
    const y = r.int(20);
    const callee =
      y < 1
        ? get(ref('test'), 'fails')
        : y < 2
          ? get(ref('test'), 'skip')
          : y < 3 && r.chance(0.5)
            ? get(ref('test'), 'only')
            : ref('test');
    // A name built from an imported constant: whether the call is still a
    // registration the tool can read depends on what that name ends at,
    // through whatever re-exports it.
    const constants = scope.filter((n) => n.kind === 'n' && !n.own);
    const name: Expr =
      y === 3
        ? add(str('c'), num(i))
        : constants.length && r.chance(0.2)
          ? add(str(`t${tag}${i}`), ref(r.pick(constants).name))
          : str(`t${tag}${i}`);
    if (y === 4) {
      const fns = scope.filter((n) => n.kind === 'f');
      const label =
        fns.length && r.chance(0.3)
          ? add(str('x'), call(ref(r.pick(fns).name)))
          : name;
      const nums = scope.filter((n) => n.kind === 'n' && n.own);
      const table = obj({
        a: num(r.int(4)),
        b: nums.length ? ref(r.pick(nums).name) : num(r.int(4)),
      });
      body.push(
        expectToBe(add(ref('row'), numExpr(c, scope, locals, 2)), open()),
      );
      return call(
        call(get(ref('test'), 'each'), table),
        label,
        fn(['row'], body),
      );
    }
    return call(callee, name, fn([], body));
  };
  const count = 2 + r.int(4);
  for (let i = 0; i < count; i++) {
    if (r.chance(0.2) && i + 1 < count) {
      const body: Stmt[] = [];
      const locals: string[] = [];
      if (r.chance(0.4)) {
        body.push(local('k', numExpr(c, scope, [], 1)));
        locals.push('k');
      }
      const localLets: string[] = [];
      if (r.chance(0.5)) {
        body.push(local('ls', num(0), 'let'));
        locals.push('ls');
        localLets.push('ls');
        if (r.chance(0.5))
          body.push(
            ex(
              call(
                ref('beforeEach'),
                fn([], [ex(set(ref('ls'), num(r.int(3))))]),
              ),
            ),
          );
      }
      if (r.chance(0.3)) {
        const s = effect(c, scope, locals, false, localLets);
        // A function a before-hook returns is called as its cleanup.
        const undo = r.chance(0.3)
          ? effect(c, scope, locals, false, localLets)
          : undefined;
        if (s)
          body.push(
            ex(
              call(
                ref(
                  r.pick(['beforeEach', 'beforeAll', 'afterEach', 'afterAll']),
                ),
                fn([], undo ? [s, ret(fn([], [undo]))] : [s]),
              ),
            ),
          );
      }
      body.push(
        ex(testItem(i, locals, localLets)),
        ex(testItem(++i, locals, localLets)),
      );
      const group = r.chance(0.1)
        ? get(ref('describe'), 'skip')
        : ref('describe');
      const suiteParams = r.chance(0.15)
        ? [
            { name: 't' },
            ...(r.chance(0.4)
              ? [{ name: 'u', def: numExpr(c, scope, [], 2) }]
              : []),
          ]
        : [];
      const label =
        labels && r.chance(0.6)
          ? get(ref(labels), 'name')
          : str(r.chance(0.25) ? 'dd' : `d${i}`);
      items.push(stmt(call(group, label, fn(suiteParams, body))));
    } else items.push(stmt(testItem(i, [])));
  }
  if (r.chance(0.08))
    items.splice(
      r.int(items.length + 1),
      0,
      stmt(
        call(
          r.chance(0.15) ? get(ref('describe'), 'only') : ref('describe'),
          str(`e${tag}${r.int(3)}`),
          fn([], []),
        ),
      ),
    );
  const check = () => [expectToBe(numExpr(c, scope, []), open())];
  if (r.chance(0.12)) {
    const name = `mk${tag}`;
    const marked = r.chance(0.4) ? get(ref('test'), 'concurrent') : ref('test');
    items.splice(
      r.int(items.length + 1),
      0,
      func(name, [], [ex(call(marked, str(`h${tag}`), fn([], check())))]),
    );
    items.splice(r.int(items.length + 1), 0, stmt(call(ref(name))));
    if (r.chance(0.3))
      items.splice(r.int(items.length + 1), 0, stmt(call(ref(name))));
  }
  if (r.chance(0.08)) {
    const name = `ms${tag}`;
    const body: Stmt[] = [
      local('ls', num(0), 'let'),
      ex(testItem(90, ['ls'], ['ls'])),
      ex(testItem(91, ['ls'], ['ls'])),
    ];
    items.splice(
      r.int(items.length + 1),
      0,
      func(
        name,
        [],
        [ex(call(ref('describe'), str(`hs${tag}`), fn([], body)))],
      ),
    );
    items.push(stmt(call(ref(name))));
  }
  if (r.chance(0.12)) {
    const label = `L${tag}`;
    const held = r.chance(0.5);
    items.push(decl(label, str(`q${tag}`), { kind: held ? 'let' : 'const' }));
    if (held && r.chance(0.7))
      items.push(stmt(set(ref(label), str(`q${tag}b`))));
    items.push(stmt(call(ref('test'), ref(label), fn([], check()))));
  }
  if (r.chance(0.1)) {
    const table = `T${tag}`;
    items.push(decl(table, obj({ a: num(r.int(4)), b: num(r.int(4)) })));
    if (r.chance(0.5))
      items.push(stmt(set(get(ref(table), 'c'), num(r.int(4)))));
    items.push(
      stmt(
        call(
          call(get(ref('test'), 'each'), ref(table)),
          str(r.chance(0.3) ? `t${tag}0` : `e${tag}`),
          fn(
            ['row'],
            [expectToBe(add(ref('row'), numExpr(c, scope, [], 2)), open())],
          ),
        ),
      ),
    );
  }
  if (r.chance(0.2)) {
    for (let k = 2 + r.int(2); k > 0; k--) {
      const body: Stmt[] = [];
      const first = effect(c, scope, [], false);
      if (first) body.push(first);
      body.push({ t: 'await' });
      const second = r.chance(0.5) ? effect(c, scope, [], false) : undefined;
      if (second) body.push(second, { t: 'await' });
      body.push(expectToBe(numExpr(c, scope, []), open()));
      items.push(
        stmt(
          call(
            get(ref('test'), 'concurrent'),
            str(`x${tag}${k}`),
            fn([], body),
          ),
        ),
      );
    }
  }
  return { path, items };
}

/** A random program whose expectations hold on a full run, where they can. */
export function genProgram(seed: number, o: GenOptions): Program {
  const r = new Rng(seed);
  const hasGlobal = r.chance(0.15);
  const hasPkg = r.chance(0.5);
  const c: Ctx = { r, o, files: FILES, hasGlobal };
  const modules: Module[] = [];
  const exportsOf = new Map<string, Name[]>();
  const count = 2 + r.int(3);
  for (let i = 0; i < count; i++) {
    const { m, exported } = genModule(
      c,
      `m${i}`,
      String.fromCharCode(97 + i),
      exportsOf,
      hasPkg,
    );
    modules.push(m);
    exportsOf.set(m.path, exported);
  }
  if (o.fragment === 'any' && r.chance(0.1)) {
    const names = exportsOf.get(`m${count - 1}`)!;
    if (names.length)
      modules[0]!.items.unshift(
        imp(`m${count - 1}`, r.pick(names).name, 'cyc'),
      );
  }
  const setup: string[] = [];
  if (r.chance(0.3)) {
    const items: Item[] = [
      stmt(call(get(ref('reg'), 'set'), str('k1'), num(r.int(5)))),
    ];
    if (r.chance(0.5)) {
      const value = num(r.int(5));
      const perTest = stmt(
        call(
          ref('beforeEach'),
          fn([], [ex(call(get(ref('reg'), 'set'), str('k0'), value))]),
        ),
      );
      if (o.fragment === 'any') items.push(perTest);
    }
    modules.push({ path: 'setup', items });
    setup.push('setup');
  }
  const globalSetup: string[] = [];
  if (hasGlobal) {
    const viaImport = r.chance(0.3);
    if (viaImport)
      modules.push({
        path: 'gm',
        items: [
          decl(
            'gn',
            r.chance(0.3) ? { t: 'macro', file: r.pick(FILES) } : num(r.int(5)),
            { exported: true },
          ),
        ],
      });
    modules.push({
      path: 'gs',
      items: [
        decl('gv', num(r.int(5))),
        stmt(
          call(
            ref('provide'),
            str('g'),
            viaImport ? get({ t: 'dyn', spec: str('gm') }, 'gn') : ref('gv'),
          ),
        ),
      ],
    });
    globalSetup.push('gs');
  }
  const specs: string[] = [];
  for (let i = 0; i < 1 + r.int(2); i++) {
    modules.push(genSpec(c, `s${i}.spec`, String(i), exportsOf, hasPkg));
    specs.push(`s${i}.spec`);
  }
  const p: Program = {
    modules: Object.fromEntries(modules.map((m) => [m.path, m])),
    files: { 'data/a.txt': 'A', 'data/b.txt': 'B' },
    packages: hasPkg
      ? {
          p0: { version: '1.0.0', exports: { v: 1, w: 2 }, deps: [] },
          p1: {
            version: '1.0.0',
            exports: { v: 10 },
            deps: ['p0'],
            patched: r.chance(0.3),
          },
        }
      : {},
    specs,
    setup,
    globalSetup,
    config: r.chance(0.5) ? 'default' : 'default passWithNoTests',
    platform: r.chance(0.35) ? 'bundled' : 'vitest',
  };
  return settle(p);
}

type Slot = { node: Record<string, unknown>; path: string };

function nodes(
  root: unknown,
  want: (n: Record<string, unknown>) => boolean,
  path = '',
  out: Slot[] = [],
): Slot[] {
  if (Array.isArray(root))
    root.forEach((x, i) => nodes(x, want, `${path}/${i}`, out));
  else if (typeof root === 'object' && root !== null) {
    const n = root as Record<string, unknown>;
    if (want(n)) out.push({ node: n, path });
    for (const [k, v] of Object.entries(n)) nodes(v, want, `${path}/${k}`, out);
  }
  return out;
}

const isTestCall = (
  i: Item,
): i is Item & { t: 'stmt'; e: Expr & { t: 'call' } } =>
  i.t === 'stmt' &&
  i.e.t === 'call' &&
  ((i.e.fn.t === 'ref' && i.e.fn.name === 'test') ||
    (i.e.fn.t === 'get' && i.e.fn.of.t === 'ref' && i.e.fn.of.name === 'test'));

/** One random edit. Returns the edited copy and a word for the kind of edit. */
export function editProgram(
  before: Program,
  seed: number,
  o: GenOptions,
): { p: Program; kind: string } {
  const r = new Rng(seed);
  for (let attempt = 0; attempt < 40; attempt++) {
    const p = clone(before);
    const mods = Object.values(p.modules);
    const m = r.pick(mods);
    const specs = mods.filter((x) => p.specs.includes(x.path));
    const x = r.int(42);
    let kind: string | undefined;
    if (x < 9) {
      const lits = nodes(
        r.chance(0.7) ? m : p.modules,
        (n) => n['t'] === 'num',
      );
      const holders = m.items.filter(
        (i): i is Item & { t: 'decl' } =>
          i.t === 'decl' && (i.init.t === 'num' || i.init.t === 'str'),
      );
      const objects = m.items.filter(
        (i): i is Item & { t: 'decl' } => i.t === 'decl' && i.init.t === 'obj',
      );
      const named = m.items.filter(
        (i): i is Item & { t: 'decl' | 'class' } =>
          i.t === 'decl' || i.t === 'class',
      );
      const classNames = named.filter((i) => i.t === 'class');
      const after = (i: Item) =>
        m.items.indexOf(i) + 1 + r.int(m.items.length - m.items.indexOf(i));
      const y = r.next();
      if (y < 0.1 && holders.length) {
        const d = r.pick(holders);
        const was = d.init;
        d.init = obj({
          valueOf: fn(
            [],
            [
              ...(r.chance(0.25)
                ? [ex(call(ref('boom'), str('coerced')))]
                : []),
              ret(was),
            ],
          ),
          toString: fn([], [ret(was.t === 'str' ? was : str('o'))]),
        });
        kind = 'object for a primitive';
      } else if (y < 0.18 && objects.length) {
        const d = r.pick(objects);
        m.items.splice(
          after(d),
          0,
          stmt(
            set(
              get(ref(d.name), r.pick(['toString', 'valueOf'])),
              r.chance(0.7) ? fn([], [ret(num(r.int(3)))]) : num(0),
            ),
          ),
        );
        kind = 'conversion installed later';
      } else if (y < 0.28 && named.length) {
        const d = r.pick(named);
        const use =
          p.specs.includes(m.path) && r.chance(0.5)
            ? stmt(call(ref('test'), ref(d.name), fn([], [])))
            : decl(`u${m.items.length}x`, add(ref(d.name), num(1)));
        m.items.splice(after(d), 0, use);
        kind = 'used as a primitive';
      } else if (y < 0.32 && classNames.length) {
        const d = r.pick(classNames);
        m.items.splice(after(d), 0, stmt(set(ref(d.name), num(0))));
        kind = 'class given another value';
      } else if (lits.length) {
        (r.pick(lits).node as { v: number }).v += 1 + r.int(3);
        kind = 'literal';
      }
    } else if (x < 12) {
      const refs = nodes(m, (n) => n['t'] === 'ref');
      const tops = m.items.flatMap((i) =>
        'name' in i
          ? [i.name]
          : i.t === 'import' || i.t === 'importNs'
            ? [i.local]
            : [],
      );
      if (refs.length && tops.length) {
        const target = r.pick(refs).node as { name: string };
        const pool =
          o.fragment === 'direct'
            ? tops.filter((t) => t[0] === target.name[0])
            : tops;
        if (pool.length) {
          target.name = r.pick(pool);
          kind = 'reference';
        }
      }
    } else if (x < 14 && m.items.length) {
      m.items.splice(r.int(m.items.length), 1);
      kind = 'delete item';
    } else if (x < 15) {
      const fns = nodes(m, (n) => n['t'] === 'fn') as unknown as {
        node: FnExpr;
      }[];
      if (fns.length) {
        const f = r.pick(fns).node;
        const y = r.int(4);
        if (y === 3) f.async = !f.async;
        else if (y === 0) f.params.push({ name: `q${f.params.length}` });
        else if (y === 1 && f.params.length) f.params.pop();
        else if (f.params.length) {
          const q = r.pick(f.params);
          if (q.def) delete q.def;
          else
            q.def = r.chance(0.5)
              ? num(r.int(5))
              : call(ref('boom'), str('default'));
        } else f.params.push({ name: 'q', def: num(r.int(5)) });
        kind = 'parameters';
      }
    } else if (x < 18 && m.items.length > 1) {
      const from = r.int(m.items.length);
      const [moved] = m.items.splice(from, 1);
      m.items.splice(
        r.chance(0.5)
          ? Math.min(m.items.length, from + 1)
          : r.int(m.items.length + 1),
        0,
        moved!,
      );
      kind = 'move item';
    } else if (x < 20) {
      const at = r.int(m.items.length + 1);
      const tops = m.items.flatMap((i) =>
        i.t === 'decl' || i.t === 'func' ? [i.name] : [],
      );
      const y = r.int(5);
      const fresh = `z${seed % 97}`;
      if (y === 0)
        m.items.splice(
          at,
          0,
          decl(fresh, num(r.int(5)), { exported: r.chance(0.5) }),
        );
      else if (y === 1 && tops.length)
        m.items.splice(
          at,
          0,
          stmt(call(get(ref('reg'), 'set'), str('k0'), ref(r.pick(tops)))),
        );
      else if (y === 2)
        m.items.splice(
          at,
          0,
          func(fresh, [], [ret(num(r.int(5)))], r.chance(0.5)),
        );
      else if (y === 3 && tops.length)
        m.items.splice(
          at,
          0,
          decl(r.pick(['expect', 'reg', 'keys', fresh]), ref(r.pick(tops))),
        );
      else m.items.splice(at, 0, stmt(call(ref('boom'), str('load'))));
      kind = 'insert item';
    } else if (x < 22) {
      const cands = m.items.filter(
        (i) => i.t === 'decl' || i.t === 'func' || i.t === 'class',
      );
      if (cands.length) {
        const i = r.pick(cands) as Item & { exported: boolean };
        i.exported = !i.exported;
        kind = 'toggle export';
      }
    } else if (x < 24) {
      const cands = m.items.filter(
        (i) =>
          i.t === 'import' ||
          i.t === 'importNs' ||
          i.t === 'exportAll' ||
          i.t === 'reexport',
      );
      const others = mods.filter((y) => y !== m && !p.specs.includes(y.path));
      if (cands.length && others.length) {
        const i = r.pick(cands) as Item & {
          from: string;
          imported?: string;
          typeOnly?: boolean;
        };
        if (i.t === 'import' && r.chance(0.2)) i.typeOnly = !i.typeOnly;
        else if (i.imported !== undefined && r.chance(0.5)) {
          const names = (p.modules[i.from]?.items ?? []).flatMap((k) =>
            'name' in k ? [k.name] : [],
          );
          if (names.length) i.imported = r.pick(names);
        } else i.from = r.pick(others).path;
        kind = 'import';
      }
    } else if (x < 27) {
      const f = r.pick([...FILES, 'data/c.txt']);
      if (f in p.files && r.chance(0.3)) delete p.files[f];
      else
        p.files[f] = r.chance(0.3)
          ? r.pick(['absent', 'missing', '', 'A'])
          : `${p.files[f] ?? ''}x`;
      kind = 'file';
    } else if (x < 29) {
      const pkg = p.packages[r.pick(['p0', 'p1'])];
      if (pkg) {
        pkg.exports['v'] = Number(pkg.exports['v']) + 1;
        if (!pkg.patched) pkg.version = `${pkg.version}.1`;
        kind = 'package';
      }
    } else if (x < 31) {
      const fns = nodes(m, (n) => n['t'] === 'fn') as unknown as {
        node: FnExpr;
      }[];
      const y = r.int(4);
      if (y === 0 && m.items.length) r.pick(m.items).prose = `note ${seed}`;
      else if (y === 1 && fns.length) r.pick(fns).node.prose = `note ${seed}`;
      else if (y === 2) {
        const params = fns
          .flatMap((f) => f.node.params)
          .filter((q) => q.inject === undefined);
        if (params.length) r.pick(params).type = `T${seed % 7}`;
      } else {
        const decls = m.items.filter((i) => i.t === 'decl');
        if (decls.length)
          (r.pick(decls) as { type?: string }).type = `T${seed % 7}`;
      }
      kind = 'inert';
    } else if (x < 33) {
      const stmts = m.items.filter(
        (i) => i.t === 'stmt' && !isTestCall(i),
      ) as (Item & { t: 'stmt' })[];
      const params = (
        nodes(m, (n) => n['t'] === 'fn') as unknown as { node: FnExpr }[]
      ).flatMap((f) => f.node.params);
      const tops = m.items.flatMap((i) => (i.t === 'decl' ? [i.name] : []));
      if (stmts.length && r.chance(0.5)) {
        const s = r.pick(stmts);
        s.pure = !s.pure;
        kind = 'annotation comment';
      } else if (params.length && tops.length) {
        const q = r.pick(params);
        if (q.inject !== undefined && r.chance(0.3)) delete q.inject;
        else q.inject = r.pick(tops);
        kind = 'read type';
      }
    } else if (x < 38 && specs.length) {
      const s = r.pick(specs);
      const tests = s.items.filter(isTestCall);
      const y = r.int(7);
      if (y === 0 && tests.length) {
        const copy = clone(r.pick(tests));
        (copy.e.args[0] as { t: string; v: string }) = {
          t: 'str',
          v: `new${seed % 97}`,
        };
        s.items.splice(
          r.int(s.items.length + 1),
          0,
          item({ t: 'stmt', e: copy.e }),
        );
        kind = 'add test';
      } else if (y === 1 && tests.length) {
        s.items.splice(s.items.indexOf(r.pick(tests)), 1);
        kind = 'remove test';
      } else if (y === 2 && tests.length) {
        (r.pick(tests).e.args[0] as { t: string; v: string }) = {
          t: 'str',
          v: `renamed${seed % 97}`,
        };
        kind = 'rename test';
      } else if (y === 3 && tests.length > 1) {
        const t = r.pick(tests);
        s.items.splice(s.items.indexOf(t), 1);
        s.items.splice(r.int(s.items.length + 1), 0, t);
        kind = 'move test';
      } else if (y === 4 && tests.length) {
        const t = r.pick(tests);
        t.e.fn =
          t.e.fn.t === 'ref'
            ? get(ref('test'), r.pick(['skip', 'only', 'fails', 'concurrent']))
            : ref('test');
        if (r.chance(0.15)) t.always = !t.always;
        kind = 'modifier';
      } else if (y === 5 && tests.length) {
        const t = r.pick(tests);
        s.items.splice(
          r.int(s.items.length + 1),
          0,
          item({ t: 'stmt', e: clone(t.e) }),
        );
        kind = 'duplicate test';
      } else if (y === 6) {
        const lets = s.items.flatMap((i) =>
          i.t === 'decl' && i.kind === 'let' ? [i.name] : [],
        );
        const body: Stmt[] = lets.length
          ? [ex(set(ref(r.pick(lets)), num(r.int(4))))]
          : [ex(call(get(ref('reg'), 'get'), str('k0')))];
        s.items.splice(
          r.int(s.items.length + 1),
          0,
          stmt(
            call(
              ref(r.pick(['beforeEach', 'afterEach', 'beforeAll', 'afterAll'])),
              fn([], r.chance(0.3) ? [ret(fn([], body))] : body),
            ),
          ),
        );
        kind = 'add hook';
      }
    } else if (x < 39) {
      p.config = `${p.config}+`;
      kind = 'config';
    } else if (x < 41) {
      const classes = m.items.filter((i) => i.t === 'class') as (Item & {
        t: 'class';
      })[];
      if (classes.length) {
        const k = r.pick(classes);
        const y = r.int(6);
        if (y === 5) {
          const owner = Object.values(p.modules).find((mm) =>
            mm.items.includes(k as unknown as Item),
          )!;
          owner.items[owner.items.indexOf(k as unknown as Item)] = decl(
            k.name,
            num(r.int(3)),
            { exported: k.exported },
          );
        } else if (y === 0) k.decorated = !k.decorated;
        else if (y === 1) k.methods.pop();
        else if (y === 2)
          k.fields.push({ key: `z${seed % 7}`, value: num(r.int(5)) });
        else if (y === 3) {
          const others = classes.filter((o2) => o2 !== k).map((o2) => o2.name);
          if (k.base !== undefined && r.chance(0.5)) delete k.base;
          else if (others.length) k.base = r.pick(others);
        } else k.fields.reverse();
        kind = 'class';
      }
    } else {
      m.broken = !m.broken;
      kind = 'parse';
    }
    if (kind !== undefined) return { p, kind };
  }
  return { p: clone(before), kind: 'none' };
}

const itemsOf = (p: Program) =>
  Object.values(p.modules).flatMap((m) => m.items.map((i) => ({ m, i })));

/**
 * Cuts a failing pair down: drops modules, files, specs and items from both
 * programs, and turns the edit back item by item, for as long as the failure
 * stays.
 */
export function shrink(
  before: Program,
  after: Program,
  fails: (b: Program, a: Program) => boolean,
): { before: Program; after: Program } {
  let b = clone(before);
  let a = clone(after);
  const attempt = (change: (b: Program, a: Program) => void): boolean => {
    const nb = clone(b);
    const na = clone(a);
    change(nb, na);
    let bad = false;
    try {
      bad = fails(nb, na);
    } catch {
      bad = false;
    }
    if (bad) {
      b = nb;
      a = na;
    }
    return bad;
  };
  for (let progress = true; progress;) {
    progress = false;
    for (const spec of [...b.specs]) {
      if (b.specs.length < 2) break;
      progress ||= attempt((x, y) => {
        for (const p of [x, y]) {
          p.specs = p.specs.filter((s) => s !== spec);
          delete p.modules[spec];
        }
      });
    }
    for (const list of ['setup', 'globalSetup'] as const) {
      for (const path of [...b[list]])
        progress ||= attempt((x, y) =>
          [x, y].forEach((p) => (p[list] = p[list].filter((s) => s !== path))),
        );
    }
    for (const uid of new Set(
      [...itemsOf(b), ...itemsOf(a)].map((x) => x.i.uid),
    )) {
      progress ||= attempt((x, y) => {
        for (const p of [x, y])
          for (const m of Object.values(p.modules))
            m.items = m.items.filter((i) => i.uid !== uid);
      });
    }
    for (const { m, i } of itemsOf(a)) {
      const was = b.modules[m.path]?.items.find((k) => k.uid === i.uid);
      if (was && JSON.stringify(was) !== JSON.stringify(i)) {
        progress ||= attempt((_x, y) => {
          const items = y.modules[m.path]!.items;
          items[items.findIndex((k) => k.uid === i.uid)] = clone(was);
        });
      }
    }
    for (const f of Object.keys({ ...b.files, ...a.files })) {
      if (b.files[f] !== a.files[f])
        progress ||= attempt(
          (x, y) =>
            void (b.files[f] === undefined
              ? delete y.files[f]
              : (y.files[f] = x.files[f]!)),
        );
    }
    for (const path of Object.keys(b.modules)) {
      if (b.specs.includes(path)) {
        const m = b.modules[path]!;
        m.items.forEach((i) => {
          if (!isTestCall(i)) return;
          const body = (i.e.args[1] as FnExpr | undefined)?.body ?? [];
          for (let k = body.length - 1; k >= 0; k--) {
            progress ||= attempt((x, y) => {
              for (const p of [x, y]) {
                const same = p.modules[path]?.items.find(
                  (j) => j.uid === i.uid,
                );
                if (same && isTestCall(same))
                  (same.e.args[1] as FnExpr).body.splice(k, 1);
              }
            });
          }
        });
      }
    }
  }
  return { before: b, after: a };
}
