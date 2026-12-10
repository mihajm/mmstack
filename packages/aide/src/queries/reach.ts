// `reach`: everything reachable from a declaration through references, walked breadth first. By default
// the walk does not continue past an injection token: whatever injects a token depends on the token's
// contract, not on one member provided under it, so rows beyond it are not statically tied to the
// start. Every stop is listed under `boundaries` with what it left out, so nothing is dropped silently.
// A token boundary shows both sides: every provider entry for it and every injector. A declaration
// provided under a token (`{ provide: T, useValue: X }`) reaches T through that entry even when no
// reference ties them; which entry wins for an injector is decided at run time, so none is picked here.
// The walk also stops at a dynamic `import()`, whole or stepped into in place
// (`import(x).then((m) => m.Y)`, landing on Y): whoever uses a loader depends on its contract (load
// something by key), not on one module it can load. Walking users, a declaration reached only through an
// `import()` of the walked one is a row and a "lazy" boundary, and its users are not walked; walking
// uses, what it imports dynamically is not walked, its static uses are. A static reference to the same
// declaration makes the edge an ordinary one.
import type { Site } from './facts.ts';
import {
  capped,
  resolve,
  wants,
  type Edge,
  type Index,
  type Named,
  type ProjectFacts,
} from './facts-index.ts';

type Stop = 'token' | 'fan' | 'lazy';

/** Provider and injector lists at a boundary are cut here; the full counts are always given. */
const SITE_CAP = 20;

const everything = (): Stop | undefined => undefined;

type Arrival =
  | { readonly through: 'declaration' | 'reference'; readonly from: string }
  | { readonly through: 'import'; readonly from: string; readonly file: string }
  | { readonly through: 'start' }
  | {
      readonly through: 'provider';
      readonly provides: string;
      readonly entry: Readonly<Record<string, unknown>>;
    };

const siteRow = (index: Index, s: Site) => ({
  declaration: s.decl ? (index.decls.get(s.decl)?.name ?? null) : null,
  file: s.file,
  ...(s.provider ? { kind: s.provider.kind, multi: s.provider.multi } : {}),
});

/** Both sides of a token: its provider entries and its injectors, capped with stated counts. */
const sidesOf = (index: Index, token: string) => {
  const t = index.tokenByDecl.get(token);
  const provide = t?.provide ?? [];
  const inject = t?.inject ?? [];
  return {
    providerCount: provide.length,
    providers: provide.slice(0, SITE_CAP).map((s) => siteRow(index, s)),
    injectorCount: inject.length,
    injectors: inject.slice(0, SITE_CAP).map((s) => siteRow(index, s)),
  };
};

