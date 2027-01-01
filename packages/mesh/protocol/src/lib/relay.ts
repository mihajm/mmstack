import {
  checkEnvelope,
  type OpPolicy,
  type PolicyRoomInfo,
  type PolicyViolation,
  type PrincipalCtx,
} from './policy';
import { createRanges, recordAdmission, type Ranges } from './ranges';
import {
  createRegisterStore,
  extentOf,
  pathKey,
  type RegisterStore,
} from './register';
import {
  isCleanId,
  isSchemaVersion,
  validateDirect,
  validateEnvelope,
} from './validate';
import {
  MESH_PROTO_VERSION,
  type ClientMsg,
  type Dot,
  type DropMsg,
  type GenerationReason,
  type GenerationRecord,
  type GenerationState,
  type Hlc,
  type IceServer,
  type Key,
  type OpEnvelope,
  type PresenceState,
  type RegisterCheckpoint,
  type Receipts,
  type RejectMsg,
  type SeqEnvelope,
  type ServerMsg,
  type TailPolicy,
  type VersionRange,
  type WelcomeBody,
} from './wire';

/** A refusal the room journals: repeated, unchanged, on every resend of the same envelope. */
export type JournaledRefusal = 'citation' | 'epoch-bump' | 'seeded';

/**
 * A cut's row in the room's logical sequence: the whole generation record. A restore row
 * (`record.reason` `'restore'`) opens the new lineage of a checkpoint restored without valid
 * generation fields: its `record.seed` is the checkpoint's registers, so loading it changes no
 * register, and it drops nothing.
 */
export type CutRow = {
  readonly kind: 'cut';
  readonly seq: number;
  readonly record: GenerationRecord;
  /**
   * The droppable tombstones the room counted just before the cut
   * ({@link RegisterStore.droppableTombstones}); a compaction or consensus cut's seed leaves
   * every one of them out.
   */
  readonly dropped: number;
};

/** A journaled refusal's row: the envelope it refused, by identity, and why. */
export type RefuseRow = {
  readonly kind: 'refuse';
  readonly seq: number;
  readonly instance: string;
  readonly origin: string;
  readonly version: number;
  readonly reason: JournaledRefusal;
};

/** A row of the room's logical sequence that is not an envelope. */
export type RelayRow = CutRow | RefuseRow;

/**
 * What a citation is judged against: the generation's frozen seed extent and `preCutMax`, and the
 * generation's first stamps and settled vector.
 */
export type CoverContext = {
  readonly extent: Readonly<Record<string, Readonly<Record<string, Hlc>>>>;
  readonly preCutMax: Readonly<Record<string, Hlc>>;
  firstStamp(origin: string): Hlc | undefined;
  settled(origin: string): Hlc | undefined;
};

const stampLte = (a: Hlc, b: Hlc): boolean =>
  a.p < b.p || (a.p === b.p && a.l <= b.l);

/**
 * Is the cited `dot` at `path` covered? Two regimes, the cut as boundary. A dot at or below its
 * origin's `preCutMax` was written before the cut: only the frozen seed extent answers for it. A dot
 * below its origin's first stamp of this generation is pre-cut too. A later dot is covered by the
 * extent, by the store's retained state, or by the settled exemption (no first stamp, no exemption).
 * Run on every envelope, fresh or replayed, and by a client against its own installed state.
 */
export function admits(
  store: RegisterStore,
  ctx: CoverContext,
  path: readonly Key[],
  dot: Dot,
): boolean {
  const ext = ctx.extent[pathKey(path)]?.[dot.origin];
  const byExtent = !!ext && stampLte(dot.hlc, ext);
  const pre = ctx.preCutMax[dot.origin];
  if (pre && stampLte(dot.hlc, pre)) return byExtent;
  const first = ctx.firstStamp(dot.origin);
  if (first && !stampLte(first, dot.hlc)) return byExtent;
  if (byExtent || store.covers(path, dot)) return true;
  const done = ctx.settled(dot.origin);
  if (!done || !stampLte(dot.hlc, done)) return false;
  return !!first;
}

/** What the relay needs from a connection — implement over ws, a DO WebSocket, or a test pair. */
export type RelaySocket = {
  send(msg: ServerMsg): void;
  close?(): void;
};

export type RelayLimits = {
  /**
   * Ops per envelope; a larger envelope is a violation (default 1024). A subtree replace
   * legitimately emits one `set` plus one `clear` per observed live descendant register in a
   * single envelope, so a tightened limit must still accommodate honest clear-groups.
   */
  readonly maxOpsPerEnvelope?: number;
  /** Sustained envelopes/second per writer (token bucket, burst = 2×; off by default). */
  readonly maxEnvelopesPerSecond?: number;
};

export type RelayOptions = {
  /** Validation/ACL applied to every envelope; a violation ejects the offender (tripwire). */
  readonly policy?: OpPolicy;
  /**
   * How far a tripwire ejection reaches. `'writer'` (the default) blacklists the writer in that
   * room for as long as the room stays loaded: every connection it holds is closed and every later
   * hello is refused `'unauthorized'`. The blacklist is not persisted (`unload` drops it); a durable
   * ban belongs at authentication, fed by {@link RelayOptions.onViolation}. `'connection'` closes
   * only the offending connection. A rule of the policy that THREW ejects the connection alone under
   * either: it has not judged the writer.
   * Neither scope prevents flooding: adapters must enforce ingress and connection limits,
   * with principal-level budgets that survive reconnects, even when every connection is authenticated.
   */
  readonly ejection?: 'writer' | 'connection';
  readonly policyVersion?: number;
  readonly limits?: RelayLimits;
  /** Seq-envelopes retained per room for delta answers (default 1000; 0 keeps none, every behind client gets a snapshot). */
  readonly journalLimit?: number;
  readonly now?: () => number;
  /**
   * Observation of a tripwire violation, called before anyone else hears of the ejection and after
   * the offender is already refused. The ejection completes although the hook throws, and the
   * throw then reaches the caller; if the ejection's own work throws as well (a host hook of a cut
   * it causes), that error is the one the caller gets.
   */
  readonly onViolation?: (room: string, violation: PolicyViolation) => void;
  /**
   * A rule of {@link RelayOptions.policy} threw. The write is not let in, and the error goes here: it
   * never reaches the caller of the relay. Without this it goes to `console.error`. What the hook
   * throws is dropped. A throw of `canBump` refuses the write as a denial does. A throw of `canWrite`,
   * `validate` or `canMigrate` ejects the connection the write came on, never the writer
   * (`onViolation` is called as well, with the detail `'threw'`).
   */
  readonly onPolicyError?: (
    room: string,
    error: unknown,
    rule: 'canWrite' | 'validate' | 'canBump' | 'canMigrate',
  ) => void;
  /**
   * A room this relay arms cuts for cannot be cut as it stands: hydrated with no live `set` in
   * its root register (`'unrooted'`), the precondition of a cut that keeps dots. The room is
   * served; budget and consensus cuts and {@link Relay.cut} wait until its root holds a live
   * `set`. Pure observation, for the operator's log.
   */
  readonly onUncuttable?: (room: string, reason: 'unrooted') => void;
  /**
   * The persistence egress: fired synchronously once an envelope is sequenced and retained
   * into the room's register state, and BEFORE anything carrying it leaves the relay. The
   * envelope is the persistence record (append it to a journal); `state` carries the retained
   * register state for throttled checkpoints. Pair with {@link Relay.hydrate}.
   *
   * Return `void` to release the envelope at once — the memory-adapter behaviour, and the
   * relay's default. Return a promise and the relay holds every outbound message that carries
   * the envelope (its echo, the `'duplicate'` answer to a resend of it, and any welcome answered
   * while it is in flight) until that promise resolves, and every later document answer of the
   * room behind it: a connection is told a write is safe only once the adapter says it is, the
   * way a database returns from `COMMIT` after its log is written. Messages that are not document state — presence, signal, direct, membership,
   * ejection — always pass immediately.
   *
   * A rejected promise STALLS the room: the envelope and everything queued behind it stay
   * unreleased and {@link RelayOptions.onDurabilityFailed} fires. Nothing is un-ingested
   * and nothing is answered with state that will not survive a restart; recovery is a process
   * restart, after which the writers still holding those envelopes unacked resend them.
   *
   * A hook that throws has failed the envelope's durability too, and the room stalls at once:
   * before the throw reaches the caller of the relay, {@link RoomInfo.stalled} is true and
   * `onDurabilityFailed` has fired with the thrown value. Rows still queued ahead of it stay
   * unreleased as well, even once their own promises resolve. The envelope stays sequenced.
   * The failure hooks fire once per room: a failure in a room already stalled, or behind a row
   * whose failure stalled it first, is not reported again.
   *
   * The hook may re-enter the relay synchronously (an in-process adapter, a connection that
   * writes, resends or joins from inside it). Document traffic that causes (echoes, welcomes,
   * the `'duplicate'` and journaled refusal answers) is released behind this envelope, never
   * before it: with a hook that returns `void`, by the time the outermost call into the relay
   * returns; with a promise, once it resolves. Membership, presence, signal,
   * direct and ejection messages, and the `'generation'` and `'order'` drops, go out at once,
   * from inside the hook.
   */
  readonly onCommit?: (
    room: string,
    env: SeqEnvelope,
    state: RoomState,
  ) => void | Promise<void>;
  /**
   * The persistence egress for the rows of the room's logical sequence that are not envelopes: a
   * cut (the whole generation record) and a journaled refusal. Same contract as
   * {@link RelayOptions.onCommit}: synchronous, before anything the row decides leaves the relay,
   * and a returned promise holds every later answer of the room until it resolves (a rejection,
   * or a throw, stalls the room, see {@link RoomInfo.stalled}); what the hook causes
   * re-entrantly is released behind the row. A migration's cut is its envelope's commit:
   * `onCommit` reports it, with {@link RoomState.generation} already the new record.
   */
  readonly onRow?: (
    room: string,
    row: RelayRow,
    state: RoomState,
  ) => void | Promise<void>;
  /**
   * Generation cuts the relay takes on its own. Arming either needs `policy.verifyCitations`: a cut
   * without the citation gate lets a dropped dot replay, so {@link createRelay} refuses to start.
   */
  readonly compaction?: {
    /**
     * The tombstone budget, held against {@link RegisterStore.droppableTombstones}. Hard budget =
     * max(`floor`, `factor` × the registers a cut keeps), evaluated on every commit: over it, the
     * room cuts at once. Soft budget = half of it: over it, the room cuts after the next QUIET
     * commit — one arriving at least `quietMs` (default 2000) after the room's previous admitted
     * commit, measured with `now`. No timers: a room that never goes quiet waits for the hard
     * budget.
     */
    readonly budget?: {
      readonly floor: number;
      readonly factor: number;
      readonly quietMs?: number;
    };
    /** Cut when every connected member has declared itself ready (`compact` messages). */
    readonly consensus?: boolean;
    /**
     * Drop what the room keeps of an origin with no saved outbox (`passing` in its hello) once
     * `afterCuts` cuts have passed with no write admitted from it and no write of it left in the
     * document. What it wrote can live on inside a later write of somebody else, as an item of a
     * list does. A client that was away for longer, and holds a sent write it had no answer for, loses
     * every write it holds and is told `'expired'`; a client with a saved outbox is never touched.
     * An integer of 1 or more; anything else, or absent: nothing is ever dropped.
     *
     * A cut is not a unit of time: choose a number no reconnecting tab falls behind by (8 is a good
     * start; 1 is for tests). Turning it on is one-way for a room: once the room dropped an origin,
     * a relay of an older release must not serve it, and turning the option off keeps what clients
     * are told about the writes from before.
     */
    readonly origins?: { readonly afterCuts: number };
  };
  /**
   * The durability promise an `onRow` returned for `row` rejected, or `onRow` threw for it: the
   * room is stalled, exactly as for {@link RelayOptions.onDurabilityFailed}. Fires once per room,
   * for the row whose failure stalled it; a throw from this hook is ignored.
   */
  readonly onRowDurabilityFailed?: (
    room: string,
    row: RelayRow,
    cause: unknown,
  ) => void;
  /**
   * The durability promise for `env` rejected, or `onCommit` threw for it: this room is now
   * stalled and answers nothing further. Fires once per room, for the envelope whose failure
   * stalled it (a throwing hook reports before its throw reaches the caller); a throw from this
   * hook is ignored. Report it and restart the process — there is no in-place recovery, by
   * design.
   */
  readonly onDurabilityFailed?: (
    room: string,
    env: SeqEnvelope,
    cause: unknown,
  ) => void;
  /**
   * Observation of an envelope the relay refused without ejecting anyone; the submitter is
   * told the same thing through a `drop` message. `'duplicate'` is a resend of a version the
   * room's lineage already holds, answered as the acknowledgement it is, so that `drop` waits
   * like the echo, behind everything the room has not released yet; `'schema'` a data shape
   * older than the room's, which waits the same way, since the room's version is committed
   * state; `'seeded'` a marked seed for a room that is not empty, journaled like `'citation'`
   * and `'epoch-bump'`; `'generation'` an envelope written in another room generation;
   * `'order'` a version below the origin's admitted maximum that was never admitted, or one
   * stamped at or below the origin's last admitted stamp (from the cut's `preCutMax` until the
   * origin is admitted in the generation); those last two `drop`s go out at once. None of the
   * senders is malicious. Pure
   * observation, zero semantic effect; fired when the envelope is refused, synchronous and never
   * awaited, like {@link RelayOptions.onCommit}. (`'compacting'` is a host's refusal, never
   * the relay's.)
   */
  readonly onDrop?: (
    room: string,
    env: OpEnvelope,
    reason: Exclude<DropMsg['reason'], 'compacting'>,
  ) => void;
  /**
   * Observation of a rejected hello: an ejected writer knocking again or a hello that
   * {@link RelayOptions.canJoin} refused (`'unauthorized'`), a
   * hello whose request id, origin, instance or schema version is invalid (`'malformed'`), or
   * a client whose proto / policy-version / schema pin is behind the room's. The client
   * already receives the `reject` message; this is the server-side trace for an audit
   * adapter, with `expected` carrying the room's version where one applies. Pure
   * observation; synchronous and never awaited.
   */
  readonly onReject?: (
    room: string,
    ctx: PrincipalCtx,
    reason: RejectMsg['reason'],
    expected?: number,
  ) => void;
  /**
   * Observation of an admitted hello: the server-side record that `origin` (the replica) now
   * speaks for `ctx` (the authenticated principal) in this room — the origin-to-principal
   * binding an audit adapter joins ops against. Fires on EVERY accepted hello, including a
   * reconnect re-asserting an existing binding (dedupe at the adapter). Pure observation;
   * synchronous and never awaited.
   */
  readonly onJoin?: (room: string, ctx: PrincipalCtx, origin: string) => void;
  /**
   * The host's gate at the hello: may this authenticated principal take the seat of `origin` in
   * `room`? Asked at every hello that would take a seat (a first hello, a reconnect, a second
   * hello on one connection), after every other check of the hello has passed and before anything
   * of the join happens. A refusal rejects the hello `'unauthorized'` (told to
   * {@link RelayOptions.onReject}): an earlier seat of the connection and the seat's holder are
   * kept, and nobody else hears of it. A throw reaches the caller of the relay with nothing of the
   * join done. Synchronous. Relay-side only (a direct peer-to-peer room bypasses it); omit it and
   * every authenticated connection may take any seat, so the relay trusts its members not to use
   * each other's origins. It answers and does nothing else: it must not call back into the relay
   * (deliver a frame, disconnect, cut, unload) before it returns, and one that does gets no
   * guarantee.
   */
  readonly canJoin?: (
    ctx: PrincipalCtx,
    room: string,
    origin: string,
  ) => boolean;
  /**
   * ICE servers issued to peer links in every welcome. The function form is called per welcome
   * with the room and the welcomed origin, for minting short-lived TURN credentials. Credentials
   * are only refreshed by a later welcome, so choose a lifetime longer than a session.
   */
  readonly iceServers?:
    | readonly IceServer[]
    | ((room: string, origin: string) => readonly IceServer[]);
};

