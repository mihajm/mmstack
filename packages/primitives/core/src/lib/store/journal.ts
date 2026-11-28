/** A stored value and the rank kept beside it. */
export type JournalEntry = { readonly value: unknown; readonly rank: number };

type MaybePromise<T> = T | Promise<T>;

/**
 * The storage a journal writes through: a key-value store with one guarded write.
 *
 * `get(key)` returns the committed value with its rank, or `undefined` for a missing key.
 * `claim(key, value, rank)` stores the value under the rank only if the key is empty or holds a lower
 * rank, as one atomic step. It resolves `true` when the value is stored and committed, and `false` when
 * it is refused because the key holds an equal or higher rank; a refusal is definitive, the write
 * never applies. Anything else (an error, a timeout, a write whose fate is not known) must throw or
 * reject, never answer `false`; an answer that is neither `true` nor `false` is taken as a write whose
 * fate is not known. Nothing else is asked of the store: any number of writers may share it.
 * `del(key)` is not used by the journal.
 *
 * A store keeps its own copy of each value it is given, as IndexedDB and {@link memoryJournalPort} do:
 * the journal hands a claim its own objects, and may hand the same ones to a later claim, so a store
 * must never change a value it was given.
 *
 * Use {@link journalStore} to build one over a store of idb-keyval's shape.
 */
export type JournalStore = {
  get(key: string): MaybePromise<JournalEntry | undefined>;
  claim(key: string, value: unknown, rank: number): MaybePromise<boolean>;
  del?(key: string): MaybePromise<void>;
};

/**
 * A store of idb-keyval's shape. `update(key, updater)` must run the updater inside one read-write
 * transaction, pass it `undefined` for a missing key, write what it returns, and write nothing and
 * reject when it throws. Like any journal store it keeps its own copy of what it writes, as IndexedDB
 * does.
 */
export type JournalKeyValueStore = {
  get(key: string): MaybePromise<unknown>;
  update(key: string, updater: (old: unknown) => unknown): MaybePromise<void>;
  del?(key: string): MaybePromise<void>;
};

/** Which of a journal's two stored values a port reads or claims. */
export type JournalPart = 'log' | 'snap';

/**
 * Where a journal keeps its two stored values. `read` returns the stored entry of one part or
 * `undefined`; `claim` is the store's guarded write on that part. Use {@link storeJournalPort} or
 * {@link memoryJournalPort} rather than writing one.
 */
export type JournalPort = {
  read(part: JournalPart): Promise<JournalEntry | undefined>;
  claim(part: JournalPart, value: unknown, rank: number): Promise<boolean>;
};

/** A journal's position: the rank of the last batch it knows, and the journal instance that wrote it. */
export type JournalTip = { readonly rank: number; readonly instance: string };

/** What a load resolves with: the state and the position it was read at. */
export type JournalLoad<S> = { readonly state: S; readonly tip: JournalTip };

/**
 * How a journal folds and checks what it holds. Every option is read once, when the journal is
 * created, and `initial` is copied then. `fold` must be pure and deterministic. `isRecord` checks
 * every record given to `record()` and every record read back at load; `isState` checks every
 * snapshot state read back at load; a value they refuse at load makes the load reject. A `fold` that
 * throws takes the journal out of service: at load the load rejects with `'unreadable'`, and on a
 * batch that was stored the journal ends with the fold's reason (given as `'fold: <word>'` when it is
 * one of the journal's own words, as below). `fold`, `isRecord` and `isState` must be pure and must
 * not call the journal; one that does is promised nothing beyond every promise of the journal
 * settling.
 *
 * `compactAfter` is the number of batches the stored log may keep before the journal writes a
 * snapshot and trims them, checked after each stored append: a whole number of at least 1, or
 * `Infinity` for never. Default 32. A load that finds more batches than that writes nothing: the
 * snapshot goes out with the first `record()` or `compact()` after it, before that record's append.
 * A `clear()` or `close()` that comes first drops it, so a journal that is loaded and never used
 * makes no store call.
 */
