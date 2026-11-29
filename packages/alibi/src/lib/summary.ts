import {
  classTotal,
  primitive,
  total,
  type Atom,
  type Options,
  type Verdict,
} from './forms';
import {
  compilerReadTypes,
  FUNCTIONS,
  isDecoratedClass,
  isNode,
  listed,
  normalFields,
  POSITIONS,
  standIn,
  type CompilerRead,
  type Node,
} from './normal';
import { writtenNames } from './instrument';
import type { Edges } from './addon';
import type { Parsed } from './parse';
import { commonJs, mockForms, mockTargets, registration } from './registration';
import {
  declaredBy,
  patternNames,
  scope,
  statementAt,
  type Scope,
} from './scope';
import { hash, writer, type Keep, type Mark, type Writer } from './written';

/** What a piece of code refers to, with every cross-file step left to phase 2. */
export type Ref =
  | { k: 'top'; name: string }
  | { k: 'imp'; local: string }
  | { k: 'member'; local: string; name: string }
  | { k: 'dyn'; from: string }
  | { k: 'glob'; n: number }
  | { k: 'jsx' };

/** An `import.meta.glob` call: its patterns when they are literals, `eager` as written, and where its imports stand among the file's loads: first, as vite hoists them. */
export type Glob = {
  patterns: string[] | null;
  eager: boolean;
  unreadable: boolean;
  at: number;
  start: number;
};

/** A function that is a unit of its own. `name` is relative to where it stands; `at` is its start offset; `text` is the hash of its writing, as every stored text is. */
export type Fn = {
  name: string;
  at: number;
  text: string;
  refs: Ref[];
  fns: Fn[];
};

/** What some code refers to, and the functions met in it, in the order they are met. */
export type Code = { refs: Ref[]; fns: Fn[] };

type RegBase = {
  conditions: Atom[];
  /** The callee and the arguments other than the callback, as written. */
  head: string;
  pure: boolean;
  mark: boolean;
  /** Some argument names something. */
  refers: boolean;
  /** What the arguments refer to. */
  args: Ref[];
  /** What goes to the unit the registration stands in: the callback's parameter defaults and kept types. */
  code: Code;
  /** Where the runner reports the registration: the property of a member call, the end of the callee of a call of a call, else the callee. */
  pos: number;
};

export type TestReg = RegBase & { kind: 'test'; fn: Fn };

export type SuiteReg = RegBase & {
  kind: 'describe';
  at: number;
  /** The callback's parameters as written, empty when it has none. */
  params: string;
  /** The names the callback's body declares directly, each with the start of its identifier. */
  locals: { name: string; at: number }[];
  body: Statement[];
};

/** A statement of a suite body, with its registration when the recognizer in registration.ts takes it. */
export type Statement = { text: string; code: Code; reg?: TestReg | SuiteReg };

export type Item =
  | { t: 'import'; local: string; from: string; imported: string; text: string }
  | { t: 'importNs'; local: string; from: string; text: string }
  | { t: 'exportAll'; from: string; text: string }
  | {
      t: 'reexport';
      exported: string;
      from: string;
      imported: string;
      text: string;
    }
  | { t: 'reexportNs'; exported: string; from: string; text: string }
  | { t: 'reexportLocal'; exported: string; local: string; text: string }
  | { t: 'decl'; names: string[]; text: string; verdict: Verdict; code: Code }
  | { t: 'func'; name: string; text: string; fn: Fn; code: Code }
  | { t: 'class'; name: string; text: string; verdict: Verdict; code: Code }
  | { t: 'stmt'; text: string; code: Code; reg?: TestReg | SuiteReg };

export type Export =
  | { k: 'local'; name: string; local: string }
  | { k: 'from'; name: string; from: string; imported: string }
  | { k: 'ns'; name: string; from: string }
  | { k: 'import'; name: string; local: string }
  | { k: 'star'; from: string };

export type FileSummary = {
  items: Item[];
  /** Every specifier a static import or re-export loads, in source order. */
  loads: string[];
  imports: { local: string; from: string; imported: string }[];
  tops: string[];
  exports: Export[];
  /** The primitive verdict of every `const` with a plain name and an initializer. */
  consts: { name: string; verdict: Verdict }[];
  classes: { name: string; assigned: boolean; decorated: boolean }[];
  mocks: string[];
  /** The targets of every `vi.mock` with no factory: the runner may load a `__mocks__` file in their place. */
  redirects: string[];
  /** Some `vi.doMock` registers a mock while the file runs, which no static reading follows. */
  lateMock: boolean;
  unreadableMock: boolean;
  commonJs: boolean;
  /** Some comment of the file carries the opt-out mark. */
  marked: boolean;
  /** The mark stands before the first statement. */
  fileMark: boolean;
  /** Kept comments that are facts of the whole file: neither a pure-call annotation nor the mark. */
  notes: string[];
  /** What the runner reads from the raw text of a spec file. */
  docblock: Docblock;
  /**
   * The module-level names this file writes (assignment or property write), the imports it writes through by
   * their name alone, and, as `paths`, the static member paths of imports it writes a property through or
   * deletes one from (`ns.box` for `ns.box.x = 1`).
   */
  writes: { own: string[]; imports: string[]; paths: string[] };
  globs: Glob[];
  /** Why the file is summarized coarsely (one statement, nothing by reference), or `false`. */
  coarse: false | 'depth' | 'error';
  /**
   * The files each edges hook names, by the hook's `id`, the keys sorted: the names as written, each once, in file
   * order; `unreadable` when the hook cannot read a name from the text. Only the hooks that answer; an `id` names a
   * reading, so of two hooks with one `id` the first is asked.
   */
  named?: Record<string, { names: string[]; unreadable: boolean }>;
  /** Each top-level statement that can read a name while the module loads, in file order. */
  early: Early[];
  /** The top-level names whose declaration, bodies included, makes a call of a function the tool cannot tell. */
  untold: string[];
  /** The specifier of every import all of whose specifiers are marked `type`, in source order. */
  typeOnly: string[];
};

/**
 * What one top-level statement can read while its module loads: what its code evaluates, a function it makes
 * that may run there counted whole (one held by a top-level name is reached through that name), a name of the
 * module not followed. `refs` is `null` where that cannot be told: a top-level `await`, or a call of a function
 * that is neither the module's own name, an import, an engine global nor written in place (a dynamic call, a
 * name the tool does not know, a local).
 */
