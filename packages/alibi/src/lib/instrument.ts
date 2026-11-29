import {
  FUNCTIONS,
  isAnonymous,
  isNode,
  isTypeNode,
  POSITIONS,
  readAsText,
  standIn,
  TYPE_WRAPPERS,
  unmarkedDefault,
  type Holder,
  type Node,
  type Unmarked,
} from './normal';
import type { Parsed } from './parse';
import { scope as scopeOf, type Scope } from './scope';
import { insertions, type Insertion } from './sourcemap';

/** The key of a watched binding of this file, by its name at module level. */
export type Watched = (name: string) => string | undefined;
export type Instrumented = { code: string; map: object; functions: number[] };
/** A spec file: bindings of callback bodies are watched too. Built code is keyed by `names`. */
export type Options = { spec: boolean; names?: Names };

/** What built code's markers are keyed by: the places of the original. */
export type Names = {
  /** The key of a function's marker; `undefined`: the function gets none. */
  fn(fn: Node, parent: Node | undefined): string | undefined;
  /** The key of a local of the built code by its declaring identifier: `shared`, declared in a callback body and referred to from a function in it. */
  local(declaring: Node, shared: boolean): string | undefined;
  /** The key of a dynamic import, and the specifier handed over, as the original writes it. */
  dyn(node: Node): { key: string; specifier: string | undefined };
  /** Whether reads and writes of bindings are marked. */
  marks: boolean;
};

export type { Holder, Unmarked } from './normal';
export { readAsText, unmarkedDefault } from './normal';

export const READ = 1;
export const WRITE = 2;
export const PROPERTY = 4;

const TYPE_FIELDS = new Set([
  'typeAnnotation',
  'typeParameters',
  'typeArguments',
  'superTypeArguments',
  'returnType',
  'implements',
]);

const LISTS: Readonly<Record<string, string>> = {
  Program: 'body',
  BlockStatement: 'body',
  StaticBlock: 'body',
  SwitchCase: 'consequent',
  TSModuleBlock: 'body',
};

const at = (node: Node, side: 'start' | 'end'): number => {
  const value = node[side];
  if (typeof value !== 'number')
    throw new Error(`a ${node.type} has no ${side}`);
  return value;
};

export type Counts = {
  body: number;
  expressionBody: number;
  defaults: number;
  skipped: Record<Unmarked, number>;
  marks: number;
  reads: number;
  writes: number;
  propertyWrites: number;
  fields: number;
  staticBlocks: number;
  dynamicImports: number;
};

type Kind =
  | 'body'
  | 'expressionBody'
  | 'defaults'
  | 'fields'
  | 'dynamicImports';
type Slot = { parent: Node; key: string; list: boolean };
type Wrap = { kind?: Kind; fn?: number; bare?: boolean };
type Point = {
  offset: number;
  text: string;
  fn: number;
  marks: Marks;
  bare?: boolean;
};
type Target =
  | { k: 'assign'; plain: boolean }
  | { k: 'update' }
  | { k: 'right' }
  | { k: 'declared' };
type Marks = Map<string, number>;

const ROOTED: Readonly<Record<string, string>> = {
  MemberExpression: 'object',
  CallExpression: 'callee',
  NewExpression: 'callee',
  TaggedTemplateExpression: 'tag',
  ChainExpression: 'expression',
};

const OBJECT = '#*';
// A write to a module's object is always a property put there.
const onObject = (key: string, bits: number) =>
  key.endsWith(OBJECT) && (bits & WRITE) !== 0
    ? (bits & ~WRITE) | PROPERTY
    : bits;

