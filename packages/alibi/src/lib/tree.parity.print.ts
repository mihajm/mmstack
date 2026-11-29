import { knownGlobals, type Options } from './forms';
import {
  PKG,
  unparsable,
  writtenData,
  type Expr,
  type FnExpr,
  type Item,
  type Module,
  type Param,
  type Platform,
  type Program,
  type Stmt,
} from './model/lang';
import { parse } from './parse';
import { summarize } from './summary';
import { NATIVE_FACTS } from './facts.support';
import { SOURCE_FACTS, type Project, type Target } from './tree';

/**
 * Every place where a toy construct has no syntax of its own and the printer
 * had to choose one. Nothing else in this file gives a construct a meaning.
 */
export const ADAPTERS = [
  {
    name: 'path keys',
    why: 'a file is parsed as `<path>.ts` (the parser needs an extension) and keyed in the project by the toy path, so unit ids are the toy ids',
  },
  {
    name: 'specifiers',
    why: 'a specifier is the toy path as written; the resolver maps it to that file or package, and anything else is missing',
  },
  {
    name: 'package key',
    why: 'a package resolves to its version, followed by the writing of its exports when it is patched: the model keys it the same way',
  },
  {
    name: 'refused module',
    why: 'a module the toy says no compiler takes (marked broken, a name that is no identifier, a name declared twice, a getter with parameters) is written as text that does not parse',
  },
  {
    name: 'await',
    why: "the toy's `await` is a point only the runner sees and may stand in a function that is not async; JavaScript's needs an async function, which is part of the shell. It is written `debugger;`, a statement the toy has no other way to write",
  },
  {
    name: 'numbers',
    why: 'a number with no literal is written with an operator the toy does not have: a unary minus, `0 / 0` for NaN, `1 / 0` for Infinity (the global names could be bindings of the program)',
  },
  {
    name: 'parentheses',
    why: 'every compound expression is written in parentheses; the parser keeps none of them',
  },
  {
    name: 'decorator',
    why: '`decorated` is written `@decorated`, a decorator named by an unknown global',
  },
  {
    name: 'prose on a function',
    why: 'the comment stands before the function body; an ordinary comment is not written anywhere',
  },
] as const;

/** The toy's built-in names, which the model takes as certainly there. */
export const TOY_GLOBALS = [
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
];

export const OPTIONS: Options = {
  known: new Set([...knownGlobals(true), ...TOY_GLOBALS]),
  runnerGlobals: true,
};

export const MARK = '// alibi-always-run';
export const BROKEN = 'this is not a program (';

const WORD = /^[A-Za-z_$][\w$]*$/;
const keyText = (key: string) =>
  WORD.test(key) && key !== 'constructor' ? key : JSON.stringify(key);

function num(v: number): string {
  if (Number.isNaN(v)) return '(0 / 0)';
  if (v === Infinity) return '(1 / 0)';
  if (v === -Infinity) return '(-1 / 0)';
  if (Object.is(v, -0)) return '(-0)';
  return v < 0 ? `(${String(v)})` : String(v);
}

function param(p: Param): string {
  const name = p.pattern ? `{ ${p.pattern.join(', ')} }` : p.name;
  const type =
    p.inject !== undefined
      ? `: ${p.inject}`
      : p.type !== undefined
        ? `: ${p.type}`
        : '';
  return `${name}${type}${p.def ? ` = ${expr(p.def)}` : ''}`;
}

const params = (f: FnExpr) => f.params.map(param).join(', ');
const prose = (text: string | undefined) =>
  text === undefined ? '' : `/* ${text} */ `;
const body = (f: FnExpr) => `${prose(f.prose)}${block(f.body)}`;

