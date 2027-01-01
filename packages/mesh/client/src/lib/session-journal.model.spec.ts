/**
 * MODEL: a sync client that records every fact in a journal and releases a send only after its record is on
 * storage, and shows the writes that were not stored as state. A design record: it tests no library code. The model is in
 * `testing/session-journal-model.ts`; the generators, properties and neutered rules are in
 * `session-journal.model.support.ts`, the pinned rows here, the sweeps and kill tables in
 * `session-journal.model.nightly.spec.ts`.
 *
 * Every property reads what was delivered or stored: every handoff the client made to a connection and every
 * message it took (each connection's trace), the envelopes the relay received (with the number of welcomes the
 * client had taken off that connection when it handed each over), the welcomes the relay released,
 * what the `unstored` list showed after each step, the dismissals the application made (and whether the journal took
 * the `reported` each asked for), the conflict notices and settlements the application received, the batches that reached storage
 * (with the boot that wrote each and the step it landed at), and the schedule itself. No property reads the
 * client's maps or a label the client writes for itself; the fold oracle recomputes the state from stored records.
 * The environment adds stamps no client reads: the step of each handoff and each message taken, the step and
 * submit call of each record, the step the journal stopped taking records, the records submitted to it that never
 * landed, the relay's full evidence when it made each welcome, and the answers the schedule asked for.
 *
 * NON-COVERAGE:
 *  - room creation is modeled with these limits: the stub relay has no `seed-shape` validation and no
 *    room policy (the client only ever sends a well-formed seed, and no seed fails the emit-side policy); the rival
 *    creator is the one peer member, whose writes are always admitted; a seed's value is abstract (a root set at
 *    epoch 0: the root's register, a sibling at no path in a client's view, never cited); "a seed never doubles" is checked as structure (a carried write is
 *    never sent on its own) and by the content oracle below; a `'seeded'` refusal row in an empty room cannot happen,
 *    so a refused first envelope is pinned with a frame of another member put on the wire.
 *  - CONTENT (`contentLaws`) is the oracle's own bookkeeping, by content tag: a write's content is its tag (a reauthor
 *    keeps the tag of the write it replaces); a boot's store starts as the tags of the writes pending in what it read;
 *    a recorded write puts its tag in the store and it stays there, whatever its verdict, until the install group of a
 *    snapshot welcome that is not empty lands (then the store is the tags still pending after that group, less what a
 *    seed still pending keeps out of the queue: the snapshot replaced it outright); a seed holds the store as it was
 *    when its record was submitted; an admitted seed puts every tag it holds into its lineage's room, an admitted
 *    write its own tag, a lost admission nothing. Laws: no content enters one lineage's room twice (`contentOnce`);
 *    no write stored `discarded` in a lineage has its content put into that lineage's room by a seed, and no content
 *    the CLIENT reported discarded (its report or its stored `judged discarded`, whichever first) enters ANY room by a
 *    later admission (`contentDiscarded`; a consumer's own `discard()` is outside that law); no conflict
 *    is offered while a pending seed of the running boot, or a seed it minted that was lost and is not decided, holds
 *    its content (`contentHidden`); a seed's `acked` group subsumes every held conflict whose content it holds and no
 *    conflict whose content it does not hold (`contentSubsumed`), and acknowledges no write the relay
 *    never admitted whose content it does not hold (`contentCarried`). Every non-empty snapshot install removes
 *    refused effects, prompted or not, in the oracle and in the model alike. Left out: values and
 *    merges, the peer's content, acknowledged content after a non-empty snapshot (it is in the room; a seed of that
 *    lineage cannot follow), and a plain refusal (`schema`, `order`, `compacting`, a conflict) as a claim of removal
 *    (a seed carries its effect as a carried refusal).
 *  - minting a seed: the op-log flush before it and the emit-side policy rejecting it (which writes neither record
 *    and ends the session) are not modeled; the store's value and its materialization are abstract, so "the content
 *    a seed's acknowledgement covers reached the relay" cannot be proved here, only that the seed was admitted.
 *  - a key a pending seed carries or parks is never handed over as itself in the seed's lineage once a room known to
 *    be empty takes only seeds, so receipts naming such a key, and its own echo, are unreachable
 *    through the client's queue; the two pins that exercise "receipts first" and the verdict law on them put a copy of
 *    the carried write on the wire past the world (which `handedThroughWorld` reports, as it must).
 *  - values: a write is an identity with a path, a bump flag, an epoch, its cites and a content tag; no store,
 *    no materialization, no merge folds, no conflict wrapper. Stamps and the clock are the version numbers.
 *  - the handshake beyond hello ids and answering welcomes: never suspended (a delta or up-to-date welcome always
 *    names the instance the client holds), no timeout, no id validation; an unprompted cut welcome goes to the
 *    members present at the cut, as on the real relay, so it never arrives before the
 *    answer to a hello (the old stub's environment `relayBroadcastsToAll` still sends it to every open connection);
 *    presence, directs, votes.
 *  - an earlier break probe (`zz-client-break.spec.ts`, folded in and deleted): its generators (200-step schedules,
 *    bumps half the time, about four times this file's rate of new lineages and evictions, frequent relay crashes, a
 *    seed-heavy opening; 9000 schedules plus 3000 seed-heavy, each with and without the flag) reached one behavior
 *    whose consequence this file's laws did not see: a peer envelope taken before any welcome, now unreachable
 *    through the faithful stub and swept in the broken environment. More volume, no other new shape. Its relay
 *    oracles are E1 and E7 here, its parking oracle the seed laws and `lostSeedParking`; its differential of the two
 *    state forms is kept below; its fuzz and control tests are not.
 *  - the room policy and its emit-side check, except the host's right to bump: world state, no row, by
 *    default every client may bump everywhere; the act `policy` switches it for the clients at a path (peers always
 *    may), drawn from a third stream so the schedule's and the dismissals' draws stay as they were. A held boot's group
 *    never fails the emit-side check.
 *  - the relay's epoch rule is the real one: a write whose epoch is above the baseline at its path (the
 *    highest epoch admitted there in the room's content) is refused `epoch-bump` when the policy does not let its
 *    writer bump there, before the cite test; nothing is refused for a low epoch. The laws read at the relay on the
 *    floors (E1, E7) are stated below.
 *  - the floors are stated twice, apart: the model's fold reads one record at a time (the own
 *    evidence an `adopted` carries, the settled floor raised by an `acked` that is not a receipt ack of an install
 *    adopting another generation, the pending own writes no seed carries); `RuleFloors` reads the floor rule's own words over
 *    stored records and their groups (the environment's stamps). `loadIsFold`, `durableIsFold`, `floorsAtMint` and
 *    `mintContext` compare the two. A snapshot install's `adopted` carries the own evidence read from the siblings the
 *    welcome carries (origin and epoch each); a delta's or an up-to-date one's carries none; an `acked` written from a
 *    welcome's receipts says so (`receipt`).
 *  - a duplicate answer is never the only sign of an admission with one origin per journal and displacement, so
 *    ignoring it is checked only without displacement and with a fresh origin per boot.
 *  - `crossTab: 'ephemeral'`: the memory journal is exercised only through a boot that found the journal
 *    unreadable.
 *  - schema versions are tested for a marked seed (the room's version against the stamp of the boot that minted it)
 *    and for a hello (against the boot's version). An ordinary envelope carries no version and a faithful
 *    relay never drops it `schema`; the client's handling of that drop is exercised only in the labeled defensive
 *    environment `DEFENSE` (a relay that drops an ordinary write `schema` by its flag), with its own sweep, reach list,
 *    kill rows and pins. Every welcome carries the room's version, and one above the boot's ends the session as
 *    outdated before anything of it is installed, so a client is outdated through its hello's `schema`
 *    reject or, where its hello was judged before a migration cut, through the cut's welcome. The cut's welcome is
 *    queued to every member ahead of any later answer, so through a faithful relay a seed's `schema` drop
 *    never reaches a running boot: the client's handling of it is exercised only in `DEFENSE`, whose relay
 *    also sends welcomes without a version (read as 0), which reopens that race. The seed's echo that tells an
 *    older client it is outdated is not modeled.
 *  - the reason `'incompatible'` (a restored write the boot cannot send: another writer, protocol or policy version)
 *    is not modeled: the model has no writer, protocol or policy version and no boot filter.
 *  - where a host refusal (`compacting`) sits in the relay's admission order relative to the empty test is not
 *    specified; the stub tests `empty` first. The client's outcome is the same either way.
 *
 * LAWS READ AT THE RELAY ON THE FLOORS (`relayEpochLaws`, in every sweep and after every pin
 * that runs the laws):
 *  - the witness is the check's own replay of the room, from the schedule (peer writes, cuts, durability, relay
 *    crashes, new lineages, evictions) and the relay's log of what it received and decided: per path the baseline and
 *    one sibling per origin with its epoch; an admitted write replaces its origin's sibling and the siblings it cites,
 *    a seed is every path's register alone, a peer write cites every sibling at its path, a cut keeps every register,
 *    a relay crash keeps the durable rows, a lineage stored as empty and an eviction start with none. It shares
 *    nothing with the stub's register update.
 *  - E1: whenever the relay admits an own write, its epoch is not below the epoch of the sibling of its origin it
 *    replaces at its path (a seed: at every path). A seed admitted into an empty room replaces nothing.
 *  - E7: an own plain write (no bump) is never refused `epoch-bump`, with two exceptions, counted apart: (i) the
 *    client's own live sibling at that path at the mint is a write the relay refused (and never admitted), and the
 *    write's epoch is not above that sibling's (no faithful or mutant world here lifts it above, so a
 *    pin raises one delivered envelope to show the check fails). The live
 *    sibling is read off the stored records before the mint: the newest own write at the path, or a seed, with no
 *    `acked` or `judged` before the mint, or the newest own write there that the client still keeps after its verdict
 *    (a write the relay refused, and a seed lost to `'seeded'` or `order`, stay in the store until the
 *    judging boot takes a snapshot of a room that is not empty; `keptAfterVerdict`, read off the records and the
 *    welcomes, as `mintContext` reads it; a write restored as pending into the minting boot counts). There is no parked kind: a
 *    write minted while a lost seed is undecided is parked with that seed, never sent, so
 *    its refusal has nothing to excuse (seed 278745534, opening 0, is now such a write).
 *    (ii) the write's binding is another generation than the room's and continues there by eligibility, with its stamps as minted; each
 *    such excuse needs a baseline at the path that fell between the mint and the refusal (`E7.cause`), which in this
 *    stub only a relay crash that lost rows can make (a cut keeps every register).
 *  - every floors mutant dies on E1 (a floor too low) or E7 (a floor too high) in the kill sweep, with its count
 *    (`FLOOR_KILLS`), and in its pin; each row also counts the floors round enumerated (`floorsEnumerated`: the round's
 *    branches fixed in turn, 384 schedules) and is at 20 runs or more in the two together,
 *    asserted, but for `lostSeedWindowSent` (its law is `lostSeedParking`; `FLOOR_THIN` says so). Every law holds over
 *    the enumeration with and without the flag. `receiptFlagIgnored` dies on no law at the relay: the write it counts
 *    was admitted in the lineage and no cut here lowers a baseline, so the floor it raises is never above one; its pin
 *    shows the faithful wire and claims no kill. `newGenSticky` was removed: the bit it kept set is set by every first
 *    `adopted` and it never cleared it, so it was `receiptAckNeverCounts` in every world.
 *  - reach (`REACH`): an own admission replacing its own sibling above epoch 0; a held edit minted after a reboot and
 *    before its welcome replacing its own sibling above epoch 0 in the generation held after a cut, and after a
 *    compaction dropped the acknowledgement that gave the epoch (the floors round, `floorsRound`, its own seeds and
 *    stream, appended to every sweep); a plain write where the host does not let the clients bump at a path a peer
 *    bump raised; an excuse (i); a cut and an eviction while a seed is pending, and after a seed was lost, each
 *    followed by a write E1 or E7 judges: one that replaces an own sibling at the relay, or a plain one refused
 *    `epoch-bump`.
 *  - not covered: a cut that lowers a baseline (the stub has no tombstones and its discard cut keeps the document),
 *    so exception (ii) is never reached on the unbroken model; the room's policy beyond the right to bump; a peer's
 *    refusals; E1 and E7 for a write that never reached the relay.
 *  - the parking window: a write recorded after a seed's loss and before the next
 *    `adopted` is parked with the seed; pinned on the break probe's schedule (`lostSeedThenPlain`: the snapshot discards it with
 *    a report; an empty welcome's seed carries it; after the snapshot it is stamped from the registers). The window
 *    ending at the judgement (`lostSeedWindowSent`) is red on E7 at the relay (`FLOOR_KILLS`, and the pin), and on
 *    `durableIsFold` and `seedGroup`. Reach: `parkedBehindLostSeed`, `seed:parkedDiscarded`, `seed:parkedCarried`.
 *  - law `lostSeedParking` (an end law): the parking rule read from the landed records, the trace and
 *    the list, never from the fold's `lost`, `oracle()` or `lossWalk`. A window runs from a landed `judged seeded` or
 *    `judged order` of a seed to the next landed `adopted`. No write recorded in it is ever handed to a connection, and
 *    nothing the seed parked is handed over after the loss; each ends one way: at a deciding install that is not
 *    empty, `judged discarded` in its group (or acked by its receipts) and listed; at an empty one, carried by that
 *    group's seed and not judged there (or, contested, discarded and listed in the loss's own group). A write recorded
 *    after a deciding install that is not empty, and before the next seed, is discarded only where its binding cannot
 *    continue in the installing generation, and in a run that settled it is settled. Mutants, each with a pin and a
 *    sweep count beside the two restatements: `lostSeedWindowSent`, `lostSeedKeptPastInstall` (the window kept past the
 *    deciding install), `parkedDiscardedUnlisted` (discarded without a listing; only this law sees it).
 *
 * THE STATE KEPT COMPACT AT EVERY GROUP (the model flag `compactAtEveryGroup`, a second faithful form
 * of the client, not a mutant):
 *  - what it shows: whether keeping the client's state compact at every group (the in-memory state after every group
 *    it submits, the durable state after every group the journal lands or loads) changes what an observer sees. The
 *    faithful sweep runs under it with the same seeds and steps; law `compactForm` (under the flag only) holds the
 *    durable state, the in-memory state and a fresh load to a fixed point of `compactState` that names no write but
 *    a pending one, a held conflict or an open entry of `unstored`; the mutant `compactKeepsAcked` breaks it (pinned).
 *    The env variable `MESH_MODEL_COMPACT_EVERY_GROUP=1` runs every world of this file under the flag (for running
 *    the pinned tests so).
 *  - the differential, kept: every run of the faithful sweep played with and without the
 *    flag and compared on every frame each connection carried both ways, every frame the relay received with its
 *    outcome, the list as shown and its listings, the conflict and status notices, every stored batch, the waiters'
 *    outcomes and `acked()`, `hasUnacked()` and `ready()` at every step: no difference in 1882 runs. Held conflicts
 *    listed in verdict order (the write-order listing undone) differ on the notices, so it can fail.
 *  - what it does not show: the real fold. Compacting after each group is not compacting after each record, and the
 *    model's `compactState` is not the fold the transcription writes; that fold is the transcription's subject.
 *  - the acknowledgement API reads the durable state: the durable
 *    pending own writes plus whether a submitted `write` has not landed; the law reads the latter from the world's
 *    storage log (submitted and landed records), not from the journal (`ackedIgnoresUnlanded` dies on
 *    it). `whenAcked` is judged only where a waiter is pending, so the first 100 seeds of the sweep run again with a
 *    waiter at every write (`waitedProbes`, inserted after every stream drew). Its pin gives the same answers with and without
 *    the flag; `ackedFromMemoryOrder` (the old read) is red under the flag on `ackedApi` and `hasUnacked` and seen by
 *    nothing without it.
 *  - every answer for an own write that is not pending is ignored, a drop
 *    or a refusal (`citation`, `epoch-bump`, `'seeded'`): the client decides it from
 *    "pending in the state", the debt oracle (`debtTrace`) from the stored and submitted records (`pendingAt`). Pin
 *    M04: no refused effect with or without the flag; `settledDropApplied` (the old path) breaks `helloSince` and
 *    `oneHelloOutstanding` without the flag. Pin `refusedAgain` (a remembered refusal of a copy put on the wire):
 *    `settledRefusalApplied` (the old path) breaks `refusedInStore`, `helloSince`, `oneHelloOutstanding` and
 *    `readiness`. Through the client's queue no refusal names a write that is not pending in the kill sweep (150
 *    runs plus crash and opening runs: no law red), so the pin alone kills it.
 *  - the pinned tests under the flag: every faithful assertion holds. Red there, all kill assertions whose mutant reads
 *    a settled write the compact state no longer holds: the five resend pins (`pumpSends` reads `mem.judged` of a
 *    judged write), S12's `seedLossListed` and S14's `subsumedListed` (`unstored()` reads `mem.judged` of a seed's
 *    outcome or a subsumed conflict), M04's `settledDropApplied` (`mem.seeds` of a judged seed: under the flag the drop
 *    takes the ordinary path and breaks `refusedInStore`). Not a difference of the faithful client.
 *
 * KINDNESSES KEPT (what each leaves untested in the client):
 *  - the relay's evidence is this stub's: explicit dots plus each origin's settled prefix (the end of its first
 *    admitted run, wherever that run starts), and a cut may collect one path's dots that are no longer in its
 *    register; the client's cite pre-check is checked against that rule only, not against the relay's own
 *    collection (the real relay keeps a frozen path extent for pre-cut dots).
 *  - a delta or up-to-date welcome can only answer the first hello of a connection made while nothing is owed, so
 *    no such welcome ever arrives while a debt is open: the client's handling of one there is untested.
 *  - receipts travel as the list of keys the ranges hold.
 *  - one peer member whose writes are always admitted: no client rule reads a peer's refusals.
 *  - the relay restores its latest durable rows after a crash, never an older checkpoint: the client is never
 *    told something the relay later forgets, apart from at-once drops decided on rows that were then lost.
 *  - status hooks never throw: what a throwing status hook does to release order is untested.
 *  - a compaction's snapshot write is one step and a prune never fails: a prune failure's leftover keys are
 *    the journal's concern, and below the snapshot.
 *  - storage fails only an append, a snapshot or a read (`unreadable`); a corrupt record or unknown format is the
 *    same answer as unreadable.
 *  - a hook that writes does so through the public write path only.
 *
 * ASSUMPTIONS (laws of other parts, taken as given):
 *  - journal: one writer; batches get consecutive numbers with one append in flight; a batch closes when its
 *    append starts, and an idle journal starts it at the end of the submitting turn; a group is in one batch;
 *    a record is released only after its batch landed; a failed append or snapshot is final; load is the
 *    snapshot plus the batches above it; a crash keeps a prefix that holds every released record (and maybe a
 *    batch whose append rejected); a clear writes a snapshot of the initial state above every sequence number.
 *  - relay: a generation has lineage, instance, index and replayBase, written once at the cut; a replay cut keeps
 *    replayBase, a discard cut sets it to its own index; receipts survive cuts and the duplicate step reads them;
 *    admission order is generation fence, schema, duplicate, remembered refusal, order, then the admission
 *    checks; generation, order and compacting are answered at once and not remembered; a `schema` answer (a seed's
 *    drop, a hello's reject) is not remembered, is no row and takes no sequence number, and leaves through the queue
 *    behind everything ahead of it; every other answer, broadcast and welcome leaves in that queue once
 *    its row is durable; a seed admitted above the room's version raises it; a checkpoint without generation
 *    fields restores as a new lineage through one restore row at the next sequence number, which every welcome waits
 *    for and whose loss in a crash mints another lineage; it keeps the registers, the schema version, the sequence
 *    number and emptiness and forgets the other evidence, receipts and refusals.
 *  - a hello from an origin that already holds a connection displaces it; nothing buffered on the displaced
 *    connection is admitted or answered afterwards (one row runs the relay without displacement). A hello rejected
 *    `schema` joins nothing and displaces nobody (OPEN: the check sits in the hello path before the join, and nothing
 *    says so of displacement).
 *  - a register holds one sibling per origin: a newer write of an origin replaces its older one.
 *  - every route an envelope can take is the client's send queue.
 *
 * DECLARED BEHAVIOR (choices made, each pinned):
 *  - a seed dropped `schema` ends the session as outdated, and so does a hello rejected `schema`
 *    and a welcome above the boot's version (before anything of it is installed: no `adopted` of its
 *    generation, nothing handed into its instance, `newerWelcome`; the variant `newerWelcomeInstalled` installs it):
 *    from the step the boot takes that answer (that step included) it stores no record, makes no report or notice and
 *    hands nothing to any connection (a change submitted before the ending that lands after it is not announced either);
 *    the seed, what it carries and
 *    what it parks stay pending; `acked()` is true and a waiter resolves exactly when nothing was outstanding at the
 *    ending and nothing was written since, else `acked()` is false and a waiter rejects `outdated`. The ending writes no
 *    record. A reboot of the same client meets the same drop. A `seed` record keeps the version it was
 *    minted under and its envelope carries that version; a boot of another version never hands it over: its first
 *    empty welcome supersedes it (a new seed carrying its carried entries and dependents, no conflicts), a welcome
 *    that is not empty and does not name it fences it. The old path (the seed
 *    judged, what it carried discarded and reported) is the variant `seedSchemaJudged`; a run's fairness upgrades an
 *    outdated client at its next boot.
 *  - the cite pre-check gates a handoff: an install pre-checks a pending write bound to another instance only if
 *    that write was not yet handed into the welcome's instance on the current connection; one already handed in is
 *    left to the relay's answer. A new connection pre-checks everything replayed again.
 *  - reports are state: the list `unstored` shows, in the order of the writes' own records
 *    (the order they were made in, not the order their verdicts arrived in), every own write whose
 *    durable verdict is refused or discarded and that has no durable `reported`, less the dismissals the application
 *    submitted in this boot; nothing is listed before its verdict is durable, nothing whose dismissal is durable is
 *    listed again (`unstoredExact`, `unstoredOrder`, at every step, from stored records and the dismissals made). A
 *    dismissal records `reported` in the act that makes it (`dismissRecorded`). A subsumed conflict, a conflict and a
 *    seed's own outcome have no entry. The generator dismisses listed entries at arbitrary steps and, half the time,
 *    right before a crash; a fair run's application dismisses what is listed, after which nothing is listed or owed
 *    (`unstoredClosed`). A dismissal in an ended session (storage failure, outdated) records nothing: the entry stays
 *    listed and is listed again at the next boot (`dismissRecorded` reads the outdated ending off the
 *    wire, the variant `dismissRecordedWhenEnded` records it; with a failed journal nothing could be recorded anyway);
 *    an outdated boot's list is read by the same law (an entry whose `judged` lands after the boot ended is listed).
 *  - `clear()` discards owed reports with everything else: a cleared journal lists nothing (`closedAfterClear`),
 *    waiters reject `'cleared'`, and nothing more is handed over by the session, from the call on (read
 *    from the trace's handoffs, since a frame handed before the call may still reach the relay). The next boot's journal is empty once the clear
 *    has landed: its wipe waits for the append in flight, and a crash before the wipe lands leaves the
 *    journal as it was, so the next boot continues it and sends its pending writes (pinned both ways).
 *  - a boot over an unreadable journal runs on a memory journal with an origin of its own and speaks of its own writes
 *    only: `acked()` there is true while the stored journal holds a pending write, which the next readable boot sends
 *    (not a fault; kept as a pin that says so).
 *  - a connection gets nothing of the room before its welcome: the stub releases a broadcast only to
 *    the members it had when it queued it, each behind that member's welcome; and a client drops an envelope taken
 *    on a connection before that connection's welcome (`debtTrace` and `regsTaken` read the trace so). Pinned on the
 *    break probe's schedule: the old stub alone (`relayBroadcastsToAll`, a labeled broken environment)
 *    breaks nothing, and has its own sweep (899 runs take such a frame); with `appliesBeforeWelcome` (the client
 *    applying it) a plain write is refused `epoch-bump` and E7 is red in the pin; in the kill sweep it breaks
 *    `mintContext` (279 runs, the count kept; 131 before the view held sibling sets) and `helloSince` (180), not E7. Through the faithful stub
 *    `appliesBeforeWelcome` is the faithful client.
 *  - a connection gets nothing before its welcome, per connection: a boot that installed a welcome and
 *    reconnects drops a peer frame taken on the new connection before its welcome (`dropKeyedByBoot`, the rule keyed
 *    by the boot, breaks `mintContext` in the old stub's environment; pinned).
 *  - held conflicts are listed in the order of the writes' own records: law `conflictOrder` reads every
 *    notice and the offered list at every step against the order the writes' records landed in (all boots, so the
 *    order is the same across a reboot and a compaction). `conflictsInVerdictOrder` (the old listing) breaks it on
 *    a schedule by hand (pinned: an install judges a later write before the relay refuses an earlier, bumped one;
 *    seed 418118302 opening 1 showed it before the replay bar changed that run's verdicts), in the kill sweep (22 runs, 21 of them forced opening 31; reach `conflicts:several`) and in the conflict round
 *    (`conflictsEnumerated`, 64 fixed schedules: the install's pre-check judges later writes before the relay
 *    refuses an earlier one; 32 runs, asserted at 20 or more); under the flag a state compacted at every group
 *    is rebuilt in write order, so that mutant shows nothing there. No pin's expected order moved.
 *  - mint order on the receive side is compared per boot; a late frame from a connection the client no longer owns
 *    is the business of displacement and of the terminal and verdict laws.
 *  - the configurations without displacement or with a fresh origin per boot may break `terminalStays` and
 *    `verdictTruth`, and, only in a run that kept a connection across an upgrade, `contentDiscarded` and
 *    `contentOnce` as well (a supersession across versions in the same instance is
 *    protected by displacement alone). "Kept across an upgrade" is read off the trace: the relay took an envelope
 *    from a connection of some boot after a later crash that upgraded the client. A run without that may break
 *    nothing else; a schedule that breaks the two is pinned beside each, and one pinned schedule breaks all four.
 *  - a session ends once (the first ending stands): once a waiter of a boot was rejected for an
 *    ending, or the wire shows the boot took a seed's `schema` drop, every later rejection of a waiter of that boot
 *    for an ending carries the same reason (`firstEnding`, from delivered outputs). Outdated never follows a storage
 *    failure or a clear: an ending closes the connection, and a frame a clearing session takes changes nothing, so
 *    the wire's outdated step ignores frames taken from the boot's clear on.
 *  - an envelope is stamped with the lineage and index of the generation it was handed into, and a drop echoes
 *    them. A generation drop raises a debt unless it is of the held lineage with a lower index; a newer index
 *    raises one (pinned by putting the drop on the wire: the stub never makes one). A drop of another lineage is
 *    taken as raising one (the conservative reading; unreachable here, since a new lineage closes every
 *    connection).
 *  - every sibling a client holds is observable: a write minted at a path cites every sibling
 *    its boot held there and carries the highest of their epochs and the floor (`mintContext`). The siblings held are
 *    read off the frames the boot took (a snapshot's siblings less a seed's, a delta's writes, peer frames, the
 *    admission of its own pending writes, each removing its origin's sibling and the dots it cites) with its own
 *    writes still in the store over them, in record order (pending ones, and one kept after its verdict,
 *    below), which the oracle reads from the journal and the welcomes. No part of a register is declared
 *    unobservable.
 *  - what a reboot or a fresh load reads back is compared whole: the adoption (lineage, index, replayBase,
 *    instance), the pending and held writes as stored, the clock of every origin, the unbound pending writes, the
 *    floors and the open obligations; a pending write's generation is compared as lineage, index and instance (a
 *    binding's replayBase is read by no rule: eligibility reads the welcome's).
 *  - the flag that gives each boot a fresh origin records no `born`, so `helloOrigin` skips it.
 *  - room creation: the seed record is stored as two records of one group (the envelope as a `write` marked `seed`,
 *    then `seed` with what it carries), `adopted` first. A pending seed drops the own writes before it from the view of
 *    a write minted after it, and is never cited; one a snapshot of a room that is not empty replaced
 *    is out of the view with what it parked then.
 *    What a seed carries counts toward no floor. A dependent's send waits for its seed's `acked` on storage (found by
 *    `seedParks`: the model first released it on the echo). The fenced welcome is itself the snapshot room creation asks the
 *    client to take: fencing raises no further debt. Outcome laws are per lineage, as C3 and C4 are: a seed admitted
 *    in a lineage and then fenced by a rehydrated lineage (no receipts) has its carried entries discarded and
 *    reported, as an ordinary write's would be across a lineage change.
 *  - a room known to be empty: from an installed welcome that said `empty` until the next installed
 *    welcome, only a marked seed leaves unless an own seed's admission (echo or duplicate) was taken in between;
 *    writes parked meanwhile are pending (readiness, `acked()`, `hasUnacked()`), carried by the next seed if that
 *    welcome is empty, released as ordinary pending writes if not. This is the boot's memory, not folded. A carried
 *    conflict is hidden from the moment its seed's group is submitted, landed or not; an answer that names it then
 *    (the schedule may pick a stored conflict the client does not offer) is ignored.
 *  - `relaySeededBeforeOwnRow` (a `'seeded'` released before its own row is durable, after the admission that ended
 *    emptiness is) is killed by its pin only: the kill-row sweep's random persists rarely leave that gap.
 *  - seedRelay replays the relay's rows itself (from what the relay received and answered, the schedule's peer
 *    writes, cuts, persists, crashes and new lineages: a restore row at each restore without generation fields, and
 *    another at a relay crash that lost it; a seed admitted above the room's version raising it) and reads neither the
 *    stub's emptiness nor its durability. `schemaDurable` reads, at each `schema` answer's arrival, a fresh relay
 *    booted from the stub's durable rows: it holds a version above the one the answer was judged against.
 *  - a seed the host refuses (`compacting`) stays pending: nothing is judged or reported, what it
 *    carries stays hidden or parked, a snapshot is owed and no refused effect is recorded for it (the seed is the
 *    store); its sent mark for that instance is cleared but it is handed over again only at or after the next
 *    installing welcome, where one existing fate applies. The old rule (judged refused) is the variant
 *    `hostRefusedSeedRefused`, killed by the content laws on the pinned R1, R1b, R15, R18 and old D1 schedules and in
 *    the sweep. A seed dropped `order` is lost as a `'seeded'` seed is: stored `judged order`, the
 *    relay's own answer (`verdictTruth` is strict: the variant `seedOrderStoredSeeded` stores `seeded` and breaks it),
 *    folded as a lost seed exactly as `judged seeded` is, never listed, a snapshot owed, what it carried decided by
 *    the rule for a lost seed (`seedGroup` reads an `order` loss as a `'seeded'` one); the old path is the variant `seedOrderOldPath`. Through the
 *    client's queue it is reachable in no environment here (a seed is above every version its origin handed over in
 *    the generation; asserted by `seedDropKinds` in every sweep); it is pinned with a frame of a later own version put
 *    on the wire ahead of the seed, as another tab of the same origin would send.
 *  - an empty snapshot removes no refused effect (a seed carries "every refused write whose local
 *    effect no snapshot has removed yet"): it clears the debt and leaves the effects for any seed minted later in the
 *    boot. Found by `contentHidden`/`contentOnce` on a conflict carried by a seed that heard `'seeded'` before a new
 *    empty lineage (pinned); the old reading is the variant `emptySnapshotRemovesRefused`.
 *  - a room known to be empty with no seed pending now arises only after a `'seeded'` loss (or a seed dropped
 *    `order`, reached only by the pinned foreign frame); the D1 pins are built on `'seeded'`.
 *  - what a seed carried (carried entries, dependents, carried conflicts) is discarded only when the seed is lost
 *    (`'seeded'` or fenced) AND a snapshot of a room that is not empty has replaced the store (the old
 *    rule, discarded and reported at the `'seeded'` drop, is the variant `seededDiscardsAtDrop`). A `'seeded'` drop
 *    alone stores `judged seeded` for the seed, raises the debt and adds no refused effect (a lost seed is never a
 *    refused effect a later seed carries; its root set stays in the client's view until a snapshot of a room that is
 *    not empty); what it carried stays parked or hidden until the next install: not empty, that
 *    install group discards and reports them, receipts first; empty, the seed minted there carries them and, when this
 *    boot minted the lost seed, its conflicts. A non-empty snapshot installed while a seed is pending (contested)
 *    replaces the store outright: the seed and what it parks are not replayed over it; a later `'seeded'` then
 *    discards in its own group what that snapshot removed. The stored fact "lost, not yet decided" is the newest
 *    seed's `judged seeded` with no `adopted` after it (the fold's `lost`); "replaced, not yet lost" is memory of the
 *    boot (rule 2 below).
 *  - the stub relay's own laws (`seedRelay`, from the oracle's replay): a version the lineage admitted before hears
 *    `duplicate` before any empty test, receipts included; every `'seeded'` arrival, remembered ones included, waits
 *    for the durability of every row ahead of it; only an empty room with no open connection is evicted.
 *  - OPEN (conservative readings, each pinned or swept): a seed's own outcome (`'seeded'`, `fenced`, `superseded`) is
 *    never reported; a superseding seed carries the old seed's conflicts only when
 *    this boot minted the old seed (a seed minted after a reboot carries no conflict).
 *  - every installed snapshot of a room that is not empty removes the refused effects, prompted or not: an unprompted
 *    one (a cut) that arrives before the owed hello's answer clears the refused set; the debt and readiness still wait
 *    for that answer. The old reading (only the debt's answer removes them) is the variant
 *    `onlyDebtAnswerRemovesRefused`: on the pinned schedule H9 its next seed lists, hides and subsumes a
 *    conflict the cut had offered.
 *  - a conflict the consumer answered with `discard()` may enter a room inside a later seed:
 *    `discard()` answers the conflict and does not edit the store; the content law covers only what the CLIENT
 *    reported `discarded` (pinned; reach `content:discardUnheld`).
 *  - rules read from the decision on what a seed carried (each pinned or swept):
 *    1. contested, then a write (a dependent recorded after the replacement, its content in the store), then
 *       `'seeded'`: the drop discards only what the snapshot removed; the later dependent waits for the next install
 *       (the literal "discarded and reported at the drop" is the variant `discardAllAtContestedDrop`; on the schedule
 *       that follows it with a new empty lineage it breaks `contentDiscarded`).
 *    2. "a non-empty snapshot has replaced the store since the seed was minted" counts only a snapshot installed by the
 *       running boot: a reboot rebuilds the store from its first welcome and the pending tail, which holds the carried
 *       entries again; that first welcome is a snapshot and replaces the store again when the room is not empty.
 *    3. the stored records cannot say that a lost seed's conflicts were offered at the drop (contested, then
 *       `'seeded'`, when the seed parked nothing): after a reboot such conflicts are hidden until the first install,
 *       which offers them either way (not empty: the decision; empty: a seed minted after a reboot carries no conflict).
 *    4. contested, then a welcome of another instance that is empty (superseded): the new seed neither holds nor lists
 *       what the snapshot removed; each such write is discarded there and reported, with no eligibility test;
 *       nor does it inherit the old seed's carried conflicts, whose effect that snapshot removed: they are offered at
 *       that install and never closed `subsumed` (the old inheriting rule is the variant
 *       `supersededInheritsReplacedConflicts`, caught by `contentSubsumed` and `seedCarries`) (the old superseding rule is the variant
 *       `supersededCarriesReplaced`, caught by `contentCarried`).
 *    5. every install after a `'seeded'` loss is a snapshot (the hello names nothing while a snapshot is owed, a
 *       reboot's first hello names nothing, an unprompted welcome is a snapshot), so the next non-empty install is the
 *       deciding snapshot; asserted by `seedGroup`.
 *    6. an unprompted snapshot that is not empty (a cut) decides what a lost seed carried as well as the debt's answer:
 *       it replaces the store and removes the refused effects; the debt stays until the answer.
 *
 * WAITERS, THE VIEW AND THE CONFLICT LIST AFTER A VERDICT (the model side of the differential against the real
 * client):
 *  - a waiter pending when an own write is judged refused or discarded (`discarded`, `schema`, `order`, `compacting`,
 *    a seed's `order` loss included, as the real client has it) is rejected `refused` once that `judged` record is
 *    stored, before anything resolves it; a waiter opened after the landing is not affected (law `waiterRefused`,
 *    from the landing steps of the stored batches and each waiter's outcome; an ending that came first keeps its own
 *    reason). Mutant `refusalResolvesWaiters` (the old behavior), pin, kill row, counts over the runs with a waiter at
 *    every write and over the sweep.
 *  - the client's view keeps a refused write (`citation`, `epoch-bump`, `schema`, `order`, `compacting`) and a seed
 *    lost to `'seeded'` or `order` until the judging boot takes a snapshot of a room that is not empty, newest or not
 *    (not only while it is the newest own write at its path); the newest own write at the path is the
 *    writer's own sibling (a register keeps one per origin): the next write there cites it and carries its epoch.
 *    After an `epoch-bump` refusal the next plain write is refused again (E7's first
 *    exception); after a host refusal the next write cites a write the relay never admitted and is refused
 *    `citation`; a write in a lost seed's parking window cites the seed, not what it carried. `mintContext` and E7's
 *    live sibling read it (`keptAfterVerdict`); mutant `refusedLeavesView` breaks `mintContext`; four pins; counts of
 *    E7's exceptions before (the mutant) and after (the faithful view) in the sweeps describe. OPEN: a seed contested
 *    (a non-empty snapshot while it was pending) and then lost is out of the view at its loss (the
 *    snapshot replaced the store); while it is pending after such a snapshot the view still shows it, as before.
 *  - after a clear the conflict list is empty at once, as `unstored` is (law `conflictsCleared`, mutant
 *    `conflictsAfterClear`, pin, kill row, counts).
 *
 * SIBLING SETS, THE PRESS, SUBSUMPTION AND THE ACKNOWLEDGEMENT AFTER AN ENDING (the model side of the
 * differential):
 *  - the client's view of a path is a set of siblings, and a write cites every one; it
 *    does not cite only the top dot, and a seed is not the top of every path. The relay is unchanged in rule; a peer frame and a delta's
 *    writes carry their cites; a seed's sibling is marked as the root's in the relay's register. Law `supersedesHeld`
 *    (an end law, read at the relay from the witness's register: an admitted own write removes exactly the live
 *    siblings its writer held at the mint, by the mint oracle, and its own origin's); mutants `citesNewestOnly`
 *    (`mintContext`, `supersedesHeld`), `seedCitedAtPath` (`mintContext`), `replacedSeedInView` (`mintContext`).
 *  - the press: a welcome the boot took of another instance than the one its journal held (not
 *    the one before, none at its start) releases it; `readiness` reads it so, law `readyAfterPress` (no ready
 *    notice after a release before a new press);
 *    mutant `pressKeptAcrossGeneration`; pins, the endless-cut hazard among them (one consensus cut, ten with the
 *    mutant).
 *  - an acknowledged seed subsumes every refused write whose effect it carried, an `unstored` verdict not yet reported
 *    included; the entry leaves the list when that record is submitted, as a dismissal's does (forced by
 *    the compact form). Law `seedSubsumesUnstored`; `oneOutcome` allows that second judgement; mutant
 *    `seedSubsumesConflictsOnly`; pins with and without a reboot while the seed is pending, each with and without the
 *    flag.
 *  - after an eject (outdated) `acked()` is true exactly when nothing was outstanding at the ending and nothing was
 *    written since, and a waiter then resolves (seed 371660738 opening 26). `ackedApi` reads the
 *    answer at the ending's step; law `ackedAgrees` (a waiter that settles after an ending agrees with `acked()`);
 *    mutant `endingRejectsAll`. The model's only close is `close()` while clearing.
 *
 * THE VIEW AS THE STORE SHOWS IT, AND THE PRESS (the model side of the differential on the corrected sides):
 *  - the view at a path is what the store shows: the siblings from the frames taken, changed in record order by
 *    every own write still in the store (pending, or refused and not yet replaced by a snapshot), newest or not. Each
 *    removes the dots it cites; the newest own write at the path also removes its origin's older sibling and adds
 *    itself; one a later own write there superseded adds nothing (its sibling is gone; when the later one is
 *    acknowledged its sibling is in the frames). The mint oracle (`mintViews`, `mintContext`) reads it so; reach
 *    `mintFrom:olderRefused`, `mintCites:olderRefusedRemoved`; mutant `onlyNewestRefusedInView` (the old behavior);
 *    pin, kill row, counts. E7's live sibling (`liveSiblingAt`) is unchanged: it is the newest own write.
 *  - the press is released by a welcome of another generation than the one the journal HOLDS: the last `adopted`
 *    on storage when the boot read it (`heldAtRead`, read back from the stored shape at the read's step; none in a
 *    first boot or over a memory journal), then each welcome the boot took. A press made after a reboot and before
 *    its first welcome is kept when that welcome is of the held generation (reach `pressKeptAtReboot`). Mutant
 *    `pressComparedWithSession` (the old rule: the last install of the session, none at a boot); pins (kept, and
 *    released by a cut while the client was down), kill row, counts. The model's client has no event at a lost
 *    connection (it learns of one at its next connect), so it does not release the press there; the comparison does
 *    that from outside, at the loss. Every boot starts unpressed: a press belongs to the boot that made it (mutant
 *    `pressedAtBoot`, the old default; pin: a reboot into the held generation with no press in that boot is not
 *    ready).
 *
 * A CLEAR ENDS AT ITS ANSWER (the model side of the comparison):
 *  - a clear with a batch in flight leaves the session CLEARING until the wipe is stored; it has not ended. Law
 *    `clearEnding` (part of `clearingLaws`, at every step after the boot's first clear made before any ending): the
 *    public `ended` is null until the first of the wipe (stamped by the environment), a storage failure and `close()`,
 *    carries that one's reason from its step on and never changes; the connection held at the call is up until then
 *    unless the environment lost it, and closed at it. Law `clearingQuiet`, from the call to that step: no connection
 *    opened, no notice or status, no write submitted (lint here: the journal is closed at the call), and no arriving
 *    frame applied, read from the world's event of a frame taken into a boot's state (`applied`; it read the
 *    client's fields before). Nothing handed
 *    over from the call on is `closedAfterClear`; what a waiter is told (`'cleared'` at the call) is `ackedApi` and
 *    `firstEnding`. With nothing in flight the ending is at the call, as before.
 *  - the trace laws stop at the boot's clear (`debtTrace`, so `oneHelloOutstanding`, `helloSince`, `owedAsks`,
 *    `refusedInStore`; and `generationDropDebt`): from the call on the session sends nothing and a frame changes
 *    nothing, so an answer or a drop it takes then asks for no hello.
 *  - pins: the comparison's schedule (a peer frame while clearing), the connection lost while clearing, the batch failing while clearing,
 *    `close()` while clearing, nothing in flight (unchanged), a ready client that clears (told only after the wipe);
 *    each with its mutant. The clearing sweep (400 fixed runs shaped for the window, all laws, with and without the
 *    flag) holds the counts and the reach minimums, and each mutant's row (`C4J_KILLS`) its count.
 *  - OPENs taken: what is told at the ending at the wipe is what an ending at the call tells (a conflicts notice []
 *    and a status false at the next release); after `close()` while clearing nothing is told. `close()` is modeled
 *    only while clearing and drawn only by the clearing sweep.
 *
 * A CLOSE WHILE CLEARING (the model side of the comparison):
 *  - `close()` while clearing closes the model's journal: the wipe waiting behind the batch in flight is dropped, the
 *    batch lands, fails or is lost at a crash as it would have, nothing is submitted after it. The session ends
 *    `'closed'` at once and closes its connection (as at a clear's wipe); the next boot continues the same origin and finds
 *    the landed batch's writes pending.
 *  - `clearEnding` gains the close's clause (`clearCloseLaw`, over every boot, read from the storage's own stamps
 *    `wipedAt` and `wipedBy`): after a close while clearing no wipe is stored by that boot, and every batch of it
 *    stored after the close is held by storage until another boot wipes. Reach `clear:closedThenLanded`, and
 *    `clear:pendingAfterClose` (a FRESH journal over storage shows the write pending at a later boot). Mutant
 *    `closeKeepsWipe` (the model before it).
 *  - `clearingQuiet`'s frame clause reads the world's event log `applied` (emitted by the client where it takes a
 *    frame into its state), no longer a fingerprint of the client's fields.
 *  - pins: the close while clearing in words (the next boot is the same origin with the write pending, and sends it), the batch failing
 *    after the close, a crash between the close and the landing (lost, and stored at the crash).
 *
 * By default the origin belongs to the journal: it is recorded once before any write and every boot continues
 * it; a flag runs the alternative, a fresh origin per boot.
 */
