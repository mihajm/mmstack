export type Fields = Record<string, unknown>;
export type Node = Fields & { type: string };

export const POSITIONS: ReadonlySet<string> = new Set([
  'start',
  'end',
  'range',
  'loc',
]);

export const FUNCTIONS: ReadonlySet<string> = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

const FUNCTION_LIKE = new Set([
  ...FUNCTIONS,
  'TSDeclareFunction',
  'TSEmptyBodyFunctionExpression',
]);

export const TYPE_WRAPPERS: ReadonlySet<string> = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'TSNonNullExpression',
  'TSInstantiationExpression',
]);

export const CLASSES: ReadonlySet<string> = new Set([
  'ClassDeclaration',
  'ClassExpression',
]);

const CLASS_MEMBERS = new Set([
  'PropertyDefinition',
  'MethodDefinition',
  'AccessorProperty',
  'TSAbstractPropertyDefinition',
  'TSAbstractMethodDefinition',
  'TSAbstractAccessorProperty',
  'TSIndexSignature',
]);

const CLASS_MEMBER_FLAGS = new Set([
  'accessibility',
  'readonly',
  'override',
  'optional',
  'definite',
]);

const PATTERNS = new Set([
  'Identifier',
  'ObjectPattern',
  'ArrayPattern',
  'AssignmentPattern',
  'RestElement',
]);

const TYPE_FIELDS = new Set([
  'typeAnnotation',
  'typeParameters',
  'typeArguments',
  'superTypeArguments',
]);

/** Nodes named `TS...` that hold code or declare a value, not a type. */
const VALUE_TS_NODES = new Set([
  ...TYPE_WRAPPERS,
  'TSDeclareFunction',
  'TSEmptyBodyFunctionExpression',
  'TSParameterProperty',
  'TSAbstractPropertyDefinition',
  'TSAbstractMethodDefinition',
  'TSAbstractAccessorProperty',
  'TSIndexSignature',
  'TSEnumDeclaration',
  'TSEnumBody',
  'TSEnumMember',
  'TSModuleDeclaration',
  'TSModuleBlock',
  'TSImportEqualsDeclaration',
  'TSExternalModuleReference',
  'TSExportAssignment',
  'TSNamespaceExportDeclaration',
]);

const REMOVED_DECLARATIONS = new Set([
  'TSInterfaceDeclaration',
  'TSTypeAliasDeclaration',
  'TSDeclareFunction',
]);

export const isNode = (value: unknown): value is Node =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Fields)['type'] === 'string';

export const isTypeNode = (type: string): boolean =>
  type.startsWith('TS') && !VALUE_TS_NODES.has(type);

export const decorated = (value: unknown): boolean =>
  isNode(value) &&
  Array.isArray(value['decorators']) &&
  value['decorators'].length > 0;

const leftOutByType = new Map<string, Map<string, boolean>>();

/** A field the normalized tree does not have: positions, a literal's text, and types. */
export function leftOut(node: Fields, key: string): boolean {
  if (POSITIONS.has(key)) return true;
  const type = node['type'];
  if (typeof type !== 'string') return false;
  if (type === 'Literal') {
    if (key === 'raw') return true;
    if (key === 'value' && node['regex'] !== undefined) return true;
  }
  let byKey = leftOutByType.get(type);
  if (byKey === undefined) {
    byKey = new Map();
    leftOutByType.set(type, byKey);
  }
  let out = byKey.get(key);
  if (out === undefined) {
    out = leftOutOfType(type, key);
    byKey.set(key, out);
  }
  return out;
}

/** The part of `leftOut` that depends on the node's type and the key alone. */
function leftOutOfType(type: string, key: string): boolean {
  if (TYPE_FIELDS.has(key) && !isTypeNode(type)) return true;
  if (key === 'returnType' && FUNCTION_LIKE.has(type)) return true;
  if (CLASSES.has(type) && (key === 'implements' || key === 'abstract'))
    return true;
  if (CLASS_MEMBERS.has(type) && CLASS_MEMBER_FLAGS.has(key)) return true;
  if (PATTERNS.has(type) && key === 'optional') return true;
  if (type === 'VariableDeclarator' && key === 'definite') return true;
  return false;
}

