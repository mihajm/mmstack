import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import {
  FUNCTIONS,
  declaredBy,
  hitCall,
  insertions,
  instrumentCounted,
  isNode,
  parse,
  scope as scopeOf,
  specifierOf,
  type Folder,
  type Names,
  type Node,
  type Parsed,
  type Scope,
  type SourceMap,
  type TreeFacts,
} from '@mmstack/alibi/addon';

/** The facts of a run a bundler built before vitest loads it. */
export const BUILT_FACTS: TreeFacts = {
  namespaces: 'native',
  named: true,
  callOnCallEarly: true,
};

/** One decoded segment: generated column, then source index, original line and column when it maps. */
export type Segment = readonly number[];

const DIGITS = new Map(
  [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].map(
    (c, i) => [c, i],
  ),
);

/** The segments of every generated line, each line sorted by generated column, every field absolute. */
export function decode(mappings: string): Segment[][] {
  const lines: Segment[][] = [];
  let line: number[][] = [];
  const state = [0, 0, 0, 0, 0];
  let segment: number[] = [];
  let value = 0;
  let shift = 0;
  const close = () => {
    if (segment.length === 0) return;
    const out: number[] = [];
    for (let i = 0; i < segment.length; i++) {
      state[i] = state[i]! + segment[i]!;
      out.push(state[i]!);
    }
    line.push(out);
    segment = [];
  };
  for (let i = 0; i <= mappings.length; i++) {
    const c = mappings[i];
    if (c === undefined || c === ';' || c === ',') {
      close();
      if (c !== ',') {
        lines.push(line.sort((a, b) => a[0]! - b[0]!));
        line = [];
        state[0] = 0;
      }
      continue;
    }
    const digit = DIGITS.get(c);
    if (digit === undefined) throw new Error(`a source map holds "${c}"`);
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
      continue;
    }
    segment.push(value & 1 ? -(value >>> 1) : value >>> 1);
    value = 0;
    shift = 0;
  }
  return lines;
}

const lineStarts = (text: string) => {
  const out = [0];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13 && text.charCodeAt(i + 1) === 10) continue;
    if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) out.push(i + 1);
  }
  return out;
};

const lineOf = (starts: readonly number[], offset: number) => {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
};

const blank = (text: string, from: number, to: number) =>
  /^[ \t]*$/.test(text.slice(from, to));

/**
 * Where a built position comes from: a place in a source, a position with no mapping, or a mapping that does not
 * fall on it; `source` names the map source when the mapping falls on one the plugin has no text for.
 */
export type Place =
  | { k: 'at'; source: string; offset: number }
  | { k: 'none' }
  | { k: 'off'; source?: string };

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** A map's sources are URLs: esbuild percent-encodes `%` and the characters a URL cannot hold raw. */
const unescaped = (url: string) => {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
};

/** The file each source of the map of the built entry `id` names, absolute; none for a URL with a scheme or no source. */
export function sourceFiles(
  map: SourceMap,
  id: string,
): (string | undefined)[] {
  const base = resolve(dirname(id), unescaped(map.sourceRoot ?? ''));
  return map.sources.map((s) =>
    s === null || SCHEME.test(s) ? undefined : resolve(base, unescaped(s)),
  );
}

/** A source of a built entry as the plugin may read it: its key and its text. */
export type Source = { key: string; text: string | undefined };

/** The built text read through its map. `source` names a map source by its key; `text` is the text it maps into. */
export class Mapped {
  private readonly lines: Segment[][];
  private readonly starts: number[];
  private readonly sources: Source[];
  private readonly origins = new Map<number, number[]>();

  constructor(
    readonly code: string,
    map: SourceMap,
    id: string,
    root: string,
    text: (key: string, index: number) => string | undefined,
  ) {
    this.lines = decode(map.mappings);
    this.starts = lineStarts(code);
    const files = sourceFiles(map, id);
    this.sources = map.sources.map((s, i) => {
      const file = files[i];
      const key =
        file === undefined
          ? `${s}`
          : relative(root, file).split('\\').join('/');
      return { key, text: text(key, i) };
    });
  }

  /** The source keys of the map, in its order. */
  keys(): string[] {
    return this.sources.map((s) => s.key);
  }

