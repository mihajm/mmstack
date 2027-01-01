import { computed, signal, type Signal } from '@angular/core';
import { createWatch } from '@angular/core/primitives/signals';
import {
  checkEnvelope,
  type OpPolicy,
  type PresenceState,
  type PrincipalCtx,
} from '@mmstack/mesh-protocol';
import {
  createStoreContext,
  isStoreReservedKey,
  OP_PROTO_VERSION,
  opSync,
  store,
  syncedFork,
  validateEnvelope,
  type ForkStoreOptions,
  type DiffOpsOptions,
  type MergePolicyEntry,
  type OpLogDriver,
  type OpSync,
  type StoreOp,
  type SyncedFork,
  type toStoreOptions,
  type WritableSignalStore,
  type OpEnvelope,
  type TransactionHold,
} from '@mmstack/primitives/core';
import {
  deliverGuarded,
  guarded,
  markRaise,
  reportThrown,
  runEvery,
  type SeatSync,
} from './mesh-sync';
import {
  meshSession,
  type CompactionState,
  type MeshConflict,
  type MeshDirect,
  type MeshSession,
  type MeshStatus,
  type UnstoredWrite,
} from './session';
import {
  bootHold,
  holdsNothingOutstanding,
  judgeIncompatible,
  bootPolicy,
  mintHeld,
  restoreEngine,
  sessionBoot,
  sessionView,
  type BootOpen,
  type BootRead,
  type SessionBoot,
  type SessionView,
} from './session-boot';
import { floorAt } from './session-journal';
import type { MeshTransportFactory } from './transport';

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

/** A sequenced batch of another writer's ops, delivered in relay order. */
export type SeatChange = {
  readonly kind: 'change';
  /** The relay's total-order stamp. Strictly increasing across `change` events between resyncs. */
  readonly seq: number;
  readonly writer: string;
  readonly ops: readonly StoreOp[];
};

/**
 * Seq continuity broke: the seat re-established state from a room snapshot (a reconnect past
 * the relay's retention, or a relay restart) without seeing the individual changes in
 * between. Anything accumulated from prior `change` events — narration buffers, cached
 * prompt prefixes — no longer extends the stream and must be rebuilt from current state.
 */
export type SeatResync = {
  readonly kind: 'resync';
  /** The seq the re-established state corresponds to. */
  readonly seq: number;
};

export type SeatEvent = SeatChange | SeatResync;

/** A base state provably derivable from the room's history alone — safe to cache. */
export type StableSnapshot<T> = {
  /** The relay seq this state is the fold of. */
  readonly seq: number;
  readonly doc: T;
};