export type Early = { line: number; refs: Ref[] | null };

export type Docblock = {
  env: string | null;
  options: string | null;
  tags: string[];
};

/** The runner's own reading of a spec file's text, string literals included. */
export function docblock(text: string): Docblock {
  const env = text.match(/@(?:vitest|jest)-environment\s+([\w-]+)\b/)?.[1];
  let options = text.match(/@(?:vitest|jest)-environment-options\s+(.+)/)?.[1];
  if (options?.endsWith('*/')) options = options.slice(0, -2);
  const tags: string[] = [];
  let content = text;
  let found: RegExpMatchArray | null;
  while ((found = content.match(/(\/\/|\*)\s*@module-tag\s+([\w\-/]+)\b/))) {
    tags.push(found[2] ?? '');
    content = content.slice((found.index ?? 0) + found[0].length);
  }
  return { env: env ?? null, options: options ?? null, tags };
}

const PURE_CALL = ['__PURE__', '__NO_SIDE_EFFECTS__'];

const KEEP: Keep = { bodies: false };
const ALWAYS_MARK = 'alibi-always-run';

const at0 = (n: unknown): number => {
  const start = isNode(n) ? n['start'] : undefined;
  return typeof start === 'number' ? start : 0;
};
const end0 = (n: unknown): number => {
  const end = isNode(n) ? n['end'] : undefined;
  return typeof end === 'number' ? end : 0;
};

export const items = (node: Node, key: string): Node[] => {
  const value = node[key];
  return Array.isArray(value) ? listed(node, key, value).filter(isNode) : [];
};

export const child = (node: Node, key: string): Node | undefined => {
  const value = standIn(node[key]);
  return isNode(value) ? value : undefined;
};

const nameOf = (node: Node | undefined): string | undefined => {
  if (node === undefined) return undefined;
  if (node.type === 'Identifier') return String(node['name']);
  if (node.type === 'Literal') return String(node['value']);
  return undefined;
};

/** The text of a property key as a step of a name path. */
function keyText(member: Node): string {
  if (member['computed'] === true) return '[computed]';
  const key = member['key'];
  if (!isNode(key)) return '[computed]';
  if (key.type === 'PrivateIdentifier') return `#${String(key['name'])}`;
  return nameOf(key) ?? '[computed]';
}

/** Steps for a list of members: a getter and a setter of one key are told apart by their kind. */
function steps(members: Node[]): Map<Node, string> {
  const kinds = new Map<string, Set<unknown>>();
  for (const m of members) {
    const k = keyText(m);
    kinds.set(k, (kinds.get(k) ?? new Set()).add(m['kind']));
  }
  const out = new Map<Node, string>();
  for (const m of members) {
    const k = keyText(m);
    const both = kinds.get(k);
    const paired =
      (m['kind'] === 'get' || m['kind'] === 'set') &&
      both?.has('get') === true &&
      both.has('set');
    out.set(m, paired ? `${String(m['kind'])} ${k}` : k);
  }
  return out;
}

const join = (hint: string | undefined, step: string) =>
  hint === undefined ? step : `${hint}.${step}`;

const empty = (): Code => ({ refs: [], fns: [] });

/** The identifiers a pattern binds. */
function bound(pattern: unknown, out: Node[] = []): Node[] {
  const p = standIn(pattern);
  if (!isNode(p)) return out;
  switch (p.type) {
    case 'Identifier':
      out.push(p);
      break;
    case 'ObjectPattern':
      for (const prop of items(p, 'properties'))
        bound(
          prop.type === 'RestElement' ? prop['argument'] : prop['value'],
          out,
        );
      break;
    case 'ArrayPattern':
      for (const element of items(p, 'elements')) bound(element, out);
      break;
    case 'RestElement':
      bound(p['argument'], out);
      break;
    case 'AssignmentPattern':
      bound(p['left'], out);
      break;
    case 'TSParameterProperty':
      bound(p['parameter'], out);
      break;
  }
  return out;
}

/** The identifiers a statement of a block declares in that block. */
function declares(statement: Node): Node[] {
  if (statement.type === 'VariableDeclaration')
    return items(statement, 'declarations').flatMap((d) => bound(d['id']));
  if (
    statement.type === 'FunctionDeclaration' ||
    statement.type === 'ClassDeclaration'
  ) {
    const id = child(statement, 'id');
    return id ? [id] : [];
  }
  return [];
}

class Walk {
  values: ReadonlySet<string> = new Set();
  readonly globs: Glob[] = [];

  /** `import.meta.glob(...)`, recorded; a use of it that is no call is unreadable. */
  glob(node: Node, c: Code): boolean {
    const isGlob = (x: unknown) => {
      const n = standIn(x);
      if (!isNode(n) || n.type !== 'MemberExpression' || n['computed'] === true)
        return false;
      const meta = standIn(n['object']);
      const property = n['property'];
      return (
        isNode(meta) &&
        meta.type === 'MetaProperty' &&
        isNode(property) &&
        property['name'] === 'glob'
      );
    };
    const call = node.type === 'CallExpression' && isGlob(node['callee']);
    if (!call && !(node.type === 'MemberExpression' && isGlob(node)))
      return false;
    const args = call ? items(node, 'arguments') : [];
    const literal = (x: unknown) => {
      const n = standIn(x);
      return isNode(n) && n.type === 'Literal' && typeof n['value'] === 'string'
        ? n['value']
        : undefined;
    };
    const [first, options, ...more] = args;
    let patterns: string[] | null = null;
    const one = literal(first);
    if (one !== undefined) patterns = [one];
    else if (isNode(first) && first.type === 'ArrayExpression') {
      const all = items(first, 'elements').map(literal);
      if (all.every((x) => x !== undefined)) patterns = all as string[];
    }
    let eager = false;
    let readable = call && patterns !== null && more.length === 0;
    if (options !== undefined) {
      const o = standIn(options);
      if (!isNode(o) || o.type !== 'ObjectExpression') readable = false;
      else
        for (const p of items(o, 'properties')) {
          if (p.type !== 'Property' || p['computed'] === true) readable = false;
          else if (keyText(p) === 'eager') {
            const v = standIn(p['value']);
            if (
              isNode(v) &&
              v.type === 'Literal' &&
              typeof v['value'] === 'boolean'
            )
              eager = v['value'];
            else readable = false;
          }
        }
    }
    c.refs.push({ k: 'glob', n: this.globs.length });
    this.globs.push({
      patterns,
      eager,
      unreadable: !readable,
      at: 0,
      start: at0(node),
    });
    for (const a of args) this.walk(a, c);
    return true;
  }

