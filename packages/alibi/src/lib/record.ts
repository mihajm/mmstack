import {
  fsParts,
  type Access,
  type Recording,
  type TestRecording,
} from './recording';
import { plainKey, type Tree } from './tree';
import { hash } from './written';

/** What vitest reported for a test, reduced to what decides reuse. */
export type Result = {
  state: 'pass' | 'skip' | 'fail';
  errors: { name: string; message: string }[];
};

type Facts = Record<string, string>;

/** The fact of a read key as the disk holds it now, or as it was taken when the file's run ended. */
export type FsFact = (key: string) => string;

export type TestRecord = {
  /** Present only for a result that may be reported again. */
  result?: Result;
  /** What the test gave the last time it really ran, reusable or not. */
  last?: Result;
  /** The registration callback the test came from, when it came from one. */
  cb?: string;
  /** As the runner last decided at collection. A skipped test keeps the record of its last real run. */
  skipped: boolean;
  concurrent: boolean;
  /** The name the runner reports, without the number that tells equals apart. */
  name: string;
  suite: string[];
  fns: string[];
  expands: string[];
  fs: string[];
  /** A dynamic import with a specifier the tool cannot name ran in the test's window. */
  unnamed: boolean;
  access: Record<string, Access>;
  reflects: boolean;
  facts: Facts;
  /** Read keys of the test's last run whose paths that run also wrote: why its result is not kept. */
  written?: string[];
  /** Calls alibi could not see into that some run of the test made: why no result of it is kept. */
  unseen?: string[];
  /** At its last collection the runner said a suite around the test shuffles; present only then. */
  shuffled?: true;
};

export type SpecRecord = {
  uncacheable: boolean;
  fns: string[];
  expands: string[];
  dynRoots: string[];
  fs: string[];
  unnamed: boolean;
  /** Dynamic imports some window ran whose target the tool could not place: a dependency it lost. */
  unplaced: string[];
  /** Markers of code that ran and that the tree cannot place: dependencies the tool lost. */
  lost: string[];
  /** Every line of each load program the facts hold (`load`, `load:<root>`): its module and its hash. */
  programs: Record<string, [string, string][]>;
  hooks: Record<string, Record<string, Access>>;
  /** For every suite whose `beforeAll` or `afterAll` ran: the registrations of its first and last test. */
  anchors: Record<string, string[]>;
  batches: string[][];
  overlaps: string[][];
  stray: boolean;
  /** Hook phases overlapped in some run: what they touched could not be told apart. */
  hooksOverlap: boolean;
  loose: boolean;
  reflects: boolean;
  /** The headers of the file's `describe` registrations when it was last collected. */
  suites: string[];
  opaque: boolean;
  facts: Facts;
  tests: Record<string, TestRecord>;
  order: string[];
  groups: string[][];
  groupOrder: string[];
  wholeFile: boolean;
  modules: string[];
  pinned: boolean;
  flaky: string[];
  /** The run counter at which each recorded result was last seen again. */
  verified: Record<string, number>;
  /** Where the recorder took a test's location over the callback that fired. */
  notes: string[];
  /** File-level read keys of the last run whose paths that run also wrote: why no result of it is kept. */
  written?: string[];
  /** Some run's worker could not see the file's disk accesses. */
  blind?: boolean;
  /** Calls alibi could not see into that some run made in the file's own window: why no result of it is kept. */
  unseen?: string[];
  /** The file ran in another vite environment than the one asked for its project: why nothing of it is kept. */
  elsewhere?: true;
};

export type Reason =
  | { kind: 'changed'; unit: string }
  | { kind: 'marked' }
  | { kind: 'not reusable' }
  | { kind: 'shares'; with: string[] }
  /** The order of a group's members moved, and none of them runs for another reason. */
  | { kind: 'order' }
  | { kind: 'whole file'; test?: string }
  /** The test stands in a suite whose tests vitest orders by a seed that changes every run. */
  | { kind: 'shuffled' };

/** Why a spec file runs as a whole. */
export type FileReason =
  | { kind: 'no record' }
  | { kind: 'not reusable' }
  /** It ran in another vite environment than the one asked for its project. */
  | { kind: 'elsewhere' }
  | { kind: 'marked' }
  /** Some module the file can load decides what loads in a way no reading of the files follows: a mock or a glob. */
  | { kind: 'unfollowed' }
  | { kind: 'statement'; module: string }
  | { kind: 'load order' }
  | { kind: 'environment' }
  | { kind: 'hooks' }
  | { kind: 'sequence' }
  | { kind: 'changed'; unit: string }
  /** The file's load reaches another spec file, whose registrations land in this one. */
  | { kind: 'loads a spec'; spec: string };

export type WholeFile = { file: FileReason[] };

/** What kind of run the results come from: the whole file, or the part a decision picked. */
export type Run = { run: 'full' | 'part'; pin: boolean };

