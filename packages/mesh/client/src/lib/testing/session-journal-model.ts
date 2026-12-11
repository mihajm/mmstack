/**
 * A pure reference model of a sync client that records every fact in a journal and releases a send only after its
 * record is on storage. A design record: it imports nothing and judges no library code.
 * Its properties live in `session-journal.model.spec.ts`.
 *
 * Reports are state: the client lists `unstored` every own write whose durable verdict is refused or
 * discarded and that has no `reported` record, in the order of the writes' own records (the order they were made in,
 * not the order their verdicts arrived in); an entry is listed once its `judged` is durable and stays
 * listed across reboots and compactions; the application dismisses an entry, which records `reported`, and the entry
 * leaves the list when that record is submitted. A dismissal in a session that has ended records nothing: the entry
 * stays listed and is listed again at the next boot. A subsumed conflict, a seed's own outcome and a
 * superseded seed have no entry. A cleared journal lists nothing. There is no report callback.
 *
 * Abstractions (what the encoding fixes or leaves out):
 *  - values are abstract: a write is an identity, a path, a bump flag, an epoch, the dots it cites, the
 *    generation it is bound to, a content tag and a schema flag. The relay keeps per path the epoch, the newest
 *    admitted dot and one sibling per origin.
 *  - the client's view of a path is the set of siblings it holds there, one per origin, each with
 *    its dot and epoch: a snapshot welcome's siblings; changed by every frame it takes (a peer's write, each write a
 *    delta carries, the admission of its own pending write), each removing its origin's sibling and the dots it cites
 *    and adding itself, as the relay's register does; then its own writes still in the store over it, in record order
 *    (the pending ones and the refused ones kept, below). A write minted there cites every sibling and takes the
 *    highest epoch among them and the floor, plus one for a bump. A peer frame and a delta's writes carry their cites.
 *    A seed is the root's register, not a sibling at any path: it drops every path's siblings, so a write after it
 *    cites only what came at its path since, and no write ever cites a seed (the relay keeps it at every path, marked).
 *    A pending seed a snapshot of a room that is not empty replaced, and what it parked then, are not in the view.
 *    A held edit sees only the held edits before it in its hold.
 *  - one room, one client process at a time (a second one only in a pinned row), one peer member whose writes
 *    the relay admits at once; the room starts NOT empty (emptiness is a relay field a checkpoint may restore).
 *  - the relay keeps admitted versions per origin as ranges (this generation's, and the lineage's receipts) and
 *    judges a cite as the real relay's `admits` does, every stamp read as its write's version (an origin's stamps
 *    rise with its versions): a dot at or below its origin's bound from the cut (`pre`: the highest version the room
 *    ever admitted from it and the registers that entered the generation hold; at a restore without its record, the
 *    registers alone) is covered only by the extent the cut froze at the citing path; a later one when it lies between
 *    the origin's first admitted version of the generation and its highest (the settled version), a refused version in
 *    a hole included. The relay refuses `order` a version at or below the bound (the stamp gate). A snapshot welcome
 *    carries this evidence. The explicit dots (`known`) and a cut that collects one path's are kept for the delta
 *    welcome and the pins; no verdict reads them.
 *  - the client keeps the evidence as the real one does: a snapshot's, then every envelope of another origin it takes
 *    (a frame, a delta's writes) and every own write at its record; it pre-checks only after a snapshot installed in
 *    the boot. The replay bar: at the install of a snapshot of a room that is not empty, after the receipts, an own
 *    pending write whose version is at or below its origin's settled version or bound in the snapshot is judged
 *    `uncovered`, handed over on this connection or not; a write that continues joins the evidence before the next one
 *    is checked.
 *  - the relay writes rows (admissions, remembered refusals, cuts, a restore row) of which a prefix is durable;
 *    answers, broadcasts and welcomes wait in one queue behind their row. A `schema` answer (a seed's drop, a hello's
 *    reject) is no row and takes no sequence number but waits in that queue behind everything ahead of it;
 *    the other drops (`generation`, `order`, the host's `compacting`) are answered at once. A relay crash keeps
 *    the durable rows and closes every connection. A broadcast goes to the members only (the connections whose hello
 *    the relay took and did not reject) at the time it is queued, so on each it leaves behind that connection's
 *    welcome, which takes its queue place at the hello; the old stub, which released to every open
 *    connection, is the labeled broken environment `relayBroadcastsToAll`. A cut's unprompted snapshot goes to the
 *    members present at the cut too; the broken environment, being the old stub, sends it
 *    to every open connection.
 *  - the journal toy starts an idle journal's append at the end of the turn that submitted to it (one schedule
 *    step is one turn); a compaction writes its snapshot in one step and prunes in the same or a later one.
 *  - an install and the status hooks it fires run in one step; a hook runs after the install's group was
 *    submitted, never between its records.
 *  - the handshake: each hello carries an id per connection, the boot's schema version, and names the instance the
 *    client holds with its sequence number (or nothing, when it holds none or owes a snapshot); the answer is a
 *    snapshot, delta or up-to-date welcome echoing the id, a delta or up-to-date one only when the hello names the
 *    room's instance; every welcome carries the room's schema version; a cut sends an unprompted snapshot. A hello whose version is below the room's is rejected `schema`
 *    through the queue: it joins nothing and displaces nobody, and the client ends as outdated.
 *    The handshake is never suspended, has no timeout and no id validation. An envelope is stamped with the lineage,
 *    instance and index of the generation it was handed into, and a drop echoes that stamp.
 *  - the room policy, presence, directs and votes are not modeled, except the host's right to bump: world
 *    state, no row; by default every client may bump everywhere, the act `policy` switches it for the clients at a
 *    path, and peers always may. The relay refuses `epoch-bump` a write whose epoch is above the baseline at its path
 *    (the register's epoch: the highest admitted there in the room's content, carried through a cut by the rows) when
 *    its writer may not bump there, before the cite test; it never refuses an epoch for being low. A register keeps one
 *    sibling per origin with its epoch; a snapshot welcome carries the siblings, a delta its admitted writes with their
 *    cites, an up-to-date one nothing.
 *  - the floors are a fold over records, one at a time. State: the own evidence, the settled floor, one
 *    bit (the last `adopted` changed the generation, decided by the instance) and the writes a seed carries. An
 *    `adopted` of another generation (or the first) sets the evidence to its own (a snapshot install of a room that is
 *    not empty records, per path where the snapshot holds a sibling of the client's own origin, that sibling's epoch;
 *    an empty welcome records none) and empties the settled floor; one of the generation held changes neither. An
 *    `acked` raises the settled floor at its path to its epoch unless it came from receipts (`receipt`) while the bit
 *    is set, or a seed carries the write. The floor at a path is the highest of the evidence, the settled floor and
 *    the epochs there of the pending own writes no seed carries, bumped or not. A compaction keeps the state, not the
 *    acknowledged writes. Nothing happens at a `seed` record beyond what it carries. The spec judges these floors at the
 *    relay (laws E1 and E7): an admitted own write never replaces its origin's sibling below
 *    that sibling's epoch, and an own plain write is refused `epoch-bump` only where its own live sibling at the mint
 *    is a write the relay refused, or where it was bound to an older generation and continues by eligibility. A cut keeps
 *    every register here (no tombstones; a discard cut keeps the document), so a baseline falls only at a relay crash
 *    that loses rows, an eviction or a lineage stored as empty.
 *  - room creation: a seed is a `write` marked `seed` (one root set at epoch 0: at the relay it becomes every path's
 *    register alone, its sibling marked as the root's; no client view holds it at a path), stored with a `seed` record (what it carries) in one group after its `adopted`. The relay
 *    stub tests `empty` for a marked seed after `order` and before the host's `compacting`; `'seeded'` is a row,
 *    remembered, released behind durability. No `seed-shape` validation. An empty room with no members may be evicted.
 *    While the last welcome a boot installed said `empty` and no own seed was admitted since, only a seed is sent;
 *    this is memory of the boot, not folded: a reboot sends nothing before its welcome anyway.
 *  - not modeled at minting: the op-log flush, the emit-side policy (no seed is ever rejected by it), the store's
 *    value (a seed is a root set with a content tag).
 *  - not modeled at boot: the filter for a restored write the boot cannot send (another writer, protocol or policy
 *    version), so the reason `'incompatible'` never arises: the model has no writer, protocol or policy
 *    version.
 *  - what a seed carried is discarded only when the seed is lost (`'seeded'`, fenced) AND a snapshot of
 *    a room that is not empty has replaced the store. The fold keeps a seed lost to `'seeded'` and not yet decided
 *    (`lost`: the newest seed, judged `'seeded'` or `order`, with no `adopted` stored after that judgement); the next install
 *    decides (not empty: discarded and reported; empty: the next seed carries them). The parking window:
 *    from the record that judges a seed lost until the next `adopted`, every own write recorded joins what
 *    the seed parked: it is not sent, a non-empty snapshot discards it with a report in that install's group, an empty
 *    welcome's seed carries it. Which seeds a non-empty snapshot
 *    replaced the store for, and which keys it removed, is memory of the boot: a reboot rebuilds its store from its
 *    first welcome and the pending tail, which holds the carried entries again.
 *  - contested, then superseded: the superseding seed neither carries the writes the contested snapshot
 *    removed (they are discarded and reported there) nor inherits the old seed's carried conflicts (they are offered
 *    there, never closed `subsumed`).
 *  - refused effects are removed by every installed snapshot of a room that is not empty, prompted or not (a cut
 *    before the owed hello's answer included); the debt is cleared only by that answer.
 *  - schema versions: the room has one (0 at birth; a migration cut raises it by one, an
 *    empty room stays empty; a seed admitted above it raises it to the seed's own, stored on its admission row, and
 *    a seed never cuts; a rehydrated checkpoint keeps it; a room above 0 is never evicted) and each boot has one
 *    (raised only by a crash that upgrades). A `seed` record keeps the version it was minted under and its envelope
 *    carries it; a boot of another version never hands that seed over: an empty welcome supersedes it, a welcome that
 *    is not empty and does not name it fences it. An ordinary envelope carries no version and a faithful relay never
 *    tests it at the schema step; the write's schema flag is read only by the labeled defensive relay
 *    (`relayDropsOrdinarySchema`), which drops an ordinary write `schema`, so that the client's handling of that drop
 *    stays reachable as a defense. The relay tests a marked seed's stamp against the room's version at the schema step
 *    (after the generation fence, before duplicate and the empty test). An old boot is fenced at its hello, or by a
 *    welcome above its version (an unprompted cut welcome after a migration cut); a seed of an old boot
 *    meets a newer room only in a race (its hello judged before a migration cut, its seed handed over before the cut's
 *    welcome is taken). A seed dropped `schema`, a hello rejected `schema`, or a welcome above the boot's version
 *    ends the session as outdated: no record, no listing, no offer, nothing more handed over; the seed and what it
 *    carries and parks stay pending. Such a welcome is not installed: the held generation, evidence and store stay
 *    as they were before it.
 *  - a checkpoint without generation fields: the host restores the latest durable state without
 *    them; the relay's boot writes ONE restore row (a cut-kind row, reason restore) at the next sequence number that
 *    names a new lineage and instance, index 0, replay base 0; every welcome and queued answer waits behind it; a
 *    relay crash that loses it boots into another new lineage. The restore keeps the registers and their dots, the
 *    schema version, the sequence number and emptiness as stored, and forgets every other dot, the admitted ranges,
 *    receipts and refusals. An eviction is not a restore: it deletes the room, and the next join creates a new one.
 *  - a seed dropped `order` is lost as a `'seeded'` seed is: stored as `judged order`, the relay's
 *    own answer, and folded as a lost seed exactly as `judged seeded` is; never listed, a snapshot owed, what it
 *    carried decided as above for what a seed carried. No route through the client's queue reaches it here.
 *  - a session ends once (the first ending stands): of storage failure, a clear's wipe, outdated and
 *    `close()` while clearing, the first sets the reason and a later one keeps it. A clearing session has not ended
 *    yet (below). Outdated never follows the others here: each closes the connection, and a clearing session takes no
 *    frame into its state, so no seed's `schema` drop reaches it.
 *  - the flag `compactAtEveryGroup` is a second faithful form of the client, not a mutant: after every
 *    group the client submits, its in-memory state is replaced by `compactState` of itself, and the journal compacts
 *    its durable state after every group it lands or loads. It shows whether a state kept compact changes what an
 *    observer sees; it does not model the real fold, which keeps its state compact at every record and is the
 *    transcription's subject. Every faithful pin and the faithful sweep hold under it.
 *  - the acknowledgement API: `acked()`, `hasUnacked()` and `whenAcked()` read the DURABLE state's
 *    pending own writes, plus whether the journal holds a submitted `write` that has not landed (memory of the boot
 *    outside the fold), never the in-memory order; the same code with and without the flag.
 *  - every answer of the relay about an own write the in-memory state does not hold as pending is ignored, a drop
 *    (not `generation`) or a refusal (`citation`, `epoch-bump`, `'seeded'`): no verdict, no refused effect, no debt
 *    (a write has one terminal verdict, the first). Decided from "pending in the state", so
 *    the same with and without the flag. A duplicate answer is an admission and is read as one.
 *  - an envelope frame (a peer's write) taken on a connection before that connection's welcome is dropped: the view,
 *    the registers, the sequence knowledge and the records are untouched; the welcome carries whatever
 *    was admitted before it. Through the faithful stub no such frame arrives.
 *  - held conflicts are listed in the order of the writes' own records: `heldConflicts`, the
 *    offered list and its notices, and the conflicts a seed carries; a compaction keeps that order, so it is the same
 *    in memory, after a compaction and after a reboot.
 *  - `clear()` closes the journal at once and its answers stand at once (nothing more sent, `hasUnacked()` false,
 *    waiters pending reject `'cleared'` and each asked since rejects at once, nothing listed in `unstored` or
 *    `conflicts()`, a local write not taken); storage is wiped only once the append in flight has landed, and a crash
 *    before that leaves the journal as it was: the next boot continues it and sends its pending writes. The next
 *    boot's journal is empty only once the clear has landed. The session: with nothing
 *    in flight the wipe is stored in the step of the call, and the session ends `'cleared'` and closes its connection
 *    there; with a batch in flight it is CLEARING from the call until the wipe: it hands nothing over (no write, no
 *    hello, no answer), opens no connection, tells the application nothing, and its connection stays up, so a frame
 *    handed over before the call still reaches the relay and is judged there, and a frame that arrives is taken and
 *    changes nothing. A connection lost then is gone and nothing follows. The world tells the client of each landing
 *    (`afterLand`): at the wipe the session ends `'cleared'` and closes its connection in that step. A batch that fails
 *    first ends it by storage; `close()` first ends it `'closed'` and closes the journal: the
 *    wipe that waits behind the batch in flight is dropped, the batch still lands, fails or is lost at a crash, and
 *    the next boot continues the same origin with that batch's writes pending. A waiter keeps `'cleared'` whatever
 *    ends it. The model has no timer, so "no timer acts" holds by construction. Each frame a boot takes into its
 *    state is an event of the world (`applied`), so a law reads it instead of the client's fields.
 *  - mutants for the parking window, the drop before a welcome and the acknowledgement API: the parking window kept past the install that decides it
 *    (`lostSeedKeptPastInstall`), a parked write discarded with its `reported` in the same group
 *    (`parkedDiscardedUnlisted`), the drop before a welcome keyed by the boot (`dropKeyedByBoot`), the acknowledgement
 *    API ignoring a submitted write that has not landed (`ackedIgnoresUnlanded`). `newGenSticky` was removed: it was
 *    `receiptAckNeverCounts` in every world.
 *  - the client's view after a verdict: a write the relay refused and a seed lost to
 *    `'seeded'` or `order` stay in the store, newest or not, until a snapshot of a room that is not empty replaces the
 *    store (memory of the boot: a reboot restores the pending writes only). A seed a snapshot replaced while it was
 *    pending is out of the store at its loss. The view reads the pending writes and these, in record order
 *    (`ownInStore`): each removes the dots it cites; the newest own write at the path is the writer's own
 *    sibling, and one a later own write there superseded adds none.
 *  - a waiter pending when an own write is judged refused or discarded is rejected `refused` once that `judged` record
 *    is stored; a waiter opened later is not affected by it. The real client's reason is
 *    `refused: <reason>`.
 *  - mutants for a verdict's effect on waiters and the view, and for a cleared journal, the old behaviors: `refusalResolvesWaiters`, `refusedLeavesView`,
 *    `conflictsAfterClear`.
 *  - the press: an installed welcome of another instance than the one the journal's state holds
 *    (it survives a reboot; none in a first boot) releases it; the member must press again before the client is ready.
 *    A press made after a reboot and before that boot's first welcome is kept when the welcome is of the held
 *    generation. Every boot starts unpressed: a press belongs to the boot that made it. The model's client has no event for a lost connection (it learns of one at its next `connect`), so it
 *    does not release the press there; the comparison releases it from outside at the loss.
 *  - an acknowledged seed subsumes every refused write whose effect it carried: a held conflict, and a
 *    write with an `unstored` verdict not yet reported, whose entry leaves the list with no report.
 *  - after an eject (outdated), `acked()` is true exactly when nothing was outstanding at the ending and nothing was
 *    written since, and a waiter then resolves; after a storage failure or a clear it is false and waiters reject.
 *    The model's only close is `close()` while clearing: it does nothing elsewhere,
 *    where a close is the shell model's subject; only the clearing sweep draws it (a close, then the land).
 *  - mutants for the view as a set of siblings, the press, subsumption and the ending, the old behaviors: `citesNewestOnly`, `seedCitedAtPath`, `replacedSeedInView`,
 *    `pressKeptAcrossGeneration`, `seedSubsumesConflictsOnly`, `endingRejectsAll`.
 *  - mutants for refused writes in the view and for the press, the old behaviors: `onlyNewestRefusedInView`, `pressComparedWithSession`,
 *    `pressedAtBoot` (the old default: every boot starts pressed).
 *  - mutants for the clearing session: `clearEndsAtCall` (the old behavior), `clearingAppliesFrames` (peer frames),
 *    `clearingAnswers`, `clearingReconnects`, `clearingTells`, `clearNeverEnds`, `clearedOverStorage`.
 *    `clearKeepsSending` is older: a clear that neither stops nor ends the session.
 *  - the mutant for a close while clearing: `closeKeepsWipe`, the model before it (a close while clearing
 *    leaves the wipe waiting, stored at the landing).
 *  - mutants for the evidence rules, the earlier ones: `relaySettledFirstRun`, `relayNoStampGate`, `welcomeOmitsPre`,
 *    `replayBarOff`, `replayBarVersionOnly`, `replayBarSkipsHanded`, `ownWriteAddsNoEvidence`. A bar on the stamp
 *    alone is not a mutant: with stamps read as versions it equals the full bar.
 */

export type Path = 'p' | 'q';
export const PATHS: readonly Path[] = ['p', 'q'];
export type Policy = 'replay' | 'discard';
export type Gen = {
  readonly lineage: string;
  readonly inst: string;
  readonly index: number;
  readonly replayBase: number;
};
export type Conflict = 'uncovered' | 'citation' | 'epoch-bump';
export type Refusal = 'schema' | 'order' | 'compacting';
// what becomes of a seed that does not create its room: refused (`'seeded'`), fenced by a welcome of another
// instance that is not empty, superseded by a newer seed. None of the three is reported
export type SeedLoss = 'seeded' | 'fenced' | 'superseded';
export type Verdict = 'discarded' | Conflict | Refusal | 'subsumed' | SeedLoss;
const SEED_LOSSES: readonly string[] = ['seeded', 'fenced', 'superseded'];
export const isSeedLoss = (v: Verdict): v is SeedLoss =>
  SEED_LOSSES.includes(v);
const CONFLICTS: readonly string[] = ['uncovered', 'citation', 'epoch-bump'];
export const isConflict = (v: Verdict): v is Conflict => CONFLICTS.includes(v);

export type Write = {
  readonly o: string;
  readonly v: number;
  readonly path: Path;
  readonly bump: boolean;
  readonly epoch: number;
  readonly cites: readonly string[];
  readonly inst: string;
  readonly lineage: string;
  readonly index: number;
  readonly content: string;
  readonly schemaOk: boolean;
  // a seed: one root set of the store as it stands, citing nothing, at epoch 0
  readonly seed?: true;
};
export const keyOf = (o: string, v: number): string => `${o}@${v}`;
export const writeKey = (w: { readonly o: string; readonly v: number }) =>
  keyOf(w.o, w.v);
export const reportKey = (key: string, verdict: Verdict): string =>
  `${key}|${verdict}`;

export type Rec =
  | { readonly k: 'born'; readonly origin: string }
  | { readonly k: 'write'; readonly w: Write }
  // a snapshot install of a room that is not empty carries the own evidence: per path at which the snapshot holds a
  // sibling of the client's own origin, that sibling's epoch; an empty welcome carries an empty list, a
  // delta or an up-to-date welcome none
  | {
      readonly k: 'adopted';
      readonly gen: Gen;
      readonly evidence?: readonly (readonly [Path, number])[];
    }
  // `receipt`: written by an install from the welcome's receipts
  | { readonly k: 'acked'; readonly key: string; readonly receipt?: true }
  | { readonly k: 'judged'; readonly key: string; readonly verdict: Verdict }
  | {
      readonly k: 'answered';
      readonly key: string;
      readonly how: 'discard' | 'reauthor';
      readonly replacement: string | null;
    }
  | { readonly k: 'reported'; readonly key: string; readonly verdict: Verdict }
  // the seed record, stored as two records of one group: the envelope as a `write` marked `seed`, then this one, with
  // the pending tail entries it carries and the refused writes (conflicts and refusals) whose effect it carries
  | {
      readonly k: 'seed';
      readonly key: string;
      readonly carried: readonly string[];
      readonly conflicts: readonly string[];
      // the schema version of the boot that minted it; absent reads as 0
      readonly schema?: number;
    };

