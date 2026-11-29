/**
 * The cache rules: what a run records, when a recorded result still stands,
 * and how a run that skips tests is put together. The runner is used as a
 * black box through its probe.
 */
import type { FnExpr, Program } from './lang';
import {
  runSpec,
  type Binding,
  type Collected,
  type Probe,
  type Result,
  type RunOptions,
  type Worker,
} from './truth';
import { RULES, Tree, testName, type Rules } from './units';

type Access = { exposed: boolean; wrote: boolean };
type Facts = Record<string, string>;

type Window = {
  fns: Set<string>;
  expands: Set<string>;
  fs: Set<string>;
  access: Map<string, Access>;
  /** The runner's own list of tests was read here. */
  reflects: boolean;
};

export type TestRecord = {
  /** Present only for a result that may be reported again: a pass, a skip, an assertion failure. */
  result?: Result;
  /** What the test gave the last time it really ran, reusable or not: a later run on the same inputs must agree. */
  last?: Result;
  /** The registration callback the test came from, when it came from one. */
  cb?: string;
  /** As the runner last decided at collection. A skipped test keeps the record of its last real run. */
  skipped: boolean;
  /** As the runner last decided at collection: it runs this test together with concurrent neighbors. */
  concurrent: boolean;
  /** The name the runner reports, without the number that tells equals apart. */
  name: string;
  suite: string[];
  fns: string[];
  expands: string[];
  fs: string[];
  access: Record<string, Access>;
  /** The test read the runner's own list of tests. */
  reflects: boolean;
  facts: Facts;
};

export type SpecRecord = {
  /** A file whose run raised an error outside a test is recorded as nothing. */
  uncacheable: boolean;
  fns: string[];
  expands: string[];
  dynRoots: string[];
  fs: string[];
  hooks: Record<string, Record<string, Access>>;
  /**
   * For every suite whose `beforeAll` or `afterAll` ran: the registrations of
   * its first and last test. They place the suite's hooks in the file.
   */
  anchors: Record<string, string[]>;
  /** Tests the runner runs interleaved (as collected), and tests seen running at the same moment. */
  batches: string[][];
  overlaps: string[][];
  /** Work outside every test and hook touched a watched binding: the file runs as a whole. */
  stray: boolean;
  /** Some test of the file comes from no registration (a helper registered it): its place can only be told from the order of everything. */
  loose: boolean;
  /** A hook, or code that ran while the file loaded, read the runner's own list of tests. */
  reflects: boolean;
  /** The headers of the file's `describe` registrations when it was last collected. */
  suites: string[];
  /**
   * The runner collected a suite the tool cannot place: its body is no
   * `describe` registration (what it declares is not watched), or two suites
   * of the file have one name (a hook of one cannot be told from a hook of
   * the other). The file runs as a whole.
   */
  opaque: boolean;
  facts: Facts;
  tests: Record<string, TestRecord>;
  order: string[];
  groups: string[][];
  groupOrder: string[];
  wholeFile: boolean;
  /** The project modules the file loaded, for the report on changes no test covers. */
  modules: string[];
  /** A run of some of the tests raised an error outside a test: the file is not independent. */
  pinned: boolean;
  /** Tests seen to give two results on the same inputs. Never reported from the record until `doctor` clears them. */
  flaky: string[];
  /** When each recorded result was last seen again, by the clock of the run. */
  verified: Record<string, number>;
};

export type Clock = { now: number };
/** One invocation: its clock, the worker it reuses (if it shares one), and what the canary saw. */
type Run = { clock: Clock; worker?: Worker; shared: boolean };
export type Env = { clock?: Clock; worker?: Worker; distrust?: boolean };

const options = (tree: Tree, x: Run): RunOptions => ({
  time: x.clock.now++,
  confirmInPlace: tree.rules.failures === 'same worker',
  partial: tree.rules.partial,
  ...(x.worker ? { worker: x.worker } : {}),
});

export type Store = Map<string, SpecRecord>;
export type SpecReport = {
  /** The file was loaded: to run tests, or only to collect them. */
  imported: boolean;
  /** Tests that ran only because, during this run, a test they share state with turned out to run. */
  pulled: string[];
  tests: Map<string, Result>;
  fileError?: string;
  ran: string[];
};
export type Report = Map<string, SpecReport>;

const window = (): Window => ({
  fns: new Set(),
  expands: new Set(),
  fs: new Set(),
  access: new Map(),
  reflects: false,
});

const cacheable = (r: Result) => r.s !== 'fail' || r.kind === 'assert';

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

const union = <T>(a: Iterable<T>, b: Iterable<T>) => [...new Set([...a, ...b])];

/**
 * The names the cache gives the collected tests of one file: the name the
 * runner reports, numbered among equals. Tests that come from a registration
 * statement and tests that some other code registered are numbered apart.
 */
export function testIds(tree: Tree, tests: Collected[]): Map<number, string> {
  const ids = new Map<number, string>();
  const seen = new Map<string, number>();
  for (const t of tests) {
    const registered = t.fn !== undefined && tree.regTest.has(t.fn);
    const name = testName(t.path);
    const key = `${registered ? '#' : '~'}${name}`;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    ids.set(
      t.ordinal,
      registered ? (n === 0 ? name : `${name}#${n}`) : `${name}~${n}`,
    );
  }
  if (new Set(ids.values()).size !== tests.length)
    throw new Error('two tests of one file got the same name');
  return ids;
}

