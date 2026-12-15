import {
  FS_KINDS,
  type AccessEntry,
  type Ended,
  type FileRecording,
  type FsKind,
  type TestWindow,
} from './recorder';
import { testName, type Target, type Tree } from './tree';

export type Access = { exposed: boolean; wrote: boolean };

export type TestRecording = {
  /** vitest's own id of the test in this run. */
  task: string;
  name: string;
  suite: string[];
  /** The registration at the test's location, when its location is one. */
  cb?: string;
  /** The runner opened a window for the test in this run. */
  window: boolean;
  skipped: boolean;
  concurrent: boolean;
  fns: string[];
  expands: string[];
  /** A dynamic import with a computed specifier ran in the window. */
  unnamed: boolean;
  access: Record<string, Access>;
  timedOut: boolean;
  /** The read keys of the test's window, present only when there are some. */
  fs?: string[];
  /** The runner said a suite around the test shuffles; present only then. */
  shuffled?: true;
  /** The test's own code read the runner's list of suites and tests while its window was open; present only then. */
  reflects?: true;
  /**
   * Present only for a test that ran and ended past vitest's last hook: `skip`, it skipped itself and its result
   * is that skip, with what its window holds as what it ran up to the skip; `none`, it ended without a result of
   * its own (cut short, or a skip that could not be told from being cut short).
   */
  ended?: Ended;
  /** Calls alibi could not see into ran in the window; present only then. */
  unseen?: string[];
};

export type Recording = {
  spec: string;
  /** By the name the cache gives a test: the reported name, numbered among equals. */
  tests: Record<string, TestRecording>;
  order: string[];
  fns: string[];
  expands: string[];
  unnamed: boolean;
  dynRoots: string[];
  hooks: Record<string, Record<string, Access>>;
  /** For every suite whose hook phases ran: the registrations of its first and last test. */
  anchors: Record<string, string[]>;
  batches: string[][];
  overlaps: string[][];
  stray: boolean;
  hooksOverlap: boolean;
  /** A suite no `describe` registration accounts for, or two suites with one name path. */
  opaque: boolean;
  loose: boolean;
  bare: number;
  shared: boolean;
  /**
   * Marker keys the tree does not know: every marker is one the transform put in a function the summary
   * indexed, so such a key is a dependency the tool lost. A suite body's marker is known and has no unit.
   */
  lost: string[];
  /** Binding keys known to be no dependency: callback-body locals that are no suite-local. */
  dropped: string[];
  /** Dynamic imports whose specifier the resolution map does not hold. */
  unplaced: string[];
  /** Where the location and the callback that fired disagreed; the location was taken. */
  notes: string[];
  /** The file's own read keys, present only when there are some. */
  fs?: string[];
  /** The paths the file's run wrote, present only when there are some. */
  wrote?: string[];
  /** The worker could not see the file's disk accesses. */
  blind?: true;
  /** Calls alibi could not see into ran in the file's own window; present only then. */
  unseen?: string[];
  /**
   * Code that is no single test's read the runner's list of suites and tests: while the file loaded or collected,
   * while a module loaded, in a hook phase, or code no open test owns; present only then.
   */
  reflects?: true;
};

const KINDS = new Set<string>(FS_KINDS);

/** A read key's kind and path, or `undefined` for a key no recorder makes. */
export function fsParts(
  key: string,
): { kind: FsKind; path: string } | undefined {
  const cut = key.indexOf(':');
  const kind = key.slice(0, cut);
  const path = key.slice(cut + 1);
  if (cut < 0 || !KINDS.has(kind) || !relativePath(path)) return undefined;
  return { kind: kind as FsKind, path };
}

const relativePath = (path: string) =>
  path === '.' ||
  (path !== '' &&
    !path.startsWith('/') &&
    path.split('/').every((s) => s !== '' && s !== '.' && s !== '..'));

const readKeys = (keys: readonly string[] | undefined) =>
  union((keys ?? []).filter((k) => fsParts(k) !== undefined));

/** Every read key a recording names, the file's and its tests', each once. */
export const readsOf = (r: Recording): string[] =>
  union(r.fs ?? [], ...Object.values(r.tests).map((t) => t.fs ?? [])).sort();

