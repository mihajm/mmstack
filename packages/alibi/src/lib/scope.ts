import {
  compilerReadTypes,
  isNode,
  listed,
  normalFields,
  POSITIONS,
  standIn,
  type CompilerRead,
  type Node,
} from './normal';
import type { Parsed } from './parse';

export type Binding =
  | { k: 'import'; local: string; from: string; imported: string }
  | {
      k: 'top';
      name: string;
      kind: 'const' | 'let' | 'var' | 'function' | 'class' | 'other';
      at: number;
    };
export type Resolution = Binding | 'local' | { k: 'global'; name: string };
export type Scope = {
  bindings: Map<string, Binding>;
  resolve(identifier: object): Resolution | undefined;
  assigned(name: string): boolean;
  jsx(node: object): boolean;
  local(identifier: object): object | undefined;
};

type Kind = (Binding & { k: 'top' })['kind'];
type Declared = { name: string; kind: Kind; node: Node; id: Node | undefined };
type Lex = {
  parent: Lex | undefined;
  names: ReadonlyMap<string, Node | undefined>;
  lean: boolean;
  module: boolean;
};
type Inner = { body: Node[]; declared: Map<string, Node[]> };

const inner = new WeakMap<Scope, Inner>();

const items = (node: Node, key: string): Node[] => {
  const value = node[key];
  return Array.isArray(value) ? listed(node, key, value).filter(isNode) : [];
};

const child = (node: Node, key: string): Node | undefined => {
  const value = standIn(node[key]);
  return isNode(value) ? value : undefined;
};

const nameOf = (node: Node | undefined): string | undefined => {
  if (node === undefined) return undefined;
  if (node.type === 'Identifier' || node.type === 'JSXIdentifier')
    return String(node['name']);
  if (node.type === 'Literal' && typeof node['value'] === 'string')
    return node['value'];
  return undefined;
};

function leftmost(node: unknown): Node | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === 'Identifier') return node;
  if (node.type === 'TSQualifiedName') return leftmost(node['left']);
  return undefined;
}

/** The binding identifiers of a pattern. */
function patternIds(pattern: unknown, out: Node[] = []): Node[] {
  const p = standIn(pattern);
  if (!isNode(p)) return out;
  switch (p.type) {
    case 'Identifier':
      out.push(p);
      break;
    case 'ObjectPattern':
      for (const prop of items(p, 'properties'))
        patternIds(
          prop.type === 'RestElement' ? prop['argument'] : prop['value'],
          out,
        );
      break;
    case 'ArrayPattern':
      for (const element of items(p, 'elements')) patternIds(element, out);
      break;
    case 'RestElement':
      patternIds(p['argument'], out);
      break;
    case 'AssignmentPattern':
      patternIds(p['left'], out);
      break;
    case 'TSParameterProperty':
      patternIds(p['parameter'], out);
      break;
  }
  return out;
}

export function patternNames(pattern: unknown): string[] {
  return patternIds(pattern).map((id) => String(id['name']));
}

/** The names a statement itself declares in the scope it stands in. */
function ownDeclarations(statement: Node): Declared[] {
  const exported =
    statement.type === 'ExportNamedDeclaration' ||
    statement.type === 'ExportDefaultDeclaration';
  const s = exported ? child(statement, 'declaration') : statement;
  if (s === undefined) return [];
  const one = (id: Node | undefined, kind: Kind): Declared[] => {
    const name = nameOf(id);
    return name === undefined ? [] : [{ name, kind, node: s, id }];
  };
  switch (s.type) {
    case 'VariableDeclaration': {
      const k = s['kind'];
      const kind: Kind =
        k === 'const' || k === 'let' || k === 'var' ? k : 'other';
      return items(s, 'declarations').flatMap((d) =>
        patternIds(d['id']).map((id) => ({
          name: String(id['name']),
          kind,
          node: d,
          id,
        })),
      );
    }
    case 'FunctionDeclaration':
      return one(child(s, 'id'), 'function');
    case 'ClassDeclaration':
      return one(child(s, 'id'), 'class');
    case 'TSEnumDeclaration':
    case 'TSImportEqualsDeclaration':
      return one(child(s, 'id'), 'other');
    case 'TSModuleDeclaration':
      return one(leftmost(s['id']), 'other');
  }
  return [];
}

