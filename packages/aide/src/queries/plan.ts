// Which files an incremental refresh has to re-read so that the facts equal a full extraction. Pure:
// it works on the stored per-file parts and calls `extract` for the files it needs.
//
// A file's part depends on its own text and on how its identifiers resolve. Resolution reaches other
// files only through module specifiers, and there it depends on what those modules show without their
// bodies (FileFacts.shape) and on where the specifiers resolve. So, starting from the changed, added and
// deleted files:
//  1. a file whose shape, resolved imports or pass-through flag differ (or that is gone) changes what
//     its importers resolve to; so does every module that passes its exports on (export statements),
//     transitively. Their importers are re-read.
//  2. an added file can capture a specifier that resolved elsewhere or nowhere: files with a specifier
//     whose last segment names it, or with an unresolved specifier, are re-read.
//  3. the one way a body reaches another file is a module namespace object flowing through inferred
//     types. Files that refer (by what their identifiers resolve to, at any depth) to a file that lets
//     one out are re-read when something they refer to that carries or is such a namespace moved.
//  4. a file that declares into the global scope can change any file: a full extraction.
// Re-read parts are compared again until nothing new is needed.
import type { FileFacts } from './facts.ts';

export interface PlanInput {
  readonly old: ReadonlyMap<string, FileFacts>;
  /** Own sources of the program now, relative. */
  readonly own: readonly string[];
  readonly unitOf: (rel: string) => string | undefined;
  /** Old sources whose stat moved or that are gone. */
  readonly touched: ReadonlySet<string>;
  readonly extract: (rels: readonly string[]) => ReadonlyMap<string, FileFacts>;
  /** More changed, added and deleted files than this: a full extraction. */
  readonly limit?: number;
}

export type PlanResult =
  | { readonly kind: 'full'; readonly reason: string }
  | {
      readonly kind: 'incremental';
      readonly parts: ReadonlyMap<string, FileFacts>;
      /** Files re-read, and the changed / added / deleted counts that started it. */
      readonly extracted: number;
      readonly changed: number;
      readonly added: number;
      readonly deleted: number;
    };

const EXT = /\.(?:d\.)?[cm]?[jt]sx?$/;
const stem = (name: string) => name.replace(EXT, '');
const lastSegment = (spec: string) => stem(spec.split('/').at(-1) ?? '');

/** Specifier last segments that could name a file: `foo` for foo.ts, also `dir`, `.`, `..` for index. */
const namesFor = (rel: string): string[] => {
  const parts = rel.split('/');
  const s = stem(parts.at(-1) ?? '');
  return s === 'index' ? [s, parts.at(-2) ?? '', '.', '..', ''] : [s];
};

const full = (reason: string): PlanResult => ({ kind: 'full', reason });

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