/** The fresh failures of a run that are to run a second time, and every test that runs with them, in file order. */
export type Confirm = { failed: string[]; tests: string[] };

/** What the second pass gave: the failures that came back the same, and those that did not. */
export type Confirmation = { repeated: string[]; flipped: string[] };

/**
 * What a run learned after it ended: the second pass of its fresh failures. `cacheFailures: false` keeps
 * every failure from being reused, confirmed or not.
 */
export type Settle = { confirmed?: Confirmation; cacheFailures?: boolean };

/** What the recorder may say of a test or the file beyond what every recording holds. */
type Told = {
  /** The test, or for the file a hook or the load, read the runner's own list of tests. */
  reflects?: true;
  /** The test skipped itself (`skip`), or ended without a result of its own (`none`). */
  ended?: 'skip' | 'none';
};

const told = (t: object | undefined): Told => (t ?? {}) as Told;

export type Decision = {
  /** Why each recorded test would run. */
  reasons: Record<string, Reason[]>;
  /** Recorded tests whose registration is no longer in the file. */
  gone: string[];
  /** Registrations no recorded test came from, and a mark when the file's `describe` registrations changed. */
  fresh: string[];
  /** Recorded tests whose inputs changed: their own, a group member's, or their group's order. */
  stale: string[];
};

export const SUITES_CHANGED = 'the suites of the file';

/** Which files and registrations carry the opt-out mark. */
export type Marks = {
  file(spec: string): boolean;
  /** Of the files `file` takes, those taken because the tool cannot follow what they load, not by a mark. */
  unfollowed?(spec: string): boolean;
  registration(cb: string): boolean;
  /** Some module the file loads, through `import()` too, carries the mark. */
  loads(spec: string, dynRoots: Iterable<string>): boolean;
};

/** The marks the tree knows, and the files the user's `alwaysRun` globs match. */
export const treeMarks = (
  tree: Tree,
  globbed: (path: string) => boolean = () => false,
): Marks => ({
  file: (spec) => tree.alwaysFile(spec) || globbed(spec),
  unfollowed: (spec) => {
    const s = tree.p.files.get(spec);
    const own = s !== undefined && s !== 'does not parse' && s.fileMark;
    return !own && !globbed(spec) && tree.alwaysFile(spec);
  },
  registration: (cb) => tree.always.has(cb),
  loads: (spec, dynRoots) => {
    if (tree.marked(spec, dynRoots)) return true;
    const { modules, readModules } = tree.loadProgram([
      ...tree.p.setup,
      spec,
      ...[...dynRoots].sort(),
    ]);
    return modules.some(globbed) || readModules.some(globbed);
  },
});

const marked = (
  marks: Marks,
  spec: string,
  cb: string | undefined,
  dynRoots: Iterable<string>,
) => (cb === undefined ? marks.loads(spec, dynRoots) : marks.registration(cb));

const cacheable = (r: Result) =>
  r.state !== 'fail' ||
  (r.errors.length > 0 && r.errors.every((e) => e.name === 'AssertionError'));

const failedAssertion = (r: Result | undefined) =>
  r?.state === 'fail' && r.errors.length > 0 && cacheable(r);

/** The same state, and every error the same by name and message, in order. */
export const sameResult = (a: Result | undefined, b: Result | undefined) =>
  a !== undefined &&
  b !== undefined &&
  a.state === b.state &&
  a.errors.length === b.errors.length &&
  a.errors.every(
    (e, i) =>
      e.name === b.errors[i]!.name && e.message === b.errors[i]!.message,
  );

const same = (a: Facts, b: Facts) => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k])
  );
};

export function diffFacts(was: Facts, now: Facts): string[] {
  const keys = new Set([...Object.keys(was), ...Object.keys(now)]);
  return [...keys].filter((k) => was[k] !== now[k]).sort();
}

const union = (...lists: Iterable<string>[]) =>
  [...new Set(lists.flatMap((l) => [...l]))].sort();

const join = (have: Access | undefined, a: Access): Access =>
  have
    ? { exposed: have.exposed || a.exposed, wrote: have.wrote || a.wrote }
    : { ...a };

/** Reads of where a folder is or where it leads, which a write below the folder leaves as they were. */
const WHERE = new Set(['presence', 'real', 'link']);

/**
 * The folders that hold the spec file, from the workspace root down, for its path from the root; `undefined`
 * for a path that is not one.
 */
const holders = (specAt: string | undefined): Set<string> | undefined => {
  const parts = specAt?.split('/') ?? [];
  if (
    parts.length === 0 ||
    !parts.every((p) => p !== '' && p !== '.' && p !== '..')
  )
    return undefined;
  const out = new Set(['.']);
  for (let i = 1; i < parts.length; i++) out.add(parts.slice(0, i).join('/'));
  return out;
};

/**
 * A read key's path and a written path are one, or one lies under the other. A read of where a folder that
 * holds the spec file is, or where it leads, is touched only by a write to that folder or above it: the
 * folder was there for the whole run. Without the spec file's place only the workspace root's presence is so.
 */