/** `var` declarators reached through statements only, never into a function or class. */
function hoisted(statement: unknown, out: Node[]): Node[] {
  if (!isNode(statement)) return out;
  const each = (key: string) => {
    for (const item of items(statement, key)) hoisted(item, out);
  };
  const one = (key: string) => hoisted(statement[key], out);
  switch (statement.type) {
    case 'VariableDeclaration':
      if (statement['kind'] === 'var')
        out.push(...items(statement, 'declarations'));
      break;
    case 'ExportNamedDeclaration':
      one('declaration');
      break;
    case 'BlockStatement':
      each('body');
      break;
    case 'IfStatement':
      one('consequent');
      one('alternate');
      break;
    case 'ForStatement':
      one('init');
      one('body');
      break;
    case 'ForInStatement':
    case 'ForOfStatement':
      one('left');
      one('body');
      break;
    case 'WhileStatement':
    case 'DoWhileStatement':
    case 'LabeledStatement':
    case 'WithStatement':
      one('body');
      break;
    case 'TryStatement': {
      one('block');
      const handler = statement['handler'];
      if (isNode(handler)) hoisted(handler['body'], out);
      one('finalizer');
      break;
    }
    case 'SwitchStatement':
      for (const c of items(statement, 'cases'))
        for (const s of items(c, 'consequent')) hoisted(s, out);
      break;
  }
  return out;
}

const varNames = (statements: Node[]) =>
  statements.flatMap((s) => hoisted(s, [])).flatMap((d) => patternIds(d['id']));

const blockNames = (statements: Node[]) =>
  statements
    .flatMap(ownDeclarations)
    .filter((d) => d.kind !== 'var')
    .flatMap((d) => d.id ?? []);

const functionNames = (statements: Node[]) => [
  ...blockNames(statements),
  ...varNames(statements),
];

/** A scope of names, each with the identifier that declares it (none for an implicit `arguments`); the first declaration wins. */
const lex = (
  parent: Lex,
  names: Iterable<Node | string>,
  lean = false,
): Lex => {
  const map = new Map<string, Node | undefined>();
  for (const entry of names) {
    const name = typeof entry === 'string' ? entry : nameOf(entry);
    if (name !== undefined && !map.has(name))
      map.set(name, typeof entry === 'string' ? undefined : entry);
  }
  return { parent, names: map, lean, module: false };
};

const isIntrinsic = (name: string) => /^[a-z]/.test(name) || name.includes('-');

class Walk {
  readonly resolved = new WeakMap<object, Resolution>();
  readonly declaring = new WeakMap<object, Node>();
  readonly assignedNames = new Set<string>();

  constructor(
    private readonly bindings: Map<string, Binding>,
    private readonly read: CompilerRead,
  ) {}

  resolveName(
    name: string,
    at: Lex,
  ): { resolution: Resolution; declaring?: Node } {
    let local = false;
    let lean = false;
    let declaring: Node | undefined;
    for (let s: Lex | undefined = at; s && !s.module; s = s.parent) {
      if (s.lean) lean = true;
      if (!local && s.names.has(name)) {
        local = true;
        declaring = s.names.get(name);
      }
    }
    const binding = this.bindings.get(name);
    if (binding && (lean || !local)) return { resolution: binding };
    if (local)
      return lean
        ? { resolution: 'local' }
        : { resolution: 'local', declaring };
    return { resolution: { k: 'global', name } };
  }

  ref(id: Node, at: Lex) {
    const name = nameOf(id);
    if (name === undefined) return;
    const { resolution, declaring } = this.resolveName(name, at);
    this.resolved.set(id, resolution);
    if (declaring) this.declaring.set(id, declaring);
  }

  /** Types a compiler reads: only the names they refer to are references. */
  types(value: unknown, at: Lex) {
    if (Array.isArray(value)) {
      for (const item of value) this.types(item, at);
      return;
    }
    if (!isNode(value)) return;
    if (value.type === 'TSTypeReference' || value.type === 'TSTypeQuery') {
      const head = leftmost(
        value.type === 'TSTypeReference'
          ? value['typeName']
          : value['exprName'],
      );
      if (head) this.ref(head, at);
    }
    for (const [key, field] of Object.entries(value))
      if (!POSITIONS.has(key) && key !== 'typeName' && key !== 'exprName')
        this.types(field, at);
  }

  keptType(node: Node, field: string, typeLex: Lex) {
    if (this.read.get(node)?.has(field)) this.types(node[field], typeLex);
  }

