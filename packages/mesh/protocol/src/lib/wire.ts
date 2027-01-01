export type Key = string | number;

/**
 * One structural operation. `set` and `delete` change a value at a path; `clear` retires a
 * per-path register without contributing a value (the observed-remove half of a subtree
 * replace). A `clear` is still a WRITE at its path for policy purposes.
 */
export type StoreOp =
  | { kind: 'set'; path: readonly Key[]; next: unknown; prev?: unknown }
  | { kind: 'delete'; path: readonly Key[]; prev: unknown }
  | { kind: 'clear'; path: readonly Key[] };

/** Hybrid logical clock stamp: physical epoch ms + logical counter. */
export type Hlc = { readonly p: number; readonly l: number };

/** The identity of one write at one path: the emitting replica plus its clock stamp. */
export type Dot = { readonly origin: string; readonly hlc: Hlc };

/**
 * What a write of an array carries beside its value. An array travels whole, so the value alone does
 * not tell which fields the author changed and which it only passed on. The stamps do: they name, for
 * every place in the array, the write that put the value there.
 *
 * ```json
 * { "kind": "set", "path": ["todos"], "epoch": 0, "cites": [],
 *   "next": [{ "id": 1, "title": "milk", "done": true }],
 *   "st": {
 *     "base": "12sdyoh.17k2cya",
 *     "origins": ["tab-a", "tab-b"],
 *     "dots": [[0, 1767139200000, 3]],
 *     "places": [[[0, "done"]], [[0, "title"]]],
 *     "seen": [[1, 1767139100000, 0, 25000]]
 *   } }
 * ```
 *
 * Read it like this: this write set `done` in row 0. The write of `tab-a` with the clock
 * `{ p: 1767139200000, l: 3 }` had set `title` there. The author has also met every write of `tab-b`
 * up to `{ p: 1767139100000, l: 0 }`, and none of them shows any more: the last one went 25 seconds
 * after it was made. The `id` has no stamp: it was there when the array got the name in `base`.
 *
 * Beside a `delete`, a `clear` or a value that is no array only `origins` and `seen` are sent. A relay
 * keeps the stamps with the write and never reads them, except to refuse malformed ones.
 */
export type ArrayStamps = {
  /**
   * The name of the array's content when its shape last changed, a hash the author makes; the README
   * of this package says how. Two writes with one name have the same rows in the same places. Always
   * there beside an array, never elsewhere.
   */
  readonly base?: string;
  /** Every origin the stamps speak of, once. `dots` and `seen` refer to it by its index here. */
  readonly origins?: readonly string[];
  /** The other writes that put something in this array: `[origin, p, l]`, and the epoch unless 0. */
  readonly dots?: readonly (readonly [
    origin: number,
    p: number,
    l: number,
    epoch?: number,
  ])[];
  /**
   * What each write put there. `places[0]` belongs to the write that carries the stamps,
   * `places[i]` to `dots[i - 1]`. A place is `[row, ...keys]`, or `[]` for the whole array, and
   * counts for all beneath it that has no stamp of its own. An array inside a row is one value: a
   * place does not lead into it. A place in the lists of several writes is the work of all of them.
   */
  readonly places?: readonly (readonly (readonly (string | number)[])[])[];
  /**
   * `[origin, p, l, lived]`: the latest write met of that origin, where no stamp above says as much.
   * `lived` is how long after `p` it went from the array, and is left out when this very write took
   * it away. It is at most the clock of this write minus `p`. The last to go come first. What went long ago is left out by the author, so the list does
   * not grow with those who ever wrote.
   */
  readonly seen?: readonly (readonly [
    origin: number,
    p: number,
    l: number,
    lived?: number,
  ])[];
};

/**
 * A wire op: a structural {@link StoreOp} plus the causal metadata the per-path register
 * needs. `cites` lists the sibling dot(s) the writer observed at the op's path when it wrote
 * (exactly those get superseded); `epoch` is the op's precedence term, stamped at emission.
 * `st` is there only where the write was made at the path of an array, see {@link ArrayStamps}.
 */
export type SyncOp = StoreOp & {
  readonly cites: readonly Dot[];
  readonly epoch: number;
  readonly st?: ArrayStamps;
};