export function expr(e: Expr): string {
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
        ? `${operand(e.of)}.${e.prop}`
        : `${operand(e.of)}[${JSON.stringify(e.prop)}]`;
    case 'idx':
      return `${operand(e.of)}[${expr(e.key)}]`;
    case 'call':
      return `${expr(e.fn)}(${e.args.map(expr).join(', ')})`;
    case 'obj':
      return `({ ${e.props.map((x) => `${keyText(x.key)}: ${expr(x.value)}`).join(', ')} })`;
    case 'fn': {
      const kind = e.async ? 'async ' : '';
      return e.name === undefined
        ? `(${kind}(${params(e)}) => ${body(e)})`
        : `(${kind}function ${e.name}(${params(e)}) ${body(e)})`;
    }
    case 'set':
      return `(${expr(e.to)} = ${expr(e.value)})`;
    case 'add':
      return `(${expr(e.a)} + ${expr(e.b)})`;
    case 'cond':
      return `(${expr(e.c)} ? ${expr(e.a)} : ${expr(e.b)})`;
    case 'dyn':
      return `import(${expr(e.spec)})`;
    case 'macro':
      throw new Error('a file read at transform time is outside the domain');
    case 'hole':
      return `__hole_${e.id}`;
    case 'new':
      return `(new (${expr(e.cls)})(${e.args.map(expr).join(', ')}))`;
    case 'this':
      return 'this';
  }
}

const operand = (e: Expr) => (e.t === 'num' ? `(${expr(e)})` : expr(e));

function stmt(s: Stmt): string {
  switch (s.t) {
    case 'expr':
      return `${s.always ? `\n${MARK}\n` : ''}${expr(s.e)};`;
    case 'local':
      return `${s.kind} ${s.name} = ${expr(s.init)};`;
    case 'ret':
      return `return ${expr(s.e)};`;
    case 'await':
      return 'debugger;';
    case 'if':
      return `if (${expr(s.c)}) ${block(s.then)} else ${block(s.else)}`;
  }
}

const block = (b: Stmt[]): string => `{ ${b.map(stmt).join(' ')} }`;

export function item(i: Item): string {
  const lead = i.prose === undefined ? '' : `/* ${i.prose} */\n`;
  const exp = 'exported' in i && i.exported ? 'export ' : '';
  const from = 'from' in i ? JSON.stringify(i.from) : '';
  switch (i.t) {
    case 'import':
      return `${lead}import ${i.typeOnly ? 'type ' : ''}{ ${i.imported} as ${i.local} } from ${from};`;
    case 'importNs':
      return `${lead}import * as ${i.local} from ${from};`;
    case 'importFx':
      return `${lead}import ${from};`;
    case 'exportAll':
      return `${lead}export * from ${from};`;
    case 'reexport':
      return `${lead}export { ${i.imported} as ${i.exported} } from ${from};`;
    case 'decl':
      return `${lead}${exp}${i.kind} ${i.name}${i.type === undefined ? '' : `: ${i.type}`} = ${expr(i.init)};`;
    case 'func':
      return `${lead}${exp}${i.fn.async ? 'async ' : ''}function ${i.name}(${params(i.fn)}) ${body(i.fn)}`;
    case 'class': {
      const member = (key: string, value: Expr) =>
        `${keyText(key)} = ${expr(value)};`;
      const members = [
        ...i.statics.map((x) => `static ${member(x.key, x.value)}`),
        ...i.fields.map((x) => member(x.key, x.value)),
        ...(i.ctor ? [`constructor(${params(i.ctor)}) ${body(i.ctor)}`] : []),
        ...i.methods.map(
          (x) =>
            `${x.getter ? 'get ' : ''}${x.fn.async ? 'async ' : ''}${keyText(x.key)}(${params(x.fn)}) ${body(x.fn)}`,
        ),
      ];
      const base = i.base === undefined ? '' : ` extends ${i.base}`;
      return `${lead}${i.decorated ? '@decorated\n' : ''}${exp}class ${i.name}${base} { ${members.join(' ')} }`;
    }
    case 'stmt':
      return `${lead}${i.always ? `${MARK}\n` : ''}${i.pure ? '/* @__PURE__ */ ' : ''}${expr(i.e)};`;
  }
}

