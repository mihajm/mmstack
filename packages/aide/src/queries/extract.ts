// Fact extraction for one project. This is the only module that calls TypeScript's API
// (`typescript/sync` and `typescript/ast`, public from 7.1); everything else works on the JSON facts.
// A session opens the project's programs once; `extractFiles` then reads any subset of its own files,
// each into its own part (FileFacts), so a refresh can re-read only the files it has to.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import * as ast from 'typescript/ast';
import type { Node, SourceFile } from 'typescript/ast';
import { API, SymbolFlags } from 'typescript/sync';
import type {
  Checker,
  Program,
  Project,
  Symbol as TsSymbol,
} from 'typescript/sync';
import { assemble } from './assemble.ts';
import type { ProjectConfig } from './config.ts';
import { leadingDoc } from './doc.ts';
import { DEFAULT_UNIT, TOP_LEVEL_UNIT } from './facts.ts';
import type {
  Facts,
  FileFacts,
  PackageUse,
  Load,
  ProviderEntry,
  TokenMention,
  UseEdge,
} from './facts.ts';
import { LIB_MARKERS, ownPredicate, relativeTo } from './paths.ts';

const K = ast.SyntaxKind;

const KIND = new Map<number, string>([
  [K.FunctionDeclaration, 'function'],
  [K.ClassDeclaration, 'class'],
  [K.InterfaceDeclaration, 'interface'],
  [K.TypeAliasDeclaration, 'type'],
  [K.EnumDeclaration, 'enum'],
  [K.ModuleDeclaration, 'namespace'],
]);

const SKIP = new Set<number>([
  K.ImportDeclaration,
  K.ExportDeclaration,
  K.ImportEqualsDeclaration,
]);

/** The identifier text of a node's `name`, when it has one. */
const nameText = (node: Node | undefined): string | undefined => {
  const name = (node as { readonly name?: Node } | undefined)?.name;
  return name && ast.isIdentifier(name) ? name.text : undefined;
};

const modifiersOf = (stmt: Node): readonly Node[] =>
  (stmt as { readonly modifiers?: readonly Node[] }).modifiers ?? [];

const hasExport = (stmt: Node): boolean =>
  modifiersOf(stmt).some((m) => m.kind === K.ExportKeyword);

const hasDefault = (stmt: Node): boolean =>
  modifiersOf(stmt).some((m) => m.kind === K.DefaultKeyword);

/** Per-session naming: real-cased relative paths. */
interface Naming {
  readonly root: string;
  readonly isOwn: (path: string) => boolean;
  /** Relative path with the program's own spelling; handles carry lower-cased paths. */
  readonly rel: (path: string) => string;
  /** The package a file outside the project belongs to, for package uses; undefined when none. */
  readonly packageOf: (path: string) => string | undefined;
}

const declId = (naming: Naming, file: string, name: string) =>
  `${naming.rel(file)}::${name}`;

/** The top-level statement holding a node and, for a variable statement, the declarator. */
const enclosing = (
  node: Node,
): { stmt: Node; declarator: Node | undefined } => {
  let n = node;
  let declarator: Node | undefined;
  while (n.parent && !ast.isSourceFile(n.parent)) {
    if (n.kind === K.VariableDeclaration) declarator = n;
    n = n.parent;
  }
  return {
    stmt: n,
    declarator: n.kind === K.VariableStatement ? declarator : undefined,
  };
};

/** `export default x;` with a bare name only passes `x` on: it is no unit of its own. */
const bareDefault = (stmt: Node): boolean =>
  ast.isExportAssignment(stmt) &&
  !stmt.isExportEquals &&
  ast.isIdentifier(stmt.expression);

/**
 * The unit a top-level statement's code belongs to: the declared name; `default` for an `export default`
 * expression or an anonymous default function or class; `(top-level)` for any other statement (one unit
 * per file). Undefined for imports, exports, empty statements and a bare `export default x;`.
 */
const unitOf = (
  stmt: Node,
  declarator: Node | undefined,
): string | undefined => {
  if (
    SKIP.has(stmt.kind) ||
    stmt.kind === K.EmptyStatement ||
    bareDefault(stmt)
  )
    return undefined;
  if (stmt.kind === K.VariableStatement)
    return nameText(declarator) ?? TOP_LEVEL_UNIT;
  if (ast.isExportAssignment(stmt))
    return stmt.isExportEquals ? TOP_LEVEL_UNIT : DEFAULT_UNIT;
  if (KIND.has(stmt.kind)) {
    return nameText(stmt) ?? (hasDefault(stmt) ? DEFAULT_UNIT : TOP_LEVEL_UNIT);
  }
  return TOP_LEVEL_UNIT;
};