  /**
   * The source place of a built offset: the segment at that column, or one before it on the line with only
   * blanks between; `none` when no mapped segment stands there or within `span` after it; else `off`.
   */
  place(offset: number, span = 0): Place {
    const line = lineOf(this.starts, offset);
    const column = offset - this.starts[line]!;
    const segs = this.lines[line] ?? [];
    let before: Segment | undefined;
    for (const s of segs) {
      if (s[0]! > column) break;
      before = s;
    }
    const start = this.starts[line]!;
    if (
      before !== undefined &&
      before.length >= 4 &&
      blank(this.code, start + before[0]!, offset)
    ) {
      const src = this.sources[before[1]!];
      const text = src?.text;
      if (src === undefined) return { k: 'off' };
      if (text === undefined) return { k: 'off', source: src.key };
      const starts = this.originStarts(before[1]!, text);
      const at = starts[before[2]!];
      if (at === undefined) return { k: 'off' };
      return { k: 'at', source: src.key, offset: at + before[3]! };
    }
    const covered = before !== undefined && before.length >= 4;
    const within = segs.some(
      (s) => s.length >= 4 && s[0]! > column && s[0]! <= column + span,
    );
    return covered || within ? { k: 'off' } : { k: 'none' };
  }

  /** The built offset where the mapped segment holding `offset` starts on its line; none when no mapped segment holds it. */
  covering(offset: number): number | undefined {
    const line = lineOf(this.starts, offset);
    const column = offset - this.starts[line]!;
    let before: Segment | undefined;
    for (const s of this.lines[line] ?? []) {
      if (s[0]! > column) break;
      before = s;
    }
    return before !== undefined && before.length >= 4
      ? this.starts[line]! + before[0]!
      : undefined;
  }

  private originStarts(index: number, text: string): number[] {
    let starts = this.origins.get(index);
    if (starts === undefined) {
      starts = lineStarts(text);
      this.origins.set(index, starts);
    }
    return starts;
  }
}

const METHODS = new Set(['MethodDefinition', 'TSAbstractMethodDefinition']);
const MEMBERS = new Set([
  'MethodDefinition',
  'PropertyDefinition',
  'AccessorProperty',
  'StaticBlock',
  'TSAbstractMethodDefinition',
  'TSAbstractPropertyDefinition',
  'TSIndexSignature',
]);

const num = (node: Node, side: 'start' | 'end') => node[side] as number;

/** A method, getter, setter or constructor, written in a class or an object: its key places it. */
export function methodOf(fn: Node, parent: Node | undefined): Node | undefined {
  if (parent === undefined || parent['value'] !== fn) return undefined;
  const method =
    METHODS.has(parent.type) ||
    (parent.type === 'Property' &&
      (parent['method'] === true || parent['kind'] !== 'init'));
  const key = parent['key'];
  return method && isNode(key) ? key : undefined;
}

export function walk(
  node: unknown,
  visit: (n: Node, parent: Node | undefined) => void,
  parent?: Node,
): void {
  if (!isNode(node)) return;
  visit(node, parent);
  for (const k of Object.keys(node)) {
    if (k === 'start' || k === 'end' || k === 'range' || k === 'loc') continue;
    const v = node[k];
    if (Array.isArray(v)) for (const c of v) walk(c, visit, node);
    else walk(v, visit, node);
  }
}

/** What the transform needs from the tree to key built code by the original places. */
export type Originals = {
  /** The text of a project source file as the tree summarized it; `undefined` for any other path. */
  text(path: string): string | undefined;
  /** Whether the tree knows the marker key `${path}:${offset}`: a function unit or a suite body. */
  fn(key: string): boolean;
  /**
   * The shell of the innermost class holding this offset (the start of the class node is passed), as the
   * record names it: its unit, and the marker key a hit is recorded under, `undefined` when the load program
   * already holds the shell.
   */
  shell(
    path: string,
    offset: number,
  ): { unit: string; marker: string | undefined } | undefined;
  /** The key of a watched binding of `path` by its name at module level, as the source transform asks. */
  watchedKey(path: string, name: string): string | undefined;
  /** Whether `path` is a spec file of the project. */
  spec(path: string): boolean;
  /** Whether a decorator names `path` as a file of its class: a function that maps into it gets no marker. */
  template?(path: string): boolean;
};

type Klass = {
  at: number;
  zones: [number, number][];
  inner: [number, number][];
};

/** One original file as the built code is placed in it. */
type Original = {
  parsed: Parsed;
  methods: Map<number, number>;
  imports: Map<number, Node>;
  classes: Klass[];
  /** The start of each export statement whose declaration is a function, with the start of that function. */
  exported: Map<number, number>;
  /** The start of each arrow that is called where it is written. */
  called: Set<number>;
  /** The start of each `enum` and namespace declaration, and of each export statement that declares one. */
  wrapped: Map<number, 'declaration' | 'export'>;
  declared: Map<number, { name: string; local: boolean }>;
  scope?: Scope;
  refs?: Map<number, Node[]>;
};

