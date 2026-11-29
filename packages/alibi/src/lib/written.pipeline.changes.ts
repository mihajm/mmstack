import { format } from 'oxfmt';
import { parseSync } from 'vite';

export type Node = {
  type: string;
  start: number;
  end: number;
  [field: string]: unknown;
};
export type Edit = { start: number; end: number; text: string };
export type Change = {
  family: string;
  kind: string;
  edits: Edit[];
  tags: string[];
};
type Visit = (
  node: Node,
  parent: Node | undefined,
  key: string,
) => boolean | void;

export const TYPE_FIELDS = new Set([
  'typeAnnotation',
  'returnType',
  'typeParameters',
  'typeArguments',
  'superTypeArguments',
  'implements',
]);

export function tree(path: string, text: string) {
  const lang = path.endsWith('.tsx') ? 'tsx' : 'ts';
  const result = parseSync(path, text, {
    lang,
    astType: 'ts',
    preserveParens: false,
  });
  return {
    program: result.program as unknown as Node,
    comments: result.comments as {
      type: 'Line' | 'Block';
      value: string;
      start: number;
      end: number;
    }[],
    ok: result.errors.length === 0,
  };
}

function isNode(value: unknown): value is Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Node).type === 'string'
  );
}

export function visit(root: Node, fn: Visit, parent?: Node, key = ''): void {
  if (fn(root, parent, key) === false) return;
  for (const [field, value] of Object.entries(root)) {
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) visit(item, fn, root, field);
    } else if (isNode(value)) visit(value, fn, root, field);
  }
}

export function valueNodes(
  root: Node,
  fn: (node: Node, parent: Node | undefined, key: string) => void,
): void {
  visit(root, (node, parent, key) => {
    if (TYPE_FIELDS.has(key)) return false;
    fn(node, parent, key);
    return !/^(TSInterfaceDeclaration|TSTypeAliasDeclaration|TSIndexSignature)$/.test(
      node.type,
    );
  });
}