export function source(m: Module): string {
  if (unparsable(m)) return BROKEN;
  const text = m.items.map(item).join('\n');
  return m.always ? `${MARK}\n${text}` : text;
}

export const fileOf = (path: string) => `${path}.ts`;

export const packageKey = (p: Program, name: string): string | undefined => {
  const pkg = p.packages[name];
  if (!pkg) return undefined;
  return pkg.patched
    ? `${pkg.version} ${writtenData(pkg.exports)}`
    : pkg.version;
};

export type Printed = {
  files: Map<string, string>;
  project: Project;
  options: Options;
};

/** The program as real files, and the project the real tree is built from. */
export function print(p: Program, platform: Platform): Printed {
  const files = new Map<string, string>();
  const summaries: Project['files'] = new Map();
  for (const m of Object.values(p.modules)) {
    const text = source(m);
    files.set(fileOf(m.path), text);
    const parsed = parse(fileOf(m.path), text);
    if (parsed === undefined && text !== BROKEN)
      throw new Error(
        `the printer wrote a module that does not parse: ${m.path}\n${text}`,
      );
    summaries.set(
      m.path,
      parsed ? summarize(parsed, OPTIONS) : 'does not parse',
    );
  }
  const targets = new Map<string, Target>();
  for (const path of Object.keys(p.modules))
    targets.set(path, { k: 'file', path });
  for (const name of Object.keys(p.packages))
    targets.set(PKG + name, {
      k: 'package',
      name,
      key: packageKey(p, name)!,
      inlined: false,
    });
  const resolve: Project['resolve'] = new Map();
  for (const importer of Object.keys(p.modules))
    for (const [spec, target] of targets)
      resolve.set(`${importer}\n${spec}`, target);
  return {
    files,
    project: {
      files: summaries,
      resolve,
      specs: [...p.specs],
      setup: [...p.setup],
      facts: platform === 'bundled' ? NATIVE_FACTS : SOURCE_FACTS,
    },
    options: OPTIONS,
  };
}

/** Why a program is left out of parity, or undefined when it is in. */
export function inDomain(p: Program): string | undefined {
  const compilerRead = new Set<FnExpr>();
  for (const m of Object.values(p.modules))
    for (const i of m.items)
      if (i.t === 'class' && i.decorated && i.ctor) compilerRead.add(i.ctor);
  let why: string | undefined;
  const visit = (at: unknown): void => {
    if (why !== undefined) return;
    if (Array.isArray(at)) return at.forEach(visit);
    if (typeof at !== 'object' || at === null) return;
    const node = at as Record<string, unknown>;
    if (node['t'] === 'macro') why = 'macro';
    if (node['t'] === 'class') {
      const c = node as unknown as Item & { t: 'class' };
      if (c.ctor?.async || c.methods.some((x) => x.getter && x.fn.async))
        why ??=
          'an async getter or constructor, which JavaScript does not have';
    }
    if (node['t'] === 'func') {
      const f = node as unknown as Item & { t: 'func' };
      if (f.fn.name !== undefined && f.fn.name !== f.name)
        why ??= 'a function declaration whose function carries another name';
    }
    if (node['t'] === 'get' && !WORD.test(String(node['prop'])))
      why ??=
        'a property read by a name that is no identifier, which JavaScript writes like an index';
    if (node['t'] === 'fn') {
      const f = node as unknown as FnExpr;
      for (const q of f.params) {
        if (q.inject !== undefined && !compilerRead.has(f)) why ??= 'inject';
        if (q.type !== undefined && compilerRead.has(f))
          why ??= 'erased type where a compiler reads types';
      }
    }
    Object.values(node).forEach(visit);
  };
  visit(p.modules);
  return why;
}