const touches = (
  key: string,
  wrote: readonly string[],
  held?: ReadonlySet<string>,
) => {
  const parts = fsParts(key);
  if (parts === undefined) return true;
  const { kind, path } = parts;
  const kept =
    held === undefined
      ? kind === 'presence' && path === '.'
      : held.has(path) && WHERE.has(kind);
  if (kept)
    return wrote.some(
      (w) => w === path || w === '.' || path.startsWith(`${w}/`),
    );
  return wrote.some(
    (w) =>
      w === path ||
      path === '.' ||
      w === '.' ||
      w.startsWith(`${path}/`) ||
      path.startsWith(`${w}/`),
  );
};

const quiet: Pick<
  TestRecording,
  'fns' | 'expands' | 'access' | 'unnamed' | 'fs'
> = {
  fns: [],
  expands: [],
  access: {},
  unnamed: false,
  fs: [],
};

const empty = (): SpecRecord => ({
  uncacheable: false,
  fns: [],
  expands: [],
  dynRoots: [],
  fs: [],
  unnamed: false,
  unplaced: [],
  lost: [],
  programs: {},
  hooks: {},
  anchors: {},
  batches: [],
  overlaps: [],
  stray: false,
  hooksOverlap: false,
  loose: false,
  reflects: false,
  suites: [],
  opaque: false,
  facts: {},
  tests: {},
  order: [],
  groups: [],
  groupOrder: [],
  wholeFile: false,
  modules: [],
  pinned: false,
  flaky: [],
  verified: {},
  notes: [],
});

function fromWindow(
  spec: string,
  id: string,
  recording: Recording,
  result: Result,
  old: TestRecord | undefined,
  marks: Marks,
  fileLost: boolean,
  fs: FsFact | undefined,
  held?: ReadonlySet<string>,
  repeated: ReadonlySet<string> = new Set(),
): TestRecord {
  const t = recording.tests[id];
  if (t === undefined)
    throw new Error(`a result for "${id}", which was not recorded`);
  const w = t.skipped ? quiet : t;
  const ended = !t.skipped && told(t).ended === 'none';
  const reads = w.fs ?? [];
  const written = reads.filter((k) => touches(k, recording.wrote ?? [], held));
  const own = t.cb === undefined ? [] : [t.cb];
  const access: Record<string, Access> = { ...old?.access };
  for (const [b, a] of Object.entries(w.access)) access[b] = join(access[b], a);
  const unnamed = (old?.unnamed ?? false) || w.unnamed;
  const unseen = union(old?.unseen ?? [], t.skipped ? [] : (t.unseen ?? []));
  const reusable =
    cacheable(result) &&
    !t.timedOut &&
    !unnamed &&
    unseen.length === 0 &&
    !fileLost &&
    written.length === 0 &&
    (fs !== undefined || reads.length === 0) &&
    !marked(marks, spec, t.cb, recording.dynRoots);
  const kept = t.skipped
    ? old?.result
    : reusable && !ended && (result.state !== 'fail' || repeated.has(id))
      ? result
      : undefined;
  const last = t.skipped || ended ? old?.last : result;
  return {
    ...(kept ? { result: kept } : {}),
    ...(last ? { last } : {}),
    ...(t.cb === undefined ? {} : { cb: t.cb }),
    skipped: t.skipped,
    concurrent: t.concurrent,
    name: t.name,
    suite: [...t.suite],
    fns: union(old?.fns ?? [], w.fns, own),
    expands: union(old?.expands ?? [], w.expands),
    fs: union(old?.fs ?? [], reads),
    unnamed,
    access,
    reflects: (old?.reflects ?? false) || told(w).reflects === true,
    facts: {},
    ...(written.length > 0 ? { written } : {}),
    ...(unseen.length > 0 ? { unseen } : {}),
    ...collectedWord(t),
  };
}

/** What this collection said about the test, in place of what an earlier one said. */
const collectedWord = (
  t: Pick<TestRecording, 'shuffled'>,
): Pick<TestRecord, 'shuffled'> => (t.shuffled ? { shuffled: true } : {});

// A dependency of the file the tool could not name or place: no test of it is reported again.
const lost = (rec: SpecRecord) =>
  rec.unnamed ||
  rec.unplaced.length > 0 ||
  rec.lost.length > 0 ||
  rec.blind === true;

/**
 * A file-level read this run cannot have a fact for: the run wrote its path, no fact can be taken, or the read
 * went through a call alibi could not see into.
 */
const unread = (rec: SpecRecord, fs: FsFact | undefined) =>
  (rec.written?.length ?? 0) > 0 ||
  (rec.unseen?.length ?? 0) > 0 ||
  (fs === undefined && rec.fs.length > 0);

const sameSet = (a: string[], b: string[]) =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