/**
 * Wire protocol version, in lockstep with `OP_PROTO_VERSION` in `@mmstack/primitives`: the
 * relay fences on the stamp the emitter puts on the envelope, so the two constants are one
 * fence written in two places and must move together. Version 2 ops carry `cites` + `epoch`
 * (an op without citations cannot be merged soundly — it would supersede nothing and its
 * siblings would accumulate forever); version 3 changes materialization semantics rather than
 * shape, so a v2 and a v3 replica cannot converge on the same op set. Version 4 changes the
 * client FOLD: an array register with no merge policy merges concurrent writes position by
 * position instead of keeping the winner whole, so a v3 and a v4 replica holding the same
 * registers materialize different arrays. Either way the relay rejects envelopes from any other
 * version outright rather than silently mixing incompatible emitters into a room, and a hydrated
 * journal keeps only its current-version suffix (see `Relay.hydrate`). Version 5 introduces the
 * generation cut: snapshot welcomes carry the generation record (a cut's own welcome its seed
 * instead of `registers`), citations and unauthorized bumps are refused with a `drop` that carries
 * the room's sequence, and an empty path segment is malformed. Version 6: the handshake carries a request id
 * that the answering welcome echoes, a hello names the generation its sender holds, and a later hello of one
 * origin displaces its earlier connection with a `reject`. Every welcome carries the room's lineage, the
 * generation's index and replay base and whether the room is empty, and an envelope may be marked as the
 * seed that creates the room. Version 7 changes client materialization: a per-index write never
 * changes an array's length, and a `delete` whose last segment is an array index is malformed
 * (`'index-delete'`). Version 8 changes the client fold of an array once more: arrays written at the
 * same time fold by which write put each row and field there, which a write carries in `st`
 * ({@link ArrayStamps}). A write without `st` is folded as before. A v7 client would drop the field and
 * fold the same registers to another array, so the fence moves. Registers without `st` are valid, so
 * a room stored under version 7 is restored.
 */
export const MESH_PROTO_VERSION = 8;

export type OpEnvelope = {
  readonly proto: number;
  /**
   * The room generation this envelope was written in: the instance nonce the writer learned
   * from its welcome. The relay refuses an envelope from another generation (`drop`,
   * `'generation'`). A nonce announced in welcomes alone cannot fence an envelope already in
   * flight or a persisted outbox restored after a cut, so the fence rides on the envelope.
   */
  readonly instance: string;
  readonly origin: string;
  readonly writer: string;
  readonly version: number;
  readonly hlc: Hlc;
  readonly policyVersion: number;
  readonly ops: readonly SyncOp[];
  /**
   * Present only on a MIGRATION envelope: the new `schemaVersion` this envelope
   * establishes. The relay bumps the room's schema + instance when it sequences one; normal
   * writes omit it. A migration carries the new document as a root `set`, and the policy's
   * `canMigrate` may refuse it. A marked seed may carry it too: the data shape of the writer that creates the
   * room. A seed is never a migration; admitted above the room's version, it raises the room's
   * version and cuts nothing, and `canMigrate` is asked about it too (as a seed). Present, it must
   * be a safe integer, or the envelope is malformed (`'schema-version'`).
   */
  readonly schemaVersion?: number;
  /**
   * Marks the write that creates the room's document: exactly one root `set` that cites nothing,
   * at epoch 0. Present, it must be `true` on that shape, or the envelope is malformed
   * (`'seed-shape'`). The relay admits a marked seed only while the room is empty; into a room that
   * is not, it answers `'seeded'`.
   */
  readonly seed?: true;
};

/** An envelope the relay has ordered: `seq` is the room-scoped total order. */
export type SeqEnvelope = OpEnvelope & { readonly seq: number };

/**
 * One retained concurrent write at a path. A register keeps at most one sibling per origin
 * (a replica's newer op replaces its own older one), so state stays bounded by the
 * concurrent-writer count, not the op count.
 */
