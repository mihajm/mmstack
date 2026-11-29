import { plain, type Atom, type Options } from './forms';
import {
  isNode,
  listed,
  POSITIONS,
  standIn,
  TYPE_WRAPPERS,
  type Node,
} from './normal';
import type { Parsed } from './parse';
import { declaredBy, type Scope } from './scope';

export type Registration = {
  kind: 'test' | 'describe';
  callee: object;
  callback: object;
  rest: object[];
  conditions: Atom[];
};

export type Examined = Registration | { refused: string } | undefined;

const ROOTS: Record<string, 'test' | 'describe'> = {
  it: 'test',
  test: 'test',
  describe: 'describe',
};
const SPELLED_LIKE_A_ROOT = new Set(['it', 'test', 'describe', 'suite']);
const CHAIN: Record<'test' | 'describe', ReadonlySet<string>> = {
  test: new Set(['only', 'skip', 'todo', 'fails', 'concurrent']),
  describe: new Set(['only', 'skip', 'todo', 'concurrent', 'shuffle']),
};
const CALLED_CHAIN = new Set(['each', 'for', 'skipIf', 'runIf']);
/** What `each(...)` and `for(...)` return carries no member. */
const TABLES = new Set(['each', 'for']);

const list = (node: Node, key: string): unknown[] => {
  const value = node[key];
  return Array.isArray(value) ? listed(node, key, value) : [];
};

const isFunction = (value: unknown) => {
  const n = standIn(value);
  return (
    isNode(n) &&
    (n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression')
  );
};

const isNumberLiteral = (value: unknown) => {
  const n = standIn(value);
  return isNode(n) && n.type === 'Literal' && typeof n['value'] === 'number';
};

function rootOf(
  id: Node,
  s: Scope,
  o: Options,
): 'test' | 'describe' | undefined {
  const r = s.resolve(id);
  if (typeof r !== 'object') return undefined;
  if (r.k === 'import')
    return r.from === 'vitest' ? ROOTS[r.imported] : undefined;
  if (r.k === 'global') return o.runnerGlobals ? ROOTS[r.name] : undefined;
  return undefined;
}

type Step = { member: string | undefined } | { call: Node };

/** `registration`, with the reason when a call from a root is refused; `undefined` for a call from no root. */
export function examine(
  call: object,
  s: Scope,
  at: number,
  o: Options,
  locals: (name: string) => boolean,
): Examined {
  const c = standIn(call);
  if (!isNode(c) || c.type !== 'CallExpression') return undefined;
  const steps: Step[] = [];
  let x = standIn(c['callee']);
  while (isNode(x)) {
    if (x.type === 'MemberExpression') {
      const property = x['property'];
      const plainMember =
        x['computed'] !== true &&
        x['optional'] !== true &&
        isNode(property) &&
        property.type === 'Identifier';
      steps.unshift({
        member: plainMember ? String(property['name']) : undefined,
      });
      x = standIn(x['object']);
    } else if (x.type === 'CallExpression') {
      steps.unshift({ call: x });
      x = standIn(x['callee']);
    } else break;
  }
  if (!isNode(x) || x.type !== 'Identifier') return undefined;
  const spelled = String(x['name']);
  const kind = locals(spelled) ? undefined : rootOf(x, s, o);
  if (kind === undefined)
    return SPELLED_LIKE_A_ROOT.has(spelled)
      ? { refused: 'no root by binding' }
      : undefined;
  if (c['optional'] === true) return { refused: 'optional call' };
  const chainArgs: unknown[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step === undefined) break;
    if (!('member' in step))
      return { refused: 'chain: a call after no calling member' };
    if (step.member === undefined)
      return { refused: 'chain: a computed, optional or private member' };
    const next = steps[i + 1];
    if (CALLED_CHAIN.has(step.member)) {
      if (next === undefined || !('call' in next))
        return { refused: `chain: ${step.member} not called` };
      if (next.call['optional'] === true) return { refused: 'optional call' };
      chainArgs.push(...list(next.call, 'arguments'));
      i++;
      if (TABLES.has(step.member) && i + 1 < steps.length)
        return { refused: `chain: a member after ${step.member}` };
    } else if (!CHAIN[kind].has(step.member))
      return { refused: `chain: ${step.member}` };
    else if (next !== undefined && 'call' in next)
      return { refused: `chain: ${step.member} called` };
  }
  const args = list(c, 'arguments');
  if (
    [...args, ...chainArgs].some((a) => isNode(a) && a.type === 'SpreadElement')
  )
    return { refused: 'spread argument' };
  const functions = args.filter(isFunction);
  const last = args.length - 1;
  const place = isFunction(args[last])
    ? last
    : isNumberLiteral(args[last]) && isFunction(args[last - 1])
      ? last - 1
      : -1;
  // vitest takes a function in the first place as the name.
  if (functions.length !== 1 || place < 1)
    return { refused: 'arguments: not one function in its place' };
  const callback = args[place] as object;
  const rest = [...chainArgs, ...args.filter((_, i) => i !== place)]
    .filter(isNode)
    .sort((a, b) => Number(a['start']) - Number(b['start']));
  const conditions = new Map<string, Atom>();
  for (const r of rest) {
    const verdict = plain(r, s, at, o, locals);
    if (verdict === false) return { refused: 'an argument that is not plain' };
    for (const atom of verdict) conditions.set(JSON.stringify(atom), atom);
  }
  return {
    kind,
    callee: c['callee'] as object,
    callback,
    rest,
    conditions: [...conditions.values()],
  };
}