const CLASSES = new Set(['ClassDeclaration', 'ClassExpression']);
const EXPORTS = new Set(['ExportNamedDeclaration', 'ExportDefaultDeclaration']);
/** What esbuild writes in front of an arrow it calls at once and finds pure. */
const PURE_CALL = '/* @__PURE__ */ (';
/** The text between a nested wrapper's start and the start of the line's mapped segment, as esbuild writes it. */
const NESTED = /^[ \t]*\($/;

const wraps = (n: Node) =>
  n.type === 'TSEnumDeclaration' ||
  (n.type === 'TSModuleDeclaration' &&
    n['kind'] !== 'global' &&
    n['declare'] !== true &&
    isNode(n['body']));
const AMBIGUOUS = /\r(?!\n)|[\u2028\u2029]/;

function original(path: string, text: string): Original | undefined {
  if (AMBIGUOUS.test(text)) return undefined;
  const parsed = parse(path, text);
  if (parsed === undefined) return undefined;
  const methods = new Map<number, number>();
  const imports = new Map<number, Node>();
  const classes: Klass[] = [];
  const exported = new Map<number, number>();
  const called = new Set<number>();
  const wrapped = new Map<number, 'declaration' | 'export'>();
  walk(parsed.program, (n, parent) => {
    if (wraps(n)) wrapped.set(num(n, 'start'), 'declaration');
    if (n.type === 'ImportExpression') imports.set(num(n, 'start'), n);
    const declaration = n['declaration'];
    if (
      EXPORTS.has(n.type) &&
      isNode(declaration) &&
      declaration.type === 'FunctionDeclaration'
    )
      exported.set(num(n, 'start'), num(declaration, 'start'));
    if (
      n.type === 'ExportNamedDeclaration' &&
      isNode(declaration) &&
      wraps(declaration)
    )
      wrapped.set(num(n, 'start'), 'export');
    const callee = n['callee'];
    if (
      n.type === 'CallExpression' &&
      isNode(callee) &&
      callee.type === 'ArrowFunctionExpression'
    )
      called.add(num(callee, 'start'));
    if (FUNCTIONS.has(n.type)) {
      const key = methodOf(n, parent);
      if (key !== undefined) methods.set(num(key, 'start'), num(n, 'start'));
    }
    if (!CLASSES.has(n.type) || !isNode(n['body'])) return;
    const zones: [number, number][] = [];
    for (const d of Array.isArray(n['decorators']) ? n['decorators'] : [])
      if (isNode(d)) zones.push([num(d, 'start'), num(d, 'end')]);
    zones.push([num(n, 'start'), num(n['body'], 'start') + 1]);
    const inner: [number, number][] = [];
    walk(n['body'], (m, p) => {
      if (MEMBERS.has(m.type) && p === n['body'])
        inner.push([num(m, 'start'), num(m, 'end')]);
    });
    for (const d of [
      ...(Array.isArray(n['decorators']) ? n['decorators'] : []),
      n['superClass'],
    ])
      walk(d, (m) => {
        if (FUNCTIONS.has(m.type)) inner.push([num(m, 'start'), num(m, 'end')]);
      });
    classes.push({ at: num(n, 'start'), zones, inner });
  });
  return {
    parsed,
    methods,
    imports,
    classes,
    exported,
    called,
    wrapped,
    declared: new Map(),
  };
}

const within = (ranges: readonly [number, number][], at: number) =>
  ranges.some(([a, b]) => at >= a && at < b);

const skipBlank = (text: string, at: number) => {
  let i = at;
  while (i < text.length && /\s/.test(text[i]!)) i++;
  return i;
};

/** How a built function is named: a source key, the shell of a class, no marker, or a key no unit has. */
export type Named =
  | { k: 'fn'; key: string }
  | { k: 'shell'; unit: string; key: string | undefined }
  | { k: 'none' }
  | { k: 'lost'; key: string };

const KEPT = new Map<string, { text: string; o: Original | undefined }>();

/** A built entry read through its map against the tree's originals. */
export class Bundle {
  readonly mapped: Mapped;
  private readonly originals = new Map<string, Original | undefined>();
  private readonly declarations = new Map<
    Node,
    { path: string; offset: number; name: string; local: boolean } | undefined
  >();

  constructor(
    readonly code: string,
    map: SourceMap,
    readonly id: string,
    readonly root: string,
    readonly tree: Originals,
  ) {
    this.mapped = new Mapped(code, map, id, root, (key, i) => {
      const text = tree.text(key);
      const content = map.sourcesContent?.[i];
      return typeof content === 'string' && content !== text ? undefined : text;
    });
  }

  /** Some source of the entry is a project source file: only then does it get markers. */
  project(): boolean {
    return this.mapped.keys().some((k) => this.tree.text(k) !== undefined);
  }

  private file(path: string): Original | undefined {
    if (!this.originals.has(path)) {
      const text = this.tree.text(path);
      const kept = KEPT.get(path);
      const o =
        text === undefined
          ? undefined
          : kept?.text === text
            ? kept.o
            : original(path, text);
      if (text !== undefined) KEPT.set(path, { text, o });
      this.originals.set(path, o);
    }
    return this.originals.get(path);
  }

  private where(offset: number): string {
    return `${relative(this.root, this.id).split('\\').join('/')}@${offset}`;
  }

  /** The marker a built function gets, by where its start (a method's key) maps in the original. */
  name(fn: Node, parent: Node | undefined): Named {
    const key = methodOf(fn, parent);
    const head = key ?? fn;
    const start = num(head, 'start');
    const span = Math.max(
      1,
      Math.min(num(head, 'end'), num(fn, 'end')) - start,
    );
    const p = this.mapped.place(
      start,
      key === undefined ? firstToken(this.code, start) : span,
    );
    if (p.k === 'none') return { k: 'none' };
    if (p.k === 'off' && p.source !== undefined && this.foreign(p.source))
      return { k: 'none' };
    if (p.k === 'off')
      return (
        this.calledAtOnce(fn, parent, start) ??
        this.wrapperOf(fn, parent, start) ?? {
          k: 'lost',
          key: `lost:${this.where(start)}`,
        }
      );
    const lost: Named = { k: 'lost', key: `lost:${p.source}:${p.offset}` };
    const o = this.file(p.source);
    if (o === undefined) return lost;
    const at = skipBlank(o.parsed.text, p.offset);
    const fnStart = key === undefined ? at : o.methods.get(at);
    if (fnStart !== undefined && this.tree.fn(`${p.source}:${fnStart}`))
      return { k: 'fn', key: `${p.source}:${fnStart}` };
    if (key !== undefined) return lost;
    const declared =
      fn.type === 'FunctionDeclaration' ? o.exported.get(p.offset) : undefined;
    if (declared !== undefined && this.tree.fn(`${p.source}:${declared}`))
      return { k: 'fn', key: `${p.source}:${declared}` };
    if (this.wrapperAt(fn, parent, o, p.offset, 'own')) return { k: 'none' };
    const holders = o.classes.filter(
      (c) => within(c.zones, p.offset) && !within(c.inner, p.offset),
    );
    const only = holders.length === 1 ? holders[0] : undefined;
    const shell = only && this.tree.shell(p.source, only.at);
    return shell === undefined
      ? lost
      : { k: 'shell', unit: shell.unit, key: shell.marker };
  }

  /** The builder's own virtual module, a package's file, or a file a decorator names: what the key or the naming module already holds. */
  private foreign(source: string): boolean {
    return (
      SCHEME.test(source) ||
      source.split('/').includes('node_modules') ||
      this.tree.template?.(source) === true
    );
  }

  /**
   * An arrow called at once with no mapping of its own, standing right behind esbuild's pure-call comment and
   * its parenthesis: the arrow of the original that the comment's own mapping lands on.
   */
  private calledAtOnce(
    fn: Node,
    parent: Node | undefined,
    start: number,
  ): Named | undefined {
    const at = start - PURE_CALL.length;
    if (
      fn.type !== 'ArrowFunctionExpression' ||
      parent?.type !== 'CallExpression' ||
      parent['callee'] !== fn ||
      this.code.slice(at, start) !== PURE_CALL ||
      this.mapped.covering(start) !== at
    )
      return undefined;
    const p = this.mapped.place(at);
    if (p.k !== 'at' || this.file(p.source)?.called.has(p.offset) !== true)
      return undefined;
    const key = `${p.source}:${p.offset}`;
    return this.tree.fn(key) ? { k: 'fn', key } : undefined;
  }

  /**
   * The function esbuild makes of an `enum` or a namespace and calls at once, which the original does not
   * have: it maps onto the start of that declaration (an arrow), or of the export statement that declares it
   * (a function expression, from TypeScript's own output); an arrow with no mapping of its own takes the
   * mapping of the pure-call comment in front of it, or of the line's indentation in front of its parenthesis.
   */
  private wrapperAt(
    fn: Node,
    parent: Node | undefined,
    o: Original,
    offset: number,
    how: 'own' | 'before',
  ): boolean {
    if (parent?.type !== 'CallExpression' || parent['callee'] !== fn)
      return false;
    const kind = o.wrapped.get(offset);
    if (fn.type === 'ArrowFunctionExpression') return kind === 'declaration';
    return (
      fn.type === 'FunctionExpression' && how === 'own' && kind !== undefined
    );
  }

  private wrapperOf(
    fn: Node,
    parent: Node | undefined,
    start: number,
  ): Named | undefined {
    if (fn.type !== 'ArrowFunctionExpression') return undefined;
    const covering = this.mapped.covering(start);
    if (covering === undefined) return undefined;
    const before = this.code.slice(covering, start);
    if (before !== PURE_CALL && !NESTED.test(before)) return undefined;
    const p = this.mapped.place(covering);
    if (p.k !== 'at') return undefined;
    const o = this.file(p.source);
    return o !== undefined && this.wrapperAt(fn, parent, o, p.offset, 'before')
      ? { k: 'none' }
      : undefined;
  }

  /** The key of a dynamic import by where it maps, and the specifier the original writes there. */
  dyn(node: Node): { key: string; specifier: string | undefined } {
    const start = num(node, 'start');
    const p = this.mapped.place(start, 'import'.length);
    const o = p.k === 'at' ? this.file(p.source) : undefined;
    const at = p.k === 'at' && o ? skipBlank(o.parsed.text, p.offset) : -1;
    const written = o?.imports.get(at);
    return p.k === 'at' && written
      ? { key: `${p.source}:${at}`, specifier: specifierOf(written) }
      : { key: `lost:${this.where(start)}`, specifier: undefined };
  }

  private declared(o: Original) {
    if (o.scope !== undefined) return o.declared;
    const s = scopeOf(o.parsed);
    o.scope = s;
    for (const name of s.bindings.keys())
      for (const d of declaredBy(s, name)) {
        const id = identifierOf(d, name);
        if (id) o.declared.set(num(id, 'start'), { name, local: false });
      }
    const refs = new Map<number, Node[]>();
    const chain = new Map<Node, Node | undefined>();
    walk(o.parsed.program, (n, parent) => {
      chain.set(n, parent);
      if (n.type !== 'Identifier') return;
      const up: Node[] = [n];
      for (
        let m = parent;
        m?.type === 'MemberExpression' &&
        m['computed'] !== true &&
        up.at(-1) === m['object'];
        m = chain.get(m)
      )
        up.push(m);
      refs.set(num(n, 'start'), up);
      if (s.resolve(n) !== 'local') return;
      const d = s.local(n) as Node | undefined;
      if (d)
        o.declared.set(num(d, 'start'), {
          name: String(d['name']),
          local: true,
        });
    });
    o.refs = refs;
    return o.declared;
  }

  /** The original declaration a built declaring identifier stands for, when it maps onto one exactly. */
  private declaration(id: Node) {
    if (!this.declarations.has(id)) {
      const p = this.mapped.place(num(id, 'start'), String(id['name']).length);
      const o = p.k === 'at' ? this.file(p.source) : undefined;
      const d = p.k === 'at' && o ? this.declared(o).get(p.offset) : undefined;
      this.declarations.set(
        id,
        p.k === 'at' && d
          ? { path: p.source, offset: p.offset, ...d }
          : undefined,
      );
    }
    return this.declarations.get(id);
  }

  /** The key the source transform gives an original reference standing at this built offset, when it marks one. */
  private sourceKey(offset: number, length: number): string | undefined {
    const p = this.mapped.place(offset, length);
    if (p.k !== 'at') return undefined;
    const o = this.file(p.source);
    if (o === undefined) return undefined;
    this.declared(o);
    const [n, ...members] = o.refs?.get(p.offset) ?? [];
    const r = n && o.scope?.resolve(n);
    if (
      n === undefined ||
      r === undefined ||
      (r !== 'local' && r.k === 'global')
    )
      return undefined;
    if (r === 'local') {
      const d = o.scope?.local(n) as Node | undefined;
      return d && this.tree.spec(p.source)
        ? `${p.source}:${num(d, 'start')}`
        : undefined;
    }
    let path = String(n['name']);
    let found = this.tree.watchedKey(p.source, path);
    for (const m of members) {
      if (found !== undefined) break;
      const prop = m['property'];
      if (!isNode(prop) || prop.type !== 'Identifier') break;
      path += `.${String(prop['name'])}`;
      found = this.tree.watchedKey(p.source, path);
    }
    return found;
  }

  /**
   * How the bindings of the built code are keyed: a module-level name and a callback-body declaration by
   * the original declaration it maps onto. `unmarked` names what keeps them from being marked at all: a
   * declaration that maps onto none, referred to where the source transform would mark the original.
   */
  bindings(parsed: Parsed) {
    const s = scopeOf(parsed);
    const tops = new Map<string, string | undefined | false>();
    const top = (name: string) => {
      if (!tops.has(name)) {
        const keys = declaredBy(s, name).map((d) => {
          const id = identifierOf(d, name);
          const o = id && this.declaration(id);
          return o === undefined || o.local
            ? false
            : this.tree.watchedKey(o.path, o.name);
        });
        const first = keys[0];
        tops.set(
          name,
          keys.length > 0 && keys.every((k) => k === first) ? first : false,
        );
      }
      return tops.get(name);
    };
    const local = (declaring: Node, shared = true) => {
      const o = this.declaration(declaring);
      if (o === undefined) return false;
      if (!o.local) return this.tree.watchedKey(o.path, o.name);
      return shared && this.tree.spec(o.path)
        ? `${o.path}:${o.offset}`
        : undefined;
    };
    const unmarked: string[] = [];
    walk(parsed.program, (n) => {
      if (n.type !== 'Identifier') return;
      const r = s.resolve(n);
      if (r === undefined || (r !== 'local' && r.k === 'global')) return;
      const key =
        r === 'local' ? local(s.local(n) as Node) : top(String(n['name']));
      if (key !== false) return;
      const lost = this.sourceKey(num(n, 'start'), String(n['name']).length);
      if (lost !== undefined) unmarked.push(`${String(n['name'])} for ${lost}`);
    });
    return {
      watched: (name: string) => top(name) || undefined,
      local: (declaring: Node, shared: boolean) =>
        local(declaring, shared) || undefined,
      unmarked: [...new Set(unmarked)],
    };
  }
}

function identifierOf(d: Node, name: string): Node | undefined {
  if (d.type === 'Identifier') return d['name'] === name ? d : undefined;
  const own = d.type.startsWith('Import') ? d['local'] : d['id'];
  let hit: Node | undefined;
  walk(own, (n) => {
    if (hit === undefined && n.type === 'Identifier' && n['name'] === name)
      hit = n;
  });
  return hit;
}

/** The length of the token a function's text starts with: a keyword, a name, or one character. */
function firstToken(code: string, at: number): number {
  const m = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*/u.exec(
    code.slice(at, at + 64),
  );
  return m ? m[0].length : 1;
}

/** A built entry with its markers in: keyed by the original places, and what was not placed. */
export type Built = {
  code: string;
  map: object;
  /** The keys of markers no unit has: the entry reuses nothing once one of them fires. */
  lost: string[];
  /** Why the entry's bindings are not marked, empty when they are. */
  unmarked: string[];
};

/** The built entry `id` with the recorder's calls put in, keyed through its map; `undefined`: it gets none. */
export function instrumentBuilt(
  code: string,
  id: string,
  map: SourceMap,
  root: string,
  tree: Originals,
): Built | undefined {
  const b = new Bundle(code, map, id, root, tree);
  if (!b.project()) return undefined;
  const lost: string[] = [];
  const parsed = AMBIGUOUS.test(code) ? undefined : parse(`${id}.js`, code);
  if (parsed === undefined) {
    const key = `lost:${relative(root, id).split('\\').join('/')}`;
    const out = insertions(code, [[0, `${hitCall(key)};`]]);
    return {
      code: out.code,
      map: { ...out.map, sources: [id] },
      lost: [key],
      unmarked: [],
    };
  }
  const binds = b.bindings(parsed);
  const names: Names = {
    fn: (fn, parent) => {
      const named = b.name(fn, parent);
      if (named.k === 'lost') lost.push(named.key);
      return named.k === 'none' ? undefined : named.key;
    },
    local: binds.local,
    dyn: (node) => b.dyn(node),
    marks: binds.unmarked.length === 0,
  };
  const key = relative(root, id).split('\\').join('/');
  const { result } = instrumentCounted(
    { ...parsed, path: id },
    key,
    binds.watched,
    {
      spec: true,
      names,
    },
  );
  if (result === undefined) return undefined;
  return { code: result.code, map: result.map, lost, unmarked: binds.unmarked };
}

const DONE = Symbol.for('alibi.built');

type Done = Map<string, Built>;

const done = (): Done => {
  const g = globalThis as { [DONE]?: Done };
  return (g[DONE] ??= new Map());
};

/** What an alibi transform returned for an entry: a second alibi plugin in the same pipeline leaves it be. */
export function instrumentedBefore(id: string, code: string): boolean {
  return done().get(id)?.code === code;
}

export function noteInstrumented(id: string, built: Built): void {
  done().set(id, built);
}

/** The last instrumentation of a built entry in this process: its lost keys, and why its bindings are not marked. */
export function builtFacts(
  id: string,
): Pick<Built, 'lost' | 'unmarked'> | undefined {
  const b = done().get(id);
  return b && { lost: b.lost, unmarked: b.unmarked };
}

/** A question the transform put to the tree, and the answer it got, both as text. */
export type Asked = readonly [question: string, answer: string];

/** A built entry's marked output as it is kept: what it was made from, and every answer of the tree it used. */
export type KeptBuilt = Built & {
  /** The hash of the version, the entry's id, the root, the built code and its map. */
  key: string;
  asked: Asked[];
  /** The outputs the built code imports, by id. */
  imports: string[];
};

/** Where marked outputs are kept and read back by entry id. */
export type Keeper = {
  transformed(id: string): KeptBuilt | undefined;
  writeTransformed(id: string, kept: KeptBuilt): void;
};

const isObject = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x);

