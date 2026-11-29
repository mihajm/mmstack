/**
 * MODEL: an ordered journal that appends records in batches and releases a record only after its batch
 * is on storage, with compaction, clear, and an adapter over a get/set/del key-value store.
 * A design record: it tests no library code.
 *
 * A pure model in its own primitives. A record is a unique positive integer and the state is a list of
 * integers. Most runs fold by appending; one sweep folds by prepending onto an initial state that is not
 * empty, so a journal that ignores its fold or its initial state is seen. Every await point
 * of the journal and of the adapter is a step of a generator that the test drives: the test picks which
 * process moves next, whether a `set` or `del` lands, rejects before it lands or rejects after it lands,
 * whether a `set` rejects now and lands at a later step (maybe after a crash, in a later session) or never,
 * and where the process crashes. A crash keeps the store and drops every process; a new journal loads.
 * Every storage rejection carries a reason of its own, and the journal passes that reason on verbatim.
 *
 * Adapter: keys `j:snap`, `j:head` and `j:<seq>`. `read` gets the snapshot and the head, then probes `seq + 1`, `seq + 2`, ...
 * until a key is missing. Every value starts with a format version; a newer version or a malformed value
 * makes `read` answer `unreadable`, and so does a `get` that rejects. The adapter checks the format and the
 * snapshot's sequence numbers; load checks every record, snapshot state and reference (identities,
 * predecessor links, snapshot references, the head), whichever port answered. A snapshot records `prunedBelow`, the lowest sequence number that may
 * still hold a batch key; a prune deletes from there up to the snapshot, so a prune cut short by a crash
 * is resumed by the next compaction.
 *
 * Stale writes: every batch and every snapshot carries an identity minted when it is written. A batch
 * records the sequence number of the snapshot current when it was written (`snap`) and the identity of
 * the batch before it (`prev`; the first batch after a snapshot names the snapshot). A snapshot records
 * `covers`, the identity of the batch at its own sequence number (null for a clear's snapshot); the
 * first batch above a snapshot names either the snapshot or the batch it covers, since a batch written
 * while its compaction was in flight names that batch. A predecessor link is absent only on the very
 * first batch of a journal that has no snapshot. Load refuses, writing nothing, when a batch above the
 * snapshot names a newer snapshot or does not name its predecessor (a missing link anywhere else counts).
 *
 * The head: after each snapshot write lands (a compaction's and a clear's), the adapter writes `j:head`
 * holding that snapshot's sequence number, as a separate write. Load reads it after the snapshot and
 * refuses when the stored snapshot is below the head. A snapshot above the head (a crash between the two
 * writes), a missing head and a head written late over a newer one are accepted. A refused head write is
 * final, like a refused snapshot write: the compaction or clear rejects with the first failure's reason
 * and the journal fails.
 *
 * What load cannot see, with per-key order broken (each is a pinned schedule or a counted shape):
 *  - a stale batch that lands over the newest batch, with nothing after it to name it;
 *  - a stale snapshot whose replacement never got a head that landed (its head write was refused or cut
 *    off by a crash, or the replacement's own write was refused yet landed);
 *  - a stale snapshot at the same sequence number as the head (a later session reused the numbers of
 *    batches that never landed);
 *  - an old head that lands late, then an old snapshot above it, after a newer snapshot and head;
 *  - a refused clear that lands late above the snapshot and the head, after a later session reused its
 *    numbers (the most frequent of these in the random schedules).
 *
 * The checks read only the schedule (the calls made, each storage request with how it was answered and
 * the reason it was refused with, the store) and what was delivered (how each returned promise settled,
 * with its value or reason and its place in settlement order; `durable()`; `failed()`), never the
 * journal's own fields. Every expected status and reason is computed from the schedule; `failed()` is
 * itself checked against it. Stored values are parsed by a reader of their own, which folds with the
 * fold the run was given, never through the journal.
 *
 * Rules the model fixes beyond the ones its properties name:
 *  - an idle journal starts its append in a microtask after the first submission, so records submitted in
 *    one synchronous turn share a batch; here the microtask is a step the test schedules.
 *  - `record()` before `load()` has resolved rejects with 'not loaded' and queues nothing; this includes
 *    a record submitted while the load is still reading.
 *  - an empty group joins the next batch like any other and resolves with it; alone, it is appended as a
 *    batch with no records.
 *  - `load()` rejects with 'unreadable' for every store it refuses. The failure reason is the reason
 *    storage gave for the first refused append, snapshot or head write; `failed()` returns it and never
 *    changes. A record, compact() or clear() refused after a failure carries it; one refused by a clear
 *    carries 'cleared'. When more than one applies: 'not loaded', then 'cleared', then the failure reason.
 *  - `clear()` may run on a failed journal; if its snapshot write rejects, `clear()` rejects; a refused
 *    prune alone does not make it reject.
 *  - a compact() or clear() whose own snapshot or head write is refused after the journal already failed
 *    rejects with the first failure's reason.
 *  - a compaction whose snapshot landed finishes its prune and resolves even if the journal failed
 *    meanwhile.
 *  - load ignores every batch at or below the snapshot, and folds the rest in sequence order, each once,
 *    however the port lists them.
 *  - a record in the append in flight when `clear()` is called resolves when that append lands; the clear
 *    then erases it. Records not yet in an append reject.
 *  - `durable()` is checked only while the journal is in service: loaded, not failed, not cleared.
 *  - `compact()` while one runs joins it; after a rejected prune it resolves; when its snapshot write
 *    rejects it rejects.
 *
 * ABSTRACTIONS (how the model simplifies what it runs on):
 *  - a promise settles synchronously here; a property only asks that it has settled by the time no
 *    process can move. The world stamps each settlement, so the order of settlement is observable.
 *  - a `set` or `del` is two steps: the storage change, then the continuation. The continuation, the
 *    settlement of the batch's records and the start of the next append are one step, because in a
 *    runtime they run in one synchronous continuation after the write's promise settles.
 *  - a `get` reads and continues in one step: during a load no writer runs, so nothing can fall between.
 *    A crash can fall between any two gets.
 *  - `durable()` changes when the journal hears that an append landed, not when storage changes.
 *  - the opening of every session is fixed: maybe a clear, maybe a record, then `load()`; after that the
 *    load's reads interleave with everything else.
 *  - the format version is 1; the domain of every stored field is stated once, below.
 *  - an identity is a token the world hands out; nothing derives it from content.
 *  - in the random schedules a `set` refused with `rejectLate` lands, or is dropped, before the next
 *    operation (get, set or del) on its key; it may land at any step before that, in its own session
 *    or a later one. Landing after a later operation on its key runs in pinned schedules and in two
 *    sweeps: one shows which rules then fail, one that load refuses or returns a good prefix except in
 *    the shapes it cannot see. In those sweeps the checker takes what load read from the answered gets.
 *  - the other port (a memory port) answers `read` at once from a list built by hand; it never lists a
 *    gap above the snapshot, nor two different batches at one sequence number. Its references may lie
 *    outside their domain, as stored ones may. Its head is one value or none, so a head key that holds
 *    no number runs only through the adapter.
 *  - a store holding a head but no snapshot reads the snapshot's sequence number as 0, so any head
 *    above 0 makes load refuse; no reachable store holds that.
 *
 * NON-COVERAGE (what this model does not decide):
 *  - a store that is slow to answer reads, quota errors.
 *  - a `del` that lands late; a `get` that rejects in a random schedule (that case runs only over
 *    damaged stores).
 *  - torn values: a key holds its old value or its new one (only one row shows what a torn value does).
 *  - more than one tab or worker; exclusion between writers is the consumer's job (one row shows a
 *    second writer losing a released record).
 *  - the size of a batch or a snapshot, encoding cost, how often compaction runs.
 *  - the flag a store sets to declare that it keeps per-key order, and the one development warning for a
 *    durable journal over a store that has not set it. That rule is exempt from this model by decision:
 *    it is a property of the store's surface and a console message, and an ordinary unit test of the
 *    adapter covers it.
 *  - a port answer with a gap above the snapshot, or two different batches at one sequence number.
 *
 * ASSUMPTIONS:
 *  - one writer holds the journal at a time.
 *  - a key holds its old value or its new one after a crash.
 *  - a refused write lands before the next operation on its key, or never (see the pinned schedules
 *    of a write landing after a later operation on its key: without this the rules fail).
 *  - the fold is pure and deterministic.
 */

// a module, so its top-level names stay out of the other import-free model specs' global scope
export {};

/*
 * The domain of every stored field; a value outside it is corrupt and makes load refuse.
 *  - format version `v`: exactly FORMAT. A larger number is a newer format; anything else is malformed.
 *  - the snapshot's `seq` and a batch's `snap`: a safe integer, 0 or more. A batch key's number: 1 or more.
 *  - the prune floor `prunedBelow`: a safe integer, 1 or more.
 *  - a record, in `records` and in a snapshot's `state`: an integer from REC_MIN to REC_MAX.
 *  - an identity, the `id` of a batch or a snapshot: a string that is not empty; never null or missing.
 *  - a snapshot's `covers`: the identity of the batch at its own sequence number; null only for a clear's
 *    snapshot, which covers no batch.
 *  - a batch's `prev`: the identity of the batch before it. The first batch above a snapshot names either
 *    the snapshot (its `id`, when the batch's `snap` is that snapshot) or the batch the snapshot covers
 *    (its `covers`, when the batch's `snap` is older): a batch written while its compaction was in flight
 *    names that batch, and refusing it would refuse a healthy store. A predecessor link is absent (null)
 *    ONLY on the very first batch of a journal that has no snapshot; a batch with no predecessor anywhere
 *    else is refused. Load checks `prev` by comparing it with the expected predecessor, which is always
 *    inside this domain, so a `prev` outside it never matches.
 *  - the head's `seq`: a safe integer, 0 or more, and not above the snapshot's `seq` (0 when there is
 *    no snapshot). A missing head is valid.
 */
type Rec = number;
const REC_MIN = 1;
const REC_MAX = Number.MAX_SAFE_INTEGER;
type State = readonly Rec[];
const INITIAL: State = [];
const FORMAT = 1;
const SNAP = 'j:snap';
const HEAD = 'j:head';
const batchKey = (seq: number) => 'j:' + seq;

const NOT_LOADED = 'not loaded';
const CLEARED = 'cleared';
const UNREADABLE = 'unreadable';

const sameList = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
const isRec = (x: unknown) =>
  Number.isInteger(x) && (x as number) >= REC_MIN && (x as number) <= REC_MAX;
const isRecords = (v: unknown, check = isRec): v is Rec[] =>
  Array.isArray(v) && v.every(check);
const isSeq = (v: unknown, min: number): v is number =>
  Number.isSafeInteger(v) && (v as number) >= min;
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isRef = (v: unknown): v is string | null => v === null || isId(v);
const appendFold = (s: State, r: Rec): State => [...s, r];

/** The fold and initial state a journal is created with. */
type Fold = {
  readonly fold: (s: State, r: Rec) => State;
  readonly initial: State;
};
const APPEND: Fold = { fold: appendFold, initial: INITIAL };
/** Not append, not commutative, and its initial state is not empty. */
const PREPEND: Fold = { fold: (s, r) => [r, ...s], initial: [4_000_000] };
const runFold = (f: Fold, s: State, rs: readonly Rec[]): State =>
  rs.reduce(f.fold, s);

type Mutant =
  | 'none'
  | 'oneGroupPerBatch'
  | 'skipSeq'
  | 'twoInFlight'
  | 'waitForTickAfterFlight'
  | 'splitGroups'
  | 'resolveOnSubmit'
  | 'resolveAtStart'
  | 'reverseResolve'
  | 'retryAfterFailure'
  | 'failureClears'
  | 'outstandingSurvive'
  | 'snapshotFailureNotFinal'
  | 'pruneFailureFinal'
  | 'readBelowSnapshot'
  | 'skipCorrupt'
  | 'unreadableAsEmpty'
  | 'rejectedAppendAsLanded'
  | 'pruneBeforeSnapshot'
  | 'snapshotInFlight'
  | 'concurrentCompaction'
  | 'clearUnloaded'
  | 'clearKeepsQueued'
  | 'clearNotClosing'
  | 'clearNoWaitCompaction'
  | 'clearAtDurable'
  | 'clearAtMaxAttempted'
  | 'recordBeforeLoad'
  | 'partialRead'
  | 'startWithoutMicrotask'
  | 'forgetFloor'
  | 'pendingAfterFailure'
  | 'floorResetToOne'
  | 'recordTypeOnly'
  | 'loadDropsLastBatch'
  | 'durableDropsLastBatch'
  | 'wrongNotLoadedReason'
  | 'snapshotLast'
  | 'skipGap'
  | 'staleJoin'
  | 'noFormatOnAppend'
  | 'compactResolvesOnSnapshotFailure'
  | 'inventedFailureReason'
  | 'wrongCompactReason'
  | 'wrongClearReason'
  | 'unsafeIntegerRecord'
  | 'failureOverwritten'
  | 'failureBeforeCleared'
  | 'joinBeforeRefusal'
  | 'ownWriteReason'
  | 'compactRejectsOnFailure'
  | 'debounceStart'
  | 'twoTickStart'
  | 'foldIgnored'
  | 'clearToEmpty'
  | 'loadIgnoresInitial'
  | 'keepBelowSnapshot'
  | 'foldListedOrder'
  | 'foldDuplicates'
  | 'loadIgnoresSnapRef'
  | 'loadIgnoresPrev'
  | 'batchWithoutRefs'
  | 'firstAfterSnapNamesBatch'
  | 'compactReusesSnapId'
  | 'eitherLink'
  | 'loadIgnoresHead'
  | 'refuseSnapshotAboveHead'
  | 'headBeforeSnapshot'
  | 'clearSkipsHead'
  | 'headHoldsPreviousSnapshot'
  | 'missingHeadUnreadable'
  | 'invalidHeadAccepted'
  | 'headFailureNotFinal'
  | 'nullBatchIdAccepted'
  | 'nullPrevSkipsLink'
  | 'nullBatchSnapAccepted'
  | 'nullSnapIdAccepted'
  | 'nullCoversSkipsLink'
  | 'nullHeadAsMissing'
  | 'nullLinkAboveClear'
  | 'clearNoWaitWhenFailed'
  // not a mutant: the clear snapshot only has to sit above every attempted batch
  | 'clearTwoAbove';
type Cfg = {
  readonly mutant: Mutant;
  readonly fold?: Fold;
};
const CLEAN: Cfg = { mutant: 'none' };
const foldOf = (cfg: Cfg) => cfg.fold ?? APPEND;

type StoreOp =
  | { readonly kind: 'get'; readonly key: string }
  | { readonly kind: 'set'; readonly key: string; readonly value: unknown }
  | { readonly kind: 'del'; readonly key: string }
  | { readonly kind: 'tick' }
  | { readonly kind: 'wait'; readonly ready: () => boolean }
  | {
      readonly kind: 'resume';
      readonly after: 'set' | 'del';
      readonly key: string;
      readonly error: string | null;
    };
type Gen<T> = Generator<StoreOp, T, unknown>;
/** How storage answers a write: it lands; it rejects before landing; it lands, then rejects; it rejects now and lands at a later step, or never. */
type Outcome = 'ok' | 'rejectBefore' | 'rejectAfter' | 'rejectLate';
const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A promise as its caller sees it: how it settled, with what, and when relative to every other one. */
type Handle<T = void> = {
  status: 'pending' | 'resolved' | 'rejected';
  value?: T;
  reason?: string;
  at: number;
};
const handle = <T = void>(): Handle<T> => ({ status: 'pending', at: -1 });

/** Which API call a process descends from; the world assigns it, the model cannot. */
type Tag = 'none' | 'load' | 'record' | 'compact' | 'clear';

class Proc {
  op: StoreOp | null = null;
  constructor(
    readonly id: number,
    readonly tag: Tag,
    readonly epoch: number,
    private readonly gen: Gen<unknown>,
    private readonly onDone: (v: unknown) => void,
    private readonly onError: (e: unknown) => void,
  ) {}
  advance(r: { ok: true; value: unknown } | { ok: false; error: unknown }) {
    let it: IteratorResult<StoreOp, unknown>;
    try {
      it = r.ok ? this.gen.next(r.value) : this.gen.throw(r.error);
    } catch (e) {
      this.op = null;
      this.onError(e);
      return;
    }
    if (it.done) {
      this.op = null;
      this.onDone(it.value);
    } else this.op = it.value;
  }
}

/** One storage request as it was answered: the schedule a checker may read. */
type Answered = {
  readonly tag: Tag;
  readonly kind: 'get' | 'set' | 'del';
  readonly key: string;
  readonly value?: unknown;
  /** `landsLate`: a write that was rejected with `rejectLate` lands now. */
  readonly outcome: Outcome | 'landsLate';
  /** The reason the storage rejection carried. */
  readonly reason?: string;
  /** The session (crash count) of the process that asked. */
  readonly epoch: number;
  readonly before?: ReadonlyMap<string, unknown>;
  readonly after?: ReadonlyMap<string, unknown>;
  /** For `landsLate`: the index of the answer that refused this write. */
  readonly origin?: number;
};
type Late = {
  readonly tag: Tag;
  readonly key: string;
  readonly value: unknown;
  readonly epoch: number;
  readonly origin: number;
};

/**
 * The runtime: the store, the processes, promise settlement. A `set` or `del` is two steps: the
 * storage change, then the continuation, so a crash can fall between them. A write rejected with
 * `rejectLate` waits in `late` and lands when `land` is called, across crashes too. While
 * `perKeyOrder` holds, a waiting write lands or is dropped before the next operation on its key.
 */
class World {
  readonly store = new Map<string, unknown>();
  readonly answered: Answered[] = [];
  late: Late[] = [];
  perKeyOrder = true;
  lateLands: () => boolean = () => true;
  procs: Proc[] = [];
  call: Tag = 'none';
  epoch = 0;
  private clock = 0;
  private nextId = 1;
  private tokens = 0;
  private running: Proc | null = null;

  /** A fresh identity: the world hands it out, so no journal can derive it from content. */
  mint(): string {
    return 'id' + ++this.tokens;
  }

  spawn<T>(gen: Gen<T>, onDone: (v: T) => void, onError: (e: unknown) => void) {
    const tag = this.running?.tag ?? this.call;
    const p = new Proc(
      this.nextId++,
      tag,
      this.epoch,
      gen,
      onDone as (v: unknown) => void,
      onError,
    );
    this.procs.push(p);
    this.advance(p, { ok: true, value: undefined });
  }
  settle<T>(h: Handle<T>, status: 'resolved' | 'rejected', v?: unknown) {
    if (h.status !== 'pending') return;
    h.status = status;
    h.at = ++this.clock;
    if (status === 'resolved') h.value = v as T;
    else h.reason = v as string;
  }
  as<T>(tag: Tag, f: () => T): T {
    const was = this.call;
    this.call = tag;
    try {
      return f();
    } finally {
      this.call = was;
    }
  }
  private advance(
    p: Proc,
    r: { ok: true; value: unknown } | { ok: false; error: unknown },
  ) {
    const was = this.running;
    this.running = p;
    try {
      p.advance(r);
    } finally {
      this.running = was;
    }
  }
  live(): Proc[] {
    this.procs = this.procs.filter((p) => p.op !== null);
    return this.procs;
  }
  runnable(): Proc[] {
    return this.live().filter(
      (p) => p.op !== null && (p.op.kind !== 'wait' || p.op.ready()),
    );
  }
  step(p: Proc, outcome: Outcome = 'ok') {
    const op = p.op as StoreOp;
    if (op.kind === 'tick' || op.kind === 'wait')
      return this.advance(p, { ok: true, value: undefined });
    if (op.kind === 'resume')
      return this.advance(
        p,
        op.error === null
          ? { ok: true, value: undefined }
          : { ok: false, error: new Error(op.error) },
      );
    if (outcome === 'rejectLate' && op.kind !== 'set')
      throw new Error('only a set can land late');
    if (this.perKeyOrder)
      for (const l of this.late.filter((x) => x.key === op.key))
        if (this.lateLands()) this.land(l);
        else this.late = this.late.filter((x) => x !== l);
    const reason =
      outcome === 'ok'
        ? undefined
        : `storage refused ${op.kind} ${op.key} (#${this.answered.length + 1})`;
    this.answered.push({
      tag: p.tag,
      kind: op.kind,
      key: op.key,
      value:
        op.kind === 'set'
          ? structuredClone(op.value)
          : op.kind === 'get' && outcome === 'ok'
            ? structuredClone(this.store.get(op.key))
            : undefined,
      outcome,
      reason,
      epoch: p.epoch,
    });
    if (op.kind === 'get')
      return this.advance(
        p,
        reason === undefined
          ? { ok: true, value: structuredClone(this.store.get(op.key)) }
          : { ok: false, error: new Error(reason) },
      );
    if (outcome === 'rejectLate' && op.kind === 'set')
      this.late.push({
        tag: p.tag,
        key: op.key,
        value: structuredClone(op.value),
        epoch: p.epoch,
        origin: this.answered.length - 1,
      });
    else if (outcome !== 'rejectBefore') {
      if (op.kind === 'set') this.store.set(op.key, structuredClone(op.value));
      else this.store.delete(op.key);
    }
    p.op = {
      kind: 'resume',
      after: op.kind,
      key: op.key,
      error: reason ?? null,
    };
  }
  /** A write rejected earlier with `rejectLate` lands now. */
  land(l: Late) {
    this.late = this.late.filter((x) => x !== l);
    const before = new Map(this.store);
    this.store.set(l.key, structuredClone(l.value));
    this.answered.push({
      tag: l.tag,
      kind: 'set',
      key: l.key,
      value: structuredClone(l.value),
      outcome: 'landsLate',
      epoch: l.epoch,
      origin: l.origin,
      before,
      after: new Map(this.store),
    });
  }
  crash() {
    this.procs = [];
    this.epoch++;
  }
  /** Runs every process to its end, every write landing. */
  drain(limit = 10_000) {
    for (let i = 0; i < limit; i++) {
      const r = this.runnable();
      if (!r.length) return;
      this.step(r[0]);
    }
    throw new Error('drain did not settle');
  }
}

