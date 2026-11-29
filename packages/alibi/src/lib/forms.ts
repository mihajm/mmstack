import {
  decorated,
  isDecoratedClass,
  isNode,
  listed,
  standIn,
  type Node,
} from './normal';
import { declaredBy, type Scope } from './scope';

export type Atom =
  | { k: 'settled'; from: string }
  | { k: 'primitive'; from: string; name: string }
  | { k: 'class'; from: string; name: string };
export type Verdict = false | Atom[];
export type Options = {
  known: ReadonlySet<string>;
  runnerGlobals: boolean;
  /** Class fields are defined, not assigned (`useDefineForClassFields`); absent means true. */
  defineFields?: boolean;
};

const ENGINE_GLOBALS = [
  'undefined',
  'NaN',
  'Infinity',
  'globalThis',
  'Object',
  'Function',
  'Array',
  'Number',
  'String',
  'Boolean',
  'Symbol',
  'BigInt',
  'Math',
  'JSON',
  'Reflect',
  'Proxy',
  'Promise',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'WeakRef',
  'Date',
  'RegExp',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'EvalError',
  'URIError',
  'AggregateError',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'console',
];

const RUNNER_GLOBALS = [
  'test',
  'it',
  'describe',
  'expect',
  'vi',
  'beforeAll',
  'afterAll',
  'beforeEach',
  'afterEach',
];

export function knownGlobals(runnerGlobals: boolean): ReadonlySet<string> {
  return new Set(
    runnerGlobals ? [...ENGINE_GLOBALS, ...RUNNER_GLOBALS] : ENGINE_GLOBALS,
  );
}

const BINARY = new Set([
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
  '&',
  '|',
  '^',
  '<<',
  '>>',
  '>>>',
  '<',
  '>',
  '<=',
  '>=',
  '==',
  '!=',
  '===',
  '!==',
]);
const NUMERIC_UNARY = new Set(['-', '+', '!', '~']);
const UNARY = new Set([...NUMERIC_UNARY, 'typeof', 'void']);
const LOGICAL = new Set(['&&', '||', '??']);
const EMPTY_COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet']);
const PRIMITIVE_GLOBALS = new Set(['undefined', 'NaN', 'Infinity']);

/** Every part holds: false if one is false, else all their atoms. */
function all(verdicts: Iterable<Verdict>): Verdict {
  const atoms = new Map<string, Atom>();
  for (const v of verdicts) {
    if (v === false) return false;
    for (const atom of v) atoms.set(JSON.stringify(atom), atom);
  }
  return [...atoms.values()];
}

function* lazy(...parts: Array<() => Verdict>): Generator<Verdict> {
  for (const part of parts) {
    const v = part();
    yield v;
    if (v === false) return;
  }
}

const list = (node: Node, key: string): unknown[] => {
  const value = node[key];
  return Array.isArray(value) ? listed(node, key, value) : [];
};

const isPrimitiveLiteral = (n: Node) =>
  n.type === 'Literal' &&
  n['bigint'] === undefined &&
  n['regex'] === undefined &&
  (n['value'] === null ||
    ['number', 'string', 'boolean'].includes(typeof n['value']));

/** A namespace that holds no value is not emitted, so its name may not be there. */
const namespaced = (s: Scope, name: string) =>
  declaredBy(s, name).some((n) => n.type === 'TSModuleDeclaration');

function name(id: Node, s: Scope, at: number, o: Options): Verdict {
  const r = s.resolve(id);
  if (r === undefined || r === 'local') return false;
  if (r.k === 'global') return o.known.has(r.name) ? [] : false;
  if (r.k === 'import') return [{ k: 'settled', from: r.from }];
  if (r.kind === 'function') return [];
  return r.at < at && !namespaced(s, r.name) ? [] : false;
}

