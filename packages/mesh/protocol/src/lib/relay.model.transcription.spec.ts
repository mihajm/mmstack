import { describe, expect, it } from 'vitest';
import type { OpPolicy, PolicyViolation } from './policy';
import {
  createRelay,
  type CutRow,
  type Relay,
  type RelayConnection,
  type RelayRow,
  type RelaySocket,
  type RoomSnapshot,
  type RoomState,
} from './relay';
import {
  MESH_PROTO_VERSION,
  type GenerationState,
  type HelloMsg,
  type Key,
  type OpEnvelope,
  type RegisterCheckpoint,
  type SeqEnvelope,
  type ServerMsg,
  type SyncOp,
  type VersionRange,
} from './wire';

/**
 * IMPL: the relay model's schedules and outside-in checker, pointed at the real relay.
 *
 * The subject is `createRelay`, never a copy of the model's `Relay`. Every block under a "from the model"
 * banner is re-declared from `room-creation.model.spec.ts` and changed only at its seams; a change to a
 * rule there is made here too, in the same words. The seam written here is a test host and the members' sockets (`Rig`).
 *
 * The world:
 *  - the host records every row and envelope handed to `onRow` and `onCommit`, with the state beside it
 *    (cloned inside the hook), and holds each hook's promise; the schedule's persist resolves the next n in
 *    hand order. Nothing is durable that the schedule did not persist.
 *  - the harness awaits only a flush (one `setImmediate`, so every microtask the relay queued runs); the
 *    schedule's release and drain are flushes. Every other step is synchronous.
 *  - a crash bumps the epoch: the relay is dropped (its held promises are never resolved, frames it still
 *    sends are never read) and a new one is hydrated from the state beside the last durable group, else from
 *    the last hydrate's input, else not at all. A hydrate edits that durable state as the model's generator
 *    edits its checkpoint (keep, drop, partial, one invalid field; `empty` kept or dropped).
 *  - a member is a raw socket on its own connection with a fresh writer id; a hello carries a valid request
 *    id and the instance the member holds. A join of a member already in the room is a second hello on its
 *    connection.
 *  - the model's envelopes: a seed is one root `set` with `seed: true`; an ordinary write is one root `set`
 *    (so an admitted write roots the room); a misshapen seed is a marked leaf `set`; a malformed envelope has
 *    an empty path segment; a write the room policy forbids sets a value the test policy refuses; a write the
 *    gates refuse cites a dot the room does not hold (`verifyCitations` on); versions are `schemaVersion`.
 *    Every envelope is stamped with its version (`hlc: { p: version, l: 0 }`), the model's stamp, so the
 *    relay's stamp gate is the model's 'order' check and the root register holds each origin's highest stamp.
 *    An envelope drawn under another member's origin goes out on the sender's own connection with the
 *    sender's writer, so only its origin differs; the oracle expects its sender ejected for 'origin-mismatch'.
 *  - cuts: a replay cut is `relay.cut` with reason `compaction`; a discard cut is reason `rollback` with a
 *    rooted seed, written by an origin no member has (the model's document none of the senders wrote). An
 *    answer is read where it was delivered: a drop frame, the echo to the connection whose
 *    receive made the commit (`admitted`), a welcome, the eject frame naming the member's writer.
 *  - the host never deletes what it holds and is never told of an eviction (no hook). The
 *    oracle decides by the rule at every leave and every rejected hello; what the relay chose is read in the
 *    next welcome's lineage, and at the schedule's eviction step the host asks `relay.room` whether the
 *    relay still holds the room. Law `handedSeqOnce` (the rig's, independent of the model's storage): within
 *    one relay's run the rows handed for the room never repeat a sequence number, and none repeats one of a
 *    row that was durable before (a row lost in a crash never counted).
 *  - the host hands back the delta journal: every checkpoint it hydrates from carries the envelopes it was
 *    handed and holds as durable.
 *  - a rejected hello (`knock`) is a hello on a connection of its own: another protocol version, request id
 *    0, another policy version, a schema version below the room's (queued behind every row handed so far),
 *    or the writer this relay ejected. Knocks are inserted by a PRNG of their own, so the model's draws stay
 *    as they are.
 *
 * NON-COVERAGE (what the real relay cannot be made to do, or does differently by a declared abstraction of
 * the model):
 *  - one release of one answer: the relay releases every releasable answer in one microtask drain, so a
 *    release and a drain are one step and nothing falls between two releases.
 *  - an answer queued to a member who left (or was ejected) is not delivered: the model's abstraction counts
 *    it, the relay checks membership at release. To a member that said hello again on its connection every
 *    drop is delivered; its earlier welcome and its echoes are not, as the later welcome holds what they say.
 *  - a migration cut that raises the version by one and admits nothing: the relay raises a version only
 *    through a migration envelope, which is admitted, ends emptiness and cuts with `discard` (an
 *    empty room stays empty: that has no case in the code). The generator's migration flag is dropped.
 *  - a replay cut of an unrooted room (`relay.cut` refuses it) and a discard cut of an empty room (the relay
 *    installs a document, which ends emptiness): such cuts are skipped and counted.
 *  - a marked seed refused by an admission gate: a seed cites nothing at epoch 0, so neither gate refuses one;
 *    the flag is dropped for seeds.
 *  - the delta journal holds admissions only (refusal rows and cut rows are not journaled): a hello behind
 *    its generation's first admission by more than one sequence number, or into a generation that admitted
 *    nothing, is answered with a snapshot, and the oracle expects one. Counted.
 *  - an eviction at the schedule's eviction step: the relay evicts on its own, at a disconnect or at a hello
 *    it rejects for its protocol, request id or policy version (a schema reject at its release, which never
 *    finds an evictable room). The step only reads what the relay holds; the room the model's step would
 *    evict was already evicted at the leave or the rejected hello that made it evictable.
 *  - the restore record: handed at the room's first row or answer after the hydrate (the model's declared
 *    abstraction), so a persist before it cannot make it durable.
 *  - a room's creation hands the host no row and its first welcome is released at once; the
 *    model writes a creation record and holds that welcome behind it [announcedDurable]. The oracle here
 *    gives a creation no host group: its generation's welcomes are exempt from announcedDurable, a crash with
 *    nothing durable loses the room, and the next room starts a new storage life for seqNamesInstance.
 */

// ---- from the model: reasons, checks, the envelope and the generation fields ----
type Policy = 'replay' | 'discard';
type Reason =
  | 'generation'
  | 'schema'
  | 'duplicate'
  | 'order'
  | 'seeded'
  | 'citation';
type Ejection = 'malformed' | 'seed-shape' | 'origin-mismatch' | 'policy';
type Check =
  | 'generation'
  | 'schema'
  | 'duplicate'
  | 'remembered'
  | 'order'
  | 'seeded'
  | 'policy'
  | 'gate';

type Env = {
  readonly o: string;
  readonly v: number;
  readonly inst: string;
  readonly schema?: number;
  readonly seed: boolean;
  readonly rootShape: boolean;
  readonly policyOk: boolean;
  readonly malformed: boolean;
};
type GenFields = {
  readonly lineage: string;
  readonly inst: string;
  readonly index: number;
  readonly replayBase: number;
};
// ---- end of reasons, checks, the envelope and the generation fields ----

// ---- from the model: a stored generation record and the checkpoint, as the oracle reads them ----
// a stored generation record as a host may hand it back: any field may be missing or of the wrong type
type StoredGen = { readonly [K in keyof GenFields]?: unknown };
type Checkpoint = {
  readonly seq: number;
  readonly schema: number;
  readonly inst: string;
  readonly gen?: StoredGen;
  readonly empty?: boolean;
  readonly admitted: readonly string[];
  readonly maxV: readonly (readonly [string, number])[];
  readonly refusals: readonly (readonly [string, Reason])[];
  readonly receipts: readonly string[];
  // per origin: the highest stamp the registers hold, the room ever admitted, the generation started from
  readonly held: readonly (readonly [string, number])[];
  readonly everMax: readonly (readonly [string, number])[];
  readonly floor: readonly (readonly [string, number])[];
};
// ---- end of the stored generation record and the checkpoint ----

// ---- from the model: welcomes and answers as delivered ----
type Variant = 'snapshot' | 'delta' | 'up-to-date';
type Hello = { readonly inst?: string; readonly seq?: number };
type Welcome = GenFields & {
  readonly kind: 'welcome';
  readonly to: string;
  readonly variant: Variant;
  readonly seq: number;
  readonly schema: number;
  readonly empty: boolean;
};
type Out =
  | Welcome
  | {
      readonly kind: 'answer';
      readonly to: string;
      readonly o: string;
      readonly v: number;
      readonly reason: Reason | 'admitted';
    }
  | { readonly kind: 'eject'; readonly to: string; readonly reason: Ejection };
// ---- end of welcomes and answers as delivered ----

// ---- from the model: the run configuration (the mutant and swap knobs are the model's; here only the rule) ----
type Rule = 'lineageAndBase' | 'baseOnly' | 'strict';
type Cfg = {
  readonly rule?: Rule;
};

const keyOf = (o: string, v: number): string => `${o}@${v}`;
// ---- end of the run configuration ----

// ---- from the model: the generation fields and the invalid stored shapes ----
const FIELDS = ['lineage', 'inst', 'index', 'replayBase'] as const;

// stored generation records that break one rule of meaning or type; each restores as legacy
const INVALID: readonly (readonly [string, (g: GenFields) => StoredGen])[] = [
  ['lineageEmpty', (g) => ({ ...g, lineage: '' })],
  ['lineageNumber', (g) => ({ ...g, lineage: 7 })],
  ['instEmpty', (g) => ({ ...g, inst: '' })],
  ['indexNegative', (g) => ({ ...g, index: -1 })],
  ['indexFraction', (g) => ({ ...g, index: 1.5 })],
  ['indexUnsafe', (g) => ({ ...g, index: 2 ** 53 })],
  ['baseAboveIndex', (g) => ({ ...g, replayBase: g.index + 1 })],
  ['baseNegative', (g) => ({ ...g, replayBase: -1 })],
  ['baseFraction', (g) => ({ ...g, replayBase: 0.5 })],
];
// ---- end of the generation fields and the invalid stored shapes ----

// ---- the seam: the test host, the members' sockets and the real relay ----
/** Node's `setImmediate`: it runs after every queued microtask (the spec config has no Node types). */
const nextMacrotask = (run: () => void): void =>
  (globalThis as unknown as { setImmediate(f: () => void): void }).setImmediate(
    run,
  );
const ROOM = 'r';
const NOBODY = { origin: 'nobody', hlc: { p: 999, l: 0 } } as const;
/** The document a discard cut installs: a root `set`, so the room stays rooted. */
const ROOT_SEED: readonly RegisterCheckpoint[] = [
  {
    path: [],
    siblings: [
      {
        kind: 'set',
        value: { cut: true },
        writer: 'z',
        origin: 'z',
        hlc: { p: 1, l: 0 },
        epoch: 0,
      },
    ],
    water: {},
  },
];
const forbidden = (v: unknown): boolean =>
  typeof v === 'object' &&
  v !== null &&
  (v as { forbidden?: unknown }).forbidden === true;
/** The room policy: a `set` whose value says `forbidden` is a violation; every citation is checked. */
const POLICY: OpPolicy = {
  verifyCitations: true,
  validate: (op) => !(op.kind === 'set' && forbidden(op.next)),
};

/** What one persistence hook was handed: the envelope or the row, and the state beside it, cloned in the hook. */
type HostGroup = {
  readonly env?: SeqEnvelope;
  readonly row?: RelayRow;
  readonly cp: RoomSnapshot;
};

const seqOfGroup = (g: HostGroup): number =>
  g.env ? g.env.seq : (g.row as RelayRow).seq;

/** A rejected hello: what is wrong with it, and the reject it is answered with. */
type Knock = 'proto' | 'rid' | 'policy' | 'schema' | 'ejected';
const REJECT: Readonly<Record<Knock, string>> = {
  proto: 'proto',
  rid: 'malformed',
  policy: 'policy-version',
  schema: 'schema',
  ejected: 'unauthorized',
};

const checkpointOf = (state: RoomState): RoomSnapshot =>
  structuredClone({
    seq: state.seq,
    instance: state.instance,
    registers: state.checkpoint(),
    ranges: state.ranges,
    settled: state.settled,
    schemaVersion: state.schemaVersion,
    generation: state.generation,
    everMax: state.everMax,
    refused: state.refused,
    empty: state.empty,
  });

/** A host group read as the model's group kinds: one cut row is the cut record and the generation record. */
const kindsOf = (g: HostGroup): string => {
  if (g.env)
    return g.cp.generation?.instance === g.env.instance
      ? 'admit'
      : 'admit+cut+gen';
  const row = g.row as RelayRow;
  if (row.kind === 'refuse') return 'refuse';
  return row.record.reason === 'restore' ? 'cut' : 'cut+gen';
};

const fourOf = (g: Partial<GenerationState> | undefined): StoredGen => ({
  lineage: g?.lineage,
  inst: g?.instance,
  index: g?.index,
  replayBase: g?.replayBase,
});

const flatRanges = (
  r: Readonly<Record<string, readonly VersionRange[]>> | undefined,
): string[] =>
  Object.entries(r ?? {}).flatMap(([o, list]) =>
    list.flatMap(([from, to]) =>
      Array.from({ length: to - from + 1 }, (_, i) => keyOf(o, from + i)),
    ),
  );

const physical = (
  stamps: Readonly<Record<string, { readonly p: number }>> | undefined,
): [string, number][] => Object.entries(stamps ?? {}).map(([o, h]) => [o, h.p]);

/** Per origin, the highest stamp among the registers' siblings and watermarks. */
const heldIn = (
  registers: readonly RegisterCheckpoint[] | undefined,
): [string, number][] => {
  const out = new Map<string, number>();
  const raise = (o: string, p: number) =>
    out.set(o, Math.max(out.get(o) ?? 0, p));
  for (const r of registers ?? []) {
    for (const s of r.siblings) raise(s.origin, s.hlc.p);
    for (const [o, p] of physical(r.water)) raise(o, p);
  }
  return [...out];
};

/** The host's checkpoint read in the model's terms, for the oracle's checks and the pins. */
const viewOf = (cp: RoomSnapshot): Checkpoint => {
  const gen = fourOf(cp.generation);
  return {
    seq: cp.seq,
    schema: cp.schemaVersion ?? 0,
    inst: String(cp.generation?.instance ?? ''),
    ...(wholeRecord(gen) ? { gen } : {}),
    ...(cp.empty !== undefined ? { empty: cp.empty } : {}),
    admitted: flatRanges(cp.ranges),
    maxV: Object.entries(cp.ranges ?? {}).map(
      ([o, list]) => [o, Math.max(0, ...list.map(([, to]) => to))] as const,
    ),
    refusals: Object.entries(cp.refused ?? {}).map(
      ([k, why]) => [k.replace('#', '@'), why as Reason] as const,
    ),
    receipts: flatRanges(cp.generation?.receipts),
    held: heldIn(cp.registers),
    everMax: physical(cp.everMax),
    floor: physical(cp.generation?.preCutMax),
  };
};

const REAL_FIELD = {
  lineage: 'lineage',
  inst: 'instance',
  index: 'index',
  replayBase: 'replayBase',
} as const;

/**
 * The checkpoint the host hands back to `hydrate`: the durable one with its generation record replaced by
 * the model's stored shape (the four fields edited on the whole record; a partial record is instance and
 * index alone) and its `empty` as the model stores it.
 */
const snapshotOf = (
  cp: RoomSnapshot,
  gen: StoredGen | undefined,
  empty: boolean | undefined,
): RoomSnapshot => {
  const { generation, empty: _empty, ...rest } = structuredClone(cp);
  const out: Record<string, unknown> =
    gen && Object.keys(gen).length === FIELDS.length ? { ...generation } : {};
  for (const f of FIELDS) if (gen && f in gen) out[REAL_FIELD[f]] = gen[f];
  return {
    ...rest,
    ...(gen ? { generation: out as GenerationState } : {}),
    ...(empty !== undefined ? { empty } : {}),
  };
};

/** The model's envelope as a real one: a seed and an ordinary write are one root `set`. */
function realEnvelope(e: Env, writer: string, gate: boolean): OpEnvelope {
  const leaf = (path: readonly Key[]): SyncOp => ({
    kind: 'set',
    path,
    next: 1,
    cites: [],
    epoch: 0,
  });
  const ops: SyncOp[] = e.malformed
    ? [leaf(['k', ''])]
    : e.seed && !e.rootShape
      ? [leaf(['k', `${e.o}${e.v}`])]
      : [
          {
            kind: 'set',
            path: [],
            next: e.policyOk ? { by: e.o, v: e.v } : { forbidden: true },
            cites: gate ? [NOBODY] : [],
            epoch: 0,
          },
        ];
  return {
    proto: MESH_PROTO_VERSION,
    instance: e.inst,
    origin: e.o,
    writer,
    version: e.v,
    hlc: { p: e.v, l: 0 },
    policyVersion: 0,
    ops,
    ...(e.schema !== undefined ? { schemaVersion: e.schema } : {}),
    ...(e.seed ? { seed: true as const } : {}),
  };
}

const ejectionOf = (reason: string, v: PolicyViolation | undefined): Ejection =>
  (reason === 'validate'
    ? 'policy'
    : reason === 'malformed'
      ? v?.detail === 'seed-shape'
        ? 'seed-shape'
        : 'malformed'
      : reason) as Ejection;

type Conn = {
  readonly m: string;
  readonly writer: string;
  readonly c: RelayConnection;
  live: boolean;
  /** A connection that only says one rejected hello. */
  readonly knock?: number;
};

/**
 * The test host and the members' sockets around one real relay at a time. Every hook's promise is held
 * until the schedule persists it; a crash or a hydrate boots a new relay (a new epoch) and frames of an
 * older one are never read. The host deletes nothing it was handed and is never told of an eviction.
 */
class Rig {
  relay: Relay;
  epoch = 0;
  base: RoomSnapshot | null = null;
  groups: HostGroup[] = [];
  durable = 0;
  readonly outbox: Out[] = [];
  readonly faults: string[] = [];
  /** Breaks of handedSeqOnce, read by the oracle after every step. */
  readonly seqFaults: string[] = [];
  /** The rejects the knocks' connections received, in order. */
  readonly rejects: { readonly knock: number; readonly reason: string }[] = [];
  private held: (() => void)[] = [];
  private readonly conns = new Map<string, Conn>();
  private sending: Conn | null = null;
  private committed = new Map<number, Conn>();
  private restoreInst: string | undefined;
  private readonly violations = new Map<string, PolicyViolation>();
  private writers = 0;
  private rid = 0;
  private knocks = 0;
  /** The writers this relay ejected. */
  private ejected: string[] = [];
  /** The sequence numbers this relay handed, and those of every row that was ever durable. */
  private handed = new Set<number>();
  private readonly durableSeqs = new Set<number>();

