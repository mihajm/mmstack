import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  createJournal,
  storeJournalPort,
  type Journal as LibJournal,
  type JournalEntry,
  type JournalStore,
} from './journal';

/**
 * IMPL: the journal claim model's world, schedules and outside-in oracle, pointed at the library.
 *
 * The subject is `createJournal` over `storeJournalPort(store, 'j')`, never a copy of the model's
 * journal. Every block under a "model lines A-B" banner is re-declared from
 * `journal.claim.model.spec.ts` (it is not edited here) and changed only at the seams listed here.
 * The model's journal class (model lines 733-1544, with its reader) is not carried: the library's
 * reader and journal stand in its place. Its mutants and the kills table (model lines 6602-7260, and
 * the mutant rows of law 12) are not carried either: a mutant is a switch of the model's journal, and
 * the library is broken by hand instead.
 *
 * THE SEAMS, and what each loses:
 *  - an instance is a real journal whose `JournalStore` the world controls: each `get` and `claim`
 *    becomes the world's call, with a pending promise that the world's answer settles (STORED is
 *    `true`, REFUSED is `false`, UNKNOWN is a rejection with the world's reason; a read answers the
 *    entry or `undefined`, and a failed read rejects). A call the store never answers keeps its promise
 *    pending. A crashed instance's later store calls are never issued and never settle.
 *  - settlement: the model settles a promise synchronously inside a step; here every step that
 *    answers (an answer, a read, a failed read, a tick) ends with one macrotask (`setImmediate`), so
 *    every continuation the library queued runs inside that step and one world step is one real step.
 *    A settlement is stamped when its handler runs: a rejection given at an API call (`'not loaded'`,
 *    a reason after an ending, `'cleared'` from `clear()`) is stamped at the next await of the harness,
 *    after the call event, never before it, so it can follow an issue made in the same step. The
 *    harness awaits nothing else between steps.
 *  - the step stamp: every user call is a step of the world, as in the model, and every event carries
 *    the world's step. A call the library issues inside an answer's step is logged after that step's
 *    settlements, with the step it was issued in.
 *  - `close()`: its step ends with one macrotask, like the steps that answer, so every promise the
 *    close rejects is stamped in the close's step and the call it hands over carries that step (it is
 *    issued synchronously inside the library's `close()`). What this loses: a library that rejected
 *    from a microtask inside the close would be stamped in the close's step too. That the promises
 *    are already rejected when `close()` returns, and that the claim has been called by then, is
 *    tested in `journal.spec.ts`.
 *  - the start microtask: the library starts an idle journal's call in a microtask. The adapter holds
 *    that microtask (the global `queueMicrotask`, while one of its API calls runs) and runs it at the
 *    world's `tick` step for that instance, so the tick stays a step of its own as in the model, and
 *    other instances' steps fall in between. In the real runtime it runs at the end of the caller's
 *    turn, before any store answer: the held tick is a superset of those schedules.
 *  - the next call after an answer: the model's split world issues it at a step of its own; the
 *    library issues it in the continuation of the answer, inside the answer's step. This is the
 *    schedule the model's hand-built pins take, which the split world also allows; the shapes
 *    `userCallBeforeNextIssue` and `otherStepBeforeNextIssue` are reached only where no next call
 *    was due at the answer. The pin `splitStep` is pointed at the library with that step taken at
 *    once. A close "before the next step" after an answer that made a call due finds that call
 *    already out here, so it hands nothing over: the pins `splitStep` and `handoverClearBehind` and
 *    the split-world window tests expect the library's trace and no hand-over (the case of a
 *    close with a call out is pinned on its own).
 *  - `durable()`: the model's `durable()` is the tip token; the library's is `tip()`, mapped from
 *    `{ rank, instance }` to the model's `{ rank, inst }`. The library's `durable()` (the state) is
 *    not read here. `load()` resolves `{ state, tip }`, mapped the same way.
 *  - instance names: the model's world names its instances; the library mints its own identifier.
 *    The adapter stubs `crypto.randomUUID` for the one construction so the library's identifier is
 *    the world's name. The minting itself is tested in `journal.spec.ts`. The model's `instance()`,
 *    read at every probe and at every creation, is the library's `instance()`.
 *  - the format version is 2 where the model writes 1; the oracle's version check reads `FORMAT`.
 *    The domain cases "format 0" and "the format as a string" read `FORMAT - 1` and `String(FORMAT)`.
 *  - the size trigger: the model's `trigger`, the run's or the one a pin gives an instance, is that
 *    instance's `compactAfter`; the model's `null` (only on `compact()`) is `Infinity`.
 *  - the sequence limit is not a parameter of the library: the pin `exhausted` (the model's limit of
 *    2) seeds the store two below the format's limit instead and appends the same two batches, and
 *    the close pins at the model's limit of 4 (`closeTwoBelowLimit`, `closeAtLimit` and the one at the
 *    last rank) seed it four below and expect the seeded records and ranks in their traces and loads.
 *  - the store keeps its own copy: the library hands a claim its own objects, as `JournalStore`
 *    allows, so the adapter gives the world a structured clone of each claimed value.
 *  - the size trigger 0 is not a value the library takes (`compactAfter` is at least 1): the test of
 *    60 rounds of compact() and record() runs with no trigger and with 1, not with 0.
 *  - a hostile caller, in one sweep of its own (the default sweep, `{ hostile: true }`), not in the
 *    model: a record is the object `{ n }` instead of the number `n`, over the append fold that keeps
 *    the record object in the state. The adapter maps the records at the store (objects to numbers on
 *    a claim, numbers to fresh objects on a read) and at the load's result, so the world and the
 *    oracle still see the model's numbers. After every world step and every API call the caller
 *    changes every object it ever handed to `record()` (the group array and each record) and every
 *    state and tip it ever got back (`load()`'s result and `tip()`, read at each probe): arrays
 *    reversed, numbers moved, strings lengthened. Every law must hold, as in the default sweep. It
 *    does not change what `durable()` returns: that is the journal's own state, which the contract
 *    says must not be changed, so the sweep does not read it.
 *  - the reach test's titles carry no counts (a title is fixed before the sweeps run); the counts are
 *    in the assertion messages. Each test that runs sweeps has a long timeout.
 *
 * NON-COVERAGE beyond the model's own: the schedules where a store answer arrives between a caller's
 * turn and its start microtask are not real-runtime schedules (see the start microtask above).
 */

const nextMacrotask = (): Promise<void> => {
  const later = (globalThis as { setImmediate?: (f: () => void) => void })
    .setImmediate;
  if (!later) throw new Error('the world needs setImmediate to drain');
  return new Promise<void>((resolve) => later(resolve));
};
const SLOW = 1_200_000;
vi.setConfig({ testTimeout: SLOW });

// ---- model lines 270-422: the stored-value domain, the folds, the run configuration (FORMAT is 2; the reader-only helpers isSeq, isInst and isObj go with the reader: seams) ----
type Rec = number;
type State = readonly Rec[];
const REC_MIN = 1;
const REC_MAX = Number.MAX_SAFE_INTEGER;
const FORMAT = 2;
const LOG = 'j:log';
const SNAP = 'j:snap';
type Key = typeof LOG | typeof SNAP;

const NOT_LOADED = 'not loaded';
const UNREADABLE = 'unreadable';
const MOVED = 'moved';
const CLOSED = 'closed';
const CLEARED = 'cleared';
const EXHAUSTED = 'exhausted';
const SEQ_MAX = Number.MAX_SAFE_INTEGER;
/** The records of a seeded chain, far above any record a run submits. */
const SEED_REC = 3_000_000;

type Fold = {
  readonly name: string;
  readonly fold: (s: State, r: Rec) => State;
  readonly initial: State;
};
const APPEND: Fold = { name: 'append', fold: (s, r) => [...s, r], initial: [] };
/** Not append, not commutative, and its initial state is not empty. */
const PREPEND: Fold = {
  name: 'prepend',
  fold: (s, r) => [r, ...s],
  initial: [4_000_000],
};

const isRec = (x: unknown) =>
  Number.isInteger(x) && (x as number) >= REC_MIN && (x as number) <= REC_MAX;
const isRecords = (v: unknown): v is Rec[] =>
  Array.isArray(v) && v.every(isRec);

type Mutant =
  | 'none'
  | 'appendPlainSet'
  | 'snapshotPlainSet'
  | 'loadSnapFirst'
  | 'noFilter'
  | 'tipLogOnly'
  | 'trimBeforeAnswer'
  | 'trimAfterUnknownSnapshot'
  | 'snapshotFromMemory'
  | 'refusedGoesOn'
  | 'unknownAsRefused'
  | 'unknownAsStored'
  | 'resolveAtSubmission'
  | 'clearAsBareSnapshot'
  | 'twoCalls'
  | 'closeLetsQueuedOut'
  | 'trimPastClear'
  | 'refusedSnapshotEnds'
  | 'clearIgnoredOnLoad'
  | 'oneGroupPerBatch'
  | 'acceptNewerFormat'
  | 'skipTailStartCheck'
  | 'skipRankCheck'
  | 'neverTrims'
  | 'triggerIgnored'
  | 'batchNamesFirstInstance'
  | 'sizeAfterClear'
  | 'loadRaceClosed'
  | 'compactAlwaysCalls'
  | 'compactAfterAppend'
  | 'refusedSnapNoTrim'
  | 'sizeOffByOne'
  | 'batchNamesPrevInstance'
  | 'noSizeAtLoad'
  | 'claimAtLoad'
  | 'instanceFixed'
  | 'appendBesideSnapshot'
  | 'unknownSnapshotGoesOn'
  | 'snapshotHoldsQueued'
  | 'snapNamesSelf'
  | 'clearKeepsWaiters'
  | 'clearRejectsInflight'
  | 'durableAfterClose'
  | 'tipInstEmptyFromSnap'
  | 'loadIgnoresSnapFrom1'
  | 'emptyGroupNow'
  | 'closeOverwritesReason'
  | 'closeSetsFailure'
  | 'compactJoinResolvesNow'
  | 'noTrimToClear'
  | 'resolveReverse'
  | 'durableAtIssue'
  | 'reasonFixed'
  | 'snapStateNoUpper'
  | 'snapSeqLoose'
  | 'skipBadBatchObjects'
  | 'clearCarriesTail'
  | 'rank32'
  | 'snapRank32'
  | 'ignoreSecondReadFail'
  | 'strandBehindOther'
  | 'strandBehindRead'
  | 'wrongSnapWhenRefused'
  | 'snapRankFinite'
  | 'logRankFinite'
  | 'batchSeqFinite'
  | 'logSeqsFinite'
  | 'recFinite'
  | 'closeHandsNothing'
  | 'handoverBesideAppend'
  | 'closeStopsAtSnapshot'
  | 'handoverTrimsToOutSnapshot'
  | 'handoverPlusSnapshot'
  | 'snapWaitersPending'
  | 'snapWaitersAtAnswer'
  | 'lateIssueUnmarked'
  | 'handoverRejectsNextTick'
  | 'handoverRejectsAtAnswer'
  | 'queuedBehindRejectsLate'
  | 'handoverSkipsEmpty'
  | 'handoverUntrimmed'
  | 'handoverSkipsClearBehind'
  | 'handoverBesideRead'
  | 'handoverBesideClear'
  | 'handoverNextStep'
  | 'handoverWhenMoved'
  | 'handoverWhenUnknown'
  | 'handoverSnapshotFirst'
  | 'handoverSnapshotInstead'
  | 'handoverResolvesAtClose'
  | 'handoverResolvesAtStored'
  | 'handoverDropsClear'
  | 'handoverFirstGroup'
  | 'handoverPastLimit'
  | 'handoverWhileClearing';
type Cfg = {
  readonly mutant: Mutant;
  readonly fold: Fold;
  /** Compact when the kept tail holds more batches than this; null: only when `compact()` is called. */
  readonly trigger: number | null;
  /** The highest sequence number a writer may claim; the format's own bound unless a pin sets it lower. */
  readonly limit?: number;
};
const cfgOf = (mutant: Mutant = 'none', more: Partial<Cfg> = {}): Cfg => ({
  mutant,
  fold: APPEND,
  trigger: null,
  ...more,
});
const CLEAN = cfgOf();
// ---- end of model lines 270-422 ----

// ---- model lines 424-731: the world; answer, read, failRead and tick end with a drain (a seam) ----
// ---------------------------------------------------------------------------------------------
// The world: the store, every store call, and one ordered event log that the checks read.

type Batch =
  | {
      readonly seq: number;
      readonly inst: string;
      readonly records: readonly Rec[];
    }
  | { readonly seq: number; readonly inst: string; readonly clear: true };
const isClearBatch = (b: Batch): b is Extract<Batch, { clear: true }> =>
  'clear' in b;
type Entry = { readonly value: unknown; readonly rank: number };
type Tip = { readonly rank: number; readonly inst: string };
type Loaded = { readonly state: State; readonly tip: Tip };
type CallKind = 'get' | 'claim' | 'set';
type Answer = 'stored' | 'refused' | 'unknown';

class Call {
  landed: 'stored' | 'refused' | 'read' | null = null;
  answered: Answer | 'read' | null = null;
  /** The store never answers it (it may still land). */
  silent = false;
  /** It never lands. */
  dropped = false;
  fated = false;
  /** A slow call: the world neither lands nor answers it before this step of the run. */
  wake = 0;
  constructor(
    readonly id: number,
    readonly inst: string,
    readonly kind: CallKind,
    readonly key: Key,
    readonly value: unknown,
    readonly rank: number,
  ) {}
}

type Ev =
  | {
      readonly k: 'open';
      readonly inst: string;
      readonly final: boolean;
      readonly trigger: number | null;
    }
  | { readonly k: 'load'; readonly inst: string }
  | {
      readonly k: 'seed';
      readonly inst: '';
      readonly log: Entry;
      readonly snap: Entry;
    }
  | {
      readonly k: 'record';
      readonly inst: string;
      readonly hid: string;
      readonly records: readonly Rec[];
      readonly turn: number;
    }
  | {
      readonly k: 'compact' | 'clear';
      readonly inst: string;
      readonly hid: string;
    }
  | { readonly k: 'close' | 'crash' | 'tick'; readonly inst: string }
  | {
      readonly k: 'issue';
      readonly inst: string;
      readonly call: number;
      readonly kind: CallKind;
      readonly key: Key;
      readonly value: unknown;
      readonly rank: number;
    }
  | {
      readonly k: 'land';
      readonly inst: string;
      readonly call: number;
      readonly key: Key;
      readonly result: 'stored' | 'refused';
      readonly value: unknown;
      readonly rank: number;
    }
  | {
      readonly k: 'answer';
      readonly inst: string;
      readonly call: number;
      readonly key: Key;
      readonly answer: Answer | 'read';
      readonly reason: string | null;
      readonly read: Entry | null;
    }
  | {
      readonly k: 'settle';
      readonly inst: string;
      readonly hid: string;
      readonly ok: boolean;
      readonly value: unknown;
      readonly reason: string | null;
    }
  | {
      readonly k: 'probe';
      readonly inst: string;
      readonly instance: string;
      readonly durable: Tip | null;
      readonly failed: string | null;
    };
/** An event with the step of the world it happened in. */
type Stamped = Ev & { readonly step: number };

class World {
  readonly store = new Map<Key, Entry>();
  readonly log: Stamped[] = [];
  readonly calls: Call[] = [];
  readonly journals: Journal[] = [];
  readonly settled = new Map<
    string,
    {
      readonly ok: boolean;
      readonly value: unknown;
      readonly reason: string | null;
    }
  >();
  /** A store that breaks its contract: answers STORED or REFUSED whatever happened. */
  lie = false;
  /** Instances that rejected a promise for a reason other than 'not loaded', or were closed: the long runs' driver leaves them. */
  readonly stopped = new Set<string>();
  /** The issue of an instance's next call after an answer is a step of its own. */
  split = false;
  /** The step of the run's main phase; a slow call waits for it. */
  clock = 0;
  turn = 0;
  /** Advanced by the world alone, at the start of each of its steps; every event carries it. */
  private step = 0;
  private n = 0;
  constructor(readonly cfg: Cfg) {}

  hid(prefix: string): string {
    return prefix + ++this.n;
  }
  /** The hostile caller of this world, in its one sweep (a seam). */
  hostile: Hostile | null = null;
  /** Inside a step: the library's next call, logged after the step's settlements, as in the model, with the step it was issued in. */
  private pending: Stamped[] | null = null;
  emit(e: Ev) {
    const s = { ...e, step: this.step };
    if (this.pending && e.k === 'issue') this.pending.push(s);
    else this.log.push(s);
  }
  private async drainStep() {
    await nextMacrotask();
    const issued = this.pending ?? [];
    this.pending = null;
    this.log.push(...issued);
  }
  private begin() {
    this.step++;
  }
  /** A call of the user on an instance: a step of its own. */
  call(e: Ev) {
    this.begin();
    this.emit(e);
  }
  /** Before any instance: the store holds a chain through `rank`, its snapshot one below and the tail [rank]. */
  seed(rank: number) {
    const log: Entry = {
      value: {
        v: FORMAT,
        batches: [{ seq: rank, inst: 'w0', records: [SEED_REC + 1] }],
      },
      rank,
    };
    const snap: Entry = {
      value: { v: FORMAT, seq: rank - 1, inst: 'w0', state: [SEED_REC] },
      rank: rank - 1,
    };
    this.store.set(LOG, log);
    this.store.set(SNAP, snap);
    this.begin();
    this.emit({ k: 'seed', inst: '', log, snap });
  }
  /** A new instance, its name read at once; a pin may give it a size trigger of its own. */
  open(final = false, trigger: number | null = this.cfg.trigger): Journal {
    const j = new Journal(this, 'w' + (this.journals.length + 1), trigger);
    this.journals.push(j);
    this.begin();
    this.emit({ k: 'open', inst: j.id, final, trigger });
    this.probe(j);
    return j;
  }
  journal(id: string): Journal {
    const j = this.journals.find((x) => x.id === id);
    if (!j) throw new Error('no instance ' + id);
    return j;
  }
  issue(
    j: Journal,
    kind: CallKind,
    key: Key,
    value: unknown,
    rank: number,
  ): Call {
    const c = new Call(this.calls.length + 1, j.id, kind, key, value, rank);
    this.calls.push(c);
    this.emit({ k: 'issue', inst: j.id, call: c.id, kind, key, value, rank });
    return c;
  }
  land(c: Call) {
    if (c.kind === 'get' || c.landed || c.dropped) return;
    this.turn++;
    this.begin();
    const cur = this.store.get(c.key);
    const ok = c.kind === 'set' || !cur || cur.rank < c.rank;
    if (ok) this.store.set(c.key, { value: c.value, rank: c.rank });
    c.landed = ok ? 'stored' : 'refused';
    this.emit({
      k: 'land',
      inst: c.inst,
      call: c.id,
      key: c.key,
      result: c.landed,
      value: c.value,
      rank: c.rank,
    });
  }
  async answer(c: Call, a: Answer, reason: string | null = null) {
    if (c.kind === 'get' || c.answered) return;
    if (!this.lie && a !== 'unknown' && c.landed !== a)
      throw new Error(
        `the store's contract: ${a} for a call that ${c.landed ?? 'has not landed'}`,
      );
    this.turn++;
    this.begin();
    c.answered = a;
    const why = a === 'unknown' ? (reason ?? 'io' + c.id) : null;
    this.emit({
      k: 'answer',
      inst: c.inst,
      call: c.id,
      key: c.key,
      answer: a,
      reason: why,
      read: null,
    });
    const j = this.journal(c.inst);
    this.pending = [];
    if (!j.crashed) j.hear(c, a, why);
    await this.drainStep();
  }
  /** A get lands and answers in one step. */
  async read(c: Call) {
    if (c.kind !== 'get' || c.answered) return;
    this.turn++;
    this.begin();
    const read = this.store.get(c.key) ?? null;
    c.landed = 'read';
    c.answered = 'read';
    this.emit({
      k: 'answer',
      inst: c.inst,
      call: c.id,
      key: c.key,
      answer: 'read',
      reason: null,
      read,
    });
    const j = this.journal(c.inst);
    this.pending = [];
    if (!j.crashed) j.hearRead(c, read, null);
    await this.drainStep();
  }
  /** A get that fails. */
  async failRead(c: Call, reason: string) {
    if (c.kind !== 'get' || c.answered) return;
    this.turn++;
    this.begin();
    c.answered = 'unknown';
    this.emit({
      k: 'answer',
      inst: c.inst,
      call: c.id,
      key: c.key,
      answer: 'unknown',
      reason,
      read: null,
    });
    const j = this.journal(c.inst);
    this.pending = [];
    if (!j.crashed) j.hearRead(c, null, reason);
    await this.drainStep();
  }
  async tick(j: Journal) {
    if (!j.tickPending || j.crashed) return;
    this.turn++;
    this.begin();
    if (!j.hushTick) this.emit({ k: 'tick', inst: j.id });
    j.hushTick = false;
    this.pending = [];
    j.pump();
    await this.drainStep();
  }
  crash(j: Journal) {
    if (j.crashed) return;
    j.crashed = true;
    this.begin();
    this.emit({ k: 'crash', inst: j.id });
  }
  probe(j: Journal) {
    if (j.crashed) return;
    this.begin();
    this.emit({
      k: 'probe',
      inst: j.id,
      instance: j.instance(),
      durable: j.durable(),
      failed: j.failed(),
    });
  }
  /** A second settlement of one promise is an error: it is kept in the event log, and the first stays. */
  settle(j: Journal, hid: string, ok: boolean, v: unknown) {
    const value = ok ? v : undefined;
    const reason = ok ? null : (v as string);
    if (!this.settled.has(hid)) this.settled.set(hid, { ok, value, reason });
    if (!ok && reason !== NOT_LOADED) this.stopped.add(j.id);
    this.emit({ k: 'settle', inst: j.id, hid, ok, value, reason });
  }
}
// ---- end of model lines 424-731 ----

// ---- the seam: one journal instance is a real `createJournal` over a store the world controls ----

/** The adapter whose API call is running: a microtask the library queues then is its start tick. */
let calling: ((cb: () => void) => void) | null = null;
const realQueueMicrotask = globalThis.queueMicrotask.bind(globalThis);
globalThis.queueMicrotask = (cb: () => void) => {
  if (calling) calling(cb);
  else realQueueMicrotask(cb);
};
afterAll(() => {
  globalThis.queueMicrotask = realQueueMicrotask;
});
const isState = (v: unknown): v is State => isRecords(v);

// ---- the hostile caller: records are objects, and every object handed in or got back is changed after every step ----

type HRec = { n: number };
const isHRec = (v: unknown): v is HRec =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  Object.keys(v).length === 1 &&
  isRec((v as HRec).n);
const isHState = (v: unknown): v is HRec[] =>
  Array.isArray(v) && v.every(isHRec);
const toH = (r: unknown): unknown => (isRec(r) ? { n: r } : r);
const fromH = (r: unknown): unknown => (isHRec(r) ? r.n : r);
/** The records of a stored value mapped one by one: the batches of a log value, the state of a snapshot. */
const mapRecords = (v: unknown, f: (r: unknown) => unknown): unknown => {
  if (typeof v !== 'object' || v === null) return v;
  const o = v as Record<string, unknown>;
  const bs = o['batches'];
  if (Array.isArray(bs))
    return {
      ...o,
      batches: bs.map((b: unknown) => {
        if (typeof b !== 'object' || b === null) return b;
        const rs = (b as Record<string, unknown>)['records'];
        return Array.isArray(rs) ? { ...b, records: rs.map(f) } : b;
      }),
    };
  const st = o['state'];
  return Array.isArray(st) ? { ...o, state: st.map(f) } : v;
};
/** The hostile caller of one world: after every step it changes every object it ever handed to the library or got back. */
class Hostile {
  static touched = 0;
  private readonly held: object[] = [];
  keep(v: unknown) {
    if (typeof v === 'object' && v !== null) this.held.push(v);
  }
  spoil() {
    const seen = new Set<object>();
    for (const o of this.held) spoilOne(o, seen);
  }
}
function spoilOne(o: object, seen: Set<object>) {
  if (seen.has(o)) return;
  seen.add(o);
  Hostile.touched++;
  if (Array.isArray(o)) o.reverse();
  const bag = o as Record<string, unknown>;
  for (const k of Object.keys(bag)) {
    const v = bag[k];
    if (typeof v === 'number') bag[k] = v + 7_000_000;
    else if (typeof v === 'string') bag[k] = v + '!';
    else if (typeof v === 'object' && v !== null) spoilOne(v, seen);
  }
}

class Journal {
  crashed = false;
  /** The model's switch for a tick that leaves no event: never set here. */
  hushTick = false;
  private held: (() => void) | null = null;
  private readonly lib: LibJournal<unknown, unknown>;
  private readonly hostile: Hostile | null;
  private readonly answers = new Map<
    Call,
    {
      readonly resolve: (v: unknown) => void;
      readonly reject: (e: unknown) => void;
    }
  >();
  private loadHid: string | null = null;

  constructor(
    private readonly w: World,
    readonly id: string,
    trigger: number | null,
  ) {
    this.hostile = w.hostile;
    const store: JournalStore = {
      get: (key) =>
        this.request('get', key, undefined, 0) as Promise<
          JournalEntry | undefined
        >,
      claim: (key, value, rank) =>
        this.request('claim', key, value, rank) as Promise<boolean>,
    };
    const named = vi
      .spyOn(globalThis.crypto, 'randomUUID')
      .mockReturnValue(id as ReturnType<Crypto['randomUUID']>);
    const port = storeJournalPort(store, 'j');
    const compactAfter = trigger ?? Infinity;
    try {
      if (this.hostile) {
        if (w.cfg.fold !== APPEND)
          throw new Error('the hostile caller runs over the append fold');
        this.lib = createJournal<HRec, HRec[]>(port, {
          fold: (s, r) => [...s, r],
          initial: [],
          isRecord: isHRec,
          isState: isHState,
          compactAfter,
        }) as LibJournal<unknown, unknown>;
      } else
        this.lib = createJournal(port, {
          fold: w.cfg.fold.fold,
          initial: w.cfg.fold.initial,
          isRecord: isRec as (v: unknown) => v is Rec,
          isState,
          compactAfter,
        }) as LibJournal<unknown, unknown>;
    } finally {
      named.mockRestore();
    }
  }

  get tickPending(): boolean {
    return this.held !== null && !this.crashed;
  }
  holdTick(cb: () => void) {
    if (this.held)
      throw new Error(`${this.id}: a second start tick was queued`);
    this.held = cb;
  }
  /** The world's tick: the held start microtask runs now. */
  pump() {
    const cb = this.held;
    this.held = null;
    cb?.();
  }

  private request(
    kind: CallKind,
    key: string,
    value: unknown,
    rank: number,
  ): Promise<unknown> {
    if (this.crashed) return new Promise<unknown>(() => undefined);
    if (key !== LOG && key !== SNAP)
      throw new Error(`${this.id}: a call on the key ${key}`);
    const own = structuredClone(
      this.hostile ? mapRecords(value, fromH) : value,
    );
    const c = this.w.issue(this, kind, key, own, rank);
    return new Promise<unknown>((resolve, reject) =>
      this.answers.set(c, { resolve, reject }),
    );
  }
  private api<T>(f: () => T): T {
    calling = (cb) => this.holdTick(cb);
    try {
      return f();
    } finally {
      calling = null;
      this.hostile?.spoil();
    }
  }
  private watch<T>(hid: string, p: Promise<T>, map?: (v: T) => unknown) {
    p.then(
      (v) => this.w.settle(this, hid, true, map ? map(v) : undefined),
      (e: unknown) =>
        this.w.settle(
          this,
          hid,
          false,
          e instanceof Error ? e.message : `not an Error: ${String(e)}`,
        ),
    );
  }

  durable(): Tip | null {
    const t = this.lib.tip();
    const tip = t && { rank: t.rank, inst: t.instance };
    if (this.hostile) {
      this.hostile.keep(t);
      this.hostile.spoil();
    }
    return tip;
  }
  failed(): string | null {
    return this.lib.failed();
  }
  instance(): string {
    return this.lib.instance();
  }

  load(): string {
    const hid = 'L' + this.id;
    this.w.call({ k: 'load', inst: this.id });
    if (this.loadHid !== null || this.crashed) return hid;
    this.loadHid = hid;
    this.watch(
      hid,
      this.api(() => this.lib.load()),
      (v): Loaded => {
        this.hostile?.keep(v.state);
        this.hostile?.keep(v.tip);
        return {
          state: (this.hostile
            ? (v.state as HRec[]).map(fromH)
            : v.state) as State,
          tip: { rank: v.tip.rank, inst: v.tip.instance },
        };
      },
    );
    return hid;
  }
  record(records: readonly Rec[]): string {
    const hid = this.w.hid('g');
    this.w.call({
      k: 'record',
      inst: this.id,
      hid,
      records,
      turn: this.w.turn,
    });
    if (this.crashed) return hid;
    const given = this.hostile ? records.map(toH) : records;
    this.hostile?.keep(given);
    this.watch(
      hid,
      this.api(() => this.lib.record(given)),
    );
    return hid;
  }
  compact(): string {
    const hid = this.w.hid('k');
    this.w.call({ k: 'compact', inst: this.id, hid });
    if (this.crashed) return hid;
    this.watch(
      hid,
      this.api(() => this.lib.compact()),
    );
    return hid;
  }
  clear(): string {
    const hid = this.w.hid('x');
    this.w.call({ k: 'clear', inst: this.id, hid });
    if (this.crashed) return hid;
    this.watch(
      hid,
      this.api(() => this.lib.clear()),
    );
    return hid;
  }
  /** The close's step ends with one macrotask, so what the close rejects is stamped in its step (a seam). */
  async close() {
    this.w.call({ k: 'close', inst: this.id });
    if (this.crashed) return;
    this.api(() => this.lib.close());
    await nextMacrotask();
  }