export function total(e: object, s: Scope, at: number, o: Options): Verdict {
  const n = standIn(e);
  if (!isNode(n)) return false;
  const t = (x: unknown) => () => total(x as object, s, at, o);
  const p = (x: unknown) => () => primitive(x as object, s, o);
  switch (n.type) {
    case 'Literal':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return [];
    case 'TemplateLiteral':
      return all(lazy(...list(n, 'expressions').flatMap((x) => [t(x), p(x)])));
    case 'ObjectExpression':
      return all(
        lazy(
          ...list(n, 'properties').map((prop) => () => {
            if (!isNode(prop) || prop.type !== 'Property') return false;
            if (prop['computed'] === true) return false;
            return total(prop['value'] as object, s, at, o);
          }),
        ),
      );
    case 'ArrayExpression':
      return all(
        lazy(
          ...list(n, 'elements').map((el) => () => {
            if (el === null) return [];
            if (!isNode(el) || el.type === 'SpreadElement') return false;
            return total(el, s, at, o);
          }),
        ),
      );
    case 'ConditionalExpression':
      return all(lazy(t(n['test']), t(n['consequent']), t(n['alternate'])));
    case 'LogicalExpression':
      if (!LOGICAL.has(String(n['operator']))) return false;
      return all(lazy(t(n['left']), t(n['right'])));
    case 'BinaryExpression':
      if (!BINARY.has(String(n['operator']))) return false;
      return all(lazy(t(n['left']), t(n['right']), p(n)));
    case 'UnaryExpression': {
      const op = String(n['operator']);
      if (NUMERIC_UNARY.has(op))
        return all(lazy(t(n['argument']), p(n['argument'])));
      if (op === 'typeof' || op === 'void')
        return total(n['argument'] as object, s, at, o);
      return false;
    }
    case 'Identifier':
      return name(n, s, at, o);
    case 'MemberExpression': {
      const object = standIn(n['object']);
      if (n['computed'] === true || n['optional'] === true || !isNode(object))
        return false;
      if (object.type !== 'Identifier') return false;
      const r = s.resolve(object);
      return typeof r === 'object' && r.k === 'import' && r.imported === '*'
        ? [{ k: 'settled', from: r.from }]
        : false;
    }
    case 'CallExpression': {
      if (n['optional'] === true || !global(n['callee'], s, o, 'Symbol'))
        return false;
      const args = list(n, 'arguments');
      const [arg] = args;
      if (args.length === 0) return [];
      if (args.length > 1 || !isNode(arg) || arg.type === 'SpreadElement')
        return false;
      return all(lazy(t(arg), p(arg)));
    }
    case 'NewExpression': {
      const callee = standIn(n['callee']);
      const named =
        isNode(callee) && callee.type === 'Identifier'
          ? String(callee['name'])
          : '';
      if (!EMPTY_COLLECTIONS.has(named) || !global(callee, s, o, named))
        return false;
      return list(n, 'arguments').length === 0 ? [] : false;
    }
  }
  return false;
}

function global(callee: unknown, s: Scope, o: Options, expected: string) {
  const c = standIn(callee);
  if (!isNode(c) || c.type !== 'Identifier') return false;
  const r = s.resolve(c);
  return (
    typeof r === 'object' &&
    r.k === 'global' &&
    r.name === expected &&
    o.known.has(expected)
  );
}

/** With no `const` open a node's verdict depends on the node alone, and `total` asks it at every link of a chain. */
const primitives = new WeakMap<
  Scope,
  { o: Options; known: WeakMap<object, Verdict> }
>();

function prim(e: unknown, s: Scope, o: Options, open: Set<string>): Verdict {
  const n = standIn(e);
  if (!isNode(n)) return false;
  if (open.size === 0) {
    const memo = primitives.get(s);
    const known = memo?.o === o ? memo.known.get(n) : undefined;
    if (known !== undefined) return known;
  }
  const p = (x: unknown) => () => prim(x, s, o, open);
  switch (n.type) {
    case 'Literal':
      return isPrimitiveLiteral(n) ? [] : false;
    case 'TemplateLiteral':
      return all(lazy(...list(n, 'expressions').map(p)));
    case 'BinaryExpression':
      if (!BINARY.has(String(n['operator']))) return false;
      return all(lazy(p(n['left']), p(n['right'])));
    case 'UnaryExpression':
      if (!UNARY.has(String(n['operator']))) return false;
      return prim(n['argument'], s, o, open);
    case 'ConditionalExpression':
      return all(lazy(p(n['test']), p(n['consequent']), p(n['alternate'])));
    case 'LogicalExpression':
      if (!LOGICAL.has(String(n['operator']))) return false;
      return all(lazy(p(n['left']), p(n['right'])));
    case 'Identifier': {
      const r = s.resolve(n);
      if (r === undefined || r === 'local') return false;
      if (r.k === 'global')
        return PRIMITIVE_GLOBALS.has(r.name) && o.known.has(r.name)
          ? []
          : false;
      if (r.k === 'import')
        return r.imported === 'default' || r.imported === '*'
          ? false
          : [{ k: 'primitive', from: r.from, name: r.imported }];
      if (r.kind !== 'const' || open.has(r.name)) return false;
      const [declarator, ...more] = declaredBy(s, r.name);
      const id = declarator ? standIn(declarator['id']) : undefined;
      if (more.length > 0 || declarator?.type !== 'VariableDeclarator')
        return false;
      if (!isNode(id) || id.type !== 'Identifier') return false;
      open.add(r.name);
      const verdict = prim(declarator['init'], s, o, open);
      open.delete(r.name);
      return verdict;
    }
  }
  return false;
}

export function primitive(e: object, s: Scope, o: Options): Verdict {
  let memo = primitives.get(s);
  if (memo === undefined || memo.o !== o) {
    memo = { o, known: new WeakMap() };
    primitives.set(s, memo);
  }
  const n = standIn(e);
  const known = isNode(n) ? memo.known.get(n) : undefined;
  if (known !== undefined) return known;
  const verdict = prim(e, s, o, new Set());
  if (isNode(n)) memo.known.set(n, verdict);
  return verdict;
}

