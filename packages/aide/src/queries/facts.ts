// The facts one project's extraction produces: plain JSON, read by the queries and kept in the cache.
// They are assembled from per-file parts (FileFacts), so that a refresh can replace one file's part.

/** Bumped whenever the shape or the extraction rules change, so older cached facts are re-extracted. */
export const FACTS_VERSION = 5;

/** Unit names for top-level code that is not a named declaration. */
export const DEFAULT_UNIT = 'default';
export const TOP_LEVEL_UNIT = '(top-level)';

export interface Decl {
  /** `<file>::<name>`, unique within a project. */
  readonly id: string;
  readonly name: string;
  /** Path relative to the project root. */
  readonly file: string;
  readonly part: string;
  readonly kind: string;
  readonly exported: boolean;
  /** First paragraph of the leading doc comment, as written (capped); absent when there is none. */
  readonly doc?: string;
}

/** `[from, to, mode]`: `from` mentions `to` by name; 'value' when at least once outside a type. */
export type UseEdge = readonly [
  from: string,
  to: string,
  mode: 'value' | 'type',
];

/**
 * `[from, package, name, mode]`: `from` mentions, through an import binding or a step into an imported
 * module namespace, the export `name` of a package outside the project (a node_modules package, or a
 * library under the root that the project excludes).
 */
export type PackageUse = readonly [
  from: string,
  pkg: string,
  name: string,
  mode: 'value' | 'type',
];

/**
 * `[from, file, lands, alsoStatic, whole]`: `from` contains a dynamic `import()` of the own module `file`,
 * which lands on `lands` (the module's default export for a whole import, or each name stepped into in
 * place; null when it lands on no declaration). `alsoStatic`: `from` also refers to `lands` statically.
 * `whole`: the import hands the module on whole.
 */
export type Load = readonly [
  from: string,
  file: string,
  lands: string | null,
  alsoStatic: boolean,
  whole: boolean,
];

/**
 * A provider entry for a token: how it provides (`useValue`, `useClass`, `useFactory`, `useExisting`,
 * or the token's own default `factory`), whether it is `multi`, and the own declarations named in what it
 * provides.
 */
export interface ProviderEntry {
  readonly kind:
    | 'value'
    | 'class'
    | 'factory'
    | 'existing'
    | 'default-factory'
    | 'unknown';
  readonly multi: boolean;
  readonly provides: readonly string[];
}

/** Where a token is provided or injected. */
export interface Site {
  readonly decl: string | null;
  readonly part: string;
  readonly file: string;
  /** For a provider site. */
  readonly provider?: ProviderEntry;
}

export interface Token {
  readonly name: string;
  readonly own: boolean;
  readonly isClass: boolean;
  readonly decl: string | null;
  readonly file: string | null;
  readonly provide: readonly Site[];
  readonly inject: readonly Site[];
}

/** Identifier uses that resolve into a package outside the project, by package name. */
export interface ExternalUse {
  readonly identifiers: number;
  /** Own declarations with at least one such use. */
  readonly declarations: number;
}

export type RefreshMode = 'full' | 'incremental';

export interface FactsMeta {
  readonly version: number;
  readonly project: string;
  readonly root: string;
  readonly tsconfigs: readonly string[];
  /** ISO time the extraction started; sources read after it count as newer. */
  readonly extractedAt: string;
  readonly ms: number;
  /** How these facts were produced, and how many files were extracted to produce them. */
  readonly mode: RefreshMode;
  readonly extracted: number;
  /** Own source files, and all files the programs hold. */
  readonly files: number;
  readonly programFiles: number;
  readonly identifiers: number;
  readonly decls: number;
  readonly uses: number;
  readonly packageUses: number;
  readonly tokens: number;
  /**
   * Exact after a full extraction. After an incremental refresh, each file's counts are from its last
   * extraction: a use that reaches a package through an inferred type can change without its file
   * changing. No query reads this.
   */
  readonly external: Readonly<Record<string, ExternalUse>>;
  /** Config and program diagnostics TypeScript 7 reported, as `tsconfig: TSnnnn text`. */
  readonly diagnostics: readonly string[];
}

export interface Facts {
  readonly meta: FactsMeta;
  readonly decls: readonly Decl[];
  readonly uses: readonly UseEdge[];
  readonly packageUses: readonly PackageUse[];
  readonly loads: readonly Load[];
  readonly tokens: readonly Token[];
  /** Every own source file, relative to the root: the set the freshness check watches. */
  readonly sources: readonly string[];
}

/** A token mention in one file: which token (by a key stable across extractions) and where. */
export interface TokenMention {
  readonly key: string;
  readonly name: string;
  readonly own: boolean;
  readonly isClass: boolean;
  readonly decl: string | null;
  readonly file: string | null;
  readonly role: 'provide' | 'inject';
  /** The declaration the mention sits in. */
  readonly at: string | null;
  /** For a provide mention. */
  readonly provider?: ProviderEntry;
}

/** One own file's part of the facts, plus what the incremental refresh needs to know about it. */
export interface FileFacts {
  /** The tsconfig whose program the file was read through. */
  readonly unit: string;
  readonly decls: readonly {
    readonly name: string;
    readonly kind: string;
    readonly exported: boolean;
    readonly doc?: string;
  }[];
  /** Edges from this file's declarations, before dropping those whose target is not a declaration. */
  readonly uses: readonly UseEdge[];
  readonly packageUses: readonly PackageUse[];
  /** Dynamic imports of own modules, before dropping those whose holder is not a declaration. */
  readonly loads: readonly Load[];
  readonly tokens: readonly TokenMention[];
  readonly identifiers: number;
  readonly external: Readonly<
    Record<
      string,
      { readonly identifiers: number; readonly from: readonly string[] }
    >
  >;
  /** Own files (relative) this file's module specifiers resolve to: imports, re-exports, import types. */
  readonly imports: readonly string[];
  /**
   * What this file's identifiers resolve to in other own files, as `<file>#<declaration index>`: the
   * file-level links say where inferred types can come from, the indexes notice a re-pointed name.
   */
  readonly refs: readonly string[];
  /** Own modules whose namespace object this file lets out (see `escapes`). */
  readonly lets: readonly string[];
  /** The module specifiers as written. */
  readonly specs: readonly string[];
  /** Some module specifier did not resolve to any file. */
  readonly unresolved: boolean;
  /**
   * What other files can see of this one without its bodies: top-level declaration names, kinds and
   * modifiers, and the full text of import, export and namespace statements.
   */
  readonly shape: string;
  /** Has an export statement (re-export, export list, export default or export =). */
  readonly passThrough: boolean;
  /** A script, or declares into the global scope or an ambient module. */
  readonly global: boolean;
  /** Lets an own module's namespace object (or the global object) out as a value or type. */
  readonly escapes: boolean;
}