export type SyncSibling = {
  readonly kind: 'set' | 'delete' | 'clear';
  /** The written value for a `set`; absent for `delete`/`clear`. */
  readonly value?: unknown;
  /**
   * On a `set` sibling only: the value the write replaced, the ancestor a value-merging fold
   * merges this sibling against. A `delete` or `clear` sibling never carries it, even though a
   * delete op on the wire does: there `prev` is the emitter's own inversion basis (undo, rebase,
   * replay), which reads the op and never a retained sibling.
   */
  readonly prev?: unknown;
  readonly writer: string;
  readonly origin: string;
  readonly hlc: Hlc;
  readonly epoch: number;
  /** The `st` of the op, whatever its kind; absent where the op had none. */
  readonly st?: ArrayStamps;
};

/**
 * Serializable per-path register state: the retained siblings plus the per-origin
 * supersession watermarks. This is what a snapshot ships, never a folded value: the fold is
 * client-configured policy, so a joiner seeded with a bare value could neither supersede nor
 * be superseded correctly afterwards.
 */
export type RegisterCheckpoint = {
  readonly path: readonly Key[];
  readonly siblings: readonly SyncSibling[];
  readonly water: Readonly<Record<string, Hlc>>;
  /**
   * The highest epoch ever retained at this path — the epoch-bump admission baseline. Kept
   * apart from the siblings because compaction may collect the sibling that carried it (a
   * citing op need not carry the epoch it supersedes), and the relay's policy answer for a
   * later op must not change with what was collected. Absent means 0.
   */
  readonly epoch?: number;
};

export type PresenceState = {
  readonly origin: string;
  readonly writer: string;
  /** Consumer-defined activity payload (cursor, section, agent activity descriptor…). */
  readonly data: unknown;
};

export type HelloMsg = {
  readonly t: 'hello';
  readonly room: string;
  /** A non-empty string with no control character, as an envelope's origin, or the hello is rejected `'malformed'`. */
  readonly origin: string;
  readonly proto: number;
  readonly policyVersion: number;
  /** Last room seq this client has applied — enables the delta answer on reconnect. */
  readonly seq?: number;
  /**
   * The data shape this client speaks, older-than-room is rejected `schema`. Present, it must be
   * a safe integer, or the hello is rejected `'malformed'`.
   */
  readonly schemaVersion?: number;
  /**
   * The request id: a positive safe integer, greater than every id this connection used before,
   * in any room. The welcome that answers this hello carries it back. A hello without a valid one
   * is rejected `'malformed'`.
   */
  readonly rid: number;
  /**
   * The room generation whose state this client holds; absent when it holds none. Only a hello
   * that names the room's current generation can be answered `up-to-date` or `delta`. Present, it
   * must be a non-empty string, or the hello is rejected `'malformed'`.
   */
  readonly instance?: string;
  /**
   * This client keeps its journal in memory: its origin is gone when its page is. A relay with
   * `compaction.origins` may then drop what it keeps of the origin once it has been silent for the
   * configured number of cuts. Absent: the origin has a saved outbox and is kept. A client says it
   * in every hello, and what an origin is never changes.
   */
  readonly passing?: true;
};

export type ClientEnvMsg = {
  readonly t: 'env';
  readonly room: string;
  readonly env: OpEnvelope;
};

export type ClientPresenceMsg = {
  readonly t: 'presence';
  readonly room: string;
  readonly data: unknown;
};

/** Peer-to-peer signaling payload (WebRTC offer/answer/ICE); the relay only routes it. */
export type ClientSignalMsg = {
  readonly t: 'signal';
  readonly room: string;
  readonly to: string;
  readonly data: unknown;
};

/**
 * Version of the `direct` frame, stamped by the sending client. A receiver that does not speak a
 * frame's `v` reads nothing else of it.
 */
export const MESH_DIRECT_VERSION = 1;

/**
 * A directed ephemeral frame: an opaque payload for one other member. The relay routes it to
 * `to` only and never persists it. Use it for application traffic between peers; `signal` stays
 * WebRTC negotiation only.
 */
export type ClientDirectMsg = {
  readonly t: 'direct';
  readonly room: string;
  readonly to: string;
  readonly v: number;
  readonly data: unknown;
};

export type ClientMsg =
  | HelloMsg
  | ClientEnvMsg
  | ClientPresenceMsg
  | ClientSignalMsg
  | ClientDirectMsg
  | ClientCompactMsg;

/** The tri-state join answer, plus the current presence roster. */
/**
 * The state half of a welcome: how the joiner is caught up. `up-to-date` carries nothing,
 * `delta` the journal suffix past the client's watermark, `snapshot` the room's retained
 * register state (never a folded value — the fold is the client's policy).
 */
