/**
 * The toy language of the model: a small subset of JavaScript modules, with a
 * test runner, a file store and packages. Every program is meant to be
 * printable as real source, so the same generators can later drive the tool.
 */

export type Expr =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'undef' }
  | { t: 'ref'; name: string }
  | { t: 'get'; of: Expr; prop: string }
  | { t: 'idx'; of: Expr; key: Expr }
  | { t: 'call'; fn: Expr; args: Expr[] }
  | { t: 'obj'; props: { key: string; value: Expr }[] }
  | FnExpr
  | { t: 'set'; to: Expr; value: Expr }
  | { t: 'add'; a: Expr; b: Expr }
  | { t: 'cond'; c: Expr; a: Expr; b: Expr }
  | { t: 'dyn'; spec: Expr }
  | { t: 'macro'; file: string }
  | { t: 'hole'; id: number }
  | { t: 'new'; cls: Expr; args: Expr[] }
  | { t: 'this' };

export type Member = { key: string; value: Expr };
export type Method = { key: string; fn: FnExpr; getter?: boolean };

/**
 * A class. Field initializers run at `new`, in no function a marker can
 * sit in. `decorated` stands for a decorator: a call that runs when the
 * class is declared.
 */
export type ClassBody = {
  base?: string;
  fields: Member[];
  statics: Member[];
  methods: Method[];
  ctor?: FnExpr;
  decorated?: boolean;
};

/**
 * `type` is erased by the compiler. `inject` is a type the compiler reads: a
 * missing argument is filled with the module binding of that name.
 */
export type Param = {
  name: string;
  def?: Expr;
  type?: string;
  inject?: string;
  /** An object pattern: binds these names from the argument and throws when the argument is not an object. */
  pattern?: string[];
};

const paramName = (p: Param): string =>
  p.pattern ? `{ ${p.pattern.join(', ')} }` : p.name;

/**
 * A parameter as a caller sees it: its name or its pattern, and whether it
 * has a default (a function's `length` stops at the first one), never the
 * default itself.
 */
export const paramShape = (p: Param): string =>
  `${paramName(p)}${p.def ? ' = …' : ''}`;

export type FnExpr = {
  t: 'fn';
  /** An `async` function: what it is can be seen without running it (it has no `prototype`). */
  async?: boolean;
  name?: string;
  params: Param[];
  body: Stmt[];
  prose?: string;
};

export type Stmt =
  /** `always` stands for the comment that opts a registration out of the cache. */
  | { t: 'expr'; e: Expr; always?: boolean }
  | { t: 'local'; kind: 'const' | 'let'; name: string; init: Expr }
  | { t: 'ret'; e: Expr }
  /** A point where a test that runs with others lets the next one go on. Anywhere else it does nothing. */
  | { t: 'await' }
  | { t: 'if'; c: Expr; then: Stmt[]; else: Stmt[] };

export type ItemBody =
  /** `typeOnly` is `import type`: removed by the compiler, loads nothing. */
  | {
      t: 'import';
      from: string;
      imported: string;
      local: string;
      typeOnly?: boolean;
    }
  | { t: 'importNs'; from: string; local: string }
  | { t: 'importFx'; from: string }
  | { t: 'exportAll'; from: string }
  | { t: 'reexport'; from: string; imported: string; exported: string }
  | {
      t: 'decl';
      kind: 'const' | 'let';
      name: string;
      init: Expr;
      exported: boolean;
      type?: string;
    }
  | { t: 'func'; name: string; fn: FnExpr; exported: boolean }
  | ({ t: 'class'; name: string; exported: boolean } & ClassBody)
  /** `pure` is an annotation comment the bundler reads: the statement is dropped. */
  | { t: 'stmt'; e: Expr; pure?: boolean; always?: boolean };

/** `uid` only pairs an item with itself across an edit; it is never an input of a rule. */
export type Item = ItemBody & { uid: number; prose?: string };

export type Module = {
  path: string;
  items: Item[];
  broken?: boolean;
  always?: boolean;
};

/**
 * The two ways project code reaches the runner. `vitest`: each module is
 * transformed on its own. `bundled`: a bundler joins the modules first, which
 * changes what an early read and a missing export do.
 */
export type Platform = 'vitest' | 'bundled';

export type Package = {
  version: string;
  exports: Record<string, number | string>;
  deps: string[];
  patched?: boolean;
};

