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
  forkStore,
  isStoreReservedKey,
  OP_PROTO_VERSION,
  opSync,
  store,
  validateEnvelope,
  type DotFrontier,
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
} from '@mmstack/primitives/core';
import {
  deliverGuarded,
  guarded,
  reportThrown,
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
   * leafy while each entry stays one atomic `set` (the whole-entry law the relay holds agents to).
   */
  readonly emit?: DiffOpsOptions;
  /**
   * Emit-side validation, symmetric with the relay's — an optimization, not the
   * enforcement (the relay validates every envelope regardless). A violating write is
   * never sent and ejects the seat exactly as the relay would have; the refused value
   * stays visible in the local replica for post-mortem, and `stableSnapshot` is `null`.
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
   * included) and when a `clearOutbox()` ends it (`'cleared'`); never for `close()`. It is called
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
   * is still unacknowledged, and from a refused write until the snapshot that replaces it lands.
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
   * refused by the relay or discarded with a room generation. Each entry holds the write, its
   * reason and `dismiss()`, which removes it.
   */
  readonly unstored: Signal<readonly UnstoredWrite[]>;
  /** The room's compaction state as the relay last announced it; undefined before any notice. */
  readonly compaction: Signal<CompactionState | undefined>;
  /**
   * The seat pressed (`true`) or released Compact: it declares itself ready for a consensus cut
   * whenever it is connected and nothing it wrote is outstanding, re-declaring on every change. A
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
   * instead of being overwritten. `rebase()` re-observes the room; `discard()` drops the
   * staged edits and also re-observes the room, so a later commit on the same fork cites the
   * room as it is at the discard.
   */
  fork(
    opt?: ForkStoreOptions<T & Record<string, any>>,
  ): SyncedFork<T & Record<string, any>>;
  /**
   * Everything written through this seat is the room's: nothing is pending and no conflict is
   * held. It counts a write made in the same turn as the call. `false` until the seat has started
   * (a moment after it is created),
   * while a write waits for the room, while a conflict is held (until it is discarded or written
   * again), and for good once a write can no longer land: a write after an eject,
   * or a write the emit-side policy rejected. After an eject it is `true` exactly when nothing was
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
   * with `refused: <reason>`. The barrier to await before handing a result to something that must
   * contain every edit.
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
   */
  close(): void;
  /**
   * Close once `whenAcked()`, called now, settles: every write made so far is in the room, or one
   * of them can no longer land. The seat stays in the room until then. The promise settles as that
   * `whenAcked()` does, after the close: resolved when everything was acknowledged, rejected with
   * its reason otherwise. Nothing times out: against a relay that never answers, call `close()`
   * when you have waited long enough, and the promise rejects with `'closed'`.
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
  let rejectedFor: string | undefined;
  let closed = false;
  // the answer at close: from the session's view, or, closed before the start, from the read
  let frozenAcked: boolean | undefined;
  let closeCalled = false;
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

  // a write the seat holds is sent only if this build can get it admitted (a memory journal
  // restores nothing, so this judges nothing; it keeps the boot the same as `meshSync`'s)
  const sendable = (env: OpEnvelope): boolean =>
    validateEnvelope(env) === null &&
    env.proto === OP_PROTO_VERSION &&
    env.writer === opt.writer &&
    env.policyVersion === policyVersion &&
    checkEnvelope(
      opt.policy,
      env,
      { ...opt.ctx, writer: opt.writer },
      opt.room,
      { seq: 0, empty: !!env.seed },
    ) === null;

  const start = async (): Promise<void> => {
    const b = sessionBoot(undefined, {}, opt.originPrefix);
    boot = b;
    let read: BootRead | undefined;
    let opened: BootOpen;
    // closed before the start: answered from the read, and nothing is written
    const answerClosed = (): void => {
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
    const journal = opened.journal;
    const held = hold.take();
    const engine = opSync(root as never, {
      writer: opt.writer,
      origin: opened.origin,
      policies: opt.policies,
      policyVersion,
      driver: microtaskDriver(),
      emit: opt.emit,
      emissionFloor: (path) => floorAt(journal.state(), path),
      onReject: (_env, reason) => {
        console.warn(
          `[@mmstack/mesh] agent seat dropped a malformed envelope (${reason})`,
        );
      },
    }) as OpSync<T>;
    sync = engine;
    judgeIncompatible(journal, sendable);
    const observed = restoreEngine(engine, journal);
    const s = meshSession({
      room: opt.room,
      writer: opt.writer,
      transport: opt.transport,
      sync: engine,
      journal,
      policies: opt.policies,
      policy: opt.policy,
      ctx: opt.ctx,
      policyVersion,
      schemaVersion: opt.schemaVersion,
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
    markBooted();
    if (ended) return;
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
  const flush = (): void => sync?.flush();

  // read from the session at each call: after an ending nothing notifies a change
  const acked = (): boolean => {
    if (!session && frozenAcked !== undefined) return frozenAcked;
    flush(); // a write made this tick counts as pending, not as unstamped
    return (
      !!session && !lostWrites && rejectedFor === undefined && session.acked()
    );
  };

  const whenAcked = (): Promise<void> => {
    flush();
    if (rejectedFor !== undefined)
      return Promise.reject(new Error(rejectedFor));
    if (wiped) return Promise.reject(new Error('cleared'));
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

  const close = (): void => {
    if (closeCalled) return;
    closeCalled = true;
    flush(); // a write made this tick is part of what the seat wrote
    if (bootFailure !== undefined) frozenAcked = acked();
    else if (!session) {
      if (hold.written()) {
        frozenAcked = false;
        lostWrites = true; // the held writes were never recorded
      }
      hold.drop();
      for (const a of clearAtBoot.splice(0)) a.reject(new Error('closed'));
      boot?.end();
    }
    frozen = true;
    closed = true; // sync is destroyed below: later writes are unwatched, so no more proofs
    session?.close();
    sync?.destroy();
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
      if (!welcomed || diverged() || pending || session.snapshotOwed())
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
      const f = forkStore(doc, forkOpt);
      let frontier: DotFrontier = sync ? sync.captureFrontier() : { seq: 0 };
      const recapture = (): void => {
        frontier = sync ? sync.captureFrontier() : { seq: 0 };
      };
      return {
        store: f.store,
        ops: f.ops,
        commit: () => {
          if (!sync) {
            f.commit(); // before the start nothing has been observed: a plain held write
            return;
          }
          sync.commitScope(frontier, () => f.commit());
          sync.flush();
        },
        discard: () => {
          f.discard();
          recapture();
        },
        rebase: recapture,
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