const isStrings = (x: unknown): x is string[] =>
  Array.isArray(x) && x.every((s) => typeof s === 'string');

/** A kept output as its text holds it, or none when it is cut short or of another shape. */
export function keptOf(text: string): KeptBuilt | undefined {
  let x: unknown;
  let map: unknown;
  try {
    x = JSON.parse(text);
    map =
      isObject(x) && typeof x['map'] === 'string'
        ? JSON.parse(x['map'])
        : undefined;
  } catch {
    return undefined;
  }
  if (
    !isObject(x) ||
    typeof x['key'] !== 'string' ||
    typeof x['code'] !== 'string' ||
    !isObject(map) ||
    !isStrings(x['lost']) ||
    !isStrings(x['unmarked']) ||
    !isStrings(x['imports']) ||
    !Array.isArray(x['asked']) ||
    !x['asked'].every(
      (a) =>
        Array.isArray(a) &&
        a.length === 2 &&
        typeof a[0] === 'string' &&
        typeof a[1] === 'string',
    )
  )
    return undefined;
  return {
    key: x['key'],
    code: x['code'],
    map: map as SourceMap,
    lost: x['lost'],
    unmarked: x['unmarked'],
    asked: x['asked'] as [string, string][],
    imports: x['imports'],
  };
}

const KEPT_ID_PREFIX = 'kept\n';