export function registration(
  call: object,
  s: Scope,
  at: number,
  o: Options,
  locals: (name: string) => boolean,
): Registration | undefined {
  const r = examine(call, s, at, o, locals);
  return r === undefined || 'refused' in r ? undefined : r;
}

type Visit = (
  node: Node,
  parent: Node | undefined,
  grand: Node | undefined,
) => void;

function each(value: unknown, visit: Visit, parent?: Node, grand?: Node) {
  if (Array.isArray(value)) {
    for (const item of value)
      if (typeof item === 'object' && item !== null)
        each(item, visit, parent, grand);
    return;
  }
  if (!isNode(value)) return;
  visit(value, parent, grand);
  for (const key in value) {
    const field = value[key];
    if (typeof field === 'object' && field !== null && !POSITIONS.has(key))
      each(field, visit, value, parent);
  }
}

const MOCKERS = new Set(['mock', 'doMock']);
const MOCK_HOLDERS = new Set(['vi', 'vitest']);
/** The members of `vi` read only where they are called: the ones that go through the mocker, and `stubGlobal`. */
const THROUGH_THE_MOCKER = new Set([
  'stubGlobal',
  'mock',
  'doMock',
  'unmock',
  'doUnmock',
  'importActual',
  'importMock',
]);
const LOADERS = new Set(['importActual', 'importMock']);
/** The names under which the global object, `import.meta` or a value handed over can hold the mocker. */
const HELD = new Set(['vi', 'vitest', '__vitest_index__', '__vitest_mocker__']);
const GLOBAL_OBJECTS = new Set([
  'globalThis',
  'global',
  'self',
  'window',
  'frames',
  'parent',
  'top',
]);
const CODE_FROM_TEXT = new Set(['eval', 'Function']);

const literalText = (value: unknown): string | undefined => {
  const n = standIn(value);
  if (!isNode(n)) return undefined;
  if (n.type === 'Literal' && typeof n['value'] === 'string') return n['value'];
  if (n.type === 'TemplateLiteral' && list(n, 'expressions').length === 0) {
    const [quasi] = list(n, 'quasis');
    const cooked = isNode(quasi)
      ? (quasi['value'] as { cooked?: unknown }).cooked
      : undefined;
    return typeof cooked === 'string' ? cooked : undefined;
  }
  return undefined;
};

const VITEST = 'vitest';

/** The name a member or a pattern key reads, when the text spells it. */
function spelled(node: Node, key: string): string | undefined {
  const part = node[key];
  if (node['computed'] === true) return literalText(part);
  return isNode(part) && part.type === 'Identifier'
    ? String(part['name'])
    : literalText(part);
}

/** A way to the vitest module the holder walk does not follow: a dynamic `import`, `require`, a re-export. */
function loadsVitest(node: Node): boolean {
  switch (node.type) {
    case 'ImportExpression':
      return literalText(node['source']) === VITEST;
    case 'CallExpression': {
      const callee = standIn(node['callee']);
      return (
        isNode(callee) &&
        callee.type === 'Identifier' &&
        callee['name'] === 'require' &&
        literalText(list(node, 'arguments')[0]) === VITEST
      );
    }
    case 'TSImportEqualsDeclaration': {
      const reference = node['moduleReference'];
      return (
        isNode(reference) &&
        reference.type === 'TSExternalModuleReference' &&
        literalText(reference['expression']) === VITEST
      );
    }
    case 'ExportNamedDeclaration':
    case 'ExportAllDeclaration':
      return literalText(node['source']) === VITEST;
  }
  return false;
}