export type Mutant =
  | 'sendBeforeDurable'
  | 'sendsIgnoreInstallGroup'
  | 'directSendWhenLive'
  | 'hookWriteDirect'
  // listed before its verdict is durable (all kinds, or one kind); a dismissed entry still listed in the
  // same boot; a dismissal that records nothing; one that records another verdict; listed again after a durable
  // dismissal; a subsumed conflict, a conflict, a seed's own outcome listed; a cleared journal still listing; only
  // what this boot judged listed (an entry that disappears at a reboot); the list out of journal order
  | 'listedBeforeDurable'
  | 'listedEarlyDiscarded'
  | 'listedEarlySchema'
  | 'listedEarlyOrder'
  | 'listedEarlyCompacting'
  | 'dismissKeepsListed'
  | 'dismissNotRecorded'
  | 'dismissWrongVerdict'
  | 'relistAfterDismissal'
  | 'subsumedListed'
  | 'conflictListed'
  | 'seedLossListed'
  | 'listAfterClear'
  | 'unstoredNotFolded'
  | 'unstoredOutOfOrder'
  | 'reportedHidesConflict'
  | 'conflictListedBeforeDurable'
  | 'conflictNotAnnounced'
  | 'installSplit'
  | 'installJudgedNextTurn'
  | 'reauthorSplit'
  | 'answeredWithoutReplacement'
  | 'heldEditsSplit'
  | 'heldEditsDeadFloors'
  | 'heldEditsFreshOrigin'
  | 'rebootMintsUnbound'
  | 'noReceipts'
  | 'receiptsOnlyNewer'
  | 'receiptsAfterEligibility'
  | 'generationDropIsVerdict'
  | 'duplicateIgnored'
  | 'floorsKeepRefusedBump'
  | 'floorsSurviveNewGeneration'
  | 'floorsClearOnIndex'
  // no evidence written at an install; the receipt flag ignored at an adopting install; a receipt ack
  // that never counts; a write a seed carries that counts. `newGenSticky` (the generation bit not cleared by an
  // `adopted` of the generation held) was removed: the first `adopted` sets the bit and it never
  // cleared it, so it was `receiptAckNeverCounts` in every world
  | 'noEvidence'
  | 'receiptFlagIgnored'
  | 'receiptAckNeverCounts'
  | 'carriedCounts'
  | 'noRebootWelcomeWait'
  | 'resendJudged'
  | 'resendSchema'
  | 'resendOrder'
  | 'resendCompacting'
  | 'resendCitation'
  | 'resendEpochBump'
  | 'resendUncovered'
  | 'resendDiscarded'
  | 'noResendOnReconnect'
  | 'clockRestarts'
  | 'originNotContinued'
  | 'answerNotRecorded'
  | 'ignoreReplayBase'
  | 'ignoreLineage'
  | 'strictReplayBase'
  | 'precheckSameGeneration'
  | 'precheckIgnoresPendingAhead'
  | 'precheckCountsJudgedAhead'
  | 'ackedFromMemory'
  | 'ackedIgnoresConflict'
  | 'hasUnackedFromMemory'
  | 'hasUnackedIgnoresHeld'
  | 'ackedWaitsForWelcome'
  | 'whenAckedIgnoresConflict'
  | 'storageFailureLeavesWaiters'
  | 'ackedAfterStorageFailure'
  | 'keepSendingAfterStorageFailure'
  | 'readyIgnoresGroupInFlight'
  | 'readyChecksInflightOnly'
  | 'readyIgnoresOwedSnapshot'
  | 'readyIgnoresPressed'
  | 'owedNoSnapshot'
  | 'refusalOwesNothing'
  | 'refusedEffectForgotten'
  | 'resumeFromOlderState'
  | 'highWaterLags'
  | 'mintIgnoresFloors'
  | 'conflictReasonAfterFailure'
  | 'compactDropsHighWater'
  | 'compactDropsObligation'
  | 'compactDropsSettled'
  // a compaction that keeps the newest acknowledged write (the compact form names no settled write)
  | 'compactKeepsAcked'
  | 'compactDropsEvidence'
  | 'clearKeepsSending'
  | 'unreadableOverwritten'
  | 'pauseWhileOwed'
  | 'unackedFalseBeforeLoad'
  | 'unackedAfterClear'
  | 'ackedOnAnswerSubmitted'
  | 'heldBumpLost'
  | 'heldSchemaLost'
  | 'adoptedWrongReplayBase'
  | 'anyWelcomeClearsDebt'
  | 'unpromptedClearsDebt'
  | 'helloNamesStateWhileOwed'
  | 'deltaReplacesEvidence'
  | 'precheckIgnoresSettled'
  | 'debtKeepsFirstMark'
  | 'snapshotRemovesRefused'
  | 'olderDropRaisesDebt'
  | 'heldDropRaisesNoDebt'
  | 'heldSeesRestored'
  | 'orderStoredAsCompacting'
  | 'installClearsSent'
  | 'unpromptedAnswersHello'
  | 'helloPerDebt'
  | 'answeredKeptAcrossConnections'
  | 'deltaKnownDropped'
  | 'settledMergedAcrossWelcomes'
  | 'precheckPrefixExclusive'
  | 'conflictRejectFromStored'
  | 'handsAroundWorld'
  | 'precheckHandedAgain'
  // an own write that adds nothing to the client's evidence (the real client records one at its record, as the relay
  // will; `echoAddsNoEvidence`, the reading where the echo added it, is retired: neither form reads the echo now)
  | 'ownWriteAddsNoEvidence'
  // the earlier rules: the relay's settled version as the end of the first admitted run; a relay with no stamp gate
  // from the cut; a snapshot welcome that carries no `pre` and no extent; an install that replays every pending write the
  // receipts do not name; one that bars only a version below its origin's maximum; one whose bar skips a write already
  // handed into the installed instance on this connection
  | 'relaySettledFirstRun'
  | 'relayNoStampGate'
  | 'welcomeOmitsPre'
  | 'replayBarOff'
  | 'replayBarVersionOnly'
  | 'replayBarSkipsHanded'
  | 'compactAdoptionReplayBase'
  | 'debtHelloWrongOrigin'
  | 'deltaRegEpochBumped'
  | 'deltaRegTopDropped'
  | 'deltaRegsNotApplied'
  | 'newerDropIgnored'
  | 'emptyWelcomeNothingCarried'
  | 'seedAgainWhilePending'
  | 'dependentsSentEarly'
  | 'carriedSent'
  | 'seedLossKeepsDependents'
  | 'fencedKeepsSeed'
  | 'supersededNotJudged'
  | 'subsumedSkipped'
  | 'carriedConflictOffered'
  | 'seedAfterRebootCarriesConflicts'
  | 'relaySeedsNonEmpty'
  | 'relaySeededAtOnce'
  | 'dependentsBeforeAckStored'
  | 'receiptsSkipParked'
  | 'parkedWritesSent'
  | 'conflictsHiddenFromDurable'
  | 'seedOutsideEmptyInstall'
  | 'relaySeededBeforeOwnRow'
  | 'relaySeedKeepsEmpty'
  | 'hostRefusedSeedRefused'
  | 'hostRefusedSeedResentAtOnce'
  | 'relaySeededBeforeDuplicate'
  | 'relayEvictsNonEmpty'
  | 'relayRememberedSeededAtOnce'
  | 'relaySeedResendSkipsReceipts'
  | 'emptySnapshotRemovesRefused'
  | 'seededDiscardsAtDrop'
  | 'discardAllAtContestedDrop'
  | 'contestedReplaysParked'
  | 'supersededCarriesReplaced'
  | 'lostConflictsOffered'
  | 'relayEvictsWithMembers'
  | 'onlyDebtAnswerRemovesRefused'
  | 'supersededInheritsReplacedConflicts'
  // a seed dropped `schema` judged by the old path; not ended (held like a host refusal, so it seeds
  // again: the loop); ended with the old path's judgements and reports; ended but still connected and handing over
  | 'seedSchemaJudged'
  | 'outdatedNotEnded'
  | 'outdatedReports'
  | 'outdatedKeepsSending'
  // the first ending stands: a later ending (storage, clear, outdated) overwrites the reason of the
  // first
  | 'laterEndingOverwrites'
  // a seed stamped at handoff with the sending boot's version and sent again by a boot of
  // another version (the old reading); "still pending" applied to a seed of another version at an empty welcome
  | 'seedRestampedAtHandoff'
  | 'stillPendingAcrossVersions'
  // a relay that answers a `schema` drop or a hello's `schema` reject at once, not through its queue
  | 'relaySchemaAtOnce'
  // a seed dropped `order` judged by the old path (a refused effect, its loss decided at once); a
  // seed dropped `order` stored as `judged seeded`, not as the relay's own answer
  | 'seedOrderOldPath'
  | 'seedOrderStoredSeeded'
  // a welcome whose schema version is above the boot's installed as today's client does
  | 'newerWelcomeInstalled'
  // a dismissal recorded in a session that has ended
  | 'dismissRecordedWhenEnded'
  // the parking window of a lost seed ends at its judgement, so a write minted after the
  // loss and before the next install is sent (the old behavior)
  | 'lostSeedWindowSent'
  // the parking window kept past the install that decides it (the fold does not clear the lost seed at
  // that `adopted`, so later writes stay parked); a parked write discarded at the deciding install with its `reported`
  // in the same group, so it is never listed
  | 'lostSeedKeptPastInstall'
  | 'parkedDiscardedUnlisted'
  // the acknowledgement API lists the writes from the in-memory order (the old reading); a drop for an
  // own write that is no longer pending applied by the old path
  | 'ackedFromMemoryOrder'
  // the acknowledgement API that ignores a submitted `write` that has not landed (an earlier prototype)
  | 'ackedIgnoresUnlanded'
  // the old behaviors: a refused or discarded own write leaves the waiters pending then to
  // resolve; a refused write and a lost seed leave the client's view at their verdict; a cleared journal keeps listing
  // its conflicts
  | 'refusalResolvesWaiters'
  | 'refusedLeavesView'
  | 'conflictsAfterClear'
  | 'settledDropApplied'
  // an envelope frame taken on a connection before that connection's welcome applied (today's client);
  // only a relay that releases to a connection before its welcome (`relayBroadcastsToAll`) can hand one over
  | 'appliesBeforeWelcome'
  // the same rule keyed by the boot, not the connection: an envelope is dropped only before the boot's first welcome,
  // so on a later connection one that arrives before that connection's welcome is applied
  | 'dropKeyedByBoot'
  // a refusal (`citation`, `epoch-bump`, `'seeded'`) for an own write that is no longer
  // pending applied by the old path
  | 'settledRefusalApplied'
  // held conflicts listed in the order their verdicts arrived, not in the order of the writes' records
  | 'conflictsInVerdictOrder'
  // the old behaviors: a write cites only the newest sibling at its path; a seed is a sibling
  // at every path (the top of every path), so a write after it cites it; a pending seed a snapshot of a room that is not
  // empty replaced, and what it parked then, kept in the view; the press kept across a welcome of another generation
  | 'citesNewestOnly'
  | 'seedCitedAtPath'
  | 'replacedSeedInView'
  | 'pressKeptAcrossGeneration'
  // the old behavior: an acknowledged seed subsumes its carried conflicts only, so a carried
  // write with an `unstored` verdict stays listed
  | 'seedSubsumesConflictsOnly'
  // the old behavior: `acked()` false and every waiter rejected after any ending
  | 'endingRejectsAll'
  // the old behaviors: a refused write still in the store is in the view only while it is the
  // newest own write at its path; the press compared with the generation this session installed last (none at a boot)
  | 'onlyNewestRefusedInView'
  | 'pressComparedWithSession'
  // the old default: every boot starts pressed
  | 'pressedAtBoot'
  // the old behavior (a clear with a batch in flight ends the session and closes its
  // connection at the call); a clearing session that applies an arriving frame, that answers one with a hello, that
  // reconnects after a loss, that tells the application, that never ends after the wipe, that ends `'cleared'` though
  // the batch in flight failed first
  | 'clearEndsAtCall'
  | 'clearingAppliesFrames'
  | 'clearingAnswers'
  | 'clearingReconnects'
  | 'clearingTells'
  | 'clearNeverEnds'
  | 'clearedOverStorage'
  // the model before it: `close()` while clearing leaves the journal's wipe
  // waiting, so the wipe is still stored when the batch in flight lands
  | 'closeKeepsWipe';

// each mutant that sends a write with a stored verdict of one kind again
const RESEND: Partial<Record<Mutant, Verdict>> = {
  resendSchema: 'schema',
  resendOrder: 'order',
  resendCompacting: 'compacting',
  resendCitation: 'citation',
  resendEpochBump: 'epoch-bump',
  resendUncovered: 'uncovered',
  resendDiscarded: 'discarded',
};

// each mutant that lists one kind of entry from memory, before its judgement is stored
const EARLY: Partial<Record<Mutant, Verdict>> = {
  listedEarlyDiscarded: 'discarded',
  listedEarlySchema: 'schema',
  listedEarlyOrder: 'order',
  listedEarlyCompacting: 'compacting',
};

export type Cfg = {
  readonly mutant?: Mutant;
  // the relay stub's duplicate step reads receipts (assumed); false only to show what the client relies on
  readonly relayWithoutReceipts?: boolean;
  // the flagged alternative to one origin per journal: a fresh origin per boot, the old tail under the old one
  readonly freshOriginPerBoot?: boolean;
  // the relay stub's displacement of an earlier connection by a hello from the same origin (assumed)
  readonly relayKeepsDisplaced?: boolean;
  // DEFENSE, outside the rules: a relay that drops an ordinary write `schema` (a faithful relay never tests an ordinary
  // envelope at the schema step); the write's schema flag decides the drop
  readonly relayDropsOrdinarySchema?: boolean;
  // DEFENSE, outside the rules: a relay whose welcomes carry no schema version (read as 0), so that a member older
  // than the room installs a migration cut's welcome and its seed can still meet the room's version at the schema
  // step (a race); the client's handling of a seed's `schema` drop stays reachable as a defense
  readonly relayWelcomeOmitsSchema?: boolean;
  // BROKEN ENVIRONMENT, outside the rules: the old stub, which released an admitted envelope to every open connection,
  // joined or not, before that connection's welcome (the real relay sends to members only, and a
  // connection's welcome takes its queue place at its hello). Kept to show the client's drop alone suffices
  readonly relayBroadcastsToAll?: boolean;
  // a second faithful form of the client, not a mutant: its state kept compact at every group. After
  // every group the client submits, its in-memory state is replaced by `compactState` of itself, and the journal's
  // durable state is compacted after every group it lands or loads
  readonly compactAtEveryGroup?: boolean;
};

export type S = {
  order: string[];
  writes: Map<string, Write>;
  acked: Set<string>;
  judged: Map<string, Verdict>;
  answered: Map<
    string,
    { how: 'discard' | 'reauthor'; replacement: string | null }
  >;
  reported: Set<string>;
  adopted: Gen | null;
  binding: Map<string, Gen>;
  unbound: string[];
  // the floors: the own evidence of the generation held, the settled floor (per path the highest epoch
  // of the acked own writes that count), whether the last `adopted` changed the generation, and the writes a seed
  // carries (they count nowhere)
  evidence: Map<Path, number>;
  settledFloor: Map<Path, number>;
  newGen: boolean;
  carried: Set<string>;
  clock: Map<string, number>;
  origin: string | null;
  seeds: Map<
    string,
    { carried: string[]; conflicts: string[]; schema: number }
  >;
  // a seed lost to `'seeded'` whose carried entries, dependents and conflicts are not decided yet: the
  // writes it parked when it was lost, and the conflicts it carried
  lost: Lost | null;
};
export type Lost = {
  readonly key: string;
  readonly parked: readonly string[];
  readonly conflicts: readonly string[];
};

export function initialState(): S {
  return {
    order: [],
    writes: new Map(),
    acked: new Set(),
    judged: new Map(),
    answered: new Map(),
    reported: new Set(),
    adopted: null,
    binding: new Map(),
    unbound: [],
    evidence: new Map(),
    settledFloor: new Map(),
    newGen: false,
    carried: new Set(),
    clock: new Map(),
    origin: null,
    seeds: new Map(),
    lost: null,
  };
}

export function cloneState(s: S): S {
  return {
    order: [...s.order],
    writes: new Map(s.writes),
    acked: new Set(s.acked),
    judged: new Map(s.judged),
    answered: new Map(s.answered),
    reported: new Set(s.reported),
    adopted: s.adopted,
    binding: new Map(s.binding),
    unbound: [...s.unbound],
    evidence: new Map(s.evidence),
    settledFloor: new Map(s.settledFloor),
    newGen: s.newGen,
    carried: new Set(s.carried),
    clock: new Map(s.clock),
    origin: s.origin,
    seeds: new Map(s.seeds),
    lost: s.lost,
  };
}

export const genOfWrite = (w: Write): Gen => ({
  lineage: w.lineage,
  inst: w.inst,
  index: w.index,
  replayBase: -1,
});

// the client's fold: pure in its inputs, mutates the state it is handed
export function applyRecord(s: S, r: Rec, cfg?: Cfg): void {
  switch (r.k) {
    case 'born':
      s.origin ??= r.origin;
      return;
    case 'write': {
      const key = writeKey(r.w);
      s.order.push(key);
      s.writes.set(key, r.w);
      if (r.w.inst === '') s.unbound.push(key);
      else s.binding.set(key, genOfWrite(r.w));
      s.clock.set(r.w.o, Math.max(s.clock.get(r.w.o) ?? 0, r.w.v));
      // a write recorded while a seed is lost and undecided is parked with what that seed parked. The
      // variant `parkedWritesSent` lifts this parking too: with it alone the room known to be empty parks nothing more
      if (
        s.lost &&
        cfg?.mutant !== 'lostSeedWindowSent' &&
        cfg?.mutant !== 'parkedWritesSent'
      )
        s.lost = { ...s.lost, parked: [...s.lost.parked, key] };
      return;
    }
    case 'adopted':
      const changed =
        cfg?.mutant === 'floorsClearOnIndex'
          ? s.adopted?.index !== r.gen.index
          : s.adopted?.inst !== r.gen.inst;
      s.newGen = changed;
      if (changed) {
        // another generation, or the first: the evidence becomes this install's own, the settled floor is emptied
        const own = new Map(r.evidence ?? []);
        if (cfg?.mutant === 'floorsSurviveNewGeneration')
          for (const [p, e] of s.evidence)
            own.set(p, Math.max(own.get(p) ?? 0, e));
        else s.settledFloor = new Map();
        s.evidence = own;
      }
      s.adopted = r.gen;
      for (const k of s.unbound) s.binding.set(k, r.gen);
      s.unbound = [];
      // an install after a seed's loss decides what it carried, in its own group
      if (cfg?.mutant !== 'lostSeedKeptPastInstall') s.lost = null;
      return;
    case 'acked': {
      s.acked.add(r.key);
      const w = s.writes.get(r.key);
      const m = cfg?.mutant;
      const fromOlder =
        m === 'receiptAckNeverCounts'
          ? !!r.receipt
          : !!r.receipt && s.newGen && m !== 'receiptFlagIgnored';
      if (w && !fromOlder && (!s.carried.has(r.key) || m === 'carriedCounts'))
        s.settledFloor.set(
          w.path,
          Math.max(s.settledFloor.get(w.path) ?? 0, w.epoch),
        );
      return;
    }
    case 'judged':
      s.judged.set(r.key, r.verdict);
      if (
        (r.verdict === 'seeded' || r.verdict === 'order') &&
        s.seeds.has(r.key)
      )
        s.lost = {
          key: r.key,
          parked: [...parkedBy(s, r.key)],
          conflicts: [...(s.seeds.get(r.key)?.conflicts ?? [])],
        };
      return;
    case 'answered':
      s.answered.set(r.key, { how: r.how, replacement: r.replacement });
      return;
    case 'reported':
      s.reported.add(reportKey(r.key, r.verdict));
      return;
    case 'seed':
      // what a seed carries counts nowhere; a new seed carries what a lost one left undecided
      for (const k of r.carried) s.carried.add(k);
      s.lost = null;
      s.seeds.set(r.key, {
        carried: [...r.carried],
        conflicts: [...r.conflicts],
        schema: r.schema ?? 0,
      });
      return;
  }
}

export function foldRecords(recs: readonly Rec[]): S {
  const s = initialState();
  for (const r of recs) applyRecord(s, r);
  return s;
}

export const isPending = (s: S, key: string): boolean =>
  s.writes.has(key) && !s.acked.has(key) && !s.judged.has(key);
export const pendingKeys = (s: S): string[] =>
  s.order.filter((k) => isPending(s, k));
// held conflicts, in the order of the writes' own records: one order, which a compaction keeps
export const heldConflicts = (s: S, cfg?: Cfg): string[] =>
  cfg?.mutant === 'conflictsInVerdictOrder'
    ? [...s.judged]
        .filter(([k, v]) => isConflict(v) && !s.answered.has(k))
        .map(([k]) => k)
    : s.order.filter((k) => {
        const v = s.judged.get(k);
        return !!v && isConflict(v) && !s.answered.has(k);
      });
// the verdicts that make an entry of `unstored`: refused or discarded. A conflict is state of its own,
// a subsumed conflict has no entry, and a seed's own outcome is never listed
const UNSTORED: readonly string[] = [
  'discarded',
  'schema',
  'order',
  'compacting',
];
export const isUnstored = (v: Verdict): boolean => UNSTORED.includes(v);
// open obligations: an own write with an unstored verdict and no `reported`, in journal order
export const obligations = (s: S): [string, Verdict][] =>
  s.order.flatMap((k): [string, Verdict][] => {
    const v = s.judged.get(k);
    return v &&
      isUnstored(v) &&
      !s.seeds.has(k) &&
      !s.reported.has(reportKey(k, v))
      ? [[k, v]]
      : [];
  });