  constructor(
    private readonly s: Scope,
    private readonly w: Writer,
    private readonly read: CompilerRead,
  ) {}

  ref(id: Node, c: Code) {
    const r = this.s.resolve(id);
    if (typeof r !== 'object') return;
    if (r.k === 'top') c.refs.push({ k: 'top', name: r.name });
    else if (r.k === 'import' && this.values.has(r.local))
      c.refs.push({ k: 'imp', local: r.local });
  }

  /** A type a compiler reads: the names in it are read by the code and, for a parameter, by the shape around it. */
  types(value: unknown, c: Code, outer?: Code) {
    if (Array.isArray(value)) {
      for (const x of value) this.types(x, c, outer);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    if (isNode(value) && value.type === 'Identifier') {
      this.ref(value, c);
      if (outer) this.ref(value, outer);
    }
    for (const key in value) {
      const field = (value as Node)[key];
      if (typeof field === 'object' && field !== null && !POSITIONS.has(key))
        this.types(field, c, outer);
    }
  }

  refers(value: unknown): boolean {
    if (Array.isArray(value)) return value.some((x) => this.refers(x));
    if (typeof value !== 'object' || value === null) return false;
    if (
      isNode(value) &&
      (value.type === 'Identifier' || value.type === 'JSXIdentifier') &&
      this.s.resolve(value) !== undefined
    )
      return true;
    for (const key in value) {
      const field = (value as Node)[key];
      if (
        typeof field === 'object' &&
        field !== null &&
        !POSITIONS.has(key) &&
        this.refers(field)
      )
        return true;
    }
    return false;
  }

  /** `outer` is set while a function's parameters are walked: their decorators and kept types belong to it too. */
  walk(value: unknown, c: Code, hint?: string, outer?: Code): void {
    if (Array.isArray(value)) {
      for (const x of value) this.walk(x, c, undefined, outer);
      return;
    }
    const node = standIn(value);
    if (!isNode(node)) return;
    switch (node.type) {
      case 'Identifier':
        if (this.read.get(node)?.has('typeAnnotation'))
          this.types(node['typeAnnotation'], c, outer);
        return this.ref(node, c);
      case 'JSXIdentifier':
        return this.ref(node, c);
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        c.fns.push(this.fn(node, c, hint));
        return;
      case 'ClassDeclaration':
      case 'ClassExpression':
        return this.klass(node, c, nameOf(child(node, 'id')) ?? hint ?? 'λ');
      case 'MemberExpression': {
        if (this.glob(node, c)) return;
        const object = standIn(node['object']);
        const property = node['property'];
        if (
          isNode(object) &&
          object.type === 'Identifier' &&
          node['computed'] !== true &&
          node['optional'] !== true &&
          isNode(property) &&
          property.type === 'Identifier'
        ) {
          const r = this.s.resolve(object);
          if (
            typeof r === 'object' &&
            r.k === 'import' &&
            r.imported === '*' &&
            this.values.has(r.local)
          ) {
            c.refs.push({
              k: 'member',
              local: r.local,
              name: String(property['name']),
            });
            return;
          }
        }
        break;
      }
      case 'ImportExpression': {
        const source = standIn(node['source']);
        if (
          isNode(source) &&
          source.type === 'Literal' &&
          typeof source['value'] === 'string'
        )
          c.refs.push({ k: 'dyn', from: source['value'] });
        break;
      }
      case 'MetaProperty':
        return;
      case 'CallExpression':
        if (this.glob(node, c)) return;
        break;
      case 'JSXElement':
      case 'JSXFragment':
        c.refs.push({ k: 'jsx' });
        break;
      case 'VariableDeclarator': {
        const id = standIn(node['id']);
        this.walk(id, c, undefined, outer);
        const name =
          isNode(id) && id.type === 'Identifier'
            ? String(id['name'])
            : undefined;
        this.walk(node['init'], c, name, outer);
        return;
      }
      case 'ObjectExpression': {
        const props = items(node, 'properties');
        const named = steps(props.filter((p) => p.type === 'Property'));
        for (const p of props) {
          if (p.type !== 'Property') {
            this.walk(p, c, undefined, outer);
            continue;
          }
          if (p['computed'] === true) this.walk(p['key'], c, undefined, outer);
          this.walk(
            p['value'],
            c,
            join(hint, named.get(p) ?? '[computed]'),
            outer,
          );
        }
        return;
      }
    }
    for (const field of normalFields(node, this.read)) {
      if (field.raw) this.types(field.value, c, outer);
      else if (outer && field.key === 'decorators')
        this.walk(field.value, outer);
      else this.walk(field.value, c, undefined, outer);
    }
  }

  /** The unit of a function: its own name, else the hint, else λ. `outer` is the code its shape stands in. */
  fn(node: Node, outer: Code, hint?: string): Fn {
    const own =
      node.type === 'ArrowFunctionExpression'
        ? undefined
        : nameOf(child(node, 'id'));
    const body = this.body(node);
    outer.refs.push(...body.shape.refs);
    outer.fns.push(...body.shape.fns);
    return {
      name: own ?? hint ?? 'λ',
      at: at0(node),
      text: body.text,
      refs: body.refs,
      fns: body.fns,
    };
  }

  /** A function node is walked once: a registration and its plain reading meet the same callbacks. */
  private readonly bodies = new Map<
    Node,
    { text: string; refs: Ref[]; fns: Fn[]; shape: Code }
  >();

  private body(node: Node) {
    const have = this.bodies.get(node);
    if (have) return have;
    const inner = empty();
    const shape = empty();
    for (const p of items(node, 'params'))
      this.walk(p, inner, undefined, shape);
    if (this.read.get(node)?.has('returnType'))
      this.types(node['returnType'], inner, shape);
    this.walk(node['body'], inner);
    const made = {
      text: hash(this.w.written(node, KEEP, true)),
      ...inner,
      shape,
    };
    this.bodies.set(node, made);
    return made;
  }

  /** A class: what its shell refers to goes to `c`; its members in the model's order: statics, fields, methods, constructor. */
  klass(node: Node, c: Code, prefix: string) {
    this.walk(node['decorators'], c);
    this.walk(node['superClass'], c);
    const body = child(node, 'body');
    const members = body ? items(body, 'body') : [];
    const named = steps(members);
    for (const m of members) {
      this.walk(m['decorators'], c);
      if (m['computed'] === true) this.walk(m['key'], c);
    }
    const field = (m: Node) =>
      m.type === 'PropertyDefinition' || m.type === 'AccessorProperty';
    const method = (m: Node) => m.type === 'MethodDefinition';
    const ordered = [
      ...members.filter(
        (m) => (field(m) && m['static'] === true) || m.type === 'StaticBlock',
      ),
      ...members.filter((m) => field(m) && m['static'] !== true),
      ...members.filter((m) => method(m) && m['kind'] !== 'constructor'),
      ...members.filter((m) => method(m) && m['kind'] === 'constructor'),
    ];
    for (const m of ordered) {
      const step = `${prefix}.${named.get(m) ?? '[computed]'}`;
      if (m.type === 'StaticBlock') this.walk(items(m, 'body'), c);
      else if (field(m)) {
        if (this.read.get(m)?.has('typeAnnotation'))
          this.types(m['typeAnnotation'], c);
        this.walk(m['value'], c, step);
      } else {
        const value = child(m, 'value');
        if (value && FUNCTIONS.has(value.type))
          c.fns.push(this.fn(value, c, step));
      }
    }
  }
}

/** What code can read while its module loads, as `Early` says. */
class LoadTime {
  told = true;