/**
 * A snapshot as read: `covers` names the batch at its sequence number (null for a clear's snapshot).
 * The references (`id`, `covers`, a batch's `id`, `prev`, `snap`, the head) arrive as stored; load checks
 * their domain, whichever port answered.
 */
type SnapRead = {
  seq: number;
  state: unknown;
  floor: number;
  id: unknown;
  covers: unknown;
};
/** A batch as read: `snap` is the snapshot current when it was written; `prev` names the batch or snapshot before it. */
type BatchRead = {
  seq: number;
  records: unknown[];
  id: unknown;
  prev: unknown;
  snap: unknown;
};
/** `head` is present whenever the head key exists, whatever it holds. */
type ReadResult =
  | { snapshot?: SnapRead; head?: unknown; batches: BatchRead[] }
  | { unreadable: string };

/** The format version only; load checks every body, whichever port answered. */
const decode = (
  raw: unknown,
): { ok: Record<string, unknown> } | { unreadable: string } => {
  if (!isObj(raw) || typeof raw['v'] !== 'number')
    return { unreadable: 'malformed' };
  if (raw['v'] > FORMAT) return { unreadable: 'newer format' };
  if (raw['v'] !== FORMAT) return { unreadable: 'malformed' };
  return { ok: raw };
};

/**
 * The adapter over get/set/del. `pruneFrom` is the lowest sequence number that may still hold a batch
 * key; every snapshot records it, so a prune cut short by a crash resumes from there.
 */
class Port {
  pruneFrom = 1;
  constructor(private readonly cfg: Cfg) {}

  *read(): Gen<ReadResult> {
    try {
      return yield* this.readAll();
    } catch {
      return { unreadable: 'store' };
    }
  }

  private *get(key: string, partial: { cut: boolean }): Gen<unknown> {
    try {
      return yield { kind: 'get', key };
    } catch (e) {
      if (this.cfg.mutant !== 'partialRead') throw e;
      partial.cut = true;
      return undefined;
    }
  }

  private *readAll(): Gen<ReadResult> {
    const partial = { cut: false };
    const m = this.cfg.mutant;
    const early =
      m === 'snapshotLast' ? yield* this.probe(1, 0, partial) : null;
    const rawSnap = yield* this.get(SNAP, partial);
    let snapshot: SnapRead | undefined;
    if (rawSnap !== undefined) {
      const d = decode(rawSnap);
      if ('unreadable' in d) {
        if (m !== 'skipCorrupt') return d;
      } else if (!isSeq(d.ok['seq'], 0) || !isSeq(d.ok['prunedBelow'], 1)) {
        if (m !== 'skipCorrupt') return { unreadable: 'malformed' };
      } else
        snapshot = {
          seq: d.ok['seq'],
          state: d.ok['state'],
          floor: d.ok['prunedBelow'],
          id: d.ok['id'],
          covers: d.ok['covers'],
        };
    }
    const rawHead = yield* this.get(HEAD, partial);
    let head: { seq: unknown } | undefined;
    if (rawHead === undefined) {
      if (m === 'missingHeadUnreadable') return { unreadable: 'no head' };
    } else {
      const d = decode(rawHead);
      if ('unreadable' in d) {
        if (m !== 'invalidHeadAccepted') return d;
      } else if (m !== 'invalidHeadAccepted' || isSeq(d.ok['seq'], 0))
        head = { seq: d.ok['seq'] };
    }
    const top = snapshot?.seq ?? 0;
    const got =
      early ??
      (yield* this.probe(
        m === 'readBelowSnapshot' ? 1 : top + 1,
        top,
        partial,
      ));
    if ('unreadable' in got) return got;
    const batches = early ? got.filter((b) => b.seq > top) : got;
    return {
      ...(snapshot ? { snapshot } : {}),
      ...(head === undefined ? {} : { head: head.seq }),
      batches,
    };
  }

  private *probe(
    from: number,
    top: number,
    partial: { cut: boolean },
  ): Gen<BatchRead[] | { unreadable: string }> {
    const m = this.cfg.mutant;
    const batches: BatchRead[] = [];
    for (let seq = from; !partial.cut; seq++) {
      let raw = yield* this.get(batchKey(seq), partial);
      if (raw === undefined && m === 'readBelowSnapshot' && seq <= top)
        continue;
      if (raw === undefined && m === 'skipGap' && !partial.cut)
        raw = yield* this.get(batchKey(++seq), partial);
      if (raw === undefined) break;
      const d = decode(raw);
      if ('unreadable' in d || !Array.isArray(d.ok['records'])) {
        if (m === 'skipCorrupt') continue;
        return 'unreadable' in d ? d : { unreadable: 'malformed' };
      }
      batches.push({
        seq,
        records: d.ok['records'] as unknown[],
        id: d.ok['id'],
        prev: d.ok['prev'],
        snap: d.ok['snap'],
      });
    }
    return batches;
  }

  *append(
    seq: number,
    records: readonly Rec[],
    ref: { id: string; prev: string | null; snap: number },
  ): Gen<void> {
    const v = this.cfg.mutant === 'noFormatOnAppend' ? undefined : FORMAT;
    yield {
      kind: 'set',
      key: batchKey(seq),
      value:
        this.cfg.mutant === 'batchWithoutRefs'
          ? { v, records: [...records] }
          : { v, ...ref, records: [...records] },
    };
  }

  *snapshot(
    seq: number,
    state: State,
    ref: { id: string; covers: string | null },
    witness = true,
  ): Gen<void> {
    const m = this.cfg.mutant;
    const floor = m === 'floorResetToOne' ? 1 : this.pruneFrom;
    const head = m === 'headHoldsPreviousSnapshot' ? this.lastSnap : seq;
    if (m === 'headBeforeSnapshot') yield* this.writeHead(head);
    yield {
      kind: 'set',
      key: SNAP,
      value: { v: FORMAT, ...ref, seq, state: [...state], prunedBelow: floor },
    };
    this.lastSnap = seq;
    if (witness && m !== 'headBeforeSnapshot') yield* this.writeHead(head);
  }

  /** The sequence number of the last snapshot this adapter loaded or wrote. */
  lastSnap = 0;

  private *writeHead(seq: number): Gen<void> {
    try {
      yield { kind: 'set', key: HEAD, value: { v: FORMAT, seq } };
    } catch (e) {
      if (this.cfg.mutant !== 'headFailureNotFinal') throw e;
    }
  }

  *prune(belowSeq: number): Gen<void> {
    for (let k = this.pruneFrom; k < belowSeq; k++) {
      yield { kind: 'del', key: batchKey(k) };
      this.pruneFrom = k + 1;
    }
  }
}

type Part = { readonly id: number; readonly records: readonly Rec[] };
type Options = {
  readonly fold: (s: State, r: Rec) => State;
  readonly initial: State;
};

class Journal {
  private loaded = false;
  private closed = false;
  private failure: string | null = null;
  private dur: State;
  private durableSeq = 0;
  private snapSeq = 0;
  private maxAttempted = 0;
  /** The identity of the snapshot at `snapSeq` (null before any), of the last attempted batch, and of the batch at `durableSeq`. */
  private snapId: string | null = null;
  private lastId: string | null = null;
  private durableId: string | null = null;
  private queue: Part[] = [];
  private inflight: { seq: number; id: string; parts: Part[] }[] = [];
  private compacting = 0;
  private readonly tickets = new Map<number, { h: Handle; parts: number }>();
  private nextId = 1;
  private readonly port: Port;
  private kicking = false;
  private failureHidden = false;
  private compaction: Handle | null = null;

  constructor(
    readonly world: World,
    readonly cfg: Cfg,
    private readonly opts: Options = foldOf(cfg),
    port?: Port,
  ) {
    this.port = port ?? new Port(cfg);
    this.dur = opts.initial;
  }

  private get m() {
    return this.cfg.mutant;
  }
  private settle(id: number, status: 'resolved' | 'rejected', why?: string) {
    const t = this.tickets.get(id);
    if (t) this.world.settle(t.h, status, why);
  }
  private valid(v: unknown): v is Rec[] {
    return isRecords(
      v,
      this.m === 'recordTypeOnly'
        ? (x) => typeof x === 'number'
        : this.m === 'unsafeIntegerRecord'
          ? (x) => Number.isInteger(x) && (x as number) >= REC_MIN
          : isRec,
    );
  }
  private snapRefsValid(s: SnapRead): boolean {
    const id = this.m === 'nullSnapIdAccepted' ? isRef(s.id) : isId(s.id);
    return id && isRef(s.covers);
  }
  private batchRefsValid(b: BatchRead): boolean {
    const id = this.m === 'nullBatchIdAccepted' ? isRef(b.id) : isId(b.id);
    const snap =
      isSeq(b.snap, 0) ||
      (this.m === 'nullBatchSnapAccepted' && b.snap === null);
    return id && snap;
  }
  private foldAll(s: State, records: readonly Rec[]): State {
    const fold = this.m === 'foldIgnored' ? appendFold : this.opts.fold;
    for (const r of records) s = fold(s, r);
    return s;
  }

  durable(): State {
    return this.dur;
  }

  failed(): string | null {
    return this.failureHidden ? null : this.failure;
  }

  load(): Handle<State> {
    const h = handle<State>();
    this.world.spawn(
      this.port.read(),
      (res) => this.onRead(res, h),
      () => this.world.settle(h, 'rejected', UNREADABLE),
    );
    return h;
  }

  private onRead(res: ReadResult, h: Handle<State>) {
    const refuse = (why: string) => {
      if (this.m === 'unreadableAsEmpty') {
        const init = this.opts.initial;
        return this.opened(init, 0, 0, 1, h, init);
      }
      this.failure = UNREADABLE + ': ' + why;
      this.world.settle(h, 'rejected', UNREADABLE);
    };
    if ('unreadable' in res) return refuse(res.unreadable);
    let state: State = this.m === 'loadIgnoresInitial' ? [] : this.opts.initial;
    let snapSeq = 0;
    let floor = 1;
    let snapId: string | null = null;
    let covers: string | null = null;
    let hasSnap = false;
    if (res.snapshot) {
      if (this.valid(res.snapshot.state) && this.snapRefsValid(res.snapshot)) {
        hasSnap = true;
        state = res.snapshot.state;
        snapSeq = res.snapshot.seq;
        floor = res.snapshot.floor;
        snapId = res.snapshot.id as string;
        covers = res.snapshot.covers as string | null;
      } else if (this.m !== 'skipCorrupt') return refuse('corrupt snapshot');
    }
    const head = res.head;
    const headCounts =
      'head' in res &&
      this.m !== 'loadIgnoresHead' &&
      !(this.m === 'nullHeadAsMissing' && head === null);
    if (headCounts) {
      if (!isSeq(head, 0)) return refuse('malformed head');
      if (snapSeq < head) return refuse('the snapshot is below the head');
      if (snapSeq > head && this.m === 'refuseSnapshotAboveHead')
        return refuse('the snapshot is above the head');
    }
    const keepAll =
      this.m === 'readBelowSnapshot' || this.m === 'keepBelowSnapshot';
    let batches = res.batches.filter((b) => keepAll || b.seq > snapSeq);
    if (this.m !== 'foldListedOrder')
      batches = [...batches].sort((a, b) => a.seq - b.seq);
    if (this.m !== 'foldDuplicates')
      batches = batches.filter(
        (b, i) => i === 0 || batches[i - 1].seq !== b.seq,
      );
    let seq = snapSeq;
    let beforeLast = state;
    let lastId: string | null = null;
    for (const b of batches) {
      if (!this.valid(b.records) || !this.batchRefsValid(b)) {
        if (this.m === 'skipCorrupt') continue;
        return refuse('corrupt batch');
      }
      if (b.seq > snapSeq) {
        const snap = b.snap as number;
        if (snap > snapSeq && this.m !== 'loadIgnoresSnapRef')
          return refuse('a batch names a newer snapshot');
        const named =
          this.m === 'eitherLink' ? b.prev === snapId : snap === snapSeq;
        const first = b.seq - 1 === snapSeq;
        const pred = !first ? lastId : named ? snapId : covers;
        const skip =
          (this.m === 'nullPrevSkipsLink' && b.prev === null) ||
          (this.m === 'nullCoversSkipsLink' &&
            first &&
            !named &&
            covers === null);
        const absentAllowed =
          this.m === 'nullLinkAboveClear' || (b.seq === 1 && !hasSnap);
        const linked = b.prev === pred && (b.prev !== null || absentAllowed);
        if (!linked && !skip && this.m !== 'loadIgnoresPrev')
          return refuse('a batch does not name its predecessor');
        lastId = b.id as string;
      }
      beforeLast = state;
      state = this.foldAll(state, b.records);
      seq = Math.max(seq, b.seq);
    }
    const shown = this.m === 'loadDropsLastBatch' ? beforeLast : state;
    const kept = this.m === 'durableDropsLastBatch' ? beforeLast : state;
    this.snapId = snapId;
    this.lastId = this.durableId = lastId;
    this.opened(kept, snapSeq, seq, floor, h, shown);
  }

  private opened(
    state: State,
    snapSeq: number,
    seq: number,
    floor: number,
    h: Handle<State>,
    shown: State,
  ) {
    this.loaded = true;
    this.dur = state;
    this.snapSeq = this.port.lastSnap = snapSeq;
    this.durableSeq = this.maxAttempted = seq;
    this.port.pruneFrom =
      this.m === 'forgetFloor' ? Math.max(1, snapSeq) : floor;
    this.world.settle(h, 'resolved', shown);
  }

  record(records: readonly Rec[]): Handle {
    const h = handle();
    if (this.m === 'failureClears' && this.failure !== null)
      this.failureHidden = true;
    const why =
      !this.loaded && this.m !== 'recordBeforeLoad'
        ? this.m === 'wrongNotLoadedReason'
          ? CLEARED
          : NOT_LOADED
        : this.closed
          ? CLEARED
          : this.failure;
    if (why !== null) {
      if (this.m === 'pendingAfterFailure' && this.loaded && !this.closed)
        return h;
      this.world.settle(h, 'rejected', why);
      return h;
    }
    const id = this.nextId++;
    this.tickets.set(id, { h, parts: 1 });
    this.queue.push({ id, records });
    if (this.m === 'resolveOnSubmit') this.settle(id, 'resolved');
    if (this.m === 'startWithoutMicrotask') this.pump();
    else this.kick();
    return h;
  }

  private kick() {
    const cap = this.m === 'twoInFlight' ? 2 : 1;
    if (this.inflight.length >= cap || this.kicking || !this.queue.length)
      return;
    this.kicking = true;
    const m = this.m;
    const queued = () => this.queue.length;
    this.world.spawn(
      (function* (): Gen<void> {
        let n: number;
        do {
          n = queued();
          yield { kind: 'tick' };
        } while (m === 'debounceStart' && queued() !== n);
        if (m === 'twoTickStart') yield { kind: 'tick' };
      })(),
      () => {
        this.kicking = false;
        this.pump();
      },
      () => undefined,
    );
  }

  private takeBatch(): Part[] {
    if (this.m === 'oneGroupPerBatch') return [this.queue.shift() as Part];
    if (this.m !== 'splitGroups') {
      const all = this.queue;
      this.queue = [];
      return all;
    }
    const parts: Part[] = [];
    let room = 2;
    while (room > 0 && this.queue.length) {
      const q = this.queue[0];
      if (q.records.length <= room) {
        parts.push(q);
        this.queue.shift();
        room -= q.records.length;
      } else {
        parts.push({ id: q.id, records: q.records.slice(0, room) });
        this.queue[0] = { id: q.id, records: q.records.slice(room) };
        (this.tickets.get(q.id) as { parts: number }).parts++;
        room = 0;
      }
    }
    return parts;
  }

  private pump() {
    const cap = this.m === 'twoInFlight' ? 2 : 1;
    if (
      this.inflight.length >= cap ||
      this.failure !== null ||
      !this.queue.length
    )
      return;
    const parts = this.takeBatch();
    const seq = this.maxAttempted + (this.m === 'skipSeq' ? 2 : 1);
    this.maxAttempted = seq;
    const id = this.world.mint();
    const afterSnap =
      this.snapSeq === seq - 1 && this.m !== 'firstAfterSnapNamesBatch';
    const ref = {
      id,
      prev: afterSnap ? this.snapId : this.lastId,
      snap: this.snapSeq,
    };
    this.lastId = id;
    const batch = { seq, id, parts };
    this.inflight.push(batch);
    if (this.m === 'resolveAtStart')
      for (const p of parts) this.settle(p.id, 'resolved');
    this.world.spawn(
      this.port.append(
        seq,
        parts.flatMap((p) => p.records),
        ref,
      ),
      () => this.onAppended(batch),
      (e) => this.onAppendRejected(batch, reasonOf(e)),
    );
    if (this.m === 'twoInFlight') this.kick();
  }

  private onAppended(batch: { seq: number; id: string; parts: Part[] }) {
    this.inflight = this.inflight.filter((b) => b !== batch);
    this.dur = this.foldAll(
      this.dur,
      batch.parts.flatMap((p) => p.records),
    );
    this.durableId = batch.id;
    this.durableSeq = Math.max(this.durableSeq, batch.seq);
    if (this.failure === null || this.m === 'outstandingSurvive') {
      const order =
        this.m === 'reverseResolve' ? [...batch.parts].reverse() : batch.parts;
      for (const p of order) {
        const t = this.tickets.get(p.id) as { parts: number };
        if (--t.parts === 0) this.settle(p.id, 'resolved');
      }
    }
    if (this.m === 'waitForTickAfterFlight') this.kick();
    else this.pump();
  }

  private onAppendRejected(
    batch: { seq: number; id: string; parts: Part[] },
    reason: string,
  ) {
    if (this.m === 'rejectedAppendAsLanded') return this.onAppended(batch);
    this.inflight = this.inflight.filter((b) => b !== batch);
    if (this.m === 'retryAfterFailure') {
      for (const p of batch.parts) this.settle(p.id, 'rejected', reason);
      return this.pump();
    }
    this.fail(reason, batch.parts);
  }

  private fail(reason: string, own: readonly Part[] = []) {
    if (this.failure === null || this.m === 'failureOverwritten')
      this.failure = this.m === 'inventedFailureReason' ? 'invented' : reason;
    const why = this.failure;
    for (const p of own) this.settle(p.id, 'rejected', why);
    if (this.m === 'outstandingSurvive') return;
    for (const b of this.inflight)
      for (const p of b.parts) this.settle(p.id, 'rejected', why);
    for (const p of this.queue) this.settle(p.id, 'rejected', why);
    this.queue = [];
  }

  compact(): Handle {
    const h = handle();
    const why = !this.loaded
      ? NOT_LOADED
      : this.m === 'failureBeforeCleared'
        ? (this.failure ?? (this.closed ? CLEARED : null))
        : this.closed
          ? CLEARED
          : this.failure;
    const running = this.m === 'concurrentCompaction' ? null : this.compaction;
    if (running && this.m === 'joinBeforeRefusal') return running;
    if (why !== null) {
      this.world.settle(h, 'rejected', why);
      return h;
    }
    if (running) return running;
    this.compaction = h;
    this.compacting++;
    const done = (status: 'resolved' | 'rejected', own?: string) => {
      this.compacting--;
      if (this.compaction === h && this.m !== 'staleJoin')
        this.compaction = null;
      if (status === 'resolved') return this.world.settle(h, status);
      const why = this.m === 'ownWriteReason' ? own : (this.failure ?? own);
      this.world.settle(
        h,
        status,
        this.m === 'wrongCompactReason' ? 'wrong reason' : why,
      );
    };
    this.world.spawn(
      this.compactGen(),
      () => done('resolved'),
      (e) =>
        this.m === 'compactResolvesOnSnapshotFailure'
          ? done('resolved')
          : done('rejected', reasonOf(e)),
    );
    return h;
  }