function mergeFile(rec: SpecRecord, r: Recording, held?: ReadonlySet<string>) {
  rec.fns = union(rec.fns, r.fns);
  rec.expands = union(rec.expands, r.expands);
  rec.dynRoots = union(rec.dynRoots, r.dynRoots);
  rec.unnamed ||= r.unnamed;
  rec.unplaced = union(rec.unplaced, r.unplaced);
  rec.lost = union(rec.lost, r.lost);
  rec.fs = union(rec.fs, r.fs ?? []);
  if (r.blind === true) rec.blind = true;
  const unseen = union(rec.unseen ?? [], r.unseen ?? []);
  if (unseen.length > 0) rec.unseen = unseen;
  const written = (r.fs ?? []).filter((k) => touches(k, r.wrote ?? [], held));
  if (written.length > 0) rec.written = written;
  else delete rec.written;
  for (const [suite, cbs] of Object.entries(r.anchors))
    rec.anchors[suite] = [...cbs];
  rec.batches = r.batches.map((b) => [...b]);
  for (const o of r.overlaps)
    if (!rec.overlaps.some((have) => sameSet(have, o)))
      rec.overlaps.push([...o]);
  rec.stray ||= r.stray;
  rec.reflects ||= told(r).reflects === true;
  rec.loose = r.loose;
  rec.opaque = r.opaque;
  rec.hooksOverlap ||= r.hooksOverlap;
  rec.notes = [...r.notes];
  if (r.hooksOverlap) return;
  for (const [suite, access] of Object.entries(r.hooks)) {
    const into = (rec.hooks[suite] ??= {});
    for (const [b, a] of Object.entries(access)) into[b] = join(into[b], a);
  }
}

/** The anchors of every suite below the file's own that ran a `beforeAll` or `afterAll`. */
const placed = (rec: Pick<SpecRecord, 'anchors'>) =>
  Object.entries(rec.anchors).flatMap(([suite, cbs]) =>
    suite === '' ? [] : cbs,
  );

/** The binding whose being watched is part of a unit's fact: a declaration's own, the module's object for its exports. */
const watchedBy = (id: string): string | undefined => {
  if (id.startsWith('decl:')) return id;
  if (id.startsWith('exports:')) return `decl:${id.slice(8)}#*`;
  if (!id.startsWith('xall:') && !id.startsWith('rex:')) return undefined;
  const rest = id.slice(id.indexOf(':') + 1);
  const at = rest.indexOf('#');
  return at < 0 ? undefined : `decl:${rest.slice(0, at)}#*`;
};

/** A unit's fact: its text, and whether some code writes the binding it stands for. */
function unitFact(tree: Tree, id: string, text: string): string {
  const binding = watchedBy(id);
  return binding !== undefined && tree.watchedSet().has(binding)
    ? hash(`${hash(text)} watched`)
    : hash(text);
}

/** The other spec files the file's load reaches, through `import()` too. */
const specsLoaded = (tree: Tree, spec: string, dynRoots: Iterable<string>) => {
  const others = new Set(tree.p.specs.filter((s) => s !== spec));
  return [
    ...new Set(
      tree
        .loadProgram([...tree.p.setup, spec, ...[...dynRoots].sort()])
        .modules.filter((m) => others.has(m)),
    ),
  ].sort();
};

/**
 * The test stands in a suite that shuffles: the runner said so when it was last collected, or a header of a
 * suite around its registration names `shuffle` now.
 */
const shuffled = (
  tree: Tree,
  spec: string,
  t: Pick<TestRecord, 'cb' | 'shuffled'>,
) =>
  t.shuffled === true ||
  (t.cb !== undefined &&
    tree.suitesAround(spec, t.cb).some((header) => /\bshuffle\b/.test(header)));

/** Each line of a load program: the module it belongs to and its hash. */
const lines = (text: string): [string, string][] =>
  text === ''
    ? []
    : text.split('\n').map((line) => {
        const parts = JSON.parse(line) as string[];
        return [parts[1] ?? '', hash(line)];
      });

function fileFacts(
  tree: Tree,
  spec: string,
  rec: Pick<
    SpecRecord,
    'fns' | 'expands' | 'dynRoots' | 'fs' | 'anchors' | 'loose' | 'reflects'
  >,
  fs: FsFact | undefined,
): { facts: Facts; programs: Record<string, [string, string][]> } {
  const main = tree.loadProgram([...tree.p.setup, spec]);
  const programs: Record<string, [string, string][]> = {
    load: lines(main.text),
  };
  const facts: Facts = {
    load: hash(main.text),
    hooks: hash(tree.orderOf(spec, placed(rec), false)),
  };
  if (tree.p.env !== undefined) facts['env'] = hash(tree.p.env);
  if (rec.reflects) facts['sequence'] = hash(tree.reflected(spec));
  else if (rec.loose) facts['sequence'] = hash(tree.sequenceOf(spec));
  const modules = new Set(main.modules);
  for (const root of [...rec.dynRoots].sort()) {
    const sub = tree.loadProgram([root]);
    facts[`load:${root}`] = hash(sub.text);
    programs[`load:${root}`] = lines(sub.text);
    for (const m of sub.modules) modules.add(m);
  }
  for (const [id, text] of tree.closure(rec.fns, rec.expands, modules))
    facts[id] = unitFact(tree, id, text);
  if (fs !== undefined) for (const key of rec.fs) facts[`fs:${key}`] = fs(key);
  return { facts, programs };
}