/** The id of the folder's text that keeps the marked output of entry `id`; the folder holds other texts too. */
export const KEPT_ID = (id: string) => `${KEPT_ID_PREFIX}${id}`;

/** Drops the kept outputs no longer needed: one stays while its id is a file on disk or a kept output that stays imports it. */
function prune(folder: Folder): void {
  folder.sweep();
  const held = new Map<string, string[]>();
  for (const [id, text] of folder.all()) {
    if (!id.startsWith(KEPT_ID_PREFIX)) {
      // A kept output of an earlier version, kept by its entry id alone: no other text of the folder reads as one.
      if (keptOf(text) !== undefined) folder.remove(id);
      continue;
    }
    const got = keptOf(text);
    if (got === undefined) folder.remove(id);
    else held.set(id.slice(KEPT_ID_PREFIX.length), got.imports);
  }
  const keep = new Set<string>();
  const todo = [...held.keys()].filter((id) => existsSync(id));
  while (todo.length > 0) {
    const id = todo.pop()!;
    if (keep.has(id)) continue;
    keep.add(id);
    for (const i of held.get(id)!) if (held.has(i)) todo.push(i);
  }
  for (const id of held.keys()) if (!keep.has(id)) folder.remove(KEPT_ID(id));
}

/**
 * Keeps marked outputs in `folder`, each by entry id in place of the one before it. Its first write prunes the
 * kept outputs: one stays while its entry's id is a file on disk (a spec file's bundle is served under the spec
 * file's path) or a kept output that stays imports it (a shared chunk, which exists only in the build); every
 * other goes, as does a kept output's text that does not read as one. Other texts of the folder stay.
 */