export function apply(text: string, edits: readonly Edit[]): string {
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Edit[] = [];
  for (const edit of sorted) {
    const last = merged[merged.length - 1];
    if (last && edit.start < last.end) {
      if (edit.end <= last.end) continue;
      if (last.text === '' && edit.text === '') {
        last.end = edit.end;
        continue;
      }
      throw new Error(
        `overlapping edits ${last.start}-${last.end} and ${edit.start}-${edit.end}`,
      );
    }
    merged.push({ ...edit });
  }
  let out = '';
  let at = 0;
  for (const edit of merged) {
    out += text.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  return out + text.slice(at);
}

export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedOf(path: string, salt: number): number {
  let h = 0x811c9dc5 ^ salt;
  for (let i = 0; i < path.length; i++)
    h = Math.imul(h ^ path.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

export function pick<T>(
  items: readonly T[],
  count: number,
  random: () => number,
): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }
  return copy.slice(0, count);
}

const MARKERS = [
  ['@', '__PURE__'],
  ['#', '__PURE__'],
  ['@', '__NO_SIDE_EFFECTS__'],
  ['#', '__NO_SIDE_EFFECTS__'],
  ['@', 'vitest-environment'],
  ['@', 'jest-environment'],
  ['@', 'module-tag'],
  ['@', 'jsx'],
  ['', 'alibi-always-run'],
].map(([a, b]) => `${a}${b}`);

export function isKept(value: string): boolean {
  return MARKERS.some((marker) => value.includes(marker));
}

export const KEPT_COMMENTS = MARKERS.map((marker) =>
  marker.includes('environment') ||
  marker.includes('tag') ||
  marker.endsWith('jsx')
    ? `/** ${marker} node */`
    : `/* ${marker} */`,
);

const BREAKS = new RegExp(String.raw`[\n\r\u2028\u2029]`);

export function dropComments(path: string, text: string): Change | undefined {
  const { comments } = tree(path, text);
  const edits = comments
    .filter((comment) => !isKept(comment.value))
    .map((comment) => ({
      start: comment.start,
      end: comment.end,
      text: comment.type === 'Block' && BREAKS.test(comment.value) ? '\n' : ' ',
    }));
  return edits.length
    ? { family: 'comments', kind: 'drop-unkept', edits, tags: [] }
    : undefined;
}

export function dropKeptAlone(path: string, text: string): Change[] {
  return tree(path, text)
    .comments.filter((comment) => isKept(comment.value))
    .map((comment) => ({
      family: 'comments',
      kind: 'drop-kept',
      edits: [{ start: comment.start, end: comment.end, text: ' ' }],
      tags: ['kept-comment'],
    }));
}

export function keptPlaces(
  path: string,
  text: string,
  random: () => number,
): { place: string; at: number }[] {
  const { program } = tree(path, text);
  const found: Record<string, number[]> = {
    statement: [],
    call: [],
    member: [],
    parameter: [],
    type: [],
    interface: [],
  };
  visit(program, (node, parent, key) => {
    if (
      key === 'body' &&
      parent &&
      /^(Program|BlockStatement|TSModuleBlock|StaticBlock)$/.test(parent.type)
    ) {
      found['statement']?.push(node.start);
    }
    if (node.type === 'CallExpression' || node.type === 'NewExpression')
      found['call']?.push(node.start);
    if (parent?.type === 'ClassBody') found['member']?.push(node.start);
    if (
      key === 'params' &&
      Array.isArray(parent?.['params']) &&
      (parent['params'] as Node[])[0] === node
    ) {
      found['parameter']?.push(node.start);
    }
    if (node.type === 'TSTypeAnnotation') {
      const inner = node['typeAnnotation'] as Node;
      found['type']?.push(inner.start);
    }
    if (node.type === 'TSInterfaceBody')
      found['interface']?.push(node.start + 1);
    return undefined;
  });
  const places = [{ place: 'top', at: 0 }];
  for (const [place, offsets] of Object.entries(found)) {
    for (const at of pick(offsets, 1, random)) places.push({ place, at });
  }
  const statements = found['statement'] ?? [];
  for (const at of pick(statements, Math.max(0, 6 - places.length), random)) {
    places.push({ place: 'statement', at });
  }
  return places;
}

export const FORMATS = [
  {
    singleQuote: false,
    semi: false,
    printWidth: 40,
    trailingComma: 'none',
    arrowParens: 'avoid',
    bracketSpacing: false,
    embeddedLanguageFormatting: 'off',
  },
  {
    singleQuote: false,
    semi: true,
    printWidth: 160,
    trailingComma: 'es5',
    arrowParens: 'always',
    bracketSpacing: true,
    useTabs: true,
    embeddedLanguageFormatting: 'off',
  },
] as const;

export async function formatted(
  path: string,
  text: string,
  index: number,
): Promise<string | undefined> {
  const options = FORMATS[index];
  const result = await format(
    path,
    text,
    options as Parameters<typeof format>[2],
  );
  return result.errors.length ? undefined : result.code;
}

export type Deletion = {
  cls: string;
  what: string;
  edits: Edit[];
  tags: string[];
};

const STATEMENT_LISTS =
  /^(Program|BlockStatement|TSModuleBlock|StaticBlock|SwitchCase)$/;
const FUNCTIONS =
  /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|TSEmptyBodyFunctionExpression|TSDeclareFunction)$/;
const MEMBERS = /^(PropertyDefinition|MethodDefinition|AccessorProperty)$/;
const CLASSES = /^(ClassDeclaration|ClassExpression)$/;

function removedStatement(node: Node): boolean {
  if (
    /^(TSInterfaceDeclaration|TSTypeAliasDeclaration|TSDeclareFunction)$/.test(
      node.type,
    )
  )
    return true;
  if (node['declare'] === true) return true;
  if (
    node.type === 'ImportDeclaration' ||
    node.type === 'TSImportEqualsDeclaration'
  ) {
    return node['importKind'] === 'type';
  }
  if (
    (node.type === 'ExportNamedDeclaration' ||
      node.type === 'ExportAllDeclaration') &&
    node['exportKind'] === 'type'
  ) {
    return true;
  }
  const declaration = node['declaration'];
  if (
    /^Export(Named|Default)Declaration$/.test(node.type) &&
    isNode(declaration)
  )
    return removedStatement(declaration);
  return false;
}