/** Id of the top-level unit a node sits in, or undefined. */
const declIdOf = (
  naming: Naming,
  node: Node,
  file: string,
): string | undefined => {
  const { stmt, declarator } = enclosing(node);
  const unit = unitOf(stmt, declarator);
  return unit === undefined ? undefined : declId(naming, file, unit);
};

/** Id of the top-level declaration a declaration node IS: never a member of one. */
const declIdOfDeclaration = (
  naming: Naming,
  node: Node | undefined,
  file: string,
) => {
  if (!node?.parent) return undefined;
  if (ast.isSourceFile(node.parent)) {
    const unit =
      KIND.has(node.kind) ||
      (ast.isExportAssignment(node) && !node.isExportEquals);
    return unit ? declIdOf(naming, node, file) : undefined;
  }
  const stmt = node.parent.parent;
  const top =
    node.kind === K.VariableDeclaration && stmt?.kind === K.VariableStatement;
  return top && stmt.parent && ast.isSourceFile(stmt.parent)
    ? declIdOf(naming, node, file)
    : undefined;
};

type FileDecl = FileFacts['decls'][number];

/** Top-level units of one file, in order; a name declared twice is merged, keeping the first doc. */
const declsOf = (sf: SourceFile) => {
  const decls = new Map<string, FileDecl>();
  const listed = new Set<string>();
  const add = (name: string, kind: string, exported: boolean, doc?: string) => {
    const prev = decls.get(name);
    if (prev) {
      const keep = prev.doc ?? doc;
      const merged = {
        name,
        kind: prev.kind,
        exported: prev.exported || exported,
      };
      decls.set(name, keep === undefined ? merged : { ...merged, doc: keep });
    } else
      decls.set(
        name,
        doc === undefined
          ? { name, kind, exported }
          : { name, kind, exported, doc },
      );
  };
  const loose = () => add(TOP_LEVEL_UNIT, 'statements', false);
  for (const stmt of sf.statements) {
    const doc = leadingDoc(sf.text, stmt.pos, stmt.end);
    if (ast.isExportDeclaration(stmt) && !stmt.moduleSpecifier) {
      const clause = stmt.exportClause;
      if (clause && ast.isNamedExports(clause)) {
        for (const el of clause.elements) {
          const n = el.propertyName ?? el.name;
          if (ast.isIdentifier(n)) listed.add(n.text);
        }
      }
    } else if (ast.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ast.isIdentifier(d.name))
          add(d.name.text, 'const', hasExport(stmt), doc);
        else loose();
      }
    } else if (ast.isExportAssignment(stmt)) {
      if (stmt.isExportEquals) loose();
      else if (!bareDefault(stmt))
        add(DEFAULT_UNIT, 'default-export', true, doc);
    } else if (KIND.has(stmt.kind)) {
      const kind = KIND.get(stmt.kind) ?? '';
      const name = nameText(stmt);
      if (name) add(name, kind, hasExport(stmt), doc);
      else if (hasDefault(stmt)) add(DEFAULT_UNIT, kind, true, doc);
      else loose();
    } else if (!SKIP.has(stmt.kind) && stmt.kind !== K.EmptyStatement) loose();
  }
  for (const name of listed) {
    const d = decls.get(name);
    if (d) decls.set(name, { ...d, exported: true });
  }
  return [...decls.values()];
};

/** True when the identifier sits in a type position. `class A extends B` is a value use of B. */
const inType = (id: Node): boolean => {
  for (
    let n: Node | undefined = id.parent;
    n && !ast.isSourceFile(n);
    n = n.parent
  ) {
    if (ast.isHeritageClause(n)) {
      return !(
        n.token === K.ExtendsKeyword && n.parent?.kind === K.ClassDeclaration
      );
    }
    if (n.kind === K.ExpressionWithTypeArguments) continue;
    if (
      ast.isTypeNode(n) ||
      ast.isInterfaceDeclaration(n) ||
      ast.isTypeAliasDeclaration(n)
    ) {
      return true;
    }
    if (ast.isStatement(n)) return false;
  }
  return false;
};

/** `@scope/name` or `name` for a path inside node_modules. */
const packageOf = (path: string): string | undefined => {
  const at = path.lastIndexOf('/node_modules/');
  if (at < 0) return undefined;
  const [first = '', second = ''] = path.slice(at + 14).split('/');
  return first.startsWith('@') ? `${first}/${second}` : first;
};