  private *compactGen(): Gen<void> {
    let seq = this.durableSeq;
    let state = this.dur;
    const covers = this.durableId;
    const id =
      this.m === 'compactReusesSnapId'
        ? (this.snapId ?? this.world.mint())
        : this.world.mint();
    if (this.m === 'snapshotInFlight' && this.inflight.length) {
      seq = this.maxAttempted;
      state = this.foldAll(
        state,
        this.inflight.flatMap((b) => b.parts.flatMap((p) => p.records)),
      );
    }
    const early = this.m === 'pruneBeforeSnapshot';
    if (seq > this.snapSeq || this.m === 'concurrentCompaction') {
      if (early) yield* this.pruneTolerant(seq);
      if (this.failure !== null) return;
      try {
        yield* this.port.snapshot(seq, state, { id, covers });
      } catch (e) {
        if (this.m !== 'snapshotFailureNotFinal') this.fail(reasonOf(e));
        throw e;
      }
      this.snapSeq = seq;
      this.snapId = id;
    }
    if (early) return;
    yield* this.pruneTolerant(this.snapSeq);
    if (this.failure !== null && this.m === 'compactRejectsOnFailure')
      throw new Error(this.failure);
  }

  private *pruneTolerant(below: number): Gen<void> {
    try {
      yield* this.port.prune(below);
    } catch {
      if (this.m === 'pruneFailureFinal') this.fail('prune rejected');
    }
  }

  clear(): Handle {
    const h = handle();
    const ok = (this.loaded || this.m === 'clearUnloaded') && !this.closed;
    if (!ok) {
      this.world.settle(h, 'rejected', this.closed ? CLEARED : NOT_LOADED);
      return h;
    }
    if (this.m !== 'clearNotClosing') this.closed = true;
    if (this.m !== 'clearKeepsQueued') {
      for (const p of this.queue) this.settle(p.id, 'rejected', CLEARED);
      this.queue = [];
    }
    this.world.spawn(
      this.clearGen(),
      () => this.world.settle(h, 'resolved'),
      (e) => {
        const own = reasonOf(e);
        const why = this.m === 'ownWriteReason' ? own : (this.failure ?? own);
        this.world.settle(
          h,
          'rejected',
          this.m === 'wrongClearReason' ? 'wrong reason' : why,
        );
      },
    );
    return h;
  }

  private *clearGen(): Gen<void> {
    yield {
      kind: 'wait',
      ready: () =>
        (this.m === 'clearNoWaitWhenFailed' && this.failure !== null) ||
        (this.inflight.length === 0 &&
          (this.compacting === 0 || this.m === 'clearNoWaitCompaction')),
    };
    const seq =
      this.m === 'clearAtDurable'
        ? this.durableSeq
        : this.m === 'clearAtMaxAttempted'
          ? this.maxAttempted
          : this.maxAttempted + (this.m === 'clearTwoAbove' ? 2 : 1);
    const id = this.world.mint();
    try {
      yield* this.port.snapshot(
        seq,
        this.m === 'clearToEmpty' ? [] : this.opts.initial,
        { id, covers: null },
        this.m !== 'clearSkipsHead',
      );
    } catch (e) {
      this.fail(reasonOf(e));
      throw e;
    }
    this.snapSeq = seq;
    this.snapId = id;
    this.dur = this.opts.initial;
    this.durableSeq = seq;
    this.maxAttempted = Math.max(this.maxAttempted, seq);
    try {
      yield* this.port.prune(seq);
    } catch {
      // a rejected prune leaves keys below the snapshot, which load ignores
    }
  }
}

describe('MODEL journal: smoke', () => {
  it('records, lands, and loads back in order', () => {
    const w = new World();
    const j = new Journal(w, CLEAN);
    j.load();
    w.drain();
    const t1 = j.record([1]);
    const t2 = j.record([2, 3]);
    w.drain();
    expect([t1.status, t2.status]).toEqual(['resolved', 'resolved']);
    j.compact();
    j.record([4]);
    w.drain();
    const h = new Journal(w, CLEAN).load();
    w.drain();
    expect(h.value).toEqual([1, 2, 3, 4]);
  });
});

type Law =
  | 'start'
  | 'stale'
  | 'head'
  | 'order'
  | 'groups'
  | 'release'
  | 'failure'
  | 'load'
  | 'prefix'
  | 'compaction'
  | 'clear';
type Shape =
  | 'appendRejectedBefore'
  | 'appendRejectedAfter'
  | 'snapshotRejected'
  | 'pruneRejected'
  | 'recordedWhileInFlight'
  | 'multiGroupBatch'
  | 'compactDuringAppend'
  | 'clearWaitsForAppend'
  | 'clearWaitsForCompaction'
  | 'clearAfterFailure'
  | 'clearAfterFailureWaits'
  | 'crashMidCompaction'
  | 'leftoversAtLoad'
  | 'clearLanded'
  | 'crashDuringLoad'
  | 'recordWhileLoading'
  | 'emptyGroup'
  | 'rejectedAfterFailure'
  | 'landedNotResumed'
  | 'laterSessionCrashMidWrite'
  | 'snapshotAfterPrune'
  | 'compactRefused'
  | 'compactRejected'
  | 'appendRejectedLate'
  | 'lateLanded'
  | 'lateInLaterSession'
  | 'lateSnapshotLanded'
  | 'lateBelowClear'
  | 'lateBatchLoaded'
  | 'loadedFirstBatchNamingSnapshot'
  | 'loadedFirstBatchNamingCovered'
  | 'headRejected'
  | 'crashBetweenSnapshotAndHead'
  | 'crashBetweenHeadAndPrune'
  | 'loadedSnapshotAboveHead'
  | 'loadedSnapshotAtHead'
  | 'loadedStaleHeadOnly';

class Findings {
  readonly broken = new Map<Law, string>();
  readonly reached = new Set<Shape>();
  /** Loads refused with per-key order broken, and wrong loads in a shape load cannot see, by shape. */
  refused = 0;
  readonly unseen = new Map<string, number>();
  constructor(readonly seed: number) {}
  fail(law: Law, at: string) {
    if (!this.broken.has(law)) this.broken.set(law, `seed ${this.seed}: ${at}`);
  }
}

/*
 * Everything below checks the model from the outside. It reads the schedule (the calls it made, the
 * storage requests the world answered and how, the store) and what was delivered (how each returned
 * promise settled, `durable()`, `failed()`), never the journal's own fields. Keys and stored values
 * are parsed here with code of its own.
 */
const keySeq = (key: string): number | null => {
  const m = /^j:(\d+)$/.exec(key);
  return m ? Number(m[1]) : null;
};
const batchSeqsIn = (store: ReadonlyMap<string, unknown>) =>
  [...store.keys()].map(keySeq).filter((s): s is number => s !== null);
type StoredSnap = {
  seq: number;
  state: Rec[];
  prunedBelow: number;
  id: string;
  covers: string | null;
};
type StoredBatch = {
  records: Rec[];
  id: string;
  prev: string | null;
  snap: number;
};
type StoredHead = { v: number; seq: number };

/** Store-wide facts across sessions, read from the answered storage requests. */
class StoreLedger {
  snapSeq: number | null = null;
  clearSeq = 0;
  /** The sessions whose clear snapshot landed, on time or late. */
  readonly clearEpochs = new Set<number>();
  /** Records of batches that landed after their write was rejected. */
  readonly lateRecords = new Set<Rec>();
  /** Every identity any write request carried, in any session. */
  readonly ids = new Set<unknown>();
  private readonly landed = new Map<number, readonly Rec[]>();
  private cursor = 0;
  constructor(
    private readonly w: World,
    private readonly out: Findings,
  ) {}

  /** Takes in every storage answer since the last call and returns them. */
  catchUp(): Answered[] {
    const fresh = this.w.answered.slice(this.cursor);
    this.cursor = this.w.answered.length;
    for (const a of fresh) this.see(a);
    return fresh;
  }

  private see(a: Answered) {
    if (
      a.kind === 'get' ||
      a.outcome === 'rejectBefore' ||
      a.outcome === 'rejectLate'
    )
      return;
    const seq = keySeq(a.key);
    if (a.key === HEAD) return;
    if (a.kind === 'set' && seq === null) {
      const s = (a.value as StoredSnap).seq;
      if (this.snapSeq !== null && s < this.snapSeq)
        this.out.fail('compaction', `snapshot lowered ${this.snapSeq} -> ${s}`);
      this.snapSeq = s;
      if (a.tag === 'clear') {
        this.clearSeq = s;
        this.clearEpochs.add(a.epoch);
      }
    } else if (a.kind === 'set' && seq !== null)
      this.landed.set(seq, (a.value as StoredBatch).records);
    else if (a.kind === 'del' && seq !== null) {
      if (this.snapSeq === null || this.snapSeq <= seq)
        this.out.fail(
          a.tag === 'clear' ? 'clear' : 'compaction',
          `deleted ${a.key} at or above the snapshot on storage (${this.snapSeq})`,
        );
    }
  }

  /** What storage holds, read as if no compaction ever ran. */
  view(): Rec[] {
    const out: Rec[] = [];
    for (let s = this.clearSeq + 1; this.landed.has(s); s++)
      out.push(...(this.landed.get(s) as Rec[]));
    return out;
  }
}

/** An independent reader of the store, with its own validation; it never calls the journal's fold. */
function oracleRead(
  store: ReadonlyMap<string, unknown>,
  f: Fold = APPEND,
): OracleView | 'unreadable' {
  const nat = (x: unknown, min: number) =>
    typeof x === 'number' &&
    x % 1 === 0 &&
    x >= min &&
    x <= Number.MAX_SAFE_INTEGER;
  const list = (raw: unknown, field: string): Rec[] | null => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      return null;
    const o = raw as Record<string, unknown>;
    const xs = o[field];
    return o['v'] === 1 &&
      Array.isArray(xs) &&
      xs.every((x) => nat(x, REC_MIN) && (x as number) <= REC_MAX)
      ? (xs as Rec[])
      : null;
  };
  const name = (x: unknown) => typeof x === 'string' && x.length > 0;
  const out: Rec[] = [];
  const ids = new Map<number, string>();
  let base: State = f.initial;
  let seq = 0;
  let floor = 1;
  let snapId: string | null = null;
  let covers: unknown = null;
  if (store.has('j:snap')) {
    const raw = store.get('j:snap') as Record<string, unknown>;
    const st = list(raw, 'state');
    if (!st || !nat(raw['seq'], 0) || !nat(raw['prunedBelow'], 1))
      return 'unreadable';
    if (!name(raw['id']) || !(raw['covers'] === null || name(raw['covers'])))
      return 'unreadable';
    base = st;
    seq = raw['seq'] as number;
    floor = raw['prunedBelow'] as number;
    snapId = raw['id'] as string;
    covers = raw['covers'];
  }
  const snapSeq = seq;
  let head: number | null = null;
  if (store.has('j:head')) {
    const raw = store.get('j:head');
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      return 'unreadable';
    const o = raw as Record<string, unknown>;
    if (o['v'] !== 1 || !nat(o['seq'], 0)) return 'unreadable';
    head = o['seq'] as number;
    if (head > snapSeq) return 'unreadable';
  }
  for (; store.has(`j:${seq + 1}`); seq++) {
    const raw = store.get(`j:${seq + 1}`) as Record<string, unknown>;
    const rs = list(raw, 'records');
    if (!rs || !name(raw['id']) || !nat(raw['snap'], 0)) return 'unreadable';
    if ((raw['snap'] as number) > snapSeq) return 'unreadable';
    const before =
      seq > snapSeq ? ids.get(seq) : raw['snap'] === snapSeq ? snapId : covers;
    if (raw['prev'] !== before) return 'unreadable';
    const veryFirst = seq + 1 === 1 && !store.has('j:snap');
    if (raw['prev'] === null && !veryFirst) return 'unreadable';
    ids.set(seq + 1, raw['id'] as string);
    out.push(...rs);
  }
  let state = base;
  for (const r of out) state = f.fold(state, r);
  return { state, recs: out, seq, floor, snapSeq, snapId, ids, head };
}
type OracleView = {
  state: State;
  /** The head's sequence number, or null when there is none. */
  head: number | null;
  /** The records of the batches read above the snapshot, in order. */
  recs: Rec[];
  /** The sequence number of the last batch read, or of the snapshot. */
  seq: number;
  floor: number;
  snapSeq: number;
  snapId: string | null;
  /** The identity of every batch read above the snapshot. */
  ids: ReadonlyMap<number, string>;
};

/** The keys whose current value a late write put there after a later operation (get, set or del) on that key. */
function overtakenKeys(answered: readonly Answered[]): Set<string> {
  const stale = new Set<string>();
  answered.forEach((a, i) => {
    if (a.kind === 'get' || a.outcome === 'rejectBefore') return;
    if (a.outcome === 'rejectLate') return;
    const late =
      a.outcome === 'landsLate' &&
      answered
        .slice((a.origin as number) + 1, i)
        .some((b) => b.key === a.key && b.outcome !== 'landsLate');
    if (late) stale.add(a.key);
    else stale.delete(a.key);
  });
  return stale;
}

/** The keys that a late write ever landed on after a later operation on that key. */
function everOvertaken(answered: readonly Answered[]): Set<string> {
  const keys = new Set<string>();
  answered.forEach((a, i) => {
    if (
      a.outcome === 'landsLate' &&
      answered
        .slice((a.origin as number) + 1, i)
        .some((b) => b.key === a.key && b.outcome !== 'landsLate')
    )
      keys.add(a.key);
  });
  return keys;
}

/** The sequence number of the last head write that landed, from the schedule; 0 when none did. */
function lastLandedHead(answered: readonly Answered[]): number {
  let head = 0;
  for (const a of answered)
    if (
      a.kind === 'set' &&
      a.key === HEAD &&
      (a.outcome === 'ok' ||
        a.outcome === 'rejectAfter' ||
        a.outcome === 'landsLate')
    )
      head = (a.value as StoredHead).seq;
  return head;
}

/**
 * The shapes in which a stale write leaves nothing load can check. A stale snapshot is witnessed when
 * the last head that landed is above it; load must refuse it, so `stale snapshot` must never be counted.
 * Not witnessed: the head is stale too; the head holds the stale snapshot's own sequence number (two
 * snapshots can share one when a session reuses the numbers of batches that never landed); or no head
 * above it ever landed (the snapshot it replaced was written by a write refused after it landed, its head
 * write was refused, or a crash fell between the two); or a refused clear lands late above the snapshot
 * on storage and above the head, after a later session reused its numbers. And the newest batch read is
 * itself stale with nothing after it to name it.
 */
function unseenShape(answered: readonly Answered[], read: OracleView) {
  const stale = overtakenKeys(answered);
  const head = lastLandedHead(answered);
  const lastSnapWrite = answered.findLast(
    (a) =>
      a.kind === 'set' &&
      a.key === SNAP &&
      a.outcome !== 'rejectBefore' &&
      a.outcome !== 'rejectLate',
  );
  const replaced = lastSnapWrite?.before?.get(SNAP) as StoredSnap | undefined;
  const clearForward =
    lastSnapWrite?.outcome === 'landsLate' &&
    lastSnapWrite.tag === 'clear' &&
    (replaced?.seq ?? 0) < read.snapSeq;
  if (stale.has(SNAP))
    return head > read.snapSeq
      ? 'stale snapshot'
      : stale.has(HEAD)
        ? 'stale snapshot under a stale head'
        : head === read.snapSeq && head > 0
          ? "stale snapshot at the head's number"
          : clearForward
            ? 'stale clear above the head'
            : 'stale snapshot with no head above it';
  if (read.seq > read.snapSeq && stale.has(batchKey(read.seq)))
    return 'stale newest batch';
  return null;
}

type Expect = 'accept' | 'notLoaded' | 'cleared' | 'failed';
type TicketRec = {
  readonly h: Handle;
  readonly records: readonly Rec[];
  readonly idx: number;
  readonly expect: Expect;
  readonly why: string | null;
  batch?: number;
  doomedBy?: 'cleared' | 'failed';
  seen?: boolean;
};
type BatchRec = {
  readonly tickets: TicketRec[];
  readonly records: readonly Rec[];
  outcome?: Outcome;
  done: boolean;
};
type CompactCall = {
  readonly h: Handle;
  readonly from: number;
  seen: boolean;
  readonly target: number;
  readonly refused: string | null;
};
const lawOf = (e: Expect): Law =>
  e === 'notLoaded'
    ? 'load'
    : e === 'cleared'
      ? 'clear'
      : e === 'failed'
        ? 'failure'
        : 'release';

/** Drives one journal through the world and checks every rule from the schedule and the results. */
class Session {
  readonly j: Journal;
  readonly F: Fold;
  loadH: Handle<State> | null = null;
  loaded = false;
  base: State;
  clearH: Handle | null = null;
  clearLanded = false;
  clearPruneRejected = false;
  readonly tickets: TicketRec[] = [];
  readonly epoch: number;
  private final = false;
  private failReason: string | null = null;
  private closed = false;
  private loadSeen = false;
  private clearFrom = 0;
  private clearSeen = false;
  private readonly refusedClears: { h: Handle; why: string; seen: boolean }[] =
    [];
  private window: TicketRec[] = [];
  private readonly turns: TicketRec[][] = [];
  private readonly byRecord = new Map<Rec, TicketRec>();
  private readonly batches = new Map<number, BatchRec>();
  private lastSeq = 0;
  private maxReq = 0;
  private expDurable: State;
  private expDurableSeq = 0;
  /** The ticket count when a tick ran with no append outstanding and records waiting; that tick had to start their batch. */
  private idleTickAt: number | null = null;
  private tickedIdle = false;
  /** The snapshot this session knows to be on storage (from its load, or its own compaction that landed), and batch identities. */
  private knownSnap = 0;
  private knownSnapId: string | null = null;
  private readonly batchIds = new Map<number, string>();
  private snapReq: StoredSnap | null = null;
  private floor = 1;
  /** One entry per compact() call that started a compaction or was refused; a call that joined adds none. */
  private readonly compactions: CompactCall[] = [];
  private readonly seenOps = new WeakSet<object>();
  private mustStart = false;
  private mustResolve: TicketRec[] = [];
  /** A compaction snapshot that landed and whose head write has not been answered yet. */
  private snapUnwitnessed = false;
  /** The head write that must follow the snapshot write that just landed. */
  private headDue: StoreOp | null = null;

  constructor(
    readonly w: World,
    private readonly cfg: Cfg,
    private readonly ledger: StoreLedger,
    private readonly out: Findings,
    private readonly prev: Session | null,
  ) {
    this.j = new Journal(w, cfg);
    this.F = foldOf(cfg);
    this.base = this.expDurable = this.F.initial;
    this.epoch = w.epoch;
  }

  /** The reason a refused call must carry, from the schedule alone: 'not loaded', 'cleared', then the failure. */
  private refusal(): string | null {
    return !this.loaded
      ? NOT_LOADED
      : this.closed
        ? CLEARED
        : this.final
          ? this.failReason
          : null;
  }

  load() {
    this.loadH = this.w.as('load', () => this.j.load());
    this.after();
  }

  record(records: readonly Rec[], turn?: TicketRec[]) {
    const expect: Expect = !this.loaded
      ? 'notLoaded'
      : this.closed
        ? 'cleared'
        : this.final
          ? 'failed'
          : 'accept';
    if (this.loadH?.status === 'pending')
      this.out.reached.add('recordWhileLoading');
    const why =
      expect === 'notLoaded'
        ? NOT_LOADED
        : expect === 'cleared'
          ? CLEARED
          : expect === 'failed'
            ? this.failReason
            : null;
    const h = this.w.as('record', () => this.j.record(records));
    const t: TicketRec = { h, records, idx: this.tickets.length, expect, why };
    this.tickets.push(t);
    for (const r of records) this.byRecord.set(r, t);
    if (expect === 'accept') {
      if (this.outstanding()) this.out.reached.add('recordedWhileInFlight');
      this.window.push(t);
    }
    turn?.push(t);
    this.after();
  }

  turn(groups: readonly (readonly Rec[])[]) {
    const ts: TicketRec[] = [];
    for (const g of groups) this.record(g, ts);
    this.turns.push(ts);
  }

  compact() {
    const refused = this.refusal();
    const running = this.compactions.find(
      (c) => c.refused === null && c.h.status === 'pending',
    );
    const h = this.w.as('compact', () => this.j.compact());
    if (refused === null && running && h !== running.h)
      this.out.fail('compaction', 'compact() while one ran did not join it');
    if (refused === null && !running && this.compactions.some((c) => c.h === h))
      this.out.fail(
        'compaction',
        'compact() handed back a finished compaction',
      );
    if (refused !== null) this.out.reached.add('compactRefused');
    if (refused !== null || h !== running?.h)
      this.compactions.push({
        h,
        from: this.w.answered.length,
        seen: false,
        target: this.expDurableSeq,
        refused,
      });
    this.after();
  }

  clear() {
    const accepted = this.loaded && !this.closed;
    if (accepted) {
      if (this.final) this.out.reached.add('clearAfterFailure');
      if (this.final && (this.outstanding() || this.liveCompactions()))
        this.out.reached.add('clearAfterFailureWaits');
      if (this.outstanding()) this.out.reached.add('clearWaitsForAppend');
      if (this.liveCompactions())
        this.out.reached.add('clearWaitsForCompaction');
    }
    const h = this.w.as('clear', () => this.j.clear());
    if (!accepted)
      this.refusedClears.push({
        h,
        why: this.loaded ? CLEARED : NOT_LOADED,
        seen: false,
      });
    else {
      this.clearH = h;
      this.clearFrom = this.w.answered.length;
      this.closed = true;
      for (const t of this.window) t.doomedBy ??= 'cleared';
      this.window = [];
      this.idleTickAt = null;
    }
    this.after();
  }