/** The room's durable state at a commit: what a checkpoint needs to capture. */
export type RoomState = {
  readonly seq: number;
  readonly instance: string;
  /**
   * No envelope was ever admitted in the room's lineage (a refusal does not end it). Persist it
   * with the checkpoint and hand it back through {@link RoomSnapshot.empty}.
   */
  readonly empty: boolean;
  /**
   * The room's retained per-path register state, never a folded value. A thunk because
   * walking every register on every commit is the dominant cost of a room under load and
   * most commits do not checkpoint: call it only when you are about to store one.
   *
   * It reads LIVE state, so it must be called synchronously inside the `onCommit` callback —
   * a call made later would describe a later seq than the envelope it is filed under.
   */
  checkpoint(): readonly RegisterCheckpoint[];
  /** Per-origin envelope-version high-water marks (the maximum of {@link RoomState.ranges}). */
  readonly wm: Readonly<Record<string, number>>;
  /**
   * Per-origin admitted-version ranges: the room's admission evidence. Persist them with the
   * checkpoint and hand them back through {@link RoomSnapshot.ranges}; a room that forgets them
   * re-sequences resends and cannot tell a refused version from a lost one.
   */
  readonly ranges: Readonly<Record<string, readonly VersionRange[]>>;
  /**
   * Per-origin stamp of the highest admitted version in this generation: with the generation's
   * `preCutMax`, what register garbage collection settles against and what the next write of the
   * origin must be stamped above. Persist with the checkpoint; hand back through
   * {@link RoomSnapshot.settled}.
   */
  readonly settled: Readonly<Record<string, Hlc>>;
  /** The room's data shape; restored via {@link Relay.hydrate}. */
  readonly schemaVersion: number;
  /**
   * The current generation, its `firstStamps` and `receipts` as of this commit, without the seed
   * (that is the cut row's; see {@link GenerationState}). Every room carries one, a room that never
   * cut included. Persist it with the checkpoint as it is, never deriving one field from another;
   * hand it back through {@link RoomSnapshot.generation}.
   */
  readonly generation: GenerationState;
  /**
   * Per origin, the highest stamp the room ever held: the next cut's `preCutMax`. It is computed
   * from `settled` and the generation's `preCutMax`, so a checkpoint may leave it out.
   */
  readonly everMax: Readonly<Record<string, Hlc>>;
  /** This generation's journaled refusals, by `origin#version`. */
  readonly refused: Readonly<Record<string, JournaledRefusal>>;
};

/**
 * A persisted room to restore via {@link Relay.hydrate}. A host must store the generation record
 * ({@link RoomState.generation}) whole and `empty` with every checkpoint, and hand both back. A
 * checkpoint without a valid record restores as a new lineage, and a client holding writes it has
 * not seen acknowledged discards every one of them when it joins a new lineage: a host that stores
 * only `seq`, the registers, `wm` and `schemaVersion` discards every client's pending writes at
 * every restart.
 */
export type RoomSnapshot = {
  readonly seq: number;
  /** The retained register state captured at the checkpoint. */
  readonly registers?: readonly RegisterCheckpoint[];
  /** Per-origin envelope-version high-water marks captured at the checkpoint. */
  readonly wm?: Readonly<Record<string, number>>;
  /**
   * Ignored: the instance is restored from {@link RoomSnapshot.generation}, and a checkpoint
   * without a valid generation record restores under a fresh one.
   * @deprecated
   */
  readonly instance?: string;
  /** Restore the persisted schema version (a compacted snapshot is post-migration). */
  readonly schemaVersion?: number;
  /** Journal tail (ascending seq, entries at or below `seq`) enabling those delta answers. */
  readonly journal?: readonly SeqEnvelope[];
  /** Admitted-version ranges captured with the checkpoint (see {@link RoomState.ranges}). Absent
   *  with `wm` present: every version up to the mark is taken as admitted. */
  readonly ranges?: Readonly<Record<string, readonly VersionRange[]>>;
  /** The settled vector captured with the checkpoint (see {@link RoomState.settled}). */
  readonly settled?: Readonly<Record<string, Hlc>>;
  /**
   * The generation record captured with the checkpoint (see {@link RoomState.generation}). It is
   * restored exactly when `lineage` and `instance` are non-empty strings, `index` is a safe
   * integer of 0 or more, `replayBase` a safe integer from 0 to `index`, and `receipts` one list
   * of version ranges per origin, each `[from, to]` of safe integers with `from` from 1 to `to`,
   * and the rest of the record well formed: `seq` a safe integer of 0 or more, `reason` and
   * `policy` known values, `firstStamps` and `preCutMax` one stamp per origin, `extent` one such
   * record per register path key, and where present `floor` 0 or an index below `index`, `passing`
   * one index up to `index` per origin that has receipts; journal entries before its `seq` belong
   * to an earlier generation and are not served, and an entry after it from another generation is
   * an inconsistent checkpoint: hydrate throws. A checkpoint written when the record still carried
   * its seed is read the same: the seed is ignored.
   *
   * Any other checkpoint, one without the record or written by an older protocol included,
   * restores as a new lineage: a fresh lineage and instance at index 0 with replay base 0, its
   * registers, schema version, sequence and `empty`, and nothing of its admission evidence,
   * settled vector, maxima, refusals, receipts or journal. Its registers bound the new
   * lineage instead: per origin, the highest stamp they hold (siblings and watermarks) becomes
   * its `preCutMax` and maxima, they get one full pass with it, and the extent is frozen from what
   * the pass left. Such a room owes one restore row ({@link CutRow}) at the next sequence, handed to `onRow` before the first row or answer the
   * room produces after the restore, never from inside `hydrate`; every welcome and answer of
   * committed state waits for its durability.
   */
  readonly generation?: GenerationState;
  /** See {@link RoomState.everMax}. Stored or left out, the room is the same. */
  readonly everMax?: Readonly<Record<string, Hlc>>;
  /** See {@link RoomState.refused}. */
  readonly refused?: Readonly<Record<string, JournaledRefusal>>;
  /**
   * See {@link RoomState.empty}. Restored true only when stored true and no register holds a live
   * `set`; absent, the room is not empty.
   */
  readonly empty?: boolean;
};