  /** The world's answer to a claim. */
  hear(c: Call, a: Answer, reason: string | null) {
    const h = this.answers.get(c);
    if (!h) return;
    this.answers.delete(c);
    if (a === 'stored') h.resolve(true);
    else if (a === 'refused') h.resolve(false);
    else h.reject(new Error(reason ?? 'unknown'));
  }
  /** The world's answer to a read. */
  hearRead(c: Call, read: Entry | null, error: string | null) {
    const h = this.answers.get(c);
    if (!h) return;
    this.answers.delete(c);
    if (error !== null) h.reject(new Error(error));
    else if (read && this.hostile)
      h.resolve({ value: mapRecords(read.value, toH), rank: read.rank });
    else h.resolve(read ?? undefined);
  }
}
// ---- end of the seam ----

// ---- model lines 1546-3150: the oracle and the shapes (the version check reads FORMAT: a seam) ----
// ---------------------------------------------------------------------------------------------
// The oracle. It reads only the event log, parses stored values with a reader of its own, folds with
// the fold the run was given, and shares no code with the journal above.

type Law =
  | 'chain'
  | 'lost'
  | 'acked'
  | 'displaced'
  | 'snapshot'
  | 'covered'
  | 'readable'
  | 'tip'
  | 'compaction'
  | 'clear'
  | 'close'
  | 'carried'
  | 'ranks'
  | 'quiet'
  | 'handover';
const LAWS: readonly Law[] = [
  'chain',
  'lost',
  'acked',
  'displaced',
  'snapshot',
  'covered',
  'readable',
  'tip',
  'compaction',
  'clear',
  'close',
  'carried',
  'ranks',
  'quiet',
  'handover',
];

type OBatch = {
  readonly seq: number;
  readonly inst: string;
  readonly clear: boolean;
  readonly records: readonly unknown[];
};
const oEq = (a: readonly unknown[], b: readonly unknown[]) => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};
function oBatches(v: unknown): OBatch[] | null {
  if (typeof v !== 'object' || v === null) return null;
  const bs = (v as { batches?: unknown }).batches;
  if (!Array.isArray(bs)) return null;
  const out: OBatch[] = [];
  for (const b of bs) {
    if (typeof b !== 'object' || b === null) return null;
    const o = b as {
      seq?: unknown;
      inst?: unknown;
      clear?: unknown;
      records?: unknown;
    };
    if (typeof o.seq !== 'number' || typeof o.inst !== 'string') return null;
    out.push({
      seq: o.seq,
      inst: o.inst,
      clear: o.clear === true,
      records: Array.isArray(o.records) ? o.records : [],
    });
  }
  return out;
}
function oSnap(
  v: unknown,
): { seq: number; inst: string; state: readonly unknown[] } | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as { seq?: unknown; inst?: unknown; state?: unknown };
  if (
    typeof o.seq !== 'number' ||
    typeof o.inst !== 'string' ||
    !Array.isArray(o.state)
  )
    return null;
  return { seq: o.seq, inst: o.inst, state: o.state };
}
const oSameBatch = (a: OBatch, b: OBatch) =>
  a.seq === b.seq &&
  a.inst === b.inst &&
  a.clear === b.clear &&
  oEq(a.records, b.records);

const oSafe = (x: unknown, min: number) =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= min;
const oName = (x: unknown) => typeof x === 'string' && x.length > 0;
const oRecs = (x: unknown) => Array.isArray(x) && x.every((r) => oSafe(r, 1));
/** Every field the format puts in a log value, as written: the version, each batch's number, instance, and records or clear mark. */
function oWrittenTail(v: unknown): string | null {
  if (typeof v !== 'object' || v === null) return 'not an object';
  const o = v as { v?: unknown; batches?: unknown };
  if (o.v !== FORMAT) return `format ${String(o.v)}`;
  if (!Array.isArray(o.batches) || o.batches.length === 0) return 'no batches';
  for (const b of o.batches) {
    const x = (typeof b === 'object' && b !== null ? b : {}) as {
      seq?: unknown;
      inst?: unknown;
      clear?: unknown;
      records?: unknown;
    };
    if (!oSafe(x.seq, 1) || !oName(x.inst))
      return 'a batch without its number or instance';
    const isClear = x.clear === true && !('records' in x);
    const isRecs = !('clear' in x) && oRecs(x.records);
    if (!isClear && !isRecs)
      return `the batch at ${String(x.seq)} holds neither records nor a clear mark`;
  }
  return null;
}
/** Every field the format puts in a snapshot value, as written. */
function oWrittenSnap(v: unknown): string | null {
  if (typeof v !== 'object' || v === null) return 'not an object';
  const o = v as {
    v?: unknown;
    seq?: unknown;
    inst?: unknown;
    state?: unknown;
  };
  if (o.v !== FORMAT) return `format ${String(o.v)}`;
  if (!oSafe(o.seq, 1) || !oName(o.inst) || !oRecs(o.state))
    return 'a field missing or out of its domain';
  return null;
}

class Findings {
  readonly red = new Map<Law, string[]>();
  fail(law: Law, msg: string) {
    const l = this.red.get(law) ?? [];
    if (l.length < 3) l.push(msg);
    this.red.set(law, l);
  }
  laws(): Law[] {
    return [...this.red.keys()].sort();
  }
  text(): string[] {
    return [...this.red.entries()].flatMap(([law, ms]) =>
      ms.map((m) => `${law}: ${m}`),
    );
  }
}

type At<E> = { readonly i: number; readonly e: E };
type IssueEv = Extract<Stamped, { k: 'issue' }>;
type AnswerEv = Extract<Stamped, { k: 'answer' }>;
type SettleEv = Extract<Stamped, { k: 'settle' }>;
type RecordEv = Extract<Stamped, { k: 'record' }>;
type Want =
  | {
      readonly want: 'resolved' | 'pending' | 'never' | 'any';
      readonly law: Law;
      readonly at: number;
    }
  | {
      readonly want: 'rejected';
      readonly reason: string;
      readonly law: Law;
      readonly at: number;
      /** Settled in this step and no later: a promise a close leaves open. */
      readonly step?: number;
    };

/** The calls issued inside a close: in the same step as that instance's first close, after it. */
function insideCloseOf(ev: readonly Stamped[]): Set<number> {
  const inside = new Set<number>();
  const closeStep = new Map<string, number>();
  for (const e of ev) {
    if (e.k === 'close' && !closeStep.has(e.inst))
      closeStep.set(e.inst, e.step);
    else if (e.k === 'issue' && closeStep.get(e.inst) === e.step)
      inside.add(e.call);
  }
  return inside;
}
/** The second reading, by order alone: every event between the close and the issue is an issue of that instance. */
function insideCloseByOrder(ev: readonly Ev[]): Set<number> {
  const inside = new Set<number>();
  let closing: string | null = null;
  for (const e of ev) {
    if (e.k === 'close') closing = e.inst;
    else if (e.k === 'issue' && e.inst === closing) inside.add(e.call);
    else closing = null;
  }
  return inside;
}

function check(w: World): Findings {
  const out = new Findings();
  const ev = w.log;
  const fold = w.cfg.fold;
  const issues = new Map<number, At<IssueEv>>();
  const answerOf = new Map<number, At<AnswerEv>>();
  const landOf = new Map<number, number>();
  const settles = new Map<string, At<SettleEv>>();
  const recordOf = new Map<string, At<RecordEv>>();
  const insts: string[] = [];
  const triggerOf = new Map<string, number | null>();
  /** The name each instance's first probe read from instance(). */
  const nameOf = new Map<string, string>();
  let finalInst: string | null = null;
  ev.forEach((e, i) => {
    if (e.k === 'open') {
      insts.push(e.inst);
      triggerOf.set(e.inst, e.trigger);
      if (e.final) finalInst = e.inst;
    } else if (e.k === 'probe') {
      const had = nameOf.get(e.inst);
      if (had === undefined) nameOf.set(e.inst, e.instance);
      else if (had !== e.instance)
        out.fail(
          'tip',
          `${e.inst}: instance() read '${e.instance}', and '${had}' before`,
        );
    } else if (e.k === 'issue') issues.set(e.call, { i, e });
    else if (e.k === 'answer') answerOf.set(e.call, { i, e });
    else if (e.k === 'land') landOf.set(e.call, i);
    else if (e.k === 'settle' && !settles.has(e.hid))
      settles.set(e.hid, { i, e });
    else if (e.k === 'settle')
      out.fail('carried', `${e.inst}: ${e.hid} settled a second time`);
    else if (e.k === 'record') recordOf.set(e.hid, { i, e });
  });
  const insideClose = insideCloseOf(ev);
  const newestOf = (call: number): OBatch | null => {
    const t = oBatches(issues.get(call)?.e.value);
    return t && t.length ? t[t.length - 1] : null;
  };

  // The chain: the stored landings of the log key, in landing order (laws 1, 5, 6, 11's bound).
  const chain = new Map<number, OBatch>();
  const storedCall = new Map<number, number>();
  const recSeq = new Map<unknown, number>();
  const topAt: number[] = [];
  const snapAt: number[] = [];
  let top = 0;
  let last = 0;
  let snapRank = 0;
  const keyRank = new Map<Key, number>();
  let baseRank = 0;
  let baseState: State = fold.initial;
  const seeded = ev.find(
    (e): e is Extract<Stamped, { k: 'seed' }> => e.k === 'seed',
  );
  if (seeded) {
    const t = oBatches(seeded.log.value) ?? [];
    for (const b of t) {
      chain.set(b.seq, b);
      for (const r of b.records) recSeq.set(r, b.seq);
    }
    const s = oSnap(seeded.snap.value);
    baseRank = seeded.snap.rank;
    baseState = (s?.state ?? []) as State;
    last = top = seeded.log.rank;
    snapRank = seeded.snap.rank;
    keyRank.set(LOG, seeded.log.rank);
    keyRank.set(SNAP, seeded.snap.rank);
  }
  const limit = w.cfg.limit ?? SEQ_MAX;
  /** The chain's ranks from lo to hi, in order: never a walk over a range a broken journal can make huge. */
  const inChain = (lo: number, hi: number) =>
    [...chain.keys()].filter((q) => q >= lo && q <= hi).sort((a, b) => a - b);
  const oPrefix = (k: number): State | null => {
    if (k < baseRank) return null;
    let s: State = baseState;
    for (let q = baseRank + 1; q <= k; q++) {
      const b = chain.get(q);
      if (!b) return null;
      s = b.clear
        ? fold.initial
        : b.records.reduce((acc: State, r) => fold.fold(acc, r as Rec), s);
    }
    return s;
  };
  ev.forEach((e, i) => {
    if (e.k === 'land' && e.result === 'stored') {
      const had = keyRank.get(e.key) ?? 0;
      if (e.rank <= had)
        out.fail(
          'ranks',
          `call ${e.call} by ${e.inst}: the ${e.key === LOG ? 'log' : 'snapshot'} key went from the rank ${had} to ${e.rank}`,
        );
      keyRank.set(e.key, Math.max(had, e.rank));
    }
    if (e.k === 'land' && e.result === 'stored' && e.key === LOG) {
      const t = oBatches(e.value);
      const bad = oWrittenTail(e.value);
      if (bad)
        out.fail(
          'covered',
          `call ${e.call} by ${e.inst}: a stored log value outside the format: ${bad}`,
        );
      if (!t || t.length === 0)
        out.fail(
          'covered',
          `call ${e.call}: a stored log value with no batches`,
        );
      else {
        if (e.rank !== last + 1)
          out.fail(
            'chain',
            `call ${e.call} by ${e.inst}: an append stored at ${e.rank} over a log at ${last}`,
          );
        last = e.rank;
        const newest = t[t.length - 1];
        if (newest.inst !== e.inst)
          out.fail(
            'chain',
            `call ${e.call} by ${e.inst}: its new batch names the instance '${newest.inst}'`,
          );
        if (newest.seq !== e.rank)
          out.fail(
            'covered',
            `call ${e.call}: a tail ending at ${newest.seq} stored under the rank ${e.rank}`,
          );
        const had = chain.get(e.rank);
        if (!had) {
          chain.set(e.rank, newest);
          storedCall.set(e.rank, e.call);
          for (const r of newest.records) recSeq.set(r, e.rank);
        } else if (!oSameBatch(had, newest))
          out.fail('chain', `two different batches stored at ${e.rank}`);
        for (const b of t.slice(0, -1)) {
          const c = chain.get(b.seq);
          if (!c || !oSameBatch(c, b))
            out.fail(
              'chain',
              `call ${e.call} by ${e.inst}: its tail holds a batch at ${b.seq} that is not the chain's`,
            );
        }
        for (let k = 1; k < t.length; k++)
          if (t[k].seq !== t[k - 1].seq + 1)
            out.fail(
              'covered',
              `call ${e.call}: its tail jumps from ${t[k - 1].seq} to ${t[k].seq}`,
            );
        const issuedAt = issues.get(e.call)?.i ?? i;
        const s = snapAt[issuedAt] ?? 0;
        if (t[0].seq > s + 1 && !t[0].clear)
          out.fail(
            'covered',
            `call ${e.call} by ${e.inst}: its tail starts at ${t[0].seq}, above the snapshot at ${s} that had landed when it was issued, with no clear at its head`,
          );
        const trigger = triggerOf.get(e.inst) ?? null;
        if (
          trigger !== null &&
          t.length > trigger + 1 &&
          !insideClose.has(e.call)
        )
          out.fail(
            'close',
            `call ${e.call}: a stored tail of ${t.length} batches, the trigger of ${e.inst} is ${trigger}`,
          );
        top = Math.max(top, e.rank);
      }
    } else if (e.k === 'land' && e.result === 'stored' && e.key === SNAP) {
      const s = oSnap(e.value);
      const bad = oWrittenSnap(e.value);
      if (bad)
        out.fail(
          'snapshot',
          `call ${e.call} by ${e.inst}: a stored snapshot outside the format: ${bad}`,
        );
      if (!s || s.seq !== e.rank)
        out.fail(
          'snapshot',
          `call ${e.call}: a snapshot whose number is not its rank ${e.rank}`,
        );
      else {
        const want = oPrefix(s.seq);
        if (top < s.seq || want === null)
          out.fail(
            'snapshot',
            `call ${e.call} by ${e.inst}: a snapshot at ${s.seq} landed when the chain reached ${top}`,
          );
        else if (!oEq(want, s.state))
          out.fail(
            'snapshot',
            `call ${e.call} by ${e.inst}: the snapshot at ${s.seq} is not the fold of the chain up to it`,
          );
        else if (s.inst !== chain.get(s.seq)?.inst)
          out.fail(
            'snapshot',
            `call ${e.call} by ${e.inst}: the snapshot at ${s.seq} names the instance '${s.inst}', the chain's batch there is another's`,
          );
      }
      snapRank = e.rank;
    }
    topAt.push(top);
    snapAt.push(snapRank);
  });

  // Every completed load (laws 1, 2, 7, 8, 10).
  const clearsStored: { i: number; rank: number }[] = [];
  for (const [call, a] of answerOf)
    if (a.e.answer === 'stored' && a.e.key === LOG && newestOf(call)?.clear)
      clearsStored.push({ i: a.i, rank: issues.get(call)?.e.rank ?? 0 });
  const resolvedGroups = [...settles.values()].filter(
    (s) => s.e.ok && s.e.hid.startsWith('g'),
  );
  /** The handed-over calls that landed STORED, each with its new batch. */
  const handedStored: { i: number; rank: number; batch: OBatch }[] = [];
  ev.forEach((e, i) => {
    if (e.k !== 'land' || e.key !== LOG || e.result !== 'stored') return;
    const b = insideClose.has(e.call) ? oBatches(e.value)?.at(-1) : undefined;
    if (b) handedStored.push({ i, rank: e.rank, batch: b });
  });
  for (const inst of insts) {
    const L = settles.get('L' + inst);
    const begin = ev.findIndex((e) => e.k === 'load' && e.inst === inst);
    const reads = ev
      .map((e, i) => ({ e, i }))
      .filter(
        (x): x is At<AnswerEv> =>
          x.e.k === 'answer' && x.e.inst === inst && x.e.answer === 'read',
      );
    if (!L) {
      if (inst === finalInst)
        out.fail('readable', `${inst}: the final load did not settle`);
      continue;
    }
    if (!L.e.ok) {
      const closedFirst = ev.some(
        (e, i) => i < L.i && e.k === 'close' && e.inst === inst,
      );
      const readFailed = ev.some(
        (e, i) =>
          i < L.i &&
          e.k === 'answer' &&
          e.inst === inst &&
          e.answer === 'unknown' &&
          issues.get(e.call)?.e.kind === 'get',
      );
      if (L.e.reason === UNREADABLE && readFailed) continue;
      if (L.e.reason !== CLOSED || !closedFirst)
        out.fail(
          'readable',
          `${inst}: load rejected with '${L.e.reason}'${L.e.reason === CLOSED ? ' and close() was not called' : ''}`,
        );
      continue;
    }
    const v = L.e.value as Loaded;
    const rank = v.tip.rank;
    const want = oPrefix(rank);
    if (rank > topAt[L.i] && !(rank === 0))
      out.fail(
        'chain',
        `${inst}: loaded a tip at ${rank} when the chain reached ${topAt[L.i]}`,
      );
    if (!want || !oEq(want, v.state))
      out.fail(
        'chain',
        `${inst}: the loaded state at ${rank} is not the fold of the chain up to it`,
      );
    if (v.tip.inst !== (rank === 0 ? '' : chain.get(rank)?.inst))
      out.fail(
        'chain',
        `${inst}: the loaded tip names '${v.tip.inst}', the chain's batch at ${rank} is another's`,
      );
    const logR =
      reads.find((r) => r.e.key === LOG && r.i < L.i)?.e.read ?? null;
    const snapR =
      reads.find((r) => r.e.key === SNAP && r.i < L.i)?.e.read ?? null;
    const readTip = Math.max(logR?.rank ?? 0, snapR?.rank ?? 0);
    if (rank !== readTip)
      out.fail(
        'tip',
        `${inst}: loaded the tip ${rank}, the higher rank it read is ${readTip}`,
      );
    const firstClaim = [...issues.values()].find(
      (x) => x.e.inst === inst && x.e.key === LOG && x.i > L.i,
    );
    if (firstClaim && firstClaim.e.rank !== rank + 1)
      out.fail(
        'tip',
        `${inst}: loaded ${rank} and claimed ${firstClaim.e.rank} first`,
      );
    const clearAbove = (seq: number) => {
      return inChain(seq + 1, rank).some((q) => chain.get(q)?.clear);
    };
    const kept = new Map<string, Rec[]>();
    for (const g of resolvedGroups) {
      if (g.i >= begin) continue;
      const rec = recordOf.get(g.e.hid);
      if (!rec || rec.e.records.length === 0) continue;
      const seq = recSeq.get(rec.e.records[0]);
      if (seq === undefined || seq > rank) {
        out.fail(
          'lost',
          `${g.e.hid} of ${rec.e.inst} resolved before ${inst} began its load, which does not hold it`,
        );
        continue;
      }
      if (!clearAbove(seq))
        kept.set(rec.e.inst, [
          ...(kept.get(rec.e.inst) ?? []),
          ...rec.e.records,
        ]);
    }
    if (fold === APPEND)
      for (const [writer, rs] of kept) {
        let at = 0;
        for (const r of v.state) if (r === rs[at]) at++;
        if (at < rs.length)
          out.fail(
            'lost',
            `${inst}: the records ${writer} was told are stored are not in its load in submission order`,
          );
      }
    const afterClear = (at: number) => {
      let from = at;
      for (const q of inChain(at, rank)) if (chain.get(q)?.clear) from = q;
      let s: State = fold.initial;
      for (const q of inChain(from + 1, rank))
        s = (chain.get(q)?.records ?? []).reduce(
          (acc: State, r) => fold.fold(acc, r as Rec),
          s,
        );
      return s;
    };
    for (const c of clearsStored) {
      if (c.i >= begin) continue;
      if (rank < c.rank) {
        out.fail(
          'clear',
          `${inst}: began after the clear at ${c.rank} was stored and loaded ${rank}`,
        );
        continue;
      }
      if (!oEq(afterClear(c.rank), v.state))
        out.fail(
          'clear',
          `${inst}: began after the clear at ${c.rank} and holds more than what came after it`,
        );
    }
    for (const h of handedStored) {
      if (h.i >= begin) continue;
      if (rank < h.rank) {
        out.fail(
          'handover',
          `${inst}: began after the handed-over batch at ${h.rank} landed STORED and loaded ${rank}`,
        );
        continue;
      }
      if (h.batch.clear) {
        if (!oEq(afterClear(h.rank), v.state))
          out.fail(
            'handover',
            `${inst}: began after the handed-over clear at ${h.rank} landed STORED and holds more than what came after it`,
          );
        continue;
      }
      if (clearAbove(h.rank)) continue;
      const rs = h.batch.records;
      let at = 0;
      if (fold === APPEND) for (const r of v.state) at += r === rs[at] ? 1 : 0;
      else at = rs.filter((r) => v.state.includes(r as Rec)).length;
      if (at < rs.length)
        out.fail(
          'handover',
          `${inst}: began after the handed-over batch at ${h.rank} landed STORED and does not hold its records in order`,
        );
    }
  }

  // The tip token: a later load whose tip is an instance's last STORED tip, or that instance's own last
  // issued batch, holds no batch of another writer above that instance's last STORED tip.
  const readNames = new Map<string, string>();
  for (const inst of insts) {
    const n = nameOf.get(inst);
    if (n === undefined) continue;
    const twin = readNames.get(n);
    if (twin !== undefined)
      out.fail('tip', `${twin} and ${inst} both read the instance '${n}'`);
    else readNames.set(n, inst);
  }
  for (const inst of insts) {
    const name = nameOf.get(inst) ?? inst;
    const mine = [...issues.values()].filter(
      (x) => x.e.inst === inst && x.e.key === LOG && x.e.kind !== 'get',
    );
    for (const x of mine) {
      const nb = oBatches(x.e.value)?.at(-1);
      if (nb && nb.inst !== name)
        out.fail(
          'chain',
          `call ${x.e.call} by ${inst}: its new batch names the instance '${nb.inst}', instance() read '${name}'`,
        );
    }
    const lastIssue = mine[mine.length - 1];
    if (!lastIssue) continue;
    for (const other of insts) {
      const L = settles.get('L' + other);
      const begin = ev.findIndex((e) => e.k === 'load' && e.inst === other);
      if (other === inst || !L || !L.e.ok || begin < lastIssue.i) continue;
      let stored: Tip | null = null;
      ev.forEach((e, i) => {
        if (i >= begin) return;
        if (e.k === 'settle' && e.hid === 'L' + inst && e.ok)
          stored = (e.value as Loaded).tip;
        if (
          e.k === 'answer' &&
          e.inst === inst &&
          e.key === LOG &&
          e.answer === 'stored'
        )
          stored = { rank: issues.get(e.call)?.e.rank ?? 0, inst: name };
      });
      const s = stored as Tip | null;
      if (s === null) continue;
      const t = (L.e.value as Loaded).tip;
      const still =
        (t.rank === s.rank && t.inst === s.inst) ||
        (t.rank === lastIssue.e.rank && t.inst === name);
      if (!still) continue;
      const above = inChain(s.rank + 1, t.rank);
      if (above.length < t.rank - s.rank)
        out.fail(
          'tip',
          `${other} loaded the tip ${t.rank} of ${t.inst}, and the chain has a gap above ${s.rank}`,
        );
      for (const q of above)
        if (issues.get(storedCall.get(q) ?? -1)?.e.inst !== inst)
          out.fail(
            'tip',
            `${other} loaded the tip ${t.rank} of ${t.inst}, which says ${inst} was not moved, and the batch at ${q} is another's`,
          );
    }
  }

  // Law 3, directly: a resolved group's batch is stored and was answered STORED first, in order, whole.
  const byInst = new Map<string, At<SettleEv>[]>();
  for (const g of resolvedGroups) {
    const rec = recordOf.get(g.e.hid);
    if (!rec) continue;
    byInst.set(rec.e.inst, [...(byInst.get(rec.e.inst) ?? []), g]);
    if (rec.e.records.length) {
      const seq = recSeq.get(rec.e.records[0]);
      const b = seq === undefined ? undefined : chain.get(seq);
      if (seq === undefined || !b) {
        out.fail('acked', `${g.e.hid} resolved, and no stored batch holds it`);
        continue;
      }
      const from = b.records.indexOf(rec.e.records[0]);
      if (
        b.inst !== rec.e.inst ||
        !oEq(b.records.slice(from, from + rec.e.records.length), rec.e.records)
      )
        out.fail(
          'acked',
          `${g.e.hid} resolved, and its records are not whole in a batch of ${rec.e.inst}`,
        );
      const call = storedCall.get(seq) ?? -1;
      const a = answerOf.get(call);
      if (!a || a.e.answer !== 'stored' || a.i > g.i)
        out.fail(
          'acked',
          `${g.e.hid} resolved before its batch was answered STORED`,
        );
    } else {
      const told = [...answerOf.values()].some(
        (a) =>
          a.e.inst === rec.e.inst &&
          a.e.key === LOG &&
          a.e.answer === 'stored' &&
          a.i > rec.i &&
          a.i <= g.i,
      );
      if (!told)
        out.fail(
          'acked',
          `the empty group ${g.e.hid} resolved with no batch answered STORED`,
        );
    }
  }
  for (const [inst, gs] of byInst) {
    const order = [...gs].sort(
      (a, b) =>
        (recordOf.get(a.e.hid)?.i ?? 0) - (recordOf.get(b.e.hid)?.i ?? 0),
    );
    for (let k = 1; k < order.length; k++)
      if (order[k].i < order[k - 1].i)
        out.fail(
          'acked',
          `${inst}: ${order[k].e.hid} resolved before ${order[k - 1].e.hid}, which was submitted first`,
        );
  }

  // Each instance: what each of its promises must settle as, from the schedule alone (laws 3, 4, 7, 8,
  // 9, 11 and the carried-over rules).
  for (const inst of insts) instancePass(inst);
  function instancePass(inst: string) {
    const wants = new Map<string, Want>();
    type Open = {
      kind: 'g' | 'k' | 'x' | 'L';
      call: number | null;
      records: readonly Rec[];
      at: number;
    };
    const open = new Map<string, Open>();
    let loaded = false;
    let term: string | null = null;
    let termLaw: Law = 'carried';
    let closed = false;
    let crashed = false;
    let ending: number | null = null;
    let snapOut: number | null = null;
    let tip = 0;
    let floor = 0;
    let snapRead = 0;
    let storedTip: Tip | null = null;
    let failure: string | null = null;
    let refusedSnapLast = false;
    let clearWindow = false;
    let quietWindow = false;
    let readsAnswered = 0;
    const inFlightAtClear = new Set<string>();
    const unanswered = new Map<number, CallKind>();
    /** At the close, read from the log: why nothing may be handed over (null: the hand-over is due), and what it holds. */
    let whyNot: string | null = 'close() was not called';
    let handRecs: readonly Rec[] = [];
    let handClear = false;
    let inside = 0;
    let gets = 0;
    let loadDone = false;
    /** The unanswered calls a close may not hand over beside: every one but a snapshot claim. */
    const blocking = () =>
      [...unanswered.keys()].filter((c) => {
        const x = issues.get(c)?.e;
        return !x || x.key !== SNAP || x.kind === 'get';
      });
    const reject = (
      hid: string,
      reason: string,
      law: Law,
      at: number,
      step?: number,
    ) => wants.set(hid, { want: 'rejected', reason, law, at, step });
    const rejectAll = (
      reason: string,
      law: Law,
      at: number,
      keep?: (o: Open) => boolean,
      step?: number,
    ) => {
      for (const [hid, o] of open)
        if (!keep || !keep(o)) {
          reject(hid, reason, o.kind === 'L' ? 'readable' : law, at, step);
          open.delete(hid);
        }
    };
    const endWith = (reason: string, i: number) => {
      failure ??= reason;
      if (term === null) {
        term = reason;
        termLaw = 'displaced';
      }
      ending ??= i;
      rejectAll(reason, 'displaced', i);
    };
    ev.forEach((e, i) => {
      if (e.inst !== inst) return;
      switch (e.k) {
        case 'load':
          if (!open.has('L' + inst) && !wants.has('L' + inst)) {
            if (closed) reject('L' + inst, CLOSED, 'close', i);
            else if (!crashed)
              open.set('L' + inst, {
                kind: 'L',
                call: null,
                records: [],
                at: i,
              });
          }
          return;
        case 'record':
        case 'compact':
        case 'clear': {
          quietWindow = false;
          if (crashed)
            return void wants.set(e.hid, {
              want: 'any',
              law: 'carried',
              at: i,
            });
          if (!loaded) return reject(e.hid, NOT_LOADED, 'carried', i);
          if (term !== null) return reject(e.hid, term, termLaw, i);
          if (e.k === 'clear') {
            term = CLEARED;
            termLaw = 'clear';
            clearWindow = true;
            for (const [hid, o] of open)
              if (o.kind === 'g' && o.call !== null) inFlightAtClear.add(hid);
            rejectAll(
              CLEARED,
              'clear',
              i,
              (o) => o.call !== null || o.kind === 'L',
            );
            open.set(e.hid, { kind: 'x', call: null, records: [], at: i });
          } else if (e.k === 'compact')
            open.set(e.hid, { kind: 'k', call: snapOut, records: [], at: i });
          else
            open.set(e.hid, {
              kind: 'g',
              call: null,
              records: e.k === 'record' ? e.records : [],
              at: i,
            });
          return;
        }
        case 'close':
          quietWindow = false;
          if (crashed || closed) return;
          closed = true;
          {
            const queued = [...open.values()].filter(
              (o) => o.kind === 'g' && o.call === null,
            );
            const live = term === null || (term === CLEARED && clearWindow);
            whyNot = !loaded
              ? 'it was not loaded'
              : ending !== null || !live
                ? 'it had ended'
                : blocking().length > 0
                  ? `call ${blocking()[0]} was unanswered`
                  : !queued.length && !clearWindow
                    ? 'nothing was queued'
                    : tip + 1 > limit
                      ? `its next rank ${tip + 1} passes the limit`
                      : null;
            handRecs = queued.flatMap((o) => o.records);
            handClear = clearWindow;
            const nx = ev[i + 1];
            const handed =
              nx?.k === 'issue' && nx.inst === inst && insideClose.has(nx.call);
            if (whyNot === null && !handed)
              out.fail(
                'handover',
                `${inst}: close() found ${clearWindow ? 'a clear not yet issued' : `${queued.length} queued group(s)`} and nothing out, and handed nothing over`,
              );
          }
          if (term === null) {
            term = CLOSED;
            termLaw = 'close';
          }
          rejectAll(CLOSED, 'close', i, undefined, e.step);
          return;
        case 'crash':
          crashed = true;
          for (const hid of open.keys())
            wants.set(hid, { want: 'any', law: 'carried', at: i });
          open.clear();
          return;
        case 'issue': {
          if (quietWindow)
            out.fail(
              'quiet',
              `${inst} issued call ${e.call} after its load answered and before any call of its user`,
            );
          const handing = insideClose.has(e.call);
          if (closed && !handing)
            out.fail(
              'close',
              `${inst} issued call ${e.call} after close(), in a later step`,
            );
          if (ending !== null)
            out.fail(
              'displaced',
              `${inst} issued call ${e.call} after it ended`,
            );
          // one call at a time, with one exception: the call a close hands over may go out beside
          // a snapshot claim of the same instance that is unanswered
          const overlap = handing ? blocking() : [...unanswered.keys()];
          if (overlap.length > 0)
            out.fail(
              'close',
              `${inst} issued call ${e.call} with call ${overlap[0]} unanswered`,
            );
          if (handing && ++inside > 1)
            out.fail(
              'close',
              `${inst} issued call ${e.call}, a second call inside close()`,
            );
          else if (handing && whyNot !== null)
            out.fail(
              'close',
              `${inst} issued call ${e.call} inside close(), and ${whyNot}`,
            );
          else if (handing) {
            const t = e.kind === 'get' ? null : oBatches(e.value);
            const nb = t?.at(-1);
            const bad =
              e.key !== LOG || e.kind !== 'claim'
                ? `is a ${e.kind} of the ${e.key === LOG ? 'log' : 'snapshot'}, not the append`
                : e.rank !== tip + 1
                  ? `claims ${e.rank}, the tip read from the log is ${tip}`
                  : !nb
                    ? 'holds no batch'
                    : handClear
                      ? nb.clear && t?.length === 1
                        ? null
                        : 'is not the clear batch alone'
                      : nb.clear
                        ? 'is a clear batch, and no clear waited'
                        : oEq(nb.records, handRecs)
                          ? null
                          : 'does not hold every queued group in submission order';
            if (bad)
              out.fail(
                'handover',
                `${inst}: call ${e.call}, handed over inside close(), ${bad}`,
              );
          }
          unanswered.set(e.call, e.kind);
          if (e.kind === 'get' && (++gets > 2 || loadDone))
            out.fail(
              'displaced',
              `${inst} issued a read (call ${e.call}) outside its load`,
            );
          if (
            e.kind !== 'get' &&
            (!Number.isSafeInteger(e.rank) || e.rank < 1 || e.rank > limit)
          )
            out.fail(
              'tip',
              `${inst} claimed ${e.key === LOG ? 'the log' : 'the snapshot'} at ${e.rank}, not a whole number from 1 to the limit ${limit}`,
            );
          const clearBatch =
            e.key === LOG &&
            e.kind !== 'get' &&
            oBatches(e.value)?.at(-1)?.clear === true;
          if (clearWindow && !clearBatch)
            out.fail(
              'clear',
              `${inst} issued call ${e.call} between clear() and the issue of its clear batch`,
            );
          if (clearBatch) clearWindow = false;
          if (e.kind === 'get') return;
          if (e.key === SNAP) {
            snapOut = e.call;
            if (e.rank <= floor)
              out.fail(
                'compaction',
                `${inst} claimed the snapshot at ${e.rank} with nothing above the snapshot it knows at ${floor}`,
              );
            if (e.rank !== tip)
              out.fail(
                'compaction',
                `${inst} claimed the snapshot at ${e.rank}, its stored tip is ${tip}`,
              );
            const sv = oSnap(e.value);
            const want = oPrefix(e.rank);
            if (
              !sv ||
              sv.seq !== e.rank ||
              want === null ||
              topAt[i] < e.rank ||
              e.rank > tip ||
              !oEq(want, sv.state)
            )
              out.fail(
                'snapshot',
                `${inst} call ${e.call}: the snapshot at ${e.rank} is not the fold of the chain up to it as stored when it was issued, at or below the tip ${tip} its writer was told`,
              );
            else if (sv.inst !== chain.get(e.rank)?.inst)
              out.fail(
                'snapshot',
                `${inst} call ${e.call}: the snapshot at ${e.rank} names the instance '${sv.inst}' when it is issued, the chain's batch there is another's`,
              );
            for (const o of open.values())
              if (o.kind === 'k' && o.call === null) o.call = e.call;
            return;
          }
          if (e.rank !== tip + 1)
            out.fail(
              'tip',
              `${inst} claimed ${e.rank}, the tip it loaded or was told STORED is ${tip}`,
            );
          const t = oBatches(e.value);
          const newest = t && t.length ? t[t.length - 1] : null;
          if (t && t.length) {
            const lo = floor + 1;
            let first = lo > e.rank - 1 ? e.rank : lo;
            for (const q of inChain(lo, e.rank - 1))
              if (chain.get(q)?.clear) first = q;
            if (newest?.clear) first = e.rank;
            if (t[0].seq !== first)
              out.fail(
                'compaction',
                newest?.clear
                  ? `${inst} call ${e.call}: its clear batch carries the tail from ${t[0].seq}; a clear is claimed as a tail of itself`
                  : `${inst} call ${e.call}: its tail starts at ${t[0].seq}, the snapshots it was answered put it at ${first}`,
              );
          }
          if (newest?.clear) {
            for (const o of open.values())
              if (o.kind === 'x' && o.call === null) o.call = e.call;
            return;
          }
          // the close rejected every compaction and group still open, so law 9's
          // "a requested compaction goes before the next append" has its one exception here
          if (handing) return;
          const asked = [...open.entries()].find(
            ([, o]) => o.kind === 'k' && o.call === null,
          );
          if (asked)
            out.fail(
              'compaction',
              `${inst} call ${e.call}: an append went out while the compaction ${asked[0]} it was asked for waited`,
            );
          const queued = [...open.values()].filter(
            (o) => o.kind === 'g' && o.call === null,
          );
          if (
            !newest ||
            !oEq(
              newest.records,
              queued.flatMap((o) => o.records),
            )
          )
            out.fail(
              'carried',
              `${inst} call ${e.call}: its batch is not every queued group in submission order`,
            );
          for (const o of queued) o.call = e.call;
          return;
        }
        case 'answer': {
          unanswered.delete(e.call);
          if (issues.get(e.call)?.e.kind === 'get' && ++readsAnswered === 2)
            quietWindow = true;
          if (closed || crashed) return;
          refusedSnapLast = e.key === SNAP && e.answer === 'refused';
          if (e.answer === 'read') {
            if (e.key === SNAP) snapRead = e.read?.rank ?? 0;
            return;
          }
          const kind = issues.get(e.call)?.e.kind;
          if (kind === 'get') return endWith(UNREADABLE, i);
          if (e.key === LOG) {
            if (e.answer === 'stored') {
              tip = issues.get(e.call)?.e.rank ?? tip;
              storedTip = { rank: tip, inst };
              for (const [hid, o] of open)
                if (o.call === e.call) {
                  wants.set(hid, {
                    want: 'resolved',
                    law: inFlightAtClear.has(hid) ? 'clear' : 'displaced',
                    at: i,
                  });
                  open.delete(hid);
                }
              return;
            }
            return endWith(
              e.answer === 'refused' ? MOVED : (e.reason ?? ''),
              i,
            );
          }
          snapOut = null;
          if (e.answer === 'unknown') return endWith(e.reason ?? '', i);
          floor = Math.max(floor, issues.get(e.call)?.e.rank ?? 0);
          for (const [hid, o] of open)
            if (o.kind === 'k' && o.call === e.call) {
              wants.set(hid, { want: 'resolved', law: 'compaction', at: i });
              open.delete(hid);
            }
          return;
        }
        case 'settle': {
          if (!e.ok && e.reason === EXHAUSTED) {
            if (tip < (w.cfg.limit ?? SEQ_MAX))
              out.fail(
                'tip',
                `${inst}: ${e.hid} rejected '${EXHAUSTED}' with its tip at ${tip}`,
              );
            else endWith(EXHAUSTED, i);
          }
          if (
            !e.ok &&
            refusedSnapLast &&
            !closed &&
            ending === null &&
            e.reason !== CLEARED
          )
            out.fail(
              'compaction',
              `${inst}: ${e.hid} rejected with '${e.reason}' after a REFUSED snapshot claim, which does not end the instance`,
            );
          if (ending !== null && e.ok && i > ending)
            out.fail('displaced', `${inst} resolved ${e.hid} after it ended`);
          if (e.hid === 'L' + inst) {
            loadDone = true;
            open.delete(e.hid);
            if (e.ok) {
              loaded = true;
              const v = e.value as Loaded;
              tip = v.tip.rank;
              storedTip = v.tip;
              floor = snapRead;
              if (!wants.has(e.hid))
                wants.set(e.hid, { want: 'resolved', law: 'readable', at: i });
            } else {
              if (e.reason === UNREADABLE) failure ??= UNREADABLE;
              if (!wants.has(e.hid))
                wants.set(e.hid, { want: 'never', law: 'readable', at: i });
            }
            return;
          }
          const o = open.get(e.hid);
          if (o && o.kind === 'k' && o.call === null && e.ok) {
            open.delete(e.hid);
            wants.set(
              e.hid,
              tip <= floor
                ? { want: 'resolved', law: 'compaction', at: i }
                : { want: 'never', law: 'compaction', at: i },
            );
          }
          return;
        }
        case 'probe': {
          const d = loaded ? storedTip : null;
          if (e.failed !== failure)
            out.fail(
              'carried',
              `${inst}: failed() is ${e.failed}, the schedule says ${failure}`,
            );
          if (
            (d === null) !== (e.durable === null) ||
            (d &&
              e.durable &&
              (d.rank !== e.durable.rank || d.inst !== e.durable.inst))
          )
            out.fail(
              'carried',
              `${inst}: durable() is ${JSON.stringify(e.durable)}, the schedule says ${JSON.stringify(d)}`,
            );
          return;
        }
      }
    });
    const kinds = [...unanswered.values()];
    for (const [hid, o] of open) {
      const law: Law = o.kind === 'L' ? 'readable' : 'displaced';
      const behind =
        o.kind === 'L'
          ? kinds.includes('get')
          : o.call !== null
            ? unanswered.has(o.call)
            : kinds.some((k) => k !== 'get');
      if (crashed) wants.set(hid, { want: 'any', law, at: o.at });
      else if (behind)
        wants.set(hid, { want: 'pending', law: 'displaced', at: o.at });
      else wants.set(hid, { want: 'never', law, at: o.at });
    }
    for (const [hid, want] of wants) {
      const s = settles.get(hid);
      if (want.want === 'any') continue;
      if (s && s.e.ok && (want.want !== 'resolved' || s.i < want.at)) {
        out.fail(
          hid.startsWith('L') ? want.law : 'acked',
          want.want === 'resolved'
            ? `${inst}: ${hid} resolved before the answer it waits for`
            : `${inst}: ${hid} resolved, the schedule says ${want.want === 'rejected' ? `'${want.reason}'` : want.want}`,
        );
        continue;
      }
      if (want.want === 'resolved' && !s?.e.ok)
        out.fail(
          want.law,
          `${inst}: ${hid} ${s ? `rejected with '${s.e.reason}'` : 'left pending'}, its call was answered`,
        );
      else if (want.want === 'pending' && s)
        out.fail(
          want.law,
          `${inst}: ${hid} settled behind a call the store never answered`,
        );
      else if (want.want === 'never')
        out.fail(
          want.law,
          `${inst}: ${hid} ${s ? `rejected with '${s.e.reason}' though nothing ended the instance` : 'left pending'}`,
        );
      else if (
        want.want === 'rejected' &&
        (!s || s.e.reason !== want.reason || s.i < want.at)
      )
        out.fail(
          want.law,
          `${inst}: ${hid} ${s ? `rejected with '${s.e.reason}'` : 'left pending'}, the schedule says '${want.reason}'`,
        );
      else if (
        want.want === 'rejected' &&
        want.step !== undefined &&
        s &&
        s.e.step !== want.step
      )
        out.fail(
          want.law,
          `${inst}: ${hid} rejected '${want.reason}' in a later step than its close()`,
        );
    }
  }
  const byOrder = insideCloseByOrder(ev);
  for (const c of new Set([...insideClose, ...byOrder]))
    if (insideClose.has(c) !== byOrder.has(c))
      out.fail(
        'close',
        `call ${c} is inside close() by ${insideClose.has(c) ? 'its step and not by the order of events' : 'the order of events and not by its step'}`,
      );
  return out;
}

