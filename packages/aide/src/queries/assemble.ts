// Puts a project's facts together from its per-file parts. Pure apart from part naming, which reads the
// library manifests on disk; both a full extraction and an incremental refresh end here, so the two
// differ only in which parts were re-read.
import type { ProjectConfig } from './config.ts';
import { FACTS_VERSION } from './facts.ts';
import type {
  Decl,
  ExternalUse,
  Facts,
  FileFacts,
  Load,
  PackageUse,
  RefreshMode,
  Site,
  Token,
  UseEdge,
} from './facts.ts';
import { partNamer } from './paths.ts';

export interface AssembleMeta {
  readonly extractedAt: string;
  readonly ms: number;
  readonly mode: RefreshMode;
  readonly extracted: number;
  readonly programFiles: number;
  readonly diagnostics: readonly string[];
}

interface MutableToken extends Token {
  readonly provide: Site[];
  readonly inject: Site[];
}

const bySite = (a: Site, b: Site) =>
  a.file.localeCompare(b.file) || (a.decl ?? '').localeCompare(b.decl ?? '');

export const assemble = (
  config: ProjectConfig,
  parts: ReadonlyMap<string, FileFacts>,
  meta: AssembleMeta,
): Facts => {
  const partOf = partNamer(config.root, config.name);
  const sources = [...parts.keys()].toSorted();
  const decls: Decl[] = [];
  const tokens = new Map<string, MutableToken>();
  const external = new Map<
    string,
    { identifiers: number; from: Set<string> }
  >();
  let identifiers = 0;
  for (const file of sources) {
    const f = parts.get(file);
    if (!f) continue;
    const part = partOf(file);
    for (const d of f.decls)
      decls.push({ id: `${file}::${d.name}`, file, part, ...d });
    identifiers += f.identifiers;
    for (const [pkg, e] of Object.entries(f.external)) {
      const sum = external.get(pkg) ?? {
        identifiers: 0,
        from: new Set<string>(),
      };
      sum.identifiers += e.identifiers;
      for (const from of e.from) sum.from.add(from);
      external.set(pkg, sum);
    }
    for (const m of f.tokens) {
      let t = tokens.get(m.key);
      if (!t) {
        t = {
          name: m.name,
          own: m.own,
          isClass: m.isClass,
          decl: m.decl,
          file: m.file,
          provide: [],
          inject: [],
        };
        tokens.set(m.key, t);
      }
      t[m.role].push(
        m.provider
          ? { file, part, decl: m.at, provider: m.provider }
          : { file, part, decl: m.at },
      );
    }
  }
  const ids = new Set(decls.map((d) => d.id));
  // What a provider entry provides, kept only where it names a declaration (as for use edges).
  for (const t of tokens.values()) {
    t.provide.forEach((site, i) => {
      const p = site.provider;
      if (p && p.provides.some((id) => !ids.has(id))) {
        t.provide[i] = {
          ...site,
          provider: { ...p, provides: p.provides.filter((id) => ids.has(id)) },
        };
      }
    });
  }
  const uses: UseEdge[] = sources
    .flatMap((file) => parts.get(file)?.uses ?? [])
    .filter(([from, to]) => ids.has(from) && ids.has(to))
    .toSorted((a, b) => a.join('|').localeCompare(b.join('|')));
  const packageUses: PackageUse[] = sources
    .flatMap((file) => parts.get(file)?.packageUses ?? [])
    .filter(([from]) => ids.has(from))
    .toSorted((a, b) => a.join('|').localeCompare(b.join('|')));
  // A load is kept where its holder is a declaration; it lands on null unless that is one too.
  const loads = new Map<string, Load>();
  for (const file of sources) {
    for (const [from, at, lands, alsoStatic, whole] of parts.get(file)?.loads ??
      []) {
      if (!ids.has(from)) continue;
      const to = lands !== null && ids.has(lands) ? lands : null;
      loads.set(`${from}|${at}|${to}|${whole}`, [
        from,
        at,
        to,
        to !== null && alsoStatic,
        whole,
      ]);
    }
  }
  const tokenList = [...tokens]
    .toSorted(
      ([ka, a], [kb, b]) =>
        a.name.localeCompare(b.name) || ka.localeCompare(kb),
    )
    .map(([, t]): Token => {
      t.provide.sort(bySite);
      t.inject.sort(bySite);
      return t;
    });
  const externalUse: Record<string, ExternalUse> = Object.fromEntries(
    [...external]
      .toSorted(
        (a, b) =>
          b[1].identifiers - a[1].identifiers || a[0].localeCompare(b[0]),
      )
      .map(([pkg, e]) => [
        pkg,
        { identifiers: e.identifiers, declarations: e.from.size },
      ]),
  );
  return {
    meta: {
      version: FACTS_VERSION,
      project: config.name,
      root: config.root,
      tsconfigs: config.tsconfigs,
      extractedAt: meta.extractedAt,
      ms: meta.ms,
      mode: meta.mode,
      extracted: meta.extracted,
      files: sources.length,
      programFiles: meta.programFiles,
      identifiers,
      decls: decls.length,
      uses: uses.length,
      packageUses: packageUses.length,
      tokens: tokenList.length,
      external: externalUse,
      diagnostics: meta.diagnostics,
    },
    decls: decls.toSorted((a, b) => a.id.localeCompare(b.id)),
    uses,
    packageUses,
    loads: [...loads.values()].toSorted((a, b) =>
      a.join('|').localeCompare(b.join('|')),
    ),
    tokens: tokenList,
    sources,
  };
};
