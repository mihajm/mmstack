import {
  isDevMode,
  isSignal,
  signal,
  untracked,
  type ResourceStatus,
  type Signal,
  type WritableSignal,
} from '@angular/core';
import { createWatch } from '@angular/core/primitives/signals';
import {
  createHlcClock,
  frontierEquals,
  OP_PROTO_VERSION,
  opSync,
  type DiffOpsOptions,
  type OpEnvelope,
  type OpSync,
} from '@mmstack/primitives/core';
import {
  generateId,
  PROTO_VERSION,
  serializeError,
  takeTransferables,
  type HasSchema,
  type StoreFrontier,
  type SignalValueOf,
  type WorkerEnvelope,
  type WorkerPortLike,
  type WorkerSchema,
} from '@mmstack/worker/protocol';
import { microtaskOpLogDriver } from './microtask-driver';

/** A named unit of compute a worker exposes (rung 1). `ctx.signal` aborts when the caller cancels. */
export type WorkerTaskHandler<I = any, O = any> = (
  input: I,
  ctx: { readonly signal: AbortSignal },
) => O | Promise<O>;

/** A published derivation: a plain signal, or a status-bearing one (a `latest()`) for pending propagation. */
export type PublishedSource<T> =
  | Signal<T>
  | (Signal<T | undefined> & {
      readonly status: Signal<ResourceStatus>;
      /** Read when `status` is `'error'`; the replica's `error()` then carries it. */
      readonly error?: Signal<unknown>;
    });

/** Per owned store, the frontier its state was folded to (see {@link WorkerHost.frontiers}). */
export type WorkerHostFrontiers<K extends PropertyKey = string> = {
  readonly [P in K]: Signal<StoreFrontier>;
};

/** What a published factory receives: the host's owned-store frontiers, ready to read. */
export type PublishedHost<K extends PropertyKey = string> = {
  readonly frontiers: WorkerHostFrontiers<K>;
};

/**
 * A `published` entry: a source, or a factory the host calls once at creation with
 * {@link PublishedHost} (late binding), so a derivation can read the frontier of the stores it
 * derives from and carry it in its value.
 */
export type PublishedEntry<T, K extends PropertyKey = string> =
  | PublishedSource<T>
  | ((host: PublishedHost<K>) => PublishedSource<T>);

/** The value type a `published` entry mirrors: the signal's, or the factory's returned signal's. */
export type PublishedValueOf<E> =
  E extends Signal<any>
    ? SignalValueOf<E>
    : E extends (host: never) => infer R
      ? SignalValueOf<R>
      : never;

export type CreateWorkerHostOptions = {
  /**
   * Store subtrees this worker OWNS — the single writer. Keys are the wire identifiers. Typed as
   * the plain writable-signal interface (any copy-on-write `WritableSignal<object>` qualifies, per
   * `opLog`); a concrete `store<T>` satisfies it without the mapped-store variance friction that
   * `WritableSignalStore<any>` would introduce.
   */
  readonly stores?: Record<string, WritableSignal<any>>;
  /**
   * Read-only DERIVED subtrees the worker PUBLISHES (rung 3) — a `Signal<T>` (e.g. a `computed` or
   * `projection`) or a status-bearing async derivation (a `latest()`). Main-thread `workerStore`s
   * mirror them like owned stores but cannot write; a status-bearing entry also propagates its
   * pending/error to the replica, so an in-flight worker computation shows as pending on the main
   * thread. An entry may also be a factory `({ frontiers }) => source`, called once at creation.
   */
  readonly published?: Record<string, PublishedEntry<any>>;
  /** Named tasks callable from the main thread (rung 1). */
  readonly tasks?: Record<string, WorkerTaskHandler>;
  /**
   * Transport to serve on. Defaults to the worker global scope (`self`) when running in a real
   * Worker, so `my.worker.ts` never touches `self`. Pass an explicit port for tests (a
   * `MessageChannel` port) or a SharedWorker fan-in.
   */
  readonly port?: WorkerPortLike;
  /**
   * How owner-side writes to every OWNED store are diffed into ops (forwarded to each owned
   * `opSync`; see `DiffOpsOptions`). Absent: whole-value adds, as before.
   */
  readonly emit?: DiffOpsOptions;
};