export const reach = (projects: readonly ProjectFacts[], args: Named) => {
  const r = resolve(projects, args.name, args.file);
  if ('error' in r) return r;
  const {
    direction = 'users',
    mode = 'runtime',
    throughTokens = false,
    throughLazy = false,
    maxFan,
    doc = false,
  } = args;
  const index = direction === 'users' ? r.index.usersOf : r.index.usedBy;
  const next = (id: string): readonly Edge[] =>
    (index.get(id) ?? []).filter((e) => wants(e.mode, mode));
  const stopAt = (id: string): Stop | undefined => {
    if (!throughTokens && r.index.tokenDecls.has(id)) return 'token';
    if (maxFan !== undefined && next(id).length > maxFan) return 'fan';
    return undefined;
  };
  const start = r.decl.id;
  /** The edge from `id` to `e` exists only through a dynamic import (holder first in the key). */
  const lazyEdge = (id: string, e: string) =>
    r.index.lazyEdges.has(direction === 'users' ? `${e}|${id}` : `${id}|${e}`);
  const name = (id: string) => {
    const d = r.index.decls.get(id);
    return d ? `${d.file}::${d.name}` : id;
  };
  // Walking users, a declaration provided under a token reaches the token through the entry.
  const byProvider = direction === 'users' && !throughTokens;

  /** Breadth-first walk from `from`, stopping where `stop` says; depth and parent of each reached id. */
  const walk = (
    from: string,
    stop: (id: string) => Stop | undefined,
    arrive = false,
  ) => {
    const lazyStops = arrive && !throughLazy;
    /** users: reached only through dynamic imports, not walked on; uses: walked with lazy edges cut. */
    const lazy = new Set<string>();
    const depth = new Map<string, number>();
    const via = new Map<string, string>();
    const stopped = new Map<string, Stop>();
    const arrivals = new Map<string, Arrival[]>();
    const arrived = (token: string, a: Arrival) =>
      arrivals.set(token, [...(arrivals.get(token) ?? []), a]);
    const reached = (
      id: string,
      d: number,
      parent: string,
      ahead: string[],
    ) => {
      if (depth.has(id) && !(direction === 'users' && lazy.delete(id))) return;
      depth.set(id, d);
      via.set(id, parent);
      ahead.push(id);
    };
    let frontier = [from];
    for (let d = 1; frontier.length; d++) {
      const ahead: string[] = [];
      for (const id of frontier) {
        const why = id === from ? undefined : stop(id);
        if (why) {
          stopped.set(id, why);
          continue;
        }
        for (const e of next(id)) {
          if (lazyStops && lazyEdge(id, e.id)) {
            if (direction === 'uses') {
              lazy.add(id);
              continue;
            }
            const load = (r.index.loadsOf.get(e.id) ?? []).find(
              (l) => l[2] === id,
            );
            if (!depth.has(e.id) || lazy.has(e.id)) {
              arrived(e.id, {
                through: 'import',
                from: name(id),
                file: load?.[1] ?? '',
              });
            }
            if (!depth.has(e.id)) {
              depth.set(e.id, d);
              via.set(e.id, id);
              lazy.add(e.id);
            }
            continue;
          }
          if (arrive && r.index.tokenDecls.has(e.id)) {
            arrived(e.id, {
              through: direction === 'users' ? 'declaration' : 'reference',
              from: id,
            });
          }
          reached(e.id, d, id, ahead);
        }
        if (!arrive || !byProvider) continue;
        for (const { token, site } of r.index.providedUnder.get(id) ?? []) {
          arrived(token, {
            through: 'provider',
            provides: id,
            entry: siteRow(r.index, site),
          });
          reached(token, d, site.decl ?? id, ahead);
        }
      }
      frontier = ahead;
    }
    // A token reached only lazily is still a token; walking uses, a token holding loads holds them.
    for (const id of lazy) if (stop(id) === 'token') stopped.set(id, 'token');
    if (lazyStops && direction === 'uses') {
      for (const [id, why] of stopped) {
        if (why === 'token' && next(id).some((e) => lazyEdge(id, e.id)))
          lazy.add(id);
      }
    }
    return { depth, via, stopped, arrivals, lazy };
  };

  const { depth, via, stopped, arrivals, lazy } = walk(start, stopAt, true);
  const all = stopped.size || lazy.size ? walk(start, everything).depth : depth;
  const unlisted = [...all.keys()].filter((id) => !depth.has(id)).length;
  const lazyBoundaries = [...lazy].flatMap((id) => {
    const decl = r.index.decls.get(id);
    if (!decl) return [];
    // What the stop left out: past the holder (users), or past the modules it loads (uses).
    const cut = next(id).filter((e) => lazyEdge(id, e.id));
    const from = direction === 'users' ? [id] : cut.map((e) => e.id);
    const past = new Set<string>();
    for (const x of from) {
      past.add(x);
      for (const y of walk(x, everything).depth.keys()) past.add(y);
    }
    if (direction === 'users') past.delete(id);
    const beyond = [...past].filter((x) => !depth.has(x) && x !== start).length;
    const loads = r.index.loadsOf.get(id) ?? [];
    const users = (r.index.usersOf.get(id) ?? []).filter((e) =>
      wants(e.mode, mode),
    );
    const arrivedThrough: readonly Arrival[] =
      direction === 'users'
        ? (arrivals.get(id) ?? []).filter((a) => a.through === 'import')
        : id === start
          ? [{ through: 'start' }]
          : [{ through: 'reference', from: name(via.get(id) ?? start) }];
    return [
      {
        name: decl.name,
        file: decl.file,
        depth: depth.get(id) ?? 0,
        reason: 'lazy' as const,
        fan: next(id).length,
        beyond,
        arrivedThrough,
        loadCount: loads.length,
        loads: loads.slice(0, SITE_CAP).map(([, file, lands, , whole]) => ({
          file,
          lands: lands ? (r.index.decls.get(lands)?.name ?? lands) : null,
          whole,
        })),
        userCount: users.length,
        users: users.slice(0, SITE_CAP).map((e) => {
          const u = r.index.decls.get(e.id);
          return { declaration: u?.name ?? e.id, file: u?.file ?? null };
        }),
      },
    ];
  });
  const boundaries = [...stopped].flatMap(([id, reason]) => {
    const decl = r.index.decls.get(id);
    if (!decl) return [];
    const past = [...walk(id, everything).depth.keys()];
    const beyond = past.filter((x) => !depth.has(x) && x !== start).length;
    const token = reason === 'token';
    return [
      {
        name: decl.name,
        file: decl.file,
        depth: depth.get(id) ?? 0,
        reason,
        fan: next(id).length,
        beyond,
        ...(token ? { arrivedThrough: arrivals.get(id) ?? [] } : {}),
        ...(token ? sidesOf(r.index, id) : {}),
      },
    ];
  });

  const parts: Record<string, number> = {};
  const rows = [...depth].flatMap(([id, d]) => {
    const decl = r.index.decls.get(id);
    if (!decl) return [];
    parts[decl.part] = (parts[decl.part] ?? 0) + 1;
    const stop = stopped.get(id) ?? (lazy.has(id) ? 'lazy' : undefined);
    return [
      {
        project: r.project,
        name: decl.name,
        exported: decl.exported,
        part: decl.part,
        file: decl.file,
        depth: d,
        via: via.get(id) ?? start,
        ...(stop ? { stop } : {}),
        ...(doc && decl.doc !== undefined ? { doc: decl.doc } : {}),
      },
    ];
  });
  return {
    project: r.project,
    declarations: depth.size,
    parts,
    boundaries: [...boundaries, ...lazyBoundaries].toSorted(
      (a, b) => b.beyond - a.beyond || a.name.localeCompare(b.name),
    ),
    unlisted,
    rows: capped(
      rows.toSorted(
        (a, b) => a.depth - b.depth || a.name.localeCompare(b.name),
      ),
    ),
  };
};