  constructor() {
    this.relay = this.boot();
  }

  private boot(): Relay {
    const epoch = ++this.epoch;
    this.held = [];
    this.conns.clear();
    this.committed = new Map();
    this.restoreInst = undefined;
    this.ejected = [];
    this.handed = new Set();
    const hold = (g: HostGroup): Promise<void> => {
      if (epoch !== this.epoch) return new Promise<void>(() => undefined);
      const seq = seqOfGroup(g);
      if (this.handed.has(seq) || this.durableSeqs.has(seq))
        this.seqFaults.push(
          `sequence ${seq} handed again (${this.handed.has(seq) ? 'in this run' : 'durable before'})`,
        );
      this.handed.add(seq);
      this.groups.push(g);
      return new Promise<void>((resolve) => this.held.push(resolve));
    };
    return createRelay({
      policy: POLICY,
      onCommit: (_room, env, state) => {
        if (epoch === this.epoch && this.sending)
          this.committed.set(env.seq, this.sending);
        return hold({ env, cp: checkpointOf(state) });
      },
      onRow: (_room, row, state) => {
        if (
          epoch === this.epoch &&
          row.kind === 'cut' &&
          row.record.reason === 'restore'
        )
          this.restoreInst = row.record.instance;
        return hold({ row, cp: checkpointOf(state) });
      },
      onViolation: (_room, v) => void this.violations.set(v.writer, v),
      onDurabilityFailed: () => void this.faults.push('durability failed'),
      onRowDurabilityFailed: () =>
        void this.faults.push('row durability failed'),
    });
  }

  private attach(m: string, writer: string, knock?: number): Conn {
    const epoch = this.epoch;
    const box: { conn?: Conn } = {};
    const socket: RelaySocket = {
      send: (msg) => {
        if (box.conn && epoch === this.epoch) this.take(box.conn, msg);
      },
      close: () => {
        if (box.conn) box.conn.live = false;
      },
    };
    const conn: Conn = {
      m,
      writer,
      live: true,
      c: this.relay.connect(socket, { writer }),
      ...(knock !== undefined ? { knock } : {}),
    };
    box.conn = conn;
    return conn;
  }

  private open(m: string): Conn {
    const conn = this.attach(m, `${m}.${++this.writers}`);
    this.conns.set(m, conn);
    return conn;
  }

  private take(conn: Conn, msg: ServerMsg): void {
    const to = conn.m;
    if (msg.t === 'welcome')
      this.outbox.push({
        kind: 'welcome',
        to,
        variant: msg.mode,
        seq: msg.seq,
        schema: msg.schemaVersion,
        empty: msg.empty,
        lineage: msg.lineage,
        inst: msg.instance,
        index: msg.index,
        replayBase: msg.replayBase,
      });
    else if (msg.t === 'drop') {
      const named: Record<string, unknown> = {};
      for (const f of ['lineage', 'index', 'replayBase'] as const)
        if (f in msg) named[f] = (msg as Record<string, unknown>)[f];
      if (msg.instance === this.restoreInst) named['inst'] = msg.instance;
      this.outbox.push({
        kind: 'answer',
        to,
        o: msg.origin,
        v: msg.version,
        reason: msg.reason as Reason,
        ...named,
      });
    } else if (msg.t === 'env') {
      if (this.committed.get(msg.env.seq) === conn)
        this.outbox.push({
          kind: 'answer',
          to,
          o: msg.env.origin,
          v: msg.env.version,
          reason: 'admitted',
        });
    } else if (msg.t === 'eject') {
      if (msg.writer === conn.writer) {
        this.ejected.push(conn.writer);
        this.outbox.push({
          kind: 'eject',
          to,
          reason: ejectionOf(msg.reason, this.violations.get(conn.writer)),
        });
      }
    } else if (msg.t === 'reject' && conn.knock !== undefined)
      this.rejects.push({ knock: conn.knock, reason: msg.reason });
    else if (msg.t === 'reject' && msg.reason !== 'displaced')
      this.faults.push(`reject ${msg.reason} to ${to}`);
  }

  private live(m: string): Conn | undefined {
    const c = this.conns.get(m);
    return c?.live ? c : undefined;
  }

  join(m: string, hello: Hello): void {
    const conn = this.live(m) ?? this.open(m);
    const msg: HelloMsg = {
      t: 'hello',
      room: ROOM,
      origin: m,
      proto: MESH_PROTO_VERSION,
      policyVersion: 0,
      rid: ++this.rid,
      ...(hello.seq !== undefined ? { seq: hello.seq } : {}),
      ...(hello.inst !== undefined ? { instance: hello.inst } : {}),
    };
    conn.c.receive(msg);
  }

  /** The writer this relay ejected last, whose hello it rejects as unauthorized. */
  ejectedWriter(): string | undefined {
    return this.ejected.at(-1);
  }

  /**
   * A rejected hello of origin `m` on a connection of its own (under the ejected writer for `ejected`);
   * its frames go to `m?n`, which no member is, so anything but its reject is unexpected.
   */
  knock(m: string, why: Knock, schema?: number): number {
    const n = ++this.knocks;
    const writer =
      why === 'ejected'
        ? (this.ejectedWriter() as string)
        : `${m}.${++this.writers}`;
    this.attach(`${m}?${n}`, writer, n).c.receive({
      t: 'hello',
      room: ROOM,
      origin: m,
      proto: why === 'proto' ? MESH_PROTO_VERSION - 1 : MESH_PROTO_VERSION,
      policyVersion: why === 'policy' ? 1 : 0,
      rid: why === 'rid' ? 0 : 1,
      ...(schema !== undefined ? { schemaVersion: schema } : {}),
    });
    return n;
  }

  leave(m: string): boolean {
    const conn = this.live(m);
    if (!conn) return false;
    conn.live = false;
    this.conns.delete(m);
    conn.c.disconnect();
    return true;
  }

  receive(m: string, e: Env, gate: boolean): void {
    const conn = this.live(m);
    if (!conn) return;
    this.sending = conn;
    try {
      conn.c.receive({
        t: 'env',
        room: ROOM,
        env: realEnvelope(e, conn.writer, gate),
      });
    } finally {
      this.sending = null;
    }
  }

  cut(policy: Policy): boolean {
    return this.relay.cut(
      ROOM,
      policy === 'replay'
        ? { reason: 'compaction' }
        : { reason: 'rollback', seed: ROOT_SEED },
    );
  }

  persist(n: number): void {
    for (let k = 0; k < n && this.held.length > 0; k++) {
      (this.held.shift() as () => void)();
      this.durableSeqs.add(seqOfGroup(this.groups[this.durable]));
      this.durable++;
    }
  }

  flush(): Promise<void> {
    return new Promise((resolve) => nextMacrotask(resolve));
  }

  /**
   * What the host holds as durable: the state beside its last durable group, else the last hydrate's input;
   * with the delta journal it was handed, every envelope it holds as durable.
   */
  checkpoint(): { readonly cp: RoomSnapshot; readonly handed: boolean } | null {
    const journal = [
      ...(this.base?.journal ?? []),
      ...this.groups
        .slice(0, this.durable)
        .flatMap((g) => (g.env ? [g.env] : [])),
    ];
    if (this.durable > 0)
      return {
        cp: { ...this.groups[this.durable - 1].cp, journal },
        handed: true,
      };
    return this.base ? { cp: this.base, handed: false } : null;
  }

  crash(): void {
    const cp = this.checkpoint()?.cp;
    this.groups = this.groups.slice(0, this.durable);
    this.relay = this.boot();
    if (cp) this.hydrateRelay(cp);
  }

  hydrate(stored: RoomSnapshot): void {
    this.relay = this.boot();
    this.base = stored;
    this.groups = [];
    this.durable = 0;
    this.hydrateRelay(stored);
  }

  private hydrateRelay(cp: RoomSnapshot): void {
    try {
      if (!this.relay.hydrate(ROOM, structuredClone(cp)))
        this.faults.push('hydrate refused');
    } catch (cause) {
      this.faults.push(`hydrate threw ${String(cause)}`);
    }
  }

  /** The adapter's view, which a host may ask for: the relay no longer holds the room. */
  evicted(): boolean {
    return this.relay.room(ROOM) === undefined;
  }

  /**
   * The schema version a FRESH relay booted from what the host holds as durable welcomes with: hydrated from
   * the durable checkpoint, or with nothing to hydrate when the host holds none. Null when it welcomes nobody.
   */
  probeSchema(): number | null {
    const cp = this.checkpoint()?.cp;
    const relay = createRelay({ policy: POLICY });
    if (cp && !relay.hydrate(ROOM, structuredClone(cp))) return null;
    const got: { schema: number | null } = { schema: null };
    relay
      .connect(
        {
          send: (msg) => {
            if (msg.t === 'welcome') got.schema = msg.schemaVersion;
          },
        },
        { writer: 'probe' },
      )
      .receive({
        t: 'hello',
        room: ROOM,
        origin: 'probe',
        proto: MESH_PROTO_VERSION,
        policyVersion: 0,
        rid: 1,
      });
    return got.schema;
  }
}
// ---- end of the seam ----

// ---- from the model: the oracle (World); seams changed ----
// THE ORACLE. It is built only from the schedule (joins, leaves, sends, cuts with their policy, persists,
// crashes, hydrates, evictions) and from what the relay delivered or stored. It keeps its own history of
// rows, never reads the relay's maps, and counts generations, bases and emptiness for itself.
// what the generation hydrated from a checkpoint without fields had admitted and refused, and the room's
// maxima; none of it may count, only the registers that entered with it
type Old = {
  readonly max: ReadonlyMap<string, number>;
  readonly admitted: ReadonlySet<string>;
  readonly receipts: ReadonlySet<string>;
  readonly refused: ReadonlyMap<string, Reason>;
};
// from: the sequence number of the checkpoint a restore without fields minted this lineage from
type SLin = {
  readonly n: number;
  initialEmpty: boolean;
  readonly old?: Old;
  readonly from?: number;
};

// the oracle's own reading of the admission order: the generation fence, the schema, an admitted version
// (duplicate), a remembered refusal, a version at or below its origin's last stamp ('order'), the empty test
// for a marked seed, the room policy, the admission gates
const ORACLE_ORDER = [
  'generation',
  'schema',
  'duplicate',
  'remembered',
  'order',
  'seeded',
  'policy',
  'gate',
] as const satisfies readonly Check[];
type SGen = {
  readonly lin: SLin;
  readonly parent: SGen | null;
  readonly policy?: Policy;
  readonly migrate: boolean;
  readonly rootSchema: number;
};
// gen: a room created (no sequence number); restore: a lineage minted from a checkpoint without fields
type SRow =
  | { readonly k: 'gen' | 'cut' | 'restore'; readonly g: SGen }
  | {
      readonly k: 'admit';
      readonly g: SGen;
      readonly o: string;
      readonly v: number;
      readonly seed: boolean;
      readonly schema?: number;
    }
  | {
      readonly k: 'refuse';
      readonly g: SGen;
      readonly o: string;
      readonly v: number;
      readonly reason: Reason;
    };
type Expect =
  | {
      readonly kind: 'welcome';
      readonly g: SGen;
      readonly empty: boolean;
      readonly seq: number;
      readonly schema: number;
      readonly variant: Variant;
      readonly place: number;
    }
  | {
      readonly kind: 'answer';
      readonly g: SGen;
      readonly o: string;
      readonly v: number;
      readonly seed: boolean;
      readonly reason: Reason | 'admitted';
      readonly place: number;
    }
  | { readonly kind: 'eject'; readonly reason: Ejection };

const isGenRow = (r: SRow) =>
  r.k === 'gen' || r.k === 'cut' || r.k === 'restore';

