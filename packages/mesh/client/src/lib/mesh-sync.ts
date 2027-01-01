import {
  computed,
  DestroyRef,
  inject,
  Injector,
  isDevMode,
  runInInjectionContext,
  signal,
  untracked,
  type Signal,
  type WritableSignal,
} from '@angular/core';
import {
  checkEnvelope,
  type IceServer,
  type OpPolicy,
  type PresenceState,
  type PrincipalCtx,
  type ServerDirectMsg,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  createJournal,
  OP_PROTO_VERSION,
  opSync,
  registerResource,
  storeJournalPort,
  syncedFork,
  validateEnvelope,
  type DiffOpsOptions,
  type ForkStoreOptions,
  type Journal,
  type JournalStore,
  type JournalTip,
  type MergePolicyEntry,
  type OpEnvelope,
  type OpSync,
  type ResourceLike,
  type SyncedFork,
  type WritableSignalStore,
  type TransactionHold,
} from '@mmstack/primitives/core';
import {
  meshSession,
  type CompactionState,
  type GenerationState,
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
  type BootRead,
  type OpenedJournal,
  type SessionBoot,
  type SessionView,
} from './session-boot';
import {
  floorAt,
  type JournalRecord,
  type JournalState,
} from './session-journal';
import {
  SESSION_JOURNAL_OPTIONS,
  type SessionJournal,
} from './session-journal-handle';
import { askLock } from './lock-broker';
import type { MeshTransportFactory } from './transport';
import type { SignalingPort } from './peer-links';

export type {
  CompactionState,
  ConflictCause,
  GenerationState,
  Intent,
  MeshConflict,
  MeshDirect,
  MeshStatus,
  UnstoredReason,
  UnstoredWrite,
} from './session';

export type MeshPeer = PresenceState;

/**
 * A composed, user-facing health status for a synced store the surface that
 * turns a versioned reject from a dead socket into a speakable 'outdated' banner.
 * `'storage'`: the outbox can no longer save this handle's writes, and the session has ended and
 * sends nothing more. The reason says why: `'moved'` (another tab wrote the outbox in its place),
 * `'exhausted'` (the outbox ran out of sequence numbers) or `'storage'` (a save failed, or the
 * outcome of a write is not known: it is reported neither as saved nor as lost). A first read of
 * the outbox that fails does not end the handle; see `outboxUnreadable`.
 * `'ejected'` with the reason `'boot'`: the handle could not start. Code the boot asked raised (the
 * raise was reported), or the saved writes could not be continued. In the second case the next boot
 * over the same outbox ends the same way: `clearOutbox()` is the way on, and it drops the saved
 * writes that were pending. This handle cannot list them: `conflicts` and `unstored` read empty.
 */
export type SyncHealthStatus =
  | 'live'
  | 'waiting'
  | 'offline'
  | 'outdated'
  | 'ejected'
  | 'degraded'
  | 'storage';

export type SyncHealth = {
  readonly status: SyncHealthStatus;
  /** Why, when the status is `outdated`/`ejected`/`degraded`/`storage`. */
  readonly reason?:
    | 'proto'
    | 'policy-version'
    | 'schema'
    | 'quota'
    | 'worker'
    | 'storage'
    | 'moved'
    | 'exhausted'
    | 'boot'
    | (string & {});
  /** `Date.now()` of the last successful sync (welcome or applied env). */
  readonly lastSyncedAt?: number;
  /**
   * How many groups of this handle's writes are in storage's hands and not yet saved. Nothing times
   * out: a store that never answers keeps it above zero until the handle closes.
   */
  readonly storing: number;
  /**
   * Saved offline writes this boot cannot send: written under another writer, protocol version or
   * policy version, malformed, or rejected by the room policy. They are never sent; each is listed
   * in `unstored` with the reason `'incompatible'`.
   */
  readonly droppedOfflineWrites?: number;
  /**
   * The saved outbox could not be read: it is in a format this build cannot read, or the store
   * failed the read. It is left as it is, and this boot's writes are kept in memory only, under an
   * origin of their own, until the handle closes. The handle runs live over memory, and its
   * health does not turn `'storage'` for this.
   */
  readonly outboxUnreadable?: true;
  /**
   * Received envelopes rejected as malformed by the deterministic well-formedness check (a bad id
   * or path segment, a non-integer version, an unknown op kind, a negative epoch, forged cites, a
   * root delete). Direct peer-to-peer rooms are trust-full for authority, so this is a peer's line
   * against a malformed neighbor; through a relay these are also rejected at the relay.
   */
  readonly droppedInvalidEnvelopes?: number;
};

// a versioned reject means "your build is behind" → prompt an update, not a dead socket
const OUTDATED_REASONS: ReadonlySet<string> = new Set([
  'proto',
  'policy-version',
  'schema',
]);