function cut(start: number, end: number): Edit {
  return { start, end, text: '' };
}

function fromList(text: string, list: Node[], index: number): Edit {
  const node = list[index] as Node;
  const next = list[index + 1];
  const previous = list[index - 1];
  if (next) return cut(node.start, next.start);
  const comma = afterSpace(text, node.end);
  if (text[comma] === ',') return cut(node.start, comma + 1);
  if (previous) return cut(previous.end, node.end);
  return cut(node.start, node.end);
}

function word(
  text: string,
  from: number,
  to: number,
  name: string,
): Edit | undefined {
  const match = new RegExp(`\\b${name}\\b\\s*`).exec(text.slice(from, to));
  return match
    ? cut(from + match.index, from + match.index + match[0].length)
    : undefined;
}

function afterSpace(text: string, at: number): number {
  while (/\s/.test(text[at] ?? '')) at++;
  return at;
}

function beforeSpace(text: string, at: number): number {
  while (at > 0 && /\s/.test(text[at - 1] ?? '')) at--;
  return at;
}

function decoratedEnd(node: Node): number {
  const decorators = (node['decorators'] as Node[] | undefined) ?? [];
  return decorators.length
    ? (decorators[decorators.length - 1] as Node).end
    : node.start;
}

function keyStart(text: string, member: Node): number {
  const key = member['key'] as Node;
  return member['computed'] ? text.lastIndexOf('[', key.start) : key.start;
}

function keyEnd(text: string, member: Node): number {
  const key = member['key'] as Node;
  return member['computed'] ? text.indexOf(']', key.end) + 1 : key.end;
}

function paramsOf(fn: Node): Node[] {
  return (fn['params'] as Node[] | undefined) ?? [];
}

function hasDecorator(cls: Node): boolean {
  if (((cls['decorators'] as Node[] | undefined) ?? []).length) return true;
  const members = ((cls['body'] as Node)['body'] as Node[]) ?? [];
  return members.some((member) => {
    if (((member['decorators'] as Node[] | undefined) ?? []).length)
      return true;
    const value = member['value'];
    if (!isNode(value) || !FUNCTIONS.test(value.type)) return false;
    return paramsOf(value).some(
      (param) => ((param['decorators'] as Node[] | undefined) ?? []).length > 0,
    );
  });
}

function annotationOf(node: Node): Node | undefined {
  const inner =
    node.type === 'TSParameterProperty' ? (node['parameter'] as Node) : node;
  const target =
    inner.type === 'AssignmentPattern' ? (inner['left'] as Node) : inner;
  const annotation = target['typeAnnotation'];
  return isNode(annotation) ? annotation : undefined;
}

export function keptTypes(program: Node): Set<number> {
  const kept = new Set<number>();
  const add = (node: Node | undefined) => node && kept.add(node.start);
  visit(program, (cls) => {
    if (!CLASSES.test(cls.type) || !hasDecorator(cls)) return undefined;
    for (const member of ((cls['body'] as Node)['body'] as Node[]) ?? []) {
      const value = member['value'];
      const fn =
        isNode(value) && FUNCTIONS.test(value.type) ? value : undefined;
      if (member['kind'] === 'constructor' && fn)
        for (const param of paramsOf(fn)) add(annotationOf(param));
      const own = ((member['decorators'] as Node[] | undefined) ?? []).length;
      const onParams = fn
        ? paramsOf(fn).some(
            (param) =>
              ((param['decorators'] as Node[] | undefined) ?? []).length > 0,
          )
        : false;
      if (!own && !onParams) continue;
      add(annotationOf(member));
      if (fn) {
        add(fn['returnType'] as Node | undefined);
        for (const param of paramsOf(fn)) add(annotationOf(param));
      }
    }
    return undefined;
  });
  return kept;
}

