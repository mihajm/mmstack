import {
  computed,
  isDevMode,
  isSignal,
  signal,
  untracked,
  type ResourceStatus,
  type Signal,
  type WritableSignal,
} from '@angular/core';
import {
  compareSiblings,
  createHlcClock,
  frontierEquals,
  OP_PROTO_VERSION,
  opSync,
  type DiffOpsOptions,
  type OpEnvelope,
  type OpSync,
  type OpSyncCheckpoint,
  type RegisterCheckpoint,
  type SyncSibling,
  type TransactionHold,
} from '@mmstack/primitives/core';
import {
  generateId,
  PROTO_VERSION,
  serializeError,
  takeTransferables,
  UNKNOWN_FRONTIER,
  type HasSchema,
  type RemoteStatus,
  type StoreFrontier,
  type SignalValueOf,
  type WorkerEnvelope,
  type WorkerPortLike,
  type WorkerSchema,
} from '@mmstack/worker/protocol';
import { microtaskOpLogDriver } from './microtask-driver';
import { runEach } from './run-each';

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
  /**
   * With `transactionHold()`, what a transaction inside the worker writes on an OWNED store is kept
   * back until the transaction ends, and no client sees a write that is aborted (forwarded to each
   * owned `opSync`). Absent: it is sent as it is made, with a warning in dev mode; `false`: the same
   * with no warning.
   */
  readonly hold?: TransactionHold | false;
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
   * generation: no frontier of the old one ever equals one of the new. While a transaction keeps a
   * write back (see `hold`) it reads unknown, which equals nothing: the store shows that write, and no
   * replica does.
   */
  readonly frontiers: WorkerHostFrontiers<keyof M['stores']>;
  /**
   * Serve an additional transport (multi-client / tests). Returns a disconnect handle, which tells
   * the client that the host hung up: its connection ends, and it connects again only when asked to
   * (`restart()`). A client that says hello on a new transport is served there from then on: its
   * older one gets no more updates, and its running tasks are aborted.
   */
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
   *
   * Throws when a store comes to hold a value that cannot be sent, once for as long as it holds
   * one; the other stores are emitted all the same. Each replica of that store then reads
   * `'error'`, still takes what other clients write, and is brought up to date once the value has
   * been replaced.
   */
  flush(): void;
  /**
   * Stop every owned opLog and disconnect every port: each client is told that the host hung up and
   * ends its connection, the host stops answering, and each running task's signal aborts (its caller
   * rejects with an `AbortError`). A client that connects afterwards is told the same.
   */
  dispose(): void;
};

const HUNG_UP =
  '[@mmstack/worker] the worker host hung up: it was disposed, or it ended this connection';

type Connection = {
  readonly port: WorkerPortLike;
  /** Counts the calls of `connect()`: a client's newest connection has the highest. */
  readonly order: number;
  clientId: string | null;
  /** Its hello named another protocol version: nothing it sends is handled. */
  refused: boolean;
  /** The host hung up: nothing is posted any more. */
  isClosed: boolean;
  // per store key, the subscribers on this connection (a replica id, or the client id)
  readonly stores: Map<string, Set<string>>;
  // the store keys whose checkpoint this connection was told it cannot have yet
  readonly owed: Set<string>;
  readonly taskRuns: Map<number, AbortController>;
  /** Ends it, and tells the client. */
  readonly disconnect: () => void;
};

type Raised = { readonly error: unknown };

/** What a published source reports beside its value. */
type SourceStatus = {
  /** Reads it, for a watch to follow. */
  readonly track: () => void;
  readonly message: () => WorkerEnvelope;
  /** Posts it when it changed; `'unsettled'`: only one that says the value is not final. */
  readonly tell: (which?: 'unsettled') => void;
};

type Subtree = {
  readonly read: () => unknown;
  readonly sync: OpSync<any>;
  readonly writable: boolean;
  readonly status?: SourceStatus;
  /** Re-read the sync core's applied frontier into the store's frontier signal (owned only). */
  readonly syncFrontier: () => void;
  /** Folds one routed write in. `raised` is what the fold threw, for the caller to pass on. */
  readonly take: (env: OpEnvelope) => Taken;
  /** Forgets what cannot be sent and is not shown any more. */
  readonly shed: () => void;
};

type Taken = {
  /** Why the store does not hold the write; absent when it does. */
  readonly refused?: string;
  readonly raised?: Raised;
};

function raiseOf(run: () => void): Raised | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    return { error };
  }
}