export type RelayConnection = {
  receive(msg: ClientMsg): void;
  disconnect(): void;
};

export type RoomInfo = {
  readonly seq: number;
  /** The room's current generation: what every envelope written into it must carry. */
  readonly instance: string;
  readonly members: number;
  readonly journal: number;
  /**
   * The room holds nothing yet: no write was ever admitted in its lineage and no cut supplied it a
   * document. A refused write does not end it. The same value every welcome carries as `empty`.
   */
  readonly empty: boolean;
  /**
   * A durability promise for this room rejected (or a persistence hook threw), so its release
   * queue has stopped: nothing queued behind the failed head will ever be released, and every
   * new answer queues behind it. The
   * adapter reads this to decide between refusing the room and dropping it (`unload` with
   * `discard`).
   */
  readonly stalled: boolean;
};

export type Relay = {
  /** Attach an authenticated connection. `ctx.writer` is the trusted principal. */
  connect(socket: RelaySocket, ctx: PrincipalCtx): RelayConnection;
  room(name: string): RoomInfo | undefined;
  /**
   * Restore a persisted room before clients join (relay boot, Durable Object wake). Refused
   * (`false`) once the room has state or members: hydrating a live seq space would corrupt
   * it. Load asynchronously at the adapter layer, then hydrate synchronously. Journal entries
   * before the first one stamped {@link MESH_PROTO_VERSION} are dropped (written before an
   * upgrade, they fold differently), then the newest `journalLimit` are kept; a checkpoint
   * restored as a new lineage keeps no journal. A hello that names the room's instance is answered
   * up to date at `room.seq`; BEHIND the room (`msg.seq < room.seq`) it is answered with deltas
   * exactly when the kept journal is non-empty and `msg.seq >= firstKept.seq - 1` (the last
   * dropped seq itself still gets the kept suffix as deltas). Every other hello, one naming
   * another instance or none, one without a `seq`, or one ahead of the room, is answered with a
   * snapshot. A hydrated room is never evicted by the relay: it stays in memory until
   * {@link Relay.unload} drops it. PRECONDITION, not
   * validated: protocol versions only rise along a journal (an upgrade is monotone), so old-proto
   * entries form a prefix; an old entry after a current one would be kept and served.
   */
  hydrate(name: string, snapshot: RoomSnapshot): boolean;
  /**
   * Drop a quiescent room from memory, so a relay holding thousands of them keeps only the ones
   * somebody is in. The ADAPTER promises everything the room holds is already on its substrate —
   * the relay cannot know what a journal has written — and promises to hydrate it from that
   * substrate before serving the name again: a fresh room under a persisted name seeds a new
   * sequence space into an old history, and the two then read as one.
   *
   * The relay evicts on its own only a room the host knows nothing of: no members, empty, at
   * schema version 0, nobody ejected, never hydrated, and no row ever handed to the host. Every
   * other room, an empty one that only refused or was hydrated included, stays in memory until the
   * host calls this, so a host that serves many rooms calls it for each room that has gone quiet.
   *
   * Refused (`false`) for a room with members, or with messages its release queue has not let go
   * of yet, so no client is dropped mid-answer; and for a name this relay is not holding.
   *
   * `discard` is the one exception, for a room whose release queue has STALLED on a rejected
   * durability promise: the adapter knows its substrate refused the write (a lost head, a row
   * that already existed) and that the substrate, not this memory, holds the truth. Nothing queued
   * behind the failed head was ever acknowledged, so dropping it loses nothing a client is not
   * already holding to resend. Still refused with members present, and for a queue that is merely
   * pending rather than stalled — a promise that may yet resolve is not the adapter's to throw
   * away.
   */
  unload(name: string, options?: { readonly discard?: boolean }): boolean;
  /**
   * Cut the room's generation: a new instance, register state reset to the seed, admission
   * evidence and journaled refusals cleared, receipts kept, every member re-welcomed with the
   * seed once the cut row is durable. `compaction` and `consensus` seed from the retained state
   * ({@link RegisterStore.compactionSeed}) and replay tails; `migration` and `rollback` take the
   * supplied seed and discard them. False for a room this relay does not hold, a stalled room, a
   * room (or a supplied seed) whose root register holds no live `set`, or a missing seed. Throws
   * for `compaction` or `consensus` without `policy.verifyCitations`.
   */
  cut(
    name: string,
    options: {
      readonly reason: Exclude<GenerationReason, 'genesis' | 'restore'>;
      readonly seed?: readonly RegisterCheckpoint[];
    },
  ): boolean;
};

/**
 * An ordered hold on the room's outbound document traffic. Each queued item releases only
 * after its own durability promise settles and after every item queued ahead of it, so what
 * a connection reads is always a prefix of what the adapter has confirmed. An item with no
 * promise releases as soon as it reaches the head — and, when nothing is owed, at once, which
 * is the whole behaviour of a relay whose adapter stores synchronously.
 */
type Release = {
  /** An answer with no durability of its own: released behind everything queued ahead of it. */
  submit(run: () => void): void;
  /**
   * Takes the next place for an answer whose content is already captured, before callbacks that
   * may queue more run. Nothing at or behind the place is released until it is filled.
   */
  hold(): (run: () => void) => void;
  /**
   * Takes the next place for a row whose persistence hook is about to run, so whatever the hook
   * submits re-entrantly queues behind the row. Nothing at or behind the place is released until
   * `fill` names what the row releases and its durability promise. `fail` is a hook that threw:
   * the room stalls at once and the failure is reported now.
   */
  reserve(held: SeqEnvelope | RelayRow): {
    fill(run: () => void, done?: Promise<void>): void;
    fail(cause: unknown): void;
  };
  /** Something is queued or in flight: a fresh answer must queue behind it. */
  busy(): boolean;
  /** A row's durability failed; the queue will never drain on its own again. */
  stalled(): boolean;
  /** Drops everything queued without releasing it. Only meaningful once stalled. Answers how many. */
  discard(): number;
};

const createRelease = (
  onFail: (held: SeqEnvelope | RelayRow, cause: unknown) => void,
): Release => {
  type Item = {
    run: () => void;
    /** A reserved row's durability promise, with the row it is reported under. */
    owed?: {
      readonly done: Promise<void>;
      readonly held: SeqEnvelope | RelayRow;
    };
    /** Reserved and not filled yet: the drain stops here. */
    open?: boolean;
  };
  const queue: Item[] = [];
  let stalled = false;
  let draining = false;

  /** The first failure stalls the room and is reported; any later one is not. */
  const stall = (held: SeqEnvelope | RelayRow, cause: unknown): void => {
    if (stalled) return;
    stalled = true;
    try {
      onFail(held, cause);
    } catch {
      // an observer's throw never replaces the cause nor escapes the drain
    }
  };

  const drain = async (): Promise<void> => {
    if (draining) return;
    draining = true;
    try {
      while (!stalled && queue.length > 0) {
        const head = queue[0];
        if (head.open) break;
        if (head.owed) {
          try {
            await head.owed.done;
          } catch (cause) {
            stall(head.owed.held, cause);
            break;
          }
          // a hook behind this row threw while it was awaited: nothing more leaves
          if (stalled) break;
        }
        queue.shift();
        // an adapter that throws on send is its own bug; it must not stall every later release
        try {
          head.run();
        } catch {
          // deliberately swallowed: the item was released, its delivery is the adapter's
        }
      }
    } finally {
      draining = false;
    }
  };

  return {
    submit: (run) => {
      if (!stalled && !draining && queue.length === 0) {
        // a socket may re-enter the relay from inside `run`: that release queues behind this one
        draining = true;
        try {
          run();
        } catch {
          // the adapter's send bug, swallowed here exactly as in the drain
        } finally {
          draining = false;
          if (queue.length > 0) void drain();
        }
        return;
      }
      queue.push({ run });
      if (!stalled) void drain();
    },
    hold: () => {
      const item: Item = { run: () => undefined, open: true };
      queue.push(item);
      return (run) => {
        item.run = run;
        item.open = false;
        if (!stalled) void drain();
      };
    },
    reserve: (held) => {
      const item: Item = { run: () => undefined, open: true };
      queue.push(item);
      return {
        fill: (run, done) => {
          // observed now, so a rejection behind an unsettled head is never unhandled; the drain
          // still reads it when it gets there
          void done?.catch(() => undefined);
          item.run = run;
          if (done) item.owed = { done, held };
          item.open = false;
          if (!stalled) void drain();
        },
        fail: (cause) => {
          item.open = false;
          stall(held, cause);
        },
      };
    },
    busy: () => draining || queue.length > 0,
    stalled: () => stalled,
    discard: () => {
      const dropped = queue.length;
      queue.length = 0;
      return dropped;
    },
  };
};

type Member = {
  readonly socket: RelaySocket;
  readonly ctx: PrincipalCtx;
  origin: string;
  /** Set by a `'connection'`-scoped ejection: this connection is done in this room. */
  ejected: boolean;
  /** Declared ready for a consensus cut in the current generation; never persisted. */
  ready: boolean;
  /** Its origin has no saved outbox. */
  readonly passing: boolean;
};

/**
 * The immutable part of the current generation (first stamps and receipts live on the room). The
 * seed is not held: once the registers are loaded from it and `extent` frozen, only the cut row
 * and the cut's own re-welcome carry it, and both are written at the cut.
 */