// ---------------------------------------------------------------------------------------------
// Shapes the sweeps must reach, read from the event log.

type Shape =
  | 'twoAliveInterleaved'
  | 'refusedAppend'
  | 'refusedSnapshotRunning'
  | 'snapshotAboveLogAtLoad'
  | 'trimmedTail'
  | 'clearAtHead'
  | 'lateAppendAfterCrash'
  | 'lateSnapshotAfterCrash'
  | 'lateClearAfterCrash'
  | 'unknownTookEffect'
  | 'unknownLandsLater'
  | 'loadBetweenCompactionSteps'
  | 'threeInstances'
  | 'neverAnswered'
  | 'refusedAfterTwoWriters'
  | 'neverLandsAfterTwoWriters'
  | 'clearThenCoveredAtLoad'
  | 'refusedByHigherThenAppends'
  | 'userCallBeforeNextIssue'
  | 'otherStepBeforeNextIssue'
  | 'firstReadFails'
  | 'secondReadFails'
  | 'crossesInt32'
  | 'reachesLimit'
  | 'loadOverTrigger'
  | 'handoverStored'
  | 'handoverRefused'
  | 'handoverNeverLanded'
  | 'handoverClearStored'
  | 'handoverClearRefused'
  | 'handoverBesideSnapshotLandsFirst'
  | 'handoverBesideSnapshotLandsAfter'
  | 'handoverBesideSnapshotNeverLands'
  | 'raceHandedAppendWins'
  | 'raceSuccessorBeatsAppend'
  | 'raceHandedClearWins'
  | 'raceSuccessorBeatsClear'
  | 'closeBehindCall';
const SHAPES: readonly Shape[] = [
  'handoverStored',
  'handoverRefused',
  'handoverNeverLanded',
  'handoverClearStored',
  'handoverClearRefused',
  'handoverBesideSnapshotLandsFirst',
  'handoverBesideSnapshotLandsAfter',
  'handoverBesideSnapshotNeverLands',
  'raceHandedAppendWins',
  'raceSuccessorBeatsAppend',
  'raceHandedClearWins',
  'raceSuccessorBeatsClear',
  'closeBehindCall',
  'firstReadFails',
  'secondReadFails',
  'crossesInt32',
  'reachesLimit',
  'twoAliveInterleaved',
  'refusedAppend',
  'refusedSnapshotRunning',
  'snapshotAboveLogAtLoad',
  'trimmedTail',
  'clearAtHead',
  'lateAppendAfterCrash',
  'lateSnapshotAfterCrash',
  'lateClearAfterCrash',
  'unknownTookEffect',
  'unknownLandsLater',
  'loadBetweenCompactionSteps',
  'threeInstances',
  'neverAnswered',
  'refusedAfterTwoWriters',
  'neverLandsAfterTwoWriters',
  'clearThenCoveredAtLoad',
  'refusedByHigherThenAppends',
  'userCallBeforeNextIssue',
  'otherStepBeforeNextIssue',
  'loadOverTrigger',
];

function shapes(w: World): Set<Shape> {
  const got = new Set<Shape>();
  const ev = w.log;
  const crashAt = new Map<string, number>();
  const issueOf = new Map<number, IssueEv>();
  const landAt = new Map<number, number>();
  const storedAt = new Set<number>();
  const answered = new Set<number>();
  const logIssues: { inst: string; i: number }[] = [];
  const reads = new Map<string, { log: number; snap: number; n: number }>();
  let opens = 0;
  ev.forEach((e, i) => {
    if (e.k === 'open' && !e.final) opens++;
    if (e.k === 'crash') crashAt.set(e.inst, i);
    if (e.k === 'issue') {
      issueOf.set(e.call, e);
      if (e.key === LOG && e.kind !== 'get')
        logIssues.push({ inst: e.inst, i });
    }
    if (e.k === 'settle' && !e.ok && e.reason === EXHAUSTED)
      got.add('reachesLimit');
    if (e.k === 'land') {
      landAt.set(e.call, i);
      if (e.result === 'stored') storedAt.add(e.call);
      if (e.result === 'stored' && e.key === LOG && e.rank >= 2 ** 31)
        got.add('crossesInt32');
      const c = crashAt.get(e.inst);
      if (c !== undefined && c < i && e.result === 'stored') {
        const newest = oBatches(e.value)?.at(-1);
        got.add(
          e.key === SNAP
            ? 'lateSnapshotAfterCrash'
            : newest?.clear
              ? 'lateClearAfterCrash'
              : 'lateAppendAfterCrash',
        );
      }
      if (e.result === 'stored' && e.key === LOG) {
        const t = oBatches(e.value) ?? [];
        if (t.length && t[0].seq > 1 && !t[0].clear) got.add('trimmedTail');
        if (t.length > 1 && t[0].clear) got.add('clearAtHead');
      }
      if (answered.has(e.call)) got.add('unknownLandsLater');
    }
    if (e.k === 'answer') {
      answered.add(e.call);
      if (e.answer === 'read') {
        const r = reads.get(e.inst) ?? { log: 0, snap: 0, n: 0 };
        if (e.key === LOG) r.log = e.read?.rank ?? 0;
        else r.snap = e.read?.rank ?? 0;
        r.n++;
        reads.set(e.inst, r);
        if (r.n === 2 && r.snap > r.log) got.add('snapshotAboveLogAtLoad');
      }
      if (e.answer === 'refused' && e.key === LOG) got.add('refusedAppend');
      if (e.answer === 'refused' && e.key === SNAP) {
        const stopped = ev
          .slice(0, i)
          .some(
            (x) => (x.k === 'close' || x.k === 'crash') && x.inst === e.inst,
          );
        if (!stopped) got.add('refusedSnapshotRunning');
      }
      if (
        e.answer === 'unknown' &&
        storedAt.has(e.call) &&
        issueOf.get(e.call)?.kind !== 'get'
      )
        got.add('unknownTookEffect');
      if (e.answer === 'unknown' && issueOf.get(e.call)?.kind === 'get') {
        const r = reads.get(e.inst);
        got.add(r && r.n > 0 ? 'secondReadFails' : 'firstReadFails');
      }
    }
  });
  if (opens >= 3) got.add('threeInstances');
  const issueAt = new Map<number, number>();
  const answerAt = new Map<number, number>();
  const closeAt = new Map<string, number>();
  const loadOkAt = new Map<string, number>();
  ev.forEach((e, i) => {
    if (e.k === 'issue') issueAt.set(e.call, i);
    if (e.k === 'answer' && !answerAt.has(e.call)) answerAt.set(e.call, i);
    if (e.k === 'close' && !closeAt.has(e.inst)) closeAt.set(e.inst, i);
    if (e.k === 'settle' && e.ok && e.hid === 'L' + e.inst)
      loadOkAt.set(e.inst, i);
  });
  for (const c of insideCloseOf(ev)) {
    const x = issueOf.get(c);
    if (!x || x.key !== LOG || x.kind === 'get') continue;
    const clear = oBatches(x.value)?.at(-1)?.clear === true;
    const hl = landAt.get(c);
    if (clear && hl !== undefined)
      got.add(storedAt.has(c) ? 'handoverClearStored' : 'handoverClearRefused');
    got.add(
      hl === undefined
        ? 'handoverNeverLanded'
        : storedAt.has(c)
          ? 'handoverStored'
          : 'handoverRefused',
    );
    const ci = closeAt.get(x.inst) ?? 0;
    for (const [s, y] of issueOf) {
      if (y.inst !== x.inst || y.key !== SNAP || y.kind === 'get') continue;
      if ((issueAt.get(s) ?? Infinity) > ci) continue;
      if ((answerAt.get(s) ?? Infinity) < ci) continue;
      const sl = landAt.get(s);
      got.add(
        sl === undefined
          ? 'handoverBesideSnapshotNeverLands'
          : hl === undefined || sl < hl
            ? 'handoverBesideSnapshotLandsFirst'
            : 'handoverBesideSnapshotLandsAfter',
      );
    }
    if (hl === undefined) continue;
    const ii = issueAt.get(c) ?? 0;
    for (const [b, y] of issueOf) {
      if (y.inst === x.inst || y.key !== LOG || y.kind === 'get') continue;
      if (y.rank !== x.rank || !landAt.has(b)) continue;
      const li = loadOkAt.get(y.inst);
      if (li === undefined || li < ii || li > hl) continue;
      if (storedAt.has(c) && !storedAt.has(b))
        got.add(clear ? 'raceHandedClearWins' : 'raceHandedAppendWins');
      if (!storedAt.has(c) && storedAt.has(b))
        got.add(clear ? 'raceSuccessorBeatsClear' : 'raceSuccessorBeatsAppend');
    }
  }
  const out = new Map<string, Set<number>>();
  const behind = new Map<string, string[]>();
  const busyCloses: (readonly string[])[] = [];
  const closedHids = new Set<string>();
  for (const e of ev) {
    if (e.k === 'issue' && e.kind !== 'get') {
      if (e.key === LOG)
        out.set(e.inst, (out.get(e.inst) ?? new Set()).add(e.call));
      behind.set(e.inst, []);
    } else if (e.k === 'answer') out.get(e.inst)?.delete(e.call);
    else if (e.k === 'record')
      behind.set(e.inst, [...(behind.get(e.inst) ?? []), e.hid]);
    else if (e.k === 'close' && (out.get(e.inst)?.size ?? 0) > 0)
      busyCloses.push(behind.get(e.inst) ?? []);
    else if (e.k === 'settle' && e.reason === CLOSED) closedHids.add(e.hid);
  }
  if (busyCloses.some((hs) => hs.some((h) => closedHids.has(h))))
    got.add('closeBehindCall');
  for (let a = 0; a < logIssues.length; a++)
    for (let b = a + 1; b < logIssues.length; b++) {
      if (logIssues[b].inst === logIssues[a].inst) break;
      const back = logIssues
        .slice(b + 1)
        .find((x) => x.inst === logIssues[a].inst);
      if (back && (crashAt.get(logIssues[a].inst) ?? Infinity) > back.i)
        got.add('twoAliveInterleaved');
    }
  for (const c of w.calls)
    if (c.kind !== 'get' && !c.answered && !w.journal(c.inst).crashed)
      got.add('neverAnswered');
  ev.forEach((e, i) => {
    if (e.k !== 'land' || e.key !== SNAP || e.result !== 'stored') return;
    const next = ev.findIndex(
      (x, k) =>
        k > i &&
        x.k === 'land' &&
        x.key === LOG &&
        x.result === 'stored' &&
        x.inst === e.inst,
    );
    if (next < 0) return;
    for (let k = i + 1; k < next; k++) {
      const x = ev[k];
      if (x.k !== 'load') continue;
      const done = ev.findIndex(
        (y, q) => q > k && y.k === 'settle' && y.hid === 'L' + x.inst && y.ok,
      );
      if (done > 0 && done < next) got.add('loadBetweenCompactionSteps');
    }
  });
  const storedLogs = ev
    .map((e, i) => ({ e, i }))
    .filter(
      (x): x is At<Extract<Stamped, { k: 'land' }>> =>
        x.e.k === 'land' && x.e.key === LOG && x.e.result === 'stored',
    );
  const writersBetween = (inst: string, from: number, to: number) =>
    new Set(
      storedLogs
        .filter((x) => x.i > from && x.i < to && x.e.inst !== inst)
        .map((x) => x.e.inst),
    ).size;
  ev.forEach((e, i) => {
    if (e.k !== 'issue' || e.kind === 'get') return;
    const at = landAt.get(e.call);
    if (
      at !== undefined &&
      !storedAt.has(e.call) &&
      writersBetween(e.inst, i, at) >= 2
    )
      got.add('refusedAfterTwoWriters');
    if (at === undefined && writersBetween(e.inst, i, ev.length) >= 2)
      got.add('neverLandsAfterTwoWriters');
  });
  const triggers = new Map<string, number | null>();
  for (const e of ev) if (e.k === 'open') triggers.set(e.inst, e.trigger);
  for (const [inst] of reads) {
    const t = triggers.get(inst) ?? null;
    if (t === null) continue;
    const rs = ev.filter(
      (x): x is AnswerEv =>
        x.k === 'answer' && x.inst === inst && x.answer === 'read',
    );
    const logR = rs.find((x) => x.key === LOG)?.read ?? null;
    const snapR = rs.find((x) => x.key === SNAP)?.read ?? null;
    const ok = ev.some((y) => y.k === 'settle' && y.hid === 'L' + inst && y.ok);
    if (rs.length < 2 || !ok) continue;
    const above = (oBatches(logR?.value) ?? []).filter(
      (b) => b.seq > (snapR?.rank ?? 0),
    );
    const lastClear = above.map((b) => b.clear).lastIndexOf(true);
    if (above.length - Math.max(lastClear, 0) > t) got.add('loadOverTrigger');
  }
  for (const [inst] of reads) {
    const rs = ev
      .map((e, i) => ({ e, i }))
      .filter(
        (x): x is At<AnswerEv> =>
          x.e.k === 'answer' && x.e.inst === inst && x.e.answer === 'read',
      );
    if (rs.length < 2 || rs[0].e.key !== LOG) continue;
    const ok = ev.some(
      (y, q) => q > rs[1].i && y.k === 'settle' && y.hid === 'L' + inst && y.ok,
    );
    if (!ok) continue;
    const clears = storedLogs.filter(
      (x) =>
        x.i > rs[0].i &&
        x.i < rs[1].i &&
        oBatches(x.e.value)?.at(-1)?.clear === true,
    );
    for (const c of clears)
      if (
        ev.some(
          (y, q) =>
            q > c.i &&
            q < rs[1].i &&
            y.k === 'land' &&
            y.key === SNAP &&
            y.result === 'stored' &&
            y.rank >= c.e.rank,
        )
      )
        got.add('clearThenCoveredAtLoad');
  }
  let snapTop = 0;
  ev.forEach((e, i) => {
    if (e.k === 'land' && e.key === SNAP && e.result === 'refused') {
      if (snapTop <= e.rank) return;
      const ans = ev.findIndex(
        (y, q) => q > i && y.k === 'answer' && y.call === e.call,
      );
      if (ans < 0) return;
      const a = ev[ans];
      if (a.k !== 'answer' || a.answer !== 'refused') return;
      if (
        ev.some(
          (y, q) =>
            q > ans &&
            y.k === 'issue' &&
            y.inst === e.inst &&
            y.key === LOG &&
            y.kind !== 'get',
        )
      )
        got.add('refusedByHigherThenAppends');
    }
    if (e.k === 'land' && e.key === SNAP && e.result === 'stored')
      snapTop = Math.max(snapTop, e.rank);
  });
  ev.forEach((e, i) => {
    if (e.k !== 'answer') return;
    const next = ev.findIndex(
      (y, q) =>
        q > i && y.inst === e.inst && (y.k === 'tick' || y.k === 'issue'),
    );
    if (next < 0) return;
    for (let q = i + 1; q < next; q++) {
      const y = ev[q];
      if (
        y.inst === e.inst &&
        (y.k === 'record' ||
          y.k === 'compact' ||
          y.k === 'clear' ||
          y.k === 'close')
      )
        got.add('userCallBeforeNextIssue');
      if (y.inst !== e.inst && (y.k === 'land' || y.k === 'answer'))
        got.add('otherStepBeforeNextIssue');
    }
  });
  return got;
}

// ---- end of model lines 1546-3150 ----

// ---- model lines 3151-3471: random schedules and the sweeps (async: a seam) ----
// ---------------------------------------------------------------------------------------------
// Random schedules: any number of instances alive at once or one after another, no lock.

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

/** Every step the world can take now: a microtask, a read, a landing, an answer. */
function options(
  w: World,
  rng: () => number,
  unknown: number,
  early: boolean,
  readFail = 0,
): (() => unknown)[] {
  const o: (() => unknown)[] = [];
  for (const j of w.journals)
    if (j.tickPending && !j.crashed) o.push(async () => await w.tick(j));
  for (const c of w.calls) {
    if (w.clock < c.wake) continue;
    const dead = w.journal(c.inst).crashed;
    if (c.kind === 'get') {
      if (!c.answered && !c.silent && !dead)
        o.push(async () =>
          readFail > 0 && rng() < readFail
            ? await w.failRead(c, 'read' + c.id)
            : await w.read(c),
        );
      continue;
    }
    if (!c.landed && !c.dropped) o.push(() => w.land(c));
    if (c.answered || c.silent || dead) continue;
    if (c.landed === 'stored' || c.landed === 'refused') {
      const truth = c.landed;
      o.push(
        async () => await w.answer(c, rng() < unknown ? 'unknown' : truth),
      );
    } else if (early && rng() < unknown)
      o.push(async () => {
        await w.answer(c, 'unknown');
        if (rng() < 0.5) c.dropped = true;
      });
  }
  return w.hostile
    ? o.map((f) => async () => {
        await f();
        w.hostile?.spoil();
      })
    : o;
}