export type AgentSeatOptions = {
  readonly room: string;
  /** Opaque principal pseudonym — provided, never minted. One identity per seat. */
  readonly writer: string;
  /**
   * A string that every origin this seat mints starts with. A host that gives each writer a prefix
   * of its own can tell at the hello whose an origin is, with nothing stored: its relay's `canJoin`
   * compares the origin's start with the writer it authenticated.
   */
  readonly originPrefix?: string;
  readonly transport: MeshTransportFactory;
  /** Per-path merge policies for rebase/convergence (`lww` default). */
  readonly policies?: readonly MergePolicyEntry[];
  /**
   * How the seat's writes are diffed into ops (forwarded to its `opSync`; see `DiffOpsOptions`).
   * Absent: whole-value adds, as before. A per-path `added` predicate keeps chosen collections
   * leafy while each entry stays one atomic `set` (the whole-entry law the relay holds agents to). A
   * predicate that throws keeps its edit from being taken up. While it throws every time, the seat
   * cannot take in the room either: it reports each try and reconnects, more slowly each time, until
   * the predicate answers.
   */
  readonly emit?: DiffOpsOptions;
  /**
   * With `transactionHold()`, what a transaction writes on the seat's store is kept back until the
   * transaction ends, and nobody else sees a write that is aborted (forwarded to `opSync`). Absent: it is
   * sent as it is made, with a warning in dev mode; `false`: the same with no warning. Every sync of a
   * store wants the same. `acked()` and `whenAcked()` wait for what is kept back; `isHolding(seat.doc)`
   * tells it from what is on its way. What a transaction wrote before the seat had started is not kept
   * back: it goes out as a plain edit, and an abort sends the undo.
   */
  readonly hold?: TransactionHold | false;
  /**
   * Emit-side validation, symmetric with the relay's — an optimization, not the
   * enforcement (the relay validates every envelope regardless). A violating write is
   * never sent and ejects the seat exactly as the relay would have; the refused value
   * stays visible in the local replica for post-mortem, and `stableSnapshot` is `null`. A rule
   * answers and does not write the document (see `OpPolicy`).
   */
  readonly policy?: OpPolicy;
  /** kind/claims of this principal (e.g. `{ kind: 'agent' }`), for policy evaluation. */
  readonly ctx?: Omit<PrincipalCtx, 'writer'>;
  readonly policyVersion?: number;
  readonly schemaVersion?: number;
  /** Exponential backoff cap for reconnects (default 15s; base 500ms + jitter). */
  readonly reconnect?: { readonly maxDelayMs?: number };
  /**
   * How long a hello may go unanswered before the connection is closed and opened again:
   * `timeoutMs` (default 15 000), doubled for every hello in a row that went unanswered, up to
   * `maxTimeoutMs` (default 120 000). An answered hello starts the count again. A relay that never
   * answers a hello within `maxTimeoutMs` leaves the seat resetting the connection at that pace for
   * as long as it lasts: nothing is lost, and nothing gets through.
   */
  readonly handshake?: {
    readonly timeoutMs?: number;
    readonly maxTimeoutMs?: number;
  };
  /**
   * Store context for the replica (from `createStoreContext()`). Defaults to a fresh one;
   * pass your own to share proxy caches across several seats in one process.
   */
  readonly context?: toStoreOptions;
  /**
   * Called once when the seat ends by itself (`ejected`, with the reason, an outdated data shape
   * included; `'boot'` when the seat could not start, because code the start asked raised, and the
   * raise was reported) and when a `clearOutbox()` ends it (`'cleared'`); never for `close()`. It is called
   * last: the seat has ended and every clear it owed has settled, so inside it `status()`,
   * `peers()`, `acked()` and `whenAcked()` answer as they do after it (`'ejected'`, or `'closed'`
   * after a clear). A callback that throws is reported and changes nothing.
   */
  readonly onEject?: (reason: string) => void;
};