type Head = {
  readonly seq: number;
  readonly index: number;
  readonly replayBase: number;
  readonly reason: GenerationReason;
  readonly policy: TailPolicy;
  readonly extent: Readonly<Record<string, Readonly<Record<string, Hlc>>>>;
  readonly preCutMax: Readonly<Record<string, Hlc>>;
};
const GENESIS: Head = {
  seq: 0,
  index: 0,
  replayBase: 0,
  reason: 'genesis',
  policy: 'discard',
  extent: {},
  preCutMax: {},
};

type Bucket = { tokens: number; last: number };

type Room = {
  seq: number;
  instance: string;
  /** Minted with the room, kept by every cut. */
  lineage: string;
  /** No envelope was ever admitted in this lineage. */
  empty: boolean;
  /** The host was handed a row for this room, or hydrated it: it is never evicted. */
  known: boolean;
  schemaVersion: number;
  registers: RegisterStore;
  /** Admitted versions per origin: the admission evidence. */
  ranges: Map<string, Ranges>;
  /** Per origin, the stamp of the highest admitted version in this generation. */
  settled: Map<string, Hlc>;
  head: Head;
  firstStamps: Map<string, Hlc>;
  /** Stored maxima above what the rest of the checkpoint says of their origin; mostly none. */
  storedMax: Map<string, Hlc>;
  receipts: Map<string, Ranges>;
  /** Passing origins the room holds receipts of: the generation each was last admitted in. */
  passing: Map<string, number>;
  /** The `floor` every welcome carries. */
  floor: number;
  refused: Map<string, JournaledRefusal>;
  /** A restore row owed by a hydrate: handed to the host before the room's next row or answer. */
  restore?: () => void;
  /** Over the soft budget: cut at the next commit that finds nothing in flight. */
  softDue: boolean;
  /** The percent of the hard budget the last notice carried: a commit that keeps it sends none. */
  noticed?: number;
  /** When the room's previous admitted commit arrived (`opt.now`): what makes a commit quiet. */
  lastCommit?: number;
  journal: SeqEnvelope[];
  members: Set<Member>;
  presence: Map<string, { peer: PresenceState; by: Member }>;
  ejected: Set<string>;
  buckets: Map<string, Bucket>;
  /** Holds outbound document traffic behind the adapter's durability confirmations. */
  release: Release;
};

const isId = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isCount = (v: unknown): v is number =>
  Number.isSafeInteger(v) && (v as number) >= 0;
const isRangeList = (v: unknown): boolean =>
  Array.isArray(v) &&
  v.every(
    (r) =>
      Array.isArray(r) &&
      r.length === 2 &&
      isCount(r[0]) &&
      isCount(r[1]) &&
      r[0] >= 1 &&
      r[0] <= r[1],
  );
const isRecordOf =
  (item: (v: unknown) => boolean) =>
  (v: unknown): boolean =>
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.values(v).every(item);
/** The stamp shape `validateEnvelope` accepts: finite `p` and `l`. */
const isStamp = (h: unknown): boolean =>
  typeof h === 'object' &&
  h !== null &&
  Number.isFinite((h as { p?: unknown }).p) &&
  Number.isFinite((h as { l?: unknown }).l);
/** One list of version ranges per origin: the receipts of a lineage. */
const isReceipts = isRecordOf(isRangeList);
const isStamps = isRecordOf(isStamp);
const isExtent = isRecordOf(isStamps);
const isAges = isRecordOf(isCount);
const REASONS: readonly unknown[] = [
  'genesis',
  'migration',
  'compaction',
  'rollback',
  'consensus',
  'restore',
] satisfies readonly GenerationReason[];
const POLICIES: readonly unknown[] = [
  'discard',
  'replay',
] satisfies readonly TailPolicy[];
/**
 * A stored generation record names its lineage only when every part `hydrate` restores from it
 * is well formed: the four generation fields, `seq`, `reason`, `policy`, `extent`, `preCutMax`,
 * `firstStamps` and `receipts`, and `floor` and `passing` where it has them.
 */
const hasGenerationFields = (g: GenerationState): boolean => {
  const {
    lineage,
    instance,
    index,
    replayBase,
    seq,
    reason,
    policy,
    extent,
    preCutMax,
    firstStamps,
    receipts,
    floor,
    passing,
  } = g as {
    readonly [field: string]: unknown;
  };
  return (
    isId(lineage) &&
    isId(instance) &&
    isCount(index) &&
    isCount(replayBase) &&
    replayBase <= index &&
    isCount(seq) &&
    REASONS.includes(reason) &&
    POLICIES.includes(policy) &&
    isExtent(extent) &&
    isStamps(preCutMax) &&
    isStamps(firstStamps) &&
    isReceipts(receipts) &&
    (floor === undefined ||
      (isCount(floor) && (floor === 0 || floor < index))) &&
    (passing === undefined ||
      (isAges(passing) &&
        Object.entries(passing as Record<string, number>).every(
          ([o, generation]) =>
            generation <= index && Object.hasOwn(receipts as object, o),
        )))
  );
};