export type JournalOptions<R, S> = {
  readonly fold: (state: S, record: R) => S;
  readonly initial: S;
  readonly isRecord: (value: unknown) => value is R;
  readonly isState: (value: unknown) => value is S;
  readonly compactAfter?: number;
};

/**
 * An ordered, durable journal of records folded into a state. Records are appended in batches, and a
 * record's promise resolves only once its batch is stored. Any number of journals may write the same
 * keys: the store decides which append takes each place, and a journal that loses one stops.
 *
 * Every rejection is an `Error` whose message is one of: `'not loaded'` (the load has not resolved,
 * or it was refused), `'unreadable'` (the load refused what storage holds, a read failed, or the
 * loaded state cannot be copied), `'moved'` (another journal wrote the place this one claimed),
 * `'cleared'`, `'closed'`, `'exhausted'` (the sequence numbers ran out), `'invalid'` (a record refused
 * at the call; the journal goes on), the reason of a fold that threw on a stored batch, or the reason
 * storage gave for a write whose fate is not known. For a storage failure the `cause` is the value
 * the store threw or rejected with, `undefined` when it rejected with nothing, and a reason that is
 * one of the words above is given as `'storage: <word>'` (`'storage: moved'`), so that a failure never
 * reads as a refusal. A fold that throws on a stored batch gives its reason the same way, as
 * `'fold: <word>'` (`'fold: moved'`). `'not loaded'` comes first; otherwise a journal that has stopped gives the first
 * reason it stopped for.
 */
export type Journal<R, S> = {
  /**
   * Reads the log, then the snapshot, and resolves with the fold of the snapshot and every batch above
   * it, and the position read. Rejects with `'unreadable'`, writing nothing, when either read fails or
   * storage holds a value outside the format, a newer format, or a value the options refuse. A second
   * call returns the first call's promise. A load only reads: when the log holds more batches than
   * `compactAfter`, the snapshot waits for the first `record()` or `compact()`.
   */
  load(): Promise<JournalLoad<S>>;
  /**
   * Records one group: an array is one group, any other value is a group of one, so a record type
   * must not be an array. A group goes in one batch. Resolves only when that batch is stored; records
   * submitted in one synchronous turn share a batch.
   *
   * The group is taken at the call: it is copied with one structured clone and each copy is checked
   * with `isRecord`, so changing the records afterwards changes nothing. A group that cannot be copied,
   * or holds a record `isRecord` refuses, rejects with `'invalid'` at once (its `cause` is the copy's
   * error, when there is one); nothing of it is stored and the journal goes on.
   */
  record(records: R | readonly R[]): Promise<void>;
  /**
   * The fold of everything this journal knows is stored, or the initial state before the load. The
   * value is the journal's own, not a copy, and must not be changed. It is a new object whenever the
   * stored state changes, since the fold returns a new state, so a caller may compare it by identity.
   */
  durable(): S;
  /**
   * The last position this journal loaded or was told is stored, or null before the load: a new
   * object at each call. Kept after the journal stops.
   */
  tip(): JournalTip | null;
  /**
   * Writes a snapshot of the stored state, so that the next append trims the batches it covers.
   * Resolves without a write when nothing was stored above the last snapshot this journal knows; a
   * call while one runs joins it. A compaction waits for the append in the store's hands and goes
   * before the next one.
   */
  compact(): Promise<void>;
  /**
   * Discards everything: appends a clear batch, and resolves when it is stored. The journal stops
   * taking records at the call: every record and compaction not yet in the store's hands rejects with
   * `'cleared'`. A batch already in the store's hands settles by its answer.
   */
  clear(): Promise<void>;
  /**
   * Stops the journal at once: no record is taken after it, and every open promise rejects with
   * `'closed'` before it returns, those of a batch in the store's hands too. That batch may still be
   * stored.
   *
   * What the journal was given and has not yet sent is handed to storage inside this call, as one
   * last append: the records submitted since the last append (so a record made in the same turn as
   * `close()` is not dropped), or a `clear()` whose clear batch has not gone out. It is sent only when
   * no append, clear batch or load read is in the store's hands; a snapshot write in the store's hands
   * does not stop it. Records queued behind an append or a clear batch that is still out are not sent.
   * A snapshot is never written at a close, and nothing is sent past the last sequence number or by a
   * journal that has already stopped. Nobody is told whether that last append is stored: its records
   * reject with `'closed'` like the rest, and its answer changes nothing, `durable()`, `tip()` and
   * `failed()` included. No store call is made after `close()` returns.
   */
  close(): void;
  /**
   * The first reason the journal stopped for, other than `clear()` and `close()`: `'moved'`,
   * `'unreadable'`, `'exhausted'`, the store's reason, or the reason of a fold that threw on a stored
   * batch; null while it runs and before the load. Once set it never changes; `clear()` and `close()`
   * do not set it.
   */
  failed(): string | null;
  /**
   * Calls `listener` once, at the moment the journal stops, with the reason later calls reject with
   * (until a load has resolved they reject with `'not loaded'`, as above): `'moved'`, `'exhausted'`,
   * `'unreadable'` for a refused load, the store's or the fold's reason, `'cleared'` when `clear()` is
   * called (not when its batch is stored), or `'closed'`. It is called synchronously, after `failed()`
   * and the other calls already answer as stopped, and before the promises the stop rejects are
   * rejected. Added after the journal stopped, it is called at once.
   * Listeners are called in the order they were added. A listener that throws does not keep the
   * others from being called and does not change the stop: its error is reported as an uncaught
   * error once the stop is done, with `reportError` where the platform has it, else by throwing it
   * in a microtask. Returns a function that removes the listener.
   */
  onEnd(listener: (reason: string) => void): () => void;
  /**
   * The name this journal writes its batches under: the `instance` of {@link JournalTip} once this
   * journal has stored a batch. It is readable as soon as the journal is created, stays the same for
   * the journal's whole life, and differs for every journal created.
   */
  instance(): string;
};

