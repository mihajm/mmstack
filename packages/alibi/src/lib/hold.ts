import type { Reporter, Vitest } from 'vitest/node';

/** Every event of the installed vitest's `Reporter`, and whether it is about one test module. */
export const EVENTS = {
  onInit: false,
  onBrowserInit: false,
  onTestRemoved: false,
  onWatcherStart: false,
  onWatcherRerun: false,
  onServerRestart: false,
  onProcessTimeout: false,
  onTestRunStart: false,
  onTestRunEnd: false,
  onCoverage: false,
  onUserConsoleLog: true,
  onTestModuleQueued: true,
  onTestModuleCollected: true,
  onTestModuleStart: true,
  onTestModuleEnd: true,
  onTestCaseReady: true,
  onTestCaseResult: true,
  onTestCaseAnnotate: true,
  onTestCaseArtifactRecord: true,
  onTestCaseBenchmark: true,
  onTestSuiteReady: true,
  onTestSuiteResult: true,
  onHookStart: true,
  onHookEnd: true,
} satisfies Record<keyof Reporter, boolean>;

/**
 * Events vitest sends to reporters that its `Reporter` type does not declare. `onTaskUpdate` carries the task
 * packs of every worker update and is split by test module; `onFinishedReportCoverage` passes as it comes.
 */
export const UNDECLARED = ['onTaskUpdate', 'onFinishedReportCoverage'];

const KNOWN = new Set<string>([...Object.keys(EVENTS), ...UNDECLARED]);

type Pack = readonly [id: string, ...rest: unknown[]];
const PER_MODULE = new Set(
  Object.entries(EVENTS).flatMap(([k, v]) => (v ? [k] : [])),
);

type Call = { event: string; args: unknown[] };

type Released = {
  promise: Promise<void>;
  done: (forwarded: Promise<unknown>) => void;
};

function released(): Released {
  let done: (forwarded: Promise<unknown>) => void = () => {};
  const promise = new Promise<void>((resolve, reject) => {
    done = (forwarded) => void forwarded.then(() => resolve(), reject);
  });
  return { promise, done };
}

type Entity = { id?: unknown; type?: unknown; module?: { id?: unknown } };

const idOf = (e: Entity | undefined): string | undefined => {
  const at = e?.type === 'module' ? e : e?.module;
  return typeof at?.id === 'string' ? at.id : undefined;
};

/** The function members named like reporter events, own or inherited. */
function eventNames(reporter: object): string[] {
  const out = new Set<string>();
  for (
    let at: object | null = reporter;
    at !== null && at !== Object.prototype;
    at = Object.getPrototypeOf(at)
  )
    for (const k of Object.getOwnPropertyNames(at))
      if (
        /^on[A-Z]/.test(k) &&
        typeof (reporter as Record<string, unknown>)[k] === 'function'
      )
        out.add(k);
  return [...out];
}

/**
 * Stands between vitest and every other reporter: every event passes `first`
 * before a reporter sees it. The events of a held test
 * module are kept per reporter until the module is released, then forwarded
 * in order or dropped; a reporter's own `onTestModuleEnd` of that module
 * returns only when its kept events went out.
 */
export class Hold {
  private readonly kept = new Map<string, Map<object, Call[]>>();
  private readonly releases = new Map<string, Released>();
  private readonly proxies = new WeakSet<object>();
  /** The reporters wrapped, as vitest holds them behind their proxies. */
  private readonly wrapped = new Set<object>();
  private readonly told = new Set<string>();
  /** Modules whose held report was dropped: the task packs of their first run still to come, per reporter. */
  private readonly tails = new Map<string, Set<object>>();
  /** Said when a file is first held: before that, nothing passes unheld that would be held. */
  private readonly unknown = new Set<string>();
  installed = false;

  constructor(
    private readonly vitest: Vitest,
    private readonly own: ReadonlySet<object>,
    private readonly say: (event: string) => void,
    /** Runs before any wrapped reporter sees an event: the tool takes its own data off the tasks there. */
    private readonly first: (event: string, args: unknown[]) => void = () => {},
  ) {}

  /** Wraps every reporter that is not the tool's own. */
  install() {
    const v = this.vitest as unknown as { reporters: object[] };
    v.reporters = v.reporters.map((r) =>
      this.own.has(r) || this.proxies.has(r) ? r : this.wrap(r),
    );
    this.installed = true;
  }

  hold(id: string) {
    for (const name of this.unknown)
      if (!this.told.has(name)) {
        this.told.add(name);
        this.say(name);
      }
    if (this.kept.has(id)) return;
    this.kept.set(id, new Map());
    this.releases.set(id, released());
  }

  isHeld(id: string): boolean {
    return this.kept.has(id);
  }