const union = <T>(...lists: Iterable<T>[]) => [
  ...new Set(lists.flatMap((l) => [...l])),
];

/** The offset of a 1-based line and column, as vitest reports a location. */
export function offsetAt(text: string, line: number, column: number): number {
  let at = 0;
  for (let l = 1; l < line; l++) {
    const next = text.indexOf('\n', at);
    if (next < 0) return -1;
    at = next + 1;
  }
  return at + column - 1;
}

/** The key the tree gives a resolved specifier. */
function targetKey(t: Target, specifier: string): string {
  switch (t.k) {
    case 'file':
      return t.path;
    case 'package':
      return `pkg:${t.name}`;
    case 'other':
      return `${t.path}${t.query}`;
    case 'missing':
      return `missing:${specifier}`;
  }
}

/**
 * Where the facts say `callOnCallEarly`, a call on what a call returns, `it.each(table)(...)`, is located on the `)` that closes the
 * first call, one offset before the place the registration has: that location is that registration.
 */
function builtAt(tree: Tree, spec: string, text: string, at: number) {
  if (!tree.p.facts.callOnCallEarly || text[at] !== ')') return undefined;
  return tree.registrationAt(spec, at + 1);
}

export function recording(
  tree: Tree,
  spec: string,
  file: FileRecording,
  windows: ReadonlyMap<string, TestWindow>,
  text: string,
): Recording {
  const lost = new Set<string>();
  const dropped = new Set<string>();
  const unplaced = new Set<string>();
  const notes: string[] = [];
  const units = (keys: string[]) =>
    keys.flatMap((k) => {
      const unit = tree.fnUnit.get(k);
      if (unit === undefined && !tree.suiteBody.has(k)) lost.add(k);
      return unit === undefined ? [] : [unit];
    });
  const targets = (entries: string[]) =>
    entries.flatMap((e) => {
      const cut = e.indexOf('\n');
      if (cut < 0) return [];
      const key = e.slice(0, cut);
      const specifier = e.slice(cut + 1);
      const from = key.slice(0, key.lastIndexOf(':'));
      const t = tree.p.resolve.get(`${from}\n${specifier}`);
      if (t === undefined) unplaced.add(e);
      return t === undefined ? [] : [targetKey(t, specifier)];
    });
  const unnamed = (entries: string[]) => entries.some((e) => !e.includes('\n'));
  const accesses = (list: AccessEntry[], into: Record<string, Access> = {}) => {
    for (const [k, exposed, wrote] of list) {
      const key = k.startsWith('decl:') ? k : tree.suiteLocal.get(k);
      if (key === undefined) {
        dropped.add(k);
        continue;
      }
      const have = into[key];
      into[key] = {
        exposed: (have?.exposed ?? false) || exposed === 1,
        wrote: (have?.wrote ?? false) || wrote === 1,
      };
    }
    return into;
  };
  const placed = (line: number, column: number, kind: 'test' | 'describe') => {
    if (line === 0) return undefined;
    const at = offsetAt(text, line, column);
    const r = tree.registrationAt(spec, at) ?? builtAt(tree, spec, text, at);
    return r?.kind === kind ? r.callback : undefined;
  };
  const overlapped = new Set(file.overlaps.flat());

  const tie = (
    c: FileRecording['collected'][number],
    at: number,
    w?: TestWindow,
  ) => {
    const located = placed(c.line, c.column, 'test');
    if (located === undefined || !tree.regTest.has(located)) return undefined;
    const fired = union(w?.fns ?? []).filter((k) => tree.regTest.has(k));
    if (
      w &&
      !overlapped.has(at) &&
      fired.length > 0 &&
      !fired.includes(located)
    )
      notes.push(
        `${testName(c.path)}: location ${located}, fired ${fired.join(' ')}`,
      );
    return tree.regTest.get(located);
  };

  const tests: Record<string, TestRecording> = {};
  const order: string[] = [];
  const paths = new Map<string, string[]>();
  const ids = new Map<string, string>();
  const seen = new Map<string, number>();
  const dynRoots: string[][] = [];
  file.collected.forEach((c, at) => {
    const w = windows.get(c.id);
    const cb = tie(c, at, w);
    const name = testName(c.path);
    const counted = `${cb !== undefined ? '#' : '~'}${name}`;
    const n = seen.get(counted) ?? 0;
    seen.set(counted, n + 1);
    const id =
      cb !== undefined ? (n === 0 ? name : `${name}#${n}`) : `${name}~${n}`;
    if (tests[id] !== undefined)
      throw new Error('two tests of one file got the same name');
    const expands = targets(w?.dyn ?? []);
    const fs = readKeys(w?.reads);
    dynRoots.push(expands);
    ids.set(c.id, id);
    paths.set(id, c.path);
    order.push(id);
    tests[id] = {
      task: c.id,
      name,
      suite: c.path.slice(0, -1),
      ...(cb === undefined ? {} : { cb }),
      window: w !== undefined,
      skipped: c.run === 0,
      concurrent: c.concurrent === 1,
      fns: union(units(w?.fns ?? [])),
      expands: union(expands),
      unnamed: w?.unnamed === 1 || unnamed(w?.dyn ?? []),
      access: accesses(w?.access ?? []),
      timedOut: w?.timedOut === 1,
      ...(fs.length > 0 ? { fs } : {}),
      ...(c.shuffled === 1 ? { shuffled: true as const } : {}),
      ...(w?.reflects === 1 ? { reflects: true as const } : {}),
      ...(w?.ended === 'skip' || w?.ended === 'none' ? { ended: w.ended } : {}),
      ...(w?.unseen === undefined ? {} : { unseen: [...w.unseen] }),
    };
  });

  const hooks: Record<string, Record<string, Access>> = {};
  const anchors: Record<string, string[]> = {};
  for (const [suite, phase, list] of file.hooks) {
    accesses(list, (hooks[`${suite}@${phase}`] ??= {}));
    const at = suite === '' ? [] : suite.split(' > ');
    const cbs = order.flatMap((id) => {
      const path = paths.get(id) ?? [];
      const inside =
        path.length > at.length && at.every((s, i) => path[i] === s);
      const cb = tests[id]?.cb;
      return inside && cb !== undefined ? [cb] : [];
    });
    anchors[suite] = cbs.length > 0 ? [cbs[0]!, cbs[cbs.length - 1]!] : [];
  }

  const unplacedSuite = file.suites.some((s) => {
    const cb = placed(s.line, s.column, 'describe');
    return cb === undefined || !tree.suiteBody.has(cb);
  });
  const named = (sets: number[][]) =>
    sets.map((s) =>
      s.flatMap((i) => {
        const id = ids.get(file.collected[i]?.id ?? '');
        return id === undefined ? [] : [id];
      }),
    );
  const fileExpands = targets(file.file.dyn);
  const fileReads = readKeys(file.reads);
  const wrote = union((file.wrote ?? []).filter((p) => relativePath(p)));
  return {
    spec,
    tests,
    order,
    fns: union(units(file.file.fns)),
    expands: union(fileExpands),
    unnamed: unnamed(file.file.dyn),
    dynRoots: union(fileExpands, ...dynRoots),
    hooks,
    anchors,
    batches: named(file.together),
    overlaps: named(file.overlaps),
    stray: file.stray === 1,
    hooksOverlap: file.hooksOverlap === 1,
    opaque: file.opaque === 1 || unplacedSuite,
    loose: order.some((id) => tests[id]!.cb === undefined),
    bare: file.suites.filter((s) => s.bare === 1).length,
    shared: file.modulesBefore > 0,
    lost: [...lost],
    dropped: [...dropped],
    unplaced: [...unplaced],
    notes,
    ...(fileReads.length > 0 ? { fs: fileReads } : {}),
    ...(wrote.length > 0 ? { wrote } : {}),
    ...(file.blind === 1 ? { blind: true as const } : {}),
    ...(file.reflects === 1 ? { reflects: true as const } : {}),
    ...(file.unseen === undefined ? {} : { unseen: [...file.unseen] }),
  };
}
