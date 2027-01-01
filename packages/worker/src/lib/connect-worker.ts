import {
  DestroyRef,
  inject,
  Injector,
  isDevMode,
  PLATFORM_ID,
  runInInjectionContext,
  signal,
  type Signal,
} from '@angular/core';
import {
  closePort,
  deserializeError,
  generateId,
  PROTO_VERSION,
  takeTransferables,
  type HasSchema,
  type SchemaOf,
  type TaskInput,
  type TaskOutput,
  type WorkerEnvelope,
  type WorkerPortLike,
  type WorkerSchema,
} from '@mmstack/worker/protocol';
import { runEach } from './run-each';

/** What the worker advertised in its `ready` handshake. */
export type WorkerManifest = {
  readonly hostId: string;
  readonly stores: readonly string[];
  readonly published: readonly string[];
  readonly tasks: readonly string[];
};

/** Thrown into a task/write promise when it is aborted. `name` is `'AbortError'` (DOM convention). */
export class WorkerAbortError extends Error {
  constructor(message = 'The worker task was aborted') {
    super(message);
    this.name = 'AbortError';
  }
}

/**
 * Thrown into pending tasks/writes when the worker fails to start, and into calls made while it is
 * down or on the server. `name` is `'WorkerCrashedError'`.
 */
export class WorkerCrashedError extends Error {
  constructor(message = 'The worker crashed') {
    super(message);
    this.name = 'WorkerCrashedError';
  }
}

/**
 * Thrown into a `write()` promise, and listed in a replica's `failedWrites`, when the owner refused
 * the write. `reason` says why. `name` is `'WorkerWriteRefusedError'`.
 */
export class WorkerWriteRefusedError extends Error {
  constructor(readonly reason: string) {
    super(`the owner refused the write (${reason})`);
    this.name = 'WorkerWriteRefusedError';
  }
}

export type ConnectWorkerOptions = {
  readonly injector?: Injector;
  /**
   * What happens when the worker fails to start (an `error` event before its `ready` handshake):
   * `'auto'` (default) respawns with backoff; `'manual'` surfaces the disconnect and stops. A
   * worker of another protocol version is not respawned under either: see `onError`.
   */
  readonly restart?: 'auto' | 'manual';
  /** Backoff before respawn attempt `n` (0-based). Default exponential 1s→30s. */
  readonly restartDelay?: (attempt: number) => number;
  /**
   * Receives what the worker port reports once the worker is up: an `error` event after the
   * `ready` handshake (an uncaught exception inside the worker, which keeps running) and any
   * `messageerror` (a message that could not be deserialized). The connection and every replica
   * keep their state; nothing restarts on its own (call `restart()` when the app decides the worker
   * is no longer usable). Without it, dev mode logs a warning.
   *
   * It also receives a `WorkerCrashedError` when the worker speaks another protocol version, or
   * refuses the connection, before it is up. The connection has ended by then and nothing respawns
   * on its own; `restart()` tries once more, so a handler that calls it on every error respawns
   * for as long as the mismatch lasts. Without `onError` this one is logged as an error, in
   * production too.
   *
   * A host that hangs up (its `dispose()`, or the handle its `connect()` returned) is told the same
   * way: a `WorkerCrashedError`, the connection has ended, and `restart()` connects again.
   */
  readonly onError?: (e: unknown) => void;
};

export type WorkerRef<M extends WorkerSchema = WorkerSchema> = HasSchema<M> & {
  /** True once the `ready` handshake has completed (and again after any restart). */
  readonly connected: Signal<boolean>;
  /** The worker's advertised manifest, or `null` before the first `ready`. */
  readonly manifest: Signal<WorkerManifest | null>;
  /** Run a named task exposed by the worker host; resolves with its result (typed from the schema). */
  runTask<K extends keyof M['tasks'] & string>(
    task: K,
    input: TaskInput<M, K>,
    opt?: { signal?: AbortSignal; transfer?: Transferable[] },
  ): Promise<TaskOutput<M, K>>;
  /**
   * Drops the current connection and starts a fresh worker, taking the same path as a worker that
   * fails to start. `connected()` goes `false`, every pending `runTask` rejects with
   * `WorkerCrashedError`, a pending replica `write()` rejects the same way (its message says whether
   * the write had been sent, so the old owner may hold it), and the old worker is closed
   * (`terminate()` or `close()`). A new worker is spawned at once, with no backoff delay; after its
   * `ready` handshake `connected()` is `true` again and every live replica re-subscribes and
   * re-hydrates from the new owner, whose state starts fresh. Works under `restart: 'auto'` and
   * `restart: 'manual'` alike: the option only governs automatic respawn after a startup failure,
   * while an explicit call always respawns once. A call while a respawn is already pending
   * (scheduled, or spawned but not yet `ready`) does nothing, and so does a call after `destroy()`
   * or on the server. When `spawn` throws, so does this call, and a later one tries again. Typical
   * use: an `onError` handler that decides the worker is no longer usable.
   */
  restart(): void;
  destroy(): void;

  /** @internal Post an envelope to the worker. */
  _send(msg: WorkerEnvelope, transfer?: Transferable[]): void;
  /** @internal Receive every non-task envelope (store traffic). Returns an unsubscribe. */
  _subscribe(handler: (msg: WorkerEnvelope) => void): () => void;
  /** @internal Run `fn` on every (re)connection — used to re-subscribe stores after a restart. */
  _onReady(fn: () => void): () => void;
  /** @internal Run `fn` when the connection drops (crash) — replicas reject pending writes here. */
  _onDisconnect(fn: () => void): () => void;
  /** @internal This client's identity on the transport. */
  readonly clientId: string;
};