export function deletions(path: string, text: string): Deletion[] {
  const { program } = tree(path, text);
  const kept = keptTypes(program);
  const out: Deletion[] = [];
  const push = (
    cls: string,
    what: string,
    edit: Edit | undefined,
    tags: string[] = [],
  ) => {
    if (edit && edit.end > edit.start)
      out.push({ cls, what, edits: [edit], tags });
  };
  valueNodes(program, (node, parent, key) => {
    for (const field of ['typeAnnotation', 'returnType']) {
      const annotation = node[field];
      if (isNode(annotation) && annotation.type === 'TSTypeAnnotation') {
        push(
          'a',
          `${node.type}.${field}`,
          cut(annotation.start, annotation.end),
          kept.has(annotation.start) ? ['kept-type'] : [],
        );
      }
    }
    for (const field of [
      'typeParameters',
      'typeArguments',
      'superTypeArguments',
    ]) {
      const params = node[field];
      if (isNode(params))
        push('b', `${node.type}.${field}`, cut(params.start, params.end));
    }
    const list = parent?.[key];
    if (
      Array.isArray(list) &&
      parent &&
      STATEMENT_LISTS.test(parent.type) &&
      removedStatement(node)
    ) {
      push('c', node.type, cut(node.start, node.end));
    }
    if (
      node.type === 'ImportDeclaration' ||
      node.type === 'ExportNamedDeclaration'
    ) {
      const specifiers = (node['specifiers'] as Node[]) ?? [];
      const flag =
        node.type === 'ImportDeclaration' ? 'importKind' : 'exportKind';
      const reExport =
        node.type === 'ExportNamedDeclaration' && isNode(node['source']);
      const allTyped =
        node.type === 'ImportDeclaration' &&
        specifiers.length > 0 &&
        specifiers.every((specifier) => specifier[flag] === 'type');
      if (node[flag] !== 'type' && !reExport && !allTyped) {
        specifiers.forEach((specifier, index) => {
          if (specifier[flag] === 'type')
            push('d', specifier.type, fromList(text, specifiers, index));
        });
      }
    }
    if (node.type === 'ClassBody') {
      for (const member of node['body'] as Node[]) {
        const value = member['value'];
        const bodiless =
          isNode(value) && FUNCTIONS.test(value.type) && value['body'] === null;
        if (
          member['declare'] === true ||
          member.type === 'TSIndexSignature' ||
          member.type.startsWith('TSAbstract') ||
          bodiless
        ) {
          push('e', member.type, cut(member.start, member.end));
        }
      }
    }
    if (/^TS(As|Satisfies)Expression$/.test(node.type)) {
      const type = node['typeAnnotation'] as Node;
      const keyword = node.type === 'TSAsExpression' ? 'as' : 'satisfies';
      const from = (node['expression'] as Node).end;
      const at = text.slice(from, type.start).lastIndexOf(keyword);
      if (at >= 0)
        push('f', node.type, cut(beforeSpace(text, from + at), node.end));
    }
    if (node.type === 'TSTypeAssertion') {
      const type = node['typeAnnotation'] as Node;
      push('f', node.type, cut(node.start, text.indexOf('>', type.end) + 1));
    }
    if (node.type === 'TSNonNullExpression' && text[node.end - 1] === '!')
      push('f', node.type, cut(node.end - 1, node.end));
    if (node.type === 'TSInstantiationExpression') {
      const args = node['typeArguments'] as Node;
      push('f', node.type, cut(args.start, args.end));
    }
    if (CLASSES.test(node.type)) {
      const impl = (node['implements'] as Node[] | undefined) ?? [];
      const first = impl[0];
      const last = impl[impl.length - 1];
      if (first && last)
        push(
          'g',
          'implements',
          cut(
            beforeSpace(text, text.lastIndexOf('implements', first.start)),
            last.end,
          ),
        );
      const id = node['id'];
      if (node['abstract'] === true) {
        push(
          'g',
          'abstract class',
          word(
            text,
            decoratedEnd(node),
            isNode(id) ? id.start : (node['body'] as Node).start,
            'abstract',
          ),
        );
      }
    }
    if (MEMBERS.test(node.type)) {
      const from = decoratedEnd(node);
      const to = keyStart(text, node);
      if (node['accessibility'])
        push(
          'g',
          'accessibility',
          word(text, from, to, String(node['accessibility'])),
        );
      if (node['readonly'] === true)
        push('g', 'readonly', word(text, from, to, 'readonly'));
      if (node['override'] === true)
        push('g', 'override', word(text, from, to, 'override'));
      const mark = afterSpace(text, keyEnd(text, node));
      if (node['optional'] === true && text[mark] === '?')
        push('g', 'member optional', cut(mark, mark + 1));
      if (node['definite'] === true && text[mark] === '!')
        push('g', 'member definite', cut(mark, mark + 1));
    }
    if (node.type === 'VariableDeclarator' && node['definite'] === true) {
      const id = node['id'] as Node;
      const at = id.start + String(id['name'] ?? '').length;
      if (text[at] === '!') push('g', 'declarator definite', cut(at, at + 1));
    }
    if (FUNCTIONS.test(node.type)) {
      const params = paramsOf(node);
      params.forEach((param, index) => {
        const inner =
          param.type === 'TSParameterProperty'
            ? (param['parameter'] as Node)
            : param;
        const target =
          inner.type === 'AssignmentPattern' ? (inner['left'] as Node) : inner;
        if (target['optional'] === true) {
          const annotation = target['typeAnnotation'];
          const at =
            beforeSpace(
              text,
              isNode(annotation) ? annotation.start : target.end,
            ) - 1;
          if (text[at] === '?')
            push('g', 'parameter optional', cut(at, at + 1));
        }
        if (
          index === 0 &&
          param.type === 'Identifier' &&
          param['name'] === 'this'
        ) {
          push('g', 'this parameter', fromList(text, params, 0));
        }
      });
    }
  });
  return out;
}