/** A read of a name the mocker can be held under, off some value: a member or a key of a pattern. */
function readsAHeldName(node: Node, holders: Set<Node>): boolean {
  if (node.type === 'MemberExpression') {
    if (holders.has(node)) return false;
    const name = spelled(node, 'property');
    return name !== undefined && HELD.has(name);
  }
  if (node.type === 'ObjectPattern')
    return list(node, 'properties').some((p) => {
      if (!isNode(p) || p.type !== 'Property') return false;
      const name = spelled(p, 'key');
      return name !== undefined && HELD.has(name);
    });
  return false;
}

/** The node types `loadsVitest` and `readsAHeldName` can say yes to, and the `constructor` members `constructorLeaks` looks at. */
const MOCKER_WAYS = new Set([
  'ImportExpression',
  'CallExpression',
  'TSImportEqualsDeclaration',
  'ExportNamedDeclaration',
  'ExportAllDeclaration',
  'MemberExpression',
  'ObjectPattern',
]);

const SEEN_THROUGH = new Set([...TYPE_WRAPPERS, 'ChainExpression']);
/** The nodes through which a value goes on to where it is used. */
const CARRIERS = new Set([
  ...SEEN_THROUGH,
  'MemberExpression',
  'LogicalExpression',
  'ConditionalExpression',
  'SequenceExpression',
  'AwaitExpression',
  'AssignmentExpression',
  'CallExpression',
  'NewExpression',
]);
/** Builtins that take the global object and read or write no name but the one they are given. */
const SINKS: Record<
  string,
  Record<string, 'key' | 'keyReturnsTarget' | 'returnsTarget'>
> = {
  Object: {
    defineProperty: 'keyReturnsTarget',
    getOwnPropertyDescriptor: 'key',
    hasOwn: 'key',
    assign: 'returnsTarget',
  },
  Reflect: {
    defineProperty: 'key',
    getOwnPropertyDescriptor: 'key',
    has: 'key',
  },
};
const COMPARISONS = new Set(['==', '!=', '===', '!==']);
const TESTED = new Set([
  'IfStatement',
  'WhileStatement',
  'DoWhileStatement',
  'ForStatement',
  'ConditionalExpression',
]);

type Uses = {
  s: Scope;
  up: Map<Node, Node | undefined>;
  holders: Set<Node>;
  refs: Array<[Node, Node | undefined]>;
  exported: Set<string>;
};

const NAMED_GLOBAL_OBJECTS = new Set([
  'globalThis',
  'global',
  'self',
  'window',
]);

/** `globalThis.vi`, `const { vi } = globalThis` and the like: a name the mocker is held under, written as a member of the global object. */
function heldOffTheGlobalObject(
  s: Scope,
  node: Node,
  parent: Node | undefined,
): boolean {
  if (node.type === 'ObjectPattern') {
    const source =
      parent?.type === 'VariableDeclarator' && parent['id'] === node
        ? parent['init']
        : (parent?.type === 'AssignmentPattern' ||
              parent?.type === 'AssignmentExpression') &&
            parent['left'] === node
          ? parent['right']
          : undefined;
    return readsAHeldName(node, new Set()) && namesTheGlobalObject(s, source);
  }
  if (node.type !== 'MemberExpression') return false;
  const name = spelled(node, 'property');
  return (
    name !== undefined &&
    HELD.has(name) &&
    namesTheGlobalObject(s, node['object'])
  );
}

function namesTheGlobalObject(s: Scope, value: unknown): boolean {
  const n = standIn(value);
  if (!isNode(n)) return false;
  if (n.type === 'MemberExpression')
    return (
      NAMED_GLOBAL_OBJECTS.has(spelled(n, 'property') ?? '') &&
      namesTheGlobalObject(s, n['object'])
    );
  if (n.type !== 'Identifier') return false;
  const r = s.resolve(n);
  return (
    typeof r === 'object' &&
    r.k === 'global' &&
    NAMED_GLOBAL_OBJECTS.has(r.name)
  );
}

/** The local names an export statement exports. */
function exportedNames(node: Node): string[] {
  if (node.type === 'ExportDefaultDeclaration') {
    const d = standIn(node['declaration']);
    return isNode(d) && d.type === 'Identifier' ? [String(d['name'])] : [];
  }
  if (node.type !== 'ExportNamedDeclaration' || isNode(node['source']))
    return [];
  const d = node['declaration'];
  if (isNode(d) && d.type === 'VariableDeclaration')
    return list(d, 'declarations').flatMap((x) => {
      const id = isNode(x) ? x['id'] : undefined;
      return isNode(id) && id.type === 'Identifier' ? [String(id['name'])] : [];
    });
  return list(node, 'specifiers').flatMap((x) => {
    const local = isNode(x) ? x['local'] : undefined;
    return isNode(local) ? [spelledName(local)] : [];
  });
}