export type Program = {
  modules: Record<string, Module>;
  files: Record<string, string>;
  packages: Record<string, Package>;
  specs: string[];
  setup: string[];
  globalSetup: string[];
  config: string;
  platform?: Platform;
};

export const PKG = 'pkg:';

const WORD = /^[A-Za-z_$][\w$]*$/;
/** Words the language keeps for itself, and the one the toy keeps (`__FILE__`). None can be a name. */
const RESERVED = new Set(
  (
    'this new import void function class extends export const let var return if else await ' +
    'typeof delete in instanceof null true false super yield static implements interface ' +
    'package private protected public enum default switch case break continue do while for ' +
    'try catch finally throw with debugger __FILE__'
  ).split(' '),
);
const IDENTIFIER = { test: (x: string) => WORD.test(x) && !RESERVED.has(x) };

/** Every name in the module is one a parser would take as a name. The printer relies on it. */
function identifiers(at: unknown): boolean {
  if (Array.isArray(at)) return at.every(identifiers);
  if (typeof at !== 'object' || at === null) return true;
  const node = at as Record<string, unknown>;
  for (const key of ['name', 'local', 'imported', 'exported', 'base', 'inject'])
    if (typeof node[key] === 'string' && !IDENTIFIER.test(node[key]))
      return false;
  const pattern = node['pattern'];
  if (Array.isArray(pattern) && !pattern.every((x) => IDENTIFIER.test(x)))
    return false;
  return Object.entries(node).every(
    ([key, x]) => key === 'pattern' || identifiers(x),
  );
}

/** A property name as source: bare when it is an identifier, quoted when it is not, so no two names print alike. */
const keyText = (key: string) =>
  WORD.test(key) && key !== 'constructor' ? key : JSON.stringify(key);

/** The name a function expression carries itself (`function a() {}`), which code can read without calling it. */
const ownName = (f: FnExpr) =>
  f.name === undefined ? '' : `function ${f.name}`;

/**
 * No compiler takes the module: it is marked as not parsing, a name in it is
 * no identifier, a getter takes a parameter, it declares a name twice at its top (a declaration, a
 * function, a class or an import), or it exports a name twice.
 */
export function unparsable(m: Module): boolean {
  if (m.broken || !identifiers(m)) return true;
  const getterWithParameters = m.items.some(
    (i) =>
      i.t === 'class' &&
      i.methods.some((x) => x.getter === true && x.fn.params.length > 0),
  );
  if (getterWithParameters) return true;
  const twice = (names: string[]) => new Set(names).size !== names.length;
  const declared = m.items.flatMap((i) =>
    i.t === 'decl' || i.t === 'func' || i.t === 'class'
      ? [i.name]
      : (i.t === 'import' && !i.typeOnly) || i.t === 'importNs'
        ? [i.local]
        : [],
  );
  const exported = m.items.flatMap((i) =>
    (i.t === 'decl' || i.t === 'func' || i.t === 'class') && i.exported
      ? [i.name]
      : i.t === 'reexport'
        ? [i.exported]
        : [],
  );
  // Early errors below the top level: a parameter or a local declared
  // twice, a local with the name of a parameter of its function, and the two
  // names strict code may not bind.
  const taboo = (xs: string[]) =>
    xs.some((x) => x === 'arguments' || x === 'eval');
  const locals = (body: Stmt[]) =>
    body.flatMap((x) => (x.t === 'local' ? [x.name] : []));
  const early = (at: unknown): boolean => {
    if (Array.isArray(at)) return at.some(early);
    if (typeof at !== 'object' || at === null) return false;
    const node = at as { t?: string; params?: Param[]; body?: Stmt[] };
    if (node.t === 'fn' && node.params && node.body) {
      const params = node.params.flatMap((x) => x.pattern ?? [x.name]);
      const mine = locals(node.body);
      if (
        twice(params) ||
        twice(mine) ||
        mine.some((x) => params.includes(x)) ||
        taboo([...params, ...mine])
      )
        return true;
    }
    if (node.t === 'if') {
      const s = at as { then: Stmt[]; else: Stmt[] };
      if ([s.then, s.else].some((b) => twice(locals(b)) || taboo(locals(b))))
        return true;
    }
    return Object.values(at).some(early);
  };
  return (
    twice(declared) || twice(exported) || taboo(declared) || early(m.items)
  );
}