class Recorder implements Probe {
  readonly file = window();
  readonly tests = new Map<string, Window>();
  readonly hooks = new Map<string, Map<string, Access>>();
  readonly dynRoots = new Set<string>();
  readonly anchors = new Map<string, string[]>();
  /** Tests whose window ended because time ran out, whatever the runner then reported. */
  readonly timedOut = new Set<string>();
  /** Sets of tests seen with their windows open at the same moment. */
  readonly overlaps: string[][] = [];
  /** A watched binding was touched outside every test and hook, after collection. */
  stray = false;
  opaque = false;
  /** Suites the runner will run although they hold no test. */
  bare = 0;
  shared = false;
  readonly info = new Map<string, Collected>();
  ids = new Map<number, string>();
  order: string[] = [];
  private readonly open = new Map<string, Window>();
  private hook: Map<string, Access> | undefined;
  private loading = 0;
  private began = false;

  constructor(private readonly tree: Tree) {}

  private get rules() {
    return this.tree.rules;
  }

  /** Where an event goes: every test whose window is open, or the file. */
  private at(): Window[] {
    if (this.loading > 0 && this.rules.loadWindowIsFileLevel)
      return [this.file];
    return this.open.size > 0 ? [...this.open.values()] : [this.file];
  }

  private hit(f: FnExpr) {
    const unit = this.tree.fnUnit.get(f);
    if (unit !== undefined) for (const w of this.at()) w.fns.add(unit);
  }

  enter(f: FnExpr) {
    if (this.rules.markerAtEntry) this.hit(f);
  }

  body(f: FnExpr) {
    if (!this.rules.markerAtEntry) this.hit(f);
  }

  loadStart() {
    this.loading++;
  }

  loadEnd() {
    this.loading--;
  }

  dyn(mod: string) {
    this.dynRoots.add(mod);
    for (const w of this.open.size > 0 ? this.open.values() : [this.file])
      w.expands.add(mod);
  }

  fs(kind: 'file' | 'dir' | 'exists', path: string) {
    for (const w of this.at()) w.fs.add(`${kind}:${path}`);
  }

  access(b: Binding, kind: 'read' | 'write' | 'touch') {
    const key =
      'local' in b
        ? this.tree.suiteLocal.get(b.local)
        : `decl:${b.mod}#${b.name}`;
    if (key === undefined) return;
    const into =
      this.open.size > 0
        ? [...this.open.values()].map((w) => w.access)
        : this.hook
          ? [this.hook]
          : [];
    if (into.length === 0 && this.began) this.stray = true;
    for (const map of into) {
      const have = map.get(key);
      if (have) have.wrote ||= kind !== 'read';
      else map.set(key, { exposed: kind !== 'write', wrote: kind !== 'read' });
    }
  }

  collected(tests: Collected[], bare: number) {
    this.began = true;
    this.bare = bare;
    this.ids = testIds(this.tree, tests);
    this.order = tests.map((t) => this.ids.get(t.ordinal)!);
    for (const t of tests) this.info.set(this.ids.get(t.ordinal)!, t);
    const named = new Map<string, number>();
    this.opaque =
      this.rules.opaqueSuites &&
      tests.some((t) =>
        t.within.some((s, at) => {
          if (s.body === undefined || !this.tree.suiteBody.has(s.body))
            return true;
          const name = testName(t.path.slice(0, at + 1));
          const first = named.get(name) ?? s.id;
          named.set(name, first);
          return first !== s.id;
        }),
      );
  }

  testStart(t: Collected) {
    const id = this.ids.get(t.ordinal)!;
    const w = window();
    this.tests.set(id, w);
    this.open.set(id, w);
    if (this.open.size > 1) this.overlaps.push([...this.open.keys()]);
  }

  testEnd(t: Collected, timedOut: boolean) {
    const id = this.ids.get(t.ordinal)!;
    if (timedOut) this.timedOut.add(id);
    this.open.delete(id);
  }

  hookStart(suite: string[], phase: 'before' | 'after') {
    const key = `${testName(suite)}@${phase}`;
    this.hook = this.hooks.get(key) ?? new Map();
    this.hooks.set(key, this.hook);
    const inside = this.order
      .map((id) => this.info.get(id)!)
      .filter(
        (t) =>
          suite.every((name, at) => t.path[at] === name) &&
          t.path.length > suite.length,
      );
    const cbs = inside.flatMap((t) =>
      t.fn ? (this.tree.regTest.get(t.fn) ?? []) : [],
    );
    this.anchors.set(
      testName(suite),
      cbs.length ? [cbs[0]!, cbs[cbs.length - 1]!] : [],
    );
  }

  hookEnd() {
    this.hook = undefined;
  }

  reflect() {
    if (!this.rules.reflection) return;
    for (const w of this.at()) w.reflects = true;
  }

  canary(filesBefore: number) {
    this.shared = filesBefore > 0;
  }

  /** Some collected test comes from no registration. */
  loose(): boolean {
    return this.order.some((id) => {
      const fn = this.info.get(id)!.fn;
      return fn === undefined || !this.tree.regTest.has(fn);
    });
  }