/** The same lines in another order is the load order; any other difference is a statement of its module. */
function programChange(
  was: [string, string][],
  now: [string, string][],
): FileReason[] {
  const count = new Map<string, number>();
  for (const [m, h] of was)
    count.set(`${m}\n${h}`, (count.get(`${m}\n${h}`) ?? 0) + 1);
  for (const [m, h] of now)
    count.set(`${m}\n${h}`, (count.get(`${m}\n${h}`) ?? 0) - 1);
  const differ = [...count].filter(([, n]) => n !== 0).map(([k]) => k);
  if (differ.length === 0) return [{ kind: 'load order' }];
  return [...new Set(differ.map((k) => plainKey(k.slice(0, k.indexOf('\n')))))]
    .sort()
    .map((module) => ({ kind: 'statement', module }));
}

function fileReasons(
  rec: SpecRecord,
  now: ReturnType<typeof fileFacts>,
): FileReason[] {
  const out = new Map<string, FileReason>();
  const add = (r: FileReason) => out.set(JSON.stringify(r), r);
  for (const key of diffFacts(rec.facts, now.facts)) {
    if (key === 'load' || key.startsWith('load:'))
      programChange(rec.programs[key] ?? [], now.programs[key] ?? []).forEach(
        add,
      );
    else if (key === 'env') add({ kind: 'environment' });
    else if (key === 'hooks') add({ kind: 'hooks' });
    else if (key === 'sequence') add({ kind: 'sequence' });
    else add({ kind: 'changed', unit: key });
  }
  return [...out.values()];
}

function testFacts(
  tree: Tree,
  spec: string,
  rec: Pick<SpecRecord, 'anchors' | 'tests'>,
  t: Pick<
    TestRecord,
    'fns' | 'expands' | 'fs' | 'cb' | 'concurrent' | 'name' | 'reflects'
  >,
  fs: FsFact | undefined,
): Facts {
  const facts: Facts = {};
  if (t.reflects) facts['sequence'] = hash(tree.reflected(spec));
  const hooks = placed(rec);
  const twins = new Set(
    Object.values(rec.tests).flatMap((o) =>
      o.name === t.name && o.cb !== undefined ? [o.cb] : [],
    ),
  );
  if (t.cb !== undefined && twins.size > 1)
    facts['twins'] = hash(tree.orderOf(spec, twins, false));
  if (t.cb !== undefined && t.concurrent)
    facts['neighbors'] = hash(tree.neighbors(spec, t.cb));
  if (t.cb !== undefined && hooks.length > 0)
    facts['position'] = hash(tree.orderOf(spec, [t.cb, ...hooks], false));
  for (const [id, text] of tree.closure(t.fns, t.expands, []))
    facts[id] = unitFact(tree, id, text);
  if (fs !== undefined) for (const key of t.fs) facts[`fs:${key}`] = fs(key);
  return facts;
}

/**
 * Tests that share a binding. A test is exposed to a binding when its first
 * access is a read, so what it sees depends on what ran before; a reset before
 * the first read leaves no exposure and no group.
 */
function grouping(rec: SpecRecord): { groups: string[][]; wholeFile: boolean } {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const p = parent.get(x) ?? x;
    if (p === x) return x;
    const root = find(p);
    parent.set(x, root);
    return root;
  };
  const link = (members: string[]) => {
    for (const m of members) parent.set(find(m), find(members[0]!));
  };
  const bindings = new Set<string>();
  for (const t of Object.values(rec.tests))
    for (const b of Object.keys(t.access)) bindings.add(b);
  for (const h of Object.values(rec.hooks))
    for (const b of Object.keys(h)) bindings.add(b);
  let wholeFile = rec.stray;
  for (const set of [...rec.batches, ...rec.overlaps])
    link(set.filter((id) => rec.tests[id]));
  for (const b of bindings) {
    const tests = Object.entries(rec.tests);
    const sinks = tests.filter(([, t]) => t.access[b]?.exposed);
    const sources = tests.filter(([, t]) => t.access[b]?.wrote);
    const hooks = Object.values(rec.hooks).filter((h) => h[b]);
    if (sources.length > 0 && hooks.some((h) => h[b]!.exposed))
      wholeFile = true;
    if (!sinks.some(([s]) => sources.some(([w]) => w !== s))) continue;
    link([...new Set([...sinks, ...sources].map(([id]) => id))]);
  }
  const byRoot = new Map<string, string[]>();
  for (const id of rec.order) {
    if (!parent.has(id)) continue;
    const root = find(id);
    byRoot.set(root, [...(byRoot.get(root) ?? []), id]);
  }
  return {
    groups: [...byRoot.values()].filter((g) => g.length > 1),
    wholeFile,
  };
}