export type MeshSyncOptions = {
  readonly room: string;
  /** Opaque principal pseudonym — provided, never minted. */
  readonly writer: string;
  /**
   * A string that every origin this client mints starts with. A host that gives each writer a prefix
   * of its own can tell at the hello whose an origin is, with nothing stored: its relay's `canJoin`
   * compares the origin's start with the writer it authenticated. A saved outbox
   * keeps the origin it was created with, whatever this says on a later boot.
   */
  readonly originPrefix?: string;
  readonly transport: MeshTransportFactory;
  /** Per-path merge policies for rebase/convergence (`lww` default). */
  readonly policies?: readonly MergePolicyEntry[];
  /**
   * How local writes are diffed into ops (forwarded to `opSync`; see `DiffOpsOptions`). Absent:
   * whole-value adds, as before. A per-path `added` predicate keeps chosen collections leafy (so
   * concurrent first writers merge) while their entries stay one atomic `set`. A predicate that throws
   * keeps its edit from being taken up. While it throws every time, the client cannot take in the room
   * either: it reports each try and reconnects, more slowly each time, until the predicate answers.
   */
  readonly emit?: DiffOpsOptions;
  /**
   * With `transactionHold()`, what a transaction writes on the store is kept back until the
   * transaction ends, and nobody else sees a write that is aborted (forwarded to `opSync`). Absent: it is
   * sent as it is made, with a warning in dev mode; `false`: the same with no warning. Every sync of a
   * store wants the same. `acked` and `whenAcked()` wait for what is kept back; `isHolding(store)` tells
   * it from what is on its way. What a transaction wrote before the boot had ended (`origin` is still
   * null) is not kept back: it goes out as a plain edit, and an abort sends the undo.
   */
  readonly hold?: TransactionHold | false;
  /**
   * Emit-side validation, symmetric with the relay's (tripwire honesty). A rule answers and does not
   * write the document (see `OpPolicy`).
   */
  readonly policy?: OpPolicy;
  /** kind/claims of this principal, so a shared policy evaluates identically on both sides. */
  readonly ctx?: Omit<PrincipalCtx, 'writer'>;
  /**
   * The room's shared configuration pin, checked at hello against the relay's. Bump it
   * together whenever anything peers must agree on changes: the write policy, and just as
   * importantly the merge/fold configuration (`policies`). Peers folding the same register
   * state with different rules read different values, so one room means one fold config; a
   * client pinned to an older version is rejected `policy-version` and surfaces `outdated`.
   */
  readonly policyVersion?: number;
  /** The data shape this client speaks. Older-than-room → `outdated`, and a
   *  newer-schema migration envelope arriving mid-session flips this client to `outdated` too. */
  readonly schemaVersion?: number;
  /** Exponential backoff cap for reconnects (default 15s; base 500ms + jitter). */
  readonly reconnect?: { readonly maxDelayMs?: number };
  /**
   * How long a hello may go unanswered before the connection is closed and opened again:
   * `timeoutMs` (default 15 000), doubled for every hello in a row that went unanswered, up to
   * `maxTimeoutMs` (default 120 000). An answered hello starts the count again. A hello that goes
   * unanswered also counts as a failed attempt for the reconnect backoff. A relay that never
   * answers a hello within `maxTimeoutMs` leaves the client resetting the connection at that pace
   * for as long as it lasts: nothing is lost, and nothing gets through.
   */
  readonly handshake?: {
    readonly timeoutMs?: number;
    readonly maxTimeoutMs?: number;
  };
  readonly injector?: Injector;
  /** Register with the nearest transition scope so (re)connection surfaces as `pending`. */
  readonly register?: 'track' | 'suspend';
  /**
   * Called once when the handle ends by itself (`ejected`, with the reason; `'boot'` when it could
   * not start, see {@link SyncHealthStatus}) and when a `clearOutbox()` ends it (`'cleared'`); never
   * for `close()`. A callback that throws is reported and changes nothing.
   */
  readonly onEject?: (reason: string) => void;
  /**
   * The connection dropped and a reconnect is scheduled; `code` is the close code (1009 = message
   * too big, 1006 = dropped). The client also closes a connection itself, with code 1000 and the
   * reason `'timeout'` (a hello went unanswered), `'displaced'` (a later connection of this client
   * took its place) or `'counter'` (the connection used up its request ids). A transport factory or
   * a `send` that throws is reported and loses the connection, with code 1006 and the reason
   * `'transport'` or `'send'`.
   */
  readonly onDisconnect?: (code: number, reason: string) => void;
  /**
   * Hold the connection until the local base is assembled. `meshSync` awaits this before it connects
   * (and before it restores an `outbox`), so a store hydrated from another source first (a worker
   * graph, a disk snapshot) is in place when the room welcome arrives and rebases pending on top.
   * The status stays `connecting` while it is pending. A rejection is treated as ready, so a base
   * that fails to load never wedges the connection.
   */
  readonly whenReady?: () => PromiseLike<void> | void;
  /**
   * Keep this client's own writes in `store` under `key`, so offline writes survive a reboot, not
   * just a live reconnect. Every write is saved before it is sent, and every answer about it is
   * saved before it shows, so a crash at any moment loses nothing that was sent. On boot the saved
   * writes that are still pending are restored and sent again, unchanged, after the next welcome.
   * The saved outbox also keeps this client's origin, so every boot that reads it continues as the
   * same client. Without an outbox, writes are kept in memory only and each boot has an origin of
   * its own.
   *
   * The store is a `JournalStore` (build one over idb-keyval's shape with `journalStore`). Two
   * keys are written, `<key>:log` and `<key>:snap`. A value saved under `key` itself by an earlier
   * version of this library is deleted unread at each boot, when the store can delete.
   *
   * Storage decides between tabs: when another tab has written the outbox in this handle's place,
   * this handle ends `ejected` with the reason `'moved'`. A write it had not saved by then is not
   * saved, and no other tab can send it: `acked` reads `false` and `whenAcked()` rejects, and the
   * application decides what to do with it. A Web Lock on `key` keeps live tabs from taking each
   * other's place; `crossTab` sets what a tab that did not get the lock does. Within one page, a handle
   * made in the turn another handle over the same key was closed takes over from it (unless another
   * tab asked for the lock first). A handle made while another handle of this page over the
   * same key is still open is treated as a second tab would be: `'queue'` waits for it, `'ephemeral'`
   * runs over memory for its life. So close the old handle first. Two copies of this library in one
   * page behave as two tabs. Store writes made while the boot
   * waits (for the lock or the read) are held in memory and sent, as their net change, when the tab
   * boots. Nothing times out: a store call that never answers keeps the handle live and holding the
   * lock, and `health().storing` above zero, until it closes.
   */
  readonly outbox?: {
    readonly key: string;
    readonly store: JournalStore;
    /**
     * What a tab does when another tab holds the lock for `key`.
     * `'queue'` (default): it WAITS (`status` reads `'waiting'`) and takes over when the owner
     * closes; store writes made while it waits are sent, as their net change, when it takes over.
     * `'ephemeral'`: it runs live at once, as a client of its own, and never touches the saved
     * outbox: its writes live in memory only and are lost if that tab ends before the room
     * acknowledges them. It stays ephemeral for life, also after the owner leaves. When the lock is
     * free both behave the same (take it, restore, save).
     * A `'queue'` handle closed while it waits for another tab keeps its place in the browser's lock
     * queue until its turn; then the lock is taken and given back at once. Until then a new handle
     * of this page is treated as it would be while that other tab holds the lock.
     * `'off'` skips the lock: every tab that opens the key continues the same saved client, and
     * when two tabs write it, one of them ends `ejected` with the reason `'moved'`. Without the
     * lock a tab that has only read the outbox does not keep another tab's `clearOutbox()` from
     * wiping what it is about to send. In development mode it warns once.
     */
    readonly crossTab?: 'queue' | 'off' | 'ephemeral';
  };
};

/**
 * The authority surface of a peer's op-sync, for callers that compose over a seat rather than
 * inside it: `override` for authority-bumped writes (`rebalanceContainer`, an owner's
 * authoritative commit), `captureFrontier` + `commitScope` for a commit that cites what was
 * observed earlier (a fork whose base is kept elsewhere), `liveUnder` / `liveAt` to read live
 * registers and `appliedFrontier` for the observation vector they are compared against (a
 * conflict projection: "did the writer see this sibling", answered by causality, never by order).
 * Deliberately narrow: no `receive`, `flush`, or `destroy` — those stay the seat's own.
 */
export type SeatSync<T = unknown> = Pick<
  OpSync<T>,
  | 'override'
  | 'captureFrontier'
  | 'commitScope'
  | 'liveUnder'
  | 'liveAt'
  | 'appliedFrontier'
>;