const NOT_LOADED = 'not loaded';
const UNREADABLE = 'unreadable';
const MOVED = 'moved';
const CLOSED = 'closed';
const CLEARED = 'cleared';
const EXHAUSTED = 'exhausted';
const INVALID = 'invalid';
const WORDS: ReadonlySet<string> = new Set([
  NOT_LOADED,
  UNREADABLE,
  MOVED,
  CLOSED,
  CLEARED,
  EXHAUSTED,
  INVALID,
]);
const FORMAT = 2;
const SEQ_MAX = Number.MAX_SAFE_INTEGER;
const COMPACT_AFTER = 32;

type Batch<R> =
  | {
      readonly seq: number;
      readonly inst: string;
      readonly records: readonly R[];
    }
  | { readonly seq: number; readonly inst: string; readonly clear: true };
const isClearBatch = <R>(
  b: Batch<R>,
): b is Extract<Batch<R>, { clear: true }> => 'clear' in b;

type Settle = {
  readonly resolve: () => void;
  readonly reject: (e: Error) => void;
};
type Group<R> = Settle & { readonly records: readonly R[] };
type Flight<R> =
  | { readonly kind: 'get' }
  | {
      readonly kind: 'append';
      readonly tail: readonly Batch<R>[];
      readonly groups: readonly Group<R>[];
      readonly clear: Settle | null;
    }
  | { readonly kind: 'snap'; readonly s: number; readonly waiters: Settle[] };

// a value with no usable string form must not throw inside a store's answer
const reasonOf = (e: unknown): string => {
  try {
    return String(e instanceof Error ? e.message : e);
  } catch {
    return 'unknown';
  }
};
const prefixed = (prefix: string, e: unknown): string => {
  const r = reasonOf(e);
  return WORDS.has(r) ? prefix + r : r;
};
type Stop = { readonly reason: string; readonly cause?: unknown };
const errorOf = (s: Stop) =>
  'cause' in s ? new Error(s.reason, { cause: s.cause }) : new Error(s.reason);
const isSeq = (v: unknown): v is number =>
  Number.isSafeInteger(v) && (v as number) >= 1;
const isInst = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isObj = (v: unknown): v is { readonly [k: string]: unknown } =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const ignore = () => undefined;