// the oracle's own reading of a whole stored generation record
const wholeRecord = (g: StoredGen | undefined): boolean =>
  !!g &&
  typeof g.lineage === 'string' &&
  g.lineage !== '' &&
  typeof g.inst === 'string' &&
  g.inst !== '' &&
  [g.index, g.replayBase].every(
    (n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0,
  ) &&
  (g.replayBase as number) <= (g.index as number);

function indexOf(g: SGen): number {
  let n = 0;
  for (let x = g; x.parent; x = x.parent) n++;
  return n;
}

function baseOf(g: SGen): number {
  let x = g;
  while (x.policy === 'replay' && x.parent) x = x.parent;
  return indexOf(x);
}

// a write minted in generation `from` survives into `to` iff every cut on the path between them was replay
function chainKeeps(from: SGen, to: SGen): boolean {
  let x: SGen | null = to;
  while (x && x !== from) {
    if (x.policy !== 'replay') return false;
    x = x.parent;
  }
  return x === from;
}

function ruleKeeps(
  t: GenFields,
  g: GenFields,
  rule: Rule = 'lineageAndBase',
): boolean {
  if (rule === 'baseOnly') return t.index >= g.replayBase;
  if (rule === 'strict')
    return t.lineage === g.lineage && t.index > g.replayBase;
  return t.lineage === g.lineage && t.index >= g.replayBase;
}

type Client = {
  known?: Welcome;
  g?: SGen;
  readonly insts: string[];
  readonly sent: Env[];
  nextV: number;
  readonly tokens: { readonly f: GenFields; readonly g: SGen }[];
};

const fieldsOf = (w: GenFields): GenFields => ({
  lineage: w.lineage,
  inst: w.inst,
  index: w.index,
  replayBase: w.replayBase,
});

class World {
  readonly rig = new Rig();
  readonly delivered: Out[] = [];
  readonly broken = new Map<string, string>();
  readonly reached = new Set<string>();
  readonly clients = new Map<string, Client>();

  private rows: SRow[] = [];
  // the rows before this relay booted: a delta that reaches them came from the journal the host handed back
  private bootedAt = 0;
  // what the real relay cannot be made to do, counted by kind (NON-COVERAGE)
  readonly skipped = new Map<string, number>();
  private roomStart = 0;
  private storageStart = 0;
  private checked = 0;
  private copies: string[] = [];
  private legacyBase: {
    readonly empty: boolean;
    readonly schema: number;
    readonly old: Old;
    readonly seq: number;
  } | null = null;
  private readonly members = new Set<string>();
  private ejected = false;
  private readonly ejectedFor = new Set<Ejection>();
  private fifo = new Map<string, Expect[]>();
  // restore: the drop was sent while the room's restore record was not yet durable
  private now: {
    readonly m: string;
    readonly e: Expect;
    readonly restore?: boolean;
  } | null = null;
  private late: { readonly m: string; readonly e: Expect }[] = [];
  private lins = 0;
  private readonly linId = new Map<SLin, string>();
  private readonly idLin = new Map<string, SLin>();
  private readonly instId = new Map<SGen, string>();
  private readonly idInst = new Map<string, SGen>();
  private readonly toldSeed = new Set<SLin>();
  private readonly keptMaxima = new Map<SGen, Set<string>>();
  private readonly toldAdmitted = new Map<SLin, Set<string>>();
  private seqInst = new Map<number, string>();
  private hydratedRoom = false;
  // every sequence number storage was handed for this room name, with the lineage it was written in
  private readonly seqLineage = new Map<
    number,
    { readonly lin: string; readonly k: string }
  >();
  // the rejected hellos not yet answered; place: the rows a queued reject waits behind
  private knocks: {
    readonly n: number;
    readonly why: Knock;
    readonly place: number;
    readonly stamp?: number;
  }[] = [];

  constructor(readonly cfg: Cfg = {}) {}

  // durability is the host's: a row is durable once every host group up to it is; a room's creation hands
  // the host nothing, so a 'gen' row takes no group
  private hostAt(p: number): number {
    let n = 0;
    for (let i = this.storageStart; i < p; i++)
      if (this.rows[i].k !== 'gen') n++;
    return n;
  }

  private isDurable(p: number): boolean {
    return p <= this.storageStart || this.hostAt(p) <= this.rig.durable;
  }

  // the rows a crash keeps: up to the last durable host group, so a creation nothing after it made durable
  // is lost, as the relay loses it
  private get durable(): number {
    let n = 0;
    let at = this.storageStart;
    for (let i = this.storageStart; i < this.rows.length; i++) {
      if (n >= this.rig.durable) break;
      if (this.rows[i].k !== 'gen') {
        n++;
        at = i + 1;
      }
    }
    return at;
  }

  private skip(why: string): void {
    this.skipped.set(why, (this.skipped.get(why) ?? 0) + 1);
  }

  // the root register holds a live set: every envelope admitted here is a root set and so is a discard
  // cut's seed; a replay cut keeps it, a legacy restore keeps the registers
  private rooted(): boolean {
    for (let i = this.roomStart; i < this.rows.length; i++) {
      const r = this.rows[i];
      if (r.k === 'admit' || (r.k === 'cut' && r.g.policy === 'discard'))
        return true;
    }
    return false;
  }

  // the relay delivers nothing queued to a member who left or was ejected (NON-COVERAGE)
  private dropMember(m: string): void {
    this.fifo.delete(m);
  }
  // to one that said hello again it delivers the drops alone: the new welcome holds the rest
  private joinAgain(m: string): void {
    const drops = (this.fifo.get(m) ?? []).filter(
      (e) => e.kind === 'answer' && e.reason !== 'admitted',
    );
    if (drops.length) this.reached.add('join:dropWaiting');
    this.fifo.set(m, drops);
  }

  // the relay answers delta from its journal, which holds admissions only: the host hands back every
  // envelope it holds, so the journal reaches back to the generation's first admission (NON-COVERAGE)
  private journalCovers(g: SGen, seq: number): boolean {
    for (let i = this.roomStart; i < this.rows.length; i++) {
      const r = this.rows[i];
      if (r.k !== 'admit' || r.g !== g) continue;
      const covers = seq >= this.seqAt(i + 1) - 1;
      if (covers && i < this.bootedAt) this.reached.add('delta:handedJournal');
      return covers;
    }
    return false;
  }

  // for the pins that need an empty room above version 0, which no cut here makes (NON-COVERAGE): the host
  // holds a hand-built checkpoint with a whole generation record and a new relay is hydrated from it
  bootFrom(cp: RoomSnapshot): void {
    this.rig.hydrate(cp);
    this.roomStart = this.storageStart = this.bootedAt = this.rows.length;
    this.hydratedRoom = true;
    this.legacyBase = null;
    this.ejected = false;
    this.ejectedFor.clear();
    this.members.clear();
    this.dropQueue();
    this.newLineage('gen', cp.empty === true, cp.schemaVersion ?? 0);
    this.after();
  }

  fail(law: string, why: string): void {
    if (!this.broken.has(law)) this.broken.set(law, why);
  }

  client(m: string): Client {
    let c = this.clients.get(m);
    if (!c) {
      c = { insts: [], sent: [], nextV: 0, tokens: [] };
      this.clients.set(m, c);
    }
    return c;
  }

  told(m: string): (Reason | 'admitted' | Ejection)[] {
    return this.delivered
      .filter((d) => d.to === m && d.kind !== 'welcome')
      .map((d) => (d as { reason: Reason | 'admitted' | Ejection }).reason);
  }

  welcomes(m: string): Welcome[] {
    return this.delivered.filter(
      (d): d is Welcome => d.to === m && d.kind === 'welcome',
    );
  }

  private cur(end = this.rows.length): SGen | null {
    for (let i = end - 1; i >= this.roomStart; i--)
      if (isGenRow(this.rows[i])) return this.rows[i].g;
    return null;
  }

  private emptyAt(lin: SLin, end: number): boolean {
    if (!lin.initialEmpty) return false;
    for (let i = this.roomStart; i < end; i++) {
      const r = this.rows[i];
      if (r.k === 'admit' && r.g.lin === lin) return false;
    }
    return true;
  }

  private restoreUndurable(): boolean {
    for (let i = this.rows.length - 1; i >= this.roomStart; i--)
      if (this.rows[i].k === 'restore') return !this.isDurable(i + 1);
    return false;
  }

  private seqAt(end: number): number {
    let n = 0;
    for (let i = this.roomStart; i < end; i++)
      if (this.rows[i].k !== 'gen') n++;
    return n;
  }

  // the room's schema version after the rows before `end`, folded from the oracle's own rows: a lineage's
  // root sets it, a migration cut raises it by one and an admitted marked seed above it raises it to its own;
  // raised: whether a seed did
  private schemaAt(end: number): { s: number; raised: boolean } {
    let s = 0;
    let raised = false;
    for (let i = this.roomStart; i < end; i++) {
      const r = this.rows[i];
      if (r.k === 'gen' || r.k === 'restore') s = r.g.rootSchema;
      else if (r.k === 'cut' && r.g.migrate) s++;
      else if (
        r.k === 'admit' &&
        r.seed &&
        r.schema !== undefined &&
        r.schema > s
      ) {
        s = r.schema;
        raised = true;
      }
    }
    return { s, raised };
  }

  private schema(end = this.rows.length): number {
    return this.schemaAt(end).s;
  }

  // an origin's stamps after the rows before `end`, folded from the oracle's own rows (a stamp is its
  // version): held, the highest the registers hold, which a discard cut's document replaces; ever, the
  // highest the room admitted, which a restore without fields restarts from what the registers hold
  private stampsAt(end: number, o: string): { held: number; ever: number } {
    let held = 0;
    let ever = 0;
    for (let i = this.roomStart; i < end; i++) {
      const r = this.rows[i];
      if (r.k === 'admit' && r.o === o) {
        held = Math.max(held, r.v);
        ever = Math.max(ever, r.v);
      } else if (r.k === 'cut' && r.g.policy === 'discard') held = 0;
      else if (r.k === 'restore') ever = held;
    }
    return { held, ever };
  }

  // the stamp generation g started an origin from: the room's highest at a cut, the registers' highest at a
  // restore without fields, none at creation
  private floorOf(g: SGen, o: string): number {
    for (let i = this.roomStart; i < this.rows.length; i++) {
      const r = this.rows[i];
      if (!isGenRow(r) || r.g !== g) continue;
      const { held, ever } = this.stampsAt(i, o);
      return r.k === 'cut' ? ever : r.k === 'restore' ? held : 0;
    }
    return 0;
  }

  private newLineage(
    k: 'gen' | 'restore',
    initialEmpty: boolean,
    rootSchema: number,
    old?: Old,
    from?: number,
  ): void {
    const lin = { n: ++this.lins, initialEmpty, old, from };
    this.rows.push({
      k,
      g: { lin, parent: null, migrate: false, rootSchema },
    });
  }

  private bindLin(lin: SLin, id: string): void {
    const a = this.linId.get(lin);
    const b = this.idLin.get(id);
    if ((a !== undefined && a !== id) || (b !== undefined && b !== lin))
      return this.fail(
        'lineage',
        `lineage ${id} for oracle lineage ${lin.n} (${a})`,
      );
    this.linId.set(lin, id);
    this.idLin.set(id, lin);
  }

  private bindInst(g: SGen, id: string): void {
    const a = this.instId.get(g);
    const b = this.idInst.get(id);
    if ((a !== undefined && a !== id) || (b !== undefined && b !== g))
      return this.fail(
        'freshInstance',
        `instance ${id} reused or changed (${a})`,
      );
    this.instId.set(g, id);
    this.idInst.set(id, g);
  }

  private expect(m: string, e: Expect): void {
    const q = this.fifo.get(m) ?? [];
    q.push(e);
    this.fifo.set(m, q);
  }

  private welcomeFor(m: string, g: SGen, variant: Variant): void {
    const end = this.rows.length;
    this.expect(m, {
      kind: 'welcome',
      g,
      empty: this.emptyAt(g.lin, end),
      seq: this.seqAt(end),
      schema: this.schema(end),
      variant,
      place: end,
    });
  }

  private dropQueue(): void {
    this.fifo = new Map();
    this.now = null;
    this.late = [];
    this.knocks = [];
  }

  // sent: a hand-built hello in place of the one the client's last welcome makes
  join(m: string, forget = false, sent?: Hello): void {
    const c = this.client(m);
    const hello: Hello =
      sent ??
      (forget || !c.known ? {} : { inst: c.known.inst, seq: c.known.seq });
    if (!this.cur()) this.newLineage('gen', true, 0);
    const g = this.cur() as SGen;
    if (this.members.has(m)) this.joinAgain(m);
    this.members.add(m);
    const seq = this.seqAt(this.rows.length);
    if (g.lin.from !== undefined && hello.seq === g.lin.from)
      this.reached.add('restore:helloOldSeq');
    const same = hello.inst !== undefined && hello.inst === this.instId.get(g);
    if (hello.inst === undefined) this.reached.add('hello:noInstance');
    else if (!same && hello.seq !== undefined && hello.seq <= seq)
      this.reached.add('hello:otherInstance:seqAtOrBelow');
    const variant: Variant =
      same && hello.seq === seq
        ? 'up-to-date'
        : same &&
            (hello.seq as number) < seq &&
            this.journalCovers(g, hello.seq as number)
          ? 'delta'
          : 'snapshot';
    if (same && (hello.seq as number) < seq && variant === 'snapshot')
      this.skip('delta:journal');
    this.welcomeFor(m, g, variant);
    this.rig.join(m, hello);
    this.after();
  }

  leave(m: string): void {
    this.members.delete(m);
    this.dropMember(m);
    if (this.rig.leave(m)) this.evictAt();
    this.after();
  }

  mint(m: string): void {
    const c = this.client(m);
    if (c.known && c.g) c.tokens.push({ f: fieldsOf(c.known), g: c.g });
  }

  persist(n = Infinity): void {
    this.rig.persist(n);
    this.after();
  }

  // the relay releases every releasable answer in one microtask drain: a release and a drain are one flush
  async release(): Promise<void> {
    await this.rig.flush();
    this.after();
  }

  async drain(): Promise<void> {
    await this.rig.flush();
    this.after();
  }

  async settle(): Promise<void> {
    this.persist();
    await this.drain();
  }

  // the relay cuts a replay generation only in a rooted room, a discard generation only by installing a
  // document (which ends emptiness), and raises a version only through a migration envelope (NON-COVERAGE)
  cut(policy: Policy, migrate = false): void {
    const g = this.cur();
    if (migrate) {
      this.skip('cut:migrate');
      migrate = false;
    }
    if (
      g &&
      (policy === 'replay'
        ? !this.rooted()
        : this.emptyAt(g.lin, this.rows.length))
    ) {
      this.skip(`cut:${policy}:${policy === 'replay' ? 'unrooted' : 'empty'}`);
      return this.after();
    }
    if (g) {
      const next: SGen = {
        lin: g.lin,
        parent: g,
        policy,
        migrate,
        rootSchema: 0,
      };
      this.rows.push({ k: 'cut', g: next });
      if (migrate) this.reached.add('migrated');
      for (const m of this.members) this.welcomeFor(m, next, 'snapshot');
    }
    if (g) this.rig.cut(policy);
    this.after();
  }

  // a seed cites nothing at epoch 0, so no admission gate can refuse one (NON-COVERAGE)
  send(m: string, env: Env, gateRefuses = false): void {
    if (env.seed && gateRefuses) {
      this.skip('seed:gate');
      gateRefuses = false;
    }
    const c = this.client(m);
    c.sent.push(env);
    const g = this.cur();
    if (!g || !this.members.has(m)) {
      this.rig.receive(m, env, gateRefuses);
      return this.after();
    }
    const { want, check } = this.judge(g, m, env, gateRefuses);
    this.now = null;
    if (
      want === 'malformed' ||
      want === 'seed-shape' ||
      want === 'origin-mismatch' ||
      want === 'policy'
    ) {
      this.members.delete(m);
      this.dropMember(m);
      this.ejected = true;
      this.ejectedFor.add(want);
      if (want === 'origin-mismatch') this.reached.add('otherOriginEjected');
      if (want === 'policy' && env.seed) this.reached.add('policySeedEjected');
      if (want === 'malformed' && env.seed && !env.rootShape)
        this.reached.add('malformedMisshapenSeed');
      this.now = { m, e: { kind: 'eject', reason: want } };
    } else {
      const e: Expect = {
        kind: 'answer',
        g,
        o: env.o,
        v: env.v,
        seed: env.seed,
        reason: want,
        place: 0,
      };
      if (want === 'admitted')
        this.rows.push({
          k: 'admit',
          g,
          o: env.o,
          v: env.v,
          seed: env.seed,
          schema: env.schema,
        });
      if ((check === 'seeded' || check === 'gate') && want !== 'admitted')
        this.rows.push({ k: 'refuse', g, o: env.o, v: env.v, reason: want });
      if (want === 'schema') {
        this.reached.add('queued:schema');
        if ((env.schema as number) >= this.schema(this.durable))
          this.reached.add('queued:schema:raiseNotDurable');
      }
      if (want === 'generation' || want === 'order') {
        this.reached.add(`atOnce:${want}`);
        this.now = { m, e, restore: this.restoreUndurable() };
      } else this.expect(m, { ...e, place: this.rows.length });
    }
    const wellFormedSeed = env.seed && env.rootShape && !env.malformed;
    const written = this.rig.groups.length;
    this.rig.receive(m, env, gateRefuses);
    for (const gr of this.rig.groups.slice(written))
      if (gr.env && gr.env.origin !== m)
        this.fail(
          'admittedFromOwnSeat',
          `${m} sent ${gr.env.origin}@${gr.env.version} and it was admitted`,
        );
    if (env.seed)
      for (const gr of this.rig.groups.slice(written))
        if (kindsOf(gr).includes('cut'))
          this.fail('seedNeverCuts', `a marked seed wrote ${kindsOf(gr)}`);
    this.after(wellFormedSeed);
  }

  // the stated admission order, with every predicate read off the oracle's own rows
  private judge(
    g: SGen,
    from: string,
    env: Env,
    gateRefuses: boolean,
  ): { want: Reason | 'admitted' | Ejection; check?: Check } {
    if (env.malformed) return { want: 'malformed' };
    if (env.seed && !env.rootShape) return { want: 'seed-shape' };
    if (env.o !== from) return { want: 'origin-mismatch' };
    const rows = this.rows.slice(this.roomStart);
    const same = (r: SRow) =>
      (r.k === 'admit' || r.k === 'refuse') && r.o === env.o && r.v === env.v;
    const refusal = rows.find((r) => r.k === 'refuse' && r.g === g && same(r));
    const top = Math.max(
      0,
      ...rows.map((r) =>
        r.k === 'admit' && r.g === g && r.o === env.o ? r.v : 0,
      ),
    );
    const floor = this.floorOf(g, env.o);
    const roomSchema = this.schema();
    const fails: Record<Check, Reason | 'policy' | null> = {
      generation: env.inst !== this.instId.get(g) ? 'generation' : null,
      schema:
        env.schema !== undefined && env.schema < roomSchema ? 'schema' : null,
      duplicate: rows.some(
        (r) => r.k === 'admit' && r.g.lin === g.lin && same(r),
      )
        ? 'duplicate'
        : null,
      remembered: refusal?.k === 'refuse' ? refusal.reason : null,
      order: env.v <= Math.max(top, floor) ? 'order' : null,
      seeded:
        env.seed && !this.emptyAt(g.lin, this.rows.length) ? 'seeded' : null,
      policy: env.policyOk ? null : 'policy',
      gate: gateRefuses ? 'citation' : null,
    };
    const steps = ORACLE_ORDER;
    for (let i = 0; i + 1 < steps.length; i++)
      if (fails[steps[i]] && fails[steps[i + 1]])
        this.reached.add(`pair:${steps[i]}+${steps[i + 1]}`);
    const first = steps.find((k) => fails[k]);
    const want = first ? (fails[first] as Reason | 'policy') : 'admitted';
    const reaches = !fails.generation && !fails.schema;
    const started = g.parent ? 'Cut' : g.lin.old ? 'Restore' : null;
    if (started && first === 'order' && env.v > top)
      this.reached.add(`stamp:after${started}`);
    if (started && want === 'admitted')
      this.reached.add(`admitted:after${started}`);
    this.markRestored(g, env, rows, first);
    const old = g.lin.old;
    if (old && reaches && !fails.duplicate) {
      const key = keyOf(env.o, env.v);
      if (old.admitted.has(key)) this.reached.add('legacy:admissions');
      if (old.receipts.has(key)) this.reached.add('legacy:receipts');
      const was = old.refused.get(key);
      if (!g.parent && !fails.remembered && was && was !== want)
        this.reached.add('legacy:refusals');
      if (
        !g.parent &&
        !fails.remembered &&
        !fails.order &&
        env.v < (old.max.get(env.o) ?? 0)
      )
        this.reached.add('legacy:maxima');
    }
    if (reaches && env.seed && fails.duplicate)
      this.reached.add('duplicateSeed');
    if (reaches && !fails.duplicate && fails.remembered) {
      if (env.seed && fails.remembered === 'seeded')
        this.reached.add('refusedSeedResent');
      if (fails.remembered === 'citation' && !gateRefuses)
        this.reached.add('rememberedWithoutGate');
    }
    const earlier = rows.some(
      (r) => r.k === 'refuse' && r.g !== g && r.g.lin === g.lin && same(r),
    );
    if (
      reaches &&
      earlier &&
      !fails.duplicate &&
      !fails.remembered &&
      !gateRefuses
    )
      this.reached.add('forgottenAfterCut');
    if (want === 'admitted' && env.seed) this.reached.add('seedAdmitted');
    const version = env.schema;
    if (!env.seed && version !== undefined && version > roomSchema)
      this.reached.add('unmarkedAboveRoom');
    if (!env.seed && version !== undefined && version === roomSchema)
      this.reached.add('unmarkedAtRoom');
    if (!env.seed && !fails.generation && version !== undefined)
      if (version < roomSchema) this.reached.add('unmarkedBelow');
    if (env.seed && !fails.generation && version === undefined) {
      if (want === 'admitted' || want === 'seeded')
        this.reached.add(`seedVersionless:${want}`);
      if (want === 'admitted' && roomSchema > 0)
        this.reached.add('seedVersionless:admittedAboveZero');
    }
    if (env.seed && !fails.generation && version !== undefined) {
      const empty = this.emptyAt(g.lin, this.rows.length);
      if (version < roomSchema)
        this.reached.add(`seedBelow:${empty ? 'empty' : 'notEmpty'}`);
      if (version > roomSchema && (want === 'admitted' || want === 'seeded'))
        this.reached.add(`seedAbove:${want}`);
      if (version > roomSchema && want === 'admitted' && g.parent)
        this.reached.add('seedAbove:afterCut');
      if (version >= roomSchema + 2 && want === 'admitted')
        this.reached.add('seedAbove:byTwoOrMore');
    }
    if (want === 'citation' && this.emptyAt(g.lin, this.rows.length))
      this.reached.add('refusedWhileEmpty');
    if (want === 'generation' && this.rows.length > this.roomStart)
      this.reached.add('fenceInRoom');
    return { want, check: first };
  }

  // reach: an answer due only to what a hydrate with the generation fields restored into this generation
  private markRestored(
    g: SGen,
    env: Env,
    rows: readonly SRow[],
    first: Check | undefined,
  ): void {
    const pre = rows.slice(0, Math.max(0, this.storageStart - this.roomStart));
    const post = rows.slice(pre.length);
    const own = (r: SRow) => r.k === 'admit' && r.g === g && r.o === env.o;
    const above = (r: SRow) => own(r) && (r as { v: number }).v > env.v;
    const same = (r: SRow) =>
      (r.k === 'admit' || r.k === 'refuse') &&
      r.g === g &&
      r.o === env.o &&
      r.v === env.v;
    if (first === 'duplicate' && pre.some((r) => r.k === 'admit' && same(r)))
      this.reached.add('kept:admissions');
    const refusal = pre.find((r) => r.k === 'refuse' && same(r));
    if (first === 'remembered' && refusal?.k === 'refuse')
      this.reached.add(`kept:refusal:${refusal.reason}`);
    if (first === 'order' && pre.some(above) && !post.some(above)) {
      const origins = this.keptMaxima.get(g) ?? new Set<string>();
      origins.add(env.o);
      this.keptMaxima.set(g, origins);
      this.reached.add(
        origins.size > 1 ? 'kept:maxima:twoOrigins' : 'kept:maxima',
      );
    }
  }

  crash(): void {
    const keep = this.durable;
    this.rig.crash();
    this.checked = Math.min(this.checked, this.rig.groups.length);
    this.copies.length = Math.min(this.copies.length, this.rig.groups.length);
    for (const q of this.fifo.values())
      for (const e of q)
        if (e.kind !== 'eject' && this.isDurable(e.place)) {
          this.reached.add('crashWithReleasable');
          if (e.kind === 'answer' && e.reason === 'seeded')
            this.reached.add('seededLostInCrash');
        }
    this.rows = this.rows.slice(0, keep);
    this.bootedAt = keep;
    // nothing of the room was durable, so its storage life ended with the crash
    if (keep === this.roomStart && !this.rig.base) this.seqInst = new Map();
    this.members.clear();
    this.ejected = false;
    this.ejectedFor.clear();
    this.dropQueue();
    const restored = this.rows.slice(this.storageStart).some(isGenRow);
    if (this.legacyBase && !restored) {
      this.reached.add('legacyRemintAfterCrash');
      this.newLineage(
        'restore',
        this.legacyBase.empty,
        this.legacyBase.schema,
        this.legacyBase.old,
        this.legacyBase.seq,
      );
    }
    if (this.schemaAt(this.rows.length).raised)
      this.reached.add('seedRaise:afterBoot');
    this.after();
  }

  // the relay evicts on its own, at a disconnect or a rejected hello (evictAt); the schedule's eviction step
  // is the host asking the relay whether it still holds the room (NON-COVERAGE)
  evict(): boolean {
    this.evictAt();
    const held = !this.rig.evicted();
    if (held !== !!this.cur())
      this.fail(
        'eviction',
        `the relay holds the room: ${held}, want ${!!this.cur()}`,
      );
    this.after();
    return !held;
  }

  // the eviction rule, read off the oracle's own rows at each place the relay may evict; nothing is read from
  // the relay or the host. What the relay chose shows in the next welcome's lineage and at the eviction step
  private evictAt(): boolean {
    const g = this.cur();
    const past = this.rows.slice(this.roomStart + 1);
    const want =
      !!g &&
      this.members.size === 0 &&
      !this.ejected &&
      this.emptyAt(g.lin, this.rows.length) &&
      this.schema() === 0 &&
      past.length === 0 &&
      !this.hydratedRoom;
    if (g && !want) {
      const blocks = [
        this.members.size > 0 && 'members',
        this.ejected && 'ejected',
        !this.emptyAt(g.lin, this.rows.length) && 'notEmpty',
        this.schema() !== 0 && 'schema',
        past.length > 0 && 'written',
        this.hydratedRoom && 'hydrated',
      ].filter(Boolean);
      if (blocks.length === 1) this.reached.add(`evictBlockedBy:${blocks[0]}`);
      if (
        blocks.length === 1 &&
        blocks[0] === 'written' &&
        past.every((r) => r.k === 'refuse')
      )
        this.reached.add('evictBlockedBy:refusalsOnly');
      if (
        blocks.length === 1 &&
        blocks[0] === 'ejected' &&
        [...this.ejectedFor].every((x) => x === 'seed-shape')
      )
        this.reached.add('evictBlockedBy:seedShapeOnly');
    }
    if (want) {
      this.reached.add('evicted');
      this.roomStart = this.storageStart = this.rows.length;
      this.checked = 0;
      this.copies = [];
      this.legacyBase = null;
      this.hydratedRoom = false;
      this.seqInst = new Map();
      this.members.clear();
      this.dropQueue();
    }
    return want;
  }

  // a rejected hello on a connection of its own: its reject goes out at once, a schema reject
  // through the queue behind every row handed so far. A reject for the protocol, the request id or the
  // policy version is a place where the relay may evict, and only a room the host knows nothing of
  knock(m: string, r: number): void {
    const g = this.cur();
    const kinds: Knock[] = ['proto', 'rid', 'policy'];
    if (g && this.schema() > 0) kinds.push('schema');
    if (this.rig.ejectedWriter() !== undefined) kinds.push('ejected');
    const why = kinds[Math.floor(r * kinds.length)];
    this.reached.add(`knock:${why}`);
    if (!g) this.reached.add('knock:noRoom');
    else if (
      this.members.size === 0 &&
      !this.ejected &&
      this.emptyAt(g.lin, this.rows.length) &&
      this.schema() === 0 &&
      (this.rows.length > this.roomStart + 1 || this.hydratedRoom)
    )
      this.reached.add('knock:keptKnown');
    const stamp = why === 'schema' ? this.schema() - 1 : undefined;
    const n = this.rig.knock(m, why, stamp);
    this.knocks.push({
      n,
      why,
      place: this.rows.length,
      ...(stamp !== undefined ? { stamp } : {}),
    });
    this.takeRejects();
    if (why !== 'schema' && this.knocks.some((k) => k.n === n))
      this.fail('atOnce', `a ${REJECT[why]} reject not sent at once`);
    if (why !== 'schema' && why !== 'ejected') this.evictAt();
    this.after();
  }

  private takeRejects(): void {
    for (const { knock, reason } of this.rig.rejects.splice(0)) {
      const i = this.knocks.findIndex((k) => k.n === knock);
      if (i < 0) {
        this.fail('checkOrder', `unexpected ${reason} reject`);
        continue;
      }
      const [k] = this.knocks.splice(i, 1);
      if (reason !== REJECT[k.why])
        this.fail(
          'checkOrder',
          `hello rejected ${reason}, want ${REJECT[k.why]}`,
        );
      if (k.stamp === undefined) continue;
      if (!this.isDurable(k.place))
        this.fail(
          'behindDurable',
          `schema reject before row ${k.place} is durable`,
        );
      const held = this.bootedSchema();
      if (held === null || held <= k.stamp)
        this.fail(
          'schemaDurable',
          `hello at ${k.stamp} rejected schema while storage holds ${held}`,
        );
    }
  }

  // the durable room as the oracle sees it: its generation (null while a restored legacy room has not yet
  // durably minted its lineage), its emptiness and its schema
  private durableRoom(): {
    g: SGen | null;
    empty: boolean;
    schema: number;
  } | null {
    const minted = this.rows
      .slice(this.storageStart, this.durable)
      .some(isGenRow);
    if (this.legacyBase && !minted)
      return {
        g: null,
        empty: this.legacyBase.empty,
        schema: this.legacyBase.schema,
      };
    const g = this.cur(this.durable);
    if (!g) return null;
    return {
      g,
      empty: this.emptyAt(g.lin, this.durable),
      schema: this.schema(this.durable),
    };
  }

  private evidenceOf(g: SGen): Old {
    const max = new Map<string, number>();
    const admitted = new Set<string>();
    const receipts = new Set<string>();
    const refused = new Map<string, Reason>();
    for (const r of this.rows.slice(this.roomStart)) {
      if (r.k === 'admit' && r.g.lin === g.lin) {
        const key = keyOf(r.o, r.v);
        if (r.g !== g) receipts.add(key);
        else admitted.add(key);
      }
      if (r.k === 'admit' && !max.has(r.o))
        max.set(r.o, this.stampsAt(this.rows.length, r.o).ever);
      if (r.k === 'refuse' && r.g === g) refused.set(keyOf(r.o, r.v), r.reason);
    }
    return { max, admitted, receipts, refused };
  }

  // gen: keep the stored generation record, drop it, keep instance and index only, or break it by the shape
  // INVALID[bad]
  hydrate(
    gen: GenStrip | boolean,
    stripEmpty: boolean,
    bad = 0,
  ): Checkpoint | null {
    const strip: GenStrip =
      gen === true ? 'drop' : gen === false ? 'keep' : gen;
    const held = this.rig.checkpoint();
    const cp = held && viewOf(held.cp);
    const want = this.durableRoom();
    if (want && this.rows.length > this.durable)
      this.reached.add('hydrate:undurableRows');
    if (!cp || !want) {
      if (!!cp !== !!want)
        this.fail('checkpointFields', `room ${!!cp}, want ${!!want}`);
      return null;
    }
    this.hydratedRoom = true;
    const seq = this.seqAt(this.durable);
    // a checkpoint the relay never handed (the last hydrate's input, nothing durable since) is the host's own
    if (held?.handed) {
      if (cp.empty !== want.empty)
        this.fail('checkpointFields', `empty ${cp.empty}, want ${want.empty}`);
      if (cp.seq !== seq)
        this.fail('sequence', `checkpoint seq ${cp.seq}, want ${seq}`);
      if (cp.schema !== want.schema)
        this.fail('checkpointFields', `schema ${cp.schema}`);
      if (want.g) {
        const got = cp.gen as GenFields | undefined;
        if (!got) this.fail('checkpointFields', 'no generation record');
        else {
          this.bindLin(want.g.lin, got.lineage);
          this.bindInst(want.g, got.inst);
          if (
            got.index !== indexOf(want.g) ||
            got.replayBase !== baseOf(want.g)
          )
            this.fail(
              'checkpointFields',
              `index ${got.index} base ${got.replayBase}`,
            );
        }
      } else if (cp.gen)
        this.fail('checkpointFields', 'generation before it is durable');
    }
    const { gen: kept, empty, ...rest } = cp;
    const [field, breakIt] = INVALID[bad % INVALID.length];
    const storedGen: StoredGen | undefined = !kept
      ? undefined
      : strip === 'keep'
        ? kept
        : strip === 'partial'
          ? { inst: kept.inst, index: kept.index }
          : strip === 'invalid'
            ? breakIt(kept as GenFields)
            : undefined;
    const stored: Checkpoint = {
      ...rest,
      ...(storedGen ? { gen: storedGen } : {}),
      ...(empty !== undefined && !stripEmpty ? { empty } : {}),
    };
    const keep = this.durable;
    this.rig.hydrate(
      snapshotOf((held as { cp: RoomSnapshot }).cp, storedGen, stored.empty),
    );
    this.rows = this.rows.slice(0, keep);
    this.storageStart = this.bootedAt = this.rows.length;
    this.checked = 0;
    this.copies = [];
    this.members.clear();
    this.ejected = false;
    this.ejectedFor.clear();
    this.dropQueue();
    const restoredEmpty = stripEmpty ? false : want.empty;
    const whole = wholeRecord(stored.gen);
    const shape = `${whole ? 'gen' : 'noGen'}+${stored.empty === undefined ? 'noEmpty' : 'empty'}`;
    this.reached.add(`hydrate:${shape}`);
    if (stored.gen && !whole)
      this.reached.add(
        strip === 'partial' ? 'hydrate:partialGen' : `hydrate:invalid:${field}`,
      );
    if (restoredEmpty && want.empty) this.reached.add('hydratedEmpty');
    if (want.g && whole) {
      this.legacyBase = null;
      if (!restoredEmpty) want.g.lin.initialEmpty = false;
    } else {
      const old = want.g
        ? this.evidenceOf(want.g)
        : (this.legacyBase as { old: Old }).old;
      this.legacyBase = {
        empty: restoredEmpty,
        schema: want.schema,
        old,
        seq,
      };
      this.newLineage('restore', restoredEmpty, want.schema, old, seq);
    }
    if (this.schemaAt(this.rows.length).raised)
      this.reached.add('seedRaise:afterBoot');
    this.after();
    return stored;
  }

  private after(wellFormedSeed = false): void {
    for (const f of this.rig.faults.splice(0)) this.fail('harness', f);
    for (const f of this.rig.seqFaults.splice(0)) this.fail('handedSeqOnce', f);
    this.takeRejects();
    const outs = this.rig.outbox.splice(0);
    for (const d of outs) this.take(d, wellFormedSeed);
    if (this.now) {
      if (this.now.e.kind === 'eject')
        this.fail(
          'ejectReason',
          `${this.now.m} not ejected for ${this.now.e.reason}`,
        );
      this.fail(
        'atOnce',
        `${this.now.e.kind} to ${this.now.m} not delivered at once`,
      );
      if (this.now.restore)
        this.fail(
          'dropBeforeRestore',
          `drop to ${this.now.m} held behind the restore record`,
        );
      this.late.push({ m: this.now.m, e: this.now.e });
      this.now = null;
    }
    this.checkStored();
    this.noteStored();
  }

  // the model's storedSeqOnce, read off what the host holds: every durable group, in the lineage of the state
  // handed beside it. The host deletes nothing at an eviction, so each group is read once it is durable
  private noteStored(): void {
    for (const gr of this.rig.groups.slice(0, this.rig.durable)) {
      const lin = String(gr.cp.generation?.lineage);
      const k = kindsOf(gr).split('+')[0];
      const seq = seqOfGroup(gr);
      const was = this.seqLineage.get(seq);
      if (was?.lin === lin) continue;
      if (was) {
        this.reached.add(`seqRepeat:${was.k}>${k}`);
        this.fail(
          'storedSeqOnce',
          `sequence ${seq}: ${was.k} in lineage ${was.lin}, ${k} in ${lin}`,
        );
      }
      this.seqLineage.set(seq, { lin, k });
    }
  }

  // an answer the oracle did not expect; in a lineage minted from a checkpoint without fields it is also
  // evidence that something of the old lineage counts beyond the registers that entered, or that they do not
  private wrong(lin: SLin | undefined, why: string): void {
    this.fail('checkOrder', why);
    if (lin?.old) this.fail('legacyForgets', why);
  }

  private take(d: Out, wellFormedSeed: boolean): void {
    this.delivered.push(d);
    const named = d.kind === 'welcome' ? this.idInst.get(d.inst) : undefined;
    if (
      named &&
      this.rows.findIndex((r) => isGenRow(r) && r.g === named) < this.roomStart
    )
      this.fail(
        'announcedDurable',
        `welcome for a generation of an evicted room`,
      );
    const now = this.now;
    if (now && now.m === d.to && now.e.kind === d.kind) {
      if (d.kind === 'eject' && now.e.kind === 'eject') {
        if (d.reason !== now.e.reason)
          this.fail(
            'ejectReason',
            `ejected for ${d.reason}, want ${now.e.reason}`,
          );
        this.now = null;
        return;
      }
      if (
        d.kind === 'answer' &&
        now.e.kind === 'answer' &&
        d.o === now.e.o &&
        d.v === now.e.v
      ) {
        if (d.reason !== now.e.reason)
          this.wrong(
            now.e.g.lin,
            `${d.o}@${d.v}: ${d.reason}, want ${now.e.reason}`,
          );
        if (now.restore) {
          this.reached.add('drop:beforeRestoreDurable');
          this.reached.add(`drop:beforeRestoreDurable:${d.reason}`);
          if (FIELDS.some((f) => f in d))
            this.fail(
              'dropBeforeRestore',
              `${d.reason} drop names a generation`,
            );
        }
        this.now = null;
        return;
      }
    }
    if (d.kind === 'eject')
      return this.fail(
        wellFormedSeed ? 'noEject' : 'checkOrder',
        `${d.to} ejected for ${d.reason}`,
      );
    const li = this.late.findIndex(
      (x) =>
        x.m === d.to &&
        x.e.kind === d.kind &&
        (d.kind !== 'answer' ||
          (x.e.kind === 'answer' && x.e.o === d.o && x.e.v === d.v)),
    );
    if (li >= 0) {
      const [{ e }] = this.late.splice(li, 1);
      if (d.kind === 'answer' && e.kind === 'answer' && d.reason !== e.reason)
        this.wrong(e.g.lin, `${d.o}@${d.v}: ${d.reason}, want ${e.reason}`);
      return;
    }
    const e = this.fifo.get(d.to)?.shift();
    if (!e || e.kind !== d.kind)
      return this.wrong(this.cur()?.lin, `unexpected ${d.kind} to ${d.to}`);
    if (!this.isDurable(e.place))
      this.fail(
        'behindDurable',
        `${d.kind} to ${d.to} before row ${e.place} is durable`,
      );
    if (d.kind === 'answer' && e.kind === 'answer') this.answerDelivered(d, e);
    if (d.kind === 'welcome' && e.kind === 'welcome')
      this.welcomeDelivered(d, e);
  }

  // the room's schema version as a FRESH relay hydrated from the host's durable checkpoint at this moment
  // welcomes with; the relay under test and the host are untouched
  private bootedSchema(): number | null {
    return this.rig.probeSchema();
  }

  // the stamp is read from what the receiver sent under the delivered identity, never from the relay
  private schemaHeld(d: Extract<Out, { kind: 'answer' }>): void {
    const stamp = this.client(d.to).sent.find(
      (x) => x.o === d.o && x.v === d.v,
    )?.schema;
    if (stamp === undefined) return;
    const held = this.bootedSchema();
    if (held === null || held <= stamp)
      this.fail(
        'schemaDurable',
        `${d.o}@${d.v} told schema (stamp ${stamp}) while storage holds ${held}`,
      );
  }

  private answerDelivered(
    d: Extract<Out, { kind: 'answer' }>,
    e: Extract<Expect, { kind: 'answer' }>,
  ): void {
    if (d.o !== e.o || d.v !== e.v || d.reason !== e.reason)
      this.wrong(
        e.g.lin,
        `${d.o}@${d.v}: ${d.reason}, want ${e.o}@${e.v} ${e.reason}`,
      );
    const lin = e.g.lin;
    if (d.reason === 'schema') this.schemaHeld(d);
    if (d.reason === 'seeded') {
      this.reached.add('seededAnswered');
      if (this.emptyAt(lin, this.durable))
        this.fail(
          'seededHolds',
          `told ${d.o}@${d.v} it lost while no admission is durable`,
        );
    }
    if (d.reason !== 'admitted') return;
    if (e.seed && d.o === e.o && d.v === e.v) {
      if (this.toldSeed.has(lin))
        this.fail('oneSeed', `second seed admitted in ${lin.n}`);
      this.toldSeed.add(lin);
    }
    const keys = this.toldAdmitted.get(lin) ?? new Set<string>();
    const key = keyOf(d.o, d.v);
    if (keys.has(key))
      this.fail('admittedOnce', `${key} admitted twice in ${lin.n}`);
    keys.add(key);
    this.toldAdmitted.set(lin, keys);
  }

  private welcomeDelivered(
    d: Welcome,
    e: Extract<Expect, { kind: 'welcome' }>,
  ): void {
    const g = e.g;
    this.bindLin(g.lin, d.lineage);
    this.bindInst(g, d.inst);
    if (d.index !== indexOf(g))
      this.fail('index', `welcome index ${d.index}, want ${indexOf(g)}`);
    if (d.replayBase !== baseOf(g))
      this.fail(
        'replayBase',
        `welcome replayBase ${d.replayBase}, want ${baseOf(g)}`,
      );
    if (d.empty !== e.empty)
      this.fail('emptyOnWelcome', `welcome empty ${d.empty}, want ${e.empty}`);
    if (d.seq !== e.seq)
      this.fail('sequence', `welcome seq ${d.seq}, want ${e.seq}`);
    if (d.schema !== e.schema)
      this.fail('schemaOnWelcome', `welcome schema ${d.schema}`);
    if (d.variant !== e.variant)
      this.fail('variant', `${d.variant}, want ${e.variant}`);
    const named = this.seqInst.get(d.seq);
    if (named !== undefined && named !== d.inst)
      this.fail(
        'seqNamesInstance',
        `sequence ${d.seq} on welcomes of ${named} and ${d.inst}`,
      );
    this.seqInst.set(d.seq, d.inst);
    const at = this.rows.findIndex((r) => isGenRow(r) && r.g === g);
    // a room's creation hands the host no row, so its generation has no record to wait for
    if (at < 0 || (this.rows[at].k !== 'gen' && !this.isDurable(at + 1)))
      this.fail(
        'announcedDurable',
        `welcome for a generation whose record is not durable`,
      );
    this.reached.add(`welcome:${d.variant}`);
    if (d.index - d.replayBase >= 3) this.reached.add('longReplayRun');
    const c = this.client(d.to);
    for (const t of c.tokens) {
      if (t.g === g) continue;
      const want = chainKeeps(t.g, g);
      if (ruleKeeps(t.f, d, this.cfg.rule) !== want)
        this.fail(
          'eligibility',
          `write of index ${t.f.index} into index ${d.index}`,
        );
      this.reached.add(want ? 'eligibleKept' : 'eligibleDropped');
    }
    c.known = d;
    c.g = g;
    if (!c.insts.includes(d.inst)) c.insts.push(d.inst);
  }

  // every host group against the oracle's rows: kinds, identities, generation fields, sequence numbers. A
  // room's creation hands the host nothing, so a 'gen' row has no group; a restore row is handed at
  // the room's first row or answer after the hydrate (the model's declared abstraction), so a lone restore
  // row may still be unhanded. A group is copied when first seen; every durable group is checked again at
  // every step and must still equal its copy, so a handed record never changes once written.
  private checkStored(): void {
    const groups = this.rig.groups;
    const rows: (readonly [SRow, number])[] = [];
    for (let i = this.storageStart; i < this.rows.length; i++)
      if (this.rows[i].k !== 'gen') rows.push([this.rows[i], i]);
    if (groups.length === 0 && rows.length === 1 && rows[0][0].k === 'restore')
      return;
    if (groups.length !== rows.length) {
      this.fail(
        'storedRecords',
        `${groups.length} stored groups, want ${rows.length}`,
      );
      this.checked = Math.min(groups.length, rows.length);
      this.copies.length = Math.min(this.copies.length, this.checked);
      return;
    }
    let seq = this.seqAt(this.storageStart);
    const end = Math.max(this.checked, this.rig.durable);
    for (let j = 0; j < groups.length; j++) {
      seq++;
      const now = JSON.stringify(groups[j].env ?? groups[j].row);
      if (j >= this.checked) this.copies[j] = now;
      else if (j >= end) continue;
      else if (now !== this.copies[j])
        this.fail(
          'storedRecords',
          `durable group ${j} changed after it was written`,
        );
      this.checkGroup(groups[j], rows[j][0], seq, rows[j][1] + 1);
    }
    this.checked = groups.length;
  }

  private checkGroup(gr: HostGroup, row: SRow, seq: number, end: number): void {
    const kinds = kindsOf(gr);
    const want =
      row.k === 'cut' ? 'cut+gen' : row.k === 'restore' ? 'cut' : row.k;
    if (kinds !== want)
      return this.fail('storedRecords', `stored ${kinds}, want ${want}`);
    const cutRow = gr.row?.kind === 'cut' ? gr.row : undefined;
    const reason = cutRow?.record.reason;
    if (row.k === 'restore' && reason !== 'restore')
      this.fail('storedRecords', `restore stored with reason ${reason}`);
    if (row.k === 'cut' && (reason === undefined || reason === 'restore'))
      this.fail('storedRecords', `cut stored with reason ${reason}`);
    const seqs = gr.env
      ? [gr.env.seq]
      : cutRow
        ? [cutRow.seq, cutRow.record.seq]
        : [(gr.row as RelayRow).seq];
    for (const s of seqs)
      if (s !== seq)
        this.fail('sequence', `stored ${kinds} seq ${s}, want ${seq}`);
    if (row.k === 'admit' || row.k === 'refuse') {
      const refuse = gr.row?.kind === 'refuse' ? gr.row : undefined;
      const o = gr.env?.origin ?? refuse?.origin;
      const v = gr.env?.version ?? refuse?.version;
      const wantReason = row.k === 'refuse' ? row.reason : undefined;
      if (o !== row.o || v !== row.v || refuse?.reason !== wantReason)
        this.fail('storedRecords', `stored ${kinds} ${o}@${v}`);
      return;
    }
    const record = (cutRow as CutRow).record;
    const gen = fourOf(record) as GenFields;
    this.bindLin(row.g.lin, gen.lineage);
    this.bindInst(row.g, gen.inst);
    if (gen.index !== indexOf(row.g))
      this.fail('index', `stored index ${gen.index}, want ${indexOf(row.g)}`);
    if (gen.replayBase !== baseOf(row.g))
      this.fail(
        'replayBase',
        `stored replayBase ${gen.replayBase}, want ${baseOf(row.g)}`,
      );
    if (row.k === 'cut') {
      const schema = gr.cp.schemaVersion;
      if (record.policy !== row.g.policy || schema !== this.schema(end))
        this.fail('storedRecords', `cut ${record.policy} schema ${schema}`);
      const beside = fourOf(gr.cp.generation);
      const same = FIELDS.every((f) => gen[f] === beside[f]);
      if (!same)
        this.fail('recordsAgree', `cut record and the state beside it differ`);
    }
  }

  // after the last release: every envelope that was not ejected got its one answer, every join its welcome
  finish(): void {
    const left =
      [...this.fifo.values()].reduce((n, q) => n + q.length, 0) +
      this.knocks.length;
    if (left || this.late.length)
      this.fail(
        'answered',
        `${left + this.late.length} answers never delivered`,
      );
  }
}
// ---- end of the oracle ----

// ---- from the model: the PRNG, the schedule generator, the sweeps, the reach lists ----
function rngOf(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type SendSpec = {
  readonly fresh: boolean;
  readonly pick: number;
  readonly stale: boolean;
  readonly seed: boolean;
  readonly rootShape: boolean;
  readonly schemaWrong: boolean;
  readonly policyOk: boolean;
  readonly malformed: boolean;
  readonly gateRefuses: boolean;
  readonly foreign: boolean;
  readonly schemaUp: number;
  readonly noVersion: boolean;
  readonly ago?: number;
};
type GenStrip = 'keep' | 'drop' | 'partial' | 'invalid';
type Act =
  | { readonly t: 'join'; readonly m: string; readonly forget: boolean }
  | { readonly t: 'leave' | 'mint'; readonly m: string }
  | { readonly t: 'send'; readonly m: string; readonly s: SendSpec }
  | { readonly t: 'persist'; readonly n: number }
  | { readonly t: 'release' | 'drain' | 'crash' | 'evict' }
  | { readonly t: 'cut'; readonly policy: Policy; readonly migrate: boolean }
  | { readonly t: 'knock'; readonly m: string; readonly r: number }
  | {
      readonly t: 'hydrate';
      readonly gen: GenStrip;
      readonly stripEmpty: boolean;
      readonly bad: number;
    };

// a share of the hydrates strips the generation record: wholly, to instance and index, or by one bad field
function hydrateAct(rng: () => number, stripShare: number): Act {
  const r = rng() / stripShare;
  const gen: GenStrip =
    r >= 1 ? 'keep' : r < 0.5 ? 'drop' : r < 0.65 ? 'partial' : 'invalid';
  const stripEmpty = rng() < 0.35;
  const bad = gen === 'invalid' ? Math.floor(rng() * INVALID.length) : 0;
  return { t: 'hydrate', gen, stripEmpty, bad };
}

const MEMBERS = ['a', 'b', 'c', 'd', 'e'];

// how far above its welcome's version a seed is stamped: one in a fifth of the seeds, by one, two or three
const upOf = (r: number): number =>
  r < 0.12 ? 1 : r < 0.16 ? 2 : r < 0.2 ? 3 : 0;

// race: the opening is followed by raceRound, which draws nothing, so every other draw stays as it was
function schedule(
  rng: () => number,
  steps: number,
  crashes: boolean,
  race = false,
): Act[] {
  const m = () => MEMBERS[Math.floor(rng() * MEMBERS.length)];
  const acts: Act[] = [];
  const opening = 1 + Math.floor(rng() * 3);
  for (let i = 0; i < opening; i++)
    acts.push({ t: 'join', m: m(), forget: false });
  if (rng() < 0.7) acts.push({ t: 'persist', n: Infinity }, { t: 'drain' });
  if (race) acts.push(...raceRound());
  for (let i = 0; i < steps; i++) {
    const r = rng();
    if (r < 0.4)
      acts.push({
        t: 'send',
        m: m(),
        s: {
          fresh: rng() < 0.55,
          pick: rng(),
          stale: rng() < 0.15,
          seed: rng() < 0.3,
          rootShape: rng() < 0.95,
          schemaWrong: rng() < 0.08,
          policyOk: rng() < 0.93,
          malformed: rng() < 0.05,
          gateRefuses: rng() < 0.12,
          foreign: rng() < 0.1,
          schemaUp: upOf(rng()),
          noVersion: rng() < 0.15,
        },
      });
    else if (r < 0.5) acts.push({ t: 'persist', n: 1 + Math.floor(rng() * 3) });
    else if (r < 0.58) acts.push({ t: 'release' });
    else if (r < 0.64) acts.push({ t: 'drain' });
    else if (r < 0.7) acts.push({ t: 'persist', n: Infinity }, { t: 'drain' });
    else if (r < 0.8) acts.push({ t: 'join', m: m(), forget: rng() < 0.2 });
    else if (r < 0.84) acts.push({ t: 'leave', m: m() });
    else if (r < 0.88) acts.push({ t: 'mint', m: m() });
    else if (r < 0.93)
      acts.push({
        t: 'cut',
        policy: rng() < 0.6 ? 'replay' : 'discard',
        migrate: rng() < 0.1,
      });
    else if (r < 0.96) acts.push({ t: crashes ? 'crash' : 'release' });
    else if (r < 0.98) {
      const e = rng();
      if (e < 1 / 3) acts.push({ t: 'evict' });
      else if (e < 2 / 3) acts.push(...evictRound(m()));
      else acts.push(...leaveRound(m()));
    } else if (rng() < 0.5) acts.push(hydrateAct(rng, 0.35));
    else {
      const i = Math.floor(rng() * MEMBERS.length);
      const j =
        (i + 1 + Math.floor(rng() * (MEMBERS.length - 1))) % MEMBERS.length;
      acts.push(...hydrateRound(rng, MEMBERS[i], MEMBERS[j]));
    }
  }
  acts.push(
    { t: 'persist', n: Infinity },
    { t: 'release' },
    { t: 'release' },
    { t: 'drain' },
  );
  return acts;
}

// two senders join and the room is cut; each sends one version stamped with the old instance (fenced), then
// admits two; one has a fourth refused by a gate, the other sends a marked seed into the room they filled; the
// room is hydrated, both rejoin and resend all eight in a random order: what the generation after the hydrate
// answers shows what it kept (a fenced version below a kept maximum is an order drop). In a quarter of the
// rounds a discard cut replaces their document first, so a hydrate without fields finds no trace of either
// sender in the registers; its one draw comes last, so the round's other draws are as they were
function hydrateRound(rng: () => number, m: string, n: string): Act[] {
  const s = (who: string, o: Partial<SendSpec>): Act => ({
    t: 'send',
    m: who,
    s: {
      fresh: true,
      pick: 0,
      stale: false,
      seed: false,
      rootShape: true,
      schemaWrong: false,
      policyOk: true,
      malformed: false,
      gateRefuses: false,
      foreign: false,
      schemaUp: 0,
      noVersion: false,
      ...o,
    },
  });
  const settle: Act[] = [{ t: 'persist', n: Infinity }, { t: 'drain' }];
  const resends = [m, n]
    .flatMap((who) => [0, 1, 2, 3].map((ago) => ({ who, ago })))
    .sort(() => rng() - 0.5)
    .map(({ who, ago }) =>
      s(who, { fresh: false, ago, gateRefuses: rng() < 0.12 }),
    );
  const hydrate = hydrateAct(rng, 0.5);
  const wipe: Act[] =
    rng() < 0.25
      ? [{ t: 'cut', policy: 'discard', migrate: false }, ...settle]
      : [];
  return [
    { t: 'join', m, forget: false },
    { t: 'join', m: n, forget: false },
    ...settle,
    { t: 'cut', policy: 'replay', migrate: false },
    ...settle,
    s(m, { stale: true }),
    s(n, { stale: true }),
    s(m, {}),
    s(n, {}),
    s(m, {}),
    s(n, {}),
    s(m, { gateRefuses: true }),
    s(n, { seed: true }),
    ...settle,
    ...wipe,
    hydrate,
    { t: 'join', m, forget: false },
    { t: 'join', m: n, forget: false },
    ...settle,
    ...resends,
  ];
}

// gate schedule B1: two senders join; one sends a seed one above its welcome's version, the other a seed at
// its welcome's version while the first may not be durable yet; the random steps after it persist, release or
// crash at any point
function raceRound(): Act[] {
  const seed = (who: string, schemaUp: number): Act => ({
    t: 'send',
    m: who,
    s: {
      fresh: true,
      pick: 0,
      stale: false,
      seed: true,
      rootShape: true,
      schemaWrong: false,
      policyOk: true,
      malformed: false,
      gateRefuses: false,
      foreign: false,
      schemaUp,
      noVersion: false,
    },
  });
  return [
    { t: 'join', m: 'a', forget: false },
    { t: 'join', m: 'b', forget: false },
    { t: 'persist', n: Infinity },
    { t: 'drain' },
    seed('a', 1),
    seed('b', 0),
  ];
}

// a sender joins and leaves before its welcome is durable, then the room is offered for eviction
function leaveRound(m: string): Act[] {
  return [
    ...MEMBERS.map((x): Act => ({ t: 'leave', m: x })),
    { t: 'join', m, forget: false },
    { t: 'leave', m },
    { t: 'evict' },
  ];
}

// a sender joins and sends a misshapen marked seed, then everybody leaves and the room is offered for eviction
function evictRound(m: string): Act[] {
  return [
    { t: 'join', m, forget: false },
    { t: 'persist', n: Infinity },
    { t: 'drain' },
    {
      t: 'send',
      m,
      s: {
        fresh: true,
        pick: 0,
        stale: false,
        seed: true,
        rootShape: false,
        schemaWrong: false,
        policyOk: true,
        malformed: false,
        gateRefuses: false,
        foreign: false,
        schemaUp: 0,
        noVersion: false,
      },
    },
    ...MEMBERS.map((x): Act => ({ t: 'leave', m: x })),
    { t: 'evict' },
  ];
}

// a sender stamps the generation it learned from its last welcome, or an older one it learned before. An
// ordinary envelope carries no schema version unless it is a stale migration envelope, one below the version
// it learned; a seed carries one below, equal, or one to three above, or none
function envelope(w: World, m: string, s: SendSpec): Env | null {
  const c = w.client(m);
  const known = c.known;
  if (!known) return null;
  if (!s.fresh && s.ago !== undefined) {
    const v = c.nextV - s.ago;
    const base = c.sent.find((e) => e.o === m && e.v === v);
    return base ? { ...base, inst: known.inst } : null;
  }
  const others = [...w.clients.values()].flatMap((x) =>
    x === c ? [] : x.sent,
  );
  if (s.foreign && others.length) {
    const base = others[Math.floor(s.pick * others.length)];
    return { ...base, inst: s.stale ? base.inst : known.inst };
  }
  if (!s.fresh && c.sent.length) {
    const base = c.sent[Math.floor(s.pick * c.sent.length)];
    return { ...base, inst: s.stale ? base.inst : known.inst };
  }
  const olds = c.insts.filter((i) => i !== known.inst);
  return {
    o: m,
    v: ++c.nextV,
    inst:
      s.stale && olds.length
        ? olds[Math.floor(s.pick * olds.length)]
        : known.inst,
    schema: !s.seed
      ? s.schemaWrong
        ? known.schema - 1
        : undefined
      : s.noVersion
        ? undefined
        : known.schema + (s.schemaWrong ? -1 : s.schemaUp),
    seed: s.seed,
    rootShape: s.rootShape,
    policyOk: s.policyOk,
    malformed: s.malformed,
  };
}

function exec(w: World, a: Act): Promise<void> | void {
  switch (a.t) {
    case 'join':
      return w.join(a.m, a.forget);
    case 'leave':
      return w.leave(a.m);
    case 'mint':
      return w.mint(a.m);
    case 'send': {
      const env = envelope(w, a.m, a.s);
      if (env) w.send(a.m, env, a.s.gateRefuses);
      return;
    }
    case 'persist':
      return w.persist(a.n);
    case 'release':
      return w.release();
    case 'drain':
      return w.drain();
    case 'cut':
      return w.cut(a.policy, a.migrate);
    case 'crash':
      return w.crash();
    case 'evict':
      w.evict();
      return;
    case 'hydrate':
      w.hydrate(a.gen, a.stripEmpty, a.bad);
      return;
    case 'knock':
      return w.knock(a.m, a.r);
  }
}

// rejected hellos, drawn by a PRNG of their own so the model's schedule stays as it is:
// before an eviction step and after a crash or a hydrate (a room nobody is in) one time in two, and now and
// then anywhere
function knocked(acts: readonly Act[], rng: () => number): Act[] {
  const knock = (): Act => ({
    t: 'knock',
    m: MEMBERS[Math.floor(rng() * MEMBERS.length)],
    r: rng(),
  });
  const out: Act[] = [];
  for (const a of acts) {
    if (a.t === 'evict' && rng() < 0.5) out.push(knock());
    out.push(a);
    if ((a.t === 'crash' || a.t === 'hydrate') && rng() < 0.5)
      out.push(knock());
    else if (rng() < 0.03) out.push(knock());
  }
  return out;
}

type RunOpts = {
  steps?: number;
  crashes?: boolean;
  crashAt?: number;
  race?: boolean;
};
async function run(cfg: Cfg, seed: number, o: RunOpts = {}): Promise<World> {
  const drawn = schedule(rngOf(seed), o.steps ?? 80, o.crashes ?? true, o.race);
  if (o.crashAt !== undefined) drawn.splice(o.crashAt, 0, { t: 'crash' });
  const acts = knocked(drawn, rngOf(seed ^ 0x6b6e6f63));
  const w = new World(cfg);
  for (const a of acts) {
    const step = exec(w, a);
    if (step) await step;
  }
  w.finish();
  return w;
}

type Sweep = {
  laws: string[];
  examples: string[];
  reached: Set<string>;
  skipped: Map<string, number>;
};
async function collect(worlds: AsyncIterable<World>): Promise<Sweep> {
  const laws = new Map<string, string>();
  const reached = new Set<string>();
  const skipped = new Map<string, number>();
  for await (const w of worlds) {
    for (const [law, why] of w.broken) if (!laws.has(law)) laws.set(law, why);
    w.reached.forEach((x) => reached.add(x));
    for (const [k, n] of w.skipped) skipped.set(k, (skipped.get(k) ?? 0) + n);
  }
  const sorted = [...laws.keys()].sort();
  return {
    laws: sorted,
    examples: sorted.map((l) => `${l}: ${laws.get(l)}`),
    reached,
    skipped,
  };
}

// every tenth schedule opens with the race round
const raced = (s: number) => s % 10 === 0;

async function* randomRuns(cfg: Cfg, seeds: number) {
  for (let s = 1; s <= seeds; s++)
    yield await run(cfg, s * 7919, { race: raced(s) });
}

// every schedule again with one crash inserted before each of its steps, the final releases included
async function* crashRuns(cfg: Cfg, seeds: number, steps = 30) {
  for (let s = 1; s <= seeds; s++)
    for (
      let k = 0, n = schedule(rngOf(s * 104729), steps, false, raced(s)).length;
      k <= n;
      k++
    )
      yield await run(cfg, s * 104729, {
        steps,
        crashes: false,
        crashAt: k,
        race: raced(s),
      });
}

const SEEDS = 1500;
const CRASH_SEEDS = 100;
const sweeps = new Map<string, Promise<Sweep>>();
const sweep = (cfg: Cfg): Promise<Sweep> => {
  const key = JSON.stringify(cfg);
  let s = sweeps.get(key);
  if (!s) {
    s = collect(
      (async function* () {
        yield* randomRuns(cfg, SEEDS);
        yield* crashRuns(cfg, CRASH_SEEDS);
      })(),
    );
    sweeps.set(key, s);
  }
  return s;
};

const REACHED = [
  'atOnce:generation',
  'atOnce:order',
  'queued:schema',
  'queued:schema:raiseNotDurable',
  'hello:noInstance',
  'hello:otherInstance:seqAtOrBelow',
  'crashWithReleasable',
  'duplicateSeed',
  'eligibleDropped',
  'eligibleKept',
  'evictBlockedBy:ejected',
  'evictBlockedBy:members',
  'evictBlockedBy:hydrated',
  'evictBlockedBy:refusalsOnly',
  'evictBlockedBy:seedShapeOnly',
  'evictBlockedBy:written',
  'malformedMisshapenSeed',
  'policySeedEjected',
  'evicted',
  'fenceInRoom',
  'kept:admissions',
  'kept:maxima',
  'kept:maxima:twoOrigins',
  'kept:refusal:citation',
  'kept:refusal:seeded',
  'forgottenAfterCut',
  'otherOriginEjected',
  'hydrate:gen+empty',
  'hydrate:gen+noEmpty',
  'hydrate:noGen+empty',
  'hydrate:noGen+noEmpty',
  'hydrate:undurableRows',
  'hydratedEmpty',
  'legacy:admissions',
  'legacy:maxima',
  'legacy:receipts',
  'legacy:refusals',
  'legacyRemintAfterCrash',
  'longReplayRun',
  'migrated',
  'pair:generation+schema',
  'pair:order+seeded',
  'pair:policy+gate',
  'pair:remembered+order',
  'pair:schema+duplicate',
  'pair:seeded+policy',
  'refusedSeedResent',
  'refusedWhileEmpty',
  'rememberedWithoutGate',
  'seedAdmitted',
  'seededAnswered',
  'seededLostInCrash',
  'welcome:delta',
  'welcome:snapshot',
  'welcome:up-to-date',
  ...INVALID.map(([name]) => `hydrate:invalid:${name}`),
  'hydrate:partialGen',
  'drop:beforeRestoreDurable',
  'drop:beforeRestoreDurable:generation',
  'seedAbove:byTwoOrMore',
  'unmarkedBelow',
  'seedVersionless:admitted',
  'seedVersionless:admittedAboveZero',
  'seedVersionless:seeded',
  'join:dropWaiting',
  'restore:helloOldSeq',
  'seedAbove:admitted',
  'seedAbove:afterCut',
  'seedAbove:seeded',
  'seedBelow:empty',
  'seedBelow:notEmpty',
  'seedRaise:afterBoot',
  'admitted:afterCut',
  'admitted:afterRestore',
  'stamp:afterCut',
  'stamp:afterRestore',
];

// shapes that cannot happen: an order drop before a restore record is durable (no member holds the new
// instance before a welcome), eviction kept off by emptiness or schema alone (an admission, a raise and a
// migration each write a record, so storage knows the room), an unmarked envelope at or above the room's
// version (a migration in the code, outside this model). A change that makes one reachable turns the reach
// test red
const NEVER = [
  'drop:beforeRestoreDurable:order',
  'evictBlockedBy:notEmpty',
  'evictBlockedBy:schema',
  'unmarkedAboveRoom',
  'unmarkedAtRoom',
];
// ---- end of the PRNG, the schedule generator, the sweeps, the reach lists ----

// ---- from the model: envelope helpers of the pinned schedules ----
// a fresh envelope stamped with the generation the sender learned from its last welcome; an ordinary one
// carries no schema version, a seed carries the version of that welcome
const env = (w: World, m: string, extra: Partial<Env> = {}): Env => {
  const c = w.client(m);
  const known = c.known as Welcome;
  return {
    o: m,
    v: ++c.nextV,
    inst: known.inst,
    seed: false,
    rootShape: true,
    policyOk: true,
    malformed: false,
    ...extra,
  };
};
const seedOf = (w: World, m: string, extra: Partial<Env> = {}): Env =>
  env(w, m, {
    seed: true,
    schema: (w.client(m).known as Welcome).schema,
    ...extra,
  });
const again = (w: World, m: string, e: Env): Env => ({
  ...e,
  inst: (w.client(m).known as Welcome).inst,
});
const lastWelcome = (w: World, m: string): Welcome =>
  w.welcomes(m).at(-1) as Welcome;
const clean = (w: World): string[] => {
  w.finish();
  return [...w.broken.keys()].sort();
};
// ---- end of envelope helpers ----

// ---- the smoke test of the world ----
describe('IMPL relay room creation: the world', () => {
  it('IMPL relay: smoke: a join, a seed, a write, a persist and a release meet every property', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', seedOf(w, 'a'));
    w.send('a', env(w, 'a'));
    expect(w.told('a')).toEqual([]);
    w.persist(1);
    await w.release();
    expect(w.told('a')).toEqual(['admitted']);
    await w.settle();
    expect(w.told('a')).toEqual(['admitted', 'admitted']);
    expect(w.rig.groups.map(kindsOf)).toEqual(['admit', 'admit']);
    expect(clean(w)).toEqual([]);
  });
});
// ---- end of the smoke test ----

const LONG = 1_800_000;

// ---- from the model: properties over random schedules ----
// shapes the generator reaches in the model that the real relay cannot be brought to, by the NON-COVERAGE
// item that removes them
const MIGRATION = 'a migration cut that raises the version and admits nothing';
// what the knocks and the handed-back journal reach (no seqRepeat shape is listed: one
// reached turns the test red)
const KNOCKED = [
  'knock:proto',
  'knock:rid',
  'knock:policy',
  'knock:schema',
  'knock:ejected',
  'knock:noRoom',
  'knock:keptKnown',
  'delta:handedJournal',
];
const LOST: readonly (readonly [string, string])[] = [
  ['migrated', MIGRATION],
  [
    'evictBlockedBy:hydrated',
    'a room whose creation alone the host would hold: its creation hands the host nothing, so every hydrate here restores a room the host holds a row of',
  ],
  [
    'seedVersionless:admittedAboveZero',
    `${MIGRATION}: an empty room above version 0`,
  ],
  [
    'pair:schema+duplicate',
    `${MIGRATION}: an admitted versioned envelope below a later room version`,
  ],
  ['seedAbove:afterCut', 'a discard cut of an empty room ends emptiness'],
];

describe('IMPL relay room creation: properties over random schedules', () => {
  it(
    'IMPL relay: every property holds on the model',
    async () => {
      expect((await sweep({})).examples).toEqual([]);
    },
    LONG,
  );

  it(
    'IMPL relay: the generator reaches every listed shape and none of the impossible ones',
    async () => {
      const { reached } = await sweep({});
      const lost = new Set(LOST.map(([shape]) => shape));
      expect(NEVER.filter((x) => reached.has(x))).toEqual([]);
      expect([...reached].sort()).toEqual(
        [...REACHED, ...KNOCKED].filter((x) => !lost.has(x)).sort(),
      );
    },
    LONG,
  );
});
// ---- end of properties over random schedules ----

// ---- from the model: the pinned schedules, re-pointed ----
// Each test is one of the model's pinned schedules whose subject is behavior, titled as in the model. A
// schedule changed to fit the real relay says how in its first lines (a broken variant is a row of the mutant table
// instead of a pinned test).

const cutRowsOf = (w: World): CutRow[] =>
  w.rig.groups.flatMap((g) => (g.row?.kind === 'cut' ? [g.row] : []));
const besideOf = (w: World, row: CutRow) =>
  fourOf(w.rig.groups.find((g) => g.row === row)?.cp.generation);
/** An empty room at version 1 as a host holds it: a whole genesis record and no register. */
const emptyAtOne = (): RoomSnapshot => ({
  seq: 0,
  registers: [],
  schemaVersion: 1,
  empty: true,
  generation: {
    instance: 'g1',
    lineage: 'L1',
    index: 0,
    replayBase: 0,
    seq: 0,
    reason: 'genesis',
    policy: 'discard',
    extent: {},
    preCutMax: {},
    firstStamps: {},
    receipts: {},
    floor: 0,
    passing: {},
  },
});

describe('IMPL relay room creation: pinned schedules for emptiness and the seed', () => {
  const firstRefused = async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', env(w, 'a'), true);
    w.join('b');
    await w.settle();
    const welcome = lastWelcome(w, 'b');
    w.send('b', seedOf(w, 'b'));
    await w.settle();
    return { w, welcome };
  };

  it('IMPL relay: a room whose first envelope was refused is at sequence 1 and still empty, and admits a seed', async () => {
    const { w, welcome } = await firstRefused();
    expect(w.told('a')).toEqual(['citation']);
    expect([welcome.seq, welcome.empty]).toEqual([1, true]);
    expect(w.told('b')).toEqual(['admitted']);
    expect(clean(w)).toEqual([]);
  });

  it('IMPL relay: two seeds in one tick, the winner lost before it was durable: nobody heard it lost, the other seed wins on resend', async () => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    const sa = seedOf(w, 'a');
    const sb = seedOf(w, 'b');
    w.send('a', sa);
    w.send('b', sb);
    await w.release();
    const before = { a: w.told('a'), b: w.told('b') };
    w.crash();
    w.join('b');
    w.join('a');
    await w.settle();
    const empty = [lastWelcome(w, 'a').empty, lastWelcome(w, 'b').empty];
    w.send('b', again(w, 'b', sb));
    w.send('a', again(w, 'a', sa));
    await w.settle();
    expect(before).toEqual({ a: [], b: [] });
    expect(empty).toEqual([true, true]);
    expect(w.told('a')).toEqual(['seeded']);
    expect(w.told('b')).toEqual(['admitted']);
    expect(clean(w)).toEqual([]);
  });

  it("IMPL relay: a crashed boot's seed in flight when a peer creates the room hears 'seeded' only once the admission and its own refusal row are durable, and stays a member", async () => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    const sb = seedOf(w, 'b');
    const sa = seedOf(w, 'a');
    w.send('b', sb);
    w.send('a', sa);
    const atOnce = w.told('a');
    w.persist(1);
    await w.release();
    await w.release();
    const afterAdmission = { a: w.told('a'), b: w.told('b') };
    w.persist(1);
    await w.drain();
    const afterOwnRow = w.told('a');
    w.send('a', again(w, 'a', sa));
    w.send('b', again(w, 'b', sb));
    await w.settle();
    expect(atOnce).toEqual([]);
    expect(afterAdmission).toEqual({ a: [], b: ['admitted'] });
    expect(afterOwnRow).toEqual(['seeded']);
    expect(w.told('a')).toEqual(['seeded', 'seeded']);
    expect(w.told('b')).toEqual(['admitted', 'duplicate']);
    expect(clean(w)).toEqual([]);
  });

  // the relay evicts at the leave itself; read as the host sees it
  it('IMPL relay: an empty room evicted on disconnect while a seed is pending: the next join is a new lineage and the old seed is fenced', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    const old = lastWelcome(w, 'a');
    w.leave('a');
    expect(w.rig.evicted()).toBe(true);
    w.join('a');
    await w.settle();
    const next = lastWelcome(w, 'a');
    expect(next.lineage).not.toBe(old.lineage);
    expect(next.inst).not.toBe(old.inst);
    expect(next.empty).toBe(true);
    w.send('a', seedOf(w, 'a', { inst: old.inst }));
    w.send('a', seedOf(w, 'a'));
    await w.settle();
    expect(w.told('a')).toEqual(['generation', 'admitted']);
    expect(clean(w)).toEqual([]);
  });

  // the crash loses the whole room (nothing of it was durable), so no room is left to evict and the
  // next join creates an empty one
  it('IMPL relay: a room whose seed is admitted but not durable is not evicted; after a crash loses it, the room is empty and is', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    const first = lastWelcome(w, 'a');
    w.send('a', seedOf(w, 'a'));
    w.leave('a');
    expect(w.rig.evicted()).toBe(false);
    expect(w.evict()).toBe(false);
    w.crash();
    expect([w.rig.evicted(), w.rig.groups.length]).toEqual([true, 0]);
    w.join('a');
    await w.settle();
    expect(lastWelcome(w, 'a').lineage).not.toBe(first.lineage);
    expect(lastWelcome(w, 'a').empty).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  // a refusal is made durable first: a room nothing of which is durable does not survive a crash
  it('IMPL relay: a lost seed in a room that survived: same lineage and instance, empty again, the same seed is admitted on resend', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', env(w, 'a'), true);
    await w.settle();
    const before = lastWelcome(w, 'a');
    const s = seedOf(w, 'a');
    w.send('a', s);
    w.crash();
    w.join('a');
    await w.settle();
    const after = lastWelcome(w, 'a');
    expect([after.lineage, after.inst, after.empty]).toEqual([
      before.lineage,
      before.inst,
      true,
    ]);
    expect(w.told('a')).toEqual(['citation']);
    w.send('a', again(w, 'a', s));
    await w.settle();
    expect(w.told('a')).toEqual(['citation', 'admitted']);
    expect(clean(w)).toEqual([]);
  });

  // the lost creation's instance was announced on the first welcome, which the relay sends at once
  it('IMPL relay: a lost seed in a room recreated after its creation was lost: a new lineage, and the old seed is fenced', async () => {
    const w = new World();
    w.join('a');
    const lost = lastWelcome(w, 'a').inst;
    w.crash();
    w.join('a');
    await w.settle();
    expect(lastWelcome(w, 'a').inst).not.toBe(lost);
    w.send('a', seedOf(w, 'a', { inst: lost }));
    w.send('a', seedOf(w, 'a'));
    await w.settle();
    expect(w.told('a')).toEqual(['generation', 'admitted']);
    expect(clean(w)).toEqual([]);
  });

  it('IMPL relay: a misshapen marked envelope fails validation with reason seed-shape and ejects its sender, even when stamped with another generation', async () => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    w.send('a', seedOf(w, 'a', { rootShape: false, inst: 'elsewhere' }));
    w.join('b');
    await w.settle();
    expect(w.told('a')).toEqual(['seed-shape']);
    expect(lastWelcome(w, 'b').empty).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  it("IMPL relay: a marked seed into a non-empty room that the room policy would reject hears 'seeded' and its sender stays", async () => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    w.send('a', seedOf(w, 'a'));
    w.send('b', seedOf(w, 'b', { policyOk: false }));
    await w.settle();
    expect(w.told('b')).toEqual(['seeded']);
    expect(clean(w)).toEqual([]);
  });

  it('IMPL relay: a seed and a write admitted before a cut and resent into the next generation hear duplicate', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    const s = seedOf(w, 'a');
    const e = env(w, 'a');
    w.send('a', s);
    w.send('a', e);
    w.cut('replay');
    await w.settle();
    w.send('a', again(w, 'a', s));
    w.send('a', again(w, 'a', e));
    await w.settle();
    expect(w.told('a')).toEqual([
      'admitted',
      'admitted',
      'duplicate',
      'duplicate',
    ]);
    expect(clean(w)).toEqual([]);
  });
});