export type AgentSeat<T extends object> = {
  /** The live converging replica. Reads exactly like a local signal store. */
  readonly doc: WritableSignalStore<T & Record<string, any>>;
  status(): MeshStatus;
  peers(): readonly PresenceState[];
  /** The current document value — plain JSON-serializable data, for context assembly. */
  snapshot(): T;
  /**
   * The current document, stamped with the relay seq it is provably the pure fold of, or null
   * when that cannot be guaranteed: before the first welcome, while one of the seat's own writes
   * is still unacknowledged or kept back by `hold`, from a refused write until the snapshot that
   * replaces it lands, and while the document shows a change that is not sent (`isSettled(seat.doc)`
   * reads `false`).
   * It stays null for good once the seat ended with writes outstanding, after an emit-side policy
   * reject, and after `close()`.
   */
  stableSnapshot(): StableSnapshot<T> | null;
  /** Run local writes and emit them to the room as one envelope, like any peer's edit. */
  write(fn: () => void): void;
  /**
   * The seat's writes that will never be admitted as they stand (a replay a compaction cut could not
   * carry, or a relay refusal), each with `discard()` and `reauthor()`.
   */
  conflicts(): readonly MeshConflict[];
  /**
   * The seat's writes that are not in the room and never will be, in the order they were made:
   * refused by the relay or discarded with a room generation. One reason says less: `'expired'` is a
   * write of a seat that was away for more cuts than the room keeps an origin for; it is not sent
   * again, and the room may or may not have it. Each entry holds the write, its reason and
   * `dismiss()`, which removes it.
   */
  readonly unstored: Signal<readonly UnstoredWrite[]>;
  /** The room's compaction state as the relay last announced it; undefined before any notice. */
  readonly compaction: Signal<CompactionState | undefined>;
  /**
   * The seat pressed (`true`) or released Compact: it declares itself ready for a consensus cut
   * whenever it is connected and nothing it sent is outstanding, re-declaring on every change. What a
   * transaction keeps back does not count: it is stamped at the end, in the generation of then. A
   * reconnect or a new generation releases it.
   */
  declareReady(pressed: boolean): void;
  /** Path-addressed write (`'a.b.c'` or segments), emitted immediately. */
  setAtPath(path: string | readonly (string | number)[], value: unknown): void;
  /**
   * The room's sequenced history as it arrives: `change` events carry another writer's ops
   * in strictly increasing seq order, so a listener may append them (narration, prompt
   * suffixes) without any diffing. A `resync` event voids that guarantee — everything
   * accumulated so far must be rebuilt from current state (take a fresh `stableSnapshot`).
   * Own writes never echo here.
   */
  changes(cb: (event: SeatEvent) => void): () => void;
  /**
   * An isolated branch for a reviewable proposal. The fork observes the room as it is now;
   * `commit()` emits its diff citing only those observed writes, so a room edit that lands
   * while the fork is open survives as a concurrent value for the merge policy to resolve
   * instead of being overwritten. `rebase()` re-observes the room and ends the edits the room
   * already shows; `discard()` drops the staged edits and also re-observes the room, and so does
   * a commit, so a later commit on the same fork cites the room as it is then. A commit that
   * throws before it was stamped keeps the staged edits. See `SyncedFork` in
   * `@mmstack/primitives`.
   */
  fork(
    opt?: ForkStoreOptions<T & Record<string, any>>,
  ): SyncedFork<T & Record<string, any>>;
  /**
   * Everything written through this seat is the room's: nothing is pending and no conflict is
   * held. It counts a write made in the same turn as the call. `false` until the seat has started
   * (a moment after it is created),
   * while a write waits for the room, while a conflict is held (until it is discarded or written
   * again), while the document shows a change that is not sent, as a call that threw could not take
   * it back (`isSettled(seat.doc)` reads `false` then), while a transaction keeps a write back (see
   * `hold`; after an abort it reads as if the write had not been made), and for good once a write can no longer land:
   * a write after an eject, or a write the emit-side policy rejected. After an eject it is `true` exactly when nothing was
   * outstanding at the ejection and nothing was written since. A close freezes it: it keeps the
   * answer it had at the close, and a write after the close does not change it. After a storage
   * failure or `clearOutbox()` it is `false`. A write the relay refused is listed in `unstored`,
   * not here.
   */
  acked(): boolean;
  /**
   * Resolves once nothing written through this seat is outstanding (immediately if it already is;
   * before the seat has started it waits for the start). Rejects with the terminal reason if the
   * seat ends while writes are outstanding or a write can no longer land, and with `'cleared'`
   * after `clearOutbox()`. While a conflict is held it rejects at once with `conflict: <cause>`; a
   * terminal reason wins. A write the relay refused rejects the calls pending when it is answered
   * with `refused: <reason>` (`refused: expired` is no answer of the relay: the room may or may not
   * have that write). The barrier to await before handing a result to something that must contain
   * every edit.
   *
   * What a transaction keeps back (see `hold`) is waited for too: until the transaction has ended and
   * what it sent is acknowledged; an abort leaves nothing to wait for. So code inside a transaction
   * must not await this before the transaction ends: it would wait for itself.
   */
  whenAcked(): Promise<void>;
  /**
   * Discard every write not yet in the room, every conflict and every `unstored` entry, and end the
   * seat: nothing more is sent, the status reads `'closed'`, and `whenAcked()` rejects with
   * `'cleared'`. Called before the seat has started, it clears once it has; when the start fails it
   * rejects with that reason, then and on every later call. After `close()` it rejects with
   * `'closed'`. After an eject or an outdated ending the seat's journal is already closed, as at
   * every ending, and a seat keeps nothing on storage: the call marks the seat cleared (`acked()`
   * reads `false`, `whenAcked()` rejects with `'cleared'`) and resolves at once.
   */
  clearOutbox(): Promise<void>;
  /** Publish this seat's ephemeral presence payload (e.g. `{ name, kind: 'agent' }`). */
  setPresence(data: unknown): void;
  /**
   * Send an ephemeral payload to one member, by origin. The relay routes it to that member only
   * and never persists it; with no connection, or `to` not in the room, it is lost.
   */
  send(to: string, data: unknown): void;
  /**
   * Listen for `direct` frames addressed to this seat; returns the unsubscribe. A frame that
   * arrives with no listener is lost.
   */
  direct(cb: (msg: MeshDirect) => void): () => void;
  /** Authority surface over this seat's op-sync; see {@link SeatSync}. */
  readonly sync: SeatSync<T>;
  /**
   * Leave the room and destroy the seat's op engine. The handle is frozen from then on: `doc`
   * still reads and writes locally, but nothing is sent, `acked()` and `whenAcked()` keep the
   * answer they had at close, and `stableSnapshot()` is null. Closed before the seat has started,
   * they answer once its journal has been read: with nothing written, `acked()` reads `true` and
   * `whenAcked()` resolves; until then `acked()` is `false` and `whenAcked()` waits.
   * A write made in the same tick is never sent: to send it first, use `closeWhenAcked()`.
   * A close can throw, and has closed the seat all the same: every step of it runs, then the first
   * error of application code asked on the way (`emit.added`, a merge function) reaches the caller.
   * When a write could not be taken up for it, `acked()` reads `false` and `whenAcked()` rejects, for
   * good. A second call does nothing, and so does one made while the first runs. Do not call it from
   * `emit.added` or a merge function: the op engine refuses to be destroyed there, so the call
   * throws and the engine is left running over the replica. Call `close()` again once that code has
   * returned: it ends the engine.
   */
  close(): void;
  /**
   * Close once `whenAcked()`, called now, settles: every write made so far is in the room, or one
   * of them can no longer land. The seat stays in the room until then. The promise settles as that
   * `whenAcked()` does, after the close: resolved when everything was acknowledged, rejected with
   * its reason otherwise; when the close itself throws (see `close()`), it rejects with that error,
   * and the seat is closed all the same. Nothing times out: against a relay that never answers, or while a
   * transaction keeps a write back (see `hold`), call
   * `close()` when you have waited long enough, and the promise rejects with `'closed'`.
   * When a write made before the call cannot be taken up because `emit.added` or a merge function
   * throws, the call itself throws and nothing is closed: call it again.
   */
  closeWhenAcked(): Promise<void>;
};

