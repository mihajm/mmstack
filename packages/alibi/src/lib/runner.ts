import {
  TestRunner,
  type RunnerTask,
  type RunnerTestCase,
  type RunnerTestFile,
  type RunnerTestSuite,
  type SerializedConfig,
  type TestAnnotation,
  type TestTryOptions,
} from 'vitest';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CACHED_NOTE,
  DECISION_FORMAT,
  KEY,
  PROVIDED,
  decisionPath,
  type SpecDecision,
} from './decision';
import { pick } from './pick';
import type { Counts } from './snapshots';
import type { ReadEvent } from './reads';
import {
  FORMAT,
  ROOT,
  Recorder,
  counted,
  outsideRoot,
  type Collected,
  type CollectedSuite,
  type Ended,
  type FileRecording,
  type Host,
} from './recorder';

type Phase = 'before' | 'after';
type Running = { suite: RunnerTestSuite; before: boolean; after: boolean };

const PHASES: Record<string, Phase> = {
  'suite.beforeAll': 'before',
  'suite.afterAll': 'after',
  'suite.cleanup': 'after',
};

const TIMEOUT = 'Test timed out in';

const thenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof (v as { then?: unknown } | null)?.then === 'function';

const runs = (mode: RunnerTask['mode']) => mode === 'run' || mode === 'queued';

function pathOf(task: RunnerTask): string[] {
  const names: string[] = [];
  for (let t: RunnerTask | undefined = task; t && t !== t.file; t = t.suite)
    names.unshift(t.name);
  return names;
}

/** Some suite around the test shuffles its children; the file's own flag is the config's. */
function shuffles(test: RunnerTestCase): boolean {
  for (let s = test.suite; s && s !== test.file; s = s.suite)
    if (s.shuffle) return true;
  return false;
}

const timedOut = (test: RunnerTestCase) =>
  (test.result?.errors ?? []).some(
    (e) => typeof e.message === 'string' && e.message.startsWith(TIMEOUT),
  );

function testsUnder(task: RunnerTask): RunnerTestCase[] {
  return task.type === 'test'
    ? [task]
    : task.type === 'suite'
      ? task.tasks.flatMap(testsUnder)
      : [];
}

/**
 * The runner's own runs of consecutive siblings with an equal `concurrent`: a
 * run that starts with a concurrent member runs interleaved, every test under
 * its suites included.
 */
function together(suite: RunnerTestSuite, out: RunnerTestCase[][]) {
  const groups: RunnerTask[][] = [];
  for (const c of suite.tasks) {
    const last = groups[groups.length - 1];
    if (last !== undefined && c.concurrent === last[0]?.concurrent)
      last.push(c);
    else groups.push([c]);
  }
  for (const g of groups) {
    if (g[0]?.concurrent === true) out.push(g.flatMap(testsUnder));
    else for (const c of g) if (c.type === 'suite') together(c, out);
  }
}

/** How a test ends that vitest does not hand to `onAfterRunTask`: it skipped itself, or it has no result of its own. */
function ending(test: RunnerTestCase, cancelling: boolean): Ended | undefined {
  const r = test.result as
    | (NonNullable<RunnerTestCase['result']> & { pending?: boolean })
    | undefined;
  if (r?.pending === true) return cancelling ? 'none' : 'skip';
  return r?.state === 'skip' ? 'none' : undefined;
}

type Counter = {
  has(id: string): boolean;
  get(id: string): number;
  set(id: string, n: number): unknown;
  _total?: number;
};

const KINDS = ['added', 'matched', 'unmatched', 'updated'] as const;

/** A file's snapshot state in this worker, when it has the counters a test's counts are read from. */
function snapshotState(
  client: unknown,
  file: string,
): Record<keyof Counts, Counter> | undefined {
  const map = (client as { snapshotStateMap?: Map<string, unknown> })
    ?.snapshotStateMap;
  const s = map?.get(file) as Record<string, Counter | undefined> | undefined;
  return s !== undefined && KINDS.every((k) => typeof s[k]?.has === 'function')
    ? (s as Record<keyof Counts, Counter>)
    : undefined;
}

/** A test's counts in its file's snapshot state; none when it counted nothing. */
function countsIn(client: unknown, file: string, id: string) {
  const s = snapshotState(client, file);
  if (s === undefined) return undefined;
  const out: Counts = { added: 0, matched: 0, unmatched: 0, updated: 0 };
  for (const k of KINDS) out[k] = s[k].has(id) ? s[k].get(id) : 0;
  return KINDS.some((k) => out[k] > 0) ? out : undefined;
}

