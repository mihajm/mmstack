// The queries, as pure functions over the facts of one or more projects. Every row names its
// project. Top-level code that is not a named declaration is a unit of its own.
import type { Site } from './facts.ts';
import {
  capped,
  indexOf,
  resolve,
  show,
  wants,
  type Named,
  type ProjectFacts,
} from './facts-index.ts';

export { capped, type Named, type ProjectFacts } from './facts-index.ts';
export { reach } from './reach.ts';

/** Packages that export a symbol of this name used in the projects, with how many declarations use it. */
export const packageCandidates = (
  projects: readonly ProjectFacts[],
  name: string,
) =>
  projects.flatMap(({ project, facts }) => {
    const users = new Map<string, Set<string>>();
    for (const [from, pkg] of indexOf(facts).packageUses.get(name) ?? []) {
      users.set(pkg, (users.get(pkg) ?? new Set()).add(from));
    }
    return [...users]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([pkg, set]) => ({ project, package: pkg, users: set.size }));
  });

export const findDeclaration = (
  projects: readonly ProjectFacts[],
  { name, doc = true }: { name: string; doc?: boolean },
) =>
  projects.flatMap(({ project, facts }) =>
    (indexOf(facts).byName.get(name) ?? []).map((d) => show(project, d, doc)),
  );

type Mode = NonNullable<Named['mode']>;
const useOf = (mode: 'value' | 'type') =>
  mode === 'value' ? 'runtime' : 'type-only';

/** Declarations that use the export `name` of a package outside the projects. */
const packageUsers = (
  projects: readonly ProjectFacts[],
  name: string,
  pkg: string,
  mode: Mode,
  doc: boolean,
) =>
  projects.flatMap(({ project, facts }) => {
    const index = indexOf(facts);
    return (index.packageUses.get(name) ?? [])
      .filter(([, p, , m]) => p === pkg && wants(m, mode))
      .flatMap(([from, , , m]) => {
        const d = index.decls.get(from);
        return d ? [show(project, d, doc, { use: useOf(m) })] : [];
      });
  });

export const references = (projects: readonly ProjectFacts[], args: Named) => {
  const { direction = 'users', mode = 'any', doc = false } = args;
  if (args.package !== undefined) {
    if (direction !== 'users') {
      return {
        error: 'a package symbol has only users here: use direction "users"',
      };
    }
    const found = packageUsers(projects, args.name, args.package, mode, doc);
    if (found.length)
      return capped(found.toSorted((a, b) => a.file.localeCompare(b.file)));
    const known = packageCandidates(projects, args.name);
    return {
      error: `no declaration uses ${args.name} from ${args.package}`,
      ...(known.length ? { candidates: known } : {}),
    };
  }
  const r = resolve(projects, args.name, args.file);
  if ('error' in r) {
    const known =
      'candidates' in r ? [] : packageCandidates(projects, args.name);
    if (!known.length) return r;
    return {
      error: `no top-level declaration named ${args.name}; it is imported from a package: pass "package"`,
      candidates: known,
    };
  }
  const edges =
    (direction === 'users' ? r.index.usersOf : r.index.usedBy).get(r.decl.id) ??
    [];
  const rows = edges
    .filter((e) => wants(e.mode, mode))
    .flatMap((e) => {
      const d = r.index.decls.get(e.id);
      return d ? [show(r.project, d, doc, { use: useOf(e.mode) })] : [];
    });
  return capped(rows.toSorted((a, b) => a.file.localeCompare(b.file)));
};

export const token = (
  projects: readonly ProjectFacts[],
  { name }: { name: string },
) => {
  const found = projects.flatMap(({ project, facts }) => {
    const index = indexOf(facts);
    const site = (s: Site) => ({
      declaration: s.decl ? (index.decls.get(s.decl)?.name ?? null) : null,
      part: s.part,
      file: s.file,
      ...(s.provider ? { kind: s.provider.kind, multi: s.provider.multi } : {}),
    });
    return (index.tokensByName.get(name) ?? []).map((t) => ({
      project,
      name: t.name,
      declaredIn: t.file,
      providers: t.provide.map(site),
      injectors: t.inject.map(site),
    }));
  });
  return found.length
    ? found
    : { error: `no injected or provided token named ${name}` };
};