const mintId = (): string => {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  if (c?.getRandomValues)
    return Array.from(c.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
  return Date.now().toString(36) + Math.random().toString(36).substring(2);
};

/**
 * The reference relay core: room-scoped sequencing, journal + register-state compaction, the
 * tri-state join answer, presence fan-out, and tripwire policy enforcement. Pure over
 * injected sockets — runs identically under ws, Bun, a Durable Object, or an in-memory test
 * pair. The relay RETAINS ops (per-path registers, the same pure ingest rules every client
 * runs) but never resolves them: conflict resolution is client-configured policy, so a relay
 * that folded values would seed late joiners into permanent divergence from established
 * peers. Snapshots therefore ship register state, never a value tree. It also never mints
 * identity: `writer` comes from the adapter's auth.
 *
 * Room-initialization contract: a room is EMPTY until the first envelope is admitted in its
 * lineage, and every welcome says so. A client that finds it empty SEEDS it with a marked envelope
 * (`seed: true`, one root `set`), so the room's register state is complete (joiners hydrate from
 * it). The relay admits one seed per lineage: a marked seed for a room that is no longer empty is
 * answered `'seeded'`, journaled like a refused citation, and its sender stays in the room.
 */
export function createRelay(opt: RelayOptions = {}): Relay {
  const armed = !!opt.compaction?.budget || !!opt.compaction?.consensus;
  if (armed && !opt.policy?.verifyCitations) {
    throw new Error(
      'mesh relay: compaction cuts need policy.verifyCitations — without the citation gate a cut lets a dropped write replay',
    );
  }
  const rooms = new Map<string, Room>();
  const policyVersion = opt.policyVersion ?? 0;
  const journalLimit = opt.journalLimit ?? 1000;
  /** The newest `journalLimit` entries (`slice(-0)` would keep everything: a limit of 0 keeps none). */
  const keepTail = <E>(journal: E[]): E[] =>
    journalLimit > 0 ? journal.slice(-journalLimit) : [];
  const afterCuts = opt.compaction?.origins?.afterCuts;
  const originLimit =
    afterCuts !== undefined && Number.isInteger(afterCuts) && afterCuts >= 1
      ? afterCuts
      : undefined;
  if (afterCuts !== undefined && originLimit === undefined)
    console.warn(
      `mesh relay: compaction.origins.afterCuts has to be an integer of 1 or more, and is ${String(afterCuts)}. No origin is dropped.`,
    );
  const maxOps = opt.limits?.maxOpsPerEnvelope ?? 1024;
  const rate = opt.limits?.maxEnvelopesPerSecond;
  const iceFor = (room: string, origin: string) => {
    const ice = opt.iceServers;
    const servers = typeof ice === 'function' ? ice(room, origin) : ice;
    return servers ? { ice: servers } : {};
  };
  const now = opt.now ?? Date.now;
  const ejection = opt.ejection ?? 'writer';

  const roomOf = (name: string): Room => {
    let room = rooms.get(name);
    if (!room) {
      room = {
        seq: 0,
        instance: mintId(),
        lineage: mintId(),
        empty: true,
        known: false,
        schemaVersion: 0,
        registers: createRegisterStore(),
        ranges: new Map(),
        settled: new Map(),
        head: GENESIS,
        firstStamps: new Map(),
        storedMax: new Map(),
        receipts: new Map(),
        passing: new Map(),
        floor: 0,
        refused: new Map(),
        softDue: false,
        journal: [],
        members: new Set(),
        presence: new Map(),
        ejected: new Set(),
        buckets: new Map(),
        release: createRelease((held, cause) => {
          if ('kind' in held) opt.onRowDurabilityFailed?.(name, held, cause);
          else opt.onDurabilityFailed?.(name, held, cause);
        }),
      };
      rooms.set(name, room);
    }
    return room;
  };

  const maybeEvictEmpty = (name: string): void => {
    const room = rooms.get(name);
    if (
      room &&
      room.members.size === 0 &&
      room.empty &&
      room.schemaVersion === 0 &&
      room.ejected.size === 0 &&
      !room.known
    ) {
      rooms.delete(name);
    }
  };

  /** One socket's send inside a fan-out: a socket that throws is skipped, never the others. */
  const deliver = (socket: RelaySocket, msg: ServerMsg): void => {
    try {
      socket.send(msg);
    } catch {
      // the adapter's bug on that connection; the rest of the fan-out still goes out
    }
  };

  const broadcast = (room: Room, msg: ServerMsg, except?: Member): void => {
    for (const member of room.members) {
      if (member !== except) deliver(member.socket, msg);
    }
  };

  const drop = (name: string, room: Room, member: Member): void => {
    detach(name, room, member);
    left(name, room);
  };
  const detach = (name: string, room: Room, member: Member): void => {
    room.members.delete(member);
    dropPresence(name, room, member);
    broadcast(room, {
      t: 'member',
      room: name,
      origin: member.origin,
      gone: true,
    });
    member.socket.close?.();
  };
  /** A member left: the census may now be unanimous. */
  const left = (name: string, room: Room): void => {
    notice(name, room);
    census(name, room);
  };

  const eject = (
    name: string,
    room: Room,
    member: Member,
    violation: PolicyViolation,
  ): void => {
    const writer = member.ctx.writer;
    // a rule that threw has said nothing of the writer, so it never bans one
    const scope = violation.detail === 'threw' ? 'connection' : ejection;
    const notice = {
      t: 'eject',
      room: name,
      writer,
      reason: violation.reason,
    } as const;
    // marked first, so a hello the hook sends is refused; the host hears before anyone else, and a
    // throw from it still lets the ejection complete
    if (scope === 'writer') room.ejected.add(writer);
    else member.ejected = true;
    try {
      opt.onViolation?.(name, violation);
    } finally {
      if (scope === 'writer') {
        broadcast(room, notice);
        // every connection goes before the census runs, so a cut never re-welcomes one of them
        for (const held of [...room.members]) {
          if (held.ctx.writer === writer) detach(name, room, held);
        }
        left(name, room);
      } else {
        // Only the offender learns of the ejection: the same writer's other connections would
        // read a broadcast `eject` naming their writer as their own and go terminal with it.
        member.socket.send(notice);
        drop(name, room, member);
        maybeEvictEmpty(name);
      }
    }
  };

  const dropPresence = (name: string, room: Room, member: Member): void => {
    const entry = room.presence.get(member.origin);
    if (!entry || entry.by !== member) return;
    room.presence.delete(member.origin);
    broadcast(room, {
      t: 'presence',
      room: name,
      peer: entry.peer,
      gone: true,
    });
  };

  const overRate = (room: Room, writer: string): boolean => {
    if (!rate) return false;
    const at = now();
    let bucket = room.buckets.get(writer);
    if (!bucket) {
      bucket = { tokens: rate * 2, last: at };
      room.buckets.set(writer, bucket);
    }
    bucket.tokens = Math.min(
      rate * 2,
      bucket.tokens + ((at - bucket.last) / 1000) * rate,
    );
    bucket.last = at;
    if (bucket.tokens < 1) return true;
    bucket.tokens -= 1;
    return false;
  };

  // built as own properties, never by assignment: an origin named `__proto__` stays a key
  const wmOf = (room: Room): Record<string, number> =>
    Object.fromEntries([...room.ranges].map(([o, r]) => [o, r.max()]));
  const rangesRecord = (room: Room): Record<string, readonly VersionRange[]> =>
    Object.fromEntries([...room.ranges].map(([o, r]) => [o, r.toJSON()]));
  const settledRecord = (room: Room): Record<string, Hlc> =>
    Object.fromEntries(room.settled);
  /**
   * Per origin, the stamp nothing new can be admitted at or below: the later of the generation's
   * `preCutMax` and the settled stamp. Collection settles against it and the stamp gate reads it.
   */
  const boundOf = (room: Room): Record<string, Hlc> => {
    const out = new Map(Object.entries(room.head.preCutMax));
    for (const [origin, h] of room.settled) {
      const pre = out.get(origin);
      if (!pre || !stampLte(h, pre)) out.set(origin, h);
    }
    return recordOf(out);
  };
  /**
   * Per origin, the highest stamp the room ever held. No count of its own is kept: stamps rise with
   * versions, so the bound is that stamp.
   */
  const everMaxOf = (room: Room): Map<string, Hlc> => {
    const out = new Map(Object.entries(boundOf(room)));
    for (const [origin, h] of room.storedMax) {
      const cur = out.get(origin);
      if (!cur || !stampLte(h, cur)) out.set(origin, h);
    }
    return out;
  };
  const lastStampOf = (room: Room, origin: string): Hlc | undefined => {
    const done = room.settled.get(origin);
    const pre = Object.hasOwn(room.head.preCutMax, origin)
      ? room.head.preCutMax[origin]
      : undefined;
    if (!done) return pre;
    return pre && stampLte(done, pre) ? pre : done;
  };
  /**
   * Per origin, the highest stamp among the room's maxima and what entered, siblings and
   * watermarks alike: registers that enter without the evidence that judged them bound every
   * origin that left a trace in them.
   */
  const enteringMax = (
    everMax: ReadonlyMap<string, Hlc>,
    entering: readonly RegisterCheckpoint[],
  ): Map<string, Hlc> => {
    const out = new Map(everMax);
    const raise = (origin: string, h: Hlc): void => {
      const cur = out.get(origin);
      if (!cur || !stampLte(h, cur)) out.set(origin, h);
    };
    for (const r of entering) {
      for (const x of r.siblings) raise(x.origin, x.hlc);
      for (const [origin, h] of Object.entries(r.water)) raise(origin, h);
    }
    return out;
  };
  /** The origins with a trace in registers: a sibling, or a watermark entry. */
  const tracedIn = (registers: readonly RegisterCheckpoint[]): Set<string> => {
    const out = new Set<string>();
    for (const r of registers) {
      for (const s of r.siblings) out.add(s.origin);
      for (const origin of Object.keys(r.water)) out.add(origin);
    }
    return out;
  };

  const recordOf = (m: ReadonlyMap<string, Hlc>): Record<string, Hlc> =>
    Object.fromEntries(m);
  const receiptsRecord = (room: Room): Receipts =>
    Object.fromEntries([...room.receipts].map(([o, r]) => [o, r.toJSON()]));
  const coverCtx = (room: Room): CoverContext => ({
    extent: room.head.extent,
    preCutMax: room.head.preCutMax,
    firstStamp: (origin) => room.firstStamps.get(origin),
    settled: (origin) => room.settled.get(origin),
  });
  const generationOf = (room: Room): GenerationState => ({
    instance: room.instance,
    lineage: room.lineage,
    replayBase: room.head.replayBase,
    seq: room.head.seq,
    index: room.head.index,
    reason: room.head.reason,
    policy: room.head.policy,
    extent: room.head.extent,
    preCutMax: room.head.preCutMax,
    firstStamps: recordOf(room.firstStamps),
    receipts: receiptsRecord(room),
    floor: room.floor,
    passing: Object.fromEntries(room.passing),
  });
  const stateOf = (room: Room): RoomState => ({
    seq: room.seq,
    instance: room.instance,
    empty: room.empty,
    checkpoint: () => room.registers.checkpoint(),
    wm: wmOf(room),
    ranges: rangesRecord(room),
    settled: settledRecord(room),
    schemaVersion: room.schemaVersion,
    generation: generationOf(room),
    everMax: recordOf(everMaxOf(room)),
    refused: Object.fromEntries(room.refused),
  });
  /** What every welcome carries besides its body, read now. */
  const welcomeOf = (room: Room) =>
    ({
      seq: room.seq,
      instance: room.instance,
      lineage: room.lineage,
      index: room.head.index,
      replayBase: room.head.replayBase,
      floor: room.floor,
      empty: room.empty,
      schemaVersion: room.schemaVersion,
    }) as const;
  /**
   * What a snapshot welcome carries besides its registers, whose origins are `inRegisters`; read
   * now, per origin it is sent to. Of the origins that ever wrote it names the ones somebody can
   * still ask for: its own receipts, and `preCutMax` of its own and of every origin with a trace in
   * what it sends.
   */
  const snapshotsOf = (room: Room, inRegisters: ReadonlySet<string>) => {
    const { preCutMax, extent } = room.head;
    // an origin the extent names can still be cited after its last trace left the registers
    const traced = new Set(inRegisters);
    for (const byOrigin of Object.values(extent))
      for (const origin of Object.keys(byOrigin)) traced.add(origin);
    const tracedMax = Object.fromEntries(
      Object.entries(preCutMax).filter(([origin]) => traced.has(origin)),
    );
    const shared = {
      mode: 'snapshot',
      wm: wmOf(room),
      index: room.head.index,
      reason: room.head.reason,
      policy: room.head.policy,
      extent,
      firstStamps: recordOf(room.firstStamps),
      ranges: rangesRecord(room),
      settled: settledRecord(room),
    } as const;
    return (origin: string) => {
      const own = room.receipts.get(origin);
      return {
        ...shared,
        preCutMax:
          Object.hasOwn(preCutMax, origin) && !traced.has(origin)
            ? { ...tracedMax, [origin]: preCutMax[origin] }
            : tracedMax,
        receipts: own ? { [origin]: own.toJSON() } : {},
      } as const;
    };
  };
  /** The rootedness precondition of a cut that keeps dots: the root register holds a live `set`. */
  const rooted = (registers: RegisterStore): boolean =>
    registers.siblings([]).some((s) => s.kind === 'set');
  /** Does any register hold a live `set`? */
  const holdsValue = (registers: RegisterStore): boolean =>
    registers
      .checkpoint()
      .some((r) => registers.siblings(r.path).some((s) => s.kind === 'set'));
  /** The count as whole percent of the hard budget: the notice cadence after a commit. */
  const percentOf = (room: Room, count: number): number => {
    const hard = hardBudget(room);
    return hard > 0 ? Math.floor((100 * count) / hard) : count;
  };
  const hardBudget = (room: Room): number => {
    const b = opt.compaction?.budget;
    return b ? Math.max(b.floor, b.factor * room.registers.keptRegisters()) : 0;
  };

  /** Broadcast the room's compaction state, ordered behind the document traffic it describes. */
  const notice = (name: string, room: Room): void => {
    if (!armed) return;
    const count = room.registers.droppableTombstones();
    room.noticed = percentOf(room, count);
    const msg: ServerMsg = {
      t: 'compaction',
      room: name,
      count,
      budget: hardBudget(room),
      ready: [...room.members].filter((m) => m.ready).map((m) => m.origin),
    };
    queueOf(room).submit(() => broadcast(room, msg));
  };

  /**
   * The room's release queue, with the restore row a hydrate owes placed in it first: whatever
   * the caller queues next waits behind that row's durability.
   */
  const queueOf = (room: Room): Release => {
    const owed = room.restore;
    if (owed) {
      room.restore = undefined;
      owed();
    }
    return room.release;
  };

  /**
   * Runs a persistence hook in a release place taken before it, so whatever the hook causes
   * re-entrantly is released behind its row. A hook that throws has failed the row's durability:
   * the room stalls before the throw reaches the caller, and the failure is reported then.
   * Answers the fill for what the row releases.
   */
  const persist = (
    room: Room,
    held: SeqEnvelope | RelayRow,
    hook: () => void | Promise<void>,
  ): ((run: () => void) => void) => {
    const slot = queueOf(room).reserve(held);
    room.known = true;
    let done: void | Promise<void>;
    try {
      done = hook();
    } catch (cause) {
      slot.fail(cause);
      throw cause;
    }
    return (run) => slot.fill(run, done ?? undefined);
  };

  /**
   * The cut itself, synchronous so no admission falls between capture and boundary: capture the
   * seed, mint the instance, freeze extent and preCutMax, reset registers to the seed (its
   * baselines ride along), clear admission evidence, refusals and readiness; receipts and the
   * logical sequence carry on, but for the passing origins silent for longer than the limit. `row`
   * is the migration envelope that is itself the cut row.
   * Answers the document half of the cut's welcome for each member present at the cut.
   */
  const cutRoom = (
    room: Room,
    reason: Exclude<GenerationReason, 'genesis' | 'restore'>,
    supplied: readonly RegisterCheckpoint[] | undefined,
    row?: SeqEnvelope,
  ) => {
    const replay = reason === 'compaction' || reason === 'consensus';
    const dropped = room.registers.droppableTombstones();
    const entering = replay
      ? room.registers.compactionSeed()
      : (supplied ?? []);
    const preCutMax = enteringMax(everMaxOf(room), entering);
    room.instance = mintId();
    // a supplied seed is a document: the lineage is no longer empty
    if (!replay) room.empty = false;
    room.registers.reset();
    room.registers.load(entering);
    // nothing at or below `preCutMax` can be admitted any more, so the seed keeps live values only
    room.registers.settle(recordOf(preCutMax));
    const seed = room.registers.checkpoint();
    const index = room.head.index + 1;
    const inSeed = tracedIn(seed);
    // an origin admitted in the generation this cut closes is as young as that generation
    for (const origin of room.passing.keys())
      if (room.ranges.has(origin)) room.passing.set(origin, room.head.index);
    if (originLimit !== undefined) {
      for (const [origin, last] of [...room.passing]) {
        if (last >= index - originLimit || inSeed.has(origin)) continue;
        room.receipts.delete(origin);
        preCutMax.delete(origin);
        room.passing.delete(origin);
        // only a room that dropped an origin stops answering for the clients that were away
        room.floor = Math.max(room.floor, index - originLimit);
      }
      // an origin with a stamp and no receipts came from a document the host gave. It stays: its
      // client can still hold the write that document showed, and nothing would tell it
    }
    room.ranges.clear();
    room.settled.clear();
    room.firstStamps.clear();
    room.refused.clear();
    room.storedMax.clear();
    for (const m of room.members) m.ready = false;
    room.softDue = false;
    room.head = {
      seq: row ? row.seq : ++room.seq,
      index,
      replayBase: replay ? room.head.replayBase : index,
      reason,
      policy: replay ? 'replay' : 'discard',
      extent: extentOf(seed),
      preCutMax: recordOf(preCutMax),
    };
    room.journal = row ? [row] : [];
    const welcome = welcomeOf(room);
    const snapshotFor = snapshotsOf(room, inSeed);
    const docs = new Map(
      [...room.members].map((m) => [
        m,
        { ...welcome, ...snapshotFor(m.origin), seed } as const,
      ]),
    );
    return { docs, seed, dropped };
  };
  /** The re-welcome after a cut: the seed and the record to every member present at the cut. */
  const rewelcome =
    (name: string, room: Room, cut: ReturnType<typeof cutRoom>) => (): void => {
      for (const [member, doc] of cut.docs) {
        if (!room.members.has(member) || member.ejected) continue;
        deliver(member.socket, {
          t: 'welcome',
          room: name,
          ...doc,
          peers: [...room.presence.values()].map((e) => e.peer),
          members: [...room.members]
            .filter((m) => m !== member)
            .map((m) => m.origin),
          ...iceFor(name, member.origin),
        });
      }
    };
  /** A cut with no envelope behind it: its own row, persisted before the re-welcome. */
  const cutNow = (
    name: string,
    room: Room,
    reason: Exclude<GenerationReason, 'genesis' | 'restore'>,
    seed?: readonly RegisterCheckpoint[],
  ): void => {
    // an owed restore row describes the room before this cut, so it is handed over first
    queueOf(room);
    const cut = cutRoom(room, reason, seed);
    const row: CutRow = {
      kind: 'cut',
      seq: room.head.seq,
      record: { ...generationOf(room), seed: cut.seed },
      dropped: cut.dropped,
    };
    const release = persist(room, row, () =>
      opt.onRow?.(name, row, stateOf(room)),
    );
    release(rewelcome(name, room, cut));
    notice(name, room);
  };

  /** Census: every connected member declared ready in this generation ⇒ a consensus cut. */
  const census = (name: string, room: Room): void => {
    if (!opt.compaction?.consensus || room.release.stalled()) return;
    const members = [...room.members].filter(
      (m) => !m.ejected && !room.ejected.has(m.ctx.writer),
    );
    if (
      !members.length ||
      !members.every((m) => m.ready) ||
      !rooted(room.registers)
    )
      return;
    cutNow(name, room, 'consensus');
  };
  /** The tombstone budget after a commit: hard ⇒ cut now; soft ⇒ cut after a quiet commit. */
  const budget = (name: string, room: Room, quiet: boolean): void => {
    if (
      !opt.compaction?.budget ||
      room.release.stalled() ||
      !rooted(room.registers)
    )
      return;
    const count = room.registers.droppableTombstones();
    const hard = hardBudget(room);
    if (count > hard / 2) room.softDue = true;
    if (count > hard || (room.softDue && quiet))
      cutNow(name, room, 'compaction');
    else if (room.noticed !== percentOf(room, count)) notice(name, room);
  };

  // a rule that throws has not allowed the write: it is refused, and the host is told of the error
  const policyThrew = (
    name: string,
    rule: Parameters<NonNullable<RelayOptions['onPolicyError']>>[2],
    error: unknown,
  ): void => {
    try {
      if (opt.onPolicyError) opt.onPolicyError(name, error, rule);
      else
        console.error(
          `[@mmstack/mesh-protocol] the room policy's ${rule} threw for a write in room ${JSON.stringify(name)}: the write is refused.`,
          error,
        );
    } catch {
      // the host's own failure changes nothing
    }
  };
  const allows = (
    name: string,
    rule: Parameters<typeof policyThrew>[1],
    ask: () => boolean | undefined,
    threw?: () => void,
  ): boolean => {
    try {
      return !!ask();
    } catch (error) {
      threw?.();
      policyThrew(name, rule, error);
      return false;
    }
  };
  const judge = (
    name: string,
    env: OpEnvelope,
    ctx: PrincipalCtx,
    info: PolicyRoomInfo,
  ): PolicyViolation | null => {
    const policy = opt.policy;
    let didThrow = false;
    const threw = (): void => void (didThrow = true);
    const violation = checkEnvelope(
      policy && {
        canWrite: (...a) =>
          !policy.canWrite ||
          allows(name, 'canWrite', () => policy.canWrite?.(...a), threw),
        validate: (...a) =>
          !policy.validate ||
          allows(name, 'validate', () => policy.validate?.(...a), threw),
      },
      env,
      ctx,
      name,
      info,
    );
    return violation && didThrow
      ? { ...violation, detail: 'threw' }
      : violation;
  };
  const migrationDenied = (
    ctx: PrincipalCtx,
    name: string,
    change: Parameters<NonNullable<OpPolicy['canMigrate']>>[2],
  ): PolicyViolation | null => {
    const policy = opt.policy;
    if (!policy?.canMigrate) return null;
    let didThrow = false;
    const isAllowed = allows(
      name,
      'canMigrate',
      () => policy.canMigrate?.(ctx, name, change),
      () => (didThrow = true),
    );
    if (isAllowed) return null;
    return {
      writer: ctx.writer,
      reason: 'can-migrate',
      ...(didThrow ? { detail: 'threw' } : {}),
    };
  };

  /**
   * The admission gate after the refusals that eject nobody: an epoch raised past the room's
   * baseline by a writer the policy does not allow, then a cite the generation does not cover.
   * Refused, never ejected: an honest writer lands the refusal as a conflict.
   */
  const gate = (
    name: string,
    room: Room,
    env: OpEnvelope,
    ctx: PrincipalCtx,
    info: PolicyRoomInfo,
  ): JournaledRefusal | null => {
    const policy = opt.policy;
    if (policy?.canBump) {
      for (const op of env.ops) {
        if (
          op.epoch > room.registers.maxEpoch(op.path) &&
          !allows(name, 'canBump', () =>
            policy.canBump?.(ctx, op.path, op.epoch, name, info),
          )
        ) {
          return 'epoch-bump';
        }
      }
    }
    if (policy?.verifyCitations) {
      const cover = coverCtx(room);
      for (const op of env.ops) {
        for (const c of op.cites) {
          // a self-citation of this very envelope's dot is ignored at ingest (born-dead guard)
          if (
            c.origin === env.origin &&
            c.hlc.p === env.hlc.p &&
            c.hlc.l === env.hlc.l
          )
            continue;
          if (!admits(room.registers, cover, op.path, c)) return 'citation';
        }
      }
    }
    return null;
  };

  return {
    room: (name) => {
      const room = rooms.get(name);
      return room
        ? {
            seq: room.seq,
            instance: room.instance,
            members: room.members.size,
            journal: room.journal.length,
            empty: room.empty,
            stalled: room.release.stalled(),
          }
        : undefined;
    },
    unload: (name, options) => {
      const room = rooms.get(name);
      if (!room || room.members.size > 0) return false;
      if (room.release.busy()) {
        if (options?.discard !== true || !room.release.stalled()) return false;
        room.release.discard();
      }
      rooms.delete(name);
      return true;
    },
    cut: (name, options) => {
      const room = rooms.get(name);
      if (!room || room.release.stalled()) return false;
      const replay =
        options.reason === 'compaction' || options.reason === 'consensus';
      if (replay && !opt.policy?.verifyCitations) {
        throw new Error(
          `mesh relay: a ${options.reason} cut needs policy.verifyCitations — without the citation gate a cut lets a dropped write replay`,
        );
      }
      if (replay ? !rooted(room.registers) : !options.seed) return false;
      if (!replay) {
        const check = createRegisterStore();
        check.load(options.seed ?? []);
        if (!rooted(check)) return false;
      }
      cutNow(name, room, options.reason, options.seed);
      return true;
    },
    hydrate: (name, snapshot) => {
      const room = roomOf(name);
      if (room.seq !== 0 || room.members.size > 0 || room.journal.length > 0)
        return false;
      room.known = true;
      room.seq = snapshot.seq;
      room.registers.load(snapshot.registers ?? []);
      // a stored `empty` beside a document is not believed: a seed would replace the document
      room.empty = snapshot.empty === true && !holdsValue(room.registers);
      if (snapshot.schemaVersion !== undefined)
        room.schemaVersion = snapshot.schemaVersion;
      const g = snapshot.generation;
      if (g && hasGenerationFields(g)) {
        if (snapshot.ranges) {
          for (const [origin, r] of Object.entries(snapshot.ranges)) {
            room.ranges.set(origin, createRanges(r));
          }
        } else {
          for (const [origin, v] of Object.entries(snapshot.wm ?? {})) {
            if (v > 0) room.ranges.set(origin, createRanges([[1, v]]));
          }
        }
        for (const [origin, h] of Object.entries(snapshot.settled ?? {})) {
          room.settled.set(origin, h);
        }
        room.instance = g.instance;
        room.lineage = g.lineage;
        room.head = {
          seq: g.seq,
          index: g.index,
          replayBase: g.replayBase,
          reason: g.reason,
          policy: g.policy,
          extent: g.extent,
          preCutMax: g.preCutMax,
        };
        for (const [origin, h] of Object.entries(g.firstStamps))
          room.firstStamps.set(origin, h);
        for (const [origin, r] of Object.entries(g.receipts))
          room.receipts.set(origin, createRanges(r));
        for (const [origin, last] of Object.entries(g.passing ?? {}))
          room.passing.set(origin, last);
        room.floor = g.floor ?? 0;
        for (const [origin, h] of Object.entries(snapshot.everMax ?? {})) {
          const last = lastStampOf(room, origin);
          if (!last || !stampLte(h, last)) room.storedMax.set(origin, h);
        }
        for (const [key, why] of Object.entries(snapshot.refused ?? {}))
          room.refused.set(key, why);
        // a checkpoint written before collection ran at the write can hold what no later write
        // would reach
        room.registers.settle(boundOf(room));
        if (snapshot.journal) {
          const head = room.head.seq;
          const journal = snapshot.journal
            .filter((e) => e.seq <= snapshot.seq && e.seq >= head)
            .sort((a, b) => a.seq - b.seq);
          // the first entry may be the migration envelope that cut the generation; every later one
          // belongs to it, or the checkpoint mixes generations and the room must not boot
          const stray = journal.find(
            (e) => e.seq > head && e.instance !== room.instance,
          );
          if (stray) {
            rooms.delete(name);
            throw new Error(
              `mesh relay: room ${name} refused — inconsistent checkpoint, seq ${stray.seq} belongs to generation ${stray.instance}, not ${room.instance}`,
            );
          }
          // entries written under an older protocol form a prefix (the version changes only at an
          // upgrade); a delta answer must never serve them, so the journal starts at the first
          // current-version entry and a client behind it is answered with a snapshot instead
          const first = journal.findIndex(
            (e) => e.proto === MESH_PROTO_VERSION,
          );
          room.journal = keepTail(first === -1 ? [] : journal.slice(first));
        }
      } else {
        // no evidence that names a lineage: a new one starts here, holding the registers and
        // nothing that judged them, and its first row is owed before anything names it. What
        // entered bounds every origin it holds a trace of, and the room starts from that bound
        const preCutMax = enteringMax(new Map(), room.registers.checkpoint());
        room.registers.settle(recordOf(preCutMax));
        const seed = room.registers.checkpoint();
        room.instance = mintId();
        room.lineage = mintId();
        room.head = {
          seq: ++room.seq,
          index: 0,
          replayBase: 0,
          reason: 'restore',
          policy: 'discard',
          extent: extentOf(seed),
          preCutMax: recordOf(preCutMax),
        };
        room.restore = () => {
          const row: CutRow = {
            kind: 'cut',
            seq: room.head.seq,
            record: { ...generationOf(room), seed },
            dropped: 0,
          };
          persist(room, row, () => opt.onRow?.(name, row, stateOf(room)))(
            () => undefined,
          );
        };
      }
      // a cut that keeps dots needs a live root `set`: an unrooted room is served, never cut
      // (`budget`, `census` and `cut` check it at every decision)
      if (armed && snapshot.seq > 0 && !rooted(room.registers)) {
        opt.onUncuttable?.(name, 'unrooted');
      }
      return true;
    },
    connect: (socket, ctx) => {
      const joined = new Map<string, Member>();
      /** The highest request id this connection has used, in any room. */
      let usedRid = 0;
      let gone = false;
      const validRid = (rid: unknown): rid is number =>
        typeof rid === 'number' && Number.isSafeInteger(rid) && rid > usedRid;

      /** The member leaves as a disconnect lets it go: the others are told, the census reruns. */
      const letGo = (name: string, room: Room, member: Member): void => {
        room.members.delete(member);
        dropPresence(name, room, member);
        broadcast(room, {
          t: 'member',
          room: name,
          origin: member.origin,
          gone: true,
        });
        left(name, room);
      };

      const disconnect = (): void => {
        // every room lets the member go before a throw from one of them (a hook in a cut its
        // census took) reaches the caller
        gone = true;
        let thrown: { readonly cause: unknown } | undefined;
        for (const [name, member] of joined) {
          const room = rooms.get(name);
          if (!room || !room.members.has(member)) continue;
          try {
            letGo(name, room, member);
            maybeEvictEmpty(name); // last member left a room the host knows nothing of
          } catch (cause) {
            thrown ??= { cause };
          }
        }
        joined.clear();
        if (thrown) throw thrown.cause;
      };

      return {
        disconnect,
        receive: (msg) => {
          // only a hello opens a room: anything else for a room the relay does not hold is dropped
          const room =
            msg.t === 'hello' ? roomOf(msg.room) : rooms.get(msg.room);
          if (!room) return;

          if (msg.t === 'hello') {
            const rid: unknown = msg.rid;
            const ridOk = validRid(rid);
            // a valid id counts as used whatever the hello is rejected for
            if (ridOk) usedRid = rid;
            if (room.ejected.has(ctx.writer) || joined.get(msg.room)?.ejected) {
              socket.send({
                t: 'reject',
                room: msg.room,
                reason: 'unauthorized',
              });
              maybeEvictEmpty(msg.room);
              opt.onReject?.(msg.room, ctx, 'unauthorized');
              return;
            }
            if (msg.proto !== MESH_PROTO_VERSION) {
              socket.send({
                t: 'reject',
                room: msg.room,
                reason: 'proto',
                expected: MESH_PROTO_VERSION,
              });
              maybeEvictEmpty(msg.room);
              opt.onReject?.(msg.room, ctx, 'proto', MESH_PROTO_VERSION);
              return;
            }
            const holds: unknown = msg.instance;
            if (
              !ridOk ||
              !isCleanId(msg.origin) ||
              (msg.schemaVersion !== undefined &&
                !isSchemaVersion(msg.schemaVersion)) ||
              (holds !== undefined &&
                (typeof holds !== 'string' || holds === ''))
            ) {
              socket.send({ t: 'reject', room: msg.room, reason: 'malformed' });
              maybeEvictEmpty(msg.room);
              opt.onReject?.(msg.room, ctx, 'malformed');
              return;
            }
            if (msg.policyVersion !== policyVersion) {
              socket.send({
                t: 'reject',
                room: msg.room,
                reason: 'policy-version',
                expected: policyVersion,
              });
              maybeEvictEmpty(msg.room);
              opt.onReject?.(msg.room, ctx, 'policy-version', policyVersion);
              return;
            }
            if (
              msg.schemaVersion !== undefined &&
              msg.schemaVersion < room.schemaVersion
            ) {
              // the room's version can come from a migration not durable yet: the answer waits for it
              const expected = room.schemaVersion;
              queueOf(room).submit(() => {
                if (!gone) {
                  deliver(socket, {
                    t: 'reject',
                    room: msg.room,
                    reason: 'schema',
                    expected,
                  });
                }
                maybeEvictEmpty(msg.room);
              });
              opt.onReject?.(msg.room, ctx, 'schema', expected);
              return;
            }
            let admitted: boolean;
            try {
              admitted = opt.canJoin?.(ctx, msg.room, msg.origin) ?? true;
            } catch (cause) {
              maybeEvictEmpty(msg.room);
              throw cause;
            }
            if (!admitted) {
              socket.send({
                t: 'reject',
                room: msg.room,
                reason: 'unauthorized',
              });
              maybeEvictEmpty(msg.room);
              opt.onReject?.(msg.room, ctx, 'unauthorized');
              return;
            }

            const earlier = joined.get(msg.room);
            if (
              earlier &&
              earlier.origin !== msg.origin &&
              room.members.has(earlier)
            ) {
              letGo(msg.room, room, earlier);
            }
            for (const prior of [...room.members]) {
              if (prior.origin !== msg.origin) continue;
              room.members.delete(prior);
              dropPresence(msg.room, room, prior);
              // a later hello on the same connection replaces its earlier one and is no displacement
              if (prior.socket !== socket) {
                deliver(prior.socket, {
                  t: 'reject',
                  room: msg.room,
                  reason: 'displaced',
                });
                prior.socket.close?.();
              }
            }

            const member: Member = {
              socket,
              ctx,
              origin: msg.origin,
              ejected: false,
              ready: false,
              passing: msg.passing === true,
            };
            joined.set(msg.room, member);
            room.members.add(member);
            // an owed restore row goes after the seat is taken: a hello its hook delivers is later
            // than this one and displaces it
            const queue = queueOf(room);
            if (!room.members.has(member)) return;

            // The document half of the answer is read NOW, and its place in the release queue
            // taken before any join callback runs: room state is exactly what the adapter has
            // been handed so far, so holding this payload behind the release queue makes it
            // durable by the time it is sent, and a cut or write a callback causes is released
            // behind the answer and is not in it.
            const doc = { ...welcomeOf(room), rid } as const;
            // only state of the current generation can be caught up without a snapshot
            const current = holds === room.instance;
            const snapshot = (): WelcomeBody => {
              const registers = room.registers.checkpoint();
              return {
                ...snapshotsOf(room, tracedIn(registers))(msg.origin),
                registers,
              };
            };
            const body: WelcomeBody =
              current && msg.seq === room.seq
                ? { mode: 'up-to-date' }
                : current &&
                    msg.seq !== undefined &&
                    msg.seq < room.seq &&
                    room.journal.length > 0 &&
                    msg.seq >= room.journal[0].seq - 1
                  ? {
                      mode: 'delta',
                      envs: room.journal.filter(
                        (e) => e.seq > (msg.seq as number),
                      ),
                    }
                  : snapshot();
            const answer = queue.hold();
            try {
              opt.onJoin?.(msg.room, ctx, msg.origin);
              // the hook may have let the joiner go already: a join told after its leave would stay
              if (room.members.has(member)) {
                broadcast(
                  room,
                  { t: 'member', room: msg.room, origin: msg.origin },
                  member,
                );
              }
            } catch (cause) {
              answer(() => undefined);
              throw cause;
            }
            // the roster is NOT document state: read it when the welcome actually goes out,
            // so a join or presence update that passed in the meantime is not undone by it
            answer(() => {
              if (!room.members.has(member) || member.ejected) return;
              socket.send({
                t: 'welcome',
                room: msg.room,
                ...doc,
                ...body,
                peers: [...room.presence.values()].map((e) => e.peer),
                members: [...room.members]
                  .filter((m) => m !== member)
                  .map((m) => m.origin),
                ...iceFor(msg.room, member.origin),
              });
            });
            notice(msg.room, room); // a joiner is not ready: the census changed
            return;
          }

          const member = joined.get(msg.room);
          // a connection displaced by a same-origin hello is still in its own `joined` map
          if (
            !member ||
            member.ejected ||
            !room.members.has(member) ||
            room.ejected.has(ctx.writer)
          )
            return;

          if (msg.t === 'signal') {
            for (const target of room.members) {
              if (target.origin === msg.to) {
                target.socket.send({
                  t: 'signal',
                  room: msg.room,
                  from: member.origin,
                  data: msg.data,
                });
                break;
              }
            }
            return;
          }

          // routed like `signal` and never persisted; a malformed frame or one for an origin
          // that is not a member reaches no one
          if (msg.t === 'direct') {
            if (validateDirect(msg) !== null) return;
            for (const target of room.members) {
              if (target.origin === msg.to) {
                target.socket.send({
                  t: 'direct',
                  room: msg.room,
                  from: member.origin,
                  v: msg.v,
                  data: msg.data,
                });
                break;
              }
            }
            return;
          }

          // readiness for a consensus cut, bound to the generation it names
          if (msg.t === 'compact') {
            if (!opt.compaction?.consensus || msg.instance !== room.instance)
              return;
            if (member.ready === (msg.ready === true)) return;
            member.ready = msg.ready === true;
            notice(msg.room, room);
            census(msg.room, room);
            return;
          }

          if (msg.t === 'presence') {
            const peer: PresenceState = {
              origin: member.origin,
              writer: ctx.writer,
              data: msg.data,
            };
            room.presence.set(member.origin, { peer, by: member });
            broadcast(room, { t: 'presence', room: msg.room, peer }, member);
            return;
          }

          const env = msg.env;
          const malformed = validateEnvelope(env);
          // not an object at all: nothing to read a version off
          const violation: PolicyViolation | null =
            malformed === 'envelope'
              ? { writer: ctx.writer, reason: 'malformed', detail: malformed }
              : env.policyVersion !== policyVersion ||
                  env.proto !== MESH_PROTO_VERSION
                ? { writer: ctx.writer, reason: 'proto' }
                : malformed !== null
                  ? {
                      writer: ctx.writer,
                      reason: 'malformed',
                      detail: malformed,
                    }
                  : env.ops.length > maxOps
                    ? { writer: ctx.writer, reason: 'ops-limit' }
                    : overRate(room, ctx.writer)
                      ? { writer: ctx.writer, reason: 'rate' }
                      : env.writer !== ctx.writer
                        ? { writer: ctx.writer, reason: 'writer-mismatch' }
                        : env.origin !== member.origin
                          ? { writer: ctx.writer, reason: 'origin-mismatch' }
                          : null;
          if (violation) {
            eject(msg.room, room, member, violation);
            return;
          }
          // Refusals that eject nobody, and that carry no committed state: the submitter alone
          // hears them, at once, whatever is still waiting for durability ('order' is judged
          // against versions admitted but possibly not durable yet; an honest client on one
          // in-order connection never receives it).
          const refuse = (reason: 'generation' | 'order'): void => {
            opt.onDrop?.(msg.room, env, reason);
            member.socket.send({
              t: 'drop',
              room: msg.room,
              origin: env.origin,
              version: env.version,
              instance: env.instance,
              reason,
              seq: room.seq,
            });
          };
          // A drop that stands for committed state: a duplicate is its version's acknowledgement,
          // a schema drop answers for the room's version, a journaled refusal is its row's verdict
          // (answered again on every resend). It is released behind everything queued ahead of
          // it, with the room's sequence as of the reply, to whoever then holds the origin's seat
          // on this connection: a client that said hello again in between does not send the write
          // again, so nothing else would tell it.
          const reply = (reason: 'duplicate' | 'schema' | JournaledRefusal) => {
            const out: ServerMsg = {
              t: 'drop',
              room: msg.room,
              origin: env.origin,
              version: env.version,
              instance: env.instance,
              reason,
              seq: room.seq,
            };
            return (): void => {
              const seat = joined.get(msg.room);
              if (seat?.origin === member.origin && room.members.has(seat))
                seat.socket.send(out);
            };
          };
          const answer = (
            reason: 'duplicate' | 'schema' | JournaledRefusal,
          ): void => {
            opt.onDrop?.(msg.room, env, reason);
            queueOf(room).submit(reply(reason));
          };
          const key = `${env.origin}#${env.version}`;
          // a journaled refusal: its own row, remembered for the generation, its verdict released
          // behind the row
          const journal = (refused: JournaledRefusal): void => {
            room.refused.set(key, refused);
            const row: RefuseRow = {
              kind: 'refuse',
              seq: ++room.seq,
              instance: room.instance,
              origin: env.origin,
              version: env.version,
              reason: refused,
            };
            const release = persist(room, row, () =>
              opt.onRow?.(msg.room, row, stateOf(room)),
            );
            // a throwing observer must not leave the row's place open: the row is journaled
            // either way, so its verdict still goes out behind it
            try {
              opt.onDrop?.(msg.room, env, refused);
            } finally {
              release(reply(refused));
            }
          };
          // the generation fence first: nothing written in another generation is answered by
          // this generation's evidence, not even as a duplicate
          if (env.instance !== room.instance) return refuse('generation');
          if (
            env.schemaVersion !== undefined &&
            env.schemaVersion < room.schemaVersion
          ) {
            return answer('schema');
          }
          // read, never opened here: an origin gets an entry when a version of its is admitted,
          // so a refused or ejected writer leaves nothing for a checkpoint to carry
          const ranges = room.ranges.get(env.origin);
          // admission evidence: a version the lineage holds, from this generation or an earlier
          // one, is a resend, and the answer is its acknowledgement, never a second sequence
          // number
          if (
            ranges?.has(env.version) ||
            room.receipts.get(env.origin)?.has(env.version)
          )
            return answer('duplicate');
          // refused stays refused for the generation, and the writer hears it again
          const was = room.refused.get(key);
          if (was) return answer(was);
          // below the maximum yet never admitted: not a loss in transit on one FIFO connection
          // with in-order resend, so a configuration that violates that assumption
          if (ranges && env.version < ranges.max()) return refuse('order');
          // stamps rise with versions: what collection drops is bounded by the last admitted stamp
          const last = lastStampOf(room, env.origin);
          if (last && stampLte(env.hlc, last)) return refuse('order');
          // one seed per lineage: a well-formed seed that comes too late is refused, never ejected
          if (env.seed === true && !room.empty) return journal('seeded');
          // after the refusals: a refused envelope never ingests, so neither its epochs and cites
          // nor the room state a rule reads gate anything. The policy runs here too, not with the
          // shape checks above: a resend of an admitted write is acknowledged as a duplicate, never
          // judged again against a room that has moved on since (an outdated client stays
          // outdated, not ejected)
          const info: PolicyRoomInfo = {
            seq: room.seq,
            empty: room.empty,
            siblings: (path) => room.registers.siblings(path),
          };
          const judged = judge(msg.room, env, ctx, info);
          if (judged) {
            eject(msg.room, room, member, judged);
            return;
          }
          const refused = gate(msg.room, room, env, ctx, info);
          if (refused) return journal(refused);
          // above the room's version: a migration replaces every member's document and must carry
          // the root write; a seed (the room is empty here) sets the version the room starts at.
          // The host's policy says who may do either
          if (
            env.schemaVersion !== undefined &&
            env.schemaVersion > room.schemaVersion
          ) {
            const seed = env.seed === true;
            const denied: PolicyViolation | null = !(
              seed ||
              env.ops.some((op) => op.kind === 'set' && op.path.length === 0)
            )
              ? {
                  writer: ctx.writer,
                  reason: 'can-migrate',
                  detail: 'unrooted',
                }
              : migrationDenied(ctx, msg.room, {
                  from: room.schemaVersion,
                  to: env.schemaVersion,
                  seed,
                });
            if (denied) {
              eject(msg.room, room, member, denied);
              return;
            }
          }
          // quiet: this commit arrives at least `quietMs` after the room's previous admitted commit
          const at = now();
          const quiet =
            room.lastCommit !== undefined &&
            at - room.lastCommit >= (opt.compaction?.budget?.quietMs ?? 2000);
          room.lastCommit = at;
          const seqEnv: SeqEnvelope = { ...env, seq: ++room.seq };
          room.journal.push(seqEnv);
          // a migration is a generation cut whose row is its own envelope: admitted (and
          // receipted) in the generation it closes, its root write is the new generation's seed
          const above =
            env.schemaVersion !== undefined &&
            env.schemaVersion > room.schemaVersion;
          // a marked seed is never a migration: admitted above the room's version, it raises the
          // room's version in the generation that is there
          const migrates = above && env.seed !== true;
          if (above && !migrates)
            room.schemaVersion = env.schemaVersion as number;
          room.empty = false;
          const firstOfOrigin = !room.receipts.has(env.origin);
          recordAdmission(room, env);
          if (!member.passing) room.passing.delete(env.origin);
          else if (firstOfOrigin) room.passing.set(env.origin, room.head.index);
          let cut: ReturnType<typeof cutRoom> | undefined;
          if (migrates) {
            const minted = createRegisterStore();
            minted.ingest(env);
            const seed = minted
              .checkpoint()
              .filter((r) => r.siblings.length > 0)
              .map((r) => ({ ...r, water: {} }));
            room.schemaVersion = env.schemaVersion as number;
            cut = cutRoom(room, 'migration', seed, seqEnv);
          } else {
            room.registers.ingest(env);
            // garbage collection at the write: only the registers it wrote can have changed what
            // the bound lets go, and it removes only what no future write can observe
            room.registers.settle(
              boundOf(room),
              env.ops.map((op) => op.path),
            );
          }
          if (room.journal.length > journalLimit)
            room.journal = keepTail(room.journal);
          // who gets the echo: the members present at ingest, read BEFORE the commit hook
          // runs. A member that joins later — while the envelope waits for durability, or
          // synchronously inside the hook itself — has it in its welcome already (the
          // welcome's document half is captured at hello, after this ingest), and sending it
          // again would hand that member one change twice.
          const audience = [...room.members];
          const release = persist(room, seqEnv, () =>
            opt.onCommit?.(msg.room, seqEnv, stateOf(room)),
          );
          release(() => {
            const echo: ServerMsg = { t: 'env', room: msg.room, env: seqEnv };
            for (const member of audience) {
              if (room.members.has(member)) deliver(member.socket, echo);
            }
            if (cut) rewelcome(msg.room, room, cut)();
          });
          if (cut) notice(msg.room, room);
          else budget(msg.room, room, quiet);
        },
      };
    },
  };
}
