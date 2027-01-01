import { describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 300_000 });

// ─────────────────────────────────────────────────────────────────────────────
// Receive and hydrate, whole or not at all: a pure model. Nothing here imports the store.
//
// A replica keeps registers (per path: one write per origin, and how far each origin is cited),
// a cache of each register's fold, a number per origin (the highest version taken), the document
// it shows, the baseline its own writes are diffed from, and a queue of own writes that wait to
// be told. Taking an envelope or a checkpoint runs code the replica does not own. That code is
// of two kinds, and the rules are sorted by the kind:
//   told    a subscriber, when it is told of an own write; the gap callback, when it is told of
//           a gap. Each exists to act on what it hears.
//   asked   the clock (`observe`, `next`), the emission floor, a fold, the document's comparator,
//           and whoever watches the document or the public `behind` and so runs while the
//           replica sets a signal. Each is called for an answer.
//
// The rules (`RULES` below):
//   1  a raise, from any of them, leaves the replica whole. One undo list from the fold's first
//      write to the document's set. The document decides: after its set raised, the very object
//      the step set means the envelope happened, the object from before means it did not. The
//      number is written, then the baseline; what was raised first is what the caller hears.
//      A third object, or a read that raises, is the answer of a document that is not a plain
//      signal: undo, leave the number, move the baseline to what the document shows (after a
//      read that raised there is nothing to move it to, and it stays).
//   2  asked code may not call the replica. A call that writes (`receive`, `hydrate`, an own
//      emission) made while asked code runs is refused with an error, covered envelope or not.
//      The error is a raise like any other. A flush made there does nothing. A read answers.
//      A checkpoint is refused whenever asked code runs: inside a step the registers are half
//      written, and outside one a take-up is half done. It flushes first and shows the document
//      as of that flush, so a write a subscriber makes while it is told is not in it. One
//      counter, raised around each call to asked code, is how the replica knows; told code
//      runs with the counter where it was.
//   3  a write asked code makes to the document is an own write, stamped before anything of the
//      envelope or the checkpoint is written. `receive` and `hydrate` open the same way: the own
//      write is taken up until nothing is pending, the clock observes everything the call
//      brings, the own write is taken up again until nothing is pending. Then the step. Each
//      "until nothing is pending" is at most a hundred take-ups; past that the call raises an
//      error of its own and has not happened. A flush takes the own write up once. A write
//      asked code makes inside the step is an error: when the registers are written and
//      before the document is set, a document that is not the object the step began with
//      undoes the step and ends the call with an error of its own. The write stays pending
//      and goes out as an own write, which has seen nothing of the undone step.
//   4  told code may call back, and the result is as the same things done in turn. Own writes
//      go out through one queue, oldest first, each subscriber in turn; nobody is told inside a
//      receive or a hydrate; a call that finds a write being told finishes it first; a write
//      leaves the queue when the call that began its telling ends; a hydrate replays the
//      caller's tail and every own write whose telling has not ended. The gap callback runs
//      first, and the number is read again after it. A replica without a driver leaves the
//      telling after a receive to its next tick, and every outermost call (a receive, a hydrate,
//      a flush, a tick, an own emission) that ends with an own write queued or pending makes
//      that tick run.
// All of it is stated for a replica whose own number is at or above what any checkpoint or tail
// brings of its origin. A hydrate learns the own number with the load, whole or not at all.
//
// Checked against twins, for one raise at every call and for every pair:
//   A1  the state after is that of a twin whose call stopped before the step, or of a clean one.
//       The clock is part of the state.
//   A2  the number says an envelope of another origin is held exactly when the registers hold
//       it, wherever it did before the call. After a call that did not raise as well (`clean
//       A2`), also a hydrate from a checkpoint that lacks what the replica held: the number of
//       another origin falls to the checkpoint's, so a second delivery is taken. One exception is
//       counted: a checkpoint with a hole in it, whose own number covers a write it lacks, brings
//       that number along (known, and not mended here).
//   A3  the document shows what the registers fold to, wherever it did before.
//   A4  delivering again, clean, ends in the state of a twin that never met a raise.
//   A5  every subscriber has heard what the twin's has.
//   A6  after a raise the only foreign code that runs is whoever watches `behind`, and nothing
//       of the replica changes after that call.
//   A7  what was raised first is what the caller hears.
//   A8  the clock is at or past every stamp the registers hold.
//   A9  nothing a call sets while it runs is left set, read the moment it ends.
//   B5  outside a step no foreign code finds a number over an envelope no register holds.
// The twins run the same code, so a flaw both share is invisible to them. Every run of every
// sweep therefore ends the same way, with checks that read one replica and the record the
// model keeps beside it (`Seen`): `atRest` straight after the call, `atLast` at the end.
//   A9 again, and `tick`: one tick (one flush, with a driver) leaves nothing queued and
//   nothing pending;
//   `new`: an own write made after everything else is stamped and is what its register folds
//   to;
//   every write to the document is stamped before the clock is asked and before a step
//   writes over it, and is not left unstamped at the end. The exception is what a fold wrote
//   inside a step to a path that step sets, and whatever the comparator wrote: the step's own
//   set writes over those;
//   an own write cites what its register held live when it was written and nothing its writer
//   never saw (its origin's own earlier writes aside, which the document showed it), and a
//   write that a register holds has covered what it cites;
//   every value the replica sends was written to the document by the user or by foreign code;
//   no own version is used twice, counting the versions a checkpoint or a tail brought;
//   every subscriber hears every own write once, in the order they were made, except the one
//   that raised on it and those after it that had not been told by then;
//   nobody is told while a receive or a hydrate has its step still to come, nor by a receive
//   of a replica without a driver;
//   the clock is at or past every stamp a register holds, the document shows what each
//   register folds to (a lost own write aside), every write in a register has an arrival, and
//   `applied` is at or past every write a register holds;
//   after a clean hydrate (`peer`) the registers and the own number are those of a replica of
//   another name that received the checkpoint's envelopes one by one and then what the first
//   replica told, every other number is the higher of what it was and what the checkpoint
//   says, and the document is the checkpoint's with what the registers fold to.
// The record is written where a thing happens (who is told what, who raised, which calls are
// under way), and a check works out the rest: the replica cannot excuse itself. The trace
// that the runs of told code replay is placed by the harness from the foreign calls it sees,
// so a call the replica drops is still replayed.
// Each check has a rule set that makes it speak, or a state spoiled by hand, asserted below.
//
// KNOWN, pinned and not these rules': a new replica that goes on under an old
// origin without `restore` is below what the checkpoint or the tail brings of it, and uses a
// version of the earlier life again. The tests of it hold what happens, and the forms that
// were tried.
//
// What the wake after every call costs: asked code that writes and ticks each time it is asked
// ticks without end, where it stopped with its write stranded.
//
// What a raise in the own write's own path leaves (its floor, the clock's `next`, its fold, the
// watcher told when its baseline moves) is not decided here: that write is lost as it is today,
// in every rule set, and the envelope is only required to add nothing to it.
//
// NON-COVERAGE (what this model abstracts away):
// - the tree: paths are flat, so no ancestor, graft, placement, clear or delete
// - folds other than "highest stamp, then origin"; epochs, floors as values, frontiers, scopes.
//   The order in which writes arrived is kept and put back; the scoped write that reads it is
//   not modeled
// - telling inside the receive, in any form: this file holds the rule that tells after
// - the calls that write, one by one: `emit` stands for every own emission, and for `restore`,
//   `seed`, `settle`, `adopt` and `destroy`
// - a document that is not a plain signal, beyond rule 1's third answer: a setter that stored
//   and then shows the old object is taken as "did not happen", and nothing is promised. One
//   that cannot be read after it stored has what it shows sent as an own write by the next
//   flush; a test holds that as the cost
// - code the document's own set calls that sets the document again from there and then raises:
//   it gets the third answer, and its write is not sent
// - a fold or a comparator that changes the document or a register in place
// - a comparator that answers "equal" for a changed document
// - two stamps that are equal: every envelope has a stamp of its own
// - `behind` as a value: only that its watchers are called, at every change of the baseline and
//   of the queue; a real watcher is told once until it has looked
// - the driver: its run is a flush. The tick of a replica without one is an effect that runs
//   when the document changed or the replica woke it, and then flushes
// - a raise from code the replica owns; validation, protocol versions, generations
// - callers: what a transport does with the raise, and whether it delivers again
// - more than two raises in one call, envelopes beyond three in the sweeps and six in the
//   random runs, two remote origins and one own, two paths, three subscribers
// - the random runs of told code with more than one raise, and with asked code that acts in
//   the same run: the two kinds are swept apart
// The sweeps that take minutes run with MMSTACK_NIGHTLY=1.
// - a subscriber added or removed while own writes are told; the own list with a cap
// - an own emission as the outermost call in the sweeps of asked code: one test holds its wake
// - an own emission that sets the document itself (`emitOps` for a peer's write, a write under
//   a frontier): `emit` here is a write and a flush. What asked code writes while such an
//   emission is stamped is held by scenarios on the real store
// - a function given as `emit.added`: asked code that is called before the baseline moves, so
//   a raise from it leaves the write pending
// - a checkpoint taken after rule 1's third answer: the baseline is then what the document
//   shows, which no register holds, and the checkpoint shows it
// - an origin continued by a replica that was given less than the earlier one told: the
//   versions it was not given can be used again, and no rule here can know
// - a getter on a record of the document, or on a field of an envelope or a checkpoint: asked
//   code the store runs when it reads the value. Values here are numbers and an envelope is
//   read whole, so nothing is walked; scenarios on the real store hold it
// - how often the clock is asked: once here for everything a call brings, where the store asks
//   once for each stamp. A clock that writes on one call and raises on the next is not here
// - a pending write as an object: here a write is pending when a value differs, in the store
//   when the document is another object. Every write here makes another object, so a fold
//   that sets the value already there raises here as it does there
// - the extra call a development build makes to a custom fold that stands alone
// - that a second delivery ends as a delivery with no raise: it is not promised. An own write
//   made on the way is beside the envelope's as any two writes made at once. A test holds
//   which writers leave another document
// ─────────────────────────────────────────────────────────────────────────────

type Dot = { readonly o: string; readonly s: number };
type Op = {
  readonly path: string;
  readonly value: number;
  readonly cites: readonly Dot[];
};
type Env = {
  readonly id: string;
  readonly origin: string;
  readonly version: number;
  readonly stamp: number;
  readonly ops: readonly Op[];
};
type Sib = { readonly s: number; readonly value: number };
type Cell = {
  sibs: Map<string, Sib>;
  water: Map<string, number>;
  sig: string;
  shown: number | undefined;
};
type Doc = Readonly<Record<string, number>>;

type Checkpoint = {
  readonly doc: Doc;
  readonly cells: readonly (readonly [
    string,
    readonly [string, Sib][],
    readonly [string, number][],
  ])[];
  readonly wm: readonly (readonly [string, number])[];
};

type Kind =
  // told
  | 'gap'
  | 'send'
  // asked
  | 'observe'
  | 'next'
  | 'floor'
  | 'own-fold'
  | 'fold'
  | 'equal'
  | 'notify'
  // whoever watches the public `behind`, told when: an own write was taken up and the baseline
  // moved to it; the baseline moved with an envelope or a checkpoint; an own write joined the
  // queue; an own write left the queue
  | 'behind-own'
  | 'behind-base'
  | 'behind-queued'
  | 'behind-told';

/** One write to the document, by the user or by foreign code: the model's record, not the replica's. */
type Written = {
  readonly path: string;
  readonly value: number;
  /** The foreign call that was running, or the user. */
  readonly by: string;
  readonly step: number;
  readonly inStep: boolean;
  /** Every write its register held then: all its writer can have observed. */
  readonly held: ReadonlySet<string>;
  /** The writes of other origins that were live in its register then: what it writes over. */
  readonly live: readonly Dot[];
  stamped?: Env;
  /** Its take-up raised: lost as it is today. */
  dropped?: boolean;
};

/**
 * The caller's own tail. `live0` and `live1`: the list the first or the last subscriber adds to
 * as it is called. `copy0`: a copy of the first one's. `late0`: the first one's, kept by a
 * subscriber that adds a write only when it is done with it, so the write it is being told of
 * is not there yet.
 */
type TailKind = 'none' | 'live0' | 'live1' | 'copy0' | 'late0';
type Act =
  | { readonly t: 'write'; readonly path: string; readonly value: number }
  | { readonly t: 'flush' }
  | { readonly t: 'tick' }
  | { readonly t: 'receive'; readonly env: Env }
  | {
      readonly t: 'hydrate';
      readonly state: Checkpoint | 'self';
      readonly tail: TailKind;
    }
  | { readonly t: 'emit'; readonly path: string; readonly value: number }
  | { readonly t: 'snapshot' };

/** A receive or a hydrate that is under way. `closing`: its step is over, it may tell. */
type Frame = { readonly call: 'receive' | 'hydrate'; closing: boolean };

/** A call told code made, until the point where it takes effect is known. */
type Waiting = { readonly act: Act; state: 'new' | 'gap' | 'done' };

/**
 * What the model records beside a replica. No rule reads it, and each entry is a fact noted
 * where it happens: what a check concludes from it is worked out by the check.
 */
type Seen = {
  /** Per subscriber, the own writes it was called with and did not raise on, in call order. */
  heard: Env[][];
  /** Per subscriber, the own writes it is being called with right now. */
  calling: Env[][];
  /**
   * Per own write, the subscribers that will never hear it: the one that raised when it was
   * told of it, and those after it that had not been told by then.
   */
  lost: Map<Env, Set<number>>;
  /** Every own write that was stamped and folded, in that order. */
  own: Env[];
  /** Every envelope a fold was begun for, own or not. */
  folded: Env[];
  frames: Frame[];
  waiting: Waiting[];
  gaps: string[];
  gapRaised: Set<Env>;
  /** How often a hydrate wrote the numbers of its checkpoint. */
  renumbered: number;
  /** Envelopes the gap callback's doing had covered before the receive went on. */
  refusedCovered: Set<Env>;
  lastSet: Map<string, Written | 'replica'>;
  steps: number;
  loads: number;
  /** The highest version of its own origin the replica was given or has used. */
  ownKnown: number;
  running: string[];
  faults: string[];
  refused: string[];
  snapshots: Checkpoint[];
  trace?: Act[];
};

type Replica = {
  readonly me: string;
  readonly deferred: boolean;
  cells: Map<string, Cell>;
  /** When each register's write of each origin arrived: a scoped write cites by this order. */
  arrived: Map<string, number>;
  arrivals: number;
  applied: Map<string, number>;
  numbers: Map<string, number>;
  doc: Doc;
  baseline: Doc;
  clock: number;
  /** Own writes that wait to be told. One that subscribers are being told of is still here. */
  queue: Env[];
  /** The own writes whose telling has begun and not ended, each with the next subscriber. */
  telling: Map<Env, number>;
  recent: Env[];
  /** How many receives and hydrates are under way. */
  busy: number;
  /** A step is between its first write and its end. */
  inStep: boolean;
  /** How many calls to asked code are under way. */
  asked: number;
  /** Without a driver: the tick has something to look at. */
  tickDue: boolean;
  seen: Seen;
};

class Raised extends Error {
  constructor(
    readonly kind: Kind,
    readonly at: number,
  ) {
    super(`${kind}@${at}`);
  }
}

class Refused extends Error {
  constructor(readonly method: string) {
    super(`${method} was called from code that is only asked for an answer`);
  }
}

class Wrote extends Error {
  constructor() {
    super(
      'code that is only asked wrote the document while an envelope or a checkpoint was being taken',
    );
  }
}

class Unending extends Error {
  constructor() {
    super('code that is only asked keeps writing the document');
  }
}

/** The code the replica does not own: every call is counted, and the chosen ones raise. */
type World = {
  calls: number;
  readonly throwAt: ReadonlySet<number>;
  first: unknown;
  firstKind: Kind | undefined;
  firstAt: number;
  /** How many of the chosen calls were reached and raised. */
  raised: number;
  /** The document is not a plain signal: reading it raises. */
  unreadable?: boolean;
  /** Foreign code that does something before it returns. */
  hook?: (i: number, kind: Kind, note?: string) => void;
};

const world = (throwAt: readonly number[] = []): World => ({
  calls: 0,
  throwAt: new Set(throwAt),
  first: undefined,
  firstKind: undefined,
  firstAt: -1,
  raised: 0,
});

const call = (w: World, kind: Kind, note?: string): void => {
  const i = w.calls++;
  const noted = (e: unknown): void => {
    if (w.firstAt >= 0) return;
    w.first = e;
    w.firstKind = kind;
    w.firstAt = i;
  };
  try {
    w.hook?.(i, kind, note);
  } catch (e) {
    noted(e);
    throw e;
  }
  if (!w.throwAt.has(i)) return;
  const e = new Raised(kind, i);
  noted(e);
  w.raised++;
  throw e;
};

type Rules = {
  readonly name: string;
  // rule 1
  readonly numberFirst?: boolean;
  readonly noUndo?: boolean;
  /** The undo leaves the arrival order as the failed fold wrote it. */
  readonly orderStays?: boolean;
  readonly onSetRaise: 'decide' | 'undo' | 'commit';
  /** A third object after the set raised: `heal` is the rule. */
  readonly third: 'heal' | 'commit' | 'undoOnly';
  readonly baselineFirst?: boolean;
  readonly lateRaiseHeard?: boolean;
  readonly swallows?: boolean;
  readonly clockStays?: boolean;
  /** The baseline moves to the whole document the step set, not by the envelope's writes alone. */
  readonly baselineWhole?: boolean;
  /** The number is written as the envelope arrives, before the opening. */
  readonly numberAtArrival?: boolean;
  /** The number is written only when the document moved. */
  readonly numberOnlyWhenShown?: boolean;
  /** The step's mark is cleared where the step ends well, not wherever it ends. */
  readonly markAtEnd?: boolean;
  /** The count of calls under way is put back where the call ends well, not wherever it ends. */
  readonly busyAtEnd?: boolean;
  // a hydrate
  /** Where the checkpoint has no register the old document stays. */
  readonly keepsOldDoc?: boolean;
  readonly appliedStays?: boolean;
  /** The numbers of other origins are the higher of both, not the checkpoint's. */
  readonly numbersKept?: boolean;
  // rule 2
  readonly askedMayCall?: boolean;
  readonly askedFlushRuns?: boolean;
  readonly snapshotInside?: boolean;
  /** A checkpoint asked for by asked code outside a step is answered. */
  readonly snapshotAsked?: boolean;
  /** A checkpoint is read without the flush before it. */
  readonly snapshotNoFlush?: boolean;
  /** A checkpoint shows the document as it is, not as of the last take-up: the store's today. */
  readonly snapshotLive?: boolean;
  /** The refusal comes after the own write was taken up. */
  readonly refusesLate?: boolean;
  /** A covered envelope returns before the refusal is looked at. */
  readonly coveredFirst?: boolean;
  // rule 3
  readonly takes?: 'once' | 'twice';
  readonly noFirstTake?: boolean;
  readonly noSecondTake?: boolean;
  /** How many times an opening takes the own write up before it gives up. */
  readonly takeUpBound: number;
  /** The clock observes after the last take-up, as the step begins. */
  readonly clockInside?: boolean;
  /** A hydrate's clock observes the tail's stamps inside its step. */
  readonly tailClockInside?: boolean;
  // rule 4
  readonly queue: true | 'oneLoop' | 'nestedEnds';
  readonly ownInTail: true | 'notInFlight' | false;
  readonly noReread?: boolean;
  /**
   * `everyCall` is the rule: a receive, a hydrate, a flush, a tick and an own emission each wake
   * the tick. `receiveAndHydrate`: only those two do. `queued`: those two, for a queued write only.
   */
  readonly wakes: 'everyCall' | 'receiveAndHydrate' | 'queued' | 'never';
  /** An own emission does not wake the tick. */
  readonly emitNoWake?: boolean;
  /** A receive, a hydrate or a flush made inside another call tells at its own end. */
  readonly tellsInside?: boolean;
  readonly tellsAfterRaise?: boolean;
  readonly gapAfterOpening?: boolean;
  /** A replica without a driver tells at the end of a receive. */
  readonly tellsAtOnce?: boolean;
  readonly tailIgnored?: boolean;
  /** After the gap callback the envelope is refused if its origin's number moved at all. */
  readonly rereadStrict?: boolean;
  /** A receive made while an own write is being told does nothing. */
  readonly dropsWhileTelling?: boolean;
  /** A subscriber's raise takes every other waiting write off the queue. */
  readonly raiseDropsQueue?: boolean;
  // the own number of an origin that goes on from an earlier life: not these rules'
  /**
   * `last` is the rule: the own number is learned with the load, at the end of the step. The
   * others are forms that were tried for a replica that goes on from an earlier life.
   */
  readonly ownNumber:
    | 'last'
    | 'first'
    | 'afterTake'
    | 'putBack'
    | 'putBackUnused';
  readonly ownEchoTaken?: boolean;
  // not rules: what the store does today and the rules stand on, dropped to show a check speaks
  readonly citesOwnOnly?: boolean;
  readonly foldIgnoresCites?: boolean;
  /** The step sets the document it read before the fold. */
  readonly docReadFirst?: boolean;
  /** A step goes on after asked code wrote the document inside it. */
  readonly stepWriteAllowed?: boolean;
  /** The take-up after the clock has no bound of its own. */
  readonly secondUnbounded?: boolean;
};

const RULES: Rules = {
  name: 'RULES',
  onSetRaise: 'decide',
  third: 'heal',
  queue: true,
  ownInTail: true,
  takeUpBound: 100,
  wakes: 'everyCall',
  ownNumber: 'last',
};
const without = (name: string, change: Partial<Rules>): Rules => ({
  ...RULES,
  ...change,
  name,
});