const spelledName = (n: Node): string =>
  n.type === 'Identifier' ? String(n['name']) : String(n['value']);

/** What uses the value of `node`, past type wrappers and an optional chain. */
function user(
  node: Node,
  from: Node | undefined,
  up: Map<Node, Node | undefined>,
): [Node, Node | undefined] {
  let at = node;
  let parent = from;
  while (parent !== undefined && SEEN_THROUGH.has(parent.type)) {
    at = parent;
    parent = up.get(at);
  }
  return [at, parent];
}

const typeofOf = (parent: Node | undefined): boolean =>
  parent?.type === 'UnaryExpression' && parent['operator'] === 'typeof';

/** `import.meta` holds vitest's namespace under `vitest` in a spec file: any use but a member of another name can read it. */
function metaLeaks(
  node: Node,
  from: Node | undefined,
  up: Map<Node, Node | undefined>,
): boolean {
  const [at, parent] = user(node, from, up);
  if (typeofOf(parent)) return false;
  if (parent?.type !== 'MemberExpression' || parent['object'] !== at)
    return true;
  const name = spelled(parent, 'property');
  return name === undefined || HELD.has(name);
}

/** A pattern that reads only names it spells, none of them one the mocker is held under. */
const readsSpelledNames = (pattern: unknown): boolean => {
  const p = standIn(pattern);
  if (!isNode(p) || p.type !== 'ObjectPattern') return false;
  return list(p, 'properties').every((x) => {
    if (!isNode(x) || x.type !== 'Property') return false;
    const name = spelled(x, 'key');
    return name !== undefined && !HELD.has(name);
  });
};

const resolvesGlobal = (s: Scope, value: unknown, name: string): boolean => {
  const n = standIn(value);
  if (!isNode(n) || n.type !== 'Identifier') return false;
  const r = s.resolve(n);
  return typeof r === 'object' && r.k === 'global' && r.name === name;
};

/** A key that is a symbol: `Symbol(...)`, `Symbol.for(...)`, a member of `Symbol`, or a const of this file bound to one. */
function symbolic(s: Scope, value: unknown, seen = new Set<string>()): boolean {
  const n = standIn(value);
  if (!isNode(n)) return false;
  if (n.type === 'CallExpression') {
    const callee = standIn(n['callee']);
    return (
      resolvesGlobal(s, callee, 'Symbol') ||
      (isNode(callee) &&
        callee.type === 'MemberExpression' &&
        spelled(callee, 'property') === 'for' &&
        resolvesGlobal(s, callee['object'], 'Symbol'))
    );
  }
  if (n.type === 'MemberExpression')
    return n['computed'] !== true && resolvesGlobal(s, n['object'], 'Symbol');
  if (n.type !== 'Identifier') return false;
  const r = s.resolve(n);
  if (typeof r !== 'object' || r.k !== 'top' || r.kind !== 'const')
    return false;
  if (seen.has(r.name)) return false;
  seen.add(r.name);
  const declarators = declaredBy(s, r.name);
  return (
    declarators.length === 1 &&
    declarators.every(
      (d) =>
        d.type === 'VariableDeclarator' &&
        isNode(d['id']) &&
        d['id'].type === 'Identifier' &&
        symbolic(s, d['init'], seen),
    )
  );
}

/** Globals the reading of the global object relies on: replacing one could hand it to code of the project. */
const RELIED_ON = new Set(['Object', 'Reflect', ...CODE_FROM_TEXT]);

/** A key that names nothing the mocker is held under and no global the reading relies on. */
const harmlessName = (name: string): boolean =>
  !HELD.has(name) && !RELIED_ON.has(name);

const harmlessKey = (s: Scope, value: unknown): boolean => {
  const name = literalText(value);
  return name !== undefined ? harmlessName(name) : symbolic(s, value);
};

/** Sources of `Object.assign` onto the global object: object literals whose keys are all harmless. */
const harmlessSources = (s: Scope, args: unknown[]): boolean =>
  args.every((a) => {
    const n = standIn(a);
    return (
      isNode(n) &&
      n.type === 'ObjectExpression' &&
      list(n, 'properties').every(
        (x) =>
          isNode(x) &&
          x.type === 'Property' &&
          (x['computed'] === true
            ? harmlessKey(s, x['key'])
            : harmlessName(spelled(x, 'key') ?? 'vi')),
      )
    );
  });

