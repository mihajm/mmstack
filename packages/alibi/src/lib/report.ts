import type {
  RunnerTask,
  RunnerTestFile,
  RunnerTestSuite,
  UserConsoleLog,
} from 'vitest';
import type {
  Reporter,
  TestModule,
  TestSpecification,
  Vitest,
} from 'vitest/node';
import { CACHED_NOTE, KEY } from './decision';
import { isCounts, type Counts, type Unchecked } from './snapshots';

export const SUMMARY_WORDS = 'cached (nothing they depend on changed)';

/** A node of a stored task tree: plain data, keys sorted, no links. */
export type StoredTask = {
  id: string;
  type: 'suite' | 'test';
  name: string;
  mode: string;
  tasks?: StoredTask[];
  [field: string]: unknown;
};

export type StoreOptions = {
  testOutput?: boolean;
  /** What a test counted in its file's snapshot state, by its id; else what its own mark carries. */
  counts?: (id: string) => Counts | undefined;
  /** The keys of the file's snapshot no test checked. */
  unchecked?: Unchecked | undefined;
};

/** The parts of a specification a rebuilt tree must agree with. */
export type Spec = Pick<TestSpecification, 'taskId' | 'moduleId'>;

export type Filter = { testNamePattern?: RegExp | string | undefined };

type Injectable = {
  _reportFileTask(file: RunnerTestFile): Promise<void>;
};

/** Links, what only a worker holds, and where the recorded run placed the file. */
const DROPPED = new Set([
  'file',
  'suite',
  'tasks',
  'context',
  'promises',
  'filepath',
  'concurrencyId',
  'workerId',
]);

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value).sort())
    out[k] = sorted((value as Record<string, unknown>)[k]);
  return out;
}

const json = <T>(value: unknown): T => JSON.parse(JSON.stringify(value)) as T;

function withoutKey(meta: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) if (k !== KEY) out[k] = v;
  return out;
}

function countsOf(task: RunnerTask, o: StoreOptions): Counts | undefined {
  const mark = (task.meta as Record<string, unknown>)[KEY];
  const c =
    o.counts?.(task.id) ??
    (typeof mark === 'object' && mark !== null
      ? (mark as Record<string, unknown>)['snapshot']
      : undefined);
  return isCounts(c) ? c : undefined;
}

function node(task: RunnerTask, o: StoreOptions): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(task)) {
    if (DROPPED.has(k) || (k === 'logs' && o.testOutput !== true)) continue;
    out[k] = v;
  }
  out['meta'] = withoutKey(task.meta);
  if (task.type === 'test') {
    out['annotations'] = task.annotations.filter((a) => a.type !== KEY);
    const c = countsOf(task, o);
    if (c !== undefined) out[SNAPSHOT] = c;
  } else out['tasks'] = task.tasks.map((t) => node(t, o));
  return out;
}

/** Where a stored test node keeps its snapshot counts, and the file node the keys no test checked. */
export const SNAPSHOT = 'snapshot';
export const UNCHECKED = 'unchecked snapshots';

/** A suite or the file itself ended with an error of its own: a hook, collection, or a suite with no test. */
export function raisedOutsideTests(suite: RunnerTestSuite): boolean {
  if ((suite.result?.errors?.length ?? 0) > 0) return true;
  return suite.tasks.some((t) => t.type === 'suite' && raisedOutsideTests(t));
}

/**
 * The file's task tree as plain data, or `undefined` for a file that raised an error outside its tests,
 * which is never stored.
 */
export function storeTree(
  file: RunnerTestFile,
  options: StoreOptions = {},
): StoredTask | undefined {
  if (raisedOutsideTests(file)) return undefined;
  const root = node(file, options);
  const u = options.unchecked;
  if (u !== undefined && u.unchecked > 0)
    root[UNCHECKED] = {
      unchecked: u.unchecked,
      uncheckedKeys: u.uncheckedKeys,
    };
  return json(sorted(root));
}

/** One test's own node of a stored tree, by the runner's id of the test. */
export function cutTest(
  tree: StoredTask,
  id: string,
): Record<string, unknown> | undefined {
  for (const t of tree.tasks ?? []) {
    if (t.type === 'test' && t.id === id) return json(t);
    const found = t.type === 'suite' ? cutTest(t, id) : undefined;
    if (found !== undefined) return found;
  }
  return undefined;
}

const runs = (t: RunnerTask) => t.mode === 'run' || t.mode === 'queued';

function failed(suite: RunnerTestSuite): boolean {
  return suite.tasks.some((t) =>
    t.type === 'test' ? t.result?.state === 'fail' : failed(t),
  );
}

/** As a plain run with the pattern: a test left out is skipped with no result; a suite left empty is skipped. */
function leaveOut(
  suite: RunnerTestSuite,
  pattern: RegExp | string,
  left: Set<RunnerTask>,
  emptied: Set<RunnerTask>,
) {
  for (const t of suite.tasks) {
    if (t.type === 'test') {
      if (t.fullTestName.match(pattern)) continue;
      t.mode = 'skip';
      delete t.result;
      delete t.logs;
      t.annotations = [];
      t.artifacts = [];
      left.add(t);
    } else if (t.mode !== 'skip' && t.mode !== 'todo')
      leaveOut(t, pattern, left, emptied);
  }
  if (
    runs(suite) &&
    suite.tasks.length > 0 &&
    suite.tasks.every((t) => !runs(t))
  ) {
    suite.mode = 'skip';
    emptied.add(suite);
  }
}