  step(p: Proc, outcome: Outcome = 'ok') {
    const op = p.op as StoreOp;
    const io = op.kind === 'set' || op.kind === 'del';
    if (
      op.kind === 'tick' &&
      this.window.length &&
      !this.outstanding() &&
      !this.final &&
      !this.closed
    ) {
      this.idleTickAt ??= this.tickets.length;
      this.tickedIdle = true;
    }
    this.w.step(
      p,
      !io
        ? 'ok'
        : outcome === 'rejectLate' && op.kind !== 'set'
          ? 'rejectAfter'
          : outcome,
    );
    if (op.kind === 'resume') this.onResume(op, p.tag);
    if (
      op.kind === 'resume' &&
      op.after === 'set' &&
      op.key === SNAP &&
      op.error === null
    )
      this.expectHead(p);
    this.after();
  }

  /** After a snapshot write landed and resolved, the same process's next request writes the head holding it. */
  private expectHead(p: Proc) {
    const snap = this.w.answered.findLast(
      (a) =>
        a.key === SNAP &&
        a.kind === 'set' &&
        a.epoch === this.epoch &&
        a.tag === p.tag &&
        a.outcome !== 'landsLate',
    );
    const next = p.op;
    const seq = (snap?.value as StoredSnap | undefined)?.seq;
    if (
      next?.kind !== 'set' ||
      next.key !== HEAD ||
      (next.value as StoredHead).seq !== seq
    )
      return this.out.fail(
        'head',
        `after snapshot ${seq} landed (${p.tag}), the next request is not the head holding it`,
      );
    this.headDue = next;
  }

  drain() {
    for (let i = 0; i < 10_000; i++) {
      const r = this.w.runnable();
      if (!r.length) return;
      this.step(r[0]);
    }
    throw new Error('drain did not settle');
  }

  private outstanding(except?: number) {
    for (const [seq, b] of this.batches)
      if (!b.done && seq !== except) return true;
    return false;
  }
  private liveCompactions() {
    return this.w.live().filter((p) => p.tag === 'compact').length;
  }

  private onResume(op: StoreOp & { kind: 'resume' }, tag: Tag) {
    const seq = keySeq(op.key);
    if (
      op.after === 'set' &&
      op.key === SNAP &&
      op.error === null &&
      tag === 'compact'
    )
      this.snapUnwitnessed = true;
    if (op.after === 'set' && op.key === HEAD && this.snapUnwitnessed) {
      this.snapUnwitnessed = false;
      if (op.error === null && this.snapReq) {
        this.knownSnap = this.snapReq.seq;
        this.knownSnapId = this.snapReq.id;
      }
    }
    if (op.after === 'set' && seq !== null) {
      const b = this.batches.get(seq);
      if (!b) return;
      b.done = true;
      if (op.error !== null) return this.goFinal(op.error);
      this.expDurable = runFold(this.F, this.expDurable, b.records);
      this.expDurableSeq = Math.max(this.expDurableSeq, seq);
      if (this.final) return;
      this.mustResolve.push(...b.tickets);
      if (this.window.length && !this.closed) this.mustStart = true;
    } else if (op.after === 'set' && op.error !== null) this.goFinal(op.error);
  }

  /** The first rejected append or snapshot the journal heard of; its reason is the one storage gave. */
  private goFinal(reason: string) {
    if (this.final) return;
    this.final = true;
    this.failReason = reason;
    for (const t of this.tickets)
      if (t.expect === 'accept' && t.h.status !== 'resolved')
        t.doomedBy ??= 'failed';
    this.window = [];
    this.idleTickAt = null;
  }

  private after() {
    for (const a of this.ledger.catchUp()) this.onAnswered(a);
    this.scanRequests();
    if (this.tickedIdle && this.idleTickAt !== null)
      this.out.fail(
        'start',
        'records waited past a tick that ran with no append outstanding',
      );
    this.tickedIdle = false;
    if (this.mustStart)
      this.out.fail(
        'order',
        'the next batch did not start when the previous append landed',
      );
    this.mustStart = false;
    this.poll();
    for (const t of this.mustResolve)
      if (t.h.status !== 'resolved')
        this.out.fail(
          'release',
          `record ${t.records} was not resolved when its batch landed`,
        );
    this.mustResolve = [];
    const head = this.w.store.get(HEAD) as StoredHead | undefined;
    const snap = this.w.store.get(SNAP) as StoredSnap | undefined;
    if (this.w.perKeyOrder && head && head.seq > (snap?.seq ?? 0))
      this.out.fail(
        'head',
        `the head holds ${head.seq}, the snapshot on storage is ${snap?.seq}`,
      );
    this.checkLive();
    if (!this.w.runnable().length) this.quiescent();
  }

  private onAnswered(a: Answered) {
    const seq = keySeq(a.key);
    if (a.outcome === 'landsLate') return this.onLateLanding(a, seq);
    if (
      this.loadH?.status === 'rejected' &&
      a.epoch === this.epoch &&
      a.kind !== 'get'
    )
      this.out.fail('stale', `wrote ${a.key} over a store load refused`);
    if (a.kind === 'set' && seq !== null) {
      const b = this.batches.get(seq);
      if (b) b.outcome = a.outcome;
      if (a.outcome !== 'ok')
        this.out.reached.add(
          a.outcome === 'rejectBefore'
            ? 'appendRejectedBefore'
            : a.outcome === 'rejectAfter'
              ? 'appendRejectedAfter'
              : 'appendRejectedLate',
        );
    } else if (a.kind === 'set' && a.key === HEAD) {
      if (a.outcome !== 'ok') this.out.reached.add('headRejected');
    } else if (a.kind === 'set') {
      if (a.outcome !== 'ok') this.out.reached.add('snapshotRejected');
      if (
        a.tag === 'clear' &&
        (a.outcome === 'ok' || a.outcome === 'rejectAfter')
      ) {
        this.clearLanded = true;
        this.out.reached.add('clearLanded');
      }
    } else if (a.kind === 'del') {
      if (a.outcome !== 'ok') {
        this.out.reached.add('pruneRejected');
        if (a.tag === 'clear') this.clearPruneRejected = true;
      } else if (seq === this.floor) this.floor++;
    }
  }

  /**
   * A write rejected earlier lands now, maybe in a later session. Unless it is a clear's snapshot (about
   * which a rejected clear makes no claim), what a load would return may only grow, the store stays
   * readable, a landing at or below the stored snapshot changes nothing, and nothing was released from it.
   */
  private onLateLanding(a: Answered, seq: number | null) {
    this.out.reached.add('lateLanded');
    if (a.epoch < this.epoch) this.out.reached.add('lateInLaterSession');
    if (a.tag === 'clear') return;
    const before = a.before as ReadonlyMap<string, unknown>;
    const was = oracleRead(before, this.F);
    const now = oracleRead(a.after as ReadonlyMap<string, unknown>, this.F);
    if (a.key === SNAP) this.out.reached.add('lateSnapshotLanded');
    if (was === 'unreadable') return;
    if (now === 'unreadable')
      return this.out.fail(
        'prefix',
        `the late write ${a.key} made the store unreadable`,
      );
    const grows = now.recs.some((_, i) =>
      sameList(runFold(this.F, was.state, now.recs.slice(i)), now.state),
    );
    if (!grows && !sameList(was.state, now.state))
      this.out.fail(
        'prefix',
        `the late write ${a.key} changed a load from ${was.state} to ${now.state}`,
      );
    if (seq === null) return;
    for (const r of (a.value as StoredBatch).records)
      this.ledger.lateRecords.add(r);
    const snap = before.get(SNAP) as StoredSnap | undefined;
    if (snap && seq <= snap.seq) {
      if (snap.seq === this.ledger.clearSeq && !snap.state.length)
        this.out.reached.add('lateBelowClear');
      if (!sameList(was.state, now.state))
        this.out.fail(
          'clear',
          `the late batch ${seq} below the snapshot came back`,
        );
    }
    const owner =
      a.epoch === this.epoch
        ? this
        : this.prev?.epoch === a.epoch
          ? this.prev
          : null;
    for (const r of (a.value as StoredBatch).records)
      if (owner?.byRecord.get(r)?.h.status === 'resolved')
        this.out.fail(
          'release',
          `record ${r} was released from a batch whose write rejected`,
        );
  }

  private scanRequests() {
    for (const p of this.w.live()) {
      const op = p.op;
      if (!op || this.seenOps.has(op)) continue;
      this.seenOps.add(op);
      if (op.kind !== 'set') continue;
      const seq = keySeq(op.key);
      if ((op.value as { v?: unknown }).v !== 1)
        this.out.fail('load', `${op.key} written without the format version`);
      if (op.key === HEAD) {
        this.onHeadRequest(op, op.value as StoredHead);
        continue;
      }
      const id = (op.value as { id?: unknown }).id;
      if (!isId(id) || this.ledger.ids.has(id))
        this.out.fail(
          'stale',
          `${op.key} written with identity ${id}, not a fresh one`,
        );
      this.ledger.ids.add(id);
      if (seq !== null) this.onBatchRequest(seq, op.value as StoredBatch);
      else this.onSnapRequest(p.tag, op.value as StoredSnap);
    }
  }

  /**
   * A head request: a snapshot at or above it was written before it (from the schedule), and it is the
   * one due after the snapshot that just landed.
   */
  private onHeadRequest(op: StoreOp, v: StoredHead) {
    const written = this.w.answered.some(
      (a) =>
        a.kind === 'set' &&
        a.key === SNAP &&
        a.outcome !== 'rejectBefore' &&
        a.outcome !== 'rejectLate' &&
        (a.value as StoredSnap).seq >= v.seq,
    );
    if (!written)
      this.out.fail(
        'head',
        `head ${v.seq} written before any snapshot at or above it`,
      );
    if (op !== this.headDue)
      this.out.fail('head', `head ${v.seq} written, not after its snapshot`);
  }

  private onBatchRequest(seq: number, v: StoredBatch) {
    const { records } = v;
    const pred =
      seq - 1 === this.knownSnap
        ? this.knownSnapId
        : this.batchIds.get(seq - 1);
    if (v.snap !== this.knownSnap)
      this.out.fail(
        'stale',
        `batch ${seq} names snapshot ${v.snap}, the current one is ${this.knownSnap}`,
      );
    if (v.prev !== pred)
      this.out.fail(
        'stale',
        `batch ${seq} names ${v.prev} before it, the predecessor is ${pred}`,
      );
    this.batchIds.set(seq, v.id);
    if (!this.loaded) this.out.fail('load', 'a batch was appended before load');
    if (this.final) this.out.fail('failure', 'appended after failure');
    if (this.closed) this.out.fail('clear', 'appended after clear');
    if (seq !== this.lastSeq + 1)
      this.out.fail('order', `batch ${seq} after ${this.lastSeq}`);
    if (this.outstanding(seq)) this.out.fail('order', 'two appends in flight');
    const touched = new Set<TicketRec>();
    for (const r of records) {
      const t = this.byRecord.get(r);
      if (t) touched.add(t);
    }
    for (const t of touched)
      if (t.batch !== undefined || !t.records.every((r) => records.includes(r)))
        this.out.fail('groups', `group ${t.records} split across batches`);
    const want = this.window.flatMap((t) => t.records);
    if (!sameList(records, want))
      this.out.fail(
        'order',
        `batch ${seq} holds ${records}, recorded since the last batch: ${want}`,
      );
    const cut = this.idleTickAt;
    if (cut !== null)
      for (const r of records) {
        const t = this.byRecord.get(r);
        if (t && t.idx >= cut)
          this.out.fail(
            'start',
            `batch ${seq} holds record ${r}, submitted after the tick that had to start it`,
          );
      }
    this.idleTickAt = null;
    if (this.window.length > 1) this.out.reached.add('multiGroupBatch');
    for (const t of this.window) if (!t.records.length) touched.add(t);
    for (const t of touched) t.batch = seq;
    this.batches.set(seq, { tickets: [...touched], records, done: false });
    this.window = [];
    this.lastSeq = Math.max(this.lastSeq, seq);
    this.maxReq = Math.max(this.maxReq, seq);
    this.mustStart = false;
  }

  private onSnapRequest(tag: Tag, v: StoredSnap) {
    if (v.prunedBelow < this.floor)
      this.out.fail(
        'compaction',
        `snapshot records floor ${v.prunedBelow}, pruning had reached ${this.floor}`,
      );
    for (const s of batchSeqsIn(this.w.store))
      if (s < v.prunedBelow)
        this.out.fail(
          'compaction',
          `snapshot records floor ${v.prunedBelow} above the live key ${s}`,
        );
    if (this.floor > 1) this.out.reached.add('snapshotAfterPrune');
    const covers = tag === 'compact' ? this.batchIds.get(v.seq) : null;
    if (v.covers !== covers)
      this.out.fail(
        'stale',
        `snapshot ${v.seq} names ${v.covers} as the batch it covers, not ${covers}`,
      );
    if (tag === 'compact') {
      this.snapReq = v;
      if (v.seq !== this.expDurableSeq)
        this.out.fail(
          'compaction',
          `snapshot at ${v.seq}, last closed batch is ${this.expDurableSeq}`,
        );
      if (!sameList(v.state, this.expDurable))
        this.out.fail(
          'compaction',
          `snapshot of ${v.state}, durable is ${this.expDurable}`,
        );
      if (this.outstanding()) this.out.reached.add('compactDuringAppend');
      return;
    }
    if (!this.clearH)
      this.out.fail('clear', 'clear wrote without a loaded journal');
    const top = Math.max(this.maxReq, ...batchSeqsIn(this.w.store));
    if (!(v.seq > top))
      this.out.fail(
        'clear',
        `clear snapshot at ${v.seq}, not above attempted batch ${top}`,
      );
    if (!sameList(v.state, this.F.initial))
      this.out.fail('clear', 'the clear snapshot is not the initial state');
    if (this.outstanding() || this.liveCompactions())
      this.out.fail(
        'clear',
        'clear wrote its snapshot while an append or a compaction ran',
      );
  }

  private poll() {
    const lh = this.loadH;
    if (lh && lh.status !== 'pending' && !this.loadSeen) {
      this.loadSeen = true;
      this.onLoadSettled(lh);
    }
    for (const t of this.tickets)
      if (!t.seen && t.h.status !== 'pending') {
        t.seen = true;
        this.onTicketSettled(t);
      }
    for (const c of this.compactions)
      if (!c.seen && c.h.status !== 'pending') {
        c.seen = true;
        this.onCompactionSettled(c);
      }
    for (const c of this.refusedClears)
      if (!c.seen && c.h.status !== 'pending') {
        c.seen = true;
        this.expectSettled('clear', 'clear', c.h, c.why);
      }
    const ch = this.clearH;
    if (ch && ch.status !== 'pending' && !this.clearSeen) {
      this.clearSeen = true;
      const own = this.ownSnapshot('clear', this.clearFrom);
      if (!own)
        return this.out.fail('clear', 'clear settled without its snapshot');
      const head = this.ownHead('clear', this.clearFrom);
      this.expectSettled('clear', 'clear', ch, this.writeRefusal(own, head));
    }
  }

  /** The snapshot write a compaction or clear made, as storage answered it in this session. */
  private ownSnapshot(tag: Tag, from: number): Answered | undefined {
    return this.w.answered
      .slice(from)
      .find(
        (a) =>
          a.tag === tag &&
          a.kind === 'set' &&
          a.key === SNAP &&
          a.epoch === this.epoch &&
          a.outcome !== 'landsLate',
      );
  }

  /** The first head write a compaction or clear made after `from`, as storage answered it in this session. */
  private ownHead(tag: Tag, from: number): Answered | undefined {
    return this.w.answered
      .slice(from)
      .find(
        (a) =>
          a.tag === tag &&
          a.kind === 'set' &&
          a.key === HEAD &&
          a.epoch === this.epoch &&
          a.outcome !== 'landsLate',
      );
  }

  /**
   * The reason a compact() or clear() must reject with when its own writes were answered this way, or
   * null. A refused head write counts as its own write.
   */
  private writeRefusal(
    own: Answered | undefined,
    head?: Answered,
  ): string | null {
    const refused =
      own && own.outcome !== 'ok'
        ? own
        : own && head && head.outcome !== 'ok'
          ? head
          : null;
    if (!refused) return null;
    return this.failReason ?? (refused.reason as string);
  }

  /** `why` null: must have resolved; otherwise must have rejected with exactly `why`. */
  private expectSettled(law: Law, what: string, h: Handle, why: string | null) {
    if (why === null && h.status !== 'resolved')
      this.out.fail(law, `${what} rejected with ${h.reason}, had to resolve`);
    if (why !== null && (h.status !== 'rejected' || h.reason !== why))
      this.out.fail(
        law,
        `${what} ${h.status} with ${h.reason}, had to reject with ${why}`,
      );
  }

  private onCompactionSettled(c: CompactCall) {
    if (c.refused !== null)
      return this.expectSettled('compaction', 'compact()', c.h, c.refused);
    const own = this.ownSnapshot('compact', c.from);
    const why = this.writeRefusal(own, this.ownHead('compact', c.from));
    if (why !== null) this.out.reached.add('compactRejected');
    this.expectSettled('compaction', 'compact()', c.h, why);
    if (c.h.status !== 'resolved') return;
    const stored = this.ledger.snapSeq ?? 0;
    if (stored < c.target)
      this.out.fail(
        'compaction',
        `compact() resolved with the snapshot at ${stored}, below the closed batch ${c.target}`,
      );
    this.checkPruned(c.from);
  }

  /**
   * The store as this session's load read it, from the answered gets. With per-key order every late write
   * to a key lands or is dropped before its get, so this is the store itself; without it a write can land
   * between the reads and the settlement, and only what was read counts.
   */
  private storeAsRead(): ReadonlyMap<string, unknown> {
    if (this.w.perKeyOrder) return this.w.store;
    const seen = new Map<string, unknown>();
    for (const a of this.w.answered)
      if (a.kind === 'get' && a.tag === 'load' && a.epoch === this.epoch)
        if (a.value !== undefined) seen.set(a.key, a.value);
    return seen;
  }

  private onLoadSettled(h: Handle<State>) {
    const truth = oracleRead(this.storeAsRead(), this.F);
    const ever = everOvertaken(this.w.answered);
    const staleHeadOnly = ever.size > 0 && [...ever].every((k) => k === HEAD);
    if (h.status === 'rejected') {
      if (h.reason !== UNREADABLE)
        this.out.fail('load', `load rejected with ${h.reason}`);
      if (truth !== 'unreadable')
        this.out.fail('load', 'a readable store failed to load');
      if (this.w.perKeyOrder)
        this.out.fail('stale', 'refused a store that per-key order can reach');
      else if (staleHeadOnly)
        this.out.fail(
          'stale',
          'a stale head, the only stale write, made load refuse',
        );
      else this.out.refused++;
      return;
    }
    if (truth === 'unreadable')
      return this.out.fail('load', 'loaded a store it cannot read');
    const x = h.value as State;
    if (!sameList(x, truth.state))
      this.out.fail('load', `loaded ${x}, storage holds ${truth.state}`);
    const view = runFold(this.F, this.F.initial, this.ledger.view());
    if (!sameList(x, view))
      this.out.fail(
        'compaction',
        `loaded ${x}, without compaction storage holds ${view}`,
      );
    this.loaded = true;
    this.base = this.expDurable = truth.state;
    this.lastSeq = this.maxReq = this.expDurableSeq = truth.seq;
    this.floor = truth.floor;
    this.knownSnap = truth.snapSeq;
    this.knownSnapId = truth.snapId;
    for (const [s, id] of truth.ids) this.batchIds.set(s, id);
    const top = this.ledger.snapSeq;
    if (top !== null && batchSeqsIn(this.w.store).some((s) => s <= top))
      this.out.reached.add('leftoversAtLoad');
    if (x.some((r) => this.ledger.lateRecords.has(r)))
      this.out.reached.add('lateBatchLoaded');
    const first = this.storeAsRead().get(batchKey(truth.snapSeq + 1)) as
      | StoredBatch
      | undefined;
    if (first && truth.snapSeq > 0)
      this.out.reached.add(
        first.snap === truth.snapSeq
          ? 'loadedFirstBatchNamingSnapshot'
          : 'loadedFirstBatchNamingCovered',
      );
    if (truth.snapSeq > 0)
      this.out.reached.add(
        truth.head === truth.snapSeq
          ? 'loadedSnapshotAtHead'
          : 'loadedSnapshotAboveHead',
      );
    if (staleHeadOnly) this.out.reached.add('loadedStaleHeadOnly');
    if (!this.prev) return;
    this.checkReload(this.prev, x);
    if (this.w.perKeyOrder) return;
    const wrong = this.reloadProblems(this.prev, x);
    if (!wrong.length) return;
    if (staleHeadOnly)
      return this.out.fail(
        'stale',
        `a stale head, the only stale write, let load return a wrong value: ${wrong[0][1]}`,
      );
    const shape = unseenShape(this.w.answered, truth);
    if (shape)
      this.out.unseen.set(shape, (this.out.unseen.get(shape) ?? 0) + 1);
    else
      this.out.fail(
        'stale',
        `load resolved, ${wrong[0][1]}, in no shape load cannot see`,
      );
  }