// the seed still pending, if any (at most one: a newer seed is recorded with the old one's `superseded`)
export const pendingSeed = (s: S): string | null =>
  [...s.seeds.keys()].find((k) => isPending(s, k)) ?? null;
// what a seed lost to `'seeded'` still leaves undecided: the writes it parked that are still pending
export const lostParked = (s: S): string[] =>
  (s.lost?.parked ?? []).filter((k) => isPending(s, k));
// what a pending seed keeps out of the send queue: its carried tail entries and the writes minted after it
export function parkedBy(s: S, seed: string | null): Set<string> {
  if (!seed) return new Set();
  const at = s.order.indexOf(seed);
  const carried = s.seeds.get(seed)?.carried ?? [];
  return new Set(
    [...carried, ...s.order.slice(at + 1)].filter((k) => isPending(s, k)),
  );
}

// the floor at a path: the highest of the evidence, the settled floor and the epochs there of the
// pending own writes no seed carries, bumped or not
export function floorsOf(s: S, cfg: Cfg): Map<Path, number> {
  const m = cfg.mutant;
  const floors = new Map(s.evidence);
  for (const [p, e] of s.settledFloor)
    floors.set(p, Math.max(floors.get(p) ?? 0, e));
  for (const k of s.order) {
    if (s.acked.has(k)) continue;
    if (s.judged.has(k) && m !== 'floorsKeepRefusedBump') continue;
    if (s.carried.has(k) && m !== 'carriedCounts') continue;
    const w = s.writes.get(k) as Write;
    floors.set(w.path, Math.max(floors.get(w.path) ?? 0, w.epoch));
  }
  return floors;
}

// the snapshot a compaction writes: settled writes nothing still needs are dropped; the clock, the floors' state,
// held conflicts and open obligations (the entries of `unstored`) stay
export function compactState(s: S, cfg: Cfg): S {
  const m = cfg.mutant;
  const keptAcked =
    m === 'compactKeepsAcked'
      ? [...s.order].reverse().find((k) => s.acked.has(k))
      : undefined;
  const keep = (k: string): boolean => {
    if (isPending(s, k) || k === keptAcked) return true;
    const v = s.judged.get(k);
    if (v && isConflict(v) && !s.answered.has(k)) return true;
    if (
      v &&
      isUnstored(v) &&
      !s.seeds.has(k) &&
      !s.reported.has(reportKey(k, v))
    )
      return m !== 'compactDropsObligation';
    return false;
  };
  const order = s.order.filter(keep);
  const kept = new Set(order);
  const out = initialState();
  out.order = order;
  out.evidence = m === 'compactDropsEvidence' ? new Map() : new Map(s.evidence);
  out.settledFloor =
    m === 'compactDropsSettled' ? new Map() : new Map(s.settledFloor);
  out.newGen = s.newGen;
  out.carried = new Set([...s.carried].filter((k) => kept.has(k)));
  for (const k of order) {
    out.writes.set(k, s.writes.get(k) as Write);
    if (s.acked.has(k)) out.acked.add(k);
    const v = s.judged.get(k);
    if (v) out.judged.set(k, v);
    const a = s.answered.get(k);
    if (a) out.answered.set(k, a);
    const b = s.binding.get(k);
    if (b) out.binding.set(k, b);
    const sd = s.seeds.get(k);
    if (sd) out.seeds.set(k, sd);
  }
  for (const r of s.reported)
    if (kept.has(r.split('|')[0])) out.reported.add(r);
  out.unbound = s.unbound.filter((k) => kept.has(k));
  out.adopted =
    m === 'compactAdoptionReplayBase' && s.adopted
      ? { ...s.adopted, replayBase: -999 }
      : s.adopted;
  out.origin = s.origin;
  out.lost = s.lost && {
    ...s.lost,
    parked: s.lost.parked.filter((k) => kept.has(k)),
  };
  if (m === 'compactDropsHighWater')
    for (const w of out.writes.values())
      out.clock.set(w.o, Math.max(out.clock.get(w.o) ?? 0, w.v));
  else out.clock = new Map(s.clock);
  return out;
}

// the environment's stamp on each submitted record: the step it was submitted at and which submit call it came in
export type Stamp = { readonly step: number; readonly grp: number };
export type Batch<R> = {
  readonly seq: number;
  readonly recs: readonly R[];
  readonly stamps?: readonly Stamp[];
};
// a batch that reached storage, as the environment saw it land: which boot wrote it and at which step
export type Landed<R> = Batch<R> & {
  readonly boot: number;
  readonly step: number;
};
export type Storage<R, St> = {
  snap: { readonly upTo: number; readonly state: St } | null;
  batches: Batch<R>[];
  // every batch that ever reached storage, pruned or cleared or not; kept by the environment for oracles
  history: Landed<R>[];
  // the snapshot sequence number of each completed clear: history at or below it is gone
  clears: number[];
  // the step of each completed clear's wipe (environment stamp; no client reads it)
  wipedAt?: number[];
  // the boot whose journal stored each of those wipes, index for index (environment stamp; no client reads it)
  wipedBy?: number[];
  maxSeq: number;
  lazyCounter?: number;
  // every record submitted to a journal over this storage, landed or not, with the boot and step; for oracles
  submitted?: { readonly boot: number; readonly step: number; readonly r: R }[];
};
export function newStorage<R, St>(): Storage<R, St> {
  return { snap: null, batches: [], history: [], clears: [], maxSeq: 0 };
}
export type FoldFns<R, St> = {
  readonly initial: () => St;
  readonly clone: (s: St) => St;
  readonly apply: (s: St, r: R) => void;
  readonly compact: (s: St) => St;
  // the durable state compacted after every group (`compactAtEveryGroup`)
  readonly compactEach?: boolean;
};
export const clientFold = (cfg: Cfg): FoldFns<Rec, S> => ({
  initial: initialState,
  clone: cloneState,
  apply: (s, r) => applyRecord(s, r, cfg),
  compact: (s) => compactState(s, cfg),
  compactEach: !!cfg.compactAtEveryGroup,
});
export type JournalEnv = { readonly boot: number; readonly step: () => number };

// a journal obeying the assumed laws: an idle journal closes its batch at the end of the submitting turn, one
// append in flight, release after the land, a failed append or snapshot is final, load is the snapshot plus
// the batches above it, a clear closes the journal and writes a snapshot of the initial state above every seq
export class ToyJournal<R, St> {
  readonly durableState: St;
  failed: string | null = null;
  closed: 'cleared' | null = null;
  // the step at which the journal stopped taking records (failure or clear), and which of the two stopped it first
  stoppedAt: number | null = null;
  stoppedBy: 'storage' | 'cleared' | null = null;
  // the step a storage failure stopped it at, after a clear or not (environment stamp for oracles)
  failedAt: number | null = null;
  inflight: Batch<R> | null = null;
  // every record submitted to this journal, in order
  private sent: R[] = [];
  private open: R[] = [];
  private openStamps: Stamp[] = [];
  private groups = 0;
  private limbo: Batch<R> | null = null;
  private limboLands = false;
  private submitted = 0;
  private landed = 0;
  private clearing = false;
  private shut = false;

  constructor(
    readonly storage: Storage<R, St>,
    readonly fns: FoldFns<R, St>,
    readonly env: JournalEnv,
  ) {
    const snap = storage.snap;
    this.durableState = snap ? fns.clone(snap.state) : fns.initial();
    for (const b of storage.batches)
      if (!snap || b.seq > snap.upTo) this.applyBatch(b);
  }

  // a batch folded into the durable state; under `compactEach` the state is compacted after each of its groups (a
  // batch without stamps is one group)
  private applyBatch(b: Batch<R>): void {
    b.recs.forEach((r, i) => {
      this.fns.apply(this.durableState, r);
      const last =
        i === b.recs.length - 1 ||
        b.stamps?.[i + 1]?.grp !== b.stamps?.[i]?.grp;
      if (this.fns.compactEach && last)
        Object.assign(
          this.durableState as object,
          this.fns.compact(this.durableState),
        );
    });
  }

  // indices of the records in this boot's submission order, or null when the journal takes no more records
  submit(group: readonly R[]): number[] | null {
    if (this.failed || this.closed || this.shut) return null;
    const first = this.submitted;
    const stamp = { step: this.env.step(), grp: ++this.groups };
    this.open.push(...group);
    this.openStamps.push(...group.map(() => stamp));
    this.sent.push(...group);
    this.submitted += group.length;
    for (const r of group)
      (this.storage.submitted ??= []).push({
        boot: this.env.boot,
        step: stamp.step,
        r,
      });
    return group.map((_, i) => first + i);
  }

  isDurable(idx: number): boolean {
    return idx >= 0 && idx < this.landed;
  }

  unstored(): readonly R[] {
    return [...(this.inflight?.recs ?? []), ...this.open];
  }

  allDurable(): boolean {
    return this.submitted === this.landed;
  }

  // records submitted that never landed in this process
  unlanded(): readonly R[] {
    return this.sent.slice(this.landed);
  }

  private stop(by: 'storage' | 'cleared'): void {
    this.stoppedAt ??= this.env.step();
    this.stoppedBy ??= by;
    if (by === 'storage') this.failedAt ??= this.env.step();
  }

  // a clear was called and its wipe waits for the append in flight
  get clearPending(): boolean {
    return this.clearing;
  }

  // the end of a turn: an idle journal starts appending what was submitted
  start(): boolean {
    if (this.failed || this.shut || this.inflight || !this.open.length)
      return false;
    this.inflight = {
      seq: ++this.storage.maxSeq,
      recs: this.open,
      stamps: this.openStamps,
    };
    this.open = [];
    this.openStamps = [];
    return true;
  }

  private put(b: Batch<R>, boot = this.env.boot): void {
    this.storage.batches.push(b);
    this.storage.history.push({ ...b, boot, step: this.env.step() });
  }

  land(): boolean {
    const b = this.inflight;
    if (!b) return false;
    this.put(b);
    this.applyBatch(b);
    this.landed += b.recs.length;
    this.inflight = null;
    if (this.clearing) this.wipe();
    return true;
  }

  // the in-flight append rejects; it may still have reached storage, which only a later load can see
  fail(landedAnyway: boolean): boolean {
    if (!this.inflight) return false;
    this.failed = 'storage';
    this.stop('storage');
    this.limbo = this.inflight;
    this.limboLands = landedAnyway;
    this.inflight = null;
    this.open = [];
    this.openStamps = [];
    return true;
  }

  crash(inflightLands: boolean): void {
    if (this.inflight && inflightLands) this.put(this.inflight);
    if (this.limbo && this.limboLands) this.put(this.limbo);
    this.inflight = null;
    this.limbo = null;
    this.open = [];
    this.openStamps = [];
  }

  // a snapshot of durable() at the last landed batch, then (maybe) a prune below it; a refused snapshot is final
  compact(fails: boolean, prune: boolean): 'done' | 'failed' | 'idle' {
    if (this.failed || this.closed) return 'idle';
    const st = this.storage;
    const upTo = Math.max(0, ...st.batches.map((b) => b.seq));
    if (!st.batches.some((b) => !st.snap || b.seq > st.snap.upTo))
      return 'idle';
    if (fails) {
      this.failed = 'storage';
      this.stop('storage');
      this.open = [];
      this.openStamps = [];
      return 'failed';
    }
    st.snap = {
      upTo,
      state: this.fns.compact(this.fns.clone(this.durableState)),
    };
    if (prune) st.batches = st.batches.filter((b) => b.seq > upTo);
    return 'done';
  }

  // closes the journal at once; storage is wiped when the append in flight has landed
  clear(): void {
    if (this.closed) return;
    this.closed = 'cleared';
    this.stop('cleared');
    this.open = [];
    this.openStamps = [];
    if (this.inflight) this.clearing = true;
    else this.wipe();
  }

  // the journal's close: a wipe that waits behind the batch in flight is dropped with what else waits
  // behind a call that is out; the batch in flight lands, fails or is lost at a crash as it would have; nothing is
  // submitted after it. The close's own handover (an idle journal's queue or clear) is the journal model's subject:
  // this model closes only a clearing journal, which has a batch in flight by definition
  close(): void {
    this.shut = true;
    this.clearing = false;
    this.open = [];
    this.openStamps = [];
  }

  private wipe(): void {
    const st = this.storage;
    st.maxSeq++;
    st.snap = { upTo: st.maxSeq, state: this.fns.initial() };
    st.batches = [];
    st.clears.push(st.maxSeq);
    (st.wipedAt ??= []).push(this.env.step());
    (st.wipedBy ??= []).push(this.env.boot);
    this.clearing = false;
  }
}

export type Reg = { readonly epoch: number; readonly top: string | null };
// a sibling as origin, dot and epoch
export type Sib = readonly [string, string, number];
// an admitted write as a frame carries it: what a client needs to change its view of a path
export type Admit = {
  readonly key: string;
  readonly o: string;
  readonly path: Path;
  readonly epoch: number;
  readonly cites: readonly string[];
  readonly seed?: true;
};
// the relay's register at a path: its epoch (the baseline: the highest epoch admitted there in the room's content), its
// newest admitted dot, one sibling per origin with its epoch
// `seed`: the dot of a seed among the siblings, which is the root's register: the relay keeps it at every
// path, a client's view holds it at none
export type RelayReg = Reg & {
  readonly sibs: readonly Sib[];
  readonly seed?: string;
};
// a register as a welcome carries it: a snapshot's also carries its siblings, a delta's does not
export type WelcomeReg = Reg & {
  readonly sibs?: readonly Sib[];
  readonly seed?: string;
};
// what a hello names: the instance the client holds state of and the last sequence number it took, or nothing
export type Since = { readonly inst: string; readonly seq: number };
export type Up =
  | {
      readonly t: 'hello';
      readonly origin: string;
      readonly id: number;
      readonly since: Since | null;
      // the schema version of the boot that says hello
      readonly schema: number;
      readonly hid?: number;
    }
  | {
      readonly t: 'env';
      readonly w: Write;
      // the generation the envelope is stamped with: the one installed when it was handed over
      readonly inst: string;
      readonly lineage: string;
      readonly index: number;
      readonly welcomesSeen?: number;
      readonly at?: number;
      readonly hid?: number;
      // a marked seed's schema version: the one of the boot that minted it; an ordinary envelope carries
      // none
      readonly schema?: number;
    };
export type WelcomeKind = 'snapshot' | 'delta' | 'up-to-date';
// a snapshot carries all evidence and every register; a delta what changed after the hello's sequence number; an
// up-to-date welcome nothing new. Every kind carries the generation, `empty`, the receipts and the settled versions.
export type Welcome = {
  readonly t: 'welcome';
  readonly kind: WelcomeKind;
  readonly gen: Gen;
  readonly empty: boolean;
  // the id of the hello it answers; null when the relay sent it unprompted
  readonly answers: number | null;
  readonly seq: number;
  // the room's schema version; one above the boot's ends the session as outdated
  readonly schema: number;
  readonly known: readonly string[];
  readonly settled: readonly (readonly [string, number])[];
  readonly regs: readonly (readonly [Path, WelcomeReg])[];
  readonly receipts: readonly string[];
  // a delta's admitted writes in sequence order, each with its cites, as a real delta carries its envelopes
  readonly writes?: readonly Admit[];
  // a snapshot's: this generation's evidence as the relay holds it (`GenEvidence`)
  readonly ev?: WireEvidence;
};
export type Down =
  | Welcome
  // a hello rejected: the boot's schema version is below the room's
  | { readonly t: 'rejected'; readonly reason: 'schema' }
  | {
      readonly t: 'echo';
      readonly key: string;
      readonly inst: string;
      readonly seq: number;
    }
  | {
      readonly t: 'peer';
      readonly key: string;
      readonly path: Path;
      readonly epoch: number;
      readonly cites: readonly string[];
      readonly inst: string;
      readonly seq: number;
    }
  | {
      readonly t: 'refused';
      readonly key: string;
      readonly reason: 'citation' | 'epoch-bump' | 'duplicate' | 'seeded';
      readonly inst: string;
      readonly seq: number;
    }
  | {
      readonly t: 'dropped';
      readonly key: string;
      readonly reason: 'generation' | 'schema' | 'order' | 'compacting';
      // the envelope's generation stamp, echoed
      readonly inst: string;
      readonly lineage: string;
      readonly index: number;
    };
export type Conn = {
  readonly id: number;
  readonly now: () => number;
  up: boolean;
  toRelay: Up[];
  toClient: Down[];
  taken: Down[];
  // the trace of this connection, kept by the environment: every handoff the client made and every message it
  // took, with the step it happened at
  log: Traced[];
  // the step the connection closed at (environment stamp; no client reads it)
  closedAt?: number;
};
export type Traced =
  | { readonly step: number; readonly up: Up }
  | { readonly step: number; readonly down: Down };
export const newConn = (id: number, now: () => number = () => 0): Conn => ({
  id,
  now,
  up: true,
  toRelay: [],
  toClient: [],
  taken: [],
  log: [],
});
// the wire, run by the world: each handoff gets a serial number, and an envelope is stamped with how many welcomes
// the client had taken off this connection and with the step it was handed over at
export function wireSend(conn: Conn, up: Up, hid: number): void {
  const welcomesSeen = conn.taken.filter((d) => d.t === 'welcome').length;
  const stamped: Up =
    up.t === 'env'
      ? { ...up, welcomesSeen, at: conn.now(), hid }
      : { ...up, hid };
  conn.log.push({ step: conn.now(), up: stamped });
  conn.toRelay.push(stamped);
}
export function wireTake(conn: Conn): Down | undefined {
  const d = conn.toClient.shift();
  if (d) {
    conn.taken.push(d);
    conn.log.push({ step: conn.now(), down: d });
  }
  return d;
}
export type Outcome =
  | 'admitted'
  | 'generation'
  | 'schema'
  | 'duplicate'
  | 'order'
  | 'compacting'
  | 'citation'
  | 'epoch-bump'
  | 'seeded';
// one envelope as the relay received it, what it decided, and whether that decision's row was lost in a crash
export type Received = {
  readonly conn: number;
  // the world's serial number of the handoff the relay took (absent for a frame that did not pass through the world)
  readonly hid: number | undefined;
  // the step the client handed it over at, and the step the relay took it
  readonly sentAt: number;
  readonly step: number;
  readonly welcomesSeen: number;
  readonly env: Write;
  readonly inst: string;
  readonly gen: Gen;
  readonly out: Outcome;
  readonly schema: number;
  readonly row: { readonly store: number; readonly idx: number } | null;
  lost: boolean;
  // the origin's bound from the cut when the relay decided (environment stamp)
  readonly pre: number;
};

type Row =
  | {
      readonly k: 'admit';
      readonly key: string;
      readonly o: string;
      readonly v: number;
      readonly content: string;
      readonly path: Path;
      readonly epoch: number;
      readonly cites: readonly string[];
      readonly seed?: boolean;
      // a marked seed's schema version: the room takes it when it is higher
      readonly schema?: number;
    }
  | { readonly k: 'refuse'; readonly key: string; readonly reason: Outcome }
  | {
      readonly k: 'cut';
      readonly gen: Gen;
      readonly drop: Path | null;
      readonly migrate?: boolean;
      // the restore row of a checkpoint without generation fields: it names the new generation and
      // advances the sequence by one
      readonly restore?: boolean;
    }
  | {
      readonly k: 'base';
      // null: a checkpoint without generation fields, which the boot gives a lineage by a restore row
      readonly gen: Gen | null;
      readonly empty: boolean;
      readonly schema?: number;
      // the checkpoint's sequence number (absent: the room's creation, sequence 1 counting this row)
      readonly seq?: number;
      readonly known: readonly (readonly [string, Path])[];
      readonly regs: readonly (readonly [Path, RelayReg])[];
    };
// admitted versions of one origin as disjoint, sorted closed ranges
export type Ranges = readonly (readonly [number, number])[];
export function addVersion(rs: Ranges, v: number): Ranges {
  const all = [...rs, [v, v] as const].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [lo, hi] of all) {
    const last = out[out.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else out.push([lo, hi]);
  }
  return out;
}
export const inRanges = (rs: Ranges | undefined, v: number): boolean =>
  !!rs?.some(([lo, hi]) => lo <= v && v <= hi);
// the settled version: the highest admitted one (a refused version in a hole below it can never be admitted any more,
// so it is settled past)
export const settledOf = (rs: Ranges | undefined): number =>
  rs?.length ? rs[rs.length - 1][1] : 0;
// the variant `precheckPrefixExclusive`: the settled version itself left out
const exclusiveTop = (rs: Ranges | undefined): number =>
  Math.max(0, settledOf(rs) - 1);