/** Run to quiescence; a call not yet answered may be one the store never answers, or never lands. */
async function drain(
  w: World,
  rng: () => number,
  unknown: number,
  silentRate: number,
  readFail = 0,
) {
  w.clock = Infinity;
  for (let guard = 0; guard < 5000; guard++) {
    for (const c of w.calls) {
      if (c.fated) continue;
      c.fated = true;
      const dead = w.journal(c.inst).crashed;
      if (!c.answered && !dead && rng() < silentRate) c.silent = true;
      if (
        c.kind !== 'get' &&
        !c.landed &&
        (c.silent || dead || c.answered === 'unknown') &&
        rng() < 0.5
      )
        c.dropped = true;
    }
    const xs = options(w, rng, unknown, false, readFail);
    if (!xs.length) return;
    await pickOf(rng)(xs)();
  }
  throw new Error('the world did not go quiet');
}

/** A fresh instance loads what is stored, with every one of its calls answered truthfully. */
async function freshLoad(w: World): Promise<Loaded | null> {
  const f = w.open(true);
  f.load();
  for (let guard = 0; guard < 1000; guard++) {
    const xs = options(w, () => 0.5, 0, false);
    if (!xs.length) break;
    await xs[0]();
  }
  const s = w.settled.get('L' + f.id);
  return s?.ok ? (s.value as Loaded) : null;
}

type RunOpts = {
  /** Crash one live instance at this step. */
  readonly crashAt?: number;
  readonly unknown?: number;
  readonly steps?: number;
  /** Writers that record and compact often, and instances that only load beside them. */
  readonly readers?: boolean;
  /** The share of calls the store holds for 10 to 40 steps of the main phase. */
  readonly slow?: number;
  /** Runs of 200 to 300 steps with many instances one after another. */
  readonly long?: boolean;
  /** The store starts seeded with a chain just below 2^31, just below 2^32, or a few below the limit. */
  readonly high?: boolean;
  /** Records are objects, and a hostile caller changes every object it handed in or got back after every step. */
  readonly hostile?: boolean;
};
const HIGH_BASES = [2 ** 31 - 4, 2 ** 32 - 4, SEQ_MAX - 2] as const;
/** In the readers sweep a read fails at this rate. */
const READ_FAIL = 0.05;

async function run(cfg: Cfg, seed: number, o: RunOpts = {}): Promise<World> {
  const rng = rngOf(seed);
  const pick = pickOf(rng);
  const w = new World(cfg);
  w.split = true;
  if (o.hostile) w.hostile = new Hostile();
  if (o.high) w.seed(HIGH_BASES[seed % HIGH_BASES.length]);
  const readFail = o.readers ? READ_FAIL : 0;
  const long = o.long ?? false;
  const unknown = o.unknown ?? pick(long ? [0, 0.01, 0.03] : [0, 0.05, 0.15]);
  const slow = o.slow ?? (long ? 0 : pick([0, 0, 0.1, 0.25]));
  const maxInst = long ? 60 : 3 + Math.floor(rng() * 4);
  const steps =
    o.steps ?? (long ? 400 : 40) + Math.floor(rng() * (long ? 200 : 60));
  let rec = 1;
  let seen = 0;
  let claims = 0;
  const longHold = !long && rng() < 0.5 ? 1 + Math.floor(rng() * 4) : -1;
  const readers = new Set<Journal>();
  const hold = (i: number) => {
    for (; seen < w.calls.length; seen++) {
      const c = w.calls[seen];
      if (c.kind !== 'get' && ++claims === longHold) {
        c.wake = i + 30 + Math.floor(rng() * 50);
        c.silent = rng() < 0.3;
      } else if (rng() < (readers.has(w.journal(c.inst)) ? 0.5 : slow))
        c.wake = i + 10 + Math.floor(rng() * 30);
    }
  };
  const openOne = () => void w.open().load();
  const step = async () => {
    const xs = options(w, rng, unknown, true, readFail);
    if (xs.length) await pick(xs)();
  };
  /** A close, often after a record() or a clear() in the same turn, so that the close has something to hand over. */
  /** The closing turn and the fate of what a close hands over draw from a stream of their own. */
  const own = rngOf(seed + 0x9e3779b9);
  const closing = async (j: Journal) => {
    const q = own();
    if (q < 0.06) j.record([]);
    else if (q < 0.45) j.record([rec++]);
    else if (q < 0.6) j.clear();
    const before = w.calls.length;
    const snap = w.calls.find(
      (c) =>
        c.inst === j.id && c.key === SNAP && c.kind !== 'get' && !c.answered,
    );
    await j.close();
    if (o.high || w.calls.length === before) return;
    const c = w.calls[w.calls.length - 1];
    const u = own();
    if (u < 0.15) c.dropped = true;
    else if (u < 0.45) c.wake = w.clock + 5 + Math.floor(own() * 30);
    if (snap && own() < 0.4) snap.dropped = true;
  };
  openOne();
  if (o.readers) {
    for (let i = 0; i < steps; i++) {
      w.clock = i;
      hold(i);
      const writers = w.journals.filter((j) => !j.crashed && !readers.has(j));
      if (!writers.length) {
        openOne();
        continue;
      }
      const j = pick(writers);
      const r = rng();
      if (r < 0.35) await step();
      else if (r < 0.6) j.record([rec++]);
      else if (r < 0.72) j.compact();
      else if (r < 0.77) j.clear();
      else if (r < 0.78) await closing(j);
      else if (r < 0.79) w.crash(j);
      else if (r < 0.82 && writers.length < 3 && w.journals.length < 14)
        openOne();
      else if (r < 0.9 && w.journals.length < 12) {
        const reader = w.open();
        readers.add(reader);
        reader.load();
      } else await step();
    }
  }
  for (let i = 0; i < (o.readers ? 0 : steps); i++) {
    w.clock = i;
    hold(i);
    const alive = w.journals.filter(
      (j) => !j.crashed && !(long && w.stopped.has(j.id)),
    );
    if (o.crashAt === i && alive.length) w.crash(alive[i % alive.length]);
    if (!alive.length) {
      if (w.journals.length >= maxInst + 2) break;
      openOne();
      continue;
    }
    const j = pick(alive);
    const r0 = rng();
    const r = !long
      ? r0
      : r0 >= 0.72 && r0 < 0.77 && rng() < 0.8
        ? 0
        : r0 >= 0.77 && r0 < 0.84 && alive.length > 1
          ? 0.5
          : r0 >= 0.84 && r0 < 0.87
            ? 0
            : r0;
    if (r < 0.42) await step();
    else if (r < 0.55) j.record([rec++]);
    else if (r < 0.59) {
      const n = 2 + Math.floor(rng() * 2);
      for (let k = 0; k < n; k++)
        j.record(rng() < 0.5 ? [rec++] : [rec++, rec++]);
    } else if (r < 0.61) j.record([]);
    else if (r < 0.7) j.compact();
    else if (r < 0.72) j.clear();
    else if (r < 0.74) {
      await closing(j);
      w.stopped.add(j.id);
    } else if (r < 0.77) w.crash(j);
    else if (r < 0.84 && w.journals.length < maxInst) openOne();
    else if (r < 0.87) w.probe(j);
    else await step();
  }
  await drain(w, rng, unknown, 0.1, readFail);
  for (const j of w.journals) w.probe(j);
  await freshLoad(w);
  await nextMacrotask();
  return w;
}

const SEEDS = 300;
type SweepResult = {
  readonly runs: number;
  readonly red: Map<Law, number>;
  readonly first: Map<Law, string>;
  readonly reached: Map<Shape, number>;
  /** Per run: the highest rank the log key reached, and the number of claims. */
  readonly depths: number[];
  readonly claims: number[];
};
const sweeps = new Map<string, Promise<SweepResult>>();
function collect(
  key: string,
  worlds: () => Iterable<Promise<World>>,
): Promise<SweepResult> {
  const had = sweeps.get(key);
  if (had) return had;
  const running = collectNow(worlds);
  sweeps.set(key, running);
  return running;
}
async function collectNow(
  worlds: () => Iterable<Promise<World>>,
): Promise<SweepResult> {
  const res: SweepResult = {
    runs: 0,
    red: new Map(),
    first: new Map(),
    reached: new Map(),
    depths: [],
    claims: [],
  };
  let runs = 0;
  for (const pending of worlds()) {
    const w = await pending;
    runs++;
    res.depths.push(w.store.get(LOG)?.rank ?? 0);
    res.claims.push(w.calls.filter((c) => c.kind !== 'get').length);
    const f = check(w);
    for (const law of f.laws()) {
      res.red.set(law, (res.red.get(law) ?? 0) + 1);
      if (!res.first.has(law)) res.first.set(law, f.red.get(law)?.[0] ?? '');
    }
    for (const s of shapes(w))
      res.reached.set(s, (res.reached.get(s) ?? 0) + 1);
  }
  return { ...res, runs };
}
function sweep(cfg: Cfg, o: RunOpts = {}, seeds = SEEDS): Promise<SweepResult> {
  return collect(
    `${cfg.mutant}/${cfg.fold.name}/${cfg.trigger}/${seeds}/${JSON.stringify(o)}`,
    function* () {
      for (let s = 1; s <= seeds; s++) yield run(cfg, s * 7919, o);
    },
  );
}
/** A crash of one live instance at every step of every run, during loads and between calls too. */
function crashSweep(cfg: Cfg): Promise<SweepResult> {
  return collect(
    `crash/${cfg.mutant}/${cfg.fold.name}/${cfg.trigger}`,
    function* () {
      for (let s = 1; s <= 20; s++)
        for (let at = 0; at < 60; at++)
          yield run(cfg, s * 31, { crashAt: at, steps: 60 });
    },
  );
}
const HIGH_SWEEP =
  'random schedules over a store seeded with a chain just below 2^31, just below 2^32, or 2 below the limit';
const FAITHFUL: readonly (readonly [string, () => Promise<SweepResult>])[] = [
  ['random schedules', () => sweep(CLEAN)],
  [
    'a fold that is not append over an initial state that is not empty',
    () => sweep(cfgOf('none', { fold: PREPEND })),
  ],
  [
    'compaction triggered by the tail holding more than two batches',
    () => sweep(cfgOf('none', { trigger: 2 })),
  ],
  [
    'loads beside writers that record and compact often, a read failing at 5%',
    () => sweep(CLEAN, { readers: true }),
  ],
  ['a crash at every step', () => crashSweep(CLEAN)],
  [HIGH_SWEEP, () => sweep(CLEAN, { high: true })],
  [
    'long runs of 200 to 300 steps, many instances one after another, the size trigger at 2',
    () => sweep(cfgOf('none', { trigger: 2 }), { long: true }),
  ],
];

// ---- end of model lines 3151-3471 ----

// ---- model lines 3472-4783: driving a schedule by hand, and the pins (async; the pin exhausted is seeded two below the limit and the close pins at the limit four below: seams) ----
// ---------------------------------------------------------------------------------------------
// Driving a schedule by hand.

const snapCallOf = (w: World, j: Journal) =>
  w.calls
    .filter(
      (c) =>
        c.inst === j.id && c.key === SNAP && c.kind !== 'get' && !c.answered,
    )
    .at(-1) ?? null;
const logCallOf = (w: World, j: Journal) =>
  w.calls
    .filter(
      (c) =>
        c.inst === j.id && c.key === LOG && c.kind !== 'get' && !c.answered,
    )
    .at(-1) ?? null;
const answerTruth = async (w: World, c: Call | null) => {
  if (c && (c.landed === 'stored' || c.landed === 'refused'))
    await w.answer(c, c.landed);
};
const newestBatch = (c: Call | null | undefined): Batch | undefined =>
  (c?.value as { batches?: Batch[] } | undefined)?.batches?.at(-1);
const callOf = (w: World, j: Journal): Call | null =>
  w.calls.filter((c) => c.inst === j.id && !c.answered).at(-1) ?? null;
/** The call lands, and its truthful answer is given. */
const go = async (w: World, c: Call | null) => {
  if (!c) return;
  if (c.kind === 'get') return await w.read(c);
  w.land(c);
  if (c.landed === 'stored' || c.landed === 'refused')
    await w.answer(c, c.landed);
};
const loadNow = async (w: World, j: Journal) => {
  j.load();
  for (let c = callOf(w, j); c && c.kind === 'get'; c = callOf(w, j))
    await w.read(c);
};
const append = async (
  w: World,
  j: Journal,
  records: readonly Rec[],
): Promise<string> => {
  const g = j.record(records);
  await w.tick(j);
  await go(w, callOf(w, j));
  return g;
};
const compactNow = async (w: World, j: Journal): Promise<string> => {
  const k = j.compact();
  await w.tick(j);
  await go(w, callOf(w, j));
  return k;
};
const outcome = (w: World, hid: string): string => {
  const s = w.settled.get(hid);
  return !s ? 'pending' : s.ok ? 'resolved' : `rejected: ${s.reason}`;
};
const loadedAs = (w: World, hid: string): Loaded | null => {
  const s = w.settled.get(hid);
  return s?.ok ? (s.value as Loaded) : null;
};
const claimsBy = (w: World, j: Journal) =>
  w.calls.filter((c) => c.inst === j.id && c.kind !== 'get');
const tailSeqs = (c: Call | null | undefined) =>
  ((c?.value as { batches?: Batch[] } | undefined)?.batches ?? []).map(
    (b) => b.seq,
  );

type Pinned = {
  readonly w: World;
  readonly h: Readonly<Record<string, string>>;
  readonly fresh: Loaded | null;
  readonly calls: Readonly<Record<string, Call | null>>;
};
const done = async (
  w: World,
  h: Record<string, string> = {},
  calls: Record<string, Call | null> = {},
): Promise<Pinned> => ({
  w,
  h,
  calls,
  fresh: await freshLoad(w),
});
/** Two writers' loads of the empty journal, then a writer that has three batches with a trimmed tail. */
async function deadWithTrimmedAppend(cfg: Cfg) {
  const w = new World(cfg);
  const a = w.open();
  await loadNow(w, a);
  await append(w, a, [1]);
  await append(w, a, [2]);
  await compactNow(w, a);
  a.record([3]);
  await w.tick(a);
  const c = callOf(w, a);
  w.crash(a);
  return { w, a, c };
}

const P = {
  staleLive:
    'a stale live writer: A and B load the empty journal; B appends 1 and 2, compacts at 2 and appends 3 with the tail [3]; A claims 1 and is REFUSED, never told stored',
  raceCompaction:
    'a load that races a compaction: L reads the log at 2, B snapshots 2 and appends 3 with the tail [3], L reads the snapshot at 2 and returns the prefix through 2',
  together:
    'the two together: a stale A is REFUSED while L races the compaction; no load is unreadable and no two loads disagree',
  snapAboveLog:
    'the snapshot above the log: L reads the log at 1, a writer appends 2 and snapshots 2, L reads the snapshot at 2, holds the prefix through 2 and claims 3',
  deadNoAdvance:
    "a dead writer's trimmed append lands with no advance since: it extends the chain",
  deadAfterAdvance:
    "a dead writer's trimmed append lands after another writer advanced: it is REFUSED and nothing changes",
  deadWins:
    "a dead writer's late append wins the next rank: the new owner's claim is REFUSED and it ends 'moved'",
  bareClear:
    "a dead owner's clear lands after the next owner loaded and appended: it is REFUSED and the next owner's record stays",
  handOver:
    "a hand-over: the previous owner's snapshot at the same number lands first, the new owner's snapshot claim is REFUSED and it runs on",
  twoFromOneLoad:
    'two live writers from one load: one is STORED and continues, the other is REFUSED and ends',
  tookEffect:
    "a call that took effect and reported a failure: the writer ends with the store's reason, a fresh load finds the record",
  neverAnswers:
    'a call that never answers: nothing after it is issued, and exactly its promises and those queued behind it stay pending',
  staleSnapshot:
    'a stale snapshot claim of a dead writer lands after a newer snapshot: REFUSED',
  trimWaits:
    "an append waits for the snapshot claim's answer; the snapshot answered UNKNOWN and never landing ends the instance with nothing trimmed",
  unknownSnapshot:
    'a snapshot claim answered UNKNOWN ends the instance and nothing is trimmed after it',
  snapFromStored:
    "a compaction waits for the append in the store's hands; that append is answered UNKNOWN and never lands, so no snapshot holds it",
  failedThenLands:
    'a call that reported a failure before it landed: the group rejects with the reason; it lands after its writer closed, and a fresh load holds it',
  closeQueued:
    "close(): the queued and the in-flight groups reject 'closed', the call in the store's hands still lands, nothing more is issued",
  keepsClear:
    'a tail is trimmed up to its clear batch and keeps it: the next owner writes the tail [clear 3, 4]',
  clearFirst:
    'a clear and an append racing for rank 3, the clear lands first: the wipe is stored, the append is REFUSED',
  appendFirst:
    'a clear and an append racing for rank 3, the append lands first: the clear is REFUSED',
  notLoaded:
    "record(), compact() and clear() before the load resolved reject 'not loaded', also while the load reads",
  oneTurn:
    'records submitted in one synchronous turn share a batch and an empty group joins it; one submitted while a batch is out goes in the next',
  sizeBound:
    'with compaction triggered above two kept batches, five appends in a row: no stored tail holds more than three batches',
  afterEnding:
    'clear() and compact() on an ended instance reject with its reason and issue nothing, so does record() after close(); durable() keeps the last stored tip, failed() the reason',
  clearAfterSize:
    "with the size trigger at 2: appends 1 and 2, append 3 in the store's hands, clear(), 3 STORED: the next call is the clear batch, no compaction",
  clearNotHeldUp:
    'the same, and a snapshot claim, if one were issued, answered UNKNOWN: the record and the clear resolve, and the wipe is stored',
  compactNothingAbove:
    'the snapshot above the log at a load, then compact() on the loader resolves without a store call and its append is over [3]',
  compactFirst:
    "compact() and record() both wait behind an append in the store's hands: the snapshot claim at 2 goes first, then the append over [3]",
  loadQuiet:
    'a writer with no size trigger stores the tail [1, 2, 3, 4]; the next writer, its trigger at 2, loads it and is not called: it issues nothing, ever',
  sizeAtLoad:
    'the same load, then one record(): the snapshot claim at 4 goes first, then the append over [5]; nothing goes out between the load and the record()',
  loadThenClear:
    'the same load, then clear(): the clear batch [clear 5] goes out alone, with no snapshot claim',
  loadThenClose: 'the same load, then close(): nothing is issued',
  instanceRead:
    'instance() is read before the load, is the instance in the tip after its first stored batch, and differs between two instances over one store',
  clearRejectsQueued:
    "clear() with an append in the store's hands, a queued group and a waiting compaction: the queued ones reject 'cleared', the one in the store's hands resolves by its answer, the clear batch goes next",
  emptyAlone:
    'an empty group on an idle journal goes out as an empty batch and resolves when it is STORED',
  clearAtOne:
    'a clear of the empty journal at 1; the next writer loads it, compacts at 1 naming the clearing writer, appends 2 and compacts at 2',
  exhausted:
    "a sequence number at its limit: the append past it is not issued, the instance ends 'exhausted', and clear() rejects with that reason",
  clearOverSnapshot:
    'a load whose log read is the bare [clear 6] while the snapshot is at 1, five below: it holds the initial state at 6, and the next append goes over [clear 6, 7]',
  splitStep:
    'the next call is a step of its own: records submitted between an answer and the next step share one batch, and close() in that gap issues the one append',
  handoverOne:
    "record(); close() in one turn on an idle loaded writer: the append at 1 goes out inside close(), its group rejects 'closed', the claim lands STORED unheard, and a fresh load holds the record",
  handoverTwo:
    "the same with two groups in the turn: one append holding both, in order, both reject 'closed'",
  handoverRefused:
    "the same where another writer took rank 1 first: the handed-over claim is REFUSED after the close, nobody is told, failed() stays none, and the other writer's chain is whole",
  handoverLost:
    'the same where the handed-over claim never lands: nothing is stored and a fresh load is empty',
  handoverClear:
    "clear(); close() in one turn: the clear batch goes out inside close(), its promise rejects 'closed', and a fresh load is empty",
  handoverRecordClear:
    "record(); clear(); close() in one turn: the group rejects 'cleared', the clear batch alone goes out inside close()",
  closeBehindSnapshot:
    "close() with a snapshot claim out and a group queued: the append over the untrimmed tail goes out inside close() beside it, the compaction and the group reject 'closed'; the snapshot lands STORED first, then the append",
  closeSkipsCompaction:
    "compact(); record(); close() in one turn on an idle writer: the append goes out inside close(), no snapshot claim, the compaction rejects 'closed'",
  closeOverTrigger:
    'a load over a tail above the trigger, then record(); close() in one turn: the append over the whole tail, untrimmed, and no snapshot claim',
  closeDuringLoad:
    "close() with the load's second read out: nothing is issued, the load rejects 'closed'",
  closeBehindClear:
    "close() with the clear batch out: nothing is issued, the clear rejects 'closed', the clear batch still lands",
  closeAfterMoved:
    "close() after the writer ended 'moved' with a group queued: nothing is issued",
  closeAfterUnknown:
    'close() after the writer ended by an UNKNOWN answer with a group queued: nothing is issued',
  closeTwoBelowLimit:
    'the sequence limit at 4, the tip at 2: record(); close() hands over the append at 3',
  closeAtLimit:
    "the sequence limit at 4, the tip at 4: record(); close() issues nothing, the group rejects 'closed', failed() stays none",
  besideSnapAfter:
    'the same, the append lands STORED first and the snapshot after it',
  besideSnapRefused:
    "the same, another writer's snapshot at the same number landed first: the snapshot claim is REFUSED, the append is STORED",
  besideSnapNever:
    'the same, the snapshot claim never lands: the append is STORED over the untrimmed tail',
  besideSnapAppendRefused:
    'the same, another writer took the rank of the append: the snapshot is STORED, the append REFUSED, and nobody is told',
  clearBesideSnap:
    "close() with a snapshot claim out and a clear waiting: the clear batch goes out inside close() beside it, both promises reject 'closed'; the snapshot lands STORED first, then the clear",
  clearBesideSnapAfter:
    'the same, the clear lands first and the snapshot after it',
  clearBesideSnapRefused:
    "the same, another writer's snapshot at the same number landed first: the snapshot claim is REFUSED, the clear is STORED",
  clearBesideSnapNever:
    'the same, the snapshot claim never lands: the clear is STORED',
  clearBesideSnapAppendRefused:
    'the same, another writer took the rank of the clear: the snapshot is STORED, the clear REFUSED and nothing is wiped',
  handoverEmpty:
    "an empty group; close() in one turn: the empty batch at 1 goes out inside close(), the group rejects 'closed'",
  handoverTrimmed:
    'A appends 1 and 2 and compacts at 2, answered STORED; record(3); close(): the append goes over [3], trimmed as the next append would be',
  handoverClearBehind:
    "split world: a clear waits behind A's append of 2; the append is answered STORED; close() before A's next step hands over the clear batch [clear 3]",
  raceAppendHanded:
    "A record(2); close() hands over the append at 1; B loads the empty journal before it lands and appends at 1; the hand-over lands first: B is REFUSED and ends 'moved', A's group rejects 'closed'",
  raceAppendSuccessor:
    "the same, B's append lands first: B is STORED, the hand-over is REFUSED and nobody is told",
  raceClearHanded:
    "A appends 1; clear(); close() hands over [clear 2]; B loads at 1 before it lands and appends at 2; the clear lands first: B's stale append is REFUSED, B ends 'moved', the journal is empty",
  raceClearSuccessor:
    "the same, B's append lands first: B is STORED, the clear is REFUSED and wipes nothing",
  bigRanks:
    'a store seeded with its chain at 2^31 - 1: A appends at 2^31, compacts there, appends again and clears; B loads the clear and appends: the chain goes on',
  secondReadFails:
    "A appends 1 with no snapshot ever written; B's log read succeeds and its snapshot read fails: B's load rejects 'unreadable' and B writes nothing",
  refusedByHigher:
    'A appends 1 and 2; B loads at 2, appends 3 and compacts at 3; stale A compacts at 2 and is REFUSED by the higher snapshot, then its append at 3 is REFUSED',
  strandedBehind:
    "A's append is never answered and a group is queued behind it; B loads, records, and its own call is never answered: exactly the promises behind each instance's own unanswered claim stay pending",
} as const;
type PinName = keyof typeof P;

