/**
 * MODEL: the shell of a sync client, run over a model of its journal. A design record: it imports
 * nothing and tests no library code. Its laws, mutants, pins and reach test are in `shell.model.spec.ts`.
 *
 * The shell is one tab's hold on one stored journal: it asks the browser's lock manager for the
 * journal's lock, deletes the old client's slot once, loads and opens the journal, runs one session over
 * it, and ends once. The store adjudicates between writers, so the lock is economy: it keeps live tabs
 * from taking places from each other, and no safety rule rests on who holds it. Every ending (a close,
 * an eject, outdated, a storage ending of the journal, a clear, a boot that fails at any await, a close
 * before the grant, a clear's answer) goes through one coordinator, synchronous and idempotent, which in
 * this order (1) marks the shell ended with its reason, the first ending standing; (2) closes the journal,
 * or, when its load is in flight, leaves it open for the load's two reads and closes it at their answer
 * (the one call the journal's close hands over is issued here, so before the lock is let go);
 * (3) lets go of the lock, or stops waiting for it; (4) settles what the shell owes its callers; (5)
 * only then tells the application: the status listeners in the order they were added, then the eject
 * callback, all in the ending's step. A boot between two awaits when the shell ends finds it ended and
 * does nothing. Every callback runs through one caller that catches a throw, reports it once, and goes on.
 * The lock is held from its grant to the ending, with one exception: a shell that falls back to a memory
 * journal releases it at the fallback.
 *
 * RE-DECLARED from the journal's format model (`journal.claim.model.spec.ts` in the primitives package,
 * its lines 270 to 1544: the types, the store and its event log, the reader, the journal instance), word
 * for word, its mutant switches kept (they stay at 'none' unless a kill row of the composed law sets one),
 * with two changes, each marked CHANGED: the store's event log calls a tap, so that this world keeps one
 * order of every event and routes the journal's settlements to their shell; and an instance that ends
 * calls a hook, so that the shell hears an ending no promise carries (an unknown snapshot claim with no
 * one waiting on it). Nothing else of the journal is simplified or replaced. The journal keeps its own
 * step counter, and it is enough: every reading of a stamp in the journal's oracle compares events of one
 * journal inside one synchronous call (an issue inside `close()`, the rejections a close makes), and no
 * world method runs between them, so the journal's step and this world's step agree there; a later issue
 * comes from a world method (a tick, an answer), which is a later step for both. The shell's own laws
 * read this world's steps from its own log ('step' events), never a journal's stamp.
 *
 * THE WORLD, in its own primitives:
 *  - the lock manager: one exclusive lock per journal, never stolen. It judges requests in the order
 *    they were made, one order for both kinds: an `ifAvailable` request is granted only when no lock is
 *    held and nothing is queued, else refused and never queued; a queued request joins the queue at its
 *    judgment, and is granted when it is first and the lock is free. The page hears each judgment later,
 *    at a step of its own (a grant, a refusal, the settling of a request it let go, and, after a
 *    refusal's hearing, that refused request's own settling), and the hearings of different requests
 *    come in any order the test draws. A holder lets go; the manager frees the lock at a step of its own,
 *    later, and judges the queue in that step. A tab that dies frees and drops all it has at the manager
 *    at once. One sweep has no manager.
 *  - each tab's broker: the tab's only party to the manager. Its users are a shell's boot ('queue' and
 *    'ephemeral') and each clear after an ending; a user asks, and a 'queue' shell told no waits. Its
 *    state is none, probing, queued, held or returning. It has at most one request at the manager and
 *    never cancels one; it sends a request only in state none: a probe for the first in line, and a
 *    queued request only as its next act after it heard a probe refused while a live waiter exists. An
 *    ask is decided in this order: its user ended: dropped; a live user of the tab holds: "not
 *    available" ('held'); the queued request is out: "not available" ('queued'); probing or returning:
 *    it waits; none: its probe is sent. A grant heard goes to the probe's asker, or the first live
 *    waiter, recorded before the user is called; with nobody live it is given back at once. A grant is
 *    never handed from one user to another. A hearing is done whole, then every change of state
 *    re-decides everyone waiting, in the order they asked; an ask made from a callback joins the end. A
 *    user that ends lets go of what it holds and stops waiting. A refusal is told only to the asker its
 *    probe was sent for; a waiter whose probe is refused keeps waiting.
 *  - the store: the journal's store as modeled (every claim lands at a step the test chooses or never;
 *    STORED, REFUSED, UNKNOWN; reads that fail; nothing deleted), shared by every tab; a memory store per
 *    shell that runs over a memory journal, which lands and answers every call within the step that made
 *    it; and the old slot's delete, a call the test answers, fails, or never answers (a failure is
 *    swallowed).
 *  - the memory stores, read as one queue: the page answers them as it runs its microtasks, in the order
 *    they were made. Every call of every memory journal, and every journal's next turn (the start of an
 *    idle journal's append, due from the write, compaction or clear that made it due), waits in one order
 *    of making; the earliest made is answered first, whatever journal it belongs to, and what its answer
 *    causes (a next call, a send, a write or a close made inside a callback) joins that order behind
 *    everything made before it. No memory journal runs to its end ahead of the others.
 *  - tabs: a tab makes one shell at a time over the key; after it ended the test may make another, or kill
 *    the tab. The application may also make a second shell in a tab from inside a callback. Modes: wait for
 *    the lock (`'queue'`), run over a memory journal when the lock is held (`'ephemeral'`), no lock
 *    (`'off'`, and every mode when there is no lock manager). And a shell with no outbox (below), made
 *    beside any of them.
 *  - the session, reduced to what the shell sees: once started it hands groups of records to the journal
 *    when the application writes; it sends a group once its batch is stored; it can lose its connection and
 *    connect again; it can end by an eject with a reason or as outdated (reason 'schema') at any step; it
 *    ends when its journal ends. Nothing of the wire is modeled.
 *  - the application as adversary: at every callback the shell delivers (each status listener, the eject
 *    callback, the health listener, the transport factory, the transport's `send`) the test chooses one
 *    of: return; throw; call `close()`; call `clearOutbox()`; write; make a second shell over the same key
 *    in this tab. A close, a clear or a write may go to ANY shell of the callback's tab, not only its
 *    own: to another one (live, waiting, clearing or ended), or to every shell of the tab in turn; so a
 *    callback of one user of the broker may end another, the holder included, inside the broker's own
 *    call to it (a grant, a "not available"). At every callback the application first reads what the shell shows (status, reason,
 *    `acked()`, health), logged as a `seen` event. A throw is of any value: an error, a string,
 *    `undefined`, an object; the shell's one caller catches it, reports it once through the global
 *    reporter (which may itself throw: its failure is caught and changes nothing, and the report is not
 *    tried again), and goes on. Callbacks are delivered synchronously inside the shell's step. A status change is
 *    delivered to the listeners one change at a time, from a queue: a change that has started is heard by
 *    every listener whatever a listener does; the gates of the clearing state and of an ending apply when
 *    a change starts. A change asked for during a delivery (the ending's own) follows it, in the step.
 *
 * THE BOOT, as separate steps, with the coordinator able to run between any two: the lock's answer (the
 * probe, then the queued request for `'queue'`); the delete of the old slot; the load's two reads; the
 * open (a first record when the journal holds no record, awaited); the session's start (with no first
 * record it is a step of its own; after a first record it runs in the step that answered it). The journal
 * makes no store call at the load: a compaction its load notes goes out with the first call that follows
 * (before the first record's append, or before the append of the first group after the start), and a
 * journal that is loaded and never written claims nothing, so a shell ended at or after the load sees no
 * snapshot claim of its own. A refused first record ends the shell 'moved'; one answered unknown, 'storage'. Writes before the start are held and handed over as one
 * group at the start; `clearOutbox()` before the start is queued and runs at the start.
 *
 * A SHELL WITH NO OUTBOX has no store, no key and no lock: it asks no broker and no lock manager, deletes
 * no old slot, opens, reads and claims nothing of the store, and boots at once over a memory journal of
 * its own (the boot's steps over memory remain: the load, the first record, the start). It has every act
 * a shell has: writes, `close()`, `clearOutbox()`, `whenAcked()`, `acked()`, the transport's callbacks,
 * the eject callback, health. While it runs a clear is the session's clear over its memory journal and
 * ends it 'cleared' through the coordinator, as for any shell. After an ending that was not the
 * application's `close()` and not a boot failure (an eject, an outdated ending, a clear's own ending) a
 * `clearOutbox()` resolves at once, marks the shell wiped (`acked()` false, a waiter asked after it
 * rejects 'cleared'), issues nothing and tells the application nothing more; after a `close()` it
 * rejects 'closed'. A schedule marks it on its 'mk' event (`noOutbox: true`); its mode is not read.
 *
 * CLEARING. `clearOutbox()` on a running shell makes the journal's `clear()` at the call (the journal takes
 * no more records), rejects every waiter 'cleared', and from then on the shell sends nothing, `acked()` is
 * false, a `whenAcked()` rejects 'cleared' at once, and a write is dropped as after an ending; but the shell
 * has not ended: it keeps the lock and its status, and only health is told. The coordinator runs once, at
 * the clear's answer: STORED ends it 'cleared' and the clear resolves; REFUSED ends it 'moved', unknown
 * 'storage' (reason 'exhausted' at the limit), and the clear rejects with that reason. A close, an eject,
 * an outdated ending or a storage ending during clearing ends the shell at once with its own reason, and the
 * clear rejects with it; the journal's `close()` then hands over a clear batch not yet issued, inside the
 * ending's step and before the lock is let go (it may land, and nobody is told; when it lands STORED a
 * later load is empty), and one already in the store's hands may land, and nobody is told. A second
 * clear joins the first. A store
 * that never answers leaves the shell clearing, holding the lock, `storing` above zero, until a close.
 * Every place that makes this choice: `liveClear`, `clearSettled`, the `clearing` gates (`setStatus`,
 * `notifyStatus`, `connect`, `startSession`, `drop`, `reconnect`, `write`, `whenAcked`, the send in
 * `heardSettle`), the `clearing` term of `clean`, and `settleOwed` for the live clears.
 *
 * AFTER AN ENDING the shell makes no claim in a later step than the ending. Inside the ending's step it
 * makes at most one per journal it closes: the call that journal's `close()` hands over (every queued
 * group in one append, or a clear batch not yet issued, when no read, append or clear batch of its own is
 * out; a snapshot claim of its own may be), issued before the lock is let go. An ending whose journal had
 * already ended ('moved', a store failure, 'exhausted') or has an append or a clear batch out hands over
 * nothing. A write made before the load is held by the shell, not queued in the journal, so the deferred
 * close of a load in flight hands over nothing. The only other store calls an ended shell may issue are
 * the two reads of a load that was in flight at the ending, and a clear's fresh instance.
 *
 * A clear after an ending is an attempt of its own (`afters`): its `ifAvailable` request, the lock it is
 * granted, its fresh instance, the promises joined to it. It ends at its answer, at a refusal at the load
 * or at the tip (the fresh instance closed), at a `close()` of the shell (the fresh instance closed, the
 * lock released in that step, or at its grant when the request was still out; every joined clear rejects
 * 'closed'), or at the tab's death (the manager drops what the tab holds, the instance is crashed); a close
 * before its clear batch is issued closes the fresh instance, which hands that batch over in the close's
 * step. EVERY journal instance a shell opened makes no store call after the event that ended its use, but
 * the one its close hands over in that step: the one it ran over, after the shell's ending (the reads of a
 * load in flight aside); the stored one it could not read, after the fallback; each fresh one, after its
 * attempt's end. At the answer of its clear batch the fresh instance has ended by itself ('cleared',
 * 'moved' or an unknown outcome), so nothing more is owed to it there.
 *
 * READINGS (the six set for this model, then this model's own; the tests that rest on one say so):
 *  - 1: an ending with the load in flight releases the lock in its step as always, and does not cut the
 *    load: the coordinator defers the journal's `close()` until the load is answered (so the journal above
 *    stays word for word: its `close()` would reject the load), and then closes it, a step later than the
 *    ending, handing over nothing (nothing is queued in it: the writes are held by the shell), and both
 *    halves answer from the load: nothing held and nothing pending, `acked()` true and waiters resolve; anything held, or
 *    an unreadable journal, `acked()` false and waiters reject 'closed'. Until then `acked()` is false and
 *    waiters (also those asked after the ending) wait; a read never answered leaves exactly them pending.
 *    After a load, an ending by close, eject or outdated with no application write outstanding (and no
 *    clear begun) makes `acked()` true until the next write, and waiters resolve; every other ending rejects
 *    them with its reason ('closed', the eject's reason, 'schema', 'moved', 'exhausted', 'storage',
 *    'cleared'). The first record and what the journal held at the load are not application writes.
 *  - 2: no lock request is ever cancelled; a grant that arrives for a shell that has ended is given
 *    back by its tab's broker in the step it is heard.
 *  - 3: a clear makes the journal's `clear()` at its call; the coordinator, at the clear's answer, closes the
 *    journal as for every ending (nothing is in flight then).
 *  - 4: `clearOutbox()` after an ending of a shell over a memory journal (ephemeral, or a stored journal it
 *    could not read) rejects 'closed' and touches nothing: it has an outbox it does not own. A shell with
 *    no outbox owns nothing more to wipe, and follows its own rule (above).
 *  - 5: a clear after an ending holds its `ifAvailable` lock until its clear batch is answered (or its
 *    fresh load fails, 'unreadable', or the tip rule refuses it, 'moved', or the application closes the
 *    shell, 'closed'), and resolves when the batch is STORED; a refused batch rejects 'moved', an unknown
 *    one 'storage'.
 *  - 6: a throwing transport factory or `send` is reported like any throw and then treated as a lost
 *    connection (status 'reconnecting'); the session connects again when the test says so.
 *  - an ending before any load was issued (the probe, the queue, the delete) answers at once, from what the
 *    shell did itself: nothing written through it, `acked()` true and waiters resolve; a write held,
 *    `acked()` false and waiters reject 'closed'. No load is started after an ending: an ending during the
 *    delete issues no read, ever.
 *  - KNOWN DIFFERENCE from the real boot, kept for the comparison: reading 1 answers from any load in flight
 *    at the ending, a memory journal's too. In this model a memory load is answered within the step that
 *    issued it, so after a fallback no ending can come between its issue and its answer; the one schedule
 *    that reaches the rule is an ephemeral shell closed in the step that issued its memory load, and there
 *    its waiters resolve (pinned). The real boot answers waiters as not clean when its shell ends while
 *    reading the memory journal it fell back to.
 *  - a notification in progress is finished: a listener that clears or ends the shell during the delivery
 *    of a status change does not stop the listeners after it from hearing that change; the ending's own
 *    notifications follow it. While clearing, health is still told (every change of `storing` in its
 *    step); `acked()` stays false after a close during clearing.
 *  - health is told at every change of what it holds, from its first notification to the ending: the
 *    first record's settlement too, told after the session's start in that step unless the start told
 *    health already (a hold's writes handed), so that a listener never keeps a number the journal's
 *    counts no longer give.
 *  - a fallback to a memory journal (a failed read of the stored journal, or an unreadable one): the lock
 *    is released in that step, so that a tab queued behind it is granted and tries the stored journal
 *    itself; health carries `outboxUnreadable` from then on (after the ending too) and tells it before the
 *    shell goes live; `acked()` and `whenAcked()` speak of the shell's own journal, the memory one.
 *  - a clear after an ending: one attempt at a time; a second `clearOutbox()` while it is pending joins it.
 *  - an ask made while a live user of the tab holds the lock (a live shell, or an ended shell's clear
 *    after its ending, which holds it to its batch's answer) is told "not available" by the broker at
 *    the ask, with no request to the manager. A second shell beside a live one waits ('queue'), or runs
 *    over memory ('ephemeral').
 *    Any `close()` by the application, before or after another ending, makes a later `clearOutbox()`
 *    reject 'closed' (as after a close); so does the ending of a shell that opened no journal, or of one
 *    over a memory journal.
 *  - the tip rule of a clear after an ending: what the shell knows of its stored journal stops at that
 *    journal's close (its `durable()`; an answer that arrives later changes nothing). A fresh load has not
 *    moved when its tip is that tip, or when the batch at its tip was written by ANY journal instance this
 *    shell opened (its own late batch, or the clear batch of an earlier attempt, whatever that attempt was
 *    told), each known by the name its journal tells (`instance()`), never read out of a stored batch: the
 *    shell's instances are one writer. So a clear repeated after an unknown answer resolves, and
 *    one repeated after a clear that resolved resolves again (one more clear batch). Anything else is
 *    'moved'. A clear batch that is refused rejects 'moved', whoever took the place, the shell's own late
 *    batch included.
 *  - after a clear that resolved, live or after an ending: `acked()` false, and a waiter rejects 'cleared'.
 *  - without a lock (`'off'`, or no lock manager) a clear after an ending cannot see a tab that only loaded:
 *    it resolves, and that tab, live over the discarded records, ends 'moved' at its next write.
 *  - status words: 'connecting', 'waiting' (queued), 'live', 'reconnecting', 'closed' (a close, and a clear
 *    with reason 'cleared'), 'ejected' (every other ending, with its reason). The eject callback is called
 *    for 'ejected' and for 'cleared'. Health: `storing`, `storage` with the reason of a storage or boot
 *    ending, and `outboxUnreadable`. A memory store's journal never fails.
 *
 * ABSTRACTIONS:
 *  - time: there is none, and no timer anywhere. A store call that never answers ends nothing.
 *  - a write and a close in one synchronous turn: the application's write and its close are steps of their
 *    own here, and the journal's microtask that starts an idle journal's append is a step too, so a close
 *    before that step is the close of the write's turn; it hands the write over.
 *  - the journal's settlements reach the shell after the journal's own operation has returned, in order,
 *    within the same step (the microtasks of the task); the shell's reaction never runs inside the
 *    journal's cascade. A memory store's calls are answered within the step that made them (bundled),
 *    one at a time, each once the journal settlements already made are delivered, in the order of making
 *    across every memory store (above).
 *  - one step of the lock manager judges every request made before it, in request order (first the
 *    queue's head, when a death left the lock free); a freeing is a step of its own; each hearing is a
 *    step of its own. A request made inside a step of the manager is judged at its next step.
 *  - the connection: a shell holds one only after a transport factory call from which no throw, no clear
 *    and no ending came (a callback nested in it included); a drop, while clearing too, marks it gone and
 *    tells nothing while clearing; an eject arrives only on a connection the shell holds. The factory's
 *    return is logged ('tret').
 *  - the session's content (records are opaque numbers), the wire, the relay, presence and timers are not
 *    modeled. What the journal held at the load is not pending for `acked()`.
 *  - a tab that dies takes its shells with it: they take no more steps; a call they issued may still land.
 *  - the old slot's delete touches a key outside the journal's two keys, so its effect is not modeled.
 *  - the driver caps the shells of a run (8 by default; the long sweep has 24); a run at its cap makes no
 *    new shell, and an application's 'shell' act returns there. Its weights (a clear on a running shell with
 *    a call out, a close on an ended shell whose clear is pending, slower calls of ended shells, slower
 *    landing, answers and reads) steer the schedules toward shapes the laws rest on; the reach test counts
 *    them. A steering of the application (`steer`) replays a run with the choices at some callbacks
 *    replaced by 'return' and the later ones moved up by one. The kind of a thrown value and the
 *    reporter's failures are drawn from their own streams, so a run's schedule is the same whatever is
 *    thrown. Further weights (one shell per tab, the weights of closes and ejects, another clear on an
 *    ended shell whose last clear has settled) shape the sweep of clears after endings; their defaults
 *    leave every other sweep's draws as they were. And the lock's: the weights of the manager's steps
 *    and of the page's hearings, a new shell made beside a live one of its tab, a close of a shell whose
 *    probe is out, a further close of a waiting shell. And the application's aim: the share of its
 *    closes, clears and writes at callbacks that go to another shell of the tab or to every one, and a
 *    close of the tab's holder at a 'waiting' status of another shell, each drawn from a stream of its own.
 *    And the share of the driver's new shells that have no outbox, drawn from a stream of its own keyed by
 *    the shell's number; with no share the stream is never read.
 *  - the model's own errors are not the application's: the shell's caller catches exactly the value the
 *    application threw (by identity), so that a fault of the model still surfaces.
 *
 * NON-COVERAGE:
 *  - a lock manager that rejects a request, or a store that breaks its contract.
 *  - a lock manager that never frees a release (the drain at the end of a run frees every one), or that
 *    judges the queued requests of two tabs other than in request order.
 *  - shared locks, `steal`, a request's `signal` (the broker never aborts), and `query()`.
 *  - lock names other than the journal's: each is a broker of its own and does not meet this one.
 *  - two copies of the library in one page: two brokers, which behave as two tabs do (one tab of the
 *    model each).
 *  - the one stale answer the design accepts: an ask that meets the tab's queued request nobody wants,
 *    granted and not yet heard, is told "not available" from the manager's last word (pinned).
 *  - of a shell with no outbox as the agent seat is one: health that is not told (the seat has none), the
 *    status as an event (the seat's is read, never told), the reason of an ending as a readable value (the
 *    seat gives it only to the eject callback), and `whenReady`. The engine, the hold's override and fork
 *    paths.
 *  - a sequence number at its limit is reached only in a pin (the journal's limit set low).
 *  - the session's own gates between steps (one inbound message at a time); here every session event is a
 *    step of the schedule. Nested delivery of inbound session messages (a callback that runs while an
 *    inbound message is being handled) is not modeled.
 *  - timers: there are none in the shell or the journal (by design), so none is modeled or checked.
 *  - a separate prune: there is none in this format (trimming is folded into every append), so none is
 *    modeled.
 *
 * ASSUMPTIONS: the lock manager's contract (exclusive, never stolen, every request judged in the order
 * made, `ifAvailable` never queues and is refused while anything is held or queued, a dead tab's locks
 * are freed); the store's contract as the journal's model states it (single-key atomicity, STORED
 * and REFUSED truthful); for law 5 only, that calls land in the order they were issued, reads included
 * (the `orderly` setting is the driver's help that makes it so: an ended shell's calls land before the
 * next shell's reads; it is not a store that orders by itself); the journal's laws as its own model proves them, re-checked here by the composed
 * law over every instance of every run. And one the real code must meet: `storing` is read from the
 * journal's own synchronous counts (a settlement lowers it in the journal's own step, inside its `close()`
 * too). The journal handle keeps those counts synchronously and the shell's health reads them; a shell that
 * counted in promise continuations would show a stale number during the ending's notifications (pinned:
 * the ending's first notification reads 0 for a group the close rejected).
 */