// rule 1
const NUMBER_FIRST = without('NUMBER_FIRST', { numberFirst: true });
const NO_UNDO = without('NO_UNDO', { noUndo: true });
const ORDER_STAYS = without('ORDER_STAYS', { orderStays: true });
const UNDO_ALWAYS = without('UNDO_ALWAYS', { onSetRaise: 'undo' });
const COMMIT_ALWAYS = without('COMMIT_ALWAYS', { onSetRaise: 'commit' });
const BASELINE_FIRST = without('BASELINE_FIRST', { baselineFirst: true });
const LATE_RAISE_HEARD = without('LATE_RAISE_HEARD', { lateRaiseHeard: true });
const SWALLOWS = without('SWALLOWS', { swallows: true });
const CLOCK_STAYS = without('CLOCK_STAYS', { clockStays: true });
const BASELINE_WHOLE = without('BASELINE_WHOLE', { baselineWhole: true });
const NUMBER_AT_ARRIVAL = without('NUMBER_AT_ARRIVAL', {
  numberAtArrival: true,
});
const NUMBER_ONLY_WHEN_SHOWN = without('NUMBER_ONLY_WHEN_SHOWN', {
  numberOnlyWhenShown: true,
});
const MARK_AT_END = without('MARK_AT_END', { markAtEnd: true });
const BUSY_AT_END = without('BUSY_AT_END', { busyAtEnd: true });
const KEEPS_OLD_DOC = without('KEEPS_OLD_DOC', { keepsOldDoc: true });
const APPLIED_STAYS = without('APPLIED_STAYS', { appliedStays: true });
const NUMBERS_KEPT = without('NUMBERS_KEPT', { numbersKept: true });
const THIRD_COMMITS = without('THIRD_COMMITS', { third: 'commit' });
const THIRD_UNDOES_ONLY = without('THIRD_UNDOES_ONLY', { third: 'undoOnly' });
// rule 2
const ASKED_MAY_CALL = without('ASKED_MAY_CALL', { askedMayCall: true });
const ASKED_FLUSH_RUNS = without('ASKED_FLUSH_RUNS', { askedFlushRuns: true });
const SNAPSHOT_INSIDE = without('SNAPSHOT_INSIDE', { snapshotInside: true });
const SNAPSHOT_ASKED = without('SNAPSHOT_ASKED', { snapshotAsked: true });
const SNAPSHOT_NO_FLUSH = without('SNAPSHOT_NO_FLUSH', {
  snapshotNoFlush: true,
});
const SNAPSHOT_READS_LIVE = without('SNAPSHOT_READS_LIVE', {
  snapshotLive: true,
});
const REFUSES_LATE = without('REFUSES_LATE', { refusesLate: true });
const COVERED_FIRST = without('COVERED_FIRST', { coveredFirst: true });
// rule 3
const TAKES_ONCE = without('TAKES_ONCE', { takes: 'once' });
const TAKES_TWICE = without('TAKES_TWICE', { takes: 'twice' });
const NO_FIRST_TAKE = without('NO_FIRST_TAKE', { noFirstTake: true });
const NO_SECOND_TAKE = without('NO_SECOND_TAKE', { noSecondTake: true });
const CLOCK_INSIDE = without('CLOCK_INSIDE', { clockInside: true });
const TAIL_CLOCK_INSIDE = without('TAIL_CLOCK_INSIDE', {
  tailClockInside: true,
});
const NO_BOUND = without('NO_BOUND', { takeUpBound: Infinity });
const SECOND_UNBOUNDED = without('SECOND_UNBOUNDED', { secondUnbounded: true });
const STEP_WRITE_ALLOWED = without('STEP_WRITE_ALLOWED', {
  stepWriteAllowed: true,
});
// rule 4
const ONE_LOOP = without('ONE_LOOP', { queue: 'oneLoop' });
const NESTED_ENDS = without('NESTED_ENDS', { queue: 'nestedEnds' });
const NOT_IN_FLIGHT = without('NOT_IN_FLIGHT', { ownInTail: 'notInFlight' });
const TAIL_ONLY = without('TAIL_ONLY', { ownInTail: false });
const NO_REREAD = without('NO_REREAD', { noReread: true });
const WAKES_FOR_QUEUED = without('WAKES_FOR_QUEUED', { wakes: 'queued' });
const NEVER_WAKES = without('NEVER_WAKES', { wakes: 'never' });
const WAKES_AFTER_RECEIVE_ONLY = without('WAKES_AFTER_RECEIVE_ONLY', {
  wakes: 'receiveAndHydrate',
});
const EMIT_DOES_NOT_WAKE = without('EMIT_DOES_NOT_WAKE', { emitNoWake: true });
const TELLS_INSIDE = without('TELLS_INSIDE', { tellsInside: true });
const TELLS_AFTER_RAISE = without('TELLS_AFTER_RAISE', {
  tellsAfterRaise: true,
});
const GAP_AFTER_OPENING = without('GAP_AFTER_OPENING', {
  gapAfterOpening: true,
});
const TELLS_AT_ONCE = without('TELLS_AT_ONCE', { tellsAtOnce: true });
const TAIL_IGNORED = without('TAIL_IGNORED', { tailIgnored: true });
const REREAD_STRICT = without('REREAD_STRICT', { rereadStrict: true });
const DROPS_WHILE_TELLING = without('DROPS_WHILE_TELLING', {
  dropsWhileTelling: true,
});
const RAISE_DROPS_QUEUE = without('RAISE_DROPS_QUEUE', {
  raiseDropsQueue: true,
});
// the forms tried for the own number of an origin that goes on from an earlier life
const OWN_NUMBER_FIRST = without('OWN_NUMBER_FIRST', { ownNumber: 'first' });
const OWN_NUMBER_AFTER_TAKE = without('OWN_NUMBER_AFTER_TAKE', {
  ownNumber: 'afterTake',
});
const OWN_NUMBER_PUT_BACK = without('OWN_NUMBER_PUT_BACK', {
  ownNumber: 'putBack',
});
const OWN_NUMBER_PUT_BACK_UNUSED = without('OWN_NUMBER_PUT_BACK_UNUSED', {
  ownNumber: 'putBackUnused',
});
const OWN_ECHO_TAKEN = without('OWN_ECHO_TAKEN', { ownEchoTaken: true });
// the store's own machinery
const CITES_OWN_ONLY = without('CITES_OWN_ONLY', { citesOwnOnly: true });
const FOLD_IGNORES_CITES = without('FOLD_IGNORES_CITES', {
  foldIgnoresCites: true,
});
const DOC_READ_FIRST = without('DOC_READ_FIRST', { docReadFirst: true });

// ── the replica ─────────────────────────────────────────────────────────────

const fault = (r: Replica, what: string): void => {
  r.seen.faults.push(what);
};

const refused = (r: Replica, method: string): Refused => {
  r.seen.refused.push(method);
  return new Refused(method);
};

/** A call to asked code: the counter is up while it runs. */
const asked = (r: Replica, w: World, kind: Kind, note?: string): void => {
  // rule 3: whatever was written before the clock is asked has been stamped by then
  if (kind === 'observe' && !r.inStep)
    for (const [p, last] of r.seen.lastSet)
      if (
        last !== 'replica' &&
        !last.stamped &&
        !last.dropped &&
        r.doc[p] !== r.baseline[p]
      )
        fault(r, `pending when the clock observed: ${p}=${last.value}`);
  r.asked++;
  r.seen.running.push(kind);
  try {
    call(w, kind, note);
  } finally {
    r.seen.running.pop();
    r.asked--;
  }
};

/** A call to told code: the counter stays where it was. */
const told = (r: Replica, w: World, kind: Kind, note?: string): void => {
  if (r.inStep || r.seen.running.some((k) => k !== 'gap' && k !== 'send'))
    fault(r, `${kind} told from inside`);
  r.seen.running.push(kind);
  try {
    call(w, kind, note);
  } finally {
    r.seen.running.pop();
  }
};

/**
 * Subscriber `k` is told of an own write. Who heard what, who is being told and who raised are
 * noted here, at the call; so is whether a receive or a hydrate is under way.
 */
const tell = (r: Replica, w: World, k: number, env: Env): void => {
  const seen = r.seen;
  if (seen.frames.some((f) => !f.closing))
    fault(r, `${env.id} told inside a receive or a hydrate`);
  else if (seen.frames.at(-1)?.call === 'receive' && r.deferred)
    fault(r, `${env.id} told by a receive of a replica without a driver`);
  seen.heard[k].push(env);
  seen.calling[k].push(env);
  try {
    told(r, w, 'send', `${k}`);
  } catch (e) {
    seen.heard[k].splice(seen.heard[k].lastIndexOf(env), 1);
    const lost = seen.lost.get(env) ?? new Set<number>();
    lost.add(k);
    seen.heard.forEach((heard, j) => {
      if (j > k && !heard.includes(env) && !seen.calling[j].includes(env))
        lost.add(j);
    });
    seen.lost.set(env, lost);
    throw e;
  } finally {
    seen.calling[k].pop();
  }
};

type Undo = (() => void)[];

const undoAll = (u: Undo): void => {
  for (let i = u.length - 1; i >= 0; i--) u[i]();
  u.length = 0;
};

const setIn = <K, V>(m: Map<K, V>, k: K, v: V, undo: Undo | null): void => {
  if (undo) {
    const had = m.has(k);
    const prev = m.get(k) as V;
    undo.push(() => {
      if (had) m.set(k, prev);
      else m.delete(k);
    });
  }
  m.set(k, v);
};

const raise = (
  m: Map<string, number>,
  k: string,
  v: number,
  undo: Undo | null,
): void => {
  const cur = m.get(k);
  if (cur === undefined || v > cur) setIn(m, k, v, undo);
};

const live = (c: Cell): [string, Sib][] =>
  [...c.sibs]
    .filter(([o, s]) => s.s > (c.water.get(o) ?? -1))
    .sort(([a], [b]) => (a < b ? -1 : 1));

/** Recomputes one register's cached fold; true when what it shows changed. The fold is asked code. */
const refresh = (
  r: Replica,
  c: Cell,
  w: World,
  kind: Kind,
  undo: Undo | null,
): boolean => {
  const l = live(c);
  const sig = JSON.stringify(l.map(([o, s]) => [o, s.s]));
  if (sig === c.sig) return false;
  const sigBefore = c.sig;
  undo?.push(() => {
    c.sig = sigBefore;
  });
  c.sig = sig;
  let next: number | undefined;
  if (l.length) {
    asked(r, w, kind);
    next = l.reduce((a, b) =>
      b[1].s > a[1].s || (b[1].s === a[1].s && b[0] > a[0]) ? b : a,
    )[1].value;
  }
  if (next === c.shown) return false;
  const shownBefore = c.shown;
  undo?.push(() => {
    c.shown = shownBefore;
  });
  c.shown = next;
  return true;
};

/** Folds one envelope into the registers; returns the paths whose shown value changed. */
const foldEnv = (
  r: Replica,
  env: Env,
  w: World,
  kind: Kind,
  undo: Undo | null,
  orderUndo: Undo | null = undo,
  ignoreCites = false,
): string[] => {
  r.seen.folded.push(env);
  raise(r.applied, env.origin, env.stamp, undo);
  // the counter itself is not put back: only the order it gives is read
  const arrival = ++r.arrivals;
  const touched: string[] = [];
  for (const op of env.ops) {
    let c = r.cells.get(op.path);
    if (!c) {
      c = { sibs: new Map(), water: new Map(), sig: '', shown: undefined };
      setIn(r.cells, op.path, c, undo);
    }
    if (!touched.includes(op.path)) touched.push(op.path);
    for (const d of op.cites) {
      if (d.o === env.origin && d.s === env.stamp) continue;
      if (!ignoreCites) raise(c.water, d.o, d.s, undo);
    }
    const best = c.sibs.get(env.origin);
    if (!best || env.stamp > best.s) {
      setIn(c.sibs, env.origin, { s: env.stamp, value: op.value }, undo);
      setIn(r.arrived, `${op.path}/${env.origin}`, arrival, orderUndo);
    }
  }
  const changed: string[] = [];
  for (const p of touched)
    if (refresh(r, r.cells.get(p) as Cell, w, kind, undo)) changed.push(p);
  return changed;
};

const pendingPaths = (r: Replica): string[] =>
  r.doc === r.baseline
    ? []
    : Object.keys(r.doc)
        .filter((p) => r.doc[p] !== r.baseline[p])
        .sort();

const covers = (r: Replica, env: Env): boolean =>
  (r.numbers.get(env.origin) ?? 0) >= env.version;

/** A write to the document by the user or by foreign code. The replica cannot refuse it. */
const write = (r: Replica, path: string, value: number): void => {
  r.doc = { ...r.doc, [path]: value };
  if (r.deferred) r.tickDue = true;
  const c = r.cells.get(path);
  r.seen.lastSet.set(path, {
    path,
    value,
    by: r.seen.running.at(-1) ?? 'user',
    step: r.seen.steps,
    inStep: r.inStep,
    held: new Set(c ? [...c.sibs].map(([o, s]) => `${o}:${s.s}`) : []),
    live: c
      ? [...c.sibs]
          .filter(([o, s]) => o !== r.me && s.s > (c.water.get(o) ?? -1))
          .map(([o, s]) => ({ o, s: s.s }))
      : [],
  });
};

/**
 * The replica sets the document: the comparator runs before it moves, its watchers after.
 * `over`: the paths the step means to write. What a fold wrote there inside this step, and
 * whatever the comparator wrote, the set may write over; nothing else.
 */
const setDoc = (
  r: Replica,
  next: Doc,
  w: World,
  over: ReadonlySet<string> | 'all',
): void => {
  asked(r, w, 'equal');
  for (const p of new Set([...Object.keys(r.doc), ...Object.keys(next)])) {
    if (r.doc[p] === next[p]) continue;
    const last = r.seen.lastSet.get(p);
    if (
      last !== undefined &&
      last !== 'replica' &&
      !last.stamped &&
      !last.dropped &&
      !(
        last.inStep &&
        last.step === r.seen.steps &&
        (last.by === 'equal' ||
          (last.by === 'fold' && (over === 'all' || over.has(p))))
      )
    )
      fault(r, `written over before it was stamped: ${p}=${last.value}`);
    r.seen.lastSet.set(p, 'replica');
  }
  r.doc = next;
  if (r.deferred) r.tickDue = true;
  asked(r, w, 'notify');
};

const readDoc = (r: Replica, w: World): Doc => {
  if (w.unreadable) throw new Error('the document cannot be read');
  return r.doc;
};

/** The baseline is read by the public `behind`: moving it tells whoever watches that. */
const moveBaseline = (
  r: Replica,
  to: Doc,
  w: World,
  kind: 'behind-own' | 'behind-base',
): void => {
  if (r.baseline === to) return;
  r.baseline = to;
  asked(r, w, kind);
};

/**
 * Takes up the replica's own pending write: stamps it, folds it and puts it on the queue. What a
 * raise in here leaves is today's, in every rule set.
 */
const takeUp = (r: Replica, w: World, rules: Rules): void => {
  const paths = pendingPaths(r);
  if (!paths.length) return;
  const next = r.doc;
  const taken = paths.map((p) => r.seen.lastSet.get(p));
  let env: Env;
  try {
    // as today: the baseline moves before the write is stamped
    moveBaseline(r, next, w, 'behind-own');
    const ops: Op[] = paths.map((path) => {
      asked(r, w, 'floor');
      const c = r.cells.get(path);
      return {
        path,
        value: next[path],
        cites: c
          ? live(c)
              .filter(([o]) => !rules.citesOwnOnly || o === r.me)
              .map(([o, s]) => ({ o, s: s.s }))
          : [],
      };
    });
    asked(r, w, 'next');
    r.clock += 1;
    const version = (r.numbers.get(r.me) ?? 0) + 1;
    env = {
      id: `${r.me}${version}`,
      origin: r.me,
      version,
      stamp: r.clock,
      ops,
    };
    r.numbers.set(r.me, version);
    if (version <= r.seen.ownKnown)
      fault(r, `own version ${version} used a second time`);
    r.seen.ownKnown = Math.max(r.seen.ownKnown, version);
    ops.forEach((op, i) => {
      const from = taken[i];
      if (from === undefined || from === 'replica' || from.value !== op.value) {
        fault(r, `sent, and nobody wrote it: ${op.path}=${op.value}`);
        return;
      }
      from.stamped = env;
      // its own earlier writes an origin has always seen: the document showed them
      if (
        !op.cites.every((d) => d.o === r.me || from.held.has(`${d.o}:${d.s}`))
      )
        fault(r, `cites what its writer never saw: ${op.path}=${op.value}`);
      // and what was live in its register when it was written, it writes over
      const cell = r.cells.get(op.path);
      for (const d of from.live) {
        const still =
          cell?.sibs.get(d.o)?.s === d.s && d.s > (cell.water.get(d.o) ?? -1);
        if (still && !op.cites.some((c) => c.o === d.o && c.s >= d.s))
          fault(r, `does not cite what it wrote over: ${op.path}=${op.value}`);
      }
    });
    foldEnv(r, env, w, 'own-fold', null, null, rules.foldIgnoresCites);
  } catch (e) {
    for (const from of taken)
      if (from !== undefined && from !== 'replica') from.dropped = true;
    throw e;
  }
  r.seen.own.push(env);
  r.recent.push(env);
  r.queue.push(env);
  asked(r, w, 'behind-queued');
};

/** The own write, taken up until nothing is pending, a bounded number of times. */
const quiet = (r: Replica, w: World, rules: Rules, second = false): void => {
  const bound = second && rules.secondUnbounded ? Infinity : rules.takeUpBound;
  takeUp(r, w, rules);
  if (rules.takes === 'once') return;
  if (rules.takes === 'twice') {
    takeUp(r, w, rules);
    return;
  }
  for (let taken = 1; pendingPaths(r).length; taken++) {
    if (taken >= bound) throw new Unending();
    takeUp(r, w, rules);
  }
};

/**
 * Tells subscribers of every queued own write, oldest first, each subscriber in turn. A call
 * made while a write is being told first tells that write to the subscribers that have not
 * heard it, then goes on with the queue; the call it came from then finds nothing left. A write
 * leaves the queue when the call that began its telling has come back from the last subscriber,
 * and whoever watches `behind` is told after that. When a subscriber raises, the ones after it
 * do not hear that write and the rest stay queued.
 */
const drain = (r: Replica, w: World, rules: Rules): void => {
  if (rules.queue === 'oneLoop' && r.telling.size) return;
  const subs = r.seen.heard.length;
  for (;;) {
    const env = r.queue.find(
      (e) => !r.telling.has(e) || (r.telling.get(e) as number) < subs,
    );
    if (!env) return;
    const began = !r.telling.has(env);
    if (began) r.telling.set(env, 0);
    let raised: { readonly error: unknown } | undefined;
    for (
      let k = r.telling.get(env) as number;
      k < subs && !raised;
      k = r.telling.get(env) as number
    ) {
      r.telling.set(env, k + 1);
      try {
        tell(r, w, k, env);
      } catch (error) {
        // the subscribers after the one that raised do not hear it
        r.telling.set(env, Infinity);
        raised = { error };
        if (rules.raiseDropsQueue)
          for (const e of r.queue.filter((q) => q !== env && !r.telling.has(q)))
            r.queue.splice(r.queue.indexOf(e), 1);
      }
    }
    const last =
      rules.queue === 'nestedEnds' && (r.telling.get(env) ?? Infinity) >= subs;
    if ((began || last) && r.telling.has(env)) {
      r.telling.delete(env);
      r.queue.splice(r.queue.indexOf(env), 1);
      try {
        asked(r, w, 'behind-told');
      } catch (error) {
        // a subscriber's raise is the one the caller hears
        raised ??= { error };
      }
    }
    if (raised) throw raised.error;
  }
};

/** Tells what waited, takes up the new write, tells it. Inside a receive or a hydrate nobody is told. */
const flushNow = (r: Replica, w: World, rules: Rules): void => {
  const tells = r.busy === 0 || rules.tellsInside === true;
  if (tells) drain(r, w, rules);
  takeUp(r, w, rules);
  if (tells) drain(r, w, rules);
};

const flush = (r: Replica, w: World, rules: Rules): void => {
  // from asked code a flush does nothing: the take-up that is under way stamps what was written
  if (r.asked > 0 && !rules.askedFlushRuns) return;
  try {
    flushNow(r, w, rules);
  } finally {
    if (rules.wakes === 'everyCall') wake(r, rules);
  }
};

/** Without a driver: the effect that flushes, run when something woke it. */
const tick = (r: Replica, w: World, rules: Rules): void => {
  if (!r.deferred || !r.tickDue) return;
  r.tickDue = false;
  flush(r, w, rules);
};

/** A call that ends with an own write queued or pending makes the next tick run. */
function wake(r: Replica, rules: Rules): void {
  if (!r.deferred || rules.wakes === 'never') return;
  if (r.queue.length || (rules.wakes !== 'queued' && pendingPaths(r).length))
    r.tickDue = true;
}

/** An own emission: stands for every call that writes, other than `receive` and `hydrate`. */
const emit = (
  r: Replica,
  w: World,
  rules: Rules,
  path: string,
  value: number,
): void => {
  if (r.asked > 0 && !rules.askedMayCall) throw refused(r, 'emit');
  write(r, path, value);
  try {
    flushNow(r, w, rules);
  } finally {
    if (rules.wakes === 'everyCall' && !rules.emitNoWake) wake(r, rules);
  }
};

const snapshot = (
  r: Replica,
  rules: Rules = RULES,
  w: World = world(),
): Checkpoint => {
  // a checkpoint of a step half done is one that gets sent to a peer
  if (r.inStep && !rules.snapshotInside) throw refused(r, 'snapshot');
  // and asked code runs while a take-up is half done: the baseline has moved, the register not
  if (r.asked > 0 && !r.inStep && !rules.snapshotAsked)
    throw refused(r, 'snapshot');
  if (!rules.snapshotNoFlush) flush(r, w, rules);
  return {
    // the document as of the last take-up: what a subscriber wrote while that flush told it
    // is no register's yet, and is not in the checkpoint
    doc: rules.snapshotLive ? r.doc : r.baseline,
    cells: [...r.cells].map(
      ([p, c]) => [p, [...c.sibs], [...c.water]] as const,
    ),
    wm: [...r.numbers],
  };
};