// the variant `relaySettledFirstRun`: the end of the first admitted run, wherever it starts
export const firstRunOf = (rs: Ranges | undefined): number => rs?.[0]?.[1] ?? 0;
export const parseKey = (k: string): [string, number] => {
  const i = k.lastIndexOf('@');
  return [k.slice(0, i), Number(k.slice(i + 1))];
};
// where a cut's extent names an origin: a path, or the root (`''`), whose register holds a seed
export type ExtentAt = Path | '';
// a generation's admission evidence, every stamp read as the version of the write that carries it (an origin's stamps
// rise with its versions, so the two orders agree): the versions admitted in this generation, per origin the version
// nothing new can be admitted at or below since the cut (`pre`, the cut's `preCutMax`), and per path and origin the
// highest version the cut's seed holds there (`extent`, frozen at the cut)
export type GenEvidence = {
  readonly ranges: ReadonlyMap<string, Ranges>;
  readonly pre: ReadonlyMap<string, number>;
  readonly extent: ReadonlyMap<ExtentAt, ReadonlyMap<string, number>>;
};
export const noEvidence = (): GenEvidence => ({
  ranges: new Map(),
  pre: new Map(),
  extent: new Map(),
});
// the version an origin's next admitted write must be above: the later of its settled version and `pre`
export const lastOf = (
  e: GenEvidence,
  o: string,
  settled: (rs: Ranges | undefined) => number = settledOf,
): number => Math.max(settled(e.ranges.get(o)), e.pre.get(o) ?? 0);
// the relay's citation rule: a dot at or below its origin's `pre` was written before the cut and only the extent at the
// citing path answers it; a later one is covered when it lies between its origin's first admitted version of this
// generation and the settled one (a refused version in a hole included: nothing can be admitted there any more)
export function coversAt(
  e: GenEvidence,
  path: Path,
  dot: string,
  settled: (rs: Ranges | undefined) => number = settledOf,
): boolean {
  const [o, v] = parseKey(dot);
  if (v <= (e.pre.get(o) ?? 0)) return v <= (e.extent.get(path)?.get(o) ?? 0);
  const rs = e.ranges.get(o);
  return !!rs?.length && rs[0][0] <= v && v <= settled(rs);
}
// one envelope reaches a holder of the evidence, as the real client's `admitLocal`: a version held is a duplicate; one
// below the maximum, or at or below the origin's last version, is out of order; otherwise it is recorded
export function admitTo(
  e: GenEvidence,
  o: string,
  v: number,
): 'admitted' | 'duplicate' | 'below-max' {
  const rs = e.ranges.get(o);
  if (inRanges(rs, v)) return 'duplicate';
  if (v <= lastOf(e, o)) return 'below-max';
  (e.ranges as Map<string, Ranges>).set(o, addVersion(rs ?? [], v));
  return 'admitted';
}
export const copyEvidence = (e: GenEvidence): GenEvidence => ({
  ranges: new Map(e.ranges),
  pre: new Map(e.pre),
  extent: new Map(e.extent),
});
// the evidence as a welcome carries it
export type WireEvidence = {
  readonly ranges: readonly (readonly [string, Ranges])[];
  readonly pre: readonly (readonly [string, number])[];
  readonly extent: readonly (readonly [
    ExtentAt,
    readonly (readonly [string, number])[],
  ])[];
};
export const toWire = (e: GenEvidence): WireEvidence => ({
  ranges: [...e.ranges],
  pre: [...e.pre],
  extent: [...e.extent].map(([p, m]) => [p, [...m]]),
});
export const fromWire = (w: WireEvidence): GenEvidence => ({
  ranges: new Map(w.ranges),
  pre: new Map(w.pre),
  extent: new Map(w.extent.map(([p, m]) => [p, new Map(m)])),
});
// the relay's evidence when it made a welcome, as the environment logs it: its explicit dots, the settled versions it
// computed, every admitted version per origin in the lineage (receipts and this generation's ranges), and this
// generation's evidence
export type Evidence = {
  readonly known: readonly string[];
  readonly settled: readonly (readonly [string, number])[];
  readonly versions: readonly (readonly [string, readonly number[]])[];
  readonly ev: WireEvidence;
};

type RelayState = {
  gen: Gen;
  empty: boolean;
  schema: number;
  // the sequence number before the first row: a restored checkpoint keeps its own
  seqBase: number;
  // this generation's admitted versions per origin, and the lineage's receipts (every earlier generation's)
  ranges: Map<string, Ranges>;
  receipts: Map<string, Ranges>;
  refusals: Map<string, Outcome>;
  known: Set<string>;
  pathOf: Map<string, Path>;
  regs: Map<Path, RelayReg>;
  // frozen at the cut that opened this generation: see `GenEvidence`
  pre: Map<string, number>;
  extent: Map<ExtentAt, Map<string, number>>;
};
const emptyReg: RelayReg = { epoch: 0, top: null, sibs: [] };

// a cut's bound and extent, as the real relay's `cutRoom` (and a restore without its record) freeze them: per origin the
// highest version among what the room ever admitted from it (none at a restore) and the registers that enter the new
// generation; per path and origin the highest version those registers hold, a seed at the root
function freezeAtCut(st: RelayState, restore: boolean): void {
  const pre = new Map<string, number>();
  const raise = (o: string, v: number) =>
    pre.set(o, Math.max(pre.get(o) ?? 0, v));
  if (!restore) {
    for (const [o, v] of st.pre) raise(o, v);
    for (const m of [st.receipts, st.ranges])
      for (const [o, rs] of m) raise(o, settledOf(rs));
  }
  const extent = new Map<ExtentAt, Map<string, number>>();
  const at = (p: ExtentAt, o: string, v: number) => {
    const cur = extent.get(p) ?? new Map<string, number>();
    extent.set(p, cur);
    cur.set(o, Math.max(cur.get(o) ?? 0, v));
  };
  for (const [p, r] of st.regs)
    for (const [o, k] of r.sibs) {
      const v = parseKey(k)[1];
      raise(o, v);
      at(k === r.seed ? '' : p, o, v);
    }
  st.pre = pre;
  st.extent = extent;
}

function applyRow(st: RelayState, row: Row, keepEmpty = false): void {
  switch (row.k) {
    case 'base':
      st.gen = row.gen ?? { lineage: '', inst: '', index: 0, replayBase: 0 };
      st.seqBase = (row.seq ?? 1) - 1;
      st.empty = row.empty;
      st.schema = row.schema ?? 0;
      st.ranges = new Map();
      st.receipts = new Map();
      st.refusals = new Map();
      st.known = new Set(row.known.map(([k]) => k));
      st.pathOf = new Map(row.known);
      st.regs = new Map(row.regs);
      st.pre = new Map();
      st.extent = new Map();
      return;
    case 'cut': {
      if (row.restore) {
        // what a lineage keeps as evidence is forgotten; the document, the schema version and emptiness stay, and the
        // registers that entered bound the origins they hold
        st.ranges = new Map();
        st.receipts = new Map();
        st.refusals = new Map();
        st.gen = row.gen;
        freezeAtCut(st, true);
        return;
      }
      freezeAtCut(st, false);
      for (const [o, rs] of st.ranges) {
        let all = st.receipts.get(o) ?? [];
        for (const [lo, hi] of rs)
          for (let v = lo; v <= hi; v++) all = addVersion(all, v);
        st.receipts.set(o, all);
      }
      st.ranges = new Map();
      st.refusals = new Map();
      st.gen = row.gen;
      if (row.migrate) st.schema++;
      const p = row.drop;
      if (p) {
        // a cut collects the evidence of a path: only its register's dots stay explicit
        const r = st.regs.get(p) ?? emptyReg;
        const stay = new Set([r.top, ...r.sibs.map(([, k]) => k)]);
        for (const k of [...st.known])
          if (st.pathOf.get(k) === p && !stay.has(k)) st.known.delete(k);
      }
      return;
    }
    case 'refuse':
      st.refusals.set(row.key, row.reason);
      return;
    case 'admit': {
      if (!(keepEmpty && row.seed)) st.empty = false;
      if (row.schema !== undefined && row.schema > st.schema)
        st.schema = row.schema;
      st.ranges.set(row.o, addVersion(st.ranges.get(row.o) ?? [], row.v));
      st.known.add(row.key);
      st.pathOf.set(row.key, row.path);
      if (row.seed) {
        // a seed is a root set: every path's register holds it alone, marked as the root's
        for (const p of PATHS)
          st.regs.set(p, {
            epoch: Math.max(st.regs.get(p)?.epoch ?? 0, row.epoch),
            top: row.key,
            sibs: [[row.o, row.key, row.epoch]],
            seed: row.key,
          });
        return;
      }
      const r = st.regs.get(row.path) ?? emptyReg;
      const sibs = r.sibs.filter(
        ([o, k]) => o !== row.o && !row.cites.includes(k),
      );
      const seed = sibs.some(([, k]) => k === r.seed) ? r.seed : undefined;
      st.regs.set(row.path, {
        epoch: Math.max(r.epoch, row.epoch),
        top: row.key,
        sibs: [...sibs, [row.o, row.key, row.epoch]],
        ...(seed ? { seed } : {}),
      });
      return;
    }
  }
}
function foldRows(rows: readonly Row[], keepEmpty = false): RelayState {
  const st: RelayState = {
    gen: { lineage: '', inst: '', index: 0, replayBase: 0 },
    empty: true,
    schema: 0,
    seqBase: 0,
    ranges: new Map(),
    receipts: new Map(),
    refusals: new Map(),
    known: new Set(),
    pathOf: new Map(),
    regs: new Map(),
    pre: new Map(),
    extent: new Map(),
  };
  for (const r of rows) applyRow(st, r, keepEmpty);
  return st;
}

type Queued = {
  readonly conn: Conn | null;
  readonly d: Down;
  readonly place: number;
  // a broadcast's recipients: the members when it was queued
  readonly to?: readonly Conn[];
};

// one relay process over its rows; a crash boots the next process from the durable rows alone
export class ToyRelay {
  rows: Row[] = [];
  durable = 0;
  st: RelayState;
  compacting = false;
  // the host's policy, world state and no row: the paths at which the clients may not bump (peers always may)
  noBump = new Set<Path>();
  conns: Conn[] = [];
  queue: Queued[] = [];
  received: Received[] = [];
  // every welcome as released onto its connection, with the relay's full evidence and the step when it was made
  welcomes: {
    conn: number;
    msg: Welcome;
    evidence: Evidence;
    madeAt: number;
  }[] = [];
  private evidenceOf = new Map<Welcome, Evidence>();
  private madeAt = new Map<Welcome, number>();
  // every hello rejected `schema`, with the connection it came on and the room's version it was judged against
  hellosRejected: {
    conn: number;
    hello: Up & { t: 'hello' };
    room: number;
  }[] = [];
  // DEFENSE: an ordinary write dropped `schema` by its flag; broken relay: a `schema` answer released at once
  dropsOrdinarySchema = false;
  welcomeOmitsSchema = false;
  schemaAtOnce = false;
  // every hello taken, with the connection it came on
  hellosTaken: {
    conn: number;
    hello: Up & { t: 'hello' };
    answer: Welcome;
  }[] = [];
  crashes = 0;
  // every room the relay evicted, with the lineage that replaced it
  evictions: { lineage: string; step: number }[] = [];
  // broken relays, for kill rows only: `'seeded'` answered at once; a marked seed admitted into a room that is not
  // empty; `'seeded'` queued behind the durable rows instead of its own; a seed's admission that does not end emptiness
  seededAtOnce = false;
  seedsNonEmpty = false;
  seededBeforeOwnRow = false;
  seedKeepsEmpty = false;
  // more broken relays: the seed test before the duplicate step; eviction of a room that is not empty; a remembered
  // `'seeded'` answered at once; a seed resend that skips the receipts duplicate step
  seededBeforeDuplicate = false;
  evictsNonEmpty = false;
  rememberedSeededAtOnce = false;
  seedSkipsReceipts = false;
  // an empty room evicted while it still has members
  evictsWithMembers = false;
  // the earlier rules, for kill rows only: the settled version as the end of the first admitted run; no stamp gate from
  // the cut; a snapshot welcome that carries no `pre` and no extent
  settledFirstRun = false;
  noStampGate = false;
  welcomeOmitsPre = false;
  // every cut the schedule made, and whether a relay crash lost it before it was durable
  cuts: {
    policy: Policy;
    lineage: string;
    idx: number;
    store: number;
    lost: boolean;
  }[] = [];
  // hellos taken off each connection
  hellos = new Map<number, number>();
  // the connections whose hello the relay took and did not reject: a broadcast goes to these only, each behind its
  // connection's welcome; the broken environment releases to every open connection
  members = new Set<Conn>();
  broadcastsToAll = false;
  private store = 0;
  private owner = new Map<string, Conn>();
  private ids = 1;
  private peerV = 0;

  constructor(
    readonly withReceipts = true,
    readonly displaces = true,
    readonly now: () => number = () => 0,
  ) {
    this.rows = [
      {
        k: 'base',
        gen: { lineage: 'L1', inst: 'i1', index: 0, replayBase: 0 },
        empty: true,
        known: [],
        regs: [],
      },
    ];
    this.st = foldRows(this.rows);
    this.peerWrite('p', false);
    this.durable = this.rows.length;
    this.queue = [];
  }

  get gen(): Gen {
    return this.st.gen;
  }

  get empty(): boolean {
    return this.st.empty;
  }

  // this generation's admitted versions of an origin
  rangesOf(o: string): Ranges {
    return this.st.ranges.get(o) ?? [];
  }

  private fresh(prefix: string): string {
    return `${prefix}${++this.ids}`;
  }

  private push(row: Row): void {
    this.rows.push(row);
    applyRow(this.st, row, this.seedKeepsEmpty);
  }

  private reg(p: Path): RelayReg {
    return this.st.regs.get(p) ?? emptyReg;
  }

  private versions(o: string): Ranges {
    let all = this.st.receipts.get(o) ?? [];
    for (const [lo, hi] of this.st.ranges.get(o) ?? [])
      for (let v = lo; v <= hi; v++) all = addVersion(all, v);
    return all;
  }

  // the settled version of each origin in this generation: its highest admitted one (the old reading, the variant
  // `settledFirstRun`: the end of the first admitted run)
  private settledRule(): (rs: Ranges | undefined) => number {
    return this.settledFirstRun ? firstRunOf : settledOf;
  }

  settled(): [string, number][] {
    const at = this.settledRule();
    return [...this.st.ranges]
      .map(([o, rs]): [string, number] => [o, at(rs)])
      .filter(([, n]) => n > 0);
  }

  // this generation's evidence, as a snapshot welcome carries it
  genEvidence(): GenEvidence {
    return {
      ranges: new Map(this.st.ranges),
      pre: new Map(this.st.pre),
      extent: new Map(
        [...this.st.extent].map(([p, m]) => [p, new Map(m)] as const),
      ),
    };
  }

  // the citation rule the relay judges a cite at a path by
  covers(path: Path, dot: string): boolean {
    return coversAt(this.genEvidence(), path, dot, this.settledRule());
  }

  // the relay's full evidence now
  evidence(): Evidence {
    const origins = new Set([
      ...this.st.ranges.keys(),
      ...this.st.receipts.keys(),
    ]);
    return {
      known: [...this.st.known],
      settled: this.settled(),
      ev: toWire(this.genEvidence()),
      versions: [...origins].map((o): [string, number[]] => [
        o,
        this.versions(o).flatMap(([lo, hi]) =>
          Array.from({ length: hi - lo + 1 }, (_, i) => lo + i),
        ),
      ]),
    };
  }

  private receiptKeys(): string[] {
    const origins = new Set([
      ...this.st.ranges.keys(),
      ...this.st.receipts.keys(),
    ]);
    return [...origins].flatMap((o) =>
      this.versions(o).flatMap(([lo, hi]) =>
        Array.from({ length: hi - lo + 1 }, (_, i) => keyOf(o, lo + i)),
      ),
    );
  }

  // the answer to a hello: a delta or up-to-date welcome when the hello names this instance, else a snapshot
  welcome(answers: number | null = null, since: Since | null = null): Welcome {
    const st = this.st;
    let kind: WelcomeKind = 'snapshot';
    let known = [...st.known];
    let regs = PATHS.map((p): [Path, WelcomeReg] => {
      const r = this.reg(p);
      return [
        p,
        {
          epoch: r.epoch,
          top: r.top,
          sibs: r.sibs,
          ...(r.seed ? { seed: r.seed } : {}),
        },
      ];
    });
    let writes: Admit[] | null = null;
    if (since && since.inst === st.gen.inst && since.seq <= this.seqNow) {
      const added = this.rows
        .slice(Math.max(0, since.seq - st.seqBase))
        .flatMap((r) => (r.k === 'admit' ? [r] : []));
      kind = added.length ? 'delta' : 'up-to-date';
      known = added.map((r) => r.key);
      const touched = new Set(added.map((r) => r.path));
      regs = regs
        .filter(([p]) => touched.has(p))
        .map(([p, r]) => [p, { epoch: r.epoch, top: r.top }]);
      writes = added.map((r): Admit => ({
        key: r.key,
        o: r.o,
        path: r.path,
        epoch: r.epoch,
        cites: r.cites,
        ...(r.seed ? { seed: true as const } : {}),
      }));
    }
    const msg: Welcome = {
      t: 'welcome',
      kind,
      gen: st.gen,
      empty: st.empty,
      answers,
      seq: this.seqNow,
      schema: this.welcomeOmitsSchema ? 0 : st.schema,
      known,
      settled: this.settled(),
      ...(kind === 'snapshot'
        ? {
            ev: toWire(
              this.welcomeOmitsPre
                ? { ...this.genEvidence(), pre: new Map(), extent: new Map() }
                : this.genEvidence(),
            ),
          }
        : {}),
      regs,
      receipts: this.receiptKeys(),
      ...(writes ? { writes } : {}),
    };
    this.evidenceOf.set(msg, this.evidence());
    this.madeAt.set(msg, this.now());
    return msg;
  }

  private enqueue(conn: Conn | null, d: Down): void {
    this.queue.push({
      conn,
      d,
      place: this.rows.length,
      ...(conn ? {} : { to: [...this.members] }),
    });
  }

  // every connection ever opened, in order
  everConns: Conn[] = [];

  connect(conn: Conn): void {
    this.conns.push(conn);
    this.everConns.push(conn);
  }

  drop(conn?: Conn | null): void {
    for (const c of conn === undefined ? [...this.conns] : conn ? [conn] : []) {
      this.members.delete(c);
      c.up = false;
      c.closedAt ??= c.now();
      c.toRelay = [];
      c.toClient = [];
      this.conns = this.conns.filter((x) => x !== c);
      this.queue = this.queue.filter((q) => q.conn !== c);
    }
  }

  hasFrames(): boolean {
    return this.conns.some((c) => c.toRelay.length > 0);
  }

  peerWrite(path: Path, bump: boolean): void {
    const key = keyOf('z', ++this.peerV);
    const r = this.reg(path);
    const epoch = r.epoch + (bump ? 1 : 0);
    const cites = r.sibs.map(([, k]) => k);
    this.push({
      k: 'admit',
      key,
      o: 'z',
      v: this.peerV,
      content: key,
      path,
      epoch,
      cites,
    });
    this.enqueue(null, {
      t: 'peer',
      key,
      path,
      epoch,
      cites,
      inst: this.st.gen.inst,
      seq: this.seqNow,
    });
  }

  get schema(): number {
    return this.st.schema;
  }

  // the sequence number the room stands at
  get seqNow(): number {
    return this.st.seqBase + this.rows.length;
  }

  // the room's schema version as a fresh relay booted from the durable rows reads it
  durableSchema(): number {
    return foldRows(this.rows.slice(0, this.durable)).schema;
  }

  cut(policy: Policy, drop: Path | null = null, migrate = false): void {
    const g = this.st.gen;
    const index = g.index + 1;
    const replayBase = policy === 'replay' ? g.replayBase : index;
    this.cuts.push({
      policy,
      lineage: g.lineage,
      idx: this.rows.length,
      store: this.store,
      lost: false,
    });
    this.push({
      k: 'cut',
      gen: { ...g, inst: this.fresh('i'), index, replayBase },
      drop,
      ...(migrate ? { migrate: true } : {}),
    });
    // the members present at the cut: a connection whose hello was not taken hears nothing of the room
    for (const c of this.conns)
      if (this.broadcastsToAll || this.members.has(c))
        this.enqueue(c, this.welcome());
  }

  // durability advances by n rows
  persist(n: number): boolean {
    if (this.durable >= this.rows.length) return false;
    this.durable = Math.min(this.rows.length, this.durable + n);
    return true;
  }

  // the head of the queue leaves once every row up to its place is durable
  release(): boolean {
    const q = this.queue[0];
    if (!q || q.place > this.durable) return false;
    this.queue.shift();
    const to = q.conn
      ? [q.conn]
      : this.broadcastsToAll
        ? this.conns
        : (q.to ?? []);
    for (const c of to) {
      if (!this.conns.includes(c)) continue;
      c.toClient.push(q.d);
      if (q.d.t === 'welcome')
        this.welcomes.push({
          conn: c.id,
          msg: q.d,
          evidence: this.evidenceOf.get(q.d) as Evidence,
          madeAt: this.madeAt.get(q.d) as number,
        });
    }
    return true;
  }

  canRelease(): boolean {
    return !!this.queue.length && this.queue[0].place <= this.durable;
  }

  // the process dies: rows beyond the durable prefix, the queue and every connection are gone
  private die(): void {
    for (const r of this.received)
      if (r.row && r.row.store === this.store && r.row.idx >= this.durable)
        r.lost = true;
    for (const c of this.cuts)
      if (c.store === this.store && c.idx >= this.durable) c.lost = true;
    this.rows = this.rows.slice(0, this.durable);
    this.queue = [];
    this.owner.clear();
    this.drop();
  }

  // a boot reads the durable rows; storage that names no generation (a checkpoint without the fields whose restore row
  // was lost, or not yet written) gets a restore row: a new lineage and instance, index 0, replay base 0, the next
  // sequence number, not durable until persisted
  private bootFromRows(): void {
    this.st = foldRows(this.rows, this.seedKeepsEmpty);
    if (this.st.gen.lineage) return;
    this.push({
      k: 'cut',
      gen: {
        lineage: this.fresh('L'),
        inst: this.fresh('i'),
        index: 0,
        replayBase: 0,
      },
      drop: null,
      restore: true,
    });
  }

  crash(): void {
    this.die();
    this.bootFromRows();
    this.crashes++;
  }

  // a checkpoint without generation fields: the host restores the latest durable state without
  // them; it keeps the registers, their dots, the schema version, the sequence number and emptiness as stored (one
  // stored as empty holds no document), and forgets every other dot, the ranges, receipts and refusals. Its boot
  // writes the restore row; every welcome waits for it. Connections close
  rehydrateNewLineage(empty = false): void {
    this.die();
    const st = foldRows(this.rows, this.seedKeepsEmpty);
    const regs = empty ? [] : [...st.regs];
    const dots = new Set(
      regs.flatMap(([, r]) => [r.top, ...r.sibs.map(([, k]) => k)]),
    );
    this.store++;
    this.rows = [
      {
        k: 'base',
        gen: null,
        empty,
        schema: st.schema,
        seq: st.seqBase + this.rows.length,
        known: [...st.known]
          .filter((k) => dots.has(k))
          .map((k): [string, Path] => [k, st.pathOf.get(k) as Path]),
        regs,
      },
    ];
    this.durable = 1;
    this.bootFromRows();
  }