  decorators(node: unknown, at: Lex, typeLex: Lex) {
    if (!isNode(node)) return;
    for (const d of items(node, 'decorators')) this.walk(d, at, typeLex);
    if (node.type === 'TSParameterProperty')
      this.decorators(node['parameter'], at, typeLex);
  }

  pattern(p: unknown, at: Lex, typeLex: Lex, assign: boolean) {
    const n = standIn(p);
    if (!isNode(n)) return;
    this.keptType(n, 'typeAnnotation', typeLex);
    switch (n.type) {
      case 'Identifier':
        if (assign) {
          this.assignedNames.add(String(n['name']));
          this.ref(n, at);
        }
        return;
      case 'ObjectPattern':
        for (const prop of items(n, 'properties')) {
          if (prop.type === 'RestElement') {
            this.pattern(prop['argument'], at, typeLex, assign);
            continue;
          }
          if (prop['computed'] === true) this.walk(prop['key'], at, typeLex);
          this.pattern(prop['value'], at, typeLex, assign);
        }
        return;
      case 'ArrayPattern':
        for (const element of items(n, 'elements'))
          this.pattern(element, at, typeLex, assign);
        return;
      case 'RestElement':
        this.pattern(n['argument'], at, typeLex, assign);
        return;
      case 'AssignmentPattern':
        this.pattern(n['left'], at, typeLex, assign);
        this.walk(n['right'], at, typeLex);
        return;
      case 'TSParameterProperty':
        this.pattern(n['parameter'], at, typeLex, assign);
        return;
    }
    this.walk(n, at, typeLex);
  }

  statements(list: Node[], at: Lex, typeLex: Lex) {
    for (const s of list) this.walk(s, at, typeLex);
  }

  fn(node: Node, at: Lex, typeLex: Lex) {
    const params = items(node, 'params');
    for (const p of params) this.decorators(p, at, typeLex);
    const names: Array<Node | string> = params.flatMap((p) => patternIds(p));
    const own =
      node.type === 'FunctionExpression' ? child(node, 'id') : undefined;
    if (own !== undefined) names.push(own);
    if (node.type !== 'ArrowFunctionExpression') names.push('arguments');
    const paramLex = lex(at, names);
    for (const p of params) this.pattern(p, paramLex, typeLex, false);
    this.keptType(node, 'returnType', typeLex);
    const body = child(node, 'body');
    if (body?.type === 'BlockStatement') {
      const list = items(body, 'body');
      this.statements(list, lex(paramLex, functionNames(list)), typeLex);
    } else if (body) this.walk(body, lex(paramLex, []), typeLex);
  }

  klass(node: Node, at: Lex) {
    this.decorators(node, at, at);
    // A declaration's own name inside it is the declaration's binding; only an expression's is its own.
    const own = node.type === 'ClassExpression' ? child(node, 'id') : undefined;
    const classLex = lex(at, own === undefined ? [] : [own]);
    this.walk(node['superClass'], classLex, classLex);
    const body = child(node, 'body');
    for (const member of body ? items(body, 'body') : []) {
      this.decorators(member, classLex, classLex);
      if (member['computed'] === true)
        this.walk(member['key'], classLex, classLex);
      const value = child(member, 'value');
      switch (member.type) {
        case 'MethodDefinition':
          if (value) this.fn(value, classLex, classLex);
          break;
        case 'PropertyDefinition':
        case 'AccessorProperty':
          this.keptType(member, 'typeAnnotation', classLex);
          this.walk(value, lex(classLex, []), classLex);
          break;
        case 'StaticBlock': {
          const list = items(member, 'body');
          this.statements(list, lex(classLex, functionNames(list)), classLex);
          break;
        }
        default:
          this.fields(member, classLex, classLex, ['key', 'decorators']);
      }
    }
  }

  jsxName(name: unknown, at: Lex) {
    if (!isNode(name)) return;
    if (name.type === 'JSXIdentifier') {
      if (!isIntrinsic(String(name['name']))) this.ref(name, at);
      return;
    }
    if (name.type === 'JSXMemberExpression') {
      let object: unknown = name['object'];
      while (isNode(object) && object.type === 'JSXMemberExpression')
        object = object['object'];
      if (
        isNode(object) &&
        object.type === 'JSXIdentifier' &&
        object['name'] !== 'this'
      )
        this.ref(object, at);
    }
  }

  fields(node: Node, at: Lex, typeLex: Lex, skip: string[] = []) {
    for (const field of normalFields(node, this.read)) {
      if (skip.includes(field.key)) continue;
      if (field.raw) this.types(field.value, typeLex);
      else this.walk(field.value, at, typeLex);
    }
  }