const callbacks = (rec: SpecRecord, ids: string[]) =>
  ids.flatMap((id) => rec.tests[id]?.cb ?? []);

function finish(
  tree: Tree,
  spec: string,
  rec: SpecRecord,
  wholeFile: boolean,
  fs: FsFact | undefined,
): SpecRecord {
  rec.suites = tree.suitesOf(spec);
  const file = fileFacts(tree, spec, rec, fs);
  rec.facts = file.facts;
  rec.programs = file.programs;
  for (const id of rec.flaky) delete rec.tests[id]?.result;
  rec.modules = tree.loadProgram([
    ...tree.p.setup,
    spec,
    ...rec.dynRoots,
  ]).modules;
  for (const t of Object.values(rec.tests))
    t.facts = testFacts(tree, spec, rec, t, fs);
  const shared = grouping(rec);
  const unplaced = Object.entries(rec.anchors).some(
    ([suite, cbs]) => suite !== '' && cbs.length === 0,
  );
  rec.wholeFile =
    shared.wholeFile ||
    rec.pinned ||
    unplaced ||
    rec.opaque ||
    rec.hooksOverlap;
  rec.groups = rec.wholeFile || wholeFile ? [[...rec.order]] : shared.groups;
  rec.groupOrder = rec.groups.map((g) =>
    hash(tree.orderOf(spec, callbacks(rec, g))),
  );
  return rec;
}

/**
 * The record of a spec file after a run that finished. `results` holds the
 * tests that really ran. A full run starts the record over, keeping only the
 * pin and the flaky tests; a part run keeps what the tests with no reason to
 * run recorded, and extends it for those of them that ran. `fs` gives the
 * fact of each read key the recording names, taken when the file's run ended;
 * without it a test that read is not reusable. `specAt`, the spec file's path from the workspace root,
 * lets a read of where a folder that holds it is stay untouched by a write below that folder.
 *
 * A part run marks a test flaky when it ran again on its own unchanged inputs and gave another result
 * than its last. A fresh failure is kept only once `settle.confirmed` says the second pass repeated it;
 * the failures it did not repeat are flaky. Either pins the file.
 */
