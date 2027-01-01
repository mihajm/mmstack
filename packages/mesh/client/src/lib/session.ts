import { isDevMode } from '@angular/core';
import { createWatch, type Watch } from '@angular/core/primitives/signals';
import {
  checkEnvelope,
  createRegisterStore,
  MESH_DIRECT_VERSION,
  MESH_PROTO_VERSION,
  type ClientMsg,
  type ClientSignalMsg,
  type DropMsg,
  type OpPolicy,
  type PolicyViolation,
  type PresenceState,
  type PrincipalCtx,
  type RegisterCheckpoint,
  type RegisterStore,
  type SeqEnvelope,
  type ServerDirectMsg,
  type ServerMsg,
  type WelcomeMsg,
} from '@mmstack/mesh-protocol';
import {
  createConvergingApply,
  OP_PROTO_VERSION,
  ownEpochs,
  type MergePolicyEntry,
  type OpEnvelope,
  type OpSync,
  type StoreOp,
  validateEnvelope,
  validateOps,
} from '@mmstack/primitives/core';
import {
  admissionOf,
  admitLocal,
  collectionBound,
  coverContext,
  emptyAdmission,
  intentOf,
  readyValue,
  receiptsHold,
  ruledOut,
  trimByReceipts,
  uncoveredCites,
  welcomeVerdict,
  type ClientAdmission,
  type InstalledGeneration,
} from './generation';
import {
  heldConflicts,
  isConflictVerdict,
  isPendingWrite,
  isUnstoredVerdict,
  lostParked,
  parkedBySeed,
  pendingEnvelopes,
  sendQueue,
  unstoredWrites,
  type Intent,
  type JournalBinding,
  type JournalEntry,
  type JournalRecord,
  type JournalSeed,
  type JournalState,
  type JournalVerdict,
} from './session-journal';
import type { SessionJournal } from './session-journal-handle';
import type { MeshTransport, MeshTransportFactory } from './transport';

export type { Intent } from './session-journal';

/**
 * Why a write is a conflict: its replay into a new generation cites something the generation does
 * not hold (`'uncovered'`, never sent), or the relay refused it — a cite it does not cover
 * (`'citation'`) or an epoch raised without the authority to (`'epoch-bump'`).
 */
export type ConflictCause = 'uncovered' | 'citation' | 'epoch-bump';

/**
 * A write that will never be admitted as it stands. Its local effect is retracted (a replay that
 * failed its pre-check is never applied; a refused write is dropped by the snapshot that follows).
 * The two verbs are the whole surface: `discard()` lets it go, `reauthor()` writes its raw ops again
 * as a new write citing the current state. Neither can submit the original envelope. A conflict is
 * listed once its verdict is stored, and stays listed across reboots until it is answered.
 */
export type MeshConflict = {
  /** The envelope as it was authored (its values, cites and epoch). */
  readonly env: OpEnvelope;
  readonly intent: Intent;
  readonly cause: ConflictCause;
  /** Let the write go. Nothing happens once the session has ended. */
  discard(): void;
  /**
   * Write the raw ops again as a new write; false when the shell cannot write (no `reauthor`).
   * Also false when the conflict's ops cannot be written again as one write (a path twice, or an
   * op under another op's path that is not an earlier set of a plain record); the conflict then
   * stays, so it can still be discarded. Also false once the session has ended (closed or
   * ejected): nothing is written and the conflict stays held. Also false inside
   * {@link MeshSession.recordTogether}, with the same outcome.
   * `true` means the write was emitted, not that it shows: one whose parent is gone by now, or
   * that loses its fold, leaves the store as it was. The answer and the new write are stored
   * together: after a crash either both are there or neither is. A write made before the call is
   * not part of them: it is recorded on its own, first. False when the re-author emitted nothing.
   * When application code throws meanwhile (a watcher of the document, another subscriber of the
   * engine), the error reaches the caller, and a write the engine took is stored with the answer all
   * the same: read `conflicts()` to tell whether it is answered.
   */
  reauthor(): boolean;
};

/**
 * Why an own write was not stored: `'generation'` (written in a room generation a cut or a lost
 * room creation closed), `'expired'` (this client has no saved outbox and was away for more cuts than
 * the room keeps an origin for: the room may or may not have the write), `'schema'` (a data shape
 * older than the room's), `'order'` (a version below this origin's admitted maximum that was never
 * admitted: a second writer on one origin),
 * `'compacting'` (a host refused it while this client was declared ready for a cut) or
 * `'incompatible'` (a restored write this client can no longer send).
 */
export type UnstoredReason =
  | 'generation'
  | 'expired'
  | 'schema'
  | 'order'
  | 'compacting'
  | 'incompatible';

/**
 * An own write that is not in the room and never will be (or, `'expired'`, may be there and is not
 * sent again), listed until the application dismisses it. It is listed once its verdict is stored,
 * and again after a reboot until its dismissal is stored.
 */
export type UnstoredWrite = {
  /** The envelope as it was authored: its values, so the application can offer to write them again. */
  readonly env: OpEnvelope;
  readonly intent: Intent;
  readonly reason: UnstoredReason;
  /** Remove the entry; it leaves the list at once. Nothing happens once the session has ended. */
  dismiss(): void;
};

/** The room's compaction state, as the relay last announced it. */
export type CompactionState = {
  /** Droppable tombstones counted against the budget. */
  readonly count: number;
  /** The hard budget, 0 when the room arms none. */
  readonly budget: number;
  /** Origins of the members currently declared ready for a consensus cut. */
  readonly ready: readonly string[];
};

/** The room generation the client installed, as its snapshot welcome named it. */
export type GenerationState = Pick<
  InstalledGeneration,
  'instance' | 'index' | 'reason' | 'policy'
>;

export type MeshStatus =
  | 'connecting'
  /** Queued behind another tab that owns this key's durable outbox (`crossTab: 'queue'`). */
  | 'waiting'
  | 'live'
  | 'reconnecting'
  | 'ejected'
  | 'closed';

/** A `direct` frame as a seat or a synced store hands it over: `from` is the sender's origin. */
export type MeshDirect = {
  readonly from: string;
  readonly v: number;
  readonly data: unknown;
};

/**
 * Hands `msg` to every listener; a throwing listener never interrupts the session or the others.
 * @internal
 */
export const deliverDirect = (
  listeners: ReadonlySet<(msg: MeshDirect) => void>,
  msg: ServerDirectMsg,
): void => {
  const out: MeshDirect = { from: msg.from, v: msg.v, data: msg.data };
  for (const cb of [...listeners]) {
    try {
      cb(out);
    } catch {
      // a consumer's failure stays its own
    }
  }
};

/** One sequenced remote envelope's ops, attributed to the writer that made them. */
export type RemoteBatch = {
  /** The relay's total-order stamp for this batch. */
  readonly seq: number;
  readonly writer: string;
  readonly ops: readonly StoreOp[];
};

/**
 * Environment callbacks a session shell provides. All are optional except `onStatus`; the
 * session never touches signals, timers beyond `schedule`, storage, or the DOM itself. None is
 * called while a clear runs or once the session has ended, except by the ending itself. What a hook
 * throws is handed to `onCallbackError` and changes nothing; what that one throws is dropped. A
 * hook does not write through the engine before it returns: a write it makes that way while a
 * snapshot installs is recorded and sent, and missing from the document until the next snapshot.
 */
export type MeshSessionHooks = {
  onStatus(status: MeshStatus, reason?: string): void;
  /** The current op engine's origin, published immediately before each hello. */
  onOrigin?(origin: string): void;
  /** Relay membership, independent of presence; undefined while disconnected or before welcome. */
  onMembers?(members: readonly string[] | undefined): void;
  /**
   * A room message after the session has processed it, for consumers sharing its connection.
   * `direct` frames never pass here; they go to {@link MeshSessionHooks.onDirect} only.
   */
  onMessage?(msg: ServerMsg): void;
  /**
   * A `direct` frame addressed to this session, in the frame version this side speaks; any other
   * version is refused unread. One that arrives before the current connection's welcome is held
   * (up to 256) and handed over right after it, unless its sender leaves first.
   */
  onDirect?(msg: ServerDirectMsg): void;
  /** A welcome or envelope arrived — the shell's "last synced" moment. */
  onSynced?(): void;
  /** The presence roster changed (welcome replace, join/leave, teardown clear). */
  onPeers?(peers: ReadonlyMap<string, PresenceState>): void;
  /** A remote (non-own) envelope was ingested, in seq order. */
  onRemote?(batch: RemoteBatch): void;
  /**
   * Seq continuity broke: a snapshot welcome (or a relay instance change) established state
   * without delivering the individual envelopes in between. Any consumer deriving from the
   * `onRemote` stream must rebuild from current state at this seq; appending across a resync
   * would silently skip history.
   */
  onResync?(seq: number): void;
  /**
   * The session's own writes may read differently now: `conflicts()`, `unstored()`, `hasUnacked()`,
   * `unackedEnvs()` or `instance()`. Fired after a record is submitted, after one is stored, and when
   * the session ends.
   */
  onChange?(): void;
  /**
   * A local write violated the room policy. The session ejects itself immediately after —
   * the outcome the relay's own independent check would have produced one hop later. The
   * emit-side check spares the room the round trip; it is never the enforcement.
   */
  onLocalReject?(violation: PolicyViolation): void;
  /** The transport closed and a reconnect is scheduled; `code` is the close code (1009 = message too big). */
  onDisconnect?(code: number, reason: string): void;
  /**
   * The session is ending (eject, close, a storage ending or a clear), called before anything else of
   * the ending: before the transport closes, before any other hook and before the status changes.
   */
  onTerminal?(state: 'ejected' | 'closed', reason?: string): void;
  /**
   * The transport factory or a transport's `send` threw. The session treats it as a lost connection
   * and reconnects; the error is handed here to be reported. A hook that threw is reported here too,
   * and so is application code the engine asked as something of the room came in (a fold, the clock,
   * `emit.added`). When the room's write was not taken for that, or a welcome not installed, the
   * session reconnects and asks for a snapshot.
   */
  onCallbackError?(error: unknown): void;
  /** The listed conflicts changed (a write judged, discarded or re-authored, once that is stored). */
  onConflicts?(conflicts: readonly MeshConflict[]): void;
  /** The relay announced the room's compaction state (count, budget, ready members). */
  onCompaction?(state: CompactionState): void;
  /**
   * A snapshot welcome of a NEW generation installed (a cut's welcome, a new room, or the first
   * snapshot of the session). A later welcome of the installed generation never fires it.
   */
  onGeneration?(generation: GenerationState | undefined): void;
};