// =============================================================================================
// RE-DECLARED: the journal's format model, lines 270 to 1544, word for word but for `export` and the
// lines marked CHANGED.

export type Rec = number;
export type State = readonly Rec[];
export const REC_MIN = 1;
export const REC_MAX = Number.MAX_SAFE_INTEGER;
export const FORMAT = 1;
export const LOG = 'j:log';
export const SNAP = 'j:snap';
export type Key = typeof LOG | typeof SNAP;

export const NOT_LOADED = 'not loaded';
export const UNREADABLE = 'unreadable';
export const MOVED = 'moved';
export const CLOSED = 'closed';
export const CLEARED = 'cleared';
export const EXHAUSTED = 'exhausted';
export const SEQ_MAX = Number.MAX_SAFE_INTEGER;
/** The records of a seeded chain, far above any record a run submits. */
export const SEED_REC = 3_000_000;

export type Fold = {
  readonly name: string;
  readonly fold: (s: State, r: Rec) => State;
  readonly initial: State;
};
export const APPEND: Fold = {
  name: 'append',
  fold: (s, r) => [...s, r],
  initial: [],
};
/** Not append, not commutative, and its initial state is not empty. */
export const PREPEND: Fold = {
  name: 'prepend',
  fold: (s, r) => [r, ...s],
  initial: [4_000_000],
};

export const isRec = (x: unknown) =>
  Number.isInteger(x) && (x as number) >= REC_MIN && (x as number) <= REC_MAX;
export const isRecords = (v: unknown): v is Rec[] =>
  Array.isArray(v) && v.every(isRec);
export const isSeq = (v: unknown): v is number =>
  Number.isSafeInteger(v) && (v as number) >= 1;
export const isInst = (v: unknown): v is string =>
  typeof v === 'string' && v !== '';
export const isObj = (v: unknown): v is { readonly [k: string]: unknown } =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export type Mutant =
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
export type Cfg = {
  readonly mutant: Mutant;
  readonly fold: Fold;
  /** Compact when the kept tail holds more batches than this; null: only when `compact()` is called. */
  readonly trigger: number | null;
  /** The highest sequence number a writer may claim; the format's own bound unless a pin sets it lower. */
  readonly limit?: number;
};
export const cfgOf = (
  mutant: Mutant = 'none',
  more: Partial<Cfg> = {},
): Cfg => ({
  mutant,
  fold: APPEND,
  trigger: null,
  ...more,
});
export const CLEAN = cfgOf();

// ---------------------------------------------------------------------------------------------
// The world: the store, every store call, and one ordered event log that the checks read.

export type Batch =
  | {
      readonly seq: number;
      readonly inst: string;
      readonly records: readonly Rec[];
    }
  | { readonly seq: number; readonly inst: string; readonly clear: true };
export const isClearBatch = (b: Batch): b is Extract<Batch, { clear: true }> =>
  'clear' in b;
export type Entry = { readonly value: unknown; readonly rank: number };
export type Tip = { readonly rank: number; readonly inst: string };
export type Loaded = { readonly state: State; readonly tip: Tip };
export type CallKind = 'get' | 'claim' | 'set';
export type Answer = 'stored' | 'refused' | 'unknown';