  // an empty room with no members is evicted: its storage is deleted, and the next join creates a new lineage, empty,
  // as a creation (no restore row)
  evict(): boolean {
    if (
      (this.conns.length && !this.evictsWithMembers) ||
      (!this.st.empty && !this.evictsNonEmpty) ||
      this.st.schema > 0
    )
      return false;
    this.die();
    this.store++;
    this.rows = [
      {
        k: 'base',
        gen: {
          lineage: this.fresh('L'),
          inst: this.fresh('i'),
          index: 0,
          replayBase: 0,
        },
        empty: true,
        schema: this.st.schema,
        known: [],
        regs: [],
      },
    ];
    this.st = foldRows(this.rows, this.seedKeepsEmpty);
    this.durable = 1;
    this.evictions.push({ lineage: this.st.gen.lineage, step: this.now() });
    return true;
  }

  // one frame from one connection: by default the oldest connection that holds one
  step(pick = 0): boolean {
    const ready = this.conns.filter((c) => c.toRelay.length);
    if (!ready.length) return false;
    const conn = ready[Math.floor(pick * ready.length) % ready.length];
    const up = conn.toRelay.shift() as Up;
    if (up.t === 'hello') {
      this.hellos.set(conn.id, (this.hellos.get(conn.id) ?? 0) + 1);
      // a boot older than the room is rejected `schema` through the queue: it joins nothing and displaces nobody
      if (up.schema < this.st.schema) {
        const d: Down = { t: 'rejected', reason: 'schema' };
        this.hellosRejected.push({
          conn: conn.id,
          hello: up,
          room: this.st.schema,
        });
        if (this.schemaAtOnce) conn.toClient.push(d);
        else this.enqueue(conn, d);
        return true;
      }
      const before = this.owner.get(up.origin);
      if (this.displaces && before && before !== conn) this.drop(before);
      this.owner.set(up.origin, conn);
      this.members.add(conn);
      const answer = this.welcome(up.id, up.since);
      this.hellosTaken.push({ conn: conn.id, hello: up, answer });
      this.enqueue(conn, answer);
    } else this.decide(conn, up);
    return true;
  }

  private decide(conn: Conn, up: Up & { t: 'env' }): void {
    const { w, inst } = up;
    const seen = up.welcomesSeen ?? 0;
    const at = up.at ?? 0;
    const hid = up.hid;
    const key = writeKey(w);
    const schema = up.schema ?? 0;
    const out = this.outcome(w, inst, key, up.schema);
    const rowed =
      out === 'admitted' ||
      out === 'citation' ||
      out === 'epoch-bump' ||
      out === 'seeded';
    const fresh = rowed && !this.st.refusals.has(key);
    this.received.push({
      conn: conn.id,
      hid,
      sentAt: at,
      step: this.now(),
      welcomesSeen: seen,
      env: w,
      inst,
      gen: this.st.gen,
      out,
      schema,
      row: fresh ? { store: this.store, idx: this.rows.length } : null,
      lost: false,
      pre: this.st.pre.get(w.o) ?? 0,
    });
    if (out === 'admitted') {
      this.push({
        k: 'admit',
        key,
        o: w.o,
        v: w.v,
        content: w.content,
        path: w.path,
        epoch: w.epoch,
        cites: w.cites,
        ...(w.seed ? { seed: true } : {}),
        ...(w.seed && up.schema !== undefined ? { schema: up.schema } : {}),
      });
      return this.enqueue(conn, {
        t: 'echo',
        key,
        inst,
        seq: this.seqNow,
      });
    }
    if (
      out === 'generation' ||
      out === 'schema' ||
      out === 'order' ||
      out === 'compacting'
    ) {
      const d: Down = {
        t: 'dropped',
        key,
        reason: out,
        inst,
        lineage: up.lineage,
        index: up.index,
      };
      // a `schema` answer stands for the room's version, committed state: it is no row and takes no sequence number,
      // and it leaves behind everything queued ahead of it
      if (out === 'schema' && !this.schemaAtOnce) this.enqueue(conn, d);
      else conn.toClient.push(d);
      return;
    }
    if (fresh) this.push({ k: 'refuse', key, reason: out });
    const d: Down = {
      t: 'refused',
      key,
      reason: out,
      inst,
      seq: this.seqNow,
    };
    if (
      out === 'seeded' &&
      (this.seededAtOnce || (this.rememberedSeededAtOnce && !fresh))
    ) {
      conn.toClient.push(d);
      return;
    }
    if (out === 'seeded' && this.seededBeforeOwnRow) {
      this.queue.push({ conn, d, place: this.durable });
      return;
    }
    this.enqueue(conn, d);
  }

  private outcome(
    w: Write,
    inst: string,
    key: string,
    schema: number | undefined,
  ): Outcome {
    const st = this.st;
    if (inst !== st.gen.inst) return 'generation';
    // only a marked seed carries a version here; one without is not tested
    if (w.seed && schema !== undefined && schema < st.schema) return 'schema';
    if (this.dropsOrdinarySchema && !w.seed && !w.schemaOk) return 'schema';
    if (w.seed && this.seededBeforeDuplicate && !st.empty) return 'seeded';
    if (inRanges(st.ranges.get(w.o), w.v)) return 'duplicate';
    if (
      this.withReceipts &&
      !(w.seed && this.seedSkipsReceipts) &&
      inRanges(st.receipts.get(w.o), w.v)
    )
      return 'duplicate';
    const remembered = st.refusals.get(key);
    if (remembered) return remembered;
    const top = st.ranges.get(w.o)?.slice(-1)[0]?.[1] ?? 0;
    if (w.v <= top) return 'order';
    // the stamp gate from the cut: nothing of an origin at or below its `pre` is admitted in this generation
    if (!this.noStampGate && w.v <= (st.pre.get(w.o) ?? 0)) return 'order';
    // a marked seed into a room that is not empty loses: it is never admitted there
    if (w.seed && !st.empty && !this.seedsNonEmpty) return 'seeded';
    if (this.compacting) return 'compacting';
    // the real gate: an epoch above the baseline at its path, by a writer the host's policy does not let
    // bump there; then a cite the generation does not cover. Nothing is refused for a low epoch
    if (w.epoch > this.reg(w.path).epoch && this.noBump.has(w.path))
      return 'epoch-bump';
    if (!w.cites.every((c) => this.covers(w.path, c))) return 'citation';
    return 'admitted';
  }

  // the register's siblings at a path, as origin -> dot
  siblings(p: Path): Record<string, string> {
    return Object.fromEntries(this.reg(p).sibs);
  }
}

const sentMark = (key: string, inst: string): string => `${key}|${inst}`;

// a client's view of the room: per path the siblings it holds, one per origin
export type View = Map<Path, readonly Sib[]>;
// an admitted write changes a view as it changes the relay's register: it removes its origin's sibling and the dots it
// cites, and adds itself. A seed is the root's register: it drops every path's siblings and is a sibling at none
// (`seedAtPath`: the old reading, a sibling at every path)
export function applyAdmit(view: View, a: Admit, seedAtPath = false): void {
  if (a.seed) {
    for (const p of PATHS)
      view.set(p, seedAtPath ? [[a.o, a.key, a.epoch]] : []);
    return;
  }
  const sibs = (view.get(a.path) ?? []).filter(
    ([o, k]) => o !== a.o && !a.cites.includes(k),
  );
  view.set(a.path, [...sibs, [a.o, a.key, a.epoch]]);
}
const admitOf = (w: Write): Admit => ({
  key: writeKey(w),
  o: w.o,
  path: w.path,
  epoch: w.epoch,
  cites: w.cites,
  ...(w.seed ? { seed: true as const } : {}),
});

// `outdated`: a seed dropped `schema` (the session's terminal reason `schema`); `closed`: `close()` while
// clearing, never a waiter's reason
export type Ended = 'storage' | 'cleared' | 'outdated' | 'closed';
export type Settled =
  | { readonly status: 'pending' }
  | { readonly status: 'resolved' }
  | {
      readonly status: 'rejected';
      readonly reason: 'conflict' | 'refused' | Ended;
    };
export type Waiter = { settled: Settled; readonly boot: number };
export type Installed = { gen: Gen; conn: number; adoptedIdx: number };
type Held = { path: Path; bump: boolean; schemaOk: boolean };

// an entry of `unstored`: the write's key and its reason
export type Entry = { readonly key: string; readonly verdict: Verdict };
// the application side: receives conflict notices and status changes; may write from a hook. It reads `unstored`
// as state and dismisses its entries (the environment's `dismiss` action)
export interface AppPort {
  conflicts(boot: number, list: readonly string[]): void;
  status(boot: number, client: Client, ready: boolean): void;
}

// what a client holds of a connection: its id. The world owns the connection, its clock and its trace; the client
// can only ask the world to open one, hand a frame over, give it the next message, or close it
export type Link = { readonly id: number };
export interface Host {
  readonly cfg: Cfg;
  readonly clientSchema: number;
  readonly storage: Storage<Rec, S>;
  readonly app: AppPort;
  memoryStorage(boot: number): Storage<Rec, S>;
  now(): number;
  open(boot: number): Link;
  isUp(link: Link): boolean;
  hasDown(link: Link): boolean;
  hand(link: Link, up: Up): void;
  take(link: Link): Down | undefined;
  close(link: Link | null): void;
  // the event "this boot took a delivered frame into its state": an output for oracles, read by no client
  frameApplied?(boot: number, link: Link, d: Down): void;
  // the event "this boot barred a pending write at an install": an output for reach counts, read by no client
  barred?(key: string, byCut: boolean): void;
}

export class Client {
  origin = '';
  phase: 'loading' | 'reading' | 'birthing' | 'running' = 'loading';
  ended: Ended | null = null;
  // from a clear's call with a batch in flight until its wipe is stored: not ended yet
  private clearing = false;
  // the reason a waiter is told: `'cleared'` from a clear's call made before any ending, whatever ends the session
  private told: Ended | null = null;
  journal: ToyJournal<Rec, S> | null = null;
  mem: S = initialState();
  regs: View = new Map();
  known = new Set<string>();
  // the admission evidence of the generation installed from a snapshot in this boot, as the real client keeps it: the
  // snapshot's, then every envelope it takes (its own writes at their records); `hasGen` once a snapshot installed one
  ev: GenEvidence = noEvidence();
  hasGen = false;
  // sequence knowledge: the highest relay sequence number taken; not folded, empty at boot
  seq = 0;
  installed: Installed | null = null;
  welcomed = false;
  conn: Link | null = null;
  // the connection whose welcome this boot took last: an envelope frame on another connection, or before any
  // welcome, is dropped
  private welcomeOn: number | null = null;
  owed = false;
  // hello ids on the current connection, and the last id issued before the debt was raised
  private helloId = 0;
  private owedAfter = 0;
  private answeredId = 0;
  private inStore = new Set<string>();
  // memory of the boot: the refused writes and lost seeds whose effect is still in the store, each
  // still the writer's own live sibling, every write key in record order, and the journal indices of the submitted
  // refused or discarded verdicts that have not yet rejected the waiters
  private shown = new Map<string, Write>();
  private recOrder: Write[] = [];
  private refusals: number[] = [];
  // a press belongs to the boot that made it: every boot starts unpressed
  pressed = false;
  // what `acked()` read when the session ended: after an eject it stays the answer
  private ackedAtEnd = false;
  // what was handed to the current connection: one mark per envelope identity and the instance it went into
  sent = new Set<string>();
  held: Held[] = [];
  unsaved = 0;
  waiters: Waiter[] = [];
  private writeIdx = new Map<string, number>();
  // memory of the boot, read only by the labeled mutants: dismissals a mutant keeps outside the journal, and the keys
  // this boot judged
  private dismissedHere = new Set<string>();
  private judgedHere = new Set<string>();
  private inHook = false;
  private lastReady = false;
  private lastConflicts = '';
  private announced = new Set<string>();
  private bornIdx = -1;
  // a split group's second half, recorded on the next turn
  private deferred: Rec[][] = [];
  private lastInst: string | null = null;
  private sessionV = 0;
  // the seeds this boot minted (memory): only a live session carries conflicts
  private seededHere = new Set<string>();
  // the last welcome this boot installed said `empty` and no own seed was admitted since (memory): only a marked seed
  // goes into a room the client knows to be empty
  private knownEmpty = false;
  // a seed the host refused: still pending, its sent mark cleared, held back until the next install
  private seedHeld: string | null = null;
  // memory of the boot: the seeds a snapshot of a room that is not empty replaced the store for while
  // they were pending, the keys that replacement removed from the store (the writes those seeds parked then), and the
  // lost seeds whose carried conflicts were offered at the loss
  private replacedFor = new Set<string>();
  private outOfStore = new Set<string>();
  private offeredAtLoss = new Set<string>();
  readonly schema: number;

  constructor(
    readonly host: Host,
    readonly boot: number,
  ) {
    this.schema = host.clientSchema;
    if (host.cfg.mutant === 'pressedAtBoot') this.pressed = true;
    if (host.cfg.freshOriginPerBoot)
      this.origin = host.cfg.mutant === 'clockRestarts' ? 'c1' : `c${boot}`;
  }

  get cfg(): Cfg {
    return this.host.cfg;
  }

  private usable(): boolean {
    const j = this.journal;
    return !!j && !j.failed && !j.closed && !this.ended;
  }

  protected submit(group: readonly Rec[]): number[] | null {
    const idx = this.journal?.submit(group) ?? null;
    if (!idx) return null;
    group.forEach((r, i) => {
      applyRecord(this.mem, r, this.cfg);
      if (r.k === 'write') {
        this.writeIdx.set(writeKey(r.w), idx[i]);
        this.recOrder.push(r.w);
        if (this.cfg.mutant !== 'ownWriteAddsNoEvidence')
          admitTo(this.ev, r.w.o, r.w.v);
      }
      if (r.k === 'judged') this.judgedHere.add(r.key);
      if (r.k === 'judged' && isUnstored(r.verdict)) this.refusals.push(idx[i]);
    });
    if (this.cfg.compactAtEveryGroup)
      Object.assign(this.mem, compactState(this.mem, this.cfg));
    return idx;
  }

  load(): void {
    if (this.phase === 'loading') this.phase = 'reading';
  }

  // the read resolves; an unreadable journal is left untouched and this boot runs over a memory journal
  read(unreadable: boolean): void {
    if (this.phase !== 'reading') return;
    const m = this.cfg.mutant;
    let storage = this.host.storage;
    if (unreadable && m === 'unreadableOverwritten') {
      storage.batches = [];
      storage.snap = null;
    } else if (unreadable) storage = this.host.memoryStorage(this.boot);
    const j = new ToyJournal(storage, clientFold(this.cfg), {
      boot: this.boot,
      step: () => this.host.now(),
    });
    this.journal = j;
    this.mem = cloneState(j.durableState);
    if (m === 'resumeFromOlderState' && storage.batches.length) {
      const last = storage.batches[storage.batches.length - 1];
      const snap = storage.snap;
      this.mem = snap ? cloneState(snap.state) : initialState();
      for (const b of storage.batches)
        if (b !== last && (!snap || b.seq > snap.upTo))
          for (const r of b.recs) applyRecord(this.mem, r, this.cfg);
    }
    this.recOrder = this.mem.order.map((k) => this.mem.writes.get(k) as Write);
    if (!this.cfg.freshOriginPerBoot) {
      if (this.mem.origin && m !== 'originNotContinued')
        this.origin = this.mem.origin;
      else {
        // the journal's origin is minted once and must be on storage before any write is minted
        this.origin = `${storage === this.host.storage ? 'c' : 'm'}${this.boot}`;
        const idx = this.submit([{ k: 'born', origin: this.origin }]);
        this.bornIdx = idx ? idx[0] : -1;
        this.phase = 'birthing';
        return;
      }
    }
    if (m === 'highWaterLags') {
      // a counter saved apart from the journal, only when a boot starts
      const saved = storage.lazyCounter ?? 0;
      storage.lazyCounter = this.mem.clock.get(this.origin) ?? 0;
      this.mem.clock.set(this.origin, saved);
    }
    this.finishLoad();
  }

  private finishLoad(): void {
    this.phase = 'running';
    const held = this.held;
    this.held = [];
    if (!held.length) return;
    const extra: Write[] = [];
    const m = this.cfg.mutant;
    for (const h of held)
      extra.push(
        this.mint(
          h.path,
          h.bump && m !== 'heldBumpLost',
          h.schemaOk || m === 'heldSchemaLost',
          null,
          { extra, held: true },
        ),
      );
    const recs: Rec[] = extra.map((w) => ({ k: 'write', w }));
    if (m === 'heldEditsSplit' && recs.length > 1) {
      this.submit(recs.slice(0, 1));
      this.deferred.push(recs.slice(1));
    } else this.submit(recs);
  }

  // the own writes the store holds at a path, in record order: the pending ones, and every refused
  // write or lost seed whose effect no snapshot removed yet, newest or not. A register keeps one sibling per origin, so a
  // write that a later own write at the path superseded only removes the dots it cites
  private ownInStore(path: Path): { w: Write; citesOnly: boolean }[] {
    const m = this.cfg.mutant;
    const at = (w: Write) => !!w.seed || w.path === path;
    const out: { w: Write; citesOnly: boolean }[] = [];
    // the old view (only the newest refused write applied), and the older one that drops refused writes, read as then
    const old = m === 'onlyNewestRefusedInView' || m === 'refusedLeavesView';
    let newest = true;
    for (let i = this.recOrder.length - 1; i >= 0; i--) {
      const w = this.recOrder[i];
      if (!at(w)) continue;
      const k = writeKey(w);
      // a pending seed a snapshot of a room that is not empty replaced, and what it parked then, are not replayed over
      // that snapshot
      const replaced =
        (this.replacedFor.has(k) || this.outOfStore.has(k)) &&
        m !== 'replacedSeedInView';
      const kept =
        this.shown.has(k) && m !== 'refusedLeavesView' && (newest || !old);
      if (!replaced && (isPending(this.mem, k) || kept))
        out.push({ w, citesOnly: !newest && !w.seed && !old });
      newest = false;
    }
    return out.reverse();
  }

  // the siblings the client holds at a path: the room's as its frames gave them, with the own writes
  // still in the store over them in record order. A held edit was made against a store that knew nothing yet: it sees
  // only the held edits before it
  private viewOf(path: Path, extra: readonly Write[], held: boolean): Sib[] {
    const frames = held ? [] : (this.regs.get(path) ?? []);
    const view: View = new Map([[path, frames]]);
    const ws = [
      ...(held ? [] : this.ownInStore(path)),
      ...extra.map((w) => ({ w, citesOnly: false })),
    ];
    const seedAtPath = this.cfg.mutant === 'seedCitedAtPath';
    for (const { w, citesOnly } of ws)
      if (w.seed)
        // a seed drops what stood before it: the own writes before it here. Every frame the client holds came after
        // it, since the welcome it was minted at showed an empty room and a snapshot that replaced it took it out of
        // the view (the old readings: the seed alone, or nothing, at the path)
        view.set(
          path,
          seedAtPath
            ? [[w.o, writeKey(w), w.epoch]]
            : this.cfg.mutant === 'replacedSeedInView'
              ? []
              : [...frames],
        );
      else if (citesOnly)
        view.set(
          path,
          (view.get(path) ?? []).filter(([, k]) => !w.cites.includes(k)),
        );
      else applyAdmit(view, admitOf(w));
    return [...(view.get(path) ?? [])];
  }

  private bindingGen(): Gen | null {
    if (this.cfg.mutant === 'rebootMintsUnbound' && !this.welcomed) return null;
    return this.installed?.gen ?? this.mem.adopted;
  }

  protected mint(
    path: Path,
    bump: boolean,
    schemaOk: boolean,
    content: string | null,
    o: { extra?: readonly Write[]; held?: boolean } = {},
  ): Write {
    const m = this.cfg.mutant;
    const held = !!o.held;
    const view = this.viewOf(
      path,
      o.extra ?? [],
      held && m !== 'heldSeesRestored',
    );
    const floor =
      m === 'mintIgnoresFloors' || (held && m === 'heldEditsDeadFloors')
        ? 0
        : (floorsOf(this.mem, this.cfg).get(path) ?? 0);
    const origin =
      held && m === 'heldEditsFreshOrigin' ? `${this.origin}h` : this.origin;
    const extraV = (o.extra ?? []).filter((w) => w.o === origin).length;
    const v =
      m === 'clockRestarts'
        ? ++this.sessionV
        : (this.mem.clock.get(origin) ?? 0) + extraV + 1;
    const gen = this.bindingGen();
    // every live sibling observed is cited, and the epoch is the highest among them and the floor
    const top = Math.max(0, ...view.map(([, , e]) => e));
    const cited = view.map(([, k]) => k);
    return {
      o: origin,
      v,
      path,
      bump,
      epoch: Math.max(top, floor) + (bump ? 1 : 0),
      cites: m === 'citesNewestOnly' ? cited.slice(-1) : cited,
      inst: gen?.inst ?? '',
      lineage: gen?.lineage ?? '',
      index: gen?.index ?? -1,
      content: content ?? `${keyOf(origin, v)}#${this.boot}`,
      schemaOk,
    };
  }