  /** What this load must show, given what the last loaded session did. */
  private checkReload(prev: Session, x: State) {
    for (const [law, at] of this.reloadProblems(prev, x))
      this.out.fail(law, at);
    if (prev.clearH?.status === 'resolved' && !prev.clearPruneRejected)
      for (const s of batchSeqsIn(this.w.store))
        this.out.fail('clear', `batch key ${s} left after clear`);
  }

  /** How the loaded value breaks the prefix, group and clear rules, given what the last loaded session did. */
  reloadProblems(prev: Session, x: State): [Law, string][] {
    const F = this.F;
    if (prev.clearLanded || this.ledger.clearEpochs.has(prev.epoch))
      return sameList(x, F.initial)
        ? []
        : [['clear', `loaded ${x} after a clear landed`]];
    const found: [Law, string][] = [];
    const flat = prev.tickets
      .filter((t) => t.expect === 'accept')
      .flatMap((t) => t.records);
    let k = sameList(x, prev.base) ? 0 : -1;
    for (let i = 0, s = prev.base; i < flat.length && k < 0; i++) {
      s = F.fold(s, flat[i]);
      if (sameList(x, s)) k = i + 1;
    }
    if (k < 0)
      found.push([
        'prefix',
        `loaded ${x}, not the fold of a prefix of ${flat} over ${prev.base}`,
      ]);
    const have = new Set(k < 0 ? x : flat.slice(0, k));
    for (const t of prev.tickets) {
      const n = t.records.filter((r) => have.has(r)).length;
      if (t.h.status === 'resolved' && n < t.records.length)
        found.push(['prefix', `released record ${t.records} lost`]);
      if (n > 0 && n < t.records.length)
        found.push(['groups', `group ${t.records} partly on storage`]);
    }
    return found;
  }

  private onTicketSettled(t: TicketRec) {
    const { h } = t;
    if (h.status === 'resolved') {
      if (t.expect !== 'accept')
        return this.out.fail(
          lawOf(t.expect),
          `record ${t.records} resolved though it had to reject`,
        );
      if (t.doomedBy)
        return this.out.fail(
          lawOf(t.doomedBy),
          `record ${t.records} resolved after ${t.doomedBy === 'failed' ? 'failure' : 'clear'}`,
        );
      const b = t.batch === undefined ? undefined : this.batches.get(t.batch);
      if (!b || !b.done || b.outcome !== 'ok')
        this.out.fail(
          'release',
          `record ${t.records} resolved before its batch landed`,
        );
      for (const u of this.tickets)
        if (
          u.idx < t.idx &&
          u.expect === 'accept' &&
          (u.h.status === 'pending' ||
            (u.h.status === 'resolved' && u.h.at > h.at))
        )
          this.out.fail('release', 'resolved out of order');
      if (!t.records.length) this.out.reached.add('emptyGroup');
      return;
    }
    if (t.expect === 'accept' && !t.doomedBy)
      return this.out.fail(
        'release',
        `record ${t.records} rejected while the journal was in service`,
      );
    const want =
      t.doomedBy === 'cleared'
        ? CLEARED
        : t.doomedBy === 'failed'
          ? this.failReason
          : t.why;
    if (h.reason !== want)
      this.out.fail(
        lawOf(t.doomedBy ?? t.expect),
        `record rejected with ${h.reason}, expected ${want}`,
      );
    if (t.expect === 'failed') this.out.reached.add('rejectedAfterFailure');
  }

  private checkPruned(from: number) {
    const dels = this.w.answered
      .slice(from)
      .filter((a) => a.tag === 'compact' && a.kind === 'del');
    if (dels.some((a) => a.outcome !== 'ok')) return;
    const top = this.ledger.snapSeq ?? 0;
    for (const s of batchSeqsIn(this.w.store))
      if (s < top)
        this.out.fail(
          'compaction',
          `batch key ${s} below snapshot ${top} survived a completed compaction`,
        );
  }

  private checkLive() {
    if (this.loaded && !this.final && !this.closed) {
      const d = this.j.durable();
      if (!sameList(d, this.expDurable))
        this.out.fail('compaction', `durable() ${d} != ${this.expDurable}`);
    }
    const failed = this.j.failed();
    if (this.final && failed !== this.failReason)
      this.out.fail(
        'failure',
        `failed() is ${failed}, storage refused with ${this.failReason}`,
      );
    if (this.loaded && !this.final && failed !== null)
      this.out.fail(
        'failure',
        `failed on a rejection that is not final: ${failed}`,
      );
    if (this.liveCompactions() > 1)
      this.out.fail('compaction', 'two compactions run');
  }

  /** Nothing can move: every promise handed out must have settled. */
  private quiescent() {
    for (const t of this.tickets)
      if (t.h.status === 'pending')
        this.out.fail(
          lawOf(t.doomedBy ?? t.expect),
          `record ${t.records} never settled`,
        );
    if (this.loadH?.status === 'pending')
      this.out.fail('load', 'load never settled');
    for (const c of this.compactions)
      if (c.h.status === 'pending')
        this.out.fail('compaction', 'compaction never settled');
    for (const h of [this.clearH, ...this.refusedClears.map((c) => c.h)])
      if (h?.status === 'pending')
        this.out.fail('clear', 'clear never settled');
  }

  /** The crash point: checks what only the whole session shows. */
  end() {
    for (const ts of this.turns) {
      const live = ts.filter((t) => t.expect === 'accept' && !t.doomedBy);
      if (new Set(live.map((t) => t.batch)).size > 1)
        this.out.fail('order', 'records of one turn split across batches');
    }
    if (this.liveCompactions()) this.out.reached.add('crashMidCompaction');
    if (this.loadH?.status === 'pending')
      this.out.reached.add('crashDuringLoad');
    for (const b of this.batches.values())
      if (b.outcome !== undefined && !b.done)
        this.out.reached.add('landedNotResumed');
    if (this.prev && this.w.live().some((p) => p.op?.kind === 'resume'))
      this.out.reached.add('laterSessionCrashMidWrite');
    for (const p of this.w.live()) {
      const op = p.op;
      if (
        (op?.kind === 'resume' && op.key === SNAP && op.error === null) ||
        (op !== null && op === this.headDue)
      )
        this.out.reached.add('crashBetweenSnapshotAndHead');
      if (op?.kind === 'resume' && op.key === HEAD)
        this.out.reached.add('crashBetweenHeadAndPrune');
    }
  }

  /** A write that was rejected earlier lands now. */
  land(l: Late) {
    this.w.land(l);
    this.after();
  }

  /** Runs the load's reads to their end. */
  finishLoad() {
    for (let p = this.w.live().find((q) => q.tag === 'load'); p;) {
      this.step(p);
      p = this.w.live().find((q) => q.tag === 'load');
    }
  }
}

const rngOf = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pickOf =
  (rng: () => number) =>
  <T>(xs: readonly T[]): T =>
    xs[Math.floor(rng() * xs.length)];

type RunOpts = {
  crash?: { session: number; at: number };
  sessions?: number;
  rejectRate?: number;
  /** A late write may land after a later operation on its key. */
  overtake?: boolean;
  /** Half the head writes the schedule answers are refused; half the compactions run to their end and compact() is called again. */
  headRefused?: boolean;
};

function run(cfg: Cfg, seed: number, opts: RunOpts = {}): Findings {
  const rng = rngOf(seed);
  const pick = pickOf(rng);
  const out = new Findings(seed);
  const w = new World();
  w.lateLands = () => rng() < 0.5;
  w.perKeyOrder = !opts.overtake;
  const ledger = new StoreLedger(w, out);
  const rate = opts.rejectRate ?? pick([0, 0, 0.04, 0.12]);
  const sessions = opts.sessions ?? 3;
  let rec = 1;
  let prev: Session | null = null;
  const group = (n: number) => Array.from({ length: n }, () => rec++);
  const outcome = (): Outcome => {
    const x = rng();
    return x >= 3 * rate
      ? 'ok'
      : x < rate
        ? 'rejectBefore'
        : x < 2 * rate
          ? 'rejectAfter'
          : 'rejectLate';
  };

  const stepOne = (ses: Session, p: Proc) => {
    const refuseHead =
      opts.headRefused &&
      p.op?.kind === 'set' &&
      p.op.key === HEAD &&
      rng() < 0.5;
    ses.step(p, refuseHead ? 'rejectBefore' : outcome());
  };
  const compacting = () => w.runnable().find((p) => p.tag === 'compact');

  for (let s = 0; s < sessions; s++) {
    const ses: Session = new Session(w, cfg, ledger, out, prev);
    if (w.late.length && rng() < 0.3) ses.land(pick(w.late));
    if (s > 0 && rng() < 0.15) ses.clear();
    if (rng() < 0.2) ses.record([rec++]);
    ses.load();
    if (rng() < 0.5) ses.finishLoad();
    const crash = opts.crash?.session === s ? opts.crash.at : null;
    const len = crash ?? 5 + Math.floor(rng() * 40);
    for (let i = 0; i < len; i++) {
      const r = rng();
      const ready = w.runnable();
      if (r < 0.5 && ready.length) stepOne(ses, pick(ready));
      else if (r < 0.7) ses.record([rec++]);
      else if (r < 0.82) ses.record(group(2 + Math.floor(rng() * 2)));
      else if (r < 0.84) ses.record([]);
      else if (r < 0.89)
        ses.turn(
          Array.from({ length: 2 + Math.floor(rng() * 2) }, () => [rec++]),
        );
      else if (r < 0.95) {
        ses.compact();
        if (opts.headRefused && rng() < 0.5) {
          for (let p = compacting(); p; p = compacting()) stepOne(ses, p);
          ses.compact();
        }
      } else if (r < 0.97) ses.clear();
      else if (w.late.length && rng() < 0.6) ses.land(pick(w.late));
      else if (ready.length) ses.step(pick(ready));
    }
    if (crash === null && rng() < 0.5) ses.drain();
    ses.end();
    w.crash();
    if (ses.loaded) prev = ses;
  }
  const last = new Session(w, cfg, ledger, out, prev);
  last.load();
  last.drain();
  if (!last.loaded && w.perKeyOrder)
    out.fail('load', 'the final load did not resolve');
  return out;
}

const SEEDS = 300;
function sweep(cfg: Cfg, seeds = SEEDS, opts: RunOpts = {}) {
  const laws = new Set<Law>();
  const reached = new Set<Shape>();
  const examples: string[] = [];
  const unseen = new Map<string, number>();
  let refused = 0;
  for (let s = 1; s <= seeds; s++) {
    const out = run(cfg, s * 7919, opts);
    for (const [law, at] of out.broken) {
      if (!laws.has(law)) examples.push(`${law}: ${at}`);
      laws.add(law);
    }
    out.reached.forEach((x) => reached.add(x));
    refused += out.refused;
    for (const [k, n] of out.unseen) unseen.set(k, (unseen.get(k) ?? 0) + n);
  }
  return { laws: [...laws].sort(), reached, examples, refused, unseen };
}

/**
 * With per-key order broken: every stale-write finding, plus every wrong load whose stale snapshot a
 * landed head was above (load had to refuse those). Empty means the property holds.
 */
function staleSweep(cfg: Cfg) {
  const r = sweep(cfg, 1000, { overtake: true, rejectRate: 0.12 });
  const witnessed = r.unseen.get('stale snapshot') ?? 0;
  const problems = [
    ...r.examples.filter((e) => e.startsWith('stale')),
    ...(witnessed
      ? [`${witnessed} loads past a stale snapshot below the head`]
      : []),
  ];
  return { ...r, problems };
}

describe('MODEL journal: properties over random schedules', () => {
  const cfg: Cfg = CLEAN;

  it('every rule holds over crashes, rejections, compactions and clears across sessions', () => {
    expect(sweep(cfg).examples).toEqual([]);
  });

  it('a clear snapshot two above the last attempted batch still meets every rule, since the rule is only "above"', () => {
    expect(sweep({ mutant: 'clearTwoAbove' }).examples).toEqual([]);
  });

  it('every rule holds with a fold that is not append and not commutative and an initial state that is not empty', () => {
    expect(sweep({ ...cfg, fold: PREPEND }).examples).toEqual([]);
  });

  it('a late write that lands after a later operation on its key breaks the prefix, compaction and clear rules', () => {
    expect(sweep(cfg, SEEDS, { overtake: true }).laws).toEqual(
      expect.arrayContaining(['prefix', 'compaction', 'clear']),
    );
  });

  it('with per-key order broken, every load returns a prefix holding every released record or is refused, except a stale newest batch and a stale snapshot that no landed head is above; a stale head alone is accepted', () => {
    const r = staleSweep(cfg);
    expect(r.problems).toEqual([]);
    expect(r.refused).toBeGreaterThan(10);
    expect(r.unseen.get('stale newest batch')).toBeGreaterThan(0);
    expect(
      r.unseen.get('stale snapshot with no head above it'),
    ).toBeGreaterThan(0);
    expect(r.unseen.get('stale clear above the head')).toBeGreaterThan(0);
    expect(r.reached.has('loadedStaleHeadOnly')).toBe(true);
  });

  it('with half the head writes refused, every rule holds and each refusal fails the journal with its reason, so the compaction or clear rejects with it', () => {
    const r = sweep(cfg, SEEDS, { rejectRate: 0.04, headRefused: true });
    expect(r.examples).toEqual([]);
    expect(r.reached.has('headRejected')).toBe(true);
    expect(r.reached.has('compactRejected')).toBe(true);
  });

  it('the generator reaches every listed shape', () => {
    const { reached } = sweep(cfg);
    const all: Shape[] = [
      'headRejected',
      'crashBetweenSnapshotAndHead',
      'crashBetweenHeadAndPrune',
      'loadedSnapshotAboveHead',
      'loadedSnapshotAtHead',
      'appendRejectedBefore',
      'appendRejectedAfter',
      'snapshotRejected',
      'pruneRejected',
      'recordedWhileInFlight',
      'multiGroupBatch',
      'compactDuringAppend',
      'clearWaitsForAppend',
      'clearWaitsForCompaction',
      'clearAfterFailure',
      'clearAfterFailureWaits',
      'crashMidCompaction',
      'leftoversAtLoad',
      'clearLanded',
      'crashDuringLoad',
      'recordWhileLoading',
      'emptyGroup',
      'rejectedAfterFailure',
      'landedNotResumed',
      'laterSessionCrashMidWrite',
      'snapshotAfterPrune',
      'compactRefused',
      'compactRejected',
      'appendRejectedLate',
      'lateLanded',
      'lateInLaterSession',
      'lateSnapshotLanded',
      'lateBelowClear',
      'lateBatchLoaded',
      'loadedFirstBatchNamingSnapshot',
      'loadedFirstBatchNamingCovered',
    ];
    expect([...reached].sort()).toEqual(all.sort());
  });
});

const BAD_LISTS: readonly (readonly [string, unknown])[] = [
  ['string', ['7']],
  // a number, so the right JS type, but not a record
  ['fraction', [1.5]],
  ['negative', [-3]],
  ['below the domain', [REC_MIN - 1]],
  ['above the domain', [REC_MAX + 1]],
  ['negative zero', [-0]],
  ['infinite', [Infinity]],
  ['nan', [NaN]],
  ['nested', [[1]]],
  ['null', [null]],
  ['arrayLike', { 0: 1, length: 1 }],
  ['notAList', 5],
];
const UNSAFE = Number.MAX_SAFE_INTEGER + 1;
const BAD_VERSIONS: readonly (readonly [string, unknown])[] = [
  ['version 0', 0],
  ['version 0.5', 0.5],
  ['version -1', -1],
  ['version string', '1'],
  ['version missing', undefined],
  ['version newer', FORMAT + 1],
  ['version newer fraction', FORMAT + 0.5],
];
const BAD_SNAP_FIELDS: readonly (readonly [string, Record<string, unknown>])[] =
  [
    ['seq fraction', { seq: 2.5 }],
    ['seq string', { seq: '3' }],
    ['seq negative', { seq: -1 }],
    ['seq unsafe', { seq: UNSAFE }],
    ['seq missing', { seq: undefined }],
    ['floor zero', { prunedBelow: 0 }],
    ['floor fraction', { prunedBelow: 1.5 }],
    ['floor string', { prunedBelow: '1' }],
    ['floor unsafe', { prunedBelow: UNSAFE }],
    ['floor missing', { prunedBelow: undefined }],
    ['snapshot id empty', { id: '' }],
    ['snapshot id number', { id: 7 }],
    ['snapshot id null', { id: null }],
    ['snapshot id missing', { id: undefined }],
    ['covers empty', { covers: '' }],
    ['covers number', { covers: 7 }],
    ['covers missing', { covers: undefined }],
  ];
const BAD_BATCH_FIELDS: readonly (readonly [
  string,
  Record<string, unknown>,
])[] = [
  ['batch snap negative', { snap: -1 }],
  ['batch snap fraction', { snap: 0.5 }],
  ['batch snap string', { snap: '0' }],
  ['batch snap unsafe', { snap: UNSAFE }],
  ['batch snap missing', { snap: undefined }],
  ['batch id empty', { id: '' }],
  ['batch id number', { id: 7 }],
  ['batch id missing', { id: undefined }],
  ['prev empty', { prev: '' }],
  ['prev number', { prev: 7 }],
  ['prev missing', { prev: undefined }],
];
const BAD_HEAD_FIELDS: readonly (readonly [string, Record<string, unknown>])[] =
  [
    ['head seq fraction', { seq: 1.5 }],
    ['head seq string', { seq: '1' }],
    ['head seq negative', { seq: -1 }],
    ['head seq unsafe', { seq: UNSAFE }],
    ['head seq missing', { seq: undefined }],
    ['head seq null', { seq: null }],
  ];

/**
 * What a damaged value needs around it so that only the check of its own field can see it:
 *  - `newest`: the damaged batch is the newest, so no batch after it names it;
 *  - `successor`: the damaged batch has a batch after it, which names it;
 *  - `linked`: the damaged batch names an identity (it is not the first batch above no snapshot);
 *  - `deep`: the damaged batch is not the first above the snapshot, so its `snap` picks no link;
 *  - `bare`: a snapshot and no batch above it, so no batch names the snapshot or what it covers;
 *  - `named`: the first batch above the snapshot names the snapshot;
 *  - `beside`: the first batch above the snapshot was written beside its compaction and names what it covers;
 *  - `any`: no condition.
 */
type Layout =
  | 'newest'
  | 'successor'
  | 'linked'
  | 'deep'
  | 'bare'
  | 'named'
  | 'beside'
  | 'any';
type RefKind =
  | 'null'
  | 'missing'
  | 'empty'
  | 'wrong type'
  | 'names something else';
const REF_KINDS: readonly RefKind[] = [
  'null',
  'missing',
  'empty',
  'wrong type',
  'names something else',
];
/** Every stored field that refers to another value, and a well-formed value that names something else. */
type RefField = {
  readonly field: string;
  readonly on: 'batch' | 'snap' | 'head';
  readonly prop: string;
  readonly isNumber: boolean;
  readonly other: (v: Record<string, unknown>, top: number) => unknown;
  readonly layout: (kind: RefKind) => Layout;
};
const REF_FIELDS: readonly RefField[] = [
  {
    field: 'batch identity',
    on: 'batch',
    prop: 'id',
    isNumber: false,
    other: (v) => (typeof v['prev'] === 'string' ? v['prev'] : 'other'),
    layout: (k) => (k === 'names something else' ? 'successor' : 'newest'),
  },
  {
    field: 'batch predecessor',
    on: 'batch',
    prop: 'prev',
    isNumber: false,
    other: (v) => v['id'],
    layout: () => 'linked',
  },
  {
    field: 'batch snapshot reference',
    on: 'batch',
    prop: 'snap',
    isNumber: true,
    other: (_, top) => top + 1,
    layout: (k) => (k === 'names something else' ? 'any' : 'deep'),
  },
  {
    field: 'snapshot identity',
    on: 'snap',
    prop: 'id',
    isNumber: false,
    other: (v) => (typeof v['covers'] === 'string' ? v['covers'] : 'other'),
    layout: (k) => (k === 'names something else' ? 'named' : 'bare'),
  },
  {
    field: 'snapshot covered batch',
    on: 'snap',
    prop: 'covers',
    isNumber: false,
    other: (v) => v['id'],
    layout: (k) =>
      k === 'null' || k === 'names something else' ? 'beside' : 'bare',
  },
  {
    field: 'head',
    on: 'head',
    prop: 'seq',
    isNumber: true,
    other: (_, top) => top + 1,
    layout: () => 'any',
  },
];
const refValue = (
  f: RefField,
  kind: RefKind,
  v: Record<string, unknown>,
  top: number,
): unknown =>
  kind === 'null'
    ? null
    : kind === 'missing'
      ? undefined
      : kind === 'empty'
        ? ''
        : kind === 'wrong type'
          ? f.isNumber
            ? String(v[f.prop])
            : 7
          : f.other(v, top);