export type MeshSyncRef<T extends object = Record<string, unknown>> = {
  readonly status: Signal<MeshStatus>;
  /**
   * This client's origin: the saved outbox's, the same on every boot that reads it, or one of its
   * own for a boot without a saved outbox. Null until the outbox has loaded.
   */
  readonly origin: Signal<string | null>;
  /** Other relay members, including peers with no presence; empty before welcome and while disconnected. */
  readonly members: Signal<readonly string[]>;
  /** Peer signaling on this session's connection; buffers up to 256 early signals until the first listener. */
  readonly signaling: SignalingPort;
  /** Composed sync-health for a user-facing surface. */
  readonly health: Signal<SyncHealth>;
  /**
   * Everything written through this handle is saved as the room's: nothing is pending or still
   * being saved and no conflict is held. It counts a store write from the moment the write is made:
   * read in the same turn as the write, it already reads `false`. `false` until the outbox has
   * loaded (what is pending is not known before), while a write waits for the room or for storage,
   * while a conflict is held (until it is discarded or written again), while the store shows a
   * change that is not sent, as a call that threw could not take it back (`isSettled(store)` reads
   * `false` then), while a transaction keeps a write back (see `hold`; after an abort it reads as if
   * the write had not been made), and for good once a write can no longer land: a write after an eject, or a write
   * the emit-side policy rejected. After an eject it is `true` exactly when nothing was outstanding at the ejection
   * and nothing was written since. A close freezes it: it keeps the value it had at the close,
   * and a write after the close does not change it. After a storage failure or `clearOutbox()` it
   * is `false`. Writes inside `whenReady` are the local base, not writes of their own. Writes made
   * while the boot is held (waiting for the outbox lock or its read) are saved and sent, as their
   * net change, when the boot ends; each `sync.override` made in the hold is its own authority
   * write, in order. A write the relay refused is listed in `unstored`, not here.
   */
  readonly acked: Signal<boolean>;
  /**
   * Resolves once nothing written through this handle is outstanding and that is saved
   * (immediately if it already is). Before the outbox has loaded it waits for the load. Rejects
   * with the terminal reason if the session ends while writes are outstanding or a write can no
   * longer land (`'closed'` for writes held in a boot that is closed before it connects), with
   * `'storage'`, `'moved'` or `'exhausted'` once the outbox can no longer save, with `'boot'` once
   * the handle could not start, with `'cleared'` after `clearOutbox()`, and with `'schema'` when this client's data shape is older than the
   * room's. While a conflict is held it rejects at once with `conflict: <cause>`; a terminal reason
   * wins. A write the relay refused rejects the calls pending when its answer is saved with
   * `refused: <reason>`; a later call does not wait for it (`refused: expired` is no answer of the
   * relay: the room may or may not have that write). The barrier to await before publishing
   * something that must contain every edit; `synced()` is a connection indicator, not a save
   * barrier.
   *
   * What a transaction keeps back (see `hold`) is waited for too: until the transaction has ended and
   * what it sent is acknowledged; an abort leaves nothing to wait for. So code inside a transaction
   * must not await this before the transaction ends: it would wait for itself.
   */
  whenAcked(): Promise<void>;
  readonly peers: Signal<readonly MeshPeer[]>;
  /** Publish this client's ephemeral presence payload (cursor, section, activity…). */
  setPresence(data: unknown): void;
  /**
   * Send an ephemeral payload to one member, by origin. The relay routes it to that member only
   * and never persists it; with no connection, or `to` not in the room, it is lost.
   */
  send(to: string, data: unknown): void;
  /**
   * Listen for `direct` frames addressed to this client; returns the unsubscribe. A frame that
   * arrives with no listener is lost. Peer links on {@link MeshSyncRef.signaling} never see them.
   * A listener that throws is reported, and the others still hear the frame.
   */
  direct(cb: (msg: MeshDirect) => void): () => void;
  /**
   * Fork the synced store for isolated, reviewable edits (an agent branch, a staged change). The
   * fork observes the room as it is now; committing emits its diff citing only those observed
   * writes, so an edit that lands on the room while the fork is open stays a concurrent value the
   * merge policy decides rather than being overwritten by the commit. Call `rebase()` to re-observe
   * the room and commit on top of the latest instead; an edit the room already shows then ends.
   * `discard()` drops the staged edits and also re-observes the room, and so does a commit, so a
   * later commit on the same fork cites the room as it is then. A commit that throws before it was
   * stamped keeps the staged edits. See `SyncedFork` in `@mmstack/primitives`.
   * Before the boot nothing has been observed, so a fork commit made then is a plain held write.
   */
  fork(
    opt?: ForkStoreOptions<T & Record<string, any>>,
  ): SyncedFork<T & Record<string, any>>;
  /**
   * Authority surface over this handle's op-sync; see {@link SeatSync}. It is one object for the
   * handle's life: taken before the boot, it works over the engine once the outbox has loaded.
   * When the callback of `override` throws, the error reaches the caller and the writes it made are
   * still sent with the override's authority, also while the boot is held. Before the boot nothing
   * has been observed, so a `commitScope` run then is a plain held write.
   */
  readonly sync: SeatSync<T>;
  /**
   * Writes that will never be admitted as they stand: a write a compaction cut could not replay
   * (it cites something the cut folded away) or one the relay refused. Each offers `discard()` or
   * `reauthor()` (write its values again, citing the current state). Saved with the outbox: a
   * conflict stays listed across reboots until it is answered.
   */
  readonly conflicts: Signal<readonly MeshConflict[]>;
  /**
   * Own writes that are not in the room and never will be, in the order they were made: refused by
   * the relay, discarded with a room generation, or saved offline and no longer sendable by this
   * boot (`'incompatible'`). One reason says less: `'expired'` is a write of a handle without an
   * outbox that was away for more cuts than the room keeps an origin for; it is not sent again, and
   * the room may or may not have it. Each entry holds the write, so it can be offered again, its
   * reason, and `dismiss()`, which removes it. An entry is listed once its answer is saved and stays
   * listed across reboots until its dismissal is saved. Empty before the outbox has loaded.
   */
  readonly unstored: Signal<readonly UnstoredWrite[]>;
  /** The room's compaction state as the relay last announced it; undefined before any notice. */
  readonly compaction: Signal<CompactionState | undefined>;
  /**
   * The room generation this client installed: set by every snapshot welcome of a new generation
   * (a cut's welcome flips it), untouched by one of the installed generation. Undefined until the
   * first snapshot welcome of this boot.
   */
  readonly generation: Signal<GenerationState | undefined>;
  /**
   * The member pressed (`true`) or released Compact: the client declares itself ready for a
   * consensus cut whenever nothing it sent is outstanding, re-declaring on every change. What a
   * transaction keeps back does not count: it is stamped at the end, in the generation of then. A
   * reconnect or a new generation releases it.
   */
  declareReady(pressed: boolean): void;
  /**
   * Discard every write not yet in the room, every conflict and every `unstored` entry, and end the
   * session. From the call nothing more is sent or saved, `acked` reads `false` and `whenAcked()`
   * rejects with `'cleared'`; the handle keeps the outbox lock and its status until storage answers.
   * The session ends `closed` with the reason `'cleared'` once storage holds the wipe, and the
   * promise resolves then. It rejects with `'moved'` when another tab wrote the outbox first, with
   * `'storage'` when the outcome is not known, and with the reason of any ending that comes first
   * (`'closed'` for `close()`). A crash before it resolves leaves the outbox as it was, and the next
   * boot continues it and sends what is pending. Called before the boot has finished, it clears
   * once the boot is done, or rejects with the boot's reason.
   *
   * A handle runs over memory when it was given no `outbox`, when it is an `'ephemeral'` tab beside
   * another tab that holds the outbox, or when the saved outbox could not be read. Called while
   * such a handle is live, the clear discards this handle's own writes, resolves, and ends the
   * handle `closed` with `'cleared'`, calling `onEject('cleared')`. A saved outbox the handle never
   * held is left exactly as it is, and the next boot that can read it sends what it holds. An
   * outbox that could not be read is not removed by `clearOutbox()`: the application removes it
   * from its own store, under the key it gave, when it wants it gone.
   *
   * Called once the session has ended by itself (ejected, outdated, a storage ending), it takes the
   * outbox lock if it is free (else it rejects with `'busy'`), reads the outbox again and wipes it
   * only when no other tab has written it since this handle ended (else it rejects with `'moved'`);
   * it rejects with `'unreadable'` when the outbox cannot be read again, and with `'storage'` when
   * the store does not say whether the wipe was stored. It
   * holds the lock until storage answers, and `close()` meanwhile rejects it with `'closed'`.
   * After `close()`, and for a handle that never held the saved outbox, it rejects with
   * `'closed'`. A second call while one runs joins it.
   */
  clearOutbox(): Promise<void>;
  /**
   * Leave the room, release the outbox lock and destroy the op engine. A write made in the same
   * tick is handed to storage, before the lock is released, only when nothing of this handle is in
   * storage's hands: no earlier write still being saved, and not the record the handle saves as it
   * goes live, which storage holds for a moment as the status turns `'live'`. A write queued behind
   * anything still out is not saved. Either way nobody is told it is stored: `acked` reads `false`
   * and `whenAcked()` rejects with `'closed'`. To know that every write is saved, wait for
   * `whenAcked()`, or for `acked` to read `true`, before closing.
   * A save in storage's hands may still land after the lock is released, and storage decides
   * between it and the next tab's writes.
   * Closed while the boot is still held, the writes made in the hold are dropped: they were never
   * saved, and with a net change `acked` reads `false` and `whenAcked()` rejects with `'closed'`.
   * Without one, an outbox read in flight is let finish, writing nothing, and both answer from it:
   * nothing pending and no conflict held reads `true` and resolves; anything else, or an outbox
   * that cannot be read, reads `false` and rejects with `'closed'`. Until then `acked` is `false`
   * and `whenAcked()` waits.
   * The handle is frozen from then on: the store keeps working locally, but nothing is sent or
   * saved, and `acked`, `conflicts`, `unstored` and `generation` keep the value they had at close.
   * Destroying the injector closes it the same way.
   * A close can throw, and has closed the handle all the same: every step of it runs, then the first
   * error of application code asked on the way (`emit.added`, a merge function, a synchronous
   * watcher) reaches the caller. When a write could not be taken up for it, `acked` reads `false` and
   * `whenAcked()` rejects, for good. Destroying the injector reports that error instead of throwing
   * it. A second call does nothing, and so does one made while the first runs. Do not call it from
   * `emit.added` or a merge function: the op engine refuses to be destroyed there, so the call
   * throws and the engine is left running over the store. Call `close()` again once that code has
   * returned: it ends the engine.
   */
  close(): void;
  /**
   * Close once `whenAcked()`, called now, settles: every write made so far is in the room, or one
   * of them can no longer land. The handle stays in the room, and keeps the outbox lock, until
   * then. The promise settles as that `whenAcked()` does, after the close: resolved when
   * everything was acknowledged, rejected with its reason otherwise; when the close itself throws
   * (see `close()`), it rejects with that error, and the handle is closed all the same. Nothing
   * times out: while offline, or while a transaction keeps a write back (see `hold`), it waits, so call `close()` when you have waited long enough, and the
   * promise rejects with `'closed'`. Destroying the injector closes at once, as `close()` does.
   * When a write made before the call cannot be taken up because `emit.added` or a merge function
   * throws, the call itself throws and nothing is closed: call it again.
   */
  closeWhenAcked(): Promise<void>;
};