export type WelcomeBody =
  | { readonly mode: 'up-to-date' }
  | { readonly mode: 'delta'; readonly envs: readonly SeqEnvelope[] }
  | (SnapshotState & {
      /**
       * The cut's own welcome: the generation record's immutable seed, sent once, to the members
       * present at the cut. Never alongside `registers`.
       */
      readonly seed: readonly RegisterCheckpoint[];
      readonly registers?: undefined;
    })
  | (SnapshotState & {
      /** The room's retained register state; the client folds it with its own policy. */
      readonly registers: readonly RegisterCheckpoint[];
      readonly seed?: undefined;
    });

/** What every snapshot welcome carries besides its registers (or the seed). */
export type SnapshotState = GenerationFields & {
  readonly mode: 'snapshot';
  /** Per-origin envelope-version high-water marks at the snapshot point. */
  readonly wm: Readonly<Record<string, number>>;
  /** The first stamp admitted from each origin in this generation, as of the welcome's seq. */
  readonly firstStamps: Readonly<Record<string, Hlc>>;
  /**
   * The versions of the origin the welcome is sent to that the lineage admitted, carried across cuts
   * (see {@link Receipts}); empty when it admitted none. No other origin is named: a stored record
   * carries them all.
   */
  readonly receipts: Receipts;
  /** This generation's admitted-version ranges per origin, as of the welcome's seq. */
  readonly ranges: Readonly<Record<string, readonly VersionRange[]>>;
  /** This generation's settled vector, as of the welcome's seq. */
  readonly settled: Readonly<Record<string, Hlc>>;
};

/** One ICE server as a browser takes it; the relay may issue these in a welcome. */
export type IceServer = {
  readonly urls: string | readonly string[];
  readonly username?: string;
  readonly credential?: string;
};

export type WelcomeMsg = {
  readonly t: 'welcome';
  readonly room: string;
  readonly seq: number;
  /**
   * The current generation's nonce: what every envelope written into it must carry. It changes at
   * every cut, when a room is created anew, and when a checkpoint without a valid generation
   * record is restored; a restart that restores the record keeps it. A client holding another
   * instance holds state of another generation, and its seq watermark does not apply here.
   */
  readonly instance: string;
  /** The room's lineage: minted when the room is created, kept by every cut. */
  readonly lineage: string;
  /** The generation's ordinal in its lineage: 0 at creation, one more at every cut. */
  readonly index: number;
  /**
   * The index of the first generation of the unbroken run of `replay` cuts that ends at this
   * generation: kept by a `replay` cut, set to the cut's own index by a `discard` cut, 0 at
   * creation. A pending write of this lineage at index `i` continues here iff `i >= replayBase`.
   */
  readonly replayBase: number;
  /**
   * The index below which the room no longer answers for a passing origin it holds no receipts of
   * (see {@link HelloMsg.passing}): a passing client that holds a generation of this lineage below
   * it, whose origin the welcome carries no receipts for, and that has a sent write with no answer,
   * sends none of its pending writes again. 0, or absent from a relay that never drops: nothing
   * expires.
   */
  readonly floor?: number;
  /** No envelope was ever admitted in this lineage: a marked seed would be admitted. */
  readonly empty: boolean;
  /** The room's current data shape. */
  readonly schemaVersion: number;
  readonly peers: readonly PresenceState[];
  /** Origins currently in the room (membership ≠ presence) — the P2P bootstrap roster. */
  readonly members: readonly string[];
  /** ICE servers the operator wants peer links to use; replaces any static list. */
  readonly ice?: readonly IceServer[];
  /**
   * The request id of the hello this welcome answers. A welcome the relay sends unprompted (after
   * a cut) has none.
   */
  readonly rid?: number;
} & WelcomeBody;

export type ServerEnvMsg = {
  readonly t: 'env';
  readonly room: string;
  readonly env: SeqEnvelope;
};

export type ServerPresenceMsg = {
  readonly t: 'presence';
  readonly room: string;
  readonly peer: PresenceState;
  readonly gone?: boolean;
};