const isCounts = (v: unknown): v is Counts =>
  record(v) && KINDS.every((k) => typeof v[k] === 'number');

/**
 * A replayed test's stored counts, added to its file's snapshot state under its id: what was written when it
 * ran is matched now.
 */
function addCounts(client: unknown, file: string, id: string, c: Counts) {
  const s = snapshotState(client, file);
  if (s === undefined) return;
  const now: Counts = {
    added: 0,
    matched: c.added + c.matched + c.updated,
    unmatched: c.unmatched,
    updated: 0,
  };
  for (const k of KINDS) {
    if (now[k] === 0) continue;
    s[k].set(id, (s[k].has(id) ? s[k].get(id) : 0) + now[k]);
    if (s[k]._total !== undefined) s[k]._total += now[k];
  }
}

const WATCHED = Symbol.for('alibi:listed');

/**
 * `TestRunner.getCurrentSuite` gives a view of the collector whose `tasks` tells `listed` it was read; vitest's own
 * code keeps the collector itself. Once per class.
 */
function watchCollectors(listed: () => void) {
  type Get = (() => object) & { [WATCHED]?: true };
  const runner = TestRunner as unknown as { getCurrentSuite: Get };
  const base = runner.getCurrentSuite;
  if (base[WATCHED] === true) return;
  const views = new WeakMap<object, object>();
  const view: Get = () => {
    const c = base();
    let v = views.get(c);
    if (v === undefined) {
      v = new Proxy(c, {
        get: (target, key, receiver) => {
          if (key === 'tasks') listed();
          return Reflect.get(target, key, receiver);
        },
      });
      views.set(c, v);
    }
    return v;
  };
  view[WATCHED] = true;
  runner.getCurrentSuite = view;
}

/** A task's id is its index path in the file; a read of it calls `read`, and a write still lands. */
function watchId(task: RunnerTask, read: () => void) {
  let id = task.id;
  Object.defineProperty(task, 'id', {
    configurable: true,
    enumerable: true,
    get: () => {
      read();
      return id;
    },
    set: (v: string) => {
      id = v;
    },
  });
}

const twins = (suites: CollectedSuite[]) =>
  new Set(suites.map((s) => JSON.stringify(s.path))).size !== suites.length;

const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

type Stream = { write(text: string): unknown };

/**
 * What a replayed test printed when it ran, written again to the streams of vitest's own console while the
 * test is the worker's current task, so it reaches the reporters as that test's own output. One stored log per
 * turn of the microtask queue, where vitest's console sends what it holds.
 */
async function printAgain(logs: unknown) {
  if (!Array.isArray(logs)) return;
  const streams = console as unknown as { _stdout?: Stream; _stderr?: Stream };
  for (const log of logs) {
    if (!record(log) || typeof log['content'] !== 'string') continue;
    const to = log['type'] === 'stderr' ? streams._stderr : streams._stdout;
    if (typeof to?.write !== 'function') return;
    to.write(log['content']);
    await Promise.resolve();
  }
}

/** This file's decision; anything but a readable file of this format is none, and the file runs in full. */
function decisionOf(
  dir: unknown,
  project: string,
  file: string,
): SpecDecision | undefined {
  if (typeof dir !== 'string' || dir === '') return undefined;
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(decisionPath(dir, project, file), 'utf8'));
  } catch {
    return undefined;
  }
  if (!record(v) || v['format'] !== DECISION_FORMAT) return undefined;
  const { places, tests } = v;
  if (!record(places) || !record(tests)) return undefined;
  if (!Object.values(places).every((cb) => typeof cb === 'string'))
    return undefined;
  if (!Object.values(tests).every(record)) return undefined;
  return v as SpecDecision;
}

export default class AlibiRunner extends TestRunner {
  private readonly recorder: Recorder;
  private readonly enabled: boolean;
  private reached = false;
  private order = new Map<string, number>();
  private collected: Collected[] = [];
  private suites: CollectedSuite[] = [];
  private together: number[][] = [];
  private running: Running[] = [];
  private lastAfter: RunnerTestSuite | undefined;
  private readonly late = new Set<string>();
  private readonly decisions = new Map<string, SpecDecision>();
  private readonly replays = new Map<string, Record<string, unknown>>();
  private own = 0;
  private blind = false;
  private cancelling = false;
  private listening: Promise<void> | undefined;