/**
 * Connects the main thread to a worker over a {@link WorkerPortLike} the caller provides via `spawn`
 * — typically `() => new Worker(new URL('./my.worker', import.meta.url), { type: 'module' })` (the
 * URL literal must live in APP code so the bundler emits the worker chunk). Performs the hello/ready
 * handshake, exposes `connected`/`manifest`, routes named-task runs, and (via internal seams)
 * carries the store-replication traffic for {@link workerStore}. A worker that fails to start (an
 * `error` event before `ready`) is respawned with backoff when `restart: 'auto'`. Once the worker
 * is up, port errors go to `onError` and the connection keeps its state.
 */
export function connectWorker<H = WorkerSchema>(
  spawn: () => WorkerPortLike,
  opt?: ConnectWorkerOptions,
): WorkerRef<SchemaOf<H>> {
  const injector = opt?.injector ?? inject(Injector);
  return runInInjectionContext(injector, () =>
    build(spawn, opt),
  ) as unknown as WorkerRef<SchemaOf<H>>;
}

function build(
  spawn: () => WorkerPortLike,
  opt?: ConnectWorkerOptions,
): WorkerRef {
  const isServer = inject(PLATFORM_ID) === 'server';
  const clientId = generateId();
  const connected = signal(false);
  const manifest = signal<WorkerManifest | null>(null);

  const taskPending = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: unknown) => void }
  >();
  const storeHandlers = new Set<(msg: WorkerEnvelope) => void>();
  const readyHooks = new Set<() => void>();
  const disconnectHooks = new Set<() => void>();
  const restart = opt?.restart ?? 'auto';
  const onError = opt?.onError;
  const restartDelay =
    opt?.restartDelay ?? ((n: number) => Math.min(30_000, 1000 * 2 ** n));
  let attempt = 0;
  let runIdSeq = 0;
  let destroyed = false;
  let crashed = false;
  let handshaken = false; // the current port has answered `ready`
  // why the last port was refused, or hung up; kept until restart() tries again
  let refusal: WorkerCrashedError | null = null;
  // a respawn is on its way: scheduled after a startup failure, or spawned by restart() and not yet ready
  let respawnTimer: ReturnType<typeof setTimeout> | null = null;
  let restarting = false;
  let port: WorkerPortLike = null as unknown as WorkerPortLike;

  const send = (msg: WorkerEnvelope, transfer?: Transferable[]): void => {
    if (port) port.postMessage(msg, transfer);
  };

  const onMessage = (msg: WorkerEnvelope): void => {
    switch (msg.type) {
      case 'fatal': // refused in the handshake, or a host that hangs up
        refuseConnection(msg.error.message);
        return;
      case 'ready':
        if (msg.proto !== PROTO_VERSION) {
          refuseConnection(
            `[@mmstack/worker] protocol version mismatch: the worker speaks ${msg.proto}, this client speaks ${PROTO_VERSION}`,
          );
          return;
        }
        attempt = 0;
        crashed = false;
        handshaken = true;
        restarting = false;
        runEach([
          () =>
            manifest.set({
              hostId: msg.hostId,
              stores: msg.stores,
              published: msg.published,
              tasks: msg.tasks,
            }),
          () => connected.set(true),
          ...readyHooks,
        ]);
        return;
      case 'task:ok': {
        const p = taskPending.get(msg.runId);
        if (p) {
          taskPending.delete(msg.runId);
          p.resolve(msg.value);
        }
        return;
      }
      case 'task:error': {
        const p = taskPending.get(msg.runId);
        if (p) {
          taskPending.delete(msg.runId);
          p.reject(deserializeError(msg.error));
        }
        return;
      }
      case 'task:aborted': {
        // a client abort already settled and removed its entry; one still here was aborted by the host
        const p = taskPending.get(msg.runId);
        if (p) {
          taskPending.delete(msg.runId);
          p.reject(new WorkerAbortError('the worker aborted the task'));
        }
        return;
      }
      default:
        runEach([...storeHandlers].map((handler) => () => handler(msg)));
    }
  };

  const dropConnection = (): void => {
    crashed = true;
    for (const [, p] of taskPending) p.reject(new WorkerCrashedError());
    taskPending.clear();
    runEach([() => connected.set(false), ...disconnectHooks]);
  };

  const endConnection = (): void => {
    restarting = false;
    // the failed worker is finished: a `ready` it still sends must not bring the connection back
    if (port) closePort(port);
    port = null as unknown as WorkerPortLike;
    dropConnection();
  };

  /**
   * The host refused the connection or ended it: a respawn would load the same worker, or undo what
   * the host decided, so none is scheduled.
   */
  const refuseConnection = (message: string): void => {
    const error = new WorkerCrashedError(message);
    refusal = error;
    runEach([
      endConnection,
      // last: the handler may call restart()
      () => (onError ? onError(error) : console.error(error)),
    ]);
  };

  const respawnLater = (): void => {
    if (restart === 'manual') return;
    const delay = restartDelay(attempt++);
    respawnTimer = setTimeout(() => {
      respawnTimer = null;
      if (destroyed) return;
      restarting = true;
      openPort();
    }, delay);
  };

  const handleCrash = (): void => {
    if (!destroyed) runEach([endConnection, respawnLater]);
  };

  const restartNow = (): void => {
    if (destroyed || isServer || respawnTimer !== null || restarting) return;
    runEach([
      dropConnection,
      () => {
        if (destroyed) return; // by a hook, as the connection dropped
        refusal = null;
        restarting = true;
        openPort(); // closes the old worker before spawning the new one
      },
    ]);
  };

  const report = (e: unknown): void => {
    if (onError) onError(e);
    else if (isDevMode())
      console.warn(
        '[@mmstack/worker] the worker reported an error; the connection and its state are kept. Pass `onError` to connectWorker to handle it.',
        e,
      );
  };

  const openPort = (): void => {
    if (port) closePort(port);
    handshaken = false;
    port = null as unknown as WorkerPortLike;
    let current: WorkerPortLike;
    try {
      current = spawn();
    } catch (error) {
      restarting = false; // nothing is on its way: restart() can try again
      throw error;
    }
    port = current;
    current.onmessage = (ev) => {
      if (!destroyed && port === current) onMessage(ev.data as WorkerEnvelope);
    };
    // property setters, not addEventListener (perturbs node MessagePort delivery)
    const evt = current as unknown as {
      onerror?: ((e?: unknown) => void) | null;
      onmessageerror?: ((e?: unknown) => void) | null;
    };
    // before `ready` an error is a startup failure (script load, syntax, top-level throw) and takes
    // the crash path; after it the worker keeps running, and a restart would reset its owned state
    if ('onerror' in evt)
      evt.onerror = (e) => {
        if (destroyed || port !== current) return;
        if (handshaken) report(e);
        else handleCrash();
      };
    if ('onmessageerror' in evt)
      evt.onmessageerror = (e) => {
        if (!destroyed && port === current) report(e);
      };
    send({ type: 'hello', proto: PROTO_VERSION, clientId });
  };

  if (!isServer) openPort();

  inject(DestroyRef).onDestroy(() => teardown());

  const teardown = (): void => {
    if (destroyed) return;
    destroyed = true;
    for (const [, p] of taskPending)
      p.reject(new WorkerAbortError('worker connection destroyed'));
    taskPending.clear();
    runEach([
      () => connected.set(false),
      ...disconnectHooks,
      () => {
        if (port) closePort(port);
      },
    ]);
  };

  const ref: WorkerRef = {
    connected,
    manifest,
    clientId,
    runTask(
      task: string,
      input: unknown,
      o?: { signal?: AbortSignal; transfer?: Transferable[] },
    ): Promise<unknown> {
      if (isServer)
        return Promise.reject(
          new WorkerCrashedError('no worker on the server'),
        );
      if (destroyed)
        return Promise.reject(
          new WorkerAbortError('worker connection destroyed'),
        );
      if (refusal) return Promise.reject(refusal);
      if (crashed)
        return Promise.reject(
          new WorkerCrashedError(
            restart === 'manual'
              ? 'worker failed to start'
              : 'worker is restarting',
          ),
        );
      const signal = o?.signal;
      if (signal?.aborted) return Promise.reject(new WorkerAbortError());
      const runId = ++runIdSeq;
      return new Promise<unknown>((resolve, reject) => {
        const onAbort = (): void => {
          if (!taskPending.has(runId)) return;
          taskPending.delete(runId);
          send({ type: 'task:abort', runId });
          reject(new WorkerAbortError());
        };
        // a long-lived signal shared by many runs must not keep a listener per settled run
        const settled = (): void =>
          signal?.removeEventListener('abort', onAbort);
        taskPending.set(runId, {
          resolve: (v) => {
            settled();
            resolve(v);
          },
          reject: (e) => {
            settled();
            reject(e);
          },
        });
        send(
          { type: 'task:run', runId, task, input },
          o?.transfer ?? takeTransferables(input),
        );
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    restart: restartNow,
    destroy: teardown,
    _send: send,
    _subscribe(handler) {
      storeHandlers.add(handler);
      return () => storeHandlers.delete(handler);
    },
    _onReady(fn) {
      readyHooks.add(fn);
      return () => readyHooks.delete(fn);
    },
    _onDisconnect(fn) {
      disconnectHooks.add(fn);
      return () => disconnectHooks.delete(fn);
    },
  };
  return ref;
}