/**
 * A headless mesh peer: the same replica and wire contract `meshSync` implements in the
 * browser, without Angular's injector or any browser API — for agents, server-side bridges,
 * and device writers joining a room as first-class, attributed participants. Each call is
 * one identity with its own replica; run several seats in one process for several
 * collaborators. Governance is the room's: the relay's policy applies to a seat exactly as
 * to any human peer.
 */
export function agentSeat<T extends object>(
  initial: T,
  opt: AgentSeatOptions,
): AgentSeat<T> {
  const context = opt.context ?? createStoreContext();
  const root = store(initial as T & Record<string, any>, context);
  const doc = root as unknown as WritableSignalStore<T & Record<string, any>>;
  const read = root as unknown as () => T;
  const policyVersion = opt.policyVersion ?? 0;

  const listeners = new Set<(event: SeatEvent) => void>();
  const directListeners = new Set<(msg: MeshDirect) => void>();
  const emit = (event: SeatEvent): void => {
    for (const cb of [...listeners]) guarded(() => cb(event));
  };
  const compaction = signal<CompactionState | undefined>(undefined);
  // what the session shows, read at each of its changes; undefined until it exists
  const view = signal<SessionView | undefined>(undefined);
  const unstored = computed(() => view()?.unstored ?? []);
  const hold = bootHold(read, opt.emit);
  let markBooted!: () => void;
  const booted = new Promise<void>((resolve) => (markBooted = resolve));
  let welcomed = false;
  // permanent states only: each makes the doc hold writes the room will never sequence
  let lostWrites = false;
  // why, when what was written could not be taken up: `whenAcked()` rejects with it for good
  let untakenFor: string | undefined;
  let rejectedFor: string | undefined;
  let closed = false;
  // the answer at close: from the session's view, or, closed before the start, from the read
  let frozenAcked: boolean | undefined;
  let closeCalled = false;
  // the steps of the close run
  let closing = false;
  // the view keeps what it showed at close
  let frozen = false;
  let bootFailure: string | undefined;
  let pendingPresence: { data: unknown } | undefined;
  type Owed = { resolve: () => void; reject: (e: Error) => void };
  let clearAtBoot: Owed[] = [];
  let liveClears: Owed[] = [];
  let clearing = false;
  // a clear after an ending resolved: what the seat wrote is discarded
  let wiped = false;
  // the session's ending, once the seat has one: the first ending stands
  let ended: { status: 'closed' | 'ejected'; reason?: string } | null = null;
  let boot: SessionBoot | undefined;
  // the start took writes out of the hold and the session has not recorded them yet
  let heldTaken = false;

  let sync: OpSync<T> | undefined;
  let session: MeshSession | undefined;

  const refresh = (): void => {
    if (frozen || frozenAcked !== undefined || !session) return;
    view.set(sessionView(session, view()));
  };

  // The one way the seat's session ends, called first in the session's ending: marked ended, the
  // journal closed, the clears owed settled, and only then the application told.
  const end = (status: 'closed' | 'ejected', reason?: string): void => {
    if (ended) return;
    ended = { status, reason };
    if (session?.hasUnacked()) lostWrites = true; // no echo can arrive for them now
    boot?.end();
    const cleared = status === 'closed' && reason === 'cleared';
    // asked before the start, and the seat ended before it got to them
    for (const c of clearAtBoot.splice(0))
      c.reject(new Error(reason ?? 'closed'));
    for (const c of liveClears.splice(0))
      if (cleared) c.resolve();
      else c.reject(new Error(reason ?? 'closed'));
    if (status === 'ejected' || cleared)
      guarded(() => opt.onEject?.(reason ?? status));
  };

  const beginClear = (asked: Owed[]): void => {
    liveClears.push(...asked);
    if (clearing) return;
    clearing = true;
    void (session as MeshSession).clear().catch(() => undefined);
  };

  let isBooting = true;
  const policy = bootPolicy(opt.policy, () => isBooting, reportThrown);

  // a write the seat holds is sent only if this build can get it admitted (a memory journal
  // restores nothing, so this judges nothing; it keeps the boot the same as `meshSync`'s)
  const sendable = (env: OpEnvelope): boolean =>
    validateEnvelope(env) === null &&
    env.proto === OP_PROTO_VERSION &&
    env.writer === opt.writer &&
    env.policyVersion === policyVersion &&
    checkEnvelope(policy, env, { ...opt.ctx, writer: opt.writer }, opt.room, {
      seq: 0,
      empty: !!env.seed,
    }) === null;

  // what was written and not taken up is outstanding for good, under the first ending's reason
  const untaken = (): void => {
    lostWrites = true;
    untakenFor ??= ended?.reason ?? ended?.status ?? 'closed';
  };

  // what a start that goes no further has built
  const takeDown = (s: MeshSession | undefined): void =>
    runEvery(
      () => s?.close(),
      () => sync?.destroy(),
    );

  // A raise of the start ends the seat, unless it has ended already: then that ending stands. The
  // session is let go first, as it never heard of the raise and could answer that all is the room's.
  const startFailed = (error: unknown, answerClosed: () => void): void => {
    const s = session;
    const first = !ended && !closed;
    if (first) {
      session = undefined;
      bootFailure = 'boot';
      closed = true;
      lostWrites = true;
    } else if (heldTaken) untaken();
    answerClosed();
    guarded(() =>
      runEvery(
        () => {
          if (first) end('ejected', 'boot');
        },
        () => reportThrown(error),
        () => takeDown(s),
      ),
    );
  };

  const start = async (): Promise<void> => {
    const b = sessionBoot(undefined, {}, opt.originPrefix);
    boot = b;
    let read: BootRead | undefined;
    let opened: BootOpen;
    // ended before the start is done: with no session to ask, answered from the read
    const answerClosed = (): void => {
      if (!session)
        frozenAcked ??=
          !lostWrites &&
          read?.stored != null &&
          holdsNothingOutstanding(read.stored);
      markBooted();
    };
    try {
      read = await b.loaded;
      if (closed) return answerClosed();
      opened = b.open();
      await opened.born;
    } catch (e: unknown) {
      if (closed) return answerClosed();
      const why = e instanceof Error ? e.message : '';
      bootFailure = why === 'moved' || why === 'exhausted' ? why : 'storage';
      closed = true;
      b.end();
      hold.drop();
      for (const a of clearAtBoot.splice(0)) a.reject(new Error(bootFailure));
      markBooted();
      const reason = bootFailure;
      guarded(() => opt.onEject?.(reason));
      return;
    }
    if (closed) {
      frozenAcked =
        !lostWrites && holdsNothingOutstanding(opened.journal.state());
      b.end();
      markBooted();
      return;
    }
    try {
      begin(opened, answerClosed);
    } catch (e: unknown) {
      startFailed(e, answerClosed);
    }
  };

  // It asks the application's code at several steps, and that code can close the seat: after each the
  // start goes no further, and takes down what it built.
  const begin = (opened: BootOpen, answerClosed: () => void): void => {
    const journal = opened.journal;
    heldTaken = true; // until it is known what the hold held, it counts as written
    const held = hold.take();
    heldTaken = held.length > 0;
    const stopped = (): void => {
      if (heldTaken) untaken(); // the session recorded none of them
      answerClosed();
      takeDown(session);
    };
    if (closed) return stopped();
    const engine = opSync(root as never, {
      writer: opt.writer,
      origin: opened.origin,
      policies: opt.policies,
      policyVersion,
      driver: microtaskDriver(),
      emit: opt.emit,
      hold: opt.hold,
      emissionFloor: (path) => floorAt(journal.state(), path),
      onReject: (_env, reason) => {
        console.warn(
          `[@mmstack/mesh] agent seat dropped a malformed envelope (${reason})`,
        );
      },
    }) as OpSync<T>;
    sync = engine;
    if (closed) return stopped();
    judgeIncompatible(journal, sendable);
    const observed = restoreEngine(engine, journal);
    const s = meshSession({
      room: opt.room,
      writer: opt.writer,
      passing: true,
      transport: opt.transport,
      sync: engine,
      journal,
      policies: opt.policies,
      policy,
      ctx: opt.ctx,
      policyVersion,
      schemaVersion: opt.schemaVersion,
      holds: !!opt.hold,
      reconnect: opt.reconnect,
      handshake: opt.handshake,
      // the recorded raw ops re-stamped against the current registers, as one new envelope
      reauthor: (intent) => engine.emitOps(intent.raws, { bump: intent.bump }),
      hooks: {
        onStatus: (st) => {
          if (st === 'live') welcomed = true;
        },
        // the session tells of an envelope only once the engine has taken it
        onRemote: (batch) => emit({ kind: 'change', ...batch }),
        onResync: (seq) => emit({ kind: 'resync', seq }),
        onDirect: (msg) => deliverGuarded(directListeners, msg),
        onCompaction: (state) => compaction.set(state),
        onChange: refresh,
        onLocalReject: (violation) => {
          rejectedFor = violation.reason; // the write stays in the replica but will never reach the room
          console.warn(
            '[@mmstack/mesh] agent seat write violates the room policy — not sent',
            violation,
          );
        },
        onTerminal: (state, reason) => end(state, reason),
        onCallbackError: reportThrown,
      },
    });
    session = s;
    refresh();
    mintHeld(engine, observed, held, s.recordTogether);
    isBooting = false;
    if (ended || closed) return stopped();
    heldTaken = false;
    markBooted();
    if (clearAtBoot.length) {
      const asked = clearAtBoot;
      clearAtBoot = [];
      beginClear(asked);
      return;
    }
    if (pendingPresence) {
      s.setPresence(pendingPresence.data);
      pendingPresence = undefined;
    }
    s.connect();
  };
  hold.start();
  void start();

  const diverged = (): boolean =>
    lostWrites || rejectedFor !== undefined || closed;
  // a replica that refused to end at the close still runs: no answer flushes it again
  const flush = (): void => {
    if (!closed) sync?.flush();
  };

  // kept back by a transaction, or on its way out since that ended; a close froze the answer
  const isKept = (): boolean =>
    !!opt.hold && !closed && !!sync && (sync.holding() || sync.behind());

  // read from the session at each call: after an ending nothing notifies a change
  const acked = (): boolean => {
    if (!session && frozenAcked !== undefined) return frozenAcked;
    flush(); // a write made this tick counts as pending, not as unstamped
    return (
      !!session &&
      !lostWrites &&
      rejectedFor === undefined &&
      session.acked() &&
      (!!ended || !!sync?.settled()) &&
      !isKept()
    );
  };

  const whenAcked = (): Promise<void> => {
    flush();
    if (rejectedFor !== undefined)
      return Promise.reject(new Error(rejectedFor));
    if (wiped) return Promise.reject(new Error('cleared'));
    if (untakenFor !== undefined) return Promise.reject(new Error(untakenFor));
    if (session) return session.whenAcked();
    if (bootFailure !== undefined)
      return Promise.reject(new Error(bootFailure));
    if (closed) {
      if (lostWrites) return Promise.reject(new Error('closed'));
      if (frozenAcked !== undefined)
        return frozenAcked
          ? Promise.resolve()
          : Promise.reject(new Error('closed'));
    }
    return booted.then(whenAcked);
  };

  // The steps are entered once, also by a close made inside them. Every one runs, then the first
  // raise is thrown. The replica refuses to end while it asks the caller something, so a later call
  // asks it again; one that has ended does nothing.
  const close = (): void => {
    if (closeCalled) {
      if (!closing) sync?.destroy();
      return;
    }
    closeCalled = true;
    closing = true;
    const held = !session && bootFailure === undefined;
    runEvery(
      // a write made this tick is part of what the seat wrote
      markRaise(() => {
        flush();
        // asked by the engine itself, that flush does nothing
        if (sync?.behind() || isKept()) untaken();
      }, untaken),
      () => {
        if (bootFailure !== undefined) frozenAcked = acked();
      },
      // held writes were never recorded; a hold that cannot be read counts as written
      markRaise(() => {
        if (held && hold.written()) untaken();
      }, untaken),
      () => {
        if (!held) return;
        hold.drop();
        for (const a of clearAtBoot.splice(0)) a.reject(new Error('closed'));
        boot?.end();
      },
      () => {
        frozen = true;
        closed = true; // sync is destroyed below: later writes are unwatched, so no more proofs
      },
      () => session?.close(),
      markRaise(() => sync?.destroy(), untaken),
      () => (closing = false),
    );
  };

  return {
    doc,
    // from its ending the seat answers for itself: the session's own status and peers follow a moment later
    status: () =>
      ended?.status ??
      session?.status() ??
      (bootFailure !== undefined
        ? 'ejected'
        : closed
          ? 'closed'
          : 'connecting'),
    peers: () => (session && !ended ? [...session.peers().values()] : []),
    snapshot: () => read(),
    stableSnapshot: () => {
      if (!session) return null;
      flush(); // a write made this tick must count as pending, not linger unstamped
      // a held conflict is outstanding, yet retracted locally: the doc is still the room's fold
      const pending =
        session.unackedEnvs().length > 0 ||
        (session.hasUnacked() && session.conflicts().length === 0);
      if (
        !welcomed ||
        diverged() ||
        pending ||
        session.snapshotOwed() ||
        !sync?.settled() ||
        // what a transaction keeps back is shown, and no write of the room
        sync.holding()
      )
        return null;
      return { seq: session.lastSeq(), doc: read() };
    },
    write: (fn) => {
      fn();
      flush();
    },
    conflicts: () => view()?.conflicts ?? [],
    unstored,
    compaction: compaction.asReadonly(),
    declareReady: (pressed) => session?.declareReady(pressed),
    setAtPath: (path, value) => {
      setAtPath(doc, path, value);
      flush();
    },
    changes: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    fork: (forkOpt) => {
      const f = syncedFork(
        // before the start nothing has been observed: a commit is a plain held write, with no number
        {
          get origin() {
            return sync?.origin ?? '';
          },
          captureFrontier: () => (sync ? sync.captureFrontier() : { seq: 0 }),
          commitScope: (frontier, fn) =>
            sync ? sync.commitScope(frontier, fn) : fn(),
          versionOf: (o) => sync?.versionOf(o) ?? 0,
        },
        doc,
        forkOpt,
      );
      return {
        ...f,
        commit: () => {
          f.commit();
          sync?.flush();
        },
      };
    },
    acked,
    whenAcked,
    clearOutbox: () => {
      if (closed) return Promise.reject(new Error(bootFailure ?? 'closed'));
      if (ended && session) {
        // nothing of the seat is on storage: after an eject the session is cleared where it stands
        void session.clear().catch(() => undefined);
        wiped = true;
        // an ended session tells no change: the view is read again here
        refresh();
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        if (session) beginClear([{ resolve, reject }]);
        else clearAtBoot.push({ resolve, reject });
      });
    },
    setPresence: (data) => {
      if (session) session.setPresence(data);
      else pendingPresence = { data };
    },
    send: (to, data) => session?.sendDirect(to, data),
    direct: (cb) => {
      directListeners.add(cb);
      return () => directListeners.delete(cb);
    },
    sync: {
      override: (fn) => (sync ? sync.override(fn) : hold.override(fn)),
      captureFrontier: () => (sync ? sync.captureFrontier() : { seq: 0 }),
      commitScope: (frontier, fn) =>
        sync ? sync.commitScope(frontier, fn) : fn(),
      liveUnder: (path) => (sync ? sync.liveUnder(path) : []),
      liveAt: (path) => (sync ? sync.liveAt(path) : []),
      appliedFrontier: () => (sync ? sync.appliedFrontier() : {}),
    },
    close,
    closeWhenAcked: () => whenAcked().finally(close),
  };
}