/** `expect.any(X)`: it keeps `X` to compare against and hands it to nothing. */
function expectAny(s: Scope, callee: unknown): boolean {
  const n = standIn(callee);
  if (
    !isNode(n) ||
    n.type !== 'MemberExpression' ||
    spelled(n, 'property') !== 'any'
  )
    return false;
  const object = standIn(n['object']);
  if (!isNode(object) || object.type !== 'Identifier') return false;
  const r = s.resolve(object);
  return (
    typeof r === 'object' &&
    ((r.k === 'global' && r.name === 'expect') ||
      (r.k === 'import' && r.from === VITEST && r.imported === 'expect'))
  );
}

/**
 * A `constructor` member: from any function it reaches `Function`, which runs text. It leaks when it is
 * called, called through `call`, `apply` or `bind`, or used as a value.
 */
function constructorLeaks(
  node: Node,
  from: Node | undefined,
  up: Map<Node, Node | undefined>,
): boolean {
  if (
    node.type !== 'MemberExpression' ||
    spelled(node, 'property') !== 'constructor'
  )
    return false;
  const [at, parent] = user(node, from, up);
  return functionUseLeaks(at, parent, up);
}

const CALLING = new Set(['call', 'apply', 'bind']);

/** A use of `Function` itself: what reads it but does not call it, hand it on or replace it. */
function functionUseLeaks(
  at: Node,
  parent: Node | undefined,
  up: Map<Node, Node | undefined>,
): boolean {
  if (typeofOf(parent)) return false;
  if (
    parent?.type === 'BinaryExpression' &&
    (COMPARISONS.has(String(parent['operator'])) ||
      (parent['operator'] === 'instanceof' && parent['right'] === at))
  )
    return false;
  if (parent?.type !== 'MemberExpression' || parent['object'] !== at)
    return true;
  const name = spelled(parent, 'property');
  return (
    name === undefined ||
    CALLING.has(name) ||
    name === 'constructor' ||
    written(parent, up)
  );
}

const written = (member: Node, up: Map<Node, Node | undefined>): boolean => {
  const [at, over] = user(member, up.get(member), up);
  return (
    (over?.type === 'AssignmentExpression' && over['left'] === at) ||
    over?.type === 'UpdateExpression' ||
    (over?.type === 'UnaryExpression' && over['operator'] === 'delete')
  );
};

/** `eval`, `Function`, `Object`, `Reflect`: text run as code, and the builtins the global object may be handed to, which a write could replace. */
function builtinLeaks(
  node: Node,
  from: Node | undefined,
  name: string,
  u: Uses,
): boolean {
  const [at, parent] = user(node, from, u.up);
  if (typeofOf(parent)) return false;
  if (name === 'eval') return true;
  const called =
    (parent?.type === 'CallExpression' || parent?.type === 'NewExpression') &&
    parent['callee'] === at;
  if (called) return name === 'Function';
  if (parent?.type === 'CallExpression' && expectAny(u.s, parent['callee']))
    return false;
  if (name === 'Function') return functionUseLeaks(at, parent, u.up);
  if (
    parent?.type === 'BinaryExpression' &&
    (COMPARISONS.has(String(parent['operator'])) ||
      (parent['operator'] === 'instanceof' && parent['right'] === at))
  )
    return false;
  if (parent?.type === 'VariableDeclarator' && parent['init'] === at)
    return !readsSpelledNames(parent['id']);
  if (parent?.type !== 'MemberExpression' || parent['object'] !== at)
    return true;
  return written(parent, u.up);
}

/**
 * The global object holds the mocker under the names of `HELD`. It is followed through the names bound to
 * it in the file; any use that could read some other name of it, or hand it to code of the project, leaks.
 */