export const num = (v: number): Expr => ({ t: 'num', v });
export const str = (v: string): Expr => ({ t: 'str', v });
export const ref = (name: string): Expr => ({ t: 'ref', name });
export const get = (of: Expr, prop: string): Expr => ({ t: 'get', of, prop });
export const call = (fn: Expr, ...args: Expr[]): Expr => ({
  t: 'call',
  fn,
  args,
});
export const fn = (
  params: (string | Param)[],
  body: Stmt[],
  name?: string,
): FnExpr => ({
  t: 'fn',
  ...(name === undefined ? {} : { name }),
  params: params.map((p) => (typeof p === 'string' ? { name: p } : p)),
  body,
});
export const set = (to: Expr, value: Expr): Expr => ({ t: 'set', to, value });
export const add = (a: Expr, b: Expr): Expr => ({ t: 'add', a, b });
export const obj = (props: Record<string, Expr>): Expr => ({
  t: 'obj',
  props: Object.entries(props).map(([key, value]) => ({ key, value })),
});
export const ex = (e: Expr): Stmt => ({ t: 'expr', e });
export const ret = (e: Expr): Stmt => ({ t: 'ret', e });
export const local = (
  name: string,
  init: Expr,
  kind: 'const' | 'let' = 'const',
): Stmt => ({
  t: 'local',
  kind,
  name,
  init,
});
export const expectToBe = (actual: Expr, expected: Expr): Stmt =>
  ex(call(get(call(ref('expect'), actual), 'toBe'), expected));

let nextUid = 1;
export const item = (body: ItemBody, prose?: string): Item => ({
  ...body,
  uid: nextUid++,
  ...(prose === undefined ? {} : { prose }),
});
export const imp = (from: string, imported: string, local = imported): Item =>
  item({ t: 'import', from, imported, local });
export const decl = (
  name: string,
  init: Expr,
  o: { exported?: boolean; kind?: 'const' | 'let' } = {},
): Item =>
  item({
    t: 'decl',
    kind: o.kind ?? 'const',
    name,
    init,
    exported: o.exported ?? false,
  });
export const func = (
  name: string,
  params: (string | Param)[],
  body: Stmt[],
  exported = false,
): Item => item({ t: 'func', name, fn: fn(params, body, name), exported });
export const stmt = (e: Expr): Item => item({ t: 'stmt', e });
export const test = (
  name: string,
  body: Stmt[],
  modifier?: 'skip' | 'only' | 'fails',
): Item =>
  stmt(
    call(
      modifier ? get(ref('test'), modifier) : ref('test'),
      str(name),
      fn([], body),
    ),
  );
export const mod = (path: string, items: Item[]): Module => ({ path, items });
export const cls = (
  name: string,
  body: Partial<ClassBody> = {},
  exported = true,
): Item =>
  item({
    t: 'class',
    name,
    exported,
    fields: [],
    statics: [],
    methods: [],
    ...body,
  });
export const make = (c: Expr, ...args: Expr[]): Expr => ({
  t: 'new',
  cls: c,
  args,
});
export const self: Expr = { t: 'this' };

export function program(
  modules: Module[],
  rest: Partial<Omit<Program, 'modules'>> = {},
): Program {
  const all = Object.fromEntries(modules.map((m) => [m.path, m]));
  return {
    modules: all,
    files: {},
    packages: {},
    specs: modules.map((m) => m.path).filter((p) => p.endsWith('.spec')),
    setup: [],
    globalSetup: [],
    config: 'default',
    ...rest,
  };
}

export const clone = <T>(v: T): T => structuredClone(v);

/** What of a tree stays in the writing that gets hashed. */
export type Keep = {
  /** Nested functions whole. Without it a nested function is written as a caller sees it, and its body is its own unit. */
  bodies: boolean;
  /** The types a compiler reads (`inject`) and the annotation comments a bundler reads (`pure`). */
  compilerInputs: boolean;
};

/**
 * A function as far as it matters before its body is reached: its kind, its
 * own name, its parameters and which of them have a default (all of which
 * code that never calls it can see), and what a call does before any marker
 * can fire: a parameter pattern, and the injected binding it may be applied
 * to. Everything else is the function's own unit.
 */
function shape(f: FnExpr, keep: Keep): unknown {
  return {
    t: 'fn',
    blank: true,
    ...(f.async ? { async: true } : {}),
    ...(f.name === undefined ? {} : { name: f.name }),
    params: f.params.map((p) => ({
      ...(p.pattern ? { pattern: p.pattern } : { name: p.name }),
      ...(p.def ? { def: true } : {}),
      ...(p.inject !== undefined && keep.compilerInputs
        ? { inject: p.inject }
        : {}),
    })),
  };
}