/**
 * True when a module namespace named by this identifier is only stepped into (`ns.x`, `ns.X` in a
 * type, `ns.inner.x`). Any other use lets the namespace object out as a value or type; then a
 * property access anywhere downstream can resolve to one of its exports through inference.
 */
const namespaceStep = (id: Node): boolean => {
  let n = id;
  const p = n.parent;
  if (
    p &&
    ((ast.isPropertyAccessExpression(p) && p.name === n) ||
      (ast.isQualifiedName(p) && p.right === n))
  ) {
    n = p;
  }
  const q = n.parent;
  return (
    !!q &&
    ((ast.isPropertyAccessExpression(q) && q.expression === n) ||
      (ast.isQualifiedName(q) && q.left === n))
  );
};

/** The node with the parentheses around it, if any. */
const outer = (node: Node): Node => {
  let n = node;
  while (n.parent && n.parent.kind === K.ParenthesizedExpression) n = n.parent;
  return n;
};

/**
 * True when the namespace an `import()` call loads is stepped into right where it is made:
 * `import(x).then((m) => m.Y)` with `m` used only as `m.Y`, or `(await import(x)).Y`. Then only `Y`
 * leaves, and `Y` is checked like any identifier. The lazy-route idiom of Angular is the common case.
 */
const steppedInPlace = (call: Node): boolean => {
  let n = outer(call);
  let awaited = false;
  if (n.parent && ast.isAwaitExpression(n.parent)) {
    n = outer(n.parent);
    awaited = true;
  }
  const p = n.parent;
  if (!p || !ast.isPropertyAccessExpression(p) || p.expression !== n)
    return false;
  if (awaited) return true;
  const then = p.parent;
  if (
    p.name.text !== 'then' ||
    !then ||
    !ast.isCallExpression(then) ||
    then.expression !== p
  )
    return false;
  const [fn] = then.arguments;
  if (!fn || !(ast.isArrowFunction(fn) || ast.isFunctionExpression(fn)))
    return false;
  const [param] = fn.parameters;
  if (!param) return true;
  const name = param.name;
  if (!ast.isIdentifier(name)) return false;
  let stepped = true;
  const visit = (x: Node): undefined => {
    if (ast.isIdentifier(x) && x.text === name.text && !namespaceStep(x))
      stepped = false;
    x.forEachChild(visit);
  };
  visit(fn.body);
  return stepped;
};

/**
 * The names a stepped-in-place `import()` steps into (`Y` in `(await import(x)).Y` or in
 * `import(x).then((m) => m.Y)`); empty when the callback takes no parameter.
 */
const stepsOf = (call: Node): Node[] => {
  const n = outer(call);
  if (n.parent && ast.isAwaitExpression(n.parent)) {
    const p = outer(n.parent).parent;
    return p && ast.isPropertyAccessExpression(p) ? [p.name] : [];
  }
  const then = n.parent?.parent;
  const fn = then && ast.isCallExpression(then) ? then.arguments[0] : undefined;
  if (!fn || !(ast.isArrowFunction(fn) || ast.isFunctionExpression(fn)))
    return [];
  const [param] = fn.parameters;
  if (!param || !ast.isIdentifier(param.name)) return [];
  const own = param.name;
  const name = own.text;
  const out: Node[] = [];
  const visit = (x: Node): undefined => {
    const p = x.parent;
    if (ast.isIdentifier(x) && x.text === name && p && x !== own) {
      if (ast.isPropertyAccessExpression(p) && p.expression === x)
        out.push(p.name);
      else if (ast.isQualifiedName(p) && p.left === x) out.push(p.right);
    }
    x.forEachChild(visit);
  };
  visit(fn.body);
  return out;
};

/** The name of a property assignment, when it is an identifier or a string. */
const propName = (p: Node): string | undefined => {
  const name = (p as { readonly name?: Node }).name;
  return name && (ast.isIdentifier(name) || ast.isStringLiteral(name))
    ? name.text
    : undefined;
};

const USE = new Map<string, ProviderEntry['kind']>([
  ['useValue', 'value'],
  ['useClass', 'class'],
  ['useFactory', 'factory'],
  ['useExisting', 'existing'],
]);

/** Names of the global object; a bare use of one lets it out like a module namespace. */
const GLOBAL_OBJECTS = new Set(['globalThis', 'window', 'self']);

/**
 * Names a library under the root that the project excludes, for package uses: the `name` of its
 * package.json, else its folder relative to the root. The library is the nearest folder below the root
 * holding a manifest; undefined when there is none.
 */