const PINS: Record<PinName, (cfg: Cfg) => Promise<Pinned>> = {
  async staleLive(cfg) {
    const w = new World(cfg);
    const a = w.open();
    const b = w.open();
    await loadNow(w, a);
    await loadNow(w, b);
    const ga = a.record([1]);
    await append(w, b, [11]);
    await append(w, b, [12]);
    await compactNow(w, b);
    await append(w, b, [13]);
    await w.tick(a);
    const ca = callOf(w, a);
    await go(w, ca);
    return await done(w, { ga }, { ca });
  },
  async raceCompaction(cfg) {
    const w = new World(cfg);
    const b = w.open();
    await loadNow(w, b);
    await append(w, b, [1]);
    await append(w, b, [2]);
    const l = w.open();
    l.load();
    await go(w, callOf(w, l));
    await compactNow(w, b);
    await append(w, b, [3]);
    await go(w, callOf(w, l));
    return await done(w, { l: 'L' + l.id });
  },
  async together(cfg) {
    const w = new World(cfg);
    const a = w.open();
    const b = w.open();
    await loadNow(w, a);
    await loadNow(w, b);
    const ga = a.record([1]);
    await append(w, b, [11]);
    await append(w, b, [12]);
    const l = w.open();
    l.load();
    await go(w, callOf(w, l));
    await compactNow(w, b);
    await append(w, b, [13]);
    await w.tick(a);
    await go(w, callOf(w, a));
    await go(w, callOf(w, l));
    return await done(w, { ga, l: 'L' + l.id });
  },
  async snapAboveLog(cfg) {
    const w = new World(cfg);
    const b = w.open();
    await loadNow(w, b);
    await append(w, b, [1]);
    const l = w.open();
    l.load();
    await go(w, callOf(w, l));
    await append(w, b, [2]);
    await compactNow(w, b);
    await b.close();
    await go(w, callOf(w, l));
    const gl = await append(w, l, [3]);
    return await done(
      w,
      { gl, l: 'L' + l.id },
      { cl: claimsBy(w, l)[0] ?? null },
    );
  },
  async deadNoAdvance(cfg) {
    const { w, c } = await deadWithTrimmedAppend(cfg);
    if (c) w.land(c);
    return await done(w, {}, { c });
  },
  async deadAfterAdvance(cfg) {
    const { w, c } = await deadWithTrimmedAppend(cfg);
    const b = w.open();
    await loadNow(w, b);
    await append(w, b, [30]);
    await append(w, b, [31]);
    if (c) w.land(c);
    return await done(w, {}, { c });
  },
  async deadWins(cfg) {
    const { w, c } = await deadWithTrimmedAppend(cfg);
    const b = w.open();
    await loadNow(w, b);
    if (c) w.land(c);
    const gb = await append(w, b, [30]);
    return await done(w, { gb }, { c });
  },
  async bareClear(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    const x = a.clear();
    await w.tick(a);
    const c = callOf(w, a);
    w.crash(a);
    const b = w.open();
    await loadNow(w, b);
    const gb = await append(w, b, [30]);
    if (c) w.land(c);
    return await done(w, { x, gb }, { c });
  },
  async handOver(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    const ka = a.compact();
    await w.tick(a);
    const ca = callOf(w, a);
    await a.close();
    const b = w.open();
    await loadNow(w, b);
    const kb = b.compact();
    await w.tick(b);
    const cb = callOf(w, b);
    if (ca) w.land(ca);
    await go(w, cb);
    const gb = await append(w, b, [3]);
    return await done(
      w,
      { ka, kb, gb },
      { ca, cb, next: claimsBy(w, b).at(-1) ?? null },
    );
  },
  async twoFromOneLoad(cfg) {
    const w = new World(cfg);
    const a = w.open();
    const b = w.open();
    await loadNow(w, a);
    await loadNow(w, b);
    const ga = a.record([1]);
    const gb = b.record([2]);
    await w.tick(a);
    await w.tick(b);
    const ca = callOf(w, a);
    const cb = callOf(w, b);
    await go(w, ca);
    await go(w, cb);
    const ga2 = await append(w, a, [3]);
    const gb2 = b.record([4]);
    return await done(w, { ga, gb, ga2, gb2 }, { ca, cb });
  },
  async tookEffect(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    const g = a.record([1]);
    await w.tick(a);
    const c = callOf(w, a);
    if (c) {
      w.land(c);
      await w.answer(c, 'unknown', 'disk full');
    }
    const g2 = a.record([2]);
    const failed = a.failed() ?? 'none';
    return await done(w, { g, g2, failed });
  },
  async neverAnswers(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    const g1 = a.record([1]);
    await w.tick(a);
    const c = callOf(w, a);
    if (c) {
      c.silent = true;
      w.land(c);
    }
    const g2 = a.record([2]);
    const g3 = a.record([3]);
    const k = a.compact();
    await w.tick(a);
    return await done(w, { g1, g2, g3, k }, { c });
  },
  async staleSnapshot(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    a.compact();
    await w.tick(a);
    const cs = callOf(w, a);
    w.crash(a);
    const b = w.open();
    await loadNow(w, b);
    await append(w, b, [2]);
    await append(w, b, [3]);
    await compactNow(w, b);
    await append(w, b, [4]);
    if (cs) w.land(cs);
    return await done(w, {}, { cs });
  },
  async trimWaits(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    const k = a.compact();
    await w.tick(a);
    const cs = callOf(w, a);
    const g = a.record([2]);
    await w.tick(a);
    const c2 =
      w.calls.find((c) => c.inst === a.id && c.key === LOG && c.rank === 2) ??
      null;
    await go(w, c2);
    if (cs) {
      cs.dropped = true;
      await w.answer(cs, 'unknown', 'snapshot lost');
    }
    return await done(w, { k, g }, { c2 });
  },
  async unknownSnapshot(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    const k = a.compact();
    await w.tick(a);
    const cs = callOf(w, a);
    const k2 = a.compact();
    if (cs) {
      cs.dropped = true;
      await w.answer(cs, 'unknown', 'io');
    }
    const g = await append(w, a, [2]);
    return await done(w, { k, k2, g });
  },
  async snapFromStored(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    const g = a.record([2]);
    await w.tick(a);
    const c2 = callOf(w, a);
    const k = a.compact();
    await go(
      w,
      w.calls.find(
        (c) => c.inst === a.id && c.key === SNAP && c.kind !== 'get',
      ) ?? null,
    );
    if (c2) {
      c2.dropped = true;
      await w.answer(c2, 'unknown', 'io');
    }
    return await done(w, { g, k });
  },
  async failedThenLands(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    const g = a.record([1]);
    await w.tick(a);
    const c = callOf(w, a);
    if (c) await w.answer(c, 'unknown', 'io');
    const at = outcome(w, g);
    await a.close();
    if (c) w.land(c);
    return await done(w, { g, at }, { c });
  },
  async closeQueued(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    const g1 = a.record([1]);
    await w.tick(a);
    const c1 = callOf(w, a);
    const g2 = a.record([2]);
    await a.close();
    await go(w, c1);
    await w.tick(a);
    w.probe(a);
    return await done(
      w,
      {
        g1,
        g2,
        durable: JSON.stringify(a.durable()),
        failed: a.failed() ?? 'none',
      },
      { c1 },
    );
  },
  async keepsClear(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    const x = a.clear();
    await w.tick(a);
    await go(w, callOf(w, a));
    const b = w.open();
    await loadNow(w, b);
    const gb = await append(w, b, [4]);
    return await done(
      w,
      { x, gb, l: 'L' + b.id },
      { cb: claimsBy(w, b)[0] ?? null },
    );
  },
  async sizeBound(cfg) {
    const w = new World({ ...cfg, trigger: 2 });
    const a = w.open();
    await loadNow(w, a);
    for (let r = 1; r <= 5; r++) {
      await append(w, a, [r]);
      for (let c = callOf(w, a); c; c = callOf(w, a)) await go(w, c);
    }
    return await done(w);
  },
  clearFirst: async (cfg) => await race(cfg, 'clear'),
  appendFirst: async (cfg) => await race(cfg, 'append'),
  async notLoaded(cfg) {
    const w = new World(cfg);
    const a = w.open();
    const g0 = a.record([1]);
    a.load();
    const g1 = a.record([2]);
    const k = a.compact();
    const x = a.clear();
    for (let c = callOf(w, a); c && c.kind === 'get'; c = callOf(w, a))
      await w.read(c);
    const g2 = await append(w, a, [3]);
    return await done(w, { g0, g1, k, x, g2 });
  },
  async oneTurn(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    const g1 = a.record([1]);
    const ge = a.record([]);
    const g2 = a.record([2, 3]);
    await w.tick(a);
    const c1 = callOf(w, a);
    const g3 = a.record([4]);
    await go(w, c1);
    const c2 = callOf(w, a);
    await go(w, c2);
    return await done(w, { g1, ge, g2, g3 }, { c1, c2 });
  },
  async afterEnding(cfg) {
    const w = new World(cfg);
    const a = w.open();
    const b = w.open();
    await loadNow(w, a);
    await loadNow(w, b);
    await append(w, a, [1]);
    const gb = await append(w, b, [2]);
    const before = claimsBy(w, b).length;
    const xb = b.clear();
    const kb = b.compact();
    await w.tick(b);
    w.probe(a);
    w.probe(b);
    const after = claimsBy(w, b).length;
    return await done(w, {
      gb,
      xb,
      kb,
      issued: String(after - before),
      durableA: JSON.stringify(a.durable()),
      durableB: JSON.stringify(b.durable()),
      failedB: b.failed() ?? 'none',
      gb3: (await b.close(), b.record([5])),
    });
  },
  clearAfterSize: async (cfg) => await clearAfterSize(cfg, 'stored'),
  clearNotHeldUp: async (cfg) => await clearAfterSize(cfg, 'unknown'),
  async compactNothingAbove(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    const l = w.open();
    l.load();
    await go(w, callOf(w, l));
    await append(w, a, [2]);
    await compactNow(w, a);
    await go(w, callOf(w, l));
    const before = claimsBy(w, l).length;
    const k = l.compact();
    await w.tick(l);
    await go(w, callOf(w, l));
    const issued = String(claimsBy(w, l).length - before);
    const g = await append(w, l, [3]);
    return await done(
      w,
      { k, g, issued },
      { cl: claimsBy(w, l).at(-1) ?? null },
    );
  },
  async compactFirst(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    const g2 = a.record([2]);
    await w.tick(a);
    const c2 = callOf(w, a);
    const k = a.compact();
    const g3 = a.record([3]);
    await go(w, c2);
    const next = callOf(w, a);
    await go(w, next);
    const last = callOf(w, a);
    await go(w, last);
    return await done(w, { g2, k, g3 }, { next, last });
  },
  async loadQuiet(cfg) {
    const { w, b } = await loadOverLongTail(cfg);
    await w.tick(b);
    return await done(w, { issued: String(claimsBy(w, b).length) });
  },
  async sizeAtLoad(cfg) {
    const { w, b } = await loadOverLongTail(cfg);
    await w.tick(b);
    const before = String(claimsBy(w, b).length);
    const gb = b.record([5]);
    await w.tick(b);
    for (let c = callOf(w, b); c; c = callOf(w, b)) await go(w, c);
    const order = claimsBy(w, b)
      .map((c) => `${c.key === SNAP ? 'snapshot' : 'append'} ${c.rank}`)
      .join(',');
    return await done(
      w,
      { gb, before, order },
      {
        cb:
          claimsBy(w, b)
            .filter((c) => c.key === LOG)
            .at(-1) ?? null,
      },
    );
  },
  async loadThenClear(cfg) {
    const { w, b } = await loadOverLongTail(cfg);
    const x = b.clear();
    await w.tick(b);
    for (let c = callOf(w, b); c; c = callOf(w, b)) await go(w, c);
    const order = claimsBy(w, b)
      .map((c) => `${c.key === SNAP ? 'snapshot' : 'append'} ${c.rank}`)
      .join(',');
    return await done(
      w,
      { x, order },
      { cx: claimsBy(w, b).find((c) => c.key === LOG) ?? null },
    );
  },
  async loadThenClose(cfg) {
    const { w, b } = await loadOverLongTail(cfg);
    await b.close();
    await w.tick(b);
    return await done(w, { issued: String(claimsBy(w, b).length) });
  },
  async instanceRead(cfg) {
    const w = new World(cfg);
    const a = w.open();
    const b = w.open();
    const early = [a.instance(), b.instance()];
    await loadNow(w, a);
    const ga = await append(w, a, [1]);
    const tipA = w.store.get(LOG);
    await loadNow(w, b);
    const gb = await append(w, b, [2]);
    return await done(w, {
      ga,
      gb,
      a: early[0],
      b: early[1],
      tip: oBatches(tipA?.value)?.at(-1)?.inst ?? '',
      lb: 'L' + b.id,
    });
  },
  async clearRejectsQueued(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    const g1 = a.record([2]);
    await w.tick(a);
    const c1 = callOf(w, a);
    const g2 = a.record([3]);
    const k = a.compact();
    const x = a.clear();
    const g3 = a.record([4]);
    await go(w, c1);
    const next = callOf(w, a);
    await go(w, next);
    return await done(w, { g1, g2, k, x, g3 }, { next });
  },
  async emptyAlone(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    const ge = a.record([]);
    await w.tick(a);
    const c = callOf(w, a);
    await go(w, c);
    return await done(w, { ge }, { c });
  },
  async clearAtOne(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    const x = a.clear();
    await w.tick(a);
    await go(w, callOf(w, a));
    const b = w.open();
    await loadNow(w, b);
    const k1 = await compactNow(w, b);
    const g = await append(w, b, [5]);
    const k2 = await compactNow(w, b);
    return await done(w, { x, k1, g, k2, l: 'L' + b.id });
  },
  async exhausted(cfg) {
    const w = new World(cfg);
    w.seed(SEQ_MAX - 2);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    const g = a.record([3]);
    await w.tick(a);
    const issued = String(claimsBy(w, a).filter((c) => c.key === LOG).length);
    const x = a.clear();
    w.probe(a);
    return await done(w, { g, x, issued, failed: a.failed() ?? 'none' });
  },
  async clearOverSnapshot(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await compactNow(w, a);
    for (const r of [2, 3, 4, 5]) await append(w, a, [r]);
    a.clear();
    await w.tick(a);
    const cx = callOf(w, a);
    await go(w, cx);
    const b = w.open();
    await loadNow(w, b);
    const gb = await append(w, b, [7]);
    return await done(
      w,
      { gb, l: 'L' + b.id },
      { cx, cb: claimsBy(w, b).at(-1) ?? null },
    );
  },
  async splitStep(cfg) {
    const w = new World(cfg);
    w.split = true;
    const count = (j: Journal) => w.calls.filter((c) => c.inst === j.id).length;
    const a = w.open();
    a.load();
    await go(w, callOf(w, a));
    const afterRead = String(count(a));
    await w.tick(a);
    await go(w, callOf(w, a));
    const g1 = a.record([1]);
    await w.tick(a);
    const c1 = callOf(w, a);
    const g2 = a.record([2]);
    await go(w, c1);
    const afterStored = String(count(a));
    const g3 = a.record([3]);
    await w.tick(a);
    const c2 = callOf(w, a);
    await go(w, c2);
    const b = w.open();
    b.load();
    await go(w, callOf(w, b));
    await w.tick(b);
    await go(w, callOf(w, b));
    const gb = b.record([8]);
    await w.tick(b);
    const cb = callOf(w, b);
    const gb2 = b.record([9]);
    await go(w, cb);
    const mark = String(w.log.length);
    await b.close();
    await w.tick(b);
    const ch = callOf(w, b);
    await go(w, ch);
    return await done(
      w,
      {
        afterRead,
        afterStored,
        g1,
        g2,
        g3,
        gb,
        gb2,
        mark,
        bCalls: String(count(b)),
      },
      { c2, cb, ch },
    );
  },
  async bigRanks(cfg) {
    return await highRanks(cfg, 2 ** 31 - 1);
  },
  async secondReadFails(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    const b = w.open();
    b.load();
    const logRead = callOf(w, b);
    if (logRead) await w.read(logRead);
    const snapRead = callOf(w, b);
    if (snapRead) await w.failRead(snapRead, 'disk gone');
    const gb = b.record([2]);
    const kb = b.compact();
    const xb = b.clear();
    await w.tick(b);
    return await done(
      w,
      { l: 'L' + b.id, gb, kb, xb },
      { logRead, snapRead, after: claimsBy(w, b).at(-1) ?? null },
    );
  },
  async refusedByHigher(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    const b = w.open();
    await loadNow(w, b);
    await append(w, b, [3]);
    await compactNow(w, b);
    const ka = a.compact();
    await w.tick(a);
    const ca = callOf(w, a);
    await go(w, ca);
    const ga = await append(w, a, [4]);
    return await done(
      w,
      { ka, ga },
      { ca, next: claimsBy(w, a).at(-1) ?? null },
    );
  },
  async strandedBehind(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    const ga1 = a.record([1]);
    await w.tick(a);
    const ca = callOf(w, a);
    if (ca) {
      ca.silent = true;
      w.land(ca);
    }
    const ga2 = a.record([2]);
    const b = w.open();
    await loadNow(w, b);
    const gb = b.record([3]);
    await w.tick(b);
    const cb = callOf(w, b);
    if (cb) {
      cb.silent = true;
      cb.dropped = true;
    }
    return await done(w, { ga1, ga2, gb }, { ca, cb });
  },
  handoverOne: async (cfg) =>
    await closeTurn(cfg, async (a) => {
      const g = a.record([1]);
      await a.close();
      return { g };
    }),
  handoverTwo: async (cfg) =>
    await closeTurn(cfg, async (a) => {
      const g1 = a.record([1]);
      const g2 = a.record([2, 3]);
      await a.close();
      return { g1, g2 };
    }),
  handoverRefused: async (cfg) =>
    await closeTurn(
      cfg,
      async (a) => {
        const g = a.record([1]);
        await a.close();
        return { g };
      },
      { rival: true },
    ),
  handoverLost: async (cfg) =>
    await closeTurn(
      cfg,
      async (a) => {
        const g = a.record([1]);
        await a.close();
        return { g };
      },
      { never: true },
    ),
  handoverClear: async (cfg) =>
    await closeTurn(
      cfg,
      async (a) => {
        const x = a.clear();
        await a.close();
        return { x };
      },
      { prior: [1] },
    ),
  handoverRecordClear: async (cfg) =>
    await closeTurn(
      cfg,
      async (a) => {
        const g = a.record([2]);
        const x = a.clear();
        await a.close();
        return { g, x };
      },
      { prior: [1] },
    ),
  closeSkipsCompaction: async (cfg) =>
    await closeTurn(
      cfg,
      async (a) => {
        const k = a.compact();
        const g = a.record([2]);
        await a.close();
        return { k, g };
      },
      { prior: [1] },
    ),
  closeBehindSnapshot: (cfg) => besideSnapshot(cfg, 'first', false),
  besideSnapAfter: (cfg) => besideSnapshot(cfg, 'after', false),
  besideSnapRefused: (cfg) => besideSnapshot(cfg, 'refused', false),
  besideSnapNever: (cfg) => besideSnapshot(cfg, 'never', false),
  besideSnapAppendRefused: (cfg) => besideSnapshot(cfg, 'rank', false),
  clearBesideSnap: (cfg) => besideSnapshot(cfg, 'first', true),
  clearBesideSnapAfter: (cfg) => besideSnapshot(cfg, 'after', true),
  clearBesideSnapRefused: (cfg) => besideSnapshot(cfg, 'refused', true),
  clearBesideSnapNever: (cfg) => besideSnapshot(cfg, 'never', true),
  clearBesideSnapAppendRefused: (cfg) => besideSnapshot(cfg, 'rank', true),
  handoverEmpty: async (cfg) =>
    await closeTurn(cfg, async (a) => {
      const g = a.record([]);
      await a.close();
      return { g };
    }),
  async handoverTrimmed(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    const k = await compactNow(w, a);
    const mark = String(w.log.length);
    const g = a.record([3]);
    await a.close();
    const c = logCallOf(w, a);
    await go(w, c);
    return await done(w, { k, g, mark }, { c });
  },
  async handoverClearBehind(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    w.split = true;
    await append(w, a, [1]);
    await w.tick(a);
    const g = a.record([2]);
    await w.tick(a);
    const c2 = callOf(w, a);
    const x = a.clear();
    await go(w, c2);
    const mark = String(w.log.length);
    await a.close();
    const cx = logCallOf(w, a);
    await go(w, cx);
    return await done(w, { g, x, mark }, { cx });
  },
  raceAppendHanded: (cfg) => successorRace(cfg, 'append', 'handed'),
  raceAppendSuccessor: (cfg) => successorRace(cfg, 'append', 'successor'),
  raceClearHanded: (cfg) => successorRace(cfg, 'clear', 'handed'),
  raceClearSuccessor: (cfg) => successorRace(cfg, 'clear', 'successor'),
  async closeOverTrigger(cfg) {
    const { w, b } = await loadOverLongTail(cfg);
    const mark = String(w.log.length);
    const g = b.record([5]);
    await b.close();
    await w.tick(b);
    const c = callOf(w, b);
    await go(w, c);
    return await done(w, { g, mark }, { c });
  },
  async closeDuringLoad(cfg) {
    const w = new World(cfg);
    const a = w.open();
    a.load();
    await go(w, callOf(w, a));
    const read = callOf(w, a);
    const mark = String(w.log.length);
    await a.close();
    await go(w, read);
    return await done(w, { l: 'L' + a.id, mark });
  },
  async closeBehindClear(cfg) {
    const w = new World(cfg);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    const x = a.clear();
    await w.tick(a);
    const cx = callOf(w, a);
    const mark = String(w.log.length);
    await a.close();
    await go(w, cx);
    return await done(w, { x, mark }, { cx });
  },
  closeAfterMoved: (cfg) => closeAfterEnding(cfg, 'refused'),
  closeAfterUnknown: (cfg) => closeAfterEnding(cfg, 'unknown'),
  closeTwoBelowLimit: async (cfg) => await closeNearLimit(cfg, 2),
  closeAtLimit: async (cfg) => await closeNearLimit(cfg, 0),
};
/** A writer loads, appends `prior`, and in one turn runs `turn`; what it handed over then lands and is answered, or never lands. */
async function closeTurn(
  cfg: Cfg,
  turn: (a: Journal) => Promise<Record<string, string>>,
  o: { prior?: readonly Rec[]; never?: boolean; rival?: boolean } = {},
): Promise<Pinned> {
  const w = new World(cfg);
  const a = w.open();
  const b = o.rival ? w.open() : null;
  await loadNow(w, a);
  if (b) {
    await loadNow(w, b);
    await append(w, b, [50]);
  }
  for (const r of o.prior ?? []) await append(w, a, [r]);
  const mark = String(w.log.length);
  const h = await turn(a);
  await w.tick(a);
  const c = callOf(w, a);
  if (c && o.never) {
    c.dropped = true;
    c.silent = true;
  } else await go(w, c);
  w.probe(a);
  const durable = JSON.stringify(a.durable());
  return await done(
    w,
    { ...h, mark, durable, failed: a.failed() ?? 'none' },
    { c },
  );
}
/** A writer with a call out and a group queued behind it; the call is REFUSED by a rival's append, or answered UNKNOWN; then close(). */
async function closeAfterEnding(
  cfg: Cfg,
  how: 'refused' | 'unknown',
): Promise<Pinned> {
  const w = new World(cfg);
  const a = w.open();
  const b = w.open();
  await loadNow(w, a);
  await loadNow(w, b);
  if (how === 'refused') await append(w, b, [50]);
  const g1 = a.record([1]);
  await w.tick(a);
  const c = callOf(w, a);
  const g2 = a.record([2]);
  if (how === 'refused') await go(w, c);
  else if (c) {
    w.land(c);
    await w.answer(c, 'unknown', 'io');
  }
  const mark = String(w.log.length);
  await a.close();
  await w.tick(a);
  w.probe(a);
  return await done(w, { g1, g2, mark, failed: a.failed() ?? 'none' }, { c });
}
/** A writer appends 1 and its snapshot claim at 1 is out; a group queued (or a clear waiting); close(); then each call's fate. */
async function besideSnapshot(
  cfg: Cfg,
  ending: 'first' | 'after' | 'refused' | 'never' | 'rank',
  clear: boolean,
): Promise<Pinned> {
  const w = new World(cfg);
  const a = w.open();
  await loadNow(w, a);
  await append(w, a, [1]);
  const b = ending === 'refused' || ending === 'rank' ? w.open() : null;
  if (b) await loadNow(w, b);
  const k = a.compact();
  await w.tick(a);
  const cs = callOf(w, a);
  if (b && ending === 'refused') await compactNow(w, b);
  if (b && ending === 'rank') await append(w, b, [50]);
  const mark = String(w.log.length);
  const h: Record<string, string> = clear
    ? { x: a.clear() }
    : { g: a.record([2]) };
  await a.close();
  const ca = logCallOf(w, a);
  if (cs && ending === 'never') {
    cs.dropped = true;
    cs.silent = true;
  }
  if (ending === 'after') await go(w, ca);
  await go(w, cs);
  if (ending !== 'after') await go(w, ca);
  w.probe(a);
  return await done(
    w,
    { ...h, k, mark, failed: a.failed() ?? 'none' },
    { cs, ca },
  );
}
/** A hands over (an append of [2] at 1, or [clear 2] after appending 1); B loads before it lands, then claims the same rank. */
async function successorRace(
  cfg: Cfg,
  what: 'append' | 'clear',
  first: 'handed' | 'successor',
): Promise<Pinned> {
  const w = new World(cfg);
  const a = w.open();
  const b = w.open();
  await loadNow(w, a);
  if (what === 'clear') await append(w, a, [1]);
  const mark = String(w.log.length);
  const h: Record<string, string> =
    what === 'clear' ? { x: a.clear() } : { g: a.record([2]) };
  await a.close();
  const ca = logCallOf(w, a);
  await loadNow(w, b);
  const gb = b.record([5]);
  await w.tick(b);
  const cb = logCallOf(w, b);
  if (first === 'successor') await go(w, cb);
  await go(w, ca);
  if (first === 'handed') await go(w, cb);
  w.probe(a);
  w.probe(b);
  return await done(
    w,
    {
      ...h,
      gb,
      lb: 'L' + b.id,
      mark,
      failedA: a.failed() ?? 'none',
      failedB: b.failed() ?? 'none',
    },
    { ca, cb },
  );
}
/** The sequence limit at 4 and the tip `below` under it, then record(); close() in one turn. */
async function closeNearLimit(cfg: Cfg, below: number): Promise<Pinned> {
  const w = new World(cfg);
  w.seed(SEQ_MAX - 4);
  const a = w.open();
  await loadNow(w, a);
  for (let r = 1; r <= 4 - below; r++) await append(w, a, [r]);
  const mark = String(w.log.length);
  const g = a.record([9]);
  await a.close();
  await w.tick(a);
  const c = callOf(w, a);
  await go(w, c);
  w.probe(a);
  return await done(w, { g, mark, failed: a.failed() ?? 'none' }, { c });
}
/** The instance's events from the pin's mark on, short; promises by the names the pin gave them. */
function trace(p: Pinned, inst: string): string[] {
  const names = new Map(Object.entries(p.h).map(([k, v]) => [v, k]));
  const name = (hid: string) => names.get(hid) ?? hid;
  return p.w.log.slice(Number(p.h['mark'] ?? 0)).flatMap((e): string[] => {
    if (e.inst !== inst) return [];
    if (e.k === 'record' || e.k === 'compact' || e.k === 'clear')
      return [`${e.k} ${name(e.hid)}`];
    if (e.k === 'settle')
      return [`${name(e.hid)} ${e.ok ? 'resolved' : e.reason}`];
    if (e.k === 'land') return [`lands ${e.result}`];
    if (e.k === 'answer') return [`answered ${e.answer}`];
    if (e.k === 'probe' || e.k === 'open') return [];
    if (e.k !== 'issue') return [e.k];
    if (e.kind === 'get') return [`read ${e.key === LOG ? 'log' : 'snapshot'}`];
    if (e.key === SNAP) return [`snapshot ${e.rank}`];
    const bs = (e.value as { batches: Batch[] }).batches;
    const nb = bs[bs.length - 1];
    const seqs = bs.map((b) => (isClearBatch(b) ? `clear ${b.seq}` : b.seq));
    const holds = isClearBatch(nb) ? 'clear' : JSON.stringify(nb.records);
    return [`append ${e.rank} over [${seqs.join(', ')}] holding ${holds}`];
  });
}
/** A store seeded with its chain at `base`: A appends, compacts, appends and clears; B loads and appends. */
async function highRanks(cfg: Cfg, base: number): Promise<Pinned> {
  const w = new World(cfg);
  w.seed(base);
  const a = w.open();
  await loadNow(w, a);
  const g1 = await append(w, a, [1]);
  const k = await compactNow(w, a);
  const g2 = await append(w, a, [2]);
  const x = a.clear();
  await w.tick(a);
  await go(w, callOf(w, a));
  const b = w.open();
  await loadNow(w, b);
  const g3 = await append(w, b, [3]);
  return await done(w, { g1, k, g2, x, g3, l: 'L' + b.id, b: b.id });
}
/** A writer with no size trigger stores four batches and closes; the next writer, its trigger at 2, loads them. */
async function loadOverLongTail(cfg: Cfg) {
  const w = new World(cfg);
  const a = w.open(false, null);
  await loadNow(w, a);
  for (const r of [1, 2, 3, 4]) await append(w, a, [r]);
  await a.close();
  const b = w.open(false, 2);
  await loadNow(w, b);
  return { w, b };
}
async function clearAfterSize(
  cfg: Cfg,
  snapAnswer: 'stored' | 'unknown',
): Promise<Pinned> {
  const w = new World({ ...cfg, trigger: 2 });
  const a = w.open();
  await loadNow(w, a);
  await append(w, a, [1]);
  await append(w, a, [2]);
  const g = a.record([3]);
  await w.tick(a);
  const inHands = callOf(w, a);
  const before = claimsBy(w, a).length;
  const x = a.clear();
  await go(w, inHands);
  const snap =
    claimsBy(w, a)
      .slice(before)
      .find((c) => c.key === SNAP) ?? null;
  if (snap) {
    w.land(snap);
    if (snapAnswer === 'unknown') await w.answer(snap, 'unknown', 'io');
    else await answerTruth(w, snap);
  }
  const cx = logCallOf(w, a);
  await go(w, cx);
  const clearTail = tailSeqs(cx).join(',');
  const after = claimsBy(w, a)
    .slice(before)
    .map((c) => {
      const nb = newestBatch(c);
      return c.key === SNAP
        ? 'snapshot'
        : nb && isClearBatch(nb)
          ? 'clear'
          : 'append';
    })
    .join(',');
  return await done(w, { g, x, after, clearTail });
}
async function race(cfg: Cfg, first: 'clear' | 'append'): Promise<Pinned> {
  const w = new World(cfg);
  const a = w.open();
  await loadNow(w, a);
  await append(w, a, [1]);
  await append(w, a, [2]);
  const b = w.open();
  await loadNow(w, b);
  const x = a.clear();
  await w.tick(a);
  const cx = callOf(w, a);
  const gb = b.record([30]);
  await w.tick(b);
  const cb = callOf(w, b);
  if (first === 'clear') {
    await go(w, cx);
    await go(w, cb);
  } else {
    await go(w, cb);
    await go(w, cx);
  }
  return await done(w, { x, gb }, { cx, cb });
}

const red = (p: Pinned) => check(p.w).text();
// ---- end of model lines 3472-4783 ----

// ---- model lines 4796-6600: the tests: smoke, properties, reach, pins, combinations, the attempts to break the format (async; the reach and combination tests compute inside their test; the library's traces where its next call goes out in the answer's step or a rejection at an API call is stamped late: seams) ----
// ---------------------------------------------------------------------------------------------

describe('IMPL journal claim: smoke', () => {
  it('records, lands, and a fresh instance loads them back in order', async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    const g1 = await append(w, a, [1, 2]);
    const g2 = await append(w, a, [3]);
    const p = await done(w);
    expect([outcome(w, g1), outcome(w, g2)]).toEqual(['resolved', 'resolved']);
    expect(p.fresh).toEqual({ state: [1, 2, 3], tip: { rank: 2, inst: a.id } });
    expect(red(p)).toEqual([]);
  });
});

describe('IMPL journal claim: properties over random schedules, no lock', () => {
  const NAMES: Record<Law, string> = {
    chain:
      '1 one chain: the stored appends have no gap and no repeat, and every load is the fold of a prefix of it',
    lost: '2 nothing stored is lost: a record resolved before a load began is in it, in order, unless a clear above it is',
    acked:
      '3 nothing is acknowledged that is not stored: a group resolves only after its batch is STORED, in order, whole',
    displaced:
      '4 a displaced writer stops: after a REFUSED append or an UNKNOWN, no call, no resolve, every promise rejects with the reason; none is left pending except behind a call never answered',
    snapshot:
      '5 every snapshot that ever sits in its key is the fold of the chain up to its rank',
    covered:
      '6 every tail that ever sits in the log key is consecutive, ends at its rank and starts within a snapshot that had landed when it was issued, or at a clear',
    readable: '7 no load fails, beside live writers, at any step',
    tip: '8 the loaded tip is the higher rank read, and every claim of the log is the tip + 1',
    compaction:
      '9 the next append trims exactly up to the snapshots answered STORED or REFUSED, never before; a refused snapshot claim does not end the instance; a compaction with nothing above the known snapshot makes no store call; a requested compaction goes before the next append',
    clear:
      '10 after a clear batch is STORED, every load begun afterwards holds only what came after it; between clear() and the issue of its clear batch the instance issues no call',
    close:
      '11 no call in a later step than close(), inside it at most one and only when the hand-over is due, one call at a time, and with the size trigger no tail an instance stores is longer than its trigger plus one batch, the handed-over one aside',
    carried:
      'the carried-over rules: one turn shares a batch, every queued group goes in the next batch, the reasons, durable() and failed(), and no promise settles twice',
    ranks:
      '13 the rank in each key only grows: every stored landing of the log key and of the snapshot key is above the rank the key held',
    quiet:
      "14 nothing unasked at a load: between the answer of a load's second read and the instance's first record(), compact(), clear() or close(), the instance issues no call",
    handover:
      '15 close() hands over: loaded, not ended, nothing out and something queued or a clear waiting, the call is issued inside close(), the append at tip + 1 of every queued group in order or the clear batch alone; when it lands STORED every load begun afterwards holds it',
  };
  for (const law of LAWS)
    it(`${NAMES[law]}`, async () => {
      for (const [name, sweepOf] of FAITHFUL) {
        const r = await sweepOf();
        expect(r.runs, name).toBeGreaterThan(250);
        expect(
          r.first.get(law) ?? 'holds',
          `${name}, over ${r.runs} schedules`,
        ).toBe('holds');
      }
    });
});

describe('IMPL journal claim: a hostile caller', () => {
  it('records are objects, and after every step the caller changes every record object and array it handed to record() and every state and tip it got back: every law holds over the default sweep', async () => {
    const before = Hostile.touched;
    const r = await sweep(CLEAN, { hostile: true });
    expect(r.runs).toBe(SEEDS);
    expect(Hostile.touched - before).toBeGreaterThan(SEEDS * 100);
    expect(Object.fromEntries(r.first)).toEqual({});
  });
});

