import { describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 600_000 });

// ─────────────────────────────────────────────────────────────────────────────
// The own write, taken up whole or not at all: a pure model. Nothing here imports the store.
//
// A replica keeps registers (per path: one write per origin, and how far each origin is cited),
// a number per origin (the highest version taken), the document it shows, the baseline its own
// writes are diffed from, a list of its recent own writes and a queue of own writes that wait to
// be told. An own write is a change the app makes to the document. The replica takes it up: it
// diffs the document against the baseline, stamps the ops, asks the clock, folds the envelope
// into its registers, raises its own number, moves the baseline, queues the envelope and tells
// its subscribers. Code the replica does not own runs at most of those points and may raise:
//   asked   the function the diff calls for an added record, the emission floor, the clock, a
//           fold, the document's comparator, and whoever watches the document or the public
//           `behind` and so runs while the replica sets a signal
//   told    a subscriber, when it is told of an own write
//
// The rules (`RULES` below):
//   1  one take-up, in this order, and nothing is written before the registers: diff, stamp,
//      clock, fold (on an undo list), number and recent list, baseline, queue, telling. A raise
//      up to the fold undoes the fold, and the write is pending as before. From the number on
//      the write is taken up: the baseline moves and the envelope is queued even when one of
//      the two raised, and the first raise is thrown after both. A call whose take-up raised
//      tells nobody after it. A write the replica sets itself (an emission of ops, any write
//      under a frontier) folds and sets the document as one step.
//      The numbers run out. The next version, and the epoch of a bump, has to be a safe integer
//      and strictly larger than the number it follows. When it is not, the take-up, the emission
//      or the seed raises before anything is written, and the write is pending as before. A
//      write with no bump goes out at the epoch it cites, or at its floor, whatever that is.
//      A set the replica makes is read back. One the document did not install, because its
//      comparator calls the new value equal to the old one, is a refused set, as if the
//      comparator had raised. For a write the replica sets itself the step did not happen: the
//      fold is undone and the call raises. So too in a receive, which did not happen, and in a
//      restored tail, which was not taken (rule 8). A set back that was not installed is one
//      that did not hold (rule 6). A comparator may write the document and then refuse the set:
//      the store asks it once more, about what is shown, and takes the set as refused too.
//   2  a take-up that raised is tried again by the next flush, and not before: the replica does
//      not wake its own tick for it while the document is the one the take-up read. Without a
//      driver it wakes its tick for a write that is queued, or pending in another document. While
//      a write that waited as a scope stopped has no number (rule 10) it wakes none for what is
//      pending: that comes after it, and its take-up would raise first. The writes that left it there
//      have woken one tick.
//   3  while an own write cannot be taken up, nothing else is: a receive, an emission, a seed
//      and a scope each take the pending write up first, and raise what that raised.
//   4  every subscriber hears a write once. One that raises was told; the others still hear the
//      write, and the first raise is thrown after the last of them. Writes queued behind it stay
//      queued, also for a call a subscriber makes, so each raise is heard by a call of its
//      own. A raise of a subscriber that was told by a call another subscriber made is thrown
//      by the call that began the telling, not into the subscriber that made the call; only a
//      scope that a subscriber opens is ended by it (rule 5).
//   5  nobody is told under a scope's conditions, and they take no write that is not the
//      scope's. A settling: what is pending is taken up under the conditions in force; then
//      every condition is set aside, everything queued is told, and what the subscribers wrote
//      meanwhile is taken up as plain writes and told too, until nothing is pending; then the
//      conditions come back.
//      A scope opens with a settling before its conditions begin, and a raise in the opening ends
//      the call: the body does not run. If anything is still queued and untold when the opening
//      has done what it can, the call ends there with the raise kept for the write that waits,
//      and the body does not run: also when a subscriber opened the scope.
//      Inside the body every call that tells settles: a flush, the end of an emission, of a seed
//      and of a scope opened inside, and, with a driver, the end of a receive (without one a
//      receive tells nobody, in a body as elsewhere). In a scope a subscriber opened, when the
//      write it is told of has met a raise, a settling tells nobody: rule 4 keeps the writes
//      queued behind that one. A hydrate opens as a receive does and tells with or without a
//      driver; it is not modeled.
//      A scope closes with a take-up under its conditions and tells once they have ended; a call
//      that raised tells nobody.
//      The stop. After a raise in the telling of a settling the settling goes on: it takes up
//      what is pending as plain writes and tells nobody. If something still waits when the
//      conditions would come back (a take-up raised, or the hundredth take-up of one settling was
//      reached), the scope is stopped at the document as it is then. A scope is stopped too when
//      asked code writes in a take-up that its body runs, and when a set back did not hold (rule
//      6): one made in it, one the scope opened inside it closed with, or one made in a scope
//      that a subscriber opened as this one was telling, also when the subscriber caught the
//      raise. That last stop comes as the conditions come back. A stopped scope takes nothing
//      more up and refuses every call made in it that writes: a flush, an emission, a receive, a
//      hydrate, a seed, a restore, a settle, an adopt, a scope. The refusal is the raise that
//      stopped it: that of the take-up that could not be done or, after a set back that did not
//      hold, the raise of the call it was made in. A call that only reads is not refused
//      (captureFrontier, snapshot, watermark, behind, liveAt), nor is a destroy. In a stopped
//      scope captureFrontier and snapshot read without taking anything up first, and raise
//      nothing; elsewhere they take the pending write up first, and raise what that raised.
//      Hydrate, settle, adopt and the reads follow the same line and are not modeled, but for a
//      capture that only reads.
//      At its end the scope goes back to the document as it was when it stopped, and its call
//      raises what was raised first in the call that stopped it, also when the body caught that
//      and then threw an error of its own; on a replica that has ended meanwhile it writes no
//      document and raises all the same. A scope around it is stopped in turn, by the same
//      raise. When the document cannot be read as a scope stops, it is stopped at the document the
//      last scope that stopped went back to, if that was in the same call and no write was taken up
//      since; also when a subscriber opened that one. That set back too may not hold (rule 6). What
//      that document has over its baseline is no write of the body: it waited as the scope stopped,
//      still waits, and goes out plain.
//      A restore is refused whenever a scope is open, stopped or not (rule 8).
//      An emission and a seed tell last: they open by taking the pending write up until nothing
//      is pending, nobody is told inside them, and when the outermost has done its work
//      everything queued is told. So an emission cites what the replica held as its call began.
//      Before a scope stamps, every own write from before it has been told: a caller that keeps
//      the floors hears a write as it is told.
//   6  a scope (a bump, a frontier) is whole or not at all, in the document too. It ends with a
//      take-up of what its body wrote, under its conditions. When that take-up raises before
//      the write is taken up, the document is set back to the baseline and the call raises.
//      Asked code may not write the document during a take-up under a scope's conditions: that
//      take-up raises, at once the document is set back to the baseline, and what the asked code
//      wrote goes with it. When the take-up is one that a call in the body runs (a flush, an
//      emission, the opening of a call), the scope is stopped there. A watcher is called once the
//      write is taken up: that write stays taken up and goes out, the call raises, and only what
//      the watcher wrote goes back; the scope is not stopped. A comparator's write is not seen:
//      the set it runs in writes over it.
//      Nor may it write during a receive or a seed made in the body. The call raises, and the
//      document is set back to the baseline: only what the asked code wrote goes, since the
//      opening of the call took up what the body wrote. The scope is not stopped. A write by the
//      clock or a fold is seen before the registers have the envelope: the receive or the seed did
//      not happen. A write by a watcher is seen after it: the call stands, and its raise is late.
//      Outside a scope, and while the conditions are set aside, such a write is a pending write.
//      A set back held when the document shows what it was set to. It may show something else: its
//      comparator called the two equal or raised, or asked code wrote on top. Then the baseline
//      moves to the document as it is shown: the body's write, the asked code's and an old value put
//      back are all shown, and none of them is sent. Only what waited as a scope stopped still waits
//      after the set back at its end. It is an own write with no number yet, remembered as it was at
//      the stop and not looked for in the document, so it makes no difference what the body wrote
//      over it (rule 10). The document
//      is asked again after that, as a watcher may write when the baseline moves, and the baseline
//      moves again, five times at most. And the scope is
//      stopped, whether or not anything waits (rule 5): a unit written again in it would carry what
//      was left shown, under conditions it was not written under. When it was the take-up a scope
//      closes with, the scope around it is stopped. A telling remembers it only where a scope is
//      around. What is left shown is tried again: rule 10.
//      Asked code may raise in a scope and the document not be readable right after. Whether it
//      wrote stays open, and the first read that works tells: a write stops the scope there, none
//      lets it go on. When the read the scope closes with raises too, all of it goes back.
//   7  a seed is whole or not at all: the registers are reset, the floors cleared and the seed
//      folded as one change. A seed that finds no next version (rule 1) resets nothing. What waited
//      as a scope stopped it does not send: what is shown becomes the document, and sent before the
//      seed that write could differ from it. A seed that raised before its number leaves it waiting,
//      but not where it took up a newer write first: that one wins.
//   8  a restored tail is one step: the clock observes it, the floors and every envelope go
//      into the registers, the document is set once with what is pending kept on top, then the
//      numbers. A write that was pending is taken up after it, above the tail. A tail may have no
//      envelope: its high water, its floors and its clock count all the same.
//      A restore whose step failed took nothing, and it ends the replica, as a destroy does: it
//      mints nothing afterwards, tells what is queued and throws the raise that failed it; a
//      later raise in what it began to tell is thrown by nobody.
//      A restore that is refused before its step began does nothing, raises, and leaves the
//      replica alive: when a scope is open, and when the versions of the tail leave no safe
//      integer for one more write.
//      A restore is refused whenever a scope is open, from the start of its body to the end of
//      the take-up it closes with: also when a subscriber makes it as it is told in the body,
//      with the scope's conditions set aside. It raises and does nothing. The scope is not
//      stopped by it: the body may catch the raise and go on, and uncaught it ends the scope as
//      any raise of the body does. Made by a subscriber it is that subscriber's raise (rule 4).
//   9  destroy ends the replica for every call but its own telling, tells what is queued, also
//      when a subscriber raised, and then throws the first raise of what it began. A telling that
//      was under way when a subscriber destroyed the replica keeps its owner: the call that began
//      it throws what was raised first in it (rule 4). Only a later raise in what the destroy
//      itself began is thrown by nobody. A call a subscriber makes as it is told then
//      takes nothing up and tells nobody; the body of a scope it opens still runs, and what that
//      writes is in no register. It sets no document, and a scope that is open closes with nothing.
//  10  the replica keeps the document it owes: `settled`, with every write taken up and without what
//      a set back left shown. It is the baseline whenever nothing is left, and what comes in goes
//      onto both.
//      What waited as a scope stopped, and whose set back did not hold, is an own write with no number
//      yet. The first take-up stamps it as a plain write, before the later writes of the app and
//      before anything that comes in, also while the document keeps what is left. A raise in that ends
//      the call, and it waits on. So nothing moves it: what comes in after it is decided by the
//      registers. A restore, which takes nothing up first, leaves it as it is, and it goes out above
//      the tail. A seed drops it (rule 7).
//      What is pending meanwhile is what differs from the owed document too: a write that one has
//      already is none, and only the baseline moves.
//      While something is left, every call and tick begins with one more try, and the outermost call
//      that left it ends with one: the document is set to `settled`, with what still waits on top, and
//      the app's writes since on top of that. So the end is the one there would have been had the first
//      set back held. The app is told by what tells it that something is left. A try held when no place
//      that was to go still shows what it showed; what a watcher wrote elsewhere meanwhile is a write
//      of its own. What raises in a try is thrown by nobody, and none is made while a scope is open.
//      When a tick's own try left the document as it is then, the next tick may be of its making: that
//      one makes no try, and the one after it does.
//      When the document cannot be read after a set, a set back or a step, the change did not
//      happen, and the replica keeps the documents it may show. The first read that works tells:
//      what is in none of them is a write that waits. When it could not be read before the set
//      back either, it may show what no read has seen: then all that is shown is left. So what the
//      app wrote in between may be taken back unsent, and so may what a subscriber wrote in a scope
//      when nothing could be read as that scope stopped. That is the price for never sending what a
//      scope left. The app is told while something is left or not known, and one that writes nothing
//      meanwhile loses nothing.
//      An override, a commit and an emission made over what is still left raise, and nothing is
//      written. A receive, a flush, a tick and a capture go on. A seed takes the document as it is,
//      and nothing is left after it.
//
// Checked, by a record the model keeps beside the replica (`Seen`), written where a thing
// happens. `atRest` runs after every call the harness makes at the top; `atEnd` runs once
// nothing raises any more, after the ticks a replica without a driver woke for itself and one
// flush:
//   W1  a write is in a register, still pending, or taken back by its scope (with what asked code
//       wrote under the scope's conditions): never shown, in no register and not pending, but for
//       what a set back that did not hold left shown (rules 6 and 10). What waited as a scope
//       stopped is no write of its body. It is remembered until it is sent, once, plain, and before
//       any newer own write (but one elsewhere that a seed took up before it raised), or until the
//       app wrote over it, as over any pending write, or a seed dropped it. A call that returned
//       did its work; an emission that raised before its number is not shown. The recent list is
//       the own envelopes since the last seed
//   W2  the own number counts the own envelopes that are held, and each has a version of its own,
//       a safe integer above the one before; no register holds half of one;
//       a floor is what the held envelopes give it, no more and no less, and an own write is
//       never below an earlier own write of its path, and stamped above every write it cites;
//       a peer's number is the last envelope of that peer the registers took
//   W3  every subscriber hears every own write, once, in the order of the versions; a
//       subscriber that flushes is not handed the raise of another (one that opens a scope may
//       be); a call whose take-up raised tells nobody after it; with a driver a call that
//       returned has told what it queued, and in a scope's body also without one, except a
//       receive: without a driver it tells nobody; and except a call a subscriber makes when
//       the write it is told of has met a raise: it returns with the writes queued behind that
//       one untold (rule 4)
//   W4  a write made in a scope goes out with its bump (at an epoch that is a safe integer above
//       its floor and above every epoch it cites) and cites only what its frontier saw (of its own
//       origin: that, and what was written since the scope began); a write made outside one, by a
//       subscriber or by asked code, carries no bump and cites only what its register held; a write
//       asked code made in a take-up under a scope's conditions, and one that a set back left
//       shown, goes out in no envelope but a seed; an emission cites what was held as its call
//       began; no write goes out in two envelopes, and none carries, inside one unit, a write made
//       under other conditions that was never sent; nobody is told with a scope's conditions in
//       force; a subscriber's raise does not keep an emission or a seed from its own write (a
//       stopped scope refuses them with the raise of a take-up, which is none of a subscriber's)
//   W5  no envelope of a peer is written while an own write is pending, no own write is taken
//       up over an older one that still waits, and no seed is made with one in it
//   W6  a call throws the first raise in it that its body did not catch. A subscriber's raise
//       about a write it is told is kept for a call of its own: the first about each write is
//       thrown by the call that began its telling (rule 4), also when the replica was ended
//       meanwhile, unless that call is the one that ended it (a destroy, a restore that took
//       nothing). A second raise by asked code in the same call is
//       thrown by nobody. A call refused in a stopped scope throws the raise that stopped it
//   W7  nothing a call sets while it runs is left set
//   W8  after a flush with no raise the document shows what each register folds to, and what
//       the envelopes that were held fold to in a fresh replica, also where a set back did not hold.
//       And the end after a set back that holds late is the end after one that held at once: the
//       document, and what each register holds, whatever came in between
//   W9  the ticks a replica woke for itself take up and tell what waits, except a write whose
//       take-up raised on the document as it is; after one flush with no raise, during which
//       nothing is written, nothing is pending or queued
//   W10 when a scope's call has ended, every write made in it is in a register, taken back, or left
//       shown by a set back that did not hold; after that set back nothing goes out under the
//       conditions of the scope it was made in, of the one around it, or of one that was telling as
//       it was made. Except on a replica that has ended (a destroy, or a restore that took
//       nothing): there it is shown and never sent, and the replica sets the document no more. A
//       scope whose call returned sent every write its body made (a scope opened inside it that
//       raised has its own call)
//   W11 the document that is owed is what each register folds to, after every call; no write the
//       app made outside a call is taken away, but for one made while it was not known what the
//       document shows
// Each check has a rule set that makes it speak, asserted below.
//
// One of the rules is a choice whose other option is here as a rule set:
//   TELL_AGAIN   a write stays queued for the subscriber that raised, which is told again; each
//                subscriber has its own place in the queue
// The other option of rule 6 (the replica holds the scope's write, with its conditions, and
// takes it up first the next time) needs a second copy of state kept in step with the
// document, and is not in this file.
//
// NON-COVERAGE (what this model abstracts away):
// - the tree: paths are flat, so no ancestor, graft, placement or clear, and a delete only as a write
//   of a peer. One path holds a unit, as an array is one: a write there is made on top of what is
//   shown, and carries it. What a peer writes above or below a write that waits is in the
//   transcription of the scopes
// - folds other than "highest epoch, then highest stamp, then origin"; a custom fold whose
//   answer differs from the raw value of a plain own write
// - receive beyond its opening and one step: the sibling model of receive and hydrate holds
//   what a raise inside it leaves; here a raise from the comparator means "did not happen" and
//   one from a watcher means "happened". `hydrate` opens as `receive` does and is not here.
//   `onGap` and `onReject` are not called; so also not a scope opened from `onGap`, which cannot
//   tell what is queued
// - asked code that calls the replica (refused there), or that writes the document inside a
//   step, beyond the one error; a comparator that writes the document as the replica sets it:
//   that write is written over with no error, also in a scope's take-up
// - most ways for a set back not to hold: here a comparator raises or calls the two equal, a watcher
//   writes on top of it, one writes as the baseline moves, or the document cannot be read. Code that
//   writes as two documents are compared, a getter in what asked code left shown, an equal copy, a
//   third object in a step and a try of rule 10 whose set drops a write below a value that is gone
//   are in the transcription of the scopes, on the real store
// - what the store does not hold there. A watcher that writes each of the five times the baseline
//   moves: the last of it is pending, and goes out plain (one script here writes four times, and
//   nothing of that is sent). And what a watcher writes in a set back or a try while the document
//   cannot be read: nobody saw it, and it goes out plain
// - asked code that writes, outside a scope, the very path an emission is writing while it is
//   stamped: here that write stays on top and goes out after; the store sets the emission after
//   it, so it is written over and not sent, with no error
// - a peer's envelope that cites, or that carries two ops; whether a receive takes a version or an
//   epoch that is no safe integer: here it does
// - what follows an epoch of a peer that is no safe integer: the store's receive takes it too, and
//   only a bump on top of it raises
// - a handed object with accessors: every value handed here is plain. The store reads the head of an
//   envelope and the option of `emitOps` once; it reads more than once, and not always guarded, an
//   op's own path, cites and epoch, a checkpoint's registers, the frontier of a `commitScope`, the
//   vector and the paths of a `settle`, and its own options (`writer`, `policyVersion`, at each mint)
// - what a commit cites after a `hydrate` made in its body: what its frontier saw is counted by
//   arrival, and a reload changes arrival
// - the clock's own numbers: a stamp that runs out
// - a comparator that writes the document and calls the set equal: in a set back that is one that
//   did not hold; any other set of that kind is in the transcription. Covered nowhere: a comparator
//   that answers otherwise when it is asked again. Where the comparator cannot be reached, or
//   answers no plain `true`, the set counts as taken and what is shown as written over it
// - a document that is not a plain signal; code the document's own set calls that sets the
//   document again
// - pending by identity: the store calls a new object with equal values pending and moves the
//   baseline for it; here what is pending is a difference in values
// - `captureFrontier` and `snapshot`: each is a flush and a read; a capture in the scripts does
//   not flush
// - a replica without a driver whose older writes wait for the tick when a call that writes
//   ends: the store leaves that call's writes to the tick as well; here they are all told
// - a subscriber added or removed while writes are told; more than two subscribers
// - a write pending when the replica is destroyed: not taken up
// - a fork: that it still holds its edits when its commit was not taken has a model of its
//   own
// - how often the clock is asked for what a restored tail brings: once here; a tail of another
//   origin; a restore after an own write of this life was stamped
// - the caller's emission floor beyond one shape: with `held` the floors are a journal that
//   hears of an own write as the first subscriber is told, and is never cleared; what the
//   journal stores across lives, and a caller's floor that answers anything else, are not here;
//   nor a journal that records a group: it learns the group's writes when the group ends
// - a subscriber that writes and flushes each time it is told: every flush is a call of its own
//   with a bound of its own, so it never meets the bound
// - an open transaction: an own write is taken up inside one as outside one
// - what a set back left shown, inside a unit that is written again: the next write carries it
// - what a caller asks inside a scope (is everything acknowledged, may it close): tested on
//   the real store
// - the recent list's cap, the applied vector, the dev lints (asked code inside the undo)
// - what the queue carries beside the envelope, and what an op says it replaced
// - a peer that hears a seed made over what a set back left shown, and an own write from before it at
//   that place: a seed cites nothing, so the peer may keep the older write
// - a second replica on the same document: to it what is left shown is a write of the app
// - values: every write here has a value of its own
// - more than two raises in one run of the sweeps, three in the random runs; more than two kinds
//   of foreign code in one run; one remote origin in the scripts and one more in a hook; four
//   paths; scopes nested two deep
// - what a caller does with a raise
// ─────────────────────────────────────────────────────────────────────────────

type Dot = { readonly o: string; readonly s: number };
type Op = {
  readonly path: string;
  readonly value: number;
  readonly cites: readonly Dot[];
  readonly epoch: number;
};
type Env = {
  readonly id: string;
  readonly origin: string;
  readonly version: number;
  readonly stamp: number;
  readonly ops: readonly Op[];
  readonly seed?: boolean;
};
type Sib = {
  readonly s: number;
  readonly value: number;
  readonly epoch: number;
};
type Cell = {
  sibs: Map<string, Sib>;
  water: Map<string, number>;
  shown: number | undefined;
};
type Doc = Readonly<Record<string, number | undefined>>;

/**
 * What a write is made under: a bump, the frontier its writer saw (an arrival count) and, with
 * a frontier, the arrival count as its scope began: own writes after that are seen too.
 */
type Cond = {
  readonly bump: boolean;
  readonly frontier?: number;
  readonly since?: number;
};
const PLAIN: Cond = { bump: false };

type Kind =
  // told
  | 'send'
  // asked
  | 'added'
  | 'floor'
  | 'next'
  | 'own-fold'
  | 'observe'
  | 'fold'
  | 'equal'
  | 'notify'
  | 'behind-own'
  | 'behind-base'
  | 'behind-queued'
  | 'behind-told'
  // the document itself, read
  | 'read';

type Thrown = { readonly error: unknown };

class Raised extends Error {
  constructor(
    readonly kind: Kind,
    readonly at: number,
  ) {
    super(`${kind}@${at}`);
  }
}
/**
 * The replica's own errors: a call from asked code, a write inside a step, no end of writes, no
 * number left, a set the document did not install.
 */
class Refused extends Error {}
class Wrote extends Error {}
class Unending extends Error {}
class Spent extends Error {}
class Unset extends Error {}
class StillShown extends Error {}

const expected = (e: unknown): boolean =>
  e instanceof Raised ||
  e instanceof Refused ||
  e instanceof Wrote ||
  e instanceof Unending ||
  e instanceof Spent ||
  e instanceof Unset ||
  e instanceof StillShown;

/** One write to the document, by the user or by foreign code: the model's record. */
type Written = {
  readonly path: string;
  readonly value: number;
  readonly by: string;
  /** The conditions its writer was under. */
  readonly cond: Cond;
  /** The scope whose body was running when it was made; 0 outside any, and for a subscriber. */
  readonly scope: number;
  /** How many own envelopes were held as that scope's body began. */
  readonly entry: number;
  /** How many scope bodies had begun when it was made. */
  readonly stretch: number;
  /** Every write of its path that its writer can have seen, as `origin:stamp`. */
  readonly saw: ReadonlySet<string>;
  /** Written over, in the same stretch, before a take-up read it: never owed. */
  over?: boolean;
  /** Written over by asked code, and not by its own writer. */
  overAsked?: boolean;
  /** Taken back by its scope: the replica set the document back over it. */
  back?: boolean;
  /** A set back over it did not hold: it was left shown, and nothing of it is sent. */
  shown?: boolean;
  /** It was no scope's, and was seen to wait as a scope stopped. */
  waited?: boolean;
  /** What no body wrote over it since, or the seed that dropped it: it need not go out. */
  gone?: Written | 'seed';
  /** Made by the app outside every call of the replica. */
  readonly byApp: boolean;
  /** Made while it was not known what the document shows. */
  readonly unsure: boolean;
  stamped?: Env;
  /** Made by asked code while a take-up under a scope's conditions ran: that take-up's to take back. */
  readonly inTake: boolean;
  /** At a path that holds one unit (an array): the write this one was made on top of. */
  readonly on?: Written;
};

type FaultKind =
  | 'lost'
  | 'never-sent'
  | 'unheld'
  | 'number'
  | 'version'
  | 'peer-number'
  | 'half'
  | 'carried'
  | 'floor'
  | 'recent'
  | 'heard'
  | 'told-twice'
  | 'order'
  | 'told-inside'
  | 'told-under'
  | 'told-after-raise'
  | 'told-past-raise'
  | 'untold'
  | 'handed'
  | 'swallowed'
  | 'cancelled'
  | 'undone'
  | 'left'
  | 'bump'
  | 'stamp'
  | 'cites-unseen'
  | 'no-cite'
  | 'nobody-wrote'
  | 'sent-twice'
  | 'jumped'
  | 'seed-pending'
  | 'written-over'
  | 'pending-foreign'
  | 'first-raise'
  | 'left-set'
  | 'woke'
  | 'asleep'
  | 'unwoken'
  | 'doc-register'
  | 'replay'
  | 'waits'
  | 'alive'
  | 'queued-unheld'
  | 'not-back'
  | 'not-whole'
  | 'below-tail'
  | 'told-by-receive'
  | 'set-ended'
  | 'refused-other'
  | 'stays-here'
  | 'went-on'
  | 'settled'
  | 'taken-away'
  | 'forgotten'
  | 'came-back'
  | 'late-end'
  | 'seed-apart'
  | 'body-waits'
  | 'stopped-idle';

/** A scope whose body is running, or a subscriber that is being told (plain, scope 0). */
type Open = {
  readonly cond: Cond;
  readonly id: number;
  readonly entry: number;
};

type Seen = {
  written: Map<number, Written>;
  last: Map<string, Written | 'replica'>;
  /** Per subscriber, every own write it was called with, raise or not. */
  called: Env[][];
  /** Every own envelope that was folded and kept, in that order. */
  own: Env[];
  /** Every envelope the registers took, own and foreign, in that order. */
  taken: Env[];
  /** The highest own version the registers are known to hold. */
  ownHigh: number;
  /** The registers as they were, while a seed that may be undone writes new ones. */
  cellsBefore: Map<string, Cell> | undefined;
  /** What a restored tail brought: its envelopes and its floors. */
  given: Env[];
  givenFloors: Map<string, number>;
  open: Open[];
  /** The calls of the replica that are under way, innermost last. */
  calls: { raisedTake: boolean }[];
  scopes: number;
  stretch: number;
  frontier: number | undefined;
  frontiers: Map<number, Map<string, Set<string>>>;
  forgiven: Set<unknown>;
  /** Raises kept for the call that began a write's telling: not the nested call's to throw. */
  passedUp: Set<unknown>;
  /** Raises made behind the one a call threw: that call heard the first, and nobody owes these. */
  behind: Set<unknown>;
  /** Raises behind the first in a call that ended the replica: no call comes after it. */
  ending: Set<unknown>;
  /** Errors some call of the replica threw to whoever made it. */
  thrown: Set<unknown>;
  /** What each subscriber threw as it was told, in that order, with the write it was told of. */
  toldRaised: { readonly about: string; readonly error: unknown }[];
  values: number;
  faults: { readonly kind: FaultKind; readonly what: string }[];
  /** A write under a frontier whose register showed another write. */
  reconciled: number;
  /** A subscriber that was told of a write after another had raised on it. */
  toldAfterRaise: number;
  /** A scope whose take-up raised and whose document went back. */
  wentBack: number;
  /** A set back that was refused: the baseline moved to what the document shows. */
  refusedBack: number;
  /** One a watcher wrote on top of: the baseline moved to what the document shows, all the same. */
  writtenOver: number;
  /** A document left as it is shown, set right by a later try. */
  setRight: number;
  /** A set back after which the document could not be read. */
  unread: number;
  /** A write of the app taken back with what was left, as no document that was read had it. */
  tookBack: number;
  /** A raise of asked code after which the document could not be read. */
  doubted: number;
  /** The scopes that may send nothing more: a set back made in them, or as they told, was refused. */
  over: Set<Frame>;
  /** The writes that were seen to wait as a scope stopped. */
  waited: Written[];
  /** What waited as a seed began, while that is under way. */
  dropped: Shown | undefined;
  /** A set back of a stopped scope that did not hold and left such a write waiting. */
  stillWaits: number;
  /** The scopes whose conditions are set aside, one list for each telling under way. */
  aside: (readonly Frame[])[];
  /** Asked code wrote the document in a take-up under a scope's conditions. */
  wroteInTake: number;
  /** A raise of a subscriber told by a nested call, kept for the call that began the telling. */
  keptNested: number;
  /** A stamp whose epoch came from the kept floor and from no cited write. */
  floorDecided: number;
  /** A subscriber told inside a scope's body, with the scope's conditions set aside. */
  toldAside: number;
  /** A write a subscriber made while it was told inside a scope, taken up as a plain write. */
  settledPlain: number;
  /** A scope that was stopped. */
  stopped: number;
  /** A call that was refused because its scope was stopped. */
  refused: number;
  /** A scope whose opening raised: its body did not run. */
  notOpened: number;
  /** One of those that ended because a write was still queued and untold. */
  leftUntold: number;
  /** The body of a scope that ran on a replica that had ended. */
  bodiesEnded: number;
  /** The document the replica last woke its tick for, with nothing queued. */
  wokeFor: Doc | undefined;
  /** The document read by the last take-up that raised before its number. */
  raisedEarly: Doc | undefined;
};

/**
 * A scope that was stopped: the document it goes back to, the raise that stopped it, which every
 * call made in it is refused with, and what was raised first in the call that stopped it, which
 * its own call raises.
 */
type Stop = {
  readonly at: Shown;
  readonly error: unknown;
  readonly first: unknown;
};

/** A document, and the baseline it goes with. */
type Shown = { readonly root: Doc; readonly base: Doc };

/** What is left shown once a set back did not hold. */
type Left = {
  /** The document with every write taken up, and without what is left. */
  readonly settled: Doc;
  /** Only while the document could not be read since: what it may show. */
  readonly either?: readonly Shown[];
  /** Nor was it read before the set back: it may show what no read has seen. */
  readonly blind?: boolean;
  /** What waited as a scope stopped, `root` over `base`: an own write with no number yet. */
  readonly waits?: Shown;
  /** What the document showed after a try that a tick made: the next tick may be of its making. */
  readonly afterTick?: Doc;
};

/** A scope whose body runs. */
type Frame = {
  stopped?: Stop;
  /** What the document showed before asked code raised, while no read has worked since. */
  doubt?: Doc;
};

/** A telling that has set the conditions aside: the raise of a set back refused meanwhile. */
type Aside = { refused?: Thrown };

type Replica = {
  readonly me: string;
  readonly deferred: boolean;
  /**
   * The caller keeps the emission floors (a journal): it learns an own write when the first
   * subscriber is told of it, and the replica keeps none of its own.
   */
  readonly held: boolean;
  heldFloors: Map<string, number>;
  cells: Map<string, Cell>;
  /** When each register's write of each origin arrived: a frontier is a count of arrivals. */
  arrived: Map<string, number>;
  arrivals: number;
  floors: Map<string, number>;
  numbers: Map<string, number>;
  doc: Doc;
  /** The document's own equality: a set to a value it calls equal is not installed. */
  same?: (was: Doc, next: Doc) => boolean;
  baseline: Doc;
  left: Left | undefined;
  /** A call left it and has not ended yet. */
  fresh: boolean;
  /** Where the last scope that stopped in this call went back to, and `changes` then. */
  stoppedAt: { readonly at: Shown; readonly changes: number } | undefined;
  /** How many changes the registers have taken. */
  changes: number;
  /** How many calls are under way. */
  depth: number;
  clock: number;
  queue: Env[];
  /** The own writes whose telling has begun and not ended, each with the next subscriber. */
  telling: Map<Env, number>;
  /** What was raised first as a write is told, by whichever call told that subscriber. */
  raisedIn: Map<Env, Thrown>;
  /** TELL_AGAIN only: the subscribers that have not heard a queued write without a raise. */
  owed: Map<Env, Set<number>>;
  tellingAgain: boolean;
  recent: Env[];
  cond: Cond;
  /** The scopes whose bodies run under the conditions in force; none while they are set aside. */
  scopes: Frame[];
  /** The innermost telling that has set the conditions aside. */
  aside: Aside | undefined;
  /** How many scopes are open: also while their conditions are set aside for a telling. */
  opened: number;
  /** How many receives and restores are under way. */
  busy: number;
  /** How many calls that tell last (an emission, a seed; with `last` a scope) are under way. */
  frames: number;
  /** How many calls to asked code are under way. */
  asked: number;
  /** Without a driver: the tick has something to look at. */
  tickDue: boolean;
  /** The document a take-up read and raised on. */
  raisedOn: Doc | undefined;
  dead: boolean;
  /** The app writes only while `settled` is true: none of its writes may be taken away. */
  holds: boolean;
  seen: Seen;
};

/** The code the replica does not own: every call is counted, and the chosen ones raise. */
type World = {
  calls: number;
  throwAt: ReadonlySet<number>;
  /** Kinds that raise every time, with the note they raise for (a subscriber's index). */
  always: (readonly [Kind, string?])[];
  /** The calls to the document's comparator that answer "equal": that set is not installed. */
  sameAt: ReadonlySet<number>;
  /** Every call to the comparator, one for each set the replica makes. */
  sets: number[];
  /** Every raise in the order it was made; `replica` is an error of the replica's own. */
  raises: {
    readonly at: number;
    readonly kind: Kind | 'replica';
    /** For a subscriber: the write it was told of. */
    readonly about: string | undefined;
    readonly error: Error;
  }[];
  reached: Set<Kind>;
  /** How often the document was read, and the reads that raise. */
  reads: number;
  unreadAt: ReadonlySet<number>;
  hook?: (kind: Kind, note?: string, about?: string) => void;
};

const world = (throwAt: readonly number[] = []): World => ({
  calls: 0,
  throwAt: new Set(throwAt),
  always: [],
  sameAt: new Set(),
  sets: [],
  raises: [],
  reached: new Set(),
  reads: 0,
  unreadAt: new Set(),
});

const call = (w: World, kind: Kind, note?: string, about?: string): void => {
  const at = w.calls++;
  w.reached.add(kind);
  w.hook?.(kind, note, about);
  const chosen =
    w.throwAt.has(at) ||
    w.always.some(([k, n]) => k === kind && (n === undefined || n === note));
  if (!chosen) return;
  const error = new Raised(kind, at);
  w.raises.push({ at, kind, about, error });
  throw error;
};

/** The replica raises an error of its own. */
const refuse = (w: World, error: Error): never => {
  w.raises.push({ at: w.calls, kind: 'replica', about: undefined, error });
  throw error;
};