  forHead(node: Node, at: Lex, typeLex: Lex) {
    const left = child(node, node.type === 'ForStatement' ? 'init' : 'left');
    const lexical =
      left?.type === 'VariableDeclaration' && left['kind'] !== 'var';
    const head = lex(at, lexical && left ? blockNames([left]) : []);
    if (node.type === 'ForStatement') {
      this.walk(left, head, typeLex);
      this.walk(node['test'], head, typeLex);
      this.walk(node['update'], head, typeLex);
    } else {
      this.walk(node['right'], head, typeLex);
      if (left?.type === 'VariableDeclaration') {
        for (const d of items(left, 'declarations')) {
          for (const name of patternNames(d['id']))
            this.assignedNames.add(name);
          this.pattern(d['id'], head, typeLex, false);
        }
      } else this.pattern(left, head, typeLex, true);
    }
    this.walk(node['body'], head, typeLex);
  }

  walk(value: unknown, at: Lex, typeLex: Lex): void {
    if (Array.isArray(value)) {
      for (const item of value) this.walk(item, at, typeLex);
      return;
    }
    const node = standIn(value);
    if (!isNode(node)) return;
    switch (node.type) {
      case 'Identifier':
        return this.ref(node, at);
      case 'JSXIdentifier':
      case 'MetaProperty':
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'BreakStatement':
      case 'ContinueStatement':
      case 'PrivateIdentifier':
        return;
      case 'MemberExpression':
        this.walk(node['object'], at, typeLex);
        if (node['computed'] === true) this.walk(node['property'], at, typeLex);
        return;
      case 'Property':
        if (node['computed'] === true) this.walk(node['key'], at, typeLex);
        return this.walk(node['value'], at, typeLex);
      case 'LabeledStatement':
        return this.walk(node['body'], at, typeLex);
      case 'ExportNamedDeclaration':
        this.walk(node['declaration'], at, typeLex);
        if (node['source'] === null || node['source'] === undefined)
          for (const s of items(node, 'specifiers')) {
            const local = child(s, 'local');
            if (local?.type === 'Identifier') this.ref(local, at);
          }
        return;
      case 'VariableDeclaration':
        for (const d of items(node, 'declarations')) {
          this.pattern(d['id'], at, typeLex, false);
          this.walk(d['init'], at, typeLex);
        }
        return;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        return this.fn(node, at, typeLex);
      case 'ClassDeclaration':
      case 'ClassExpression':
        return this.klass(node, at);
      case 'BlockStatement': {
        const list = items(node, 'body');
        return this.statements(list, lex(at, blockNames(list)), typeLex);
      }
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
        return this.forHead(node, at, typeLex);
      case 'SwitchStatement': {
        this.walk(node['discriminant'], at, typeLex);
        const cases = items(node, 'cases');
        const caseLex = lex(
          at,
          blockNames(cases.flatMap((c) => items(c, 'consequent'))),
        );
        for (const c of cases) {
          this.walk(c['test'], caseLex, typeLex);
          this.statements(items(c, 'consequent'), caseLex, typeLex);
        }
        return;
      }
      case 'CatchClause': {
        const catchLex = lex(at, patternIds(node['param']));
        this.pattern(node['param'], catchLex, typeLex, false);
        return this.walk(node['body'], catchLex, typeLex);
      }
      case 'WithStatement':
        this.walk(node['object'], at, typeLex);
        return this.walk(node['body'], lex(at, [], true), typeLex);
      case 'AssignmentExpression':
        this.pattern(node['left'], at, typeLex, true);
        return this.walk(node['right'], at, typeLex);
      case 'UpdateExpression':
        return this.pattern(node['argument'], at, typeLex, true);
      case 'TSModuleDeclaration': {
        const body = child(node, 'body');
        if (body?.type !== 'TSModuleBlock') return this.walk(body, at, typeLex);
        const list = items(body, 'body');
        return this.statements(
          list,
          lex(at, functionNames(list), true),
          typeLex,
        );
      }
      case 'TSEnumDeclaration': {
        const body = child(node, 'body');
        const members = body ? items(body, 'members') : [];
        const names = members.flatMap((m) => child(m, 'id') ?? []);
        const enumLex = lex(at, names);
        for (const m of members) this.walk(m['initializer'], enumLex, typeLex);
        return;
      }
      case 'TSImportEqualsDeclaration': {
        const head = leftmost(node['moduleReference']);
        if (head) this.ref(head, at);
        return;
      }
      case 'JSXElement': {
        const opening = child(node, 'openingElement');
        if (opening) {
          this.jsxName(opening['name'], at);
          for (const attribute of items(opening, 'attributes'))
            this.walk(
              attribute.type === 'JSXSpreadAttribute'
                ? attribute['argument']
                : attribute['value'],
              at,
              typeLex,
            );
        }
        const closing = child(node, 'closingElement');
        if (closing) this.jsxName(closing['name'], at);
        return this.walk(node['children'], at, typeLex);
      }
    }
    this.fields(node, at, typeLex);
  }
}

