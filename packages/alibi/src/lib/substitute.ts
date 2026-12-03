import { Console } from 'node:console';
import { Writable } from 'node:stream';
import { createLogger, type Logger } from 'vite';
import type { RunnerTestFile } from 'vitest';
import {
  createVitest,
  type TestModule,
  type TestSpecification,
  type Vitest,
} from 'vitest/node';
import { KEY, PROVIDED } from './decision';
import { rebuildTree, type Filter, type StoredTask } from './report';

const MAKING = Symbol.for('@mmstack/alibi.making');

type Host = Record<symbol, unknown>;

/** What a substitute instance being created belongs to, read by the tool's plugin while vitest configures it. */
export function making(): unknown {
  return (globalThis as unknown as Host)[MAKING];
}

/**
 * What of the first instance's options a full run of one file must not take:
 * what is reported and where, which files and tests are chosen, when the run
 * stops, and what watch, update and the interfaces would start.
 */
const LEFT_OUT = [
  'reporters',
  'reporter',
  'outputFile',
  'testNamePattern',
  't',
  'shard',
  'bail',
  'watch',
  'run',
  'ui',
  'open',
  'api',
  'standalone',
  'mergeReports',
  'lastFailed',
  'changed',
  'related',
  'update',
  'u',
  'clearCache',
  'listTags',
  'tagsFilter',
];

function without(o: object | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o ?? {}))
    if (!LEFT_OUT.includes(k)) out[k] = v;
  return out;
}

class Sink extends Writable {
  text = '';
  override _write(chunk: Buffer, _e: string, done: () => void) {
    this.text += chunk.toString();
    done();
  }
}

/**
 * vite's logger for the second instance, which vite also uses while it loads the config file again: what it
 * says goes to `sink`, but an error, which still reaches the user.
 */
function quiet(sink: Writable): Logger {
  const into = createLogger('info', {
    allowClearScreen: false,
    console: new Console(sink, sink),
  });
  const loud = createLogger('error', { allowClearScreen: false });
  return {
    ...into,
    error: (msg, options) => loud.error(msg, options),
    hasErrorLogged: (error) => loud.hasErrorLogged(error),
  };
}

type Reason = Parameters<Vitest['cancelCurrentRun']>[0];

type Cancels = {
  onCancel(fn: (reason: Reason) => unknown): () => void;
  isCancelling: boolean;
};

/** The first instance's run was cancelled before the full run of `moduleId` started: nothing of it ran. */
export class Cancelled extends Error {
  constructor(readonly moduleId: string) {
    super(`the run was cancelled before the full run of ${moduleId} started`);
  }
}

/** One call's view of the first instance's cancel: whether it came, and the instance to pass it on to once running. */
type Call = { cancelled: boolean; running?: Vitest };

export type Ran = {
  module: TestModule;
  unhandled: unknown[];
  /** What the second instance printed; nothing of it reaches the user. */
  printed: string;
};

/** A second `Vitest` instance with the first one's configuration and no reporter, made when first needed. */
export class Substitute {
  private made: Promise<Vitest> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly sink = new Sink();
  createMs: number | undefined;

  constructor(
    private readonly first: Vitest,
    private readonly owner: unknown,
    /** The tool's own reporters of an instance: a plugin that pushes a reporter of its own does so here too. */
    private readonly own: (v: Vitest) => ReadonlySet<object>,
    /** Options of this instance over the first one's command-line options. */
    private readonly options: Record<string, unknown> = {},
  ) {}

  private make(): Promise<Vitest> {
    const c = this.first.config;
    const options = {
      ...without(c.cliOptions),
      ...this.options,
      watch: false,
      reporters: [],
    };
    const overrides: Record<string, unknown> = {
      ...without(c.viteOverrides),
      customLogger: quiet(this.sink),
    };
    const test = c.viteOverrides.test;
    if (test !== undefined)
      overrides['test'] = { ...without(test), reporters: [] };
    const host = globalThis as unknown as Host;
    return (this.made ??= (async () => {
      const start = performance.now();
      host[MAKING] = this.owner;
      try {
        const v = await createVitest(options as never, overrides as never, {
          stdout: this.sink,
          stderr: this.sink,
        });
        const own = this.own(v);
        const host = v as unknown as { reporters: object[] };
        host.reporters = host.reporters.filter((r) => own.has(r));
        return v;
      } finally {
        delete host[MAKING];
        this.createMs = performance.now() - start;
      }
    })());
  }

  /**
   * Runs one spec file of one project, cancelled with the first instance; the exit code it sets is put back.
   * In full, or as the decision file the folder `decisions` holds for it picks. One run at a time.
   */
  run(project: string, moduleId: string, decisions = ''): Promise<Ran> {
    const first = this.first as unknown as Cancels;
    const call: Call = { cancelled: first.isCancelling };
    const off = first.onCancel((reason) => {
      call.cancelled = true;
      return call.running?.cancelCurrentRun(reason);
    });
    const next = this.queue.then(() =>
      this.runNow(project, moduleId, decisions, call),
    );
    this.queue = next.catch(() => {});
    return next.finally(off);
  }