function toRemoteStatus(
  s: ResourceStatus,
): 'idle' | 'loading' | 'reloading' | 'resolved' | 'error' {
  return s === 'idle' || s === 'loading' || s === 'reloading' || s === 'error'
    ? s
    : 'resolved';
}

function assertCloneable(value: unknown, what: string): void {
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

// dev-only: catch a non-cloneable store value before postMessage throws a context-free DataCloneError
function devAssertCloneable(value: unknown, what: string): void {
  if (isDevMode()) assertCloneable(value, what);
}

const isCloneable = (value: unknown): boolean =>
  !raiseOf(() => structuredClone(value));

/**
 * The checkpoint without what cannot be sent and is not shown: a write that lost or was replaced,
 * and the replaced value a write keeps beside its own. No replica can ever have been told of it. A
 * write that is shown in part (the rest was written over since) stays, with the value that is
 * shown: without it an older write would come back in its place.
 */
function withoutHiddenUncloneable(
  state: OpSyncCheckpoint,
  liveAt: OpSync<any>['liveAt'],
): OpSyncCheckpoint {
  const shownAt = (path: RegisterCheckpoint['path']): unknown =>
    path.reduce<any>((at, key) => at?.[key], state.root);
  const sendable = (
    path: RegisterCheckpoint['path'],
    sibling: SyncSibling,
  ): SyncSibling[] => {
    const { prev, ...rest } = sibling;
    const kept = isCloneable(prev) ? sibling : rest;
    if (isCloneable(sibling.value)) return [kept];
    const winner = liveAt(path).reduce<SyncSibling | undefined>(
      (top, other) => (top && compareSiblings(top, other) >= 0 ? top : other),
      undefined,
    );
    const value = winner?.origin === sibling.origin ? shownAt(path) : undefined;
    // its stamps speak of the array it wrote, not of the one that is shown
    const { st: _st, ...bare } = kept;
    return value === undefined ? [] : [{ ...bare, value }];
  };
  return {
    ...state,
    registers: state.registers.map((register) => ({
      ...register,
      siblings: register.siblings.flatMap((sibling) =>
        sendable(register.path, sibling),
      ),
    })),
  };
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
  readonly hold?: TransactionHold | false;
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
  const connections = new Set<Connection>();
  let connects = 0;
  let isDisposed = false;

  const subscribed = (store: string): Connection[] =>
    [...connections].filter((conn) => conn.stores.has(store));

  const statusOf = (key: string, status: RemoteStatus): WorkerEnvelope => ({
    type: 'store:status',
    store: key,
    status,
  });

  /**
   * Posts the checkpoint of a store. When it cannot be sent, the client is told an error and the
   * connection is owed one: it is tried again with every write of that store until it can be.
   */
  const sendCheckpoint = (conn: Connection, key: string, sub: Subtree) => {
    const wasOwed = conn.owed.has(key);
    const post = (): void => {
      const checkpoint = sub.sync.snapshot();
      const what = `store '${key}' checkpoint`;
      // the client reads an error already: it hears of the next one only when that can follow
      if (conn.owed.has(key)) assertCloneable(checkpoint, what);
      else devAssertCloneable(checkpoint, what);
      // the status goes ahead too: the client must not take the value for a settled one
      const status = conn.owed.has(key)
        ? statusOf(key, 'reloading')
        : sub.status?.message();
      if (status) conn.port.postMessage(status);
      conn.port.postMessage({
        type: 'store:checkpoint',
        store: key,
        checkpoint,
        instance: hostId,
        applied: sub.sync.appliedFrontier(),
      });
      const after =
        sub.status?.message() ??
        (conn.owed.has(key) ? statusOf(key, 'resolved') : undefined);
      conn.owed.delete(key);
      if (after) conn.port.postMessage(after);
    };

    const failed = raiseOf(post);
    if (!failed) return;
    conn.owed.add(key);
    const still = raiseOf(() => {
      // while the document shows the value, only a write can mend it
      assertCloneable(sub.read(), `store '${key}'`);
      sub.shed();
      if (conn.owed.has(key)) post();
    });
    if (!still) return;
    if (!wasOwed) tellUnsendable(conn, key, still.error);
    throw still.error;
  };

  const tellUnsendable = (conn: Connection, key: string, error: unknown) =>
    conn.port.postMessage({
      type: 'store:status',
      store: key,
      status: 'error',
      error: serializeError(error),
    });

  /**
   * Posts one envelope to every subscriber, each whatever became of the others. A client that cannot
   * have it gets a checkpoint in its place, or is told why not.
   */
  const fanout = (key: string, sub: Subtree, env: OpEnvelope): void => {
    const message: WorkerEnvelope = { type: 'store:sync', store: key, env };
    const isOwn = env.origin === sub.sync.origin;
    const unsendable = isOwn
      ? raiseOf(() => devAssertCloneable(env, `store '${key}' update`))
      : undefined;
    const to = subscribed(key);
    // the envelope of a write that replaces such a value still carries it
    let raised =
      unsendable && to.length === 0
        ? raiseOf(() => assertCloneable(sub.read(), `store '${key}'`))
        : undefined;
    for (const conn of to) {
      const wasOwed = conn.owed.has(key);
      const failed =
        wasOwed || unsendable || raiseOf(() => conn.port.postMessage(message));
      if (!failed) continue;
      const still = raiseOf(() => sendCheckpoint(conn, key, sub));
      if (!still) continue;
      if (!wasOwed) raised ??= still;
      // a client's write is no gap in what the owner wrote, so it can be taken meanwhile
      else if (!isOwn) raised ??= raiseOf(() => conn.port.postMessage(message));
    }
    if (raised) throw raised.error;
  };

  /** A source that raised can come back with the value it had: no update tells of that. */
  const payOwed = (key: string): void => {
    const sub = subtrees.get(key);
    for (const conn of subscribed(key))
      if (sub && conn.owed.has(key))
        raiseOf(() => sendCheckpoint(conn, key, sub)); // it was told why not
  };

  const frontiers: Record<string, Signal<StoreFrontier>> = {};

  // Owned stores emit before any published derivation does, so a derivation that reads a store and
  // its frontier never ships a value ahead of the frontier it carries (an unstamped owner write).
  const flushOwned = (): void =>
    runEach(storeKeys.map((key) => () => subtrees.get(key)?.sync.flush()));
  // One watch for the value and the status: a status that says the value is not final goes ahead of
  // the value, and one that settles it goes after, so a client never takes an old value for settled.
  const publishedDriver = (key: string, status?: SourceStatus) => {
    const base = microtaskOpLogDriver();
    return (run: () => void) =>
      base(() =>
        runEach([
          () => status?.track(),
          () => status?.tell('unsettled'),
          () => untracked(flushOwned),
          () => {
            run();
            status?.tell();
          },
          () => payOwed(key),
        ]),
      );
  };

  const sourceStatus = (
    key: string,
    src: PublishedSource<any>,
  ): SourceStatus | undefined => {
    const { status, error } = src as {
      status?: Signal<ResourceStatus>;
      error?: Signal<unknown>;
    };
    if (!status) return undefined;
    let told: ResourceStatus | undefined;
    let toldError: unknown;
    const message = (): WorkerEnvelope => {
      const now = untracked(status);
      // it goes to one client ahead of the others: whatever follows is news to one of them
      if (now !== told) told = undefined;
      const remote = toRemoteStatus(now);
      const failure =
        remote === 'error' && error ? untracked(error) : undefined;
      return {
        ...statusOf(key, remote),
        ...(failure === undefined ? {} : { error: serializeError(failure) }),
      } as WorkerEnvelope;
    };
    return {
      track: () => {
        if (status() === 'error') error?.();
      },
      message,
      tell: (which) => {
        const now = untracked(status);
        const failure = now === 'error' && error ? untracked(error) : undefined;
        if (now === told && Object.is(failure, toldError)) return;
        const remote = toRemoteStatus(now);
        const isSettled = remote === 'resolved' || remote === 'idle';
        if (which === 'unsettled' && isSettled) return;
        told = now;
        toldError = failure;
        // one that is owed a checkpoint reads an error: it hears anything else with that checkpoint
        runEach(
          subscribed(key)
            .filter((conn) => remote === 'error' || !conn.owed.has(key))
            .map((conn) => () => conn.port.postMessage(message())),
        );
      },
    };
  };

  const observe = (
    key: string,
    src: Signal<unknown>,
    writable: boolean,
    status?: SourceStatus,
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
      driver: writable ? microtaskOpLogDriver() : publishedDriver(key, status),
      // owned stores only: a published derivation is written by the host's diff, never by an app
      emit: writable ? options.emit : undefined,
      hold: writable && options.hold,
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
    // what a transaction keeps back is shown by the store and has no stamp: nothing equals it
    if (writable)
      frontiers[key] = options.hold
        ? computed(() => (sync.holding() ? UNKNOWN_FRONTIER : frontier()))
        : frontier.asReadonly();
    sync.subscribe((env) => {
      runEach([
        () => status?.tell('unsettled'),
        () => fanout(key, subtree, env),
        // the stamped write is applied: same step as the emission, and after the posts, so that a
        // watcher that raises costs no client the write
        syncFrontier,
      ]);
    });
    const take = (env: OpEnvelope): Taken => {
      if (env.origin === sync.origin) return { refused: 'origin' };
      if (env.proto !== OP_PROTO_VERSION) return { refused: 'proto' };
      const holds = (): boolean => sync.versionOf(env.origin) >= env.version;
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
    // An owned store reloads what is left of its registers, so that it merges as its replicas will. A
    // derivation cannot be set, and has no other writer to merge with: it starts over from its value.
    const shed = (): void => {
      if (!writable) {
        sync.seed();
        return;
      }
      sync.hydrate(withoutHiddenUncloneable(sync.snapshot(), sync.liveAt));
    };
    const subtree: Subtree = {
      read: () => untracked(src),
      sync,
      writable,
      status,
      syncFrontier,
      take,
      shed,
    };
    subtrees.set(key, subtree);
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
    observe(key, src as Signal<unknown>, false, sourceStatus(key, src));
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
          if (conn.isClosed) return; // answered as the host hung up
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
          if (conn.isClosed) return;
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

  /**
   * Stops serving a connection its client left for a newer one. What was posted on it before may
   * still arrive and is handled, but nobody listens for updates there.
   */
  const retire = (conn: Connection): void => {
    connections.delete(conn);
    for (const ac of conn.taskRuns.values()) ac.abort();
    conn.taskRuns.clear();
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
        // a hello can come late, after the one its client sent on a newer connection
        for (const older of connections)
          if (older.clientId === msg.clientId && older.order < conn.order)
            retire(older);
        connections.add(conn);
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
        runEach([
          // a derivation's checkpoint never runs ahead of its frontier
          () => {
            if (!sub.writable) flushOwned();
          },
          () => sub.sync.flush(), // settle any pending owner change into the register state first
          () => {
            const wasOwed = conn.owed.has(msg.store);
            const failed = raiseOf(() => sendCheckpoint(conn, msg.store, sub));
            if (!failed) return;
            // whoever asks is answered, also when the connection had heard it before
            if (wasOwed) tellUnsendable(conn, msg.store, failed.error);
            throw failed.error;
          },
        ]);
        return;
      }
      case 'store:unsubscribe': {
        const subscribers = conn.stores.get(msg.store);
        subscribers?.delete(msg.subscriber ?? msg.clientId);
        if (subscribers?.size === 0) {
          conn.stores.delete(msg.store);
          conn.owed.delete(msg.store);
        }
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
        runEach([
          () => {
            if (raised) throw raised.error; // the port's error handling still sees it
          },
          () => {
            if (sub && refused === undefined) fanout(msg.store, sub, env);
          },
          // Same synchronous step as the store's fold, and after the posts: a watcher of the frontier
          // that raises must not cost the writer its answer.
          () => {
            if (sub?.writable) sub.syncFrontier();
          },
        ]);
        return;
      }
    }
  };

  const connect = (port: WorkerPortLike): (() => void) => {
    const disconnect = (): void => {
      if (conn.isClosed) return;
      conn.isClosed = true;
      port.onmessage = null;
      const running = [...conn.taskRuns.keys()];
      retire(conn);
      for (const runId of running)
        port.postMessage({ type: 'task:aborted', runId });
      if (!conn.refused)
        port.postMessage({
          type: 'fatal',
          error: serializeError(new Error(HUNG_UP)),
        });
    };
    const conn: Connection = {
      port,
      order: connects++,
      clientId: null,
      refused: false,
      isClosed: false,
      stores: new Map(),
      owed: new Set(),
      taskRuns: new Map(),
      disconnect,
    };
    connections.add(conn);
    port.onmessage = (ev) => {
      if (isDisposed) disconnect();
      else handle(conn, ev.data as WorkerEnvelope);
    };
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
      runEach(
        [...subtrees.values()].map(
          ({ sync }) =>
            () =>
              sync.flush(),
        ),
      );
    },
    dispose() {
      isDisposed = true;
      runEach([
        ...[...subtrees.values()].map(
          ({ sync }) =>
            () =>
              sync.destroy(),
        ),
        ...[...connections].map(({ disconnect }) => disconnect),
      ]);
    },
  };
}