export function keeper(folder: Folder): Keeper {
  let pruned = false;
  return {
    transformed(id) {
      const text = folder.read(KEPT_ID(id));
      return text === undefined ? undefined : keptOf(text);
    },
    writeTransformed(id, kept) {
      if (!pruned) {
        pruned = true;
        prune(folder);
      }
      folder.write(
        KEPT_ID(id),
        JSON.stringify({
          key: kept.key,
          code: kept.code,
          map: JSON.stringify(kept.map),
          lost: kept.lost,
          unmarked: kept.unmarked,
          asked: kept.asked,
          imports: kept.imports,
        }),
      );
    },
  };
}

const hash = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex');

const TEXTS = new Map<string, { text: string; hash: string }>();

function answer(method: string, path: string, got: unknown): string {
  if (method !== 'text' || typeof got !== 'string')
    return got === undefined ? '-' : JSON.stringify(got);
  const had = TEXTS.get(path);
  if (had?.text === got) return had.hash;
  const h = hash(got);
  TEXTS.set(path, { text: got, hash: h });
  return h;
}

const ASKED = [
  'text',
  'fn',
  'shell',
  'watchedKey',
  'spec',
  'template',
] as const;

function ask(tree: Originals, question: string): string {
  const [method, ...args] = question.split('\0') as [
    (typeof ASKED)[number],
    ...string[],
  ];
  const a = args[0] ?? '';
  const got =
    method === 'shell'
      ? tree.shell(a, Number(args[1]))
      : method === 'watchedKey'
        ? tree.watchedKey(a, args[1] ?? '')
        : method === 'template'
          ? tree.template?.(a)
          : tree[method](a);
  return answer(method, a, got);
}