export type WorkerHost<M extends WorkerSchema = WorkerSchema> = HasSchema<M> & {
  /** This host's transport identity — the `origin` of every store batch it emits. */
  readonly hostId: string;
  /**
   * Per OWNED store, what its state has applied: this host's generation (`instance` = {@link hostId})
   * and the highest stamp folded in from each writer (a `StoreFrontier`). Updated in the same synchronous step as the
   * store's own signal when a client write folds in, and when an owner write is stamped (a direct
   * owner write is stamped at the next microtask, `flush()`, or before any published derivation
   * emits). A `computed` reading a store and its frontier therefore sees a consistent pair at every
   * emission. A published derivation can carry it (`{ ..., of: frontiers.room() }`); a replica
   * compares it with its own `applied` via `storeFrontierEquals`. A replacement host is a new
   * generation: no frontier of the old one ever equals one of the new.
   */
  readonly frontiers: WorkerHostFrontiers<keyof M['stores']>;
  /** Serve an additional transport (multi-client / tests). Returns a disconnect handle. */
  connect(port: WorkerPortLike): () => void;
  /**
   * Apply an AUTHORITATIVE owner correction to an owned store: writes made inside `fn` are stamped
   * at a bumped epoch, so they deterministically win the merge against any concurrent replica write
   * (owner authority rides the epoch fold). Readers can gate effects on owner-settled values by the
   * winning op's epoch. No-op for a read-only (published) or unknown store.
   */
  override(store: string, fn: () => void): void;
  /**
   * Synchronously emit any pending owned-store changes to subscribers NOW, instead of waiting for
   * the microtask driver. Makes the mirror deterministic (tests call it before asserting) and is
   * the honest settle point before applying a routed write (phase 4). No-op when nothing is pending.
   */
  flush(): void;
  /**
   * Stop every owned opLog and disconnect every port: the host stops answering, and each running
   * task's signal aborts (its caller rejects with an `AbortError`).
   */
  dispose(): void;
};

type Connection = {
  readonly port: WorkerPortLike;
  clientId: string | null;
  /** Its hello named another protocol version: nothing it sends is handled. */
  refused: boolean;
  // per store key, the subscribers on this connection (a replica id, or the client id)
  readonly stores: Map<string, Set<string>>;
  readonly taskRuns: Map<number, AbortController>;
};

type Subtree = {
  readonly read: () => unknown;
  readonly sync: OpSync<any>;
  readonly writable: boolean;
  /** Re-read the sync core's applied frontier into the store's frontier signal (owned only). */
  readonly syncFrontier: () => void;
  /** Folds one routed write in. `raised` is what the fold threw, for the caller to pass on. */
  readonly take: (env: OpEnvelope) => Taken;
};

type Taken = {
  /** Why the store does not hold the write; absent when it does. */
  readonly refused?: string;
  readonly raised?: { readonly error: unknown };
};

function toRemoteStatus(
  s: ResourceStatus,
): 'idle' | 'loading' | 'reloading' | 'resolved' | 'error' {
  return s === 'idle' || s === 'loading' || s === 'reloading' || s === 'error'
    ? s
    : 'resolved';
}

// dev-only: catch a non-cloneable store value before postMessage throws a context-free DataCloneError
function devAssertCloneable(value: unknown, what: string): void {
  if (!isDevMode()) return;
  try {
    structuredClone(value);
  } catch (err) {
    throw new Error(
      `[@mmstack/worker] ${what} holds a value that cannot be sent across the worker boundary. ` +
        `Synced state must be structured-clonable: functions, class instances, and opaque() values ` +
        `do not serialize. Keep it to plain JSON-like data.`,
      { cause: err },
    );
  }
}

function isWorkerGlobal(g: unknown): g is WorkerPortLike {
  const scope = (globalThis as { WorkerGlobalScope?: unknown })
    .WorkerGlobalScope;
  return (
    typeof scope === 'function' &&
    g instanceof (scope as new () => unknown) &&
    typeof (g as { postMessage?: unknown }).postMessage === 'function'
  );
}

/**
 * The worker-side runtime: owns store subtrees, hosts tasks, and mirrors owned state to every
 * connected client as op batches. Plain functions + signals — NO Angular DI (there is none in a
 * worker); each owned store is observed by a real {@link opLog} driven off the microtask queue.
 *
 * ```ts
 * // my.worker.ts
 * const todos = store<Todo[]>([], workerStoreContext());
 * createWorkerHost({ stores: { todos } });   // serves `self` by default
 * ```
 */