function globalObjectLeaks(
  roots: Array<[Node, Node | undefined]>,
  u: Uses,
): boolean {
  const aliases = new Set<unknown>();
  const todo: Array<[Node, Node | undefined]> = [...roots];
  let leaks = false;
  const keyOf = (id: Node): unknown => {
    const r = u.s.resolve(id);
    if (typeof r === 'object' && r.k === 'top') return `top:${r.name}`;
    if (r === 'local') return u.s.local(id) ?? `lean:${String(id['name'])}`;
    return undefined;
  };
  const bind = (id: Node, declared: boolean): void => {
    const name = String(id['name']);
    if (u.exported.has(name)) {
      leaks = true;
      return;
    }
    const keys = declared
      ? [id, `top:${name}`, `lean:${name}`]
      : [keyOf(id), `lean:${name}`];
    if (keys[0] === undefined) {
      leaks = true;
      return;
    }
    let fresh = false;
    for (const k of keys)
      if (!aliases.has(k)) {
        aliases.add(k);
        fresh = true;
      }
    if (fresh)
      for (const [ref, parent] of u.refs)
        if (ref !== id && aliases.has(keyOf(ref))) todo.push([ref, parent]);
  };
  const isTheGlobalObject = (value: unknown): boolean => {
    const n = standIn(value);
    if (!isNode(n)) return false;
    if (n.type === 'MemberExpression')
      return (
        GLOBAL_OBJECTS.has(spelled(n, 'property') ?? '') &&
        isTheGlobalObject(n['object'])
      );
    if (n.type !== 'Identifier') return false;
    const r = u.s.resolve(n);
    return typeof r === 'object' && r.k === 'global'
      ? GLOBAL_OBJECTS.has(r.name)
      : aliases.has(keyOf(n));
  };
  const sink = (call: Node, at: Node): 'leaks' | 'returns' | 'kept' => {
    const args = list(call, 'arguments');
    const callee = standIn(call['callee']);
    if (!isNode(callee) || callee.type !== 'MemberExpression') return 'leaks';
    const method = spelled(callee, 'property');
    const object = standIn(callee['object']);
    if (!isNode(object) || method === undefined || args[0] !== at)
      return 'leaks';
    if (u.holders.has(object))
      return method === 'spyOn' && harmlessKey(u.s, args[1]) ? 'kept' : 'leaks';
    const r = object.type === 'Identifier' ? u.s.resolve(object) : undefined;
    const kind =
      typeof r === 'object' && r.k === 'global'
        ? SINKS[r.name]?.[method]
        : undefined;
    if (kind === undefined) return 'leaks';
    if (kind === 'returnsTarget') {
      if (!harmlessSources(u.s, args.slice(1))) return 'leaks';
    } else if (!harmlessKey(u.s, args[1])) return 'leaks';
    return kind === 'key' ? 'kept' : 'returns';
  };
  const use = (node: Node, from: Node | undefined): void => {
    const [at, p] = user(node, from, u.up);
    const on = (next: Node): void => {
      todo.push([next, u.up.get(next)]);
    };
    if (p === undefined) return;
    switch (p.type) {
      case 'ExpressionStatement':
        return;
      case 'MemberExpression': {
        if (p['object'] !== at) break;
        const name = spelled(p, 'property');
        if (name === undefined) {
          if (symbolic(u.s, p['property'])) return;
          break;
        }
        if (HELD.has(name) || CODE_FROM_TEXT.has(name)) break;
        if (GLOBAL_OBJECTS.has(name)) return on(p);
        if (!RELIED_ON.has(name)) return;
        const [member, over] = user(p, u.up.get(p), u.up);
        if (over?.type === 'AssignmentExpression' && over['left'] === member)
          break;
        return;
      }
      case 'UnaryExpression':
        if (['typeof', '!', 'void'].includes(String(p['operator']))) return;
        break;
      case 'BinaryExpression':
        if (
          COMPARISONS.has(String(p['operator'])) ||
          (p['operator'] === 'instanceof' && p['left'] === at) ||
          (p['operator'] === 'in' && p['right'] === at)
        )
          return;
        break;
      case 'LogicalExpression':
      case 'AwaitExpression':
        return on(p);
      case 'SequenceExpression': {
        const last = list(p, 'expressions').at(-1);
        return last === at ? on(p) : undefined;
      }
      case 'ConditionalExpression':
        return p['test'] === at ? undefined : on(p);
      case 'IfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'ForStatement':
        if (TESTED.has(p.type) && p['test'] === at) return;
        break;
      case 'VariableDeclarator': {
        if (p['init'] !== at) break;
        const id = standIn(p['id']);
        if (isNode(id) && id.type === 'Identifier') return bind(id, true);
        if (readsSpelledNames(id)) return;
        break;
      }
      case 'AssignmentPattern': {
        if (p['right'] !== at) break;
        const left = standIn(p['left']);
        if (isNode(left) && left.type === 'Identifier') return bind(left, true);
        if (readsSpelledNames(left)) return;
        break;
      }
      case 'AssignmentExpression': {
        if (p['left'] === at) return;
        if (p['right'] !== at || p['operator'] !== '=') break;
        const left = standIn(p['left']);
        if (isNode(left) && left.type === 'Identifier') {
          bind(left, false);
          return on(p);
        }
        if (
          isNode(left) &&
          left.type === 'MemberExpression' &&
          GLOBAL_OBJECTS.has(spelled(left, 'property') ?? '') &&
          isTheGlobalObject(left['object'])
        )
          return on(p);
        break;
      }
      case 'CallExpression':
      case 'NewExpression': {
        if (p['callee'] === at) return;
        const verdict = p.type === 'CallExpression' ? sink(p, at) : 'leaks';
        if (verdict === 'kept') return;
        if (verdict === 'returns') return on(p);
        break;
      }
    }
    leaks = true;
  };
  for (let next = todo.pop(); next !== undefined && !leaks; next = todo.pop())
    use(...next);
  return leaks;
}