export type MeshSessionOptions<T extends object> = {
  readonly room: string;
  readonly writer: string;
  readonly transport: MeshTransportFactory;
  /** The op engine this session feeds. The shell creates (and destroys) it. */
  readonly sync: OpSync<T>;
  /**
   * The journal of this client's own writes, loaded, with its origin recorded and stored. The engine
   * mints under that origin and takes its emission floors from the journal's state.
   */
  readonly journal: SessionJournal;
  /** `journal` is held in memory: its origin is gone with this session, and the relay is told so. */
  readonly passing?: boolean;
  readonly policies?: readonly MergePolicyEntry[];
  readonly policy?: OpPolicy;
  readonly ctx?: Omit<PrincipalCtx, 'writer'>;
  readonly policyVersion: number;
  readonly schemaVersion?: number;
  /** `sync` was given a hold: what a transaction keeps back is waited for as a write is. */
  readonly holds?: boolean;
  /**
   * Write a conflict's raw ops again (a new write citing the current state), on the shell's store;
   * with `bump`, as an authority override. It must emit synchronously through `sync`, and hand it
   * `intent.raws` itself, not a copy: that is how the new write is known when the call throws.
   * Without it a conflict can only be discarded.
   */
  readonly reauthor?: (intent: Intent) => void;
  readonly reconnect?: { readonly maxDelayMs?: number };
  /**
   * How long a hello may go unanswered before its connection is reset: `timeoutMs` (default
   * 15 000), doubled for every hello in a row that timed out, up to `maxTimeoutMs` (default
   * 120 000), plus up to 100 ms of jitter. An answered hello starts the count again.
   */
  readonly handshake?: {
    readonly timeoutMs?: number;
    readonly maxTimeoutMs?: number;
  };
  /** Timer seam (tests, deterministic harnesses). Defaults to global timers. */
  readonly schedule?: {
    set(fn: () => void, ms: number): unknown;
    clear(handle: unknown): void;
  };
  readonly hooks: MeshSessionHooks;
  /** For tests only: the first hello id of the first connection, to reach the id counter's limit. */
  readonly firstHelloIdForTests?: number;
};

/**
 * The relay-room session protocol, shell-agnostic: hello/welcome handshakes, own writes from their
 * stored record to their stored answer, reconnect backoff, presence, eject/reject, the generation
 * fence and garbage collection where each write lands. Every own write is stored before it is sent,
 * and every answer about it is stored before it is shown. `meshSync` wraps it for Angular;
 * `agentSeat` wraps it for injector-free environments.
 */
export type MeshSession = {
  /** Open the first connection. Call once. */
  connect(): void;
  status(): MeshStatus;
  /** Highest relay seq observed. With no unacked writes, local state is the pure fold of the room at this seq. */
  lastSeq(): number;
  /**
   * Some own write is neither acknowledged nor judged on storage, or a write recorded in this boot
   * has not reached storage yet, or the engine took a write that is not recorded yet. A held conflict
   * is judged and does not count. True for good once a write is made that is never recorded, so never
   * sent: one the policy refused, or one made after the session ended. False after `clear()`.
   */
  hasUnacked(): boolean;
  /**
   * Every own write is stored as the room's, or the relay refused it and it is listed in
   * {@link MeshSession.unstored} (such a write does not hold this false): nothing is pending or
   * unsaved on storage and no conflict is held. Once the session has ended by an eject or a close, true exactly when nothing was
   * outstanding at the ending and nothing was written since; false after an ending of the journal
   * and from the call of `clear()`. After an ending it reads true exactly when {@link MeshSession.whenAcked} resolves.
   * It speaks of writes. What the document shows beside them and is not sent (`sync.settled` is false)
   * is asked of the engine; the waiters wait for that too, and an ending over it counts as outstanding.
   * So it is with what a transaction keeps back, also after an eject.
   */
  acked(): boolean;
  /**
   * The client owes itself a snapshot (a refused write is still applied locally, or the room moved
   * to another generation): true until a snapshot that answers a hello sent after the latest such
   * event installs.
   */
  snapshotOwed(): boolean;
  /**
   * Resolves once no own write is outstanding and that is stored: the acknowledgement barrier a
   * caller awaits before treating its writes as the room's. Rejects with the terminal reason if the
   * session ends (eject or close) while writes remain, with the journal's reason once it ended
   * (`'storage'`, `'moved'` or `'exhausted'`) and with `'cleared'` after `clear()`; the first ending's
   * reason stands. While a conflict is held it
   * rejects with `conflict: <cause>` of the oldest one. A write the relay refused rejects the waiters
   * pending when its verdict is stored with `refused: <reason>`; a later call does not wait for it.
   * `refused: expired` is no answer of the relay: the room may or may not have that write.
   *
   * With a relay whose adapter confirms durability before echoing, acknowledged means
   * stored; against a relay that echoes eagerly it means only "the relay has it".
   */
  whenAcked(): Promise<void>;
  /** Every own write not yet stored as acknowledged or judged, in the order they were made. */
  unackedEnvs(): readonly OpEnvelope[];
  /** The room generation this client's writes are bound to, once a welcome named one. */
  instance(): string | undefined;
  /** The room generation this boot installed from a snapshot welcome; undefined before the first. */
  generation(): GenerationState | undefined;
  peers(): ReadonlyMap<string, PresenceState>;
  setPresence(data: unknown): void;
  /** Send peer signaling over the current connection without a second hello. */
  sendSignal(msg: ClientSignalMsg): void;
  /** Send a `direct` frame to one member over the current connection; lost when there is none. */
  sendDirect(to: string, data: unknown): void;
  /** Writes that will never be admitted as they stand, each with its two verbs, in the order they were made. */
  conflicts(): readonly MeshConflict[];
  /** Own writes that were not stored, in the order they were made, each with `dismiss()`. */
  unstored(): readonly UnstoredWrite[];
  /**
   * The member pressed (or released) Compact. While pressed, the session declares itself ready for
   * a consensus cut whenever nothing it wrote is outstanding, and re-declares on every change; a
   * reconnect and a new generation release the press. Safety never depends on it.
   */
  declareReady(pressed: boolean): void;
  /**
   * Discard every unsent write and end the session. From the call nothing more is sent or recorded,
   * `hasUnacked()` and `acked()` are false, and waiters reject `'cleared'`, those asked later too; the
   * status does not change yet. The session ends `closed` with reason `'cleared'` when the wipe is
   * stored, and the returned promise resolves then. It rejects when the wipe is refused (`'moved'`),
   * its outcome is not known, or the session ends first (a close rejects it `'closed'`); the session
   * then ends with that reason. A crash before the wipe is stored leaves storage as it was, and the
   * next boot sends what is pending. A second call while it runs returns the same promise.
   */
  clear(): Promise<void>;
  /**
   * Records every write `fn` makes through the engine as one group, after what is recorded already:
   * the writes are stored together or not at all. A write the emit-side policy refuses ends the
   * session as any write does, and then none of them is recorded. When `fn` throws, the error reaches
   * the caller and what the engine had taken of its writes is recorded all the same, as one group. An
   * edit the engine could not take up before the call ended (its `emit.added` or its clock threw each
   * time) is not in the group: it goes out later, as a write of its own. `fn` makes writes; it does
   * not answer a conflict.
   */
  recordTogether(fn: () => void): void;
  close(): void;
};

const RECONNECT_BASE_MS = 500;
/** The jitter bound of the reconnect backoff, which the hello timeout shares. */
const JITTER_MS = 100;
const HELLO_TIMEOUT_MS = 15_000;
const HELLO_MAX_TIMEOUT_MS = 120_000;
/** `direct` frames held before a welcome, per connection: the bound peer links keep for signals. */
const HELD_DIRECTS = 256;

const UNSTORED_REASON: Partial<Record<JournalVerdict, UnstoredReason>> = {
  discarded: 'generation',
  expired: 'expired',
  schema: 'schema',
  order: 'order',
  compacting: 'compacting',
  incompatible: 'incompatible',
};

type Ending = {
  readonly reason: string;
  /** Waiters reject with the reason whatever is outstanding (a storage failure, a clear). */
  readonly always: boolean;
};

type Waiter = { resolve: () => void; reject: (cause: Error) => void };

type OwnWrite = Extract<JournalRecord, { k: 'write' }>;

type Installed = JournalBinding & { landed: boolean };

type SnapshotWelcome = Extract<WelcomeMsg, { mode: 'snapshot' }>;

// what a hook throws is handed to the reporter; what the reporter throws is dropped
const reportTo = (hooks: MeshSessionHooks, error: unknown): void => {
  try {
    hooks.onCallbackError?.(error);
  } catch {
    // the reporter's own failure changes nothing
  }
};

// every hook called through one gate: none while `open()` says no, and a throw returns as if the
// hook had returned
function gateHooks(
  hooks: MeshSessionHooks,
  open: () => boolean,
): MeshSessionHooks {
  const out: Record<string, unknown> = {};
  for (const [name, f] of Object.entries(hooks))
    out[name] =
      typeof f !== 'function'
        ? f
        : name === 'onCallbackError'
          ? (error: unknown): void => {
              if (open()) reportTo(hooks, error);
            }
          : (...args: unknown[]): unknown => {
              if (!open()) return undefined;
              try {
                return (f as (...a: unknown[]) => unknown).apply(hooks, args);
              } catch (error) {
                reportTo(hooks, error);
                return undefined;
              }
            };
  return out as MeshSessionHooks;
}

const covers = new WeakMap<MeshSession, () => RegisterCheckpoint[]>();
/** For specs only (not exported by the package): the register store a session judges its replays against. */
export const coverOf = (
  session: MeshSession,
): RegisterCheckpoint[] | undefined => covers.get(session)?.();

const validRid = (rid: unknown): rid is number =>
  typeof rid === 'number' && Number.isSafeInteger(rid) && rid > 0;