export function plain(
  e: object,
  s: Scope,
  at: number,
  o: Options,
  locals: (name: string) => boolean,
): Verdict {
  const n = standIn(e);
  if (!isNode(n)) return false;
  const q = (x: unknown) => () =>
    isNode(x) ? plain(x, s, at, o, locals) : (false as Verdict);
  switch (n.type) {
    case 'ObjectExpression':
      return all(
        lazy(
          ...list(n, 'properties').map((prop) => () => {
            if (!isNode(prop) || prop.type !== 'Property') return false;
            if (prop['computed'] === true || prop['method'] === true)
              return false;
            if (prop['kind'] !== 'init') return false;
            return q(prop['value'])();
          }),
        ),
      );
    case 'ArrayExpression':
      return all(
        lazy(
          ...list(n, 'elements').map((el) => () => {
            if (el === null) return [];
            if (!isNode(el) || el.type === 'SpreadElement') return false;
            return q(el)();
          }),
        ),
      );
    case 'Identifier':
      if (locals(String(n['name']))) return false;
  }
  return all(
    lazy(
      () => total(n, s, at, o),
      () => primitive(n, s, o),
    ),
  );
}

const classMembers = (c: Node): Node[] => {
  const body = standIn(c['body']);
  return isNode(body) ? list(body, 'body').filter(isNode) : [];
};

/** Static names an assignment to a class sets through the engine's own accessors or read-only properties. */
const ASSIGNED_STATIC_REFUSED = new Set([
  'name',
  'length',
  'caller',
  'arguments',
  'prototype',
  '__proto__',
]);

const keyName = (member: Node): string | undefined => {
  const key = member['key'];
  if (member['computed'] === true || !isNode(key)) return undefined;
  if (key.type === 'Identifier') return String(key['name']);
  if (key.type === 'Literal' && typeof key['value'] !== 'object')
    return String(key['value']);
  return undefined;
};

/** A static field the compiler emits as an assignment `C.x = v`, which can run a setter or throw. */
function assignedStaticRefused(n: Node, members: Node[], m: Node): boolean {
  if (isNode(n['superClass'])) return true;
  const name = keyName(m);
  if (name === undefined) return false;
  if (ASSIGNED_STATIC_REFUSED.has(name)) return true;
  return members.some(
    (other) =>
      other.type === 'MethodDefinition' &&
      other['static'] === true &&
      (other['kind'] === 'get' || other['kind'] === 'set') &&
      keyName(other) === name,
  );
}

export function classTotal(
  c: object,
  s: Scope,
  at: number,
  o: Options,
): Verdict {
  const n = standIn(c);
  if (!isNode(n) || n.type !== 'ClassDeclaration' || isDecoratedClass(n))
    return false;
  const everyMember = classMembers(n);
  const members = all(
    lazy(
      ...everyMember.map((m) => () => {
        if (m.type === 'StaticBlock' || m['computed'] === true || decorated(m))
          return false;
        // The installed node has no `accessor` syntax: the module does not load.
        if (m.type === 'AccessorProperty') return false;
        const fn = standIn(m['value']);
        if (
          isNode(fn) &&
          list(fn, 'params').some(
            (x) => decorated(x) || (isNode(x) && decorated(x['parameter'])),
          )
        )
          return false;
        const field =
          m.type === 'PropertyDefinition' || m.type === 'AccessorProperty';
        if (!field || m['static'] !== true || m['value'] === null) return [];
        if (
          o.defineFields === false &&
          assignedStaticRefused(n, everyMember, m)
        )
          return false;
        return total(m['value'] as object, s, at, o);
      }),
    ),
  );
  if (members === false) return false;
  return all([members, base(n['superClass'], s, at)]);
}

/** What a class extends, certain to hold a class. */
function base(superClass: unknown, s: Scope, at: number): Verdict {
  if (superClass === null || superClass === undefined) return [];
  const b = standIn(superClass);
  if (!isNode(b) || b.type !== 'Identifier') return false;
  const r = s.resolve(b);
  if (typeof r !== 'object' || r.k === 'global') return false;
  if (r.k === 'import')
    return r.imported === 'default' || r.imported === '*'
      ? false
      : [
          { k: 'settled', from: r.from },
          { k: 'class', from: r.from, name: r.imported },
        ];
  if (r.kind !== 'class' || r.at >= at || s.assigned(r.name)) return false;
  const declarations = declaredBy(s, r.name);
  return declarations.length === 1 &&
    declarations.every(
      (d) => d.type === 'ClassDeclaration' && !isDecoratedClass(d),
    )
    ? []
    : false;
}