describe('IMPL relay room creation: pinned schedules for refusals, drops and eviction', () => {
  it('IMPL relay: an empty room that ejected a sender of a misshapen seed is not evicted', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', seedOf(w, 'a', { rootShape: false }));
    w.join('b');
    await w.settle();
    const empty = lastWelcome(w, 'b').empty;
    w.leave('b');
    expect(w.told('a')).toEqual(['seed-shape']);
    expect([empty, w.rig.evicted(), w.evict()]).toEqual([true, false, false]);
    expect(clean(w)).toEqual([]);
  });

  it('IMPL relay: an envelope that is both malformed and a misshapen seed is ejected as malformed', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', seedOf(w, 'a', { rootShape: false, malformed: true }));
    expect(w.told('a')).toEqual(['malformed']);
    expect(clean(w)).toEqual([]);
  });

  it('IMPL relay: a well-formed marked seed that the room policy forbids in an empty room ejects its sender', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', seedOf(w, 'a', { policyOk: false }));
    await w.settle();
    expect(w.told('a')).toEqual(['policy']);
    expect(clean(w)).toEqual([]);
  });

  // b's write is admitted first: a replay cut needs a rooted room
  it('IMPL relay: a gate refusal is answered again to a resend within its generation without a new row, and is forgotten after a cut', async () => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    w.send('b', env(w, 'b'));
    const e = env(w, 'a');
    w.send('a', e, true);
    await w.settle();
    const rows = w.rig.groups.length;
    w.send('a', again(w, 'a', e));
    await w.settle();
    const rowsAfterResend = w.rig.groups.length - rows;
    w.cut('replay');
    await w.settle();
    w.send('a', again(w, 'a', e));
    w.send('b', seedOf(w, 'b'));
    await w.settle();
    expect(w.told('a')).toEqual(['citation', 'citation', 'admitted']);
    expect(rowsAfterResend).toBe(0);
    expect(clean(w)).toEqual([]);
  });

  it('IMPL relay: a refused seed resent after a cut is judged again and gets a fresh refusal row', async () => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    w.send('a', seedOf(w, 'a'));
    const s = seedOf(w, 'b');
    w.send('b', s);
    w.cut('replay');
    await w.settle();
    w.send('b', again(w, 'b', s));
    await w.settle();
    expect(w.told('b')).toEqual(['seeded', 'seeded']);
    const refusals = w.rig.groups.flatMap((g) =>
      g.row?.kind === 'refuse' ? [g.row.seq] : [],
    );
    expect(refusals).toEqual([2, 4]);
    expect(clean(w)).toEqual([]);
  });

  // the creation hands the host no group, so the host holds the two admissions only. The admission
  // is persisted and not yet released, so the schema drop is seen to queue behind its echo (with nothing
  // queued, the queue lets it go at once)
  it('IMPL relay: order and generation drops are answered at once, a schema drop leaves through the queue; none writes a row or moves the sequence', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    const low = env(w, 'a');
    w.send('a', env(w, 'a'));
    w.persist();
    const rows = w.rig.groups.length;
    const step = (f: () => void) => {
      const n = w.told('a').length;
      f();
      return w.told('a').slice(n);
    };
    const heard = [
      step(() => w.send('a', again(w, 'a', low))),
      step(() => w.send('a', env(w, 'a', { schema: -1 }))),
      step(() => w.send('a', env(w, 'a', { inst: 'gone' }))),
    ];
    const newRows = w.rig.groups.length - rows;
    const told = w.told('a').length;
    await w.release();
    heard.push(w.told('a').slice(told));
    w.send('a', env(w, 'a'));
    w.join('b');
    await w.settle();
    expect(heard).toEqual([
      ['order'],
      [],
      ['generation'],
      ['admitted', 'schema'],
    ]);
    expect(newRows).toBe(0);
    expect(lastWelcome(w, 'b').seq).toBe(2);
    expect(w.rig.groups.map((g) => g.env?.seq)).toEqual([1, 2]);
    expect(clean(w)).toEqual([]);
  });

  // a write is admitted first: a replay cut needs a rooted room
  it('IMPL relay: a schema drop is not remembered: resent with the old instance after a cut it is judged again and fenced at once', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', env(w, 'a'));
    const stale = env(w, 'a', { schema: -1 });
    w.send('a', stale);
    await w.settle();
    const old = lastWelcome(w, 'a');
    w.cut('replay');
    await w.settle();
    w.send('a', { ...stale, inst: old.inst });
    expect(w.told('a')).toEqual(['admitted', 'schema', 'generation']);
    await w.settle();
    expect(clean(w)).toEqual([]);
  });

  const evictAfter = async (setup: (w: World) => void) => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    setup(w);
    await w.settle();
    w.leave('a');
    w.leave('b');
    return { w, evicted: w.evict() };
  };
  const refusedFirst = (w: World) => w.send('a', env(w, 'a'), true);

  it('IMPL relay: an empty room holding a refusal row is not evicted when its last member leaves; the next hello gets the same lineage at sequence 1, still empty', async () => {
    const { w, evicted } = await evictAfter(refusedFirst);
    const before = lastWelcome(w, 'a');
    expect(evicted).toBe(false);
    w.join('a');
    await w.settle();
    const next = lastWelcome(w, 'a');
    expect([next.lineage, next.inst, next.seq, next.empty]).toEqual([
      before.lineage,
      before.inst,
      1,
      true,
    ]);
    expect(clean(w)).toEqual([]);
  });

  // the host holds no checkpoint of a room with nothing past its creation, so the hydrated
  // room is a hand-built checkpoint of an empty room at version 0; a protocol-5 hello is the review's PR3c
  it('IMPL relay: an empty room hydrated from a checkpoint that holds nothing but its creation is not evicted; the next hello gets the same lineage, still empty', async () => {
    const w = new World();
    w.bootFrom({ ...emptyAtOne(), schemaVersion: 0 });
    w.join('a');
    await w.settle();
    const before = lastWelcome(w, 'a');
    w.leave('a');
    w.knock('b', 0);
    const evicted = w.evict();
    w.join('a');
    await w.settle();
    const next = lastWelcome(w, 'a');
    expect(evicted).toBe(false);
    expect([next.lineage, next.inst, next.seq, next.empty]).toEqual([
      before.lineage,
      before.inst,
      0,
      true,
    ]);
    expect(next.lineage).toBe('L1');
    expect(clean(w)).toEqual([]);
  });

  // the room above version 0 is a hand-built checkpoint: no cut here raises a version
  it('IMPL relay: an empty room that ejected a member, or that migrated its schema, is not evicted; the ejection and the members each have their own mutant', async () => {
    const ejected = await evictAfter((x) =>
      x.send('a', env(x, 'a', { malformed: true })),
    );
    expect([ejected.evicted, clean(ejected.w)]).toEqual([false, []]);
    const w = new World();
    w.bootFrom(emptyAtOne());
    w.join('a');
    w.join('b');
    await w.settle();
    w.leave('a');
    w.leave('b');
    expect([lastWelcome(w, 'a').schema, w.evict()]).toEqual([1, false]);
    expect(clean(w)).toEqual([]);
  });

  // the room at version 1 is a hand-built checkpoint in place of the migration cut, so its index is 0
  it('IMPL relay: a migration cut leaves an empty room empty, raises the schema on the welcome, drops a stale migration envelope stamped with the old version through the queue and admits an ordinary write, which carries no version', async () => {
    const w = new World();
    w.bootFrom(emptyAtOne());
    w.join('a');
    await w.settle();
    const welcome = lastWelcome(w, 'a');
    expect([welcome.schema, welcome.empty, welcome.index]).toEqual([
      1,
      true,
      0,
    ]);
    w.send('a', env(w, 'a', { schema: 0 }));
    await w.release();
    expect(w.told('a')).toEqual(['schema']);
    w.send('a', env(w, 'a'));
    await w.settle();
    expect(w.told('a')).toEqual(['schema', 'admitted']);
    expect(clean(w)).toEqual([]);
  });
});

