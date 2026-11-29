import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import ts from 'typescript';

export const ROOT = join(import.meta.dirname, '../../../..');
export const SCRATCH = '/tmp/alibi-t1b-check';
export const ALL = process.env['ALIBI_ORACLE'] === 'all';
export const NODE = process.execPath;
export const BUN = join(process.env['HOME'] ?? '', '.bun/bin/bun');
export const VITEST = join(ROOT, 'node_modules/.bin/vitest');

export function scratch(...parts: string[]): string {
  const path = join(SCRATCH, ...parts);
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

export function put(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

export function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts'))
        out.push(path);
    }
  };
  walk(join(ROOT, 'packages'));
  return out.sort();
}

export function sampled<T>(items: T[], every = 25): T[] {
  return ALL ? items : items.filter((_, i) => i % every === 0);
}

export const rel = (path: string): string => relative(ROOT, path);

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pick = <T>(r: () => number, items: readonly T[]): T =>
  items[Math.floor(r() * items.length)] as T;

export type Run = { status: number | null; out: string; err: string };

export function run(
  bin: string,
  args: string[],
  cwd: string,
  timeout = 120_000,
): Run {
  const r = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: 1 << 28,
    env: Object.fromEntries(
      Object.entries({ ...process.env, NODE_OPTIONS: '' }).filter(
        ([k]) => !/^(VITEST|__VITEST|TEST$|NODE_ENV$|CI$)/.test(k),
      ),
    ),
  });
  return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

export type Ident = {
  node: object;
  name: string;
  start: number;
  at: string;
};

export function identifiers(program: object): Ident[] {
  const out: Ident[] = [];
  const walk = (value: unknown, at: string): void => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, at);
      return;
    }
    const node = value as Record<string, unknown>;
    const type = node['type'];
    if (
      (type === 'Identifier' || type === 'JSXIdentifier') &&
      typeof node['name'] === 'string' &&
      typeof node['start'] === 'number'
    )
      out.push({ node, name: node['name'], start: node['start'], at });
    for (const [key, child] of Object.entries(node))
      if (key !== 'parent' && child !== null && typeof child === 'object')
        walk(child, `${String(type)}.${key}`);
  };
  walk(program, 'Program');
  return out;
}

export function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++)
    if (text.charCodeAt(i) === 10) line++;
  return line;
}

export function excerpt(text: string, offset: number): string {
  const from = text.lastIndexOf('\n', offset - 1) + 1;
  const to = text.indexOf('\n', offset);
  return text
    .slice(from, to < 0 ? undefined : to)
    .trim()
    .slice(0, 160);
}

export const read = (path: string): string => readFileSync(path, 'utf8');

export type Want =
  | { k: 'import'; from: string; imported: string }
  | { k: 'top' }
  | { k: 'global' }
  | { k: 'skip'; why: string };

export type TsRef = {
  start: number;
  name: string;
  where: 'value' | 'type';
  module: boolean;
  want: Want;
};

const AMBIENT_FLAG = (ts.NodeFlags as unknown as { Ambient: number }).Ambient;

const ambient = (node: ts.Node): boolean => {
  for (let a: ts.Node | undefined = node; a !== undefined; a = a.parent) {
    if (a.flags & AMBIENT_FLAG) return true;
    if (
      ts.canHaveModifiers(a) &&
      ts
        .getModifiers(a)
        ?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword) === true
    )
      return true;
  }
  return false;
};

const bodiless = (a: ts.Node): boolean =>
  (ts.isFunctionDeclaration(a) ||
    ts.isMethodDeclaration(a) ||
    ts.isConstructorDeclaration(a)) &&
  a.body === undefined;

const abstractOrDeclared = (a: ts.Node): boolean =>
  ts.isPropertyDeclaration(a) &&
  (ts.getModifiers(a) ?? []).some(
    (m) =>
      m.kind === ts.SyntaxKind.DeclareKeyword ||
      m.kind === ts.SyntaxKind.AbstractKeyword,
  );

export function typePosition(id: ts.Node): boolean {
  if (ambient(id)) return true;
  for (let a: ts.Node = id; !ts.isSourceFile(a); a = a.parent) {
    const up = a.parent;
    if (ts.isExpressionWithTypeArguments(a)) {
      const clause = up;
      const value = ts.isHeritageClause(clause)
        ? clause.token === ts.SyntaxKind.ExtendsKeyword &&
          ts.isClassLike(clause.parent)
        : !ts.isTypeNode(clause);
      if (!value) return true;
      continue;
    }
    if (ts.isTypeNode(a)) return true;
    if (ts.isInterfaceDeclaration(a) || ts.isTypeAliasDeclaration(a))
      return true;
    if (ts.isIndexSignatureDeclaration(a)) return true;
    if (bodiless(a) || abstractOrDeclared(a)) return true;
    if (ts.isParameter(a) && ts.isIdentifier(a.name) && a.name.text === 'this')
      return true;
    if (ts.isImportDeclaration(a) && a.importClause?.isTypeOnly === true)
      return true;
    if ((ts.isImportSpecifier(a) || ts.isExportSpecifier(a)) && a.isTypeOnly)
      return true;
    if (ts.isExportDeclaration(a) && a.isTypeOnly) return true;
    if (ts.isImportEqualsDeclaration(a) && a.isTypeOnly) return true;
  }
  return false;
}