/**
 * Reports a throw of application code: through the global `reportError` where it exists, else
 * `console.error`. A reporter that throws changes nothing.
 * @internal
 */
export const reportThrown = (error: unknown): void => {
  try {
    const report = (globalThis as { reportError?: (e: unknown) => void })
      .reportError;
    if (typeof report === 'function') report(error);
    else console.error(error);
  } catch {
    // the reporter's own failure is not tried again
  }
};

/**
 * Runs application code: a throw is reported once and goes no further.
 * @internal
 */
export const guarded = (fn: () => void): void => {
  try {
    fn();
  } catch (error) {
    reportThrown(error);
  }
};

/**
 * Runs every step in order, also after one raised, then throws the first raise.
 * @internal
 */
export const runEvery = (...steps: readonly (() => void)[]): void => {
  let raised: { readonly error: unknown } | undefined;
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      raised ??= { error };
    }
  }
  if (raised) throw raised.error;
};

/**
 * The step, followed by `mark` when it raises; the step's raise stands.
 * @internal
 */
export const markRaise =
  (step: () => void, mark: () => void): (() => void) =>
  () => {
    try {
      step();
    } catch (error) {
      runEvery(() => {
        throw error;
      }, mark);
    }
  };

/**
 * Hands a `direct` frame to every listener through {@link guarded}.
 * @internal
 */
export const deliverGuarded = (
  listeners: ReadonlySet<(msg: MeshDirect) => void>,
  msg: ServerDirectMsg,
): void => {
  const out: MeshDirect = { from: msg.from, v: msg.v, data: msg.data };
  for (const cb of [...listeners]) guarded(() => cb(out));
};

/**
 * What a journal's stop means for a caller: the journal's own words stay, anything else is a
 * storage failure.
 * @internal
 */
export const shellReason = (error: unknown): string => {
  const why = error instanceof Error ? error.message : String(error);
  return why === 'moved' ||
    why === 'exhausted' ||
    why === 'closed' ||
    why === 'cleared' ||
    why === 'unreadable'
    ? why
    : 'storage';
};

type Owed = { resolve(): void; reject(error: Error): void };
const owed = (): { promise: Promise<void>; owed: Owed } => {
  let o!: Owed;
  const promise = new Promise<void>((resolve, reject) => {
    o = { resolve, reject };
  });
  return { promise, owed: o };
};

type Ending = {
  readonly status: 'closed' | 'ejected';
  readonly reason: string | undefined;
  /** The storage reason, for an ending of the journal or of the boot. */
  readonly storage: string | null;
};

type Shell = {
  readonly status: MeshStatus;
  /** The ending's reason, once the handle has ended. */
  readonly reason: string | undefined;
  readonly ended: Ending | null;
  readonly closedClean: boolean | undefined;
  readonly phase: 'ready' | 'lock' | 'load' | 'open' | 'run';
  readonly stored: JournalState | null;
  /** Why a write through this handle can no longer land, when one cannot. */
  readonly lost: string | undefined;
  /** A clear after the ending resolved: the outbox was wiped through this handle. */
  readonly wiped: boolean;
  readonly unreadable: boolean;
  readonly lastSyncedAt: number | undefined;
  readonly droppedOffline: number;
  readonly droppedInvalid: number;
  /** The session's own answer to `acked`; null before there is a session. */
  readonly answer: boolean | null;
  readonly storing: number;
  /** What the session shows; kept as it was at close. */
  readonly view: SessionView | undefined;
};

// a clear after an ending: its own lock, its own fresh journal, the calls joined to it
type Attempt = {
  readonly owed: Owed[];
  done: boolean;
  release: (() => void) | null;
  fresh: Journal<JournalRecord, JournalState> | null;
};

const sameTip = (a: JournalTip | null, b: JournalTip): boolean =>
  !!a && a.rank === b.rank && a.instance === b.instance;

type ShellProbe = {
  /** Set at every change of the handle. */
  readonly changed: Signal<unknown>;
  /** The reason of the handle's ending, once it has one. */
  reason(): string | undefined;
};
const probes = new WeakMap<object, ShellProbe>();
/** For specs only (not exported by the package): what a handle shows of its changes. */
export const shellProbe = (ref: MeshSyncRef<any>): ShellProbe | undefined =>
  probes.get(ref);