export function removedFromList(item: unknown): boolean {
  if (!isNode(item)) return false;
  const type = item.type;
  if (REMOVED_DECLARATIONS.has(type)) return true;
  if (item['declare'] === true) return true;
  if (type === 'ImportDeclaration' || type === 'ImportSpecifier')
    return item['importKind'] === 'type';
  if (type === 'ExportAllDeclaration' || type === 'ExportSpecifier')
    return item['exportKind'] === 'type';
  if (type === 'TSImportEqualsDeclaration')
    return item['importKind'] === 'type';
  if (type === 'ExportNamedDeclaration')
    return (
      item['exportKind'] === 'type' || removedFromList(item['declaration'])
    );
  if (type === 'ExportDefaultDeclaration')
    return removedFromList(item['declaration']);
  return false;
}

export function removedFromClassBody(member: unknown): boolean {
  if (!isNode(member)) return false;
  const type = member.type;
  if (
    type === 'TSIndexSignature' ||
    type === 'TSAbstractPropertyDefinition' ||
    type === 'TSAbstractAccessorProperty'
  )
    return true;
  if (type === 'MethodDefinition' || type === 'TSAbstractMethodDefinition') {
    const fn = member['value'];
    return isNode(fn) && (fn['body'] === null || fn['body'] === undefined);
  }
  return false;
}

const isThisParameter = (param: unknown) =>
  isNode(param) && param.type === 'Identifier' && param['name'] === 'this';

/** The items of a list field that the normalized tree keeps. */
export function listed(node: Fields, key: string, items: unknown[]): unknown[] {
  // Type specifiers decide whether a re-export is kept, so its source loads.
  const reExport =
    node['type'] === 'ExportNamedDeclaration' && isNode(node['source']);
  // An import of type specifiers only is dropped whole without `verbatimModuleSyntax`: it must not write like `import {}`.
  if (
    node['type'] === 'ImportDeclaration' &&
    key === 'specifiers' &&
    items.length > 0 &&
    items.every(removedFromList)
  )
    return items;
  const keep = (item: unknown) =>
    (reExport && isNode(item) && item.type === 'ExportSpecifier') ||
    !removedFromList(item);
  let kept = items.every(keep) ? items : items.filter(keep);
  if (
    node['type'] === 'ClassBody' &&
    key === 'body' &&
    kept.some(removedFromClassBody)
  )
    kept = kept.filter((member) => !removedFromClassBody(member));
  if (
    key === 'params' &&
    FUNCTION_LIKE.has(String(node['type'])) &&
    isThisParameter(kept[0])
  )
    kept = kept.slice(1);
  return kept;
}

/** What stands in the tree for a type wrapper: `x as T` is `x`. */
export function standIn(value: unknown): unknown {
  let node = value;
  while (isNode(node) && TYPE_WRAPPERS.has(node.type))
    node = node['expression'];
  return node;
}

function typeHolders(param: unknown): Node[] {
  if (!isNode(param)) return [];
  if (param.type === 'TSParameterProperty')
    return typeHolders(param['parameter']);
  if (param.type === 'AssignmentPattern' && isNode(param['left']))
    return [param, param['left']];
  return [param];
}

function memberParams(member: Node): unknown[] {
  const fn = member['value'];
  if (!isNode(fn) || !FUNCTION_LIKE.has(fn.type)) return [];
  const params = fn['params'];
  return Array.isArray(params) ? params : [];
}

function classMembers(node: Node): unknown[] {
  const body = node['body'];
  const members = isNode(body) ? body['body'] : undefined;
  return Array.isArray(members) ? members : [];
}

/** A member with a decorator of its own or on one of its parameters. */
export const decoratedMember = (member: unknown): boolean =>
  isNode(member) && (decorated(member) || memberParams(member).some(decorated));

export function isDecoratedClass(node: Node): boolean {
  if (decorated(node)) return true;
  return classMembers(node).some(decoratedMember);
}

export type CompilerRead = WeakMap<object, Set<string>>;

const compilerReads = new WeakMap<object, CompilerRead>();

/** The type fields of a decorated class that a compiler reads, per node. */
export function compilerReadTypes(program: object): CompilerRead {
  const known = compilerReads.get(program);
  if (known !== undefined) return known;
  const kept: CompilerRead = new WeakMap();
  const mark = (node: Node, key: string) => {
    const keys = kept.get(node) ?? new Set<string>();
    keys.add(key);
    kept.set(node, keys);
  };
  const markParams = (member: Node) => {
    for (const param of memberParams(member))
      for (const holder of typeHolders(param)) mark(holder, 'typeAnnotation');
  };
  const markClass = (node: Node) => {
    for (const member of classMembers(node)) {
      if (!isNode(member)) continue;
      if (member['kind'] === 'constructor') markParams(member);
      if (!decoratedMember(member)) continue;
      const fn = member['value'];
      if (isNode(fn) && FUNCTION_LIKE.has(fn.type)) {
        mark(fn, 'returnType');
        markParams(member);
      } else mark(member, 'typeAnnotation');
    }
  };
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    if (isNode(value) && CLASSES.has(value.type) && isDecoratedClass(value))
      markClass(value);
    for (const key in value) {
      const field = (value as Fields)[key];
      if (typeof field === 'object' && field !== null && !POSITIONS.has(key))
        visit(field);
    }
  };
  visit(program);
  compilerReads.set(program, kept);
  return kept;
}