type Rules = {
  readonly name: string;
  // rule 1
  /** `today`: the baseline first, the number before the fold, and the fold is not undone. */
  readonly takeUp: 'whole' | 'today';
  readonly numberFirst?: boolean;
  readonly baselineFirst?: boolean;
  readonly noUndo?: boolean;
  /** The kept floor is not read as an op is stamped. */
  readonly noFloor?: boolean;
  /** A next number that is no larger, or no safe integer, is used all the same. */
  readonly rounds?: boolean;
  /** A set the replica makes is not read back. */
  readonly trustsSet?: boolean;
  /** A raise as the baseline moves keeps the envelope off the queue. */
  readonly lateRaiseStops?: boolean;
  readonly noRecent?: boolean;
  /** A flush whose take-up raised still tells what is queued. */
  readonly tellsAfterRaise?: boolean;
  readonly swallows?: boolean;
  // rule 2
  readonly wakesOnRaised?: boolean;
  readonly noWake?: boolean;
  /** The clock does not learn the stamp of an envelope that comes in. */
  readonly noObserve?: boolean;
  // rule 3
  /** That call goes on when its opening raised. */
  readonly whilePending?: 'receive' | 'emit' | 'seed' | 'scope';
  // rule 4
  readonly telling: 'all' | 'stop' | 'again';
  /** A raise of a subscriber told by a nested call is thrown into whoever made that call. */
  readonly nestedRaiseLands?: boolean;
  /** After a raise the writes queued behind are told in the same call. */
  readonly tellGoesOn?: boolean;
  /** A call made by a subscriber goes on to the next write after another raised on this one. */
  readonly nestedGoesOn?: boolean;
  readonly newestFirst?: boolean;
  // rule 5
  /**
   * `aside` is the rule: an emission and a seed tell last; a scope tells where its body asks,
   * with its conditions set aside. `last`: a scope tells last too.
   * `inside` is today: a call that writes opens with one take-up and tells it, a flush in a
   * scope's body tells, and the scope's closing flush tells while its conditions are in force.
   */
  readonly tells: 'aside' | 'last' | 'inside';
  /** Subscribers are told inside a scope with its conditions in force. */
  readonly tellsUnder?: boolean;
  /** What a subscriber wrote while it was told inside a scope waits for the scope's next take-up. */
  readonly noSettle?: boolean;
  /** A scope opens without telling what waited. */
  readonly opensUntold?: boolean;
  /** After a raise a settling runs one more take-up and no other. */
  readonly settlesOnce?: boolean;
  /** How many take-ups one settling may run. */
  readonly bound?: number;
  /** A settling that reached its bound does not stop the scope. */
  readonly boundGoesOn?: boolean;
  /** Only the bump is set aside for a telling: the frontier stays in force. */
  readonly keepsFrontier?: boolean;
  /** A stopped scope goes back to the document as the take-up that raised read it. */
  readonly backToRead?: boolean;
  /** The stop is asked in a take-up only, not at the entry of every call. */
  readonly stopInTakeUp?: boolean;
  /** A stopped scope whose replica has ended returns. */
  readonly stopEndsWithReplica?: boolean;
  /** A call in a stopped scope is refused with what was raised first in the call that stopped it. */
  readonly refusesWithFirst?: boolean;
  /** An inner scope tells nobody at its end. */
  readonly innerTellsNobody?: boolean;
  /** The opening that throws a kept raise uses it up: the call that began the telling drops it. */
  readonly usesUpKept?: boolean;
  /** A stopped scope raises what its body raised, when that let a raise go. */
  readonly bodyRaiseWins?: boolean;
  /** A stopped scope whose replica has ended sets the document back all the same. */
  readonly backOnEnded?: boolean;
  /** Without a driver a receive in a scope's body tells. */
  readonly receiveTells?: boolean;
  /** A scope opens also when a write is still queued and untold. */
  readonly opensPastRaise?: boolean;
  /** A stopped scope's set back goes to the baseline. */
  readonly backToBaseline?: boolean;
  /** A scope that ends stopped leaves the scope around it free to take up. */
  readonly stopStaysInside?: boolean;
  /** A call that writes opens with one take-up, whatever is pending after it. */
  readonly opensOnce?: boolean;
  /** An emission whose opening raised returns as if it had been made. */
  readonly emitGivesUp?: boolean;
  /** An emission shows its value before it is stamped. */
  readonly emitShowsFirst?: boolean;
  /** A call that writes leaves the telling to the next flush. */
  readonly leavesTelling?: boolean;
  // rule 6
  /** `pending` is today: what a scope left stays pending, under whatever is in force later. */
  readonly scope: 'back' | 'pending';
  /** Asked code may write the document in a scope's take-up: a set back keeps that write on top. */
  readonly keepsOnTop?: boolean;
  /** Asked code that writes in a take-up the body runs does not stop the scope. */
  readonly bodyGoesOn?: boolean;
  /** What asked code writes in a receive or a seed of the body stays pending. */
  readonly askedStays?: boolean;
  /** A scope goes on after a set back that was refused. */
  readonly refusedGoesOn?: boolean;
  /** So does the scope around, when it was the set back of the take-up a scope closes with. */
  readonly refusedStaysInside?: boolean;
  /** So does the scope that was telling as a subscriber opened the one it was refused in. */
  readonly refusedStaysTold?: boolean;
  /**
   * What asked code wrote still waits after a set back that was refused, and goes out plain once
   * the scope has ended; the scope is stopped only when something waits.
   */
  readonly askedWaits?: boolean;
  /** After a set back that was refused the baseline moves once, whatever is written meanwhile. */
  readonly movesOnce?: boolean;
  /** A set back that was refused leaves the write pending. */
  readonly backRefusedPends?: boolean;
  /** What waited as a scope stopped is left shown with the rest when its set back did not hold. */
  readonly forgetsWaiting?: boolean;
  /**
   * It waits for the document to let go: only a try that sets that right takes it up, and what comes
   * in before that moves it.
   */
  readonly waitsForDocument?: boolean;
  /** Only a flush takes it up: whatever else comes in goes first. */
  readonly waitsForFlush?: boolean;
  /** It is taken up after what the document shows as pending. */
  readonly waitingLast?: boolean;
  /** It is stamped with the bump of the scope that stopped. */
  readonly waitingBumps?: boolean;
  /** It is kept once it was taken up, and goes out again. */
  readonly waitingStays?: boolean;
  /** A raise in its take-up drops it. */
  readonly waitingLostOnRaise?: boolean;
  /** A tick is woken for the write of the app behind it. */
  readonly wakesBehindRaised?: boolean;
  /** A seed takes it up first, as any other pending write. */
  readonly seedSendsWaiting?: boolean;
  /** One that raised has dropped it all the same. */
  readonly seedLosesWaiting?: boolean;
  /** One that raised gives it back also where a newer write was taken up since. */
  readonly seedGivesAllBack?: boolean;
  /** What is pending is taken up as it differs from what is shown, not from what is owed. */
  readonly pendingOverShown?: boolean;
  /** What the body of a stopped scope wrote still waits then, as that does. */
  readonly bodyStillWaits?: boolean;
  /** Where a scope went back to is not remembered: the next that stops goes by a read of its own. */
  readonly innerStopForgotten?: boolean;
  /** Only a scope opened right inside another one hands that on, not one a subscriber opened. */
  readonly stopHandedOut?: boolean;
  /** It is remembered also when a write was taken up since. */
  readonly stopOutlives?: boolean;
  // rule 10
  /** What was left shown is the document from then on: nothing remembers what it should show. */
  readonly forgetsSettled?: boolean;
  /** What should be shown is remembered, and never tried again. */
  readonly neverTries?: boolean;
  /** It is tried as a later call begins, and not at the end of the call that left it. */
  readonly triesLater?: boolean;
  /** The next try sets the document without the writes of the app since. */
  readonly tryDropsPending?: boolean;
  /** The next try held only when the document shows it whole. */
  readonly tryWhole?: boolean;
  /** A tick tries nothing as long as the document is the one a tick's try left. */
  readonly skipsForGood?: boolean;
  /** Every tick tries, also the one its own try woke. */
  readonly neverSkips?: boolean;
  /** What comes in while something is left goes onto the baseline alone. */
  readonly settledStands?: boolean;
  /** An override, a commit and an emission go on over what is left shown. */
  readonly opensOverLeft?: boolean;
  /** A document that cannot be read after a set back is taken to show what it was set to. */
  readonly trustsUnread?: boolean;
  /** One that cannot be read after any other set is taken to show it. */
  readonly trustsUnreadStep?: boolean;
  /** The first read that works is taken to have been seen before. */
  readonly blindIsKnown?: boolean;
  /** A restore does not ask first what the document shows. */
  readonly restoreAsksNot?: boolean;
  /** After a raise a document that cannot be read counts as written by nobody. */
  readonly noDoubt?: boolean;
  /** It counts as written by the code that raised. */
  readonly doubtStops?: boolean;
  /** A telling remembers a set back that did not hold also where no scope is around it. */
  readonly remembersOutside?: boolean;
  /** The app is not told that something is left while it is not known what the document shows. */
  readonly unsureIsSettled?: boolean;
  // rules 7 to 9
  readonly seed: 'whole' | 'today';
  /**
   * `first`: the pending write is taken up before the tail, as a receive opens. `alive`: a
   * restore that took nothing leaves the replica as it was.
   */
  readonly restore: 'step' | 'first' | 'today' | 'alive';
  readonly restoreNoClock?: boolean;
  /** A restore a subscriber makes, with an open scope's conditions set aside, is not refused. */
  readonly restoresAsTold?: boolean;
  /** No restore is refused for an open scope. */
  readonly restoresInBody?: boolean;
  /** A restore that took nothing: its queue is not told, or is told while the replica lives. */
  readonly restoreQueue?: 'untold' | 'alive';
  readonly destroy: 'ends' | 'today';
};

const RULES: Rules = {
  name: 'RULES',
  takeUp: 'whole',
  telling: 'all',
  tells: 'aside',
  scope: 'back',
  seed: 'whole',
  restore: 'step',
  destroy: 'ends',
};
const without = (name: string, change: Partial<Rules>): Rules => ({
  ...RULES,
  ...change,
  name,
});

/** The store as it is before the change. */
const TODAY = without('TODAY', {
  takeUp: 'today',
  rounds: true,
  trustsSet: true,
  telling: 'stop',
  nestedRaiseLands: true,
  tells: 'inside',
  scope: 'pending',
  seed: 'today',
  restore: 'today',
  restoresInBody: true,
  destroy: 'today',
});
const TAKE_UP_TODAY = without('TAKE_UP_TODAY', { takeUp: 'today' });
const NUMBER_FIRST = without('NUMBER_FIRST', { numberFirst: true });
const BASELINE_FIRST = without('BASELINE_FIRST', { baselineFirst: true });
const NO_UNDO = without('NO_UNDO', { noUndo: true });
const NO_FLOOR = without('NO_FLOOR', { noFloor: true });
const ROUNDS = without('ROUNDS', { rounds: true });
const TRUSTS_SET = without('TRUSTS_SET', { trustsSet: true });
const LATE_RAISE_STOPS = without('LATE_RAISE_STOPS', { lateRaiseStops: true });
const NO_RECENT = without('NO_RECENT', { noRecent: true });
const TELLS_AFTER_RAISE = without('TELLS_AFTER_RAISE', {
  tellsAfterRaise: true,
});
const SWALLOWS = without('SWALLOWS', { swallows: true });
const WAKES_ON_RAISED = without('WAKES_ON_RAISED', { wakesOnRaised: true });
const NO_WAKE = without('NO_WAKE', { noWake: true });
const NO_OBSERVE = without('NO_OBSERVE', { noObserve: true });
const RECEIVES_WHILE_PENDING = without('RECEIVES_WHILE_PENDING', {
  whilePending: 'receive',
});
const EMITS_WHILE_PENDING = without('EMITS_WHILE_PENDING', {
  whilePending: 'emit',
});
const SEEDS_WHILE_PENDING = without('SEEDS_WHILE_PENDING', {
  whilePending: 'seed',
});
const SCOPE_WHILE_PENDING = without('SCOPE_WHILE_PENDING', {
  whilePending: 'scope',
});
const TELL_STOPS = without('TELL_STOPS', { telling: 'stop' });
const TELL_AGAIN = without('TELL_AGAIN', { telling: 'again' });
const NESTED_RAISE_LANDS = without('NESTED_RAISE_LANDS', {
  nestedRaiseLands: true,
});
const TELL_GOES_ON = without('TELL_GOES_ON', { tellGoesOn: true });
const NESTED_GOES_ON = without('NESTED_GOES_ON', { nestedGoesOn: true });
const NEWEST_FIRST = without('NEWEST_FIRST', { newestFirst: true });
const TELLS_INSIDE = without('TELLS_INSIDE', { tells: 'inside' });
const TELLS_LAST = without('TELLS_LAST', { tells: 'last' });
const TELLS_UNDER = without('TELLS_UNDER', { tellsUnder: true });
const NO_SETTLE = without('NO_SETTLE', { noSettle: true });
const OPENS_UNTOLD = without('OPENS_UNTOLD', { opensUntold: true });
const BACK_TO_BASELINE = without('BACK_TO_BASELINE', { backToBaseline: true });
const STOP_STAYS_INSIDE = without('STOP_STAYS_INSIDE', {
  stopStaysInside: true,
});
const SETTLES_ONCE = without('SETTLES_ONCE', { settlesOnce: true });
const BOUND_OF_THREE = without('BOUND_OF_THREE', { bound: 3 });
const BOUND_GOES_ON = without('BOUND_GOES_ON', { boundGoesOn: true });
const KEEPS_FRONTIER = without('KEEPS_FRONTIER', { keepsFrontier: true });
const BACK_TO_READ = without('BACK_TO_READ', { backToRead: true });
const STOP_IN_TAKE_UP = without('STOP_IN_TAKE_UP', { stopInTakeUp: true });
const STOP_ENDS_WITH_REPLICA = without('STOP_ENDS_WITH_REPLICA', {
  stopEndsWithReplica: true,
});
const REFUSES_WITH_FIRST = without('REFUSES_WITH_FIRST', {
  refusesWithFirst: true,
});
const INNER_TELLS_NOBODY = without('INNER_TELLS_NOBODY', {
  innerTellsNobody: true,
});
const USES_UP_KEPT = without('USES_UP_KEPT', { usesUpKept: true });
const BODY_RAISE_WINS = without('BODY_RAISE_WINS', { bodyRaiseWins: true });
const BACK_ON_ENDED = without('BACK_ON_ENDED', { backOnEnded: true });
const RECEIVE_TELLS = without('RECEIVE_TELLS', { receiveTells: true });
const OPENS_PAST_RAISE = without('OPENS_PAST_RAISE', { opensPastRaise: true });
const OPENS_ONCE = without('OPENS_ONCE', { opensOnce: true });
const LEAVES_TELLING = without('LEAVES_TELLING', { leavesTelling: true });
const EMIT_GIVES_UP = without('EMIT_GIVES_UP', { emitGivesUp: true });
const EMIT_SHOWS_FIRST = without('EMIT_SHOWS_FIRST', {
  emitShowsFirst: true,
});
const SCOPE_PENDING = without('SCOPE_PENDING', { scope: 'pending' });
const KEEPS_ON_TOP = without('KEEPS_ON_TOP', { keepsOnTop: true });
const BODY_GOES_ON = without('BODY_GOES_ON', { bodyGoesOn: true });
const ASKED_STAYS = without('ASKED_STAYS', { askedStays: true });
const REFUSED_GOES_ON = without('REFUSED_GOES_ON', { refusedGoesOn: true });
const REFUSED_STAYS_INSIDE = without('REFUSED_STAYS_INSIDE', {
  refusedStaysInside: true,
});
const REFUSED_STAYS_TOLD = without('REFUSED_STAYS_TOLD', {
  refusedStaysTold: true,
});
const ASKED_WAITS = without('ASKED_WAITS', { askedWaits: true });
const MOVES_ONCE = without('MOVES_ONCE', { movesOnce: true });
const BACK_REFUSED_PENDS = without('BACK_REFUSED_PENDS', {
  backRefusedPends: true,
});
const FORGETS_WAITING = without('FORGETS_WAITING', { forgetsWaiting: true });
const WAITS_FOR_DOCUMENT = without('WAITS_FOR_DOCUMENT', {
  waitsForDocument: true,
});
const WAITS_FOR_FLUSH = without('WAITS_FOR_FLUSH', { waitsForFlush: true });
const WAITING_LAST = without('WAITING_LAST', { waitingLast: true });
const WAITING_BUMPS = without('WAITING_BUMPS', { waitingBumps: true });
const WAITING_STAYS = without('WAITING_STAYS', { waitingStays: true });
const WAITING_LOST_ON_RAISE = without('WAITING_LOST_ON_RAISE', {
  waitingLostOnRaise: true,
});
const WAKES_BEHIND_RAISED = without('WAKES_BEHIND_RAISED', {
  wakesBehindRaised: true,
});
const SEED_SENDS_WAITING = without('SEED_SENDS_WAITING', {
  seedSendsWaiting: true,
});
const SEED_LOSES_WAITING = without('SEED_LOSES_WAITING', {
  seedLosesWaiting: true,
});
const SEED_GIVES_ALL_BACK = without('SEED_GIVES_ALL_BACK', {
  seedGivesAllBack: true,
});
const PENDING_OVER_SHOWN = without('PENDING_OVER_SHOWN', {
  pendingOverShown: true,
});
const BODY_STILL_WAITS = without('BODY_STILL_WAITS', { bodyStillWaits: true });
const INNER_STOP_FORGOTTEN = without('INNER_STOP_FORGOTTEN', {
  innerStopForgotten: true,
});
const STOP_HANDED_OUT = without('STOP_HANDED_OUT', { stopHandedOut: true });
const STOP_OUTLIVES = without('STOP_OUTLIVES', { stopOutlives: true });
const FORGETS_SETTLED = without('FORGETS_SETTLED', { forgetsSettled: true });
const NEVER_TRIES = without('NEVER_TRIES', { neverTries: true });
const TRIES_LATER = without('TRIES_LATER', { triesLater: true });
const TRY_DROPS_PENDING = without('TRY_DROPS_PENDING', {
  tryDropsPending: true,
});
const TRY_WHOLE = without('TRY_WHOLE', { tryWhole: true });
const SKIPS_FOR_GOOD = without('SKIPS_FOR_GOOD', { skipsForGood: true });
const NEVER_SKIPS = without('NEVER_SKIPS', { neverSkips: true });
const SETTLED_STANDS = without('SETTLED_STANDS', { settledStands: true });
const OPENS_OVER_LEFT = without('OPENS_OVER_LEFT', { opensOverLeft: true });
const TRUSTS_UNREAD = without('TRUSTS_UNREAD', { trustsUnread: true });
const TRUSTS_UNREAD_STEP = without('TRUSTS_UNREAD_STEP', {
  trustsUnreadStep: true,
});
const BLIND_IS_KNOWN = without('BLIND_IS_KNOWN', { blindIsKnown: true });
const RESTORE_ASKS_NOT = without('RESTORE_ASKS_NOT', { restoreAsksNot: true });
const NO_DOUBT = without('NO_DOUBT', { noDoubt: true });
const DOUBT_STOPS = without('DOUBT_STOPS', { doubtStops: true });
const REMEMBERS_OUTSIDE = without('REMEMBERS_OUTSIDE', {
  remembersOutside: true,
});
const UNSURE_IS_SETTLED = without('UNSURE_IS_SETTLED', {
  unsureIsSettled: true,
});
const SEED_TODAY = without('SEED_TODAY', { seed: 'today' });
const RESTORE_FIRST = without('RESTORE_FIRST', { restore: 'first' });
const RESTORE_TODAY = without('RESTORE_TODAY', { restore: 'today' });
const RESTORE_ALIVE = without('RESTORE_ALIVE', { restore: 'alive' });
const RESTORE_NO_CLOCK = without('RESTORE_NO_CLOCK', { restoreNoClock: true });
const RESTORES_AS_TOLD = without('RESTORES_AS_TOLD', { restoresAsTold: true });
const RESTORES_IN_BODY = without('RESTORES_IN_BODY', { restoresInBody: true });
const RESTORE_LEAVES_QUEUE = without('RESTORE_LEAVES_QUEUE', {
  restoreQueue: 'untold',
});
const RESTORE_TELLS_ALIVE = without('RESTORE_TELLS_ALIVE', {
  restoreQueue: 'alive',
});
const DESTROY_TODAY = without('DESTROY_TODAY', { destroy: 'today' });

// ── the replica ─────────────────────────────────────────────────────────────

const replica = (deferred: boolean, me = 'm', held = false): Replica => ({
  me,
  deferred,
  held,
  heldFloors: new Map(),
  cells: new Map(),
  arrived: new Map(),
  arrivals: 0,
  floors: new Map(),
  numbers: new Map(),
  doc: {},
  baseline: {},
  left: undefined,
  fresh: false,
  stoppedAt: undefined,
  changes: 0,
  depth: 0,
  clock: 0,
  queue: [],
  telling: new Map(),
  raisedIn: new Map(),
  owed: new Map(),
  tellingAgain: false,
  recent: [],
  cond: PLAIN,
  scopes: [],
  aside: undefined,
  opened: 0,
  busy: 0,
  frames: 0,
  asked: 0,
  tickDue: false,
  raisedOn: undefined,
  dead: false,
  holds: false,
  seen: {
    written: new Map(),
    last: new Map(),
    called: [[], []],
    own: [],
    taken: [],
    ownHigh: 0,
    cellsBefore: undefined,
    given: [],
    givenFloors: new Map(),
    open: [],
    calls: [],
    scopes: 0,
    stretch: 0,
    frontier: undefined,
    frontiers: new Map(),
    forgiven: new Set(),
    passedUp: new Set(),
    behind: new Set(),
    ending: new Set(),
    thrown: new Set(),
    toldRaised: [],
    values: 0,
    faults: [],
    reconciled: 0,
    toldAfterRaise: 0,
    wentBack: 0,
    refusedBack: 0,
    writtenOver: 0,
    setRight: 0,
    unread: 0,
    tookBack: 0,
    doubted: 0,
    over: new Set(),
    waited: [],
    dropped: undefined,
    stillWaits: 0,
    aside: [],
    wroteInTake: 0,
    keptNested: 0,
    floorDecided: 0,
    toldAside: 0,
    settledPlain: 0,
    stopped: 0,
    refused: 0,
    notOpened: 0,
    leftUntold: 0,
    bodiesEnded: 0,
    wokeFor: undefined,
    raisedEarly: undefined,
  },
});

const fault = (r: Replica, kind: FaultKind, what: string): void => {
  r.seen.faults.push({ kind, what });
};

/** A call to asked code: the counter is up while it runs. */
const asked = (r: Replica, w: World, kind: Kind, note?: string): void => {
  r.asked++;
  try {
    call(w, kind, note);
  } finally {
    r.asked--;
  }
};