/**
 * The writing of a piece of the tree that gets hashed: the tree itself, so
 * two different trees never get one text. Left out, each for a stated
 * reason: `uid` (pairs an item with itself across an edit, no input of any
 * rule), `prose` (a comment), `type` (erased by the compiler), a flag that
 * is off (the same as absent), and, unless `bodies` is kept, everything of
 * a nested function that only a call can reach. A number is written as
 * text, so that -0, NaN and the infinities stay what they are.
 */
export function canon(node: unknown, keep: Keep, top = true): unknown {
  if (typeof node === 'number')
    return { n: Object.is(node, -0) ? '-0' : String(node) };
  if (Array.isArray(node)) return node.map((x) => canon(x, keep, false));
  if (typeof node !== 'object' || node === null) return node;
  const o = node as Record<string, unknown>;
  if (o['t'] === 'fn' && !top && !keep.bodies) return shape(o as FnExpr, keep);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(o).sort()) {
    const v = o[key];
    if (key === 'uid' || key === 'prose' || key === 'type') continue;
    if (v === undefined || v === false) continue;
    if ((key === 'inject' || key === 'pure') && !keep.compilerInputs) continue;
    out[key] = canon(v, keep, false);
  }
  return out;
}

/**
 * The writing of plain data that is no part of the tree (what a package
 * exports): every key kept, whatever it is called, and a number as text.
 */
export const writtenData = (value: unknown): string =>
  JSON.stringify(value, (_key, x: unknown) =>
    typeof x === 'number' ? { n: Object.is(x, -0) ? '-0' : String(x) } : x,
  );

/** The text of that writing. */
export const written = (node: unknown, keep: Keep, top = true): string =>
  JSON.stringify(canon(node, keep, top));

export type ShowMode = {
  /** Replace the bodies and parameter defaults of nested functions. */
  blank: boolean;
  /** Keep what no compiler reads: prose comments and erased types. */
  inert: boolean;
};

export const ALWAYS = '/* alibi-always-run */ ';

const FULL: ShowMode = { blank: false, inert: true };

export function showExpr(e: Expr, m: ShowMode = FULL, top = true): string {
  const s = (x: Expr) => showExpr(x, m, false);
  switch (e.t) {
    case 'num':
      return String(e.v);
    case 'str':
      return JSON.stringify(e.v);
    case 'undef':
      return '(void 0)';
    case 'ref':
      return e.name;
    case 'get':
      return WORD.test(e.prop)
        ? `${s(e.of)}.${e.prop}`
        : `${s(e.of)}[${JSON.stringify(e.prop)}]`;
    case 'idx':
      return `${s(e.of)}[${s(e.key)}]`;
    case 'call':
      return `${s(e.fn)}(${e.args.map(s).join(', ')})`;
    case 'obj':
      return `({${e.props.map((p) => `${keyText(p.key)}: ${s(p.value)}`).join(', ')}})`;
    case 'fn':
      return m.blank && !top
        ? `(${e.async ? 'async ' : ''}${ownName(e)}(${e.params.map(paramShape).join(', ')}) => {…})`
        : showFn(e, m);
    case 'set':
      return `(${s(e.to)} = ${s(e.value)})`;
    case 'add':
      return `(${s(e.a)} + ${s(e.b)})`;
    case 'cond':
      return `(${s(e.c)} ? ${s(e.a)} : ${s(e.b)})`;
    case 'dyn':
      return `import(${s(e.spec)})`;
    case 'macro':
      return `__FILE__(${JSON.stringify(e.file)})`;
    case 'hole':
      return `<?${e.id}>`;
    case 'new':
      return `(new (${s(e.cls)})(${e.args.map(s).join(', ')}))`;
    case 'this':
      return 'this';
  }
}

export function showParam(p: Param, m: ShowMode): string {
  const type =
    p.inject !== undefined
      ? `: @${p.inject}`
      : m.inert && p.type !== undefined
        ? `: ${p.type}`
        : '';
  return `${paramName(p)}${type}${p.def ? ` = ${showExpr(p.def, m, false)}` : ''}`;
}

export function showFn(f: FnExpr, m: ShowMode = FULL): string {
  const prose = m.inert && f.prose !== undefined ? `/* ${f.prose} */ ` : '';
  return `${prose}(${f.async ? 'async ' : ''}${ownName(f)}(${f.params.map((p) => showParam(p, m)).join(', ')}) => ${showBlock(f.body, m)})`;
}