import {
  type Act,
  type Cfg,
  Client,
  type Rec,
  ToyJournal,
  type Write,
  clientFold,
  floorsOf as floorsOfModel,
  writeKey,
} from './testing/session-journal-model';
import {
  ALL,
  DEFENSE,
  EARLIES,
  ENDING_PAIRS,
  OLD_RULE,
  PIN_NEW_WANT,
  RESENDS,
  UNDER_FLAG,
  VERDICT_SCRIPTS,
  World,
  ackedApi,
  adoptedEvidence,
  badWrite,
  boot,
  broadcastBeforeWelcome,
  bumpRefusedThenPlain,
  carriedCopyAdmitted,
  chain,
  citesOf,
  clearThenCrash,
  clearingRun,
  closeWhileClearing,
  collect,
  compactAfterAck,
  compactLaws,
  compactingThenSeed,
  concurrentSiblings,
  conflictOrder,
  connectAndInstall,
  contentOf,
  contestedAfterHostRefusal,
  contestedTail,
  contestedThenWrite,
  copyOnWire,
  crash,
  crashEverywhere,
  crashUpgrade,
  deliverOne,
  dependentCopyAdmitted,
  discardReports,
  disconnect,
  drain,
  earlyPressAfterReboot,
  emptyRoom,
  emptyThenHostRefuses,
  epochsOf,
  failingCompaction,
  flush,
  gotBy,
  groupOfRec,
  handoffs,
  helloThenOld,
  hellosOf,
  hookAtInstall,
  hop,
  hostRefusedSeedThenWrite,
  hostRefusedThenWrite,
  instAt,
  installNamingAdmitted,
  judgedKinds,
  keptAcrossUpgrade,
  kinds,
  landNow,
  lastNotice,
  lawsAfter,
  live,
  liveConflict,
  liveSiblingAt,
  lostSeedThenPlain,
  migratedEmptyRoom,
  mintOf,
  newEmptyLineage,
  oneRound,
  outdatedPlain,
  outdatedProbe,
  outsOf,
  outsideFlagged,
  own,
  ownReceived,
  pendingNow,
  probeOf,
  put,
  readyAt,
  rebootKept,
  reconnectEarlyPeer,
  recovery,
  refusedAgain,
  refusedByRelay,
  refusedCitingPeerThenTwo,
  refusedWhileWaiting,
  relayEpochLaws,
  reportsOf,
  run,
  sameWrite,
  seedInFlight,
  seedRecs,
  seedSummary,
  seedThenWrite,
  seedWithDependent,
  seededArrives,
  seededConflictThenEmpty,
  seededThenEmptyAgain,
  seededThenWrite,
  settledText,
  shapes,
  sortedCites,
  stepLaws,
  storageFailure,
  stored,
  storedEpoch,
  storedKinds,
  twoWrites,
  verdictOf,
  verdictsOf,
  verdictsOutOfWriteOrder,
  watched,
  watchedSettled,
} from './session-journal.model.support';

vi.setConfig({ testTimeout: 120_000 });

describe('MODEL journaled client: smoke', () => {
  it('a write made while live is sent after its record lands and ends acked', () => {
    const w = new World();
    boot(w);
    put(w);
    w.exec({ t: 'release' });
    expect(w.relay.received).toEqual([]);
    expect(w.settle()).toBe(true);
    const r = w.relay.received.filter((x) => own(x.env.o));
    expect(r.map((x) => [writeKey(x.env), x.out])).toEqual([
      ['c1@1', 'admitted'],
    ]);
    expect(live(w).some((x) => x.k === 'acked' && x.key === 'c1@1')).toBe(true);
  });
});

describe('MODEL journaled client: a short daily sample of random schedules', () => {
  // the full sweep is in session-journal.model.nightly.spec.ts
  it('the faithful configuration breaks no law over the first 10 seeds of the sweep', () => {
    const s = collect(
      Array.from({ length: 10 }, (_, i) =>
        run({}, (i + 1) * 7919, [...ALL, shapes]),
      ),
    );
    expect(s.examples).toEqual([]);
  }, 300000);
});

describe('MODEL journaled client: pinned schedules', () => {
  it('a refusal of a bumped write that was never stored is never reported; after a peer bump, a replay cut and a reboot the write is admitted once', () => {
    const w = new World();
    boot(w);
    put(w, 'p', true);
    flush(w);
    w.exec({ t: 'compacting', on: true });
    hop(w);
    expect(gotBy(w, 'c1@1').map((r) => r.out)).toEqual(['compacting']);
    expect(storedKinds(w, 'c1@1')).toEqual([]);
    w.exec({ t: 'compacting', on: false });
    w.exec({ t: 'peer', path: 'p', bump: true });
    w.exec({ t: 'cut', policy: 'replay' });
    crash(w);
    expect(w.settle()).toBe(true);
    expect(reportsOf(w, 'c1@1')).toEqual([]);
    expect(gotBy(w, 'c1@1').map((r) => r.out)).toEqual([
      'compacting',
      'admitted',
    ]);
    expect(lawsAfter(w)).toEqual([]);
  });

  it('an uncovered judgement lost in a crash is never announced; the reboot judges again and lists it once stored', () => {
    const w = new World();
    boot(w);
    put(w, 'p');
    put(w, 'p');
    flush(w);
    w.exec({ t: 'compacting', on: true });
    w.exec({ t: 'relay' });
    w.exec({ t: 'deliver' });
    disconnect(w);
    w.exec({ t: 'compacting', on: false });
    flush(w);
    flush(w);
    w.exec({ t: 'cut', policy: 'replay' });
    w.exec({ t: 'connect' });
    hop(w);
    expect(w.client.mem.judged.get('c1@2')).toBe('uncovered');
    w.exec({ t: 'release' });
    expect(w.app.notices).toEqual([]);
    crash(w);
    expect(w.settle()).toBe(true);
    expect(
      w.app.notices.filter((n) => n.list.includes('c1@2')).map((n) => n.boot),
    ).toEqual([2]);
    expect(reportsOf(w, 'c1@2')).toEqual([]);
    expect(new Set(reportsOf(w, 'c1@1'))).toEqual(new Set(['compacting']));
    expect(gotBy(w, 'c1@2')).toEqual([]);
    expect(lawsAfter(w)).toEqual([]);
  });

  it('an uncovered judgement and the refusal of its predecessor both lost in a crash: nothing is reported or announced before they land, and after the reboot the predecessor arrives in a later generation and both writes are admitted', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w, 'p');
        put(w, 'p');
        flush(w);
        flush(w);
        w.exec({ t: 'compacting', on: true });
        w.exec({ t: 'relay' });
        w.exec({ t: 'deliver' });
        disconnect(w);
        w.exec({ t: 'compacting', on: false });
        w.exec({ t: 'cut', policy: 'replay' });
        w.exec({ t: 'connect' });
        hop(w);
        expect(w.client.journal?.allDurable()).toBe(false);
        w.exec({ t: 'release' });
        crash(w);
        w.settle();
      });
    const { w, laws } = run({});
    expect(w.app.notices.filter((n) => n.list.length)).toEqual([]);
    expect(w.app.listed).toEqual([]);
    expect(gotBy(w, 'c1@1').map((r) => [r.gen.index, r.out])).toEqual([
      [0, 'compacting'],
      [1, 'admitted'],
    ]);
    expect(gotBy(w, 'c1@2').map((r) => [r.gen.index, r.out])).toEqual([
      [1, 'admitted'],
    ]);
    expect(
      w.storage.history.flatMap((b) => b.recs.filter((r) => r.k === 'judged')),
    ).toEqual([]);
    expect(laws).toEqual([]);
    const early = run({ mutant: 'listedBeforeDurable' });
    expect(early.w.app.listed.map((d) => [d.boot, d.key, d.verdict])).toEqual([
      [1, 'c1@1', 'compacting'],
    ]);
    expect(early.laws).toEqual(
      expect.arrayContaining(['outputCommit', 'unstoredExact']),
    );
    const listed = run({ mutant: 'conflictListedBeforeDurable' });
    expect(listed.w.app.notices.map((n) => [n.boot, n.list])).toContainEqual([
      1,
      ['c1@2'],
    ]);
    expect(listed.laws).toContain('outputCommit');
  });

  it('an acknowledged bump in a lineage at index 0, then a new lineage at index 0: the adoption clears the floors and the next write carries the new lineage register epoch', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        const install = () => {
          w.exec({ t: 'lineage' });
          w.exec({ t: 'connect' });
          hop(w);
          flush(w);
        };
        install();
        put(w, 'p', true);
        flush(w);
        hop(w);
        flush(w);
        // a peer write replaces the own sibling, so the new lineage's snapshot shows nothing of the client's
        w.exec({ t: 'peer', path: 'p', bump: false });
        hop(w);
        flush(w);
        install();
        put(w, 'p');
        put(w, 'q');
        w.settle();
      });
    const { w, laws } = run({});
    const adopted = live(w).flatMap((r) => (r.k === 'adopted' ? [r.gen] : []));
    expect(
      live(w).flatMap((r) => (r.k === 'adopted' ? [r.evidence] : [])),
    ).toEqual([[], [], []]);
    expect(adopted.map((g) => g.index)).toEqual([0, 0, 0]);
    expect(new Set(adopted.map((g) => g.lineage)).size).toBe(3);
    expect(
      ['c1@1', 'c1@2', 'c1@3'].map((k) =>
        gotBy(w, k).map((r) => [r.env.epoch, r.out]),
      ),
    ).toEqual([[[1, 'admitted']], [[1, 'admitted']], [[0, 'admitted']]]);
    expect(laws).toEqual([]);
    expect(run({ mutant: 'floorsClearOnIndex' }).laws).toContain(
      'durableIsFold',
    );
    // the relay's answers are the same under either mutant: the register's epoch masks the floor in this boot
    expect(run({ mutant: 'floorsSurviveNewGeneration' }).laws).toContain(
      'durableIsFold',
    );
  });

  it('a chain of two own writes replayed into a newer generation continues together and both are admitted', () => {
    const chain = (cfg: Cfg) => {
      const w = new World(cfg);
      boot(w);
      disconnect(w);
      put(w, 'p');
      put(w, 'p');
      flush(w);
      w.exec({ t: 'cut', policy: 'replay' });
      w.settle();
      return w;
    };
    const w = chain({});
    expect(gotBy(w, 'c1@2').map((r) => r.out)).toEqual(['admitted']);
    expect(lawsAfter(w)).toEqual([]);
    const strict = chain({ mutant: 'precheckIgnoresPendingAhead' });
    expect(gotBy(strict, 'c1@2')).toEqual([]);
    expect(lawsAfter(strict)).toContain('verdictTruth');
  });

  it('a chain of three own writes whose first is refused, replayed into a newer generation: the second and the third are judged uncovered and never sent', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        for (const a of chain(3)) w.exec(a);
        w.exec({ t: 'compacting', on: true });
        w.exec({ t: 'relay' });
        w.exec({ t: 'deliver' });
        disconnect(w);
        w.exec({ t: 'compacting', on: false });
        flush(w);
        w.exec({ t: 'cut', policy: 'replay' });
        w.exec({ t: 'connect' });
        w.settle();
      });
    const { w, laws } = run({});
    expect(['c1@2', 'c1@3'].map((k) => gotBy(w, k).map((r) => r.out))).toEqual([
      [],
      [],
    ]);
    expect(
      live(w).flatMap((r) =>
        r.k === 'judged' && r.key !== 'c1@1' ? [[r.key, r.verdict]] : [],
      ),
    ).toEqual([
      ['c1@2', 'uncovered'],
      ['c1@3', 'uncovered'],
    ]);
    expect(laws).toEqual([]);
    const loose = run({ mutant: 'precheckCountsJudgedAhead' });
    expect(gotBy(loose.w, 'c1@3').map((r) => r.out)).toEqual(['citation']);
    expect(loose.laws).toContain('precheckCovered');
  });

  it('a write offline across a discard cut and then a replay cut is discarded and reported, never sent', () => {
    const w = new World();
    boot(w);
    disconnect(w);
    put(w);
    flush(w);
    w.exec({ t: 'cut', policy: 'discard' });
    w.exec({ t: 'cut', policy: 'replay' });
    expect(w.settle()).toBe(true);
    expect(reportsOf(w, 'c1@1')).toEqual(['discarded']);
    expect(gotBy(w, 'c1@1')).toEqual([]);
    expect(storedKinds(w, 'c1@1')).toEqual(['judged', 'reported']);
    expect(lawsAfter(w)).toEqual([]);
  });

  it('a write offline across many replay cuts continues and is admitted once', () => {
    const w = new World();
    boot(w);
    disconnect(w);
    put(w);
    flush(w);
    for (let i = 0; i < 7; i++) w.exec({ t: 'cut', policy: 'replay' });
    expect(w.settle()).toBe(true);
    expect(gotBy(w, 'c1@1').map((r) => [r.gen.index, r.out])).toEqual([
      [7, 'admitted'],
    ]);
    expect(lawsAfter(w)).toEqual([]);
  });

  it('a lost install followed by a discard cut: the reboot judges from the stored generation and discards the write', () => {
    const w = new World();
    boot(w);
    disconnect(w);
    put(w);
    flush(w);
    w.exec({ t: 'cut', policy: 'replay' });
    w.exec({ t: 'connect' });
    hop(w);
    crash(w);
    w.exec({ t: 'cut', policy: 'discard' });
    expect(w.settle()).toBe(true);
    expect(reportsOf(w, 'c1@1')).toEqual(['discarded']);
    expect(gotBy(w, 'c1@1')).toEqual([]);
    expect(lawsAfter(w)).toEqual([]);
  });

  it('a lost install followed by a replay cut: the write continues and is admitted once', () => {
    const w = new World();
    boot(w);
    disconnect(w);
    put(w);
    flush(w);
    w.exec({ t: 'cut', policy: 'replay' });
    w.exec({ t: 'connect' });
    hop(w);
    crash(w);
    w.exec({ t: 'cut', policy: 'replay' });
    expect(w.settle()).toBe(true);
    expect(gotBy(w, 'c1@1').map((r) => r.out)).toEqual(['admitted']);
    expect(lawsAfter(w)).toEqual([]);
  });

  it("a refusal for compacting taken and lost in a crash: the reboot's snapshot holds the later admitted version, so the replay bar judges the write uncovered; it is never sent again and never reported", () => {
    const w = new World();
    boot(w);
    put(w, 'p');
    put(w, 'q');
    flush(w);
    flush(w);
    w.exec({ t: 'compacting', on: true });
    w.exec({ t: 'relay' });
    w.exec({ t: 'compacting', on: false });
    w.exec({ t: 'relay' });
    w.exec({ t: 'deliver' });
    crash(w);
    expect(w.settle()).toBe(true);
    expect(kinds(w)).toEqual(['snapshot', 'snapshot']);
    expect(gotBy(w, 'c1@1').map((r) => r.out)).toEqual(['compacting']);
    expect(gotBy(w, 'c1@2').map((r) => r.out)).toEqual(['admitted']);
    expect(verdictsOf(w, 'c1@1')).toEqual(['uncovered']);
    expect(reportsOf(w, 'c1@1')).toEqual([]);
    // a conflict, answered by the settle
    expect(storedKinds(w, 'c1@1')).toEqual(['judged', 'answered']);
    expect(lawsAfter(w)).toEqual([]);
  });

  it("a refusal for compacting lost with the connection, no crash: the reconnect's welcome is a delta, which the replay bar does not read; the resend hears 'order' behind the later admitted version, which is judged and reported once", () => {
    const w = new World();
    boot(w);
    put(w, 'p');
    put(w, 'q');
    flush(w);
    flush(w);
    w.exec({ t: 'compacting', on: true });
    w.exec({ t: 'relay' });
    w.exec({ t: 'compacting', on: false });
    w.exec({ t: 'relay' });
    disconnect(w);
    expect(w.settle()).toBe(true);
    expect(kinds(w).slice(0, 2)).toEqual(['snapshot', 'delta']);
    expect(gotBy(w, 'c1@1').map((r) => r.out)).toEqual(['compacting', 'order']);
    expect(gotBy(w, 'c1@2').map((r) => r.out)).toEqual(['admitted']);
    expect(reportsOf(w, 'c1@1')).toEqual(['order']);
    expect(storedKinds(w, 'c1@1')).toEqual(['judged', 'reported']);
    expect(lawsAfter(w)).toEqual([]);
  });
});

describe('MODEL journaled client: the settled version, the bound from the cut and the replay bar', () => {
  // an own write refused by the host while a later one is admitted, the answers lost with the connection
  const refusedThenAdmitted = (w: World) => {
    boot(w);
    put(w, 'p');
    put(w, 'q');
    flush(w);
    flush(w);
    w.exec({ t: 'compacting', on: true });
    w.exec({ t: 'relay' });
    w.exec({ t: 'compacting', on: false });
    w.exec({ t: 'relay' });
    disconnect(w);
  };

  it('a refused version in a hole is settled past: a write citing it is admitted, where the end of the first run would refuse it', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w, 'p');
        flush(w);
        hop(w);
        flush(w);
        w.exec({ t: 'compacting', on: true });
        put(w, 'p');
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'compacting', on: false });
        put(w, 'q');
        flush(w);
        w.exec({ t: 'relay' });
        // the refusal is taken and its effect stays in the store until the snapshot it owes installs: a write minted
        // now cites the refused write, its own sibling there
        w.exec({ t: 'deliver' });
        flush(w);
        put(w, 'p');
        w.settle();
      });
    const { w, laws } = run({});
    expect(gotBy(w, 'c1@2').map((r) => r.out)).toEqual(['compacting']);
    expect(w.client.mem.writes.get('c1@4')?.cites).toEqual(['c1@2']);
    expect(gotBy(w, 'c1@4').map((r) => r.out)).toEqual(['admitted']);
    expect(laws).toEqual([]);
    const old = run({ mutant: 'relaySettledFirstRun' });
    expect(gotBy(old.w, 'c1@4').map((r) => r.out)).toEqual(['citation']);
    expect(old.laws).toContain('welcomeTruth');
  });

  it('the replay bar on the version: a write the relay refused below a later admitted version, its answer lost, is judged uncovered at the next snapshot of the same generation, never replayed', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        refusedThenAdmitted(w);
        crash(w);
        w.settle();
      });
    const { w, laws } = run({});
    expect(w.relay.gen.index).toBe(0);
    expect(verdictsOf(w, 'c1@1')).toEqual(['uncovered']);
    expect(gotBy(w, 'c1@1').map((r) => r.out)).toEqual(['compacting']);
    expect(laws).toEqual([]);
    const off = run({ mutant: 'replayBarOff' });
    expect(verdictsOf(off.w, 'c1@1')).toEqual(['order']);
    expect(gotBy(off.w, 'c1@1').map((r) => r.out)).toEqual([
      'compacting',
      'order',
    ]);
    expect(off.laws).toEqual(
      expect.arrayContaining(['barJudged', 'replayBarred']),
    );
  });

  it('the replay bar on the stamp: after a cut, a write refused before it and below its origin bound is judged uncovered; a bar on the version alone replays it and the stamp gate refuses it, and without the gate the relay admits it', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        refusedThenAdmitted(w);
        w.exec({ t: 'cut', policy: 'replay' });
        crash(w);
        w.settle();
      });
    const { w, laws } = run({});
    expect(w.relay.gen.index).toBe(1);
    expect(verdictsOf(w, 'c1@1')).toEqual(['uncovered']);
    expect(laws).toEqual([]);
    const version = run({ mutant: 'replayBarVersionOnly' });
    expect(verdictsOf(version.w, 'c1@1')).toEqual(['order']);
    expect(gotBy(version.w, 'c1@1').map((r) => [r.gen.index, r.out])).toEqual([
      [0, 'compacting'],
      [1, 'order'],
    ]);
    expect(version.laws).toEqual(
      expect.arrayContaining(['barJudged', 'replayBarred']),
    );
    const open = watched({ mutant: 'replayBarVersionOnly' }, (w) => {
      w.relay.noStampGate = true;
      refusedThenAdmitted(w);
      w.exec({ t: 'cut', policy: 'replay' });
      crash(w);
      w.settle();
    });
    expect(gotBy(open.w, 'c1@1').map((r) => [r.gen.index, r.out])).toEqual([
      [0, 'compacting'],
      [1, 'admitted'],
    ]);
    expect(open.laws).toContain('stampGate');
  });

  it('the bound from the cut in the welcome: a write offline across a cut, citing a value the cut kept, is covered by the extent and admitted; a welcome without the bound sends that cite to the settled exemption, which has nothing of the peer yet, and judges it uncovered', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        disconnect(w);
        put(w, 'p');
        flush(w);
        w.exec({ t: 'cut', policy: 'replay' });
        w.exec({ t: 'connect' });
        w.settle();
      });
    const { w, laws } = run({});
    expect(w.client.mem.writes.get('c1@1')?.cites).toEqual(['z@1']);
    expect(gotBy(w, 'c1@1').map((r) => [r.gen.index, r.out])).toEqual([
      [1, 'admitted'],
    ]);
    expect(laws).toEqual([]);
    const bare = run({ mutant: 'welcomeOmitsPre' });
    expect(verdictsOf(bare.w, 'c1@1')).toEqual(['uncovered']);
    expect(gotBy(bare.w, 'c1@1')).toEqual([]);
    expect(bare.laws).toContain('verdictTruth');
  });
});

describe('MODEL journaled client: compaction, clear and unreadable storage', () => {
  it('a write acknowledged and compacted away still holds the version high-water and the floor: the next write is version 2 and carries the bump', () => {
    const w = compactAfterAck({});
    expect(
      w.storage.batches.some((b) =>
        b.recs.some((r) => r.k === 'write' && writeKey(r.w) === 'c1@1'),
      ),
    ).toBe(false);
    expect(gotBy(w, 'c1@2').map((r) => [r.env.epoch, r.out])).toEqual([
      [1, 'admitted'],
    ]);
    expect(lawsAfter(w)).toEqual([]);
    expect(compactLaws({}, false)).toEqual([]);
    expect(compactLaws({ mutant: 'compactDropsHighWater' }, false)).toEqual(
      expect.arrayContaining(['loadIsFold', 'versionsOnce']),
    );
    // the settled floor holds the bump once its write is gone
    expect(compactLaws({ mutant: 'compactDropsSettled' }, true)).toEqual(
      expect.arrayContaining(['loadIsFold', 'floorsAtMint', 'E1']),
    );
  });

  it('a compaction after a replay cut keeps the own evidence: the write minted after the reboot carries the epoch of the own sibling the room kept', () => {
    const across = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w, 'p', true);
        flush(w);
        hop(w);
        flush(w);
        w.exec({ t: 'cut', policy: 'replay' });
        hop(w);
        flush(w);
        w.exec({ t: 'compact', fails: false, prune: true });
        crash(w);
        w.exec({ t: 'load' });
        w.exec({ t: 'read' });
        put(w);
        w.settle();
      });
    const base = across({});
    const adopted = live(base.w).filter((r) => r.k === 'adopted');
    expect(
      adopted.slice(0, 2).map((r) => r.k === 'adopted' && r.evidence),
    ).toEqual([[], [['p', 1]]]);
    expect(base.w.storage.snap?.state.evidence.get('p')).toBe(1);
    expect(base.w.storage.snap?.state.settledFloor.size).toBe(0);
    expect(gotBy(base.w, 'c1@2').map((r) => [r.env.epoch, r.out])).toEqual([
      [1, 'admitted'],
    ]);
    expect(base.laws).toEqual([]);
    expect(across({ mutant: 'compactDropsEvidence' }).laws).toEqual(
      expect.arrayContaining(['loadIsFold', 'floorsAtMint', 'E1']),
    );
  });

  it('a compaction keeps no acknowledged write for its floor: the settled floor holds its epoch, checked at the compaction step itself', () => {
    const atCompaction = (cfg: Cfg) => {
      const w = new World(cfg);
      const p = probeOf(w);
      boot(w);
      put(w, 'p', true);
      flush(w);
      hop(w);
      flush(w);
      w.exec({ t: 'compact', fails: false, prune: true });
      recovery(p);
      return { w, laws: [...p.broken.keys()] };
    };
    const base = atCompaction({});
    expect(base.w.storage.snap?.state.writes.has('c1@1')).toBe(false);
    expect([...(base.w.storage.snap?.state.settledFloor ?? [])]).toEqual([
      ['p', 1],
    ]);
    expect(base.laws).toEqual([]);
    expect(atCompaction({ mutant: 'compactDropsSettled' }).laws).toContain(
      'loadIsFold',
    );
  });
});