const REACH: Readonly<Record<Shape, number>> = {
  twoAliveInterleaved: 315,
  refusedAppend: 621,
  refusedSnapshotRunning: 109,
  snapshotAboveLogAtLoad: 50,
  trimmedTail: 425,
  clearAtHead: 180,
  lateAppendAfterCrash: 86,
  lateSnapshotAfterCrash: 40,
  lateClearAfterCrash: 37,
  unknownTookEffect: 204,
  unknownLandsLater: 95,
  loadBetweenCompactionSteps: 89,
  threeInstances: 1314,
  neverAnswered: 204,
  refusedAfterTwoWriters: 7,
  neverLandsAfterTwoWriters: 25,
  clearThenCoveredAtLoad: 4,
  refusedByHigherThenAppends: 36,
  userCallBeforeNextIssue: 1204,
  otherStepBeforeNextIssue: 983,
  firstReadFails: 44,
  secondReadFails: 46,
  crossesInt32: 0,
  reachesLimit: 0,
  loadOverTrigger: 78,
  handoverStored: 293,
  handoverRefused: 94,
  handoverNeverLanded: 86,
  handoverClearStored: 56,
  handoverClearRefused: 46,
  handoverBesideSnapshotLandsFirst: 25,
  handoverBesideSnapshotLandsAfter: 4,
  handoverBesideSnapshotNeverLands: 16,
  raceHandedAppendWins: 12,
  raceSuccessorBeatsAppend: 15,
  raceHandedClearWins: 5,
  raceSuccessorBeatsClear: 18,
  closeBehindCall: 154,
};
/** Shapes that must also occur in one named sweep, above a minimum of their own. */
const REACH_IN: readonly (readonly [string, Shape, number])[] = [
  ['a crash at every step', 'snapshotAboveLogAtLoad', 4],
  [HIGH_SWEEP, 'crossesInt32', 99],
  [HIGH_SWEEP, 'reachesLimit', 18],
];
/** Shapes this runtime reaches more rarely than the model within 300 seeds; a test of its own reaches each over more. */
const RARE_HERE: Partial<Record<Shape, number>> = { lateClearAfterCrash: 0 };
const median = (xs: readonly number[]) =>
  [...xs].sort((p, q) => p - q)[Math.floor(xs.length / 2)] ?? 0;

describe('IMPL journal claim: the generator reaches every listed shape, each above a stated minimum', () => {
  const reach = async () => {
    const total = new Map<Shape, number>();
    const per: Record<string, Partial<Record<Shape, number>>> = {};
    for (const [name, sweepOf] of FAITHFUL) {
      const r = await sweepOf();
      per[name] = Object.fromEntries(r.reached);
      if (name === HIGH_SWEEP) continue;
      for (const [s, n] of r.reached) total.set(s, (total.get(s) ?? 0) + n);
    }
    return { total, per };
  };
  it('every shape over the faithful sweeps but the seeded one, each above its minimum', async () => {
    const { total } = await reach();
    const counts = SHAPES.map((s) => `${s} ${total.get(s) ?? 0}`).join(', ');
    expect(
      SHAPES.filter(
        (s) => (total.get(s) ?? 0) < (RARE_HERE[s] ?? REACH[s]),
      ).map((s) => `${s}: ${total.get(s) ?? 0} < ${RARE_HERE[s] ?? REACH[s]}`),
      counts,
    ).toEqual([]);
  });
  for (const [name, s, n] of REACH_IN)
    it(`${s} in "${name}" alone: at least ${n} runs`, async () => {
      const { per } = await reach();
      expect(per[name]?.[s] ?? 0).toBeGreaterThanOrEqual(n);
    });
  it('lateClearAfterCrash, reached more rarely here: over 4000 seeds of the random schedules, at least its minimum, and every law holds there', async () => {
    const r = await sweep(CLEAN, {}, 4000);
    expect(r.reached.get('lateClearAfterCrash') ?? 0).toBeGreaterThanOrEqual(
      REACH.lateClearAfterCrash,
    );
    expect(Object.fromEntries(r.first)).toEqual({});
  });
  it('the long runs: runs of 400 to 600 steps, a chain past 40', async () => {
    const long = await FAITHFUL[FAITHFUL.length - 1][1]();
    expect(
      Math.max(...long.depths),
      `${long.runs} runs, chain median ${median(long.depths)}, claims median ${median(long.claims)}`,
    ).toBeGreaterThan(40);
  });
});

describe('IMPL journal claim: pinned schedules', () => {
  it(P.staleLive, async () => {
    const p = await PINS.staleLive(CLEAN);
    expect(red(p)).toEqual([]);
    expect(outcome(p.w, p.h['ga'])).toBe('rejected: moved');
    expect(p.calls['ca']?.landed).toBe('refused');
    expect(p.fresh?.state).toEqual([11, 12, 13]);
    expect(
      tailSeqs(p.w.calls.find((c) => c.key === LOG && c.rank === 3)),
    ).toEqual([3]);
  });
  it(P.raceCompaction, async () => {
    const p = await PINS.raceCompaction(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.w.settled.get(p.h['l'])?.value).toEqual({
      state: [1, 2],
      tip: { rank: 2, inst: 'w1' },
    });
    expect(p.fresh?.state).toEqual([1, 2, 3]);
  });
  it(P.together, async () => {
    const p = await PINS.together(CLEAN);
    expect(red(p)).toEqual([]);
    expect(outcome(p.w, p.h['ga'])).toBe('rejected: moved');
    expect(loadedAs(p.w, p.h['l'])?.state).toEqual([11, 12]);
    expect(p.fresh?.state).toEqual([11, 12, 13]);
  });
  it(P.snapAboveLog, async () => {
    const p = await PINS.snapAboveLog(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.w.settled.get(p.h['l'])?.value).toEqual({
      state: [1, 2],
      tip: { rank: 2, inst: 'w1' },
    });
    expect(p.calls['cl']?.rank).toBe(3);
    expect(tailSeqs(p.calls['cl'])).toEqual([3]);
    expect(outcome(p.w, p.h['gl'])).toBe('resolved');
    expect(p.fresh?.state).toEqual([1, 2, 3]);
  });
  it(P.deadNoAdvance, async () => {
    const p = await PINS.deadNoAdvance(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.calls['c']?.landed).toBe('stored');
    expect(tailSeqs(p.calls['c'])).toEqual([3]);
    expect(p.fresh).toEqual({ state: [1, 2, 3], tip: { rank: 3, inst: 'w1' } });
  });
  it(P.deadAfterAdvance, async () => {
    const p = await PINS.deadAfterAdvance(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.calls['c']?.landed).toBe('refused');
    expect(p.fresh?.state).toEqual([1, 2, 30, 31]);
  });
  it(P.deadWins, async () => {
    const p = await PINS.deadWins(CLEAN);
    expect(red(p)).toEqual([]);
    expect(outcome(p.w, p.h['gb'])).toBe('rejected: moved');
    expect(p.fresh).toEqual({ state: [1, 2, 3], tip: { rank: 3, inst: 'w1' } });
  });
  it(P.bareClear, async () => {
    const p = await PINS.bareClear(CLEAN);
    expect(red(p)).toEqual([]);
    expect(outcome(p.w, p.h['gb'])).toBe('resolved');
    expect(p.calls['c']?.landed).toBe('refused');
    expect(p.fresh?.state).toEqual([1, 2, 30]);
  });
  it(P.handOver, async () => {
    const p = await PINS.handOver(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.calls['ca']?.landed).toBe('stored');
    expect(p.calls['cb']?.landed).toBe('refused');
    expect([
      outcome(p.w, p.h['ka']),
      outcome(p.w, p.h['kb']),
      outcome(p.w, p.h['gb']),
    ]).toEqual(['rejected: closed', 'resolved', 'resolved']);
    expect(tailSeqs(p.calls['next'])).toEqual([3]);
    expect(p.fresh?.state).toEqual([1, 2, 3]);
  });
  it(P.twoFromOneLoad, async () => {
    const p = await PINS.twoFromOneLoad(CLEAN);
    expect(red(p)).toEqual([]);
    expect(
      [p.h['ga'], p.h['ga2'], p.h['gb'], p.h['gb2']].map((h) =>
        outcome(p.w, h),
      ),
    ).toEqual(['resolved', 'resolved', 'rejected: moved', 'rejected: moved']);
    expect(p.fresh?.state).toEqual([1, 3]);
  });
  it(P.tookEffect, async () => {
    const p = await PINS.tookEffect(CLEAN);
    expect(red(p)).toEqual([]);
    expect([
      outcome(p.w, p.h['g']),
      outcome(p.w, p.h['g2']),
      p.h['failed'],
    ]).toEqual(['rejected: disk full', 'rejected: disk full', 'disk full']);
    expect(p.fresh?.state).toEqual([1]);
  });
  it(P.neverAnswers, async () => {
    const p = await PINS.neverAnswers(CLEAN);
    expect(red(p)).toEqual([]);
    expect(
      [p.h['g1'], p.h['g2'], p.h['g3'], p.h['k']].map((h) => outcome(p.w, h)),
    ).toEqual(['pending', 'pending', 'pending', 'pending']);
    expect(
      p.w.calls.filter(
        (c) => c.inst === 'w1' && c.id > (p.calls['c']?.id ?? 0),
      ),
    ).toEqual([]);
    expect(p.fresh?.state).toEqual([1]);
  });
  it(P.staleSnapshot, async () => {
    const p = await PINS.staleSnapshot(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.calls['cs']?.landed).toBe('refused');
    expect(p.fresh?.state).toEqual([1, 2, 3, 4]);
  });
  it(P.trimWaits, async () => {
    const p = await PINS.trimWaits(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.calls['c2']).toBeNull();
    expect([outcome(p.w, p.h['k']), outcome(p.w, p.h['g'])]).toEqual([
      'rejected: snapshot lost',
      'rejected: snapshot lost',
    ]);
    expect(p.fresh?.state).toEqual([1]);
  });
  it(P.unknownSnapshot, async () => {
    const p = await PINS.unknownSnapshot(CLEAN);
    expect(red(p)).toEqual([]);
    expect([p.h['k'], p.h['k2'], p.h['g']].map((h) => outcome(p.w, h))).toEqual(
      ['rejected: io', 'rejected: io', 'rejected: io'],
    );
    expect(p.fresh?.state).toEqual([1]);
  });
  it(P.snapFromStored, async () => {
    const p = await PINS.snapFromStored(CLEAN);
    expect(red(p)).toEqual([]);
    expect([outcome(p.w, p.h['g']), outcome(p.w, p.h['k'])]).toEqual([
      'rejected: io',
      'rejected: io',
    ]);
    expect(p.w.calls.filter((c) => c.key === SNAP && c.kind !== 'get')).toEqual(
      [],
    );
    expect(p.fresh?.state).toEqual([1]);
  });
  it(P.failedThenLands, async () => {
    const p = await PINS.failedThenLands(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.h['at']).toBe('rejected: io');
    expect(p.calls['c']?.landed).toBe('stored');
    expect(p.fresh?.state).toEqual([1]);
  });
  it(P.closeQueued, async () => {
    const p = await PINS.closeQueued(CLEAN);
    expect(red(p)).toEqual([]);
    expect([outcome(p.w, p.h['g1']), outcome(p.w, p.h['g2'])]).toEqual([
      'rejected: closed',
      'rejected: closed',
    ]);
    expect(p.calls['c1']?.landed).toBe('stored');
    expect(
      p.w.calls.filter((c) => c.inst === 'w1' && c.kind !== 'get').length,
    ).toBe(1);
    expect([JSON.parse(p.h['durable']), p.h['failed']]).toEqual([
      { rank: 0, inst: '' },
      'none',
    ]);
    expect(p.fresh?.state).toEqual([1]);
  });
  it(P.keepsClear, async () => {
    const p = await PINS.keepsClear(CLEAN);
    expect(red(p)).toEqual([]);
    expect(outcome(p.w, p.h['x'])).toBe('resolved');
    expect(loadedAs(p.w, p.h['l'])?.state).toEqual([]);
    expect(tailSeqs(p.calls['cb'])).toEqual([3, 4]);
    expect(p.fresh?.state).toEqual([4]);
  });
  it(P.sizeBound, async () => {
    const p = await PINS.sizeBound(CLEAN);
    expect(red(p)).toEqual([]);
    const tails = p.w.calls
      .filter((c) => c.key === LOG && c.landed === 'stored')
      .map(tailSeqs);
    expect(tails).toEqual([[1], [1, 2], [1, 2, 3], [4], [4, 5]]);
    expect(p.fresh?.state).toEqual([1, 2, 3, 4, 5]);
  });
  it(P.clearFirst, async () => {
    const p = await PINS.clearFirst(CLEAN);
    expect(red(p)).toEqual([]);
    expect([p.calls['cx']?.landed, p.calls['cb']?.landed]).toEqual([
      'stored',
      'refused',
    ]);
    expect([outcome(p.w, p.h['x']), outcome(p.w, p.h['gb'])]).toEqual([
      'resolved',
      'rejected: moved',
    ]);
    expect(p.fresh?.state).toEqual([]);
  });
  it(P.appendFirst, async () => {
    const p = await PINS.appendFirst(CLEAN);
    expect(red(p)).toEqual([]);
    expect([p.calls['cx']?.landed, p.calls['cb']?.landed]).toEqual([
      'refused',
      'stored',
    ]);
    expect([outcome(p.w, p.h['x']), outcome(p.w, p.h['gb'])]).toEqual([
      'rejected: moved',
      'resolved',
    ]);
    expect(p.fresh?.state).toEqual([1, 2, 30]);
  });
  it(P.notLoaded, async () => {
    const p = await PINS.notLoaded(CLEAN);
    expect(red(p)).toEqual([]);
    expect(
      [p.h['g0'], p.h['g1'], p.h['k'], p.h['x'], p.h['g2']].map((h) =>
        outcome(p.w, h),
      ),
    ).toEqual([
      'rejected: not loaded',
      'rejected: not loaded',
      'rejected: not loaded',
      'rejected: not loaded',
      'resolved',
    ]);
  });
  it(P.oneTurn, async () => {
    const p = await PINS.oneTurn(CLEAN);
    expect(red(p)).toEqual([]);
    expect(
      [p.h['g1'], p.h['ge'], p.h['g2'], p.h['g3']].map((h) => outcome(p.w, h)),
    ).toEqual(['resolved', 'resolved', 'resolved', 'resolved']);
    const newest = (c: Call | null) =>
      (c?.value as { batches?: Batch[] } | undefined)?.batches?.at(-1);
    expect(newest(p.calls['c1'])).toEqual({
      seq: 1,
      inst: 'w1',
      records: [1, 2, 3],
    });
    expect(newest(p.calls['c2'])).toEqual({ seq: 2, inst: 'w1', records: [4] });
  });
  it(P.afterEnding, async () => {
    const p = await PINS.afterEnding(CLEAN);
    expect(red(p)).toEqual([]);
    expect(
      [p.h['gb'], p.h['xb'], p.h['kb']].map((h) => outcome(p.w, h)),
    ).toEqual(['rejected: moved', 'rejected: moved', 'rejected: moved']);
    expect(p.h['issued']).toBe('0');
    expect(JSON.parse(p.h['durableA'])).toEqual({ rank: 1, inst: 'w1' });
    expect(JSON.parse(p.h['durableB'])).toEqual({ rank: 0, inst: '' });
    expect(p.h['failedB']).toBe('moved');
    expect(outcome(p.w, p.h['gb3'])).toBe('rejected: moved');
  });
  it(P.clearAfterSize, async () => {
    const p = await PINS.clearAfterSize(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.h['after']).toBe('clear');
    expect([outcome(p.w, p.h['g']), outcome(p.w, p.h['x'])]).toEqual([
      'resolved',
      'resolved',
    ]);
    expect(p.fresh?.state).toEqual([]);
  });
  it(P.clearNotHeldUp, async () => {
    const p = await PINS.clearNotHeldUp(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.h['after']).toBe('clear');
    expect([outcome(p.w, p.h['g']), outcome(p.w, p.h['x'])]).toEqual([
      'resolved',
      'resolved',
    ]);
    expect(p.fresh?.state).toEqual([]);
  });
  it(`${P.clearAfterSize}: the clear batch is claimed as a tail of itself, [clear 4], and no stored tail passes the trigger plus one`, async () => {
    const p = await PINS.clearAfterSize(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.h['clearTail']).toBe('4');
  });
  it("a clear that loses its rank to a stale writer's append over the tail from before it: the clear is REFUSED, rejects 'moved', and nothing is wiped", async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    const b = w.open();
    await loadNow(w, b);
    const x = a.clear();
    await w.tick(a);
    const cx = callOf(w, a);
    const gb = b.record([30]);
    await w.tick(b);
    const cb = callOf(w, b);
    await go(w, cb);
    await go(w, cx);
    const p = await done(w);
    expect(red(p)).toEqual([]);
    expect(tailSeqs(cx)).toEqual([3]);
    expect(tailSeqs(cb)).toEqual([1, 2, 3]);
    expect([cx?.landed, outcome(w, x), outcome(w, gb)]).toEqual([
      'refused',
      'rejected: moved',
      'resolved',
    ]);
    expect(p.fresh?.state).toEqual([1, 2, 30]);
  });
  it("a stale writer's append over the tail from before a clear lands after the clear: it is REFUSED by rank and the wipe stands", async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    const b = w.open();
    await loadNow(w, b);
    const x = a.clear();
    await w.tick(a);
    await go(w, callOf(w, a));
    const gb = await append(w, b, [30]);
    const p = await done(w);
    expect(red(p)).toEqual([]);
    expect([outcome(w, x), outcome(w, gb)]).toEqual([
      'resolved',
      'rejected: moved',
    ]);
    expect(p.fresh).toEqual({ state: [], tip: { rank: 3, inst: a.id } });
  });
  it('a load that read the log before the clear landed and finds no snapshot after it: it holds the prefix through 2, and its claim at 3 is REFUSED', async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    const l = w.open();
    l.load();
    await go(w, callOf(w, l));
    a.clear();
    await w.tick(a);
    await go(w, callOf(w, a));
    await go(w, callOf(w, l));
    const gl = await append(w, l, [9]);
    const p = await done(w);
    expect(red(p)).toEqual([]);
    expect(loadedAs(w, 'L' + l.id)).toEqual({
      state: [1, 2],
      tip: { rank: 2, inst: a.id },
    });
    expect(outcome(w, gl)).toBe('rejected: moved');
    expect(p.fresh?.state).toEqual([]);
  });
  it(P.clearOverSnapshot, async () => {
    const p = await PINS.clearOverSnapshot(CLEAN);
    expect(red(p)).toEqual([]);
    expect([tailSeqs(p.calls['cx']), p.w.store.get(SNAP)?.rank]).toEqual([
      [6],
      1,
    ]);
    expect(loadedAs(p.w, p.h['l'])).toEqual({
      state: [],
      tip: { rank: 6, inst: 'w1' },
    });
    expect([outcome(p.w, p.h['gb']), tailSeqs(p.calls['cb'])]).toEqual([
      'resolved',
      [6, 7],
    ]);
    expect(p.fresh?.state).toEqual([7]);
  });
  for (const fold of [APPEND, PREPEND])
    it(`a compaction right after a clear at 3: the snapshot at 3 is the initial state (${fold.name})`, async () => {
      const w = new World(cfgOf('none', { fold }));
      const a = w.open();
      await loadNow(w, a);
      await append(w, a, [1]);
      await append(w, a, [2]);
      a.clear();
      await w.tick(a);
      await go(w, callOf(w, a));
      const b = w.open();
      await loadNow(w, b);
      const k = await compactNow(w, b);
      const g = await append(w, b, [5]);
      const p = await done(w);
      expect(red(p)).toEqual([]);
      const snap = w.store.get(SNAP);
      expect([
        snap?.rank,
        (snap?.value as { state?: unknown } | undefined)?.state,
      ]).toEqual([3, fold.initial]);
      expect([
        outcome(w, k),
        outcome(w, g),
        tailSeqs(claimsBy(w, b).at(-1)),
      ]).toEqual(['resolved', 'resolved', [4]]);
      expect(p.fresh?.state).toEqual(fold.fold(fold.initial, 5));
    });
  it(P.compactNothingAbove, async () => {
    const p = await PINS.compactNothingAbove(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.h['issued']).toBe('0');
    expect([outcome(p.w, p.h['k']), outcome(p.w, p.h['g'])]).toEqual([
      'resolved',
      'resolved',
    ]);
    expect(tailSeqs(p.calls['cl'])).toEqual([3]);
    expect(p.fresh?.state).toEqual([1, 2, 3]);
  });
  it(P.compactFirst, async () => {
    const p = await PINS.compactFirst(CLEAN);
    expect(red(p)).toEqual([]);
    expect([p.calls['next']?.key, p.calls['next']?.rank]).toEqual([SNAP, 2]);
    expect([p.calls['last']?.key, p.calls['last']?.rank]).toEqual([LOG, 3]);
    expect(tailSeqs(p.calls['last'])).toEqual([3]);
    expect(
      [p.h['g2'], p.h['k'], p.h['g3']].map((h) => outcome(p.w, h)),
    ).toEqual(['resolved', 'resolved', 'resolved']);
    expect(p.fresh?.state).toEqual([1, 2, 3]);
  });
  it(P.loadQuiet, async () => {
    const p = await PINS.loadQuiet(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.h['issued']).toBe('0');
    expect(p.w.calls.filter((c) => c.inst === 'w2').map((c) => c.kind)).toEqual(
      ['get', 'get'],
    );
    expect(p.fresh).toEqual({
      state: [1, 2, 3, 4],
      tip: { rank: 4, inst: 'w1' },
    });
  });
  it(P.sizeAtLoad, async () => {
    const p = await PINS.sizeAtLoad(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.h['before']).toBe('0');
    expect(p.h['order']).toBe('snapshot 4,append 5');
    expect(tailSeqs(p.calls['cb'])).toEqual([5]);
    expect(outcome(p.w, p.h['gb'])).toBe('resolved');
    expect(p.fresh?.state).toEqual([1, 2, 3, 4, 5]);
  });
  it(P.loadThenClear, async () => {
    const p = await PINS.loadThenClear(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.h['order']).toBe('append 5');
    expect(newestBatch(p.calls['cx'])).toEqual({
      seq: 5,
      inst: 'w2',
      clear: true,
    });
    expect(tailSeqs(p.calls['cx'])).toEqual([5]);
    expect(outcome(p.w, p.h['x'])).toBe('resolved');
    expect(p.fresh?.state).toEqual([]);
  });
  it(P.loadThenClose, async () => {
    const p = await PINS.loadThenClose(CLEAN);
    expect(red(p)).toEqual([]);
    expect(p.h['issued']).toBe('0');
    expect(p.fresh?.state).toEqual([1, 2, 3, 4]);
  });
  it(P.instanceRead, async () => {
    const p = await PINS.instanceRead(CLEAN);
    expect(red(p)).toEqual([]);
    expect([outcome(p.w, p.h['ga']), outcome(p.w, p.h['gb'])]).toEqual([
      'resolved',
      'resolved',
    ]);
    expect(p.h['tip']).toBe(p.h['a']);
    expect(p.h['a']).not.toBe(p.h['b']);
    expect(loadedAs(p.w, p.h['lb'])?.tip).toEqual({ rank: 1, inst: p.h['a'] });
    const probes = p.w.log.filter(
      (e): e is Extract<Stamped, { k: 'probe' }> => e.k === 'probe',
    );
    expect(probes.slice(0, 2).map((e) => [e.inst, e.instance])).toEqual([
      ['w1', p.h['a']],
      ['w2', p.h['b']],
    ]);
    expect(p.fresh?.state).toEqual([1, 2]);
  });
  it(P.clearRejectsQueued, async () => {
    const p = await PINS.clearRejectsQueued(CLEAN);
    expect(red(p)).toEqual([]);
    expect(
      ['g1', 'g2', 'k', 'x', 'g3'].map((h) => outcome(p.w, p.h[h])),
    ).toEqual([
      'resolved',
      'rejected: cleared',
      'rejected: cleared',
      'resolved',
      'rejected: cleared',
    ]);
    expect(newestBatch(p.calls['next'])).toEqual({
      seq: 3,
      inst: 'w1',
      clear: true,
    });
    expect(p.fresh?.state).toEqual([]);
  });
  it(P.emptyAlone, async () => {
    const p = await PINS.emptyAlone(CLEAN);
    expect(red(p)).toEqual([]);
    expect(outcome(p.w, p.h['ge'])).toBe('resolved');
    expect(newestBatch(p.calls['c'])).toEqual({
      seq: 1,
      inst: 'w1',
      records: [],
    });
  });
  for (const fold of [APPEND, PREPEND])
    it(`${P.clearAtOne} (${fold.name})`, async () => {
      const p = await PINS.clearAtOne(cfgOf('none', { fold }));
      expect(red(p)).toEqual([]);
      expect(loadedAs(p.w, p.h['l'])).toEqual({
        state: fold.initial,
        tip: { rank: 1, inst: 'w1' },
      });
      expect(['x', 'k1', 'g', 'k2'].map((h) => outcome(p.w, p.h[h]))).toEqual([
        'resolved',
        'resolved',
        'resolved',
        'resolved',
      ]);
      expect(p.fresh?.state).toEqual(fold.fold(fold.initial, 5));
    });
  it(P.exhausted, async () => {
    const p = await PINS.exhausted(CLEAN);
    expect(red(p)).toEqual([]);
    expect([outcome(p.w, p.h['g']), outcome(p.w, p.h['x'])]).toEqual([
      'rejected: exhausted',
      'rejected: exhausted',
    ]);
    expect([p.h['issued'], p.h['failed']]).toEqual(['2', 'exhausted']);
    expect(p.fresh?.state).toEqual([SEED_REC, SEED_REC + 1, 1, 2]);
  });
  it(P.splitStep, async () => {
    const p = await PINS.splitStep(CLEAN);
    expect(red(p)).toEqual([]);
    expect([p.h['afterRead'], p.h['afterStored'], p.h['bCalls']]).toEqual([
      '2',
      '4',
      '4',
    ]);
    expect(trace(p, 'w2')).toEqual([
      'close',
      'gb2 closed',
      'lands stored',
      'answered stored',
    ]);
    expect(newestBatch(p.calls['c2'])).toEqual({
      seq: 2,
      inst: 'w1',
      records: [2],
    });
    expect(
      ['g1', 'g2', 'g3', 'gb', 'gb2'].map((h) => outcome(p.w, p.h[h])),
    ).toEqual([
      'resolved',
      'resolved',
      'rejected: moved',
      'resolved',
      'rejected: closed',
    ]);
    expect(p.fresh?.state).toEqual([1, 2, 8, 9]);
  });
  for (const base of [
    2 ** 31 - 2,
    2 ** 31 - 1,
    2 ** 31,
    2 ** 31 + 1,
    SEQ_MAX - 4,
  ])
    it(`a store seeded with its chain at ${base}: A appends at ${base + 1}, compacts there, appends at ${base + 2} and clears at ${base + 3}; B loads the clear and appends at ${base + 4}; a fresh instance loads it`, async () => {
      const p = await highRanks(CLEAN, base);
      expect(red(p)).toEqual([]);
      expect(
        ['g1', 'k', 'g2', 'x', 'g3'].map((h) => outcome(p.w, p.h[h])),
      ).toEqual(['resolved', 'resolved', 'resolved', 'resolved', 'resolved']);
      expect(p.fresh).toEqual({
        state: [3],
        tip: { rank: base + 4, inst: p.h['b'] },
      });
      expect([p.w.store.get(LOG)?.rank, p.w.store.get(SNAP)?.rank]).toEqual([
        base + 4,
        base + 1,
      ]);
      const ranks = p.w.calls
        .filter((c) => c.kind !== 'get')
        .map((c) => c.rank - base);
      expect(ranks).toEqual([1, 1, 2, 3, 4]);
    });
  it('a store seeded with its chain at the limit: a compaction at the limit is STORED, the append past it is not issued and ends the instance exhausted, clear() rejects with that reason, and a fresh instance loads the chain', async () => {
    const w = new World(CLEAN);
    w.seed(SEQ_MAX);
    const a = w.open();
    await loadNow(w, a);
    const k = await compactNow(w, a);
    const g = a.record([1]);
    await w.tick(a);
    const x = a.clear();
    const p = await done(w, { k, g, x });
    expect(red(p)).toEqual([]);
    expect([k, g, x].map((h) => outcome(w, h))).toEqual([
      'resolved',
      `rejected: ${EXHAUSTED}`,
      `rejected: ${EXHAUSTED}`,
    ]);
    expect(claimsBy(w, a).map((c) => [c.key, c.rank])).toEqual([
      [SNAP, SEQ_MAX],
    ]);
    expect(p.fresh).toEqual({
      state: [SEED_REC, SEED_REC + 1],
      tip: { rank: SEQ_MAX, inst: 'w0' },
    });
  });
  it(P.secondReadFails, async () => {
    const p = await PINS.secondReadFails(CLEAN);
    expect(red(p)).toEqual([]);
    expect(['l', 'gb', 'kb', 'xb'].map((h) => outcome(p.w, p.h[h]))).toEqual([
      `rejected: ${UNREADABLE}`,
      ...NOT_LOADED_3,
    ]);
    expect(p.calls['after']).toBeNull();
    expect(p.fresh?.state).toEqual([1]);
  });
  it(P.refusedByHigher, async () => {
    const p = await PINS.refusedByHigher(CLEAN);
    expect(red(p)).toEqual([]);
    expect([p.calls['ca']?.answered, p.calls['next']?.answered]).toEqual([
      'refused',
      'refused',
    ]);
    expect([outcome(p.w, p.h['ka']), outcome(p.w, p.h['ga'])]).toEqual([
      'resolved',
      `rejected: ${MOVED}`,
    ]);
    expect(p.fresh?.state).toEqual([1, 2, 3]);
  });
  it(P.strandedBehind, async () => {
    const p = await PINS.strandedBehind(CLEAN);
    expect(red(p)).toEqual([]);
    expect(['ga1', 'ga2', 'gb'].map((h) => outcome(p.w, p.h[h]))).toEqual([
      'pending',
      'pending',
      'pending',
    ]);
    expect([p.calls['ca']?.kind, p.calls['cb']?.kind]).toEqual([
      'claim',
      'claim',
    ]);
  });
});