const refLabel = (f: RefField, kind: RefKind) => `${f.field}: ${kind}`;

/** One kind of damage: which value it changes and how. */
type Damage = {
  readonly label: string;
  readonly on: 'any' | 'snap' | 'batch' | 'below' | 'get' | 'head';
  /** `top`: the stored snapshot's sequence number. */
  readonly patch?: (v: Record<string, unknown>, top: number) => unknown;
  readonly layout?: Layout;
};
const DAMAGES: readonly Damage[] = [
  { label: 'malformed garbage', on: 'any', patch: () => 'garbage' },
  { label: 'malformed body missing', on: 'any', patch: () => ({ v: FORMAT }) },
  { label: 'malformed null', on: 'any', patch: () => null },
  { label: 'getRejects', on: 'get' },
  { label: 'leftover', on: 'below' },
  ...BAD_VERSIONS.map(([label, bad]): Damage => ({
    label,
    on: 'any',
    patch: (v) => ({ ...v, v: bad }),
  })),
  ...BAD_LISTS.flatMap(([name, bad]): Damage[] => [
    {
      label: `badRecord ${name}`,
      on: 'batch',
      patch: (v) => ({ ...v, records: bad }),
    },
    {
      label: `badState ${name}`,
      on: 'snap',
      patch: (v) => ({ ...v, state: bad }),
    },
  ]),
  ...BAD_SNAP_FIELDS.map(([label, p]): Damage => ({
    label,
    on: 'snap',
    patch: (v) => ({ ...v, ...p }),
  })),
  ...BAD_BATCH_FIELDS.map(([label, p]): Damage => ({
    label,
    on: 'batch',
    patch: (v) => ({ ...v, ...p }),
  })),
  ...BAD_HEAD_FIELDS.map(([label, p]): Damage => ({
    label,
    on: 'head',
    patch: (v) => ({ ...v, ...p }),
  })),
  {
    label: 'head one above the snapshot',
    on: 'head',
    patch: (v, top) => ({ ...v, seq: top + 1 }),
  },
  {
    label: 'head largest safe, above the snapshot',
    on: 'head',
    patch: (v) => ({ ...v, seq: Number.MAX_SAFE_INTEGER }),
  },
  ...REF_FIELDS.flatMap((f) =>
    REF_KINDS.map((kind): Damage => ({
      label: refLabel(f, kind),
      on: f.on,
      layout: f.layout(kind),
      patch: (v, top) => ({ ...v, [f.prop]: refValue(f, kind, v, top) }),
    })),
  ),
];

/** The batches above the snapshot that a layout allows as the damaged one. */
const batchesFor = (layout: Layout, above: readonly number[], top: number) => {
  const last = Math.max(...above);
  return layout === 'newest'
    ? above.filter((s) => s === last)
    : layout === 'successor'
      ? above.filter((s) => s < last)
      : layout === 'linked'
        ? above.filter((s) => top > 0 || s > 1)
        : layout === 'deep'
          ? above.filter((s) => s >= top + 2)
          : [...above];
};

/** A clean session, then one stored value is damaged before a new journal loads. */
function damagedRun(
  cfg: Cfg,
  seed: number,
  damage: Damage,
  kinds: Set<string>,
): Findings {
  const rng = rngOf(seed);
  const pick = pickOf(rng);
  const out = new Findings(seed);
  const w = new World();
  const j = new Journal(w, CLEAN);
  j.load();
  w.drain();
  let rec = 1;
  const n = 2 + Math.floor(rng() * 10);
  for (let i = 0; i < n; i++) {
    j.record([rec++]);
    if (rng() < 0.5) w.drain();
    if (rng() < 0.25) j.compact();
    if (rng() < 0.3) w.drain();
  }
  w.drain();
  if (
    (damage.on === 'snap' || damage.on === 'below' || damage.on === 'head') &&
    !w.store.has(SNAP)
  )
    j.compact();
  w.drain();
  const keys = () => {
    const top = (w.store.get(SNAP) as StoredSnap | undefined)?.seq ?? 0;
    const seqs = batchSeqsIn(w.store);
    return {
      top,
      above: seqs.filter((s) => s > top),
      below: seqs.filter((s) => s <= top),
    };
  };
  const layout = damage.layout ?? 'any';
  if (layout === 'bare' || layout === 'named' || layout === 'beside') {
    j.compact();
    w.drain();
  }
  if (layout === 'named' || layout === 'beside') {
    j.record([rec++]);
    w.drain();
  }
  if (layout === 'beside') {
    j.record([rec++]);
    w.step(w.runnable()[0]);
    j.compact();
    w.drain();
  }
  if (damage.on === 'batch' && layout !== 'any')
    while (keys().above.length < 2) {
      j.record([rec++]);
      w.drain();
    }
  if (damage.on === 'batch' && !keys().above.length) j.record([rec++]);
  w.drain();
  w.crash();
  const { top, above, below } = keys();
  const first = w.store.get(batchKey(top + 1)) as StoredBatch | undefined;
  const allowed = batchesFor(layout, above, top);
  const shaped =
    layout === 'bare'
      ? w.store.has(SNAP) && !above.length
      : layout === 'named'
        ? first?.snap === top
        : layout === 'beside'
          ? first !== undefined && first.snap < top
          : damage.on !== 'batch' || allowed.length > 0;
  if (!shaped)
    throw new Error(`the store is not shaped ${layout} for ${damage.label}`);
  const readKeys = [
    ...(w.store.has(SNAP) ? [SNAP] : []),
    ...(w.store.has(HEAD) ? [HEAD] : []),
    ...above.map(batchKey),
  ];
  const expected = oracleRead(w.store);
  const key =
    damage.on === 'snap'
      ? SNAP
      : damage.on === 'head'
        ? HEAD
        : damage.on === 'batch'
          ? batchKey(pick(allowed))
          : damage.on === 'below'
            ? batchKey(pick(below))
            : pick(readKeys);
  const at = (k: string) => w.store.get(k) as Record<string, unknown>;
  if (damage.on === 'below')
    w.store.set(key, pick(['garbage', { v: FORMAT, records: [1.5] }]));
  else if (damage.patch)
    w.store.set(
      key,
      damage.patch(
        at(key),
        (w.store.get(SNAP) as StoredSnap | undefined)?.seq ?? 0,
      ),
    );
  kinds.add(damage.label);
  const damaged = damage.on !== 'get' && damage.on !== 'below';
  if (damaged && oracleRead(w.store) !== 'unreadable')
    throw new Error(`the damage ${damage.label} is readable`);
  const k = new Journal(w, cfg);
  const from = w.answered.length;
  const h = k.load();
  if (damage.on === 'get') {
    const nth = Math.floor(rng() * (readKeys.length + 1));
    for (let gets = 0; w.runnable().length;) {
      const p = w.runnable()[0];
      const isGet = p.op?.kind === 'get';
      w.step(p, isGet && gets++ === nth ? 'rejectBefore' : 'ok');
    }
  }
  w.drain();
  if (damage.on === 'below') {
    if (
      h.status !== 'resolved' ||
      expected === 'unreadable' ||
      !sameList(h.value as State, expected.state)
    )
      out.fail(
        'load',
        `a damaged key at or below the snapshot was read (${key})`,
      );
    return out;
  }
  if (h.status !== 'rejected' || h.reason !== UNREADABLE)
    out.fail('load', `loaded over a damaged ${key} (${damage.label})`);
  if (k.failed() === null)
    out.fail('load', 'failed() is null after load refused');
  const later = k.record([rec++]);
  k.compact();
  k.clear();
  w.drain();
  if (later.status !== 'rejected' || later.reason !== NOT_LOADED)
    out.fail('load', 'a record after a refused load did not reject');
  if (w.answered.slice(from).some((a) => a.kind !== 'get'))
    out.fail('load', 'wrote over a store it could not read');
  return out;
}

function damagedSweep(cfg: Cfg, seeds = SEEDS) {
  const laws = new Set<Law>();
  const examples: string[] = [];
  const kinds = new Set<string>();
  /** The kinds of damage that broke a rule. */
  const seen = new Set<string>();
  for (let s = 1; s <= seeds; s++) {
    const damage = DAMAGES[(s - 1) % DAMAGES.length];
    const { broken } = damagedRun(cfg, s * 104729, damage, kinds);
    if (broken.size) seen.add(damage.label);
    for (const [law, at] of broken) {
      if (!laws.has(law)) examples.push(`${law}: ${at}`);
      laws.add(law);
    }
  }
  return { laws: [...laws].sort(), examples, kinds, seen };
}

describe('MODEL journal: load refuses a store it cannot read', () => {
  it('a value outside the stated domain in any stored field, from either side of each bound and of each wrong type, a head above the snapshot, or a failed read, rejects load and nothing is written', () => {
    const { examples, kinds } = damagedSweep(CLEAN);
    expect(examples).toEqual([]);
    expect(DAMAGES.filter((d) => !kinds.has(d.label))).toEqual([]);
    expect(SEEDS).toBeGreaterThanOrEqual(2 * DAMAGES.length);
  });

  it('every stored reference (batch identity, predecessor and snapshot reference; snapshot identity and covered batch; head) that is null, missing, empty, of the wrong type or names something else rejects load, each where no other check can see it', () => {
    const { examples, kinds } = damagedSweep(CLEAN);
    expect(examples).toEqual([]);
    const missed = REF_FIELDS.flatMap((f) =>
      REF_KINDS.map((k) => refLabel(f, k)).filter((l) => !kinds.has(l)),
    );
    expect(missed).toEqual([]);
  });
});

/** A store laid out by hand; which keys exist is decided here, by no journal. */
function layoutRun(cfg: Cfg, seed: number): string | null {
  const rng = rngOf(seed);
  const w = new World();
  const hasSnap = rng() < 0.7;
  const top = hasSnap ? Math.floor(rng() * 6) : 0;
  const snapState = hasSnap ? [900 + top] : [];
  if (hasSnap)
    w.store.set('j:snap', {
      v: 1,
      id: 's',
      covers: null,
      seq: top,
      state: snapState,
      prunedBelow: 1 + Math.floor(rng() * (top + 1)),
    });
  const present = new Set<number>();
  for (let k = 1; k <= 14; k++)
    if (rng() < 0.65) {
      present.add(k);
      const junk = k <= top && rng() < 0.3;
      const prev = k - 1 === top ? (hasSnap ? 's' : null) : `b${k - 1}`;
      w.store.set(
        `j:${k}`,
        junk
          ? 'garbage'
          : { v: 1, id: `b${k}`, prev, snap: top, records: [k * 10] },
      );
    }
  if (hasSnap && rng() < 0.5)
    w.store.set(HEAD, { v: 1, seq: Math.floor(rng() * (top + 1)) });
  const wantGets = ['j:snap', 'j:head'];
  const wantState = [...snapState];
  for (let k = top + 1; ; k++) {
    wantGets.push(`j:${k}`);
    if (!present.has(k)) break;
    wantState.push(k * 10);
  }
  const h = new Journal(w, cfg).load();
  w.drain();
  const gets = w.answered.filter((a) => a.kind === 'get').map((a) => a.key);
  if (!sameList(gets, wantGets))
    return `seed ${seed}: read ${gets}, expected ${wantGets}`;
  if (h.status !== 'resolved' || !sameList(h.value as State, wantState))
    return `seed ${seed}: loaded ${h.value}, expected ${wantState}`;
  return null;
}
const layoutSweep = (cfg: Cfg) =>
  Array.from({ length: 200 }, (_, i) => layoutRun(cfg, i * 613 + 1)).filter(
    (x) => x !== null,
  );

/** Each end of the record domain, from inside and from outside, in a batch and in a snapshot. */
function domainEdges(cfg: Cfg): string[] {
  const wrong: string[] = [];
  const cases: [Rec, boolean][] = [
    [REC_MIN, true],
    [REC_MAX, true],
    [REC_MIN - 1, false],
    [REC_MAX + 1, false],
  ];
  for (const [x, inside] of cases)
    for (const where of ['batch', 'snapshot'] as const) {
      const w = new World();
      if (where === 'snapshot')
        w.store.set(SNAP, {
          v: 1,
          id: 's',
          covers: null,
          seq: 0,
          state: [x],
          prunedBelow: 1,
        });
      else
        w.store.set(batchKey(1), {
          v: 1,
          id: 'b1',
          prev: null,
          snap: 0,
          records: [7, x],
        });
      const h = new Journal(w, cfg).load();
      w.drain();
      const want = where === 'snapshot' ? [x] : [7, x];
      const ok = inside
        ? h.status === 'resolved' && sameList(h.value as State, want)
        : h.status === 'rejected' && h.reason === UNREADABLE;
      if (!ok) wrong.push(`${x} in a ${where}: ${h.status}`);
    }
  return wrong;
}

/** Each bound of every stored number, from inside and from outside. */
function fieldEdges(cfg: Cfg): string[] {
  const MAX = Number.MAX_SAFE_INTEGER;
  const snap = (p: Record<string, unknown>) => ({
    v: 1,
    id: 's',
    covers: null,
    seq: 0,
    state: [7],
    prunedBelow: 1,
    ...p,
  });
  const batch = (p: Record<string, unknown>) => ({
    v: 1,
    id: 'b1',
    prev: null,
    snap: 0,
    records: [7],
    ...p,
  });
  const cases: [string, string, unknown, boolean][] = [
    ['version 1', SNAP, snap({}), true],
    ['version 0', SNAP, snap({ v: 0 }), false],
    ['version 2', SNAP, snap({ v: 2 }), false],
    ['batch version 1', batchKey(1), batch({}), true],
    ['batch version 0', batchKey(1), batch({ v: 0 }), false],
    ['batch version 2', batchKey(1), batch({ v: 2 }), false],
    ['seq 0', SNAP, snap({ seq: 0 }), true],
    ['seq largest safe', SNAP, snap({ seq: MAX }), true],
    ['seq -1', SNAP, snap({ seq: -1 }), false],
    ['seq unsafe', SNAP, snap({ seq: MAX + 1 }), false],
    ['floor 1', SNAP, snap({ prunedBelow: 1 }), true],
    ['floor largest safe', SNAP, snap({ prunedBelow: MAX }), true],
    ['floor 0', SNAP, snap({ prunedBelow: 0 }), false],
    ['floor unsafe', SNAP, snap({ prunedBelow: MAX + 1 }), false],
    ['batch snap 0', batchKey(1), batch({ snap: 0 }), true],
    ['batch snap -1', batchKey(1), batch({ snap: -1 }), false],
  ];
  const at3 = snap({ seq: 3 });
  const head = (seq: unknown) => ({ v: 1, seq });
  const multi: [string, [string, unknown][], boolean][] = [
    ...cases.map(
      ([label, key, value, inside]): [string, [string, unknown][], boolean] => [
        label,
        [[key, value]],
        inside,
      ],
    ),
    ['no head over a snapshot', [[SNAP, at3]], true],
    [
      'head at the snapshot',
      [
        [SNAP, at3],
        [HEAD, head(3)],
      ],
      true,
    ],
    [
      'head one below the snapshot',
      [
        [SNAP, at3],
        [HEAD, head(2)],
      ],
      true,
    ],
    [
      'head 0 below the snapshot',
      [
        [SNAP, at3],
        [HEAD, head(0)],
      ],
      true,
    ],
    [
      'head one above the snapshot',
      [
        [SNAP, at3],
        [HEAD, head(4)],
      ],
      false,
    ],
    [
      'head largest safe, above the snapshot',
      [
        [SNAP, at3],
        [HEAD, head(MAX)],
      ],
      false,
    ],
    [
      'head -1',
      [
        [SNAP, at3],
        [HEAD, head(-1)],
      ],
      false,
    ],
    [
      'head unsafe',
      [
        [SNAP, at3],
        [HEAD, head(MAX + 1)],
      ],
      false,
    ],
    [
      'head version 0',
      [
        [SNAP, at3],
        [HEAD, { v: 0, seq: 3 }],
      ],
      false,
    ],
    [
      'head version 2',
      [
        [SNAP, at3],
        [HEAD, { v: 2, seq: 3 }],
      ],
      false,
    ],
    [
      'head 0 and no snapshot',
      [
        [batchKey(1), batch({})],
        [HEAD, head(0)],
      ],
      true,
    ],
    [
      'head 1 and no snapshot',
      [
        [batchKey(1), batch({})],
        [HEAD, head(1)],
      ],
      false,
    ],
  ];
  const wrong: string[] = [];
  for (const [label, entries, inside] of multi) {
    const w = new World();
    for (const [key, value] of entries) w.store.set(key, value);
    const h = new Journal(w, cfg).load();
    w.drain();
    const ok = inside
      ? h.status === 'resolved' && sameList(h.value as State, [7])
      : h.status === 'rejected' && h.reason === UNREADABLE;
    if (!ok) wrong.push(`${label}: ${h.status}`);
  }
  return wrong;
}

describe('MODEL journal: the domain of stored values', () => {
  it('a batch with no predecessor directly above a clear snapshot that records an older snapshot is refused; a load that allows an absent link there returns it', () => {
    const store = () => {
      const w = new World();
      w.store.set(SNAP, {
        v: 1,
        id: 's',
        covers: null,
        seq: 3,
        state: [],
        prunedBelow: 1,
      });
      w.store.set(HEAD, { v: 1, seq: 3 });
      w.store.set(batchKey(4), {
        v: 1,
        id: 'b4',
        prev: null,
        snap: 0,
        records: [7],
      });
      return w;
    };
    const strict = store();
    const h = new Journal(strict, CLEAN).load();
    strict.drain();
    expect([h.status, h.reason]).toEqual(['rejected', UNREADABLE]);
    expect(oracleRead(strict.store)).toBe('unreadable');
    const lenient = store();
    const g = new Journal(lenient, { mutant: 'nullLinkAboveClear' }).load();
    lenient.drain();
    expect(g.value).toEqual([7]);
  });

  it('a record at either end of the domain loads, and one step outside either end makes load refuse', () => {
    expect(domainEdges(CLEAN)).toEqual([]);
  });

  it('every bound of the format version, the sequence numbers, the prune floor and the head holds from inside, and one step outside makes load refuse; a missing head and a head below the snapshot load', () => {
    expect(fieldEdges(CLEAN)).toEqual([]);
  });
});

/** A port other than the adapter: its `read` answers from memory, as a memory port would. */
class ListPort extends Port {
  constructor(
    cfg: Cfg,
    private readonly answer: ReadResult,
  ) {
    super(cfg);
  }
  override *read(): Gen<ReadResult> {
    yield { kind: 'tick' };
    return structuredClone(this.answer);
  }
}

/**
 * A port answer built by hand: a snapshot or none, a run of batches above it whose references may be
 * wrong, junk at or below the snapshot, every entry shuffled, some listed twice. The expected load is the
 * oracle's reading of the same entries laid out as keys, where order and repeats cannot exist.
 */
function portAnswerRun(cfg: Cfg, seed: number): string | null {
  const rng = rngOf(seed);
  const pick = pickOf(rng);
  const hasSnap = rng() < 0.75;
  const top = hasSnap ? Math.floor(rng() * 6) : 0;
  const snapId = hasSnap ? 'snap' : null;
  const covers = hasSnap && top > 0 && rng() < 0.7 ? `b${top}` : null;
  const store = new Map<string, unknown>();
  const entries: BatchRead[] = [];
  let snapshot: SnapRead | undefined;
  if (hasSnap) {
    snapshot = { seq: top, state: [900 + top], floor: 1, id: 'snap', covers };
    store.set(SNAP, {
      v: 1,
      id: 'snap',
      covers,
      seq: top,
      state: [900 + top],
      prunedBelow: 1,
    });
  }
  const above = Math.floor(rng() * 5);
  for (let k = top + 1; k <= top + above; k++) {
    let snap = top;
    let prev: string | null = `b${k - 1}`;
    if (k === top + 1) {
      const older = top > 0 && rng() < 0.4;
      snap = older ? Math.floor(rng() * top) : top;
      prev = older ? covers : snapId;
    } else snap = Math.floor(rng() * (top + 1));
    const r = rng();
    if (r < 0.1) prev = 'elsewhere';
    else if (r < 0.2) snap = top + 1 + Math.floor(rng() * 3);
    else if (r < 0.35 && k === top + 1 && covers !== null)
      prev = snap === top ? covers : snapId;
    const b: BatchRead = { seq: k, records: [k * 10], id: `b${k}`, prev, snap };
    entries.push(b);
    store.set(batchKey(k), { v: 1, id: b.id, prev, snap, records: b.records });
  }
  for (let k = 1; k <= top; k++)
    if (rng() < 0.6)
      entries.push({
        seq: k,
        records: pick([[1.5], ['7'], [k * 10], [-1]]),
        id: pick([`b${k}`, 'old']),
        prev: pick(['zz', null]),
        snap: pick([0, 99]),
      });
  for (const b of [...entries])
    if (rng() < 0.3) entries.push(structuredClone(b));
  for (let i = entries.length - 1; i > 0; i--) {
    const x = Math.floor(rng() * (i + 1));
    [entries[i], entries[x]] = [entries[x], entries[i]];
  }
  const headDraw = rng();
  const head =
    headDraw < 0.4
      ? undefined
      : headDraw < 0.8
        ? Math.floor(rng() * (top + 1))
        : top + 1 + Math.floor(rng() * 3);
  if (head !== undefined) store.set(HEAD, { v: 1, seq: head });
  const answer: ReadResult = {
    ...(snapshot ? { snapshot } : {}),
    ...(head === undefined ? {} : { head }),
    batches: entries,
  };
  const w = new World();
  const h = new Journal(w, cfg, APPEND, new ListPort(cfg, answer)).load();
  w.drain();
  const want = oracleRead(store);
  const ok =
    want === 'unreadable'
      ? h.status === 'rejected' && h.reason === UNREADABLE
      : h.status === 'resolved' && sameList(h.value as State, want.state);
  return ok
    ? null
    : `seed ${seed}: ${h.status} ${h.value ?? h.reason}, expected ${want === 'unreadable' ? want : want.state}`;
}
const portAnswerSweep = (cfg: Cfg) =>
  Array.from({ length: 300 }, (_, i) => portAnswerRun(cfg, i * 389 + 5)).filter(
    (x) => x !== null,
  );