export const plan = (input: PlanInput): PlanResult => {
  const { old, own, unitOf, touched, extract } = input;
  const ownNow = new Set(own);
  const added = own.filter((f) => !old.has(f));
  const deleted = [...old.keys()].filter((f) => !ownNow.has(f));
  const changed = own.filter((f) => {
    const o = old.get(f);
    return o !== undefined && (touched.has(f) || o.unit !== unitOf(f));
  });
  const count = changed.length + added.length + deleted.length;
  const limit = input.limit ?? Math.max(50, Math.ceil(own.length / 10));
  if (count > limit) return full(`${count} files changed (limit ${limit})`);
  const oldGlobal = [...changed, ...deleted].find((f) => old.get(f)?.global);
  if (oldGlobal) return full(`${oldGlobal} declares into the global scope`);

  const done = new Map(extract([...changed, ...added]));
  for (;;) {
    // Only a changed or added text can change what a file declares globally; a file re-read for its
    // imports' sake declares the same globals as before.
    const newGlobal = [...changed, ...added].find((f) => done.get(f)?.global);
    if (newGlobal) return full(`${newGlobal} declares into the global scope`);

    // Importers, over the old and the new import lists both.
    const importers = new Map<string, Set<string>>();
    const link = (from: string, part: FileFacts | undefined) => {
      for (const to of part?.imports ?? []) {
        const set = importers.get(to) ?? new Set<string>();
        set.add(from);
        importers.set(to, set);
      }
    };
    for (const f of own) {
      link(f, old.get(f));
      link(f, done.get(f));
    }
    const downstream = (
      start: Iterable<string>,
      through: (f: string) => boolean = () => true,
    ) => {
      const seen = new Set(start);
      const queue = [...seen];
      while (queue.length) {
        const f = queue.pop() ?? '';
        for (const p of importers.get(f) ?? []) {
          if (!seen.has(p) && through(p)) {
            seen.add(p);
            queue.push(p);
          }
        }
      }
      return seen;
    };

    // 1. Changed surfaces, carried on through modules that re-export.
    const seeds = new Set(deleted);
    for (const [f, n] of done) {
      const o = old.get(f);
      if (
        !o ||
        o.shape !== n.shape ||
        o.passThrough !== n.passThrough ||
        !sameList(o.imports, n.imports)
      ) {
        seeds.add(f);
      }
    }
    const passes = (f: string) =>
      !!(old.get(f)?.passThrough || done.get(f)?.passThrough);
    const surface = downstream(seeds, passes);
    const need = new Set<string>();
    for (const r of surface) {
      need.add(r);
      for (const p of importers.get(r) ?? []) need.add(p);
    }

    // 2. Specifiers an added file may capture.
    if (added.length) {
      const names = new Set(added.flatMap(namesFor));
      for (const f of own) {
        const o = old.get(f);
        if (
          o &&
          (o.unresolved || o.specs.some((s) => names.has(lastSegment(s))))
        )
          need.add(f);
      }
    }

    // 3. Namespace objects let out. Types reach a file only through what its identifiers resolve to
    //    (`refs`), so a file is tainted when it refers, at any depth, to a file that lets a namespace
    //    out. A tainted file is re-read when a file it refers to (at any depth) moved and that file is
    //    tainted itself or is the module whose namespace is let out (`lets`). Barrels never carry types,
    //    so they do not spread taint.
    const universe = [...own, ...deleted];
    const escaping = universe.filter(
      (f) => old.get(f)?.escapes || done.get(f)?.escapes,
    );
    const escapingGlobal = escaping.find(
      (f) => old.get(f)?.global || done.get(f)?.global,
    );
    if (escapingGlobal)
      return full(`${escapingGlobal} lets a namespace into the global scope`);
    if (escaping.length) {
      const referrers = new Map<string, Set<string>>();
      const sources = new Set<string>();
      const refer = (from: string, part: FileFacts | undefined) => {
        const files = (part?.refs ?? []).map((r) =>
          r.slice(0, r.lastIndexOf('#')),
        );
        for (const to of new Set([...files, ...(part?.lets ?? [])])) {
          const set = referrers.get(to) ?? new Set<string>();
          set.add(from);
          referrers.set(to, set);
        }
        for (const m of part?.lets ?? []) sources.add(m);
      };
      for (const f of universe) {
        refer(f, old.get(f));
        refer(f, done.get(f));
      }
      const referDown = (start: Iterable<string>) => {
        const seen = new Set(start);
        const queue = [...seen];
        while (queue.length) {
          for (const p of referrers.get(queue.pop() ?? '') ?? []) {
            if (!seen.has(p)) {
              seen.add(p);
              queue.push(p);
            }
          }
        }
        return seen;
      };
      const tainted = referDown(escaping);
      const retyped = [...done]
        .filter(([f, n]) => {
          const o = old.get(f);
          return (
            !o ||
            o.escapes !== n.escapes ||
            !sameList(o.refs, n.refs) ||
            !sameList(o.lets, n.lets)
          );
        })
        .map(([f]) => f);
      const moved = [
        ...changed,
        ...added,
        ...deleted,
        ...surface,
        ...retyped,
      ].filter((f) => tainted.has(f) || sources.has(f));
      for (const f of referDown(moved)) if (tainted.has(f)) need.add(f);
    }

    const todo = [...need].filter((f) => ownNow.has(f) && !done.has(f));
    if (!todo.length) break;
    for (const [f, p] of extract(todo)) done.set(f, p);
  }

  const parts = new Map<string, FileFacts>();
  for (const f of own) {
    const p = done.get(f) ?? old.get(f);
    if (p) parts.set(f, p);
  }
  return {
    kind: 'incremental',
    parts,
    extracted: done.size,
    changed: changed.length,
    added: added.length,
    deleted: deleted.length,
  };
};