const OPERATORS: Record<string, string> = {
  '+': '-',
  '-': '+',
  '*': '/',
  '/': '*',
  '%': '*',
  '**': '*',
  '===': '!==',
  '!==': '===',
  '==': '!=',
  '!=': '==',
  '<': '>',
  '>': '<',
  '<=': '>=',
  '>=': '<=',
  '&': '|',
  '|': '&',
  '^': '&',
  '<<': '>>',
  '>>': '<<',
  '>>>': '>>',
  '&&': '||',
  '||': '&&',
  '??': '||',
  '+=': '-=',
  '-=': '+=',
  '*=': '/=',
  '||=': '&&=',
  '&&=': '||=',
  '??=': '||=',
};

function put(at: number, text: string): Edit {
  return { start: at, end: at, text };
}

function swap(text: string, a: Node, b: Node): Edit[] {
  return [
    { start: a.start, end: a.end, text: text.slice(b.start, b.end) },
    { start: b.start, end: b.end, text: text.slice(a.start, a.end) },
  ];
}

function literal(text: string, node: Node): Edit | undefined {
  const raw = text.slice(node.start, node.end);
  if (node['regex'])
    return /i/.test(raw.slice(raw.lastIndexOf('/')))
      ? undefined
      : put(node.end, 'i');
  if (typeof node['value'] === 'string') return put(node.start + 1, 'q');
  if (typeof node['value'] === 'boolean')
    return { start: node.start, end: node.end, text: String(!node['value']) };
  if (node['bigint'] !== undefined && node['bigint'] !== null)
    return {
      start: node.start,
      end: node.end,
      text: `${BigInt(String(node['bigint'])) + 1n}n`,
    };
  if (typeof node['value'] === 'number')
    return {
      start: node.start,
      end: node.end,
      text: String((node['value'] as number) + 1),
    };
  return undefined;
}