const libraryNamer = (root: string) => {
  const byDir = new Map<string, string | undefined>();
  const named = (dir: string): string | undefined => {
    if (dir.length <= root.length) return undefined;
    if (byDir.has(dir)) return byDir.get(dir);
    let name: string | undefined;
    if (LIB_MARKERS.some((m) => existsSync(join(dir, m)))) {
      try {
        const manifest = JSON.parse(
          readFileSync(join(dir, 'package.json'), 'utf8'),
        ) as {
          name?: unknown;
        };
        if (typeof manifest.name === 'string' && manifest.name)
          name = manifest.name;
      } catch {
        // no package.json, or not JSON: named by its folder
      }
      name ??= relativeTo(root, dir);
    } else name = named(dirname(dir));
    byDir.set(dir, name);
    return name;
  };
  return (path: string) => named(dirname(path));
};

const textOf = (sf: SourceFile, node: Node) =>
  sf.text.slice(node.pos, node.end).trim();

/** What other files can see of this one: see FileFacts.shape. Also the passThrough and global flags. */
const surfaceOf = (sf: SourceFile) => {
  const parts: string[] = [];
  let passThrough = false;
  let global = !sf.externalModuleIndicator || sf.moduleAugmentations.length > 0;
  global ||= sf.ambientModuleNames.length > 0;
  for (const stmt of sf.statements) {
    const mods = modifiersOf(stmt)
      .map((m) => m.kind)
      .join(',');
    if (ast.isExportDeclaration(stmt) || ast.isExportAssignment(stmt))
      passThrough = true;
    if (ast.isImportEqualsDeclaration(stmt) && hasExport(stmt))
      passThrough = true;
    if (
      ast.isModuleDeclaration(stmt) &&
      !(ast.isIdentifier(stmt.name) && stmt.name.text !== 'global')
    ) {
      global = true;
    }
    if (
      SKIP.has(stmt.kind) ||
      ast.isExportAssignment(stmt) ||
      ast.isModuleDeclaration(stmt)
    ) {
      parts.push(textOf(sf, stmt));
    } else if (ast.isVariableStatement(stmt)) {
      const list = stmt.declarationList;
      const names = list.declarations.map((d) => textOf(sf, d.name)).join(',');
      parts.push(`var ${list.flags}|${mods}|${names}`);
    } else if (KIND.has(stmt.kind)) {
      parts.push(`${stmt.kind}|${mods}|${nameText(stmt) ?? ''}`);
    }
  }
  const shape = createHash('sha256').update(parts.join('\n')).digest('hex');
  return { shape, passThrough, global };
};

interface Unit {
  readonly tsconfig: string;
  readonly program: Program;
  readonly checker: Checker;
  /** Own files read through this program: absolute, program spelling. */
  readonly files: readonly string[];
  /** Alias resolution by symbol id: getAliasedSymbol has no batched form in the API. */
  readonly aliases: Map<number, TsSymbol | undefined>;
  /** Declaration handle -> the top-level declaration id it is, if any. */
  readonly targets: Map<string, string | undefined>;
  /** Module symbol id -> its default export, resolved through aliases. */
  readonly defaults: Map<number, TsSymbol | undefined>;
}

const resolveAlias = (unit: Unit, symbol: TsSymbol | undefined) => {
  if (!symbol || !(symbol.flags & SymbolFlags.Alias)) return symbol;
  if (!unit.aliases.has(symbol.id))
    unit.aliases.set(symbol.id, unit.checker.getAliasedSymbol(symbol));
  return unit.aliases.get(symbol.id);
};

interface Spec {
  readonly node: Node;
  /** The specifier hands out the namespace object itself: `import('x')`, `typeof import('x')`. */
  readonly whole: boolean;
}

