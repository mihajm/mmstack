import {
  computed,
  DestroyRef,
  inject,
  Injector,
  runInInjectionContext,
  signal,
  untracked,
  type ResourceStatus,
  type Signal,
  type WritableSignal,
} from '@angular/core';
import { createWatch } from '@angular/core/primitives/signals';
import {
  compareHlc,
  frontierEquals,
  injectTransitionScope,
  opSync,
  toStore,
  type Hlc,
  type DiffOpsOptions,
  type OpEnvelope,
  type OpLogDriver,
  type SignalStore,
  type WritableSignalStore,
} from '@mmstack/primitives/core';
import {
  deserializeError,
  generateId,
  UNKNOWN_FRONTIER,
  type IsWritableKey,
  type StoreFrontier,
  type StoreKeys,
  type StoreValueOf,
  type WorkerEnvelope,
  type WorkerSchema,
} from '@mmstack/worker/protocol';
import {
  WorkerAbortError,
  WorkerCrashedError,
  WorkerWriteRefusedError,
  type WorkerRef,
} from './connect-worker';

// An injector-free opLog driver (schedules emission off the microtask queue via `createWatch`), so
// the replica's `opSync` emits without depending on an application tick. Writes force a synchronous
// `flush()` at the call site; between writes, owner envelopes drive apply, never local emission.
const microtaskDriver = (): OpLogDriver => (run) => {
  let scheduled = false;
  const watch = createWatch(
    () => run(),
    (w) => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        w.run();
      });
    },
    false,
  );
  watch.notify();
  return { destroy: () => watch.destroy() };
};

export type WorkerStoreOptions<T> = {
  readonly injector?: Injector;
  /** Value the replica holds before the first snapshot arrives. */
  readonly defaultValue?: T;
  /** Register into the nearest transition scope while hydrating/reloading. */
  readonly register?: false | 'indicator' | 'suspend';
  /**
   * How this replica's writes are diffed into ops (forwarded to its `opSync`; see `DiffOpsOptions`).
   * Absent: whole-value adds, as before. `{ added: (path) => … }` emits chosen added containers
   * leaf-wise so concurrent first writers merge instead of one winning.
   */
  readonly emit?: DiffOpsOptions;
};

const FAILED_WRITES_KEPT = 64;

const UNANSWERED =
  'the connection dropped before the owner answered; the owner may hold the write';
const UNPOSTED = 'the connection dropped before the write was sent';
const NOT_CONNECTED = 'worker is not connected';

const destroyedError = () => new WorkerAbortError('worker store destroyed');

/**
 * Runs every step even when one raises, then raises the first. A watcher can raise as a signal is
 * set; the rest of a transition must still happen.
 */
function each(...steps: readonly (() => void)[]): void {
  let raised: { readonly error: unknown } | undefined;
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      raised ??= { error };
    }
  }
  if (raised) throw raised.error;
}

/** A write made on `store` directly that did not end as held by the owner. */
export type WorkerStoreFailedWrite = {
  /** The replica's own number for the write. */
  readonly version: number;
  /**
   * `'refused'`: the owner did not take it. `'unsent'`: the port could not carry it. Neither is on
   * the owner. `'unanswered'`: it was sent and the connection dropped before the owner answered, so
   * the owner may hold it or not.
   */
  readonly outcome: 'refused' | 'unsent' | 'unanswered';
  readonly error: unknown;
};

/** The write path — present only on OWNED (writable) subtrees; absent on published (read-only) ones. */
export type WorkerStoreWrite<T> = {
  /**
   * The writes made on `store` directly that failed, in the order they failed; the newest 64 are
   * kept. A write made through `write()` is never listed here: its promise rejects.
   */
  readonly failedWrites: Signal<readonly WorkerStoreFailedWrite[]>;
  /**
   * Route a write to the OWNER: `recipe` applies optimistically to the store, its diff ships as a
   * stamped op envelope, and the owner folds it in and answers. Edits already made on `store` in the
   * same task leave in the same envelope. Resolves when the owner answers that it holds the write
   * (at once when there was nothing to send). The owner can override with a higher-epoch correction
   * that wins the merge. To hide the value until the owner confirms it, fork the store and reveal on
   * resolve.
   *
   * Rejects without running `recipe` when the worker is disconnected or the store is read-only.
   * After that it rejects with:
   * - `WorkerWriteRefusedError` when the owner refused the write;
   * - the port's own error when the write could not be sent (a value that cannot be cloned);
   * - `WorkerCrashedError` when the connection dropped first: before the owner answered (it may hold
   *   the write), or before the write was sent (it does not);
   * - `WorkerAbortError` when the replica is destroyed.
   *
   * After a refused or unsent write the replica goes back to the owner's document. A `write()`
   * called inside `recipe` joins this one: one envelope, one promise.
   */
  write(recipe: (draft: WritableSignalStore<T>) => void): Promise<void>;
};