export function createWorkerHost<
  S extends Record<string, WritableSignal<any>> = Record<string, never>,
  P extends Record<string, PublishedEntry<any, keyof S>> = Record<
    string,
    never
  >,
  T extends Record<string, WorkerTaskHandler> = Record<string, never>,
>(options: {
  readonly stores?: S;
  // the NoInfer arm types a factory's `frontiers` from S while P is still being inferred
  readonly published?:
    | P
    | NoInfer<Record<string, PublishedEntry<any, keyof S>>>;
  readonly tasks?: T;
  readonly port?: WorkerPortLike;
  readonly emit?: DiffOpsOptions;
  // NoInfer: an expected return type (a host assigned into a typed slot) must not drive inference of
  // P through `PublishedValueOf`, which would widen an omitted `published` to `{ [x: string]: any }`
}): NoInfer<
  WorkerHost<{
    readonly stores: { [K in keyof S]: SignalValueOf<S[K]> };
    readonly published: { [K in keyof P]: PublishedValueOf<P[K]> };
    readonly tasks: T;
  }>
> {
  const hostId = generateId();
  const sources = (options.stores ?? {}) as Record<string, WritableSignal<any>>;
  const publishedEntries = (options.published ?? {}) as Record<
    string,
    PublishedEntry<any>
  >;
  const tasks = (options.tasks ?? {}) as Record<string, WorkerTaskHandler>;
  const taskNames = Object.keys(tasks);
  const storeKeys = Object.keys(sources);
  const publishedKeys = Object.keys(publishedEntries);

  const subtrees = new Map<string, Subtree>();
  const connections = new Map<Connection, () => void>();
  const publishedStatus = new Map<string, () => WorkerEnvelope>();
  const statusWatches: { destroy(): void }[] = [];

  const fanout = (store: string, message: WorkerEnvelope) => {
    for (const conn of Array.from(connections.keys()))
      if (conn.stores.has(store)) conn.port.postMessage(message);
  };

  const frontiers: Record<string, Signal<StoreFrontier>> = {};

  // Owned stores emit before any published derivation does, so a derivation that reads a store and
  // its frontier never ships a value ahead of the frontier it carries (an unstamped owner write).
  const flushOwned = (): void => {
    for (const key of storeKeys) subtrees.get(key)?.sync.flush();
  };
  const publishedDriver = () => {
    const base = microtaskOpLogDriver();
    return (run: () => void) =>
      base(() => {
        untracked(flushOwned);
        run();
      });
  };

  const observe = (
    key: string,
    src: Signal<unknown>,
    writable: boolean,
  ): void => {
    let rejected: string | undefined; // why the last routed write was rejected as malformed
    // Each subtree runs the owner's opSync (a real origin + HLC): its batches are real envelopes,
    // so the whole main<->worker sync is opSync over the MessageChannel transport, no bespoke
    // sequencer. Owner writes emit host-origin envelopes; received client writes fold in and are
    // relayed on. Emission is driven off the microtask queue (no injector inside a worker).
    const sync = opSync(src as unknown as WritableSignal<any>, {
      writer: hostId,
      origin: `${hostId}:${key}`,
      instance: hostId, // the owner generation every envelope and frontier carries
      driver: writable ? microtaskOpLogDriver() : publishedDriver(),
      // owned stores only: a published derivation is written by the host's diff, never by an app
      emit: writable ? options.emit : undefined,
      clock: createHlcClock(),
      onReject: (_env, reason) => {
        rejected = reason;
      },
    });
    const frontierOf = (): StoreFrontier => ({
      instance: hostId,
      applied: sync.appliedFrontier(),
    });
    const frontier = signal<StoreFrontier>(frontierOf(), {
      equal: (a, b) => frontierEquals(a.applied, b.applied),
    });
    const syncFrontier = (): void => frontier.set(frontierOf());
    if (writable) frontiers[key] = frontier.asReadonly();
    sync.subscribe((env) => {
      syncFrontier(); // the stamped write is applied: same step as the emission
      devAssertCloneable(env, `store '${key}' update`);
      fanout(key, { type: 'store:sync', store: key, env });
    });
    const take = (env: OpEnvelope): Taken => {
      if (env.origin === sync.origin) return { refused: 'origin' };
      if (env.proto !== OP_PROTO_VERSION) return { refused: 'proto' };
      const holds = (): boolean =>
        (sync.watermark()[env.origin] ?? 0) >= env.version;
      if (holds()) return { refused: 'order' };
      rejected = undefined;
      let raised: Taken['raised'];
      try {
        sync.receive(env);
      } catch (error) {
        raised = { error };
      }
      // a raise can come before or after the write was applied: the watermark tells which
      if (holds()) return { raised };
      return { refused: raised ? 'error' : (rejected ?? 'unknown'), raised };
    };
    subtrees.set(key, {
      read: () => untracked(src),
      sync,
      writable,
      syncFrontier,
      take,
    });
  };

  for (const key of storeKeys) observe(key, sources[key], true);

  const publishedHost: PublishedHost = { frontiers };

  for (const key of publishedKeys) {
    const entry = publishedEntries[key];
    const src: PublishedSource<any> =
      typeof entry === 'function' && !isSignal(entry)
        ? (entry as (host: PublishedHost) => PublishedSource<any>)(
            publishedHost,
          )
        : (entry as PublishedSource<any>);
    observe(key, src as Signal<unknown>, false);
    const statusSig = (src as { status?: Signal<ResourceStatus> }).status;
    const errorSig = (src as { error?: Signal<unknown> }).error;
    const statusMessage = (s: ResourceStatus): WorkerEnvelope => {
      const status = toRemoteStatus(s);
      const error =
        status === 'error' && errorSig ? untracked(errorSig) : undefined;
      return error === undefined
        ? { type: 'store:status', store: key, status }
        : {
            type: 'store:status',
            store: key,
            status,
            error: serializeError(error),
          };
    };
    if (statusSig) {
      publishedStatus.set(key, () => statusMessage(untracked(statusSig)));
      let scheduled = false;
      let last: ResourceStatus | null = null;
      const w = createWatch(
        () => {
          const s = statusSig();
          if (s === last) return;
          last = s;
          fanout(key, statusMessage(s));
        },
        (watch) => {
          if (scheduled) return;
          scheduled = true;
          queueMicrotask(() => {
            scheduled = false;
            watch.run();
          });
        },
        false,
      );
      w.notify();
      statusWatches.push(w);
    }
  }

  const runTask = (
    conn: Connection,
    runId: number,
    handler: WorkerTaskHandler,
    input: unknown,
  ): void => {
    const ac = new AbortController();
    conn.taskRuns.set(runId, ac);
    Promise.resolve()
      .then(() => handler(input, { signal: ac.signal }))
      .then(
        (value) => {
          if (ac.signal.aborted)
            conn.port.postMessage({ type: 'task:aborted', runId });
          else
            try {
              conn.port.postMessage(
                { type: 'task:ok', runId, value },
                takeTransferables(value),
              );
            } catch (err) {
              // a result the port cannot send (not cloneable) still settles the caller
              conn.port.postMessage({
                type: 'task:error',
                runId,
                error: serializeError(err),
              });
            }
        },
        (err) => {
          if (ac.signal.aborted)
            conn.port.postMessage({ type: 'task:aborted', runId });
          else
            conn.port.postMessage({
              type: 'task:error',
              runId,
              error: serializeError(err),
            });
        },
      )
      .finally(() => {
        if (conn.taskRuns.get(runId) === ac) conn.taskRuns.delete(runId);
      });
  };

  const handle = (conn: Connection, msg: WorkerEnvelope): void => {
    if (conn.refused) return;
    switch (msg.type) {
      case 'hello': {
        if (msg.proto !== PROTO_VERSION) {
          const text = `[@mmstack/worker] protocol version mismatch: the client speaks ${msg.proto}, this host speaks ${PROTO_VERSION}`;
          conn.refused = true;
          conn.port.postMessage({
            type: 'fatal',
            error: serializeError(new Error(text)),
          });
          console.error(text);
          return;
        }
        conn.clientId = msg.clientId;
        conn.port.postMessage({
          type: 'ready',
          proto: PROTO_VERSION,
          hostId,
          stores: storeKeys,
          published: publishedKeys,
          tasks: taskNames,
        });
        return;
      }
      case 'store:subscribe': {
        const sub = subtrees.get(msg.store);
        if (!sub) return;
        const subscribers = conn.stores.get(msg.store) ?? new Set<string>();
        subscribers.add(msg.subscriber ?? msg.clientId);
        conn.stores.set(msg.store, subscribers);
        if (!sub.writable) flushOwned(); // a derivation's checkpoint never runs ahead of its frontier
        sub.sync.flush(); // settle any pending owner change into the register state first
        const checkpoint = sub.sync.snapshot();
        devAssertCloneable(checkpoint, `store '${msg.store}' checkpoint`);
        conn.port.postMessage({
          type: 'store:checkpoint',
          store: msg.store,
          checkpoint,
          instance: hostId,
          applied: sub.sync.appliedFrontier(),
        });
        const currentStatus = publishedStatus.get(msg.store);
        if (currentStatus) conn.port.postMessage(currentStatus());
        return;
      }
      case 'store:unsubscribe': {
        const subscribers = conn.stores.get(msg.store);
        subscribers?.delete(msg.subscriber ?? msg.clientId);
        if (subscribers?.size === 0) conn.stores.delete(msg.store);
        return;
      }
      case 'task:run': {
        const handler = tasks[msg.task];
        if (!handler) {
          conn.port.postMessage({
            type: 'task:error',
            runId: msg.runId,
            error: serializeError(
              new Error(`[@mmstack/worker] unknown task: ${msg.task}`),
            ),
          });
          return;
        }
        runTask(conn, msg.runId, handler, msg.input);
        return;
      }
      case 'task:abort': {
        conn.taskRuns.get(msg.runId)?.abort();
        conn.taskRuns.delete(msg.runId);
        return;
      }
      case 'store:sync': {
        // a routed client write: fold it into the owner store, ANSWER it on the port it came on, then
        // RELAY it to every subscriber if the store took it. A message with no store, origin or
        // version to answer by is dropped.
        const env = msg.env as OpEnvelope | undefined;
        if (
          typeof msg.store !== 'string' ||
          typeof env?.origin !== 'string' ||
          typeof env.version !== 'number'
        )
          return;
        const sub = subtrees.get(msg.store);
        const { refused, raised }: Taken = sub?.writable
          ? sub.take(env)
          : { refused: 'store' };
        conn.port.postMessage({
          type: 'store:answer',
          store: msg.store,
          origin: env.origin,
          version: env.version,
          ...(refused === undefined ? {} : { refused }),
        });
        if (refused === undefined)
          fanout(msg.store, { type: 'store:sync', store: msg.store, env });
        // Same synchronous step as the store's fold, and after the posts: a watcher of the frontier
        // that raises must not cost the writer its answer.
        let failure = raised;
        if (sub?.writable)
          try {
            sub.syncFrontier();
          } catch (error) {
            failure ??= { error };
          }
        if (failure) throw failure.error; // the port's error handling still sees it
        return;
      }
    }
  };

  const connect = (port: WorkerPortLike): (() => void) => {
    const conn: Connection = {
      port,
      clientId: null,
      refused: false,
      stores: new Map(),
      taskRuns: new Map(),
    };
    const disconnect = (): void => {
      if (!connections.delete(conn)) return;
      port.onmessage = null;
      for (const ac of conn.taskRuns.values()) ac.abort();
      conn.taskRuns.clear();
    };
    connections.set(conn, disconnect);
    port.onmessage = (ev) => handle(conn, ev.data as WorkerEnvelope);
    return disconnect;
  };

  const defaultPort: WorkerPortLike | undefined =
    options.port ??
    (isWorkerGlobal(globalThis)
      ? (globalThis as unknown as WorkerPortLike)
      : undefined);
  if (defaultPort) connect(defaultPort);

  return {
    hostId,
    frontiers: frontiers as WorkerHostFrontiers<keyof S>,
    connect,
    override(store, fn) {
      const sub = subtrees.get(store);
      if (sub?.writable) sub.sync.override(fn);
    },
    flush() {
      for (const { sync } of subtrees.values()) sync.flush();
    },
    dispose() {
      for (const { sync } of subtrees.values()) sync.destroy();
      for (const w of statusWatches) w.destroy();
      for (const disconnect of Array.from(connections.values())) disconnect();
    },
  };
}