  write(path: Path, bump: boolean, schemaOk: boolean): void {
    if (this.phase !== 'running') {
      this.held.push({ path, bump, schemaOk });
      return;
    }
    if (!this.usable()) {
      this.unsaved++;
      return;
    }
    const w = this.mint(path, bump, schemaOk, null);
    this.submit([{ k: 'write', w }]);
    const m = this.cfg.mutant;
    if (m === 'directSendWhenLive' || (m === 'hookWriteDirect' && this.inHook))
      if (this.live()) this.send(writeKey(w));
  }

  conflicts(): string[] {
    const d = this.journal?.durableState;
    const m = this.cfg.mutant;
    // a cleared journal lists nothing, at once
    if (this.journal?.closed && m !== 'conflictsAfterClear') return [];
    // a conflict carried by a pending seed is not offered (from submission on)
    const ps = pendingSeed(
      m === 'conflictsHiddenFromDurable' ? (d ?? this.mem) : this.mem,
    );
    const hidden = new Set(
      ps && m !== 'carriedConflictOffered'
        ? (this.mem.seeds.get(ps)?.conflicts ?? [])
        : [],
    );
    // and a conflict a seed lost to `'seeded'` carried, until what it carried is decided
    for (const k of this.lostConflictsHidden()) hidden.add(k);
    return heldConflicts(this.mem, this.cfg).filter((k) => {
      if (hidden.has(k)) return false;
      if (m === 'reportedHidesConflict' && this.announced.has(k)) return false;
      const v = this.mem.judged.get(k) as Verdict;
      return m === 'conflictListedBeforeDurable' || d?.judged.get(k) === v;
    });
  }

  answer(key: string, how: 'discard' | 'reauthor'): void {
    if (!this.usable() || !this.conflicts().includes(key)) return;
    const m = this.cfg.mutant;
    const old = this.mem.writes.get(key) as Write;
    const w =
      how === 'reauthor'
        ? this.mint(old.path, old.bump, old.schemaOk, old.content)
        : null;
    const recs: Rec[] = [];
    if (m !== 'answerNotRecorded')
      recs.push({
        k: 'answered',
        key,
        how,
        replacement:
          w && m !== 'answeredWithoutReplacement' ? writeKey(w) : null,
      });
    if (w) recs.push({ k: 'write', w });
    if (m === 'reauthorSplit' && recs.length > 1) {
      this.submit(recs.slice(0, 1));
      this.deferred.push(recs.slice(1));
    } else if (recs.length) this.submit(recs);
  }

  private lostConflictsHidden(): readonly string[] {
    const lost = this.mem.lost;
    const m = this.cfg.mutant;
    if (
      !lost ||
      this.offeredAtLoss.has(lost.key) ||
      m === 'seededDiscardsAtDrop' ||
      m === 'lostConflictsOffered' ||
      m === 'carriedConflictOffered'
    )
      return [];
    return lost.conflicts;
  }

  // a clearing session sends nothing, takes no frame into its state and opens no connection
  private stopped(): boolean {
    return (
      this.clearing ||
      (!!this.ended &&
        !(
          this.ended === 'outdated' &&
          this.cfg.mutant === 'outdatedKeepsSending'
        ))
    );
  }

  live(): boolean {
    return (
      this.phase === 'running' &&
      !this.stopped() &&
      !!this.conn &&
      this.host.isUp(this.conn) &&
      this.installed?.conn === this.conn.id
    );
  }

  connect(): void {
    const again = this.clearing && this.cfg.mutant === 'clearingReconnects';
    if (this.phase !== 'running' || (this.stopped() && !again)) return;
    if (this.conn && this.host.isUp(this.conn)) return;
    const conn = this.host.open(this.boot);
    this.conn = conn;
    this.installed = null;
    this.helloId = 0;
    this.owedAfter = 0;
    if (this.cfg.mutant !== 'answeredKeptAcrossConnections')
      this.answeredId = 0;
    if (this.cfg.mutant !== 'noResendOnReconnect') this.sent.clear();
    if (
      this.cfg.mutant === 'noRebootWelcomeWait' &&
      !this.welcomed &&
      this.mem.adopted
    ) {
      this.installed = { gen: this.mem.adopted, conn: conn.id, adoptedIdx: -1 };
      this.sent.clear();
    }
    this.hello();
  }

  // a hello names the instance this boot holds state of, unless it owes a snapshot or holds none
  private hello(): void {
    const conn = this.conn as Link;
    const named =
      this.lastInst !== null &&
      (!this.owed || this.cfg.mutant === 'helloNamesStateWhileOwed');
    this.host.hand(conn, {
      t: 'hello',
      origin:
        this.owed && this.cfg.mutant === 'debtHelloWrongOrigin'
          ? 'wrong'
          : this.origin,
      id: ++this.helloId,
      since: named ? { inst: this.lastInst as string, seq: this.seq } : null,
      schema: this.schema,
    });
  }

  dropped(): void {
    this.conn = null;
  }

  // one message from the relay, applied at once; its records join the journal in arrival order
  deliver(): boolean {
    const conn = this.conn;
    if (!conn || !this.host.isUp(conn) || this.phase !== 'running')
      return false;
    if (!this.host.hasDown(conn)) return false;
    const d = this.host.take(conn) as Down;
    // a frame delivered to a clearing session changes nothing and gets no answer
    const m = this.cfg.mutant;
    if (this.clearing && m === 'clearingAnswers') this.hello();
    const applied =
      this.clearing && m === 'clearingAppliesFrames' && d.t === 'peer';
    if (this.stopped() && !applied) return true;
    if (d.t === 'welcome') this.welcomeOn = conn.id;
    // an envelope that arrives before its connection's welcome changes nothing: the welcome carries whatever was
    // admitted before it
    const early =
      this.cfg.mutant === 'dropKeyedByBoot'
        ? this.welcomeOn === null
        : this.welcomeOn !== conn.id;
    if (d.t === 'peer' && early && this.cfg.mutant !== 'appliesBeforeWelcome')
      return true;
    this.host.frameApplied?.(this.boot, conn, d);
    if (d.t !== 'welcome' && d.t !== 'dropped' && d.t !== 'rejected')
      this.seq = Math.max(this.seq, d.seq);
    this.onDown(d);
    return true;
  }

  protected onDown(d: Down): void {
    const m = this.cfg.mutant;
    switch (d.t) {
      // a welcome above this boot's schema version: the session ends as outdated before anything of it
      // is installed
      case 'welcome':
        if (d.schema > this.schema && m !== 'newerWelcomeInstalled')
          return this.endOutdated();
        return this.install(d);
      // a hello rejected `schema`: this boot is older than the room and ends as outdated
      case 'rejected':
        return this.endOutdated();
      case 'peer':
        this.known.add(d.key);
        this.admitTheirs(d.key);
        applyAdmit(this.regs, {
          key: d.key,
          o: parseKey(d.key)[0],
          path: d.path,
          epoch: d.epoch,
          cites: d.cites,
        });
        return;
      case 'echo':
        return this.admittedOwn(d.key);
      case 'refused':
        if (d.reason === 'duplicate') {
          if (m !== 'duplicateIgnored') this.admittedOwn(d.key);
          return;
        }
        // a write has one terminal verdict, the first: a refusal for an own write that is not pending changes nothing,
        // as a drop does
        if (!isPending(this.mem, d.key) && m !== 'settledRefusalApplied')
          return;
        if (d.reason === 'seeded') return this.seeded(d.key);
        this.refusedEffect(d.key);
        return this.judge(d.key, d.reason);
      case 'dropped': {
        if (d.reason !== 'generation') {
          // a write has one terminal verdict, the first: a drop for an own write the state no longer holds as pending
          // changes nothing
          if (!isPending(this.mem, d.key) && m !== 'settledDropApplied') return;
          if (
            d.reason === 'schema' &&
            this.mem.seeds.has(d.key) &&
            m !== 'seedSchemaJudged'
          )
            return this.outdated(d.key, d.inst);
          if (
            d.reason === 'compacting' &&
            this.mem.seeds.has(d.key) &&
            m !== 'hostRefusedSeedRefused'
          )
            return this.seedHostRefused(d.key, d.inst);
          // a seed dropped `order` is lost as a `'seeded'` seed is: the room is not empty. It is stored
          // as the relay's own answer
          if (
            d.reason === 'order' &&
            this.mem.seeds.has(d.key) &&
            m !== 'seedOrderOldPath'
          )
            return this.seeded(
              d.key,
              m === 'seedOrderStoredSeeded' ? 'seeded' : 'order',
            );
          this.refusedEffect(d.key);
          // the old path: the variant `seedSchemaJudged` for a seed dropped `schema`, `seedOrderOldPath` for `order`
          if (this.mem.seeds.has(d.key)) return this.seedLost(d.key, d.reason);
          const as =
            m === 'orderStoredAsCompacting' && d.reason === 'order'
              ? 'compacting'
              : d.reason;
          return this.judge(d.key, as);
        }
        if (m === 'generationDropIsVerdict')
          return this.judge(d.key, 'discarded');
        // a drop stamped with the held generation or a newer one raises a debt, compared by index; one stamped
        // with an older index of the same lineage does not: the install past it already sent the write again
        // under the held generation. A drop of another lineage raises one (the conservative reading)
        const at = this.installed?.gen;
        const sameLineage = !!at && d.lineage === at.lineage;
        const older = sameLineage && d.index < (at as Gen).index;
        const newer = sameLineage && d.index > (at as Gen).index;
        if (m === 'heldDropRaisesNoDebt') return;
        if (newer && m === 'newerDropIgnored') return;
        if (!older || m === 'olderDropRaisesDebt') this.raiseOwed();
        return;
      }
    }
  }

  // a seed dropped `schema`: this client's data shape is older than the room's. The session ends as
  // outdated: nothing is judged, reported or offered, nothing more is handed over, the seed and what it carries and
  // parks stay pending in the journal; no record is written for the ending
  private outdated(key: string, inst: string): void {
    const m = this.cfg.mutant;
    if (m === 'outdatedNotEnded') return this.seedHostRefused(key, inst);
    if (m === 'outdatedReports') {
      this.refusedEffect(key);
      this.seedLost(key, 'schema');
    }
    this.endOutdated();
  }

  private endOutdated(): void {
    const m = this.cfg.mutant;
    this.end('outdated');
    if (m !== 'outdatedKeepsSending') {
      this.host.close(this.conn);
      this.conn = null;
    }
    this.settleWaiters();
  }

  // a host refusal of a seed is no verdict: nothing is judged or reported, what the seed carries and
  // parks stays so, a snapshot is owed; the answer frees the seed to be handed over again on this connection, but only
  // at or after the next installing welcome, where one existing fate applies
  private seedHostRefused(key: string, inst: string): void {
    if (this.cfg.mutant !== 'refusalOwesNothing') this.raiseOwed();
    if (!isPending(this.mem, key)) return;
    this.sent.delete(sentMark(key, inst));
    if (this.cfg.mutant !== 'hostRefusedSeedResentAtOnce') this.seedHeld = key;
  }

  // a refused write's local effect stays in the store until a snapshot installs, so one is owed
  private refusedEffect(key: string): void {
    const m = this.cfg.mutant;
    if (m === 'refusalOwesNothing') return;
    if (m !== 'refusedEffectForgotten') this.inStore.add(key);
    this.keepShown(key);
    this.raiseOwed();
  }

  // a refused write, or a seed lost while its root set stands, stays in the store until a snapshot replaces it
  private keepShown(key: string): void {
    const w = this.mem.writes.get(key);
    if (w && isPending(this.mem, key)) this.shown.set(key, w);
  }

  // refused writes whose local effect no installed snapshot welcome has removed yet (a copy; an install reads it
  // before it clears the set)
  refusedInStore(): string[] {
    return [...this.inStore];
  }

  // the store no longer matches a snapshot: ask for a new one; only a snapshot answering a hello sent after the
  // latest debt clears it, so every new debt moves the mark
  private raiseOwed(): void {
    if (this.owed && this.cfg.mutant === 'debtKeepsFirstMark') return;
    this.owed = true;
    this.owedAfter = this.helloId;
    this.askSnapshot();
  }

  // one hello outstanding at a time: a debt raised while one is unanswered is asked for when its answer comes
  private askSnapshot(): void {
    if (!this.conn || !this.owed || this.cfg.mutant === 'owedNoSnapshot')
      return;
    const unanswered =
      this.answeredId < this.helloId && this.cfg.mutant !== 'helloPerDebt';
    if (this.helloId > this.owedAfter || unanswered) return;
    this.hello();
  }

  private admittedOwn(key: string): void {
    const w = this.mem.writes.get(key);
    if (!w) return;
    // the admission of a write still pending changes the view; an answer for one already settled is old news, which
    // the welcomes and frames since have shown
    if (isPending(this.mem, key))
      applyAdmit(this.regs, admitOf(w), this.cfg.mutant === 'seedCitedAtPath');
    this.known.add(key);
    // an own seed admitted: the room is no longer empty
    if (w.seed) this.knownEmpty = false;
    if (!isPending(this.mem, key) || !this.installed) return;
    this.submit(w.seed ? this.seedAcked(key) : [{ k: 'acked', key }]);
  }

  // a seed admitted: it and every tail entry it carries are acknowledged, each conflict it carries is subsumed
  private seedAcked(key: string, receipt = false): Rec[] {
    const sd = this.mem.seeds.get(key);
    const flag = receipt ? { receipt: true as const } : {};
    const acks: Rec[] = [{ k: 'acked', key, ...flag }];
    const judged: Rec[] = [];
    for (const k of sd?.carried ?? [])
      if (isPending(this.mem, k)) acks.push({ k: 'acked', key: k, ...flag });
    // every refused write whose effect the seed carried is subsumed: a held conflict, and a write with an `unstored`
    // verdict, whose entry then leaves the list with no report
    const m = this.cfg.mutant;
    if (m !== 'subsumedSkipped')
      for (const k of sd?.conflicts ?? []) {
        const v = this.mem.judged.get(k);
        if (v && isConflict(v) && !this.mem.answered.has(k))
          judged.push({ k: 'judged', key: k, verdict: 'subsumed' });
        else if (
          v &&
          isUnstored(v) &&
          !this.mem.seeds.has(k) &&
          !this.mem.reported.has(reportKey(k, v)) &&
          m !== 'seedSubsumesConflictsOnly'
        )
          judged.push({ k: 'judged', key: k, verdict: 'subsumed' });
      }
    return [...acks, ...judged];
  }

  // a seed that did not create its room: it is judged, and every tail entry it carries and every write minted after
  // it is discarded (and reported), except what the install's receipts acknowledged first
  private seedLossRecs(
    key: string,
    verdict: Verdict,
    acked: ReadonlySet<string> = new Set(),
  ): Rec[] {
    const parked = parkedBy(this.mem, key);
    const deps = new Set(this.mem.order.slice(this.mem.order.indexOf(key) + 1));
    return [
      { k: 'judged', key, verdict },
      ...[...parked]
        .filter(
          (k) =>
            !acked.has(k) &&
            !(this.cfg.mutant === 'seedLossKeepsDependents' && deps.has(k)),
        )
        .map((k): Rec => ({ k: 'judged', key: k, verdict: 'discarded' })),
    ];
  }

  private seedLost(key: string, verdict: Verdict): void {
    if (!isPending(this.mem, key)) return;
    this.submit(this.seedLossRecs(key, verdict));
  }

  // a `'seeded'` drop: the seed is judged and a snapshot is owed; what it carried is discarded now only
  // where a snapshot of a room that is not empty already removed it from the store in this boot (the seed was
  // contested), and its carried conflicts are offered then; everything else stays parked or hidden until the next
  // install decides. The seed adds no refused effect: its conflicts go to the next seed directly
  private seeded(key: string, verdict: 'seeded' | 'order' = 'seeded'): void {
    const m = this.cfg.mutant;
    if (m === 'seededDiscardsAtDrop') {
      this.refusedEffect(key);
      return this.seedLost(key, verdict);
    }
    if (m !== 'refusalOwesNothing') this.raiseOwed();
    if (!isPending(this.mem, key)) return;
    const replaced = this.replacedFor.has(key);
    // its root set stays in the store until a snapshot replaces it, unless one already did while it was pending
    if (!replaced) this.keepShown(key);
    const gone =
      replaced && m === 'discardAllAtContestedDrop'
        ? [...parkedBy(this.mem, key)]
        : [...parkedBy(this.mem, key)].filter((k) => this.outOfStore.has(k));
    const deps = new Set(this.mem.order.slice(this.mem.order.indexOf(key) + 1));
    this.submit([
      { k: 'judged', key, verdict },
      ...gone
        .filter((k) => !(m === 'seedLossKeepsDependents' && deps.has(k)))
        .map((k): Rec => ({ k: 'judged', key: k, verdict: 'discarded' })),
    ]);
    if (replaced) this.offeredAtLoss.add(key);
  }

  private judge(key: string, verdict: Verdict): void {
    if (!isPending(this.mem, key)) return;
    this.submit([{ k: 'judged', key, verdict }]);
  }

  // an origin that writes as this client: its own, or one its journal holds a write of
  private ownOrigin(o: string): boolean {
    return (
      o === this.origin || [...this.mem.writes.values()].some((w) => w.o === o)
    );
  }

  // another origin's envelope taken off the wire joins the evidence (an own one is there since its record)
  private admitTheirs(key: string): void {
    const [o, v] = parseKey(key);
    if (!this.ownOrigin(o)) admitTo(this.ev, o, v);
  }

  private barred(e: GenEvidence, w: Write, handed: boolean): boolean {
    const m = this.cfg.mutant;
    if (m === 'replayBarOff' || (m === 'replayBarSkipsHanded' && handed))
      return false;
    if (m === 'replayBarVersionOnly') return w.v < settledOf(e.ranges.get(w.o));
    return w.v <= lastOf(e, w.o);
  }

  protected eligible(b: Gen, gen: Gen): boolean {
    const m = this.cfg.mutant;
    if (m === 'ignoreLineage') return b.index >= gen.replayBase;
    const sameLineage = b.lineage === gen.lineage;
    if (m === 'ignoreReplayBase') return sameLineage;
    if (m === 'strictReplayBase')
      return sameLineage && b.index > gen.replayBase;
    return sameLineage && b.index >= gen.replayBase;
  }