  /** The tests the runner will run interleaved, as it decided at collection. */
  batches(): string[][] {
    const by = new Map<number, string[]>();
    for (const id of this.order) {
      const batch = this.info.get(id)!.batch;
      if (batch !== undefined) by.set(batch, [...(by.get(batch) ?? []), id]);
    }
    return [...by.values()];
  }
}

function fileFacts(
  tree: Tree,
  spec: string,
  rec: Pick<
    SpecRecord,
    'fns' | 'expands' | 'dynRoots' | 'fs' | 'anchors' | 'loose' | 'reflects'
  >,
): Facts {
  const main = tree.loadProgram([...tree.p.setup, spec]);
  const facts: Facts = {
    env: tree.envKey(),
    load: main.text,
    hooks: tree.orderOf(spec, placed(rec), false),
  };
  if (rec.reflects) facts['sequence'] = tree.reflected(spec);
  else if (rec.loose) facts['sequence'] = tree.sequenceOf(spec);
  const modules = new Set(main.modules);
  for (const root of [...rec.dynRoots].sort()) {
    const sub = tree.loadProgram([root]);
    facts[`load:${root}`] = sub.text;
    for (const m of sub.modules) modules.add(m);
  }
  for (const [id, text] of tree.closure(rec.fns, rec.expands, modules))
    facts[id] = text;
  for (const key of rec.fs) facts[`fs:${key}`] = fsFact(tree, key);
  return facts;
}

function fsFact(tree: Tree, key: string): string {
  const at = key.indexOf(':');
  return tree.fsNow(
    key.slice(0, at) as 'file' | 'dir' | 'exists',
    key.slice(at + 1),
  );
}

/** The anchors of every suite below the file's own that ran a `beforeAll` or `afterAll`. */
const placed = (rec: Pick<SpecRecord, 'anchors'>) =>
  Object.entries(rec.anchors).flatMap(([suite, cbs]) =>
    suite === '' ? [] : cbs,
  );

function testFacts(
  tree: Tree,
  spec: string,
  rec: Pick<SpecRecord, 'anchors' | 'tests'>,
  t: Pick<
    TestRecord,
    'fns' | 'expands' | 'fs' | 'cb' | 'concurrent' | 'name' | 'reflects'
  >,
): Facts {
  const facts: Facts = {};
  if (t.reflects) facts['sequence'] = tree.reflected(spec);
  const hooks = placed(rec);
  const twins = new Set(
    Object.values(rec.tests).flatMap((o) =>
      o.name === t.name && o.cb !== undefined ? [o.cb] : [],
    ),
  );
  if (t.cb !== undefined && twins.size > 1)
    facts['twins'] = tree.orderOf(spec, twins, false);
  if (t.cb !== undefined && t.concurrent && tree.rules.batchPlace)
    facts['neighbors'] = tree.neighbors(spec, t.cb);
  if (t.cb !== undefined && hooks.length > 0)
    facts['position'] = tree.orderOf(spec, [t.cb, ...hooks], false);
  for (const [id, text] of tree.closure(t.fns, t.expands, [])) facts[id] = text;
  for (const key of t.fs) facts[`fs:${key}`] = fsFact(tree, key);
  return facts;
}

const isPrefix = (a: string[], b: string[]) =>
  a.length <= b.length && a.every((x, i) => x === b[i]);

/**
 * Tests that share a top-level binding. A test is exposed to a binding when
 * its first access is a read, so what it sees depends on what ran before. A
 * reset before the first read (the `beforeEach` pattern) leaves no exposure
 * and no group.
 */