describe('IMPL relay room creation: pinned schedule for an envelope under another origin', () => {
  it("IMPL relay: an envelope sent under another member's origin ejects its sender and writes nothing; the origin's own send of it is admitted", async () => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    const written = w.rig.groups.length;
    const theirs = env(w, 'b');
    w.send('a', theirs);
    await w.settle();
    expect([w.told('a'), w.welcomes('a').length]).toEqual([
      ['origin-mismatch'],
      1,
    ]);
    expect([w.told('b'), w.rig.groups.length - written]).toEqual([[], 0]);
    w.send('b', theirs);
    await w.settle();
    expect([w.told('b'), w.welcomes('b').length]).toEqual([['admitted'], 1]);
    expect(w.rig.groups.slice(written).map(kindsOf)).toEqual(['admit']);
    expect(clean(w)).toEqual([]);
  });
});

describe('IMPL relay room creation: pinned schedules for generations', () => {
  // b's write is admitted first: a discard cut of an empty room would end its emptiness
  it('IMPL relay: offline across a discard cut and then a replay cut: a write from before the discard is dropped, one from after it continues', async () => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    w.send('b', env(w, 'b'));
    await w.settle();
    w.mint('a');
    w.leave('a');
    w.cut('discard');
    await w.settle();
    w.mint('b');
    w.cut('replay');
    await w.settle();
    w.join('a');
    await w.settle();
    const [atZero] = w.client('a').tokens;
    const [atOne] = w.client('b').tokens;
    const a = lastWelcome(w, 'a');
    const b = lastWelcome(w, 'b');
    expect([a.index, a.replayBase, b.index, b.replayBase]).toEqual([
      2, 1, 2, 1,
    ]);
    expect([atZero.f.index, atOne.f.index]).toEqual([0, 1]);
    expect(ruleKeeps(atZero.f, a)).toBe(false);
    expect(ruleKeeps(atOne.f, b)).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  // b's write is admitted first: a replay cut needs a rooted room
  it('IMPL relay: a hundred and twenty durable replay cuts while the sender is down, then a restart: replayBase stays 0 and the write continues', async () => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    w.send('b', env(w, 'b'));
    await w.settle();
    w.mint('a');
    w.leave('a');
    for (let i = 0; i < 120; i++) {
      w.cut('replay');
      await w.settle();
    }
    w.crash();
    w.join('a');
    await w.settle();
    const welcome = lastWelcome(w, 'a');
    const token = w.client('a').tokens[0];
    expect([welcome.index, welcome.replayBase]).toEqual([120, 0]);
    expect(welcome.lineage).toBe(token.f.lineage);
    expect(ruleKeeps(token.f, welcome)).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  // a write is admitted first (a replay cut needs a rooted room), so every sequence number is one higher
  const cuts = async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', env(w, 'a'));
    w.cut('replay');
    w.cut('discard');
    w.cut('replay');
    await w.settle();
    return w;
  };

  it('IMPL relay: every cut writes a cut record and a generation record that carry the same four fields', async () => {
    const w = await cuts();
    const pairs = cutRowsOf(w);
    expect(
      w.rig.groups.filter((g) => g.row?.kind === 'cut').map(kindsOf),
    ).toEqual(['cut+gen', 'cut+gen', 'cut+gen']);
    for (const row of pairs)
      expect(fourOf(row.record)).toEqual(besideOf(w, row));
    expect(pairs.map((r) => [r.record.index, r.record.replayBase])).toEqual([
      [1, 0],
      [2, 2],
      [3, 2],
    ]);
    expect(
      pairs.map((r) => [
        r.record.policy,
        w.rig.groups.find((g) => g.row === r)?.cp.schemaVersion,
        r.seq,
      ]),
    ).toEqual([
      ['replay', 0, 2],
      ['discard', 0, 3],
      ['replay', 0, 4],
    ]);
    expect(clean(w)).toEqual([]);
  });

  // without the migration (NON-COVERAGE): a discard cut after an admitted write, at version 0
  it('IMPL relay: a migrating discard cut stores a cut record with its own index as replayBase, its policy, schema and sequence, and it stays so once durable', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', env(w, 'a'));
    w.cut('discard');
    await w.settle();
    w.persist();
    const [cut] = cutRowsOf(w);
    expect([
      cut.record.index,
      cut.record.replayBase,
      cut.record.policy,
      w.rig.groups[1].cp.schemaVersion,
      cut.seq,
    ]).toEqual([1, 1, 'discard', 0, 2]);
    expect(fourOf(cut.record)).toEqual(besideOf(w, cut));
    expect(clean(w)).toEqual([]);
  });

  // the room holds an admitted write (cuts need it), so it restores as not empty; a room restored empty is
  // the refusals-only pin of the checkpoint schedules
  it('IMPL relay: a fresh relay hydrated from the checkpoint restores the stored generation fields and emptiness without deriving them', async () => {
    const w = await cuts();
    const before = lastWelcome(w, 'a');
    const stored = w.hydrate(false, false) as Checkpoint;
    w.join('a');
    await w.settle();
    const after = lastWelcome(w, 'a');
    expect(stored.gen).toEqual(fieldsOf(before));
    expect(stored.empty).toBe(false);
    expect(fieldsOf(after)).toEqual(fieldsOf(before));
    expect([after.variant, after.empty]).toEqual(['up-to-date', false]);
    expect(clean(w)).toEqual([]);
  });

  // b's write is admitted first, so every welcome says not empty
  it('IMPL relay: every welcome variant carries the generation fields and emptiness', async () => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    w.send('b', env(w, 'b'));
    await w.settle();
    w.cut('discard');
    w.cut('replay');
    await w.settle();
    w.leave('a');
    w.join('a');
    await w.settle();
    w.leave('a');
    w.send('b', env(w, 'b'));
    await w.settle();
    w.join('a');
    w.join('c');
    await w.settle();
    const seen = [
      w.welcomes('a').at(-2),
      w.welcomes('a').at(-1),
      lastWelcome(w, 'c'),
    ].map((x) => {
      const welcome = x as Welcome;
      return [
        welcome.variant,
        welcome.index,
        welcome.replayBase,
        welcome.empty,
      ];
    });
    expect(seen).toEqual([
      ['up-to-date', 2, 1, false],
      ['delta', 2, 1, false],
      ['snapshot', 2, 1, false],
    ]);
    expect(clean(w)).toEqual([]);
  });
});