  private async runNow(
    project: string,
    moduleId: string,
    decisions: string,
    call: Call,
  ): Promise<Ran> {
    if (call.cancelled) throw new Cancelled(moduleId);
    const v = await this.make();
    if (call.cancelled) throw new Cancelled(moduleId);
    const p = v.getProjectByName(project);
    p.provide(PROVIDED as never, decisions as never);
    const spec: TestSpecification = p.createSpecification(moduleId);
    const exitCode = process.exitCode;
    call.running = v;
    try {
      const r = await v.runTestSpecifications([spec], false);
      if (call.cancelled && !(v as unknown as Cancels).isCancelling)
        throw new Cancelled(moduleId);
      const module = spec.testModule;
      if (module === undefined) {
        // vitest from 5.1.2 reports a global setup that throws as an unhandled error, not by throwing.
        const [cause] = r.unhandledErrors;
        throw cause instanceof Error
          ? cause
          : new Error(`the full run of ${moduleId} reported no module`);
      }
      return {
        module,
        unhandled: [...r.unhandledErrors],
        printed: this.sink.text,
      };
    } finally {
      call.running = undefined;
      process.exitCode = exitCode;
    }
  }

  async close() {
    const made = this.made;
    this.made = undefined;
    const v = await made?.catch(() => undefined);
    await v?.close();
  }
}

const LINKS = new Set(['file', 'suite', 'tasks', 'context', 'promises']);

/** A task tree as plain data: no links, no recording of the tool's. */
function plain(task: Record<string, unknown>): StoredTask {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(task)) if (!LINKS.has(k)) out[k] = v;
  const meta = { ...(task['meta'] as Record<string, unknown> | undefined) };
  delete meta[KEY];
  out['meta'] = meta;
  if (Array.isArray(task['annotations']))
    out['annotations'] = (task['annotations'] as { type?: unknown }[]).filter(
      (a) => a.type !== KEY,
    );
  if (Array.isArray(task['tasks']))
    out['tasks'] = (task['tasks'] as Record<string, unknown>[]).map(plain);
  return JSON.parse(JSON.stringify(out)) as StoredTask;
}

function unmark(t: StoredTask | RunnerTestFile) {
  const node = t as unknown as {
    meta?: Record<string, unknown>;
    annotations?: { type?: unknown }[];
    tasks?: unknown[];
  };
  if (node.meta !== undefined) delete node.meta[KEY];
  if (node.annotations !== undefined)
    node.annotations = node.annotations.filter((a) => a.type !== KEY);
  for (const c of node.tasks ?? []) unmark(c as StoredTask);
}

/**
 * The second instance's task tree of a file as the first instance reports it:
 * the same ids, its logs kept, the name filter applied as a plain run applies
 * it; nothing in it is marked cached, since every test of it ran.
 */
export function transplant(
  task: RunnerTestFile,
  spec: Pick<TestSpecification, 'taskId' | 'moduleId'>,
  filter: Filter,
): RunnerTestFile | undefined {
  const file = rebuildTree(
    plain(task as unknown as Record<string, unknown>),
    spec,
    filter,
  );
  if (file !== undefined) unmark(file);
  return file;
}

/** Every test of a stored tree as not run: skipped, with no result, nothing it logged or noted. */
function notRun(node: StoredTask) {
  for (const t of node.tasks ?? []) {
    delete t['result'];
    if (t.type === 'suite') notRun(t);
    else {
      t.mode = 'skip';
      t['annotations'] = [];
      t['artifacts'] = [];
      delete t['logs'];
    }
  }
}

/**
 * A file as a plain run reports one that failed with an error of its own: the error is `message`, and none
 * of its tests ran. The tree is the first instance's, with its ids.
 */
export function failedFile(
  task: RunnerTestFile,
  spec: Pick<TestSpecification, 'taskId' | 'moduleId'>,
  message: string,
): RunnerTestFile | undefined {
  const tree = plain(task as unknown as Record<string, unknown>);
  notRun(tree);
  const result = (tree['result'] ?? {}) as Record<string, unknown>;
  tree['result'] = {
    ...result,
    state: 'fail',
    errors: [{ name: 'Error', message, stack: `Error: ${message}` }],
  };
  const file = rebuildTree(tree, spec);
  if (file !== undefined) unmark(file);
  return file;
}

/**
 * A file as a plain run reports one its cancel kept from starting: no test collected, no result. The tree is
 * the first instance's, with its ids.
 */
export function cancelledFile(
  task: RunnerTestFile,
  spec: Pick<TestSpecification, 'taskId' | 'moduleId'>,
): RunnerTestFile | undefined {
  const tree = plain(task as unknown as Record<string, unknown>);
  tree.tasks = [];
  delete tree['result'];
  tree.mode = 'queued';
  const file = rebuildTree(tree, spec);
  if (file !== undefined) unmark(file);
  return file;
}
