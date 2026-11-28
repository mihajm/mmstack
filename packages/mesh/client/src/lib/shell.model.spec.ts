/**
 * MODEL: the shell of a sync client over its journal; the laws, the kills table, the pinned schedules and
 * the reach test. A design record: it tests no library code. The model is `testing/shell-model.ts`, whose
 * header states the design, the clearing state, what an ending still allows, the readings (1 to 6,
 * then the model's own), the abstractions, the non-coverage and the assumptions.
 *
 * Every law reads what was DELIVERED, in the one event log of the run: every lock request, grant, refusal,
 * cancellation and release with its step; every store call of every journal instance with when it landed
 * and how it was answered; the old slot's delete; every callback the application received, in order, with
 * its arguments, and what the application did there; every throw reported; how every promise a shell
 * returned settled, with its reason, in the order of settlement; what each shell showed at the end of
 * every step (status, reason, `storing`, the storage health, `acked()`); and what a FRESH instance loads at
 * the end of the run. It also reads the schedule (the step's choice and every application call). It never
 * reads a shell's or a journal's fields. The oracle below shares no code with the shell model: it derives
 * each shell's ending (the event that ended it, its kind and its reason) from the schedule and the store's
 * answers, its lock from the lock manager's events, and what it owes from the writes and the settlements.
 *
 * THE LAWS:
 *  The lock is read at two levels. Between a shell and its tab's broker: an ask ('lreq'), a waiter
 *  joining ('lreq' not ifAvailable), the lock given ('lgrant', naming the manager's request heard
 *  granted), "not available" ('lnot': the manager's refusal, or the broker's own answer with its reason),
 *  a letting go ('lrel'), a user that stops waiting ('lcancel'). Between the broker and the manager: its
 *  request ('mreq', with the ask it serves), the manager's judgments ('mgrant', 'mnot', 'mqueue': a
 *  queued request joins the queue; 'mfree'), the page's hearing of each ('mhear'; a refused request's
 *  own settling too), the broker's letting go ('mrel'), a grant given back ('bback'), and
 *  'mcancel' at a death. "Released" below means let go by the shell; the lock is free only from the
 *  manager's freeing.
 *  1. oneStep: an ending and the letting go of the lock (or, for a waiter, its leaving) are one
 *     step: between the event that ended the shell and the release lies nothing but its own journal's
 *     close, the one call that close hands over, and settlements; the journal is closed before the lock is
 *     released, and at an ending whose journal hands over while the shell holds its lock the call is
 *     issued before the letting go, in the ending's step, or, when its load was in
 *     flight at the ending, not before that load is answered and in the step it is; a shell that has ended
 *     never holds or asks for the lock again, but for a clear's ask (in the clear's step); a grant that
 *     comes after the ending is given back by the broker (reading 2). A clear while running ends
 *     the shell at its ANSWER: the event that ends it is the clear's settlement (STORED) or the store's
 *     answer (REFUSED, unknown), or the close, eject or outdated ending that came first.
 *  2. afterEnd: after an ending the shell makes no claim in a LATER step than the end of that journal's
 *     use (the ending, or for a clear's fresh instance its attempt's end), and inside that step none but
 *     the call the journal's close hands over (the claim that is the next event of that instance after its
 *     close, in the close's step: so at most one per journal the shell closes; that it is the one call the
 *     journal's own rule allows, law 15 of the composed journal law reads); it issues no read but the two
 *     of a load in flight at the ending, and a clear's fresh instance only within its attempt's life (law
 *     instances),
 *     opens no journal but a clear's fresh instance (read from the log: a stored
 *     journal opened in the step of the clear's call with no lock manager, or of its lock's grant; the
 *     event carries no label of the shell's), deletes nothing, shows the ending's status, reason and storage
 *     health at every later step, and calls no callback but, in this order and in the ending's step: the
 *     listeners still owed a status change that was being delivered when the shell ended, then every status
 *     listener in the order they were added with the ending's status and reason, then the eject callback
 *     for 'ejected' and for 'cleared'.
 *  3. throws: a throwing callback changes nothing: a run whose application throws at status, eject and
 *     health callbacks delivers, event for event, what its twin delivers where the same callbacks return,
 *     but for the reports; every throw is reported exactly once (one attempt, also when the reporter
 *     itself throws) and none escapes, whatever was thrown (an error, a string, `undefined`, an object).
 *     (A throwing transport factory or `send` is a lost connection by design, reading 6: law status.)
 *  4. clear: every `clearOutbox()` settles as the design says, from the schedule and the store's answers:
 *     queued before the start, then the session's clear, begun in the start's step, or rejected with the
 *     boot's reason; while running (a second one joins the first), it begins the clearing in its step and
 *     settles at the shell's ending, resolved exactly when that ending is 'cleared', else rejected with the
 *     ending's reason ('moved', 'storage', 'closed', the eject's reason, 'schema'); on a shell with no
 *     outbox after its ending, at once: 'closed' after a `close()` or a boot failure, else resolved, and
 *     from then on `acked()` is false and a waiter rejects 'cleared' (law owed); after any `close()`,
 *     after the ending of a shell that opened no journal or ran over a memory journal, 'closed'; after
 *     another ending through the lock manager's `ifAvailable`: 'busy', or a fresh load whose tip decides
 *     'moved' (the tip rule of the model's header, the shell's knowledge cut at its journal's close) or the
 *     clear batch, whose answer settles it: the first store call after the fresh load must be a claim of
 *     the log whose value is the clear batch alone, by the fresh instance, at the fresh tip's rank plus
 *     one; a second one while it is pending joins it; a `close()` before
 *     its answer rejects it 'closed' in the close's step. A clear left pending at the end of a run is behind
 *     the one call it depends on, named, and never answered (the run lists which): before the start, its
 *     boot's lock request, delete or read; while clearing, a claim of the instance it runs over; after an
 *     ending, its own lock request, its fresh instance's read, or its clear batch. Another unanswered call
 *     of the same shell excuses nothing. From a clear's call to
 *     the shell's ending the shell holds the lock, issues no call but its clear batch (the call already in
 *     the store's hands aside), which is a claim of the log whose value is the clear batch alone at the next
 *     rank (one above the instance's last append, or above its load's tip), shows the status it had, and is
 *     told nothing but health (and the rest of a status change in progress at the call); an ending
 *     'cleared' has a clear batch of its own instance answered STORED before it. After a clear of the
 *     stored journal that resolved, every load begun afterwards holds nothing recorded before it (before
 *     the shell's clear batch that settled it landed; with none landed, before it resolved). And no clear
 *     wipes a batch another shell stored after this shell ended (read from the fresh load at the end of the
 *     run).
 *  5. moved: with a lock manager, and a store that lands every call of an ended or dead shell before any
 *     other shell's read, no shell ends 'moved'. It rests on calls landing in the order they were issued,
 *     reads included; the 'orderly' setting is the driver's help that makes that so (an ended shell's
 *     calls land before the next reads), not a store that orders by itself. (Elsewhere shells end 'moved'; the reach test counts them.)
 *     A tab waiting behind a clearing shell is granted after the clear's answer and loads the cleared
 *     journal (pinned). A call a close hands over is issued before the lock is let go, so this store lands
 *     it before the next holder's load. Its limit, pinned and not a violation: a store that lands the
 *     handed-over call AFTER the next holder's load refuses that holder's first claim and it ends 'moved';
 *     this is true of any save that is out at a close, and every sweep but 'orderly' allows it.
 *  6. queue: at the manager: at a freeing, the queue's head is granted in that step; after a death, at
 *     the manager's first step; nothing is granted while the lock is held, let go or not; at the hearing
 *     of a queued request's grant, its tab gives it to a waiter, who boots in that step, or gives it back;
 *     at rest nothing is queued behind a free lock and nothing let go is left unfreed. So law 5 holds as
 *     it reads: between a letting go and its freeing nobody is granted.
 *  7. storing: at the end of every step `storing` is the number of groups the shell handed to its journals
 *     that are neither stored nor rejected, counted from the journal's record and settlement events. A
 *     group a close hands over is rejected 'closed' inside the close, so it counts no more from the
 *     ending's step on, while its call is out; and nothing is told of it (law afterEnd).
 *  8. journal: COMPOSED: the journal's own laws, by its own oracle re-declared below word for word, over
 *     the shared store with every instance of every shell of the run, and over every memory store. Among
 *     them: no store call follows a load without a call of its user (the journal's law 'quiet': a
 *     compaction a load notes goes out with the first call after it), the size bound of what each instance
 *     stores, and the instance's name as the journal tells it (`instance()`) on every batch it writes.
 *  9. held: a shell holds its lock from the grant to its ending, except that a fallback to a memory journal
 *     releases it in the fallback's step; a lock granted for a clear after an ending is released at the
 *     clear's answer (its failed load, a load that found the journal moved, its batch's answer) or in the
 *     step of a `close()`; at the end of a run no ended shell holds the lock, but for a clear after its
 *     ending whose store never answered, and nobody is queued behind a free lock.
 *  10. health: `outboxUnreadable` shows from a fallback to a memory journal on and never before, and is told
 *     to the health listener before the shell goes live; from the first health notification of the shell
 *     to its ending (while clearing too, and the first record's settlement included), every change of what health holds (`storing`, `outboxUnreadable`; the
 *     storage reason changes only at an ending, which the status tells) is told to the health listener in
 *     its step, with the value the log then gives; and every health VALUE the application receives (the listener's arguments) or reads
 *     inside any callback (`storing`, `outboxUnreadable`, the storage reason) is the one the log gives at
 *     that point of the step, inside and outside clearing.
 *  11. send: a send carries exactly the records of one group of the application's that was answered STORED
 *     in its step, after that answer, while connected (from a transport factory that returned to a drop or
 *     a throwing factory or `send`); and every such group stored while connected is sent in its step unless
 *     the shell ends, clears or loses its connection first. A connection is held only after a factory call
 *     from which no throw, no clear and no ending came (read up to its 'tret'); a drop marks it gone, while
 *     clearing too; and no eject is delivered on a connection that is gone.
 *  12. status: every status word before the ending has its cause in its step ('waiting': the boot's probe
 *     refused; 'connecting': the queued request granted; 'live': the transport factory returned;
 *     'reconnecting': it threw, a send threw, or a drop), every cause tells its word in its step unless the
 *     shell ends or clears first (a drop while connected, a throwing `send` and a throwing factory each
 *     MUST tell 'reconnecting'), every listener hears every change that started, exactly once and in the
 *     order the listeners were added (a shell's status deliveries are whole runs, listener 0 to the last,
 *     of one change each, each run in one step), and the status and
 *     reason the application reads inside any callback are the change being delivered, the one last told,
 *     the status held while clearing, or the ending's own.
 *  13. instances: EVERY journal instance a shell opened makes no store call after the event that ended its
 *     use, but the call its close hands over in that event's step: the one it ran over, after the shell's ending (the two reads of a load in flight aside); the
 *     stored one it could not read, after the fallback; each fresh one of a clear after an ending, after
 *     that attempt's end (its failed load, a load that found the journal moved, the answer of its clear
 *     batch, a close, the tab's death, the attempt's settlement); a fresh one whose use a close or a load
 *     that found the journal moved ended is closed in that step (a journal nobody calls makes no store
 *     call, so the close is what shows it was let go). And every open is counted: before its
 *     ending a shell opens one instance for its run (a stored one, or a memory one), and a memory one beside
 *     a stored one only in the step of that one's fallback; after its ending, exactly the one fresh
 *     instance of each clear attempt that reaches its load (opened in the step of its lock's grant, or of
 *     the clear's call with no lock manager); any other open is red. Read from the log: the instances from
 *     their open events, the attempts and each end from the oracle's own derivation (its tip rule
 *     included).
 *  14. one: per tab, at most one request is at the manager at any step (from 'mreq' until its settling
 *     is HEARD: its refusal's hearing, or the hearing of the settle after its freeing; or a death); none
 *     is cancelled but by the tab's death. A request that was granted is over when its settlement is
 *     heard; a probe that was refused, when its refusal is heard (it holds nothing and is in no queue,
 *     and its own later settling changes nothing).
 *  15. probeFirst: every queued request of a tab is that tab's next request after a probe it heard
 *     refused, sent in that hearing's step, with nothing of the broker's between but the refusal told to
 *     the probe's asker, and sent for a live waiter of the tab.
 *  16. local: the broker's own "not available" is told with a reason, and only under its own clause:
 *     'held' while a LIVE user of that tab holds the lock (liveness read from the log); 'queued' while
 *     the tab's queued request is out and not yet heard granted (the accepted limit, pinned, which allows
 *     nothing wider).
 *  17. notByItself: every refusal the manager judges is judged while the lock is held (or let go and not
 *     freed) by another tab, or a request of another tab is queued; and in a run with one tab, every
 *     clear 'busy' and every ephemeral shell over memory (a fallback aside) comes with the broker's
 *     answer 'held' in that step, and every "not available" told is the broker's 'held'. No other excuse.
 *  18. fresh: a refusal is told only to the ask its probe was sent for, once, after that probe was
 *     judged REFUSED and heard; and a user is given the lock only by a request heard granted in that
 *     step, for it alone (no hand-over), and sent for it: a probe, for its asker's own ask; a queued
 *     request, for a live waiter of that tab.
 *  19. noDouble: at most one user of any tab holds the lock at any step; each holding matches the
 *     manager's own record: a grant judged for that tab's request, which its broker has not let go.
 *  20. served, able to fail: an ask is discharged only by an answer told to its user (the lock given,
 *     "not available"), its user's ending, or its tab's death, never by a request sent; a waiter's wait
 *     is followed too. An ask decided in a later step than its own waits only at steps where its broker
 *     is probing or returning, a waiter only where it is not none (the broker's state read from its own
 *     events: held from the lock given, not from the grant's hearing), and a wait ends at a hearing or at
 *     its user's own ending. At rest, read from the log (every request judged, every judgment and every
 *     settling heard, every letting go freed), no ask is undecided, no broker is probing or returning,
 *     and a waiter waits only while a live user of its tab, or another tab, holds the lock. A wait that
 *     never ends is red (the kills table holds such pins).
 *  21. order: the manager judges every request in the order it was made (a queued one joins the queue
 *     at its judgment), and grants a probe exactly when no lock is held and nothing is queued.
 *  22. heard: every hearing has its consequence in its step: a grant heard is given to a user or given
 *     back (and a grant given back is let go at the manager in that step); a refusal heard is told to
 *     its asker while that ask is live.
 *  23. asked: a tab's users are taken up in the order they asked: asks are decided in the order they
 *     were made; a request is sent for a user, and a waiter is given the lock, only while no user of the
 *     tab that asked earlier is pending; a queued request's grant goes to a live waiter.
 *  24. memory: the memory stores answer what was asked of them in the order it was asked, across every
 *     memory store of the run: a call is asked at its issue and served at its answer; an instance's next
 *     turn is asked at the first write, compaction or clear it took (and did not reject at once) with no
 *     call of its own out and no turn due, and served at its tick (the oracle derives the turn itself);
 *     nothing is served while another instance's call or turn, asked earlier, is open.
 *  25. noOutbox: a shell with no outbox (its 'mk' event says so) never asks its tab's broker, sends no
 *     request to the manager, deletes nothing, opens no stored journal, and no instance of its issues,
 *     lands or settles anything in the store. The other laws read it as any shell; the two that speak of
 *     what a resolved clear did to the stored journal (law clear's later loads, law notByItself's
 *     ephemeral clause) leave it out.
 *  owed (what the ending owes callers): `acked()` at every step and every `whenAcked()` settle by reading
 *     1: a waiter resolves in the step of the first event after which the journal is loaded and no write
 *     is outstanding; or rejects 'cleared' at a clear's call (at once, when asked while clearing, and after
 *     a clear that resolved after the ending); or settles at the ending by its kind, exactly once, after the
 *     lock's release and before the application is told; a waiter asked after an ending settles at once;
 *     an ending before any load was issued answers from the writes held; when the load was in flight at the
 *     ending, waiters (also those asked after it) settle at the answer of the load's last read, from what
 *     was read (nothing held: resolved; a held write or an unreadable journal: 'closed'), and stay pending
 *     while a read is unanswered; `acked()` is false until then. A waiter left pending at the end of a run
 *     is behind the one call it depends on, never answered: the load's read in flight at the ending, or,
 *     on a running shell, its boot's lock request, delete or read, or a claim of the instance it runs over.
 *     `acked()` read inside any callback is checked like `acked()` at the end of a step.
 *
 * THE SWEEPS (each run 70 to 110 steps, then the store runs to quiescence and a fresh instance loads; the
 * journal's compaction trigger at 1 in a third of the runs, at 2 in a third; the application acting at a
 * quarter of the callbacks; a clear on a running shell with a call out and a close on an ended shell with
 * a clear pending weighted up; three tenths of the application's closes, clears and writes at callbacks
 * going to another shell of the callback's tab, or to every one): 'base', 180 runs (four tabs, waiting and ephemeral shells, the lock
 * manager, UNKNOWN answers, claims and deletes the store never answers, failed reads, killed tabs, an ended
 * shell's calls slower, the manager's steps and the page's hearings weighted up); 'nolock', 80 (no lock
 * manager); 'off', 60 (a lock manager, every shell without it); 'orderly', 100 (law 5's store, landing
 * slower, the manager's steps and hearings weighted up); 'throws', 100 (the application acting at half the
 * callbacks, throwing most, no tab killed, each run beside its twin); 'crash', 600 (60 steps, the newest
 * running shell's tab killed at one step of the main phase, every step from 0 to 59, ten runs each);
 * 'long', 40 (220 steps, a cap of 24 shells instead of 8, slow landing, answers and reads, more calls never
 * answered); 'again', 120 (clears after endings: one shell per tab, one or two tabs, few closes and many
 * ejects, a clear asked again once the last one settled, no close of a pending clear, more UNKNOWN answers
 * and calls never answered); 'single', 80 (ONE tab, every mode, up to 12 shells, the application acting
 * at four tenths of the callbacks, making shells and ending them inside callbacks and in an ending's
 * turn, clearing at a transport callback now and then, ejects of a clearing shell weighted up: law 17's
 * second clause reads it); 'beside', 100 (one tab, one shell, clears after an eject with the shell's own
 * call still in the store's hands, that shell's own calls slowed and its fresh instance's not); 'line',
 * 200 (the broker's line: one or two tabs, mostly 'queue' shells, up to 14, new shells made beside a live
 * one of their tab, the application acting at six tenths of the callbacks and making shells there, a
 * close of a shell whose probe is out weighted up, the tab's holder closed at three tenths of the
 * 'waiting' statuses of another shell, hearings quicker: waiters, their order and their probes); 'nobox',
 * 120 (one or two tabs, seven tenths of the shells with no outbox and several per tab, the rest waiting
 * or ephemeral, up to 12, the application acting at four tenths of the callbacks, making, clearing and
 * ending shells there, ejects weighted up, a clear asked again after one settled). A share of the shells
 * of 'again' (three tenths) and 'single' (a quarter) have no outbox, drawn from a stream of their own.
 * Every sweep throws values of every kind and has the reporter fail at three tenths of its
 * reports. Every sweep draws the page's hearings in any order. The reach test counts, per shape, the
 * runs of all twelve that hold it, and asserts each above
 * a stated minimum: half the count seen when it was written. Shapes the sweeps reach rarely are pinned as
 * well: a compaction a load noted going out with the first write, one a stored append started answered
 * UNKNOWN, a load that claims nothing before a close, a tab killed holding the lock with a call out or while clearing, a
 * clear after an ending whose store never answers then a close, the audit's two seeds with the adversary
 * steered (a clear after an ending meeting the shell's own late batch). What the endings hand over is
 * counted from the log: a hand-over at a close, an eject and an outdated ending, a clearing shell's clear
 * batch, a clear after an ending's fresh instance, one beside its own snapshot claim, each landed STORED
 * and REFUSED, a later load holding a handed-over write, a next shell that loaded before the handed-over
 * call landed and then ended 'moved', an ending with an append out and a group queued behind it (nothing
 * handed over), and an ending with its load in flight; and two memory stores with calls out at once (law
 * memory's shape: base, orderly, long, single and line reach it). A handed-over call that never lands is not
 * reached (the drain at the end of a run lands every call the store did not drop) and is pinned. Of shells
 * with no outbox: a clear after an eject, after an outdated ending, and after its own clear's ending, a
 * waiter asked after such a clear, a close and a clear after an ending, one ended before its boot
 * finished, one made inside a callback, three in one tab.
 *
 * THE KILLS TABLE: each mutant is a switch in the shell (five rows switch the journal's own mutants, for
 * the composed law: among them a claim at the load, an instance name the journal tells wrongly, and a
 * close that hands nothing over). Among the shell's own: the lock let go before the journal is closed
 * (so the call the close hands over is issued after the letting go), the journal closed a step later
 * than the ending (a hand-over in a later step), an ended shell that reads a late STORED answer of its
 * closed journal as its write stored, and one that keeps counting a group its close rejected. The broker's: a
 * second request beside one that is out, a queued request with no refusal before it, a request cancelled
 * at an ending, a grant handed from one user to the next, a refusal told to an ask that came after its
 * judgment, nobody re-decided at a change of state, a local "not available" in state none, an ask sent
 * to the manager while a user of the tab holds, the lock recorded after the user is called, a grant
 * nobody wants kept, an ask left waiting while the queued request is out, a waiter that ends and does
 * not leave; a probe's grant ignored (the stranded boot), a probe's grant taken as a refusal, a probe's
 * grant given to the first live waiter, or to the first live user when its asker ended, a queued grant
 * given to the last live waiter, the line decided newest first, a queued request sent for nobody, the
 * two local reasons swapped, a letting go at the grant, a freeing taken as the settle, an old refusal's
 * settling taken as the newer request's, a queued request's grant ignored; and every shell asking the
 * manager itself (the old shape), red on the pins of D1 to D4 and of the excuse. The manager's: the old
 * one, which puts a queued request in its queue when it is made. And a waiter put at the end of the line
 * instead of by order of asking: with a callback that may close the holder, it is not the same broker
 * (the reason is where the line is built). And memory stores answered one to its end before the next
 * (red on law memory only). And a shell with no outbox: whose clear after an eject rejects 'closed' (the
 * ephemeral rule), that tells the application again at that clear, that asks the lock broker, or that
 * resolves a clear after the application's own `close()`. Its test
 * asserts that its pin is red on the named law with the stated first message
 * (the shell's name and the numbers aside), and that the sweep it claims has at least the stated number of
 * runs red on that law (half the count seen; the faithful model has none there; the sweep is 'base' when
 * 'base' reaches the row ten times or more, else the sweep that reaches it most); a row whose minimum is
 * below 2 says in its title that its pin is the evidence; a few minimums are those of an earlier
 * measure, above half of today's count. Every pin of the table is also run on the faithful model, green.
 *
 * THE PINS read the event log and what was delivered: what a shell showed (its last `probe`), what the
 * application read inside a callback (`seen`), the open, issue, land and answer events, the settlements of
 * promises. Exceptions, each because the driver needs a handle to act on: a pin picks the call to land or
 * answer, the journal to tick, and the delete to answer through the model's objects, and names a call by
 * the id on that handle (everything else about the call is read from the log); a pin's application may
 * choose its act from the callback's arguments. The final load's result is a delivered value. The pins
 * of what each ending hands over assert the whole trail of the ending's step (`trail`: the shell's call,
 * its journal's close, the one call handed over, the settlements, the letting go, the promises, the
 * callbacks, in order).
 *
 * A pin's `lockStep` frees a release let go first, then judges, and the page hears every judgment in
 * judgment order, each hearing a step of its own, so that the schedules written for an in-order manager
 * read as they did; the broker's pins judge (`judge`), free (`freeOnly`) and hear (`hear`) apart.
 *
 * NOT COVERED here (beyond the model's non-coverage): timers (there are none in the shell); nested delivery
 * of inbound session messages; a separate prune (there is none in this format).
 *
 * A clear while running used to end the shell, and release the lock, at its call, while its clear batch
 * waited behind the call in the store's hands; a tab granted the lock then raced that batch for the next
 * rank and could end 'moved' on an orderly store. The clear now ends the shell at its answer; the old
 * behavior is a mutant of the kills table, red on law 5 in that schedule's pin, which on the faithful model
 * is a regression test.
 */

import {
  APPEND,
  STATUS_LISTENERS,
  SWorld,
  finalLoad,
  runShells,
  scfgOf,
} from './testing/shell-model';
import type {
  Act,
  Answer,
  Thrown,
  Call,
  CallKind,
  CbKind,
  Ev,
  Key,
  Loaded,
  Mode,
  Rec,
  RunOpts,
  SCfg,
  SEv,
  Shell,
  ShellMutant,
  Stamped,
  State,
  Tip,
  World,
} from './testing/shell-model';

// =============================================================================================
// RE-DECLARED: the journal's oracle, from the journal's format model (`journal.claim.model.spec.ts` in
// the primitives package, its lines 1546 to 2764), word for word, with the constants it names declared
// here. It reads one journal store's event log.

const LOG = 'j:log';
const SNAP = 'j:snap';
const NOT_LOADED = 'not loaded';
const UNREADABLE = 'unreadable';
const MOVED = 'moved';
const CLOSED = 'closed';
const CLEARED = 'cleared';
const EXHAUSTED = 'exhausted';
const SEQ_MAX = Number.MAX_SAFE_INTEGER;
void NOT_LOADED;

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
  if (o.v !== 1) return `format ${String(o.v)}`;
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
  if (o.v !== 1) return `format ${String(o.v)}`;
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

void LAWS;

// =============================================================================================
// The shell's oracle. It reads the run's event log only, and shares no code with the shell model.

type SLaw =
  | 'oneStep'
  | 'afterEnd'
  | 'throws'
  | 'clear'
  | 'moved'
  | 'queue'
  | 'order'
  | 'storing'
  | 'journal'
  | 'owed'
  | 'held'
  | 'health'
  | 'send'
  | 'status'
  | 'instances'
  | 'one'
  | 'probeFirst'
  | 'local'
  | 'notByItself'
  | 'fresh'
  | 'noDouble'
  | 'served'
  | 'heard'
  | 'asked'
  | 'memory'
  | 'noOutbox';

class SFindings {
  readonly red = new Map<SLaw, string[]>();
  fail(law: SLaw, msg: string) {
    const l = this.red.get(law) ?? [];
    if (l.length < 3) l.push(msg);
    this.red.set(law, l);
  }
  laws(): SLaw[] {
    return [...this.red.keys()].sort();
  }
  text(): string[] {
    return [...this.red.entries()].flatMap(([law, ms]) =>
      ms.map((m) => `${law}: ${m}`),
    );
  }
}

type JEv = Extract<SEv, { k: 'j' }>;
type Kind = 'close' | 'eject' | 'outdated' | 'storage' | 'cleared' | 'boot';
type Stage = 'probe' | 'queued' | 'del' | 'load' | 'born' | 'start' | 'live';
type OShell = {
  readonly id: string;
  readonly tab: string;
  readonly mode: Mode;
  /** False for a shell with no outbox (its 'mk' event says so). */
  readonly outbox: boolean;
  dead: number | null;
  readonly journals: Map<string, 'durable' | 'memory' | 'fresh'>;
  cur: string | null;
  durable: string | null;
  loadedAt: number | null;
  started: boolean;
  bornHid: string | null;
  T: number | null;
  kind: Kind | null;
  reason: string | null;
  stage: Stage | null;
  heldAtT: number | null;
  queuedAtT: number[];
  probesAtT: number[];
  curAtT: string | null;
  curOpenAtT: boolean;
  /** The ending came while the load of the current journal was in flight. */
  loadOutAtT: boolean;
  /** The event at which a clear while running began the clearing, and its promise's key. */
  clearAt: number | null;
  clearHid: string | null;
  readonly writes: { i: number; recs: readonly Rec[] }[];
  readonly writeRecs: Set<Rec>;
  readonly storedRec: Map<Rec, number>;
  readonly waits: { i: number; id: string }[];
  readonly clears: { i: number; id: string; started: boolean }[];
  readonly tips: { i: number; tip: Tip }[];
  readonly delOut: Set<number>;
  startedAt: number | null;
  /** The failed load of the stored journal, after which the shell runs over a memory journal. */
  fellBackAt: number | null;
  readonly closes: number[];
  /** The answer at which a clear after the ending wiped the stored journal. */
  wipedAt: number | null;
  readonly bootReqs: Set<number>;
  readonly earlyRel: number[];
};

/** The reason the application is told for a journal's ending, by the design's words. */
const oReason = (r: string | null) =>
  r === MOVED || r === EXHAUSTED
    ? r
    : r === UNREADABLE
      ? UNREADABLE
      : 'storage';

type Run = {
  readonly w: SWorld;
  readonly f: SFindings;
  readonly os: Map<string, OShell>;
  readonly moved: string[];
  /** Every promise left pending at the end of the run, with what it waits for. */
  readonly pending: { shell: string; id: string; why: string }[];
};
const loadKeyOf = (cur: string) => cur.split(':')[0] + ':L' + cur.split(':')[1];
const isClearValue = (v: unknown) => {
  const bs = (v as { batches?: { clear?: boolean }[] } | undefined)?.batches;
  return !!bs && bs[bs.length - 1]?.clear === true;
};
/** A claim of the log whose value is one clear batch, at this rank, by this instance. */
const isClearAlone = (e: Extract<Ev, { k: 'issue' }>, rank: number) => {
  const bs = (e.value as { batches?: Record<string, unknown>[] } | undefined)
    ?.batches;
  const b = bs?.[0];
  return (
    e.kind === 'claim' &&
    e.key === LOG &&
    e.rank === rank &&
    bs?.length === 1 &&
    !!b &&
    b['clear'] === true &&
    b['seq'] === rank &&
    b['inst'] === e.inst &&
    !('records' in b)
  );
};

/** The claims a journal's close() hands over: the next event of that instance after its close, a claim, in the close's step. */
function handedIn(log: readonly SEv[]): Set<number> {
  const handed = new Set<number>();
  const closing = new Map<string, number>();
  let n = 0;
  log.forEach((x, i) => {
    if (x.k === 'step') n++;
    if (x.k !== 'j') return;
    const key = x.w + ':' + x.e.inst;
    const at = closing.get(key);
    closing.delete(key);
    if (at === n && x.e.k === 'issue' && x.e.kind !== 'get') handed.add(i);
    if (x.e.k === 'close') closing.set(key, n);
  });
  return handed;
}

function shellCheck(w: SWorld): Run {
  const f = new SFindings();
  const log = w.log;
  const os = new Map<string, OShell>();
  const owner = new Map<string, OShell>();
  const role = new Map<string, 'durable' | 'memory' | 'fresh'>();
  const issues = new Map<
    string,
    { i: number; e: Extract<Ev, { k: 'issue' }>; key: string }
  >();
  const settles = new Map<
    string,
    { i: number; e: Extract<Ev, { k: 'settle' }> }
  >();
  const recOf = new Map<
    string,
    { i: number; recs: readonly Rec[]; s: OShell; key: string }
  >();
  const closedJ = new Set<string>();
  const stepOf: number[] = [];
  const nextStep: number[] = [];
  let holder: { req: number; shell: string } | null = null;
  let queue: { req: number; shell: string }[] = [];
  const probesOut = new Map<number, string>();
  const actOf = new Map<number, string>();
  const cbKind = new Map<number, CbKind>();
  /** Each shell's connection, read from the log: a transport factory that returned, with no clear and no ending begun inside it, up to a drop or a throwing factory or send. */
  const conn = new Map<string, boolean>();
  const factoryAt = new Map<string, { i: number; n: number }>();
  /** Per transport callback: whether the shell took up what it returned. */
  const factoryConn = new Map<number, boolean>();
  const queuedReq = new Set<number>();
  let step = 0;
  const trigger = (o: OShell, i: number, kind: Kind, reason: string | null) => {
    if (o.T !== null || o.dead !== null) return;
    o.T = i;
    o.kind = kind;
    o.reason = reason;
    o.heldAtT = holder && holder.shell === o.id ? holder.req : null;
    o.queuedAtT = queue.filter((q) => q.shell === o.id).map((q) => q.req);
    o.probesAtT = [...probesOut].filter(([, s]) => s === o.id).map(([r]) => r);
    o.curAtT = o.cur;
    o.curOpenAtT = o.cur !== null && !closedJ.has(o.cur);
    const bornOut = o.bornHid !== null && !settles.has(o.bornHid);
    const loadOut = o.cur !== null && !settles.has(loadKeyOf(o.cur));
    o.loadOutAtT = loadOut;
    o.stage = o.started
      ? 'live'
      : o.probesAtT.length && o.cur === null && !o.delOut.size
        ? 'probe'
        : o.queuedAtT.length
          ? 'queued'
          : o.delOut.size && o.cur === null
            ? 'del'
            : loadOut
              ? 'load'
              : bornOut
                ? 'born'
                : 'start';
  };
  const handed = handedIn(log);
  /** The run was played to its end: the drain ran and a fresh instance loaded. */
  const atRest = log.some(
    (x, i) =>
      x.k === 'step' &&
      x.what === 'final load' &&
      !log.slice(i + 1).some((y) => y.k === 'step'),
  );
  log.forEach((e, i) => {
    if (e.k === 'step') step++;
    stepOf[i] = step;
    switch (e.k) {
      case 'step':
        if (e.what.startsWith('start ')) {
          const o = os.get(e.what.slice(6));
          if (o && o.T === null && o.loadedAt !== null) {
            o.started = true;
            o.startedAt ??= i;
          }
        }
        return;
      case 'mk':
        os.set(e.shell, {
          id: e.shell,
          tab: e.tab,
          mode: e.mode,
          outbox: !e.noOutbox,
          dead: null,
          journals: new Map(),
          cur: null,
          durable: null,
          loadedAt: null,
          started: false,
          bornHid: null,
          T: null,
          kind: null,
          reason: null,
          stage: null,
          heldAtT: null,
          queuedAtT: [],
          probesAtT: [],
          curAtT: null,
          curOpenAtT: false,
          loadOutAtT: false,
          clearAt: null,
          clearHid: null,
          writes: [],
          writeRecs: new Set(),
          storedRec: new Map(),
          waits: [],
          clears: [],
          tips: [],
          delOut: new Set(),
          startedAt: null,
          fellBackAt: null,
          closes: [],
          wipedAt: null,
          bootReqs: new Set(),
          earlyRel: [],
        });
        return;
      case 'kill':
        for (const o of os.values()) if (o.tab === e.tab) o.dead ??= i;
        return;
      case 'jopen': {
        const o = os.get(e.shell) as OShell;
        const key = e.w + ':' + e.inst;
        const r = e.w !== 0 ? 'memory' : o.T !== null ? 'fresh' : 'durable';
        owner.set(key, o);
        role.set(key, r);
        o.journals.set(key, r);
        if (r !== 'fresh') o.cur = key;
        if (r === 'durable') o.durable = key;
        return;
      }
      case 'del': {
        const o = os.get(e.shell) as OShell;
        if (e.phase === 'issue') o.delOut.add(e.call);
        else o.delOut.delete(e.call);
        return;
      }
      case 'call': {
        const o = os.get(e.shell) as OShell;
        if (e.what === 'write') {
          o.writes.push({ i, recs: e.records });
          for (const r of e.records) o.writeRecs.add(r);
        } else if (e.what === 'close') {
          o.closes.push(i);
          trigger(o, i, 'close', null);
        } else if (e.what === 'drop') conn.set(o.id, false);
        else if (e.what === 'eject' && o.started && conn.get(o.id))
          trigger(o, i, 'eject', e.reason);
        else if (e.what === 'outdated' && o.started)
          trigger(o, i, 'outdated', 'schema');
        else if (e.what === 'whenAcked')
          o.waits.push({ i, id: e.id as string });
        else if (e.what === 'clear')
          o.clears.push({
            i,
            id: e.id as string,
            started: o.started && o.T === null,
          });
        return;
      }
      case 'cb':
        cbKind.set(e.n, e.kind);
        return;
      case 'tret': {
        const o = os.get(e.shell) as OShell;
        const at = factoryAt.get(e.shell);
        if (!at) return;
        const cut =
          actOf.get(at.n) === 'throw' ||
          (o.clearAt !== null && o.clearAt > at.i) ||
          (o.T !== null && o.T > at.i);
        conn.set(o.id, !cut);
        factoryConn.set(at.n, !cut);
        return;
      }
      case 'act': {
        actOf.set(e.n, e.act);
        const kind = cbKind.get(e.n);
        if (kind === 'transport') factoryAt.set(e.shell, { i, n: e.n });
        if (kind === 'send' && e.act === 'throw') conn.set(e.shell, false);
        return;
      }
      case 'lreq':
        if (!e.ifAvailable) queuedReq.add(e.req);
        if (os.get(e.shell)?.T === null) os.get(e.shell)?.bootReqs.add(e.req);
        if (e.ifAvailable) probesOut.set(e.req, e.shell);
        else queue.push({ req: e.req, shell: e.shell });
        return;
      case 'lgrant':
        probesOut.delete(e.req);
        queue = queue.filter((q) => q.req !== e.req);
        holder = { req: e.req, shell: e.shell };
        return;
      case 'lnot':
        probesOut.delete(e.req);
        return;
      case 'lrel': {
        if (holder?.req === e.req) holder = null;
        const o = os.get(e.shell);
        if (o && !e.death && o.T === null && o.bootReqs.has(e.req))
          o.earlyRel.push(i);
        return;
      }
      case 'lcancel':
        probesOut.delete(e.req);
        queue = queue.filter((q) => q.req !== e.req);
        return;
      case 'j': {
        const je = e.e;
        const key = e.w + ':' + je.inst;
        const o = owner.get(key);
        const mine = !!o && role.get(key) !== 'fresh' && o.cur === key;
        if (je.k === 'issue') {
          issues.set(e.w + ':' + je.call, { i, e: je, key });
        } else if (je.k === 'settle') {
          const sk = e.w + ':' + je.hid;
          if (!settles.has(sk)) settles.set(sk, { i, e: je });
          if (!mine || !o) return;
          if (je.hid === 'L' + je.inst && je.ok) {
            o.loadedAt ??= i;
            if (role.get(key) === 'durable')
              o.tips.push({ i, tip: (je.value as Loaded).tip });
          }
          if (
            je.hid === 'L' + je.inst &&
            !je.ok &&
            role.get(key) === 'durable' &&
            o.T === null
          )
            o.fellBackAt ??= i;
          const rec = recOf.get(sk);
          if (je.ok && rec) for (const r of rec.recs) o.storedRec.set(r, i);
          if (je.ok && rec && sk === o.bornHid && o.T === null) {
            o.started = true;
            o.startedAt ??= i;
          }
          if (sk === o.clearHid && !closedJ.has(key))
            trigger(
              o,
              i,
              je.ok ? 'cleared' : 'storage',
              je.ok ? CLEARED : oReason(je.reason),
            );
          if (!je.ok && je.reason === EXHAUSTED && !closedJ.has(key))
            trigger(o, i, o.started ? 'storage' : 'boot', EXHAUSTED);
        } else if (je.k === 'answer') {
          const iss = issues.get(e.w + ':' + je.call);
          if (!mine || !o || !iss || iss.e.kind === 'get') return;
          if (closedJ.has(key)) return;
          if (
            je.answer === 'stored' &&
            je.key === LOG &&
            role.get(key) === 'durable'
          )
            o.tips.push({ i, tip: { rank: iss.e.rank, inst: je.inst } });
          if (je.answer === 'refused' && je.key === LOG)
            trigger(o, i, o.started ? 'storage' : 'boot', MOVED);
          else if (je.answer === 'unknown')
            trigger(o, i, o.started ? 'storage' : 'boot', 'storage');
        } else if (je.k === 'record') {
          if (o)
            recOf.set(e.w + ':' + je.hid, { i, recs: je.records, s: o, key });
          if (
            mine &&
            o &&
            !je.records.some((r) => o.writeRecs.has(r)) &&
            o.loadedAt !== null
          )
            o.bornHid ??= e.w + ':' + je.hid;
        } else if (je.k === 'close') closedJ.add(key);
        else if (je.k === 'clear' && mine && o && o.T === null) {
          o.clearAt ??= i;
          o.clearHid ??= e.w + ':' + je.hid;
        }
        return;
      }
    }
  });
  let nx = log.length;
  for (let i = log.length - 1; i >= 0; i--) {
    nextStep[i] = nx;
    if (log[i].k === 'step') nx = i;
  }
  const desc = (x: SEv) =>
    x.k === 'j'
      ? `the journal's ${x.e.k} by ${x.e.inst}`
      : x.k === 'cb'
        ? `a ${x.kind} callback`
        : x.k === 'step'
          ? `the next step (${x.what})`
          : x.k;
  const firstAfter = (from: number, p: (x: SEv, i: number) => boolean) => {
    for (let k = from + 1; k < log.length; k++) if (p(log[k], k)) return k;
    return -1;
  };
  const answeredCalls = new Set<string>();
  const answeredLocks = new Set<number>();
  for (const x of log) {
    if (x.k === 'j' && x.e.k === 'answer')
      answeredCalls.add(x.w + ':' + x.e.call);
    if (x.k === 'lgrant' || x.k === 'lnot' || x.k === 'lcancel')
      answeredLocks.add(x.req);
  }
  const endsCache = new Map<string, Map<string, { at: number; why: string }>>();
  const attemptsCache = new Map<
    string,
    { c: number; op: number; inst: string | null; until: number }[]
  >();
  const moved: string[] = [];
  const pending: Run['pending'] = [];
  for (const o of os.values()) {
    if (o.reason === MOVED && o.kind !== 'cleared') moved.push(o.id);
    lawOneStep(o);
    lawAfterEnd(o);
    lawClear(o);
    lawInstances(o);
    lawOwed(o);
    lawStoring(o);
    lawHeld(o);
    lawHealth(o);
    lawSend(o);
    lawStatus(o);
    lawNoOutbox(o);
  }
  lawAtRest();
  lawQueue();
  lawOrder();
  lawMemory();
  lawWipes();
  lawClearedLoads();
  lawThrown();
  lawBroker();
  w.worlds.forEach((jw, k) => {
    for (const m of check(jw).text()) f.fail('journal', `store ${k}: ${m}`);
  });
  if (w.cfg.locks && w.cfg.orderly)
    for (const id of moved)
      f.fail(
        'moved',
        `${id} ended 'moved' with a lock manager and an orderly store`,
      );
  return { w, f, os, moved, pending };

  /** A shell with no outbox asks no broker and no manager, deletes nothing, and opens, reads and claims nothing of the store. */
  function lawNoOutbox(o: OShell) {
    if (o.outbox) return;
    const mine = (inst: string) => owner.get('0:' + inst) === o;
    log.forEach((x, k) => {
      const bad =
        ((x.k === 'lreq' ||
          x.k === 'lgrant' ||
          x.k === 'lnot' ||
          x.k === 'mreq' ||
          x.k === 'del') &&
          x.shell === o.id) ||
        (x.k === 'jopen' && x.shell === o.id && x.w === 0) ||
        (x.k === 'j' && x.w === 0 && 'inst' in x.e && mine(x.e.inst));
      if (bad)
        f.fail(
          'noOutbox',
          `${o.id}: a shell with no outbox made '${x.k === 'j' ? x.e.k : x.k}' at ${k}`,
        );
    });
  }
  function endRelease(o: OShell): number {
    if (o.T === null) return -1;
    const reqs = [...(o.heldAtT !== null ? [o.heldAtT] : []), ...o.queuedAtT];
    if (!reqs.length) return o.T;
    let last = o.T;
    for (const r of reqs) {
      const k = firstAfter(
        o.T,
        (x) => (x.k === 'lrel' || x.k === 'lcancel') && x.req === r,
      );
      if (k < 0) return -1;
      last = Math.max(last, k);
    }
    return last;
  }

  function lawOneStep(o: OShell) {
    if (o.T === null) return;
    const T = o.T;
    const R = endRelease(o);
    const live = (k: number) => o.dead === null || k < o.dead;
    if (R < 0) {
      if (o.dead === null || o.dead > T)
        f.fail(
          'oneStep',
          `${o.id}: ended (${o.kind}) and never let its lock go`,
        );
    } else
      for (let k = T + 1; k < R; k++) {
        const x = log[k];
        const ok =
          x.k === 'j' &&
          x.w + ':' + x.e.inst === o.curAtT &&
          (x.e.k === 'settle' || x.e.k === 'close' || handed.has(k));
        if (!ok) {
          f.fail(
            'oneStep',
            `${o.id}: ${desc(x)} lies between its ending (${o.kind}) and the release`,
          );
          break;
        }
      }
    const closeOf = (cur: string, from: number) => {
      const [wi, inst] = cur.split(':');
      return firstAfter(
        from,
        (x) =>
          x.k === 'j' &&
          String(x.w) === wi &&
          x.e.inst === inst &&
          x.e.k === 'close',
      );
    };
    if (o.curAtT && o.curOpenAtT && o.loadOutAtT) {
      const A = settles.get(loadKeyOf(o.curAtT))?.i;
      const early = closeOf(o.curAtT, T);
      if (early >= 0 && (A === undefined || early < A) && live(early))
        f.fail(
          'oneStep',
          `${o.id}: its journal was closed before the load in flight was answered`,
        );
      if (A !== undefined && live(A)) {
        const c = closeOf(o.curAtT, A);
        if (c < 0 || stepOf[c] !== stepOf[A])
          f.fail(
            'oneStep',
            `${o.id}: its journal was not closed in the step its load was answered after the ending`,
          );
      }
    } else if (o.curAtT && o.curOpenAtT) {
      const c = closeOf(o.curAtT, T);
      const h = c >= 0 && handed.has(c + 1) ? c + 1 : -1;
      const letGo = o.heldAtT !== null && R > T ? R : -1;
      if (
        h >= 0 &&
        stepOf[h] === stepOf[T] &&
        letGo >= 0 &&
        letGo < h &&
        live(h)
      )
        f.fail(
          'oneStep',
          `${o.id}: the claim its journal's close handed over was issued after the lock was let go`,
        );
      const bound =
        R > T ? R : firstAfter(T, (x) => x.k === 'cb' && x.shell === o.id);
      if (c < 0 || (bound >= 0 && c > bound && live(c)))
        f.fail(
          'oneStep',
          `${o.id}: the lock went or the application was told before the journal was closed`,
        );
    }
    const s6 = new Set<number>();
    for (let k = T + 1; k < log.length && live(k); k++) {
      const x = log[k];
      if (x.k === 'lreq' && x.shell === o.id) {
        const clearCall = o.clears.some((c) => {
          const e = c.i > T && c.i < k ? c.i : -1;
          return e >= 0 && stepOf[e] === stepOf[k];
        });
        if (!x.ifAvailable || !clearCall)
          f.fail(
            'oneStep',
            `${o.id}: requested the lock after its ending, not for a clear`,
          );
        s6.add(x.req);
      }
      if (x.k === 'lgrant' && x.shell === o.id && !s6.has(x.req)) {
        const nxt = log[k + 1];
        const releasedNow =
          o.probesAtT.includes(x.req) && nxt?.k === 'lrel' && nxt.req === x.req;
        if (!releasedNow)
          f.fail(
            'oneStep',
            `${o.id}: was granted the lock after its ending and kept it`,
          );
      }
    }
  }

  type Cb = Extract<SEv, { k: 'cb' }>;
  function cbsOf(o: OShell): { i: number; x: Cb }[] {
    const out: { i: number; x: Cb }[] = [];
    log.forEach((x, i) => {
      if (x.k === 'cb' && x.shell === o.id) out.push({ i, x });
    });
    return out;
  }
  function sigOf(x: Cb) {
    return JSON.stringify([x.kind, ...x.args]);
  }
  /** The status change being delivered when `at` happened: the listeners it still owes, in order. */
  function inProgress(o: OShell, at: number): string[] {
    let last: Cb | null = null;
    let got = -1;
    for (const { i, x } of cbsOf(o)) {
      if (i >= at) break;
      if (x.kind !== 'status') continue;
      const k = x.args[0] as number;
      if (k === 0) {
        last = x;
        got = 0;
      } else if (
        last &&
        k === got + 1 &&
        x.args[1] === last.args[1] &&
        x.args[2] === last.args[2]
      )
        got = k;
    }
    const out: string[] = [];
    if (!last || stepOf[log.indexOf(last)] !== stepOf[at]) return out;
    for (let k = got + 1; k < STATUS_LISTENERS; k++)
      out.push(JSON.stringify(['status', k, last.args[1], last.args[2]]));
    return out;
  }
  /** The fresh instances of a clear after the ending: opened in the step of the clear's call (no lock manager) or of its lock's grant. */
  function freshAfter(o: OShell): Set<string> {
    const out = new Set<string>();
    if (o.T === null) return out;
    const steps = new Set<number>();
    const reqs = new Set<number>();
    for (let k = o.T + 1; k < log.length; k++) {
      const x = log[k];
      if (x.k === 'lreq' && x.shell === o.id) reqs.add(x.req);
      if (x.k === 'lgrant' && reqs.has(x.req)) steps.add(stepOf[k]);
      if (
        x.k === 'call' &&
        x.shell === o.id &&
        x.what === 'clear' &&
        !w.cfg.locks
      )
        steps.add(stepOf[k]);
      if (
        x.k === 'jopen' &&
        x.shell === o.id &&
        x.w === 0 &&
        steps.has(stepOf[k])
      )
        out.add(x.w + ':' + x.inst);
    }
    return out;
  }
  /** The tip rule: the fresh load has not moved when its tip is the one the shell's journal knew at its close, or a batch of any stored instance this shell opened. */
  function notMovedAt(
    o: OShell,
    L: { i: number; e: Extract<Ev, { k: 'settle' }> },
  ): boolean {
    const t = (L.e.value as Loaded).tip;
    const known = o.tips.filter((x) => x.i < L.i).at(-1)?.tip;
    const mine = new Set(
      [...o.journals.keys()]
        .filter((k) => k.startsWith('0:'))
        .map((k) => k.slice(2)),
    );
    return (
      (!!known && known.rank === t.rank && known.inst === t.inst) ||
      mine.has(t.inst)
    );
  }
  /** The clear attempts after a shell's ending, from the schedule: the clear that began each (a later one while it is pending joins it), the one open it permits (the stored journal opened in the step of its lock's grant, or of the clear's call with no lock manager; -1 when it opened none), and its first promise's settlement. */
  function attemptsOf(
    o: OShell,
  ): { c: number; op: number; inst: string | null; until: number }[] {
    const hit = attemptsCache.get(o.id);
    if (hit) return hit;
    const out: { c: number; op: number; inst: string | null; until: number }[] =
      [];
    attemptsCache.set(o.id, out);
    if (o.T === null) return out;
    const memoryOnly =
      o.curAtT !== null && o.journals.get(o.curAtT) === 'memory';
    let until = -1;
    for (const c of o.clears) {
      if (c.i <= o.T) continue;
      if (o.closes.some((k) => k < c.i) || memoryOnly || o.curAtT === null)
        continue;
      if (c.i < until) continue;
      until = log.findIndex(
        (x) => x.k === 'psettle' && x.shell === o.id && x.id === c.id,
      );
      if (until < 0) until = Infinity;
      let from = c.i;
      if (w.cfg.locks) {
        const e = c.i;
        const q =
          e < 0 ? -1 : firstAfter(e, (x) => x.k === 'lreq' && x.shell === o.id);
        const r =
          q >= 0 && stepOf[q] === stepOf[e]
            ? (log[q] as Extract<SEv, { k: 'lreq' }>).req
            : null;
        from =
          r === null
            ? -1
            : firstAfter(q, (x) => x.k === 'lgrant' && x.req === r);
      }
      const op =
        from < 0
          ? -1
          : firstAfter(
              from,
              (x) => x.k === 'jopen' && x.shell === o.id && x.w === 0,
            );
      const ok = op >= 0 && stepOf[op] === stepOf[from];
      out.push({
        c: c.i,
        op: ok ? op : -1,
        inst: ok ? (log[op] as Extract<SEv, { k: 'jopen' }>).inst : null,
        until,
      });
    }
    return out;
  }
  /** Where the use of each journal instance of a shell ended, and why: the shell's ending (or its fallback, for the stored instance it could not read); for a clear's fresh instance, the end of that attempt. */
  function useEnds(o: OShell): Map<string, { at: number; why: string }> {
    const hit = endsCache.get(o.id);
    if (hit) return hit;
    const out = new Map<string, { at: number; why: string }>();
    const fresh = freshAfter(o);
    for (const key of o.journals.keys()) {
      let at = Infinity;
      let why = '';
      const set = (k: number | null | undefined, w: string) => {
        if (k !== null && k !== undefined && k >= 0 && k < at) {
          at = k;
          why = w;
        }
      };
      const [wi, inst] = key.split(':');
      if (fresh.has(key)) {
        const op = log.findIndex(
          (x) => x.k === 'jopen' && String(x.w) === wi && x.inst === inst,
        );
        const L = settles.get(wi + ':L' + inst);
        if (L && !L.e.ok) set(L.i, 'its failed load');
        else if (L && !notMovedAt(o, L))
          set(L.i, 'a load that found the journal moved');
        for (const [ck, is] of issues)
          if (is.key === key && is.e.kind !== 'get' && isClearValue(is.e.value))
            set(
              firstAfter(
                is.i,
                (x) =>
                  x.k === 'j' &&
                  x.e.k === 'answer' &&
                  x.w + ':' + x.e.call === ck,
              ),
              'the answer of its clear batch',
            );
        set(
          o.closes.find((k) => k > op),
          'a close',
        );
        set(
          attemptsOf(o).find((a) => a.inst === inst)?.until,
          "its attempt's settlement",
        );
      } else {
        set(o.T, `the shell's ending (${o.kind})`);
        if (key === o.durable) set(o.fellBackAt, 'the fallback to memory');
      }
      set(o.dead, "the tab's death");
      out.set(key, { at, why });
    }
    endsCache.set(o.id, out);
    return out;
  }
  /** Every journal instance a shell opened makes no store call after its use ended (the two reads of a load in flight at the ending aside). */
  function lawInstances(o: OShell) {
    const T = o.T ?? Infinity;
    const permitted = new Set(attemptsOf(o).map((a) => a.op));
    let stored = 0;
    let memory = 0;
    for (let k = 0; k < log.length; k++) {
      const x = log[k];
      if (x.k !== 'jopen' || x.shell !== o.id) continue;
      const run = k < T;
      const ok = run
        ? x.w === 0
          ? ++stored === 1 && memory === 0
          : ++memory === 1 &&
            (stored === 0 ||
              (o.fellBackAt !== null &&
                o.fellBackAt < k &&
                stepOf[o.fellBackAt] === stepOf[k]))
        : permitted.has(k);
      if (!ok) {
        f.fail(
          'instances',
          `${o.id}: opened ${x.w === 0 ? 'a stored' : 'a memory'} instance ${x.inst} at ${k}, ${run ? 'not the one its run is over (or the memory one of a fallback)' : 'not the one fresh instance of a clear attempt after its ending'}`,
        );
        break;
      }
    }
    const fresh = freshAfter(o);
    for (const [key, end] of useEnds(o)) {
      if (end.at === Infinity) continue;
      let reads = 0;
      for (let k = 0; k < log.length; k++) {
        const x = log[k];
        if (x.k !== 'j' || x.e.k !== 'issue' || x.w + ':' + x.e.inst !== key)
          continue;
        if (x.e.kind === 'get') reads++;
        if (k <= end.at) continue;
        const loadRead =
          !fresh.has(key) &&
          x.e.kind === 'get' &&
          o.loadOutAtT &&
          key === o.curAtT &&
          end.at === o.T &&
          reads <= 2;
        const handOver = handed.has(k) && stepOf[k] === stepOf[end.at];
        if (!loadRead && !handOver) {
          f.fail(
            'instances',
            `${o.id}: its ${fresh.has(key) ? "clear's fresh" : 'own'} instance ${x.e.inst} issued a ${x.e.kind} of ${x.e.key} after its use ended at ${end.at} (${end.why})`,
          );
          break;
        }
      }
      if (
        fresh.has(key) &&
        (end.why === 'a close' ||
          end.why === 'a load that found the journal moved')
      ) {
        const [wi, inst] = key.split(':');
        const closed = log.some(
          (x, k) =>
            k >= end.at &&
            stepOf[k] === stepOf[end.at] &&
            x.k === 'j' &&
            String(x.w) === wi &&
            (x.e.k === 'close' || x.e.k === 'crash') &&
            x.e.inst === inst,
        );
        if (!closed)
          f.fail(
            'instances',
            `${o.id}: its clear's fresh instance ${inst} was not closed in the step its use ended at ${end.at} (${end.why})`,
          );
      }
    }
  }

  function lawAfterEnd(o: OShell) {
    if (o.T === null) return;
    const T = o.T;
    const st =
      o.kind === 'close' || o.kind === 'cleared' ? 'closed' : 'ejected';
    const why = o.kind === 'close' ? null : o.reason;
    const seq = inProgress(o, T);
    for (let k = 0; k < STATUS_LISTENERS; k++)
      seq.push(JSON.stringify(['status', k, st, why]));
    if (st === 'ejected' || o.kind === 'cleared')
      seq.push(JSON.stringify(['eject', why]));
    let pos = 0;
    const fresh = freshAfter(o);
    const reads = new Map<string, number>();
    for (let k = 0; k <= T; k++) {
      const x = log[k];
      if (x.k === 'j' && x.e.k === 'issue' && x.e.kind === 'get') {
        const key = x.w + ':' + x.e.inst;
        reads.set(key, (reads.get(key) ?? 0) + 1);
      }
    }
    for (let k = T + 1; k < log.length; k++) {
      const x = log[k];
      if (o.dead !== null && k >= o.dead) break;
      if (x.k === 'j' && x.e.k === 'issue') {
        const key = x.w + ':' + x.e.inst;
        if (!o.journals.has(key)) continue;
        if (fresh.has(key) && k <= (useEnds(o).get(key)?.at ?? Infinity))
          continue;
        if (x.e.kind === 'get') reads.set(key, (reads.get(key) ?? 0) + 1);
        const loadRead =
          x.e.kind === 'get' &&
          o.loadOutAtT &&
          key === o.curAtT &&
          (reads.get(key) ?? 0) <= 2;
        const end = fresh.has(key) ? (useEnds(o).get(key)?.at ?? T) : T;
        const inside = stepOf[k] === stepOf[end];
        if (loadRead || (handed.has(k) && inside)) continue;
        f.fail(
          'afterEnd',
          x.e.kind === 'get'
            ? `${o.id}: issued a store call (get of ${x.e.key}) after its ending (${o.kind}), not one of the two reads of a load in flight`
            : inside
              ? `${o.id}: issued a claim of ${x.e.key} inside its ending's step (${o.kind}) that its journal's close did not hand over`
              : `${o.id}: issued a claim of ${x.e.key} in a later step than its ending (${o.kind})`,
        );
      } else if (x.k === 'del' && x.shell === o.id && x.phase === 'issue')
        f.fail('afterEnd', `${o.id}: deleted the old slot after its ending`);
      else if (
        x.k === 'jopen' &&
        x.shell === o.id &&
        !fresh.has(x.w + ':' + x.inst)
      )
        f.fail(
          'afterEnd',
          `${o.id}: opened a ${x.w === 0 ? 'stored' : 'memory'} journal after its ending, not for a clear`,
        );
      else if (x.k === 'cb' && x.shell === o.id) {
        const sig = sigOf(x);
        if (pos < seq.length && sig === seq[pos]) {
          if (stepOf[k] !== stepOf[T])
            f.fail(
              'afterEnd',
              `${o.id}: the ending's own ${sig} came after the ending's step`,
            );
          pos++;
        } else
          f.fail(
            'afterEnd',
            seq.includes(sig)
              ? `${o.id}: the ending's ${sig} out of order, ${seq[pos]} was owed first`
              : `${o.id}: a ${x.kind} callback (${JSON.stringify(x.args)}) after its ending (${o.kind}, ${why})`,
          );
      } else if (
        x.k === 'probe' &&
        x.shell === o.id &&
        (x.status !== st || x.reason !== why)
      )
        f.fail(
          'afterEnd',
          `${o.id}: shows ${x.status} '${x.reason}' after its ending (${st} '${why}')`,
        );
      else if (
        x.k === 'probe' &&
        x.shell === o.id &&
        x.storage !== (o.kind === 'storage' || o.kind === 'boot' ? why : null)
      )
        f.fail(
          'afterEnd',
          `${o.id}: its storage health is '${x.storage}' after its ending (${o.kind}, '${why}')`,
        );
    }
    if (o.dead === null && pos < seq.length)
      f.fail(
        'afterEnd',
        `${o.id}: the ending's own ${seq[pos]} was not delivered`,
      );
  }

  function outstandingAt(o: OShell, i: number) {
    return o.writes.some(
      (wr) =>
        wr.i < i && wr.recs.some((r) => (o.storedRec.get(r) ?? Infinity) > i),
    );
  }
  /** For an ending with the load in flight: where the load was answered, and what both halves then say. */
  function lateLoad(o: OShell): { at: number; clean: boolean } | null {
    if (o.T === null || !o.loadOutAtT || !o.curAtT) return null;
    const [wi, inst] = o.curAtT.split(':');
    let reads = 0;
    let at = -1;
    for (let k = 0; k < log.length && at < 0; k++) {
      const x = log[k];
      if (x.k !== 'j' || String(x.w) !== wi || x.e.k !== 'answer') continue;
      if (
        x.e.inst !== inst ||
        issues.get(wi + ':' + x.e.call)?.e.kind !== 'get'
      )
        continue;
      if (x.e.answer === 'read') reads++;
      if (reads === 2 || x.e.answer === 'unknown') at = k;
    }
    if (at < 0) return null;
    const L = settles.get(loadKeyOf(o.curAtT));
    const clean =
      !!L &&
      L.e.ok &&
      (o.kind === 'close' || o.kind === 'eject' || o.kind === 'outdated') &&
      !o.writes.some((wr) => wr.i < (o.T as number));
    return { at, clean };
  }
  function clearingAt(o: OShell, i: number) {
    return o.clearAt !== null && i > o.clearAt && (o.T === null || i <= o.T);
  }
  function ackedAt(o: OShell, i: number): boolean {
    if (o.T !== null && i > o.T) {
      const T = o.T;
      if (o.wipedAt !== null && i > o.wipedAt) return false;
      const later = !o.writes.some((wr) => wr.i > T && wr.i < i);
      if (o.loadOutAtT) {
        const ll = lateLoad(o);
        return !!ll && i > ll.at && ll.clean && later;
      }
      const byKind =
        o.kind === 'close' || o.kind === 'eject' || o.kind === 'outdated';
      const clean =
        o.curAtT === null
          ? byKind && !o.writes.some((wr) => wr.i < T)
          : byKind &&
            o.loadedAt !== null &&
            o.loadedAt < T &&
            !(o.clearAt !== null && o.clearAt < T) &&
            !outstandingAt(o, T);
      return clean && later;
    }
    if (clearingAt(o, i)) return false;
    return o.loadedAt !== null && o.loadedAt <= i && !outstandingAt(o, i);
  }
  function lawOwed(o: OShell) {
    const settled = new Map<
      string,
      { i: number; ok: boolean; reason: string | null }
    >();
    log.forEach((x, k) => {
      if (x.k !== 'psettle' || x.shell !== o.id) return;
      if (settled.has(x.id)) f.fail('owed', `${o.id}: ${x.id} settled twice`);
      else settled.set(x.id, { i: k, ok: x.ok, reason: x.reason });
    });
    const wr0 = o.kind === 'close' ? CLOSED : (o.reason ?? CLOSED);
    const wrAt = (i: number) =>
      o.wipedAt !== null && i > o.wipedAt ? CLEARED : wr0;
    const wr = wr0;
    const R = endRelease(o);
    const told =
      o.T === null
        ? -1
        : firstAfter(o.T, (x) => x.k === 'cb' && x.shell === o.id);
    for (const wt of o.waits) {
      const s = settled.get(wt.id);
      if (o.dead !== null && (!s || s.i > o.dead)) continue;
      let want: {
        ok: boolean;
        reason: string | null;
        from: number;
        to: number;
        atEnd: boolean;
      } | null = null;
      const ll = lateLoad(o);
      const T = o.T;
      const C =
        o.clearAt !== null && (T === null || o.clearAt < T) ? o.clearAt : null;
      const stop = C ?? T;
      if (T !== null && wt.i > T && o.loadOutAtT && (!ll || wt.i < ll.at)) {
        if (ll) {
          const ok = ll.clean && !o.writes.some((x) => x.i > T && x.i < wt.i);
          want = {
            ok,
            reason: ok ? null : wr,
            from: ll.at,
            to: nextStep[ll.at],
            atEnd: false,
          };
        }
      } else if (T !== null && wt.i > T) {
        const ok = ackedAt(o, wt.i + 1);
        want = {
          ok,
          reason: ok ? null : wrAt(wt.i),
          from: wt.i,
          to: nextStep[wt.i],
          atEnd: false,
        };
      } else if (C !== null && wt.i > C)
        want = {
          ok: false,
          reason: CLEARED,
          from: wt.i,
          to: nextStep[wt.i],
          atEnd: false,
        };
      else {
        const cands = [
          wt.i,
          ...[...o.storedRec.values()],
          o.loadedAt ?? -1,
        ].filter((k) => k >= wt.i && (stop === null || k < stop));
        cands.sort((a, b) => a - b);
        const at = cands.find((k) => ackedAt(o, k));
        if (at !== undefined)
          want = {
            ok: true,
            reason: null,
            from: at,
            to: nextStep[at],
            atEnd: false,
          };
        else if (C !== null)
          want = {
            ok: false,
            reason: CLEARED,
            from: C,
            to: nextStep[C],
            atEnd: false,
          };
        else if (T !== null && o.loadOutAtT) {
          if (ll)
            want = {
              ok: ll.clean,
              reason: ll.clean ? null : wr,
              from: ll.at,
              to: nextStep[ll.at],
              atEnd: false,
            };
        } else if (o.T !== null) {
          const ok = ackedAt(o, o.T + 1);
          want = {
            ok,
            reason: ok ? null : wr,
            from: R >= 0 ? R : o.T,
            to: nextStep[o.T],
            atEnd: true,
          };
        }
      }
      if (!want) {
        if (s)
          f.fail(
            'owed',
            `${o.id}: ${wt.id} settled, and nothing it waits for happened`,
          );
        else {
          const why = waitDep(o);
          if (why) pending.push({ shell: o.id, id: wt.id, why });
          else
            f.fail(
              'owed',
              `${o.id}: ${wt.id} left pending, and nothing it waits for is unanswered`,
            );
        }
        continue;
      }
      if (!s) {
        f.fail(
          'owed',
          `${o.id}: ${wt.id} left pending, the schedule says ${want.ok ? 'resolved' : `'${want.reason}'`}`,
        );
        continue;
      }
      if (s.ok !== want.ok || s.reason !== want.reason)
        f.fail(
          'owed',
          `${o.id}: ${wt.id} ${s.ok ? 'resolved' : `rejected '${s.reason}'`}, the schedule says ${want.ok ? 'resolved' : `'${want.reason}'`}`,
        );
      else if (s.i < want.from || s.i > want.to)
        f.fail(
          'owed',
          `${o.id}: ${wt.id} settled at ${s.i}, outside ${want.from} to ${want.to}`,
        );
      else if (want.atEnd && told >= 0 && s.i > told)
        f.fail(
          'owed',
          `${o.id}: ${wt.id} settled after the application was told of the ending`,
        );
    }
    for (let k = 0; k < log.length; k++) {
      const x = log[k];
      if (x.k !== 'probe' || x.shell !== o.id) continue;
      const want = ackedAt(o, k);
      if (x.acked !== want) {
        f.fail(
          'owed',
          `${o.id}: acked() is ${x.acked} at ${k}, the schedule says ${want}`,
        );
        break;
      }
    }
    for (let k = 0; k < log.length; k++) {
      const x = log[k];
      if (o.dead !== null && k >= o.dead) break;
      if (x.k !== 'seen' || x.shell !== o.id) continue;
      const want = ackedAt(o, k);
      if (x.acked !== want) {
        f.fail(
          'owed',
          `${o.id}: the application read acked() ${x.acked} inside callback ${x.n} at ${k}, the schedule says ${want}`,
        );
        break;
      }
    }
  }

  /** From a clear's call while running to its answer: the lock held, no call but the one out and the clear batch, the status unchanged, nothing told but health (and the rest of a status change in progress at the call). */
  function lawClearing(o: OShell) {
    if (o.clearAt === null) return;
    const from = o.clearAt;
    const to = o.T ?? log.length;
    const rest = inProgress(o, from);
    let pos = 0;
    let st0 = 'connecting';
    for (let k = 0; k < from; k++) {
      const x = log[k];
      if (x.k === 'cb' && x.shell === o.id && x.kind === 'status')
        st0 = String(x.args[1]);
    }
    for (let k = from + 1; k < to; k++) {
      const x = log[k];
      if (o.dead !== null && k >= o.dead) break;
      if ((x.k === 'lrel' || x.k === 'lcancel') && x.shell === o.id)
        f.fail('clear', `${o.id}: let its lock go while clearing`);
      else if (
        x.k === 'cb' &&
        x.shell === o.id &&
        pos < rest.length &&
        sigOf(x) === rest[pos]
      )
        pos++;
      else if (x.k === 'cb' && x.shell === o.id && x.kind !== 'health')
        f.fail('clear', `${o.id}: a ${x.kind} callback while clearing`);
      else if (x.k === 'probe' && x.shell === o.id && x.status !== st0)
        f.fail(
          'clear',
          `${o.id}: shows ${x.status} while clearing (was ${st0})`,
        );
      else if (x.k === 'j' && x.e.k === 'issue') {
        const r = o.journals.get(x.w + ':' + x.e.inst);
        if (!r || r === 'fresh') continue;
        if (!(x.e.key === LOG && x.e.kind !== 'get' && isClearValue(x.e.value)))
          f.fail(
            'clear',
            `${o.id}: issued a ${x.e.kind} of ${x.e.key} while clearing, not its clear batch`,
          );
        else {
          const key = x.w + ':' + x.e.inst;
          let base: number | null = null;
          for (let q = 0; q < k; q++) {
            const y = log[q];
            if (
              y.k === 'j' &&
              y.e.k === 'issue' &&
              y.w + ':' + y.e.inst === key &&
              y.e.key === LOG &&
              y.e.kind !== 'get'
            )
              base = y.e.rank;
          }
          const L = settles.get(loadKeyOf(key));
          base ??= L?.e.ok ? (L.e.value as Loaded).tip.rank : null;
          if (base === null || !isClearAlone(x.e, base + 1))
            f.fail(
              'clear',
              `${o.id}: its clear batch while clearing is a ${x.e.kind} at rank ${x.e.rank}, not the clear batch alone at rank ${base === null ? '?' : base + 1}, after the call in the store's hands`,
            );
        }
      }
    }
    if (o.kind !== 'cleared' || o.T === null || o.curAtT === null) return;
    const T = o.T;
    const cur = o.curAtT;
    const stored = log.some((x, k) => {
      if (k > T || x.k !== 'j' || x.e.k !== 'answer' || x.e.answer !== 'stored')
        return false;
      const is = issues.get(x.w + ':' + x.e.call);
      return (
        !!is &&
        is.i > from &&
        is.key === cur &&
        is.e.kind !== 'get' &&
        isClearValue(is.e.value)
      );
    });
    if (!stored)
      f.fail(
        'clear',
        `${o.id}: ended 'cleared' at ${T} with no clear batch of its own answered STORED`,
      );
  }
  /** A settlement the schedule says, or a promise still waiting, with the one call it waits behind if that call is unanswered (null: it waits for nothing). */
  type Want =
    | { ok: boolean; reason: string | null; from: number; to: number }
    | { pending: string | null };
  function isPending(x: Want): x is { pending: string | null } {
    return 'pending' in x;
  }
  function lawClear(o: OShell) {
    lawClearing(o);
    const settled = new Map<
      string,
      { i: number; ok: boolean; reason: string | null }
    >();
    log.forEach((x, k) => {
      if (x.k === 'psettle' && x.shell === o.id && !settled.has(x.id))
        settled.set(x.id, { i: k, ok: x.ok, reason: x.reason });
    });
    const T = o.T;
    let open: { want: Want; until: number } | null = null;
    for (const c of o.clears) {
      const s = settled.get(c.id);
      if (o.dead !== null && (!s || s.i > o.dead)) continue;
      let want: Want = { pending: null };
      if (T !== null && c.i > T) {
        const memoryOnly =
          o.curAtT !== null && o.journals.get(o.curAtT) === 'memory';
        const closed = o.closes.some((k) => k < c.i);
        if (!o.outbox) {
          want =
            closed || o.kind === 'boot'
              ? { ok: false, reason: CLOSED, from: c.i, to: c.i + 1 }
              : { ok: true, reason: null, from: c.i, to: c.i + 1 };
          if (want.ok) o.wipedAt = Math.min(o.wipedAt ?? Infinity, c.i);
        } else if (closed || memoryOnly || o.curAtT === null)
          want = { ok: false, reason: CLOSED, from: c.i, to: nextStep[c.i] };
        else if (open && c.i < open.until) want = open.want;
        else {
          want = afterEnding(o, c.i);
          open = { want, until: s?.i ?? Infinity };
          if (!isPending(want) && want.ok)
            o.wipedAt = Math.min(o.wipedAt ?? Infinity, want.from);
        }
      } else {
        if (
          c.started &&
          (o.clearAt === null ||
            (o.clearAt > c.i && stepOf[o.clearAt] !== stepOf[c.i]))
        )
          f.fail(
            'clear',
            `${o.id}: ${c.id} was asked while running and did not begin the clearing at once`,
          );
        const S = o.startedAt;
        if (!c.started && S !== null && c.i < S) {
          const endedFirst =
            T !== null &&
            stepOf[T] === stepOf[S] &&
            (o.clearAt === null || T < o.clearAt);
          if (
            !endedFirst &&
            (o.clearAt === null || stepOf[o.clearAt] !== stepOf[S])
          )
            f.fail(
              'clear',
              `${o.id}: ${c.id} was asked before the start and did not begin the clearing in the start's step`,
            );
        }
        if (T !== null) {
          const ok = o.kind === 'cleared';
          want = {
            ok,
            reason: ok ? null : o.kind === 'close' ? CLOSED : o.reason,
            from: T,
            to: nextStep[T],
          };
        } else
          want = {
            pending:
              o.clearAt !== null && o.cur
                ? callOut(o.cur, 'write')
                : runningDep(o),
          };
      }
      if (isPending(want)) {
        if (s)
          f.fail(
            'clear',
            `${o.id}: ${c.id} settled ${s.ok ? 'resolved' : `'${s.reason}'`} before what it waits for`,
          );
        else {
          const why = want.pending;
          if (why) pending.push({ shell: o.id, id: c.id, why });
          else
            f.fail(
              'clear',
              `${o.id}: ${c.id} left pending, and nothing it waits for is unanswered`,
            );
        }
        continue;
      }
      if (!s)
        f.fail(
          'clear',
          `${o.id}: ${c.id} left pending, the schedule says ${want.ok ? 'resolved' : `'${want.reason}'`}`,
        );
      else if (s.ok !== want.ok || s.reason !== want.reason)
        f.fail(
          'clear',
          `${o.id}: ${c.id} ${s.ok ? 'resolved' : `rejected '${s.reason}'`}, the schedule says ${want.ok ? 'resolved' : `'${want.reason}'`}`,
        );
      else if (s.i < want.from || s.i > want.to)
        f.fail(
          'clear',
          `${o.id}: ${c.id} settled at ${s.i}, outside ${want.from} to ${want.to}`,
        );
    }
  }
  /** A clear after the ending: through `ifAvailable`, a fresh load, the tip rule, the clear batch; a close ends it. */
  function afterEnding(o: OShell, c: number): Want {
    const K = o.closes.find((k) => k > c) ?? null;
    const closeFirst = (k: number) => K !== null && (k < 0 || K < k);
    const closed = (): Want => ({
      ok: false,
      reason: CLOSED,
      from: K as number,
      to: nextStep[K as number],
    });
    let at = c;
    let req: number | null = null;
    const released = (from: number, why: string) => {
      if (req === null) return;
      const r = firstAfter(from, (x) => x.k === 'lrel' && x.req === req);
      if (r < 0 || stepOf[r] !== stepOf[from])
        f.fail(
          'held',
          `${o.id}: a clear after its ending kept the lock past ${why}`,
        );
    };
    if (w.cfg.locks) {
      const e = c;
      if (closeFirst(e)) return closed();
      const q = firstAfter(e, (x) => x.k === 'lreq' && x.shell === o.id);
      if (
        q < 0 ||
        stepOf[q] !== stepOf[e] ||
        !(log[q] as Extract<SEv, { k: 'lreq' }>).ifAvailable
      ) {
        f.fail(
          'clear',
          `${o.id}: a clear after its ending did not ask the lock manager`,
        );
        return { pending: null };
      }
      const r = (log[q] as Extract<SEv, { k: 'lreq' }>).req;
      const a = firstAfter(
        q,
        (x) =>
          (x.k === 'lgrant' || x.k === 'lnot' || x.k === 'lcancel') &&
          x.req === r,
      );
      if (closeFirst(a)) {
        if (a >= 0 && log[a].k === 'lgrant') {
          const nxt = log[a + 1];
          if (!(nxt?.k === 'lrel' && nxt.req === r))
            f.fail(
              'held',
              `${o.id}: a clear ended by a close kept the lock granted after it`,
            );
        }
        return closed();
      }
      if (a < 0) return { pending: 'a lock request never answered' };
      const ax = log[a];
      if (ax.k === 'lcancel') return { pending: null };
      if (ax.k === 'lnot')
        return { ok: false, reason: 'busy', from: a, to: nextStep[a] };
      req = r;
      at = a;
    }
    const op = firstAfter(
      at,
      (x) => x.k === 'jopen' && x.shell === o.id && x.w === 0,
    );
    if (op < 0 || stepOf[op] !== stepOf[at]) {
      f.fail(
        'clear',
        `${o.id}: a clear after its ending did not load a fresh instance`,
      );
      return { pending: null };
    }
    const fx = log[op] as Extract<SEv, { k: 'jopen' }>;
    const L = settles.get(fx.w + ':L' + fx.inst);
    if (closeFirst(L ? L.i : -1)) {
      released(K as number, 'a close');
      return closed();
    }
    if (!L) return { pending: callOut(fx.w + ':' + fx.inst, 'get') };
    if (!L.e.ok) {
      released(L.i, 'its failed load');
      return {
        ok: false,
        reason: oReason(L.e.reason),
        from: L.i,
        to: nextStep[L.i],
      };
    }
    const notMoved = notMovedAt(o, L);
    const issue = firstAfter(
      L.i,
      (x) =>
        x.k === 'j' &&
        x.e.k === 'issue' &&
        x.w + ':' + x.e.inst === fx.w + ':' + fx.inst,
    );
    if (!notMoved) {
      if (issue >= 0)
        f.fail(
          'clear',
          `${o.id}: a clear after its ending wrote over a journal another tab had worked on`,
        );
      released(L.i, 'a load that found the journal moved');
      return { ok: false, reason: MOVED, from: L.i, to: nextStep[L.i] };
    }
    if (closeFirst(issue)) {
      released(K as number, 'a close');
      return closed();
    }
    if (issue < 0) return { pending: null };
    const ix = log[issue] as JEv & { e: Extract<Ev, { k: 'issue' }> };
    const next = (L.e.value as Loaded).tip.rank + 1;
    if (!isClearAlone(ix.e, next))
      f.fail(
        'clear',
        `${o.id}: a clear after its ending was settled by a ${ix.e.kind} of ${ix.e.key} at rank ${ix.e.rank}, not by its clear batch alone at rank ${next}`,
      );
    const ans = firstAfter(
      issue,
      (x) =>
        x.k === 'j' &&
        x.e.k === 'answer' &&
        x.w === ix.w &&
        x.e.call === ix.e.call,
    );
    if (req !== null) {
      const early = firstAfter(
        L.i,
        (x) => x.k === 'lrel' && x.req === req && !x.death,
      );
      const atClose = K !== null && early > K && stepOf[early] === stepOf[K];
      if (early >= 0 && (ans < 0 || early < ans) && !atClose)
        f.fail(
          'held',
          `${o.id}: a clear after its ending let its lock go before its clear batch was answered`,
        );
    }
    if (closeFirst(ans)) {
      released(K as number, 'a close');
      return closed();
    }
    if (ans < 0)
      return {
        pending: `a store call never answered (${ix.e.kind} of ${ix.e.key})`,
      };
    released(ans, 'the answer of its clear batch');
    const a = (log[ans] as JEv).e as Extract<Ev, { k: 'answer' }>;
    return a.answer === 'stored'
      ? { ok: true, reason: null, from: ans, to: nextStep[ans] }
      : {
          ok: false,
          reason: a.answer === 'refused' ? MOVED : 'storage',
          from: ans,
          to: nextStep[ans],
        };
  }
  /** What a promise left pending at the end of a run waits behind: the one call it depends on, named, if that call was never answered. */
  /** An unanswered store call of this journal instance: a read, or a claim (a write). */
  function callOut(key: string, kind: 'get' | 'write'): string | null {
    for (const [ck, is] of issues)
      if (
        is.key === key &&
        !answeredCalls.has(ck) &&
        (is.e.kind === 'get') === (kind === 'get')
      )
        return `a store call never answered (${is.e.kind} of ${is.e.key})`;
    return null;
  }
  /** A boot that never finished: its lock request, its delete, or its load's read. */
  function bootDep(o: OShell): string | null {
    for (const r of o.bootReqs)
      if (!answeredLocks.has(r)) return 'a lock request never answered';
    if (o.delOut.size) return 'a delete never answered';
    return o.cur ? callOut(o.cur, 'get') : null;
  }
  /** A running shell's promise: behind its boot, or, once loaded, behind a claim of the instance it runs over. */
  function runningDep(o: OShell): string | null {
    if (o.loadedAt === null) return bootDep(o);
    return o.cur ? callOut(o.cur, 'write') : null;
  }
  /** A waiter: behind the load in flight at the ending, or as for a running shell. */
  function waitDep(o: OShell): string | null {
    if (o.T !== null && o.loadOutAtT && o.curAtT)
      return callOut(o.curAtT, 'get');
    return o.T === null ? runningDep(o) : null;
  }

  function holderAt(end: number): string | null {
    let h: { req: number; shell: string } | null = null;
    for (let k = 0; k < end && k < log.length; k++) {
      const x = log[k];
      if (x.k === 'lgrant') h = { req: x.req, shell: x.shell };
      else if (x.k === 'lrel' && h?.req === x.req) h = null;
    }
    return h?.shell ?? null;
  }
  /** The lock is held from the grant to the ending; a fallback to a memory journal lets it go in its step. */
  function lawHeld(o: OShell) {
    const fb = o.fellBackAt;
    for (const k of o.earlyRel)
      if (fb === null || fb > k || stepOf[fb] !== stepOf[k])
        f.fail(
          'held',
          `${o.id}: let its lock go before its ending, not at a fallback to a memory journal`,
        );
    if (
      fb !== null &&
      (o.dead === null || o.dead > nextStep[fb]) &&
      holderAt(nextStep[fb]) === o.id
    )
      f.fail(
        'held',
        `${o.id}: kept its lock over the memory journal it fell back to`,
      );
  }
  /** At the end of a run: the lock is held only by a running shell, or by a clear after an ending whose store never answered; nobody waits on a free lock. */
  function lawAtRest() {
    const last = [...log].reverse().find((x) => x.k === 'step');
    if (
      !w.cfg.locks ||
      !last ||
      last.k !== 'step' ||
      last.what !== 'final load'
    )
      return;
    if (holder) {
      const o = os.get(holder.shell);
      if (o && o.dead === null && o.T !== null) {
        const forClear = !o.bootReqs.has(holder.req);
        const req = holder.req;
        const g = log.findIndex((x) => x.k === 'lgrant' && x.req === req);
        const fx = log.find(
          (x, k): x is Extract<SEv, { k: 'jopen' }> =>
            k > g &&
            stepOf[k] === stepOf[g] &&
            x.k === 'jopen' &&
            x.shell === o.id &&
            x.w === 0,
        );
        const out = fx ? callOut('0:' + fx.inst, 'get') : null;
        const batch = fx ? callOut('0:' + fx.inst, 'write') : null;
        if (!forClear || !(out ?? batch))
          f.fail(
            'held',
            `${o.id}: holds the lock at rest after its ending (${o.kind})`,
          );
      }
    } else if (queue.length)
      f.fail('held', `${queue[0].shell}: queued at rest behind a free lock`);
  }
  /** Health: `outboxUnreadable` from the fallback on, told before the shell goes live; while clearing, every change of `storing` told in its step. */
  function lawHealth(o: OShell) {
    const fb = o.fellBackAt;
    const handed = new Set<string>();
    let owed: { s: number; fl: boolean; clr: boolean } | null = null;
    let flagTold = false;
    let flagBad = false;
    let seenBad = false;
    let toldBad = false;
    let was = { s: 0, fl: false };
    const firstTold = log.findIndex(
      (x) => x.k === 'cb' && x.shell === o.id && x.kind === 'health',
    );
    const S = firstTold < 0 ? Infinity : firstTold;
    const T0 = o.T ?? Infinity;
    for (let k = 0; k < log.length; k++) {
      const x = log[k];
      if (o.dead !== null && k >= o.dead) break;
      if (x.k === 'step' && owed !== null) {
        f.fail(
          'health',
          `${o.id}: health went to storing ${owed.s}, outboxUnreadable ${owed.fl}${owed.clr ? ' while clearing' : ''}, and the health listener was not told it in that step`,
        );
        owed = null;
      }
      if (k === o.T) owed = null;
      if (x.k === 'j') {
        const key = x.w + ':' + x.e.inst;
        const r = o.journals.get(key);
        if (r && r !== 'fresh' && x.e.k === 'record')
          handed.add(x.w + ':' + x.e.hid);
        if (r && r !== 'fresh' && x.e.k === 'settle')
          handed.delete(x.w + ':' + x.e.hid);
      }
      const now = { s: handed.size, fl: fb !== null && k >= fb };
      if ((now.s !== was.s || now.fl !== was.fl) && k > S && k < T0)
        owed = { ...now, clr: clearingAt(o, k) };
      was = now;
      if (x.k === 'seen' && x.shell === o.id) {
        const flag = fb !== null && k > fb;
        const T = o.T;
        const storage =
          T !== null && k > T && (o.kind === 'storage' || o.kind === 'boot')
            ? o.reason
            : null;
        if (
          (x.storing !== handed.size ||
            x.unreadable !== flag ||
            x.storage !== storage) &&
          !seenBad
        ) {
          seenBad = true;
          f.fail(
            'health',
            `${o.id}: inside callback ${x.n} at ${k} the application read storing ${x.storing}, outboxUnreadable ${x.unreadable}, storage '${x.storage}'; the schedule says ${handed.size}, ${flag}, '${storage}'`,
          );
        }
      }
      if (x.k === 'cb' && x.shell === o.id && x.kind === 'health') {
        const flag = fb !== null && k > fb;
        if ((x.args[0] !== handed.size || x.args[1] !== flag) && !toldBad) {
          toldBad = true;
          f.fail(
            'health',
            `${o.id}: the health listener was told storing ${String(x.args[0])}, outboxUnreadable ${String(x.args[1])} at ${k}; the schedule says ${handed.size}, ${flag}`,
          );
        }
        if (owed && x.args[0] === owed.s && x.args[1] === owed.fl) owed = null;
        if (fb !== null && k > fb && x.args[1] === true) flagTold = true;
      } else if (
        x.k === 'cb' &&
        x.shell === o.id &&
        x.kind === 'status' &&
        x.args[1] === 'live' &&
        fb !== null &&
        k > fb &&
        !flagTold
      )
        f.fail(
          'health',
          `${o.id}: went live over the memory journal it fell back to without telling outboxUnreadable`,
        );
      else if (x.k === 'probe' && x.shell === o.id) {
        const want = fb !== null && k > fb;
        if (x.unreadable !== want && !flagBad) {
          flagBad = true;
          f.fail(
            'health',
            `${o.id}: outboxUnreadable is ${x.unreadable} at ${k}, the schedule says ${want}`,
          );
        }
      }
    }
  }
  /** A send carries only records whose batch was answered STORED, after that answer, while connected. */
  function lawSend(o: OShell) {
    let connected = false;
    type G = { recs: string; at: number; sent: boolean; excused: boolean };
    const groups = new Map<string, G>();
    let due: G[] = [];
    const owe = () => {
      for (const g of due)
        if (!g.sent && !g.excused)
          f.fail(
            'send',
            `${o.id}: the group ${g.recs} was stored at ${g.at} while connected, and was not sent in its step`,
          );
      due = [];
    };
    const T = o.T ?? Infinity;
    const C = o.clearAt ?? Infinity;
    for (let k = 0; k < log.length; k++) {
      const x = log[k];
      if (o.dead !== null && k >= o.dead) {
        due = [];
        break;
      }
      if (x.k === 'step') owe();
      if (k === T || k === C) for (const g of due) g.excused = true;
      if (x.k === 'j') {
        const key = x.w + ':' + x.e.inst;
        const r = o.journals.get(key);
        if (!r || r === 'fresh') continue;
        if (
          x.e.k === 'record' &&
          x.e.records.length > 0 &&
          x.e.records.every((y) => o.writeRecs.has(y))
        )
          groups.set(x.w + ':' + x.e.hid, {
            recs: JSON.stringify(x.e.records),
            at: -1,
            sent: false,
            excused: false,
          });
        if (x.e.k === 'settle' && x.e.ok) {
          const g = groups.get(x.w + ':' + x.e.hid);
          if (g) {
            g.at = k;
            g.excused = !connected || k > T || k > C;
            due.push(g);
          }
        }
        continue;
      }
      if (
        x.k === 'call' &&
        x.shell === o.id &&
        x.what === 'eject' &&
        !connected &&
        log.some(
          (y, q) =>
            q > k &&
            stepOf[q] === stepOf[k] &&
            y.k === 'cb' &&
            y.shell === o.id &&
            y.kind === 'status' &&
            y.args[1] === 'ejected' &&
            y.args[2] === x.reason,
        )
      )
        f.fail(
          'send',
          `${o.id}: an eject delivered at ${k} on a connection that is gone`,
        );
      if (x.k === 'call' && x.shell === o.id && x.what === 'drop') {
        connected = false;
        for (const g of due) g.excused = true;
      }
      if (x.k !== 'cb' || x.shell !== o.id) continue;
      if (x.kind === 'transport') connected = factoryConn.get(x.n) ?? false;
      if (x.kind !== 'send') continue;
      if (!connected)
        f.fail('send', `${o.id}: a send at ${k} while disconnected`);
      const sig = JSON.stringify(x.args[0]);
      const g = due.find((y) => !y.sent && y.recs === sig);
      if (g) g.sent = true;
      else
        f.fail(
          'send',
          `${o.id}: a send at ${k} carries ${sig}, not the records of a group stored in its step`,
        );
      for (const r of x.args[0] as Rec[]) {
        const at = o.storedRec.get(r);
        if (at === undefined || at > k)
          f.fail(
            'send',
            `${o.id}: sent record ${r} before its batch was stored`,
          );
      }
      if (actOf.get(x.n) === 'throw') {
        connected = false;
        for (const y of due) y.excused = true;
      }
    }
    owe();
  }
  /** Status words: each has its cause in its step, each cause tells its word, and every listener hears every change that started. */
  function lawStatus(o: OShell) {
    const T = o.T ?? Infinity;
    const C = o.clearAt ?? Infinity;
    const cbs = cbsOf(o);
    const firstOfStep = (k: number) => {
      let s = k;
      while (s > 0 && log[s].k !== 'step') s--;
      return s;
    };
    const inStep = (from: number, to: number, p: (x: SEv) => boolean) => {
      for (let k = to - 1; k >= from; k--) if (p(log[k])) return k;
      return -1;
    };
    const nextStatus = (i: number) =>
      cbs.find(
        ({ i: j, x }) => j > i && x.kind === 'status' && x.args[0] === 0,
      );
    const owes = (i: number, word: string, why: string) => {
      const n = nextStatus(i);
      const stop = Math.min(T, C);
      if (stop < Infinity && stepOf[stop] === stepOf[i] && (!n || n.i > stop))
        return;
      if (!n || stepOf[n.i] !== stepOf[i] || n.x.args[1] !== word)
        f.fail(
          'status',
          `${o.id}: ${why} at ${i}, and '${word}' was not told in its step`,
        );
    };
    for (const { i, x } of cbs) {
      if (o.dead !== null && i >= o.dead) break;
      if (x.kind === 'status' && x.args[0] === 0) {
        for (let k = 1; k < STATUS_LISTENERS; k++) {
          const ok = cbs.some(
            ({ i: j, x: y }) =>
              j > i &&
              stepOf[j] === stepOf[i] &&
              y.kind === 'status' &&
              y.args[0] === k &&
              y.args[1] === x.args[1] &&
              y.args[2] === x.args[2],
          );
          if (!ok)
            f.fail(
              'status',
              `${o.id}: listener ${k} did not hear '${x.args[1]}' (started at ${i})`,
            );
        }
        if (i > T || i > C) continue;
        const word = x.args[1] as string;
        const s = firstOfStep(i);
        const cause =
          word === 'live'
            ? (() => {
                const t = inStep(
                  s,
                  i,
                  (y) =>
                    y.k === 'cb' && y.shell === o.id && y.kind === 'transport',
                );
                return t >= 0 && actOf.get((log[t] as Cb).n) !== 'throw'
                  ? t
                  : -1;
              })()
            : word === 'reconnecting'
              ? inStep(
                  s,
                  i,
                  (y) =>
                    (y.k === 'cb' &&
                      y.shell === o.id &&
                      (y.kind === 'transport' || y.kind === 'send') &&
                      actOf.get(y.n) === 'throw') ||
                    (y.k === 'call' && y.shell === o.id && y.what === 'drop'),
                )
              : word === 'waiting'
                ? inStep(
                    s,
                    i,
                    (y) =>
                      y.k === 'lnot' &&
                      y.shell === o.id &&
                      o.bootReqs.has(y.req),
                  )
                : word === 'connecting'
                  ? inStep(
                      s,
                      i,
                      (y) =>
                        y.k === 'lgrant' &&
                        y.shell === o.id &&
                        queuedReq.has(y.req),
                    )
                  : -1;
        if (cause < 0)
          f.fail(
            'status',
            `${o.id}: told '${word}' at ${i} with nothing in its step that causes it`,
          );
      } else if (x.kind === 'transport' && i < T && i < C)
        owes(
          i,
          actOf.get(x.n) === 'throw' ? 'reconnecting' : 'live',
          'the transport factory was called',
        );
    }
    let owedTo = 0;
    let change: { i: number; x: Cb } | null = null;
    for (const { i, x } of cbs) {
      if (o.dead !== null && i >= o.dead) break;
      if (x.kind !== 'status') continue;
      if (change && stepOf[i] !== stepOf[change.i]) {
        owedTo = 0;
        change = null;
      }
      const k = x.args[0] as number;
      if (
        k !== owedTo ||
        (change &&
          (x.args[1] !== change.x.args[1] || x.args[2] !== change.x.args[2]))
      ) {
        f.fail(
          'status',
          `${o.id}: listener ${k} heard '${x.args[1]}' at ${i} out of turn: the next delivery owed is to listener ${owedTo}${change ? ` of '${change.x.args[1]}' (started at ${change.i})` : ', the first of a new change'}`,
        );
        break;
      }
      if (k === 0) change = { i, x };
      owedTo = (k + 1) % STATUS_LISTENERS;
      if (owedTo === 0) change = null;
    }
    let connected = false;
    log.forEach((x, i) => {
      if (o.dead !== null && i >= o.dead) return;
      if (x.k === 'cb' && x.shell === o.id && x.kind === 'transport')
        connected = actOf.get(x.n) !== 'throw';
      const drop = x.k === 'call' && x.shell === o.id && x.what === 'drop';
      const sendThrew =
        x.k === 'cb' &&
        x.shell === o.id &&
        x.kind === 'send' &&
        actOf.get(x.n) === 'throw';
      const wasConnected = connected;
      if (drop || sendThrew) connected = false;
      if (i >= T || i >= C) return;
      if (x.k === 'lnot' && x.shell === o.id && o.bootReqs.has(x.req))
        if (o.mode === 'queue') owes(i, 'waiting', 'its probe was refused');
      if (x.k === 'lgrant' && x.shell === o.id && queuedReq.has(x.req))
        owes(i, 'connecting', 'its queued request was granted');
      if (drop && wasConnected)
        owes(i, 'reconnecting', 'the connection dropped');
      if (sendThrew) owes(i, 'reconnecting', 'a send threw');
    });
    const st =
      o.kind === 'close' || o.kind === 'cleared' ? 'closed' : 'ejected';
    const why = o.kind === 'close' ? null : o.reason;
    let shown = 'connecting';
    let bad = false;
    log.forEach((x, i) => {
      if (bad || (o.dead !== null && i >= o.dead)) return;
      if (
        x.k === 'cb' &&
        x.shell === o.id &&
        x.kind === 'status' &&
        x.args[0] === 0
      )
        shown = String(x.args[1]);
      if (x.k !== 'seen' || x.shell !== o.id) return;
      const cb = log[i - 1] as Cb;
      const want =
        i > T
          ? { s: st, r: why }
          : clearingAt(o, i)
            ? { s: statusAt(o, o.clearAt as number), r: null }
            : { s: cb.kind === 'status' ? String(cb.args[1]) : shown, r: null };
      if (x.status !== want.s || x.reason !== want.r) {
        bad = true;
        f.fail(
          'status',
          `${o.id}: inside callback ${x.n} at ${i} the application read status ${x.status} '${x.reason}', the schedule says ${want.s} '${want.r}'`,
        );
      }
    });
  }
  /** The status word last delivered to a shell's first listener before `at`. */
  function statusAt(o: OShell, at: number): string {
    let s = 'connecting';
    for (let k = 0; k < at; k++) {
      const x = log[k];
      if (
        x.k === 'cb' &&
        x.shell === o.id &&
        x.kind === 'status' &&
        x.args[0] === 0
      )
        s = String(x.args[1]);
    }
    return s;
  }

  function lawStoring(o: OShell) {
    const handed = new Map<string, number>();
    log.forEach((x, k) => {
      if (x.k === 'j') {
        const key = x.w + ':' + x.e.inst;
        const r = o.journals.get(key);
        if (!r || r === 'fresh') return;
        if (x.e.k === 'record') handed.set(x.w + ':' + x.e.hid, k);
        if (x.e.k === 'settle') handed.delete(x.w + ':' + x.e.hid);
      } else if (
        x.k === 'probe' &&
        x.shell === o.id &&
        x.storing !== handed.size
      )
        f.fail(
          'storing',
          `${o.id}: storing is ${x.storing} at ${k}, ${handed.size} groups are in the journal's hands`,
        );
    });
  }

  function lawQueue() {
    if (!w.cfg.locks) return;
    let holder: number | null = null;
    let letting = false;
    let deathDue = false;
    const queued: number[] = [];
    const tabOf = new Map<number, string>();
    const probe = new Set<number>();
    const due = (k: number, why: string) => {
      const head = queued[0];
      const g = firstAfter(k, (y) => y.k === 'mgrant');
      if (
        g < 0 ||
        stepOf[g] !== stepOf[k] ||
        (log[g] as { req: number }).req !== head
      )
        f.fail(
          'queue',
          `request ${head} of ${tabOf.get(head)}: not granted ${why}`,
        );
    };
    log.forEach((x, k) => {
      if (x.k === 'step' && x.what === 'lock' && deathDue) {
        deathDue = false;
        if (holder === null && queued.length)
          due(k, "at the manager's first step after the holder's death");
      } else if (x.k === 'mreq') {
        tabOf.set(x.req, x.tab);
        if (x.ifAvailable) probe.add(x.req);
      } else if (x.k === 'mqueue') queued.push(x.req);
      else if (x.k === 'mgrant') {
        if (holder !== null)
          f.fail(
            'queue',
            `request ${x.req} granted at ${k} while request ${holder} held the lock${letting ? ', let go and not yet freed' : ''}`,
          );
        holder = x.req;
        letting = false;
        const at = queued.indexOf(x.req);
        if (at > 0)
          f.fail(
            'queue',
            `request ${x.req} granted at ${k} ahead of ${queued[0]}`,
          );
        if (at >= 0) queued.splice(at, 1);
      } else if (x.k === 'mrel' && x.req === holder) letting = true;
      else if (x.k === 'mfree' && x.req === holder) {
        holder = null;
        letting = false;
        if (x.death) deathDue = true;
        else if (queued.length) due(k, "in the step of the holder's freeing");
      } else if (x.k === 'mcancel') {
        const at = queued.indexOf(x.req);
        if (at >= 0) queued.splice(at, 1);
      } else if (x.k === 'mhear' && x.what === 'grant' && !probe.has(x.req)) {
        const g = firstAfter(
          k,
          (y) =>
            (y.k === 'lgrant' && y.m === x.req) ||
            (y.k === 'bback' && y.req === x.req),
        );
        if (g < 0 || stepOf[g] !== stepOf[k]) {
          f.fail(
            'queue',
            `request ${x.req} of ${x.tab}: heard granted at ${k}, and neither given to a waiter nor given back in that step`,
          );
          return;
        }
        const gx = log[g];
        if (gx.k !== 'lgrant') return;
        const o = os.get(gx.shell);
        if (!o || o.dead !== null || (o.T !== null && o.T < nextStep[g]))
          return;
        const d = firstAfter(
          g,
          (y) => y.k === 'del' && y.shell === gx.shell && y.phase === 'issue',
        );
        if (d < 0 || d > nextStep[g])
          f.fail(
            'queue',
            `${gx.shell}: given the lock at ${g}, and did not boot in that step`,
          );
      }
    });
    if (holder === null && queued.length)
      f.fail(
        'queue',
        `request ${queued[0]} of ${tabOf.get(queued[0])}: still queued at the end of the run behind a free lock`,
      );
    if (letting && atRest)
      f.fail(
        'queue',
        `request ${holder}: let go and never freed at the end of the run`,
      );
  }

  /**
   * The memory stores answer what was asked of them in the order it was asked, across every memory store
   * of the run. Asked: a call, from its issue to its answer; and an instance's next turn, from the first
   * write, compaction or clear it took with no call of its own out and no turn due (one it did not reject
   * at once) to its tick. An answer serves its call and a tick its turn; nothing is served while another
   * instance's call or turn, asked earlier, is open.
   */
  function lawMemory() {
    const calls = new Map<string, number>();
    const due = new Map<string, number>();
    const out = new Map<string, number>();
    const crashed = new Set<string>();
    let asked: { key: string; i: number; hid: string } | null = null;
    log.forEach((x, k) => {
      const a = asked;
      asked = null;
      if (a) {
        const e = x.k === 'j' ? x.e : null;
        const refused =
          e?.k === 'settle' &&
          !e.ok &&
          e.hid === a.hid &&
          `${x.k === 'j' ? x.w : -1}:${e.inst}` === a.key;
        if (!refused && !(out.get(a.key) ?? 0) && !due.has(a.key))
          due.set(a.key, a.i);
      }
      if (x.k !== 'j' || x.w === 0) return;
      const e = x.e;
      const key = `${x.w}:${e.inst}`;
      let served: { i: number; what: string } | null = null;
      if (e.k === 'issue') {
        calls.set(`${key}:${e.call}`, k);
        out.set(key, (out.get(key) ?? 0) + 1);
      } else if (e.k === 'answer') {
        const at = calls.get(`${key}:${e.call}`);
        calls.delete(`${key}:${e.call}`);
        out.set(key, (out.get(key) ?? 1) - 1);
        if (at !== undefined) served = { i: at, what: `call ${e.call}` };
      } else if (e.k === 'tick') {
        const at = due.get(key);
        due.delete(key);
        if (at !== undefined) served = { i: at, what: 'turn' };
      } else if (e.k === 'crash') {
        crashed.add(key);
        due.delete(key);
      } else if (
        (e.k === 'record' || e.k === 'compact' || e.k === 'clear') &&
        !crashed.has(key)
      )
        asked = { key, i: k, hid: e.hid };
      if (!served) return;
      const s = served;
      const older = [
        ...[...calls].map(([c, i]) => ({
          key: c.split(':').slice(0, 2).join(':'),
          i,
          what: `call ${c.split(':')[2]}`,
        })),
        ...[...due].map(([d, i]) => ({ key: d, i, what: 'turn' })),
      ].find((o) => o.key !== key && o.i < s.i);
      if (older)
        f.fail(
          'memory',
          `store ${x.w}: its ${s.what}, asked at ${s.i}, served at ${k} while store ${older.key.split(':')[0]}'s ${older.what}, asked at ${older.i}, is open`,
        );
    });
  }
  /** The manager judges requests in the order they were made: a probe granted exactly when nothing is held or queued; a queued request joins the queue at its judgment. */
  function lawOrder() {
    if (!w.cfg.locks) return;
    const unjudged: number[] = [];
    const probe = new Set<number>();
    const inQueue = new Set<number>();
    let held: number | null = null;
    log.forEach((x, k) => {
      if (x.k === 'mreq') {
        unjudged.push(x.req);
        if (x.ifAvailable) probe.add(x.req);
        return;
      }
      if (x.k === 'mcancel') {
        inQueue.delete(x.req);
        const at = unjudged.indexOf(x.req);
        if (at >= 0) unjudged.splice(at, 1);
        return;
      }
      if (x.k === 'mfree') {
        if (held === x.req) held = null;
        return;
      }
      if (x.k !== 'mgrant' && x.k !== 'mnot' && x.k !== 'mqueue') return;
      const first = unjudged.indexOf(x.req);
      if (first > 0)
        f.fail(
          'order',
          `request ${x.req} of ${x.tab} judged at ${k} before request ${unjudged[0]}, made earlier`,
        );
      if (first >= 0) unjudged.splice(first, 1);
      if (x.k === 'mqueue') inQueue.add(x.req);
      if (probe.has(x.req) && first >= 0) {
        const free = held === null && inQueue.size === 0;
        if (free !== (x.k === 'mgrant'))
          f.fail(
            'order',
            `probe ${x.req} of ${x.tab} judged ${x.k === 'mgrant' ? 'granted' : 'refused'} at ${k} with ${held === null ? 'no lock held' : `request ${held} holding`} and ${inQueue.size} queued`,
          );
      }
      if (x.k === 'mgrant') {
        held = x.req;
        inQueue.delete(x.req);
      }
    });
  }

  function lawWipes() {
    const fin = log
      .map((x) =>
        x.k === 'j' &&
        x.w === 0 &&
        x.e.k === 'settle' &&
        x.e.ok &&
        x.e.hid.startsWith('L')
          ? x.e
          : null,
      )
      .filter((x) => x !== null)
      .at(-1);
    if (!fin) return;
    const state = new Set((fin.value as Loaded).state);
    type B = {
      rank: number;
      inst: string;
      clear: boolean;
      recs: readonly unknown[];
      at: number;
    };
    const chain = new Map<number, B>();
    log.forEach((x, k) => {
      if (
        x.k !== 'j' ||
        x.w !== 0 ||
        x.e.k !== 'land' ||
        x.e.result !== 'stored' ||
        x.e.key !== LOG
      )
        return;
      const bs = (
        x.e.value as {
          batches: {
            seq: number;
            inst: string;
            clear?: boolean;
            records?: unknown[];
          }[];
        }
      ).batches;
      const b = bs[bs.length - 1];
      if (!chain.has(b.seq))
        chain.set(b.seq, {
          rank: b.seq,
          inst: b.inst,
          clear: b.clear === true,
          recs: b.records ?? [],
          at: k,
        });
    });
    const ranks = [...chain.keys()].sort((a, b) => a - b);
    for (const o of os.values()) {
      if (o.T === null) continue;
      const mine = new Set(
        [...o.journals.keys()]
          .filter((k) => k.startsWith('0:'))
          .map((k) => k.slice(2)),
      );
      for (const r of ranks) {
        const b = chain.get(r) as B;
        if (mine.has(b.inst) || b.at < o.T || b.clear) continue;
        if (b.recs.every((x) => state.has(x as Rec))) continue;
        const wiper = ranks.find((q) => q > r && chain.get(q)?.clear);
        const by = wiper === undefined ? undefined : chain.get(wiper);
        if (by && mine.has(by.inst))
          f.fail(
            'clear',
            `${o.id}: its clear at ${by.rank} wiped the batch at ${r} that ${b.inst} stored after it ended`,
          );
      }
    }
  }

  /** After a clear of the stored journal that resolved, every load begun afterwards holds nothing recorded before it: before the shell's clear batch that settled it landed (with none landed, before it resolved). */
  function lawClearedLoads() {
    const recAt = new Map<Rec, number>();
    const loads: { i: number; state: readonly Rec[] }[] = [];
    const begun = new Set<string>();
    log.forEach((x, k) => {
      if (x.k !== 'j' || x.w !== 0) return;
      const e = x.e;
      if (e.k === 'record')
        for (const r of e.records) if (!recAt.has(r)) recAt.set(r, k);
      if (e.k === 'seed') {
        const bs =
          (e.log.value as { batches?: { records?: Rec[] }[] }).batches ?? [];
        const st = (e.snap.value as { state?: Rec[] }).state ?? [];
        for (const r of [...bs.flatMap((b) => b.records ?? []), ...st])
          if (!recAt.has(r)) recAt.set(r, k);
      }
      if (e.k === 'load' && !begun.has(e.inst)) {
        begun.add(e.inst);
        const L = settles.get('0:L' + e.inst);
        if (L?.e.ok) loads.push({ i: k, state: (L.e.value as Loaded).state });
      }
    });
    for (const o of os.values()) {
      const mine = new Set(
        [...o.journals.keys()]
          .filter((k) => k.startsWith('0:'))
          .map((k) => k.slice(2)),
      );
      for (const c of o.clears) {
        const p = log.findIndex(
          (x) => x.k === 'psettle' && x.shell === o.id && x.id === c.id && x.ok,
        );
        if (p < 0 || !o.outbox) continue;
        const live = o.T === null || c.i <= o.T;
        if (live && !o.clearHid?.startsWith('0:')) continue;
        let cut = p;
        for (let k = 0; k < p; k++) {
          const x = log[k];
          if (
            x.k === 'j' &&
            x.w === 0 &&
            x.e.k === 'land' &&
            x.e.result === 'stored' &&
            x.e.key === LOG &&
            mine.has(x.e.inst) &&
            isClearValue(x.e.value)
          )
            cut = k;
        }
        const bad = loads
          .filter((l) => l.i > p)
          .flatMap((l) =>
            l.state
              .filter((r) => (recAt.get(r) ?? Infinity) < cut)
              .map((r) => ({ l, r })),
          )[0];
        if (bad)
          f.fail(
            'clear',
            `${o.id}: ${c.id} resolved at ${p}, and a load begun at ${bad.l.i} holds ${bad.r}, recorded at ${recAt.get(bad.r)} before the clear (${cut})`,
          );
      }
    }
  }

  /** The broker's laws, read from the log: its requests at the manager, its words to its users, the manager's judgments and the page's hearings. */
  function lawBroker() {
    if (!w.cfg.locks) return;
    const tabOf = (sh: string) => os.get(sh)?.tab ?? '';
    const open = new Map<string, Set<number>>();
    const mreqs = new Map<number, Extract<SEv, { k: 'mreq' }>>();
    const lastReq = new Map<string, number>();
    const refusedHeard = new Map<number, number>();
    const holders = new Map<number, string>();
    const queuedOut = new Map<string, number>();
    const mQueued: number[] = [];
    let mHolder: number | null = null;
    const told = new Set<number>();
    const heardGrant = new Map<number, number>();
    const given = new Set<number>();
    const refusedJudged = new Set<number>();
    const mGranted = new Map<number, string>();
    const mLetGo = new Set<number>();
    const holderM = new Map<number, { m: number | null; at: number }>();
    const waiters = new Map<string, Map<string, number>>();
    const waitersOf = (t: string) => {
      const m = waiters.get(t) ?? new Map<string, number>();
      waiters.set(t, m);
      return m;
    };
    log.forEach((x, k) => {
      if (x.k === 'lreq' && !x.ifAvailable)
        waitersOf(x.tab).set(x.shell, x.req);
      if (x.k === 'lcancel' && waitersOf(tabOf(x.shell)).get(x.shell) === x.req)
        waitersOf(tabOf(x.shell)).delete(x.shell);
      if (x.k === 'kill') {
        waiters.delete(x.tab);
        open.delete(x.tab);
        queuedOut.delete(x.tab);
        for (const [n, sh] of holders)
          if (tabOf(sh) === x.tab) holders.delete(n);
      } else if (x.k === 'mreq') {
        const o = open.get(x.tab) ?? new Set<number>();
        open.set(x.tab, o);
        if (o.size)
          f.fail(
            'one',
            `${x.tab}: request ${x.req} sent at ${k} while its request ${[...o][0]} is unsettled at the manager`,
          );
        o.add(x.req);
        mreqs.set(x.req, x);
        if (!x.ifAvailable) {
          const p = lastReq.get(x.tab);
          const h = p === undefined ? undefined : refusedHeard.get(p);
          if (
            p === undefined ||
            !mreqs.get(p)?.ifAvailable ||
            h === undefined ||
            stepOf[h] !== stepOf[k]
          )
            f.fail(
              'probeFirst',
              `${x.tab}: queued request ${x.req} at ${k} is not the next act after a probe it heard refused`,
            );
          else {
            const between = log
              .slice(h + 1, k)
              .find(
                (y) =>
                  y.k === 'mreq' ||
                  y.k === 'lgrant' ||
                  y.k === 'bback' ||
                  y.k === 'mrel' ||
                  (y.k === 'lnot' &&
                    (y.shell !== mreqs.get(p)?.shell ||
                      y.req !== mreqs.get(p)?.ask)),
              );
            if (between)
              f.fail(
                'probeFirst',
                `${x.tab}: queued request ${x.req} at ${k} comes after the broker's ${between.k} that followed the refusal of ${p}`,
              );
          }
          if (waitersOf(x.tab).get(x.shell) !== x.ask)
            f.fail(
              'probeFirst',
              `${x.tab}: queued request ${x.req} sent at ${k} for ${x.shell}'s ask ${x.ask}, which is no live waiter of ${x.tab}${waitersOf(x.tab).size ? '' : ' (none waits)'}`,
            );
          queuedOut.set(x.tab, x.req);
        }
        lastReq.set(x.tab, x.req);
      } else if (x.k === 'mqueue') mQueued.push(x.req);
      else if (x.k === 'mnot') {
        refusedJudged.add(x.req);
        const hTab =
          mHolder === null ? null : (mreqs.get(mHolder)?.tab ?? null);
        const other =
          (hTab !== null && hTab !== x.tab) ||
          mQueued.some((q) => mreqs.get(q)?.tab !== x.tab);
        if (!other)
          f.fail(
            'notByItself',
            `${x.tab}: its probe ${x.req} was refused at ${k} with ${mHolder === null ? 'no lock held' : `the lock held by its own request ${mHolder}`} and no request of another tab queued`,
          );
      } else if (x.k === 'mgrant') {
        mHolder = x.req;
        mGranted.set(x.req, x.tab);
        const at = mQueued.indexOf(x.req);
        if (at >= 0) mQueued.splice(at, 1);
      } else if (x.k === 'mrel') {
        mLetGo.add(x.req);
        for (const [n, h] of holderM)
          if (h.m === x.req && !x.death)
            f.fail(
              'noDouble',
              `${holders.get(n)}: holds the lock by request ${x.req}, which its broker let go at ${k}`,
            );
      } else if (x.k === 'mfree') {
        if (x.death) open.get(x.tab)?.delete(x.req);
        if (mHolder === x.req) mHolder = null;
      } else if (x.k === 'mcancel') {
        open.get(x.tab)?.delete(x.req);
        const at = mQueued.indexOf(x.req);
        if (at >= 0) mQueued.splice(at, 1);
        if (queuedOut.get(x.tab) === x.req) queuedOut.delete(x.tab);
        if (!x.death)
          f.fail(
            'one',
            `${x.tab}: request ${x.req} cancelled at ${k}, not by the tab's death`,
          );
      } else if (x.k === 'mhear') {
        if (x.what !== 'grant') open.get(x.tab)?.delete(x.req);
        if (x.what === 'not') refusedHeard.set(x.req, k);
        if (x.what === 'grant') heardGrant.set(x.req, k);
        if (x.what === 'grant' && queuedOut.get(x.tab) === x.req)
          queuedOut.delete(x.tab);
      } else if (x.k === 'lgrant') {
        const h = x.m === null ? undefined : heardGrant.get(x.m);
        if (
          h === undefined ||
          stepOf[h] !== stepOf[k] ||
          given.has(x.m as number)
        )
          f.fail(
            'fresh',
            `${x.shell}: given the lock at ${k} by ${x.m === null ? 'no request' : `request ${x.m}`}, which was not heard granted in that step for it alone`,
          );
        if (x.m !== null) given.add(x.m);
        const r = x.m === null ? undefined : mreqs.get(x.m);
        const mine = !r
          ? false
          : r.ifAvailable
            ? r.shell === x.shell && r.ask === x.req
            : waitersOf(r.tab).get(x.shell) === x.req;
        if (!mine)
          f.fail(
            'fresh',
            `${x.shell}: given the lock at ${k} for its ask ${x.req} by request ${x.m}, ${r?.ifAvailable ? `a probe sent for ${r.shell}'s ask ${r.ask}` : r ? `a queued request of ${r.tab}, while it is no live waiter of that tab` : 'which is no request'}`,
          );
        if (waitersOf(tabOf(x.shell)).get(x.shell) === x.req)
          waitersOf(tabOf(x.shell)).delete(x.shell);
        for (const [n, sh] of holders)
          f.fail(
            'noDouble',
            `${x.shell}: given the lock at ${k} while ${sh} (ask ${n}) holds it`,
          );
        if (
          x.m === null ||
          mGranted.get(x.m) !== tabOf(x.shell) ||
          mLetGo.has(x.m)
        )
          f.fail(
            'noDouble',
            `${x.shell}: given the lock at ${k} by request ${x.m}, which the manager does not record as granted to ${tabOf(x.shell)} and held`,
          );
        holders.set(x.req, x.shell);
        holderM.set(x.req, { m: x.m, at: k });
      } else if (x.k === 'lrel') {
        holders.delete(x.req);
        holderM.delete(x.req);
      } else if (x.k === 'lnot') {
        const t = tabOf(x.shell);
        const liveHolder = [...holders].some(([n, sh]) => {
          const o = os.get(sh);
          const at = holderM.get(n)?.at ?? k;
          return (
            tabOf(sh) === t && !(o && o.T !== null && at < o.T && o.T <= k)
          );
        });
        if (x.local === 'held' && !liveHolder)
          f.fail(
            'local',
            `${x.shell}: told "not available" by its broker (held) at ${k} with no live user of ${t} holding the lock`,
          );
        else if (x.local === 'queued' && !queuedOut.has(t))
          f.fail(
            'local',
            `${x.shell}: told "not available" by its broker (queued) at ${k} with no queued request of ${t} out and not heard granted`,
          );
        else if (x.local !== null && x.local !== 'held' && x.local !== 'queued')
          f.fail(
            'local',
            `${x.shell}: told "not available" by its broker (${x.local}) at ${k} with no user of ${t} holding the lock and no queued request of ${t} out`,
          );
        if (x.local === null) {
          const r = x.m === null ? undefined : mreqs.get(x.m);
          if (
            !r ||
            !r.ifAvailable ||
            r.ask !== x.req ||
            r.shell !== x.shell ||
            told.has(r.req) ||
            !refusedJudged.has(r.req) ||
            refusedHeard.get(r.req) === undefined
          )
            f.fail(
              'fresh',
              `${x.shell}: told the manager's refusal at ${k} for its ask ${x.req}, which ${!r ? 'no request answers' : r.ask !== x.req || r.shell !== x.shell || !r.ifAvailable ? `request ${r.req} was not sent for` : told.has(r.req) ? `request ${r.req} answered already` : `request ${r.req} answers, judged ${refusedJudged.has(r.req) ? 'refused and not heard' : 'not refused'}`}`,
            );
          if (r) told.add(r.req);
        }
      }
    });
    lawOneTab();
    lawServed();
    lawHeard();
    lawAsked();
  }
  /** One tab: no ephemeral shell runs over memory and no clear after an ending is 'busy', but by the broker's answer beside a live holder. */
  function lawOneTab() {
    if (new Set(log.flatMap((x) => (x.k === 'mk' ? [x.tab] : []))).size !== 1)
      return;
    const noAt = (sh: string, at: number) => {
      for (let k = at; k >= 0 && stepOf[k] === stepOf[at]; k--) {
        const x = log[k];
        if (x.k === 'lnot' && x.shell === sh) return x;
      }
      return null;
    };
    log.forEach((x, k) => {
      if (x.k === 'lnot' && x.local !== 'held')
        f.fail(
          'notByItself',
          `${x.shell}: told "not available" (${x.local ?? "the manager's refusal"}) at ${k} in a run with one tab`,
        );
      if (x.k === 'psettle' && x.reason === 'busy') {
        const no = noAt(x.shell, k);
        if (no?.local !== 'held')
          f.fail(
            'notByItself',
            `${x.shell}: a clear after its ending was answered busy at ${k} in a run with one tab, ${no ? `told "not available" (${no.local ?? "the manager's refusal"})` : 'told nothing'}`,
          );
      }
      if (x.k === 'jopen' && x.w !== 0) {
        const o = os.get(x.shell);
        if (!o || o.mode !== 'ephemeral' || !o.outbox || o.fellBackAt !== null)
          return;
        const no = noAt(x.shell, k);
        if (no?.local !== 'held')
          f.fail(
            'notByItself',
            `${x.shell}: an ephemeral shell went over memory at ${k} in a run with one tab, ${no ? `told "not available" (${no.local ?? "the manager's refusal"})` : 'told nothing'}`,
          );
      }
    });
  }
  /** At rest, read from the log: every request of a live tab judged or cancelled, every judgment heard, every letting go freed, every settle heard (a freeing's, a refusal's). */
  function quietAtEnd(): boolean {
    const dead = new Set(log.flatMap((x) => (x.k === 'kill' ? [x.tab] : [])));
    const done = new Set<string>();
    for (const x of log) {
      if (x.k === 'mgrant' || x.k === 'mnot' || x.k === 'mqueue')
        done.add(`judged ${x.req}`);
      if (x.k === 'mcancel') done.add(`judged ${x.req}`);
      if (x.k === 'mhear') done.add(`${x.what} ${x.req}`);
      if (x.k === 'mfree') done.add(`free ${x.req}`);
    }
    return log.every(
      (x) =>
        !('tab' in x) ||
        dead.has(x.tab) ||
        (x.k === 'mreq'
          ? done.has(`judged ${x.req}`)
          : x.k === 'mgrant'
            ? done.has(`grant ${x.req}`)
            : x.k === 'mnot'
              ? done.has(`not ${x.req}`) && done.has(`settle ${x.req}`)
              : x.k === 'mrel'
                ? done.has(`free ${x.req}`)
                : x.k === 'mfree' && !x.death
                  ? done.has(`settle ${x.req}`)
                  : true),
    );
  }
  /** An ask is discharged only by an answer told to its user, its user's ending, or its tab's death; it waits only while its broker is probing or returning (a waiter: while it is not none), every wait ends at a hearing, and at rest nothing waits and no broker is probing or returning. */
  function lawServed() {
    const changes = new Map<string, { i: number; s: string }[]>();
    const dead = new Set<string>();
    const quiet = quietAtEnd();
    const refused = new Set<number>();
    log.forEach((x, k) => {
      if (x.k === 'kill') dead.add(x.tab);
      if (x.k === 'mnot') refused.add(x.req);
      const s =
        x.k === 'mreq'
          ? x.ifAvailable
            ? 'probing'
            : 'queued'
          : x.k === 'lgrant'
            ? 'held'
            : x.k === 'mhear' &&
                (x.what === 'not' ||
                  (x.what === 'settle' && !refused.has(x.req)))
              ? 'none'
              : x.k === 'bback' || x.k === 'mrel'
                ? 'returning'
                : x.k === 'mcancel' && !x.death
                  ? 'none'
                  : null;
      const tab =
        x.k === 'lgrant' ? os.get(x.shell)?.tab : 'tab' in x ? x.tab : null;
      if (s === null || !tab) return;
      const c = changes.get(tab) ?? [];
      changes.set(tab, c);
      c.push({ i: k, s });
    });
    const stateAt = (tab: string, k: number) => {
      const c = changes.get(tab) ?? [];
      for (let j = c.length - 1; j >= 0; j--) if (c[j].i <= k) return c[j].s;
      return 'none';
    };
    log.forEach((x, q) => {
      if (x.k !== 'lreq') return;
      const asker = x.ifAvailable;
      const d = firstAfter(
        q,
        (y) =>
          (y.k === 'lgrant' || y.k === 'lnot' || y.k === 'lcancel') &&
          y.req === x.req &&
          y.shell === x.shell,
      );
      const o = os.get(x.shell);
      const gone = (k: number) =>
        o?.dead !== null && o?.dead !== undefined && o.dead <= k;
      const what = asker ? 'ask' : 'wait';
      if (d < 0) {
        const s = stateAt(x.tab, log.length);
        if (quiet && !gone(log.length) && (asker || s === 'none'))
          f.fail(
            'served',
            `${x.shell}: its ${what} ${x.req} at ${q} waits for ever (its broker ${s} at rest)`,
          );
      }
      const end = d < 0 ? log.length : d;
      if (d >= 0 && stepOf[d] === stepOf[q]) return;
      for (let k = q + 1; k < end; k++)
        if (log[k].k === 'step' && !gone(k)) {
          const s = stateAt(x.tab, k);
          if (asker ? s !== 'probing' && s !== 'returning' : s === 'none') {
            f.fail(
              'served',
              `${x.shell}: its ${what} ${x.req} at ${q} waits at ${k} while its broker is ${s}`,
            );
            return;
          }
        }
      if (d < 0 || log[d].k === 'lcancel') return;
      const ds = log
        .slice(0, d)
        .reverse()
        .find((y) => y.k === 'step');
      if (!(ds?.k === 'step' && ds.what.startsWith('hear')) && !gone(d))
        f.fail(
          'served',
          `${x.shell}: its ${what} ${x.req} at ${q} ended at ${d}, not at a hearing (${ds?.k === 'step' ? ds.what : '?'})`,
        );
    });
    if (quiet)
      for (const t of changes.keys()) {
        const s = stateAt(t, log.length);
        if (!dead.has(t) && (s === 'probing' || s === 'returning'))
          f.fail('served', `${t}: its broker is ${s} at rest`);
      }
    if (!quiet) return;
    const users = new Map<string, number>();
    const waits = new Map<string, string>();
    let mHeld: number | null = null;
    const mTab = new Map<number, string>();
    log.forEach((x) => {
      if (x.k === 'mreq') mTab.set(x.req, x.tab);
      if (x.k === 'mgrant') mHeld = x.req;
      if (x.k === 'mfree' && mHeld === x.req) mHeld = null;
      if (x.k === 'lgrant') users.set(`${x.shell} ${x.req}`, 1);
      if (x.k === 'lrel') users.delete(`${x.shell} ${x.req}`);
      if (x.k === 'lreq' && !x.ifAvailable)
        waits.set(`${x.shell} ${x.req}`, x.tab);
      if (x.k === 'lgrant' || x.k === 'lcancel')
        waits.delete(`${x.shell} ${x.req}`);
    });
    for (const [key, t] of waits) {
      const sh = key.split(' ')[0];
      if (dead.has(t) || (os.get(sh)?.dead ?? null) !== null) continue;
      const own = [...users.keys()].some((u) => {
        const o = os.get(u.split(' ')[0]);
        return o?.tab === t && o.dead === null;
      });
      const other = mHeld !== null && mTab.get(mHeld) !== t;
      if (!own && !other)
        f.fail(
          'served',
          `${sh}: waits at rest (its wait ${key.split(' ')[1]}) with no live user of ${t} and no other tab holding the lock`,
        );
    }
  }
  /** A tab's users are taken up in the order they asked: asks are decided in the order they were made, and a probe sent for a waiter, or a queued request's grant, goes to the live waiter that asked earliest, with no ask made before it still undecided. */
  function lawAsked() {
    if (!w.cfg.locks) return;
    type P = { seq: number; wait: boolean };
    const pending = new Map<string, Map<string, P>>();
    const of = (t: string) => {
      const m = pending.get(t) ?? new Map<string, P>();
      pending.set(t, m);
      return m;
    };
    const tabOf = (sh: string) => os.get(sh)?.tab ?? '';
    const lastAsk = new Map<string, number>();
    const mreqs = new Map<number, Extract<SEv, { k: 'mreq' }>>();
    const check = (
      t: string,
      key: string,
      k: number,
      how: string,
      all: boolean,
    ) => {
      const e = of(t).get(key);
      if (!e) return;
      for (const [o, p] of of(t))
        if (o !== key && p.seq < e.seq && (all || e.wait || !p.wait))
          return f.fail(
            'asked',
            `${key.split(' ')[0]}: ${how} at ${k} while ${o.split(' ')[0]} (${p.wait ? 'waiting' : 'its ask'} ${o.split(' ')[1]}), which asked earlier, ${p.wait ? 'waits' : 'is undecided'}`,
          );
    };
    log.forEach((x, k) => {
      if (x.k === 'kill') pending.delete(x.tab);
      else if (x.k === 'lreq') {
        if (x.ifAvailable) lastAsk.set(x.shell, k);
        of(x.tab).set(`${x.shell} ${x.req}`, {
          seq: x.ifAvailable ? k : (lastAsk.get(x.shell) ?? k),
          wait: !x.ifAvailable,
        });
      } else if (x.k === 'mreq') {
        mreqs.set(x.req, x);
        const key = `${x.shell} ${x.ask}`;
        check(x.tab, key, k, 'a request sent for it', true);
        if (!of(x.tab).get(key)?.wait) of(x.tab).delete(key);
      } else if (x.k === 'lgrant' || x.k === 'lnot' || x.k === 'lcancel') {
        const t = tabOf(x.shell);
        const key = `${x.shell} ${x.req}`;
        if (x.k !== 'lcancel')
          check(
            t,
            key,
            k,
            x.k === 'lgrant' ? 'given the lock' : 'told "not available"',
            false,
          );
        if (
          x.k === 'lgrant' &&
          x.m !== null &&
          mreqs.get(x.m)?.ifAvailable === false
        ) {
          const e = of(t).get(key);
          if (!e?.wait)
            f.fail(
              'asked',
              `${x.shell}: given the queued grant ${x.m} at ${k}, and it is no live waiter of ${t}`,
            );
        }
        of(t).delete(key);
      }
    });
  }
  /** Every hearing has its consequence in its step: a grant heard is given to a user or given back; a refusal heard is told to its asker while that ask is live. */
  function lawHeard() {
    if (!w.cfg.locks) return;
    const mreqs = new Map<number, Extract<SEv, { k: 'mreq' }>>();
    const asks = new Set<string>();
    const closed = new Set<string>();
    log.forEach((x, k) => {
      if (x.k === 'mreq') mreqs.set(x.req, x);
      else if (x.k === 'lreq' && x.ifAvailable) asks.add(`${x.shell} ${x.req}`);
      else if (x.k === 'lgrant' || x.k === 'lnot' || x.k === 'lcancel')
        closed.add(`${x.shell} ${x.req}`);
      else if (x.k === 'bback') {
        const g = firstAfter(k, (y) => y.k === 'mrel' && y.req === x.req);
        if (g < 0 || stepOf[g] !== stepOf[k])
          f.fail(
            'heard',
            `${x.tab}: request ${x.req} given back at ${k}, and not let go at the manager in that step`,
          );
      } else if (x.k === 'mhear' && x.what !== 'settle') {
        const r = mreqs.get(x.req);
        const ask = r ? `${r.shell} ${r.ask}` : '';
        const told =
          x.what === 'grant' ||
          (!!r && r.ifAvailable && asks.has(ask) && !closed.has(ask));
        if (!told) return;
        const g = firstAfter(k, (y) =>
          x.what === 'grant'
            ? (y.k === 'lgrant' && y.m === x.req) ||
              (y.k === 'bback' && y.req === x.req)
            : y.k === 'lnot' && y.m === x.req,
        );
        if (g < 0 || stepOf[g] !== stepOf[k])
          f.fail(
            'heard',
            `${x.tab}: request ${x.req} heard ${x.what === 'grant' ? 'granted' : 'refused'} at ${k}, and ${x.what === 'grant' ? 'neither given to a user nor given back' : `its live asker ${r?.shell} not told`} in that step`,
          );
      }
    });
  }
  function lawThrown() {
    const reports = new Map<number, number>();
    for (const x of log) {
      if (x.k === 'report') reports.set(x.n, (reports.get(x.n) ?? 0) + 1);
      if (x.k === 'escaped')
        f.fail(
          'throws',
          `the throw of callback ${x.n} escaped the shell's step`,
        );
    }
    for (const x of log)
      if (x.k === 'act' && x.act === 'throw' && (reports.get(x.n) ?? 0) !== 1)
        f.fail(
          'throws',
          `the throw of callback ${x.n} was reported ${reports.get(x.n) ?? 0} times`,
        );
  }
}

/** Law 3's twin: the same run with the application returning where it threw at status, eject and health callbacks. */
const TAME: readonly CbKind[] = ['status', 'eject', 'health'];
function normalized(w: SWorld, tamed: boolean): string[] {
  const out: string[] = [];
  const kinds = new Map<number, CbKind>();
  for (const x of w.log) if (x.k === 'cb') kinds.set(x.n, x.kind);
  for (const x of w.log) {
    if (
      x.k === 'report' ||
      x.k === 'reportFail' ||
      x.k === 'escaped' ||
      x.k === 'thrown'
    )
      continue;
    if (!tamed && x.k === 'act' && x.act === 'throw') {
      if (TAME.includes(kinds.get(x.n) as CbKind)) {
        out.push(JSON.stringify({ ...x, act: 'return' }));
        continue;
      }
    }
    out.push(JSON.stringify(x));
  }
  return out;
}
function twinDiff(a: SWorld, b: SWorld): string | null {
  const x = normalized(a, false);
  const y = normalized(b, true);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++)
    if (x[i] !== y[i])
      return `the run with throws differs from its twin at event ${i}: ${x[i].slice(0, 140)} against ${y[i].slice(0, 140)}`;
  return x.length === y.length
    ? null
    : `the run with throws has ${x.length} events, its twin ${y.length}`;
}

// =============================================================================================
// The sweeps.

type SweepName =
  | 'base'
  | 'nolock'
  | 'off'
  | 'orderly'
  | 'throws'
  | 'crash'
  | 'long'
  | 'again'
  | 'single'
  | 'beside'
  | 'line'
  | 'nobox';
const SWEEP_SEEDS: Readonly<Record<SweepName, number>> = {
  base: 180,
  nolock: 80,
  off: 60,
  orderly: 100,
  throws: 100,
  crash: 600,
  long: 40,
  again: 120,
  single: 80,
  beside: 100,
  line: 200,
  nobox: 120,
};
const sweepOpts = (
  name: SweepName,
  seed: number,
): { cfg: Partial<SCfg>; o: RunOpts } => {
  const trigger = seed % 3 === 1 ? 1 : seed % 3 === 2 ? 2 : null;
  const journal = { mutant: 'none' as const, fold: APPEND, trigger };
  const common: RunOpts = {
    steps: 70 + (seed % 41),
    unknown: 0.05,
    silent: 0.02,
    delSilent: 0.02,
    readFail: 0.03,
    kill: 0.015,
    adv: 0.25,
    clearOut: 2,
    closePending: 2,
    anyThrown: true,
    reporterFails: 0.3,
    other: 0.3,
  };
  switch (name) {
    case 'base':
      return {
        cfg: { journal },
        o: {
          ...common,
          tabs: 4,
          modes: ['queue', 'queue', 'ephemeral'],
          late: 0.4,
          lockW: 12,
          hearW: 14,
        },
      };
    case 'nolock':
      return { cfg: { journal, locks: false }, o: { ...common, tabs: 3 } };
    case 'off':
      return { cfg: { journal }, o: { ...common, tabs: 3, modes: ['off'] } };
    case 'orderly':
      return {
        cfg: { journal, orderly: true },
        o: {
          ...common,
          tabs: 3,
          modes: ['queue', 'ephemeral'],
          land: 0.5,
          lockW: 14,
          hearW: 20,
        },
      };
    case 'long':
      return {
        cfg: { journal },
        o: {
          ...common,
          steps: 220,
          tabs: 4,
          modes: ['queue', 'queue', 'ephemeral'],
          maxShells: 24,
          silent: 0.06,
          land: 0.6,
          answer: 0.6,
          read: 1,
          late: 0.2,
        },
      };
    case 'crash':
      return {
        cfg: { journal },
        o: {
          ...common,
          steps: 60,
          kill: 0,
          delSilent: 0,
          silent: 0,
          tabs: 3,
          killAt: seed % 60,
        },
      };
    case 'again':
      return {
        cfg: { journal },
        o: {
          ...common,
          tabs: 1 + (seed % 2),
          oneShellPerTab: true,
          closeW: 0.05,
          ejectW: 1.5,
          endedCloseW: 0.05,
          kill: 0.005,
          unknown: 0.12,
          silent: 0.08,
          clearAgain: 6,
          noOutbox: 0.3,
          late: 1,
          closePending: 0,
          acts: ['throw', 'clear', 'write', 'shell'],
        },
      };
    case 'beside':
      return {
        cfg: { journal },
        o: {
          ...common,
          tabs: 1,
          oneShellPerTab: true,
          closeW: 0.05,
          ejectW: 0.5,
          ejectOut: 6,
          endedCloseW: 0.05,
          kill: 0.005,
          clearBesideOut: 12,
          lateOwn: 0.03,
          closePending: 0,
          acts: ['throw', 'write', 'shell'],
        },
      };
    case 'single':
      return {
        cfg: { journal },
        o: {
          ...common,
          tabs: 1,
          modes: ['queue', 'ephemeral', 'off'],
          maxShells: 12,
          adv: 0.4,
          acts: ['throw', 'close', 'clear', 'write', 'shell', 'shell'],
          closeW: 1,
          ejectW: 1,
          kill: 0.005,
          transportClear: 0.15,
          clearingEject: 3,
          noOutbox: 0.25,
        },
      };
    case 'line':
      return {
        cfg: { journal },
        o: {
          ...common,
          tabs: 1 + (seed % 2),
          modes: ['queue', 'queue', 'queue', 'ephemeral'],
          maxShells: 14,
          adv: 0.6,
          acts: ['close', 'shell', 'shell', 'shell', 'clear', 'write'],
          closeW: 1,
          besideW: 2.5,
          askerCloseW: 5,
          hearW: 6,
          holderCloseW: 0.3,
          kill: 0.01,
        },
      };
    case 'nobox':
      return {
        cfg: { journal },
        o: {
          ...common,
          tabs: 1 + (seed % 2),
          modes: ['queue', 'ephemeral'],
          noOutbox: 0.7,
          maxShells: 12,
          adv: 0.4,
          acts: ['throw', 'close', 'clear', 'clear', 'write', 'shell', 'shell'],
          besideW: 1.5,
          ejectW: 1,
          closeW: 0.4,
          endedCloseW: 0.1,
          clearAgain: 3,
          transportClear: 0.1,
          kill: 0.01,
        },
      };
    case 'throws':
      return {
        cfg: { journal },
        o: {
          ...common,
          tabs: 3,
          adv: 0.5,
          acts: ['throw', 'throw', 'throw', 'close', 'clear', 'write', 'shell'],
          kill: 0,
        },
      };
  }
};
const seedOf = (name: SweepName, k: number) =>
  ({
    base: 1000,
    nolock: 5000,
    off: 7000,
    orderly: 9000,
    throws: 12000,
    crash: 20000,
    long: 30000,
    again: 40000,
    single: 50000,
    beside: 60000,
    line: 70000,
    nobox: 80000,
  })[name] + k;

type Sweep = {
  readonly runs: Run[];
  readonly red: Map<SLaw, number>;
  readonly first: Map<SLaw, string>;
};
function sweepOf(
  name: SweepName,
  mutant: ShellMutant = 'none',
  journalMutant?: string,
  seeds = SWEEP_SEEDS[name],
): Sweep {
  const runs: Run[] = [];
  const red = new Map<SLaw, number>();
  const first = new Map<SLaw, string>();
  for (let k = 0; k < seeds; k++) {
    const seed = seedOf(name, k);
    const { cfg, o } = sweepOpts(name, seed);
    const jcfg = {
      ...(cfg.journal ?? scfgOf().journal),
      ...(journalMutant ? { mutant: journalMutant as never } : {}),
    };
    const c = scfgOf(mutant, { ...cfg, journal: jcfg });
    const w = runShells(c, seed, o);
    const run = shellCheck(w);
    if (name === 'throws') {
      const twin = runShells(c, seed, {
        ...o,
        tame: ['throw'],
        tameKinds: TAME,
      });
      const d = twinDiff(w, twin);
      if (d) run.f.fail('throws', `seed ${seed}: ${d}`);
    }
    if (mutant === 'none' && !journalMutant) runs.push(run);
    for (const law of run.f.laws()) {
      red.set(law, (red.get(law) ?? 0) + 1);
      if (!first.has(law))
        first.set(law, `seed ${seed}: ${run.f.red.get(law)?.[0]}`);
    }
  }
  return { runs, red, first };
}
const cache = new Map<string, Sweep>();
const sweep = (
  name: SweepName,
  mutant: ShellMutant = 'none',
  journalMutant?: string,
) => {
  const key = `${name}/${mutant}/${journalMutant ?? ''}`;
  let s = cache.get(key);
  if (!s) cache.set(key, (s = sweepOf(name, mutant, journalMutant)));
  return s;
};
const ALL_SWEEPS: readonly SweepName[] = [
  'base',
  'nolock',
  'off',
  'orderly',
  'throws',
  'crash',
  'long',
  'again',
  'single',
  'beside',
  'line',
  'nobox',
];

describe('MODEL shell: every law over random schedules on the faithful model', () => {
  for (const name of ALL_SWEEPS)
    it(`${name}: ${SWEEP_SEEDS[name]} schedules, every law green`, () => {
      const s = sweep(name);
      expect([...s.first.values()]).toEqual([]);
    });
});

describe('MODEL shell: a clear that ends at its answer, over the orderly sweep (a regression)', () => {
  it("no shell ends 'moved' with a lock manager and an orderly store, and the sweep holds clears answered while another tab waits for the lock", () => {
    const s = sweep('orderly');
    expect(s.red.get('moved') ?? 0).toBe(0);
    expect(
      s.runs.filter(
        (r) => (shapesOf(r).get('a tab granted after a clear') ?? 0) > 0,
      ).length,
    ).toBeGreaterThan(0);
  });
});

// =============================================================================================
// Pinned schedules, built by hand step by step.

const mkW = (m: ShellMutant = 'none', more: Partial<SCfg> = {}) =>
  new SWorld(scfgOf(m, more));
/** The page hears every judgment not yet heard, in judgment order, each in a step of its own. */
const hearAll = (w: SWorld) => {
  for (let h = w.locks?.hearings[0]; h; h = w.locks?.hearings[0]) {
    const x = h;
    w.step(`hear ${x.what} ${x.r.req}`, () => w.locks?.hear(x));
  }
};
/** The manager frees a release let go before it, in a step of its own; the page then hears, in order. */
const freeStep = (w: SWorld) => {
  w.step('free', () => w.locks?.free());
  hearAll(w);
};
/** The manager's step; a release let go before it is freed first, so that a pin reads as with a manager that frees at once and is heard in order. */
const lockStep = (w: SWorld) => {
  if (w.locks?.freeDue()) freeStep(w);
  w.step('lock', () => w.locks?.step());
  hearAll(w);
};
const delOf = (w: SWorld, s: Shell) =>
  w.dels.find((d) => d.shell === s && !d.answered);
const del = (w: SWorld, s: Shell, ok = true) => {
  const d = delOf(w, s);
  if (d) w.step(`del ${d.id}`, () => w.answerDel(d, ok));
};
const getOf = (w: SWorld, s: Shell) =>
  w.durable.calls.find(
    (c) => c.kind === 'get' && !c.answered && c.inst === s.j?.id,
  );
const tick = (w: SWorld, s: Shell) => {
  const j = s.j;
  if (j && j.tickPending && !j.crashed)
    w.step(`tick ${j.id}`, () => w.durable.tick(j));
};
const read = (w: SWorld, s: Shell, fail = false) => {
  const c = getOf(w, s);
  if (c)
    w.step(`read ${c.id}`, () =>
      fail ? w.durable.failRead(c, 'io-read') : w.durable.read(c),
    );
};
const claimOf = (w: SWorld, s: Shell) =>
  w.durable.calls.find(
    (c) => c.kind !== 'get' && !c.answered && c.inst === s.j?.id,
  );
const land = (w: SWorld, c: Call | undefined) => {
  if (c) w.step(`land ${c.id}`, () => w.durable.land(c));
};
const answer = (w: SWorld, c: Call | undefined, a?: Answer) => {
  if (c)
    w.step(`answer ${c.id}`, () =>
      w.durable.answer(c, a ?? (c.landed as Answer)),
    );
};
const flush = (w: SWorld, s: Shell, a?: Answer) => {
  tick(w, s);
  const c = claimOf(w, s);
  if (!c) return;
  if (a !== 'unknown') land(w, c);
  answer(w, c, a);
};
const app = (
  w: SWorld,
  s: Shell,
  what: Parameters<SWorld['appCall']>[1],
  reason?: string,
) => {
  let id: string | null = null;
  w.step(
    `${what} ${s.id}`,
    () => void (id = w.appCall(s, what, 'schedule', reason ?? null)),
  );
  return id as string | null;
};
const mk = (w: SWorld, mode: Mode = 'queue', tab?: string) => {
  let s: Shell | null = null;
  const t = tab ?? w.tab();
  w.step(`mk ${t} ${mode}`, () => void (s = w.mkShell(t, mode)));
  return s as unknown as Shell;
};
/** Boot a shell to its start: the lock, the delete, both reads, the first record or the start step. */
const boot = (w: SWorld, s: Shell) => {
  if (w.locks && s.mode !== 'off') lockStep(w);
  del(w, s);
  read(w, s);
  tick(w, s);
  read(w, s);
  if (s.startPending) w.step(`start ${s.id}`, () => s.startStep());
  else flush(w, s);
};
/** Run everything out, in a fixed order, then the fresh load. */
const settleAll = (w: SWorld) => {
  for (let k = 0; k < 400; k++) {
    if (w.locks?.due() || w.locks?.freeDue() || w.locks?.hearDue()) {
      lockStep(w);
      continue;
    }
    const st = w.shells.find((s) => s.startPending && !s.dead);
    if (st) {
      w.step(`start ${st.id}`, () => st.startStep());
      continue;
    }
    const d = w.dels.find((x) => !x.answered && !x.silent && !x.shell.dead);
    if (d) {
      w.step(`del ${d.id}`, () => w.answerDel(d, true));
      continue;
    }
    const D = w.durable;
    const g = D.calls.find((c) => c.kind === 'get' && !c.answered);
    if (g) {
      w.step(`read ${g.id}`, () => D.read(g));
      continue;
    }
    const j = D.journals.find((x) => x.tickPending && !x.crashed);
    if (j) {
      w.step(`tick ${j.id}`, () => D.tick(j));
      continue;
    }
    const c = D.calls.find((x) => x.kind !== 'get' && !x.landed && !x.dropped);
    if (c) {
      land(w, c);
      continue;
    }
    const a = D.calls.find(
      (x) => x.kind !== 'get' && x.landed && !x.answered && !x.silent,
    );
    if (a) {
      answer(w, a);
      continue;
    }
    break;
  }
  return finalLoad(w);
};
const greenExcept = (w: SWorld, ...allowed: SLaw[]) => {
  const run = shellCheck(w);
  expect(
    run.f.text().filter((m) => !allowed.some((l) => m.startsWith(l + ':'))),
  ).toEqual([]);
  return run;
};
/** What a shell showed at the end of the last step, read from the log. */
const shown = (w: SWorld, s: Shell) => {
  const p = [...w.log]
    .reverse()
    .find(
      (x): x is Extract<SEv, { k: 'probe' }> =>
        x.k === 'probe' && x.shell === s.id,
    );
  return {
    status: p?.status,
    reason: p?.reason ?? null,
    storing: p?.storing,
    unreadable: p?.unreadable,
    acked: p?.acked,
    ended: p?.status === 'closed' || p?.status === 'ejected',
  };
};
/** The stored journal instance a shell opened first (the one it ran over), read from the log. */
const instOf = (w: SWorld, s: Shell) =>
  w.log.find(
    (x): x is Extract<SEv, { k: 'jopen' }> =>
      x.k === 'jopen' && x.shell === s.id && x.w === 0,
  )?.inst;
const memoryOf = (w: SWorld, s: Shell) =>
  w.log.some((x) => x.k === 'jopen' && x.shell === s.id && x.w !== 0);
const startedOf = (w: SWorld, s: Shell) =>
  w.log.some((x) => x.k === 'cb' && x.shell === s.id && x.kind === 'transport');
const clearingOf = (w: SWorld, s: Shell) =>
  !shown(w, s).ended &&
  w.log.some(
    (x) =>
      x.k === 'j' &&
      x.w === 0 &&
      x.e.k === 'clear' &&
      x.e.inst === instOf(w, s),
  );
const issueOf = (w: SWorld, call: number) => {
  const x = w.log.find(
    (y) => y.k === 'j' && y.w === 0 && y.e.k === 'issue' && y.e.call === call,
  );
  return x && x.k === 'j' && x.e.k === 'issue' ? x.e : undefined;
};
const landedAs = (w: SWorld, call: number) => {
  const x = w.log.find(
    (y) => y.k === 'j' && y.w === 0 && y.e.k === 'land' && y.e.call === call,
  );
  return x && x.k === 'j' && x.e.k === 'land' ? x.e.result : undefined;
};
const delIssued = (w: SWorld, s: Shell) =>
  w.log.some((x) => x.k === 'del' && x.shell === s.id && x.phase === 'issue');
/** A claim of the shell's own stored instance issued and not yet answered, read from the log. */
const claimOut = (w: SWorld, s: Shell) => {
  const inst = instOf(w, s);
  const answered = new Set<number>();
  for (const y of w.log)
    if (y.k === 'j' && y.w === 0 && y.e.k === 'answer') answered.add(y.e.call);
  return w.log.some(
    (x) =>
      x.k === 'j' &&
      x.w === 0 &&
      x.e.k === 'issue' &&
      x.e.kind !== 'get' &&
      x.e.inst === inst &&
      !answered.has(x.e.call),
  );
};
const psettled = (w: SWorld, id: string | null) =>
  w.log.find(
    (x): x is Extract<SEv, { k: 'psettle' }> =>
      x.k === 'psettle' && x.id === id,
  );
const lockEvents = (w: SWorld, s: Shell) =>
  w.log
    .filter(
      (x) =>
        (x.k === 'lrel' || x.k === 'lcancel' || x.k === 'lgrant') &&
        x.shell === s.id,
    )
    .map((x) => x.k);
/** The step of the event that ended the shell, and of its lock's release. */
const sameStep = (w: SWorld, s: Shell, rel: 'lrel' | 'lcancel' = 'lrel') => {
  const run = shellCheck(w);
  const o = run.os.get(s.id) as OShell;
  const r = w.log.findIndex(
    (x, i) => i > (o.T ?? -1) && x.k === rel && x.shell === s.id,
  );
  const stepAt = (i: number) =>
    w.log.slice(0, i + 1).filter((x) => x.k === 'step').length;
  return o.T !== null && r > 0 && stepAt(r) === stepAt(o.T);
};
/** What the log holds of one shell in the step of the event at `from`, from that event on, in order. */
const trail = (w: SWorld, s: Shell, from: number) => {
  const mine = new Set(
    w.log.flatMap((x) =>
      x.k === 'jopen' && x.shell === s.id ? [x.w + ':' + x.inst] : [],
    ),
  );
  const batch = (v: unknown) => {
    const b = (v as { batches?: { clear?: true; records?: Rec[] }[] }).batches;
    const l = b?.at(-1);
    return l?.clear ? 'clear' : JSON.stringify(l?.records ?? null);
  };
  const out: string[] = [];
  for (let i = from; i < w.log.length; i++) {
    const x = w.log[i];
    if (x.k === 'step' && i > from) break;
    if (x.k === 'j' && mine.has(x.w + ':' + x.e.inst)) {
      const e = x.e;
      if (e.k === 'close') out.push('close ' + e.inst);
      else if (e.k === 'issue')
        out.push(
          `issue ${e.kind} ${e.key} ${e.rank}` +
            (e.kind === 'get' || e.key !== LOG ? '' : ' ' + batch(e.value)),
        );
      else if (e.k === 'settle')
        out.push(`settle ${e.hid} ${e.ok ? 'ok' : e.reason}`);
    } else if (
      (x.k === 'lrel' || x.k === 'lcancel' || x.k === 'lgrant') &&
      x.shell === s.id
    )
      out.push(x.k);
    else if (x.k === 'psettle' && x.shell === s.id)
      out.push(`psettle ${x.id} ${x.ok ? 'ok' : x.reason}`);
    else if (x.k === 'cb' && x.shell === s.id)
      out.push(`cb ${x.kind} ${JSON.stringify(x.args)}`);
    else if (x.k === 'call' && x.shell === s.id) out.push('call ' + x.what);
  }
  return out;
};
const lastCall = (w: SWorld, s: Shell, what: string) =>
  w.log.findLastIndex(
    (x) => x.k === 'call' && x.shell === s.id && x.what === what,
  );

/** A journal already holding records, so that the next shell has no first record to write. */
const seeded = (w: SWorld) => {
  const a = mk(w);
  boot(w, a);
  app(w, a, 'write');
  flush(w, a);
  app(w, a, 'close');
  return a;
};

type PinStage =
  | 'probe'
  | 'queued'
  | 'del'
  | 'load1'
  | 'load2'
  | 'born'
  | 'start'
  | 'live';
const STAGES: readonly PinStage[] = [
  'probe',
  'queued',
  'del',
  'load1',
  'load2',
  'born',
  'start',
  'live',
];
/** A shell brought to an await of its boot; the world, the shell, and a tab holding the lock when queued. */
function atStage(
  stage: PinStage,
  m: ShellMutant = 'none',
  more: Partial<SCfg> = {},
) {
  const w = mkW(m, more);
  if (stage === 'start') seeded(w);
  let holder: Shell | null = null;
  if (stage === 'queued') {
    holder = mk(w);
    boot(w, holder);
  }
  const s = mk(w);
  if (stage === 'probe') return { w, s, holder };
  lockStep(w);
  if (stage === 'queued' || stage === 'del') return { w, s, holder };
  del(w, s);
  if (stage === 'load1') return { w, s, holder };
  read(w, s);
  tick(w, s);
  if (stage === 'load2') return { w, s, holder };
  read(w, s);
  if (stage === 'born') {
    tick(w, s);
    return { w, s, holder };
  }
  if (stage === 'start') return { w, s, holder };
  flush(w, s);
  return { w, s, holder };
}

describe('MODEL shell: each ending at each await of the boot (table)', () => {
  for (const stage of STAGES)
    it(`a close at the await '${stage}': the release (or the cancellation) is in the close's step, a queued clear settles at once, a waiter ${stage.startsWith('load') ? "at the load's answer" : 'at once'}${stage === 'probe' || stage === 'queued' || stage === 'del' ? ', no journal is ever opened and no read issued' : ''}, every law holds`, () => {
      const { w, s, holder } = atStage(stage);
      const wt = app(w, s, 'whenAcked');
      const cl = stage === 'live' ? null : app(w, s, 'clear');
      app(w, s, 'close');
      if (stage !== 'probe')
        expect(sameStep(w, s, stage === 'queued' ? 'lcancel' : 'lrel')).toBe(
          true,
        );
      expect(!!psettled(w, wt)).toBe(!stage.startsWith('load'));
      if (cl)
        expect(psettled(w, cl)).toMatchObject({ ok: false, reason: 'closed' });
      if (holder) app(w, holder, 'close');
      settleAll(w);
      if (stage === 'probe') {
        expect(lockEvents(w, s)).toEqual(['lcancel']);
        expect(sameStep(w, s, 'lcancel')).toBe(true);
        expect(w.log.filter((x) => x.k === 'bback')).toHaveLength(1);
      }
      if (stage === 'probe' || stage === 'queued' || stage === 'del') {
        if (stage === 'del')
          expect(w.dels.some((d) => d.shell === s)).toBe(true);
        expect(w.log.some((x) => x.k === 'jopen' && x.shell === s.id)).toBe(
          false,
        );
        expect(
          w.log.some(
            (x) =>
              x.k === 'j' &&
              x.e.k === 'issue' &&
              w.ownerOf(x.w, x.e.inst) === s,
          ),
        ).toBe(false);
      }
      greenExcept(w);
    });
  for (const a of ['refused', 'unknown'] as const)
    it(`the first record ${a === 'refused' ? 'REFUSED (another writer took rank 1)' : 'answered UNKNOWN'}: a boot ending, the lock released in that step, ejected '${a === 'refused' ? 'moved' : 'storage'}'`, () => {
      const w = mkW('none', { locks: false });
      const s = mk(w, 'off');
      const other = mk(w, 'off');
      for (const x of [s, other]) {
        del(w, x);
        read(w, x);
        tick(w, x);
        read(w, x);
        tick(w, x);
      }
      if (a === 'refused') flush(w, other);
      const c = claimOf(w, s);
      if (a === 'refused') land(w, c);
      answer(w, c, a === 'refused' ? 'refused' : 'unknown');
      expect([shown(w, s).status, shown(w, s).reason]).toEqual([
        'ejected',
        a === 'refused' ? 'moved' : 'storage',
      ]);
      settleAll(w);
      greenExcept(w);
    });
  it('KNOWN DIFFERENCE from the real boot: an ephemeral shell closed in the step that issued its memory load answers from that load (nothing written: the waiter resolves); the real boot answers not clean while reading a memory journal', () => {
    const w = mkW();
    const holder = mk(w);
    boot(w, holder);
    const s = mk(w, 'ephemeral');
    const wt = app(w, s, 'whenAcked');
    w.step('lock', () => w.locks?.step());
    w.step('hear, then a close in the same task', () => {
      for (const h of [...(w.locks?.hearings ?? [])]) w.locks?.hear(h);
      w.appCall(s, 'close');
    });
    const op = w.log.findIndex(
      (x) => x.k === 'jopen' && x.shell === s.id && x.w > 0,
    );
    const end = closeOf(w, s);
    const loaded = w.log.findIndex(
      (x, i) =>
        i > end &&
        x.k === 'j' &&
        x.w > 0 &&
        x.e.k === 'settle' &&
        x.e.hid.startsWith('L'),
    );
    expect([op >= 0, op < end, loaded > end]).toEqual([true, true, true]);
    expect(psettled(w, wt)).toMatchObject({ ok: true });
    app(w, holder, 'close');
    settleAll(w);
    greenExcept(w);
  });
  for (const how of [
    'eject',
    'outdated',
    'clear',
    'refused',
    'unknown',
  ] as const)
    it(`live, ended by ${how}: the release is in the ending's step, the ending's notifications follow it, every law holds`, () => {
      const w = mkW();
      const s = mk(w);
      boot(w, s);
      if (how === 'refused') {
        const x = mk(w, 'off');
        boot(w, x);
        app(w, x, 'write');
        flush(w, x);
      }
      if (how === 'refused' || how === 'unknown') {
        app(w, s, 'write');
        flush(w, s, how === 'refused' ? undefined : 'unknown');
        expect([shown(w, s).status, shown(w, s).reason]).toEqual([
          'ejected',
          how === 'refused' ? 'moved' : 'storage',
        ]);
      } else if (how === 'eject') app(w, s, 'eject', 'kicked');
      else if (how === 'clear') {
        app(w, s, how);
        expect(shown(w, s).ended).toBe(false);
        flush(w, s);
      } else app(w, s, how);
      expect(sameStep(w, s)).toBe(true);
      settleAll(w);
      greenExcept(w);
    });
});

const clearAfter = (
  situation: 'nobody' | 'holds' | 'worked' | 'ownLate',
  m: ShellMutant = 'none',
  trigger: number | null = null,
) => {
  const w = mkW(m, { journal: { ...scfgOf().journal, trigger } });
  const a = mk(w);
  boot(w, a);
  app(w, a, 'write');
  tick(w, a);
  const late = claimOf(w, a);
  if (situation !== 'ownLate') {
    land(w, late);
    answer(w, late);
  }
  app(w, a, 'eject', 'kicked');
  if (situation === 'holds' || situation === 'worked') {
    const b = mk(w);
    boot(w, b);
    app(w, b, 'write');
    flush(w, b);
    if (situation === 'worked') app(w, b, 'close');
  }
  if (situation === 'ownLate') land(w, late);
  const id = app(w, a, 'clear');
  const fin = settleAll(w);
  return { w, a, id, fin };
};
const rankOnly = (m: ShellMutant = 'none') => {
  const w = mkW(m);
  const a = mk(w);
  boot(w, a);
  app(w, a, 'write');
  tick(w, a);
  answer(w, claimOf(w, a), 'unknown');
  const b = mk(w);
  boot(w, b);
  app(w, b, 'write');
  flush(w, b);
  app(w, b, 'close');
  const id = app(w, a, 'clear');
  settleAll(w);
  return { w, id };
};

describe('MODEL shell: pinned schedules', () => {
  for (const order of [
    'the late append lands before B reads',
    'B claims first',
  ] as const)
    it(`A closes with an append out, then B boots: ${order}; ${order.startsWith('the late') ? 'B loads it and goes on' : "A's late append is REFUSED and B goes on"}; nothing acknowledged is lost`, () => {
      const w = mkW();
      const a = mk(w);
      boot(w, a);
      const b = mk(w);
      app(w, a, 'write');
      tick(w, a);
      const late = claimOf(w, a);
      app(w, a, 'close');
      lockStep(w);
      if (order.startsWith('the late')) land(w, late);
      del(w, b);
      read(w, b);
      tick(w, b);
      read(w, b);
      app(w, b, 'write');
      if (b.startPending) w.step(`start ${b.id}`, () => b.startStep());
      flush(w, b);
      if (!order.startsWith('the late')) {
        land(w, late);
        expect(late && landedAs(w, late.id)).toBe('refused');
      }
      answer(w, late);
      const fin = settleAll(w);
      expect(shown(w, b).ended).toBe(false);
      expect(fin?.state.length).toBeGreaterThan(0);
      greenExcept(w);
    });
  it('a compaction the last landing would have started: A closes with an append out under the size trigger; when it lands no snapshot claim is issued by A', () => {
    const w = mkW('none', { journal: { ...scfgOf().journal, trigger: 1 } });
    const a = mk(w);
    boot(w, a);
    app(w, a, 'write');
    tick(w, a);
    const c = claimOf(w, a);
    app(w, a, 'close');
    land(w, c);
    answer(w, c);
    settleAll(w);
    const after = w.log.findIndex((x) => x.k === 'call' && x.what === 'close');
    expect(
      w.log.some(
        (x, i) =>
          i > after &&
          x.k === 'j' &&
          x.e.k === 'issue' &&
          x.e.inst === instOf(w, a),
      ),
    ).toBe(false);
    greenExcept(w);
  });
  it("an application listener calls clearOutbox() from inside an eject's notifications: it is a clear after the ending, through ifAvailable, and resolves when its batch is stored", () => {
    const w = mkW();
    const s = mk(w);
    boot(w, s);
    w.adv = (n, kind, sh) =>
      kind === 'eject' && sh === s ? 'clear' : 'return';
    app(w, s, 'eject', 'kicked');
    settleAll(w);
    const c = w.log.find((x) => x.k === 'call' && x.what === 'clear');
    expect(c && c.k === 'call' && psettled(w, c.id)).toMatchObject({
      ok: true,
    });
    greenExcept(w);
  });
  for (const at of ['a boot failure', 'a clear'] as const)
    it(`a throwing eject callback at ${at}: reported once, the lock released all the same`, () => {
      const w = mkW();
      const s = mk(w);
      w.adv = (n, kind) => (kind === 'eject' ? 'throw' : 'return');
      if (at === 'a clear') {
        boot(w, s);
        app(w, s, 'clear');
        expect(lockEvents(w, s)).toEqual(['lgrant']);
        flush(w, s);
      } else {
        lockStep(w);
        del(w, s);
        read(w, s);
        tick(w, s);
        read(w, s);
        tick(w, s);
        answer(w, claimOf(w, s), 'unknown');
      }
      expect(lockEvents(w, s)).toEqual(['lgrant', 'lrel']);
      expect(w.log.filter((x) => x.k === 'report')).toHaveLength(1);
      settleAll(w);
      greenExcept(w);
    });
  for (const kind of ['transport', 'send'] as const)
    it(`a throwing ${kind === 'transport' ? 'transport factory' : 'send'}: reported once, a lost connection ('reconnecting'), the shell live and holding its lock`, () => {
      const w = mkW();
      const s = mk(w);
      w.adv = (n, k) => (k === kind ? 'throw' : 'return');
      boot(w, s);
      if (kind === 'send') {
        app(w, s, 'write');
        flush(w, s);
      }
      expect([shown(w, s).status, shown(w, s).ended]).toEqual([
        'reconnecting',
        false,
      ]);
      expect(w.log.filter((x) => x.k === 'report')).toHaveLength(1);
      expect(lockEvents(w, s)).toEqual(['lgrant']);
      settleAll(w);
      greenExcept(w);
    });
  it('a store call that never answers: the shell stays live, storing stays at 1, a close still releases in its step', () => {
    const w = mkW();
    const s = mk(w);
    boot(w, s);
    app(w, s, 'write');
    tick(w, s);
    const c = claimOf(w, s) as Call;
    c.silent = true;
    land(w, c);
    for (let k = 0; k < 5; k++) lockStep(w);
    expect([shown(w, s).ended, shown(w, s).storing]).toEqual([false, 1]);
    app(w, s, 'close');
    expect(sameStep(w, s)).toBe(true);
    settleAll(w);
    greenExcept(w);
  });
  it("two tabs with no lock manager: one ends 'moved', the store keeps one chain", () => {
    const w = mkW('none', { locks: false });
    const a = mk(w, 'off');
    const b = mk(w, 'off');
    for (const x of [a, b]) {
      del(w, x);
      read(w, x);
      tick(w, x);
      read(w, x);
    }
    flush(w, a);
    flush(w, b);
    expect([shown(w, a).ended, shown(w, b).reason]).toEqual([false, 'moved']);
    settleAll(w);
    greenExcept(w);
  });
  const CLEAR_WANT = {
    nobody: 'resolved',
    holds: "'busy'",
    worked: "'moved'",
    ownLate: 'resolved',
  } as const;
  for (const sit of ['nobody', 'holds', 'worked', 'ownLate'] as const)
    it(`a clear after an eject when ${{ nobody: 'nobody else has the journal', holds: 'another tab holds the lock', worked: 'another tab worked and closed', ownLate: "only this shell's own last batch landed late" }[sit]}: ${CLEAR_WANT[sit]}`, () => {
      const { w, id, fin } = clearAfter(sit);
      const s = psettled(w, id);
      expect(s?.ok ? 'resolved' : `'${s?.reason}'`).toBe(CLEAR_WANT[sit]);
      if (sit === 'nobody' || sit === 'ownLate') expect(fin?.state).toEqual([]);
      greenExcept(w);
    });
  it("A's append answered UNKNOWN and never landed; B took that rank and closed; A's clear compares the whole tip token and rejects 'moved'", () => {
    const { w, id } = rankOnly();
    expect(psettled(w, id)).toMatchObject({ ok: false, reason: 'moved' });
    greenExcept(w);
  });
  it("a load over a tail above the trigger claims nothing; the compaction it noted goes out with the first write after the start, before its append; answered UNKNOWN: ejected 'storage', the lock released in that step", () => {
    const w = mkW('none', { journal: { ...scfgOf().journal, trigger: 1 } });
    seeded(w);
    const s = mk(w);
    lockStep(w);
    del(w, s);
    read(w, s);
    tick(w, s);
    read(w, s);
    tick(w, s);
    expect(claimOf(w, s)).toBeUndefined();
    expect(s.startPending).toBe(true);
    w.step(`start ${s.id}`, () => s.startStep());
    tick(w, s);
    expect(claimOf(w, s)).toBeUndefined();
    app(w, s, 'write');
    tick(w, s);
    const snap = claimOf(w, s);
    expect(snap && issueOf(w, snap.id)?.key).toBe('j:snap');
    answer(w, snap, 'unknown');
    expect([shown(w, s).status, shown(w, s).reason, startedOf(w, s)]).toEqual([
      'ejected',
      'storage',
      true,
    ]);
    expect(sameStep(w, s)).toBe(true);
    greenExcept(w);
  });
  it('a load over a tail above the trigger, then a close before any write: the instance makes no store call after its load, and every law holds', () => {
    const w = mkW('none', { journal: { ...scfgOf().journal, trigger: 1 } });
    seeded(w);
    const s = mk(w);
    boot(w, s);
    const inst = instOf(w, s);
    const loaded = w.log.findIndex(
      (x) =>
        x.k === 'j' &&
        x.w === 0 &&
        x.e.k === 'settle' &&
        x.e.inst === inst &&
        x.e.hid === 'L' + inst,
    );
    app(w, s, 'close');
    settleAll(w);
    expect(loaded).toBeGreaterThan(0);
    expect(issuesAfter(w, inst, loaded)).toEqual([]);
    greenExcept(w);
  });
  it('a tab killed while it holds the lock with an append out: the lock goes at the death, the queued tab is granted at the next step and boots, the late append lands REFUSED or STORED and every law holds', () => {
    const w = mkW();
    const a = mk(w);
    boot(w, a);
    const b = mk(w);
    lockStep(w);
    app(w, a, 'write');
    tick(w, a);
    const late = claimOf(w, a);
    w.step(`kill ${a.tab}`, () => w.kill(a.tab));
    lockStep(w);
    expect(delIssued(w, b)).toBe(true);
    boot(w, b);
    land(w, late);
    settleAll(w);
    expect(shown(w, b).ended).toBe(false);
    greenExcept(w);
  });
  it("exhausted: a chain at the journal's limit ends the shell ejected 'exhausted' at its next write, and the lock goes in that step", () => {
    const w = mkW('none', { journal: { ...scfgOf().journal, limit: 2 } });
    const s = mk(w);
    boot(w, s);
    app(w, s, 'write');
    flush(w, s);
    app(w, s, 'write');
    tick(w, s);
    expect([shown(w, s).status, shown(w, s).reason]).toEqual([
      'ejected',
      'exhausted',
    ]);
    expect(sameStep(w, s)).toBe(true);
    settleAll(w);
    greenExcept(w);
  });
});

// A regression: a clear with an append in flight while a second tab waits for the lock.
const clearWhileQueued = (m: ShellMutant = 'none') => {
  const w = mkW(m, { orderly: true });
  const a = mk(w);
  boot(w, a);
  const b = mk(w);
  app(w, a, 'write');
  tick(w, a);
  const inFlight = claimOf(w, a);
  land(w, inFlight);
  app(w, a, 'clear');
  lockStep(w);
  boot(w, b);
  answer(w, inFlight);
  tick(w, a);
  const clearBatch = claimOf(w, a);
  app(w, b, 'write');
  tick(w, b);
  land(w, clearBatch);
  const bc = claimOf(w, b);
  land(w, bc);
  answer(w, clearBatch);
  answer(w, bc);
  settleAll(w);
  return { w, a, b, clearBatch };
};
/** A live shell with an append in flight (landed unless told otherwise), then a clear. */
const clearing = (m: ShellMutant = 'none', more: Partial<SCfg> = {}) => {
  const w = mkW(m, more);
  const s = mk(w);
  boot(w, s);
  app(w, s, 'write');
  tick(w, s);
  const inFlight = claimOf(w, s) as Call;
  const wt = app(w, s, 'whenAcked');
  const id = app(w, s, 'clear');
  return { w, s, inFlight, wt, id };
};
const answerClear = (w: SWorld, s: Shell, a?: Answer) => {
  tick(w, s);
  const c = claimOf(w, s);
  if (a !== 'unknown') land(w, c);
  answer(w, c, a);
  return c;
};

describe('MODEL shell: a clear while running ends the shell at its answer', () => {
  it('a regression (law 5): A clears with an append in flight while B waits; A keeps the lock until its clear batch is answered; B is granted after that answer, loads the cleared journal and goes on', () => {
    const { w, a, b, clearBatch } = clearWhileQueued();
    const run = greenExcept(w);
    expect(run.moved).toEqual([]);
    expect(shown(w, b).ended).toBe(false);
    const ans = w.log.findIndex(
      (x) =>
        x.k === 'j' &&
        x.w === 0 &&
        x.e.k === 'answer' &&
        x.e.call === clearBatch?.id,
    );
    const grant = w.log.findIndex((x) => x.k === 'lgrant' && x.shell === b.id);
    expect(ans).toBeGreaterThan(0);
    expect(grant).toBeGreaterThan(ans);
    const bl = w.log.find(
      (x) =>
        x.k === 'j' &&
        x.w === 0 &&
        x.e.k === 'settle' &&
        x.e.hid === 'L' + instOf(w, b),
    );
    expect(
      bl && bl.k === 'j' && bl.e.k === 'settle' && bl.e.value,
    ).toMatchObject({
      tip: {
        rank: clearBatch && issueOf(w, clearBatch.id)?.rank,
        inst: instOf(w, a),
      },
    });
  });
  for (const a of ['stored', 'refused', 'unknown'] as const)
    it(`the clear batch answered ${a.toUpperCase()}: until then the shell is clearing (lock held, status unchanged, acked() false, waiters rejected 'cleared'); then it ends ${a === 'stored' ? "closed 'cleared' and the clear resolves" : a === 'refused' ? "ejected 'moved' and the clear rejects 'moved'" : "ejected 'storage' and the clear rejects 'storage'"}, the lock released in that step`, () => {
      const w = mkW('none', a === 'refused' ? { locks: false } : {});
      const s = mk(w, a === 'refused' ? 'off' : 'queue');
      boot(w, s);
      app(w, s, 'write');
      const wt = app(w, s, 'whenAcked');
      const id = app(w, s, 'clear');
      expect(psettled(w, wt)).toMatchObject({ ok: false, reason: 'cleared' });
      expect([
        shown(w, s).ended,
        shown(w, s).status,
        shown(w, s).acked,
      ]).toEqual([false, 'live', false]);
      expect(psettled(w, id)).toBeUndefined();
      if (a === 'refused') {
        const x = mk(w, 'off');
        boot(w, x);
        app(w, x, 'write');
        flush(w, x);
      }
      tick(w, s);
      expect([shown(w, s).ended, lockEvents(w, s)]).toEqual([
        false,
        a === 'refused' ? [] : ['lgrant'],
      ]);
      const c = claimOf(w, s);
      if (a !== 'unknown') land(w, c);
      answer(w, c, a);
      expect([shown(w, s).status, shown(w, s).reason]).toEqual(
        a === 'stored'
          ? ['closed', 'cleared']
          : ['ejected', a === 'refused' ? 'moved' : 'storage'],
      );
      expect(psettled(w, id)).toMatchObject(
        a === 'stored'
          ? { ok: true }
          : { ok: false, reason: a === 'refused' ? 'moved' : 'storage' },
      );
      if (a !== 'refused') expect(sameStep(w, s)).toBe(true);
      settleAll(w);
      greenExcept(w);
    });
  it('a store that never answers the call in its hands: the shell stays clearing, holding the lock, storing at 1, the clear pending; a close ends it at once and the clear rejects closed', () => {
    const { w, s, inFlight, id } = clearing();
    inFlight.silent = true;
    land(w, inFlight);
    for (let k = 0; k < 4; k++) lockStep(w);
    expect([
      shown(w, s).ended,
      clearingOf(w, s),
      shown(w, s).storing,
      lockEvents(w, s),
    ]).toEqual([false, true, 1, ['lgrant']]);
    expect(psettled(w, id)).toBeUndefined();
    app(w, s, 'close');
    expect(sameStep(w, s)).toBe(true);
    expect(psettled(w, id)).toMatchObject({ ok: false, reason: 'closed' });
    settleAll(w);
    greenExcept(w);
  });
  for (const when of [
    'before its clear batch is issued',
    "with its clear batch in the store's hands",
  ] as const)
    it(`a close during clearing ${when}: the shell ends 'closed' at once, the clear rejects 'closed', ${when.startsWith('before') ? 'the close hands the clear batch over inside its step, before the lock is let go, and a later load is empty when it lands' : 'the batch may still land and nobody is told'}`, () => {
      const { w, s, inFlight, id } = clearing();
      land(w, inFlight);
      answer(w, inFlight);
      if (!when.startsWith('before')) tick(w, s);
      expect(claimOut(w, s)).toBe(!when.startsWith('before'));
      app(w, s, 'close');
      expect([shown(w, s).status, shown(w, s).reason]).toEqual([
        'closed',
        null,
      ]);
      expect(sameStep(w, s)).toBe(true);
      expect(psettled(w, id)).toMatchObject({ ok: false, reason: 'closed' });
      if (when.startsWith('before'))
        expect(trail(w, s, lastCall(w, s, 'close'))).toEqual([
          'call close',
          'close w1',
          'issue claim j:log 3 clear',
          'settle x3 closed',
          'lrel',
          'psettle C2 closed',
          'cb status [0,"closed",null]',
          'cb status [1,"closed",null]',
        ]);
      const told = w.log.filter((x) => x.k === 'cb' && x.shell === s.id).length;
      const fin = settleAll(w);
      expect(w.log.filter((x) => x.k === 'cb' && x.shell === s.id).length).toBe(
        told,
      );
      expect(fin?.state).toEqual([]);
      greenExcept(w);
    });
  for (const how of ['eject', 'outdated'] as const)
    it(`${how === 'eject' ? 'an eject' : 'an outdated ending'} during clearing: the shell ends at once with its reason and the clear rejects with it`, () => {
      const { w, s, inFlight, id } = clearing();
      land(w, inFlight);
      app(w, s, how, 'kicked');
      expect([shown(w, s).status, shown(w, s).reason]).toEqual([
        'ejected',
        how === 'eject' ? 'kicked' : 'schema',
      ]);
      expect(psettled(w, id)).toMatchObject({
        ok: false,
        reason: how === 'eject' ? 'kicked' : 'schema',
      });
      expect(sameStep(w, s)).toBe(true);
      settleAll(w);
      greenExcept(w);
    });
  for (const at of [
    'with the call before it in flight',
    'with its clear batch in flight',
  ] as const)
    it(`a tab killed while clearing ${at}: the lock goes at the death, the waiting tab is granted at the next step and boots, and every law holds whether the batch lands or not`, () => {
      const { w, s, inFlight } = clearing();
      const b = mk(w);
      lockStep(w);
      land(w, inFlight);
      if (at.includes('clear batch')) {
        answer(w, inFlight);
        tick(w, s);
      }
      w.step(`kill ${s.tab}`, () => w.kill(s.tab));
      lockStep(w);
      expect(delIssued(w, b)).toBe(true);
      settleAll(w);
      expect(shown(w, b).ended).toBe(false);
      greenExcept(w);
    });
  it('a second clearOutbox() during clearing joins the first: one clear batch, both resolve at its answer', () => {
    const { w, s, inFlight, id } = clearing();
    const id2 = app(w, s, 'clear');
    land(w, inFlight);
    answer(w, inFlight);
    expect(psettled(w, id2)).toBeUndefined();
    answerClear(w, s);
    expect([psettled(w, id)?.ok, psettled(w, id2)?.ok]).toEqual([true, true]);
    expect(
      w.log.filter(
        (x) => x.k === 'j' && x.e.k === 'clear' && x.e.inst === instOf(w, s),
      ),
    ).toHaveLength(1);
    settleAll(w);
    greenExcept(w);
  });
});

describe('MODEL shell: a shell ended before its load settled answers from the load', () => {
  for (const stage of ['load1', 'load2'] as const)
    it(`a close ${stage === 'load1' ? 'with the first read out' : "between the load's two reads"}, a waiter open: the lock goes in the close's step, the reads finish, and then the waiter resolves (nothing held, nothing pending); acked() false until then and true after`, () => {
      const { w, s } = atStage(stage);
      const wt = app(w, s, 'whenAcked');
      app(w, s, 'close');
      expect(sameStep(w, s)).toBe(true);
      expect([psettled(w, wt), shown(w, s).acked]).toEqual([undefined, false]);
      read(w, s);
      if (stage === 'load1') {
        expect(psettled(w, wt)).toBeUndefined();
        tick(w, s);
        read(w, s);
      }
      expect(psettled(w, wt)).toMatchObject({ ok: true });
      expect(shown(w, s).acked).toBe(true);
      settleAll(w);
      greenExcept(w);
    });
  it("a write held before the close: the waiter rejects 'closed' at the load's answer", () => {
    const { w, s } = atStage('load2');
    app(w, s, 'write');
    const wt = app(w, s, 'whenAcked');
    app(w, s, 'close');
    read(w, s);
    expect(psettled(w, wt)).toMatchObject({ ok: false, reason: 'closed' });
    settleAll(w);
    greenExcept(w);
  });
  it("an unreadable journal: the waiter rejects 'closed' at the failed read, and no memory journal is opened", () => {
    const { w, s } = atStage('load2');
    const wt = app(w, s, 'whenAcked');
    app(w, s, 'close');
    read(w, s, true);
    expect(psettled(w, wt)).toMatchObject({ ok: false, reason: 'closed' });
    settleAll(w);
    greenExcept(w);
  });
  it('a read the store never answers leaves exactly the waiters pending; a whenAcked() asked after the close waits with them', () => {
    const { w, s } = atStage('load2');
    const wt = app(w, s, 'whenAcked');
    app(w, s, 'close');
    const wt2 = app(w, s, 'whenAcked');
    for (let k = 0; k < 3; k++) lockStep(w);
    expect([psettled(w, wt), psettled(w, wt2)]).toEqual([undefined, undefined]);
    greenExcept(w);
    read(w, s);
    expect([psettled(w, wt)?.ok, psettled(w, wt2)?.ok]).toEqual([true, true]);
    greenExcept(w);
  });
});

// The hunted edge schedules: each pinned, and each pin a kill row's evidence.

const instCall = (w: SWorld, inst: string | undefined, get: boolean) =>
  w.durable.calls.find(
    (c) =>
      c.inst === inst &&
      !c.answered &&
      (get ? c.kind === 'get' : c.kind !== 'get'),
  );
/** The fresh instance a clear after an ending opened (the newest stored journal of this shell that is not its own). */
const freshOf = (w: SWorld, s: Shell) =>
  [...w.log]
    .reverse()
    .find(
      (x): x is Extract<SEv, { k: 'jopen' }> =>
        x.k === 'jopen' &&
        x.shell === s.id &&
        x.w === 0 &&
        x.inst !== instOf(w, s),
    )?.inst;
/** Drive a fresh instance through its load to its clear batch issued; the batch. */
const freshToBatch = (w: SWorld, s: Shell) => {
  const f = freshOf(w, s);
  for (let k = 0; k < 2; k++) {
    const g = instCall(w, f, true);
    if (g) w.step(`read ${g.id}`, () => w.durable.read(g));
    const j = w.durable.journals.find((x) => x.id === f);
    if (j && j.tickPending) w.step(`tick ${j.id}`, () => w.durable.tick(j));
  }
  return instCall(w, f, false);
};
const ejectedWithWrite = (m: ShellMutant, more: Partial<SCfg> = {}) => {
  const w = mkW(m, more);
  const a = mk(w);
  boot(w, a);
  app(w, a, 'write');
  flush(w, a);
  app(w, a, 'eject', 'kicked');
  return { w, a };
};
/** A clear after an ending whose store never answers what it waits for (its probe, its fresh read, its clear batch); a tab queued; then a close. */
const clearAfterThenClose =
  (at: 'probe' | 'load' | 'batch') => (m: ShellMutant) => {
    const { w, a } = ejectedWithWrite(m);
    const id = app(w, a, 'clear');
    if (w.locks?.freeDue()) freeStep(w);
    const b = mk(w);
    if (at !== 'probe') {
      lockStep(w);
      if (at === 'batch') {
        const batch = freshToBatch(w, a) as Call;
        batch.silent = true;
        land(w, batch);
      }
      for (let k = 0; k < 3; k++) lockStep(w);
    }
    app(w, a, 'close');
    lockStep(w);
    if (w.locks?.freeDue()) freeStep(w);
    if (w.locks?.due()) lockStep(w);
    return { w, a, b, id };
  };
/** A 'queue' shell whose first read fails while a second tab waits for the lock. */
const fallback = (m: ShellMutant) => {
  const w = mkW(m);
  const a = mk(w);
  lockStep(w);
  del(w, a);
  const b = mk(w);
  lockStep(w);
  read(w, a, true);
  app(w, a, 'write');
  const wt = app(w, a, 'whenAcked');
  lockStep(w);
  const granted = delIssued(w, b);
  settleAll(w);
  return { w, a, b, wt, granted };
};
const clearAfterResolved = (m: ShellMutant) => {
  const { w, a } = ejectedWithWrite(m);
  const id = app(w, a, 'clear');
  lockStep(w);
  const batch = freshToBatch(w, a);
  land(w, batch);
  answer(w, batch);
  const wt = app(w, a, 'whenAcked');
  settleAll(w);
  return { w, a, id, wt };
};
const twoClearsAfter = (m: ShellMutant) => {
  const { w, a } = ejectedWithWrite(m);
  const id1 = app(w, a, 'clear');
  const id2 = app(w, a, 'clear');
  lockStep(w);
  const batch = freshToBatch(w, a);
  land(w, batch);
  answer(w, batch);
  settleAll(w);
  return { w, a, id1, id2 };
};
/** An audit seed, its adversary steered: a clear after the ending whose fresh load meets the shell's own late batch. */
const auditSeed = (
  name: 'base' | 'nolock',
  m: ShellMutant = 'none',
  seed = name === 'base' ? 1169 : 5048,
) => {
  const journal = {
    mutant: 'none' as const,
    fold: APPEND,
    trigger: seed % 2 ? 2 : null,
  };
  return runShells(scfgOf(m, { journal, locks: name === 'base' }), seed, {
    steps: 70 + (seed % 41),
    unknown: 0.05,
    silent: 0.02,
    delSilent: 0.02,
    readFail: 0.03,
    kill: 0.015,
    adv: 0.25,
    tabs: name === 'base' ? 4 : 3,
    modes: name === 'base' ? ['queue', 'queue', 'ephemeral'] : ['queue'],
    steer: name === 'base' ? 'waiting' : 'healthWhileClearing',
    skipBorn: true,
  });
};
const listenerActs = (act: 'clear' | 'close') => (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  w.adv = (n, kind, sh, args) =>
    sh === s && kind === 'status' && args?.[0] === 0 && args?.[1] === 'live'
      ? act
      : 'return';
  boot(w, s);
  settleAll(w);
  return { w, s };
};
const clearBeforeStart = (m: ShellMutant) => {
  const { w, s } = atStage('start', m);
  const id = app(w, s, 'clear');
  w.step(`start ${s.id}`, () => s.startStep());
  settleAll(w);
  return { w, s, id };
};
const liveWrite = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  boot(w, s);
  app(w, s, 'write');
  flush(w, s);
  settleAll(w);
  return w;
};
const droppedWrite = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  boot(w, s);
  app(w, s, 'drop');
  app(w, s, 'write');
  flush(w, s);
  settleAll(w);
  return w;
};
const reconnects = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  boot(w, s);
  app(w, s, 'drop');
  app(w, s, 'connect');
  settleAll(w);
  return w;
};
const throwingTransport = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  w.adv = (n, k) => (k === 'transport' ? 'throw' : 'return');
  boot(w, s);
  settleAll(w);
  return w;
};
const waitWhileClearing = (m: ShellMutant) => {
  const { w, s, inFlight } = clearing(m);
  app(w, s, 'whenAcked');
  land(w, inFlight);
  answer(w, inFlight);
  answerClear(w, s);
  settleAll(w);
  return w;
};
const delFails = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  lockStep(w);
  del(w, s, false);
  settleAll(w);
  return w;
};
const clearAfterClose = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  boot(w, s);
  app(w, s, 'close');
  app(w, s, 'clear');
  settleAll(w);
  return w;
};
const clearRefused = (m: ShellMutant) => {
  const w = mkW(m, { locks: false });
  const s = mk(w, 'off');
  boot(w, s);
  app(w, s, 'write');
  app(w, s, 'clear');
  const x = mk(w, 'off');
  boot(w, x);
  app(w, x, 'write');
  flush(w, x);
  answerClear(w, s);
  settleAll(w);
  return w;
};
const waitStored = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  boot(w, s);
  app(w, s, 'write');
  app(w, s, 'whenAcked');
  flush(w, s);
  settleAll(w);
  return w;
};
const heldAtStart = (m: ShellMutant) => {
  const { w, s } = atStage('start', m);
  app(w, s, 'write');
  app(w, s, 'whenAcked');
  w.step(`start ${s.id}`, () => s.startStep());
  settleAll(w);
  return w;
};
const writeAfterClose = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  boot(w, s);
  app(w, s, 'close');
  app(w, s, 'write');
  app(w, s, 'whenAcked');
  settleAll(w);
  return w;
};
/** A compaction a STORED append started, nobody waiting on it, answered UNKNOWN: an ending no promise carries. */
const snapUnknownLive = (m: ShellMutant) => {
  const w = mkW(m, { journal: { ...scfgOf().journal, trigger: 1 } });
  const s = mk(w);
  boot(w, s);
  app(w, s, 'write');
  flush(w, s);
  tick(w, s);
  const snap = claimOf(w, s);
  if (!snap || issueOf(w, snap.id)?.key !== 'j:snap')
    throw new Error('no snapshot claim after a stored append');
  answer(w, snap, 'unknown');
  settleAll(w);
  return w;
};
/** The first record answered UNKNOWN: a boot ending. */
const bornUnknown = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  lockStep(w);
  del(w, s);
  read(w, s);
  tick(w, s);
  read(w, s);
  flush(w, s, 'unknown');
  settleAll(w);
  return w;
};
const noLoadYet = (held: boolean) => (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  if (held) app(w, s, 'write');
  const wt = app(w, s, 'whenAcked');
  app(w, s, 'close');
  settleAll(w);
  return { w, s, wt };
};
/** Drive one stored instance through its two reads, then issue what it issues next; that call. */
const instToCall = (w: SWorld, inst: string | undefined) => {
  for (let k = 0; k < 2; k++) {
    const g = instCall(w, inst, true);
    if (g) w.step(`read ${g.id}`, () => w.durable.read(g));
    const j = w.durable.journals.find((x) => x.id === inst);
    if (j && j.tickPending) w.step(`tick ${j.id}`, () => w.durable.tick(j));
  }
  return instCall(w, inst, false);
};
/** Boot, store an application write, eject, clear after the ending, and answer what the fresh instance issues STORED. */
const clearAnsweredAfterEject = (m: ShellMutant) => {
  const { w, a } = ejectedWithWrite(m);
  const id = app(w, a, 'clear');
  lockStep(w);
  const c = freshToBatch(w, a);
  land(w, c);
  answer(w, c);
  settleAll(w);
  return { w, a, id };
};
/** A clear after an eject: its fresh instance's load and clear batch answered STORED; then any other stored instance the shell opened in that attempt is driven on. */
const clearThenOtherFresh = (m: ShellMutant) => {
  const { w, a } = ejectedWithWrite(m);
  const id = app(w, a, 'clear');
  lockStep(w);
  const opens = w.log.flatMap((x) =>
    x.k === 'jopen' && x.shell === a.id && x.w === 0 ? [x.inst] : [],
  );
  const c = instToCall(w, opens[1]);
  land(w, c);
  answer(w, c);
  const resolvedAt = w.log.length;
  if (opens[2]) instToCall(w, opens[2]);
  settleAll(w);
  return { w, a, id, opens, resolvedAt };
};
const cbsOfShell = (w: SWorld, s: Shell) =>
  w.log.filter(
    (x): x is Extract<SEv, { k: 'cb' }> => x.k === 'cb' && x.shell === s.id,
  );

describe('MODEL shell: the hunted edge schedules of clears, endings and listeners', () => {
  for (const at of ['probe', 'load', 'batch'] as const)
    it(`a clear after an ending ${{ probe: 'with its lock request not yet answered', load: 'whose fresh read is never answered', batch: 'whose clear batch is never answered' }[at]}, a tab queued: close() ends it, the clear rejects 'closed', the lock goes in the close's step (or at its grant), and the queued tab boots`, () => {
      const { w, a, b, id } = clearAfterThenClose(at)('none');
      expect(psettled(w, id)).toMatchObject({ ok: false, reason: 'closed' });
      const close = w.log.findIndex(
        (x, i) =>
          i > 0 && x.k === 'call' && x.what === 'close' && x.shell === a.id,
      );
      const rel = w.log.findIndex(
        (x, i) =>
          i > close &&
          x.k === (at === 'probe' ? 'lcancel' : 'lrel') &&
          x.shell === a.id,
      );
      expect(rel).toBeGreaterThan(close);
      expect(delIssued(w, b)).toBe(true);
      settleAll(w);
      expect(shown(w, b).ended).toBe(false);
      greenExcept(w);
    });
  it('a tab killed while its clear after an ending holds the lock: the lock goes at the death and the queued tab is granted', () => {
    const { w, a } = ejectedWithWrite('none');
    app(w, a, 'clear');
    const b = mk(w);
    lockStep(w);
    w.step(`kill ${a.tab}`, () => w.kill(a.tab));
    lockStep(w);
    expect(delIssued(w, b)).toBe(true);
    settleAll(w);
    greenExcept(w);
  });
  it("a 'queue' shell whose first read fails: the lock goes in that step, health tells outboxUnreadable before 'live', a waiter resolves over the memory journal, and the queued tab is granted and boots on the stored journal", () => {
    const { w, a, b, wt, granted } = fallback('none');
    expect([
      shown(w, a).status,
      memoryOf(w, a),
      shown(w, a).unreadable,
    ]).toEqual(['live', true, true]);
    expect(psettled(w, wt)).toMatchObject({ ok: true });
    const cbs = cbsOfShell(w, a);
    const flag = cbs.findIndex(
      (x) => x.kind === 'health' && x.args[1] === true,
    );
    const live = cbs.findIndex(
      (x) => x.kind === 'status' && x.args[1] === 'live',
    );
    expect(flag).toBeGreaterThanOrEqual(0);
    expect(flag).toBeLessThan(live);
    expect(lockEvents(w, a)).toEqual(['lgrant', 'lrel']);
    expect(granted).toBe(true);
    expect(shown(w, b).ended).toBe(false);
    greenExcept(w);
  });
  it("a clear after an ending resolved: acked() is false and a later whenAcked() rejects 'cleared'", () => {
    const { w, a, id, wt } = clearAfterResolved('none');
    expect(psettled(w, id)).toMatchObject({ ok: true });
    expect(shown(w, a).acked).toBe(false);
    expect(psettled(w, wt)).toMatchObject({ ok: false, reason: 'cleared' });
    greenExcept(w);
  });
  it("a live clear resolved: after the 'cleared' ending acked() is false and a whenAcked() rejects 'cleared'", () => {
    const w = clearAnswered('none');
    const s = w.shells[0];
    const wt = app(w, s, 'whenAcked');
    expect([shown(w, s).reason, shown(w, s).acked]).toEqual(['cleared', false]);
    expect(psettled(w, wt)).toMatchObject({ ok: false, reason: 'cleared' });
    greenExcept(w);
  });
  it('a second clearOutbox() after an ending joins the first while it is pending: one lock request, one clear batch, both resolve at its answer', () => {
    const { w, a, id1, id2 } = twoClearsAfter('none');
    expect([psettled(w, id1)?.ok, psettled(w, id2)?.ok]).toEqual([true, true]);
    const T = w.log.findIndex((x) => x.k === 'call' && x.what === 'eject');
    expect(
      w.log.filter((x, i) => i > T && x.k === 'lreq' && x.shell === a.id),
    ).toHaveLength(1);
    expect(
      w.log.filter(
        (x) => x.k === 'j' && x.e.k === 'clear' && x.e.inst === freshOf(w, a),
      ),
    ).toHaveLength(1);
    greenExcept(w);
  });
  it("without a lock, a clear after an ending cannot see a tab that only loaded: B 'off' loaded A's records, A's clear resolves, B stays live, and B ends 'moved' at its next write", () => {
    const { w, a } = ejectedWithWrite('none');
    const b = mk(w, 'off');
    boot(w, b);
    const id = app(w, a, 'clear');
    lockStep(w);
    const batch = freshToBatch(w, a);
    land(w, batch);
    answer(w, batch);
    expect(psettled(w, id)).toMatchObject({ ok: true });
    expect(shown(w, b).status).toBe('live');
    app(w, b, 'write');
    flush(w, b);
    expect([shown(w, b).status, shown(w, b).reason]).toEqual([
      'ejected',
      'moved',
    ]);
    settleAll(w);
    greenExcept(w);
  });
  for (const name of ['base', 'nolock'] as const)
    it(`${name} seed ${name === 'base' ? 1169 : 5048}, the adversary steered: a clear after an ending whose fresh load meets the shell's own late batch goes on; the store refuses its batch and it rejects 'moved'; every law holds`, () => {
      const w = auditSeed(name);
      const run = greenExcept(w);
      const hit = [...run.os.values()].some((o) =>
        o.clears.some((c) => {
          if (o.T === null || c.i < o.T) return false;
          const st = w.log.find(
            (x): x is Extract<SEv, { k: 'psettle' }> =>
              x.k === 'psettle' && x.id === c.id,
          );
          return st?.reason === 'moved';
        }),
      );
      expect(hit).toBe(true);
    });
  for (const held of [false, true])
    it(`an ending before any load was issued, ${held ? 'a write held' : 'nothing written'}: acked() ${!held}, the waiter ${held ? "rejects 'closed'" : 'resolves'}`, () => {
      const { w, s, wt } = noLoadYet(held)('none');
      expect(shown(w, s).acked).toBe(!held);
      expect(psettled(w, wt)).toMatchObject(
        held ? { ok: false, reason: 'closed' } : { ok: true },
      );
      greenExcept(w);
    });
  it("a listener that clears during the delivery of 'live': the listener after it still hears 'live'", () => {
    const { w, s } = listenerActs('clear')('none');
    const lives = cbsOfShell(w, s).filter(
      (x) => x.kind === 'status' && x.args[1] === 'live',
    );
    expect(lives.map((x) => x.args[0])).toEqual([0, 1]);
    greenExcept(w);
  });
  it("a listener that closes during the delivery of 'live': the listener after it hears 'live', then both hear 'closed', in order", () => {
    const { w, s } = listenerActs('close')('none');
    expect(
      cbsOfShell(w, s)
        .filter((x) => x.kind === 'status')
        .map((x) => `${x.args[0]} ${x.args[1]}`),
    ).toEqual(['0 live', '1 live', '0 closed', '1 closed']);
    greenExcept(w);
  });
  it("an eject: the status listeners in the order they were added, then the eject callback, all in the eject's step", () => {
    const w = liveThen('eject')('none');
    const s = w.shells[0];
    const e = w.log.findIndex((x) => x.k === 'call' && x.what === 'eject');
    const told = cbsOfShell(w, s).filter((x) => w.log.indexOf(x) > e);
    expect(told.map((x) => `${x.kind} ${x.args[0]}`)).toEqual([
      'status 0',
      'status 1',
      'eject kicked',
    ]);
    const stepAt = (i: number) =>
      w.log.slice(0, i + 1).filter((x) => x.k === 'step').length;
    expect(new Set(told.map((x) => stepAt(w.log.indexOf(x)))).size).toBe(1);
    expect(stepAt(w.log.indexOf(told[0]))).toBe(stepAt(e));
    greenExcept(w);
  });
  it("storing is read from the journal's own counts: inside the ending's first notification of a close with an append out it reads 0", () => {
    const w = mkW();
    const s = mk(w);
    boot(w, s);
    app(w, s, 'write');
    tick(w, s);
    expect(claimOut(w, s)).toBe(true);
    app(w, s, 'close');
    const close = w.log.findIndex((x) => x.k === 'call' && x.what === 'close');
    const seen = w.log.find(
      (x, i): x is Extract<SEv, { k: 'seen' }> =>
        i > close && x.k === 'seen' && x.shell === s.id,
    );
    expect([seen?.status, seen?.storing]).toEqual(['closed', 0]);
    settleAll(w);
    greenExcept(w);
  });
  it("a clear asked before the start begins the clearing in the start's step", () => {
    const { w, s } = clearBeforeStart('none');
    const start = w.log.findIndex(
      (x) => x.k === 'step' && x.what === `start ${s.id}`,
    );
    const cl = w.log.findIndex(
      (x) => x.k === 'j' && x.e.k === 'clear' && x.e.inst === instOf(w, s),
    );
    const nextStepAt = w.log.findIndex((x, i) => i > start && x.k === 'step');
    expect(cl).toBeGreaterThan(start);
    expect(nextStepAt < 0 || cl < nextStepAt).toBe(true);
    greenExcept(w);
  });
  it("a reconnect calls the transport factory before 'live'", () => {
    const w = reconnects('none');
    const s = w.shells[0];
    const c = w.log.findIndex((x) => x.k === 'call' && x.what === 'connect');
    const after = cbsOfShell(w, s).filter((x) => w.log.indexOf(x) > c);
    expect(after.map((x) => x.kind).slice(0, 2)).toEqual([
      'transport',
      'status',
    ]);
    expect(shown(w, s).status).toBe('live');
    greenExcept(w);
  });
  it('a write while disconnected is not sent; a send carries only records stored', () => {
    const w = droppedWrite('none');
    expect(w.log.some((x) => x.k === 'cb' && x.kind === 'send')).toBe(false);
    const w2 = liveWrite('none');
    expect(w2.log.some((x) => x.k === 'cb' && x.kind === 'send')).toBe(true);
    greenExcept(w);
    greenExcept(w2);
  });
});

// =============================================================================================
// What each ending hands over: the journal's close() issues, inside the ending's step, the one call an
// idle journal holds (the queued groups, or a clear batch not yet issued), before the lock is let go.

type HowEnd = 'close' | 'eject' | 'outdated';
const endBy = (w: SWorld, s: Shell, how: HowEnd) =>
  how === 'close'
    ? app(w, s, 'close')
    : how === 'eject'
      ? app(w, s, 'eject', 'kicked')
      : app(w, s, 'outdated');
const endOf = (w: SWorld, s: Shell) =>
  (shellCheck(w).os.get(s.id) as OShell).T ?? -1;
const handedOf = (w: SWorld, s: Shell) =>
  [...handedIn(w.log)].flatMap((i) => {
    const x = w.log[i];
    return x.k === 'j' && x.e.k === 'issue' && x.e.inst === instOf(w, s)
      ? [x.e]
      : [];
  });
const loadedState = (w: SWorld, s: Shell) => {
  const x = w.log.find(
    (y) =>
      y.k === 'j' &&
      y.w === 0 &&
      y.e.k === 'settle' &&
      y.e.hid === 'L' + instOf(w, s),
  );
  return x && x.k === 'j' && x.e.k === 'settle' && x.e.ok
    ? (x.e.value as Loaded).state
    : undefined;
};
const writtenBy = (w: SWorld, s: Shell) =>
  w.log.flatMap((x) =>
    x.k === 'call' && x.shell === s.id && x.what === 'write' ? x.records : [],
  );
/** A write, a waiter, then the ending before the journal's next step (the turn of the write). */
const endInWriteTurn = (how: HowEnd, jm?: string) => (m: ShellMutant) => {
  const w = mkW(
    m,
    jm ? { journal: { ...scfgOf().journal, mutant: jm as never } } : {},
  );
  const s = mk(w);
  boot(w, s);
  app(w, s, 'write');
  const wt = app(w, s, 'whenAcked');
  endBy(w, s, how);
  return { w, s, wt };
};

const handedLands = (jm: string) => (m: ShellMutant) => {
  const { w } = endInWriteTurn('close', jm === 'none' ? undefined : jm)(m);
  settleAll(w);
  return w;
};
const WAIT_REASON: Record<HowEnd, string> = {
  close: 'closed',
  eject: 'kicked',
  outdated: 'schema',
};
const appendOutThenWrite = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  boot(w, s);
  app(w, s, 'write');
  tick(w, s);
  const c = claimOf(w, s);
  app(w, s, 'write');
  app(w, s, 'close');
  return { w, s, c };
};
const besideSnapshot = (m: ShellMutant) => {
  const w = mkW(m, { journal: { ...scfgOf().journal, trigger: 1 } });
  const s = mk(w);
  boot(w, s);
  app(w, s, 'write');
  flush(w, s);
  tick(w, s);
  const snap = claimOf(w, s);
  app(w, s, 'write');
  app(w, s, 'close');
  return { w, s, snap };
};
const journalEnded = (how: 'moved' | 'storage' | 'exhausted') => {
  if (how === 'moved') {
    const w = new SWorld(scfgOf('none', { locks: false }));
    const a = mk(w, 'off');
    const s = mk(w, 'off');
    for (const x of [a, s]) {
      del(w, x);
      read(w, x);
      tick(w, x);
      read(w, x);
    }
    flush(w, a);
    flush(w, s);
    return { w, s };
  }
  const w = mkW(
    'none',
    how === 'exhausted' ? { journal: { ...scfgOf().journal, limit: 2 } } : {},
  );
  const s = mk(w);
  boot(w, s);
  app(w, s, 'write');
  if (how === 'exhausted') flush(w, s);
  else tick(w, s);
  const c = claimOf(w, s);
  app(w, s, 'write');
  if (how === 'exhausted') tick(w, s);
  else answer(w, c, 'unknown');
  return { w, s };
};
const endedDuringLoad = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  lockStep(w);
  del(w, s);
  read(w, s);
  tick(w, s);
  app(w, s, 'write');
  const wt = app(w, s, 'whenAcked');
  app(w, s, 'close');
  read(w, s);
  return { w, s, wt };
};
const callOf = (w: SWorld, id: number) =>
  w.durable.calls.find((c) => c.id === id);

describe('MODEL shell: what each ending hands over', () => {
  for (const how of ['close', 'eject', 'outdated'] as const)
    for (const tab of ['the same tab', 'another tab'] as const)
      it(`${how === 'close' ? 'a close' : how === 'eject' ? 'an eject' : 'an outdated ending'} before the journal's next step after a write on an idle shell: its append is issued inside the ending's step, before the lock is let go; acked() false, the waiter rejects '${WAIT_REASON[how]}'; it lands STORED, nothing is told and acked() stays false; the next shell over the key, in ${tab}, loads the write`, () => {
        const { w, s, wt } = endInWriteTurn(how)('none');
        const st = how === 'close' ? 'closed' : 'ejected';
        const why = how === 'close' ? null : WAIT_REASON[how];
        expect(trail(w, s, endOf(w, s))).toEqual([
          'call ' + how,
          'close w1',
          'issue claim j:log 2 [2]',
          'settle g2 closed',
          'lrel',
          `psettle W1 ${WAIT_REASON[how]}`,
          `cb status ${JSON.stringify([0, st, why])}`,
          `cb status ${JSON.stringify([1, st, why])}`,
          ...(how === 'close' ? [] : [`cb eject ${JSON.stringify([why])}`]),
        ]);
        const [h] = handedOf(w, s);
        expect([shown(w, s).acked, shown(w, s).storing]).toEqual([false, 0]);
        expect(psettled(w, wt)).toMatchObject({
          ok: false,
          reason: WAIT_REASON[how],
        });
        const told = cbsOfShell(w, s).length;
        land(w, callOf(w, h.call));
        answer(w, callOf(w, h.call));
        expect(landedAs(w, h.call)).toBe('stored');
        expect([shown(w, s).acked, shown(w, s).storing]).toEqual([false, 0]);
        expect(cbsOfShell(w, s).length).toBe(told);
        const n = mk(w, 'queue', tab === 'the same tab' ? s.tab : undefined);
        settleAll(w);
        expect(loadedState(w, n)).toEqual(
          expect.arrayContaining(writtenBy(w, s)),
        );
        expect(shown(w, n).ended).toBe(false);
        greenExcept(w);
      });
  it("a close while an append is in the store's hands with a write queued behind it: nothing is handed over, the queued group rejects 'closed', the append lands and the queued write is in no load", () => {
    const { w, s, c } = appendOutThenWrite('none');
    expect(handedOf(w, s)).toEqual([]);
    expect(trail(w, s, endOf(w, s))).toEqual([
      'call close',
      'close w1',
      'settle g2 closed',
      'settle g3 closed',
      'lrel',
      'cb status [0,"closed",null]',
      'cb status [1,"closed",null]',
    ]);
    land(w, c);
    answer(w, c);
    const fin = settleAll(w);
    const [first, second] = writtenBy(w, s);
    expect([fin?.state.includes(first), fin?.state.includes(second)]).toEqual([
      true,
      false,
    ]);
    greenExcept(w);
  });
  it("a close with the journal's own snapshot claim out and a write queued: the append of the write is handed over beside the claim, inside the close's step, before the lock is let go", () => {
    const { w, s, snap } = besideSnapshot('none');
    expect(issueOf(w, snap?.id ?? -1)?.key).toBe('j:snap');
    expect(trail(w, s, endOf(w, s))).toEqual([
      'call close',
      'close w1',
      'issue claim j:log 3 [3]',
      'settle g3 closed',
      'lrel',
      'cb status [0,"closed",null]',
      'cb status [1,"closed",null]',
    ]);
    const fin = settleAll(w);
    expect(fin?.state).toEqual(expect.arrayContaining(writtenBy(w, s)));
    greenExcept(w);
  });
  for (const how of ['moved', 'storage', 'exhausted'] as const)
    it(`an ending whose journal had already ended ('${how}'): nothing is handed over`, () => {
      const { w, s } = journalEnded(how);
      expect(shown(w, s).reason).toBe(how);
      expect(handedOf(w, s)).toEqual([]);
      expect(
        issuesAfter(w, instOf(w, s), endOf(w, s)).filter(
          (x) => x !== 'get j:log' && x !== 'get j:snap',
        ),
      ).toEqual([]);
      const told = [
        `cb status ${JSON.stringify([0, 'ejected', how])}`,
        `cb status ${JSON.stringify([1, 'ejected', how])}`,
        `cb eject ${JSON.stringify([how])}`,
      ];
      expect(trail(w, s, endOf(w, s))).toEqual(
        how === 'moved'
          ? ['settle g2 moved', 'close w2', ...told]
          : how === 'storage'
            ? ['settle g2 io4', 'settle g3 io4', 'close w1', 'lrel', ...told]
            : ['settle g3 exhausted', 'close w1', 'lrel', ...told],
      );
      settleAll(w);
      greenExcept(w);
    });
  it("a shell ended before its load settled, a write held: the journal is closed at the read's answer and hands nothing over (the write is held by the shell, never queued in the journal)", () => {
    const { w, s, wt } = endedDuringLoad('none');
    expect(handedOf(w, s)).toEqual([]);
    const at = w.log.findLastIndex(
      (x) => x.k === 'step' && x.what.startsWith('read'),
    );
    expect(trail(w, s, at)).toEqual([
      'settle Lw1 ok',
      'close w1',
      'psettle W1 closed',
    ]);
    expect(psettled(w, wt)).toMatchObject({ ok: false, reason: 'closed' });
    settleAll(w);
    greenExcept(w);
  });
  it('a handed-over append that never lands: nobody is told, acked() stays false, the next shell loads without it, every law holds', () => {
    const { w, s, wt } = endInWriteTurn('close')('none');
    const [h] = handedOf(w, s);
    const c = callOf(w, h.call);
    if (c) c.dropped = true;
    const told = cbsOfShell(w, s).length;
    const n = mk(w);
    settleAll(w);
    expect(landedAs(w, h.call)).toBeUndefined();
    expect(psettled(w, wt)).toMatchObject({ ok: false, reason: 'closed' });
    expect([shown(w, s).acked, cbsOfShell(w, s).length]).toEqual([false, told]);
    expect(loadedState(w, n)?.includes(writtenBy(w, s)[0])).toBe(false);
    greenExcept(w);
  });
  it("the next holder over a store that lands the handed-over append after its load: its first write is refused and it ends 'moved', which law 5 allows (its store is not orderly)", () => {
    const { w, s } = endInWriteTurn('close')('none');
    const [h] = handedOf(w, s);
    const n = mk(w);
    boot(w, n);
    expect(loadedState(w, n)?.includes(writtenBy(w, s)[0])).toBe(false);
    land(w, callOf(w, h.call));
    answer(w, callOf(w, h.call));
    app(w, n, 'write');
    flush(w, n);
    expect([shown(w, n).status, shown(w, n).reason]).toEqual([
      'ejected',
      'moved',
    ]);
    settleAll(w);
    greenExcept(w);
  });
});

// =============================================================================================
// The kills table: each mutant red on its named law, in a pin and above a minimum in the sweep it claims.

const closeAt = (stage: PinStage) => (m: ShellMutant) => {
  const { w, s, holder } = atStage(stage, m);
  app(w, s, 'whenAcked');
  app(w, s, 'close');
  if (holder) app(w, holder, 'close');
  settleAll(w);
  return w;
};
const liveThen =
  (how: 'eject' | 'ejectThenClose' | 'ejectQueued') => (m: ShellMutant) => {
    const w = mkW(m);
    const s = mk(w);
    boot(w, s);
    if (how === 'ejectQueued') {
      mk(w);
      lockStep(w);
    }
    app(w, s, 'eject', 'kicked');
    if (how === 'ejectThenClose') app(w, s, 'close');
    settleAll(w);
    return w;
  };
const closeWithAppendOut = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  boot(w, s);
  app(w, s, 'write');
  tick(w, s);
  const c = claimOf(w, s);
  app(w, s, 'close');
  land(w, c);
  answer(w, c);
  settleAll(w);
  return w;
};
const closeWaiting = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  boot(w, s);
  app(w, s, 'write');
  tick(w, s);
  app(w, s, 'whenAcked');
  app(w, s, 'close');
  settleAll(w);
  return w;
};
const throwingAt =
  (kind: CbKind, live: 'clear' | 'close') =>
  (m: ShellMutant, tame = false) => {
    const w = mkW(m);
    const s = mk(w);
    let thrown = false;
    w.adv = (n, k) => {
      if (tame || k !== kind || thrown) return 'return';
      thrown = true;
      return 'throw';
    };
    boot(w, s);
    app(w, s, live);
    settleAll(w);
    return w;
  };
const clearUnknown = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  boot(w, s);
  app(w, s, 'clear');
  tick(w, s);
  answer(w, claimOf(w, s), 'unknown');
  settleAll(w);
  return w;
};
const bootsBeside = (m: ShellMutant) => {
  const w = mkW(m, { orderly: true });
  const a = mk(w);
  boot(w, a);
  const b = mk(w);
  del(w, b);
  read(w, b);
  tick(w, b);
  read(w, b);
  if (b.startPending) w.step(`start ${b.id}`, () => b.startStep());
  app(w, a, 'write');
  flush(w, a);
  app(w, b, 'write');
  flush(w, b);
  settleAll(w);
  return w;
};
/** A load over a stored tail above the trigger, then a close before any write. */
const seededLoadClose = (m: ShellMutant, jm?: string) => {
  const w = mkW(m, {
    journal: {
      ...scfgOf().journal,
      trigger: 1,
      mutant: (jm ?? 'none') as never,
    },
  });
  seeded(w);
  const s = mk(w);
  boot(w, s);
  app(w, s, 'close');
  settleAll(w);
  return w;
};
const twoOff = (m: ShellMutant, jm?: string) => {
  const w = new SWorld(
    scfgOf(m, {
      locks: false,
      journal: { ...scfgOf().journal, mutant: (jm ?? 'none') as never },
    }),
  );
  const a = mk(w, 'off');
  const b = mk(w, 'off');
  for (const x of [a, b]) {
    del(w, x);
    read(w, x);
    tick(w, x);
    read(w, x);
  }
  flush(w, a);
  flush(w, b);
  settleAll(w);
  return w;
};

const clearAnswered = (m: ShellMutant) => {
  const { w, s, inFlight } = clearing(m);
  land(w, inFlight);
  answer(w, inFlight);
  answerClear(w, s);
  settleAll(w);
  return w;
};
const closeWhileClearing = (m: ShellMutant) => {
  const { w, s, inFlight } = clearing(m);
  land(w, inFlight);
  app(w, s, 'close');
  settleAll(w);
  return w;
};
const closeSeededLoad = (m: ShellMutant) => {
  const w = mkW(m, { journal: { ...scfgOf().journal, trigger: 1 } });
  seeded(w);
  const s = mk(w);
  lockStep(w);
  del(w, s);
  read(w, s);
  tick(w, s);
  app(w, s, 'whenAcked');
  app(w, s, 'close');
  settleAll(w);
  return w;
};

/** A clear after an eject, ended by a close at one point of its fresh instance's life. */
type FreshPoint = 'grant' | 'reads' | 'loaded' | 'batch';
const cancelFresh =
  (at: FreshPoint, trigger: number | null = 1) =>
  (m: ShellMutant) => {
    const w = mkW(m, { journal: { ...scfgOf().journal, trigger } });
    const a = mk(w);
    boot(w, a);
    app(w, a, 'write');
    flush(w, a);
    app(w, a, 'eject', 'kicked');
    const id = app(w, a, 'clear');
    let fresh: string | undefined;
    if (at !== 'grant') {
      lockStep(w);
      fresh = freshOf(w, a);
      const j = () => w.durable.journals.find((x) => x.id === fresh);
      const g = instCall(w, fresh, true);
      if (g) w.step(`read ${g.id}`, () => w.durable.read(g));
      if (at !== 'reads') {
        const t = j();
        if (t?.tickPending) w.step(`tick ${t.id}`, () => w.durable.tick(t));
        const g2 = instCall(w, fresh, true);
        if (g2) w.step(`read ${g2.id}`, () => w.durable.read(g2));
      }
      if (at === 'batch') {
        const t = j();
        if (t?.tickPending) w.step(`tick ${t.id}`, () => w.durable.tick(t));
      }
    }
    app(w, a, 'close');
    settleAll(w);
    return { w, a, id, fresh };
  };
/** Two clears after an eject, the second asked once the first has settled with this outcome; with or without another tab's batch between them. */
type FirstOutcome = 'stored' | 'refused' | 'unknown' | 'silentClosed';
const repeatClear =
  (first: FirstOutcome, other: boolean) => (m: ShellMutant) => {
    const w = mkW(m);
    const a = mk(w);
    boot(w, a);
    app(w, a, 'write');
    let late: Call | undefined;
    if (first === 'refused') {
      tick(w, a);
      late = claimOf(w, a);
    } else flush(w, a);
    app(w, a, 'eject', 'kicked');
    const id1 = app(w, a, 'clear');
    lockStep(w);
    const batch = freshToBatch(w, a) as Call;
    if (first === 'refused') land(w, late);
    if (first === 'silentClosed') batch.silent = true;
    land(w, batch);
    if (first === 'silentClosed') app(w, a, 'close');
    else answer(w, batch, first === 'unknown' ? 'unknown' : undefined);
    if (other) {
      const b = mk(w);
      boot(w, b);
      app(w, b, 'write');
      flush(w, b);
      app(w, b, 'close');
    }
    const id2 = app(w, a, 'clear');
    settleAll(w);
    return { w, a, id1, id2 };
  };
/** The shell's own last append is out and never answered (it landed); after an eject, a clear. */
const clearBesideOwnSilent = (m: ShellMutant) => {
  const w = mkW(m);
  const a = mk(w);
  boot(w, a);
  app(w, a, 'write');
  tick(w, a);
  const c = claimOf(w, a) as Call;
  c.silent = true;
  land(w, c);
  app(w, a, 'eject', 'kicked');
  const id = app(w, a, 'clear');
  settleAll(w);
  return { w, a, id };
};
const throwingSend = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  w.adv = (n, k) => (k === 'send' ? 'throw' : 'return');
  boot(w, s);
  app(w, s, 'write');
  flush(w, s);
  settleAll(w);
  return w;
};
/** The first status listener throws a value of this kind at a close; the reporter fails when `reporter` says so. */
const throwsValue =
  (what: Thrown, reporter = false) =>
  (m: ShellMutant, tame = false) => {
    const w = mkW(m);
    const s = mk(w);
    w.thrownAs = () => what;
    w.reporterFails = () => reporter;
    let thrown = false;
    w.adv = (n, k) => {
      if (tame || k !== 'status' || thrown) return 'return';
      thrown = true;
      return 'throw';
    };
    boot(w, s);
    app(w, s, 'close');
    settleAll(w);
    return w;
  };

// =============================================================================================
// The lock broker: each tab is one party to the lock manager.

/** The manager judges, and nobody hears it yet. */
const judge = (w: SWorld) => w.step('lock', () => w.locks?.step());
/** The manager frees a lock let go, and nobody hears it yet. */
const freeOnly = (w: SWorld) => w.step('free', () => w.locks?.free());
/** The page hears the first judgment not yet heard that matches. */
const hear = (w: SWorld, what?: 'grant' | 'not' | 'settle', req?: number) => {
  const h = w.locks?.hearings.find(
    (x) =>
      (what === undefined || x.what === what) &&
      (req === undefined || x.r.req === req),
  );
  if (h) w.step(`hear ${h.what} ${h.r.req}`, () => w.locks?.hear(h));
  return h;
};
/** The user of this shell's boot holds the lock now: given it, and not let go. */
const holds = (w: SWorld, s: Shell) => {
  let held = false;
  for (const x of w.log)
    if (x.k === 'lgrant' && x.shell === s.id) held = true;
    else if (x.k === 'lrel' && x.shell === s.id) held = false;
  return held;
};
const stepOfIndex = (w: SWorld, i: number) =>
  w.log.slice(0, i + 1).filter((x) => x.k === 'step').length;
const durableOf = (w: SWorld, s: Shell) =>
  w.log.some((x) => x.k === 'jopen' && x.shell === s.id && x.w === 0);
const mreqsOf = (w: SWorld, tab?: string) =>
  w.log.filter(
    (x): x is Extract<SEv, { k: 'mreq' }> =>
      x.k === 'mreq' && (tab === undefined || x.tab === tab),
  );
const lnotOf = (w: SWorld, s: Shell) =>
  w.log.filter(
    (x): x is Extract<SEv, { k: 'lnot' }> => x.k === 'lnot' && x.shell === s.id,
  );
/** D1: two ephemeral shells made in one tab before any hearing, the first closed. */
const d1 = (m: ShellMutant) => {
  const w = mkW(m);
  const a = mk(w, 'ephemeral');
  const b = mk(w, 'ephemeral', a.tab);
  app(w, a, 'close');
  settleAll(w);
  return { w, a, b };
};
/** D2: a clear after an eject with its probe out, an ephemeral shell made in its tab, then a close ends the clear. */
const d2 = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  boot(w, s);
  app(w, s, 'eject', 'kicked');
  freeStep(w);
  app(w, s, 'clear');
  const b = mk(w, 'ephemeral', s.tab);
  app(w, s, 'close');
  settleAll(w);
  return { w, a: s, b };
};
/** D3: one tab, two ended shells each clear after its ending; the first one's attempt is closed before any answer. */
const d3 = (m: ShellMutant) => {
  const w = mkW(m);
  const x = mk(w);
  boot(w, x);
  const y = mk(w, 'queue', x.tab);
  app(w, x, 'eject', 'kicked');
  freeStep(w);
  lockStep(w);
  boot(w, y);
  app(w, y, 'eject', 'kicked');
  freeStep(w);
  app(w, y, 'clear');
  const cx = app(w, x, 'clear');
  app(w, y, 'close');
  settleAll(w);
  return { w, a: y, b: x, cx };
};
/** D4: the holder's queued successor in the same tab ends inside its own grant, while the tab's clear waits; hearings in any order. */
const d4 = (m: ShellMutant) => {
  const w = mkW(m);
  const x = mk(w);
  boot(w, x);
  const y = mk(w, 'queue', x.tab);
  w.adv = (_n, kind, sh, args) =>
    kind === 'status' && sh === y && args?.[1] === 'connecting'
      ? 'close'
      : 'return';
  app(w, x, 'eject', 'kicked');
  const cx = app(w, x, 'clear');
  freeOnly(w);
  hear(w, 'settle');
  judge(w);
  hear(w, 'grant');
  freeOnly(w);
  hear(w, 'settle');
  settleAll(w);
  return { w, a: y, b: x, cx };
};
/** The excuse: an ephemeral shell made beside a live holder of its tab, the holder closed before any answer could come. */
const excuse = (m: ShellMutant) => {
  const w = mkW(m);
  const a = mk(w, 'ephemeral');
  boot(w, a);
  const b = mk(w, 'ephemeral', a.tab);
  app(w, a, 'close');
  judge(w);
  settleAll(w);
  return { w, a, b };
};
/** The first defect: a clear inside the eject callback; with or without another tab queued behind the shell. */
const clearInEject = (queued: boolean) => (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  boot(w, s);
  const other = queued ? mk(w) : null;
  if (other) lockStep(w);
  w.adv = (_n, kind, sh) => (kind === 'eject' && sh === s ? 'clear' : 'return');
  app(w, s, 'eject', 'kicked');
  w.adv = () => 'return';
  const ejectStep = w.stepN;
  settleAll(w);
  const call = w.log.find(
    (x): x is Extract<SEv, { k: 'call' }> =>
      x.k === 'call' && x.shell === s.id && x.what === 'clear',
  );
  return { w, s, other, id: call?.id ?? null, ejectStep };
};
/** A shell made, closed, and another made over the same key, all in one turn. */
const makeCloseMake = (mode: Mode) => (m: ShellMutant) => {
  const w = mkW(m);
  const t = w.tab();
  let a: Shell | null = null;
  let b: Shell | null = null;
  w.step(`mk close mk ${t} ${mode}`, () => {
    a = w.mkShell(t, mode);
    w.appCall(a, 'close');
    b = w.mkShell(t, mode);
  });
  settleAll(w);
  return { w, a: a as unknown as Shell, b: b as unknown as Shell };
};
/** A second shell beside a live one of its tab. */
const besideLiveOne = (mode: Mode) => (m: ShellMutant) => {
  const w = mkW(m);
  const a = mk(w, mode);
  boot(w, a);
  const b = mk(w, mode, a.tab);
  return { w, a, b };
};
/** Two 'queue' shells of one tab behind another tab; when the first lets go, a third tab may have queued first. */
const twoBehind = (third: boolean) => (m: ShellMutant) => {
  const w = mkW(m);
  const x = mk(w);
  boot(w, x);
  const q1 = mk(w);
  const q2 = mk(w, 'queue', q1.tab);
  lockStep(w);
  app(w, x, 'close');
  freeStep(w);
  boot(w, q1);
  const z = third ? mk(w) : null;
  if (z) lockStep(w);
  app(w, q1, 'close');
  freeStep(w);
  lockStep(w);
  return { w, x, q1, q2, z };
};
/** A waiter ends while its tab's queued request is out, and a new waiter takes its place. */
const waiterReplaced = (m: ShellMutant) => {
  const w = mkW(m);
  const x = mk(w);
  boot(w, x);
  const q1 = mk(w);
  lockStep(w);
  judge(w);
  app(w, q1, 'close');
  const q2 = mk(w, 'queue', q1.tab);
  app(w, x, 'close');
  freeStep(w);
  return { w, x, q1, q2 };
};
/** A probe out for P, B and C waiting; P ends; the grant is given back; B asks next and gets it; C is told at that change. */
const liveness = (m: ShellMutant) => {
  const w = mkW(m);
  const p = mk(w, 'ephemeral');
  const b = mk(w, 'ephemeral', p.tab);
  const c = mk(w, 'ephemeral', p.tab);
  app(w, p, 'close');
  judge(w);
  hear(w, 'grant');
  freeOnly(w);
  hear(w, 'settle');
  judge(w);
  hear(w, 'grant');
  return { w, p, b, c };
};
/** The accepted limit: another tab holds; our probe is refused; a 'queue' shell waits and ends; the other tab lets go; our queued request is granted and not yet heard; a new asker comes. */
const staleAnswer = (asker: 'ephemeral' | 'clear') => (m: ShellMutant) => {
  const w = mkW(m);
  const e = asker === 'clear' ? mk(w) : null;
  if (e) {
    boot(w, e);
    app(w, e, 'eject', 'kicked');
    freeStep(w);
  }
  const x = mk(w);
  boot(w, x);
  const t = e?.tab ?? w.tab();
  const q = mk(w, 'queue', t);
  lockStep(w);
  judge(w);
  app(w, q, 'close');
  app(w, x, 'close');
  freeOnly(w);
  hear(w, 'settle');
  let b: Shell | null = null;
  let id: string | null = null;
  if (e) id = app(w, e, 'clear');
  else b = mk(w, 'ephemeral', t);
  const answered = w.log.length;
  hear(w, 'grant');
  return { w, x, q, b, e, id, answered };
};

describe('MODEL shell: the lock broker, one party per tab', () => {
  it('two ephemeral shells made in one tab before any hearing, the first closed: the grant nobody wants is given back, the second asks after it settles, holds the lock and boots on the stored journal', () => {
    const { w, a, b } = d1('none');
    greenExcept(w);
    expect(holds(w, a)).toBe(false);
    expect(holds(w, b)).toBe(true);
    expect(durableOf(w, b) && !memoryOf(w, b)).toBe(true);
    expect(w.log.filter((x) => x.k === 'bback')).toHaveLength(1);
    expect(mreqsOf(w, a.tab).map((x) => x.shell)).toEqual([a.id, b.id]);
  });
  it('a clear after an eject with its probe out, an ephemeral shell made in its tab, a close ending the clear: the shell holds the lock and boots on the stored journal', () => {
    const { w, b } = d2('none');
    greenExcept(w);
    expect(holds(w, b)).toBe(true);
    expect(durableOf(w, b) && !memoryOf(w, b)).toBe(true);
  });
  it("two ended shells of one tab each clear after their ending, the first one's attempt closed before any answer: the second clear is granted and wipes", () => {
    const { w, cx } = d3('none');
    greenExcept(w);
    expect(psettled(w, cx)).toMatchObject({ ok: true });
  });
  it('the holder ejected and its clear asked, its successor in the same tab granted and closed inside that grant: the clear asks after the successor settles and wipes, whatever order the hearings take', () => {
    const { w, a, cx } = d4('none');
    greenExcept(w);
    expect(shown(w, a).status).toBe('closed');
    expect(psettled(w, cx)).toMatchObject({ ok: true });
  });
  it('an ephemeral shell made beside a live holder of its tab, the holder closed after: told "not available" by the broker at its ask, truthfully (a live user holds), with no request to the manager, and runs over memory', () => {
    const { w, a, b } = excuse('none');
    greenExcept(w);
    expect(lnotOf(w, b).map((x) => x.local)).toEqual(['held']);
    expect(mreqsOf(w).filter((x) => x.shell === b.id)).toEqual([]);
    expect(memoryOf(w, b)).toBe(true);
    expect(holds(w, a)).toBe(false);
  });
  it("a clear inside the eject callback, alone in the tab: it waits for the eject's release to settle, is granted, and wipes", () => {
    const { w, id } = clearInEject(false)('none');
    greenExcept(w);
    expect(psettled(w, id)).toMatchObject({ ok: true });
  });
  it("a clear inside the eject callback with another tab queued: the lock goes to that tab at the freeing, and the clear is 'busy', truthfully", () => {
    const { w, id, other } = clearInEject(true)('none');
    greenExcept(w);
    expect(psettled(w, id)).toMatchObject({ ok: false, reason: 'busy' });
    expect(other && durableOf(w, other)).toBe(true);
  });
  for (const mode of ['queue', 'ephemeral', 'off'] as const)
    it(`make, close, make in one turn, '${mode}': the second shell boots on the stored journal${mode === 'off' ? ' without a lock' : ' and holds the lock'}`, () => {
      const { w, a, b } = makeCloseMake(mode)('none');
      greenExcept(w);
      expect(durableOf(w, b) && !memoryOf(w, b)).toBe(true);
      expect(holds(w, b)).toBe(mode !== 'off');
      expect(holds(w, a)).toBe(false);
      if (mode === 'off') expect(mreqsOf(w)).toEqual([]);
    });
  for (const mode of ['queue', 'ephemeral', 'off'] as const)
    it(`a second shell beside a live one in one tab, '${mode}': ${mode === 'queue' ? "told 'not available' by the broker, it shows 'waiting'" : mode === 'ephemeral' ? 'told "not available" by the broker, it runs over memory' : 'no lock: it boots on the stored journal'}, with no request to the manager`, () => {
      const { w, b } = besideLiveOne(mode)('none');
      settleAll(w);
      greenExcept(w);
      expect(mreqsOf(w).filter((x) => x.shell === b.id)).toEqual([]);
      if (mode !== 'off')
        expect(lnotOf(w, b).map((x) => x.local)).toEqual(['held']);
      if (mode === 'queue')
        expect(statusArgs(w, b, 'waiting').length).toBeGreaterThan(0);
      if (mode === 'ephemeral') expect(memoryOf(w, b)).toBe(true);
      if (mode === 'off') expect(durableOf(w, b)).toBe(true);
    });
  for (const third of [false, true])
    it(`two 'queue' shells of one tab behind another tab: one queued request for both, the first waiter is granted, the second asks after it lets go${third ? ', is refused because a third tab queued first, and queues' : ', by a probe, and is granted'}`, () => {
      const { w, q1, q2, z } = twoBehind(third)('none');
      const mine = mreqsOf(w, q1.tab);
      expect(mine.filter((x) => !x.ifAvailable).map((x) => x.shell)).toEqual(
        third ? [q1.id, q2.id] : [q1.id],
      );
      expect(holds(w, q1)).toBe(false);
      expect(mine.at(-1)?.shell).toBe(q2.id);
      if (!third) expect(holds(w, q2)).toBe(true);
      else {
        expect(holds(w, q2)).toBe(false);
        expect(z && holds(w, z)).toBe(true);
      }
      settleAll(w);
      greenExcept(w);
    });
  it("a waiter that ends while its tab's queued request is out, and a new waiter in its place: the request stays, and the new waiter is given the grant", () => {
    const { w, q1, q2 } = waiterReplaced('none');
    expect(mreqsOf(w, q1.tab).filter((x) => !x.ifAvailable)).toHaveLength(1);
    expect(w.log.some((x) => x.k === 'mcancel')).toBe(false);
    expect(holds(w, q2)).toBe(true);
    settleAll(w);
    greenExcept(w);
  });
  it('a probe out for P, B and C waiting, P ends: the grant is given back, B asks next and holds the lock, and C is told "not available" by the broker in that step, not after B\'s whole life', () => {
    const { w, b, c } = liveness('none');
    expect(holds(w, b)).toBe(true);
    const given = w.log.findIndex((x) => x.k === 'lgrant' && x.shell === b.id);
    const no = w.log.findIndex((x) => x.k === 'lnot' && x.shell === c.id);
    expect(no).toBeGreaterThan(given);
    expect(stepOfIndex(w, no)).toBe(stepOfIndex(w, given));
    expect(lnotOf(w, c).map((x) => x.local)).toEqual(['held']);
    settleAll(w);
    greenExcept(w);
  });
  for (const asker of ['ephemeral', 'clear'] as const)
    it(`THE ACCEPTED LIMIT, the one stale answer (${asker === 'ephemeral' ? 'an ephemeral shell' : 'a clear after an ending'}): our queued request, which nobody wants any more, is granted and not yet heard when ${asker === 'ephemeral' ? 'a new ephemeral shell' : 'a clear'} asks; the broker answers "not available" from the manager's last word and ${asker === 'ephemeral' ? 'the shell runs over memory' : "the clear is 'busy'"}; the grant is then heard and given back. Asking the manager at that ask (what it holds) would find that grant on its way, and after it drained the answer would be "granted"`, () => {
      const { w, b, e, id, answered } = staleAnswer(asker)('none');
      const s = (b ?? e) as Shell;
      const no = lnotOf(w, s);
      expect(no.map((x) => x.local)).toEqual(['queued']);
      const judgedGrant = w.log.findIndex(
        (x) =>
          x.k === 'mgrant' &&
          w.log.some(
            (y) => y.k === 'mreq' && !y.ifAvailable && y.req === x.req,
          ),
      );
      expect(judgedGrant).toBeGreaterThan(-1);
      expect(judgedGrant).toBeLessThan(w.log.indexOf(no[0]));
      const back = w.log.findIndex((x) => x.k === 'bback');
      expect(back).toBeGreaterThan(answered);
      if (asker === 'ephemeral') expect(memoryOf(w, s)).toBe(true);
      else expect(psettled(w, id)).toMatchObject({ ok: false, reason: 'busy' });
      settleAll(w);
      greenExcept(w);
    });
});

const judgments = (w: SWorld) =>
  w.log.flatMap((x) =>
    x.k === 'mgrant' || x.k === 'mnot' || x.k === 'mqueue'
      ? [`${x.k} ${x.req}`]
      : [],
  );
/** X holds; B's probe is refused and not heard; X lets go and is freed; A probes; B hears and queues; the manager steps. */
const earlierProbe = (m: ShellMutant) => {
  const w = mkW(m);
  const x = mk(w);
  judge(w);
  hear(w, 'grant');
  const b = mk(w);
  judge(w);
  app(w, x, 'close');
  freeOnly(w);
  const a = mk(w);
  hear(w, 'not');
  judge(w);
  return { w, x, a, b };
};

describe('MODEL shell: the manager judges requests in the order they were made', () => {
  it("an earlier probe is judged before a later queued request: X holds; B's probe is refused and B has not heard; X lets go and is freed; A probes; B hears its refusal and queues; the manager's step grants A, and B's queued request joins the queue behind it", () => {
    const { w, a, b } = earlierProbe('none');
    expect(judgments(w)).toEqual([
      'mgrant 1',
      'mnot 2',
      'mgrant 3',
      'mqueue 4',
    ]);
    hear(w, 'grant', 3);
    expect(holds(w, a)).toBe(true);
    expect(lnotOf(w, b)).toHaveLength(1);
    settleAll(w);
    greenExcept(w);
  });
  it('the old manager, which puts a queued request in its queue when it is made, refuses A behind B and is red on the order', () => {
    const { w, a } = earlierProbe('queueAtMaking');
    expect(judgments(w)).toEqual([
      'mgrant 1',
      'mnot 2',
      'mqueue 4',
      'mnot 3',
      'mgrant 4',
    ]);
    expect(holds(w, a)).toBe(false);
    expect(shellCheck(w).f.red.get('order')?.[0]).toMatch(
      /^request 4 of t2 judged at \d+ before request 3, made earlier$/,
    );
  });
});

/** X holds; a 'queue' shell's probe is refused and heard, and its queued request goes out; the refused request's own settling is heard only then, or after the queued request is granted. */
const oldSettle = (late: boolean) => (m: ShellMutant) => {
  const w = mkW(m);
  const x = mk(w);
  boot(w, x);
  const q = mk(w);
  judge(w);
  hear(w, 'not');
  judge(w);
  if (late) {
    app(w, x, 'close');
    freeOnly(w);
    hear(w, 'grant');
  }
  hear(w, 'settle', 2);
  return { w, x, q };
};

describe('MODEL shell: a refused request settles too, heard later, in any order', () => {
  for (const late of [false, true])
    it(`the refused probe's settling heard ${late ? "after its tab's queued request was granted and given to the waiter" : "while its tab's queued request is out"}: it changes nothing at the broker`, () => {
      const { w, q } = oldSettle(late)('none');
      const h = w.log.findIndex(
        (x) => x.k === 'mhear' && x.what === 'settle' && x.req === 2,
      );
      expect(h).toBeGreaterThan(
        w.log.findIndex(
          (x) => x.k === 'mhear' && x.what === 'not' && x.req === 2,
        ),
      );
      expect(w.log.slice(h + 1).filter((x) => x.k === 'mreq')).toEqual([]);
      expect(holds(w, q)).toBe(late);
      settleAll(w);
      greenExcept(w);
    });
  it("an old refusal's settling that resets the broker's newer request sends a second request beside it: red on one", () => {
    const { w } = oldSettle(false)('oldSettleResets');
    expect(shellCheck(w).f.red.get('one')?.[0]).toMatch(
      /^t2: request 4 sent at \d+ while its request 3 is unsettled at the manager$/,
    );
  });
});

/** One ephemeral shell: its probe judged, the grant heard, everything played to rest. */
const oneShell = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w, 'ephemeral');
  judge(w);
  hear(w, 'grant');
  settleAll(w);
  return { w, s };
};

describe('MODEL shell: an ask is discharged only by an answer told to its user, and every hearing has its consequence in its step', () => {
  it("one ephemeral shell, its probe judged and its grant heard, played to rest: the shell is given the lock in the hearing's step and boots on the stored journal; nothing waits at rest", () => {
    const { w, s } = oneShell('none');
    const g = w.log.findIndex((x) => x.k === 'lgrant' && x.shell === s.id);
    const h = w.log.findIndex((x) => x.k === 'mhear' && x.what === 'grant');
    expect(h).toBeGreaterThan(-1);
    expect(stepOfIndex(w, g)).toBe(stepOfIndex(w, h));
    expect(durableOf(w, s)).toBe(true);
    greenExcept(w);
  });
  it("a probe's grant ignored strands the boot: the ask waits for ever and the broker is probing at rest, red on served and heard", () => {
    const { w, s } = oneShell('grantIgnored');
    expect(shown(w, s).status).toBe('connecting');
    const red = shellCheck(w).f.red;
    expect(red.get('served')?.[0]).toMatch(
      /^s1: its ask 1 at \d+ waits for ever \(its broker probing at rest\)$/,
    );
    expect(red.get('heard')?.[0]).toMatch(
      /^t1: request 1 heard granted at \d+, and neither given to a user nor given back in that step$/,
    );
  });
  it('a probe\'s grant treated as a refusal: the asker is told "not available" and the lock stays held, red on heard', () => {
    const { w, s } = oneShell('grantAsRefusal');
    expect(lnotOf(w, s)).toHaveLength(1);
    expect(shellCheck(w).f.red.get('heard')?.[0]).toMatch(
      /^t1: request 1 heard granted at \d+, and neither given to a user nor given back in that step$/,
    );
  });
});

/** H holds; two 'queue' shells of its tab wait; H closes and its release settles; the probe goes out for the first waiter, which closes before the grant is heard. */
const waiterProbeEnds = (m: ShellMutant) => {
  const w = mkW(m);
  const h = mk(w);
  boot(w, h);
  const w1 = mk(w, 'queue', h.tab);
  const w2 = mk(w, 'queue', h.tab);
  app(w, h, 'close');
  freeOnly(w);
  hear(w, 'settle');
  app(w, w1, 'close');
  judge(w);
  hear(w, 'grant');
  return { w, h, w1, w2 };
};

describe('MODEL shell: a grant goes only to the ask its request was sent for', () => {
  it('a probe sent for a waiter that ends before its grant is heard: the grant is given back, though another waiter lives, and that waiter is served by a probe of its own', () => {
    const { w, w1, w2 } = waiterProbeEnds('none');
    const p = mreqsOf(w).find((x) => x.ifAvailable && x.shell === w1.id);
    expect(p).toBeDefined();
    expect(w.log.some((x) => x.k === 'bback' && x.req === p?.req)).toBe(true);
    expect(holds(w, w2)).toBe(false);
    settleAll(w);
    expect(holds(w, w2)).toBe(true);
    expect(mreqsOf(w).find((x) => x.shell === w2.id)?.ifAvailable).toBe(true);
    greenExcept(w);
  });
  for (const m of ['probeGrantToWaiter', 'probeGrantHandedOn'] as const)
    it(`${m === 'probeGrantToWaiter' ? "a probe's grant given to the first live waiter" : "a probe's grant whose asker ended handed to the first live user"}: red on fresh`, () => {
      const { w, w2 } = waiterProbeEnds(m);
      expect(holds(w, w2)).toBe(true);
      expect(shellCheck(w).f.red.get('fresh')?.[0]).toMatch(
        /^s3: given the lock at \d+ for its ask \d+ by request \d+, a probe sent for s2's ask \d+$/,
      );
    });
});

/** Played to rest. */
const settled =
  <T extends { w: SWorld }>(f: (m: ShellMutant) => T) =>
  (m: ShellMutant) => {
    const r = f(m);
    settleAll(r.w);
    return r.w;
  };
/** A shell closed with its probe out, then a second shell made in its tab. */
const keptGrant = (m: ShellMutant) => {
  const w = mkW(m);
  const a = mk(w, 'ephemeral');
  app(w, a, 'close');
  lockStep(w);
  mk(w, 'ephemeral', a.tab);
  settleAll(w);
  return w;
};
/** Another tab holds; a probe out for P, B asking while it is out; the refusal is heard. */
const refusedTwo = (m: ShellMutant) => {
  const w = mkW(m);
  const x = mk(w);
  boot(w, x);
  const p = mk(w, 'ephemeral');
  mk(w, 'ephemeral', p.tab);
  judge(w);
  hear(w, 'not');
  settleAll(w);
  return w;
};
/** As refusedTwo, with two 'queue' shells: the first, refused, waits, and the queued request goes out before the second is told. */
const refusedTwoWait = (m: ShellMutant) => {
  const w = mkW(m);
  const x = mk(w);
  boot(w, x);
  const p = mk(w);
  mk(w, 'queue', p.tab);
  judge(w);
  hear(w, 'not');
  settleAll(w);
  return w;
};
/** Another tab holds; a probe refused and heard; then a new asker in that tab. */
const refusedThenAsk = (m: ShellMutant) => {
  const w = mkW(m);
  const x = mk(w);
  boot(w, x);
  const p = mk(w, 'ephemeral');
  lockStep(w);
  mk(w, 'ephemeral', p.tab);
  settleAll(w);
  return w;
};
/** A waiter granted by its tab's queued request makes a second shell inside its 'connecting' status. */
const askInsideGrant = (m: ShellMutant) => {
  const w = mkW(m);
  const x = mk(w);
  boot(w, x);
  const q = mk(w);
  lockStep(w);
  let made = false;
  w.adv = (_n, kind, sh, args) => {
    if (made || kind !== 'status' || sh !== q || args?.[1] !== 'connecting')
      return 'return';
    made = true;
    return 'shell';
  };
  app(w, x, 'close');
  settleAll(w);
  return w;
};

const clearingDrop = (m: ShellMutant) => {
  const w = mkW(m);
  const s = mk(w);
  boot(w, s);
  app(w, s, 'write');
  tick(w, s);
  app(w, s, 'clear');
  app(w, s, 'drop');
  app(w, s, 'eject', 'kicked');
  settleAll(w);
  return w;
};
/** The application begins a clear inside the transport factory; then the room ejects. */
const factoryClear = (m: ShellMutant) => {
  const w = mkW(m);
  let first = true;
  w.adv = (_n, k) => {
    if (k !== 'transport' || !first) return 'return';
    first = false;
    return 'clear';
  };
  const s = mk(w);
  boot(w, s);
  app(w, s, 'eject', 'kicked');
  settleAll(w);
  return w;
};
describe('MODEL shell: a connection lost while clearing, and a clear begun inside the transport factory', () => {
  for (const [name, pin] of [
    ['a drop while clearing', clearingDrop],
    ['a clear begun inside the transport factory', factoryClear],
  ] as const)
    it(`${name}: the shell holds no connection, tells nothing, and a later eject is not delivered; the clear ends it 'cleared'`, () => {
      const w = pin('none');
      const [s] = w.shells;
      expect(
        w.log.some(
          (x) =>
            x.k === 'cb' &&
            x.shell === s.id &&
            x.kind === 'status' &&
            (x.args[1] === 'ejected' || x.args[1] === 'reconnecting'),
        ),
      ).toBe(false);
      expect(shown(w, s)).toMatchObject({
        status: 'closed',
        reason: 'cleared',
      });
      greenExcept(w);
      expect(
        shown(
          pin(
            name === 'a drop while clearing'
              ? 'clearingDropKept'
              : 'factoryTakenUp',
          ),
          s,
        ).status,
      ).toBe('ejected');
    });
});

/** A pin's application: at a callback, `pick` may name an act and the shells it goes to (any of the tab); else it returns. */
const acting = (
  w: SWorld,
  pick: (
    kind: CbKind,
    sh: Shell,
    args: readonly unknown[],
  ) => readonly [Act, readonly Shell[]] | null,
) => {
  let aimed: readonly Shell[] = [];
  w.adv = (_n, kind, sh, args) => {
    const p = pick(kind, sh, args ?? []);
    aimed = p?.[1] ?? [sh];
    return p?.[0] ?? 'return';
  };
  w.aim = () => aimed;
};
const byId = (w: SWorld, id: string) =>
  w.shells.find((x) => x.id === id) as Shell;
const granted = (w: SWorld, s: Shell) =>
  w.log.some((x) => x.k === 'lgrant' && x.shell === s.id);
/** H holds; A waits, and inside its 'waiting' status its two listeners make B and C; B is told no, and inside its 'waiting' status the application closes H; A ends; the settle is heard. */
const holderClosedInWaiter = (m: ShellMutant) => {
  const w = mkW(m);
  const h = mk(w);
  boot(w, h);
  acting(w, (kind, sh, args) => {
    if (kind !== 'status' || args[1] !== 'waiting') return null;
    if (sh.id === 's2' && w.shells.length < 4) return ['shell', []];
    if (sh.id === 's3' && args[0] === 0) return ['close', [h]];
    return null;
  });
  const a = mk(w, 'queue', h.tab);
  acting(w, () => null);
  app(w, a, 'close');
  freeOnly(w);
  hear(w, 'settle');
  settleAll(w);
  return w;
};
/** H holds; B asks in its tab, and inside the "not available" told to it the application closes H; the settle is heard; then C. */
const holderClosedInNo = (mode: 'queue' | 'ephemeral') => (m: ShellMutant) => {
  const w = mkW(m);
  const h = mk(w);
  boot(w, h);
  let at = -1;
  acting(w, (_kind, sh) => {
    if (sh.id !== 's2' || at >= 0) return null;
    at = w.log.length;
    return ['close', [h]];
  });
  const b = mk(w, mode, h.tab);
  acting(w, () => null);
  freeOnly(w);
  hear(w, 'settle');
  settleAll(w);
  const c = mode === 'ephemeral' ? mk(w, 'ephemeral', h.tab) : null;
  settleAll(w);
  return { w, h, b, c, at };
};
/** H holds; A and B wait; H ends; inside the grant to A the application closes B and makes C. */
const waiterClosedInGrant = (m: ShellMutant) => {
  const w = mkW(m);
  const h = mk(w);
  boot(w, h);
  const a = mk(w, 'queue', h.tab);
  const b = mk(w, 'queue', h.tab);
  let at = -1;
  acting(w, (_kind, sh) => {
    if (sh !== a || at >= 0 || !granted(w, a)) return null;
    at = w.log.length;
    w.appCall(b, 'close', w.cbN);
    return ['shell', []];
  });
  app(w, h, 'close');
  freeOnly(w);
  hear(w, 'settle');
  judge(w);
  hear(w, 'grant');
  acting(w, () => null);
  const c = byId(w, 's4');
  const cTold = lnotOf(w, c).map((x) => x.local);
  app(w, a, 'close');
  settleAll(w);
  return { w, a, b, c, at, cTold };
};
/** H holds and is live; B waits; inside H's onEject the application clears B and closes it; then C. */
const ejectClearsWaiter = (m: ShellMutant) => {
  const w = mkW(m);
  const h = mk(w);
  boot(w, h);
  const b = mk(w, 'queue', h.tab);
  let id: string | null = null;
  acting(w, (kind, sh) => {
    if (kind !== 'eject' || sh !== h || id) return null;
    id = w.appCall(b, 'clear', w.cbN);
    return ['close', [b]];
  });
  app(w, h, 'eject', 'kicked');
  acting(w, () => null);
  settleAll(w);
  const c = mk(w, 'queue', h.tab);
  settleAll(w);
  return { w, h, b, c, id: id as string | null };
};
/** H holds; A waits; B runs over memory beside them; inside B's first callback the application closes every shell of the tab; then C. */
const closeEvery = (m: ShellMutant) => {
  const w = mkW(m);
  const h = mk(w);
  boot(w, h);
  const a = mk(w, 'queue', h.tab);
  let at = -1;
  acting(w, (_kind, sh) => {
    if (sh.id !== 's3' || at >= 0) return null;
    at = w.log.length;
    return ['close', w.shells.filter((x) => x.tab === h.tab)];
  });
  const b = mk(w, 'ephemeral', h.tab);
  acting(w, () => null);
  settleAll(w);
  const after = w.log.length;
  const c = mk(w, 'queue', h.tab);
  settleAll(w);
  return { w, h, a, b, c, at, after };
};

const stepAt = (w: SWorld, i: number) =>
  w.log.slice(0, i).filter((x) => x.k === 'step').length;
const callsVia = (w: SWorld, what: string) =>
  w.log.flatMap((x, i) =>
    x.k === 'call' && x.what === what && typeof x.via === 'number'
      ? [{ i, shell: x.shell, via: x.via }]
      : [],
  );
describe('MODEL shell: a callback acts on another shell of its tab', () => {
  it("inside the 'waiting' status of B, told no while asks made after it are undecided, H (the holder) is closed: the probe after the settle goes to B, which asked first, and B holds", () => {
    const w = holderClosedInWaiter('none');
    greenExcept(w);
    const [h, , b, c] = w.shells;
    const close = callsVia(w, 'close').find((x) => x.shell === h.id);
    expect(
      close && w.log.find((x) => x.k === 'cb' && x.n === close.via),
    ).toMatchObject({ shell: b.id });
    const after = mreqsOf(w, h.tab).slice(1);
    expect(after[0]?.shell).toBe(b.id);
    expect(holds(w, b)).toBe(true);
    expect(lnotOf(w, c).map((x) => x.local)).toEqual(['held']);
  });
  for (const mode of ['queue', 'ephemeral'] as const)
    it(`inside the "not available" told to a ${mode} B, H (the holder) is closed: B's answer stands for that ask, nobody is stranded, and the next ask gets the lock after the settle`, () => {
      const { w, h, b, c, at } = holderClosedInNo(mode)('none');
      greenExcept(w);
      const told = lnotOf(w, b);
      expect(told.map((x) => x.local)).toEqual(['held']);
      const toldAt = w.log.indexOf(told[0]);
      expect(at).toBeGreaterThan(toldAt);
      expect(stepAt(w, at)).toBe(stepAt(w, toldAt));
      const close = callsVia(w, 'close').find((x) => x.shell === h.id);
      expect(close && close.i).toBeGreaterThan(toldAt);
      const next = mode === 'queue' ? b : (c as Shell);
      expect(holds(w, next)).toBe(true);
      expect(durableOf(w, next)).toBe(true);
      if (mode === 'ephemeral') expect(granted(w, b)).toBe(false);
    });
  it('inside the grant to A, a waiting B is closed and a third shell C asks: one holder, C told no and behind in order, and C holds after A', () => {
    const { w, a, b, c, at, cTold } = waiterClosedInGrant('none');
    greenExcept(w);
    const g = w.log.findIndex((x) => x.k === 'lgrant' && x.shell === a.id);
    expect(at).toBeGreaterThan(g);
    expect(stepAt(w, at)).toBe(stepAt(w, g));
    expect(cTold).toEqual(['held']);
    expect(granted(w, b)).toBe(false);
    expect(holds(w, c)).toBe(true);
  });
  it("inside H's onEject, B (live, holding nothing, waiting) is cleared and closed: the clear rejects 'closed', B stops waiting, nobody is stranded, and a later shell holds the lock", () => {
    const { w, b, c, id } = ejectClearsWaiter('none');
    greenExcept(w);
    expect(psettled(w, id)).toMatchObject({ ok: false, reason: 'closed' });
    expect(shown(w, b).status).toBe('closed');
    expect(w.log.some((x) => x.k === 'lcancel' && x.shell === b.id)).toBe(true);
    expect(granted(w, b)).toBe(false);
    expect(holds(w, c)).toBe(true);
  });
  it('a callback of one shell closes every shell of its tab: every one ends closed, the lock is given back and settles, no request follows, and a later shell holds the lock', () => {
    const { w, h, a, b, c, at, after } = closeEvery('none');
    greenExcept(w);
    expect(at).toBeGreaterThan(-1);
    for (const s of [h, a, b]) expect(shown(w, s).status).toBe('closed');
    expect(w.log.slice(at, after).filter((x) => x.k === 'mreq')).toEqual([]);
    expect(holds(w, c)).toBe(true);
  });
  it('a waiter put at the end of the line instead of by order of asking is NOT the same broker: in the first schedule the probe after the settle goes to C, which asked after B, while B waits (law asked)', () => {
    const w = holderClosedInWaiter('waiterAtEnd');
    expect(shellCheck(w).f.red.get('asked')?.[0]).toMatch(
      /^s4: a request sent for it at \d+ while s3 \(waiting \d+\), which asked earlier, waits$/,
    );
  });
});

/** H holds; B and C, ephemeral beside it, run over memory; one step writes through B and C; B writes again inside its send, and C's send closes B. */
const memoryTurn = (m: ShellMutant) => {
  const w = mkW(m);
  const h = mk(w);
  boot(w, h);
  const b = mk(w, 'ephemeral', h.tab);
  const c = mk(w, 'ephemeral', h.tab);
  let wrote = false;
  acting(w, (kind, sh) => {
    if (kind !== 'send') return null;
    if (sh === b && !wrote) return ((wrote = true), ['write', [b]]);
    return sh === c ? ['close', [b]] : null;
  });
  w.step(`write ${b.id}, ${c.id}`, () => {
    w.appCall(b, 'write');
    w.appCall(c, 'write');
  });
  acting(w, () => null);
  settleAll(w);
  return w;
};
const sendsOf = (w: SWorld) =>
  w.log.flatMap((x) =>
    x.k === 'cb' && x.kind === 'send'
      ? [`${x.shell} ${String(x.args[0])}`]
      : [],
  );
describe('MODEL shell: the memory stores answer in the order their calls were made', () => {
  it("B and C over memory write in one turn; B writes again inside its send, C's send closes B: C's write is stored and sent before B's second is answered, so B never sends it", () => {
    const w = memoryTurn('none');
    greenExcept(w);
    const [, b, c] = w.shells;
    expect(shown(w, b).status).toBe('closed');
    expect(sendsOf(w).map((x) => x.split(' ')[0])).toEqual([b.id, c.id]);
  });
  it('a model that answers one memory store to its end before the next is red on law memory in the same schedule', () => {
    const w = memoryTurn('memoryByWorld');
    expect(shellCheck(w).f.red.get('memory')?.[0]).toMatch(
      /^store 1: its call \d+, asked at \d+, served at \d+ while store 2's turn, asked at \d+, is open$/,
    );
  });
});

// ---------------------------------------------------------------------------------------------
// A shell with no outbox: a memory journal of its own, no lock, no store.

const mkNo = (w: SWorld, tab?: string) => {
  let s: Shell | null = null;
  const t = tab ?? w.tab();
  w.step(
    `mk ${t} noOutbox`,
    () => void (s = w.mkShell(t, 'queue', 'schedule', false)),
  );
  return s as unknown as Shell;
};
/** A shell with no outbox writes, ends by `how`, then the application clears, then asks `whenAcked()`; `again` clears once more. */
const noOutboxEnded =
  (how: 'eject' | 'outdated' | 'close' | 'clear', again = false) =>
  (m: ShellMutant) => {
    const w = mkW(m);
    const s = mkNo(w);
    app(w, s, 'write');
    if (how === 'eject') app(w, s, 'eject', 'kicked');
    else app(w, s, how);
    app(w, s, 'clear');
    app(w, s, 'whenAcked');
    if (again) app(w, s, 'clear');
    settleAll(w);
    return w;
  };
/** The application's calls of a shell after its ending, each with how its promise settled and the index of that settlement. */
const callsAfterEnd = (w: SWorld, s: Shell) =>
  w.log.flatMap((x, i) => {
    if (x.k !== 'call' || x.shell !== s.id || !x.id) return [];
    const p = psettled(w, x.id);
    return [
      {
        what: x.what,
        i,
        at: p ? w.log.indexOf(p) : -1,
        got: p ? (p.ok ? 'ok' : (p.reason as string)) : 'pending',
      },
    ];
  });
const shownAfter = (w: SWorld, s: Shell, what: string) => {
  const k = w.log.findIndex(
    (x) => x.k === 'call' && x.shell === s.id && x.what === what,
  );
  const p = w.log.find(
    (x, i): x is Extract<SEv, { k: 'probe' }> =>
      i > k && x.k === 'probe' && x.shell === s.id,
  );
  return p?.acked;
};
const cbsAfter = (w: SWorld, s: Shell, what: string) => {
  const k = w.log.findIndex(
    (x) => x.k === 'call' && x.shell === s.id && x.what === what,
  );
  return w.log.filter((x, i) => i > k && x.k === 'cb' && x.shell === s.id)
    .length;
};
const outboxCalls = (w: SWorld, s: Shell) =>
  w.log.filter(
    (x) =>
      ((x.k === 'lreq' || x.k === 'del' || x.k === 'mreq') &&
        x.shell === s.id) ||
      (x.k === 'jopen' && x.shell === s.id && x.w === 0),
  ).length;

describe('MODEL shell: a shell with no outbox', () => {
  it('it asks no lock, deletes nothing, opens no stored journal, and goes live in the step that made it', () => {
    const w = noOutboxEnded('eject')('none');
    greenExcept(w);
    const s = w.shells[0];
    expect(outboxCalls(w, s)).toBe(0);
    expect(memoryOf(w, s)).toBe(true);
    const made = w.log.findIndex((x) => x.k === 'mk' && x.shell === s.id);
    const live = w.log.findIndex(
      (x) => x.k === 'cb' && x.shell === s.id && x.kind === 'status',
    );
    expect(w.log[live]).toMatchObject({ args: [0, 'live', null] });
    expect(w.log.slice(made, live).filter((x) => x.k === 'step')).toHaveLength(
      0,
    );
  });
  for (const how of ['eject', 'outdated'] as const)
    it(`ended by ${how}, then cleared: resolved at once, wiped (acked() false, a later waiter rejects 'cleared'), nothing issued, nothing told`, () => {
      const w = noOutboxEnded(how)('none');
      greenExcept(w);
      const s = w.shells[0];
      const [c, wt] = callsAfterEnd(w, s);
      expect(c).toMatchObject({ what: 'clear', got: 'ok', at: c.i + 1 });
      expect(wt).toMatchObject({ what: 'whenAcked', got: 'cleared' });
      expect(shownAfter(w, s, how)).toBe(true);
      expect(shownAfter(w, s, 'clear')).toBe(false);
      expect(cbsAfter(w, s, 'clear')).toBe(0);
      expect(outboxCalls(w, s)).toBe(0);
    });
  it("after the application's close: the clear rejects 'closed', and the waiter resolves (the write was stored)", () => {
    const w = noOutboxEnded('close')('none');
    greenExcept(w);
    const s = w.shells[0];
    const [c, wt] = callsAfterEnd(w, s);
    expect(c).toMatchObject({ what: 'clear', got: 'closed', at: c.i + 1 });
    expect(wt).toMatchObject({ what: 'whenAcked', got: 'ok' });
    expect(shownAfter(w, s, 'clear')).toBe(true);
  });
  it("a clear while it runs ends it 'cleared', told once; a clear after that ending, and one more, resolve at once", () => {
    const w = noOutboxEnded('clear', true)('none');
    greenExcept(w);
    const s = w.shells[0];
    const [c1, c2, wt, c3] = callsAfterEnd(w, s);
    expect([c1.got, c2.got, wt.got, c3.got]).toEqual([
      'ok',
      'ok',
      'cleared',
      'ok',
    ]);
    expect([c2.at - c2.i, c3.at - c3.i]).toEqual([1, 1]);
    const ejects = w.log.filter(
      (x) => x.k === 'cb' && x.shell === s.id && x.kind === 'eject',
    );
    expect(ejects.map((x) => (x.k === 'cb' ? x.args : null))).toEqual([
      ['cleared'],
    ]);
    expect(cbsAfter(w, s, 'clear')).toBe(STATUS_LISTENERS + 1);
    expect(shown(w, s)).toMatchObject({ status: 'closed', acked: false });
  });
  it('made and closed in one step, before its memory load is answered: the waiter resolves, a clear after it rejects closed', () => {
    const w = mkW();
    const t = w.tab();
    let s: Shell | null = null;
    w.step('mk, whenAcked, close', () => {
      s = w.mkShell(t, 'queue', 'schedule', false);
      w.appCall(s, 'whenAcked');
      w.appCall(s, 'close');
    });
    const sh = s as unknown as Shell;
    app(w, sh, 'clear');
    settleAll(w);
    greenExcept(w);
    expect(callsAfterEnd(w, sh).map((x) => x.got)).toEqual(['ok', 'closed']);
    expect(startedOf(w, sh)).toBe(false);
    expect(outboxCalls(w, sh)).toBe(0);
  });
  it("an 'ephemeral' shell over memory keeps its own rule: ejected, then cleared, it rejects 'closed'", () => {
    const w = mkW();
    const h = mk(w);
    boot(w, h);
    const e = mk(w, 'ephemeral', h.tab);
    app(w, e, 'eject', 'kicked');
    app(w, e, 'clear');
    settleAll(w);
    greenExcept(w);
    expect(memoryOf(w, e)).toBe(true);
    expect(callsAfterEnd(w, e).map((x) => x.got)).toEqual(['closed']);
  });
});

type Kill = {
  readonly m: ShellMutant;
  readonly jm?: string;
  readonly law: SLaw;
  readonly why: string;
  readonly pin: (m: ShellMutant, tame?: boolean) => SWorld;
  readonly sweep: SweepName;
  readonly min: number;
  /** The start of the named law's first message in the pin. */
  readonly msg?: string;
};
const KILLS: readonly Kill[] = [
  {
    m: 'releaseBeforeClose',
    law: 'oneStep',
    why: 'a close while live',
    pin: closeAt('live'),
    sweep: 'base',
    min: 60,
    msg: 'the lock went or the application was told before the journal',
  },
  {
    m: 'tellBeforeRelease',
    law: 'oneStep',
    why: 'a close while live',
    pin: closeAt('live'),
    sweep: 'base',
    min: 80,
    msg: 'a status callback lies between its ending (close) and the re',
  },
  {
    m: 'hookBeforeCoordinator',
    law: 'oneStep',
    why: 'an eject while live',
    pin: liveThen('eject'),
    sweep: 'base',
    min: 14,
    msg: 'a health callback lies between its ending (eject) and the re',
  },
  {
    m: 'goesOnLock',
    law: 'afterEnd',
    why: 'a close while the probe is out',
    pin: closeAt('probe'),
    sweep: 'base',
    min: 57,
    msg: 'deleted the old slot after its ending',
  },
  {
    m: 'goesOnDel',
    law: 'afterEnd',
    why: 'a close while the delete is out',
    pin: closeAt('del'),
    sweep: 'base',
    min: 23,
    msg: 'opened a stored journal after its ending, not for a clear',
  },
  {
    m: 'goesOnLoad',
    law: 'afterEnd',
    why: 'a close while the first read is out',
    pin: closeAt('load1'),
    sweep: 'base',
    min: 37,
    msg: 'issued a claim of j:log in a later step than its ending (close',
  },
  {
    m: 'goesOnBorn',
    law: 'afterEnd',
    why: 'a close while the first record is out',
    pin: closeAt('born'),
    sweep: 'base',
    min: 30,
    msg: 'a transport callback ([]) after its ending (close, null)',
  },
  {
    m: 'goesOnStart',
    law: 'afterEnd',
    why: 'a close while the start is pending',
    pin: closeAt('start'),
    sweep: 'nolock',
    min: 6,
    msg: 'a transport callback ([]) after its ending (close, null)',
  },
  {
    m: 'endWaitsForStore',
    law: 'oneStep',
    why: 'a close while the first record is out',
    pin: closeAt('born'),
    sweep: 'base',
    min: 46,
    msg: 'a status callback lies between its ending (close) and the re',
  },
  {
    m: 'throwEscapes',
    law: 'throws',
    why: 'a throwing eject callback at a clear',
    pin: throwingAt('eject', 'clear'),
    sweep: 'base',
    min: 74,
    msg: "the throw of callback 7 escaped the shell's step",
  },
  {
    m: 'throwSkipsRest',
    law: 'throws',
    why: 'the first status listener throws at a close',
    pin: throwingAt('status', 'close'),
    sweep: 'throws',
    min: 49,
    msg: 'the run with throws differs from its twin at event 43: {"k":',
  },
  {
    m: 'statusAfterEnd',
    law: 'afterEnd',
    why: 'a close with an append out, answered after it',
    pin: closeWithAppendOut,
    sweep: 'base',
    min: 32,
    msg: 'a health callback ([0,false]) after its ending (close, null)',
  },
  {
    m: 'secondEndingOverwrites',
    law: 'afterEnd',
    why: 'an eject, then a close',
    pin: liveThen('ejectThenClose'),
    sweep: 'base',
    min: 40,
    msg: "shows closed 'null' after its ending (ejected 'kicked')",
  },
  {
    m: 'clearNoLock',
    law: 'clear',
    why: 'a clear after an eject while another tab holds the lock',
    pin: (m) => clearAfter('holds', m).w,
    sweep: 'base',
    min: 12,
    msg: 'a clear after its ending did not ask the lock manager',
  },
  {
    m: 'clearNoTip',
    law: 'clear',
    why: 'a clear after an eject when another tab worked and closed',
    pin: (m) => clearAfter('worked', m).w,
    sweep: 'off',
    min: 5,
    msg: 'a clear after its ending wrote over a journal another tab ha',
  },
  {
    m: 'clearRankOnly',
    law: 'clear',
    why: 'an UNKNOWN append that never landed, its rank taken by another tab',
    pin: (m) => rankOnly(m).w,
    sweep: 'again',
    min: 10,
    msg: 'a clear after its ending wrote over a journal another tab ha',
  },
  {
    m: 'clearOnBusy',
    law: 'clear',
    why: 'a clear after an eject while another tab holds the lock',
    pin: (m) => clearAfter('holds', m).w,
    sweep: 'base',
    min: 5,
    msg: "C1 rejected 'moved', the schedule says 'busy'",
  },
  {
    m: 'clearResolvesEarly',
    law: 'clear',
    why: 'a clear while live whose batch is answered UNKNOWN',
    pin: clearUnknown,
    sweep: 'base',
    min: 67,
    msg: "C1 resolved, the schedule says 'storage'",
  },
  {
    m: 'storingAtSubmission',
    law: 'storing',
    why: 'a close with an append out',
    pin: closeWithAppendOut,
    sweep: 'base',
    min: 73,
    msg: "storing is 1 at 65, 0 groups are in the journal's hands",
  },
  {
    m: 'waiterNotLeft',
    law: 'oneStep',
    why: 'a close while queued, then the holder closes',
    pin: closeAt('queued'),
    sweep: 'base',
    min: 67,
    msg: 'ended (close) and never let its lock go',
  },
  {
    m: 'keepLockAfterEject',
    law: 'oneStep',
    why: 'an eject while another tab waits',
    pin: liveThen('ejectQueued'),
    sweep: 'base',
    min: 14,
    msg: 'ended (eject) and never let its lock go',
  },
  {
    m: 'keepLockAfterEject',
    law: 'held',
    why: 'an eject while another tab waits',
    pin: liveThen('ejectQueued'),
    sweep: 'crash',
    min: 51,
    msg: 'holds the lock at rest after its ending (eject)',
  },
  {
    m: 'settleAfterTell',
    law: 'owed',
    why: 'a close with a write out and a waiter on it',
    pin: closeWaiting,
    sweep: 'base',
    min: 64,
    msg: 'W1 settled after the application was told of the ending',
  },
  {
    m: 'bootBeforeGrant',
    law: 'moved',
    why: 'a second tab boots while the first holds the lock',
    pin: bootsBeside,
    sweep: 'orderly',
    min: 24,
    msg: "s2 ended 'moved' with a lock manager and an orderly store",
  },
  {
    m: 'none',
    jm: 'appendPlainSet',
    law: 'journal',
    why: "the journal's append as a plain write, two tabs with no lock manager",
    pin: (m) => twoOff(m, 'appendPlainSet'),
    sweep: 'nolock',
    min: 29,
    msg: 'store 0: ranks: call 6 by w2: the log key went from the rank',
  },
  {
    m: 'none',
    jm: 'refusedGoesOn',
    law: 'journal',
    why: 'the journal going on after a REFUSED append, two tabs with no lock manager',
    pin: (m) => twoOff(m, 'refusedGoesOn'),
    sweep: 'nolock',
    min: 24,
    msg: 'store 0: covered: call 7 by w2: its tail starts at 2, above ',
  },
  {
    m: 'none',
    jm: 'claimAtLoad',
    law: 'journal',
    why: 'the journal claiming at a load nobody asked for, a load over a tail above the trigger, then a close',
    pin: (m) => seededLoadClose(m, 'claimAtLoad'),
    sweep: 'crash',
    min: 16,
    msg: 'store 0: quiet: w3 issued call 9 after its load answered and before any call of its user',
  },
  {
    m: 'none',
    jm: 'instanceFixed',
    law: 'journal',
    why: 'the journal telling one name for every instance, two tabs with no lock manager',
    pin: (m) => twoOff(m, 'instanceFixed'),
    sweep: 'base',
    min: 78,
    msg: "store 0: tip: w1 and w2 both read the instance 'w'",
  },
  {
    m: 'clearEndsAtCall',
    law: 'moved',
    why: 'a clear with an append in flight while another tab waits for the lock',
    pin: (m) => clearWhileQueued(m).w,
    sweep: 'orderly',
    min: 2,
    msg: "s2 ended 'moved' with a lock manager and an orderly store",
  },
  {
    m: 'clearEndsAtCall',
    law: 'clear',
    why: 'a clear with an append in flight while another tab waits for the lock',
    pin: (m) => clearWhileQueued(m).w,
    sweep: 'base',
    min: 67,
    msg: 'let its lock go while clearing',
  },
  {
    m: 'clearTellsAtCall',
    law: 'clear',
    why: 'a clear with an append in flight, both answered STORED',
    pin: clearAnswered,
    sweep: 'base',
    min: 67,
    msg: 'a status callback while clearing',
  },
  {
    m: 'closeKeepsClear',
    law: 'clear',
    why: 'a close during clearing',
    pin: closeWhileClearing,
    sweep: 'base',
    min: 10,
    msg: "C2 left pending, the schedule says 'closed'",
  },
  {
    m: 's6ReleaseAtIssue',
    law: 'held',
    why: 'a clear after an eject when nobody else has the journal',
    pin: (m) => clearAfter('nobody', m).w,
    sweep: 'crash',
    min: 19,
    msg: 'a clear after its ending let its lock go before its clear ba',
  },
  {
    m: 'answerAtEnding',
    law: 'owed',
    why: "a close between the load's two reads, a waiter open",
    pin: closeAt('load2'),
    sweep: 'base',
    min: 32,
    msg: 'W1 settled at 30, outside 37 to 39',
  },
  {
    m: 'readAfterLoad',
    law: 'afterEnd',
    why: 'a close while the first read is out',
    pin: closeAt('load1'),
    sweep: 'base',
    min: 39,
    msg: 'issued a store call (get of j:snap) after its ending (close)',
  },
  {
    m: 'claimAfterLoad',
    law: 'afterEnd',
    why: "a close between the load's two reads of a journal whose load notes a compaction",
    pin: closeSeededLoad,
    sweep: 'base',
    min: 37,
    msg: 'issued a claim of j:snap in a later step than its ending (clos',
  },
  {
    m: 'closeLeavesClear',
    law: 'held',
    why: 'a clear after an ending whose clear batch is never answered, a tab queued, then a close',
    pin: (m) => clearAfterThenClose('batch')(m).w,
    sweep: 'off',
    min: 6,
    msg: 'a clear after its ending kept the lock past a close',
  },
  {
    m: 'keepLockAtMemory',
    law: 'held',
    why: "a 'queue' shell whose first read fails while a tab waits",
    pin: (m) => fallback(m).w,
    sweep: 'crash',
    min: 6,
    msg: 'kept its lock over the memory journal it fell back to',
  },
  {
    m: 'unreadableUntold',
    law: 'health',
    why: "a 'queue' shell whose first read fails while a tab waits",
    pin: (m) => fallback(m).w,
    sweep: 'base',
    min: 5,
    msg: 'the health listener was told storing 0, outboxUnreadable false',
  },
  {
    m: 'wipeKeepsAcked',
    law: 'owed',
    why: 'a clear after an ending resolved, then a whenAcked()',
    pin: (m) => clearAfterResolved(m).w,
    sweep: 'base',
    min: 0,
    msg: "W2 resolved, the schedule says 'cleared'",
  },
  {
    m: 'secondClearBusy',
    law: 'clear',
    why: 'two clears after an ending before the lock manager answers',
    pin: (m) => twoClearsAfter(m).w,
    sweep: 'base',
    min: 1,
    msg: "C2 rejected 'busy', the schedule says resolved",
  },
  {
    m: 'tipAfterClose',
    law: 'clear',
    why: 'again seed 40000',
    pin: (m) => {
      const { cfg, o } = sweepOpts('again', 40000);
      return runShells(scfgOf(m, cfg), 40000, o);
    },
    sweep: 'again',
    min: 9,
    msg: "C30 settled 'moved' before what it waits for",
  },
  {
    m: 'ownBatchForeign',
    law: 'clear',
    why: "a clear after an eject when only this shell's own last batch landed late",
    pin: (m) => clearAfter('ownLate', m).w,
    sweep: 'crash',
    min: 4,
    msg: "C1 settled 'moved' before what it waits for",
  },
  {
    m: 'noLoadRejects',
    law: 'owed',
    why: 'a close before any load was issued, nothing written',
    pin: (m) => noLoadYet(false)(m).w,
    sweep: 'base',
    min: 48,
    msg: "W1 rejected 'closed', the schedule says resolved",
  },
  {
    m: 'stopsDelivery',
    law: 'status',
    why: "a listener clears during the delivery of 'live'",
    pin: (m) => listenerActs('clear')(m).w,
    sweep: 'base',
    min: 30,
    msg: "listener 1 did not hear 'live' (started at 41)",
  },
  {
    m: 'ejectBeforeStatus',
    law: 'afterEnd',
    why: 'an eject while live',
    pin: liveThen('eject'),
    sweep: 'base',
    min: 69,
    msg: 'the ending\'s ["eject","kicked"] out of order, ["status",0,"e',
  },
  {
    m: 'queuedClearSkipped',
    law: 'clear',
    why: 'a clear asked before the start',
    pin: (m) => clearBeforeStart(m).w,
    sweep: 'base',
    min: 33,
    msg: 'C1 was asked before the start and did not begin the clearing',
  },
  {
    m: 'sendAtSubmission',
    law: 'send',
    why: 'a write while live',
    pin: liveWrite,
    sweep: 'base',
    min: 47,
    msg: 'a send at 56 carries ',
  },
  {
    m: 'sendWhenDisconnected',
    law: 'send',
    why: 'a write after a drop',
    pin: droppedWrite,
    sweep: 'base',
    min: 9,
    msg: 'a send at 71 while disconnected',
  },
  {
    m: 'reconnectNoFactory',
    law: 'status',
    why: 'a drop, then a connect',
    pin: reconnects,
    sweep: 'base',
    min: 6,
    msg: "told 'live' at 55 with nothing in its step that causes it",
  },
  {
    m: 'neverLive',
    law: 'status',
    why: 'a drop, then a connect',
    pin: reconnects,
    sweep: 'base',
    min: 61,
    msg: "the transport factory was called at 39, and 'live' was not t",
  },
  {
    m: 'transportThrowConnected',
    law: 'status',
    why: 'a throwing transport factory',
    pin: throwingTransport,
    sweep: 'base',
    min: 8,
    msg: "the transport factory was called at 39, and 'reconnecting' w",
  },
  {
    m: 'noWaiting',
    law: 'status',
    why: 'a close while queued, then the holder closes',
    pin: closeAt('queued'),
    sweep: 'base',
    min: 77,
    msg: "its probe was refused at 52, and 'waiting' was not told in i",
  },
  {
    m: 'waitersKeptAtClear',
    law: 'owed',
    why: 'a clear with an append in flight, both answered STORED',
    pin: clearAnswered,
    sweep: 'base',
    min: 32,
    msg: 'W1 settled at 84, outside 61 to 63',
  },
  {
    m: 'whenAckedClearingWaits',
    law: 'owed',
    why: 'a whenAcked() while clearing',
    pin: waitWhileClearing,
    sweep: 'again',
    min: 16,
    msg: 'W3 settled at 88, outside 65 to 67',
  },
  {
    m: 'delFailEnds',
    law: 'status',
    why: "the old slot's delete fails",
    pin: delFails,
    sweep: 'base',
    min: 18,
    msg: "told 'ejected' at 11 with nothing in its step that causes it",
  },
  {
    m: 'keepUnwanted',
    law: 'served',
    why: 'a shell closed with its probe out, then a second shell made in its tab',
    pin: keptGrant,
    sweep: 'base',
    min: 58,
    msg: 'its ask 2 at 24 waits for ever',
  },
  {
    m: 'clearAfterCloseThroughLock',
    law: 'clear',
    why: 'a clear after a close',
    pin: clearAfterClose,
    sweep: 'base',
    min: 50,
    msg: "C1 resolved, the schedule says 'closed'",
  },
  {
    m: 'refusedClearAsStorage',
    law: 'clear',
    why: 'a clear batch refused, another tab took its rank',
    pin: clearRefused,
    sweep: 'nolock',
    min: 8,
    msg: "C1 rejected 'storage', the schedule says 'moved'",
  },
  {
    m: 'noCheckWaitersAtStored',
    law: 'owed',
    why: 'a whenAcked() on a write, then STORED',
    pin: waitStored,
    sweep: 'base',
    min: 8,
    msg: 'W1 left pending, the schedule says resolved',
  },
  {
    m: 'startDropsHeld',
    law: 'owed',
    why: 'a write held before the start, a waiter on it',
    pin: heldAtStart,
    sweep: 'base',
    min: 51,
    msg: 'W1 settled, and nothing it waits for happened',
  },
  {
    m: 'wroteAfterIgnored',
    law: 'owed',
    why: 'a write after a close, then a whenAcked()',
    pin: writeAfterClose,
    sweep: 'base',
    min: 54,
    msg: "W1 resolved, the schedule says 'closed'",
  },
  {
    m: 'noReleaseFreshMoved',
    law: 'held',
    why: 'a clear after an eject when another tab worked and closed',
    pin: (m) => clearAfter('worked', m).w,
    sweep: 'off',
    min: 5,
    msg: 'a clear after its ending kept the lock past a load that foun',
  },
  {
    m: 'settleBeforeRelease',
    law: 'owed',
    why: 'a close with a write out and a waiter on it',
    pin: closeWaiting,
    sweep: 'base',
    min: 65,
    msg: 'W1 settled at 63, outside 64 to 70',
  },
  {
    m: 'noEndHook',
    law: 'oneStep',
    why: 'a compaction a stored append started, nobody waiting on it, answered UNKNOWN',
    pin: snapUnknownLive,
    sweep: 'crash',
    min: 5,
    msg: 'ended (storage) and never let its lock go',
  },
  {
    m: 'noHealthWhileClearing',
    law: 'health',
    why: 'a clear with an append in flight, both answered STORED',
    pin: clearAnswered,
    sweep: 'base',
    min: 42,
    msg: 'health went to storing 0, outboxUnreadable false while clearing, and the health listener wa',
  },
  {
    m: 'freshOpenAtClose',
    law: 'instances',
    why: 'a close between the two reads of the fresh load of a clear after an eject, the compaction trigger at 1',
    pin: (m) => cancelFresh('reads')(m).w,
    sweep: 'nolock',
    min: 5,
    msg: "its clear's fresh instance w2 issued a get of j:snap after its use ended at 103 (a close)",
  },
  {
    m: 'freshOpenAtMoved',
    law: 'instances',
    why: 'a clear after an eject when another tab worked and closed, the compaction trigger at 2',
    pin: (m) => clearAfter('worked', m, 2).w,
    sweep: 'nolock',
    min: 4,
    msg: "its clear's fresh instance w3 was not closed in the step its use ended at 210 (a load that found",
  },
  {
    m: 'onlyFirstInstance',
    law: 'clear',
    why: 'a clear after an eject answered UNKNOWN, then another, alone',
    pin: (m) => repeatClear('unknown', false)(m).w,
    sweep: 'again',
    min: 11,
    msg: "C2 settled 'moved' before what it waits for",
  },
  {
    m: 'clearWaitsForOwnLate',
    law: 'clear',
    why: "a clear after an eject beside the shell's own append never answered",
    pin: (m) => clearBesideOwnSilent(m).w,
    sweep: 'again',
    min: 0,
    msg: 'C1 left pending, and nothing it waits for is unanswered',
  },
  {
    m: 'healthCountWrong',
    law: 'health',
    why: 'a write while live',
    pin: liveWrite,
    sweep: 'base',
    min: 77,
    msg: 'the health listener was told storing 2, outboxUnreadable false at 26',
  },
  {
    m: 'dropUntold',
    law: 'status',
    why: 'a write after a drop',
    pin: droppedWrite,
    sweep: 'base',
    min: 11,
    msg: "the connection dropped at 51, and 'reconnecting' was not told in its step",
  },
  {
    m: 'sendThrowUntold',
    law: 'status',
    why: 'a throwing send',
    pin: throwingSend,
    sweep: 'base',
    min: 8,
    msg: "a send threw at 70, and 'reconnecting' was not told in its step",
  },
  {
    m: 'emptySend',
    law: 'send',
    why: 'a write while live',
    pin: liveWrite,
    sweep: 'base',
    min: 50,
    msg: 'a send at 70 carries [], not the records of a group stored in its step',
  },
  {
    m: 'stringEscapes',
    law: 'throws',
    why: 'the first status listener throws a string at a close',
    pin: throwsValue('string'),
    sweep: 'base',
    min: 35,
    msg: "the throw of callback 3 escaped the shell's step",
  },
  {
    m: 'undefinedEscapes',
    law: 'throws',
    why: 'the first status listener throws undefined at a close',
    pin: throwsValue('undefined'),
    sweep: 'base',
    min: 31,
    msg: "the throw of callback 3 escaped the shell's step",
  },
  {
    m: 'objectEscapes',
    law: 'throws',
    why: 'the first status listener throws an object at a close',
    pin: throwsValue('object'),
    sweep: 'base',
    min: 33,
    msg: "the throw of callback 3 escaped the shell's step",
  },
  {
    m: 'reporterThrowEscapes',
    law: 'throws',
    why: 'the first status listener throws at a close and the reporter throws',
    pin: throwsValue('error', true),
    sweep: 'base',
    min: 40,
    msg: "the throw of callback 3 escaped the shell's step",
  },
  {
    m: 'reportRetried',
    law: 'throws',
    why: 'the first status listener throws at a close and the reporter throws',
    pin: throwsValue('error', true),
    sweep: 'base',
    min: 40,
    msg: 'the throw of callback 3 was reported 2 times',
  },
  {
    m: 'compactForClear',
    law: 'clear',
    why: 'a write stored, an eject, a clear, what its fresh instance issues answered STORED',
    pin: (m) => clearAnsweredAfterEject(m).w,
    sweep: 'again',
    min: 24,
    msg: 'a clear after its ending was settled by a claim of j:snap at rank 2, not by its clear batch alone at rank 3',
  },
  {
    m: 'secondFresh',
    law: 'instances',
    why: 'a clear after an eject resolved, then any other instance it opened driven on',
    pin: (m) => clearThenOtherFresh(m).w,
    sweep: 'base',
    min: 6,
    msg: 'opened a stored instance w3 at 99, not the one fresh instance of a clear attempt after its ending',
  },
  {
    m: 'listenerTwice',
    law: 'status',
    why: 'a write after a drop',
    pin: droppedWrite,
    sweep: 'base',
    min: 18,
    msg: "listener 1 heard 'reconnecting' at 58 out of turn: the next delivery owed is to listener 0, the first of a new change",
  },
  {
    m: 'healthSuppressed',
    law: 'health',
    why: 'a write while live',
    pin: liveWrite,
    sweep: 'base',
    min: 54,
    msg: 'health went to storing 1, outboxUnreadable false, and the health listener was not told it in that step',
  },
  {
    m: 'bornUntold',
    law: 'health',
    why: 'a write while live',
    pin: liveWrite,
    sweep: 'base',
    min: 36,
    msg: 'health went to storing 0, outboxUnreadable false, and the health listener was not told it in that step',
  },

  {
    m: 'secondRequest',
    law: 'one',
    why: 'two ephemeral shells made in one tab before any hearing, the first closed',
    pin: (m) => d1(m).w,
    sweep: 'base',
    min: 28,
    msg: 't1: request 2 sent at 8 while its request 1 is unsettled at the manager',
  },
  {
    m: 'cancelAtEnding',
    law: 'one',
    why: 'two ephemeral shells made in one tab before any hearing, the first closed',
    pin: (m) => d1(m).w,
    sweep: 'base',
    min: 79,
    msg: "t1: request 1 cancelled at 13, not by the tab's death",
  },
  {
    m: 'queueWithoutRefusal',
    law: 'probeFirst',
    why: "two 'queue' shells of one tab behind another tab",
    pin: settled(twoBehind(false)),
    sweep: 'base',
    min: 80,
    msg: 't1: queued request 1 at 3 is not the next act after a probe it heard refused',
  },
  {
    m: 'handOver',
    law: 'fresh',
    why: "a second 'queue' shell beside a live one in one tab, then the live one closes",
    pin: (m) => {
      const r = besideLiveOne('queue')(m);
      app(r.w, r.a, 'close');
      settleAll(r.w);
      return r.w;
    },
    sweep: 'base',
    min: 6,
    msg: 'given the lock at 77 by request 1, which was not heard granted in that step for it alone',
  },
  {
    m: 'staleRefusal',
    law: 'fresh',
    why: 'another tab holds; a probe out for one asker, a second asking while it is out; the refusal heard',
    pin: refusedTwo,
    sweep: 'base',
    min: 43,
    msg: "told the manager's refusal at 85 for its ask 3, which request 2 was not sent for",
  },
  {
    m: 'noRedecide',
    law: 'served',
    why: 'a probe out for P, B and C waiting, P ends',
    pin: settled(liveness),
    sweep: 'base',
    min: 46,
    msg: 'its ask 3 at 12 waits for ever',
  },
  {
    m: 'localInNone',
    law: 'local',
    why: 'another tab holds; a probe refused and heard; a new asker in that tab',
    pin: refusedThenAsk,
    sweep: 'base',
    min: 73,
    msg: 'told "not available" by its broker (none) at 109 with no user of t2 holding the lock and no queued request of t2 out',
  },
  {
    m: 'askBesideHolder',
    law: 'one',
    why: 'an ephemeral shell made beside a live holder of its tab',
    pin: (m) => excuse(m).w,
    sweep: 'base',
    min: 7,
    msg: 't1: request 2 sent at 63 while its request 1 is unsettled at the manager',
  },
  {
    m: 'recordAfterCall',
    law: 'noDouble',
    why: "a waiter granted by its tab's queued request makes a second shell inside its 'connecting' status",
    pin: askInsideGrant,
    sweep: 'base',
    min: 11,
    msg: 'given the lock at 113 while s2 (ask 3) holds it',
  },
  {
    m: 'waitInQueued',
    law: 'served',
    why: 'the accepted limit: a new ephemeral shell asks while the queued request nobody wants is out',
    pin: settled(staleAnswer('ephemeral')),
    sweep: 'base',
    min: 39,
    msg: 'its ask 4 at 118 waits at 122 while its broker is queued',
  },
  {
    m: 'shellAsksItself',
    law: 'notByItself',
    why: 'D1: two ephemeral shells made in one tab before any hearing, the first closed',
    pin: (m) => d1(m).w,
    sweep: 'base',
    min: 10,
    msg: 't1: its probe 2 was refused at 24 with the lock held by its own request 1 and no request of another tab queued',
  },
  {
    m: 'shellAsksItself',
    law: 'notByItself',
    why: 'D2: a clear after an eject with its probe out, an ephemeral shell made in its tab, a close ending the clear',
    pin: (m) => d2(m).w,
    sweep: 'base',
    min: 10,
    msg: 't1: its probe 2 was refused at 24 with the lock held by its own request 1 and no request of another tab queued',
  },
  {
    m: 'shellAsksItself',
    law: 'notByItself',
    why: 'D3: two ended shells of one tab each clear, the first attempt closed before any answer',
    pin: (m) => d3(m).w,
    sweep: 'base',
    min: 10,
    msg: 't1: its probe 2 was refused at 24 with the lock held by its own request 1 and no request of another tab queued',
  },
  {
    m: 'shellAsksItself',
    law: 'notByItself',
    why: 'D4: the holder ejected and its clear asked, its successor closed inside its grant',
    pin: (m) => d4(m).w,
    sweep: 'base',
    min: 10,
    msg: 't1: its probe 2 was refused at 24 with the lock held by its own request 1 and no request of another tab queued',
  },
  {
    m: 'shellAsksItself',
    law: 'notByItself',
    why: 'the excuse: an ephemeral shell made beside a live holder of its tab, the holder closed after',
    pin: (m) => excuse(m).w,
    sweep: 'base',
    min: 10,
    msg: 't1: its probe 2 was refused at 24 with the lock held by its own request 1 and no request of another tab queued',
  },
  {
    m: 'clearingDropKept',
    law: 'send',
    why: 'a drop while clearing, then an eject',
    pin: clearingDrop,
    sweep: 'again',
    min: 1,
    msg: 'an eject delivered at 1 on a connection that is gone',
  },
  {
    m: 'factoryTakenUp',
    law: 'send',
    why: 'a clear begun inside the transport factory, then an eject',
    pin: factoryClear,
    sweep: 'single',
    min: 1,
    msg: 'an eject delivered at 1 on a connection that is gone',
  },

  {
    m: 'releaseBeforeClose',
    law: 'oneStep',
    why: "a close before the journal's next step after a write: the claim the close hands over",
    pin: handedLands('none'),
    sweep: 'base',
    min: 57,
    msg: "the claim its journal's close handed over was issued after the lock was let go",
  },
  {
    m: 'closeNextStep',
    law: 'afterEnd',
    why: "a close before the journal's next step after a write",
    pin: handedLands('none'),
    sweep: 'base',
    min: 39,
    msg: 'issued a claim of j:log in a later step than its ending (close)',
  },
  {
    m: 'lateAnswerAcks',
    law: 'owed',
    why: "a close before the journal's next step after a write, the handed-over append answered STORED",
    pin: handedLands('none'),
    sweep: 'base',
    min: 33,
    msg: 'acked() is true at 92, the schedule says false',
  },
  {
    m: 'statusAfterEnd',
    law: 'afterEnd',
    why: "a close before the journal's next step after a write: the handed-over group's rejection told as health",
    pin: handedLands('none'),
    sweep: 'base',
    min: 31,
    msg: 'a health callback ([0,false]) after its ending (close, null)',
  },
  {
    m: 'closedStillStoring',
    law: 'storing',
    why: "a close before the journal's next step after a write",
    pin: handedLands('none'),
    sweep: 'base',
    min: 41,
    msg: "storing is 1 at 78, 0 groups are in the journal's hands",
  },
  {
    m: 'none',
    jm: 'closeHandsNothing',
    law: 'journal',
    why: "the journal's close handing nothing over, a close before its next step after a write",
    pin: handedLands('closeHandsNothing'),
    sweep: 'base',
    min: 18,
    msg: 'store 0: handover: w1: close() found 1 queued group(s) and nothing out, and handed nothing over',
  },
  {
    m: 'queueAtMaking',
    law: 'order',
    why: "the manager puts a queued request in its queue when it is made: X holds; B's probe refused and not heard; X freed; A probes; B queues",
    pin: settled(earlierProbe),
    sweep: 'base',
    min: 24,
    msg: 'request 4 of t2 judged at 20 before request 3, made earlier',
  },
  {
    m: 'grantIgnored',
    law: 'served',
    why: 'one ephemeral shell, its probe judged and its grant heard, played to rest',
    pin: (m) => oneShell(m).w,
    sweep: 'base',
    min: 78,
    msg: 'its ask 1 at 4 waits for ever (its broker probing at rest)',
  },
  {
    m: 'grantAsRefusal',
    law: 'heard',
    why: 'one ephemeral shell, its probe judged and its grant heard, played to rest',
    pin: (m) => oneShell(m).w,
    sweep: 'base',
    min: 80,
    msg: 't1: request 1 heard granted at 6, and neither given to a user nor given back in that step',
  },
  {
    m: 'grantAsRefusal',
    law: 'fresh',
    why: 'one ephemeral shell, its probe judged and its grant heard, played to rest',
    pin: (m) => oneShell(m).w,
    sweep: 'base',
    min: 63,
    msg: "told the manager's refusal at 6 for its ask 1, which request 1 answers, judged not refused",
  },
  {
    m: 'probeGrantToWaiter',
    law: 'fresh',
    why: 'a probe sent for a waiter that ends before its grant is heard, another waiter of its tab live',
    pin: (m) => waiterProbeEnds(m).w,
    sweep: 'line',
    min: 4,
    msg: "given the lock at 131 for its ask 5 by request 2, a probe sent for s2's ask 3",
  },
  {
    m: 'lastWaiter',
    law: 'asked',
    why: "two 'queue' shells of one tab behind another tab",
    pin: settled(twoBehind(false)),
    sweep: 'base',
    min: 7,
    msg: 'given the lock at 131 while s2 (waiting 4), which asked earlier, waits',
  },
  {
    m: 'waiterAtEnd',
    law: 'asked',
    why: "a waiter told no with later asks undecided behind it, the holder closed inside its 'waiting' status",
    pin: holderClosedInWaiter,
    sweep: 'line',
    min: 19,
    msg: 'a request sent for it at 47 while s3 (waiting 4), which asked earlier, waits',
  },
  {
    m: 'memoryByWorld',
    law: 'memory',
    why: 'two shells over memory write in one turn, one writes again inside its send',
    pin: memoryTurn,
    sweep: 'base',
    min: 6,
    msg: "store 1: its call 4, asked at 147, served at 149 while store 2's turn, asked at 142, is open",
  },
  {
    m: 'noOutboxClearClosed',
    law: 'clear',
    why: 'a shell with no outbox ejected, then cleared',
    pin: noOutboxEnded('eject'),
    sweep: 'nobox',
    min: 58,
    msg: "C1 rejected 'closed', the schedule says resolved",
  },
  {
    m: 'noOutboxClearTells',
    law: 'afterEnd',
    why: 'a shell with no outbox ejected, then cleared',
    pin: noOutboxEnded('eject'),
    sweep: 'nobox',
    min: 58,
    msg: 'a status callback ([0,"closed","cleared"]) after its ending (eject, kicked)',
  },
  {
    m: 'noOutboxAsksLock',
    law: 'noOutbox',
    why: 'a shell with no outbox ejected, then cleared',
    pin: noOutboxEnded('eject'),
    sweep: 'nobox',
    min: 59,
    msg: "a shell with no outbox made 'lreq' at 2",
  },
  {
    m: 'noOutboxClearAfterClose',
    law: 'clear',
    why: 'a shell with no outbox closed, then cleared',
    pin: noOutboxEnded('close'),
    sweep: 'nobox',
    min: 58,
    msg: "C1 resolved, the schedule says 'closed'",
  },
  {
    m: 'newestFirst',
    law: 'asked',
    why: 'a probe out for P, B and C waiting, P ends',
    pin: settled(liveness),
    sweep: 'line',
    min: 56,
    msg: 'a request sent for it at 47 while s2 (its ask 2), which asked earlier, is undecided',
  },
  {
    m: 'queueForNobody',
    law: 'probeFirst',
    why: 'another tab holds; a probe refused and heard; a new asker in that tab',
    pin: refusedThenAsk,
    sweep: 'base',
    min: 75,
    msg: "t2: queued request 3 sent at 78 for s2's ask 2, which is no live waiter of t2 (none waits)",
  },
  {
    m: 'staleRefusal',
    law: 'probeFirst',
    why: "another tab holds; a probe out for a 'queue' shell, a second asking while it is out; the refusal heard",
    pin: refusedTwoWait,
    sweep: 'base',
    min: 31,
    msg: "t2: queued request 3 at 95 comes after the broker's lnot that followed the refusal of 2",
  },
  {
    m: 'settleAtFree',
    law: 'one',
    why: 'a probe out for P, B and C waiting, P ends; the grant given back is freed',
    pin: settled(liveness),
    sweep: 'base',
    min: 45,
    msg: 't1: request 2 sent at 42 while its request 1 is unsettled at the manager',
  },
  {
    m: 'oldSettleResets',
    law: 'one',
    why: "a 'queue' shell's probe refused and heard, its queued request out, then the refused request's settling heard",
    pin: settled(oldSettle(false)),
    sweep: 'base',
    min: 70,
    msg: 't2: request 4 sent at 40 while its request 3 is unsettled at the manager',
  },
  {
    m: 'reasonSwapped',
    law: 'local',
    why: 'an ephemeral shell made beside a live one in one tab',
    pin: (m) => besideLiveOne('ephemeral')(m).w,
    sweep: 'base',
    min: 43,
    msg: 'told "not available" by its broker (queued) at 63 with no queued request of t1 out and not heard granted',
  },
  {
    m: 'letGoAtGrant',
    law: 'noDouble',
    why: 'one ephemeral shell, its probe judged and its grant heard, played to rest',
    pin: (m) => oneShell(m).w,
    sweep: 'base',
    min: 76,
    msg: 'holds the lock by request 1, which its broker let go at 11',
  },
  {
    m: 'reasonSwapped',
    law: 'notByItself',
    why: 'an ephemeral shell made beside a live one in one tab',
    pin: (m) => besideLiveOne('ephemeral')(m).w,
    sweep: 'line',
    min: 25,
    msg: 'told "not available" (queued) at 63 in a run with one tab',
  },
  {
    m: 'keepUnwanted',
    law: 'heard',
    why: 'a shell closed with its probe out, then a second shell made in its tab',
    pin: keptGrant,
    sweep: 'base',
    min: 48,
    msg: 't1: request 1 given back at 20, and not let go at the manager in that step',
  },
  {
    m: 'queuedGrantIgnored',
    law: 'served',
    why: "two 'queue' shells of one tab behind another tab",
    pin: settled(twoBehind(false)),
    sweep: 'base',
    min: 31,
    msg: 'waits at rest (its wait 5) with no live user of t2 and no other tab holding the lock',
  },
  {
    m: 'probeGrantHandedOn',
    law: 'fresh',
    why: 'a probe sent for a waiter that ends before its grant is heard, another waiter of its tab live',
    pin: (m) => waiterProbeEnds(m).w,
    sweep: 'line',
    min: 52,
    msg: "given the lock at 131 for its ask 5 by request 2, a probe sent for s2's ask 3",
  },
];
/** A row's message as a pattern: the shell's name and every number may differ. */
const msgOf = (m: string) =>
  new RegExp(
    '^(s\\d+: )?' +
      m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\d+/g, '\\d+'),
  );
const pinRed = (k: Kill): SFindings => {
  const w = k.pin(k.m);
  const run = shellCheck(w);
  if (k.law === 'throws') {
    const d = twinDiff(w, k.pin(k.m, true));
    if (d) run.f.fail('throws', d);
  }
  return run.f;
};

const issuesAfter = (w: SWorld, inst: string | undefined, from: number) =>
  w.log.flatMap((x, i) =>
    i > from &&
    x.k === 'j' &&
    x.w === 0 &&
    x.e.k === 'issue' &&
    x.e.inst === inst
      ? [`${x.e.kind} ${x.e.key}`]
      : [],
  );
const closeOf = (w: SWorld, s: Shell) =>
  w.log.findIndex(
    (x) => x.k === 'call' && x.what === 'close' && x.shell === s.id,
  );
const outcome = (w: SWorld, id: string | null) => {
  const st = psettled(w, id);
  return !st ? 'pending' : st.ok ? 'resolved' : `'${st.reason}'`;
};

describe("MODEL shell: every journal instance a shell opened stops when its use ends, and the shell's own instances are one writer", () => {
  it("a close during the fresh load of a clear after an eject, the compaction trigger at 1: the clear rejects 'closed', and that instance is closed in the close's step and makes no later read (left open, it makes the read, and no snapshot claim: a load nobody writes after claims nothing)", () => {
    const { w, a, id, fresh } = cancelFresh('reads')('none');
    expect(outcome(w, id)).toBe("'closed'");
    expect(issuesAfter(w, fresh, closeOf(w, a))).toEqual([]);
    const at = closeOf(w, a);
    expect(
      w.log.some(
        (x, i) =>
          i > at && x.k === 'j' && x.e.k === 'close' && x.e.inst === fresh,
      ),
    ).toBe(true);
    greenExcept(w);
    const m = cancelFresh('reads')('freshOpenAtClose');
    expect(issuesAfter(m.w, m.fresh, closeOf(m.w, m.a))).toEqual([
      'get j:snap',
    ]);
  });
  const POINT: Record<FreshPoint, string> = {
    grant: 'before its lock is granted',
    reads: "between its fresh load's two reads",
    loaded: 'after its fresh load, its clear batch not yet issued',
    batch: "with its clear batch in the store's hands",
  };
  for (const at of ['grant', 'reads', 'loaded', 'batch'] as const)
    for (const trigger of [1, null])
      it(`a clear after an eject cancelled by a close ${POINT[at]}, the compaction trigger ${trigger ? 'at 1' : 'off'}: it rejects 'closed', its fresh instance makes no store call after the close${at === 'loaded' ? ' but the clear batch the close hands over inside its step, before the lock is let go' : ''}, every law holds`, () => {
        const { w, a, id, fresh } = cancelFresh(at, trigger)('none');
        expect(outcome(w, id)).toBe("'closed'");
        if (at === 'grant') expect(fresh).toBeUndefined();
        else
          expect(issuesAfter(w, fresh, closeOf(w, a))).toEqual(
            at === 'loaded' ? ['claim j:log'] : [],
          );
        if (at === 'loaded')
          expect(trail(w, a, closeOf(w, a))).toEqual([
            'call close',
            'close w2',
            'issue claim j:log 3 clear',
            'settle x3 closed',
            'lrel',
            'psettle C1 closed',
          ]);
        greenExcept(w);
      });
  const FIRST: Record<FirstOutcome, string> = {
    stored: 'resolved',
    refused: "'moved'",
    unknown: "'storage'",
    silentClosed: "'closed'",
  };
  const DESC: Record<FirstOutcome, string> = {
    stored: 'stored',
    refused: "refused (the shell's own late batch took the rank)",
    unknown: 'landed and answered UNKNOWN',
    silentClosed: 'never answered, then a close',
  };
  for (const first of ['stored', 'refused', 'unknown', 'silentClosed'] as const)
    for (const other of [false, true]) {
      const second =
        first === 'silentClosed' ? "'closed'" : other ? "'moved'" : 'resolved';
      it(`a clear after an eject whose batch was ${DESC[first]} (${FIRST[first]}), then another clear, ${other ? "another tab's batch between them" : 'alone'}: ${second}, every law holds`, () => {
        const { w, id1, id2 } = repeatClear(first, other)('none');
        expect([outcome(w, id1), outcome(w, id2)]).toEqual([
          FIRST[first],
          second,
        ]);
        greenExcept(w);
      });
    }
});

const ENDINGS = {
  'a close with an append out': closeWithAppendOut,
  'an eject': liveThen('eject'),
  'an outdated ending': (m: ShellMutant) => {
    const w = mkW(m);
    const s = mk(w);
    boot(w, s);
    app(w, s, 'write');
    flush(w, s);
    app(w, s, 'outdated');
    settleAll(w);
    return w;
  },
  "a refused append ('moved')": (m: ShellMutant) => twoOff(m),
  "an append answered UNKNOWN ('storage')": (m: ShellMutant) => {
    const w = mkW(m);
    const s = mk(w);
    boot(w, s);
    app(w, s, 'write');
    flush(w, s, 'unknown');
    settleAll(w);
    return w;
  },
  "a clear answered STORED ('cleared')": clearAnswered,
  'a close during clearing': closeWhileClearing,
  'a boot ending (the first record answered UNKNOWN)': bornUnknown,
  'a compaction a stored append started, answered UNKNOWN (an ending no promise carries)':
    snapUnknownLive,
  'a fallback to memory, then a close': (m: ShellMutant) => fallback(m).w,
  'a throwing send, then an eject': (m: ShellMutant) => {
    const w = throwingSend(m);
    const s = w.shells[0];
    app(w, s, 'eject', 'kicked');
    settleAll(w);
    return w;
  },
} as const;

describe('MODEL shell: what the application reads inside every callback, at each kind of ending', () => {
  const kinds = new Set<string>();
  for (const [name, run] of Object.entries(ENDINGS))
    it(`${name}: every callback is read (status, reason, acked(), storing, outboxUnreadable, storage) and every law holds over the reads; inside the ending's own notifications the status read is the one told`, () => {
      const w = run('none');
      const cbs = w.log.flatMap((x, i) => (x.k === 'cb' ? [i] : []));
      for (const i of cbs) {
        const cb = w.log[i] as Extract<SEv, { k: 'cb' }>;
        const seen = w.log[i + 1];
        expect(seen?.k).toBe('seen');
        kinds.add(cb.kind);
        if (
          seen?.k === 'seen' &&
          cb.kind === 'status' &&
          (cb.args[1] === 'closed' || cb.args[1] === 'ejected')
        )
          expect([seen.status, seen.reason]).toEqual([cb.args[1], cb.args[2]]);
      }
      greenExcept(w);
    });
  it('the table reaches every kind of callback', () => {
    for (const run of Object.values(ENDINGS))
      for (const x of run('none').log) if (x.k === 'cb') kinds.add(x.kind);
    expect([...kinds].sort()).toEqual(
      ['eject', 'health', 'send', 'status', 'transport'].sort(),
    );
  });
});

/** What the last load of the stored journal held, read from its settlement. */
const lastLoadState = (w: SWorld) => {
  const e = [...w.log]
    .reverse()
    .find(
      (x) =>
        x.k === 'j' &&
        x.w === 0 &&
        x.e.k === 'settle' &&
        x.e.ok &&
        x.e.hid.startsWith('L'),
    );
  return e?.k === 'j' && e.e.k === 'settle'
    ? (e.e.value as Loaded).state
    : null;
};
const statusArgs = (w: SWorld, s: Shell, word: string) =>
  w.log.flatMap((x) =>
    x.k === 'cb' &&
    x.shell === s.id &&
    x.kind === 'status' &&
    x.args[1] === word
      ? [x.args[0]]
      : [],
  );

describe("MODEL shell: the four laws the re-check tightened, each on the wrong shell's own schedule", () => {
  it('a clear after an ending is settled by its clear batch: answered STORED, the clear resolves and the last load holds nothing; a compaction in its place resolves it with the records still there', () => {
    const ok = clearAnsweredAfterEject('none');
    expect(outcome(ok.w, ok.id)).toBe('resolved');
    expect(lastLoadState(ok.w)).toEqual([]);
    greenExcept(ok.w);
    const bad = clearAnsweredAfterEject('compactForClear');
    expect(outcome(bad.w, bad.id)).toBe('resolved');
    expect(lastLoadState(bad.w)).toEqual([1, 2]);
    expect(shellCheck(bad.w).f.red.get('clear')?.[1]).toMatch(
      /C\d+ resolved at \d+, and a load begun at \d+ holds 1, recorded at \d+ before the clear/,
    );
  });
  it('a clear attempt after an ending opens one fresh instance; a second one opened beside it issues its second read after the clear resolved', () => {
    const ok = clearThenOtherFresh('none');
    expect(ok.opens).toHaveLength(2);
    expect(outcome(ok.w, ok.id)).toBe('resolved');
    greenExcept(ok.w);
    const bad = clearThenOtherFresh('secondFresh');
    expect(bad.opens).toHaveLength(3);
    const at = bad.w.log.findIndex(
      (x) => x.k === 'psettle' && x.id === bad.id && x.ok,
    );
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(bad.resolvedAt);
    expect(issuesAfter(bad.w, bad.opens[2], at)).toContain('get j:snap');
  });
  it("each listener hears 'reconnecting' once, in the order they were added; the wrong shell calls the last one twice", () => {
    const order = [...Array(STATUS_LISTENERS).keys()];
    const ok = droppedWrite('none');
    expect(statusArgs(ok, ok.shells[0], 'reconnecting')).toEqual(order);
    const bad = droppedWrite('listenerTwice');
    expect(statusArgs(bad, bad.shells[0], 'reconnecting')).toEqual([
      ...order,
      STATUS_LISTENERS - 1,
    ]);
  });
  it("a write while live tells health at each change of storing in its step, the first record's settlement included; the wrong shell tells nothing after the start", () => {
    const healthCbs = (w: SWorld) =>
      w.log.flatMap((x) =>
        x.k === 'cb' && x.kind === 'health' ? [x.args[0]] : [],
      );
    expect(healthCbs(liveWrite('none'))).toEqual([1, 0, 1, 0]);
    expect(healthCbs(liveWrite('healthSuppressed'))).toEqual([1]);
  });
});

describe('MODEL shell: the faithful model is green on every kill pin', () => {
  const pins = new Map<string, Kill>();
  for (const k of KILLS) if (!k.jm) pins.set(k.why, k);
  for (const k of pins.values())
    it(`${k.why}`, () => {
      const w = k.pin('none');
      const run = shellCheck(w);
      if (k.law === 'throws') {
        const d = twinDiff(w, k.pin('none', true));
        if (d) run.f.fail('throws', d);
      }
      expect(run.f.text()).toEqual([]);
    });
});

describe('MODEL shell: each broken rule turns its law red, in its pin and above a minimum in the sweep it claims', () => {
  for (const k of KILLS)
    it(`${k.jm ? `journal ${k.jm}` : k.m}: red on '${k.law}' in its pin (${k.why}) and ${k.min >= 2 ? `in at least ${k.min} runs of '${k.sweep}'` : `in '${k.sweep}' too rarely to claim: its pin is the evidence`}`, () => {
      const pf = pinRed(k);
      expect(pf.laws()).toContain(k.law);
      if (k.msg) expect(pf.red.get(k.law)?.[0]).toMatch(msgOf(k.msg));
      const n = sweep(k.sweep, k.m, k.jm).red.get(k.law) ?? 0;
      expect(n).toBeGreaterThanOrEqual(k.min);
    }, 60_000);
});

// =============================================================================================
// Reach: what the faithful sweeps produce, each shape above a stated minimum, read from the event log.

/** Two memory stores with a call issued and not yet answered at one point of a step, read from the log. */
function memoryShapes(run: Run): Set<string> {
  const out = new Set<string>();
  const calls = new Map<number, number>();
  for (const x of run.w.log) {
    if (x.k !== 'j' || x.w === 0) continue;
    if (x.e.k === 'issue') calls.set(x.w, (calls.get(x.w) ?? 0) + 1);
    else if (x.e.k === 'answer') calls.set(x.w, (calls.get(x.w) ?? 1) - 1);
    if ([...calls.values()].filter((n) => n > 0).length >= 2)
      out.add('two memory stores with calls out at once');
  }
  return out;
}

/** The shapes of shells with no outbox a run reached, read from its log and the oracle's endings. */
function noOutboxShapes(run: Run): Set<string> {
  const out = new Set<string>();
  const log = run.w.log;
  const perTab = new Map<string, number>();
  for (const o of run.os.values()) {
    if (o.outbox) continue;
    const n = (perTab.get(o.tab) ?? 0) + 1;
    perTab.set(o.tab, n);
    if (n >= 3) out.add('three shells with no outbox in one tab');
    const mk = log.find((x) => x.k === 'mk' && x.shell === o.id);
    if (mk?.k === 'mk' && mk.via !== 'schedule')
      out.add('a shell with no outbox made inside a callback');
    const end = Math.min(o.T ?? Infinity, o.dead ?? Infinity);
    if (end !== Infinity && (o.startedAt === null || o.startedAt > end))
      out.add('a shell with no outbox ended before its boot finished');
    if (o.T === null) continue;
    const T = o.T;
    let wiped = -1;
    for (const c of o.clears) {
      if (c.i <= T) continue;
      const p = log.find(
        (x) => x.k === 'psettle' && x.shell === o.id && x.id === c.id,
      );
      if (p?.k !== 'psettle' || !p.ok) continue;
      if (o.kind === 'eject')
        out.add('a clear after an eject on a shell with no outbox');
      if (o.kind === 'outdated')
        out.add('a clear after an outdated ending on a shell with no outbox');
      if (o.kind === 'cleared')
        out.add(
          "a clear after its own clear's ending on a shell with no outbox",
        );
      if (wiped < 0) wiped = c.i;
    }
    if (o.closes.some((k) => k > T) && o.clears.some((c) => c.i > T))
      out.add('a close and a clear after an ending of a shell with no outbox');
    if (wiped >= 0 && o.waits.some((x) => x.i > wiped))
      out.add(
        'a waiter asked after a clear that resolved after an ending, no outbox',
      );
  }
  return out;
}

/** The broker's shapes a run reached, read from its log. */
function brokerShapes(run: Run): Set<string> {
  const log = run.w.log;
  const out = new Set<string>();
  const tabOf = (sh: string) => run.os.get(sh)?.tab ?? '';
  const mreq = new Map<number, Extract<SEv, { k: 'mreq' }>>();
  const judgedAt = new Map<string, number>();
  const unheard = new Map<number, number>();
  const asks = new Map<string, Set<number>>();
  const waiters = new Map<string, Set<number>>();
  const queuedGranted = new Map<string, number>();
  const queuedOut = new Map<string, number>();
  const state = new Map<string, string>();
  let lastHeard: { tab: string; j: number } | null = null;
  const cbShell = new Map<number, string>();
  const closedBy = new Map<number, Set<string>>();
  const holderOf = new Map<string, string>();
  const tabs = new Set(log.flatMap((x) => (x.k === 'mk' ? [x.tab] : [])));
  const shells = new Set(log.flatMap((x) => (x.k === 'mk' ? [x.shell] : [])));
  log.forEach((x, k) => {
    if (x.k === 'mreq') {
      mreq.set(x.req, x);
      state.set(x.tab, x.ifAvailable ? 'probing' : 'queued');
      if (!x.ifAvailable) queuedOut.set(x.tab, x.req);
      asks
        .get(x.tab)
        ?.forEach((n) => n === x.ask && asks.get(x.tab)?.delete(n));
    } else if (x.k === 'mgrant' || x.k === 'mnot') {
      judgedAt.set(`${x.req}:${x.k === 'mgrant' ? 'grant' : 'not'}`, k);
      unheard.set(x.req, k);
      if (x.k === 'mgrant' && queuedOut.get(x.tab) === x.req)
        queuedGranted.set(x.tab, x.req);
    } else if (x.k === 'mfree') judgedAt.set(`${x.req}:settle`, k);
    else if (x.k === 'mhear') {
      const j = judgedAt.get(`${x.req}:${x.what}`) ?? -1;
      if (lastHeard && lastHeard.tab !== x.tab && j < lastHeard.j)
        out.add('hearings of two tabs out of judgment order');
      lastHeard = { tab: x.tab, j };
      const r = mreq.get(x.req);
      if (r?.ifAvailable && x.what !== 'settle') {
        const from = unheard.get(x.req) ?? k;
        if (
          log
            .slice(from, k)
            .some((y) => y.k === 'lreq' && y.ifAvailable && y.tab === x.tab)
        )
          out.add(
            'a probe judged and heard with another ask of its tab arriving between',
          );
      }
      if (x.what === 'grant') {
        queuedGranted.delete(x.tab);
        if (queuedOut.get(x.tab) === x.req) queuedOut.delete(x.tab);
      }
      if (x.what === 'not') judgedAt.set(`${x.req}:settle`, k);
      if (x.what !== 'settle' || !judgedAt.has(`${x.req}:not`))
        state.set(x.tab, x.what === 'grant' ? 'held' : 'none');
    } else if (x.k === 'bback') {
      out.add(
        mreq.get(x.req)?.ifAvailable
          ? 'a grant given back because its asker ended'
          : 'a queued request with no taker reaching its turn',
      );
      state.set(x.tab, 'returning');
    } else if (x.k === 'mrel') state.set(x.tab, 'returning');
    else if (x.k === 'lreq') {
      const m = x.ifAvailable ? asks : waiters;
      const set = m.get(x.tab) ?? new Set<number>();
      m.set(x.tab, set);
      set.add(x.req);
      if (x.ifAvailable && set.size >= 2)
        out.add('two asks of one tab waiting in the broker at once');
    } else if (x.k === 'lgrant' || x.k === 'lnot' || x.k === 'lcancel') {
      const t = tabOf(x.shell);
      if (x.k === 'lgrant') holderOf.set(t, x.shell);
      asks.get(t)?.delete(x.req);
      waiters.get(t)?.delete(x.req);
      if (x.k === 'lnot' && x.local === 'held')
        out.add('a local answer by a live holder');
      if (x.k === 'lnot' && x.local === 'queued') {
        if (!(waiters.get(t)?.size ?? 0))
          out.add(
            'a waiter or an asker meeting a queued request that had no taker',
          );
        if (queuedGranted.has(t) && !(waiters.get(t)?.size ?? 0))
          out.add('the stale answer of the accepted limit');
      }
    } else if (x.k === 'lrel') {
      if (holderOf.get(tabOf(x.shell)) === x.shell)
        holderOf.delete(tabOf(x.shell));
    } else if (x.k === 'cb') cbShell.set(x.n, x.shell);
    else if (
      x.k === 'call' &&
      x.what === 'close' &&
      typeof x.via === 'number'
    ) {
      const by = cbShell.get(x.via);
      const t = tabOf(x.shell);
      const closed = closedBy.get(x.via) ?? new Set<string>();
      closedBy.set(x.via, closed);
      closed.add(x.shell);
      const made = log
        .slice(0, k)
        .flatMap((y) => (y.k === 'mk' && y.tab === t ? [y.shell] : []));
      if (made.length >= 2 && made.every((sh) => closed.has(sh)))
        out.add('a callback that closes every shell of its tab');
      if (by && by !== x.shell && run.os.get(x.shell)?.T === k) {
        out.add(
          `a callback that ends another shell of its tab, its broker ${state.get(t) ?? 'none'}`,
        );
        if (holderOf.get(t) === x.shell)
          out.add('a callback that ends the holder of its tab');
      }
    } else if (x.k === 'kill') {
      out.add(`a tab killed with its broker ${state.get(x.tab) ?? 'none'}`);
      asks.delete(x.tab);
      waiters.delete(x.tab);
    }
  });
  if (tabs.size === 1 && shells.size >= 3)
    out.add('one tab: three or more shells');
  if (tabs.size === 1 && log.some((x) => x.k === 'lnot' && x.local === 'held'))
    out.add('one tab: a local answer by a live holder');
  return out;
}
function shapesOf(run: Run): Map<string, number> {
  const out = new Map<string, number>();
  const add = (k: string) => out.set(k, (out.get(k) ?? 0) + 1);
  const log = run.w.log;
  for (const o of run.os.values()) {
    if (o.T !== null) add(`end ${o.kind} at ${o.stage}`);
    if (o.reason === 'moved') add('a shell ended moved');
    if (o.T === null && o.dead === null && o.cur?.startsWith('0:')) {
      const inst = o.cur.slice(2);
      if (
        run.w.durable.calls.some(
          (c) => c.inst === inst && c.kind !== 'get' && !c.answered,
        )
      )
        add('a store call never answered under a live shell');
    }
  }
  const kinds = new Map<number, CbKind>();
  let queued = 0;
  let holder: string | null = null;
  const live = new Set<string>();
  const out2 = new Set<string>();
  log.forEach((x, i) => {
    if (x.k === 'cb') kinds.set(x.n, x.kind);
    if (x.k === 'act' && x.act !== 'return')
      add(`${kinds.get(x.n)} callback: ${x.act}`);
    if (x.k === 'lreq' && !x.ifAvailable) queued++;
    if (
      (x.k === 'lgrant' &&
        log.some(
          (y, k) =>
            k < i && y.k === 'lreq' && y.req === x.req && !y.ifAvailable,
        )) ||
      (x.k === 'lcancel' &&
        log.some(
          (y, k) =>
            k < i && y.k === 'lreq' && y.req === x.req && !y.ifAvailable,
        ))
    )
      queued--;
    if (queued >= 3) add('three tabs queued');
    if (x.k === 'lgrant') holder = x.shell;
    if (x.k === 'lrel' && x.death && holder === x.shell) {
      const o = run.os.get(x.shell);
      const inst = o?.cur?.startsWith('0:') ? o.cur.slice(2) : null;
      const out = log.some(
        (y, k) =>
          k < i &&
          y.k === 'j' &&
          y.w === 0 &&
          y.e.k === 'issue' &&
          y.e.kind !== 'get' &&
          y.e.inst === inst &&
          !log.some(
            (z, q) =>
              q < i &&
              z.k === 'j' &&
              z.w === 0 &&
              z.e.k === 'answer' &&
              y.e.k === 'issue' &&
              z.e.call === y.e.call,
          ),
      );
      if (out) add('a tab killed holding the lock with a call out');
    }
    if (x.k === 'lrel' && holder === x.shell) holder = null;
    if (x.k === 'jopen' && x.w === 0) live.add(x.shell);
    if (
      x.k === 'jopen' &&
      x.w !== 0 &&
      run.os.get(x.shell)?.mode === 'ephemeral'
    )
      if (
        [...live].some((s) => {
          const o = run.os.get(s);
          return (
            o && (o.T === null || o.T > i) && (o.dead === null || o.dead > i)
          );
        })
      )
        out2.add('an ephemeral shell beside a durable one');
    if (x.k === 'psettle' && x.id.startsWith('C')) {
      const o = run.os.get(x.shell);
      const c = o?.clears.find((y) => y.id === x.id);
      if (o && c && o.T !== null && c.i > o.T)
        add(`a clear after an ending: ${x.ok ? 'resolved' : x.reason}`);
    }
  });
  for (const k of out2) add(k);
  const clearCalls = new Map<string, OShell>();
  log.forEach((x, i) => {
    if (x.k !== 'j') return;
    const key = x.w + ':' + x.e.inst;
    const o = [...run.os.values()].find(
      (y) => y.journals.has(key) && y.journals.get(key) !== 'fresh',
    );
    if (!o) return;
    if (x.e.k === 'issue' && x.e.kind !== 'get' && isClearValue(x.e.value))
      clearCalls.set(x.w + ':' + x.e.call, o);
    if (x.e.k === 'answer' && clearCalls.has(x.w + ':' + x.e.call))
      add(`a clear batch answered ${x.e.answer}`);
    void i;
  });
  for (const o of run.os.values()) {
    if (
      o.clearAt !== null &&
      o.T !== null &&
      o.T > o.clearAt &&
      o.kind === 'close'
    )
      add('a close during clearing');
    if (o.kind === 'cleared' && o.heldAtT !== null && o.T !== null) {
      const T = o.T;
      const rel = log.findIndex(
        (x, k) => k > T && x.k === 'lrel' && x.req === o.heldAtT,
      );
      const g =
        rel < 0
          ? -1
          : log.findIndex(
              (x, k) => k > rel && x.k === 'lgrant' && x.shell !== o.id,
            );
      if (g >= 0 && !log.slice(rel, g).some((x) => x.k === 'lgrant'))
        add('a tab granted after a clear');
    }
    if (o.T !== null && o.loadOutAtT && o.curAtT) {
      const T = o.T;
      const [wi, inst] = o.curAtT.split(':');
      const gets = log.filter(
        (x, k) =>
          k < T &&
          x.k === 'j' &&
          String(x.w) === wi &&
          x.e.inst === inst &&
          x.e.k === 'answer' &&
          x.e.answer === 'read',
      ).length;
      const open = o.waits.some((wt) => {
        const st = log.findIndex((x) => x.k === 'psettle' && x.id === wt.id);
        return st < 0 || st > T;
      });
      if (gets === 1 && open)
        add("an ending between the load's two reads with a waiter open");
    }
  }
  const stepIx: number[] = [];
  let st = 0;
  log.forEach((x, i) => {
    if (x.k === 'step') st = i;
    stepIx[i] = st;
  });
  const sameStepAs = (a: number, b: number) => stepIx[a] === stepIx[b];
  const calls: { inst: string; from: number; to: number }[] = [];
  const callAt = new Map<number, number>();
  log.forEach((y, k) => {
    if (y.k !== 'j' || y.w !== 0) return;
    if (y.e.k === 'issue' && y.e.kind !== 'get') {
      callAt.set(y.e.call, calls.length);
      calls.push({ inst: y.e.inst, from: k, to: Infinity });
    } else if (y.e.k === 'answer' && callAt.has(y.e.call))
      calls[callAt.get(y.e.call) as number].to = k;
  });
  const outAt = (inst: string, at: number) =>
    calls.some((c) => c.inst === inst && c.from < at && c.to >= at);
  for (const o of run.os.values()) {
    const inst = o.durable?.slice(2);
    for (const c of o.clears) {
      if (c.started && inst && o.cur === o.durable && outAt(inst, c.i))
        add("a clear while running with an append in the store's hands");
      if (
        !c.started &&
        o.clearAt !== null &&
        o.startedAt !== null &&
        c.i < o.startedAt &&
        sameStepAs(o.clearAt, o.startedAt)
      )
        add('a clear asked before the start began at the start');
      if (o.T !== null && c.i > o.T) {
        const st2 = log.findIndex(
          (x) => x.k === 'psettle' && x.id === c.id && !x.ok,
        );
        const cl = o.closes.find((k) => k > c.i);
        if (
          st2 > 0 &&
          cl !== undefined &&
          cl < st2 &&
          !sameStepAs(c.i, st2) &&
          (log[st2] as { reason: string | null }).reason === 'closed'
        )
          add('a clear after an ending ended by a close');
      }
    }
    if (o.earlyRel.length)
      add('a fallback to a memory journal let the lock go');
    if (o.T !== null) {
      const tx = log[o.T];
      if (tx.k === 'call' && typeof tx.via === 'number') {
        const cb = log.find((x) => x.k === 'cb' && x.n === tx.via) as
          | Extract<SEv, { k: 'cb' }>
          | undefined;
        if (
          cb &&
          cb.kind === 'status' &&
          (cb.args[0] as number) < STATUS_LISTENERS - 1
        )
          add('an ending inside a status change being delivered');
      }
    }
  }
  const s6 = new Set<number>();
  let heldFor: number | null = null;
  let queuedNow = 0;
  const qreq = new Set<number>();
  log.forEach((x, i) => {
    if (x.k === 'step' && x.what.startsWith('read ') && run.w.cfg.orderly) {
      const nx = log[i + 1];
      if (nx && nx.k === 'j' && nx.e.k === 'land')
        add("orderly: an ended shell's call landed before a read");
    }
    if (x.k === 'j' && x.w === 0 && x.e.k === 'issue' && x.e.key === 'j:snap')
      if (x.e.kind !== 'get') add('a snapshot claim in the stored journal');
    if (x.k === 'lreq') {
      const o = run.os.get(x.shell);
      if (o && o.T !== null && i > o.T) s6.add(x.req);
      if (!x.ifAvailable) {
        qreq.add(x.req);
        queuedNow++;
      }
    }
    if ((x.k === 'lgrant' || x.k === 'lcancel') && qreq.delete(x.req))
      queuedNow--;
    if (x.k === 'lgrant' && s6.has(x.req)) heldFor = x.req;
    if (x.k === 'lrel' && x.req === heldFor) heldFor = null;
    if (heldFor !== null && queuedNow > 0)
      add('a clear after an ending holds the lock while a tab is queued');
    if (x.k === 'step' && run.w.cfg.locks) {
      const tabs = new Set<string>();
      for (const o of run.os.values()) {
        if (o.mode === 'off' || (o.dead !== null && o.dead < i)) continue;
        const inst = o.durable?.slice(2);
        if (inst && outAt(inst, i)) tabs.add(o.tab);
      }
      if (tabs.size >= 2)
        add('two tabs each with a call in the store under a lock manager');
    }
    if (x.k === 'cb' && x.kind === 'send') add('a send');
    if (x.k === 'call' && x.what === 'connect') {
      const t = log.findIndex(
        (y, k) =>
          k > i && sameStepAs(k, i) && y.k === 'cb' && y.kind === 'transport',
      );
      if (t > 0) add('a reconnect calls the transport factory');
    }
  });
  if (run.w.shells.length < run.w.cap)
    add('a run that ends below its cap of shells');
  for (const x of log) if (x.k === 'thrown') add(`a thrown ${x.what}`);
  if (log.some((x) => x.k === 'reportFail')) add('a reporter that threw');
  for (const o of run.os.values()) {
    for (const [key, r] of o.journals) {
      if (r !== 'fresh') continue;
      const [wi, inst] = key.split(':');
      const op = log.findIndex(
        (x) => x.k === 'jopen' && String(x.w) === wi && x.inst === inst,
      );
      const L = log.findIndex(
        (x) =>
          x.k === 'j' &&
          String(x.w) === wi &&
          x.e.k === 'settle' &&
          x.e.hid === 'L' + inst,
      );
      const K = o.closes.find((k) => k > op);
      if (K !== undefined && (L < 0 || L > K))
        add('a fresh load ended by a close');
    }
    if (o.T === null) continue;
    const outs = o.clears
      .filter((c) => c.i > (o.T as number))
      .map((c) => {
        const st = log.find((x) => x.k === 'psettle' && x.id === c.id);
        return st && st.k === 'psettle'
          ? st.ok
            ? 'resolved'
            : st.reason
          : null;
      });
    for (let k = 1; k < outs.length; k++)
      if (
        outs[k] === 'resolved' &&
        (outs[k - 1] === 'resolved' || outs[k - 1] === 'storage')
      )
        add(`a clear after an ending resolved after one that ${outs[k - 1]}`);
  }
  for (const [i, x] of log.entries())
    if (x.k === 'call' && x.what === 'drop') {
      const nx = log
        .slice(i + 1)
        .find(
          (y) => y.k === 'cb' && y.shell === x.shell && y.kind === 'status',
        );
      if (nx && nx.k === 'cb' && nx.args[1] === 'reconnecting')
        add('a drop told reconnecting');
    }
  for (const p of run.pending)
    add(`a promise pending at the end: ${p.why.split(' (')[0]}`);
  for (const k of brokerShapes(run)) add(k);
  for (const k of memoryShapes(run)) add(k);
  for (const k of noOutboxShapes(run)) add(k);
  const cbs = new Map<number, Extract<SEv, { k: 'cb' }>>();
  const inCb = new Set<string>();
  for (const x of log) {
    if (x.k === 'cb') cbs.set(x.n, x);
    const via = x.k === 'mk' || x.k === 'call' ? x.via : 'schedule';
    const cb = typeof via === 'number' ? cbs.get(via) : undefined;
    if (!cb) continue;
    const where =
      cb.kind === 'eject'
        ? 'inside onEject'
        : cb.kind === 'status' && cb.args[1] === 'closed'
          ? "in a close's turn"
          : null;
    const mode = run.os.get(cb.shell)?.mode;
    if (where && x.k === 'mk') inCb.add(`a new ${mode} shell ${where}`);
    if (where && x.k === 'call' && x.what === 'clear')
      inCb.add(`a clear of a ${mode} shell ${where}`);
  }
  for (const k of inCb) add(k);
  for (const k of handOverShapes(run)) add(k);
  return out;
}
/** What the runs' endings handed over, read from the log. */
function handOverShapes(run: Run): Set<string> {
  const log = run.w.log;
  const out = new Set<string>();
  const shellOf = new Map<string, string>();
  for (const x of log)
    if (x.k === 'jopen') shellOf.set(x.w + ':' + x.inst, x.shell);
  type Issue = Extract<Ev, { k: 'issue' }>;
  const outAt = (key: string, i: number, kind: (e: Issue) => boolean) =>
    log.some((y, k) => {
      if (k >= i || y.k !== 'j' || y.e.k !== 'issue') return false;
      if (y.w + ':' + y.e.inst !== key || !kind(y.e)) return false;
      const c = y.w + ':' + y.e.call;
      return !log.some(
        (z, q) =>
          q < i &&
          z.k === 'j' &&
          z.e.k === 'answer' &&
          z.w + ':' + z.e.call === c,
      );
    });
  for (const h of handedIn(log)) {
    const x = log[h];
    if (x.k !== 'j' || x.e.k !== 'issue') continue;
    const e = x.e;
    const key = x.w + ':' + e.inst;
    const o = run.os.get(shellOf.get(key) ?? '');
    if (!o) continue;
    const clear = isClearValue(e.value);
    if (o.curAtT !== key)
      out.add("a hand-over of a clear after an ending's fresh instance");
    else if (o.clearAt !== null && clear)
      out.add(
        `a hand-over of a clear batch at an ending while clearing: ${o.kind}`,
      );
    else out.add(`a hand-over at an ending: ${o.kind}`);
    if (outAt(key, h, (y) => y.key === SNAP))
      out.add('a hand-over beside its own snapshot claim');
    const c = x.w + ':' + e.call;
    const land = log.findIndex(
      (y) => y.k === 'j' && y.e.k === 'land' && y.w + ':' + y.e.call === c,
    );
    const landed = land < 0 ? null : log[land];
    out.add(
      landed?.k === 'j' && landed.e.k === 'land'
        ? `a handed-over claim landed ${landed.e.result}`
        : 'a handed-over claim never landed',
    );
    if (x.w !== 0 || !landed) continue;
    const recs = new Set(
      (oBatches(e.value)?.at(-1)?.records ?? []) as readonly unknown[],
    );
    for (const [k, y] of log.entries()) {
      if (k <= land || y.k !== 'j' || y.w !== 0 || y.e.k !== 'settle') continue;
      if (!y.e.ok || y.e.hid !== 'L' + y.e.inst || !recs.size) continue;
      const st = (y.e.value as Loaded).state as readonly unknown[];
      if ([...recs].every((r) => st.includes(r)))
        out.add('a later load holds a handed-over write');
    }
    for (const n of run.os.values()) {
      if (n === o || n.reason !== MOVED || n.T === null || n.T < land) continue;
      const firstRead = log.findIndex(
        (y) =>
          y.k === 'j' &&
          y.w === 0 &&
          y.e.k === 'issue' &&
          y.e.kind === 'get' &&
          shellOf.get('0:' + y.e.inst) === n.id,
      );
      if (firstRead > h && firstRead < land)
        out.add(
          "a next shell's load before a handed-over claim landed, then moved",
        );
    }
  }
  for (const o of run.os.values()) {
    const T = o.T;
    if (T === null || !o.curAtT || !o.curOpenAtT) continue;
    const key = o.curAtT;
    const handedHere = [...handedIn(log)].some((h) => {
      const x = log[h];
      return x.k === 'j' && x.w + ':' + x.e.inst === key;
    });
    if (
      !handedHere &&
      outAt(key, T, (y) => y.kind !== 'get' && y.key === LOG) &&
      log.some(
        (y, k) =>
          k < T &&
          y.k === 'j' &&
          y.e.k === 'record' &&
          y.w + ':' + y.e.inst === key &&
          k >
            log.findLastIndex(
              (z, q) =>
                q < T &&
                z.k === 'j' &&
                z.e.k === 'issue' &&
                z.w + ':' + z.e.inst === key,
            ),
      )
    )
      out.add('an ending with an append out and a group queued behind it');
    if (o.loadOutAtT) out.add('an ending with its load in flight');
  }
  return out;
}

const REACH: readonly (readonly [string, number])[] = [
  [
    'a probe judged and heard with another ask of its tab arriving between',
    188,
  ],
  ['two asks of one tab waiting in the broker at once', 51],
  ['a grant given back because its asker ended', 194],
  ['a queued request with no taker reaching its turn', 183],
  ['a waiter or an asker meeting a queued request that had no taker', 230],
  ['the stale answer of the accepted limit', 47],
  ['a local answer by a live holder', 196],
  ['hearings of two tabs out of judgment order', 497],
  ['a tab killed with its broker none', 19],
  ['a tab killed with its broker probing', 148],
  ['a tab killed with its broker queued', 114],
  ['a tab killed with its broker held', 26],
  ['a tab killed with its broker returning', 30],
  ['a callback that ends another shell of its tab, its broker none', 10],
  ['a callback that ends another shell of its tab, its broker probing', 20],
  ['a callback that ends another shell of its tab, its broker queued', 12],
  ['a callback that ends another shell of its tab, its broker held', 59],
  ['a callback that ends another shell of its tab, its broker returning', 20],
  ['a callback that ends the holder of its tab', 49],
  ['a callback that closes every shell of its tab', 99],
  ['one tab: three or more shells', 55],
  ['one tab: a local answer by a live holder', 42],
  ['end close at probe', 292],
  ['end close at queued', 436],
  ['end close at del', 207],
  ['end close at load', 318],
  ['end close at born', 227],
  ['end close at start', 88],
  ['end close at live', 256],
  ['end boot at born', 133],
  ['end eject at live', 48],
  ['end outdated at live', 40],
  ['end storage at live', 118],
  ['end cleared at live', 327],
  ['status callback: throw', 420],
  ['status callback: close', 405],
  ['status callback: clear', 410],
  ['status callback: write', 414],
  ['status callback: shell', 369],
  ['eject callback: throw', 50],
  ['eject callback: close', 46],
  ['eject callback: clear', 45],
  ['eject callback: write', 44],
  ['eject callback: shell', 25],
  ['health callback: throw', 177],
  ['health callback: close', 174],
  ['health callback: clear', 168],
  ['health callback: write', 157],
  ['health callback: shell', 127],
  ['transport callback: throw', 41],
  ['transport callback: close', 42],
  ['transport callback: clear', 45],
  ['transport callback: write', 39],
  ['transport callback: shell', 18],
  ['send callback: throw', 32],
  ['send callback: close', 31],
  ['send callback: clear', 23],
  ['send callback: write', 23],
  ['send callback: shell', 17],
  ['three tabs queued', 148],
  ['a tab killed holding the lock with a call out', 3],
  ['a clear after an ending: resolved', 30],
  ['a clear after an ending: busy', 41],
  ['a clear after an ending: moved', 17],
  ['a clear after an ending: closed', 548],
  ['a clear after an ending: storage', 7],
  ['a shell ended moved', 62],
  ['a store call never answered under a live shell', 10],
  ['an ephemeral shell beside a durable one', 87],
  ['a clear batch answered stored', 340],
  ['a clear batch answered refused', 18],
  ['a clear batch answered unknown', 61],
  ['a close during clearing', 64],
  ['a tab granted after a clear', 128],
  ["an ending between the load's two reads with a waiter open", 172],
  ["a clear while running with an append in the store's hands", 20],
  ["orderly: an ended shell's call landed before a read", 6],
  ['a snapshot claim in the stored journal', 88],
  ['two tabs each with a call in the store under a lock manager', 4],
  ['a run that ends below its cap of shells', 189],
  ['a clear after an ending holds the lock while a tab is queued', 2],
  ['a clear after an ending ended by a close', 26],
  ['a fallback to a memory journal let the lock go', 37],
  ['a clear asked before the start began at the start', 315],
  ['an ending inside a status change being delivered', 165],
  ['a reconnect calls the transport factory', 14],
  ['a send', 220],
  ['a promise pending at the end: a store call never answered', 9],
  ['a promise pending at the end: a delete never answered', 8],
  ['a promise pending at the end: a lock request never answered', 26],
  ['a thrown string', 246],
  ['a thrown undefined', 241],
  ['a thrown object', 241],
  ['a reporter that threw', 281],
  ['a fresh load ended by a close', 18],
  ['a clear after an ending resolved after one that resolved', 16],
  ['a clear after an ending resolved after one that storage', 5],
  ['a drop told reconnecting', 32],
  ["a clear of a ephemeral shell in a close's turn", 45],
  ["a clear of a off shell in a close's turn", 10],
  ["a clear of a queue shell in a close's turn", 230],
  ['a clear of a ephemeral shell inside onEject', 14],
  ['a clear of a off shell inside onEject', 3],
  ['a clear of a queue shell inside onEject', 37],
  ["a new ephemeral shell in a close's turn", 35],
  ["a new off shell in a close's turn", 12],
  ["a new queue shell in a close's turn", 191],
  ['a new ephemeral shell inside onEject', 9],
  ['a new off shell inside onEject', 2],
  ['a new queue shell inside onEject', 25],
  ['a hand-over at an ending: close', 233],
  ['a hand-over at an ending: eject', 5],
  ['a hand-over at an ending: outdated', 2],
  ['a hand-over of a clear batch at an ending while clearing: close', 49],
  ['a hand-over of a clear batch at an ending while clearing: eject', 3],
  ['a hand-over of a clear batch at an ending while clearing: outdated', 9],
  ["a hand-over of a clear after an ending's fresh instance", 1],
  ['a handed-over claim landed stored', 263],
  ['a handed-over claim landed refused', 24],
  ['a later load holds a handed-over write', 180],
  ["a next shell's load before a handed-over claim landed, then moved", 17],
  ['an ending with an append out and a group queued behind it', 15],
  ['an ending with its load in flight', 314],
  ['two memory stores with calls out at once', 37],
  ['a clear after an eject on a shell with no outbox', 40],
  ['a clear after an outdated ending on a shell with no outbox', 15],
  ["a clear after its own clear's ending on a shell with no outbox", 97],
  ['a waiter asked after a clear that resolved after an ending, no outbox', 90],
  ['a close and a clear after an ending of a shell with no outbox', 101],
  ['a shell with no outbox ended before its boot finished', 42],
  ['a shell with no outbox made inside a callback', 94],
  ['three shells with no outbox in one tab', 89],
];

describe('MODEL shell: the faithful sweeps reach every listed shape, each above a stated minimum', () => {
  const counts = new Map<string, number>();
  const total = () => {
    if (counts.size) return counts;
    for (const name of ALL_SWEEPS)
      for (const run of sweep(name).runs)
        for (const [k, n] of shapesOf(run))
          counts.set(k, (counts.get(k) ?? 0) + (n > 0 ? 1 : 0));
    return counts;
  };
  const c = total();
  for (const [k, min] of REACH)
    it(`${k}: in ${c.get(k) ?? 0} runs of ${ALL_SWEEPS.reduce((a, n) => a + SWEEP_SEEDS[n], 0)}, at least ${min}`, () => {
      expect(c.get(k) ?? 0).toBeGreaterThanOrEqual(min);
    });
});