  constructor(config: SerializedConfig) {
    super(config);
    // `trace` is a field vitest sets on the base class and does not document; without it nothing is recorded.
    this.enabled = typeof this.trace === 'function';
    this.recorder = Recorder.install(globalThis as Host, this.enabled);
    if (!this.enabled) return;
    this.recorder.hear(EventEmitter.prototype);
    watchCollectors(() => this.listed());
    this.listen();
    const base = this.trace;
    this.trace = <T>(
      name: string,
      attributes: Record<string, unknown> | (() => T),
      cb?: () => T,
    ): T => {
      if (name === 'run.spec') this.reached = true;
      const id =
        name === 'run.test' && typeof attributes === 'object'
          ? attributes['vitest.test.id']
          : undefined;
      if (typeof id === 'string' && cb !== undefined)
        return base(name, attributes, () => this.ranAs(id, cb));
      const phase = PHASES[name];
      if (phase === undefined)
        return cb === undefined
          ? base(name, attributes)
          : base(name, attributes, cb);
      const fn = typeof attributes === 'function' ? attributes : cb!;
      const bracketed = () => this.bracket(name, phase, fn);
      return typeof attributes === 'function'
        ? base(name, bracketed)
        : base(name, attributes, bracketed);
    };
  }

  /** Runs a test as its own code; when that is over the test has ended, whatever vitest called on the way. */
  private ranAs<T>(id: string, cb: () => T): T {
    const over = () => this.recorder.over(id);
    let out: T;
    try {
      out = this.recorder.runAs(id, cb);
    } catch (e) {
      over();
      throw e;
    }
    if (!thenable(out)) {
      over();
      return out;
    }
    return Promise.resolve(out).finally(over) as T;
  }

  private listed() {
    if (this.own === 0) this.recorder.listed();
  }

  private identified() {
    if (this.own === 0) this.recorder.identified();
  }

  /** A task's id as the tool's own code reads it, which is no read of the list. */
  private idOf(task: RunnerTask): string {
    this.own++;
    try {
      return task.id;
    } finally {
      this.own--;
    }
  }

  /**
   * The `tasks` of the suite and of every suite in it, and the `id` of every task under it, tell the recorder when
   * they are read; the same values come back.
   */
  private watch(suite: RunnerTestSuite) {
    let tasks = suite.tasks;
    for (const t of tasks) {
      watchId(t, () => this.identified());
      if (t.type === 'suite') this.watch(t);
    }
    Object.defineProperty(suite, 'tasks', {
      configurable: true,
      enumerable: true,
      get: () => {
        this.listed();
        return tasks;
      },
      set: (v: RunnerTask[]) => {
        tasks = v;
      },
    });
  }

  /** Sends every disk access that counts to the recorder, once the main process names the workspace root. */
  private listen() {
    let root: unknown;
    try {
      root = this.injectValue(ROOT);
    } catch {
      return;
    }
    if (typeof root === 'string' && root !== '')
      this.listening = this.wrap(root);
  }

  private async wrap(root: string): Promise<void> {
    const count = counted(root);
    const r = this.recorder;
    const sink = (e: ReadEvent) => {
      if (this.own > 0) return;
      if (e.kind === 'unseen') return r.unseen(e.via);
      const path = count(e.path);
      if (path === undefined) {
        if (e.kind !== 'write' && outsideRoot(root, e.path))
          r.outside(resolve(e.path));
        return;
      }
      if (e.kind === 'write') r.wrote(path);
      else if (
        e.kind === 'presence' ||
        e.kind === 'stat' ||
        e.kind === 'link' ||
        e.kind === 'real'
      )
        r.read(e.kind, path);
      else if (e.kind === 'listing')
        r.read(e.recursive ? 'subtree' : 'listing', path);
      else r.read(e.recursive ? 'contents' : 'content', path);
    };
    try {
      (await import('./reads')).install(sink);
    } catch {
      this.blind = true;
    }
  }

  override importFile(
    filepath: string,
    source: Parameters<TestRunner['importFile']>[1],
  ): unknown {
    const listening = this.listening;
    if (listening === undefined) return super.importFile(filepath, source);
    return listening.then(() => super.importFile(filepath, source));
  }

