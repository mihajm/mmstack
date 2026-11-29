import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, posix as paths } from 'node:path';
import {
  POSITIONS,
  child,
  declaredBy,
  isNode,
  items,
  scope,
  standIn,
  type Edges,
  type NamedFile,
  type Node,
  type Parsed,
  type Project,
  type Scope,
} from '@mmstack/alibi/addon';

type Resources = { urls: string[]; unreadable: boolean };

const RESOURCE_KEYS = new Set(['templateUrl', 'styleUrl', 'styleUrls']);

const literalText = (node: unknown): string | undefined => {
  const n = standIn(node);
  if (!isNode(n)) return undefined;
  if (n.type === 'Literal' && typeof n['value'] === 'string') return n['value'];
  if (n.type === 'TemplateLiteral' && items(n, 'expressions').length === 0) {
    const value = items(n, 'quasis')[0]?.['value'];
    const cooked = (value as { cooked?: unknown } | undefined)?.cooked;
    return typeof cooked === 'string' ? cooked : undefined;
  }
  return undefined;
};

const propertyName = (p: Node): string | undefined => {
  if (p['computed'] === true) return undefined;
  const key = child(p, 'key');
  if (key?.type === 'Identifier') return String(key['name']);
  return literalText(key);
};

/**
 * What the file's decorators name as external templates and styles. A decorator whose object holds a spread
 * or a computed key, a `Component` decorator handed no object, a value that is no string literal (an array
 * of them for `styleUrls`), or a `Component`'s inline style that pulls in another file or is neither a literal
 * nor a `const` of the module that is one makes the answer unreadable.
 */
export function resourcesOf(parsed: Parsed): Resources | undefined {
  const urls: string[] = [];
  let unreadable = false;
  let named = false;
  let scoped: Scope | undefined;
  const names = () => (scoped ??= scope(parsed));
  const decorator = (d: Node) => {
    const call = standIn(d['expression']);
    if (!isNode(call) || call.type !== 'CallExpression') return;
    const arg = standIn(items(call, 'arguments')[0]);
    const callee = standIn(call['callee']);
    const name = isNode(callee)
      ? callee.type === 'Identifier'
        ? callee['name']
        : isNode(callee['property'])
          ? callee['property']['name']
          : undefined
      : undefined;
    if (!isNode(arg) || arg.type !== 'ObjectExpression') {
      if (name === 'Component') unreadable = named = true;
      return;
    }
    for (const p of items(arg, 'properties')) {
      if (p.type !== 'Property' || p['computed'] === true) {
        unreadable = named = true;
        continue;
      }
      const key = propertyName(p);
      if (key === 'styles' && name === 'Component') {
        if (!inlineStylesRead(p['value'], names)) unreadable = named = true;
        continue;
      }
      if (key === undefined || !RESOURCE_KEYS.has(key)) continue;
      named = true;
      const value = standIn(p['value']);
      const array = isNode(value) && value.type === 'ArrayExpression';
      if (key === 'styleUrls' && !array) {
        unreadable = true;
        continue;
      }
      const list = array ? (value['elements'] as unknown[]) : [value];
      for (const v of list) {
        const text = literalText(v);
        if (text === undefined) unreadable = true;
        else if (!urls.includes(text)) urls.push(text);
      }
    }
  };
  try {
    const stack: unknown[] = [parsed.program];
    while (stack.length > 0) {
      const x = stack.pop();
      if (Array.isArray(x)) {
        for (let i = x.length - 1; i >= 0; i--) stack.push(x[i]);
        continue;
      }
      if (!isNode(x)) continue;
      if (x.type === 'Decorator') decorator(x);
      for (const key in x)
        if (key !== 'type' && !POSITIONS.has(key)) {
          const v = (x as Record<string, unknown>)[key];
          if (typeof v === 'object' && v !== null) stack.push(v);
        }
    }
  } catch {
    return /templateUrl|styleUrls?|styles/.test(parsed.text)
      ? { urls: [], unreadable: true }
      : undefined;
  }
  return named ? { urls, unreadable } : undefined;
}

/** What a style file holds that the tool does not follow: an `@import`, `@use` or `@forward` of another file. */
export function styleImports(text: string): boolean {
  return /@(import|use|forward)\b/.test(text);
}

/** What a name stands for when it is a `const` of the module, declared once at its top: the value it is given. */
function constValue(node: unknown, names: () => Scope): Node | undefined {
  const n = standIn(node);
  if (!isNode(n) || n.type !== 'Identifier') return undefined;
  const s = names();
  const r = s.resolve(n);
  if (r === undefined || r === 'local' || r.k !== 'top' || r.kind !== 'const')
    return undefined;
  const declared = declaredBy(s, r.name);
  const d = declared[0];
  if (declared.length !== 1 || d === undefined) return undefined;
  if (d.type !== 'VariableDeclarator') return undefined;
  const value = standIn(d['init']);
  return isNode(value) ? value : undefined;
}

/**
 * A `styles` value whose every entry is a text that pulls in no other file: a literal, or a `const` of the module
 * that is one. An edit of such a constant is an edit of the module.
 */
function inlineStylesRead(node: unknown, names: () => Scope): boolean {
  const given = standIn(node);
  const value = constValue(given, names) ?? given;
  const list =
    isNode(value) && value.type === 'ArrayExpression'
      ? (value['elements'] as unknown[])
      : [value];
  return list.every((v) => {
    const text = literalText(constValue(v, names) ?? v);
    return text !== undefined && !styleImports(text);
  });
}

const STYLE = /\.(css|scss|sass|less|styl|stylus|pcss|postcss|sss)$/;

/**
 * The template and style files the tree's decorators name, as `Project.named` takes them: each name read
 * from the naming file's folder, the file's bytes hashed now (`absent` when there are none), a style that
 * imports another marked.
 */
export function resourceFacts(
  root: string,
  files: Project['files'],
  read: (path: string) => Uint8Array | undefined,
): Map<string, NamedFile> {
  const out = new Map<string, NamedFile>();
  for (const [key, s] of files) {
    if (s === 'does not parse') continue;
    for (const url of s.named?.[edges.id]?.names ?? [])
      out.set(
        `${key}\n${edges.id}\n${url}`,
        resourceFact(root, key, url, read),
      );
  }
  return out;
}

/** One file a decorator of the file `from` names as `url`. */
export function resourceFact(
  root: string,
  from: string,
  url: string,
  read: (path: string) => Uint8Array | undefined = bytesOf,
): NamedFile {
  const path = paths.normalize(paths.join(paths.dirname(from), url));
  const bytes = read(join(root, path));
  return {
    path,
    hash:
      bytes === undefined
        ? 'absent'
        : createHash('sha256').update(bytes).digest('hex'),
    opaque:
      bytes !== undefined &&
      STYLE.test(path) &&
      styleImports(new TextDecoder().decode(bytes)),
  };
}

const bytesOf = (path: string): Uint8Array | undefined => {
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
};

/** The files a component's decorator names as its template and styles. */
export const edges: Edges = {
  id: 'decorator files 3',
  names: (parsed) => {
    const found = resourcesOf(parsed);
    return found && { names: found.urls, unreadable: found.unreadable };
  },
  file: (root, from, name) => resourceFact(root, from, name),
};