describe('MODEL journaled client: pinned schedules, continued', () => {
  it('an install stores its adoption and the acknowledgement its receipts give in one batch, so after a crash the admitted write is not sent again', () => {
    for (const cut of [true, false]) {
      const w = installNamingAdmitted({}, cut);
      expect(gotBy(w, 'c1@1').map((r) => r.out)).toEqual(['admitted']);
      expect(lawsAfter(w)).toEqual([]);
      const split = installNamingAdmitted({ mutant: 'installSplit' }, cut);
      expect(gotBy(split, 'c1@1').map((r) => r.out)).toEqual(['admitted']);
      expect(lawsAfter(split)).toContain('installWhole');
    }
  });

  it('receipts are read at an install of the same generation: the write they name is acknowledged and never sent again', () => {
    const w = installNamingAdmitted({}, false);
    expect(lawsAfter(w)).toEqual([]);
    // read only for a newer generation, the write is still pending after the delta of a reconnect and is sent again
    const resent = watched({ mutant: 'receiptsOnlyNewer' }, (x) => {
      boot(x);
      put(x);
      flush(x);
      x.exec({ t: 'relay' });
      x.exec({ t: 'persist', n: 9 });
      disconnect(x);
      x.exec({ t: 'connect' });
      hop(x);
      flush(x);
      x.settle();
    });
    expect(kinds(resent.w)).toEqual(['snapshot', 'delta']);
    expect(gotBy(resent.w, 'c1@1').map((r) => r.out)).toEqual([
      'admitted',
      'duplicate',
    ]);
    expect(resent.laws).toEqual(
      expect.arrayContaining(['installWhole', 'receiptsHonored']),
    );
    // with a crash before the install's release the next welcome is a snapshot: its evidence holds the version, the
    // receipts are not read, and the replay bar judges an admitted write uncovered
    const late = installNamingAdmitted({ mutant: 'receiptsOnlyNewer' }, false);
    expect(gotBy(late, 'c1@1').map((r) => r.out)).toEqual(['admitted']);
    expect(verdictsOf(late, 'c1@1')).toEqual(['uncovered']);
    expect(lawsAfter(late)).toEqual(
      expect.arrayContaining(['installWhole', 'verdictTruth']),
    );
  });

  it('a write made from a status hook at an install leaves after the restored tail, in mint order', () => {
    const order = (w: World) => ownReceived(w).map((r) => writeKey(r.env));
    const w = hookAtInstall({});
    expect(order(w)).toEqual(['c1@1', 'c1@2', 'c1@3']);
    expect(w.app.hookWrites.length).toBe(1);
    expect(lawsAfter(w)).toEqual([]);
    const direct = hookAtInstall({ mutant: 'hookWriteDirect' });
    expect(order(direct)[0]).toBe('c1@3');
    expect(lawsAfter(direct)).toEqual(
      expect.arrayContaining(['connectionOrder', 'mintOrder']),
    );
  });

  it('a version minted and lost in a crash is minted again with other content; the relay only ever sees the second', () => {
    const w = new World();
    boot(w);
    put(w);
    crash(w);
    expect(w.settle()).toBe(true);
    put(w);
    expect(w.settle()).toBe(true);
    expect(gotBy(w, 'c1@1').map((r) => [r.env.content, r.out])).toEqual([
      ['c1@1#2', 'admitted'],
    ]);
    expect(lawsAfter(w)).toEqual([]);
  });

  it('a reboot while the crashed boot still holds a buffered frame: the new hello displaces the old connection and the write is admitted once', () => {
    const w = new World();
    boot(w);
    put(w);
    flush(w);
    crash(w, true);
    expect(w.relay.conns.length).toBe(1);
    w.exec({ t: 'load' });
    w.exec({ t: 'read' });
    w.exec({ t: 'connect' });
    w.exec({ t: 'relay', pick: 0.99 });
    expect(w.relay.conns.length).toBe(1);
    expect(w.settle()).toBe(true);
    expect(gotBy(w, 'c1@1').map((r) => [r.conn, r.out])).toEqual([
      [2, 'admitted'],
    ]);
    expect(lawsAfter(w)).toEqual([]);
  });

  it("without displacement the crashed boot's frame is admitted on the old connection and the resend hears duplicate, which acknowledges it", () => {
    const run = (cfg: Cfg) => {
      const w = new World({ relayKeepsDisplaced: true, ...cfg });
      boot(w);
      put(w);
      flush(w);
      crash(w, true);
      w.exec({ t: 'load' });
      w.exec({ t: 'read' });
      w.exec({ t: 'connect' });
      w.exec({ t: 'relay', pick: 0.99 });
      w.exec({ t: 'persist', n: 9 });
      w.exec({ t: 'out' });
      w.exec({ t: 'relay', pick: 0 });
      w.settle();
      return w;
    };
    const w = run({});
    expect(w.relay.conns.length).toBe(2);
    expect(gotBy(w, 'c1@1').map((r) => [r.conn, r.out])).toEqual([
      [1, 'admitted'],
      [2, 'duplicate'],
    ]);
    expect(storedKinds(w, 'c1@1')).toEqual(['acked']);
    expect(lawsAfter(w)).toEqual([]);
    expect(lawsAfter(run({ mutant: 'duplicateIgnored' }))).toContain(
      'nothingLost',
    );
  });

  it('a reconnect sends the pending tail again from the front', () => {
    const run = (cfg: Cfg) => {
      const w = new World(cfg);
      boot(w);
      put(w);
      flush(w);
      disconnect(w);
      w.settle();
      return w;
    };
    const w = run({});
    expect(gotBy(w, 'c1@1').map((r) => r.out)).toEqual(['admitted']);
    expect(lawsAfter(w)).toEqual([]);
    const stuck = run({ mutant: 'noResendOnReconnect' });
    expect(gotBy(stuck, 'c1@1')).toEqual([]);
    expect(lawsAfter(stuck)).toContain('nothingLost');
  });

  it('a relay crash that loses an admission before it was durable: the echo never left, the write is sent again and admitted once', () => {
    const w = new World();
    boot(w);
    put(w);
    flush(w);
    w.exec({ t: 'relay' });
    w.exec({ t: 'relayCrash' });
    expect(w.settle()).toBe(true);
    expect(gotBy(w, 'c1@1').map((r) => [r.out, r.lost])).toEqual([
      ['admitted', true],
      ['admitted', false],
    ]);
    expect(lawsAfter(w)).toEqual([]);
  });

  it('a pending write citing a refused one, reinstalled into the same generation, is not pre-checked and is refused by the relay instead', () => {
    const run = (cfg: Cfg) => {
      const w = new World(cfg);
      boot(w);
      for (const a of twoWrites('p', 'p')) w.exec(a);
      for (const a of [
        { t: 'compacting', on: true },
        { t: 'relay' },
        { t: 'deliver' },
        { t: 'drop' },
        { t: 'compacting', on: false },
        { t: 'land' },
        { t: 'release' },
        { t: 'land' },
        { t: 'connect' },
      ] as Act[])
        w.exec(a);
      w.settle();
      return w;
    };
    const w = run({});
    expect(gotBy(w, 'c1@2').map((r) => r.out)).toEqual(['citation']);
    expect(lawsAfter(w)).toEqual([]);
    expect(lawsAfter(run({ mutant: 'precheckSameGeneration' }))).toContain(
      'verdictTruth',
    );
  });
});

describe('MODEL journaled client: reports, clear, unreadable storage and two tabs', () => {
  it('a judged write not dismissed before a crash keeps its entry through a compaction: every boot lists it until the fair run dismisses it', () => {
    const run = (cfg: Cfg) =>
      watched({ ...DEFENSE, ...cfg }, (w) => {
        boot(w);
        badWrite(w);
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        w.exec({ t: 'land' });
        crash(w);
        w.exec({ t: 'load' });
        w.exec({ t: 'read' });
        w.exec({ t: 'compact', fails: false, prune: true });
        crash(w);
        w.settle();
      });
    const { w, laws } = run({});
    expect(w.storage.snap).not.toBe(null);
    expect(w.app.listed.map((d) => [d.boot, d.key, d.verdict])).toEqual([
      [1, 'c1@1', 'schema'],
      [2, 'c1@1', 'schema'],
      [3, 'c1@1', 'schema'],
    ]);
    expect(storedKinds(w, 'c1@1')).toEqual(['judged', 'reported']);
    expect(laws).toEqual([]);
    const lost = run({ mutant: 'compactDropsObligation' });
    expect(lost.w.app.listed.map((d) => d.boot)).toEqual([1, 2]);
    expect(lost.laws).toEqual(
      expect.arrayContaining(['loadIsFold', 'unstoredExact']),
    );
  });

  // listed, a crash, listed again, dismissed, a crash before the dismissal is durable, listed again,
  // dismissed durably, never again
  const dismissScript = (w: World) => {
    const reboot = (lands = false) => {
      w.exec({ t: 'crash', inflightLands: lands });
      w.exec({ t: 'load' });
      w.exec({ t: 'read' });
    };
    boot(w);
    badWrite(w);
    flush(w);
    w.exec({ t: 'relay' });
    w.exec({ t: 'out' });
    w.exec({ t: 'deliver' });
    expect(w.app.showing(1)).toEqual([]);
    w.exec({ t: 'land' });
    expect(w.app.showing(1)).toEqual([{ key: 'c1@1', verdict: 'schema' }]);
    reboot();
    w.exec({ t: 'dismiss', pick: 0 });
    expect(w.app.showing(2)).toEqual([]);
    reboot();
    w.exec({ t: 'dismiss', pick: 0 });
    flush(w);
    reboot();
    w.settle();
  };
  it('a refused write is listed once its judgement lands, listed again after a crash, dismissed, listed again after a crash that lost the dismissal, dismissed durably and never listed again', () => {
    const { w, laws } = watched(DEFENSE, dismissScript);
    expect(w.app.listed.map((d) => [d.boot, d.key, d.verdict])).toEqual([
      [1, 'c1@1', 'schema'],
      [2, 'c1@1', 'schema'],
      [3, 'c1@1', 'schema'],
    ]);
    expect(w.app.dismissals.map((d) => [d.boot, d.submitted])).toEqual([
      [2, true],
      [3, true],
    ]);
    expect(storedKinds(w, 'c1@1')).toEqual(['judged', 'reported']);
    expect(laws).toEqual([]);
    // a dismissal that records nothing: hidden in its boot, listed again after every reboot
    const none = watched({ ...DEFENSE, mutant: 'dismissNotRecorded' }, (x) => {
      try {
        dismissScript(x);
      } catch {
        x.settle();
      }
    });
    expect(none.w.app.listed.map((d) => d.boot)).toEqual([1, 2, 3, 4]);
    expect(none.laws).toEqual(
      expect.arrayContaining(['dismissRecorded', 'unstoredExact']),
    );
    // listed again after the dismissal is durable
    const relist = watched(
      { ...DEFENSE, mutant: 'relistAfterDismissal' },
      (x) => {
        try {
          dismissScript(x);
        } catch {
          x.settle();
        }
      },
    );
    expect(relist.w.app.listed.map((d) => d.boot)).toEqual([1, 2, 3, 4]);
    expect(relist.laws).toContain('unstoredExact');
    // a dismissed entry that stays listed until its record lands
    const kept = watched({ ...DEFENSE, mutant: 'dismissKeepsListed' }, (x) => {
      try {
        dismissScript(x);
      } catch {
        x.settle();
      }
    });
    expect(kept.laws).toContain('unstoredExact');
    // listed only by the boot that judged it: the entry disappears at the reboot
    const unfolded = watched(
      { ...DEFENSE, mutant: 'unstoredNotFolded' },
      (x) => {
        try {
          dismissScript(x);
        } catch {
          x.settle();
        }
      },
    );
    expect(unfolded.w.app.listed.map((d) => d.boot)).toEqual([1]);
    expect(unfolded.laws).toContain('unstoredExact');
  });

  it('a clear with an append in flight lets it land, then wipes the journal; the waiter rejects, nothing more is sent, and the next boot mints a new origin', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w);
        w.exec({ t: 'wait' });
        w.exec({ t: 'clear' });
        flush(w);
        hop(w);
        w.settle();
      });
    const { w, laws } = run({});
    expect(w.waiters.map((x) => x.settled)).toEqual([
      { status: 'rejected', reason: 'cleared' },
    ]);
    expect(w.storage.clears.length).toBe(1);
    expect(gotBy(w, 'c1@1')).toEqual([]);
    expect(live(w).filter((r) => r.k === 'born')).toEqual([
      { k: 'born', origin: 'c2' },
    ]);
    expect(laws).toEqual([]);
    const leaky = run({ mutant: 'clearKeepsSending' });
    expect(gotBy(leaky.w, 'c1@1').length).toBe(1);
    expect(leaky.laws).toContain('closedAfterClear');
  });

  it('a journal found unreadable is left untouched: that boot runs on a fresh origin in memory, and a later boot continues the stored origin', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w);
        w.settle();
        crash(w);
        w.exec({ t: 'load' });
        w.exec({ t: 'read', unreadable: true });
        flush(w);
        put(w);
        w.settle();
        crash(w);
        w.settle();
        put(w);
        w.settle();
      });
    const { w, laws } = run({});
    expect(w.storage.history.some((b) => b.boot === 2)).toBe(false);
    expect(ownReceived(w).map((r) => [writeKey(r.env), r.out])).toEqual([
      ['c1@1', 'admitted'],
      ['m2@1', 'admitted'],
      ['c1@2', 'admitted'],
    ]);
    expect(laws).toEqual([]);
    expect(run({ mutant: 'unreadableOverwritten' }).laws).toContain(
      'unreadableUntouched',
    );
  });

  it('two tabs on one journal without a lock mint the same version: the second tab hears duplicate, stores a false acknowledgement and its write is lost', () => {
    const w = new World();
    boot(w);
    const a = w.client;
    const b = new Client(w, 9);
    w.client = b;
    w.exec({ t: 'load' });
    w.exec({ t: 'read' });
    w.client = a;
    put(w, 'p');
    w.settle();
    w.client = b;
    w.exec({ t: 'connect' });
    hop(w);
    flush(w);
    put(w, 'q');
    flush(w);
    hop(w);
    flush(w);
    const got = gotBy(w, 'c1@1').map((r) => [r.env.content, r.out]);
    expect(got).toEqual([
      ['c1@1#1', 'admitted'],
      ['c1@1#9', 'duplicate'],
    ]);
    expect(
      live(w).filter((r) => r.k === 'acked' && r.key === 'c1@1').length,
    ).toBe(2);
    expect(lawsAfter(w)).toEqual(
      expect.arrayContaining(['oneContent', 'versionsOnce']),
    );
  });
});

describe('MODEL journaled client: held edits, reboots, storage failure and readiness', () => {
  it('an edit held during a boot carries the folded floors, so it carries an acknowledged bump and is admitted', () => {
    const run = (cfg: Cfg) => {
      const w = new World(cfg);
      boot(w);
      put(w, 'p', true);
      flush(w);
      hop(w);
      flush(w);
      crash(w);
      put(w, 'p', false);
      w.settle();
      return w;
    };
    const w = run({});
    expect(gotBy(w, 'c1@2').map((r) => [r.env.epoch, r.out])).toEqual([
      [1, 'admitted'],
    ]);
    expect(lawsAfter(w)).toEqual([]);
    // without the floors the held edit goes out at epoch 0 and the relay admits it (nothing is refused for a low
    // epoch), replacing the own sibling of epoch 1: the exposed epoch falls, which only a law read at the relay sees
    const dead = run({ mutant: 'heldEditsDeadFloors' });
    expect(gotBy(dead, 'c1@2').map((r) => [r.env.epoch, r.out])).toEqual([
      [0, 'admitted'],
    ]);
    expect(dead.relay.siblings('p')).toEqual({ c1: 'c1@2' });
    expect(lawsAfter(dead)).toEqual(
      expect.arrayContaining(['floorsAtMint', 'E1']),
    );
  });

  it('an edit held during a boot at the path of a restored own write cites nothing and replaces that write at the relay: one sibling per origin', () => {
    const run = (cfg: Cfg) => {
      const w = new World(cfg);
      boot(w);
      put(w, 'p');
      flush(w);
      crash(w);
      put(w, 'p');
      w.settle();
      return w;
    };
    const w = run({});
    expect(gotBy(w, 'c1@1').map((r) => [r.env.cites, r.out])).toEqual([
      [['z@1'], 'admitted'],
    ]);
    expect(
      gotBy(w, 'c1@2').map((r) => [r.env.cites, r.env.inst, r.out]),
    ).toEqual([[[], 'i1', 'admitted']]);
    expect(w.relay.siblings('p')).toEqual({ c1: 'c1@2' });
    expect(lawsAfter(w)).toEqual([]);
    const apart = run({ mutant: 'heldEditsFreshOrigin' });
    expect(Object.keys(apart.relay.siblings('p')).sort()).toEqual([
      'c1',
      'c1h',
    ]);
    expect(lawsAfter(apart)).toContain('oneOrigin');
  });

  it('a write minted after a reboot and before its welcome belongs to the restored generation and carries its floors', () => {
    const run = (cfg: Cfg) => {
      const w = new World(cfg);
      boot(w);
      put(w, 'p', true);
      flush(w);
      hop(w);
      flush(w);
      crash(w);
      w.exec({ t: 'load' });
      w.exec({ t: 'read' });
      put(w, 'p', false);
      w.settle();
      return w;
    };
    const w = run({});
    expect(
      gotBy(w, 'c1@2').map((r) => [r.env.inst, r.env.epoch, r.out]),
    ).toEqual([['i1', 1, 'admitted']]);
    expect(lawsAfter(w)).toEqual([]);
    expect(lawsAfter(run({ mutant: 'rebootMintsUnbound' }))).toContain(
      'unboundOnlyFresh',
    );
    // without the floors the write goes out at epoch 0 and is admitted, replacing the own sibling of epoch 1
    const ignored = run({ mutant: 'mintIgnoresFloors' });
    expect(gotBy(ignored, 'c1@2').map((r) => [r.env.epoch, r.out])).toEqual([
      [0, 'admitted'],
    ]);
    expect(lawsAfter(ignored)).toEqual(
      expect.arrayContaining(['floorsAtMint', 'E1']),
    );
  });

  it('a storage failure ends the session: whenAcked() rejects with storage, acked() is false and nothing more is sent', () => {
    const w = storageFailure({}, true);
    expect(w.waiters.map((x) => x.settled)).toEqual([
      { status: 'rejected', reason: 'storage' },
    ]);
    expect(w.client.acked()).toBe(false);
    expect(gotBy(w, 'c1@2')).toEqual([]);
    expect(lawsAfter(w)).toEqual(['nothingLost']);
    const leaky = storageFailure(
      { mutant: 'keepSendingAfterStorageFailure' },
      true,
    );
    expect(lawsAfter(leaky)).toContain('outputCommit');
    const stale = storageFailure(
      { mutant: 'storageFailureLeavesWaiters' },
      true,
    );
    expect(stale.waiters.map((x) => x.settled.status)).toEqual(['pending']);
    stale.exec({ t: 'release' });
    expect(lawsAfter(stale)).toContain('whenAckedRejects');
  });

  it('after a storage failure that lost no write, acked() is still false', () => {
    expect(storageFailure({}, false).client.acked()).toBe(false);
    const w = storageFailure({ mutant: 'ackedAfterStorageFailure' }, false);
    expect(w.client.acked()).toBe(true);
    expect(lawsAfter(w)).toContain('ackedApi');
  });

  it('a waiter pending when storage fails rejects with storage even though a conflict is listed', () => {
    const run = (cfg: Cfg) => {
      const w = new World(cfg);
      boot(w);
      w.exec({ t: 'policy', path: 'p', bump: false });
      put(w, 'p', true);
      w.exec({ t: 'peer', path: 'p', bump: false });
      flush(w);
      hop(w);
      w.exec({ t: 'wait' });
      put(w, 'q');
      w.exec({ t: 'land' });
      w.exec({ t: 'fail', landed: false });
      w.exec({ t: 'release' });
      return w;
    };
    const w = run({});
    expect(w.client.conflicts()).toEqual(['c1@1']);
    expect(w.waiters.map((x) => x.settled)).toEqual([
      { status: 'rejected', reason: 'storage' },
    ]);
    const p = probeOf(run({ mutant: 'conflictReasonAfterFailure' }));
    ackedApi(p);
    expect([...p.broken.keys()]).toContain('whenAcked');
  });

  it('a client that is otherwise ready is not ready while unpressed', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w);
        w.settle();
        w.exec({ t: 'press', on: false });
        w.exec({ t: 'release' });
      });
    const { w, laws } = run({});
    expect(w.client.ready()).toBe(false);
    expect(laws).toEqual([]);
    expect(run({ mutant: 'readyIgnoresPressed' }).laws).toContain('readiness');
  });

  it('a cut whose welcome waits behind its row: the next envelope is dropped for its generation, a snapshot is owed and asked for, and the write is admitted once in the new generation', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w);
        flush(w);
        w.exec({ t: 'cut', policy: 'replay' });
        w.exec({ t: 'relay' });
        w.exec({ t: 'deliver' });
        expect(w.client.ready()).toBe(false);
        w.settle();
      });
    const { w, laws } = run({});
    // the snapshot asked for installs the instance already installed on that connection: nothing is handed over
    // again
    expect(gotBy(w, 'c1@1').map((r) => [r.gen.index, r.out])).toEqual([
      [1, 'generation'],
      [1, 'admitted'],
    ]);
    expect(w.relay.hellos.get(1)).toBe(2);
    expect(laws).toEqual([]);
    expect(run({ mutant: 'owedNoSnapshot' }).laws).toContain('owedAsks');
  });

  it('a refused write makes a snapshot owed: its effect stays in the store and the client, with nothing pending, is not ready until a snapshot installs', () => {
    const run = (cfg: Cfg) =>
      watched({ ...DEFENSE, ...cfg }, (w) => {
        boot(w);
        // the member presses after the first welcome released the press
        w.exec({ t: 'press', on: true });
        badWrite(w);
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        flush(w);
        w.exec({ t: 'release' });
        if (!cfg.mutant) {
          expect(w.client.ready()).toBe(false);
          expect(w.client.refusedInStore()).toEqual(['c1@1']);
          expect(w.relay.hellos.get(1) ?? 0).toBe(1);
          expect(w.conn?.toRelay.map((u) => u.t)).toEqual(['hello']);
        }
        w.settle();
      });
    const { w, laws } = run({});
    expect(w.client.ready()).toBe(true);
    expect(w.client.refusedInStore()).toEqual([]);
    expect(w.relay.hellos.get(1)).toBe(2);
    expect(laws).toEqual([]);
    expect(run({ mutant: 'readyIgnoresOwedSnapshot' }).laws).toContain(
      'readiness',
    );
    expect(run({ mutant: 'refusalOwesNothing' }).laws).toEqual(
      expect.arrayContaining(['readiness', 'owedAsks', 'refusedInStore']),
    );
    expect(run({ mutant: 'refusedEffectForgotten' }).laws).toContain(
      'refusedInStore',
    );
  });
});

describe('MODEL journaled client: an owed snapshot, the status before the read and after a clear', () => {
  it('a refusal makes a snapshot owed, and the next durable write is still handed over before the snapshot installs', () => {
    const run = (cfg: Cfg) =>
      watched({ ...DEFENSE, ...cfg }, (w) => {
        boot(w);
        badWrite(w);
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        put(w, 'p');
        flush(w);
        flush(w);
        expect(w.client.ready()).toBe(false);
        expect(
          (w.conn?.toRelay ?? []).map((u) =>
            u.t === 'env' ? writeKey(u.w) : u.t,
          ),
        ).toEqual(cfg.mutant ? ['hello'] : ['hello', 'c1@2']);
        w.settle();
      });
    const { w, laws } = run({});
    // the snapshot installs on the same connection in the same instance, so it hands nothing over again
    expect(gotBy(w, 'c1@2').map((r) => r.out)).toEqual(['admitted']);
    expect(storedKinds(w, 'c1@2')).toEqual(['acked']);
    expect(laws).toEqual([]);
    expect(run({ mutant: 'pauseWhileOwed' }).laws).toContain('sendsGoOn');
  });

  it('a snapshot that installs on the same connection while a write is in flight hands nothing over again: the host refuses that copy at once, the refusal is stored and reported, and the write is never admitted', () => {
    const run = (cfg: Cfg) =>
      watched({ ...DEFENSE, ...cfg }, (w) => {
        boot(w);
        badWrite(w);
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        put(w, 'p');
        flush(w);
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'persist', n: 9 });
        w.exec({ t: 'out' });
        w.exec({ t: 'compacting', on: true });
        w.exec({ t: 'relay' });
        w.exec({ t: 'compacting', on: false });
        w.exec({ t: 'deliver' });
        flush(w);
        flush(w);
        w.exec({ t: 'deliver' });
        flush(w);
        flush(w);
        w.exec({ t: 'relay' });
        w.settle();
      });
    const { w, laws } = run({});
    const taken = w.relay.everConns[0].taken.map((d) => d.t);
    expect(taken.slice(0, 4)).toEqual([
      'welcome',
      'dropped',
      'welcome',
      'dropped',
    ]);
    expect(
      handoffs(w).filter((x) => writeKey(x.env) === 'c1@2' && x.conn === 1),
    ).toHaveLength(1);
    expect(gotBy(w, 'c1@2').map((r) => r.out)).toEqual(['compacting']);
    expect(storedKinds(w, 'c1@2')).toEqual(['judged', 'reported']);
    expect(reportsOf(w, 'c1@2')).toEqual(['compacting']);
    expect(laws).toEqual([]);
    const again = run({ mutant: 'installClearsSent' });
    expect(gotBy(again.w, 'c1@2').map((r) => r.out)).toEqual([
      'compacting',
      'admitted',
    ]);
    expect(again.laws).toEqual(
      expect.arrayContaining(['handoffOnce', 'terminalStays', 'verdictTruth']),
    );
  });

  it('a reconnect while a host refusal is in flight: the closed connection is never read, so no verdict lands for the old copy, and the copy on the new connection is admitted once', () => {
    const w = new World();
    boot(w);
    put(w);
    flush(w);
    w.exec({ t: 'compacting', on: true });
    w.exec({ t: 'relay' });
    w.exec({ t: 'compacting', on: false });
    disconnect(w);
    w.settle();
    expect(w.relay.everConns[0].taken.map((d) => d.t)).toEqual(['welcome']);
    expect(gotBy(w, 'c1@1').map((r) => [r.conn, r.out])).toEqual([
      [1, 'compacting'],
      [2, 'admitted'],
    ]);
    expect(storedKinds(w, 'c1@1')).toEqual(['acked']);
    expect(reportsOf(w, 'c1@1')).toEqual([]);
    expect(lawsAfter(w)).toEqual([]);
  });

  it('a write in flight when a cut welcome installs on the same connection is handed over again into the newer instance; the old copy is fenced, so only the new one is admitted', () => {
    const w = watched({}, (x) => {
      boot(x);
      put(x);
      flush(x);
      x.exec({ t: 'cut', policy: 'replay' });
      x.exec({ t: 'persist', n: 9 });
      x.exec({ t: 'out' });
      x.exec({ t: 'deliver' });
      flush(x);
      x.exec({ t: 'compacting', on: true });
      x.exec({ t: 'relay' });
      x.exec({ t: 'compacting', on: false });
      x.exec({ t: 'relay' });
      x.settle();
    });
    expect(
      handoffs(w.w)
        .filter((x) => x.conn === 1)
        .map((x) => `${writeKey(x.env)}/${x.inst}`),
    ).toEqual(['c1@1/i1', 'c1@1/i2']);
    expect(gotBy(w.w, 'c1@1').map((r) => [r.inst, r.out])).toEqual([
      ['i1', 'generation'],
      ['i2', 'admitted'],
    ]);
    expect(w.laws).toEqual([]);
  });

  it('a write handed over into two instances on one connection gets one verdict: the old copy is fenced, the new copy is refused for a bump the host does not allow, and its reauthor, minted before the snapshot the debt asks for, cites the refused write (still a live sibling of the writer) and is refused citation', () => {
    const { w, laws } = watched({}, (x) => {
      boot(x);
      x.exec({ t: 'policy', path: 'p', bump: false });
      put(x, 'p', true);
      flush(x);
      x.exec({ t: 'peer', path: 'p', bump: false });
      x.exec({ t: 'cut', policy: 'replay' });
      x.exec({ t: 'persist', n: 9 });
      x.exec({ t: 'out' });
      x.exec({ t: 'out' });
      x.exec({ t: 'deliver' });
      x.exec({ t: 'deliver' });
      flush(x);
      x.exec({ t: 'relay' });
      x.exec({ t: 'relay' });
      x.exec({ t: 'persist', n: 9 });
      x.exec({ t: 'out' });
      x.exec({ t: 'deliver' });
      x.exec({ t: 'deliver' });
      flush(x);
      x.exec({ t: 'policy', path: 'p', bump: true });
      x.exec({ t: 'answer', pick: 0, how: 'reauthor' });
      x.exec({ t: 'release' });
      disconnect(x);
      flush(x);
      x.settle();
    });
    expect(gotBy(w, 'c1@1').map((r) => [r.inst, r.out])).toEqual([
      ['i1', 'generation'],
      ['i2', 'epoch-bump'],
    ]);
    expect(storedKinds(w, 'c1@1')).toEqual(['judged', 'answered']);
    // every sibling it observed: the peer's z@2 and the refused c1@1 still in the store
    expect(citesOf(w, 'c1@2')).toEqual(['z@2', 'c1@1']);
    expect(gotBy(w, 'c1@2').map((r) => r.out)).toEqual(['citation']);
    expect(laws).toEqual([]);
  });

  it('an edit held during a reboot is bound to the restored generation and, with the crashed boot copy of a restored write still buffered, both are handed over into the newer instance once and admitted once', () => {
    const { w, laws } = watched({}, (x) => {
      boot(x);
      put(x);
      flush(x);
      crash(x, true);
      put(x, 'p', true);
      x.exec({ t: 'cut', policy: 'replay' });
      x.exec({ t: 'persist', n: 9 });
      x.exec({ t: 'load' });
      x.exec({ t: 'read' });
      flush(x);
      x.exec({ t: 'connect' });
      x.exec({ t: 'relay', pick: 0 });
      x.exec({ t: 'relay', pick: 0 });
      x.settle();
    });
    expect(gotBy(w, 'c1@1').map((r) => [r.inst, r.out])).toEqual([
      ['i1', 'generation'],
      ['i2', 'admitted'],
    ]);
    expect(gotBy(w, 'c1@2').map((r) => [r.inst, r.out])).toEqual([
      ['i2', 'admitted'],
    ]);
    expect(laws).toEqual([]);
  });

  it('a relay that keeps a displaced connection admits the crashed boot copy after the reboot copy was refused by the host: the client relies on displacement', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w);
        flush(w);
        crash(w, true);
        w.exec({ t: 'load' });
        w.exec({ t: 'read' });
        flush(w);
        w.exec({ t: 'connect' });
        w.exec({ t: 'relay', pick: 0.99 });
        w.exec({ t: 'persist', n: 9 });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        flush(w);
        w.exec({ t: 'compacting', on: true });
        w.exec({ t: 'relay', pick: 0.99 });
        w.exec({ t: 'compacting', on: false });
        w.exec({ t: 'deliver' });
        flush(w);
        w.exec({ t: 'relay', pick: 0 });
        w.settle();
      });
    const base = run({});
    expect(gotBy(base.w, 'c1@1').map((r) => [r.conn, r.out])).toEqual([
      [2, 'compacting'],
    ]);
    expect(base.laws).toEqual([]);
    const kept = run({ relayKeepsDisplaced: true });
    expect(gotBy(kept.w, 'c1@1').map((r) => [r.conn, r.out])).toEqual([
      [2, 'compacting'],
      [1, 'admitted'],
    ]);
    expect(kept.laws).toEqual(
      expect.arrayContaining(['terminalStays', 'verdictTruth']),
    );
  });

  it('hasUnacked() is true before the journal is read, and whenAcked() made then stays pending until the stored write is acknowledged', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        disconnect(w);
        put(w);
        flush(w);
        crash(w);
        w.exec({ t: 'load' });
        expect(w.client.hasUnacked()).toBe(!cfg.mutant);
        expect(w.client.acked()).toBe(false);
        w.exec({ t: 'wait' });
        expect(w.waiters.map((x) => x.settled.status)).toEqual(['pending']);
        w.exec({ t: 'read' });
        w.exec({ t: 'release' });
        expect(w.waiters.map((x) => x.settled.status)).toEqual(['pending']);
        w.settle();
      });
    const { w, laws } = run({});
    expect(w.waiters.map((x) => x.settled.status)).toEqual(['resolved']);
    expect(laws).toEqual([]);
    expect(run({ mutant: 'unackedFalseBeforeLoad' }).laws).toContain(
      'hasUnacked',
    );
  });

  it('a discard settles its conflict only when its record is stored: until then acked() is false and a waiter stays pending, and a crash brings the conflict back', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        w.exec({ t: 'policy', path: 'p', bump: false });
        put(w, 'p', true);
        w.exec({ t: 'peer', path: 'p', bump: false });
        flush(w);
        hop(w);
        flush(w);
        w.exec({ t: 'release' });
        expect(w.client.conflicts()).toEqual(['c1@1']);
        w.exec({ t: 'answer', pick: 0, how: 'discard' });
        w.exec({ t: 'wait' });
        w.exec({ t: 'release' });
        expect(w.client.acked()).toBe(!!cfg.mutant);
        expect(w.waiters.map((x) => x.settled.status)).toEqual([
          cfg.mutant ? 'resolved' : 'pending',
        ]);
        crash(w);
        w.exec({ t: 'load' });
        w.exec({ t: 'read' });
        w.exec({ t: 'release' });
        expect(w.client.conflicts()).toEqual(['c1@1']);
        expect(w.client.acked()).toBe(false);
      });
    const { laws } = run({});
    expect(laws).toEqual([]);
    expect(run({ mutant: 'ackedOnAnswerSubmitted' }).laws).toEqual(
      expect.arrayContaining(['ackedApi', 'whenAcked']),
    );
  });

  it('a copy handed over before its record is stored and lost with its connection is still seen: the law reads the handoff, not only what the relay took', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w);
        w.exec({ t: 'release' });
        disconnect(w);
        w.settle();
      });
    const base = run({});
    expect(handoffs(base.w).map((x) => writeKey(x.env))).toEqual(['c1@1']);
    expect(base.laws).toEqual([]);
    const early = run({ mutant: 'sendBeforeDurable' });
    expect(handoffs(early.w).map((x) => writeKey(x.env))).toEqual([
      'c1@1',
      'c1@1',
    ]);
    expect(gotBy(early.w, 'c1@1').map((r) => r.out)).toEqual(['admitted']);
    const relayOnly = probeOf(early.w);
    for (const r of ownReceived(early.w))
      if (
        r.sentAt <
        (early.w.storage.history.find((b) =>
          b.recs.some((x) => x.k === 'write'),
        )?.step ?? 0)
      )
        relayOnly.broken.set('outputCommit', 'taken');
    expect([...relayOnly.broken.keys()]).toEqual([]);
    expect(early.laws).toContain('outputCommit');
  });

  it('hasUnacked() is false after a clear, though a stored write was pending', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        disconnect(w);
        put(w);
        flush(w);
        w.exec({ t: 'clear' });
        expect(w.client.hasUnacked()).toBe(!!cfg.mutant);
        expect(w.client.acked()).toBe(false);
      });
    expect(run({}).laws).toEqual([]);
    expect(run({ mutant: 'unackedAfterClear' }).laws).toContain('hasUnacked');
  });
});

describe('MODEL journaled client: a room stored as empty', () => {
  it('a checkpoint stored as empty hydrates a new lineage with no evidence and no registers of the old one', () => {
    const w = new World();
    boot(w);
    put(w);
    w.settle();
    expect(w.relay.evidence().known).toContain('c1@1');
    w.relay.rehydrateNewLineage(true);
    expect(w.relay.empty).toBe(true);
    expect(w.relay.evidence()).toEqual({
      known: [],
      settled: [],
      ev: { ranges: [], pre: [], extent: [] },
      versions: [],
    });
    expect([w.relay.siblings('p'), w.relay.siblings('q')]).toEqual([{}, {}]);
  });
});