export type WorkerStoreRef<T, W extends boolean = true> = {
  /**
   * The live store. For an OWNED subtree it is a full {@link WritableSignalStore}: writes apply
   * optimistically and route to the owner, and other op-log readers (`meshSync`, `persist`) can
   * attach to it. For a PUBLISHED subtree it is a read-only {@link SignalStore} mirror.
   */
  readonly store: W extends true ? WritableSignalStore<T> : SignalStore<T>;
  /** The replica root value (undefined before hydration). */
  readonly value: Signal<T | undefined>;
  readonly status: Signal<ResourceStatus>;
  readonly error: Signal<unknown>;
  readonly isLoading: Signal<boolean>;
  /** The underlying worker connection's liveness. */
  readonly connected: Signal<boolean>;
  /**
   * What this replica has applied: the owner generation it hydrated from (`instance`) and the
   * highest stamp folded in from each writer within it (a `StoreFrontier`). It moves in the same
   * synchronous step as {@link value}: on hydrate, on every received envelope, and on every own write
   * the moment it is stamped (inside `write()`; a direct `store` write is stamped at the next
   * microtask). It is unknown (`instance: ''`) while the replica waits for a checkpoint: before the
   * first one, after a disconnect, after a write that was refused or could not be sent, and after an
   * arriving write it could not take or does not show, or a version gap. The checkpoint then
   * replaces it, so a stamp can also go back. Compare it
   * with the frontier a published derivation carries (`storeFrontierEquals`) to tell whether that
   * result describes the document this replica shows.
   */
  readonly applied: Signal<StoreFrontier>;
  hasValue(): boolean;
  destroy(): void;
} & (W extends true ? WorkerStoreWrite<T> : object);

/**
 * A live replica of a store subtree OWNED by the worker. It runs its own `opSync` over the worker
 * transport: it hydrates from the owner's checkpoint, then folds each owner (or peer) envelope into
 * a main-thread `store` convergently. For an owned subtree the store is WRITABLE: a write applies
 * optimistically and its stamped envelope routes to the owner (which folds it in and answers),
 * and any op-log reader — `meshSync`, `persist` — can attach to the same store, so a persisted,
 * meshed, worker-owned graph is just extra readers. Satisfies `ResourceLike`/`UseSource`, so it
 * participates in transition scopes and nests in `latest()`/`use()`.
 */
export function workerStore<M extends WorkerSchema, K extends StoreKeys<M>>(
  worker: WorkerRef<M>,
  key: K,
  opt?: WorkerStoreOptions<StoreValueOf<M, K> & object>,
): WorkerStoreRef<StoreValueOf<M, K> & object, IsWritableKey<M, K>>;
export function workerStore<T extends object>(
  worker: WorkerRef,
  key: string,
  opt?: WorkerStoreOptions<T>,
): WorkerStoreRef<T, true>;
export function workerStore(
  worker: WorkerRef,
  key: string,
  opt?: WorkerStoreOptions<any>,
): WorkerStoreRef<any, boolean> {
  const injector = opt?.injector ?? inject(Injector);
  return runInInjectionContext(injector, () => build(worker, key, opt));
}