const COMMONJS_NAMES = new Set(['module', 'exports', 'require']);

type Scan = {
  targets: string[];
  redirects: string[];
  late: boolean;
  unreadable: boolean;
  reachable: boolean;
  usesCommonJs: boolean;
};

const FACTORIES = new Set(['ArrowFunctionExpression', 'FunctionExpression']);

/** A mock target as the runner gets it: a string, or `import(path)` alone or awaited, which the hoisting rewrites to its path. */
const mockTarget = (value: unknown): string | undefined => {
  const awaited = standIn(value);
  const n =
    isNode(awaited) && awaited.type === 'AwaitExpression'
      ? standIn(awaited['argument'])
      : awaited;
  return isNode(n) && n.type === 'ImportExpression'
    ? literalText(n['source'])
    : literalText(n);
};

/** One walk of a file serves both `mockTargets` and `commonJs`. */
const scans = new WeakMap<Scope, { program: object; scan: Scan }>();

function scanned(parsed: Parsed, s: Scope): Scan {
  const have = scans.get(s);
  if (have !== undefined && have.program === parsed.program) return have.scan;
  const targets: string[] = [];
  const redirects: string[] = [];
  const loaded: Array<string | undefined> = [];
  let late = false;
  let direct = false;
  let own = false;
  let handed = false;
  let unnamed = false;
  let usesCommonJs = false;
  const global = (node: Node, from: Node | undefined, name: string): void => {
    if (name === '__vitest_index__' || name === '__vitest_mocker__') {
      direct = true;
      return;
    }
    if (GLOBAL_OBJECTS.has(name)) roots.push([node, from]);
    else if (CODE_FROM_TEXT.has(name) || SINKS[name] !== undefined)
      builtins.push([node, from, name]);
  };
  const holder = (
    node: Node,
    parent: Node | undefined,
    r: ReturnType<Scope['resolve']>,
  ): Node | undefined => {
    if (typeof r !== 'object') return undefined;
    if (r.k === 'global') return MOCK_HOLDERS.has(r.name) ? node : undefined;
    if (r.k !== 'import' || r.from !== 'vitest') return undefined;
    if (MOCK_HOLDERS.has(r.imported)) return node;
    if (r.imported !== '*') return undefined;
    const property = parent?.['property'];
    if (
      parent?.type !== 'MemberExpression' ||
      parent['object'] !== node ||
      parent['computed'] === true
    ) {
      // The namespace object reaches the mocker by a way no member names.
      direct = true;
      return undefined;
    }
    return isNode(property) && MOCK_HOLDERS.has(String(property['name']))
      ? parent
      : undefined;
  };
  /** `import.meta.vitest` written as that member is vitest's namespace, read as `import * as V` is. */
  const metaNamespace = (
    node: Node,
    parent: Node | undefined,
  ): Node | undefined => {
    if (
      node.type !== 'MemberExpression' ||
      spelled(node, 'property') !== VITEST
    )
      return undefined;
    const object = standIn(node['object']);
    if (
      !isNode(object) ||
      object.type !== 'MetaProperty' ||
      !isNode(object['meta']) ||
      object['meta']['name'] !== 'import'
    )
      return undefined;
    if (
      parent?.type !== 'MemberExpression' ||
      parent['object'] !== node ||
      parent['computed'] === true
    ) {
      direct = true;
      return undefined;
    }
    return MOCK_HOLDERS.has(spelled(parent, 'property') ?? '')
      ? parent
      : undefined;
  };
  const holders = new Set<Node>();
  const met: Array<[Node, Node | undefined, Node | undefined]> = [];
  const up = new Map<Node, Node | undefined>();
  const roots: Array<[Node, Node | undefined]> = [];
  const metas: Array<[Node, Node | undefined]> = [];
  const builtins: Array<[Node, Node | undefined, string]> = [];
  const refs: Array<[Node, Node | undefined]> = [];
  const exported = new Set<string>();
  each(parsed.program, (node, parent, grand) => {
    for (const name of exportedNames(node)) exported.add(name);
    if (CARRIERS.has(node.type)) up.set(node, parent);
    if (
      node.type === 'MetaProperty' &&
      isNode(node['meta']) &&
      node['meta']['name'] === 'import'
    )
      metas.push([node, parent]);
    const r = s.resolve(node);
    if (typeof r === 'object' && r.k === 'global') {
      if (COMMONJS_NAMES.has(r.name)) usesCommonJs = true;
      global(node, parent, r.name);
    } else if (r === 'local' || (typeof r === 'object' && r.k === 'top'))
      refs.push([node, parent]);
    const found = holder(node, parent, r) ?? metaNamespace(node, parent);
    if (found) holders.add(found);
    if (found === node || MOCKER_WAYS.has(node.type))
      met.push([node, parent, grand]);
  });
  const uses: Uses = { s, up, holders, refs, exported };
  if (
    metas.some(([node, parent]) => metaLeaks(node, parent, up)) ||
    builtins.some(([node, parent, name]) =>
      builtinLeaks(node, parent, name, uses),
    ) ||
    globalObjectLeaks(roots, uses)
  )
    own = true;
  for (const [node, parent, grand] of met) {
    if (loadsVitest(node)) direct = true;
    if (heldOffTheGlobalObject(s, node, parent)) direct = true;
    if (constructorLeaks(node, parent, up)) own = true;
    if (
      node.type === 'ImportExpression' &&
      literalText(node['source']) === undefined
    )
      unnamed = true;
    if (readsAHeldName(node, holders)) handed = true;
    if (!holders.has(node)) continue;
    if (
      parent?.type !== 'MemberExpression' ||
      parent['object'] !== node ||
      parent['computed'] === true
    ) {
      direct = true;
      continue;
    }
    const property = parent['property'];
    const member = isNode(property) ? String(property['name']) : '';
    if (!THROUGH_THE_MOCKER.has(member)) continue;
    if (grand?.type !== 'CallExpression' || grand['callee'] !== parent) {
      if (member === 'stubGlobal') own = true;
      else direct = true;
      continue;
    }
    const [first, second] = list(grand, 'arguments');
    if (member === 'stubGlobal') {
      const name = literalText(first);
      if (name === undefined || MOCK_HOLDERS.has(name)) direct = true;
      else if (!harmlessKey(s, first)) own = true;
      continue;
    }
    const target = mockTarget(first);
    if (LOADERS.has(member)) {
      loaded.push(target);
      continue;
    }
    if (!MOCKERS.has(member)) continue;
    if (target === undefined) direct = true;
    else targets.push(target);
    if (member === 'doMock') late = true;
    else if (target !== undefined) {
      const factory = standIn(second);
      if (!isNode(factory) || !FACTORIES.has(factory.type))
        redirects.push(target);
    }
  }
  if (loaded.some((t) => t === undefined || !targets.includes(t)))
    direct = true;
  const scan = {
    targets,
    redirects,
    late,
    unreadable: direct,
    reachable: direct || own || handed || unnamed,
    usesCommonJs,
  };
  scans.set(s, { program: parsed.program, scan });
  return scan;
}