/** Runs every step, also after a raise. The first raise, `first` before any, is thrown at the end. */
const each = (
  first: Thrown | undefined,
  ...steps: readonly (() => void)[]
): void => {
  let raised = first;
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      raised ??= { error };
    }
  }
  if (raised) throw raised.error;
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
const raiseTo = (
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

const better = (a: [string, Sib], b: [string, Sib]): [string, Sib] => {
  if (a[1].epoch !== b[1].epoch) return b[1].epoch > a[1].epoch ? b : a;
  if (a[1].s !== b[1].s) return b[1].s > a[1].s ? b : a;
  return b[0] > a[0] ? b : a;
};

/** Folds one envelope into the registers; returns the paths whose shown value changed. */
const foldEnv = (
  r: Replica,
  env: Env,
  w: World,
  kind: Kind,
  undo: Undo | null,
): string[] => {
  const arrival = ++r.arrivals;
  const touched: string[] = [];
  for (const op of env.ops) {
    let c = r.cells.get(op.path);
    if (!c) {
      c = { sibs: new Map(), water: new Map(), shown: undefined };
      setIn(r.cells, op.path, c, undo);
    }
    if (!touched.includes(op.path)) touched.push(op.path);
    for (const d of op.cites) {
      if (d.o === env.origin && d.s === env.stamp) continue;
      raiseTo(c.water, d.o, d.s, undo);
    }
    const best = c.sibs.get(env.origin);
    if (!best || env.stamp > best.s) {
      setIn(
        c.sibs,
        env.origin,
        { s: env.stamp, value: op.value, epoch: op.epoch },
        undo,
      );
      setIn(r.arrived, `${op.path}/${env.origin}`, arrival, undo);
    }
    if (env.origin === r.me && op.epoch > 0 && !r.held)
      raiseTo(r.floors, op.path, op.epoch, undo);
  }
  const changed: string[] = [];
  for (const p of touched) {
    const c = r.cells.get(p) as Cell;
    asked(r, w, kind, p);
    const l = live(c);
    const next = l.length ? l.reduce(better)[1].value : undefined;
    if (next === c.shown) continue;
    const before = c.shown;
    undo?.push(() => {
      c.shown = before;
    });
    c.shown = next;
    changed.push(p);
  }
  return changed;
};

const diffPaths = (from: Doc, to: Doc): string[] =>
  from === to
    ? []
    : [...new Set([...Object.keys(from), ...Object.keys(to)])]
        .filter((p) => from[p] !== to[p])
        .sort();

const waits = (r: Replica): boolean => diffPaths(r.baseline, r.doc).length > 0;

/** The emission floor of a path: the replica's own, or what the caller's journal has heard. */
const floorOf = (r: Replica, path: string): number =>
  (r.held ? r.heldFloors : r.floors).get(path) ?? 0;

const underConditions = (r: Replica): boolean =>
  r.cond.bump || r.cond.frontier !== undefined;

const covers = (r: Replica, env: Env): boolean =>
  (r.numbers.get(env.origin) ?? 0) >= env.version;

/** Reads the document: what a write is told from is always what was read. */
const readDoc = (r: Replica, w: World): Doc => {
  const at = w.reads++;
  if (!w.unreadAt.has(at)) return r.doc;
  const error = new Raised('read', at);
  w.raises.push({ at: w.calls, kind: 'read', about: undefined, error });
  throw error;
};
/** The same where a raise is not the call's to throw. */
const readOr = (r: Replica, w: World): Doc | undefined => {
  try {
    return readDoc(r, w);
  } catch (error) {
    r.seen.forgiven.add(error);
    return undefined;
  }
};

/** What the app is told: nothing is left shown, and it is known what is. */
const isSettled = (r: Replica, rules: Rules): boolean =>
  r.dead || !r.left || (!!rules.unsureIsSettled && !!r.left.either);

/** The path that holds one unit: a write there is made on top of what is shown. */
const UNIT = 'rows';

const topOpen = (seen: Seen): Open =>
  seen.open.at(-1) ?? { cond: PLAIN, id: 0, entry: 0 };

/** The model's record of a write, made as it is written. */
const record = (
  r: Replica,
  path: string,
  by: string,
  cond: Cond = r.asked > 0 && underConditions(r) ? PLAIN : topOpen(r.seen).cond,
): Written => {
  const c = (r.seen.cellsBefore ?? r.cells).get(path);
  const saw =
    cond.frontier !== undefined
      ? (r.seen.frontiers.get(cond.frontier)?.get(path) ?? new Set<string>())
      : new Set(c ? [...c.sibs].map(([o, s]) => `${o}:${s.s}`) : []);
  // what asked code writes under a scope's conditions is not the scope's
  const inTake = r.asked > 0 && underConditions(r);
  const top = inTake ? { cond, id: 0, entry: 0 } : topOpen(r.seen);
  const shown = r.doc[path];
  const written: Written = {
    path,
    value: ++r.seen.values,
    by,
    cond,
    scope: top.id,
    entry: top.entry,
    stretch: r.seen.stretch,
    saw,
    inTake,
    byApp: by === 'user' && r.depth === 0,
    unsure: r.left?.either !== undefined,
    on:
      path === UNIT && by !== 'emit' && shown !== undefined
        ? r.seen.written.get(shown)
        : undefined,
  };
  r.seen.written.set(written.value, written);
  return written;
};

/**
 * A write to the document by the user or by foreign code. The replica cannot refuse it; one the
 * document calls equal to what it shows is not installed, and nobody made it.
 */
/** A write that no body made goes over one that waited and has no number yet. */
const supersede = (r: Replica, path: string, by: Written): void => {
  for (const x of r.seen.waited)
    if (x.path === path && !x.stamped && x !== by) x.gone = by;
};
/** Unless that was taken back itself. */
const isGone = ({ gone }: Written): boolean =>
  gone === 'seed' || (!!gone && !gone.shown && !gone.back);
/** Nothing may bring it back: the registers hold what came after it. */
const isPassed = ({ gone }: Written): boolean =>
  gone === 'seed' || !!gone?.stamped;
/** The replica keeps it, and stamps it with the next own write. */
const isRemembered = (r: Replica, x: Written): boolean => {
  const waits = r.left?.waits;
  return waits?.root[x.path] === x.value && waits.base[x.path] !== x.value;
};

const write = (r: Replica, path: string, by = 'user'): void => {
  if (r.same?.(r.doc, { ...r.doc, [path]: r.seen.values + 1 })) {
    r.seen.values++;
    return;
  }
  const written = record(r, path, by);
  const prev = r.seen.last.get(path);
  if (
    prev !== undefined &&
    prev !== 'replica' &&
    !prev.stamped &&
    prev.stretch === written.stretch &&
    // a stopped scope goes back to a subscriber's write its body wrote over
    (prev.scope === written.scope || written.inTake || prev.inTake)
  ) {
    prev.over = true;
    prev.overAsked = written.inTake;
  }
  if (r.dead) written.over = true;
  if (!written.scope && !written.inTake) supersede(r, path, written);
  r.seen.last.set(path, written);
  r.doc = { ...r.doc, [path]: written.value };
  if (r.deferred) r.tickDue = true;
};

/**
 * The replica sets the document: the comparator runs before it moves, its watchers after. A
 * raise from a watcher is handed back: the document has moved. The set is read back: when the
 * document is still the one it was before, that raises, as a comparator that raises does.
 * `own`: the values of the write being taken up, which its own step may write over.
 * `takesBack`: a scope's writes are being set back, which is noted on each write up to that
 * value and is no fault.
 */
const setDoc = (
  r: Replica,
  next: Doc,
  w: World,
  rules: Rules,
  own: ReadonlySet<number>,
  takesBack?: number,
): Thrown | undefined => {
  if (r.dead) fault(r, 'set-ended', 'the replica had ended');
  const at = w.calls;
  w.sets.push(at);
  asked(r, w, 'equal');
  if (w.sameAt.has(at) || r.same?.(r.doc, next)) {
    if (!rules.trustsSet) refuse(w, new Unset());
    return undefined;
  }
  for (const p of new Set([...Object.keys(r.doc), ...Object.keys(next)])) {
    if (r.doc[p] === next[p]) continue;
    const last = r.seen.last.get(p);
    if (
      last !== undefined &&
      last !== 'replica' &&
      !last.stamped &&
      !last.over &&
      !last.shown &&
      !last.back &&
      !own.has(last.value)
    ) {
      // only a write made in a scope's body, or by asked code in its take-up, is its to take back
      if (
        takesBack !== undefined &&
        last.value <= takesBack &&
        (last.scope !== 0 || last.inTake)
      )
        last.back = true;
      else if (!isRemembered(r, last))
        fault(r, 'written-over', `${p}=${last.value}`);
    }
    // a set back may show a write again that still waits, one a stopped scope wrote over
    const put = r.seen.written.get(next[p] as number);
    const again = takesBack !== undefined || put?.waited ? put : undefined;
    r.seen.last.set(p, again && !again.stamped ? again : 'replica');
  }
  r.doc = next;
  if (r.deferred) r.tickDue = true;
  try {
    asked(r, w, 'notify');
  } catch (error) {
    return { error };
  }
  return undefined;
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

/** A call of the replica's is under way: what its take-up raised is noted on it. */
const entered = (r: Replica, run: () => void): void => {
  r.seen.calls.push({ raisedTake: false });
  try {
    run();
  } finally {
    r.seen.calls.pop();
  }
};
const noteRaisedTake = (r: Replica): void => {
  const top = r.seen.calls.at(-1);
  if (top) top.raisedTake = true;
};

/** The number after `last`, a version or the epoch of a bump: a larger safe integer, or a raise. */
const numberAfter = (w: World, rules: Rules, last: number): number => {
  const next = last + 1;
  if (!rules.rounds && !(next > last && Number.isSafeInteger(next)))
    refuse(w, new Spent());
  return next;
};
const nextVersion = (r: Replica, w: World, rules: Rules): number =>
  numberAfter(w, rules, r.numbers.get(r.me) ?? 0);

/** Stamps one op under `cond`: what it cites and its epoch. The floor is asked. */
const stampOp = (
  r: Replica,
  w: World,
  rules: Rules,
  path: string,
  value: number,
  cond: Cond,
): Op => {
  asked(r, w, 'floor', path);
  const c = r.cells.get(path);
  const observed = c
    ? live(c).filter(([o]) => {
        if (cond.frontier === undefined) return true;
        const at = r.arrived.get(`${path}/${o}`) ?? 0;
        return (
          at <= cond.frontier ||
          (o === r.me && cond.since !== undefined && at > cond.since)
        );
      })
    : [];
  const floor = rules.noFloor ? 0 : floorOf(r, path);
  let epoch = floor;
  for (const [, s] of observed) if (s.epoch > epoch) epoch = s.epoch;
  if (floor > 0 && observed.every(([, s]) => s.epoch < floor))
    r.seen.floorDecided++;
  return {
    path,
    value,
    cites: observed.map(([o, s]) => ({ o, s: s.s })),
    epoch: cond.bump ? numberAfter(w, rules, epoch) : epoch,
  };
};

/** W2, W4: `n` is a safe integer above `last`, with no number between the two. */
const follows = (n: number, last: number): boolean =>
  Number.isSafeInteger(n) && n > last && n - last === 1;

/** W4, read off one stamped op and the registers as they stand before its fold. */
const checkOp = (r: Replica, op: Op): [FaultKind, string][] => {
  const out: [FaultKind, string][] = [];
  const written = r.seen.written.get(op.value);
  const at = `${op.path}=${op.value}`;
  if (!written) return [['nobody-wrote', at]];
  const c = r.cells.get(op.path);
  const scoped = written.cond.frontier !== undefined;
  // of its own origin a writer under a frontier saw what the frontier saw and what was written
  // since its scope began; outside a frontier, everything
  const saw = (o: string, s: number): boolean => {
    if (written.saw.has(`${o}:${s}`)) return true;
    if (o !== r.me) return false;
    if (!scoped) return true;
    return r.seen.own.findIndex((e) => e.stamp === s) >= written.entry;
  };
  for (const d of op.cites)
    if (!saw(d.o, d.s)) out.push(['cites-unseen', `${at} cites ${d.o}:${d.s}`]);
  for (const [o, s] of c ? live(c) : [])
    if (saw(o, s.s) && !op.cites.some((d) => d.o === o && d.s >= s.s))
      out.push(['no-cite', `${at} does not cite ${o}:${s.s}`]);
  let under = floorOf(r, op.path);
  for (const d of op.cites) {
    const s = c?.sibs.get(d.o);
    if (s && s.s === d.s && s.epoch > under) under = s.epoch;
  }
  const bump = written.cond.bump;
  if (bump ? !follows(op.epoch, under) : op.epoch !== under)
    out.push([
      'bump',
      `${at} went out at epoch ${op.epoch}, ${bump ? 'a bump' : 'no bump'} over ${under}`,
    ]);
  return out;
};

/** W2: an own write is stamped above every write it cites. */
const checkStamp = (env: Env): [FaultKind, string][] =>
  env.ops.flatMap((op) =>
    op.cites
      .filter((d) => d.s >= env.stamp)
      .map((d): [FaultKind, string] => [
        'stamp',
        `${env.id}@${env.stamp} cites ${d.o}:${d.s}`,
      ]),
  );

/** What the registers take goes onto what should be shown as well as onto the baseline. */
const settledTakes = (
  r: Replica,
  rules: Rules,
  paths: readonly string[],
): void => {
  r.changes++;
  if (!r.left || rules.settledStands) return;
  const taken = (doc: Doc): Doc => ({
    ...doc,
    ...Object.fromEntries(paths.map((p) => [p, r.cells.get(p)?.shown])),
  });
  const { settled, waits, afterTick } = r.left;
  r.left = {
    settled: taken(settled),
    afterTick,
    waits:
      waits && rules.waitsForDocument
        ? { root: taken(waits.root), base: taken(waits.base) }
        : waits,
  };
};

/** The envelope is held: the number, the recent list and the record. */
const kept = (
  r: Replica,
  rules: Rules,
  env: Env,
  notes: readonly [FaultKind, string][],
): void => {
  const seen = r.seen;
  r.numbers.set(r.me, env.version);
  if (!rules.noRecent) r.recent.push(env);
  seen.own.push(env);
  seen.taken.push(env);
  if (!follows(env.version, seen.ownHigh))
    fault(r, 'version', `${env.id} follows version ${seen.ownHigh}`);
  seen.ownHigh = env.version;
  for (const [kind, what] of notes) fault(r, kind, what);
  // W10: nothing goes out under the conditions of a scope once a set back made in it was refused,
  // nor over what an earlier one left shown
  const frame = r.scopes.at(-1);
  if ((frame && seen.over.has(frame)) || (underConditions(r) && r.left))
    fault(r, 'went-on', env.id);
  settledTakes(
    r,
    rules,
    env.ops.map((op) => op.path),
  );
  if (env.seed) {
    // it takes the document as it is: all that was left shown is in the registers then
    r.left = undefined;
    for (const op of env.ops) {
      const written = seen.written.get(op.value);
      // a write whose set back was refused is shown: the seed carries the document as it is
      if (written && !written.stamped && !written.shown)
        fault(r, 'seed-pending', `${op.path}=${op.value} in ${env.id}`);
    }
    return;
  }
  // W2: an own write is never below an earlier own write of its path
  let seeded = 0;
  seen.own.forEach((e, i) => {
    if (e.seed) seeded = i;
  });
  for (const op of env.ops)
    for (const e of seen.own.slice(seeded, -1))
      for (const older of e.ops)
        if (older.path === op.path && older.epoch > op.epoch)
          fault(r, 'floor', `${op.path} in ${env.id} is below ${e.id}`);
  let oldest = Infinity;
  for (const op of env.ops) {
    const written = seen.written.get(op.value);
    if (!written) continue;
    // W4: one unit carries what it was made on top of. A write whose set back was refused is
    // shown, and the next write of its unit carries it, as a seed does
    for (let x = written.on; x && !x.stamped && !x.shown; x = x.on)
      if (
        x.cond.bump !== written.cond.bump ||
        x.cond.frontier !== written.cond.frontier
      )
        fault(r, 'carried', `${op.path}=${op.value} carries ${x.value}`);
    // W4: asked code's write in a scope's take-up, and what a refused set back left shown
    if (written.inTake || written.shown)
      fault(r, 'stays-here', `${op.path}=${op.value} in ${env.id}`);
    // W1: what waited as a scope stopped goes out before what was written there since
    if (written.waited && isPassed(written))
      fault(r, 'came-back', `${op.path}=${op.value} in ${env.id}`);
    if (written.stamped)
      fault(r, 'sent-twice', `${op.path}=${op.value} in ${env.id}`);
    written.stamped = env;
    oldest = Math.min(oldest, op.value);
  }
  // rule 3: an own write is not taken up over an older one that still waits
  for (const x of seen.written.values())
    if (
      x.value < oldest &&
      x.by !== 'emit' &&
      !x.stamped &&
      !x.over &&
      !x.back &&
      !x.shown &&
      !(x.waited && isGone(x) && !isRemembered(r, x)) &&
      // a seed drops it, and gives it back when it raised
      seen.dropped?.root[x.path] !== x.value
    )
      fault(r, 'jumped', `${env.id} over ${x.path}=${x.value}`);
};

/**
 * The replica sets the document in a step that brings `base` as the baseline. When it cannot be read
 * after that, the step did not happen and the document may show either.
 */
const setInStep = (
  r: Replica,
  w: World,
  rules: Rules,
  next: Doc,
  base: Doc,
  own: ReadonlySet<number>,
): Thrown | undefined => {
  const before = r.doc;
  let late: Thrown | undefined;
  const refused = attempt(() => {
    late = setDoc(r, next, w, rules, own);
  });
  const unread = attempt(() => readDoc(r, w));
  if (unread && !rules.trustsUnreadStep) {
    // a refused set was not seen as one
    if (refused?.error instanceof Unset) r.seen.forgiven.add(refused.error);
    leaveUnread(r, [
      { root: next, base },
      { root: before, base: r.baseline },
    ]);
    const set = refused?.error instanceof Unset ? unread : refused;
    const { error } = set ?? late ?? unread;
    // in a scope the call that made the step stops it
    if (!r.scopes.length) stopOverRefused(r, w, rules, error);
    throw error;
  }
  if (unread) {
    for (const x of [unread, refused]) if (x) r.seen.forgiven.add(x.error);
    return late;
  }
  if (refused) throw refused.error;
  return late;
};

/**
 * Folds an own envelope and sets the document as one step. Where the document still shows what
 * `ref` shows, it comes to show what the register folds to; the function handed back does the
 * same to any document that lies beyond.
 */
const stepOwn = (
  r: Replica,
  w: World,
  rules: Rules,
  env: Env,
  ref: Doc,
  undo: Undo,
): { readonly rebase: (x: Doc) => Doc; readonly late: Thrown | undefined } => {
  const before = r.doc;
  foldEnv(r, env, w, 'own-fold', undo);
  if (r.doc !== before) refuse(w, new Wrote());
  const shown = new Map(
    env.ops.map((op) => [op.path, (r.cells.get(op.path) as Cell).shown]),
  );
  const rebase = (x: Doc): Doc => {
    let out = x;
    for (const [p, v] of shown)
      if (x[p] === ref[p] && x[p] !== v) out = { ...out, [p]: v };
    return out;
  };
  const next = rebase(r.doc);
  if (next === r.doc) return { rebase, late: undefined };
  r.seen.reconciled++;
  const late = setInStep(
    r,
    w,
    rules,
    next,
    rebase(ref),
    new Set(env.ops.map((op) => op.value)),
  );
  return { rebase, late };
};

/**
 * From the number on: the baseline moves and the envelope is queued, also when one of the two
 * raised. The first raise is handed back.
 */
const finish = (
  r: Replica,
  w: World,
  rules: Rules,
  env: Env,
  late: Thrown | undefined,
  moves?: () => void,
): Thrown | undefined => {
  const queues = (): void => {
    r.queue.push(env);
    asked(r, w, 'behind-queued');
  };
  let raised = late;
  for (const step of moves ? [moves, queues] : [queues]) {
    if (raised && rules.lateRaiseStops) break;
    try {
      step();
    } catch (error) {
      raised ??= { error };
    }
  }
  return raised;
};

/**
 * What a take-up read, whether it raised before its write was taken up, whether it has set the
 * document back already, whether that was refused, and whether it is the one its scope closes with.
 */
type Take = {
  read?: Doc;
  early?: boolean;
  back?: boolean;
  refused?: boolean;
  readonly closing?: boolean;
};

/**
 * Where a scope that stops now goes back to: the document as it is. When it cannot be read, that is
 * where the last scope that stopped in this call went back to, or, once a write was taken up since,
 * the document as it should be.
 */
const stopsAt = (r: Replica, w: World, rules: Rules): Shown => {
  const shown = readOr(r, w);
  if (shown) attempt(() => settleLeft(r, w, rules, () => shown));
  if (shown && !r.left?.either) return { root: shown, base: r.baseline };
  const last = r.stoppedAt;
  if (last && (last.changes === r.changes || rules.stopOutlives))
    return last.at;
  // what a subscriber wrote there no read has seen: it goes with what the body wrote
  for (const x of r.seen.written.values()) {
    const waits = !x.stamped && !x.over && !x.back && !x.shown;
    if (!waits || x.scope || x.inTake || r.doc[x.path] !== x.value) continue;
    if (x.waited) continue;
    x.back = true;
    r.seen.tookBack++;
  }
  const root = r.left?.settled ?? r.baseline;
  return { root, base: root };
};

/** The record of a stop: what waits as a scope stops is a write of no scope. */
const noteWaiting = (r: Replica, { root, base }: Shown): void => {
  if (r.dead) return; // it goes back to no document, and nothing waits
  for (const p of diffPaths(base, root)) {
    const x = r.seen.written.get(root[p] as number);
    if (!x || x.stamped) continue;
    if (x.scope || x.inTake) fault(r, 'body-waits', `${p}=${x.value}`);
    else if (!x.waited) r.seen.waited.push(x);
    x.waited = true;
  }
};

/** Rule 5: the scope whose body runs is stopped at the document as it is. */
const stopScope = (
  r: Replica,
  w: World,
  rules: Rules,
  error: unknown,
): void => {
  const frame = r.scopes.at(-1);
  if (!frame || frame.stopped) return;
  frame.stopped = { at: stopsAt(r, w, rules), error, first: error };
  noteWaiting(r, frame.stopped.at);
  r.seen.stopped++;
};

/**
 * A set back was refused: a unit written again would carry what it left shown, under conditions it
 * was not written under. So the scope it was made in stops, and so does the one that was telling
 * as a subscriber opened that scope, as its conditions come back.
 */
const stopOverRefused = (
  r: Replica,
  w: World,
  rules: Rules,
  error: unknown,
): void => {
  if (rules.scope !== 'back' || rules.keepsOnTop || rules.refusedGoesOn) return;
  if (rules.askedWaits) {
    if (waits(r)) stopScope(r, w, rules, error);
    return;
  }
  stopScope(r, w, rules, error);
  if (r.aside) r.aside.refused ??= { error };
};

/** Whether asked code may not write the document now: under a scope's conditions. */
const guards = (r: Replica, rules: Rules): boolean =>
  rules.scope === 'back' && !rules.keepsOnTop && underConditions(r);

/** Rule 6: asked code that wrote the document since `from` in a scope makes the call raise. */
const refuseWrite = (r: Replica, w: World, rules: Rules, from: Doc): void => {
  if (guards(r, rules) && readDoc(r, w) !== from) refuse(w, new Wrote());
};

/**
 * Rule 6: whether asked code wrote the document since `from`. When it cannot be read now that stays
 * open, and the first read that works tells; the take-up a scope closes with has none after it.
 */
const wroteSince = (
  r: Replica,
  w: World,
  rules: Rules,
  from: Doc,
  closing = false,
): boolean => {
  if (!guards(r, rules)) return false;
  let now = readOr(r, w);
  for (let i = 1; !now && i < 5; i++) now = readOr(r, w);
  if (now && now !== from) return true;
  if (now) {
    attempt(() => settleLeft(r, w, rules, () => from));
    return false;
  }
  if (closing || r.left?.either) return true;
  r.seen.doubted++;
  if (rules.noDoubt) return false;
  if (rules.doubtStops) {
    if (r.doc === from) fault(r, 'stopped-idle', 'nobody wrote');
    return true;
  }
  const frame = r.scopes.at(-1);
  if (frame) frame.doubt = from;
  return false;
};

/** Reads the document as a change of the replica begins. A doubt left open is settled by it. */
const readGuarded = (
  r: Replica,
  w: World,
  rules: Rules,
  take: Take = {},
): Doc => {
  const to = readDoc(r, w);
  const frame = r.scopes.at(-1);
  const doubt = frame?.doubt;
  if (!frame || !doubt) return to;
  frame.doubt = undefined;
  if (to === doubt) return to;
  r.seen.wroteInTake++;
  const { error } = attempt(() => refuse(w, new Wrote())) as Thrown;
  const held = goBack(r, w, rules, { root: r.baseline, base: r.baseline });
  take.back = true;
  if (take.closing) take.refused = !held;
  else {
    if (!held) stopOverRefused(r, w, rules, error);
    stopScope(r, w, rules, error);
  }
  throw error;
};

/**
 * From the number on the write is taken up. What a watcher wrote then goes back all the same, and
 * the take-up raises.
 */
const lateWrite = (
  r: Replica,
  w: World,
  rules: Rules,
  raised: Thrown | undefined,
  take: Take = {},
): Thrown | undefined => {
  if (!guards(r, rules)) return raised;
  const now = readOr(r, w);
  if (now && !diffPaths(r.baseline, now).length) return raised;
  r.seen.wroteInTake++;
  const out = (raised ?? attempt(() => refuse(w, new Wrote()))) as Thrown;
  const { baseline } = r;
  if (!goBack(r, w, rules, { root: baseline, base: baseline })) {
    if (take.closing) take.refused = true;
    else stopOverRefused(r, w, rules, out.error);
  }
  return out;
};

/**
 * Rule 6, a receive or a seed made in a scope's body: its opening left nothing pending, so what
 * differs from `from` is what asked code wrote. That goes back and the call raises; the scope is
 * not stopped. A raise of the asked code itself is thrown first.
 */
const askedWrite = (
  r: Replica,
  w: World,
  rules: Rules,
  from: Doc,
  raised?: Thrown,
): void => {
  if (rules.askedStays || !wroteSince(r, w, rules, from)) {
    if (raised) throw raised.error;
    return;
  }
  r.seen.wroteInTake++;
  const out = (raised ?? attempt(() => refuse(w, new Wrote()))) as Thrown;
  if (!back(r, w, rules, from)) stopOverRefused(r, w, rules, out.error);
  throw out.error;
};

/** The envelope of an own write, under the next number and stamp. `read`: the document as it was read. */
const mint = (
  r: Replica,
  w: World,
  rules: Rules,
  writes: readonly (readonly [string, number])[],
  cond: Cond,
  read: Doc,
  notes: [FaultKind, string][],
): Env => {
  const ops = writes.map(([path, value]) => {
    const op = stampOp(r, w, rules, path, value, cond);
    notes.push(...checkOp(r, op));
    return op;
  });
  const version = nextVersion(r, w, rules);
  asked(r, w, 'next');
  refuseWrite(r, w, rules, read);
  r.clock += 1;
  const env: Env = {
    id: `${r.me}${version}`,
    origin: r.me,
    version,
    stamp: r.clock,
    ops,
  };
  notes.push(...checkStamp(env));
  return env;
};

/**
 * Rule 10: what waited as a scope stopped is an own write that had no number yet, so it is stamped
 * before any other. It is not looked for in the document, which stays as it is.
 */
const takeWaiting = (r: Replica, w: World, rules: Rules, take: Take): void => {
  const waiting = r.left?.waits;
  if (!r.left || !waiting || rules.waitsForDocument) return;
  const undo: Undo = [];
  const notes: [FaultKind, string][] = [];
  let env: Env;
  try {
    asked(r, w, 'added');
    const settled = rules.waitingStays ? waiting.base : r.left.settled;
    const root = { ...settled };
    for (const p of diffPaths(waiting.base, waiting.root))
      root[p] = waiting.root[p];
    const writes = diffPaths(settled, root).map(
      (p) => [p, root[p] as number] as const,
    );
    const cond = rules.waitingBumps ? { bump: true } : r.cond;
    env = mint(r, w, rules, writes, cond, r.doc, notes);
    foldEnv(r, env, w, 'own-fold', undo);
  } catch (e) {
    undoAll(undo);
    if (rules.waitingLostOnRaise)
      r.left = { ...r.left, waits: undefined } as Left;
    raisedEarly(r, r.doc, take);
    throw e;
  }
  kept(r, rules, env, notes);
  if (!rules.waitingStays) r.left = { ...r.left, waits: undefined } as Left;
  const late = finish(r, w, rules, env, undefined);
  if (!late) return;
  noteRaisedTake(r);
  throw late.error;
};

/** A take-up raised on this document before its number: a wake before that was not for it. */
const raisedEarly = (r: Replica, on: Doc, take: Take): void => {
  r.seen.raisedEarly = on;
  r.seen.wokeFor = undefined;
  take.early = true;
  noteRaisedTake(r);
};

/** Takes up all that has no number yet: what waited as a scope stopped, then what is pending. */
const takeUp = (r: Replica, w: World, rules: Rules, take: Take = {}): void => {
  if (r.dead) return;
  const stopped = r.scopes.at(-1)?.stopped;
  if (stopped && rules.stopInTakeUp) {
    noteRaisedTake(r);
    throw stopped.error;
  }
  try {
    settleLeft(r, w, rules);
  } catch (e) {
    take.early = true;
    noteRaisedTake(r);
    throw e;
  }
  if (!rules.waitingLast) takeWaiting(r, w, rules, take);
  takePending(r, w, rules, take);
  if (rules.waitingLast) takeWaiting(r, w, rules, take);
};

/**
 * Takes up the replica's own pending write: the document against the baseline, under the
 * conditions in force. It throws when the write is not taken up, and also, once it is, when a
 * watcher raised as the baseline moved or the envelope was queued.
 */
const takePending = (r: Replica, w: World, rules: Rules, take: Take): void => {
  let to: Doc;
  try {
    to = readGuarded(r, w, rules, take);
  } catch (e) {
    take.early = true;
    noteRaisedTake(r);
    throw e;
  }
  take.read = to;
  const paths = diffPaths(r.baseline, to);
  if (!paths.length) return;
  // what is left shown was no value of a register: a write that the owed document has is none
  const owed = rules.pendingOverShown ? undefined : r.left?.settled;
  const isNew = (p: string): boolean => !owed || owed[p] !== to[p];
  if (!paths.some(isNew)) {
    r.raisedOn = undefined;
    moveBaseline(r, to, w, 'behind-own');
    return;
  }
  const cond = r.cond;
  const today = rules.takeUp === 'today';
  const early = today || rules.baselineFirst === true;
  const scoped = cond.frontier !== undefined;
  const undo: Undo | null = !scoped && today ? null : [];
  const notes: [FaultKind, string][] = [];
  let env: Env;
  let rebase = (x: Doc): Doc => x;
  let late: Thrown | undefined;
  let diffed = false;
  try {
    asked(r, w, 'added');
    diffed = true;
    if (early) moveBaseline(r, to, w, 'behind-own');
    const writes = paths
      .filter(isNew)
      .map((p) => [p, to[p] as number] as const);
    env = mint(r, w, rules, writes, cond, to, notes);
    if (!scoped && (today || rules.numberFirst))
      r.numbers.set(r.me, env.version);
    if (!scoped) {
      foldEnv(r, env, w, 'own-fold', undo);
      refuseWrite(r, w, rules, to);
    } else ({ rebase, late } = stepOwn(r, w, rules, env, to, undo as Undo));
  } catch (e) {
    if (undo && !rules.noUndo) undoAll(undo);
    // as it is today only a raise in the diff is remembered: after it the baseline has moved
    if (!early || !diffed) r.raisedOn = to;
    raisedEarly(r, to, take);
    if (wroteSince(r, w, rules, to, take.closing)) {
      r.seen.wroteInTake++;
      take.back = true;
      const held = back(r, w, rules, to);
      if (take.closing) take.refused = !held;
      else {
        if (!held) stopOverRefused(r, w, rules, e);
        if (!rules.bodyGoesOn) stopScope(r, w, rules, e);
      }
    }
    throw e;
  }
  kept(r, rules, env, notes);
  r.raisedOn = undefined;
  const base = rebase(to);
  const raised = lateWrite(
    r,
    w,
    rules,
    finish(r, w, rules, env, late, () => {
      if (!early || base !== to) moveBaseline(r, base, w, 'behind-own');
    }),
    take,
  );
  if (raised) {
    noteRaisedTake(r);
    throw raised.error;
  }
};

/** Subscriber `k` is told of an own write. Who was called with what is noted here. */
const tell = (
  r: Replica,
  w: World,
  k: number,
  env: Env,
  forced: boolean,
): void => {
  const seen = r.seen;
  const heard = seen.called[k];
  const last = heard.at(-1);
  if (heard.includes(env)) fault(r, 'told-twice', `${k} of ${env.id}`);
  else if (last && last.version > env.version)
    fault(r, 'order', `${k} heard ${env.id} after ${last.id}`);
  if (r.busy) fault(r, 'told-inside', env.id);
  // lint: read off the replica's own word; what it costs is checked on what a subscriber writes
  if (!forced && underConditions(r)) fault(r, 'told-under', env.id);
  // the caller's journal hears of a write as the first subscriber is told
  if (r.held && k === 0)
    for (const op of env.ops)
      if (op.epoch > 0) raiseTo(r.heldFloors, op.path, op.epoch, null);
  if (seen.calls.at(-1)?.raisedTake) fault(r, 'told-after-raise', env.id);
  // rule 4: a write queued behind one a subscriber raised on waits for a call of its own
  if (
    !forced &&
    seen.toldRaised.some(
      (x) => x.about !== env.id && r.queue.some((e) => e.id === x.about),
    )
  )
    fault(r, 'told-past-raise', env.id);
  heard.push(env);
  // what a subscriber writes is under no scope's conditions
  seen.open.push({ cond: PLAIN, id: 0, entry: 0 });
  try {
    call(w, 'send', `${k}`, env.id);
  } catch (error) {
    seen.toldRaised.push({ about: env.id, error });
    throw error;
  } finally {
    seen.open.pop();
  }
};

/**
 * TELL_AGAIN: a write stays queued for a subscriber that raised on it. Each subscriber hears
 * the queue in order and stops at the write it raised on; the others go on.
 */
const drainAgain = (r: Replica, w: World, forced: boolean): void => {
  if (r.tellingAgain) return;
  r.tellingAgain = true;
  const subs = r.seen.called.length;
  const stopped = new Set<number>();
  let raised: Thrown | undefined;
  try {
    for (const env of [...r.queue]) {
      let owed = r.owed.get(env);
      if (!owed) {
        owed = new Set(Array.from({ length: subs }, (_, k) => k));
        r.owed.set(env, owed);
      }
      for (const k of [...owed]) {
        if (stopped.has(k)) continue;
        try {
          tell(r, w, k, env, forced);
          owed.delete(k);
        } catch (error) {
          raised ??= { error };
          stopped.add(k);
        }
      }
      if (owed.size) continue;
      r.owed.delete(env);
      r.queue.splice(r.queue.indexOf(env), 1);
      try {
        asked(r, w, 'behind-told');
      } catch (error) {
        raised ??= { error };
      }
    }
  } finally {
    r.tellingAgain = false;
  }
  if (raised) throw raised.error;
};

/**
 * Tells subscribers of every queued own write, oldest first, each subscriber in turn. Inside a
 * receive, and inside a call that writes, it tells nobody (`forced`: a destroy tells all the
 * same). A call made while a write is being told first tells that write to the subscribers
 * that have not heard it, and what one of them raises is kept for the call that began the
 * telling. A write leaves the queue when that call has come back from the last subscriber.
 * When a subscriber raises, the others still hear the write, the first raise is thrown after
 * the last of them, and the rest of the queue waits.
 */
const drain = (r: Replica, w: World, rules: Rules, forced = false): void => {
  if (
    !forced &&
    (r.dead || r.busy > 0 || (r.frames > 0 && rules.tells !== 'inside'))
  )
    return;
  if (rules.telling === 'again') {
    drainAgain(r, w, forced);
    return;
  }
  const subs = r.seen.called.length;
  let first: Thrown | undefined;
  while (forced || !r.dead) {
    const env = (rules.newestFirst ? [...r.queue].reverse() : r.queue).find(
      (e) => !r.telling.has(e) || (r.telling.get(e) as number) < subs,
    );
    if (!env) break;
    const began = !r.telling.has(env);
    // a write being told has met a raise: what is queued behind it waits for a call of its own
    if (began && r.raisedIn.size && !forced && !rules.nestedGoesOn) break;
    if (began) r.telling.set(env, 0);
    let raised: Thrown | undefined;
    for (
      let k = r.telling.get(env) as number;
      k < subs;
      k = r.telling.get(env) as number
    ) {
      r.telling.set(env, k + 1);
      if (r.raisedIn.has(env)) r.seen.toldAfterRaise++;
      try {
        tell(r, w, k, env, forced);
      } catch (error) {
        raised ??= { error };
        if (!r.raisedIn.has(env)) r.raisedIn.set(env, { error });
        if (rules.telling === 'stop') r.telling.set(env, subs);
        if (!began && !rules.nestedRaiseLands) r.seen.passedUp.add(error);
      }
    }
    if (!began) {
      if (!raised) continue;
      if (rules.nestedRaiseLands) throw raised.error;
      r.seen.keptNested++;
      continue;
    }
    let ended = r.raisedIn.get(env);
    r.raisedIn.delete(env);
    r.telling.delete(env);
    r.queue.splice(r.queue.indexOf(env), 1);
    try {
      asked(r, w, 'behind-told');
    } catch (error) {
      ended ??= { error };
    }
    if (!ended) continue;
    if (!rules.tellGoesOn) throw ended.error;
    first ??= ended;
  }
  if (first) throw first.error;
};

/**
 * A call that ends with an own write queued or pending makes the next tick run. Inside a
 * receive or a call that writes it is the outer call's to do.
 */
const wake = (r: Replica, rules: Rules): void => {
  if (!r.deferred || r.busy || r.dead || rules.noWake) return;
  if (r.frames && rules.tells !== 'inside') return;
  if (r.queue.some((e) => !r.telling.has(e))) {
    r.tickDue = true;
    return;
  }
  // what waits holds up all that is pending, so a raise in its take-up stops that too
  if (r.left?.waits && !rules.wakesBehindRaised) return;
  if (!waits(r) || (r.raisedOn === r.doc && !rules.wakesOnRaised)) return;
  r.tickDue = true;
  r.seen.wokeFor = r.doc;
};

/** Rule 5: a stopped scope refuses every call made in it. */
const refuseIfStopped = (r: Replica, rules: Rules): void => {
  const stopped = r.scopes.at(-1)?.stopped;
  if (!stopped || rules.stopInTakeUp) return;
  r.seen.refused++;
  throw rules.refusesWithFirst ? stopped.first : stopped.error;
};

/** The own write is taken up until nothing is pending. */
const quiet = (r: Replica, w: World, rules: Rules): void => {
  if (r.scopes.at(-1)?.doubt) readGuarded(r, w, rules);
  // a replica that has ended takes nothing up: what is shown then is in no register
  for (let taken = 0; !r.dead && mayWait(r, w, rules); taken++) {
    if (taken === 100) refuse(w, new Unending());
    takeUp(r, w, rules);
  }
};

/**
 * Rule 5, the telling of a settling: every condition is set aside, everything queued is told,
 * and what the subscribers wrote meanwhile is taken up as plain writes and told too, until
 * nothing is pending; then the conditions come back. After a raise nobody is told any more, and
 * what is pending is still taken up. When something waits all the same, the scope whose body
 * asked for the telling is stopped at the document as it is then.
 */
const tellAside = (r: Replica, w: World, rules: Rules): void => {
  if (r.dead || r.busy > 0 || r.frames > 0) return;
  const cond = r.cond;
  const scopes = r.scopes;
  const aside = !rules.tellsUnder;
  const bound = rules.bound ?? 100;
  const telling: Aside = {};
  const outer = r.aside;
  if (aside) {
    // as a scope opens no body carries yet what a subscriber left shown
    r.aside =
      scopes.length || outer || rules.remembersOutside ? telling : undefined;
    r.seen.aside.push(scopes);
    r.cond = rules.keepsFrontier ? { ...cond, bump: false } : PLAIN;
    r.scopes = [];
    // what is written while the conditions are set aside is no scope's, whoever writes it
    r.seen.open.push({ cond: PLAIN, id: 0, entry: 0 });
  }
  if (aside && scopes.length && r.queue.length) r.seen.toldAside++;
  let raised: Thrown | undefined;
  let stop: Stop | undefined;
  const tells = (): void => {
    try {
      drain(r, w, rules);
    } catch (error) {
      raised = { error };
    }
    // also when the subscriber caught it
    if (!rules.refusedStaysTold) raised ??= telling.refused;
  };
  try {
    tells();
    for (
      let taken = 0;
      !rules.noSettle && !r.dead && mayWait(r, w, rules);
      taken++
    ) {
      const take: Take = { read: r.doc };
      const { changes } = r;
      try {
        if (taken === bound) refuse(w, new Unending());
        takeUp(r, w, rules, take);
        if (scopes.length) r.seen.settledPlain++;
      } catch (error) {
        raised ??= { error };
        const ends = taken === bound;
        if (changes === r.changes && mayWait(r, w, rules)) {
          if (!ends || !rules.boundGoesOn)
            stop = {
              at: rules.backToRead
                ? { root: take.read as Doc, base: r.baseline }
                : stopsAt(r, w, rules),
              error,
              first: raised.error,
            };
          break;
        }
      }
      if (!raised) tells();
      else if (rules.settlesOnce) break;
    }
  } finally {
    r.cond = cond;
    r.scopes = scopes;
    r.aside = outer;
    if (aside) {
      r.seen.aside.pop();
      r.seen.open.pop();
    }
  }
  const { refused } = telling;
  if (refused && !rules.refusedStaysTold) {
    stop = {
      at: stopsAt(r, w, rules),
      error: refused.error,
      first: (raised ?? refused).error,
    };
    if (outer) outer.refused ??= refused;
  }
  const frame = r.scopes.at(-1);
  if (stop && frame) {
    frame.stopped = stop;
    noteWaiting(r, stop.at);
    r.seen.stopped++;
  }
  if (raised) throw raised.error;
};

/** A settling: what is pending goes out under the conditions in force, and then it tells. */
const settling = (r: Replica, w: World, rules: Rules): void => {
  quiet(r, w, rules);
  tellAside(r, w, rules);
};

const flush = (r: Replica, w: World, rules: Rules): void => {
  // from asked code a flush does nothing: the take-up that is under way stamps what was written
  if (r.dead || r.asked > 0) return;
  refuseIfStopped(r, rules);
  entered(r, () => {
    try {
      // rule 5: inside a scope's body what is pending is the body's: it is taken up under the
      // conditions first, and then the subscribers are told with none in force
      if (rules.tells === 'aside' && r.scopes.length) {
        settling(r, w, rules);
        return;
      }
      // TELL_AGAIN tells once in a flush, after the take-up: what waits may raise every time
      if (rules.telling === 'again') {
        each(
          undefined,
          () => takeUp(r, w, rules),
          () => drain(r, w, rules),
        );
        return;
      }
      drain(r, w, rules);
      try {
        takeUp(r, w, rules);
      } catch (e) {
        if (rules.tellsAfterRaise) each({ error: e }, () => drain(r, w, rules));
        throw e;
      }
      drain(r, w, rules);
    } catch (e) {
      if (!rules.swallows) throw e;
    } finally {
      wake(r, rules);
    }
  });
};

/** The driver's run, or without one the effect that flushes, run when something woke it. */
const tick = (r: Replica, w: World, rules: Rules): void => {
  // without a driver one that is not due is no call
  if (r.deferred && !r.tickDue) return;
  r.tickDue = false;
  during(r, w, rules, () => flush(r, w, rules), true);
};

/** A receive opens: the own write until nothing is pending; the clock observes; and again. */
const opening = (
  r: Replica,
  w: World,
  rules: Rules,
  stamps: readonly number[],
): void => {
  let gaveUp = false;
  const once = (): void => {
    if (gaveUp) return;
    try {
      quiet(r, w, rules);
    } catch (e) {
      if (rules.whilePending !== 'receive') throw e;
      gaveUp = true;
    }
  };
  once();
  const from = readGuarded(r, w, rules);
  askedWrite(
    r,
    w,
    rules,
    from,
    attempt(() => asked(r, w, 'observe')),
  );
  if (!rules.noObserve) r.clock = Math.max(r.clock, ...stamps);
  once();
};

const receive = (r: Replica, w: World, rules: Rules, env: Env): void => {
  if (r.dead) return;
  if (r.asked) refuse(w, new Refused('receive'));
  refuseIfStopped(r, rules);
  if (env.origin === r.me || covers(r, env)) return;
  entered(r, () => {
    const outermost = r.busy === 0;
    r.busy++;
    try {
      try {
        opening(r, w, rules, [env.stamp]);
        for (const [p, last] of r.seen.last)
          if (
            last !== 'replica' &&
            !last.stamped &&
            !last.over &&
            r.doc[p] === last.value &&
            r.baseline[p] !== last.value
          )
            fault(r, 'pending-foreign', `${env.id} over ${p}=${last.value}`);
        const undo: Undo = [];
        const before = readGuarded(r, w, rules);
        let late: Thrown | undefined;
        let base = r.baseline;
        let changed: string[] = [];
        try {
          changed = foldEnv(r, env, w, 'fold', undo);
          if (readDoc(r, w) !== before) refuse(w, new Wrote());
          if (changed.length) {
            const shown = Object.fromEntries(
              changed.map((p) => [p, (r.cells.get(p) as Cell).shown]),
            );
            const next = { ...r.doc, ...shown };
            base = r.baseline === before ? next : { ...r.baseline, ...shown };
            late = setInStep(r, w, rules, next, base, new Set());
          }
        } catch (error) {
          undoAll(undo);
          askedWrite(r, w, rules, before, { error });
        }
        settledTakes(r, rules, changed);
        r.numbers.set(env.origin, env.version);
        r.seen.taken.push(env);
        const after = attempt(() =>
          each(late, () => moveBaseline(r, base, w, 'behind-base')),
        );
        const raised = rules.askedStays ? after : lateWrite(r, w, rules, after);
        if (raised) throw raised.error;
      } finally {
        r.busy--;
      }
      if (
        outermost &&
        (!r.deferred || (rules.receiveTells && r.scopes.length))
      ) {
        if (rules.tells === 'aside' && r.scopes.length) settling(r, w, rules);
        else drain(r, w, rules);
      }
    } finally {
      if (outermost) wake(r, rules);
    }
  });
};

/**
 * A call that writes opens: the pending write is taken up until nothing is pending, and nobody
 * is told. As it is today: one take-up, told at once.
 */
const openCall = (
  r: Replica,
  w: World,
  rules: Rules,
  kind: 'emit' | 'seed' | 'scope',
): void => {
  try {
    if (rules.tells === 'inside' || rules.opensOnce) {
      takeUp(r, w, rules);
      if (rules.tells === 'inside') drain(r, w, rules);
    } else quiet(r, w, rules);
  } catch (e) {
    if (rules.whilePending !== kind) throw e;
  }
};

/**
 * The frame of a call that tells last: nobody is told inside it. When the outermost one has
 * done its work with no raise, everything queued is told: inside a scope's body, as a settling
 * tells.
 */
const framed = (r: Replica, w: World, rules: Rules, work: () => void): void => {
  entered(r, () => {
    const outermost = r.frames === 0;
    r.frames++;
    try {
      try {
        work();
      } finally {
        r.frames--;
      }
      if (outermost && rules.tells !== 'inside' && !rules.leavesTelling) {
        if (rules.tells === 'aside' && r.scopes.length) settling(r, w, rules);
        else drain(r, w, rules);
      }
    } finally {
      if (outermost) wake(r, rules);
    }
  });
};

/** An emission of ops: the replica sets the document itself. */
const emit = (
  r: Replica,
  w: World,
  rules: Rules,
  path: string,
  value: number,
  bump: boolean,
): void => {
  if (r.dead) return;
  if (r.asked) refuse(w, new Refused('emitOps'));
  refuseIfStopped(r, rules);
  refuseOverLeft(r, w, rules);
  framed(r, w, rules, () => {
    try {
      openCall(r, w, rules, 'emit');
    } catch (e) {
      if (!rules.emitGivesUp) throw e;
      return;
    }
    if (rules.emitShowsFirst) r.doc = { ...r.doc, [path]: value };
    const pre = r.baseline;
    const from = readGuarded(r, w, rules);
    // rule 6: in a scope an emission is a take-up under the scope's conditions
    const goesBack = (error: unknown): void => {
      if (!wroteSince(r, w, rules, from)) return;
      r.seen.wroteInTake++;
      if (!back(r, w, rules, from)) stopOverRefused(r, w, rules, error);
      if (!rules.bodyGoesOn) stopScope(r, w, rules, error);
    };
    const cond: Cond = { ...r.cond, bump: r.cond.bump || bump };
    const undo: Undo = [];
    const notes: [FaultKind, string][] = [];
    let env: Env;
    let got: ReturnType<typeof stepOwn>;
    try {
      env = mint(r, w, rules, [[path, value]], cond, from, notes);
      got = stepOwn(r, w, rules, env, pre, undo);
    } catch (e) {
      undoAll(undo);
      goesBack(e);
      throw e;
    }
    kept(r, rules, env, notes);
    const raised = lateWrite(
      r,
      w,
      rules,
      finish(r, w, rules, env, got.late, () =>
        moveBaseline(r, got.rebase(pre), w, 'behind-own'),
      ),
    );
    if (raised) {
      noteRaisedTake(r);
      throw raised.error;
    }
    if (rules.tells === 'inside') drain(r, w, rules);
  });
};

/** Notes that what `doc` shows over `from` is left there, and nothing of it is sent. */
const noteShown = (r: Replica, from: Doc, doc: Doc): void => {
  for (const p of diffPaths(from, doc)) {
    const written = r.seen.written.get(doc[p] as number);
    if (!written || written.stamped || written.shown || written.waited)
      continue;
    written.shown = true;
    if (!written.byApp) continue;
    // only one it made while it could not be known what the document shows
    if (written.unsure && !r.holds) r.seen.tookBack++;
    else fault(r, 'taken-away', `${p}=${written.value}`);
  }
};

/** Sets what is left, with what waits kept. Nothing is when `base` is right and nothing waits. */
const leave = (r: Replica, next: Left, base?: Doc): void => {
  const waits = r.left?.waits;
  r.left = next.settled === base && !waits ? undefined : { ...next, waits };
};

/** What is shown is left there: the baseline moves to it. */
const leaveShown = (r: Replica, w: World, rules: Rules, shown: Doc): void => {
  r.fresh = true;
  if (!rules.forgetsSettled)
    leave(r, { settled: r.left?.settled ?? r.baseline });
  noteShown(r, r.baseline, shown);
  const late = attempt(() => moveBaseline(r, shown, w, 'behind-base'));
  if (late) r.seen.forgiven.add(late.error);
};

/** It is not known what is shown: one of `either`, or, `blind`, what no read has seen. */
const leaveUnread = (
  r: Replica,
  either: readonly Shown[],
  blind = false,
): void => {
  r.fresh = true;
  r.seen.unread++;
  leave(r, { settled: r.left?.settled ?? r.baseline, either, blind });
  // the record does know it: what a scope wrote is left there, or it went back
  for (const x of r.seen.written.values()) {
    if (x.stamped || x.over || x.back) continue;
    if (!x.scope && !x.inTake && x.by !== 'emit') continue;
    if (r.doc[x.path] === x.value) x.shown = true;
    else x.back = true;
  }
};

/**
 * Finds out what a document shows that could not be read. Only what is in none of those it may show
 * is a write that waits, and not even that when it may show what no read has seen. It raises while
 * the document cannot be read, so whoever would take a write up sends nothing.
 */
const settleLeft = (
  r: Replica,
  w: World,
  rules: Rules,
  read: () => Doc = () => readDoc(r, w),
): void => {
  if (!r.left?.either) return;
  const { settled, either, blind } = r.left;
  const shown = read();
  const known = either.find(({ root }) => root === shown)?.base;
  const surest = (): Doc =>
    Object.fromEntries(
      Object.keys(shown).map((p) => [
        p,
        (either.find(({ base }) => base[p] === shown[p]) ?? either[0]).base[p],
      ]),
    );
  const isUnseen = !known && blind && !rules.blindIsKnown;
  const base = known ?? (isUnseen ? shown : surest());
  leave(r, { settled }, base);
  noteShown(r, settled, base);
  // what waited there, and was written over before the document was left
  for (const { root } of either)
    noteShown(
      r,
      shown,
      Object.fromEntries(
        Object.entries(root).filter(
          ([p]) => p in shown && shown[p] !== base[p],
        ),
      ),
    );
  const late = attempt(() => moveBaseline(r, base, w, 'behind-base'));
  if (late) r.seen.forgiven.add(late.error);
};

/** Something is pending, or may be: a document that cannot be read counts as pending. */
const mayWait = (r: Replica, w: World, rules: Rules): boolean => {
  if (r.left?.either) {
    const unread = attempt(() => settleLeft(r, w, rules));
    if (unread) {
      r.seen.forgiven.add(unread.error);
      return true;
    }
  }
  const isLater = rules.waitsForDocument || rules.waitsForFlush;
  return (!isLater && !!r.left?.waits) || waits(r);
};

/**
 * Whether the document shows `root`: then the baseline is `base` again. With `was`, the document
 * before the set, it is enough that nothing that was to go is still shown.
 */
const holds = (
  r: Replica,
  w: World,
  rules: Rules,
  { root, base }: Shown,
  was?: Doc,
): boolean => {
  const now = readOr(r, w);
  if (!now) return false;
  const differs = diffPaths(root, now);
  if (
    differs.length &&
    (!was || rules.tryWhole || differs.some((p) => now[p] === was[p]))
  )
    return false;
  const next = !differs.length && root === base ? now : base;
  if (r.left && was && r.left.settled === base) r.left = undefined;
  else if (r.left) leave(r, { settled: r.left.settled }, base);
  const late = attempt(() => moveBaseline(r, next, w, 'behind-base'));
  if (late) r.seen.forgiven.add(late.error);
  return !!was || r.doc === now;
};

/**
 * Sets the document back, and says whether it did. A raise in here never stands: a set back follows a
 * raise. When it did not hold, all that is shown is left there. A watcher may write as the baseline
 * moves, so the document is asked again, five times at most.
 */
const goBack = (
  r: Replica,
  w: World,
  rules: Rules,
  to: Shown,
  read?: Doc,
): boolean => {
  if (r.dead && !rules.backOnEnded) return true;
  const { seen } = r;
  if (holds(r, w, rules, to)) return true;
  const before = readOr(r, w);
  seen.wentBack++;
  try {
    const late = setDoc(r, to.root, w, rules, new Set(), seen.values);
    if (late) seen.forgiven.add(late.error);
    if (rules.trustsSet || rules.askedWaits) return true;
    if (r.doc !== to.root) seen.writtenOver++;
  } catch (error) {
    seen.forgiven.add(error);
    seen.refusedBack++;
  }
  if (rules.askedWaits && read) {
    noteShown(r, r.baseline, read);
    attempt(() => moveBaseline(r, read, w, 'behind-base'));
  }
  let wasRead = false;
  for (
    let moved = 0;
    moved < 5 && !rules.askedWaits && !rules.backRefusedPends;
    moved++
  ) {
    const shown = readOr(r, w);
    if (!shown && rules.trustsUnread) return true;
    if (!shown) continue;
    if (holds(r, w, rules, to)) return true;
    wasRead = true;
    leaveShown(r, w, rules, shown);
    if (rules.movesOnce || r.doc === shown) break;
  }
  if (!wasRead && !rules.askedWaits && !rules.backRefusedPends)
    leaveUnread(
      r,
      [
        { root: to.root, base: to.root },
        ...(before ? [{ root: before, base: before }] : (r.left?.either ?? [])),
      ],
      !before,
    );
  for (const scopes of [...seen.aside, r.scopes]) {
    const frame = scopes.at(-1);
    if (frame) seen.over.add(frame);
  }
  return false;
};

/** A write that is shown and pending. */
const stillThere = (r: Replica, x: Written): boolean =>
  !x.stamped && r.doc[x.path] === x.value && r.baseline[x.path] !== x.value;

/** Rule 6: the document goes back to the baseline, and what is answered is whether it did. */
const back = (r: Replica, w: World, rules: Rules, read?: Doc): boolean => {
  const base = r.baseline;
  let root = base;
  if (rules.keepsOnTop && read)
    for (const p of diffPaths(read, r.doc)) root = { ...root, [p]: r.doc[p] };
  return goBack(r, w, rules, { root, base }, read);
};

/**
 * What waited as a scope stopped, `root` over `base`, is kept as it was then. It is not looked for in
 * the document: the body may have written over it.
 */
const keepWaiting = (r: Replica, { root, base }: Shown): void => {
  if (!r.left || root === base) return;
  const { waits } = r.left;
  const paths = diffPaths(base, root);
  for (const p of paths) {
    const x = r.seen.written.get(root[p] as number);
    if (x && !x.stamped && (x.scope || x.inTake))
      fault(r, 'body-waits', `${p}=${x.value}`);
  }
  const top = Object.fromEntries(paths.map((p) => [p, root[p]]));
  r.left = {
    ...r.left,
    waits: waits
      ? { root: { ...waits.root, ...top }, base: waits.base }
      : { root, base },
  };
};

/**
 * Rule 5: a stopped scope goes back to the document as it was when it stopped. What that shows over
 * its baseline is no write of the body: it waited, and still waits.
 */
const backStopped = (
  r: Replica,
  w: World,
  rules: Rules,
  { at }: Stop,
): boolean => {
  const base = r.baseline;
  const held = goBack(
    r,
    w,
    rules,
    rules.backToBaseline ? { root: base, base } : at,
  );
  if (held || r.dead) return held;
  for (const p of diffPaths(at.base, at.root)) {
    const x = r.seen.written.get(at.root[p] as number);
    if (x?.waited && !x.stamped) r.seen.stillWaits++;
  }
  if (!rules.forgetsWaiting)
    keepWaiting(r, rules.bodyStillWaits ? { ...at, root: r.doc } : at);
  return held;
};

/**
 * Rule 10: tries once more to set the document to what it should show, with the writes of the app
 * since on top. What raises in it is thrown by nobody. It held when nothing that was left is still
 * shown; else that stays left.
 */
const setRight = (r: Replica, w: World, rules: Rules, isTick = false): void => {
  if (!r.left || r.opened || r.asked || r.dead || rules.neverTries) return;
  r.fresh = false;
  const from = w.raises.length;
  attempt(() => {
    settleLeft(r, w, rules);
    if (!r.left) return;
    const { settled, afterTick, waits } = r.left;
    const owed = { ...settled };
    if (waits)
      for (const p of diffPaths(waits.base, waits.root))
        owed[p] = waits.root[p];
    const base = r.baseline;
    const shown = readDoc(r, w);
    if (isTick && afterTick === shown && !rules.neverSkips) {
      // the last tick's try may have woken this one, and no other
      if (!rules.skipsForGood) r.left = { ...r.left, afterTick: undefined };
      return;
    }
    const writes = rules.tryDropsPending ? [] : diffPaths(base, shown);
    const over = (doc: Doc, top: Doc): Doc => ({
      ...doc,
      ...Object.fromEntries(writes.map((p) => [p, top[p]])),
    });
    const to = { root: over(owed, shown), base: settled };
    const held = (): boolean => {
      if (!holds(r, w, rules, to, shown)) return false;
      r.seen.setRight++;
      return true;
    };
    if (held()) return;
    attempt(() => setDoc(r, to.root, w, rules, new Set()));
    const now = readOr(r, w);
    if (!now) {
      leave(r, {
        settled,
        either: [
          { root: to.root, base: owed },
          { root: shown, base },
        ],
      });
      return;
    }
    if (now !== shown) {
      if (held()) return;
      // written by code that is only asked: only the app's writes stay pending
      const left = over(now, base);
      noteShown(r, base, left);
      moveBaseline(r, left, w, 'behind-base');
    }
    leave(r, { settled, afterTick: isTick ? now : undefined });
  });
  for (const { error } of w.raises.slice(from)) r.seen.forgiven.add(error);
};

/** Runs one call: what is left shown is tried again first, and once more when this one left it. */
const during = (
  r: Replica,
  w: World,
  rules: Rules,
  run: () => void,
  isTick = false,
): void => {
  setRight(r, w, rules, isTick);
  r.depth++;
  try {
    run();
  } finally {
    r.depth--;
    if (!r.depth) r.stoppedAt = undefined;
    if (!r.depth && r.fresh && !rules.triesLater) setRight(r, w, rules);
  }
};

/** Rule 10: what is written under conditions, or emitted, may not carry what is left shown. */
const refuseOverLeft = (r: Replica, w: World, rules: Rules): void => {
  if (r.left && !rules.opensOverLeft) refuse(w, new StillShown());
};

/** The conditions of a scope, from those in force outside it. */
const condOf = (r: Replica, change: Partial<Cond>): Cond =>
  change.frontier !== undefined
    ? { bump: r.cond.bump, frontier: change.frontier, since: r.arrivals }
    : { ...r.cond, bump: true };

/** The body of a scope under its conditions, and the take-up it closes with, or its set back. */
const underScope = (
  r: Replica,
  w: World,
  rules: Rules,
  change: Partial<Cond>,
  fn: () => void,
): void => {
  const outer = r.cond;
  const scopes = r.scopes;
  const frame: Frame = {};
  r.cond = condOf(r, change);
  scopes.push(frame);
  r.opened++;
  let failed: Thrown | undefined;
  try {
    fn();
  } catch (error) {
    failed = { error };
  }
  const stop = frame.stopped;
  const take: Take = { closing: true };
  try {
    if (!stop) {
      takeUp(r, w, rules, take);
      if (rules.tells === 'inside') drain(r, w, rules);
    } else if (!r.dead || rules.backOnEnded)
      take.refused = !backStopped(r, w, rules, stop);
  } catch (error) {
    failed ??= { error };
    if (take.early && !take.back && rules.scope === 'back')
      take.refused = !back(r, w, rules, take.read);
  } finally {
    r.cond = outer;
    scopes.pop();
    r.opened--;
    // what stopped this scope may still wait: the one around it is not to take it up either
    const around = scopes.at(-1);
    if (around && r.seen.over.has(frame)) r.seen.over.add(around);
    if (stop && !rules.innerStopForgotten)
      r.stoppedAt = { at: stop.at, changes: r.changes };
    if (stop && around && !rules.stopStaysInside) {
      around.stopped = { ...stop, at: stopsAt(r, w, rules) };
      noteWaiting(r, around.stopped.at);
      r.seen.stopped++;
    }
    if (rules.stopHandedOut) r.stoppedAt = undefined;
    const first = stop ? { error: stop.first } : failed;
    if (
      first &&
      !r.dead &&
      (take.refused || rules.askedWaits) &&
      !rules.refusedStaysInside
    )
      stopOverRefused(r, w, rules, first.error);
  }
  if (failed && rules.bodyRaiseWins) throw failed.error;
  if (stop && !(r.dead && rules.stopEndsWithReplica)) throw stop.first;
  if (failed) throw failed.error;
};

/**
 * A scope: `fn` runs under a bump or a frontier, and what it wrote is taken up under it. It
 * opens with a settling, so that nothing waits untold and nothing is pending as its conditions
 * begin; a raise in the opening ends the call. It closes with a take-up under its conditions,
 * and tells once they have ended.
 */
const within = (
  r: Replica,
  w: World,
  rules: Rules,
  name: string,
  change: Partial<Cond>,
  fn: () => void,
): void => {
  if (r.dead) {
    r.seen.bodiesEnded++;
    fn();
    return;
  }
  if (r.asked) refuse(w, new Refused(name));
  refuseIfStopped(r, rules);
  refuseOverLeft(r, w, rules);
  if (rules.tells !== 'aside') {
    withinFramed(r, w, rules, change, fn);
    return;
  }
  entered(r, () => {
    try {
      try {
        quiet(r, w, rules);
        if (!rules.opensUntold) tellAside(r, w, rules);
        if (!r.dead) {
          setRight(r, w, rules);
          refuseOverLeft(r, w, rules);
        }
        // a subscriber opens this scope, and the write it is told of has met a raise: what is
        // queued behind that write waits, so nothing may be stamped here
        const kept = [...r.raisedIn.values()].at(-1);
        if (
          kept &&
          !r.dead &&
          !rules.opensPastRaise &&
          r.queue.some((e) => !r.telling.has(e))
        ) {
          r.seen.leftUntold++;
          if (rules.usesUpKept) r.raisedIn.clear();
          throw kept.error;
        }
      } catch (e) {
        if (rules.whilePending !== 'scope') {
          r.seen.notOpened++;
          throw e;
        }
      }
      // a subscriber ended the replica as the scope opened: the body is the app's, and runs
      if (r.dead) {
        r.seen.bodiesEnded++;
        fn();
        return;
      }
      underScope(r, w, rules, change, fn);
      // the conditions have ended, and a call that raised tells nobody
      if (r.scopes.length && rules.innerTellsNobody) quiet(r, w, rules);
      else if (r.scopes.length) settling(r, w, rules);
      else drain(r, w, rules);
    } finally {
      wake(r, rules);
    }
  });
};

/** A scope that tells last, and one as it is today. */
const withinFramed = (
  r: Replica,
  w: World,
  rules: Rules,
  change: Partial<Cond>,
  fn: () => void,
): void => {
  framed(r, w, rules, () => {
    // what is pending as the scope opens was not written in it: all of it goes out first
    openCall(r, w, rules, 'scope');
    underScope(r, w, rules, change, fn);
  });
};

/**
 * A seed: the registers are reset and hold the whole document as one own write. What waited as a scope
 * stopped is in it where it is shown. Sent before it, it could differ from it.
 */
const seed = (r: Replica, w: World, rules: Rules): void => {
  if (r.dead) return;
  if (r.asked) refuse(w, new Refused('seed'));
  refuseIfStopped(r, rules);
  const waits = rules.seedSendsWaiting ? undefined : r.left?.waits;
  if (waits) r.left = { ...r.left, waits: undefined } as Left;
  r.seen.dropped = waits;
  try {
    makeSeed(r, w, rules);
  } catch (e) {
    if (r.left && waits && !rules.seedLosesWaiting) {
      // but for what a pending write replaced since
      const { settled } = r.left;
      const root = { ...waits.root };
      for (const p of diffPaths(waits.base, root))
        if (settled[p] !== waits.base[p] && !rules.seedGivesAllBack)
          root[p] = waits.base[p];
      const isAny = diffPaths(waits.base, root).length > 0;
      r.left = { ...r.left, waits: isAny ? { ...waits, root } : undefined };
    }
    throw e;
  } finally {
    r.seen.dropped = undefined;
  }
};
const makeSeed = (r: Replica, w: World, rules: Rules): void => {
  framed(r, w, rules, () => {
    openCall(r, w, rules, 'seed');
    const version = nextVersion(r, w, rules);
    const before = {
      cells: r.cells,
      arrived: r.arrived,
      floors: r.floors,
      recent: r.recent,
    };
    const reset = (): void => {
      r.cells = new Map();
      r.arrived = new Map();
      r.floors = new Map();
      r.recent = [];
    };
    const today = rules.seed === 'today';
    if (today) reset();
    const root = readGuarded(r, w, rules);
    askedWrite(
      r,
      w,
      rules,
      root,
      attempt(() => asked(r, w, 'next')),
    );
    r.clock += 1;
    const env: Env = {
      id: `${r.me}${version}`,
      origin: r.me,
      version,
      stamp: r.clock,
      seed: true,
      ops: Object.keys(root)
        .filter((path) => root[path] !== undefined)
        .sort()
        .map((path) => ({
          path,
          value: root[path] as number,
          cites: [],
          epoch: 0,
        })),
    };
    if (today) {
      r.numbers.set(r.me, version);
      foldEnv(r, env, w, 'own-fold', null);
    } else {
      reset();
      r.seen.cellsBefore = before.cells;
      try {
        foldEnv(r, env, w, 'own-fold', null);
        askedWrite(r, w, rules, root);
      } catch (error) {
        ({
          cells: r.cells,
          arrived: r.arrived,
          floors: r.floors,
          recent: r.recent,
        } = before);
        askedWrite(r, w, rules, root, { error });
      } finally {
        r.seen.cellsBefore = undefined;
      }
    }
    for (const x of r.seen.waited) {
      if (x.stamped || r.seen.dropped?.root[x.path] !== x.value) continue;
      x.gone = 'seed';
      x.shown = root[x.path] === x.value;
    }
    kept(r, rules, env, []);
    const told = finish(r, w, rules, env, undefined);
    const raised = rules.askedStays ? told : lateWrite(r, w, rules, told);
    if (raised) {
      noteRaisedTake(r);
      throw raised.error;
    }
    if (rules.tells === 'inside') drain(r, w, rules);
  });
};

type Tail = {
  readonly envs: readonly Env[];
  readonly highWater: number;
  readonly floors: readonly (readonly [string, number])[];
  readonly clockHigh: number;
};

/** A tail of own writes from an earlier life, put back into the registers. */
const restore = (r: Replica, w: World, rules: Rules, tail: Tail): void => {
  if (r.dead) return;
  if (r.asked) refuse(w, new Refused('restore'));
  refuseIfStopped(r, rules);
  const open = rules.restoresAsTold ? r.scopes.length : r.opened;
  if (open && !rules.restoresInBody) refuse(w, new Refused('restore'));
  // the tail leaves room for one more write, or nothing of it is taken and the replica lives
  numberAfter(
    w,
    rules,
    Math.max(tail.highWater, ...tail.envs.map((e) => e.version)),
  );
  const shownOf = (paths: Iterable<string>): Doc =>
    Object.fromEntries([...paths].map((p) => [p, r.cells.get(p)?.shown]));
  entered(r, () => {
    try {
      if (rules.restore === 'today') {
        for (const [p, e] of tail.floors) raiseTo(r.floors, p, e, null);
        asked(r, w, 'observe');
        r.clock = Math.max(r.clock, tail.clockHigh);
        for (const env of tail.envs) {
          asked(r, w, 'observe');
          r.clock = Math.max(r.clock, env.stamp);
          const changed = foldEnv(r, env, w, 'own-fold', null);
          if (changed.length) {
            // a pending write is taken up, and told, before the document is set
            takeUp(r, w, rules);
            drain(r, w, rules);
            const late = setDoc(
              r,
              { ...r.doc, ...shownOf(changed) },
              w,
              rules,
              new Set(),
            );
            // a watcher that raises leaves the baseline behind
            if (late) throw late.error;
            moveBaseline(r, r.doc, w, 'behind-base');
          }
          r.recent.push(env);
          raiseTo(r.numbers, env.origin, env.version, null);
        }
        raiseTo(r.numbers, r.me, tail.highWater, null);
        return;
      }
      r.busy++;
      let took = false;
      let raised: Thrown | undefined;
      try {
        const stamps = [tail.clockHigh, ...tail.envs.map((e) => e.stamp)];
        if (rules.restore === 'first') opening(r, w, rules, stamps);
        else {
          asked(r, w, 'observe');
          if (!rules.restoreNoClock) r.clock = Math.max(r.clock, ...stamps);
        }
        const undo: Undo = [];
        const before = readDoc(r, w);
        if (!rules.restoreAsksNot) settleLeft(r, w, rules, () => before);
        let late: Thrown | undefined;
        let base = r.baseline;
        try {
          for (const [p, e] of tail.floors) raiseTo(r.floors, p, e, undo);
          const changed = new Set<string>();
          for (const env of tail.envs)
            for (const p of foldEnv(r, env, w, 'own-fold', undo))
              changed.add(p);
          if (readDoc(r, w) !== before) refuse(w, new Wrote());
          if (changed.size) {
            const shown = shownOf(changed);
            base = { ...r.baseline, ...shown };
            // what is pending stays on top
            let next = r.doc;
            for (const p of changed)
              if (r.doc[p] === r.baseline[p] && r.doc[p] !== shown[p])
                next = { ...next, [p]: shown[p] };
            if (next !== r.doc)
              late = setInStep(r, w, rules, next, base, new Set());
          }
          settledTakes(r, rules, [...changed]);
        } catch (e) {
          undoAll(undo);
          throw e;
        }
        took = true;
        for (const env of tail.envs)
          raiseTo(r.numbers, env.origin, env.version, null);
        raiseTo(r.numbers, r.me, tail.highWater, null);
        r.recent.push(...tail.envs);
        each(late, () => moveBaseline(r, base, w, 'behind-base'));
      } catch (error) {
        raised = { error };
      } finally {
        r.busy--;
      }
      if (!raised) return;
      // rule 8: a restore that took nothing ends the replica, as a destroy does. What is queued
      // is told, and the restore's raise is the first of all, so the one thrown
      if (rules.restore === 'step' && !took) {
        r.dead = rules.restoreQueue !== 'alive';
        for (
          let turns = r.queue.length + 1;
          r.queue.length && turns > 0 && rules.restoreQueue !== 'untold';
          turns--
        )
          attempt(() => drain(r, w, rules, true));
        r.dead = true;
      }
      throw raised.error;
    } finally {
      wake(r, rules);
    }
  });
};

const destroy = (r: Replica, w: World, rules: Rules): void => {
  if (r.dead) return;
  if (r.asked) refuse(w, new Refused('destroy'));
  entered(r, () => {
    if (rules.destroy === 'today') {
      try {
        drain(r, w, rules, true);
      } catch (e) {
        wake(r, rules);
        throw e;
      }
      r.dead = true;
      return;
    }
    // the replica has ended for every call but this telling: what a subscriber calls does nothing
    r.dead = true;
    let first: Thrown | undefined;
    for (let turns = r.queue.length + 1; r.queue.length && turns > 0; turns--) {
      try {
        drain(r, w, rules, true);
      } catch (error) {
        first ??= { error };
      }
    }
    if (first) throw first.error;
  });
};

// ── the harness ─────────────────────────────────────────────────────────────

type Act =
  | { readonly t: 'write'; readonly path: string }
  | { readonly t: 'flush' }
  | { readonly t: 'tick' }
  | { readonly t: 'receive'; readonly env: Env }
  | { readonly t: 'emit'; readonly path: string; readonly bump?: boolean }
  | { readonly t: 'capture' }
  | {
      readonly t: 'override' | 'commit';
      readonly body: readonly Act[];
      /** The body goes on after a call in it raised. */
      readonly guarded?: boolean;
    }
  | { readonly t: 'seed' }
  | { readonly t: 'restore'; readonly tail: Tail }
  | { readonly t: 'destroy' };

const W = (path: string): Act => ({ t: 'write', path });
const F: Act = { t: 'flush' };
const T: Act = { t: 'tick' };
const R = (env: Env): Act => ({ t: 'receive', env });
const E = (path: string, bump = false): Act => ({ t: 'emit', path, bump });
const CAP: Act = { t: 'capture' };
const O = (...body: Act[]): Act => ({ t: 'override', body });
const Og = (...body: Act[]): Act => ({ t: 'override', body, guarded: true });
const C = (...body: Act[]): Act => ({ t: 'commit', body });
const Cg = (...body: Act[]): Act => ({ t: 'commit', body, guarded: true });
const SEED: Act = { t: 'seed' };
const DESTROY: Act = { t: 'destroy' };
/** A tail of one own write of an earlier life, at a path no script writes otherwise. */
const RESTORE: Act = {
  t: 'restore',
  tail: {
    envs: [
      {
        id: 't1',
        origin: 'm',
        version: 1,
        stamp: 1000,
        ops: [{ path: 'c', value: 7001, cites: [], epoch: 0 }],
      },
    ],
    highWater: 1,
    floors: [],
    clockHigh: 1000,
  },
};

/** An envelope of a peer: it cites nothing, so it stands beside whatever the replica holds. */
const peer = (
  origin: string,
  version: number,
  path: string,
  epoch = 0,
): Env => ({
  id: `${origin}${version}`,
  origin,
  version,
  stamp: (origin === 'q' ? 100 : 500) * version,
  ops: [
    {
      path,
      value: (origin === 'q' ? 9000 : 8000) + version,
      cites: [],
      epoch,
    },
  ],
});
const q = (version: number, path: string, epoch = 0): Env =>
  peer('q', version, path, epoch);

const attempt = (run: () => void): Thrown | undefined => {
  try {
    run();
  } catch (error) {
    return { error };
  }
  return undefined;
};

/**
 * W6: a call of the replica's throws the first raise it did not forgive; the first raise about
 * each write is thrown by some call; and what asked code raised is thrown by some call or came
 * behind a raise that was. `nested`: the call is made by a subscriber, and a raise kept for the
 * call that began a telling is not this one's. `mayEnd`: a destroy or a restore: when it ended
 * the replica, it told every write and threw the first raise, and nobody owes the others.
 */
const api = (
  r: Replica,
  w: World,
  run: () => void,
  nested = false,
  mayEnd = false,
): void => {
  const seen = r.seen;
  const from = w.raises.length;
  const told = seen.toldRaised.length;
  const alive = !r.dead;
  const thrown = attempt(run);
  if (thrown) seen.thrown.add(thrown.error);
  const mine = w.raises
    .slice(from)
    .filter((x) => !seen.forgiven.has(x.error) && !seen.behind.has(x.error));
  const first = mine.find(
    (x) => !nested || !seen.passedUp.has(x.error) || x.error === thrown?.error,
  );
  if (first && thrown?.error !== first.error)
    fault(r, 'first-raise', `${first.kind}@${first.at}`);
  if (thrown) {
    const heard = mine.findIndex((x) => x.error === thrown.error);
    if (heard >= 0)
      for (const x of mine.slice(heard + 1)) {
        seen.behind.add(x.error);
        if (mayEnd && alive && r.dead) seen.ending.add(x.error);
      }
  }
  const raised = seen.toldRaised
    .slice(told)
    .filter((x) => !seen.forgiven.has(x.error));
  if (!nested) {
    const about = new Set<string>();
    for (const x of raised) {
      if (about.has(x.about)) continue;
      about.add(x.about);
      if (!seen.thrown.has(x.error) && !seen.ending.has(x.error))
        fault(r, 'swallowed', `what a subscriber raised about ${x.about}`);
    }
    for (const x of w.raises.slice(from))
      if (
        x.kind !== 'send' &&
        ![seen.thrown, seen.behind, seen.forgiven].some((s) => s.has(x.error))
      )
        fault(r, 'swallowed', `${x.kind}@${x.at}`);
  }
  if (thrown) throw thrown.error;
};

/** What a call that writes owes: when it returned it did its work, and a subscriber's raise did not keep it from it. */
const owes = (
  r: Replica,
  what: string,
  alive: boolean,
  threw: Thrown | undefined,
  done: boolean,
  mayCancel = false,
): void => {
  if (!alive || done) return;
  if (!threw) fault(r, 'undone', `${what}: the call returned`);
  else if (
    !mayCancel &&
    threw.error instanceof Raised &&
    threw.error.kind === 'send'
  )
    fault(r, 'cancelled', `${what}: a subscriber raised`);
};

/** A restored tail is held: it was told in the earlier life. */
const noteTail = (seen: Seen, tail: Tail): void => {
  seen.given.push(...tail.envs);
  seen.taken.push(...tail.envs);
  for (const [p, e] of tail.floors) seen.givenFloors.set(p, e);
  seen.ownHigh = Math.max(seen.ownHigh, tail.highWater);
};

/** W10: what is pending as the replica ends is shown and never sent. */
const endsUnsent = (r: Replica): void => {
  for (const x of r.seen.written.values()) if (!x.stamped) x.over = true;
};

/** Rule 5: inside a body a call that tells and returned has left nothing untold. */
const toldInBody = (r: Replica, rules: Rules, act: Act): void => {
  if (rules.tells !== 'aside' || r.dead) return;
  if (['write', 'capture', 'restore', 'destroy'].includes(act.t)) return;
  // without a driver a receive tells nobody
  if (act.t === 'receive' && r.deferred) return;
  // a stopped scope refused the tick that was due: one that is not due is no call
  if (act.t === 'tick' && r.scopes.at(-1)?.stopped) return;
  // rule 4: behind a write that has met a raise, and is still being told, the others wait
  if (
    [...r.telling.keys()].some((e) =>
      r.seen.toldRaised.some((x) => x.about === e.id),
    )
  )
    return;
  if (r.queue.some((e) => !r.telling.has(e)))
    fault(r, 'untold', `after a ${act.t} in a scope's body`);
};

/** The raise is about a write that is still being told: the call that began that owes it. */
const stillOwed = (r: Replica, error: unknown): boolean =>
  r.seen.toldRaised.some(
    (x) =>
      x.error === error && [...r.telling.keys()].some((e) => e.id === x.about),
  );

const snapshotOf = (r: Replica): Map<string, Set<string>> =>
  new Map(
    [...r.cells].map(([p, c]) => [
      p,
      new Set([...c.sibs].map(([o, s]) => `${o}:${s.s}`)),
    ]),
  );

/**
 * Rule 7: what a seed's call sent before the seed, the seed holds too. A peer keeps an own write below
 * a seed that does not cite it.
 */
const seedApart = (r: Replica, sent: readonly Env[]): void => {
  const at = sent.findIndex((e) => e.seed);
  if (at < 1) return;
  const last = new Map(
    sent.slice(0, at).flatMap((e) => e.ops.map((op) => [op.path, op.value])),
  );
  for (const op of sent[at].ops)
    if (last.get(op.path) === op.value) last.delete(op.path);
  for (const [path, value] of last)
    fault(r, 'seed-apart', `${path}=${value} before ${sent[at].id}`);
};

const perform = (
  r: Replica,
  w: World,
  rules: Rules,
  act: Act,
  nested = false,
): void => {
  const seen = r.seen;
  const alive = !r.dead;
  switch (act.t) {
    case 'write':
      write(r, act.path);
      return;
    case 'flush':
      api(r, w, () => during(r, w, rules, () => flush(r, w, rules)), nested);
      return;
    case 'tick':
      api(r, w, () => tick(r, w, rules), nested);
      return;
    case 'receive': {
      const heard = (): number =>
        seen.called.reduce((n, envs) => n + envs.length, 0);
      const had = heard();
      try {
        api(
          r,
          w,
          () => during(r, w, rules, () => receive(r, w, rules, act.env)),
          nested,
        );
      } finally {
        if (r.deferred && heard() > had)
          fault(r, 'told-by-receive', act.env.id);
      }
      return;
    }
    case 'emit': {
      const top = topOpen(seen);
      const written = record(r, act.path, 'emit', {
        bump: top.cond.bump || act.bump === true,
        frontier: top.cond.frontier,
      });
      const threw = attempt(() =>
        api(
          r,
          w,
          () =>
            during(r, w, rules, () =>
              emit(r, w, rules, act.path, written.value, act.bump === true),
            ),
          nested,
        ),
      );
      owes(
        r,
        `an emission of ${act.path}`,
        alive,
        threw,
        written.stamped !== undefined,
      );
      if (!written.stamped) {
        if (r.doc[act.path] === written.value && !written.shown)
          fault(r, 'left', `${act.path}=${written.value} is shown, not held`);
        written.over = true;
      }
      if (threw) throw threw.error;
      return;
    }
    case 'capture':
      seen.frontier = r.arrivals;
      seen.frontiers.set(r.arrivals, snapshotOf(r));
      return;
    case 'override':
    case 'commit': {
      const top = topOpen(seen);
      if (act.t === 'commit' && seen.frontier === undefined) {
        seen.frontier = r.arrivals;
        seen.frontiers.set(r.arrivals, snapshotOf(r));
      }
      const change: Partial<Cond> =
        act.t === 'override' ? { bump: true } : { frontier: seen.frontier };
      const cond: Cond = {
        bump: top.cond.bump || change.bump === true,
        frontier: change.frontier ?? top.cond.frontier,
      };
      const id = ++seen.scopes;
      let ran = false;
      const threw = attempt(() =>
        api(
          r,
          w,
          () =>
            during(r, w, rules, () =>
              within(r, w, rules, act.t, change, () => {
                ran = true;
                // whatever was pending before the body is not written over inside it unseen
                seen.stretch++;
                seen.open.push({
                  cond,
                  id,
                  entry: act.t === 'commit' ? seen.own.length : top.entry,
                });
                try {
                  for (const inner of act.body) {
                    const from = w.raises.length;
                    const held = r.scopes.at(-1)?.stopped;
                    try {
                      perform(r, w, rules, inner);
                      toldInBody(r, rules, inner);
                    } catch (e) {
                      // rule 5: a stopped scope refuses with the raise that stopped it
                      if (held && !r.dead && e !== held.error)
                        fault(r, 'refused-other', `a ${inner.t}`);
                      if (!act.guarded || !expected(e)) throw e;
                      // the body goes on: what was raised in that call is no outer call's to throw,
                      // unless it stopped this scope (rule 5), which raises it at its end, or is
                      // kept for the call that began a telling (rule 4)
                      const stopped = r.scopes.at(-1)?.stopped?.first;
                      for (const { error } of w.raises.slice(from))
                        if (error !== stopped && !stillOwed(r, error))
                          seen.forgiven.add(error);
                    }
                  }
                } finally {
                  seen.open.pop();
                }
              }),
            ),
          nested,
        ),
      );
      // rule 5: a subscriber that raises as a scope opens ends the call
      owes(
        r,
        `the body of ${act.t} ${id}`,
        alive,
        threw,
        ran,
        rules.tells === 'aside',
      );
      // W10
      for (const x of seen.written.values()) {
        if (x.scope !== id || x.by === 'emit' || x.stamped) continue;
        const at = `${x.path}=${x.value}`;
        if (!threw && !r.dead && (!x.over || x.overAsked))
          fault(r, 'not-whole', `${at} was not sent, and the call returned`);
        if (!x.over && !x.back && !x.shown)
          fault(r, 'not-back', `${at} is neither sent nor taken back`);
      }
      if (threw) throw threw.error;
      return;
    }
    case 'seed': {
      const seeds = (): number => seen.own.filter((e) => e.seed).length;
      const had = seeds();
      const from = seen.own.length;
      const isScoped = underConditions(r);
      const threw = attempt(() =>
        api(r, w, () => during(r, w, rules, () => seed(r, w, rules)), nested),
      );
      owes(r, 'a seed', alive, threw, seeds() > had);
      if (!isScoped) seedApart(r, seen.own.slice(from));
      if (threw) throw threw.error;
      return;
    }
    case 'restore': {
      const threw = attempt(() =>
        api(
          r,
          w,
          () => during(r, w, rules, () => restore(r, w, rules, act.tail)),
          nested,
          true,
        ),
      );
      const { envs } = act.tail;
      if (alive && r.dead) endsUnsent(r);
      // a tail with no envelope shows nothing, so a raise says that nothing of it was taken
      else if (envs.length ? envs.every((e) => r.recent.includes(e)) : !threw)
        noteTail(seen, act.tail);
      if (threw) throw threw.error;
      return;
    }
    case 'destroy':
      try {
        api(r, w, () => destroy(r, w, rules), nested, true);
      } finally {
        if (!r.dead) fault(r, 'alive', 'destroy left the replica alive');
        else endsUnsent(r);
      }
      return;
  }
};

/** Checked after every call the harness makes at the top. */
const atRest = (r: Replica): void => {
  const seen = r.seen;
  if (
    r.asked ||
    r.busy ||
    r.frames ||
    r.scopes.length ||
    r.opened ||
    r.telling.size ||
    r.raisedIn.size ||
    r.tellingAgain ||
    r.cond.bump ||
    r.cond.frontier !== undefined ||
    seen.calls.length ||
    seen.open.length
  )
    fault(r, 'left-set', 'after a call');
  if (r.dead) return;
  // W11: the document without what waits, and without what is left shown, is what the registers say
  const settled = r.left?.settled ?? r.baseline;
  for (const p of new Set([...Object.keys(settled), ...r.cells.keys()]))
    if (settled[p] !== r.cells.get(p)?.shown) fault(r, 'settled', p);
  for (const [p, last] of seen.last) {
    if (last === 'replica') continue;
    if (
      !last.stamped &&
      !last.over &&
      !last.shown &&
      !(last.waited && (isGone(last) || isRemembered(r, last))) &&
      !(r.doc[p] === last.value && r.baseline[p] !== last.value)
    )
      fault(r, 'lost', `${p}=${last.value}`);
    if (last.stamped) {
      const own = r.cells.get(p)?.sibs.get(r.me);
      if (!own || own.s < last.stamped.stamp)
        fault(r, 'unheld', `${p}=${last.value}`);
    }
  }
  // W1: what waited as a scope stopped is sent or still waits
  for (const x of seen.waited) {
    if (x.stamped) continue;
    const what = `${x.path}=${x.value}`;
    const waits = stillThere(r, x) || isRemembered(r, x);
    if (isPassed(x) && waits) fault(r, 'came-back', what);
    if (!isGone(x) && !x.over && !waits) fault(r, 'forgotten', what);
  }
  const number = r.numbers.get(r.me) ?? 0;
  if (number !== seen.ownHigh)
    fault(r, 'number', `${number}, and ${seen.ownHigh} is the last one held`);
  // a peer's number is the last envelope of that peer the registers took
  const taken = new Map<string, number>();
  for (const e of seen.taken)
    if (e.origin !== r.me)
      taken.set(e.origin, Math.max(taken.get(e.origin) ?? 0, e.version));
  for (const o of new Set([...r.numbers.keys(), ...taken.keys()])) {
    if (o === r.me) continue;
    const has = r.numbers.get(o) ?? 0;
    if (has !== (taken.get(o) ?? 0))
      fault(
        r,
        'peer-number',
        `${o} is ${has}, and ${taken.get(o) ?? 0} was held`,
      );
  }
  const all = [...seen.given, ...seen.own].sort(
    (a, b) => a.version - b.version,
  );
  const stamps = new Set(all.map((e) => e.stamp));
  for (const [p, c] of r.cells) {
    const own = c.sibs.get(r.me);
    if (own && !stamps.has(own.s)) fault(r, 'half', p);
  }
  // a seed starts the floors and the recent list anew
  let seeded = -1;
  seen.own.forEach((e, i) => {
    if (e.seed) seeded = i;
  });
  const counted = seeded < 0 ? all : seen.own.slice(seeded);
  const epochs = new Map<string, number>(seeded < 0 ? seen.givenFloors : []);
  for (const e of counted)
    for (const op of e.ops)
      if (op.epoch > (epochs.get(op.path) ?? 0)) epochs.set(op.path, op.epoch);
  // a caller that keeps the floors keeps them past a seed too: the replica has none to compare
  for (const p of r.held
    ? []
    : new Set([...r.floors.keys(), ...epochs.keys()])) {
    const has = r.floors.get(p) ?? 0;
    const gives = epochs.get(p) ?? 0;
    if (has !== gives)
      fault(r, 'floor', `${p} is ${has}, and what is held gives ${gives}`);
  }
  const want = counted.map((e) => e.id).join(' ');
  const got = r.recent.map((e) => e.id).join(' ');
  if (got !== want) fault(r, 'recent', `[${got}] of [${want}]`);
  if (seen.wokeFor !== undefined && seen.wokeFor === seen.raisedEarly)
    fault(r, 'woke', 'for a write its take-up raised on');
  seen.wokeFor = undefined;
  for (const env of r.queue)
    if (!seen.own.includes(env)) fault(r, 'queued-unheld', env.id);
};

/** Checked once nothing raises any more and a flush has run. */
const atEnd = (r: Replica): void => {
  const seen = r.seen;
  for (const x of seen.written.values())
    if (!x.over && !x.stamped && !x.back && !x.shown && !isGone(x))
      fault(r, 'never-sent', `${x.path}=${x.value}`);
  const own = seen.own.map((e) => e.id).join(' ');
  seen.called.forEach((heard, k) => {
    const got = heard.map((e) => e.id).join(' ');
    if (got !== own) fault(r, 'heard', `${k} heard [${got}] of [${own}]`);
  });
  if (r.dead) return;
  for (const p of new Set([...Object.keys(r.doc), ...r.cells.keys()]))
    if (r.doc[p] !== r.cells.get(p)?.shown) fault(r, 'doc-register', p);
  // what was held since the last seed, folded into a fresh replica
  const fresh = replica(false, 'fresh');
  let from = 0;
  seen.taken.forEach((e, i) => {
    if (e.seed) from = i;
  });
  for (const env of seen.taken.slice(from))
    foldEnv(fresh, env, world(), 'fold', null);
  for (const p of new Set([...Object.keys(r.doc), ...fresh.cells.keys()]))
    if (r.doc[p] !== fresh.cells.get(p)?.shown)
      fault(r, 'replay', `${p} shows ${r.doc[p]}`);
  if (waits(r) || r.queue.length || r.left)
    fault(r, 'waits', 'after a clean flush');
};

const HOOKS = [
  'none',
  'sub-writes',
  'sub-flushes',
  'sub-receives',
  'sub-emits',
  'sub-overrides',
  'sub-commits',
  'sub-seeds',
  'sub-destroys',
  'floor-writes',
  'clock-flushes',
  'clock-receives',
  'fold-writes',
  'observe-writes',
] as const;
/** More of it, for the runs that combine two. */
const MORE_HOOKS = [
  'sub-writes-5',
  'sub1-writes',
  'sub1-commits',
  'sub1-emits',
  'sub-flushes-in-scope',
  'sub1-opens-in-scope',
  'floor-of-z-writes',
  'floor-edits-unit',
  'clock-3-writes',
  'fold-3-writes',
  'watcher-writes',
  'observe-writes-z',
  'notify-writes',
  'base-watcher-writes',
] as const;
type HookName =
  | (typeof HOOKS)[number]
  | (typeof MORE_HOOKS)[number]
  | 'sub-writes-100'
  | 'sub-writes-101'
  | 'sub-writes-120'
  | 'floor-writes-z'
  | 'fold-of-peer-writes'
  | 'clock-2-writes'
  | 'fold-2-writes'
  | 'queued-2-writes'
  | 'floor-writes-always';

/** Foreign code that does something before it returns. */
const hookOf = (
  name: HookName,
  r: Replica,
  w: World,
  rules: Rules,
): World['hook'] => {
  let done = false;
  const once = (run: () => void): void => {
    if (done) return;
    done = true;
    run();
  };
  /** The first subscriber, as it is told, makes a call of its own. */
  const sub =
    (act: Act, each = false, k = '0'): World['hook'] =>
    (kind, note, about) => {
      if (kind !== 'send' || note !== k) return;
      const run = (): void => {
        const from = w.raises.length;
        try {
          perform(r, w, rules, act, true);
        } catch (e) {
          // what another subscriber raised about the write this one is told of is not its to hear,
          // but a scope it opens cannot open over it (rule 5)
          if (
            act.t !== 'override' &&
            act.t !== 'commit' &&
            w.raises
              .slice(from)
              .some(
                (x) => x.error === e && x.kind === 'send' && x.about === about,
              )
          )
            fault(r, 'handed', `the raise about ${about}`);
          throw e;
        }
      };
      if (each) run();
      else once(run);
    };
  /** The nth time asked code of a kind is asked, it writes. */
  const nth = (kind: Kind, n: number, path: string): World['hook'] => {
    let at = 0;
    return (k) => {
      if (k === kind && ++at === n) write(r, path, kind);
    };
  };
  const writes = (times: number): World['hook'] => {
    let n = 0;
    return (kind, note) => {
      if (kind === 'send' && note === '0' && n++ < times) write(r, 'z', 'send');
    };
  };
  switch (name) {
    case 'sub-commits':
      return sub(C(W('a')));
    case 'sub-writes-5':
      return writes(5);
    case 'sub-writes-100':
      return writes(100);
    case 'sub-writes-101':
      return writes(101);
    case 'sub1-opens-in-scope':
      return sub(Cg(E('z', true), C(W('b'))), false, '1');
    case 'sub-writes-120':
      return writes(120);
    case 'sub1-writes':
      return sub(W('z'), false, '1');
    case 'sub1-commits':
      return sub(C(W('b')), false, '1');
    case 'sub-flushes-in-scope':
      return sub(Og(W('z'), F, W('a')));
    case 'sub1-emits':
      return sub(E('a', true), false, '1');
    case 'floor-of-z-writes':
      return (kind, note) => {
        if (kind === 'floor' && note === 'z')
          once(() => write(r, 'b', 'floor'));
      };
    case 'floor-edits-unit':
      return (kind, note) => {
        if (kind === 'floor' && note === UNIT)
          once(() => write(r, UNIT, 'floor'));
      };
    case 'clock-3-writes':
      return nth('next', 3, 'b');
    case 'fold-3-writes':
      return nth('own-fold', 3, 'z');
    case 'watcher-writes':
      return nth('behind-own', 2, 'b');
    case 'notify-writes':
      return nth('notify', 1, 'z');
    case 'base-watcher-writes':
      return nth('behind-base', 1, 'z');
    case 'observe-writes-z':
      return nth('observe', 1, 'z');
    case 'floor-writes-z':
      return nth('floor', 1, 'z');
    case 'fold-of-peer-writes':
      return nth('fold', 1, 'z');
    case 'clock-2-writes':
      return nth('next', 2, 'z');
    case 'fold-2-writes':
      return nth('own-fold', 2, 'z');
    case 'queued-2-writes':
      return nth('behind-queued', 2, 'z');
    case 'none':
      return undefined;
    case 'sub-writes':
      return (kind, note) => {
        if (kind === 'send' && note === '0') once(() => write(r, 'z', 'send'));
      };
    case 'sub-flushes':
      return sub(F, true);
    case 'sub-receives':
      return sub(R(peer('x', 1, 'b')));
    case 'sub-emits':
      return sub(E('z'));
    case 'sub-overrides':
      return sub(O(W('z')));
    case 'sub-seeds':
      return sub(SEED);
    case 'sub-destroys':
      return sub(DESTROY);
    case 'floor-writes':
      return (kind) => {
        if (kind === 'floor') once(() => write(r, 'a', 'floor'));
      };
    case 'floor-writes-always':
      return (kind) => {
        if (kind === 'floor') write(r, 'z', 'floor');
      };
    case 'clock-flushes':
      return (kind) => {
        if (kind !== 'next') return;
        flush(r, w, rules);
        once(() => write(r, 'z', 'next'));
      };
    case 'clock-receives':
      return (kind) => {
        if (kind === 'next')
          once(() => receive(r, w, rules, peer('x', 1, 'b')));
      };
    case 'fold-writes':
      return (kind) => {
        if (kind === 'own-fold' || kind === 'fold')
          once(() => write(r, 'z', 'fold'));
      };
    case 'observe-writes':
      return (kind) => {
        if (kind === 'observe') once(() => write(r, 'a', 'observe'));
      };
  }
};

type Setup = {
  readonly rules: Rules;
  readonly deferred: boolean;
  readonly throwAt?: readonly number[];
  /** One kind of foreign code, or two at once. */
  readonly hook?: HookName | readonly HookName[];
  readonly always?: readonly (readonly [Kind, string?])[];
  /** The caller keeps the emission floors. */
  readonly held?: boolean;
  /** The calls to the comparator that answer "equal". */
  readonly sameAt?: readonly number[];
  /** The document's own equality. */
  readonly same?: Replica['same'];
  /** The reads of the document that raise. */
  readonly unreadAt?: readonly number[];
  /** The app makes no write of its own while it is told that something is left shown. */
  readonly holds?: boolean;
};

/**
 * Nothing raises any more. A replica without a driver runs the ticks it woke for itself, and
 * what still waits then is asleep, unless it is a write whose take-up raised on the document
 * as it is: that one waits for a flush. Then one flush.
 */
const settle = (r: Replica, w: World, rules: Rules): void => {
  // a document that can be read again tells whoever tracks it
  if (r.deferred && w.unreadAt.size) r.tickDue = true;
  w.throwAt = new Set();
  w.sameAt = new Set();
  w.unreadAt = new Set();
  w.always = [];
  w.hook = undefined;
  if (r.deferred && !r.dead) {
    for (let turns = 0; turns < 8 && r.tickDue; turns++)
      perform(r, w, rules, T);
    if (r.queue.length) fault(r, 'asleep', 'a queued write and no tick');
    else if ((waits(r) || r.left?.waits) && r.seen.raisedEarly !== r.doc)
      fault(r, 'unwoken', 'a pending write and no tick');
  }
  perform(r, w, rules, F);
  atRest(r);
};

type Played = {
  readonly r: Replica;
  readonly w: World;
  /** Which of the script's calls raised. */
  readonly threw: readonly boolean[];
};

/** Runs the script, with `atRest` after every call. Nothing is mended after it. */
const begin = (script: readonly Act[], s: Setup): Played => {
  const r = replica(s.deferred, 'm', s.held);
  const w = world(s.throwAt);
  w.always = [...(s.always ?? [])];
  w.sameAt = new Set(s.sameAt);
  w.unreadAt = new Set(s.unreadAt);
  r.same = s.same;
  r.holds = !!s.holds;
  const hooks = [s.hook ?? 'none'].flat().map((h) => hookOf(h, r, w, s.rules));
  w.hook = (kind, note, about) => {
    for (const h of hooks) h?.(kind, note, about);
  };
  const threw: boolean[] = [];
  for (const act of script) {
    if (r.holds && act.t === 'write' && !isSettled(r, s.rules)) continue;
    let raised = false;
    try {
      perform(r, w, s.rules, act);
    } catch (e) {
      if (!expected(e)) throw e;
      raised = true;
    }
    threw.push(raised);
    // W3: with a driver a call that returned has told what it queued
    if (
      !raised &&
      !s.deferred &&
      !r.dead &&
      act.t !== 'write' &&
      act.t !== 'capture' &&
      r.queue.length
    )
      fault(r, 'untold', `after a ${act.t} that returned`);
    atRest(r);
  }
  return { r, w, threw };
};

/** The script, then the ticks and the one flush with no raise, then `atEnd`. */
const play = (script: readonly Act[], s: Setup): Played => {
  const played = begin(script, s);
  settle(played.r, played.w, s.rules);
  atEnd(played.r);
  return played;
};

const SCRIPTS: readonly (readonly Act[])[] = [
  [W('a'), F, W('b'), F],
  [W('a'), W('b'), F, T],
  [W('a'), R(q(1, 'a')), W('a'), F],
  [W('a'), F, O(W('a')), W('b'), F],
  [CAP, R(q(1, 'a', 1)), C(W('a')), W('b'), F],
  [CAP, R(q(1, 'a')), C(W('a'), W('b')), R(q(2, 'b')), F],
  [CAP, R(q(1, 'b', 1)), Og(W('a'), C(W('b')), W('a')), W('b'), F],
  [W('a'), E('b'), F, E('a', true)],
  [W('a'), SEED, W('b'), F],
  [W('a'), F, W('b'), DESTROY],
  [W('a'), R(q(1, 'b')), W('b'), R(q(2, 'a')), DESTROY],
  [W('a'), O(W('b')), R(q(1, 'b')), O(W('a')), F],
  [CAP, W('a'), F, C(W('a')), O(W('a')), R(q(1, 'a', 2)), F],
  [CAP, R(q(1, 'a', 1)), C(W('a')), W('a'), R(q(2, 'a')), F],
  [W('a'), T, O(E('b')), T],
  [CAP, R(q(1, 'a', 1)), R(q(2, 'b', 1)), Cg(O(W('a')), W('b')), F],
  [CAP, R(q(1, 'a', 1)), Cg(C(W('a')), W('b')), W('a'), W('b'), T, F],
  [CAP, R(q(1, 'b', 2)), Og(W('a'), C(W('b')), W('a')), T, F],
  // a flush and an emission inside a scope's body
  [W('a'), O(W('b'), F, W('a')), F],
  [CAP, R(q(1, 'a')), C(W('a'), F, E('b')), W('b'), F],
  // an own write between the capture and the scope, plain and bumped
  [CAP, W('a'), F, C(W('a')), F],
  [CAP, O(W('a')), C(W('a')), W('a'), F],
  // a seed after a bump; a replica destroyed inside a scope
  [O(W('a')), SEED, W('a'), F],
  [W('a'), O(W('b'), DESTROY, W('a')), F],
  // two writes queued, and a raise as the first is told
  [W('a'), R(q(1, 'b')), W('b'), R(q(2, 'a')), T, T],
  // a write whose take-up raised in a tick is taken up by a call that does not tell it
  [W('a'), T, R(q(1, 'b')), W('b'), T, T, R(q(2, 'a'))],
  [W('a'), T, T, E('b'), W('b'), T, T, O(W('a'))],
  // a tick that raises as it tells an older write leaves the newer one pending
  [W('a'), R(q(1, 'b')), W('b'), T],
  // a bumped write, then a commit on the frontier from before it, inside one scope and after it
  [CAP, C(O(W('a')), C(W('a'))), F],
  [CAP, Og(W('a'), F, W('b')), C(W('a'), W('b')), F],
  // two flushes in a scope's body
  [W('a'), O(W('b'), F, W('a'), F, W('b')), W('a'), F],
  // a write that waits untold as the replica is destroyed inside a scope's body
  [O(W('b'), R(q(1, 'a')), DESTROY), F],
  // the first telling is that of an emission inside a scope's body
  [O(E('a'), W('b')), F],
  // a scope inside a scope whose body has subscribers told
  [O(Og(W('b'), F), W('a')), F],
  [CAP, R(q(1, 'a')), Cg(O(W('a'), F, W('b')), W('a')), W('b'), F],
  // a peer's write at the path a subscriber writes, unseen by the frontier in force
  [CAP, R(q(1, 'z', 1)), Cg(W('a'), F, W('b')), F],
  // a flush, an emission and a destroy after a call that may have stopped the scope
  [Og(W('a'), F, E('b'), W('a')), F],
  [Og(W('a'), F, W('b'), DESTROY), F],
  [Og(W('a'), F, C(W('b')), SEED, W('a')), F],
  [Og(W('a'), F, W('b'), F, W('a')), F],
  [Og(Og(W('a'), F, E('b'), W('b')), W('a')), F],
  [CAP, Og(Cg(W('a'), F, W('b')), R(q(1, 'b')), W('a')), F],
  // a receive and a seed in a body, with a write of the body before and after them
  [Og(W('a'), R(q(1, 'b')), W('b')), F],
  [CAP, Cg(W('a'), SEED, W('b')), F],
  [O(Og(R(q(1, 'b')), SEED), W('a')), F],
  // one unit written in a scope, and again after it
  [W(UNIT), F, Og(W(UNIT), W('a')), W(UNIT), F],
  [O(W(UNIT)), W(UNIT), F],
  // a restore in a body
  [O(W('a'), RESTORE), F],
  [CAP, Cg(RESTORE, W('c')), W('a'), F],
];

type Tally = {
  runs: number;
  /** Runs in which a chosen call was reached and raised. */
  raised: number;
  faults: Partial<Record<FaultKind, number>>;
  example: Partial<Record<FaultKind, string>>;
  reached: Set<Kind>;
  raisedKinds: Set<Kind>;
  /** The replica's own errors that were thrown. */
  refusals: Set<string>;
  reconciled: number;
  toldAfterRaise: number;
  wentBack: number;
  refusedBack: number;
  writtenOver: number;
  setRight: number;
  unread: number;
  tookBack: number;
  doubted: number;
  stillWaits: number;
  wroteInTake: number;
  keptNested: number;
  floorDecided: number;
  toldAside: number;
  settledPlain: number;
  stopped: number;
  refused: number;
  notOpened: number;
  leftUntold: number;
  bodiesEnded: number;
};

const tally = (): Tally => ({
  runs: 0,
  raised: 0,
  faults: {},
  example: {},
  reached: new Set(),
  raisedKinds: new Set(),
  refusals: new Set(),
  reconciled: 0,
  toldAfterRaise: 0,
  wentBack: 0,
  refusedBack: 0,
  writtenOver: 0,
  setRight: 0,
  unread: 0,
  tookBack: 0,
  doubted: 0,
  stillWaits: 0,
  wroteInTake: 0,
  keptNested: 0,
  floorDecided: 0,
  toldAside: 0,
  settledPlain: 0,
  stopped: 0,
  refused: 0,
  notOpened: 0,
  leftUntold: 0,
  bodiesEnded: 0,
});

const count = (
  t: Tally,
  label: string,
  out: { readonly r: Replica; readonly w: World },
): void => {
  const seen = out.r.seen;
  t.runs++;
  if (out.w.raises.some((x) => x.kind !== 'replica')) t.raised++;
  for (const k of out.w.reached) t.reached.add(k);
  for (const x of out.w.raises) {
    if (x.kind === 'replica') t.refusals.add(x.error.constructor.name);
    else t.raisedKinds.add(x.kind);
  }
  t.reconciled += seen.reconciled;
  t.toldAfterRaise += seen.toldAfterRaise;
  t.wentBack += seen.wentBack;
  t.refusedBack += seen.refusedBack;
  t.writtenOver += seen.writtenOver;
  t.setRight += seen.setRight;
  t.unread += seen.unread;
  t.tookBack += seen.tookBack;
  t.doubted += seen.doubted;
  t.stillWaits += seen.stillWaits;
  t.wroteInTake += seen.wroteInTake;
  t.keptNested += seen.keptNested;
  t.floorDecided += seen.floorDecided;
  t.toldAside += seen.toldAside;
  t.settledPlain += seen.settledPlain;
  t.stopped += seen.stopped;
  t.refused += seen.refused;
  t.notOpened += seen.notOpened;
  t.leftUntold += seen.leftUntold;
  t.bodiesEnded += seen.bodiesEnded;
  for (const f of seen.faults) {
    t.faults[f.kind] = (t.faults[f.kind] ?? 0) + 1;
    t.example[f.kind] ??= `${label}: ${f.what}`;
  }
};

/** Every script, with and without a driver, with every hook, and a raise at every call. */
const sweep = (rules: Rules, pairs: boolean, held = false): Tally => {
  const t = tally();
  SCRIPTS.forEach((script, n) => {
    for (const deferred of [false, true]) {
      for (const hook of HOOKS) {
        const label = `script ${n}, ${deferred ? 'tick' : 'driver'}, ${hook}`;
        const clean = play(script, { rules, deferred, hook, held });
        count(t, label, clean);
        const calls = clean.w.calls;
        for (let i = 0; i < calls; i++) {
          count(
            t,
            `${label}, raise at ${i}`,
            play(script, { rules, deferred, hook, held, throwAt: [i] }),
          );
          if (!pairs) continue;
          for (let j = i + 1; j < calls + 4; j++)
            count(
              t,
              `${label}, raises at ${i} and ${j}`,
              play(script, { rules, deferred, hook, held, throwAt: [i, j] }),
            );
        }
      }
    }
  });
  return t;
};

type Case = {
  readonly script: number;
  readonly deferred: boolean;
  readonly held: boolean;
  readonly hook: readonly HookName[];
};
const labelOf = (c: Case): string =>
  `script ${c.script}, ${c.deferred ? 'tick' : 'driver'}${c.held ? ', held' : ''}, ${c.hook.join(' + ')}`;

/** Every script with every two kinds of foreign code, with and without a driver, either floor. */
const pairCases = (): Case[] => {
  const all: HookName[] = [...HOOKS.filter((h) => h !== 'none'), ...MORE_HOOKS];
  return SCRIPTS.flatMap((_, script) =>
    [false, true].flatMap((deferred) =>
      [false, true].flatMap((held) =>
        all.flatMap((x, i) =>
          all
            .slice(i + 1)
            .map((y): Case => ({ script, deferred, held, hook: [x, y] })),
        ),
      ),
    ),
  );
};

/**
 * One case in `every` of those, picked by a fixed seed: with no raise, one at every call and, for
 * each, a second one at some later call.
 */
const pairSweep = (rules: Rules, every: number, seed = 1): Tally => {
  const t = tally();
  const rnd = random(seed);
  for (const c of pairCases()) {
    if (rnd() * every >= 1) continue;
    const run = (...throwAt: number[]): Played => {
      const out = play(SCRIPTS[c.script], { rules, ...c, throwAt });
      count(t, `${labelOf(c)}, raises at [${throwAt.join(', ')}]`, out);
      return out;
    };
    const calls = run().w.calls;
    for (let i = 0; i < calls; i++) {
      run(i);
      run(i, i + 1 + Math.floor(rnd() * (calls + 3 - i)));
    }
  }
  return t;
};

const random = (seed: number): (() => number) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
};

/** Random scripts, hooks and up to three raises. */
const randomRuns = (rules: Rules, from: number, to: number): Tally => {
  const t = tally();
  for (let n = from; n < to; n++) {
    const rnd = random(n);
    const pick = <X>(xs: readonly X[]): X => xs[Math.floor(rnd() * xs.length)];
    const path = (): string => pick(['a', 'b']);
    let version = 0;
    const act = (depth: number): Act => {
      const roll = rnd();
      if (roll < 0.3) return W(rnd() < 0.15 ? UNIT : path());
      if (roll < 0.42) return F;
      if (roll < 0.5) return T;
      if (roll < 0.62) return R(q(++version, path(), pick([0, 0, 1, 2])));
      if (roll < 0.7) return E(path(), rnd() < 0.3);
      if (roll < 0.76) return CAP;
      if (roll < 0.96 && depth < 2) {
        const body = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () =>
          act(depth + 1),
        );
        return {
          t: rnd() < 0.5 ? 'override' : 'commit',
          body,
          guarded: rnd() < 0.5,
        };
      }
      if (roll > 0.99) return DESTROY;
      return depth === 0 && roll > 0.975 ? SEED : W(path());
    };
    const script = Array.from({ length: 3 + Math.floor(rnd() * 7) }, () =>
      act(0),
    );
    const throwAt = Array.from({ length: Math.floor(rnd() * 4) }, () =>
      Math.floor(rnd() * 70),
    );
    count(
      t,
      `seed ${n}`,
      play(script, {
        rules,
        deferred: rnd() < 0.5,
        hook: [pick(HOOKS), pick([...HOOKS, ...MORE_HOOKS])],
        throwAt,
        held: n % 2 === 0,
      }),
    );
  }
  return t;
};