function wantOf(sym: ts.Symbol): Want {
  const decls = sym.declarations ?? [];
  if (sym.flags & ts.SymbolFlags.Alias) {
    const d = decls[0];
    if (d === undefined) return { k: 'skip', why: 'alias with no declaration' };
    if (ts.isImportSpecifier(d)) {
      if (d.isTypeOnly || d.parent.parent.isTypeOnly)
        return { k: 'skip', why: 'type-only import' };
      const spec = d.parent.parent.parent.moduleSpecifier;
      return {
        k: 'import',
        from: ts.isStringLiteral(spec) ? spec.text : '?',
        imported: (d.propertyName ?? d.name).text,
      };
    }
    if (ts.isImportClause(d)) {
      if (d.isTypeOnly) return { k: 'skip', why: 'type-only import' };
      const spec = d.parent.moduleSpecifier;
      return {
        k: 'import',
        from: ts.isStringLiteral(spec) ? spec.text : '?',
        imported: 'default',
      };
    }
    if (ts.isNamespaceImport(d)) {
      if (d.parent.isTypeOnly) return { k: 'skip', why: 'type-only import' };
      const spec = d.parent.parent.moduleSpecifier;
      return {
        k: 'import',
        from: ts.isStringLiteral(spec) ? spec.text : '?',
        imported: '*',
      };
    }
    if (ts.isImportEqualsDeclaration(d))
      return d.isTypeOnly
        ? { k: 'skip', why: 'type-only import' }
        : { k: 'top' };
    return { k: 'skip', why: `alias ${ts.SyntaxKind[d.kind]}` };
  }
  if ((sym.flags & ts.SymbolFlags.Value) === 0)
    return { k: 'skip', why: 'a symbol with no value meaning' };
  if (decls.length > 0 && decls.every(ambient)) return { k: 'global' };
  return { k: 'top' };
}

export function tsReferences(
  files: ReadonlyArray<{ path: string; text: string }>,
): Map<string, TsRef[]> {
  const options: ts.CompilerOptions = {
    noResolve: true,
    noLib: true,
    types: [],
    noEmit: true,
    jsx: ts.JsxEmit.Preserve,
    experimentalDecorators: true,
    moduleDetection: ts.ModuleDetectionKind.Force,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
  };
  const texts = new Map(files.map((f) => [f.path, f.text]));
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name, lang) => {
    const text = texts.get(name);
    return text === undefined
      ? undefined
      : ts.createSourceFile(name, text, lang, true);
  };
  host.fileExists = (name) => texts.has(name);
  host.readFile = (name) => texts.get(name);
  const program = ts.createProgram([...texts.keys()], options, host);
  const checker = program.getTypeChecker();
  const out = new Map<string, TsRef[]>();
  for (const path of texts.keys()) {
    const sf = program.getSourceFile(path);
    if (sf === undefined) continue;
    const top = new Set<ts.Symbol>();
    const locals = (sf as unknown as { locals?: Map<string, ts.Symbol> })
      .locals;
    for (const s of locals?.values() ?? []) {
      top.add(s);
      const exported = (s as unknown as { exportSymbol?: ts.Symbol })
        .exportSymbol;
      if (exported !== undefined) top.add(exported);
    }
    const own = (sf as unknown as { symbol?: ts.Symbol }).symbol;
    for (const s of own?.exports?.values() ?? []) top.add(s);
    const refs: TsRef[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n)) {
        const sym = symbolAt(checker, n);
        if (sym !== undefined)
          refs.push({
            start: n.getStart(sf),
            name: n.text,
            where: typePosition(n) ? 'type' : 'value',
            module: top.has(sym),
            want: wantOf(sym),
          });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    out.set(path, refs);
  }
  return out;
}

const isDeclarationName = (
  ts as unknown as { isDeclarationName: (n: ts.Node) => boolean }
).isDeclarationName;

function symbolAt(
  checker: ts.TypeChecker,
  id: ts.Identifier,
): ts.Symbol | undefined {
  const up = id.parent;
  if (ts.isShorthandPropertyAssignment(up) && up.name === id)
    return checker.getShorthandAssignmentValueSymbol(up);
  if (ts.isExportSpecifier(up)) {
    if (up.parent.parent.moduleSpecifier !== undefined) return undefined;
    if ((up.propertyName ?? up.name) !== id) return undefined;
    return checker.getExportSpecifierLocalTargetSymbol(up);
  }
  if (isDeclarationName(id)) return undefined;
  return checker.getSymbolAtLocation(id);
}