/**
 * The relay refuses a hello, or ends a connection's seat. `'malformed'`: the hello's request id,
 * origin, instance or schema version is invalid. `'displaced'`: a later hello of the same origin on another connection took
 * the seat; nothing more of this connection is admitted or answered in the room until a hello on
 * it takes the seat back. `'unauthorized'` answers a hello of a writer ejected from the room, and
 * a hello the host's `canJoin` refuses; the connection that holds the seat hears nothing of it.
 */
export type RejectMsg = {
  readonly t: 'reject';
  readonly room: string;
  readonly reason:
    | 'proto'
    | 'policy-version'
    | 'unauthorized'
    | 'schema'
    | 'malformed'
    | 'displaced';
  readonly expected?: number;
};

export type EjectMsg = {
  readonly t: 'eject';
  readonly room: string;
  readonly writer: string;
  readonly reason: string;
};

/** Membership change broadcast (join/leave), independent of presence announcements. */
export type MemberMsg = {
  readonly t: 'member';
  readonly room: string;
  readonly origin: string;
  readonly gone?: boolean;
};

export type ServerSignalMsg = {
  readonly t: 'signal';
  readonly room: string;
  readonly from: string;
  readonly data: unknown;
};

/** A `direct` frame as delivered: the relay stamps `from` with the sender's origin. */
export type ServerDirectMsg = {
  readonly t: 'direct';
  readonly room: string;
  readonly from: string;
  readonly v: number;
  readonly data: unknown;
};

/**
 * The room's settled vector moved. Sent by relays of earlier releases; this relay no longer
 * sends it, since it collects at each write and a client can derive the same stamps from the
 * envelopes it is delivered. The type stays so either side can still talk to the other's
 * earlier release: a client may receive it from an older relay and collect superseded siblings
 * and citation watermarks at or below it, the same rule the relay runs, and nothing else.
 */
export type SettledMsg = {
  readonly t: 'settled';
  readonly room: string;
  readonly settled: Readonly<Record<string, Hlc>>;
};

/**
 * The relay's answer for an envelope it neither echoed nor ejected: sent to the submitting
 * connection only, never broadcast. `'generation'` and `'order'` go out at once; every other
 * reason stands for committed state and is released behind everything the room has not released
 * yet, also to a client that said hello again on that connection in the meantime. `'duplicate'` is an acknowledgement: the room's lineage already holds that (origin,
 * version).
 * The others refuse an honest writer: `'generation'` (written in another room generation),
 * `'schema'` (a data shape older than the room's), `'order'` (a version below the origin's
 * admitted maximum that was never admitted — impossible on one FIFO connection with in-order
 * resend, so a configuration that violates that assumption), `'epoch-bump'` (an epoch above the
 * room's baseline from a writer the policy does not let raise it), `'citation'` (a cite the
 * room's state does not cover) and `'seeded'` (a marked seed for a room that is not empty). The
 * last three are journaled with the room and repeated on every resend. `'compacting'` is a HOST
 * refusal the relay itself never emits: a host may answer a write
 * from a connection that declared itself ready for the current generation (`compact`) with it,
 * without forwarding the write. A refused write is not in the room; the writer drops it and
 * rehydrates.
 */
export type DropMsg = {
  readonly t: 'drop';
  readonly room: string;
  readonly origin: string;
  readonly version: number;
  /** The generation the envelope was stamped with: the sender's own value, not the room's. */
  readonly instance: string;
  readonly reason:
    | 'duplicate'
    | 'generation'
    | 'schema'
    | 'order'
    | 'citation'
    | 'epoch-bump'
    | 'seeded'
    | 'compacting';
  /**
   * The room's sequence as of this reply. A refusal journaled by the room (`'citation'`,
   * `'epoch-bump'`, `'seeded'`) is answered again, unchanged but for this field, on every resend of
   * the same envelope; a writer owes itself a snapshot at or past this sequence before trusting its
   * view.
   */
  readonly seq: number;
};

/** An inclusive range of admitted envelope versions for one origin. */
export type VersionRange = readonly [from: number, to: number];

/**
 * Why a generation began. `genesis` is a room's first generation; `restore` is the first
 * generation of a new lineage minted for a checkpoint that lacks valid generation fields; every
 * other reason is a cut.
 */
export type GenerationReason =
  | 'genesis'
  | 'migration'
  | 'compaction'
  | 'rollback'
  | 'consensus'
  | 'restore';