describe('MODEL journaled client: the three welcome kinds, admitted ranges and evidence a cut collects', () => {
  it('a reconnect that names the held instance gets an up-to-date welcome, or a delta when something was admitted meanwhile; a reboot gets a snapshot', () => {
    const w = new World();
    boot(w);
    put(w);
    w.settle();
    disconnect(w);
    w.exec({ t: 'connect' });
    hop(w);
    disconnect(w);
    w.exec({ t: 'peer', path: 'q', bump: false });
    w.exec({ t: 'connect' });
    hop(w);
    crash(w);
    w.settle();
    expect(kinds(w)).toEqual(['snapshot', 'up-to-date', 'delta', 'snapshot']);
    const delta = w.relay.welcomes[2].msg;
    expect([delta.known, delta.regs.map(([p]) => p)]).toEqual([['z@2'], ['q']]);
    expect(lawsAfter(w)).toEqual([]);
  });

  it('an unprompted snapshot after a refusal removes the effect but not the debt; only the answer to the later hello clears the debt', () => {
    const run = (cfg: Cfg) =>
      watched({ ...DEFENSE, ...cfg }, (w) => {
        boot(w);
        badWrite(w);
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'out' });
        w.exec({ t: 'cut', policy: 'replay' });
        w.exec({ t: 'deliver' });
        flush(w);
        w.exec({ t: 'persist', n: 9 });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        flush(w);
        // the cut's welcome released the press: the member presses again, so readiness is judged
        w.exec({ t: 'press', on: true });
        const taken = w.conn?.taken.filter((d) => d.t === 'welcome');
        expect(taken?.map((d) => d.t === 'welcome' && d.answers)).toEqual([
          1,
          null,
        ]);
        if (!cfg.mutant) {
          expect(w.client.refusedInStore()).toEqual([]);
          expect(w.client.ready()).toBe(false);
        }
        w.settle();
      });
    const { w, laws } = run({});
    expect(w.client.ready()).toBe(true);
    expect(laws).toEqual([]);
    expect(run({ mutant: 'unpromptedClearsDebt' }).laws).toContain('readiness');
    expect(run({ mutant: 'anyWelcomeClearsDebt' }).laws).toContain('readiness');
    expect(run({ mutant: 'onlyDebtAnswerRemovesRefused' }).laws).toContain(
      'refusedInStore',
    );
  });

  it('a second refusal while a debt is owed moves the mark: a snapshot answering a hello sent between the two refusals leaves the debt open, so the client is not ready; being a snapshot that is not empty, it removes both effects', () => {
    const run = (cfg: Cfg) =>
      watched({ ...DEFENSE, ...cfg }, (w) => {
        boot(w);
        badWrite(w);
        badWrite(w);
        flush(w);
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'out' });
        w.exec({ t: 'relay' });
        w.exec({ t: 'deliver' });
        flush(w);
        w.exec({ t: 'persist', n: 9 });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        flush(w);
        const answered = w.conn?.taken.filter((d) => d.t === 'welcome');
        expect(answered?.map((d) => d.t === 'welcome' && d.answers)).toEqual([
          1, 2,
        ]);
        if (!cfg.mutant) {
          expect(w.client.refusedInStore()).toEqual([]);
          expect(w.client.ready()).toBe(false);
        }
        w.settle();
      });
    const { w, laws } = run({});
    expect(w.client.ready()).toBe(true);
    expect(laws).toEqual([]);
    expect(run({ mutant: 'debtKeepsFirstMark' }).laws).toContain('readiness');
  });

  it('a generation drop for an envelope of an older instance raises no debt: the install past it already sent the write again', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w);
        flush(w);
        w.exec({ t: 'cut', policy: 'replay' });
        w.exec({ t: 'persist', n: 9 });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        flush(w);
        w.exec({ t: 'relay', pick: 0.99 });
        w.exec({ t: 'deliver' });
        const last = w.conn?.log.slice(-2) ?? [];
        expect(last.map((x) => ('down' in x ? x.down.t : x.up.t))).toEqual(
          cfg.mutant ? ['dropped', 'hello'] : ['env', 'dropped'],
        );
        w.settle();
      });
    const { w, laws } = run({});
    expect(gotBy(w, 'c1@1').map((r) => [r.inst, r.out])).toEqual([
      ['i1', 'generation'],
      ['i2', 'admitted'],
    ]);
    expect(laws).toEqual([]);
    expect(run({ mutant: 'olderDropRaisesDebt' }).laws).toContain(
      'generationDropDebt',
    );
  });

  it('a reconnect into the instance held keeps the evidence an up-to-date welcome does not repeat, so a replayed write citing an own write above the bound from the cut, one that joined the evidence when it continued into the snapshot, continues', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w, 'q');
        flush(w);
        hop(w);
        flush(w);
        put(w, 'q');
        flush(w);
        w.exec({ t: 'compacting', on: true });
        w.exec({ t: 'relay' });
        w.exec({ t: 'compacting', on: false });
        hop(w);
        flush(w);
        put(w, 'p');
        flush(w);
        hop(w);
        flush(w);
        hop(w);
        flush(w);
        disconnect(w);
        put(w, 'p');
        put(w, 'p');
        flush(w);
        flush(w);
        w.exec({ t: 'cut', policy: 'replay' });
        w.exec({ t: 'connect' });
        hop(w);
        flush(w);
        disconnect(w);
        w.exec({ t: 'connect' });
        w.settle();
      });
    const { w, laws } = run({});
    expect(kinds(w).slice(-2)).toEqual(['snapshot', 'up-to-date']);
    // c1@4 cites c1@3, at the bound from the cut and in the extent at its path; c1@5 cites c1@4, above the bound
    expect(new Map(w.relay.evidence().ev.pre).get('c1')).toBe(3);
    expect(citesOf(w, 'c1@5')).toEqual(['c1@4']);
    expect(gotBy(w, 'c1@4').map((r) => r.out)).toEqual(['admitted']);
    expect(gotBy(w, 'c1@5').map((r) => r.out)).toEqual(['admitted']);
    expect(laws).toEqual([]);
    const replaced = run({ mutant: 'deltaReplacesEvidence' });
    expect(gotBy(replaced.w, 'c1@4').map((r) => r.out)).toEqual(['admitted']);
    expect(verdictsOf(replaced.w, 'c1@5')).toEqual(['uncovered']);
    expect(replaced.laws).toContain('verdictTruth');
  });

  it('a reboot keeps the stored adoption and loses the debt: its first hello asks for a snapshot', () => {
    const w = new World(DEFENSE);
    boot(w);
    badWrite(w);
    flush(w);
    w.exec({ t: 'relay' });
    w.exec({ t: 'out' });
    w.exec({ t: 'deliver' });
    flush(w);
    expect(w.client.owed).toBe(true);
    crash(w);
    w.exec({ t: 'load' });
    w.exec({ t: 'read' });
    expect(w.client.mem.adopted?.inst).toBe('i1');
    expect(w.client.owed).toBe(false);
    w.exec({ t: 'connect' });
    const hello = w.conn?.log[0];
    expect(hello && 'up' in hello && hello.up).toEqual({
      t: 'hello',
      origin: 'c1',
      id: 1,
      since: null,
      schema: 0,
      hid: expect.any(Number),
    });
    w.settle();
    expect(lawsAfter(w)).toEqual([]);
  });

  it('a version refused by the host leaves a gap in the admitted ranges, and the gap decides nothing: after a cut the new generation has no settled version of the origin yet, the bound from the cut is its highest admitted version, and a replayed write citing an own dot below that bound is answered by the extent at its path alone: a dot a peer superseded before the cut is not there, so the write is judged uncovered wherever the gap was and whether or not the cut dropped the dot; a dot still live at the cut is there, and the write is admitted', () => {
    const run = (cfg: Cfg, hole: 'first' | 'above' | 'none', collect = true) =>
      watched(cfg, (w) => {
        const refusedOrNot = (refuse: boolean) => {
          if (refuse) w.exec({ t: 'compacting', on: true });
          w.exec({ t: 'relay' });
          w.exec({ t: 'compacting', on: false });
          hop(w);
          flush(w);
        };
        boot(w);
        put(w, 'q');
        flush(w);
        refusedOrNot(hole === 'first');
        put(w, 'q');
        flush(w);
        refusedOrNot(hole === 'above');
        put(w, 'p');
        flush(w);
        hop(w);
        flush(w);
        hop(w);
        flush(w);
        expect(w.relay.rangesOf('c1')).toEqual(
          {
            first: [[2, 3]],
            above: [
              [1, 1],
              [3, 3],
            ],
            none: [[1, 3]],
          }[hole],
        );
        disconnect(w);
        put(w, 'p');
        flush(w);
        w.exec({ t: 'peer', path: 'p', bump: true });
        w.exec({ t: 'cut', policy: 'replay', drop: collect ? 'p' : undefined });
        expect(w.relay.evidence().known.includes('c1@3')).toBe(!collect);
        const after = w.relay.evidence();
        expect(new Map(after.settled).get('c1')).toBeUndefined();
        expect(new Map(after.ev.pre).get('c1')).toBe(3);
        expect(new Map(after.ev.extent).get('p')).toEqual([['z', 2]]);
        w.exec({ t: 'connect' });
        hop(w);
        flush(w);
        w.settle();
      });
    const verdict = (w: World) =>
      stored(w).flatMap((r) =>
        r.k === 'judged' && r.key === 'c1@4' ? [r.verdict] : [],
      );
    const cites = (w: World) =>
      stored(w).flatMap((r) =>
        r.k === 'write' && writeKey(r.w) === 'c1@4' ? r.w.cites : [],
      );
    for (const [hole, collect] of [
      ['first', true],
      ['above', true],
      ['above', false],
      ['none', true],
      ['none', false],
    ] as const) {
      const r = run({}, hole, collect);
      expect(cites(r.w)).toEqual(['c1@3']);
      expect(gotBy(r.w, 'c1@4')).toEqual([]);
      expect(verdict(r.w)).toEqual(['uncovered']);
      expect(r.laws).toEqual([]);
    }
    // no peer write: the own dot below the bound is live at the cut and in the extent, and the next write cites a dot
    // above the bound, covered between the origin's first admitted version of the generation and its settled one
    const liveDot = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w, 'p');
        flush(w);
        hop(w);
        flush(w);
        disconnect(w);
        put(w, 'p');
        put(w, 'p');
        flush(w);
        flush(w);
        w.exec({ t: 'cut', policy: 'replay' });
        expect(new Map(w.relay.evidence().ev.extent).get('p')).toEqual([
          ['c1', 1],
        ]);
        w.exec({ t: 'connect' });
        hop(w);
        flush(w);
        w.settle();
      });
    const kept = liveDot({});
    expect(citesOf(kept.w, 'c1@2')).toEqual(['c1@1']);
    expect(citesOf(kept.w, 'c1@3')).toEqual(['c1@2']);
    expect(gotBy(kept.w, 'c1@2').map((r) => r.out)).toEqual(['admitted']);
    expect(gotBy(kept.w, 'c1@3').map((r) => r.out)).toEqual(['admitted']);
    expect(kept.laws).toEqual([]);
    const extentOnly = liveDot({ mutant: 'precheckIgnoresSettled' });
    expect(gotBy(extentOnly.w, 'c1@2').map((r) => r.out)).toEqual(['admitted']);
    expect(verdictsOf(extentOnly.w, 'c1@3')).toEqual(['uncovered']);
    expect(extentOnly.laws).toContain('verdictTruth');
  });
});

describe('MODEL journaled client: each verdict kind, pinned', () => {
  it.each(VERDICT_SCRIPTS.map(([v]) => v))(
    'a write judged %s is never sent again, and sending it again breaks the wire property',
    (kind) => {
      const first = VERDICT_SCRIPTS.find(([v]) => v === kind)?.[1] as (
        w: World,
      ) => void;
      // a reconnect afterwards: the pending tail goes out again from the front
      const script = (w: World) => {
        first(w);
        disconnect(w);
        w.settle();
      };
      const env: Cfg = kind === 'schema' ? DEFENSE : {};
      const base = watched(env, script);
      expect(judgedKinds(base.w)).toContain(kind);
      expect(base.laws).toEqual([]);
      const again = watched({ ...env, mutant: RESENDS[kind] }, script);
      expect(again.laws).toContain('terminalStays');
    },
  );

  it.each(Object.keys(EARLIES))(
    'a %s entry is listed only once its judgement is on storage, even with a release scheduled before the record lands',
    (kind) => {
      const early = (cfg: Cfg) =>
        watched(cfg, (w) => {
          boot(w);
          if (kind === 'discarded') {
            disconnect(w);
            put(w);
            flush(w);
            w.exec({ t: 'cut', policy: 'discard' });
            w.exec({ t: 'connect' });
            hop(w);
          } else if (kind === 'order') {
            put(w, 'p');
            put(w, 'q');
            flush(w);
            flush(w);
            w.exec({ t: 'compacting', on: true });
            w.exec({ t: 'relay' });
            w.exec({ t: 'compacting', on: false });
            w.exec({ t: 'relay' });
            disconnect(w);
            w.exec({ t: 'connect' });
            w.exec({ t: 'relay', pick: 0.99 });
            w.exec({ t: 'persist', n: 9 });
            w.exec({ t: 'out' });
            w.exec({ t: 'deliver' });
            flush(w);
            w.exec({ t: 'relay', pick: 0.99 });
            w.exec({ t: 'deliver' });
          } else {
            if (kind === 'schema') badWrite(w);
            else put(w);
            flush(w);
            if (kind === 'compacting') w.exec({ t: 'compacting', on: true });
            w.exec({ t: 'relay' });
            if (kind === 'schema') w.exec({ t: 'out' });
            w.exec({ t: 'deliver' });
          }
          expect(
            w.client.journal
              ?.unstored()
              .some((r) => r.k === 'judged' && r.verdict === kind),
          ).toBe(true);
          w.exec({ t: 'release' });
          w.exec({ t: 'compacting', on: false });
          w.settle();
        });
      const env: Cfg = kind === 'schema' ? DEFENSE : {};
      const base = early(env);
      expect(base.laws).toEqual([]);
      expect(base.w.app.listed.map((d) => d.verdict)).toContain(kind);
      const ahead = early({ ...env, mutant: EARLIES[kind] });
      expect(ahead.laws).toContain('outputCommit');
    },
  );

  it('the version counter saved apart from the journal lags behind a send: the reboot mints a sent version again and stores it twice', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w);
        w.settle();
        crash(w);
        w.settle();
        put(w);
        w.settle();
      });
    const { w, laws } = run({});
    expect(ownReceived(w).map((r) => [writeKey(r.env), r.out])).toEqual([
      ['c1@1', 'admitted'],
      ['c1@2', 'admitted'],
    ]);
    expect(laws).toEqual([]);
    const lag = run({ mutant: 'highWaterLags' });
    expect(lag.laws).toEqual(
      expect.arrayContaining(['versionsOnce', 'envelopeIsRecord']),
    );
  });

  it('with a fresh origin per boot the crashed boot frame is admitted after the reboot welcome, and the resend hears duplicate, which acknowledges it', () => {
    const run = (cfg: Cfg) =>
      watched({ freshOriginPerBoot: true, ...cfg }, (w) => {
        boot(w);
        put(w);
        flush(w);
        crash(w, true);
        w.exec({ t: 'load' });
        w.exec({ t: 'read' });
        w.exec({ t: 'connect' });
        w.exec({ t: 'relay', pick: 0.99 });
        w.exec({ t: 'persist', n: 9 });
        w.exec({ t: 'out' });
        w.exec({ t: 'relay', pick: 0 });
        w.settle();
      });
    const { w, laws } = run({});
    expect(gotBy(w, 'c1@1').map((r) => [r.conn, r.out])).toEqual([
      [1, 'admitted'],
      [2, 'duplicate'],
    ]);
    expect(laws).toEqual([]);
    expect(run({ mutant: 'duplicateIgnored' }).laws).toContain('duplicateAcks');
  });
});

describe('MODEL journaled client: the pre-check gates a handoff, a clear discards owed reports, the flagged configurations', () => {
  it('a debt answer that installs the same instance while a replayed write is already handed into it does not pre-check that write again: the relay refuses the copy for its citation and that verdict is stored', () => {
    const run = (cfg: Cfg) =>
      watched({ ...DEFENSE, ...cfg }, (w) => {
        boot(w);
        badWrite(w);
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        flush(w);
        put(w, 'p');
        put(w, 'p');
        flush(w);
        flush(w);
        w.exec({ t: 'cut', policy: 'replay' });
        w.exec({ t: 'persist', n: 9 });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        flush(w);
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'relay' });
        w.exec({ t: 'relay' });
        w.exec({ t: 'compacting', on: true });
        w.exec({ t: 'relay' });
        w.exec({ t: 'compacting', on: false });
        w.exec({ t: 'deliver' });
        w.exec({ t: 'deliver' });
        w.exec({ t: 'deliver' });
        flush(w);
        w.exec({ t: 'persist', n: 9 });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        flush(w);
        w.settle();
      });
    const { w, laws } = run({});
    const conn1 = w.relay.everConns[0];
    const answer = conn1.log.findIndex(
      (x) =>
        'down' in x &&
        x.down.t === 'welcome' &&
        x.down.gen.inst === 'i2' &&
        x.down.answers !== null,
    );
    const handedI2 = conn1.log.findIndex(
      (x) =>
        'up' in x &&
        x.up.t === 'env' &&
        writeKey(x.up.w) === 'c1@3' &&
        x.up.inst === 'i2',
    );
    expect(handedI2).toBeGreaterThan(-1);
    expect(answer).toBeGreaterThan(handedI2);
    expect(gotBy(w, 'c1@2').map((r) => [r.inst, r.out])).toEqual([
      ['i1', 'generation'],
      ['i2', 'compacting'],
    ]);
    expect(gotBy(w, 'c1@3').map((r) => [r.inst, r.out])).toEqual([
      ['i1', 'generation'],
      ['i2', 'citation'],
    ]);
    expect(verdictsOf(w, 'c1@3')).toEqual(['citation']);
    expect(laws).toEqual([]);
    const again = run({ mutant: 'precheckHandedAgain' });
    expect(verdictsOf(again.w, 'c1@3')).toEqual(['uncovered']);
    expect(again.laws).toContain('verdictTruth');
  });

  it('an own write is evidence where it continues into a snapshot: after it is admitted there, a reconnect whose up-to-date welcome repeats nothing pre-checks the replayed write behind it again, finds its cite above the bound from the cut, and the write is admitted; a welcome that replaced the evidence judges it uncovered', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w, 'q');
        flush(w);
        hop(w);
        flush(w);
        put(w, 'q');
        flush(w);
        w.exec({ t: 'compacting', on: true });
        w.exec({ t: 'relay' });
        w.exec({ t: 'compacting', on: false });
        w.exec({ t: 'deliver' });
        flush(w);
        hop(w);
        flush(w);
        disconnect(w);
        put(w, 'p');
        put(w, 'p');
        flush(w);
        flush(w);
        w.exec({ t: 'cut', policy: 'replay' });
        w.exec({ t: 'connect' });
        w.exec({ t: 'relay' });
        w.exec({ t: 'persist', n: 9 });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        flush(w);
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'persist', n: 9 });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        flush(w);
        disconnect(w);
        w.exec({ t: 'connect' });
        w.settle();
      });
    const { w, laws } = run({});
    expect(
      w.relay.welcomes.filter((x) => x.conn === 3).map((x) => x.msg.kind),
    ).toEqual(['up-to-date']);
    expect(gotBy(w, 'c1@3').map((r) => [r.conn, r.out])).toEqual([
      [2, 'admitted'],
    ]);
    expect(
      w.relay.everConns[1].taken.some(
        (d) => d.t === 'echo' && d.key === 'c1@3',
      ),
    ).toBe(true);
    expect(gotBy(w, 'c1@4').map((r) => [r.conn, r.out])).toEqual([
      [3, 'admitted'],
    ]);
    expect(storedKinds(w, 'c1@4')).toEqual(['acked']);
    expect(laws).toEqual([]);
    expect(new Map(w.relay.evidence().ev.pre).get('c1')).toBe(1);
    expect(citesOf(w, 'c1@4')).toEqual(['c1@3']);
    const replaced = run({ mutant: 'deltaReplacesEvidence' });
    expect(gotBy(replaced.w, 'c1@4')).toEqual([]);
    expect(verdictsOf(replaced.w, 'c1@4')).toEqual(['uncovered']);
    expect(replaced.laws).toContain('verdictTruth');
    // SURVIVES (slab 2c, reported, no schedule found that kills it): a client whose own records add nothing to the
    // evidence answers the same. A write a pre-check can cite through the ranges was pending at the boot's last
    // snapshot and joined the evidence as it continued there, or was admitted in the installed generation and is in
    // that snapshot's ranges; one recorded later is cited only by writes bound to the same generation, which are
    // pre-checked at a snapshot of another, where it joins again
    const blind = run({ mutant: 'ownWriteAddsNoEvidence' });
    expect(gotBy(blind.w, 'c1@4').map((r) => [r.conn, r.out])).toEqual([
      [3, 'admitted'],
    ]);
    expect(verdictsOf(blind.w, 'c1@4')).toEqual([]);
    expect(blind.laws).toEqual([]);
  });

  it('a clear with an entry listed discards it: the refusal is listed once its judgement lands, the clear empties the list, the waiter rejects with cleared, and the next boot starts an empty journal that lists nothing', () => {
    const run = (cfg: Cfg) =>
      watched({ ...DEFENSE, ...cfg }, (w) => {
        boot(w);
        badWrite(w);
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        w.exec({ t: 'wait' });
        w.exec({ t: 'land' });
        w.exec({ t: 'clear' });
        w.exec({ t: 'release' });
        w.settle();
      });
    const { w, laws } = run({});
    expect(gotBy(w, 'c1@1').map((r) => r.out)).toEqual(['schema']);
    expect(
      stored(w).filter((r) => r.k === 'judged' && r.key === 'c1@1'),
    ).toEqual([{ k: 'judged', key: 'c1@1', verdict: 'schema' }]);
    expect(w.app.listed.map((d) => [d.boot, d.key, d.verdict])).toEqual([
      [1, 'c1@1', 'schema'],
    ]);
    expect(w.app.showing(1)).toEqual([]);
    expect(w.app.dismissals).toEqual([]);
    expect(w.waiters.map((x) => x.settled)).toEqual([
      { status: 'rejected', reason: 'cleared' },
    ]);
    expect(w.storage.clears.length).toBe(1);
    expect(w.boot).toBe(2);
    expect(live(w).map((r) => r.k)).toEqual(['born', 'adopted']);
    expect(laws).toEqual([]);
    const late = run({ mutant: 'listAfterClear' });
    expect(late.w.app.showing(1)).toEqual([{ key: 'c1@1', verdict: 'schema' }]);
    expect(late.laws).toContain('closedAfterClear');
  });

  it('with a fresh origin per boot the reboot does not displace the old connection: its copy is refused by the host and reported, then the crashed boot copy is admitted, breaking the terminal and verdict laws only', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w);
        flush(w);
        crash(w, true);
        w.exec({ t: 'load' });
        w.exec({ t: 'read' });
        flush(w);
        w.exec({ t: 'connect' });
        w.exec({ t: 'relay', pick: 0.99 });
        w.exec({ t: 'persist', n: 9 });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        flush(w);
        w.exec({ t: 'compacting', on: true });
        w.exec({ t: 'relay', pick: 0.99 });
        w.exec({ t: 'compacting', on: false });
        w.exec({ t: 'deliver' });
        flush(w);
        w.exec({ t: 'relay', pick: 0 });
        w.settle();
      });
    const base = run({});
    expect(gotBy(base.w, 'c1@1').map((r) => [r.conn, r.out])).toEqual([
      [2, 'compacting'],
    ]);
    expect(base.laws).toEqual([]);
    const fresh = run({ freshOriginPerBoot: true });
    expect(gotBy(fresh.w, 'c1@1').map((r) => [r.conn, r.out])).toEqual([
      [2, 'compacting'],
      [1, 'admitted'],
    ]);
    expect(fresh.w.app.listed.map((d) => [d.key, d.verdict])).toEqual([
      ['c1@1', 'compacting'],
    ]);
    expect(fresh.laws).toEqual(['terminalStays', 'verdictTruth']);
  });

  it('the admitted versions of an older lineage are no evidence in a newer one: a write citing an own dot that only the old lineage admitted is judged uncovered after a cut collects its path', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        for (const a of [
          { t: 'drop' },
          { t: 'connect' },
          ...drain(),
          { t: 'write', path: 'p', bump: false, schemaOk: true },
          ...drain(),
          { t: 'drop' },
          ...connectAndInstall(),
          { t: 'lineage' },
          ...connectAndInstall(),
          { t: 'drop' },
          { t: 'write', path: 'p', bump: false, schemaOk: true },
          { t: 'land' },
          { t: 'release' },
          { t: 'peer', path: 'p', bump: false },
          { t: 'cut', policy: 'replay', drop: 'p' },
          ...connectAndInstall(),
        ] as Act[])
          w.exec(a);
        w.settle();
      });
    const { w, laws } = run({});
    const welcomes = w.relay.welcomes.map((x) => x.msg);
    expect(
      welcomes.some(
        (x) =>
          x.gen.lineage === 'L1' &&
          x.settled.some(([o, n]) => o === 'c1' && n >= 1),
      ),
    ).toBe(true);
    const last = welcomes[welcomes.length - 1];
    expect(last.gen.lineage).toBe('L2');
    expect(last.known).not.toContain('c1@1');
    expect(last.settled.some(([o]) => o === 'c1')).toBe(false);
    expect(gotBy(w, 'c1@2')).toEqual([]);
    expect(verdictsOf(w, 'c1@2')).toEqual(['uncovered']);
    expect(laws).toEqual([]);
    expect(w.barredKeys).toEqual([]);
    // the ranges of the earlier snapshots, kept: they hold the write itself (from its record), so the replay bar
    // judges it before the pre-check does. The same verdict here, for another reason, and no law broken
    const merged = run({ mutant: 'settledMergedAcrossWelcomes' });
    expect(merged.w.barredKeys).toEqual([{ key: 'c1@2', byCut: false }]);
    expect(gotBy(merged.w, 'c1@2')).toEqual([]);
    expect(verdictsOf(merged.w, 'c1@2')).toEqual(['uncovered']);
    expect(merged.laws).toEqual([]);
    // where the write is covered the reason shows: offline across a replay cut, citing a value the cut kept, it is
    // admitted; with the kept ranges the bar rules it out
    const covered = (cfg: Cfg) =>
      watched(cfg, (x) => {
        boot(x);
        disconnect(x);
        put(x, 'p');
        flush(x);
        x.exec({ t: 'cut', policy: 'replay' });
        x.exec({ t: 'connect' });
        x.settle();
      });
    const plain = covered({});
    expect(gotBy(plain.w, 'c1@1').map((r) => r.out)).toEqual(['admitted']);
    expect(plain.laws).toEqual([]);
    const kept = covered({ mutant: 'settledMergedAcrossWelcomes' });
    expect(gotBy(kept.w, 'c1@1')).toEqual([]);
    expect(verdictsOf(kept.w, 'c1@1')).toEqual(['uncovered']);
    expect(kept.laws).toContain('verdictTruth');
  });
});

describe('MODEL journaled client: the whole adoption read back, the origin of every hello, the registers a welcome delivers, a newer drop', () => {
  it('a compaction keeps the whole adoption: a fresh load and the reboot read back the lineage, index, replayBase and instance the last welcome adopted', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w);
        flush(w);
        hop(w);
        flush(w);
        w.exec({ t: 'cut', policy: 'discard' });
        hop(w);
        flush(w);
        const gen = w.relay.welcomes[w.relay.welcomes.length - 1].msg.gen;
        expect(gen).toMatchObject({ index: 1, replayBase: 1 });
        w.exec({ t: 'compact', fails: false, prune: true });
        expect(
          w.storage.batches.some((b) => b.recs.some((r) => r.k === 'adopted')),
        ).toBe(false);
        crash(w);
        w.exec({ t: 'load' });
        w.exec({ t: 'read' });
        if (!cfg.mutant) expect(w.client.mem.adopted).toEqual(gen);
        w.settle();
      });
    const { laws } = run({});
    expect(laws).toEqual([]);
    expect(run({ mutant: 'compactAdoptionReplayBase' }).laws).toEqual(
      expect.arrayContaining(['adoptionReadBack', 'loadIsFold', 'recovery']),
    );
  });

  it('every hello names the journal origin: the first hello, the hello sent while a snapshot is owed, and after a reboot that finds the journal unreadable the origin of its memory journal', () => {
    const run = (cfg: Cfg) =>
      watched({ ...DEFENSE, ...cfg }, (w) => {
        boot(w);
        badWrite(w);
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'out' });
        w.exec({ t: 'deliver' });
        flush(w);
        expect(w.client.owed).toBe(true);
        hop(w);
        flush(w);
        crash(w);
        w.exec({ t: 'load' });
        w.exec({ t: 'read', unreadable: true });
        flush(w);
        w.exec({ t: 'connect' });
        w.settle();
      });
    const { w, laws } = run({});
    expect(hellosOf(w)).toEqual(['1:c1', '1:c1', '2:m2']);
    expect(laws).toEqual([]);
    const wrong = run({ mutant: 'debtHelloWrongOrigin' });
    expect(hellosOf(wrong.w)).toEqual(['1:c1', '1:wrong', '2:m2']);
    expect(wrong.laws).toEqual(['helloOrigin']);
  });

  it('a delta welcome delivers the register of a path a peer bumped while the client was away: the next write cites its top and carries its epoch', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        disconnect(w);
        w.exec({ t: 'peer', path: 'p', bump: true });
        hop(w);
        w.exec({ t: 'connect' });
        hop(w);
        flush(w);
        put(w, 'p');
        flush(w);
        w.settle();
      });
    const minted = (w: World) =>
      stored(w).flatMap((r) =>
        r.k === 'write' && writeKey(r.w) === 'c1@1'
          ? [{ epoch: r.w.epoch, cites: r.w.cites }]
          : [],
      );
    const { w, laws } = run({});
    const delta = w.relay.welcomes[w.relay.welcomes.length - 1].msg;
    expect(delta.kind).toBe('delta');
    expect(delta.regs).toEqual([['p', { epoch: 1, top: 'z@2' }]]);
    expect(minted(w)).toEqual([{ epoch: 1, cites: ['z@2'] }]);
    expect(gotBy(w, 'c1@1').map((r) => r.out)).toEqual(['admitted']);
    expect(laws).toEqual([]);
    const bumped = run({ mutant: 'deltaRegEpochBumped' });
    expect(minted(bumped.w)).toEqual([{ epoch: 2, cites: ['z@2'] }]);
    expect(bumped.laws).toContain('mintContext');
    // the sibling dropped takes its epoch with it: the epoch is the highest among the siblings held
    const topless = run({ mutant: 'deltaRegTopDropped' });
    expect(minted(topless.w)).toEqual([{ epoch: 0, cites: [] }]);
    expect(topless.laws).toContain('mintContext');
    const ignored = run({ mutant: 'deltaRegsNotApplied' });
    expect(minted(ignored.w)).toEqual([{ epoch: 0, cites: ['z@1'] }]);
    expect(ignored.laws).toContain('mintContext');
  });

  // the stub relay drops an envelope only for the generation it was stamped with, which the client installed on that
  // connection, so no normal schedule stamps one newer than the held generation: the drop is put on the wire directly
  it('a generation drop stamped with a newer index than the held generation raises a debt: a hello follows at once and the snapshot it asks for clears it', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w);
        flush(w);
        w.conn?.toClient.push({
          t: 'dropped',
          key: 'c1@1',
          reason: 'generation',
          inst: 'i99',
          lineage: 'L1',
          index: 1,
        });
        w.exec({ t: 'deliver' });
        const last = w.conn?.log.slice(-2) ?? [];
        expect(last.map((x) => ('down' in x ? x.down.t : x.up.t))).toEqual(
          cfg.mutant ? ['env', 'dropped'] : ['dropped', 'hello'],
        );
        expect(w.client.owed).toBe(!cfg.mutant);
        w.settle();
      });
    const { w, laws } = run({});
    expect(gotBy(w, 'c1@1').map((r) => r.out)).toEqual(['admitted']);
    expect(w.relay.hellos.get(1)).toBe(2);
    expect(laws).toEqual([]);
    // the wire says a debt is owed, so the debt's other laws follow: nothing asks for the snapshot and the client
    // counts itself ready
    expect(run({ mutant: 'newerDropIgnored' }).laws).toEqual([
      'generationDropDebt',
      'owedAsks',
      'readiness',
    ]);
  });
});

