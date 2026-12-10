// Lookup tables over one project's facts, built once per facts object, and the row shapes the queries
// share. Pure.
import type { Decl, Facts, Load, PackageUse, Site, Token } from './facts.ts';

export interface ProjectFacts {
  readonly project: string;
  readonly facts: Facts;
}

export type Mode = 'runtime' | 'type-only' | 'any';
export type Direction = 'users' | 'uses';

export interface Edge {
  readonly id: string;
  readonly mode: 'value' | 'type';
}

const LIMIT = 400;

export const capped = <T>(rows: readonly T[]) =>
  rows.length > LIMIT
    ? { total: rows.length, shown: LIMIT, rows: rows.slice(0, LIMIT) }
    : rows;

export const wants = (edgeMode: Edge['mode'], mode: Mode) =>
  mode === 'any' ||
  (mode === 'runtime' ? edgeMode === 'value' : edgeMode === 'type');

const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

export interface Index {
  readonly decls: ReadonlyMap<string, Decl>;
  readonly byName: ReadonlyMap<string, readonly Decl[]>;
  readonly tokensByName: ReadonlyMap<string, readonly Token[]>;
  readonly usersOf: ReadonlyMap<string, readonly Edge[]>;
  readonly usedBy: ReadonlyMap<string, readonly Edge[]>;
  /** Own declarations that are injection tokens (not classes): where `reach` stops by default. */
  readonly tokenDecls: ReadonlySet<string>;
  readonly tokenByDecl: ReadonlyMap<string, Token>;
  /**
   * Declaration -> the token provider entries that provide it (named in a use* value), for tokens in
   * `tokenDecls`; entries at the token's own declaration (a default factory) are left out, since the
   * token's declaration already refers to what it names.
   */
  readonly providedUnder: ReadonlyMap<
    string,
    readonly { token: string; site: Site }[]
  >;
  /** Package uses by exported name. */
  readonly packageUses: ReadonlyMap<string, readonly PackageUse[]>;
  /** Declaration -> its dynamic imports. */
  readonly loadsOf: ReadonlyMap<string, readonly Load[]>;
  /**
   * `from|to` for edges that exist only through a dynamic import, whole or stepped into in place (no
   * static reference makes the same edge): where `reach` stops by default.
   */
  readonly lazyEdges: ReadonlySet<string>;
}

const indexes = new WeakMap<Facts, Index>();

export const indexOf = (facts: Facts): Index => {
  const known = indexes.get(facts);
  if (known) return known;
  const byName = new Map<string, Decl[]>();
  for (const d of facts.decls) push(byName, d.name, d);
  const tokensByName = new Map<string, Token[]>();
  for (const t of facts.tokens) push(tokensByName, t.name, t);
  const usersOf = new Map<string, Edge[]>();
  const usedBy = new Map<string, Edge[]>();
  for (const [from, to, mode] of facts.uses) {
    push(usersOf, to, { id: from, mode });
    push(usedBy, from, { id: to, mode });
  }
  const packageUses = new Map<string, PackageUse[]>();
  for (const u of facts.packageUses) push(packageUses, u[2], u);
  const tokenDecls = new Set(
    facts.tokens.flatMap((t) =>
      t.own && !t.isClass && t.decl ? [t.decl] : [],
    ),
  );
  const tokenByDecl = new Map<string, Token>();
  const providedUnder = new Map<string, { token: string; site: Site }[]>();
  for (const t of facts.tokens) {
    if (!t.decl || !tokenDecls.has(t.decl)) continue;
    tokenByDecl.set(t.decl, t);
    for (const site of t.provide) {
      if (site.decl === t.decl) continue;
      for (const id of site.provider?.provides ?? [])
        push(providedUnder, id, { token: t.decl, site });
    }
  }
  const loadsOf = new Map<string, Load[]>();
  const lazyEdges = new Set<string>();
  for (const l of facts.loads) {
    push(loadsOf, l[0], l);
    if (l[2] !== null && !l[3]) lazyEdges.add(`${l[0]}|${l[2]}`);
  }
  const index = {
    loadsOf,
    lazyEdges,
    decls: new Map(facts.decls.map((d) => [d.id, d])),
    tokenByDecl,
    providedUnder,
    byName,
    tokensByName,
    usersOf,
    usedBy,
    tokenDecls,
    packageUses,
  };
  indexes.set(facts, index);
  return index;
};

/** A declaration as a row; `doc` only when asked for and the declaration has one. */
export const show = (
  project: string,
  d: Decl,
  doc: boolean,
  extra: Record<string, unknown> = {},
) => ({
  project,
  name: d.name,
  kind: d.kind,
  exported: d.exported,
  part: d.part,
  file: d.file,
  ...(doc && d.doc !== undefined ? { doc: d.doc } : {}),
  ...extra,
});

export interface Named {
  readonly name: string;
  readonly file?: string;
  readonly direction?: Direction;
  readonly mode?: Mode;
  /** references: a package that exports `name` (for a symbol no project declares). */
  readonly package?: string;
  /** Return each declaration's leading doc comment. */
  readonly doc?: boolean;
  /** reach: walk on through injection tokens instead of stopping at them. */
  readonly throughTokens?: boolean;
  /** reach: also stop at declarations whose direct fan in the walked direction is above this. */
  readonly maxFan?: number;
  /** reach: walk on through dynamic `import()` edges instead of stopping at them. */
  readonly throughLazy?: boolean;
}

export type Resolved =
  | { readonly project: string; readonly index: Index; readonly decl: Decl }
  | { readonly error: string; readonly candidates?: readonly unknown[] };

/** One declaration by name across the projects, or an error listing the candidates. */
export const resolve = (
  projects: readonly ProjectFacts[],
  name: string,
  file?: string,
): Resolved => {
  const all = projects.flatMap(({ project, facts }) => {
    const index = indexOf(facts);
    return (index.byName.get(name) ?? [])
      .filter((d) => !file || d.file === file)
      .map((decl) => ({ project, index, decl }));
  });
  const [only] = all;
  if (only && all.length === 1) return only;
  if (!all.length) return { error: `no top-level declaration named ${name}` };
  return {
    error: `${all.length} declarations are named ${name}; pass "file" or "project" to pick one`,
    candidates: all.map((c) => show(c.project, c.decl, false)),
  };
};