export function record(
  tree: Tree,
  spec: string,
  recording: Recording,
  results: ReadonlyMap<string, Result>,
  old: SpecRecord | undefined,
  at: number,
  kind: Run,
  marks: Marks = treeMarks(tree),
  wholeFile = false,
  fs?: FsFact,
  specAt?: string,
  settle: Settle = {},
): SpecRecord {
  const held = holders(specAt);
  for (const [id, result] of results)
    if (recording.tests[id]?.window === false && result.state !== 'skip')
      throw new Error(`a result for "${id}", which had no window in this run`);
  const failures = settle.cacheFailures ?? true;
  const repeated = new Set(failures ? (settle.confirmed?.repeated ?? []) : []);
  const suspects: string[] = [];
  let flipsOf: (rec: SpecRecord) => string[] = () => [];
  let rec: SpecRecord;
  if (kind.run === 'full') {
    rec = {
      ...empty(),
      pinned: kind.pin || (old?.pinned ?? false),
      flaky: [...(old?.flaky ?? [])],
    };
    mergeFile(rec, recording, held);
    rec.order = [...recording.order];
    for (const [id, result] of results)
      rec.tests[id] = fromWindow(
        spec,
        id,
        recording,
        result,
        undefined,
        marks,
        lost(rec) || unread(rec, fs),
        fs,
        held,
        repeated,
      );
  } else {
    if (old === undefined)
      throw new Error(
        `a part run of ${spec} with no record it was decided from`,
      );
    const decision = why(tree, spec, old, marks, wholeFile, fs, failures);
    if ('file' in decision)
      throw new Error(
        `a part run of ${spec}, which is decided as a whole file`,
      );
    const changed = new Set(Object.keys(decision.reasons));
    const stale = new Set(decision.stale);
    const base: SpecRecord = structuredClone(old);
    for (const id of decision.gone) delete base.tests[id];
    const moved = (id: string) =>
      base.tests[id]?.cb !== recording.tests[id]?.cb;
    rec = structuredClone(base);
    rec.pinned ||= kind.pin;
    const collected = new Set(recording.order);
    for (const id of Object.keys(rec.tests))
      if (!collected.has(id)) delete rec.tests[id];
    mergeFile(rec, recording, held);
    rec.order = [...recording.order];
    for (const id of recording.order) {
      const have = base.tests[id];
      const t = recording.tests[id]!;
      const result = results.get(id);
      const ended = !t.skipped && told(t).ended === 'none';
      const keep = changed.has(id) || moved(id) ? undefined : have;
      if (result)
        rec.tests[id] = fromWindow(
          spec,
          id,
          recording,
          result,
          keep,
          marks,
          lost(rec) || unread(rec, fs),
          fs,
          held,
          repeated,
        );
      else if (have) {
        const kept: TestRecord = { ...have };
        delete kept.shuffled;
        if (ended) delete kept.result;
        rec.tests[id] = {
          ...kept,
          skipped: t.skipped,
          concurrent: t.concurrent,
          ...collectedWord(t),
        };
      }
      if (
        result !== undefined &&
        have?.last !== undefined &&
        !t.skipped &&
        !ended &&
        // A test that cannot name what it loads has no "same inputs" to compare two results on.
        !have.unnamed &&
        !t.unnamed &&
        // Nor one that read through a call alibi could not see into.
        (have.unseen?.length ?? 0) === 0 &&
        (t.unseen?.length ?? 0) === 0 &&
        !marked(marks, spec, have.cb, old.dynRoots) &&
        !stale.has(id) &&
        !moved(id) &&
        !sameResult(have.last, result)
      )
        suspects.push(id);
    }
    for (const id of results.keys())
      if (!collected.has(id))
        throw new Error(`a result for "${id}", which was not recorded`);
    const changedInput = (id: string) =>
      base.tests[id] === undefined || stale.has(id) || moved(id);
    const anyChange =
      stale.size > 0 ||
      decision.gone.length > 0 ||
      recording.order.some((id) => base.tests[id] === undefined);
    flipsOf = (now) =>
      suspects.filter((id) => {
        const group = now.groups.find((g) => g.includes(id)) ?? [];
        const joined = group.some(changedInput);
        const whole = (now.wholeFile || wholeFile) && anyChange;
        return !joined && !whole;
      });
  }
  for (const id of results.keys()) rec.verified[id] = at;
  rec = finish(tree, spec, rec, wholeFile, fs);
  // A record that cannot name what it depends on has no "same inputs" to compare two results on.
  const flaky =
    lost(rec) || (rec.unseen?.length ?? 0) > 0
      ? []
      : [...flipsOf(rec), ...(settle.confirmed?.flipped ?? [])];
  if (flaky.length === 0) return rec;
  for (const id of flaky) if (!rec.flaky.includes(id)) rec.flaky.push(id);
  rec.pinned = true;
  return finish(tree, spec, rec, wholeFile, fs);
}

/**
 * Which fresh failures of a run must run a second time before they may be reused, and the tests that run
 * with them: their groups in `rec`, the record the run just made. A fresh failure is one every error of
 * which is an assertion error, in a window that did not time out, of a test the record holds, not skipped
 * and not marked. `undefined`: nothing to confirm, also always with `cacheFailures` off.
 */
export function toConfirm(
  tree: Tree,
  spec: string,
  recording: Recording,
  results: ReadonlyMap<string, Result>,
  rec: SpecRecord,
  marks: Marks = treeMarks(tree),
  cacheFailures = true,
): Confirm | undefined {
  if (!cacheFailures) return undefined;
  const failed = [...results]
    .filter(([id, r]) => {
      const t = recording.tests[id];
      const have = rec.tests[id];
      return (
        failedAssertion(r) &&
        t !== undefined &&
        !t.timedOut &&
        told(t).ended !== 'none' &&
        have !== undefined &&
        !have.skipped &&
        !marked(marks, spec, have.cb, rec.dynRoots)
      );
    })
    .map(([id]) => id);
  if (failed.length === 0) return undefined;
  const want = new Set(failed);
  for (const g of rec.groups)
    if (g.some((id) => want.has(id))) for (const id of g) want.add(id);
  return { failed, tests: rec.order.filter((id) => want.has(id)) };
}

/** What the second pass says of each failure it ran again. `errored`: the pass raised an error outside every test. */
export function confirmation(
  ask: Confirm,
  first: ReadonlyMap<string, Result>,
  again: ReadonlyMap<string, Result>,
  errored: boolean,
): Confirmation {
  const repeats = (id: string) =>
    !errored && sameResult(first.get(id), again.get(id));
  return {
    repeated: ask.failed.filter(repeats),
    flipped: ask.failed.filter((id) => !repeats(id)),
  };
}