/**
 * What the new generation does with a tail written in the previous one: `discard` (migration,
 * rollback: the reset is the intent) or `replay` (compaction, consensus: verbatim resend, each
 * envelope gated on its cites).
 */
export type TailPolicy = 'discard' | 'replay';

/**
 * Admitted versions per envelope origin, over every generation of the room's lineage. The one
 * admission evidence a cut never clears: a writer trims its persisted tail by exact membership
 * here, and the relay answers a resend of a version it holds as a duplicate.
 */
export type Receipts = Readonly<Record<string, readonly VersionRange[]>>;

/** The immutable fields of a generation, carried by every snapshot welcome of it. */
export type GenerationFields = {
  /** The generation's ordinal in the room: 0 for genesis, one more at every cut. */
  readonly index: number;
  readonly reason: GenerationReason;
  readonly policy: TailPolicy;
  /**
   * The frozen seed extent: per register path key, per origin, the highest stamp the seed
   * retains. The only witness to a dot written before the cut.
   */
  readonly extent: Readonly<Record<string, Readonly<Record<string, Hlc>>>>;
  /**
   * Per origin, the highest stamp the room held before the cut (seed dots included): a cited dot
   * at or below it is pre-cut and answered by `extent` alone. A stored record carries every origin.
   * A welcome carries the origin it is sent to and every origin with a trace in the registers (a
   * sibling or a watermark) or the extent it carries: nothing asks for another one's.
   */
  readonly preCutMax: Readonly<Record<string, Hlc>>;
};

/**
 * The generation as a room carries it between cuts and as a checkpoint persists it: the record
 * without its seed. `seq` is the cut's own row in the room's logical sequence, which never
 * restarts. `firstStamps` is empty at the cut and grows during the generation; `receipts` are
 * the ones carried across the cut. The seed lives in the cut row at `seq` alone: after the cut
 * nothing reads it (the gate judges by `extent` and `preCutMax`, recovery reloads it from the
 * row), so a checkpoint that carried it would store every register twice.
 */
export type GenerationState = GenerationFields & {
  readonly instance: string;
  /** The room's lineage (see {@link WelcomeMsg.lineage}). */
  readonly lineage: string;
  /** See {@link WelcomeMsg.replayBase}. */
  readonly replayBase: number;
  readonly seq: number;
  readonly firstStamps: Readonly<Record<string, Hlc>>;
  readonly receipts: Receipts;
  /**
   * See {@link WelcomeMsg.floor}. A host that builds the record from its parts has to carry it: a
   * room restored without it takes a write it had taken before a second time. A record stored before
   * this existed has none, and is read as 0.
   */
  readonly floor: number;
  /**
   * Per passing origin (see {@link HelloMsg.passing}), the index of the latest generation it was
   * admitted in, as of the last cut (its first admission before that). A record stored before this
   * existed has none.
   */
  readonly passing: Readonly<Record<string, number>>;
};

/**
 * The generation record, minted at a cut and persisted whole (as the cut row) before anything is
 * answered under the new instance: the state plus the seed it started from.
 */
export type GenerationRecord = GenerationState & {
  /** The live siblings the generation starts from, original dots, no watermarks. */
  readonly seed: readonly RegisterCheckpoint[];
};

/**
 * A member's declared readiness for a consensus cut, re-sent on every change. Bound to the
 * generation: a declaration naming another `instance` is ignored. Safety never depends on it.
 */
export type ClientCompactMsg = {
  readonly t: 'compact';
  readonly room: string;
  readonly instance: string;
  readonly ready: boolean;
};

/**
 * The room's compaction state: the counted droppable tombstones, the hard budget (0 when the
 * room arms none) and the origins of the members currently declared ready.
 */
export type CompactionMsg = {
  readonly t: 'compaction';
  readonly room: string;
  readonly count: number;
  readonly budget: number;
  readonly ready: readonly string[];
};

export type ServerMsg =
  | WelcomeMsg
  | ServerEnvMsg
  | ServerPresenceMsg
  | RejectMsg
  | EjectMsg
  | MemberMsg
  | ServerSignalMsg
  | ServerDirectMsg
  | SettledMsg
  | DropMsg
  | CompactionMsg;