const isWrapper = (item: unknown) =>
  isNode(item) && TYPE_WRAPPERS.has(item.type);

const seenThrough = (items: unknown[]) =>
  items.some(isWrapper) ? items.map(standIn) : items;

/**
 * The fields of a node as the normalized tree has them: left-out fields gone
 * unless a compiler reads them, list items filtered, wrappers seen through.
 * `raw` is true for a field a compiler reads: inside it only positions go.
 */
export function normalFields(
  node: Fields,
  read: CompilerRead,
  raw = false,
): Array<{ key: string; value: unknown; raw: boolean }> {
  const out: Array<{ key: string; value: unknown; raw: boolean }> = [];
  const reads = raw ? undefined : read.get(node);
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (value === undefined) continue;
    if (raw) {
      if (!POSITIONS.has(key)) out.push({ key, value, raw });
      continue;
    }
    const kept = reads?.has(key) === true;
    if (!kept && leftOut(node, key)) continue;
    const seen = kept
      ? value
      : Array.isArray(value)
        ? seenThrough(listed(node, key, value))
        : standIn(value);
    out.push({ key, value: seen, raw: kept });
  }
  return out;
}

/** Where a node stands: its nearest ancestor that is no type wrapper, and the field of that ancestor. */
export type Holder = { parent: Node; key: string };

export type Unmarked = 'read-as-text' | 'pattern' | 'anonymous';

const DESTRUCTURING = new Set(['ObjectPattern', 'ArrayPattern']);

export const isAnonymous = (value: unknown): boolean => {
  const v = standIn(value);
  if (!isNode(v)) return false;
  if (v.type === 'ArrowFunctionExpression') return true;
  return (
    (v.type === 'FunctionExpression' || v.type === 'ClassExpression') &&
    !isNode(v['id'])
  );
};

/**
 * A function vitest may read as text to find fixture names: written in place as
 * an argument of a call, a property value of an object literal, or with an
 * object pattern as its first parameter, with or without a default of its own.
 */
export function readAsText(fn: Node, holder: Holder | undefined): boolean {
  if (holder?.parent.type === 'CallExpression' && holder.key === 'arguments')
    return true;
  if (holder?.parent.type === 'Property' && holder.key === 'value') return true;
  const params = fn['params'];
  const [first] = Array.isArray(params) ? listed(fn, 'params', params) : [];
  if (!isNode(first)) return false;
  const left = first.type === 'AssignmentPattern' ? first['left'] : first;
  return isNode(left) && left.type === 'ObjectPattern';
}

/** Why a parameter default gets no marker, or `undefined` when it gets one. */
export function unmarkedDefault(
  def: Node,
  fnReadAsText: boolean,
): Unmarked | undefined {
  if (fnReadAsText) return 'read-as-text';
  const left = standIn(def['left']);
  if (isNode(left) && DESTRUCTURING.has(left.type)) return 'pattern';
  if (isAnonymous(def['right'])) return 'anonymous';
  return undefined;
}

/** The holder of every node of the tree, type wrappers seen through. */
export function holders(program: object): WeakMap<object, Holder> {
  const out = new WeakMap<object, Holder>();
  const visit = (node: Node, holder: Holder) => {
    const wrapper = TYPE_WRAPPERS.has(node.type);
    for (const key in node) {
      const field = node[key];
      if (typeof field !== 'object' || field === null || POSITIONS.has(key))
        continue;
      const own = wrapper ? holder : { parent: node, key };
      if (Array.isArray(field)) {
        for (const child of field) {
          if (!isNode(child)) continue;
          out.set(child, own);
          visit(child, own);
        }
      } else if (isNode(field)) {
        out.set(field, own);
        visit(field, own);
      }
    }
  };
  if (isNode(program)) visit(program, { parent: program, key: '' });
  return out;
}