const hasJsx = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(hasJsx);
  if (typeof value !== 'object' || value === null) return false;
  if (
    isNode(value) &&
    (value.type === 'JSXElement' || value.type === 'JSXFragment')
  )
    return true;
  return Object.entries(value).some(
    ([key, field]) => !POSITIONS.has(key) && hasJsx(field),
  );
};

function moduleBindings(body: Node[]) {
  const entries = new Map<string, Binding[]>();
  const declared = new Map<string, Node[]>();
  const add = (binding: Binding, node: Node) => {
    const name = binding.k === 'import' ? binding.local : binding.name;
    entries.set(name, [...(entries.get(name) ?? []), binding]);
    declared.set(name, [...(declared.get(name) ?? []), node]);
  };
  body.forEach((statement, at) => {
    if (statement.type === 'ImportDeclaration') {
      const from = nameOf(child(statement, 'source')) ?? '';
      for (const s of items(statement, 'specifiers')) {
        if (s['importKind'] === 'type') continue;
        const local = nameOf(child(s, 'local'));
        if (local === undefined) continue;
        const imported =
          s.type === 'ImportDefaultSpecifier'
            ? 'default'
            : s.type === 'ImportNamespaceSpecifier'
              ? '*'
              : (nameOf(child(s, 'imported')) ?? local);
        add({ k: 'import', local, from, imported }, s);
      }
    }
    for (const d of ownDeclarations(statement))
      add({ k: 'top', name: d.name, kind: d.kind, at }, d.node);
    if (
      statement.type !== 'VariableDeclaration' &&
      statement.type !== 'ExportNamedDeclaration'
    )
      for (const d of hoisted(statement, []))
        for (const name of patternNames(d['id']))
          add({ k: 'top', name, kind: 'var', at }, d);
  });
  const bindings = new Map<string, Binding>();
  for (const [name, list] of entries) {
    const [first] = list;
    if (first === undefined) continue;
    if (list.length === 1) bindings.set(name, first);
    else {
      const at = Math.min(...list.map((b) => (b.k === 'top' ? b.at : 0)));
      bindings.set(name, { k: 'top', name, kind: 'other', at });
    }
  }
  return { bindings, declared };
}

export function scope(parsed: Parsed): Scope {
  const program = parsed.program as unknown as Node;
  const body = items(program, 'body');
  const { bindings, declared } = moduleBindings(body);
  const walk = new Walk(bindings, compilerReadTypes(program));
  const moduleLex: Lex = {
    parent: undefined,
    names: new Map([...bindings.keys()].map((name) => [name, undefined])),
    lean: false,
    module: true,
  };
  walk.statements(body, moduleLex, moduleLex);
  const result: Scope = {
    bindings,
    resolve: (identifier) => walk.resolved.get(identifier),
    assigned: (name) => walk.assignedNames.has(name),
    jsx: hasJsx,
    local: (identifier) =>
      walk.resolved.get(identifier) === 'local'
        ? walk.declaring.get(identifier)
        : undefined,
  };
  inner.set(result, { body, declared });
  return result;
}

/** The nodes that declare a module-level name: a declarator, a class, a function, an enum, a namespace, an import specifier. */
export function declaredBy(s: Scope, name: string): Node[] {
  return inner.get(s)?.declared.get(name) ?? [];
}

/** The index of the top-level statement of the normalized body that holds the node. */
export function statementAt(s: Scope, node: object): number | undefined {
  const start = (node as Node)['start'];
  if (typeof start !== 'number') return undefined;
  const body = inner.get(s)?.body ?? [];
  const at = body.findIndex(
    (st) =>
      typeof st['start'] === 'number' &&
      typeof st['end'] === 'number' &&
      st['start'] <= start &&
      start < st['end'],
  );
  return at < 0 ? undefined : at;
}