/**
 * Reads of the document that raise: from a chosen read on, one of them, a few or all, beside one
 * raise of asked code and one set the document calls equal. `holds`: an app that makes no write
 * while it is told that something is left shown. One run in `every`.
 */
const unreadRuns = (rules: Rules, every: number, holds = false): Tally => {
  const t = tally();
  const rnd = random(5);
  const below = (n: number): number => Math.floor(rnd() * n);
  SCRIPTS.forEach((script, n) => {
    for (const deferred of [false, true])
      for (const hook of HOOKS) {
        const setup = { rules, deferred, hook, holds };
        const { calls } = play(script, setup).w;
        for (let i = 0; i < calls; i++) {
          if (rnd() * every >= 1) continue;
          const throwAt = [i];
          const { reads, sets } = play(script, { ...setup, throwAt }).w;
          const from = below(reads);
          const length = [1, 2, 9, 1_000][below(4)];
          const unreadAt = Array.from({ length }, (_, k) => from + k);
          const back = sets.filter((at) => at > i);
          const sameAt = rnd() < 0.5 ? back.slice(0, 1 + below(2)) : [];
          count(
            t,
            `script ${n}, ${deferred ? 'tick' : 'driver'}, ${hook}, raise at ${i}, ${length} reads from ${from}, equal at [${sameAt.join()}]`,
            play(script, { ...setup, throwAt, unreadAt, sameAt }),
          );
        }
      }
  });
  return t;
};