/**
 * The specifiers a file mocks (`vi.mock`, `vi.doMock`), and whether the file's own text takes hold of the
 * mocker and uses it in a way the tool cannot read (`unreadable`). `reachable` is wider: the file could also
 * reach the mocker through a value its text does not show to be the mocker (one a package or a caller hands
 * over, the global object handed around or read by reflection, `import.meta` taken apart, a `constructor`
 * chain, code made at run time, an `import()` of a specifier it does not spell). The tool does not follow
 * those, and nothing decides by `reachable`.
 */
export function mockTargets(
  parsed: Parsed,
  s: Scope,
): { targets: string[]; unreadable: boolean; reachable: boolean } {
  const { targets, unreadable, reachable } = scanned(parsed, s);
  return { targets: [...targets], unreadable, reachable };
}

/**
 * How the file's mocks load: the targets of each `vi.mock` with no factory, for which the runner looks for a
 * `__mocks__` file, and whether some `vi.doMock` registers a mock while the file runs.
 */
export function mockForms(
  parsed: Parsed,
  s: Scope,
): { redirects: string[]; late: boolean } {
  const { redirects, late } = scanned(parsed, s);
  return { redirects: [...redirects], late };
}

/** A `.cjs` / `.cts` file, or one that uses `module`, `exports` or `require`: vitest's runner gives such a file `module.exports`, import or not. */
export function commonJs(parsed: Parsed, s: Scope): boolean {
  if (parsed.path.endsWith('.cjs') || parsed.path.endsWith('.cts')) return true;
  return scanned(parsed, s).usesCommonJs;
}