const observe = (
  r: Replica,
  w: World,
  rules: Rules,
  stamps: readonly number[],
): void => {
  asked(r, w, 'observe');
  if (rules.clockStays) return;
  for (const s of stamps) r.clock = Math.max(r.clock, s);
};

/**
 * How `receive` and `hydrate` both open. No foreign code runs between the last take-up and the
 * step's first write.
 */
const open = (
  r: Replica,
  w: World,
  rules: Rules,
  stamps: readonly number[],
  ownSeen = 0,
): void => {
  const learn = (): void => {
    if (ownSeen > (r.numbers.get(r.me) ?? 0)) r.numbers.set(r.me, ownSeen);
  };
  if (
    rules.ownNumber === 'first' ||
    rules.ownNumber === 'putBack' ||
    rules.ownNumber === 'putBackUnused'
  )
    learn();
  if (!rules.noFirstTake) quiet(r, w, rules);
  if (rules.ownNumber === 'afterTake') learn();
  if (rules.clockInside) return;
  observe(r, w, rules, stamps);
  if (!rules.noSecondTake) quiet(r, w, rules, true);
};

/** The end of a step: the document's set, and what a raise from it leads to. */
const conclude = (
  r: Replica,
  w: World,
  rules: Rules,
  undo: Undo | null,
  before: Doc,
  next: Doc,
  base: Doc,
  number: () => void,
  over: ReadonlySet<string> | 'all',
): void => {
  // the number first, then the baseline. After a raise the watcher of the baseline still runs,
  // the replica is whole by then, and what it raises is not what the caller hears
  const happened = (late: boolean): void => {
    const moved = (): void => {
      if (!late || rules.lateRaiseHeard) {
        moveBaseline(r, base, w, 'behind-base');
        return;
      }
      try {
        moveBaseline(r, base, w, 'behind-base');
      } catch {
        // the first raise is the one the caller hears
      }
    };
    if (rules.baselineFirst) {
      moved();
      number();
      return;
    }
    number();
    moved();
  };
  try {
    setDoc(r, next, w, over);
  } catch (e) {
    let now: Doc | undefined;
    try {
      now = readDoc(r, w);
    } catch {
      now = undefined;
    }
    const answer =
      rules.onSetRaise === 'commit'
        ? 'happened'
        : rules.onSetRaise === 'undo'
          ? 'not'
          : now === next
            ? 'happened'
            : now === before
              ? 'not'
              : 'third';
    if (
      answer === 'happened' ||
      (answer === 'third' && rules.third === 'commit')
    )
      happened(true);
    else {
      if (undo) undoAll(undo);
      // not known: nothing of what the document shows may go out as the replica's own
      if (answer === 'third' && rules.third === 'heal' && now !== undefined) {
        try {
          moveBaseline(r, now, w, 'behind-base');
        } catch {
          // the first raise is the one the caller hears
        }
      }
    }
    if (rules.swallows) return;
    throw e;
  }
  happened(false);
};

/** One envelope's step: the fold, the document's set, the number, the baseline. */
const step = (r: Replica, env: Env, w: World, rules: Rules): void => {
  if (rules.clockInside) observe(r, w, rules, [env.stamp]);
  const number = (): void => raise(r.numbers, env.origin, env.version, null);
  if (rules.numberFirst) number();
  const was = r.inStep;
  const atStart = r.doc;
  let ended = false;
  r.inStep = true;
  r.seen.steps++;
  try {
    const undo: Undo | null = rules.noUndo ? null : [];
    let changed: string[];
    try {
      changed = foldEnv(
        r,
        env,
        w,
        'fold',
        undo,
        rules.orderStays ? null : undo,
        rules.foldIgnoresCites,
      );
    } catch (e) {
      if (undo) undoAll(undo);
      throw e;
    }
    // asked code wrote the document while the registers were written
    if (!rules.stepWriteAllowed && r.doc !== atStart) {
      if (undo) undoAll(undo);
      throw new Wrote();
    }
    const patch = changed
      .filter((p) => (r.cells.get(p) as Cell).shown !== undefined)
      .map((p) => [p, (r.cells.get(p) as Cell).shown as number] as const);
    if (!patch.length) {
      if (!rules.numberOnlyWhenShown) number();
      return;
    }
    const before = r.doc;
    // what a fold wrote to a path the envelope does not change is in the document it sets
    const next: Doc = {
      ...(rules.docReadFirst ? atStart : before),
      ...Object.fromEntries(patch),
    };
    // by the envelope's writes alone: what a fold wrote to the document stays a pending write
    const base: Doc = rules.baselineWhole
      ? next
      : { ...r.baseline, ...Object.fromEntries(patch) };
    const over = new Set(patch.map(([p]) => p));
    conclude(r, w, rules, undo, before, next, base, number, over);
    ended = true;
  } finally {
    if (ended || !rules.markAtEnd) r.inStep = was;
  }
};

type UpTo = 'all' | 'opening';

const receive = (
  r: Replica,
  env: Env,
  w: World,
  rules: Rules,
  upTo: UpTo = 'all',
): void => {
  const nothing = (): boolean =>
    (env.origin === r.me && !rules.ownEchoTaken) || covers(r, env);
  if (rules.coveredFirst && nothing()) return;
  if (r.asked > 0 && !rules.askedMayCall && !rules.refusesLate)
    throw refused(r, 'receive');
  // its own, or covered on arrival: nothing is done at all
  if (nothing()) return;
  if (rules.dropsWhileTelling && r.telling.size) return;
  const outermost = r.busy === 0;
  const frame: Frame = { call: 'receive', closing: false };
  r.seen.frames.push(frame);
  r.busy++;
  let ended = false;
  try {
    try {
      const known = r.numbers.get(env.origin);
      const gap = (): void => {
        if (known === undefined || env.version === known + 1) return;
        const note = `${env.origin}:${known + 1}:${env.version}`;
        r.seen.gaps.push(note);
        try {
          told(r, w, 'gap', note);
        } catch (e) {
          r.seen.gapRaised.add(env);
          throw e;
        }
      };
      if (!rules.gapAfterOpening) gap();
      // the gap callback is told code: the number is read again after it, and from here to the
      // step only asked code runs, which cannot move a number
      const goesOn = rules.rereadStrict
        ? r.numbers.get(env.origin) === known
        : rules.noReread || !covers(r, env);
      if (goesOn) {
        if (rules.numberAtArrival)
          raise(r.numbers, env.origin, env.version, null);
        open(r, w, rules, [env.stamp]);
        if (rules.refusesLate && r.asked > 0) throw refused(r, 'receive');
        if (rules.gapAfterOpening) gap();
        if (upTo === 'all') step(r, env, w, rules);
      }
      ended = true;
    } finally {
      if (ended || !rules.busyAtEnd) r.busy--;
    }
    frame.closing = true;
    // with a driver, subscribers are told now; without one, at the next tick
    if (
      upTo === 'all' &&
      (outermost || rules.tellsInside) &&
      (!r.deferred || rules.tellsAtOnce)
    )
      drain(r, w, rules);
  } catch (e) {
    if (rules.tellsAfterRaise && !frame.closing && outermost && !r.deferred) {
      frame.closing = true;
      try {
        drain(r, w, rules);
      } catch {
        // the first raise is the one the caller hears
      }
    }
    throw e;
  } finally {
    r.seen.frames.pop();
    if (outermost) wake(r, rules);
  }
};

const stampsOf = (state: Checkpoint): number[] =>
  state.cells.flatMap(([, sibs, water]) => [
    ...sibs.map(([, s]) => s.s),
    ...water.map(([, s]) => s),
  ]);

/**
 * A checkpoint's step: the registers are built beside the old ones, the tail is replayed, the
 * document is set, the numbers are joined, the baseline moves.
 */
const load = (
  r: Replica,
  state: Checkpoint,
  w: World,
  rules: Rules,
  made: number,
  given: readonly Env[],
  callers: boolean,
): void => {
  const wm = new Map(state.wm);
  const queue =
    rules.ownInTail === 'notInFlight'
      ? r.queue.filter((e) => !r.telling.has(e))
      : r.queue;
  const untold = rules.ownInTail ? [...queue, ...r.recent.slice(made)] : [];
  const byKey = new Map<string, Env>();
  for (const e of !callers
    ? r.recent
    : rules.tailIgnored
      ? untold
      : [...given, ...untold]) {
    const key = `${e.origin}:${e.version}`;
    if (!byKey.has(key)) byKey.set(key, e);
  }
  const tail = [...byKey.values()]
    .filter((e) => e.version > (wm.get(e.origin) ?? 0))
    .sort((a, b) => a.version - b.version);
  const number = (): void => {
    r.seen.renumbered++;
    if (!rules.numbersKept)
      for (const o of [...r.numbers.keys()])
        if (o !== r.me) r.numbers.delete(o);
    for (const [o, v] of wm) raise(r.numbers, o, v, null);
    for (const e of tail) raise(r.numbers, e.origin, e.version, null);
  };
  const was = r.inStep;
  let ended = false;
  r.inStep = true;
  r.seen.steps++;
  r.seen.loads++;
  const atLoad = r.doc;
  try {
    const undo: Undo | null = rules.noUndo ? null : [];
    const cellsBefore = r.cells;
    const arrivedBefore = r.arrived;
    undo?.push(() => {
      r.cells = cellsBefore;
      if (!rules.orderStays) r.arrived = arrivedBefore;
    });
    r.cells = new Map();
    r.arrived = new Map();
    const changed: string[] = [];
    try {
      if (rules.clockInside)
        observe(r, w, rules, [
          ...stampsOf(state),
          ...given.map((e) => e.stamp),
        ]);
      else if (rules.tailClockInside)
        observe(
          r,
          w,
          rules,
          given.map((e) => e.stamp),
        );
      if (rules.numberFirst) number();
      for (const [path, sibs, water] of state.cells) {
        const c: Cell = {
          sibs: new Map(sibs),
          water: new Map(water),
          sig: '',
          shown: undefined,
        };
        r.cells.set(path, c);
        const arrival = ++r.arrivals;
        for (const [o] of sibs) r.arrived.set(`${path}/${o}`, arrival);
        if (!rules.appliedStays) {
          for (const [o, s] of sibs) raise(r.applied, o, s.s, undo);
          for (const [o, s] of water) raise(r.applied, o, s, undo);
        }
        refresh(r, c, w, 'fold', null);
        changed.push(path);
      }
      for (const e of tail)
        changed.push(
          ...foldEnv(r, e, w, 'fold', undo, undo, rules.foldIgnoresCites),
        );
    } catch (e) {
      if (undo) undoAll(undo);
      throw e;
    }
    if (!rules.stepWriteAllowed && r.doc !== atLoad) {
      if (undo) undoAll(undo);
      throw new Wrote();
    }
    const patch = [...new Set(changed)]
      .filter((p) => (r.cells.get(p) as Cell).shown !== undefined)
      .map((p) => [p, (r.cells.get(p) as Cell).shown as number] as const);
    const before = r.doc;
    // the checkpoint's document, so what was written to the old one inside the step is gone
    const next: Doc = {
      ...(rules.keepsOldDoc ? before : state.doc),
      ...Object.fromEntries(patch),
    };
    conclude(r, w, rules, undo, before, next, next, number, 'all');
    ended = true;
  } finally {
    if (ended || !rules.markAtEnd) r.inStep = was;
  }
};

/**
 * `pending` is the caller's own tail: the own writes its subscriber was told of and that it
 * wants replayed over the checkpoint. Without it the replica's own list of them is used.
 */
const hydrate = (
  r: Replica,
  state: Checkpoint,
  w: World,
  rules: Rules,
  pending?: readonly Env[],
  upTo: UpTo = 'all',
): void => {
  if (r.asked > 0 && !rules.askedMayCall && !rules.refusesLate)
    throw refused(r, 'hydrate');
  const outermost = r.busy === 0;
  const frame: Frame = { call: 'hydrate', closing: false };
  r.seen.frames.push(frame);
  r.busy++;
  let ended = false;
  const given = [...(pending ?? r.recent)];
  // the highest version this origin is known to have used, anywhere
  const ownSeen = Math.max(
    0,
    new Map(state.wm).get(r.me) ?? 0,
    ...given.filter((e) => e.origin === r.me).map((e) => e.version),
  );
  r.seen.ownKnown = Math.max(r.seen.ownKnown, ownSeen);
  const numberBefore = r.numbers.get(r.me);
  try {
    try {
      const made = r.recent.length;
      const stamps = [
        ...stampsOf(state),
        ...(rules.tailClockInside ? [] : given.map((e) => e.stamp)),
      ];
      open(r, w, rules, stamps, ownSeen);
      if (rules.refusesLate && r.asked > 0) throw refused(r, 'hydrate');
      if (upTo === 'all')
        load(r, state, w, rules, made, given, pending !== undefined);
      ended = true;
    } catch (e) {
      if (
        rules.ownNumber === 'putBack' ||
        (rules.ownNumber === 'putBackUnused' &&
          ownSeen > (numberBefore ?? 0) &&
          r.numbers.get(r.me) === ownSeen)
      ) {
        if (numberBefore === undefined) r.numbers.delete(r.me);
        else r.numbers.set(r.me, numberBefore);
      }
      throw e;
    } finally {
      if (ended || !rules.busyAtEnd) r.busy--;
    }
    frame.closing = true;
    // a hydrate tells at its end also without a driver, as today
    if (upTo === 'all' && (outermost || rules.tellsInside)) drain(r, w, rules);
  } catch (e) {
    if (rules.tellsAfterRaise && !frame.closing && outermost) {
      frame.closing = true;
      try {
        drain(r, w, rules);
      } catch {
        // the first raise is the one the caller hears
      }
    }
    throw e;
  } finally {
    r.seen.frames.pop();
    if (outermost) wake(r, rules);
  }
};

const tailFor = (r: Replica, kind: TailKind): readonly Env[] | undefined => {
  const heard = r.seen.heard;
  if (kind === 'none') return undefined;
  if (kind === 'live0') return heard[0];
  if (kind === 'live1') return heard[heard.length - 1];
  if (kind === 'late0')
    return heard[0].filter((e) => !r.seen.calling[0].includes(e));
  return [...heard[0]];
};

const holds = (r: Replica, env: Env): boolean =>
  env.ops.every(
    (op) => (r.cells.get(op.path)?.sibs.get(env.origin)?.s ?? -1) >= env.stamp,
  );

const neverHears = (r: Replica, env: Env, k: number): boolean =>
  r.seen.lost.get(env)?.has(k) === true;

/** An own write some subscriber has not been told of, is not being told of, and is owed. */
const untold = (r: Replica): boolean =>
  r.seen.own.some((e) =>
    r.seen.heard.some(
      (heard, k) =>
        !heard.includes(e) &&
        !r.seen.calling[k].includes(e) &&
        !neverHears(r, e, k),
    ),
  );

const took = (r: Replica, e: Waiting): void => {
  r.seen.trace?.push(e.act);
  e.state = 'done';
};

/**
 * A call that told code makes takes effect later than it is made: a receive after its gap
 * callback, if the envelope is not covered by then; a flush after it has told what waited.
 * This places it, from the foreign calls the harness sees. The replica has no say in it, so a
 * call it drops is still in the trace.
 */
const opens = (r: Replica, kind: Kind): Waiting | undefined => {
  const top = r.seen.waiting.at(-1);
  if (top?.state !== 'new') return undefined;
  if (top.act.t === 'receive' && kind === 'gap') top.state = 'gap';
  else if (top.act.t === 'flush' && (kind === 'send' || kind === 'behind-told'))
    return undefined;
  else took(r, top);
  return top;
};
const gapOver = (r: Replica, e: Waiting | undefined): void => {
  if (e?.state !== 'gap' || e.act.t !== 'receive') return;
  if (covers(r, e.act.env)) {
    r.seen.refusedCovered.add(e.act.env);
    e.state = 'done';
  } else took(r, e);
};

/** One act, by the user at the top or by foreign code from inside a call. */
const perform = (r: Replica, w: World, rules: Rules, a: Act): void => {
  const seen = r.seen;
  const placed = (act: Act, run: () => void): void => {
    const e: Waiting = { act, state: 'new' };
    seen.waiting.push(e);
    try {
      run();
      // no foreign call was made: where it was made is where it took effect
      if (e.state === 'new') took(r, e);
    } finally {
      seen.waiting.pop();
    }
  };
  const flushed = (run: () => void): void => {
    placed({ t: 'flush' }, run);
    // a flush has told every own write when it returns, unless a step is still to come
    if (seen.frames.every((f) => f.closing) && untold(r))
      fault(r, 'a flush returned with an own write untold');
  };
  switch (a.t) {
    case 'write':
      seen.trace?.push(a);
      write(r, a.path, a.value);
      return;
    case 'flush':
      flushed(() => flush(r, w, rules));
      return;
    case 'tick':
      if (r.deferred && r.tickDue) flushed(() => tick(r, w, rules));
      return;
    case 'emit':
      emit(r, w, rules, a.path, a.value);
      return;
    case 'snapshot':
      flushed(() => seen.snapshots.push(snapshot(r, rules, w)));
      return;
    case 'receive': {
      const was = covers(r, a.env);
      const loads = seen.loads;
      const run = (): void => receive(r, a.env, w, rules);
      try {
        // its own, or covered on arrival: nothing is expected of it
        if (a.env.origin === r.me || was) run();
        else placed(a, run);
      } catch (e) {
        // the number says which: a raise leaves no envelope covered that no register holds.
        // Not so when the raise came out of the gap callback's own doing, or when that doing
        // had covered the envelope and a subscriber raised as the call ended
        if (
          !was &&
          covers(r, a.env) &&
          !holds(r, a.env) &&
          !seen.gapRaised.has(a.env) &&
          !seen.refusedCovered.has(a.env) &&
          loads === seen.loads
        )
          fault(r, `${a.env.id} is covered and not held after a raise`);
        throw e;
      }
      return;
    }
    case 'hydrate': {
      // a checkpoint flushes first: that flush is placed like any other
      if (a.state === 'self')
        flushed(() => seen.snapshots.push(snapshot(r, rules, w)));
      const state =
        a.state === 'self' ? (seen.snapshots.at(-1) as Checkpoint) : a.state;
      const act: Act = { t: 'hydrate', state, tail: a.tail };
      // a hydrate takes effect where it is made: its calls are not those of a flush around it
      seen.trace?.push(act);
      seen.waiting.push({ act, state: 'done' });
      try {
        hydrate(r, state, w, rules, tailFor(r, a.tail));
      } finally {
        seen.waiting.pop();
      }
      return;
    }
  }
};

// ── the checks ──────────────────────────────────────────────────────────────

const entries = (d: Doc): [string, number][] =>
  Object.keys(d)
    .sort()
    .map((k) => [k, d[k]]);