/** The value of a delete, which only a peer makes here. */
const NOTHING = undefined as unknown as number;
/** What may come between a set back that did not hold and the one that does. */
const between = (
  origin: string,
  stamp: number,
  ...ops: readonly (readonly [string, number])[]
): Act =>
  R({
    id: `${origin}1`,
    origin,
    version: 1,
    stamp,
    ops: ops.map(([path, value]) => ({ path, value, cites: [], epoch: 0 })),
  });
const tailOf = (path: string): Act => ({
  t: 'restore',
  tail: {
    envs: [
      {
        id: 't9',
        origin: 'm',
        version: 9,
        stamp: 1000,
        ops: [{ path, value: 7001, cites: [], epoch: 0 }],
      },
    ],
    highWater: 9,
    floors: [],
    clockHigh: 1000,
  },
});
const BETWEEN: Readonly<Record<string, Act>> = {
  flush: F,
  tick: T,
  'app there': W('c'),
  'app beside': W('d'),
  'peer there, older': between('x1', 50, ['c', 8001]),
  'peer there, newer': between('x2', 500, ['c', 8002]),
  'peer there, the value it held': between('x3', 500, ['c', 9001]),
  'peer there, a delete': between('x4', 500, ['c', NOTHING]),
  'peer beside': between('x5', 500, ['d', 8005]),
  'peer there and beside': between('x6', 500, ['c', 8006], ['d', 8006]),
  'tail there': tailOf('c'),
  'tail beside': tailOf('d'),
};

type Late = {
  readonly deferred: boolean;
  /** Where the body writes last: over what waits, or beside it. */
  readonly over: 'b' | 'c';
  readonly acts: readonly string[];
  /** Before which of them the document lets go. `held`: its first set back held. */
  readonly lets: number | 'held' | 'unread';
};
/**
 * A body writes `a` and flushes, a subscriber writes `c` as it is told, and the clock raises on that.
 * The scope stops, and its set back is refused, as is every try until the document lets go. What
 * comes back is the end, once nothing raises any more.
 */
const lateRun = (
  rules: Rules,
  late: Late,
): Played & { readonly end: string } => {
  const r = replica(late.deferred);
  const w = world();
  let at: 'told' | 'next' | 'back' | 'kept' | 'free' = 'told';
  w.hook = (kind, note) => {
    w.always = [];
    if (at === 'told' && kind === 'send' && note === '0') {
      at = 'next';
      write(r, 'c', kind);
    } else if (at === 'next' && kind === 'next') {
      at = 'back';
      w.always = [['next']];
    } else if (at === 'back' && kind === 'equal') {
      at = typeof late.lets === 'number' ? 'kept' : 'free';
      if (late.lets === 'unread')
        w.unreadAt = new Set(Array.from({ length: 50 }, (_, i) => w.reads + i));
    }
    if (at === 'kept' && kind === 'equal' && !r.busy)
      w.sameAt = new Set([w.calls - 1]);
  };
  perform(r, w, rules, R(q(1, 'c')));
  if (late.deferred) perform(r, w, rules, T);
  attempt(() => perform(r, w, rules, Og(W('a'), F, W(late.over))));
  w.unreadAt = new Set();
  atRest(r);
  late.acts.forEach((name, i) => {
    if (late.lets === i) at = 'free';
    attempt(() => perform(r, w, rules, BETWEEN[name]));
    atRest(r);
  });
  settle(r, w, rules);
  atEnd(r);
  const end = [...r.cells]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([p, c]) => [
      p,
      r.doc[p],
      live(c).map(([o, { value, epoch }]) => [o, value, epoch]),
    ]);
  return { r, w, threw: [], end: JSON.stringify(end) };
};
/** Every one of these, `length` at most in a row, against the same where the first set back held. */
const lateRuns = (rules: Rules, length: number): Tally => {
  const t = tally();
  const names = Object.keys(BETWEEN);
  const rows = (n: number): string[][] =>
    n
      ? [
          [],
          ...rows(n - 1).flatMap((row) =>
            names
              .filter(
                (x) =>
                  !row.includes(x) &&
                  !(
                    x.startsWith('tail') &&
                    row.some((y) => y.startsWith('tail'))
                  ),
              )
              .map((x) => [x, ...row]),
          ),
        ]
      : [[]];
  for (const deferred of [false, true])
    for (const over of ['b', 'c'] as const)
      for (const acts of rows(length)) {
        const held = lateRun(rules, { deferred, over, acts, lets: 'held' });
        const label = `${deferred ? 'tick' : 'driver'}, over ${over}, [${acts.join(', ')}]`;
        count(t, label, held);
        for (const lets of ['unread', ...acts.keys(), acts.length] as const) {
          const late = lateRun(rules, { deferred, over, acts, lets });
          if (late.end !== held.end)
            fault(late.r, 'late-end', `${late.end}, not ${held.end}`);
          count(t, `${label}, lets go at ${lets}`, late);
        }
      }
  return t;
};

const kindsOf = (t: Tally): FaultKind[] =>
  (Object.keys(t.faults) as FaultKind[]).sort();

const ALL_KINDS: readonly Kind[] = [
  'send',
  'added',
  'floor',
  'next',
  'own-fold',
  'observe',
  'fold',
  'equal',
  'notify',
  'behind-own',
  'behind-base',
  'behind-queued',
  'behind-told',
];

// ── the tests ───────────────────────────────────────────────────────────────