/** Reads one own file into its part of the facts. */
const extractFile = (naming: Naming, unit: Unit, file: string): FileFacts => {
  const sf = unit.program.getSourceFile(file);
  if (!sf) throw new Error(`TypeScript 7 has no source for ${file}`);
  const ids: Node[] = [];
  const specs: Spec[] = [];
  const injects: { node: Node; callee: Node; arg: Node }[] = [];
  /** `import(x)` calls that hand the namespace on whole: they land on the module's default export. */
  const loads: { node: Node; arg: Node }[] = [];
  /** Every `import()` of a string specifier, with the names it steps into in place. */
  const dynamic: { node: Node; arg: Node; whole: boolean; steps: Node[] }[] =
    [];
  const provides: { node: Node; arg: Node }[] = [];
  /** `const T = new InjectionToken(d, { factory })`: the token's own default provider. */
  const factories: { node: Node; callee: Node; name: Node; value: Node }[] = [];
  const spec = (node: Node | undefined, whole: boolean) => {
    if (node && ast.isStringLiteral(node)) specs.push({ node, whole });
  };
  const visit = (node: Node): undefined => {
    if (ast.isIdentifier(node)) ids.push(node);
    else if (ast.isImportTypeNode(node)) {
      const arg = node.argument;
      if (ast.isLiteralTypeNode(arg)) spec(arg.literal, !node.qualifier);
    } else if (ast.isCallExpression(node)) {
      const [arg] = node.arguments;
      const callee = node.expression;
      if (callee.kind === K.ImportKeyword) {
        const whole = !steppedInPlace(node);
        spec(arg, whole);
        if (whole && arg && ast.isStringLiteral(arg)) loads.push({ node, arg });
        if (arg && ast.isStringLiteral(arg))
          dynamic.push({ node, arg, whole, steps: whole ? [] : stepsOf(node) });
      } else if (
        ast.isIdentifier(callee) &&
        callee.text === 'inject' &&
        arg &&
        ast.isIdentifier(arg)
      ) {
        injects.push({ node, callee, arg });
      }
    } else if (ast.isNewExpression(node)) {
      const callee = node.expression;
      const options = node.arguments?.[1];
      const holder = node.parent;
      const factory =
        options && ast.isObjectLiteralExpression(options)
          ? options.properties.find(
              (p) => ast.isPropertyAssignment(p) && propName(p) === 'factory',
            )
          : undefined;
      if (
        factory &&
        ast.isPropertyAssignment(factory) &&
        ast.isIdentifier(callee) &&
        holder &&
        ast.isVariableDeclaration(holder) &&
        ast.isIdentifier(holder.name)
      ) {
        factories.push({
          node,
          callee,
          name: holder.name,
          value: factory.initializer,
        });
      }
    } else if (ast.isPropertyAssignment(node)) {
      const { initializer } = node;
      if (propName(node) === 'provide' && ast.isIdentifier(initializer))
        provides.push({ node, arg: initializer });
    }
    node.forEachChild(visit);
  };
  for (const stmt of sf.statements) {
    if (ast.isImportDeclaration(stmt) || ast.isExportDeclaration(stmt))
      spec(stmt.moduleSpecifier, false);
    else if (
      ast.isImportEqualsDeclaration(stmt) &&
      ast.isExternalModuleReference(stmt.moduleReference)
    ) {
      spec(stmt.moduleReference.expression, false);
    }
    if (!SKIP.has(stmt.kind)) visit(stmt);
  }
  const nodes = [...ids, ...specs.map((s) => s.node)];
  const symbols = nodes.length ? unit.checker.getSymbolAtLocation(nodes) : [];
  const symbolAt = new Map(nodes.map((n, i) => [n, symbols[i]]));
  const target = (d: {
    path: string;
    index: number;
    resolve: () => Node | undefined;
  }) => {
    const key = `${d.path}#${d.index}`;
    if (!unit.targets.has(key))
      unit.targets.set(key, declIdOfDeclaration(naming, d.resolve(), d.path));
    return unit.targets.get(key);
  };

  // `lets`: own modules whose namespace object this file lets out; `refs`: own files declaring what
  // this file's identifiers resolve to. Together they say where inferred types can carry a namespace.
  const lets = new Set<string>();
  const refs = new Set<string>();
  let escapes = false;
  const uses = new Map<string, 'value' | 'type'>();
  /** Edges from identifiers that are not a name stepped into by an `import()`. */
  const stepped = new Set(dynamic.flatMap((d) => d.steps));
  const statics = new Set<string>();
  const packageUses = new Map<string, 'value' | 'type'>();
  const external = new Map<
    string,
    { identifiers: number; from: Set<string> }
  >();
  /** The identifier names an import binding, or steps into a module namespace bound by an import. */
  const imported = (id: Node, raw: TsSymbol | undefined): boolean => {
    if (raw && raw.flags & SymbolFlags.Alias) return true;
    const p = id.parent;
    let left: Node | undefined;
    if (p && ast.isPropertyAccessExpression(p) && p.name === id)
      left = p.expression;
    else if (p && ast.isQualifiedName(p) && p.right === id) left = p.left;
    if (!left || !ast.isIdentifier(left)) return false;
    const l = symbolAt.get(left);
    if (!l || !(l.flags & SymbolFlags.Alias)) return false;
    const kind = resolveAlias(unit, l)?.declarations?.[0]?.kind;
    return kind === K.SourceFile || kind === K.ModuleDeclaration;
  };
  for (const id of ids) {
    const raw = symbolAt.get(id);
    const symbol = resolveAlias(unit, raw);
    const d = symbol?.declarations?.[0];
    if (d && naming.isOwn(d.path)) {
      const at = naming.rel(d.path);
      if (d.kind === K.SourceFile && !namespaceStep(id)) lets.add(at);
      if (at !== naming.rel(file)) refs.add(`${at}#${d.index}`);
    } else if (
      d &&
      ast.isIdentifier(id) &&
      GLOBAL_OBJECTS.has(id.text) &&
      !namespaceStep(id)
    ) {
      // The global object let out: its properties include the top-level declarations of own scripts.
      escapes = true;
    }
    const from = declIdOf(naming, id, file);
    if (!from || !symbol || !d) continue;
    if (!naming.isOwn(d.path)) {
      const pkg =
        packageOf(d.path) ??
        (relativeTo(naming.root, d.path)
          ? '(excluded from project)'
          : '(other)');
      const e = external.get(pkg) ?? {
        identifiers: 0,
        from: new Set<string>(),
      };
      e.identifiers++;
      e.from.add(from);
      external.set(pkg, e);
      // A module's own symbol (a namespace import binding) is no export of it: not a use.
      const module = d.kind === K.SourceFile || symbol.name.startsWith('"');
      const owner =
        !module && imported(id, raw) ? naming.packageOf(d.path) : undefined;
      if (owner) {
        const key = `${from}|${owner}|${symbol.name}`;
        if (!(symbol.flags & SymbolFlags.Value) || inType(id)) {
          if (!packageUses.has(key)) packageUses.set(key, 'type');
        } else packageUses.set(key, 'value');
      }
      continue;
    }
    const to = target(d);
    if (!to || to === from) continue;
    const edge = `${from}|${to}`;
    if (!stepped.has(id)) statics.add(edge);
    const typeUse = !(symbol.flags & SymbolFlags.Value) || inType(id);
    if (!typeUse) uses.set(edge, 'value');
    else if (!uses.has(edge)) uses.set(edge, 'type');
  }

  // A whole `import(x)` lands on x's default export when x has one (through re-exports).
  for (const load of loads) {
    const module = symbolAt.get(load.arg);
    const md = module?.declarations?.[0];
    if (!module || !md || md.kind !== K.SourceFile || !naming.isOwn(md.path))
      continue;
    if (!unit.defaults.has(module.id)) {
      const member = unit.checker.getMemberInModuleExports(
        module,
        DEFAULT_UNIT,
      );
      unit.defaults.set(module.id, resolveAlias(unit, member));
    }
    const dd = unit.defaults.get(module.id)?.declarations?.[0];
    const from = declIdOf(naming, load.node, file);
    if (!dd || !from || !naming.isOwn(dd.path)) continue;
    const to = target(dd);
    if (to && to !== from) uses.set(`${from}|${to}`, 'value');
  }

  // Lazy loads: every own module an `import()` loads, and what it lands on.
  const lazy = new Map<string, Load>();
  for (const d of dynamic) {
    const md = symbolAt.get(d.arg)?.declarations?.[0];
    const from = declIdOf(naming, d.node, file);
    if (!md || md.kind !== K.SourceFile || !naming.isOwn(md.path) || !from)
      continue;
    const at = naming.rel(md.path);
    const landing = d.whole
      ? [unit.defaults.get(symbolAt.get(d.arg)?.id ?? -1)?.declarations?.[0]]
      : d.steps.length
        ? d.steps.map(
            (x) => resolveAlias(unit, symbolAt.get(x))?.declarations?.[0],
          )
        : [undefined];
    for (const dd of landing) {
      const lands =
        (dd && naming.isOwn(dd.path) ? target(dd) : undefined) ?? null;
      const also = lands !== null && statics.has(`${from}|${lands}`);
      lazy.set(`${from}|${at}|${lands}|${d.whole}`, [
        from,
        at,
        lands,
        also,
        d.whole,
      ]);
    }
  }

  const imports = new Set<string>();
  let unresolved = false;
  for (const s of specs) {
    const d = symbolAt.get(s.node)?.declarations?.[0];
    if (!d) unresolved = true;
    else if (naming.isOwn(d.path)) {
      imports.add(naming.rel(d.path));
      if (s.whole) lets.add(naming.rel(d.path));
    }
  }

  /** Own declarations named anywhere inside `value`. */
  const named = (value: Node): string[] => {
    const out = new Set<string>();
    const walk = (n: Node): undefined => {
      if (ast.isIdentifier(n)) {
        const d = resolveAlias(unit, symbolAt.get(n))?.declarations?.[0];
        const to = d && naming.isOwn(d.path) ? target(d) : undefined;
        if (to) out.add(to);
      }
      n.forEachChild(walk);
    };
    walk(value);
    return [...out].toSorted();
  };
  /** The provider entry a `provide: T` property belongs to: its kind, multi flag and what it provides. */
  const entryOf = (node: Node): ProviderEntry => {
    const literal = node.parent;
    const props =
      literal && ast.isObjectLiteralExpression(literal)
        ? literal.properties
        : [];
    let kind: ProviderEntry['kind'] = 'unknown';
    let multi = false;
    const given: string[] = [];
    for (const p of props) {
      if (!ast.isPropertyAssignment(p)) continue;
      const k = USE.get(propName(p) ?? '');
      if (k) {
        kind = k;
        given.push(...named(p.initializer));
      } else if (propName(p) === 'multi')
        multi = p.initializer.kind === K.TrueKeyword;
    }
    return { kind, multi, provides: [...new Set(given)].toSorted() };
  };
  const tokens: TokenMention[] = [];
  const mention = (
    symbol: TsSymbol | undefined,
    node: Node,
    role: TokenMention['role'],
    provider?: ProviderEntry,
  ) => {
    const s = resolveAlias(unit, symbol);
    const d = s?.declarations?.[0];
    if (!s || !d) return;
    const own = naming.isOwn(d.path);
    const decl = own ? (target(d) ?? null) : null;
    const at = own ? naming.rel(d.path) : null;
    const key = !own
      ? `x:${d.path}#${d.index}`
      : decl
        ? `d:${decl}`
        : `f:${at}::${s.name}`;
    const isClass = !!(s.flags & SymbolFlags.Class);
    tokens.push({
      key,
      name: s.name,
      own,
      isClass,
      decl,
      file: at,
      role,
      at: declIdOf(naming, node, file) ?? null,
      ...(provider ? { provider } : {}),
    });
  };
  const fromAngular = (callee: Node) =>
    /@angular\/core/.test(
      resolveAlias(unit, symbolAt.get(callee))?.declarations?.[0]?.path ?? '',
    );
  for (const c of injects) {
    if (fromAngular(c.callee)) mention(symbolAt.get(c.arg), c.node, 'inject');
  }
  for (const c of provides)
    mention(symbolAt.get(c.arg), c.node, 'provide', entryOf(c.node));
  for (const f of factories) {
    if (!fromAngular(f.callee)) continue;
    const entry: ProviderEntry = {
      kind: 'default-factory',
      multi: false,
      provides: named(f.value),
    };
    mention(symbolAt.get(f.name), f.node, 'provide', entry);
  }

  const edges: UseEdge[] = [...uses].map(([key, mode]): UseEdge => {
    const [from = '', to = ''] = key.split('|');
    return [from, to, mode];
  });
  return {
    unit: unit.tsconfig,
    decls: declsOf(sf),
    uses: edges,
    packageUses: [...packageUses]
      .map(([key, mode]): PackageUse => {
        const [from = '', pkg = '', name = ''] = key.split('|');
        return [from, pkg, name, mode];
      })
      .toSorted((a, b) => a.join('|').localeCompare(b.join('|'))),
    loads: [...lazy.values()].toSorted((a, b) =>
      a.join('|').localeCompare(b.join('|')),
    ),
    tokens,
    identifiers: ids.length,
    external: Object.fromEntries(
      [...external].map(([pkg, e]) => [
        pkg,
        { identifiers: e.identifiers, from: [...e.from].toSorted() },
      ]),
    ),
    imports: [...imports].toSorted(),
    refs: [...refs].toSorted(),
    lets: [...lets].toSorted(),
    specs: specs.map((s) => (ast.isStringLiteral(s.node) ? s.node.text : '')),
    unresolved,
    ...surfaceOf(sf),
    escapes: escapes || lets.size > 0,
  };
};