const byKey = <V>(m: Map<string, V>): [string, V][] =>
  [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const wire = (e: Env): unknown => [e.id, e.version, e.stamp, e.ops];
const wired = (e: Env): string => JSON.stringify(wire(e));

const registers = (r: Replica): unknown =>
  byKey(r.cells).map(([p, c]) => [
    p,
    byKey(c.sibs),
    byKey(c.water),
    c.sig,
    c.shown ?? null,
  ]);

/**
 * Everything a replica holds but its queue and its tick. Arrival is printed as an order.
 * Whether a queued write is told in the end is read from what subscribers heard.
 */
const print = (r: Replica): string =>
  JSON.stringify({
    clock: r.clock,
    order: [...r.arrived]
      .sort(([a, m], [b, n]) => m - n || (a < b ? -1 : 1))
      .map(([k, n], i, all) => [k, i > 0 && all[i - 1][1] === n]),
    cells: registers(r),
    applied: byKey(r.applied),
    numbers: byKey(r.numbers),
    doc: entries(r.doc),
    baseline: entries(r.baseline),
    recent: r.recent.map(wire),
  });

/** Per own write, the subscribers that will never hear it. */
type Lost = ReadonlyMap<string, ReadonlySet<number>>;
const lostOf = (r: Replica): Lost =>
  new Map([...r.seen.lost].map(([e, set]) => [wired(e), set]));
const isLost = (lost: Lost | undefined, e: string, k: number): boolean =>
  lost?.get(e)?.has(k) === true;

/** What each subscriber heard, less what `lost` says it will never hear. */
const heardBy = (r: Replica, lost?: Lost): string =>
  JSON.stringify(
    r.seen.heard.map((heard, k) =>
      heard.map(wired).filter((e) => !isLost(lost, e, k)),
    ),
  );

/** What a register folds to, worked out from its writes alone: the cache is not read. */
const folded = (c: Cell): number | undefined => {
  let top: { o: string; sib: Sib } | undefined;
  for (const [o, sib] of c.sibs) {
    if (sib.s <= (c.water.get(o) ?? -1)) continue;
    if (!top || sib.s > top.sib.s || (sib.s === top.sib.s && o > top.o))
      top = { o, sib };
  }
  return top?.sib.value;
};

/** Paths where the document disagrees with its register's fold, a pending own write aside. */
const disagreements = (r: Replica): string[] =>
  [...r.cells]
    .filter(([p, c]) => {
      const f = folded(c);
      return f !== undefined && r.doc[p] === r.baseline[p] && r.doc[p] !== f;
    })
    .map(([p]) => p)
    .sort();

const clockAhead = (r: Replica): boolean =>
  [...r.cells.values()].every((c) =>
    [...c.sibs.values()].every((sib) => sib.s <= r.clock),
  );

/** The number says an envelope is held exactly when the registers hold it. */
const sound = (r: Replica, env: Env): boolean =>
  covers(r, env) === holds(r, env);

const everySibArrived = (r: Replica): boolean =>
  [...r.cells].every(([p, c]) =>
    [...c.sibs.keys()].every((o) => r.arrived.has(`${p}/${o}`)),
  );

const attempt = (f: () => void): unknown => {
  try {
    f();
    return undefined;
  } catch (e) {
    if (
      e instanceof Raised ||
      e instanceof Refused ||
      e instanceof Unending ||
      e instanceof Wrote
    )
      return e;
    throw e;
  }
};

/** What a call leaves set while it runs: all of it is clear once the call has ended. */
const idle = (r: Replica): boolean =>
  !r.inStep &&
  r.busy === 0 &&
  r.asked === 0 &&
  r.telling.size === 0 &&
  r.seen.frames.length === 0;

/** One tick without a driver, one flush with one: all an outermost call may leave to later. */
const settle = (r: Replica, rules: Rules): void => {
  if (r.deferred) tick(r, world(), rules);
  else flush(r, world(), rules);
};

/** What holds of a replica at rest, read from the replica alone. */
const unsound = (r: Replica): string[] => {
  const out = new Set<string>();
  if (!clockAhead(r)) out.add('the clock is behind a stamp a register holds');
  // an own write whose take-up raised is lost as it is today: the document keeps showing it
  for (const p of disagreements(r)) {
    const last = r.seen.lastSet.get(p);
    if (last === undefined || last === 'replica' || !last.dropped)
      out.add(`the document does not show what its register folds to: ${p}`);
  }
  if (!everySibArrived(r)) out.add('a write in a register has no arrival');
  for (const c of r.cells.values())
    for (const [o, sib] of c.sibs)
      if ((r.applied.get(o) ?? -1) < sib.s)
        out.add(`applied is behind a write a register holds: ${o}`);
  // a write that is held has covered what it cites
  for (const env of r.seen.folded)
    for (const op of env.ops) {
      const c = r.cells.get(op.path);
      if (c?.sibs.get(env.origin)?.s !== env.stamp) continue;
      for (const d of op.cites)
        if (
          !(d.o === env.origin && d.s === env.stamp) &&
          (c.water.get(d.o) ?? -1) < d.s
        )
          out.add(`a write that was written over is still live: ${op.path}`);
    }
  return [...out];
};

/** The checks with no twin, read once nothing more is owed. Each failure is recorded as a fault. */
const owed = (r: Replica): void => {
  const seen = r.seen;
  if (pendingPaths(r).length) fault(r, 'an own write is left pending');
  if (r.queue.length) fault(r, 'an own write is left queued');
  seen.heard.forEach((heard, k) => {
    if (!heard.every((e, i) => i === 0 || e.version > heard[i - 1].version))
      fault(r, `subscriber ${k} heard own writes out of order`);
    const expected = seen.own.filter((e) => !neverHears(r, e, k));
    if (
      heard.length !== expected.length ||
      [...heard]
        .sort((a, b) => a.version - b.version)
        .some((e, i) => e !== expected[i])
    )
      fault(r, `subscriber ${k} did not hear every own write once`);
  });
  for (const [path, last] of seen.lastSet) {
    if (last === 'replica' || last.dropped || last.stamped) continue;
    fault(r, `never stamped: ${path}=${last.value}`);
  }
  for (const what of unsound(r)) fault(r, what);
};

/**
 * A new own write after everything else: it is stamped and its register folds to it. That
 * every subscriber is told of it is read with what is owed.
 */
const stillWrites = (r: Replica, rules: Rules): boolean => {
  const value = 1001 + (r.numbers.get(r.me) ?? 0);
  write(r, 'x', value);
  if (attempt(() => settle(r, rules))) return false;
  const cell = r.cells.get('x');
  return r.queue.length === 0 && cell !== undefined && folded(cell) === value;
};

/**
 * How every run is read, whatever else its sweep checks. `atRest`, straight after a call:
 * nothing it set is left set, and one tick (one flush, with a driver) leaves nothing queued
 * and nothing pending. `atLast`: a new own write goes out, and nothing is owed.
 */
type Complaint = 'not idle' | 'left after one tick' | 'no new write';
const atRest = (r: Replica, rules: Rules): Complaint[] => {
  const out: Complaint[] = [];
  if (!idle(r)) out.push('not idle');
  settle(r, rules);
  if (pendingPaths(r).length || r.queue.length) out.push('left after one tick');
  return out;
};
const atLast = (r: Replica, rules: Rules): string[] => {
  const out: string[] = [];
  if (!stillWrites(r, rules)) out.push('no new write');
  owed(r);
  return [...out, ...r.seen.faults];
};
const atEnd = (r: Replica, rules: Rules): string[] => [
  ...atRest(r, rules),
  ...atLast(r, rules),
];

/** `tick`, `new`, `own`: what `atRest` and `atLast` find. `peer`: a hydrate against a peer. */
type Prop =
  | 'A1'
  | 'A2'
  | 'A3'
  | 'A4'
  | 'A5'
  | 'A6'
  | 'A7'
  | 'A8'
  | 'A9'
  | 'B5'
  | 'tick'
  | 'new'
  | 'own'
  | 'peer';
const PROPS: readonly Prop[] = [
  'A1',
  'A2',
  'A3',
  'A4',
  'A5',
  'A6',
  'A7',
  'A8',
  'A9',
  'B5',
  'tick',
  'new',
  'own',
  'peer',
];
const propOf = (complaint: string): Prop =>
  complaint === 'not idle'
    ? 'A9'
    : complaint === 'left after one tick'
      ? 'tick'
      : complaint === 'no new write'
        ? 'new'
        : 'own';
/** A name per check: what a raise left, and (`clean ...`) what a call that did not raise left. */
type Tally = {
  count: Record<string, number>;
  witness: Record<string, string>;
  raises: number;
  /** The runs in which a second raise was reached and fired. */
  seconds: number;
  cleans: number;
  /** Envelopes a clean hydrate from a checkpoint that is behind left covered and not held. */
  behind: number;
};
const tally = (): Tally => ({
  count: {},
  witness: {},
  raises: 0,
  seconds: 0,
  cleans: 0,
  behind: 0,
});
const fail = (t: Tally, p: string, what: () => string): void => {
  t.count[p] = (t.count[p] ?? 0) + 1;
  t.witness[p] ??= what();
};
const broken = (t: Tally): string[] => [
  ...PROPS.filter((p) => (t.count[p] ?? 0) > 0),
  ...PROPS.map((p) => `clean ${p}`).filter((p) => (t.count[p] ?? 0) > 0),
];

/** The raises after which "a clean call" is a possible outcome: the document took the set. */
const LATE: ReadonlySet<Kind> = new Set<Kind>([
  'notify',
  'behind-base',
  'send',
  'behind-told',
]);

/**
 * A raise in the own write's own path: that write is lost as it is today, and when its fold
 * raised it has used a version up that nobody was told of.
 */
const OWN_PATH: ReadonlySet<Kind> = new Set<Kind>([
  'behind-own',
  'floor',
  'next',
  'own-fold',
]);

type Run = (r: Replica, w: World, rules: Rules, upTo: UpTo) => void;

/**
 * The checks after a call that did not raise. `before` is the replica as it was. `wm`: the call is
 * a hydrate, and these are its checkpoint's numbers. A number over an envelope no register holds is
 * counted there, and is a failure unless the checkpoint itself covers what it lacks.
 */
function judgeClean(
  t: Tally,
  rules: Rules,
  r: Replica,
  label: () => string,
  before: Replica,
  pool: readonly Env[],
  wm: Checkpoint['wm'] | undefined,
  after?: (r: Replica) => string | undefined,
): void {
  t.cleans++;
  const say = (): string => `${rules.name} ${label()} clean`;
  for (const e of pool) {
    if (e.origin === r.me || !sound(before, e) || sound(r, e)) continue;
    if (!covers(r, e) && !holds(r, e)) continue; // neither held nor claimed
    if (wm && covers(r, e)) t.behind++;
    if ((new Map(wm).get(e.origin) ?? 0) >= e.version) continue;
    fail(t, 'clean A2', () => `${say()}: ${e.id}`);
  }
  const rest = atRest(r, rules);
  const wrong = after?.(r);
  if (wrong) fail(t, 'clean peer', () => `${say()}: ${wrong}`);
  for (const c of [...rest, ...atLast(r, rules)])
    fail(t, `clean ${propOf(c)}`, () => `${say()}: ${c}`);
}

/**
 * One call under one set of raises, against the same replica whose call stopped before the
 * step (`none`) and one whose call was clean (`whole`).
 */
function judge(
  t: Tally,
  rules: Rules,
  throwAt: readonly number[],
  build: () => Replica,
  op: Run,
  pool: readonly Env[],
  label: () => string,
): Kind | undefined {
  const run = build();
  const w = world(throwAt);
  const say = (): string =>
    `${rules.name} ${label()} raise ${w.firstKind}@${w.firstAt} of [${throwAt.join(',')}]`;
  const whole = build();
  op(whole, world(), rules, 'all');
  // the envelopes whose number and registers agree before the call and after a clean one
  const judged = pool.filter(
    (e) => e.origin !== run.me && sound(run, e) && sound(whole, e),
  );
  let lateOther = false;
  let unsoundSeen = false;
  const lateStates: string[] = [];
  w.hook = (_, kind) => {
    if (!run.inStep && !judged.every((e) => !covers(run, e) || holds(run, e)))
      unsoundSeen = true;
    if (w.firstAt < 0) return;
    if (kind.startsWith('behind')) lateStates.push(print(run));
    else lateOther = true;
  };
  const error = attempt(() => op(run, w, rules, 'all'));
  if (unsoundSeen) fail(t, 'B5', say);
  if (!error) {
    if (w.firstAt >= 0) fail(t, 'A7', () => `${say()}: swallowed`);
    return undefined;
  }
  t.raises++;
  if (w.raised > 1) t.seconds++;
  const first = w.firstKind as Kind;
  if (error !== w.first) fail(t, 'A7', say);

  const none = build();
  attempt(() => op(none, world(throwAt), rules, 'opening'));

  const after = print(run);
  if (after !== print(none) && !(LATE.has(first) && after === print(whole)))
    fail(t, 'A1', say);
  if (!judged.every((e) => sound(run, e))) fail(t, 'A2', say);
  if (clockAhead(build()) && !clockAhead(run)) fail(t, 'A8', say);
  if (disagreements(run).join() !== '' && disagreements(none).join() === '')
    fail(t, 'A3', say);
  if (lateOther || lateStates.some((s) => s !== after)) fail(t, 'A6', say);

  for (const c of atRest(run, rules))
    fail(t, propOf(c), () => `${say()}: ${c}`);
  settle(none, rules);
  const lost = lostOf(run);
  if (heardBy(run) !== heardBy(none, lost)) fail(t, 'A5', say);

  // the subscriber that raised has not heard that one send, so the twin's has not either: a
  // tail it keeps lacks the write in both
  none.seen.heard.forEach((heard, k) => {
    for (let i = heard.length - 1; i >= 0; i--)
      if (isLost(lost, wired(heard[i]), k)) heard.splice(i, 1);
  });
  op(run, world(), rules, 'all');
  op(none, world(), rules, 'all');
  const rest = atRest(run, rules);
  settle(none, rules);
  if (print(run) !== print(none) || heardBy(run) !== heardBy(none))
    fail(t, 'A4', say);
  for (const c of [...rest, ...atLast(run, rules)])
    fail(t, propOf(c), () => `${say()}: ${c}`);
  return first;
}

// ── the cases ───────────────────────────────────────────────────────────────

const PATHS = ['x', 'y'] as const;
type Spec = {
  readonly origin: 'a' | 'b';
  readonly paths: readonly string[];
  readonly cite: boolean;
};
const SPECS: readonly Spec[] = (['a', 'b'] as const).flatMap((origin) =>
  [['x'], ['y'], ['x', 'y']].flatMap((paths) =>
    [false, true].map((cite) => ({ origin, paths, cite })),
  ),
);

const fresh = (
  deferred: boolean,
  clock: number,
  me = 'me',
  subscribers = 2,
): Replica => {
  const doc: Doc = { x: 0, y: 0 };
  return {
    me,
    deferred,
    cells: new Map(),
    arrived: new Map(),
    arrivals: 0,
    applied: new Map(),
    numbers: new Map(),
    doc,
    baseline: doc,
    clock,
    queue: [],
    telling: new Map(),
    recent: [],
    busy: 0,
    inStep: false,
    asked: 0,
    tickDue: false,
    seen: {
      heard: Array.from({ length: subscribers }, () => []),
      calling: Array.from({ length: subscribers }, () => []),
      lost: new Map(),
      own: [],
      folded: [],
      frames: [],
      waiting: [],
      gaps: [],
      gapRaised: new Set(),
      renumbered: 0,
      refusedCovered: new Set(),
      lastSet: new Map(),
      steps: 0,
      loads: 0,
      ownKnown: 0,
      running: [],
      faults: [],
      refused: [],
      snapshots: [],
    },
  };
};

/** The envelopes of a sequence: each writer cites what all earlier envelopes left live, or nothing. */
function envelopes(specs: readonly Spec[], skipLast: boolean): Env[] {
  const seen = fresh(false, 0);
  const count = new Map<string, number>();
  const out: Env[] = [];
  specs.forEach((s, k) => {
    const last = k === specs.length - 1;
    const version = (count.get(s.origin) ?? 0) + 1 + (last && skipLast ? 1 : 0);
    count.set(s.origin, version);
    const ops: Op[] = s.paths.map((path) => {
      const c = seen.cells.get(path);
      return {
        path,
        value: (k + 1) * 10 + PATHS.indexOf(path as 'x' | 'y'),
        cites: s.cite && c ? live(c).map(([o, sib]) => ({ o, s: sib.s })) : [],
      };
    });
    const env: Env = {
      id: `${s.origin}${version}`,
      origin: s.origin,
      version,
      stamp: (k + 1) * 10,
      ops,
    };
    foldEnv(seen, env, world(), 'fold', null);
    out.push(env);
  });
  return out;
}

function* sequences(max: number): Generator<Spec[]> {
  const walk = function* (acc: Spec[]): Generator<Spec[]> {
    if (acc.length) yield acc;
    if (acc.length === max) return;
    for (const s of SPECS) yield* walk([...acc, s]);
  };
  yield* walk([]);
}

type Setting = {
  readonly pending: string | null;
  readonly deferred: boolean;
  readonly clock: number;
};
const SETTINGS: readonly Setting[] = [null, 'x', 'y'].flatMap((pending) =>
  [false, true].flatMap((deferred) =>
    [0, 100].map((clock) => ({ pending, deferred, clock })),
  ),
);
/** The settings whose own clock starts below every remote stamp: the wider sweeps use these. */
const EARLY = SETTINGS.filter((s) => s.clock === 0);

const prepared = (
  prefix: readonly Env[],
  s: Setting,
  ownEarlier = false,
): Replica => {
  const r = fresh(s.deferred, s.clock);
  if (ownEarlier) {
    write(r, 'y', 5);
    flush(r, world(), RULES);
  }
  for (const e of prefix) receive(r, e, world(), RULES);
  flush(r, world(), RULES);
  tick(r, world(), RULES);
  if (s.pending) write(r, s.pending, 9);
  return r;
};

/** Every single raise, and every pair, over the calls the operation can make. */
function* raiseSets(clean: number, pairs: boolean): Generator<number[]> {
  for (let i = 0; i < clean; i++) {
    yield [i];
    if (pairs) for (let j = i + 1; j < clean + 3; j++) yield [i, j];
  }
}

const subsets = <T>(all: readonly T[]): T[][] =>
  Array.from({ length: 1 << all.length }, (_, mask) =>
    all.filter((_, i) => mask & (1 << i)),
  );

type Sweep = {
  readonly tally: Tally;
  readonly kinds: Set<Kind>;
  cases: number;
  /** How often each labeled kind of case came up. */
  readonly labeled: Record<string, number>;
};
const sweep = (): Sweep => ({
  tally: tally(),
  kinds: new Set(),
  cases: 0,
  labeled: {},
});
const count = (s: Sweep, label: string, yes: boolean): void => {
  s.labeled[label] = (s.labeled[label] ?? 0) + (yes ? 1 : 0);
};

/**
 * The envelope taken is the last of its sequence, after any of the earlier ones. `late`: it is
 * one of the earlier ones, taken after at least one later envelope.
 */
function sweepReceive(
  rules: Rules,
  max: number,
  pairs: boolean,
  settings: readonly Setting[] = SETTINGS,
  late = false,
): Sweep {
  const out = sweep();
  for (const specs of sequences(max)) {
    for (const skipLast of [false, true]) {
      const envs = envelopes(specs, skipLast);
      for (const env of late ? envs.slice(0, -1) : envs.slice(-1)) {
        for (const prefix of subsets(envs.filter((e) => e !== env))) {
          if (late && !prefix.some((e) => e.stamp > env.stamp)) continue;
          for (const s of settings) {
            out.cases++;
            const build = (): Replica => prepared(prefix, s);
            const op: Run = (r, w, ru, upTo) => receive(r, env, w, ru, upTo);
            const label = (): string =>
              `receive ${env.id} after [${prefix.map((e) => e.id).join(' ')}] of ${JSON.stringify(specs)} ${JSON.stringify(s)}`;
            const probe = world();
            const clean = build();
            count(
              out,
              'an own write is pending',
              pendingPaths(clean).length > 0,
            );
            op(clean, probe, rules, 'all');
            count(out, 'a gap is told', clean.seen.gaps.length > 0);
            judgeClean(
              out.tally,
              rules,
              clean,
              label,
              build(),
              [...prefix, env],
              undefined,
            );
            for (const throwAt of raiseSets(probe.calls, pairs)) {
              const first = judge(
                out.tally,
                rules,
                throwAt,
                build,
                op,
                [...prefix, env],
                label,
              );
              if (first) out.kinds.add(first);
            }
          }
        }
      }
    }
  }
  return out;
}

type Tail = 'none' | 'live' | 'collected';
const TAIL_KIND: Record<Tail, TailKind> = {
  none: 'none',
  live: 'live0',
  collected: 'copy0',
};

/** A replica of another name that takes the envelopes one by one: what a peer ends with. */
const peerOf = (envs: readonly Env[], name = 'q'): Replica => {
  const q = fresh(false, 0, name);
  for (const e of envs) receive(q, e, world(), RULES);
  return q;
};

/**
 * After a clean hydrate, against a replica of another name that took the checkpoint's
 * envelopes (`fed`) one by one and then what this replica told.
 */
const asPeer = (
  r: Replica,
  state: Checkpoint,
  fed: readonly Env[],
): string | undefined => {
  const q = peerOf([...fed, ...r.seen.heard[0]]);
  if (JSON.stringify(registers(r)) !== JSON.stringify(registers(q)))
    return 'not the registers of a peer that heard the same';
  if (r.numbers.get(r.me) !== q.numbers.get(r.me))
    return 'not the own number a peer has';
  // every other number is what the checkpoint says
  const wm = new Map(state.wm);
  for (const o of new Set([...r.numbers.keys(), ...wm.keys()]))
    if (o !== r.me && (r.numbers.get(o) ?? 0) !== (wm.get(o) ?? 0))
      return `not the checkpoint's number of ${o}`;
  // the document is the checkpoint's, and what the registers fold to
  const shown: Record<string, number> = { ...state.doc };
  for (const [path, c] of r.cells) {
    const f = folded(c);
    if (f !== undefined) shown[path] = f;
  }
  if (JSON.stringify(entries(r.doc)) !== JSON.stringify(entries(shown)))
    return 'not the document of the checkpoint and the registers';
  return undefined;
};

function sweepHydrate(
  rules: Rules,
  max: number,
  pairs: boolean,
  settings: readonly Setting[] = SETTINGS,
  tail: Tail = 'none',
): Sweep {
  const out = sweep();
  for (const specs of sequences(max)) {
    const envs = envelopes(specs, false);
    for (const mine of subsets(envs)) {
      for (const theirs of subsets(envs)) {
        for (const s of settings) {
          for (const ownEarlier of [false, true]) {
            for (const peerHasOwn of ownEarlier ? [false, true] : [false]) {
              out.cases++;
              const build = (): Replica => prepared(mine, s, ownEarlier);
              // the checkpoint comes from a replica of another name, so it can hold a write of
              // this one's origin
              const fed = [
                ...(peerHasOwn ? [build().recent[0]] : []),
                ...theirs,
              ];
              const state = snapshot(peerOf(fed, 'p'));
              count(
                out,
                'the checkpoint holds an own write',
                state.cells.some(([, sibs]) => sibs.some(([o]) => o === 'me')),
              );
              count(
                out,
                'the checkpoint lacks a write the replica holds',
                mine.some((e) => !theirs.includes(e)),
              );
              const op: Run = (r, w, ru, upTo) =>
                hydrate(r, state, w, ru, tailFor(r, TAIL_KIND[tail]), upTo);
              const label = (): string =>
                `hydrate [${theirs.map((e) => e.id).join(' ')}]${peerHasOwn ? '+own' : ''} over [${mine.map((e) => e.id).join(' ')}]${ownEarlier ? '+own' : ''} of ${JSON.stringify(specs)} ${JSON.stringify(s)} tail ${tail}`;
              const probe = world();
              const clean = build();
              op(clean, probe, rules, 'all');
              const was = build();
              judgeClean(
                out.tally,
                rules,
                clean,
                label,
                was,
                envs,
                state.wm,
                (r) => asPeer(r, state, fed),
              );
              for (const throwAt of raiseSets(probe.calls, pairs)) {
                const first = judge(
                  out.tally,
                  rules,
                  throwAt,
                  build,
                  op,
                  envs,
                  label,
                );
                if (first) out.kinds.add(first);
              }
            }
          }
        }
      }
    }
  }
  return out;
}

// ── asked code that does something ──────────────────────────────────────────

type Deed =
  | 'write'
  | 'a chain of writes'
  | 'write and tick'
  | 'flush'
  | 'tick'
  | 'emit'
  | 'receive'
  | 'receive covered'
  | 'hydrate'
  | 'snapshot';
const DEEDS: readonly Deed[] = [
  'write',
  'a chain of writes',
  'write and tick',
  'flush',
  'tick',
  'emit',
  'receive',
  'receive covered',
  'hydrate',
  'snapshot',
];
const WRITES: ReadonlySet<Deed> = new Set<Deed>([
  'write',
  'a chain of writes',
  'write and tick',
]);
const CALLS: ReadonlySet<Deed> = new Set<Deed>([
  'emit',
  'receive',
  'receive covered',
  'hydrate',
]);

/** a1 writes x, a2 writes y, a3 writes both, b1 writes x: each cites what was live before it. */
const FOUR = envelopes(
  [
    { origin: 'a', paths: ['x'], cite: false },
    { origin: 'a', paths: ['y'], cite: true },
    { origin: 'a', paths: ['x', 'y'], cite: true },
    { origin: 'b', paths: ['x'], cite: true },
  ],
  false,
);

type Scene = {
  readonly name: string;
  readonly build: () => Replica;
  readonly op: Run;
};

const scenes = (): Scene[] => {
  const [a1, a2, a3, b1] = FOUR;
  const out: Scene[] = [];
  for (const deferred of [false, true]) {
    const s: Setting = { pending: 'x', deferred, clock: 0 };
    out.push({
      name: `receive a3 over a1, x pending${deferred ? ', no driver' : ''}`,
      build: () => prepared([a1], s),
      op: (r, w, rules, upTo) => receive(r, a3, w, rules, upTo),
    });
    // an envelope that writes x alone: what a fold then writes to y is not written over
    out.push({
      name: `receive b1 over a1, x pending${deferred ? ', no driver' : ''}`,
      build: () => prepared([a1], s),
      op: (r, w, rules, upTo) => receive(r, b1, w, rules, upTo),
    });
    const own = prepared([a1], s, true).recent[0];
    const state = snapshot(peerOf([own, a1, a2, b1], 'p'));
    for (const tail of ['none', 'live0'] as const)
      out.push({
        name: `hydrate over a1 and an own write, x pending, tail ${tail}${deferred ? ', no driver' : ''}`,
        build: () => prepared([a1], s, true),
        op: (r, w, rules, upTo) =>
          hydrate(r, state, w, rules, tailFor(r, tail), upTo),
      });
  }
  return out;
};

/** The kinds of the calls a clean run makes, in order. */
const kindsOf = (build: () => Replica, op: Run, rules: Rules): Kind[] => {
  const kinds: Kind[] = [];
  const w = world();
  w.hook = (_, kind) => {
    kinds.push(kind);
  };
  op(build(), w, rules, 'all');
  return kinds;
};

type Mark =
  | 'not refused'
  | 'raised'
  | 'changed something'
  | 'not as without it'
  | 'not as a raise there'
  | 'caller heard another'
  | 'torn checkpoint'
  | 'own'
  | 'tick'
  | 'not idle'
  | 'no new write'
  | 'the own number is not known'
  | 'not as a peer';
type Marks = {
  count: Partial<Record<Mark, number>>;
  witness: Partial<Record<Mark, string>>;
  runs: number;
  refusals: number;
};
const marks = (): Marks => ({ count: {}, witness: {}, runs: 0, refusals: 0 });
const mark = (m: Marks, k: Mark, what: () => string): void => {
  m.count[k] = (m.count[k] ?? 0) + 1;
  m.witness[k] ??= what();
};
const marked = (m: Marks): string[] => Object.keys(m.count).sort();
/** What `atRest` and `atLast` found, as marks. */
const markAll = (
  m: Marks,
  complaints: readonly string[],
  say: () => string,
): void => {
  for (const c of complaints)
    mark(
      m,
      c === 'not idle'
        ? 'not idle'
        : c === 'left after one tick'
          ? 'tick'
          : c === 'no new write'
            ? 'no new write'
            : 'own',
      () => `${say()}: ${c}`,
    );
};

/**
 * The checkpoint, loaded by a new replica: the numbers cover exactly what the registers hold.
 * And its document shows what its registers fold to, and nothing where it has no register.
 */
const tornCheckpoint = (state: Checkpoint): boolean => {
  const z = fresh(false, 0, 'z');
  hydrate(z, state, world(), RULES);
  return !FOUR.every((e) => sound(z, e)) || showsUnheld(state);
};
function showsUnheld(state: Checkpoint): boolean {
  const held = new Map(
    state.cells.map(([p, sibs, water]) => [p, { sibs, water }]),
  );
  return Object.keys(state.doc).some((p) => {
    const c = held.get(p);
    const f = c
      ? folded({
          sibs: new Map(c.sibs),
          water: new Map(c.water),
          sig: '',
          shown: undefined,
        })
      : undefined;
    return state.doc[p] !== (f ?? 0);
  });
}

/**
 * Asked code does one thing at its call `at`: writes the document, flushes, ticks, calls a
 * method that writes, or asks for a checkpoint. `caught`: it keeps a refusal to itself.
 */
function askedDoes(
  m: Marks,
  rules: Rules,
  scene: Scene,
  at: number,
  deed: Deed,
  caught: boolean,
  throwAt: readonly number[] = [],
): void {
  const [a1, a2, a3, b1] = FOUR;
  const say = (): string =>
    `${rules.name} ${scene.name}: ${deed} at call ${at}${caught ? ', caught' : ''}${throwAt.length ? `, raise at ${throwAt.join(',')}` : ''}`;
  const run = scene.build();
  const w = world(throwAt);
  let threw: unknown;
  let did = false;
  let chain = 0;
  w.hook = (i, kind) => {
    // as each own write joins the queue another is written: five more take-ups are owed
    if (deed === 'a chain of writes' && did && kind === 'behind-queued') {
      if (chain < 5) write(run, PATHS[chain % 2], 702 + chain);
      chain++;
    }
    if (i !== at) return;
    did = true;
    const before = print(run) + heardBy(run) + run.queue.map(wired).join();
    try {
      switch (deed) {
        case 'write':
        case 'a chain of writes':
          write(run, 'y', 701);
          break;
        case 'write and tick':
          write(run, 'y', 701);
          tick(run, w, rules);
          break;
        case 'flush':
          flush(run, w, rules);
          break;
        case 'tick':
          tick(run, w, rules);
          break;
        case 'emit':
          emit(run, w, rules, 'y', 701);
          break;
        case 'receive':
          // an envelope the replica has not taken and is not taking
          receive(run, scene.name.includes('b1') ? a3 : b1, w, rules);
          break;
        case 'receive covered':
          receive(run, a1, w, rules);
          break;
        case 'hydrate':
          hydrate(run, snapshot(peerOf([a1, a2], 'p')), w, rules);
          break;
        case 'snapshot':
          run.seen.snapshots.push(snapshot(run, rules, w));
          break;
      }
    } catch (e) {
      threw = e;
      if (!caught) throw e;
    }
    if (
      !WRITES.has(deed) &&
      before !== print(run) + heardBy(run) + run.queue.map(wired).join()
    )
      mark(m, 'changed something', say);
  };
  const error = attempt(() => scene.op(run, w, rules, 'all'));
  if (!did) return;
  m.runs++;
  const writes = WRITES.has(deed);
  const refusable = CALLS.has(deed) || deed === 'snapshot';
  if (refusable && !(threw instanceof Refused)) mark(m, 'not refused', say);
  if (!refusable && threw !== undefined) mark(m, 'raised', say);
  if (threw instanceof Refused) m.refusals++;
  for (const state of run.seen.snapshots)
    if (tornCheckpoint(state)) mark(m, 'torn checkpoint', say);

  if (!writes && !throwAt.length) {
    // what it did is nothing, or a raise like any other at that call
    const through = threw !== undefined && !caught;
    const twin = scene.build();
    const twinError = attempt(() =>
      scene.op(twin, world(through ? [at] : []), rules, 'all'),
    );
    if (through && error !== threw) mark(m, 'caller heard another', say);
    if (!through && error !== undefined) mark(m, 'caller heard another', say);
    if ((error === undefined) !== (twinError === undefined))
      mark(m, through ? 'not as a raise there' : 'not as without it', say);
    const same = (): boolean =>
      print(run) === print(twin) && heardBy(run) === heardBy(twin);
    if (!same())
      mark(m, through ? 'not as a raise there' : 'not as without it', say);
    markAll(m, atRest(run, rules), say);
    settle(twin, rules);
    if (!same())
      mark(m, through ? 'not as a raise there' : 'not as without it', say);
  } else if (deed === 'a chain of writes') {
    // a write made while a flush stamps is the next flush's: the driver runs again, or the tick
    for (let k = 0; k < 7; k++) settle(run, rules);
    markAll(m, atRest(run, rules), say);
  } else markAll(m, atRest(run, rules), say);
  markAll(m, atLast(run, rules), say);
}

/** Every asked call of every scene, every deed, kept or let through; writes also with one raise. */
function sweepAsked(rules: Rules): Marks {
  const m = marks();
  for (const scene of scenes()) {
    const kinds = kindsOf(scene.build, scene.op, rules);
    kinds.forEach((kind, at) => {
      if (kind === 'gap' || kind === 'send') return;
      for (const deed of DEEDS) {
        if (WRITES.has(deed)) {
          askedDoes(m, rules, scene, at, deed, false);
          // with one raise anywhere. A write and a raise inside the document's own set is the
          // third answer, which has a test of its own
          for (let j = 0; j < kinds.length + 8; j++) {
            if (j === at && (kind === 'equal' || kind === 'notify')) continue;
            askedDoes(m, rules, scene, at, deed, false, [j]);
          }
          continue;
        }
        for (const caught of [true, false])
          askedDoes(m, rules, scene, at, deed, caught);
      }
    });
  }
  return m;
}

/** Told code ticks: the gap callback, on a replica without a driver, with one raise anywhere. */
function sweepToldTick(rules: Rules): Marks {
  const m = marks();
  const [a1, , a3] = FOUR;
  for (const pending of [null, 'x', 'y']) {
    const build = (): Replica =>
      prepared([a1], { pending, deferred: true, clock: 0 });
    const calls = kindsOf(build, (r, w, ru) => receive(r, a3, w, ru), rules);
    for (let j = -1; j < calls.length + 3; j++) {
      const run = build();
      const w = world(j < 0 ? [] : [j]);
      w.hook = (_, kind) => {
        if (kind === 'gap') tick(run, w, rules);
      };
      const say = (): string =>
        `${rules.name} the gap callback ticks, ${pending} pending, raise at ${j}`;
      attempt(() => receive(run, a3, w, rules));
      m.runs++;
      markAll(m, atEnd(run, rules), say);
    }
  }
  return m;
}

// ── told code that calls back ───────────────────────────────────────────────

/** A small generator with a seed, so a failing run can be run again. */
const seeded = (seed: number): (() => number) => {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** a1 x, b1 x, a2 y, a3 x and y, b2 y, a4 x. */
const SIX = envelopes(
  [
    { origin: 'a', paths: ['x'], cite: false },
    { origin: 'b', paths: ['x'], cite: true },
    { origin: 'a', paths: ['y'], cite: true },
    { origin: 'a', paths: ['x', 'y'], cite: true },
    { origin: 'b', paths: ['y'], cite: false },
    { origin: 'a', paths: ['x'], cite: true },
  ],
  false,
);
const STATES: readonly Checkpoint[] = [
  [],
  SIX.slice(0, 1),
  SIX.slice(0, 4),
  SIX,
].map((envs) => snapshot(peerOf(envs, 'p')));
const TAILS: readonly TailKind[] = ['none', 'live0', 'live1', 'copy0', 'late0'];

type Program = {
  readonly deferred: boolean;
  readonly subscribers: number;
  readonly top: readonly Act[];
  /** What the gap callback does, call by call. */
  readonly onGap: readonly (readonly Act[])[];
  /** What each subscriber does, each time it is told. */
  readonly onSend: readonly (readonly (readonly Act[])[])[];
};

const program = (seed: number): Program => {
  const rnd = seeded(seed);
  const pick = <T>(all: readonly T[]): T => all[Math.floor(rnd() * all.length)];
  let value = 500;
  const act = (): Act => {
    const k = rnd();
    if (k < 0.3) return { t: 'receive', env: pick(SIX) };
    if (k < 0.55) return { t: 'write', path: pick(PATHS), value: value++ };
    if (k < 0.77) return { t: 'flush' };
    if (k < 0.93)
      return {
        t: 'hydrate',
        state: rnd() < 0.3 ? 'self' : pick(STATES),
        tail: pick(TAILS),
      };
    return { t: 'tick' };
  };
  const acts = (max: number): Act[] =>
    Array.from({ length: Math.floor(rnd() * (max + 1)) }, act);
  const subscribers = 1 + Math.floor(rnd() * 3);
  return {
    deferred: rnd() < 0.5,
    subscribers,
    top: [act(), act(), ...acts(3)],
    onGap: [acts(2), acts(2)],
    onSend: Array.from({ length: subscribers }, () => [
      acts(2),
      acts(2),
      acts(1),
    ]),
  };
};

/** Makes told code act as the program says. Returns the count of acts it made. */
const told2 = (
  p: Program,
  r: Replica,
  w: World,
  rules: Rules,
): { acts: number } => {
  let gaps = 0;
  const sends = p.onSend.map(() => 0);
  const did = { acts: 0 };
  w.hook = (_, kind, note) => {
    const opening = opens(r, kind);
    const k = Number(note);
    const acts =
      kind === 'gap'
        ? p.onGap[gaps++]
        : kind === 'send'
          ? p.onSend[k][sends[k]++]
          : undefined;
    for (const a of acts ?? []) {
      did.acts++;
      perform(r, w, rules, a);
    }
    gapOver(r, opening);
  };
  return did;
};

const brief = (a: Act): string =>
  a.t === 'receive'
    ? a.env.id
    : a.t === 'write'
      ? `${a.path}=${a.value}`
      : a.t === 'hydrate'
        ? `hydrate(${a.state === 'self' ? 'self' : STATES.indexOf(a.state)},${a.tail})`
        : a.t;
const told3 = (p: Program): string =>
  JSON.stringify({
    deferred: p.deferred,
    subscribers: p.subscribers,
    top: p.top.map(brief),
    onGap: p.onGap.map((acts) => acts.map(brief)),
    onSend: p.onSend.map((slots) => slots.map((acts) => acts.map(brief))),
  });

type Engine = {
  runs: number;
  /** Runs in which told code did something from inside a call. */
  nested: number;
  raises: number;
  /** How many runs each check failed in, by the check's name. */
  found: Record<string, number>;
  witness: string[];
};
const engine = (): Engine => ({
  runs: 0,
  nested: 0,
  raises: 0,
  found: {},
  witness: [],
});
const note = (
  out: Engine,
  seed: number,
  p: Program,
  what: readonly string[],
  extra = '',
): void => {
  for (const name of new Set(what.map((c) => (c in NAMED ? c : 'own'))))
    out.found[name] = (out.found[name] ?? 0) + 1;
  if (what.length && out.witness.length < 3)
    out.witness.push(`seed ${seed}${extra} ${told3(p)}: ${what.join('; ')}`);
};
const NAMED: Record<string, true> = {
  'not idle': true,
  'left after one tick': true,
  'no new write': true,
  'state differs': true,
  'heard differs': true,
  'a number fell': true,
  'a call raised': true,
  'torn checkpoint': true,
};
const tornOnes = (r: Replica): string[] =>
  r.seen.snapshots.some(showsUnheld) ? ['torn checkpoint'] : [];

/**
 * Told code that calls back, at random: the run is compared with the same acts done in turn,
 * each at the point where it took effect, with told code that does nothing.
 */
function inTurn(rules: Rules, from: number, runs: number): Engine {
  const out = engine();
  for (let seed = from; seed < from + runs; seed++) {
    const p = program(seed);
    const r = fresh(p.deferred, 0, 'me', p.subscribers);
    r.seen.trace = [];
    const w = world();
    const did = told2(p, r, w, rules);
    const what: string[] = [];
    // nothing raises here, so no call may
    if (p.top.some((a) => attempt(() => perform(r, w, rules, a))))
      what.push('a call raised');
    out.runs++;
    if (did.acts) out.nested++;
    const trace = r.seen.trace;
    r.seen.trace = undefined;
    const flat = fresh(p.deferred, 0, 'me', p.subscribers);
    for (const a of trace) attempt(() => perform(flat, world(), rules, a));
    what.push(...atRest(r, rules));
    settle(flat, rules);
    if (print(r) !== print(flat)) what.push('state differs');
    if (heardBy(r) !== heardBy(flat)) what.push('heard differs');
    what.push(...atLast(r, rules), ...tornOnes(r));
    note(out, seed, p, what);
  }
  return out;
}

/** The same runs with one raise somewhere: the checks that need no twin. */
function inTurnRaised(rules: Rules, from: number, runs: number): Engine {
  const out = engine();
  for (let seed = from; seed < from + runs; seed++) {
    const p = program(seed);
    const probe = fresh(p.deferred, 0, 'me', p.subscribers);
    const pw = world();
    told2(p, probe, pw, rules);
    for (const a of p.top) attempt(() => perform(probe, pw, rules, a));
    if (!pw.calls) continue;
    const at = Math.floor(seeded(seed ^ 0x5bd1e995)() * pw.calls);
    const r = fresh(p.deferred, 0, 'me', p.subscribers);
    const w = world([at]);
    told2(p, r, w, rules);
    const inner = w.hook;
    let fell = false;
    const high = new Map<string, number>();
    let renumbered = 0;
    w.hook = (i, kind, hint) => {
      // a hydrate takes a number down with the state that held it
      if (renumbered !== r.seen.renumbered) high.clear();
      renumbered = r.seen.renumbered;
      for (const [o, v] of r.numbers) {
        if (v < (high.get(o) ?? 0)) fell = true;
        high.set(o, v);
      }
      inner?.(i, kind, hint);
    };
    let raised = false;
    for (const a of p.top) {
      if (attempt(() => perform(r, w, rules, a))) {
        raised = true;
        break;
      }
    }
    out.runs++;
    if (raised) out.raises++;
    // a replica without a driver has only its tick
    const what = [
      ...(fell ? ['a number fell'] : []),
      ...atEnd(r, rules),
      ...tornOnes(r),
    ];
    note(out, seed, p, what, ` raise at ${at} (${w.firstKind})`);
  }
  return out;
}

// ── an origin that goes on from an earlier life ─────────────────────────────

/** An earlier replica of the origin: two own writes, both told. */
const earlierLife = (clock: number): Env[] => {
  const old = fresh(false, clock, 'me', 1);
  write(old, 'x', 3);
  flush(old, world(), RULES);
  write(old, 'y', 4);
  flush(old, world(), RULES);
  return [...old.seen.heard[0]];
};

/**
 * A new replica of an origin is given what an earlier one wrote, in the checkpoint, in the
 * caller's tail, or both, with a write of its own pending or made by the clock as it observes.
 * One raise at every call, then a clean hydrate.
 */
function sweepOwnNumber(rules: Rules): Marks & { clashes: number } {
  const m = { ...marks(), clashes: 0 };
  const [a1, a2] = FOUR;
  for (const lifeClock of [0, 50]) {
    const life = earlierLife(lifeClock);
    for (const inCheckpoint of [0, 1, 2]) {
      for (const theirs of subsets([a1, a2])) {
        const fed = [...life.slice(0, inCheckpoint), ...theirs];
        const state = snapshot(peerOf(fed, 'p'));
        for (const inTail of [-1, 0, 1, 2]) {
          const tail = inTail < 0 ? undefined : life.slice(0, inTail);
          const known = Math.max(inCheckpoint, inTail);
          for (const s of SETTINGS) {
            for (const clockWrites of [false, true]) {
              const build = (): Replica => {
                const r = fresh(s.deferred, s.clock);
                receive(r, a1, world(), RULES);
                if (s.pending) write(r, s.pending, 9);
                return r;
              };
              const scripted = (r: Replica, w: World): void => {
                let wrote = false;
                w.hook = (_, kind) => {
                  if (!clockWrites || wrote || kind !== 'observe') return;
                  wrote = true;
                  write(r, 'x', 7);
                };
              };
              const probe = build();
              const pw = world();
              scripted(probe, pw);
              hydrate(probe, state, pw, rules, tail);
              for (let j = -1; j < pw.calls; j++) {
                const say = (): string =>
                  `${rules.name} ${inCheckpoint} in the checkpoint, ${inTail} in the tail, life clock ${lifeClock}, [${theirs.map((e) => e.id).join(' ')}] ${JSON.stringify(s)}${clockWrites ? ', the clock writes' : ''}, raise at ${j}`;
                const r = build();
                const w = world(j < 0 ? [] : [j]);
                scripted(r, w);
                const error = attempt(() => hydrate(r, state, w, rules, tail));
                m.runs++;
                if ((r.numbers.get(r.me) ?? 0) < known)
                  mark(m, 'the own number is not known', say);
                // the caller's tail has by now what its subscriber was told since
                if (error)
                  hydrate(
                    r,
                    state,
                    world(),
                    rules,
                    tail && [...tail, ...r.seen.heard[0]],
                  );
                markAll(m, atRest(r, rules), say);
                // a peer has the checkpoint's envelopes, the tail, and what this replica told
                if (
                  !r.seen.lost.size &&
                  !(w.firstKind && OWN_PATH.has(w.firstKind))
                ) {
                  const q = peerOf([
                    ...fed,
                    ...(tail ?? []),
                    ...r.seen.heard[0],
                  ]);
                  if (
                    JSON.stringify(registers(r)) !==
                      JSON.stringify(registers(q)) ||
                    r.numbers.get(r.me) !== q.numbers.get(r.me)
                  )
                    mark(m, 'not as a peer', say);
                }
                markAll(m, atLast(r, rules), say);
                if (r.seen.faults.some((f) => f.includes('a second time')))
                  m.clashes++;
              }
            }
          }
        }
      }
    }
  }
  return m;
}

// ── a document that is not a plain signal ───────────────────────────────────

type Third = {
  readonly run: Replica;
  readonly none: Replica;
  readonly whole: Replica;
  readonly error: unknown;
  readonly again: () => void;
};

/**
 * The document's set raises and the document then shows neither the object the step set nor
 * the one from before. `fresh object`: the same content in a new object. `a write on top`: code
 * the set calls writes the document again. `unreadable`: reading it raises.
 */
const third = (
  rules: Rules,
  op: 'receive' | 'hydrate',
  at: 'equal' | 'notify',
  how: 'fresh object' | 'a write on top' | 'unreadable',
  alsoNext = false,
): Third => {
  const [a1, , , b1] = FOUR;
  const state = snapshot(peerOf([a1, b1], 'p'));
  const build = (): Replica =>
    prepared([a1], { pending: null, deferred: false, clock: 0 });
  const act: Run = (r, w, ru, upTo) =>
    op === 'receive'
      ? receive(r, b1, w, ru, upTo)
      : hydrate(r, state, w, ru, undefined, upTo);
  const index = kindsOf(build, act, rules).indexOf(at);
  const run = build();
  // `alsoNext`: the call after it raises as well
  const w = world(alsoNext ? [index, index + 1] : [index]);
  w.hook = (i) => {
    if (i !== index) return;
    if (how === 'fresh object') run.doc = { ...run.doc };
    if (how === 'a write on top') write(run, 'y', 770);
    if (how === 'unreadable') w.unreadable = true;
  };
  const error = attempt(() => act(run, w, rules, 'all'));
  const none = build();
  act(none, world(), rules, 'opening');
  const whole = build();
  act(whole, world(), rules, 'all');
  return {
    run,
    none,
    whole,
    error,
    again: () => act(run, world(), rules, 'all'),
  };
};

const ALL_KINDS: readonly Kind[] = [
  'behind-base',
  'behind-own',
  'behind-queued',
  'behind-told',
  'equal',
  'floor',
  'fold',
  'gap',
  'next',
  'notify',
  'observe',
  'own-fold',
  'send',
];

/** What a sweep found, in the shape the tests assert. */
const figures = (s: Sweep): unknown => ({
  witness: s.tally.witness,
  cases: s.cases,
  cleans: s.tally.cleans,
  raises: s.tally.raises,
  seconds: s.tally.seconds,
  behind: s.tally.behind,
  kinds: [...s.kinds].sort(),
  labeled: s.labeled,
});

/** The wide sweeps take minutes: they run when asked for. */
const wide =
  (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env?.['MMSTACK_NIGHTLY'] === '1'
    ? it
    : it.skip;

describe('receive and hydrate, whole or not at all: told code and asked code', () => {
  // ── rule 1: a raise leaves the replica whole ──────────────────────────────

  it('a receive: one raise or two at every call, over sequences of two envelopes', () => {
    expect(figures(sweepReceive(RULES, 2, true))).toEqual({
      witness: {},
      cases: (12 + 144 * 2) * 2 * 12,
      cleans: 7_200,
      raises: 599_120,
      // most pairs are one raise over again: the second is reached in these
      seconds: 11_200,
      behind: 0,
      kinds: ALL_KINDS,
      labeled: { 'a gap is told': 864, 'an own write is pending': 4_800 },
    });
  });

  it('a receive of an older envelope after a newer one', () => {
    expect(figures(sweepReceive(RULES, 2, true, SETTINGS, true))).toEqual({
      witness: {},
      cases: 3_456,
      cleans: 3_456,
      raises: 96_992,
      seconds: 1_664,
      behind: 0,
      // an envelope that comes late is covered or the first of its origin: no gap is told
      kinds: ALL_KINDS.filter((k) => k !== 'gap'),
      labeled: { 'a gap is told': 0, 'an own write is pending': 2_304 },
    });
  });

  wide(
    'a receive: one raise at every call, over sequences of three envelopes',
    () => {
      expect(figures(sweepReceive(RULES, 3, false, EARLY))).toEqual({
        witness: {},
        cases: (12 + 144 * 2 + 1728 * 4) * 2 * 6,
        cleans: 86_544,
        raises: 857_760,
        seconds: 0,
        behind: 0,
        kinds: ALL_KINDS,
        labeled: { 'a gap is told': 21_168, 'an own write is pending': 57_696 },
      });
    },
  );

  it('a hydrate: one raise at every call, with each kind of tail', () => {
    for (const tail of ['none', 'live', 'collected'] as const)
      expect(figures(sweepHydrate(RULES, 1, false, SETTINGS, tail))).toEqual({
        witness: {},
        cases: 1_728,
        cleans: 1_728,
        raises: 19_392,
        seconds: 0,
        behind: 0,
        kinds: ALL_KINDS.filter((k) => k !== 'gap'),
        labeled: {
          'the checkpoint holds an own write': 576,
          'the checkpoint lacks a write the replica holds': 432,
        },
      });
  });

  it('a hydrate: one raise or two at every call, with the tail its caller keeps', () => {
    expect(figures(sweepHydrate(RULES, 1, true, SETTINGS, 'live'))).toEqual({
      witness: {},
      cases: 1_728,
      cleans: 1_728,
      raises: 192_768,
      seconds: 4_032,
      behind: 0,
      kinds: ALL_KINDS.filter((k) => k !== 'gap'),
      labeled: {
        'the checkpoint holds an own write': 576,
        'the checkpoint lacks a write the replica holds': 432,
      },
    });
  });

  wide(
    'a hydrate: one raise or two at every call, with the other kinds of tail',
    () => {
      for (const tail of ['none', 'collected'] as const)
        expect(figures(sweepHydrate(RULES, 1, true, SETTINGS, tail))).toEqual({
          witness: {},
          cases: 1_728,
          cleans: 1_728,
          raises: 192_768,
          seconds: 4_032,
          behind: 0,
          kinds: ALL_KINDS.filter((k) => k !== 'gap'),
          labeled: {
            'the checkpoint holds an own write': 576,
            'the checkpoint lacks a write the replica holds': 432,
          },
        });
    },
  );

  wide(
    'a hydrate: one raise at every call, over sequences of two envelopes',
    () => {
      for (const tail of ['none', 'live', 'collected'] as const)
        expect(figures(sweepHydrate(RULES, 2, false, EARLY, tail))).toEqual({
          witness: {},
          cases: 42_336,
          cleans: 42_336,
          raises: 490_464,
          seconds: 0,
          behind: 1_728,
          kinds: ALL_KINDS.filter((k) => k !== 'gap'),
          labeled: {
            'the checkpoint holds an own write': 14_112,
            'the checkpoint lacks a write the replica holds': 18_360,
          },
        });
    },
  );

  it('what each raise leaves, exactly', () => {
    const [a1, , a3] = FOUR;
    const own = prepared([a1], SETTINGS[2], true).recent[0];
    const state = snapshot(peerOf([own, ...FOUR], 'p'));
    const left = (op: Run): Record<string, string[]> => {
      const outcome = new Map<Kind, Set<string>>();
      for (const s of SETTINGS) {
        const build = (): Replica => prepared([a1], s, true);
        const kinds = kindsOf(build, op, RULES);
        kinds.forEach((_, i) => {
          const run = build();
          const w = world([i]);
          if (!attempt(() => op(run, w, RULES, 'all'))) return;
          const none = build();
          attempt(() => op(none, world([i]), RULES, 'opening'));
          const whole = build();
          op(whole, world(), RULES, 'all');
          const is =
            print(run) === print(whole)
              ? 'whole'
              : print(run) === print(none)
                ? 'nothing'
                : 'neither';
          const kind = w.firstKind as Kind;
          outcome.set(kind, (outcome.get(kind) ?? new Set()).add(is));
        });
      }
      return Object.fromEntries(
        [...outcome].sort().map(([k, v]) => [k, [...v].sort()]),
      );
    };
    const expected = {
      'behind-base': ['whole'],
      'behind-own': ['nothing'],
      'behind-queued': ['nothing'],
      'behind-told': ['whole'],
      equal: ['nothing'],
      floor: ['nothing'],
      fold: ['nothing'],
      next: ['nothing'],
      notify: ['whole'],
      observe: ['nothing'],
      'own-fold': ['nothing'],
      send: ['whole'],
    };
    expect(left((r, w, ru, upTo) => receive(r, a3, w, ru, upTo))).toEqual({
      ...expected,
      gap: ['nothing'],
    });
    expect(
      left((r, w, ru, upTo) => hydrate(r, state, w, ru, undefined, upTo)),
    ).toEqual(expected);
  });

  it('each part of rule 1 is needed', () => {
    // a receive with one raise, a receive with two, a hydrate with one. The first runs with
    // the replica's clock below every stamp, unless the case needs it above
    const found = (
      rules: Rules,
      settings: readonly Setting[] = EARLY,
    ): string[][] => [
      broken(sweepReceive(rules, 2, false, settings).tally),
      broken(sweepReceive(rules, 1, true).tally),
      broken(sweepHydrate(rules, 1, false, SETTINGS, 'live').tally),
    ];
    const twice = (rules: Rules): string[] =>
      broken(sweepHydrate(rules, 1, true, EARLY, 'live').tally);
    const all = (list: string[]): string[][] => [list, list, list];
    // the number written before the fold: a raise leaves it over an envelope nobody holds
    expect(found(NUMBER_FIRST)).toEqual([
      ['A1', 'A2', 'A4'],
      ['A1', 'A2', 'A4'],
      ['A1', 'A2'],
    ]);
    // written as the envelope arrives: the clock and the floor find it over nothing
    expect(found(NUMBER_AT_ARRIVAL)).toEqual([
      ['A2', 'A4', 'B5'],
      ['A2', 'A4', 'B5'],
      [],
    ]);
    // written only when the document moved: an envelope that shows nothing is held, not covered
    expect(found(NUMBER_ONLY_WHEN_SHOWN, SETTINGS)).toEqual([
      ['clean A2'],
      ['clean A2'],
      [],
    ]);
    expect(found(NO_UNDO)).toEqual([
      ['A1', 'A2', 'A3', 'A4', 'own'],
      ['A1', 'A2', 'A3', 'A4', 'own'],
      ['A1', 'A2', 'A3'],
    ]);
    // the registers are back and the order of arrival is not
    expect(found(ORDER_STAYS)).toEqual(all(['A1']));
    // undoing whatever the document did: it shows a write no register holds, and the replica
    // sends it as its own
    expect(found(UNDO_ALWAYS)).toEqual(all(['A1', 'A4', 'A5', 'own']));
    // counting a refused set as taken: the replica writes the old value back over a peer's
    expect(found(COMMIT_ALWAYS)).toEqual(all(['A1', 'A4', 'A5', 'own']));
    // the baseline before the number: its watcher runs with the envelope held and not covered,
    // and when it raises the envelope stays so
    expect(found(BASELINE_FIRST)).toEqual(all(['A1', 'A2', 'A6']));
    expect(twice(BASELINE_FIRST)).toEqual(['A1', 'A2', 'A6']);
    // it takes two raises to hear the second
    expect(found(LATE_RAISE_HEARD)).toEqual([[], ['A7'], []]);
    expect(twice(LATE_RAISE_HEARD)).toEqual(['A7']);
    expect(found(SWALLOWS)).toEqual([['A7'], ['A6', 'A7'], ['A7']]);
    expect(found(CLOCK_STAYS)).toEqual(all(['A8', 'own', 'clean own']));
    // the clock observes inside the step: a raise leaves it moved by an envelope that never came
    expect(found(CLOCK_INSIDE)).toEqual(all(['A1']));
    // a mark or a count that is put back only where the call ends well
    expect(found(MARK_AT_END, SETTINGS)).toEqual([
      ['A9', 'own', 'clean A9', 'clean own'],
      ['A9', 'own', 'clean A9', 'clean own'],
      ['A9', 'own'],
    ]);
    expect(found(BUSY_AT_END)).toEqual(
      all(['A4', 'A5', 'A9', 'tick', 'new', 'own']),
    );
    // subscribers told by a call that raised
    expect(found(TELLS_AFTER_RAISE)).toEqual(all(['A6']));
  });

  it('each part of a hydrate is needed, and of what the rules stand on', () => {
    const receive2 = (
      rules: Rules,
      settings: readonly Setting[] = EARLY,
    ): Tally => sweepReceive(rules, 2, false, settings).tally;
    const hydrate1 = (rules: Rules): Tally =>
      sweepHydrate(rules, 1, false, SETTINGS, 'live').tally;
    const says = (t: Tally, prop: string, what: string): void => {
      expect([prop, t.witness[prop]]).toEqual([
        prop,
        expect.stringContaining(what),
      ]);
    };
    // the old document stays where the checkpoint has no register
    let t = hydrate1(KEEPS_OLD_DOC);
    expect(broken(t)).toEqual(['clean peer']);
    says(t, 'clean peer', 'not the document of the checkpoint');
    // the caller's tail is not replayed
    t = hydrate1(TAIL_IGNORED);
    expect(broken(t)).toEqual(['clean peer']);
    says(t, 'clean peer', 'not the registers of a peer');
    t = hydrate1(APPLIED_STAYS);
    expect(broken(t)).toEqual(['own', 'clean own']);
    says(t, 'clean own', 'applied is behind a write a register holds');
    // no take-up before the clock observes: the write is stamped above what the call brings
    for (const tally of [receive2(NO_FIRST_TAKE), hydrate1(NO_FIRST_TAKE)]) {
      expect(broken(tally)).toEqual(['own', 'clean own']);
      says(tally, 'clean own', 'pending when the clock observed');
    }
    // a replica without a driver that tells at the end of a receive
    t = receive2(TELLS_AT_ONCE);
    expect(broken(t)).toEqual(['own', 'clean own']);
    says(t, 'clean own', 'told by a receive of a replica without a driver');
    // not rules: an own write that cites only its own origin, and a fold that ignores cites
    for (const tally of [receive2(CITES_OWN_ONLY), hydrate1(CITES_OWN_ONLY)]) {
      expect(broken(tally)).toEqual(['own', 'clean own']);
      says(tally, 'clean own', 'does not cite what it wrote over');
    }
    t = receive2(FOLD_IGNORES_CITES);
    expect(broken(t)).toEqual(['own', 'clean own']);
    says(t, 'clean own', 'a write that was written over is still live');
    says(receive2(CLOCK_STAYS), 'clean own', 'the clock is behind a stamp');
    says(receive2(MARK_AT_END, SETTINGS), 'clean own', 'send told from inside');
  });

  it('a checkpoint that is behind takes the number down with the envelope, so a second delivery is taken', () => {
    const [a1] = FOUR;
    const r = prepared([a1], SETTINGS[0]);
    hydrate(r, snapshot(peerOf([], 'p')), world(), RULES);
    expect([covers(r, a1), holds(r, a1)]).toEqual([false, false]);
    receive(r, a1, world(), RULES);
    expect([covers(r, a1), holds(r, a1)]).toEqual([true, true]);

    const kept = prepared([a1], SETTINGS[0]);
    hydrate(kept, snapshot(peerOf([], 'p')), world(), NUMBERS_KEPT);
    receive(kept, a1, world(), NUMBERS_KEPT);
    expect([covers(kept, a1), holds(kept, a1)]).toEqual([true, false]);
    const t = sweepHydrate(NUMBERS_KEPT, 1, false).tally;
    expect(t.behind).toBe(432);
    expect(broken(t)).toEqual(['clean A2', 'clean peer']);
    // a receive never does that
    expect(sweepReceive(RULES, 2, false).tally.behind).toBe(0);
  });

  it('with no raise, every order of delivery that keeps each origin in turn ends in the same registers', () => {
    let orders = 0;
    for (const specs of sequences(3)) {
      const envs = envelopes(specs, false);
      const all = new Set<string>();
      const walk = (done: Env[], rest: Env[]): void => {
        if (!rest.length) {
          orders++;
          all.add(JSON.stringify(registers(peerOf(done))));
          return;
        }
        for (const e of rest) {
          // the first of its origin among what is left
          if (rest.find((o) => o.origin === e.origin) !== e) continue;
          walk(
            [...done, e],
            rest.filter((o) => o !== e),
          );
        }
      };
      walk([], envs);
      expect(all.size).toBe(1);
    }
    expect(orders).toBe(4_548);
  });

  // ── rules 2 and 3: code that is only asked ────────────────────────────────

  it('asked code that writes, flushes, ticks, calls or asks for a checkpoint, at every call', () => {
    const m = sweepAsked(RULES);
    expect(m.witness).toEqual({});
    expect([m.runs, m.refusals]).toEqual([6_231, 960]);
    const k = sweepToldTick(RULES);
    expect(k.witness).toEqual({});
    expect(k.runs).toBe(43);
  });

  it('each part of rules 2 and 3 is needed', () => {
    const found = (rules: Rules): string[] => marked(sweepAsked(rules));
    const says = (rules: Rules, what: string): void => {
      expect([rules.name, sweepAsked(rules).witness['own']]).toEqual([
        rules.name,
        expect.stringContaining(what),
      ]);
    };
    // a call that writes is let in: it runs inside the step it was called from, and where it
    // wrote the document that step ends with the error for a write made inside it
    expect(found(ASKED_MAY_CALL)).toEqual([
      'caller heard another',
      'changed something',
      'not as without it',
      'not refused',
      'own',
    ]);
    // refused after the own write was taken up: the refusal is not a raise like any other
    expect(found(REFUSES_LATE)).toEqual([
      'changed something',
      'not as a raise there',
      'not as without it',
      'not refused',
      'own',
    ]);
    // a covered envelope let through unrefused
    expect(found(COVERED_FIRST)).toEqual(['not refused']);
    // the refusal swallowed with the raise it is
    expect(found(SWALLOWS)).toEqual(['caller heard another']);
    // a flush from asked code runs: inside a step it stamps what is the peer's. `raised`: a
    // raise that lands in the tick the asked code made comes out of that code
    expect(found(ASKED_FLUSH_RUNS)).toEqual([
      'changed something',
      'not as without it',
      'own',
      'raised',
    ]);
    says(ASKED_FLUSH_RUNS, 'sent, and nobody wrote it');
    expect(found(SNAPSHOT_INSIDE)).toEqual(['not refused', 'torn checkpoint']);
    // answered outside a step: a take-up is half done there, and the checkpoint shows an own
    // write that no register holds yet
    expect(found(SNAPSHOT_ASKED)).toEqual(['not refused', 'torn checkpoint']);
    // the own write taken up once, or twice, or not before the clock, or not again after it;
    // the clock called after the last take-up; the tail's stamps observed inside the step.
    // The last two with the step going on after the clock wrote: as the rules stand such a
    // write ends the call, which a test of its own holds
    for (const [rules, what] of [
      [TAKES_ONCE, 'pending when the clock observed'],
      [TAKES_TWICE, 'pending when the clock observed'],
      [NO_FIRST_TAKE, 'pending when the clock observed'],
      [NO_SECOND_TAKE, 'written over before it was stamped'],
      [
        without('CLOCK_INSIDE_WRITE_ALLOWED', {
          clockInside: true,
          stepWriteAllowed: true,
        }),
        'written over before it was stamped',
      ],
      [
        without('TAIL_CLOCK_INSIDE_WRITE_ALLOWED', {
          tailClockInside: true,
          stepWriteAllowed: true,
        }),
        'written over before it was stamped',
      ],
    ] as const) {
      expect([rules.name, found(rules)]).toEqual([rules.name, ['own']]);
      says(rules, what);
    }
    // two lines that mattered only while a step went on after a fold wrote the document, and
    // are no rule now that such a write ends the call: the baseline moved to the whole
    // document (what the fold wrote is never sent), the document set from what was read
    // before the fold (what the fold wrote is gone). As the rules stand neither is seen
    expect(found(BASELINE_WHOLE)).toEqual([]);
    expect(found(DOC_READ_FIRST)).toEqual([]);
    const whole = without('BASELINE_WHOLE_WRITE_ALLOWED', {
      baselineWhole: true,
      stepWriteAllowed: true,
    });
    expect(found(whole)).toEqual(['own']);
    says(whole, 'never stamped');
    const readFirst = without('DOC_READ_FIRST_WRITE_ALLOWED', {
      docReadFirst: true,
      stepWriteAllowed: true,
    });
    expect(found(readFirst)).toEqual(['own']);
    says(readFirst, 'written over before it was stamped');
    // a tick that ran inside the step is not run again
    expect(found(WAKES_FOR_QUEUED)).toEqual(['tick']);
    expect(found(NEVER_WAKES)).toEqual(['not as without it', 'tick']);
    expect(marked(sweepToldTick(NEVER_WAKES))).toEqual(['tick']);
    // what a raise leaves set
    expect(found(MARK_AT_END)).toEqual(['not idle', 'own']);
    expect(found(BUSY_AT_END)).toEqual([
      'no new write',
      'not idle',
      'own',
      'tick',
    ]);
    expect(marked(sweepToldTick(BUSY_AT_END))).toEqual([
      'no new write',
      'not idle',
      'own',
      'tick',
    ]);
    // the gap callback's tick tells inside the receive
    const inside = sweepToldTick(TELLS_INSIDE);
    expect(marked(inside)).toEqual(['own']);
    expect(inside.witness['own']).toContain(
      'told inside a receive or a hydrate',
    );
  });

  // ── rule 4: code that is told ─────────────────────────────────────────────

  it('told code that calls back: the run is the same acts done in turn', () => {
    const e = inTurn(RULES, 1, 150_000);
    expect(e.witness).toEqual([]);
    // `nested`: the runs in which told code did something from inside a call
    expect([e.runs, e.nested, e.found]).toEqual([150_000, 48_574, {}]);
  });

  it('told code that calls back, with one raise somewhere: one tick leaves nothing', () => {
    const e = inTurnRaised(RULES, 1, 150_000);
    expect(e.witness).toEqual([]);
    expect([e.runs, e.raises, e.found]).toEqual([136_582, 136_582, {}]);
    // woken after a receive or a hydrate only: a raise out of a tick or a flush of a replica
    // without a driver has used the tick up, and the own write waits for the next write
    const stranded = inTurnRaised(WAKES_AFTER_RECEIVE_ONLY, 1, 150_000);
    expect([stranded.runs, stranded.found]).toEqual([
      136_582,
      { 'left after one tick': 209 },
    ]);
  });

  wide('told code that calls back, two million runs each way', () => {
    const clean = inTurn(RULES, 150_001, 2_000_000);
    expect(clean.witness).toEqual([]);
    expect([clean.runs, clean.found]).toEqual([2_000_000, {}]);
    const raised = inTurnRaised(RULES, 150_001, 2_000_000);
    expect(raised.witness).toEqual([]);
    expect(raised.found).toEqual({});
    const stranded = inTurnRaised(WAKES_AFTER_RECEIVE_ONLY, 150_001, 2_000_000);
    expect(Object.keys(stranded.found)).toEqual(['left after one tick']);
  });

  it('each part of rule 4 is needed', () => {
    const found = (rules: Rules): [string[], string[], string[]] => {
      const clean = inTurn(rules, 1, 30_000);
      const raised = inTurnRaised(rules, 1, 30_000);
      return [
        Object.keys(clean.found).sort(),
        Object.keys(raised.found).sort(),
        [...clean.witness, ...raised.witness],
      ];
    };
    const differs = ['heard differs', 'state differs'];
    const check = (
      rules: Rules,
      clean: string[],
      raised: string[],
      what?: string,
    ): void => {
      const [c, r, witness] = found(rules);
      expect([rules.name, c, r]).toEqual([rules.name, clean, raised]);
      if (what)
        expect([rules.name, witness.join('\n')]).toEqual([
          rules.name,
          expect.stringContaining(what),
        ]);
    };
    // a flush made by a subscriber queues and returns: it has told nothing
    check(
      ONE_LOOP,
      ['own'],
      ['own'],
      'a flush returned with an own write untold',
    );
    // a write off the queue once its last subscriber was called: a hydrate drops it
    check(NESTED_ENDS, differs, ['own'], 'did not hear every own write once');
    check(NOT_IN_FLIGHT, differs, []);
    check(TAIL_ONLY, differs, []);
    check(TAIL_IGNORED, differs, []);
    // the number not read again after the gap callback: a covered envelope is folded
    check(NO_REREAD, differs, []);
    // read again and refused when it moved at all: an envelope that is not covered is dropped
    check(REREAD_STRICT, differs, []);
    // a receive made while a write is being told does nothing
    check(DROPS_WHILE_TELLING, differs, []);
    // the gap callback after the opening: what it writes is written over
    check(
      GAP_AFTER_OPENING,
      [...differs, 'own'].sort(),
      ['own'],
      'written over before it was stamped',
    );
    // told inside: by a call the gap callback made, or at once by a replica without a driver
    check(TELLS_INSIDE, ['own'], ['own'], 'told inside a receive or a hydrate');
    check(
      TELLS_AT_ONCE,
      ['own'],
      ['own'],
      'told by a receive of a replica without a driver',
    );
    // a subscriber's raise takes the waiting writes with it
    check(RAISE_DROPS_QUEUE, [], ['own'], 'did not hear every own write once');
    // the number before the fold: a raise leaves an envelope covered that nobody holds
    check(NUMBER_FIRST, [], ['own'], 'is covered and not held after a raise');
    // what a raise leaves set
    check(
      BUSY_AT_END,
      [],
      ['left after one tick', 'no new write', 'not idle', 'own'],
    );
    check(
      MARK_AT_END,
      ['a call raised', 'heard differs', 'not idle', 'own'],
      ['not idle', 'own'],
    );
    // a checkpoint that shows the document as it is: what a subscriber wrote while the
    // checkpoint's flush told it is shown, and no register holds it
    check(SNAPSHOT_READS_LIVE, ['torn checkpoint'], ['torn checkpoint']);
  });

  // ── an origin that goes on from an earlier life: KNOWN, and not these rules' ───────────
  //
  // The rules are stated for a replica whose own number is at or above what any checkpoint or
  // tail brings of its origin. A new replica under an old origin, with no `restore`, is below
  // it, and uses a version of the earlier life again. That is the store's today and the
  // subject of a later change. These tests hold what the rules do there, so that a change to
  // it is deliberate: when that change lands, the counts under `RULES` go to none.

  it('KNOWN: an origin that goes on from an earlier life uses a version again', () => {
    const m = sweepOwnNumber(RULES);
    expect(marked(m)).toEqual(['own', 'the own number is not known']);
    expect([m.runs, m.clashes]).toEqual([37_952, 24_576]);
  });

  it('the forms that were tried for it, and what each leaves', () => {
    const found = (rules: Rules): [string[], boolean] => {
      const m = sweepOwnNumber(rules);
      return [marked(m), m.clashes > 0];
    };
    // learned as the hydrate opens and kept after a raise: nothing in this sweep. What is wrong
    // with it is outside the sweep: the kept number is read by whoever reads the numbers
    expect(found(OWN_NUMBER_FIRST)).toEqual([[], false]);
    // learned after the first take-up: the write that was pending is stamped below it
    expect(found(OWN_NUMBER_AFTER_TAKE)).toEqual([
      ['own', 'the own number is not known'],
      true,
    ]);
    // put back when the hydrate raises, always or when nothing was stamped above it
    expect(found(OWN_NUMBER_PUT_BACK)).toEqual([
      ['own', 'the own number is not known'],
      true,
    ]);
    // put back only when nothing was stamped above it: no version twice inside this sweep,
    // and the number is left below the earlier life's for the next write
    expect(found(OWN_NUMBER_PUT_BACK_UNUSED)).toEqual([
      ['the own number is not known'],
      false,
    ]);
    // the sweep reads what every sweep reads
    const first = (name: string, change: Partial<Rules>): Rules => ({
      ...OWN_NUMBER_FIRST,
      ...change,
      name,
    });
    expect(found(first('FIRST_CLOCK_STAYS', { clockStays: true }))).toEqual([
      ['no new write', 'own'],
      false,
    ]);
    expect(found(first('FIRST_TAIL_IGNORED', { tailIgnored: true }))).toEqual([
      ['not as a peer'],
      false,
    ]);
    expect(found(first('FIRST_BUSY_AT_END', { busyAtEnd: true }))).toEqual([
      ['no new write', 'not as a peer', 'not idle', 'own', 'tick'],
      false,
    ]);
  });

  it('a replica never takes an envelope of its own origin', () => {
    const echo: Env = {
      id: 'me5',
      origin: 'me',
      version: 5,
      stamp: 50,
      ops: [{ path: 'x', value: 3, cites: [] }],
    };
    const taken = (rules: Rules): [number, number | undefined, number] => {
      const r = fresh(false, 0);
      const w = world();
      receive(r, echo, w, rules);
      return [w.calls, r.numbers.get('me'), r.doc['x']];
    };
    expect(taken(RULES)).toEqual([0, undefined, 0]);
    expect(taken(OWN_ECHO_TAKEN)).toEqual([5, 5, 3]);
  });

  // ── rule 1, third answer: a document that is not a plain signal ───────────

  it('the set is refused and the document answers with a new object: as if it never came', () => {
    for (const op of ['receive', 'hydrate'] as const) {
      const t = third(RULES, op, 'equal', 'fresh object');
      expect(t.error).toBeInstanceOf(Raised);
      expect(print(t.run)).toBe(print(t.none));
      settle(t.run, RULES);
      expect(t.run.seen.heard[0]).toEqual([]);
      t.again();
      expect(print(t.run)).toBe(print(t.whole));
      owed(t.run);
      expect(t.run.seen.faults).toEqual([]);
      // counted as taken, the replica sends the old value over the peer's
      const c = third(THIRD_COMMITS, op, 'equal', 'fresh object');
      settle(c.run, THIRD_COMMITS);
      expect(c.run.seen.faults).toEqual(['sent, and nobody wrote it: x=10']);
    }
  });

  it('the set went through and the document answers with a new object: undone, nothing sent, and a second delivery heals', () => {
    for (const op of ['receive', 'hydrate'] as const) {
      const t = third(RULES, op, 'notify', 'fresh object');
      expect(t.error).toBeInstanceOf(Raised);
      expect(registers(t.run)).toEqual(registers(t.none));
      expect(t.run.numbers.get('b')).toBe(undefined);
      // the document shows the peer's write, and the baseline has moved to it
      expect([t.run.doc['x'], t.run.baseline['x']]).toEqual([40, 40]);
      settle(t.run, RULES);
      expect(t.run.seen.heard[0]).toEqual([]);
      t.again();
      expect(print(t.run)).toBe(print(t.whole));
      owed(t.run);
      expect(t.run.seen.faults).toEqual([]);
      // undone with the baseline left: the replica sends the peer's write as its own
      const c = third(THIRD_UNDOES_ONLY, op, 'notify', 'fresh object');
      settle(c.run, THIRD_UNDOES_ONLY);
      expect(c.run.seen.faults).toEqual(['sent, and nobody wrote it: x=40']);
    }
  });

  it('what the third answer costs, by name', () => {
    for (const op of ['receive', 'hydrate'] as const) {
      // code the set calls writes the document again and raises: its write is not sent
      for (const at of ['equal', 'notify'] as const) {
        const t = third(RULES, op, at, 'a write on top');
        expect(registers(t.run)).toEqual(registers(t.none));
        settle(t.run, RULES);
        expect(t.run.seen.heard[0]).toEqual([]);
        t.again();
        settle(t.run, RULES);
        settle(t.whole, RULES);
        expect(registers(t.run)).toEqual(registers(t.whole));
        owed(t.run);
        // a later receive leaves it in the document, unsent; a later hydrate writes over it
        expect(t.run.seen.faults).toEqual([
          op === 'receive'
            ? 'never stamped: y=770'
            : 'written over before it was stamped: y=770',
        ]);
      }
      // a document that cannot be read after a set that did not go through: as if it never came
      const refused = third(RULES, op, 'equal', 'unreadable');
      expect(print(refused.run)).toBe(print(refused.none));
      // and after one that did: the fold is undone, the baseline cannot be moved, and the next
      // flush sends what the document shows
      const stored = third(RULES, op, 'notify', 'unreadable');
      expect(registers(stored.run)).toEqual(registers(stored.none));
      expect(stored.run.numbers.get('b')).toBe(undefined);
      settle(stored.run, RULES);
      expect(stored.run.seen.faults).toEqual([
        'sent, and nobody wrote it: x=40',
      ]);
    }
    // a setter that always stores another object and raises is never taken
    const [a1, , , b1] = FOUR;
    const r = prepared([a1], SETTINGS[0]);
    for (let n = 0; n < 3; n++) {
      const w = world();
      w.hook = (_, kind) => {
        if (kind !== 'notify') return;
        r.doc = { ...r.doc };
        throw new Raised('notify', -1);
      };
      expect(attempt(() => receive(r, b1, w, RULES))).toBeInstanceOf(Raised);
      expect([covers(r, b1), holds(r, b1)]).toEqual([false, false]);
    }
  });

  it('after the third answer the watcher of the baseline may raise, and the caller still hears the first', () => {
    for (const op of ['receive', 'hydrate'] as const) {
      const t = third(RULES, op, 'notify', 'fresh object', true);
      expect(t.error).toBeInstanceOf(Raised);
      expect((t.error as Raised).kind).toBe('notify');
      expect(registers(t.run)).toEqual(registers(t.none));
    }
  });

  // ── the checks themselves ─────────────────────────────────────────────────

  it('each check that reads a replica alone speaks on a state spoiled by hand', () => {
    const [a1, , , b1] = FOUR;
    const spoiled = (spoil: (r: Replica) => void): string[] => {
      const r = prepared([a1, b1], SETTINGS[0]);
      spoil(r);
      return unsound(r);
    };
    expect(spoiled(() => undefined)).toEqual([]);
    expect(spoiled((r) => (r.clock = 0))).toEqual([
      'the clock is behind a stamp a register holds',
    ]);
    expect(spoiled((r) => (r.doc = r.baseline = { ...r.doc, x: 77 }))).toEqual([
      'the document does not show what its register folds to: x',
    ]);
    expect(spoiled((r) => r.arrived.clear())).toEqual([
      'a write in a register has no arrival',
    ]);
    expect(spoiled((r) => r.applied.set('a', 0))).toEqual([
      'applied is behind a write a register holds: a',
    ]);
    // b1 cites a1's write to x
    expect(spoiled((r) => r.cells.get('x')?.water.clear())).toEqual([
      'a write that was written over is still live: x',
    ]);

    const told = (spoil: (r: Replica) => void): string[] => {
      const r = prepared([a1], SETTINGS[0]);
      for (const value of [5, 6]) {
        write(r, 'x', value);
        flush(r, world(), RULES);
      }
      spoil(r);
      owed(r);
      return r.seen.faults;
    };
    expect(told(() => undefined)).toEqual([]);
    expect(told((r) => write(r, 'y', 7))).toEqual([
      'an own write is left pending',
      'never stamped: y=7',
    ]);
    expect(told((r) => r.queue.push(r.seen.own[0]))).toEqual([
      'an own write is left queued',
    ]);
    expect(told((r) => r.seen.heard[0].reverse())).toEqual([
      'subscriber 0 heard own writes out of order',
    ]);
    expect(told((r) => r.seen.heard[1].pop())).toEqual([
      'subscriber 1 did not hear every own write once',
    ]);
    expect(told((r) => r.seen.heard[1].push(r.seen.own[0]))).toEqual([
      'subscriber 1 heard own writes out of order',
      'subscriber 1 did not hear every own write once',
    ]);

    // an own write that cites a write its writer never saw: the peer's arrives, by hand,
    // between the write and its take-up
    const unseen = prepared([a1], SETTINGS[0]);
    write(unseen, 'x', 5);
    foldEnv(unseen, b1, world(), 'fold', null);
    flush(unseen, world(), RULES);
    expect(unseen.seen.faults).toEqual([
      'cites what its writer never saw: x=5',
    ]);

    const rest = (deferred: boolean, spoil: (r: Replica) => void): string[] => {
      const r = prepared([a1], { pending: null, deferred, clock: 0 });
      spoil(r);
      return atRest(r, RULES);
    };
    expect(rest(false, () => undefined)).toEqual([]);
    expect(rest(false, (r) => r.busy++)).toEqual(['not idle']);
    expect(rest(false, (r) => (r.inStep = true))).toEqual(['not idle']);
    expect(rest(false, (r) => r.asked++)).toEqual(['not idle']);
    expect(
      rest(false, (r) =>
        r.seen.frames.push({ call: 'receive', closing: true }),
      ),
    ).toEqual(['not idle']);
    expect(
      rest(true, (r) => {
        write(r, 'y', 7);
        r.tickDue = false;
      }),
    ).toEqual(['left after one tick']);
    const last = (spoil: (r: Replica) => void, rules = RULES): string => {
      const r = prepared([a1], SETTINGS[0]);
      spoil(r);
      return atLast(r, rules)[0];
    };
    expect(last(() => undefined)).toBe(undefined);
    // a flush that cannot tell leaves the write queued; one that does nothing leaves it pending
    expect(last((r) => r.busy++)).toBe('no new write');
    expect(last((r) => r.asked++)).toBe('no new write');
    // a clock under a peer's stamp, and an own write that does not cite the peer's: the register
    // holds the new write and folds to the peer's
    expect(last((r) => (r.clock = 0), CITES_OWN_ONLY)).toBe('no new write');
    // a clock under the replica's own last stamp: the register keeps the older write
    expect(
      last((r) => {
        write(r, 'x', 5);
        flush(r, world(), RULES);
        r.clock = 0;
      }),
    ).toBe('no new write');
  });

  it('a raise is read straight after it, before the envelope comes again', () => {
    // the tick of a replica without a driver is lost with the raise, by hand: the write that
    // was queued waits. Delivering again wakes the tick, so only the first look can see it
    const [a1, , a3] = FOUR;
    const build = (): Replica =>
      prepared([a1], { pending: 'x', deferred: true, clock: 0 });
    const op: Run = (r, w, rules, upTo) => {
      try {
        receive(r, a3, w, rules, upTo);
      } finally {
        if (w.throwAt.size && upTo === 'all') r.tickDue = false;
      }
    };
    const at = kindsOf(build, op, RULES).indexOf('observe');
    const t = tally();
    judge(t, RULES, [at], build, op, [a1, a3], () => 'by hand');
    // and until then the subscribers have not heard what the twin's have
    expect(broken(t)).toEqual(['A5', 'tick']);
  });

  it('a raise late in a hydrate puts back what the checkpoint raised twice', () => {
    const [a1, a2] = FOUR;
    const state = snapshot(peerOf([a1, a2], 'p'));
    const op: Run = (r, w, rules) => hydrate(r, state, w, rules);
    const at = kindsOf(() => fresh(false, 0), op, RULES).indexOf('equal');
    const r = fresh(false, 0);
    expect(attempt(() => op(r, world([at]), RULES, 'all'))).toBeInstanceOf(
      Raised,
    );
    expect([byKey(r.applied), registers(r)]).toEqual([[], []]);
  });

  it('a clean hydrate is read against a peer on registers, numbers and document', () => {
    const [a1, , , b1] = FOUR;
    const fed = [a1, b1];
    const state = snapshot(peerOf(fed, 'p'));
    const against = (spoil: (r: Replica) => void): string | undefined => {
      const r = prepared([a1], SETTINGS[0]);
      hydrate(r, state, world(), RULES);
      spoil(r);
      return asPeer(r, state, fed);
    };
    expect(against(() => undefined)).toBe(undefined);
    expect(against((r) => r.cells.delete('x'))).toBe(
      'not the registers of a peer that heard the same',
    );
    expect(against((r) => r.numbers.set('me', 5))).toBe(
      'not the own number a peer has',
    );
    expect(against((r) => r.numbers.set('a', 9))).toBe(
      "not the checkpoint's number of a",
    );
    expect(against((r) => (r.doc = { ...r.doc, y: 5 }))).toBe(
      'not the document of the checkpoint and the registers',
    );
  });

  it('a hydrate takes the document, the numbers and the order of arrival from the checkpoint', () => {
    const [a1, a2, , b1] = FOUR;
    // a path the checkpoint does not have is gone
    const keys = (rules: Rules): [string, number][] => {
      const r = fresh(false, 0);
      r.doc = r.baseline = { x: 0, y: 0, z: 5 };
      hydrate(r, snapshot(peerOf([a1], 'p')), world(), rules);
      return entries(r.doc);
    };
    expect(keys(RULES)).toEqual([
      ['x', 10],
      ['y', 0],
    ]);
    expect(keys(KEEPS_OLD_DOC)).toEqual([
      ['x', 10],
      ['y', 0],
      ['z', 5],
    ]);
    // a number falls with the state that held it
    const number = (rules: Rules): number | undefined => {
      const r = prepared([a1, a2], SETTINGS[0]);
      hydrate(r, snapshot(peerOf([a1], 'p')), world(), rules);
      return r.numbers.get('a');
    };
    expect([number(RULES), number(NUMBERS_KEPT)]).toEqual([1, 2]);
    // what came with the checkpoint arrived before what comes after it
    const r = fresh(false, 0);
    hydrate(r, snapshot(peerOf([a1], 'p')), world(), RULES);
    receive(r, b1, world(), RULES);
    expect(
      [...r.arrived].sort(([, m], [, n]) => m - n).map(([key]) => key),
    ).toEqual(['x/a', 'x/b']);
  });

  it('a tick used up by code that is only asked is woken again', () => {
    // the floor writes the document and ticks, inside the tick that is stamping. The inner tick
    // does nothing and has used the tick up; the write waits for the next one
    const left = (rules: Rules): [string[], boolean] => {
      const r = fresh(true, 0);
      write(r, 'x', 1);
      const w = world();
      let wrote = false;
      w.hook = (_, kind) => {
        if (kind !== 'floor' || wrote) return;
        wrote = true;
        write(r, 'y', 2);
        tick(r, w, rules);
      };
      tick(r, w, rules);
      return [pendingPaths(r), r.tickDue];
    };
    expect(left(RULES)).toEqual([['y'], true]);
    expect(left(WAKES_AFTER_RECEIVE_ONLY)).toEqual([['y'], false]);
  });

  it('an own emission wakes the tick as every other call does', () => {
    // the floor writes the document and ticks, inside an emission. The inner tick has used
    // the tick up; the emission wakes it again as it ends
    const after = (rules: Rules): [boolean, string[]] => {
      const r = fresh(true, 0);
      const w = world();
      let wrote = false;
      w.hook = (_, kind) => {
        if (kind !== 'floor' || wrote) return;
        wrote = true;
        write(r, 'y', 2);
        tick(r, w, rules);
      };
      emit(r, w, rules, 'x', 1);
      const due = r.tickDue;
      tick(r, world(), rules);
      return [due, pendingPaths(r)];
    };
    expect(after(RULES)).toEqual([true, []]);
    expect(after(EMIT_DOES_NOT_WAKE)).toEqual([false, ['y']]);
  });

  it('asked code that keeps writing: the opening gives up at its bound, and the call has not happened', () => {
    const [a1] = FOUR;
    const state = snapshot(peerOf([a1], 'p'));
    // the floor writes a new value each time it is asked, `writes` times in all
    const run = (
      rules: Rules,
      op: 'receive' | 'hydrate',
      writes: number,
    ): [unknown, Replica] => {
      const r = fresh(false, 0);
      write(r, 'x', 1);
      let n = 0;
      const w = world();
      w.hook = (_, kind) => {
        if (kind === 'floor' && n < writes) write(r, 'y', ++n);
      };
      const error = attempt(() =>
        op === 'receive'
          ? receive(r, a1, w, rules)
          : hydrate(r, state, w, rules),
      );
      return [error, r];
    };
    for (const op of ['receive', 'hydrate'] as const) {
      // one take-up for x and one for each write: 99 writes are a hundred take-ups
      const [clean, under] = run(RULES, op, 99);
      expect([op, clean, holds(under, a1), under.seen.own.length]).toEqual([
        op,
        undefined,
        true,
        100,
      ]);
      const [error, over] = run(RULES, op, 100);
      expect(error).toBeInstanceOf(Unending);
      expect([op, holds(over, a1), covers(over, a1), idle(over)]).toEqual([
        op,
        false,
        false,
        true,
      ]);
      // the hundred own writes stamped by then are told, once and in order, with the one
      // still pending that this flush takes up; and the next call works
      expect(over.seen.own.length).toBe(100);
      flush(over, world(), RULES);
      expect(over.seen.heard[0].map((e) => e.version)).toEqual(
        Array.from({ length: 101 }, (_, i) => i + 1),
      );
      expect(atEnd(over, RULES)).toEqual([]);
      if (op === 'receive') receive(over, a1, world(), RULES);
      else hydrate(over, state, world(), RULES);
      expect([op, holds(over, a1)]).toEqual([op, true]);
      // without the bound the same call goes on for as long as the code writes
      const [none, unbounded] = run(NO_BOUND, op, 5_000);
      expect([op, none, unbounded.seen.own.length]).toEqual([
        op,
        undefined,
        5_001,
      ]);
    }
  });

  it('a checkpoint flushes first, and shows the document as of that flush', () => {
    const both = without('SNAPSHOT_NO_FLUSH_READS_LIVE', {
      snapshotNoFlush: true,
      snapshotLive: true,
    });
    // the user writes y=5, asks for a checkpoint, and writes the old value back
    const back = (rules: Rules): [boolean, number, number] => {
      const r = fresh(false, 0);
      write(r, 'y', 5);
      const state = snapshot(r, rules);
      write(r, 'y', 0);
      flush(r, world(), rules);
      const z = fresh(false, 0, 'z');
      hydrate(z, state, world(), RULES);
      for (const e of r.seen.heard[0]) receive(z, e, world(), RULES);
      return [tornCheckpoint(state), state.doc['y'], z.doc['y']];
    };
    // flushed first, the 5 is an own write: in the checkpoint, and peers hear it and the 0
    expect(back(RULES)).toEqual([false, 5, 0]);
    // without the flush the checkpoint is whole and behind: it has no 5
    expect(back(SNAPSHOT_NO_FLUSH)).toEqual([false, 0, 0]);
    // the live document without the flush: a 5 that no register holds and nobody sends
    expect(back(both)).toEqual([true, 5, 5]);

    // a subscriber writes y=7 as it is told of x=1, and later writes the old value back
    const told = (rules: Rules): [boolean, number, string[], number] => {
      const r = fresh(false, 0);
      const w = world();
      let wrote = false;
      w.hook = (_, kind) => {
        if (kind !== 'send' || wrote) return;
        wrote = true;
        write(r, 'y', 7);
      };
      write(r, 'x', 1);
      const state = snapshot(r, rules, w);
      const pending = pendingPaths(r);
      write(r, 'y', 0);
      flush(r, world(), rules);
      const z = fresh(false, 0, 'z');
      hydrate(z, state, world(), RULES);
      for (const e of r.seen.heard[0]) receive(z, e, world(), RULES);
      return [tornCheckpoint(state), state.doc['y'], pending, z.doc['y']];
    };
    // the 7 is pending when the checkpoint is read, and is not in it
    expect(told(RULES)).toEqual([false, 0, ['y'], 0]);
    // as the store reads it today: the flush has told, the live document shows the 7
    expect(told(SNAPSHOT_READS_LIVE)).toEqual([true, 7, ['y'], 7]);
  });

  it('a checkpoint asked for by asked code outside a step is refused', () => {
    const [a1, , , b1] = FOUR;
    const run = (rules: Rules): [unknown, Checkpoint[]] => {
      const r = prepared([a1], { pending: 'x', deferred: false, clock: 0 });
      const w = world();
      w.hook = (_, kind) => {
        if (kind === 'observe') r.seen.snapshots.push(snapshot(r, rules, w));
      };
      return [attempt(() => receive(r, b1, w, rules)), r.seen.snapshots];
    };
    const [error, none] = run(RULES);
    expect(error).toBeInstanceOf(Refused);
    expect(none).toEqual([]);
    const [quiet, answered] = run(SNAPSHOT_ASKED);
    expect([quiet, answered.length]).toEqual([undefined, 1]);
  });

  // ── six cases that broke the rules this file replaces ─────────────────────

  it('the clock cannot deliver an envelope as it observes', () => {
    const [a1, , a3] = FOUR;
    const run = (rules: Rules, caught: boolean): [Replica, unknown] => {
      const r = fresh(false, 0);
      const w = world();
      w.hook = (_, kind) => {
        if (kind !== 'observe' || r.seen.refused.length) return;
        try {
          receive(r, a1, w, rules);
        } catch (e) {
          if (!caught) throw e;
        }
      };
      return [r, attempt(() => receive(r, a3, w, rules))];
    };
    // kept to itself, the refusal changes nothing: the envelope is taken
    const [kept, none] = run(RULES, true);
    expect(none).toBe(undefined);
    expect([kept.seen.refused, covers(kept, a3), holds(kept, a3)]).toEqual([
      ['receive'],
      true,
      true,
    ]);
    // let through, it is a raise like any other: the envelope has not happened
    const [through, error] = run(RULES, false);
    expect(error).toBeInstanceOf(Refused);
    expect(print(through)).toBe(print(fresh(false, 0)));
    // let in, a2 is covered and missing and no gap was told; taken in turn it is told
    const w = world();
    const inside = fresh(false, 0);
    let delivered = false;
    w.hook = (_, kind) => {
      if (kind !== 'observe' || delivered) return;
      delivered = true;
      receive(inside, a1, w, ASKED_MAY_CALL);
    };
    receive(inside, a3, w, ASKED_MAY_CALL);
    expect(inside.seen.gaps).toEqual([]);
    expect(peerOf([a1, a3]).seen.gaps).toEqual(['a:2:3']);
  });

  it('own writes leave in the order they were stamped when the own fold flushes', () => {
    const [a1, , a3] = FOUR;
    const heard = (rules: Rules, op: 'receive' | 'hydrate'): number[][] => {
      const r = prepared([a1], { pending: 'x', deferred: false, clock: 0 });
      const w = world();
      let wrote = false;
      w.hook = (_, kind) => {
        if (kind === 'next' && !wrote) {
          wrote = true;
          write(r, 'y', 701);
        }
        if (kind === 'own-fold') flush(r, w, rules);
      };
      if (op === 'receive') receive(r, a3, w, rules);
      else hydrate(r, snapshot(peerOf([a1], 'p')), w, rules);
      settle(r, rules);
      return r.seen.heard.map((h) => h.map((e) => e.version));
    };
    for (const op of ['receive', 'hydrate'] as const) {
      expect(heard(RULES, op)).toEqual([
        [1, 2],
        [1, 2],
      ]);
      expect(heard(ASKED_FLUSH_RUNS, op)).toEqual([
        [2, 1],
        [2, 1],
      ]);
    }
  });

  it('KNOWN: a write pending when a hydrate brings an earlier life uses its version again', () => {
    const life = earlierLife(50);
    const state = snapshot(peerOf(life, 'p'));
    const versions = (rules: Rules): [number[], string[]] => {
      const r = fresh(false, 100);
      write(r, 'x', 9);
      hydrate(r, state, world(), rules);
      return [r.seen.heard[0].map((e) => e.version), r.seen.faults];
    };
    expect(versions(RULES)).toEqual([
      [1],
      ['own version 1 used a second time'],
    ]);
    // learned as the hydrate opens, the write is numbered above the earlier life, and it
    // shows, here and on a peer that has the earlier life and hears it
    expect(versions(OWN_NUMBER_FIRST)).toEqual([[3], []]);
    const r = fresh(false, 100);
    write(r, 'x', 9);
    hydrate(r, state, world(), OWN_NUMBER_FIRST);
    expect(r.doc['x']).toBe(9);
    expect(registers(peerOf([...life, ...r.seen.heard[0]]))).toEqual(
      registers(r),
    );
  });

  it('a write the clock makes as it observes a tail is stamped before the checkpoint is written', () => {
    const state = snapshot(peerOf([], 'p'));
    const run = (rules: Rules): Replica => {
      // the tail is what this replica told before: x=3, then y=4
      const r = fresh(false, 50);
      write(r, 'x', 3);
      flush(r, world(), rules);
      write(r, 'y', 4);
      flush(r, world(), rules);
      const tail = [...r.seen.heard[0]];
      const w = world();
      let value = 7;
      w.hook = (_, kind) => {
        if (kind === 'observe') write(r, 'x', value++);
      };
      hydrate(r, state, w, rules, tail);
      settle(r, rules);
      owed(r);
      return r;
    };
    const kept = run(RULES);
    expect([kept.doc['x'], kept.seen.faults]).toEqual([7, []]);
    expect(kept.seen.heard[0].map((e) => [e.version, e.ops[0].value])).toEqual([
      [1, 3],
      [2, 4],
      [3, 7],
    ]);
    // the tail's stamps observed inside the step: the clock is asked a second time there,
    // and what it writes then ends the hydrate
    expect(attempt(() => run(TAIL_CLOCK_INSIDE))).toBeInstanceOf(Wrote);
    // with the step going on after such a write, the checkpoint writes over it unsent
    expect(
      run(
        without('TAIL_CLOCK_INSIDE_WRITE_ALLOWED', {
          tailClockInside: true,
          stepWriteAllowed: true,
        }),
      ).seen.faults,
    ).toContain('written over before it was stamped: x=8');
  });

  it('a checkpoint asked for by a fold inside a hydrate is refused', () => {
    const [a1, a2, , b1] = FOUR;
    const state = snapshot(peerOf([a1, a2], 'p'));
    const run = (rules: Rules): [Replica, unknown] => {
      const r = prepared([a1, b1], SETTINGS[0]);
      const w = world();
      w.hook = (_, kind) => {
        if (kind === 'fold' && !r.seen.snapshots.length)
          r.seen.snapshots.push(snapshot(r, rules));
      };
      return [r, attempt(() => hydrate(r, state, w, rules))];
    };
    const [refusing, error] = run(RULES);
    expect(error).toBeInstanceOf(Refused);
    expect(refusing.seen.snapshots).toEqual([]);
    expect(print(refusing)).toBe(print(prepared([a1, b1], SETTINGS[0])));
    // answered, it holds b's number and none of b's writes: whoever loads it refuses b1 for good
    const [answering] = run(SNAPSHOT_INSIDE);
    const z = fresh(false, 0, 'z');
    hydrate(z, answering.seen.snapshots[0], world(), RULES);
    expect([covers(z, b1), holds(z, b1)]).toEqual([true, false]);
  });

  it('a tick that ran inside a step is run again for a write made there', () => {
    const [a1, , , b1] = FOUR;
    const told = (rules: Rules): number[] => {
      const r = prepared([a1], { pending: null, deferred: true, clock: 0 });
      const w = world();
      w.hook = (_, kind) => {
        if (kind !== 'notify') return;
        write(r, 'y', 701);
        tick(r, w, rules);
      };
      receive(r, b1, w, rules);
      tick(r, world(), rules);
      return r.seen.heard[0].map((e) => e.ops[0].value);
    };
    expect(told(RULES)).toEqual([701]);
    expect(told(WAKES_FOR_QUEUED)).toEqual([]);
  });

  // ── asked code that writes the document, and a second delivery ─────────────

  /**
   * One piece of asked code writes 77 the first time it is asked; one call raises, or none; the
   * same call is made again until it is taken. What the replica and a peer end with.
   */
  const ASKED_IN_CALL: readonly Kind[] = [
    'observe',
    'fold',
    'equal',
    'notify',
    'behind-base',
  ];
  type Again = {
    readonly raisedAt: Kind | undefined;
    /** The first call ended with the error for a write made inside the step. */
    readonly refusedWrite: boolean;
    readonly raised: boolean;
    readonly wrote: boolean;
    readonly doc: string;
    readonly peer: string;
    readonly sent: number;
    readonly whole: boolean;
    readonly faults: readonly string[];
    readonly untouched: boolean;
    readonly happened: boolean;
    readonly calls: number;
  };
  const again = (
    rules: Rules,
    op: 'receive' | 'hydrate',
    env: Env,
    deferred: boolean,
    writer: Kind,
    path: string,
    raiseAt: number,
  ): Again => {
    const state = snapshot(peerOf([env], 'p'));
    const r = fresh(deferred, 0);
    let wrote = false;
    const hook = (_: number, kind: Kind): void => {
      if (kind !== writer || wrote) return;
      wrote = true;
      write(r, path, 77);
    };
    const go = (w: World): void =>
      op === 'receive'
        ? receive(r, env, w, rules)
        : hydrate(r, state, w, rules);
    const w = world(raiseAt < 0 ? [] : [raiseAt]);
    w.hook = hook;
    const error = attempt(() => go(w));
    // after the raise, before anything else: the envelope is held and covered, or neither
    const untouched =
      covers(r, env) ===
      [...r.cells.values()].some((c) => c.sibs.has(env.origin));
    const happened = covers(r, env);
    // made again: the writer may write only now, which ends that call too
    for (let tries = 0; error !== undefined && tries < 2; tries++) {
      const next = world();
      next.hook = hook;
      if (attempt(() => go(next)) === undefined) break;
    }
    const last = world();
    last.hook = hook;
    if (r.deferred) tick(r, last, rules);
    else flush(r, last, rules);
    settle(r, rules);
    const q = fresh(false, 0, 'q');
    receive(q, env, world(), rules);
    for (const e of r.seen.heard[0]) receive(q, e, world(), rules);
    return {
      raisedAt: w.firstKind,
      refusedWrite: error instanceof Wrote,
      raised: error !== undefined,
      wrote,
      doc: JSON.stringify(entries(r.doc)),
      peer: JSON.stringify(entries(q.doc)),
      sent: r.seen.heard[0].length,
      whole: unsound(r).length === 0 && holds(r, env),
      faults: r.seen.faults,
      untouched,
      happened,
      calls: w.calls,
    };
  };

  it('a write asked code makes inside a step ends the call with an error of its own, and goes out as an own write', () => {
    const [x1] = envelopes([{ origin: 'a', paths: ['x'], cite: false }], false);
    const X77 = JSON.stringify([
      ['x', 77],
      ['y', 0],
    ]);
    const Y77 = JSON.stringify([
      ['x', 10],
      ['y', 77],
    ]);
    const X10 = JSON.stringify([
      ['x', 10],
      ['y', 0],
    ]);
    for (const op of ['receive', 'hydrate'] as const)
      for (const [path, end] of [
        ['x', X77],
        ['y', Y77],
      ] as const) {
        // the fold writes and nothing else goes wrong; and the fold writes and raises
        for (const raiseAt of [-1, 1]) {
          const t = again(RULES, op, x1, false, 'fold', path, raiseAt);
          expect([
            op,
            path,
            t.refusedWrite || t.raisedAt === 'fold',
            t.happened,
            t.untouched,
            t.doc,
            t.peer,
            t.sent,
            t.whole,
            t.faults,
          ]).toEqual([op, path, true, false, true, end, end, 1, true, []]);
        }
      }
    // a clock that writes as it observes is asked before the step: its write is an own write
    // and the envelope is taken
    for (const op of ['receive', 'hydrate'] as const) {
      const before = again(RULES, op, x1, false, 'observe', 'y', -1);
      expect([op, before.raised, before.whole, before.doc]).toEqual([
        op,
        false,
        true,
        Y77,
      ]);
    }
    // with the step going on: whether the write exists hangs on a raise that comes later
    const on = (op: 'receive' | 'hydrate', raiseAt: number): unknown[] => {
      const t = again(STEP_WRITE_ALLOWED, op, x1, false, 'fold', 'x', raiseAt);
      return [t.refusedWrite, t.doc, t.sent];
    };
    for (const op of ['receive', 'hydrate'] as const) {
      expect([op, ...on(op, -1)]).toEqual([op, false, X10, 0]);
      // the comparator raises, once: call 2
      expect([op, ...on(op, 2)]).toEqual([op, false, X77, 1]);
    }
  });

  it('a fold that writes every time it is asked keeps its envelope out, and each write goes out', () => {
    const [a1] = FOUR;
    const state = snapshot(peerOf([a1], 'p'));
    for (const op of ['receive', 'hydrate'] as const) {
      const r = fresh(false, 0);
      let n = 0;
      let writes = true;
      const hook = (_: number, kind: Kind): void => {
        if (writes && kind === 'fold') write(r, 'y', ++n);
      };
      const deliver = (): unknown => {
        const w = world();
        w.hook = hook;
        const error = attempt(() =>
          op === 'receive'
            ? receive(r, a1, w, RULES)
            : hydrate(r, state, w, RULES),
        );
        const f = world();
        f.hook = hook;
        flush(r, f, RULES);
        return error;
      };
      for (let i = 0; i < 3; i++) {
        expect(deliver()).toBeInstanceOf(Wrote);
        expect([op, holds(r, a1), covers(r, a1), unsound(r)]).toEqual([
          op,
          false,
          false,
          [],
        ]);
      }
      expect(r.seen.heard[0].length).toBe(3);
      writes = false;
      expect(deliver()).toBeUndefined();
      expect([op, holds(r, a1), atEnd(r, RULES)]).toEqual([op, true, []]);
    }
  });

  it('delivered again after one raise in the call: nothing is torn, and which writers leave another document than a run with no raise', () => {
    const one = envelopes(
      [{ origin: 'a', paths: ['x'], cite: false }],
      false,
    )[0];
    const two = envelopes(
      [{ origin: 'a', paths: ['x', 'y'], cite: false }],
      false,
    )[0];
    const sweepAgain = (rules: Rules) => {
      const differs = new Set<string>();
      const apart = new Set<string>();
      let runs = 0;
      let torn = 0;
      for (const env of [one, two])
        for (const op of ['receive', 'hydrate'] as const)
          for (const deferred of [false, true])
            for (const writer of ASKED_IN_CALL)
              for (const path of ['x', 'y']) {
                const plain = again(rules, op, env, deferred, writer, path, -1);
                if (!plain.wrote) continue;
                for (let j = 0; j < plain.calls + 3; j++) {
                  const t = again(rules, op, env, deferred, writer, path, j);
                  if (!t.raised || !ASKED_IN_CALL.includes(t.raisedAt as Kind))
                    continue;
                  runs++;
                  // the model's record: every write stamped, citing what its writer saw. The
                  // third answer's write is the one it knows as written over unsent
                  if (
                    !t.whole ||
                    !t.untouched ||
                    (t.faults.length > 0 && writer !== t.raisedAt)
                  )
                    torn++;
                  const key = `${writer} wrote, ${t.raisedAt} raised`;
                  if (t.doc !== t.peer) apart.add(`${op}: ${key}`);
                  if (t.doc !== plain.doc || t.peer !== plain.peer)
                    differs.add(key);
                }
              }
      return {
        runs,
        torn,
        differs: [...differs].sort(),
        apart: [...apart].sort(),
      };
    };
    const rules = sweepAgain(RULES);
    expect(rules.runs).toBeGreaterThan(350);
    expect(rules.torn).toBe(0);
    // rule 1's third answer: code the document's set calls wrote another path and raised. The
    // replica shows that write and does not send it, so a peer does not have it
    expect(rules.apart).toEqual([
      'receive: equal wrote, equal raised',
      'receive: notify wrote, notify raised',
    ]);
    // writes made outside the step. The clock: stamped before it has seen the envelope's
    // stamp, and after it in the run with no raise. The comparator and the watcher: the third
    // answer, where a set that goes through writes over
    expect(rules.differs).toEqual([
      'equal wrote, equal raised',
      'notify wrote, notify raised',
      'observe wrote, observe raised',
    ]);
    const on = sweepAgain(STEP_WRITE_ALLOWED);
    expect(on.torn).toBe(0);
    expect(on.differs).toEqual([
      'equal wrote, equal raised',
      'fold wrote, equal raised',
      'fold wrote, fold raised',
      'notify wrote, notify raised',
      'observe wrote, observe raised',
    ]);
  });

  it('the take-up after the clock has a hundred of its own', () => {
    const [a1] = FOUR;
    const state = snapshot(peerOf([a1], 'p'));
    // the floor writes `first` times before the clock is asked; the clock then writes, and the
    // floor writes `second` times more
    const run = (
      rules: Rules,
      op: 'receive' | 'hydrate',
      first: number,
      second: number,
    ): [unknown, Replica] => {
      const r = fresh(false, 0);
      if (first >= 0) write(r, 'x', 1);
      let before = 0;
      let after = -1;
      const w = world();
      w.hook = (_, kind) => {
        if (kind === 'observe' && second >= 0) {
          after = 0;
          write(r, 'y', 1000);
        }
        if (kind !== 'floor') return;
        if (after < 0 && before < first) write(r, 'y', ++before);
        else if (after >= 0 && after < second) write(r, 'y', 1000 + ++after);
      };
      const error = attempt(() =>
        op === 'receive'
          ? receive(r, a1, w, rules)
          : hydrate(r, state, w, rules),
      );
      return [error, r];
    };
    for (const op of ['receive', 'hydrate'] as const) {
      // a hundred take-ups after the clock, none before it
      const [clean, under] = run(RULES, op, -1, 99);
      expect([op, clean, holds(under, a1), under.seen.own.length]).toEqual([
        op,
        undefined,
        true,
        100,
      ]);
      const [error, over] = run(RULES, op, -1, 100);
      expect(error).toBeInstanceOf(Unending);
      expect([
        op,
        holds(over, a1),
        covers(over, a1),
        over.seen.own.length,
      ]).toEqual([op, false, false, 100]);
      // a hundred before it and a hundred after it, in one call
      const [both, full] = run(RULES, op, 99, 99);
      expect([op, both, holds(full, a1), full.seen.own.length]).toEqual([
        op,
        undefined,
        true,
        200,
      ]);
      expect(run(RULES, op, 100, 99)[0]).toBeInstanceOf(Unending);
      expect(run(RULES, op, 99, 100)[0]).toBeInstanceOf(Unending);
      // with no bound on the second, the first still has its own
      const [none, unbounded] = run(SECOND_UNBOUNDED, op, -1, 3_000);
      expect([op, none, unbounded.seen.own.length]).toEqual([
        op,
        undefined,
        3_001,
      ]);
      expect(run(SECOND_UNBOUNDED, op, 100, 0)[0]).toBeInstanceOf(Unending);
    }
  });

  it('a replica nobody listens to still empties its queue', () => {
    const [a1] = FOUR;
    for (const deferred of [false, true]) {
      const r = fresh(deferred, 0, 'me', 0);
      write(r, 'y', 1);
      receive(r, a1, world(), RULES);
      settle(r, RULES);
      expect([
        deferred,
        r.queue.length,
        pendingPaths(r),
        atEnd(r, RULES),
      ]).toEqual([deferred, 0, [], []]);
    }
  });
});