export class Call {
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

export type Ev =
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
export type Stamped = Ev & { readonly step: number };

export class World {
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
  /** CHANGED: the shell's world reads every event, in order, and routes it. */
  tap: ((e: Ev) => void) | null = null;
  /** CHANGED: the shell's world hears an instance's ending. */
  onEnd: ((j: Journal, reason: string) => void) | null = null;
  emit(e: Ev) {
    this.log.push({ ...e, step: this.step });
    this.tap?.(e);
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
  answer(c: Call, a: Answer, reason: string | null = null) {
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
    if (!j.crashed) j.hear(c, a, why);
  }
  /** A get lands and answers in one step. */
  read(c: Call) {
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
    if (!j.crashed) j.hearRead(c, read, null);
  }
  /** A get that fails. */
  failRead(c: Call, reason: string) {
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
    if (!j.crashed) j.hearRead(c, null, reason);
  }
  tick(j: Journal) {
    if (!j.tickPending || j.crashed) return;
    this.turn++;
    this.begin();
    j.tickPending = false;
    if (!j.hushTick) this.emit({ k: 'tick', inst: j.id });
    j.hushTick = false;
    j.pump();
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

// ---------------------------------------------------------------------------------------------
// One journal instance, written from the format. Mutants are switches.

export type Group = { readonly hid: string; readonly records: readonly Rec[] };
export type Flight =
  | { readonly kind: 'get'; readonly call: Call }
  | {
      readonly kind: 'append';
      readonly call: Call;
      readonly tail: readonly Batch[];
      readonly groups: readonly Group[];
      readonly clear: string | null;
    }
  | {
      readonly kind: 'snap';
      readonly call: Call;
      readonly s: number;
      readonly waiters: string[];
      readonly bare: string | null;
    };

export type Decoded = {
  readonly state: State;
  readonly tip: Tip;
  readonly tail: readonly Batch[];
  readonly floor: number;
};

/** A finite number in the range: the check that belongs nowhere in the format (domain mutants). */
export const isFiniteIn = (v: unknown, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= max;
export function readBatch(b: unknown, m: Mutant): Batch | null {
  if (!isObj(b)) return null;
  const seqOk =
    m === 'batchSeqFinite' || m === 'logSeqsFinite'
      ? isFiniteIn(b['seq'], SEQ_MAX)
      : isSeq(b['seq']);
  if (!seqOk || !isInst(b['inst'])) return null;
  const seq = b['seq'] as number;
  if ('clear' in b)
    return b['clear'] === true && !('records' in b)
      ? { seq, inst: b['inst'], clear: true }
      : null;
  const recs = b['records'];
  const recsOk =
    m === 'recFinite'
      ? Array.isArray(recs) && recs.every((r) => isFiniteIn(r, REC_MAX))
      : isRecords(recs);
  return recsOk ? { seq, inst: b['inst'], records: recs as Rec[] } : null;
}

/** The journal's reader: the format's domain, then the state and tip a load returns. */
export function decode(
  logE: Entry | null,
  snapE: Entry | null,
  cfg: Cfg,
): Decoded | null {
  const format = (x: unknown) =>
    cfg.mutant === 'acceptNewerFormat'
      ? typeof x === 'number' && x >= FORMAT
      : x === FORMAT;
  const tail: Batch[] = [];
  let logRank = 0;
  if (logE) {
    const v = logE.value;
    const rankOk =
      cfg.mutant === 'logRankFinite' || cfg.mutant === 'logSeqsFinite'
        ? isFiniteIn(logE.rank, SEQ_MAX)
        : isSeq(logE.rank);
    if (!rankOk || !isObj(v) || !format(v['v'])) return null;
    const bs = v['batches'];
    if (!Array.isArray(bs) || bs.length === 0) return null;
    for (const raw of bs) {
      if (cfg.mutant === 'skipBadBatchObjects' && !isObj(raw)) continue;
      const b = readBatch(raw, cfg.mutant);
      if (!b) return null;
      if (tail.length && b.seq !== tail[tail.length - 1].seq + 1) return null;
      tail.push(b);
    }
    if (tail.length === 0) return null;
    if (
      tail[tail.length - 1].seq !== logE.rank &&
      cfg.mutant !== 'skipRankCheck'
    )
      return null;
    logRank = logE.rank;
  }
  let snap: { seq: number; inst: string; state: State } | null = null;
  if (snapE) {
    const v = snapE.value;
    const rankOk =
      cfg.mutant === 'snapRankFinite'
        ? isFiniteIn(snapE.rank, SEQ_MAX)
        : isSeq(snapE.rank);
    if (!rankOk || !isObj(v) || !format(v['v'])) return null;
    const seqOk =
      cfg.mutant === 'snapSeqLoose'
        ? Number(v['seq']) === snapE.rank
        : v['seq'] === snapE.rank;
    const st = v['state'];
    const stateOk =
      cfg.mutant === 'snapStateNoUpper'
        ? Array.isArray(st) &&
          st.every((x) => Number.isInteger(x) && (x as number) >= REC_MIN)
        : cfg.mutant === 'recFinite'
          ? Array.isArray(st) && st.every((x) => isFiniteIn(x, REC_MAX))
          : isRecords(st);
    if (!seqOk || !isInst(v['inst']) || !stateOk) return null;
    snap = { seq: snapE.rank, inst: v['inst'], state: st as Rec[] };
  }
  const s = snap?.seq ?? 0;
  if (
    tail.length &&
    tail[0].seq > s + 1 &&
    !isClearBatch(tail[0]) &&
    cfg.mutant !== 'skipTailStartCheck'
  )
    return null;
  const above = tail.filter((b) => b.seq > s);
  const ignoreSnap =
    cfg.mutant === 'loadIgnoresSnapFrom1' &&
    tail.length > 0 &&
    tail[0].seq === 1;
  let state: State = snap && !ignoreSnap ? snap.state : cfg.fold.initial;
  for (const b of cfg.mutant === 'noFilter' || ignoreSnap ? tail : above)
    state = isClearBatch(b)
      ? cfg.mutant === 'clearIgnoredOnLoad'
        ? state
        : cfg.fold.initial
      : b.records.reduce(cfg.fold.fold, state);
  const rank = cfg.mutant === 'tipLogOnly' ? logRank : Math.max(logRank, s);
  const inst =
    rank > 0 && rank === logRank
      ? tail[tail.length - 1].inst
      : snap && rank === s && cfg.mutant !== 'tipInstEmptyFromSnap'
        ? snap.inst
        : '';
  return { state, tip: { rank, inst }, tail: above, floor: s };
}

export class Journal {
  crashed = false;
  tickPending = false;
  private loadHid: string | null = null;
  private loadSettled = false;
  private loaded = false;
  private first: Entry | null | undefined = undefined;
  private nextRead: Key | null = null;
  private gate = true;
  private closed = false;
  private ended: string | null = null;
  private failure: string | null = null;
  private tip: Tip = { rank: 0, inst: '' };
  private stored: Tip | null = null;
  private tail: readonly Batch[] = [];
  private floor = 0;
  private state: State;
  private queue: Group[] = [];
  private flights: Flight[] = [];
  private waiters: string[] = [];
  private compactWanted = false;
  /** At a load the tail was over the trigger: the first record() asks for the compaction. */
  private sizeNoted = false;
  private clearHid: string | null = null;
  private strayRead = false;
  /** Mutants only: groups an ending or a clear rejected and kept, a hand-over put off to a later step, a handed-over append still listened to. */
  private kept: Group[] = [];
  private late: readonly Group[] | 'clear' | null = null;
  private handed: Flight | null = null;
  /** Mutants only: the world's next tick of this instance leaves no event; what a close rejects late; a clear issued with a call out. */
  hushTick = false;
  private lateReject: Flight | null = null;
  private lateQueue: Group[] = [];
  private lateSnap: Flight | null = null;
  private clearBehind = false;

  constructor(
    private readonly w: World,
    readonly id: string,
    private readonly trigger: number | null,
  ) {
    this.state = w.cfg.fold.initial;
  }
  private get m(): Mutant {
    return this.w.cfg.mutant;
  }

  durable(): Tip | null {
    return this.loaded ? this.stored : null;
  }
  failed(): string | null {
    return this.failure;
  }
  instance(): string {
    return this.m === 'instanceFixed' ? 'w' : this.id;
  }

  load(): string {
    const hid = 'L' + this.id;
    this.w.call({ k: 'load', inst: this.id });
    if (this.loadHid !== null || this.crashed) return hid;
    this.loadHid = hid;
    if (this.closed) {
      this.settleLoad(false, CLOSED);
      return hid;
    }
    const firstKey = this.m === 'loadSnapFirst' ? SNAP : LOG;
    this.flights.push({
      kind: 'get',
      call: this.w.issue(this, 'get', firstKey, undefined, 0),
    });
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
    if (!this.loaded) this.reject(hid, NOT_LOADED);
    else if (this.ended !== null) this.reject(hid, this.ended);
    else if (
      this.m === 'emptyGroupNow' &&
      records.length === 0 &&
      this.queue.length === 0
    )
      this.resolve(hid);
    else {
      if (this.m === 'resolveAtSubmission') this.resolve(hid);
      if (this.sizeNoted) this.compactWanted = true;
      this.sizeNoted = false;
      this.queue.push({ hid, records });
      this.schedule();
    }
    return hid;
  }

  compact(): string {
    const hid = this.w.hid('k');
    this.w.call({ k: 'compact', inst: this.id, hid });
    if (this.crashed) return hid;
    if (!this.loaded) this.reject(hid, NOT_LOADED);
    else if (this.ended !== null) this.reject(hid, this.ended);
    else {
      this.sizeNoted = false;
      const out = this.flights.find((f) => f.kind === 'snap');
      if (out && out.kind === 'snap') {
        if (this.m === 'compactJoinResolvesNow') this.resolve(hid);
        else out.waiters.push(hid);
      } else {
        this.waiters.push(hid);
        this.compactWanted = true;
        const append = this.flights.find((f) => f.kind === 'append');
        if (append && append.kind === 'append' && this.m === 'twoCalls')
          this.snapshotNow();
        else if (
          append &&
          append.kind === 'append' &&
          this.m === 'snapshotFromMemory'
        ) {
          const last = append.tail[append.tail.length - 1];
          const state = isClearBatch(last)
            ? this.w.cfg.fold.initial
            : last.records.reduce(this.w.cfg.fold.fold, this.state);
          this.compactWanted = false;
          this.issueSnap(
            append.call.rank,
            state,
            this.id,
            this.waiters.splice(0),
            null,
          );
        } else this.schedule();
      }
    }
    return hid;
  }

  clear(): string {
    const hid = this.w.hid('x');
    this.w.call({ k: 'clear', inst: this.id, hid });
    if (this.crashed) return hid;
    if (!this.loaded) this.reject(hid, NOT_LOADED);
    else if (this.ended !== null) this.reject(hid, this.ended);
    else {
      this.ended = CLEARED;
      this.sizeNoted = false;
      if (this.m === 'handoverWhileClearing') this.kept = [...this.queue];
      for (const g of this.queue.splice(0)) this.reject(g.hid, CLEARED);
      if (this.m === 'clearRejectsInflight')
        for (const f of this.flights)
          if (f.kind === 'append')
            for (const g of f.groups) this.reject(g.hid, CLEARED);
      if (this.m !== 'clearKeepsWaiters') {
        for (const k of this.waiters.splice(0)) this.reject(k, CLEARED);
        this.compactWanted = false;
      }
      this.clearHid = hid;
      this.clearBehind = this.flights.length > 0;
      this.schedule();
    }
    return hid;
  }

  close() {
    this.w.call({ k: 'close', inst: this.id });
    if (this.crashed || this.closed) return;
    const handed = this.handOver();
    this.closed = true;
    this.sizeNoted = false;
    this.ended ??= CLOSED;
    if (this.m === 'closeOverwritesReason') this.ended = CLOSED;
    if (this.m === 'closeSetsFailure') this.failure ??= CLOSED;
    if (this.m === 'closeLetsQueuedOut') return;
    this.gate = false;
    this.settleLoad(false, CLOSED);
    const m = this.m;
    const busy = this.flights.some((f) => f !== handed);
    for (const f of this.flights.splice(0)) {
      const mine = f === handed && f.kind === 'append';
      if (mine && m === 'handoverResolvesAtClose')
        for (const g of f.groups) this.resolve(g.hid);
      else if (mine && m === 'handoverResolvesAtStored') this.handed = f;
      else if (
        mine &&
        (m === 'handoverRejectsNextTick' || m === 'handoverRejectsAtAnswer')
      ) {
        this.lateReject = f;
        this.tickPending = true;
      } else if (f.kind === 'snap' && m === 'snapWaitersPending') continue;
      else if (f.kind === 'snap' && m === 'snapWaitersAtAnswer')
        this.lateSnap = f;
      else this.rejectFlight(f, CLOSED);
    }
    if (m === 'queuedBehindRejectsLate' && busy && !handed) {
      this.lateQueue = this.queue.splice(0);
      this.tickPending = true;
    }
    this.rejectOpen(CLOSED);
  }

  /** With nothing in the store's hands: the one call that hands over the queued groups, or a clear not yet issued. */
  private handOver(): Flight | null {
    const m = this.m;
    if (m === 'closeHandsNothing' || m === 'closeLetsQueuedOut') return null;
    if (
      m === 'handoverBesideRead' &&
      this.flights.some((f) => f.kind === 'get')
    )
      return this.issueAppend([], null);
    if (
      m === 'handoverBesideClear' &&
      this.flights.some((f) => f.kind === 'append' && f.clear !== null)
    ) {
      const again = this.issueAppend([], 'again');
      this.flights = this.flights.filter((f) => f !== again);
      return null;
    }
    if (!this.loaded) return null;
    if (this.kept.length && this.flights.length === 0)
      return this.issueAppend(this.kept.splice(0), null);
    const waiting = this.ended === CLEARED && this.clearHid !== null;
    if (this.ended !== null && !waiting) return null;
    if (waiting && m === 'handoverDropsClear') return null;
    if (waiting && m === 'handoverSkipsClearBehind' && this.clearBehind)
      return null;
    const ignored = (f: Flight) =>
      (m === 'handoverBesideAppend' && f.kind === 'append' && !f.clear) ||
      (f.kind === 'snap' && m !== 'closeStopsAtSnapshot');
    if (!this.flights.every(ignored)) return null;
    if (!this.queue.length && !waiting) return null;
    if (
      m === 'handoverSkipsEmpty' &&
      !waiting &&
      this.queue.every((g) => g.records.length === 0)
    )
      return null;
    const past = this.tip.rank + 1 > (this.w.cfg.limit ?? SEQ_MAX);
    if (past && m !== 'handoverPastLimit') return null;
    const snapFirst =
      m === 'handoverSnapshotFirst' || m === 'handoverSnapshotInstead';
    const wanted =
      this.compactWanted || this.sizeNoted || this.waiters.length > 0;
    if (snapFirst && wanted && this.tip.rank > this.floor) {
      this.snapshotNow();
      if (m === 'handoverSnapshotFirst') this.putOff(waiting);
      return null;
    }
    if (m === 'handoverNextStep' || m === 'lateIssueUnmarked') {
      this.putOff(waiting);
      return null;
    }
    if (waiting) {
      const hid = this.clearHid;
      this.clearHid = null;
      return this.issueAppend([], hid);
    }
    const out = this.flights.find((f) => f.kind === 'snap');
    if (m === 'handoverTrimsToOutSnapshot' && out?.kind === 'snap')
      this.floor = Math.max(this.floor, out.s);
    if (m === 'handoverUntrimmed') this.floor = 0;
    const n = m === 'handoverFirstGroup' ? 1 : this.queue.length;
    const f = this.issueAppend(this.queue.splice(0, n), null, past);
    if (m === 'handoverPlusSnapshot' && f && this.tip.rank > this.floor)
      this.issueSnap(this.tip.rank, this.state, this.tip.inst, [], null);
    return f;
  }
  private putOff(clear: boolean) {
    const unmarked = this.m === 'lateIssueUnmarked';
    this.late = clear
      ? 'clear'
      : unmarked
        ? this.queue.splice(0)
        : [...this.queue];
    this.hushTick = unmarked;
    this.tickPending = true;
  }

  hearRead(c: Call, read: Entry | null, error: string | null) {
    if (this.closed) return;
    this.flights = this.flights.filter((f) => f.call !== c);
    if (this.loaded && this.m === 'strandBehindRead') return;
    if (
      error !== null &&
      !(this.m === 'ignoreSecondReadFail' && this.first !== undefined)
    )
      return this.loadFailed();
    if (this.first === undefined) {
      this.first = read;
      if (!this.gate) return;
      const next = c.key === LOG ? SNAP : LOG;
      if (this.w.split) {
        this.nextRead = next;
        this.tickPending = true;
        return;
      }
      this.issueRead(next);
      return;
    }
    const [logE, snapE] =
      c.key === SNAP ? [this.first, read] : [read, this.first];
    if (
      this.m === 'loadRaceClosed' &&
      snapE &&
      (logE?.rank ?? 0) < snapE.rank
    ) {
      this.ended ??= CLOSED;
      this.gate = false;
      return this.settleLoad(false, CLOSED);
    }
    const d = decode(logE, snapE, this.w.cfg);
    if (!d) return this.loadFailed();
    this.loaded = true;
    this.tip = d.tip;
    this.stored = d.tip;
    this.state = d.state;
    this.tail = d.tail;
    this.floor = d.floor;
    this.settleLoad(true, { state: d.state, tip: d.tip } satisfies Loaded);
    if (this.m === 'claimAtLoad') this.wantSize();
    else if (this.m !== 'noSizeAtLoad') this.sizeNoted = this.overSize();
    this.next();
  }

  hear(c: Call, a: Answer, reason: string | null) {
    const lr = this.lateReject;
    if (this.closed && lr?.call === c && this.m === 'handoverRejectsAtAnswer') {
      this.lateReject = null;
      return this.rejectFlight(lr, CLOSED);
    }
    const ls = this.lateSnap;
    if (this.closed && ls?.kind === 'snap' && ls.call === c) {
      this.lateSnap = null;
      if (a === 'unknown') return this.rejectFlight(ls, reason ?? 'unknown');
      for (const k of ls.waiters) this.resolve(k);
      return;
    }
    const h = this.handed;
    if (this.closed && h?.kind === 'append' && h.call === c) {
      if (a === 'stored') for (const g of h.groups) this.resolve(g.hid);
      this.handed = null;
      return;
    }
    if (this.closed && this.m === 'durableAfterClose') {
      if (a === 'stored' && c.key === LOG)
        this.stored = { rank: c.rank, inst: this.id };
      return;
    }
    if (this.closed && this.m !== 'closeLetsQueuedOut') return;
    const f = this.flights.find((x) => x.call === c);
    if (!f) return;
    this.flights = this.flights.filter((x) => x !== f);
    const why = this.m === 'reasonFixed' ? 'unknown' : (reason ?? 'unknown');
    if (f.kind === 'append') this.heardAppend(f, a, why);
    else if (f.kind === 'snap') this.heardSnap(f, a, why);
  }

  pump() {
    const lr = this.lateReject;
    this.lateReject = null;
    if (lr) this.rejectFlight(lr, CLOSED);
    for (const g of this.lateQueue.splice(0)) this.reject(g.hid, CLOSED);
    const late = this.late;
    if (late !== null && !this.crashed) {
      this.late = null;
      if (late === 'clear') return this.issueAppend([], 'late');
      this.issueAppend(late, null);
      if (this.m === 'lateIssueUnmarked')
        for (const g of late) this.reject(g.hid, CLOSED);
      return;
    }
    if (this.crashed || !this.gate || !this.idle()) return;
    if (this.nextRead !== null) {
      const key = this.nextRead;
      this.nextRead = null;
      return this.issueRead(key);
    }
    if (
      this.m === 'strandBehindOther' &&
      this.w.calls.some(
        (c) => c.inst !== this.id && c.kind !== 'get' && !c.answered,
      )
    )
      return;
    if (this.m === 'strandBehindRead' && this.queue.length && !this.strayRead) {
      this.strayRead = true;
      return this.issueRead(SNAP);
    }
    const quiet = this.flights.length === 0;
    const defer =
      this.m === 'compactAfterAppend' &&
      this.queue.length > 0 &&
      this.clearHid === null;
    if (quiet && this.compactWanted && !defer) {
      this.compactWanted = false;
      const nothingAbove = this.tip.rank <= this.floor;
      if (
        nothingAbove &&
        !(this.m === 'compactAlwaysCalls' && this.tip.rank > 0)
      )
        for (const k of this.waiters.splice(0)) this.resolve(k);
      else return this.snapshotNow();
    }
    if (quiet && this.clearHid !== null) {
      const hid = this.clearHid;
      this.clearHid = null;
      if (this.m === 'clearAsBareSnapshot')
        return this.issueSnap(
          this.tip.rank + 1,
          this.w.cfg.fold.initial,
          this.id,
          [],
          hid,
        );
      return this.issueAppend([], hid);
    }
    if (this.queue.length)
      this.issueAppend(
        this.queue.splice(
          0,
          this.m === 'oneGroupPerBatch' ? 1 : this.queue.length,
        ),
        null,
      );
  }

  /** After an answer: the next call goes out in the same step, or, in a split world, at a step of its own. */
  private next() {
    if (this.w.split) this.tickPending = true;
    else this.pump();
  }
  private issueRead(key: Key) {
    this.flights.push({
      kind: 'get',
      call: this.w.issue(this, 'get', key, undefined, 0),
    });
  }
  private idle() {
    return (
      this.flights.length === 0 ||
      ((this.m === 'trimBeforeAnswer' || this.m === 'appendBesideSnapshot') &&
        this.flights.every((f) => f.kind === 'snap'))
    );
  }
  private schedule() {
    if (!this.tickPending && this.idle()) this.tickPending = true;
  }
  private trimmed(floor: number): readonly Batch[] {
    const above = this.tail.filter((b) => b.seq > floor);
    let at = -1;
    above.forEach((b, i) => {
      if (isClearBatch(b)) at = i;
    });
    return at < 0 || this.m === 'noTrimToClear'
      ? above
      : above.slice(this.m === 'trimPastClear' ? at + 1 : at);
  }
  private overSize() {
    const t = this.trigger;
    return (
      t !== null &&
      this.m !== 'triggerIgnored' &&
      this.trimmed(this.floor).length > t + (this.m === 'sizeOffByOne' ? 1 : 0)
    );
  }
  private wantSize() {
    if (this.ended !== null && this.m !== 'sizeAfterClear') return;
    if (this.overSize()) this.compactWanted = true;
  }
  private snapshotNow() {
    this.compactWanted = false;
    const state =
      this.m === 'snapshotHoldsQueued'
        ? this.queue
            .flatMap((g) => g.records)
            .reduce(this.w.cfg.fold.fold, this.state)
        : this.state;
    this.issueSnap(
      this.m === 'snapRank32' ? this.tip.rank | 0 : this.tip.rank,
      state,
      this.m === 'snapNamesSelf' ? this.id : this.tip.inst,
      this.waiters.splice(0),
      null,
    );
  }
  private issueSnap(
    s: number,
    state: State,
    inst: string,
    waiters: string[],
    bare: string | null,
  ) {
    const kind = this.m === 'snapshotPlainSet' ? 'set' : 'claim';
    const doomed =
      this.m === 'wrongSnapWhenRefused' &&
      (this.w.store.get(SNAP)?.rank ?? 0) >= s;
    const call = this.w.issue(
      this,
      kind,
      SNAP,
      { v: FORMAT, seq: s, inst, state: doomed ? [...state, 999_999] : state },
      s,
    );
    this.flights.push({ kind: 'snap', call, s, waiters, bare });
  }
  private issueAppend(
    groups: readonly Group[],
    clear: string | null,
    pastLimit = false,
  ): Flight | null {
    const rank =
      this.m === 'rank32' ? (this.tip.rank + 1) | 0 : this.tip.rank + 1;
    if (rank > (this.w.cfg.limit ?? SEQ_MAX) && !pastLimit) {
      for (const g of groups) this.reject(g.hid, EXHAUSTED);
      if (clear !== null) this.reject(clear, EXHAUSTED);
      this.end(EXHAUSTED);
      return null;
    }
    const pending = this.flights.find((f) => f.kind === 'snap');
    const floor =
      pending && pending.kind === 'snap' && this.m === 'trimBeforeAnswer'
        ? Math.max(this.floor, pending.s)
        : this.floor;
    const inst =
      this.m === 'batchNamesFirstInstance'
        ? 'w1'
        : this.m === 'batchNamesPrevInstance' && this.tip.inst !== ''
          ? this.tip.inst
          : this.id;
    const batch: Batch =
      clear !== null
        ? { seq: rank, inst, clear: true }
        : { seq: rank, inst, records: groups.flatMap((g) => g.records) };
    const tail =
      clear !== null && this.m !== 'clearCarriesTail'
        ? [batch]
        : [...this.trimmed(this.m === 'neverTrims' ? 0 : floor), batch];
    const kind = this.m === 'appendPlainSet' ? 'set' : 'claim';
    const call = this.w.issue(
      this,
      kind,
      LOG,
      { v: FORMAT, batches: tail },
      rank,
    );
    if (this.m === 'durableAtIssue') this.stored = { rank, inst: this.id };
    const f: Flight = { kind: 'append', call, tail, groups, clear };
    this.flights.push(f);
    return f;
  }
  private heardAppend(
    f: Extract<Flight, { kind: 'append' }>,
    a: Answer,
    reason: string,
  ) {
    if (a === 'stored' || (a === 'unknown' && this.m === 'unknownAsStored')) {
      this.tip = { rank: f.call.rank, inst: this.id };
      this.stored = this.tip;
      this.tail = f.tail;
      const last = f.tail[f.tail.length - 1];
      this.state = isClearBatch(last)
        ? this.w.cfg.fold.initial
        : last.records.reduce(this.w.cfg.fold.fold, this.state);
      const gs =
        this.m === 'resolveReverse' ? [...f.groups].reverse() : f.groups;
      for (const g of gs) this.resolve(g.hid);
      if (f.clear !== null) {
        this.resolve(f.clear);
        this.gate = false;
        return;
      }
      this.wantSize();
      return this.next();
    }
    if (a === 'refused' && this.m === 'refusedGoesOn') {
      this.tip = { rank: f.call.rank, inst: '' };
      this.queue.unshift(...f.groups);
      if (f.clear !== null) this.clearHid = f.clear;
      return this.next();
    }
    this.rejectFlight(
      f,
      a === 'refused' || this.m === 'unknownAsRefused' ? MOVED : reason,
    );
    this.end(a === 'refused' || this.m === 'unknownAsRefused' ? MOVED : reason);
  }
  private heardSnap(
    f: Extract<Flight, { kind: 'snap' }>,
    a: Answer,
    reason: string,
  ) {
    if (f.bare !== null) {
      if (a === 'stored') {
        this.resolve(f.bare);
        this.gate = false;
        return;
      }
      this.rejectFlight(f, a === 'refused' ? MOVED : reason);
      return this.end(a === 'refused' ? MOVED : reason);
    }
    const goesOn =
      this.m === 'trimAfterUnknownSnapshot' ||
      this.m === 'unknownSnapshotGoesOn';
    const ends =
      (a === 'unknown' && !goesOn) ||
      (a === 'refused' && this.m === 'refusedSnapshotEnds');
    if (ends) {
      const why = a === 'refused' ? MOVED : reason;
      this.rejectFlight(f, why);
      return this.end(why);
    }
    const raises =
      !(a === 'refused' && this.m === 'refusedSnapNoTrim') &&
      !(a === 'unknown' && this.m === 'unknownSnapshotGoesOn');
    if (raises) this.floor = Math.max(this.floor, f.s);
    for (const k of f.waiters) this.resolve(k);
    this.next();
  }
  private end(reason: string) {
    const keeps =
      this.m === 'handoverWhenMoved'
        ? reason === MOVED
        : this.m === 'handoverWhenUnknown' &&
          reason !== MOVED &&
          reason !== EXHAUSTED;
    if (keeps && this.ended === null) this.kept = [...this.queue];
    this.failure ??= reason;
    this.ended ??= reason;
    this.gate = false;
    for (const f of this.flights.splice(0)) this.rejectFlight(f, reason);
    this.rejectOpen(reason);
    this.w.onEnd?.(this, reason);
  }
  private loadFailed() {
    this.failure ??= UNREADABLE;
    this.ended ??= UNREADABLE;
    this.gate = false;
    this.settleLoad(false, UNREADABLE);
  }
  private settleLoad(ok: boolean, v: unknown) {
    if (this.loadHid === null || this.loadSettled) return;
    this.loadSettled = true;
    this.w.settle(this, this.loadHid, ok, v);
  }
  private rejectFlight(f: Flight, reason: string) {
    if (f.kind === 'get') this.settleLoad(false, reason);
    else if (f.kind === 'append') {
      for (const g of f.groups) this.reject(g.hid, reason);
      if (f.clear !== null) this.reject(f.clear, reason);
    } else {
      for (const k of f.waiters) this.reject(k, reason);
      if (f.bare !== null) this.reject(f.bare, reason);
    }
  }
  private rejectOpen(reason: string) {
    for (const g of this.queue.splice(0)) this.reject(g.hid, reason);
    for (const k of this.waiters.splice(0)) this.reject(k, reason);
    this.compactWanted = false;
    if (this.clearHid !== null) this.reject(this.clearHid, reason);
    this.clearHid = null;
  }
  private resolve(hid: string, v?: unknown) {
    this.w.settle(this, hid, true, v);
  }
  private reject(hid: string, reason: string) {
    this.w.settle(this, hid, false, reason);
  }
}

// =============================================================================================
// THE SHELL'S WORLD: the lock manager, the old slot's delete, the shell, the application, the driver.
// Written from the design of the shell; nothing above this line is changed for it but the two hooks.

export type Mode = 'queue' | 'ephemeral' | 'off';
export type Status =
  | 'connecting'
  | 'waiting'
  | 'live'
  | 'reconnecting'
  | 'closed'
  | 'ejected';
export type CbKind = 'status' | 'eject' | 'health' | 'transport' | 'send';
export type Act = 'return' | 'throw' | 'close' | 'clear' | 'write' | 'shell';
export type EndKind =
  | 'close'
  | 'eject'
  | 'outdated'
  | 'storage'
  | 'cleared'
  | 'boot';
export type Role = 'durable' | 'memory';
export type AppWhat =
  | 'write'
  | 'close'
  | 'clear'
  | 'whenAcked'
  | 'eject'
  | 'outdated'
  | 'drop'
  | 'connect';
/** Where an application call came from: the schedule, or the callback with this number. */
export type Via = 'schedule' | number;

export const STATUS_LISTENERS = 2;
export const SCHEMA = 'schema';
export const BUSY = 'busy';
export const STORAGE = 'storage';

export type ShellMutant =
  | 'none'
  | 'releaseBeforeClose'
  | 'tellBeforeRelease'
  | 'hookBeforeCoordinator'
  | 'goesOnLock'
  | 'goesOnDel'
  | 'goesOnLoad'
  | 'goesOnBorn'
  | 'goesOnStart'
  | 'endWaitsForStore'
  | 'throwEscapes'
  | 'throwSkipsRest'
  | 'statusAfterEnd'
  | 'secondEndingOverwrites'
  | 'clearNoLock'
  | 'clearNoTip'
  | 'clearRankOnly'
  | 'clearOnBusy'
  | 'clearResolvesEarly'
  | 'storingAtSubmission'
  | 'keepLockAfterEject'
  | 'bootBeforeGrant'
  | 'settleAfterTell'
  | 'clearEndsAtCall'
  | 'clearTellsAtCall'
  | 'closeKeepsClear'
  | 's6ReleaseAtIssue'
  | 'answerAtEnding'
  | 'readAfterLoad'
  | 'claimAfterLoad'
  | 'closeLeavesClear'
  | 'keepLockAtMemory'
  | 'unreadableUntold'
  | 'wipeKeepsAcked'
  | 'secondClearBusy'
  | 'tipAfterClose'
  | 'ownBatchForeign'
  | 'noLoadRejects'
  | 'stopsDelivery'
  | 'ejectBeforeStatus'
  | 'queuedClearSkipped'
  | 'sendAtSubmission'
  | 'sendWhenDisconnected'
  | 'reconnectNoFactory'
  | 'neverLive'
  | 'transportThrowConnected'
  | 'noWaiting'
  | 'waitersKeptAtClear'
  | 'whenAckedClearingWaits'
  | 'delFailEnds'
  | 'clearAfterCloseThroughLock'
  | 'refusedClearAsStorage'
  | 'noCheckWaitersAtStored'
  | 'startDropsHeld'
  | 'wroteAfterIgnored'
  | 'noReleaseFreshMoved'
  | 'settleBeforeRelease'
  | 'noEndHook'
  | 'noHealthWhileClearing'
  | 'freshOpenAtClose'
  | 'freshOpenAtMoved'
  | 'onlyFirstInstance'
  | 'clearWaitsForOwnLate'
  | 'healthCountWrong'
  | 'dropUntold'
  | 'sendThrowUntold'
  | 'emptySend'
  | 'stringEscapes'
  | 'undefinedEscapes'
  | 'objectEscapes'
  | 'reporterThrowEscapes'
  | 'reportRetried'
  | 'compactForClear'
  | 'secondFresh'
  | 'listenerTwice'
  | 'healthSuppressed'
  | 'bornUntold'
  | 'clearingDropKept'
  | 'factoryTakenUp'
  | 'closeNextStep'
  | 'lateAnswerAcks'
  | 'closedStillStoring'
  | 'waiterNotLeft'
  | 'keepUnwanted'
  | 'secondRequest'
  | 'queueWithoutRefusal'
  | 'cancelAtEnding'
  | 'handOver'
  | 'staleRefusal'
  | 'noRedecide'
  | 'localInNone'
  | 'askBesideHolder'
  | 'recordAfterCall'
  | 'waitInQueued'
  | 'shellAsksItself'
  | 'queueAtMaking'
  | 'grantIgnored'
  | 'grantAsRefusal'
  | 'probeGrantToWaiter'
  | 'probeGrantHandedOn'
  | 'lastWaiter'
  | 'queueForNobody'
  | 'newestFirst'
  | 'settleAtFree'
  | 'oldSettleResets'
  | 'letGoAtGrant'
  | 'reasonSwapped'
  | 'queuedGrantIgnored'
  | 'waiterAtEnd'
  | 'memoryByWorld'
  | 'noOutboxClearClosed'
  | 'noOutboxClearTells'
  | 'noOutboxAsksLock'
  | 'noOutboxClearAfterClose';

/** The journal's lock name. */
export const JNAME = 'journal';

export type SCfg = {
  readonly mutant: ShellMutant;
  /** The journal's own configuration: its mutant switch (none unless a kill row of law 8 sets one), fold, size trigger. */
  readonly journal: Cfg;
  /** A lock manager exists. */
  readonly locks: boolean;
  /** The driver's help, not a store that orders by itself: it lands every issued call of an ended or dead shell before it answers any other shell's read. */
  readonly orderly: boolean;
};
export const scfgOf = (
  mutant: ShellMutant = 'none',
  more: Partial<SCfg> = {},
): SCfg => ({
  mutant,
  journal: cfgOf(),
  locks: true,
  orderly: false,
  ...more,
});

export type SEv =
  | { readonly k: 'step'; readonly n: number; readonly what: string }
  | { readonly k: 'j'; readonly w: number; readonly e: Ev }
  | {
      readonly k: 'jopen';
      readonly w: number;
      readonly inst: string;
      readonly shell: string;
    }
  | {
      readonly k: 'mk';
      readonly tab: string;
      readonly shell: string;
      readonly mode: Mode;
      readonly via: Via;
      /** Only on a shell with no outbox: its mode is then not read. */
      readonly noOutbox?: true;
    }
  | { readonly k: 'kill'; readonly tab: string }
  /** The transport factory returned (or threw) to the shell. */
  | { readonly k: 'tret'; readonly shell: string }
  | {
      readonly k: 'call';
      readonly shell: string;
      readonly what: AppWhat;
      readonly via: Via;
      readonly id: string | null;
      readonly records: readonly Rec[];
      readonly reason: string | null;
    }
  | {
      readonly k: 'lreq';
      readonly shell: string;
      readonly tab: string;
      readonly req: number;
      readonly ifAvailable: boolean;
    }
  /** The broker gives a user the lock (`m`: the manager's request it heard granted). */
  | {
      readonly k: 'lgrant';
      readonly shell: string;
      readonly req: number;
      readonly m: number | null;
    }
  /** The broker tells a user "not available": the manager's refusal of `m`, or its own answer (`local`). */
  | {
      readonly k: 'lnot';
      readonly shell: string;
      readonly req: number;
      readonly m: number | null;
      readonly local: 'held' | 'queued' | 'none' | null;
    }
  /** A user lets go of the lock, or stops waiting. */
  | {
      readonly k: 'lrel' | 'lcancel';
      readonly shell: string;
      readonly req: number;
      readonly death: boolean;
    }
  /** The broker's request to the manager, sent for the ask `ask` of `shell`. */
  | {
      readonly k: 'mreq';
      readonly tab: string;
      readonly shell: string;
      readonly ask: number;
      readonly req: number;
      readonly ifAvailable: boolean;
    }
  /** The manager's judgments, which nobody hears at once ('mqueue': a queued request joins the queue). */
  | {
      readonly k: 'mgrant' | 'mnot' | 'mqueue';
      readonly tab: string;
      readonly req: number;
    }
  /** The page hears a judgment. */
  | {
      readonly k: 'mhear';
      readonly tab: string;
      readonly req: number;
      readonly what: 'grant' | 'not' | 'settle';
    }
  /** The broker lets go; the manager frees; a request cancelled. */
  | {
      readonly k: 'mrel' | 'mfree' | 'mcancel';
      readonly tab: string;
      readonly req: number;
      readonly death: boolean;
    }
  /** A grant nobody wants, given back. */
  | { readonly k: 'bback'; readonly tab: string; readonly req: number }
  | {
      readonly k: 'del';
      readonly shell: string;
      readonly call: number;
      readonly phase: 'issue' | 'answer';
      readonly ok: boolean;
    }
  | {
      readonly k: 'cb';
      readonly shell: string;
      readonly kind: CbKind;
      readonly args: readonly unknown[];
      readonly n: number;
    }
  | {
      readonly k: 'act';
      readonly shell: string;
      readonly n: number;
      readonly act: Act;
    }
  | {
      readonly k: 'seen';
      readonly shell: string;
      readonly n: number;
      readonly status: Status;
      readonly reason: string | null;
      readonly storing: number;
      readonly storage: string | null;
      readonly unreadable: boolean;
      readonly acked: boolean;
    }
  | { readonly k: 'thrown'; readonly n: number; readonly what: Thrown }
  | { readonly k: 'report'; readonly n: number }
  | { readonly k: 'reportFail'; readonly n: number }
  | { readonly k: 'escaped'; readonly n: number }
  | {
      readonly k: 'psettle';
      readonly shell: string;
      readonly id: string;
      readonly ok: boolean;
      readonly reason: string | null;
    }
  | {
      readonly k: 'probe';
      readonly shell: string;
      readonly status: Status;
      readonly reason: string | null;
      readonly storing: number;
      readonly storage: string | null;
      readonly unreadable: boolean;
      readonly acked: boolean;
    };

/** What an application callback throws: an error, or a value that is not one. */
export type Thrown = 'error' | 'string' | 'undefined' | 'object';
export const THROWN: readonly Thrown[] = [
  'error',
  'string',
  'undefined',
  'object',
];
export class AppThrow extends Error {
  constructor(readonly n: number) {
    super('application callback ' + n);
  }
}
/** What the global reporter throws when it fails. */
export class ReporterThrow extends Error {
  constructor(readonly n: number) {
    super('reporter at callback ' + n);
  }
}

// ---------------------------------------------------------------------------------------------
// The lock manager: one exclusive lock, never stolen. It judges requests in the order they were made:
// an `ifAvailable` request is granted only when no lock is held and nothing is queued, else refused and
// never queued; a queued request is granted when it is first and no lock is held. A page hears each
// judgment later, at a step of its own, in any order between requests. A holder lets go; the manager
// frees the lock later, at a step of its own, and judges the queue in the same act; the page hears the
// settling later still. A tab's death frees and drops everything of that tab at once.

type MReq = {
  readonly req: number;
  readonly b: Broker;
  readonly ifAvailable: boolean;
};
export type Hearing = {
  readonly r: MReq;
  readonly what: 'grant' | 'not' | 'settle';
};
export class Locks {
  holder: MReq | null = null;
  /** The holder has let go and the manager has not freed the lock yet: to everyone it is still held. */
  lettingGo = false;
  readonly queue: MReq[] = [];
  /** Requests made and not judged yet, in the order they were made. */
  readonly pending: MReq[] = [];
  /** Judgments the page has not heard yet, in judgment order; the driver hears them in any order. */
  readonly hearings: Hearing[] = [];
  /** A mutant only: requests cancelled while their grant was on its way. */
  private readonly aborted = new Set<number>();
  private n = 0;
  constructor(private readonly w: SWorld) {}
  request(b: Broker, ifAvailable: boolean, u: User): number {
    const req = ++this.n;
    this.w.log.push({
      k: 'mreq',
      tab: b.tab,
      shell: u.s.id,
      ask: u.n,
      req,
      ifAvailable,
    });
    const r = { req, b, ifAvailable };
    if (!ifAvailable && this.w.cfg.mutant === 'queueAtMaking') this.enqueue(r);
    else this.pending.push(r);
    return req;
  }
  due(): boolean {
    return this.pending.length > 0 || (!this.holder && this.queue.length > 0);
  }
  private enqueue(r: MReq) {
    this.queue.push(r);
    this.w.log.push({ k: 'mqueue', tab: r.b.tab, req: r.req });
  }
  freeDue(): boolean {
    return this.lettingGo;
  }
  hearDue(): boolean {
    return this.hearings.length > 0;
  }
  /** One step of the manager: every request made before it is judged, in the order they were made; a queued one joins the queue there. Nobody is told here. */
  step() {
    const old = this.w.cfg.mutant === 'queueAtMaking';
    if (!old && !this.holder && this.queue.length) this.grantHead();
    for (const p of this.pending.splice(0)) {
      if (!p.ifAvailable) {
        this.enqueue(p);
        if (!this.holder) this.grantHead();
        continue;
      }
      const ok = !this.holder && this.queue.length === 0;
      if (ok) this.holder = p;
      this.w.log.push({ k: ok ? 'mgrant' : 'mnot', tab: p.b.tab, req: p.req });
      this.hearings.push({ r: p, what: ok ? 'grant' : 'not' });
    }
    if (!this.holder && this.queue.length) this.grantHead();
  }
  /** A step of the manager that frees a lock its holder let go and grants the queue's head in the same act. */
  free() {
    if (!this.holder || !this.lettingGo) return;
    const h = this.holder;
    this.holder = null;
    this.lettingGo = false;
    this.w.log.push({ k: 'mfree', tab: h.b.tab, req: h.req, death: false });
    this.hearings.push({ r: h, what: 'settle' });
    if (this.w.cfg.mutant === 'settleAtFree')
      this.w.guard(() => h.b.heard('settle', h.req));
    if (this.queue.length) this.grantHead();
  }
  private grantHead() {
    const q = this.queue.shift() as MReq;
    this.holder = q;
    this.w.log.push({ k: 'mgrant', tab: q.b.tab, req: q.req });
    this.hearings.push({ r: q, what: 'grant' });
  }
  /** The page hears one judgment. A grant of a request it cancelled is let go at its delivery, and nobody is told. */
  hear(h: Hearing) {
    const at = this.hearings.indexOf(h);
    if (at < 0) return;
    this.hearings.splice(at, 1);
    const { r, what } = h;
    this.w.log.push({ k: 'mhear', tab: r.b.tab, req: r.req, what });
    if (what === 'not') this.hearings.push({ r, what: 'settle' });
    if (this.aborted.has(r.req)) {
      if (what === 'grant') this.release(r.req);
      return;
    }
    this.w.guard(() => r.b.heard(what, r.req));
  }
  /** The holder lets go: the manager is told, and nobody else; the lock stays held until the manager frees it. */
  release(req: number): boolean {
    if (this.holder?.req !== req || this.lettingGo) return false;
    this.lettingGo = true;
    this.w.log.push({
      k: 'mrel',
      tab: this.holder.b.tab,
      req,
      death: false,
    });
    return true;
  }
  /** A mutant only: the request is cancelled. Queued, it leaves the queue; granted and not yet heard, it is let go at its delivery. */
  cancel(req: number) {
    const b = [...this.queue, ...this.pending].find((x) => x.req === req)?.b;
    for (const list of [this.queue, this.pending]) {
      const at = list.findIndex((x) => x.req === req);
      if (at >= 0) list.splice(at, 1);
    }
    const tab = b?.tab ?? this.holder?.b.tab ?? '';
    this.w.log.push({ k: 'mcancel', tab, req, death: false });
    this.aborted.add(req);
  }
  dropTab(tab: string) {
    if (this.holder && this.holder.b.tab === tab) {
      const h = this.holder;
      this.holder = null;
      if (!this.lettingGo)
        this.w.log.push({ k: 'mrel', tab, req: h.req, death: true });
      this.lettingGo = false;
      this.w.log.push({ k: 'mfree', tab, req: h.req, death: true });
    }
    for (let i = this.hearings.length - 1; i >= 0; i--)
      if (this.hearings[i].r.b.tab === tab) this.hearings.splice(i, 1);
    for (const list of [this.queue, this.pending])
      for (let i = list.length - 1; i >= 0; i--)
        if (list[i].b.tab === tab) {
          const [q] = list.splice(i, 1);
          this.w.log.push({ k: 'mcancel', tab, req: q.req, death: true });
        }
  }
}

// ---------------------------------------------------------------------------------------------
// The broker: one per tab (one lock manager object and one lock name), the tab's only party to the
// manager. Its users are a shell's boot and a clear after an ending. A user asks; a 'queue' shell told
// no waits. One request at the manager at a time, never aborted; a probe first, a queued request only
// as the next act after a refusal; what the tab itself holds or queues for, it answers at the ask.

export type BState = 'none' | 'probing' | 'queued' | 'held' | 'returning';
/** One asker of the broker: a shell's boot, or one clear attempt after an ending. */
export type User = {
  /** Its ask's number; a new one when it becomes a waiter. */
  n: number;
  readonly s: Shell;
  /** Its broker: the tab's, or, for one mutant, one of its own. */
  readonly b: Broker;
  /** A 'queue' shell: told no, it waits. */
  readonly waits: boolean;
  readonly live: () => boolean;
  readonly grant: () => void;
  readonly no: () => void;
  waiter: boolean;
  /** The order in which it asked. */
  readonly seq: number;
};
export class Broker {
  state: BState = 'none';
  /** The one request at the manager, and what it is. */
  req: number | null = null;
  private queued = false;
  probeFor: User | null = null;
  holder: User | null = null;
  /** Asks waiting and waiters, in the order they asked. */
  readonly line: User[] = [];
  /** A mutant only: the manager's last word was a refusal. */
  private lastNo = false;
  private deciding = false;
  private again = false;
  /** A mutant only: an old settling reset the broker once. */
  private reset = false;
  constructor(
    private readonly w: SWorld,
    readonly tab: string,
  ) {}
  private get m(): ShellMutant {
    return this.w.cfg.mutant;
  }
  private get L(): Locks {
    return this.w.locks as Locks;
  }
  ask(u: User) {
    this.w.log.push({
      k: 'lreq',
      shell: u.s.id,
      tab: this.tab,
      req: u.n,
      ifAvailable: true,
    });
    this.line.push(u);
    this.redecide();
  }
  /** A user that ends lets go of what it holds and stops waiting; nothing else. */
  end(u: User) {
    if (this.holder === u) return this.letGo(u);
    const at = this.line.indexOf(u);
    if (at >= 0) this.line.splice(at, 1);
    if (at < 0 && this.probeFor !== u) return;
    this.w.log.push({ k: 'lcancel', shell: u.s.id, req: u.n, death: false });
    if (
      this.m === 'cancelAtEnding' &&
      (this.state === 'probing' || this.state === 'queued')
    ) {
      if (this.probeFor === u) this.probeFor = null;
      const live = this.line.some((x) => x.waiter && x.live());
      const req = this.req;
      if (
        req !== null &&
        !this.probeFor &&
        (this.state === 'probing' || !live)
      ) {
        this.L.cancel(req);
        this.settled();
      }
    }
  }
  /** The tab dies: its users hold and wait for nothing any more. */
  died() {
    const h = this.holder;
    this.holder = null;
    if (h) this.w.log.push({ k: 'lrel', shell: h.s.id, req: h.n, death: true });
    const p =
      this.probeFor && !this.line.includes(this.probeFor)
        ? [this.probeFor]
        : [];
    for (const u of [...p, ...this.line.splice(0)])
      this.w.log.push({ k: 'lcancel', shell: u.s.id, req: u.n, death: true });
    this.probeFor = null;
  }
  letGo(u: User) {
    if (this.holder !== u) return;
    this.holder = null;
    this.w.log.push({ k: 'lrel', shell: u.s.id, req: u.n, death: false });
    if (this.m === 'handOver' && this.line.some((x) => x.live())) {
      this.state = 'held';
      return this.redecide();
    }
    this.giveBack();
  }
  private giveBack() {
    this.state = 'returning';
    if (this.req !== null) this.L.release(this.req);
    if (this.m !== 'noRedecide') this.redecide();
  }
  private settled() {
    this.state = 'none';
    this.req = null;
    this.queued = false;
    this.redecide();
  }
  /** What the page heard from the manager about the broker's one request. */
  heard(what: 'grant' | 'not' | 'settle', req: number) {
    if (req !== this.req) {
      if (this.m === 'oldSettleResets' && what === 'settle' && !this.reset) {
        this.reset = true;
        this.settled();
      }
      return;
    }
    if (this.deciding) return this.answer(what, req);
    this.deciding = true;
    try {
      this.answer(what, req);
    } finally {
      this.deciding = false;
    }
    if (this.m !== 'noRedecide' || what === 'settle') this.redecide();
  }
  /** What a hearing changes, done whole before anyone waiting is decided: an ask made by a user it calls joins the end. */
  private answer(heard: 'grant' | 'not' | 'settle', req: number) {
    if (heard === 'settle') return this.settled();
    const probe = heard === 'grant' && !this.queued;
    if (probe && this.m === 'grantIgnored') return;
    if (heard === 'grant' && this.queued && this.m === 'queuedGrantIgnored')
      return;
    const what = probe && this.m === 'grantAsRefusal' ? 'not' : heard;
    if (what === 'not') {
      this.lastNo = true;
      const p = this.probeFor;
      this.probeFor = null;
      this.state = 'none';
      this.req = null;
      if (p && p.live() && !p.waiter) this.tellNo(p, null, req);
      if (this.m === 'staleRefusal')
        for (const x of [...this.line])
          if (!x.waiter && x.live()) {
            this.line.splice(this.line.indexOf(x), 1);
            this.tellNo(x, null, req);
          }
      const waiter =
        this.line.find((x) => x.waiter && x.live()) ??
        (this.m === 'queueForNobody' ? p : undefined);
      if (waiter) this.send(waiter, false);
      return this.redecide();
    }
    this.lastNo = false;
    const p = this.probeFor;
    this.probeFor = null;
    const live = p && p.live() ? p : null;
    const to = !this.queued
      ? this.m === 'probeGrantToWaiter'
        ? (this.line.find((x) => x.waiter && x.live()) ?? live)
        : this.m === 'probeGrantHandedOn'
          ? (live ?? this.line.find((x) => x.live()) ?? null)
          : live
      : this.m === 'lastWaiter'
        ? ([...this.line].reverse().find((x) => x.waiter && x.live()) ?? null)
        : (this.line.find((x) => x.waiter && x.live()) ?? null);
    this.queued = false;
    if (!to) {
      this.w.log.push({ k: 'bback', tab: this.tab, req });
      if (this.m === 'keepUnwanted') {
        this.state = 'held';
        return this.redecide();
      }
      return this.giveBack();
    }
    this.give(to, req);
  }
  private give(to: User, req: number | null) {
    const at = this.line.indexOf(to);
    if (at >= 0) this.line.splice(at, 1);
    this.state = 'held';
    if (this.m !== 'recordAfterCall') this.holder = to;
    this.w.log.push({ k: 'lgrant', shell: to.s.id, req: to.n, m: req });
    if (this.m === 'letGoAtGrant' && req !== null) this.L.release(req);
    this.w.guard(() => to.grant());
    if (this.m === 'recordAfterCall') {
      this.pass();
      if (to.live()) this.holder = to;
    }
    if (this.m !== 'noRedecide') this.redecide();
  }
  private send(u: User, ifAvailable: boolean) {
    this.req = this.L.request(this, ifAvailable, u);
    this.queued = !ifAvailable;
    this.state = ifAvailable ? 'probing' : 'queued';
    this.probeFor = ifAvailable ? u : null;
  }
  /** "Not available": from the manager (`local` null), or the broker's own answer, with its reason. */
  private tellNo(
    u: User,
    local: 'held' | 'queued' | 'none' | null,
    m: number | null,
  ) {
    this.w.log.push({ k: 'lnot', shell: u.s.id, req: u.n, m, local });
    if (u.waits) {
      u.waiter = true;
      u.n = this.w.askN();
      // By order of asking, and this is needed: everyone behind it then may be an ask not yet
      // decided, and its own callback may close the holder, so the broker leaves 'held' in the middle
      // of this pass and those asks stay undecided; put at the end, the waiter would stand behind
      // them, and the next probe would go to a later ask (pinned; law asked).
      const at =
        this.m === 'waiterAtEnd'
          ? -1
          : this.line.findIndex((x) => x.seq > u.seq);
      this.line.splice(at < 0 ? this.line.length : at, 0, u);
      this.w.log.push({
        k: 'lreq',
        shell: u.s.id,
        tab: this.tab,
        req: u.n,
        ifAvailable: false,
      });
    }
    this.w.guard(() => u.no());
  }
  /** Every change of state re-decides everyone waiting, in the order they asked; an ask made meanwhile joins the end. */
  redecide() {
    if (this.deciding) return void (this.again = true);
    this.deciding = true;
    try {
      do {
        this.again = false;
        this.pass();
      } while (this.again);
    } finally {
      this.deciding = false;
    }
  }
  private pass() {
    const order = [...this.line];
    if (this.m === 'newestFirst') order.reverse();
    for (const u of order) {
      if (!this.line.includes(u)) continue;
      if (!u.live()) {
        this.line.splice(this.line.indexOf(u), 1);
        continue;
      }
      const held = !!this.holder && this.holder.live();
      if (
        this.state === 'held' &&
        !this.holder &&
        (this.m === 'handOver' || this.m === 'recordAfterCall')
      ) {
        this.give(u, this.req);
        continue;
      }
      if (u.waiter) {
        if (this.state === 'none') this.send(u, true);
        continue;
      }
      if (
        this.m === 'queueWithoutRefusal' &&
        u.waits &&
        this.state === 'none'
      ) {
        u.waiter = true;
        this.send(u, false);
        continue;
      }
      const drop = () => this.line.splice(this.line.indexOf(u), 1);
      const swap = this.m === 'reasonSwapped';
      if (held && this.m !== 'askBesideHolder') {
        drop();
        this.tellNo(u, swap ? 'queued' : 'held', null);
      } else if (this.state === 'queued' && this.m !== 'waitInQueued') {
        drop();
        this.tellNo(u, swap ? 'held' : 'queued', null);
      } else if (
        this.state === 'none' &&
        this.lastNo &&
        this.m === 'localInNone'
      ) {
        drop();
        this.tellNo(u, 'none', null);
      } else if (
        this.state === 'none' ||
        (this.m === 'secondRequest' && this.state === 'probing') ||
        (this.m === 'askBesideHolder' && held)
      ) {
        drop();
        this.send(u, true);
      }
    }
  }
}

/** The one-time delete of the old client's slot: a store call on a key outside the journal. */
export class DelCall {
  answered = false;
  silent = false;
  constructor(
    readonly id: number,
    readonly shell: Shell,
  ) {}
}

// ---------------------------------------------------------------------------------------------
// The shell.

const statusOf = (k: EndKind): Status =>
  k === 'close' || k === 'cleared' ? 'closed' : 'ejected';
/** What a journal's ending reason becomes for the application. */
export const shellReason = (r: string | null): string =>
  r === MOVED || r === EXHAUSTED || r === CLOSED || r === CLEARED
    ? r
    : r === UNREADABLE
      ? UNREADABLE
      : STORAGE;
const sameTip = (a: Tip | null, b: Tip | null) =>
  !!a && !!b && a.rank === b.rank && a.inst === b.inst;

/** A clear after an ending: the promises joined to it, its `ifAvailable` request, the lock it holds, its fresh instance. */
type After = {
  readonly ids: string[];
  /** Its ask of the broker, and the ask it holds the lock by. */
  user: User | null;
  req: number | null;
  j: Journal | null;
  x: string | null;
  done: boolean;
};
type Told = {
  readonly s: Status;
  readonly reason: string | null;
  readonly ending: boolean;
  readonly eject: boolean;
};

export class Shell {
  status: Status = 'connecting';
  reason: string | null = null;
  ended: { kind: EndKind; reason: string | null } | null = null;
  dead = false;
  j: Journal | null = null;
  jw: World | null = null;
  memory = false;
  loaded = false;
  started = false;
  connected = false;
  startPending = false;
  storing = 0;
  /** From a clear's call while running to its answer: the shell holds the lock and has not ended yet. */
  clearing = false;
  private booting = false;
  private loadDone = false;
  /** Ended with its load in flight: the journal stays open for the load's reads, and closes at their answer. */
  private loadOut = false;
  private readonly lateWaits = new Set<string>();
  /** A goes-on mutant: the boot passed an await after the ending and runs on as if nothing ended. */
  private goingOn = false;
  /** The boot's ask of the broker; the ask it holds the lock by; told "not available" once. */
  private user: User | null = null;
  private held: number | null = null;
  private toldNo = false;
  private keptLock = false;
  private loadHid: string | null = null;
  private bornHid: string | null = null;
  private hold: Rec[][] = [];
  private readonly groups = new Map<string, readonly Rec[]>();
  private readonly appGroups = new Set<string>();
  private readonly counted = new Map<
    string,
    { app: boolean; recs: readonly Rec[] }
  >();
  private readonly waiters: string[] = [];
  private readonly queuedClears: string[] = [];
  private readonly liveClears: string[] = [];
  private xhid: string | null = null;
  private clean = false;
  private wroteAfter = false;
  private lastIssued: Tip | null = null;
  private readonly afters: After[] = [];
  /** A clear after an ending resolved: the stored journal was wiped through this shell. */
  private wiped = false;
  /** The application called `close()`, before or after another ending. */
  private appClosed = false;
  /** The stored journal could not be read and the shell runs over a memory journal (health `outboxUnreadable`). */
  outboxUnreadable = false;
  private readonly told: Told[] = [];
  private healthN = 0;
  /** The health callback of the first record's settlement is being delivered (read by the driver's steering only). */
  atBorn = false;
  private telling = false;

  constructor(
    private readonly w: SWorld,
    readonly id: string,
    readonly tab: string,
    readonly mode: Mode,
    /** False: no outbox at all (no store, no key, no lock), a memory journal of its own; the mode is not read. */
    readonly outbox = true,
  ) {}
  private get m(): ShellMutant {
    return this.w.cfg.mutant;
  }

  // ---- what the application reads
  /** A mutant only: an ended shell that reads a late STORED answer of its closed journal as its write stored. */
  lateAnswer(a: string) {
    if (this.ended && a === 'stored') this.clean = true;
  }
  ackedNow(): boolean {
    if (this.ended)
      return (
        !(this.wiped && this.m !== 'wipeKeepsAcked') &&
        !this.loadOut &&
        this.clean &&
        !this.wroteAfter
      );
    return !this.clearing && this.loaded && !this.outstanding();
  }
  health(): {
    storing: number;
    storage: string | null;
    outboxUnreadable: boolean;
  } {
    const k = this.ended?.kind;
    return {
      storing: this.storing,
      storage:
        k === 'storage' || k === 'boot' ? (this.ended?.reason ?? null) : null,
      outboxUnreadable: this.outboxUnreadable,
    };
  }
  private outstanding() {
    return this.hold.length > 0 || this.appGroups.size > 0;
  }

  // ---- the boot
  begin() {
    if (!this.outbox && this.m !== 'noOutboxAsksLock') return this.bootMemory();
    if (!this.w.locks || this.mode === 'off') return this.bootDurable();
    const u = this.w.user(
      this,
      this.mode === 'queue',
      () => !this.dead && (!this.ended || this.m === 'goesOnLock'),
      () => this.lockGranted(),
      () => this.lockRefused(),
    );
    this.user = u;
    u.b.ask(u);
    if (this.m === 'bootBeforeGrant') this.bootDurable();
  }
  private lockGranted() {
    if (this.dead) return;
    this.held = (this.user as User).n;
    if (this.ended) this.goingOn = true;
    if (this.booting) return;
    if (this.toldNo) this.setStatus('connecting');
    if (this.ended && !this.goingOn) return;
    this.bootDurable();
  }
  private lockRefused() {
    if (this.dead || this.booting) return;
    if (this.mode === 'ephemeral' || !this.outbox) return this.bootMemory();
    if (this.toldNo) return;
    this.toldNo = true;
    if (this.m === 'noWaiting') return;
    this.setStatus('waiting');
  }
  private bootDurable() {
    this.booting = true;
    this.w.issueDel(this);
  }
  onDel() {
    if (this.dead) return;
    if (this.ended && this.m !== 'goesOnDel') return;
    if (this.ended) this.goingOn = true;
    this.openJournal(this.w.durable, 'durable');
  }
  private bootMemory() {
    this.booting = true;
    this.openJournal(this.w.newMemory(), 'memory');
  }
  /** The stored journal could not be read: the lock goes, the health tells it, and the shell runs over a memory journal. */
  private fallBack() {
    if (this.m !== 'keepLockAtMemory') this.releaseNow();
    if (this.m !== 'unreadableUntold') {
      this.outboxUnreadable = true;
      this.notifyHealth();
    }
    if (this.ended && !this.goingOn) return;
    this.bootMemory();
  }
  private openJournal(w: World, role: Role) {
    const j = w.open();
    this.w.own(w, j, this);
    this.j = j;
    this.jw = w;
    this.memory = role === 'memory';
    this.loadDone = false;
    this.loadHid = j.load();
  }
  private afterLoad(ok: boolean, value: unknown) {
    if (this.ended && this.m !== 'goesOnLoad') return this.answerFromLoad(ok);
    if (this.ended) this.goingOn = true;
    if (!ok) {
      if (this.memory) return;
      return this.fallBack();
    }
    this.loaded = true;
    const st = (value as Loaded).state;
    this.checkWaiters();
    if (st.length === 0) this.bornHid = this.hand([this.w.rec()], false);
    else this.startPending = true;
  }
  /** A shell ended with its load in flight: the reads are in; both halves answer from them, and the journal closes. */
  private answerFromLoad(ok: boolean) {
    if (!this.loadOut) return;
    this.loadOut = false;
    const k = this.ended?.kind;
    this.clean =
      ok &&
      (k === 'close' || k === 'eject' || k === 'outdated') &&
      !this.outstanding();
    const j = this.j as Journal;
    if (this.m === 'readAfterLoad')
      (this.jw as World).issue(j, 'get', SNAP, undefined, 0);
    if (this.m === 'claimAfterLoad' && ok) {
      const t = j.durable() as Tip;
      (this.jw as World).issue(
        j,
        'claim',
        SNAP,
        { v: FORMAT, seq: t.rank, inst: t.inst, state: [] },
        t.rank,
      );
    }
    j.close();
    const wr = this.waitReason();
    for (const id of this.waiters.splice(0)) {
      const yes = this.clean && !this.wiped && !this.lateWaits.has(id);
      this.w.settleP(this, id, yes, yes ? null : wr);
    }
  }
  private afterBorn(ok: boolean, reason: string | null) {
    if (this.ended && this.m !== 'goesOnBorn') return;
    if (this.ended) this.goingOn = true;
    if (!ok && !this.ended) return this.end('boot', shellReason(reason));
    this.startSession();
  }
  startStep() {
    if (this.dead) return;
    this.startPending = false;
    if (this.ended && this.m !== 'goesOnStart') return;
    if (this.ended) this.goingOn = true;
    this.startSession();
  }
  private startSession() {
    this.started = true;
    if (this.hold.length && this.m === 'startDropsHeld') this.hold = [];
    if (this.hold.length) {
      const recs = this.hold.flat();
      this.hold = [];
      this.hand(recs, true);
      if ((this.ended && !this.goingOn) || this.clearing) return;
    }
    if (this.queuedClears.length && this.m !== 'queuedClearSkipped')
      return this.liveClear([]);
    this.connect();
    if ((this.ended && !this.goingOn) || this.clearing) return;
    this.checkWaiters();
  }
  private connect() {
    if (this.clearing) return;
    if (this.ended && this.m !== 'statusAfterEnd' && !this.goingOn) return;
    const wasEnded = !!this.ended;
    const ok =
      this.safe('transport', []) || this.m === 'transportThrowConnected';
    this.w.log.push({ k: 'tret', shell: this.id });
    const cut = this.clearing || (!!this.ended && !wasEnded);
    this.connected = ok && (!cut || this.m === 'factoryTakenUp');
    if (this.ended && this.m !== 'statusAfterEnd' && !this.goingOn) return;
    this.setStatus(
      !this.connected
        ? 'reconnecting'
        : this.m === 'neverLive'
          ? 'connecting'
          : 'live',
    );
  }

  // ---- the session, as the shell sees it
  private hand(records: readonly Rec[], app: boolean): string {
    const hid = (this.j as Journal).record(records);
    this.groups.set(hid, records);
    if (app) this.appGroups.add(hid);
    this.storing++;
    this.notifyHealth();
    if (
      this.m === 'sendAtSubmission' &&
      app &&
      this.started &&
      this.connected &&
      !this.ended &&
      !this.clearing
    )
      this.send(records);
    return hid;
  }
  /** An eject arrives on the connection: a shell holding none hears none. */
  sessionEject(reason: string) {
    if (this.dead || this.ended || !this.started || !this.connected) return;
    if (this.m === 'hookBeforeCoordinator') this.notifyHealth();
    this.end('eject', reason);
  }
  sessionOutdated() {
    if (this.dead || this.ended || !this.started) return;
    this.end('outdated', SCHEMA);
  }
  drop() {
    if (this.dead || this.ended) return;
    if (this.clearing && this.m === 'clearingDropKept') return;
    if (!this.started || !this.connected) return;
    this.connected = false;
    if (this.m === 'dropUntold' || this.clearing) return;
    this.setStatus('reconnecting');
  }
  reconnect() {
    if (this.dead || this.ended || this.clearing) return;
    if (!this.started || this.connected) return;
    if (this.m === 'reconnectNoFactory') {
      this.connected = true;
      return this.setStatus('live');
    }
    this.connect();
  }

  // ---- the application's calls
  write(records: readonly Rec[]) {
    if (this.dead) return;
    if (this.ended || this.clearing) {
      if (this.m !== 'wroteAfterIgnored') this.wroteAfter = true;
      return;
    }
    if (!this.started) {
      this.hold.push([...records]);
      return;
    }
    this.hand(records, true);
  }
  close() {
    if (this.dead) return;
    this.appClosed = true;
    this.end('close', null);
  }
  whenAcked(id: string) {
    if (this.dead) return;
    if (this.ended && this.loadOut) {
      if (this.wroteAfter) this.lateWaits.add(id);
      return void this.waiters.push(id);
    }
    if (this.ended)
      return this.w.settleP(this, id, this.ackedNow(), this.waitReason());
    if (this.clearing && this.m !== 'whenAckedClearingWaits')
      return this.w.settleP(this, id, false, CLEARED);
    if (this.ackedNow()) return this.w.settleP(this, id, true, null);
    this.waiters.push(id);
  }
  clearOutbox(id: string) {
    if (this.dead) return;
    if (this.ended) {
      if (!this.outbox) return this.clearNoOutbox(id);
      const closed = this.appClosed && this.m !== 'clearAfterCloseThroughLock';
      if (closed || this.memory || this.j === null)
        return this.w.settleP(this, id, false, CLOSED);
      const a = this.afters.find((x) => !x.done);
      if (a && this.m !== 'secondClearBusy') return void a.ids.push(id);
      return this.clearAfterEnd(id);
    }
    if (this.started) return this.liveClear([id]);
    this.queuedClears.push(id);
  }
  /** A shell with no outbox, after an ending: nothing is left to wipe; resolved at once, unless the application closed it or its boot failed. */
  private clearNoOutbox(id: string) {
    const closed =
      (this.appClosed && this.m !== 'noOutboxClearAfterClose') ||
      this.ended?.kind === 'boot' ||
      this.m === 'noOutboxClearClosed';
    if (closed) return this.w.settleP(this, id, false, CLOSED);
    this.wiped = true;
    this.w.settleP(this, id, true, null);
    if (this.m === 'noOutboxClearTells') this.tell('cleared', CLEARED);
  }
  /** A clear while running: the journal's clear() at the call, the session's rules at the call; the ending waits for the clear's answer. */
  private liveClear(ids: readonly string[]) {
    this.liveClears.push(...this.queuedClears.splice(0), ...ids);
    if (this.clearing) return;
    this.clearing = true;
    this.xhid = (this.j as Journal).clear();
    if (this.m === 'clearResolvesEarly')
      for (const id of this.liveClears.splice(0))
        this.w.settleP(this, id, true, null);
    if (this.m !== 'waitersKeptAtClear')
      for (const id of this.waiters.splice(0))
        this.w.settleP(this, id, false, CLEARED);
    if (this.m === 'clearEndsAtCall') return this.end('cleared', CLEARED);
    if (this.m === 'clearTellsAtCall') this.tell('cleared', CLEARED);
  }
  /** The clear's answer: the coordinator runs once, by what the store said. */
  private clearSettled(ok: boolean, reason: string | null) {
    if (this.m === 'clearEndsAtCall') {
      for (const id of this.liveClears.splice(0))
        this.w.settleP(this, id, ok, ok ? null : shellReason(reason));
      return;
    }
    if (this.ended) return;
    if (ok) return this.end('cleared', CLEARED);
    this.end(
      'storage',
      this.m === 'refusedClearAsStorage' ? STORAGE : shellReason(reason),
    );
  }

  // ---- the ending coordinator
  end(kind: EndKind, reason: string | null) {
    if (this.dead) return;
    if (this.ended) {
      if (this.m === 'secondEndingOverwrites') {
        this.ended = { kind, reason };
        this.status = statusOf(kind);
        this.reason = reason;
      }
      if (kind === 'close' && this.keptLock) {
        this.keptLock = false;
        this.releaseNow();
      }
      if (kind === 'close' && this.m !== 'closeLeavesClear') this.endAfters();
      return;
    }
    this.ended = { kind, reason };
    this.loadOut =
      this.j !== null && !this.loadDone && this.m !== 'answerAtEnding';
    this.clean =
      (kind === 'close' || kind === 'eject' || kind === 'outdated') &&
      (this.loaded || (this.j === null && this.m !== 'noLoadRejects')) &&
      !this.clearing &&
      !this.outstanding();
    if (this.m === 'settleBeforeRelease') {
      this.closeJournal(kind);
      this.settleOwed(kind, reason);
      this.releaseLock(kind);
      return this.tell(kind, reason);
    }
    if (this.m === 'tellBeforeRelease') this.tell(kind, reason);
    if (this.m === 'releaseBeforeClose') {
      this.releaseLock(kind);
      this.closeJournal(kind);
    } else {
      this.closeJournal(kind);
      this.releaseLock(kind);
    }
    if (this.m === 'settleAfterTell') {
      this.tell(kind, reason);
      return this.settleOwed(kind, reason);
    }
    this.settleOwed(kind, reason);
    if (this.m !== 'tellBeforeRelease') this.tell(kind, reason);
  }
  /** Closed for writes at every ending; a load in flight keeps it open for its reads (closed at their answer). */
  private closeJournal(kind: EndKind) {
    if (!this.j || this.loadOut) return;
    if (kind === 'cleared' && this.m === 'clearEndsAtCall') return;
    const j = this.j;
    if (this.m === 'closeNextStep')
      return void this.w.later.push(() => j.close());
    j.close();
  }
  private releaseLock(kind: EndKind) {
    if (!this.w.locks) return;
    if (this.held !== null) {
      if (
        this.m === 'keepLockAfterEject' &&
        (kind === 'eject' || kind === 'outdated' || kind === 'storage')
      )
        this.keptLock = true;
      else if (this.m === 'endWaitsForStore' && this.callsOut())
        this.w.deferred.add(this);
      else this.releaseNow();
    } else if (
      this.user &&
      this.m !== 'goesOnLock' &&
      this.m !== 'waiterNotLeft'
    )
      this.user.b.end(this.user);
  }
  clearPending(): boolean {
    return this.afters.some((a) => !a.done);
  }
  /** For the driver's weights: a clear after this shell's ending has settled and none is pending. */
  clearedAfter(): boolean {
    return this.afters.length > 0 && !this.clearPending() && !this.appClosed;
  }
  callsOut(): boolean {
    const j = this.j;
    return (
      !!j &&
      !!this.jw &&
      this.jw.calls.some((c) => c.inst === j.id && !c.answered)
    );
  }
  releaseNow() {
    if (this.held === null || !this.user) return;
    this.held = null;
    this.user.b.letGo(this.user);
  }
  private waitReason(): string {
    const e = this.ended;
    if (!e) return CLOSED;
    if (this.wiped && this.m !== 'wipeKeepsAcked') return CLEARED;
    return e.kind === 'close' ? CLOSED : (e.reason ?? CLOSED);
  }
  private settleOwed(kind: EndKind, reason: string | null) {
    const wr = this.waitReason();
    if (!this.loadOut)
      for (const id of this.waiters.splice(0))
        this.w.settleP(this, id, this.clean, this.clean ? null : wr);
    for (const id of this.queuedClears.splice(0))
      this.w.settleP(this, id, false, reason ?? CLOSED);
    if (kind === 'cleared' && this.m === 'clearEndsAtCall') return;
    if (kind === 'close' && this.m === 'closeKeepsClear') return;
    const cleared = kind === 'cleared';
    for (const id of this.liveClears.splice(0))
      this.w.settleP(this, id, cleared, cleared ? null : (reason ?? CLOSED));
  }
  private tell(kind: EndKind, reason: string | null) {
    this.status = statusOf(kind);
    this.reason = reason;
    this.notifyStatus(
      this.status,
      reason,
      true,
      this.status === 'ejected' || kind === 'cleared',
    );
  }

  // ---- callbacks: one caller that catches, reports, and goes on; gates after an ending
  private safe(kind: CbKind, args: readonly unknown[]): boolean {
    try {
      this.w.callback(this, kind, args);
      return true;
    } catch (e) {
      const what = this.w.thrownKind(e);
      if (what === null || this.m === 'throwEscapes') throw e;
      if (
        (what === 'string' && this.m === 'stringEscapes') ||
        (what === 'undefined' && this.m === 'undefinedEscapes') ||
        (what === 'object' && this.m === 'objectEscapes')
      )
        throw e;
      const n = this.w.takeThrown();
      try {
        this.w.report(n);
      } catch (r) {
        if (!(r instanceof ReporterThrow) || this.m === 'reporterThrowEscapes')
          throw r;
        if (this.m === 'reportRetried')
          try {
            this.w.report(n);
          } catch {
            /* the reporter's failure changes nothing */
          }
      }
      return false;
    }
  }
  private setStatus(s: Status) {
    if (this.clearing && !this.ended) return;
    if (this.ended && this.m !== 'statusAfterEnd' && !this.goingOn) return;
    this.status = s;
    this.notifyStatus(s, null, false);
  }
  private gated() {
    return (
      (this.clearing && !this.ended) ||
      (!!this.ended && this.m !== 'statusAfterEnd' && !this.goingOn)
    );
  }
  /** One change at a time, in order: a change that has started is heard by every listener; the gates apply when a change starts. */
  private notifyStatus(
    s: Status,
    reason: string | null,
    ending: boolean,
    eject = false,
  ) {
    this.told.push({ s, reason, ending, eject });
    if (this.telling) return;
    this.telling = true;
    try {
      for (let t = this.told.shift(); t; t = this.told.shift()) {
        if (!t.ending && this.gated()) continue;
        if (t.eject && this.m === 'ejectBeforeStatus')
          this.safe('eject', [t.reason]);
        for (let k = 0; k < STATUS_LISTENERS; k++) {
          if (this.m === 'stopsDelivery' && !t.ending && this.gated()) break;
          if (
            !this.safe('status', [k, t.s, t.reason]) &&
            this.m === 'throwSkipsRest'
          )
            break;
        }
        if (
          this.m === 'listenerTwice' &&
          t.s === 'reconnecting' &&
          !this.gated()
        )
          this.safe('status', [STATUS_LISTENERS - 1, t.s, t.reason]);
        if (t.eject && this.m !== 'ejectBeforeStatus')
          this.safe('eject', [t.reason]);
      }
    } finally {
      this.telling = false;
    }
  }
  private notifyHealth() {
    if (this.ended && this.m !== 'statusAfterEnd') return;
    if (this.m === 'noHealthWhileClearing' && this.clearing) return;
    if (this.m === 'healthSuppressed' && this.started && !this.clearing) return;
    const storing =
      this.m === 'healthCountWrong' && !this.clearing
        ? this.storing + 1
        : this.storing;
    this.healthN++;
    this.safe('health', [storing, this.outboxUnreadable]);
  }
  private send(records: readonly Rec[]) {
    if (this.safe('send', [records])) return;
    if (this.ended) return;
    this.connected = false;
    if (this.m === 'sendThrowUntold') return;
    this.setStatus('reconnecting');
  }
  private checkWaiters() {
    if (this.ended || !this.ackedNow()) return;
    for (const id of this.waiters.splice(0))
      this.w.settleP(this, id, true, null);
  }

  // ---- what the journals tell the shell (delivered after the journal's own step)
  heardSettle(w: World, e: Extract<Ev, { k: 'settle' }>) {
    if (this.dead) return;
    const f = this.afters.find((x) => x.j?.id === e.inst);
    if (f && w === this.w.durable) return this.freshSettle(f, e);
    if (w !== this.jw || e.inst !== this.j?.id) return;
    if (e.hid === this.loadHid) {
      this.loadDone = true;
      return this.afterLoad(e.ok, e.value);
    }
    if (e.hid === this.xhid) return this.clearSettled(e.ok, e.reason);
    const got = this.counted.get(e.hid);
    if (!got) return;
    this.counted.delete(e.hid);
    const { app, recs } = got;
    if (e.hid === this.bornHid) {
      const told = this.healthN;
      this.afterBorn(e.ok, e.reason);
      if (e.ok && told === this.healthN && this.m !== 'bornUntold') {
        this.atBorn = true;
        try {
          this.notifyHealth();
        } finally {
          this.atBorn = false;
        }
      }
      return;
    }
    const ending =
      !e.ok &&
      e.reason !== CLOSED &&
      e.reason !== CLEARED &&
      e.reason !== NOT_LOADED;
    if (ending && !this.ended)
      return this.end(this.started ? 'storage' : 'boot', shellReason(e.reason));
    if (e.ok && this.m !== 'noCheckWaitersAtStored') this.checkWaiters();
    this.notifyHealth();
    if (this.ended || this.clearing || this.m === 'sendAtSubmission') return;
    const connected = this.connected || this.m === 'sendWhenDisconnected';
    if (e.ok && app && this.started && connected)
      this.send(this.m === 'emptySend' ? [] : recs);
  }
  /** The journal's own counts, read at once: a settlement is counted in the step it happens in. */
  count(w: World, e: Extract<Ev, { k: 'settle' }>) {
    if (this.dead || w !== this.jw || e.inst !== this.j?.id) return;
    const recs = this.groups.get(e.hid);
    if (!recs) return;
    this.groups.delete(e.hid);
    this.counted.set(e.hid, { app: this.appGroups.delete(e.hid), recs });
    const handed =
      this.m === 'closedStillStoring' &&
      this.ended !== null &&
      e.reason === CLOSED;
    if ((e.ok || this.m !== 'storingAtSubmission') && !handed) this.storing--;
  }
  heardEnd(j: Journal, reason: string) {
    if (this.dead || this.ended || j !== this.j || this.m === 'noEndHook')
      return;
    this.end(this.started ? 'storage' : 'boot', shellReason(reason));
  }
  heardIssue(w: World, e: Extract<Ev, { k: 'issue' }>) {
    if (this.dead || e.key !== LOG || e.kind === 'get') return;
    if (w === this.jw && e.inst === this.j?.id && !this.memory)
      this.lastIssued = { rank: e.rank, inst: e.inst };
    const f = this.afters.find((x) => x.j?.id === e.inst);
    if (this.m !== 's6ReleaseAtIssue') return;
    if (f && f.x !== null && w === this.w.durable) this.s6Release(f);
  }

  // ---- a clear after an ending: an attempt of its own, ended by its answer, a close, or the tab's death
  private clearAfterEnd(id: string) {
    const a: After = {
      ids: [id],
      user: null,
      req: null,
      j: null,
      x: null,
      done: false,
    };
    this.afters.push(a);
    if (!this.w.locks || this.m === 'clearNoLock') return this.s6Load(a);
    const u = this.w.user(
      this,
      false,
      () => !a.done && !this.dead,
      () => {
        a.req = u.n;
        this.s6Load(a);
      },
      () => {
        if (this.m === 'clearOnBusy') return this.s6Load(a);
        this.settleAfter(a, false, BUSY);
      },
    );
    a.user = u;
    u.b.ask(u);
  }
  private s6Load(a: After) {
    const j = this.w.durable.open();
    this.w.own(this.w.durable, j, this);
    a.j = j;
    j.load();
    if (this.m !== 'secondFresh') return;
    const k = this.w.durable.open();
    this.w.own(this.w.durable, k, this);
    k.load();
  }
  private s6Release(a: After) {
    if (a.req === null || !a.user) return;
    a.req = null;
    a.user.b.letGo(a.user);
  }
  private settleAfter(a: After, ok: boolean, reason: string | null) {
    a.done = true;
    if (ok) this.wiped = true;
    for (const id of a.ids.splice(0)) this.w.settleP(this, id, ok, reason);
  }
  /** A close on an ended shell ends every clear still pending after its ending: its fresh instance closed, its lock released, 'closed'. */
  private endAfters() {
    for (const a of this.afters) {
      if (a.done) continue;
      if (this.m !== 'freshOpenAtClose') a.j?.close();
      if (a.req !== null) this.s6Release(a);
      else if (a.user) a.user.b.end(a.user);
      this.settleAfter(a, false, CLOSED);
    }
  }
  /** What the shell knew of the stored journal: its journal's tip at its close (a later answer changes nothing); or the tip is a batch of any instance this shell opened, by the name each journal tells (`instance()`). */
  private notMoved(t: Tip): boolean {
    const known = this.j?.durable() ?? null;
    const ownId = this.j?.id ?? null;
    const own = this.j?.instance() ?? null;
    const mine = new Set([
      own,
      ...this.afters.map((a) => a.j?.instance() ?? null),
    ]);
    switch (this.m) {
      case 'onlyFirstInstance':
        return sameTip(t, known) || (own !== null && t.inst === own);
      case 'clearNoTip':
        return true;
      case 'clearRankOnly':
        return t.rank === known?.rank || t.rank === this.lastIssued?.rank;
      case 'ownBatchForeign':
        return sameTip(t, known);
      case 'tipAfterClose': {
        const late = (this.jw?.calls ?? [])
          .filter(
            (c) =>
              c.inst === ownId &&
              c.key === LOG &&
              c.kind !== 'get' &&
              c.answered === 'stored',
          )
          .map((c) => c.rank);
        const top = late.length ? Math.max(...late) : null;
        const stored =
          top !== null && top > (known?.rank ?? 0)
            ? { rank: top, inst: own as string }
            : known;
        return sameTip(t, stored) || sameTip(t, this.lastIssued);
      }
      default:
        return sameTip(t, known) || mine.has(t.inst);
    }
  }
  private freshSettle(a: After, e: Extract<Ev, { k: 'settle' }>) {
    const j = a.j as Journal;
    if (a.done) return;
    if (e.hid === 'L' + j.id) {
      if (!e.ok) {
        this.s6Release(a);
        return this.settleAfter(a, false, shellReason(e.reason));
      }
      if (!this.notMoved((e.value as Loaded).tip)) {
        if (this.m !== 'freshOpenAtMoved') j.close();
        if (this.m !== 'noReleaseFreshMoved') this.s6Release(a);
        return this.settleAfter(a, false, MOVED);
      }
      if (this.m === 'clearWaitsForOwnLate' && this.callsOut()) return;
      a.x = this.m === 'compactForClear' ? j.compact() : j.clear();
      if (this.m === 'clearResolvesEarly') {
        this.wiped = true;
        for (const id of a.ids.splice(0)) this.w.settleP(this, id, true, null);
      }
      return;
    }
    if (e.hid === a.x) {
      this.s6Release(a);
      if (this.m === 'clearResolvesEarly')
        return this.settleAfter(a, true, null);
      this.settleAfter(a, e.ok, e.ok ? null : shellReason(e.reason));
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The world: one event log for everything, the store's journals, the lock manager, the tabs.

export class SWorld {
  readonly log: SEv[] = [];
  readonly durable: World;
  readonly worlds: World[] = [];
  readonly locks: Locks | null;
  readonly shells: Shell[] = [];
  readonly dels: DelCall[] = [];
  readonly deferred = new Set<Shell>();
  readonly tabs: string[] = [];
  readonly deadTabs = new Set<string>();
  private readonly owner = new Map<string, Shell>();
  private readonly notes: (() => void)[] = [];
  private delivering = false;
  cbN = 0;
  stepN = 0;
  /** The driver's cap on the shells of a run. */
  cap = Infinity;
  private recN = 0;
  private pN = 0;
  adv: (n: number, kind: CbKind, s: Shell, args?: readonly unknown[]) => Act =
    () => 'return';
  /** The shells a callback's close, clear or write acts on, in order: its own, or any shells of its tab. */
  aim: (
    n: number,
    s: Shell,
    kind: CbKind,
    args: readonly unknown[],
  ) => readonly Shell[] = (_n, s) => [s];
  /** Callbacks at which the application returns without drawing a choice, so that the later choices move up by one. */
  steer:
    | ((kind: CbKind, args: readonly unknown[], s: Shell) => boolean)
    | null = null;
  private steered = 0;
  /** The kind of value the application throws at a callback (an error unless the driver says otherwise). */
  thrownAs: (n: number) => Thrown = () => 'error';
  /** The reporter fails at the report of this callback's throw. */
  reporterFails: (n: number) => boolean = () => false;
  private throwing: { n: number; v: unknown; what: Thrown } | null = null;

  constructor(readonly cfg: SCfg) {
    this.durable = this.hook(new World(cfg.journal));
    this.durable.split = true;
    this.locks = cfg.locks ? new Locks(this) : null;
  }
  private hook(w: World): World {
    const idx = this.worlds.push(w) - 1;
    w.tap = (e) => {
      this.log.push({ k: 'j', w: idx, e });
      this.stampMemory();
      if (idx > 0 && e.k === 'issue') this.memOut.set(w.calls[e.call - 1], w);
      const s = this.owner.get(idx + ':' + e.inst);
      if (!s) return;
      if (e.k === 'settle') {
        s.count(w, e);
        this.notes.push(() => s.heardSettle(w, e));
      } else if (e.k === 'issue') this.notes.push(() => s.heardIssue(w, e));
      else if (e.k === 'answer' && this.cfg.mutant === 'lateAnswerAcks')
        s.lateAnswer(e.answer);
    };
    w.onEnd = (j) => {
      const s = this.owner.get(idx + ':' + j.id);
      if (s) this.notes.push(() => s.heardEnd(j, j.failed() ?? ''));
    };
    return w;
  }
  widx(w: World): number {
    return this.worlds.indexOf(w);
  }
  newMemory(): World {
    return this.hook(
      new World(cfgOf('none', { trigger: this.cfg.journal.trigger })),
    );
  }
  own(w: World, j: Journal, s: Shell) {
    const idx = this.widx(w);
    this.owner.set(idx + ':' + j.id, s);
    this.log.push({ k: 'jopen', w: idx, inst: j.id, shell: s.id });
  }
  rec(): Rec {
    return ++this.recN;
  }

  // ---- each tab's broker, its only party to the lock manager
  readonly brokers = new Map<string, Broker>();
  private askCount = 0;
  askN(): number {
    return ++this.askCount;
  }
  /** A new user of the tab's broker (for one mutant, of a broker of its own: the shell asks the manager itself). */
  user(
    s: Shell,
    waits: boolean,
    live: () => boolean,
    grant: () => void,
    no: () => void,
  ): User {
    let b = this.brokers.get(s.tab);
    if (this.cfg.mutant === 'shellAsksItself') b = new Broker(this, s.tab);
    else if (!b) this.brokers.set(s.tab, (b = new Broker(this, s.tab)));
    const n = this.askN();
    return { n, s, b, waits, live, grant, no, waiter: false, seq: n };
  }
  tab(): string {
    const t = 't' + (this.tabs.length + 1);
    this.tabs.push(t);
    return t;
  }

  /** A mutant only: journal closes put off to the start of the next step. */
  readonly later: (() => void)[] = [];

  // ---- steps
  step(what: string, fn: () => void) {
    this.stepN++;
    this.log.push({ k: 'step', n: this.stepN, what });
    for (const f of this.later.splice(0)) this.guard(f);
    this.guard(fn);
    this.deliver();
    for (const s of this.shells)
      if (!s.dead) {
        const h = s.health();
        this.log.push({
          k: 'probe',
          shell: s.id,
          status: s.status,
          reason: s.reason,
          storing: h.storing,
          storage: h.storage,
          unreadable: h.outboxUnreadable,
          acked: s.ackedNow(),
        });
      }
  }
  guard(fn: () => void) {
    try {
      fn();
    } catch (e) {
      if (e instanceof ReporterThrow)
        return void this.log.push({ k: 'escaped', n: e.n });
      if (this.thrownKind(e) === null) throw e;
      this.log.push({ k: 'escaped', n: this.takeThrown() });
    }
  }
  /** What the application threw, if `e` is it (anything else is the model's own error, and goes on up). */
  thrownKind(e: unknown): Thrown | null {
    const t = this.throwing;
    return t && Object.is(t.v, e) ? t.what : null;
  }
  takeThrown(): number {
    const n = this.throwing?.n ?? -1;
    this.throwing = null;
    return n;
  }
  /** The global reporter: one attempt, logged; it may itself throw. */
  report(n: number) {
    this.log.push({ k: 'report', n });
    if (!this.reporterFails(n)) return;
    this.log.push({ k: 'reportFail', n });
    throw new ReporterThrow(n);
  }
  /** The journals' notifications, then the memory stores, until nothing is left: the microtasks of the step. */
  deliver() {
    if (this.delivering) return;
    this.delivering = true;
    try {
      for (let guard = 0; guard < 100_000; guard++) {
        const n = this.notes.shift();
        if (n) {
          this.guard(n);
          continue;
        }
        for (const s of [...this.deferred])
          if (!s.callsOut()) {
            this.deferred.delete(s);
            s.releaseNow();
          }
        if (!this.drainMemory()) return;
      }
      throw new Error('delivery did not settle');
    } finally {
      this.delivering = false;
    }
  }
  /**
   * The memory stores' unanswered calls and pending ticks, in the order they were made: a call at its
   * issue, a tick at the first event or drain after the journal call that made it pending.
   */
  private readonly memOut = new Map<Call | Journal, World>();
  private stampMemory() {
    for (const w of this.worlds.slice(1))
      for (const j of w.journals)
        if (!j.tickPending || j.crashed) this.memOut.delete(j);
        else if (!this.memOut.has(j)) this.memOut.set(j, w);
  }
  /** One answer of the memory stores: the earliest made of their unanswered calls and pending ticks, over every store. */
  private drainMemory(): boolean {
    if (this.cfg.mutant === 'memoryByWorld') return this.drainByWorld();
    this.stampMemory();
    for (const [x, w] of this.memOut) {
      this.memOut.delete(x);
      if (x instanceof Journal) {
        if (!x.tickPending || x.crashed) continue;
        w.tick(x);
      } else {
        if (x.answered) continue;
        if (x.kind === 'get') w.read(x);
        else {
          w.land(x);
          w.answer(x, x.landed === 'stored' ? 'stored' : 'refused');
        }
      }
      return true;
    }
    return false;
  }
  private drainByWorld(): boolean {
    for (const w of this.worlds.slice(1)) {
      const c = w.calls.find((x) => !x.answered);
      if (c) {
        if (c.kind === 'get') w.read(c);
        else {
          w.land(c);
          w.answer(c, c.landed === 'stored' ? 'stored' : 'refused');
        }
        return true;
      }
      const j = w.journals.find((x) => x.tickPending && !x.crashed);
      if (j) {
        w.tick(j);
        return true;
      }
    }
    return false;
  }

  // ---- the application and the tabs
  mkShell(
    tab: string,
    mode: Mode,
    via: Via = 'schedule',
    outbox = true,
  ): Shell {
    const s = new Shell(
      this,
      's' + (this.shells.length + 1),
      tab,
      mode,
      outbox,
    );
    this.shells.push(s);
    this.log.push(
      outbox
        ? { k: 'mk', tab, shell: s.id, mode, via }
        : { k: 'mk', tab, shell: s.id, mode, via, noOutbox: true },
    );
    s.begin();
    return s;
  }
  kill(tab: string) {
    this.log.push({ k: 'kill', tab });
    this.deadTabs.add(tab);
    for (const s of this.shells)
      if (s.tab === tab && !s.dead) {
        s.dead = true;
        this.deferred.delete(s);
        for (const w of this.worlds)
          for (const j of w.journals)
            if (this.owner.get(this.widx(w) + ':' + j.id) === s) w.crash(j);
      }
    this.brokers.get(tab)?.died();
    this.brokers.delete(tab);
    this.locks?.dropTab(tab);
  }
  appCall(
    s: Shell,
    what: AppWhat,
    via: Via = 'schedule',
    reason: string | null = null,
  ): string | null {
    const id =
      what === 'whenAcked'
        ? 'W' + ++this.pN
        : what === 'clear'
          ? 'C' + ++this.pN
          : null;
    const records = what === 'write' ? [this.rec()] : [];
    this.log.push({ k: 'call', shell: s.id, what, via, id, records, reason });
    switch (what) {
      case 'write':
        s.write(records);
        break;
      case 'close':
        s.close();
        break;
      case 'clear':
        s.clearOutbox(id as string);
        break;
      case 'whenAcked':
        s.whenAcked(id as string);
        break;
      case 'eject':
        s.sessionEject(reason ?? 'kicked');
        break;
      case 'outdated':
        s.sessionOutdated();
        break;
      case 'drop':
        s.drop();
        break;
      case 'connect':
        s.reconnect();
        break;
    }
    return id;
  }
  callback(s: Shell, kind: CbKind, args: readonly unknown[]) {
    const n = ++this.cbN;
    this.log.push({ k: 'cb', shell: s.id, kind, args, n });
    const h = s.health();
    this.log.push({
      k: 'seen',
      shell: s.id,
      n,
      status: s.status,
      reason: s.reason,
      storing: h.storing,
      storage: h.storage,
      unreadable: h.outboxUnreadable,
      acked: s.ackedNow(),
    });
    const skip = this.steer?.(kind, args, s) ?? false;
    if (skip) this.steered++;
    const act = skip ? 'return' : this.adv(n - this.steered, kind, s, args);
    this.log.push({ k: 'act', shell: s.id, n, act });
    if (act === 'throw') {
      const what = this.thrownAs(n);
      const v =
        what === 'error'
          ? new AppThrow(n)
          : what === 'string'
            ? 'application callback ' + n
            : what === 'object'
              ? { callback: n }
              : undefined;
      this.log.push({ k: 'thrown', n, what });
      this.throwing = { n, v, what };
      throw v;
    }
    if (act === 'close' || act === 'clear' || act === 'write')
      for (const t of this.aim(n - this.steered, s, kind, args))
        this.appCall(t, act, n);
    else if (act === 'shell') this.mkShell(s.tab, s.mode, n, s.outbox);
  }
  settleP(s: Shell, id: string, ok: boolean, reason: string | null) {
    this.log.push({
      k: 'psettle',
      shell: s.id,
      id,
      ok,
      reason: ok ? null : reason,
    });
  }
  issueDel(s: Shell): DelCall {
    const d = new DelCall(this.dels.length + 1, s);
    this.dels.push(d);
    this.log.push({
      k: 'del',
      shell: s.id,
      call: d.id,
      phase: 'issue',
      ok: true,
    });
    return d;
  }
  answerDel(d: DelCall, ok: boolean) {
    if (d.answered) return;
    d.answered = true;
    this.log.push({
      k: 'del',
      shell: d.shell.id,
      call: d.id,
      phase: 'answer',
      ok,
    });
    if (!ok && this.cfg.mutant === 'delFailEnds')
      return d.shell.end('boot', STORAGE);
    d.shell.onDel();
  }
  /** The orderly store: before a shell's read, every issued call of an ended or dead shell lands. */
  landEnded(except: string) {
    for (const c of this.durable.calls) {
      if (c.kind === 'get' || c.landed || c.dropped || c.inst === except)
        continue;
      const s = this.owner.get('0:' + c.inst);
      if (s && (s.dead || s.ended)) this.durable.land(c);
    }
  }
  ownerOf(widx: number, inst: string): Shell | undefined {
    return this.owner.get(widx + ':' + inst);
  }
}

// ---------------------------------------------------------------------------------------------
// The driver: random schedules. Every choice is a step of its own; the application's choices at
// callbacks come from a stream of their own, keyed by the callback's number, so a run can be repeated
// with one kind of choice replaced.

export const rngOf = (seed: number) => {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 2 ** 32;
  };
};
export const hash01 = (a: number, b: number) => {
  let h =
    (Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^
      Math.imul(b + 0x632be5ab, 0xc2b2ae35)) >>>
    0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d) >>> 0;
  h ^= h >>> 12;
  return (h >>> 0) / 2 ** 32;
};

export type RunOpts = {
  readonly steps?: number;
  readonly tabs?: number;
  readonly modes?: readonly Mode[];
  /** UNKNOWN answers. */
  readonly unknown?: number;
  /** A claim the store never answers (it may still land). */
  readonly silent?: number;
  /** A del the store never answers. */
  readonly delSilent?: number;
  readonly readFail?: number;
  readonly kill?: number;
  /** How often the application does something at a callback other than return. */
  readonly adv?: number;
  readonly acts?: readonly Act[];
  readonly maxShells?: number;
  /** Replace these choices of the application by 'return' (the twin run of law 3). */
  readonly tame?: readonly Act[];
  readonly tameKinds?: readonly CbKind[];
  /** Kill the tab of the newest shell still running at this step of the main phase. */
  readonly killAt?: number;
  /** The application returns, drawing no choice, at every 'waiting' status, or at every health callback while clearing. */
  readonly steer?: 'waiting' | 'healthWhileClearing';
  /** The application returns, drawing no choice, at the health callback of a first record's settlement (to replay a schedule found before it was told). */
  readonly skipBorn?: boolean;
  /** The weight of a clear on a running shell with a call in the store's hands, beside the plain clear. */
  readonly clearOut?: number;
  /** The weights of landing and of answering a stored-journal call (2.5 each by default). */
  readonly land?: number;
  readonly answer?: number;
  /** The weight of a read of the stored journal (3 by default). */
  readonly read?: number;
  /** The weight of a close on an ended shell whose clear after the ending is pending. */
  readonly closePending?: number;
  /** A factor on the weights of every stored-journal call of an ended shell: below 1, its calls stay out longer. */
  readonly late?: number;
  /** The application throws values of every kind (an error, a string, undefined, an object), not only errors. */
  readonly anyThrown?: boolean;
  /** How often the reporter itself throws when it reports a callback's throw. */
  readonly reporterFails?: number;
  /** The weight of another clear on an ended shell whose last clear after its ending has settled. */
  readonly clearAgain?: number;
  /** The driver makes one shell per tab (the application's own 'shell' act aside). */
  readonly oneShellPerTab?: boolean;
  /** The weights of a close on a running shell (0.6), of an eject (0.4), and of a close on an ended shell (0.2). */
  readonly closeW?: number;
  /** The weight of a further close on a shell that waits for the lock, and of a new shell made in a tab beside a live one (none by default). */
  readonly waitingCloseW?: number;
  readonly besideW?: number;
  /** The weight of a close on a shell whose tab's broker has a probe out for it (none by default). */
  readonly askerCloseW?: number;
  /** The weight of each hearing of the page (3), and of the manager's step and its freeing (4 each). */
  readonly hearW?: number;
  readonly lockW?: number;
  readonly ejectW?: number;
  readonly endedCloseW?: number;
  /** The weight of an eject of a running shell with a call in the store's hands, and of a clearing one. */
  readonly ejectOut?: number;
  readonly clearingEject?: number;
  /** The weight of a clear on an ended shell whose own journal still has a call in the store's hands. */
  readonly clearBesideOut?: number;
  /** A factor on the weights of an ended shell's calls of its own journal (its fresh instances aside); `late` when not given. */
  readonly lateOwn?: number;
  /** How often the application clears at a transport factory callback (drawn from its own stream). */
  readonly transportClear?: number;
  /** How often a callback's close, clear or write goes to another shell of its tab, or to every shell of it (drawn from its own streams). */
  readonly other?: number;
  /** How often the application closes the shell that holds its tab's lock at a 'waiting' status of another (none by default). */
  readonly holderCloseW?: number;
  /** The share of the shells the driver makes that have no outbox, drawn from a stream of its own (none by default). */
  readonly noOutbox?: number;
};

export function appChoice(seed: number, o: RunOpts) {
  const acts = o.acts ?? ['throw', 'close', 'clear', 'write', 'shell'];
  return (n: number, kind: CbKind): Act => {
    if (
      kind === 'transport' &&
      hash01(seed ^ 0x3c6ef372, n) < (o.transportClear ?? 0)
    )
      return 'clear';
    if (hash01(seed, n * 2) >= (o.adv ?? 0)) return 'return';
    const a = acts[Math.floor(hash01(seed, n * 2 + 1) * acts.length)];
    if (o.tame?.includes(a) && (!o.tameKinds || o.tameKinds.includes(kind)))
      return 'return';
    return a;
  };
}

type Opt = readonly [number, string, () => void];

export function runShells(cfg: SCfg, seed: number, o: RunOpts = {}): SWorld {
  const w = new SWorld(cfg);
  const r = rngOf(seed);
  const choose = appChoice(seed, o);
  const maxShells = o.maxShells ?? 8;
  w.cap = maxShells;
  const holderOf = (s: Shell) => {
    const h = w.brokers.get(s.tab)?.holder?.s;
    return h && h !== s && !h.dead ? h : null;
  };
  const atWaiting = (
    n: number,
    kind: CbKind,
    s: Shell,
    args?: readonly unknown[],
  ) =>
    kind === 'status' &&
    args?.[1] === 'waiting' &&
    hash01(seed ^ 0x2f1b7c4d, n) < (o.holderCloseW ?? 0) &&
    holderOf(s) !== null;
  w.adv = (n, kind, s, args) => {
    if (atWaiting(n, kind, s, args)) return 'close';
    const a = choose(n, kind);
    return a === 'shell' && w.shells.length >= maxShells ? 'return' : a;
  };
  const other = o.other ?? 0;
  w.aim = (n, s, kind, args) => {
    if (atWaiting(n, kind, s, args)) return [holderOf(s) as Shell];
    if (hash01(seed ^ 0x51ed270b, n) >= other) return [s];
    const tab = w.shells.filter((x) => x.tab === s.tab && !x.dead);
    const rest = tab.filter((x) => x !== s);
    if (!rest.length) return [s];
    const i = Math.floor(hash01(seed ^ 0x7f4a7c15, n) * (rest.length + 1));
    return i < rest.length ? [rest[i]] : tab;
  };
  if (o.steer === 'waiting')
    w.steer = (kind, args) => kind === 'status' && args[1] === 'waiting';
  else if (o.steer === 'healthWhileClearing')
    w.steer = (kind, _args, s) => kind === 'health' && s.clearing && !s.ended;
  if (o.skipBorn) {
    const inner = w.steer;
    w.steer = (kind, args, s) =>
      (kind === 'health' && s.atBorn) || (inner?.(kind, args, s) ?? false);
  }
  if (o.anyThrown)
    w.thrownAs = (n) =>
      THROWN[Math.floor(hash01(seed ^ 0x2545f491, n) * THROWN.length)];
  const rf = o.reporterFails ?? 0;
  if (rf > 0) w.reporterFails = (n) => hash01(seed ^ 0x68e31da4, n) < rf;
  const modes = o.modes ?? ['queue'];
  const noOutbox = o.noOutbox ?? 0;
  const boxed = () =>
    !(noOutbox > 0 && hash01(seed ^ 0x1b873593, w.shells.length) < noOutbox);
  for (let t = 0; t < (o.tabs ?? 2); t++) w.tab();
  const fated = new Set<number>();
  const fate = (c: Call) => {
    if (fated.has(c.id)) return;
    fated.add(c.id);
    if (c.kind !== 'get' && r() < (o.silent ?? 0)) c.silent = true;
  };
  const delFated = new Set<number>();
  const opts = (main: boolean): Opt[] => {
    const out: Opt[] = [];
    const add = (wt: number, what: string, fn: () => void) =>
      out.push([wt, what, fn]);
    if (main)
      for (const t of w.tabs) {
        if (w.deadTabs.has(t)) continue;
        const mine = w.shells.filter((s) => s.tab === t && !s.dead);
        if (
          mine.every((s) => s.ended) &&
          w.shells.length < maxShells &&
          !(o.oneShellPerTab && mine.length > 0)
        ) {
          const mode = modes[Math.floor(r() * modes.length)];
          const box = boxed();
          add(
            mine.length ? 2 : 6,
            `mk ${t} ${box ? mode : 'noOutbox'}`,
            () => void w.mkShell(t, mode, 'schedule', box),
          );
        } else if ((o.besideW ?? 0) > 0 && w.shells.length < maxShells) {
          const mode = modes[Math.floor(r() * modes.length)];
          const box = boxed();
          add(
            o.besideW ?? 0,
            `mk ${t} ${box ? mode : 'noOutbox'}`,
            () => void w.mkShell(t, mode, 'schedule', box),
          );
        }
        if (mine.length && r() < (o.kill ?? 0.02))
          add(1, `kill ${t}`, () => w.kill(t));
      }
    for (const s of w.shells) {
      if (s.dead) continue;
      if (main) {
        if (!s.ended) {
          add(4, `write ${s.id}`, () => void w.appCall(s, 'write'));
          add(
            o.closeW ?? 0.6,
            `close ${s.id}`,
            () => void w.appCall(s, 'close'),
          );
          add(0.4, `clear ${s.id}`, () => void w.appCall(s, 'clear'));
          if (
            (o.askerCloseW ?? 0) > 0 &&
            w.brokers.get(s.tab)?.probeFor?.s === s
          )
            add(
              o.askerCloseW ?? 0,
              `close ${s.id}`,
              () => void w.appCall(s, 'close'),
            );
          if ((o.waitingCloseW ?? 0) > 0 && s.status === 'waiting')
            add(
              o.waitingCloseW ?? 0,
              `close ${s.id}`,
              () => void w.appCall(s, 'close'),
            );
          if ((o.clearOut ?? 0) > 0 && s.started && !s.clearing && s.callsOut())
            add(
              o.clearOut ?? 0,
              `clear ${s.id}`,
              () => void w.appCall(s, 'clear'),
            );
          add(0.8, `whenAcked ${s.id}`, () => void w.appCall(s, 'whenAcked'));
          if (s.started) {
            add(
              o.ejectW ?? 0.4,
              `eject ${s.id}`,
              () => void w.appCall(s, 'eject', 'schedule', 'kicked'),
            );
            if ((o.clearingEject ?? 0) > 0 && s.clearing)
              add(
                o.clearingEject ?? 0,
                `eject ${s.id}`,
                () => void w.appCall(s, 'eject', 'schedule', 'kicked'),
              );
            if ((o.ejectOut ?? 0) > 0 && s.callsOut())
              add(
                o.ejectOut ?? 0,
                `eject ${s.id}`,
                () => void w.appCall(s, 'eject', 'schedule', 'kicked'),
              );
            add(0.25, `outdated ${s.id}`, () => void w.appCall(s, 'outdated'));
            add(0.5, `drop ${s.id}`, () => void w.appCall(s, 'drop'));
            if (!s.connected)
              add(1, `connect ${s.id}`, () => void w.appCall(s, 'connect'));
          }
        } else {
          add(0.6, `clear ${s.id}`, () => void w.appCall(s, 'clear'));
          add(0.3, `whenAcked ${s.id}`, () => void w.appCall(s, 'whenAcked'));
          add(0.3, `write ${s.id}`, () => void w.appCall(s, 'write'));
          add(
            o.endedCloseW ?? 0.2,
            `close ${s.id}`,
            () => void w.appCall(s, 'close'),
          );
          if ((o.closePending ?? 0) > 0 && s.clearPending())
            add(
              o.closePending ?? 0,
              `close ${s.id}`,
              () => void w.appCall(s, 'close'),
            );
          if ((o.clearBesideOut ?? 0) > 0 && s.callsOut() && !s.clearPending())
            add(
              o.clearBesideOut ?? 0,
              `clear ${s.id}`,
              () => void w.appCall(s, 'clear'),
            );
          if ((o.clearAgain ?? 0) > 0 && s.clearedAfter())
            add(
              o.clearAgain ?? 0,
              `clear ${s.id}`,
              () => void w.appCall(s, 'clear'),
            );
        }
      }
      if (s.startPending) add(3, `start ${s.id}`, () => s.startStep());
    }
    if (w.locks?.due()) add(o.lockW ?? 4, 'lock', () => w.locks?.step());
    if (w.locks?.freeDue()) add(o.lockW ?? 4, 'free', () => w.locks?.free());
    for (const h of w.locks?.hearings ?? [])
      add(o.hearW ?? 3, `hear ${h.what} ${h.r.req}`, () => w.locks?.hear(h));
    for (const d of w.dels) {
      if (d.answered || d.shell.dead) continue;
      if (!delFated.has(d.id)) {
        delFated.add(d.id);
        if (r() < (o.delSilent ?? 0)) d.silent = true;
      }
      if (d.silent) continue;
      add(3, `del ${d.id}`, () => w.answerDel(d, true));
      add(0.3, `del fail ${d.id}`, () => w.answerDel(d, false));
    }
    const D = w.durable;
    for (const c of D.calls) {
      fate(c);
      const by = w.ownerOf(0, c.inst);
      const own = by?.j?.id === c.inst;
      const f =
        main && by?.ended
          ? own
            ? (o.lateOwn ?? o.late ?? 1)
            : (o.late ?? 1)
          : 1;
      if (c.kind === 'get') {
        if (c.answered) continue;
        add(f * (main ? (o.read ?? 3) : 3), `read ${c.id}`, () => {
          if (cfg.orderly) w.landEnded(c.inst);
          D.read(c);
        });
        if (main && (o.readFail ?? 0) > 0)
          add(3 * (o.readFail ?? 0), `read fail ${c.id}`, () =>
            D.failRead(c, 'io-read' + c.id),
          );
        continue;
      }
      const wl = f * (main ? (o.land ?? 2.5) : 2.5);
      const wa = f * (main ? (o.answer ?? 2.5) : 2.5);
      if (!c.landed && !c.dropped) add(wl, `land ${c.id}`, () => D.land(c));
      if (!c.answered && !c.silent) {
        if (c.landed)
          add(wa, `answer ${c.id}`, () => D.answer(c, c.landed as Answer));
        if (main && (o.unknown ?? 0) > 0)
          add(4 * (o.unknown ?? 0), `unknown ${c.id}`, () =>
            D.answer(c, 'unknown'),
          );
        if (!c.landed && !main)
          add(0.5, `unknown ${c.id}`, () => D.answer(c, 'unknown'));
      }
    }
    for (const j of D.journals)
      if (j.tickPending && !j.crashed) add(3, `tick ${j.id}`, () => D.tick(j));
    return out;
  };
  const pick = (os: Opt[]) => {
    const total = os.reduce((a, x) => a + x[0], 0);
    let x = r() * total;
    for (const op of os) {
      x -= op[0];
      if (x <= 0) return op;
    }
    return os[os.length - 1];
  };
  const steps = o.steps ?? 80;
  for (let i = 0; i < steps; i++) {
    if (o.killAt === i) {
      const victim = [...w.shells].reverse().find((s) => !s.dead && !s.ended);
      if (victim) {
        w.step(`kill ${victim.tab}`, () => w.kill(victim.tab));
        continue;
      }
    }
    const os = opts(true);
    if (!os.length) break;
    const [, what, fn] = pick(os);
    w.step(what, fn);
  }
  for (let i = 0; i < 3000; i++) {
    const os = opts(false);
    if (!os.length) break;
    const [, what, fn] = pick(os);
    w.step(what, fn);
  }
  finalLoad(w);
  return w;
}

/** A fresh instance, no shell's, loads the stored journal at the end of a run. */
export function finalLoad(w: SWorld): Loaded | null {
  const D = w.durable;
  let out: Loaded | null = null;
  w.step('final load', () => {
    const j = D.open(true);
    const hid = j.load();
    D.split = false;
    for (let i = 0; i < 4; i++) {
      const c = D.calls.find((x) => x.inst === j.id && !x.answered);
      if (c) D.read(c);
    }
    D.split = true;
    const s = D.settled.get(hid);
    out = s?.ok ? (s.value as Loaded) : null;
  });
  return out;
}