/**
 * Config and option diagnostics. Global diagnostics make the checker check every file (13 s on mmstack),
 * so they are only gathered on request, by the measurement script.
 */
const diagnosticsOf = (project: Project, global: boolean): string[] => {
  const p = project.program;
  const all = [
    ...p.getConfigFileParsingDiagnostics(),
    ...p.getProgramDiagnostics(),
    ...(global ? p.getGlobalDiagnostics() : []),
  ];
  return all.map((d) => `${project.configFileName}: TS${d.code} ${d.text}`);
};

/** Folders the tsconfigs write build output to, relative to the root. */
const outDirsOf = (root: string, projects: readonly Project[]): string[] =>
  projects.flatMap((project) => {
    const { outDir, declarationDir } = project.parsedCommandLine.options;
    const base = project.configFileName
      ? dirname(project.configFileName)
      : root;
    return [outDir, declarationDir].flatMap((dir) => {
      if (!dir) return [];
      const abs = isAbsolute(dir) ? dir : resolve(base, dir);
      const rel = relativeTo(root, abs);
      return rel === undefined ? [] : [rel];
    });
  });

export interface ExtractOptions {
  /** Also gather global diagnostics: slow, for measurement only. */
  readonly globalDiagnostics?: boolean;
}

/** A project's programs, opened once; any subset of its own files can then be read. */
export interface Session {
  /** Every own source file, relative to the root, sorted. */
  readonly own: readonly string[];
  /** The tsconfig an own file is read through. */
  readonly unitOf: (rel: string) => string | undefined;
  readonly programFiles: number;
  readonly diagnostics: readonly string[];
  readonly extract: (rels: Iterable<string>) => Map<string, FileFacts>;
  readonly close: () => void;
}

