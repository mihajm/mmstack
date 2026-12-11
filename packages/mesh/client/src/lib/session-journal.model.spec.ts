/**
 * MODEL: a sync client that records every fact in a journal and releases a send only after its record is on
 * storage, and shows the writes that were not stored as state. A design record: it tests no library code. The model is in
 * `testing/session-journal-model.ts`; this file holds generators, properties, neutered rules and pinned rows.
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
  type AppPlan,
  type Cfg,
  type Conn,
  type Down,
  type Evidence,
  type Gen,
  type Landed,
  type Path,
  type Policy,
  type Rec,
  type S,
  type Stamp,
  type Storage,
  type Verdict,
  type Welcome,
  type Write,
  Client,
  ToyJournal,
  World as ModelWorld,
  applyRecord,
  clientFold,
  compactState,
  heldConflicts,
  isPending,
  obligations,
  floorsOf as floorsOfModel,
  initialState,
  PATHS,
  isConflict,
  isSeedLoss,
  isUnstored,
  reportKey,
  writeKey,
} from './testing/session-journal-model';

// `MESH_MODEL_COMPACT_EVERY_GROUP=1` runs every world of this file under the flag `compactAtEveryGroup`,
// for running the pinned tests under it; the file's own tests set the flag in their configuration
const ENV = (
  globalThis as { process?: { env: Record<string, string | undefined> } }
).process?.env;
const UNDER_FLAG = ENV?.['MESH_MODEL_COMPACT_EVERY_GROUP'] === '1';
class World extends ModelWorld {
  constructor(cfg: Cfg = {}, plan?: AppPlan) {
    super(UNDER_FLAG ? { ...cfg, compactAtEveryGroup: true } : cfg, plan);
  }
}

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

const pathOf = (r: number): Path => (r < 0.6 ? 'p' : 'q');

type Draw = (rng: () => number, crashes: boolean) => Act | Act[];
const PLAIN: [number, Draw][] = [
  [
    14,
    (r) => ({
      t: 'write',
      path: pathOf(r()),
      bump: r() < 0.35,
      schemaOk: r() < 0.94,
    }),
  ],
  [14, () => ({ t: 'release' })],
  [10, () => ({ t: 'land' })],
  [10, (r) => ({ t: 'relay', pick: r() })],
  [7, (r) => ({ t: 'persist', n: 1 + Math.floor(r() * 3) })],
  [10, () => ({ t: 'out' })],
  [
    11,
    (r) =>
      r() < 0.5 ? [{ t: 'deliver' }, { t: 'release' }] : { t: 'deliver' },
  ],
  [4, (r) => ({ t: 'peer', path: pathOf(r()), bump: r() < 0.5 })],
  [
    4,
    (r) => {
      const x = r();
      const policy = x < 0.6 ? 'replay' : 'discard';
      // half the cuts collect the evidence of one path
      const y = (x * 1e4) % 1;
      return y < 0.5
        ? { t: 'cut', policy, drop: pathOf(y * 2) }
        : { t: 'cut', policy };
    },
  ],
  [2, () => ({ t: 'drop' })],
  [7, () => ({ t: 'connect' })],
  [
    3,
    (r) => {
      const pick = r();
      // a third of the answers name a conflict held on storage, offered or not
      const answer: Act = {
        t: 'answer',
        pick,
        how: r() < 0.4 ? 'discard' : 'reauthor',
        ...((pick * 1e3) % 1 < 0.33 ? { stored: true } : {}),
      };
      // half the time a waiter is made and a release runs before the answer lands
      return (pick * 1e4) % 1 < 0.5
        ? [answer, { t: 'wait' }, { t: 'release' }]
        : answer;
    },
  ],
  [2, () => ({ t: 'wait' })],
  [5, (r) => ({ t: 'compacting', on: r() < 0.5 })],
  [2, (r) => ({ t: 'press', on: r() < 0.5 })],
  [0.5, (r) => ({ t: 'lineage', empty: r() < 0.5 })],
  [1, () => ({ t: 'evict' })],
  [0.5, (r) => ({ t: 'fail', landed: r() < 0.5 })],
  [
    2.5,
    (r, crashes) =>
      crashes
        ? { t: 'crash', inflightLands: r() < 0.5, keepConn: r() < 0.3 }
        : { t: 'release' },
  ],
  [0.8, (r, crashes) => (crashes ? { t: 'relayCrash' } : { t: 'out' })],
  [3, () => ({ t: 'load' })],
  [3, (r) => ({ t: 'read', unreadable: r() < 0.08 })],
  [3.5, (r) => ({ t: 'compact', fails: r() < 0.04, prune: r() < 0.7 })],
  [0.25, () => ({ t: 'clear' })],
];
// shaped openings for rare shapes, each played into whatever state the run is in; every sweep also plays each
// opening forced into some runs
const OPENINGS: [number, Draw][] = [
  // the host refuses one frame and admits the next, and the refusal's record may be lost
  [
    0.8,
    (r, crashes) => [
      ...twoWrites('p', 'q'),
      { t: 'compacting', on: true },
      { t: 'relay', pick: r() },
      { t: 'compacting', on: false },
      { t: 'relay', pick: r() },
      { t: 'deliver' },
      ...(crashes
        ? ([
            { t: 'crash', inflightLands: false },
            { t: 'load' },
            { t: 'read' },
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            { t: 'relay', pick: 0.99 },
            { t: 'deliver' },
            { t: 'release' },
          ] as Act[])
        : ([{ t: 'land' }] as Act[])),
    ],
  ],
  // a write (or a chain of two) whose predecessor is refused while it waits offline across a cut
  [
    0.6,
    (r) => [
      ...(r() < 0.5 ? chain(3) : twoWrites('p', 'p')),
      { t: 'compacting', on: true },
      { t: 'relay', pick: r() },
      { t: 'deliver' },
      { t: 'drop' },
      { t: 'compacting', on: false },
      { t: 'land' },
      { t: 'release' },
      { t: 'land' },
      ...(r() < 0.6 ? ([{ t: 'cut', policy: 'replay' }] as Act[]) : []),
      { t: 'connect' },
    ],
  ],
  // a bumped write acknowledged in a lineage at index 0, then a new lineage at index 0, then a write at that path
  [
    0.5,
    () => [
      ...newLineageInstall(),
      { t: 'write', path: 'p', bump: true, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      ...newLineageInstall(),
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
    ],
  ],
  // a crash that keeps the connection with a frame on it; the reboot's hello is taken before that frame
  [
    0.5,
    (r, crashes) =>
      crashes
        ? [
            { t: 'drop' },
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            { t: 'write', path: 'p', bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
            { t: 'crash', inflightLands: true, keepConn: true },
            { t: 'load' },
            { t: 'read' },
            { t: 'land' },
            { t: 'release' },
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'relay', pick: 0 },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
          ]
        : [{ t: 'release' }],
  ],
  // an own write refused for a peer's bump, its conflict discarded, and a waiter made before the answer lands
  [
    0.6,
    (r) => [
      ...drain(),
      { t: 'peer', path: 'p', bump: true },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'answer', pick: r(), how: 'discard' },
      { t: 'wait' },
      { t: 'release' },
    ],
  ],
  // a bumped write acknowledged, then a compaction while it still holds a floor
  [
    0.6,
    (r) => [
      { t: 'connect' },
      ...drain(),
      { t: 'write', path: pathOf(r()), bump: true, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'compact', fails: false, prune: r() < 0.7 },
    ],
  ],
  // a refusal makes a snapshot owed; a write is handed over behind the hello; the host refuses it at once while the
  // snapshot is on its way, and the snapshot installs on the same connection before the refusal is taken
  [
    0.6,
    () => [
      ...drain(),
      { t: 'write', path: 'q', bump: false, schemaOk: false },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'deliver' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
    ],
  ],
  // a version gap stalls the settled prefix; a replayed pair goes out, the first is admitted and the connection is
  // lost before its echo; the reconnect's delta names it, and the second is pre-checked against that delta
  [
    0.5,
    () => [
      { t: 'drop' },
      { t: 'connect' },
      ...drain(),
      { t: 'write', path: 'q', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      ...drain(),
      { t: 'drop' },
      ...twoWrites('p', 'p'),
      { t: 'cut', policy: 'replay' },
      ...connectAndInstall(),
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      ...connectAndInstall(),
    ],
  ],
  // an own write admitted in one lineage, a new lineage, a write citing it, a cut that collects its path: the old
  // lineage's settled prefix is no evidence in the new one
  [
    0.5,
    () => [
      { t: 'drop' },
      { t: 'connect' },
      ...drain(),
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      ...drain(),
      { t: 'lineage' },
      ...connectAndInstall(),
      { t: 'drop' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: false },
      { t: 'cut', policy: 'replay', drop: 'p' },
      ...connectAndInstall(),
    ],
  ],
  // an own write admitted, the next one made offline cites it, a peer bump and a cut collect its path: only the
  // settled prefix, ending exactly at the cited version, covers it
  [
    0.5,
    () => [
      { t: 'drop' },
      { t: 'connect' },
      ...drain(),
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      ...drain(),
      { t: 'drop' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: true },
      { t: 'cut', policy: 'replay', drop: 'p' },
      ...connectAndInstall(),
    ],
  ],
  // the relay dies with an admission that was not durable yet
  [
    0.6,
    (r, crashes) => [
      { t: 'relay', pick: r() },
      crashes ? { t: 'relayCrash' } : { t: 'out' },
    ],
  ],
  // a room stored as empty: a seed carrying an offline write, a dependent minted behind it, the seed admitted
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: r() < 0.4, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: r() < 0.4, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      ...drain(),
    ],
  ],
  // a peer creates the room first: the seed hears seeded, its carried entry and its dependent are discarded
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: 'q', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: pathOf(r()), bump: false },
      ...drain(),
    ],
  ],
  // a crashed boot's seed still in flight when a peer creates the room: the reboot finds it contested and sends it
  // again, and the relay's answer decides
  [
    0.4,
    (r, crashes) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      ...(crashes
        ? ([
            { t: 'crash', inflightLands: true, keepConn: r() < 0.5 },
            { t: 'load' },
            { t: 'read' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : ([{ t: 'drop' }] as Act[])),
      { t: 'peer', path: 'p', bump: false },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'relay', pick: 0 },
      ...drain(),
    ],
  ],
  // an empty room evicted on disconnect while its seed is pending: the next join creates a new lineage and a new
  // seed supersedes the old one
  [
    0.4,
    (r) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'drop' },
      { t: 'evict' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // the seed's admission is lost in a relay crash: the room is empty again, the seed is still pending and goes again
  [
    0.4,
    (r, crashes) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'relay', pick: 0.99 },
      crashes ? { t: 'relayCrash' } : { t: 'drop' },
      ...(r() < 0.5 ? ([{ t: 'peer', path: 'q', bump: false }] as Act[]) : []),
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // a live seed carrying a refused write (a conflict for a peer's bump, or a schema refusal), then a crash before its
  // acknowledgement: the reboot settles it, and the conflict is subsumed
  [
    0.4,
    (r, crashes) => [
      ...drain(),
      { t: 'write', path: 'p', bump: false, schemaOk: r() < 0.6 },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: true },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'relay', pick: 0.99 },
      ...(crashes
        ? ([
            { t: 'crash', inflightLands: true, keepConn: r() < 0.3 },
            { t: 'load' },
            { t: 'read' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // the seed never reaches the relay, a peer fills the room and a cut makes a new instance: the seed is fenced
  [
    0.4,
    (r) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'drop' },
      { t: 'peer', path: 'p', bump: false },
      { t: 'cut', policy: r() < 0.5 ? 'replay' : 'discard' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // the seed admitted and its echo lost; a cut: the newer generation's receipts name it, and the dependent goes on
  // as an ordinary write of the seed's generation
  [
    0.4,
    (r) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      { t: 'cut', policy: r() < 0.7 ? 'replay' : 'discard' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // the host refuses the seed in an empty room; a write made after the loss waits for the next welcome
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'deliver' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.5 ? ([{ t: 'peer', path: 'q', bump: false }] as Act[]) : []),
      ...drain(),
    ],
  ],
  // a conflict carried by a seed whose group is submitted and not landed: answers and a waiter in that window
  [
    0.4,
    (r) => [
      ...drain(),
      { t: 'peer', path: 'p', bump: true },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'answer', pick: r(), how: 'reauthor', stored: true },
      { t: 'answer', pick: r(), how: 'discard' },
      { t: 'wait' },
      { t: 'release' },
      ...drain(),
    ],
  ],
  // a seed's echo taken and its acked not yet landed while a dependent waits; a release runs before the land
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'release' },
      ...drain(),
    ],
  ],
  // a live conflict carried by a seed the host refuses; an answer may be tried while it is hidden; the
  // next installing welcome may be the same instance, a new lineage (evicted room) or a room a peer filled
  [
    0.4,
    (r) => [
      ...drain(),
      { t: 'peer', path: 'p', bump: true },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.6
        ? ([
            {
              t: 'answer',
              pick: r(),
              how: r() < 0.5 ? 'reauthor' : 'discard',
              stored: true,
            },
          ] as Act[])
        : []),
      ...(r() < 0.3
        ? ([{ t: 'drop' }, { t: 'evict' }, { t: 'connect' }] as Act[])
        : r() < 0.5
          ? ([{ t: 'peer', path: 'q', bump: false }] as Act[])
          : []),
      ...drain(),
    ],
  ],
  // a seed (carrying a live conflict half the time) hears 'seeded', a write is made before the
  // snapshot that loss asks for installs; the next installing welcome is the debt answer (not empty) or a new empty
  // lineage's, whose seed holds what the store still holds
  [
    0.4,
    (r) => [
      ...(r() < 0.5
        ? ([
            { t: 'peer', path: 'p', bump: true },
            { t: 'write', path: 'p', bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'peer', path: 'p', bump: false },
      { t: 'persist', n: 9 },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.5
        ? ([{ t: 'lineage', empty: true }, { t: 'connect' }] as Act[])
        : []),
      ...drain(),
    ],
  ],
  // across a reboot: a seed carrying an offline write (and a live conflict half the time) with a dependent
  // hears 'seeded'; a crash; the reboot's first welcome is the room the peer filled (a snapshot that is not empty) or a
  // new empty lineage's
  [
    0.4,
    (r) => [
      ...(r() < 0.5
        ? ([
            { t: 'peer', path: 'p', bump: true },
            { t: 'write', path: 'p', bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: false },
      { t: 'persist', n: 9 },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'crash', inflightLands: r() < 0.5, keepConn: r() < 0.3 },
      ...(r() < 0.5 ? ([{ t: 'lineage', empty: true }] as Act[]) : []),
      { t: 'load' },
      { t: 'read' },
      { t: 'land' },
      { t: 'release' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // contested: the host refuses a seed carrying an offline write; a peer fills the room; the debt answer
  // (a snapshot of the same instance that is not empty) replaces the store; a write may follow (its content is in the
  // store); then the resend hears 'seeded', or a new empty lineage supersedes the seed first; after 'seeded' a new empty
  // lineage may come before the next snapshot
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: false },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.5
        ? ([
            { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      ...(r() < 0.3
        ? ([{ t: 'lineage', empty: true }, { t: 'connect' }] as Act[])
        : ([
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            ...(r() < 0.5
              ? ([{ t: 'lineage', empty: true }, { t: 'connect' }] as Act[])
              : []),
          ] as Act[])),
      ...drain(),
    ],
  ],
  // a migration cut leaves an empty room empty with a newer schema version. Half the runs cut
  // before the hello, which the relay rejects `schema`; half cut after the hello was judged at the old version, so the
  // cut's empty welcome supersedes the seed the hello's welcome minted and the new seed (carrying a pending write,
  // sometimes with a dependent and a waiter) is dropped `schema`. Either way the session ends as outdated; sometimes
  // the ended boot is told to reconnect; then the same client boots again, or one with the newer schema, sometimes
  // after a peer filled the room. Weight 0: only forced, so no other run's schedule changes
  [
    0,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...(r() < 0.5
        ? ([
            { t: 'cut', policy: 'replay', migrate: true },
            ...connectAndInstall(),
          ] as Act[])
        : ([
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'cut', policy: 'replay', migrate: true },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])),
      ...(r() < 0.6
        ? ([
            { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      ...(r() < 0.5 ? ([{ t: 'wait' }] as Act[]) : []),
      { t: 'relay', pick: 0.99 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.5
        ? ([
            { t: 'drop' },
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'release' },
          ] as Act[])
        : []),
      ...(r() < 0.4
        ? ([
            { t: 'peer', path: 'q', bump: false },
            { t: 'persist', n: 9 },
          ] as Act[])
        : []),
      ...((upgrade: boolean, second: number): Act[] => [
        ...secondEnding(second),
        {
          t: 'crash',
          inflightLands: true,
          ...(upgrade ? { upgrade: true } : {}),
        },
      ])(r() < 0.5, r()),
      { t: 'load' },
      { t: 'read' },
      { t: 'land' },
      { t: 'release' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // a seed handed over on a connection the crash keeps, then a boot of the newer schema
  // (no migration) whose hello the relay takes before or after the old copy; displacement decides whether the old
  // copy can still be admitted. Weight 0: only forced, so no other run's schedule changes
  [
    0,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.6
        ? ([
            { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      {
        t: 'crash',
        inflightLands: r() < 0.5,
        upgrade: true,
        keepConn: true,
      },
      { t: 'load' },
      { t: 'read' },
      { t: 'land' },
      { t: 'release' },
      { t: 'connect' },
      ...(r() < 0.5
        ? ([
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            { t: 'relay', pick: 0 },
            { t: 'persist', n: 9 },
          ] as Act[])
        : ([
            { t: 'relay', pick: 0 },
            { t: 'persist', n: 9 },
          ] as Act[])),
      ...drain(),
    ],
  ],
  // as above, but the upgraded boot's hello is taken first and
  // its new seed is handed over and admitted (raising the room's version) before the relay takes the old seed's copy
  // from the kept connection, so a relay that keeps a displaced connection drops that copy `schema`. Weight 0: only
  // forced, so no other run's schedule changes
  [
    0,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.6
        ? ([
            { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      {
        t: 'crash',
        inflightLands: r() < 0.5,
        upgrade: true,
        keepConn: true,
      },
      { t: 'load' },
      { t: 'read' },
      { t: 'land' },
      { t: 'release' },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'relay', pick: 0 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      ...drain(),
    ],
  ],
  // openings 29 and 30 are forced only (weight 0: no random schedule draws them, so every seeded schedule from before
  // them is unchanged). The host refuses one frame and admits the next, and both answers are lost with the
  // connection, no crash: the reconnect's welcome is a delta, which the replay bar does not read, so the refused
  // write is sent again and hears `order` behind the admitted version
  [
    0,
    () => [
      ...connectAndInstall(),
      ...drain(),
      ...twoWrites('p', 'q'),
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'release' },
      { t: 'land' },
      { t: 'release' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // the same refusal and admission, lost with the connection, then a replay cut: the new generation has admitted
  // nothing of the origin, so only the bound from the cut bars the refused write at the snapshot
  [
    0,
    () => [
      ...connectAndInstall(),
      ...drain(),
      ...twoWrites('p', 'q'),
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      { t: 'cut', policy: 'replay' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // openings 31 and 32 are forced only as well. A verdict stored for a later write before the verdict of an earlier
  // one: the earlier write bumps at p, where the host lets no client bump, so only the relay refuses it, after the
  // install hands it over; the later one cites an own value at q that a peer superseded before the cut, so the
  // install itself judges it. Two conflicts are held, stored out of write order
  [
    0,
    () => [
      ...connectAndInstall(),
      ...drain(),
      { t: 'write', path: 'q', bump: false, schemaOk: true },
      ...drain(),
      { t: 'policy', path: 'p', bump: false },
      { t: 'drop' },
      { t: 'write', path: 'p', bump: true, schemaOk: true },
      { t: 'write', path: 'q', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'q', bump: true },
      { t: 'cut', policy: 'replay', drop: 'q' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // an eject with nothing outstanding: everything settles, then a migration cut ends the boot as outdated; a waiter
  // made after the ending resolves
  [
    0,
    () => [
      ...connectAndInstall(),
      ...drain(),
      ...drain(),
      { t: 'cut', policy: 'replay', migrate: true },
      ...drain(),
      { t: 'wait' },
      { t: 'release' },
    ],
  ],
];
// the first ending stands: an ended session meets a second ending (a failing compaction, a clear),
// with waiters before and after it
function secondEnding(x: number): Act[] {
  if (x < 0.3)
    return [
      { t: 'compact', fails: true, prune: true },
      { t: 'wait' },
      { t: 'release' },
    ];
  if (x < 0.5)
    return [{ t: 'wait' }, { t: 'clear' }, { t: 'wait' }, { t: 'release' }];
  if (x < 0.6)
    return [
      { t: 'wait' },
      { t: 'compact', fails: true, prune: false },
      { t: 'wait' },
      { t: 'release' },
    ];
  return [];
}
// a few rounds that let pending work settle when the connection is up
function drain(): Act[] {
  return Array.from({ length: 3 }, (): Act[] => [
    { t: 'land' },
    { t: 'release' },
    { t: 'relay', pick: 0.99 },
    { t: 'persist', n: 9 },
    { t: 'out' },
    { t: 'out' },
    { t: 'deliver' },
    { t: 'deliver' },
    { t: 'land' },
    { t: 'release' },
  ]).flat();
}
function connectAndInstall(): Act[] {
  return [
    { t: 'connect' },
    { t: 'relay', pick: 0.99 },
    { t: 'persist', n: 9 },
    { t: 'out' },
    { t: 'deliver' },
    { t: 'land' },
    { t: 'release' },
  ];
}
function newLineageInstall(): Act[] {
  return [
    { t: 'lineage' },
    { t: 'connect' },
    { t: 'relay', pick: 0.99 },
    { t: 'persist', n: 9 },
    { t: 'out' },
    { t: 'deliver' },
    { t: 'land' },
    { t: 'release' },
  ];
}
function chain(n: number): Act[] {
  return Array.from({ length: n }, (): Act[] => [
    { t: 'write', path: 'p', bump: false, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
  ]).flat();
}
function twoWrites(a: Path, b: Path): Act[] {
  return [
    { t: 'write', path: a, bump: false, schemaOk: true },
    { t: 'write', path: b, bump: false, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
    { t: 'land' },
    { t: 'release' },
  ];
}
const WEIGHTS: [number, Draw][] = [...PLAIN, ...OPENINGS];
const TOTAL = WEIGHTS.reduce((n, [x]) => n + x, 0);

// the acts an opening drew: a dismissal is never spliced inside one, so its timing stays as written
const OPENING_ACTS = new WeakSet<Act>();
function schedule(
  rng: () => number,
  steps: number,
  crashes: boolean,
  force?: number,
): Act[] {
  const acts: Act[] = [
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
    { t: 'connect' },
  ];
  const at = force === undefined ? -1 : Math.floor(rng() * steps * 0.6);
  for (let i = 0; i < steps; i++) {
    if (i === at) {
      const drawn = [OPENINGS[force as number][1](rng, crashes)].flat();
      drawn.forEach((a) => OPENING_ACTS.add(a));
      acts.push(...drawn);
    }
    let x = rng() * TOTAL;
    const pick = WEIGHTS.find(([wt]) => (x -= wt) < 0) ?? WEIGHTS[0];
    const drawn = [pick[1](rng, crashes)].flat();
    if (OPENINGS.includes(pick)) drawn.forEach((a) => OPENING_ACTS.add(a));
    acts.push(...drawn);
  }
  return acts;
}

// the floors round, its own seeds and stream: an own write at a path is acknowledged by its
// echo, or by the receipts of a reconnect into the generation held (the echo lost with its connection); then maybe a
// replay cut installed (the own evidence), maybe a peer bump and a policy that forbids the clients to bump there, maybe
// a compaction; a crash; edits held before the reboot's welcome; then a short random tail. It reaches the held edit
// after a cut and after a compaction (E1) and the plain write under a policy that forbids a bump (E7)
function floorsRound(rng: () => number): Act[] {
  const path = pathOf(rng());
  const acts: Act[] = [
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
    ...connectAndInstall(),
    ...drain(),
    { t: 'write', path, bump: true, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
  ];
  if (rng() < 0.5) acts.push(...drain());
  else
    acts.push(
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      ...connectAndInstall(),
      ...drain(),
    );
  if (rng() < 0.6) acts.push({ t: 'cut', policy: 'replay' }, ...drain());
  if (rng() < 0.3) acts.push({ t: 'peer', path, bump: true }, ...drain());
  if (rng() < 0.4) acts.push({ t: 'policy', path, bump: false });
  if (rng() < 0.6)
    acts.push(
      { t: 'compact', fails: false, prune: rng() < 0.5 },
      { t: 'land' },
      { t: 'release' },
    );
  acts.push(
    { t: 'crash', inflightLands: rng() < 0.5 },
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
  );
  for (let n = 1 + Math.floor(rng() * 2); n > 0; n--)
    acts.push(
      {
        t: 'write',
        path: rng() < 0.8 ? path : pathOf(rng()),
        bump: rng() < 0.3,
        schemaOk: true,
      },
      { t: 'land' },
      { t: 'release' },
    );
  acts.push(...connectAndInstall(), ...drain());
  acts.forEach((a) => OPENING_ACTS.add(a));
  const total = PLAIN.reduce((n, [x]) => n + x, 0);
  for (let i = 0; i < 20; i++) {
    let x = rng() * total;
    const pick = PLAIN.find(([wt]) => (x -= wt) < 0) ?? PLAIN[0];
    acts.push(...[pick[1](rng, true)].flat());
  }
  return acts;
}

// the floors round enumerated: the same shape at path p with every branch fixed in
// turn instead of drawn, and no random tail: acknowledged by the echo or by the receipts of a reconnect; a replay cut
// installed or not; a peer bump or not; a policy that forbids the clients to bump there or not; no compaction, one
// without prune, one with; a crash whose in-flight batch lands or not, that keeps the old connection open or not; a
// plain or a bumped held edit at p. 384 fixed schedules, run with a quiet application (no hook writes)
function floorsChoices(i: number): Act[] {
  const bit = (n: number) => Math.floor(i / 2 ** n) % 2 === 1;
  const compact = Math.floor(i / 2 ** 7) % 3;
  const acts: Act[] = [
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
    ...connectAndInstall(),
    ...drain(),
    { t: 'write', path: 'p', bump: true, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
  ];
  if (!bit(0)) acts.push(...drain());
  else
    acts.push(
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      ...connectAndInstall(),
      ...drain(),
    );
  if (bit(1)) acts.push({ t: 'cut', policy: 'replay' }, ...drain());
  if (bit(2)) acts.push({ t: 'peer', path: 'p', bump: true }, ...drain());
  if (bit(3)) acts.push({ t: 'policy', path: 'p', bump: false });
  if (compact)
    acts.push(
      { t: 'compact', fails: false, prune: compact === 2 },
      { t: 'land' },
      { t: 'release' },
    );
  acts.push(
    { t: 'crash', inflightLands: bit(4), keepConn: bit(6) },
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
    { t: 'write', path: 'p', bump: bit(5), schemaOk: true },
    { t: 'land' },
    { t: 'release' },
    ...connectAndInstall(),
    ...drain(),
  );
  acts.forEach((a) => OPENING_ACTS.add(a));
  return acts;
}
const FLOORS_CHOICES = 2 ** 7 * 3;

// the conflict round: held conflicts whose verdicts arrive in another order than the
// writes were made in. c1@1 at q is admitted; the host forbids the clients to bump at q and c1@2 bumps there, refused
// (a gap in c1's admitted run, so a later dot is covered only while the relay knows it explicitly); c1@3 at p is
// admitted; offline, a peer write replaces it at p, the client bumps q again (refused when it is sent) and writes at p
// citing c1@3; a replay cut collects p's dots, so the next install's pre-check finds the writes at p uncovered and
// judges them in its group, before the relay refuses the bump at q. Fixed choices: the peer write bumped or not; one or
// two writes at p; the bump at q before or after them; a compaction before the reconnect or not; a crash and reboot
// before it or not; the in-flight batch landing at that crash or not. 64 fixed schedules, a quiet application
function conflictChoices(i: number): Act[] {
  const bit = (n: number) => Math.floor(i / 2 ** n) % 2 === 1;
  const settle = (): Act[] => [{ t: 'land' }, { t: 'release' }, ...drain()];
  const bumpQ: Act[] = [
    { t: 'write', path: 'q', bump: true, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
  ];
  const atP: Act[] = [
    { t: 'write', path: 'p', bump: false, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
  ];
  const acts: Act[] = [
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
    ...connectAndInstall(),
    ...drain(),
    { t: 'write', path: 'q', bump: false, schemaOk: true },
    ...settle(),
    { t: 'policy', path: 'q', bump: false },
    { t: 'write', path: 'q', bump: true, schemaOk: true },
    ...settle(),
    { t: 'write', path: 'p', bump: false, schemaOk: true },
    ...settle(),
    { t: 'drop' },
    { t: 'peer', path: 'p', bump: bit(0) },
    { t: 'persist', n: 9 },
    ...(bit(2) ? [] : bumpQ),
    ...atP,
    ...(bit(1) ? atP : []),
    ...(bit(2) ? bumpQ : []),
    { t: 'cut', policy: 'replay', drop: 'p' },
    { t: 'persist', n: 9 },
  ];
  if (bit(3))
    acts.push(
      { t: 'compact', fails: false, prune: true },
      { t: 'land' },
      { t: 'release' },
    );
  if (bit(4))
    acts.push(
      { t: 'crash', inflightLands: bit(5) },
      { t: 'load' },
      { t: 'read' },
      { t: 'land' },
      { t: 'release' },
    );
  acts.push(...connectAndInstall(), ...drain(), ...drain());
  acts.forEach((a) => OPENING_ACTS.add(a));
  return acts;
}
const CONFLICT_CHOICES = 2 ** 6;
function* conflictsEnumerated(cfg: Cfg, checks: Check[]) {
  for (let i = 0; i < CONFLICT_CHOICES; i++)
    yield run(cfg, 2000003 + i, checks, { fixed: conflictChoices(i) });
}
// the first seeds of the sweep with a waiter opened at every write (`whenAcked` is judged only where a
// waiter is pending)
const WAITED_SEEDS = 100;
function* waitedProbes(cfg: Cfg, checks: Check[]) {
  for (let s = 1; s <= WAITED_SEEDS; s++)
    yield run(cfg, s * 7919, checks, { waits: true });
}
function* floorsEnumerated(cfg: Cfg, checks: Check[]) {
  for (let i = 0; i < FLOORS_CHOICES; i++)
    yield run(cfg, 1000003 + i, checks, { fixed: floorsChoices(i) });
}

function planOf(rng: () => number): AppPlan {
  // 64 draws once spent on report hooks that threw: still drawn, so every schedule stays as it was
  for (let i = 0; i < 64; i++) rng();
  const writes = Array.from({ length: 64 }, () =>
    rng() < 0.2 ? { path: pathOf(rng()), bump: rng() < 0.3 } : null,
  );
  return {
    writeOnStatus: (n) => (n < 64 ? writes[n] : null),
  };
}
// the application's dismissals, from a second stream so the schedule's own draws are unchanged: at
// arbitrary steps, and half the time right before a crash; never inside an opening (a dismissal submits a record,
// which would shift the batches an opening's lands are written against)
function withDismissals(acts: readonly Act[], seed: number): Act[] {
  const rng = rngOf(seed ^ 0x5bd1e995);
  const out: Act[] = [];
  for (const a of acts) {
    const x = rng();
    if (!OPENING_ACTS.has(a) && (a.t === 'crash' ? x < 0.5 : x < 0.05))
      out.push({ t: 'dismiss', pick: rng() });
    out.push(a);
  }
  return out;
}

// the host's policy on bumps, from a third stream so the schedule's and the dismissals' draws are
// unchanged: now and then it switches whether the clients may bump at a path; never inside an opening
function withPolicy(acts: readonly Act[], seed: number): Act[] {
  const rng = rngOf(seed ^ 0x27d4eb2f);
  const may = new Map<Path, boolean>();
  const out: Act[] = [];
  for (const a of acts) {
    if (!OPENING_ACTS.has(a) && rng() < 0.02) {
      const path = pathOf(rng());
      const bump = !(may.get(path) ?? true);
      may.set(path, bump);
      out.push({ t: 'policy', path, bump });
    }
    out.push(a);
  }
  return out;
}

type Probe = {
  readonly w: World;
  label?: string;
  broken: Map<string, string>;
  reached: Set<string>;
  seen: {
    received: number;
    recvSteps: number[];
    waiters: Map<object, string>;
    seedWaiters: Map<object, string>;
    endings: Map<number, string>;
    endWaiters: Set<object>;
  };
};
type Check = (p: Probe) => void;

function fail(p: Probe, law: string, why: string): void {
  if (!p.broken.has(law)) p.broken.set(law, `${why} (step ${p.w.step})`);
}
const probeOf = (w: World): Probe => ({
  w,
  broken: new Map(),
  reached: new Set(),
  seen: {
    received: 0,
    recvSteps: [],
    waiters: new Map(),
    seedWaiters: new Map(),
    endings: new Map(),
    endWaiters: new Set(),
  },
});

type RunOpts = {
  steps?: number;
  crashes?: boolean;
  crashAt?: number;
  force?: number;
  shaped?: boolean;
  // a fixed schedule, run with a quiet application
  fixed?: Act[];
  // a waiter opened right after every write, inserted after the other streams drew, so no draw moves
  waits?: boolean;
};
function run(cfg: Cfg, seed: number, checks: Check[], o: RunOpts = {}): Probe {
  const rng = rngOf(seed);
  const drawn = o.fixed
    ? [...o.fixed]
    : o.shaped
      ? floorsRound(rng)
      : schedule(rng, o.steps ?? 90, o.crashes ?? true, o.force);
  if (o.crashAt !== undefined)
    drawn.splice(o.crashAt, 0, {
      t: 'crash',
      inflightLands: seed % 2 === 0,
      keepConn: seed % 3 === 0,
    });
  const w = new World(cfg, o.fixed ? undefined : planOf(rng));
  const streams = withPolicy(withDismissals(drawn, seed), seed);
  const acts = o.waits
    ? streams.flatMap((a): Act[] =>
        a.t === 'write' ? [a, { t: 'wait' }] : [a],
      )
    : streams;
  const p = probeOf(w);
  p.label = `seed ${seed}${o.crashAt === undefined ? '' : ` crash at ${o.crashAt}`}${o.force === undefined ? '' : ` opening ${o.force}`}${o.shaped ? ' floors round' : ''}${o.fixed ? ' fixed' : ''}${o.waits ? ' waits' : ''}`;
  w.onStep = () => {
    for (const c of checks) if (!ENDS.has(c)) c(p);
  };
  for (const a of acts) w.exec(a);
  const quiet = w.settle();
  SETTLED.add(p);
  if (!quiet) fail(p, 'quiesce', 'settle did not reach a quiet state');
  for (const c of checks) if (ENDS.has(c)) c(p);
  return p;
}
const ENDS = new Set<Check>();

type Sweep = {
  laws: string[];
  examples: string[];
  reached: Set<string>;
  // how many runs reached each behavior
  counts: Map<string, number>;
};
function collect(probes: Iterable<Probe>): Sweep {
  const laws = new Map<string, string>();
  const reached = new Set<string>();
  const counts = new Map<string, number>();
  for (const p of probes) {
    for (const [l, why] of p.broken)
      if (!laws.has(l)) laws.set(l, `${why} [${p.label}]`);
    p.reached.forEach((x) => {
      reached.add(x);
      counts.set(x, (counts.get(x) ?? 0) + 1);
    });
  }
  const sorted = [...laws.keys()].sort();
  return {
    laws: sorted,
    examples: sorted.map((l) => `${l}: ${laws.get(l)}`),
    reached,
    counts,
  };
}

// DEFENSE, outside the rules: a relay that drops an ordinary write `schema` (a faithful relay never does)
// and whose welcomes carry no schema version, so a member older than the room installs a migration cut's welcome and
// its seed meets the room's version at the schema step (a race that a faithful relay closes)
const DEFENSE: Cfg = {
  relayDropsOrdinarySchema: true,
  relayWelcomeOmitsSchema: true,
};
const SEEDS = 300;
const CRASH_SEEDS = 12;
const CRASH_STEPS = 40;
const FORCED = 30;
const FLOORS_ROUNDS = 40;
function* probes(
  cfg: Cfg,
  checks: Check[],
  seeds = SEEDS,
  crashSeeds = CRASH_SEEDS,
) {
  for (let s = 1; s <= seeds; s++) yield run(cfg, s * 7919, checks);
  for (let s = 1; s <= crashSeeds; s++)
    for (let k = 0; k <= CRASH_STEPS + 5; k++)
      yield run(cfg, s * 104729, checks, {
        steps: CRASH_STEPS,
        crashes: false,
        crashAt: k,
      });
  for (let s = 1; s <= FORCED; s++)
    for (let o = 0; o < OPENINGS.length; o++)
      yield run(cfg, s * 15485863 + o, checks, { force: o });
  for (let s = 1; s <= FLOORS_ROUNDS; s++)
    yield run(cfg, s * 32452843, checks, { shaped: true });
}
const sweep = (
  cfg: Cfg,
  checks: Check[],
  seeds?: number,
  crashSeeds?: number,
): Sweep => collect(probes(cfg, checks, seeds, crashSeeds));

type J = Storage<Rec, S>;
const own = (o: string) => !o.startsWith('z');
// the group of each stored record, by the environment's stamps: the boot that wrote it and its submit call
const GROUP = new WeakMap<Rec, string>();
const groupOf = (b: Landed<Rec>, i: number): string =>
  `${b.boot}/${b.stamps?.[i]?.grp ?? `${b.seq}.${i}`}`;
const recsOf = (bs: readonly Landed<Rec>[]): Rec[] =>
  bs.flatMap((b) => {
    b.recs.forEach((r, i) => GROUP.set(r, groupOf(b, i)));
    return b.recs;
  });
// a journal's landed batches split at its clears: a clear's snapshot hides every sequence number at or below it
function segments(st: J): Landed<Rec>[][] {
  const out: Landed<Rec>[][] = st.clears.map(() => []);
  out.push([]);
  for (const b of st.history)
    out[st.clears.filter((c) => c < b.seq).length].push(b);
  return out;
}
const liveSeg = (st: J): Landed<Rec>[] => {
  const s = segments(st);
  return s[s.length - 1];
};
// every record that ever reached any storage
const stored = (w: World): Rec[] =>
  w.journals().flatMap((st) => recsOf(st.history));
const currentJ = (w: World): J => w.client.journal?.storage ?? w.storage;
const live = (w: World): Rec[] => recsOf(liveSeg(currentJ(w)));
const allSegs = (w: World): Landed<Rec>[][] => w.journals().flatMap(segments);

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

// the cut policies of a lineage that took effect (a relay crash loses a cut that was not durable yet):
// policies[k - 1] made index k
const policiesOf = (w: World, lineage: string): Policy[] =>
  w.relay.cuts
    .filter((c) => c.lineage === lineage && !c.lost)
    .map((c) => c.policy);

type Place = {
  readonly lineage: string;
  readonly index: number;
  readonly inst: string;
};
// a pending write survives into `g` iff every cut between its generation and `g` was a replay
function chainKeeps(w: World, b: Place, g: Place): boolean {
  if (b.lineage !== g.lineage || b.index > g.index) return false;
  const pol = policiesOf(w, g.lineage);
  for (let k = b.index + 1; k <= g.index; k++)
    if (pol[k - 1] !== 'replay') return false;
  return true;
}

// each stored write's generation: its own, or the first stored `adopted` after it
function bindings(recs: readonly Rec[]): Map<string, Place> {
  const out = new Map<string, Place>();
  let waiting: string[] = [];
  for (const r of recs) {
    if (r.k === 'write') {
      if (r.w.inst === '') waiting.push(writeKey(r.w));
      else out.set(writeKey(r.w), r.w);
    } else if (r.k === 'adopted') {
      for (const k of waiting) out.set(k, r.gen);
      waiting = [];
    }
  }
  return out;
}

// what storage says at each stored `adopted`: the writes pending just before it and what its batch settles
type InstallView = {
  readonly adopted: Rec & { k: 'adopted' };
  readonly gen: Gen;
  // whether the `adopted` is the first record of its install group
  readonly adoptedFirst: boolean;
  // the welcome this adoption recorded, matched by content (see `welcomeFor`)
  readonly welcome: Welcome | undefined;
  readonly batch: Landed<Rec>;
  readonly pending: readonly string[];
  readonly place: ReadonlyMap<string, Place>;
  readonly ackedHere: ReadonlySet<string>;
  readonly judgedHere: ReadonlyMap<string, Verdict>;
  // the seed pending just before the group, what it parked, and the seed records of the group itself
  readonly seedBefore: string | null;
  readonly parkedBefore: ReadonlySet<string>;
  readonly seedsHere: readonly (Rec & { k: 'seed' })[];
};
function installs(w: World, seg: readonly Landed<Rec>[]): InstallView[] {
  const order: string[] = [];
  const settled = new Set<string>();
  const place = new Map<string, Place>();
  let waiting: string[] = [];
  const out: InstallView[] = [];
  const seeds = new Map<string, Rec & { k: 'seed' }>();
  const parksAt = new Map<Rec, { seed: string | null; parked: string[] }>();
  // each adoption's install group: the other records of the same submit call. Every install group starts with its
  // `adopted` (checked by `installWhole`); what is pending is read at the group's first record all the same, so a
  // group that put records before its `adopted` (a seed) is read whole
  const groupOf = new Map<Rec, Rec[]>();
  const firstOf = new Map<Rec, number>();
  for (const b of seg) {
    const startsAt = new Map<number, Rec[]>();
    b.recs.forEach((r, i) => {
      if (r.k !== 'adopted') return;
      const grp = b.stamps?.[i]?.grp;
      groupOf.set(
        r,
        b.recs.filter((x, j) => j !== i && b.stamps?.[j]?.grp === grp),
      );
      const first = b.recs.findIndex((_, j) => b.stamps?.[j]?.grp === grp);
      firstOf.set(r, first < 0 ? i : first);
      startsAt.set(firstOf.get(r) as number, [
        ...(startsAt.get(firstOf.get(r) as number) ?? []),
        r,
      ]);
    });
    const pendingAt = new Map<Rec, string[]>();
    for (const [j, r] of b.recs.entries()) {
      for (const a of startsAt.get(j) ?? []) {
        pendingAt.set(
          a,
          order.filter((k) => !settled.has(k)),
        );
        parksAt.set(
          a,
          seedParks(order, seeds, (k) => !settled.has(k)),
        );
      }
      if (r.k === 'seed') seeds.set(r.key, r);
      if (r.k === 'write') {
        const k = writeKey(r.w);
        order.push(k);
        if (r.w.inst === '') waiting.push(k);
        else place.set(k, r.w);
      } else if (r.k === 'adopted') {
        const after = groupOf.get(r) ?? [];
        const ackedHere = new Set(
          after.flatMap((x) => (x.k === 'acked' ? [x.key] : [])),
        );
        const judgedHere = new Map(
          after.flatMap((x) =>
            x.k === 'judged' ? [[x.key, x.verdict] as const] : [],
          ),
        );
        out.push({
          adopted: r,
          gen: r.gen,
          adoptedFirst: firstOf.get(r) === j,
          welcome: welcomeFor(w, b, r),
          batch: b,
          pending: pendingAt.get(r) ?? order.filter((k) => !settled.has(k)),
          place: new Map(place),
          ackedHere,
          judgedHere,
          seedBefore: parksAt.get(r)?.seed ?? null,
          parkedBefore: new Set(parksAt.get(r)?.parked ?? []),
          seedsHere: after.filter(
            (x): x is Rec & { k: 'seed' } => x.k === 'seed',
          ),
        });
        for (const k of waiting) place.set(k, r.gen);
        waiting = [];
      } else if (r.k === 'acked' || r.k === 'judged') settled.add(r.key);
    }
  }
  return out;
}
// the welcome a stored `adopted` recorded: the latest welcome of that instance its boot took at or before the
// step the record was submitted (matched by content and the environment's stamp, never by counting)
function welcomeFor(
  w: World,
  b: Landed<Rec>,
  r: Rec & { k: 'adopted' },
): Welcome | undefined {
  const step = b.stamps?.[b.recs.indexOf(r)]?.step ?? -1;
  let found: Welcome | undefined;
  for (const c of w.relay.everConns)
    if (w.connBoot.get(c.id) === b.boot)
      for (const x of c.log)
        if (
          'down' in x &&
          x.down.t === 'welcome' &&
          x.step <= step &&
          x.down.gen.inst === r.gen.inst
        )
          found = x.down;
  return found;
}
// the welcomes a boot took off the wire, in order
const welcomesTaken = (w: World, boot: number): Welcome[] =>
  w.relay.everConns
    .filter((c) => w.connBoot.get(c.id) === boot)
    .flatMap((c) => c.taken.filter((d): d is Welcome => d.t === 'welcome'));

// each stored acked or judged with the generation of the last `adopted` stored before it
function decided(seg: readonly Landed<Rec>[]) {
  const out: { r: Rec & { k: 'acked' | 'judged' }; gen: Gen | null }[] = [];
  let gen: Gen | null = null;
  for (const r of recsOf(seg)) {
    if (r.k === 'adopted') gen = r.gen;
    if (r.k === 'acked' || r.k === 'judged') out.push({ r, gen });
  }
  return out;
}

const sameWrite = (a: Write, b: Write): boolean =>
  JSON.stringify(a) === JSON.stringify(b);
// the relay's full evidence when it made a welcome (environment)
const evidenceOf = (w: World, msg: Welcome): Evidence | undefined =>
  w.relay.welcomes.find((x) => x.msg === msg)?.evidence;
const dotOf = (k: string): [string, number] => {
  const i = k.lastIndexOf('@');
  return [k.slice(0, i), Number(k.slice(i + 1))];
};
// an origin's versions admitted in the generation the relay held when it made a welcome
const genVersions = (e: Evidence, o: string): number[] =>
  (e.ev.ranges.find(([x]) => x === o)?.[1] ?? []).flatMap(([a, b]) =>
    Array.from({ length: b - a + 1 }, (_, i) => a + i),
  );
const preIn = (e: Evidence, o: string): number =>
  e.ev.pre.find(([x]) => x === o)?.[1] ?? 0;
// the oracle's own statement of the citation rule, over the evidence the relay logged with a welcome: a dot at or
// below its origin's bound from the cut (`pre`) is covered only by the cut's extent at the citing path; a later one
// when it lies between its origin's lowest and highest version admitted in the generation, a hole included. `also`:
// own writes that continued at the same install, each recorded before the next one is checked
const coveredBy = (
  e: Evidence,
  path: Path,
  dot: string,
  also: Iterable<string> = [],
): boolean => {
  const [o, v] = dotOf(dot);
  if (v <= preIn(e, o))
    return (
      v <=
      (e.ev.extent.find(([p]) => p === path)?.[1].find(([x]) => x === o)?.[1] ??
        0)
    );
  const vs = [
    ...genVersions(e, o),
    ...[...also].map(dotOf).flatMap(([x, n]) => (x === o ? [n] : [])),
  ];
  return vs.length > 0 && Math.min(...vs) <= v && v <= Math.max(...vs);
};
// the oracle's own statement of the replay bar: the welcome's generation holds a later version of the write's origin,
// or its version (its stamp) is at or below the origin's bound from the cut
const barredBy = (e: Evidence, key: string): boolean => {
  const [o, v] = dotOf(key);
  return v <= Math.max(0, ...genVersions(e, o), preIn(e, o));
};
// whether a write was handed into an instance on the connection a welcome was taken from, before that welcome was
// taken (read from the world's connection trace)
function handedBefore(
  w: World,
  msg: Welcome,
  key: string,
  inst: string,
): boolean {
  for (const c of w.relay.everConns) {
    const at = c.log.findIndex((x) => 'down' in x && x.down === msg);
    if (at < 0) continue;
    return c.log
      .slice(0, at)
      .some(
        (x) =>
          'up' in x &&
          x.up.t === 'env' &&
          writeKey(x.up.w) === key &&
          x.up.inst === inst,
      );
  }
  return false;
}
// one own envelope leaving the client: as handed to a connection (the trace) or as the relay took it
type Send = {
  readonly conn: number;
  readonly at: number;
  readonly welcomesSeen: number;
  readonly env: Write;
  readonly inst: string;
  // whose queue it left: every handoff is checked against every other; what the relay took, per boot, because a
  // relay may take the frames of a crashed boot's connection late. Per boot is sound because the client never owns
  // two connections at once and the relay displaces an origin's earlier connection at its next hello, so frames of
  // two boots interleave only where a flag turns displacement off or gives each boot its own origin
  readonly queue?: number;
};
// every handoff of an own envelope, at the moment the client made it, buffered frames that were never taken included
const handoffs = (w: World): Send[] =>
  w.relay.everConns.flatMap((c) =>
    c.log.flatMap((x) =>
      'up' in x && x.up.t === 'env' && own(x.up.w.o)
        ? [
            {
              conn: c.id,
              at: x.step,
              welcomesSeen: x.up.welcomesSeen ?? 0,
              env: x.up.w,
              inst: x.up.inst,
            },
          ]
        : [],
    ),
  );
const receivedSends = (w: World): Send[] =>
  ownReceived(w).map((r) => ({
    queue: w.connBoot.get(r.conn),
    conn: r.conn,
    at: r.sentAt,
    welcomesSeen: r.welcomesSeen,
    env: r.env,
    inst: r.inst,
  }));
const ownReceived = (w: World) => w.relay.received.filter((r) => own(r.env.o));
const kept = (w: World) => w.relay.received.filter((r) => !r.lost);

// an envelope the relay received, an entry the list showed and a conflict notice the application got, each have their
// cause on storage
const outputCommit: Check = (p) => {
  const recs = stored(p.w);
  const writes = new Map<string, Write>();
  const adopted = new Set<string>();
  const judged = new Set<string>();
  for (const r of recs) {
    if (r.k === 'write') writes.set(writeKey(r.w), r.w);
    if (r.k === 'adopted') adopted.add(r.gen.inst);
    if (r.k === 'judged') judged.add(reportKey(r.key, r.verdict));
  }
  for (const r of ownReceived(p.w)) {
    const k = writeKey(r.env);
    const sw = writes.get(k);
    if (!sw)
      fail(p, 'outputCommit', `${k} received before its record was stored`);
    else if (!sameWrite(sw, r.env))
      fail(p, 'envelopeIsRecord', `${k} differs from its record`);
    if (!adopted.has(r.inst))
      fail(
        p,
        'outputCommit',
        `${k} sent into ${r.inst} before that adoption was stored`,
      );
  }
  // at the moment of each handoff, its record and the adoption of the instance it goes into were on storage, in the
  // journal the handing boot runs on (two journals can adopt one instance)
  const landed = new Map<string, { at: number; w: Write }>();
  const adoptedAt = new Map<string, number>();
  const journalOf = new Map<number, number>();
  p.w.journals().forEach((st, n) => {
    for (const b of st.history) {
      journalOf.set(b.boot, n);
      for (const r of b.recs) {
        if (r.k === 'write' && !landed.has(writeKey(r.w)))
          landed.set(writeKey(r.w), { at: b.step, w: r.w });
        const id = `${n}/${r.k === 'adopted' ? r.gen.inst : ''}`;
        if (r.k === 'adopted' && !adoptedAt.has(id)) adoptedAt.set(id, b.step);
      }
    }
  });
  for (const x of handoffs(p.w)) {
    const k = writeKey(x.env);
    const rec = landed.get(k);
    if (!rec || rec.at > x.at)
      fail(
        p,
        'outputCommit',
        `${k} handed over at step ${x.at} before its record was stored`,
      );
    else if (!sameWrite(rec.w, x.env))
      fail(p, 'envelopeIsRecord', `${k} handed over unlike its record`);
    const n = journalOf.get(p.w.connBoot.get(x.conn) ?? -1);
    if ((adoptedAt.get(`${n}/${x.inst}`) ?? Infinity) > x.at)
      fail(
        p,
        'outputCommit',
        `${k} handed over into ${x.inst} before that adoption was stored`,
      );
  }
  for (const d of p.w.app.listed)
    if (!judged.has(reportKey(d.key, d.verdict)))
      fail(
        p,
        'outputCommit',
        `${d.key} ${d.verdict} listed before its judgement was stored`,
      );
  const isJudged = (k: string) =>
    [...judged].some((x) => x.startsWith(`${k}|`));
  for (const n of p.w.app.notices)
    for (const k of n.list)
      if (!isJudged(k))
        fail(
          p,
          'outputCommit',
          `conflict ${k} announced before its judgement was stored`,
        );
  const c = p.w.client;
  if (c.phase === 'running')
    for (const k of c.conflicts())
      if (!isJudged(k))
        fail(
          p,
          'outputCommit',
          `conflict ${k} listed before its judgement was stored`,
        );
};

// no identity and no content is admitted twice in one lineage (admissions a relay crash lost do not count)
const admittedOnce: Check = (p) => {
  const ids = new Set<string>();
  const contents = new Set<string>();
  for (const r of kept(p.w)) {
    if (r.out !== 'admitted') continue;
    const id = `${r.gen.lineage}/${writeKey(r.env)}`;
    const ct = `${r.gen.lineage}/${r.env.content}`;
    if (ids.has(id)) fail(p, 'admittedOnce', `${id} admitted twice`);
    if (contents.has(ct))
      fail(p, 'admittedOnce', `content ${ct} admitted under a second identity`);
    ids.add(id);
    contents.add(ct);
  }
};

// a write with a stored verdict of any kind never reaches the relay again, on any connection, after the step
// its verdict landed; and (checked on the step the admission happens) it is never admitted in that lineage
const terminalStays: Check = (p) => {
  const landedAt = new Map<string, number>();
  for (const st of p.w.journals())
    for (const b of st.history)
      for (const r of b.recs)
        if (r.k === 'judged' && !landedAt.has(r.key))
          landedAt.set(r.key, b.step);
  for (const x of handoffs(p.w)) {
    const k = writeKey(x.env);
    const at = landedAt.get(k);
    if (at !== undefined && x.at > at)
      fail(
        p,
        'terminalStays',
        `${k} handed over at step ${x.at} after its verdict landed at step ${at}`,
      );
  }
  for (const r of ownReceived(p.w)) {
    const k = writeKey(r.env);
    const at = landedAt.get(k);
    if (at !== undefined && r.sentAt > at)
      fail(
        p,
        'terminalStays',
        `${k} handed over at step ${r.sentAt} and taken by the relay at step ${r.step}, after its verdict landed at step ${at}`,
      );
  }
  const rs = p.w.relay.received;
  const fresh = rs.slice(p.seen.received);
  p.seen.received = rs.length;
  if (!fresh.length) return;
  const verdicts = allSegs(p.w)
    .flatMap(decided)
    .filter((x) => x.r.k === 'judged' && x.gen);
  for (const r of fresh) {
    if (!own(r.env.o)) continue;
    const k = writeKey(r.env);
    const v = verdicts.find(
      (x) => x.r.key === k && x.gen?.lineage === r.gen.lineage,
    );
    if (v && r.out === 'admitted')
      fail(p, 'terminalStays', `${k} admitted after its stored verdict`);
    if (v) p.reached.add('resentAfterVerdict');
  }
};

// over the handoffs and over what the relay took: nothing before a welcome on its connection; per connection and
// welcome, an origin's versions rise; each identity first leaves in mint order
const sendOrder: Check = (p) => {
  orderOf(p, handoffs(p.w), 'handed over');
  orderOf(p, receivedSends(p.w), 'taken by the relay');
};
function orderOf(p: Probe, sends: readonly Send[], what: string): void {
  const last = new Map<string, number>();
  const firstMax = new Map<string, number>();
  const seenIds = new Set<string>();
  for (const r of sends) {
    const k = writeKey(r.env);
    if (r.welcomesSeen === 0)
      fail(
        p,
        'beforeWelcome',
        `${k} ${what} before any welcome on connection ${r.conn}`,
      );
    const seg = `${r.conn}/${r.welcomesSeen}/${r.env.o}`;
    if ((last.get(seg) ?? 0) >= r.env.v)
      fail(
        p,
        'connectionOrder',
        `${k} ${what} after a later version on ${seg}`,
      );
    last.set(seg, r.env.v);
    const q = `${r.queue ?? ''}/`;
    if (seenIds.has(q + k)) continue;
    seenIds.add(q + k);
    const top = firstMax.get(q + r.env.o) ?? 0;
    if (top > r.env.v)
      fail(p, 'mintOrder', `${k} first ${what} after a later version`);
    firstMax.set(q + r.env.o, Math.max(top, r.env.v));
  }
}

// a write that crossed into another generation did so only along replay cuts
const eligibilityKept: Check = (p) => {
  const b = new Map<string, Place>();
  for (const seg of allSegs(p.w))
    for (const [k, v] of bindings(recsOf(seg))) b.set(k, v);
  for (const r of ownReceived(p.w)) {
    if (r.inst !== r.gen.inst) continue;
    const k = writeKey(r.env);
    const at = b.get(k);
    if (!at || at.inst === r.inst) continue;
    p.reached.add('replayedIntoNewer');
    if (!chainKeeps(p.w, at, r.gen))
      fail(
        p,
        'eligibility',
        `${k} of ${at.lineage}#${at.index} sent into ${r.gen.lineage}#${r.gen.index}`,
      );
  }
};

// a write named by the receipts of a welcome the client took is never handed over again on that connection
const receiptsHonored: Check = (p) => {
  for (const r of ownReceived(p.w)) {
    const k = writeKey(r.env);
    const taken = p.w.relay.welcomes
      .filter((x) => x.conn === r.conn)
      .slice(0, r.welcomesSeen);
    if (taken.some((x) => x.msg.receipts.includes(k)))
      fail(
        p,
        'receiptsHonored',
        `${k} sent on ${r.conn} after a welcome named it`,
      );
  }
};

// at every stored `adopted`, its batch acknowledges every pending write the instance's first welcome names
// and judges every pending write whose cut chain drops it: an install is one group, read at every crash point
const installWhole: Check = (p) => {
  for (const seg of allSegs(p.w))
    for (const v of installs(p.w, seg)) {
      if (!v.adoptedFirst)
        fail(
          p,
          'installWhole',
          `an install group of ${v.gen.inst} that does not start with its adoption`,
        );
      if (v.welcome?.gen.inst !== v.gen.inst)
        fail(
          p,
          'installWhole',
          `an adoption of ${v.gen.inst} that no taken welcome announced`,
        );
      for (const k of v.pending) {
        if (v.welcome?.receipts.includes(k)) {
          p.reached.add('installAcked');
          if (!v.ackedHere.has(k))
            fail(
              p,
              'installWhole',
              `${k} named by receipts but not acked with the adoption of ${v.gen.inst}`,
            );
          continue;
        }
        const at = v.place.get(k);
        // a tail entry a seed of this group carries, or one a seed still pending parks, is the seed's (seedAtInstall)
        const parkedOn =
          v.seedsHere.some((x) => x.carried.includes(k)) ||
          (v.parkedBefore.has(k) &&
            v.seedBefore !== null &&
            !v.ackedHere.has(v.seedBefore) &&
            !v.judgedHere.has(v.seedBefore));
        if (parkedOn) continue;
        if (at && at.inst !== v.gen.inst && !chainKeeps(p.w, at, v.gen)) {
          p.reached.add('installJudged');
          if (!v.judgedHere.has(k) && !v.ackedHere.has(k))
            fail(
              p,
              'installWhole',
              `${k} dropped by the cut chain but not judged with the adoption of ${v.gen.inst}`,
            );
        }
      }
    }
};

// a write replayed into another generation reaches the relay only when each of its cites is known to the
// welcome it was sent under or is an own write that continued at that install (one judged there does not count)
const precheckCovered: Check = (p) => {
  const w = p.w;
  const place = new Map<string, Place>();
  const byWelcome = new Map<Welcome, InstallView>();
  for (const seg of allSegs(w)) {
    for (const [k, v] of bindings(recsOf(seg))) place.set(k, v);
    for (const v of installs(w, seg)) {
      if (!v.welcome) continue;
      byWelcome.set(v.welcome, v);
      const msg = v.welcome;
      if (
        v.pending.some(
          (k) =>
            !v.judgedHere.has(k) &&
            !v.ackedHere.has(k) &&
            v.place.get(k)?.inst !== v.gen.inst &&
            handedBefore(w, msg, k, v.gen.inst),
        )
      )
        p.reached.add('reinstallOverHanded');
    }
  }
  for (const r of ownReceived(w)) {
    const k = writeKey(r.env);
    const at = place.get(k);
    if (!at || at.inst === r.inst) continue;
    const entry = w.relay.welcomes.filter((x) => x.conn === r.conn)[
      r.welcomesSeen - 1
    ];
    const welcome = entry?.msg;
    const v = welcome && byWelcome.get(welcome);
    if (!welcome || !v) {
      fail(
        p,
        'precheckCovered',
        `${k} replayed into ${r.inst} under a welcome whose install was never stored`,
      );
      continue;
    }
    p.reached.add('replayedSent');
    const continuing = new Set(
      v.pending.filter((x) => !v.ackedHere.has(x) && !v.judgedHere.has(x)),
    );
    const bad = r.env.cites.filter(
      (c) => !coveredBy(entry.evidence, r.env.path, c, continuing),
    );
    if (bad.length)
      fail(
        p,
        'precheckCovered',
        `${k} replayed into ${r.inst} citing ${bad.join()}, neither known to its welcome nor continuing`,
      );
    if (r.env.cites.some((c) => continuing.has(c)))
      p.reached.add('replayedBehindContinuing');
  }
};

// whether, on a connection, the client took an admission (an echo or a duplicate answer) of a seed it handed over on
// it, after a given welcome (read from the connection's trace alone)
function seedAdmittedSince(conn: Conn, msg: Welcome, upTo = Infinity): boolean {
  const seeds = new Set(
    conn.log.flatMap((x) =>
      'up' in x && x.up.t === 'env' && x.up.w.seed ? [writeKey(x.up.w)] : [],
    ),
  );
  const from = conn.log.findIndex((x) => 'down' in x && x.down === msg);
  return conn.log
    .slice(from + 1, upTo)
    .some(
      (x) =>
        'down' in x &&
        ((x.down.t === 'echo' && seeds.has(x.down.key)) ||
          (x.down.t === 'refused' &&
            x.down.reason === 'duplicate' &&
            seeds.has(x.down.key))),
    );
}

// after a release on a connection that took a welcome, with everything submitted on storage and the journal
// working, every write pending on storage was handed over on that connection into the instance of its last
// welcome: an owed snapshot does not pause sends; a room the last welcome said was empty takes only a seed until
// one is admitted
const sendsGoOn: Check = (p) => {
  const w = p.w;
  if (w.acts[w.acts.length - 1].t !== 'release') return;
  const j = w.client.journal;
  if (!j || j.stoppedAt !== null || j.unlanded().length) return;
  const conn = w.relay.conns.find(
    (c) => c.up && w.connBoot.get(c.id) === w.boot,
  );
  const welcome = conn?.taken.filter((d) => d.t === 'welcome').pop();
  if (!conn || welcome?.t !== 'welcome') return;
  const handed = new Set(
    conn.log.flatMap((x) =>
      'up' in x && x.up.t === 'env' && x.up.inst === welcome.gen.inst
        ? [writeKey(x.up.w)]
        : [],
    ),
  );
  const sum = oracle(live(w));
  // a room this connection's last welcome said was empty takes only a seed until an own seed's admission is taken
  const quiet = welcome.empty && !seedAdmittedSince(conn, welcome);
  const seedKey = sum.seed?.split('|')[0];
  // what a seed lost to `'seeded'` parked stays out of the queue until the next install decides it
  const lostParked = (sum.lost?.split('|')[1] ?? '').split(',');
  for (const k of sum.pending)
    if (
      !handed.has(k) &&
      !sum.parked.includes(k) &&
      !lostParked.includes(k) &&
      !(quiet && k !== seedKey)
    )
      fail(
        p,
        'sendsGoOn',
        `${k} pending on storage but not handed over on ${conn.id} after a release`,
      );
};

// a write is handed to a given connection at most once per instance: for every connection, envelope identity and
// instance it goes into, the trace holds at most one handoff. One exception: a seed the host refused
// (`compacting`, taken off that connection for that instance) may be handed over again there, but only after a
// welcome taken after that refusal, never at once
const handoffOnce: Check = (p) => {
  for (const cn of p.w.relay.everConns) {
    // per envelope identity and instance: handed over and not yet freed, or freed by a host refusal of a seed and
    // waiting for a welcome, or freed and welcomed
    const state = new Map<string, 'handed' | 'refused' | 'free'>();
    for (const x of cn.log) {
      if ('down' in x) {
        const d = x.down;
        if (d.t === 'welcome') {
          for (const [id, v] of state)
            if (v === 'refused') state.set(id, 'free');
        } else if (
          d.t === 'dropped' &&
          d.reason === 'compacting' &&
          state.get(`${d.key}/${d.inst}/seed`) === 'handed'
        ) {
          state.set(`${d.key}/${d.inst}/seed`, 'refused');
          p.reached.add('seed:hostRefused');
        }
        continue;
      }
      if (x.up.t !== 'env' || !own(x.up.w.o)) continue;
      const k = writeKey(x.up.w);
      const id = `${k}/${x.up.inst}/${x.up.w.seed ? 'seed' : 'write'}`;
      const before = state.get(id);
      if (before === 'handed' || before === 'refused')
        fail(
          p,
          'handoffOnce',
          `${k} handed to connection ${cn.id} a second time into ${x.up.inst} at step ${x.step}${before === 'refused' ? ', after its host refusal with no welcome between' : ''}`,
        );
      if (before === 'free') p.reached.add('seed:hostRefusedResent');
      state.set(id, 'handed');
    }
  }
};

// every frame the relay took passed through the world: its handoff serial number is in its connection's trace
const handedThroughWorld: Check = (p) => {
  const w = p.w;
  const traced = new Map<number, Set<number>>();
  for (const c of w.relay.everConns)
    traced.set(
      c.id,
      new Set(
        c.log.flatMap((x) =>
          'up' in x && x.up.hid !== undefined ? [x.up.hid] : [],
        ),
      ),
    );
  const frames = [
    ...w.relay.received.map((r) => ({
      conn: r.conn,
      hid: r.hid,
      what: writeKey(r.env),
    })),
    ...w.relay.hellosTaken.map((h) => ({
      conn: h.conn,
      hid: h.hello.hid,
      what: `hello ${h.hello.id}`,
    })),
  ];
  for (const f of frames)
    if (f.hid === undefined || !traced.get(f.conn)?.has(f.hid))
      fail(
        p,
        'handedThroughWorld',
        `${f.what} taken by the relay on ${f.conn} without a handoff in its trace`,
      );
};

// the replay bar: an own pending write a snapshot welcome rules out (its generation holds a later version of the
// write's origin, or bounds its stamp from the cut) and whose receipts do not name it is never handed over under that
// welcome; and the relay never admits a version at or below its origin's bound from the cut
const replayBarred: Check = (p) => {
  const w = p.w;
  for (const r of w.relay.received)
    if (r.out === 'admitted' && r.env.v <= r.pre)
      fail(
        p,
        'stampGate',
        `${writeKey(r.env)} admitted at or below its origin's bound ${r.pre} from the cut`,
      );
  for (const r of ownReceived(w)) {
    const k = writeKey(r.env);
    if (r.env.seed) continue;
    const entry = w.relay.welcomes.filter((x) => x.conn === r.conn)[
      r.welcomesSeen - 1
    ];
    if (
      !entry ||
      entry.msg.kind !== 'snapshot' ||
      entry.msg.receipts.includes(k)
    )
      continue;
    if (barredBy(entry.evidence, k))
      fail(
        p,
        'replayBarred',
        `${k} handed over under a snapshot welcome of ${entry.msg.gen.inst} whose evidence rules it out`,
      );
  }
};

// the replay bar at the install: every own write pending at a snapshot install of a room that is not empty, which the
// welcome's evidence rules out and its receipts do not name, is judged in that install's group (a pending seed and what
// it parks keep their own fates)
const barJudged: Check = (p) => {
  const w = p.w;
  for (const seg of allSegs(w))
    for (const v of installs(w, seg)) {
      const e = v.welcome && evidenceOf(w, v.welcome);
      if (!v.welcome || !e || v.welcome.kind !== 'snapshot' || v.welcome.empty)
        continue;
      for (const k of v.pending) {
        if (k === v.seedBefore || v.parkedBefore.has(k)) continue;
        if (v.ackedHere.has(k) || v.judgedHere.has(k)) continue;
        if (barredBy(e, k))
          fail(
            p,
            'barJudged',
            `${k} pending at an install of ${v.gen.inst} whose welcome rules it out, and not judged there`,
          );
      }
    }
};

const SEND_CHECKS: Check[] = [
  outputCommit,
  admittedOnce,
  terminalStays,
  sendOrder,
  eligibilityKept,
  receiptsHonored,
  installWhole,
  precheckCovered,
  replayBarred,
  sendsGoOn,
  handoffOnce,
  handedThroughWorld,
];

describe('MODEL journaled client: what reaches the relay', () => {
  it('every send-side property holds over random schedules and a crash at every step', () => {
    const s = sweep({}, SEND_CHECKS);
    expect(s.examples).toEqual([]);
  }, 900000);
});

// what each boot did, read off the schedule: its steps, its load and its read
function bootInfo(w: World, b: number) {
  const from = w.bootSteps[b] ?? Infinity;
  const to = w.bootSteps[b + 1] ?? Infinity;
  const steps = w.acts
    .map((a, i) => ({ a, step: i + 1 }))
    .filter((x) => x.step > from && x.step < to);
  const load = steps.find((x) => x.a.t === 'load')?.step ?? Infinity;
  const read = steps.find((x) => x.a.t === 'read' && x.step > load);
  return {
    from,
    to,
    steps,
    readStep: read?.step ?? Infinity,
    unreadable: read?.a.t === 'read' && !!read.a.unreadable,
  };
}

// what a compaction must keep, each field whole: the origin, the pending and held writes (and each as stored), the whole
// adoption, each pending write's generation, the unbound pending writes, the floors, the version high-water and
// the clock of every origin, the open obligations (the entries of `unstored`)
type Summary = {
  origin: string | null;
  pending: string[];
  held: string[];
  writes: string[];
  adopted: string | null;
  bindings: string[];
  unbound: string[];
  floors: string[];
  high: number;
  clock: string[];
  obligations: string[];
  // the pending seed with what it carries, and what it keeps out of the send queue
  seed: string | null;
  parked: string[];
  // a seed lost to `'seeded'` with nothing stored after its loss that decides what it carried: its
  // key, the writes it parked then that are still pending, and the conflicts it carried
  lost: string | null;
};
const lostText = (
  l: {
    key: string;
    parked: readonly string[];
    conflicts: readonly string[];
  } | null,
  pending: (k: string) => boolean,
): string | null =>
  l &&
  `${l.key}|${l.parked.filter(pending).sort().join()}|${l.conflicts.join()}`;
// a pending seed, as text: its key, the tail entries and the conflicts it carries
const seedText = (
  key: string | null,
  sd: { carried: readonly string[]; conflicts: readonly string[] } | undefined,
): string | null =>
  key &&
  `${key}|${[...(sd?.carried ?? [])].join()}|${[...(sd?.conflicts ?? [])].join()}`;
// the seed still pending in a fold, and what it parks: its carried pending entries and every pending write after it
function seedParks(
  order: readonly string[],
  seeds: ReadonlyMap<string, { carried: readonly string[] }>,
  pending: (k: string) => boolean,
): { seed: string | null; parked: string[] } {
  if (!seeds.size) return { seed: null, parked: [] };
  const seed = order.find((k) => seeds.has(k) && pending(k)) ?? null;
  if (!seed) return { seed, parked: [] };
  const carried = new Set(seeds.get(seed)?.carried ?? []);
  const at = order.indexOf(seed);
  return {
    seed,
    parked: order
      .filter((k, i) => (carried.has(k) || i > at) && pending(k))
      .sort(),
  };
}
const genText = (g: Gen | null): string | null =>
  g && `${g.lineage}#${g.index}/${g.inst}^${g.replayBase}`;
const writeText = (k: string, w: Write): string => `${k}=${JSON.stringify(w)}`;

// the floors in the floor rule's own words, over stored records in order and reading groups (the model's fold reads one
// record at a time): the highest of the evidence of the `adopted` that last changed the generation, and the epoch of
// every own write, bumped or not, that no seed carries and has no `judged` record, recorded after that `adopted`'s
// group, or recorded before it and not acked at or before the end of that group
class RuleFloors {
  private n = 0;
  private held: string | null = null;
  private adopting: {
    at: number;
    grp: string;
    evidence: Map<Path, number>;
  } | null = null;
  private inGroup = false;
  private readonly at = new Map<string, number>();
  private readonly writes = new Map<string, Write>();
  private readonly judged = new Set<string>();
  private readonly carried = new Set<string>();
  private readonly acked = new Set<string>();
  private ackedByGroupEnd = new Set<string>();
  feed(r: Rec, grp: string): void {
    const i = this.n++;
    if (this.inGroup && grp !== this.adopting?.grp) this.inGroup = false;
    if (r.k === 'write') {
      this.at.set(writeKey(r.w), i);
      this.writes.set(writeKey(r.w), r.w);
    } else if (r.k === 'judged') this.judged.add(r.key);
    else if (r.k === 'seed') for (const k of r.carried) this.carried.add(k);
    else if (r.k === 'acked') {
      this.acked.add(r.key);
      if (this.inGroup) this.ackedByGroupEnd.add(r.key);
    } else if (r.k === 'adopted') {
      if (this.adopting === null || this.held !== r.gen.inst) {
        this.adopting = { at: i, grp, evidence: new Map(r.evidence ?? []) };
        this.inGroup = true;
        this.ackedByGroupEnd = new Set(this.acked);
      }
      this.held = r.gen.inst;
    }
  }
  floors(): Map<Path, number> {
    const a = this.adopting;
    const out = new Map(a?.evidence ?? []);
    for (const [k, w] of this.writes) {
      if (this.judged.has(k) || this.carried.has(k)) continue;
      if (a && (this.at.get(k) ?? 0) < a.at && this.ackedByGroupEnd.has(k))
        continue;
      out.set(w.path, Math.max(out.get(w.path) ?? 0, w.epoch));
    }
    return out;
  }
}
// a floor of 0 is no floor
const floorsText = (f: ReadonlyMap<Path, number>): string[] =>
  [...f]
    .filter(([, e]) => e > 0)
    .map(([p, e]) => `${p}=${e}`)
    .sort();

type LostSeed = {
  readonly key: string;
  readonly parked: readonly string[];
  readonly conflicts: readonly string[];
};
// the fold of stored records, recomputed from scratch with its own code; only what a compaction must keep
function oracle(recs: readonly Rec[]): Summary {
  let origin: string | null = null;
  const writes = new Map<string, Write>();
  const acked = new Set<string>();
  const judged = new Map<string, Verdict>();
  const answered = new Set<string>();
  const reported = new Set<string>();
  let adopted: Gen | null = null;
  const rf = new RuleFloors();
  const order: string[] = [];
  const seeds = new Map<
    string,
    { carried: readonly string[]; conflicts: readonly string[] }
  >();
  let lost: LostSeed | null = null;
  for (const r of recs) {
    rf.feed(r, GROUP.get(r) ?? '');
    if (r.k === 'write') order.push(writeKey(r.w));
    // a write recorded while a seed is lost and undecided is parked with it
    const held = lost as LostSeed | null;
    if (r.k === 'write' && held)
      lost = { ...held, parked: [...held.parked, writeKey(r.w)] };
    if (
      r.k === 'judged' &&
      (r.verdict === 'seeded' || r.verdict === 'order') &&
      seeds.has(r.key)
    ) {
      const sd = seeds.get(r.key) as { conflicts: readonly string[] };
      lost = {
        key: r.key,
        parked: seedParks(
          order,
          new Map([
            [r.key, seeds.get(r.key) as { carried: readonly string[] }],
          ]),
          (k) => k === r.key || (!acked.has(k) && !judged.has(k)),
        ).parked.filter((k) => k !== r.key),
        conflicts: [...sd.conflicts],
      };
    }
    if (r.k === 'adopted' || r.k === 'seed') lost = null;
    if (r.k === 'seed') seeds.set(r.key, r);
    else if (r.k === 'born') origin ??= r.origin;
    else if (r.k === 'write') writes.set(writeKey(r.w), r.w);
    else if (r.k === 'adopted') adopted = r.gen;
    else if (r.k === 'acked') acked.add(r.key);
    else if (r.k === 'judged') judged.set(r.key, r.verdict);
    else if (r.k === 'answered') answered.add(r.key);
    else if (r.k === 'reported') reported.add(reportKey(r.key, r.verdict));
  }
  const parks = seedParks(order, seeds, (k) => !acked.has(k) && !judged.has(k));
  const pending = [...writes.keys()].filter(
    (k) => !acked.has(k) && !judged.has(k),
  );
  const b = bindings(recs);
  const clock = new Map<string, number>();
  for (const w of writes.values())
    clock.set(w.o, Math.max(clock.get(w.o) ?? 0, w.v));
  return {
    origin,
    pending,
    held: [...judged]
      .filter(([k, v]) => isConflict(v) && !answered.has(k))
      .map(([k]) => k)
      .sort(),
    writes: [...writes]
      .filter(
        ([k]) =>
          (!acked.has(k) && !judged.has(k)) ||
          (isConflict(judged.get(k) ?? 'discarded') && !answered.has(k)),
      )
      .map(([k, x]) => writeText(k, x))
      .sort(),
    adopted: genText(adopted),
    bindings: pending
      .filter((k) => b.has(k))
      .map((k) => {
        const g = b.get(k) as Place;
        return `${k}:${g.lineage}#${g.index}/${g.inst}`;
      })
      .sort(),
    unbound: pending.filter((k) => !b.has(k)).sort(),
    floors: floorsText(rf.floors()),
    high: Math.max(
      0,
      ...[...writes.values()].filter((w) => w.o === origin).map((w) => w.v),
    ),
    clock: [...clock].map(([o, v]) => `${o}=${v}`).sort(),
    obligations: [...judged]
      .filter(
        ([k, v]) =>
          isUnstored(v) && !seeds.has(k) && !reported.has(reportKey(k, v)),
      )
      .map(([k, v]) => reportKey(k, v))
      .sort(),
    seed: seedText(parks.seed, parks.seed ? seeds.get(parks.seed) : undefined),
    parked: parks.parked,
    lost: lostText(lost, (k) => !acked.has(k) && !judged.has(k)),
  };
}

function summaryOf(s: S, cfg: Cfg): Summary {
  const pend = s.order.filter((k) => !s.acked.has(k) && !s.judged.has(k));
  const unbound = new Set(s.unbound);
  return {
    origin: s.origin,
    pending: pend,
    held: [...s.judged]
      .filter(([k, v]) => isConflict(v) && !s.answered.has(k))
      .map(([k]) => k)
      .sort(),
    writes: [...s.writes]
      .filter(
        ([k]) =>
          (!s.acked.has(k) && !s.judged.has(k)) ||
          (isConflict(s.judged.get(k) ?? 'discarded') && !s.answered.has(k)),
      )
      .map(([k, x]) => writeText(k, x))
      .sort(),
    adopted: genText(s.adopted),
    bindings: pend
      .filter((k) => s.binding.has(k))
      .map((k) => {
        const g = s.binding.get(k) as Gen;
        return `${k}:${g.lineage}#${g.index}/${g.inst}`;
      })
      .sort(),
    unbound: pend.filter((k) => unbound.has(k)).sort(),
    floors: floorsText(floorsOfModel(s, cfg)),
    high: s.origin ? (s.clock.get(s.origin) ?? 0) : 0,
    clock: [...s.clock].map(([o, v]) => `${o}=${v}`).sort(),
    obligations: [...s.judged]
      .filter(
        ([k, v]) =>
          isUnstored(v) && !s.seeds.has(k) && !s.reported.has(reportKey(k, v)),
      )
      .map(([k, v]) => reportKey(k, v))
      .sort(),
    ...(() => {
      const parks = seedParks(
        s.order,
        s.seeds,
        (k) => !s.acked.has(k) && !s.judged.has(k),
      );
      return {
        seed: seedText(
          parks.seed,
          parks.seed ? s.seeds.get(parks.seed) : undefined,
        ),
        parked: parks.parked,
        lost: lostText(s.lost, (k) => !s.acked.has(k) && !s.judged.has(k)),
      };
    })(),
  };
}

// what a fresh load of a storage would fold: its snapshot and the batches above it
function loadFold(st: J): S {
  const snap = st.snap;
  const s: S = snap
    ? (JSON.parse(JSON.stringify(snap.state, replacer), reviver) as S)
    : initialState();
  for (const b of st.batches)
    if (!snap || b.seq > snap.upTo) for (const r of b.recs) applyRecord(s, r);
  return s;
}
function replacer(_: string, v: unknown) {
  if (v instanceof Map) return { '~map': [...v] };
  if (v instanceof Set) return { '~set': [...v] };
  return v;
}
function reviver(_: string, v: unknown) {
  if (v && typeof v === 'object' && '~map' in v)
    return new Map((v as { '~map': [unknown, unknown][] })['~map']);
  if (v && typeof v === 'object' && '~set' in v)
    return new Set((v as { '~set': unknown[] })['~set']);
  return v;
}

const actsSinceCrash = (w: World): Act[] => {
  const i = w.acts.map((a) => a.t).lastIndexOf('crash');
  return w.acts.slice(i + 1);
};

// durable() is the fold of what is stored; a fresh load of every storage gives that fold too; after a read
// the client resumes from exactly it
const recovery: Check = (p) => {
  const w = p.w;
  const c = w.client;
  const want = oracle(live(w));
  const j = c.journal;
  if (j && !j.failed && !j.closed && c.phase !== 'loading') {
    const d = summaryOf(j.durableState, w.cfg);
    if (JSON.stringify(d) !== JSON.stringify(want))
      fail(p, 'durableIsFold', `durable() differs from the stored fold`);
  }
  for (const st of w.journals()) {
    const loaded = loadFold(st);
    const got = JSON.stringify(summaryOf(loaded, w.cfg));
    if (got !== JSON.stringify(oracle(recsOf(liveSeg(st)))))
      fail(p, 'loadIsFold', `a fresh load folds ${got}, not what landed`);
    // the whole adoption a fresh load reads back is the generation of the welcome that caused the last one stored
    let stamped: { b: Landed<Rec>; r: Rec & { k: 'adopted' } } | null = null;
    for (const b of liveSeg(st))
      for (const r of b.recs) if (r.k === 'adopted') stamped = { b, r };
    const wel = stamped && welcomeFor(w, stamped.b, stamped.r);
    if (stamped && !wel) continue;
    const adoptedBy = genText(wel?.gen ?? null);
    if (genText(loaded.adopted) !== adoptedBy)
      fail(
        p,
        'adoptionReadBack',
        `a fresh load reads back the adoption ${genText(loaded.adopted)}, the welcome adopted ${adoptedBy}`,
      );
    if (stamped && st.snap && stamped.b.seq <= st.snap.upTo)
      p.reached.add('adoptionFromSnapshot');
  }
  const last = w.acts[w.acts.length - 1];
  if (last.t !== 'read' || c.phase === 'loading' || c.phase === 'reading')
    return;
  const since = actsSinceCrash(w);
  if (since.filter((a) => a.t === 'read').length !== 1) return;
  if (since.some((a) => a.t === 'write')) return;
  p.reached.add('rebootChecked');
  const got = summaryOf(c.mem, w.cfg);
  if (want.origin === null) got.origin = null;
  if (JSON.stringify(got) !== JSON.stringify(want))
    fail(
      p,
      'recovery',
      `boot ${w.boot} resumed from ${JSON.stringify(got)}, stored fold ${JSON.stringify(want)}`,
    );
};

// the records submitted in the same call as each stored record (its group), by the environment's stamps
function groupMates(seg: readonly Landed<Rec>[]): Map<Rec, Rec[]> {
  const out = new Map<Rec, Rec[]>();
  for (const b of seg)
    b.recs.forEach((r, i) =>
      out.set(
        r,
        b.recs.filter((_, j) => b.stamps?.[j]?.grp === b.stamps?.[i]?.grp),
      ),
    );
  return out;
}
// each stored seed of a segment: its record, its envelope, and the keys written after it (in journal order) while it
// had no stored outcome yet: its dependents
function seedsOf(seg: readonly Landed<Rec>[]) {
  const out = new Map<
    string,
    { rec: Rec & { k: 'seed' }; w: Write; deps: Set<string> }
  >();
  const writes = new Map<string, Write>();
  const done = new Set<string>();
  for (const r of recsOf(seg)) {
    if (r.k === 'write') {
      writes.set(writeKey(r.w), r.w);
      for (const [k, x] of out)
        if (!done.has(k) && k !== writeKey(r.w)) x.deps.add(writeKey(r.w));
    }
    if (r.k === 'seed')
      out.set(r.key, {
        rec: r,
        w: writes.get(r.key) as Write,
        deps: new Set(),
      });
    if (r.k === 'acked' || r.k === 'judged') done.add(r.key);
  }
  return out;
}

// a stored verdict agrees with its cause; the generation a record was decided in is the last `adopted` stored
// before it. The rule, one cause per record kind:
//  - `acked`: the write was admitted itself in that lineage, or it is a tail entry a seed carries and that seed was
//    admitted (its `acked` in the same group);
//  - `judged subsumed`: a conflict a seed carries, and that seed was admitted (its `acked` in the same group);
//  - no `judged` of any kind for a write the relay admitted in that lineage (checked first, so a seed's fate never
//    covers a write that was admitted on its own);
//  - `judged discarded` of a tail entry a seed carries or of one of its dependents, with the seed's own loss in the
//    same group, or in an install group stored after that seed's `'seeded'` loss with nothing between that decided:
//    that seed was never admitted in its lineage;
//  - a seed's `fenced`: an install of a welcome of another instance that is not empty and whose receipts do not name
//    it; its `superseded`: an install of an empty welcome of another instance whose group records a new seed; either
//    way the seed was never admitted in its lineage;
//  - other `judged discarded` or `uncovered`: an install group into a newer generation dropped it by the cut chain, or
//    found a cite neither known to that welcome's evidence nor continuing ahead; an `uncovered` only for a write not
//    yet handed into that instance on the connection that welcome came on (the pre-check gates a handoff, it never
//    second-guesses one);
//  - any other `judged` (a seed's `'seeded'` included): the refusal this boot took at the step the record was
//    submitted.
const verdictTruth: Check = (p) => {
  const w = p.w;
  const rs = kept(w).filter((r) => own(r.env.o));
  const admittedIn = (k: string, lineage: string) =>
    rs.some(
      (x) =>
        writeKey(x.env) === k &&
        x.out === 'admitted' &&
        x.gen.lineage === lineage,
    );
  for (const seg of allSegs(w)) {
    const views = installs(w, seg);
    const mates = groupMates(seg);
    const seeds = seedsOf(seg);
    const walk = lossWalk(w, seg);
    // per lineage, as C3 and C4 are: the lineage the outcome was decided in
    let decidedIn = '';
    const seedNeverAdmitted = (sk: string, why: string) => {
      if (seeds.has(sk) && admittedIn(sk, decidedIn))
        fail(
          p,
          'verdictTruth',
          `${why}, yet seed ${sk} was admitted in ${decidedIn}`,
        );
    };
    for (const { r, gen } of decided(seg)) {
      const k = r.key;
      if (!gen) {
        fail(p, 'verdictTruth', `${k} decided before any adoption was stored`);
        continue;
      }
      decidedIn = gen.lineage;
      // no judgement, whatever its cause (a seed's fate included), for a write the relay admitted in that lineage
      if (r.k === 'judged' && admittedIn(k, gen.lineage)) {
        fail(
          p,
          'verdictTruth',
          `${k} stored ${r.verdict} yet admitted in ${gen.lineage}`,
        );
        continue;
      }
      const group = mates.get(r) ?? [];
      const seedOutcome = (pick: (x: Rec) => boolean) =>
        [...seeds.keys()].find((sk) =>
          group.some(
            (x) =>
              (x.k === 'acked' || x.k === 'judged') && x.key === sk && pick(x),
          ),
        );
      if (r.k === 'acked' && !admittedIn(k, gen.lineage)) {
        const sk = seedOutcome(
          (x) => x.k === 'acked' && !!seeds.get(x.key)?.rec.carried.includes(k),
        );
        if (sk) {
          p.reached.add('seed:carriedAcked');
          if (!admittedIn(sk, gen.lineage))
            fail(
              p,
              'verdictTruth',
              `${k} acked with seed ${sk}, never admitted in ${gen.lineage}`,
            );
          continue;
        }
      }
      if (r.k === 'judged' && r.verdict === 'subsumed') {
        const sk = seedOutcome(
          (x) =>
            x.k === 'acked' && !!seeds.get(x.key)?.rec.conflicts.includes(k),
        );
        p.reached.add('seed:subsumed');
        if (!sk || !admittedIn(sk, gen.lineage))
          fail(
            p,
            'verdictTruth',
            `${k} subsumed without an admitted seed carrying it`,
          );
        continue;
      }
      if (r.k === 'judged' && r.verdict === 'discarded') {
        const sk = seedOutcome(
          (x) =>
            x.k === 'judged' &&
            x.verdict !== 'superseded' &&
            (!!seeds.get(x.key)?.rec.carried.includes(k) ||
              !!seeds.get(x.key)?.deps.has(k)),
        );
        if (sk) {
          p.reached.add(
            seeds.get(sk)?.deps.has(k)
              ? 'seed:dependentDiscarded'
              : 'seed:carriedDiscarded',
          );
          seedNeverAdmitted(sk, `${k} discarded with its seed`);
          continue;
        }
        const ad = group.find((x) => x.k === 'adopted');
        const lostBy = ad && walk.before.get(ad)?.lost;
        if (lostBy && lostBy.parked.includes(k)) {
          const sd = seeds.get(lostBy.key);
          p.reached.add(
            sd?.deps.has(k)
              ? 'seed:dependentDiscarded'
              : sd?.rec.carried.includes(k)
                ? 'seed:carriedDiscarded'
                : 'parkedBehindLostSeed',
          );
          seedNeverAdmitted(lostBy.key, `${k} discarded after its seed's loss`);
          continue;
        }
      }
      if (
        r.k === 'judged' &&
        (r.verdict === 'fenced' || r.verdict === 'superseded')
      ) {
        const sw = seeds.get(k)?.w;
        const v = views.find((x) => x.judgedHere.get(k) === r.verdict);
        const msg = v?.welcome;
        const otherVersion =
          !!v &&
          (seeds.get(k)?.rec.schema ?? 0) !== bootSchema(w, v.batch.boot);
        const ok =
          !!sw &&
          !!msg &&
          (msg.gen.inst !== sw.inst || otherVersion) &&
          (r.verdict === 'fenced'
            ? !msg.empty && !msg.receipts.includes(k)
            : msg.empty && v.seedsHere.length > 0);
        if (!ok)
          fail(
            p,
            'verdictTruth',
            `seed ${k} stored ${r.verdict} at no install that says so`,
          );
        else p.reached.add(`seed:${r.verdict}`);
        seedNeverAdmitted(k, `seed ${k} stored ${r.verdict}`);
        continue;
      }
      if (r.k === 'judged' && seeds.has(k)) {
        // a seed's own verdict is `'seeded'`, `fenced` or `superseded`, or `order` as the relay answered it;
        // a host refusal is no verdict
        if (r.verdict !== 'seeded' && r.verdict !== 'order')
          fail(
            p,
            'verdictTruth',
            `seed ${k} stored ${r.verdict}: a seed's own verdict is seeded, order, fenced or superseded`,
          );
        seedNeverAdmitted(k, `seed ${k} stored ${r.verdict}`);
      }
      if (r.k === 'acked') {
        if (!admittedIn(k, gen.lineage))
          fail(
            p,
            'verdictTruth',
            `${k} stored acked but never admitted in ${gen.lineage}`,
          );
        continue;
      }
      if (admittedIn(k, gen.lineage))
        fail(
          p,
          'verdictTruth',
          `${k} stored ${r.verdict} yet admitted in ${gen.lineage}`,
        );
      if (r.verdict === 'discarded' || r.verdict === 'uncovered') {
        const v = views.find(
          (x) => x.judgedHere.get(k) === r.verdict && x.pending.includes(k),
        );
        const from = v?.place.get(k);
        const first = v?.welcome && evidenceOf(w, v.welcome);
        // the replay bar: at a snapshot install, a write the welcome's evidence rules out is a conflict, handed over
        // on this connection or not, of the installed generation or another
        if (
          r.verdict === 'uncovered' &&
          v?.welcome?.kind === 'snapshot' &&
          first &&
          barredBy(first, k)
        ) {
          p.reached.add(
            dotOf(k)[1] <= preIn(first, dotOf(k)[0])
              ? 'barredByCut'
              : 'barredByVersion',
          );
          if (handedBefore(w, v.welcome, k, v.gen.inst))
            p.reached.add('barredHanded');
          continue;
        }
        if (!v || !from || from.inst === v.gen.inst) {
          fail(
            p,
            'verdictTruth',
            `${k} judged ${r.verdict} outside an install into a newer generation${r.verdict === 'uncovered' ? ' or a bar' : ''}`,
          );
          continue;
        }
        if (r.verdict === 'discarded') {
          if (chainKeeps(w, from, v.gen))
            fail(
              p,
              'verdictTruth',
              `${k} discarded although the cut chain keeps it`,
            );
          continue;
        }
        if (v.welcome && handedBefore(w, v.welcome, k, v.gen.inst))
          fail(
            p,
            'verdictTruth',
            `${k} judged uncovered at an install of ${v.gen.inst} after it was handed into that instance on that connection`,
          );
        const write = recsOf(seg).find(
          (x) => x.k === 'write' && writeKey(x.w) === k,
        );
        const ahead = v.pending.slice(0, v.pending.indexOf(k));
        const continuing = new Set(
          ahead.filter((x) => !v.ackedHere.has(x) && !v.judgedHere.has(x)),
        );
        if (
          write?.k === 'write' &&
          first &&
          write.w.cites.every((c) =>
            coveredBy(first, write.w.path, c, continuing),
          )
        )
          fail(
            p,
            'verdictTruth',
            `${k} judged uncovered although the welcome or a write continuing ahead covers its cites`,
          );
        if (ahead.length) p.reached.add('uncoveredBehindPending');
        continue;
      }
      // a refusal verdict is the answer this boot took at the step the record was submitted (a seed's `order` drop
      // included)
      const answer = answerTaken(w, seg, r);
      if (
        !answer ||
        (answer.t !== 'refused' && answer.t !== 'dropped') ||
        answer.reason !== r.verdict
      )
        fail(
          p,
          'verdictTruth',
          `${k} stored ${r.verdict}, the answer taken then was ${answer ? JSON.stringify(answer) : 'none'}`,
        );
      else p.reached.add(`verdictFromAnswer:${r.verdict}`);
    }
  }
};

// the message a boot took from the relay about a key at the step one of its records was submitted
function answerTaken(
  w: World,
  seg: readonly Landed<Rec>[],
  r: Rec & { k: 'judged' },
): Down | undefined {
  for (const b of seg) {
    const i = b.recs.indexOf(r);
    if (i < 0) continue;
    const step = b.stamps?.[i]?.step;
    for (const c of w.relay.everConns)
      if (w.connBoot.get(c.id) === b.boot)
        for (const x of c.log)
          if (
            'down' in x &&
            x.step === step &&
            'key' in x.down &&
            x.down.key === r.key
          )
            return x.down;
  }
  return undefined;
}

// what `unstored` must show, from the records on storage of the journal the boot runs on and the
// dismissals the application made: the durable refused and discarded verdicts of own writes that are not seeds,
// without a durable `reported`, less what this boot dismissed with its `reported` submitted, in the order of the
// writes' records; a cleared journal lists nothing
function unstoredWant(w: World): string[] {
  const j = w.client.journal;
  if (!j || j.closed) return [];
  const order: string[] = [];
  const judged = new Map<string, Verdict>();
  const reported = new Set<string>();
  const seeds = new Set<string>();
  for (const r of live(w)) {
    if (r.k === 'write') order.push(writeKey(r.w));
    else if (r.k === 'judged') judged.set(r.key, r.verdict);
    else if (r.k === 'reported') reported.add(reportKey(r.key, r.verdict));
    else if (r.k === 'seed') seeds.add(r.key);
  }
  const gone = new Set(
    w.app.dismissals
      .filter((d) => d.boot === w.boot && d.submitted)
      .map((d) => reportKey(d.key, d.verdict)),
  );
  // a refused write an acknowledged seed subsumed leaves once that record is submitted
  const subsumed = new Set(
    (currentJ(w).submitted ?? []).flatMap((e) =>
      e.boot === w.boot && e.r.k === 'judged' && e.r.verdict === 'subsumed'
        ? [e.r.key]
        : [],
    ),
  );
  return order.flatMap((k) => {
    const v = judged.get(k);
    if (!v || !isUnstored(v) || seeds.has(k) || subsumed.has(k)) return [];
    const rk = reportKey(k, v);
    return reported.has(rk) || gone.has(rk) ? [] : [rk];
  });
}
const shownText = (w: World): string[] =>
  w.app.showing(w.boot).map((e) => reportKey(e.key, e.verdict));
// unstoredExact: the list shows exactly what is owed (nothing before its verdict is durable, nothing dismissed in this
// boot, nothing whose dismissal is durable); unstoredOrder: in the order of the writes' records; dismissRecorded: a
// dismissal while the journal takes records and the session has not ended submits `reported` for that entry, and one
// after the boot ended outdated (read off the wire) submits nothing
const unstoredLaws: Check = (p) => {
  const w = p.w;
  const want = unstoredWant(w);
  const got = shownText(w);
  if ([...want].sort().join() !== [...got].sort().join())
    fail(
      p,
      'unstoredExact',
      `boot ${w.boot} lists ${got.join() || 'nothing'} but owes ${want.join() || 'nothing'}`,
    );
  else if (want.join() !== got.join())
    fail(
      p,
      'unstoredOrder',
      `boot ${w.boot} lists ${got.join()} but the journal order is ${want.join()}`,
    );
  for (const d of w.app.dismissals) {
    if (d.takes && !d.submitted)
      fail(
        p,
        'dismissRecorded',
        `boot ${d.boot} dismissed ${d.key} ${d.verdict} at step ${d.step} and the journal took no matching reported`,
      );
    // a session ends once, and after its ending nothing is recorded; the ending read off the wire
    if (d.submitted && outdatedAt(w, d.boot) <= d.step)
      fail(
        p,
        'dismissRecorded',
        `boot ${d.boot} recorded the dismissal of ${d.key} at step ${d.step}, after it ended outdated at step ${outdatedAt(w, d.boot)}`,
      );
  }
};

// conflicts are state: listed once stored, whatever else is stored; after each release the last notice of the
// boot names exactly the listed conflicts
const conflictsState: Check = (p) => {
  const w = p.w;
  const c = w.client;
  const j = c.journal;
  if (c.phase !== 'running' || !j || j.failed || j.closed || c.ended) return;
  const listed = [...c.conflicts()].sort().join();
  if (j.allDurable()) {
    // held conflicts, less those a pending seed carries (they are not offered while it is pending)
    const recs = live(w);
    const sum = oracle(recs);
    const sk = sum.seed?.split('|')[0];
    // and those a seed lost to `'seeded'` carried, until what it carried is decided
    const lostNow = lostHiding(w, lossWalk(w, liveSeg(currentJ(w))).end, true);
    const hidden = [
      ...(recs.find(
        (r): r is Rec & { k: 'seed' } => r.k === 'seed' && r.key === sk,
      )?.conflicts ?? []),
      ...(lostNow?.conflicts ?? []),
    ];
    const want = sum.held.filter((k) => !hidden.includes(k)).join();
    if (listed !== want)
      fail(p, 'conflictsListed', `listed ${listed} but stored held ${want}`);
  }
  if (w.acts[w.acts.length - 1].t !== 'release') return;
  const notices = w.app.notices.filter((n) => n.boot === w.boot);
  const last = notices.length
    ? [...notices[notices.length - 1].list].sort().join()
    : '';
  if (last !== listed)
    fail(
      p,
      'conflictsAnnounced',
      `last notice ${last} while ${listed} is listed`,
    );
  if (listed) p.reached.add('conflictAnnounced');
};

// end of a fair run: the application dismissed what was listed, so nothing is listed and every durable refused or
// discarded verdict has a durable `reported`
const unstoredClosed: Check = (p) => {
  const open = oracle(live(p.w)).obligations;
  if (open.length)
    fail(p, 'unstoredClosed', `${open.join()} still owed after a fair run`);
  const got = shownText(p.w);
  if (got.length)
    fail(p, 'unstoredClosed', `${got.join()} still listed after a fair run`);
};

const nothingLost: Check = (p) => {
  const left = oracle(live(p.w)).pending;
  if (left.length)
    fail(p, 'nothingLost', `${left.join()} still pending after a fair run`);
};

const settledText = (x: { settled: { status: string; reason?: string } }) =>
  x.settled.status + (x.settled.reason ? `:${x.settled.reason}` : '');

// the boot's own writes outside storage, counted from the schedule and the journal: edits made before the boot
// was running (held), and writes made after the journal stopped taking records (unsaved)
function unstoredEdits(w: World) {
  const b = w.boot;
  const info = bootInfo(w, b);
  const j = w.client.journal;
  const read = info.readStep <= w.step;
  const mine = w
    .journals()
    .flatMap((st) => st.history.filter((x) => x.boot === b));
  const bornAt = mine.find((x) => x.recs.some((r) => r.k === 'born'));
  const births = !!bornAt || !!j?.unlanded().some((r) => r.k === 'born');
  // a session that ended as outdated stores nothing more: a write after it is unsaved, as after a stop
  const stop = Math.min(j?.stoppedAt ?? Infinity, outdatedAt(w, b));
  let running = Infinity;
  if (read && !births) running = info.readStep;
  else if (bornAt)
    running =
      info.steps.find(
        (x) => x.a.t === 'release' && x.step > bornAt.step && x.step < stop,
      )?.step ?? Infinity;
  const writes = info.steps.filter(
    (x) => x.a.t === 'write' && x.step <= w.step,
  );
  const held =
    running <= w.step ? 0 : writes.filter((x) => x.step < running).length;
  const unsaved =
    writes.filter((x) => x.step > running && x.step > stop).length +
    w.app.hookWrites.filter((h) => h.boot === b && h.step > stop).length;
  const cleared = info.steps.some(
    (x) => x.a.t === 'clear' && x.step > info.readStep && x.step <= w.step,
  );
  return { read, held, unsaved, running, cleared };
}

// the own envelopes the running boot submitted that have not landed, from the world's storage log (what was submitted,
// and the batches that reached storage), never from the journal method the client reads
function unlandedWrites(w: World): number {
  const st = currentJ(w);
  const b = w.client.boot;
  const landed = new Set(
    st.history.filter((x) => x.boot === b).flatMap((x) => x.recs),
  );
  return (st.submitted ?? []).filter(
    (x) => x.boot === b && x.r.k === 'write' && !landed.has(x.r),
  ).length;
}
// acked() and hasUnacked() at every step, in both directions, against the schedule, storage and the journal;
// whenAcked() read against stored facts; a promise that should reject settles rejected
const ACKED_AT_EJECT = new WeakMap<Probe, Map<number, boolean>>();
const ackedApi: Check = (p) => {
  const w = p.w;
  const c = w.client;
  const j = c.journal;
  const o = oracle(live(w));
  const outdated = outdatedAt(w, w.boot) < (j?.stoppedAt ?? Infinity);
  const ended =
    !!j?.failed ||
    !!j?.closed ||
    outdated ||
    (!!c.ended && c.ended !== 'outdated');
  // the first ending stands: storage and clear in the order the journal stopped
  const reason = outdated
    ? 'outdated'
    : (j?.stoppedBy ?? (c.ended === 'storage' ? 'storage' : 'cleared'));
  // a status hook may write after a waiter settled in the same step; the application's log says how often
  const hookWrites = w.app.hookWrites.filter((h) => h.step === w.step).length;
  const unstored = j?.unstored().filter((r) => r.k === 'write').length ?? 0;
  const clean =
    !!j && !ended && unstored <= hookWrites && o.pending.length === 0;
  const held = o.held.length > 0;
  const edits = unstoredEdits(w);
  const unlanded = unlandedWrites(w);
  // a conflict is settled only by its `answered` record on storage
  const conflictsHeld = o.held.length;
  const liveWant =
    edits.read &&
    !!j &&
    !j.failed &&
    !j.closed &&
    !edits.held &&
    !edits.unsaved &&
    !o.pending.length &&
    !unlanded &&
    !conflictsHeld;
  // after an eject (outdated), `acked()` is true exactly when nothing was outstanding at the ending (read at the step
  // the ending came) and nothing was written since; then a waiter resolves
  const atEnd = ACKED_AT_EJECT.get(p) ?? new Map<number, boolean>();
  ACKED_AT_EJECT.set(p, atEnd);
  if (outdated && !atEnd.has(w.boot)) atEnd.set(w.boot, liveWant);
  const ejectedClean =
    outdated &&
    !!atEnd.get(w.boot) &&
    !!j &&
    !j.failed &&
    !j.closed &&
    !edits.unsaved;
  if (ejectedClean) p.reached.add('ackedAfterEject');
  const ackedWant = outdated ? ejectedClean : liveWant;
  if (c.acked() !== ackedWant)
    fail(
      p,
      'ackedApi',
      `acked() is ${c.acked()} with ${o.pending.length} pending, ${unlanded} unlanded, ${edits.held} held, ${edits.unsaved} unsaved, ${conflictsHeld} conflicts, read=${edits.read}`,
    );
  if (ackedWant) {
    p.reached.add('acked');
    const taken = welcomesTaken(w, w.boot).length;
    if (!taken) p.reached.add('ackedBeforeWelcome');
  }
  if (c.phase === 'running' && c.acked() && !ejectedClean && (!clean || held))
    fail(
      p,
      'ackedApi',
      `acked() true with ${o.pending.length} pending or ${o.held.length} held, durable=${j?.allDurable()}`,
    );
  // before the read what is pending is not known, so it counts as pending; a clear discarded everything
  const unackedWant =
    !edits.cleared &&
    (!edits.read ||
      edits.held > 0 ||
      edits.unsaved > 0 ||
      o.pending.length > 0 ||
      unlanded > 0);
  if (c.hasUnacked() !== unackedWant)
    fail(
      p,
      'hasUnacked',
      `hasUnacked() is ${c.hasUnacked()} with ${o.pending.length} pending, ${unlanded} unlanded, ${edits.held} held, ${edits.unsaved} unsaved, read=${edits.read}, cleared=${edits.cleared}`,
    );
  if (unackedWant) {
    p.reached.add('unacked');
    if (!edits.read) p.reached.add('unacked:beforeRead');
    if (edits.held) p.reached.add('unacked:held');
    if (edits.unsaved) p.reached.add('unacked:unsaved');
    if (j?.failed) p.reached.add('unacked:afterFailure');
  }
  if (edits.cleared && (o.pending.length || unlanded))
    p.reached.add('noneUnackedAfterClear');
  if (!unackedWant && edits.read && !welcomesTaken(w, w.boot).length)
    p.reached.add('noneUnackedBeforeWelcome');
  const last = w.acts[w.acts.length - 1];
  for (const x of w.waiters) {
    if (!p.seen.waiters.has(x) && !edits.read && x.boot === w.boot)
      p.reached.add('waiterBeforeRead');
    const before = p.seen.waiters.get(x) ?? 'pending';
    const now = settledText(x);
    p.seen.waiters.set(x, now);
    if (x.boot !== w.boot) continue;
    // the two halves agree after an ending: a waiter settles as `acked()` reads at that step
    if (before === 'pending' && now !== 'pending' && ended)
      if ((now === 'resolved') !== c.acked())
        fail(
          p,
          'ackedAgrees',
          `a waiter ${now} after the session ended for ${reason} while acked() is ${c.acked()}`,
        );
      else if (now === 'resolved') p.reached.add('waiter:resolvedAfterEject');
    if (
      before === 'pending' &&
      now === 'resolved' &&
      !ejectedClean &&
      (!clean || o.held.length)
    )
      fail(
        p,
        'whenAcked',
        `resolved with ${o.pending.length} pending or ${o.held.length} held`,
      );
    if (before === 'pending' && now === 'rejected:conflict' && !o.held.length)
      fail(p, 'whenAcked', `rejected for a conflict none of which is stored`);
    // a conflict rejects a waiter only while it is offered: stored and not yet answered by this boot
    const answered = new Set(
      w.asked.filter((a) => a.boot === w.boot).map((a) => a.key),
    );
    if (
      before === 'pending' &&
      now === 'rejected:conflict' &&
      o.held.length &&
      o.held.every((k) => answered.has(k))
    )
      fail(
        p,
        'whenAcked',
        `rejected for a conflict this boot already answered (${o.held.join()})`,
      );
    if (
      before === 'pending' &&
      now.startsWith('rejected') &&
      ended &&
      now !== `rejected:${reason}`
    )
      fail(
        p,
        'whenAcked',
        `rejected with ${now} after the session ended for ${reason}`,
      );
    if (
      before === 'pending' &&
      (now === 'rejected:storage' ||
        now === 'rejected:cleared' ||
        now === 'rejected:outdated') &&
      !ended
    )
      fail(p, 'whenAcked', `rejected with ${now} while storage works`);
    if (last.t === 'release' && now === 'pending' && c.phase === 'running') {
      if (ended)
        fail(p, 'whenAckedRejects', `still pending after the session ended`);
      else if (o.held.length && c.conflicts().length)
        fail(p, 'whenAckedRejects', `still pending while a conflict is listed`);
    }
  }
};

const waitersSettle: Check = (p) => {
  for (const x of p.w.waiters)
    if (x.boot === p.w.boot && x.settled.status === 'pending')
      fail(p, 'whenAckedSettles', `a waiter of the final boot never settled`);
};

const isRefusal = (d: Down): boolean =>
  (d.t === 'dropped' && d.reason !== 'generation') ||
  (d.t === 'refused' && d.reason !== 'duplicate');
// a drop's generation stamp against the generation of the last welcome taken on its connection, by index: older
// only in the same lineage below the installed index (another lineage, or nothing installed, counts as not older)
const dropAge = (
  d: { readonly lineage: string; readonly index: number },
  installed: Gen | null,
): 'older' | 'held' | 'newer' | 'other' =>
  !installed || d.lineage !== installed.lineage
    ? 'other'
    : d.index < installed.index
      ? 'older'
      : d.index > installed.index
        ? 'newer'
        : 'held';

// the owed snapshot and the refused effects of a boot, read off its connections' traces in order: a refusal, or a
// generation drop for the instance installed on that connection, raises a debt and moves its mark above the last
// hello id issued (every new debt does, owed or not); only a snapshot welcome answering a hello at or above the
// mark clears it; every snapshot welcome of a room that is not empty, answering or not, replaces the store and so
// removes the refused effects, and an empty one removes nothing; a refusal of a seed (`'seeded'`, or the host's) raises a debt and puts no effect in the store: the seed
// is the store, and a lost seed is never an effect still in it; a new connection keeps the debt and
// starts its ids again; a reboot starts with none
type DebtEvent = {
  readonly conn: Conn;
  readonly x: Conn['log'][number];
  readonly owed: boolean;
  readonly raised: boolean;
  readonly refused: ReadonlySet<string>;
  readonly lastInst: string | null;
  readonly seq: number;
  // whether the client owes a snapshot with no hello above the mark and none unanswered: it should ask
  readonly unasked: boolean;
};
// whether an own write is pending in a boot's state when it takes a message at a step: its `write` and no `acked` or
// `judged` for it, in what landed by the step the boot began at or in what the boot submitted before that step (the
// environment's log of submissions, which no client reads)
function pendingAt(w: World, boot: number, key: string, step: number): boolean {
  const from = w.bootSteps[boot] ?? 0;
  let written = false;
  let settled = false;
  const see = (r: Rec) => {
    if (r.k === 'write' && writeKey(r.w) === key) written = true;
    else if ((r.k === 'acked' || r.k === 'judged') && r.key === key)
      settled = true;
  };
  for (const st of w.journals()) {
    for (const b of st.history)
      if (b.boot < boot && b.step <= from) b.recs.forEach(see);
    for (const e of st.submitted ?? [])
      if (e.boot === boot && e.step < step) see(e.r);
  }
  return written && !settled;
}
// the trace ends at the boot's clear: from the call on the session sends nothing and a frame it takes changes nothing
// (what it hands over then is `closedAfterClear`)
function debtTrace(w: World, boot: number): DebtEvent[] {
  const out: DebtEvent[] = [];
  const cut = clearCallAt(w, boot);
  let owed = false;
  let after = 0;
  let refused = new Set<string>();
  let lastInst: string | null = null;
  let seq = 0;
  for (const conn of w.relay.everConns) {
    if (w.connBoot.get(conn.id) !== boot) continue;
    let lastId = 0;
    let answered = 0;
    let installed: Gen | null = null;
    const seedsUp = new Set<string>();
    // a new connection starts its hello ids again: any answering snapshot on it is above the mark (an empty one
    // clears the debt and leaves the effects, so the mark matters with no debt open too)
    after = 0;
    for (const x of conn.log) {
      if (x.step >= cut) break;
      let raised = false;
      if ('up' in x) {
        if (x.up.t === 'hello') lastId = x.up.id;
        if (x.up.t === 'env' && x.up.w.seed) seedsUp.add(writeKey(x.up.w));
      } else {
        const d = x.down;
        if (d.t === 'welcome') {
          installed = d.gen;
          lastInst = d.gen.inst;
          seq = d.seq;
          if (d.answers !== null) answered = Math.max(answered, d.answers);
          if (d.kind === 'snapshot' && d.answers !== null && d.answers > after)
            owed = false;
          if (d.kind === 'snapshot' && !d.empty) refused = new Set();
        } else if (d.t === 'peer' && !installed) {
          // an envelope taken before its connection's welcome changes nothing
        } else if (
          (d.t === 'dropped' || d.t === 'refused') &&
          isRefusal(d) &&
          !pendingAt(w, boot, d.key, x.step)
        ) {
          // an answer for an own write that is not pending changes nothing, a drop or a refusal
          if (d.t === 'refused') seq = Math.max(seq, d.seq);
        } else if (d.t !== 'rejected') {
          if (d.t !== 'dropped') seq = Math.max(seq, d.seq);
          const raises =
            isRefusal(d) ||
            (d.t === 'dropped' &&
              d.reason === 'generation' &&
              dropAge(d, installed) !== 'older');
          const seedRefused = seedsUp.has(d.key);
          if (isRefusal(d) && !seedRefused)
            refused = new Set([...refused, d.key]);
          if (raises) {
            owed = true;
            raised = true;
            after = lastId;
          }
        }
      }
      const unasked = owed && lastId <= after && answered >= lastId;
      out.push({ conn, x, owed, raised, refused, lastInst, seq, unasked });
    }
  }
  return out;
}

// held conflicts are listed in the order of the writes' own records: every notice the application
// got and the list the client offers at every step follow the order in which the writes' records landed (the
// environment's landed batches, which no client reads); one order for every boot, so it is the same across a reboot
// and a compaction
const CONFLICT_ORDER = new WeakMap<
  Probe,
  { rank: Map<string, number>; seen: Map<J, number>; notices: number }
>();
const conflictOrder: Check = (p) => {
  const w = p.w;
  let m = CONFLICT_ORDER.get(p);
  if (!m) {
    m = { rank: new Map(), seen: new Map(), notices: 0 };
    CONFLICT_ORDER.set(p, m);
  }
  const rank = m.rank;
  for (const st of w.journals()) {
    for (const b of st.history.slice(m.seen.get(st) ?? 0))
      for (const r of b.recs)
        if (r.k === 'write' && !rank.has(writeKey(r.w)))
          rank.set(writeKey(r.w), rank.size);
    m.seen.set(st, st.history.length);
  }
  const ordered = (list: readonly string[], what: string) => {
    for (let i = 1; i < list.length; i++)
      if (
        (rank.get(list[i - 1]) ?? Infinity) >= (rank.get(list[i]) ?? Infinity)
      )
        return fail(
          p,
          'conflictOrder',
          `${what} lists ${list.join()}, not in the order of the writes' records`,
        );
  };
  for (const n of w.app.notices.slice(m.notices)) {
    ordered(n.list, `the notice of boot ${n.boot} at step ${n.step}`);
    if (n.list.length > 1) p.reached.add('conflicts:several');
  }
  m.notices = w.app.notices.length;
  if (runningClient(w)) ordered(w.client.conflicts(), 'the offered list');
};

// at most one snapshot hello is outstanding on a connection: no hello is handed over while an earlier one on that
// connection is unanswered; an answer that leaves a debt open is followed at once by a new hello; a hello after the
// first of a connection is handed over only while a debt is open
const oneHelloOutstanding: Check = (p) => {
  const w = p.w;
  for (let b = 1; b <= w.boot; b++) {
    const trace = debtTrace(w, b);
    let lastId = 0;
    let answered = 0;
    trace.forEach((e, i) => {
      const prev = trace[i - 1];
      if (prev?.conn !== e.conn) {
        lastId = 0;
        answered = 0;
      }
      const onConn = prev?.conn === e.conn ? prev : null;
      if ('up' in e.x) {
        if (e.x.up.t !== 'hello') return;
        const id = e.x.up.id;
        if (lastId > answered)
          fail(
            p,
            'oneHelloOutstanding',
            `hello ${id} on ${e.conn.id} while hello ${lastId} is unanswered`,
          );
        if (lastId > 0 && !onConn?.owed)
          fail(
            p,
            'oneHelloOutstanding',
            `hello ${id} on ${e.conn.id} while no debt is open`,
          );
        lastId = id;
        return;
      }
      const d = e.x.down;
      if (d.t !== 'welcome' || d.answers === null) return;
      answered = Math.max(answered, d.answers);
      if (d.answers !== lastId || !e.owed) return;
      p.reached.add('answerLeftDebt');
      const next = trace[i + 1];
      if (
        !next ||
        next.conn !== e.conn ||
        !('up' in next.x) ||
        next.x.up.t !== 'hello' ||
        next.x.step !== e.x.step
      )
        fail(
          p,
          'oneHelloOutstanding',
          `the answer to hello ${d.answers} on ${e.conn.id} left a debt open and no hello followed`,
        );
    });
  }
};

const runningClient = (w: World): boolean => {
  const c = w.client;
  const j = c.journal;
  return c.phase === 'running' && !!j && !j.failed && !j.closed && !c.ended;
};

// a refused write's local effect stays in the store until a snapshot of a room that is not empty installs
const refusedState: Check = (p) => {
  const w = p.w;
  if (!runningClient(w)) return;
  const trace = debtTrace(w, w.boot);
  const want = trace.length ? trace[trace.length - 1].refused : new Set();
  const got = [...w.client.refusedInStore()].sort().join();
  if (got !== [...want].sort().join())
    fail(
      p,
      'refusedInStore',
      `refused effects ${got} in the store, the wire says ${[...want].sort().join()}`,
    );
  if (want.size) p.reached.add('refusedInStore');
};

// a generation drop stamped with the generation held on that connection or a newer one (by index) raises a debt (a
// hello follows it in the same step, unless one is still unanswered); one stamped with an older index raises none
const generationDropDebt: Check = (p) => {
  const w = p.w;
  for (const conn of w.relay.everConns) {
    let installed: Gen | null = null;
    const cut = clearCallAt(w, w.connBoot.get(conn.id) ?? 0);
    conn.log.forEach((x, i) => {
      if (!('down' in x) || x.step >= cut) return;
      const d = x.down;
      if (d.t === 'welcome') installed = d.gen;
      if (d.t !== 'dropped' || d.reason !== 'generation') return;
      // asked: a hello handed in the same step, or one still unanswered
      const next = conn.log[i + 1];
      const before = conn.log.slice(0, i);
      const lastId = before.reduce(
        (n, y) => ('up' in y && y.up.t === 'hello' ? y.up.id : n),
        0,
      );
      const answered = before.reduce(
        (n, y) =>
          'down' in y && y.down.t === 'welcome' && y.down.answers !== null
            ? Math.max(n, y.down.answers)
            : n,
        0,
      );
      const now =
        !!next && 'up' in next && next.up.t === 'hello' && next.step === x.step;
      const age = dropAge(d, installed);
      const held = age !== 'older';
      p.reached.add(`generationDrop:${age}`);
      if (held && !now && answered >= lastId)
        fail(
          p,
          'generationDropDebt',
          `a drop of ${d.key} stamped ${d.lineage}#${d.index} (${age}) raised no debt`,
        );
      if (!held && now)
        fail(
          p,
          'generationDropDebt',
          `a drop of ${d.key} for the older ${d.inst} raised a debt`,
        );
    });
  }
};

// each hello names the instance of the last welcome this boot took and the highest sequence number it took, or
// nothing when it owes a snapshot or took no welcome yet
const helloSince: Check = (p) => {
  const w = p.w;
  for (let b = 1; b <= w.boot; b++) {
    let prev: DebtEvent | null = null;
    for (const e of debtTrace(w, b)) {
      if ('up' in e.x && e.x.up.t === 'hello') {
        const owed = prev?.owed ?? false;
        const inst = prev?.lastInst ?? null;
        const want =
          owed || inst === null ? null : { inst, seq: prev?.seq ?? 0 };
        if (JSON.stringify(e.x.up.since) !== JSON.stringify(want))
          fail(
            p,
            'helloSince',
            `hello ${e.x.up.id} on ${e.conn.id} names ${JSON.stringify(e.x.up.since)}, want ${JSON.stringify(want)}`,
          );
        if (want) p.reached.add('helloNamesState');
      }
      prev = e;
    }
  }
};

// every hello a boot hands over names its journal's origin: the `born` record of the journal that boot runs on (its
// memory journal when it found the stored one unreadable), in the newest stretch of that journal landed before
// the hello (a clear starts a new stretch); the flag that gives each boot a fresh origin records none and is skipped
const helloOrigin: Check = (p) => {
  const w = p.w;
  if (w.cfg.freshOriginPerBoot) return;
  for (const conn of w.relay.everConns) {
    const b = w.connBoot.get(conn.id) as number;
    const mem = w.memories.find((st) => st.history.some((x) => x.boot === b));
    const st = bootInfo(w, b).unreadable && mem ? mem : w.storage;
    for (const x of conn.log) {
      if (!('up' in x) || x.up.t !== 'hello') continue;
      const history = st.history.filter((h) => h.step <= x.step);
      const top = Math.max(0, ...history.map((h) => h.seq));
      const clears = st.clears.filter((c) => c < top);
      const born = recsOf(liveSeg({ ...st, history, clears })).find(
        (r) => r.k === 'born',
      );
      const want = born?.k === 'born' ? born.origin : null;
      if (x.up.origin !== want)
        fail(
          p,
          'helloOrigin',
          `hello ${x.up.id} on ${conn.id} names ${x.up.origin}, boot ${b}'s journal was born ${want}`,
        );
      p.reached.add('helloOriginChecked');
    }
  }
};

// the generation a boot's journal held when the boot read it: the last `adopted` on storage at the
// read's step, read back from the stored shape at that step (a check runs after every step); none when the boot ran
// over a memory journal. A boot whose read was not seen at its step falls back to the stored records landed before the
// read, in the segment that was live then
const HELD_AT_READ = new WeakMap<World, Map<number, string | null>>();
function heldAtRead(w: World, b: number): string | null {
  const memo = HELD_AT_READ.get(w) ?? new Map<number, string | null>();
  HELD_AT_READ.set(w, memo);
  const info = bootInfo(w, b);
  if (!memo.has(b) && info.readStep === w.step && b === w.boot) {
    const st = w.storage;
    let inst = info.unreadable ? null : (st.snap?.state.adopted?.inst ?? null);
    if (!info.unreadable)
      for (const x of st.batches)
        for (const r of x.recs) if (r.k === 'adopted') inst = r.gen.inst;
    memo.set(b, inst);
  }
  if (memo.has(b)) return memo.get(b) as string | null;
  if (info.unreadable) return null;
  let inst: string | null = null;
  for (const r of recsOf(
    liveSeg({
      ...w.storage,
      history: w.storage.history.filter((x) => x.step < info.readStep),
    }),
  ))
    if (r.k === 'adopted') inst = r.gen.inst;
  return inst;
}

// the member's press for the running boot, from the schedule, storage and the wire: unpressed
// at the boot's start (a press belongs to the boot that made it); a `press` act sets it; a welcome the boot took of
// another instance than the one its journal held (at the read, `heldAtRead`, then each welcome it took) releases it
function pressEvents(w: World, b: number): { step: number; on: boolean }[] {
  const info = bootInfo(w, b);
  const out = info.steps.flatMap((x) =>
    x.a.t === 'press' ? [{ step: x.step, on: x.a.on, inst: null }] : [],
  ) as { step: number; on: boolean; inst: string | null }[];
  for (const c of w.relay.everConns)
    if (w.connBoot.get(c.id) === b)
      for (const x of c.log)
        if ('down' in x && x.down.t === 'welcome')
          out.push({ step: x.step, on: false, inst: x.down.gen.inst });
  out.sort((a, z) => a.step - z.step);
  let last = heldAtRead(w, b);
  return out.flatMap((e) => {
    if (e.inst === null) return [{ step: e.step, on: e.on }];
    const changed = e.inst !== last;
    last = e.inst;
    return changed ? [{ step: e.step, on: false }] : [];
  });
}
// a reboot pressed before its first welcome, and that welcome was of the generation its journal held
function earlyPressKept(w: World, b: number): boolean {
  const held = heldAtRead(w, b);
  if (held === null) return false;
  let first: { step: number; inst: string } | null = null;
  for (const c of w.relay.everConns)
    if (w.connBoot.get(c.id) === b)
      for (const x of c.log)
        if (
          'down' in x &&
          x.down.t === 'welcome' &&
          (!first || x.step < first.step)
        )
          first = { step: x.step, inst: x.down.gen.inst };
  if (!first || first.inst !== held) return false;
  const at = first.step;
  return bootInfo(w, b).steps.some(
    (x) => x.a.t === 'press' && x.a.on && x.step < at,
  );
}
function pressedNow(w: World): boolean {
  const ev = pressEvents(w, w.boot);
  return ev.length ? ev[ev.length - 1].on : false;
}

// readiness, recomputed from the schedule, the wire and storage
const readiness: Check = (p) => {
  const w = p.w;
  const c = w.client;
  const j = c.journal;
  const pressed = pressedNow(w);
  const conn = [...w.relay.conns]
    .reverse()
    .find((x) => w.connBoot.get(x.id) === w.boot);
  const welcomed = !!conn?.taken.some((d) => d.t === 'welcome');
  const trace = debtTrace(w, w.boot);
  const owed = !!trace.length && trace[trace.length - 1].owed;
  const rest =
    welcomed &&
    !owed &&
    !!j &&
    !j.failed &&
    !j.closed &&
    !c.ended &&
    j.allDurable() &&
    oracle(live(w)).pending.length === 0;
  const want = pressed && rest;
  for (const x of w.app.statuses)
    if (x.ready && !x.durable)
      fail(
        p,
        'readyNotice',
        `status ready at step ${x.step} while a group was not on storage`,
      );
  // after a welcome of another generation the client declares itself ready only after a new press
  for (const x of w.app.statuses) {
    if (x.boot !== w.boot || !x.ready) continue;
    const ev = pressEvents(w, x.boot).filter((e) => e.step <= x.step);
    if (ev.length && !ev[ev.length - 1].on)
      fail(
        p,
        'readyAfterPress',
        `status ready at step ${x.step} with the press released by a welcome of another generation and not given again`,
      );
    if (ev.some((e) => !e.on) && ev[ev.length - 1]?.on)
      p.reached.add('readyAfterPressAgain');
  }
  if (c.ready() !== want)
    fail(
      p,
      'readiness',
      `ready() is ${c.ready()}, the conjunction says ${want}`,
    );
  if (want) p.reached.add('ready');
  if (rest && !pressed) p.reached.add('readyButUnpressed');
  if (earlyPressKept(w, w.boot)) p.reached.add('pressKeptAtReboot');
  if (owed) p.reached.add('owedSnapshot');
  if (
    owed &&
    pressed &&
    welcomed &&
    j?.allDurable() &&
    !oracle(live(w)).pending.length
  )
    p.reached.add('notReadyOnlyOwed');
  // every debt, a later one included, is asked for: at the end of each step, an owed snapshot has a hello above
  // its mark handed over, or a hello still unanswered whose answer will lead to one
  const lastOnConn = conn && trace.filter((e) => e.conn === conn).pop();
  if (lastOnConn?.unasked)
    fail(
      p,
      'owedAsks',
      `a snapshot is owed on ${conn?.id} and no hello asks for it`,
    );
};

// a version with a stored record is never stored again in its journal; the relay never sees two contents for
// one identity
const versionsOnce: Check = (p) => {
  for (const st of p.w.journals()) {
    const ids = new Set<string>();
    for (const r of recsOf(st.history))
      if (r.k === 'write') {
        const k = writeKey(r.w);
        if (ids.has(k)) fail(p, 'versionsOnce', `${k} stored twice`);
        ids.add(k);
      }
  }
  const seen = new Map<string, string>();
  for (const r of p.w.relay.received) {
    const k = writeKey(r.env);
    const body = JSON.stringify({ ...r.env, inst: '', lineage: '', index: 0 });
    const was = seen.get(k);
    if (was !== undefined && was !== body)
      fail(p, 'oneContent', `${k} reached the relay with two contents`);
    seen.set(k, body);
  }
};

// per journal (and per clear): the origin's record lands before any write, once; every write is of that
// origin; a write is unbound only while nothing was adopted; origins are never reused
const originRules: Check = (p) => {
  const origins: string[] = [];
  for (const seg of allSegs(p.w)) {
    let born: string | null = null;
    let adopted = false;
    for (const b of seg) {
      for (const r of b.recs) {
        if (r.k === 'born') {
          if (born !== null)
            fail(p, 'bornFirst', `a second origin recorded in one journal`);
          born = r.origin;
          origins.push(r.origin);
        }
        if (r.k === 'adopted') adopted = true;
        if (r.k !== 'write') continue;
        if (r.w.inst === '' && adopted)
          fail(
            p,
            'unboundOnlyFresh',
            `${writeKey(r.w)} minted unbound after a generation was adopted`,
          );
        if (p.w.cfg.freshOriginPerBoot) continue;
        if (born === null || b.recs.some((x) => x.k === 'born'))
          fail(
            p,
            'bornFirst',
            `a write stored before the origin's record landed alone`,
          );
        else if (r.w.o !== born)
          fail(
            p,
            'oneOrigin',
            `${writeKey(r.w)} stored in the journal of ${born}`,
          );
      }
    }
  }
  if (new Set(origins).size !== origins.length)
    fail(p, 'originFresh', `an origin was minted twice: ${origins.join()}`);
  for (let b = 2; b <= p.w.boot; b++) {
    const info = bootInfo(p.w, b);
    if (info.unreadable || p.w.cfg.freshOriginPerBoot) continue;
    const before = recsOf(
      liveSeg({
        ...p.w.storage,
        history: p.w.storage.history.filter((x) => x.step < info.readStep),
      }),
    ).find((r) => r.k === 'born');
    const mine = p.w.storage.history.filter((x) => x.boot === b);
    if (before?.k === 'born' && info.readStep < info.to)
      for (const r of recsOf(mine))
        if (r.k === 'write' && r.w.o !== before.origin)
          fail(
            p,
            'originContinues',
            `boot ${b} wrote ${writeKey(r.w)} instead of continuing ${before.origin}`,
          );
  }
};

// each stored write carries at least the floor the stored records before it give
const floorsAtMint: Check = (p) => {
  for (const seg of allSegs(p.w)) {
    const rf = new RuleFloors();
    for (const r of recsOf(seg)) {
      const floor =
        r.k === 'write' && !r.w.seed ? (rf.floors().get(r.w.path) ?? 0) : 0;
      rf.feed(r, GROUP.get(r) ?? '');
      if (r.k !== 'write') continue;
      if (r.w.seed) continue;
      if (r.w.epoch < floor + (r.w.bump ? 1 : 0))
        fail(
          p,
          'floorsAtMint',
          `${writeKey(r.w)} at epoch ${r.w.epoch} under a floor of ${floor}`,
        );
      if (floor > 0) p.reached.add('floorApplied');
    }
  }
};

// the siblings a boot holds at each path at a step, derived from what it took off its connections by then:
// a snapshot welcome sets every path's siblings it carries (a seed's is the root's: held at no path) and
// forgets the others; a delta applies its writes, a peer broadcast its write, an echo or a duplicate answer for an own
// write this boot handed over on that connection, still pending then, that write. Each applied write removes its
// origin's sibling and the dots it cites and adds itself; a seed drops every path's siblings
type SibView = { sibs: [string, string, number][]; from: string };
type Taken = {
  key: string;
  o: string;
  path: Path;
  epoch: number;
  cites: readonly string[];
  seed?: boolean;
};
function takeWrite(regs: Map<Path, SibView>, x: Taken, from: string): void {
  if (x.seed) {
    for (const path of PATHS) regs.set(path, { sibs: [], from });
    return;
  }
  const was = regs.get(x.path)?.sibs ?? [];
  regs.set(x.path, {
    sibs: [
      ...was.filter(([o, k]) => o !== x.o && !x.cites.includes(k)),
      [x.o, x.key, x.epoch],
    ],
    from,
  });
}
function regsTaken(w: World, b: number, step: number): Map<Path, SibView> {
  const regs = new Map<Path, SibView>();
  for (const c of w.relay.everConns) {
    if (w.connBoot.get(c.id) !== b) continue;
    const handed = new Map<string, Write>();
    let welcomed = false;
    for (const x of c.log) {
      if (x.step > step) break;
      if ('up' in x) {
        if (x.up.t === 'env') handed.set(writeKey(x.up.w), x.up.w);
        continue;
      }
      const d = x.down;
      // an envelope taken before its connection's welcome is dropped
      if (d.t === 'peer' && !welcomed) continue;
      if (d.t === 'welcome') {
        welcomed = true;
        if (d.kind === 'snapshot') {
          regs.clear();
          for (const [path, r] of d.regs)
            regs.set(path, {
              sibs: (r.sibs ?? [])
                .filter(([, k]) => k !== r.seed)
                .map(([o, k, e]): [string, string, number] => [o, k, e]),
              from: d.kind,
            });
        } else for (const a of d.writes ?? []) takeWrite(regs, a, d.kind);
      } else if (d.t === 'peer')
        takeWrite(
          regs,
          {
            key: d.key,
            o: dotOf(d.key)[0],
            path: d.path,
            epoch: d.epoch,
            cites: d.cites,
          },
          'peer',
        );
      else if (
        d.t === 'echo' ||
        (d.t === 'refused' && d.reason === 'duplicate')
      ) {
        const own = handed.get(d.key);
        if (!own || !pendingAt(w, b, d.key, x.step)) continue;
        takeWrite(regs, { ...own, key: d.key, seed: !!own.seed }, 'own');
      }
    }
  }
  return regs;
}

// what each stored write a running boot minted should carry: it cites every sibling its boot held
// at its path when it minted it, and its epoch is the highest of those siblings' epochs and the floor (`RuleFloors`,
// the floor rule's words), plus one for a bump. The siblings held are the ones its frames gave (`regsTaken`), with the
// own writes still in the store over them in record order: a write pending before it, or one the client keeps after its
// verdict (`keptAfterVerdict`), newest or not; one a later own write at the path superseded only removes
// the dots it cites; a seed drops the own writes before it. A pending seed that
// a snapshot of a room that is not empty, taken by the minting boot after the seed was recorded, replaced (contested),
// is not in the store, nor what it parked then: its carried entries and the writes recorded after it before that
// snapshot. Held edits are left out (they see only the held edits before them, `requestsKept`)
type MintView = {
  readonly boot: number;
  readonly cites: readonly string[];
  readonly epoch: number;
  readonly from: string | null;
  readonly overlaid: boolean;
  readonly reach: readonly string[];
};
const MINT_VIEWS = new WeakMap<World, [number, Map<string, MintView>]>();
function mintViews(w: World): Map<string, MintView> {
  const memo = MINT_VIEWS.get(w);
  if (memo && memo[0] === w.step) return memo[1];
  const out = new Map<string, MintView>();
  const held = new Set<string>();
  for (let b = 1; b <= w.boot; b++) {
    const recs = recsOf(batchesOf(w, b));
    const replacements = new Set(
      recs.flatMap((r) =>
        r.k === 'answered' && r.replacement ? [r.replacement] : [],
      ),
    );
    const heldN = writeRequests(w, b).filter(
      (q) => q.step < runningStep(w, b),
    ).length;
    recs
      .flatMap((r) =>
        r.k === 'write' && !r.w.seed && !replacements.has(writeKey(r.w))
          ? [r.w]
          : [],
      )
      .slice(0, heldN)
      .forEach((x) => held.add(writeKey(x)));
  }
  for (const seg of allSegs(w)) {
    const writes = new Map<string, Write>();
    const fate = new Map<string, Fate | null>();
    const wrote = new Map<string, number>();
    const carriedBy = new Map<string, readonly string[]>();
    const rf = new RuleFloors();
    for (const b of seg)
      b.recs.forEach((r, i) => {
        const at = b.stamps?.[i]?.step ?? b.step;
        if (r.k === 'seed') carriedBy.set(r.key, r.carried);
        if (r.k === 'acked' && !fate.has(r.key)) fate.set(r.key, null);
        if (r.k === 'judged' && !fate.has(r.key))
          fate.set(r.key, {
            verdict: r.verdict,
            step: at,
            boot: b.boot,
            wrote: wrote.get(r.key) ?? -1,
          });
        const floor = r.k === 'write' ? (rf.floors().get(r.w.path) ?? 0) : 0;
        rf.feed(r, groupOf(b, i));
        if (r.k !== 'write') return;
        const key = writeKey(r.w);
        const minted = r.w;
        writes.set(key, minted);
        wrote.set(key, at);
        if (held.has(key) || minted.seed) return;
        const step = b.stamps?.[i]?.step ?? -1;
        const reach: string[] = [];
        const regs = regsTaken(w, b.boot, step);
        const from = regs.get(minted.path)?.from ?? null;
        const frames = [...(regs.get(minted.path)?.sibs ?? [])];
        // the pending seeds a snapshot of a room that is not empty replaced in this boot, and what each parked then
        const replacing = storeReplacedAt(w, b.boot).filter((s) => s <= step);
        const out_ = new Set<string>();
        for (const [k, x] of writes) {
          if (!x.seed || fate.has(k) || k === key) continue;
          const s = Math.max(
            -1,
            ...replacing.filter((s) => s > (wrote.get(k) ?? Infinity)),
          );
          if (s < 0) continue;
          out_.add(k);
          for (const c of carriedBy.get(k) ?? []) out_.add(c);
          let after = false;
          for (const [d] of writes) {
            if (d === k) after = true;
            else if (after && d !== key && (wrote.get(d) ?? Infinity) < s)
              out_.add(d);
          }
        }
        let newest: string | null = null;
        for (const [k, x] of writes)
          if (k !== key && (x.seed || x.path === minted.path)) newest = k;
        let overlaid = false;
        for (const [k, x] of writes) {
          if (k === key) continue;
          if (!x.seed && x.path !== minted.path) continue;
          const kept =
            fate.has(k) && keptAfterVerdict(w, x, fate.get(k), b.boot, step);
          if (fate.has(k) && !kept) continue;
          if (out_.has(k)) {
            reach.push('mintFrom:replacedSeed');
            continue;
          }
          if (kept)
            reach.push(x.seed ? 'mintFrom:lostSeed' : 'mintFrom:refused');
          // a seed drops the own writes before it; every frame the boot holds came after it (it was minted at a
          // welcome of an empty room). An own write a later own write at the path superseded keeps what it did to the
          // others: the dots it cites stay removed
          if (x.seed) regs.set(minted.path, { sibs: [...frames], from: 'own' });
          else if (k !== newest) {
            const was = regs.get(minted.path);
            const sibs = (was?.sibs ?? []).filter(
              ([, d]) => !x.cites.includes(d),
            );
            if (kept) reach.push('mintFrom:olderRefused');
            if (kept && sibs.length < (was?.sibs.length ?? 0))
              reach.push('mintCites:olderRefusedRemoved');
            regs.set(minted.path, { sibs, from: was?.from ?? 'own' });
          } else takeWrite(regs, { ...x, key: k }, 'own');
          overlaid = true;
        }
        const sibs = regs.get(minted.path)?.sibs ?? [];
        const top = Math.max(0, ...sibs.map(([, , e]) => e));
        if (sibs.length > 1) reach.push('mintCites:several');
        out.set(key, {
          boot: b.boot,
          cites: sibs.map(([, k]) => k),
          epoch: Math.max(top, floor) + (minted.bump ? 1 : 0),
          from,
          overlaid,
          reach,
        });
      });
  }
  MINT_VIEWS.set(w, [w.step, out]);
  return out;
}
const sortedText = (xs: readonly string[]): string =>
  JSON.stringify([...xs].sort());
const mintContext: Check = (p) => {
  const views = mintViews(p.w);
  for (const seg of allSegs(p.w))
    for (const r of recsOf(seg)) {
      if (r.k !== 'write') continue;
      const key = writeKey(r.w);
      // a seed's own context, by rule: one root set citing nothing at epoch 0 (seedWhenEmpty checks the rest)
      if (r.w.seed) {
        if (r.w.epoch !== 0 || r.w.cites.length)
          fail(p, 'mintContext', `seed ${key} minted with a context`);
        continue;
      }
      const v = views.get(key);
      if (!v) continue;
      v.reach.forEach((x) => p.reached.add(x));
      if (
        r.w.epoch !== v.epoch ||
        sortedText(r.w.cites) !== sortedText(v.cites)
      )
        fail(
          p,
          'mintContext',
          `${key} minted with ${JSON.stringify({ epoch: r.w.epoch, cites: r.w.cites })}, boot ${v.boot} held ${JSON.stringify({ epoch: v.epoch, cites: v.cites })}`,
        );
      if (v.from && !v.overlaid) p.reached.add(`mintFrom:${v.from}`);
    }
};

// an admitted own write supersedes exactly the siblings its writer held at its path when it minted it,
// read at the relay: of the siblings the witness's register held at the path when the relay took it, it removes
// the ones the mint oracle says the client held (from the frames it took and the writes it recorded, never from its
// state) and its own origin's, and no other. Held edits and seeds are left out
const supersedesHeld: Check = (p) => {
  const w = p.w;
  const views = mintViews(w);
  const ex = epochWitness(w);
  for (const r of w.relay.received) {
    if (r.out !== 'admitted' || !own(r.env.o) || r.env.seed) continue;
    const key = writeKey(r.env);
    const v = views.get(key);
    if (!v) continue;
    const live = [...(ex.regAt.get(r)?.sibs ?? [])];
    const removed = live
      .filter(([o, [k]]) => o === r.env.o || r.env.cites.includes(k))
      .map(([, [k]]) => k);
    const want = live
      .filter(([o, [k]]) => o === r.env.o || v.cites.includes(k))
      .map(([, [k]]) => k);
    if (sortedText(removed) !== sortedText(want))
      fail(
        p,
        'supersedesHeld',
        `${key} admitted at ${r.env.path} superseded ${JSON.stringify(removed)}, its writer held ${JSON.stringify(v.cites)} of the live ${JSON.stringify(live.map(([, [k]]) => k))}`,
      );
    if (want.filter((k) => !k.startsWith(`${r.env.o}@`)).length > 1)
      p.reached.add('supersedes:several');
    else if (want.some((k) => !k.startsWith(`${r.env.o}@`)))
      p.reached.add('supersedes:peer');
  }
};

// a stored write ends with one outcome; an answer names its replacement, stored in the same batch with the
// conflict's content
const oneOutcome: Check = (p) => {
  for (const seg of allSegs(p.w)) {
    const acked = new Set<string>();
    const judged = new Set<string>();
    const conflicted = new Set<string>();
    const writes = new Map<string, Write>();
    for (const b of seg)
      for (const r of b.recs) {
        if (r.k === 'write') writes.set(writeKey(r.w), r.w);
        if (r.k === 'acked') acked.add(r.key);
        if (r.k === 'judged') {
          // the one second judgement: a held conflict a seed carries, or a refused write with an `unstored` verdict not
          // yet reported, is subsumed when that seed is admitted
          const subsumes = r.verdict === 'subsumed' && conflicted.has(r.key);
          if (judged.has(r.key) && !subsumes)
            fail(p, 'oneOutcome', `${r.key} judged twice`);
          if (!judged.has(r.key) && r.verdict === 'subsumed')
            fail(p, 'oneOutcome', `${r.key} subsumed without a conflict`);
          if (isConflict(r.verdict) || isUnstored(r.verdict))
            conflicted.add(r.key);
          else conflicted.delete(r.key);
          judged.add(r.key);
        }
        if (r.k === 'answered' || r.k === 'reported') conflicted.delete(r.key);
        if (r.k !== 'answered') continue;
        if (r.how === 'discard') {
          if (r.replacement !== null)
            fail(
              p,
              'answeredNames',
              `a discard of ${r.key} names a replacement`,
            );
          continue;
        }
        const rep = b.recs.find(
          (x) => x.k === 'write' && writeKey(x.w) === r.replacement,
        );
        if (rep?.k !== 'write')
          fail(
            p,
            'answeredNames',
            `the reauthor of ${r.key} names ${r.replacement}, not stored with it`,
          );
        else if (rep.w.content !== writes.get(r.key)?.content)
          fail(
            p,
            'answeredNames',
            `the replacement of ${r.key} carries other content`,
          );
      }
    for (const k of acked)
      if (judged.has(k))
        fail(p, 'oneOutcome', `${k} stored both acked and judged`);
  }
};

// what the schedule asked a boot to write, in order: its write acts (held ones included) and the writes its
// status hooks made
function writeRequests(w: World, b: number) {
  const acts = bootInfo(w, b).steps.flatMap((x) =>
    x.a.t === 'write' && x.step <= w.step
      ? [
          {
            step: x.step,
            path: x.a.path,
            bump: x.a.bump,
            schemaOk: x.a.schemaOk,
          },
        ]
      : [],
  );
  const hooks = w.app.hookWrites
    .filter((h) => h.boot === b)
    .map((h) => ({ step: h.step, path: h.path, bump: h.bump, schemaOk: true }));
  return [...acts, ...hooks].sort((x, y) => x.step - y.step);
}
// the step a boot started running: its read, or for a boot that records a new origin the first release after
// that record landed
function runningStep(w: World, b: number): number {
  const info = bootInfo(w, b);
  const bornAt = batchesOf(w, b).find((x) =>
    x.recs.some((r) => r.k === 'born'),
  );
  if (!bornAt) return info.readStep;
  return (
    info.steps.find((x) => x.a.t === 'release' && x.step > bornAt.step)?.step ??
    Infinity
  );
}
const batchesOf = (w: World, b: number) =>
  w.journals().flatMap((st) => st.history.filter((x) => x.boot === b));

// each stored write is the edit that was asked for, field by field and in order (a reauthor's replacement aside);
// each stored answer is the answer that was asked for, and a replacement repeats the conflict's write
const requestsKept: Check = (p) => {
  const w = p.w;
  const writes = new Map<string, Write>();
  for (const r of stored(w))
    if (r.k === 'write') writes.set(writeKey(r.w), r.w);
  for (let b = 1; b <= w.boot; b++) {
    const batches = batchesOf(w, b);
    const recs = recsOf(batches);
    const replacements = new Set(
      recs.flatMap((r) =>
        r.k === 'answered' && r.replacement ? [r.replacement] : [],
      ),
    );
    const want = writeRequests(w, b);
    const got = recs.flatMap((r) =>
      r.k === 'write' && !r.w.seed && !replacements.has(writeKey(r.w))
        ? [r.w]
        : [],
    );
    if (got.length > want.length)
      fail(
        p,
        'intentKept',
        `boot ${b} stored ${got.length} writes, ${want.length} asked`,
      );
    got.forEach((x, i) => {
      const q = want[i];
      if (
        q &&
        (x.path !== q.path || x.bump !== q.bump || x.schemaOk !== q.schemaOk)
      )
        fail(
          p,
          'intentKept',
          `${writeKey(x)} stored as ${x.path}/${x.bump}/${x.schemaOk}, asked ${q.path}/${q.bump}/${q.schemaOk}`,
        );
      if (q && q.step < runningStep(w, b)) {
        if (q.bump) p.reached.add('heldBumpChecked');
        if (!q.schemaOk) p.reached.add('heldSchemaChecked');
      }
    });
    // a held edit cites nothing of the restored tail: only held edits of its boot before it
    const heldN = want.filter((q) => q.step < runningStep(w, b)).length;
    const heldKeys = new Set<string>();
    for (const x of got.slice(0, heldN)) {
      const bad = x.cites.filter((c) => !heldKeys.has(c));
      if (bad.length)
        fail(
          p,
          'heldCitesNothingRestored',
          `held edit ${writeKey(x)} cites ${bad.join()}`,
        );
      for (const h of handoffs(w))
        if (
          writeKey(h.env) === writeKey(x) &&
          h.env.cites.some((c) => !heldKeys.has(c))
        )
          fail(
            p,
            'heldCitesNothingRestored',
            `held edit ${writeKey(x)} handed over citing ${h.env.cites.join()}`,
          );
      heldKeys.add(writeKey(x));
      p.reached.add('heldCitesChecked');
    }
    const asked = w.asked.filter((x) => x.boot === b);
    const answers = recs.flatMap((r) => (r.k === 'answered' ? [r] : []));
    if (answers.length > asked.length)
      fail(
        p,
        'answersKept',
        `boot ${b} stored ${answers.length} answers, ${asked.length} asked`,
      );
    answers.forEach((r, i) => {
      const q = asked[i];
      if (q && (q.key !== r.key || q.how !== r.how))
        fail(
          p,
          'answersKept',
          `stored ${r.how} of ${r.key}, asked ${q.how} of ${q.key}`,
        );
    });
    for (const bt of batches)
      for (const r of bt.recs) {
        if (r.k !== 'answered' || r.how !== 'reauthor') continue;
        const old = writes.get(r.key);
        const rep = bt.recs.find(
          (x) => x.k === 'write' && writeKey(x.w) === r.replacement,
        );
        if (!old || rep?.k !== 'write') continue;
        const n = rep.w;
        if (
          r.replacement === r.key ||
          n.path !== old.path ||
          n.bump !== old.bump ||
          n.schemaOk !== old.schemaOk ||
          n.content !== old.content
        )
          fail(
            p,
            'answeredNames',
            `the replacement of ${r.key} is not its write again`,
          );
      }
  }
  const j = w.client.journal;
  if (j && j.stoppedAt === null && w.client.phase === 'running') {
    const submitted =
      recsOf(batchesOf(w, w.boot)).filter((r) => r.k === 'answered').length +
      j.unlanded().filter((r) => r.k === 'answered').length;
    // a session ended outdated records nothing from its end on, answers included
    const end = outdatedAt(w, w.boot);
    const asked = w.asked.filter(
      (x) => x.boot === w.boot && x.step < end,
    ).length;
    if (submitted !== asked)
      fail(p, 'answersKept', `${asked} answers asked, ${submitted} recorded`);
  }
};

// every stored adoption repeats, field by field, the generation of the welcome that caused it
const adoptedMatches: Check = (p) => {
  const w = p.w;
  for (const st of w.journals())
    for (const b of st.history)
      for (const r of b.recs) {
        if (r.k !== 'adopted') continue;
        const wel = welcomeFor(w, b, r);
        if (!wel) {
          fail(
            p,
            'adoptedMatches',
            `an adoption of ${r.gen.inst} that no taken welcome announced`,
          );
          continue;
        }
        for (const f of ['lineage', 'inst', 'index', 'replayBase'] as const)
          if (r.gen[f] !== wel.gen[f])
            fail(
              p,
              'adoptedMatches',
              `the adoption of ${r.gen.inst} stores ${f} ${r.gen[f]}, its welcome said ${wel.gen[f]}`,
            );
      }
};

// every welcome's generation fields agree with the cuts the schedule made; `empty` agrees with the lineage: a room is
// empty while no envelope was admitted in its lineage (the relay's admitted versions when it made the welcome), and a
// lineage hydrated as not empty is never empty (the schedule says how each lineage started)
const welcomeTruth: Check = (p) => {
  const w = p.w;
  for (const { msg, evidence } of w.relay.welcomes) {
    const g = msg.gen;
    const want = evidence.ev.ranges
      .map(([o]): [string, number] => [
        o,
        Math.max(0, ...genVersions(evidence, o)),
      ])
      .filter(([, n]) => n > 0)
      .map(([o, n]) => `${o}=${n}`)
      .sort()
      .join();
    const got = msg.settled
      .map(([o, n]) => `${o}=${n}`)
      .sort()
      .join();
    if (got !== want)
      fail(
        p,
        'welcomeTruth',
        `a welcome of ${g.inst} says settled ${got}, the admitted versions say ${want}`,
      );
    const pol = policiesOf(w, g.lineage);
    let base = 0;
    for (let k = 1; k <= g.index; k++) if (pol[k - 1] === 'discard') base = k;
    if (!w.lineages.some((l) => l.name === g.lineage) || g.index > pol.length)
      fail(
        p,
        'welcomeTruth',
        `a welcome of ${g.lineage}#${g.index} no cut made`,
      );
    if (g.replayBase !== base)
      fail(
        p,
        'welcomeTruth',
        `a welcome of ${g.lineage}#${g.index} says replayBase ${g.replayBase}, the cuts say ${base}`,
      );
    const startedEmpty = w.lineages.find((l) => l.name === g.lineage)?.empty;
    const wantEmpty =
      !!startedEmpty && evidence.versions.every(([, vs]) => !vs.length);
    if (msg.empty !== wantEmpty)
      fail(
        p,
        'welcomeTruth',
        `a welcome of ${g.inst} says empty ${msg.empty}, its lineage says ${wantEmpty}`,
      );
    if (msg.empty) p.reached.add(`emptyWelcome:${msg.kind}`);
    if (msg.answers === null && msg.kind !== 'snapshot')
      fail(p, 'welcomeTruth', `an unprompted ${msg.kind} welcome of ${g.inst}`);
  }
  // an unprompted welcome brings an instance its connection has not had a welcome of
  const seenOn = new Map<number, Set<string>>();
  for (const { conn, msg } of w.relay.welcomes) {
    const seen = seenOn.get(conn) ?? new Set<string>();
    if (msg.answers === null && seen.has(msg.gen.inst))
      fail(
        p,
        'welcomeTruth',
        `an unprompted welcome of ${msg.gen.inst} on ${conn}, which already had one`,
      );
    seenOn.set(conn, seen.add(msg.gen.inst));
  }
  // a hello that names the current instance gets a delta or an up-to-date welcome, any other a snapshot; the answer
  // echoes the hello's id
  for (const { hello, answer } of w.relay.hellosTaken) {
    const named = hello.since?.inst === answer.gen.inst;
    if (answer.answers !== hello.id)
      fail(
        p,
        'welcomeTruth',
        `hello ${hello.id} answered as ${answer.answers}`,
      );
    if (named === (answer.kind === 'snapshot'))
      fail(
        p,
        'welcomeTruth',
        `hello ${hello.id} naming ${hello.since?.inst ?? 'nothing'} answered with a ${answer.kind} of ${answer.gen.inst}`,
      );
  }
};

// edits made before a boot was running are one group: the boot's first stored writes share one batch
const heldGroup: Check = (p) => {
  const w = p.w;
  for (let b = 1; b <= w.boot; b++) {
    const info = bootInfo(w, b);
    const mine = w
      .journals()
      .flatMap((st) => st.history.filter((x) => x.boot === b));
    const bornAt = mine.find((x) => x.recs.some((r) => r.k === 'born'));
    const running = bornAt
      ? info.steps.find((x) => x.a.t === 'release' && x.step > bornAt.step)
          ?.step
      : info.readStep;
    if (running === undefined || running === Infinity) continue;
    const held = info.steps.filter(
      (x) => x.a.t === 'write' && x.step < running,
    ).length;
    if (!held) continue;
    p.reached.add('heldEdits');
    const first = mine.find((x) => x.recs.some((r) => r.k === 'write'));
    if (first && first.recs.filter((r) => r.k === 'write').length < held)
      fail(
        p,
        'heldGroup',
        `boot ${b} stored ${held} held edits across batches`,
      );
  }
};

// a boot that found its journal unreadable leaves it untouched; after a clear the boot sends and lists nothing more
const leftAlone: Check = (p) => {
  const w = p.w;
  while (p.seen.recvSteps.length < w.relay.received.length)
    p.seen.recvSteps.push(w.step);
  for (let b = 1; b <= w.boot; b++) {
    const info = bootInfo(w, b);
    if (info.unreadable) {
      p.reached.add('unreadable');
      if (w.storage.history.some((x) => x.boot === b))
        fail(
          p,
          'unreadableUntouched',
          `boot ${b} wrote to a journal it could not read`,
        );
    }
    const clear = info.steps.find(
      (x) => x.a.t === 'clear' && x.step > info.readStep,
    );
    if (!clear) continue;
    // nothing handed over by the session from the call on: a frame handed before the call may still
    // reach the relay while the session is clearing; the connection's own life is the relay's until the wipe
    const late = w.relay.everConns
      .filter((c) => w.connBoot.get(c.id) === b)
      .flatMap((c) => c.log)
      .flatMap((x) => ('up' in x && x.step >= clear.step ? [x] : []));
    if (late.length)
      fail(
        p,
        'closedAfterClear',
        `boot ${b} handed a ${late[0].up.t} at step ${late[0].step} after its clear at ${clear.step}`,
      );
    // a clear discards owed reports with everything else: from the clear on the boot lists nothing (the list in
    // effect at the clear's step is its last sample at or before that step; a sample is taken only on a change)
    const mine = w.app.shown.filter((x) => x.boot === b);
    const before = [...mine].reverse().find((x) => x.step < clear.step);
    const atClear = [...mine].reverse().find((x) => x.step <= clear.step);
    if (before?.list.length) p.reached.add('unstored:cleared');
    const after = [
      ...(atClear ? [atClear] : []),
      ...mine.filter((x) => x.step > clear.step),
    ].find((x) => x.list.length);
    if (after)
      fail(
        p,
        'closedAfterClear',
        `boot ${b} lists ${after.list.map((e) => e.key).join()} after its clear`,
      );
  }
};

// a duplicate answer this boot took names a write the relay holds: once taken, that write is acknowledged (or
// already settled) in what this boot stored or submitted
const duplicateAcks: Check = (p) => {
  const w = p.w;
  const j = w.client.journal;
  if (!j || j.stoppedAt !== null || w.client.phase !== 'running') return;
  const recs = [...live(w), ...j.unlanded()];
  const settled = new Set(
    recs.flatMap((r) => (r.k === 'acked' || r.k === 'judged' ? [r.key] : [])),
  );
  const mine = new Set(
    recs.flatMap((r) => (r.k === 'write' ? [writeKey(r.w)] : [])),
  );
  for (const conn of w.relay.everConns.filter(
    (x) => w.connBoot.get(x.id) === w.boot,
  ))
    for (const d of conn.taken) {
      if (d.t !== 'refused' || d.reason !== 'duplicate' || !mine.has(d.key))
        continue;
      p.reached.add('duplicateTaken');
      if (!settled.has(d.key))
        fail(
          p,
          'duplicateAcks',
          `${d.key} answered duplicate but neither acknowledged nor settled`,
        );
    }
};

// what the generator reached, read off delivered and stored facts and the schedule
const shapes: Check = (p) => {
  const w = p.w;
  for (const r of ownReceived(w)) {
    p.reached.add(`out:${r.out}`);
    if (w.connBoot.get(r.conn) !== 1 && r.out === 'admitted')
      p.reached.add('admittedAfterReboot');
    if (r.lost) p.reached.add('admissionLost');
  }
  for (const d of w.app.listed) {
    p.reached.add(`listed:${d.verdict}`);
    if (w.app.listed.some((x) => x.boot < d.boot && x.key === d.key))
      p.reached.add('unstored:acrossReboot');
  }
  for (const d of w.app.dismissals) {
    if (!d.submitted) continue;
    p.reached.add('unstored:dismissed');
    if (w.app.listed.some((x) => x.boot > d.boot && x.key === d.key))
      p.reached.add('unstored:dismissLost');
  }
  if (w.app.hookWrites.length) p.reached.add('hookWrote');
  const j = w.client.journal;
  if (
    w.acts[w.acts.length - 1].t === 'wait' &&
    j?.unlanded().some((r) => r.k === 'answered') &&
    !j.unlanded().some((r) => r.k === 'write') &&
    !oracle(live(w)).pending.length
  )
    p.reached.add('waitBeforeAnswerLands');
  if (w.acts[w.acts.length - 1].t === 'release' && j && !j.failed && !j.closed)
    for (const r of j.unstored())
      if (r.k === 'judged') p.reached.add(`releaseBeforeRecord:${r.verdict}`);
  const origins = new Map<string, number>();
  for (const st of w.journals())
    for (const b of st.history)
      for (const r of b.recs) {
        if (r.k === 'answered') p.reached.add(`answered:${r.how}`);
        if (r.k === 'judged') p.reached.add(`judged:${r.verdict}`);
        if (r.k === 'born') origins.set(r.origin, b.boot);
        if (r.k === 'write' && r.w.inst === '') p.reached.add('unboundWrite');
        if (r.k === 'write' && b.boot > (origins.get(r.w.o) ?? b.boot))
          p.reached.add('originContinued');
      }
  if (w.relay.conns.length > 1) p.reached.add('twoConnections');
  // a welcome taken on a connection that carries an unanswered handoff of a write into the instance it installs
  for (const conn of w.relay.everConns) {
    const open = new Map<string, string>();
    for (const x of conn.log) {
      if ('up' in x) {
        if (x.up.t === 'env') open.set(writeKey(x.up.w), x.up.inst);
        continue;
      }
      const d = x.down;
      if ('key' in d) open.delete(d.key);
      if (d.t === 'welcome' && [...open.values()].includes(d.gen.inst))
        p.reached.add('installOverUnanswered');
    }
  }
  for (let b = 1; b <= w.boot; b++) {
    let owedBefore = false;
    for (const e of debtTrace(w, b)) {
      if (e.raised && owedBefore) p.reached.add('debtRaisedWhileOwed');
      owedBefore = e.owed;
      if ('up' in e.x && e.x.up.t === 'env' && e.owed)
        p.reached.add('sentWhileOwed');
      if ('down' in e.x && e.x.down.t === 'welcome') {
        p.reached.add(`welcome:${e.x.down.kind}`);
        if (e.owed && e.x.down.kind === 'snapshot')
          p.reached.add('snapshotLeftDebt');
        if (e.owed && e.x.down.kind !== 'snapshot')
          p.reached.add('welcomeWhileOwed');
      }
    }
  }
  for (const x of w.waiters) p.reached.add(`waiter:${settledText(x)}`);
  if (w.lineages.length > 1) p.reached.add('newLineage');
  for (const seg of allSegs(w)) {
    const recs = recsOf(seg);
    recs.forEach((r, i) => {
      if (r.k === 'judged' && recs.slice(i + 1).some((x) => x.k === 'adopted'))
        p.reached.add(`judgedBeforeInstall:${r.verdict}`);
    });
    const cites = new Map<string, readonly string[]>();
    const pathOf = new Map<string, Path>();
    for (const r of recs)
      if (r.k === 'write') {
        cites.set(writeKey(r.w), r.w.cites);
        pathOf.set(writeKey(r.w), r.w.path);
      }
    for (const v of installs(w, seg))
      if (
        v.pending.some((k) =>
          (cites.get(k) ?? []).some((c) => v.judgedHere.has(c)),
        )
      )
        p.reached.add('citesJudgedAtInstall');
    // a pending write pre-checked at an install: what its cites needed of the welcome's evidence
    for (const v of installs(w, seg)) {
      const e = v.welcome && evidenceOf(w, v.welcome);
      if (!v.welcome || !e) continue;
      const before = welcomesTaken(w, v.batch.boot);
      const earlier = before.slice(0, before.indexOf(v.welcome));
      for (const k of v.pending) {
        if (v.ackedHere.has(k) || v.place.get(k)?.inst === v.gen.inst) continue;
        for (const c of cites.get(k) ?? []) {
          const [o, n] = dotOf(c);
          const at = (cites.get(k) && pathOf.get(k)) as Path;
          if (v.welcome.kind === 'delta' && v.welcome.known.includes(c))
            p.reached.add('precheckReadsDelta');
          if (
            n > preIn(e, o) &&
            !genVersions(e, o).includes(n) &&
            coveredBy(e, at, c)
          )
            p.reached.add('coveredInHole');
          if (
            !coveredBy(e, at, c) &&
            earlier.some(
              (x) =>
                x.gen.lineage !== v.gen.lineage &&
                x.settled.some(([so, sn]) => so === o && sn >= n),
            )
          )
            p.reached.add('oldLineageSettledIgnored');
        }
      }
    }
  }
  {
    let adopted: Gen | null = null;
    const since: Write[] = [];
    const judged = new Set<string>();
    for (const r of live(w)) {
      if (r.k === 'write') since.push(r.w);
      if (r.k === 'judged') judged.add(r.key);
      if (r.k !== 'adopted') continue;
      const floors = since.some((x) => x.bump && !judged.has(writeKey(x)));
      if (
        adopted &&
        floors &&
        adopted.index === 0 &&
        r.gen.index === 0 &&
        r.gen.lineage !== adopted.lineage
      )
        p.reached.add('newLineageAfterBump');
      if (adopted?.inst !== r.gen.inst) since.length = 0;
      adopted = r.gen;
    }
  }
  const st = w.storage;
  if (
    w.acts[w.acts.length - 1].t === 'compact' &&
    st.snap &&
    st.history.length &&
    st.snap.upTo === Math.max(...st.history.map((b) => b.seq))
  ) {
    const recs = live(w);
    const acked = new Set(
      recs.flatMap((r) => (r.k === 'acked' ? [r.key] : [])),
    );
    const judgedK = new Set(
      recs.flatMap((r) => (r.k === 'judged' ? [r.key] : [])),
    );
    let since: Write[] = [];
    let inst: string | null = null;
    for (const r of recs) {
      if (r.k === 'adopted') {
        if (r.gen.inst !== inst) since = [];
        inst = r.gen.inst;
      }
      if (r.k === 'write') since.push(r.w);
    }
    if (
      since.some(
        (x) =>
          x.epoch > 0 && acked.has(writeKey(x)) && !judgedK.has(writeKey(x)),
      )
    )
      p.reached.add('compactedAckedFloor');
  }
  if (st.snap && !st.clears.includes(st.snap.upTo)) {
    p.reached.add('compacted');
    if (summaryOf(st.snap.state, w.cfg).obligations.length)
      p.reached.add('obligationCompacted');
  }
  if (st.clears.length) p.reached.add('cleared');
  const last = w.acts[w.acts.length - 1];
  if (last.t === 'read' && w.client.phase === 'running' && st.snap) {
    const tail = st.batches.some((b) => b.recs.some((r) => r.k === 'write'));
    if (!tail && summaryOf(st.snap.state, w.cfg).high > 0)
      p.reached.add('highWaterFromSnapshot');
  }
  if (last.t === 'crash') {
    const info = bootInfo(w, w.boot - 1);
    if (info.steps.some((x) => x.a.t === 'load') && info.readStep === Infinity)
      p.reached.add('crashWhileReading');
  }
};

// room creation, read from the stored records, the connection traces, the relay's log and the
// client's API; the oracle states each rule itself and reads no mark of the model:
//  - seedRelay: the relay admits a marked seed only into an empty room and answers `'seeded'` only in one that is
//    not; a `'seeded'` arrives only once its own refusal row and every row ahead of it are durable; every welcome
//    says `empty` exactly when its room was empty when it was made. Emptiness and durability come from the oracle's
//    own replay of the relay's rows, never from the stub's marks;
//  - seedWhenEmpty: an install of an empty welcome records a seed exactly when no seed of that instance is pending
//    (a seed of another instance is superseded in that group); a welcome that is not empty records none; a seed is
//    one root set citing nothing at epoch 0, stamped with the generation it is adopted with;
//  - seedAtEmptyAdoption: every stored `seed` record sits in the group of an adoption whose welcome said empty;
//  - seedCarries: a seed carries every write pending just before its group (an older seed and what that group's
//    receipts acknowledge excepted) and, as its conflicts, the refused writes whose effect this boot's wire says is
//    still in the store, plus those of a seed this boot minted that it supersedes;
//  - seedAtInstall: at an install of a welcome that is not empty, a pending seed its receipts name is acked with
//    every tail entry it carries and each conflict it carries is subsumed; one of the same instance is left pending
//    with all it parks except what the receipts name (acked first); one of another instance is fenced and all it
//    parks is discarded, again except what the receipts name;
//  - seedGroup: wherever a seed is acked or lost, the same group settles what it carries and parks;
//  - seedParks: a carried entry is never handed over once its seed landed; a dependent only once its seed's acked
//    landed (both in the journal of the boot that hands it over);
//  - seedOnlyIntoEmpty: no unmarked own envelope is handed over between an installed welcome that said empty and the
//    next installed welcome of that boot, unless an own seed's admission was taken in between;
//  - seedOffered: at every step, a conflict carried by the seed pending in what was submitted (landed or not) is not
//    offered, no answer to it is recorded, and no waiter is rejected for it;
//  - seedReports: a seed's own outcome is never reported (OPEN: stated only of `superseded`).
// the relay's rows replayed by the oracle from what the relay received and decided, the schedule's peer writes, cuts,
// persists, crashes and new lineages: for each received envelope whether its room was empty when it was decided and
// how many rows stood once it was; after each step how many rows were durable and whether the room was empty
type RelayReplay = {
  emptyAt: Map<Received, boolean>;
  rowsAt: Map<Received, number>;
  durableAfter: number[];
  emptyAfter: boolean[];
  lineageAfter: string[];
  // whether the lineage had admitted the decision's version before it (its receipts or this generation's ranges)
  admittedBefore: Map<Received, boolean>;
  // each eviction the schedule made happen, with whether the replayed room was empty and had no open connection
  evictions: {
    step: number;
    empty: boolean;
    members: number;
    schema: number;
  }[];
  // the room's schema version when each envelope was decided (migration cuts and seeds above the room's version in the
  // rows, kept across a rehydration)
  schemaAt: Map<Received, number>;
  // set when the replay disagrees with the relay's log about the lineage a decision was made in
  bad?: string;
};
type Received = World['relay']['received'][number];
function relayReplay(w: World): RelayReplay {
  type R0 =
    | { k: 'base' }
    | { k: 'admit'; key?: string; schema?: number }
    | { k: 'cut'; migrate?: boolean; restore?: boolean }
    | { k: 'refuse'; key: string };
  const out: RelayReplay = {
    emptyAt: new Map(),
    rowsAt: new Map(),
    durableAfter: [2],
    emptyAfter: [false],
    lineageAfter: ['L1'],
    admittedBefore: new Map(),
    evictions: [],
    schemaAt: new Map(),
  };
  let rows: R0[] = [{ k: 'base' }, { k: 'admit' }];
  let durable = 2;
  let lineage = w.lineages[0].name;
  let startedEmpty = w.lineages[0].empty;
  const empty = () => startedEmpty && !rows.some((r) => r.k === 'admit');
  let baseSchema = 0;
  // a migration cut raises the version by one; a seed admitted above it raises it to its own
  const schemaOf = (rs: R0[]) =>
    rs.reduce(
      (v, r) =>
        r.k === 'cut' && r.migrate
          ? v + 1
          : r.k === 'admit' && r.schema !== undefined
            ? Math.max(v, r.schema)
            : v,
      baseSchema,
    );
  // whether the room's storage is a checkpoint without generation fields, whose restore row names its lineage
  let legacy = false;
  const byStep = new Map<number, Received[]>();
  for (const r of w.relay.received)
    byStep.set(r.step, [...(byStep.get(r.step) ?? []), r]);
  for (let s = 1; s <= w.acts.length; s++) {
    const a = w.acts[s - 1];
    const fresh = w.lineages.find((l) => l.step === s);
    if (a.t === 'peer') rows.push({ k: 'admit' });
    else if (a.t === 'cut') rows.push({ k: 'cut', migrate: !!a.migrate });
    else if (a.t === 'persist') durable = Math.min(rows.length, durable + a.n);
    else if (a.t === 'relayCrash') {
      rows = rows.slice(0, durable);
      // the restore row lost: the boot writes another, naming another lineage
      if (legacy && !rows.some((r) => r.k === 'cut' && r.restore)) {
        rows.push({ k: 'cut', restore: true });
        if (fresh) lineage = fresh.name;
        else out.bad ??= `a restore row lost at step ${s} named no new lineage`;
      }
    } else if (fresh && (a.t === 'lineage' || a.t === 'evict')) {
      if (a.t === 'evict')
        out.evictions.push({
          step: s,
          empty: empty(),
          // counted before the eviction closes anything: a connection open when the step began is a member, so one the
          // eviction itself closed (closed at this very step) counts
          members: w.relay.everConns.filter(
            (c) =>
              (c.log[0]?.step ?? Infinity) < s &&
              (c.closedAt === undefined || c.closedAt >= s),
          ).length,
          schema: schemaOf(rows.slice(0, durable)),
        });
      baseSchema = schemaOf(rows.slice(0, durable));
      // an eviction deletes the room and the next join creates one; a restore without fields writes a restore row
      legacy = a.t === 'lineage';
      rows = legacy
        ? [{ k: 'base' }, { k: 'cut', restore: true }]
        : [{ k: 'base' }];
      durable = 1;
      lineage = fresh.name;
      startedEmpty = fresh.empty;
    }
    for (const r of byStep.get(s) ?? []) {
      out.emptyAt.set(r, empty());
      out.schemaAt.set(r, schemaOf(rows));
      if (r.gen.lineage !== lineage)
        out.bad ??= `${writeKey(r.env)} decided in ${r.gen.lineage} at step ${s}, the replay is in ${lineage}`;
      const lastCut = rows.map((x) => x.k).lastIndexOf('cut');
      // nothing before a restore row is evidence in its lineage
      const restoredAt = rows.findIndex((x) => x.k === 'cut' && x.restore);
      const remembered = rows
        .slice(lastCut + 1)
        .some((x) => x.k === 'refuse' && x.key === writeKey(r.env));
      out.admittedBefore.set(
        r,
        rows
          .slice(restoredAt + 1)
          .some((x) => x.k === 'admit' && x.key === writeKey(r.env)),
      );
      if (r.out === 'admitted')
        rows.push({
          k: 'admit',
          key: writeKey(r.env),
          ...(r.env.seed ? { schema: r.schema } : {}),
        });
      else if (
        (r.out === 'citation' ||
          r.out === 'epoch-bump' ||
          r.out === 'seeded') &&
        !remembered
      )
        rows.push({ k: 'refuse', key: writeKey(r.env) });
      out.rowsAt.set(r, rows.length);
    }
    out.durableAfter[s] = durable;
    out.emptyAfter[s] = empty();
    out.lineageAfter[s] = lineage;
  }
  return out;
}

// laws E1 and E7 read at the relay. The witness is this check's own replay of the room, from the
// schedule (peer writes, cuts, durability, relay crashes, new lineages, evictions) and from what the relay received
// and decided: per path the baseline (the highest epoch admitted there in the room's content) and one sibling per
// origin with its epoch. An admitted write replaces its origin's sibling and the siblings it cites; a seed is every
// path's register alone; a peer write cites every sibling at its path; a cut keeps every register (the stub has no
// tombstones, and its discard cut keeps the document); a relay crash keeps the durable rows; a lineage stored as empty
// and an eviction start with no register, any other new lineage with the durable ones. It shares nothing with the
// stub's register update
type WitnessReg = {
  readonly epoch: number;
  readonly sibs: ReadonlyMap<string, readonly [string, number]>;
  // a peer bump raised the baseline here
  readonly raised: boolean;
};
type WitnessRow =
  | { readonly k: 'base'; readonly regs: ReadonlyMap<Path, WitnessReg> }
  | {
      readonly k: 'admit';
      readonly o: string;
      readonly key: string;
      readonly path: Path;
      readonly epoch: number;
      readonly cites: readonly string[];
      readonly seed: boolean;
      readonly bump: boolean;
    }
  | { readonly k: 'cut'; readonly restore?: boolean }
  | { readonly k: 'refuse'; readonly key: string };
function witnessAdmit(
  regs: Map<Path, WitnessReg>,
  r: WitnessRow & { k: 'admit' },
): void {
  for (const p of r.seed ? PATHS : [r.path]) {
    const was = regs.get(p);
    const sibs = new Map(
      r.seed
        ? []
        : [...(was?.sibs ?? [])].filter(
            ([o, [k]]) => o !== r.o && !r.cites.includes(k),
          ),
    );
    sibs.set(r.o, [r.key, r.epoch]);
    regs.set(p, {
      epoch: Math.max(was?.epoch ?? 0, r.epoch),
      sibs,
      raised:
        (was?.raised ?? false) ||
        (!own(r.o) && r.bump && r.epoch > (was?.epoch ?? 0)),
    });
  }
}
function witnessRegs(rows: readonly WitnessRow[]): Map<Path, WitnessReg> {
  let regs = new Map<Path, WitnessReg>();
  for (const r of rows)
    if (r.k === 'base') regs = new Map(r.regs);
    else if (r.k === 'admit') witnessAdmit(regs, r);
  return regs;
}
type EpochWitness = {
  // per own admission, each sibling of its origin it replaced: the path, the dot and its epoch
  replaced: Map<Received, { path: Path; key: string; epoch: number }[]>;
  // the register at the decision's path when it was decided
  regAt: Map<Received, WitnessReg | undefined>;
  // the baseline at each path at the end of each step
  baseAfter: Map<Path, number>[];
};
function epochWitness(w: World): EpochWitness {
  const out: EpochWitness = {
    replaced: new Map(),
    regAt: new Map(),
    baseAfter: [new Map([['p', 0]])],
  };
  const first: WitnessRow = {
    k: 'admit',
    o: 'z',
    key: 'z@1',
    path: 'p',
    epoch: 0,
    cites: [],
    seed: false,
    bump: false,
  };
  let rows: WitnessRow[] = [{ k: 'base', regs: new Map() }, first];
  let regs = witnessRegs(rows);
  let durable = 2;
  let peers = 1;
  let legacy = false;
  const byStep = new Map<number, Received[]>();
  for (const r of w.relay.received)
    byStep.set(r.step, [...(byStep.get(r.step) ?? []), r]);
  const admit = (r: WitnessRow & { k: 'admit' }) => {
    rows.push(r);
    witnessAdmit(regs, r);
  };
  for (let s = 1; s <= w.acts.length; s++) {
    const a = w.acts[s - 1];
    const fresh = w.lineages.find((l) => l.step === s);
    if (a.t === 'peer') {
      const r = regs.get(a.path);
      admit({
        k: 'admit',
        o: 'z',
        key: `z@${++peers}`,
        path: a.path,
        epoch: (r?.epoch ?? 0) + (a.bump ? 1 : 0),
        cites: [...(r?.sibs.values() ?? [])].map(([k]) => k),
        seed: false,
        bump: a.bump,
      });
    } else if (a.t === 'cut') rows.push({ k: 'cut' });
    else if (a.t === 'persist') durable = Math.min(rows.length, durable + a.n);
    else if (a.t === 'relayCrash') {
      rows = rows.slice(0, durable);
      if (legacy && !rows.some((r) => r.k === 'cut' && r.restore))
        rows.push({ k: 'cut', restore: true });
      regs = witnessRegs(rows);
    } else if (fresh && (a.t === 'lineage' || a.t === 'evict')) {
      const kept =
        a.t === 'lineage' && !a.empty
          ? witnessRegs(rows.slice(0, durable))
          : new Map<Path, WitnessReg>();
      legacy = a.t === 'lineage';
      rows = legacy
        ? [
            { k: 'base', regs: kept },
            { k: 'cut', restore: true },
          ]
        : [{ k: 'base', regs: kept }];
      regs = witnessRegs(rows);
      durable = 1;
    }
    for (const r of byStep.get(s) ?? []) {
      out.regAt.set(r, regs.get(r.env.path));
      const key = writeKey(r.env);
      if (r.out === 'admitted') {
        if (own(r.env.o))
          out.replaced.set(
            r,
            (r.env.seed ? PATHS : [r.env.path]).flatMap((path) => {
              const sib = regs.get(path)?.sibs.get(r.env.o);
              return sib ? [{ path, key: sib[0], epoch: sib[1] }] : [];
            }),
          );
        admit({
          k: 'admit',
          o: r.env.o,
          key,
          path: r.env.path,
          epoch: r.env.epoch,
          cites: r.env.cites,
          seed: !!r.env.seed,
          bump: r.env.bump,
        });
      } else if (
        r.out === 'citation' ||
        r.out === 'epoch-bump' ||
        r.out === 'seeded'
      ) {
        const lastCut = rows.map((x) => x.k).lastIndexOf('cut');
        if (
          !rows
            .slice(lastCut + 1)
            .some((x) => x.k === 'refuse' && x.key === key)
        )
          rows.push({ k: 'refuse', key });
      }
    }
    out.baseAfter[s] = new Map(PATHS.map((x) => [x, regs.get(x)?.epoch ?? 0]));
  }
  return out;
}

// an own envelope's `write` record: its segment's records, its place there, the step and boot that stored it, and
// whether that boot had stored an `adopted` before it (a write before it is a held edit)
type Mint = {
  readonly seg: readonly Landed<Rec>[];
  readonly recs: Rec[];
  readonly i: number;
  readonly step: number;
  readonly boot: number;
  readonly held: boolean;
};
function mintOf(w: World, env: Write): Mint | null {
  for (const seg of allSegs(w)) {
    let i = 0;
    const adoptedBy = new Set<number>();
    for (const b of seg)
      for (let j = 0; j < b.recs.length; j++, i++) {
        const r = b.recs[j];
        if (r.k === 'adopted') adoptedBy.add(b.boot);
        if (r.k === 'write' && sameWrite(r.w, env))
          return {
            seg,
            recs: recsOf(seg),
            i,
            step: b.stamps?.[j]?.step ?? b.step,
            boot: b.boot,
            held: !adoptedBy.has(b.boot),
          };
      }
  }
  return null;
}
const RELAY_REFUSALS = [
  'citation',
  'epoch-bump',
  'seeded',
  'compacting',
  'order',
  'schema',
];
// the relay refused this write and never admitted it
const refusedByRelay = (w: World, x: Write): boolean => {
  const got = w.relay.received.filter((r) => sameWrite(r.env, x));
  return (
    got.some((r) => RELAY_REFUSALS.includes(r.out)) &&
    !got.some((r) => r.out === 'admitted' || r.out === 'duplicate')
  );
};
// what the client keeps in its view after a verdict: a write the relay refused stays in
// the store, and a seed lost to `'seeded'` or `order` keeps its root set there, until the boot that judged it takes a
// snapshot welcome of a room that is not empty (at or before the mint's step: an install's status hook mints after
// it); a reboot restores neither. A seed is out of the store already when such a snapshot came while it was pending.
// Read off the stored records and the welcomes each connection carried
const KEPT_REFUSED: readonly string[] = [
  'citation',
  'epoch-bump',
  'schema',
  'order',
  'compacting',
];
type Fate = { verdict: Verdict; step: number; boot: number; wrote: number };
function storeReplacedAt(w: World, b: number): number[] {
  const out: number[] = [];
  for (const c of w.relay.everConns) {
    if (w.connBoot.get(c.id) !== b) continue;
    for (const x of c.log)
      if (
        !('up' in x) &&
        x.down.t === 'welcome' &&
        x.down.kind === 'snapshot' &&
        !x.down.empty
      )
        out.push(x.step);
  }
  return out;
}
function keptAfterVerdict(
  w: World,
  x: Write,
  f: Fate | null | undefined,
  boot: number,
  step: number,
): boolean {
  if (!f || f.boot !== boot) return false;
  const kept = x.seed
    ? f.verdict === 'seeded' || f.verdict === 'order'
    : KEPT_REFUSED.includes(f.verdict);
  if (!kept) return false;
  const from = x.seed ? f.wrote : f.step;
  return !storeReplacedAt(w, boot).some((s) => s > from && s <= step);
}
// the fates of the writes stored before a record of a segment: `null` for acked, the verdict with its step and boot
function fatesBefore(seg: readonly Landed<Rec>[], upTo: number) {
  const fate = new Map<string, Fate | null>();
  const wrote = new Map<string, number>();
  const before: Write[] = [];
  let i = 0;
  for (const b of seg)
    for (let j = 0; j < b.recs.length; j++, i++) {
      if (i >= upTo) return { fate, before };
      const r = b.recs[j];
      const step = b.stamps?.[j]?.step ?? b.step;
      if (r.k === 'write') {
        before.push(r.w);
        wrote.set(writeKey(r.w), step);
      } else if (r.k === 'acked' && !fate.has(r.key)) fate.set(r.key, null);
      else if (r.k === 'judged' && !fate.has(r.key))
        fate.set(r.key, {
          verdict: r.verdict,
          step,
          boot: b.boot,
          wrote: wrote.get(r.key) ?? -1,
        });
    }
  return { fate, before };
}
// E7's first exception: the client's own live sibling at the path when the write was minted, read off
// the stored records before the mint: the newest own write there (or a seed, which sets every path) with no `acked` or
// `judged` before the mint, or the newest own write there when the client still keeps it after its verdict (above)
function liveSiblingAt(w: World, m: Mint, path: Path): Write | null {
  const { fate, before } = fatesBefore(m.seg, m.i);
  let newest = true;
  for (let k = before.length - 1; k >= 0; k--) {
    const x = before[k];
    if (!x.seed && x.path !== path) continue;
    const key = writeKey(x);
    if (!fate.has(key)) return x;
    if (newest && keptAfterVerdict(w, x, fate.get(key), m.boot, m.step))
      return x;
    newest = false;
  }
  return null;
}
// whether the host's policy let the clients bump at a path when the step began (by default they may)
function mayBumpAt(w: World, path: Path, step: number): boolean {
  let may = true;
  for (const a of w.acts.slice(0, step - 1))
    if (a.t === 'policy' && a.path === path) may = a.bump;
  return may;
}
// the steps at which a seed was pending (its `write` stored, no `acked` or `judged` yet) or lost (judged a seed loss)
function seedTimes(w: World) {
  const out: { from: number; to: number; lostAt: number }[] = [];
  for (const seg of allSegs(w)) {
    const at = new Map<string, number>();
    const end = new Map<string, [number, Verdict | null]>();
    for (const b of seg)
      b.recs.forEach((r, j) => {
        const step = b.stamps?.[j]?.step ?? b.step;
        if (r.k === 'write' && r.w.seed) at.set(writeKey(r.w), step);
        if ((r.k === 'acked' || r.k === 'judged') && !end.has(r.key))
          end.set(r.key, [step, r.k === 'judged' ? r.verdict : null]);
      });
    for (const [k, from] of at) {
      const [to, verdict] = end.get(k) ?? [Infinity, null];
      out.push({
        from,
        to,
        lostAt:
          verdict && (isSeedLoss(verdict) || verdict === 'order')
            ? to
            : Infinity,
      });
    }
  }
  return out;
}
// the steps the journal's snapshot covered each sequence number at, sampled by the check at every step
const SNAPS = new WeakMap<World, [number, number][]>();
const JUDGED_UP_TO = new WeakMap<Probe, number>();

const relayEpochLaws: Check = (p) => {
  const w = p.w;
  const snaps = SNAPS.get(w) ?? [];
  SNAPS.set(w, snaps);
  if (w.storage.snap) snaps.push([w.step, w.storage.snap.upTo]);
  const n = w.relay.received.length;
  if ((JUDGED_UP_TO.get(p) ?? -1) === n) return;
  JUDGED_UP_TO.set(p, n);
  const ex = epochWitness(w);
  const admittedAt = (key: string) =>
    w.relay.received.find(
      (r) => r.out === 'admitted' && writeKey(r.env) === key,
    )?.step ?? -1;
  for (const r of w.relay.received) {
    if (!own(r.env.o)) continue;
    const key = writeKey(r.env);
    for (const x of ex.replaced.get(r) ?? []) {
      if (r.env.epoch < x.epoch) {
        fail(
          p,
          'E1',
          `${key} admitted at epoch ${r.env.epoch} at ${x.path} replaced its own ${x.key} at epoch ${x.epoch}`,
        );
        continue;
      }
      if (x.epoch === 0 || r.env.seed) continue;
      p.reached.add('E1:replacedAbove0');
      const m = mintOf(w, r.env);
      if (!m?.held || m.boot < 2) continue;
      const since = admittedAt(x.key);
      if (
        r.env.inst === r.gen.inst &&
        w.acts.slice(since, m.step - 1).some((a) => a.t === 'cut')
      ) {
        p.reached.add('E1:heldAfterCut');
        const ackSeq = w.storage.history.find((b) =>
          b.recs.some((q) => q.k === 'acked' && q.key === x.key),
        )?.seq;
        if (
          ackSeq !== undefined &&
          snaps.some(([s, upTo]) => s < m.step && upTo >= ackSeq)
        )
          p.reached.add('E1:heldAfterCutCompacted');
      }
    }
    if (!r.env.bump && !r.env.seed) {
      const reg = ex.regAt.get(r);
      if (!mayBumpAt(w, r.env.path, r.step) && reg?.raised)
        p.reached.add('E7:plainNoBumpPeerRaised');
    }
    if (r.out !== 'epoch-bump' || r.env.bump || r.env.seed) continue;
    const m = mintOf(w, r.env);
    if (!m) {
      fail(p, 'E7', `${key} refused epoch-bump with no stored write record`);
      continue;
    }
    const sib = liveSiblingAt(w, m, r.env.path);
    if (sib && refusedByRelay(w, sib)) {
      // the refused sibling explains the epoch only up to its own
      if (r.env.epoch > sib.epoch)
        fail(
          p,
          'E7',
          `plain ${key} at epoch ${r.env.epoch} refused epoch-bump at ${r.env.path}, excused by its refused live sibling ${writeKey(sib)} of the lower epoch ${sib.epoch}`,
        );
      else p.reached.add('E7.excuse:ownRefused');
      continue;
    }
    const g = bindings(m.recs).get(key);
    if (
      g &&
      g.inst !== r.gen.inst &&
      g.lineage === r.gen.lineage &&
      g.index >= r.gen.replayBase
    ) {
      p.reached.add('E7.excuse:olderGeneration');
      // what dropped the baseline the write was stamped against: in this stub a cut keeps every register, so only a
      // relay crash that lost rows can (a new lineage fails the eligibility test above)
      const base = (s: number) => ex.baseAfter[s]?.get(r.env.path) ?? 0;
      let fell = false;
      for (let s = m.step + 1; s <= r.step; s++)
        if (base(s) < base(s - 1)) fell = true;
      if (!fell)
        fail(
          p,
          'E7.cause',
          `plain ${key} at epoch ${r.env.epoch} refused epoch-bump at ${r.env.path} as a write of an older generation, but no baseline there fell between its mint and its refusal`,
        );
      continue;
    }
    fail(
      p,
      'E7',
      `plain ${key} at epoch ${r.env.epoch} refused epoch-bump at ${r.env.path} (baseline ${ex.regAt.get(r)?.epoch ?? 0}), live sibling ${sib ? writeKey(sib) : 'none'}`,
    );
  }
  // a cut or an eviction while a seed is pending, and after a seed was lost, followed by a write E1 or E7 judges: one
  // admitted that replaces an own sibling at the relay (E1), or a plain one refused epoch-bump (E7)
  const seeds = seedTimes(w);
  const judgedAfter = (s: number) =>
    w.relay.received.some((r) => {
      if (!own(r.env.o) || r.env.seed) return false;
      const e1 = (ex.replaced.get(r) ?? []).length > 0;
      const e7 = r.out === 'epoch-bump' && !r.env.bump;
      if (!e1 && !e7) return false;
      const m = mintOf(w, r.env);
      return !!m && m.step > s;
    });
  w.acts.forEach((a, i) => {
    const s = i + 1;
    const what =
      a.t === 'cut'
        ? 'cut'
        : a.t === 'evict' && w.lineages.some((l) => l.step === s)
          ? 'evict'
          : null;
    if (!what) return;
    const pending = seeds.some((x) => x.from <= s && s < x.to);
    const lost = seeds.some((x) => x.lostAt <= s);
    if (!pending && !lost) return;
    if (!judgedAfter(s)) return;
    if (pending) p.reached.add(`E:${what}SeedPending`);
    if (lost) p.reached.add(`E:${what}SeedLost`);
  });
};

// what a lost seed carried, decided, read by the oracle off stored records and the welcomes its boots took, walking a segment in order: a
// snapshot welcome that is not empty, installed while a seed is pending, replaces the store for that seed in that boot
// and removes the writes it parks then; a `judged seeded` leaves the seed lost with the writes it parked then (its
// carried entries and the writes recorded after it) and its carried conflicts, until an `adopted` or a new `seed` is
// stored. A boot starts with nothing replaced: it rebuilds its store from its first welcome and the pending tail.
type LostView = {
  readonly key: string;
  readonly parked: readonly string[];
  readonly conflicts: readonly string[];
  readonly mintBoot: number;
  readonly lossBoot: number;
};
type LossState = {
  readonly boot: number;
  readonly lost: LostView | null;
  // per boot: the seeds a non-empty snapshot replaced the store for, the writes it removed, and the lost seeds whose
  // conflicts were offered at the loss (it had replaced the store before)
  readonly replaced: ReadonlySet<string>;
  readonly removed: ReadonlySet<string>;
  readonly offered: ReadonlySet<string>;
  readonly pending: (k: string) => boolean;
};
function lossWalk(
  w: World,
  seg: readonly Landed<Rec>[],
): { before: Map<Rec, LossState>; end: LossState } {
  const before = new Map<Rec, LossState>();
  const order: string[] = [];
  const seeds = new Map<string, Rec & { k: 'seed' }>();
  const mintBoot = new Map<string, number>();
  const settled = new Set<string>();
  const pending = (k: string) => !settled.has(k);
  let boot = -1;
  let lost: LostView | null = null;
  let replaced = new Set<string>();
  let removed = new Set<string>();
  let offered = new Set<string>();
  // the rest of an install group of a non-empty snapshot: the replacement is read when the group is whole, so a seed
  // its receipts acknowledge (its dependents then go on as ordinary writes, replayed) is not counted
  let replacing: Set<Rec> | null = null;
  const mates = groupMates(seg);
  const state = (): LossState => ({
    boot,
    lost: lost && { ...lost, parked: lost.parked.filter(pending) },
    replaced: new Set(replaced),
    removed: new Set(removed),
    offered: new Set(offered),
    pending: (k) => !settled.has(k),
  });
  for (const b of seg) {
    if (b.boot !== boot) {
      boot = b.boot;
      replaced = new Set();
      removed = new Set();
      offered = new Set();
    }
    for (const r of b.recs) {
      before.set(r, state());
      if (r.k === 'write') order.push(writeKey(r.w));
      // a write recorded while a seed is lost and undecided is parked with it
      const held = lost as LostView | null;
      if (r.k === 'write' && held)
        lost = { ...held, parked: [...held.parked, writeKey(r.w)] };
      if (r.k === 'seed') {
        seeds.set(r.key, r);
        mintBoot.set(r.key, b.boot);
        lost = null;
      }
      if (r.k === 'adopted') {
        const msg = b.stamps ? welcomeFor(w, b, r) : undefined;
        if (msg?.kind === 'snapshot' && !msg.empty)
          replacing = new Set(mates.get(r) ?? [r]);
        lost = null;
      }
      if (
        r.k === 'judged' &&
        (r.verdict === 'seeded' || r.verdict === 'order') &&
        seeds.has(r.key)
      ) {
        const sd = seeds.get(r.key) as Rec & { k: 'seed' };
        lost = {
          key: r.key,
          parked: seedParks(
            order,
            new Map([[r.key, sd]]),
            (k) => k === r.key || pending(k),
          ).parked,
          conflicts: [...sd.conflicts],
          mintBoot: mintBoot.get(r.key) ?? b.boot,
          lossBoot: b.boot,
        };
        if (replaced.has(r.key)) offered.add(r.key);
      }
      if (r.k === 'acked' || r.k === 'judged') settled.add(r.key);
      if (replacing?.delete(r) && !replacing.size) {
        replacing = null;
        const ps = seedParks(order, seeds, pending);
        if (ps.seed) {
          replaced.add(ps.seed);
          for (const k of ps.parked) removed.add(k);
        }
      }
    }
  }
  return { before, end: state() };
}
// the current boot's segment with the records it submitted that have not landed, as one more batch (stamped by the
// journal's environment, which the oracle may read)
function withUnlanded(w: World, seg0: readonly Landed<Rec>[]): Landed<Rec>[] {
  const j = w.client.journal;
  if (!j || !j.unlanded().length) return [...seg0];
  const open = (j as unknown as { openStamps: Stamp[] }).openStamps ?? [];
  const stamps = [...(j.inflight?.stamps ?? []), ...open];
  const recs = j.unlanded();
  return [
    ...seg0,
    {
      seq: Infinity,
      recs,
      stamps: stamps.length === recs.length ? stamps : undefined,
      boot: w.client.boot,
      step: w.step,
    },
  ];
}
// the lost seed whose conflicts the running boot must still hide: lost to `'seeded'` with nothing stored
// after its loss that decides, and not lost after a snapshot of a room that is not empty replaced the store in this boot
function lostHiding(w: World, st: LossState, atEnd: boolean): LostView | null {
  if (!st.lost) return null;
  const sameBoot = !atEnd || st.boot === w.boot;
  if (sameBoot && st.offered.has(st.lost.key)) return null;
  return st.lost;
}

const seedLaws: Check = (p) => {
  const w = p.w;
  // seedRelay, from the oracle's own replay of the relay's rows (never the stub's emptiness or durability marks)
  const rp = relayReplay(w);
  if (rp.bad)
    fail(p, 'seedRelay', `the relay's log and its replay disagree: ${rp.bad}`);
  for (const r of w.relay.received) {
    if (!r.env.seed) continue;
    const k = writeKey(r.env);
    if (r.out === 'admitted' && r.lost) p.reached.add('seed:admissionLost');
    if (r.out === 'admitted' && !rp.emptyAt.get(r))
      fail(p, 'seedRelay', `seed ${k} admitted into a room that was not empty`);
    if (r.out === 'seeded' && rp.emptyAt.get(r))
      fail(p, 'seedRelay', `seed ${k} answered seeded in an empty room`);
    // the duplicate step comes before the empty test, and it reads the lineage's receipts: a resend of an admitted
    // seed hears `duplicate`, whatever generation admitted it
    if (
      rp.admittedBefore.get(r) &&
      !w.cfg.relayWithoutReceipts &&
      r.out !== 'duplicate' &&
      r.out !== 'generation'
    )
      fail(
        p,
        'seedRelay',
        `seed ${k}, admitted earlier in ${r.gen.lineage}, answered ${r.out} instead of duplicate`,
      );
    if (r.out === 'duplicate' && rp.admittedBefore.get(r))
      p.reached.add('seed:resendDuplicate');
  }
  // seedDropKinds, a limit of this model, not a law of the client: a seed is above every version its origin handed
  // over, so here no seed is dropped `order` (a seed dropped `schema` is read by `outdatedLaws`)
  const seedsHanded = new Set(
    handoffs(w).flatMap((x) => (x.env.seed ? [writeKey(x.env)] : [])),
  );
  for (const x of w.arrivals)
    if (
      x.d.t === 'dropped' &&
      x.d.reason === 'order' &&
      seedsHanded.has(x.d.key)
    )
      fail(p, 'seedDropKinds', `seed ${x.d.key} dropped ${x.d.reason}`);
  // an empty room with no members is the only room evicted
  for (const e of rp.evictions)
    if (!e.empty || e.members || e.schema)
      fail(
        p,
        'seedRelay',
        `a room evicted at step ${e.step}: empty ${e.empty}, ${e.members} members, schema version ${e.schema}`,
      );
  // a marked seed is tested for schema after the generation fence and before duplicate and the empty test:
  // stamped below the room's version it hears `schema`, and only then
  for (const r of w.relay.received) {
    if (!r.env.seed || r.out === 'generation') continue;
    const room = rp.schemaAt.get(r) ?? 0;
    // an older seed copy taken after a seed above it raised the room (the schedule that makes a schema drop)
    if (
      r.out === 'schema' &&
      w.relay.received.some(
        (y) =>
          y.step < r.step &&
          y.env.seed &&
          y.out === 'admitted' &&
          y.gen.lineage === r.gen.lineage &&
          y.schema > r.schema,
      )
    )
      p.reached.add('seed:staleCopyAfterRaise');
    if ((r.out === 'schema') !== r.schema < room)
      fail(
        p,
        'seedRelay',
        `seed ${writeKey(r.env)} stamped schema ${r.schema} in a room at ${room} answered ${r.out}`,
      );
  }
  // a `'seeded'` answer arrives only once its own refusal row and every row ahead of it are durable
  const seededSeen = new Map<string, number>();
  for (const x of w.arrivals) {
    if (x.d.t !== 'refused' || x.d.reason !== 'seeded') continue;
    const id = `${x.conn}|${x.d.key}`;
    const n = seededSeen.get(id) ?? 0;
    seededSeen.set(id, n + 1);
    const key = x.d.key;
    const r = w.relay.received.filter(
      (y) => y.conn === x.conn && writeKey(y.env) === key && y.out === 'seeded',
    )[n];
    const need = r ? (rp.rowsAt.get(r) ?? Infinity) : Infinity;
    if (r && !r.row) p.reached.add('seed:seededRemembered');
    if ((rp.durableAfter[x.step] ?? 0) < need)
      fail(
        p,
        'seedRelay',
        `seeded for ${key} arrived at step ${x.step} with ${rp.durableAfter[x.step]} rows durable, ${need} needed`,
      );
  }
  // every welcome says `empty` exactly when its room was empty when the welcome was made
  for (const { msg, madeAt } of w.relay.welcomes)
    if (
      rp.lineageAfter[madeAt] !== msg.gen.lineage ||
      msg.empty !== rp.emptyAfter[madeAt]
    )
      fail(
        p,
        'seedRelay',
        `a welcome of ${msg.gen.inst} made at step ${madeAt} says empty ${msg.empty}, the rows say ${rp.emptyAfter[madeAt]}`,
      );
  const carriedAt = new Map<J, Map<string, number>>();
  const depOf = new Map<J, Map<string, string>>();
  const ackedAt = new Map<J, Map<string, number>>();
  for (const st of w.journals()) {
    carriedAt.set(st, new Map());
    depOf.set(st, new Map());
    ackedAt.set(st, new Map());
    for (const seg of segments(st)) {
      const views = installs(w, seg);
      const seeds = seedsOf(seg);
      const mates = groupMates(seg);
      const firstBoot = seg[0]?.boot;
      const walk = lossWalk(w, seg);
      for (const v of views) {
        const msg = v.welcome;
        if (!msg) continue;
        const S = v.seedBefore;
        const lw = walk.before.get(v.adopted);
        const lostAt = lw?.lost ?? null;
        // an install after a seed's loss decides what it carried, in its own group
        if (lostAt && (lostAt.parked.length || lostAt.conflicts.length)) {
          const rb = lostAt.lossBoot < v.batch.boot ? ':reboot' : '';
          if (msg.empty) {
            p.reached.add(`seed:lostThenEmpty${rb}`);
            const by = v.seedsHere[0];
            const left = lostAt.parked.filter(
              (k) => !v.ackedHere.has(k) && !by?.carried.includes(k),
            );
            if (left.length)
              fail(
                p,
                'seedGroup',
                `seed ${lostAt.key} lost, then an empty ${v.gen.inst}: ${left.join()} not carried by the next seed`,
              );
          } else {
            p.reached.add(`seed:lostThenSnapshot${rb}`);
            if (msg.kind !== 'snapshot')
              fail(
                p,
                'seedGroup',
                `seed ${lostAt.key} lost, then a ${msg.kind} welcome of ${v.gen.inst} installed before any snapshot`,
              );
            const left = lostAt.parked.filter((k) =>
              msg.receipts.includes(k)
                ? !v.ackedHere.has(k)
                : v.judgedHere.get(k) !== 'discarded',
            );
            if (left.length)
              fail(
                p,
                'seedGroup',
                `seed ${lostAt.key} lost, then a snapshot of ${v.gen.inst} that is not empty: ${left.join()} not discarded there`,
              );
          }
        }
        const sw = S ? seeds.get(S)?.w : undefined;
        // a seed minted under another schema version than the installing boot's is never sent again by it: the same
        // instance does not keep it pending
        const sameVersion =
          !!S &&
          (seeds.get(S)?.rec.schema ?? 0) === bootSchema(w, v.batch.boot);
        const sameInst = !!sw && sw.inst === v.gen.inst && sameVersion;
        if (msg.empty) {
          const want = !S || !sameInst;
          if (want !== (v.seedsHere.length === 1))
            fail(
              p,
              'seedWhenEmpty',
              `an install of an empty ${v.gen.inst} records ${v.seedsHere.length} seeds${S ? `, seed ${S} of ${sw?.inst} pending` : ''}`,
            );
          if (S && sameInst) {
            p.reached.add('seed:stillPending');
            if (v.judgedHere.has(S) || v.ackedHere.has(S))
              fail(
                p,
                'seedAtInstall',
                `still pending seed ${S} decided at ${v.gen.inst}`,
              );
          }
          if (S && !sameInst && v.judgedHere.get(S) !== 'superseded')
            fail(
              p,
              'seedAtInstall',
              `seed ${S} not superseded at an empty ${v.gen.inst}`,
            );
          if (
            S &&
            !sameInst &&
            w.relay.evictions.some((e) => e.lineage === v.gen.lineage)
          )
            p.reached.add('S11');
          if (msg.seq > 1) p.reached.add('S13');
          const trace = debtTrace(w, v.batch.boot);
          const at = trace.findIndex((e) => 'down' in e.x && e.x.down === msg);
          const live = at > 0 ? [...trace[at - 1].refused] : [];
          const oldBoot =
            S &&
            seg.find((b) => b.recs.some((r) => r.k === 'seed' && r.key === S))
              ?.boot;
          // contested, then superseded: a seed a non-empty snapshot replaced the store for in this boot
          // passes on none of its carried conflicts; they are offered here
          const replacedOld = !!S && !sameInst && !!lw?.replaced.has(S);
          if (replacedOld && seeds.get(S as string)?.rec.conflicts.length)
            p.reached.add('seed:contestedSupersededConflict');
          const old =
            S && !sameInst && oldBoot === v.batch.boot && !replacedOld
              ? [...(seeds.get(S)?.rec.conflicts ?? [])]
              : [];
          // a lost seed's conflicts, still hidden, go to the next seed when this boot minted that seed
          const lostOld =
            !S &&
            lostAt &&
            lostAt.mintBoot === v.batch.boot &&
            !lw?.offered.has(lostAt.key)
              ? [...lostAt.conflicts]
              : [];
          for (const x of v.seedsHere) {
            p.reached.add('seed:minted');
            if (v.batch.boot !== firstBoot) p.reached.add('seed:afterReboot');
            // a write a non-empty snapshot removed from the store in this boot is not held by it, so no seed carries it
            const carried = v.pending.filter(
              (k) => k !== S && !v.ackedHere.has(k) && !lw?.removed.has(k),
            );
            if ([...x.carried].sort().join() !== [...carried].sort().join())
              fail(
                p,
                'seedCarries',
                `seed ${x.key} carries ${x.carried.join()}, pending before it ${carried.join()}`,
              );
            const conflicts = [...new Set([...old, ...lostOld, ...live])]
              .sort()
              .join();
            if ([...x.conflicts].sort().join() !== conflicts)
              fail(
                p,
                'seedCarries',
                `seed ${x.key} carries conflicts ${x.conflicts.join()}, the wire says ${conflicts}`,
              );
            if (x.carried.length) p.reached.add('seed:carriesTail');
            if (x.conflicts.length) p.reached.add('seed:carriesRefusal');
            const sx = seeds.get(x.key)?.w;
            if (
              !sx?.seed ||
              sx.epoch !== 0 ||
              sx.cites.length ||
              sx.bump ||
              sx.inst !== v.gen.inst ||
              sx.lineage !== v.gen.lineage ||
              sx.index !== v.gen.index
            )
              fail(
                p,
                'seedWhenEmpty',
                `seed ${x.key} is not a root set adopted with ${v.gen.inst}`,
              );
          }
          continue;
        }
        if (v.seedsHere.length)
          fail(
            p,
            'seedWhenEmpty',
            `a seed recorded at a welcome of ${v.gen.inst} that is not empty`,
          );
        if (!S || !sw) continue;
        const sd = seeds.get(S)?.rec;
        if (msg.receipts.includes(S)) {
          p.reached.add('seed:acked:receipts');
          if (!sameInst) p.reached.add('seed:acked:newer');
          const missing = [S, ...(sd?.carried ?? [])].filter(
            (k) => v.pending.includes(k) && !v.ackedHere.has(k),
          );
          if (missing.length)
            fail(
              p,
              'seedAtInstall',
              `seed ${S} named by receipts, ${missing.join()} not acked with it`,
            );
        } else if (sameInst) {
          p.reached.add('seed:contested');
          // receipts first: a parked key they name is acked (installWhole); nothing else the seed parks is touched
          const touched = [S, ...v.parkedBefore].filter(
            (k) =>
              v.judgedHere.has(k) ||
              (v.ackedHere.has(k) && !msg.receipts.includes(k)),
          );
          if (touched.length)
            fail(
              p,
              'seedAtInstall',
              `contested seed ${S}: ${touched.join()} decided at ${v.gen.inst}`,
            );
        } else {
          const lost = [...v.parkedBefore].filter((k) =>
            msg.receipts.includes(k)
              ? !v.ackedHere.has(k)
              : v.judgedHere.get(k) !== 'discarded',
          );
          if (v.judgedHere.get(S) !== 'fenced' || lost.length)
            fail(
              p,
              'seedAtInstall',
              `seed ${S} met ${v.gen.inst} (not empty, no receipt): stored ${v.judgedHere.get(S) ?? 'nothing'}, ${lost.join()} not discarded`,
            );
        }
      }
      // seedAtEmptyAdoption: a stored `seed` record sits in the group of an adoption of a welcome that said empty
      for (const r of recsOf(seg)) {
        if (r.k !== 'seed') continue;
        const at = views.find((v) => v.seedsHere.includes(r));
        if (!at || !at.welcome?.empty)
          fail(
            p,
            'seedAtEmptyAdoption',
            `seed ${r.key} stored ${at ? `with the adoption of a welcome of ${at.gen.inst} that is not empty` : 'outside any adoption'}`,
          );
      }
      const settled = new Set<string>();
      const held = new Map<string, boolean>();
      const pendingSeedNow = new Set<string>();
      // reach only: writes stored after a seed was lost off the wire (no install in its group) and before the next
      // adoption of that boot, which the room's emptiness parks
      let parkedNow: string[] = [];
      let lossBoot = -1;
      for (const b of seg)
        for (const r of b.recs) {
          if (r.k === 'write') {
            for (const s0 of pendingSeedNow)
              depOf.get(st)?.set(writeKey(r.w), s0);
            if (lossBoot === b.boot && !pendingSeedNow.size && !r.w.seed) {
              parkedNow.push(writeKey(r.w));
              p.reached.add('seed:parkedWhileEmpty');
            }
          }
          if (r.k === 'adopted') {
            const grp = mates.get(r) ?? [];
            if (parkedNow.length)
              p.reached.add(
                grp.some(
                  (x) =>
                    x.k === 'seed' &&
                    parkedNow.some((k) => x.carried.includes(k)),
                )
                  ? 'seed:parkedCarried'
                  : grp.some(
                        (x) =>
                          x.k === 'judged' &&
                          x.verdict === 'discarded' &&
                          parkedNow.includes(x.key),
                      )
                    ? 'seed:parkedDiscarded'
                    : 'seed:parkedReleased',
              );
            parkedNow = [];
            lossBoot = -1;
          }
          if (
            r.k === 'judged' &&
            seeds.has(r.key) &&
            r.verdict !== 'superseded' &&
            !(mates.get(r) ?? []).some((x) => x.k === 'adopted')
          )
            lossBoot = b.boot;
          if (r.k === 'seed') {
            pendingSeedNow.clear();
            pendingSeedNow.add(r.key);
            for (const k of r.carried)
              if (!carriedAt.get(st)?.has(k)) carriedAt.get(st)?.set(k, b.step);
            if (seeds.get(r.key)?.deps.size) p.reached.add('seed:dependent');
          }
          if (
            (r.k === 'acked' || r.k === 'judged') &&
            seeds.has(r.key) &&
            !settled.has(r.key)
          ) {
            pendingSeedNow.delete(r.key);
            const sd = seeds.get(r.key) as {
              rec: Rec & { k: 'seed' };
              deps: Set<string>;
            };
            const group = mates.get(r) ?? [];
            const did = (k: string, ok: (x: Rec) => boolean) =>
              group.some(
                (x) =>
                  (x.k === 'acked' || x.k === 'judged') && x.key === k && ok(x),
              );
            if (r.k === 'acked') {
              ackedAt.get(st)?.set(r.key, b.step);
              const bad = [
                ...sd.rec.carried.filter(
                  (k) => !settled.has(k) && !did(k, (x) => x.k === 'acked'),
                ),
                ...sd.rec.conflicts.filter(
                  (k) =>
                    held.get(k) &&
                    !did(
                      k,
                      (x) => x.k === 'judged' && x.verdict === 'subsumed',
                    ),
                ),
              ];
              if (bad.length)
                fail(
                  p,
                  'seedGroup',
                  `seed ${r.key} acked, ${bad.join()} not settled with it`,
                );
              if (sd.rec.conflicts.some((k) => held.get(k))) {
                p.reached.add('seed:carriesConflict');
                const minted = seg.find((x) => x.recs.includes(sd.rec))?.boot;
                if (minted !== undefined && b.boot > minted)
                  p.reached.add('S14');
              }
              if (!group.some((x) => x.k === 'adopted')) {
                const ans = answerAt(w, b, r);
                if (ans?.t === 'echo') p.reached.add('seed:acked:echo');
                if (ans?.t === 'refused' && ans.reason === 'duplicate')
                  p.reached.add('seed:acked:duplicate');
              }
              if (
                w.relay.received.some(
                  (x) =>
                    writeKey(x.env) === r.key && x.out === 'admitted' && x.lost,
                )
              )
                p.reached.add('S7');
            } else if (r.verdict === 'seeded' || r.verdict === 'order') {
              // a `'seeded'` loss (or an `order` drop) discards, in its own group, exactly the writes
              // it parked that a snapshot of a room that is not empty removed from the store in this boot; nothing else
              const lw = walk.before.get(r);
              const want = [...sd.rec.carried, ...sd.deps]
                .filter((k) => !settled.has(k) && !!lw?.removed.has(k))
                .sort();
              const got = group
                .filter(
                  (x): x is Rec & { k: 'judged' } =>
                    x.k === 'judged' && x.verdict === 'discarded',
                )
                .map((x) => x.key)
                .sort();
              if (got.join() !== [...new Set(want)].join())
                fail(
                  p,
                  'seedGroup',
                  `seed ${r.key} lost (${r.verdict}): discarded ${got.join() || 'nothing'} with it, removed from the store by a snapshot in this boot ${want.join() || 'nothing'}`,
                );
              if (lw?.replaced.has(r.key)) {
                const sk = seg.find((x) => x.recs.includes(sd.rec))?.boot;
                p.reached.add(
                  `seed:snapshotThenLost${sk !== undefined && sk < b.boot ? ':reboot' : ''}`,
                );
              }
              if (r.verdict === 'seeded') p.reached.add('seed:seeded');
              if (sd.deps.size) p.reached.add('S12');
              if (
                w.relay.received.some(
                  (x) =>
                    writeKey(x.env) === r.key && x.out === 'admitted' && x.lost,
                )
              )
                p.reached.add('S9');
            } else if (r.verdict !== 'superseded') {
              const bad = [...sd.rec.carried, ...sd.deps].filter(
                (k) =>
                  !settled.has(k) &&
                  !did(k, (x) => x.k === 'judged' && x.verdict === 'discarded'),
              );
              if (bad.length)
                fail(
                  p,
                  'seedGroup',
                  `seed ${r.key} lost (${r.verdict}), ${bad.join()} not discarded with it`,
                );
            }
            const hands = w.relay.everConns
              .filter((c) =>
                c.log.some(
                  (x) =>
                    'up' in x && x.up.t === 'env' && writeKey(x.up.w) === r.key,
                ),
              )
              .map((c) => w.connBoot.get(c.id) ?? 0);
            if (hands.some((h) => h < b.boot)) p.reached.add('S10');
          }
          if (r.k === 'judged') held.set(r.key, isConflict(r.verdict));
          if (r.k === 'answered') held.set(r.key, false);
          if (r.k === 'acked' || r.k === 'judged') settled.add(r.key);
        }
    }
  }
  const journalOf = new Map<number, J>();
  for (const st of w.journals())
    for (const b of st.history) journalOf.set(b.boot, st);
  for (const x of handoffs(w)) {
    const st = journalOf.get(w.connBoot.get(x.conn) ?? -1);
    if (!st) continue;
    const k = writeKey(x.env);
    const at = carriedAt.get(st)?.get(k);
    if (at !== undefined && at <= x.at)
      fail(
        p,
        'seedParks',
        `${k} handed over at step ${x.at}, carried by a seed landed at step ${at}`,
      );
    const s0 = depOf.get(st)?.get(k);
    if (s0 !== undefined && (ackedAt.get(st)?.get(s0) ?? Infinity) > x.at)
      fail(
        p,
        'seedParks',
        `${k} handed over at step ${x.at} before its seed ${s0} was acked on storage`,
      );
    if (s0 !== undefined) p.reached.add('seed:dependentSent');
  }
  const seedKeys = new Set(
    stored(w).flatMap((r) => (r.k === 'seed' ? [r.key] : [])),
  );
  for (const d of w.app.listed)
    if (seedKeys.has(d.key))
      fail(p, 'seedListed', `seed ${d.key} listed ${d.verdict}`);
  // seedOnlyIntoEmpty: on a connection whose last welcome said empty, the client hands over no unmarked own envelope
  // until it has taken, after that welcome, an admission (echo or duplicate answer) of a seed it handed over there; a
  // new connection hands nothing before its own welcome, so this is the boot's rule from one installed welcome to the
  // next (read from the connection traces alone)
  for (const cn of w.relay.everConns) {
    let last: Welcome | null = null;
    cn.log.forEach((x, i) => {
      if ('down' in x && x.down.t === 'welcome') last = x.down;
      if (!('up' in x) || x.up.t !== 'env' || x.up.w.seed || !own(x.up.w.o))
        return;
      const at: Welcome | null = last;
      if (at?.empty && !seedAdmittedSince(cn, at, i))
        fail(
          p,
          'seedOnlyIntoEmpty',
          `${writeKey(x.up.w)} handed over at step ${x.step} into a room the welcome of ${at.gen.inst} said was empty`,
        );
    });
  }
  // seedOffered, at every step: the seed pending in what was SUBMITTED to the journal (landed or not) hides the
  // conflicts it carries, and so does a seed lost to `'seeded'` until what it carried is decided (after a
  // reboot until the first install, which offers them either way): conflicts() does not list them, no answer to one is
  // recorded while it is hidden, and no waiter is rejected for a conflict unless some stored conflict is neither hidden
  // nor answered
  const c = w.client;
  const j = c.journal;
  if (runningClient(w) && j) {
    const subm = [...live(w), ...j.unlanded()];
    const lossAt = lossWalk(w, withUnlanded(w, liveSeg(currentJ(w))));
    const order: string[] = [];
    const seeds = new Map<string, Rec & { k: 'seed' }>();
    const done = new Set<string>();
    const answered = new Set<string>();
    let atEnd = false;
    const lostAt = (st: LossState | undefined) => {
      const l = st && lostHiding(w, st, atEnd);
      return l ? l.conflicts : [];
    };
    let last: LossState | undefined;
    const hiddenNow = () => {
      const ps = seedParks(order, seeds, (k) => !done.has(k)).seed;
      return new Set([
        ...(ps ? (seeds.get(ps)?.conflicts ?? []) : []),
        ...lostAt(last),
      ]);
    };
    for (const r of subm) {
      last = lossAt.before.get(r);
      if (r.k === 'write') order.push(writeKey(r.w));
      if (r.k === 'seed') seeds.set(r.key, r);
      if (r.k === 'acked' || r.k === 'judged') done.add(r.key);
      if (r.k === 'answered') {
        if (hiddenNow().has(r.key))
          fail(
            p,
            'seedOffered',
            `an answer to ${r.key} recorded while a submitted seed carries it`,
          );
        answered.add(r.key);
      }
    }
    last = lossAt.end;
    atEnd = true;
    const hidden = hiddenNow();
    const shown = c.conflicts().filter((k) => hidden.has(k));
    if (shown.length)
      fail(
        p,
        'seedOffered',
        `${shown.join()} offered while a submitted seed carries it`,
      );
    const held = oracle(live(w)).held;
    if (held.some((k) => hidden.has(k))) {
      p.reached.add('seed:conflictHidden');
      if (!j.allDurable()) p.reached.add('seed:conflictHiddenUnlanded');
      if (w.unoffered.some((u) => u.step === w.step && hidden.has(u.key)))
        p.reached.add('seed:answerToHidden');
    }
    const open = held.filter((k) => !hidden.has(k) && !answered.has(k));
    for (const x of w.waiters) {
      const before = p.seen.seedWaiters.get(x) ?? 'pending';
      const now = settledText(x);
      p.seen.seedWaiters.set(x, now);
      if (x.boot !== w.boot) continue;
      if (before === 'pending' && now === 'rejected:conflict' && !open.length)
        fail(
          p,
          'seedOffered',
          `a waiter rejected for a conflict, every stored one hidden by a seed or answered`,
        );
    }
  }
};
// the message the boot that landed a batch took about a record's key at the step that record was submitted
function answerAt(
  w: World,
  b: Landed<Rec>,
  r: Rec & { key: string },
): Down | undefined {
  const step = b.stamps?.[b.recs.indexOf(r)]?.step ?? -1;
  for (const c of w.relay.everConns)
    if (w.connBoot.get(c.id) === b.boot)
      for (const x of c.log)
        if (
          'down' in x &&
          x.step === step &&
          'key' in x.down &&
          x.down.key === r.key
        )
          return x.down;
  return undefined;
}

// CONTENT, counted by the oracle for itself: what each own write put into the
// client's store and what each admitted seed put into the room, from stored records, the welcomes taken and what the
// relay admitted. It never reads a seed record's lists, the client's refused set or any rule the model decides by.
//  - a write's content is its content tag (a reauthor carries the tag of the write it replaces); a seed has no tag
//    of its own: it is the store;
//  - the store of a boot starts as the tags of the writes pending in the records it read (a reboot rebuilds the
//    store from the relay and the pending tail; a refused effect does not survive it);
//  - each own write puts its tag in the store when it is recorded; it stays there whatever its verdict, until an
//    install group of a snapshot welcome that is NOT empty lands, which replaces the store with the tags of the writes
//    still pending after that group, less those a seed still pending then keeps out of the queue (its carried entries
//    and the writes behind it: they are parked, not replayed over the snapshot). An empty snapshot, a
//    delta, an up-to-date welcome and a refusal remove nothing;
//  - a seed holds the tags in the store when its record was submitted; an admitted seed puts them all into the room
//    of its lineage; an admitted ordinary write puts its own tag. An admission lost in a relay crash puts nothing.
// Not covered by this abstraction: the store's values and merges (a tag is all of a write's content), the peer's
// content, acknowledged content after a non-empty snapshot (left out of the store: it is in the room already, and a
// seed of the same lineage cannot follow it), and what a seed minted in a crashed boot held beyond its landed records
// (a seed is handed over only once landed, and everything before it in that boot landed first).
type ContentView = {
  tagOf: Map<string, string>;
  seedHolds: Map<string, Set<string>>;
  // per `${lineage}|${tag}`: every admitted envelope that put that content into the room of that lineage
  rooms: Map<string, string[]>;
  // the current boot's submitted seeds still without an outcome in what was submitted
  pendingSeeds: string[];
};
const contentMemo = new WeakMap<World, { key: string; view: ContentView }>();
function contentOf(w: World): ContentView {
  const j = w.client.journal;
  const memoKey = [
    w
      .journals()
      .map((st) => st.history.length)
      .join(','),
    w.relay.received.length,
    w.relay.received.filter((r) => r.lost).length,
    j?.unlanded().length ?? -1,
    w.step,
  ].join('/');
  const hit = contentMemo.get(w);
  if (hit?.key === memoKey) return hit.view;
  const tagOf = new Map<string, string>();
  const seedHolds = new Map<string, Set<string>>();
  let pendingSeeds: string[] = [];
  for (const st of w.journals()) {
    const segs = segments(st);
    segs.forEach((seg0, si) => {
      const current = st === currentJ(w) && si === segs.length - 1;
      const seg = current ? withUnlanded(w, seg0) : seg0;
      const mates = groupMates(seg);
      const writes = new Map<string, Write>();
      const settled = new Set<string>();
      const order: string[] = [];
      const seedRecs = new Map<string, Rec & { k: 'seed' }>();
      const pendingTags = (out: ReadonlySet<string> = new Set()) =>
        new Set(
          [...writes]
            .filter(([k, x]) => !settled.has(k) && !x.seed && !out.has(k))
            .map(([, x]) => x.content),
        );
      let store = new Set<string>();
      let boot = -1;
      let replaceAfter: Set<Rec> | null = null;
      for (const b of seg) {
        if (b.boot !== boot) {
          boot = b.boot;
          store = pendingTags();
          replaceAfter = null;
        }
        for (const r of b.recs) {
          if (r.k === 'seed') seedRecs.set(r.key, r);
          if (r.k === 'write') {
            const k = writeKey(r.w);
            writes.set(k, r.w);
            order.push(k);
            if (r.w.seed) seedHolds.set(k, new Set(store));
            else {
              tagOf.set(k, r.w.content);
              store.add(r.w.content);
            }
          }
          if (r.k === 'acked' || r.k === 'judged') settled.add(r.key);
          if (r.k === 'adopted' && b.stamps) {
            const msg = welcomeFor(w, b, r);
            if (msg?.kind === 'snapshot' && !msg.empty)
              replaceAfter = new Set(mates.get(r) ?? [r]);
          }
          if (replaceAfter?.delete(r) && !replaceAfter.size) {
            const parked = seedParks(order, seedRecs, (k) => !settled.has(k));
            store = pendingTags(new Set(parked.parked));
            replaceAfter = null;
          }
        }
      }
      if (current)
        pendingSeeds = [...writes]
          .filter(([k, x]) => x.seed && !settled.has(k))
          .map(([k]) => k);
    });
  }
  const rooms = new Map<string, string[]>();
  for (const r of kept(w)) {
    if (!own(r.env.o) || r.out !== 'admitted') continue;
    const k = writeKey(r.env);
    const tags = r.env.seed ? [...(seedHolds.get(k) ?? [])] : [r.env.content];
    for (const t of tags) {
      const id = `${r.gen.lineage}|${t}`;
      rooms.set(id, [...(rooms.get(id) ?? []), k]);
    }
  }
  const view = { tagOf, seedHolds, rooms, pendingSeeds };
  contentMemo.set(w, { key: memoKey, view });
  return view;
}
// the laws on content, each in the oracle's own words:
//  - contentOnce: no content enters the room of one lineage twice (inside a seed and again as its own write or its
//    reauthor, or inside two admitted seeds, or as two admitted writes);
//  - contentDiscarded: no write stored `discarded` in a lineage (the lineage of the last adoption stored before that
//    record) has its content put into that lineage's room inside a seed; and no content the CLIENT reported discarded
//    (a `discarded` entry listed or a `judged discarded` stored, whichever came first) enters ANY room by an
//    admission the relay made after that step. A conflict the consumer answered with `discard()` is outside the law: it
//    answers the conflict, does not edit the store, and may enter a room inside a later seed;
//  - contentHidden: while a submitted seed of the running boot has no outcome, or a seed the running boot minted was
//    lost to `'seeded'` and nothing stored since decides what it carried (unless a snapshot of a room that is not empty
//    replaced the store for it in this boot before the loss), conflicts() lists no conflict whose content it holds;
//  - contentSubsumed: when a seed's `acked` lands, every conflict held then (stored, unanswered, not yet closed) whose
//    content the seed holds is judged `subsumed` in the same group, and no conflict whose content it does not hold is;
//  - contentCarried: every write acked in the group of a seed's `acked` that the relay never admitted on its own has its
//    content held by that seed (a tail entry acknowledged with its seed reached the room inside it).
const contentLaws: Check = (p) => {
  const w = p.w;
  const cv = contentOf(w);
  const seedKeys = new Set(cv.seedHolds.keys());
  for (const [id, ks] of cv.rooms) {
    if (ks.some((k) => seedKeys.has(k))) p.reached.add('content:seedDelivers');
    if (ks.length > 1)
      fail(p, 'contentOnce', `content ${id} put into the room by ${ks.join()}`);
  }
  // when the consumer was first told each content is discarded, and every admission after that step
  const toldAt = new Map<string, number>();
  const tell = (k: string, step: number) => {
    const t = cv.tagOf.get(k);
    if (t !== undefined)
      toldAt.set(t, Math.min(toldAt.get(t) ?? Infinity, step));
  };
  for (const d of w.app.listed)
    if (d.verdict === 'discarded') tell(d.key, d.step);
  // a discard() is not a report: it tells nothing here; reached where it was made while no pending or
  // lost seed held the content, the case in which that content can enter a room inside a later seed
  for (const seg of allSegs(w)) {
    const walk = lossWalk(w, seg);
    const settledHere = new Set<string>();
    const pendingSeedsHere: string[] = [];
    for (const b of seg)
      b.recs.forEach((r, i) => {
        const step = b.stamps?.[i]?.step ?? b.step;
        if (r.k === 'judged' && r.verdict === 'discarded') tell(r.key, step);
        if (r.k === 'answered' && r.how === 'discard') {
          const t = cv.tagOf.get(r.key) ?? '';
          const lostKey = walk.before.get(r)?.lost?.key;
          const holders = [
            ...pendingSeedsHere.filter((k) => !settledHere.has(k)),
            ...(lostKey ? [lostKey] : []),
          ];
          if (!holders.some((k) => cv.seedHolds.get(k)?.has(t)))
            p.reached.add('content:discardUnheld');
        }
        if (r.k === 'seed') pendingSeedsHere.push(r.key);
        if (r.k === 'acked' || r.k === 'judged') settledHere.add(r.key);
      });
  }
  for (const r of kept(w)) {
    if (!own(r.env.o) || r.out !== 'admitted') continue;
    const k = writeKey(r.env);
    const tags = r.env.seed
      ? [...(cv.seedHolds.get(k) ?? [])]
      : [r.env.content];
    for (const t of tags) {
      const at = toldAt.get(t);
      if (at !== undefined && at < r.step)
        fail(
          p,
          'contentDiscarded',
          `content ${t}, told discarded at step ${at}, put into the room of ${r.gen.lineage} by ${k} at step ${r.step}`,
        );
    }
  }
  const ownAdmitted = new Set(
    kept(w)
      .filter((r) => own(r.env.o) && r.out === 'admitted')
      .map((r) => writeKey(r.env)),
  );
  for (const seg of allSegs(w)) {
    const mates = groupMates(seg);
    let lineage = '';
    const held = new Map<string, boolean>();
    for (const r of recsOf(seg)) {
      if (r.k === 'adopted') lineage = r.gen.lineage;
      if (r.k === 'acked' && seedKeys.has(r.key)) {
        const holds = cv.seedHolds.get(r.key) as Set<string>;
        const missing = (mates.get(r) ?? [])
          .filter(
            (x): x is Rec & { k: 'acked' } =>
              x.k === 'acked' &&
              x.key !== r.key &&
              !seedKeys.has(x.key) &&
              !ownAdmitted.has(x.key),
          )
          .filter((x) => !holds.has(cv.tagOf.get(x.key) ?? ''))
          .map((x) => x.key);
        if (missing.length)
          fail(
            p,
            'contentCarried',
            `${missing.join()} acked with seed ${r.key}, which does not hold its content`,
          );
      }
      if (r.k === 'judged' && r.verdict === 'discarded') {
        const t = cv.tagOf.get(r.key);
        const by = (cv.rooms.get(`${lineage}|${t}`) ?? []).filter((k) =>
          seedKeys.has(k),
        );
        if (t !== undefined && by.length)
          fail(
            p,
            'contentDiscarded',
            `${r.key} stored discarded in ${lineage}, its content put into that room by seed ${by.join()}`,
          );
      }
      if (r.k === 'acked' && seedKeys.has(r.key)) {
        const holds = cv.seedHolds.get(r.key) as Set<string>;
        const group = mates.get(r) ?? [];
        const missed = [...held]
          .filter(([k, h]) => h && holds.has(cv.tagOf.get(k) ?? ''))
          .map(([k]) => k)
          .filter(
            (k) =>
              !group.some(
                (x) =>
                  x.k === 'judged' && x.key === k && x.verdict === 'subsumed',
              ),
          );
        if (missed.length)
          fail(
            p,
            'contentSubsumed',
            `seed ${r.key} acked holding the content of ${missed.join()}, not subsumed with it`,
          );
        const extra = group
          .filter(
            (x): x is Rec & { k: 'judged' } =>
              x.k === 'judged' &&
              x.verdict === 'subsumed' &&
              !holds.has(cv.tagOf.get(x.key) ?? ''),
          )
          .map((x) => x.key);
        if (extra.length)
          fail(
            p,
            'contentSubsumed',
            `seed ${r.key} acked subsuming ${extra.join()}, whose content it does not hold`,
          );
        if ([...held].some(([k, h]) => h && holds.has(cv.tagOf.get(k) ?? '')))
          p.reached.add('content:seedHoldsConflict');
      }
      if (r.k === 'judged') held.set(r.key, isConflict(r.verdict));
      if (r.k === 'answered') held.set(r.key, false);
    }
  }
  if (!runningClient(w)) return;
  // a lost seed of the running boot whose carried conflicts are not decided holds their content still
  const lossEnd = lossWalk(w, withUnlanded(w, liveSeg(currentJ(w)))).end;
  const lostNow = lostHiding(w, lossEnd, true);
  const holders = [
    ...cv.pendingSeeds,
    ...(lostNow && lostNow.mintBoot === w.boot ? [lostNow.key] : []),
  ];
  if (!holders.length) return;
  const holds = new Set(
    holders.flatMap((k) => [...(cv.seedHolds.get(k) ?? [])]),
  );
  const shown = w.client
    .conflicts()
    .filter((k) => holds.has(cv.tagOf.get(k) ?? ''));
  if (shown.length)
    fail(
      p,
      'contentHidden',
      `${shown.join()} offered while seed ${holders.join()} holds its content`,
    );
};

// the outdated step, read off the wire: the step at which a boot took a `schema` drop of a seed it had handed
// over, a `schema` reject of its hello, or a welcome whose schema version is above the boot's (the session ends there
// as outdated), or Infinity. A frame taken from the boot's clear on is not counted: a clearing session takes frames on
// a connection that stays up and they change nothing
function outdatedAt(w: World, boot: number): number {
  const at = Math.min(seedOrHelloOutdatedAt(w, boot), newerWelcomeAt(w, boot));
  return at > clearCallAt(w, boot) ? Infinity : at;
}
// the step of a boot's first clear after its read, or Infinity (read off the schedule)
function clearCallAt(w: World, boot: number): number {
  const info = bootInfo(w, boot);
  return (
    info.steps.find((x) => x.a.t === 'clear' && x.step > info.readStep)?.step ??
    Infinity
  );
}
// the step at which a boot took a welcome above its own schema version, or Infinity
function newerWelcomeAt(w: World, boot: number): number {
  const v = bootSchema(w, boot);
  let at = Infinity;
  for (const c of w.relay.everConns)
    if (w.connBoot.get(c.id) === boot)
      for (const x of c.log)
        if ('down' in x && x.down.t === 'welcome' && x.down.schema > v)
          at = Math.min(at, x.step);
  return at;
}
function seedOrHelloOutdatedAt(w: World, boot: number): number {
  let at = Infinity;
  for (const c of w.relay.everConns) {
    if (w.connBoot.get(c.id) !== boot) continue;
    const seeds = new Set<string>();
    for (const x of c.log)
      if ('up' in x && x.up.t === 'env' && x.up.w.seed)
        seeds.add(writeKey(x.up.w));
      else if (
        'down' in x &&
        x.down.t === 'dropped' &&
        x.down.reason === 'schema' &&
        seeds.has(x.down.key)
      )
        at = Math.min(at, x.step);
      else if ('down' in x && x.down.t === 'rejected')
        at = Math.min(at, x.step);
  }
  return at;
}
// the step at which a boot took a `schema` reject of its hello, or Infinity
function helloRejectedAt(w: World, boot: number): number {
  let at = Infinity;
  for (const c of w.relay.everConns)
    if (w.connBoot.get(c.id) === boot)
      for (const x of c.log)
        if ('down' in x && x.down.t === 'rejected') at = Math.min(at, x.step);
  return at;
}
// schemaDurable, read where a `schema` answer arrived on a connection and from a FRESH relay booted from
// the stub's durable rows at that step: the version the answer was judged against is durable, so that relay holds a
// version above the one judged (a seed's stamp, read off its handoff; a hello's, the boot's version). An ordinary write
// dropped `schema` (the defensive environment only) is judged by its flag and carries no version
const schemaDurable: Check = (p) => {
  const w = p.w;
  for (let i = w.arrivals.length - 1; i >= 0; i--) {
    const x = w.arrivals[i];
    if (x.step !== w.step) break;
    let judged: number | undefined;
    if (x.d.t === 'rejected')
      judged = bootSchema(w, w.connBoot.get(x.conn) ?? 0);
    else if (x.d.t === 'dropped' && x.d.reason === 'schema') {
      const key = x.d.key;
      const ups = (w.relay.everConns.find((c) => c.id === x.conn)?.log ?? [])
        .flatMap((y) => ('up' in y && y.up.t === 'env' ? [y.up] : []))
        .filter((u) => u.w.seed && writeKey(u.w) === key);
      judged = ups[ups.length - 1]?.schema;
    }
    if (judged === undefined) continue;
    const fresh = w.relay.durableSchema();
    if (fresh <= judged)
      fail(
        p,
        'schemaDurable',
        `a schema ${x.d.t === 'rejected' ? 'reject' : `drop of ${(x.d as { key: string }).key}`} judged against version ${judged} arrived at step ${x.step} while the durable rows hold version ${fresh}`,
      );
  }
};
// ordinarySchema: a faithful relay never drops an ordinary write `schema`; only the defensive
// environment does
const ordinarySchema: Check = (p) => {
  const w = p.w;
  if (w.cfg.relayDropsOrdinarySchema) return;
  const rs = w.relay.received;
  for (let i = rs.length - 1; i >= 0 && rs[i].step === w.step; i--)
    if (rs[i].out === 'schema' && !rs[i].env.seed)
      fail(
        p,
        'ordinarySchema',
        `ordinary write ${writeKey(rs[i].env)} dropped schema at step ${w.step}`,
      );
};
// outdatedLaws: from the step a boot takes a seed's `schema` drop, its hello's `schema` reject or a
// welcome above its version (that step included: a handoff in it is a reaction to the take) it hands nothing to any
// connection (outdatedSendsNothing: no envelope, no hello, so no reseed loop), and stores no record and sends no
// conflict notice (outdatedSilent: nothing judged, dismissed or offered). What its list shows is `unstoredExact`'s
// business. A welcome above the boot's version is not installed (newerWelcome): the boot never stores an
// `adopted` naming that welcome's generation, never hands anything over stamped with its instance, and is not ready
const outdatedLaws: Check = (p) => {
  const w = p.w;
  for (let b = 1; b <= w.boot; b++) {
    const at = outdatedAt(w, b);
    if (at === Infinity) continue;
    const newer = newerWelcomeAt(w, b);
    if (helloRejectedAt(w, b) === at) p.reached.add('hello:outdated');
    else if (newer === at) p.reached.add('welcome:outdated');
    else p.reached.add('seed:outdated');
    if (newer < Infinity) {
      const v = bootSchema(w, b);
      const conns = w.relay.everConns.filter((c) => w.connBoot.get(c.id) === b);
      const msgs = conns.flatMap((c) =>
        c.log.flatMap((x) =>
          'down' in x && x.down.t === 'welcome' && x.down.schema > v
            ? [x.down]
            : [],
        ),
      );
      const insts = new Set(msgs.map((m) => m.gen.inst));
      for (const st of w.journals())
        for (const bt of st.history)
          if (bt.boot === b)
            for (const r of bt.recs)
              if (r.k === 'adopted' && insts.has(r.gen.inst))
                fail(
                  p,
                  'newerWelcome',
                  `boot ${b} stored the adoption of ${r.gen.inst}, whose welcome is above its version ${v}`,
                );
      for (const c of conns)
        for (const x of c.log)
          if ('up' in x && x.up.t === 'env' && insts.has(x.up.inst))
            fail(
              p,
              'newerWelcome',
              `boot ${b} handed ${writeKey(x.up.w)} into ${x.up.inst}, whose welcome is above its version ${v}`,
            );
      if (b === w.boot && w.client.ready())
        fail(p, 'newerWelcome', `ready after a welcome above version ${v}`);
    }
    if (b > 1 && outdatedAt(w, b - 1) < Infinity)
      p.reached.add('seed:outdatedReboot');
    for (const c of w.relay.everConns)
      if (w.connBoot.get(c.id) === b)
        for (const x of c.log)
          if ('up' in x && x.step >= at)
            fail(
              p,
              'outdatedSendsNothing',
              `boot ${b} handed ${x.up.t === 'env' ? writeKey(x.up.w) : x.up.t} at step ${x.step}, outdated at step ${at}`,
            );
    for (const st of w.journals())
      for (const bt of st.history) {
        if (bt.boot !== b) continue;
        bt.recs.forEach((r, i) => {
          const step = bt.stamps?.[i]?.step ?? -1;
          if (step >= at)
            fail(
              p,
              'outdatedSilent',
              `boot ${b} stored ${r.k}${'key' in r ? ` ${r.key}` : ''} submitted at step ${step}, outdated at step ${at}`,
            );
        });
      }
    for (const n of w.app.notices)
      if (n.boot === b && n.step >= at)
        fail(
          p,
          'outdatedSilent',
          `boot ${b} sent a conflict notice at step ${n.step}, outdated at step ${at}`,
        );
    if (b === w.boot && w.client.ready())
      fail(p, 'outdatedSilent', `ready after the session ended outdated`);
    const seed = w.relay.everConns
      .filter((c) => w.connBoot.get(c.id) === b)
      .flatMap((c) => c.log)
      .find(
        (x) =>
          'down' in x &&
          x.step === at &&
          x.down.t === 'dropped' &&
          x.down.reason === 'schema',
      );
    const key =
      seed && 'down' in seed ? (seed.down as { key: string }).key : '';
    const rec = stored(w).find(
      (r): r is Rec & { k: 'seed' } => r.k === 'seed' && r.key === key,
    );
    if (rec && (rec.carried.length || rec.conflicts.length))
      p.reached.add('seed:outdatedCarries');
    if (b < w.boot && !p.reached.has('seed:outdatedUpgraded'))
      for (const r of w.relay.received)
        if (
          r.out === 'admitted' &&
          r.env.seed &&
          r.schema > 0 &&
          (w.connBoot.get(r.conn) ?? 0) > b
        )
          p.reached.add('seed:outdatedUpgraded');
  }
};

// the schema version each boot ran, read off the schedule: one more after every crash that upgrades
function bootSchema(w: World, boot: number): number {
  let b = 1;
  let v = 0;
  for (const a of w.acts) {
    if (b >= boot) break;
    if (a.t === 'crash') {
      b++;
      if (a.upgrade) v++;
    }
  }
  return v;
}
// seedVersion, from stored records, the handoffs and what the relay received: a marked
// seed is handed over only by a boot of the version its stored `seed` record names, stamped with that version
const seedVersion: Check = (p) => {
  const w = p.w;
  const recs = new Map<string, number>();
  for (const seg of allSegs(w))
    for (const r of recsOf(seg))
      if (r.k === 'seed') recs.set(r.key, r.schema ?? 0);
  for (const c of w.relay.everConns) {
    const b = w.connBoot.get(c.id) ?? 0;
    for (const x of c.log) {
      if (!('up' in x) || x.up.t !== 'env' || !x.up.w.seed || !own(x.up.w.o))
        continue;
      const k = writeKey(x.up.w);
      const minted = recs.get(k) ?? 0;
      if ((x.up.schema ?? 0) !== minted)
        fail(
          p,
          'seedVersion',
          `seed ${k} minted under ${minted} handed over stamped ${x.up.schema ?? 0}`,
        );
      if (bootSchema(w, b) !== minted)
        fail(
          p,
          'seedVersion',
          `seed ${k} minted under ${minted} handed over by boot ${b} at version ${bootSchema(w, b)}`,
        );
    }
  }
  for (const seg of allSegs(w))
    for (const bt of seg)
      for (const r of bt.recs)
        if (
          r.k === 'judged' &&
          r.verdict === 'superseded' &&
          recs.has(r.key) &&
          recs.get(r.key) !== bootSchema(w, bt.boot)
        )
          p.reached.add('seed:supersededAcrossVersions');
};

// firstEnding (the first ending stands), from delivered outputs: once a waiter of a boot was rejected
// for an ending (storage, cleared, outdated), or the wire shows the boot took a seed's `schema` drop (it ended
// outdated), every later rejection of a waiter of that boot for an ending carries that same reason. Reach
// `ending:second`: such a rejection after the boot met a second ending (read from storage and the wire)
const ENDING_REJECTIONS = new Set([
  'rejected:storage',
  'rejected:cleared',
  'rejected:outdated',
]);
const firstEnding: Check = (p) => {
  const w = p.w;
  const b = w.boot;
  const wire = outdatedAt(w, b) <= w.step;
  if (wire && !p.seen.endings.has(b))
    p.seen.endings.set(b, 'rejected:outdated');
  const j = w.client.journal;
  const met = Number(wire) + Number(!!j?.failed) + Number(!!j?.closed);
  for (const x of w.waiters) {
    if (x.boot !== b || p.seen.endWaiters.has(x)) continue;
    const now = settledText(x);
    if (!ENDING_REJECTIONS.has(now)) continue;
    p.seen.endWaiters.add(x);
    if (met >= 2) p.reached.add('ending:second');
    const first = p.seen.endings.get(b);
    if (first === undefined) p.seen.endings.set(b, now);
    else if (first !== now)
      fail(
        p,
        'firstEnding',
        `a waiter ${now} after boot ${b} ended ${first.slice('rejected:'.length)}`,
      );
  }
};

// the compact form, under the flag `compactAtEveryGroup`: the durable state, a fresh load of every journal and the
// in-memory state are each a fixed point of `compactState` (compared with maps and sets in sorted order) and name no
// write that is not pending, a held conflict or an open entry of `unstored`
const canonical = (_: string, v: unknown) =>
  v instanceof Map
    ? { '~map': [...v].map((e) => JSON.stringify(e, canonical)).sort() }
    : v instanceof Set
      ? { '~set': [...v].map((e) => JSON.stringify(e)).sort() }
      : v;
const compactForm: Check = (p) => {
  const w = p.w;
  if (!w.cfg.compactAtEveryGroup) return;
  const c = w.client;
  const states: [string, S][] = c.journal
    ? [
        ['durable', c.journal.durableState],
        ['memory', c.mem],
      ]
    : [];
  for (const st of w.journals())
    states.push([
      'loaded',
      new ToyJournal(st, clientFold(w.cfg), { boot: 0, step: () => w.step })
        .durableState,
    ]);
  for (const [where, s] of states) {
    if (
      JSON.stringify(s, canonical) !==
      JSON.stringify(compactState(s, w.cfg), canonical)
    )
      fail(p, 'compactForm', `the ${where} state is not its own compact form`);
    const held = new Set(heldConflicts(s));
    const open = new Set(obligations(s).map(([k]) => k));
    for (const k of s.writes.keys())
      if (!isPending(s, k) && !held.has(k) && !open.has(k))
        fail(p, 'compactForm', `the ${where} state names the settled ${k}`);
  }
};

// the parking rule, read from what the client delivered and from the landed records
// only, never from the fold's `lost`, `oracle()` or `lossWalk`. A window opens at a landed `judged seeded` or
// `judged order` of a seed and closes at the next landed `adopted`, the deciding install. (1) No write recorded in the
// window is ever handed to a connection, and nothing the seed parked at its loss (the entries its `seed` record carried
// and the writes recorded after it, still pending then) is handed over after the loss. (2) Each of them ends one way:
// at a deciding install that is not empty, `judged discarded` in that install's group (or acked by its receipts) and
// listed by `unstored`; at an empty one, carried by the seed of that group and not judged there; a write the seed
// parked that a snapshot that is not empty already removed in the loss's boot may end `judged discarded` in the loss's
// own group (contested). (3) A write recorded after a deciding install that is not empty, and before
// the next seed, is not held back by that seed: it is never discarded unless it is bound to a generation the
// installing welcome does not let it continue in, and, in a run that settled, it is settled or carried by a seed
const SETTLED = new WeakSet<Probe>();
type Placed = { r: Rec; boot: number; step: number; grp: string };
function placedOf(seg: readonly Landed<Rec>[]): Placed[] {
  const out: Placed[] = [];
  for (const b of seg)
    b.recs.forEach((r, i) =>
      out.push({
        r,
        boot: b.boot,
        step: b.stamps?.[i]?.step ?? b.step,
        grp: groupOf(b, i),
      }),
    );
  return out;
}
const lostSeedParking: Check = (p) => {
  const w = p.w;
  const sends = handoffs(w);
  const last = liveSeg(currentJ(w));
  for (const seg of allSegs(w)) {
    const recs = placedOf(seg);
    const seedRec = new Map<string, Rec & { k: 'seed' }>();
    const seedAt = new Map<string, number>();
    for (const [i, x] of recs.entries()) {
      if (x.r.k === 'seed') seedRec.set(x.r.key, x.r);
      if (x.r.k === 'write' && x.r.w.seed) seedAt.set(writeKey(x.r.w), i);
    }
    const firstEnd = (key: string, from: number) => {
      for (let i = from; i < recs.length; i++) {
        const r = recs[i].r;
        if ((r.k === 'acked' || r.k === 'judged') && r.key === key)
          return recs[i];
      }
      return null;
    };
    const carriedFrom = (key: string, from: number) =>
      recs
        .slice(from)
        .some((x) => x.r.k === 'seed' && x.r.carried.includes(key));
    const nonEmptySnapshotIn = (boot: number, from: number, to: number) =>
      recs.slice(from, to).some((x) => {
        if (x.r.k !== 'adopted' || x.boot !== boot) return false;
        const b = seg.find((y) => y.recs.includes(x.r)) as Landed<Rec>;
        const msg = welcomeFor(w, b, x.r);
        return msg?.kind === 'snapshot' && !msg.empty;
      });
    for (const [j, x] of recs.entries()) {
      const r = x.r;
      if (r.k !== 'judged' || (r.verdict !== 'seeded' && r.verdict !== 'order'))
        continue;
      const at = seedAt.get(r.key);
      if (at === undefined || at > j) continue;
      const seed = r.key;
      const settledBefore = (k: string) =>
        recs
          .slice(0, j)
          .some(
            (y) => (y.r.k === 'acked' || y.r.k === 'judged') && y.r.key === k,
          );
      const parked = [
        ...(seedRec.get(seed)?.carried ?? []),
        ...recs
          .slice(at + 1, j)
          .flatMap((y) => (y.r.k === 'write' ? [writeKey(y.r.w)] : [])),
      ].filter((k) => !settledBefore(k));
      const d = recs.findIndex((y, i) => i > j && y.r.k === 'adopted');
      const windowWrites = recs
        .slice(j + 1, d < 0 ? recs.length : d)
        .flatMap((y) => (y.r.k === 'write' ? [writeKey(y.r.w)] : []));
      if (windowWrites.length) p.reached.add('parking:window');
      for (const k of [...parked, ...windowWrites]) {
        const sent = sends.find(
          (s) =>
            writeKey(s.env) === k &&
            (windowWrites.includes(k) || s.at >= x.step),
        );
        if (sent)
          fail(
            p,
            'lostSeedParking',
            `${k}, parked behind the lost seed ${seed}, handed to connection ${sent.conn} at step ${sent.at}`,
          );
      }
      if (d < 0) continue;
      const dx = recs[d];
      const db = seg.find((y) => y.recs.includes(dx.r)) as Landed<Rec>;
      const msg = welcomeFor(w, db, dx.r as Rec & { k: 'adopted' });
      const groupSeed = recs.find((y) => y.grp === dx.grp && y.r.k === 'seed')
        ?.r as (Rec & { k: 'seed' }) | undefined;
      const empty = msg ? msg.empty : !!groupSeed;
      const contested = nonEmptySnapshotIn(x.boot, at + 1, j);
      for (const k of [...parked, ...windowWrites]) {
        const end = firstEnd(k, j + 1);
        const inGroup = end?.grp === dx.grp;
        const atLoss =
          contested &&
          end?.grp === x.grp &&
          end.r.k === 'judged' &&
          end.r.verdict === 'discarded' &&
          !windowWrites.includes(k);
        if (atLoss) {
          if (
            !w.app.listed.some((e) => e.key === k && e.verdict === 'discarded')
          )
            fail(
              p,
              'lostSeedParking',
              `${k}, parked behind ${seed}, judged discarded at the loss and never listed`,
            );
          else p.reached.add('parking:contestedDiscarded');
          continue;
        }
        if (empty) {
          if (inGroup && end?.r.k === 'judged')
            fail(
              p,
              'lostSeedParking',
              `${k}, parked behind ${seed}, judged ${end.r.verdict} at the empty install that decides it`,
            );
          else if (!groupSeed?.carried.includes(k))
            fail(
              p,
              'lostSeedParking',
              `${k}, parked behind ${seed}, not carried by the seed minted at the empty install that decides it`,
            );
          else p.reached.add('parking:carried');
          continue;
        }
        if (end?.r.k === 'acked' && inGroup) continue;
        if (
          !end ||
          !inGroup ||
          end.r.k !== 'judged' ||
          end.r.verdict !== 'discarded'
        ) {
          fail(
            p,
            'lostSeedParking',
            `${k}, parked behind ${seed}, ends ${end ? `${end.r.k}${end.r.k === 'judged' ? ` ${end.r.verdict}` : ''} in group ${end.grp}` : 'unsettled'}, not judged discarded by the install that decides it (group ${dx.grp})`,
          );
          continue;
        }
        if (!w.app.listed.some((e) => e.key === k && e.verdict === 'discarded'))
          fail(
            p,
            'lostSeedParking',
            `${k}, parked behind ${seed}, judged discarded and never listed`,
          );
        else
          p.reached.add(
            windowWrites.includes(k)
              ? 'parking:windowDiscarded'
              : 'parking:parkedDiscarded',
          );
      }
      if (empty) continue;
      // (3) the writes after the deciding install, up to the next seed
      const next = recs.findIndex(
        (y, i) => i > d && y.r.k === 'write' && !!y.r.w.seed,
      );
      for (const y of recs.slice(d + 1, next < 0 ? recs.length : next)) {
        if (y.r.k !== 'write') continue;
        const xw = y.r.w;
        const k = writeKey(xw);
        const i = recs.indexOf(y);
        // a write a later seed carries has that seed's fate
        if (carriedFrom(k, i + 1)) continue;
        const end = firstEnd(k, i + 1);
        if (end?.r.k === 'judged' && end.r.verdict === 'discarded') {
          const a = recs.find((z) => z.grp === end.grp && z.r.k === 'adopted')
            ?.r as (Rec & { k: 'adopted' }) | undefined;
          const ineligible =
            !!a &&
            xw.inst !== '' &&
            (xw.lineage !== a.gen.lineage || xw.index < a.gen.replayBase);
          if (!ineligible)
            fail(
              p,
              'lostSeedParking',
              `${k}, recorded after ${seed}'s deciding install, judged discarded ${a ? `at an install of ${a.gen.lineage}#${a.gen.index} it may continue in` : 'outside an install'}`,
            );
          else p.reached.add('parking:afterDiscardedIneligible');
        }
        if (SETTLED.has(p) && !!seg.length && last.includes(seg[0]) && !end)
          fail(
            p,
            'lostSeedParking',
            `${k}, recorded after ${seed}'s deciding install, still pending in a run that settled`,
          );
        if (end) p.reached.add('parking:afterSettled');
      }
    }
  }
};

// a refused or discarded own write rejects the waiters pending when its `judged` record lands, `refused`, before
// anything resolves them, and no waiter opened after that landing. Read
// from the steps the stored batches of each boot landed at, the step each waiter was first seen at (its `wait` act)
// and its outcome; an ending that came first keeps its own reason
type WaiterSeen = { open: number; settled: number | null; text: string };
const WAITERS_SEEN = new WeakMap<Probe, Map<object, WaiterSeen>>();
const ENDED_TEXTS = new Set([
  'rejected:storage',
  'rejected:cleared',
  'rejected:outdated',
]);
function refusalLandings(w: World, b: number): number[] {
  const out: number[] = [];
  for (const st of w.journals())
    for (const x of st.history)
      if (
        x.boot === b &&
        x.recs.some((r) => r.k === 'judged' && isUnstored(r.verdict))
      )
        out.push(x.step);
  return out.sort((a, z) => a - z);
}
const refusedWaiters: Check = (p) => {
  const w = p.w;
  const seen = WAITERS_SEEN.get(p) ?? new Map<object, WaiterSeen>();
  WAITERS_SEEN.set(p, seen);
  const last = w.acts[w.acts.length - 1];
  for (const x of w.waiters) {
    const s = seen.get(x) ?? { open: w.step, settled: null, text: 'pending' };
    seen.set(x, s);
    const now = settledText(x);
    if (s.settled === null && now !== 'pending') {
      s.settled = w.step;
      s.text = now;
    }
    const lands = refusalLandings(w, x.boot);
    const first = lands.find((l) => l > s.open);
    if (s.text === 'rejected:refused') {
      if (first === undefined || first > (s.settled as number))
        fail(
          p,
          'waiterRefused',
          `a waiter of boot ${x.boot} opened at step ${s.open} rejected refused at step ${s.settled}, with no refusal stored in between`,
        );
      else p.reached.add('waiterRefused');
      continue;
    }
    if (first === undefined) continue;
    if (s.settled !== null && s.settled >= first && !ENDED_TEXTS.has(s.text))
      fail(
        p,
        'waiterRefused',
        `a waiter of boot ${x.boot} opened at step ${s.open} was pending when a refusal was stored at step ${first}, then settled ${s.text}`,
      );
    if (
      s.settled === null &&
      x.boot === w.boot &&
      last?.t === 'release' &&
      w.client.phase === 'running'
    )
      fail(
        p,
        'waiterRefused',
        `a waiter of boot ${x.boot} opened at step ${s.open} still pending after a refusal was stored at step ${first}`,
      );
  }
};

// after a clear the conflict list is empty at once, as `unstored` is: from the clear's own
// step the client lists no conflict, and the boot's last notice after its next release names none
const conflictsCleared: Check = (p) => {
  const w = p.w;
  const c = w.client;
  if (!c.journal?.closed) return;
  const listed = c.conflicts();
  if (listed.length)
    fail(
      p,
      'conflictsCleared',
      `boot ${w.boot} lists the conflicts ${listed.join()} after its clear`,
    );
  const notices = w.app.notices.filter((n) => n.boot === w.boot);
  if (!notices.some((n) => n.list.length)) return;
  p.reached.add('conflicts:cleared');
  const last = w.acts[w.acts.length - 1];
  if (
    last?.t === 'release' &&
    c.ended === 'cleared' &&
    notices[notices.length - 1].list.length
  )
    fail(
      p,
      'conflictsCleared',
      `boot ${w.boot}'s last notice after its clear names ${notices[notices.length - 1].list.join()}`,
    );
};
// an entry of `unstored` is never listed for a write whose effect an admitted seed carried: once a
// stored seed record names a refused write among what it carries and that seed's `acked` is stored, the list shows no
// entry for it, in that boot or any later one (read from the stored records and what the list showed)
const seedSubsumesUnstored: Check = (p) => {
  const w = p.w;
  const recs = live(w);
  const carried = new Map<string, string[]>();
  const acked = new Set<string>();
  for (const r of recs) {
    if (r.k === 'seed') carried.set(r.key, [...r.conflicts]);
    if (r.k === 'acked') acked.add(r.key);
  }
  const covered = new Set(
    [...carried].flatMap(([k, cs]) => (acked.has(k) ? cs : [])),
  );
  for (const e of w.app.showing(w.boot)) {
    if (!isUnstored(e.verdict)) continue;
    if (covered.has(e.key))
      fail(
        p,
        'seedSubsumesUnstored',
        `${e.key} listed ${e.verdict} after the admitted seed that carried it was acknowledged`,
      );
  }
  for (const k of covered)
    if (
      recs.some((r) => r.k === 'judged' && r.key === k && isUnstored(r.verdict))
    )
      p.reached.add('seed:subsumedUnstored');
};
// the clearing laws, at every step of the current boot after its first clear made before any ending. `clearEnding`: the
// session's ending (its public `ended`) is the wipe's step, never earlier, unless a storage failure or `close()` comes
// first; its reason is that of the first of the three, and it never changes; the connection held at the call is up
// until then unless the environment lost it (a drop, a relay crash, a new lineage, an eviction), and closed at it.
// `clearingQuiet`, from the call to that step: no connection opened, no notice or status told, no write submitted to
// the journal (lint for this model: its journal is closed at the call), and no arriving frame applied (the view, the
// sequence knowledge, the known dots, the installation and the debt unchanged since the call: the one reading of the
// client's state here, since a frame not applied has no output). What is handed over from the call on is
// `closedAfterClear`; what a waiter is told is `ackedApi` and `firstEnding`
const LOSS_ACTS = new Set(['drop', 'relayCrash', 'lineage', 'evict']);
const AT_CALL = new WeakMap<Probe, Map<number, { conns: number }>>();
// `clearEnding`'s clause for `close()`, over every boot and read from the storage's own stamps:
// after a `close()` made while its clear waited behind the batch in flight, that boot's journal never stores a wipe,
// and every batch of it that reached storage after the close (it landed, or it was put at a crash) is held by storage
// until another boot wipes. A fresh boot that then finds the write pending is reach (`clear:pendingAfterClose`)
function clearCloseLaw(p: Probe): void {
  const w = p.w;
  const st = w.storage;
  const wipedAt = st.wipedAt ?? [];
  const wipedBy = st.wipedBy ?? [];
  for (let b = 1; b <= w.boot; b++) {
    const call = clearCallAt(w, b);
    if (call > w.step) continue;
    const closeAt = bootInfo(w, b).steps.find(
      (x) => x.a.t === 'close' && x.step > call,
    )?.step;
    if (closeAt === undefined) continue;
    const ownWipes = wipedAt.filter((x, i) => wipedBy[i] === b);
    if (ownWipes.some((x) => x < closeAt)) continue;
    if (ownWipes.length)
      fail(
        p,
        'clearEnding',
        `boot ${b} stored a wipe at step ${ownWipes[0]} after its close at ${closeAt}`,
      );
    const other =
      wipedAt.find((x, i) => wipedBy[i] !== b && x > closeAt) ?? Infinity;
    const after = st.history.filter((h) => h.boot === b && h.step >= closeAt);
    for (const h of after) {
      if (w.step >= other) break;
      const kept =
        st.batches.some((x) => x.seq === h.seq) ||
        (!!st.snap &&
          st.snap.upTo >= h.seq &&
          !st.clears.some((x) => x > h.seq));
      if (!kept)
        fail(
          p,
          'clearEnding',
          `boot ${b}'s batch ${h.seq}, stored at ${h.step} after its close at ${closeAt}, is gone at step ${w.step}`,
        );
      if (w.acts[h.step - 1]?.t === 'land')
        p.reached.add('clear:closedThenLanded');
    }
    if (w.boot > b && after.length && w.step < other) {
      const fresh = new ToyJournal(st, clientFold(w.cfg), {
        boot: 0,
        step: () => w.step,
      }).durableState;
      const writes = after.flatMap((h) =>
        h.recs.flatMap((r) => (r.k === 'write' ? [writeKey(r.w)] : [])),
      );
      if (writes.some((k) => isPending(fresh, k)))
        p.reached.add('clear:pendingAfterClose');
    }
  }
}
const clearingLaws: Check = (p) => {
  clearCloseLaw(p);
  const w = p.w;
  const c = w.client;
  const b = w.boot;
  const j = c.journal;
  const call = clearCallAt(w, b);
  if (!j || call > w.step) return;
  if (outdatedAt(w, b) < call || (j.failedAt ?? Infinity) < call) return;
  const s = w.step;
  const mine = w.relay.everConns.filter((x) => w.connBoot.get(x.id) === b);
  const memo = AT_CALL.get(p) ?? new Map();
  AT_CALL.set(p, memo);
  if (!memo.has(b)) memo.set(b, { conns: mine.length });
  const at = memo.get(b) as { conns: number };
  const wipe = (j.storage.wipedAt ?? []).find((x) => x >= call) ?? Infinity;
  const failed = j.failedAt ?? Infinity;
  const closeAt =
    bootInfo(w, b).steps.find((x) => x.a.t === 'close' && x.step >= call)
      ?.step ?? Infinity;
  const end = Math.min(wipe, failed, closeAt);
  const want = end === wipe ? 'cleared' : end === failed ? 'storage' : 'closed';
  if (wipe > call) p.reached.add('clear:inflight');
  const held = mine[at.conns - 1];
  const heldAtCall = !!held && (held.closedAt ?? Infinity) >= call;
  if (s < end) {
    if (c.ended)
      fail(
        p,
        'clearEnding',
        `boot ${b} ended ${c.ended} while clearing (called at ${call})`,
      );
    if (
      heldAtCall &&
      !held.up &&
      !LOSS_ACTS.has(w.acts[(held.closedAt as number) - 1]?.t)
    )
      fail(
        p,
        'clearEnding',
        `boot ${b}'s connection closed at ${held.closedAt} while clearing`,
      );
    if (mine.length !== at.conns)
      fail(p, 'clearingQuiet', `boot ${b} opened a connection while clearing`);
  } else {
    if (c.ended !== want)
      fail(
        p,
        'clearEnding',
        `boot ${b} is ${c.ended} at step ${s}; its clear ended ${want} at ${end}`,
      );
    if (heldAtCall && (held.up || (held.closedAt as number) > end))
      fail(
        p,
        'clearEnding',
        `boot ${b}'s connection still up after its ending at ${end}`,
      );
    if (end > call) p.reached.add(`clear:ended:${want}`);
  }
  const applied = w.applied.find(
    (x) => x.boot === b && x.step >= call && x.step < end,
  );
  if (applied)
    fail(
      p,
      'clearingQuiet',
      `boot ${b} applied a ${applied.t} frame at step ${applied.step} while clearing`,
    );
  const told = [...w.app.notices, ...w.app.statuses].filter(
    (n) => n.boot === b && n.step >= call && n.step < Math.min(end, s + 1),
  );
  if (told.length)
    fail(
      p,
      'clearingQuiet',
      `boot ${b} told the application at step ${told[0].step} while clearing`,
    );
  const taken = (j.storage.submitted ?? []).filter(
    (x) => x.boot === b && x.r.k === 'write' && x.step >= call && x.step < end,
  );
  if (taken.length)
    fail(
      p,
      'clearingQuiet',
      `boot ${b} took a write at step ${taken[0].step} while clearing`,
    );
  const inWindow = (x: number) => x > call && x < end && x <= s;
  if (mine.some((x) => x.log.some((y) => 'down' in y && inWindow(y.step))))
    p.reached.add('clear:frameWhileClearing');
  if (heldAtCall && !held.up && inWindow(held.closedAt as number))
    p.reached.add('clear:lostWhileClearing');
};
const EACH: Check[] = [
  originRules,
  floorsAtMint,
  mintContext,
  oneOutcome,
  requestsKept,
  adoptedMatches,
  welcomeTruth,
  ...SEND_CHECKS,
  recovery,
  verdictTruth,
  barJudged,
  unstoredLaws,
  conflictsState,
  conflictOrder,
  conflictsCleared,
  seedSubsumesUnstored,
  ackedApi,
  refusedWaiters,
  readiness,
  refusedState,
  helloSince,
  helloOrigin,
  oneHelloOutstanding,
  generationDropDebt,
  versionsOnce,
  heldGroup,
  leftAlone,
  duplicateAcks,
  seedLaws,
  contentLaws,
  outdatedLaws,
  seedVersion,
  firstEnding,
  clearingLaws,
  schemaDurable,
  ordinarySchema,
  relayEpochLaws,
  compactForm,
];
const END: Check[] = [
  unstoredClosed,
  nothingLost,
  waitersSettle,
  lostSeedParking,
  supersedesHeld,
];
END.forEach((c) => ENDS.add(c));
const ALL: Check[] = [...EACH, ...END];

const REACH = [
  'admissionLost',
  'admittedAfterReboot',
  'answered:discard',
  'answered:reauthor',
  'cleared',
  'compacted',
  'conflictAnnounced',
  'conflicts:several',
  'crashWhileReading',
  'floorApplied',
  'heldEdits',
  'highWaterFromSnapshot',
  'hookWrote',
  'installAcked',
  'installJudged',
  'judgedBeforeInstall:citation',
  'judgedBeforeInstall:compacting',
  'judgedBeforeInstall:epoch-bump',
  'judgedBeforeInstall:order',
  'citesJudgedAtInstall',
  'judged:citation',
  'judged:epoch-bump',
  'judged:uncovered',
  'judged:discarded',
  'newLineage',
  'newLineageAfterBump',
  'obligationCompacted',
  'originContinued',
  'out:admitted',
  'out:citation',
  'out:compacting',
  'out:epoch-bump',
  'out:generation',
  'out:order',
  'owedSnapshot',
  'ready',
  'readyButUnpressed',
  'rebootChecked',
  'refusedInStore',
  'notReadyOnlyOwed',
  'replayedIntoNewer',
  'replayedSent',
  'replayedBehindContinuing',
  'releaseBeforeRecord:compacting',
  'releaseBeforeRecord:discarded',
  'releaseBeforeRecord:order',
  'listed:compacting',
  'listed:discarded',
  'listed:order',
  // an entry listed by two boots, a dismissal submitted, one lost to a crash and listed again by a later
  // boot, a clear while entries were listed
  'unstored:acrossReboot',
  'unstored:dismissed',
  'unstored:dismissLost',
  'unstored:cleared',
  'twoConnections',
  'installOverUnanswered',
  'reinstallOverHanded',
  'sentWhileOwed',
  'welcome:snapshot',
  'welcome:delta',
  'welcome:up-to-date',
  'snapshotLeftDebt',
  'helloNamesState',
  'helloOriginChecked',
  'adoptionFromSnapshot',
  'mintFrom:snapshot',
  'mintFrom:delta',
  'mintFrom:peer',
  'mintFrom:own',
  'heldCitesChecked',
  'verdictFromAnswer:order',
  'verdictFromAnswer:compacting',
  'verdictFromAnswer:citation',
  'verdictFromAnswer:epoch-bump',
  'generationDrop:held',
  'generationDrop:older',
  'debtRaisedWhileOwed',
  'answerLeftDebt',
  'precheckReadsDelta',
  'oldLineageSettledIgnored',
  'coveredInHole',
  'barredByVersion',
  'barredByCut',
  'compactedAckedFloor',
  'heldBumpChecked',
  'heldSchemaChecked',
  'waitBeforeAnswerLands',
  'waiterBeforeRead',
  'unacked:beforeRead',
  'noneUnackedAfterClear',
  'unacked',
  'unacked:held',
  'unacked:unsaved',
  'unacked:afterFailure',
  'acked',
  'ackedBeforeWelcome',
  'noneUnackedBeforeWelcome',
  'unboundWrite',
  'uncoveredBehindPending',
  'unreadable',
  'waiter:pending',
  'waiter:rejected:cleared',
  'waiter:rejected:conflict',
  'waiter:rejected:storage',
  'waiter:resolved',
  // room creation: every fate, what a seed carries, and the stated schedules that involve a seed
  'emptyWelcome:snapshot',
  'seed:minted',
  'seed:afterReboot',
  'seed:carriesTail',
  'seed:carriesRefusal',
  'seed:carriesConflict',
  'seed:dependent',
  'seed:dependentSent',
  'seed:conflictHidden',
  'seed:admissionLost',
  'seed:acked:echo',
  'seed:acked:receipts',
  'seed:acked:newer',
  'seed:carriedAcked',
  'seed:subsumed',
  'seed:seeded',
  'seed:fenced',
  'seed:superseded',
  'seed:stillPending',
  'seed:contested',
  'seed:carriedDiscarded',
  'seed:dependentDiscarded',
  'S7',
  'S9',
  'S10',
  'S11',
  'S12',
  'S14',
  // writes parked after a seed's loss, carried by the next seed or discarded by a welcome that is
  // not empty; a carried conflict hidden from the seed's submission, and an answer to it then ignored
  'seed:parkedWhileEmpty',
  'seed:parkedCarried',
  'seed:parkedDiscarded',
  'seed:conflictHiddenUnlanded',
  'seed:answerToHidden',
  // a seed the host refused stays pending and is handed over again after the next welcome; the content
  // oracle sees an admitted seed put content into the room, holding a conflict's content
  'seed:hostRefused',
  'seed:hostRefusedResent',
  'content:seedDelivers',
  'content:seedHoldsConflict',
  // what a seed lost to 'seeded' carried, decided by the next snapshot that is not empty, at the loss
  // after such a snapshot (contested), or carried by the next seed after an empty welcome; each also where the loss,
  // or the seed, came from an earlier boot
  'seed:lostThenSnapshot',
  'seed:lostThenSnapshot:reboot',
  'seed:snapshotThenLost',
  'seed:snapshotThenLost:reboot',
  'seed:lostThenEmpty',
  'seed:lostThenEmpty:reboot',
  // a conflict answered discard() while no seed held its content (it may enter a later seed's room);
  // contested, then superseded, with carried conflicts that are offered there
  'content:discardUnheld',
  'seed:contestedSupersededConflict',
  // a reboot of an outdated client ends the same way, an upgraded boot's seed is admitted, a waiter rejects
  // `outdated` (a seed dropped `schema` is reached only in DEFENSE)
  'seed:outdatedReboot',
  'seed:outdatedUpgraded',
  'seed:supersededAcrossVersions',
  'waiter:rejected:outdated',
  // the first ending stands: a waiter rejected after an ended boot met a second ending
  'ending:second',
  // a boot older than the room is rejected at its hello and ends as outdated
  'hello:outdated',
  // a member older than the room takes a welcome above its version (a migration cut's) and ends as
  // outdated before installing it
  'welcome:outdated',
  // laws E1 and E7 at the relay: an own admission replaced its own sibling above epoch 0; a held
  // edit after a reboot did so in the generation held after a cut, and after a compaction dropped the acknowledgement
  // that gave the epoch (the floors round); a plain write where the host does not let the clients bump, at a path a
  // peer bump raised; a refusal excused by the first exception
  'E1:replacedAbove0',
  'E1:heldAfterCut',
  'E1:heldAfterCutCompacted',
  'E7:plainNoBumpPeerRaised',
  'E7.excuse:ownRefused',
  // a write recorded after a seed's loss, discarded with it by the deciding snapshot
  'parkedBehindLostSeed',
  // a cut and an eviction while a seed is pending, and after a seed was lost, each followed by a write E1 or E7 judges
  'E:cutSeedPending',
  'E:evictSeedPending',
  'E:cutSeedLost',
  'E:evictSeedLost',
];
// the client's handling of an ordinary write dropped `schema`, reached only where the relay drops one, and of a seed
// dropped `schema` (carrying what it carried), reached only where welcomes carry no version (a defense)
const DEFENSE_REACH = [
  'judgedBeforeInstall:schema',
  'releaseBeforeRecord:schema',
  'listed:schema',
  'verdictFromAnswer:schema',
  'seed:outdated',
  'seed:outdatedCarries',
  // through a faithful relay no envelope is dropped `schema` while its boot still takes answers (a seed's
  // drop is queued behind the migration cut's welcome); the keepsDisplaced sweep reaches one on a kept connection
  'out:schema',
];

// a connection kept across an upgrade, read off the trace: the relay took an envelope from a connection of some boot
// after a later crash that upgraded the client
function keptAcrossUpgrade(w: World): boolean {
  const upgrades: [number, number][] = [];
  let b = 1;
  w.acts.forEach((a, i) => {
    if (a.t !== 'crash') return;
    if (a.upgrade) upgrades.push([i + 1, b]);
    b++;
  });
  return w.relay.received.some((x) => {
    const from = w.connBoot.get(x.conn) ?? 0;
    return upgrades.some(([at, crashed]) => from <= crashed && x.step > at);
  });
}
// the laws a flagged configuration without displacement, or without one origin per journal, may break; in a
// run that kept a connection across an upgrade the two content laws as well
const DISPLACEMENT_LAWS = ['terminalStays', 'verdictTruth'];
const UPGRADE_KEPT_LAWS = ['contentDiscarded', 'contentOnce'];
const mayBreakFlagged = (w: World): string[] =>
  keptAcrossUpgrade(w)
    ? [...DISPLACEMENT_LAWS, ...UPGRADE_KEPT_LAWS]
    : DISPLACEMENT_LAWS;
const outsideFlagged = (w: World, laws: Iterable<string>): string[] =>
  [...laws].filter((l) => !mayBreakFlagged(w).includes(l));
// a flagged sweep: every law a run breaks outside what that run may break, and the reach (with
// `conn:keptAcrossUpgrade` for a run whose trace kept a connection across an upgrade)
function flaggedSweep(
  cfg: Cfg,
  checks: Check[],
): { outside: string[]; reached: Set<string>; counts: Map<string, number> } {
  const outside: string[] = [];
  function* marked() {
    for (const p of probes(cfg, checks, 150, 6)) {
      if (keptAcrossUpgrade(p.w)) p.reached.add('conn:keptAcrossUpgrade');
      for (const l of outsideFlagged(p.w, p.broken.keys()))
        if (outside.length < 10)
          outside.push(`${l}: ${p.broken.get(l)} [${p.label}]`);
      yield p;
    }
  }
  const s = collect(marked());
  return { outside, reached: s.reached, counts: s.counts };
}

describe('MODEL journaled client: every law over random schedules', () => {
  // writes (bumped, schema-failing), releases, appends that land or fail, relay steps, durability, releases and
  // crashes, deliveries, peer writes, replay and discard cuts, new lineages, drops, reconnects, answers, waits,
  // presses, compactions (some failing, some without prune), clears, crashes that keep or lose the in-flight
  // batch and keep or close the old connection, loads, unreadable reads, hooks that throw or write
  it('every property holds with one origin per journal, and the generator reaches every listed behavior', () => {
    const s = sweep({}, [...ALL, shapes]);
    expect(s.examples).toEqual([]);
    expect(REACH.filter((x) => !s.reached.has(x))).toEqual([]);
  }, 1800000);
  // DEFENSE, outside the rules: a relay that drops an ordinary write `schema` (a faithful relay never
  // does). The client's handling of that drop stays as a defense: every property holds and it is reached
  it('when the relay drops an ordinary write schema (a defense) every property holds, and the client handling of that drop is reached', () => {
    const s = sweep(DEFENSE, [...ALL, shapes]);
    expect(s.examples).toEqual([]);
    expect(DEFENSE_REACH.filter((x) => !s.reached.has(x))).toEqual([]);
  }, 1800000);
  // a reboot under a new origin does not displace the old origin's connection, so a crashed boot's buffered copy may
  // be admitted after the reboot's copy was judged: only the two laws that rest on one origin per journal may break
  // (the schedule that breaks both is pinned), and the two content laws in a run that kept a connection across an
  // upgrade
  it('with a fresh origin per boot every property holds except the terminal and verdict laws, and the content laws only where a connection was kept across an upgrade', () => {
    const s = flaggedSweep({ freshOriginPerBoot: true }, ALL);
    expect(s.outside).toEqual([]);
  }, 1800000);
  // with displacement a write is handed over again only where its earlier copy cannot be admitted, so a duplicate
  // answer needs a relay that keeps a displaced connection; without displacement a crashed boot's buffered copy may
  // be admitted after the reboot's copy was judged, so the two laws that rest on displacement may break (the
  // schedule that breaks both is pinned); where the trace kept a connection across an upgrade an old seed's copy may
  // be admitted after an upgraded boot superseded it in the same instance, so the two content laws may break too
  // (review r5's T07c, pinned); the sweep reaches such a run
  it('when the relay keeps a displaced connection every property holds except the terminal and verdict laws, and the content laws only where a connection was kept across an upgrade; a duplicate answer, a connection kept across an upgrade and an old seed copy taken after an upgraded seed raised the room are reached', () => {
    const s = flaggedSweep({ relayKeepsDisplaced: true }, [...ALL, shapes]);
    expect(s.outside).toEqual([]);
    expect(s.reached.has('out:duplicate')).toBe(true);
    expect(s.reached.has('conn:keptAcrossUpgrade')).toBe(true);
    expect(s.reached.has('seed:staleCopyAfterRaise')).toBe(true);
  }, 1800000);
});

const KILLS: [string, Cfg, string][] = [
  [
    'a later ending overwrites the first (the first ending stands): a waiter rejects for the later reason',
    { mutant: 'laterEndingOverwrites' },
    'firstEnding',
  ],
  [
    'a seed dropped schema judged by the old path: what it carried is discarded and reported, where welcomes carry no version (a defense)',
    { ...DEFENSE, mutant: 'seedSchemaJudged' },
    'outdatedSilent',
  ],
  [
    'a seed dropped schema does not end the session: it is held and seeds again (the loop), where welcomes carry no version (a defense)',
    { ...DEFENSE, mutant: 'outdatedNotEnded' },
    'outdatedSendsNothing',
  ],
  [
    'a seed dropped schema ends the session, but what it carried is judged and reported, where welcomes carry no version (a defense)',
    { ...DEFENSE, mutant: 'outdatedReports' },
    'outdatedSilent',
  ],
  [
    'a stored seed stamped with the sending boot version and sent again by an upgraded boot (the old reading)',
    { mutant: 'seedRestampedAtHandoff' },
    'seedVersion',
  ],
  [
    'a seed dropped schema ends the session, but the boot stays connected and hands over again',
    { mutant: 'outdatedKeepsSending' },
    'outdatedSendsNothing',
  ],
  [
    'a welcome above the boot version installed, as today',
    { mutant: 'newerWelcomeInstalled' },
    'newerWelcome',
  ],
  [
    'a dismissal recorded in a session that has ended',
    { mutant: 'dismissRecordedWhenEnded' },
    'dismissRecorded',
  ],
  [
    'a seed the host refuses judged refused (the old rule): what it carried is reported discarded and enters the room',
    { mutant: 'hostRefusedSeedRefused' },
    'contentDiscarded',
  ],
  [
    'a seed the host refuses handed over again at once, before any welcome',
    { mutant: 'hostRefusedSeedResentAtOnce' },
    'handoffOnce',
  ],
  [
    // every seed minted at or after an empty install inherits what its predecessor carried, so the
    // variant changes no outcome any more, only the refused set the wire says is in the store. No delivered output can
    // kill it: the install reads the refused set before clearing it and every later seed inherits through the seed
    // lists, so sends, reports, notices and stored records are the same; `refusedInStore` reads the model's own set
    'an empty snapshot that removes the refused effects from the store',
    { mutant: 'emptySnapshotRemovesRefused' },
    'refusedInStore',
  ],
  [
    'a relay that answers a schema drop or a hello schema reject at once, before the version it was judged against is durable',
    { mutant: 'relaySchemaAtOnce' },
    'schemaDurable',
  ],
  [
    'a relay that evicts a room with no members that is not empty',
    { mutant: 'relayEvictsNonEmpty' },
    'seedRelay',
  ],
  [
    'a relay that tests a seed for emptiness before the duplicate step, caught in the sweep that keeps displaced connections',
    { mutant: 'relaySeededBeforeDuplicate', relayKeepsDisplaced: true },
    'seedRelay',
  ],
  [
    'an envelope sent before its record is stored',
    { mutant: 'sendBeforeDurable' },
    'outputCommit',
  ],
  [
    'the acknowledgement API that ignores a submitted write that has not landed',
    { mutant: 'ackedIgnoresUnlanded' },
    'ackedApi',
  ],
  [
    'sends that do not wait for the install group',
    { mutant: 'sendsIgnoreInstallGroup' },
    'outputCommit',
  ],
  [
    'a direct send when live',
    { mutant: 'directSendWhenLive' },
    'connectionOrder',
  ],
  ['a hook write sent at once', { mutant: 'hookWriteDirect' }, 'mintOrder'],
  // reports are state
  [
    'an entry listed before its judgement is stored',
    { mutant: 'listedBeforeDurable' },
    'outputCommit',
  ],
  ...(
    [
      ['discarded', 'listedEarlyDiscarded'],
      ['schema', 'listedEarlySchema'],
      ['order', 'listedEarlyOrder'],
      ['compacting', 'listedEarlyCompacting'],
    ] as const
  ).map(([kind, mutant]): [string, Cfg, string] => [
    `a ${kind} entry listed before its judgement is stored${kind === 'schema' ? ', where the relay drops an ordinary write schema (a defense)' : ''}`,
    kind === 'schema' ? { ...DEFENSE, mutant } : { mutant },
    'outputCommit',
  ]),
  [
    'a dismissed entry still listed in the same boot until its reported lands',
    { mutant: 'dismissKeepsListed' },
    'unstoredExact',
  ],
  [
    'a dismissal that records nothing',
    { mutant: 'dismissNotRecorded' },
    'dismissRecorded',
  ],
  [
    'a dismissal that records another verdict',
    { mutant: 'dismissWrongVerdict' },
    'dismissRecorded',
  ],
  [
    'an entry listed again after its dismissal is durable',
    { mutant: 'relistAfterDismissal' },
    'unstoredExact',
  ],
  ['a subsumed conflict listed', { mutant: 'subsumedListed' }, 'unstoredExact'],
  [
    'a conflict listed as not stored',
    { mutant: 'conflictListed' },
    'unstoredExact',
  ],
  [
    'a cleared journal still listing',
    { mutant: 'listAfterClear' },
    'closedAfterClear',
  ],
  [
    'only what this boot judged is listed: an entry disappears at a reboot',
    { mutant: 'unstoredNotFolded' },
    'unstoredExact',
  ],
  [
    'the list out of journal order',
    { mutant: 'unstoredOutOfOrder' },
    'unstoredOrder',
  ],
  [
    'a conflict hidden once it was announced',
    { mutant: 'reportedHidesConflict' },
    'conflictsListed',
  ],
  [
    'a conflict listed before its judgement is stored',
    { mutant: 'conflictListedBeforeDurable' },
    'outputCommit',
  ],
  [
    'a conflict never announced',
    { mutant: 'conflictNotAnnounced' },
    'conflictsAnnounced',
  ],
  [
    'an install whose acknowledgements are recorded on the next turn',
    { mutant: 'installSplit' },
    'installWhole',
  ],
  [
    'an install whose judgements are recorded on the next turn',
    { mutant: 'installJudgedNextTurn' },
    'installWhole',
  ],
  [
    'a reauthor whose replacement is recorded on the next turn',
    { mutant: 'reauthorSplit' },
    'answeredNames',
  ],
  [
    'an answer that does not name its replacement',
    { mutant: 'answeredWithoutReplacement' },
    'answeredNames',
  ],
  [
    'held edits recorded in two turns',
    { mutant: 'heldEditsSplit' },
    'heldGroup',
  ],
  [
    'a held edit recorded without its bump',
    { mutant: 'heldBumpLost' },
    'intentKept',
  ],
  [
    'a held edit recorded as passing the schema',
    { mutant: 'heldSchemaLost' },
    'intentKept',
  ],
  [
    'an adoption stored with another replayBase than its welcome',
    { mutant: 'adoptedWrongReplayBase' },
    'adoptedMatches',
  ],
  [
    'a held edit that cites the restored tail',
    { mutant: 'heldSeesRestored' },
    'heldCitesNothingRestored',
  ],
  [
    "an 'order' refusal stored as 'compacting'",
    { mutant: 'orderStoredAsCompacting' },
    'verdictTruth',
  ],
  [
    'held edits minted without the folded floors',
    { mutant: 'heldEditsDeadFloors' },
    'floorsAtMint',
  ],
  [
    'held edits kept concurrent under another origin',
    { mutant: 'heldEditsFreshOrigin' },
    'oneOrigin',
  ],
  [
    'a write minted after a reboot left unbound',
    { mutant: 'rebootMintsUnbound' },
    'unboundOnlyFresh',
  ],
  ['receipts not read at an install', { mutant: 'noReceipts' }, 'installWhole'],
  [
    'receipts read only for a newer generation',
    { mutant: 'receiptsOnlyNewer' },
    'receiptsHonored',
  ],
  [
    'receipts read after eligibility',
    { mutant: 'receiptsAfterEligibility' },
    'installWhole',
  ],
  [
    'a generation drop taken as a verdict',
    { mutant: 'generationDropIsVerdict' },
    'verdictTruth',
  ],
  [
    'floors keep a refused bump',
    { mutant: 'floorsKeepRefusedBump' },
    'durableIsFold',
  ],
  [
    'floors survive a new generation',
    { mutant: 'floorsSurviveNewGeneration' },
    'durableIsFold',
  ],
  [
    'floors cleared when the index changes, not the generation',
    { mutant: 'floorsClearOnIndex' },
    'durableIsFold',
  ],
  [
    'a reboot sends before its welcome',
    { mutant: 'noRebootWelcomeWait' },
    'beforeWelcome',
  ],
  [
    'a judged write stays in the send queue',
    { mutant: 'resendJudged' },
    'terminalStays',
  ],
  ...(
    [
      ['schema', 'resendSchema'],
      ['order', 'resendOrder'],
      ['compacting', 'resendCompacting'],
      ['citation', 'resendCitation'],
      ['epoch-bump', 'resendEpochBump'],
      ['uncovered', 'resendUncovered'],
      ['discarded', 'resendDiscarded'],
    ] as const
  ).map(([kind, mutant]): [string, Cfg, string] => [
    `a write judged ${kind} sent again${kind === 'schema' ? ', where the relay drops an ordinary write schema (a defense)' : ''}`,
    kind === 'schema' ? { ...DEFENSE, mutant } : { mutant },
    'terminalStays',
  ]),
  [
    'versions restart at every boot',
    { mutant: 'clockRestarts' },
    'versionsOnce',
  ],
  [
    'a boot that mints a new origin over a stored one',
    { mutant: 'originNotContinued' },
    'originContinues',
  ],
  ['an answer not recorded', { mutant: 'answerNotRecorded' }, 'admittedOnce'],
  [
    'eligibility without replayBase',
    { mutant: 'ignoreReplayBase' },
    'eligibility',
  ],
  [
    'eligibility without the lineage',
    { mutant: 'ignoreLineage' },
    'eligibility',
  ],
  [
    'eligibility with a strict replayBase',
    { mutant: 'strictReplayBase' },
    'verdictTruth',
  ],
  [
    'a pre-check that ignores own writes continuing ahead',
    { mutant: 'precheckIgnoresPendingAhead' },
    'verdictTruth',
  ],
  [
    'a pre-check that counts an own write judged at the same install',
    { mutant: 'precheckCountsJudgedAhead' },
    'precheckCovered',
  ],
  ['acked() read from memory', { mutant: 'ackedFromMemory' }, 'ackedApi'],
  [
    'acked() true once an answer is submitted, before it is stored',
    { mutant: 'ackedOnAnswerSubmitted' },
    'ackedApi',
  ],
  [
    'acked() true while a conflict is held',
    { mutant: 'ackedIgnoresConflict' },
    'ackedApi',
  ],
  [
    'hasUnacked() read from memory',
    { mutant: 'hasUnackedFromMemory' },
    'hasUnacked',
  ],
  [
    'hasUnacked() ignores held and unsaved edits',
    { mutant: 'hasUnackedIgnoresHeld' },
    'hasUnacked',
  ],
  [
    'acked() false until a welcome is taken',
    { mutant: 'ackedWaitsForWelcome' },
    'ackedApi',
  ],
  [
    'whenAcked() ignores a held conflict',
    { mutant: 'whenAckedIgnoresConflict' },
    'whenAckedRejects',
  ],
  [
    'waiters left pending after a storage failure',
    { mutant: 'storageFailureLeavesWaiters' },
    'whenAckedRejects',
  ],
  [
    'readiness ignores a group in flight',
    { mutant: 'readyIgnoresGroupInFlight' },
    'readiness',
  ],
  [
    'readiness that waits only for the append in flight',
    { mutant: 'readyChecksInflightOnly' },
    'readyNotice',
  ],
  [
    'readiness ignores the press',
    { mutant: 'readyIgnoresPressed' },
    'readiness',
  ],
  [
    'readiness ignores an owed snapshot',
    { mutant: 'readyIgnoresOwedSnapshot' },
    'readiness',
  ],
  [
    'an install of the same instance on the same connection that hands every pending write over again',
    { mutant: 'installClearsSent' },
    'handoffOnce',
  ],
  [
    'a client that hands an envelope to the connection without going through the world',
    { mutant: 'handsAroundWorld' },
    'handedThroughWorld',
  ],
  [
    'sends paused while a snapshot is owed',
    { mutant: 'pauseWhileOwed' },
    'sendsGoOn',
  ],
  [
    'hasUnacked() false before the journal is read',
    { mutant: 'unackedFalseBeforeLoad' },
    'hasUnacked',
  ],
  [
    'hasUnacked() still counting after a clear',
    { mutant: 'unackedAfterClear' },
    'hasUnacked',
  ],
  [
    'a refusal that makes no snapshot owed',
    { mutant: 'refusalOwesNothing' },
    'readiness',
  ],
  [
    // every non-empty snapshot removes the refused effects, so the debt mark changes only readiness
    'a later debt that keeps the first debt mark',
    { mutant: 'debtKeepsFirstMark' },
    'readiness',
  ],
  [
    'refused effects removed by any snapshot, the debt still open',
    { mutant: 'snapshotRemovesRefused' },
    'refusedInStore',
  ],
  [
    'a generation drop for an older instance that raises a debt',
    { mutant: 'olderDropRaisesDebt' },
    'generationDropDebt',
  ],
  [
    'a generation drop for the held instance that raises no debt',
    { mutant: 'heldDropRaisesNoDebt' },
    'generationDropDebt',
  ],
  [
    'an unprompted welcome counted as the answer to the outstanding hello',
    { mutant: 'unpromptedAnswersHello' },
    'oneHelloOutstanding',
  ],
  [
    'a hello for every debt, answered or not',
    { mutant: 'helloPerDebt' },
    'oneHelloOutstanding',
  ],
  [
    'the last answered hello id kept across connections',
    { mutant: 'answeredKeptAcrossConnections' },
    'oneHelloOutstanding',
  ],
  [
    'a debt cleared by any welcome',
    { mutant: 'anyWelcomeClearsDebt' },
    'readiness',
  ],
  [
    'a debt cleared by an unprompted snapshot',
    { mutant: 'unpromptedClearsDebt' },
    'readiness',
  ],
  [
    'a hello that names the held instance while a snapshot is owed',
    { mutant: 'helloNamesStateWhileOwed' },
    'helloSince',
  ],
  [
    'a delta welcome that replaces the evidence instead of adding to it',
    { mutant: 'deltaReplacesEvidence' },
    'verdictTruth',
  ],
  [
    'the evidence of earlier snapshots kept across a snapshot instead of replaced',
    { mutant: 'settledMergedAcrossWelcomes' },
    'verdictTruth',
  ],
  [
    'a pre-check whose settled exemption stops one version short',
    { mutant: 'precheckPrefixExclusive' },
    'verdictTruth',
  ],
  [
    'a waiter rejected for a stored conflict whose answer is submitted but not stored',
    { mutant: 'conflictRejectFromStored' },
    'whenAcked',
  ],
  [
    'a pre-check that reads only the extent, never the settled exemption',
    { mutant: 'precheckIgnoresSettled' },
    'verdictTruth',
  ],
  [
    'a relay whose settled version is the end of the first admitted run (the earlier rule)',
    { mutant: 'relaySettledFirstRun' },
    'welcomeTruth',
  ],
  [
    'a snapshot welcome that carries no bound from the cut and no extent',
    { mutant: 'welcomeOmitsPre' },
    'barJudged',
  ],
  [
    'an install that replays every pending write its receipts do not name (no replay bar)',
    { mutant: 'replayBarOff' },
    'barJudged',
  ],
  [
    'a replay bar on the version alone, not on the bound from the cut',
    { mutant: 'replayBarVersionOnly' },
    'barJudged',
  ],
  [
    'a refusal that makes no snapshot owed, asked for',
    { mutant: 'refusalOwesNothing' },
    'owedAsks',
  ],
  [
    "a refused write's local effect forgotten before a snapshot installs",
    { mutant: 'refusedEffectForgotten' },
    'refusedInStore',
  ],
  [
    'an owed snapshot never asked for',
    { mutant: 'owedNoSnapshot' },
    'owedAsks',
  ],
  [
    'a reboot resumes from an older state',
    { mutant: 'resumeFromOlderState' },
    'recovery',
  ],
  [
    'the version counter is saved apart and lags behind sends',
    { mutant: 'highWaterLags' },
    'oneContent',
  ],
  [
    'a compaction that drops the version high-water',
    { mutant: 'compactDropsHighWater' },
    'loadIsFold',
  ],
  [
    'a compaction that drops an open obligation: the entry disappears without a dismissal',
    { mutant: 'compactDropsObligation' },
    'unstoredExact',
  ],
  [
    'a fresh origin per boot whose versions restart',
    { mutant: 'clockRestarts', freshOriginPerBoot: true },
    'versionsOnce',
  ],
  [
    'a duplicate answer that does not acknowledge the write, when the relay keeps a displaced connection',
    { mutant: 'duplicateIgnored', relayKeepsDisplaced: true },
    'duplicateAcks',
  ],
  [
    'a duplicate answer that does not acknowledge the write, with a fresh origin per boot',
    { mutant: 'duplicateIgnored', freshOriginPerBoot: true },
    'duplicateAcks',
  ],
  [
    'a compaction that writes a wrong replayBase into the adoption it keeps',
    { mutant: 'compactAdoptionReplayBase' },
    'adoptionReadBack',
  ],
  [
    'a hello sent while a snapshot is owed names another origin',
    { mutant: 'debtHelloWrongOrigin' },
    'helloOrigin',
  ],
  [
    'a delta welcome register applied with its epoch bumped',
    { mutant: 'deltaRegEpochBumped' },
    'mintContext',
  ],
  [
    'a delta welcome register applied without its top',
    { mutant: 'deltaRegTopDropped' },
    'mintContext',
  ],
  [
    'the registers of a delta welcome not applied',
    { mutant: 'deltaRegsNotApplied' },
    'mintContext',
  ],
  [
    'no receipts at the client and none at the relay',
    { mutant: 'noReceipts', relayWithoutReceipts: true },
    'verdictTruth',
  ],
  [
    "an empty welcome hands the seed nothing carried (the review's K16)",
    { mutant: 'emptyWelcomeNothingCarried' },
    'seedCarries',
  ],
  [
    'a second seed minted while one of the same instance is pending',
    { mutant: 'seedAgainWhilePending' },
    'seedWhenEmpty',
  ],
  [
    'dependents enter the send queue while their seed is pending',
    { mutant: 'dependentsSentEarly' },
    'seedParks',
  ],
  [
    'carried tail entries are sent while their seed is pending',
    { mutant: 'carriedSent' },
    'seedParks',
  ],
  [
    'a lost seed leaves its dependents pending',
    { mutant: 'seedLossKeepsDependents' },
    'seedGroup',
  ],
  [
    'a seed met by a welcome of another instance that is not empty stays pending',
    { mutant: 'fencedKeepsSeed' },
    'seedAtInstall',
  ],
  [
    'a seed superseded without its judgement',
    { mutant: 'supersededNotJudged' },
    'seedAtInstall',
  ],
  ["a seed's own loss listed", { mutant: 'seedLossListed' }, 'seedListed'],
  [
    'an admitted seed leaves its carried conflicts held',
    { mutant: 'subsumedSkipped' },
    'seedGroup',
  ],
  [
    'a conflict a pending seed carries is offered',
    { mutant: 'carriedConflictOffered' },
    'seedOffered',
  ],
  [
    'a seed minted after a reboot carries the folded conflicts',
    { mutant: 'seedAfterRebootCarriesConflicts' },
    'seedCarries',
  ],
  [
    'a relay that admits a marked seed into a room that is not empty',
    { mutant: 'relaySeedsNonEmpty' },
    'seedRelay',
  ],
  [
    'a relay that answers seeded at once, before the admission that ended emptiness is durable',
    { mutant: 'relaySeededAtOnce' },
    'seedRelay',
  ],
  [
    "a relay whose seed admission does not end the room's emptiness",
    { mutant: 'relaySeedKeepsEmpty' },
    'seedRelay',
  ],
  [
    'a dependent released on the seed echo, before its acked is stored',
    { mutant: 'dependentsBeforeAckStored' },
    'seedParks',
  ],
  [
    'own writes sent into a room known to be empty after a seed was lost',
    { mutant: 'parkedWritesSent' },
    'seedOnlyIntoEmpty',
  ],
  [
    'carried conflicts hidden only once the seed group is stored',
    { mutant: 'conflictsHiddenFromDurable' },
    'seedOffered',
  ],
  [
    'a seed minted after an install of a welcome that is not empty',
    { mutant: 'seedOutsideEmptyInstall' },
    'seedAtEmptyAdoption',
  ],
  [
    "the old rule: what a seed carried is discarded and reported at its 'seeded' drop",
    { mutant: 'seededDiscardsAtDrop' },
    'seedGroup',
  ],
  [
    "a seed lost to 'seeded' offers its carried conflicts before what it carried is decided",
    { mutant: 'lostConflictsOffered' },
    'seedOffered',
  ],
  [
    'an empty room evicted while a member is still connected',
    { mutant: 'relayEvictsWithMembers' },
    'seedRelay',
  ],
  [
    'the old reading: only the answer to the owed hello removes the refused effects, an unprompted snapshot that is not empty does not',
    { mutant: 'onlyDebtAnswerRemovesRefused' },
    'refusedInStore',
  ],
  [
    'contested, then superseded: the superseding seed inherits the carried conflicts the contested snapshot removed and subsumes them (the old rule)',
    { mutant: 'supersededInheritsReplacedConflicts' },
    'contentSubsumed',
  ],
  // a verdict's effect on waiters and the view, and a cleared journal
  [
    'a refused or discarded own write that leaves the waiters pending then to resolve',
    { mutant: 'refusalResolvesWaiters' },
    'waiterRefused',
  ],
  [
    'a refused write and a lost seed dropped from the view at their verdict',
    { mutant: 'refusedLeavesView' },
    'mintContext',
  ],
  [
    'a cleared journal that keeps listing its conflicts',
    { mutant: 'conflictsAfterClear' },
    'conflictsCleared',
  ],
  [
    'a write that cites only the newest sibling at its path',
    { mutant: 'citesNewestOnly' },
    'supersedesHeld',
  ],
  [
    'a seed that is a sibling at every path, cited by the next write there',
    { mutant: 'seedCitedAtPath' },
    'mintContext',
  ],
  [
    'a pending seed a snapshot of a room that is not empty replaced kept in the view',
    { mutant: 'replacedSeedInView' },
    'mintContext',
  ],
  [
    'the press kept across a welcome of another generation',
    { mutant: 'pressKeptAcrossGeneration' },
    'readiness',
  ],
  [
    'an acknowledged seed that subsumes its carried conflicts only',
    { mutant: 'seedSubsumesConflictsOnly' },
    'seedSubsumesUnstored',
  ],
  [
    'acked() false and every waiter rejected after any ending',
    { mutant: 'endingRejectsAll' },
    'ackedApi',
  ],
  [
    'a refused write still in the store applied to the view only while it is the newest own write at its path',
    { mutant: 'onlyNewestRefusedInView' },
    'mintContext',
  ],
  [
    'the press compared with the generation the session installed last, none at a boot',
    { mutant: 'pressComparedWithSession' },
    'readiness',
  ],
  [
    'every boot starting pressed, the old default',
    { mutant: 'pressedAtBoot' },
    'readiness',
  ],
];

// Four changed rules that no schedule of an honest client separates from the model here; each row says why, and where the
// rule is shown needed instead. They are not kill rows. The case below runs each over a few random schedules and the
// openings appended for the changed rules and for thin kills (29 to 32): a row that breaks a law there has become killable
// and moves to KILLS. The reach label `barredHanded` is not listed in REACH for the first row's reason.
const NOT_SEPARATED: [string, Cfg, string][] = [
  [
    'a replay bar that skips a write already handed into the installed instance on this connection',
    { mutant: 'replayBarSkipsHanded' },
    "a connection's frames are taken in order and answered through one queue: a write handed before a hello is answered before that hello's welcome, and one handed after it is its origin's newest version, which no evidence rules out",
  ],
  [
    'a relay with no stamp gate from the cut',
    { mutant: 'relayNoStampGate' },
    'the client bars at every snapshot with the same bound the gate reads, and a cut always brings a snapshot, so an honest client sends nothing at or below it; shown needed by the pin "the replay bar on the stamp" (with the bar on the version alone) and by the broken-clock writer of local-collection-cut.model.spec.ts',
  ],
  [
    'a delta welcome whose envelopes are not added to the evidence',
    { mutant: 'deltaKnownDropped' },
    'the ranges a delta adds are read only by the pre-check of a write bound to an older generation, whose cites are at or below the bound from the cut (the extent answers) or own pending writes (joined when they continue); on the real client the same evidence bounds collection, which this model does not hold',
  ],
  [
    'an own write that adds nothing to the client evidence',
    { mutant: 'ownWriteAddsNoEvidence' },
    'an own write a pre-check can cite through the ranges is in the last snapshot of the boot or joined when it continued; on the real client the same evidence bounds collection: without it session-collection.spec.ts fails ("a superseded value leaves the fold and the register store of every session")',
  ],
];
describe('MODEL journaled client: changed rules an honest client does not separate from the model', () => {
  it.each(NOT_SEPARATED)(
    '%s: breaks no law',
    (_, cfg) => {
      const broken = new Set<string>();
      const note = (p: Probe) => {
        for (const law of p.broken.keys()) broken.add(law);
      };
      for (let s = 1; s <= 20; s++) note(run(cfg, s * 7919, ALL));
      for (const o of [29, 30, 31, 32])
        for (let s = 1; s <= 5; s++)
          note(run(cfg, s * 15485863 + o, ALL, { force: o }));
      expect([...broken]).toEqual([]);
    },
    120000,
  );
});

describe('MODEL journaled client: each neutered rule breaks a named property', () => {
  it.each(KILLS)(
    '%s',
    (_, cfg, law) => {
      let broken = '';
      for (const p of probes(cfg, ALL, 150, 6))
        if (p.broken.has(law)) {
          broken = law;
          break;
        }
      expect(broken).toBe(law);
    },
    900000,
  );
});

// every floors mutant dies at the relay: a floor too low on E1 (a held edit after a reboot,
// or a write before its welcome, replaces the own sibling below its epoch), a floor too high on E7 (a plain write
// lifted above the baseline where the host does not let the clients bump). The count is the runs of the kill sweep
// (the laws at the relay only) that break the law, then the runs of the floors round enumerated (`floorsEnumerated`,
// 384 fixed schedules); together each row is at 20 runs or more, asserted, but for the rows of `FLOOR_THIN`, each
// with its reason. `receiptFlagIgnored` is not here: the write it counts was
// admitted in the lineage and nothing in this model lowers a baseline at a cut, so no floor it raises is above one
const FLOOR_KILLS: [string, Cfg, 'E1' | 'E7', number, number][] = [
  [
    'a mint that ignores the floors',
    { mutant: 'mintIgnoresFloors' },
    'E1',
    60,
    96,
  ],
  [
    'held edits minted without the folded floors',
    { mutant: 'heldEditsDeadFloors' },
    'E1',
    44,
    0,
  ],
  [
    'a refused bump kept as a floor',
    { mutant: 'floorsKeepRefusedBump' },
    'E7',
    354,
    0,
  ],
  [
    'floors that survive a new generation',
    { mutant: 'floorsSurviveNewGeneration' },
    'E7',
    126,
    0,
  ],
  [
    'floors cleared when the index changes, not the generation',
    { mutant: 'floorsClearOnIndex' },
    'E7',
    26,
    0,
  ],
  [
    'a compaction that drops the settled floor',
    { mutant: 'compactDropsSettled' },
    'E1',
    4,
    32,
  ],
  [
    'a compaction that drops the own evidence',
    { mutant: 'compactDropsEvidence' },
    'E1',
    5,
    32,
  ],
  ['no evidence written at an install', { mutant: 'noEvidence' }, 'E1', 7, 48],
  [
    'a receipt acknowledgement that never counts',
    { mutant: 'receiptAckNeverCounts' },
    'E1',
    3,
    24,
  ],
  [
    'a write a seed carries that counts',
    { mutant: 'carriedCounts' },
    'E7',
    97,
    0,
  ],
  [
    'the parking window of a lost seed ending at its judgement',
    { mutant: 'lostSeedWindowSent' },
    'E7',
    1,
    0,
  ],
];

// the rows below 20 runs, each with its reason
const FLOOR_THIN: Record<string, string> = {
  lostSeedWindowSent:
    'E7 is not the law of the parking rule: it sees the window only where a bumped dependent lifts the write and the host forbids a bump; its law is lostSeedParking',
};

describe('MODEL journaled client: each floors mutant dies on a law read at the relay', () => {
  it.each(FLOOR_KILLS)(
    '%s (%#)',
    (_, cfg, law, count, fixed) => {
      let n = 0;
      for (const p of probes(cfg, [relayEpochLaws], 150, 6))
        if (p.broken.has(law)) n++;
      let m = 0;
      for (const p of floorsEnumerated(cfg, [relayEpochLaws]))
        if (p.broken.has(law)) m++;
      expect([n, m]).toEqual([count, fixed]);
      if (!FLOOR_THIN[cfg.mutant as string])
        expect(n + m).toBeGreaterThanOrEqual(20);
    },
    900000,
  );
});

const flush = (w: World) => {
  w.exec({ t: 'land' });
  w.exec({ t: 'release' });
};
// the relay takes every frame, makes every row durable and releases its queue; the client takes everything
function hop(w: World): void {
  const r = w.relay;
  for (let i = 0; i < 400; i++) {
    if (r.hasFrames()) w.exec({ t: 'relay' });
    else if (r.durable < r.rows.length) w.exec({ t: 'persist', n: 99 });
    else if (r.canRelease()) w.exec({ t: 'out' });
    else if (w.conn?.toClient.length) w.exec({ t: 'deliver' });
    else return;
  }
}
// load (and record the origin when the journal is new), connect, take the welcome, store the install
function boot(w: World): void {
  w.exec({ t: 'load' });
  w.exec({ t: 'read' });
  flush(w);
  w.exec({ t: 'connect' });
  hop(w);
  flush(w);
}
const put = (w: World, path: Path = 'p', bump = false) =>
  w.exec({ t: 'write', path, bump, schemaOk: true });
const crash = (w: World, keepConn = false) =>
  w.exec({ t: 'crash', inflightLands: false, keepConn });
const disconnect = (w: World) => w.exec({ t: 'drop' });
const gotBy = (w: World, key: string) =>
  ownReceived(w).filter((r) => writeKey(r.env) === key);
// each time the list showed an entry for a key that it did not show at the boot's previous step, its reason
const reportsOf = (w: World, key: string) =>
  w.app.listed.filter((d) => d.key === key).map((d) => d.verdict);
const storedKinds = (w: World, key: string) =>
  live(w).flatMap((r) => ('key' in r && r.key === key ? [r.k] : []));
// every per-step property once more over the final world, then the end properties
function lawsAfter(w: World): string[] {
  const p = probeOf(w);
  for (const c of ALL) c(p);
  return [...p.broken.keys()].sort();
}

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

// the laws broken at any step of a hand-written schedule, settle included
function watched(
  cfg: Cfg,
  script: (w: World) => void,
): { w: World; laws: string[]; reached: ReadonlySet<string> } {
  const w = new World(cfg);
  const p = probeOf(w);
  w.onStep = () => {
    for (const c of EACH) c(p);
  };
  script(w);
  for (const c of ALL) c(p);
  return { w, laws: [...p.broken.keys()].sort(), reached: p.reached };
}

function compactAfterAck(cfg: Cfg, bump = true): World {
  return watched(cfg, (w) => compactScript(w, bump)).w;
}
const compactLaws = (cfg: Cfg, bump: boolean) =>
  watched(cfg, (w) => compactScript(w, bump)).laws;
function compactScript(w: World, bump: boolean): void {
  boot(w);
  put(w, 'p', bump);
  flush(w);
  hop(w);
  flush(w);
  w.exec({ t: 'compact', fails: false, prune: true });
  crash(w);
  w.exec({ t: 'load' });
  w.exec({ t: 'read' });
  put(w);
  w.settle();
}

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

// an admitted write whose echo was lost; a cut (or none); the install that names it in its receipts
function installNamingAdmitted(cfg: Cfg, cut: boolean): World {
  const w = new World(cfg);
  boot(w);
  put(w);
  flush(w);
  w.exec({ t: 'relay' });
  w.exec({ t: 'persist', n: 9 });
  disconnect(w);
  if (cut) w.exec({ t: 'cut', policy: 'replay' });
  w.exec({ t: 'connect' });
  hop(w);
  w.exec({ t: 'land' });
  crash(w);
  w.settle();
  return w;
}

function hookAtInstall(cfg: Cfg): World {
  const plan: AppPlan = {
    writeOnStatus: (n) => (n === 0 ? { path: 'q', bump: false } : null),
  };
  const w = new World(cfg, plan);
  w.exec({ t: 'load' });
  w.exec({ t: 'read' });
  flush(w);
  put(w);
  put(w);
  flush(w);
  flush(w);
  w.exec({ t: 'connect' });
  hop(w);
  w.settle();
  return w;
}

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

// a write the relay drops `schema` by its flag: only in the labeled defensive environment `DEFENSE`; the drop leaves
// through the queue
const badWrite = (w: World) =>
  w.exec({ t: 'write', path: 'q', bump: false, schemaOk: false });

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

function storageFailure(cfg: Cfg, withWrite: boolean): World {
  const w = new World(cfg);
  boot(w);
  put(w);
  flush(w);
  hop(w);
  if (withWrite) put(w);
  else {
    flush(w);
    disconnect(w);
    w.exec({ t: 'connect' });
    hop(w);
  }
  w.exec({ t: 'release' });
  w.exec({ t: 'fail', landed: false });
  w.exec({ t: 'wait' });
  w.exec({ t: 'release' });
  w.exec({ t: 'connect' });
  hop(w);
  w.exec({ t: 'release' });
  hop(w);
  return w;
}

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

const kinds = (w: World) => w.relay.welcomes.map((x) => x.msg.kind);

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

// one schedule per verdict kind, each ending in a stored verdict of that kind and later chances to send again
const VERDICT_SCRIPTS: [Verdict, (w: World) => void][] = [
  [
    'schema',
    (w) => {
      boot(w);
      badWrite(w);
      w.settle();
    },
  ],
  [
    'compacting',
    (w) => {
      boot(w);
      put(w);
      flush(w);
      w.exec({ t: 'compacting', on: true });
      hop(w);
      w.settle();
    },
  ],
  [
    'order',
    (w) => {
      boot(w);
      put(w, 'p');
      put(w, 'q');
      flush(w);
      flush(w);
      w.exec({ t: 'compacting', on: true });
      w.exec({ t: 'relay' });
      w.exec({ t: 'compacting', on: false });
      w.exec({ t: 'relay' });
      // both answers lost with the connection, no crash: the welcome of the reconnect is a delta and the write is sent
      // again (after a crash the welcome is a snapshot, and the replay bar judges the write uncovered instead)
      disconnect(w);
      w.settle();
    },
  ],
  [
    'epoch-bump',
    (w) => {
      boot(w);
      // a bump where the host's policy does not let the client bump
      w.exec({ t: 'policy', path: 'p', bump: false });
      put(w, 'p', true);
      w.exec({ t: 'peer', path: 'p', bump: false });
      w.settle();
    },
  ],
  [
    'citation',
    (w) => {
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
    },
  ],
  [
    'uncovered',
    (w) => {
      boot(w);
      for (const a of chain(2)) w.exec(a);
      w.exec({ t: 'compacting', on: true });
      w.exec({ t: 'relay' });
      w.exec({ t: 'deliver' });
      disconnect(w);
      w.exec({ t: 'compacting', on: false });
      flush(w);
      w.exec({ t: 'cut', policy: 'replay' });
      w.settle();
    },
  ],
  [
    'discarded',
    (w) => {
      boot(w);
      disconnect(w);
      put(w);
      flush(w);
      w.exec({ t: 'cut', policy: 'discard' });
      w.settle();
    },
  ],
];
const RESENDS: Record<string, Cfg['mutant']> = {
  schema: 'resendSchema',
  compacting: 'resendCompacting',
  order: 'resendOrder',
  'epoch-bump': 'resendEpochBump',
  citation: 'resendCitation',
  uncovered: 'resendUncovered',
  discarded: 'resendDiscarded',
};
const EARLIES: Record<string, Cfg['mutant']> = {
  schema: 'listedEarlySchema',
  compacting: 'listedEarlyCompacting',
  order: 'listedEarlyOrder',
  discarded: 'listedEarlyDiscarded',
};
const judgedKinds = (w: World) =>
  stored(w).flatMap((r) => (r.k === 'judged' ? [r.verdict] : []));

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

const verdictsOf = (w: World, key: string) =>
  live(w).flatMap((r) =>
    r.k === 'judged' && r.key === key ? [r.verdict] : [],
  );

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

const hellosOf = (w: World) =>
  w.relay.everConns.flatMap((c) =>
    c.log.flatMap((x) =>
      'up' in x && x.up.t === 'hello' ? [`${c.id}:${x.up.origin}`] : [],
    ),
  );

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

const outsOf = (w: World, key: string) =>
  gotBy(w, key).map((r) => `${r.out}${r.lost ? '(lost)' : ''}`);
// what a stored write cites, read off its `write` record
const citesOf = (w: World, key: string) =>
  live(w).flatMap((r) =>
    r.k === 'write' && writeKey(r.w) === key ? r.w.cites : [],
  );
const verdictOf = (w: World, key: string) =>
  live(w).flatMap((r) =>
    r.k === 'judged' && r.key === key
      ? [r.verdict]
      : r.k === 'acked' && r.key === key
        ? ['acked']
        : [],
  );
const seedRecs = (w: World) =>
  live(w).flatMap((r) =>
    r.k === 'seed'
      ? [`${r.key}[${r.carried.join()}][${r.conflicts.join()}]`]
      : [],
  );
const emptyRoom = (w: World) => {
  w.exec({ t: 'lineage', empty: true });
  w.exec({ t: 'connect' });
  hop(w);
  flush(w);
};
// an offline write c1@1, then an empty room: the seed c1@2 carries it; c1@3 is minted behind the seed
function seedWithDependent(w: World, path: Path = 'p'): void {
  boot(w);
  disconnect(w);
  put(w, path);
  flush(w);
  emptyRoom(w);
  put(w, 'q');
  flush(w);
}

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

// a copy of a stored own write put on the relay's end of the current connection, stamped into the relay's current
// instance: a route the client's queue no longer offers, standing for a copy admitted on its own
function copyOnWire(w: World, key: string, front = false): void {
  const rec = live(w).find(
    (r): r is Rec & { k: 'write' } => r.k === 'write' && writeKey(r.w) === key,
  );
  const g = w.relay.gen;
  if (!rec || !w.conn) throw new Error(`no stored ${key} or no connection`);
  const frame = {
    t: 'env' as const,
    w: rec.w,
    inst: g.inst,
    lineage: g.lineage,
    index: g.index,
    welcomesSeen: 1,
    at: w.step,
  };
  if (front) w.conn.toRelay.unshift(frame);
  else w.conn.toRelay.push(frame);
}
// the host refuses the seed c1@2 (carrying the offline c1@1) in an empty room; c1@3 is written after the refusal, a
// dependent of the seed, which stays pending
function hostRefusedSeedThenWrite(w: World): void {
  boot(w);
  disconnect(w);
  put(w, 'p');
  flush(w);
  emptyRoom(w);
  w.exec({ t: 'compacting', on: true });
  w.exec({ t: 'relay' });
  w.exec({ t: 'compacting', on: false });
  w.exec({ t: 'deliver' });
  put(w, 'q');
  flush(w);
  flush(w);
  flush(w);
}
// a seed hears 'seeded': the offline c1@1 is carried by the seed c1@2 of an empty room a peer fills first; c1@3 (at q,
// citing nothing) is written after the loss, while the last installed welcome still says empty and no seed is pending
function seededThenWrite(w: World, at: Path = 'q'): void {
  boot(w);
  disconnect(w);
  put(w, 'p');
  flush(w);
  emptyRoom(w);
  w.exec({ t: 'peer', path: 'p', bump: false });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'relay' });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  w.exec({ t: 'deliver' });
  flush(w);
  put(w, at);
  flush(w);
  flush(w);
}
// after seededThenWrite, a new empty lineage: its welcome installs and the seed c1@4 carrying the parked c1@3 is
// submitted, not yet handed over (c1@3 stays bound to the lineage it was minted in)
function seededThenEmptyAgain(w: World): void {
  seededThenWrite(w);
  w.exec({ t: 'lineage', empty: true });
  w.exec({ t: 'connect' });
  w.exec({ t: 'relay' });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
}
// a first boot into a room that is empty from the start: an edit c1@1 made before the read is unbound (citing
// nothing), so the first welcome, empty, binds it to the room and the seed c1@2 carries it; a copy of c1@1, put ahead
// of the handed seed, reaches the relay first and creates the room on its own
function carriedCopyAdmitted(w: World): void {
  w.exec({ t: 'lineage', empty: true });
  w.exec({ t: 'load' });
  put(w, 'q');
  w.exec({ t: 'read' });
  flush(w);
  flush(w);
  w.exec({ t: 'connect' });
  w.exec({ t: 'relay' });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  flush(w);
  copyOnWire(w, 'c1@1', true);
  w.exec({ t: 'relay' });
}
// a pending seed c1@2 (carrying the offline c1@1); a crash; the reboot holds an edit made before its read, so the
// dependent c1@3 cites nothing; a copy of c1@3 reaches the relay right after the reboot's hello and creates the room;
// the empty welcome installs (still pending), the seed goes again; the connection drops before the echo of the copy
function dependentCopyAdmitted(w: World): void {
  boot(w);
  disconnect(w);
  put(w, 'p');
  flush(w);
  emptyRoom(w);
  crash(w);
  w.exec({ t: 'load' });
  put(w, 'q');
  w.exec({ t: 'read' });
  flush(w);
  w.exec({ t: 'connect' });
  copyOnWire(w, 'c1@3');
  w.exec({ t: 'relay' });
  w.exec({ t: 'relay' });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  flush(w);
  disconnect(w);
}
// a live conflict c1@1 (a bump at p while the host's policy does not let the client bump there, a peer writing p
// meanwhile): refused epoch-bump, stored, its debt hello outstanding; the policy lets the client bump again after
function liveConflict(w: World): void {
  boot(w);
  w.exec({ t: 'policy', path: 'p', bump: false });
  put(w, 'p', true);
  flush(w);
  w.exec({ t: 'peer', path: 'p', bump: false });
  w.exec({ t: 'relay' });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  w.exec({ t: 'deliver' });
  flush(w);
  w.exec({ t: 'policy', path: 'p', bump: true });
}
// the room turns out empty (new lineage), the seed group lands; the host refuses the seed at once
function emptyThenHostRefuses(w: World): void {
  emptyRoom(w);
  w.exec({ t: 'compacting', on: true });
  w.exec({ t: 'relay' });
  w.exec({ t: 'compacting', on: false });
  w.exec({ t: 'deliver' });
  flush(w);
}
const discardReports = (w: World) =>
  w.app.listed.filter((d) => d.verdict === 'discarded').map((d) => d.key);
const OLD_RULE: Cfg = { mutant: 'hostRefusedSeedRefused' };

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

// a live conflict c1@1 carried by the seed c1@2 of an empty room a peer fills first: the seed hears 'seeded' and the
// conflict is offered again; before the snapshot that loss asks for installs, the room is replaced by a new empty
// lineage, whose welcome installs: the store still holds c1@1's effect (no snapshot removed it), so the new seed does
function seededConflictThenEmpty(w: World): void {
  liveConflict(w);
  emptyRoom(w);
  w.exec({ t: 'peer', path: 'q', bump: false });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'relay' });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  w.exec({ t: 'deliver' });
  flush(w);
  w.exec({ t: 'lineage', empty: true });
  w.exec({ t: 'connect' });
  w.exec({ t: 'relay' });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  flush(w);
}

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

// a peer fills the room first, so the seed in flight hears 'seeded'; the relay answers, the client takes both messages
function seededArrives(w: World, path: Path = 'q'): void {
  w.exec({ t: 'peer', path, bump: false });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'relay' });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  w.exec({ t: 'deliver' });
  flush(w);
  flush(w);
}
// the room is replaced by a new empty lineage; its welcome installs and the next seed's group lands
function newEmptyLineage(w: World): void {
  w.exec({ t: 'lineage', empty: true });
  w.exec({ t: 'connect' });
  w.exec({ t: 'relay' });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  flush(w);
}
// the relay takes one frame, answers it, and the client takes the answer and stores what it causes
function oneRound(w: World): void {
  w.exec({ t: 'relay' });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  flush(w);
}
// the offline c1@1 is carried by the seed c1@2, which the host refuses; a peer fills the room; the debt answer is a
// snapshot of the same instance that is not empty (contested), which replaces the store: c1@1 is no longer in it; the
// seed is handed over again
function contestedAfterHostRefusal(w: World): void {
  boot(w);
  disconnect(w);
  put(w, 'p');
  flush(w);
  emptyRoom(w);
  w.exec({ t: 'compacting', on: true });
  w.exec({ t: 'relay' });
  w.exec({ t: 'compacting', on: false });
  w.exec({ t: 'deliver' });
  flush(w);
  w.exec({ t: 'peer', path: 'p', bump: false });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  flush(w);
  oneRound(w);
}
// after a live conflict c1@1: the room turns out empty, the seed c1@2 carrying c1@1 is refused by the host, a peer
// fills the room, and the debt's answer (a snapshot of the same instance, not empty) replaces the store: contested
function contestedTail(w: World): void {
  emptyRoom(w);
  w.exec({ t: 'compacting', on: true });
  w.exec({ t: 'relay' });
  w.exec({ t: 'compacting', on: false });
  w.exec({ t: 'deliver' });
  flush(w);
  w.exec({ t: 'peer', path: 'q', bump: false });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  flush(w);
  oneRound(w);
}
const groupOfRec = (w: World, key: string, verdict: Verdict): string[] => {
  for (const seg of allSegs(w)) {
    const mates = groupMates(seg);
    for (const r of recsOf(seg))
      if (r.k === 'judged' && r.key === key && r.verdict === verdict)
        return (mates.get(r) ?? []).map((x) =>
          x.k === 'judged'
            ? `${x.key}:${x.verdict}`
            : x.k === 'acked'
              ? `${x.key}:acked`
              : x.k,
        );
  }
  return [];
};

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

// the room is replaced by an empty lineage; the client connects and its hello is judged at the
// room's old version, so it is not rejected; then a migration cut raises the version (an empty room stays empty).
// The hello's welcome (empty) mints a seed; the cut's welcome (empty, another instance) installs before that seed is
// handed over and supersedes it; the new seed's group lands and it is handed over into the migrated instance. Since a
// boot older than the room is rejected at its hello, this race is how a seed of an old boot meets a newer room
function migratedEmptyRoom(w: World): void {
  w.exec({ t: 'lineage', empty: true });
  w.exec({ t: 'connect' });
  w.exec({ t: 'relay' });
  w.exec({ t: 'cut', policy: 'replay', migrate: true });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  w.exec({ t: 'deliver' });
  flush(w);
  flush(w);
}
// the seed records, each key's outcomes and what the relay answered it, and what the list showed
const seedSummary = (w: World) => [
  seedRecs(w),
  ['c1@1', 'c1@2', 'c1@3', 'c1@4', 'c1@5', 'c1@6'].map(
    (k) => `${k}:${verdictOf(w, k).join('+')}:${outsOf(w, k).join('+')}`,
  ),
  w.app.listed.map((d) => `${d.key}:${d.verdict}`),
];
const PIN_NEW_WANT = [
  ['c1@3[c1@2][c1@1]', 'c1@4[c1@2][c1@1]', 'c1@6[c1@2,c1@5][]'],
  [
    'c1@1:epoch-bump:epoch-bump',
    'c1@2:acked:',
    'c1@3:superseded:',
    'c1@4:superseded:schema',
    'c1@5:acked:',
    'c1@6:acked:admitted',
  ],
  [],
];
const crashUpgrade = (w: World) =>
  w.exec({ t: 'crash', inflightLands: false, upgrade: true });
// review r4's probe schedule over this stub: a live conflict c1@1, an offline write c1@2 at q, a migrated empty room:
// the seed c1@3 carries [c1@2] and the conflict [c1@1] and is superseded by c1@4, which carries the same; a dependent
// c1@5 and a waiter; the relay drops the seed c1@4 schema
function outdatedProbe(w: World): void {
  liveConflict(w);
  disconnect(w);
  put(w, 'q');
  flush(w);
  migratedEmptyRoom(w);
  put(w, 'p');
  flush(w);
  w.exec({ t: 'wait' });
  hop(w);
  flush(w);
  hop(w);
  flush(w);
}
// an offline write c1@1, a migrated empty room: the seed c1@2 carries it and is superseded by c1@3, which carries it and
// is dropped schema
function outdatedPlain(w: World): void {
  boot(w);
  disconnect(w);
  put(w, 'p');
  flush(w);
  migratedEmptyRoom(w);
  hop(w);
  flush(w);
}
const pendingNow = (w: World) => [...oracle(live(w)).pending].sort();
const lastNotice = (w: World) => {
  const n = w.app.notices.filter((x) => x.boot === w.boot);
  return n.length ? n[n.length - 1].list.join() : '';
};
// the per-step laws over a schedule that ends without a fair run (so the end laws, which assume one, are not read)
function stepLaws(
  cfg: Cfg,
  script: (w: World) => void,
): { w: World; laws: string[] } {
  const w = new World(cfg);
  const p = probeOf(w);
  w.onStep = () => {
    for (const c of EACH) c(p);
  };
  script(w);
  for (const c of EACH) c(p);
  return { w, laws: [...p.broken.keys()].sort() };
}
// every prefix of a schedule's acts, then a crash (the in-flight batch landing or not), then a fair run
function crashEverywhere(cfg: Cfg, script: (w: World) => void): string[] {
  const acts = watched(cfg, script).w.acts;
  const out: string[] = [];
  for (let k = 0; k <= acts.length; k++)
    for (const inflightLands of [false, true]) {
      const w = new World(cfg);
      const p = probeOf(w);
      w.onStep = () => {
        for (const c of EACH) c(p);
      };
      for (const a of acts.slice(0, k)) w.exec(a);
      w.exec({ t: 'crash', inflightLands });
      if (!w.settle()) fail(p, 'quiesce', 'settle did not reach a quiet state');
      for (const c of ALL) c(p);
      for (const [l, why] of p.broken)
        out.push(`k=${k} lands=${inflightLands} ${l}: ${why}`);
    }
  return out;
}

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

// the first ending stands: every pair of endings the model reaches, each with a waiter
// before and after the second ending
function endingPair(first: (w: World) => void, second: (w: World) => void) {
  return (w: World): void => {
    first(w);
    w.exec({ t: 'wait' });
    second(w);
    w.exec({ t: 'wait' });
    w.exec({ t: 'release' });
  };
}
const failingCompaction = (w: World) =>
  w.exec({ t: 'compact', fails: true, prune: true });
const clearNow = (w: World) => w.exec({ t: 'clear' });
const storageEnded = (w: World) => {
  boot(w);
  put(w);
  flush(w);
  failingCompaction(w);
};
// an append in flight when the session is cleared, then that append fails
const clearedInFlight = (w: World) => {
  boot(w);
  put(w);
  w.exec({ t: 'wait' });
  clearNow(w);
};
const failInFlight = (w: World) => w.exec({ t: 'fail', landed: false });
// the waiters' reason, then the session's own ending where it differs: a clear with a batch in flight is no ending
// yet, so the failure that follows ends the session by storage while every waiter keeps `'cleared'`
const ENDING_PAIRS: [string, (w: World) => void, string, string?][] = [
  [
    'T22: outdated, then a failing compaction',
    endingPair(outdatedProbe, failingCompaction),
    'outdated',
  ],
  ['outdated, then clear()', endingPair(outdatedProbe, clearNow), 'outdated'],
  [
    'a failing compaction, then clear()',
    endingPair(storageEnded, clearNow),
    'storage',
  ],
  [
    'clear() with an append in flight, then that append fails',
    endingPair(clearedInFlight, failInFlight),
    'cleared',
    'storage',
  ],
];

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

// a supersession across versions in the same instance: a live conflict c1@1, an offline write c1@2 at q, an
// empty room NOT migrated: the seed c1@3 [c1@2][c1@1] is handed over (in the relay's input, not taken); a dependent
// c1@4; then a crash that keeps the connection
function seedInFlight(w: World): void {
  liveConflict(w);
  disconnect(w);
  put(w, 'q');
  flush(w);
  w.exec({ t: 'lineage', empty: true });
  w.exec({ t: 'connect' });
  w.exec({ t: 'relay' });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  flush(w);
  put(w, 'p');
  flush(w);
}
const rebootKept = (w: World, upgrade: boolean) => {
  w.exec({
    t: 'crash',
    inflightLands: false,
    keepConn: true,
    ...(upgrade ? { upgrade } : {}),
  });
  w.exec({ t: 'load' });
  w.exec({ t: 'read' });
  flush(w);
  w.exec({ t: 'connect' });
};
// the reboot's hello first (its welcome installs), then the old connection's frame
const helloThenOld = (upgrade: boolean) => (w: World) => {
  seedInFlight(w);
  rebootKept(w, upgrade);
  w.exec({ t: 'relay', pick: 0.99 });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  flush(w);
  w.exec({ t: 'relay', pick: 0 });
  w.exec({ t: 'persist', n: 9 });
  hop(w);
  flush(w);
  hop(w);
  flush(w);
  expect(w.settle()).toBe(true);
};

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

const epochsOf = (w: World, key: string) =>
  gotBy(w, key).map((r) => [r.env.epoch, r.out]);
const adoptedEvidence = (w: World) =>
  live(w).flatMap((r) => (r.k === 'adopted' ? [r.evidence ?? null] : []));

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

// c1@1 bumps p and is admitted; the host stops the clients bumping at p; an empty lineage: the seed c1@2 is sent, and
// c1@3 bumps p behind it; a peer creates the room first and the seed hears 'seeded'; then the plain c1@4 at p, before
// the snapshot the loss owes (`snapshot`), after it (`first`), or before a new empty lineage's welcome (`empty`)
function lostSeedThenPlain(
  w: World,
  then: 'snapshot' | 'first' | 'empty',
): void {
  boot(w);
  put(w, 'p', true);
  flush(w);
  hop(w);
  flush(w);
  w.exec({ t: 'policy', path: 'p', bump: false });
  disconnect(w);
  w.exec({ t: 'lineage', empty: true });
  w.exec({ t: 'connect' });
  w.exec({ t: 'relay' });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  flush(w);
  put(w, 'p', true);
  flush(w);
  seededArrives(w);
  if (then === 'first') {
    hop(w);
    flush(w);
  }
  put(w, 'p');
  flush(w);
  if (then === 'empty') {
    w.exec({ t: 'lineage', empty: true });
    w.exec({ t: 'connect' });
  }
  w.settle();
}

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

  it('under the flag every property holds over the faithful sweep, with its seeds and steps, and the generator reaches every listed behavior', () => {
    const s = sweep({ compactAtEveryGroup: true }, [...ALL, shapes]);
    expect(REACH.filter((x) => !s.reached.has(x))).toEqual([]);
    expect(s.examples).toEqual([]);
  }, 1800000);
});

// whether some connection took an envelope before its welcome (the trace; only the old stub hands one over)
const beforeWelcome = (w: World): boolean =>
  w.relay.everConns.some((c) => {
    for (const x of c.log)
      if ('down' in x) {
        if (x.down.t === 'welcome') return false;
        if (x.down.t === 'peer') return true;
      }
    return false;
  });

// the break probe's schedule: a connection whose hello the relay has not taken yet; a peer bump at p is
// admitted and released; c1@1 is written at p, unbound; then a lineage stored as empty with a plain peer write at p,
// the host stops the clients bumping at p, and the client connects and installs: c1@1 is handed into that room
function broadcastBeforeWelcome(w: World): void {
  w.exec({ t: 'load' });
  w.exec({ t: 'read' });
  flush(w);
  w.exec({ t: 'connect' });
  w.exec({ t: 'peer', path: 'p', bump: true });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  w.exec({ t: 'release' });
  put(w, 'p');
  flush(w);
  w.exec({ t: 'lineage', empty: true });
  w.exec({ t: 'peer', path: 'p', bump: false });
  w.exec({ t: 'policy', path: 'p', bump: false });
  w.exec({ t: 'connect' });
  for (let i = 0; i < 3; i++) {
    w.exec({ t: 'relay' });
    w.exec({ t: 'persist', n: 9 });
    w.exec({ t: 'out' });
    w.exec({ t: 'deliver' });
    flush(w);
  }
  w.settle();
}

// c1@1 is acknowledged; c1@2 at q is written and its append is in flight when `clear()` is called; the append never
// lands (`landed` false) or lands and the wipe follows (`landed` true); then a crash and a reboot
function clearThenCrash(w: World, landed: boolean): unknown[] {
  boot(w);
  put(w);
  flush(w);
  hop(w);
  flush(w);
  disconnect(w);
  put(w, 'p');
  w.exec({ t: 'land' });
  put(w, 'q');
  w.exec({ t: 'wait' });
  const inflight = !!w.client.journal?.inflight;
  w.exec({ t: 'clear' });
  w.exec({ t: 'release' });
  const session = [
    inflight,
    w.client.hasUnacked(),
    w.client.acked(),
    w.waiters.map((x) => x.settled),
  ];
  if (landed) w.exec({ t: 'land' });
  const fresh = new ToyJournal(w.storage, clientFold({}), {
    boot: 0,
    step: () => 0,
  }).durableState;
  crash(w);
  w.exec({ t: 'load' });
  w.exec({ t: 'read' });
  flush(w);
  w.exec({ t: 'connect' });
  hop(w);
  flush(w);
  w.settle();
  return [...session, fresh.order.filter((k) => isPending(fresh, k))];
}

// c1@1 bumps p where the host does not let the clients bump: refused `epoch-bump`, judged and listed; the snapshot
// the refusal owes is installed; a copy of c1@1 put on the wire past the world is refused again (the remembered
// refusal) and that answer reaches the client
function refusedAgain(w: World): void {
  boot(w);
  // the member presses after the first welcome released the press, so readiness is judged here
  w.exec({ t: 'press', on: true });
  w.exec({ t: 'policy', path: 'p', bump: false });
  put(w, 'p', true);
  flush(w);
  hop(w);
  flush(w);
  hop(w);
  flush(w);
  copyOnWire(w, 'c1@1', true);
  hop(w);
  flush(w);
  w.settle();
}

// c1@2 bumps at p, where the host lets no client bump: only the relay can refuse it, after the install hands it
// over. c1@3, written after it, cites an own value at q that a peer superseded before the cut, so the install
// itself judges it. The verdicts are stored c1@3 then c1@2; the records are c1@2 then c1@3
function verdictsOutOfWriteOrder(w: World): void {
  boot(w);
  put(w, 'q');
  flush(w);
  hop(w);
  flush(w);
  w.exec({ t: 'policy', path: 'p', bump: false });
  disconnect(w);
  put(w, 'p', true);
  put(w, 'q');
  flush(w);
  flush(w);
  w.exec({ t: 'peer', path: 'q', bump: true });
  w.exec({ t: 'cut', policy: 'replay', drop: 'q' });
  w.exec({ t: 'connect' });
  hop(w);
  flush(w);
  hop(w);
  flush(w);
}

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

describe('MODEL journaled client: the sweeps of the old stub, which releases before a welcome', () => {
  // BROKEN ENVIRONMENT: the old stub released an admitted envelope to every open connection, joined or not; the
  // client's drop of an envelope before its connection's welcome is enough: every property holds
  it('with the old stub that releases to every open connection every property holds (the client drops what arrives before its welcome), and such a frame is reached', () => {
    let early = 0;
    function* marked() {
      for (const p of probes({ relayBroadcastsToAll: true }, ALL, 150, 6)) {
        if (beforeWelcome(p.w)) early++;
        yield p;
      }
    }
    const s = collect(marked());
    expect(s.examples).toEqual([]);
    // 899 before a clearing session kept its connection: a clearing session keeps its connection up, so seed 736467 takes a peer
    // frame there before any welcome
    expect(early).toBe(986);
  }, 1800000);
  // the count is the runs of the kill sweep that break the law. The old stub with the applying client breaks
  // `mintContext` (302 runs; 279 before the forced openings 29 to 32, 131 before the view held sibling sets, 135 before it kept refused writes) and `helloSince` (180) here and E7 in its pin only. `settledRefusalApplied` has no row:
  // through the client's queue no refusal names a write that is no longer pending in this sweep, so it dies in its
  // pin only (a copy put on the wire)
  it.each([
    [
      'the old stub with a client that applies an envelope before its welcome',
      { relayBroadcastsToAll: true, mutant: 'appliesBeforeWelcome' } as Cfg,
      'mintContext',
      302,
    ],
    [
      'held conflicts listed in verdict order',
      { mutant: 'conflictsInVerdictOrder' } as Cfg,
      'conflictOrder',
      22,
    ],
  ])(
    '%s breaks %s',
    (_, cfg, law, count) => {
      let n = 0;
      for (const p of probes(cfg, ALL, 150, 6)) if (p.broken.has(law)) n++;
      expect(n).toBe(count);
    },
    1800000,
  );
});

// as `watched`, for a script that ends with `settle()`: the probe counts as a run that settled, so the end laws that
// read a settled run apply
function watchedSettled(
  cfg: Cfg,
  script: (w: World) => void,
): { w: World; laws: string[]; reached: ReadonlySet<string> } {
  const w = new World(cfg);
  const p = probeOf(w);
  w.onStep = () => {
    for (const c of EACH) c(p);
  };
  script(w);
  SETTLED.add(p);
  for (const c of ALL) c(p);
  return { w, laws: [...p.broken.keys()].sort(), reached: p.reached };
}

// the drop rule is per connection: in the old stub's environment a boot installs
// a welcome on its first connection, loses it and reconnects; a peer bump at p is admitted and released to the new
// connection before the relay takes its hello; the client takes it, mints c1@1 at p, and only then the new
// connection's welcome arrives
function reconnectEarlyPeer(w: World): void {
  boot(w);
  disconnect(w);
  w.exec({ t: 'connect' });
  w.exec({ t: 'peer', path: 'p', bump: true });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  put(w, 'p');
  flush(w);
  hop(w);
  flush(w);
  w.settle();
}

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

describe('MODEL journaled client: the sweeps of the acknowledgement API, the conflict round, the parking law and the floors round', () => {
  it('with a waiter opened at every write (the first 100 seeds of the sweep) every property holds, with and without the flag', () => {
    for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[])
      expect(collect(waitedProbes(cfg, ALL)).examples).toEqual([]);
  }, 1800000);
  // the acknowledgement law reads what has not landed from the world's storage; `whenAcked` sees a wrong acked() only
  // where a waiter is pending then, so the runs with a waiter at every write see it far more often
  it('the acknowledgement API that ignores a submitted write that has not landed: runs red on ackedApi, hasUnacked and whenAcked over the sweep, then over the runs with a waiter at every write', () => {
    const count = (ps: Iterable<Probe>) => {
      const n = [0, 0, 0, 0];
      for (const p of ps) {
        n[0]++;
        ['ackedApi', 'hasUnacked', 'whenAcked'].forEach((l, i) => {
          if (p.broken.has(l)) n[i + 1]++;
        });
      }
      return n;
    };
    const cfg = { mutant: 'ackedIgnoresUnlanded' } as Cfg;
    expect([
      count(probes(cfg, [ackedApi])),
      count(waitedProbes(cfg, [ackedApi])),
    ]).toEqual([
      [1882, 1881, 1881, 497],
      [100, 100, 100, 96],
    ]);
  }, 1800000);
  // the kill sweep finds the listing in verdict order in 22 runs (1 before forced opening 31); this round makes several held conflicts whose
  // verdicts arrive out of write order (the pre-check's at an install before the relay's for an earlier write)
  it('over the conflict round (64 fixed schedules) every property holds, with and without the flag, and several conflicts are held in every run; held conflicts listed in verdict order break conflictOrder in 32 runs', () => {
    for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[]) {
      const s = collect(conflictsEnumerated(cfg, ALL));
      expect(s.examples).toEqual([]);
      expect(s.counts.get('conflicts:several')).toBe(CONFLICT_CHOICES);
    }
    let n = 0;
    for (const p of conflictsEnumerated({ mutant: 'conflictsInVerdictOrder' }, [
      conflictOrder,
    ]))
      if (p.broken.has('conflictOrder')) n++;
    expect(n).toBe(UNDER_FLAG ? 0 : 32);
    expect(UNDER_FLAG || n >= 20).toBe(true);
  }, 1800000);
  // the main sweeps run every law, this one too; this test names what the parking law reaches, cheaply
  it('over the faithful sweep the parking law holds, with and without the flag, and reaches a window, a write discarded and listed there, one carried by the next seed, and a write after the deciding install settled', () => {
    for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[]) {
      const s = sweep(cfg, [lostSeedParking]);
      expect(s.examples).toEqual([]);
      expect(
        [
          'parking:window',
          'parking:windowDiscarded',
          'parking:parkedDiscarded',
          'parking:carried',
          'parking:contestedDiscarded',
          'parking:afterSettled',
          'parking:afterDiscardedIneligible',
        ].filter((x) => !s.counts.get(x)),
      ).toEqual([]);
    }
  }, 1800000);
  it('over the floors round enumerated (384 fixed schedules) every property holds, with and without the flag, and the round reaches the held edit after a cut and after a compaction', () => {
    for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[]) {
      const s = collect(floorsEnumerated(cfg, ALL));
      expect(s.examples).toEqual([]);
      expect(
        [
          'E1:replacedAbove0',
          'E1:heldAfterCut',
          'E1:heldAfterCutCompacted',
        ].filter((x) => !s.reached.has(x)),
      ).toEqual([]);
    }
  }, 1800000);
  // the count is the runs of the kill sweep (the laws named, over 150 seeds, 6 crash seeds, the openings and the
  // floors rounds) that break each law: the new law, then the two restatements of the fold (`durableIsFold` in
  // `recovery`, `seedGroup` in `seedLaws`)
  it.each([
    [
      'the parking window ending at the judgement',
      'lostSeedWindowSent',
      [93, 175, 93],
    ],
    [
      'the parking window kept past the deciding install',
      'lostSeedKeptPastInstall',
      [361, 692, 0],
    ],
    [
      'a parked write discarded without a listing',
      'parkedDiscardedUnlisted',
      [530, 0, 0],
    ],
  ] as [string, NonNullable<Cfg['mutant']>, number[]][])(
    '%s (%s): runs red on lostSeedParking, durableIsFold, seedGroup',
    (_, mutant, counts) => {
      const n = [0, 0, 0];
      for (const p of probes(
        { mutant },
        [lostSeedParking, recovery, seedLaws],
        150,
        6,
      ))
        ['lostSeedParking', 'durableIsFold', 'seedGroup'].forEach((l, i) => {
          if (p.broken.has(l)) n[i]++;
        });
      expect(n).toEqual(counts);
    },
    1800000,
  );
});

// the compact state's differential, kept. Each run is played twice, without and with
// `compactAtEveryGroup`, and compared on what an observer sees, each stamped with its step: every frame each
// connection carried both ways (envelopes handed, hellos, welcomes, answers, peer frames), every frame the relay
// received with its outcome, the `unstored` list as shown and its listings, the conflict and status notices, every
// stored batch (boot, step, stamps, records), the waiters' outcomes, and `acked()`, `hasUnacked()` and `ready()`
const API_TRACE = new WeakMap<Probe, string[]>();
const apiTrace: Check = (p) => {
  const c = p.w.client;
  const xs = API_TRACE.get(p) ?? [];
  API_TRACE.set(p, xs);
  xs.push(
    `${p.w.step}:${c.acked()}:${c.hasUnacked()}:${c.ready()}:${p.w.waiters.map(settledText).join('/')}`,
  );
};
function observed(p: Probe): Record<string, string> {
  const w = p.w;
  return {
    connections: JSON.stringify(
      w.relay.everConns.map((c) => [c.id, c.log]),
      replacer,
    ),
    received: w.relay.received
      .map(
        (r) =>
          `${r.conn}:${writeKey(r.env)}:${r.out}:${r.env.epoch}:${r.env.cites.join('+')}:${r.step}`,
      )
      .join(','),
    shown: JSON.stringify(w.app.shown),
    listed: JSON.stringify(w.app.listed),
    notices: JSON.stringify(w.app.notices),
    statuses: JSON.stringify(w.app.statuses),
    batches: JSON.stringify(
      w
        .journals()
        .map((st) => st.history.map((b) => [b.boot, b.step, b.stamps, b.recs])),
      replacer,
    ),
    waiters: w.waiters.map(settledText).join(','),
    api: (API_TRACE.get(p) ?? []).join(','),
  };
}
function differential(
  a: Iterable<Probe>,
  b: Iterable<Probe>,
): { runs: number; differ: Map<string, number>; first: string[] } {
  const differ = new Map<string, number>();
  const first: string[] = [];
  let runs = 0;
  const ys = b[Symbol.iterator]();
  for (const x of a) {
    const y = ys.next();
    if (y.done) break;
    runs++;
    const sx = observed(x);
    const sy = observed(y.value);
    for (const k of Object.keys(sx))
      if (sx[k] !== sy[k]) {
        differ.set(k, (differ.get(k) ?? 0) + 1);
        if (first.length < 5) {
          let i = 0;
          while (sx[k][i] === sy[k][i]) i++;
          first.push(
            `${k} [${x.label}]: without ${sx[k].slice(Math.max(0, i - 60), i + 90)} | with ${sy[k].slice(Math.max(0, i - 60), i + 90)}`,
          );
        }
      }
  }
  return { runs, differ, first };
}

describe('MODEL journaled client: the compact state differential', () => {
  it('a state kept compact at every group changes nothing an observer sees: over the faithful sweep, played with and without the flag, every frame, welcome, answer, listing, notice, stored batch, waiter outcome and acknowledgement answer is the same at every step; held conflicts listed in verdict order differ (notices), so the comparison can fail', () => {
    const flag = { compactAtEveryGroup: true } as const;
    const d = differential(probes({}, [apiTrace]), probes(flag, [apiTrace]));
    expect(d.first).toEqual([]);
    expect(d.runs).toBe(1882);
    if (UNDER_FLAG) return;
    const old = { mutant: 'conflictsInVerdictOrder' } as const;
    // the schedule by hand whose verdicts are stored out of write order (seed 418118302 opening 1 showed this before the
    // replay bar changed that run's verdicts)
    const one = (cfg: Cfg) => {
      const w = new World(cfg);
      const p = probeOf(w);
      w.onStep = () => apiTrace(p);
      verdictsOutOfWriteOrder(w);
      return [p];
    };
    const bad = differential(one(old), one({ ...old, ...flag }));
    expect([...bad.differ.keys()]).toEqual(['notices']);
  }, 1800000);
});

// the waiters at a refusal, the view after a verdict, the conflict list after a clear
function refusedWhileWaiting(w: World): void {
  boot(w);
  put(w, 'p');
  flush(w);
  w.exec({ t: 'wait' });
  w.exec({ t: 'compacting', on: true });
  w.exec({ t: 'relay' });
  w.exec({ t: 'compacting', on: false });
  w.exec({ t: 'deliver' });
  w.exec({ t: 'wait' });
  w.exec({ t: 'land' });
  w.exec({ t: 'wait' });
  w.exec({ t: 'release' });
}
// a bump at p the host does not let the client make: refused epoch-bump and stored; the plain write after it, minted
// before the debt's snapshot arrives
function bumpRefusedThenPlain(w: World): void {
  boot(w);
  w.exec({ t: 'policy', path: 'p', bump: false });
  put(w, 'p', true);
  flush(w);
  w.exec({ t: 'relay' });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  flush(w);
  put(w, 'p');
  flush(w);
  hop(w);
  flush(w);
}
// the host refuses c1@1 (`compacting`); the write after it at the same path is minted before the debt's snapshot
function hostRefusedThenWrite(w: World): void {
  boot(w);
  put(w, 'p');
  flush(w);
  w.exec({ t: 'compacting', on: true });
  w.exec({ t: 'relay' });
  w.exec({ t: 'compacting', on: false });
  w.exec({ t: 'deliver' });
  flush(w);
  put(w, 'p');
  flush(w);
  hop(w);
  flush(w);
}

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

// runs that reach a label, and runs that break a law, over a set of runs
function tally(ps: Iterable<Probe>, reach: string[], laws: string[]): number[] {
  const n = [0, ...reach.map(() => 0), ...laws.map(() => 0)];
  for (const p of ps) {
    n[0]++;
    reach.forEach((x, i) => {
      if (p.reached.has(x)) n[i + 1]++;
    });
    laws.forEach((l, i) => {
      if (p.broken.has(l)) n[reach.length + i + 1]++;
    });
  }
  return n;
}

describe('MODEL journaled client: the sweeps of waiters, the view and the conflict list after a verdict', () => {
  it('waiters at a refusal: over the runs with a waiter at every write and over the sweep, waiterRefused holds with and without the flag and is reached; the old behavior (the waiter resolves) breaks it', () => {
    for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[]) {
      expect(collect(waitedProbes(cfg, [refusedWaiters])).examples).toEqual([]);
    }
    const old = { mutant: 'refusalResolvesWaiters' } as Cfg;
    expect([
      tally(waitedProbes({}, [refusedWaiters]), ['waiterRefused'], []),
      tally(waitedProbes(old, [refusedWaiters]), [], ['waiterRefused']),
      tally(probes({}, [refusedWaiters]), ['waiterRefused'], []),
      tally(probes(old, [refusedWaiters]), [], ['waiterRefused']),
    ]).toEqual([
      [100, 66],
      [100, 66],
      [1882, 484],
      [1882, 484],
    ]);
  }, 1800000);
  it("the view after a verdict: over the sweep the mint oracle reads a refused write and a lost seed in the view, E7's first exception is used more than with the view that drops them, and that view breaks mintContext", () => {
    const reach = [
      'mintFrom:refused',
      'mintFrom:lostSeed',
      'E7.excuse:ownRefused',
      'E7.excuse:olderGeneration',
    ];
    const laws = ['mintContext', 'E1', 'E7'];
    const checks = [mintContext, relayEpochLaws];
    expect([
      tally(probes({}, checks), reach, laws),
      tally(probes({ mutant: 'refusedLeavesView' }, checks), reach, laws),
    ]).toEqual([
      [1882, 349, 213, 219, 0, 0, 0, 0],
      [1882, 349, 213, 206, 0, 327, 0, 0],
    ]);
  }, 1800000);
  it('the conflict list after a clear: over the sweep conflictsCleared holds with and without the flag and is reached; a cleared journal that keeps listing breaks it', () => {
    for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[])
      expect(sweep(cfg, [conflictsCleared]).examples).toEqual([]);
    expect([
      tally(probes({}, [conflictsCleared]), ['conflicts:cleared'], []),
      tally(
        probes({ mutant: 'conflictsAfterClear' }, [conflictsCleared]),
        [],
        ['conflictsCleared'],
      ),
    ]).toEqual([
      [1882, 33],
      [1882, 24],
    ]);
  }, 1800000);
});

// the client's view as a set of siblings, the seed as the root's register, a
// replaced seed out of the view, the press at a new generation, a carried refusal subsumed, `acked()` after an eject
// c1@1 is handed over, a peer write z@2 at p is admitted before it, so the client holds z@2 and c1@1 at p; c1@2 cites
// both and supersedes both at the relay
function concurrentSiblings(w: World): void {
  boot(w);
  put(w, 'p');
  flush(w);
  w.exec({ t: 'peer', path: 'p', bump: false });
  hop(w);
  flush(w);
  put(w, 'p');
  flush(w);
  hop(w);
  flush(w);
}
// an empty room: the seed c1@1 is admitted; then c1@2 at p
function seedThenWrite(w: World): void {
  boot(w);
  disconnect(w);
  emptyRoom(w);
  hop(w);
  flush(w);
  put(w, 'p');
  flush(w);
  hop(w);
  flush(w);
}
// the offline c1@1 is carried by the seed c1@2, which the host refuses; a peer bump fills the room (z@2 at epoch 1);
// the debt answer is a snapshot of the same instance that is not empty (contested), then c1@3 at p
function contestedThenWrite(w: World): void {
  boot(w);
  disconnect(w);
  put(w, 'p');
  flush(w);
  emptyRoom(w);
  w.exec({ t: 'compacting', on: true });
  w.exec({ t: 'relay' });
  w.exec({ t: 'compacting', on: false });
  w.exec({ t: 'deliver' });
  flush(w);
  w.exec({ t: 'peer', path: 'p', bump: true });
  w.exec({ t: 'persist', n: 9 });
  w.exec({ t: 'out' });
  w.exec({ t: 'deliver' });
  flush(w);
  oneRound(w);
  put(w, 'p');
  flush(w);
}
// c1@1 refused `compacting`, the room recreated empty before the owed snapshot: the seed c1@2 carries it; optionally a
// crash and a reboot with the seed pending
function compactingThenSeed(w: World, reboot: boolean): void {
  boot(w);
  put(w, 'p');
  flush(w);
  w.exec({ t: 'compacting', on: true });
  w.exec({ t: 'relay' });
  w.exec({ t: 'compacting', on: false });
  w.exec({ t: 'deliver' });
  flush(w);
  w.exec({ t: 'lineage', empty: true });
  w.exec({ t: 'connect' });
  hop(w);
  flush(w);
  if (reboot) {
    crash(w);
    w.exec({ t: 'load' });
    w.exec({ t: 'read' });
    flush(w);
    w.exec({ t: 'connect' });
  }
  hop(w);
  flush(w);
  w.settle();
}
const sortedCites = (w: World, key: string) => [...citesOf(w, key)].sort();
const storedEpoch = (w: World, key: string) =>
  live(w).flatMap((r) =>
    r.k === 'write' && writeKey(r.w) === key ? [r.w.epoch] : [],
  )[0];
const readyAt = (w: World) =>
  w.app.statuses.filter((x) => x.boot === w.boot).map((x) => x.ready);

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

// how often a run's own writes meet a cite test: a stored `judged uncovered` (the install's pre-check) and a relay
// `citation` outcome
const citeOutcomes: Check = (p) => {
  if (live(p.w).some((r) => r.k === 'judged' && r.verdict === 'uncovered'))
    p.reached.add('precheck:uncovered');
  if (ownReceived(p.w).some((r) => r.out === 'citation'))
    p.reached.add('relay:citation');
};
ENDS.add(citeOutcomes);
// the counts, run by run. seed: [runs, uncovered, citation, mintContext] faithful,
// then a seed cited at every path (the old model: more cite tests fail, as expected); cites: [runs,
// several siblings cited, a peer sibling superseded, more than one other origin superseded, mintContext,
// supersedesHeld]; replaced: [runs, reached, mintContext, supersedesHeld]; press: [runs, ready after a new press,
// ready but unpressed, readiness, readyAfterPress]; subsumed: [runs, reached, seedSubsumesUnstored]; eject: [runs,
// acked() true after an eject, a waiter resolved after it, ackedApi, ackedAgrees] over the waited runs and the sweep,
// each faithful then the old ending (an eject with nothing outstanding is rare in the random runs: one; forced opening 32 walks it, and the pin holds it)
const C4H_COUNTS: Record<string, number[][]> = {
  seed: [
    [1882, 429, 131, 0],
    [1882, 578, 386, 1291],
  ],
  cites: [
    [1882, 802, 1059, 0, 0, 0],
    [1882, 802, 1059, 1, 802, 371],
  ],
  replaced: [
    [1882, 200, 0, 0],
    [1882, 200, 279, 1],
  ],
  press: [
    [1882, 1696, 1880, 0, 0],
    [1882, 1501, 1880, 364, 363],
  ],
  subsumed: [
    [1882, 63, 0],
    [1882, 63, 57],
  ],
  eject: [
    [100, 0, 0, 0, 0],
    [100, 0, 0, 0, 0],
    [1882, 18, 16, 0, 0],
    [1882, 18, 0, 18, 0],
  ],
};
const counted = (name: string, got: number[][]) =>
  expect(got).toEqual(C4H_COUNTS[name]);

describe('MODEL journaled client: the sweeps of sibling sets, the press, subsumption and the acknowledgement after an ending', () => {
  it('the new laws hold over the sweep with and without the flag', () => {
    for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[])
      expect(
        sweep(cfg, [
          mintContext,
          supersedesHeld,
          readiness,
          seedSubsumesUnstored,
          ackedApi,
        ]).examples,
      ).toEqual([]);
  }, 3600000);
  it('a seed as the root register: the pre-check judges fewer writes uncovered and the relay refuses fewer citation than with a seed cited at every path, which breaks mintContext', () => {
    const reach = ['precheck:uncovered', 'relay:citation'];
    const checks = [citeOutcomes, mintContext];
    counted('seed', [
      tally(probes({}, checks), reach, ['mintContext']),
      tally(probes({ mutant: 'seedCitedAtPath' }, checks), reach, [
        'mintContext',
      ]),
    ]);
  }, 1800000);
  it('every sibling cited: the mint oracle and the relay law are reached with several siblings, and citing only the newest breaks both', () => {
    const reach = [
      'mintCites:several',
      'supersedes:peer',
      'supersedes:several',
    ];
    const laws = ['mintContext', 'supersedesHeld'];
    const checks = [mintContext, supersedesHeld];
    counted('cites', [
      tally(probes({}, checks), reach, laws),
      tally(probes({ mutant: 'citesNewestOnly' }, checks), reach, laws),
    ]);
  }, 1800000);
  it('a replaced pending seed out of the view: reached, and keeping it breaks the mint oracle', () => {
    const reach = ['mintFrom:replacedSeed'];
    const laws = ['mintContext', 'supersedesHeld'];
    const checks = [mintContext, supersedesHeld];
    counted('replaced', [
      tally(probes({}, checks), reach, laws),
      tally(probes({ mutant: 'replacedSeedInView' }, checks), reach, laws),
    ]);
  }, 1800000);
  it('the press at a new generation: pressed again and ready, and the press kept breaks readiness and readyAfterPress', () => {
    const reach = ['readyAfterPressAgain', 'readyButUnpressed'];
    const laws = ['readiness', 'readyAfterPress'];
    counted('press', [
      tally(probes({}, [readiness]), reach, laws),
      tally(
        probes({ mutant: 'pressKeptAcrossGeneration' }, [readiness]),
        reach,
        laws,
      ),
    ]);
  }, 1800000);
  it('a carried refusal subsumed: reached, and subsuming conflicts only breaks seedSubsumesUnstored', () => {
    const reach = ['seed:subsumedUnstored'];
    const laws = ['seedSubsumesUnstored'];
    counted('subsumed', [
      tally(probes({}, [seedSubsumesUnstored]), reach, laws),
      tally(
        probes({ mutant: 'seedSubsumesConflictsOnly' }, [seedSubsumesUnstored]),
        reach,
        laws,
      ),
    ]);
  }, 1800000);
  it('acked() after an eject: over the runs with a waiter at every write and over the sweep, the two halves agree; the old ending breaks ackedApi', () => {
    const reach = ['ackedAfterEject', 'waiter:resolvedAfterEject'];
    const laws = ['ackedApi', 'ackedAgrees'];
    const old = { mutant: 'endingRejectsAll' } as Cfg;
    counted('eject', [
      tally(waitedProbes({}, [ackedApi]), reach, laws),
      tally(waitedProbes(old, [ackedApi]), reach, laws),
      tally(probes({}, [ackedApi]), reach, laws),
      tally(probes(old, [ackedApi]), reach, laws),
    ]);
  }, 1800000);
});

// the relay and the client take frames, one at a time, until the client holds the refusal of `key` in its store
function hopUntilRefused(w: World, key: string): void {
  const r = w.relay;
  for (let i = 0; i < 400 && !w.client.refusedInStore().includes(key); i++) {
    if (w.conn?.toClient.length) w.exec({ t: 'deliver' });
    else if (r.hasFrames()) w.exec({ t: 'relay' });
    else if (r.durable < r.rows.length) w.exec({ t: 'persist', n: 99 });
    else if (r.canRelease()) w.exec({ t: 'out' });
    else return;
  }
}
// c1@1 is pending at p when the peer's z@2 arrives; c1@2 cites both and is refused citation (the host refused c1@1,
// compacting); before the debt's snapshot c1@3 and c1@4 are minted at p
function refusedCitingPeerThenTwo(w: World): void {
  boot(w);
  put(w, 'p');
  w.exec({ t: 'peer', path: 'p', bump: false });
  hop(w);
  flush(w);
  put(w, 'p');
  flush(w);
  w.exec({ t: 'compacting', on: true });
  w.exec({ t: 'relay' });
  w.exec({ t: 'compacting', on: false });
  hopUntilRefused(w, 'c1@2');
  put(w, 'p');
  put(w, 'p');
  flush(w);
  hop(w);
  flush(w);
}
// a first boot pressed and ready in i1; a reboot presses before its first welcome; the welcome is of i1, the generation
// the journal holds, or of i2 when a cut came while the client was down
function earlyPressAfterReboot(w: World, cutWhileDown: boolean): void {
  boot(w);
  w.exec({ t: 'press', on: true });
  flush(w);
  crash(w);
  if (cutWhileDown) {
    w.exec({ t: 'cut', policy: 'replay' });
    hop(w);
  }
  w.exec({ t: 'load' });
  w.exec({ t: 'read' });
  w.exec({ t: 'press', on: true });
  flush(w);
  w.exec({ t: 'connect' });
  hop(w);
  flush(w);
}
const instAt = (w: World) => w.client.installed?.gen.inst ?? null;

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

// [runs, reached..., broken...] for the faithful model, then the old behavior
const C4I_COUNTS: Record<string, number[][]> = {
  view: [
    [1882, 287, 112, 0, 0],
    [1882, 287, 112, 54, 1],
  ],
  // thin reach: an early press kept at a reboot needs a press act between a reboot's read and its first welcome, of the
  // held generation; the pin holds the shape
  press: [
    [1882, 5, 1880, 0, 0],
    [1882, 5, 1880, 4, 0],
  ],
};
describe('MODEL journaled client: the sweeps of the view as the store shows it, and the press', () => {
  it('a refused write still in the store, not the newest at its path: reached, its cites removed, and applying only the newest breaks the mint oracle', () => {
    const reach = ['mintFrom:olderRefused', 'mintCites:olderRefusedRemoved'];
    const laws = ['mintContext', 'supersedesHeld'];
    const checks = [mintContext, supersedesHeld];
    expect([
      tally(probes({}, checks), reach, laws),
      tally(probes({ mutant: 'onlyNewestRefusedInView' }, checks), reach, laws),
    ]).toEqual(C4I_COUNTS['view']);
  }, 1800000);
  it('an early press after a reboot kept by a welcome of the held generation: reached, and comparing with the session breaks readiness', () => {
    const reach = ['pressKeptAtReboot', 'readyButUnpressed'];
    const laws = ['readiness', 'readyAfterPress'];
    expect([
      tally(probes({}, [readiness]), reach, laws),
      tally(
        probes({ mutant: 'pressComparedWithSession' }, [readiness]),
        reach,
        laws,
      ),
    ]).toEqual(C4I_COUNTS['press']);
  }, 1800000);
});

// a clear with a batch in flight. The comparison's schedule in words: a peer's write, an
// own write c1@1 not landed, clear, the relay steps and releases the peer frame, `middle` (a delivery, a loss), then
// `last` (the land, a failure, a close), which returns the step the session should end at, then a release, then
// `then` (a fair end, a next boot and a settle), read after the release's results
type ClearSeen = {
  up: boolean;
  taken: string[];
  ended: string | null;
  changed: boolean;
};
function clearingRun(
  cfg: Cfg,
  middle: (w: World) => void,
  last: (w: World) => number,
  then?: (w: World) => void,
) {
  let seen = null as ClearSeen | null;
  let ended = null as string | null;
  let conns = 0;
  let call = 0;
  let endStep = 0;
  const state = (x: World) =>
    JSON.stringify([x.client.regs, x.client.seq, x.client.known], canonical);
  const { w, laws } = watched(cfg, (x) => {
    boot(x);
    x.exec({ t: 'peer', path: 'q', bump: false });
    put(x);
    x.exec({ t: 'wait' });
    x.exec({ t: 'clear' });
    call = x.step;
    x.exec({ t: 'relay' });
    x.exec({ t: 'persist', n: 9 });
    x.exec({ t: 'out' });
    const before = state(x);
    middle(x);
    const conn = x.relay.everConns[0];
    seen = {
      up: conn.up,
      taken: conn.taken.map((d) => d.t),
      ended: x.client.ended,
      changed: state(x) !== before,
    };
    endStep = last(x);
    x.exec({ t: 'release' });
    ended = x.client.ended;
    conns = x.relay.everConns.length;
    then?.(x);
  });
  const conn = w.relay.everConns[0];
  const at = conn.closedAt;
  return {
    seen,
    ended,
    closed:
      at === undefined
        ? 'up'
        : at === call
          ? 'at the call'
          : at === endStep
            ? 'at the ending'
            : at > call && at < endStep
              ? 'while clearing'
              : `at ${at}`,
    conns,
    handed: conn.log.filter((x) => 'up' in x && x.step >= call).length,
    waiters: w.waiters.map(settledText),
    wiped: w.storage.clears.length,
    laws,
  };
}
const deliverOne = (w: World) => w.exec({ t: 'deliver' });
const landNow = (w: World) => {
  w.exec({ t: 'land' });
  return w.step;
};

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

// a sweep shaped for the clearing window. A random prefix, a hop that brings a running boot to its welcome,
// half the time a peer's write, an own write and a clear in the next turn (so its batch is in flight), the peer frame
// made durable and released when there is one, random acts while clearing, then the land, a
// failure, a close then the land, or a crash, a few acts more and a release; a quiet application
const CLEARING_DRAWS: [number, (r: () => number) => Act][] = [
  [10, (r) => ({ t: 'relay', pick: r() })],
  [6, (r) => ({ t: 'persist', n: 1 + Math.floor(r() * 3) })],
  [8, () => ({ t: 'out' })],
  [12, () => ({ t: 'deliver' })],
  [6, (r) => ({ t: 'peer', path: pathOf(r()), bump: r() < 0.5 })],
  [6, () => ({ t: 'release' })],
  [3, (r) => ({ t: 'write', path: pathOf(r()), bump: false, schemaOk: true })],
  [2, () => ({ t: 'wait' })],
  [3, () => ({ t: 'drop' })],
  [3, () => ({ t: 'connect' })],
  [1, (r) => ({ t: 'cut', policy: r() < 0.6 ? 'replay' : 'discard' })],
  [1, () => ({ t: 'relayCrash' })],
  [1, () => ({ t: 'clear' })],
];
const CLEARING_TOTAL = CLEARING_DRAWS.reduce((n, [x]) => n + x, 0);
function clearingDraw(rng: () => number): Act {
  let x = rng() * CLEARING_TOTAL;
  const pick =
    CLEARING_DRAWS.find(([wt]) => (x -= wt) < 0) ?? CLEARING_DRAWS[0];
  return pick[1](rng);
}
function clearingSchedule(rng: () => number): Act[] {
  const acts = schedule(rng, 20 + Math.floor(rng() * 40), true);
  acts.push(
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
    { t: 'connect' },
    { t: 'relay', pick: 0.99 },
    { t: 'persist', n: 9 },
    { t: 'out' },
    { t: 'deliver' },
    { t: 'land' },
    { t: 'press', on: true },
    { t: 'release' },
  );
  // half the runs carry a peer frame to the clearing session (the comparison's schedule)
  const peer = rng() < 0.5;
  if (peer) acts.push({ t: 'peer', path: pathOf(rng()), bump: false });
  acts.push(
    { t: 'write', path: pathOf(rng()), bump: false, schemaOk: true },
    { t: 'clear' },
  );
  if (peer) acts.push({ t: 'persist', n: 9 }, { t: 'out' });
  const n = 3 + Math.floor(rng() * 12);
  for (let i = 0; i < n; i++) acts.push(clearingDraw(rng));
  const x = rng();
  acts.push(
    ...((x < 0.55
      ? [{ t: 'land' }]
      : x < 0.75
        ? [{ t: 'fail', landed: rng() < 0.5 }]
        : x < 0.92
          ? [{ t: 'close' }, { t: 'land' }]
          : [{ t: 'crash', inflightLands: rng() < 0.5 }]) as Act[]),
  );
  for (let i = 0; i < 4; i++) acts.push(clearingDraw(rng));
  acts.push({ t: 'release' });
  return acts;
}
const CLEARING_RUNS = 400;
function* clearingProbes(cfg: Cfg, checks: Check[], n = CLEARING_RUNS) {
  for (let s = 1; s <= n; s++) {
    const seed = s * 49999;
    yield run(cfg, seed, checks, { fixed: clearingSchedule(rngOf(seed)) });
  }
}
const CLEARING_REACH = [
  'clear:inflight',
  'clear:frameWhileClearing',
  'clear:lostWhileClearing',
  'clear:ended:cleared',
  'clear:ended:storage',
  'clear:ended:closed',
  'clear:closedThenLanded',
  'clear:pendingAfterClose',
];
const CLEARING_LAWS = ['clearEnding', 'clearingQuiet', 'closedAfterClear'];

// [runs, reached..., broken...] over the clearing sweep (CLEARING_REACH, then CLEARING_LAWS), the faithful
// model and each mutant of the clearing session
const C4J_COUNTS: Record<string, number[]> = {
  faithful: [400, 367, 145, 147, 210, 72, 61, 61, 43, 0, 0, 0],
  clearEndsAtCall: [400, 367, 0, 0, 210, 72, 61, 61, 0, 367, 85, 0],
  clearingAppliesFrames: [400, 367, 145, 147, 210, 72, 61, 61, 43, 0, 108, 0],
  clearingAnswers: [400, 367, 145, 147, 210, 72, 61, 61, 43, 0, 0, 145],
  // clearingQuiet 215 before the event log: the event `applied` also counts a frame taken that left the old fingerprint's
  // fields equal
  clearKeepsSending: [400, 367, 149, 147, 210, 72, 61, 61, 0, 283, 220, 238],
  clearingReconnects: [400, 367, 145, 147, 210, 72, 61, 61, 43, 0, 34, 34],
  clearingTells: [400, 367, 145, 147, 210, 72, 61, 61, 43, 0, 85, 0],
  clearNeverEnds: [400, 367, 145, 147, 210, 72, 61, 61, 43, 210, 0, 0],
  clearedOverStorage: [400, 367, 145, 147, 210, 72, 61, 61, 43, 72, 0, 0],
  closeKeepsWipe: [400, 367, 145, 147, 210, 72, 61, 61, 0, 61, 0, 0],
};
// the reach each faithful shape must keep (the last two for a close while clearing)
const CLEARING_MIN = [300, 100, 100, 150, 50, 40, 50, 30];
const C4J_KILLS: [string, Cfg, string][] = [
  [
    'the old behavior: a clear with a batch in flight ends the session and closes its connection at the call',
    { mutant: 'clearEndsAtCall' },
    'clearEnding',
  ],
  [
    'a clearing session that applies an arriving peer frame',
    { mutant: 'clearingAppliesFrames' },
    'clearingQuiet',
  ],
  [
    'a clearing session that answers an arriving frame with a hello',
    { mutant: 'clearingAnswers' },
    'closedAfterClear',
  ],
  [
    'a clear that neither stops nor ends the session: it keeps its connection and hands its pending writes over',
    { mutant: 'clearKeepsSending' },
    'closedAfterClear',
  ],
  [
    'a clearing session that reconnects after its connection was lost',
    { mutant: 'clearingReconnects' },
    'closedAfterClear',
  ],
  [
    'a clearing session that tells the application',
    { mutant: 'clearingTells' },
    'clearingQuiet',
  ],
  [
    'a clearing session that never ends after the wipe',
    { mutant: 'clearNeverEnds' },
    'clearEnding',
  ],
  [
    'a clearing session that ends cleared though the batch in flight failed first',
    { mutant: 'clearedOverStorage' },
    'clearEnding',
  ],
  [
    'the model before the close rule: a close while clearing keeps the wipe, stored when the batch in flight lands',
    { mutant: 'closeKeepsWipe' },
    'clearEnding',
  ],
];
describe('MODEL journaled client: the sweeps of a clear that ends at its answer', () => {
  it('every law holds over the clearing sweep, with and without the flag, and each clearing shape is reached at its minimum', () => {
    for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[]) {
      const ps = [...clearingProbes(cfg, ALL)];
      expect(collect(ps).examples).toEqual([]);
      const n = tally(ps, CLEARING_REACH, CLEARING_LAWS);
      expect(n).toEqual(C4J_COUNTS['faithful']);
      CLEARING_MIN.forEach((m, i) =>
        expect(n[i + 1]).toBeGreaterThanOrEqual(m),
      );
    }
  }, 1800000);
  it.each(C4J_KILLS)(
    '%s breaks its law over the clearing sweep',
    (_, cfg, law) => {
      const checks = [clearingLaws, leftAlone];
      const n = tally(
        clearingProbes(cfg, checks),
        CLEARING_REACH,
        CLEARING_LAWS,
      );
      expect(n).toEqual(C4J_COUNTS[cfg.mutant as string]);
      const at = 1 + CLEARING_REACH.length + CLEARING_LAWS.indexOf(law);
      expect(n[at]).toBeGreaterThan(0);
    },
    1800000,
  );
});

// `close()` while clearing. The comparison's schedule in words: boot, install, a
// peer's write, an own write p with its append out, clear, close, then `after` (the land, a failure, a crash), a
// crash, the next boot loads and reads, then a fair settle. What the next boot shows is read from that FRESH boot
function closeWhileClearing(cfg: Cfg, after: (w: World) => void) {
  let key = '';
  let origin1 = '';
  let ended1 = null as string | null;
  let next = { origin: '', pending: false };
  const { w, laws } = watched(cfg, (x) => {
    boot(x);
    x.exec({ t: 'peer', path: 'q', bump: false });
    put(x);
    x.exec({ t: 'wait' });
    x.exec({ t: 'clear' });
    x.exec({ t: 'close' });
    ended1 = x.client.ended;
    after(x);
    const mine = (x.storage.submitted ?? []).filter((y) => y.boot === 1);
    for (const y of mine) {
      if (y.r.k === 'born') origin1 = y.r.origin;
      if (y.r.k === 'write') key = writeKey(y.r.w);
    }
    if (x.boot === 1) crash(x);
    x.exec({ t: 'load' });
    x.exec({ t: 'read' });
    const j = x.client.journal;
    next = {
      origin: x.client.origin,
      pending: !!j && isPending(j.durableState, key),
    };
    x.settle();
  });
  const sent = w.relay.everConns
    .filter((c) => (w.connBoot.get(c.id) ?? 0) > 1)
    .some((c) =>
      c.log.some(
        (y) => 'up' in y && y.up.t === 'env' && writeKey(y.up.w) === key,
      ),
    );
  return {
    ended: ended1,
    next: next.origin === origin1 ? 'same origin' : 'first boot',
    pending: next.pending,
    sent,
    wipedBy1: (w.storage.wipedBy ?? []).filter((b) => b === 1).length,
    laws,
  };
}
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