function build<T extends object>(
  worker: WorkerRef,
  key: string,
  opt?: WorkerStoreOptions<T>,
): WorkerStoreRef<T, true> {
  const injector = inject(Injector);
  const root = signal<T | undefined>(opt?.defaultValue);
  const s = toStore(root as unknown as WritableSignal<T>, {
    injector,
  }) as unknown as WritableSignalStore<T>;
  // The replica runs its own opSync over the worker transport: local writes emit stamped envelopes
  // routed to the owner, owner envelopes fold in convergently. A driver (not the injector) so
  // emission stays synchronous under an explicit `flush()`, matching the DI-free worker model.
  // No `origin` option: the owner's door counts on the versions of one origin never repeating, so
  // every replica needs a fresh one.
  const sync = opSync(root as unknown as WritableSignal<T>, {
    writer: worker.clientId,
    driver: microtaskDriver(),
    emit: opt?.emit,
    onGap: () => rehydrate(),
  });

  const status = signal<ResourceStatus>('loading');
  const error = signal<unknown>(undefined);
  // Tracked here, not read from opSync: opSync's applied vector is monotone across resets by contract
  // (knowledge, not state), so it would keep a dead owner's origins forever. This one is scoped to the
  // owner generation the replica hydrated from, and moves in the same synchronous step as the root.
  const applied = signal<StoreFrontier>(UNKNOWN_FRONTIER, {
    equal: (a, b) =>
      a.instance === b.instance && frontierEquals(a.applied, b.applied),
  });
  const advance = (origin: string, hlc: Hlc): void => {
    const cur = untracked(applied);
    if (cur.instance === '') return; // unknown until the next checkpoint, which covers this stamp
    const at = cur.applied[origin];
    if (at && compareHlc(at, hlc) >= 0) return;
    applied.set({
      instance: cur.instance,
      applied: { ...cur.applied, [origin]: hlc },
    });
  };
  // While a checkpoint is awaited no envelope is folded (the checkpoint that follows on the same
  // FIFO port covers them) and own writes are held: posted in order once it has been handled.
  let awaitingCheckpoint = true;
  const isLoading = computed(() => {
    const st = status();
    return st === 'loading' || st === 'reloading';
  });
  let hasSnapshot = false;
  let destroyed = false;
  let lastEmitted = 0; // highest own-origin version emitted; the write() promise key
  // write() promises by version, and every own write that has no outcome yet
  const writePending = new Map<
    number,
    { resolve: () => void; reject: (e: unknown) => void }
  >();
  const unacked = new Map<number, OpEnvelope>();
  const posted = new Set<number>(); // of `unacked`, what was posted on the current connection
  let firstPostedHere: number | undefined; // first own version posted on the current connection
  let flushFailures: WorkerStoreFailedWrite[] | undefined; // set while a write() call flushes
  let joinable: Promise<void> | undefined; // set while a write() recipe runs
  let joined = false; // a write() called inside that recipe was handed its promise

  const hasValue = () => hasSnapshot;
  const failedWrites = signal<readonly WorkerStoreFailedWrite[]>([]);

  const isOwned = () => worker.manifest()?.stores.includes(key) ?? false;

  const list = (failed: readonly WorkerStoreFailedWrite[]): void => {
    if (failed.length === 0) return;
    failedWrites.update((all) =>
      [...all, ...failed].slice(-FAILED_WRITES_KEPT),
    );
  };

  /** Rejects the `write()` promise that waits on `version`; false when there is none. */
  const rejectWrite = (version: number, error: unknown): boolean => {
    const pending = writePending.get(version);
    if (!pending) return false;
    writePending.delete(version);
    pending.reject(error);
    return true;
  };

  /** Each failure goes to one place: the promise that waits on the write, or the list. */
  const tellFailed = (failed: readonly WorkerStoreFailedWrite[]): void =>
    list(failed.filter((f) => !rejectWrite(f.version, f.error)));

  /** Posts one own write. One the port cannot carry is dropped and handed back. */
  const post = (env: OpEnvelope): WorkerStoreFailedWrite | undefined => {
    try {
      worker._send({ type: 'store:sync', store: key, env });
    } catch (error) {
      unacked.delete(env.version);
      return { version: env.version, outcome: 'unsent', error };
    }
    posted.add(env.version);
    firstPostedHere ??= env.version;
    return undefined;
  };

  const canPost = (): boolean =>
    !awaitingCheckpoint && isOwned() && untracked(worker.connected);

  const shipUnsub = sync.subscribe((env) => {
    advance(env.origin, env.hlc); // own write stamped: optimistic, same step as the emission
    lastEmitted = env.version;
    unacked.set(env.version, env);
    if (!canPost()) return;
    const failed = post(env);
    if (!failed) return;
    if (flushFailures) {
      flushFailures.push(failed); // the write() call sorts it once its flush is done
      return;
    }
    each(rehydrate, () => tellFailed([failed]));
  });

  const onStoreMessage = (msg: WorkerEnvelope): void => {
    if (!('store' in msg) || msg.store !== key) return;
    switch (msg.type) {
      case 'store:checkpoint': {
        // a local write whose emission is still on the microtask ships now, so the outbox below
        // holds it: `hydrate` would flush it too, but only after the tail had been collected, and
        // the owner would then apply a write the replica no longer shows
        sync.flush();
        // rebase from the full unacked outbox, not opSync's bounded recent-local ring, so a burst
        // of writes larger than that ring is never dropped from the local rebase on re-hydrate
        const replayed = [...unacked.values()].filter(
          (e) => e.version > (msg.checkpoint.wm?.[sync.origin] ?? 0),
        );
        sync.hydrate(msg.checkpoint as Parameters<typeof sync.hydrate>[0], [
          ...unacked.values(),
        ]);
        const merged: Record<string, Hlc> = { ...msg.applied };
        // the replayed own tail is in the hydrated value; the owner applies it as it arrives
        for (const e of replayed)
          if (!merged[e.origin] || compareHlc(e.hlc, merged[e.origin]) > 0)
            merged[e.origin] = e.hlc;
        awaitingCheckpoint = false;
        hasSnapshot = true;
        // the held writes go out before any signal is set: a watcher that raises must not keep them
        const failed = canPost()
          ? [...unacked.values()]
              .filter((env) => !posted.has(env.version))
              .sort((a, b) => a.version - b.version)
              .flatMap((env) => post(env) ?? [])
          : [];
        each(
          () => applied.set({ instance: msg.instance ?? '', applied: merged }),
          () => status.set('resolved'),
          () => error.set(undefined),
          () => {
            if (failed.length > 0) rehydrate();
          },
          () => tellFailed(failed),
        );
        return;
      }
      case 'store:answer': {
        if (msg.origin !== sync.origin || !unacked.delete(msg.version)) return;
        posted.delete(msg.version);
        if (msg.refused === undefined) {
          writePending.get(msg.version)?.resolve();
          writePending.delete(msg.version);
          return;
        }
        const refused: WorkerStoreFailedWrite = {
          version: msg.version,
          outcome: 'refused',
          error: new WorkerWriteRefusedError(msg.refused),
        };
        // the document shows a write the owner will never hold
        each(rehydrate, () => tellFailed([refused]));
        return;
      }
      case 'store:sync': {
        const env = msg.env;
        // Before the first checkpoint nothing is folded: the host posts the checkpoint after any envelope
        // it sends first (one FIFO port), so the checkpoint already covers it. Folding it would show a
        // partial value on top of `defaultValue` and claim an origin's stamp without its earlier ops.
        if (awaitingCheckpoint) return;
        if (env.origin === sync.origin) {
          // relayed back. One not posted on this connection reached the owner late, from a dropped
          // one: this replica no longer shows it, and its checkpoint was cut before the owner had it
          if (firstPostedHere === undefined || env.version < firstPostedHere)
            rehydrate();
          return;
        }
        let raised: { readonly error: unknown } | undefined;
        try {
          sync.receive(env); // owner or peer envelope; a version gap triggers onGap -> rehydrate
        } catch (error) {
          raised = { error };
        }
        // the watermark tells whether the envelope was taken, also after a raise
        if (!awaitingCheckpoint) {
          if ((sync.watermark()[env.origin] ?? 0) >= env.version)
            advance(env.origin, env.hlc);
          else rehydrate();
        }
        if (raised) throw raised.error;
        return;
      }
      case 'store:status': {
        switch (msg.status) {
          case 'error':
            error.set(
              msg.error
                ? deserializeError(msg.error)
                : new Error('remote computation error'),
            );
            status.set('error');
            return;
          case 'loading':
          case 'reloading':
            error.set(undefined);
            status.set(hasSnapshot ? 'reloading' : 'loading');
            return;
          case 'idle':
          case 'resolved':
            error.set(undefined);
            if (hasSnapshot) status.set('resolved');
            return;
          default:
            return;
        }
      }
    }
  };

  const subscriber = generateId();
  const sendSubscribe = (): void =>
    worker._send({
      type: 'store:subscribe',
      store: key,
      clientId: worker.clientId,
      subscriber,
    });

  const subscribe = (): void => {
    if (hasSnapshot) status.set('reloading');
    sendSubscribe();
  };

  /** Goes back to the owner's document: nothing compares equal with this replica until it has. */
  const rehydrate = (): void => {
    if (awaitingCheckpoint) return;
    awaitingCheckpoint = true;
    sendSubscribe(); // asked for before any signal is set
    each(
      () => applied.set(UNKNOWN_FRONTIER),
      () => status.set('reloading'),
    );
  };

  const unsub = worker._subscribe(onStoreMessage);
  const offReady = worker._onReady(subscribe);
  if (untracked(worker.connected)) subscribe(); // already up (created post-handshake): _onReady won't fire
  const offDisconnect = worker._onDisconnect(() => {
    awaitingCheckpoint = true;
    for (const [version, p] of writePending) {
      unacked.delete(version);
      p.reject(
        new WorkerCrashedError(posted.has(version) ? UNANSWERED : UNPOSTED),
      );
    }
    writePending.clear();
    // a store write that was never posted stays held for the next connection
    const failed = [...posted]
      .filter((version) => unacked.delete(version))
      .sort((a, b) => a - b)
      .map((version): WorkerStoreFailedWrite => ({
        version,
        outcome: 'unanswered',
        error: new WorkerCrashedError(UNANSWERED),
      }));
    posted.clear();
    firstPostedHere = undefined;
    each(
      // the owner generation is gone: nothing this replica shows is comparable until the next checkpoint
      () => applied.set(UNKNOWN_FRONTIER),
      () => list(failed),
    );
  });

  const self: WorkerStoreRef<T> = {
    store: s,
    value: root.asReadonly(),
    status,
    error,
    isLoading,
    connected: worker.connected,
    applied: applied.asReadonly(),
    failedWrites: failedWrites.asReadonly(),
    hasValue,
    write: (recipe) => {
      if (destroyed) return Promise.reject(destroyedError());
      const base = untracked(root);
      if (base === undefined)
        return Promise.reject(
          new Error(
            '[@mmstack/worker] cannot write before the replica has hydrated',
          ),
        );
      if (!untracked(worker.connected))
        return Promise.reject(new WorkerCrashedError(NOT_CONNECTED));
      if (!isOwned())
        return Promise.reject(
          new Error(`[@mmstack/worker] store is read-only (published): ${key}`),
        );
      if (joinable) {
        recipe(s); // called inside a recipe: the outer call flushes, for both
        joined = true;
        return joinable;
      }
      let settle!: { resolve: () => void; reject: (e: unknown) => void };
      const promise = new Promise<void>((resolve, reject) => {
        settle = { resolve, reject };
      });
      joinable = promise;
      joined = false;
      try {
        recipe(s);
      } catch (thrown) {
        if (joined) settle.reject(thrown); // the promise is out: it must not stay pending
        throw thrown;
      } finally {
        joinable = undefined;
      }
      // the recipe may have destroyed the replica or dropped the connection
      if (destroyed) {
        settle.reject(destroyedError());
        return promise;
      }
      if (!untracked(worker.connected)) {
        settle.reject(new WorkerCrashedError(NOT_CONNECTED));
        return promise;
      }

      const before = lastEmitted;
      const failures: WorkerStoreFailedWrite[] = [];
      let unsent: WorkerStoreFailedWrite | undefined;
      flushFailures = failures;
      try {
        sync.flush(); // emit the routed write synchronously (driver-backed opSync)
        // the promise is for the last write this flush emitted; one before it is a store write
        unsent = failures.find((f) => f.version === lastEmitted);
      } catch (raised) {
        if (joined) settle.reject(raised);
        throw raised;
      } finally {
        flushFailures = undefined;
        each(
          () => {
            if (failures.length > 0) rehydrate();
          },
          () => list(failures.filter((f) => f !== unsent)),
        );
      }
      if (lastEmitted === before) settle.resolve(); // no-op recipe: nothing shipped
      else if (unsent) settle.reject(unsent.error);
      else writePending.set(lastEmitted, settle);
      return promise;
    },
    destroy: () => {
      destroyed = true;
      shipUnsub();
      sync.destroy();
      unsub();
      offReady();
      offDisconnect();
      for (const [, p] of writePending) p.reject(destroyedError());
      writePending.clear();
      unacked.clear();
      posted.clear();
      worker._send({
        type: 'store:unsubscribe',
        store: key,
        clientId: worker.clientId,
        subscriber,
      });
    },
  };

  inject(DestroyRef).onDestroy(() => self.destroy());

  if (opt?.register) {
    const scope = injectTransitionScope();
    scope.add(self, { suspends: opt.register === 'suspend' });
    let removed = false;
    const remove = () => {
      if (removed) return;
      removed = true;
      scope.remove(self);
    };
    inject(DestroyRef).onDestroy(remove);
    const destroy = self.destroy;
    self.destroy = () => {
      remove();
      destroy();
    };
  }

  return self;
}