export function mutations(path: string, text: string): Change[] {
  const { program } = tree(path, text);
  const out: Change[] = [];
  const add = (kind: string, edits: (Edit | undefined)[]) => {
    if (edits.every((edit): edit is Edit => edit !== undefined))
      out.push({ family: 'other', kind, edits, tags: [] });
  };
  const methodValues = new Set<Node>();
  valueNodes(program, (node, parent, key) => {
    if (MEMBERS.test(node.type) || node.type === 'Property') {
      const value = node['value'];
      if (isNode(value) && value.type === 'FunctionExpression')
        methodValues.add(value);
    }
    if (node.type === 'Literal') add('literal', [literal(text, node)]);
    if (node.type === 'TemplateElement') add('literal', [put(node.start, 'q')]);
    if (node.type === 'Identifier' && key !== 'key' && key !== 'property')
      add('name', [put(node.start + String(node['name']).length, '$z')]);
    if (/^(Binary|Logical|Assignment)Expression$/.test(node.type)) {
      const operator = String(node['operator']);
      const to = OPERATORS[operator];
      const left = node['left'] as Node;
      const right = node['right'] as Node;
      const at = text.slice(left.end, right.start).indexOf(operator);
      if (to && at >= 0)
        add('operator', [
          {
            start: left.end + at,
            end: left.end + at + operator.length,
            text: to,
          },
        ]);
    }
    const list = parent?.[key];
    if (Array.isArray(list) && parent && STATEMENT_LISTS.test(parent.type)) {
      add('delete-statement', [cut(node.start, node.end)]);
      const next = (list as Node[])[(list as Node[]).indexOf(node) + 1];
      if (next) add('swap-statements', swap(text, node, next));
    }
    if (
      /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(
        node.type,
      ) &&
      !methodValues.has(node)
    ) {
      const asyncWord = node['async']
        ? word(text, node.start, node.start + 6, 'async')
        : undefined;
      add('async', [node['async'] ? asyncWord : put(node.start, 'async ')]);
      if (node.type !== 'ArrowFunctionExpression') {
        const fn = text.indexOf('function', node.start) + 'function'.length;
        const star = text.indexOf('*', fn);
        add('generator', [
          node['generator'] ? cut(star, star + 1) : put(fn, '*'),
        ]);
      }
    }
    if (MEMBERS.test(node.type) && node['kind'] !== 'constructor') {
      const from = afterSpace(text, decoratedEnd(node));
      const to = keyStart(text, node);
      if (node['static']) add('static', [word(text, from, to, 'static')]);
      else {
        const access = node['accessibility']
          ? word(text, from, to, String(node['accessibility']))
          : undefined;
        add('static', [put(access ? access.end : from, 'static ')]);
      }
      if (node.type === 'MethodDefinition' && node['kind'] === 'method') {
        const value = node['value'] as Node;
        add('generator', [
          value['generator']
            ? cut(text.lastIndexOf('*', to), text.lastIndexOf('*', to) + 1)
            : put(to, '*'),
        ]);
      }
      if (node['kind'] === 'get')
        add('getter-to-method', [word(text, from, to, 'get')]);
      if (!node['computed'] && (node['key'] as Node).type === 'Identifier')
        add('member-key', [put((node['key'] as Node).end, 'K')]);
    }
    if (
      node.type === 'Property' &&
      !node['computed'] &&
      (node['key'] as Node).type === 'Identifier' &&
      !node['shorthand']
    ) {
      add('member-key', [put((node['key'] as Node).end, 'K')]);
    }
    if (
      node.type === 'ImportDeclaration' &&
      ((node['specifiers'] as Node[]) ?? []).length
    ) {
      add('import-type', [
        node['importKind'] === 'type'
          ? word(text, node.start + 6, node.end, 'type')
          : put(node.start + 7, 'type '),
      ]);
    }
    if (node.type === 'ImportSpecifier' && parent?.['importKind'] !== 'type') {
      add('import-type', [
        node['importKind'] === 'type'
          ? word(text, node.start, node.end, 'type')
          : put(node.start, 'type '),
      ]);
    }
    if (node.type === 'MemberExpression' || node.type === 'CallExpression') {
      const head = (
        node.type === 'MemberExpression' ? node['object'] : node['callee']
      ) as Node;
      const args = node['typeArguments'];
      const from = isNode(args) ? args.end : head.end;
      const tail =
        node.type === 'MemberExpression'
          ? (node['property'] as Node).start
          : node.end;
      const gap = text.slice(from, tail);
      if (node['optional']) {
        const at = gap.indexOf('?.');
        if (at >= 0)
          add('optional-chain', [
            node['computed'] || node.type === 'CallExpression'
              ? cut(from + at, from + at + 2)
              : cut(from + at, from + at + 1),
          ]);
      } else if (node.type === 'MemberExpression' && !node['computed']) {
        const at = gap.lastIndexOf('.');
        if (at >= 0) add('optional-chain', [put(from + at, '?')]);
      } else {
        const at = gap.indexOf(node.type === 'MemberExpression' ? '[' : '(');
        if (at >= 0) add('optional-chain', [put(from + at, '?.')]);
      }
    }
    if (
      /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(
        node.type,
      )
    ) {
      for (const param of paramsOf(node)) {
        const inner =
          param.type === 'TSParameterProperty'
            ? (param['parameter'] as Node)
            : param;
        if (
          inner.type === 'AssignmentPattern' ||
          inner.type === 'RestElement' ||
          inner['optional'] === true
        )
          continue;
        if (inner.type === 'Identifier' && inner['name'] === 'this') continue;
        add('param-default', [put(param.end, ' = 0')]);
      }
    }
    if (node.type === 'Decorator') {
      const call = node['expression'] as Node;
      if (call.type === 'CallExpression') {
        const args = call['arguments'] as Node[];
        const last = args[args.length - 1];
        add('decorator-argument', [
          last ? put(last.end, ', 0') : put(call.end - 1, '0'),
        ]);
      }
    }
  });
  return out;
}