  protected install(msg: Welcome): void {
    const gen = msg.gen;
    const conn = this.conn as Link;
    const m = this.cfg.mutant;
    // the refused writes whose effect is still in the store, read before anything below can clear them
    const carried = this.refusedInStore();
    this.seedHeld = null;
    // a welcome of another generation than the one the journal holds (which survives a reboot; none in a first boot)
    // releases the member's press: it must press again
    const heldInst =
      m === 'pressComparedWithSession'
        ? this.lastInst
        : (this.mem.adopted?.inst ?? null);
    if (gen.inst !== heldInst && m !== 'pressKeptAcrossGeneration')
      this.pressed = false;
    this.lastInst = gen.inst;
    // an install of the same instance on the same connection hands nothing over again: the earlier copy's answer
    // is on its way; an install into a newer instance hands each write over again as a different envelope
    if (m === 'installClearsSent') this.sent.clear();
    this.welcomed = true;
    this.seq = msg.seq;
    const snapshot = msg.kind === 'snapshot';
    // a snapshot gives every path's siblings (a seed's is the root's, at none); a delta its admitted writes, each
    // applied as a frame
    if (snapshot) {
      this.regs = new Map(
        msg.regs.map(([p, r]): [Path, Sib[]] => [
          p,
          (r.sibs ?? []).filter(
            ([, k]) => k !== r.seed || m === 'seedCitedAtPath',
          ),
        ]),
      );
      this.known = new Set(msg.known);
      const fresh = msg.ev ? fromWire(msg.ev) : noEvidence();
      if (m === 'settledMergedAcrossWelcomes')
        for (const [o, rs] of this.ev.ranges) {
          let all = fresh.ranges.get(o) ?? [];
          for (const [lo, hi] of rs)
            for (let v = lo; v <= hi; v++) all = addVersion(all, v);
          (fresh.ranges as Map<string, Ranges>).set(o, all);
        }
      this.ev = fresh;
      this.hasGen = true;
    } else {
      if (m === 'deltaReplacesEvidence') {
        this.regs = new Map();
        this.known = new Set(msg.known);
        this.ev = { ...noEvidence(), pre: this.ev.pre, extent: this.ev.extent };
      }
      for (const a of msg.writes ?? [])
        if (m === 'deltaRegEpochBumped')
          applyAdmit(this.regs, { ...a, epoch: a.epoch + 1 });
        else if (m === 'deltaRegTopDropped') {
          applyAdmit(this.regs, a);
          if (!a.seed)
            this.regs.set(
              a.path,
              (this.regs.get(a.path) ?? []).filter(([, k]) => k !== a.key),
            );
        } else if (m !== 'deltaRegsNotApplied')
          applyAdmit(this.regs, a, m === 'seedCitedAtPath');
      if (m !== 'deltaKnownDropped' && m !== 'deltaReplacesEvidence')
        for (const k of msg.known) this.known.add(k);
      if (m !== 'deltaKnownDropped')
        for (const a of msg.writes ?? []) this.admitTheirs(a.key);
    }
    const answersLater = msg.answers !== null && msg.answers > this.owedAfter;
    const debtAnswered =
      (snapshot && answersLater) ||
      m === 'anyWelcomeClearsDebt' ||
      (snapshot && m === 'unpromptedClearsDebt');
    if (debtAnswered) this.owed = false;
    // every installed snapshot of a room that is not empty replaces the store and so removes the refused effects,
    // prompted or not; only the answer to the owed hello clears the debt. An empty snapshot removes
    // nothing, so what it leaves is carried by the seed minted now and by any later one
    const removes =
      m === 'onlyDebtAnswerRemovesRefused'
        ? debtAnswered && !msg.empty
        : (snapshot && !msg.empty) ||
          (debtAnswered && (!msg.empty || m === 'emptySnapshotRemovesRefused'));
    if (removes) this.inStore.clear();
    if (snapshot && m === 'snapshotRemovesRefused') this.inStore.clear();
    if (snapshot && !msg.empty) this.shown.clear();
    if (msg.answers !== null || m === 'unpromptedAnswersHello')
      this.answeredId = Math.max(this.answeredId, msg.answers ?? this.helloId);
    this.askSnapshot();
    this.knownEmpty = msg.empty;
    // an empty welcome is a snapshot welcome first: everything above applies to it, then what is particular to an
    // empty room
    if (msg.empty)
      return this.emptyWelcome(
        msg,
        m === 'emptyWelcomeNothingCarried' ? [] : carried,
      );
    const receipts = new Set(m === 'noReceipts' ? [] : msg.receipts);
    const acks: Rec[] = [];
    const judged: Rec[] = [];
    // a pending seed meets a welcome that is not empty: named by its receipts it was admitted (and the writes minted
    // after it go on as ordinary pending writes of its generation); of its own instance it is contested and stays
    // pending with what it parks; of another instance it is fenced. Receipts are read first, for every own key: a key
    // the seed carries or parks that the receipts name is acked below, and the seed's fate never judges it
    const ps = pendingSeed(this.mem);
    let skip = new Set<string>();
    // a seed lost to `'seeded'` meets a welcome that is not empty: the store is replaced, so what it carried and the
    // writes minted behind it before its loss are discarded and reported here, receipts first
    const lostKeys = m === 'seededDiscardsAtDrop' ? [] : lostParked(this.mem);
    if (lostKeys.length) {
      const lk = (this.mem.lost as Lost).key;
      const deps = new Set(
        this.mem.order.slice(this.mem.order.indexOf(lk) + 1),
      );
      for (const k of lostKeys)
        if (receipts.has(k) && m !== 'receiptsSkipParked')
          acks.push({ k: 'acked', key: k, receipt: true });
        else if (!(m === 'seedLossKeepsDependents' && deps.has(k))) {
          judged.push({ k: 'judged', key: k, verdict: 'discarded' });
          if (m === 'parkedDiscardedUnlisted')
            judged.push({ k: 'reported', key: k, verdict: 'discarded' });
        }
      skip = new Set(lostKeys);
    }
    if (ps) {
      const sb = this.mem.binding.get(ps) as Gen;
      const named = new Set(
        m === 'receiptsSkipParked'
          ? []
          : [...parkedBy(this.mem, ps)].filter((k) => receipts.has(k)),
      );
      const unnamed = (ks: Iterable<string>) =>
        [...ks].filter((k) => !named.has(k));
      if (receipts.has(ps)) {
        for (const r of this.seedAcked(ps, true))
          (r.k === 'acked' ? acks : judged).push(r);
        skip = new Set([ps, ...(this.mem.seeds.get(ps)?.carried ?? [])]);
      } else if (
        (sb.inst === gen.inst && !this.otherVersion(ps)) ||
        m === 'fencedKeepsSeed'
      ) {
        skip = new Set(unnamed(parkedBy(this.mem, ps)));
        // a snapshot of a room that is not empty replaces the store outright: the seed and what it parks are not
        // replayed over it
        if (snapshot && m !== 'contestedReplaysParked') {
          this.replacedFor.add(ps);
          for (const k of skip) this.outOfStore.add(k);
        }
      } else {
        judged.push(...this.seedLossRecs(ps, 'fenced', named));
        skip = new Set([ps, ...unnamed(parkedBy(this.mem, ps))]);
      }
    }
    // the snapshot's own evidence, before any replayed write joins it: what the replay bar reads
    const bar = snapshot ? copyEvidence(this.ev) : null;
    const settledAt =
      m === 'precheckPrefixExclusive' ? exclusiveTop : settledOf;
    for (const k of pendingKeys(this.mem)) {
      if (skip.has(k)) continue;
      const w = this.mem.writes.get(k) as Write;
      if (m === 'precheckCountsJudgedAhead' && snapshot)
        admitTo(this.ev, w.o, w.v);
      const b = this.mem.binding.get(k) ?? gen;
      const same = b.inst === gen.inst;
      const hit = receipts.has(k) && !(m === 'receiptsOnlyNewer' && same);
      if (hit && m !== 'receiptsAfterEligibility') {
        acks.push({ k: 'acked', key: k, receipt: true });
        continue;
      }
      // the pre-check gates a handoff: a write already handed into this instance on this connection is inside it,
      // and the relay's answer to that copy is on its way
      const handed =
        this.sent.has(sentMark(k, gen.inst)) && m !== 'precheckHandedAgain';
      // the replay bar: the snapshot's evidence holds a later version of this write's origin, or bounds its stamp
      // (from the cut), and the receipts do not name it, so the relay refused it or never will admit it; replayed, it
      // would hold what the room no longer may. It is a conflict, whether or not its answer is still on its way
      if (bar && !hit && this.barred(bar, w, handed)) {
        this.host.barred?.(k, w.v > settledOf(bar.ranges.get(w.o)));
        judged.push({ k: 'judged', key: k, verdict: 'uncovered' });
        continue;
      }
      if ((!same && !handed) || m === 'precheckSameGeneration') {
        if (!same && !this.eligible(b, gen)) {
          judged.push({ k: 'judged', key: k, verdict: 'discarded' });
          continue;
        }
        // the real client asks only with a generation installed from a snapshot in this boot
        const covered =
          !this.hasGen ||
          w.cites.every((c) =>
            m === 'precheckIgnoresSettled'
              ? parseKey(c)[1] <= (this.ev.pre.get(parseKey(c)[0]) ?? 0) &&
                coversAt(this.ev, w.path, c)
              : coversAt(this.ev, w.path, c, settledAt),
          );
        if (!covered) {
          judged.push({ k: 'judged', key: k, verdict: 'uncovered' });
          continue;
        }
      }
      if (hit) {
        acks.push({ k: 'acked', key: k, receipt: true });
        continue;
      }
      // a write that continues into a snapshot joins the evidence before the next one is checked
      if (snapshot && m !== 'precheckIgnoresPendingAhead')
        admitTo(this.ev, w.o, w.v);
    }
    // the own evidence, read from the siblings the snapshot carries
    const evidence =
      snapshot && m !== 'noEvidence'
        ? msg.regs.flatMap(([p, r]): [Path, number][] =>
            (r.sibs ?? [])
              .filter(([o]) => o === this.origin)
              .map(([, , e]) => [p, e]),
          )
        : null;
    const adopted: Rec = {
      k: 'adopted',
      gen:
        m === 'adoptedWrongReplayBase'
          ? { ...gen, replayBase: gen.index }
          : gen,
      ...(evidence ? { evidence } : {}),
    };
    // an install group starts with its `adopted`
    let idx: number[] | null;
    if (m === 'installSplit') {
      idx = this.submit([adopted, ...judged]);
      if (acks.length) this.deferred.push(acks);
    } else if (m === 'installJudgedNextTurn') {
      idx = this.submit([adopted, ...acks]);
      if (judged.length) this.deferred.push(judged);
    } else idx = this.submit([adopted, ...acks, ...judged]);
    this.installed = { gen, conn: conn.id, adoptedIdx: idx ? idx[0] : -1 };
    if (
      m === 'seedOutsideEmptyInstall' &&
      msg.kind !== 'snapshot' &&
      !pendingSeed(this.mem) &&
      pendingKeys(this.mem).length
    ) {
      const sw = this.mintSeed(gen);
      const carriedNow = pendingKeys(this.mem);
      this.submit([
        { k: 'write', w: sw },
        {
          k: 'seed',
          key: writeKey(sw),
          carried: carriedNow,
          conflicts: [],
          schema: this.schema,
        },
      ]);
    }
    this.afterInstall();
  }

  private afterInstall(): void {
    this.inHook = true;
    try {
      this.host.app.status(this.boot, this, this.ready());
    } finally {
      this.inHook = false;
    }
  }

  // an empty room: with no pending seed, a seed of the store as it stands carrying every pending tail
  // entry and the refused writes whose effect is still in the store; with a pending seed of this instance, the same
  // seed stays pending (and goes again where it was not handed over); with one of another instance, a new seed
  // supersedes it. The `seed` and its `adopted` are one group, `adopted` first
  protected emptyWelcome(msg: Welcome, carried: readonly string[]): void {
    const gen = msg.gen;
    const conn = this.conn as Link;
    const m = this.cfg.mutant;
    const ps = pendingSeed(this.mem);
    // receipts first, for every own key (in an empty room they name nothing: no envelope was admitted in its lineage)
    const named = pendingKeys(this.mem).filter(
      (k) => k !== ps && msg.receipts.includes(k),
    );
    const group: Rec[] = [
      {
        k: 'adopted',
        gen,
        ...(msg.kind === 'snapshot' && m !== 'noEvidence'
          ? { evidence: [] }
          : {}),
      },
      ...named.map((key): Rec => ({ k: 'acked', key, receipt: true })),
    ];
    const same =
      !!ps &&
      this.mem.binding.get(ps)?.inst === gen.inst &&
      (!this.otherVersion(ps) || m === 'stillPendingAcrossVersions') &&
      m !== 'seedAgainWhilePending';
    if (!same) {
      if (ps && m !== 'supersededNotJudged')
        group.push({ k: 'judged', key: ps, verdict: 'superseded' });
      // a write a non-empty snapshot removed from the store is not held by the store, so the new seed neither holds
      // nor lists it: it is discarded here and reported
      const removed = (k: string) =>
        this.outOfStore.has(k) && m !== 'supersededCarriesReplaced';
      for (const k of pendingKeys(this.mem))
        if (k !== ps && !named.includes(k) && removed(k))
          group.push({ k: 'judged', key: k, verdict: 'discarded' });
      const tail = pendingKeys(this.mem).filter(
        (k) => k !== ps && !named.includes(k) && !removed(k),
      );
      // only a live session carries conflicts: what this boot took off the wire, and what a seed it minted carried
      // (pending and superseded now, or lost to `'seeded'` with its conflicts still hidden)
      const lost = this.mem.lost;
      const oldKey =
        ps ?? (this.lostConflictsHidden().length ? lost?.key : null);
      // a pending seed a non-empty snapshot replaced the store for (contested) is lost here, and its carried conflicts'
      // effect is gone: the new seed does not inherit them, so they are offered
      const replacedOld =
        !!ps &&
        this.replacedFor.has(ps) &&
        m !== 'supersededInheritsReplacedConflicts';
      const old =
        oldKey &&
        !replacedOld &&
        (this.seededHere.has(oldKey) || m === 'seedAfterRebootCarriesConflicts')
          ? ps
            ? (this.mem.seeds.get(ps)?.conflicts ?? [])
            : [...(lost?.conflicts ?? [])]
          : [];
      const fromFold =
        m === 'seedAfterRebootCarriesConflicts'
          ? heldConflicts(this.mem, this.cfg)
          : [];
      const conflicts = [...new Set([...old, ...carried, ...fromFold])];
      const w = this.mintSeed(gen);
      this.seededHere.add(writeKey(w));
      group.push(
        { k: 'write', w },
        {
          k: 'seed',
          key: writeKey(w),
          carried: tail,
          conflicts,
          schema: this.schema,
        },
      );
    }
    const idx = this.submit(group);
    this.installed = { gen, conn: conn.id, adoptedIdx: idx ? idx[0] : -1 };
    this.afterInstall();
  }

  // a seed minted under another schema version than this boot's is never handed over by this boot; the
  // old reading (stamped at handoff and sent again) is the variant `seedRestampedAtHandoff`
  private otherVersion(key: string): boolean {
    const sd = this.mem.seeds.get(key);
    return (
      !!sd &&
      sd.schema !== this.schema &&
      this.cfg.mutant !== 'seedRestampedAtHandoff'
    );
  }

  private mintSeed(gen: Gen): Write {
    const v = (this.mem.clock.get(this.origin) ?? 0) + 1;
    return {
      o: this.origin,
      v,
      path: 'p',
      bump: false,
      epoch: 0,
      cites: [],
      inst: gen.inst,
      lineage: gen.lineage,
      index: gen.index,
      content: `seed:${keyOf(this.origin, v)}#${this.boot}`,
      schemaOk: true,
      seed: true,
    };
  }

  private canSend(): boolean {
    const j = this.journal;
    const m = this.cfg.mutant;
    if (!j || !this.live()) return false;
    if (this.owed && m === 'pauseWhileOwed') return false;
    if (j.failed && m !== 'keepSendingAfterStorageFailure') return false;
    if (j.closed && m !== 'clearKeepsSending') return false;
    const at = (this.installed as Installed).adoptedIdx;
    return m === 'sendsIgnoreInstallGroup' || at < 0 || j.isDurable(at);
  }

  private writeDurable(key: string): boolean {
    const idx = this.writeIdx.get(key);
    return idx === undefined || !!this.journal?.isDurable(idx);
  }

  protected send(key: string): void {
    const w = this.mem.writes.get(key) as Write;
    const { inst, lineage, index } = (this.installed as Installed).gen;
    const link = this.conn;
    const env: Up = {
      t: 'env',
      w,
      inst,
      lineage,
      index,
      // a seed carries the version it was minted under (the variant: the sending boot's); an ordinary envelope carries
      // none
      ...(this.mem.seeds.has(key)
        ? {
            schema:
              this.cfg.mutant === 'seedRestampedAtHandoff'
                ? this.schema
                : (this.mem.seeds.get(key)?.schema ?? 0),
          }
        : {}),
    };
    if (link && this.cfg.mutant === 'handsAroundWorld') {
      // a client reaching past the world to the relay's end of the connection: only a cast can write it
      const relay = (this.host as unknown as { relay: ToyRelay }).relay;
      const raw = relay.conns.find((c) => c.id === link.id);
      raw?.toRelay.push({ ...env, welcomesSeen: 1, at: 0 });
    } else if (link) this.host.hand(link, env);
    this.sent.add(sentMark(key, inst));
  }

  pumpSends(): void {
    if (!this.canSend()) return;
    const m = this.cfg.mutant;
    // a pending seed keeps its carried entries and the writes minted after it out of the queue, until its `acked` is
    // on storage (the cause of a dependent's send)
    const ps = pendingSeed(this.mem);
    const durablePs =
      m === 'dependentsBeforeAckStored'
        ? null
        : pendingSeed(this.journal?.durableState ?? this.mem);
    const carried = new Set(ps ? (this.mem.seeds.get(ps)?.carried ?? []) : []);
    const parked = [
      ...parkedBy(this.mem, ps),
      ...parkedBy(this.mem, durablePs),
    ].filter((k) =>
      m === 'dependentsSentEarly'
        ? carried.has(k)
        : m === 'carriedSent'
          ? !carried.has(k)
          : true,
    );
    const out = new Set(parked);
    if (m !== 'seededDiscardsAtDrop')
      for (const k of lostParked(this.mem)) out.add(k);
    if (this.seedHeld) out.add(this.seedHeld);
    if (ps && this.otherVersion(ps)) out.add(ps);
    // a room known to be empty takes only a marked seed: with no seed pending (one was refused or judged), every own
    // write is parked like a dependent until the next installing welcome decides
    if (this.knownEmpty && m !== 'parkedWritesSent')
      for (const k of this.mem.order) if (k !== ps) out.add(k);
    for (const k of this.mem.order) {
      if (out.has(k)) continue;
      if (this.mem.acked.has(k)) continue;
      const v = this.mem.judged.get(k);
      if (v && m !== 'resendJudged' && RESEND[m as Mutant] !== v) continue;
      if (this.sent.has(sentMark(k, (this.installed as Installed).gen.inst)))
        continue;
      const anyway =
        m === 'sendBeforeDurable' ||
        (m === 'keepSendingAfterStorageFailure' && !!this.journal?.failed) ||
        (m === 'clearKeepsSending' && !!this.journal?.closed);
      if (!anyway && !this.writeDurable(k)) break;
      this.send(k);
    }
  }

  // the application's list of own writes that were not stored, in journal order: durable refused and
  // discarded verdicts without a `reported`, less the dismissals submitted in this boot. A conflict is state of its
  // own (`conflicts()`), never an entry. A cleared journal lists nothing
  unstored(): readonly Entry[] {
    const j = this.journal;
    const m = this.cfg.mutant;
    if (!j || (j.closed && m !== 'listAfterClear')) return [];
    const d = j.durableState;
    const out: Entry[] = [];
    for (const key of this.mem.order) {
      const mv = this.mem.judged.get(key);
      const verdict =
        m === 'listedBeforeDurable'
          ? mv
          : (d.judged.get(key) ??
            (mv !== undefined && EARLY[m as Mutant] === mv ? mv : undefined));
      if (!verdict || !this.listable(verdict)) continue;
      // a refused write an acknowledged seed subsumed leaves the list once that record is submitted, as a dismissed
      // one does (the state kept compact holds it no longer from then on)
      if (this.mem.judged.get(key) === 'subsumed' && isUnstored(verdict))
        continue;
      if (this.mem.seeds.has(key) && m !== 'seedLossListed') continue;
      if (m === 'unstoredNotFolded' && !this.judgedHere.has(key)) continue;
      const rk = reportKey(key, verdict);
      if (this.dismissedHere.has(rk)) continue;
      if (m === 'relistAfterDismissal') {
        out.push({ key, verdict });
        continue;
      }
      if (
        m === 'dismissKeepsListed'
          ? d.reported.has(rk)
          : this.mem.reported.has(rk)
      )
        continue;
      out.push({ key, verdict });
    }
    return m === 'unstoredOutOfOrder' ? out.reverse() : out;
  }

  private listable(v: Verdict): boolean {
    const m = this.cfg.mutant;
    if (isUnstored(v)) return true;
    if (v === 'subsumed') return m === 'subsumedListed';
    if (isConflict(v)) return m === 'conflictListed';
    return isSeedLoss(v) && m === 'seedLossListed';
  }

  // the application dismisses a listed entry: that records `reported`, and the entry leaves the list once the record
  // is submitted. An ended session records nothing, so the entry stays listed and is listed again at the next boot
  dismiss(key: string): void {
    const m = this.cfg.mutant;
    const e = this.unstored().find((x) => x.key === key);
    if (!e || (!this.usable() && m !== 'dismissRecordedWhenEnded')) return;
    const rk = reportKey(e.key, e.verdict);
    if (m === 'dismissNotRecorded') {
      this.dismissedHere.add(rk);
      return;
    }
    if (m === 'relistAfterDismissal') this.dismissedHere.add(rk);
    const verdict = m === 'dismissWrongVerdict' ? 'discarded' : e.verdict;
    this.submit([{ k: 'reported', key: e.key, verdict }]);
  }

  // no pending own write in the source, and no own write submitted to the journal that has not landed:
  // the second is a memory of the boot outside the fold
  private allSettledDurably(source: S): boolean {
    if (this.cfg.mutant === 'ackedFromMemoryOrder')
      return this.mem.order.every(
        (k) => source.acked.has(k) || source.judged.has(k),
      );
    const unlanded =
      this.cfg.mutant === 'ackedIgnoresUnlanded'
        ? []
        : (this.journal?.unlanded() ?? []);
    return (
      !pendingKeys(source).length && !unlanded.some((r) => r.k === 'write')
    );
  }

  acked(): boolean {
    const j = this.journal;
    const m = this.cfg.mutant;
    // after an eject (outdated): true exactly when nothing was outstanding at the ending and nothing was written since;
    // after a storage failure or a clear: false
    if (
      this.ended === 'outdated' &&
      !j?.failed &&
      !j?.closed &&
      m !== 'endingRejectsAll'
    )
      return this.ackedAtEnd && !this.held.length && !this.unsaved;
    return this.ackedLive();
  }

  private ackedLive(): boolean {
    const j = this.journal;
    const m = this.cfg.mutant;
    const out = !j || !!j.failed || !!this.ended;
    if (out && m !== 'ackedAfterStorageFailure') return false;
    if (!j || j.closed) return false;
    if (m === 'ackedWaitsForWelcome' && !this.welcomed) return false;
    if (this.held.length || this.unsaved) return false;
    const source = m === 'ackedFromMemory' ? this.mem : j.durableState;
    if (!this.allSettledDurably(source)) return false;
    if (m === 'ackedIgnoresConflict') return true;
    // a conflict is settled by its `answered` record on storage, not by the answer being submitted
    if (m === 'ackedOnAnswerSubmitted') return !this.conflicts().length;
    return !heldConflicts(source).length;
  }

  // some own write is neither durably acknowledged nor durably judged (unsaved and held edits count)
  // before the journal is read what is pending is not known yet; after a clear everything pending was discarded
  hasUnacked(): boolean {
    const m = this.cfg.mutant;
    const j = this.journal;
    if (j?.closed && m !== 'unackedAfterClear') return false;
    if ((this.held.length || this.unsaved) && m !== 'hasUnackedIgnoresHeld')
      return true;
    if (!j) return m !== 'unackedFalseBeforeLoad';
    const source = m === 'hasUnackedFromMemory' ? this.mem : j.durableState;
    return !this.allSettledDurably(source);
  }

  whenAcked(): Waiter {
    const w: Waiter = { settled: { status: 'pending' }, boot: this.boot };
    // a verdict stored before this call rejects only the waiters already pending
    this.settleWaiters();
    this.waiters.push(w);
    this.settleWaiters();
    return w;
  }

  private endReason(): Ended | null {
    if (this.told) return this.told;
    if (this.ended) return this.ended;
    if (this.journal?.failed) return 'storage';
    if (this.journal?.closed) return 'cleared';
    return null;
  }