function settle(
  suite: RunnerTestSuite,
  parentRan: boolean,
  emptied: Set<RunnerTask>,
) {
  if (!parentRan) delete suite.result;
  else if (emptied.has(suite)) {
    const startTime = suite.result?.startTime;
    suite.result =
      startTime === undefined
        ? { state: 'skip' }
        : { state: 'skip', startTime };
  } else if (suite.result !== undefined && runs(suite))
    suite.result.state = failed(suite) ? 'fail' : 'pass';
  for (const t of suite.tasks)
    if (t.type === 'suite') settle(t, parentRan && runs(suite), emptied);
}

function link(file: RunnerTestFile, suite: RunnerTestSuite) {
  for (const t of suite.tasks) {
    t.file = file;
    if (suite === file) delete t.suite;
    else t.suite = suite;
    if (t.type === 'suite') link(file, t);
  }
}

const reused = (state: string | undefined) =>
  state === 'pass' || state === 'fail';

function mark(suite: RunnerTestSuite, left: Set<RunnerTask>) {
  for (const t of suite.tasks) {
    if (t.type === 'suite') mark(t, left);
    else if (!left.has(t) && reused(t.result?.state)) {
      t.meta = { ...t.meta, [KEY]: { cached: true } } as typeof t.meta;
      t.annotations.push({ type: KEY, message: CACHED_NOTE });
    }
  }
}

/**
 * A stored tree as a task tree vitest reports: the file's id must be the specification's; every test the filter
 * keeps whose stored result is a pass or a failure is marked cached.
 */
export function rebuildTree(
  tree: StoredTask,
  spec: Spec,
  filter: Filter = {},
): RunnerTestFile | undefined {
  if (tree.type !== 'suite' || tree.id !== spec.taskId) return undefined;
  const file = json<RunnerTestFile>(tree);
  file.filepath = spec.moduleId;
  file.concurrencyId = 0;
  file.workerId = 0;
  file.file = file;
  link(file, file);
  const left = new Set<RunnerTask>();
  const pattern = filter.testNamePattern;
  if (pattern !== undefined && pattern !== '') {
    const emptied = new Set<RunnerTask>();
    leaveOut(file, pattern, left, emptied);
    settle(file, true, emptied);
  }
  mark(file, left);
  return file;
}

/** Whether the installed vitest has the method `--merge-reports` reports stored files with. */
export function canInject(vitest: Vitest): boolean {
  return (
    typeof (vitest as unknown as Partial<Injectable>)._reportFileTask ===
    'function'
  );
}

function tasks(suite: RunnerTestSuite): RunnerTask[] {
  return [
    suite,
    ...suite.tasks.flatMap((t) => (t.type === 'suite' ? tasks(t) : [t])),
  ];
}

/** Takes out what every task of a rebuilt tree printed. */
export function dropLogs(file: RunnerTestFile): RunnerTestFile {
  for (const t of tasks(file)) delete t.logs;
  return file;
}

/** Reports a rebuilt tree to every reporter. vitest appends each replayed log to the task again; that is undone. */
export async function injectTree(
  vitest: Vitest,
  file: RunnerTestFile,
): Promise<void> {
  if (!canInject(vitest))
    throw new Error(
      'alibi cannot report a stored file: this vitest has no _reportFileTask.',
    );
  const logs = new Map<RunnerTask, UserConsoleLog[] | undefined>(
    tasks(file).map((t) => [t, t.logs && [...t.logs]]),
  );
  await (vitest as unknown as Injectable)._reportFileTask(file);
  for (const [t, l] of logs) {
    if (l === undefined) delete t.logs;
    else t.logs = l;
  }
}

const isCached = (meta: object) =>
  (meta as Record<string, { cached?: unknown } | undefined>)[KEY]?.cached ===
  true;

export const FAILED_WORDS = 'failed (cached)';

/** `failed`: the cached tests that are failures, counted apart from `cached`. */
export function summaryLine(
  ran: number,
  cached: number,
  failed = 0,
): string | undefined {
  if (cached === 0 && failed === 0) return undefined;
  const line = `${ran} ran, ${cached} ${SUMMARY_WORDS}`;
  return failed === 0 ? line : `${line}, ${failed} ${FAILED_WORDS}`;
}

/** Counts tests that passed or failed, by their mark; a skipped test is in no count, a cached failure in `failed`. */
export function summaryCounts(modules: ReadonlyArray<TestModule>): {
  ran: number;
  cached: number;
  failed: number;
} {
  let ran = 0;
  let cached = 0;
  let failed = 0;
  for (const m of modules)
    for (const t of m.children.allTests()) {
      const state = t.result().state;
      if (state !== 'passed' && state !== 'failed') continue;
      if (!isCached(t.meta())) ran++;
      else if (state === 'failed') failed++;
      else cached++;
    }
  return { ran, cached, failed };
}

/** The tool's summary line, printed after vitest's when it is the last reporter. */
export function cachedSummary(): Reporter {
  return {
    onTestRunEnd(modules) {
      const { ran, cached, failed } = summaryCounts(modules);
      const line = summaryLine(ran, cached, failed);
      if (line !== undefined) modules[0]?.project.vitest.logger.log(line);
    },
  };
}