  /** Ends holding a module: what each reporter was kept is forwarded, or dropped; later events pass as they come. */
  release(id: string, forward: boolean): Promise<void> {
    const kept = this.kept.get(id);
    const r = this.releases.get(id);
    if (kept === undefined || r === undefined) return Promise.resolve();
    this.kept.delete(id);
    this.releases.delete(id);
    r.done(
      forward
        ? Promise.all([...kept].map(([to, calls]) => this.forward(to, calls)))
        : Promise.resolve(),
    );
    return r.promise;
  }

  /**
   * After a module's held report was dropped and another report of it went out: the task packs vitest sends
   * of the dropped run after that module's end, in the update that ended it, are dropped for every reporter.
   */
  dropTail(id: string) {
    this.tails.set(id, new Set(this.wrapped));
  }

  /** What is still held when the run ends goes out: no verdict will come for it. */
  async flush() {
    this.tails.clear();
    await Promise.all(
      [...this.kept.keys()].map((id) => this.release(id, true)),
    );
  }

  private moduleOf(event: string, args: unknown[]): string | undefined {
    const first = args[0] as Entity & { entity?: Entity; taskId?: unknown };
    if (event === 'onUserConsoleLog') {
      const task =
        typeof first?.taskId === 'string'
          ? this.vitest.state.idMap.get(first.taskId)
          : undefined;
      return task?.file?.id;
    }
    if (event === 'onHookStart' || event === 'onHookEnd')
      return idOf(first?.entity);
    return idOf(first);
  }

  private wrap(reporter: object): object {
    for (const name of eventNames(reporter))
      if (!KNOWN.has(name)) this.unknown.add(name);
    const proxy = new Proxy(reporter, {
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver) as unknown;
        if (typeof value !== 'function') return value;
        const fn = value as (...args: unknown[]) => unknown;
        if (typeof key !== 'string' || !KNOWN.has(key)) return fn.bind(target);
        if (key === 'onTestRunEnd')
          return async (...args: unknown[]) => {
            this.first(key, args);
            await this.flush();
            return fn.apply(target, args);
          };
        if (key === 'onTaskUpdate')
          return (...args: unknown[]) => {
            this.first(key, args);
            return this.update(target, fn, args);
          };
        if (!PER_MODULE.has(key))
          return (...args: unknown[]) => {
            this.first(key, args);
            return fn.apply(target, args);
          };
        return (...args: unknown[]) => {
          this.first(key, args);
          return this.call(target, key, fn, args);
        };
      },
    });
    this.proxies.add(proxy);
    this.wrapped.add(reporter);
    return proxy;
  }

  /**
   * One worker update's task packs and events, split by the test module each is about: a held module's part
   * is kept with its other events, the part a dropped run still sends after its end is dropped, the rest
   * passes in one call.
   */
  private update(
    target: object,
    fn: (...args: unknown[]) => unknown,
    args: unknown[],
  ): unknown {
    const [packs, events, ...rest] = args as [Pack[], Pack[], ...unknown[]];
    if (!Array.isArray(packs)) return fn.apply(target, args);
    const parts = new Map<string, { packs: Pack[]; events: Pack[] }>();
    const passing = { packs: [] as Pack[], events: [] as Pack[] };
    const sort = (list: Pack[] | undefined, side: 'packs' | 'events') => {
      for (const item of list ?? []) {
        const id = this.vitest.state.idMap.get(item[0])?.file?.id;
        if (id === undefined || !(this.kept.has(id) || this.tails.has(id)))
          passing[side].push(item);
        else {
          const part = parts.get(id) ?? { packs: [], events: [] };
          parts.set(id, part);
          part[side].push(item);
        }
      }
    };
    sort(packs, 'packs');
    sort(Array.isArray(events) ? events : undefined, 'events');
    if (parts.size === 0) return fn.apply(target, args);
    for (const [id, part] of parts) {
      const kept = this.kept.get(id);
      if (kept !== undefined) {
        const calls = kept.get(target) ?? [];
        kept.set(target, calls);
        calls.push({ event: 'onTaskUpdate', args: [part.packs, part.events] });
        continue;
      }
      const tail = this.tails.get(id);
      if (tail?.delete(target) === true) {
        if (tail.size === 0) this.tails.delete(id);
        continue;
      }
      passing.packs.push(...part.packs);
      passing.events.push(...part.events);
    }
    if (passing.packs.length === 0 && passing.events.length === 0) return;
    return fn.apply(target, [passing.packs, passing.events, ...rest]);
  }

  private call(
    target: object,
    event: string,
    fn: (...args: unknown[]) => unknown,
    args: unknown[],
  ): unknown {
    const id = this.moduleOf(event, args);
    const kept = id === undefined ? undefined : this.kept.get(id);
    if (id === undefined || kept === undefined) return fn.apply(target, args);
    const calls = kept.get(target) ?? [];
    kept.set(target, calls);
    calls.push({ event, args });
    return event === 'onTestModuleEnd'
      ? this.releases.get(id)?.promise
      : undefined;
  }

  private async forward(target: object, calls: Call[]) {
    for (const c of calls)
      await (target as Record<string, (...a: unknown[]) => unknown>)[c.event]?.(
        ...c.args,
      );
  }
}