  settleWaiters(): void {
    const m = this.cfg.mutant;
    // an own write refused or discarded rejects the waiters pending once its `judged` record is stored, before anything
    // resolves them; a waiter opened later is not affected by it
    const j = this.journal;
    const stored = this.refusals.filter((i) => !!j?.isDurable(i));
    this.refusals = this.refusals.filter((i) => !j?.isDurable(i));
    const refused = stored.length > 0 && m !== 'refusalResolvesWaiters';
    for (const w of this.waiters) {
      if (w.settled.status !== 'pending') continue;
      const end = this.endReason();
      if (
        m === 'conflictReasonAfterFailure' &&
        this.conflicts().length &&
        end
      ) {
        w.settled = { status: 'rejected', reason: 'conflict' };
        continue;
      }
      if (end) {
        // an eject with nothing outstanding resolves, as `acked()` reads then
        if (end === 'outdated' && this.acked())
          w.settled = { status: 'resolved' };
        else if (m !== 'storageFailureLeavesWaiters')
          w.settled = { status: 'rejected', reason: end };
        continue;
      }
      if (refused) {
        w.settled = { status: 'rejected', reason: 'refused' };
        continue;
      }
      const offered =
        m === 'conflictRejectFromStored'
          ? heldConflicts(this.journal?.durableState ?? this.mem)
          : this.conflicts();
      if (offered.length && m !== 'whenAckedIgnoresConflict') {
        w.settled = { status: 'rejected', reason: 'conflict' };
        continue;
      }
      if (this.acked()) w.settled = { status: 'resolved' };
    }
  }

  ready(): boolean {
    const j = this.journal;
    const m = this.cfg.mutant;
    if (!j || j.failed || j.closed || !this.live()) return false;
    if (!this.pressed && m !== 'readyIgnoresPressed') return false;
    if (this.owed && m !== 'readyIgnoresOwedSnapshot') return false;
    if (m === 'readyChecksInflightOnly') {
      if (j.inflight) return false;
    } else if (!j.allDurable() && m !== 'readyIgnoresGroupInFlight')
      return false;
    return (
      !this.held.length &&
      !this.unsaved &&
      this.allSettledDurably(j.durableState)
    );
  }

  // a session ends once: the first ending's reason stands, whatever ends it later
  private end(reason: Ended): void {
    if (!this.ended) this.ackedAtEnd = this.ackedLive();
    if (this.cfg.mutant === 'laterEndingOverwrites') {
      this.ended = reason;
      if (this.told) this.told = reason;
    } else this.ended ??= reason;
  }

  // the session ends and its connection closes in this step; a clearing session stops clearing
  private finish(reason: Ended): void {
    this.clearing = false;
    this.end(reason);
    this.host.close(this.conn);
    this.conn = null;
  }

  // a batch that fails while clearing ends the session by the storage failure
  onStorageFailure(): void {
    const m = this.cfg.mutant;
    if (m === 'keepSendingAfterStorageFailure') return;
    this.finish(
      this.clearing && m === 'clearedOverStorage' ? 'cleared' : 'storage',
    );
  }

  // a consumer discards unsent work: the journal closes and its answers stand at once; with nothing in flight the
  // wipe is stored in this step and the session ends, with a batch in flight it is clearing until the wipe.
  // The variant `clearKeepsSending` neither stops nor ends the session
  clear(): void {
    const j = this.journal;
    if (!j || this.phase === 'reading') return;
    const m = this.cfg.mutant;
    if (!this.ended && !j.failed) this.told ??= 'cleared';
    j.clear();
    if (m === 'clearKeepsSending') return;
    if (j.clearPending && !this.ended && m !== 'clearEndsAtCall')
      this.clearing = true;
    else this.finish('cleared');
  }

  // the world's step after a batch landed: the wipe stored ends a clearing session
  afterLand(): void {
    if (!this.clearing || this.journal?.clearPending) return;
    if (this.cfg.mutant !== 'clearNeverEnds') this.finish('cleared');
  }

  // `close()` is modeled only while clearing: the session ends at once and its connection closes, and
  // the journal closes, which drops the wipe that waits behind the batch in flight: the batch still
  // lands and the next boot finds its writes pending. Elsewhere a close is the shell model's subject and does nothing
  // here
  close(): void {
    if (!this.clearing) return;
    if (this.cfg.mutant !== 'closeKeepsWipe') this.journal?.close();
    this.finish('closed');
  }

  // the client's continuation after any step: release what storage allows, settle promises, notify
  release(): void {
    if (
      this.phase === 'birthing' &&
      this.usable() &&
      this.journal?.isDurable(this.bornIdx)
    )
      this.finishLoad();
    if (this.phase !== 'running') return;
    for (const d of this.deferred.splice(0)) this.submit(d);
    this.pumpSends();
    this.settleWaiters();
    // a clearing session tells the application nothing, and one closed while clearing tells nothing more
    const quiet = this.clearing || this.ended === 'closed';
    if (quiet && this.cfg.mutant !== 'clearingTells') return;
    // an outdated session makes no notice, though a change it submitted before the ending lands later
    const list = this.conflicts();
    if (
      list.join() !== this.lastConflicts &&
      !(this.ended === 'outdated' && this.stopped())
    ) {
      this.lastConflicts = list.join();
      if (this.cfg.mutant !== 'conflictNotAnnounced') {
        list.forEach((k) => this.announced.add(k));
        this.host.app.conflicts(this.boot, list);
      }
    }
    const r = this.ready();
    if (r !== this.lastReady) {
      this.lastReady = r;
      this.inHook = true;
      try {
        this.host.app.status(this.boot, this, r);
      } finally {
        this.inHook = false;
      }
      this.settleWaiters();
    }
  }
}

export type Act =
  | {
      readonly t: 'write';
      readonly path: Path;
      readonly bump: boolean;
      readonly schemaOk: boolean;
    }
  | {
      readonly t: 'answer';
      readonly pick: number;
      readonly how: 'discard' | 'reauthor';
      // the key is picked from the conflicts held on storage, offered or not (a consumer holding an older key)
      readonly stored?: boolean;
    }
  | { readonly t: 'wait' }
  // the application dismisses an entry of `unstored`, picked from what the list shows
  | { readonly t: 'dismiss'; readonly pick: number }
  | { readonly t: 'press'; readonly on: boolean }
  // `close` is modeled only while clearing; only the clearing sweep draws it
  | { readonly t: 'connect' | 'deliver' | 'drop' | 'clear' | 'evict' | 'close' }
  // a checkpoint without generation fields hydrates a new lineage, stored as empty or not
  | { readonly t: 'lineage'; readonly empty?: boolean }
  | { readonly t: 'relay'; readonly pick?: number }
  | { readonly t: 'persist'; readonly n: number }
  | { readonly t: 'out' | 'relayCrash' }
  | { readonly t: 'peer'; readonly path: Path; readonly bump: boolean }
  // a migration cut raises the room's schema version (an empty room stays empty)
  | {
      readonly t: 'cut';
      readonly policy: Policy;
      readonly drop?: Path;
      readonly migrate?: boolean;
    }
  | { readonly t: 'compacting'; readonly on: boolean }
  // the host's policy switches whether the clients may bump at a path (by default they may everywhere)
  | { readonly t: 'policy'; readonly path: Path; readonly bump: boolean }
  | { readonly t: 'land' | 'release' | 'load' }
  | { readonly t: 'read'; readonly unreadable?: boolean }
  | { readonly t: 'compact'; readonly fails: boolean; readonly prune: boolean }
  | { readonly t: 'fail'; readonly landed: boolean }
  | {
      readonly t: 'crash';
      readonly inflightLands: boolean;
      readonly keepConn?: boolean;
      // the next boot runs a newer schema version
      readonly upgrade?: boolean;
    };

// an entry as the application saw it appear in the list: the boot, the step and the entry
export type Listed = Entry & { readonly boot: number; readonly step: number };
// what the list showed: one sample per change, per boot (the environment reads the list after every step)
export type Shown = {
  readonly boot: number;
  readonly step: number;
  readonly list: readonly Entry[];
};
// a dismissal the application made, and whether the journal took a `reported` for that entry in that act
// (`submitted`) while it took records and the session had not ended (`takes`)
export type Dismissal = Entry & {
  readonly boot: number;
  readonly step: number;
  readonly submitted: boolean;
  readonly takes: boolean;
};
// what the application does on a hook, decided by the schedule
export type AppPlan = {
  readonly writeOnStatus: (n: number) => { path: Path; bump: boolean } | null;
};
export const quietApp: AppPlan = {
  writeOnStatus: () => null,
};

const entryText = (e: Entry): string => reportKey(e.key, e.verdict);

export class App implements AppPort {
  shown: Shown[] = [];
  listed: Listed[] = [];
  dismissals: Dismissal[] = [];
  notices: { boot: number; step: number; list: readonly string[] }[] = [];
  hookWrites: {
    boot: number;
    step: number;
    ready: boolean;
    path: Path;
    bump: boolean;
  }[] = [];
  // each status notice, and whether every submitted record was on storage when it fired
  statuses: { boot: number; step: number; ready: boolean; durable: boolean }[] =
    [];
  private m = 0;
  constructor(
    readonly plan: AppPlan,
    readonly clock: () => number,
  ) {}

  // the list as the application reads it after a step; each entry that was not in the boot's previous sample is a
  // new listing
  show(boot: number, list: readonly Entry[]): void {
    const last = this.shown[this.shown.length - 1];
    const before = last?.boot === boot ? last.list : [];
    if (
      last?.boot === boot &&
      before.map(entryText).join() === list.map(entryText).join()
    )
      return;
    if (!list.length && !before.length) return;
    const had = new Set(before.map(entryText));
    for (const e of list)
      if (!had.has(entryText(e)))
        this.listed.push({ ...e, boot, step: this.clock() });
    this.shown.push({ boot, step: this.clock(), list: [...list] });
  }

  // what boot `boot` showed at its latest sample
  showing(boot: number): readonly Entry[] {
    for (let i = this.shown.length - 1; i >= 0; i--)
      if (this.shown[i].boot === boot) return this.shown[i].list;
    return [];
  }

  conflicts(boot: number, list: readonly string[]): void {
    this.notices.push({ boot, step: this.clock(), list: [...list] });
  }

  status(boot: number, client: Client, ready: boolean): void {
    const durable = !!client.journal?.allDurable();
    this.statuses.push({ boot, step: this.clock(), ready, durable });
    const w = this.plan.writeOnStatus(this.m++);
    if (!w) return;
    this.hookWrites.push({ boot, step: this.clock(), ready, ...w });
    client.write(w.path, w.bump, true);
  }
}

export class World implements Host {
  readonly storage: Storage<Rec, S> = newStorage();
  // memory journals of boots that found the journal unreadable
  readonly memories: Storage<Rec, S>[] = [];
  readonly relay: ToyRelay;
  readonly app: App;
  client: Client;
  boot = 1;
  step = 0;
  clientSchema = 0;
  acts: Act[] = [];
  waiters: Waiter[] = [];
  // every answer the schedule asked for, resolved against the listed conflicts
  asked: {
    boot: number;
    step: number;
    key: string;
    how: 'discard' | 'reauthor';
  }[] = [];
  // every answer the schedule made to a stored conflict the client did not offer then
  unoffered: { boot: number; step: number; key: string }[] = [];
  // every message as it arrived on a connection's client end, with the step (environment)
  arrivals: { conn: number; step: number; d: Down }[] = [];
  private arrived = new Map<number, number>();
  // which schedule step created each lineage and whether it started empty, so an oracle can read its cuts and its
  // emptiness off the schedule
  lineages: { name: string; step: number; empty: boolean }[] = [
    { name: 'L1', step: 0, empty: true },
  ];
  // the step each boot started at, and which boot opened each connection
  bootSteps: number[] = [0, 0];
  connBoot = new Map<number, number>();
  private conns = 0;
  connsAtCrash = 0;
  // the connections the world opened, by id, and the serial number of the last handoff
  private connById = new Map<number, Conn>();
  private handed = 0;

  constructor(
    readonly cfg: Cfg = {},
    plan: AppPlan = quietApp,
  ) {
    this.relay = new ToyRelay(
      !cfg.relayWithoutReceipts,
      !cfg.relayKeepsDisplaced,
      () => this.step,
    );
    this.relay.seededAtOnce = cfg.mutant === 'relaySeededAtOnce';
    this.relay.seedsNonEmpty = cfg.mutant === 'relaySeedsNonEmpty';
    this.relay.seededBeforeOwnRow = cfg.mutant === 'relaySeededBeforeOwnRow';
    this.relay.seedKeepsEmpty = cfg.mutant === 'relaySeedKeepsEmpty';
    this.relay.seededBeforeDuplicate =
      cfg.mutant === 'relaySeededBeforeDuplicate';
    this.relay.evictsNonEmpty = cfg.mutant === 'relayEvictsNonEmpty';
    this.relay.rememberedSeededAtOnce =
      cfg.mutant === 'relayRememberedSeededAtOnce';
    this.relay.seedSkipsReceipts =
      cfg.mutant === 'relaySeedResendSkipsReceipts';
    this.relay.evictsWithMembers = cfg.mutant === 'relayEvictsWithMembers';
    this.relay.settledFirstRun = cfg.mutant === 'relaySettledFirstRun';
    this.relay.noStampGate = cfg.mutant === 'relayNoStampGate';
    this.relay.welcomeOmitsPre = cfg.mutant === 'welcomeOmitsPre';
    this.relay.dropsOrdinarySchema = !!cfg.relayDropsOrdinarySchema;
    this.relay.broadcastsToAll = !!cfg.relayBroadcastsToAll;
    this.relay.welcomeOmitsSchema = !!cfg.relayWelcomeOmitsSchema;
    this.relay.schemaAtOnce = cfg.mutant === 'relaySchemaAtOnce';
    this.app = new App(plan, () => this.step);
    this.client = this.newClient();
  }

  protected newClient(): Client {
    return new Client(this, this.boot);
  }

  open(boot: number): Link {
    const id = ++this.conns;
    this.connBoot.set(id, boot);
    const conn = newConn(id, () => this.step);
    this.connById.set(id, conn);
    this.relay.connect(conn);
    return { id };
  }

  isUp(link: Link): boolean {
    return !!this.connById.get(link.id)?.up;
  }

  hasDown(link: Link): boolean {
    return !!this.connById.get(link.id)?.toClient.length;
  }

  hand(link: Link, up: Up): void {
    const conn = this.connById.get(link.id);
    if (conn) wireSend(conn, up, ++this.handed);
  }

  take(link: Link): Down | undefined {
    const conn = this.connById.get(link.id);
    return conn && wireTake(conn);
  }

  close(link: Link | null): void {
    if (link) this.relay.drop(this.connById.get(link.id) ?? null);
  }

  // every frame a boot took into its state, with the step (the client's event)
  readonly applied: { boot: number; conn: number; step: number; t: string }[] =
    [];
  frameApplied(boot: number, link: Link, d: Down): void {
    this.applied.push({ boot, conn: link.id, step: this.step, t: d.t });
  }
  // every pending write an install barred, and whether only the bound from the cut barred it
  readonly barredKeys: { key: string; byCut: boolean }[] = [];
  barred(key: string, byCut: boolean): void {
    this.barredKeys.push({ key, byCut });
  }

  // the connection the current client holds, as the world sees it
  get conn(): Conn | null {
    const link = this.client.conn;
    return (link && this.connById.get(link.id)) ?? null;
  }

  memoryStorage(): Storage<Rec, S> {
    const st = newStorage<Rec, S>();
    this.memories.push(st);
    return st;
  }

  now(): number {
    return this.step;
  }

  journals(): Storage<Rec, S>[] {
    return [this.storage, ...this.memories];
  }

  // called after every step, settle's included, so a property sees each one
  onStep: (() => void) | null = null;

  exec(a: Act): void {
    this.apply(a);
    for (const c of this.relay.everConns) {
      const total = c.taken.length + c.toClient.length;
      const before = this.arrived.get(c.id) ?? 0;
      if (total > before)
        for (const d of c.toClient.slice(c.toClient.length - (total - before)))
          this.arrivals.push({ conn: c.id, step: this.step, d });
      this.arrived.set(c.id, Math.max(before, total));
    }
    // the end of the turn: an idle journal starts appending what this turn submitted
    this.client.journal?.start();
    this.app.show(this.client.boot, this.client.unstored());
    this.onStep?.();
  }

  private apply(a: Act): void {
    this.step++;
    this.acts.push(a);
    const c = this.client;
    const j = c.journal;
    const r = this.relay;
    switch (a.t) {
      case 'write':
        return c.write(a.path, a.bump, a.schemaOk);
      case 'answer': {
        const list = a.stored
          ? heldConflicts(j?.durableState ?? initialState())
          : c.conflicts();
        if (!list.length) return;
        const key = list[Math.floor(a.pick * list.length)];
        if (c.conflicts().includes(key))
          this.asked.push({ boot: c.boot, step: this.step, key, how: a.how });
        else this.unoffered.push({ boot: c.boot, step: this.step, key });
        c.answer(key, a.how);
        return;
      }
      case 'wait':
        this.waiters.push(c.whenAcked());
        return;
      case 'dismiss': {
        const list = c.unstored();
        if (!list.length) return;
        const e = list[Math.floor(a.pick * list.length)];
        const before = j?.unlanded().length ?? 0;
        const takes = !!j && !j.failed && !j.closed && !c.ended;
        c.dismiss(e.key);
        const submitted = !!j
          ?.unlanded()
          .slice(before)
          .some(
            (r) =>
              r.k === 'reported' && r.key === e.key && r.verdict === e.verdict,
          );
        this.app.dismissals.push({
          ...e,
          boot: c.boot,
          step: this.step,
          submitted,
          takes,
        });
        return;
      }
      case 'press':
        c.pressed = a.on;
        return;
      case 'connect':
        return c.connect();
      case 'deliver':
        c.deliver();
        return;
      case 'relay':
        r.step(a.pick ?? 0);
        return;
      case 'persist':
        r.persist(a.n);
        return;
      case 'out':
        r.release();
        return;
      case 'relayCrash': {
        const was = r.gen.lineage;
        r.crash();
        // a restore row lost in the crash: the boot named another lineage
        if (r.gen.lineage !== was)
          this.lineages.push({
            name: r.gen.lineage,
            step: this.step,
            empty: r.empty,
          });
        c.dropped();
        return;
      }
      case 'drop':
        r.drop(this.conn);
        c.dropped();
        return;
      case 'lineage':
        r.rehydrateNewLineage(!!a.empty);
        this.lineages.push({
          name: r.gen.lineage,
          step: this.step,
          empty: !!a.empty,
        });
        c.dropped();
        return;
      case 'evict':
        if (r.evict())
          this.lineages.push({
            name: r.gen.lineage,
            step: this.step,
            empty: true,
          });
        return;
      case 'peer':
        return r.peerWrite(a.path, a.bump);
      case 'cut':
        return r.cut(a.policy, a.drop ?? null, !!a.migrate);
      case 'policy':
        if (a.bump) r.noBump.delete(a.path);
        else r.noBump.add(a.path);
        return;
      case 'compacting':
        r.compacting = a.on;
        return;
      case 'land':
        j?.land();
        c.afterLand();
        return;
      case 'fail':
        if (j?.fail(a.landed)) c.onStorageFailure();
        return;
      case 'compact':
        if (c.phase !== 'loading' && c.phase !== 'reading')
          if (j?.compact(a.fails, a.prune) === 'failed') c.onStorageFailure();
        return;
      case 'clear':
        return c.clear();
      case 'close':
        return c.close();
      case 'release':
        return c.release();
      case 'load':
        return c.load();
      case 'read':
        return c.read(!!a.unreadable);
      case 'crash':
        j?.crash(a.inflightLands);
        this.connsAtCrash = this.conns;
        if (!a.keepConn) r.drop(this.conn);
        this.boot++;
        if (a.upgrade) this.clientSchema++;
        this.bootSteps[this.boot] = this.step;
        this.client = this.newClient();
        return;
    }
  }

  // fairness: storage works, the client boots, the connection comes up, the relay persists and releases,
  // conflicts get answered, listed entries get dismissed
  settle(limit = 1000): boolean {
    let reauthors = 2;
    const r = this.relay;
    for (let i = 0; i < limit; i++) {
      const c = this.client;
      // fairness: an outdated client is upgraded to the room's schema version when it boots again
      if (c.ended || c.journal?.failed || c.journal?.closed) {
        this.exec({
          t: 'crash',
          inflightLands: true,
          ...(c.ended === 'outdated' && this.clientSchema < r.schema
            ? { upgrade: true }
            : {}),
        });
        continue;
      }
      if (c.phase === 'loading' || c.phase === 'reading') {
        this.exec({ t: c.phase === 'loading' ? 'load' : 'read' });
        continue;
      }
      if (c.phase === 'birthing') {
        this.exec({ t: 'land' });
        this.exec({ t: 'release' });
        continue;
      }
      if (r.compacting) this.exec({ t: 'compacting', on: false });
      if (!this.conn?.up) {
        this.exec({ t: 'connect' });
        continue;
      }
      const j = c.journal as ToyJournal<Rec, S>;
      if (j.inflight) this.exec({ t: 'land' });
      this.exec({ t: 'release' });
      if (r.hasFrames()) {
        this.exec({ t: 'relay' });
        continue;
      }
      if (r.durable < r.rows.length) {
        this.exec({ t: 'persist', n: 99 });
        continue;
      }
      if (r.canRelease()) {
        this.exec({ t: 'out' });
        continue;
      }
      if (this.conn?.toClient.length) {
        this.exec({ t: 'deliver' });
        continue;
      }
      if (c.conflicts().length) {
        const how = reauthors-- > 0 ? 'reauthor' : 'discard';
        this.exec({ t: 'answer', pick: 0, how });
        continue;
      }
      // fairness: the application eventually dismisses what the list shows
      if (c.unstored().length) {
        this.exec({ t: 'dismiss', pick: 0 });
        continue;
      }
      if (j.inflight || !j.allDurable() || r.queue.length) continue;
      // the press comes last, so a run that ended unpressed passes through an otherwise ready state
      if (!c.pressed) {
        this.exec({ t: 'press', on: true });
        continue;
      }
      if (c.ready()) return true;
      if (pendingKeys(c.mem).length === 0 && !this.conn?.toClient.length)
        return true;
    }
    return false;
  }
}