describe('IMPL relay room creation: pinned schedules for checkpoints', () => {
  const refusalsOnly = async (stripEmpty: boolean) => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', env(w, 'a'), true);
    await w.settle();
    const stored = w.hydrate(false, stripEmpty) as Checkpoint;
    w.join('b');
    await w.settle();
    const empty = lastWelcome(w, 'b').empty;
    w.send('b', seedOf(w, 'b'));
    await w.settle();
    return { w, stored, empty };
  };

  it('IMPL relay: a room that only refused stores empty in its checkpoint, hydrates empty and admits a seed', async () => {
    const { w, stored, empty } = await refusalsOnly(false);
    expect([stored.seq, stored.empty, empty]).toEqual([1, true, true]);
    expect(w.told('b')).toEqual(['admitted']);
    expect(clean(w)).toEqual([]);
  });

  it('IMPL relay: a checkpoint without the empty field hydrates as not empty, whatever it holds, and refuses a seed', async () => {
    const { w, stored, empty } = await refusalsOnly(true);
    expect(stored.empty).toBeUndefined();
    expect(empty).toBe(false);
    expect(w.told('b')).toEqual(['seeded']);
    expect(clean(w)).toEqual([]);
  });

  // a refusal makes the first checkpoint durable, and a join hands the restore row (the model's persist alone
  // cannot: the relay hands that row at the room's first answer)
  it('IMPL relay: a not-empty flag restored from a checkpoint without fields is stored again as written, though the room holds no admission evidence', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', env(w, 'a'), true);
    await w.settle();
    w.hydrate(true, true);
    w.join('b');
    await w.settle();
    const stored = w.hydrate(false, false) as Checkpoint;
    w.join('b');
    await w.settle();
    const welcome = lastWelcome(w, 'b');
    w.send('b', seedOf(w, 'b'));
    await w.settle();
    expect([
      stored.empty,
      stored.admitted.length,
      stored.receipts.length,
    ]).toEqual([false, 0, 0]);
    expect(welcome.empty).toBe(false);
    expect(w.told('b')).toEqual(['seeded']);
    expect(clean(w)).toEqual([]);
  });

  it('IMPL relay: a checkpoint without the generation fields hydrates a new lineage with a fresh instance, index 0, replayBase 0, no refusals and no receipts, and its old instance is fenced; the version its registers hold is refused order and the refused one above it is admitted', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    const first = lastWelcome(w, 'a');
    const admitted = env(w, 'a');
    const refused = env(w, 'a');
    w.send('a', admitted);
    w.cut('replay');
    await w.settle();
    w.send('a', again(w, 'a', refused), true);
    await w.settle();
    w.mint('a');
    const old = lastWelcome(w, 'a');
    const stored = w.hydrate(true, false) as Checkpoint;
    w.persist();
    w.join('a');
    await w.settle();
    const next = lastWelcome(w, 'a');
    w.send('a', { ...admitted, inst: old.inst });
    w.send('a', again(w, 'a', admitted));
    w.send('a', again(w, 'a', refused));
    await w.settle();
    expect(stored.gen).toBeUndefined();
    expect(next.lineage).not.toBe(old.lineage);
    expect([first.inst, old.inst]).not.toContain(next.inst);
    expect([next.index, next.replayBase, next.empty]).toEqual([0, 0, false]);
    expect(ruleKeeps(w.client('a').tokens[0].f, next)).toBe(false);
    expect(w.told('a').slice(-3)).toEqual(['generation', 'order', 'admitted']);
    expect(clean(w)).toEqual([]);
  });

  // the relay hands the restore row at the first hello after the hydrate, so it is read after that join
  it('IMPL relay: a restore without fields writes one cut-kind restore record at the next sequence number; lost in a crash, the next boot mints another lineage and instance, and no welcome named the lost ones', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', env(w, 'a'));
    await w.settle();
    const stored = w.hydrate(true, false) as Checkpoint;
    w.join('a');
    await w.drain();
    const lost = w.rig.groups.map((g) => g.row);
    const heldBehind = w.welcomes('a').length;
    w.crash();
    w.join('a');
    await w.settle();
    const next = w.rig.groups.map((g) => g.row);
    expect(lost.length).toBe(1);
    const rec = (lost[0] as CutRow).record;
    expect([
      lost[0]?.kind,
      rec.reason,
      lost[0]?.seq,
      rec.index,
      rec.replayBase,
    ]).toEqual(['cut', 'restore', stored.seq + 1, 0, 0]);
    expect(heldBehind).toBe(1);
    const again = (next[0] as CutRow).record;
    expect([again.reason, next[0]?.seq]).toEqual(['restore', stored.seq + 1]);
    expect(again.lineage).not.toBe(rec.lineage);
    expect(again.instance).not.toBe(rec.instance);
    const seen = w.welcomes('a');
    expect(seen.length).toBe(2);
    expect(seen.map((x) => x.lineage)).not.toContain(rec.lineage);
    expect(seen.map((x) => x.inst)).not.toContain(rec.instance);
    expect([seen[1].lineage, seen[1].seq]).toEqual([
      again.lineage,
      stored.seq + 1,
    ]);
    expect(clean(w)).toEqual([]);
  });

  // straight on a relay (the model's pin builds its relay from a stored shape, outside a world); with nothing
  // queued ahead, the schema drop leaves at once through the empty queue
  it('IMPL relay: a stored shape that holds one version admitted, refused and below the highest delivers duplicate, and a wrong schema, released through the queue, before all three', async () => {
    const handed: string[] = [];
    const relay = createRelay({
      policy: POLICY,
      onCommit: () => void handed.push('commit'),
      onRow: () => void handed.push('row'),
    });
    expect(
      relay.hydrate(ROOM, {
        ...emptyAtOne(),
        seq: 2,
        registers: ROOT_SEED,
        empty: false,
        ranges: {
          a: [
            [1, 1],
            [3, 3],
          ],
        },
        refused: { 'a#1': 'citation' },
      }),
    ).toBe(true);
    const got: ServerMsg[] = [];
    const conn = relay.connect(
      { send: (m) => void got.push(m) },
      { writer: 'a' },
    );
    conn.receive({
      t: 'hello',
      room: ROOM,
      origin: 'a',
      proto: MESH_PROTO_VERSION,
      policyVersion: 0,
      rid: 1,
    });
    const e: Env = {
      o: 'a',
      v: 1,
      inst: 'g1',
      seed: false,
      rootShape: true,
      policyOk: true,
      malformed: false,
    };
    conn.receive({
      t: 'env',
      room: ROOM,
      env: realEnvelope({ ...e, schema: 0 }, 'a', false),
    });
    conn.receive({ t: 'env', room: ROOM, env: realEnvelope(e, 'a', false) });
    await new Promise<void>((resolve) => nextMacrotask(resolve));
    expect(got.flatMap((m) => (m.t === 'drop' ? [m.reason] : []))).toEqual([
      'schema',
      'duplicate',
    ]);
    expect(handed).toEqual([]);
  });
});