export function meshSession<T extends object>(
  opt: MeshSessionOptions<T>,
): MeshSession {
  const { sync, journal } = opt;
  const hooks = gateHooks(opt.hooks, () => told());
  const schedule = opt.schedule ?? {
    set: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clear: (handle: unknown) =>
      clearTimeout(handle as ReturnType<typeof setTimeout>),
  };

  const state = (): JournalState => journal.state();
  const durable = (): JournalState => journal.durable();
  const heldInstance = (): string | undefined =>
    state().gen?.instance ?? undefined;

  let status: MeshStatus = 'connecting';
  const ownOrigins = new Set<string>([sync.origin]);
  const journalOrigin = state().origin;
  if (journalOrigin) ownOrigins.add(journalOrigin);
  let lastSeq = 0;
  // the highest seq of a relay-delivered envelope of the installed generation
  let maxSeq = 0;
  const restored = heldInstance();
  if (restored) sync.adopt(restored);
  // hello ids on the current connection: the last one issued, the ones unanswered with their
  // timers, the highest answered, and the last one issued before the latest debt
  let helloId = 0;
  let firstHelloId = opt.firstHelloIdForTests ?? 1;
  const asked = new Map<number, unknown>();
  let answeredId = 0;
  let owedAfter = 0;
  let owed = false;
  // hellos in a row that timed out since the last answered one (boot memory)
  let timedOut = 0;
  // the instance whose state this boot installed last: a hello names it, a non-snapshot welcome of
  // any other one cannot be used
  let lastInst: string | null = null;
  let suspended = false;

  // the generation this boot installed from a snapshot, its evidence and the client's register store
  let gen: InstalledGeneration | undefined;
  let admission: ClientAdmission = emptyAdmission();
  let cover: RegisterStore = createRegisterStore();
  const bound = () => collectionBound(gen?.preCutMax ?? {}, admission);
  // both register stores collect where a write landed, with this client's own admission evidence
  const collectAt = (env: OpEnvelope): void => {
    const b = bound();
    const paths = env.ops.map((op) => op.path);
    sync.settle(b, paths);
    cover.settle(b, paths);
  };
  // an own write that is recorded joins the evidence and the register store, at every place one is
  const ingestOwn = (env: OpEnvelope): void => {
    admitLocal(admission, env, gen?.preCutMax);
    cover.ingest(env);
    try {
      collectAt(env);
    } catch {
      // collecting changes no value, so it never keeps a write from its record: an engine that
      // refuses it (in a scope it has stopped) collects there at the next write or install
    }
  };
  let announcedInst: string | undefined;
  // what the last welcome said of the room, for the emit-side policy
  let lastEmpty = false;
  // refused writes whose local effect no snapshot has removed yet (memory of the boot)
  const inStore = new Set<number>();
  // the generations this boot knows by instance, to tell an older one from the held one
  const gens = new Map<string, JournalBinding>();
  const known = (b: JournalBinding | null): void => {
    if (b && b.instance) gens.set(b.instance, b);
  };
  known(state().gen);
  for (const e of state().entries) known(e.bind);
  // the seed's memory of the boot: the seeds minted here (only they carry conflicts), whether the
  // last installed welcome said the room is empty and no own seed was admitted since, a seed the
  // host refused (held back until the next install), the seeds a snapshot of a room that is not
  // empty replaced the store for while they were pending, the writes that replacement removed, and
  // the lost seeds whose carried conflicts were offered at the loss
  const seededHere = new Set<number>();
  let knownEmpty = false;
  let seedHeld: number | null = null;
  const replacedFor = new Set<number>();
  const outOfStore = new Set<number>();
  const offeredAtLoss = new Set<number>();
  // census: the press is per connection, never persisted; `declared` mirrors what the relay holds
  let pressed = false;
  let declared: { ready: boolean; instance: string } | undefined;

  let peers: ReadonlyMap<string, PresenceState> = new Map();
  let members: readonly string[] | undefined;
  let presenceData: unknown;
  let hasPresence = false;
  let transport: MeshTransport | null = null;
  let attempts = 0;
  let reconnectTimer: unknown;
  const unsubs: (() => void)[] = [];
  let closed = false;
  let connected = false;
  // a `direct` frame and a room envelope wait for the welcome of their connection
  let welcomedHere = false;
  let heldDirects: ServerDirectMsg[] = [];
  let versionWarned = false;
  let heldWarned = false;

  // what was handed to the current connection, per version and the instance it went into
  const sent = new Set<string>();
  // the highest version ever handed to a transport: a pending write above it cannot have been taken
  let maxSent = 0;
  const sentMark = (version: number, inst: string): string =>
    `${version}|${inst}`;
  let installed: Installed | null = null;
  // a welcome is being installed: nothing is handed over until its group is submitted
  let installing = false;
  // writes made after the session ended: never recorded, never sent
  let unsaved = 0;
  let ending: Ending | null = null;
  // after an ending, the one fact both `acked()` and the waiters read: set when something was
  // outstanding at the ending, when a write was made after it, or by a storage failure or a clear
  let ackFailure: Error | undefined;
  // `clear()` was called: the journal is discarded, whatever ended the session first
  let cleared = false;
  // a clear asked while the session ran: it sends and records nothing and tells nothing until the
  // clear's answer ends it
  let clearing: Promise<void> | null = null;
  // the ending's own step: what it tells is told although the session has closed
  let inEnding = false;
  let waiters: Waiter[] = [];
  let settling: Watch | null = null;
  // a refusal and the number of the group that holds its verdict
  type Refusal = {
    readonly reason: UnstoredReason;
    readonly group: number;
  };
  let refusals: Refusal[] = [];
  // a call whose writes are one group. A write belongs to it by its number: `from` is the last one
  // taken before the call, `to` the last one taken by its end. The group is closed, so recorded,
  // once the write of number `to` is told; until then the call stays here
  type Call = {
    readonly from: number;
    to: number;
    readonly caught: OwnWrite[];
    /** The version of the conflict it answers. */
    readonly answers?: number;
    /** Its writes count in the journal's state as they are told. */
    readonly isStaged: boolean;
    readonly close: (caught: readonly OwnWrite[]) => void;
  };
  const calls: Call[] = [];
  let running: Call | null = null;
  // the highest own number told to this session, against the highest the engine took
  let heard = state().versionHigh;
  // `ownAtRelease`: once the engine is let go, what it takes is no write of this session
  let ownAtRelease: number | null = null;
  const own = (): number => ownAtRelease ?? sync.versionOf(sync.origin);
  const releaseEngine = (): void => {
    ownAtRelease ??= own();
    unsubLocal();
  };
  // the engine took a write that is not recorded yet
  const untold = (): boolean =>
    own() > heard || calls.some((c) => c.caught.length > 0);
  let lastConflicts = '';

  // every way control enters the session is one step; a message or a close that arrives while a
  // step runs waits in the inbox and is handled, in arrival order, when the outermost step ends
  let depth = 0;
  const inbox: (() => void)[] = [];
  const drain = (): void => {
    let failure: { error: unknown } | undefined;
    depth++;
    try {
      for (let next = inbox.shift(); next; next = inbox.shift()) {
        try {
          next();
        } catch (error) {
          failure ??= { error };
        }
      }
    } finally {
      depth--;
    }
    if (failure) throw failure.error;
  };
  const step = <R>(fn: () => R): R => {
    depth++;
    try {
      return fn();
    } finally {
      depth--;
      if (depth === 0 && inbox.length) drain();
    }
  };
  const arrive = (fn: () => void): void => {
    inbox.push(fn);
    if (depth === 0) drain();
  };

  const quiet = (): boolean => closed || clearing !== null;
  const usable = (): boolean => !quiet() && journal.ended() === null;
  const discarded = (): boolean =>
    cleared || journal.ended()?.kind === 'cleared';
  // every status change, hook and timer passes here: nothing once the session has ended or while it
  // clears, except what the ending itself tells
  const told = (): boolean => inEnding || !quiet();

  const settledDurably = (): boolean =>
    pendingEnvelopes(durable()).length === 0 && !journal.ownUnlanded();
  // a write that was emitted and never recorded is outstanding for good
  const outstanding = (): boolean =>
    unsaved > 0 ||
    untold() ||
    !settledDurably() ||
    heldConflicts(durable()).length > 0;

  // what the document shows for a transaction and nobody was sent: kept back, or on its way out.
  // Once the engine is let go it is no write of this session
  const kept = (): boolean =>
    !!opt.holds && ownAtRelease === null && (sync.holding() || sync.behind());
  // the document shows more than what is written
  const isAhead = (): boolean => !sync.settled() || kept();

  // a write taken after the ending and not told is as unsaved as one that was
  const endFailure = (): Error | undefined =>
    ackFailure ??
    (untold() ? new Error(ending?.reason ?? 'closed') : undefined);

  const lostConflictsHidden = (s: JournalState): readonly number[] =>
    !s.lost || offeredAtLoss.has(s.lost.version) ? [] : s.lost.conflicts;

  const setStatus = (next: MeshStatus, reason?: string): void => {
    if (!told()) return;
    status = next;
    hooks.onStatus(next, reason);
  };

  // every frame goes out here, on the transport its caller is working on: none once the session has
  // closed or while it clears, and none on a transport the session no longer holds. A send that
  // throws loses the connection
  const send = (on: MeshTransport | null, frame: ClientMsg): void => {
    if (quiet() || !on || on !== transport) return;
    try {
      on.send(frame);
    } catch (error) {
      hooks.onCallbackError?.(error);
      if (on === transport) broken(on, 'send');
    }
  };

  // nothing is recorded once the session has closed or while it clears, whoever asks
  const submit = (group: readonly JournalRecord[]): Promise<void> | null => {
    if (quiet()) return null;
    const landed = journal.submit(group);
    // a refused append ends the journal, which ends the session through `onEnd`
    landed?.catch(() => undefined);
    return landed;
  };

  const terminal = (
    state: 'ejected' | 'closed',
    reason?: string,
    always = false,
  ): void => {
    if (closed) return;
    closed = true;
    const why = reason ?? state;
    ending = { reason: why, always };
    // read before the hook: the shell closes the journal there. A clear begun counts as outstanding
    if (always || clearing !== null || outstanding() || isAhead())
      ackFailure = new Error(why);
    settling?.destroy();
    inEnding = true;
    try {
      hooks.onTerminal?.(state, reason);
      if (reconnectTimer !== undefined) {
        schedule.clear(reconnectTimer);
        reconnectTimer = undefined;
      }
      forgetHellos();
      unlisten();
      // after a close the shell destroys the engine; after an eject a later write still counts
      if (state === 'closed') releaseEngine();
      heldDirects = [];
      try {
        transport?.close();
      } catch (error) {
        // the ending goes on: the waiters are still owed their answer
        hooks.onCallbackError?.(error);
      }
      transport = null;
      installed = null;
      peers = new Map();
      hooks.onPeers?.(peers);
      members = undefined;
      hooks.onMembers?.(members);
      setStatus(state, reason);
      release();
    } finally {
      inEnding = false;
    }
  };

  const unlisten = (): void => {
    for (const unsub of unsubs.splice(0)) reported(unsub);
  };

  // the data shape is older than the room's: the session ends, nothing is judged or reported
  const outdated = (): void => terminal('ejected', 'schema');

  const forgetHellos = (): void => {
    for (const timer of asked.values()) schedule.clear(timer);
    asked.clear();
  };

  const helloLimit = (): number =>
    Math.min(
      (opt.handshake?.timeoutMs ?? HELLO_TIMEOUT_MS) * 2 ** timedOut,
      opt.handshake?.maxTimeoutMs ?? HELLO_MAX_TIMEOUT_MS,
    );

  // a hello names the instance this boot holds state of, unless it owes a snapshot or holds none;
  // its id and its timer are recorded before it is sent, as an answer may arrive inside the send
  const sendHello = (): void => {
    const t = transport;
    if (!t || quiet()) return;
    // ids never wrap: a counter at its limit reconnects
    if (helloId >= Number.MAX_SAFE_INTEGER) return reset('counter');
    hooks.onOrigin?.(sync.origin);
    // the hook can end the session or replace its transport: no timer is left behind for this hello
    if (quiet() || transport !== t) return;
    const named = lastInst !== null && !owed;
    const rid = ++helloId;
    asked.set(
      rid,
      schedule.set(
        () =>
          step(() => {
            if (transport !== t || !asked.has(rid)) return;
            timedOut++;
            reset('timeout');
          }),
        helloLimit() + Math.random() * JITTER_MS,
      ),
    );
    send(t, {
      t: 'hello',
      room: opt.room,
      origin: sync.origin,
      proto: MESH_PROTO_VERSION,
      policyVersion: opt.policyVersion,
      rid,
      ...(named ? { seq: lastSeq, instance: lastInst as string } : {}),
      schemaVersion: opt.schemaVersion,
      ...(opt.passing ? { passing: true as const } : {}),
    });
  };

  // one hello outstanding at a time: a debt raised while one is unanswered is asked for when its
  // answer comes
  const askSnapshot = (): void => {
    if (!transport || !owed || quiet()) return;
    if (helloId > owedAfter || answeredId < helloId) return;
    sendHello();
  };

  // the store no longer matches a snapshot: only a snapshot answering a hello sent after the latest
  // debt clears it, so every new debt moves the mark
  const raiseOwed = (): void => {
    owed = true;
    owedAfter = helloId;
    askSnapshot();
  };

  /** Send the census flag when the member's readiness (or its generation) changed. */
  const declare = (): void => {
    const inst = heldInstance();
    // a flush in the middle of an install would record a write that is not on the install's list,
    // and the snapshot would then remove it from the store; the welcome declares at its end
    if (installing || !inst || !transport || !welcomedHere || quiet()) return;
    // the op log is flushed before readiness is computed
    let isTold = true;
    if (pressed)
      try {
        sync.flush();
      } catch (error) {
        isTold = false;
        hooks.onCallbackError?.(error);
      }
    if (quiet() || !transport) return;
    // beside the member's own rule: live, no snapshot owed, no group on its way to storage
    const ready =
      readyValue({
        pressed,
        connected,
        replaying: !installed?.landed,
        outstanding:
          unsaved +
          (untold() ? 1 : 0) +
          pendingEnvelopes(durable()).length +
          (journal.ownUnlanded() ? 1 : 0),
      }) &&
      status === 'live' &&
      isTold &&
      !suspended &&
      !owed &&
      !journal.inFlight();
    if (declared && declared.ready === ready && declared.instance === inst)
      return;
    declared = { ready, instance: inst };
    send(transport, { t: 'compact', room: opt.room, instance: inst, ready });
  };

  // ─── own writes: queue, sends, answers ───

  const isDurableWrite = (version: number): boolean =>
    durable().entries.some((e) => e.env.version === version);

  const canSend = (): boolean =>
    !installing &&
    usable() &&
    status === 'live' &&
    !!transport &&
    welcomedHere &&
    !suspended &&
    !!installed?.landed;

  // a seed minted under another schema version than this boot's is never sent by this boot
  const otherVersion = (seed: JournalSeed): boolean =>
    seed.schema !== (opt.schemaVersion ?? 0);

  const sendEnv = (
    on: MeshTransport | null,
    env: OpEnvelope,
    inst: string,
  ): void => {
    const seed = state().seed;
    // a seed carries the schema version it was minted under; an ordinary envelope carries none
    const schema =
      env.seed && seed?.version === env.version && seed.schema > 0
        ? { schemaVersion: seed.schema }
        : {};
    const out =
      env.instance === inst && !('schemaVersion' in schema)
        ? env
        : { ...env, instance: inst, ...schema };
    sent.add(sentMark(env.version, inst));
    // before the send, which can throw after the frame left
    if (env.version > maxSent) maxSent = env.version;
    send(on, { t: 'env', room: opt.room, env: out });
  };

  // one queue in the order the writes were made: a write is sent once its record is stored, once per
  // connection and generation, and never ahead of an earlier one that is not stored yet
  const pumpSends = (): void => {
    if (!canSend()) return;
    const on = transport;
    const inst = (installed as Installed).instance;
    const s = state();
    const ps = s.seed;
    // a seed acknowledged but not stored still keeps its dependents back
    const held = new Set(parkedBySeed(durable()));
    if (seedHeld !== null) held.add(seedHeld);
    if (ps && otherVersion(ps)) held.add(ps.version);
    for (const env of sendQueue(s)) {
      if (held.has(env.version) || sent.has(sentMark(env.version, inst)))
        continue;
      // a room known to be empty takes only a marked seed
      if (knownEmpty && env.version !== ps?.version) continue;
      if (!isDurableWrite(env.version)) break;
      sendEnv(on, env, inst);
      if (!canSend()) return;
    }
  };

  const offered = (): {
    env: OpEnvelope;
    intent: Intent;
    cause: ConflictCause;
  }[] => {
    // a cleared journal holds no answer to give, from the call on
    if (discarded()) return [];
    const s = state();
    const d = durable();
    // a conflict a pending seed carries is not offered, nor one a lost seed carried until what it
    // carried is decided
    const hidden = new Set([
      ...(s.seed?.conflicts ?? []),
      ...lostConflictsHidden(s),
    ]);
    const stored = new Map(
      heldConflicts(d).map((c) => [c.env.version, c.verdict]),
    );
    return heldConflicts(s)
      .filter(
        (c) =>
          !hidden.has(c.env.version) &&
          stored.get(c.env.version) === c.verdict &&
          c.intent !== null,
      )
      .map((c) => ({
        env: c.env,
        intent: c.intent as Intent,
        cause: c.verdict as ConflictCause,
      }));
  };

  // a conflict whose answer is under way takes no second one
  const isOffered = (version: number): boolean =>
    !calls.some((c) => c.answers === version) &&
    offered().some((c) => c.env.version === version);

  const conflicts = (): readonly MeshConflict[] =>
    offered().map((c) => ({
      ...c,
      discard: () =>
        step(() => {
          if (!usable() || !isOffered(c.env.version)) return;
          void submit([
            {
              k: 'answered',
              origin: c.env.origin,
              version: c.env.version,
              how: 'discard',
              replacement: null,
            },
          ]);
        }),
      reauthor: () =>
        step(() => {
          if (
            running !== null ||
            !usable() ||
            !opt.reauthor ||
            !isOffered(c.env.version)
          )
            return false;
          if (validateOps(c.intent.raws) !== null) return false;
          // a write made before the call is recorded on its own, not as part of the answer
          sync.flush();
          // that flush can end the session, or record an earlier answer to this conflict
          if (!usable() || !isOffered(c.env.version)) return false;
          let isDone = false;
          let isAnswered = false;
          const { raised, isOpen } = inCall(
            () => {
              opt.reauthor?.(c.intent);
              isDone = true;
            },
            (caught) => {
              // the replacement carries the very ops the shell was handed. A shell that copied them
              // is read by position, and only when its call returned
              const replacement =
                caught.find((x) => x.intent.raws === c.intent.raws) ??
                (isDone ? caught[0] : undefined);
              const isStored = recordWrites(
                caught,
                replacement && {
                  k: 'answered',
                  origin: c.env.origin,
                  version: c.env.version,
                  how: 'reauthor',
                  replacement: replacement.env.version,
                },
              );
              isAnswered = isStored && !!replacement;
            },
            { answers: c.env.version, isStaged: true },
          );
          if (raised) throw raised.error;
          return isAnswered || isOpen;
        }),
    }));

  const unstored = (): readonly UnstoredWrite[] => {
    if (discarded()) return [];
    const d = durable();
    const stored = new Map(
      unstoredWrites(d).map((w) => [w.env.version, w.verdict]),
    );
    return unstoredWrites(state()).flatMap((w) => {
      const reason = UNSTORED_REASON[w.verdict];
      if (!reason || !w.intent || stored.get(w.env.version) !== w.verdict)
        return [];
      return [
        {
          env: w.env,
          intent: w.intent,
          reason,
          dismiss: () =>
            step(() => {
              if (!usable()) return;
              if (!unstored().some((x) => x.env.version === w.env.version))
                return;
              void submit([
                {
                  k: 'reported',
                  origin: w.env.origin,
                  version: w.env.version,
                  verdict: w.verdict,
                },
              ]);
            }),
        },
      ];
    });
  };

  // the group holding a refusal's verdict has landed, as the journal counts its landings
  const refusalStored = (r: Refusal): boolean => journal.landed() >= r.group;

  // what a waiter is told as things stand, null while it waits. Telling one runs nothing before the
  // next is told, so one answer holds for all of them
  const waiterAnswer = (): ((w: Waiter) => void) | null => {
    if (ending) {
      const failure =
        endFailure() ?? (kept() ? new Error(ending.reason) : undefined);
      return failure ? (w) => w.reject(failure) : (w) => w.resolve();
    }
    const [held] = offered();
    if (held) return (w) => w.reject(new Error(`conflict: ${held.cause}`));
    return outstanding() || isAhead() ? null : (w) => w.resolve();
  };

  // no record tells the session that the document shows no more than what is sent: while a waiter
  // waits for that, the engine is watched
  const awaitSettled = (): void => {
    if (ending || settling || !waiters.length || !isAhead()) return;
    const watch = createWatch(
      () => void isAhead(),
      () =>
        queueMicrotask(() => {
          watch.destroy();
          if (settling !== watch) return;
          settling = null;
          step(release);
        }),
      true,
    );
    settling = watch;
    watch.run();
  };

  const settleWaiters = (): void => {
    // a clear begun rejected every waiter at its call, and rejects each one asked since at once
    if (clearing !== null && !ending) return;
    // a refusal rejects the waiters pending when its verdict is stored, before anything resolves them
    for (const r of [...refusals]) {
      if (!refusalStored(r)) continue;
      refusals = refusals.filter((x) => x !== r);
      const pending = waiters;
      waiters = [];
      for (const w of pending) w.reject(new Error(`refused: ${r.reason}`));
    }
    if (!waiters.length) return;
    const answer = waiterAnswer();
    if (!answer) return awaitSettled();
    const pending = waiters;
    waiters = [];
    for (const w of pending) answer(w);
  };

  // the continuation after every change: release what storage allows, settle waiters, tell the shell
  let releasing = false;
  let again = false;
  const release = (): void => {
    if (!told()) return settleWaiters();
    if (releasing) {
      again = true;
      return;
    }
    releasing = true;
    try {
      do {
        again = false;
        pumpSends();
        settleWaiters();
        const list = offered();
        const key = list.map((c) => `${c.env.version}:${c.cause}`).join(',');
        // an outdated session tells nothing more: the list is still there to read
        if (key !== lastConflicts && ending?.reason !== 'schema') {
          lastConflicts = key;
          hooks.onConflicts?.(conflicts());
        }
        declare();
        hooks.onChange?.();
      } while (again);
    } finally {
      releasing = false;
    }
  };

  const unsubChange = journal.onChange(() => step(release));
  // after either ending nothing more can become durable: a session that had already ended keeps its
  // reason, and its waiters reject with it
  const journalEnded = (): void => {
    if (ending) ackFailure ??= new Error(ending.reason);
    release();
  };
  const unsubEnd = journal.onEnd((end) =>
    step(() => {
      if (closed) return journalEnded();
      if (end.kind === 'cleared') terminal('closed', 'cleared', true);
      else terminal('ejected', end.kind, true);
    }),
  );

  // writes emitted and never recorded: they are never sent and stay outstanding
  const neverSaved = (caught: readonly JournalRecord[]): void => {
    if (!caught.length) return;
    unsaved += caught.length;
    if (ending) ackFailure ??= new Error(ending.reason);
    release();
  };

  // own writes that belong together, recorded as one group, after the answer they are part of
  const recordWrites = (
    caught: readonly OwnWrite[],
    answer?: JournalRecord,
  ): boolean => {
    if (!caught.length) return false;
    if (!usable()) {
      neverSaved(caught);
      return false;
    }
    for (const w of caught) ingestOwn(w.env);
    void submit(answer ? [answer, ...caught] : caught);
    return true;
  };

  const closeCall = (call: Call): void => {
    calls.splice(calls.indexOf(call), 1);
    call.close(call.caught);
  };

  /**
   * Runs `fn`; the numbers the engine took meanwhile are its group. A raise changes nothing of that:
   * what `fn` left untold is told by one more flush, and what is untold after it keeps the group open.
   */
  const inCall = (
    fn: () => void,
    close: Call['close'],
    how: Pick<Call, 'answers' | 'isStaged'>,
  ): { raised?: { readonly error: unknown }; isOpen: boolean } => {
    const call: Call = {
      ...how,
      from: own(),
      to: Number.POSITIVE_INFINITY,
      caught: [],
      close,
    };
    calls.push(call);
    running = call;
    let raised: { readonly error: unknown } | undefined;
    try {
      fn();
      sync.flush();
    } catch (error) {
      raised = { error };
      try {
        sync.flush();
      } catch {
        // the first raise stands
      }
    } finally {
      running = null;
    }
    call.to = own();
    const isOpen =
      usable() && (call.caught.at(-1)?.env.version ?? call.from) < call.to;
    if (!isOpen) closeCall(call);
    return { raised, isOpen };
  };

  // a group is submitted; a verdict in it that is not a conflict rejects the waiters pending once
  // it is stored
  const record = (group: readonly JournalRecord[]): Promise<void> | null => {
    const n = journal.submitted() + 1;
    const mine = group.flatMap((r): Refusal[] => {
      const reason = r.k === 'judged' ? UNSTORED_REASON[r.verdict] : undefined;
      return r.k === 'judged' && reason ? [{ reason, group: n }] : [];
    });
    // noted before the submission, whose own change notification already settles waiters
    refusals.push(...mine);
    const landed = submit(group);
    if (!landed) refusals = refusals.filter((r) => !mine.includes(r));
    return landed;
  };

  const judged = (version: number, verdict: JournalVerdict): JournalRecord => ({
    k: 'judged',
    origin: journalOrigin as string,
    version,
    verdict,
  });
  const ackedRec = (version: number, receipt = false): JournalRecord => ({
    k: 'acked',
    origin: journalOrigin as string,
    version,
    ...(receipt ? { receipt: true as const } : {}),
  });

  const pendingVersion = (version: number): boolean =>
    !!journalOrigin && isPendingWrite(state(), journalOrigin, version);

  const entryOf = (
    s: JournalState,
    version: number,
  ): JournalEntry | undefined =>
    s.entries.find((e) => e.env.version === version);

  // the writes a pending seed keeps out of the send queue: what it carries and the writes after it
  const parkedOf = (s: JournalState): number[] =>
    s.seed ? parkedBySeed(s) : [];

  // a seed admitted: it and every pending entry it carries are acknowledged, and each refused write
  // whose effect it carries is subsumed, a held conflict and a write listed as not stored alike
  const seedAcked = (seed: JournalSeed, receipt = false): JournalRecord[] => {
    const s = state();
    const answerable = new Set(
      s.entries
        .filter(
          (e) =>
            e.verdict !== null &&
            !e.env.seed &&
            (isConflictVerdict(e.verdict) || isUnstoredVerdict(e.verdict)),
        )
        .map((e) => e.env.version),
    );
    return [
      ackedRec(seed.version, receipt),
      ...seed.carried
        .filter((v) => pendingVersion(v))
        .map((v) => ackedRec(v, receipt)),
      ...seed.conflicts
        .filter((v) => answerable.has(v))
        .map((v) => judged(v, 'subsumed')),
    ];
  };

  const admittedOwn = (origin: string, version: number): void => {
    if (origin !== journalOrigin) return;
    // an own seed admitted: the room is no longer empty
    if (entryOf(state(), version)?.env.seed) knownEmpty = false;
    if (!installed || !pendingVersion(version)) return;
    const seed = state().seed;
    void record(
      seed?.version === version ? seedAcked(seed) : [ackedRec(version)],
    );
  };

  // a refused write's local effect stays in the store until a snapshot installs, so one is owed
  const refusedEffect = (version: number): void => {
    inStore.add(version);
    raiseOwed();
  };

  // a seed the relay refused (`'seeded'`, or `order`: the room is not empty): it is judged and a
  // snapshot is owed. What it carried is discarded now only where a snapshot of a room that is not
  // empty already removed it from the store in this boot (the seed was contested), and its carried
  // conflicts are offered then; everything else stays parked or hidden until the next install
  const seedLost = (version: number, verdict: 'seeded' | 'order'): void => {
    if (!pendingVersion(version)) return raiseOwed();
    const replaced = replacedFor.has(version);
    const s = state();
    const gone =
      s.seed?.version === version
        ? parkedOf(s).filter((v) => outOfStore.has(v))
        : [];
    void record([
      judged(version, verdict),
      ...gone.map((v) => judged(v, 'discarded')),
    ]);
    if (replaced) offeredAtLoss.add(version);
    raiseOwed();
  };

  // a host refusal of a seed is no verdict: nothing is judged or reported, what it carries and parks
  // stays so, a snapshot is owed; the answer frees the seed to be handed over again on this
  // connection, at or after the next installing welcome
  const seedHostRefused = (version: number, inst: string): void => {
    if (pendingVersion(version)) {
      sent.delete(sentMark(version, inst));
      seedHeld = version;
    }
    raiseOwed();
  };

  const onDrop = (msg: DropMsg): void => {
    if (!ownOrigins.has(msg.origin)) return;
    if (msg.reason === 'duplicate') {
      admittedOwn(msg.origin, msg.version); // the room holds it: this is the acknowledgement
      return;
    }
    if (msg.reason === 'generation') {
      // not a verdict: the write stays pending. A drop stamped with the held generation or a newer
      // one raises a debt, compared by index; one stamped with an older index of the same lineage
      // does not: the install past it already sent the write again under the held generation
      const at = installed;
      const of = gens.get(msg.instance);
      const older =
        !!at && !!of && of.lineage === at.lineage && of.index < at.index;
      if (!older) raiseOwed();
      return;
    }
    // nothing is judged while the handshake is suspended: the write stays pending
    if (suspended) return;
    // a write has one terminal verdict, the first: an answer about a write that is not pending changes nothing
    if (msg.origin !== journalOrigin || !pendingVersion(msg.version)) return;
    const isSeed = !!entryOf(state(), msg.version)?.env.seed;
    if (msg.reason === 'schema' && isSeed) return outdated();
    if (msg.reason === 'compacting' && isSeed)
      return seedHostRefused(msg.version, msg.instance);
    if (msg.reason === 'seeded') return seedLost(msg.version, 'seeded');
    if (msg.reason === 'order' && isSeed) return seedLost(msg.version, 'order');
    void record([judged(msg.version, msg.reason)]);
    refusedEffect(msg.version);
  };

  const newerShape = (env: SeqEnvelope): boolean =>
    opt.schemaVersion !== undefined &&
    env.schemaVersion !== undefined &&
    env.schemaVersion > opt.schemaVersion;

  // false when it raised, which is reported
  const reported = (fn: () => void): boolean => {
    try {
      fn();
      return true;
    } catch (error) {
      hooks.onCallbackError?.(error);
      return false;
    }
  };

  /** One relay delivery; true when it broke its origin's order, so a snapshot is now owed. */
  const applyRemote = (env: SeqEnvelope): boolean => {
    if (closed) return false; // a delta welcome keeps iterating after an eject — nothing lands past it
    // a newer data shape is the room's, whatever generation carried it (a migration row belongs to
    // the generation it closes)
    if (newerShape(env)) {
      terminal('ejected', 'schema');
      return false;
    }
    const inst = heldInstance();
    // the generation fence: an envelope of another generation is never ingested, and teaches nothing
    if (inst !== undefined && env.instance !== inst) return false;
    // sequence knowledge advances on every relay-delivered envelope, before any deduplication
    lastSeq = Math.max(lastSeq, env.seq);
    maxSeq = Math.max(maxSeq, env.seq);
    hooks.onSynced?.();
    if (ownOrigins.has(env.origin)) {
      admittedOwn(env.origin, env.version);
      return false;
    }
    // an envelope the engine will drop is handed to it for the drop alone: it is no delivery
    if (env.proto !== OP_PROTO_VERSION || validateEnvelope(env) !== null) {
      reported(() => sync.receive(env));
      return false;
    }
    const verdict = admitLocal(admission, env, gen?.preCutMax);
    if (verdict === 'duplicate') return false; // a duplicate delivery applies nothing
    if (verdict === 'below-max') {
      // a version below one already delivered: the feed broke this origin's order. Nothing of it is
      // ingested; a snapshot holds it
      return true;
    }
    cover.ingest(env);
    // a raise leaves the envelope taken whole or not at all, and the number says which. One that was
    // not taken is not sent again: a snapshot holds it
    if (
      !reported(() => sync.receive(env)) &&
      sync.versionOf(env.origin) < env.version
    ) {
      giveUp(transport);
      return false;
    }
    reported(() => collectAt(env));
    hooks.onRemote?.({ seq: env.seq, writer: env.writer, ops: env.ops });
    return false;
  };

  // whether the engine took a snapshot, asked only after a raise: it takes one whole or not at all
  // and does not say which. Its applied frontier cannot tell, as it keeps what a snapshot removed
  const isTaken = (
    registers: readonly RegisterCheckpoint[],
    pending: readonly OpEnvelope[],
  ): boolean => {
    const asked = createConvergingApply();
    asked.load(registers);
    for (const env of pending) asked.ingest(env, { local: true });
    const live = (of: Pick<OpSync<T>, 'liveUnder'>): string =>
      JSON.stringify(
        of
          .liveUnder([])
          .map((r) =>
            JSON.stringify([
              r.path,
              r.siblings.map((s) => [s.hlc.p, s.hlc.l, s.origin].join()).sort(),
            ]),
          )
          .sort(),
      );
    return live(sync) === live(asked);
  };

  /**
   * Hydrate the op engine from `registers` with `pending` own writes re-applied over them. What
   * application code raised once the engine had taken them is returned: the snapshot is installed.
   */
  const hydrateWith = (
    registers: readonly RegisterCheckpoint[],
    wm: Readonly<Record<string, number>>,
    pending: readonly OpEnvelope[],
  ): { readonly error: unknown } | undefined => {
    const conv = createConvergingApply({ policies: opt.policies });
    conv.load(registers);
    // own origins are left out of the watermark: exactly `pending` is re-applied, nothing else
    const theirs: Record<string, number> = {};
    for (const [o, v] of Object.entries(wm))
      if (!ownOrigins.has(o)) theirs[o] = v;
    const root = conv.materialize() as T;
    let raised: { readonly error: unknown } | undefined;
    try {
      sync.hydrate({ root, registers: [...registers], wm: theirs }, pending);
    } catch (error) {
      if (!isTaken(registers, pending)) throw error;
      raised = { error };
    }
    // a snapshot from a relay that collected less than this client may (or none at all) holds what
    // no later write here would reach
    try {
      sync.settle(bound());
    } catch (error) {
      raised ??= { error };
    }
    return raised;
  };

  const eligible = (
    b: JournalBinding,
    g: JournalBinding & { replayBase: number },
  ) => b.lineage === g.lineage && b.index >= g.replayBase;

  const adoptedRec = (
    msg: WelcomeMsg,
    evidence: ReturnType<typeof ownEpochs> | undefined,
  ): JournalRecord => ({
    k: 'adopted',
    gen: {
      lineage: msg.lineage,
      instance: msg.instance,
      index: msg.index,
      replayBase: msg.replayBase,
    },
    ...(evidence ? { evidence: evidence.map((x) => ({ ...x })) } : {}),
  });

  // nothing is sent on this connection before the install's group is stored: the new installation
  // is the current one before its group is submitted, as submitting runs the send queue
  const submitInstall = (
    msg: WelcomeMsg,
    group: readonly JournalRecord[],
  ): boolean => {
    const mine: Installed = {
      lineage: msg.lineage,
      instance: msg.instance,
      index: msg.index,
      landed: false,
    };
    installed = mine;
    const landed = record(group);
    if (!landed) return false;
    landed.then(
      () =>
        step(() => {
          mine.landed = true;
          if (installed === mine) release();
        }),
      () => undefined,
    );
    return true;
  };

  const takeGeneration = (
    msg: SnapshotWelcome,
  ): readonly RegisterCheckpoint[] => {
    const registers = msg.seed ?? msg.registers;
    gen = {
      instance: msg.instance,
      index: msg.index,
      reason: msg.reason,
      policy: msg.policy,
      extent: msg.extent,
      preCutMax: msg.preCutMax,
      seq: msg.seq,
    };
    admission = admissionOf(msg);
    cover = createRegisterStore();
    cover.load(registers);
    cover.settle(bound());
    return registers;
  };

  // an install reads the journal, so every write the engine took is recorded first
  const recordAll = (): void => {
    sync.flush();
    if (!quiet() && untold())
      throw new Error(
        `[@mmstack/mesh] the room's state arrived while a subscriber of the engine was being told of a write of this client, after another subscriber threw. It is not installed over writes that are not recorded yet: the session connects again and asks for it.`,
      );
  };

  /**
   * A welcome of a room that is empty. With no pending seed, a seed of the store as it stands that
   * carries every pending write and, in a live session, the refused writes whose effect is still in
   * the store; with a pending seed of this instance and version, the same seed stays pending; with
   * one of another instance or version, a new seed supersedes it. `adopted` first, in one group.
   */
  const emptyWelcome = (msg: WelcomeMsg, carriedRefused: number[]): boolean => {
    if (msg.mode === 'snapshot') takeGeneration(msg);
    // so what the op log held is carried by the seed
    recordAll();
    if (quiet()) return false;
    const s = state();
    const ps = s.seed;
    const receipts = msg.mode === 'snapshot' ? msg.receipts : undefined;
    const named = pendingEnvelopes(s)
      .filter(
        (env) =>
          env.version !== ps?.version &&
          !!receipts &&
          receiptsHold(receipts, env.origin, env.version),
      )
      .map((env) => env.version);
    const group: JournalRecord[] = [
      adoptedRec(msg, msg.mode === 'snapshot' ? [] : undefined),
      ...named.map((v) => ackedRec(v, true)),
    ];
    const psBind = ps ? entryOf(s, ps.version)?.bind : undefined;
    const same = !!ps && psBind?.instance === msg.instance && !otherVersion(ps);
    sync.adopt(msg.instance);
    if (!same) {
      if (ps) group.push(judged(ps.version, 'superseded'));
      // a write a snapshot of a room that is not empty removed from the store is not held by the
      // store, so the new seed neither holds nor lists it: it is discarded
      const pending = pendingEnvelopes(s)
        .map((env) => env.version)
        .filter((v) => v !== ps?.version && !named.includes(v));
      for (const v of pending)
        if (outOfStore.has(v)) group.push(judged(v, 'discarded'));
      const tail = pending.filter((v) => !outOfStore.has(v));
      // only a live session carries conflicts: what this boot took off the wire, and what a seed it
      // minted carried (pending and superseded now, or lost with its conflicts still hidden)
      const lostHidden = lostConflictsHidden(s);
      const oldKey =
        ps?.version ?? (lostHidden.length ? s.lost?.version : null);
      const replacedOld = !!ps && replacedFor.has(ps.version);
      const old =
        oldKey != null && !replacedOld && seededHere.has(oldKey)
          ? ps
            ? ps.conflicts
            : (s.lost?.conflicts ?? [])
          : [];
      const conflicts = [...new Set([...old, ...carriedRefused])];
      // the seed of a room that is empty: one root `set` of the store as it stands, through the
      // engine, checked by the emit-side policy as a seed. A write the engine took up before it in
      // the same call is carried; one told late is recorded with its adoption all the same
      let isInstalled = false;
      const { raised } = inCall(
        () => sync.seed(),
        (caught) => {
          const at = caught.findIndex((w) => w.env.seed === true);
          if (at < 0 || !usable()) {
            recordWrites(caught);
            return;
          }
          const { env } = caught[at];
          const older = caught.slice(0, at);
          for (const w of caught) ingestOwn(w.env);
          seededHere.add(env.version);
          group.push(
            ...older,
            {
              k: 'seed',
              env,
              carried: [...tail, ...older.map((w) => w.env.version)],
              conflicts,
              ...(opt.schemaVersion !== undefined
                ? { schema: opt.schemaVersion }
                : {}),
            },
            ...caught.slice(at + 1),
          );
          if (installing) isInstalled = submitInstall(msg, group);
          else void record(group);
        },
        { isStaged: false },
      );
      if (raised && !quiet()) hooks.onCallbackError?.(raised.error);
      return isInstalled;
    }
    return submitInstall(msg, group);
  };

  /**
   * An install of a welcome of a room that is not empty, as one group: `adopted`; `acked` for every
   * pending write the receipts name; `judged` for every write that will not continue. A snapshot
   * replaces the store with its registers and replays exactly the writes that continue. A passing
   * client that was away for more cuts than the room answers for expires every pending write, or
   * none: one that was never sent can stand on one that was.
   */
  const install = (msg: WelcomeMsg): boolean => {
    // so what the op log held is replayed
    recordAll();
    if (quiet()) return false;
    const s = state();
    const snapshot = msg.mode === 'snapshot';
    const registers = snapshot ? takeGeneration(msg) : undefined;
    const receipts = snapshot ? msg.receipts : undefined;
    const away =
      snapshot &&
      opt.passing === true &&
      !!journalOrigin &&
      !!s.gen &&
      s.gen.lineage === msg.lineage &&
      s.gen.index < (msg.floor ?? 0) &&
      !Object.hasOwn(msg.receipts, journalOrigin) &&
      s.entries.some((e) => e.verdict === null && e.env.version <= maxSent);
    const notStored: JournalVerdict = away ? 'expired' : 'discarded';
    const named = (v: number): boolean =>
      !!receipts && !!journalOrigin && receiptsHold(receipts, journalOrigin, v);
    const acks: JournalRecord[] = [];
    const verdicts: JournalRecord[] = [];
    let skip = new Set<number>();
    let replaced: readonly number[] = [];
    // a seed lost to the relay meets a welcome that is not empty: the store is replaced, so what it
    // carried and the writes recorded behind it are discarded here, receipts first
    const lost = lostParked(s);
    for (const v of lost)
      if (named(v)) acks.push(ackedRec(v, true));
      else verdicts.push(judged(v, notStored));
    if (lost.length) skip = new Set(lost);
    // a pending seed meets a welcome that is not empty: named by the receipts it was admitted (the
    // writes after it go on as ordinary pending writes of its generation); of its own instance and
    // version it is contested and stays pending with what it parks; otherwise it is fenced
    const ps = s.seed;
    if (ps) {
      const parked = parkedOf(s);
      const unnamed = parked.filter((v) => !named(v));
      const bind = entryOf(s, ps.version)?.bind;
      if (named(ps.version)) {
        for (const r of seedAcked(ps, true))
          (r.k === 'acked' ? acks : verdicts).push(r);
        skip = new Set([ps.version, ...ps.carried]);
      } else if (bind?.instance === msg.instance && !otherVersion(ps)) {
        skip = new Set([ps.version, ...unnamed]);
        // a snapshot of a room that is not empty replaces the store outright: the seed and what it
        // parks are not replayed over it
        if (snapshot) {
          replaced = [ps.version, ...unnamed];
        }
      } else {
        verdicts.push(
          judged(ps.version, 'fenced'),
          ...unnamed.map((v) => judged(v, notStored)),
        );
        skip = new Set([ps.version, ...unnamed]);
      }
    }
    const ctx = gen ? coverContext(gen, admission) : undefined;
    // the snapshot's own evidence, before any replayed write joins it
    const evidence = msg.mode === 'snapshot' ? admissionOf(msg) : undefined;
    const target = {
      lineage: msg.lineage,
      instance: msg.instance,
      index: msg.index,
      replayBase: msg.replayBase,
    };
    const replay: OpEnvelope[] = [];
    // the pending tail in causal order: what the receipts name is acknowledged, the rest goes on
    const tail = trimByReceipts(
      s.entries.filter((e) => e.verdict === null && !skip.has(e.env.version)),
      receipts ?? {},
    );
    for (const e of tail.trimmed) acks.push(ackedRec(e.env.version, true));
    for (const e of tail.keep) {
      const env = e.env;
      const v = env.version;
      if (away) {
        verdicts.push(judged(v, 'expired'));
        continue;
      }
      // the relay admitted a later write of this origin, or stamped one above it, and never this
      // one: it was refused and the answer was not heard. Replayed, it would hold what the room
      // no longer may
      if (evidence && gen && ruledOut(gen.preCutMax, evidence, env)) {
        verdicts.push(judged(v, 'uncovered'));
        continue;
      }
      const b = e.bind ?? target;
      // the pre-check gates a handoff into a newer generation: a write already handed into this
      // instance on this connection is inside it, and the relay's answer to that copy is on its way
      if (b.instance !== msg.instance && !sent.has(sentMark(v, msg.instance))) {
        if (!eligible(b, target)) {
          verdicts.push(judged(v, 'discarded'));
          continue;
        }
        if (ctx && uncoveredCites(cover, ctx, env).length) {
          verdicts.push(judged(v, 'uncovered'));
          continue;
        }
      }
      if (snapshot) ingestOwn(env);
      replay.push(env);
    }
    const own = registers ? ownEpochs(registers, sync.origin) : undefined;
    if (!submitInstall(msg, [adoptedRec(msg, own), ...acks, ...verdicts]))
      return false;
    sync.adopt(msg.instance);
    const raised =
      snapshot && registers
        ? hydrateWith(registers, msg.wm, replay)
        : undefined;
    // the store no longer holds the seed, nor what it parks
    const [seed, ...parkedOut] = replaced;
    if (seed !== undefined) replacedFor.add(seed);
    for (const v of parkedOut) outOfStore.add(v);
    if (raised) hooks.onCallbackError?.(raised.error);
    return true;
  };

  // a snapshot welcome of the held lineage that would install an earlier state: an older generation,
  // or the installed one older than its snapshot or than traffic already delivered. Where this boot
  // has not installed the generation the journal holds (it installed nothing yet, or its install
  // raised), only that binding is compared. Another lineage is a room created anew, never fenced
  const earlierState = (msg: SnapshotWelcome): boolean => {
    const held = state().gen;
    if (!held || held.lineage !== msg.lineage) return false;
    const verdict = welcomeVerdict(
      gen?.instance === held.instance
        ? { index: gen.index, instance: gen.instance, seq: gen.seq, maxSeq }
        : { index: held.index, instance: held.instance, seq: 0, maxSeq: 0 },
      msg,
    );
    return verdict === 'stale' || verdict === 'older-than-traffic';
  };

  const handle = (msg: ServerMsg): void => {
    if (msg.room !== opt.room) return;
    // a hook can close or clear the session, so it is asked again after each one
    const t = transport;
    const gone = (): boolean => quiet() || transport !== t;
    switch (msg.t) {
      case 'welcome': {
        const fenced = msg.mode === 'snapshot' && earlierState(msg);
        // an echoed id this connection did not issue, or that was answered before, is dropped: the
        // welcome is then handled as one sent unprompted. A fenced welcome answers no hello
        const rid =
          !fenced && validRid(msg.rid) && asked.has(msg.rid)
            ? msg.rid
            : undefined;
        if (rid !== undefined) {
          schedule.clear(asked.get(rid));
          asked.delete(rid);
          answeredId = Math.max(answeredId, rid);
        }
        // a room whose data shape is newer than this client's: the session ends before anything of
        // the welcome is installed
        if (
          opt.schemaVersion !== undefined &&
          msg.schemaVersion > opt.schemaVersion
        )
          return outdated();
        peers = new Map(msg.peers.map((p) => [p.origin, p]));
        hooks.onPeers?.(peers);
        members = [
          ...new Set(msg.members.filter((origin) => origin !== sync.origin)),
        ];
        hooks.onMembers?.(members);
        // nothing of an earlier state is installed: it records nothing, teaches no sequence and
        // pays no debt
        if (fenced || gone()) return;
        const heldBefore = heldInstance();
        const snapshot = msg.mode === 'snapshot';
        // a non-snapshot welcome of an instance this boot holds no state of cannot be used: the
        // handshake is suspended (nothing is sent, acked or judged) until a snapshot installs
        if (!snapshot && (suspended || lastInst !== msg.instance)) {
          suspended = true;
          welcomedHere = false;
          installed = null;
          if (status !== 'reconnecting') setStatus('reconnecting');
          raiseOwed();
          release();
          return;
        }
        // the refused writes whose effect is still in the store, read before anything below clears them
        const carriedRefused = [...inStore];
        seedHeld = null;
        lastInst = msg.instance;
        lastSeq = msg.seq;
        lastEmpty = msg.empty;
        known({
          lineage: msg.lineage,
          instance: msg.instance,
          index: msg.index,
        });
        if (snapshot && rid !== undefined && rid > owedAfter) owed = false;
        // every installed snapshot of a room that is not empty replaces the store and so removes the
        // refused effects, prompted or not; an empty one removes nothing
        if (snapshot && !msg.empty) inStore.clear();
        askSnapshot();
        knownEmpty = msg.empty;
        const delivered = maxSeq;
        if (msg.instance !== heldBefore) {
          // a new generation starts with nobody pressed, and with no traffic of its own yet
          pressed = false;
          maxSeq = 0;
          declared = { ready: false, instance: msg.instance };
        }
        // an empty welcome is a snapshot welcome first: everything above applies to it
        installing = true;
        const before = { gen, admission, cover };
        let ok = false;
        try {
          ok = msg.empty ? emptyWelcome(msg, carriedRefused) : install(msg);
        } catch (error) {
          hooks.onCallbackError?.(error);
        } finally {
          installing = false;
        }
        if (quiet()) return;
        if (!ok) {
          // the document is the one from before the welcome, and still shows what was refused
          ({ gen, admission, cover } = before);
          // unless the journal adopted the new room already, whose traffic is counted from nothing
          if (heldInstance() === heldBefore) maxSeq = delivered;
          for (const v of carriedRefused) inStore.add(v);
          giveUp(t);
          return;
        }
        suspended = false;
        if (rid !== undefined) {
          // an answered hello starts both ladders again
          timedOut = 0;
          attempts = 0;
        }
        if (msg.mode === 'delta')
          for (const env of msg.envs) {
            if (applyRemote(env)) raiseOwed();
            // the connection was given up: the rest is in the snapshot the next one asks for
            if (transport !== t) return;
          }
        // a delta can end the session (a newer data shape): never revive to live
        if (quiet()) return;
        hooks.onSynced?.();
        if (snapshot) hooks.onResync?.(lastSeq);
        if (snapshot && gen && msg.instance !== announcedInst) {
          announcedInst = msg.instance;
          hooks.onGeneration?.({
            instance: gen.instance,
            index: gen.index,
            reason: gen.reason,
            policy: gen.policy,
          });
        }
        if (gone()) return;
        setStatus('live');
        if (hasPresence)
          send(t, {
            t: 'presence',
            room: opt.room,
            data: presenceData,
          });
        welcomedHere = true;
        // the relay resets every declaration at a join and at a cut
        const inst = heldInstance();
        declared = inst ? { ready: false, instance: inst } : undefined;
        declare();
        release();
        const replay = heldDirects;
        heldDirects = [];
        for (const held of replay) {
          if (gone()) return;
          hooks.onDirect?.(held);
        }
        return;
      }
      case 'env':
        // nothing of the room before this connection's welcome: the welcome carries what came before it
        if (!welcomedHere) return;
        if (applyRemote(msg.env)) raiseOwed();
        return;
      case 'presence': {
        const next = new Map(peers);
        if (msg.gone) next.delete(msg.peer.origin);
        else next.set(msg.peer.origin, msg.peer);
        peers = next;
        hooks.onPeers?.(peers);
        return;
      }
      case 'member': {
        // a leave discards what that origin sent before the welcome
        if (msg.gone)
          heldDirects = heldDirects.filter((h) => h.from !== msg.origin);
        if (members === undefined || msg.origin === sync.origin) return;
        members = msg.gone
          ? members.filter((origin) => origin !== msg.origin)
          : members.includes(msg.origin)
            ? members
            : [...members, msg.origin];
        hooks.onMembers?.(members);
        return;
      }
      case 'eject':
        if (msg.writer === opt.writer) terminal('ejected', msg.reason);
        return;
      case 'reject':
        // a later hello of this origin took the seat: a reset, and a reconnect
        if (msg.reason === 'displaced') return reset('displaced');
        // a hello older than the room's data shape
        if (msg.reason === 'schema') return outdated();
        terminal('ejected', msg.reason);
        return;
      case 'settled':
        reported(() => sync.settle(msg.settled));
        cover.settle(msg.settled);
        return;
      case 'compaction':
        hooks.onCompaction?.({
          count: msg.count,
          budget: msg.budget,
          ready: msg.ready,
        });
        return;
      case 'drop':
        onDrop(msg);
        return;
    }
  };

  const receiveDirect = (msg: ServerDirectMsg): void => {
    // a frame version this side does not speak is refused whole: nothing else of it is read
    if (msg.v !== MESH_DIRECT_VERSION) {
      if (isDevMode() && !versionWarned) {
        versionWarned = true;
        console.warn(
          `[@mmstack/mesh] dropped a direct frame of version ${String(msg.v)}; this side speaks ${MESH_DIRECT_VERSION}`,
        );
      }
      return;
    }
    if (welcomedHere) hooks.onDirect?.(msg);
    else if (heldDirects.length < HELD_DIRECTS) heldDirects.push(msg);
    else if (isDevMode() && !heldWarned) {
      heldWarned = true;
      console.warn(
        `[@mmstack/mesh] more than ${HELD_DIRECTS} direct frames arrived before the welcome; the rest are dropped`,
      );
    }
  };

  // the connection is gone (closed by the transport, or reset by this client): a reconnect is
  // scheduled on the one backoff ladder
  const lost = (code: number, reason: string): void => {
    if (quiet()) return;
    transport = null;
    connected = false;
    welcomedHere = false;
    installed = null;
    forgetHellos();
    pressed = false; // a reconnect is a leave and a join: the press does not carry over
    declared = undefined;
    heldDirects = [];
    members = undefined;
    hooks.onMembers?.(members);
    setStatus('reconnecting');
    hooks.onDisconnect?.(code, reason);
    // a hook can end the session or begin a clear: no timer is left behind
    if (quiet()) return;
    const delay = Math.min(
      opt.reconnect?.maxDelayMs ?? 15_000,
      RECONNECT_BASE_MS * 2 ** attempts++,
    );
    reconnectTimer = schedule.set(
      () =>
        step(() => {
          reconnectTimer = undefined;
          connect();
        }),
      delay + Math.random() * JITTER_MS,
    );
  };

  // a hello timed out, the seat was taken by a later hello, or the id counter is at its limit:
  // every frame of this connection is ignored from here on
  const reset = (why: 'timeout' | 'displaced' | 'counter'): void => {
    const t = transport;
    if (!t || quiet()) return;
    unlisten();
    reported(() => t.close());
    // the reporter can end the session or replace the transport
    if (t === transport) lost(1000, why);
  };

  // the application's transport threw, or its code did as something of the room came in: the
  // connection is given up and a reconnect scheduled
  const broken = (
    t: MeshTransport | null,
    why: 'transport' | 'send' | 'raised',
  ): void => {
    unlisten();
    reported(() => t?.close());
    // the reporter can end the session or replace the transport
    if (t === transport) lost(1006, why);
  };

  // application code raised as something of the room came in: the document lacks it, so the room is
  // asked for whole by the next connection. The ladder spaces the tries when the raise comes back
  const giveUp = (t: MeshTransport | null): void => {
    if (quiet()) return;
    if (!t || t !== transport) return raiseOwed();
    owed = true;
    broken(t, 'raised');
  };

  const connect = (): void => {
    if (quiet()) return;
    unlisten();
    // a transport still held is closed once nothing listens to it, so its close is not a loss
    const old = transport;
    transport = null;
    if (old) reported(() => old.close());
    if (quiet()) return;
    let t: MeshTransport;
    try {
      t = opt.transport();
    } catch (error) {
      hooks.onCallbackError?.(error);
      return broken(null, 'transport');
    }
    // the factory can end the session or begin a clear: the new transport is not taken up
    if (quiet()) return void reported(() => t.close());
    transport = t;
    connected = true;
    welcomedHere = false;
    installed = null;
    sent.clear();
    helloId = firstHelloId - 1;
    firstHelloId = 1;
    answeredId = 0;
    owedAfter = 0;
    forgetHellos();
    heldDirects = [];
    // a replaced transport was welcomed, this one is not yet
    if (status === 'live') setStatus('reconnecting');
    try {
      unsubs.push(
        t.onMessage((msg) =>
          arrive(() => {
            if (closed || transport !== t || msg.room !== opt.room) return;
            if (msg.t === 'direct') {
              receiveDirect(msg);
              return;
            }
            const before = ending;
            handle(msg);
            // an eject or a reject that ended the session is still handed on: it is the ending's own
            const own =
              before === null &&
              (msg.t === 'reject' || msg.t === 'eject') &&
              ending?.reason === msg.reason;
            if (told()) hooks.onMessage?.(msg);
            else if (own)
              try {
                opt.hooks.onMessage?.(msg);
              } catch (error) {
                reportTo(opt.hooks, error);
              }
          }),
        ),
      );
      unsubs.push(
        t.onClose((code, reason) =>
          arrive(() => {
            if (closed || transport !== t) return;
            lost(code, reason);
          }),
        ),
      );
    } catch (error) {
      hooks.onCallbackError?.(error);
      if (transport === t) broken(t, 'transport');
      return;
    }
    // a boot sends nothing before its welcome
    sendHello();
  };

  const unsubLocal = sync.subscribe((env, ctx) =>
    step(() => {
      heard = Math.max(heard, env.version);
      let raised: { readonly error: unknown } | undefined;
      if (usable()) {
        let violation: PolicyViolation | null = null;
        try {
          violation = checkEnvelope(
            opt.policy,
            env,
            { ...opt.ctx, writer: opt.writer },
            opt.room,
            // the last sequence this client observed; it can only lag the relay's, so a rule that
            // keys off an empty room is at worst more permissive here than it is at the relay
            { seq: lastSeq, empty: lastEmpty },
          );
        } catch (error) {
          // a rule that throws has given no answer: the write goes to the relay, which judges it,
          // and the caller hears the error
          raised = { error };
        }
        if (violation && usable()) {
          // same outcome the relay's own check would produce one hop later: the emit-side
          // check is an optimization, never the enforcement
          unsaved++;
          hooks.onLocalReject?.(violation);
          terminal('ejected', violation.reason);
          return;
        }
      }
      if (!usable()) {
        // nothing is recorded after the session ended: the write is never sent
        unsaved++;
        ackFailure ??= new Error(ending?.reason ?? 'closed');
        release();
      } else {
        // the intent the engine stamped this envelope from; without one its baseline is unknown, so
        // it is never read as a bump
        const intent: Intent = ctx?.raws
          ? { raws: ctx.raws, bump: !!ctx.bump }
          : intentOf(env, () => Number.POSITIVE_INFINITY);
        const write: OwnWrite = { k: 'write', env, intent };
        const call = calls.find(
          (c) => env.version > c.from && env.version <= c.to,
        );
        if (!call) recordWrites([write]);
        else {
          call.caught.push(write);
          if (call.isStaged) journal.stage(write);
          if (env.version === call.to) closeCall(call);
        }
      }
      if (raised) throw raised.error;
    }),
  );

  const session: MeshSession = {
    // asked while a step runs, it waits its turn in the inbox: it replaces the transport the running
    // step's message arrived on
    connect: () => arrive(connect),
    status: () => status,
    lastSeq: () => lastSeq,
    hasUnacked: () => {
      if (discarded()) return false;
      return unsaved > 0 || untold() || !settledDurably();
    },
    acked: () =>
      ending
        ? endFailure() === undefined && !discarded()
        : usable() && !outstanding(),
    snapshotOwed: () => owed,
    whenAcked: () =>
      new Promise<void>((resolve, reject) => {
        if (clearing !== null && !ending) return reject(new Error('cleared'));
        const waiter = { resolve, reject };
        const answer = waiterAnswer();
        if (answer) return answer(waiter);
        waiters.push(waiter);
        awaitSettled();
      }),
    unackedEnvs: () => {
      const d = pendingEnvelopes(durable());
      const known = new Set(d.map((e) => e.version));
      return [
        ...d,
        ...pendingEnvelopes(state()).filter((e) => !known.has(e.version)),
      ];
    },
    instance: heldInstance,
    generation: () =>
      gen && {
        instance: gen.instance,
        index: gen.index,
        reason: gen.reason,
        policy: gen.policy,
      },
    peers: () => peers,
    sendSignal: (msg) =>
      step(() => {
        if (msg.room === opt.room) send(transport, msg);
      }),
    sendDirect: (to, data) =>
      step(() => {
        send(transport, {
          t: 'direct',
          room: opt.room,
          to,
          v: MESH_DIRECT_VERSION,
          data,
        });
      }),
    setPresence: (data) =>
      step(() => {
        presenceData = data;
        hasPresence = true;
        if (status === 'live') {
          send(transport, { t: 'presence', room: opt.room, data });
        }
      }),
    conflicts,
    unstored,
    declareReady: (next) =>
      step(() => {
        pressed = next;
        declare();
      }),
    clear: () =>
      step(() => {
        if (clearing) return clearing;
        cleared = true;
        if (ending) ackFailure ??= new Error(ending.reason);
        const wipe = journal.clear();
        wipe.catch(() => undefined);
        if (ending) return wipe;
        // the session ends at the wipe's answer, through the journal's ending; until then it tells nothing
        clearing = wipe;
        const pending = waiters;
        waiters = [];
        for (const w of pending) w.reject(new Error('cleared'));
        return wipe;
      }),
    recordTogether: (fn) =>
      step(() => {
        if (running) {
          fn();
          return;
        }
        const { raised } = inCall(fn, (caught) => void recordWrites(caught), {
          isStaged: true,
        });
        if (raised) throw raised.error;
      }),
    close: () =>
      step(() => {
        // after an eject the session already ended; close() only releases the engine
        if (closed) releaseEngine();
        else terminal('closed');
        // a clear begun is cut short: its promise rejects 'closed'
        if (clearing) journal.close();
        unsubChange();
        unsubEnd();
      }),
  };
  covers.set(session, () => cover.checkpoint());
  return session;
}