export function showBlock(body: Stmt[], m: ShowMode = FULL): string {
  return `{ ${body.map((x) => showStmt(x, m)).join(' ')} }`;
}

export function showStmt(x: Stmt, m: ShowMode = FULL): string {
  switch (x.t) {
    case 'expr':
      return `${x.always ? ALWAYS : ''}${showExpr(x.e, m, false)};`;
    case 'local':
      return `${x.kind} ${x.name} = ${showExpr(x.init, m, false)};`;
    case 'ret':
      return `return ${showExpr(x.e, m, false)};`;
    case 'await':
      return 'await 0;';
    case 'if':
      return `if (${showExpr(x.c, m, false)}) ${showBlock(x.then, m)} else ${showBlock(x.else, m)}`;
  }
}

export function showItem(i: Item, m: ShowMode = FULL): string {
  const prose = m.inert && i.prose !== undefined ? `/* ${i.prose} */ ` : '';
  const exp = (on: boolean) => (on ? 'export ' : '');
  switch (i.t) {
    case 'import':
      return `${prose}import ${i.typeOnly ? 'type ' : ''}{ ${i.imported} as ${i.local} } from ${JSON.stringify(i.from)};`;
    case 'importNs':
      return `${prose}import * as ${i.local} from ${JSON.stringify(i.from)};`;
    case 'importFx':
      return `${prose}import ${JSON.stringify(i.from)};`;
    case 'exportAll':
      return `${prose}export * from ${JSON.stringify(i.from)};`;
    case 'reexport':
      return `${prose}export { ${i.imported} as ${i.exported} } from ${JSON.stringify(i.from)};`;
    case 'decl':
      return `${prose}${exp(i.exported)}${i.kind} ${i.name}${m.inert && i.type !== undefined ? `: ${i.type}` : ''} = ${showExpr(i.init, m, false)};`;
    case 'func':
      return `${prose}${exp(i.exported)}${i.fn.async ? 'async ' : ''}function ${i.name}(${i.fn.params.map((p) => showParam(p, m)).join(', ')}) ${showBlock(i.fn.body, m)}`;
    case 'class': {
      const member = (x: Member) =>
        `${keyText(x.key)} = ${showExpr(x.value, m, false)};`;
      const params = (f: FnExpr) =>
        f.params
          .map((p) => (m.blank ? paramShape(p) : showParam(p, m)))
          .join(', ');
      const method = (x: Method) =>
        `${x.getter ? 'get ' : ''}${x.fn.async ? 'async ' : ''}${keyText(x.key)}(${params(x.fn)}) ${m.blank ? '{…}' : showBlock(x.fn.body, m)}`;
      const ctor = i.ctor
        ? [
            `constructor(${params(i.ctor)}) ${m.blank ? '{…}' : showBlock(i.ctor.body, m)}`,
          ]
        : [];
      const body = [
        ...i.statics.map((x) => `static ${member(x)}`),
        ...i.fields.map(member),
        ...ctor,
        ...i.methods.map(method),
      ];
      return `${prose}${i.decorated ? '@decorated ' : ''}${exp(i.exported)}class ${i.name}${i.base === undefined ? '' : ` extends ${i.base}`} { ${body.join(' ')} }`;
    }
    case 'stmt':
      return `${prose}${i.always ? ALWAYS : ''}${i.pure ? '/* @__PURE__ */ ' : ''}${showExpr(i.e, m, false)};`;
  }
}

export function showProgram(p: Program): string {
  const out: string[] = [];
  for (const m of Object.values(p.modules)) {
    out.push(
      `// ${m.path}${m.broken ? ' (does not parse)' : ''}${m.always ? ' (always runs)' : ''}`,
    );
    for (const i of m.items) out.push(`  ${showItem(i)}`);
  }
  for (const [path, content] of Object.entries(p.files))
    out.push(`// file ${path}: ${JSON.stringify(content)}`);
  for (const [name, k] of Object.entries(p.packages))
    out.push(
      `// package ${name}@${k.version} ${JSON.stringify(k.exports)} deps=${k.deps.join(',')}${k.patched ? ' patched' : ''}`,
    );
  out.push(
    `// specs=${p.specs.join(',')} setup=${p.setup.join(',')} globalSetup=${p.globalSetup.join(',')} config=${p.config} platform=${p.platform ?? 'vitest'}`,
  );
  return out.join('\n');
}