  constructor(
    private readonly s: Scope,
    private readonly read: CompilerRead,
    private readonly values: ReadonlySet<string>,
    private readonly known: ReadonlySet<string>,
  ) {}

  /** The function a call runs is one the tool follows: the module's own name, an import, an engine global, or written right there. */
  private callee(value: unknown): boolean {
    const node = standIn(value);
    if (!isNode(node)) return false;
    if (FUNCTIONS.has(node.type)) return true;
    if (node.type === 'MemberExpression')
      return node['computed'] !== true && this.callee(node['object']);
    if (node.type !== 'Identifier') return false;
    const r = this.s.resolve(node);
    return (
      typeof r === 'object' &&
      (r.k === 'top' ||
        r.k === 'import' ||
        (r.k === 'global' && this.known.has(r.name)))
    );
  }

  private ref(id: Node, out: Ref[]) {
    const r = this.s.resolve(id);
    if (typeof r !== 'object') return;
    if (r.k === 'top') out.push({ k: 'top', name: r.name });
    else if (r.k === 'import' && this.values.has(r.local))
      out.push({ k: 'imp', local: r.local });
  }

  private member(node: Node): Ref | undefined {
    const object = standIn(node['object']);
    const property = node['property'];
    if (
      !isNode(object) ||
      object.type !== 'Identifier' ||
      node['computed'] === true ||
      !isNode(property) ||
      property.type !== 'Identifier'
    )
      return undefined;
    const r = this.s.resolve(object);
    return typeof r === 'object' &&
      r.k === 'import' &&
      r.imported === '*' &&
      this.values.has(r.local)
      ? { k: 'member', local: r.local, name: String(property['name']) }
      : undefined;
  }

  private visit(node: Node, out: Ref[], next: (value: unknown) => void) {
    switch (node.type) {
      case 'Identifier':
      case 'JSXIdentifier':
        this.ref(node, out);
        break;
      case 'JSXElement':
      case 'JSXFragment':
        out.push({ k: 'jsx' });
        break;
      case 'MemberExpression': {
        const m = this.member(node);
        if (m === undefined) break;
        out.push(m);
        return;
      }
      case 'CallExpression':
      case 'NewExpression':
        if (!this.callee(node['callee'])) this.told = false;
        break;
      case 'TaggedTemplateExpression':
        if (!this.callee(node['tag'])) this.told = false;
        break;
      case 'MetaProperty':
        return;
    }
    for (const field of normalFields(node, this.read)) next(field.value);
  }

  /** Every name the code refers to, at any depth: what may run once the code is reached. */
  whole(value: unknown, out: Ref[]): void {
    if (Array.isArray(value)) {
      for (const x of value) this.whole(x, out);
      return;
    }
    const node = standIn(value);
    if (isNode(node)) this.visit(node, out, (v) => this.whole(v, out));
  }

  /** What the code reads as it runs; a function or class it makes may run, so it counts whole. */
  now(value: unknown, out: Ref[]): void {
    if (Array.isArray(value)) {
      for (const x of value) this.now(x, out);
      return;
    }
    const node = standIn(value);
    if (!isNode(node)) return;
    if (
      FUNCTIONS.has(node.type) ||
      node.type === 'ClassDeclaration' ||
      node.type === 'ClassExpression'
    )
      return this.whole(node, out);
    if (
      node.type === 'AwaitExpression' ||
      (node.type === 'ForOfStatement' && node['await'] === true)
    )
      this.told = false;
    this.visit(node, out, (v) => this.now(v, out));
  }

  /** A class statement runs its heritage and computed keys; anything static or decorated may run all of it. */
  private klass(node: Node, out: Ref[]) {
    const body = child(node, 'body');
    const members = body ? items(body, 'body') : [];
    const runs =
      isDecoratedClass(node) ||
      members.some(
        (m) =>
          m.type === 'StaticBlock' ||
          ((m.type === 'PropertyDefinition' || m.type === 'AccessorProperty') &&
            m['static'] === true &&
            isNode(m['value'])),
      );
    if (runs) return this.whole(node, out);
    this.now(node['superClass'], out);
    for (const m of members)
      if (m['computed'] === true) this.now(m['key'], out);
  }

  /** The value a top-level name is bound to: a function or a method there runs only once the name is reached. */
  private stored(value: unknown, out: Ref[]): void {
    const node = standIn(value);
    if (!isNode(node) || FUNCTIONS.has(node.type)) return;
    if (node.type === 'ClassExpression') return this.klass(node, out);
    if (node.type !== 'ObjectExpression') return this.now(node, out);
    for (const p of items(node, 'properties')) {
      if (p.type !== 'Property') {
        this.now(p, out);
        continue;
      }
      if (p['computed'] === true) this.now(p['key'], out);
      this.stored(p['value'], out);
    }
  }