describe('IMPL journal claim: what close() hands over', () => {
  const told = (p: Pinned) => [JSON.parse(p.h['durable']), p.h['failed']];
  const none = [{ rank: 0, inst: '' }, 'none'];
  it(P.handoverOne, async () => {
    const p = await PINS.handoverOne(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w1')).toEqual([
      'record g',
      'close',
      'append 1 over [1] holding [1]',
      'g closed',
      'tick',
      'lands stored',
      'answered stored',
    ]);
    expect(told(p)).toEqual(none);
    expect(p.fresh).toEqual({ state: [1], tip: { rank: 1, inst: 'w1' } });
  });
  it(P.handoverTwo, async () => {
    const p = await PINS.handoverTwo(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w1')).toEqual([
      'record g1',
      'record g2',
      'close',
      'append 1 over [1] holding [1,2,3]',
      'g1 closed',
      'g2 closed',
      'tick',
      'lands stored',
      'answered stored',
    ]);
    expect(p.fresh?.state).toEqual([1, 2, 3]);
  });
  it(P.handoverRefused, async () => {
    const p = await PINS.handoverRefused(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w1')).toEqual([
      'record g',
      'close',
      'append 1 over [1] holding [1]',
      'g closed',
      'tick',
      'lands refused',
      'answered refused',
    ]);
    expect(told(p)).toEqual(none);
    expect(p.fresh).toEqual({ state: [50], tip: { rank: 1, inst: 'w2' } });
  });
  it(P.handoverLost, async () => {
    const p = await PINS.handoverLost(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w1')).toEqual([
      'record g',
      'close',
      'append 1 over [1] holding [1]',
      'g closed',
      'tick',
    ]);
    expect(p.calls['c']?.landed).toBe(null);
    expect(p.fresh).toEqual({ state: [], tip: { rank: 0, inst: '' } });
  });
  it(P.handoverClear, async () => {
    const p = await PINS.handoverClear(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w1')).toEqual([
      'clear x',
      'close',
      'append 2 over [clear 2] holding clear',
      'x closed',
      'tick',
      'lands stored',
      'answered stored',
    ]);
    expect(p.fresh).toEqual({ state: [], tip: { rank: 2, inst: 'w1' } });
  });
  it(P.handoverRecordClear, async () => {
    const p = await PINS.handoverRecordClear(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w1')).toEqual([
      'record g',
      'clear x',
      'close',
      'append 2 over [clear 2] holding clear',
      'g cleared',
      'x closed',
      'tick',
      'lands stored',
      'answered stored',
    ]);
    expect(p.fresh?.state).toEqual([]);
  });
  it(`${P.closeQueued} (the expectation from before the hand-over, unchanged)`, async () => {
    const p = await PINS.closeQueued(CLEAN);
    expect(red(p)).toEqual([]);
    expect(claimsBy(p.w, p.w.journal('w1')).length).toBe(1);
    expect(p.fresh?.state).toEqual([1]);
  });
  it(P.closeSkipsCompaction, async () => {
    const p = await PINS.closeSkipsCompaction(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w1')).toEqual([
      'compact k',
      'record g',
      'close',
      'append 2 over [1, 2] holding [2]',
      'g closed',
      'k closed',
      'tick',
      'lands stored',
      'answered stored',
    ]);
    expect(p.fresh?.state).toEqual([1, 2]);
  });
  it(P.closeOverTrigger, async () => {
    const p = await PINS.closeOverTrigger(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w2')).toEqual([
      'record g',
      'close',
      'append 5 over [1, 2, 3, 4, 5] holding [5]',
      'g closed',
      'tick',
      'lands stored',
      'answered stored',
    ]);
    expect(p.fresh?.state).toEqual([1, 2, 3, 4, 5]);
  });
  it(P.closeDuringLoad, async () => {
    const p = await PINS.closeDuringLoad(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w1')).toEqual(['close', 'l closed', 'answered read']);
  });
  it(P.closeBehindClear, async () => {
    const p = await PINS.closeBehindClear(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w1')).toEqual([
      'close',
      'x closed',
      'lands stored',
      'answered stored',
    ]);
    expect(p.fresh?.state).toEqual([]);
  });
  it(P.closeAfterMoved, async () => {
    const p = await PINS.closeAfterMoved(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w1')).toEqual(['close']);
    expect([p.h['failed'], outcome(p.w, p.h['g2'])]).toEqual([
      'moved',
      'rejected: moved',
    ]);
  });
  it(P.closeAfterUnknown, async () => {
    const p = await PINS.closeAfterUnknown(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w1')).toEqual(['close']);
    expect([p.h['failed'], outcome(p.w, p.h['g2'])]).toEqual([
      'io',
      'rejected: io',
    ]);
  });
  it(P.closeTwoBelowLimit, async () => {
    const p = await PINS.closeTwoBelowLimit(CLEAN);
    expect(red(p)).toEqual([]);
    const b = SEQ_MAX - 4;
    expect(trace(p, 'w1')).toEqual([
      'record g',
      'close',
      `append ${b + 3} over [${b}, ${b + 1}, ${b + 2}, ${b + 3}] holding [9]`,
      'g closed',
      'tick',
      'lands stored',
      'answered stored',
    ]);
    expect(p.fresh?.state).toEqual([SEED_REC, SEED_REC + 1, 1, 2, 9]);
  });
  it('the store seeded four below the sequence limit, the tip one below it: record(); close() hands over the append at the last rank', async () => {
    const p = await closeNearLimit(CLEAN, 1);
    expect(red(p)).toEqual([]);
    const b = SEQ_MAX - 4;
    expect(trace(p, 'w1')).toContain(
      `append ${SEQ_MAX} over [${b}, ${b + 1}, ${b + 2}, ${b + 3}, ${SEQ_MAX}] holding [9]`,
    );
    expect(p.fresh?.state).toEqual([SEED_REC, SEED_REC + 1, 1, 2, 3, 9]);
  });
  it(P.closeAtLimit, async () => {
    const p = await PINS.closeAtLimit(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w1')).toEqual(['record g', 'close', 'g closed', 'tick']);
    expect(p.h['failed']).toBe('none');
    expect(p.fresh?.state).toEqual([SEED_REC, SEED_REC + 1, 1, 2, 3, 4]);
  });
  const lands = (p: Pinned) =>
    p.w.log
      .slice(Number(p.h['mark']))
      .flatMap((e) =>
        e.k === 'land' && e.inst === 'w1'
          ? [`${e.key === LOG ? 'log' : 'snapshot'} ${e.result}`]
          : [],
      );
  const beside: readonly (readonly [PinName, boolean, string[], State, Tip])[] =
    [
      [
        'closeBehindSnapshot',
        false,
        ['snapshot stored', 'log stored'],
        [1, 2],
        { rank: 2, inst: 'w1' },
      ],
      [
        'besideSnapAfter',
        false,
        ['log stored', 'snapshot stored'],
        [1, 2],
        { rank: 2, inst: 'w1' },
      ],
      [
        'besideSnapRefused',
        false,
        ['snapshot refused', 'log stored'],
        [1, 2],
        { rank: 2, inst: 'w1' },
      ],
      [
        'besideSnapNever',
        false,
        ['log stored'],
        [1, 2],
        { rank: 2, inst: 'w1' },
      ],
      [
        'besideSnapAppendRefused',
        false,
        ['snapshot stored', 'log refused'],
        [1, 50],
        { rank: 2, inst: 'w2' },
      ],
      [
        'clearBesideSnap',
        true,
        ['snapshot stored', 'log stored'],
        [],
        { rank: 2, inst: 'w1' },
      ],
      [
        'clearBesideSnapAfter',
        true,
        ['log stored', 'snapshot stored'],
        [],
        { rank: 2, inst: 'w1' },
      ],
      [
        'clearBesideSnapRefused',
        true,
        ['snapshot refused', 'log stored'],
        [],
        { rank: 2, inst: 'w1' },
      ],
      [
        'clearBesideSnapNever',
        true,
        ['log stored'],
        [],
        { rank: 2, inst: 'w1' },
      ],
      [
        'clearBesideSnapAppendRefused',
        true,
        ['snapshot stored', 'log refused'],
        [1, 50],
        { rank: 2, inst: 'w2' },
      ],
    ];
  for (const [name, clear, order, state, tip] of beside)
    it(P[name], async () => {
      const p = await PINS[name](CLEAN);
      expect(red(p)).toEqual([]);
      const answers = order.flatMap((x) => [
        `lands ${x.split(' ')[1]}`,
        `answered ${x.split(' ')[1]}`,
      ]);
      expect(trace(p, 'w1')).toEqual(
        clear
          ? [
              'clear x',
              'close',
              'append 2 over [clear 2] holding clear',
              'k closed',
              'x closed',
              ...answers,
            ]
          : [
              'record g',
              'close',
              'append 2 over [1, 2] holding [2]',
              'k closed',
              'g closed',
              ...answers,
            ],
      );
      expect(lands(p)).toEqual(order);
      expect(p.h['failed']).toBe('none');
      expect(p.fresh).toEqual({ state, tip });
    });
  it(P.handoverEmpty, async () => {
    const p = await PINS.handoverEmpty(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w1')).toEqual([
      'record g',
      'close',
      'append 1 over [1] holding []',
      'g closed',
      'tick',
      'lands stored',
      'answered stored',
    ]);
    expect(p.fresh).toEqual({ state: [], tip: { rank: 1, inst: 'w1' } });
  });
  it(P.handoverTrimmed, async () => {
    const p = await PINS.handoverTrimmed(CLEAN);
    expect(red(p)).toEqual([]);
    expect(trace(p, 'w1')).toEqual([
      'record g',
      'close',
      'append 3 over [3] holding [3]',
      'g closed',
      'lands stored',
      'answered stored',
      'tick',
    ]);
    expect(p.fresh).toEqual({ state: [1, 2, 3], tip: { rank: 3, inst: 'w1' } });
  });
  it(P.handoverClearBehind, async () => {
    const p = await PINS.handoverClearBehind(CLEAN);
    expect(red(p)).toEqual([]);
    expect(outcome(p.w, p.h['g'])).toBe('resolved');
    expect(trace(p, 'w1')).toEqual([
      'close',
      'x closed',
      'lands stored',
      'answered stored',
    ]);
    expect(p.fresh).toEqual({ state: [], tip: { rank: 3, inst: 'w1' } });
  });
});

describe('IMPL journal claim: a successor that loaded before the hand-over landed claims the same rank', () => {
  const told = (p: Pinned) => ({
    a: outcome(p.w, p.h['g'] ?? p.h['x']),
    b: outcome(p.w, p.h['gb']),
    failedA: p.h['failedA'],
    failedB: p.h['failedB'],
    landed: [p.calls['ca']?.landed, p.calls['cb']?.landed],
  });
  it(P.raceAppendHanded, async () => {
    const p = await PINS.raceAppendHanded(CLEAN);
    expect(red(p)).toEqual([]);
    expect(loadedAs(p.w, p.h['lb'])?.tip).toEqual({ rank: 0, inst: '' });
    expect(told(p)).toEqual({
      a: 'rejected: closed',
      b: 'rejected: moved',
      failedA: 'none',
      failedB: 'moved',
      landed: ['stored', 'refused'],
    });
    expect(p.fresh).toEqual({ state: [2], tip: { rank: 1, inst: 'w1' } });
  });
  it(P.raceAppendSuccessor, async () => {
    const p = await PINS.raceAppendSuccessor(CLEAN);
    expect(red(p)).toEqual([]);
    expect(told(p)).toEqual({
      a: 'rejected: closed',
      b: 'resolved',
      failedA: 'none',
      failedB: 'none',
      landed: ['refused', 'stored'],
    });
    expect(p.fresh).toEqual({ state: [5], tip: { rank: 1, inst: 'w2' } });
  });
  it(P.raceClearHanded, async () => {
    const p = await PINS.raceClearHanded(CLEAN);
    expect(red(p)).toEqual([]);
    expect(loadedAs(p.w, p.h['lb'])).toEqual({
      state: [1],
      tip: { rank: 1, inst: 'w1' },
    });
    expect(told(p)).toEqual({
      a: 'rejected: closed',
      b: 'rejected: moved',
      failedA: 'none',
      failedB: 'moved',
      landed: ['stored', 'refused'],
    });
    expect(p.fresh).toEqual({ state: [], tip: { rank: 2, inst: 'w1' } });
  });
  it(P.raceClearSuccessor, async () => {
    const p = await PINS.raceClearSuccessor(CLEAN);
    expect(red(p)).toEqual([]);
    expect(told(p)).toEqual({
      a: 'rejected: closed',
      b: 'resolved',
      failedA: 'none',
      failedB: 'none',
      landed: ['refused', 'stored'],
    });
    expect(p.fresh).toEqual({ state: [1, 5], tip: { rank: 2, inst: 'w2' } });
  });
});

/** Runs an instance's own steps until it has none: its next call, each call landing and answered truthfully. */
async function settleAll(w: World, j: Journal) {
  for (let guard = 0; guard < 50; guard++) {
    if (j.tickPending) await w.tick(j);
    else {
      const c = callOf(w, j);
      if (!c) return;
      await go(w, c);
    }
  }
}
const CLEAR_AT = [
  'before the log read',
  'while the log read is held',
  'between the two reads',
  'while the snapshot read is held',
  'after both reads',
] as const;
const HIGHER = [
  'no higher snapshot',
  "a higher snapshot stored before L's claim",
  "a higher snapshot stored between L's claim and its landing",
] as const;
const CLOSE_AT = [
  'never',
  'before load()',
  'with the log read held',
  'after the log read',
  'with the snapshot read held',
  'after the load',
  "with L's snapshot claim out",
  "with L's second claim out",
  'at the end',
] as const;
/** In the turn of L's close, when L is loaded: nothing, a record() or a clear() before it. */
const TURN = ['nothing', 'a record()', 'a clear()'] as const;
/** A clear held by B, a load by L, then L compacts and records; another writer D may store a higher snapshot. */
async function combination(
  clearAt: number,
  higher: number,
  closeAt: number,
  turn = 0,
) {
  const w = new World(CLEAN);
  w.split = true;
  const a = w.open();
  a.load();
  await settleAll(w, a);
  for (const r of [1, 2]) {
    a.record([r]);
    await settleAll(w, a);
  }
  a.compact();
  await settleAll(w, a);
  a.record([3]);
  await settleAll(w, a);
  const b = w.open();
  b.load();
  await settleAll(w, b);
  b.clear();
  await w.tick(b);
  const cx = callOf(w, b);
  const l = w.open();
  const higherSnapshot = async () => {
    const d = w.open();
    d.load();
    await settleAll(w, d);
    d.record([5]);
    await settleAll(w, d);
    d.compact();
    await settleAll(w, d);
  };
  const steps: (() => unknown)[] = [
    () => void l.load(),
    async () => {
      const c = callOf(w, l);
      if (c?.kind === 'get') await w.read(c);
    },
    async () => await w.tick(l),
    async () => {
      const c = callOf(w, l);
      if (c?.kind === 'get') await w.read(c);
    },
    async () => {
      l.compact();
      l.record([9]);
      await w.tick(l);
    },
    async () => {
      await go(w, callOf(w, l));
      await w.tick(l);
    },
    async () => {
      await go(w, callOf(w, l));
      await w.tick(l);
    },
  ];
  let turned = false;
  const closeL = async () => {
    if (turn > 0 && w.settled.get('L' + l.id)?.ok) {
      turned = true;
      if (turn === 1) l.record([7]);
      else l.clear();
    }
    await l.close();
  };
  for (const [k, s] of steps.entries()) {
    if (k === clearAt) await go(w, cx);
    if (k === 4 && higher === 1) await higherSnapshot();
    if (k === 5 && higher === 2) await higherSnapshot();
    if (k === closeAt - 1) await closeL();
    await s();
  }
  if (closeAt === CLOSE_AT.length - 1) await closeL();
  for (let guard = 0; guard < 1000; guard++) {
    const xs = options(w, () => 0.5, 0, false);
    if (!xs.length) break;
    await xs[0]();
  }
  await done(w);
  const lClaims = claimsBy(w, l);
  return {
    w,
    turned,
    refused: lClaims.some((c) => c.key === SNAP && c.answered === 'refused'),
    handed: [...insideCloseOf(w.log)].length > 0,
    beside: [...shapes(w)].some((s) => s.startsWith('handoverBesideSnapshot')),
  };
}

describe('IMPL journal claim: every pin of the model', () => {
  it('each pinned schedule, the ones only the kills table reads included, holds every law over the library', async () => {
    const bad: string[] = [];
    for (const name of Object.keys(PINS) as PinName[]) {
      const laws = red(await PINS[name](CLEAN));
      if (laws.length) bad.push(`${name}: ${laws.join('; ')}`);
    }
    expect(bad).toEqual([]);
  });
});

describe('IMPL journal claim: every combination of a delayed read, a clear, a higher snapshot and a close', () => {
  it(`the combinations of B's clear landing at each point of L's load, a higher snapshot or none, and L's close() at each point, where L is loaded also after a record() or a clear() in the closing turn: every law holds over each; L's own snapshot claim is REFUSED in at least 40, at least 30 turned closes hand over and 30 do not, at least 40 hand over beside L's own snapshot claim`, async () => {
    const all: {
      name: string;
      red: string[];
      refused: boolean;
      turned: boolean;
      handed: boolean;
      beside: boolean;
    }[] = [];
    for (const [ci, c] of CLEAR_AT.entries())
      for (const [hi, h] of HIGHER.entries())
        for (const [xi, x] of CLOSE_AT.entries())
          for (const [ti, t] of TURN.entries()) {
            const r = await combination(ci, hi, xi, ti);
            if (ti > 0 && !r.turned) continue;
            all.push({
              name: `clear ${c}, ${h}, close ${x} after ${t}`,
              red: check(r.w).text(),
              refused: r.refused,
              turned: r.turned,
              handed: r.handed,
              beside: r.beside,
            });
          }
    const refused = all.filter((r) => r.refused).length;
    const turned = all.filter((r) => r.turned);
    const handed = turned.filter((r) => r.handed).length;
    const beside = all.filter((r) => r.beside).length;
    expect(
      all.filter((r) => r.red.length).map((r) => [r.name, ...r.red]),
    ).toEqual([]);
    expect(refused).toBeGreaterThanOrEqual(40);
    expect(handed).toBeGreaterThanOrEqual(30);
    expect(turned.length - handed).toBeGreaterThanOrEqual(30);
    expect(beside).toBeGreaterThanOrEqual(40);
  });
});

describe('IMPL journal claim: pinned schedules from the attempts to break the format', () => {
  it('three writers: A compacts at 2; L loads wholly between the snapshot landing and its answer; stale B appends 3 over the untrimmed tail; A is REFUSED; L2 reads the log at 3, B compacts at 3 and appends 4, L2 reads the snapshot at 3; L is REFUSED', async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    const b = w.open();
    await loadNow(w, b);
    const ka = a.compact();
    await w.tick(a);
    const cs = snapCallOf(w, a);
    if (cs) w.land(cs);
    const l = w.open();
    await loadNow(w, l);
    const gb = await append(w, b, [10]);
    await answerTruth(w, cs);
    const ga = await append(w, a, [4]);
    const l2 = w.open();
    l2.load();
    await go(w, callOf(w, l2));
    await compactNow(w, b);
    const gb2 = await append(w, b, [11]);
    await go(w, callOf(w, l2));
    const gl = await append(w, l, [20]);
    const p = await done(w);
    expect(red(p)).toEqual([]);
    expect(loadedAs(w, 'L' + l.id)).toEqual({
      state: [1, 2],
      tip: { rank: 2, inst: a.id },
    });
    expect(loadedAs(w, 'L' + l2.id)).toEqual({
      state: [1, 2, 10],
      tip: { rank: 3, inst: b.id },
    });
    expect([ka, gb, ga, gb2, gl].map((h) => outcome(w, h))).toEqual([
      'resolved',
      'resolved',
      'rejected: moved',
      'resolved',
      'rejected: moved',
    ]);
    expect(p.fresh?.state).toEqual([1, 2, 10, 11]);
  });
  it('four writers from one empty load race rank 1, landing in four orders: exactly the first to land is STORED, the rest end moved, a fifth loads it', async () => {
    for (const order of [
      [0, 1, 2, 3],
      [3, 2, 1, 0],
      [1, 3, 0, 2],
      [2, 0, 3, 1],
    ]) {
      const w = new World(CLEAN);
      const js = [0, 1, 2, 3].map(() => w.open());
      for (const j of js) await loadNow(w, j);
      const gs = js.map((j, i) => j.record([i + 1]));
      for (const j of js) await w.tick(j);
      const cs = js.map((j) => callOf(w, j));
      for (const i of order) {
        const c = cs[i];
        if (c) w.land(c);
      }
      for (const i of [...order].reverse()) await answerTruth(w, cs[i]);
      const p = await done(w);
      expect(red(p)).toEqual([]);
      expect(gs.map((g) => outcome(w, g))).toEqual(
        gs.map((_, i) => (i === order[0] ? 'resolved' : 'rejected: moved')),
      );
      expect(p.fresh?.state).toEqual([order[0] + 1]);
    }
  });
  for (const kind of ['append', 'snapshot', 'clear'] as const)
    for (const timing of [
      'stored',
      'landThenUnknown',
      'unknownFreshLoadsThenLands',
      'unknownFreshAppendsThenLands',
    ] as const)
      it(`a ${kind} that took effect, ${timing}, then two fresh writers load and append`, async () => {
        const w = new World(CLEAN);
        const a = w.open();
        await loadNow(w, a);
        await append(w, a, [1]);
        await append(w, a, [2]);
        const hid =
          kind === 'append'
            ? a.record([3])
            : kind === 'snapshot'
              ? a.compact()
              : a.clear();
        await w.tick(a);
        const c = kind === 'snapshot' ? snapCallOf(w, a) : logCallOf(w, a);
        const f = w.open();
        if (!c) throw new Error('no call');
        if (timing === 'stored') {
          await loadNow(w, f);
          await go(w, c);
        } else if (timing === 'landThenUnknown') {
          await loadNow(w, f);
          w.land(c);
          await w.answer(c, 'unknown', 'io');
        } else {
          await w.answer(c, 'unknown', 'io');
          await loadNow(w, f);
          if (timing === 'unknownFreshAppendsThenLands')
            await append(w, f, [7]);
          w.land(c);
        }
        await append(w, f, [8]);
        const f2 = w.open();
        await loadNow(w, f2);
        await append(w, f2, [9]);
        const p = await done(w);
        expect(red(p)).toEqual([]);
        expect(p.fresh).not.toBeNull();
        if (timing !== 'stored') expect(outcome(w, hid)).toBe('rejected: io');
        if (kind === 'clear' && timing === 'landThenUnknown')
          expect(p.fresh?.state).toEqual([9]);
      });
  it('two clears at rank 3 from two writers, either landing first: one resolves, the other ends moved, the journal is empty', async () => {
    for (const first of [0, 1]) {
      const w = new World(CLEAN);
      const a = w.open();
      await loadNow(w, a);
      await append(w, a, [1]);
      await append(w, a, [2]);
      const b = w.open();
      await loadNow(w, b);
      const xs = [a.clear(), b.clear()];
      await w.tick(a);
      await w.tick(b);
      const cs = [callOf(w, a), callOf(w, b)];
      await go(w, cs[first]);
      await go(w, cs[1 - first]);
      const p = await done(w);
      expect(red(p)).toEqual([]);
      expect(outcome(w, xs[first])).toBe('resolved');
      expect(outcome(w, xs[1 - first])).toBe('rejected: moved');
      expect(p.fresh?.state).toEqual([]);
    }
  });
  it("a clear at 3 racing another writer's compaction at 2, in four orders of landing and answer", async () => {
    for (const order of [
      ['xl', 'sl', 'xa', 'sa'],
      ['sl', 'xl', 'sa', 'xa'],
      ['xl', 'xa', 'sl', 'sa'],
      ['sl', 'sa', 'xl', 'xa'],
    ]) {
      const w = new World(CLEAN);
      const a = w.open();
      await loadNow(w, a);
      await append(w, a, [1]);
      await append(w, a, [2]);
      const b = w.open();
      await loadNow(w, b);
      const x = a.clear();
      const k = b.compact();
      await w.tick(a);
      await w.tick(b);
      const cx = callOf(w, a);
      const cs = callOf(w, b);
      for (const s of order) {
        const c = s[0] === 'x' ? cx : cs;
        if (c && s[1] === 'l') w.land(c);
        else await answerTruth(w, c);
      }
      const gb = await append(w, b, [5]);
      const p = await done(w);
      expect(red(p)).toEqual([]);
      expect([outcome(w, x), outcome(w, k), outcome(w, gb)]).toEqual([
        'resolved',
        'resolved',
        'rejected: moved',
      ]);
      expect(p.fresh?.state).toEqual([]);
    }
  });
  it('a clear STORED at 3; C loads and compacts at 3; stale B, loaded at 2, claims the snapshot at 2, is REFUSED by the higher one, trims to 2 and is REFUSED at 3', async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    const b = w.open();
    await loadNow(w, b);
    const x = a.clear();
    await w.tick(a);
    await go(w, callOf(w, a));
    const c = w.open();
    await loadNow(w, c);
    await compactNow(w, c);
    const kb = await compactNow(w, b);
    const gb = await append(w, b, [6]);
    const gc = await append(w, c, [7]);
    const p = await done(w);
    expect(red(p)).toEqual([]);
    expect([x, kb, gb, gc].map((h) => outcome(w, h))).toEqual([
      'resolved',
      'resolved',
      'rejected: moved',
      'resolved',
    ]);
    expect(tailSeqs(claimsBy(w, b).at(-1))).toEqual([3]);
    expect(p.fresh?.state).toEqual([7]);
  });
  it("clear() while the writer's own append is in the store's hands, that append STORED, UNKNOWN or REFUSED", async () => {
    for (const ans of ['stored', 'unknown', 'refused'] as const) {
      const w = new World(CLEAN);
      const a = w.open();
      await loadNow(w, a);
      await append(w, a, [1]);
      const b = w.open();
      await loadNow(w, b);
      if (ans === 'refused') await append(w, b, [50]);
      const g = a.record([2]);
      await w.tick(a);
      const c = callOf(w, a);
      const x = a.clear();
      const g2 = a.record([3]);
      if (c) {
        w.land(c);
        if (ans === 'unknown') await w.answer(c, 'unknown', 'io');
        else await answerTruth(w, c);
      }
      await go(w, callOf(w, a));
      const p = await done(w);
      expect(red(p)).toEqual([]);
      expect(outcome(w, g2)).toBe('rejected: cleared');
      expect([outcome(w, g), outcome(w, x), p.fresh?.state]).toEqual(
        {
          stored: ['resolved', 'resolved', []],
          unknown: ['rejected: io', 'rejected: io', [1, 2]],
          refused: ['rejected: moved', 'rejected: moved', [1, 50]],
        }[ans],
      );
    }
  });
  it('L reads the log at 2; A clears at 3; C appends 4 over [clear 3, 4], compacts at 4 and appends 5 over [5]; L reads the snapshot at 4 and holds [4]', async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    const l = w.open();
    l.load();
    await go(w, callOf(w, l));
    a.clear();
    await w.tick(a);
    await go(w, callOf(w, a));
    const c = w.open();
    await loadNow(w, c);
    await append(w, c, [4]);
    expect(tailSeqs(claimsBy(w, c).at(-1))).toEqual([3, 4]);
    await compactNow(w, c);
    await append(w, c, [5]);
    await go(w, callOf(w, l));
    const gl = await append(w, l, [9]);
    const p = await done(w);
    expect(red(p)).toEqual([]);
    expect(shapes(w).has('clearThenCoveredAtLoad')).toBe(true);
    expect(loadedAs(w, 'L' + l.id)).toEqual({
      state: [4],
      tip: { rank: 4, inst: c.id },
    });
    expect(outcome(w, gl)).toBe('rejected: moved');
    expect(p.fresh?.state).toEqual([4, 5]);
  });
  it('A appends 1 and 2 and clears at 3; B appends 4 over [clear 3, 4] and compacts at 4; a load reads a tail holding a clear below the snapshot and holds [4]', async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    a.clear();
    await w.tick(a);
    await go(w, callOf(w, a));
    const b = w.open();
    await loadNow(w, b);
    await append(w, b, [4]);
    await compactNow(w, b);
    const l = w.open();
    await loadNow(w, l);
    const p = await done(w);
    expect(red(p)).toEqual([]);
    expect(loadedAs(w, 'L' + l.id)).toEqual({
      state: [4],
      tip: { rank: 4, inst: b.id },
    });
  });
  it('close() and a crash at every point of a compaction and of a clear, the rest landing or not, then a new writer: no law red, the new writer is STORED', async () => {
    const bad: string[] = [];
    for (const script of ['compaction', 'clear'] as const)
      for (let at = 0; at <= 6; at++)
        for (const stop of ['close', 'crash'] as const)
          for (const landRest of [true, false]) {
            const w = new World(CLEAN);
            const a = w.open();
            await loadNow(w, a);
            await append(w, a, [1]);
            await append(w, a, [2]);
            const landOf = (c: Call | null) => {
              if (c) w.land(c);
            };
            const steps: (() => unknown)[] =
              script === 'compaction'
                ? [
                    () => {
                      a.compact();
                      a.record([3]);
                    },
                    async () => await w.tick(a),
                    () => landOf(snapCallOf(w, a)),
                    async () => await answerTruth(w, snapCallOf(w, a)),
                    () => landOf(logCallOf(w, a)),
                    async () => await answerTruth(w, logCallOf(w, a)),
                  ]
                : [
                    async () => {
                      a.record([3]);
                      await w.tick(a);
                      a.clear();
                    },
                    () => landOf(logCallOf(w, a)),
                    async () => await answerTruth(w, logCallOf(w, a)),
                    () => landOf(logCallOf(w, a)),
                    async () => await answerTruth(w, logCallOf(w, a)),
                  ];
            for (let i = 0; i < at && i < steps.length; i++) await steps[i]();
            if (stop === 'close') await a.close();
            else w.crash(a);
            for (const c of w.calls)
              if (c.inst === a.id && c.kind !== 'get' && !c.landed) {
                if (landRest) w.land(c);
                else c.dropped = true;
              }
            const n = w.open();
            await loadNow(w, n);
            const gn = await append(w, n, [99]);
            const p = await done(w);
            const name = `${script}@${at}/${stop}/${landRest ? 'lands' : 'dropped'}`;
            const laws = red(p);
            if (laws.length) bad.push(`${name}: ${laws.join('; ')}`);
            if (outcome(w, gn) !== 'resolved')
              bad.push(`${name}: the new writer ${outcome(w, gn)}`);
            if (!p.fresh?.state.includes(99))
              bad.push(`${name}: fresh ${JSON.stringify(p.fresh)}`);
          }
    expect(bad).toEqual([]);
  });
  it("A's snapshot claim at 2 is REFUSED by B's higher snapshot at 3; A trims to 2 and its claim at 3 over [3] is REFUSED", async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    const b = w.open();
    await loadNow(w, b);
    await append(w, b, [3]);
    await compactNow(w, b);
    const ka = await compactNow(w, a);
    const ga = await append(w, a, [4]);
    const p = await done(w);
    expect(red(p)).toEqual([]);
    expect(claimsBy(w, a).filter((c) => c.key === SNAP)[0]?.landed).toBe(
      'refused',
    );
    expect(tailSeqs(claimsBy(w, a).at(-1))).toEqual([3]);
    expect([outcome(w, ka), outcome(w, ga)]).toEqual([
      'resolved',
      'rejected: moved',
    ]);
    expect(p.fresh?.state).toEqual([1, 2, 3]);
  });
  it('a tail trimmed to a clear at 6 with the snapshot at 1, five below; the loads and the next owners agree', async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await compactNow(w, a);
    for (const r of [2, 3, 4, 5]) await append(w, a, [r]);
    a.clear();
    await w.tick(a);
    await go(w, callOf(w, a));
    const b = w.open();
    await loadNow(w, b);
    await append(w, b, [7]);
    const c = w.open();
    await loadNow(w, c);
    await append(w, c, [8]);
    const p = await done(w);
    expect(red(p)).toEqual([]);
    expect(w.store.get(SNAP)?.rank).toBe(1);
    expect(tailSeqs(claimsBy(w, c).at(-1))).toEqual([6, 7, 8]);
    expect(p.fresh?.state).toEqual([7, 8]);
  });
  it('a clear of the empty journal at 1, then another writer appends over [clear 1, 2] with no compaction', async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    a.clear();
    await w.tick(a);
    await go(w, callOf(w, a));
    const b = w.open();
    await loadNow(w, b);
    await append(w, b, [5]);
    const p = await done(w);
    expect(red(p)).toEqual([]);
    expect(tailSeqs(claimsBy(w, b).at(-1))).toEqual([1, 2]);
    expect(p.fresh?.state).toEqual([5]);
  });
  it('60 rounds of compact() and record() in one turn, the other submitted while each call is out, with no size trigger and with a trigger of 1: every promise resolves and every record is stored once', async () => {
    for (const trigger of [null, 1]) {
      const w = new World(cfgOf('none', { trigger }));
      const a = w.open();
      await loadNow(w, a);
      const hs: string[] = [];
      let r = 1;
      for (let round = 0; round < 60; round++) {
        if (round % 3 === 0) hs.push(a.compact(), a.record([r++]));
        else if (round % 3 === 1) hs.push(a.record([r++]), a.compact());
        await w.tick(a);
        const c = w.calls.find((x) => x.inst === a.id && !x.answered);
        if (round % 3 === 2) hs.push(a.compact(), a.record([r++]));
        await go(w, c ?? null);
      }
      for (let guard = 0; guard < 500; guard++) {
        await w.tick(a);
        const c = w.calls.find((x) => x.inst === a.id && !x.answered);
        if (!c && !a.tickPending) break;
        await go(w, c ?? null);
      }
      const p = await done(w);
      expect(red(p)).toEqual([]);
      expect(hs.filter((h) => outcome(w, h) !== 'resolved')).toEqual([]);
      expect(p.fresh?.state).toEqual(
        Array.from({ length: r - 1 }, (_, i) => i + 1),
      );
    }
  });
});
// ---- end of model lines 4796-6600 ----

