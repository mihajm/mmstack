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
  activeTransaction,
  applyOps,
  compareHlc,
  diffOps,
  frontierEquals,
  injectTransitionScope,
  onTransactionClose,
  opSync,
  toStore,
  type Hlc,
  type DiffOpsOptions,
  type OpEnvelope,
  type OpLogDriver,
  type SignalStore,
  type StoreOp,
  type Transaction,
  type WritableSignalStore,
  type TransactionHold,
} from '@mmstack/primitives/core';
import {
  deserializeError,
  generateId,
  UNKNOWN_FRONTIER,
  type IsWritableKey,
  type EnvelopeOf,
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
import { runEach } from './run-each';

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
  /**
   * With `transactionHold()`, what a transaction writes on this replica is kept back until the
   * transaction ends, and nobody else sees a write that is aborted (forwarded to `opSync`). Absent: it is
   * sent as it is made, with a warning in dev mode; `false`: the same with no warning. Every sync of a
   * store wants the same. The promise of a `write()` made inside a transaction then waits for its end:
   * see {@link WorkerStoreWrite.write}. `isHolding(store)` tells of what is kept back.
   */
  readonly hold?: TransactionHold | false;
};

const FAILED_WRITES_KEPT = 64;

const UNANSWERED =
  'the connection dropped before the owner answered; the owner may hold the write';
const UNPOSTED = 'the connection dropped before the write was sent';
const NOT_CONNECTED = 'worker is not connected';

type Deferred = {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  /** Whether a call was handed the promise. */
  isHanded: boolean;
};

function defer(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject, isHanded: false };
}

/** A `write()` that a transaction keeps back, in whole or in part. */
type HeldCall = {
  readonly own: Deferred;
  /** Whether what keeps it back has ended: what is emitted from then on may carry it. */
  readonly isOver: () => boolean;
  /** The versions that carry it and have no answer yet. */
  readonly open: Set<number>;
  /** Everything that carries it was emitted. */
  isSent: boolean;
  stop: () => void;
};

/** Runs `then` once `isTrue()` is, now or in the microtask after a signal it read changed. */
const once = (isTrue: () => boolean, then: () => void): (() => void) => {
  const watch = createWatch(
    () => {
      if (!isTrue()) return;
      watch.destroy();
      untracked(then);
    },
    (w) => queueMicrotask(() => w.run()),
    true,
  );
  watch.run();
  return () => watch.destroy();
};

const destroyedError = () => new WorkerAbortError('worker store destroyed');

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
   * kept. A write made through `write()` is never listed here: its promise rejects. One that a
   * transaction keeps back (see `hold`) has not failed, and is listed once what the transaction sent
   * has.
   */
  readonly failedWrites: Signal<readonly WorkerStoreFailedWrite[]>;
  /**
   * How many writes of this replica wait to be sent: those made while the worker is down, or while
   * the replica waits for a checkpoint. They go out, in order, once the next checkpoint has loaded,
   * and it reads 0 again; it is 0 all the time while the replica is live. It counts what will be
   * sent, not calls: edits that leave together are one. A write on `store` is counted from the next
   * microtask on.
   *
   * There is no limit on how many are held. An app that can stay down for long can disable editing
   * once this passes a number of its choice, or while it is not 0, or keep a queue of its own. After
   * `destroy()` it keeps the number of writes that were dropped unsent. What a transaction keeps back
   * (see `hold`) is not counted before the transaction has ended well, as it may never be sent:
   * `isHolding(store)` tells of it.
   */
  readonly heldWrites: Signal<number>;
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
   *
   * When `recipe` raises, the call raises the same, the edits of `recipe` are taken back and nothing
   * is sent; edits made on `store` before the call stay. A `write()` called inside `recipe` takes
   * back its own edits only, so when `recipe` catches the raise, the rest is still sent.
   *
   * With `hold`, a write made inside a transaction is sent when the transaction ends well, in one
   * envelope with the rest of it, and the promise settles as that envelope does: do not await it
   * inside the transaction before its end, it would never settle. After an abort it resolves, as
   * nothing of it is owed any more. While it is kept back a worker that goes down does not reject it:
   * it is sent to the next one. A write made outside a transaction, in something that only an open one
   * has put there, waits until nothing is kept back.
   */
  write(recipe: (draft: WritableSignalStore<T>) => void): Promise<void>;
};