/**
 * A port answer with one reference damaged, laid out so that only the check of that field can see it,
 * then listed out of order with junk at or below the snapshot and some entries twice. A batch field is
 * damaged above a snapshot for even seeds and with no snapshot for odd ones. The oracle reads the same
 * values laid out as keys and must find them unreadable too.
 */
function portRefRun(
  cfg: Cfg,
  f: RefField,
  kind: RefKind,
  seed: number,
): string | null {
  const rng = rngOf(seed);
  const pick = pickOf(rng);
  const layout = f.layout(kind);
  const noSnap = f.on === 'batch' && seed % 2 === 1;
  const top = noSnap ? 0 : 2;
  let snapshot: Record<string, unknown> | undefined = noSnap
    ? undefined
    : { seq: top, state: [900 + top], floor: 1, id: 's', covers: `b${top}` };
  let head: unknown = noSnap ? undefined : top;
  const beside = layout === 'beside';
  const batches: Record<string, unknown>[] = [];
  for (let k = top + 1; k <= top + (layout === 'bare' ? 0 : 3); k++)
    batches.push({
      seq: k,
      records: [k * 10],
      id: `b${k}`,
      snap: k === top + 1 && beside ? top - 1 : top,
      prev:
        k !== top + 1 ? `b${k - 1}` : beside ? `b${top}` : noSnap ? null : 's',
    });
  const label = refLabel(f, kind);
  if (f.on === 'snap' && snapshot)
    snapshot = { ...snapshot, [f.prop]: refValue(f, kind, snapshot, top) };
  else if (f.on === 'head') head = refValue(f, kind, { seq: head }, top);
  else {
    const seqs = batches.map((b) => b['seq'] as number);
    const i = seqs.indexOf(pick(batchesFor(layout, seqs, top)));
    if (i < 0) return `${label}: no batch is shaped ${layout}`;
    batches[i] = {
      ...batches[i],
      [f.prop]: refValue(f, kind, batches[i], top),
    };
  }
  const store = new Map<string, unknown>();
  if (snapshot)
    store.set(SNAP, {
      v: 1,
      id: snapshot['id'],
      covers: snapshot['covers'],
      seq: snapshot['seq'],
      state: snapshot['state'],
      prunedBelow: snapshot['floor'],
    });
  if (head !== undefined) store.set(HEAD, { v: 1, seq: head });
  for (const b of batches)
    store.set(batchKey(b['seq'] as number), {
      v: 1,
      id: b['id'],
      prev: b['prev'],
      snap: b['snap'],
      records: b['records'],
    });
  if (oracleRead(store) !== 'unreadable')
    return `${label}: the oracle reads the damaged answer`;
  const entries = [...batches] as BatchRead[];
  for (let k = 1; k <= top; k++)
    if (rng() < 0.6)
      entries.push({
        seq: k,
        records: pick([[1.5], ['7'], [k * 10]]),
        id: pick([`b${k}`, 'old']),
        prev: pick(['zz', null]),
        snap: pick([0, 99]),
      });
  for (const b of [...entries])
    if (rng() < 0.3) entries.push(structuredClone(b));
  for (let i = entries.length - 1; i > 0; i--) {
    const x = Math.floor(rng() * (i + 1));
    [entries[i], entries[x]] = [entries[x], entries[i]];
  }
  const answer: ReadResult = {
    ...(snapshot ? { snapshot: snapshot as SnapRead } : {}),
    ...(head === undefined ? {} : { head }),
    batches: entries,
  };
  const w = new World();
  const j = new Journal(w, cfg, APPEND, new ListPort(cfg, answer));
  const h = j.load();
  w.drain();
  return h.status === 'rejected' &&
    h.reason === UNREADABLE &&
    j.failed() !== null
    ? null
    : `${label} (seed ${seed}): ${h.status} ${h.value ?? h.reason}`;
}

/** In a port answer the head is one number, so a missing head is the valid "no head"; the stored head without its number runs through the adapter. */
const PORT_REF_CASES = REF_FIELDS.flatMap((f) =>
  REF_KINDS.filter((k) => !(f.on === 'head' && k === 'missing')).map(
    (kind) => [f, kind] as const,
  ),
);
function portRefSweep(cfg: Cfg) {
  const wrong: string[] = [];
  const kinds = new Set<string>();
  for (const [f, kind] of PORT_REF_CASES)
    for (let seed = 1; seed <= 4; seed++) {
      kinds.add(refLabel(f, kind));
      const x = portRefRun(cfg, f, kind, seed * 977);
      if (x !== null) wrong.push(x);
    }
  return { wrong, kinds };
}

describe('MODEL journal: load over a port that lists batches at or below the snapshot, out of order and twice', () => {
  it('load ignores every batch at or below the snapshot, folds the rest once each in order, and refuses a batch whose references do not hold or a head above the snapshot', () => {
    expect(portAnswerSweep(CLEAN)).toEqual([]);
  });

  it('a port answer whose reference is null, missing, empty, of the wrong type or names something else is refused, for every reference, each where no other check can see it', () => {
    const { wrong, kinds } = portRefSweep(CLEAN);
    expect(wrong).toEqual([]);
    expect(kinds.size).toBe(REF_FIELDS.length * REF_KINDS.length - 1);
    expect(kinds.has('head: missing')).toBe(false);
  });
});

describe('MODEL journal: the adapter reads the snapshot and the head first and stops at the first missing key', () => {
  it('over hand-built key layouts with gaps, leftovers and a head, it reads exactly the snapshot, the head and the run above it', () => {
    expect(layoutSweep(CLEAN)).toEqual([]);
  });
});

describe('MODEL journal: each broken rule turns its property red', () => {
  const random: [Mutant, Law][] = [
    ['oneGroupPerBatch', 'order'],
    ['skipSeq', 'order'],
    ['twoInFlight', 'order'],
    ['waitForTickAfterFlight', 'order'],
    ['splitGroups', 'groups'],
    ['resolveOnSubmit', 'release'],
    ['resolveAtStart', 'release'],
    ['reverseResolve', 'release'],
    ['retryAfterFailure', 'failure'],
    ['failureClears', 'failure'],
    ['outstandingSurvive', 'failure'],
    ['snapshotFailureNotFinal', 'failure'],
    ['pruneFailureFinal', 'failure'],
    ['pendingAfterFailure', 'failure'],
    ['readBelowSnapshot', 'load'],
    ['loadDropsLastBatch', 'load'],
    ['durableDropsLastBatch', 'compaction'],
    ['recordBeforeLoad', 'load'],
    ['wrongNotLoadedReason', 'load'],
    ['noFormatOnAppend', 'load'],
    ['rejectedAppendAsLanded', 'prefix'],
    ['resolveOnSubmit', 'prefix'],
    ['pruneBeforeSnapshot', 'compaction'],
    ['snapshotInFlight', 'compaction'],
    ['concurrentCompaction', 'compaction'],
    ['forgetFloor', 'compaction'],
    ['floorResetToOne', 'compaction'],
    ['staleJoin', 'compaction'],
    ['clearUnloaded', 'clear'],
    ['clearKeepsQueued', 'clear'],
    ['clearNotClosing', 'clear'],
    ['clearNoWaitCompaction', 'clear'],
    ['clearNoWaitWhenFailed', 'clear'],
    ['clearAtDurable', 'clear'],
    ['clearAtMaxAttempted', 'clear'],
    ['startWithoutMicrotask', 'order'],
    ['compactResolvesOnSnapshotFailure', 'compaction'],
    ['inventedFailureReason', 'failure'],
    ['wrongCompactReason', 'compaction'],
    ['wrongClearReason', 'clear'],
    ['failureOverwritten', 'failure'],
    ['failureBeforeCleared', 'compaction'],
    ['joinBeforeRefusal', 'compaction'],
    ['ownWriteReason', 'compaction'],
    ['ownWriteReason', 'clear'],
    ['compactRejectsOnFailure', 'compaction'],
    ['debounceStart', 'start'],
    ['twoTickStart', 'start'],
  ];
  for (const [mutant, law] of random)
    it(`${mutant}: red on ${law}`, () => {
      expect(sweep({ mutant }).laws).toContain(law);
    });
  const folded: [Mutant, Law][] = [
    ['foldIgnored', 'load'],
    ['foldIgnored', 'compaction'],
    ['clearToEmpty', 'clear'],
    ['loadIgnoresInitial', 'load'],
  ];
  for (const [mutant, law] of folded)
    it(`${mutant}: red on ${law} under a fold that is not append`, () => {
      expect(sweep({ mutant, fold: PREPEND }).laws).toContain(law);
    });
  const damaged: Mutant[] = [
    'skipCorrupt',
    'unreadableAsEmpty',
    'readBelowSnapshot',
    'partialRead',
    'recordTypeOnly',
    'unsafeIntegerRecord',
    'invalidHeadAccepted',
  ];
  for (const mutant of damaged)
    it(`${mutant}: red on load of a damaged store`, () => {
      expect(damagedSweep({ mutant }).laws).toContain('load');
    });
  const layout: Mutant[] = ['readBelowSnapshot', 'snapshotLast', 'skipGap'];
  for (const mutant of layout)
    it(`${mutant}: red on a hand-built key layout`, () => {
      expect(layoutSweep({ mutant }).length).toBeGreaterThan(0);
    });
  const answers: Mutant[] = [
    'keepBelowSnapshot',
    'foldListedOrder',
    'foldDuplicates',
    'loadIgnoresSnapRef',
    'loadIgnoresPrev',
    'eitherLink',
    'loadIgnoresHead',
    'refuseSnapshotAboveHead',
  ];
  for (const mutant of answers)
    it(`${mutant}: red on a hand-built port answer`, () => {
      expect(portAnswerSweep({ mutant }).length).toBeGreaterThan(0);
    });
  const nullAccepted: [Mutant, string][] = [
    ['nullBatchIdAccepted', 'batch identity'],
    ['nullPrevSkipsLink', 'batch predecessor'],
    ['nullBatchSnapAccepted', 'batch snapshot reference'],
    ['nullSnapIdAccepted', 'snapshot identity'],
    ['nullCoversSkipsLink', 'snapshot covered batch'],
    ['nullHeadAsMissing', 'head'],
  ];
  for (const [mutant, field] of nullAccepted)
    it(`${mutant}: red on load of a damaged store and on a port answer, where the ${field} is null`, () => {
      expect([...damagedSweep({ mutant }).seen]).toContain(`${field}: null`);
      expect(portRefSweep({ mutant }).wrong.join()).toContain(`${field}: null`);
    });
  const written: Mutant[] = [
    'batchWithoutRefs',
    'firstAfterSnapNamesBatch',
    'compactReusesSnapId',
  ];
  for (const mutant of written)
    it(`${mutant}: red on stale-write detection`, () => {
      expect(sweep({ mutant }).laws).toContain('stale');
    });
  const headWritten: [Mutant, Law][] = [
    ['refuseSnapshotAboveHead', 'stale'],
    ['missingHeadUnreadable', 'stale'],
    ['headBeforeSnapshot', 'head'],
    ['clearSkipsHead', 'head'],
    ['headHoldsPreviousSnapshot', 'head'],
  ];
  for (const [mutant, law] of headWritten)
    it(`${mutant}: red on ${law}`, () => {
      expect(sweep({ mutant }).laws).toContain(law);
    });
  it('refuseSnapshotAboveHead: red with per-key order broken, where a stale head alone makes load refuse', () => {
    expect(
      staleSweep({ mutant: 'refuseSnapshotAboveHead' }).problems.join(),
    ).toContain('a stale head, the only stale write, made load refuse');
  });
  it('loadIgnoresHead: red with per-key order broken', () => {
    expect(staleSweep({ mutant: 'loadIgnoresHead' }).problems).not.toEqual([]);
  });
  it('headFailureNotFinal: red on failure, compaction and clear when half the head writes are refused (a refused head write that leaves the journal in service)', () => {
    expect(
      sweep({ mutant: 'headFailureNotFinal' }, SEEDS, {
        rejectRate: 0.04,
        headRefused: true,
      }).laws,
    ).toEqual(expect.arrayContaining(['failure', 'compaction', 'clear']));
  });
  it('headFailureNotFinal: red on failure over the ordinary random schedules', () => {
    expect(sweep({ mutant: 'headFailureNotFinal' }).laws).toContain('failure');
  });
  it('loadIgnoresPrev: red on load with per-key order broken', () => {
    expect(
      sweep({ mutant: 'loadIgnoresPrev' }, SEEDS, { overtake: true }).laws,
    ).toContain('load');
  });
});

describe('MODEL journal: a crash at every step', () => {
  it('every crash point of every session, during load and between the snapshot, head and prune writes too, leaves a loadable prefix holding every released record', () => {
    const laws = new Set<string>();
    const reached = new Set<Shape>();
    for (let seed = 1; seed <= 20; seed++)
      for (let session = 0; session < 3; session++)
        for (let at = 0; at <= 45; at++) {
          const out = run(CLEAN, seed * 31, {
            crash: { session, at },
          });
          for (const [law, x] of out.broken) laws.add(`${law}: ${x}`);
          out.reached.forEach((x) => reached.add(x));
        }
    expect([...laws]).toEqual([]);
    expect([...reached]).toContain('crashBetweenSnapshotAndHead');
    expect([...reached]).toContain('crashBetweenHeadAndPrune');
  });
});

const loadedJournal = (w: World, cfg: Cfg = CLEAN) => {
  const j = new Journal(w, cfg);
  j.load();
  w.drain();
  return j;
};
const reload = (w: World, cfg: Cfg = CLEAN) => {
  w.crash();
  const k = new Journal(w, cfg);
  const h = k.load();
  w.drain();
  return { k, h };
};
const stepOnly = (w: World, outcome: Outcome = 'ok') =>
  w.step(w.runnable()[0], outcome);
const storeText = (w: World) => JSON.stringify([...w.store.entries()].sort());