  /** The suite whose hook phase starts: vitest hands no suite to these phases. */
  private phaseSuite(name: string, phase: Phase): RunnerTestSuite | undefined {
    if (name === 'suite.cleanup') return this.lastAfter;
    const r =
      phase === 'before'
        ? this.running.find((x) => !x.before)
        : this.running.findLast((x) => x.before && !x.after);
    if (r === undefined) return undefined;
    if (phase === 'before') r.before = true;
    else {
      r.after = true;
      this.lastAfter = r.suite;
    }
    return r.suite;
  }

  private bracket<T>(name: string, phase: Phase, fn: () => T): T {
    const suite = this.phaseSuite(name, phase);
    if (suite === undefined) return fn();
    this.recorder.hookStart(pathOf(suite).join(' > '), phase);
    let result: T;
    try {
      result = fn();
    } catch (e) {
      this.recorder.hookEnd();
      throw e;
    }
    if (thenable(result))
      return Promise.resolve(result).then(
        (v) => {
          this.recorder.hookEnd();
          return v;
        },
        (e: unknown) => {
          this.recorder.hookEnd();
          throw e;
        },
      ) as T;
    this.recorder.hookEnd();
    return result;
  }

  override onCollectStart(file: RunnerTestFile): void {
    super.onCollectStart(file);
    this.reached = false;
    this.running = [];
    this.lastAfter = undefined;
    this.late.clear();
    this.recorder.startFile();
    this.own++;
    let decision: SpecDecision | undefined;
    try {
      decision = decisionOf(
        this.injectValue(PROVIDED),
        file.projectName ?? '',
        file.filepath,
      );
    } finally {
      this.own--;
    }
    if (decision === undefined) this.decisions.delete(file.filepath);
    else this.decisions.set(file.filepath, decision);
  }

  private pickFile(file: RunnerTestFile) {
    const decision = this.decisions.get(file.filepath);
    if (decision === undefined) return;
    this.decisions.delete(file.filepath);
    const tests = testsUnder(file);
    const at = new Map(tests.map((t, i) => [t.id, i]));
    const sets: RunnerTestCase[][] = [];
    together(file, sets);
    const picked = pick(
      decision,
      tests.map((t) => ({
        path: pathOf(t),
        line: t.location?.line ?? 0,
        column: t.location?.column ?? 0,
        skipped: !runs(t.mode),
      })),
      sets.map((s) => s.map((t) => at.get(t.id) ?? -1)),
    );
    for (const [i, node] of picked.replay) {
      const t = tests[i];
      if (t !== undefined) this.replays.set(t.id, node);
    }
  }

  onCollected(files: RunnerTestFile[]): void {
    this.recorder.collected();
    this.collected = [];
    this.suites = [];
    this.order = new Map();
    // With `sequence.shuffle` on every suite carries the config's flag, and the environment key holds it.
    const byConfig = Boolean(this.config.sequence?.shuffle);
    const visit = (task: RunnerTask) => {
      const at = task.location;
      if (task.type === 'test') {
        this.order.set(task.id, this.collected.length);
        this.collected.push({
          id: task.id,
          path: pathOf(task),
          line: at?.line ?? 0,
          column: at?.column ?? 0,
          run: runs(task.mode) ? 1 : 0,
          concurrent: task.concurrent === true ? 1 : 0,
          ...(!byConfig && shuffles(task) ? { shuffled: 1 as const } : {}),
        });
      } else if (task.type === 'suite') {
        if (task !== task.file)
          this.suites.push({
            id: task.id,
            path: pathOf(task),
            line: at?.line ?? 0,
            column: at?.column ?? 0,
            bare: runs(task.mode) && testsUnder(task).length === 0 ? 1 : 0,
          });
        task.tasks.forEach(visit);
      }
    };
    const sets: RunnerTestCase[][] = [];
    for (const file of files) {
      visit(file);
      together(file, sets);
      this.pickFile(file);
    }
    this.together = sets.map((s) => s.map((t) => this.order.get(t.id) ?? -1));
    if (this.enabled) for (const file of files) this.watch(file);
  }

  override async onBeforeRunSuite(suite: RunnerTestSuite): Promise<void> {
    await super.onBeforeRunSuite(suite);
    if (runs(suite.mode) && suite.result?.state !== 'fail')
      this.running.push({ suite, before: false, after: false });
  }