describe('IMPL relay room creation: what a hydrate keeps', () => {
  it('IMPL relay: a version below the highest admitted one is still an order drop after a hydrate in the same generation', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    const low = env(w, 'a');
    w.send('a', env(w, 'a'));
    await w.settle();
    w.hydrate(false, false);
    w.join('a');
    await w.settle();
    w.send('a', again(w, 'a', low));
    const heard = w.told('a').at(-1);
    await w.settle();
    expect(heard).toBe('order');
    expect(clean(w)).toEqual([]);
  });

  it("IMPL relay: a hydrate with the generation fields keeps every origin's maximum and every refusal with its own reason", async () => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    const lowA = env(w, 'a');
    const lowB = env(w, 'b');
    w.send('a', env(w, 'a'));
    w.send('b', env(w, 'b'));
    const refused = env(w, 'a');
    const seed = seedOf(w, 'b');
    w.send('a', refused, true);
    w.send('b', seed);
    await w.settle();
    w.hydrate(false, false);
    w.join('a');
    w.join('b');
    await w.settle();
    w.send('a', again(w, 'a', lowA));
    w.send('b', again(w, 'b', lowB));
    w.send('a', again(w, 'a', refused));
    w.send('b', again(w, 'b', seed));
    await w.settle();
    expect([w.told('a').slice(-2), w.told('b').slice(-2)]).toEqual([
      ['order', 'citation'],
      ['order', 'seeded'],
    ]);
    expect(clean(w)).toEqual([]);
  });

  it('IMPL relay: a checkpoint without the generation fields restores no maxima, admissions, receipts or refusals, only its registers: every version at or below the highest they hold is refused order under the new lineage, and the version refused before above it is admitted', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    const low = env(w, 'a');
    const early = env(w, 'a');
    w.send('a', early);
    w.cut('replay');
    await w.settle();
    const mid = env(w, 'a');
    const refused = env(w, 'a');
    w.send('a', again(w, 'a', mid));
    w.send('a', again(w, 'a', refused), true);
    await w.settle();
    w.hydrate(true, false);
    w.join('a');
    await w.settle();
    for (const e of [low, early, mid, refused]) w.send('a', again(w, 'a', e));
    await w.settle();
    expect(w.told('a').slice(0, 3)).toEqual([
      'admitted',
      'admitted',
      'citation',
    ]);
    expect(w.told('a').slice(-4)).toEqual([
      'order',
      'order',
      'order',
      'admitted',
    ]);
    expect(clean(w)).toEqual([]);
  });

  // a's one admission is replaced by a discard cut's document; b writes after it
  it("IMPL relay: a checkpoint without the generation fields: an origin its registers hold no trace of is new, so its version below the room's old maximum is admitted, and one they hold is refused order", async () => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    const refused = env(w, 'a');
    w.send('a', refused, true);
    w.send('a', env(w, 'a'));
    await w.settle();
    w.cut('discard');
    await w.settle();
    const held = env(w, 'b');
    w.send('b', held);
    await w.settle();
    w.hydrate(true, false);
    w.join('a');
    w.join('b');
    await w.settle();
    w.send('a', again(w, 'a', refused));
    w.send('b', again(w, 'b', held));
    await w.settle();
    expect([w.told('a').at(-1), w.told('b').at(-1)]).toEqual([
      'admitted',
      'order',
    ]);
    expect(clean(w)).toEqual([]);
  });
});