describe('MODEL journaled client: room creation, pinned', () => {
  it('S11: an empty room evicted on disconnect while its seed is pending: the next join creates a new lineage, a new seed supersedes the old one (no report) and carries its carried entry and its dependent', () => {
    const script = (w: World) => {
      seedWithDependent(w);
      disconnect(w);
      w.exec({ t: 'evict' });
      w.exec({ t: 'connect' });
      hop(w);
      flush(w);
      hop(w);
      flush(w);
    };
    const { w, laws } = watched({}, script);
    expect(seedRecs(w)).toEqual(['c1@2[c1@1][]', 'c1@4[c1@1,c1@3][]']);
    expect(verdictOf(w, 'c1@2')).toEqual(['superseded']);
    expect(outsOf(w, 'c1@4')).toEqual(['admitted']);
    expect(['c1@1', 'c1@3'].map((k) => verdictOf(w, k))).toEqual([
      ['acked'],
      ['acked'],
    ]);
    expect(['c1@1', 'c1@2', 'c1@3'].flatMap((k) => outsOf(w, k))).toEqual([]);
    expect(w.app.listed).toEqual([]);
    expect(laws).toEqual([]);
    expect(watched({ mutant: 'supersededNotJudged' }, script).laws).toContain(
      'seedAtInstall',
    );
  });

  it("S12: a peer creates the room before the seed arrives: the seed hears 'seeded', its carried entry and the write minted after it are discarded and reported when the snapshot that loss asks for installs, none is ever sent, and the seed itself is not reported", () => {
    const script = (w: World) => {
      seedWithDependent(w);
      w.exec({ t: 'peer', path: 'p', bump: false });
      hop(w);
      flush(w);
      hop(w);
      flush(w);
      flush(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(outsOf(w, 'c1@2')).toEqual(['seeded']);
    expect(verdictOf(w, 'c1@2')).toEqual(['seeded']);
    expect(['c1@1', 'c1@3'].flatMap((k) => outsOf(w, k))).toEqual([]);
    expect(['c1@1', 'c1@3'].map((k) => reportsOf(w, k))).toEqual([
      ['discarded'],
      ['discarded'],
    ]);
    expect(reportsOf(w, 'c1@2')).toEqual([]);
    expect(laws).toEqual([]);
    expect(
      watched({ mutant: 'seedLossKeepsDependents' }, script).laws,
    ).toContain('seedGroup');
    expect(watched({ mutant: 'seedLossListed' }, script).laws).toEqual(
      expect.arrayContaining(['seedListed', 'unstoredExact']),
    );
  });

  it('S10: a crashed boot seed still buffered on its open connection when a peer creates the room: the reboot displaces that connection, finds its seed contested, sends it again and the relay answers seeded', () => {
    const { w, laws } = watched({}, (w) => {
      boot(w);
      emptyRoom(w);
      crash(w, true);
      w.exec({ t: 'peer', path: 'p', bump: false });
      w.exec({ t: 'load' });
      w.exec({ t: 'read' });
      flush(w);
      w.exec({ t: 'connect' });
      w.exec({ t: 'relay', pick: 0.99 });
      hop(w);
      flush(w);
      hop(w);
      flush(w);
    });
    expect(outsOf(w, 'c1@1')).toEqual(['seeded']);
    expect(verdictOf(w, 'c1@1')).toEqual(['seeded']);
    expect(laws).toEqual([]);
  });

  it('S10, the other order: the crashed boot seed is taken before the peer writes, so it creates the room; the reboot is told so by its receipts and never infers a loss', () => {
    const { w, laws } = watched({}, (w) => {
      boot(w);
      emptyRoom(w);
      crash(w, true);
      w.exec({ t: 'relay', pick: 0 });
      w.exec({ t: 'peer', path: 'p', bump: false });
      boot(w);
      hop(w);
      flush(w);
    });
    expect(outsOf(w, 'c1@1')).toEqual(['admitted']);
    expect(verdictOf(w, 'c1@1')).toEqual(['acked']);
    expect(laws).toEqual([]);
  });

  it('S7: the seed admission is lost in a relay crash: the room is empty again, the seed is still pending, goes again on the new connection and is admitted once', () => {
    const { w, laws } = watched({}, (w) => {
      boot(w);
      emptyRoom(w);
      w.exec({ t: 'relay' });
      w.exec({ t: 'relayCrash' });
      w.exec({ t: 'connect' });
      hop(w);
      flush(w);
      hop(w);
      flush(w);
    });
    expect(outsOf(w, 'c1@1')).toEqual(['admitted(lost)', 'admitted']);
    expect(verdictOf(w, 'c1@1')).toEqual(['acked']);
    expect(seedRecs(w)).toEqual(['c1@1[][]']);
    expect(laws).toEqual([]);
  });

  it("S9: a rival (the peer) fills the room while the seed is taken, and the relay crashes before the rival's admission is durable: no seed is told it lost, the room is empty again and the seed creates it", () => {
    const script = (w: World) => {
      boot(w);
      emptyRoom(w);
      w.exec({ t: 'peer', path: 'p', bump: false });
      w.exec({ t: 'relay' });
      w.exec({ t: 'deliver' });
      flush(w);
      w.exec({ t: 'relayCrash' });
      w.exec({ t: 'connect' });
      hop(w);
      flush(w);
      hop(w);
      flush(w);
    };
    const { w, laws } = watched({}, script);
    expect(outsOf(w, 'c1@1')).toEqual(['seeded(lost)', 'admitted']);
    expect(verdictOf(w, 'c1@1')).toEqual(['acked']);
    expect(
      w.arrivals.filter((x) => x.d.t === 'refused' && x.d.reason === 'seeded'),
    ).toEqual([]);
    expect(laws).toEqual([]);
    const at = watched({ mutant: 'relaySeededAtOnce' }, script);
    expect(verdictOf(at.w, 'c1@1')).toEqual(['seeded']);
    expect(at.laws).toContain('seedRelay');
  });

  it('S14: a live seed carrying a conflict (the room found empty before the refusal debt snapshot came), a crash before its acknowledgement: the conflict stays hidden through the reboot, and closes as subsumed when the receipts name the seed', () => {
    let hidden: string[][] = [];
    const script = (w: World) => {
      liveConflict(w);
      hidden.push(w.client.conflicts());
      emptyRoom(w);
      hidden.push(w.client.conflicts());
      w.exec({ t: 'relay' });
      w.exec({ t: 'crash', inflightLands: true });
      w.exec({ t: 'load' });
      w.exec({ t: 'read' });
      flush(w);
      hidden.push(w.client.conflicts());
      w.exec({ t: 'connect' });
      hop(w);
      flush(w);
      hop(w);
      flush(w);
      hidden.push(w.client.conflicts());
    };
    const { w, laws } = watched({}, script);
    expect(hidden).toEqual([['c1@1'], [], [], []]);
    expect(seedRecs(w)).toEqual(['c1@2[][c1@1]']);
    expect(verdictOf(w, 'c1@1')).toEqual(['epoch-bump', 'subsumed']);
    // a subsumed conflict has no entry: it leaves conflicts()
    expect(reportsOf(w, 'c1@1')).toEqual([]);
    expect(laws).toEqual([]);
    expect(watched({ mutant: 'subsumedListed' }, script).laws).toContain(
      'unstoredExact',
    );
    hidden = [];
    expect(
      watched({ mutant: 'carriedConflictOffered' }, script).laws,
    ).toContain('seedOffered');
    hidden = [];
    expect(watched({ mutant: 'subsumedSkipped' }, script).laws).toContain(
      'seedGroup',
    );
  });

  it('S13: a room whose first envelope was refused (sequence above the base row, still empty): the welcome says empty and the seed creates the room', () => {
    const { w, laws } = watched({}, (w) => {
      boot(w);
      disconnect(w);
      w.exec({ t: 'lineage', empty: true });
      const g = w.relay.gen;
      const link = w.open(99);
      w.hand(link, {
        t: 'env',
        w: {
          o: 'zz',
          v: 1,
          path: 'p',
          bump: false,
          epoch: 0,
          cites: ['zz@9'],
          inst: g.inst,
          lineage: g.lineage,
          index: g.index,
          content: 'zz',
          schemaOk: true,
        },
        inst: g.inst,
        lineage: g.lineage,
        index: g.index,
      });
      w.exec({ t: 'relay' });
      w.close(link);
      w.exec({ t: 'connect' });
      hop(w);
      flush(w);
      hop(w);
      flush(w);
    });
    expect(w.relay.received.find((r) => r.env.o === 'zz')?.out).toBe(
      'citation',
    );
    const first = w.relay.welcomes.find(
      (x) => x.msg.gen.lineage === w.relay.gen.lineage,
    )?.msg;
    // the checkpoint's sequence number (2) kept, one spent by the restore row, one by the refusal
    expect([first?.empty, first?.seq]).toEqual([true, 4]);
    expect(outsOf(w, 'c1@1')).toEqual(['admitted']);
    expect(laws).toEqual([]);
  });

  it('S3 (structure only; values are abstract): a seed carrying an offline write is admitted, and after a replay cut and a reconnect the carried write is never sent on its own, so its content cannot be applied twice', () => {
    const script = (w: World) => {
      seedWithDependent(w, 'q');
      hop(w);
      flush(w);
      w.exec({ t: 'cut', policy: 'replay' });
      disconnect(w);
      w.exec({ t: 'connect' });
      hop(w);
      flush(w);
      hop(w);
      flush(w);
    };
    const { w, laws } = watched({}, script);
    expect(outsOf(w, 'c1@2')).toEqual(['admitted']);
    expect(outsOf(w, 'c1@1')).toEqual([]);
    expect(outsOf(w, 'c1@3')).toEqual(['admitted']);
    expect(laws).toEqual([]);
    // while the room is known empty nothing but the seed leaves, so the variant shows where a seed is
    // contested: a peer fills the room before the seed arrives and the reconnect's welcome is not empty
    const contested = (x: World) => {
      seedWithDependent(x, 'q');
      disconnect(x);
      x.exec({ t: 'peer', path: 'p', bump: false });
      x.settle();
    };
    expect(watched({}, contested).laws).toEqual([]);
    const sent = watched({ mutant: 'carriedSent' }, contested);
    expect(outsOf(sent.w, 'c1@1')).toContain('admitted');
    expect(sent.laws).toContain('seedParks');
  });

  it("a dependent waits for its seed's acked on storage, not for the echo: taken echo, unstored acked, a release sends nothing behind the seed", () => {
    const script = (w: World) => {
      seedWithDependent(w);
      w.exec({ t: 'relay' });
      w.exec({ t: 'persist', n: 9 });
      w.exec({ t: 'out' });
      w.exec({ t: 'deliver' });
      w.exec({ t: 'release' });
      flush(w);
      hop(w);
      flush(w);
    };
    const { w, laws } = watched({}, script);
    expect(outsOf(w, 'c1@3')).toEqual(['admitted']);
    expect(laws).toEqual([]);
    expect(
      watched({ mutant: 'dependentsBeforeAckStored' }, script).laws,
    ).toContain('seedParks');
  });

  it('a seed met by a welcome of another instance that is not empty, with no receipt for it, is fenced: its carried entry and its dependent are discarded and reported, and the seed is never admitted', () => {
    const script = (w: World) => {
      seedWithDependent(w);
      disconnect(w);
      w.exec({ t: 'peer', path: 'p', bump: false });
      w.exec({ t: 'cut', policy: 'replay' });
      w.exec({ t: 'connect' });
      hop(w);
      flush(w);
      hop(w);
      flush(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(verdictOf(w, 'c1@2')).toEqual(['fenced']);
    expect(['c1@1', 'c1@3'].map((k) => reportsOf(w, k))).toEqual([
      ['discarded'],
      ['discarded'],
    ]);
    expect(['c1@1', 'c1@2', 'c1@3'].flatMap((k) => outsOf(w, k))).toEqual([]);
    expect(laws).toEqual([]);
    expect(watched({ mutant: 'fencedKeepsSeed' }, script).laws).toContain(
      'seedAtInstall',
    );
  });

  it("a refused write whose effect is still in the store when the room turns out empty (its debt snapshot not yet answered) is carried by the seed (the review's K16)", () => {
    const script = (w: World) => {
      boot(w);
      badWrite(w);
      flush(w);
      w.exec({ t: 'relay' });
      w.exec({ t: 'out' });
      w.exec({ t: 'deliver' });
      flush(w);
      emptyRoom(w);
      hop(w);
      flush(w);
      hop(w);
      flush(w);
      flush(w);
      w.settle();
    };
    const { w, laws } = watched(DEFENSE, script);
    // the seed carried the refused write's effect, so its acknowledgement subsumes it
    expect(verdictOf(w, 'c1@1')).toEqual(['schema', 'subsumed']);
    expect(seedRecs(w)).toEqual(['c1@2[][c1@1]']);
    expect(laws).toEqual([]);
    expect(
      watched({ ...DEFENSE, mutant: 'emptyWelcomeNothingCarried' }, script)
        .laws,
    ).toContain('seedCarries');
  });
});

describe('MODEL journaled client: a seed the host refuses stays pending, pinned', () => {
  it('R1: a live conflict carried by a seed the host refuses: the debt answer is the same empty instance, so the seed goes again and creates the room; the conflict is never offered and closes as subsumed; nothing is reported discarded', () => {
    const seen: string[][] = [];
    const script = (w: World) => {
      liveConflict(w);
      emptyThenHostRefuses(w);
      seen.push(w.client.conflicts());
      hop(w);
      flush(w);
      seen.push(w.client.conflicts());
      flush(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(seen).toEqual([[], []]);
    expect(seedRecs(w)).toEqual(['c1@2[][c1@1]']);
    expect(outsOf(w, 'c1@2')).toEqual(['compacting', 'admitted']);
    expect(verdictOf(w, 'c1@1')).toEqual(['epoch-bump', 'subsumed']);
    expect(reportsOf(w, 'c1@1')).toEqual([]);
    expect(reportsOf(w, 'c1@2')).toEqual([]);
    expect(storedKinds(w, 'c1@1')).not.toContain('answered');
    expect(laws).toEqual([]);
    const old = watched(OLD_RULE, script);
    expect(verdictOf(old.w, 'c1@2')).toEqual(['compacting']);
    expect(old.laws).toContain('verdictTruth');
    const atOnce = watched({ mutant: 'hostRefusedSeedResentAtOnce' }, script);
    expect(atOnce.laws).toContain('handoffOnce');
  });

  it('R1b: a reauthor of the hidden conflict after the debt answer installed, while the host-refused seed is pending again, is ignored; the seed is admitted and the content enters the room once', () => {
    const script = (w: World) => {
      liveConflict(w);
      emptyThenHostRefuses(w);
      w.exec({ t: 'relay' });
      w.exec({ t: 'persist', n: 9 });
      w.exec({ t: 'out' });
      w.exec({ t: 'deliver' });
      flush(w);
      w.exec({ t: 'answer', pick: 0, how: 'reauthor', stored: true });
      flush(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(w.unoffered.map((u) => u.key)).toEqual(['c1@1']);
    expect(storedKinds(w, 'c1@1')).not.toContain('answered');
    expect(verdictOf(w, 'c1@1')).toEqual(['epoch-bump', 'subsumed']);
    expect(ownReceived(w).map((r) => `${writeKey(r.env)}:${r.out}`)).toEqual([
      'c1@1:epoch-bump',
      'c1@2:compacting',
      'c1@2:admitted',
    ]);
    expect(laws).toEqual([]);
    expect(watched(OLD_RULE, script).laws).toContain('verdictTruth');
  });

  it('R18: a discard of the hidden conflict while the host-refused seed is pending is ignored: no answer is stored and the content that enters the room is not a discarded one', () => {
    const script = (w: World) => {
      liveConflict(w);
      emptyThenHostRefuses(w);
      w.exec({ t: 'answer', pick: 0, how: 'discard', stored: true });
      flush(w);
      flush(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(w.unoffered.map((u) => u.key)).toEqual(['c1@1']);
    expect(storedKinds(w, 'c1@1')).not.toContain('answered');
    expect(verdictOf(w, 'c1@1')).toEqual(['epoch-bump', 'subsumed']);
    expect(laws).toEqual([]);
    const old = watched(OLD_RULE, script);
    expect(storedKinds(old.w, 'c1@1')).toContain('answered');
    // a consumer's discard() is outside the content law; the old rule is caught where it judges the seed
    expect(old.laws).toEqual(
      expect.arrayContaining(['seedCarries', 'verdictTruth']),
    );
  });

  it('R15: the host refuses the same seed twice in an empty room: it goes again after each debt answer and is admitted the third time; its carried entry and its dependents are acked, nothing is reported', () => {
    const script = (w: World) => {
      hostRefusedSeedThenWrite(w);
      w.exec({ t: 'relay' });
      w.exec({ t: 'persist', n: 9 });
      w.exec({ t: 'out' });
      w.exec({ t: 'deliver' });
      flush(w);
      w.exec({ t: 'compacting', on: true });
      w.exec({ t: 'relay' });
      w.exec({ t: 'compacting', on: false });
      w.exec({ t: 'deliver' });
      put(w, 'p');
      flush(w);
      flush(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(seedRecs(w)).toEqual(['c1@2[c1@1][]']);
    expect(outsOf(w, 'c1@2')).toEqual(['compacting', 'compacting', 'admitted']);
    expect(['c1@1', 'c1@3', 'c1@4'].map((k) => verdictOf(w, k))).toEqual([
      ['acked'],
      ['acked'],
      ['acked'],
    ]);
    expect(outsOf(w, 'c1@1')).toEqual([]);
    expect(w.app.listed).toEqual([]);
    expect(laws).toEqual([]);
    const old = watched(OLD_RULE, script);
    expect(discardReports(old.w)).toEqual(['c1@1', 'c1@3']);
    expect(old.laws).toContain('contentDiscarded');
  });

  it('the old D1 shape: after a host refusal the write made meanwhile is a dependent of the still pending seed; the seed goes again after the debt answer, its carried entry is acked with it and the dependent follows; nothing is reported discarded', () => {
    const script = (w: World) => {
      hostRefusedSeedThenWrite(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(seedRecs(w)).toEqual(['c1@2[c1@1][]']);
    expect(outsOf(w, 'c1@2')).toEqual(['compacting', 'admitted']);
    expect(outsOf(w, 'c1@1')).toEqual([]);
    expect(outsOf(w, 'c1@3')).toEqual(['admitted']);
    expect(discardReports(w)).toEqual([]);
    expect(laws).toEqual([]);
    const old = watched(OLD_RULE, script);
    expect(discardReports(old.w)).toEqual(['c1@1']);
    expect(old.laws).toContain('contentDiscarded');
  });

  it('a host-refused seed whose room is evicted before the debt answer: the next welcome is a new empty lineage, so a new seed supersedes it and carries its conflict, still hidden, subsumed when it is admitted', () => {
    const { w, laws } = watched({}, (w) => {
      liveConflict(w);
      emptyThenHostRefuses(w);
      disconnect(w);
      w.exec({ t: 'evict' });
      w.exec({ t: 'connect' });
      w.settle();
    });
    expect(seedRecs(w)).toEqual(['c1@2[][c1@1]', 'c1@3[][c1@1]']);
    expect(verdictOf(w, 'c1@2')).toEqual(['superseded']);
    expect(verdictOf(w, 'c1@1')).toEqual(['epoch-bump', 'subsumed']);
    expect(outsOf(w, 'c1@3')).toEqual(['admitted']);
    expect(laws).toEqual([]);
  });

  it('a host-refused seed met by a welcome of another instance that is not empty is fenced: what it carries and its dependent are discarded and reported, and the fencing snapshot removed their content', () => {
    const { w, laws } = watched({}, (w) => {
      hostRefusedSeedThenWrite(w);
      disconnect(w);
      w.exec({ t: 'peer', path: 'p', bump: false });
      w.exec({ t: 'cut', policy: 'replay' });
      w.exec({ t: 'connect' });
      w.settle();
    });
    expect(verdictOf(w, 'c1@2')).toEqual(['fenced']);
    expect(discardReports(w)).toEqual(['c1@1', 'c1@3']);
    expect(['c1@1', 'c1@2', 'c1@3'].flatMap((k) => outsOf(w, k))).toEqual([
      'compacting',
    ]);
    expect(laws).toEqual([]);
  });
});

describe('MODEL journaled client: an empty snapshot removes no refused effect, pinned', () => {
  it("a conflict carried by a seed that heard 'seeded', then a new empty lineage before the debt snapshot: the new seed carries it again (its effect is still in the store; the lost seed itself is no refused effect), it is hidden and subsumed, and its content enters the room once", () => {
    const seen: string[][] = [];
    const script = (w: World) => {
      seededConflictThenEmpty(w);
      seen.push(w.client.conflicts());
      w.exec({ t: 'answer', pick: 0, how: 'reauthor', stored: true });
      flush(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(seen).toEqual([[]]);
    expect(seedRecs(w)).toEqual(['c1@2[][c1@1]', 'c1@3[][c1@1]']);
    expect(verdictOf(w, 'c1@2')).toEqual(['seeded']);
    expect(verdictOf(w, 'c1@1')).toEqual(['epoch-bump', 'subsumed']);
    expect(outsOf(w, 'c1@3')).toEqual(['admitted']);
    expect(storedKinds(w, 'c1@1')).not.toContain('answered');
    expect(laws).toEqual([]);
    // the rule for a lost seed sends its conflicts to the next seed directly, so on this schedule the old reading changes
    // only the refused effects it keeps
    const old = watched({ mutant: 'emptySnapshotRemovesRefused' }, script);
    expect(old.laws).toContain('refusedInStore');
  });
});

describe('MODEL journaled client: a room known to be empty, receipts first, hiding from submission, pinned', () => {
  it("D1: after a seed hears 'seeded', its carried entry and a write made before the snapshot installs are parked; the next installing welcome is a new empty lineage's, so a new seed carries both and creates the room, and nothing is reported", () => {
    const script = (w: World) => {
      seededThenWrite(w);
      w.exec({ t: 'lineage', empty: true });
      w.exec({ t: 'connect' });
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(outsOf(w, 'c1@2')).toEqual(['seeded']);
    expect(outsOf(w, 'c1@3')).toEqual([]);
    expect(seedRecs(w)).toEqual(['c1@2[c1@1][]', 'c1@4[c1@1,c1@3][]']);
    expect(outsOf(w, 'c1@4')).toEqual(['admitted']);
    expect(['c1@1', 'c1@3'].map((k) => verdictOf(w, k))).toEqual([
      ['acked'],
      ['acked'],
    ]);
    expect(w.app.listed).toEqual([]);
    expect(laws).toEqual([]);
    const sent = watched({ mutant: 'parkedWritesSent' }, script);
    expect(sent.laws).toContain('seedOnlyIntoEmpty');
    const old = watched({ mutant: 'seededDiscardsAtDrop' }, script);
    expect(reportsOf(old.w, 'c1@1')).toEqual(['discarded']);
    expect(old.laws).toEqual(
      expect.arrayContaining(['contentDiscarded', 'seedGroup']),
    );
  });

  it('D1, the next welcome not empty: the write made after the loss is parked with the lost seed, so the debt answer of the room the peer filled discards it with a report; it is never sent', () => {
    const script = (w: World) => {
      seededThenWrite(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(seedRecs(w)).toEqual(['c1@2[c1@1][]']);
    expect(outsOf(w, 'c1@3')).toEqual([]);
    expect(verdictOf(w, 'c1@3')).toEqual(['discarded']);
    expect(['c1@1', 'c1@3'].map((k) => reportsOf(w, k))).toEqual([
      ['discarded'],
      ['discarded'],
    ]);
    expect(laws).toEqual([]);
    const sent = watched({ mutant: 'parkedWritesSent' }, script);
    expect(sent.laws).toContain('seedOnlyIntoEmpty');
    // the window ending at the seed's judgement: the room known to be empty parks the write until the snapshot,
    // which then releases it as an ordinary pending write (the old rule); it was minted under the lost seed's root
    // set, which cites nothing (a seed is the root's register), so the relay admits it
    const old = watched({ mutant: 'lostSeedWindowSent' }, script);
    expect(citesOf(old.w, 'c1@3')).toEqual([]);
    expect(outsOf(old.w, 'c1@3')).toEqual(['admitted']);
    expect(old.laws).toEqual(['durableIsFold', 'lostSeedParking', 'seedGroup']);
  });

  it('D1c: the D1 shape with the connection lost after the new seed was handed over: the parked write was never sent on its own, so no reconnect can find it admitted and report it discarded', () => {
    const { w, laws } = watched({}, (w) => {
      seededThenEmptyAgain(w);
      flush(w);
      disconnect(w);
      w.settle();
    });
    expect(outsOf(w, 'c1@3')).toEqual([]);
    expect(outsOf(w, 'c1@4')).toEqual(['admitted']);
    expect(verdictOf(w, 'c1@3')).toEqual(['acked']);
    expect(reportsOf(w, 'c1@3')).toEqual([]);
    expect(laws).toEqual([]);
  });

  it("receipts first: a carried write whose copy created the room is named by the reconnect's receipts and acked before the contested seed hears seeded, so it is never judged by the seed's loss", () => {
    const script = (w: World) => {
      carriedCopyAdmitted(w);
      w.exec({ t: 'relay' });
      disconnect(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(seedRecs(w)).toEqual(['c1@2[c1@1][]']);
    expect(outsOf(w, 'c1@1')).toEqual(['admitted']);
    expect(verdictOf(w, 'c1@1')).toEqual(['acked']);
    expect(verdictOf(w, 'c1@2')).toEqual(['seeded']);
    expect(reportsOf(w, 'c1@1')).toEqual([]);
    expect(laws).toEqual(['handedThroughWorld']);
    const skip = watched({ mutant: 'receiptsSkipParked' }, script);
    expect(verdictOf(skip.w, 'c1@1')).toEqual(['discarded']);
    expect(reportsOf(skip.w, 'c1@1')).toEqual(['discarded']);
    expect(skip.laws).toEqual(
      expect.arrayContaining(['installWhole', 'verdictTruth']),
    );
  });

  it("a carried write whose copy created the room is acked on its own echo, and the seed's loss then judges nothing it carries", () => {
    const { w, laws } = watched({}, (w) => {
      carriedCopyAdmitted(w);
      w.exec({ t: 'relay' });
      w.settle();
    });
    expect(verdictOf(w, 'c1@1')).toEqual(['acked']);
    expect(verdictOf(w, 'c1@2')).toEqual(['seeded']);
    expect(reportsOf(w, 'c1@1')).toEqual([]);
    expect(laws).toEqual(['handedThroughWorld']);
  });

  it('receipts first on the fenced branch: a carried write whose copy created the room is named by the receipts of a welcome of another instance; it is acked, the seed is fenced and nothing it carries is discarded', () => {
    const script = (w: World) => {
      carriedCopyAdmitted(w);
      disconnect(w);
      w.exec({ t: 'cut', policy: 'replay' });
      w.exec({ t: 'connect' });
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(outsOf(w, 'c1@1')).toEqual(['admitted']);
    expect(outsOf(w, 'c1@2')).toEqual([]);
    expect(verdictOf(w, 'c1@1')).toEqual(['acked']);
    expect(verdictOf(w, 'c1@2')).toEqual(['fenced']);
    expect(reportsOf(w, 'c1@1')).toEqual([]);
    expect(laws).toEqual(['handedThroughWorld']);
    const skip = watched({ mutant: 'receiptsSkipParked' }, script);
    expect(verdictOf(skip.w, 'c1@1')).toEqual(['discarded']);
    expect(skip.laws).toContain('verdictTruth');
  });

  it('receipts first for a dependent, contested: a held edit made at a reboot (a dependent citing nothing) whose copy created the room is named by the receipts of a welcome of the same instance; it is acked there and the contested seed is left alone (its resend is lost with the connection; a cut then fences it, judging only its carried entry)', () => {
    const script = (w: World) => {
      dependentCopyAdmitted(w);
      w.exec({ t: 'connect' });
      w.exec({ t: 'relay' });
      w.exec({ t: 'persist', n: 9 });
      w.exec({ t: 'out' });
      w.exec({ t: 'deliver' });
      flush(w);
      disconnect(w);
      w.exec({ t: 'cut', policy: 'replay' });
      w.exec({ t: 'connect' });
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(seedRecs(w)).toEqual(['c1@2[c1@1][]']);
    expect(outsOf(w, 'c1@3')).toEqual(['admitted']);
    expect(outsOf(w, 'c1@2')).toEqual([]);
    expect(verdictOf(w, 'c1@3')).toEqual(['acked']);
    expect(verdictOf(w, 'c1@2')).toEqual(['fenced']);
    expect(discardReports(w)).toEqual(['c1@1']);
    expect(laws).toEqual(['handedThroughWorld']);
    const skip = watched({ mutant: 'receiptsSkipParked' }, script);
    expect(skip.laws).toContain('verdictTruth');
  });

  it('receipts first for a dependent, fenced: the same copy named by the receipts of a welcome of another instance; the dependent is acked, the seed fenced, only its carried entry discarded', () => {
    const script = (w: World) => {
      dependentCopyAdmitted(w);
      w.exec({ t: 'cut', policy: 'replay' });
      w.exec({ t: 'connect' });
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(outsOf(w, 'c1@3')).toEqual(['admitted']);
    expect(verdictOf(w, 'c1@3')).toEqual(['acked']);
    expect(verdictOf(w, 'c1@2')).toEqual(['fenced']);
    expect(discardReports(w)).toEqual(['c1@1']);
    expect(laws).toEqual(['handedThroughWorld']);
    const skip = watched({ mutant: 'receiptsSkipParked' }, script);
    expect(skip.laws).toContain('verdictTruth');
  });

  it('D6: a carried conflict is hidden from the moment the seed group is submitted: in the window before it lands conflicts() is empty, answers to it are ignored, and a waiter stays pending until the seed is admitted and the conflict subsumed', () => {
    const seen: string[][] = [];
    const script = (w: World) => {
      liveConflict(w);
      w.exec({ t: 'lineage', empty: true });
      w.exec({ t: 'connect' });
      w.exec({ t: 'relay' });
      w.exec({ t: 'persist', n: 9 });
      w.exec({ t: 'out' });
      w.exec({ t: 'deliver' });
      seen.push(w.client.conflicts());
      w.exec({ t: 'answer', pick: 0, how: 'reauthor', stored: true });
      w.exec({ t: 'answer', pick: 0, how: 'discard' });
      w.exec({ t: 'wait' });
      w.exec({ t: 'release' });
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(seen).toEqual([[]]);
    expect(w.unoffered.map((u) => u.key)).toEqual(['c1@1']);
    expect(storedKinds(w, 'c1@1')).not.toContain('answered');
    expect(verdictOf(w, 'c1@1')).toEqual(['epoch-bump', 'subsumed']);
    expect(w.waiters.map((x) => x.settled.status)).toEqual(['resolved']);
    expect(laws).toEqual([]);
    const early = watched({ mutant: 'conflictsHiddenFromDurable' }, script);
    expect(early.laws).toContain('seedOffered');
  });

  it('DN2: an offline write and a reconnect into the held instance mint no seed; a seed minted there is caught by its own law', () => {
    const script = (w: World) => {
      boot(w);
      disconnect(w);
      put(w, 'p');
      flush(w);
      w.exec({ t: 'connect' });
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(seedRecs(w)).toEqual([]);
    expect(outsOf(w, 'c1@1')).toEqual(['admitted']);
    expect(laws).toEqual([]);
    expect(
      watched({ mutant: 'seedOutsideEmptyInstall' }, script).laws,
    ).toContain('seedAtEmptyAdoption');
  });

  it("a 'seeded' answer leaves only once its own row is durable, not merely the admission that ended emptiness", () => {
    const script = (w: World) => {
      seedWithDependent(w);
      w.exec({ t: 'peer', path: 'p', bump: false });
      w.exec({ t: 'persist', n: 99 });
      w.exec({ t: 'relay' });
      w.exec({ t: 'out' });
      w.exec({ t: 'out' });
      w.exec({ t: 'deliver' });
      w.exec({ t: 'deliver' });
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(verdictOf(w, 'c1@2')).toEqual(['seeded']);
    expect(laws).toEqual([]);
    const early = watched({ mutant: 'relaySeededBeforeOwnRow' }, script);
    expect(verdictOf(early.w, 'c1@2')).toEqual(['seeded']);
    expect(early.laws).toEqual(['seedRelay']);
  });

  it("a relay whose seed admission does not end the room's emptiness: its welcomes say empty after an admission, caught from the oracle's own replay of the rows", () => {
    const script = (w: World) => {
      seedWithDependent(w);
      hop(w);
      flush(w);
      disconnect(w);
      w.exec({ t: 'connect' });
      hop(w);
      flush(w);
      hop(w);
      flush(w);
    };
    expect(watched({}, script).laws).toEqual([]);
    expect(watched({ mutant: 'relaySeedKeepsEmpty' }, script).laws).toContain(
      'seedRelay',
    );
  });
});

describe('MODEL journaled client: what a seed carried is discarded only by a lost seed AND a snapshot that is not empty, pinned', () => {
  it("K1: 'seeded' with a carried entry and a dependent, then a new empty lineage before the debt snapshot: nothing is judged but the seed, nothing is reported, the next seed carries both and they are acked with it", () => {
    const script = (w: World) => {
      seedWithDependent(w);
      seededArrives(w);
      newEmptyLineage(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(verdictOf(w, 'c1@2')).toEqual(['seeded']);
    expect(groupOfRec(w, 'c1@2', 'seeded')).toEqual(['c1@2:seeded']);
    expect(seedRecs(w)).toEqual(['c1@2[c1@1][]', 'c1@4[c1@1,c1@3][]']);
    expect(['c1@1', 'c1@3'].map((k) => verdictOf(w, k))).toEqual([
      ['acked'],
      ['acked'],
    ]);
    expect(outsOf(w, 'c1@4')).toEqual(['admitted']);
    expect(w.app.listed).toEqual([]);
    expect(laws).toEqual([]);
    const old = watched({ mutant: 'seededDiscardsAtDrop' }, script);
    expect(discardReports(old.w)).toEqual(['c1@1', 'c1@3']);
    expect(old.laws).toEqual(
      expect.arrayContaining(['contentDiscarded', 'seedGroup']),
    );
  });

  it("K2: 'seeded' with a carried conflict: it stays hidden (a discard() of it is not offered), a new empty lineage comes first, the next seed carries it and it closes as subsumed", () => {
    const seen: string[][] = [];
    const script = (w: World) => {
      liveConflict(w);
      emptyRoom(w);
      seededArrives(w);
      seen.push(w.client.conflicts());
      w.exec({ t: 'answer', pick: 0, how: 'discard' });
      flush(w);
      newEmptyLineage(w);
      seen.push(w.client.conflicts());
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(seen).toEqual([[], []]);
    expect(storedKinds(w, 'c1@1')).not.toContain('answered');
    expect(seedRecs(w)).toEqual(['c1@2[][c1@1]', 'c1@3[][c1@1]']);
    expect(verdictOf(w, 'c1@1')).toEqual(['epoch-bump', 'subsumed']);
    expect(laws).toEqual([]);
    for (const mutant of [
      'seededDiscardsAtDrop',
      'lostConflictsOffered',
    ] as const) {
      seen.length = 0;
      const bad = watched({ mutant }, script);
      expect(storedKinds(bad.w, 'c1@1')).toContain('answered');
      // a consumer's discard() is outside the content law: the conflict offered while a seed holds it is
      expect(bad.laws).toEqual(
        expect.arrayContaining(['contentHidden', 'seedOffered']),
      );
    }
  });

  it("K3 (review r3 A3b): host refusal, a peer fills the room, the contested debt answer replaces the store, the resend hears 'seeded': the carried entry is discarded at the drop, the conflict offered; a new empty lineage then: the next seed holds and lists neither, and nothing enters twice", () => {
    const script = (w: World) => {
      liveConflict(w);
      disconnect(w);
      put(w, 'q');
      flush(w);
      emptyRoom(w);
      w.exec({ t: 'compacting', on: true });
      w.exec({ t: 'relay' });
      w.exec({ t: 'compacting', on: false });
      w.exec({ t: 'deliver' });
      flush(w);
      w.exec({ t: 'peer', path: 'p', bump: false });
      w.exec({ t: 'persist', n: 9 });
      hop(w);
      flush(w);
      flush(w);
      oneRound(w);
      newEmptyLineage(w);
      flush(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(seedRecs(w)).toEqual(['c1@3[c1@2][c1@1]', 'c1@4[][]']);
    expect(verdictOf(w, 'c1@3')).toEqual(['seeded']);
    expect(groupOfRec(w, 'c1@3', 'seeded')).toEqual([
      'c1@3:seeded',
      'c1@2:discarded',
    ]);
    expect(reportsOf(w, 'c1@2')).toEqual(['discarded']);
    expect(storedKinds(w, 'c1@1')).toContain('answered');
    expect(laws).toEqual([]);
    const old = watched({ mutant: 'seededDiscardsAtDrop' }, script);
    expect(seedRecs(old.w)).toEqual(['c1@3[c1@2][c1@1]', 'c1@4[][c1@3]']);
    expect(old.laws).toEqual(
      expect.arrayContaining(['refusedInStore', 'seedCarries']),
    );
  });

  it('K3 (review r3 A3c): the same with a reauthor of the offered conflict right after the next seed is minted: the reauthor is a dependent of that seed and its content enters the new room once', () => {
    const { w, laws } = watched({}, (w) => {
      liveConflict(w);
      disconnect(w);
      put(w, 'q');
      flush(w);
      emptyRoom(w);
      w.exec({ t: 'compacting', on: true });
      w.exec({ t: 'relay' });
      w.exec({ t: 'compacting', on: false });
      w.exec({ t: 'deliver' });
      flush(w);
      w.exec({ t: 'peer', path: 'p', bump: false });
      w.exec({ t: 'persist', n: 9 });
      hop(w);
      flush(w);
      flush(w);
      oneRound(w);
      newEmptyLineage(w);
      w.exec({ t: 'answer', pick: 0, how: 'reauthor' });
      flush(w);
      w.settle();
    });
    expect(seedRecs(w)).toEqual(['c1@3[c1@2][c1@1]', 'c1@4[][]']);
    expect(w.asked.map((a) => `${a.key}:${a.how}`)).toEqual(['c1@1:reauthor']);
    expect(outsOf(w, 'c1@4')).toEqual(['admitted']);
    expect(outsOf(w, 'c1@5')).toEqual(['admitted']);
    expect(laws).toEqual([]);
  });

  it("case 1: 'seeded', then the snapshot it owes (not empty): the drop judges the seed alone and reports nothing; the install of that snapshot discards and reports the carried entry and the dependent in its own group", () => {
    let atDrop: string[] = [];
    const { w, laws } = watched({}, (w) => {
      seedWithDependent(w);
      seededArrives(w);
      atDrop = w.app.listed.map((d) => d.key);
      w.settle();
    });
    expect(atDrop).toEqual([]);
    expect(groupOfRec(w, 'c1@2', 'seeded')).toEqual(['c1@2:seeded']);
    expect(groupOfRec(w, 'c1@1', 'discarded')).toEqual([
      'adopted',
      'c1@1:discarded',
      'c1@3:discarded',
    ]);
    expect(discardReports(w)).toEqual(['c1@1', 'c1@3']);
    // listed at the step the install group lands, the second of the two events that decide a lost seed
    const landedAt = w.storage.history.find((b) =>
      b.recs.some(
        (r) =>
          r.k === 'judged' && r.key === 'c1@1' && r.verdict === 'discarded',
      ),
    )?.step;
    expect(w.app.listed.map((d) => [d.key, d.step === landedAt])).toEqual([
      ['c1@1', true],
      ['c1@3', true],
    ]);
    expect(laws).toEqual([]);
  });

  it("case 3: contested (a snapshot of the same instance that is not empty replaced the store), then 'seeded': the carried entry is discarded and reported at the drop", () => {
    const script = (w: World) => {
      contestedAfterHostRefusal(w);
      oneRound(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(outsOf(w, 'c1@2')).toEqual(['compacting', 'seeded']);
    expect(groupOfRec(w, 'c1@2', 'seeded')).toEqual([
      'c1@2:seeded',
      'c1@1:discarded',
    ]);
    expect(discardReports(w)).toEqual(['c1@1']);
    expect(laws).toEqual([]);
    const replays = watched({ mutant: 'contestedReplaysParked' }, script);
    expect(groupOfRec(replays.w, 'c1@2', 'seeded')).toEqual(['c1@2:seeded']);
    expect(replays.laws).toContain('seedGroup');
  });

  it("contested, then a write, then 'seeded': then a write (a dependent made after the store was replaced, so its content IS in the store), then 'seeded', then a new empty lineage: only the carried entry the snapshot removed is discarded at the drop; the dependent is carried by the next seed", () => {
    const script = (w: World) => {
      contestedAfterHostRefusal(w);
      put(w, 'q');
      flush(w);
      oneRound(w);
      newEmptyLineage(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(groupOfRec(w, 'c1@2', 'seeded')).toEqual([
      'c1@2:seeded',
      'c1@1:discarded',
    ]);
    expect(seedRecs(w)).toEqual(['c1@2[c1@1][]', 'c1@4[c1@3][]']);
    expect(verdictOf(w, 'c1@3')).toEqual(['acked']);
    expect(discardReports(w)).toEqual(['c1@1']);
    expect(laws).toEqual([]);
    const literal = watched({ mutant: 'discardAllAtContestedDrop' }, script);
    expect(discardReports(literal.w)).toEqual(['c1@1', 'c1@3']);
    expect(literal.laws).toContain('contentDiscarded');
  });

  it('contested, then superseded: the room is replaced by a new empty lineage while the seed is still pending: the new seed supersedes it and neither holds nor lists the entry the snapshot removed, which is discarded (it cannot continue into another lineage) and reported', () => {
    const script = (w: World) => {
      contestedAfterHostRefusal(w);
      newEmptyLineage(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(verdictOf(w, 'c1@2')).toEqual(['superseded']);
    expect(seedRecs(w)).toEqual(['c1@2[c1@1][]', 'c1@3[][]']);
    expect(verdictOf(w, 'c1@1')).toEqual(['discarded']);
    expect(discardReports(w)).toEqual(['c1@1']);
    expect(laws).toEqual([]);
    const carries = watched({ mutant: 'supersededCarriesReplaced' }, script);
    expect(seedRecs(carries.w)).toEqual(['c1@2[c1@1][]', 'c1@3[c1@1][]']);
    expect(carries.laws).toEqual(
      expect.arrayContaining(['contentCarried', 'seedCarries']),
    );
  });

  it('contested, then superseded, with a carried conflict (the default sweep seed 807738): the superseding seed does not inherit the conflict whose effect the contested snapshot removed; it is offered at that install, its reauthor is admitted once, and nothing is subsumed', () => {
    const seen: string[][] = [];
    const script = (w: World) => {
      liveConflict(w);
      contestedTail(w);
      seen.push(w.client.conflicts());
      newEmptyLineage(w);
      seen.push(w.client.conflicts());
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(seen).toEqual([[], ['c1@1']]);
    expect(seedRecs(w)).toEqual(['c1@2[][c1@1]', 'c1@3[][]']);
    expect(verdictOf(w, 'c1@2')).toEqual(['superseded']);
    // offered, hidden by the first seed, offered at the superseding install, then reauthored when the world settles
    expect(w.app.notices.map((n) => n.list)).toEqual([
      ['c1@1'],
      [],
      ['c1@1'],
      [],
    ]);
    expect(storedKinds(w, 'c1@1')).toEqual(['judged', 'answered']);
    expect(verdictOf(w, 'c1@1')).toEqual(['epoch-bump']);
    expect(outsOf(w, 'c1@4')).toEqual(['admitted']);
    expect(w.app.listed).toEqual([]);
    expect(laws).toEqual([]);
    const old = watched(
      { mutant: 'supersededInheritsReplacedConflicts' },
      script,
    );
    expect(seedRecs(old.w)).toEqual(['c1@2[][c1@1]', 'c1@3[][c1@1]']);
    expect(verdictOf(old.w, 'c1@1')).toEqual(['epoch-bump', 'subsumed']);
    expect(old.laws).toEqual(['contentSubsumed', 'seedCarries']);
  });

  it('the reboot twin: contested with a carried conflict, a reboot, then the empty welcome of a new lineage: the conflict stays hidden until that install, is offered there, its reauthor is admitted once, and nothing is subsumed', () => {
    const seen: string[][] = [];
    const script = (w: World) => {
      liveConflict(w);
      contestedTail(w);
      crash(w);
      w.exec({ t: 'lineage', empty: true });
      w.exec({ t: 'load' });
      w.exec({ t: 'read' });
      flush(w);
      seen.push(w.client.conflicts());
      w.exec({ t: 'connect' });
      hop(w);
      flush(w);
      seen.push(w.client.conflicts());
      w.settle();
    };
    const { w, laws } = watched({}, script);
    // the stored records hold the pending seed and the conflict it carries, so the rebooted client hides it until
    // its first install; that install supersedes the seed, and a seed minted after a reboot carries no conflict, so
    // it is offered there: the same outcome as without the reboot (the replacement itself is not remembered and need
    // not be)
    expect(seen).toEqual([[], ['c1@1']]);
    expect(seedRecs(w)).toEqual(['c1@2[][c1@1]', 'c1@3[][]']);
    expect(verdictOf(w, 'c1@2')).toEqual(['superseded']);
    expect(w.app.notices.map((n) => [n.boot, n.list])).toEqual([
      [1, ['c1@1']],
      [1, []],
      [2, ['c1@1']],
      [2, []],
    ]);
    expect(storedKinds(w, 'c1@1')).toEqual(['judged', 'answered']);
    expect(outsOf(w, 'c1@4')).toEqual(['admitted']);
    expect(w.app.listed).toEqual([]);
    expect(laws).toEqual([]);
  });

  it("'seeded', a reboot, then a new empty lineage: the reboot's seed carries what the lost seed parked; nothing is reported", () => {
    const { w, laws } = watched({}, (w) => {
      seedWithDependent(w);
      seededArrives(w);
      crash(w);
      w.exec({ t: 'lineage', empty: true });
      boot(w);
      w.settle();
    });
    expect(seedRecs(w)).toEqual(['c1@2[c1@1][]', 'c1@4[c1@1,c1@3][]']);
    expect(['c1@1', 'c1@3'].map((k) => verdictOf(w, k))).toEqual([
      ['acked'],
      ['acked'],
    ]);
    expect(w.app.listed).toEqual([]);
    expect(laws).toEqual([]);
  });

  it("'seeded', a reboot, then the reboot's first welcome is a snapshot that is not empty: its install discards and reports what the lost seed parked", () => {
    const { w, laws } = watched({}, (w) => {
      seedWithDependent(w);
      seededArrives(w);
      crash(w);
      boot(w);
      w.settle();
    });
    expect(seedRecs(w)).toEqual(['c1@2[c1@1][]']);
    expect(groupOfRec(w, 'c1@1', 'discarded')).toEqual([
      'adopted',
      'c1@1:discarded',
      'c1@3:discarded',
    ]);
    expect(discardReports(w)).toEqual(['c1@1', 'c1@3']);
    expect(laws).toEqual([]);
  });

  it("a conflict carried by a seed lost to 'seeded' stays hidden through a reboot until the first install, which offers it (a seed minted after a reboot carries no conflict)", () => {
    const seen: string[][] = [];
    const script = (w: World) => {
      liveConflict(w);
      emptyRoom(w);
      seededArrives(w);
      seen.push(w.client.conflicts());
      crash(w);
      w.exec({ t: 'lineage', empty: true });
      w.exec({ t: 'load' });
      w.exec({ t: 'read' });
      flush(w);
      seen.push(w.client.conflicts());
      w.exec({ t: 'connect' });
      hop(w);
      flush(w);
      seen.push(w.client.conflicts());
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(seen).toEqual([[], [], ['c1@1']]);
    expect(seedRecs(w)).toEqual(['c1@2[][c1@1]', 'c1@3[][]']);
    expect(laws).toEqual([]);
  });

  it("contested, a reboot, then 'seeded': the reboot's first welcome replaces the store again (the earlier boot's replacement does not survive the reboot), so the drop discards the carried entry", () => {
    const { w, laws } = watched({}, (w) => {
      contestedAfterHostRefusal(w);
      crash(w);
      boot(w);
      w.settle();
    });
    expect(outsOf(w, 'c1@2')).toEqual(['compacting', 'seeded']);
    expect(groupOfRec(w, 'c1@2', 'seeded')).toEqual([
      'c1@2:seeded',
      'c1@1:discarded',
    ]);
    expect(discardReports(w)).toEqual(['c1@1']);
    expect(laws).toEqual([]);
  });

  it('a conflict discard()ed while no seed holds it, then the room turns out empty before any snapshot: the next seed lists it and holds its content, which enters the new room (discard() answers the conflict and does not edit the store; nothing was reported discarded)', () => {
    const { w, laws } = watched({}, (w) => {
      liveConflict(w);
      w.exec({ t: 'answer', pick: 0, how: 'discard' });
      flush(w);
      emptyRoom(w);
      w.settle();
    });
    expect(storedKinds(w, 'c1@1')).toContain('answered');
    expect(seedRecs(w)).toEqual(['c1@2[][c1@1]']);
    expect(outsOf(w, 'c1@2')).toEqual(['admitted']);
    expect(contentOf(w).rooms.has(`${w.relay.gen.lineage}|c1@1#1`)).toBe(true);
    expect(discardReports(w)).toEqual([]);
    expect(laws).toEqual([]);
  });

  it("H9: 'seeded' with a carried conflict, an unprompted cut (a snapshot that is not empty) before the owed hello's answer, then a new empty lineage: the cut removes the refused effect and offers the conflict once, the debt stays open; the next seed neither lists nor hides it, and it is never closed subsumed", () => {
    const seen: string[][] = [];
    const atCut: { refused: string[]; ready: boolean }[] = [];
    const script = (w: World) => {
      liveConflict(w);
      emptyRoom(w);
      seededArrives(w);
      seen.push(w.client.conflicts());
      w.exec({ t: 'cut', policy: 'replay' });
      w.exec({ t: 'persist', n: 9 });
      w.exec({ t: 'out' });
      w.exec({ t: 'deliver' });
      flush(w);
      w.exec({ t: 'deliver' });
      flush(w);
      seen.push(w.client.conflicts());
      atCut.push({
        refused: w.client.refusedInStore(),
        ready: w.client.ready(),
      });
      newEmptyLineage(w);
      seen.push(w.client.conflicts());
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(seen).toEqual([[], ['c1@1'], ['c1@1']]);
    expect(atCut).toEqual([{ refused: [], ready: false }]);
    expect(seedRecs(w)).toEqual(['c1@2[][c1@1]', 'c1@3[][]']);
    // offered at the start, hidden by the first seed, offered once by the cut, then answered when the world settles
    // (its reauthor is admitted once); no later seed hides it and it is never closed subsumed
    expect(w.app.notices.map((n) => n.list)).toEqual([
      ['c1@1'],
      [],
      ['c1@1'],
      [],
    ]);
    expect(storedKinds(w, 'c1@1')).toEqual(['judged', 'answered']);
    expect(verdictOf(w, 'c1@1')).toEqual(['epoch-bump']);
    expect(outsOf(w, 'c1@4')).toEqual(['admitted']);
    expect(laws).toEqual([]);
    const old = watched({ mutant: 'onlyDebtAnswerRemovesRefused' }, script);
    expect(seedRecs(old.w)).toEqual(['c1@2[][c1@1]', 'c1@3[][c1@1]']);
    expect(verdictOf(old.w, 'c1@1')).toEqual(['epoch-bump', 'subsumed']);
    expect(old.laws).toEqual(
      expect.arrayContaining(['refusedInStore', 'seedCarries']),
    );
  });

  it('a host refusal of a copy of a seed already judged changes nothing (review r3 M04): the pending seed the host refused stays held and is not handed over again before the next welcome', () => {
    const script = (w: World) => {
      seedWithDependent(w);
      newEmptyLineage(w);
      w.exec({ t: 'compacting', on: true });
      w.exec({ t: 'relay' });
      w.exec({ t: 'deliver' });
      flush(w);
      copyOnWire(w, 'c1@2', true);
      w.exec({ t: 'compacting', on: true });
      w.exec({ t: 'relay' });
      w.exec({ t: 'deliver' });
      flush(w);
      w.exec({ t: 'compacting', on: false });
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(outsOf(w, 'c1@2')).toEqual(['compacting']);
    expect(
      handoffs(w)
        .filter((x) => writeKey(x.env) === 'c1@4')
        .map((x) => x.welcomesSeen),
    ).toEqual([1, 2]);
    expect(outsOf(w, 'c1@4')).toEqual(['compacting', 'admitted']);
    // the copy is no client send: the laws that read the relay's frames see it; handoffOnce holds. The drop names a
    // write that is no longer pending, so it changes nothing and is no refused effect
    expect(w.client.refusedInStore()).toEqual([]);
    expect(laws).toEqual([
      'connectionOrder',
      'eligibility',
      'handedThroughWorld',
      'mintOrder',
      'terminalStays',
    ]);
    // the old path raises a debt for it: a snapshot hello the wire owes nothing for
    const old = watched({ mutant: 'settledDropApplied' }, script);
    expect(old.laws).toEqual([
      'connectionOrder',
      'eligibility',
      'handedThroughWorld',
      'helloSince',
      'mintOrder',
      'oneHelloOutstanding',
      'terminalStays',
    ]);
  });

  it('an empty room is not evicted while its seeding client is still connected (review r3 R08)', () => {
    const script = (w: World) => {
      seedWithDependent(w);
      w.exec({ t: 'evict' });
      w.exec({ t: 'connect' });
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(w.relay.evictions).toEqual([]);
    expect(laws).toEqual([]);
    const bad = watched({ mutant: 'relayEvictsWithMembers' }, script);
    expect(bad.w.relay.evictions.length).toBe(1);
    expect(bad.laws).toContain('seedRelay');
  });
});

describe("MODEL journaled client: the stub relay's own laws on seeds, pinned", () => {
  it('a copy of an admitted seed answered in the same generation hears duplicate, not seeded: the duplicate step comes first', () => {
    const script = (w: World) => {
      seedWithDependent(w);
      w.exec({ t: 'relay' });
      copyOnWire(w, 'c1@2');
      w.exec({ t: 'relay' });
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(outsOf(w, 'c1@2')).toEqual(['admitted', 'duplicate']);
    // the copy is no client send: the send laws that read the relay's frames see it
    expect(laws).toEqual(['connectionOrder', 'handedThroughWorld']);
    const early = watched({ mutant: 'relaySeededBeforeDuplicate' }, script);
    expect(outsOf(early.w, 'c1@2')).toEqual(['admitted', 'seeded']);
    expect(early.laws).toContain('seedRelay');
  });

  it('a copy of a seed admitted before a cut, answered in the newer generation, hears duplicate from the receipts', () => {
    const script = (w: World) => {
      seedWithDependent(w);
      w.exec({ t: 'relay' });
      w.exec({ t: 'persist', n: 9 });
      w.exec({ t: 'cut', policy: 'replay' });
      copyOnWire(w, 'c1@2');
      w.exec({ t: 'relay' });
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(outsOf(w, 'c1@2')).toEqual(['admitted', 'duplicate']);
    // the copy is no client send (stamped into an instance the client has not adopted yet): the send laws that read
    // the relay's frames see it
    expect(laws).toEqual([
      'connectionOrder',
      'handedThroughWorld',
      'outputCommit',
    ]);
    // with the receipts skipped the copy meets the stamp gate from the cut, which answers before the seed test
    for (const [mutant, out] of [
      ['relaySeedResendSkipsReceipts', 'order'],
      ['relaySeededBeforeDuplicate', 'seeded'],
    ] as const) {
      const bad = watched({ mutant }, script);
      expect(outsOf(bad.w, 'c1@2')).toEqual(['admitted', out]);
      expect(bad.laws).toContain('seedRelay');
    }
  });

  it("a remembered 'seeded' answers a contested resend only behind the durability of a row ahead of it", () => {
    const script = (w: World) => {
      seedWithDependent(w);
      w.exec({ t: 'peer', path: 'p', bump: false });
      w.exec({ t: 'persist', n: 9 });
      w.exec({ t: 'relay' });
      w.exec({ t: 'persist', n: 9 });
      disconnect(w);
      w.exec({ t: 'connect' });
      w.exec({ t: 'relay' });
      w.exec({ t: 'persist', n: 9 });
      w.exec({ t: 'out' });
      w.exec({ t: 'deliver' });
      flush(w);
      w.exec({ t: 'peer', path: 'q', bump: false });
      w.exec({ t: 'relay' });
      w.exec({ t: 'out' });
      w.exec({ t: 'deliver' });
      w.exec({ t: 'deliver' });
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(outsOf(w, 'c1@2')).toEqual(['seeded', 'seeded']);
    expect(gotBy(w, 'c1@2').map((r) => !!r.row)).toEqual([true, false]);
    expect(verdictOf(w, 'c1@2')).toEqual(['seeded']);
    expect(laws).toEqual([]);
    const now = watched({ mutant: 'relayRememberedSeededAtOnce' }, script);
    expect(now.laws).toContain('seedRelay');
  });

  it('a room that is not empty is never evicted, though it has no members', () => {
    const script = (w: World) => {
      boot(w);
      put(w);
      flush(w);
      hop(w);
      flush(w);
      disconnect(w);
      w.exec({ t: 'evict' });
      w.exec({ t: 'connect' });
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(w.relay.evictions).toEqual([]);
    expect(laws).toEqual([]);
    const bad = watched({ mutant: 'relayEvictsNonEmpty' }, script);
    expect(bad.w.relay.evictions.length).toBe(1);
    expect(bad.laws).toContain('seedRelay');
  });
});

// DEFENSE (welcomes without a version): through a faithful relay a migration cut's welcome ends an older member before
// its seed meets the room's version, so the seed's `schema` drop is reached only where a welcome does
// not tell the version
describe('MODEL journaled client: a seed dropped schema ends the session as outdated, where welcomes carry no version (a defense), pinned', () => {
  it("review r4's probe: the seed dropped schema ends the session; nothing judged, reported, offered or sent; everything stays pending; acked() false, the waiter rejects outdated", () => {
    const { w, laws } = stepLaws(DEFENSE, outdatedProbe);
    expect(seedRecs(w)).toEqual(['c1@3[c1@2][c1@1]', 'c1@4[c1@2][c1@1]']);
    expect(outsOf(w, 'c1@3')).toEqual([]);
    expect(outsOf(w, 'c1@4')).toEqual(['schema']);
    expect(storedKinds(w, 'c1@4')).toEqual(['seed']);
    expect(pendingNow(w)).toEqual(['c1@2', 'c1@4', 'c1@5']);
    expect(w.app.listed).toEqual([]);
    expect(lastNotice(w)).toBe('');
    expect(w.waiters.map(settledText)).toEqual(['rejected:outdated']);
    expect(w.client.acked()).toBe(false);
    expect(w.client.hasUnacked()).toBe(true);
    expect(w.client.ready()).toBe(false);
    expect(laws).toEqual([]);
  });

  it('a plain carried write: the seed dropped schema leaves it pending, unreported, and nothing more is handed over', () => {
    const { w, laws } = stepLaws(DEFENSE, (x) => {
      outdatedPlain(x);
      disconnect(x);
      x.exec({ t: 'connect' });
      hop(x);
    });
    expect(outsOf(w, 'c1@3')).toEqual(['schema']);
    expect(pendingNow(w)).toEqual(['c1@1', 'c1@3']);
    expect(w.app.listed).toEqual([]);
    expect(laws).toEqual([]);
  });

  it('a reboot of the same outdated client ends the same way, at its hello: the relay rejects it schema and it hands nothing over', () => {
    const { w, laws } = stepLaws(DEFENSE, (x) => {
      outdatedProbe(x);
      crash(x);
      boot(x);
      x.exec({ t: 'wait' });
      hop(x);
      flush(x);
      x.exec({ t: 'wait' });
    });
    expect(w.boot).toBe(2);
    expect(outsOf(w, 'c1@4')).toEqual(['schema']);
    expect(w.relay.hellosRejected.map((x) => x.hello.schema)).toEqual([0]);
    expect(pendingNow(w)).toEqual(['c1@2', 'c1@4', 'c1@5']);
    expect(w.app.listed).toEqual([]);
    expect(w.waiters.filter((x) => x.boot === 2).map(settledText)).toEqual([
      'rejected:outdated',
      'rejected:outdated',
    ]);
    expect(laws).toEqual([]);
  });

  it('a reboot with the newer schema, the room still empty (another instance): the old seed is judged superseded, a NEW seed is admitted, every carried entry and dependent acked once', () => {
    const { w, laws } = watched(DEFENSE, (x) => {
      outdatedProbe(x);
      x.exec({ t: 'lineage', empty: true });
      crashUpgrade(x);
      boot(x);
      hop(x);
      flush(x);
      x.settle();
    });
    expect(outsOf(w, 'c1@4')).toEqual(['schema']);
    expect(verdictOf(w, 'c1@4')).toEqual(['superseded']);
    expect(seedSummary(w)).toEqual(PIN_NEW_WANT);
    expect(laws).toEqual([]);
  });

  it('a reboot with the newer schema, the same instance still empty: "still pending" does not apply across versions, the old seed is superseded and never sent again', () => {
    const { w, laws } = watched(DEFENSE, (x) => {
      outdatedProbe(x);
      crashUpgrade(x);
      boot(x);
      hop(x);
      flush(x);
      x.settle();
    });
    expect(outsOf(w, 'c1@4')).toEqual(['schema']);
    expect(verdictOf(w, 'c1@4')).toEqual(['superseded']);
    expect(seedSummary(w)).toEqual(PIN_NEW_WANT);
    expect(laws).toEqual([]);
    // the superseding seed c1@6 is recorded in a group whose `adopted` is of the generation held (i4): the fold changes
    // no floor there (OPEN: the seed's group is read as adopting another generation)
    expect(
      live(w).flatMap((r) =>
        r.k === 'adopted'
          ? [`${r.gen.inst}:${JSON.stringify(r.evidence)}`]
          : r.k === 'seed'
            ? [`seed ${r.key}`]
            : [],
      ),
    ).toEqual([
      'i1:[]',
      'i3:[]',
      'seed c1@3',
      'i4:[]',
      'seed c1@4',
      'i4:[]',
      'seed c1@6',
    ]);
    const old = watched(
      { ...DEFENSE, mutant: 'seedRestampedAtHandoff' },
      (x) => {
        outdatedProbe(x);
        crashUpgrade(x);
        boot(x);
        hop(x);
        flush(x);
        x.settle();
      },
    );
    expect(outsOf(old.w, 'c1@4')).toEqual(['schema', 'admitted']);
    expect(old.laws).toContain('seedVersion');
    const pending = stepLaws(
      { ...DEFENSE, mutant: 'stillPendingAcrossVersions' },
      (x) => {
        outdatedProbe(x);
        crashUpgrade(x);
        boot(x);
        hop(x);
        flush(x);
      },
    );
    expect(storedKinds(pending.w, 'c1@4')).toEqual(['seed']);
    expect(seedRecs(pending.w)).toEqual([
      'c1@3[c1@2][c1@1]',
      'c1@4[c1@2][c1@1]',
    ]);
  });

  it('an upgraded reboot whose welcome has receipts naming the old seed (admitted, its echo lost, then a migration cut): acked by the receipts, not superseded', () => {
    const { w, laws } = watched(DEFENSE, (x) => {
      boot(x);
      disconnect(x);
      put(x, 'p');
      flush(x);
      emptyRoom(x);
      x.exec({ t: 'relay' });
      x.exec({ t: 'persist', n: 9 });
      disconnect(x);
      x.exec({ t: 'cut', policy: 'replay', migrate: true });
      x.exec({ t: 'persist', n: 9 });
      crashUpgrade(x);
      boot(x);
      x.settle();
    });
    expect(outsOf(w, 'c1@2')).toEqual(['admitted']);
    expect(verdictOf(w, 'c1@2')).toEqual(['acked']);
    expect(verdictOf(w, 'c1@1')).toEqual(['acked']);
    expect(laws).toEqual([]);
  });

  it('a crash between the stored `judged superseded` and the new seed handoff: the next boot (same version) hands the new seed over', () => {
    const { w, laws } = watched(DEFENSE, (x) => {
      outdatedProbe(x);
      crashUpgrade(x);
      x.exec({ t: 'load' });
      x.exec({ t: 'read' });
      flush(x);
      x.exec({ t: 'connect' });
      hop(x);
      x.exec({ t: 'land' });
      crash(x);
      boot(x);
      x.settle();
    });
    expect(verdictOf(w, 'c1@4')).toEqual(['superseded']);
    expect(seedSummary(w)).toEqual(PIN_NEW_WANT);
    expect(laws).toEqual([]);
  });

  it('a reboot with the newer schema after a peer filled the room: the old seed is never sent, the welcome fences it, and what it carried is discarded and reported there', () => {
    const { w, laws } = watched(DEFENSE, (x) => {
      outdatedProbe(x);
      x.exec({ t: 'peer', path: 'q', bump: false });
      x.exec({ t: 'persist', n: 9 });
      crashUpgrade(x);
      boot(x);
      hop(x);
      flush(x);
      x.settle();
    });
    expect(outsOf(w, 'c1@4')).toEqual(['schema']);
    expect(verdictOf(w, 'c1@4')).toEqual(['fenced']);
    expect(discardReports(w).sort()).toEqual(['c1@2', 'c1@5']);
    expect(
      w.app.notices.some((n) => n.boot === 2 && n.list.includes('c1@1')),
    ).toBe(true);
    expect(laws).toEqual([]);
  });

  it('the relay tests schema before the empty test: an outdated seed reaching a room a peer filled hears schema, not seeded', () => {
    const { w, laws } = watched(DEFENSE, (x) => {
      boot(x);
      disconnect(x);
      put(x, 'p');
      flush(x);
      migratedEmptyRoom(x);
      x.exec({ t: 'peer', path: 'q', bump: false });
      x.exec({ t: 'persist', n: 9 });
      hop(x);
      flush(x);
      x.settle();
    });
    expect(outsOf(w, 'c1@3')[0]).toBe('schema');
    expect(laws).toEqual([]);
  });

  it('a room at a schema version above 0 is never evicted', () => {
    const { w, laws } = stepLaws(DEFENSE, (x) => {
      outdatedPlain(x);
      x.exec({ t: 'evict' });
    });
    expect(w.relay.evictions).toEqual([]);
    expect(laws).toEqual([]);
  });

  it('each variant changes delivered outputs on these schedules', () => {
    const full = (x: World) => {
      outdatedProbe(x);
      hop(x);
      flush(x);
      crashUpgrade(x);
      boot(x);
      hop(x);
      flush(x);
      x.settle();
    };
    // the old path: the carried write and the dependent reported discarded. Since a boot of another version never
    // sends an old seed, their content no longer reaches a room here: the content law
    // does not see it, `outdatedSilent` does
    const old = watched({ ...DEFENSE, mutant: 'seedSchemaJudged' }, full);
    expect([...new Set(discardReports(old.w))].sort()).toEqual([
      'c1@2',
      'c1@5',
    ]);
    expect(old.laws).not.toContain('contentDiscarded');
    expect(old.laws).toContain('outdatedSilent');
    // not ended: held like a host refusal, a snapshot is owed and asked for; the hello it sends is the break (with the
    // hello's own schema reject, the old loop now ends there)
    const loop = watched(
      { ...DEFENSE, mutant: 'outdatedNotEnded' },
      outdatedProbe,
    );
    expect(outsOf(loop.w, 'c1@4')).toEqual(['schema']);
    expect(loop.w.relay.hellosRejected.length).toBe(1);
    expect(loop.laws).toContain('outdatedSendsNothing');
    // ended, but what it carried judged and reported
    const told = watched({ ...DEFENSE, mutant: 'outdatedReports' }, full);
    expect([...new Set(discardReports(told.w))].sort()).toEqual([
      'c1@2',
      'c1@5',
    ]);
    expect(told.laws).toContain('outdatedSilent');
    // ended, but still connected: a reconnect hands the seed over again
    const sends = watched(
      { ...DEFENSE, mutant: 'outdatedKeepsSending' },
      (x) => {
        outdatedProbe(x);
        disconnect(x);
        x.exec({ t: 'connect' });
        hop(x);
        flush(x);
        hop(x);
      },
    );
    // the reconnect's hello is rejected schema, so the seed is not handed over again; the hello is the break
    expect(outsOf(sends.w, 'c1@4')).toEqual(['schema']);
    expect(sends.w.relay.hellosRejected.length).toBe(1);
    expect(sends.laws).toContain('outdatedSendsNothing');
  });

  it('a crash at every step of these schedules breaks no law', () => {
    const scripts: ((w: World) => void)[] = [
      (x) => {
        outdatedProbe(x);
        x.exec({ t: 'lineage', empty: true });
        crashUpgrade(x);
        boot(x);
        hop(x);
        flush(x);
      },
      (x) => {
        boot(x);
        disconnect(x);
        put(x, 'p');
        flush(x);
        emptyRoom(x);
        x.exec({ t: 'relay' });
        x.exec({ t: 'persist', n: 9 });
        disconnect(x);
        x.exec({ t: 'cut', policy: 'replay', migrate: true });
        x.exec({ t: 'persist', n: 9 });
        crashUpgrade(x);
        boot(x);
      },
      outdatedPlain,
      outdatedProbe,
      (x) => {
        outdatedProbe(x);
        crash(x);
        boot(x);
        hop(x);
        flush(x);
      },
      (x) => {
        outdatedProbe(x);
        crashUpgrade(x);
        boot(x);
        hop(x);
        flush(x);
      },
      (x) => {
        outdatedProbe(x);
        x.exec({ t: 'peer', path: 'q', bump: false });
        x.exec({ t: 'persist', n: 9 });
        crashUpgrade(x);
        boot(x);
        hop(x);
        flush(x);
      },
    ];
    expect(scripts.flatMap((s) => crashEverywhere(DEFENSE, s))).toEqual([]);
  }, 600000);
});

describe('MODEL journaled client: the first ending stands, pinned', () => {
  it.each(ENDING_PAIRS)(
    '%s: every waiter rejects for the first ending, no law breaks',
    (_, script, reason, ended) => {
      const { w, laws } = stepLaws({}, script);
      expect(w.client.ended).toBe(ended ?? reason);
      expect(w.waiters.length).toBeGreaterThan(1);
      expect(w.waiters.map(settledText)).toEqual(
        w.waiters.map(() => `rejected:${reason}`),
      );
      expect(laws).toEqual([]);
      const settled = watched({}, (x) => {
        script(x);
        expect(x.settle()).toBe(true);
      });
      expect(settled.laws).toEqual([]);
    },
  );

  it.each(ENDING_PAIRS)(
    '%s: the variant where the later ending overwrites breaks firstEnding',
    (_, script, reason) => {
      const { w, laws } = stepLaws({ mutant: 'laterEndingOverwrites' }, script);
      const texts = w.waiters.map(settledText);
      expect(texts[0]).toBe(`rejected:${reason}`);
      expect(texts[texts.length - 1]).not.toBe(`rejected:${reason}`);
      expect(laws).toContain('firstEnding');
    },
  );

  it('T22 as review r5 wrote it: both waiters reject outdated, after the failing compaction the journal has failed', () => {
    const { w, laws } = stepLaws({}, (x) => {
      outdatedProbe(x);
      failingCompaction(x);
      x.exec({ t: 'wait' });
      x.exec({ t: 'release' });
    });
    expect(w.client.journal?.failed).toBe('storage');
    expect(w.waiters.map(settledText)).toEqual([
      'rejected:outdated',
      'rejected:outdated',
    ]);
    expect(laws).toEqual([]);
  });
});

describe('MODEL journaled client: a supersession across versions in the same instance relies on displacement, pinned', () => {
  it('T07: displacement on, the upgraded boot hello taken first: the old copy is displaced, the old seed superseded, the new seed admitted, no law breaks', () => {
    const { w, laws } = watched({}, helloThenOld(true));
    expect(verdictOf(w, 'c1@3')).toEqual(['superseded']);
    expect(outsOf(w, 'c1@3')).toEqual([]);
    expect(outsOf(w, 'c1@5')).toEqual(['admitted']);
    expect(discardReports(w)).toEqual([]);
    expect(laws).toEqual([]);
  });

  it('T07b: displacement on, the old frame taken first (admitted), then the upgraded hello: the old seed acked, no law breaks', () => {
    const { w, laws } = watched({}, (x) => {
      seedInFlight(x);
      rebootKept(x, true);
      x.exec({ t: 'relay', pick: 0 });
      hop(x);
      flush(x);
      expect(x.settle()).toBe(true);
    });
    expect(keptAcrossUpgrade(w)).toBe(true);
    expect(outsOf(w, 'c1@3')).toEqual(['admitted']);
    expect(verdictOf(w, 'c1@3')).toEqual(['acked']);
    expect(discardReports(w)).toEqual([]);
    expect(laws).toEqual([]);
  });

  it('T07c: the known break of the displacement assumption: the relay keeps the old connection across the upgrade, the old copy is admitted after the supersession, what the new seed reports discarded is in the room; exactly the terminal, verdict and two content laws break, all within what such a run may break', () => {
    const { w, laws } = watched(
      { relayKeepsDisplaced: true },
      helloThenOld(true),
    );
    expect(verdictOf(w, 'c1@3')).toEqual(['superseded']);
    expect(outsOf(w, 'c1@3')).toEqual(['admitted']);
    expect(outsOf(w, 'c1@5')).toEqual(['seeded']);
    expect(discardReports(w).sort()).toEqual(['c1@2', 'c1@4']);
    expect(laws).toEqual([
      'contentDiscarded',
      'contentOnce',
      'terminalStays',
      'verdictTruth',
    ]);
    expect(keptAcrossUpgrade(w)).toBe(true);
    expect(outsideFlagged(w, laws)).toEqual([]);
    const shown = watched({}, helloThenOld(true));
    expect(keptAcrossUpgrade(shown.w)).toBe(false);
  });

  it("T07d: the relay keeps the old connection across a reboot of the same version: the old copy is admitted, the reboot's copy answered duplicate, no law breaks, and no connection was kept across an upgrade", () => {
    const { w, laws } = watched(
      { relayKeepsDisplaced: true },
      helloThenOld(false),
    );
    expect(outsOf(w, 'c1@3')).toEqual(['admitted', 'duplicate']);
    expect(verdictOf(w, 'c1@3')).toEqual(['acked']);
    expect(laws).toEqual([]);
    expect(keptAcrossUpgrade(w)).toBe(false);
  });

  it('the two content laws are allowed only where a connection was kept across an upgrade: discarded content entering a room with no upgrade still breaks the declaration', () => {
    const { w, laws } = watched(
      { mutant: 'hostRefusedSeedRefused', relayKeepsDisplaced: true },
      (x) => {
        hostRefusedSeedThenWrite(x);
        x.settle();
      },
    );
    expect(laws).toContain('contentDiscarded');
    expect(keptAcrossUpgrade(w)).toBe(false);
    expect(outsideFlagged(w, laws)).toContain('contentDiscarded');
  });
});

// the stub relay: an ordinary envelope carries no version and a faithful relay never drops it
// `schema`; a seed above the room raises its version; a `schema` answer leaves through the queue;
// the hello carries the boot's version and is rejected `schema` below the room's; a checkpoint without
// generation fields writes one restore row; a seed dropped `order` is lost as `'seeded'` is
describe('MODEL journaled client: the stub relay on schema versions, restores and order drops, pinned', () => {
  it('C1: an ordinary write carries no schema version and a faithful relay admits it whatever its flag; only the defensive relay drops it schema, through the queue', () => {
    const script = (w: World) => {
      boot(w);
      badWrite(w);
      flush(w);
      hop(w);
      flush(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    const env = w.relay.everConns[0].log.flatMap((x) =>
      'up' in x && x.up.t === 'env' ? [x.up] : [],
    );
    expect(env.map((u) => [writeKey(u.w), 'schema' in u])).toEqual([
      ['c1@1', false],
    ]);
    expect(outsOf(w, 'c1@1')).toEqual(['admitted']);
    expect(laws).toEqual([]);
    const def = watched(DEFENSE, (x) => {
      boot(x);
      badWrite(x);
      flush(x);
      x.exec({ t: 'relay' });
      expect(x.conn?.toClient).toEqual([]);
      x.exec({ t: 'out' });
      x.exec({ t: 'deliver' });
      flush(x);
      x.settle();
    });
    expect(outsOf(def.w, 'c1@1')).toEqual(['schema']);
    expect(verdictOf(def.w, 'c1@1')).toEqual(['schema']);
    expect(def.laws).toEqual([]);
  });

  it('C2 and C3: an upgraded seed admitted into a room at a lower version raises it, a fresh relay booted from the durable rows reads it back and the next welcome carries it; an old copy of the superseded seed taken after that admission is dropped schema, and the drop waits until the raise is durable', () => {
    const script = (w: World) => {
      seedInFlight(w);
      rebootKept(w, true);
      w.exec({ t: 'relay', pick: 0.99 });
      w.exec({ t: 'persist', n: 9 });
      w.exec({ t: 'out' });
      w.exec({ t: 'deliver' });
      flush(w);
      flush(w);
      w.exec({ t: 'relay', pick: 0.99 });
      w.exec({ t: 'relay', pick: 0 });
      w.exec({ t: 'out' });
      expect(w.relay.everConns[0].toClient).toEqual([]);
      w.exec({ t: 'persist', n: 9 });
      w.exec({ t: 'out' });
      w.exec({ t: 'out' });
      hop(w);
      flush(w);
      disconnect(w);
      w.exec({ t: 'connect' });
      hop(w);
      flush(w);
      expect(w.settle()).toBe(true);
    };
    const { w, laws } = watched({ relayKeepsDisplaced: true }, script);
    expect(outsOf(w, 'c1@5')).toEqual(['admitted']);
    expect(outsOf(w, 'c1@3')).toEqual(['schema']);
    expect(w.relay.durableSchema()).toBe(1);
    expect(w.relay.welcomes[w.relay.welcomes.length - 1].msg.schema).toBe(1);
    expect(
      w.arrivals.filter((x) => x.d.t === 'dropped' && x.d.key === 'c1@3'),
    ).toHaveLength(1);
    expect(laws).not.toContain('seedRelay');
    expect(laws).not.toContain('schemaDurable');
    expect(outsideFlagged(w, laws)).toEqual([]);
    const now = watched(
      { relayKeepsDisplaced: true, mutant: 'relaySchemaAtOnce' },
      script,
    );
    expect(now.laws).toContain('schemaDurable');
  });

  it('C4: the hello carries the boot version and every welcome the room version; a boot below the room is rejected schema through the queue once the raise is durable, joins nothing and ends as outdated: nothing judged or reported, everything pending stays', () => {
    const script = (w: World) => {
      boot(w);
      disconnect(w);
      put(w, 'p');
      flush(w);
      w.exec({ t: 'cut', policy: 'replay', migrate: true });
      w.exec({ t: 'wait' });
      w.exec({ t: 'connect' });
      w.exec({ t: 'relay' });
      w.exec({ t: 'out' });
      expect(w.conn?.toClient ?? []).toEqual([]);
      w.exec({ t: 'persist', n: 9 });
      w.exec({ t: 'out' });
      w.exec({ t: 'deliver' });
      flush(w);
    };
    const { w, laws } = stepLaws({}, script);
    const hellos = w.relay.everConns.flatMap((c) =>
      c.log.flatMap((x) => ('up' in x && x.up.t === 'hello' ? [x.up] : [])),
    );
    expect(hellos.map((h) => h.schema)).toEqual([0, 0]);
    expect(w.relay.welcomes.map((x) => x.msg.schema)).toEqual([0]);
    expect(w.relay.hellosRejected.map((x) => x.room)).toEqual([1]);
    expect(w.client.ended).toBe('outdated');
    expect(pendingNow(w)).toEqual(['c1@1']);
    expect(w.app.listed).toEqual([]);
    expect(w.waiters.map(settledText)).toEqual(['rejected:outdated']);
    expect(laws).toEqual([]);
    const now = stepLaws({ mutant: 'relaySchemaAtOnce' }, (x) => {
      boot(x);
      disconnect(x);
      x.exec({ t: 'cut', policy: 'replay', migrate: true });
      x.exec({ t: 'connect' });
      x.exec({ t: 'relay' });
      x.exec({ t: 'deliver' });
    });
    expect(now.laws).toContain('schemaDurable');
    const fair = watched({}, (x) => {
      script(x);
      expect(x.settle()).toBe(true);
    });
    expect(fair.w.boot).toBe(2);
    // a replay migration cut: the upgraded boot's write continues
    expect(verdictOf(fair.w, 'c1@1')).toEqual(['acked']);
    expect(fair.laws).toEqual([]);
  });

  it('C5: a checkpoint without generation fields writes one restore row at the next sequence number; no welcome names its lineage before that row is durable; a relay crash that loses it mints another lineage, and the welcome names that one, at the kept sequence plus one', () => {
    const { w, laws } = watched({}, (x) => {
      boot(x);
      put(x, 'p');
      flush(x);
      hop(x);
      flush(x);
      const before = x.relay.seqNow;
      disconnect(x);
      x.exec({ t: 'lineage' });
      const first = x.relay.gen.lineage;
      expect(x.relay.seqNow).toBe(before + 1);
      x.exec({ t: 'connect' });
      x.exec({ t: 'relay' });
      x.exec({ t: 'out' });
      expect(x.conn?.toClient ?? []).toEqual([]);
      x.exec({ t: 'relayCrash' });
      const second = x.relay.gen.lineage;
      expect(second).not.toBe(first);
      expect(x.relay.seqNow).toBe(before + 1);
      x.exec({ t: 'connect' });
      hop(x);
      flush(x);
      const last = x.relay.welcomes[x.relay.welcomes.length - 1].msg;
      expect([last.gen.lineage, last.seq, last.receipts]).toEqual([
        second,
        before + 1,
        [],
      ]);
      expect(x.relay.welcomes.some((y) => y.msg.gen.lineage === first)).toBe(
        false,
      );
      x.settle();
    });
    expect(w.lineages.map((l) => l.name)).toHaveLength(3);
    expect(verdictOf(w, 'c1@1')).toEqual(['acked']);
    expect(laws).toEqual([]);
  });

  it("C6: a seed dropped order (a frame of a later own version, citing nothing, put on the wire ahead of it and admitted first, as another tab of the same origin would) is lost as a 'seeded' seed is: judged order (the relay's own answer), never listed, a snapshot owed; what it carried is discarded and listed at the snapshot that is not empty, not at the drop", () => {
    const script = (w: World) => {
      boot(w);
      disconnect(w);
      put(w, 'p');
      flush(w);
      w.exec({ t: 'lineage', empty: true });
      w.exec({ t: 'connect' });
      w.exec({ t: 'relay' });
      w.exec({ t: 'persist', n: 9 });
      w.exec({ t: 'out' });
      w.exec({ t: 'deliver' });
      flush(w);
      const g = w.relay.gen;
      w.conn?.toRelay.unshift({
        t: 'env',
        w: {
          o: 'c1',
          v: 9,
          path: 'q',
          bump: false,
          epoch: 0,
          cites: [],
          inst: g.inst,
          lineage: g.lineage,
          index: g.index,
          content: 'tab',
          schemaOk: true,
        },
        inst: g.inst,
        lineage: g.lineage,
        index: g.index,
        welcomesSeen: 1,
        at: w.step,
      });
      w.exec({ t: 'relay' });
      w.exec({ t: 'relay' });
      w.exec({ t: 'deliver' });
      flush(w);
      w.settle();
    };
    const { w, laws } = watched({}, script);
    expect(outsOf(w, 'c1@9')).toEqual(['admitted']);
    expect(outsOf(w, 'c1@2')).toEqual(['order']);
    expect(verdictOf(w, 'c1@2')).toEqual(['order']);
    expect(groupOfRec(w, 'c1@2', 'order')).toEqual(['c1@2:order']);
    expect(reportsOf(w, 'c1@2')).toEqual([]);
    expect(reportsOf(w, 'c1@1')).toEqual(['discarded']);
    expect(w.client.ready()).toBe(true);
    // a version minted past the world: its frame breaks the wire's own laws; and a seed dropped order, which no route
    // through the client's queue reaches
    expect(laws).toEqual([
      'connectionOrder',
      'handedThroughWorld',
      'mintOrder',
      'outputCommit',
      'seedDropKinds',
    ]);
    const old = watched({ mutant: 'seedOrderOldPath' }, script);
    expect(verdictOf(old.w, 'c1@2')).toEqual(['order']);
    expect(groupOfRec(old.w, 'c1@2', 'order')).toEqual([
      'c1@2:order',
      'c1@1:discarded',
    ]);
    expect(old.laws).toContain('seedGroup');
    const asSeeded = watched({ mutant: 'seedOrderStoredSeeded' }, script);
    expect(verdictOf(asSeeded.w, 'c1@2')).toEqual(['seeded']);
    expect(asSeeded.laws).toContain('verdictTruth');
  });

  it("C7: a member whose hello was judged at the room's old version takes a migration cut's welcome, above its own version, and ends as outdated before anything of it is installed: nothing judged, listed or offered, everything pending stays, the stored adoption is the one before the welcome, and a fresh boot reads the same journal back", () => {
    const { w, laws } = stepLaws({}, outdatedProbe);
    const cut = w.relay.welcomes[w.relay.welcomes.length - 1].msg;
    expect(cut.schema).toBe(1);
    expect(w.client.ended).toBe('outdated');
    expect(seedRecs(w)).toEqual(['c1@3[c1@2][c1@1]']);
    expect(outsOf(w, 'c1@3')).toEqual([]);
    expect(pendingNow(w)).toEqual(['c1@2', 'c1@3']);
    const adopted = stored(w).flatMap((r) =>
      r.k === 'adopted' ? [r.gen.inst] : [],
    );
    expect(adopted).not.toContain(cut.gen.inst);
    expect(w.app.listed).toEqual([]);
    expect(lastNotice(w)).toBe('c1@1');
    expect(w.waiters.map(settledText)).toEqual(['rejected:outdated']);
    expect(w.client.ready()).toBe(false);
    expect(laws).toEqual([]);
    const again = stepLaws({}, (x) => {
      outdatedProbe(x);
      crash(x);
      boot(x);
      hop(x);
      flush(x);
    });
    expect(pendingNow(again.w)).toEqual(['c1@2', 'c1@3']);
    expect(again.w.relay.hellosRejected.map((x) => x.hello.schema)).toEqual([
      0,
    ]);
    expect(again.laws).toEqual([]);
    const fair = watched({}, (x) => {
      outdatedProbe(x);
      crashUpgrade(x);
      boot(x);
      expect(x.settle()).toBe(true);
    });
    expect(verdictOf(fair.w, 'c1@3')).toEqual(['superseded']);
    expect(verdictOf(fair.w, 'c1@2')).toEqual(['acked']);
    expect(fair.laws).toEqual([]);
    const installs = stepLaws(
      { mutant: 'newerWelcomeInstalled' },
      outdatedProbe,
    );
    expect(verdictOf(installs.w, 'c1@3')).toEqual(['superseded']);
    expect(installs.laws).toContain('newerWelcome');
  });

  // an entry listed (a host refusal), then the session ends; a dismissal records nothing, the entry stays
  // listed and the next boot lists it again
  const listedThen =
    (end: (w: World) => void, kept = true) =>
    (w: World) => {
      boot(w);
      w.exec({ t: 'compacting', on: true });
      put(w, 'p');
      flush(w);
      w.exec({ t: 'relay' });
      w.exec({ t: 'deliver' });
      w.exec({ t: 'compacting', on: false });
      flush(w);
      expect(w.app.showing(1)).toEqual([
        { key: 'c1@1', verdict: 'compacting' },
      ]);
      end(w);
      w.exec({ t: 'dismiss', pick: 0 });
      flush(w);
      if (kept)
        expect(w.app.showing(1)).toEqual([
          { key: 'c1@1', verdict: 'compacting' },
        ]);
    };
  const helloOutdated = (w: World) => {
    disconnect(w);
    w.exec({ t: 'cut', policy: 'replay', migrate: true });
    w.exec({ t: 'persist', n: 9 });
    w.exec({ t: 'connect' });
    w.exec({ t: 'relay' });
    w.exec({ t: 'out' });
    w.exec({ t: 'deliver' });
    expect(w.client.ended).toBe('outdated');
  };
  it.each([
    ['outdated', helloOutdated, crashUpgrade],
    ['storage', failingCompaction, crash],
  ] as const)(
    'C8: a dismissal after the session ended (%s) records nothing; the entry stays listed and the next boot lists it again',
    (reason, end, reboot) => {
      const script = (w: World) => {
        listedThen(end)(w);
        reboot(w);
        boot(w);
        expect(w.app.showing(2)).toEqual([
          { key: 'c1@1', verdict: 'compacting' },
        ]);
        w.settle();
      };
      const { w, laws } = watched({}, script);
      expect(w.app.dismissals.map((d) => [d.boot, d.submitted])).toEqual([
        [1, false],
        [2, true],
      ]);
      expect(w.app.listed.map((d) => d.boot)).toEqual([1, 2]);
      expect(storedKinds(w, 'c1@1')).toEqual(['judged', 'reported']);
      expect(laws).toEqual([]);
      const rec = stepLaws(
        { mutant: 'dismissRecordedWhenEnded' },
        listedThen(end, false),
      );
      expect(rec.w.client.ended).toBe(reason);
      if (reason === 'outdated') {
        expect(rec.laws).toContain('dismissRecorded');
        expect(rec.w.app.dismissals.map((d) => d.submitted)).toEqual([true]);
      } else
        expect(rec.w.app.dismissals.map((d) => d.submitted)).toEqual([false]);
    },
  );
});

describe('MODEL journaled client: the floors and the relay epoch rule, pinned', () => {
  it('the relay refuses only an epoch above the baseline by a writer the policy does not let bump there: a plain write below a peer bump is admitted, and so is one at the baseline where bumps are not allowed', () => {
    const w = new World();
    boot(w);
    put(w, 'p');
    flush(w);
    w.exec({ t: 'peer', path: 'p', bump: true });
    hop(w);
    flush(w);
    w.exec({ t: 'policy', path: 'p', bump: false });
    put(w, 'p');
    put(w, 'p', true);
    w.settle();
    expect(epochsOf(w, 'c1@1')).toEqual([[0, 'admitted']]);
    expect(epochsOf(w, 'c1@2')).toEqual([[1, 'admitted']]);
    expect(epochsOf(w, 'c1@3')).toEqual([[2, 'epoch-bump']]);
    expect(lawsAfter(w)).toEqual([]);
  });

  it('a bump the host does not allow counts toward no floor once judged: the next plain write at the path is stamped from the register and admitted', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        w.exec({ t: 'policy', path: 'p', bump: false });
        put(w, 'p', true);
        flush(w);
        hop(w);
        flush(w);
        hop(w);
        flush(w);
        put(w, 'p');
        w.settle();
      });
    const { w, laws } = run({});
    expect(epochsOf(w, 'c1@1')).toEqual([[1, 'epoch-bump']]);
    expect(epochsOf(w, 'c1@2')).toEqual([[0, 'admitted']]);
    expect(laws).toEqual([]);
    // the refused bump kept as a floor lifts the plain write above the baseline, where it is refused too
    const kept = run({ mutant: 'floorsKeepRefusedBump' });
    expect(epochsOf(kept.w, 'c1@2')).toEqual([[1, 'epoch-bump']]);
    expect(kept.laws).toEqual(expect.arrayContaining(['durableIsFold', 'E7']));
  });

  it('an install of another generation records the own evidence: a write minted after a reboot, before the welcome, carries the epoch of the own sibling the replay cut kept', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w, 'p', true);
        flush(w);
        hop(w);
        flush(w);
        w.exec({ t: 'cut', policy: 'replay' });
        hop(w);
        flush(w);
        crash(w);
        w.exec({ t: 'load' });
        w.exec({ t: 'read' });
        put(w, 'p');
        w.settle();
      });
    const { w, laws } = run({});
    expect(adoptedEvidence(w).slice(0, 2)).toEqual([[], [['p', 1]]]);
    expect(epochsOf(w, 'c1@2')).toEqual([[1, 'admitted']]);
    expect(laws).toEqual([]);
    // no evidence: the write goes out at epoch 0 and is admitted, replacing the own sibling of epoch 1; the records
    // agree with the mint, so only a law read at the relay sees it
    const none = run({ mutant: 'noEvidence' });
    expect(adoptedEvidence(none.w).slice(0, 2)).toEqual([null, null]);
    expect(epochsOf(none.w, 'c1@2')).toEqual([[0, 'admitted']]);
    expect(none.w.relay.siblings('p')).toEqual({ c1: 'c1@2' });
    expect(none.laws).toContain('E1');
  });

  it('the evidence does not change inside a generation: a later snapshot of the same generation that shows no own sibling leaves it as the adopting install set it', () => {
    const w = new World();
    boot(w);
    put(w, 'p', true);
    flush(w);
    hop(w);
    flush(w);
    w.exec({ t: 'cut', policy: 'replay' });
    hop(w);
    flush(w);
    // a peer write replaces the own sibling; the reboot's welcome is a snapshot of the same generation
    w.exec({ t: 'peer', path: 'p', bump: false });
    hop(w);
    crash(w);
    w.exec({ t: 'load' });
    w.exec({ t: 'read' });
    flush(w);
    w.exec({ t: 'connect' });
    hop(w);
    flush(w);
    expect(adoptedEvidence(w)).toEqual([[], [['p', 1]], []]);
    expect(floorsOfModel(w.client.mem, {}).get('p')).toBe(1);
    expect(lawsAfter(w)).toEqual([]);
  });

  it('an acknowledgement from the receipts of an install that adopts another generation raises no floor; the record says it came from receipts', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w, 'p', true);
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'persist', n: 9 });
        disconnect(w);
        // a peer write replaces the own sibling, so the cut's snapshot shows nothing of the client's
        w.exec({ t: 'peer', path: 'p', bump: false });
        w.exec({ t: 'cut', policy: 'replay' });
        w.exec({ t: 'connect' });
        hop(w);
        flush(w);
        w.settle();
      });
    const { w, laws } = run({});
    expect(live(w).filter((r) => r.k === 'acked' && r.key === 'c1@1')).toEqual([
      { k: 'acked', key: 'c1@1', receipt: true },
    ]);
    expect(adoptedEvidence(w)).toEqual([[], []]);
    expect(floorsOfModel(w.client.mem, {}).get('p') ?? 0).toBe(0);
    expect(laws).toEqual([]);
    // not a kill: the wire is the faithful one (the register's epoch masks the floor in this boot; the write it counts
    // was admitted in the lineage and no cut lowers a baseline). Only the restatement of the fold sees the state differ
    const ignored = run({ mutant: 'receiptFlagIgnored' });
    expect(
      ownReceived(ignored.w).map((r) => [writeKey(r.env), r.env.epoch, r.out]),
    ).toEqual(ownReceived(w).map((r) => [writeKey(r.env), r.env.epoch, r.out]));
    expect(ignored.laws).toContain('durableIsFold');
  });

  it('an acknowledgement from the receipts of an install of the generation held counts: a write minted after a reboot carries its epoch', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w, 'p', true);
        flush(w);
        w.exec({ t: 'relay' });
        w.exec({ t: 'persist', n: 9 });
        disconnect(w);
        w.exec({ t: 'connect' });
        hop(w);
        flush(w);
        crash(w);
        w.exec({ t: 'load' });
        w.exec({ t: 'read' });
        put(w, 'p');
        w.settle();
      });
    const { w, laws } = run({});
    expect(live(w).filter((r) => r.k === 'acked' && r.key === 'c1@1')).toEqual([
      { k: 'acked', key: 'c1@1', receipt: true },
    ]);
    expect(epochsOf(w, 'c1@2')).toEqual([[1, 'admitted']]);
    expect(laws).toEqual([]);
    // never counted: the write goes out at epoch 0 and is admitted, replacing the own sibling of epoch 1
    const never = run({ mutant: 'receiptAckNeverCounts' });
    expect(epochsOf(never.w, 'c1@2')).toEqual([[0, 'admitted']]);
    expect(never.laws).toEqual(
      expect.arrayContaining(['durableIsFold', 'floorsAtMint', 'E1']),
    );
  });

  it('a write a seed carries counts toward no floor: the dependent minted behind the seed is stamped from the seed', () => {
    const run = (cfg: Cfg, noBump = false) =>
      watched(cfg, (w) => {
        boot(w);
        disconnect(w);
        put(w, 'p', true);
        flush(w);
        emptyRoom(w);
        if (noBump) w.exec({ t: 'policy', path: 'p', bump: false });
        put(w, 'p');
        flush(w);
        w.settle();
      });
    const { w, laws } = run({});
    expect(seedRecs(w)).toEqual(['c1@2[c1@1][]']);
    expect(epochsOf(w, 'c1@3')).toEqual([[0, 'admitted']]);
    expect(laws).toEqual([]);
    const counted = run({ mutant: 'carriedCounts' });
    expect(epochsOf(counted.w, 'c1@3')).toEqual([[1, 'admitted']]);
    expect(counted.laws).toContain('durableIsFold');
    // where the host does not let the clients bump, the lifted plain write is refused above the seed's baseline
    expect(epochsOf(run({}, true).w, 'c1@3')).toEqual([[0, 'admitted']]);
    expect(run({}, true).laws).toEqual([]);
    const refused = run({ mutant: 'carriedCounts' }, true);
    expect(epochsOf(refused.w, 'c1@3')).toEqual([[1, 'epoch-bump']]);
    expect(refused.laws).toEqual(
      expect.arrayContaining(['durableIsFold', 'E7']),
    );
  });

  it('floors cleared by a new empty lineage: the plain write after the seed is stamped 0 and admitted where the host does not let the clients bump; floors that survive, or that are cleared only when the index changes, lift it above the baseline and it is refused', () => {
    const run = (cfg: Cfg) =>
      watched(cfg, (w) => {
        boot(w);
        put(w, 'p', true);
        flush(w);
        hop(w);
        flush(w);
        w.exec({ t: 'policy', path: 'p', bump: false });
        disconnect(w);
        emptyRoom(w);
        hop(w);
        flush(w);
        put(w, 'p');
        w.settle();
      });
    const { w, laws } = run({});
    expect(epochsOf(w, 'c1@1')).toEqual([[1, 'admitted']]);
    expect(seedRecs(w)).toEqual(['c1@2[][]']);
    expect(epochsOf(w, 'c1@3')).toEqual([[0, 'admitted']]);
    expect(laws).toEqual([]);
    for (const mutant of [
      'floorsSurviveNewGeneration',
      'floorsClearOnIndex',
    ] as const) {
      const lifted = run({ mutant });
      expect(epochsOf(lifted.w, 'c1@3')).toEqual([[1, 'epoch-bump']]);
      expect(lifted.laws).toEqual(
        expect.arrayContaining(['durableIsFold', 'E7']),
      );
    }
  });

  it("a plain write after a seed lost to 'seeded' and before the snapshot the loss owes (seed 278745534 of the sweep, built by hand): it is parked with the lost seed, never sent, and the snapshot discards it with a report; no law is red. The window ending at the seed's judgement sends it, lifted by the bumped dependent, and it is refused epoch-bump in the other creator's room (E7)", () => {
    const { w, laws, reached } = watched({}, (w) =>
      lostSeedThenPlain(w, 'snapshot'),
    );
    expect(outsOf(w, 'c1@2')).toEqual(['seeded']);
    expect(gotBy(w, 'c1@3')).toEqual([]);
    expect(gotBy(w, 'c1@4')).toEqual([]);
    expect(verdictOf(w, 'c1@3')).toEqual(['discarded']);
    expect(verdictOf(w, 'c1@4')).toEqual(['discarded']);
    expect(['c1@3', 'c1@4'].map((k) => reportsOf(w, k))).toEqual([
      ['discarded'],
      ['discarded'],
    ]);
    expect(reached.has('parkedBehindLostSeed')).toBe(true);
    expect(laws).toEqual([]);
    const sent = watched({ mutant: 'lostSeedWindowSent' }, (w) =>
      lostSeedThenPlain(w, 'snapshot'),
    );
    expect(epochsOf(sent.w, 'c1@4')).toEqual([[1, 'epoch-bump']]);
    expect(sent.laws).toEqual([
      'E7',
      'durableIsFold',
      'lostSeedParking',
      'seedGroup',
    ]);
  });

  it('the same plain write, then an empty welcome before the snapshot: the next seed carries it with the dependent, creates the room, and nothing is reported', () => {
    const { w, laws } = watched({}, (w) => lostSeedThenPlain(w, 'empty'));
    expect(gotBy(w, 'c1@4')).toEqual([]);
    expect(seedRecs(w)).toEqual(['c1@2[][]', 'c1@5[c1@3,c1@4][]']);
    expect(outsOf(w, 'c1@5')).toEqual(['admitted']);
    expect(['c1@3', 'c1@4'].map((k) => verdictOf(w, k))).toEqual([
      ['acked'],
      ['acked'],
    ]);
    expect(w.app.listed).toEqual([]);
    expect(laws).toEqual([]);
  });

  it('the window ends at the deciding snapshot: installed before the plain write, it discards the dependent and the write is stamped from the registers and admitted; a dependent a lost seed keeps past that snapshot is sent, refused, and excuses the lifted write as a refused write', () => {
    const { w, laws } = watched({}, (w) => lostSeedThenPlain(w, 'first'));
    expect(verdictOf(w, 'c1@3')).toEqual(['discarded']);
    expect(epochsOf(w, 'c1@4')).toEqual([[0, 'admitted']]);
    expect(laws).toEqual([]);
    const kept = watched({ mutant: 'seedLossKeepsDependents' }, (w) =>
      lostSeedThenPlain(w, 'first'),
    );
    expect(epochsOf(kept.w, 'c1@3')).toEqual([[1, 'epoch-bump']]);
    expect(epochsOf(kept.w, 'c1@4')).toEqual([[1, 'epoch-bump']]);
    expect(kept.reached.has('E7.excuse:ownRefused')).toBe(true);
    expect(kept.laws).toEqual(['lostSeedParking', 'seedGroup', 'seedParks']);
  });
});

describe('MODEL journaled client: the state kept compact at every group', () => {
  it('the acknowledgement API reads the durable state: an acknowledgement taken and not yet durable gives the same answers of acked() and hasUnacked() with and without the flag; listing the writes from the in-memory order again answers early under the flag (ackedApi, hasUnacked) and is seen by nothing without it', () => {
    const at = (cfg: Cfg) => {
      const w = new World(cfg);
      boot(w);
      put(w);
      flush(w);
      hop(w);
      return [
        w.client.journal?.allDurable(),
        w.client.acked(),
        w.client.hasUnacked(),
      ];
    };
    const flag = { compactAtEveryGroup: true } as const;
    const old = { mutant: 'ackedFromMemoryOrder' } as const;
    expect(at({})).toEqual([false, false, true]);
    expect(at(flag)).toEqual([false, false, true]);
    if (!UNDER_FLAG) expect(at(old)).toEqual([false, false, true]);
    expect(at({ ...flag, ...old })).toEqual([false, true, false]);
    const script = (w: World) => {
      boot(w);
      put(w);
      flush(w);
      w.exec({ t: 'wait' });
      hop(w);
      w.settle();
    };
    expect(watched(flag, script).laws).toEqual([]);
    expect(watched({ ...flag, ...old }, script).laws).toEqual(
      expect.arrayContaining(['ackedApi', 'hasUnacked']),
    );
    if (!UNDER_FLAG) expect(watched(old, script).laws).toEqual([]);
  });

  it('the compact form is a fixed point and names no settled write (law compactForm): it holds under the flag after a write is acknowledged, a refused write is listed and dismissed, and a compaction runs; a compaction that keeps the newest acknowledged write breaks it', () => {
    const script = (w: World) => {
      boot(w);
      put(w);
      flush(w);
      hop(w);
      flush(w);
      w.exec({ t: 'policy', path: 'p', bump: false });
      put(w, 'p', true);
      flush(w);
      hop(w);
      flush(w);
      w.exec({ t: 'dismiss', pick: 0 });
      flush(w);
      w.exec({ t: 'compact', fails: false, prune: true });
      w.settle();
    };
    const { w, laws } = watched({ compactAtEveryGroup: true }, script);
    expect(epochsOf(w, 'c1@2')).toEqual([[1, 'epoch-bump']]);
    expect([...w.client.mem.writes.keys()]).toEqual([]);
    expect(laws).toEqual([]);
    const kept = watched(
      { compactAtEveryGroup: true, mutant: 'compactKeepsAcked' },
      script,
    );
    expect([...kept.w.client.mem.writes.keys()]).toEqual(['c1@1']);
    expect(kept.laws).toEqual(['compactForm']);
    // without the flag the law reads nothing
    if (!UNDER_FLAG)
      expect(watched({ mutant: 'compactKeepsAcked' }, script).laws).toEqual([]);
  });
});

describe('MODEL journaled client: nothing before a welcome, a durable clear, an unreadable journal, an answer for a settled write and the conflict order, pinned', () => {
  it('a connection gets nothing of the room before its welcome, and a client that gets something drops it: c1@1 is minted at epoch 0 citing nothing and admitted; the old stub alone hands the peer bump over and the client drops it (no law red); with the client applying it too, c1@1 carries epoch 1, cites z@2 and is refused epoch-bump (E7)', () => {
    const at = (cfg: Cfg) => {
      const { w, laws } = watched(cfg, broadcastBeforeWelcome);
      return {
        taken: w.relay.everConns[0].taken.map((d) => d.t),
        own: ownReceived(w).map((r) => [
          writeKey(r.env),
          r.env.epoch,
          r.env.cites.join(),
          r.out,
        ]),
        laws,
      };
    };
    const broken = { relayBroadcastsToAll: true } as const;
    expect(at({})).toEqual({
      taken: [],
      own: [['c1@1', 0, '', 'admitted']],
      laws: [],
    });
    expect(at(broken)).toEqual({
      taken: ['peer'],
      own: [['c1@1', 0, '', 'admitted']],
      laws: [],
    });
    expect(at({ ...broken, mutant: 'appliesBeforeWelcome' })).toEqual({
      taken: ['peer'],
      own: [
        ['c1@1', 1, 'z@2', 'epoch-bump'],
        ['c1@2', 0, 'z@3', 'admitted'],
      ],
      laws: expect.arrayContaining(['E7']),
    });
    // with the faithful stub the client's old rule is never handed such a frame
    expect(at({ mutant: 'appliesBeforeWelcome' })).toEqual(at({}));
  });

  it('clear() is durable once its wipe has landed: with the append in flight the clearing session answers at once (hasUnacked() false, acked() false, the waiter rejects cleared); a crash after the wipe landed boots an empty journal and sends nothing', () => {
    const { w, laws } = watched({}, (x) => {
      expect(clearThenCrash(x, true)).toEqual([
        true,
        false,
        false,
        [{ status: 'rejected', reason: 'cleared' }],
        [],
      ]);
    });
    expect(w.storage.clears.length).toBe(1);
    expect(ownReceived(w).map((r) => writeKey(r.env))).toEqual(['c1@1']);
    expect(live(w).filter((r) => r.k === 'write')).toEqual([]);
    expect(laws).toEqual([]);
  });

  it('clear() is not durable before its wipe has landed: a crash with the append in flight and the wipe not landed leaves the journal as it was; the clearing session answered at once all the same, and the next boot continues the journal and sends its pending c1@2', () => {
    const { w, laws } = watched({}, (x) => {
      expect(clearThenCrash(x, false)).toEqual([
        true,
        false,
        false,
        [{ status: 'rejected', reason: 'cleared' }],
        ['c1@2'],
      ]);
    });
    expect(w.storage.clears).toEqual([]);
    expect(outsOf(w, 'c1@2')).toEqual(['admitted']);
    expect(outsOf(w, 'c1@3')).toEqual([]);
    expect(laws).toEqual([]);
  });

  it('a boot over an unreadable journal speaks of its own writes only (not a fault): its memory journal has an origin of its own, so acked() is true there while the stored journal holds c1@1 pending, and the next readable boot sends c1@1', () => {
    const { w, laws } = watched({}, (x) => {
      boot(x);
      disconnect(x);
      put(x);
      x.exec({ t: 'land' });
      x.exec({ t: 'crash', inflightLands: true });
      x.exec({ t: 'load' });
      x.exec({ t: 'read', unreadable: true });
      flush(x);
      expect([
        x.client.origin,
        x.client.acked(),
        x.client.hasUnacked(),
        new ToyJournal(x.storage, clientFold({}), { boot: 0, step: () => 0 })
          .durableState.order,
      ]).toEqual(['m2', true, false, ['c1@1']]);
      x.exec({ t: 'crash', inflightLands: true });
      x.exec({ t: 'load' });
      x.exec({ t: 'read' });
      flush(x);
      x.exec({ t: 'connect' });
      hop(x);
      flush(x);
      x.settle();
    });
    expect(outsOf(w, 'c1@1')).toEqual(['admitted']);
    expect(laws).toEqual([]);
  });

  it('a refusal for an own write that is no longer pending changes nothing: the copy of c1@1 is refused epoch-bump again and records nothing, adds no refused effect and raises no debt; the old path (settledRefusalApplied) puts it in the store and asks for a snapshot the wire owes nothing for', () => {
    const { w, laws } = watched({}, refusedAgain);
    expect(outsOf(w, 'c1@1')).toEqual(['epoch-bump', 'epoch-bump']);
    expect(verdictOf(w, 'c1@1')).toEqual(['epoch-bump']);
    expect(w.client.refusedInStore()).toEqual([]);
    // the copy is no client send: the laws that read the relay's frames see it
    expect(laws).toEqual([
      'connectionOrder',
      'handedThroughWorld',
      'terminalStays',
    ]);
    const old = watched({ mutant: 'settledRefusalApplied' }, refusedAgain);
    expect(old.laws).toEqual([
      'connectionOrder',
      'handedThroughWorld',
      'helloSince',
      'oneHelloOutstanding',
      'readiness',
      'refusedInStore',
      'terminalStays',
    ]);
  });

  it('held conflicts are listed in the order of the writes own records: an install judges a later write uncovered before the relay refuses an earlier, bumped one; every notice and every offered list follow the write order; listing them in verdict order breaks conflictOrder', () => {
    const script = verdictsOutOfWriteOrder;
    const { w, laws } = watched({}, script);
    expect(citesOf(w, 'c1@3')).toEqual(['c1@1']);
    expect(gotBy(w, 'c1@2').map((r) => r.out)).toEqual(['epoch-bump']);
    expect(gotBy(w, 'c1@3')).toEqual([]);
    expect(
      stored(w).flatMap((r) => (r.k === 'judged' ? [[r.key, r.verdict]] : [])),
    ).toEqual([
      ['c1@3', 'uncovered'],
      ['c1@2', 'epoch-bump'],
    ]);
    expect(w.app.notices.map((n) => n.list)).toEqual([
      ['c1@3'],
      ['c1@2', 'c1@3'],
    ]);
    expect(w.client.conflicts()).toEqual(['c1@2', 'c1@3']);
    expect(laws).toEqual([]);
    expect(watched({ compactAtEveryGroup: true }, script).laws).toEqual([]);
    // a state compacted at every group is rebuilt in write order, so under the flag the old order never shows
    const old = watched({ mutant: 'conflictsInVerdictOrder' }, script);
    expect(old.w.app.notices.map((n) => n.list)).toEqual([
      ['c1@3'],
      UNDER_FLAG ? ['c1@2', 'c1@3'] : ['c1@3', 'c1@2'],
    ]);
    expect(old.laws).toEqual(UNDER_FLAG ? [] : ['conflictOrder']);
    expect(
      watched(
        { mutant: 'conflictsInVerdictOrder', compactAtEveryGroup: true },
        script,
      ).laws,
    ).toEqual([]);
    // the seed that first showed the old order (opening 1): its verdicts changed with the replay bar and it no longer
    // separates the two listings; kept for the law on the model
    const at = (cfg: Cfg) =>
      run(cfg, 418118302, [conflictOrder], { force: 1 }).broken;
    expect([...at({})]).toEqual([]);
    expect([...at({ compactAtEveryGroup: true })]).toEqual([]);
  });
});

describe('MODEL journaled client: E7 at a refused live sibling, the drop per connection and the parking rule, pinned', () => {
  it("E7's first exception checks the epoch too: on the faithful sweep's seed 182137 every plain write refused epoch-bump is excused by a refused live sibling of its own epoch; the same world with the first excused envelope (and its record) raised one epoch above that sibling breaks E7", () => {
    const p = run({}, 182137, [relayEpochLaws]);
    expect([...p.broken.keys()]).toEqual([]);
    expect(p.reached.has('E7.excuse:ownRefused')).toBe(true);
    const w = p.w;
    const r = w.relay.received.find((x) => {
      if (!own(x.env.o) || x.out !== 'epoch-bump' || x.env.bump) return false;
      const m = mintOf(w, x.env);
      const sib = m && liveSiblingAt(w, m, x.env.path);
      return !!sib && refusedByRelay(w, sib);
    });
    const m = r && mintOf(w, r.env);
    const sib = m && liveSiblingAt(w, m, (r as { env: Write }).env.path);
    expect(sib).toBeTruthy();
    expect(r?.env.epoch).toBe(sib?.epoch);
    const raised = {
      ...(r as { env: Write }).env,
      epoch: (sib as Write).epoch + 1,
    };
    for (const st of w.journals())
      for (const b of st.history)
        (b.recs as Rec[]).forEach((x, i) => {
          if (x.k === 'write' && sameWrite(x.w, (r as { env: Write }).env))
            (b.recs as Rec[])[i] = { k: 'write', w: raised };
        });
    (r as { env: Write }).env = raised;
    const q = probeOf(w);
    relayEpochLaws(q);
    expect([...q.broken.keys()]).toEqual(['E7']);
  });

  it('the drop of an envelope before its connection welcome is per connection, not per boot: with the old stub a boot that installed a welcome reconnects and takes a peer bump on the new connection before its welcome; it drops it, mints c1@1 at epoch 0 citing z@1, and no law is red; keyed by the boot (dropKeyedByBoot) the client applies it and c1@1 carries epoch 1 and cites z@2 (mintContext, and supersedesHeld: its admission supersedes the z@1 it never held)', () => {
    const at = (cfg: Cfg) => {
      const { w, laws } = watchedSettled(cfg, reconnectEarlyPeer);
      return {
        taken: w.relay.everConns.map((c) => c.taken.map((d) => d.t)),
        own: ownReceived(w).map((r) => [
          writeKey(r.env),
          r.env.epoch,
          r.env.cites.join(),
          r.out,
        ]),
        laws,
      };
    };
    const broken = { relayBroadcastsToAll: true } as const;
    expect(at(broken)).toEqual({
      taken: [['welcome'], ['peer', 'welcome', 'echo']],
      own: [['c1@1', 0, 'z@1', 'admitted']],
      laws: [],
    });
    expect(at({ ...broken, mutant: 'dropKeyedByBoot' })).toEqual({
      taken: [['welcome'], ['peer', 'welcome', 'echo']],
      own: [['c1@1', 1, 'z@2', 'admitted']],
      laws: ['mintContext', 'supersedesHeld'],
    });
    // the faithful stub hands the new connection nothing before its welcome, so both rules are the same there
    expect(at({})).toEqual({
      taken: [['welcome'], ['welcome', 'echo']],
      own: [['c1@1', 0, 'z@1', 'admitted']],
      laws: [],
    });
    expect(at({ mutant: 'dropKeyedByBoot' })).toEqual(at({}));
  });

  it('the parking rule read from what the client delivers (law lostSeedParking): after the seed is lost the plain write is parked, never handed over, discarded at the deciding snapshot and listed; a window ending at the judgement hands it over, a window kept past the deciding snapshot holds back the write made after it, a parked write discarded without a listing is never listed', () => {
    const script = (then: 'snapshot' | 'first') => (w: World) =>
      lostSeedThenPlain(w, then);
    const faithful = watchedSettled({}, script('snapshot'));
    expect(verdictOf(faithful.w, 'c1@4')).toEqual(['discarded']);
    expect(reportsOf(faithful.w, 'c1@4')).toEqual(['discarded']);
    expect(faithful.laws).toEqual([]);
    expect(faithful.reached.has('parking:windowDiscarded')).toBe(true);
    const after = watchedSettled({}, script('first'));
    expect(epochsOf(after.w, 'c1@4')).toEqual([[0, 'admitted']]);
    expect(after.laws).toEqual([]);
    expect(after.reached.has('parking:afterSettled')).toBe(true);
    const sent = watchedSettled(
      { mutant: 'lostSeedWindowSent' },
      script('snapshot'),
    );
    expect(epochsOf(sent.w, 'c1@4')).toEqual([[1, 'epoch-bump']]);
    expect(sent.laws).toContain('lostSeedParking');
    const kept = watchedSettled(
      { mutant: 'lostSeedKeptPastInstall' },
      script('first'),
    );
    expect(outsOf(kept.w, 'c1@4')).toEqual([]);
    expect(kept.laws).toContain('lostSeedParking');
    const unlisted = watchedSettled(
      { mutant: 'parkedDiscardedUnlisted' },
      script('snapshot'),
    );
    expect(verdictOf(unlisted.w, 'c1@4')).toEqual(['discarded']);
    expect(reportsOf(unlisted.w, 'c1@4')).toEqual([]);
    expect(unlisted.laws).toContain('lostSeedParking');
    // the restatements of the fold see the window kept too long; nothing but this law sees the missing listing
    expect([kept.laws, unlisted.laws]).toEqual([
      ['durableIsFold', 'lostSeedParking', 'nothingLost', 'sendsGoOn'],
      ['lostSeedParking'],
    ]);
  });
});

describe('MODEL journaled client: waiters, the view and the conflict list after a verdict, pinned', () => {
  it('a waiter pending when an own write is refused is rejected refused once the verdict is stored, one opened between its submission and its landing too; one opened after the landing resolves', () => {
    const faithful = watched({}, (w) => {
      refusedWhileWaiting(w);
      w.settle();
    });
    expect(outsOf(faithful.w, 'c1@1')).toEqual(['compacting']);
    expect(faithful.w.waiters.map(settledText)).toEqual([
      'rejected:refused',
      'rejected:refused',
      'resolved',
    ]);
    expect(faithful.laws).toEqual([]);
    expect(faithful.reached.has('waiterRefused')).toBe(true);
    const old = watched({ mutant: 'refusalResolvesWaiters' }, (w) => {
      refusedWhileWaiting(w);
      w.settle();
    });
    expect(old.w.waiters.map(settledText)).toEqual([
      'resolved',
      'resolved',
      'resolved',
    ]);
    expect(old.laws).toEqual(['waiterRefused']);
  });

  it("a write refused epoch-bump stays the writer's live sibling until a snapshot removes it (E7's first exception): the plain write after it cites it, carries its epoch and is refused epoch-bump again, excused; a view that drops it at the verdict stamps from the registers and is admitted", () => {
    const faithful = watched({}, (w) => {
      bumpRefusedThenPlain(w);
      w.settle();
    });
    expect(epochsOf(faithful.w, 'c1@1')).toEqual([[1, 'epoch-bump']]);
    expect(citesOf(faithful.w, 'c1@2')).toEqual(['c1@1']);
    expect(epochsOf(faithful.w, 'c1@2')).toEqual([[1, 'epoch-bump']]);
    expect(faithful.reached.has('E7.excuse:ownRefused')).toBe(true);
    expect(faithful.reached.has('mintFrom:refused')).toBe(true);
    expect(faithful.laws).toEqual([]);
    const old = watched({ mutant: 'refusedLeavesView' }, (w) => {
      bumpRefusedThenPlain(w);
      w.settle();
    });
    expect(citesOf(old.w, 'c1@2')).toEqual(['z@1']);
    expect(epochsOf(old.w, 'c1@2')).toEqual([[0, 'admitted']]);
    expect(old.laws).toEqual(['mintContext', 'supersedesHeld']);
  });

  it('a write the host refused (compacting) stays in the view: the next write at its path cites it and is refused citation (the relay never admitted what it cites); a view that drops it cites nothing and is admitted', () => {
    const faithful = watched({}, (w) => {
      hostRefusedThenWrite(w);
      w.settle();
    });
    expect(outsOf(faithful.w, 'c1@1')).toEqual(['compacting']);
    expect(citesOf(faithful.w, 'c1@2')).toEqual(['c1@1']);
    expect(outsOf(faithful.w, 'c1@2')).toEqual(['citation']);
    expect(faithful.laws).toEqual([]);
    const old = watched({ mutant: 'refusedLeavesView' }, (w) => {
      hostRefusedThenWrite(w);
      w.settle();
    });
    expect(citesOf(old.w, 'c1@2')).toEqual(['z@1']);
    expect(outsOf(old.w, 'c1@2')).toEqual(['admitted']);
    expect(old.laws).toEqual(['mintContext', 'supersedesHeld']);
  });

  it("a seed lost to 'seeded' keeps its root set in the view until the snapshot: the write made after the loss at the path of what the seed carried cites the peer write that filled the room after the seed, not the carried write the seed dropped nor the seed (the root's register, never cited); a view that drops the seed at the verdict cites the carried write too", () => {
    const faithful = watched({}, (w) => {
      seededThenWrite(w, 'p');
      w.settle();
    });
    expect(outsOf(faithful.w, 'c1@2')).toEqual(['seeded']);
    expect(citesOf(faithful.w, 'c1@3')).toEqual(['z@2']);
    expect(faithful.reached.has('mintFrom:lostSeed')).toBe(true);
    expect(faithful.laws).toEqual([]);
    const old = watched({ mutant: 'refusedLeavesView' }, (w) => {
      seededThenWrite(w, 'p');
      w.settle();
    });
    expect(citesOf(old.w, 'c1@3')).toEqual(['z@2', 'c1@1']);
    expect(old.laws).toEqual(['mintContext']);
  });

  it('after a clear the conflict list is empty at once, as unstored is, and the next notice names nothing; a cleared journal that keeps listing breaks conflictsCleared', () => {
    const script = (seen: string[][]) => (w: World) => {
      liveConflict(w);
      seen.push(w.client.conflicts());
      w.exec({ t: 'clear' });
      seen.push(w.client.conflicts());
      w.exec({ t: 'release' });
      w.settle();
    };
    const seen: string[][] = [];
    const faithful = watched({}, script(seen));
    expect(seen).toEqual([['c1@1'], []]);
    const notices = faithful.w.app.notices.filter((n) => n.boot === 1);
    expect(notices.map((n) => n.list)).toEqual([['c1@1'], []]);
    expect(faithful.reached.has('conflicts:cleared')).toBe(true);
    expect(faithful.laws).toEqual([]);
    const kept: string[][] = [];
    const old = watched({ mutant: 'conflictsAfterClear' }, script(kept));
    expect(kept).toEqual([['c1@1'], ['c1@1']]);
    expect(old.laws).toEqual(['conflictsCleared']);
  });
});

describe('MODEL journaled client: sibling sets, the press, subsumption and the acknowledgement after an ending, pinned', () => {
  it('a write cites every live sibling its writer observed at the path (seed 7919 step 104): c1@2 cites z@2 and c1@1 and supersedes both at the relay; citing only the newest leaves z@2 standing (mintContext, supersedesHeld)', () => {
    const faithful = watched({}, (w) => {
      concurrentSiblings(w);
      w.settle();
    });
    expect(sortedCites(faithful.w, 'c1@2')).toEqual(['c1@1', 'z@2']);
    expect(faithful.w.relay.siblings('p')).toEqual({ c1: 'c1@2' });
    expect(faithful.reached.has('mintCites:several')).toBe(true);
    expect(faithful.laws).toEqual([]);
    const old = watched({ mutant: 'citesNewestOnly' }, (w) => {
      concurrentSiblings(w);
      w.settle();
    });
    expect(citesOf(old.w, 'c1@2')).toEqual(['c1@1']);
    expect(old.w.relay.siblings('p')).toEqual({ z: 'z@2', c1: 'c1@2' });
    expect(old.laws).toEqual(['mintContext', 'supersedesHeld']);
  });

  it('a seed is the root register, not the top of every path : after the own seed c1@1 is admitted, c1@2 at p cites nothing at epoch 0; a seed cited there breaks mintContext', () => {
    const faithful = watched({}, (w) => {
      seedThenWrite(w);
      w.settle();
    });
    expect(seedRecs(faithful.w)).toEqual(['c1@1[][]']);
    expect(citesOf(faithful.w, 'c1@2')).toEqual([]);
    expect(epochsOf(faithful.w, 'c1@2')).toEqual([[0, 'admitted']]);
    expect(faithful.laws).toEqual([]);
    const old = watched({ mutant: 'seedCitedAtPath' }, (w) => {
      seedThenWrite(w);
      w.settle();
    });
    expect(citesOf(old.w, 'c1@2')).toEqual(['c1@1']);
    expect(old.laws).toEqual(['mintContext']);
  });

  it('a pending seed a snapshot of a room that is not empty replaced is not in the view: c1@3 takes its siblings and epoch from the snapshot (z@2 at epoch 1); the seed kept in the view stamps it at 0 citing nothing (mintContext)', () => {
    const faithful = watched({}, (w) => {
      contestedThenWrite(w);
      w.settle();
    });
    expect(citesOf(faithful.w, 'c1@3')).toEqual(['z@2']);
    expect(storedEpoch(faithful.w, 'c1@3')).toBe(1);
    expect(faithful.reached.has('mintFrom:replacedSeed')).toBe(true);
    expect(faithful.laws).toEqual([]);
    const old = watched({ mutant: 'replacedSeedInView' }, (w) => {
      contestedThenWrite(w);
      w.settle();
    });
    expect([citesOf(old.w, 'c1@3'), storedEpoch(old.w, 'c1@3')]).toEqual([
      [],
      0,
    ]);
    expect(old.laws).toContain('mintContext');
  });

  it('a welcome of another generation releases the press: not ready after the first welcome until the member presses; a cut releases it again; the press kept breaks readiness (and no longer readyAfterPress, since a boot now starts unpressed, so the first welcome releases nothing and the mutant ready state never changes, sending no notice, across the cut)', () => {
    const script = (w: World) => {
      boot(w);
      w.exec({ t: 'press', on: true });
      flush(w);
      w.exec({ t: 'cut', policy: 'replay' });
      hop(w);
      flush(w);
      w.exec({ t: 'press', on: true });
      flush(w);
    };
    const faithful = watched({}, script);
    expect(readyAt(faithful.w)).toEqual([false, true, false, false, true]);
    expect(faithful.laws).toEqual([]);
    const old = watched({ mutant: 'pressKeptAcrossGeneration' }, script);
    expect(old.laws).toEqual(['readiness']);
  });

  it('the endless-cut hazard: two pressed members, a cut by consensus whenever both are ready: exactly one cut; with the press kept the room cuts at every round', () => {
    const cutsOf = (cfg: Cfg) => {
      const w = new World(cfg);
      boot(w);
      w.exec({ t: 'press', on: true });
      flush(w);
      let cuts = 0;
      // the peer member is always pressed: a consensus cut follows whenever the client is ready
      for (let i = 0; i < 10; i++) {
        if (w.client.ready()) {
          w.exec({ t: 'cut', policy: 'replay' });
          cuts++;
        }
        hop(w);
        flush(w);
      }
      return cuts;
    };
    expect(cutsOf({})).toBe(1);
    expect(cutsOf({ mutant: 'pressKeptAcrossGeneration' })).toBe(10);
  });

  it.each([
    ['without a reboot', false],
    ['with a crash and a reboot while the seed is pending', true],
  ] as const)(
    'a write refused compacting, the room recreated empty before the owed snapshot, the seed carrying it admitted, %s: its entry leaves unstored as subsumed and nothing is reported, with and without the flag; subsuming conflicts only keeps it listed (seedSubsumesUnstored)',
    (_, reboot) => {
      for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[]) {
        const faithful = watched(cfg, (w) => compactingThenSeed(w, reboot));
        expect(seedRecs(faithful.w)).toEqual(['c1@2[][c1@1]']);
        expect(verdictOf(faithful.w, 'c1@1')).toEqual([
          'compacting',
          'subsumed',
        ]);
        expect(faithful.w.client.unstored()).toEqual([]);
        expect(storedKinds(faithful.w, 'c1@1')).not.toContain('reported');
        expect(faithful.reached.has('seed:subsumedUnstored')).toBe(true);
        expect(faithful.laws).toEqual([]);
        const old = watched(
          { ...cfg, mutant: 'seedSubsumesConflictsOnly' },
          (w) => compactingThenSeed(w, reboot),
        );
        expect(verdictOf(old.w, 'c1@1')).toEqual(['compacting']);
        expect(old.laws).toContain('seedSubsumesUnstored');
      }
    },
  );

  it('after an eject with nothing outstanding acked() is true and a waiter resolves (seed 371660738 opening 26): a migration cut ends the boot as outdated; with a write outstanding acked() is false and the waiter rejects outdated; the old ending breaks ackedApi', () => {
    const script = (pending: boolean) => (w: World) => {
      boot(w);
      if (pending) put(w, 'p');
      w.exec({ t: 'cut', policy: 'replay', migrate: true });
      hop(w);
      w.exec({ t: 'wait' });
      w.exec({ t: 'release' });
    };
    const clean = watched({}, script(false));
    expect([clean.w.client.ended, clean.w.client.acked()]).toEqual([
      'outdated',
      true,
    ]);
    expect(clean.w.waiters.map(settledText)).toEqual(['resolved']);
    expect(clean.reached.has('ackedAfterEject')).toBe(true);
    expect(clean.laws).toEqual([]);
    const owed = watched({}, script(true));
    expect([owed.w.client.ended, owed.w.client.acked()]).toEqual([
      'outdated',
      false,
    ]);
    expect(owed.w.waiters.map(settledText)).toEqual(['rejected:outdated']);
    expect(owed.laws).toEqual([]);
    const old = watched({ mutant: 'endingRejectsAll' }, script(false));
    expect(old.w.waiters.map(settledText)).toEqual(['rejected:outdated']);
    expect(old.laws).toEqual(['ackedApi']);
  });
});

describe('MODEL journaled client: the view as the store shows it, and the press, pinned', () => {
  it('a refused own write still in the store keeps its place in the view, newest or not: c1@2 cites the peer z@2 and is refused citation; c1@3 and c1@4 follow at p before the snapshot; c1@4 cites only c1@3, since c1@2 removed z@2 from the store; the old view (only the newest refused write applied) cites z@2 again (mintContext)', () => {
    const faithful = watched({}, (w) => {
      refusedCitingPeerThenTwo(w);
      w.settle();
    });
    expect(outsOf(faithful.w, 'c1@2')).toEqual(['citation']);
    expect(sortedCites(faithful.w, 'c1@2')).toEqual(['c1@1', 'z@2']);
    expect(citesOf(faithful.w, 'c1@3')).toEqual(['c1@2']);
    expect(citesOf(faithful.w, 'c1@4')).toEqual(['c1@3']);
    expect(faithful.reached.has('mintCites:olderRefusedRemoved')).toBe(true);
    expect(faithful.laws).toEqual([]);
    const old = watched({ mutant: 'onlyNewestRefusedInView' }, (w) => {
      refusedCitingPeerThenTwo(w);
      w.settle();
    });
    expect(sortedCites(old.w, 'c1@4')).toEqual(['c1@3', 'z@2']);
    expect(old.laws).toEqual(['mintContext']);
  });

  it('a press made after a reboot and before its first welcome is kept when the welcome is of the generation the journal holds: ready once the rest holds; comparing with what the session installed (none at a boot) releases it and breaks readiness', () => {
    const script = (w: World) => earlyPressAfterReboot(w, false);
    const faithful = watched({}, script);
    expect(instAt(faithful.w)).toBe('i1');
    expect(readyAt(faithful.w)).toEqual([false, true]);
    expect(faithful.w.client.ready()).toBe(true);
    expect(faithful.laws).toEqual([]);
    const old = watched({ mutant: 'pressComparedWithSession' }, script);
    expect(old.w.client.ready()).toBe(false);
    expect(old.laws).toEqual(['readiness']);
  });

  it('a reboot into the generation the journal holds with NO press in that boot is not ready (a press belongs to the boot that made it); starting every boot pressed, the old default, reads ready and breaks readiness', () => {
    const script = (w: World) => {
      boot(w);
      w.exec({ t: 'press', on: true });
      flush(w);
      crash(w);
      w.exec({ t: 'load' });
      w.exec({ t: 'read' });
      flush(w);
      w.exec({ t: 'connect' });
      hop(w);
      flush(w);
    };
    const faithful = watched({}, script);
    expect(instAt(faithful.w)).toBe('i1');
    expect(faithful.w.client.ready()).toBe(false);
    expect(readyAt(faithful.w).some((x) => x)).toBe(false);
    expect(faithful.laws).toEqual([]);
    const old = watched({ mutant: 'pressedAtBoot' }, script);
    expect(old.w.client.ready()).toBe(true);
    expect(old.laws).toEqual(['readiness']);
  });

  it('a press made after a reboot and before its first welcome is released when the welcome is of another generation than the one the journal holds: not ready until the member presses again; the press kept breaks readiness and readyAfterPress', () => {
    const script = (w: World) => earlyPressAfterReboot(w, true);
    const faithful = watched({}, script);
    expect(instAt(faithful.w)).toBe('i2');
    expect(faithful.w.client.ready()).toBe(false);
    expect(faithful.laws).toEqual([]);
    const again = watched({}, (w) => {
      script(w);
      w.exec({ t: 'press', on: true });
      flush(w);
    });
    expect(again.w.client.ready()).toBe(true);
    expect(again.laws).toEqual([]);
    const old = watched({ mutant: 'pressKeptAcrossGeneration' }, script);
    expect(old.laws).toEqual(['readiness', 'readyAfterPress']);
  });
});

describe('MODEL journaled client: a clear ends at its answer, pinned', () => {
  it('the schedule of the comparison in words: an own write not landed, clear, a peer frame delivered while clearing, the batch lands, the wipe: the connection is up at the delivery and closes at the wipe, the frame changed nothing, the session ends cleared there; the old behavior, a clearing session that applies or answers the frame, and one that never ends each break a law', () => {
    const at = (cfg: Cfg) => clearingRun(cfg, deliverOne, landNow);
    expect(at({})).toEqual({
      seen: {
        up: true,
        taken: ['welcome', 'peer'],
        ended: null,
        changed: false,
      },
      ended: 'cleared',
      closed: 'at the ending',
      conns: 1,
      handed: 0,
      waiters: ['rejected:cleared'],
      wiped: 1,
      laws: [],
    });
    const old = at({ mutant: 'clearEndsAtCall' });
    expect([old.seen, old.closed, old.laws]).toEqual([
      { up: false, taken: ['welcome'], ended: 'cleared', changed: false },
      'at the call',
      ['clearEnding'],
    ]);
    const applies = at({ mutant: 'clearingAppliesFrames' });
    expect([applies.seen?.changed, applies.laws]).toEqual([
      true,
      ['clearingQuiet'],
    ]);
    const answers = at({ mutant: 'clearingAnswers' });
    expect([answers.handed, answers.laws]).toEqual([1, ['closedAfterClear']]);
    const never = at({ mutant: 'clearNeverEnds' });
    expect([never.ended, never.closed, never.wiped, never.laws]).toEqual([
      null,
      'up',
      1,
      ['clearEnding'],
    ]);
  });

  it('the connection lost while clearing is gone and nothing follows: no reconnect, the session ends cleared at the wipe; a clearing session that reconnects breaks closedAfterClear and clearingQuiet', () => {
    const lost = (w: World) => {
      w.exec({ t: 'deliver' });
      w.exec({ t: 'drop' });
      w.exec({ t: 'connect' });
    };
    const at = (cfg: Cfg) => clearingRun(cfg, lost, landNow);
    expect(at({})).toEqual({
      seen: {
        up: false,
        taken: ['welcome', 'peer'],
        ended: null,
        changed: false,
      },
      ended: 'cleared',
      closed: 'while clearing',
      conns: 1,
      handed: 0,
      waiters: ['rejected:cleared'],
      wiped: 1,
      laws: [],
    });
    const again = at({ mutant: 'clearingReconnects' });
    expect([again.conns, again.laws]).toEqual([
      2,
      ['clearingQuiet', 'closedAfterClear'],
    ]);
  });

  it('the batch in flight fails while clearing: the session ends by the storage failure there and its connection closes, the waiter keeps cleared, no wipe; ending cleared anyway breaks clearEnding', () => {
    const failNow = (w: World) => {
      w.exec({ t: 'fail', landed: false });
      return w.step;
    };
    const at = (cfg: Cfg) => clearingRun(cfg, deliverOne, failNow);
    expect(at({})).toEqual({
      seen: {
        up: true,
        taken: ['welcome', 'peer'],
        ended: null,
        changed: false,
      },
      ended: 'storage',
      closed: 'at the ending',
      conns: 1,
      handed: 0,
      waiters: ['rejected:cleared'],
      wiped: 0,
      laws: [],
    });
    const over = at({ mutant: 'clearedOverStorage' });
    expect([over.ended, over.laws]).toEqual(['cleared', ['clearEnding']]);
  });

  // moved by the close's rule: the close drops the wipe that waited behind the batch, so the write stays
  // pending in storage; the run plays on to a fair end (a next boot and a settle), where it is sent
  it('close() while clearing ends the session at once and closes its connection; the batch still lands, no wipe follows and the session stays closed', () => {
    const closeNow = (w: World) => {
      w.exec({ t: 'close' });
      const s = w.step;
      w.exec({ t: 'land' });
      return s;
    };
    expect(clearingRun({}, deliverOne, closeNow, (w) => w.settle())).toEqual({
      seen: {
        up: true,
        taken: ['welcome', 'peer'],
        ended: null,
        changed: false,
      },
      ended: 'closed',
      closed: 'at the ending',
      conns: 1,
      handed: 0,
      waiters: ['rejected:cleared'],
      wiped: 0,
      laws: [],
    });
  });

  it('a clear with nothing in flight is unchanged: the wipe is stored at the call, the session ends cleared and its connection closes in that step; the old behavior is the same there', () => {
    const at = (cfg: Cfg) => {
      let call = 0;
      const { w, laws } = watched(cfg, (x) => {
        boot(x);
        put(x);
        flush(x);
        x.exec({ t: 'wait' });
        x.exec({ t: 'clear' });
        call = x.step;
        x.exec({ t: 'release' });
      });
      return [
        w.client.ended,
        w.relay.everConns[0].closedAt === call,
        w.storage.wipedAt?.[0] === call,
        w.waiters.map(settledText),
        laws,
      ];
    };
    expect(at({})).toEqual(['cleared', true, true, ['rejected:cleared'], []]);
    expect(at({ mutant: 'clearEndsAtCall' })).toEqual(at({}));
  });

  it('a clearing session tells the application nothing: a ready client clears with its write in flight; the status falls only at the release after the wipe; a clearing session that tells breaks clearingQuiet', () => {
    const at = (cfg: Cfg) => {
      let call = 0;
      let wipe = 0;
      const { w, laws } = watched(cfg, (x) => {
        boot(x);
        x.exec({ t: 'press', on: true });
        x.exec({ t: 'release' });
        put(x);
        x.exec({ t: 'clear' });
        call = x.step;
        x.exec({ t: 'release' });
        x.exec({ t: 'land' });
        wipe = x.step;
        x.exec({ t: 'release' });
      });
      const told = w.app.statuses.filter((s) => s.step > call);
      return [told.map((s) => [s.ready, s.step > wipe]), laws];
    };
    expect(at({})).toEqual([[[false, true]], []]);
    expect(at({ mutant: 'clearingTells' })).toEqual([
      [[false, false]],
      ['clearingQuiet'],
    ]);
  });
});
describe('MODEL journaled client: a close while clearing, pinned', () => {
  it('the schedule of the comparison in words: a write with its append out, clear, close, the append lands, a crash: the next boot is the same origin with the write pending and sends it; the clear is dropped, no wipe; a close that keeps the wipe breaks clearEnding', () => {
    const at = (cfg: Cfg) =>
      closeWhileClearing(cfg, (x) => {
        x.exec({ t: 'land' });
        x.exec({ t: 'release' });
      });
    expect(at({})).toEqual({
      ended: 'closed',
      next: 'same origin',
      pending: true,
      sent: true,
      wipedBy1: 0,
      laws: [],
    });
    const old = at({ mutant: 'closeKeepsWipe' });
    expect([old.next, old.pending, old.wipedBy1, old.laws]).toEqual([
      'first boot',
      false,
      1,
      ['clearEnding'],
    ]);
  });

  it('the append fails after the close: nothing of it is stored and no wipe; the next boot is the same origin and the write is not pending', () => {
    const at = (cfg: Cfg) =>
      closeWhileClearing(cfg, (x) => {
        x.exec({ t: 'fail', landed: false });
        x.exec({ t: 'release' });
      });
    const want = {
      ended: 'closed',
      next: 'same origin',
      pending: false,
      sent: false,
      wipedBy1: 0,
      laws: [],
    };
    expect(at({})).toEqual(want);
    expect(at({ mutant: 'closeKeepsWipe' })).toEqual(want);
  });

  it('a crash between the close and the landing: the append lost leaves the write unstored, the append stored at the crash leaves it pending; never a wipe', () => {
    const at = (cfg: Cfg, inflightLands: boolean) =>
      closeWhileClearing(cfg, (x) => x.exec({ t: 'crash', inflightLands }));
    expect(at({}, false)).toEqual({
      ended: 'closed',
      next: 'same origin',
      pending: false,
      sent: false,
      wipedBy1: 0,
      laws: [],
    });
    expect(at({}, true)).toEqual({
      ended: 'closed',
      next: 'same origin',
      pending: true,
      sent: true,
      wipedBy1: 0,
      laws: [],
    });
  });
});