describe('the own write, taken up whole or not at all (a pure model)', () => {
  const ids = (envs: readonly Env[]): string[] => envs.map((e) => e.id);
  /** A second replica that is handed these envelopes, in this order, through its receive. */
  const receiver = (...envs: readonly Env[]): Replica => {
    const other = replica(false, 'p');
    for (const env of envs) receive(other, world(), RULES, env);
    return other;
  };
  /** A tail with no envelope. */
  const tailAt = (highWater: number): Act => ({
    t: 'restore',
    tail: { envs: [], highWater, floors: [], clockHigh: 1 },
  });
  /** Every own write that was told, as path, value shown and epoch. */
  const sent = (r: Replica): (readonly [string, boolean, number])[] =>
    r.seen.own.flatMap((e) =>
      e.ops.map((op) => [op.path, op.value !== undefined, op.epoch] as const),
    );

  describe('the rules hold', () => {
    it('with no raise every script ends with nothing owed', () => {
      const t = tally();
      SCRIPTS.forEach((script, n) => {
        for (const deferred of [false, true])
          for (const hook of HOOKS)
            count(
              t,
              `script ${n}, ${deferred ? 'tick' : 'driver'}, ${hook}`,
              play(script, { rules: RULES, deferred, hook }),
            );
      });
      expect(t.example).toEqual({});
      expect(t.runs).toBe(SCRIPTS.length * 2 * HOOKS.length);
      expect(t.reconciled).toBeGreaterThan(0);
    });

    it('one raise at every call of every script leaves no fault', () => {
      const t = sweep(RULES, false);
      expect(t.example).toEqual({});
      // the sweep reaches every kind of foreign call, and makes each of them raise
      expect([...t.reached].sort()).toEqual([...ALL_KINDS].sort());
      expect([...t.raisedKinds].sort()).toEqual([...ALL_KINDS].sort());
      expect(t.raised).toBeGreaterThan(15_000);
      // and the situations the rules are about: a write under a frontier whose register shows
      // another, a subscriber told after another raised, a raise kept for the call that began a
      // telling, a scope set back (plainly, after asked code wrote in its take-up, and refused),
      // a stamp whose epoch only the kept floor gave
      expect(t.reconciled).toBeGreaterThan(1_000);
      expect(t.toldAfterRaise).toBeGreaterThan(1_000);
      expect(t.keptNested).toBeGreaterThan(100);
      expect(t.wentBack).toBeGreaterThan(1_000);
      expect(t.wroteInTake).toBeGreaterThan(1_000);
      expect(t.refusedBack).toBeGreaterThan(0);
      expect(t.floorDecided).toBeGreaterThan(100);
      // rule 5: a telling inside a scope's body, a subscriber's write taken up as a plain
      // write, a scope that was stopped and a call refused in it, a scope whose opening raised or
      // left a write untold, a body that ran on a replica that had ended
      expect(t.toldAside).toBeGreaterThan(1_000);
      expect(t.settledPlain).toBeGreaterThan(100);
      expect(t.stopped).toBeGreaterThan(10);
      expect(t.refused).toBeGreaterThan(10);
      expect(t.notOpened).toBeGreaterThan(1_000);
      expect(t.leftUntold).toBeGreaterThan(10);
      expect(t.bodiesEnded).toBeGreaterThan(10);
      // asked code that wrote the document inside a step, and that called the replica
      expect([...t.refusals].sort()).toEqual(['Refused', 'Wrote']);
    });

    it('with the floors kept by the caller, who hears of a write as it is told, one raise or two leave no fault', () => {
      const one = sweep(RULES, false, true);
      expect(one.example).toEqual({});
      expect(one.floorDecided).toBeGreaterThan(100);
      const two = sweep(RULES, true, true);
      expect(two.example).toEqual({});
      expect(two.raised).toBeGreaterThan(300_000);
    });

    it('two raises in every script leave no fault', () => {
      const t = sweep(RULES, true);
      expect(t.example).toEqual({});
      expect(t.raised).toBeGreaterThan(300_000);
      expect(t.refusedBack).toBeGreaterThan(1_000);
      expect(t.stopped).toBeGreaterThan(1_000);
      // what waited as a scope stopped, past a set back that did not hold
      expect(t.stillWaits).toBeGreaterThan(100);
    });

    it('random scripts with up to three raises leave no fault', () => {
      const t = randomRuns(RULES, 1, 60_001);
      expect(t.example).toEqual({});
      expect(t.raised).toBeGreaterThan(20_000);
      expect(t.wentBack).toBeGreaterThan(1_000);
    });

    it('two kinds of foreign code at once, with one raise and with two, leave no fault', () => {
      const t = pairSweep(RULES, 4);
      expect(t.example).toEqual({});
      expect(t.raised).toBeGreaterThan(500_000);
      expect(t.stopped).toBeGreaterThan(10_000);
      expect(t.refused).toBeGreaterThan(1_000);
      expect(t.leftUntold).toBeGreaterThan(1_000);
      expect(t.wroteInTake).toBeGreaterThan(50_000);
      // nobody writes a hundred times in these runs
      expect([...t.refusals].sort()).toEqual(['Refused', 'Wrote']);
    });

    it('asked code that writes every time it is asked ends the opening with an error, and the call does nothing', () => {
      const { r, w, threw } = begin([W('a'), E('b')], {
        rules: RULES,
        deferred: false,
        hook: 'floor-writes-always',
      });
      expect(threw).toEqual([false, true]);
      expect(w.raises.at(-1)?.error).toBeInstanceOf(Unending);
      // a hundred take-ups, and the write of the hundred and first still waits
      expect(r.seen.own.length).toBe(100);
      expect(waits(r)).toBe(true);
      settle(r, w, RULES);
      atEnd(r);
      expect(r.seen.faults).toEqual([]);
      expect(r.doc['b']).toBeUndefined();
    });
  });

  describe('rule 10: the document that is owed', () => {
    it('reads that raise, beside a raise and a refused set, leave no fault', () => {
      const t = unreadRuns(RULES, 1);
      expect(t.example).toEqual({});
      expect(t.unread).toBeGreaterThan(5_000);
      expect(t.doubted).toBeGreaterThan(500);
      expect(t.tookBack).toBeGreaterThan(1_000);
      expect(t.setRight).toBeGreaterThan(3_000);
      expect(t.refusedBack).toBeGreaterThan(1_000);
    });

    it('an app that writes nothing while it is told that something is left has no write taken away', () => {
      expect(unreadRuns(RULES, 1, true).example).toEqual({});
      expect(kindsOf(unreadRuns(UNSURE_IS_SETTLED, 4, true))).toContain(
        'taken-away',
      );
    });

    it('each part is needed', () => {
      const PARTS: readonly (readonly [Rules, FaultKind])[] = [
        [FORGETS_SETTLED, 'settled'],
        [NEVER_TRIES, 'doc-register'],
        [TRY_DROPS_PENDING, 'never-sent'],
        [SETTLED_STANDS, 'settled'],
        [TRUSTS_UNREAD, 'stays-here'],
        [BLIND_IS_KNOWN, 'stays-here'],
        [DOUBT_STOPS, 'stopped-idle'],
        [FORGETS_WAITING, 'forgotten'],
        [BODY_STILL_WAITS, 'bump'],
        [BODY_STILL_WAITS, 'body-waits'],
      ];
      for (const [rules, kind] of PARTS)
        expect(kindsOf(unreadRuns(rules, 4)), rules.name).toContain(kind);
    });

    /** The clock raises once, and then the document refuses `refusals` sets. */
    const leaves = (w: World, refusals: number): void => {
      let clock = 1;
      let left = refusals;
      const { hook } = w;
      w.hook = (kind, note, about) => {
        hook?.(kind, note, about);
        w.always = kind === 'next' && clock-- > 0 ? [['next']] : [];
        if (kind === 'equal' && clock < 1 && left-- > 0)
          w.sameAt = new Set([w.calls - 1]);
      };
    };
    const faultsOf = (r: Replica): FaultKind[] =>
      r.seen.faults.map((f) => f.kind);
    /** The next `count` reads of the document raise, after `skip` more. */
    const unreadNext = (w: World, count: number, skip = 0): void => {
      w.unreadAt = new Set(
        Array.from({ length: count }, (_, i) => w.reads + skip + i),
      );
    };

    it('a set back refused once is tried again as the call ends, and not only by the next one', () => {
      const run = (rules: Rules): Replica => {
        const r = replica(false);
        const w = world();
        leaves(w, 1);
        expect(attempt(() => perform(r, w, rules, O(W('a'))))).toBeDefined();
        return r;
      };
      const r = run(RULES);
      expect(r.doc).toEqual({});
      expect(isSettled(r, RULES)).toBe(true);
      const later = run(TRIES_LATER);
      expect(later.doc).toEqual({ a: 1 });
      expect(isSettled(later, TRIES_LATER)).toBe(false);
    });

    /**
     * The body writes `a` and flushes, a subscriber writes `c` as it is told, and the clock raises on
     * that: the scope stops, the body writes `then`, and the set back at its end is refused once.
     */
    const stoppedAndRefused = (
      rules: Rules,
      then: string,
      asRefused: (w: World) => void = () => undefined,
      after?: (r: Replica, w: World) => () => void,
    ) => {
      const r = replica(false);
      const w = world();
      let at: 'told' | 'next' | 'equal' | 'done' = 'told';
      let goOn: (() => void) | undefined;
      w.hook = (kind, note) => {
        w.always = [];
        if (at === 'told' && kind === 'send' && note === '0') {
          at = 'next';
          write(r, 'c', kind);
        } else if (at === 'next' && kind === 'next') {
          at = 'equal';
          w.always = [['next']];
        } else if (at === 'equal' && kind === 'equal') {
          at = 'done';
          w.sameAt = new Set([w.calls - 1]);
          asRefused(w);
          goOn = after?.(r, w);
        }
      };
      const threw = attempt(() => perform(r, w, rules, Og(W('a'), F, W(then))));
      expect(at).toBe('done');
      atRest(r);
      const ended = {
        shown: Object.keys(r.doc).filter((p) => r.doc[p] !== undefined),
        pending: diffPaths(r.baseline, r.doc),
        settled: isSettled(r, rules),
      };
      goOn?.();
      settle(r, w, rules);
      atEnd(r);
      return { r, threw: threw?.error, ended };
    };

    it('a write that waited as the scope stopped still waits when its set back is refused, and goes out plain', () => {
      const { r, threw, ended } = stoppedAndRefused(RULES, 'b');
      expect(threw).toBeInstanceOf(Raised);
      expect(ended).toEqual({
        shown: ['a', 'c'],
        pending: ['c'],
        settled: true,
      });
      expect(sent(r)).toEqual([
        ['a', true, 1],
        ['c', true, 0],
      ]);
      expect(faultsOf(r)).toEqual([]);

      const forgets = stoppedAndRefused(FORGETS_WAITING, 'b');
      expect(sent(forgets.r)).toEqual([['a', true, 1]]);
      expect(faultsOf(forgets.r)).toContain('forgotten');

      // what the body wrote does not wait with it
      const both = stoppedAndRefused(BODY_STILL_WAITS, 'b');
      expect(sent(both.r)).toContainEqual(['b', true, 0]);
      expect(faultsOf(both.r)).toContain('bump');
    });

    it('so it does when the document cannot be read after that set back', () => {
      const { r, ended } = stoppedAndRefused(RULES, 'b', (w) =>
        unreadNext(w, 6),
      );
      expect(ended.settled).toBe(false);
      expect(sent(r)).toEqual([
        ['a', true, 1],
        ['c', true, 0],
      ]);
      expect(faultsOf(r)).toEqual([]);
    });

    it('so it does when the body wrote over it: the body was taken back', () => {
      const { r, ended } = stoppedAndRefused(RULES, 'c');
      expect(ended).toEqual({
        shown: ['a', 'c'],
        pending: ['c'],
        settled: true,
      });
      expect(sent(r)).toEqual([
        ['a', true, 1],
        ['c', true, 0],
      ]);
      expect(faultsOf(r)).toEqual([]);
    });

    it('so it does when a scope inside another one stopped, whichever read fails after its set back', () => {
      const run = (rules: Rules, skip: number, count: number): Replica => {
        const r = replica(false);
        const w = world();
        let at: 'told' | 'next' | 'equal' | 'done' = 'told';
        w.hook = (kind, note) => {
          w.always = [];
          if (at === 'told' && kind === 'send' && note === '0') {
            at = 'next';
            write(r, 'c', kind);
          } else if (at === 'next' && kind === 'next') {
            at = 'equal';
            w.always = [['next']];
          } else if (at === 'equal' && kind === 'equal') {
            at = 'done';
            unreadNext(w, count, skip);
          }
        };
        const inner = Og(W('a'), F, W('b'));
        const threw = attempt(() => perform(r, w, rules, O(inner, W('d'))));
        expect(threw?.error).toBeInstanceOf(Raised);
        expect(at).toBe('done');
        settle(r, w, rules);
        atEnd(r);
        return r;
      };
      const forgets = new Set<FaultKind>();
      for (const count of [1, 1_000])
        for (let skip = 0; skip < 12; skip++) {
          const r = run(RULES, skip, count);
          expect(faultsOf(r)).toEqual([]);
          expect(sent(r)).toEqual([
            ['a', true, 1],
            ['c', true, 0],
          ]);
          for (const kind of faultsOf(run(INNER_STOP_FORGOTTEN, skip, count)))
            forgets.add(kind);
        }
      expect([...forgets]).toContain('forgotten');
    });

    /** The same where every try after that set back is refused too, while `then` runs. */
    const keeping = (
      rules: Rules,
      over: string,
      then: (r: Replica, w: World) => void,
    ) =>
      stoppedAndRefused(rules, over, undefined, (r, w) => {
        let isKept = true;
        w.hook = (kind) => {
          w.always = [];
          if (kind === 'equal' && isKept && !r.busy)
            w.sameAt = new Set([w.calls - 1]);
        };
        return () => {
          expect(isSettled(r, rules)).toBe(false);
          then(r, w);
          atRest(r);
          isKept = false;
        };
      });

    it('the first call that takes a write up stamps it, also while the document keeps what is left: before the writes of the app since and before what comes in', () => {
      const A = ['a', true, 1] as const;
      const C = ['c', true, 0] as const;
      const D = ['d', true, 0] as const;
      for (const [then, after] of [
        [[F], [A, C]],
        [
          [W('d'), F],
          [A, C, D],
        ],
        [
          [W('c'), F],
          [A, C, C],
        ],
        [[R(q(1, 'c'))], [A, C]],
        [[R(q(1, 'd'))], [A, C]],
      ] as const) {
        const { r } = keeping(RULES, 'b', (r, w) => {
          for (const act of then) perform(r, w, RULES, act);
          expect(sent(r)).toEqual(after);
          expect(isSettled(r, RULES)).toBe(false);
        });
        expect(faultsOf(r)).toEqual([]);
        expect(sent(r)).toEqual(after);
      }
    });

    it('the end after a set back that holds late is the end after one that held at once, whatever comes in between', () => {
      const t = lateRuns(RULES, 3);
      expect(t.example).toEqual({});
      expect(t.runs).toBe(33_044);
      const PLANTS: readonly (readonly [Rules, ...FaultKind[]])[] = [
        [WAITS_FOR_DOCUMENT, 'late-end', 'forgotten', 'never-sent'],
        [WAITS_FOR_FLUSH, 'late-end', 'cites-unseen'],
        [WAITING_LAST, 'late-end', 'came-back', 'jumped'],
        [WAITING_BUMPS, 'late-end', 'bump'],
        [WAITING_STAYS, 'sent-twice'],
        [FORGETS_WAITING, 'late-end', 'forgotten', 'never-sent'],
        [BODY_STILL_WAITS, 'late-end', 'body-waits', 'stays-here'],
      ];
      for (const [rules, ...kinds] of PLANTS)
        for (const kind of kinds)
          expect(kindsOf(lateRuns(rules, 2)), rules.name).toContain(kind);
      // what, alone in between, tells the rule from either of the first two
      const differs = (rules: Rules): string[] =>
        Object.keys(BETWEEN).filter((name) =>
          [false, true].some((deferred) => {
            const run = { deferred, over: 'b', acts: [name] } as const;
            const { end } = lateRun(rules, { ...run, lets: 'held' });
            return lateRun(rules, { ...run, lets: 1 }).end !== end;
          }),
        );
      expect(differs(RULES)).toEqual([]);
      const THERE = [
        'peer there, older',
        'peer there, newer',
        'peer there, the value it held',
        'peer there, a delete',
        'peer there and beside',
      ];
      expect(differs(WAITS_FOR_DOCUMENT)).toEqual([...THERE, 'tail there']);
      expect(differs(WAITS_FOR_FLUSH)).toEqual(THERE);
    });

    it('a raise in its take-up ends the call, and it waits on', () => {
      const run = (rules: Rules, act: Act) =>
        keeping(rules, 'b', (r, w) => {
          const { hook } = w;
          let clock = 1;
          w.hook = (kind) => {
            hook?.(kind);
            if (kind === 'next' && clock-- > 0) w.always = [['next']];
          };
          expect(attempt(() => perform(r, w, rules, act))).toBeDefined();
          expect(r.numbers.get('q')).toBeUndefined();
        }).r;
      for (const act of [F, R(q(1, 'c'))]) {
        const r = run(RULES, act);
        expect(sent(r).map(([path]) => path)).toEqual(['a', 'c']);
        expect(faultsOf(r)).toEqual([]);
        expect(faultsOf(run(WAITING_LOST_ON_RAISE, act))).toContain(
          'forgotten',
        );
      }
    });

    it('a seed drops it and takes the document as it is; one that raised leaves it waiting', () => {
      const run = (rules: Rules, over: string, raises = false) =>
        keeping(rules, over, (r, w) => {
          const { hook } = w;
          w.hook = (kind) => {
            hook?.(kind);
            if (raises && kind === 'next') w.always = [['next']];
          };
          const threw = attempt(() => perform(r, w, rules, SEED));
          expect(!!threw).toBe(raises);
          w.hook = hook;
        }).r;
      for (const over of ['b', 'c']) {
        const r = run(RULES, over);
        expect(faultsOf(r)).toEqual([]);
        expect(r.seen.own.map((e) => !!e.seed)).toEqual([false, true]);
        expect(r.doc).toEqual(
          over === 'b' ? { a: 1, b: 3, c: 2 } : { a: 1, c: 3 },
        );
        const late = run(RULES, over, true);
        expect(faultsOf(late)).toEqual([]);
        expect(sent(late).map(([path]) => path)).toEqual(['a', 'c']);
        expect(faultsOf(run(SEED_LOSES_WAITING, over, true))).toContain(
          'forgotten',
        );
      }
      // the seed took up a newer write of the app there before it raised, and one elsewhere
      const newer = (rules: Rules): Replica =>
        keeping(rules, 'b', (r, w) => {
          const { hook } = w;
          let clock = 0;
          w.hook = (kind) => {
            hook?.(kind);
            if (kind === 'next' && clock++ === 1) w.always = [['next']];
          };
          for (const act of [W('c'), W('d')]) perform(r, w, rules, act);
          expect(attempt(() => perform(r, w, rules, SEED))).toBeDefined();
          w.hook = hook;
        }).r;
      const kept = newer(RULES);
      expect(sent(kept).map(([path]) => path)).toEqual(['a', 'c', 'd']);
      expect(kept.doc).toEqual({ a: 1, c: 4, d: 5 });
      expect(faultsOf(kept)).toEqual([]);
      expect(faultsOf(newer(SEED_GIVES_ALL_BACK))).toContain('came-back');
      // the body wrote over it: a peer that heard it keeps it, and the seed says something else
      expect(faultsOf(run(SEED_SENDS_WAITING, 'c'))).toContain('seed-apart');
    });

    it('while its take-up raises every time, a replica without a driver comes to rest, also with a write of the app behind it', () => {
      const run = (rules: Rules): { asks: number; faults: FaultKind[] } => {
        const r = replica(true);
        const w = world();
        let asks = 0;
        let at: 'told' | 'raises' | 'kept' = 'told';
        w.hook = (kind, note) => {
          if (at === 'told' && kind === 'send' && note === '0') {
            at = 'raises';
            write(r, 'c', kind);
          } else if (at !== 'told' && kind === 'next') {
            asks++;
            w.always = [['next']];
          } else if (at !== 'told' && kind === 'equal')
            w.sameAt = new Set([w.calls - 1]);
        };
        attempt(() => perform(r, w, rules, Og(W('a'), F, W('b'))));
        perform(r, w, rules, W('d'));
        asks = 0;
        for (let turns = 0; turns < 20 && r.tickDue; turns++) {
          attempt(() => perform(r, w, rules, T));
          atRest(r);
        }
        return { asks, faults: faultsOf(r) };
      };
      expect(run(RULES)).toEqual({ asks: 1, faults: [] });
      const wakes = run(WAKES_BEHIND_RAISED);
      expect(wakes.asks).toBe(20);
      expect(wakes.faults).toContain('woke');
    });

    it('a scope that stops while the document cannot be read goes back to where the last one in this call did, also one a subscriber opened, unless a write was taken up since', () => {
      /**
       * A subscriber opens a scope in the telling of another. It stops with `c` waiting. That is taken
       * up in the outer telling, on which the clock raises, or a subscriber writes `e`, on which it
       * does. Then the document cannot be read, and the outer scope stops.
       */
      const run = (rules: Rules, isTaken: boolean, skip: number): Replica => {
        const r = replica(false);
        const w = world();
        const raises = new Set(isTaken ? [2, 4] : [2, 3]);
        let told = 0;
        let clock = 0;
        w.hook = (kind, note) => {
          w.always = [];
          if (kind === 'next' && raises.has(clock++)) w.always = [['next']];
          if (kind !== 'send' || note !== '0') return;
          const nth = ++told;
          if (nth === 1) {
            const out = attempt(() =>
              perform(r, w, rules, Og(W('a'), F, W('b')), true),
            );
            // the subscriber caught it
            if (out) r.seen.forgiven.add(out.error);
            unreadNext(w, 4, skip);
          }
          if (nth === 2) write(r, 'c', kind);
          if (nth === 3) write(r, 'e', kind);
        };
        attempt(() => perform(r, w, rules, O(W('d'), F)));
        settle(r, w, rules);
        atEnd(r);
        if (rules === RULES && r.seen.faults.length)
          throw new Error(
            JSON.stringify([isTaken, skip, r.seen.faults, sent(r), r.doc]),
          );
        return r;
      };
      const found = (rules: Rules, isTaken: boolean): FaultKind[] =>
        Array.from({ length: 30 }, (_, skip) =>
          faultsOf(run(rules, isTaken, skip)),
        ).flat();
      for (const isTaken of [false, true])
        expect(found(RULES, isTaken)).toEqual([]);
      expect(found(INNER_STOP_FORGOTTEN, false)).toContain('forgotten');
      expect(found(STOP_HANDED_OUT, false)).toContain('forgotten');
      expect(found(STOP_OUTLIVES, true)).toContain('sent-twice');
    });

    it('what waits in the innermost of three scopes, and cannot be stamped in the next one either, goes out once, whichever read fails', () => {
      const run = (rules: Rules, skip: number, count: number): Replica => {
        const r = replica(false);
        const w = world();
        let told = 0;
        let clock = 0;
        let refuses = false;
        /** A subscriber opens it, and catches what it raises. */
        const opens = (script: Act): void => {
          attempt(() => perform(r, w, rules, script, true));
        };
        w.hook = (kind, note) => {
          w.always = [];
          if (kind === 'next' && [3, 4].includes(clock++))
            w.always = [['next']];
          if (kind === 'equal' && refuses) {
            refuses = false;
            w.sameAt = new Set([w.calls - 1]);
            unreadNext(w, count, skip);
          }
          if (kind !== 'send' || note !== '0') return;
          const nth = ++told;
          if (nth === 1) opens(Og(W('d'), F));
          if (nth === 2) opens(Og(W('a'), F, W('c')));
          if (nth === 3) {
            write(r, 'c', kind);
            refuses = true;
          }
        };
        attempt(() => perform(r, w, rules, O(W('e'), F)));
        expect(refuses).toBe(false);
        settle(r, w, rules);
        atEnd(r);
        return r;
      };
      const found = new Set<FaultKind>();
      for (const count of [1, 2, 3])
        for (let skip = 0; skip < 30; skip++) {
          const r = run(RULES, skip, count);
          expect([skip, count, r.seen.faults]).toEqual([skip, count, []]);
          expect(sent(r)).toEqual([
            ['e', true, 1],
            ['d', true, 1],
            ['a', true, 1],
            ['c', true, 0],
          ]);
          for (const kind of faultsOf(run(PENDING_OVER_SHOWN, skip, count)))
            found.add(kind);
        }
      expect([...found]).toContain('sent-twice');
    });

    it('a tick skips the one tick its own try may have woken, and no more', () => {
      const run = (rules: Rules, deferred: boolean) => {
        const r = replica(deferred);
        const w = world();
        let clock = 1;
        let isKept = true;
        let tries = 0;
        w.hook = (kind) => {
          w.always = [];
          if (kind === 'next' && clock-- > 0) w.always = [['next']];
          if (kind !== 'equal' || !isKept) return;
          tries++;
          // the comparator writes, and calls the two equal
          if (deferred) write(r, 'n', kind);
          w.sameAt = new Set([w.calls - 1]);
        };
        attempt(() => perform(r, w, rules, O(W('a'))));
        tries = 0;
        for (let turns = 0; turns < 20 && deferred && r.tickDue; turns++)
          perform(r, w, rules, T);
        if (!deferred) perform(r, w, rules, T);
        isKept = false;
        if (!deferred) for (const act of [T, T]) perform(r, w, rules, act);
        return { tries, settled: isSettled(r, rules) };
      };
      expect(run(RULES, true)).toEqual({ tries: 1, settled: false });
      expect(run(NEVER_SKIPS, true).tries).toBe(20);
      // a driver runs a tick when it likes
      expect(run(RULES, false)).toEqual({ tries: 1, settled: true });
      expect(run(SKIPS_FOR_GOOD, false).settled).toBe(false);
    });

    it('while nothing sets it right an override, a commit and an emission raise, and a receive, a flush and a seed go on', () => {
      const r = replica(false);
      const w = world();
      leaves(w, 1_000);
      const threw = (act: Act): unknown =>
        attempt(() => perform(r, w, RULES, act))?.error;
      expect(threw(O(W('a')))).toBeInstanceOf(Raised);
      expect(r.doc).toEqual({ a: 1 });
      for (const act of [O(W('b')), C(W('b')), E('b')])
        expect(threw(act)).toBeInstanceOf(StillShown);
      expect(r.doc).toEqual({ a: 1 });
      perform(r, w, RULES, W('b'));
      expect(threw(F)).toBeUndefined();
      expect(r.seen.own.map((e) => e.ops.map((op) => op.path))).toEqual([
        ['b'],
      ]);
      expect(isSettled(r, RULES)).toBe(false);
      expect(threw(SEED)).toBeUndefined();
      expect(isSettled(r, RULES)).toBe(true);
      expect(threw(O(W('b')))).toBeUndefined();
      settle(r, w, RULES);
      atEnd(r);
      expect(faultsOf(r)).toEqual([]);

      const opens = replica(false);
      const v = world();
      leaves(v, 1_000);
      for (const act of [O(W('a')), O(W('b'))])
        attempt(() => perform(opens, v, OPENS_OVER_LEFT, act));
      expect(faultsOf(opens)).toContain('went-on');
    });

    it('the next try held when nothing that was left is still shown: what a watcher writes at each set is a write of its own', () => {
      const run = (rules: Rules) => {
        const r = replica(false);
        const w = world();
        w.hook = (kind) => {
          if (kind === 'notify') write(r, 'n', kind);
        };
        leaves(w, 1);
        attempt(() => perform(r, w, rules, O(W('a'))));
        const next = attempt(() => perform(r, w, rules, O(W('b'))));
        return { r, next: next?.error };
      };
      const { r, next } = run(RULES);
      expect(next).toBeUndefined();
      expect(sent(r).map(([path]) => path)).toEqual(['n', 'b']);
      expect(faultsOf(r)).toEqual([]);
      expect(run(TRY_WHOLE).next).toBeInstanceOf(StillShown);
    });

    it('a step after which the document cannot be read did not happen, and the envelope can be handed again', () => {
      const run = (rules: Rules) => {
        const r = replica(false);
        const w = world();
        // the set is refused, and nobody can see that
        w.hook = (kind) => {
          if (kind !== 'equal' || r.numbers.size) return;
          w.hook = undefined;
          w.sameAt = new Set([w.calls - 1]);
          unreadNext(w, 1);
        };
        const threw = attempt(() => perform(r, w, rules, R(q(1, 'a'))));
        attempt(() => perform(r, w, rules, R(q(1, 'a'))));
        settle(r, w, rules);
        return { r, threw: threw?.error };
      };
      const { r, threw } = run(RULES);
      expect(threw).toBeInstanceOf(Raised);
      atEnd(r);
      expect(r.doc).toEqual({ a: 9001 });
      expect(r.seen.own).toEqual([]);
      expect(faultsOf(r)).toEqual([]);
      const trusts = run(TRUSTS_UNREAD_STEP);
      expect(trusts.threw).toBeUndefined();
      expect(faultsOf(trusts.r)).toContain('nobody-wrote');
    });

    it('a restore asks first what a document shows that could not be read', () => {
      const run = (rules: Rules): Replica => {
        const r = replica(false);
        const w = world();
        leaves(w, 1);
        const { hook } = w;
        w.hook = (kind, note) => {
          hook?.(kind, note);
          if (kind === 'equal' && !r.left) unreadNext(w, 6);
        };
        attempt(() => perform(r, w, rules, O(W('a'))));
        expect(r.left?.either).toBeDefined();
        w.hook = undefined;
        w.sameAt = new Set();
        // the try before the restore cannot read it either
        unreadNext(w, 1);
        perform(r, w, rules, RESTORE);
        settle(r, w, rules);
        return r;
      };
      const r = run(RULES);
      atEnd(r);
      expect(r.doc).toEqual({ c: 7001 });
      expect(faultsOf(r)).toEqual([]);
      expect(faultsOf(run(RESTORE_ASKS_NOT))).toContain('stays-here');
    });

    it('asked code that raised over a document that cannot be read: the first read that works tells whether it wrote', () => {
      const run = (rules: Rules, writes: boolean) => {
        const r = replica(false);
        const w = world();
        let asks = 1;
        w.hook = (kind) => {
          w.always = [];
          if (kind !== 'next' || asks-- < 1) return;
          if (writes) write(r, 'b', kind);
          w.always = [['next']];
          unreadNext(w, 5);
        };
        const threw = attempt(() =>
          perform(r, w, rules, Og(W('a'), F, F, W('c'))),
        );
        settle(r, w, rules);
        atEnd(r);
        return { r, threw: threw?.error };
      };
      const wrote = run(RULES, true);
      expect(wrote.threw).toBeInstanceOf(Wrote);
      expect(wrote.r.seen.own).toEqual([]);
      expect(wrote.r.doc).toEqual({});
      expect(faultsOf(wrote.r)).toEqual([]);
      const none = run(RULES, false);
      expect(none.threw).toBeUndefined();
      expect(sent(none.r).map(([path]) => path)).toEqual(['a', 'c']);
      expect(faultsOf(none.r)).toEqual([]);
      expect(faultsOf(run(NO_DOUBT, true).r)).toContain('stays-here');
    });

    it('what a subscriber left shown as a scope opens, and caught, does not keep the scope from opening once it is set right', () => {
      const run = (rules: Rules): unknown => {
        const r = replica(false);
        const w = world();
        let opened = false;
        w.hook = (kind, note) => {
          if (kind !== 'send' || note !== '0' || opened) return;
          opened = true;
          leaves(w, 1);
          const out = attempt(() => perform(r, w, rules, O(W('z')), true));
          if (out) r.seen.forgiven.add(out.error);
        };
        perform(r, w, rules, W('c'));
        return attempt(() => perform(r, w, rules, O(W('a'))))?.error;
      };
      expect(run(RULES)).toBeUndefined();
      expect(run(REMEMBERS_OUTSIDE)).toBeInstanceOf(Raised);
    });
  });

  describe('each rule is needed: without it a check speaks', () => {
    const speaks = (rules: Rules, ...kinds: FaultKind[]): void => {
      const found = kindsOf(sweep(rules, false));
      for (const kind of kinds) expect(found, rules.name).toContain(kind);
    };

    /** With two kinds of foreign code at once. */
    const pairSpeaks = (rules: Rules, ...kinds: FaultKind[]): void => {
      const found = kindsOf(pairSweep(rules, 40));
      for (const kind of kinds) expect(found, rules.name).toContain(kind);
    };

    it('the store as it is today: a write is lost, half held, untold, sent bare', () => {
      speaks(
        TODAY,
        'lost',
        'never-sent',
        'number',
        'half',
        'floor',
        'recent',
        'heard',
        'unheld',
        'doc-register',
        'replay',
        'told-under',
        'handed',
        'cancelled',
        'bump',
        'cites-unseen',
        'not-back',
        'alive',
      );
    });

    it('rule 1: the order of a take-up', () => {
      speaks(TAKE_UP_TODAY, 'lost', 'never-sent', 'number', 'half', 'floor');
      speaks(NUMBER_FIRST, 'number', 'version');
      speaks(BASELINE_FIRST, 'lost', 'never-sent');
      speaks(NO_UNDO, 'half', 'floor', 'replay');
      speaks(NO_FLOOR, 'floor');
      speaks(NO_OBSERVE, 'stamp');
      speaks(LATE_RAISE_STOPS, 'heard', 'sent-twice');
      speaks(NO_RECENT, 'recent');
      speaks(TELLS_AFTER_RAISE, 'told-after-raise');
      speaks(SWALLOWS, 'first-raise');
    });

    it('rule 1: a write that waits on the queue is told by the next flush, also when that flush cannot take the next write up', () => {
      const r = replica(false);
      const w = world();
      write(r, 'a');
      w.always = [['behind-queued']];
      expect(attempt(() => perform(r, w, RULES, F))).toBeDefined();
      // taken up, queued, and told to nobody by the call that raised
      expect(ids(r.queue)).toEqual(['m1']);
      expect(r.seen.called.map(ids)).toEqual([[], []]);
      write(r, 'b');
      w.always = [['next']];
      expect(attempt(() => perform(r, w, RULES, F))).toBeDefined();
      expect(r.seen.called.map(ids)).toEqual([['m1'], ['m1']]);
      expect(r.queue).toEqual([]);
      expect(waits(r)).toBe(true);
      atRest(r);
      expect(r.seen.faults).toEqual([]);
    });

    describe('rule 1: the numbers run out', () => {
      const HIGH = Number.MAX_SAFE_INTEGER;
      const faults = (r: Replica): FaultKind[] => [
        ...new Set(r.seen.faults.map((f) => f.kind)),
      ];

      it('two writes never carry one version: a peer that is handed both would drop the second', () => {
        const script = [tailAt(HIGH), W('a'), F, W('b'), F];
        const run = (rules: Rules): Played =>
          begin(script, { rules, deferred: false });
        // rounded, the two carry one version, and every call returns
        const { r, threw } = run(ROUNDS);
        expect(threw).not.toContain(true);
        expect(r.doc).toEqual({ a: 1, b: 2 });
        expect(receiver(...r.seen.called[0]).doc).toEqual({ a: 1 });
        expect(faults(r)).toEqual(['version']);
        // the restore is refused, and the replica lives: it holds nothing of the tail
        const held = run(RULES);
        expect(held.threw).toEqual([true, false, false, false, false]);
        expect(held.w.raises.map((x) => x.error.constructor)).toEqual([Spent]);
        expect(held.r.dead).toBe(false);
        expect(held.r.seen.own.map((e) => [e.version, e.stamp])).toEqual([
          [1, 1],
          [2, 2],
        ]);
        expect(receiver(...held.r.seen.called[0]).doc).toEqual(held.r.doc);
        expect(faults(held.r)).toEqual([]);
      });

      it('with one number left one write goes out, and after it a take-up, an emission and a seed raise with nothing written', () => {
        const { r, w } = begin([tailAt(HIGH - 1), W('a'), F], {
          rules: RULES,
          deferred: false,
        });
        expect(r.seen.own.map((e) => e.version)).toEqual([HIGH]);
        const held = (): unknown => [
          [...r.cells].map(([p, c]) => [p, [...c.sibs], [...c.water], c.shown]),
          [...r.numbers],
          [...r.floors],
          r.clock,
          r.baseline,
          ids(r.recent),
          ids(r.queue),
        ];
        const before = held();
        const spent = (act: Act): void => {
          const threw = attempt(() => perform(r, w, RULES, act));
          expect(threw?.error).toBeInstanceOf(Spent);
          atRest(r);
          expect(held()).toEqual(before);
        };
        spent(E('b'));
        spent(SEED);
        spent(O(W('b')));
        expect(waits(r)).toBe(false);
        write(r, 'b');
        const shown = r.doc;
        // the write is pending, as after any raise up to the fold
        for (const act of [F, F, R(q(1, 'a')), E('b'), SEED]) spent(act);
        expect(waits(r)).toBe(true);
        expect(r.doc).toBe(shown);
        expect(r.seen.faults).toEqual([]);
      });

      it('a bump goes out above what it cites, or the call raises', () => {
        const script = [
          R(q(1, 'a', HIGH + 1)),
          O(W('a')),
          R(q(2, 'a', HIGH + 1)),
        ];
        const { r, threw } = begin(script, { rules: RULES, deferred: false });
        expect(threw).toEqual([false, true, false]);
        expect(r.seen.own).toEqual([]);
        expect(r.doc).toEqual({ a: 9002 });
        expect(r.seen.faults).toEqual([]);
        // rounded, the override goes out at the epoch it cites and loses to the next write there
        const rounded = begin(script, { rules: ROUNDS, deferred: false });
        expect(rounded.threw).toEqual([false, false, false]);
        expect(rounded.r.seen.own[0].ops[0].epoch).toBe(HIGH + 1);
        expect(rounded.r.doc).toEqual({ a: 9002 });
        expect(faults(rounded.r)).toEqual(['bump']);

        // the last epoch there is can be reached
        for (const [epoch, raises] of [
          [HIGH - 1, false],
          [HIGH, true],
        ] as const)
          for (const act of [E('a', true), O(W('a'))]) {
            const last = begin([R(q(1, 'a', epoch)), act], {
              rules: RULES,
              deferred: false,
            });
            expect(last.threw).toEqual([false, raises]);
            expect(last.r.seen.own.map((e) => e.ops[0].epoch)).toEqual(
              raises ? [] : [HIGH],
            );
            expect(last.r.seen.faults).toEqual([]);
          }
      });

      it('in every script with few numbers left, beside one raise at every call, no fault', () => {
        const every = (rules: Rules, room: number): Tally => {
          const t = tally();
          SCRIPTS.forEach((rest, n) => {
            const script = [tailAt(HIGH - room), ...rest];
            for (const deferred of [false, true])
              for (const hook of HOOKS) {
                const label = `script ${n}, ${deferred ? 'tick' : 'driver'}, ${hook}`;
                const setup = { rules, deferred, hook };
                const clean = begin(script, setup);
                count(t, label, clean);
                for (let i = 0; i < clean.w.calls; i++)
                  count(
                    t,
                    `${label}, raise at ${i}`,
                    begin(script, { ...setup, throwAt: [i] }),
                  );
              }
          });
          return t;
        };
        for (const room of [1, 2, 3]) {
          const t = every(RULES, room);
          expect(t.example).toEqual({});
          expect(t.refusals).toContain('Spent');
        }
        expect(kindsOf(every(ROUNDS, 1))).toContain('version');
      });
    });

    describe('rule 1: a set the document does not install', () => {
      const faults = (r: Replica): FaultKind[] => [
        ...new Set(r.seen.faults.map((f) => f.kind)),
      ];

      it('an emission of a value the document calls equal raises, and neither that value nor the old one is sent', () => {
        // the first two values of `a` are equal to the document, as two spellings of one name
        const same: Replica['same'] = (was, next) =>
          diffPaths(was, next).every(
            (p) =>
              p === 'a' && [was[p], next[p]].every((v) => v === 1 || v === 2),
          );
        const run = (rules: Rules): Played =>
          begin([W('a'), F, E('a'), F], { rules, deferred: false, same });
        const { r, w, threw } = run(RULES);
        expect(threw).toEqual([false, false, true, false]);
        expect(w.raises.map((x) => x.error.constructor)).toEqual([Unset]);
        expect(r.doc).toEqual({ a: 1 });
        expect(r.cells.get('a')?.shown).toBe(1);
        expect(ids(r.seen.own)).toEqual(['m1']);
        settle(r, w, RULES);
        atEnd(r);
        expect(r.seen.faults).toEqual([]);

        const trusts = run(TRUSTS_SET);
        expect(trusts.threw).toEqual([false, false, false, false]);
        expect(trusts.r.seen.own.map((e) => e.ops[0].value)).toEqual([1, 2, 1]);
        expect(faults(trusts.r)).toContain('sent-twice');
      });

      it('a commit whose write shows another is not made; when its set back is not installed either, the write is not sent, and the next try takes it back', () => {
        const script = [CAP, R(q(1, 'a', 1)), C(W('a')), F];
        const setup = { rules: RULES, deferred: false };
        const own = begin(script, setup).w.sets[1];
        const once = play(script, { ...setup, sameAt: [own] });
        expect(once.threw).toEqual([false, false, true, false]);
        expect(once.r.seen.own).toEqual([]);
        expect(once.r.doc).toEqual({ a: 9001 });
        expect(once.r.seen.faults).toEqual([]);

        const twice = play(script, { ...setup, sameAt: [own, own + 1] });
        // refused once, the set back is tried again as the call ends
        expect(twice.w.sets).toEqual([
          expect.any(Number),
          own,
          own + 1,
          expect.any(Number),
        ]);
        expect(twice.threw).toEqual([false, false, true, false]);
        expect(twice.r.seen.refusedBack).toBe(1);
        expect(twice.r.seen.own).toEqual([]);
        expect(twice.r.seen.setRight).toBe(1);
        expect(twice.r.doc).toEqual({ a: 9001 });
        expect(twice.r.seen.faults).toEqual([]);

        // trusted, the call asks more before its set back: every set from the commit's on
        const trusts = play(script, {
          ...setup,
          rules: TRUSTS_SET,
          sameAt: Array.from({ length: 9 }, (_, i) => own + i),
        });
        expect(faults(trusts.r)).toContain('sent-twice');
      });

      it('a receive did not happen, and a restored tail was not taken', () => {
        const same: Replica['same'] = () => true;
        const got = begin([R(q(1, 'a')), F], {
          rules: RULES,
          deferred: false,
          same,
        });
        expect(got.threw).toEqual([true, false]);
        expect(got.r.numbers.get('q')).toBeUndefined();
        expect(got.r.cells.size).toBe(0);
        expect(got.r.seen.faults).toEqual([]);

        const back = begin([RESTORE], { rules: RULES, deferred: false, same });
        expect(back.threw).toEqual([true]);
        expect(back.r.dead).toBe(true);
        expect(back.r.cells.size).toBe(0);
        expect(back.r.seen.faults).toEqual([]);
      });

      it('at every set of every script, alone and beside one raise, no fault', () => {
        const every = (rules: Rules): Tally => {
          const t = tally();
          SCRIPTS.forEach((script, n) => {
            for (const deferred of [false, true])
              for (const hook of HOOKS) {
                const run = (throwAt: number[], sameAt: number[]): World => {
                  const out = play(script, {
                    rules,
                    deferred,
                    hook,
                    throwAt,
                    sameAt,
                  });
                  count(
                    t,
                    `script ${n}, ${deferred ? 'tick' : 'driver'}, ${hook}, raise at [${throwAt.join()}], equal at [${sameAt.join()}]`,
                    out,
                  );
                  return out.w;
                };
                const clean = run([], []);
                for (const at of clean.sets) {
                  const { calls } = run([], [at]);
                  for (let i = at + 1; i < calls; i++) run([i], [at]);
                }
                // a set back follows a raise
                for (let i = 0; i < clean.calls; i++)
                  for (const at of run([i], []).sets)
                    if (at > i) run([i], [at]);
              }
          });
          return t;
        };
        const t = every(RULES);
        expect(t.example).toEqual({});
        expect(t.refusals).toContain('Unset');
        expect(t.refusedBack).toBeGreaterThan(5_000);
        const found = kindsOf(every(TRUSTS_SET));
        for (const kind of ['sent-twice', 'nobody-wrote', 'not-back'] as const)
          expect(found).toContain(kind);
      });
    });

    describe('W6: which raise a call throws, and which is thrown by nobody', () => {
      const unheard = (r: Replica, w: World): (Kind | 'replica')[] =>
        w.raises.filter((x) => !r.seen.thrown.has(x.error)).map((x) => x.kind);

      it('a settling in which a subscriber raises and a watcher raises late: the call throws the first, and the second is thrown by nobody', () => {
        for (const late of ['behind-own', 'behind-queued'] as const) {
          const r = replica(false);
          const w = world();
          w.always = [['send', '1']];
          const wrote = hookOf('sub-writes', r, w, RULES);
          let asks = 0;
          w.hook = (kind, note, about) => {
            wrote?.(kind, note, about);
            // the second time is in the plain take-up of `z`
            if (kind === late && ++asks === 2)
              w.throwAt = new Set([w.calls - 1]);
          };
          const threw = attempt(() => perform(r, w, RULES, O(W('a'), F)));
          expect(w.raises.map((x) => x.kind)).toEqual(['send', late]);
          expect(threw?.error).toBe(w.raises[0].error);
          expect(unheard(r, w)).toEqual([late]);
          expect(sent(r)).toEqual([
            ['a', true, 1],
            ['z', true, 0],
          ]);
          atRest(r);
          settle(r, w, RULES);
          atEnd(r);
          expect(r.seen.faults).toEqual([]);
        }
      });

      it('a destroy with two writes queued and a raise about each: it tells both and throws the first', () => {
        const r = replica(true);
        const w = world();
        for (const act of [W('a'), R(q(1, 'b')), W('b'), R(q(2, 'a'))])
          perform(r, w, RULES, act);
        w.always = [['send', '1']];
        const threw = attempt(() => perform(r, w, RULES, DESTROY));
        expect(w.raises.map((x) => x.about)).toEqual(['m1', 'm2']);
        expect(threw?.error).toBe(w.raises[0].error);
        expect(unheard(r, w)).toEqual(['send']);
        atEnd(r);
        expect(r.seen.faults).toEqual([]);
      });

      /** Told of the first write, the first subscriber destroys the replica; the second raises on each. */
      const endsAsTold = (...script: Act[]) => {
        const r = replica(true);
        const w = world();
        for (const act of script) perform(r, w, RULES, act);
        w.always = [['send', '1']];
        let ended: { readonly threw: unknown } | undefined;
        w.hook = (kind, note, about) => {
          if (kind !== 'send' || note !== '0' || about !== 'm1') return;
          const threw = attempt(() => perform(r, w, RULES, DESTROY, true));
          ended = { threw: threw?.error };
        };
        const threw = attempt(() => perform(r, w, RULES, F));
        atRest(r);
        atEnd(r);
        expect(r.dead).toBe(true);
        expect(r.seen.faults).toEqual([]);
        return { r, w, destroy: ended?.threw, flush: threw?.error };
      };

      it('a destroy a subscriber makes, with two writes queued: the flush throws the raise about the write it was telling, the destroy the first about what it began', () => {
        const {
          r,
          w,
          destroy,
          flush: threw,
        } = endsAsTold(W('a'), R(q(1, 'b')), W('b'), R(q(2, 'a')));
        expect(w.raises.map((x) => x.about)).toEqual(['m1', 'm2']);
        expect(threw).toBe(w.raises[0].error);
        expect(destroy).toBe(w.raises[1].error);
        expect(r.seen.called.map(ids)).toEqual([
          ['m1', 'm2'],
          ['m1', 'm2'],
        ]);
        expect(unheard(r, w)).toEqual([]);
      });

      it('a destroy a subscriber makes, with one write queued: it returns, and the flush throws the raise about that write', () => {
        const {
          r,
          w,
          destroy,
          flush: threw,
        } = endsAsTold(W('a'), R(q(1, 'b')));
        expect(w.raises.map((x) => x.about)).toEqual(['m1']);
        expect(destroy).toBeUndefined();
        expect(threw).toBe(w.raises[0].error);
        expect(r.seen.called.map(ids)).toEqual([['m1'], ['m1']]);
        expect(unheard(r, w)).toEqual([]);
      });

      it('a restore that took nothing, with a write queued and a subscriber that raises as it is told: the call throws what the restore raised', () => {
        const r = replica(false);
        const w = world();
        write(r, 'b');
        w.always = [['behind-queued']];
        attempt(() => perform(r, w, RULES, F));
        expect(ids(r.queue)).toEqual(['m1']);
        w.always = [['own-fold'], ['send', '1']];
        const threw = attempt(() => perform(r, w, RULES, RESTORE));
        expect(w.raises.map((x) => x.kind)).toEqual([
          'behind-queued',
          'own-fold',
          'send',
        ]);
        expect(threw?.error).toBe(w.raises[1].error);
        expect(unheard(r, w)).toEqual(['send']);
        expect(r.dead).toBe(true);
        atEnd(r);
        expect(r.seen.faults).toEqual([]);
      });

      it('what asked code raises is not dropped either', () => {
        const { r, w, threw } = begin([W('a'), F], {
          rules: SWALLOWS,
          deferred: false,
          always: [['next']],
        });
        expect(threw).toEqual([false, false]);
        expect(unheard(r, w)).toEqual(['next']);
        expect(r.seen.faults.map((f) => f.kind)).toContain('swallowed');
      });

      it("a raise kept for the call that began a telling is still that call's when the scope of a subscriber caught it", () => {
        const run = (rules: Rules): Played =>
          play([W('a'), F], {
            rules,
            deferred: false,
            hook: 'sub1-opens-in-scope',
            // the first subscriber, told of `a`
            throwAt: [6],
          });
        const { r, w, threw } = run(RULES);
        expect(r.seen.leftUntold).toBe(1);
        expect(threw).toEqual([false, true]);
        expect(unheard(r, w)).toEqual([]);
        expect(r.seen.faults).toEqual([]);
        // the opening that threw it uses it up: the flush drops it
        const dropped = run(USES_UP_KEPT);
        expect(dropped.threw).toEqual([false, false]);
        expect(dropped.r.seen.faults.map((f) => f.kind)).toContain(
          'first-raise',
        );
        pairSpeaks(USES_UP_KEPT, 'first-raise');
      });
    });

    it('rule 2: no wake for a write its take-up raised on, and a wake for every other', () => {
      speaks(WAKES_ON_RAISED, 'woke');
      speaks(NO_WAKE, 'asleep', 'unwoken');
    });

    it('rule 2: when asked code raises every time, a replica without a driver comes to rest', () => {
      const spins = (rules: Rules): number => {
        let spinning = 0;
        for (const kind of ['added', 'floor', 'next', 'own-fold'] as const)
          for (const script of SCRIPTS) {
            const { r, w } = begin(script, {
              rules,
              deferred: true,
              always: [[kind]],
            });
            for (let turns = 0; turns < 50 && r.tickDue; turns++)
              attempt(() => tick(r, w, rules));
            if (r.tickDue && !r.dead) spinning++;
          }
        return spinning;
      };
      expect(spins(RULES)).toBe(0);
      expect(spins(WAKES_ON_RAISED)).toBeGreaterThan(10);
    });

    it('rule 3: nothing is taken up while an own write is pending', () => {
      speaks(RECEIVES_WHILE_PENDING, 'pending-foreign');
      speaks(EMITS_WHILE_PENDING, 'jumped');
      speaks(SEEDS_WHILE_PENDING, 'seed-pending');
      speaks(SCOPE_WHILE_PENDING, 'bump');
    });

    it('rule 4: a raise of one subscriber costs the others nothing, and no raise is dropped', () => {
      speaks(TELL_STOPS, 'heard');
      speaks(NESTED_RAISE_LANDS, 'handed');
      speaks(NEWEST_FIRST, 'order');
      speaks(NESTED_GOES_ON, 'told-past-raise');
      // two writes that wait, and a subscriber that raises on each: that takes two raises
      expect(kindsOf(sweep(TELL_GOES_ON, true))).toContain('swallowed');
    });

    it("rule 5: nobody is told under a scope's conditions, and they take no write that is not the scope's", () => {
      speaks(TELLS_INSIDE, 'told-under', 'bump', 'cites-unseen', 'cancelled');
      speaks(TELLS_UNDER, 'told-under', 'bump', 'no-cite');
      // only the bump set aside: what a subscriber writes does not cite what it saw
      speaks(KEEPS_FRONTIER, 'no-cite');
      speaks(NO_SETTLE, 'bump');
      speaks(INNER_TELLS_NOBODY, 'untold');
    });

    it('rule 5: a scope is stopped when something waits as its conditions would come back', () => {
      pairSpeaks(SETTLES_ONCE, 'bump');
      pairSpeaks(BACK_TO_READ, 'written-over', 'never-sent');
      speaks(BACK_TO_BASELINE, 'written-over');
      speaks(STOP_STAYS_INSIDE, 'bump');
      speaks(STOP_ENDS_WITH_REPLICA, 'first-raise');
    });

    it('rule 5: an emission and a seed tell last', () => {
      speaks(OPENS_ONCE, 'seed-pending');
      speaks(LEAVES_TELLING, 'untold');
    });

    it('rule 5: before a scope stamps, every own write from before it has been told (seen by a caller that keeps the floors)', () => {
      const held = (rules: Rules): FaultKind[] =>
        kindsOf(sweep(rules, false, true));
      // a scope that tells last, and one that opens without telling
      expect(held(TELLS_LAST)).toContain('floor');
      expect(held(OPENS_UNTOLD)).toContain('floor');
      // with floors of its own the replica does not need the telling: only a caller that keeps
      // them shows it
      expect(kindsOf(sweep(TELLS_LAST, false))).toEqual([]);
    });

    it("rule 5: a commit inside a commit, on the frontier from before a bumped write, goes out at the bump's epoch", () => {
      const epochs = (rules: Rules): number[] => {
        const { r } = play([CAP, C(O(W('a')), C(W('a')))], {
          rules,
          deferred: false,
          held: true,
        });
        return r.seen.own.map((e) => e.ops[0].epoch);
      };
      expect(epochs(RULES)).toEqual([1, 1]);
      expect(epochs(TELLS_LAST)).toEqual([1, 0]);
    });

    it('rule 5: a bumped write that a call left untold is told as the next scope opens, before its stamp', () => {
      const epochs = (rules: Rules): number[] => {
        const r = replica(false, 'm', true);
        const w = world();
        perform(r, w, rules, CAP);
        // the override's write is taken up and queued, and a watcher raises: nobody is told
        w.always = [['behind-queued']];
        expect(attempt(() => perform(r, w, rules, O(W('a'))))).toBeDefined();
        expect(r.seen.called.map(ids)).toEqual([[], []]);
        w.always = [];
        perform(r, w, rules, C(W('a')));
        return r.seen.own.map((e) => e.ops[0].epoch);
      };
      expect(epochs(RULES)).toEqual([1, 1]);
      expect(epochs(TELLS_LAST)).toEqual([1, 0]);
    });

    it("rule 5: a subscriber's write that cannot be taken up inside a scope stays pending as a plain write, and the scope takes nothing more up", () => {
      const r = replica(false);
      const w = world();
      // the first subscriber writes `z` as it is told, and the clock raises from then on
      let wrote = false;
      w.hook = (kind, note) => {
        if (kind !== 'send' || note !== '0' || wrote) return;
        wrote = true;
        write(r, 'z', 'send');
        w.always = [['next']];
      };
      const threw = attempt(() =>
        perform(r, w, RULES, Og(W('a'), F, W('b'), F)),
      );
      expect(r.seen.refused).toBe(1);
      expect(threw?.error).toBeInstanceOf(Raised);
      expect(r.seen.stopped).toBe(1);
      // `a` went out bumped; `z` is still shown and pending; `b`, written after it, is gone
      expect(r.seen.own.map((e) => e.ops)).toEqual([
        [{ path: 'a', value: 1, cites: [], epoch: 1 }],
      ]);
      expect(r.doc).toEqual({ a: 1, z: 2, b: undefined });
      expect(waits(r)).toBe(true);
      atRest(r);
      settle(r, w, RULES);
      atEnd(r);
      // and then it goes out as a plain write
      expect(r.seen.own.at(-1)?.ops).toEqual([
        { path: 'z', value: 2, cites: [], epoch: 0 },
      ]);
      expect(r.seen.faults).toEqual([]);
    });

    /** A subscriber writes `z` in a body, and the clock raises from then until the scope ends. */
    const stoppedBy = (
      rules: Rules,
      body: (r: Replica, w: World) => void,
    ): { readonly r: Replica; readonly w: World; readonly threw: unknown } => {
      const r = replica(false);
      const w = world();
      let wrote = false;
      w.hook = (kind, note) => {
        if (kind !== 'send' || note !== '0' || wrote) return;
        wrote = true;
        write(r, 'z', 'send');
        w.always = [['next']];
      };
      const threw = attempt(() =>
        within(r, w, rules, 'override', { bump: true }, () => {
          write(r, 'a');
          attempt(() => flush(r, w, rules));
          expect(r.seen.stopped).toBe(1);
          w.always = [];
          body(r, w);
        }),
      );
      w.hook = undefined;
      return { r, w, threw: threw?.error };
    };

    it('rule 5: a stopped scope refuses a restore, and an emission and an envelope also when its body put the document back', () => {
      const tail: Tail = {
        envs: [
          {
            id: 't9',
            origin: 'm',
            version: 9,
            stamp: 900,
            ops: [{ path: 'c', value: 7009, cites: [], epoch: 0 }],
          },
        ],
        highWater: 9,
        floors: [],
        clockHigh: 900,
      };
      const undone =
        (call: (r: Replica, w: World, rules: Rules) => void) =>
        (rules: Rules) =>
        (r: Replica, w: World): void => {
          r.doc = r.baseline;
          attempt(() => call(r, w, rules));
        };
      const bodies = {
        restores:
          (rules: Rules) =>
          (r: Replica, w: World): void => {
            attempt(() => restore(r, w, rules, tail));
          },
        emits: undone((r, w, rules) => emit(r, w, rules, 'c', 7, false)),
        receives: undone((r, w, rules) => receive(r, w, rules, q(1, 'c'))),
      };
      for (const body of Object.values(bodies)) {
        const { r, w, threw } = stoppedBy(RULES, body(RULES));
        expect(threw).toBeInstanceOf(Raised);
        expect(r.seen.refused).toBe(1);
        expect(r.cells.get('c')).toBeUndefined();
        expect(r.doc).toEqual({ a: 1, z: 2 });
        perform(r, w, RULES, F);
        expect(sent(r)).toEqual([
          ['a', true, 1],
          ['z', true, 0],
        ]);

        // asked in a take-up only, the call goes through, and the set back takes what it brought
        // out of the document: the registers hold what is not shown
        const lax: Rules = { ...STOP_IN_TAKE_UP, restoresInBody: true };
        const late = stoppedBy(lax, body(lax));
        expect(late.r.cells.get('c')?.shown).toBeDefined();
        expect(late.r.doc['c']).toBeUndefined();
        atRest(late.r);
        expect(late.r.seen.faults).toContainEqual({
          kind: 'settled',
          what: 'c',
        });
      }
    });

    it('rule 5: a stopped scope refuses a seed and a scope, and the body of that scope does not run', () => {
      const { r, threw } = stoppedBy(RULES, (x, w) => {
        attempt(() => seed(x, w, RULES));
        attempt(() => perform(x, w, RULES, C(W('b'))));
        x.doc = x.baseline;
        attempt(() => seed(x, w, RULES));
      });
      expect(threw).toBeInstanceOf(Raised);
      expect(r.seen.refused).toBe(3);
      expect(ids(r.seen.own)).toEqual(['m1']);
      expect(r.seen.own[0].seed).toBeUndefined();
      expect(r.doc).toEqual({ a: 1, z: 2 });
    });

    it('rule 5: a settling whose last take-up raised once its write was taken up leaves nothing waiting: the scope goes on', () => {
      const r = replica(false);
      const w = world();
      let wrote = false;
      w.hook = (kind, note) => {
        if (kind !== 'send' || note !== '0' || wrote) return;
        wrote = true;
        write(r, 'z', 'send');
        w.always = [['behind-queued']];
      };
      const threw = attempt(() =>
        within(r, w, RULES, 'override', { bump: true }, () => {
          write(r, 'a');
          expect(attempt(() => flush(r, w, RULES))).toBeDefined();
          w.always = [];
          write(r, 'b');
        }),
      );
      expect(threw).toBeUndefined();
      expect(r.seen.stopped).toBe(0);
      expect(sent(r)).toEqual([
        ['a', true, 1],
        ['z', true, 0],
        ['b', true, 1],
      ]);
    });

    it('rule 5: a stopped scope raises at its end, also when its body destroyed the replica, and writes no document then', () => {
      const script = [Og(W('a'), F, W('b'), DESTROY)];
      const threw = (rules: Rules): boolean[] => {
        const calls = play(script, {
          rules,
          deferred: false,
          hook: 'sub-writes',
        }).w.calls;
        return Array.from({ length: calls }, (_, i) =>
          begin(script, {
            rules,
            deferred: false,
            hook: 'sub-writes',
            throwAt: [i],
          }),
        )
          .filter((x) => x.r.seen.stopped > 0)
          .map((x) => x.threw[0]);
      };
      expect(threw(RULES).length).toBeGreaterThan(2);
      expect(new Set(threw(RULES))).toEqual(new Set([true]));
      expect(new Set(threw(STOP_ENDS_WITH_REPLICA))).toEqual(new Set([false]));

      const { r } = stoppedBy(RULES, (x, w) => {
        write(x, 'b');
        destroy(x, w, RULES);
      });
      expect(r.doc).toEqual({ a: 1, z: 2, b: 3 });
    });

    /** Every place to raise in one script with two kinds of foreign code. */
    const everyRaise = (rules: Rules, script: Act[], ...hook: HookName[]) => {
      const setup = { rules, deferred: false, hook };
      const calls = play(script, setup).w.calls;
      return Array.from(
        { length: calls },
        (_, i) => play(script, { ...setup, throwAt: [i] }).r,
      );
    };
    const faultsOf = (rs: readonly Replica[]): Set<FaultKind> =>
      new Set(rs.flatMap((r) => r.seen.faults.map((f) => f.kind)));

    it("rule 5: what asked code writes in the plain take-up of a subscriber's write is not the scope's to send", () => {
      const runs = (rules: Rules): Replica[] =>
        everyRaise(
          rules,
          [Og(W('a'), F, W('a')), F],
          'sub-writes',
          'floor-of-z-writes',
        );
      const rs = runs(RULES);
      expect(faultsOf(rs)).toEqual(new Set());
      // `b` is asked code's: it always goes out, and never with the bump
      for (const r of rs.filter((x) => x.doc['z'] !== undefined))
        expect(sent(r)).toContainEqual(['b', true, 0]);
      expect(faultsOf(runs(SETTLES_ONCE))).toContain('bump');
    });

    it("rule 5: what asked code writes in the plain take-up of a subscriber's write is not the scope's to take back", () => {
      const runs = (rules: Rules): Replica[] =>
        everyRaise(
          rules,
          [Og(W('a'), F, W('a')), F],
          'sub-writes',
          'floor-of-z-writes',
        );
      const found = faultsOf(runs(BACK_TO_READ));
      expect(found).toContain('written-over');
      expect(found).toContain('never-sent');
    });

    it('rule 5: a call refused in a stopped scope raises what stopped it, and the scope what was raised first', () => {
      const refusals = (rules: Rules) => {
        const { r, w } = begin([Og(W('a'), F, E('b'))], {
          rules,
          deferred: false,
          hook: 'sub-writes',
          // the first subscriber's telling of `a`, and then the diff of `z`
          throwAt: [6, 9],
        });
        expect(w.raises.map((x) => x.kind)).toEqual(['send', 'added']);
        expect(r.seen.stopped).toBe(1);
        expect(r.seen.thrown.has(w.raises[0].error)).toBe(true);
        return r.seen.faults.map((f) => f.kind);
      };
      expect(refusals(RULES)).toEqual([]);
      expect(refusals(REFUSES_WITH_FIRST).sort()).toEqual([
        'cancelled',
        'refused-other',
      ]);
    });

    it('rule 5: a body that caught an earlier raise: the scope raises what was raised first in the call that stopped it', () => {
      const r = replica(false);
      const w = world();
      let floors = 0;
      const wrote = new Set<string>();
      w.hook = (kind, note, about) => {
        // the emission's floor, and the one asked for `z`
        if (kind === 'floor' && [1, 4].includes(++floors))
          w.throwAt = new Set([w.calls - 1]);
        if (kind !== 'send' || note !== '0' || about !== 'm2') return;
        if (wrote.has('z')) return;
        wrote.add('z');
        write(r, 'z', 'send');
      };
      const threw = attempt(() =>
        perform(r, w, RULES, Og(E('a'), W('a'), F, W('b'), F)),
      );
      expect(w.raises.map((x) => x.kind)).toEqual(['floor', 'floor']);
      expect(threw?.error).toBe(w.raises[1].error);
      expect(r.seen.stopped).toBe(1);
      w.hook = undefined;
      atRest(r);
      settle(r, w, RULES);
      atEnd(r);
      expect(r.seen.faults).toEqual([]);
    });

    it('rule 5: a body that catches the stop and lets another raise go: the scope raises what stopped it', () => {
      const own = new Error('of the body');
      const run = (rules: Rules): ReturnType<typeof stoppedBy> =>
        stoppedBy(rules, () => {
          throw own;
        });
      const { r, w, threw } = run(RULES);
      expect(w.raises.length).toBe(1);
      expect(threw).toBe(w.raises[0].error);
      expect(r.doc).toEqual({ a: 1, z: 2 });
      expect(run(BODY_RAISE_WINS).threw).toBe(own);

      // a refused call the body did not catch, where a subscriber raised before the stop
      const refused = (rules: Rules): boolean => {
        const x = replica(false);
        const v = world([6, 9]);
        v.hook = hookOf('sub-writes', x, v, rules);
        const raised = attempt(() =>
          within(x, v, rules, 'override', { bump: true }, () => {
            write(x, 'a');
            attempt(() => flush(x, v, rules));
            flush(x, v, rules);
          }),
        );
        expect(v.raises.map((y) => y.kind)).toEqual(['send', 'added']);
        expect(x.seen.refused).toBe(1);
        return raised?.error === v.raises[0].error;
      };
      expect(refused(RULES)).toBe(true);
      expect(refused(BODY_RAISE_WINS)).toBe(false);
    });

    it('rule 5: a call made in a stopped scope is refused with the raise that stopped it, whichever call it is', () => {
      const { r, w } = stoppedBy(RULES, (x, v) => {
        const stop = v.raises[0].error;
        for (const act of [
          F,
          E('b'),
          R(q(1, 'b')),
          SEED,
          RESTORE,
          O(W('b')),
          C(),
        ])
          expect(attempt(() => perform(x, v, RULES, act))?.error).toBe(stop);
      });
      expect(r.seen.refused).toBe(7);
      expect(w.raises.length).toBe(1);
      expect(kindsOf(pairSweep(REFUSES_WITH_FIRST, 40))).toContain(
        'refused-other',
      );
    });

    it('rule 5: in a stopped scope a capture answers, takes nothing up and raises nothing', () => {
      const r = replica(false);
      const w = world();
      w.hook = (kind, note) => {
        if (kind !== 'send' || note !== '0' || w.always.length) return;
        write(r, 'z', 'send');
        w.always = [['next']];
      };
      attempt(() => perform(r, w, RULES, Og(W('a'), F, W('b'), CAP)));
      expect(r.seen.stopped).toBe(1);
      expect(w.raises.length).toBe(1);
      expect(r.seen.refused).toBe(0);
      expect(r.seen.frontier).toBe(r.arrivals);
      expect(ids(r.seen.own)).toEqual(['m1']);
      expect(r.doc).toEqual({ a: 1, z: 2, b: undefined });
      atRest(r);
      expect(r.seen.faults).toEqual([]);
    });

    it('rule 5: on a replica that has ended a stopped scope sets no document back', () => {
      speaks(BACK_ON_ENDED, 'set-ended');
    });

    it('rule 5: without a driver a receive in a body tells nobody, and the scope tells once its conditions have ended', () => {
      const run = (rules: Rules, deferred: boolean) => {
        const r = replica(deferred);
        const w = world();
        const during: string[][] = [];
        within(r, w, rules, 'override', { bump: true }, () => {
          write(r, 'a');
          perform(r, w, rules, R(q(1, 'b')));
          during.push(...r.seen.called.map(ids));
        });
        return { during, r };
      };
      const { during, r } = run(RULES, true);
      expect(during).toEqual([[], []]);
      expect(r.seen.called.map(ids)).toEqual([['m1'], ['m1']]);
      expect(run(RULES, false).during).toEqual([['m1'], ['m1']]);
      expect(run(RECEIVE_TELLS, true).during).toEqual([['m1'], ['m1']]);
      speaks(RECEIVE_TELLS, 'told-by-receive');
    });

    it('rule 5: the hundredth take-up of one settling stops the scope', () => {
      const run = (rules: Rules, hook: HookName): Played =>
        play([Og(W('a'), F, W('b')), F], { rules, deferred: false, hook });
      const { r, w, threw } = run(RULES, 'sub-writes-120');
      expect(threw[0]).toBe(true);
      expect(w.raises.map((x) => x.error.constructor)).toEqual([Unending]);
      expect(r.seen.stopped).toBe(1);
      expect(r.doc['b']).toBeUndefined();
      expect(r.seen.faults).toEqual([]);
      expect(sent(r).filter(([, , epoch]) => epoch > 0)).toEqual([
        ['a', true, 1],
      ]);
      // a hundred plain take-ups after that of `a`
      const stops = begin([Og(W('a'), F, W('b'))], {
        rules: RULES,
        deferred: false,
        hook: 'sub-writes-120',
      });
      expect(stops.r.seen.own.length).toBe(101);
      expect(run(RULES, 'sub-writes-100').threw).toEqual([false, false]);
      expect(run(RULES, 'sub-writes-101').threw[0]).toBe(true);
      const goesOn = run(BOUND_GOES_ON, 'sub-writes-120');
      expect(goesOn.r.seen.faults.map((f) => f.kind)).toContain('bump');
      // a subscriber that writes five times is far from the bound
      expect(run(RULES, 'sub-writes-5').threw).toEqual([false, false]);
      expect(run(BOUND_OF_THREE, 'sub-writes-5').threw[0]).toBe(true);
    });

    it('rule 5: a scope a subscriber opens does not open while a write is queued and untold', () => {
      const run = (rules: Rules) => {
        const r = replica(false, 'm', true);
        const w = world();
        let opened: boolean | undefined;
        perform(r, w, rules, CAP);
        // `b`, and then `a` with a bump, wait untold: a watcher raised as each was queued
        w.always = [['behind-queued']];
        attempt(() => perform(r, w, rules, O(W('b'))));
        attempt(() => perform(r, w, rules, E('a', true)));
        expect(ids(r.queue)).toEqual(['m1', 'm2']);
        w.always = [['send', '1']];
        // told of the first, a subscriber commits `a` on the frontier from before both
        w.hook = (kind, note, about) => {
          if (kind !== 'send' || note !== '0' || about !== 'm1') return;
          opened = false;
          perform(r, w, rules, { t: 'commit', body: [W('a')] }, true);
          opened = true;
        };
        attempt(() => perform(r, w, rules, F));
        w.hook = undefined;
        atRest(r);
        settle(r, w, rules);
        atEnd(r);
        return { r, opened };
      };
      const ended = run(RULES);
      expect(ended.opened).toBe(false);
      expect(ended.r.seen.leftUntold).toBe(1);
      expect(ids(ended.r.seen.own)).toEqual(['m1', 'm2']);
      expect(ended.r.seen.faults).toEqual([]);
      const past = run(OPENS_PAST_RAISE);
      expect(past.r.seen.own.at(-1)?.ops[0]).toMatchObject({
        path: 'a',
        epoch: 0,
      });
      expect(past.r.seen.faults.map((f) => f.kind)).toEqual(['floor']);
    });

    it('rule 5: nor does a scope opened inside the one a subscriber opened', () => {
      const run = (rules: Rules): Replica => {
        const r = replica(false, 'm', true);
        const w = world();
        perform(r, w, rules, CAP);
        write(r, 'b');
        w.always = [['send', '1']];
        let opened = false;
        w.hook = (kind, note) => {
          if (kind !== 'send' || note !== '0' || opened) return;
          opened = true;
          // the emission waits untold behind the write that met a raise
          perform(r, w, rules, Cg(E('a', true), C(W('a'))), true);
        };
        attempt(() => perform(r, w, rules, F));
        w.hook = undefined;
        settle(r, w, rules);
        atEnd(r);
        return r;
      };
      expect(ids(run(RULES).seen.own)).toEqual(['m1', 'm2']);
      expect(run(RULES).seen.faults).toEqual([]);
      expect(run(OPENS_PAST_RAISE).seen.faults.map((f) => f.kind)).toEqual([
        'floor',
      ]);
    });

    it('an emission is made or it raises, and one that raised is not shown', () => {
      speaks(EMIT_GIVES_UP, 'undone');
      speaks(EMIT_SHOWS_FIRST, 'left');
    });

    it('W3: a call a subscriber makes behind a telling that has met a raise returns with its write untold, and that write is told later', () => {
      for (const scoped of [false, true]) {
        const r = replica(false);
        const w = world();
        write(r, 'a');
        w.always = [['send', '0']];
        let nested: unknown;
        w.hook = (kind, note, about) => {
          if (kind !== 'send' || note !== '1' || about !== 'm1') return;
          if (!scoped) write(r, 'b', 'send');
          const threw = attempt(() =>
            perform(r, w, RULES, scoped ? C(W('b'), F) : F, true),
          );
          nested = {
            threw: threw?.error,
            told: r.seen.called.map(ids),
            queue: ids(r.queue),
          };
        };
        const threw = attempt(() => perform(r, w, RULES, F));
        expect(nested).toEqual({
          threw: undefined,
          told: [['m1'], ['m1']],
          queue: ['m1', 'm2'],
        });
        expect(threw?.error).toBe(w.raises[0].error);
        atRest(r);
        settle(r, w, RULES);
        atEnd(r);
        expect(r.seen.called.map(ids)).toEqual([
          ['m1', 'm2'],
          ['m1', 'm2'],
        ]);
        expect(r.seen.faults).toEqual([]);
      }
    });

    it('W9: what a subscriber writes during a flush that returned is pending after it, and the next flush sends it', () => {
      const { r, w, threw } = begin([W('a'), F], {
        rules: RULES,
        deferred: false,
        hook: 'sub-writes',
      });
      expect(threw).toEqual([false, false]);
      expect(r.doc).toEqual({ a: 1, z: 2 });
      expect(r.baseline).toEqual({ a: 1 });
      expect(ids(r.seen.own)).toEqual(['m1']);
      settle(r, w, RULES);
      atEnd(r);
      expect(waits(r)).toBe(false);
      expect(ids(r.seen.own)).toEqual(['m1', 'm2']);
      expect(r.seen.faults).toEqual([]);
    });

    it('rule 6: a scope is whole or not at all', () => {
      speaks(SCOPE_PENDING, 'not-back', 'bump', 'cites-unseen');
      speaks(BACK_REFUSED_PENDS, 'not-back', 'bump');
      speaks(BODY_GOES_ON, 'not-whole');
      speaks(ASKED_STAYS, 'bump');
      speaks(REFUSED_GOES_ON, 'went-on');
      speaks(REFUSED_STAYS_INSIDE, 'went-on');
    });

    it('rules 7 and 9: a seed and a destroy', () => {
      speaks(SEED_TODAY, 'unheld', 'doc-register', 'floor', 'recent');
      speaks(DESTROY_TODAY, 'alive', 'bump');
    });

    it('rule 9: the body of a scope that a subscriber opens as destroy tells it still runs, and nothing of it is taken up', () => {
      const { r } = play([W('a'), R(q(1, 'b')), DESTROY], {
        rules: RULES,
        deferred: true,
        hook: 'sub-overrides',
      });
      expect(r.seen.bodiesEnded).toBe(1);
      expect(ids(r.seen.own)).toEqual(['m1']);
      expect(r.seen.called.map(ids)).toEqual([['m1'], ['m1']]);
      expect(r.doc['z']).toBeDefined();
      expect(r.cells.get('z')).toBeUndefined();
      expect(r.seen.faults).toEqual([]);
    });
  });

  describe('the checks no rule set reaches speak on a state spoiled by hand', () => {
    const kinds = (r: Replica): FaultKind[] => r.seen.faults.map((f) => f.kind);

    it('a value nobody wrote, a write left waiting, an envelope queued and not held, the number of a peer over nothing, a flag left set, a subscriber told inside a receive', () => {
      const a = replica(false);
      a.doc = { a: 999 };
      attempt(() => perform(a, world(), RULES, F));
      expect(kinds(a)).toContain('nobody-wrote');

      const b = replica(false);
      write(b, 'a');
      atEnd(b);
      expect(kinds(b)).toContain('waits');

      const c = replica(false);
      c.queue.push(q(1, 'a'));
      atRest(c);
      expect(kinds(c)).toContain('queued-unheld');

      const e = replica(false);
      e.numbers.set('q', 3);
      atRest(e);
      expect(kinds(e)).toContain('peer-number');

      const d = replica(false);
      d.busy = 1;
      atRest(d);
      expect(kinds(d)).toContain('left-set');
      attempt(() => tell(d, world(), 0, q(1, 'a'), false));
      expect(kinds(d)).toContain('told-inside');
    });
  });

  describe('a scope whose take-up raises (rule 6)', () => {
    /** `a` is written and sent; then an override writes `a` and `b`, and its take-up raises. */
    const run = (
      always: NonNullable<Setup['always']>,
      hook: HookName = 'none',
    ): { readonly r: Replica; readonly w: World; readonly threw: unknown } => {
      const r = replica(false);
      const w = world();
      perform(r, w, RULES, W('a'));
      perform(r, w, RULES, F);
      w.always = [...always];
      w.hook = hookOf(hook, r, w, RULES);
      const threw = attempt(() => perform(r, w, RULES, O(W('a'), W('b'))));
      atRest(r);
      settle(r, w, RULES);
      atEnd(r);
      return { r, w, threw: threw?.error };
    };

    it('the document goes back, the call raises, and nothing of the scope is sent', () => {
      const { r, threw } = run([['next']]);
      expect(threw).toBeInstanceOf(Raised);
      expect(r.doc).toEqual({ a: 1 });
      expect(ids(r.seen.own)).toEqual(['m1']);
      expect(r.seen.wentBack).toBe(1);
      expect(r.seen.faults).toEqual([]);
    });

    it('asked code that writes the document in the take-up makes it raise, and its write goes back too', () => {
      for (const always of [[], [['next']]] as const) {
        const { r, w, threw } = run([...always], 'floor-writes');
        expect(threw).toBeInstanceOf(always.length ? Raised : Wrote);
        expect(r.seen.wroteInTake).toBe(1);
        expect(r.doc).toEqual({ a: 1 });
        expect(ids(r.seen.own)).toEqual(['m1']);
        expect(w.raises.length).toBe(1);
        expect(r.seen.faults).toEqual([]);
      }
    });

    it("an edit asked code makes inside a unit the scope wrote carries the scope's write: kept on top, it would go out bare", () => {
      const run2 = (rules: Rules): Played =>
        play([O(W(UNIT)), F], {
          rules,
          deferred: false,
          hook: 'floor-edits-unit',
          // the clock
          throwAt: [2],
        });
      const { r, threw } = run2(RULES);
      expect(threw).toEqual([true, false]);
      expect(r.seen.own).toEqual([]);
      expect(r.seen.faults).toEqual([]);
      const kept = run2(KEEPS_ON_TOP).r;
      expect(kept.seen.own.map((e) => e.ops[0].epoch)).toEqual([0]);
      expect(kept.seen.faults.map((f) => f.kind)).toEqual([
        'carried',
        'stays-here',
      ]);
    });

    it('a fold that writes in the take-up: nothing of the scope is taken up', () => {
      const r = replica(false);
      const w = world();
      w.hook = hookOf('fold-writes', r, w, RULES);
      const threw = attempt(() => perform(r, w, RULES, O(W('a'))));
      expect(threw?.error).toBeInstanceOf(Wrote);
      expect(r.seen.own).toEqual([]);
      expect(r.cells.size).toBe(0);
      expect(waits(r)).toBe(false);
      atRest(r);
      expect(r.seen.faults).toEqual([]);
    });

    /** One scope whose body goes on after a raise, with one kind of foreign code. */
    const scope = (
      rules: Rules,
      hook: HookName,
      body: readonly Act[],
      throwAt: readonly number[] = [],
    ) => {
      const { r, w, threw } = begin([Og(...body)], {
        rules,
        deferred: false,
        hook,
        throwAt,
      });
      const doc = r.doc;
      settle(r, w, rules);
      atEnd(r);
      return {
        r,
        doc,
        threw: threw[0],
        raises: w.raises.map((x) => x.error.constructor),
        faults: [...new Set(r.seen.faults.map((f) => f.kind))],
      };
    };

    it('asked code that writes in a flush of the body, or in an emission there: nothing of the scope goes out, also when the body goes on', () => {
      for (const [inner, hook] of [
        [[W('a'), F], 'floor-writes-z'],
        [[W('a'), F], 'floor-writes'],
        [[E('a')], 'floor-writes-z'],
        // a fold, seen before the number
        [[W('a'), F], 'fold-writes'],
        [[E('a')], 'fold-writes'],
      ] as const) {
        const got = scope(RULES, hook, [...inner, W('b')]);
        expect(got.threw).toBe(true);
        expect(got.raises).toEqual([Wrote]);
        expect(got.r.seen.stopped).toBe(1);
        expect(got.doc).toEqual({});
        expect(got.r.seen.own).toEqual([]);
        expect(got.faults).toEqual([]);
      }
      // a call made after it is refused with the same raise
      const refused = scope(RULES, 'floor-writes', [
        W('a'),
        F,
        W('b'),
        F,
        R(q(1, 'b')),
      ]);
      expect(refused.r.seen.refused).toBe(2);
      expect(refused.doc).toEqual({});
      expect(refused.faults).toEqual([]);
    });

    it('a body that went on after it would leave the scope neither whole nor taken back', () => {
      for (const hook of ['floor-writes-z', 'floor-writes'] as const) {
        const got = scope(BODY_GOES_ON, hook, [W('a'), F, W('b')]);
        expect(got.threw).toBe(false);
        expect(sent(got.r)).toEqual([['b', true, 1]]);
        expect(got.faults).toEqual(['not-whole']);
      }
    });

    it('a scope opened in the body whose opening takes the write of the body up: the scope around it is the one stopped', () => {
      const got = scope(RULES, 'floor-writes', [W('a'), C(W('b')), W('b')]);
      expect(got.threw).toBe(true);
      expect(got.doc).toEqual({});
      expect(got.r.seen.own).toEqual([]);
      expect(got.faults).toEqual([]);
    });

    it('asked code that writes in a receive of the body: the call raises, only that write goes back, and the scope goes on', () => {
      const body = [W('a'), R(q(1, 'b')), W('c')];
      // seen before the registers took the envelope, the receive did not happen
      for (const hook of ['observe-writes-z', 'fold-of-peer-writes'] as const) {
        const got = scope(RULES, hook, body);
        expect(got.threw).toBe(false);
        expect(got.raises).toEqual([Wrote]);
        expect(got.r.seen.stopped).toBe(0);
        expect(got.r.numbers.get('q')).toBeUndefined();
        expect(got.doc).toEqual({ a: 1, c: 3 });
        expect(sent(got.r)).toEqual([
          ['a', true, 1],
          ['c', true, 1],
        ]);
        expect(got.faults).toEqual([]);
      }
      // a watcher is called once they took it: the receive stands
      for (const hook of ['notify-writes', 'base-watcher-writes'] as const) {
        const got = scope(RULES, hook, body);
        expect(got.threw).toBe(false);
        expect(got.raises).toEqual([Wrote]);
        expect(got.r.numbers.get('q')).toBe(1);
        expect(got.doc).toEqual({ a: 1, b: 9001, c: 3 });
        expect(got.faults).toEqual([]);
      }
      for (const hook of [
        'observe-writes-z',
        'fold-of-peer-writes',
        'notify-writes',
        'base-watcher-writes',
      ] as const)
        expect(scope(ASKED_STAYS, hook, body).faults).toEqual([
          'bump',
          'stays-here',
        ]);
    });

    it('asked code that writes as a seed is made in the body: the call raises, only that write goes back, and the scope goes on', () => {
      const body = [W('a'), SEED, W('c')];
      for (const hook of ['clock-2-writes', 'fold-2-writes'] as const) {
        const got = scope(RULES, hook, body);
        expect(got.threw).toBe(false);
        expect(got.raises).toEqual([Wrote]);
        expect(got.r.seen.stopped).toBe(0);
        expect(got.r.seen.own.some((e) => e.seed)).toBe(false);
        expect(got.doc).toEqual({ a: 1, c: 3 });
        expect(got.faults).toEqual([]);
        expect(scope(ASKED_STAYS, hook, body).faults).toContain('bump');
      }
      // a watcher is called once the registers have it: the seed stands
      const late = scope(RULES, 'queued-2-writes', body);
      expect(late.threw).toBe(false);
      expect(late.raises).toEqual([Wrote]);
      expect(late.r.seen.own.some((e) => e.seed)).toBe(true);
      expect(late.doc).toEqual({ a: 1, c: 3 });
      expect(late.faults).toEqual([]);
      expect(scope(ASKED_STAYS, 'queued-2-writes', body).faults).toContain(
        'bump',
      );
    });

    it('a seed in the body of a commit whose fold writes leaves the registers, the floors, the numbers and the recent list as they were', () => {
      for (const nth of [1, 2]) {
        const r = replica(false);
        const w = world();
        for (const act of [O(W('a')), CAP, W('b'), F])
          perform(r, w, RULES, act);
        const held = (): unknown => [
          [...r.cells].map(([p, c]) => [p, [...c.sibs], c.shown]),
          [...r.floors],
          [...r.numbers],
          ids(r.recent),
          r.doc,
        ];
        const before = held();
        let folds = 0;
        w.hook = (kind) => {
          if (kind === 'own-fold' && ++folds === nth) write(r, 'z', kind);
        };
        perform(r, w, RULES, Cg(SEED));
        expect(w.raises.map((x) => x.error.constructor)).toEqual([Wrote]);
        expect(held()).toEqual(before);
        w.hook = undefined;
        atRest(r);
        settle(r, w, RULES);
        atEnd(r);
        expect(r.seen.faults).toEqual([]);
      }
    });

    describe('a set back that is refused', () => {
      /** The document refuses every set that takes a path away: `on` is what asked code does. */
      const refusing = (
        rules: Rules,
        script: readonly Act[],
        on: (kind: Kind, r: Replica, w: World, note?: string) => void,
      ) => {
        const r = replica(false);
        const w = world();
        r.same = (was, next) =>
          Object.keys(next).length < Object.keys(was).length;
        w.hook = (kind, note) => on(kind, r, w, note);
        const threw = script.map((act) => {
          const out = attempt(() => perform(r, w, rules, act));
          atRest(r);
          return out?.error;
        });
        const left = r.doc;
        r.same = undefined;
        settle(r, w, rules);
        const before = r.seen.own.length;
        // the next write of the app, at a path of its own
        perform(r, w, rules, W('d'));
        settle(r, w, rules);
        atEnd(r);
        return {
          r,
          threw,
          left,
          sent: sent(r).slice(0, before),
          next: r.seen.own
            .slice(before)
            .map((e) => e.ops.map((op) => [op.path, op.epoch])),
          faults: [...new Set(r.seen.faults.map((f) => f.kind))],
        };
      };
      /** Asked code writes `path` at the nth call of a kind. */
      const writesAt = (kind: Kind, n: number, path: string) => {
        let at = 0;
        return (k: Kind, r: Replica): void => {
          if (k === kind && ++at === n) write(r, path, k);
        };
      };

      const PLACES: readonly (readonly [
        string,
        readonly Act[],
        Kind,
        number,
        readonly string[],
      ])[] = [
        ['a receive of the body', [W('a'), R(q(1, 'b'))], 'observe', 1, ['a']],
        ['a flush of the body', [W('a'), F], 'next', 1, []],
        ['an emission of the body', [E('a')], 'next', 1, []],
        ['a watcher in the body', [W('a'), F], 'behind-own', 1, ['a']],
        ['the take-up it closes with', [W('a')], 'next', 1, []],
        ['a watcher as it closes', [W('a')], 'behind-own', 1, ['a']],
      ];

      it.each(PLACES)(
        'in %s: the scope and the one around it stop, nothing that was left shown is sent, and the next write goes out alone',
        (_, body, kind, n, went) => {
          for (const guarded of [false, true]) {
            const inner: Act = {
              t: 'override',
              body: [...body, W('b')],
              guarded,
            };
            const script = [Og(inner, W('c'))];
            const got = refusing(RULES, script, writesAt(kind, n, 'z'));
            expect(got.threw[0]).toBeInstanceOf(Wrote);
            expect(got.left['z']).toBeDefined();
            expect(got.sent.map(([path]) => path)).toEqual(went);
            expect(got.next).toEqual([[['d', 0]]]);
            expect(got.r.seen.stopped).toBeGreaterThan(0);
            expect(got.faults).toEqual([]);
          }
          const waited = refusing(
            ASKED_WAITS,
            [O(O(...body))],
            writesAt(kind, n, 'z'),
          );
          expect(waited.sent).toContainEqual(['z', true, 0]);
          expect(waited.faults).toContain('stays-here');
        },
      );

      it('it stops the scope around also when asked code wrote nothing', () => {
        const script = [Og(O(W('a')), W('c'))];
        const raises = (kind: Kind, _: Replica, w: World): void => {
          w.always = kind === 'next' && w.calls < 6 ? [['next']] : [];
        };
        const got = refusing(RULES, script, raises);
        expect(got.threw[0]).toBeInstanceOf(Raised);
        expect(got.sent).toEqual([]);
        expect(got.next).toEqual([[['d', 0]]]);
        expect(got.faults).toEqual([]);
        const inside = refusing(REFUSED_STAYS_INSIDE, script, raises);
        expect(inside.sent).toEqual([['c', true, 1]]);
        expect(inside.faults).toEqual(['went-on']);
      });

      it('in a scope a subscriber opened as the body tells: the scope that was telling stops as well, also when the subscriber caught the raise', () => {
        for (const guarded of [false, true]) {
          let opened = false;
          let caught: unknown;
          const on = (
            kind: Kind,
            r: Replica,
            w: World,
            note?: string,
          ): void => {
            if (kind === 'send' && note === '0' && !opened) {
              opened = true;
              const out = attempt(() => perform(r, w, rules, O(W(UNIT)), true));
              caught = out?.error;
              if (!guarded && out) throw out.error;
              // what the subscriber caught is no call's to throw
              if (out) r.seen.forgiven.add(out.error);
            } else if (kind === 'next' && opened && !caught)
              write(r, UNIT, 'next');
          };
          let rules = RULES;
          const script = [O(W('c'), F, W(UNIT))];
          const got = refusing(rules, script, on);
          expect(caught).toBeInstanceOf(Wrote);
          expect(got.threw[0]).toBe(caught);
          expect(got.sent).toEqual([['c', true, 1]]);
          expect(got.next).toEqual([[['d', 0]]]);
          expect(got.faults).toEqual([]);

          opened = false;
          caught = undefined;
          rules = REFUSED_STAYS_TOLD;
          if (!guarded) continue;
          const told = refusing(rules, script, on);
          expect(told.sent.map(([path]) => path)).toEqual(['c', UNIT]);
          expect(told.faults).toEqual(['went-on']);
        }
      });

      it('a watcher that writes as the baseline moves: that is shown and not sent either', () => {
        const on = () => {
          let left = 4;
          const floor = writesAt('next', 1, 'z');
          return (kind: Kind, r: Replica): void => {
            floor(kind, r);
            if (kind === 'behind-base' && left-- > 0) write(r, 'b', kind);
          };
        };
        const got = refusing(RULES, [O(W('a'))], on());
        expect(got.left['b']).toBeDefined();
        expect(got.sent).toEqual([]);
        expect(got.next).toEqual([[['d', 0]]]);
        expect(got.faults).toEqual([]);
        const once = refusing(MOVES_ONCE, [O(W('a'))], on());
        expect(once.sent).toEqual([['b', true, 0]]);
        expect(once.faults).toEqual(['stays-here']);
      });

      it('a watcher that writes on top of a set back that was installed: the same', () => {
        for (const body of [[W('a')], [W('a'), F], [E('a')]] as const) {
          const run1 = (rules: Rules) => {
            const r = replica(false);
            const w = world();
            let wrote = 0;
            w.hook = (kind) => {
              if (kind === 'next' && !wrote++) write(r, 'z', kind);
              if (kind === 'notify' && wrote < 3) {
                wrote = 3;
                write(r, 'b', kind);
              }
            };
            const threw = attempt(() =>
              perform(r, w, rules, O(O(...body), W('c'))),
            );
            settle(r, w, rules);
            atEnd(r);
            return { r, threw: threw?.error };
          };
          const { r, threw } = run1(RULES);
          expect(threw).toBeInstanceOf(Wrote);
          expect(r.seen.writtenOver).toBeGreaterThan(0);
          expect(r.seen.own).toEqual([]);
          expect(r.seen.faults).toEqual([]);
          expect(run1(ASKED_WAITS).r.seen.faults.map((f) => f.kind)).toContain(
            'stays-here',
          );
        }
      });
    });

    it('a watcher that writes is called once the write is taken up: the call raises, that write goes out, and what the watcher wrote goes back', () => {
      for (const kind of ['behind-own', 'behind-queued'] as const) {
        const r = replica(false);
        const w = world();
        let wrote = false;
        w.hook = (k) => {
          if (k !== kind || wrote) return;
          wrote = true;
          write(r, 'b', k);
        };
        const threw = attempt(() => perform(r, w, RULES, O(W('a'))));
        expect(threw?.error).toBeInstanceOf(Wrote);
        expect(ids(r.queue)).toEqual(['m1']);
        expect(r.doc).toEqual({ a: 1 });
        settle(r, w, RULES);
        atEnd(r);
        expect(ids(r.seen.own)).toEqual(['m1']);
        expect(r.seen.faults).toEqual([]);
      }
    });

    it('a set back the document refuses is tried again, and nothing of the write is sent', () => {
      const { r, threw } = run([['next'], ['equal']]);
      expect(threw).toBeInstanceOf(Raised);
      expect(r.seen.refusedBack).toBe(1);
      expect(r.seen.setRight).toBe(1);
      expect(r.doc).toEqual({ a: 1 });
      expect(ids(r.seen.own)).toEqual(['m1']);
      expect(r.seen.faults).toEqual([]);
    });
  });

  describe('the choice in rule 4, and what the other option does', () => {
    it('told again, each subscriber with its own place in the queue: one that keeps raising is told of the same write on every flush, hears nothing after it, and the queue keeps every write', () => {
      expect(kindsOf(sweep(TELL_AGAIN, false))).toContain('told-twice');

      const script = [W('a'), F, W('b'), F, W('a'), F];
      const always: Setup['always'] = [['send', '1']];

      const again = begin(script, {
        rules: TELL_AGAIN,
        deferred: false,
        always,
      });
      expect(again.threw).toEqual([false, true, false, true, false, true]);
      expect(ids(again.r.seen.own)).toEqual(['m1', 'm2', 'm3']);
      expect(ids(again.r.queue)).toEqual(['m1', 'm2', 'm3']);
      expect(again.r.seen.called.map(ids)).toEqual([
        ['m1', 'm2', 'm3'],
        ['m1', 'm1', 'm1'],
      ]);

      const once = begin(script, { rules: RULES, deferred: false, always });
      expect(once.threw).toEqual([false, true, false, true, false, true]);
      expect(ids(once.r.seen.own)).toEqual(['m1', 'm2', 'm3']);
      expect(once.r.queue).toEqual([]);
      expect(once.r.seen.called.map(ids)).toEqual([
        ['m1', 'm2', 'm3'],
        ['m1', 'm2', 'm3'],
      ]);
      expect(once.r.seen.faults).toEqual([]);
    });
  });

  describe('what the rules cost', () => {
    it('a clock that raises every time keeps every write and every envelope out, and one clean flush mends it', () => {
      const script = [W('a'), F, R(q(1, 'b')), O(W('b')), W('a'), T];
      for (const deferred of [false, true]) {
        const { r, w, threw } = begin(script, {
          rules: RULES,
          deferred,
          always: [['next']],
        });
        // every call that takes the own write up raises; a write to the document cannot
        expect(threw).toEqual([false, true, true, true, false, true]);
        expect(r.seen.own).toEqual([]);
        expect(r.numbers.get('q')).toBeUndefined();
        settle(r, w, RULES);
        atEnd(r);
        expect(r.seen.faults).toEqual([]);
        // the scope's body never ran, and the two writes of one path go out as one
        expect(r.seen.own.map((e) => e.ops.map((op) => op.path))).toEqual([
          ['a'],
        ]);
      }
    });
  });

  describe('a restored tail (rule 8)', () => {
    const own = (version: number, path: string, epoch = 0): Env => ({
      id: `m${version}`,
      origin: 'm',
      version,
      stamp: 10 * version,
      ops: [{ path, value: 7000 + version, cites: [], epoch }],
    });
    const TAIL: Tail = {
      envs: [own(1, 'a'), own(2, 'b', 1), own(3, 'a')],
      highWater: 4,
      // `z` is in no envelope of the tail: its floor is known from the stored floors alone
      floors: [
        ['b', 1],
        ['z', 3],
      ],
      clockHigh: 50,
    };

    /** Everything the replica holds but its clock. */
    const picture = (r: Replica): string => {
      const pairs = <V>(m: Iterable<readonly [string, V]>): [string, V][] =>
        [...m]
          .map(([k, v]): [string, V] => [k, v])
          .sort(([a], [b]) => (a < b ? -1 : 1));
      const shown = (d: Doc): [string, number][] =>
        pairs(Object.entries(d)).filter(
          (x): x is [string, number] => x[1] !== undefined,
        );
      return JSON.stringify({
        cells: pairs(r.cells).map(([p, c]) => [
          p,
          pairs(c.sibs),
          pairs(c.water),
          c.shown,
        ]),
        floors: pairs(r.floors),
        numbers: pairs(r.numbers),
        recent: ids(r.recent),
        queue: ids(r.queue),
        doc: shown(r.doc),
        baseline: shown(r.baseline),
      });
    };

    /** Every envelope of the tail is held and numbered. */
    const whole = (r: Replica): boolean =>
      r.cells.get('a')?.sibs.get(r.me)?.s === 30 &&
      r.cells.get('b')?.sibs.get(r.me)?.s === 20 &&
      r.numbers.get(r.me) === TAIL.highWater &&
      r.floors.get('b') === 1 &&
      TAIL.envs.every((e) => r.recent.includes(e));

    type Start = 'empty' | 'pending' | 'peer';
    const STARTS: readonly Start[] = ['empty', 'pending', 'peer'];

    const run = (
      rules: Rules,
      start: Start,
      throwAt: readonly number[],
    ): { readonly r: Replica; readonly w: World; readonly state: string } => {
      const r = replica(false);
      const w = world();
      // a peer's write, bumped, is held before the restore; or a write of this life is pending
      if (start === 'peer') perform(r, w, rules, R(q(1, 'a', 1)));
      if (start === 'pending') write(r, 'b');
      w.calls = 0;
      w.throwAt = new Set(throwAt);
      const before = picture(r);
      const threw = attempt(() => api(r, w, () => restore(r, w, rules, TAIL)));
      if (threw && !expected(threw.error)) throw threw.error;
      // `ended`: nothing of the tail is in, and the replica mints nothing any more (rule 8).
      // `none`: nothing of it is in and the replica lives
      const state =
        picture(r) === before
          ? r.dead
            ? 'ended'
            : 'none'
          : whole(r) && !r.dead
            ? 'whole'
            : 'half';
      if (state === 'half') return { r, w, state };
      // a replica that was handed a tail and still mints, mints above it
      const above = (): void => {
        for (const e of r.seen.own)
          if (e.version <= TAIL.highWater || e.stamp <= TAIL.clockHigh)
            fault(r, 'below-tail', `${e.id}@${e.stamp}`);
      };
      // what was pending as the replica ended is shown and in no register, as after a destroy
      if (state === 'ended')
        for (const x of r.seen.written.values()) if (!x.stamped) x.over = true;
      if (state === 'whole') {
        above();
        noteTail(r.seen, TAIL);
      }
      atRest(r);
      // a write after the restore goes out above the tail, and at the floor the tail stored
      write(r, 'a');
      write(r, 'z');
      settle(r, w, rules);
      above();
      atEnd(r);
      return { r, w, state };
    };

    const sweepRestore = (rules: Rules): Record<string, number> => {
      const states: Record<string, number> = {};
      for (const start of STARTS) {
        const calls = run(rules, start, []).w.calls;
        for (let i = 0; i < calls; i++) {
          for (let j = i; j < calls + 2; j++) {
            const out = run(rules, start, i === j ? [i] : [i, j]);
            states[out.state] = (states[out.state] ?? 0) + 1;
            for (const f of out.r.seen.faults)
              states[f.kind] = (states[f.kind] ?? 0) + 1;
          }
        }
      }
      return states;
    };

    it('is whole with no raise, and what is written in this life goes out above it', () => {
      for (const start of STARTS) {
        const out = run(RULES, start, []);
        expect(out.state).toBe('whole');
        expect(out.r.seen.faults).toEqual([]);
        expect(out.r.seen.own.map((e) => e.version)).toEqual([5]);
        expect(out.r.seen.own[0].stamp).toBeGreaterThan(TAIL.clockHigh);
        expect(out.r.seen.own[0].ops.map((op) => [op.path, op.epoch])).toEqual(
          start === 'pending'
            ? [
                ['a', 0],
                ['b', 1],
                ['z', 3],
              ]
            : [
                ['a', start === 'peer' ? 1 : 0],
                ['z', 3],
              ],
        );
      }
    });

    it('a tail with no envelope brings its high water, its floors and its clock: the next write goes out above them, also to a peer that holds the earlier life', () => {
      const r = replica(false);
      const w = world();
      perform(r, w, RULES, {
        t: 'restore',
        tail: { envs: [], highWater: 4, floors: [['z', 3]], clockHigh: 50 },
      });
      atRest(r);
      write(r, 'x');
      write(r, 'z');
      perform(r, w, RULES, F);
      atRest(r);
      const env = r.seen.called[0][0];
      expect([env.version, env.stamp]).toEqual([5, 51]);
      expect(env.ops.map((op) => [op.path, op.epoch])).toEqual([
        ['x', 0],
        ['z', 3],
      ]);
      const other = receiver(
        own(1, 'a'),
        own(2, 'b'),
        own(3, 'a'),
        own(4, 'x'),
      );
      expect(other.doc['x']).toBe(7004);
      receive(other, world(), RULES, env);
      expect(other.numbers.get('m')).toBe(5);
      expect(other.doc).toEqual({ a: 7003, b: 7002, x: 1, z: 2 });
      settle(r, w, RULES);
      atEnd(r);
      expect(r.seen.faults).toEqual([]);
    });

    it('with one raise or two it is whole, or nothing of it is in and the replica has ended', () => {
      const states = sweepRestore(RULES);
      expect(Object.keys(states).sort()).toEqual(['ended', 'whole']);
      expect(states['ended']).toBeGreaterThan(50);
      expect(states['whole']).toBeGreaterThan(10);
    });

    it('a replica left alive after a restore that took nothing mints below the tail', () => {
      const states = sweepRestore(RESTORE_ALIVE);
      expect(states['none']).toBeGreaterThan(50);
      expect(states['below-tail']).toBeGreaterThan(50);
    });

    it('the tick that was due when a restore took nothing: it tells nobody, where a replica left alive tells a second envelope under version 1', () => {
      const tail: Tail = {
        envs: [own(1, 'a')],
        highWater: 1,
        floors: [],
        clockHigh: 10,
      };
      const run1 = (
        rules: Rules,
      ): { readonly r: Replica; readonly peerShows: Doc } => {
        const r = replica(true);
        const w = world();
        write(r, 'b');
        w.always = [['own-fold']];
        expect(
          attempt(() => api(r, w, () => restore(r, w, rules, tail))),
        ).toBeDefined();
        w.always = [];
        expect(r.cells.size).toBe(0);
        expect(r.tickDue).toBe(true);
        attempt(() => tick(r, w, rules));
        // a peer that holds the earlier life's envelope is given what this life told
        const fresh = replica(false, 'peer');
        const given = [tail.envs[0], ...r.seen.called[0]];
        for (const env of given)
          if (!covers(fresh, env)) {
            foldEnv(fresh, env, world(), 'fold', null);
            fresh.numbers.set(env.origin, env.version);
          }
        return {
          r,
          peerShows: Object.fromEntries(
            [...fresh.cells].map(([p, c]) => [p, c.shown]),
          ),
        };
      };
      const ended = run1(RULES);
      expect(ended.r.dead).toBe(true);
      expect(ended.r.seen.called.map(ids)).toEqual([[], []]);
      expect(ended.r.seen.own).toEqual([]);

      const alive = run1(RESTORE_ALIVE);
      expect(alive.r.dead).toBe(false);
      expect(
        alive.r.seen.called.map((envs) => envs.map((e) => e.version)),
      ).toEqual([[1], [1]]);
      // the peer drops it as covered: `b` never arrives
      expect(alive.peerShows).toEqual({ a: 7001 });
    });

    it('a restore that took nothing tells what is queued, and what a subscriber calls then does nothing', () => {
      const told = (rules: Rules) => {
        const r = replica(false);
        const w = world();
        write(r, 'b');
        w.always = [['behind-queued']];
        attempt(() => perform(r, w, rules, F));
        expect(ids(r.queue)).toEqual(['m1']);
        w.always = [['own-fold']];
        let emitted = false;
        w.hook = (kind, note) => {
          if (kind !== 'send' || note !== '0' || emitted) return;
          emitted = true;
          w.always = [];
          perform(r, w, rules, E('z'), true);
        };
        const threw = attempt(() =>
          perform(r, w, rules, { t: 'restore', tail: TAIL }),
        );
        expect(threw?.error).toBeInstanceOf(Raised);
        expect(r.dead).toBe(true);
        w.hook = undefined;
        atEnd(r);
        return {
          heard: r.seen.called.map(ids),
          own: ids(r.seen.own),
          faults: r.seen.faults.map((f) => f.kind),
        };
      };
      expect(told(RULES)).toEqual({
        heard: [['m1'], ['m1']],
        own: ['m1'],
        faults: [],
      });
      expect(told(RESTORE_LEAVES_QUEUE).faults).toContain('heard');
      // told while it lives, it mints below the tail
      expect(told(RESTORE_TELLS_ALIVE).own).toEqual(['m1', 'm2']);
    });

    describe("a restore made in a scope's body", () => {
      const faults = (r: Replica): FaultKind[] => [
        ...new Set(r.seen.faults.map((f) => f.kind)),
      ];

      it('is refused and does nothing; the scope is not stopped, and the body may go on', () => {
        for (const scope of [O, C, Og, Cg]) {
          const r = replica(false);
          const w = world();
          const threw = attempt(() =>
            perform(r, w, RULES, scope(W('a'), RESTORE, W('b'))),
          );
          const caught = scope === Og || scope === Cg;
          expect(w.raises.map((x) => x.error.constructor)).toEqual([Refused]);
          expect(threw?.error).toBe(caught ? undefined : w.raises[0].error);
          expect(r.seen.stopped).toBe(0);
          expect(r.dead).toBe(false);
          expect(r.cells.get('c')).toBeUndefined();
          expect(r.clock).toBe(1);
          expect(r.doc).toEqual(caught ? { a: 1, b: 2 } : { a: 1 });
          atRest(r);
          settle(r, w, RULES);
          atEnd(r);
          expect(ids(r.seen.own)).toEqual(['m1']);
          expect(r.seen.faults).toEqual([]);
        }
      });

      it('caught and never made again, it leaves a live replica that numbers from the start: a peer that holds the earlier life drops its write', () => {
        const { r, w, threw } = play([Og(RESTORE, W('b'))], {
          rules: RULES,
          deferred: false,
        });
        expect(threw).toEqual([false]);
        expect(w.raises.map((x) => x.error.constructor)).toEqual([Refused]);
        expect(r.dead).toBe(false);
        expect(r.seen.own.map((e) => e.version)).toEqual([1]);
        expect(r.seen.faults).toEqual([]);
        const other = receiver(
          ...(RESTORE as Extract<Act, { t: 'restore' }>).tail.envs,
          ...r.seen.called[0],
        );
        expect(other.doc).toEqual({ c: 7001 });
      });

      it("let through, with asked code that writes the path the scope wrote: that write goes out with the bump and the scope's own is lost", () => {
        for (const kind of ['observe', 'notify', 'behind-base'] as const) {
          const run1 = (rules: Rules) => {
            const r = replica(false);
            const w = world();
            let wrote = false;
            w.hook = (k) => {
              if (k !== kind || wrote) return;
              wrote = true;
              write(r, 'a', k);
            };
            const threw = attempt(() =>
              perform(r, w, rules, O(W('a'), RESTORE)),
            );
            atRest(r);
            return { r, threw };
          };
          const through = run1(RESTORES_IN_BODY);
          expect(through.threw).toBeUndefined();
          expect(faults(through.r).sort()).toEqual([
            'bump',
            'not-whole',
            'stays-here',
          ]);
          const refused = run1(RULES);
          expect(refused.threw?.error).toBeInstanceOf(Refused);
          expect(sent(refused.r)).toEqual([['a', true, 1]]);
          expect(faults(refused.r)).toEqual([]);
        }
      });

      it("let through in a commit, the next write cites the tail, which the commit's frontier never saw", () => {
        const run1 = (rules: Rules, script: readonly Act[]): Played =>
          begin(script, { rules, deferred: false });
        const script = [C(RESTORE, W('c'))];
        const through = run1(RESTORES_IN_BODY, script);
        expect(through.threw).toEqual([false]);
        expect(through.r.seen.own[0].ops[0].cites).toEqual([
          { o: 'm', s: 1000 },
        ]);
        expect(faults(through.r)).toEqual(['cites-unseen']);
        const refused = run1(RULES, script);
        expect(refused.threw).toEqual([true]);
        expect(faults(refused.r)).toEqual([]);
        // caught, the body's write goes out and cites nothing
        const goesOn = run1(RULES, [Cg(RESTORE, W('c'))]);
        expect(goesOn.threw).toEqual([false]);
        expect(goesOn.r.seen.own[0].ops[0].cites).toEqual([]);
        expect(faults(goesOn.r)).toEqual([]);
      });

      /** The first subscriber restores a tail, once, as it is told while a scope is open. */
      const restores = (r: Replica, w: World, rules: Rules): void => {
        let done = false;
        w.hook = (kind, note) => {
          if (kind !== 'send' || note !== '0' || done || !r.opened) return;
          done = true;
          perform(r, w, rules, RESTORE, true);
        };
      };

      it("is refused too when a subscriber makes it as it is told in the body: let through, the commit's next write cites the tail", () => {
        const run1 = (rules: Rules, scope: typeof C) => {
          const r = replica(false);
          const w = world();
          restores(r, w, rules);
          perform(r, w, rules, CAP);
          const threw = attempt(() =>
            perform(r, w, rules, scope(W('a'), F, W('c'))),
          );
          atRest(r);
          return { r, w, threw };
        };
        const through = run1(RESTORES_AS_TOLD, C);
        expect(through.threw).toBeUndefined();
        expect(faults(through.r)).toContain('cites-unseen');
        for (const scope of [C, Cg, O, Og]) {
          const { r, w, threw } = run1(RULES, scope);
          const caught = scope === Cg || scope === Og;
          expect(w.raises.map((x) => x.error.constructor)).toEqual([Refused]);
          expect(threw?.error).toBe(caught ? undefined : w.raises[0].error);
          expect(r.seen.stopped).toBe(0);
          expect(r.cells.get('c')?.shown).toBe(caught ? 2 : undefined);
          // the telling went on: the other subscriber heard the write
          expect(r.seen.called[1].map((e) => e.id)).toContain('m1');
          expect(r.seen.own.flatMap((e) => e.ops[0].cites)).toEqual([]);
          w.hook = undefined;
          settle(r, w, RULES);
          atEnd(r);
          expect(r.seen.faults).toEqual([]);
        }
      });

      it('such a subscriber beside one raise at every call of every script leaves no fault', () => {
        const every = (rules: Rules): { t: Tally; refused: number } => {
          const t = tally();
          let refused = 0;
          [...SCRIPTS, [CAP, Cg(W('a'), F, W('c')), F]].forEach((script, n) => {
            for (const deferred of [false, true]) {
              const run1 = (throwAt: readonly number[]): number => {
                const r = replica(deferred);
                const w = world(throwAt);
                restores(r, w, rules);
                for (const act of script) {
                  const threw = attempt(() => perform(r, w, rules, act));
                  if (threw && !expected(threw.error)) throw threw.error;
                  atRest(r);
                }
                const calls = w.calls;
                settle(r, w, rules);
                atEnd(r);
                count(t, `script ${n}, raises at [${throwAt.join()}]`, {
                  r,
                  w,
                });
                if (w.raises.some((x) => x.error instanceof Refused)) refused++;
                return calls;
              };
              const calls = run1([]);
              for (let i = 0; i < calls; i++) run1([i]);
            }
          });
          return { t, refused };
        };
        const { t, refused } = every(RULES);
        expect(t.example).toEqual({});
        expect(refused).toBeGreaterThan(100);
        expect(kindsOf(every(RESTORES_AS_TOLD).t)).toContain('cites-unseen');
      });

      it('outside a scope it is made as before, also between the capture of a frontier and its commit', () => {
        const { r, threw } = play([CAP, RESTORE, C(W('a')), F], {
          rules: RULES,
          deferred: false,
        });
        expect(threw).toEqual([false, false, false, false]);
        expect(r.cells.get('c')?.shown).toBe(7001);
        expect(r.seen.own.map((e) => e.version)).toEqual([2]);
        expect(r.seen.faults).toEqual([]);
      });

      it('the sweep speaks without the refusal', () => {
        const t = sweep(RESTORES_IN_BODY, false);
        for (const kind of ['bump', 'not-whole', 'cites-unseen'] as const)
          expect(kindsOf(t)).toContain(kind);
      });
    });

    it('as it is today a raise leaves half a tail', () => {
      expect(sweepRestore(RESTORE_TODAY)['half']).toBeGreaterThan(10);
    });

    it('a pending write that is taken up first goes out below the tail', () => {
      const kinds = run(RESTORE_FIRST, 'pending', []).r.seen.faults.map(
        (f) => f.kind,
      );
      expect(kinds).toContain('below-tail');
    });

    it('a clock that did not learn the tail stamps the next write below it, and the register keeps the old one', () => {
      const kinds = run(RESTORE_NO_CLOCK, 'empty', []).r.seen.faults.map(
        (f) => f.kind,
      );
      expect(kinds).toContain('below-tail');
      expect(kinds).toContain('doc-register');
    });
  });
});