describe('IMPL relay room creation: the stamp an origin starts a generation from', () => {
  it('IMPL relay: a version refused before a replay or a discard cut, below one the room admitted, is refused order after it, never judged afresh; the next version is admitted', async () => {
    for (const policy of ['replay', 'discard'] as const) {
      const w = new World();
      w.join('a');
      await w.settle();
      const refused = env(w, 'a');
      w.send('a', refused, true);
      w.send('a', env(w, 'a'));
      await w.settle();
      w.cut(policy);
      await w.settle();
      w.send('a', again(w, 'a', refused));
      w.send('a', env(w, 'a'));
      await w.settle();
      expect([policy, w.told('a')]).toEqual([
        policy,
        ['citation', 'admitted', 'order', 'admitted'],
      ]);
      expect(clean(w)).toEqual([]);
    }
  });
});

describe('IMPL relay room creation: pinned schedules for the ordered schema step and the seed', () => {
  // the variant after a discard cut is not re-pointed: a discard cut of an empty room ends its emptiness
  it("IMPL relay: a marked seed above the room version creates the room in the generation that is there and raises the room to its version; a member's ordinary write after it carries no version and is admitted, and its next hello sees the same generation fields", async () => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    const before = lastWelcome(w, 'b');
    const written = w.rig.groups.length;
    w.send('a', seedOf(w, 'a', { schema: before.schema + 1 }));
    await w.settle();
    w.send('b', env(w, 'b'));
    await w.settle();
    const heard = w.told('b').at(-1);
    w.leave('b');
    w.join('b');
    await w.settle();
    const after = lastWelcome(w, 'b');
    expect(w.told('a')).toEqual(['admitted']);
    expect(fieldsOf(after)).toEqual(fieldsOf(before));
    expect([after.index, after.replayBase]).toEqual([0, 0]);
    expect(after.empty).toBe(false);
    expect(after.schema).toBe(before.schema + 1);
    expect(heard).toBe('admitted');
    expect(w.rig.groups.slice(written).map(kindsOf)).toEqual([
      'admit',
      'admit',
    ]);
    expect(clean(w)).toEqual([]);
  });

  it('IMPL relay: a marked seed two versions above an empty room at version 0 is admitted and the room takes its version', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', seedOf(w, 'a', { schema: 2 }));
    await w.settle();
    w.leave('a');
    w.join('a');
    await w.settle();
    const after = lastWelcome(w, 'a');
    expect(w.told('a')).toEqual(['admitted']);
    expect([after.schema, after.empty]).toEqual([2, false]);
    expect(clean(w)).toEqual([]);
  });

  const lostRaise = async (second: 'seed' | 'stale', crash: boolean) => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    w.send('a', seedOf(w, 'a', { schema: 1 }));
    w.send(
      'b',
      second === 'seed' ? seedOf(w, 'b') : env(w, 'b', { schema: 0 }),
    );
    await w.drain();
    const undurable = { a: w.told('a'), b: w.told('b') };
    const durable = w.rig.durable;
    if (crash) {
      w.crash();
      w.join('a');
      w.join('b');
    } else w.persist(1);
    const raised = { a: w.told('a'), b: w.told('b') };
    await w.settle();
    const after = crash
      ? [lastWelcome(w, 'a'), lastWelcome(w, 'b')].map((x) => [
          x.schema,
          x.empty,
        ])
      : [];
    return { w, undurable, durable, raised, after };
  };
  const B1: readonly ['seed' | 'stale', string][] = [
    ['seed', 'B1, a seed at version 0'],
    ['stale', 'B1b, an unmarked envelope stamped 0'],
  ];

  // the creation hands the host no group, so nothing is durable when the raise is admitted
  it('IMPL relay: a schema drop judged against a raise that is not durable is not heard before it is; if the relay crashes first it is never heard, and both rejoin an empty room at version 0', async () => {
    for (const [second, name] of B1) {
      const { w, undurable, durable, raised, after } = await lostRaise(
        second,
        true,
      );
      expect([name, durable]).toEqual([name, 0]);
      expect([name, undurable]).toEqual([name, { a: [], b: [] }]);
      expect([name, raised.b]).toEqual([name, []]);
      expect([name, after]).toEqual([
        name,
        [
          [0, true],
          [0, true],
        ],
      ]);
      expect([name, w.told('b')]).toEqual([name, []]);
      expect([name, clean(w)]).toEqual([name, []]);
    }
  });

  it('IMPL relay: a schema drop judged against a raise that is not durable arrives once the raise is durable', async () => {
    for (const [second, name] of B1) {
      const { w, undurable, raised } = await lostRaise(second, false);
      expect([name, undurable]).toEqual([name, { a: [], b: [] }]);
      expect([name, raised]).toEqual([name, { a: [], b: [] }]);
      expect([name, w.told('a'), w.told('b')]).toEqual([
        name,
        ['admitted'],
        ['schema'],
      ]);
      expect([name, clean(w)]).toEqual([name, []]);
    }
  });

  const raiseBehindRow = async (crash: boolean) => {
    const w = new World();
    w.join('a');
    w.join('b');
    await w.settle();
    w.send('a', env(w, 'a'), true);
    w.send('a', seedOf(w, 'a', { schema: 1 }));
    w.send('b', seedOf(w, 'b'));
    await w.drain();
    const sent = w.told('b');
    w.persist(1);
    await w.drain();
    const refusalDurable = { a: w.told('a'), b: w.told('b') };
    if (crash) {
      w.crash();
      w.join('a');
      w.join('b');
    } else w.persist(1);
    await w.settle();
    return { w, sent, refusalDurable, b: lastWelcome(w, 'b') };
  };

  it('IMPL relay: a schema drop behind an earlier row and the raise is not heard when the earlier row alone is durable, and is heard once the raise is', async () => {
    const { w, sent, refusalDurable } = await raiseBehindRow(false);
    expect(sent).toEqual([]);
    expect(refusalDurable).toEqual({ a: ['citation'], b: [] });
    expect([w.told('a'), w.told('b')]).toEqual([
      ['citation', 'admitted'],
      ['schema'],
    ]);
    expect(clean(w)).toEqual([]);
  });

  it('IMPL relay: a schema drop behind an earlier row and the raise, the raise lost in a crash after the earlier row is durable: never heard, the room is back at version 0', async () => {
    const { w, refusalDurable, b } = await raiseBehindRow(true);
    expect(refusalDurable).toEqual({ a: ['citation'], b: [] });
    expect([w.told('a'), w.told('b')]).toEqual([['citation'], []]);
    expect([b.schema, b.empty]).toEqual([0, true]);
    expect(clean(w)).toEqual([]);
  });

  it('IMPL relay: the raised version is read back by a fresh instance after a crash and after a hydrate', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', seedOf(w, 'a', { schema: 1 }));
    await w.settle();
    w.crash();
    w.join('a');
    await w.settle();
    const afterCrash = lastWelcome(w, 'a').schema;
    const stored = w.hydrate(false, false) as Checkpoint;
    w.join('a');
    await w.settle();
    expect([afterCrash, stored.schema, lastWelcome(w, 'a').schema]).toEqual([
      1, 1, 1,
    ]);
    expect(clean(w)).toEqual([]);
  });

  // the room at version 1 is a hand-built checkpoint in place of the migration cut
  it('IMPL relay: a marked seed below the room version in an empty room is dropped schema through the queue with no row, the room stays empty and the next good seed wins', async () => {
    const w = new World();
    w.bootFrom(emptyAtOne());
    w.join('a');
    w.join('b');
    await w.settle();
    const room = lastWelcome(w, 'a');
    const rows = w.rig.groups.length;
    w.send('a', seedOf(w, 'a', { schema: room.schema - 1 }));
    await w.release();
    const heard = w.told('a').at(-1);
    const newRows = w.rig.groups.length - rows;
    w.join('c');
    await w.settle();
    const c = lastWelcome(w, 'c');
    w.send('b', seedOf(w, 'b'));
    await w.settle();
    expect([room.schema, room.empty]).toEqual([1, true]);
    expect(heard).toBe('schema');
    expect(newRows).toBe(0);
    expect([c.empty, c.seq]).toEqual([true, room.seq]);
    expect(w.told('a')).toEqual(['schema']);
    expect(w.told('b')).toEqual(['admitted']);
    expect(clean(w)).toEqual([]);
  });
});

describe('IMPL relay room creation: pinned schedules for a restored checkpoint', () => {
  it('IMPL relay: a hello with the checkpoint sequence number after a restore without fields is answered with a snapshot one sequence number later', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', env(w, 'a'));
    await w.settle();
    w.leave('a');
    w.join('a');
    await w.settle();
    const old = lastWelcome(w, 'a');
    const stored = w.hydrate(true, false) as Checkpoint;
    w.join('a');
    await w.settle();
    const next = lastWelcome(w, 'a');
    expect(old.seq).toBe(stored.seq);
    expect([next.variant, next.seq]).toEqual(['snapshot', stored.seq + 1]);
    expect(next.inst).not.toBe(old.inst);
    expect(clean(w)).toEqual([]);
  });

  it('IMPL relay: a restore with the generation fields writes nothing and advances nothing: the same hello is up to date', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', env(w, 'a'));
    await w.settle();
    w.leave('a');
    w.join('a');
    await w.settle();
    const old = lastWelcome(w, 'a');
    w.hydrate(false, false);
    const written = w.rig.groups.length;
    w.join('a');
    await w.settle();
    const next = lastWelcome(w, 'a');
    expect(written).toBe(0);
    expect(w.rig.groups.length).toBe(0);
    expect([next.variant, next.seq, next.inst]).toEqual([
      'up-to-date',
      old.seq,
      old.inst,
    ]);
    expect(clean(w)).toEqual([]);
  });

  // a write is admitted first: a room that never handed the host a row has no checkpoint to restore
  it('IMPL relay: a stored generation record with instance and index only, or with one field of the wrong type or meaning, restores as a new lineage with a restore record', async () => {
    const shapes: [GenStrip, number][] = [
      ['partial', 0],
      ...INVALID.map((_, i): [GenStrip, number] => ['invalid', i]),
    ];
    for (const [gen, bad] of shapes) {
      const w = new World();
      w.join('a');
      await w.settle();
      w.send('a', env(w, 'a'));
      await w.settle();
      const old = lastWelcome(w, 'a');
      const stored = w.hydrate(gen, false, bad) as Checkpoint;
      w.join('a');
      await w.settle();
      const next = lastWelcome(w, 'a');
      const row = w.rig.groups[0]?.row as CutRow;
      expect([gen, bad, row.kind, row.record.reason]).toEqual([
        gen,
        bad,
        'cut',
        'restore',
      ]);
      expect(w.rig.base?.generation).toBeDefined();
      expect(next.lineage).not.toBe(old.lineage);
      expect(next.inst).not.toBe(old.inst);
      expect([next.index, next.replayBase, next.seq]).toEqual([
        0,
        0,
        stored.seq + 1,
      ]);
      expect([gen, bad, clean(w)]).toEqual([gen, bad, []]);
    }
  });

  // a write is admitted first: a room that never handed the host a row has no checkpoint to restore
  it('IMPL relay: a generation drop sent after a restore without fields, before its record is durable, is answered at once and names no generation', async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    w.send('a', env(w, 'a'));
    await w.settle();
    w.hydrate(true, false);
    w.join('a');
    const stale = w.client('a').known as Welcome;
    const before = w.delivered.length;
    w.send('a', { ...env(w, 'a'), inst: stale.inst });
    const heard = w.delivered
      .slice(before)
      .filter((d) => d.kind === 'answer' && d.to === 'a');
    const durableThen = w.rig.durable;
    await w.settle();
    expect(durableThen).toBe(0);
    expect(heard.map((d) => (d as { reason: string }).reason)).toEqual([
      'generation',
    ]);
    for (const f of FIELDS) expect(f in heard[0]).toBe(false);
    expect(clean(w)).toEqual([]);
  });
});

describe('IMPL relay room creation: pinned schedules for the hello', () => {
  it("IMPL relay: delta and up-to-date answer only a hello that names the room's instance; a hello with no instance or another one is answered with a snapshot", async () => {
    const w = new World();
    w.join('a');
    await w.settle();
    const first = lastWelcome(w, 'a').inst;
    w.send('a', env(w, 'a'));
    w.cut('replay');
    await w.settle();
    const room = lastWelcome(w, 'a').inst;
    w.send('a', env(w, 'a'));
    await w.settle();
    const sent: [string, Hello][] = [
      ['b', { inst: room, seq: 3 }],
      ['c', { inst: room, seq: 2 }],
      ['d', { seq: 2 }],
      ['e', { inst: first, seq: 3 }],
      ['f', { inst: first, seq: 1 }],
    ];
    for (const [m, hello] of sent) w.join(m, false, hello);
    await w.settle();
    expect(
      sent.map(([m]) => [m, lastWelcome(w, m).variant, lastWelcome(w, m).seq]),
    ).toEqual([
      ['b', 'up-to-date', 3],
      ['c', 'delta', 3],
      ['d', 'snapshot', 3],
      ['e', 'snapshot', 3],
      ['f', 'snapshot', 3],
    ]);
    expect(clean(w)).toEqual([]);
  });
});

describe('IMPL relay room creation: pinned schedules for a marked seed without a version', () => {
  // the hydrated empty room at version 1 is a hand-built checkpoint in place of the migration cut and the
  // hydrate that follows it
  it('IMPL relay: a marked seed without a version into a hydrated empty room at version 1 skips the schema step, is admitted and leaves the version and the generation fields as they were', async () => {
    const w = new World();
    w.bootFrom(emptyAtOne());
    w.join('a');
    w.join('b');
    await w.settle();
    const before = lastWelcome(w, 'b');
    w.send('a', seedOf(w, 'a', { schema: undefined }));
    await w.settle();
    w.leave('b');
    w.join('b');
    await w.settle();
    const after = lastWelcome(w, 'b');
    expect([before.schema, before.empty]).toEqual([1, true]);
    expect(w.told('a')).toEqual(['admitted']);
    expect([after.schema, after.empty]).toEqual([1, false]);
    expect(fieldsOf(after)).toEqual(fieldsOf(before));
    expect(clean(w)).toEqual([]);
  });
});
// ---- end of the pinned schedules ----