// ---- model lines 7261-8016: outside the store contract, law 12, the domain of stored values, and the hand-over against live writers (format cases read FORMAT; the mutant rows 7602-7679 are not carried; the split-world window tests expect no hand-over, the call due at the answer being out: seams) ----
describe('IMPL journal claim: outside the store contract (non-coverage)', () => {
  it('a store that answers STORED for a call that never landed: the record is acknowledged, and a later load does not hold it', async () => {
    const w = new World(CLEAN);
    w.lie = true;
    const a = w.open();
    await loadNow(w, a);
    const g = a.record([1]);
    await w.tick(a);
    const c = callOf(w, a);
    if (c) {
      c.dropped = true;
      await w.answer(c, 'stored');
    }
    const p = await done(w, { g });
    expect(outcome(w, g)).toBe('resolved');
    expect(p.fresh?.state).toEqual([]);
    expect(check(w).laws()).toEqual(expect.arrayContaining(['acked', 'lost']));
  });
});

// ---------------------------------------------------------------------------------------------
// Law 12: the domain of stored values. Each bound from inside and one step outside.

const MAX = Number.MAX_SAFE_INTEGER;
const bat = (seq: unknown, records: unknown = [7], inst: unknown = 'w9') => ({
  seq,
  inst,
  records,
});
const clr = (seq: unknown, inst: unknown = 'w9') => ({
  seq,
  inst,
  clear: true,
});
const tailOf = (
  batches: unknown[],
  rank?: unknown,
  v: unknown = FORMAT,
): Entry => ({
  value: { v, batches },
  rank: (rank ??
    (batches[batches.length - 1] as { seq: unknown }).seq) as number,
});
const snapOf = (
  seq: unknown,
  state: unknown = [7],
  inst: unknown = 'w8',
  v: unknown = FORMAT,
  rank?: unknown,
): Entry => ({
  value: { v, seq, inst, state },
  rank: (rank ?? seq) as number,
});
const without = (o: object, k: string) =>
  Object.fromEntries(Object.entries(o).filter(([x]) => x !== k));

type Case = readonly [string, Entry | null, Entry | null];
const tipOf = (rank: number, inst: string): Tip => ({ rank, inst });
const READABLE: readonly (readonly [
  string,
  Entry | null,
  Entry | null,
  Loaded,
])[] = [
  ['nothing stored', null, null, { state: [], tip: tipOf(0, '') }],
  [
    'a tail starting at 1 with no snapshot',
    tailOf([bat(1), bat(2, [8])]),
    null,
    { state: [7, 8], tip: tipOf(2, 'w9') },
  ],
  [
    'a tail starting at a clear above 1 with no snapshot',
    tailOf([clr(2), bat(3)]),
    null,
    { state: [7], tip: tipOf(3, 'w9') },
  ],
  ['a snapshot alone', null, snapOf(2), { state: [7], tip: tipOf(2, 'w8') }],
  [
    'a tail starting right after the snapshot',
    tailOf([bat(3, [8])]),
    snapOf(2),
    { state: [7, 8], tip: tipOf(3, 'w9') },
  ],
  [
    'a tail starting at the snapshot (one batch covered)',
    tailOf([bat(2, [6]), bat(3, [8])]),
    snapOf(2),
    { state: [7, 8], tip: tipOf(3, 'w9') },
  ],
  [
    'a tail wholly covered by a higher snapshot',
    tailOf([bat(1, [5]), bat(2, [6])]),
    snapOf(3),
    { state: [7], tip: tipOf(3, 'w8') },
  ],
  [
    'a tail starting with a clear two above the snapshot',
    tailOf([clr(4), bat(5, [8])]),
    snapOf(2),
    { state: [8], tip: tipOf(5, 'w9') },
  ],
  [
    'the lowest record',
    tailOf([bat(1, [REC_MIN])]),
    null,
    { state: [REC_MIN], tip: tipOf(1, 'w9') },
  ],
  [
    'the highest record',
    tailOf([bat(1, [REC_MAX])]),
    null,
    { state: [REC_MAX], tip: tipOf(1, 'w9') },
  ],
  [
    'an empty batch',
    tailOf([bat(1, [])]),
    null,
    { state: [], tip: tipOf(1, 'w9') },
  ],
  [
    'the highest sequence number, at a clear',
    tailOf([clr(MAX)]),
    null,
    { state: [], tip: tipOf(MAX, 'w9') },
  ],
  [
    'the highest sequence number, at a batch of records above the snapshot',
    tailOf([bat(MAX, [8])]),
    snapOf(MAX - 1),
    { state: [7, 8], tip: tipOf(MAX, 'w9') },
  ],
  [
    'the highest snapshot number',
    null,
    snapOf(MAX),
    { state: [7], tip: tipOf(MAX, 'w8') },
  ],
  [
    'an empty snapshot state',
    null,
    snapOf(1, []),
    { state: [], tip: tipOf(1, 'w8') },
  ],
  [
    'the highest record in a snapshot state',
    null,
    snapOf(1, [REC_MAX]),
    { state: [REC_MAX], tip: tipOf(1, 'w8') },
  ],
];
const UNREADABLE_CASES: readonly Case[] = [
  ['the log at format 0', tailOf([bat(1)], 1, FORMAT - 1), null],
  ['the log at a newer format', tailOf([bat(1)], 1, FORMAT + 1), null],
  [
    'the log with the format as a string',
    tailOf([bat(1)], 1, String(FORMAT)),
    null,
  ],
  ['the log with no format', { value: { batches: [bat(1)] }, rank: 1 }, null],
  ['the snapshot at format 0', null, snapOf(1, [7], 'w9', FORMAT - 1)],
  ['the snapshot at a newer format', null, snapOf(1, [7], 'w9', FORMAT + 1)],
  [
    'the snapshot with no format',
    null,
    { value: without(snapOf(1).value as object, 'v'), rank: 1 },
  ],
  ['a log value that is null', { value: null, rank: 1 }, null],
  ['a log value that is a list', { value: [bat(1)], rank: 1 }, null],
  ['a log with no batches field', { value: { v: FORMAT }, rank: 1 }, null],
  [
    'a log with an empty tail',
    { value: { v: FORMAT, batches: [] }, rank: 1 },
    null,
  ],
  [
    'a log whose batches are not a list',
    { value: { v: FORMAT, batches: bat(1) }, rank: 1 },
    null,
  ],
  ['a batch at 0', tailOf([bat(0)], 1), null],
  ['a batch above the highest safe integer', tailOf([clr(MAX + 1)], MAX), null],
  ['a fractional sequence number', tailOf([bat(1.5)], 1), null],
  ['a sequence number as a string', tailOf([bat('1')], 1), null],
  ['a log rank of 0', tailOf([bat(1)], 0), null],
  ['a log rank that is not an integer', tailOf([bat(1)], 1.5), null],
  ['a tail ending below its rank', tailOf([bat(1), bat(2)], 3), null],
  ['a tail ending above its rank', tailOf([bat(1), bat(2)], 1), null],
  ['a tail with a gap', tailOf([bat(1), bat(3)]), null],
  ['a tail out of order', tailOf([bat(2), bat(1)], 1), null],
  ['a tail with a repeated number', tailOf([bat(1), bat(1)]), null],
  [
    'a tail starting above 1 with no snapshot and no clear',
    tailOf([bat(2)]),
    null,
  ],
  [
    'a tail starting two above the snapshot with no clear',
    tailOf([bat(4)]),
    snapOf(2),
  ],
  ['a batch with an empty instance', tailOf([bat(1, [7], '')]), null],
  ['a batch with an instance that is a number', tailOf([bat(1, [7], 7)]), null],
  ['a batch with no instance', tailOf([without(bat(1), 'inst')], 1), null],
  ['a record of 0', tailOf([bat(1, [0])]), null],
  [
    'a record above the highest safe integer',
    tailOf([bat(1, [REC_MAX + 1])]),
    null,
  ],
  ['a fractional record', tailOf([bat(1, [1.5])]), null],
  ['a record as a string', tailOf([bat(1, ['7'])]), null],
  ['records that are not a list', tailOf([bat(1, 'x')]), null],
  [
    'a batch with no records and no clear mark',
    tailOf([without(bat(1), 'records')], 1),
    null,
  ],
  [
    'a clear batch that also holds records',
    tailOf([{ ...clr(1), records: [] }]),
    null,
  ],
  ['a clear mark that is false', tailOf([{ ...bat(1), clear: false }]), null],
  ['a clear mark that is 1', tailOf([{ seq: 1, inst: 'w9', clear: 1 }]), null],
  [
    'a snapshot whose number is below its rank',
    null,
    snapOf(2, [7], 'w9', FORMAT, 3),
  ],
  [
    'a snapshot whose number is above its rank',
    null,
    snapOf(3, [7], 'w9', FORMAT, 2),
  ],
  ['a snapshot at 0', null, snapOf(0)],
  ['a snapshot above the highest safe integer', null, snapOf(MAX + 1)],
  ['a snapshot with an empty instance', null, snapOf(1, [7], '')],
  [
    'a snapshot with no instance',
    null,
    { value: without(snapOf(1).value as object, 'inst'), rank: 1 },
  ],
  ['a snapshot state with a record of 0', null, snapOf(1, [0])],
  ['a snapshot state that is not a list', null, snapOf(1, 'x')],
  [
    'a snapshot with no state',
    null,
    { value: without(snapOf(1).value as object, 'state'), rank: 1 },
  ],
  ['a snapshot value that is null', null, { value: null, rank: 1 }],
  ['a snapshot value that is a list', null, { value: [7], rank: 1 }],
  [
    'a snapshot state with a record above the highest safe integer',
    null,
    snapOf(1, [REC_MAX + 1]),
  ],
  ['a snapshot state with a fractional record', null, snapOf(1, [1.5])],
  ['a snapshot state with a record as a string', null, snapOf(1, ['7'])],
  ['a snapshot number as a string', null, snapOf('1', [7], 'w8', FORMAT, 1)],
  ['a fractional snapshot number', null, snapOf(1.5, [7], 'w8', FORMAT, 1)],
  [
    'a fractional snapshot number under the same fractional rank',
    null,
    snapOf(1.5, [7], 'w8', FORMAT, 1.5),
  ],
  [
    'a clear at a fractional number under the same fractional rank',
    tailOf([clr(1.5)], 1.5),
    null,
  ],
  [
    'a clear above the highest safe integer under the same rank',
    tailOf([clr(MAX + 1)], MAX + 1),
    null,
  ],
  ['a snapshot instance that is a number', null, snapOf(1, [7], 8)],
  ['a batch entry that is null', tailOf([null, bat(1)], 1), null],
  ['a batch entry that is a number', tailOf([bat(1), 5], 1), null],
];

/** One instance loads what is stored, then is asked to record, compact and clear, and the world runs until quiet. */
async function loadStored(
  log: Entry | null,
  snap: Entry | null,
  fail: 'none' | 'log' | 'snap' = 'none',
  cfg: Cfg = CLEAN,
) {
  const w = new World(cfg);
  if (log) w.store.set(LOG, log);
  if (snap) w.store.set(SNAP, snap);
  const before = JSON.stringify([...w.store]);
  const j = w.open();
  j.load();
  for (let c = callOf(w, j); c && c.kind === 'get'; c = callOf(w, j))
    if (fail === c.key.slice(2)) await w.failRead(c, 'read failed');
    else await w.read(c);
  const lastRead = w.log.length;
  const g = j.record([99]);
  const k = j.compact();
  const x = j.clear();
  for (let guard = 0; guard < 100; guard++) {
    const xs = options(w, () => 0.5, 0, false);
    if (!xs.length) break;
    await xs[0]();
  }
  await nextMacrotask();
  return {
    load: outcome(w, 'L' + j.id),
    loaded: loadedAs(w, 'L' + j.id),
    later: [g, k, x].map((h) => outcome(w, h)),
    issued: w.log.filter(
      (e, i) => i >= lastRead && e.k === 'issue' && e.inst === j.id,
    ).length,
    unchanged: JSON.stringify([...w.store]) === before,
  };
}

const NOT_LOADED_3 = [
  `rejected: ${NOT_LOADED}`,
  `rejected: ${NOT_LOADED}`,
  `rejected: ${NOT_LOADED}`,
];
describe('IMPL journal claim: 12 the domain of stored values', () => {
  it('every value inside the format loads, at each bound, with the state and the tip it holds', async () => {
    const wrong: string[] = [];
    for (const [n, l, s, want] of READABLE) {
      const r = await loadStored(l, s);
      if (
        r.load !== 'resolved' ||
        JSON.stringify(r.loaded) !== JSON.stringify(want)
      )
        wrong.push(n);
    }
    expect(wrong).toEqual([]);
  });
  it('one step outside each bound, from either side, of either key, and each wrong type or missing field, makes load reject as unreadable; the instance then issues no call at any later step and the store is unchanged', async () => {
    const wrong: string[] = [];
    for (const [n, l, s] of UNREADABLE_CASES) {
      const r = await loadStored(l, s);
      if (
        !(
          r.load === `rejected: ${UNREADABLE}` &&
          JSON.stringify(r.later) === JSON.stringify(NOT_LOADED_3) &&
          r.issued === 0 &&
          r.unchanged
        )
      )
        wrong.push(n);
    }
    expect(wrong).toEqual([]);
  });
  for (const [which, l, s] of [
    ['the log read', tailOf([bat(1)]), null],
    [
      'the snapshot read, after the log read succeeded,',
      tailOf([bat(1)]),
      null,
    ],
    [
      'the snapshot read, after the log read succeeded, with a snapshot stored,',
      tailOf([bat(3, [8])]),
      snapOf(2),
    ],
  ] as const)
    it(`${which} failing makes load reject as unreadable; the instance then issues no call at any later step and the store is unchanged`, async () => {
      const fail = which.startsWith('the log') ? 'log' : 'snap';
      const r = await loadStored(l, s, fail);
      expect([r.load, r.later, r.issued, r.unchanged]).toEqual([
        `rejected: ${UNREADABLE}`,
        NOT_LOADED_3,
        0,
        true,
      ]);
    });
});

const clean = (p: Pinned) => expect(red(p)).toEqual([]);
const claimsOf = claimsBy;
const splitLoad = async (w: World, j: Journal) => {
  j.load();
  for (let g = 0; g < 20; g++) {
    const c = callOf(w, j);
    if (c && c.kind === 'get') await w.read(c);
    else if (j.tickPending) await w.tick(j);
    else break;
  }
};
const splitAppend = async (w: World, j: Journal, rs: readonly Rec[]) => {
  const g = j.record(rs);
  await w.tick(j);
  await go(w, callOf(w, j));
  return g;
};

describe('IMPL journal claim: what close() hands over, against a live writer', () => {
  for (const order of ['handedFirst', 'liveFirst'] as const)
    it(`A and B load the empty journal; A record(1); close() hands over 1; B appends 2 at 1; ${order}: exactly one STORED, the handed group rejects closed, fresh load holds the winner only`, async () => {
      const w = new World(CLEAN);
      const a = w.open();
      const b = w.open();
      await loadNow(w, a);
      await loadNow(w, b);
      const ga = a.record([1]);
      await a.close();
      const ca = claimsOf(w, a)[0];
      const gb = b.record([2]);
      await w.tick(b);
      const cb = callOf(w, b);
      if (order === 'handedFirst') {
        await go(w, ca);
        await go(w, cb);
      } else {
        await go(w, cb);
        await go(w, ca);
      }
      const p = await done(w, { ga, gb });
      clean(p);
      expect(outcome(w, ga)).toBe('rejected: closed');
      expect(outcome(w, gb)).toBe(
        order === 'handedFirst' ? 'rejected: moved' : 'resolved',
      );
      expect(p.fresh?.state).toEqual(order === 'handedFirst' ? [1] : [2]);
    });

  it('two closes hand over at the same rank: the first to land is STORED, the second REFUSED, both groups reject closed', async () => {
    const w = new World(CLEAN);
    const a = w.open();
    const b = w.open();
    await loadNow(w, a);
    await loadNow(w, b);
    const ga = a.record([1]);
    await a.close();
    const gb = b.record([2]);
    await b.close();
    const ca = claimsOf(w, a)[0];
    const cb = claimsOf(w, b)[0];
    await go(w, cb);
    await go(w, ca);
    const p = await done(w, { ga, gb });
    clean(p);
    expect([ca.landed, cb.landed]).toEqual(['refused', 'stored']);
    expect([outcome(w, ga), outcome(w, gb)]).toEqual([
      'rejected: closed',
      'rejected: closed',
    ]);
    expect(p.fresh?.state).toEqual([2]);
  });

  it('a handed-over append answered UNKNOWN early, landing after another writer loaded the empty journal: that writer is REFUSED and ends moved, the fresh load holds the handed record', async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    const ga = a.record([1]);
    await a.close();
    const ca = claimsOf(w, a)[0];
    await w.answer(ca, 'unknown', 'io');
    const b = w.open();
    await loadNow(w, b);
    const gb = b.record([2]);
    await w.tick(b);
    const cb = callOf(w, b);
    w.land(ca);
    await go(w, cb);
    w.probe(b);
    const p = await done(w, { ga, gb });
    clean(p);
    expect([outcome(w, ga), outcome(w, gb)]).toEqual([
      'rejected: closed',
      'rejected: moved',
    ]);
    expect(b.durable()).toEqual({ rank: 0, inst: '' });
    expect(p.fresh?.state).toEqual([1]);
  });
});

describe('IMPL journal claim: a handed-over clear never wipes what another writer stored after it', () => {
  it('A appends 1; B loads at 1 and appends 2 STORED; A clear(); close(): the clear at 2 is REFUSED, the fresh load holds [1, 2]', async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    const b = w.open();
    await loadNow(w, b);
    const gb = await append(w, b, [2]);
    const x = a.clear();
    await a.close();
    const cx = claimsOf(w, a).at(-1) ?? null;
    await go(w, cx);
    const p = await done(w, { x, gb });
    clean(p);
    expect(cx?.landed).toBe('refused');
    expect(outcome(w, gb)).toBe('resolved');
    expect(p.fresh?.state).toEqual([1, 2]);
  });
  for (const first of ['clear', 'append'] as const)
    it(`A appends 1; B loads at 1; A clear(); close() hands the clear at 2; B appends 2; the ${first} lands first`, async () => {
      const w = new World(CLEAN);
      const a = w.open();
      await loadNow(w, a);
      await append(w, a, [1]);
      const b = w.open();
      await loadNow(w, b);
      const x = a.clear();
      await a.close();
      const cx = claimsOf(w, a).at(-1) ?? null;
      const gb = b.record([2]);
      await w.tick(b);
      const cb = callOf(w, b);
      if (first === 'clear') {
        await go(w, cx);
        await go(w, cb);
      } else {
        await go(w, cb);
        await go(w, cx);
      }
      const c = w.open();
      await loadNow(w, c);
      const gc = await append(w, c, [3]);
      const p = await done(w, { x, gb, gc });
      clean(p);
      expect(outcome(w, x)).toBe('rejected: closed');
      expect(outcome(w, gb)).toBe(
        first === 'clear' ? 'rejected: moved' : 'resolved',
      );
      expect(outcome(w, gc)).toBe('resolved');
      expect(p.fresh?.state).toEqual(first === 'clear' ? [3] : [1, 2, 3]);
    });
});

describe('IMPL journal claim: what close() hands over: trims, snapshots and the window after an answer', () => {
  it("A's snapshot claim at 2 is REFUSED by B's equal one; A record(3); close(): the hand-over trims to 2 and is STORED", async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    await append(w, a, [2]);
    const b = w.open();
    await loadNow(w, b);
    await compactNow(w, b);
    const k = await compactNow(w, a);
    const mark = String(w.log.length);
    const g = a.record([3]);
    await a.close();
    await go(w, claimsOf(w, a).at(-1) ?? null);
    const p = await done(w, { k, g, mark });
    clean(p);
    expect(outcome(w, k)).toBe('resolved');
    expect(trace(p, a.id)).toContain('append 3 over [3] holding [3]');
    expect(p.fresh?.state).toEqual([1, 2, 3]);
  });

  for (const how of ['stored', 'unknown', 'refused'] as const)
    it(`split world: A's append of 1 is out with 2 queued behind it; it is answered ${how}; close() before A's next step`, async () => {
      const w = new World(CLEAN);
      w.split = true;
      const a = w.open();
      const b = w.open();
      await splitLoad(w, a);
      await splitLoad(w, b);
      if (how === 'refused') await splitAppend(w, b, [50]);
      const g1 = a.record([1]);
      await w.tick(a);
      const c1 = callOf(w, a);
      const g2 = a.record([2]);
      if (c1) w.land(c1);
      if (c1 && how === 'unknown') await w.answer(c1, 'unknown', 'io');
      else await answerTruth(w, c1);
      const before = claimsOf(w, a).length;
      await a.close();
      const handed = claimsOf(w, a).slice(before);
      for (const c of handed) await go(w, c);
      await w.tick(a);
      const p = await done(w, { g1, g2 });
      clean(p);
      expect(handed.length).toBe(0);
      expect(outcome(w, g2)).toBe(
        how === 'stored'
          ? 'rejected: closed'
          : how === 'unknown'
            ? 'rejected: io'
            : 'rejected: moved',
      );
      expect(p.fresh?.state).toEqual(
        how === 'stored' ? [1, 2] : how === 'unknown' ? [1] : [50],
      );
    });

  for (const how of ['stored', 'refused', 'unknown'] as const)
    it(`split world: compact() out, clear() waiting behind it; the snapshot answered ${how}; close() before the next step`, async () => {
      const w = new World(CLEAN);
      w.split = true;
      const a = w.open();
      await splitLoad(w, a);
      await splitAppend(w, a, [1]);
      await w.tick(a);
      await splitAppend(w, a, [2]);
      await w.tick(a);
      if (how === 'refused') {
        const b = w.open();
        await splitLoad(w, b);
        const kb = b.compact();
        await w.tick(b);
        await go(w, callOf(w, b));
        expect(outcome(w, kb)).toBe('resolved');
      }
      const k = a.compact();
      await w.tick(a);
      const cs = callOf(w, a);
      const x = a.clear();
      if (cs) w.land(cs);
      if (cs && how === 'unknown') await w.answer(cs, 'unknown', 'io');
      else await answerTruth(w, cs);
      const before = claimsOf(w, a).length;
      await a.close();
      const handed = claimsOf(w, a).slice(before);
      for (const c of handed) await go(w, c);
      await w.tick(a);
      const p = await done(w, { k, x });
      clean(p);
      expect(handed.length).toBe(0);
      expect(outcome(w, x)).toBe(
        how === 'unknown' ? 'rejected: io' : 'rejected: closed',
      );
      expect(p.fresh?.state).toEqual(how === 'unknown' ? [1, 2] : []);
    });

  it('split world, trigger 2: the third STORED append wants a compaction; record(4); close() in the window hands over 4 over [1..4], no snapshot; B (trigger 2) loads, record(5): snapshot at 4 then append 5 over [5]', async () => {
    const w = new World(cfgOf('none', { trigger: 2 }));
    w.split = true;
    const a = w.open();
    await splitLoad(w, a);
    for (const r of [1, 2]) {
      await splitAppend(w, a, [r]);
      await w.tick(a);
    }
    await splitAppend(w, a, [3]);
    const mark = String(w.log.length);
    const g = a.record([4]);
    const before = claimsOf(w, a).length;
    await a.close();
    const handed = claimsOf(w, a).slice(before);
    for (const c of handed) await go(w, c);
    const b = w.open();
    await splitLoad(w, b);
    const g5 = b.record([5]);
    for (let i = 0; i < 6; i++) {
      if (b.tickPending) await w.tick(b);
      else await go(w, callOf(w, b));
    }
    const p = await done(w, { g, g5, mark });
    clean(p);
    expect(trace(p, a.id)).toContain('append 4 over [1, 2, 3, 4] holding [4]');
    expect(handed.map((c) => c.key)).toEqual([LOG]);
    expect(outcome(w, g5)).toBe('resolved');
    expect(p.fresh?.state).toEqual([1, 2, 3, 4, 5]);
  });

  it('a close twice, then record(), compact(), clear(), load(): nothing more is issued; durable() and failed() unchanged by the handed batch landing', async () => {
    const w = new World(CLEAN);
    const a = w.open();
    await loadNow(w, a);
    await append(w, a, [1]);
    const g = a.record([2]);
    await a.close();
    await a.close();
    const n = claimsOf(w, a).length;
    const d0 = JSON.stringify([a.durable(), a.failed()]);
    const late = [a.record([3]), a.compact(), a.clear()];
    a.load();
    await go(w, claimsOf(w, a).at(-1) ?? null);
    await w.tick(a);
    w.probe(a);
    const p = await done(w, { g });
    clean(p);
    expect(claimsOf(w, a).length).toBe(n);
    expect(JSON.stringify([a.durable(), a.failed()])).toBe(d0);
    expect(late.map((h) => outcome(w, h))).toEqual([
      'rejected: closed',
      'rejected: closed',
      'rejected: closed',
    ]);
    expect(p.fresh?.state).toEqual([1, 2]);
  });
});
// ---- end of model lines 7261-8016 ----