  statement(st: Node, out: Ref[]): void {
    switch (st.type) {
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'FunctionDeclaration':
        return;
      case 'ClassDeclaration':
        return this.klass(st, out);
      case 'VariableDeclaration':
        for (const d of items(st, 'declarations')) {
          const id = standIn(d['id']);
          if (isNode(id) && id.type !== 'Identifier') this.now(id, out);
          this.stored(d['init'], out);
        }
        return;
      case 'ExportNamedDeclaration': {
        const d = child(st, 'declaration');
        if (d) this.statement(d, out);
        return;
      }
      case 'ExportDefaultDeclaration': {
        const d = child(st, 'declaration');
        if (d?.type === 'FunctionDeclaration' || d?.type === 'ClassDeclaration')
          return this.statement(d, out);
        return this.stored(d, out);
      }
    }
    this.now(st, out);
  }
}

/** The names declared by top-level statements whose code, bodies included, calls a function the tool cannot tell. */
function untold(body: Node[], lt: LoadTime): string[] {
  const out: string[] = [];
  for (const st of body) {
    const d =
      st.type === 'ExportNamedDeclaration' ||
      st.type === 'ExportDefaultDeclaration'
        ? (child(st, 'declaration') ?? st)
        : st;
    lt.told = true;
    lt.whole(d, []);
    if (lt.told) continue;
    const ids =
      d.type === 'TSEnumDeclaration' || d.type === 'TSModuleDeclaration'
        ? [child(d, 'id')]
        : declares(d);
    const names = ids.flatMap((id) => (id ? [String(id['name'])] : []));
    out.push(
      ...(st.type === 'ExportDefaultDeclaration' && names.length === 0
        ? ['default']
        : names),
    );
  }
  return [...new Set(out)];
}

/** `Early` for each top-level statement that reads something while the module loads. */
function loadTime(parsed: Parsed, body: Node[], lt: LoadTime): Early[] {
  const starts = [0];
  for (let i = 0; i < parsed.text.length; i++)
    if (parsed.text.charCodeAt(i) === 10) starts.push(i + 1);
  const lineOf = (at: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const out: Early[] = [];
  for (const st of body) {
    const refs: Ref[] = [];
    lt.told = true;
    lt.statement(st, refs);
    const decorated = [st, child(st, 'declaration')].flatMap((n) =>
      n === undefined ? [] : items(n, 'decorators'),
    );
    const line = lineOf(Math.min(at0(st), ...decorated.map(at0)));
    if (!lt.told) out.push({ line, refs: null });
    else if (refs.length > 0) {
      const seen = new Set<string>();
      out.push({
        line,
        refs: refs.filter((r) => {
          const k = JSON.stringify(r);
          return !seen.has(k) && seen.add(k) !== undefined;
        }),
      });
    }
  }
  return out;
}

/** The offset V8 gives a registration's call: the property of a member call, the end of the callee of a call of a call, else the callee. */
function reported(call: Node): number {
  const callee = standIn(call['callee']);
  if (!isNode(callee)) return at0(call);
  if (callee.type === 'MemberExpression') return at0(callee['property']);
  if (callee.type === 'CallExpression') return end0(callee);
  return at0(callee);
}

/** The specifiers of an import that are values: a type specifier is only part of the load. */
const valueSpecifiers = (st: Node) =>
  items(st, 'specifiers').filter((x) => x['importKind'] !== 'type');

const stringValue = (node: Node | undefined): string =>
  node !== undefined && typeof node['value'] === 'string' ? node['value'] : '';

/** Every specifier of the file the tree may look up through `Project.resolve`, sorted, each once. */
export function specifiers(summary: FileSummary): string[] {
  const out = new Set<string>([...summary.loads, ...summary.mocks]);
  const visit = (x: unknown) => {
    if (Array.isArray(x)) return x.forEach(visit);
    if (typeof x !== 'object' || x === null) return;
    const from = (x as Record<string, unknown>)['from'];
    if (typeof from === 'string') out.add(from);
    Object.values(x).forEach(visit);
  };
  visit(summary);
  return [...out].sort();
}

/** Phase 1: what one file says, every question about another file left open. Never throws on a file that parses. */
export function summarize(
  parsed: Parsed,
  options: Options & { named?: readonly Edges[] },
): FileSummary {
  let out: FileSummary;
  try {
    out = fine(parsed, options);
  } catch (e) {
    out = coarse(parsed, e instanceof RangeError ? 'depth' : 'error');
  }
  const named = namedBy(parsed, options.named ?? []);
  if (named !== undefined) out.named = named;
  return out;
}

function namedBy(
  parsed: Parsed,
  hooks: readonly Edges[],
): FileSummary['named'] {
  const by = new Map<string, { names: string[]; unreadable: boolean }>();
  const asked = new Set<string>();
  for (const hook of hooks) {
    if (asked.has(hook.id)) continue;
    asked.add(hook.id);
    const got = hook.names(parsed);
    if (got === undefined) continue;
    by.set(hook.id, {
      names: [...new Set(got.names)],
      unreadable: got.unreadable,
    });
  }
  if (by.size === 0) return undefined;
  const out: NonNullable<FileSummary['named']> = {};
  for (const id of [...by.keys()].sort()) out[id] = by.get(id)!;
  return out;
}

/** The name of the one statement a coarse summary has: no identifier can be spelled so. */
export const WHOLE_FILE = '(file)';

/**
 * A file the walk could not take: its imports and exports from the parser's own record, and the whole
 * file as one statement that every exported name leads to and that refers to every import.
 */
function coarse(parsed: Parsed, why: 'depth' | 'error'): FileSummary {
  const { module } = parsed;
  const text = parsed.text;
  const out: FileSummary = {
    items: [],
    loads: [],
    imports: [],
    tops: [WHOLE_FILE],
    exports: [],
    consts: [],
    classes: [],
    mocks: [],
    redirects: [],
    lateMock: false,
    unreadableMock: text.includes('mock'),
    commonJs:
      parsed.path.endsWith('.cjs') ||
      parsed.path.endsWith('.cts') ||
      (!module.hasModuleSyntax && /\b(module|exports|require)\b/.test(text)),
    marked: text.includes(ALWAYS_MARK),
    fileMark: text.includes(ALWAYS_MARK),
    notes: [],
    docblock: docblock(text),
    writes: { own: [WHOLE_FILE], imports: [], paths: [] },
    globs: [],
    coarse: why,
    early: [{ line: 1, refs: null }],
    untold: [WHOLE_FILE],
    typeOnly: [],
  };
  const code = empty();
  const ordered = [
    ...module.staticImports.map((i) => ({ start: i.start, i, e: undefined })),
    ...module.staticExports.map((e) => ({ start: e.start, i: undefined, e })),
  ].sort((a, b) => a.start - b.start);
  for (const { i, e } of ordered) {
    if (i) {
      const from = i.moduleRequest.value;
      out.loads.push(from);
      for (const x of i.entries) {
        if (x.isType) continue;
        const local = x.localName.value;
        const imported =
          x.importName.kind === 'Default'
            ? 'default'
            : x.importName.kind === 'NamespaceObject'
              ? '*'
              : (x.importName.name ?? local);
        const textOf = hash(JSON.stringify(['import', from, imported, local]));
        out.imports.push({ local, from, imported });
        out.items.push(
          imported === '*'
            ? { t: 'importNs', local, from, text: textOf }
            : { t: 'import', local, from, imported, text: textOf },
        );
        code.refs.push({ k: 'imp', local });
      }
      continue;
    }
    if (!e) continue;
    const from = e.entries.find((x) => x.moduleRequest)?.moduleRequest?.value;
    if (from !== undefined) out.loads.push(from);
    for (const x of e.entries) {
      if (x.isType) continue;
      const textOf = hash(
        JSON.stringify([
          'export',
          x.moduleRequest?.value ?? null,
          x.importName,
          x.exportName,
        ]),
      );
      const name =
        x.exportName.kind === 'Default' ? 'default' : x.exportName.name;
      if (x.moduleRequest === null) {
        if (name !== null)
          out.exports.push({ k: 'local', name, local: WHOLE_FILE });
      } else if (x.importName.kind === 'AllButDefault') {
        out.exports.push({ k: 'star', from: x.moduleRequest.value });
        out.items.push({
          t: 'exportAll',
          from: x.moduleRequest.value,
          text: textOf,
        });
      } else if (x.importName.kind === 'All' && name !== null) {
        out.exports.push({ k: 'ns', name, from: x.moduleRequest.value });
        out.items.push({
          t: 'reexportNs',
          exported: name,
          from: x.moduleRequest.value,
          text: textOf,
        });
      } else if (name !== null) {
        const imported = x.importName.name ?? name;
        out.exports.push({
          k: 'from',
          name,
          from: x.moduleRequest.value,
          imported,
        });
        out.items.push({
          t: 'reexport',
          exported: name,
          from: x.moduleRequest.value,
          imported,
          text: textOf,
        });
      }
    }
  }
  for (const d of module.dynamicImports) {
    const spec = /^(['"])(.*)\1$/s.exec(
      text.slice(d.moduleRequest.start, d.moduleRequest.end),
    );
    if (spec?.[2] !== undefined) code.refs.push({ k: 'dyn', from: spec[2] });
  }
  if (text.includes('import.meta.glob')) {
    code.refs.push({ k: 'glob', n: 0 });
    out.globs.push({
      patterns: null,
      eager: false,
      unreadable: true,
      at: 0,
      start: 0,
    });
  }
  out.items.push({
    t: 'decl',
    names: [WHOLE_FILE],
    text: hash(text),
    verdict: false,
    code,
  });
  return out;
}

function fine(parsed: Parsed, options: Options): FileSummary {
  const s = scope(parsed);
  const w = writer(parsed);
  const read = compilerReadTypes(parsed.program);
  const walk = new Walk(s, w, read);
  const body = items(parsed.program as unknown as Node, 'body');
  const marks = w.marks;
  const out: FileSummary = {
    items: [],
    loads: [],
    imports: [],
    tops: [],
    exports: [],
    consts: [],
    classes: [],
    mocks: [],
    redirects: [],
    lateMock: false,
    unreadableMock: false,
    commonJs: commonJs(parsed, s),
    marked: marks.some((m) => m.text.includes(ALWAYS_MARK)),
    fileMark: false,
    notes: marks
      .map((m) => m.text)
      .filter(
        (t) =>
          !t.includes(ALWAYS_MARK) && !PURE_CALL.some((x) => t.includes(x)),
      ),
    docblock: docblock(parsed.text),
    writes: writtenNames(parsed, s),
    globs: [],
    coarse: false,
    early: [],
    untold: [],
    typeOnly: [],
  };
  const first = body[0];
  out.fileMark = marks.some(
    (m) =>
      m.text.includes(ALWAYS_MARK) &&
      (first === undefined || m.end <= at0(first)),
  );
  for (const st of body)
    if (st.type === 'ImportDeclaration')
      for (const x of valueSpecifiers(st))
        out.imports.push({
          local: nameOf(child(x, 'local')) ?? '',
          from: stringValue(child(st, 'source')),
          imported:
            x.type === 'ImportDefaultSpecifier'
              ? 'default'
              : x.type === 'ImportNamespaceSpecifier'
                ? '*'
                : (nameOf(child(x, 'imported')) ?? ''),
        });
  walk.values = new Set(out.imports.map((i) => i.local));
  for (const st of body)
    if (st.type === 'ImportDeclaration') {
      const all = items(st, 'specifiers');
      if (all.length > 0 && all.every((x) => x['importKind'] === 'type'))
        out.typeOnly.push(stringValue(child(st, 'source')));
    }
  const lt = new LoadTime(s, read, walk.values, options.known);
  out.early = loadTime(parsed, body, lt);
  out.untold = untold(body, lt);
  const mocked = mockTargets(parsed, s);
  out.mocks = mocked.targets;
  out.unreadableMock = mocked.unreadable;
  const forms = mockForms(parsed, s);
  out.redirects = forms.redirects;
  out.lateMock = forms.late;
  const namesAt = new Map<number, string[]>();
  for (const [name, b] of s.bindings) {
    if (b.k === 'import') continue;
    out.tops.push(name);
    for (const node of declaredBy(s, name)) {
      const at = statementAt(s, node);
      if (at === undefined) continue;
      const names = namesAt.get(at) ?? [];
      if (!names.includes(name)) names.push(name);
      namesAt.set(at, names);
    }
  }
  const isImport = (name: string) => out.imports.some((i) => i.local === name);
  const exportedAs = new Map<string, string[]>();
  const exportLocal = (name: string, local: string) => {
    out.exports.push({ k: 'local', name, local });
    exportedAs.set(local, [...(exportedAs.get(local) ?? []), name]);
  };
  const specifiers = (st: Node) =>
    items(st, 'specifiers').filter((x) => x['exportKind'] !== 'type');
  for (const st of body) {
    if (st.type === 'ExportAllDeclaration') {
      const from = stringValue(child(st, 'source'));
      const exported = nameOf(child(st, 'exported'));
      out.exports.push(
        exported === undefined
          ? { k: 'star', from }
          : { k: 'ns', name: exported, from },
      );
    } else if (st.type === 'ExportDefaultDeclaration') {
      const d = child(st, 'declaration');
      const named =
        d?.type === 'FunctionDeclaration' || d?.type === 'ClassDeclaration';
      exportLocal(
        'default',
        (named ? nameOf(child(d, 'id')) : undefined) ?? 'default',
      );
    } else if (st.type === 'ExportNamedDeclaration') {
      const source = child(st, 'source');
      const d = child(st, 'declaration');
      if (d) {
        const at = body.indexOf(st);
        const names =
          d.type === 'VariableDeclaration'
            ? items(d, 'declarations').flatMap((x) => patternNames(x['id']))
            : (namesAt.get(at) ?? []);
        for (const n of names) exportLocal(n, n);
      }
      for (const x of specifiers(st)) {
        const name = nameOf(child(x, 'exported')) ?? '';
        const local = nameOf(child(x, 'local')) ?? '';
        if (source)
          out.exports.push({
            k: 'from',
            name,
            from: stringValue(source),
            imported: local,
          });
        else if (isImport(local))
          out.exports.push({ k: 'import', name, local });
        else if (s.bindings.get(local)?.k === 'top') exportLocal(name, local);
      }
    }
  }
  const exportsOf = (names: string[]) => {
    const as = names.flatMap((n) => exportedAs.get(n) ?? []);
    return as.length ? ` export ${JSON.stringify(as)}` : '';
  };
  const leading = (from: number, to: number): Mark[] =>
    marks.filter((m) => m.start >= from && m.end <= to);
  const suffixOf = (lead: Mark[]) =>
    lead.length ? ` ${JSON.stringify(lead.map((m) => m.text))}` : '';

  const reg = (
    expression: unknown,
    at: number,
    locals: ReadonlySet<string>,
    lead: Mark[],
  ): TestReg | SuiteReg | undefined => {
    const call = standIn(expression);
    if (!isNode(call)) return undefined;
    const r = registration(call, s, at, options, (n) => locals.has(n));
    if (r === undefined) return undefined;
    const own = items(call, 'arguments').filter((a) => a !== r.callback);
    const args = empty();
    for (const a of r.rest) walk.walk(a, args);
    const base: RegBase = {
      conditions: r.conditions,
      head: `${w.written(r.callee, KEEP, false)}(${own.map((a) => w.written(a, KEEP, false)).join(',')})`,
      pure: lead.some((m) => m.text.includes('__PURE__')),
      mark: lead.some((m) => m.text.includes(ALWAYS_MARK)),
      refers: walk.refers(r.rest),
      args: args.refs,
      code: empty(),
      pos: reported(call),
    };
    const callback = standIn(r.callback) as Node;
    if (r.kind === 'test')
      return { ...base, kind: 'test', fn: walk.fn(callback, base.code) };
    const params = items(callback, 'params');
    for (const p of params) walk.walk(p, base.code);
    const block = child(callback, 'body');
    const list =
      block?.type === 'BlockStatement'
        ? items(block, 'body')
        : block
          ? [block]
          : [];
    const ids = list.flatMap(declares);
    const inner = new Set([
      ...locals,
      ...params.flatMap((p) => patternNames(p)),
      ...ids.map((id) => String(id['name'])),
    ]);
    return {
      ...base,
      kind: 'describe',
      at: at0(callback),
      params: params.length ? ` (${w.written(params, KEEP, false)})` : '',
      locals: ids.map((id) => ({ name: String(id['name']), at: at0(id) })),
      body: statements(
        list,
        at0(block),
        inner,
        block?.type !== 'BlockStatement',
      ),
    };
  };

  const statements = (
    list: Node[],
    from: number,
    locals: ReadonlySet<string>,
    expressionBody: boolean,
  ): Statement[] => {
    let prev = from;
    return list.map((st) => {
      const lead = leading(prev, at0(st));
      prev = end0(st);
      const code = empty();
      walk.walk(st, code);
      const e = expressionBody
        ? st
        : st.type === 'ExpressionStatement'
          ? st['expression']
          : undefined;
      const found =
        e === undefined
          ? undefined
          : reg(e, Number.POSITIVE_INFINITY, locals, lead);
      const text = hash(`${w.written(st, KEEP, false)}${suffixOf(lead)}`);
      return found ? { text, code, reg: found } : { text, code };
    });
  };

  const declaration = (
    d: Node,
    wrapper: Node | undefined,
    at: number,
    suffix: string,
  ) => {
    const shown = (node: Node) =>
      w.written(wrapper ? { ...wrapper, declaration: node } : node, KEEP, true);
    if (d.type === 'VariableDeclaration') {
      const kind = d['kind'];
      for (const x of items(d, 'declarations')) {
        const text = shown({ ...d, declarations: [x] });
        const id = standIn(x['id']);
        const init = standIn(x['init']);
        const code = empty();
        if (
          isNode(id) &&
          id.type === 'Identifier' &&
          (kind === 'const' || kind === 'let' || kind === 'var')
        ) {
          const name = String(id['name']);
          walk.walk(init, code, name);
          if (kind === 'const' && isNode(init))
            out.consts.push({ name, verdict: primitive(init, s, options) });
          out.items.push({
            t: 'decl',
            names: [name],
            text: hash(`${text}${exportsOf([name])}${suffix}`),
            verdict: isNode(init) ? total(init, s, at, options) : false,
            code,
          });
        } else {
          const names = patternNames(x['id']);
          walk.walk(x, code);
          out.items.push({
            t: 'decl',
            names,
            text: hash(`${text}${exportsOf(names)}${suffix}`),
            verdict: false,
            code,
          });
        }
      }
      return;
    }
    if (d.type === 'FunctionDeclaration') {
      const name = nameOf(child(d, 'id')) ?? 'default';
      const code = empty();
      const fn = walk.fn(d, code, name);
      out.items.push({
        t: 'func',
        name,
        text: hash(
          `${wrapper ? shown(d) : w.written(d, KEEP, false)}${exportsOf([name])}${suffix}`,
        ),
        fn,
        code,
      });
      return;
    }
    if (d.type === 'ClassDeclaration') {
      const name = nameOf(child(d, 'id')) ?? 'default';
      const code = empty();
      walk.klass(d, code, name);
      out.classes.push({
        name,
        assigned: s.assigned(name),
        decorated: isDecoratedClass(d),
      });
      out.items.push({
        t: 'class',
        name,
        text: hash(`${shown(d)}${exportsOf([name])}${suffix}`),
        verdict: classTotal(d, s, at, options),
        code,
      });
      return;
    }
    const names = namesAt.get(at) ?? [];
    const code = empty();
    walk.walk(d, code);
    const text = hash(`${shown(d)}${exportsOf(names)}${suffix}`);
    out.items.push(
      names.length
        ? { t: 'decl', names, text, verdict: false, code }
        : { t: 'stmt', text, code },
    );
  };

  const load = (spec: string) => {
    out.loads.push(spec);
  };
  let prev = 0;
  body.forEach((st, at) => {
    const lead = leading(prev, at0(st));
    prev = end0(st);
    const suffix = suffixOf(lead);
    const one = (node: Node) => hash(`${w.written(node, KEEP, true)}${suffix}`);
    const source = stringValue(child(st, 'source'));
    switch (st.type) {
      case 'ImportDeclaration': {
        load(source);
        for (const x of valueSpecifiers(st)) {
          const local = nameOf(child(x, 'local')) ?? '';
          const text = one({ ...st, specifiers: [x] });
          if (x.type === 'ImportNamespaceSpecifier')
            out.items.push({ t: 'importNs', local, from: source, text });
          else
            out.items.push({
              t: 'import',
              local,
              from: source,
              imported:
                x.type === 'ImportDefaultSpecifier'
                  ? 'default'
                  : (nameOf(child(x, 'imported')) ?? local),
              text,
            });
        }
        return;
      }
      case 'ExportAllDeclaration': {
        load(source);
        const exported = nameOf(child(st, 'exported'));
        out.items.push(
          exported === undefined
            ? { t: 'exportAll', from: source, text: one(st) }
            : { t: 'reexportNs', exported, from: source, text: one(st) },
        );
        return;
      }
      case 'ExportNamedDeclaration': {
        const d = child(st, 'declaration');
        if (d) return declaration(d, st, at, suffix);
        const from = child(st, 'source') ? source : undefined;
        if (from !== undefined) load(from);
        for (const x of specifiers(st)) {
          const exported = nameOf(child(x, 'exported')) ?? '';
          const local = nameOf(child(x, 'local')) ?? '';
          const text = one({ ...st, specifiers: [x] });
          if (from !== undefined)
            out.items.push({
              t: 'reexport',
              exported,
              from,
              imported: local,
              text,
            });
          else if (isImport(local))
            out.items.push({ t: 'reexportLocal', exported, local, text });
        }
        return;
      }
      case 'ExportDefaultDeclaration': {
        const d = child(st, 'declaration');
        if (d?.type === 'FunctionDeclaration' || d?.type === 'ClassDeclaration')
          return declaration(d, st, at, suffix);
        const code = empty();
        walk.walk(d, code, 'default');
        out.items.push({
          t: 'decl',
          names: ['default'],
          text: hash(
            `${w.written(st, KEEP, true)}${exportsOf(['default'])}${suffix}`,
          ),
          verdict: d ? total(d, s, at, options) : false,
          code,
        });
        return;
      }
      case 'VariableDeclaration':
      case 'FunctionDeclaration':
      case 'ClassDeclaration':
      case 'TSEnumDeclaration':
      case 'TSModuleDeclaration':
      case 'TSImportEqualsDeclaration':
        return declaration(st, undefined, at, suffix);
      case 'ExpressionStatement': {
        const code = empty();
        walk.walk(st, code);
        const found = reg(st['expression'], at, new Set(), lead);
        out.items.push(
          found
            ? { t: 'stmt', text: one(st), code, reg: found }
            : { t: 'stmt', text: one(st), code },
        );
        return;
      }
    }
    declaration(st, undefined, at, suffix);
  });
  out.globs = walk.globs.map((g) => ({ ...g, at: 0 }));
  return out;
}

/** Where a file's classes, functions and module-level bindings stand: what a position in it can be told by. */
export type Places = {
  /** Every class, with its statement's span; `top` for a class that is a statement of the module. */
  classes: { name: string; start: number; end: number; top: boolean }[];
  /** Every function's span. */
  fns: { start: number; end: number }[];
  /** Every module-level binding, imports included, by the start of its identifier. */
  decls: { name: string; at: number }[];
};

/** The places of a file, from its parse. */
export function places(parsed: Parsed): Places {
  const out: Places = { classes: [], fns: [], decls: [] };
  const tops = new Set<Node>();
  for (const st of items(parsed.program as unknown as Node, 'body')) {
    const d =
      st.type === 'ExportNamedDeclaration' ||
      st.type === 'ExportDefaultDeclaration'
        ? child(st, 'declaration')
        : st;
    if (d === undefined) continue;
    if (d.type === 'ClassDeclaration' || d.type === 'ClassExpression')
      tops.add(d);
    if (d.type === 'ImportDeclaration')
      for (const x of valueSpecifiers(d)) {
        const local = child(x, 'local');
        if (local)
          out.decls.push({ name: String(local['name']), at: at0(local) });
      }
    for (const id of declares(d))
      out.decls.push({ name: String(id['name']), at: at0(id) });
  }
  const stack: unknown[] = [parsed.program];
  while (stack.length > 0) {
    const x = stack.pop();
    if (Array.isArray(x)) {
      for (const v of x) stack.push(v);
      continue;
    }
    if (!isNode(x)) continue;
    if (x.type === 'ClassDeclaration' || x.type === 'ClassExpression')
      out.classes.push({
        name: nameOf(child(x, 'id')) ?? 'default',
        start: at0(x),
        end: end0(x),
        top: tops.has(x),
      });
    else if (FUNCTIONS.has(x.type))
      out.fns.push({ start: at0(x), end: end0(x) });
    for (const key in x)
      if (key !== 'type' && !POSITIONS.has(key)) {
        const v = (x as Record<string, unknown>)[key];
        if (typeof v === 'object' && v !== null) stack.push(v);
      }
  }
  const byStart = (a: { start: number }, b: { start: number }) =>
    a.start - b.start;
  out.classes.sort(byStart);
  out.fns.sort(byStart);
  out.decls.sort((a, b) => a.at - b.at);
  return out;
}