/** The tree's originals, each distinct question noted once with its answer. */
export function noting(tree: Originals): { tree: Originals; asked(): Asked[] } {
  const asked = new Map<string, string>();
  const put = (question: string) => {
    if (!asked.has(question)) asked.set(question, ask(tree, question));
  };
  const via =
    <A extends unknown[], R>(method: string, run: (...args: A) => R) =>
    (...args: A): R => {
      put([method, ...args].join('\0'));
      return run(...args);
    };
  return {
    tree: {
      text: via('text', (p: string) => tree.text(p)),
      fn: via('fn', (k: string) => tree.fn(k)),
      shell: via('shell', (p: string, o: number) => tree.shell(p, o)),
      watchedKey: via('watchedKey', (p: string, n: string) =>
        tree.watchedKey(p, n),
      ),
      spec: via('spec', (p: string) => tree.spec(p)),
      template: via('template', (p: string) => tree.template?.(p) === true),
    },
    asked: () => [...asked],
  };
}

/** Whether the tree gives every noted question the answer it gave then. */
export function answeredAlike(
  tree: Originals,
  asked: readonly Asked[],
): boolean {
  return asked.every(
    ([q, a]) => ASKED.some((m) => q.startsWith(`${m}\0`)) && ask(tree, q) === a,
  );
}