// Keys go into the inserted text as string literals; a line break in one would add a line.
const literal = (text: string) =>
  JSON.stringify(text).replace(
    /[\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16)}`,
  );

const H = (k: string) => `globalThis.__alibi_h(${literal(k)})`;

/** The text of the recorder's call that says `key` was reached, the key quoted as JSON. */
export const hitCall = (key: string) =>
  `globalThis.__alibi_h(${JSON.stringify(key)})`;
const A = (k: string, bits: number) =>
  `globalThis.__alibi_a(${literal(k)}, ${bits})`;
const asStatements = (marks: Marks | undefined) =>
  [...(marks ?? [])].map(([k, bits]) => `${A(k, bits)};`).join('');
const asGroup = (marks: Marks | undefined) =>
  [...(marks ?? [])].map(([k, bits]) => `${A(k, bits)}, `).join('');

function fields(
  node: Node,
): Array<{ key: string; child: Node; list: boolean }> {
  if (node['declare'] === true) return [];
  const out: Array<{ key: string; child: Node; list: boolean }> = [];
  for (const key of Object.keys(node)) {
    if (POSITIONS.has(key) || TYPE_FIELDS.has(key)) continue;
    if (node.type === 'TSImportEqualsDeclaration' && key === 'moduleReference')
      continue;
    const value = node[key];
    const items = Array.isArray(value) ? value : [value];
    for (const item of items)
      if (
        isNode(item) &&
        !isTypeNode(item.type) &&
        item.type !== 'ExportSpecifier'
      )
        out.push({ key, child: item, list: Array.isArray(value) });
  }
  return out.sort((a, b) => at(a.child, 'start') - at(b.child, 'start'));
}

function defaultsOf(param: unknown, out: Node[] = []): Node[] {
  const p = standIn(param);
  if (!isNode(p)) return out;
  switch (p.type) {
    case 'TSParameterProperty':
      return defaultsOf(p['parameter'], out);
    case 'AssignmentPattern':
      out.push(p);
      return defaultsOf(p['left'], out);
    case 'RestElement':
      return defaultsOf(p['argument'], out);
    case 'ArrayPattern':
      for (const e of Array.isArray(p['elements']) ? p['elements'] : [])
        defaultsOf(e, out);
      return out;
    case 'ObjectPattern':
      for (const prop of Array.isArray(p['properties']) ? p['properties'] : [])
        if (isNode(prop))
          defaultsOf(prop.type === 'RestElement' ? prop : prop['value'], out);
      return out;
  }
  return out;
}

/** An insertion around a node; the marks of its group stand between `open` and `tail`; `counted` are the marks `open` already holds. */
type Group = {
  open: string;
  tail: string;
  close: string;
  marks?: Marks;
  counted?: Marks;
};

class Plan {
  readonly slots = new WeakMap<Node, Slot>();
  readonly wraps = new Map<Node, Array<Wrap & Group>>();
  readonly points = new Map<Node, Point>();
  readonly quietParams = new WeakSet<Node>();
  readonly listStatements = new Set<number>();
  readonly entries = new Map<Node, Marks>();
  readonly groups = new Map<Node, Marks>();
  readonly statements = new Map<Node, Marks>();
  readonly after = new Map<Node, Marks>();
  readonly through = new Map<Node, Marks>();
  readonly fields = new Map<Node, Marks>();
  readonly classBlocks = new Map<Node, Marks>();
  readonly identifiers: Node[] = [];
  readonly functions: Node[] = [];
  readonly imports: Node[] = [];
  readonly skipped: Record<Unmarked, number> = {
    'read-as-text': 0,
    pattern: 0,
    anonymous: 0,
  };

  constructor(
    readonly root: Node,
    readonly text: string,
  ) {
    this.index(root);
  }

  private index(node: Node) {
    if (FUNCTIONS.has(node.type)) this.functions.push(node);
    else if (node.type === 'Identifier' || node.type === 'JSXIdentifier')
      this.identifiers.push(node);
    else if (node.type === 'ImportExpression') this.imports.push(node);
    for (const { key, child, list } of fields(node)) {
      this.slots.set(child, { parent: node, key, list });
      if (child.type === 'ExpressionStatement' && list)
        this.listStatements.add(at(child, 'start'));
      this.index(child);
    }
  }

  wrap(node: Node, wrap: Wrap & Group, first = false) {
    const list = this.wraps.get(node) ?? [];
    if (first) list.unshift(wrap);
    else list.push(wrap);
    this.wraps.set(node, list);
  }

  holder(node: Node): Holder | undefined {
    let slot = this.slots.get(node);
    while (slot && TYPE_WRAPPERS.has(slot.parent.type))
      slot = this.slots.get(slot.parent);
    return slot && { parent: slot.parent, key: slot.key };
  }

  /** The node with every type wrapper around it. */
  outer(node: Node): Node {
    let n = node;
    for (let s = this.slots.get(n); s && TYPE_WRAPPERS.has(s.parent.type);) {
      n = s.parent;
      s = this.slots.get(n);
    }
    return n;
  }

  /** The largest chain of accesses, calls, `new`, tags, `typeof`, `!` and type wrappers the node roots. */
  chain(node: Node): Node {
    let n = node;
    for (let s = this.slots.get(n); s; s = this.slots.get(n)) {
      const p = s.parent;
      const rooted =
        ROOTED[p.type] === s.key ||
        (TYPE_WRAPPERS.has(p.type) && s.key === 'expression') ||
        (p.type === 'UnaryExpression' &&
          s.key === 'argument' &&
          (p['operator'] === 'typeof' || p['operator'] === '!'));
      if (!rooted) break;
      n = p;
    }
    return n;
  }

  /** The node and its slot once every destructuring pattern around it is climbed. */
  private patternRoot(node: Node): {
    n: Node;
    s: Slot | undefined;
    climbed: boolean;
  } {
    let n = node;
    let s = this.slots.get(n);
    let climbed = false;
    while (s) {
      const p = s.parent;
      const climbs =
        (p.type === 'ArrayPattern' && s.key === 'elements') ||
        (p.type === 'ObjectPattern' && s.key === 'properties') ||
        (p.type === 'AssignmentPattern' && s.key === 'left') ||
        (p.type === 'RestElement' && s.key === 'argument') ||
        (p.type === 'Property' &&
          s.key === 'value' &&
          this.slots.get(p)?.parent.type === 'ObjectPattern');
      if (!climbs) break;
      climbed = true;
      n = p;
      s = this.slots.get(n);
    }
    return { n, s, climbed };
  }

  /** What assigns to the node when it stands as a target, through destructuring patterns. */
  target(node: Node): Target | undefined {
    const { s, climbed } = this.patternRoot(node);
    if (!s) return climbed ? { k: 'declared' } : undefined;
    const p = s.parent;
    if (p.type === 'AssignmentExpression' && s.key === 'left')
      return climbed
        ? { k: 'right' }
        : { k: 'assign', plain: p['operator'] === '=' };
    if (p.type === 'UpdateExpression' && s.key === 'argument')
      return { k: 'update' };
    if (
      (p.type === 'ForOfStatement' || p.type === 'ForInStatement') &&
      s.key === 'left'
    )
      return { k: 'right' };
    return climbed ? { k: 'declared' } : undefined;
  }

  /** How a reference touches its binding: read, write, property write, as bits. */
  role(id: Node): number {
    const named = this.target(this.outer(id));
    if (named) {
      if (named.k === 'declared') return 0;
      if (named.k === 'right') return WRITE;
      if (named.k === 'assign' && named.plain) return WRITE;
      return READ | WRITE;
    }
    const top = this.chain(id);
    const above = this.slots.get(top);
    if (
      above?.parent.type === 'UnaryExpression' &&
      above.parent['operator'] === 'delete'
    )
      return PROPERTY;
    if (top !== this.outer(id)) {
      const through = this.target(top);
      if (through) return through.k === 'declared' ? 0 : PROPERTY;
    }
    return READ;
  }

  /** The static members read off a name in a row, `ns.a.b` or `ns['a']`: each access, its name, and whether it is what is written. */
  members(id: Node): Array<{ name: string; node: Node; written: boolean }> {
    const out: Array<{ name: string; node: Node; written: boolean }> = [];
    for (let cur = id; ;) {
      const s = this.slots.get(this.outer(cur));
      const access = s?.parent;
      if (access?.type !== 'MemberExpression' || s?.key !== 'object')
        return out;
      const property = access['property'];
      const name =
        access['computed'] !== true
          ? isNode(property) && property.type === 'Identifier'
            ? String(property['name'])
            : undefined
          : isNode(property) &&
              property.type === 'Literal' &&
              typeof property['value'] === 'string'
            ? property['value']
            : undefined;
      if (name === undefined) return out;
      const top = this.outer(access);
      const above = this.slots.get(top);
      const written =
        this.target(top) !== undefined ||
        (above?.parent.type === 'UnaryExpression' &&
          above.parent['operator'] === 'delete');
      out.push({ name, node: access, written });
      if (written) return out;
      cur = access;
    }
  }

  /**
   * Where a write by name is exact: the statement `name = expr;` in a list, or
   * an arrow function whose expression body is that assignment. A mark there
   * fires once the write has happened.
   */
  exact(id: Node): { statement: Node } | { assignment: Node } | undefined {
    const s = this.slots.get(id);
    const assignment = s?.parent;
    if (
      assignment?.type !== 'AssignmentExpression' ||
      s?.key !== 'left' ||
      assignment['operator'] !== '='
    )
      return undefined;
    const up = this.slots.get(assignment);
    if (up?.parent.type === 'ExpressionStatement' && up.key === 'expression') {
      const statement = up.parent;
      const list = this.slots.get(statement);
      return list?.list &&
        LISTS[list.parent.type] === list.key &&
        !this.quiet(statement)
        ? { statement }
        : undefined;
    }
    if (
      up?.key === 'body' &&
      up.parent.type === 'ArrowFunctionExpression' &&
      this.entries.has(up.parent) &&
      !this.quiet(up.parent)
    )
      return { assignment };
    return undefined;
  }

  /** Inside the parameter list of a function vitest may read as text. */
  quiet(node: Node): boolean {
    for (
      let n = node, s = this.slots.get(n);
      s;
      n = s.parent, s = this.slots.get(n)
    )
      if (s.key === 'params' && this.quietParams.has(s.parent)) return true;
    return false;
  }

  enclosingFunction(node: Node): Node | undefined {
    for (let s = this.slots.get(node); s; s = this.slots.get(s.parent))
      if (FUNCTIONS.has(s.parent.type)) return s.parent;
    return undefined;
  }

  /** The callback a name is declared directly in the body of, when that callback is written in place as a call argument. */
  callbackOf(declaring: Node): Node | undefined {
    const root = this.patternRoot(declaring);
    let s = root.s;
    let statement: Node | undefined;
    if (s?.parent.type === 'VariableDeclarator' && s.key === 'id') {
      const declarator = this.slots.get(s.parent);
      if (declarator?.parent.type === 'VariableDeclaration')
        statement = declarator.parent;
    } else if (
      !root.climbed &&
      (s?.parent.type === 'FunctionDeclaration' ||
        s?.parent.type === 'ClassDeclaration') &&
      s.key === 'id'
    )
      statement = s.parent;
    s = statement && this.slots.get(statement);
    if (!s?.list || s.parent.type !== 'BlockStatement') return undefined;
    const body = this.slots.get(s.parent);
    if (body?.key !== 'body' || !FUNCTIONS.has(body.parent.type))
      return undefined;
    const holder = this.holder(body.parent);
    return holder?.parent.type === 'CallExpression' &&
      holder.key === 'arguments'
      ? body.parent
      : undefined;
  }

  /**
   * An anonymous class expression whose definition runs where no mark can stand
   * around it: an instance field initializer or a parameter default. Wrapping it
   * would empty its name, so its marks go into a static block put first in it.
   */
  ownBlock(cls: Node): boolean {
    if (cls.type !== 'ClassExpression' || isNode(cls['id']) || this.quiet(cls))
      return false;
    const holder = this.holder(cls);
    if (!holder) return false;
    const { parent, key } = holder;
    if (
      (parent.type === 'PropertyDefinition' ||
        parent.type === 'AccessorProperty') &&
      key === 'value'
    )
      return parent['static'] !== true;
    if (parent.type !== 'AssignmentPattern' || key !== 'right') return false;
    let s = this.patternRoot(parent).s;
    if (s?.parent.type === 'TSParameterProperty') s = this.slots.get(s.parent);
    return s?.key === 'params' && FUNCTIONS.has(s.parent.type);
  }

  /**
   * Where the marks of a reference go: the statement in a list that holds it,
   * or, where no statement stands, the entry group of its function, the marker
   * of a default, the wrap of an instance field's initializer, or the first
   * static block of an anonymous class expression that stands in one of those.
   */
  home(node: Node): Marks | undefined {
    let definition = false;
    for (
      let cur = node, s = this.slots.get(cur);
      s;
      cur = s.parent, s = this.slots.get(cur)
    ) {
      const p = s.parent;
      if (s.key === 'decorators') definition = true;
      if (this.ownBlock(p)) {
        const body = p['body'];
        if (isNode(body)) {
          const block = this.classBlocks.get(body) ?? new Map<string, number>();
          this.classBlocks.set(body, block);
          return block;
        }
      }
      if (FUNCTIONS.has(p.type)) {
        // A parameter decorator runs when its class is defined.
        if (s.key === 'params' && definition) continue;
        const entry = this.entries.get(p);
        if ((s.key === 'body' || s.key === 'params') && entry && !this.quiet(p))
          return entry;
        continue;
      }
      if (p.type === 'AssignmentPattern' && s.key === 'right') {
        const group = this.groups.get(cur);
        if (group && !this.quiet(cur)) return group;
        continue;
      }
      if (
        (p.type === 'PropertyDefinition' || p.type === 'AccessorProperty') &&
        s.key === 'value' &&
        p['static'] !== true &&
        !definition
      ) {
        if (isAnonymous(cur) || this.quiet(cur)) continue;
        const field = this.fields.get(cur) ?? new Map<string, number>();
        this.fields.set(cur, field);
        return field;
      }
      if (s.list && LISTS[p.type] === s.key && !this.quiet(cur)) {
        const statement = this.statements.get(cur) ?? new Map<string, number>();
        this.statements.set(cur, statement);
        return statement;
      }
    }
    return undefined;
  }
}

function planFunction(plan: Plan, fn: Node, key: string, names?: Names) {
  const body = fn['body'];
  if (!isNode(body)) return;
  const start = at(fn, 'start');
  const named = names
    ? names.fn(fn, plan.slots.get(fn)?.parent)
    : `${key}:${start}`;
  if (named === undefined && names?.marks !== true) return;
  const mark = named === undefined ? undefined : H(named);
  const bare = mark === undefined ? { bare: true } : {};
  const asText = readAsText(fn, plan.holder(fn));
  if (asText) plan.quietParams.add(fn);
  const entry: Marks = new Map();
  plan.entries.set(fn, entry);
  if (body.type === 'BlockStatement') {
    const statements = Array.isArray(body['body']) ? body['body'] : [];
    let last: Node | undefined;
    for (const s of statements) {
      if (!isNode(s) || typeof s['directive'] !== 'string') break;
      last = s;
    }
    const offset = last ? at(last, 'end') : at(body, 'start') + 1;
    // A directive written without its semicolon ends where the marker would join it.
    const join = last && plan.text[offset - 1] !== ';' ? ';' : '';
    plan.points.set(body, {
      offset,
      text: mark === undefined ? join : `${join}${mark};`,
      fn: start,
      marks: entry,
      ...bare,
    });
  } else
    plan.wrap(body, {
      open: mark === undefined ? '(' : `(${mark}, `,
      tail: '(',
      close: '))',
      kind: 'expressionBody',
      fn: start,
      marks: entry,
      ...bare,
    });
  if (mark === undefined) return;
  const params = Array.isArray(fn['params']) ? fn['params'] : [];
  for (const def of params.flatMap((p) => defaultsOf(p))) {
    const why = unmarkedDefault(def, asText);
    const right = def['right'];
    if (why) plan.skipped[why]++;
    else if (isNode(right)) {
      const group: Marks = new Map();
      plan.groups.set(right, group);
      plan.wrap(right, {
        open: `(${mark}, `,
        tail: '',
        close: ')',
        kind: 'defaults',
        fn: start,
        marks: group,
      });
    }
  }
}

/** The specifier of an `import()` when it is written out: a string literal, or a template literal with no part. */
export function specifierOf(node: Node): string | undefined {
  const source = node['source'];
  if (!isNode(source)) return undefined;
  if (source.type === 'Literal' && typeof source['value'] === 'string')
    return source['value'];
  if (source.type !== 'TemplateLiteral') return undefined;
  const quasis = source['quasis'];
  const expressions = source['expressions'];
  if (!Array.isArray(quasis) || !Array.isArray(expressions)) return undefined;
  if (expressions.length > 0 || quasis.length !== 1) return undefined;
  const quasi = quasis[0];
  const value = isNode(quasi)
    ? (quasi['value'] as { cooked?: unknown } | undefined)
    : undefined;
  return typeof value?.cooked === 'string' ? value.cooked : undefined;
}

// vitest's mock hoisting looks at a file only when its text matches this, and then reads these calls by name.
const HOISTED_TEXT =
  /\b(?:vi|vitest)\s*\.\s*(?:mock|unmock|hoisted|doMock|doUnmock|importActual)\s*\(/;
const MOCK_OBJECTS = new Set(['vi', 'vitest']);
const READS_ITS_IMPORT = new Set(['mock', 'unmock', 'doMock', 'doUnmock']);

/** An `import()` vitest's mock hoisting rewrites to its specifier: the first argument, alone or awaited, of `vi.mock` and its kin. */
function readByVitest(plan: Plan, node: Node): boolean {
  let arg = node;
  let held = plan.holder(arg);
  if (held?.parent.type === 'AwaitExpression' && held.key === 'argument') {
    arg = held.parent;
    held = plan.holder(arg);
  }
  const call = held?.parent;
  if (call?.type !== 'CallExpression' || held?.key !== 'arguments')
    return false;
  const args = call['arguments'];
  if (!Array.isArray(args) || standIn(args[0]) !== arg) return false;
  const callee = standIn(call['callee']);
  if (!isNode(callee) || callee.type !== 'MemberExpression') return false;
  const object = standIn(callee['object']);
  const property = callee['property'];
  return (
    isNode(object) &&
    object.type === 'Identifier' &&
    MOCK_OBJECTS.has(String(object['name'])) &&
    isNode(property) &&
    property.type === 'Identifier' &&
    READS_ITS_IMPORT.has(String(property['name']))
  );
}

/**
 * `import(x)` becomes `globalThis.__alibi_d(key, specifier)(import(x))`: the
 * import is noted before `x` is evaluated, and its promise is handed over after,
 * with the `import()` left where it was written.
 */
function planImport(plan: Plan, node: Node, key: string, names?: Names) {
  if (node['phase'] !== null && node['phase'] !== undefined) return;
  if (HOISTED_TEXT.test(plan.text) && readByVitest(plan, node)) return;
  const placed = names
    ? names.dyn(node)
    : { key: `${key}:${at(node, 'start')}`, specifier: specifierOf(node) };
  const specifier = placed.specifier;
  const named = specifier === undefined ? '' : `, ${literal(specifier)}`;
  plan.wrap(node, {
    open: `globalThis.__alibi_d(${literal(placed.key)}${named})(`,
    tail: '',
    close: ')',
    kind: 'dynamicImports',
  });
}

function planMarks(
  plan: Plan,
  resolved: Scope,
  key: string,
  watched: Watched,
  o: Options,
) {
  const ids = [...plan.identifiers].sort(
    (a, b) => at(a, 'start') - at(b, 'start'),
  );
  const callbacks = new Map<Node, Node | undefined>();
  const callbackOf = (d: Node) => {
    if (!callbacks.has(d)) callbacks.set(d, plan.callbackOf(d));
    return callbacks.get(d);
  };
  const shared = new Set<Node>();
  if (o.spec)
    for (const id of ids) {
      const d = resolved.local(id) as Node | undefined;
      if (d === undefined) continue;
      const callback = callbackOf(d);
      if (callback !== undefined && plan.enclosingFunction(id) !== callback)
        shared.add(d);
    }
  for (const id of ids) {
    const r = resolved.resolve(id);
    if (r === undefined || (r !== 'local' && r.k === 'global')) continue;
    let k: string | undefined;
    if (r === 'local') {
      const d = resolved.local(id) as Node | undefined;
      if (d !== undefined && o.names) k = o.names.local(d, shared.has(d));
      else if (d !== undefined && shared.has(d)) k = `${key}:${at(d, 'start')}`;
    } else k = watched(String(id['name']));
    const bits = plan.role(id);
    if (bits === 0) continue;
    const found: Array<[string, number]> = [];
    if (k !== undefined) {
      const own = onObject(k, bits);
      const exact = own === WRITE ? plan.exact(id) : undefined;
      if (exact !== undefined) {
        const map = 'statement' in exact ? plan.after : plan.through;
        const node = 'statement' in exact ? exact.statement : exact.assignment;
        const marks = map.get(node) ?? new Map<string, number>();
        marks.set(k, (marks.get(k) ?? 0) | WRITE);
        map.set(node, marks);
      } else found.push([k, own & WRITE ? own | READ : own]);
    }
    if (r !== 'local' && r.k === 'import') {
      let path = String(id['name']);
      const steps: Array<{ key: string | undefined; node: Node }> = [];
      for (const m of plan.members(id)) {
        if (m.written) break;
        path += `.${m.name}`;
        steps.push({ key: watched(path), node: m.node });
      }
      const via = steps.findIndex(
        (s) => s.key !== undefined && !s.key.endsWith(OBJECT),
      );
      if (via >= 0 && k?.endsWith(OBJECT) === true)
        for (const f of found) if (f[0] === k) f[1] = READ;
      for (const [i, { key, node }] of steps.entries()) {
        if (key === undefined || (via >= 0 && i > via)) continue;
        const role =
          via >= 0
            ? i === via
              ? plan.role(node)
              : READ
            : key.endsWith(OBJECT)
              ? plan.role(node)
              : READ;
        if (role !== 0) found.push([key, role]);
      }
    }
    if (found.length === 0) continue;
    const marks = plan.home(id);
    for (const [key, role] of found)
      marks?.set(key, (marks.get(key) ?? 0) | onObject(key, role));
  }
  for (const [value, marks] of plan.fields)
    if (marks.size > 0)
      plan.wrap(
        value,
        { open: '(', tail: '', close: ')', kind: 'fields', marks },
        true,
      );
  for (const [assignment, marks] of plan.through)
    for (const [k, bits] of marks)
      plan.wrap(assignment, {
        open: `globalThis.__alibi_a(${literal(k)}, ${bits}, `,
        tail: '',
        close: ')',
        counted: new Map([[k, bits]]),
      });
}

/** Where an insertion in front of a statement goes: before its decorators too. */
function statementStart(statement: Node): number {
  const starts = [at(statement, 'start')];
  for (const holder of [statement, statement['declaration']])
    if (isNode(holder) && Array.isArray(holder['decorators']))
      for (const d of holder['decorators'])
        if (isNode(d)) starts.push(at(d, 'start'));
  return Math.min(...starts);
}

function emit(plan: Plan, counts: Counts, fns: Set<number>): Insertion[] {
  const edits: Insertion[] = [];
  const opened = new Set<number>();
  const open = (offset: number, text: string) => {
    // A statement that starts with `(` would continue a line left without its semicolon.
    const guard =
      text.startsWith('(') &&
      !opened.has(offset) &&
      plan.listStatements.has(offset);
    edits.push([offset, guard ? `;${text}` : text]);
    opened.add(offset);
  };
  const tally = (marks: Marks | undefined) => {
    for (const bits of marks?.values() ?? []) {
      counts.marks++;
      if (bits & READ) counts.reads++;
      if (bits & WRITE) counts.writes++;
      if (bits & PROPERTY) counts.propertyWrites++;
    }
  };
  const visit = (node: Node, quiet: boolean) => {
    const before = quiet ? undefined : plan.statements.get(node);
    if (before && before.size > 0) {
      const offset = statementStart(node);
      edits.push([offset, asStatements(before)]);
      opened.add(offset);
      tally(before);
    }
    const wraps = (quiet ? [] : (plan.wraps.get(node) ?? [])).filter(
      (w) => w.bare !== true || (w.marks?.size ?? 0) > 0,
    );
    for (const w of wraps) {
      open(at(node, 'start'), w.open + asGroup(w.marks) + w.tail);
      if (w.kind !== undefined && w.bare !== true) counts[w.kind]++;
      tally(w.marks);
      tally(w.counted);
      if (w.fn !== undefined && w.bare !== true) fns.add(w.fn);
    }
    const block = quiet ? undefined : plan.classBlocks.get(node);
    if (block && block.size > 0) {
      edits.push([at(node, 'start') + 1, `static { ${asStatements(block)} }`]);
      counts.staticBlocks++;
      tally(block);
    }
    const point = quiet ? undefined : plan.points.get(node);
    if (point && (point.bare !== true || point.marks.size > 0)) {
      edits.push([point.offset, point.text + asStatements(point.marks)]);
      opened.add(point.offset);
      tally(point.marks);
      if (point.bare !== true) {
        counts.body++;
        fns.add(point.fn);
      }
    }
    for (const { key, child } of fields(node))
      visit(child, quiet || (key === 'params' && plan.quietParams.has(node)));
    for (const w of [...wraps].reverse())
      edits.push([at(node, 'end'), w.close]);
    const after = quiet ? undefined : plan.after.get(node);
    if (after && after.size > 0) {
      const end = at(node, 'end');
      // A statement written without its semicolon would run on into the mark.
      const join = plan.text[end - 1] === ';' ? '' : ';';
      edits.push([end, join + asStatements(after)]);
      opened.add(end);
      tally(after);
    }
  };
  visit(plan.root, false);
  return edits;
}

/** `instrument` with its insertions and their number by kind, and the defaults left unmarked by reason. */
export function instrumentCounted(
  parsed: Parsed,
  key: string,
  watched: Watched,
  o: Options,
): { result: Instrumented | undefined; counts: Counts; edits: Insertion[] } {
  const root = parsed.program as unknown as Node;
  const plan = new Plan(root, parsed.text);
  for (const fn of plan.functions) planFunction(plan, fn, key, o.names);
  for (const node of plan.imports) planImport(plan, node, key, o.names);
  if (o.names?.marks !== false)
    planMarks(plan, scopeOf(parsed), key, watched, o);
  const counts: Counts = {
    body: 0,
    expressionBody: 0,
    defaults: 0,
    skipped: plan.skipped,
    marks: 0,
    reads: 0,
    writes: 0,
    propertyWrites: 0,
    fields: 0,
    staticBlocks: 0,
    dynamicImports: 0,
  };
  const fns = new Set<number>();
  const edits = emit(plan, counts, fns);
  if (edits.length === 0) return { result: undefined, counts, edits };
  const { code, map } = insertions(parsed.text, edits);
  return {
    result: {
      code,
      map: { ...map, sources: [parsed.path], sourcesContent: [parsed.text] },
      functions: [...fns].sort((a, b) => a - b),
    },
    counts,
    edits,
  };
}

/** The file with the recorder's calls put in, or `undefined` when there is nothing to insert. */
export function instrument(
  parsed: Parsed,
  key: string,
  watched: Watched,
  o: Options,
): Instrumented | undefined {
  return instrumentCounted(parsed, key, watched, o).result;
}

/**
 * The names this file writes: `own`, its module-level declarations it assigns or
 * writes a property through by name; `imports`, the local names of its imports
 * it writes a property through, deletes a property of, or assigns to, by the
 * name alone; `paths`, an import's local and the static members in a row it
 * writes a property through or deletes one from (`ns.box` for `ns.box.x = 1`).
 */
export function writtenNames(
  parsed: Parsed,
  scope: Scope,
): { own: string[]; imports: string[]; paths: string[] } {
  const plan = new Plan(parsed.program as unknown as Node, parsed.text);
  const own = new Set<string>();
  const imports = new Set<string>();
  const paths = new Set<string>();
  for (const id of plan.identifiers) {
    const r = scope.resolve(id);
    if (r === undefined || r === 'local' || r.k === 'global') continue;
    const bits = plan.role(id);
    if ((bits & (WRITE | PROPERTY)) === 0) continue;
    const name = String(id['name']);
    if (r.k !== 'import') {
      own.add(name);
      continue;
    }
    const through = (bits & PROPERTY) === 0 ? [] : plan.members(id);
    const before = through.filter((m) => !m.written).map((m) => m.name);
    if (before.length > 0 && through.at(-1)?.written === true)
      paths.add([name, ...before].join('.'));
    else imports.add(name);
  }
  return {
    own: [...own].sort(),
    imports: [...imports].sort(),
    paths: [...paths].sort(),
  };
}