  override async onAfterRunSuite(suite: RunnerTestSuite): Promise<void> {
    await super.onAfterRunSuite(suite);
    this.running = this.running.filter((r) => r.suite !== suite);
    // vitest sends the file's last update right after this; a write in `onAfterRunFiles` alone can miss it.
    if (suite === suite.file) this.writeFile([suite.file]);
  }

  override async onBeforeRunTask(test: RunnerTestCase): Promise<void> {
    await super.onBeforeRunTask(test);
    const id = this.idOf(test);
    const node = this.replays.get(id);
    this.replays.delete(id);
    if (node !== undefined && runs(test.mode)) {
      test.mode = 'skip';
      test.result = node['result'] as RunnerTestCase['result'];
      const counts = isCounts(node['snapshot']) ? node['snapshot'] : undefined;
      if (counts !== undefined)
        addCounts(this.snapshots(), test.file.filepath, id, counts);
      Object.assign(test.meta, record(node['meta']) ? node['meta'] : {}, {
        alibi:
          counts === undefined
            ? { cached: true }
            : { cached: true, snapshot: counts },
      });
      const annotate = (
        this as unknown as {
          onTestAnnotate: (
            t: RunnerTestCase,
            a: TestAnnotation,
          ) => Promise<TestAnnotation>;
        }
      ).onTestAnnotate;
      await printAgain(node['logs']);
      const stored = Array.isArray(node['annotations'])
        ? (node['annotations'] as TestAnnotation[])
        : [];
      for (const a of [...stored, { type: KEY, message: CACHED_NOTE }])
        await annotate.call(this, test, a);
      return;
    }
    if (this.enabled && this.reached && runs(test.mode))
      this.recorder.openTest(id);
  }

  override async onAfterRetryTask(
    test: RunnerTestCase,
    options: TestTryOptions,
  ): Promise<void> {
    if (timedOut(test)) this.late.add(this.idOf(test));
    await super.onAfterRetryTask(test, options);
    // A test that skipped itself or was cut short gets no `onAfterRunTask`; this is its last call.
    const ended = ending(test, this.cancelling);
    if (ended !== undefined) this.close(test, ended);
  }

  override onAfterRunTask(test: RunnerTestCase): void {
    super.onAfterRunTask(test);
    this.close(test);
  }

  override cancel(reason: Parameters<TestRunner['cancel']>[0]): void {
    this.cancelling = true;
    super.cancel(reason);
  }

  private close(test: RunnerTestCase, ended?: Ended) {
    const id = this.idOf(test);
    const w = this.recorder.closeTest(
      id,
      this.late.has(id) || timedOut(test),
      ended,
    );
    if (w === undefined) return;
    const counts = countsIn(this.snapshots(), test.file.filepath, id);
    Object.assign(test.meta, {
      alibi: counts === undefined ? w : { ...w, snapshot: counts },
    });
  }

  private snapshots(): unknown {
    return (this as unknown as { snapshotClient?: unknown }).snapshotClient;
  }

  override onAfterRunFiles(files: RunnerTestFile[]): void {
    super.onAfterRunFiles(files);
    this.writeFile(files);
  }

  private writeFile(files: RunnerTestFile[]) {
    if (!this.enabled || !this.reached) return;
    const out = this.recorder.fileOut();
    const recording: FileRecording = {
      format: FORMAT,
      collected: this.collected,
      suites: this.suites,
      file: out.file,
      hooks: out.hooks,
      overlaps: out.overlaps.map((o) =>
        o.map((id) => this.order.get(id) ?? -1),
      ),
      together: this.together,
      stray: out.stray,
      hooksOverlap: out.hooksOverlap,
      opaque: twins(this.suites) ? 1 : 0,
      modulesBefore: out.modulesBefore,
      ...(out.reads.length > 0 ? { reads: out.reads } : {}),
      ...(out.wrote.length > 0 ? { wrote: out.wrote } : {}),
      ...(this.blind ? { blind: 1 as const } : {}),
      ...(out.reflects === 1 ? { reflects: 1 as const } : {}),
      ...(out.outside === undefined ? {} : { outside: out.outside }),
      ...(out.unseen === undefined ? {} : { unseen: out.unseen }),
    };
    for (const file of files) Object.assign(file.meta, { alibi: recording });
  }
}