describe('MODEL journal: pinned schedules', () => {
  it('two facts recorded as one group survive a crash together or not at all; recorded apart they can split', () => {
    for (let crashAt = 0; crashAt <= 4; crashAt++) {
      const w = new World();
      const j = loadedJournal(w);
      j.record([10, 11]);
      for (let i = 0; i < crashAt && w.runnable().length; i++) stepOnly(w);
      expect([[], [10, 11]]).toContainEqual(reload(w).h.value);
    }
    const w = new World();
    const j = loadedJournal(w);
    j.record([10]);
    stepOnly(w);
    j.record([11]);
    stepOnly(w);
    expect(w.store.has(batchKey(1))).toBe(true);
    expect(reload(w).h.value).toEqual([10]);
  });

  it('a record before load rejects with "not loaded", and after a failed append a later record settles as rejected with the failure reason', () => {
    const w = new World();
    const j = new Journal(w, CLEAN);
    const early = j.record([1]);
    expect([early.status, early.reason]).toEqual(['rejected', NOT_LOADED]);
    j.load();
    w.drain();
    const a = j.record([2]);
    stepOnly(w);
    stepOnly(w, 'rejectBefore');
    stepOnly(w);
    const later = j.record([3]);
    const refused = w.answered.find((x) => x.outcome !== 'ok')?.reason;
    expect(refused).toMatch(/^storage refused set j:1/);
    expect(j.failed()).toBe(refused);
    expect([a.status, a.reason]).toEqual(['rejected', refused]);
    expect([later.status, later.reason]).toEqual(['rejected', refused]);
  });

  it('after a prune completes, the next snapshot records the floor that prune reached', () => {
    const w = new World();
    const j = loadedJournal(w);
    for (let i = 1; i <= 3; i++) {
      j.record([i]);
      w.drain();
    }
    j.compact();
    w.drain();
    j.record([4]);
    w.drain();
    j.compact();
    w.drain();
    const snap = w.store.get(SNAP) as StoredSnap;
    expect([snap.seq, snap.prunedBelow]).toEqual([4, 3]);
  });

  const clearWithAppendInFlight = (crashAt = Infinity) => {
    const w = new World();
    const j = loadedJournal(w);
    const a = j.record([1]);
    stepOnly(w);
    const b = j.record([2]);
    const c = j.clear();
    const late = j.record([3]);
    for (let i = 0; i < crashAt && w.runnable().length; i++) stepOnly(w);
    return { w, a, b, c, late };
  };

  it('clear with an append in flight: the in-flight record resolves on landing, the rest reject, a new journal loads the initial state', () => {
    const { w, a, b, c, late } = clearWithAppendInFlight();
    expect([a, b, late, c].map((h) => h.status)).toEqual([
      'resolved',
      'rejected',
      'rejected',
      'resolved',
    ]);
    expect([b.reason, late.reason]).toEqual([CLEARED, CLEARED]);
    expect(reload(w).h.value).toEqual([]);
    expect([...w.store.keys()].sort()).toEqual([HEAD, SNAP]);
  });

  it('clear with an append in flight, crashed at every step: a prefix before its snapshot lands, the initial state after', () => {
    for (let crashAt = 0; crashAt <= 10; crashAt++) {
      const { w, c } = clearWithAppendInFlight(crashAt);
      const landed = w.answered.some(
        (a) => a.kind === 'set' && a.key === SNAP && a.outcome === 'ok',
      );
      const got = reload(w).h.value;
      if (landed || c.status === 'resolved') expect(got).toEqual([]);
      else expect([[], [1]]).toContainEqual(got);
    }
  });

  const lateBatchThenClear = (cfg: Cfg) => {
    const w = new World();
    const j = loadedJournal(w, cfg);
    const a = j.record([1]);
    w.drain();
    const b = j.record([2]);
    stepOnly(w);
    stepOnly(w, 'rejectAfter');
    stepOnly(w);
    const c = j.clear();
    w.drain();
    return { w, j, a, b, c };
  };

  it('clear after a batch landed although its write rejected: a new journal still loads the initial state', () => {
    const { w, j, a, b, c } = lateBatchThenClear(CLEAN);
    expect(j.failed()).not.toBeNull();
    expect([a.status, b.status, c.status]).toEqual([
      'resolved',
      'rejected',
      'resolved',
    ]);
    expect(reload(w).h.value).toEqual([]);
  });

  it('a clear snapshot at the durable sequence number instead of above every attempted one leaves the late batch above it, so a new journal does not load the initial state', () => {
    const { w, c } = lateBatchThenClear({ mutant: 'clearAtDurable' });
    expect(c.status).toBe('resolved');
    expect(w.store.has(batchKey(2))).toBe(true);
    const { h } = reload(w);
    expect([h.status, h.reason]).toEqual(['rejected', UNREADABLE]);
  });

  it('when the clear snapshot write rejects before it lands, clear rejects and storage is unchanged', () => {
    const w = new World();
    const j = loadedJournal(w);
    j.record([1]);
    w.drain();
    const before = storeText(w);
    const c = j.clear();
    stepOnly(w);
    stepOnly(w, 'rejectBefore');
    w.drain();
    const refused = w.answered.find((a) => a.outcome !== 'ok')?.reason;
    expect(refused).toMatch(/^storage refused set j:snap/);
    expect([c.status, c.reason, j.failed()]).toEqual([
      'rejected',
      refused,
      refused,
    ]);
    expect(storeText(w)).toBe(before);
    expect(reload(w).h.value).toEqual([1]);
  });

  it('when the compaction snapshot write is refused in any way, compact() rejects with the reason storage gave and the journal fails with it', () => {
    for (const how of ['rejectBefore', 'rejectAfter', 'rejectLate'] as const) {
      const w = new World();
      const j = loadedJournal(w);
      j.record([1]);
      w.drain();
      const c = j.compact();
      stepOnly(w, how);
      stepOnly(w);
      const refused = w.answered.find((a) => a.outcome !== 'ok')?.reason;
      expect(refused).toMatch(/^storage refused set j:snap/);
      expect([c.status, c.reason, j.failed()]).toEqual([
        'rejected',
        refused,
        refused,
      ]);
      const later = j.record([2]);
      expect([later.status, later.reason]).toEqual(['rejected', refused]);
    }
  });

  const compactAfterAppendFailure = (cfg: Cfg) => {
    const w = new World();
    const j = loadedJournal(w, cfg);
    j.record([1]);
    w.drain();
    j.record([2]);
    w.drain();
    j.record([3]);
    stepOnly(w);
    const c = j.compact();
    const writing = (key: string) =>
      w
        .runnable()
        .find((p) => p.op?.kind === 'set' && p.op.key === key) as Proc;
    const append = writing(batchKey(3));
    const snap = writing(SNAP);
    w.step(append, 'rejectBefore');
    w.step(append);
    return { w, j, c, snap };
  };

  it("a compaction whose snapshot is refused after an append already failed rejects with the first failure's reason, not its own write's", () => {
    const { w, j, c, snap } = compactAfterAppendFailure(CLEAN);
    w.step(snap, 'rejectBefore');
    w.step(snap);
    const [first, own] = w.answered
      .filter((a) => a.outcome !== 'ok')
      .map((a) => a.reason);
    expect(first).not.toBe(own);
    expect(j.failed()).toBe(first);
    expect([c.status, c.reason]).toEqual(['rejected', first]);
  });

  it('a compaction whose snapshot lands after an append failed finishes its prune and resolves', () => {
    const { w, j, c } = compactAfterAppendFailure(CLEAN);
    w.drain();
    expect(j.failed()).not.toBeNull();
    expect(w.store.has(batchKey(1))).toBe(false);
    expect(c.status).toBe('resolved');
  });

  it('clear() on a failed journal still waits for the compaction and the append in flight before it writes', () => {
    const clearRunsAtOnce = (cfg: Cfg) => {
      const runsAtOnce: boolean[] = [];
      const behindCompaction = compactAfterAppendFailure(cfg);
      expect(behindCompaction.j.failed()).not.toBeNull();
      behindCompaction.w.as('clear', () => behindCompaction.j.clear());
      runsAtOnce.push(
        behindCompaction.w.runnable().some((p) => p.tag === 'clear'),
      );
      const w = new World();
      const j = loadedJournal(w, cfg);
      j.record([1]);
      w.drain();
      const a = j.record([2]);
      stepOnly(w);
      const c = j.compact();
      const snap = w
        .runnable()
        .find((p) => p.op?.kind === 'set' && p.op.key === SNAP) as Proc;
      w.step(snap, 'rejectBefore');
      w.step(snap);
      const appending = () =>
        w
          .runnable()
          .some((p) => p.op?.kind === 'set' && p.op.key === batchKey(2));
      expect([c.status, a.status, j.failed() !== null, appending()]).toEqual([
        'rejected',
        'rejected',
        true,
        true,
      ]);
      w.as('clear', () => j.clear());
      runsAtOnce.push(w.runnable().some((p) => p.tag === 'clear'));
      return runsAtOnce;
    };
    expect(clearRunsAtOnce(CLEAN)).toEqual([false, false]);
    expect(clearRunsAtOnce({ mutant: 'clearNoWaitWhenFailed' })).toEqual([
      true,
      true,
    ]);
  });

  it('an idle journal starts the batch at the first tick: a record submitted after that tick waits for the next batch', () => {
    const batches = (cfg: Cfg) => {
      const w = new World();
      const j = loadedJournal(w, cfg);
      j.record([1]);
      j.record([2]);
      stepOnly(w);
      j.record([3]);
      w.drain();
      return w.answered
        .filter((a) => a.kind === 'set' && a.key !== SNAP)
        .map((a) => (a.value as StoredBatch).records);
    };
    expect(batches(CLEAN)).toEqual([[1, 2], [3]]);
    expect(batches({ mutant: 'debounceStart' })).toEqual([[1, 2, 3]]);
    expect(batches({ mutant: 'twoTickStart' })).toEqual([[1, 2, 3]]);
  });

  const lateAppend = (w: World) => {
    const j = loadedJournal(w);
    const a = j.record([1]);
    w.drain();
    const b = j.record([2]);
    stepOnly(w);
    stepOnly(w, 'rejectLate');
    stepOnly(w);
    const refused = w.answered.find((x) => x.outcome !== 'ok')?.reason;
    expect([a.status, b.status, b.reason]).toEqual([
      'resolved',
      'rejected',
      refused,
    ]);
    expect(w.store.has(batchKey(2))).toBe(false);
    return j;
  };

  it('a batch whose write was refused and that lands after the crash appears in the next load, though none of its records was released', () => {
    const w = new World();
    lateAppend(w);
    w.crash();
    w.land(w.late[0]);
    const { h } = reload(w);
    expect(h.value).toEqual([1, 2]);
  });

  it('clear after a refused batch write that lands late, below the clear snapshot and in the next session: a new journal loads the initial state and the next compaction removes the key', () => {
    const w = new World();
    const j = lateAppend(w);
    j.clear();
    for (let i = 0; i < 6; i++) stepOnly(w);
    expect(w.store.has(batchKey(1))).toBe(false);
    w.crash();
    const k = new Journal(w, CLEAN);
    const h = k.load();
    w.land(w.late[0]);
    w.drain();
    expect(h.value).toEqual([]);
    expect(w.store.has(batchKey(2))).toBe(true);
    const t = k.record([3]);
    w.drain();
    k.compact();
    w.drain();
    expect(t.status).toBe('resolved');
    expect([...w.store.keys()].sort()).toEqual([batchKey(4), HEAD, SNAP]);
    expect(reload(w).h.value).toEqual([3]);
  });

  describe('a refused write that lands after a later operation on its key', () => {
    const refusedAndUntouched = (w: World, cfg: Cfg = CLEAN) => {
      const { k, h } = reload(w, cfg);
      const from = w.answered.length;
      const t = k.record([99]);
      k.compact();
      k.clear();
      w.drain();
      return {
        refused: h.status === 'rejected' && h.reason === UNREADABLE,
        recordRefused: t.reason === NOT_LOADED,
        untouched: w.answered.slice(from).every((a) => a.kind === 'get'),
        value: h.value,
      };
    };
    const refusedShape = {
      refused: true,
      recordRefused: true,
      untouched: true,
    };

    const staleMiddle = (cfg: Cfg) => {
      const w = new World();
      w.perKeyOrder = false;
      lateAppend(w);
      const { k } = reload(w, cfg);
      const t3 = k.record([3]);
      w.drain();
      const t4 = k.record([4]);
      w.drain();
      expect([t3.status, t4.status]).toEqual(['resolved', 'resolved']);
      w.land(w.late[0]);
      return w;
    };

    it('a batch refused late that lands in the middle, under a batch that names its replacement, makes load refuse and write nothing', () => {
      expect(refusedAndUntouched(staleMiddle(CLEAN))).toMatchObject(
        refusedShape,
      );
    });

    it('a load that ignores the predecessor a batch names returns the stale batch in the middle', () => {
      const r = refusedAndUntouched(staleMiddle(CLEAN), {
        mutant: 'loadIgnoresPrev',
      });
      expect(r.value).toEqual([1, 2, 4]);
    });

    const snapshotBackOne = (dropHead = false) => {
      const w = new World();
      w.perKeyOrder = false;
      const j = loadedJournal(w);
      j.record([1]);
      w.drain();
      j.record([2]);
      w.drain();
      j.compact();
      stepOnly(w, 'rejectLate');
      stepOnly(w);
      const { k } = reload(w);
      const t3 = k.record([3]);
      w.drain();
      k.compact();
      w.drain();
      const t4 = k.record([4]);
      w.drain();
      expect([t3.status, t4.status]).toEqual(['resolved', 'resolved']);
      expect((w.store.get(SNAP) as StoredSnap).seq).toBe(3);
      if (dropHead) w.store.delete(HEAD);
      w.land(w.late[0]);
      expect((w.store.get(SNAP) as StoredSnap).seq).toBe(2);
      return w;
    };

    it('a compaction snapshot refused late that lands one below the next snapshot makes load refuse and write nothing: the head is above it', () => {
      expect(refusedAndUntouched(snapshotBackOne())).toMatchObject(
        refusedShape,
      );
    });

    it('a compaction snapshot refused late that lands one below the next snapshot, with no head on storage (as after a crash between the snapshot and the head), makes load refuse and write nothing: the batch after the newer snapshot names that snapshot', () => {
      expect(refusedAndUntouched(snapshotBackOne(true))).toMatchObject(
        refusedShape,
      );
    });

    const snapshotBackBesideAppend = (dropHead = false) => {
      const w = new World();
      w.perKeyOrder = false;
      const j = loadedJournal(w);
      j.record([1]);
      w.drain();
      j.record([2]);
      w.drain();
      j.compact();
      stepOnly(w, 'rejectLate');
      stepOnly(w);
      const { k } = reload(w);
      k.record([3]);
      w.drain();
      k.record([4]);
      stepOnly(w);
      k.compact();
      const writing = (key: string) =>
        w
          .runnable()
          .find((p) => p.op?.kind === 'set' && p.op.key === key) as Proc;
      const snap = writing(SNAP);
      const append = writing(batchKey(4));
      w.step(snap);
      w.step(snap);
      w.step(append);
      w.step(append);
      w.drain();
      const t5 = k.record([5]);
      w.drain();
      expect(t5.status).toBe('resolved');
      const b4 = w.store.get(batchKey(4)) as StoredBatch;
      const b5 = w.store.get(batchKey(5)) as StoredBatch;
      expect([b4.snap, b5.snap, b5.prev]).toEqual([0, 3, b4.id]);
      if (dropHead) w.store.delete(HEAD);
      w.land(w.late[0]);
      expect((w.store.get(SNAP) as StoredSnap).seq).toBe(2);
      return w;
    };

    it('a compaction snapshot refused late that lands under a batch naming a newer snapshot makes load refuse and write nothing, with the head on storage and without it, though every batch names its predecessor', () => {
      for (const dropHead of [false, true])
        expect(
          refusedAndUntouched(snapshotBackBesideAppend(dropHead)),
        ).toMatchObject(refusedShape);
    });

    it('a load that ignores the snapshot a batch names reads past a snapshot that went backwards when no head is on storage', () => {
      const r = refusedAndUntouched(snapshotBackBesideAppend(true), {
        mutant: 'loadIgnoresSnapRef',
      });
      expect(r.value).toEqual([1, 2, 3, 4, 5]);
    });

    const clearOvertaken = (cfg: Cfg) => {
      const w = new World();
      w.perKeyOrder = false;
      const j = loadedJournal(w, cfg);
      j.record([1]);
      w.drain();
      const comp = j.compact();
      stepOnly(w, 'rejectLate');
      stepOnly(w);
      const c = j.clear();
      w.drain();
      expect([comp.status, c.status]).toEqual(['rejected', 'resolved']);
      w.land(w.late[0]);
      return w;
    };

    it('a compaction snapshot refused late lands over the clear snapshot of the same session: the head of the clear is above it, so a new journal refuses to load and writes nothing, and the cleared journal does not come back', () => {
      expect(refusedAndUntouched(clearOvertaken(CLEAN))).toMatchObject(
        refusedShape,
      );
    });

    it('a cleared journal comes back when clear writes no head, or when load ignores the head', () => {
      expect(
        reload(clearOvertaken({ mutant: 'clearSkipsHead' })).h.value,
      ).toEqual([1]);
      expect(
        reload(clearOvertaken(CLEAN), { mutant: 'loadIgnoresHead' }).h.value,
      ).toEqual([1]);
    });

    it('a batch refused late lands over the newest batch, which the next session wrote at the same number, and a released record is lost: nothing after it names it, so load cannot see it', () => {
      const w = new World();
      w.perKeyOrder = false;
      lateAppend(w);
      const { k } = reload(w);
      const t = k.record([3]);
      w.drain();
      expect(t.status).toBe('resolved');
      w.land(w.late[0]);
      expect(reload(w).h.value).toEqual([1, 2]);
    });

    const snapshotBackAcrossGap = (cfg: Cfg) => {
      const w = new World();
      w.perKeyOrder = false;
      const j = loadedJournal(w, cfg);
      j.record([1]);
      w.drain();
      j.record([2]);
      w.drain();
      j.compact();
      stepOnly(w, 'rejectLate');
      stepOnly(w);
      const { k } = reload(w, cfg);
      const t3 = k.record([3]);
      w.drain();
      const t4 = k.record([4]);
      w.drain();
      k.compact();
      w.drain();
      expect([t3.status, t4.status]).toEqual(['resolved', 'resolved']);
      expect((w.store.get(SNAP) as StoredSnap).seq).toBe(4);
      w.land(w.late[0]);
      expect((w.store.get(SNAP) as StoredSnap).seq).toBe(2);
      return w;
    };

    it('a compaction snapshot refused late lands after the next session compacted two higher: no batch above the stale snapshot is read, but the head is above it, so load refuses and writes nothing instead of losing released records', () => {
      expect(refusedAndUntouched(snapshotBackAcrossGap(CLEAN))).toMatchObject(
        refusedShape,
      );
    });

    it('the snapshot goes back across the pruned gap and released records are lost when the head holds the previous snapshot, or when load ignores the head', () => {
      const prevHead: Cfg = { mutant: 'headHoldsPreviousSnapshot' };
      expect(reload(snapshotBackAcrossGap(prevHead), prevHead).h.value).toEqual(
        [1, 2],
      );
      expect(
        reload(snapshotBackAcrossGap(CLEAN), { mutant: 'loadIgnoresHead' }).h
          .value,
      ).toEqual([1, 2]);
    });

    it('a refused clear lands late above the snapshot and its head, after the next session reused its number: nothing on storage is above the stale snapshot, so load cannot see it and a released record is lost', () => {
      const w = new World();
      w.perKeyOrder = false;
      const j = loadedJournal(w);
      j.record([1]);
      w.drain();
      const c1 = j.compact();
      w.drain();
      expect(c1.status).toBe('resolved');
      j.record([2]);
      w.drain();
      const cl = w.as('clear', () => j.clear());
      stepOnly(w);
      stepOnly(w, 'rejectLate');
      stepOnly(w);
      expect(cl.status).toBe('rejected');
      expect([
        (w.store.get(SNAP) as StoredSnap).seq,
        (w.store.get(HEAD) as StoredHead).seq,
      ]).toEqual([1, 1]);
      const { k, h } = reload(w);
      expect(h.value).toEqual([1, 2]);
      const t3 = k.record([3]);
      w.drain();
      expect(t3.status).toBe('resolved');
      w.land(w.late.find((l) => l.key === SNAP) as Late);
      expect([
        (w.store.get(SNAP) as StoredSnap).seq,
        (w.store.get(HEAD) as StoredHead).seq,
      ]).toEqual([3, 1]);
      const read = oracleRead(w.store);
      expect(read !== 'unreadable' && unseenShape(w.answered, read)).toBe(
        'stale clear above the head',
      );
      expect(reload(w).h.value).toEqual([]);
    });

    it('an old head lands late, then an old snapshot above it, after a newer snapshot and head: nothing on storage is above the stale snapshot, so load cannot see it and two released records are lost', () => {
      const w = new World();
      w.perKeyOrder = false;
      const j = loadedJournal(w);
      j.record([1]);
      w.drain();
      const c1 = j.compact();
      stepOnly(w);
      stepOnly(w);
      stepOnly(w, 'rejectLate');
      stepOnly(w);
      expect([c1.status, (w.store.get(SNAP) as StoredSnap).seq]).toEqual([
        'rejected',
        1,
      ]);
      expect(w.store.has(HEAD)).toBe(false);
      const { k } = reload(w);
      k.record([2]);
      w.drain();
      const c2 = k.compact();
      stepOnly(w, 'rejectLate');
      stepOnly(w);
      expect(c2.status).toBe('rejected');
      const third = reload(w);
      expect(third.h.value).toEqual([1, 2]);
      const t3 = third.k.record([3]);
      w.drain();
      const t4 = third.k.record([4]);
      w.drain();
      const c3 = third.k.compact();
      w.drain();
      expect([t3.status, t4.status, c3.status]).toEqual([
        'resolved',
        'resolved',
        'resolved',
      ]);
      expect([...w.store.keys()].sort()).toEqual([batchKey(4), HEAD, SNAP]);
      expect((w.store.get(HEAD) as StoredHead).seq).toBe(4);
      const late = (key: string) => w.late.find((l) => l.key === key) as Late;
      w.land(late(HEAD));
      w.land(late(SNAP));
      expect([
        (w.store.get(SNAP) as StoredSnap).seq,
        (w.store.get(HEAD) as StoredHead).seq,
      ]).toEqual([2, 1]);
      const read = oracleRead(w.store);
      expect(read !== 'unreadable' && unseenShape(w.answered, read)).toBe(
        'stale snapshot under a stale head',
      );
      expect(reload(w).h.value).toEqual([1, 2]);
    });

    it('a batch refused late that lands after the clear pruned its key stays below the clear snapshot, is ignored, and the next compaction removes it', () => {
      const w = new World();
      w.perKeyOrder = false;
      const j = lateAppend(w);
      const c = j.clear();
      w.drain();
      expect(c.status).toBe('resolved');
      w.land(w.late[0]);
      expect(w.store.has(batchKey(2))).toBe(true);
      const { k, h } = reload(w);
      expect(h.value).toEqual([]);
      k.record([3]);
      w.drain();
      k.compact();
      w.drain();
      expect([...w.store.keys()].sort()).toEqual([batchKey(4), HEAD, SNAP]);
    });

    it('a batch refused late that lands after the next session read its key as missing appears only in the session after, when the next one wrote nothing', () => {
      const w = new World();
      w.perKeyOrder = false;
      lateAppend(w);
      const { h } = reload(w);
      expect(h.value).toEqual([1]);
      w.land(w.late[0]);
      expect(reload(w).h.value).toEqual([1, 2]);
    });
  });

  it('records submitted in one synchronous turn share a batch even when the journal was idle', () => {
    const turn = (cfg: Cfg) => {
      const w = new World();
      const j = loadedJournal(w, cfg);
      j.record([1]);
      j.record([2]);
      w.drain();
      return w.answered.filter((a) => a.kind === 'set' && a.key !== SNAP)
        .length;
    };
    expect(turn(CLEAN)).toBe(1);
    expect(turn({ mutant: 'startWithoutMicrotask' })).toBe(2);
  });

  it('a second compact() while one runs joins it, so only one snapshot is written', () => {
    const w = new World();
    const j = loadedJournal(w);
    j.record([1]);
    w.drain();
    const first = j.compact();
    const second = j.compact();
    w.drain();
    expect(second).toBe(first);
    expect(first.status).toBe('resolved');
    expect(
      w.answered.filter((a) => a.kind === 'set' && a.key === SNAP).length,
    ).toBe(1);
  });

  it('a prune cut short by a crash is finished by the next session from the floor the snapshot recorded', () => {
    const leftover = (cfg: Cfg) => {
      const w = new World();
      const j = loadedJournal(w, cfg);
      for (let i = 1; i <= 4; i++) {
        j.record([i]);
        w.drain();
      }
      j.compact();
      for (let i = 0; i < 5; i++) stepOnly(w);
      const { k } = reload(w, cfg);
      k.record([5]);
      w.drain();
      k.compact();
      w.drain();
      return [...w.store.keys()].filter((key) => keySeq(key) !== null).sort();
    };
    expect(leftover(CLEAN)).toEqual([batchKey(5)]);
    expect(leftover({ mutant: 'forgetFloor' })).toEqual([
      batchKey(2),
      batchKey(3),
      batchKey(5),
    ]);
  });

  it('a second writer on one journal overwrites a released record, so one writer at a time is required', () => {
    const w = new World();
    const a = loadedJournal(w);
    const b = loadedJournal(w);
    const first = a.record([1]);
    w.drain();
    const second = b.record([2]);
    w.drain();
    expect([first.status, second.status]).toEqual(['resolved', 'resolved']);
    expect(reload(w).h.value).toEqual([2]);
  });

  it('a torn value, which atomic keys rule out, makes load refuse rather than return a wrong prefix', () => {
    const w = new World();
    const j = loadedJournal(w);
    j.record([1]);
    w.drain();
    w.store.set(batchKey(1), '{"v":1,"reco');
    const { h } = reload(w);
    expect([h.status, h.reason]).toEqual(['rejected', UNREADABLE]);
  });

  it('a rejected prune leaves the journal working, and the next compaction prunes again', () => {
    const w = new World();
    const j = loadedJournal(w);
    j.record([1]);
    w.drain();
    j.record([2]);
    w.drain();
    const first = j.compact();
    for (let i = 0; i < 4; i++) stepOnly(w);
    stepOnly(w, 'rejectBefore');
    stepOnly(w);
    expect(first.status).toBe('resolved');
    expect(j.failed()).toBeNull();
    expect(w.store.has(batchKey(1))).toBe(true);
    const t = j.record([3]);
    w.drain();
    j.compact();
    w.drain();
    expect(t.status).toBe('resolved');
    expect(w.store.has(batchKey(1))).toBe(false);
    expect(reload(w).h.value).toEqual([1, 2, 3]);
  });
});