type PathSegment = string | number;

const parsePath = (
  path: string | readonly PathSegment[],
): readonly PathSegment[] =>
  typeof path === 'string' ? path.split('.').filter((s) => s !== '') : path;

// resolve a string segment against an array ('0' → 0) so dot-paths address list items
const resolveKey = (current: unknown, seg: PathSegment): PathSegment =>
  Array.isArray(current) && typeof seg === 'string' && /^\d+$/.test(seg)
    ? Number(seg)
    : seg;

function withPathSet(
  current: unknown,
  path: readonly PathSegment[],
  value: unknown,
): unknown {
  if (path.length === 0) return value;
  const [head, ...rest] = path;
  if (Array.isArray(current)) {
    const idx = typeof head === 'number' ? head : Number(head);
    const copy = [...current];
    copy[idx] = withPathSet(current[idx], rest, value);
    return copy;
  }
  const base =
    current !== null && typeof current === 'object'
      ? (current as Record<PathSegment, unknown>)
      : {};
  return { ...base, [head]: withPathSet(base[head], rest, value) };
}

/**
 * Applies `value` at a path on a signal-store node — the write shape a tool-calling model
 * naturally produces (`'plan.endDate'`, `'tasks.t1.done'`). Walks child signals as far as
 * the path exists in the current value and finishes with one immutable set on the deepest
 * real node, which also covers paths that do not exist yet (a fresh record key creates it).
 * Works on a seat's `doc` and on a fork's `store` alike; on a seat, prefer
 * `seat.setAtPath`, which also emits immediately.
 */