export type WorkerStoreRef<T, W extends boolean = true> = {
  /**
   * The live store. For an OWNED subtree it is a full {@link WritableSignalStore}: writes apply
   * optimistically and route to the owner, and other op-log readers (`meshSync`, `persist`) can
   * attach to it. For a PUBLISHED subtree it is a read-only {@link SignalStore} mirror.
   *
   * A write made here while the worker is down is held and sent after the next checkpoint. There is
   * no limit on how many are held; `heldWrites` counts them.
   */
  readonly store: W extends true ? WritableSignalStore<T> : SignalStore<T>;
  /** The replica root value (undefined before hydration). */
  readonly value: Signal<T | undefined>;
  /**
   * `'error'` when the published source failed, when the owner holds a value that cannot be sent, or
   * when the owner's checkpoint could not be loaded; `error` says which. A replica in error keeps the
   * document it has and is live again with the next checkpoint it can load.
   */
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
   * replaces it, so a stamp can also go back. It reads unknown as well while a transaction keeps a
   * write back (see `hold`), which is shown here and has no stamp. Compare it
   * with the frontier a published derivation carries (`storeFrontierEquals`) to tell whether that
   * result describes the document this replica shows. Compare it only with a frontier that came over
   * this replica's own connection: one that was read elsewhere can for a moment be equal while this
   * replica still shows a write whose refusal is on its way.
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
    hold: opt?.hold,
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
  let running: Deferred | undefined; // the write() whose recipe runs, the innermost one
  const heldCalls = new Set<HeldCall>();
  let emitted: StoreOp[] | undefined; // set while a write() call flushes, with a hold
  // the last status the host told on this connection, for a published source
  let told: EnvelopeOf<'store:status'> | undefined;
  let isUnloadable = false; // the checkpoint that came could not be loaded; until one can

  const hasValue = () => hasSnapshot;
  const failedWrites = signal<readonly WorkerStoreFailedWrite[]>([]);
  const heldWrites = signal(0);

  /** For where the number can change: a write that is posted as it is made never comes here. */
  const countHeld = (): void => heldWrites.set(unacked.size - posted.size);

  const isOwned = () => worker.manifest()?.stores.includes(key) ?? false;

  const list = (failed: readonly WorkerStoreFailedWrite[]): void => {
    if (failed.length === 0) return;
    failedWrites.update((all) =>
      [...all, ...failed].slice(-FAILED_WRITES_KEPT),
    );
  };

  const endHeld = (call: HeldCall, settle: () => void): void => {
    if (!heldCalls.delete(call)) return;
    call.stop();
    settle();
  };

  const sendHeld = (call: HeldCall): void => {
    call.isSent = true;
    if (call.open.size === 0) endHeld(call, call.own.resolve);
  };

  /** Settles `own` as what carries it does, once `txn` has ended, or once nothing is kept back. */
  const awaitHeld = (
    own: Deferred,
    txn: Transaction | null,
    version?: number,
  ): void => {
    const call: HeldCall = {
      own,
      isOver: txn ? () => txn.closed : () => !untracked(sync.holding),
      open: new Set(version === undefined ? [] : [version]),
      isSent: false,
      stop: () => undefined,
    };
    heldCalls.add(call);
    if (!txn) {
      call.stop = once(
        () => !sync.holding() && !sync.behind(),
        () => sendHeld(call),
      );
      return;
    }
    onTransactionClose(txn, (isAborted) => {
      if (!heldCalls.has(call)) return;
      if (isAborted) return endHeld(call, own.resolve);
      call.stop = once(
        () => !sync.behind(),
        () => sendHeld(call),
      );
    });
  };

  /** Rejects each held `write()` that `version` carries; false when there is none. */
  const rejectHeld = (version: number, error: unknown): boolean => {
    const carried = [...heldCalls].filter((call) => call.open.has(version));
    for (const call of carried) endHeld(call, () => call.own.reject(error));
    return carried.length > 0;
  };

  /** Rejects the `write()` promises that wait on `version`; false when there is none. */
  const rejectWrite = (version: number, error: unknown): boolean => {
    const isHeld = rejectHeld(version, error);
    const pending = writePending.get(version);
    if (!pending) return isHeld;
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

  const shipUnsub = sync.subscribe((env, ctx) => {
    lastEmitted = env.version;
    emitted?.push(...(ctx?.raws ?? []));
    for (const call of heldCalls)
      if (!call.isSent && call.isOver()) call.open.add(env.version);
    unacked.set(env.version, env);
    const isHeld = !canPost();
    const failed = isHeld ? undefined : post(env);
    if (failed && flushFailures) flushFailures.push(failed); // sorted once the write() has flushed
    runEach([
      () => {
        if (failed && !flushFailures)
          runEach([rehydrate, () => tellFailed([failed])]);
      },
      () => {
        if (isHeld) countHeld();
      },
      // own write stamped: optimistic, same step as the emission
      () => advance(env.origin, env.hlc),
    ]);
  });

  /** Shows what the host told of the source, or that the replica is live when it told nothing. */
  const showTold = (): void => {
    let shown: ResourceStatus = 'resolved';
    let failure: unknown;
    switch (told?.status) {
      case 'error':
        shown = 'error';
        failure = told.error
          ? deserializeError(told.error)
          : new Error('remote computation error');
        break;
      case 'loading':
      case 'reloading':
        shown = hasSnapshot ? 'reloading' : 'loading';
    }
    runEach([() => error.set(failure), () => status.set(shown)]);
  };

  const onStoreMessage = (msg: WorkerEnvelope): void => {
    if (!('store' in msg) || msg.store !== key) return;
    switch (msg.type) {
      case 'store:checkpoint': {
        const before = untracked(root);
        let replayed: OpEnvelope[] = [];
        let isLoaded = false;
        let raised: { readonly error: unknown } | undefined;
        try {
          runEach([
            // a local write whose emission is still on the microtask ships now, so the outbox below
            // holds it: `hydrate` would flush it too, but only after the tail had been collected,
            // and the owner would then apply a write the replica no longer shows
            () => sync.flush(),
            () => {
              // rebase from the full unacked outbox, not opSync's bounded recent-local ring, so a
              // burst of writes larger than that ring is never dropped from the local rebase
              replayed = [...unacked.values()].filter(
                (e) => e.version > (msg.checkpoint.wm?.[sync.origin] ?? 0),
              );
              sync.hydrate(
                msg.checkpoint as Parameters<typeof sync.hydrate>[0],
                [...unacked.values()],
              );
              isLoaded = true;
            },
          ]);
        } catch (error) {
          raised = { error };
        }
        // one that was loaded is a new document, also when a watcher raised on it
        isLoaded ||= !Object.is(untracked(root), before);
        if (raised && !isLoaded) {
          const { error: failure } = raised;
          awaitingCheckpoint = true;
          isUnloadable = true;
          runEach([
            () => applied.set(UNKNOWN_FRONTIER),
            () => error.set(failure),
            () => status.set('error'),
          ]);
          return;
        }
        const merged: Record<string, Hlc> = { ...msg.applied };
        // the replayed own tail is in the hydrated value; the owner applies it as it arrives
        for (const e of replayed)
          if (!merged[e.origin] || compareHlc(e.hlc, merged[e.origin]) > 0)
            merged[e.origin] = e.hlc;
        awaitingCheckpoint = false;
        isUnloadable = false;
        hasSnapshot = true;
        // the held writes go out before any signal is set: a watcher that raises must not keep them
        const failed = canPost()
          ? [...unacked.values()]
              .filter((env) => !posted.has(env.version))
              .sort((a, b) => a.version - b.version)
              .flatMap((env) => post(env) ?? [])
          : [];
        runEach([
          () => applied.set({ instance: msg.instance ?? '', applied: merged }),
          showTold,
          countHeld,
          () => {
            if (failed.length > 0) rehydrate();
          },
          () => tellFailed(failed),
          () => {
            if (raised) throw raised.error;
          },
        ]);
        return;
      }
      case 'store:answer': {
        if (msg.origin !== sync.origin || !unacked.delete(msg.version)) return;
        posted.delete(msg.version);
        if (msg.refused === undefined) {
          writePending.get(msg.version)?.resolve();
          writePending.delete(msg.version);
          for (const call of [...heldCalls])
            if (call.open.delete(msg.version) && call.isSent) sendHeld(call);
          return;
        }
        const refused: WorkerStoreFailedWrite = {
          version: msg.version,
          outcome: 'refused',
          error: new WorkerWriteRefusedError(msg.refused),
        };
        // the document shows a write the owner will never hold
        runEach([rehydrate, () => tellFailed([refused])]);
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
          if (sync.versionOf(env.origin) >= env.version)
            advance(env.origin, env.hlc);
          else rehydrate();
        }
        if (raised) throw raised.error;
        return;
      }
      case 'store:status': {
        told = msg;
        if (isUnloadable) return;
        // a settled source says nothing of the value shown while the checkpoint is on its way
        const isSettled = msg.status === 'resolved' || msg.status === 'idle';
        if (!awaitingCheckpoint || !isSettled) showTold();
        return;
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
    sendSubscribe(); // asked for before any signal is set
    runEach([
      () => error.set(undefined),
      () => status.set(hasSnapshot ? 'reloading' : 'loading'),
    ]);
  };

  /** Goes back to the owner's document: nothing compares equal with this replica until it has. */
  const rehydrate = (): void => {
    if (awaitingCheckpoint) return;
    awaitingCheckpoint = true;
    sendSubscribe(); // asked for before any signal is set
    runEach([
      () => applied.set(UNKNOWN_FRONTIER),
      () => status.set('reloading'),
    ]);
  };

  const unsub = worker._subscribe(onStoreMessage);
  const offReady = worker._onReady(subscribe);
  if (untracked(worker.connected)) subscribe(); // already up (created post-handshake): _onReady won't fire
  const offDisconnect = worker._onDisconnect(() => {
    awaitingCheckpoint = true;
    isUnloadable = false;
    told = undefined;
    for (const [version, p] of writePending) {
      unacked.delete(version);
      const crashed = new WorkerCrashedError(
        posted.has(version) ? UNANSWERED : UNPOSTED,
      );
      p.reject(crashed);
      rejectHeld(version, crashed);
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
    runEach([
      // the owner generation is gone: nothing this replica shows is comparable until the next checkpoint
      () => applied.set(UNKNOWN_FRONTIER),
      countHeld, // a `write()` that was held is not any more
      () => tellFailed(failed),
    ]);
  });

  /** Undoes a recipe that raised: the caller hears that raise, not one of a watcher. */
  const takeBack = (to: T | undefined): void => {
    try {
      root.set(to);
    } catch {
      // the document is set by the time a watcher raises
    }
  };

  const self: WorkerStoreRef<T> = {
    store: s,
    value: root.asReadonly(),
    status,
    error,
    isLoading,
    connected: worker.connected,
    applied: opt?.hold
      ? computed(() => (sync.holding() ? UNKNOWN_FRONTIER : applied()))
      : applied.asReadonly(),
    failedWrites: failedWrites.asReadonly(),
    heldWrites: heldWrites.asReadonly(),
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
      const outer = running;
      const own = defer();
      running = own;
      try {
        recipe(s);
      } catch (thrown) {
        takeBack(base);
        if (own.isHanded) own.reject(thrown); // it is out: it must not stay pending
        throw thrown;
      } finally {
        running = outer;
      }
      if (outer) {
        // called inside a recipe: the outer call flushes, for both
        if (own.isHanded) outer.promise.then(own.resolve, own.reject);
        outer.isHanded = true;
        return outer.promise;
      }
      const { promise } = own;
      // the recipe may have destroyed the replica or dropped the connection
      if (destroyed) {
        own.reject(destroyedError());
        return promise;
      }
      if (!untracked(worker.connected)) {
        own.reject(new WorkerCrashedError(NOT_CONNECTED));
        return promise;
      }

      const before = lastEmitted;
      const stamp = sync.lastStamp();
      const failures: WorkerStoreFailedWrite[] = [];
      let unsent: WorkerStoreFailedWrite | undefined;
      const made = untracked(root);
      const active = opt?.hold ? activeTransaction() : null;
      const txn = active?.closed ? null : active;
      let isHeld = false;
      flushFailures = failures;
      emitted = opt?.hold ? [] : undefined;
      try {
        sync.flush(); // emit the routed write synchronously (driver-backed opSync)
        isHeld =
          !!emitted &&
          untracked(sync.holding) &&
          !Object.is(made, base) &&
          (!!txn || diffOps(applyOps(base, emitted), made).length > 0);
        // the promise is for the last write this flush emitted; one before it is a store write, and so
        // is each one when the transaction keeps this one back
        if (!isHeld || !txn)
          unsent = failures.find((f) => f.version === lastEmitted);
      } catch (raised) {
        if (sync.lastStamp() === stamp) takeBack(base); // not stamped: it would leave later
        if (own.isHanded) own.reject(raised);
        throw raised;
      } finally {
        flushFailures = undefined;
        emitted = undefined;
        runEach([
          () => {
            if (failures.length > 0) rehydrate();
          },
          () =>
            list(
              failures.filter(
                (f) => !rejectHeld(f.version, f.error) && f !== unsent,
              ),
            ),
        ]);
      }
      if (unsent) own.reject(unsent.error);
      else if (isHeld)
        awaitHeld(
          own,
          txn,
          txn || lastEmitted === before ? undefined : lastEmitted,
        );
      else if (lastEmitted === before) own.resolve(); // no-op recipe: nothing shipped
      else writePending.set(lastEmitted, own);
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
      for (const call of [...heldCalls])
        endHeld(call, () => call.own.reject(destroyedError()));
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