/** Opens every tsconfig of a project with TypeScript 7, in one snapshot. */
export const openSession = (
  config: ProjectConfig,
  options: ExtractOptions = {},
): Session => {
  const api = new API({ cwd: config.root });
  try {
    const snapshot = api.createSnapshot({
      openProjects: [...config.tsconfigs],
    });
    const opened = config.tsconfigs.map((tsconfig) => {
      const project =
        snapshot.getConfiguredProject(tsconfig) ??
        snapshot
          .getProjects()
          .find(
            (p) => p.configFileName?.toLowerCase() === tsconfig.toLowerCase(),
          );
      if (!project) throw new Error(`TypeScript did not open ${tsconfig}`);
      return { tsconfig, project };
    });
    const projects = opened.map((o) => o.project);
    const isOwn = ownPredicate({
      root: config.root,
      outDirs: outDirsOf(config.root, projects),
      exclude: config.exclude,
    });
    const libraryOf = libraryNamer(config.root);
    const realPath = new Map<string, string>();
    for (const p of projects) {
      for (const f of p.program.getSourceFileNames())
        realPath.set(f.toLowerCase(), f);
    }
    const naming: Naming = {
      root: config.root,
      isOwn,
      packageOf: (path) =>
        packageOf(path) ??
        (relativeTo(config.root, path) === undefined
          ? undefined
          : libraryOf(path)),
      rel: (path) => {
        const real = realPath.get(path.toLowerCase()) ?? path;
        return relativeTo(config.root, real) ?? real;
      },
    };
    // Each own file is read through the first program that holds it.
    const taken = new Set<string>();
    const byRel = new Map<string, { unit: Unit; file: string }>();
    opened.forEach(({ tsconfig, project: p }) => {
      const files = p.program
        .getSourceFileNames()
        .filter((f) => isOwn(f) && !taken.has(f.toLowerCase()))
        .toSorted();
      for (const f of files) taken.add(f.toLowerCase());
      const unit: Unit = {
        tsconfig,
        program: p.program,
        checker: p.checker,
        files,
        aliases: new Map(),
        targets: new Map(),
        defaults: new Map(),
      };
      for (const f of files) byRel.set(naming.rel(f), { unit, file: f });
    });
    const diagnostics = [
      ...new Set(
        projects.flatMap((p) => diagnosticsOf(p, !!options.globalDiagnostics)),
      ),
    ];
    return {
      own: [...byRel.keys()].toSorted(),
      unitOf: (rel) => byRel.get(rel)?.unit.tsconfig,
      programFiles: realPath.size,
      diagnostics,
      extract: (rels) => {
        const out = new Map<string, FileFacts>();
        for (const rel of rels) {
          const at = byRel.get(rel);
          if (!at)
            throw new Error(`${rel} is not an own source of ${config.name}`);
          out.set(rel, extractFile(naming, at.unit, at.file));
        }
        return out;
      },
      close: () => api.close(),
    };
  } catch (error) {
    api.close();
    throw error;
  }
};

/** Extracts every own file of a project: the full extraction. */
export const extractProject = (
  config: ProjectConfig,
  options: ExtractOptions = {},
): Facts => {
  const t0 = performance.now();
  const extractedAt = new Date().toISOString();
  const session = openSession(config, options);
  try {
    const parts = session.extract(session.own);
    return assemble(config, parts, {
      extractedAt,
      ms: Math.round(performance.now() - t0),
      mode: 'full',
      extracted: parts.size,
      programFiles: session.programFiles,
      diagnostics: session.diagnostics,
    });
  } finally {
    session.close();
  }
};