export function setAtPath(
  node: unknown,
  path: string | readonly PathSegment[],
  value: unknown,
): void {
  const segs = parsePath(path);
  let cursor = node as Record<PathSegment, unknown> & {
    (): unknown;
    set(v: unknown): void;
  };
  let walked = 0;
  for (const seg of segs) {
    const current = cursor();
    if (current === null || typeof current !== 'object') break;
    const key = resolveKey(current, seg);
    // a key the node answers itself has no child node; the rest of the path is set on this value
    if (!Object.hasOwn(current, key) || isStoreReservedKey(key)) break;
    const child = cursor[key];
    if (typeof child !== 'function') break;
    cursor = child as typeof cursor;
    walked++;
  }
  const rest = segs.slice(walked);
  if (rest.length === 0) {
    cursor.set(value);
    return;
  }
  cursor.set(withPathSet(cursor(), rest, value));
}

const MAX_VALUE_CHARS = 120;

const printable = (value: unknown): string => {
  const json = JSON.stringify(value);
  if (json === undefined) return String(value);
  return json.length > MAX_VALUE_CHARS
    ? `${json.slice(0, MAX_VALUE_CHARS - 1)}…`
    : json;
};

/**
 * One store op as a plain-English line ("mira set plan.endDate to \"2026-10-11\""), for
 * activity feeds and model context. Values render as truncated JSON. Pair with a seat's
 * `changes` stream: narrating each batch's ops yields an append-only account of the room.
 */
export function describeOp(op: StoreOp, writer: string): string {
  const at = op.path.length === 0 ? 'the document root' : op.path.join('.');
  switch (op.kind) {
    case 'set':
      return `${writer} set ${at} to ${printable(op.next)}`;
    case 'delete':
      return `${writer} removed ${at}`;
    case 'clear':
      return `${writer} cleared ${at}`;
  }
}