// a store may answer or throw synchronously; both become a settled promise
function call<T>(f: () => MaybePromise<T>): Promise<T> {
  try {
    return Promise.resolve(f());
  } catch (e) {
    return Promise.reject(e);
  }
}

function mintId(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  if (c?.getRandomValues)
    return Array.from(c.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
  // the time prefix keeps it non-empty even when Math.random() returns 0
  return Date.now().toString(36) + Math.random().toString(36).substring(2);
}

type Decoded<R, S> = {
  readonly state: S;
  readonly tip: JournalTip;
  readonly tail: readonly Batch<R>[];
  readonly floor: number;
};

function readBatch<R>(
  b: unknown,
  isRecord: (v: unknown) => v is R,
): Batch<R> | null {
  if (!isObj(b) || !isSeq(b['seq']) || !isInst(b['inst'])) return null;
  const seq = b['seq'];
  if ('clear' in b)
    return b['clear'] === true && !('records' in b)
      ? { seq, inst: b['inst'], clear: true }
      : null;
  const recs = b['records'];
  return Array.isArray(recs) && recs.every(isRecord)
    ? { seq, inst: b['inst'], records: recs }
    : null;
}

function decode<R, S>(
  log: unknown,
  snap: unknown,
  o: JournalOptions<R, S>,
): Decoded<R, S> | null {
  const tail: Batch<R>[] = [];
  let logRank = 0;
  if (log !== undefined) {
    if (!isObj(log) || !isSeq(log['rank'])) return null;
    const v = log['value'];
    if (!isObj(v) || v['v'] !== FORMAT) return null;
    const bs = v['batches'];
    if (!Array.isArray(bs) || bs.length === 0) return null;
    for (const raw of bs) {
      const b = readBatch(raw, o.isRecord);
      if (!b) return null;
      if (tail.length && b.seq !== tail[tail.length - 1].seq + 1) return null;
      tail.push(b);
    }
    if (tail[tail.length - 1].seq !== log['rank']) return null;
    logRank = log['rank'];
  }
  let snapshot: { seq: number; inst: string; state: S } | null = null;
  if (snap !== undefined) {
    if (!isObj(snap) || !isSeq(snap['rank'])) return null;
    const v = snap['value'];
    if (!isObj(v) || v['v'] !== FORMAT) return null;
    const st = v['state'];
    if (v['seq'] !== snap['rank'] || !isInst(v['inst']) || !o.isState(st))
      return null;
    snapshot = { seq: snap['rank'], inst: v['inst'], state: st };
  }
  const s = snapshot?.seq ?? 0;
  if (tail.length && tail[0].seq > s + 1 && !isClearBatch(tail[0])) return null;
  const above = tail.filter((b) => b.seq > s);
  let state = snapshot ? snapshot.state : o.initial;
  for (const b of above)
    state = isClearBatch(b) ? o.initial : b.records.reduce(o.fold, state);
  const rank = Math.max(logRank, s);
  const instance =
    rank > 0 && rank === logRank
      ? tail[tail.length - 1].inst
      : snapshot && rank === s
        ? snapshot.inst
        : '';
  return { state, tip: { rank, instance }, tail: above, floor: s };
}

/**
 * Creates a journal over a port. Call {@link Journal.load} first: until it resolves, `record()`,
 * `compact()` and `clear()` reject with `'not loaded'`, `durable()` returns the initial state, `tip()`
 * null and `failed()` null (or `'unreadable'` once the load was refused).
 *
 * The journal makes one store call at a time. An append claims the log under the next sequence
 * number with the batches kept since the last snapshot and the new batch; if another journal took
 * that number first the append is refused and this journal stops with `'moved'`. A write whose fate
 * is not known stops it with the store's reason, and its records reject: they may or may not be
 * stored. To go on after a journal stops, create and load a new one. The one exception to one call
 * at a time is the last append `close()` sends, which may go out while a snapshot write is in the
 * store's hands.
 *
 * Throws a `RangeError` when `compactAfter` is not a whole number of at least 1 or `Infinity`, and
 * what the copy throws when `initial` cannot be copied.
 */
export function createJournal<R, S>(
  port: JournalPort,
  options: JournalOptions<R, S>,
): Journal<R, S> {
  const { fold, isRecord, isState } = options;
  const compactAfter = options.compactAfter ?? COMPACT_AFTER;
  if (
    compactAfter !== Infinity &&
    !(Number.isInteger(compactAfter) && compactAfter >= 1)
  )
    throw new RangeError(
      'compactAfter must be a whole number of at least 1, or Infinity',
    );
  const initial = structuredClone(options.initial);
  const reader: JournalOptions<R, S> = { fold, initial, isRecord, isState };
  const id = mintId();
  let loading: Promise<JournalLoad<S>> | null = null;
  let loadSettle: {
    resolve: (v: JournalLoad<S>) => void;
    reject: (e: Error) => void;
  } | null = null;
  let loaded = false;
  let first: { read: JournalEntry | undefined } | null = null;
  let gate = true;
  let closed = false;
  let ended: Stop | null = null;
  let failure: string | null = null;
  let tipNow: JournalTip = { rank: 0, instance: '' };
  let stored: JournalTip = tipNow;
  let tail: readonly Batch<R>[] = [];
  let floor = 0;
  let state = initial;
  let queue: Group<R>[] = [];
  let flight: Flight<R> | null = null;
  let waiters: Settle[] = [];
  let compactWanted = false;
  // a load found the log over compactAfter: the first record() asks for the snapshot
  let sizeNoted = false;
  let clearing: Settle | null = null;
  let kicking = false;

  const refusal = (reason: string) => new Error(reason);

  const settleLoad = (ok: boolean, v: JournalLoad<S> | Error) => {
    if (!loadSettle) return;
    const s = loadSettle;
    loadSettle = null;
    if (ok) s.resolve(v as JournalLoad<S>);
    else s.reject(v as Error);
  };

  const rejectFlight = (f: Flight<R>, e: Error) => {
    if (f.kind === 'get') settleLoad(false, e);
    else if (f.kind === 'append') {
      for (const g of f.groups) g.reject(e);
      f.clear?.reject(e);
    } else for (const k of f.waiters) k.reject(e);
  };
  // what a stop rejects is taken first, so a listener that calls back finds nothing left to settle
  const takeOpen = (): Settle[] => {
    const open: Settle[] = [...queue.splice(0), ...waiters.splice(0)];
    compactWanted = false;
    sizeNoted = false;
    if (clearing) open.push(clearing);
    clearing = null;
    return open;
  };

  type Listener = { readonly cb: (reason: string) => void; on: boolean };
  let listeners: Listener[] = [];
  const report = (e: unknown) => {
    const r = (globalThis as { reportError?: (e: unknown) => void })
      .reportError;
    if (typeof r === 'function') r(e);
    else
      queueMicrotask(() => {
        throw e;
      });
  };
  const announce = (reason: string): unknown[] => {
    const now = listeners;
    listeners = [];
    const thrown: unknown[] = [];
    for (const l of now)
      try {
        if (l.on) l.cb(reason);
      } catch (e) {
        thrown.push(e);
      }
    return thrown;
  };
  const begin = (stop: Stop): unknown[] => {
    const fresh = ended === null;
    ended ??= stop;
    gate = false;
    return fresh ? announce(stop.reason) : [];
  };

  const end = (stop: Stop, heard: Flight<R> | null = null) => {
    failure ??= stop.reason;
    const f = flight;
    flight = null;
    const open = takeOpen();
    const thrown = begin(stop);
    const e = errorOf(stop);
    if (heard) rejectFlight(heard, e);
    if (f) rejectFlight(f, e);
    for (const k of open) k.reject(e);
    thrown.forEach(report);
  };

  const loadFailed = (stop: Stop = { reason: UNREADABLE }) => {
    failure ??= UNREADABLE;
    const s = loadSettle;
    loadSettle = null;
    const thrown = begin(stop);
    s?.reject(errorOf(stop));
    thrown.forEach(report);
  };

  const trimmed = (below: number): readonly Batch<R>[] => {
    const above = tail.filter((b) => b.seq > below);
    let at = -1;
    above.forEach((b, i) => {
      if (isClearBatch(b)) at = i;
    });
    return at < 0 ? above : above.slice(at);
  };

  const wantSize = () => {
    if (ended !== null) return;
    if (trimmed(floor).length > compactAfter) compactWanted = true;
  };

  const issueRead = (part: JournalPart) => {
    const f: Flight<R> = { kind: 'get' };
    flight = f;
    call(() => port.read(part)).then(
      (read) => hearRead(f, part, read, false),
      () => hearRead(f, part, undefined, true),
    );
  };

  const hearRead = (
    f: Flight<R>,
    part: JournalPart,
    read: JournalEntry | undefined,
    failed: boolean,
  ) => {
    if (closed || flight !== f) return;
    flight = null;
    if (failed) return loadFailed();
    if (first === null) {
      first = { read };
      if (!gate) return;
      issueRead(part === 'log' ? 'snap' : 'log');
      return;
    }
    const [log, snap] =
      part === 'snap' ? [first.read, read] : [read, first.read];
    let d: Decoded<R, S> | null;
    try {
      d = decode(log, snap, reader);
    } catch {
      d = null;
    }
    if (!d) return loadFailed();
    let copy: S;
    try {
      copy = structuredClone(d.state);
    } catch (e) {
      return loadFailed({ reason: UNREADABLE, cause: e });
    }
    loaded = true;
    tipNow = d.tip;
    stored = d.tip;
    state = d.state;
    tail = d.tail;
    floor = d.floor;
    settleLoad(true, { state: copy, tip: { ...d.tip } });
    sizeNoted = ended === null && trimmed(floor).length > compactAfter;
  };

  const claim = (
    f: Flight<R>,
    part: JournalPart,
    value: unknown,
    rank: number,
  ) => {
    flight = f;
    call(() => port.claim(part, value, rank)).then(
      (ok) =>
        ok === true
          ? hear(f, 'stored', undefined)
          : ok === false
            ? hear(f, 'refused', undefined)
            : hear(f, 'unknown', ok),
      (e: unknown) => hear(f, 'unknown', e),
    );
  };

  const issueSnap = (s: number, snapState: S, inst: string, ws: Settle[]) =>
    claim(
      { kind: 'snap', s, waiters: ws },
      'snap',
      { v: FORMAT, seq: s, inst, state: snapState },
      s,
    );

  const snapshotNow = () => {
    compactWanted = false;
    issueSnap(tipNow.rank, state, tipNow.instance, waiters.splice(0));
  };

  const issueAppend = (groups: readonly Group<R>[], clear: Settle | null) => {
    const rank = tipNow.rank + 1;
    if (rank > SEQ_MAX)
      return end(
        { reason: EXHAUSTED },
        { kind: 'append', tail: [], groups, clear },
      );
    const batch: Batch<R> =
      clear !== null
        ? { seq: rank, inst: id, clear: true }
        : { seq: rank, inst: id, records: groups.flatMap((g) => g.records) };
    const next = clear !== null ? [batch] : [...trimmed(floor), batch];
    claim(
      { kind: 'append', tail: next, groups, clear },
      'log',
      { v: FORMAT, batches: next },
      rank,
    );
  };

  const hear = (
    f: Flight<R>,
    a: 'stored' | 'refused' | 'unknown',
    cause: unknown,
  ) => {
    if (closed || flight !== f) return;
    flight = null;
    if (f.kind === 'append') heardAppend(f, a, cause);
    else if (f.kind === 'snap') heardSnap(f, a, cause);
  };

  const unknownOutcome = (f: Flight<R>, cause: unknown) => {
    end({ reason: prefixed('storage: ', cause), cause }, f);
  };

  const heardAppend = (
    f: Extract<Flight<R>, { kind: 'append' }>,
    a: 'stored' | 'refused' | 'unknown',
    cause: unknown,
  ) => {
    if (a === 'unknown') return unknownOutcome(f, cause);
    if (a === 'refused') return end({ reason: MOVED }, f);
    const rank = f.tail[f.tail.length - 1].seq;
    tipNow = { rank, instance: id };
    stored = tipNow;
    tail = f.tail;
    const last = f.tail[f.tail.length - 1];
    let folded: S;
    try {
      folded = isClearBatch(last) ? initial : last.records.reduce(fold, state);
    } catch (e) {
      return end({ reason: prefixed('fold: ', e), cause: e }, f);
    }
    state = folded;
    for (const g of f.groups) g.resolve();
    if (f.clear !== null) {
      f.clear.resolve();
      gate = false;
      return;
    }
    wantSize();
    return pump();
  };

  const heardSnap = (
    f: Extract<Flight<R>, { kind: 'snap' }>,
    a: 'stored' | 'refused' | 'unknown',
    cause: unknown,
  ) => {
    if (a === 'unknown') return unknownOutcome(f, cause);
    floor = Math.max(floor, f.s);
    for (const k of f.waiters) k.resolve();
    pump();
  };

  const pump = () => {
    if (!gate || flight !== null) return;
    if (compactWanted) {
      compactWanted = false;
      if (tipNow.rank <= floor) for (const k of waiters.splice(0)) k.resolve();
      else return snapshotNow();
    }
    if (clearing !== null) {
      const c = clearing;
      clearing = null;
      return issueAppend([], c);
    }
    if (queue.length) issueAppend(queue.splice(0), null);
  };

  // an idle journal starts its call in a microtask, so one synchronous turn shares a batch
  const schedule = () => {
    if (kicking || flight !== null) return;
    kicking = true;
    queueMicrotask(() => {
      kicking = false;
      pump();
    });
  };

  // at a close with no append, clear batch or read out: what is queued, or a clear not yet issued
  const handOver = (): { value: unknown; rank: number } | null => {
    const waiting = clearing !== null;
    if (!loaded || (ended !== null && !waiting)) return null;
    if (flight !== null && flight.kind !== 'snap') return null;
    if (!queue.length && !waiting) return null;
    const rank = tipNow.rank + 1;
    if (rank > SEQ_MAX) return null;
    const batches: Batch<R>[] = waiting
      ? [{ seq: rank, inst: id, clear: true }]
      : [
          ...trimmed(floor),
          { seq: rank, inst: id, records: queue.flatMap((g) => g.records) },
        ];
    return { value: { v: FORMAT, batches }, rank };
  };

  const refuseNow = (): Error | null =>
    !loaded ? refusal(NOT_LOADED) : ended && errorOf(ended);

  // the group is the journal's own from here: copied once, and checked on the copy
  const take = (records: R | readonly R[]): readonly R[] | Error => {
    try {
      const group = structuredClone(
        Array.isArray(records) ? records : [records],
      ) as R[];
      return group.every((r) => isRecord(r)) ? group : refusal(INVALID);
    } catch (e) {
      return new Error(INVALID, { cause: e });
    }
  };

  const settled = (): { promise: Promise<void>; settle: Settle } => {
    let settle!: Settle;
    const promise = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    return { promise, settle };
  };

  return {
    load() {
      if (loading) return loading;
      loading = new Promise<JournalLoad<S>>((resolve, reject) => {
        loadSettle = { resolve, reject };
      });
      if (closed) settleLoad(false, refusal(CLOSED));
      else issueRead('log');
      return loading;
    },
    record(records) {
      const why = refuseNow();
      if (why !== null) return Promise.reject(why);
      const group = take(records);
      // isRecord or a getter the copy reads may have stopped the journal
      const late = refuseNow();
      if (late !== null) return Promise.reject(late);
      if (group instanceof Error) return Promise.reject(group);
      const { promise, settle } = settled();
      queue.push({ records: group, ...settle });
      if (sizeNoted) compactWanted = true;
      sizeNoted = false;
      schedule();
      return promise;
    },
    durable: () => state,
    tip: () => (loaded ? { ...stored } : null),
    failed: () => failure,
    compact() {
      const why = refuseNow();
      if (why !== null) return Promise.reject(why);
      const { promise, settle } = settled();
      sizeNoted = false;
      if (flight?.kind === 'snap') flight.waiters.push(settle);
      else {
        waiters.push(settle);
        compactWanted = true;
        schedule();
      }
      return promise;
    },
    clear() {
      const why = refuseNow();
      if (why !== null) return Promise.reject(why);
      const { promise, settle } = settled();
      ended = { reason: CLEARED };
      const open = takeOpen();
      clearing = settle;
      schedule();
      const thrown = announce(CLEARED);
      for (const k of open) k.reject(refusal(CLEARED));
      thrown.forEach(report);
      return promise;
    },
    close() {
      if (closed) return;
      const hand = handOver();
      closed = true;
      const s = loadSettle;
      loadSettle = null;
      const f = flight;
      flight = null;
      const open = takeOpen();
      const fresh = ended === null;
      ended ??= { reason: CLOSED };
      gate = false;
      // issued once nothing can be taken, so a store that calls back finds the journal stopped
      if (hand)
        call(() => port.claim('log', hand.value, hand.rank)).then(
          ignore,
          ignore,
        );
      const thrown = fresh ? announce(CLOSED) : [];
      const e = refusal(CLOSED);
      s?.reject(e);
      if (f) rejectFlight(f, e);
      for (const k of open) k.reject(e);
      thrown.forEach(report);
    },
    instance: () => id,
    onEnd(listener) {
      if (ended !== null) {
        try {
          listener(ended.reason);
        } catch (e) {
          report(e);
        }
        return () => undefined;
      }
      const l: Listener = { cb: listener, on: true };
      listeners.push(l);
      return () => {
        l.on = false;
        listeners = listeners.filter((x) => x !== l);
      };
    },
  };
}

const REFUSED: unique symbol = Symbol('refused');

/**
 * A {@link JournalStore} over a store of idb-keyval's shape, such as idb-keyval's own functions bound
 * to a database. Each key holds `{ rank, value }`. A claim is one `update`: it writes only when the key
 * is empty or holds a lower rank, and answers `false` when the key holds an equal or higher rank (or a
 * value it cannot read a rank from). Any other failure of the update rejects.
 */
export function journalStore(kv: JournalKeyValueStore): JournalStore {
  const out: JournalStore = {
    get: (key) =>
      call(() => kv.get(key)).then((raw): JournalEntry | undefined =>
        raw === undefined
          ? undefined
          : isObj(raw)
            ? {
                value: raw['value'],
                rank:
                  typeof raw['rank'] === 'number' ? raw['rank'] : Number.NaN,
              }
            : { value: raw, rank: Number.NaN },
      ),
    claim: (key, value, rank) =>
      call(() =>
        kv.update(key, (old) => {
          const below =
            old === undefined ||
            (isObj(old) &&
              typeof old['rank'] === 'number' &&
              old['rank'] < rank);
          if (!below) throw REFUSED;
          return { rank, value };
        }),
      ).then(
        () => true,
        (e: unknown) => {
          if (e === REFUSED) return false;
          throw e;
        },
      ),
  };
  const del = kv.del;
  return del ? { ...out, del: (key) => del.call(kv, key) } : out;
}

/**
 * A journal port over a {@link JournalStore}. It keeps two keys: `<key>:log`, the batches since the
 * last trim under the sequence number of the last one, and `<key>:snap`, the folded state under the
 * sequence number it covers. Nothing is ever deleted.
 */
export function storeJournalPort(
  store: JournalStore,
  key: string,
): JournalPort {
  const keyOf = (part: JournalPart) => key + ':' + part;
  return {
    read: (part) => call(() => store.get(keyOf(part))),
    claim: (part, value, rank) =>
      call(() => store.claim(keyOf(part), value, rank)),
  };
}

/**
 * A journal port held in memory: the same format as {@link storeJournalPort}, over a private map that
 * keeps its own structured clone of every value, as a real store does. Nothing survives the page; use
 * it for tests and for journals that need no durability. Journals created over the same port object
 * share its storage.
 */
export function memoryJournalPort(): JournalPort {
  const map = new Map<string, JournalEntry>();
  return storeJournalPort(
    {
      get: (k) => structuredClone(map.get(k)),
      claim: (k, value, rank) => {
        const cur = map.get(k);
        if (cur && cur.rank >= rank) return false;
        map.set(k, structuredClone({ value, rank }));
        return true;
      },
    },
    'journal',
  );
}