export function sample(
  changes: readonly Change[],
  count: number,
  random: () => number,
): Change[] {
  const shuffled = pick(changes, changes.length, random);
  const chosen: Change[] = [];
  const kinds = new Set<string>();
  for (const change of shuffled) {
    if (!kinds.has(change.kind)) {
      kinds.add(change.kind);
      chosen.push(change);
    }
  }
  for (const change of shuffled) {
    if (chosen.length >= count) break;
    if (!chosen.includes(change)) chosen.push(change);
  }
  return chosen;
}

export function stripTypeReExports(path: string, text: string): string {
  const { program } = tree(path, text);
  const edits: Edit[] = [];
  for (const node of (program['body'] as Node[]) ?? []) {
    if (node.type !== 'ExportNamedDeclaration' || !isNode(node['source']))
      continue;
    if (node['exportKind'] === 'type') continue;
    const specifiers = (node['specifiers'] as Node[]) ?? [];
    const typed = specifiers.filter(
      (specifier) => specifier['exportKind'] === 'type',
    );
    if (!typed.length) continue;
    if (typed.length === specifiers.length)
      edits.push(cut(node.start, node.end));
    else
      specifiers.forEach((specifier, index) => {
        if (specifier['exportKind'] === 'type')
          edits.push(fromList(text, specifiers, index));
      });
  }
  return apply(text, edits);
}

export function stripImports(path: string, text: string): string {
  const { program } = tree(path, text);
  const edits = ((program['body'] as Node[]) ?? [])
    .filter((node) => node.type === 'ImportDeclaration')
    .map((node) => cut(node.start, node.end));
  return apply(text, edits);
}

export function stripTypeOnlyImports(path: string, text: string): string {
  const { program } = tree(path, text);
  const edits: Edit[] = [];
  for (const node of (program['body'] as Node[]) ?? []) {
    if (node.type !== 'ImportDeclaration' || node['importKind'] === 'type')
      continue;
    const specifiers = (node['specifiers'] as Node[]) ?? [];
    const first = specifiers[0];
    const last = specifiers[specifiers.length - 1];
    if (
      !first ||
      !last ||
      !specifiers.every((specifier) => specifier['importKind'] === 'type')
    )
      continue;
    edits.push(cut(first.start, last.end));
  }
  return apply(text, edits);
}