/**
 * Replicates a signal store across clients through a relay room: local writes emit stamped
 * envelopes, remote envelopes fold in convergently, reconnects resume via delta or snapshot
 * with unacknowledged local writes rebased on top, and presence rides an ephemeral channel.
 * A synced store reads exactly like a local one — connection state surfaces only through
 * `status` and the transition scope.
 */
export function meshSync<T extends object>(
  source: WritableSignal<T>,
  opt: MeshSyncOptions,
): MeshSyncRef<T> {
  const injector = opt.injector ?? inject(Injector);
  const origin = signal<string | null>(null);
  const members = signal<readonly string[]>([]);
  let membership: readonly string[] | undefined;
  // the last roster the links on the port were given; a socket drop blanks the session's, not this
  let roster: readonly string[] = [];
  const signalingListeners = new Set<(msg: ServerMsg) => void>();
  const directListeners = new Set<(msg: MeshDirect) => void>();
  let earlySignals: ServerMsg[] | null = [];
  // the ICE servers of the last welcome, for peer links that attach after it
  let welcomeIce: readonly IceServer[] | undefined;
  const signalMessage = (msg: ServerMsg): void => {
    if (msg.t === 'welcome') welcomeIce = msg.ice;
    if (msg.t === 'welcome' && earlySignals !== null) earlySignals = [];
    // a leave, or a join that takes over the origin on a new socket, voids what it sent before
    if (msg.t === 'member' && earlySignals !== null) {
      earlySignals = earlySignals.filter(
        (held) => held.t !== 'signal' || held.from !== msg.origin,
      );
    }
    if (
      msg.t === 'signal' &&
      earlySignals !== null &&
      earlySignals.length < 256
    ) {
      earlySignals.push(msg);
    }
    for (const cb of [...signalingListeners]) guarded(() => cb(msg));
  };
  // everything the handle shows of itself derives from this one state
  const state = signal<Shell>({
    status: 'connecting',
    reason: undefined,
    ended: null,
    closedClean: undefined,
    phase: 'ready',
    stored: null,
    lost: undefined,
    wiped: false,
    unreadable: false,
    lastSyncedAt: undefined,
    droppedOffline: 0,
    droppedInvalid: 0,
    answer: null,
    storing: 0,
    view: undefined,
  });
  const now = (): Shell => untracked(state);
  const put = (patch: Partial<Shell>): void =>
    state.set({ ...now(), ...patch });
  // a change the session or its journal may have answered: their answers enter the state with it
  const changed = (patch: Partial<Shell> = {}): void =>
    put({
      ...patch,
      answer: session ? session.acked() : null,
      storing: handle?.storing() ?? 0,
    });
  const hold = bootHold(() => untracked(source), opt.emit);
  const peerMap = signal<ReadonlyMap<string, MeshPeer>>(new Map());
  const compaction = signal<CompactionState | undefined>(undefined);
  const peers = computed(() => [...peerMap().values()]);
  const status = computed(() => state().status);
  const view = computed(() => state().view);
  // a clear after the ending wipes the outbox past the session, so the view still lists them
  const shown = computed(() => (state().wiped ? undefined : view()));
  const conflicts = computed(() => shown()?.conflicts ?? []);
  const unstored = computed(() => shown()?.unstored ?? []);
  const generation = computed(() => view()?.generation);
  const policyVersion = opt.policyVersion ?? 0;
  const lockName = opt.outbox
    ? `@mmstack/mesh:outbox:${opt.outbox.key}`
    : undefined;

  // Created after the outbox has loaded: the engine mints under the outbox's origin and from its state
  let sync!: OpSync<T>;
  let session: MeshSession | undefined;
  let boot: SessionBoot | undefined;
  let handle: SessionJournal | undefined;
  let started = false;
  let destroyed = false;
  // the view keeps what it showed at close
  let frozen = false;
  let booting = false;
  let memory = false;
  let appClosed = false;
  // the steps of the close run
  let closing = false;
  // ended while its load's reads were out: the waiters are answered from what the reads find
  let loadOut = false;
  let heldWrites = false;
  // the boot took writes out of the hold and the session has not recorded them yet
  let heldTaken = false;
  let clearing = false;
  let pendingPresence: { data: unknown } | undefined;
  // the boot's ask of the page's lock broker: ending it lets go of the lock, or stops waiting
  let lockAsk: (() => void) | null = null;
  let waiters: Owed[] = [];
  let queuedClears: Owed[] = [];
  let liveClears: Owed[] = [];
  let attempt: Attempt | null = null;
  // every journal this handle opened: the one it ran over, and each fresh one of a clear after it
  const ownInstances = new Set<string>();

  // kept back by a transaction, or on its way out since that ended
  const isKept = (): boolean => !!opt.hold && (sync.holding() || sync.behind());

  const acked = computed(() => {
    const s = state();
    if (s.lost !== undefined || s.wiped) return false;
    // a store write the engine has not taken up yet is outstanding from the moment it is made, and
    // what a call that raised left on the document is not sent at all
    if (s.answer !== null)
      return (
        s.answer &&
        (s.ended === null
          ? !sync.behind() && sync.settled() && !isKept()
          : // after an eject a transaction can still write; a close froze the answer
            s.ended.status === 'closed' || !isKept())
      );
    if (s.ended) return s.closedClean === true;
    if (s.phase !== 'open') return false;
    // before the session, a write into the hold changes the answer
    source();
    return (
      s.stored !== null && holdsNothingOutstanding(s.stored) && !hold.written()
    );
  });

  const health = computed<SyncHealth>(() => {
    const s = state();
    const at = s.lastSyncedAt;
    const dropped = s.droppedOffline;
    const invalid = s.droppedInvalid;
    const extra = {
      storing: s.storing,
      ...(dropped > 0 ? { droppedOfflineWrites: dropped } : undefined),
      ...(s.unreadable ? { outboxUnreadable: true as const } : undefined),
      ...(invalid > 0 ? { droppedInvalidEnvelopes: invalid } : undefined),
    };
    const reason = s.reason;
    if (s.ended?.storage)
      return {
        status: 'storage',
        reason: s.ended.storage,
        lastSyncedAt: at,
        ...extra,
      };
    if (reason && OUTDATED_REASONS.has(reason))
      return { status: 'outdated', reason, lastSyncedAt: at, ...extra };
    switch (s.status) {
      case 'live':
        return { status: 'live', lastSyncedAt: at, ...extra };
      case 'waiting':
        return { status: 'waiting', lastSyncedAt: at, ...extra };
      case 'ejected':
        return { status: 'ejected', reason, lastSyncedAt: at, ...extra };
      default: // connecting / reconnecting / closed
        return { status: 'offline', lastSyncedAt: at, ...extra };
    }
  });

  const refresh = (): void => {
    if (frozen || !session) return;
    changed({ view: sessionView(session, now().view) });
  };

  // nothing about the status is told once the handle has ended, or while it clears
  const setStatus = (s: MeshStatus): void => {
    if (now().ended || clearing) return;
    changed({ status: s });
  };

  const releaseLock = (): void => {
    const endAsk = lockAsk;
    lockAsk = null;
    endAsk?.();
  };

  const waitReason = (): string => {
    const { wiped, ended } = now();
    return wiped
      ? 'cleared'
      : !ended || (ended.status === 'closed' && ended.reason === undefined)
        ? 'closed'
        : (ended.reason ?? 'closed');
  };

  const answerWaiters = (): void => {
    const clean = now().closedClean === true && !now().wiped;
    for (const w of waiters.splice(0))
      if (clean) w.resolve();
      else w.reject(new Error(waitReason()));
  };

  // The one way a handle ends. In this order, with nothing between that waits: marked ended (the
  // first ending stands), the journal closed, the lock released or its request dropped, what callers
  // are owed settled, and only then the application told. Every step runs, also when one raises (the
  // read of the hold asks the application's `emit`, a synchronous watcher can throw). Only a plain
  // close reads the hold: no other ending is ever clean.
  const end = (
    s: 'closed' | 'ejected',
    reason: string | undefined,
    storage: string | null,
  ): void => {
    if (now().ended) return;
    const pre = !session;
    const cleared = s === 'closed' && reason === 'cleared';
    runEvery(
      () => put({ ended: { status: s, reason, storage } }),
      () => {
        if (!pre || s !== 'closed' || reason !== undefined) return;
        heldWrites = true; // a hold that cannot be read counts as written
        heldWrites = heldTaken || hold.written();
      },
      () => {
        if (!pre) return;
        hold.drop();
        loadOut = !!boot?.reading();
        const { phase, stored } = now();
        if (!loadOut)
          put({
            closedClean:
              s === 'closed' &&
              reason === undefined &&
              !heldWrites &&
              (phase !== 'open' ||
                (stored !== null && holdsNothingOutstanding(stored))),
          });
      },
      () => boot?.end(),
      releaseLock,
      () => {
        if (pre && !loadOut) answerWaiters();
        for (const c of queuedClears.splice(0))
          c.reject(new Error(reason ?? 'closed'));
        for (const c of liveClears.splice(0))
          if (cleared) c.resolve();
          else c.reject(new Error(reason ?? 'closed'));
      },
      () => changed({ status: s, reason }),
      () => {
        if (s === 'ejected' || cleared)
          guarded(() => opt.onEject?.(reason ?? s));
      },
    );
  };

  // a handle ended while its load read: the reads are in, and the waiters answer from them
  const answerFromLoad = (read: JournalState | null): void => {
    if (!loadOut) return;
    loadOut = false;
    const { ended } = now();
    runEvery(
      () =>
        changed({
          closedClean:
            ended?.status === 'closed' &&
            ended.reason === undefined &&
            !heldWrites &&
            read !== null &&
            holdsNothingOutstanding(read),
        }),
      answerWaiters,
    );
  };

  let isBooting = true;
  const policy = bootPolicy(opt.policy, () => isBooting, reportThrown);

  // Only a write this boot could actually get admitted is sent again: recorded under this writer,
  // on the current proto and policyVersion pins (the relay rejects a stale pin per envelope), well
  // formed, and passing the local policy, checked as the session checks each write it is handed
  // (a seed as the first write of an empty room).
  const sendable = (env: OpEnvelope): boolean =>
    validateEnvelope(env) === null &&
    env.proto === OP_PROTO_VERSION &&
    env.writer === opt.writer &&
    env.policyVersion === policyVersion &&
    checkEnvelope(policy, env, { ...opt.ctx, writer: opt.writer }, opt.room, {
      seq: 0,
      empty: !!env.seed,
    }) === null;

  const beginClear = (asked: Owed[]): void => {
    liveClears.push(...asked);
    if (clearing) return;
    clearing = true;
    void (session as MeshSession).clear().catch(() => undefined);
    changed();
  };

  // what a boot that goes no further has built; its handle has ended already
  const takeDown = (s = session): void =>
    runEvery(
      () => s?.close(),
      () => {
        if (!started) return;
        destroyed = true;
        sync.destroy();
      },
    );

  // from here the session answers the calls made while the boot ran
  const handOver = (): void => {
    const s = session;
    if (!s) return;
    const { lost } = now();
    for (const w of waiters.splice(0))
      if (lost !== undefined) w.reject(new Error(lost));
      else s.whenAcked().then(w.resolve, w.reject);
  };

  // It asks the application's code at several steps, and that code can end the handle: after each the
  // boot goes no further, and takes down what it built.
  const initCore = (j: OpenedJournal): void => {
    const journal = j.journal;
    origin.set(j.origin);
    if (j.unreadable !== null && isDevMode()) {
      console.warn(
        `[@mmstack/mesh] the saved outbox under "${opt.outbox?.key}" cannot be read by this build (${j.unreadable}). It is left as it is; this tab's writes are kept in memory only, as a new client, until it closes.`,
      );
    }
    heldTaken = true; // until it is known what the hold held, it counts as written
    const heldSegments = hold.take();
    heldTaken = heldSegments.length > 0;
    if (now().ended) return;
    sync = opSync(source, {
      writer: opt.writer,
      origin: j.origin,
      instance: journal.state().gen?.instance,
      policies: opt.policies,
      policyVersion,
      injector,
      emit: opt.emit,
      hold: opt.hold,
      emissionFloor: (path) => floorAt(journal.state(), path),
      onReject: (_env, reason) => {
        put({ droppedInvalid: now().droppedInvalid + 1 });
        if (isDevMode()) {
          console.warn(
            `[@mmstack/mesh] dropped malformed envelope from a peer (${reason})`,
          );
        }
      },
    });
    started = true;
    if (now().ended) return takeDown();
    const dropped = judgeIncompatible(journal, sendable);
    if (now().ended) return takeDown();
    if (dropped > 0) {
      put({ droppedOffline: dropped });
      if (isDevMode()) {
        console.warn(
          `[@mmstack/mesh] ${dropped} saved offline write(s) cannot be sent by this build: recorded under a different writer, from an older protocol or policy version, malformed, or rejected by the room policy. They are listed in unstored as 'incompatible' (citations are never fabricated)`,
        );
      }
    }
    const stop = journal.ended();
    if (stop !== null) {
      const word = stop.kind === 'cleared' ? 'storage' : stop.kind;
      runEvery(() => end('ejected', word, word), takeDown);
      return;
    }
    const observed = restoreEngine(sync, journal);
    if (now().ended) return takeDown();
    // set once this session ends: only then are the links riding on its port retired
    let sessionEnded = false;
    session = meshSession({
      room: opt.room,
      writer: opt.writer,
      passing: memory,
      transport: opt.transport,
      sync,
      journal,
      policies: opt.policies,
      policy,
      ctx: opt.ctx,
      policyVersion,
      schemaVersion: opt.schemaVersion,
      holds: !!opt.hold,
      // the recorded raw ops re-stamped against the current registers, as one new envelope
      reauthor: (intent) => sync.emitOps(intent.raws, { bump: intent.bump }),
      reconnect: opt.reconnect,
      handshake: opt.handshake,
      hooks: {
        onOrigin: (value) => origin.set(value),
        onMembers: (value) => {
          membership = value;
          members.set(value ?? []);
          if (value !== undefined) {
            roster = value;
            return;
          }
          if (earlySignals !== null) earlySignals = [];
          // Peer links outlive a socket drop: the next welcome re-lists who is still there. A
          // borrowed port has no close of its own, so the session's end retires them here, from
          // the last roster the links saw (a drop before the close already blanked the session's).
          if (!sessionEnded) return;
          const retired = roster;
          roster = [];
          for (const peer of retired) {
            signalMessage({
              t: 'member',
              room: opt.room,
              origin: peer,
              gone: true,
            });
          }
        },
        onMessage: signalMessage,
        onDirect: (msg) => deliverGuarded(directListeners, msg),
        // an ending is told by the coordinator; the session's own word for it comes after
        onStatus: (s) => {
          if (s !== 'ejected' && s !== 'closed') setStatus(s);
        },
        onDisconnect: (code, reason) =>
          guarded(() => opt.onDisconnect?.(code, reason)),
        onSynced: () => put({ lastSyncedAt: Date.now() }),
        onPeers: (map) => peerMap.set(map),
        onCompaction: (state) => compaction.set(state),
        onChange: refresh,
        onTerminal: (state, reason) => {
          sessionEnded = true;
          const stopped = journal.ended();
          end(
            state,
            reason,
            stopped && stopped.kind !== 'cleared'
              ? (reason ?? 'storage')
              : null,
          );
        },
        onCallbackError: reportThrown,
        onLocalReject: (violation) => {
          changed({ lost: now().lost ?? violation.reason });
          if (isDevMode()) {
            console.warn(
              '[@mmstack/mesh] local write violates the room policy — not sent',
              violation,
            );
          }
        },
      },
    });
    put({ phase: 'run' });
    // a write changes `acked`, also one made after the session ended
    sync.subscribe(() => guarded(() => changed()));
    refresh();
    const s = session;
    if (!now().ended) mintHeld(sync, observed, heldSegments, s.recordTogether);
    isBooting = false;
    if (now().ended) {
      if (heldTaken) untaken(); // the session recorded none of them
      return takeDown();
    }
    heldTaken = false;
    if (queuedClears.length) {
      handOver(); // a wait that nothing holds back resolves before the clear discards
      beginClear(queuedClears.splice(0));
      return;
    }
    if (pendingPresence) {
      s.setPresence(pendingPresence.data);
      pendingPresence = undefined;
    }
    s.connect();
  };

  if (opt.register) {
    const connection: ResourceLike = {
      status: computed(() => {
        const s = status();
        return s === 'connecting' || s === 'waiting'
          ? 'loading'
          : s === 'reconnecting'
            ? 'reloading'
            : s === 'ejected'
              ? 'error'
              : 'resolved';
      }),
      isLoading: computed(
        () =>
          status() === 'connecting' ||
          status() === 'waiting' ||
          status() === 'reconnecting',
      ),
      hasValue: () => true,
    };
    runInInjectionContext(injector, () =>
      registerResource(connection, { suspends: opt.register === 'suspend' }),
    );
  }

  const settleAttempt = (
    a: Attempt,
    ok: boolean,
    reason: string | null,
  ): void => {
    if (a.done) return;
    a.done = true;
    const release = a.release;
    a.release = null;
    release?.();
    if (ok) changed({ wiped: true });
    for (const o of a.owed.splice(0))
      if (ok) o.resolve();
      else o.reject(new Error(reason ?? 'closed'));
  };

  // what this handle knew of the outbox stops at its journal's close; a batch at the tip written by
  // any journal this handle opened is its own
  const notMoved = (tip: JournalTip): boolean =>
    sameTip(boot?.tip() ?? null, tip) || ownInstances.has(tip.instance);

  const freshLoad = (a: Attempt): void => {
    const outbox = opt.outbox as { store: JournalStore; key: string };
    const fresh = createJournal(storeJournalPort(outbox.store, outbox.key), {
      ...SESSION_JOURNAL_OPTIONS,
      compactAfter: Infinity,
    });
    ownInstances.add(fresh.instance());
    a.fresh = fresh;
    fresh.load().then(
      ({ tip }) => {
        if (a.done) return;
        if (!notMoved(tip)) {
          fresh.close();
          return settleAttempt(a, false, 'moved');
        }
        fresh.clear().then(
          () => settleAttempt(a, true, null),
          (e: unknown) => settleAttempt(a, false, shellReason(e)),
        );
      },
      (e: unknown) => {
        if (a.done) return;
        fresh.close();
        settleAttempt(a, false, shellReason(e));
      },
    );
  };

  const clearAfterEnd = (o: Owed): void => {
    const a: Attempt = { owed: [o], done: false, release: null, fresh: null };
    attempt = a;
    const own = boot?.instance();
    if (own) ownInstances.add(own);
    const locks = globalThis.navigator?.locks;
    if (!locks) return freshLoad(a);
    // the attempt's end ends its ask (settleAttempt)
    const endAsk = askLock(locks, lockName as string, {
      waits: false,
      granted: () => freshLoad(a),
      refused: () => settleAttempt(a, false, 'busy'),
      // a broken lock manager: as with no lock manager
      broken: () => {
        if (!a.done && !a.fresh) freshLoad(a);
      },
    });
    if (a.done) endAsk();
    else a.release = endAsk;
  };

  // a close on an ended handle ends the clear still pending after its ending
  const endAttempt = (): void => {
    const a = attempt;
    if (!a || a.done) return;
    a.fresh?.close();
    settleAttempt(a, false, 'closed');
  };

  // what the close could not take up is outstanding for good, under the first ending's reason
  const untaken = (): void => changed({ lost: now().lost ?? waitReason() });

  const closeAll = (): void => {
    const s = session;
    runEvery(
      // a write made this tick reaches the journal, so the close can hand it to storage
      markRaise(() => {
        if (!s) return;
        sync.flush();
        // asked by the engine itself, that flush does nothing
        if (sync.behind() || isKept()) untaken();
      }, untaken),
      refresh,
      () => {
        if (s) frozen = true;
      },
      () => {
        // the coordinator runs inside, unless the session has ended already
        if (s) s.close();
        else end('closed', undefined, null);
      },
      endAttempt,
      markRaise(() => {
        if (!started) return;
        destroyed = true; // also when the replica refuses to end: no answer flushes it again
        sync.destroy();
      }, untaken),
      () => (closing = false),
    );
  };

  // The steps are entered once, also by a close made inside them. Every one runs, then the first
  // raise is thrown. The replica refuses to end while it asks the caller something, so a later call
  // asks it again; one that has ended does nothing.
  const teardown = (): void => {
    if (appClosed) {
      if (started && !closing) untracked(() => sync.destroy());
      return;
    }
    appClosed = true;
    closing = true;
    // `emit` may be asked by a computed (`acked` before the boot), where no signal can be written
    untracked(closeAll);
  };

  // a throw out of a destroy hook would stop the hooks after it, and nobody there can catch it
  injector.get(DestroyRef).onDestroy(() => guarded(teardown));

  // Load the outbox's journal (or a memory one), then boot under its origin. The coordinator ends
  // the boot; after every await the boot asks whether the handle has ended, and does nothing more if
  // it has.
  const runBoot = async (durable: boolean): Promise<void> => {
    if (now().ended || booting) return;
    booting = true;
    put({ phase: 'load' });
    const outbox =
      durable && opt.outbox
        ? { store: opt.outbox.store, key: opt.outbox.key }
        : undefined;
    memory = !outbox;
    const b = sessionBoot(
      outbox,
      {
        onUnreadable: () => {
          // a memory journal takes no place in the outbox: the lock goes to the next tab now
          memory = true;
          releaseLock();
          changed({ unreadable: true });
        },
      },
      opt.originPrefix,
    );
    boot = b;
    let read: BootRead;
    try {
      read = await b.loaded;
    } catch {
      if (now().ended) return answerFromLoad(null);
      return end('ejected', 'storage', 'storage');
    }
    if (now().ended) return answerFromLoad(read.stored);
    memory = read.memory;
    changed({ stored: read.stored, phase: 'open' });
    if (untracked(acked)) for (const w of waiters.splice(0)) w.resolve();
    if (now().ended) return; // that read asks the application's `emit`, which can close
    const j = b.open();
    // the boot can end before it waits for the first record
    j.born.catch(() => undefined);
    handle = j.journal;
    j.journal.onChange(() => guarded(() => changed()));
    changed();
    try {
      await j.born;
    } catch (e: unknown) {
      if (now().ended) return;
      const why = shellReason(e);
      return end('ejected', why, why);
    }
    if (now().ended) return;
    initCore(j);
    handOver();
  };

  // A raise of the boot ends the handle, unless it has ended already: then that ending stands. The
  // session is let go first, as it never heard of the raise and could answer that all is saved.
  const bootFailed = (error: unknown): void => {
    const s = session;
    if (!now().ended) session = undefined;
    guarded(() =>
      runEvery(
        () => end('ejected', 'boot', null),
        () => reportThrown(error),
        () => {
          if (session && heldTaken) untaken();
        },
        () => takeDown(s),
        handOver,
      ),
    );
  };

  const startBoot = (durable: boolean): void =>
    void runBoot(durable).catch(bootFailed);

  const beginConnect = (): void => {
    if (now().ended) return;
    put({ phase: 'lock' });
    // the lock and the outbox's read hold the boot
    hold.start();
    if (!opt.outbox) return startBoot(false);
    const mode = opt.outbox.crossTab ?? 'queue';
    if (mode === 'off') {
      if (isDevMode()) {
        console.warn(
          `[@mmstack/mesh] outbox crossTab:"off" runs without a lock: every tab that opens the key "${opt.outbox.key}" writes as the same client. Storage keeps the outbox whole, but when two tabs use it at once one of them ends ejected with the reason 'moved'. Make sure only one tab uses this key at a time.`,
        );
      }
      return startBoot(true);
    }
    const locks = globalThis.navigator?.locks;
    if (!locks) {
      if (isDevMode()) {
        console.warn(
          `[@mmstack/mesh] outbox crossTab:"${mode}" needs the Web Locks API (navigator.locks), unavailable here: running WITHOUT a lock ('queue' and 'ephemeral' both own the slot). Storage keeps the outbox whole, but two tabs sharing this key end one of them ejected with the reason 'moved'; coordinate ownership yourself, or set crossTab:"off" to silence this.`,
        );
      }
      return startBoot(true);
    }
    // a granted lock is held until the ending (or a fallback to memory) ends the ask
    let waited = false;
    const endAsk = askLock(locks, lockName as string, {
      waits: mode === 'queue',
      granted: () => {
        if (now().ended) return;
        if (waited) setStatus('connecting');
        startBoot(true);
      },
      // another tab (or another handle of this page) owns the outbox
      refused: () => {
        if (now().ended || booting) return;
        if (mode === 'ephemeral') return startBoot(false);
        waited = true;
        setStatus('waiting');
      },
      // a broken lock manager: boot without a lock
      broken: () => {
        if (now().ended || booting) return;
        if (waited) setStatus('connecting');
        startBoot(true);
      },
    });
    if (now().ended) endAsk();
    else lockAsk = endAsk;
  };

  if (opt.whenReady) {
    void Promise.resolve()
      .then(() => opt.whenReady?.())
      .then(
        () => beginConnect(),
        () => beginConnect(),
      )
      .catch(bootFailed);
  } else {
    beginConnect();
  }

  const whenAcked = (): Promise<void> => {
    if (started && !destroyed) sync.flush(); // a write made this tick counts as outstanding
    const { lost, wiped, ended, closedClean } = now();
    if (lost !== undefined) return Promise.reject(new Error(lost));
    if (wiped) return Promise.reject(new Error('cleared'));
    if (session) return session.whenAcked();
    if (ended && !loadOut)
      return closedClean
        ? Promise.resolve()
        : Promise.reject(new Error(waitReason()));
    if (!ended && untracked(acked)) return Promise.resolve();
    // what is pending is not known before the load
    const w = owed();
    waiters.push(w.owed);
    return w.promise;
  };

  const clearOutbox = (): Promise<void> => {
    const o = owed();
    if (now().ended) {
      if (appClosed || memory || !boot?.instance())
        o.owed.reject(new Error('closed'));
      else if (attempt && !attempt.done) attempt.owed.push(o.owed);
      else clearAfterEnd(o.owed);
    } else if (session) beginClear([o.owed]);
    else queuedClears.push(o.owed);
    return o.promise;
  };

  const ref: MeshSyncRef<T> = {
    status,
    origin: origin.asReadonly(),
    members: members.asReadonly(),
    signaling: {
      members: () => membership,
      iceServers: () => welcomeIce,
      send: (msg) => session?.sendSignal(msg),
      onMessage: (cb) => {
        signalingListeners.add(cb);
        const early = earlySignals ?? [];
        earlySignals = null;
        for (const msg of early) guarded(() => cb(msg));
        return () => signalingListeners.delete(cb);
      },
    },
    health,
    acked,
    whenAcked,
    peers,
    setPresence: (data) => {
      if (session) session.setPresence(data);
      else pendingPresence = { data };
    },
    send: (to, data) => session?.sendDirect(to, data),
    direct: (cb) => {
      directListeners.add(cb);
      return () => directListeners.delete(cb);
    },
    fork: (forkOpt) =>
      syncedFork(
        // before the start nothing has been observed: a commit is a plain held write, with no number
        {
          get origin() {
            return started ? sync.origin : '';
          },
          captureFrontier: () =>
            started ? sync.captureFrontier() : { seq: 0 },
          commitScope: (frontier, fn) =>
            started ? sync.commitScope(frontier, fn) : fn(),
          versionOf: (o) => (started ? sync.versionOf(o) : 0),
        },
        source as unknown as WritableSignalStore<T & Record<string, any>>,
        forkOpt,
      ),
    conflicts,
    unstored,
    compaction: compaction.asReadonly(),
    generation,
    declareReady: (pressed) => session?.declareReady(pressed),
    clearOutbox,
    sync: {
      override: (fn) => (started ? sync.override(fn) : hold.override(fn)),
      captureFrontier: () => (started ? sync.captureFrontier() : { seq: 0 }),
      commitScope: (frontier, fn) =>
        started ? sync.commitScope(frontier, fn) : fn(),
      liveUnder: (path) => (started ? sync.liveUnder(path) : []),
      liveAt: (path) => (started ? sync.liveAt(path) : []),
      appliedFrontier: () => (started ? sync.appliedFrontier() : {}),
    },
    close: teardown,
    closeWhenAcked: () => whenAcked().finally(teardown),
  };
  probes.set(ref, { changed: state, reason: () => now().reason });
  return ref;
}