function grouping(
  rec: SpecRecord,
  rules: Rules,
): { groups: string[][]; wholeFile: boolean } {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const p = parent.get(x) ?? x;
    if (p === x) return x;
    const root = find(p);
    parent.set(x, root);
    return root;
  };
  const bindings = new Set<string>();
  for (const t of Object.values(rec.tests))
    for (const b of Object.keys(t.access)) bindings.add(b);
  for (const h of Object.values(rec.hooks))
    for (const b of Object.keys(h)) bindings.add(b);
  if (rules.stateGroups === 'off') bindings.clear();
  let wholeFile = rec.stray && rules.stateGroups !== 'off';
  const together = [
    ...(rules.batches ? rec.batches : []),
    ...(rules.overlaps ? rec.overlaps : []),
  ];
  for (const set of together) {
    const members = set.filter((id) => rec.tests[id]);
    for (const m of members) parent.set(find(m), find(members[0]!));
  }
  const split = (key: string) => {
    const s = key.slice(0, key.lastIndexOf('@'));
    return s === '' ? [] : s.split(' > ');
  };
  for (const b of bindings) {
    const tests = Object.entries(rec.tests);
    const sinks = tests.filter(([, t]) => t.access[b]?.exposed);
    const sources = tests.filter(([, t]) => t.access[b]?.wrote);
    const hooks = Object.entries(rec.hooks).filter(([, h]) => h[b]);
    if (sources.length > 0 && hooks.some(([, h]) => h[b]!.exposed))
      wholeFile = true;
    for (const [suite, h] of hooks) {
      if (!h[b]!.wrote || rules.partial === 'tests') continue;
      const at = split(suite);
      if (sinks.some(([, t]) => !isPrefix(at, t.suite))) wholeFile = true;
      if (
        hooks.some(
          ([other, o]) =>
            other !== suite && o[b]!.exposed && !isPrefix(at, split(other)),
        )
      )
        wholeFile = true;
    }
    const crosses = sinks.some(([s]) => sources.some(([w]) => w !== s));
    if (!crosses) continue;
    const members = union(
      sinks.map(([id]) => id),
      sources.map(([id]) => id),
    );
    for (const m of members) parent.set(find(m), find(members[0]!));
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

function finish(tree: Tree, spec: string, rec: SpecRecord): SpecRecord {
  rec.suites = tree.suitesOf(spec);
  rec.facts = fileFacts(tree, spec, rec);
  for (const id of rec.flaky) delete rec.tests[id]?.result;
  rec.modules = tree.loadProgram([
    ...tree.p.setup,
    spec,
    ...rec.dynRoots,
  ]).modules;
  for (const t of Object.values(rec.tests))
    t.facts = testFacts(tree, spec, rec, t);
  const { groups, wholeFile } = grouping(rec, tree.rules);
  const unplaced = Object.entries(rec.anchors).some(
    ([suite, cbs]) => suite !== '' && cbs.length === 0,
  );
  rec.wholeFile = wholeFile || rec.pinned || unplaced || rec.opaque;
  rec.groups = rec.wholeFile || tree.rules.wholeFile ? [rec.order] : groups;
  rec.groupOrder = rec.groups.map((g) => tree.orderOf(spec, callbacks(rec, g)));
  return rec;
}

const empty = (): SpecRecord => ({
  uncacheable: false,
  fns: [],
  expands: [],
  dynRoots: [],
  fs: [],
  hooks: {},
  anchors: {},
  batches: [],
  overlaps: [],
  stray: false,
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
});

/**
 * The opt-out mark covers the test: it sits on its registration, or the
 * test comes from no registration and the file carries a mark somewhere.
 */
const marked = (
  tree: Tree,
  spec: string,
  cb: string | undefined,
  dynRoots: Iterable<string>,
) =>
  cb === undefined
    ? tree.rules.looseMarks && tree.marked(spec, dynRoots)
    : tree.always.has(cb);

function fromWindow(
  tree: Tree,
  spec: string,
  id: string,
  r: Recorder,
  result: Result,
  old?: TestRecord,
): TestRecord {
  const info = r.info.get(id)!;
  const cb = info.fn ? tree.regTest.get(info.fn) : undefined;
  const w = info.skipped ? window() : (r.tests.get(id) ?? window());
  // A test's own callback is in its record whether or not a marker fired in
  // it: binding its parameters can throw before any marker does.
  const unit = info.fn ? tree.fnUnit.get(info.fn) : undefined;
  const own = unit === undefined ? [] : [unit];
  const access: Record<string, Access> = { ...old?.access };
  for (const [b, a] of w.access) {
    const have = access[b];
    access[b] = have
      ? { exposed: have.exposed || a.exposed, wrote: have.wrote || a.wrote }
      : a;
  }
  const reusable =
    cacheable(result) &&
    !r.timedOut.has(id) &&
    !marked(tree, spec, cb, r.dynRoots);
  const kept = info.skipped ? old?.result : reusable ? result : undefined;
  return {
    ...(kept ? { result: kept } : {}),
    ...(info.skipped
      ? old?.last
        ? { last: old.last }
        : {}
      : { last: result }),
    ...(cb === undefined ? {} : { cb }),
    skipped: info.skipped,
    concurrent: info.concurrent,
    name: testName(info.path),
    suite: info.path.slice(0, -1),
    fns: union(union(old?.fns ?? [], w.fns), own),
    expands: union(old?.expands ?? [], w.expands),
    fs: union(old?.fs ?? [], w.fs),
    access,
    reflects: (old?.reflects ?? false) || w.reflects,
    facts: {},
  };
}

function mergeFile(rec: SpecRecord, r: Recorder) {
  rec.fns = union(rec.fns, r.file.fns);
  rec.expands = union(rec.expands, r.file.expands);
  rec.dynRoots = union(rec.dynRoots, r.dynRoots);
  rec.fs = union(rec.fs, r.file.fs);
  for (const [suite, cbs] of r.anchors) rec.anchors[suite] = cbs;
  rec.batches = r.batches();
  rec.overlaps = [...rec.overlaps, ...r.overlaps];
  rec.stray ||= r.stray;
  rec.loose = r.loose();
  rec.reflects ||= r.file.reflects;
  rec.opaque = r.opaque;
  for (const [suite, access] of r.hooks) {
    const into = (rec.hooks[suite] ??= {});
    for (const [b, a] of access) {
      const have = into[b];
      into[b] = have
        ? { exposed: have.exposed || a.exposed, wrote: have.wrote || a.wrote }
        : a;
    }
  }
}

function full(
  tree: Tree,
  spec: string,
  x: Run,
  old?: Pick<SpecRecord, 'pinned' | 'flaky'>,
  pin = false,
): { rec: SpecRecord; report: SpecReport } {
  const r = new Recorder(tree);
  const run = runSpec(tree.p, spec, r, undefined, undefined, options(tree, x));
  x.shared ||= r.shared;
  const tests = new Map(
    run.tests.map((t) => [r.ids.get(t.test.ordinal)!, t.result]),
  );
  const report: SpecReport = {
    tests,
    ran: [...tests.keys()],
    imported: true,
    pulled: [],
    ...(run.fileError === undefined ? {} : { fileError: run.fileError }),
  };
  const rec: SpecRecord = {
    ...empty(),
    pinned: pin || (old?.pinned ?? false),
    flaky: [...(old?.flaky ?? [])],
  };
  if (run.fileError !== undefined)
    return { rec: { ...rec, uncacheable: true }, report };
  mergeFile(rec, r);
  rec.order = r.order;
  for (const [id, result] of tests)
    rec.tests[id] = fromWindow(tree, spec, id, r, result);
  confirm(tree, spec, finish(tree, spec, rec), tests, x);
  return { rec: finish(tree, spec, rec), report };
}

const failedAssertion = (r: Result | undefined) =>
  r?.s === 'fail' && r.kind === 'assert';

/**
 * Decides which fresh assertion failures may be reported again without
 * running. The default runs them a second time in a fresh worker, with the
 * tests they share state with. The run's report keeps the first result.
 */
function confirm(
  tree: Tree,
  spec: string,
  rec: SpecRecord,
  results: Map<string, Result>,
  x: Run,
) {
  const mode = tree.rules.failures;
  const failed = [...results]
    .filter(
      ([id, r]) =>
        failedAssertion(r) &&
        rec.tests[id] &&
        !rec.tests[id].skipped &&
        !marked(tree, spec, rec.tests[id].cb, rec.dynRoots),
    )
    .map(([id]) => id);
  for (const id of results.keys()) rec.verified[id] = x.clock.now;
  if (failed.length === 0 || mode === 'unconfirmed' || mode === 'same worker')
    return;
  const drop = (id: string) => delete rec.tests[id]?.result;
  if (mode === 'never') {
    failed.forEach(drop);
    return;
  }
  const want = new Set(failed);
  for (const g of rec.groups)
    if (g.some((id) => want.has(id))) for (const id of g) want.add(id);
  let ids = new Map<number, string>();
  const run = runSpec(
    tree.p,
    spec,
    { collected: (tests) => void (ids = testIds(tree, tests)) },
    (t) => want.has(ids.get(t.ordinal)!),
    undefined,
    { time: x.clock.now++, partial: tree.rules.partial },
  );
  const again = new Map(
    run.tests.map((t) => [ids.get(t.test.ordinal)!, t.result]),
  );
  for (const id of failed) {
    const repeats =
      run.fileError === undefined &&
      JSON.stringify(again.get(id)) === JSON.stringify(results.get(id));
    if (repeats) continue;
    if (!rec.flaky.includes(id)) rec.flaky.push(id);
    rec.pinned = true;
  }
}

export type Decision = {
  /** Why each recorded test would run. */
  reasons: Map<string, string[]>;
  /** Recorded tests whose registration is no longer in the file. */
  gone: Set<string>;
  /**
   * Registrations no recorded test came from, and a mark when the file's
   * `describe` registrations are not the recorded ones (a suite with nothing
   * in it can still switch every test off): the file must be collected.
   */
  fresh: string[];
  /**
   * Recorded tests whose inputs changed: their own, those of a test they
   * share state with, or the order of their group. Any other test that runs
   * runs on the inputs of its last run.
   */
  stale: Set<string>;
};

const callbacks = (rec: SpecRecord, ids: string[]) =>
  ids.flatMap((id) => rec.tests[id]?.cb ?? []);

/** What a spec file would run and why, without running anything. `file`: all of it. */
export function why(
  tree: Tree,
  spec: string,
  rec: SpecRecord | undefined,
): Decision | 'file' {
  if (!rec || rec.uncacheable || tree.alwaysFile(spec)) return 'file';
  if (!same(fileFacts(tree, spec, rec), rec.facts)) return 'file';
  const rules = tree.rules;
  const now = new Set(tree.registered(spec));
  const known = new Set(Object.values(rec.tests).flatMap((t) => t.cb ?? []));
  const reasons = new Map<string, string[]>();
  const gone = new Set<string>();
  const stale = new Set<string>();
  for (const [id, t] of Object.entries(rec.tests)) {
    if (t.cb !== undefined && !now.has(t.cb)) {
      gone.add(id);
      continue;
    }
    const changed = diffFacts(t.facts, testFacts(tree, spec, rec, t));
    if (changed.length) stale.add(id);
    if (marked(tree, spec, t.cb, rec.dynRoots))
      reasons.set(id, ['always runs (marked)']);
    else if (changed.length) reasons.set(id, changed);
    else if (!t.result && !t.skipped)
      reasons.set(id, ['its last result cannot be reused']);
  }
  rec.groups.forEach((g, i) => {
    const moved =
      rules.groupOrder &&
      tree.orderOf(spec, callbacks(rec, g)) !== rec.groupOrder[i];
    if (moved || g.some((id) => gone.has(id) || stale.has(id)))
      for (const id of g) stale.add(id);
    if (!moved && !g.some((id) => gone.has(id) || reasons.has(id))) return;
    for (const id of g)
      if (rec.tests[id] && !gone.has(id) && !reasons.has(id))
        reasons.set(id, ['a test it shares state with runs']);
  });
  const fresh = [...now].filter((cb) => !known.has(cb));
  if (JSON.stringify(tree.suitesOf(spec)) !== JSON.stringify(rec.suites))
    fresh.push('the suites of the file');
  if (
    (rec.wholeFile || rules.wholeFile) &&
    (stale.size > 0 || gone.size > 0 || fresh.length > 0)
  )
    for (const id of Object.keys(rec.tests)) stale.add(id);
  if (
    (rec.wholeFile || rules.wholeFile) &&
    (reasons.size > 0 || fresh.length > 0)
  ) {
    for (const id of Object.keys(rec.tests))
      if (!gone.has(id) && !reasons.has(id))
        reasons.set(id, ['the file runs as a whole']);
  }
  return {
    reasons,
    gone,
    fresh,
    stale,
  };
}

function cached(
  tree: Tree,
  spec: string,
  old: SpecRecord | undefined,
  x: Run,
): { rec: SpecRecord; report: SpecReport } {
  const decision = why(tree, spec, old);
  if (decision === 'file' || !old) return full(tree, spec, x, old);
  const { reasons, gone, fresh, stale } = decision;
  const flips = new Set<string>();
  /** Tests that ran again on their own unchanged inputs and gave another result. */
  const suspects = new Set<string>();
  const pulled = new Set<string>();
  const changed = new Set(reasons.keys());
  const selected = new Set(changed);
  const base: SpecRecord = structuredClone(old);
  for (const id of gone) delete base.tests[id];
  base.order = base.order.filter((id) => !gone.has(id));
  let rec = base;
  let results = new Map<string, Result>();
  let order = base.order;
  for (
    let more = selected.size > 0 || fresh.length > 0 || gone.size > 0;
    more;
  ) {
    const r = new Recorder(tree);
    const moved = (id: string, t: Collected) =>
      base.tests[id]?.cb !== (t.fn ? tree.regTest.get(t.fn) : undefined);
    const pick = (id: string, t: Collected) => {
      const have = base.tests[id];
      return (
        !have ||
        moved(id, t) ||
        selected.has(id) ||
        (!t.skipped && !have.result)
      );
    };
    let chosen: Set<string> | undefined;
    const choose = () => {
      const picked = new Set(r.order.filter((id) => pick(id, r.info.get(id)!)));
      if (!tree.rules.batches) return picked;
      for (const batch of r.batches())
        if (batch.some((id) => picked.has(id)))
          for (const id of batch) picked.add(id);
      return picked;
    };
    const run = runSpec(
      tree.p,
      spec,
      r,
      (t) => (chosen ??= choose()).has(r.ids.get(t.ordinal)!),
      undefined,
      options(tree, x),
    );
    x.shared ||= r.shared;
    const collected = new Set(r.order);
    const lost = Object.keys(base.tests).filter((id) => !collected.has(id));
    const explained = (id: string) => {
      const cb = base.tests[id]!.cb;
      return (
        cb !== undefined &&
        Object.entries(base.tests).some(
          ([other, t]) => t.cb === cb && selected.has(other),
        )
      );
    };
    if (run.fileError !== undefined || lost.some((id) => !explained(id)))
      return full(tree, spec, x, old, true);
    const runnable = (suite: string) =>
      r.order.some(
        (id) =>
          !r.info.get(id)!.skipped &&
          `${testName(r.info.get(id)!.path)} > `.startsWith(`${suite} > `),
      );
    const held = (have: string[], now: Iterable<string>) =>
      [...now].every((x) => have.includes(x));
    const grew =
      tree.rules.fileWindowGuard &&
      !(
        held(old.fns, r.file.fns) &&
        held(old.expands, r.file.expands) &&
        held(old.fs, r.file.fs) &&
        held(old.dynRoots, r.dynRoots) &&
        (old.reflects || !r.file.reflects)
      );
    if (grew) return full(tree, spec, x, old);
    // A suite that runs and holds no test fails its file unless the project
    // passes with no tests. A run of some tests may not reach it: the file
    // runs in full, and the full run says what the runner says.
    if (r.bare > 0 && !tree.p.config.includes('passWithNoTests'))
      return full(tree, spec, x, old);
    const hookAppeared = [...r.hooks.keys()].some((key) => !(key in old.hooks));
    const hookVanished = Object.keys(old.anchors).some(
      (suite) => suite !== '' && !runnable(suite),
    );
    if (hookAppeared || hookVanished) return full(tree, spec, x, old);
    results = new Map(
      run.tests.map((t) => [r.ids.get(t.test.ordinal)!, t.result]),
    );
    order = r.order;
    const next = structuredClone(base);
    for (const id of lost) delete next.tests[id];
    mergeFile(next, r);
    next.order = r.order;
    for (const id of r.order) {
      const have = base.tests[id];
      const result = results.get(id);
      const keep =
        changed.has(id) || moved(id, r.info.get(id)!) ? undefined : have;
      if (result) next.tests[id] = fromWindow(tree, spec, id, r, result, keep);
      else if (have)
        next.tests[id] = {
          ...have,
          skipped: r.info.get(id)!.skipped,
          concurrent: r.info.get(id)!.concurrent,
        };
      const optedOut =
        have !== undefined && marked(tree, spec, have.cb, old.dynRoots);
      const ranAgain =
        result !== undefined &&
        !r.info.get(id)!.skipped &&
        have?.last !== undefined;
      if (
        ranAgain &&
        !optedOut &&
        !stale.has(id) &&
        !moved(id, r.info.get(id)!) &&
        JSON.stringify(have.last) !== JSON.stringify(result)
      )
        suspects.add(id);
    }
    rec = finish(tree, spec, next);
    const changedInput = (id: string) =>
      !base.tests[id] || stale.has(id) || moved(id, r.info.get(id)!);
    const anyChange =
      stale.size > 0 || gone.size > 0 || r.order.some((id) => !base.tests[id]);
    for (const id of suspects) {
      const group = rec.groups.find((g) => g.includes(id)) ?? [];
      const joined = group.some((member) => changedInput(member));
      const whole = (rec.wholeFile || tree.rules.wholeFile) && anyChange;
      if (!joined && !whole) flips.add(id);
    }
    suspects.clear();
    if (flips.size > 0) {
      for (const id of flips) if (!rec.flaky.includes(id)) rec.flaky.push(id);
      rec.pinned = true;
      rec = finish(tree, spec, rec);
    }
    for (const id of results.keys()) selected.add(id);
    const ran = selected.size;
    if (!tree.rules.groupCompletion) break;
    if (rec.wholeFile || tree.rules.wholeFile)
      for (const id of r.order) selected.add(id);
    for (const g of rec.groups)
      if (g.some((id) => selected.has(id)))
        for (const id of g) selected.add(id);
    more = selected.size > ran;
    for (const id of selected)
      if (!results.has(id) && !changed.has(id)) pulled.add(id);
  }
  if (results.size > 0) {
    confirm(tree, spec, rec, results, x);
    rec = finish(tree, spec, rec);
    const whole = rec.wholeFile || tree.rules.wholeFile;
    if (whole && order.some((id) => !results.has(id)))
      return full(tree, spec, x, rec);
  }
  const tests = new Map<string, Result>();
  for (const id of order) {
    const t = rec.tests[id];
    const result =
      results.get(id) ?? (t?.skipped ? ({ s: 'skip' } as const) : t?.result);
    if (result) tests.set(id, result);
  }
  const imported = selected.size > 0 || fresh.length > 0 || gone.size > 0;
  return {
    rec,
    report: { tests, ran: [...results.keys()], imported, pulled: [...pulled] },
  };
}

const plain = (tree: Tree, x: Run, only?: Map<string, Set<string>>): Report => {
  const report: Report = new Map();
  for (const spec of tree.p.specs) {
    let ids = new Map<number, string>();
    const want = only?.get(spec);
    const run = runSpec(
      tree.p,
      spec,
      {
        collected: (tests) => void (ids = testIds(tree, tests)),
        canary: (n) => void (x.shared ||= n > 0),
      },
      want ? (t) => want.has(ids.get(t.ordinal)!) : undefined,
      undefined,
      {
        time: x.clock.now++,
        partial: tree.rules.partial,
        ...(x.worker ? { worker: x.worker } : {}),
      },
    );
    const tests = new Map(
      run.tests.map((t) => [ids.get(t.test.ordinal)!, t.result]),
    );
    report.set(spec, {
      tests,
      ran: [...tests.keys()],
      imported: true,
      pulled: [],
      ...(run.fileError === undefined ? {} : { fileError: run.fileError }),
    });
  }
  return report;
};

const begin = (env: Env): Run => ({
  clock: env.clock ?? { now: 0 },
  shared: false,
  ...(env.worker ? { worker: env.worker } : {}),
});

/**
 * One invocation of the tool on a tree: runs what must run, reports
 * everything, returns the new store. When the canary finds that a worker
 * carried modules from one spec file to the next, nothing of this invocation
 * can be trusted: everything runs again in full, no record is kept, and
 * `distrust` tells the next invocation to start that way.
 */
export function runCached(
  p: Program,
  store: Store,
  rules: Rules = RULES,
  env: Env = {},
): { report: Report; store: Store; tree: Tree; distrust: boolean } {
  const tree = new Tree(p, rules);
  const x = begin(env);
  const report: Report = new Map();
  const next: Store = new Map();
  if (!env.distrust) {
    for (const spec of p.specs) {
      const out = cached(tree, spec, store.get(spec), x);
      report.set(spec, out.report);
      next.set(spec, out.rec);
    }
    if (!(rules.canary && x.shared))
      return { report, store: next, tree, distrust: false };
  }
  if (x.worker) Object.assign(x.worker, { world: undefined, files: 0 });
  x.shared = false;
  return { report: plain(tree, x), store: new Map(), tree, distrust: x.shared };
}

/** The truth for a tree: every spec file run in full, named the way the cache names tests. */
export function runFull(
  p: Program,
  rules: Rules = RULES,
  only?: Map<string, Set<string>>,
  env: Env = {},
): Report {
  return plain(new Tree(p, rules), begin(env), only);
}

/**
 * Runs up to `budget` recorded results of each spec file again, least
 * recently checked first, and compares. A result that does not repeat marks
 * its test and pins its file to whole-file mode.
 */
export function shadow(
  p: Program,
  store: Store,
  budget: number,
  rules: Rules = RULES,
  env: Env = {},
): { store: Store; mismatches: string[]; checked: string[] } {
  const tree = new Tree(p, rules);
  const x = begin(env);
  const next: Store = new Map();
  const mismatches: string[] = [];
  const checked: string[] = [];
  for (const [spec, old] of store) {
    const rec = structuredClone(old);
    next.set(spec, rec);
    if (rec.uncacheable) continue;
    const held = rec.order.filter(
      (id) => rec.tests[id]?.result && !rec.tests[id].skipped,
    );
    const oldest = [...held]
      .sort((a, b) => (rec.verified[a] ?? 0) - (rec.verified[b] ?? 0))
      .slice(0, budget);
    if (oldest.length === 0) continue;
    const want = new Set(oldest);
    for (const g of rec.groups)
      if (g.some((id) => want.has(id))) for (const id of g) want.add(id);
    const got = plain(tree, x, new Map([[spec, want]])).get(spec)!;
    for (const id of want) {
      const was = rec.tests[id]?.result;
      if (!was || rec.tests[id]!.skipped) continue;
      checked.push(`${spec} > ${id}`);
      if (
        got.fileError === undefined &&
        JSON.stringify(got.tests.get(id)) === JSON.stringify(was)
      )
        rec.verified[id] = x.clock.now;
      else {
        mismatches.push(`${spec} > ${id}`);
        if (!rec.flaky.includes(id)) rec.flaky.push(id);
        rec.pinned = true;
      }
    }
    finish(tree, spec, rec);
  }
  return { store: next, mismatches, checked };
}

/**
 * Examines every spec file from scratch: records it twice and runs every
 * test alone with the tests it shares state with. A test whose two results
 * differ is marked; a file where a test does not stand alone is pinned to
 * whole-file mode. Marks and pins from before are not carried over.
 */
export function doctor(
  p: Program,
  rules: Rules = RULES,
  env: Env = {},
): { store: Store; notes: string[] } {
  const tree = new Tree(p, { ...rules, failures: 'unconfirmed' });
  const x = begin(env);
  const store: Store = new Map();
  const notes: string[] = [];
  for (const spec of p.specs) {
    const first = full(tree, spec, x);
    const second = full(tree, spec, x);
    const rec = first.rec;
    store.set(spec, rec);
    if (rec.uncacheable) continue;
    for (const id of rec.order) {
      const same =
        JSON.stringify(first.report.tests.get(id)) ===
        JSON.stringify(second.report.tests.get(id));
      if (!same) {
        rec.flaky.push(id);
        notes.push(`${spec} > ${id}: two runs, two results`);
      } else if (
        JSON.stringify(rec.tests[id]?.fns) !==
        JSON.stringify(second.rec.tests[id]?.fns)
      ) {
        notes.push(`${spec} > ${id}: two runs, two records`);
      }
    }
    const grouped = new Set(rec.groups.flat());
    const parts = [
      ...rec.groups,
      ...rec.order.filter((id) => !grouped.has(id)).map((id) => [id]),
    ];
    for (const part of parts) {
      const alone = plain(
        tree,
        { clock: { now: 0 }, shared: false },
        new Map([[spec, new Set(part)]]),
      ).get(spec)!;
      const stands =
        alone.fileError === first.report.fileError &&
        part.every(
          (id) =>
            rec.flaky.includes(id) ||
            JSON.stringify(alone.tests.get(id)) ===
              JSON.stringify(first.report.tests.get(id)),
        );
      if (stands) continue;
      rec.pinned = true;
      notes.push(
        `${spec} > ${part.join(', ')}: does not give its result when run alone`,
      );
      break;
    }
    finish(tree, spec, rec);
  }
  return { store, notes };
}

/**
 * The units that differ between two trees and that no record depends on:
 * changes no test covers. `store` is the store recorded on the earlier tree.
 */
export function uncovered(was: Tree, now: Tree, store: Store): string[] {
  const before = was.all();
  const after = now.all();
  const covered = new Set<string>();
  for (const rec of store.values()) {
    for (const key of Object.keys(rec.facts)) covered.add(key);
    for (const t of Object.values(rec.tests))
      for (const key of Object.keys(t.facts)) covered.add(key);
    for (const m of rec.modules) covered.add(`statements:${m}`);
  }
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
    (id) => before.get(id) !== after.get(id),
  );
  return changed.filter((id) => !covered.has(id)).sort();
}

const show = (r: Result | undefined) =>
  !r ? 'absent' : r.s === 'fail' ? `fail(${r.kind}: ${r.msg})` : r.s;

/** Every place two reports of the same tree disagree. */
export function compare(got: Report, truth: Report): string[] {
  const out: string[] = [];
  for (const [spec, want] of truth) {
    const have = got.get(spec);
    if (!have) {
      out.push(`${spec}: no report`);
      continue;
    }
    if (have.fileError !== want.fileError)
      out.push(
        `${spec}: file error ${have.fileError ?? 'none'}, truth ${want.fileError ?? 'none'}`,
      );
    for (const id of new Set([...have.tests.keys(), ...want.tests.keys()])) {
      const a = show(have.tests.get(id));
      const b = show(want.tests.get(id));
      if (a !== b)
        out.push(
          `${spec} > ${id}: reported ${a}, truth ${b}${have.ran.includes(id) ? ' (ran)' : ' (cached)'}`,
        );
    }
  }
  return out;
}