/** What a spec file would run and why, without running anything. `file`: all of it. */
export function why(
  tree: Tree,
  spec: string,
  rec: SpecRecord | undefined,
  marks: Marks = treeMarks(tree),
  wholeFile = false,
  fs?: FsFact,
  cacheFailures = true,
): Decision | WholeFile {
  if (!rec) return { file: [{ kind: 'no record' }] };
  if (rec.uncacheable)
    return {
      file: [{ kind: rec.elsewhere === true ? 'elsewhere' : 'not reusable' }],
    };
  if (marks.file(spec))
    return {
      file: [{ kind: marks.unfollowed?.(spec) ? 'unfollowed' : 'marked' }],
    };
  const loaded = specsLoaded(tree, spec, rec.dynRoots);
  if (loaded.length > 0)
    return { file: loaded.map((s) => ({ kind: 'loads a spec', spec: s })) };
  const now = fileFacts(tree, spec, rec, fs);
  if (!same(now.facts, rec.facts)) return { file: fileReasons(rec, now) };
  const registered = new Set(tree.registered(spec));
  const known = new Set(Object.values(rec.tests).flatMap((t) => t.cb ?? []));
  const reasons = new Map<string, Reason[]>();
  const gone = new Set<string>();
  const stale = new Set<string>();
  const own = new Set<string>();
  for (const [id, t] of Object.entries(rec.tests)) {
    if (t.cb !== undefined && !registered.has(t.cb)) {
      gone.add(id);
      continue;
    }
    const changed = diffFacts(t.facts, testFacts(tree, spec, rec, t, fs));
    if (changed.length) {
      stale.add(id);
      own.add(id);
    }
    if (marked(marks, spec, t.cb, rec.dynRoots))
      reasons.set(id, [{ kind: 'marked' }]);
    else if (shuffled(tree, spec, t)) reasons.set(id, [{ kind: 'shuffled' }]);
    else if (changed.length)
      reasons.set(
        id,
        changed.map((unit) => ({ kind: 'changed', unit })),
      );
    else if (
      !t.skipped &&
      (!t.result || (!cacheFailures && t.result.state === 'fail'))
    )
      reasons.set(id, [{ kind: 'not reusable' }]);
  }
  rec.groups.forEach((g, i) => {
    const moved =
      hash(tree.orderOf(spec, callbacks(rec, g))) !== rec.groupOrder[i];
    if (moved || g.some((id) => gone.has(id) || stale.has(id)))
      for (const id of g) stale.add(id);
    const runs = g.filter((id) => gone.has(id) || reasons.has(id));
    if (!moved && runs.length === 0) return;
    const reason: Reason =
      runs.length === 0 ? { kind: 'order' } : { kind: 'shares', with: runs };
    for (const id of g)
      if (rec.tests[id] && !gone.has(id) && !reasons.has(id))
        reasons.set(id, [reason]);
  });
  const fresh = [...registered].filter((cb) => !known.has(cb));
  if (JSON.stringify(tree.suitesOf(spec)) !== JSON.stringify(rec.suites))
    fresh.push(SUITES_CHANGED);
  const whole = rec.wholeFile || wholeFile;
  if (whole && (stale.size > 0 || gone.size > 0 || fresh.length > 0))
    for (const id of Object.keys(rec.tests)) stale.add(id);
  if (whole && (reasons.size > 0 || fresh.length > 0)) {
    const test = rec.order.find((id) => own.has(id));
    const reason: Reason =
      test === undefined
        ? { kind: 'whole file' }
        : { kind: 'whole file', test };
    for (const id of Object.keys(rec.tests))
      if (!gone.has(id) && !reasons.has(id)) reasons.set(id, [reason]);
  }
  return {
    reasons: Object.fromEntries(reasons),
    gone: [...gone].sort(),
    fresh,
    stale: [...stale].sort(),
  };
}

/**
 * The units that differ between the tree of the last decision and this one
 * and that no record depends on: changes no test covers.
 */
export function uncovered(
  was: ReadonlyMap<string, string>,
  now: Pick<Tree, 'all' | 'wholeFiles'>,
  records: Iterable<SpecRecord>,
): string[] {
  const after = now.all();
  const covered = new Set<string>();
  const files = new Set<string>();
  const whole = now.wholeFiles();
  for (const rec of records) {
    // A file, or a test, whose dependencies the tool lost or cannot name may execute anything.
    if (
      rec.uncacheable ||
      lost(rec) ||
      Object.values(rec.tests).some((t) => t.unnamed)
    )
      return [];
    for (const key of Object.keys(rec.facts)) covered.add(key);
    for (const t of Object.values(rec.tests))
      for (const key of Object.keys(t.facts)) covered.add(key);
    for (const m of rec.modules) covered.add(`statements:${m}`);
    for (const program of Object.values(rec.programs))
      for (const [m] of program) {
        const path = plainKey(m).split('?')[0]!;
        if (whole.has(path)) files.add(path);
      }
  }
  const changed = [...new Set([...was.keys(), ...after.keys()])].filter(
    (id) => was.get(id) !== after.get(id),
  );
  return changed
    .filter((id) => !covered.has(id) && !files.has(fileOfUnit(id)))
    .sort();
}

/** The file a unit's id names, from its project's root. */
export const fileOfUnit = (unit: string): string =>
  unit
    .slice(unit.search(/^[a-z]+:/) === 0 ? unit.indexOf(':') + 1 : 0)
    .split('#')[0]!;