const OUTPUT_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.{1,2}\/[^"'\n]+?\.js)\1/g;

/** The outputs a built entry imports, by id: its relative imports from the folder the build's outputs are served in. */
export function outputImports(outputs: string, code: string): string[] {
  return [
    ...new Set(
      [...code.matchAll(OUTPUT_IMPORT)].map((m) => resolve(outputs, m[2]!)),
    ),
  ].sort();
}

/**
 * `instrumentBuilt`, served from `keeper` when the entry, its map and the version are the same and the tree
 * answers each question the kept output asked as it did; else made, and kept. No keeper: made, nothing kept.
 * `outputs`: the folder the build's outputs are served in; a spec file's bundle is served under the spec file's
 * path, its relative imports are not.
 */
export function instrumentKept(
  code: string,
  id: string,
  map: SourceMap,
  root: string,
  tree: Originals,
  version: string,
  keeper: Keeper | undefined,
  outputs = dirname(id),
): Built | undefined {
  if (keeper === undefined) return instrumentBuilt(code, id, map, root, tree);
  const key = hash(JSON.stringify([version, id, root, code, map]));
  const had = keeper.transformed(id);
  if (had?.key === key && answeredAlike(tree, had.asked))
    return {
      code: had.code,
      map: had.map,
      lost: had.lost,
      unmarked: had.unmarked,
    };
  const n = noting(tree);
  const built = instrumentBuilt(code, id, map, root, n.tree);
  if (built !== undefined)
    keeper.writeTransformed(id, {
      ...built,
      key,
      asked: n.asked(),
      imports: outputImports(outputs, code),
    });
  return built;
}
