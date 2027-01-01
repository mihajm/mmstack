/**
 * MODEL "resume": how a convergence engine continues a writer from its journal. A design record: it tests no library code and
 * imports nothing.
 *
 * The world: a relay holding one room, a peer P that may bump at every path, and one journaled writer with
 * origin `c` that keeps its origin across boots. The writer's journal holds `write`, `seed`, `acked`,
 * `judged` and `adopted` records in groups; a flush makes the next group durable; a crash keeps the durable
 * prefix only, drops the connection and every queue, and boots a fresh engine from the fold. Nothing is sent
 * before its record is durable and sends leave in journal order. Every generation carries `lineage`,
 * `index` and `replayBase` on the room, on every welcome and on every `adopted` record.
 *
 * Under test (each carries its broken variants, run by the spec):
 *  - the fold: a reducer `step(state, record)` over
 *    a plain state, read through a view: floors, the version high-water, the clock high-water, the pending tail
 *    with each entry's generation, and what `restore` registers. Its oracle is the two-pass fold that reads
 *    groups (the rule as first written), kept as `foldByGroups` with no mutant;
 *  - the client's install: the own evidence it puts on an `adopted` record, and eligibility;
 *  - the engine: stamping from the holder's floors and its live siblings; `restore` (it registers what the fold hands it as its own unacknowledged writes and announces nothing);
 *    minting a seed.
 *
 * Rules the model takes:
 *  - stamping: max(floor there, highest live sibling in the writer's view) plus one for a bump; a write cites
 *    every live sibling in its view; a register keeps one sibling per origin and a newer stamp of an origin
 *    replaces the older one whatever it cites. A delete is a write whose sibling is a tombstone. An envelope
 *    holds one op, or two at two different paths, each stamped by this rule at its own path from the same
 *    view; the envelope's bump applies to each.
 *  - the relay judges every op of an envelope: it refuses the envelope when any op is above the room's
 *    baseline at its path and the writer may not bump there ('epoch-bump'), and admits it when every op is at
 *    or below; the baseline is the highest epoch admitted at the path.
 *    A replay cut keeps every register but a droppable tombstone and drops that tombstone's baseline with it; a
 *    discard cut installs a supplied seed that holds none of `c`'s siblings; an eviction starts a new, empty
 *    lineage.
 *  - a write's generation is its binding: the generation of the journal's last `adopted` record when the
 *    write was recorded; a write recorded before any `adopted` is bound by the first one after it, and is sent only after that install. At the install of another generation, a pending write continues iff its lineage is the
 *    room's and its index is at or above the welcome's `replayBase`; otherwise it is judged
 *    'discarded' and never sent.
 *  - own evidence: a snapshot welcome's `adopted` record carries, for every path at
 *    which the snapshot holds a sibling of `c`, that sibling's epoch. The `adopted` of another generation
 *    replaces the whole evidence by its own (an empty welcome's by nothing); an `adopted` of the generation
 *    already held changes nothing, snapshot or up-to-date.
 *  - the floor at a path is the highest of (1) the evidence there and (2) the epoch there of every own write of
 *    the current generation with no `judged` record, bumped or carried, over every record submitted in this
 *    boot. A write belongs to the current generation when it was recorded after that generation's `adopted`, or
 *    was pending at it and not acked by the end of that install's group; an acked write of an older generation
 *    does not count. The entries a seed carries never count; the seed and its dependents count as any
 *    write. This is the oracle's statement.
 *  - the same rule one record at a time, which `step` is: the state holds the generation,
 *    a bit "the last `adopted` changed the generation", the evidence, the settled floor (per path, the highest
 *    epoch of the acked own writes that count), the pending tail with each write's binding, the pending seed
 *    and the pending writes it carries, and both high-waters; nothing per acked or judged write. An `adopted`
 *    of another generation, or the first: the evidence becomes the record's own, the settled floor is emptied,
 *    the bit is set; of the generation held: the bit is cleared. An `acked` takes the write out of the tail and
 *    raises the settled floor at every op's path to that op's epoch, unless it carries the receipt flag while
 *    the bit is set, or a seed carries the write. A `judged` takes it out and counts nowhere. The floor at a
 *    path is the highest of the evidence, the settled floor and every op there of the pending writes no seed
 *    carries (a seed's own epoch is 0).
 *  - the receipt flag: an `acked` record written from a welcome's receipts carries `receipt: true`, at
 *    every install; one written from the relay's answer to the write carries none.
 *  - a send waits for its record's place in the journal to be durable; that place is the journal's
 *    answer to the submit, not a field of the fold.
 *  - the engine is given the holder and keeps no floor of its own; it asks at every stamp.
 *  - `restore` takes the pending own envelopes in journal order (with a seed pending: the seed and the writes
 *    recorded after it, never the entries the seed carries), the version high-water and the clock high-water.
 *    It registers the envelopes as its own unacknowledged writes; every later install replays those over its
 *    snapshot, and an ack or a verdict settles one. The next version is one above the high-water, tail or not;
 *    the next stamp is above the clock high-water, the highest stamp of any own `write` or `seed` record.
 *  - a seed: registers and the own unacknowledged writes dropped, then one root `set`, no cites, no clears,
 *    epoch 0, `seed: true`, the boot's schema version when it has one.
 *
 * Laws, each check named by the id a violation carries. Every oracle
 * reads what was delivered (sent, admitted, refused, received, what an engine stamps) or what the schedule says
 * (mints, boots, loads, installs, cuts, and which records a crash kept: the journal is assumed), never the
 * fold's or the engine's fields.
 *  - E1, read at the relay at every op it admits: whenever it admits an own op at a path, the op's epoch is
 *    not below the epoch of `c`'s sibling it replaces there, in any generation. The sibling is read from a
 *    witness the relay keeps by code of its own, from its log of admissions and cuts: one sibling per
 *    origin per path; an admitted
 *    op with a newer stamp than its origin's sibling replaces it and removes the dots it cites; a replay cut
 *    clears a path whose witness holds no set and fewer than two deletes; a discard cut removes `c`'s siblings;
 *    an eviction clears it. It shares nothing with `applyOp`.
 *  - E2, a differential: the same history run twice; one run lives on, the other crashes at its
 *    end with every record durable. 'E2.version' and 'E2.epoch' (every op's path, epoch and cites); stamps are
 *    never compared, and a cited own dot is named by its version, since its stamp may differ. A held
 *    edit at every path,
 *    plain and bumped (the lived run commits it in its boot frontier, which holds nothing, as a held edit does);
 *    then, in a fresh pair, after both runs hold the room's registers (the lived one by a requested snapshot, the
 *    resumed one by its welcome), a commit in the view its boot opened with, one from a fork opened then, a plain write and a
 *    bump at every path, one kind per pair. Taken at the end of every history and after one step inside it,
 *    including a point at which the next welcome mints a seed. It shows that a crash is invisible to the next
 *    write. It does not show the floors rule is right: both runs fold the same records with the same rules, so a
 *    wrong rule is wrong in both; E1 and E7, judged at the relay, show that.
 *  - E3: 'E3.probe', at every durable prefix a fresh engine's next version is above every version in a stored
 *    durable record; 'E3.contents', no version is sent with two contents; 'E3.remint', a version once sent is
 *    never minted again.
 *  - E4: 'E4.probe', at every durable prefix a fresh engine's next stamp, with the wall clock at 0, is
 *    above every stamp in a stored durable `write` or `seed` record; 'E4.send', no stamp is sent for two
 *    versions; read at the relay on every own envelope it receives: 'E4.order', its stamp is above the stamp of
 *    every own envelope received before it with a lower version; 'E4.cites', its stamp is above the stamp of
 *    every dot it cites.
 *  - E5 (after a refused write's effect is removed by a snapshot, the next write at its path is
 *    stamped from the live siblings alone): judged at the mint of every own op at a path where a refusal of
 *    an own write there was received before the last snapshot loaded in the mint's boot and none since. Its
 *    expected epoch is the highest epoch of a register built from that snapshot and every own write the client
 *    still holds over it (pending at the snapshot or minted since, neither refused nor discarded, none minted
 *    before a seed), plus one for a bump: a write in the live view is stamped exactly that; a fork commit, whose
 *    view holds fewer siblings, is stamped at most that. A boot that loaded no snapshot removed nothing
 *    from its registers, so a held edit is not E5's subject, nor is a write before the first adoption.
 *  - E6: every seed minted has the seed's shape (one root `set`, no cites, epoch 0), whatever floors and registers held before it.
 *  - E7, read at the relay at every op that refuses the envelope: a plain own write is never refused
 *    'epoch-bump' at a path, unless (i) the client's own live
 *    sibling at that path, at this write's mint, is a write the relay refused. The live sibling is decided
 *    from the schedule: the newest own write at the path that the minting boot held (minted in it before this
 *    one, or minted earlier and still pending when the boot began), unless a seed was minted since or a snapshot
 *    loaded in that boot after the write was settled and before this mint removed it; or (ii) the binding case: this
 *    write's binding is not the room's generation and it continues there by eligibility. The binding is the generation
 *    of the last install the journal kept at the mint, or the first after it for a write before any install.
 *    Each excuse (ii) is checked to be past a replay cut that dropped a tombstone at the path (the spec asserts
 *    every one is). Each refusal also counts what the earlier rule, a search of every refused own write minted
 *    before it and refused at that path, would have excused; the spec asserts the two agree on every clean
 *    history.
 *  - F.same: at every durable prefix and at the end of every history, the reducer and `foldByGroups`
 *    agree on the floor at every path, the pending set, the tail's order and bindings, the pending seed and
 *    what it carries, the generation, both high-waters and what `restore` takes. Judged unless the mutant is
 *    one of the reducer's.
 *  - F.bounded, read from the state's shape and not from its field names: at every durable prefix the state
 *    has exactly the fields listed above (generation, bit, evidence, settled floor, tail, seed, carried set,
 *    both high-waters) and no other; the tail holds each write the durable records leave pending (a `write`
 *    or `seed` with no `acked` or `judged`) at most once, with that record's envelope, its binding and the
 *    mute mark only; the carried set and the seed name pending writes only, each once; the evidence and the
 *    settled floor hold one epoch per path; every other field is a scalar.
 *  - F.snapshot: at the end of every history, the state is plain data after every group of the journal; its
 *    `structuredClone` at each such prefix, stepped through the records after it, equals the fold of the whole
 *    list, and so does the state the client stepped record by record.
 *
 * ABSTRACTIONS:
 *  - paths are flat: '' (the root), 'a', 'b'; a root write is one more register, so generated clears exist only
 *    in the broken seed. A write holds one op, or two at two different paths (a fifth of the random sweep's
 *    writes, drawn from a stream of its own); no other generator and no pin but the two-op ones mints two.
 *    A root op is always a `set`. Deletes are written at 'a' and 'b' only, by `c` and by P; P's write
 *    cites every live sibling in the room, so two deletes share a register only when `c`'s delete is concurrent
 *    with P's (a held edit or a fork commit).
 *  - a tombstone is droppable at a replay cut when its register holds no `set` and fewer than two deletes; no
 *    root set masks it (the root's content is not modeled), and the cut's refusal of a root without a live set
 *    is not modeled. A discard cut's supplied seed is P's live siblings, with their epochs as baselines, plus a
 *    P root `set` when P has none there.
 *  - a value is a content token minted once per envelope; no store is modeled.
 *  - stamps are integers; next = max(high + 1, wall); observe takes the max. A crash may move the wall back.
 *  - remote writes reach the client only through snapshots (a welcome or a requested snapshot); there is no
 *    live receive. The peer's clock may run far ahead.
 *  - one connection at a time; a cut or an eviction drops it; both channels are FIFO and a disconnect drops
 *    what is in them. A welcome carries the room's registers and `c`'s receipts for the lineage, or, when the
 *    room's registers equal what the client last loaded in this boot in the same generation, is up-to-date and
 *    carries the receipts only. There is no delta welcome, and a boot holds no store, so a boot's first welcome
 *    to a room that is not empty is a snapshot.
 *  - bundled steps: an install's `adopted` and its receipts and verdicts are one group, a seed and its `adopted`
 *    one group; a crash falls between groups, never inside one. A load is one step with its submit.
 *  - the opening: the room exists and P has written; in a quarter of the seeds the client then writes one to
 *    three times (with flushes and crashes between) before its first connect; then it connects and installs.
 *  - a fork is a view frontier on the engine's ingest sequence, and a load leaves a write the engine held at
 *    its place in it, so a fork that lives across a snapshot cites what it had seen (a crash ends a fork: E2
 *    compares none that was open across it); a boot opens one before `restore`, and every
 *    write before the boot's first welcome is minted in it (a held edit).
 *  - no cut and no eviction while a seed is pending, no cut of an empty room; P does not write into an empty
 *    room. That composition is judged in the client model, at its relay, once its floors follow this rule.
 *  - the fold is a reducer over a plain state; a snapshot of the state stands for any prefix (F.snapshot), so
 *    an acked write need not be kept for its epoch. What a compaction may drop from the journal is the client
 *    model's subject. The World keeps the fold of every record submitted and the fold of the durable prefix,
 *    each stepped as records are submitted or made durable; a crash keeps the durable one.
 *  - the generator draws single steps only, with one of seven weight profiles per seed (writes in a fork view,
 *    a favored path, reconnects, crashes around installs, replay cuts, tombstones); 180 steps, 2000 seeds; P
 *    deletes in 30% of its writes at 'a' and 'b'. A second generator, the hunt (delete-heavy, no path
 *    may bump, three runs of steps that cut, install and crash), runs 1500 seeds of 70 steps in each of four
 *    forms, with the same peer deletes. A third, the receipt generator (two receipt schedules, at
 *    most 40 steps), runs 300 seeds: per seed one schedule, the path, how the echo is lost (a drop, a crash,
 *    the cut itself) and where the crash falls, with peer and own noise at the other paths. Each generator has
 *    its own rng; the second op's stream leaves every step the random sweep draws as it was.
 *
 * NON-COVERAGE:
 *  - citation checks at the relay, the cite pre-check, lineages a checkpoint restore makes, schema refusals,
 *    every verdict but 'epoch-bump' and 'discarded'.
 *  - conflicts, `answered`, reports, readiness, carried conflicts, seed fates other than acked and still pending.
 *  - the op log flush before a seed, the engine's ingest sequence across a seed, `recentLocal`,
 *    `hydrate`'s watermark, subscriber delivery ("restore announces nothing").
 *  - more than one tab, more than one peer, an origin per boot; the relay's tombstone budget and when a cut
 *    fires.
 *
 * MUTANTS: each is run over the random histories and must turn its named check red; the table below the pins
 * names them. 'noEvidence' is the rule without evidence put back. 'evidenceLoweredSameGen' LOWERS or drops the evidence at
 * a same-generation install (the evidence does not change inside a generation); it is red on E2 only (the
 * resumed run installs the generation again, the lived one does not), thin in the sweep, and pinned. Also:
 * 'loadNoObserve' (E4.cites, nothing else); 'clockNotRestored' now also turns E4.order red (its E2.stamp
 * row is gone with the check); 'applyLosesOwn' breaks `applyOp`'s same-origin replacement so the room's register
 * loses `c`'s sibling, and E1 is red from the witness; 'applyKeepsOwn' keeps the older own sibling beside the
 * newer, and E7 is red where the earlier excuse search would have excused it; 'cutGuardThree' is a
 * predicted survivor (the replay cut's guard at three deletes), red on E1 once P deletes. A restore that does not
 * observe the restored envelopes is equivalent to the clean model (each is a durable record under the clock
 * high-water) and is not kept.
 *
 * The fold's mutants live in `step` (or its view) now. Re-expressed with a different reach: 'floorKeptAfterJudged'
 * raises the settled floor at the `judged`, so an `adopted` of another generation empties it (the two-pass form
 * kept it across generations); 'highWaterIgnoresJudged' lowers the high-water to the tail's at a `judged` of the
 * highest version; 'floorsClearedSameGen' and 'replayedNotCounted' mute the tail entries the `adopted` finds.
 * New with the reducer: 'receiptCountsAtAdopt' (the flag ignored while the bit is set; E7 at a dropped
 * tombstone), 'receiptNeverCounts' and 'bitNotCleared' (E1, a held edit after a reboot; each thin in the
 * random sweep, so the receipt generator reaches them on purpose: each is red there in every seed that reaches
 * its schedule, asserted at 20 or more), 'settledKeptAcrossGen' (E7), 'stepKeepsSettled' (the epochs of acked
 * writes kept in a set of the state's own: it stamps the same and is red on F.bounded only).
 *
 * Also: 'archiveSettled' is an executed survivor (every settled version kept in
 * a list, `archive`), with three forms a field-name check misses: 'archiveNested' (a nested object), an
 * 'archiveString' that grows, 'archiveByPath' (lists of epochs keyed by path); each stamps the same and is red
 * on F.bounded only, in every seed of the sweep. 'firstOpOnly' counts only an envelope's first op, in the
 * pending term and in the settled floor; it is red on E1.
 *
 * SETTLED:
 *  - E2 compares version, epoch and cites, never stamps, and no longer skips a crash point at which the next
 *    welcome would mint a seed; the schedule that showed it is pinned (stamps differ, nothing else does).
 *  - E4 is widened to 'E4.order' and 'E4.cites', read at the relay.
 *  - E7's first exception is read from the live own sibling, not from history.
 *  - E1's witness is the relay's own.
 *  - reach: P deletes; a write before the first adoption.
 *  - the floors are a fold one record at a time, with the receipt flag and the bit;
 *    F.same shows it agrees with the two-pass rule.
 *
 * Also checked:
 *  - F.bounded reads the state's shape (above); the check that collected numbers under the key `version` is
 *    gone.
 *  - the receipt rules are reached on purpose by the receipt generator.
 *  - envelopes with two ops; the relay judges each op; E2 compares every op.
 *  - E5 for a fork commit is "at most" the live-sibling expectation, not "equal".
 *
 * OPEN: none.
 *
 * ASSUMPTIONS: the journal's laws: a crash keeps an ordered durable prefix of groups; the two send rules above
 * hold in the client; one writer per journal; the generation fields as the relay writes them.
 */

export {};

type Path = '' | 'a' | 'b';
const PATHS: readonly Path[] = ['', 'a', 'b'];
const OWN = 'c';
const PEER = 'p';

type Law = 'E1' | 'E2' | 'E3' | 'E4' | 'E5' | 'E6' | 'E7' | 'F';
type Check =
  | 'F.same'
  | 'F.bounded'
  | 'F.snapshot'
  | 'E1'
  | 'E2.version'
  | 'E2.epoch'
  | 'E3.probe'
  | 'E3.contents'
  | 'E3.remint'
  | 'E4.probe'
  | 'E4.send'
  | 'E4.order'
  | 'E4.cites'
  | 'E5'
  | 'E6'
  | 'E7';
const lawOf = (c: Check): Law =>
  c.startsWith('F.') ? 'F' : (c.slice(0, 2) as Law);
type Mutant =
  | 'none'
  | 'bumpedOnlyFold'
  | 'floorKeptAfterJudged'
  | 'floorDroppedForAcked'
  | 'highWaterOnlyWithTail'
  | 'clockNotRestored'
  | 'seedCites'
  | 'seedTakesFloor'
  | 'floorsKeptAcrossGen'
  | 'floorsClearedSameGen'
  | 'foldDurableOnly'
  | 'highWaterIgnoresJudged'
  | 'sendBeforeDurable'
  | 'clockIgnoresSeed'
  | 'seedNoMark'
  | 'seedNoSchema'
  | 'floorFromLiveOnly'
  | 'noEvidence'
  | 'evidenceInMemory'
  | 'evidenceLoweredSameGen'
  | 'evidenceKeptAcrossGen'
  | 'replayedNotCounted'
  | 'restoreRegistersCarried'
  | 'upToDateClearsEvidence'
  | 'seedCountsCarried'
  | 'noEligibility'
  | 'loadNoObserve'
  | 'applyLosesOwn'
  | 'applyKeepsOwn'
  | 'cutGuardThree'
  | 'receiptCountsAtAdopt'
  | 'receiptNeverCounts'
  | 'bitNotCleared'
  | 'settledKeptAcrossGen'
  | 'stepKeepsSettled'
  | 'archiveSettled'
  | 'archiveNested'
  | 'archiveString'
  | 'archiveByPath'
  | 'firstOpOnly';
type Cfg = { readonly mutant: Mutant };
const CLEAN: Cfg = { mutant: 'none' };
type Policy = 'replay' | 'discard';
type Kind = 'set' | 'delete' | 'clear';

type GenId = {
  readonly gen: number;
  readonly lineage: number;
  readonly index: number;
};
type Dot = { readonly origin: string; readonly stamp: number };
type Op = {
  readonly path: Path;
  readonly kind: Kind;
  readonly epoch: number;
  readonly cites: readonly Dot[];
};
type Env = {
  readonly origin: string;
  readonly version: number;
  readonly stamp: number;
  readonly bump: boolean;
  readonly ops: readonly Op[];
  readonly content: number;
  readonly seed?: true;
  readonly schema?: number;
};
type Sib = {
  readonly origin: string;
  readonly version: number;
  readonly stamp: number;
  readonly epoch: number;
  readonly kind: Kind;
};
type Regs = ReadonlyMap<Path, readonly Sib[]>;
type Evidence = ReadonlyMap<Path, number>;

type Rec =
  | { readonly k: 'write'; readonly env: Env }
  | {
      readonly k: 'seed';
      readonly env: Env;
      readonly carried: readonly number[];
    }
  | { readonly k: 'acked'; readonly version: number; readonly receipt?: true }
  | { readonly k: 'judged'; readonly version: number; readonly verdict: string }
  | {
      readonly k: 'adopted';
      readonly gen: GenId;
      readonly evidence?: Evidence;
    };
type Stored = { readonly rec: Rec; readonly group: number };

const named = (ds: readonly Dot[], s: Dot): boolean =>
  ds.some((d) => d.origin === s.origin && d.stamp === s.stamp);
const dotOf = (s: Dot): Dot => ({ origin: s.origin, stamp: s.stamp });
const topEpoch = (sibs: readonly { readonly epoch: number }[]): number =>
  sibs.reduce((m, s) => Math.max(m, s.epoch), 0);

const applyOp = <S extends Sib>(
  sibs: readonly S[],
  next: S,
  cited: readonly Dot[],
  m: Mutant,
): S[] => {
  const mine = sibs.find((s) => s.origin === next.origin);
  if (mine !== undefined && mine.stamp >= next.stamp) return [...sibs];
  if (m === 'applyKeepsOwn')
    return [...sibs.filter((s) => !named(cited, s)), next];
  if (m === 'applyLosesOwn' && mine !== undefined)
    return sibs.filter((s) => s.origin !== next.origin && !named(cited, s));
  return [
    ...sibs.filter((s) => s.origin !== next.origin && !named(cited, s)),
    next,
  ];
};

const sibOf = (env: Env, op: Op): Sib => ({
  origin: env.origin,
  version: env.version,
  stamp: env.stamp,
  epoch: op.epoch,
  kind: op.kind,
});

// ---------------------------------------------------------------- the fold (under test): a reducer over records

type TailEntry = { readonly env: Env; readonly bind: GenId | null };
type Fold = {
  readonly floors: ReadonlyMap<Path, number>;
  readonly versionHigh: number;
  readonly clockHigh: number;
  readonly tail: readonly TailEntry[];
  readonly resume: readonly Env[];
  readonly seed: (TailEntry & { readonly carried: readonly number[] }) | null;
  readonly gen: GenId | null;
  readonly pending: ReadonlySet<number>;
};

// The state is plain data: a snapshot of it stands for the records it folded.
type At = { readonly path: Path; readonly epoch: number };
type Entry = TailEntry & { readonly muted?: true };
type State = {
  readonly gen: GenId | null;
  readonly changed: boolean;
  readonly evidence: readonly At[];
  readonly settled: readonly At[];
  readonly tail: readonly Entry[];
  readonly seed: number | null;
  readonly carried: readonly number[];
  readonly versionHigh: number;
  readonly clockHigh: number;
  readonly kept?: readonly (At & { readonly version: number })[];
  readonly archive?: readonly number[];
  readonly history?: Hist;
  readonly trail?: string;
  readonly byPath?: { readonly [p in Path]?: readonly number[] };
};
// the fields the archive mutants grow: a nested object, a string, lists keyed by path
type Hist = { readonly last: number; readonly before?: Hist };
const STATE_FIELDS: readonly string[] = [
  'gen',
  'changed',
  'evidence',
  'settled',
  'tail',
  'seed',
  'carried',
  'versionHigh',
  'clockHigh',
];
const INITIAL: State = {
  gen: null,
  changed: false,
  evidence: [],
  settled: [],
  tail: [],
  seed: null,
  carried: [],
  versionHigh: 0,
  clockHigh: 0,
};

const raise = (xs: readonly At[], path: Path, epoch: number): At[] => {
  const old = xs.find((x) => x.path === path);
  if (old !== undefined && old.epoch >= epoch) return [...xs];
  return [...xs.filter((x) => x.path !== path), { path, epoch }];
};
const atsOf = (ev: Evidence | undefined): At[] =>
  [...(ev ?? [])].map(([path, epoch]) => ({ path, epoch }));

const REDUCER_MUTANTS: ReadonlySet<Mutant> = new Set<Mutant>([
  'bumpedOnlyFold',
  'floorKeptAfterJudged',
  'floorDroppedForAcked',
  'clockIgnoresSeed',
  'floorsKeptAcrossGen',
  'floorsClearedSameGen',
  'highWaterIgnoresJudged',
  'noEvidence',
  'evidenceLoweredSameGen',
  'evidenceKeptAcrossGen',
  'replayedNotCounted',
  'restoreRegistersCarried',
  'upToDateClearsEvidence',
  'seedCountsCarried',
  'receiptCountsAtAdopt',
  'receiptNeverCounts',
  'bitNotCleared',
  'settledKeptAcrossGen',
  'stepKeepsSettled',
  'firstOpOnly',
]);

const opsOf = (env: Env, m: Mutant): readonly Op[] =>
  m === 'firstOpOnly' ? env.ops.slice(0, 1) : env.ops;

const leave = (s: State, v: number, m: Mutant): State => {
  const out: State = {
    ...s,
    tail: s.tail.filter((x) => x.env.version !== v),
    carried: s.carried.filter((c) => c !== v),
    seed: s.seed === v ? null : s.seed,
  };
  if (m === 'archiveSettled')
    return { ...out, archive: [...(s.archive ?? []), v] };
  if (m === 'archiveNested')
    return {
      ...out,
      history: {
        last: v,
        ...(s.history === undefined ? {} : { before: s.history }),
      },
    };
  if (m === 'archiveString') return { ...out, trail: `${s.trail ?? ''}${v};` };
  if (m === 'archiveByPath') {
    const by: { [p in Path]?: readonly number[] } = { ...s.byPath };
    for (const op of s.tail.find((x) => x.env.version === v)?.env.ops ?? [])
      by[op.path] = [...(by[op.path] ?? []), op.epoch];
    return { ...out, byPath: by };
  }
  return out;
};

const step = (s: State, rec: Rec, m: Mutant): State => {
  switch (rec.k) {
    case 'write':
    case 'seed': {
      const env = rec.env;
      const clock =
        rec.k === 'seed' && m === 'clockIgnoresSeed'
          ? s.clockHigh
          : Math.max(s.clockHigh, env.stamp);
      const next: State = {
        ...s,
        versionHigh: Math.max(s.versionHigh, env.version),
        clockHigh: clock,
        tail: [...s.tail, { env, bind: s.gen }],
      };
      if (rec.k === 'write') return next;
      return {
        ...next,
        seed: env.version,
        carried: [
          ...s.carried,
          ...rec.carried.filter((c) => !s.carried.includes(c)),
        ],
      };
    }
    case 'acked': {
      const v = rec.version;
      const x = s.tail.find((e) => e.env.version === v);
      if (x === undefined) return s;
      const out = leave(s, v, m);
      const receipt = rec.receipt === true;
      const skip =
        x.muted === true ||
        v === s.seed ||
        (s.carried.includes(v) && m !== 'seedCountsCarried') ||
        (m === 'bumpedOnlyFold' && !x.env.bump) ||
        m === 'floorDroppedForAcked' ||
        (receipt && m === 'receiptNeverCounts') ||
        (receipt && s.changed && m !== 'receiptCountsAtAdopt');
      if (skip) return out;
      if (m === 'stepKeepsSettled')
        return {
          ...out,
          kept: [
            ...(s.kept ?? []),
            ...x.env.ops.map((op) => ({
              version: v,
              path: op.path,
              epoch: op.epoch,
            })),
          ],
        };
      return {
        ...out,
        settled: opsOf(x.env, m).reduce(
          (acc, op) => raise(acc, op.path, op.epoch),
          s.settled,
        ),
      };
    }
    case 'judged': {
      const v = rec.version;
      const x = s.tail.find((e) => e.env.version === v);
      if (x === undefined) return s;
      const out = leave(s, v, m);
      if (m === 'highWaterIgnoresJudged' && v === s.versionHigh)
        return {
          ...out,
          versionHigh: out.tail.reduce((h, e) => Math.max(h, e.env.version), 0),
        };
      if (
        m === 'floorKeptAfterJudged' &&
        x.muted !== true &&
        v !== s.seed &&
        !s.carried.includes(v)
      )
        return {
          ...out,
          settled: x.env.ops.reduce(
            (acc, op) => raise(acc, op.path, op.epoch),
            s.settled,
          ),
        };
      return out;
    }
    case 'adopted': {
      const other = s.gen === null || rec.gen.gen !== s.gen.gen;
      const own =
        m === 'noEvidence' || m === 'floorsKeptAcrossGen'
          ? []
          : atsOf(rec.evidence);
      if (other) {
        const bound =
          s.gen === null
            ? s.tail.map((e) => (e.bind === null ? { ...e, bind: rec.gen } : e))
            : m === 'replayedNotCounted'
              ? s.tail.map((e) => ({ ...e, muted: true as const }))
              : s.tail;
        const evidence =
          m === 'evidenceKeptAcrossGen'
            ? own.reduce((acc, x) => raise(acc, x.path, x.epoch), s.evidence)
            : own;
        const keep =
          m === 'settledKeptAcrossGen' || m === 'floorsKeptAcrossGen';
        return {
          ...s,
          gen: rec.gen,
          changed: m !== 'floorsKeptAcrossGen',
          evidence,
          settled: keep ? s.settled : [],
          tail: bound,
          ...(m === 'stepKeepsSettled' ? { kept: [] } : {}),
        };
      }
      const same: State = {
        ...s,
        gen: rec.gen,
        changed: m === 'bitNotCleared' ? s.changed : false,
      };
      if (m === 'floorsClearedSameGen')
        return {
          ...same,
          evidence: [],
          settled: [],
          tail: s.tail.map((e) => ({ ...e, muted: true as const })),
          ...(s.kept === undefined ? {} : { kept: [] }),
        };
      if (m === 'evidenceLoweredSameGen' && rec.evidence !== undefined)
        return { ...same, evidence: own };
      if (m === 'upToDateClearsEvidence' && rec.evidence === undefined)
        return { ...same, evidence: [] };
      return same;
    }
  }
};

const reduceLog = (log: readonly Stored[], m: Mutant): State =>
  log.reduce((s, { rec }) => step(s, rec, m), INITIAL);

const viewOf = (s: State, m: Mutant): Fold => {
  const floors = new Map<Path, number>();
  const lift = (p: Path, e: number): void => {
    floors.set(p, Math.max(floors.get(p) ?? 0, e));
  };
  for (const x of [...s.evidence, ...s.settled, ...(s.kept ?? [])])
    lift(x.path, x.epoch);
  for (const e of s.tail) {
    const v = e.env.version;
    if (e.muted === true || v === s.seed) continue;
    if (s.carried.includes(v) && m !== 'seedCountsCarried') continue;
    if (m === 'bumpedOnlyFold' && !e.env.bump) continue;
    for (const op of opsOf(e.env, m)) lift(op.path, op.epoch);
  }
  const tail = s.tail.map(({ env, bind }) => ({ env, bind }));
  const at = tail.findIndex((x) => x.env.version === s.seed);
  const entry = at < 0 ? undefined : tail[at];
  return {
    floors,
    versionHigh: s.versionHigh,
    clockHigh: s.clockHigh,
    tail,
    resume: tail
      .filter((_, i) => at < 0 || m === 'restoreRegistersCarried' || i >= at)
      .map((x) => x.env),
    seed: entry === undefined ? null : { ...entry, carried: s.carried },
    gen: s.gen,
    pending: new Set(tail.map((x) => x.env.version)),
  };
};

const fold = (log: readonly Stored[], cfg: Cfg): Fold =>
  viewOf(reduceLog(log, cfg.mutant), cfg.mutant);

// The oracle for F.same: the floors rule as first written, over the whole list in two passes. It reads
// groups (the last record of the install that adopted the generation held) and carries no mutant.
const lastOfGroup = (log: readonly Stored[], i: number): number => {
  let j = i;
  while (j + 1 < log.length && log[j + 1]!.group === log[i]!.group) j++;
  return j;
};

const foldByGroups = (log: readonly Stored[]): Fold => {
  const ackedAt = new Map<number, number>();
  const judged = new Set<number>();
  const carried = new Set<number>();
  const bindAt: (GenId | null)[] = [];
  let gen: GenId | null = null;
  let boundary = -1;
  let clockHigh = 0;
  let evidence = new Map<Path, number>();
  log.forEach(({ rec }, i) => {
    bindAt.push(gen);
    switch (rec.k) {
      case 'write':
        clockHigh = Math.max(clockHigh, rec.env.stamp);
        break;
      case 'seed':
        clockHigh = Math.max(clockHigh, rec.env.stamp);
        for (const v of rec.carried) carried.add(v);
        break;
      case 'acked':
        if (!ackedAt.has(rec.version)) ackedAt.set(rec.version, i);
        break;
      case 'judged':
        judged.add(rec.version);
        break;
      case 'adopted': {
        const other = gen === null || rec.gen.gen !== gen.gen;
        if (gen !== null && other) boundary = i;
        if (other) evidence = new Map(rec.evidence ?? []);
        gen = rec.gen;
        break;
      }
    }
  });
  const first = log.find((s) => s.rec.k === 'adopted')?.rec;
  if (first?.k === 'adopted')
    for (let i = 0; i < bindAt.length && bindAt[i] === null; i++)
      bindAt[i] = first.gen;
  const groupEnd = boundary < 0 ? -1 : lastOfGroup(log, boundary);
  const floors = new Map<Path, number>(evidence);
  const tail: TailEntry[] = [];
  let seed: Fold['seed'] = null;
  let seedAt = -1;
  let versionHigh = 0;
  for (const [i, { rec }] of log.entries()) {
    if (rec.k !== 'write' && rec.k !== 'seed') continue;
    const v = rec.env.version;
    versionHigh = Math.max(versionHigh, v);
    const ack = ackedAt.get(v);
    if (!judged.has(v) && ack === undefined) {
      const bind = bindAt[i] ?? null;
      tail.push({ env: rec.env, bind });
      if (rec.k === 'seed') {
        seed = { env: rec.env, carried: rec.carried, bind };
        seedAt = tail.length - 1;
      }
    }
    if (rec.k === 'seed' || judged.has(v) || carried.has(v)) continue;
    if (!(i > boundary || ack === undefined || ack > groupEnd)) continue;
    for (const op of rec.env.ops)
      floors.set(op.path, Math.max(floors.get(op.path) ?? 0, op.epoch));
  }
  return {
    floors,
    versionHigh,
    clockHigh,
    tail,
    resume: tail.filter((_, i) => seedAt < 0 || i >= seedAt).map((x) => x.env),
    seed,
    gen,
    pending: new Set(tail.map((x) => x.env.version)),
  };
};

const isPlain = (v: unknown): boolean => {
  if (v === null || v === undefined) return true;
  const t = typeof v;
  if (t === 'number' || t === 'string' || t === 'boolean') return true;
  if (t !== 'object') return false;
  if (Array.isArray(v)) return v.every(isPlain);
  const proto: unknown = Object.getPrototypeOf(v);
  return (
    (proto === Object.prototype || proto === null) &&
    Object.values(v as object).every(isPlain)
  );
};

const pendingInLog = (log: readonly Stored[]): Map<number, Env> => {
  const out = new Map<number, Env>();
  for (const { rec } of log) {
    if (rec.k === 'write' || rec.k === 'seed')
      out.set(rec.env.version, rec.env);
    if (rec.k === 'acked' || rec.k === 'judged') out.delete(rec.version);
  }
  return out;
};

// F.bounded reads the state's shape, not its field names: exactly the header's fields; the tail, the
// carried set and the seed hold pending writes only, each once; the evidence and the settled floor one
// entry per path; everything else a scalar.
const fieldsAre = (
  v: unknown,
  need: readonly string[],
  may: readonly string[] = [],
): v is Record<string, unknown> =>
  v !== null &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  need.every((k) => k in v) &&
  Object.keys(v).every((k) => need.includes(k) || may.includes(k));
const isNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v);
const isGenId = (v: unknown): boolean =>
  v === null ||
  (fieldsAre(v, ['gen', 'lineage', 'index']) && Object.values(v).every(isNum));
const onceEach = (xs: readonly unknown[]): boolean =>
  new Set(xs).size === xs.length;

const shapeFaults = (
  s: unknown,
  pending: ReadonlyMap<number, Env>,
): string[] => {
  if (!fieldsAre(s, STATE_FIELDS))
    return [
      `the state's fields are ${Object.keys(s ?? {}).join(', ')}, not ${STATE_FIELDS.join(', ')}`,
    ];
  const out: string[] = [];
  if (!isGenId(s['gen'])) out.push('gen is not a generation');
  if (typeof s['changed'] !== 'boolean') out.push('changed is not a bit');
  for (const k of ['versionHigh', 'clockHigh'])
    if (!isNum(s[k])) out.push(`${k} is not a number`);
  const seed = s['seed'];
  if (seed !== null && !(isNum(seed) && pending.has(seed)))
    out.push(`the seed ${String(seed)} is not a pending write`);
  for (const k of ['evidence', 'settled']) {
    const xs = s[k];
    if (
      !Array.isArray(xs) ||
      !xs.every(
        (x) =>
          fieldsAre(x, ['path', 'epoch']) &&
          PATHS.includes(x['path'] as Path) &&
          isNum(x['epoch']),
      ) ||
      !onceEach(xs.map((x: Record<string, unknown>) => x['path']))
    )
      out.push(`the ${k} is not one epoch per path`);
  }
  const carried = s['carried'];
  if (
    !Array.isArray(carried) ||
    !carried.every((v) => isNum(v) && pending.has(v)) ||
    !onceEach(carried)
  )
    out.push('the carried set is not a set of pending writes');
  const tail = s['tail'];
  const envOf = (x: unknown): number | null => {
    if (!fieldsAre(x, ['env', 'bind'], ['muted'])) return null;
    if (x['muted'] !== undefined && x['muted'] !== true) return null;
    if (!isGenId(x['bind'])) return null;
    const v = (x['env'] as { version?: unknown } | null)?.version;
    if (!isNum(v)) return null;
    return JSON.stringify(x['env']) === JSON.stringify(pending.get(v))
      ? v
      : null;
  };
  if (!Array.isArray(tail)) out.push('the tail is not a list');
  else {
    const vs = tail.map(envOf);
    if (vs.includes(null) || !onceEach(vs))
      out.push('the tail is not the pending writes, each once');
  }
  return out;
};

const foldDiff = (a: Fold, b: Fold): string | null => {
  const key = (f: Fold): Record<string, string> => ({
    floors: PATHS.map((p) => f.floors.get(p) ?? 0).join(','),
    pending: [...f.pending].sort((x, y) => x - y).join(','),
    tail: f.tail
      .map((x) => `${x.env.version}@${JSON.stringify(x.bind)}`)
      .join(' '),
    seed:
      f.seed === null
        ? 'none'
        : `${f.seed.env.version}[${f.seed.carried.join(',')}]`,
    gen: JSON.stringify(f.gen),
    highs: `${f.versionHigh}/${f.clockHigh}`,
    resume: f.resume.map((e) => e.version).join(','),
  });
  const ka = key(a);
  const kb = key(b);
  for (const k of Object.keys(ka))
    if (ka[k] !== kb[k]) return `${k}: reducer ${ka[k]}, by groups ${kb[k]}`;
  return null;
};

const ownOf = (regs: Regs): Map<Path, number> => {
  const out = new Map<Path, number>();
  for (const [p, sibs] of regs)
    for (const s of sibs) if (s.origin === OWN) out.set(p, s.epoch);
  return out;
};

const storedHighs = (
  log: readonly Stored[],
): { version: number; stamp: number } => {
  let version = 0;
  let stamp = 0;
  for (const { rec } of log)
    if (rec.k === 'write' || rec.k === 'seed') {
      version = Math.max(version, rec.env.version);
      stamp = Math.max(stamp, rec.env.stamp);
    }
  return { version, stamp };
};

// ---------------------------------------------------------------- the engine (under test)

type ESib = Sib & { readonly seq: number };

class Engine {
  private regs = new Map<Path, ESib[]>();
  private own: Env[] = [];
  private seq = 0;
  private version = 0;
  private high = 0;

  constructor(
    private readonly cfg: Cfg,
    private readonly floor: (p: Path) => number,
  ) {}

  seqNow(): number {
    return this.seq;
  }

  holdsRegisters(): boolean {
    return [...this.regs.values()].some((s) => s.length > 0);
  }

  restore(
    resume: readonly Env[],
    versionHigh: number,
    clockHigh: number,
  ): void {
    const m = this.cfg.mutant;
    if (m !== 'clockNotRestored') this.observe(clockHigh);
    for (const env of resume) {
      this.observe(env.stamp);
      this.ingest(env);
      this.own.push(env);
    }
    const tailHigh = resume.reduce((h, e) => Math.max(h, e.version), 0);
    this.version =
      m === 'highWaterOnlyWithTail' && resume.length === 0
        ? 0
        : Math.max(tailHigh, versionHigh);
  }

  load(regs: Regs): void {
    const held = this.regs;
    const arrived = (p: Path, stamp: number, origin: string): number => {
      const seq = ++this.seq;
      const was = held
        .get(p)
        ?.find((s) => s.origin === origin && s.stamp === stamp);
      return was?.seq ?? seq;
    };
    this.regs = new Map();
    for (const [p, sibs] of regs) {
      this.regs.set(
        p,
        sibs.map((s) => ({ ...s, seq: arrived(p, s.stamp, s.origin) })),
      );
      if (this.cfg.mutant !== 'loadNoObserve')
        for (const s of sibs) this.observe(s.stamp);
    }
    for (const env of this.own) {
      this.observe(env.stamp);
      this.ingest(env, (p) => arrived(p, env.stamp, env.origin));
    }
  }

  settled(version: number): void {
    this.own = this.own.filter((e) => e.version !== version);
  }

  stamp(
    path: Path,
    bump: boolean,
    kind: 'set' | 'delete',
    frontier: number,
    wall: number,
    content: number,
    also?: Path,
  ): Env {
    const opAt = (p: Path): Op => {
      const live = (this.regs.get(p) ?? []).filter((s) => s.seq <= frontier);
      const fl = this.cfg.mutant === 'floorFromLiveOnly' ? 0 : this.floor(p);
      return {
        path: p,
        kind: p === '' ? 'set' : kind,
        epoch: Math.max(fl, topEpoch(live)) + (bump ? 1 : 0),
        cites: live.map(dotOf),
      };
    };
    const env: Env = {
      origin: OWN,
      version: ++this.version,
      stamp: this.next(wall),
      bump,
      content,
      ops: [
        opAt(path),
        ...(also === undefined || also === path ? [] : [opAt(also)]),
      ],
    };
    this.ingest(env);
    this.own.push(env);
    return env;
  }

  seed(wall: number, schema: number | undefined, content: number): Env {
    const m = this.cfg.mutant;
    const ops: Op[] = [];
    if (m === 'seedCites') {
      for (const p of PATHS) {
        const live = this.regs.get(p) ?? [];
        if (p !== '' && live.length === 0) continue;
        ops.push({
          path: p,
          kind: p === '' ? 'set' : 'clear',
          epoch: Math.max(this.floor(p), topEpoch(live)),
          cites: live.map(dotOf),
        });
      }
    } else {
      const epoch = m === 'seedTakesFloor' ? this.floor('') : 0;
      this.regs = new Map();
      ops.push({ path: '', kind: 'set', epoch, cites: [] });
    }
    this.own = [];
    const env: Env = {
      origin: OWN,
      version: ++this.version,
      stamp: this.next(wall),
      bump: false,
      content,
      ops,
      ...(m === 'seedNoMark' ? {} : { seed: true as const }),
      ...(schema === undefined || m === 'seedNoSchema' ? {} : { schema }),
    };
    this.ingest(env);
    this.own.push(env);
    return env;
  }

  private ingest(env: Env, arrived = (_: Path): number => ++this.seq): void {
    for (const op of env.ops) {
      const sib: ESib = { ...sibOf(env, op), seq: arrived(op.path) };
      this.regs.set(
        op.path,
        applyOp(this.regs.get(op.path) ?? [], sib, op.cites, this.cfg.mutant),
      );
    }
  }

  private observe(s: number): void {
    this.high = Math.max(this.high, s);
  }

  private next(wall: number): number {
    this.high = Math.max(this.high + 1, wall);
    return this.high;
  }
}

// ---------------------------------------------------------------- the world: relay, peer, client, oracles

type RSib = Sib & { readonly gen: number };
type Lowered = 'tombstone' | 'discard' | 'lineage';
type Room = {
  gen: number;
  lineage: number;
  index: number;
  replayBase: number;
  policy: Policy;
  empty: boolean;
  regs: Map<Path, RSib[]>;
  baseline: Map<Path, number>;
  receipts: Set<number>;
  lowered: Map<Path, Lowered>;
};
type C2R = { readonly k: 'env'; readonly env: Env } | { readonly k: 'snap' };
type R2C =
  | {
      readonly k: 'welcome';
      readonly gen: GenId;
      readonly replayBase: number;
      readonly policy: Policy;
      readonly empty: boolean;
      readonly regs: Regs | null;
      readonly receipts: readonly number[];
    }
  | { readonly k: 'ack'; readonly version: number }
  | { readonly k: 'refuse'; readonly version: number }
  | { readonly k: 'snapshot'; readonly gen: number; readonly regs: Regs };

type Shape =
  | 'carriedEpoch'
  | 'heldEdit'
  | 'heldBelowOwnExposed'
  | 'staleFork'
  | 'bumpRefused'
  | 'refusalBeforeSnapshot'
  | 'refusalAfterSnapshot'
  | 'crashUndurable'
  | 'versionReminted'
  | 'emptyTailReboot'
  | 'wallBack'
  | 'sameGenWelcome'
  | 'newGenReplay'
  | 'newGenDiscard'
  | 'seedAfterDeadLineage'
  | 'seedAcked'
  | 'replayedAdmittedInNewGen'
  | 'ownSiblingKeptByCut'
  | 'evidenceCarries'
  | 'heldOverEvidence'
  | 'ownTombstoneDropped'
  | 'recreateAfterDrop'
  | 'sameGenOwnLost'
  | 'upToDateWelcome'
  | 'seedPendingReboot'
  | 'plainRefusedOldGen'
  | 'lostInstallHeld'
  | 'ineligibleDiscarded'
  | 'peerDelete'
  | 'twoDeletesAtCut'
  | 'writeBeforeAdoption'
  | 'twoOpEnvelope'
  | 'twoOpRefused'
  | 'receiptAckAcrossCut'
  | 'receiptAckHeld';
type Violation = {
  readonly check: Check;
  readonly msg: string;
  readonly lowered?: Lowered | 'none';
};
type MintOp = {
  readonly path: Path;
  readonly epoch: number;
  readonly cites: readonly Dot[];
};
type Mint = {
  readonly version: number;
  readonly ops: readonly MintOp[];
  readonly stamp: number;
  readonly t: number;
  readonly boot: number;
  readonly bind: GenId | null;
  readonly lost: boolean;
  readonly seed: boolean;
  ackT?: number;
  refT?: number;
  dropT?: number;
};
const mintAt = (m: Mint, p: Path): MintOp | undefined =>
  m.ops.find((o) => o.path === p);
type OldGen = {
  readonly version: number;
  readonly tombstone: boolean;
  readonly lost: boolean;
};
type Opts = { readonly canBump: readonly Path[]; readonly schema?: number };

const copyRegs = (regs: ReadonlyMap<Path, readonly Sib[]>): Regs =>
  new Map(
    [...regs].map(([p, s]) => [
      p,
      s.map((x) => ({
        origin: x.origin,
        version: x.version,
        stamp: x.stamp,
        epoch: x.epoch,
        kind: x.kind,
      })),
    ]),
  );
const regsKey = (regs: Regs): string =>
  PATHS.map((p) =>
    (regs.get(p) ?? [])
      .map((s) => `${s.origin}@${s.stamp}:${s.epoch}:${s.kind}`)
      .sort()
      .join(','),
  ).join('|');

class World {
  readonly violations: Violation[] = [];
  readonly reached = new Set<Shape>();
  readonly acks = new Set<number>();
  readonly refusedVersions = new Set<number>();
  readonly discarded = new Set<number>();
  readonly sends: Env[] = [];
  readonly oldGen: OldGen[] = [];
  emptyRoomWrites = 0;
  e5Chances = 0;
  e5Judged = 0;
  wall = 1;

  private log: Stored[] = [];
  private durable = 0;
  private group = 0;
  private rev = 0;
  private cache: { rev: number; f: Fold } | null = null;
  // the fold as the client holds it (every record submitted) and as storage holds it (the durable prefix)
  private mem: State = INITIAL;
  private dur: State = INITIAL;
  private engine!: Engine;
  private skew = 0;
  private forks: number[] = [];
  private welcomed = false;
  private connected = false;
  private installed = false;
  private installEnd = 0;
  private sentOnConn = new Set<number>();
  private loaded: { gen: number; key: string } | null = null;
  private readonly memEvidence = new Map<number, Evidence>();
  // where each write's record sits in the journal: its durability is the record's promise (C1), not the fold's
  private readonly recordedAt = new Map<number, number>();
  readonly fJudged = { same: 0, bounded: 0, snapshot: 0 };

  private room: Room;
  private genCounter = 1;
  private lineageCounter = 1;
  private c2r: C2R[] = [];
  private r2c: R2C[] = [];
  private peerClock = 0;
  private peerVersion = 0;
  private content = 0;
  private readonly canBump: ReadonlySet<Path>;

  private t = 0;
  private readonly installs: { gen: GenId; at: number }[] = [];
  private lastWelcomeGen: GenId | null = null;
  private installLost = false;
  private readonly firstInstall = new Map<number, number>();
  private lastWelcome: { gen: number; regs: Regs } | null = null;
  private readonly loadTs: number[] = [];
  private readonly relayRefused = new Map<number, readonly Path[]>();
  // the paths of own writes a welcome's receipts acked, at an install of another generation or of the one held
  private readonly receiptPaths = new Set<string>();
  private readonly refusalSeen = new Map<number, number[]>();
  private readonly lastSentBoot = new Map<number, number>();
  private readonly boots: { start: number }[] = [];
  private readonly drops: {
    path: Path;
    lineage: number;
    index: number;
  }[] = [];
  private readonly droppedOwn = new Map<Path, { epoch: number; t: number }>();
  private readonly sentContent = new Map<number, number>();
  private readonly sentStamp = new Map<number, number>();
  private readonly sentEnv = new Map<number, Env>();
  private readonly mints = new Map<number, Mint>();
  private readonly everMinted = new Set<number>();
  private readonly refusals: { path: Path; t: number }[] = [];
  private lastSnap: { t: number; regs: Regs } | null = null;
  private bootSnap: { t: number; regs: Regs } | null = null;
  private readonly replayedFrom = new Map<number, number>();
  private readonly ownDot = new Map<number, number>();
  private readonly received: { version: number; stamp: number }[] = [];
  private readonly sendTs = new Map<number, number>();
  private witness = new Map<
    Path,
    Map<string, { stamp: number; epoch: number; kind: Kind }>
  >();
  readonly e7 = { both: 0, historyOnly: 0, registersOnly: 0 };

  constructor(
    private readonly cfg: Cfg,
    private readonly opts: Opts,
  ) {
    this.canBump = new Set(opts.canBump);
    this.room = this.newRoom(1, false, 1);
    this.boot();
    this.probe();
  }

  // -------------------------------------------------- client

  write(
    path: Path,
    bump: boolean,
    view: 'live' | number = 'live',
    kind: 'set' | 'delete' = 'set',
    also?: Path,
  ): Env {
    const held = !this.welcomed;
    const frontier = held
      ? this.forks[0]!
      : view === 'live'
        ? Infinity
        : this.forks[Math.min(view, this.forks.length - 1)]!;
    if (held) {
      this.reached.add('heldEdit');
      if (this.installLost) this.reached.add('lostInstallHeld');
    } else if (view !== 'live') this.reached.add('staleFork');
    const ownInRoom = new Map(
      PATHS.map((p) => [
        p,
        this.room.regs.get(p)?.find((s) => s.origin === OWN),
      ]),
    );
    const env = this.engine.stamp(
      path,
      bump,
      kind,
      frontier,
      this.clientWall(),
      ++this.content,
      also,
    );
    for (const op of env.ops) {
      const mine = ownInRoom.get(op.path);
      if (
        frontier !== Infinity &&
        mine &&
        mine.epoch > 0 &&
        !named(op.cites, mine)
      ) {
        this.reached.add('heldBelowOwnExposed');
        const writesOnly =
          fold(this.log, { mutant: 'noEvidence' }).floors.get(op.path) ?? 0;
        if (
          writesOnly < mine.epoch &&
          op.epoch >= mine.epoch &&
          this.firstInstall.has(this.room.gen)
        )
          this.reached.add(held ? 'heldOverEvidence' : 'evidenceCarries');
      }
      if (!bump && op.epoch > 0 && op.cites.some((d) => d.origin === PEER))
        this.reached.add('carriedEpoch');
      this.reachReceipts(op, bump, held, mine);
    }
    this.minted(env);
    this.submit([{ k: 'write', env }]);
    const t = ++this.t;
    const snapT = this.lastSnap?.t ?? -1;
    for (const op of env.ops)
      if (this.refusals.some((x) => x.path === op.path && x.t > snapT))
        this.reached.add('refusalBeforeSnapshot');
    for (const op of env.ops) this.checkE5(env, op, t, frontier !== Infinity);
    this.mints.set(env.version, this.mintOf(env, t));
    return env;
  }

  fork(): number {
    this.forks.push(this.engine.seqNow());
    return this.forks.length - 1;
  }

  flush(): boolean {
    if (this.durable >= this.log.length) return false;
    const end = lastOfGroup(this.log, this.durable) + 1;
    for (const { rec } of this.log.slice(this.durable, end))
      this.dur = step(this.dur, rec, this.cfg.mutant);
    this.durable = end;
    this.rev++;
    this.probe();
    return true;
  }

  flushAll(): void {
    while (this.flush());
  }

  send(): boolean {
    if (!this.connected || !this.installed || this.installEnd > this.durable)
      return false;
    const f = this.fold();
    const cands: readonly TailEntry[] = f.seed ? [f.seed] : f.tail;
    const next = cands.find((c) => !this.sentOnConn.has(c.env.version));
    if (next === undefined) return false;
    if (
      (this.recordedAt.get(next.env.version) ?? Infinity) >= this.durable &&
      this.cfg.mutant !== 'sendBeforeDurable'
    )
      return false;
    const env = next.env;
    this.sentOnConn.add(env.version);
    this.c2r.push({ k: 'env', env });
    this.sends.push(env);
    this.sentEnv.set(env.version, env);
    if (!this.sendTs.has(env.version)) this.sendTs.set(env.version, ++this.t);
    this.lastSentBoot.set(env.version, this.boots.length - 1);
    const c0 = this.sentContent.get(env.version);
    if (c0 !== undefined && c0 !== env.content)
      this.fail(
        'E3.contents',
        `version ${env.version} sent with contents ${c0} and ${env.content}`,
      );
    this.sentContent.set(env.version, env.content);
    const v0 = this.sentStamp.get(env.stamp);
    if (v0 !== undefined && v0 !== env.version)
      this.fail(
        'E4.send',
        `stamp ${env.stamp} sent for versions ${v0} and ${env.version}`,
      );
    this.sentStamp.set(env.stamp, env.version);
    return true;
  }

  snap(): boolean {
    if (!this.connected || !this.installed) return false;
    this.c2r.push({ k: 'snap' });
    return true;
  }

  recv(): boolean {
    const msg = this.r2c.shift();
    if (msg === undefined) return false;
    const t = ++this.t;
    if (msg.k === 'welcome') this.onWelcome(msg, t);
    else if (msg.k === 'ack') this.onAck(msg.version, t);
    else if (msg.k === 'refuse') this.onRefuse(msg.version, t);
    else this.onSnapshot(msg.gen, msg.regs, t);
    return true;
  }

  crash(back = 0): void {
    if (this.durable < this.log.length) this.reached.add('crashUndurable');
    this.log = this.log.slice(0, this.durable);
    this.mem = this.dur;
    this.rev++;
    this.memEvidence.clear();
    for (const [v, at] of [...this.recordedAt])
      if (at >= this.log.length) this.recordedAt.delete(v);
    const kept = new Set<number>();
    const answered = new Set<number>();
    for (const { rec } of this.log) {
      if (rec.k === 'write' || rec.k === 'seed') kept.add(rec.env.version);
      if (rec.k === 'acked' || rec.k === 'judged') answered.add(rec.version);
    }
    for (const [v, m] of [...this.mints]) {
      if (!kept.has(v)) this.mints.delete(v);
      else if (!answered.has(v)) {
        delete m.ackT;
        delete m.refT;
        delete m.dropT;
      }
    }
    const before = this.installs.length;
    while (
      this.installs.length > 0 &&
      this.installs[this.installs.length - 1]!.at >= this.log.length
    )
      this.installs.pop();
    if (this.installs.length < before) this.installLost = true;
    this.skew = Math.min(this.wall, this.skew + back);
    if (this.clientWall() <= storedHighs(this.log).stamp)
      this.reached.add('wallBack');
    this.dropConnection();
    this.boot();
  }

  // -------------------------------------------------- connection and relay

  connect(): boolean {
    if (this.connected) return false;
    this.connected = true;
    this.installed = false;
    this.c2r = [];
    const room = this.room;
    const upToDate =
      !room.empty &&
      this.loaded !== null &&
      this.loaded.gen === room.gen &&
      this.loaded.key === regsKey(room.regs);
    const regs = upToDate || room.empty ? null : copyRegs(room.regs);
    this.r2c = [
      {
        k: 'welcome',
        gen: { gen: room.gen, lineage: room.lineage, index: room.index },
        replayBase: room.replayBase,
        policy: room.policy,
        empty: room.empty,
        regs,
        receipts: [...room.receipts],
      },
    ];
    return true;
  }

  disconnect(): boolean {
    if (!this.connected) return false;
    this.dropConnection();
    return true;
  }

  cut(policy: Policy): boolean {
    if (this.room.empty || this.fold().seed !== null) return false;
    const room = this.room;
    const t = ++this.t;
    room.gen = ++this.genCounter;
    room.index++;
    room.policy = policy;
    this.witnessCut(policy);
    if (policy === 'replay') {
      const guard = this.cfg.mutant === 'cutGuardThree' ? 3 : 2;
      for (const p of PATHS) {
        const sibs = room.regs.get(p) ?? [];
        const deletes = sibs.filter((s) => s.kind === 'delete').length;
        if (deletes >= 2) this.reached.add('twoDeletesAtCut');
        if (
          p === '' ||
          sibs.length === 0 ||
          sibs.some((s) => s.kind === 'set') ||
          deletes >= guard
        )
          continue;
        const own = sibs.find((s) => s.origin === OWN);
        if (own !== undefined) {
          this.reached.add('ownTombstoneDropped');
          this.droppedOwn.set(p, { epoch: own.epoch, t });
        }
        this.drops.push({ path: p, lineage: room.lineage, index: room.index });
        room.lowered.set(p, 'tombstone');
        room.regs.delete(p);
        room.baseline.delete(p);
      }
      for (const sibs of room.regs.values())
        if (sibs.some((s) => s.origin === OWN))
          this.reached.add('ownSiblingKeptByCut');
    } else {
      room.replayBase = room.index;
      const seed = new Map<Path, RSib[]>();
      for (const [p, sibs] of room.regs) {
        const peer = sibs.filter((s) => s.origin !== OWN);
        if (peer.length > 0) seed.set(p, peer);
      }
      if (!(seed.get('') ?? []).some((s) => s.kind === 'set')) {
        this.peerClock = Math.max(this.peerClock + 1, this.wall);
        seed.set('', [
          ...(seed.get('') ?? []),
          {
            origin: PEER,
            version: ++this.peerVersion,
            stamp: this.peerClock,
            epoch: 0,
            kind: 'set',
            gen: room.gen,
          },
        ]);
      }
      const baseline = new Map([...seed].map(([p, s]) => [p, topEpoch(s)]));
      for (const p of PATHS)
        if ((baseline.get(p) ?? 0) < (room.baseline.get(p) ?? 0))
          room.lowered.set(p, 'discard');
      room.regs = seed;
      room.baseline = baseline;
    }
    this.dropConnection();
    return true;
  }

  evict(): boolean {
    if (this.fold().seed !== null) return false;
    ++this.t;
    this.room = this.newRoom(++this.genCounter, true, ++this.lineageCounter);
    this.witness = new Map();
    this.dropConnection();
    return true;
  }

  peer(
    path: Path,
    bump: boolean,
    jump = 0,
    kind: 'set' | 'delete' = 'set',
  ): boolean {
    if (this.room.empty) return false;
    const sibs = this.room.regs.get(path) ?? [];
    this.peerClock = Math.max(this.peerClock + 1, this.wall) + jump;
    const k = path === '' ? 'set' : kind;
    if (k === 'delete') this.reached.add('peerDelete');
    const sib: RSib = {
      origin: PEER,
      version: ++this.peerVersion,
      stamp: this.peerClock,
      epoch: topEpoch(sibs) + (bump ? 1 : 0),
      kind: k,
      gen: this.room.gen,
    };
    const cites = sibs.map(dotOf);
    this.witnessAdmit(path, sib, cites);
    this.room.regs.set(path, applyOp(sibs, sib, cites, this.cfg.mutant));
    this.raiseBaseline(path, sib.epoch);
    return true;
  }

  relay(): boolean {
    const msg = this.c2r.shift();
    if (msg === undefined) return false;
    const room = this.room;
    if (msg.k === 'snap') {
      this.r2c.push({
        k: 'snapshot',
        gen: room.gen,
        regs: copyRegs(room.regs),
      });
      return true;
    }
    const env = msg.env;
    this.checkE4(env);
    if (room.receipts.has(env.version)) {
      this.r2c.push({ k: 'ack', version: env.version });
      return true;
    }
    if (env.seed === true && !room.empty)
      throw new Error('model: a seed reached a room that is not empty');
    if (env.seed !== true && room.empty) {
      this.emptyRoomWrites++;
      return true;
    }
    const over = env.ops.filter(
      (op) =>
        op.epoch > (room.baseline.get(op.path) ?? 0) &&
        !this.canBump.has(op.path),
    );
    if (over.length > 0) {
      this.r2c.push({ k: 'refuse', version: env.version });
      if (env.ops.length > 1) this.reached.add('twoOpRefused');
      if (!env.bump) for (const op of over) this.checkE7(env, op.path);
      this.relayRefused.set(
        env.version,
        over.map((op) => op.path),
      );
      return true;
    }
    if (env.ops.length > 1) this.reached.add('twoOpEnvelope');
    for (const op of env.ops) {
      const sibs = room.regs.get(op.path) ?? [];
      const own = this.witness.get(op.path)?.get(OWN);
      if (own !== undefined && env.stamp > own.stamp && op.epoch < own.epoch)
        this.fail(
          'E1',
          `v${env.version} admitted at ${op.path || 'root'} epoch ${op.epoch}, replacing own stamp ${own.stamp} at ${own.epoch}`,
        );
      this.witnessAdmit(op.path, sibOf(env, op), op.cites);
      const pre = this.mints.get(env.version);
      if (pre !== undefined && pre.bind === null && !pre.seed)
        this.reached.add('writeBeforeAdoption');
      const drop = this.droppedOwn.get(op.path);
      const mintT = this.mints.get(env.version)?.t;
      if (
        drop !== undefined &&
        drop.epoch > 0 &&
        mintT !== undefined &&
        mintT > drop.t &&
        !env.bump
      )
        this.reached.add('recreateAfterDrop');
      room.regs.set(
        op.path,
        applyOp(
          sibs,
          { ...sibOf(env, op), gen: room.gen },
          op.cites,
          this.cfg.mutant,
        ),
      );
      this.raiseBaseline(op.path, op.epoch);
    }
    if (env.seed === true) room.empty = false;
    const from = this.replayedFrom.get(env.version);
    if (from !== undefined && from !== room.gen)
      this.reached.add('replayedAdmittedInNewGen');
    this.relayRefused.delete(env.version);
    room.receipts.add(env.version);
    this.r2c.push({ k: 'ack', version: env.version });
    return true;
  }

  settle(): void {
    for (let i = 0; i < 100000; i++) {
      if (this.flush() || this.send() || this.relay() || this.recv()) continue;
      return;
    }
    throw new Error('model: settle did not settle');
  }

  sentAt(version: number): Env | undefined {
    return this.sentEnv.get(version);
  }

  roomGen(): number {
    return this.room.gen;
  }

  sentT(version: number): number | undefined {
    return this.sendTs.get(version);
  }

  firstInstallT(): number | undefined {
    return Math.min(...this.firstInstall.values());
  }

  stored(): readonly Stored[] {
    return this.log;
  }

  roomHoldsOwn(path: Path): boolean {
    return (this.room.regs.get(path) ?? []).some((s) => s.origin === OWN);
  }

  installLagsRoom(): boolean {
    const g = this.dur.gen;
    return this.firstInstall.has(this.room.gen) && g?.gen !== this.room.gen;
  }

  refresh(): void {
    if (
      !this.connected ||
      !this.installed ||
      this.c2r.length > 0 ||
      this.r2c.length > 0
    ) {
      this.disconnect();
      this.connect();
      this.recv();
    }
    this.snap();
    this.relay();
    this.recv();
  }

  probeEpoch(path: Path): number {
    const f = viewOf(this.dur, this.cfg.mutant);
    const e = new Engine(this.cfg, (p) => f.floors.get(p) ?? 0);
    e.restore(f.resume, f.versionHigh, f.clockHigh);
    return e.stamp(path, false, 'set', 0, 0, -1).ops[0]!.epoch;
  }

  // -------------------------------------------------- internals

  private newRoom(gen: number, empty: boolean, lineage: number): Room {
    return {
      gen,
      lineage,
      index: 0,
      replayBase: 0,
      policy: 'replay',
      empty,
      regs: new Map(),
      baseline: new Map(),
      receipts: new Set(),
      lowered: new Map(PATHS.map((p) => [p, 'lineage'])),
    };
  }

  private raiseBaseline(path: Path, epoch: number): void {
    this.room.baseline.set(
      path,
      Math.max(this.room.baseline.get(path) ?? 0, epoch),
    );
  }

  private dropConnection(): void {
    this.connected = false;
    this.installed = false;
    this.c2r = [];
    this.r2c = [];
  }

  private clientWall(): number {
    return Math.max(0, this.wall - this.skew);
  }

  private withMemory(log: readonly Stored[]): readonly Stored[] {
    if (this.memEvidence.size === 0) return log;
    return log.map((s, i) => {
      const ev = this.memEvidence.get(i);
      return ev !== undefined && s.rec.k === 'adopted'
        ? { ...s, rec: { ...s.rec, evidence: ev } }
        : s;
    });
  }

  private fold(): Fold {
    if (this.cache?.rev !== this.rev)
      this.cache = { rev: this.rev, f: viewOf(this.mem, this.cfg.mutant) };
    return this.cache.f;
  }

  private holder(): Fold {
    return this.cfg.mutant === 'foldDurableOnly'
      ? viewOf(this.dur, this.cfg.mutant)
      : this.fold();
  }

  private boot(): void {
    this.boots.push({ start: ++this.t });
    this.engine = new Engine(this.cfg, (p) => this.holder().floors.get(p) ?? 0);
    this.forks = [this.engine.seqNow()];
    this.loaded = null;
    this.bootSnap = null;
    const f = this.fold();
    if (f.tail.length === 0 && f.versionHigh > 0)
      this.reached.add('emptyTailReboot');
    if (f.seed !== null && f.seed.carried.length > 0)
      this.reached.add('seedPendingReboot');
    this.engine.restore(f.resume, f.versionHigh, f.clockHigh);
    this.welcomed = false;
  }

  private submit(recs: readonly Rec[]): void {
    const group = ++this.group;
    for (const rec of recs) {
      if (rec.k === 'write' || rec.k === 'seed')
        this.recordedAt.set(rec.env.version, this.log.length);
      const ev = this.memEvidence.get(this.log.length);
      const held =
        ev !== undefined && rec.k === 'adopted'
          ? { ...rec, evidence: ev }
          : rec;
      this.mem = step(this.mem, held, this.cfg.mutant);
      this.log.push({ rec, group });
    }
    this.rev++;
    for (const rec of recs)
      if (rec.k === 'acked' || rec.k === 'judged')
        this.engine.settled(rec.version);
  }

  private minted(env: Env): void {
    if (this.everMinted.has(env.version)) this.reached.add('versionReminted');
    this.everMinted.add(env.version);
    this.ownDot.set(env.stamp, env.version);
    if (this.sentContent.has(env.version))
      this.fail('E3.remint', `v${env.version} was sent and is minted again`);
  }

  // The two receipt schedules, read before the write's record is submitted: (A) a plain write that the
  // receipt ack of another generation's install would lift above the room's baseline; (B) a held edit
  // whose epoch only a receipt ack at an install of the generation held gives, at an own sibling's epoch.
  private reachReceipts(
    op: Op,
    bump: boolean,
    held: boolean,
    mine: Sib | undefined,
  ): void {
    const at = (m: Mutant): number =>
      fold(this.log, { mutant: m }).floors.get(op.path) ?? 0;
    if (!bump && this.receiptPaths.has(`other:${op.path}`)) {
      const lifted = at('receiptCountsAtAdopt');
      if (lifted > op.epoch && lifted > (this.room.baseline.get(op.path) ?? 0))
        this.reached.add('receiptAckAcrossCut');
    }
    if (
      held &&
      op.epoch > 0 &&
      mine?.epoch === op.epoch &&
      this.receiptPaths.has(`same:${op.path}`) &&
      at('receiptNeverCounts') < op.epoch &&
      at('bitNotCleared') < op.epoch
    )
      this.reached.add('receiptAckHeld');
  }

  private mintOf(env: Env, t: number): Mint {
    const bind = this.installs[this.installs.length - 1]?.gen ?? null;
    return {
      version: env.version,
      ops: env.ops.map((o) => ({
        path: o.path,
        epoch: o.epoch,
        cites: o.cites,
      })),
      stamp: env.stamp,
      t,
      boot: this.boots.length - 1,
      bind,
      lost: bind !== null && this.lastWelcomeGen?.gen !== bind.gen,
      seed: env.seed === true,
    };
  }

  private bindOf(m: Mint): GenId | null {
    return m.bind ?? this.installs[0]?.gen ?? null;
  }

  dotName(d: Dot): string {
    return d.origin === OWN
      ? `${OWN}#${this.ownDot.get(d.stamp) ?? `?${d.stamp}`}`
      : `${d.origin}@${d.stamp}`;
  }

  private ackSeen(version: number, t: number): void {
    this.acks.add(version);
    const m = this.mints.get(version);
    if (m !== undefined && m.ackT === undefined) m.ackT = t;
  }

  private adopted(gen: GenId, regs: Regs | null): Rec {
    if (regs === null) return { k: 'adopted', gen };
    const evidence = ownOf(regs);
    if (this.cfg.mutant === 'evidenceInMemory') {
      this.memEvidence.set(this.log.length, evidence);
      return { k: 'adopted', gen };
    }
    return { k: 'adopted', gen, evidence };
  }

  private installed_(gen: GenId, at: number): void {
    this.installs.push({ gen, at });
    this.installLost = false;
  }

  private continues(x: TailEntry, w: Extract<R2C, { k: 'welcome' }>): boolean {
    if (this.cfg.mutant === 'noEligibility') return w.policy !== 'discard';
    return (
      x.bind !== null &&
      x.bind.lineage === w.gen.lineage &&
      x.bind.index >= w.replayBase
    );
  }

  private onWelcome(w: Extract<R2C, { k: 'welcome' }>, t: number): void {
    const f = this.fold();
    this.installed = true;
    this.welcomed = true;
    this.sentOnConn = new Set();
    this.lastWelcomeGen = w.gen;
    if (!this.firstInstall.has(w.gen.gen)) this.firstInstall.set(w.gen.gen, t);
    if (w.empty) {
      this.lastSnap = null;
      this.bootSnap = null;
      this.loaded = null;
      this.loadTs.push(t);
      if (f.seed !== null) {
        const at = this.log.length;
        this.submit([this.adopted(w.gen, null)]);
        this.installed_(w.gen, at);
        this.engine.load(new Map());
      } else {
        if (
          [...f.floors.values()].some((e) => e > 0) ||
          this.engine.holdsRegisters()
        )
          this.reached.add('seedAfterDeadLineage');
        const env = this.engine.seed(
          this.clientWall(),
          this.opts.schema,
          ++this.content,
        );
        this.checkE6(env);
        this.minted(env);
        const carried = f.tail.map((x) => x.env.version);
        const at = this.log.length + 1;
        this.submit([{ k: 'seed', env, carried }, this.adopted(w.gen, null)]);
        this.installed_(w.gen, at);
        this.mints.set(env.version, this.mintOf(env, ++this.t));
      }
      this.installEnd = this.log.length;
      return;
    }
    const newGen = f.gen !== null && w.gen.gen !== f.gen.gen;
    if (f.gen !== null && !newGen) this.reached.add('sameGenWelcome');
    if (newGen)
      this.reached.add(
        w.policy === 'replay' ? 'newGenReplay' : 'newGenDiscard',
      );
    if (w.regs === null) this.reached.add('upToDateWelcome');
    else {
      const prev = this.lastWelcome;
      if (prev !== null && prev.gen === w.gen.gen)
        for (const [p, e] of ownOf(prev.regs))
          if (e > 0 && !ownOf(w.regs).has(p))
            this.reached.add('sameGenOwnLost');
      this.lastWelcome = { gen: w.gen.gen, regs: w.regs };
    }
    const at = this.log.length;
    const recs: Rec[] = [this.adopted(w.gen, w.regs)];
    const receipts = new Set(w.receipts);
    for (const m of this.mints.values()) {
      const b = this.bindOf(m);
      if (
        b !== null &&
        !receipts.has(m.version) &&
        m.ackT === undefined &&
        m.refT === undefined &&
        b.gen !== w.gen.gen &&
        (b.lineage !== w.gen.lineage || b.index < w.replayBase)
      )
        m.dropT ??= t;
    }
    const done = new Set<number>();
    for (const x of f.tail) {
      const v = x.env.version;
      if (done.has(v)) continue;
      if (receipts.has(v)) {
        recs.push({ k: 'acked', version: v, receipt: true });
        done.add(v);
        this.ackSeen(v, t);
        for (const op of x.env.ops)
          this.receiptPaths.add(
            `${f.gen === null || newGen ? 'other' : 'same'}:${op.path}`,
          );
        if (f.seed?.env.version === v)
          for (const c of f.seed.carried) {
            recs.push({ k: 'acked', version: c, receipt: true });
            done.add(c);
            this.ackSeen(c, t);
          }
      } else if (newGen && !this.continues(x, w)) {
        recs.push({ k: 'judged', version: v, verdict: 'discarded' });
        done.add(v);
        this.discarded.add(v);
        if (w.policy === 'replay') this.reached.add('ineligibleDiscarded');
      } else if (f.gen !== null) {
        this.replayedFrom.set(v, f.gen.gen);
      }
    }
    this.submit(recs);
    this.installed_(w.gen, at);
    this.installEnd = this.log.length;
    if (w.regs !== null) {
      this.engine.load(w.regs);
      this.loaded = { gen: w.gen.gen, key: regsKey(w.regs) };
      this.loadTs.push(t);
      this.lastSnap = { t, regs: w.regs };
      this.bootSnap = this.lastSnap;
    }
  }

  private onAck(version: number, t: number): void {
    const f = this.fold();
    if (!f.pending.has(version)) return;
    const recs: Rec[] = [{ k: 'acked', version }];
    this.ackSeen(version, t);
    if (f.seed?.env.version === version) {
      this.reached.add('seedAcked');
      for (const c of f.seed.carried) {
        recs.push({ k: 'acked', version: c });
        this.ackSeen(c, t);
      }
    }
    this.submit(recs);
  }

  private onRefuse(version: number, t: number): void {
    this.refusalSeen.set(version, [
      ...(this.refusalSeen.get(version) ?? []),
      t,
    ]);
    const f = this.fold();
    if (!f.pending.has(version)) return;
    this.submit([{ k: 'judged', version, verdict: 'epoch-bump' }]);
    this.reached.add('bumpRefused');
    this.refusedVersions.add(version);
    const env = this.sentEnv.get(version);
    for (const op of env?.ops ?? []) this.refusals.push({ path: op.path, t });
    const m = this.mints.get(version);
    if (m !== undefined) m.refT = t;
  }

  private onSnapshot(gen: number, regs: Regs, t: number): void {
    this.engine.load(regs);
    this.loaded = { gen, key: regsKey(regs) };
    this.loadTs.push(t);
    this.lastSnap = { t, regs };
    this.bootSnap = this.lastSnap;
  }

  private fail(check: Check, msg: string, lowered?: Lowered | 'none'): void {
    this.violations.push({
      check,
      msg,
      ...(lowered === undefined ? {} : { lowered }),
    });
  }

  private seededBetween(from: number, to: number): boolean {
    for (const m of this.mints.values())
      if (m.seed && m.t > from && m.t < to) return true;
    return false;
  }

  private checkE5(env: Env, op: Op, t: number, fork: boolean): void {
    const p = op.path;
    const any = this.lastSnap;
    if (any !== null && this.refusals.some((x) => x.path === p && x.t < any.t))
      this.e5Chances++;
    const snap = this.bootSnap;
    if (snap === null) return;
    if (!this.refusals.some((x) => x.path === p && x.t < snap.t)) return;
    if (this.refusals.some((x) => x.path === p && x.t > snap.t)) return;
    this.e5Judged++;
    const prior = [...this.mints.values()]
      .filter((m) => mintAt(m, p) !== undefined && m.t < t)
      .sort((x, y) => x.t - y.t);
    let reg: { origin: string; stamp: number; epoch: number }[] = (
      snap.regs.get(p) ?? []
    ).map((s) => ({ origin: s.origin, stamp: s.stamp, epoch: s.epoch }));
    for (const m of prior) {
      if (m.refT !== undefined || m.dropT !== undefined) continue;
      if (this.seededBetween(m.t, t)) continue;
      if (m.t < snap.t && m.ackT !== undefined && m.ackT <= snap.t) continue;
      const o = mintAt(m, p)!;
      reg = reg.filter((s) => !named(o.cites, s));
      const same = reg.find((s) => s.origin === OWN);
      if (same !== undefined && same.stamp >= m.stamp) continue;
      reg = [
        ...reg.filter((s) => s.origin !== OWN),
        { origin: OWN, stamp: m.stamp, epoch: o.epoch },
      ];
    }
    const expected = topEpoch(reg) + (env.bump ? 1 : 0);
    this.reached.add('refusalAfterSnapshot');
    if (fork ? op.epoch > expected : op.epoch !== expected)
      this.fail(
        'E5',
        `v${env.version} at ${p || 'root'}${fork ? ' in a fork' : ''}${env.bump ? ' bumped' : ''} after the snapshot stamped ${op.epoch}, live siblings give ${expected}`,
      );
  }

  private checkE6(env: Env): void {
    const op = env.ops[0];
    const ok =
      env.seed === true &&
      env.ops.length === 1 &&
      op !== undefined &&
      op.path === '' &&
      op.kind === 'set' &&
      op.cites.length === 0 &&
      op.epoch === 0 &&
      env.schema === this.opts.schema;
    if (!ok)
      this.fail('E6', `seed v${env.version} has shape ${JSON.stringify(env)}`);
  }

  private witnessAdmit(path: Path, s: Sib, cites: readonly Dot[]): void {
    const reg = this.witness.get(path) ?? new Map();
    const prev = reg.get(s.origin);
    if (prev !== undefined && prev.stamp >= s.stamp) return;
    for (const [o, x] of [...reg])
      if (cites.some((d) => d.origin === o && d.stamp === x.stamp))
        reg.delete(o);
    reg.set(s.origin, { stamp: s.stamp, epoch: s.epoch, kind: s.kind });
    this.witness.set(path, reg);
  }

  private witnessCut(policy: Policy): void {
    for (const [p, reg] of [...this.witness]) {
      if (policy === 'discard') reg.delete(OWN);
      else if (p !== '') {
        const kinds = [...reg.values()].map((x) => x.kind);
        if (
          !kinds.includes('set') &&
          kinds.filter((k) => k === 'delete').length < 2
        )
          reg.clear();
      }
      if (reg.size === 0) this.witness.delete(p);
    }
  }

  private checkE4(env: Env): void {
    for (const r of this.received)
      if (r.version < env.version && r.stamp >= env.stamp) {
        this.fail(
          'E4.order',
          `v${env.version} stamped ${env.stamp}, own v${r.version} received earlier at ${r.stamp}`,
        );
        break;
      }
    this.received.push({ version: env.version, stamp: env.stamp });
    for (const op of env.ops)
      for (const d of op.cites)
        if (d.stamp >= env.stamp)
          this.fail(
            'E4.cites',
            `v${env.version} stamped ${env.stamp} cites ${d.origin}@${d.stamp}`,
          );
  }

  private settledAt(m: Mint): number | undefined {
    const ts = [m.ackT, m.refT, m.dropT].filter(
      (x): x is number => x !== undefined,
    );
    return ts.length === 0 ? undefined : Math.min(...ts);
  }

  private excuseByRegisters(x: Mint, path: Path): boolean {
    const start = this.boots[x.boot]!.start;
    let live: Mint | undefined;
    for (const m of this.mints.values()) {
      if (
        mintAt(m, path) === undefined ||
        m.version === x.version ||
        m.t >= x.t
      )
        continue;
      const held =
        m.boot === x.boot ||
        (m.boot < x.boot && !((this.settledAt(m) ?? Infinity) < start));
      if (held && (live === undefined || m.t > live.t)) live = m;
    }
    if (live === undefined || this.seededBetween(live.t, x.t)) return false;
    const s = this.settledAt(live);
    const removed =
      s !== undefined &&
      this.loadTs.some((lt) => lt > s && lt > start && lt < x.t);
    return !removed && this.relayRefused.has(live.version);
  }

  private excuseByHistory(x: Mint, path: Path, version: number): boolean {
    const start = this.boots[x.boot]!.start;
    for (const [r, ps] of this.relayRefused) {
      if (!ps.includes(path) || r === version) continue;
      const m = this.mints.get(r);
      if (m === undefined || m.t >= x.t || this.seededBetween(m.t, x.t))
        continue;
      const inBoot =
        m.boot === x.boot || (this.lastSentBoot.get(r) ?? -1) >= x.boot;
      if (!inBoot) continue;
      const gone = (this.refusalSeen.get(r) ?? []).some(
        (seen) =>
          seen > start &&
          seen < x.t &&
          this.loadTs.some((lt) => lt > seen && lt < x.t),
      );
      if (!gone) return true;
    }
    return false;
  }

  private checkE7(env: Env, path: Path): void {
    const x = this.mints.get(env.version);
    if (x === undefined) throw new Error('model: a sent write has no mint');
    const byRegs = this.excuseByRegisters(x, path);
    const byHist = this.excuseByHistory(x, path, env.version);
    if (byRegs && byHist) this.e7.both++;
    else if (byHist) this.e7.historyOnly++;
    else if (byRegs) this.e7.registersOnly++;
    if (byRegs) return;
    const room = this.room;
    const bind = this.bindOf(x);
    if (
      bind !== null &&
      bind.gen !== room.gen &&
      bind.lineage === room.lineage &&
      bind.index >= room.replayBase
    ) {
      this.reached.add('plainRefusedOldGen');
      this.oldGen.push({
        version: env.version,
        lost: x.lost,
        tombstone: this.drops.some(
          (d) =>
            d.path === path &&
            d.lineage === room.lineage &&
            d.index > bind.index &&
            d.index <= room.index,
        ),
      });
      return;
    }
    this.fail(
      'E7',
      `plain v${env.version} at ${path || 'root'} epoch ${env.ops.find((o) => o.path === path)?.epoch} refused 'epoch-bump', baseline ${room.baseline.get(path) ?? 0}`,
      room.lowered.get(path) ?? 'none',
    );
  }

  finish(): void {
    const log = this.withMemory(this.log);
    this.checkSame(this.fold(), log, 'at the end');
    this.checkSnapshot(log);
  }

  private checkSame(f: Fold, log: readonly Stored[], where: string): void {
    if (REDUCER_MUTANTS.has(this.cfg.mutant)) return;
    this.fJudged.same++;
    const d = foldDiff(f, foldByGroups(log));
    if (d !== null)
      this.fail('F.same', `${where} (${log.length} records): ${d}`);
  }

  private checkBounded(s: State, log: readonly Stored[]): void {
    this.fJudged.bounded++;
    for (const msg of shapeFaults(s, pendingInLog(log)))
      this.fail('F.bounded', `${msg} (${log.length} durable records)`);
  }

  private checkSnapshot(log: readonly Stored[]): void {
    const m = this.cfg.mutant;
    const snaps: { at: number; s: State }[] = [];
    let s = INITIAL;
    for (let i = 0; i <= log.length; i++) {
      if (i === 0 || i === log.length || log[i]!.group !== log[i - 1]!.group) {
        if (!isPlain(s)) {
          this.fail(
            'F.snapshot',
            `the state after ${i} records is not plain data`,
          );
          return;
        }
        snaps.push({ at: i, s: structuredClone(s) });
      }
      if (i < log.length) s = step(s, log[i]!.rec, m);
    }
    const whole = JSON.stringify(s);
    if (JSON.stringify(this.mem) !== whole) {
      this.fail(
        'F.snapshot',
        'the state the client stepped record by record differs from the fold of the whole list',
      );
      return;
    }
    for (const x of snaps) {
      this.fJudged.snapshot++;
      const t = log.slice(x.at).reduce((y, { rec }) => step(y, rec, m), x.s);
      if (JSON.stringify(t) !== whole) {
        this.fail(
          'F.snapshot',
          `the snapshot after ${x.at} of ${log.length} records, stepped through the rest, differs from the fold of the whole list`,
        );
        return;
      }
    }
  }

  private probe(): void {
    const dl = this.log.slice(0, this.durable);
    const f = viewOf(this.dur, this.cfg.mutant);
    this.checkBounded(this.dur, dl);
    this.checkSame(f, dl, 'at a durable prefix');
    const highs = storedHighs(dl);
    const e = new Engine(this.cfg, (p) => f.floors.get(p) ?? 0);
    e.restore(f.resume, f.versionHigh, f.clockHigh);
    const x = e.stamp('', false, 'set', 0, 0, -1);
    if (x.version <= highs.version)
      this.fail(
        'E3.probe',
        `a resumed engine mints v${x.version}, durable records hold v${highs.version}`,
      );
    if (x.stamp <= highs.stamp)
      this.fail(
        'E4.probe',
        `a resumed engine stamps ${x.stamp}, durable records hold ${highs.stamp}`,
      );
  }
}

// ---------------------------------------------------------------- E2: the same history lived and resumed

const e2 = (make: () => World): Violation[] => {
  const out: Violation[] = [];
  const citeNames = (w: World, ds: readonly Dot[]): string =>
    ds
      .map((d) => w.dotName(d))
      .sort()
      .join(' ');
  const compare = (what: string, wa: World, a: Env, wb: World, b: Env) => {
    if (a.version !== b.version)
      out.push({
        check: 'E2.version',
        msg: `${what}: lived v${a.version}, resumed v${b.version}`,
      });
    const shape = (w: World, e: Env): string =>
      e.ops
        .map(
          (o) =>
            `${o.path || 'root'} epoch ${o.epoch} citing [${citeNames(w, o.cites)}]`,
        )
        .join('; ');
    const x = shape(wa, a);
    const y = shape(wb, b);
    if (x !== y)
      out.push({
        check: 'E2.epoch',
        msg: `${what}: lived ${x}, resumed ${y}`,
      });
  };
  const lived = make();
  const resumed = make();
  lived.flushAll();
  resumed.flushAll();
  resumed.crash();
  for (const p of PATHS)
    for (const bump of [false, true])
      compare(
        `held ${p || 'root'}${bump ? ' bumped' : ''}`,
        lived,
        lived.write(p, bump, 0),
        resumed,
        resumed.write(p, bump),
      );
  for (const kind of ['boot', 'fork', 'plain', 'bump'] as const) {
    const a = make();
    const b = make();
    a.flushAll();
    b.flushAll();
    a.refresh();
    const fa = a.fork();
    b.crash();
    b.connect();
    b.recv();
    const fb = b.fork();
    // the view a boot opens with holds nothing, in the run that lived as in the one that crashed
    const viewIn = (fork: number): number | 'live' =>
      kind === 'boot' ? 0 : kind === 'fork' ? fork : 'live';
    for (const p of PATHS)
      compare(
        `${kind} ${p || 'root'}`,
        a,
        a.write(p, kind === 'bump', viewIn(fa)),
        b,
        b.write(p, kind === 'bump', viewIn(fb)),
      );
  }
  return out;
};

// ---------------------------------------------------------------- random histories

const rngOf = (seed: number) => {
  let s = seed | 0;
  return (): number => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const STEPS = 180;
const SEEDS = 2000;
const EARLY = 0.25;
const PEER_DELETE = 0.3;
const TWO_OPS = 0.2;
const LONG = 600_000;

type Gen = (cfg: Cfg, seed: number, stop?: number) => World;

const pickBy = (r: () => number, acts: readonly [number, () => unknown][]) => {
  let x = r() * acts.reduce((s, [wt]) => s + wt, 0);
  for (const [wt, act] of acts) {
    x -= wt;
    if (x < 0) {
      act();
      return;
    }
  }
};

type Profile = {
  readonly write: number;
  readonly del: number;
  readonly stale: number;
  readonly focus: number;
  readonly snap: number;
  readonly flush: number;
  readonly settle: number;
  readonly peer: number;
  readonly drop: number;
  readonly connect: number;
  readonly crash: number;
  readonly cut: number;
  readonly replay: number;
  readonly evict: number;
};

const PROFILES: readonly Profile[] = [
  {
    write: 9,
    del: 0.3,
    stale: 0.35,
    focus: 0,
    snap: 3,
    flush: 8,
    settle: 3,
    peer: 3,
    drop: 1.5,
    connect: 3,
    crash: 1.5,
    cut: 1,
    replay: 0.5,
    evict: 0.35,
  },
  {
    write: 4,
    del: 0.2,
    stale: 0.85,
    focus: 0.8,
    snap: 3,
    flush: 8,
    settle: 5,
    peer: 0.2,
    drop: 8,
    connect: 8,
    crash: 1.5,
    cut: 2,
    replay: 0.95,
    evict: 0.1,
  },
  {
    write: 4,
    del: 0.2,
    stale: 0.85,
    focus: 0.8,
    snap: 3,
    flush: 8,
    settle: 5,
    peer: 0.2,
    drop: 2,
    connect: 3,
    crash: 5,
    cut: 2,
    replay: 0.95,
    evict: 0.1,
  },
  {
    write: 6,
    del: 0.2,
    stale: 0.85,
    focus: 0.9,
    snap: 8,
    flush: 8,
    settle: 5,
    peer: 0.2,
    drop: 12,
    connect: 12,
    crash: 1.5,
    cut: 2,
    replay: 0.95,
    evict: 0.05,
  },
  {
    write: 6,
    del: 0.2,
    stale: 0.85,
    focus: 0.9,
    snap: 8,
    flush: 8,
    settle: 5,
    peer: 0.2,
    drop: 10,
    connect: 10,
    crash: 3,
    cut: 2,
    replay: 0.95,
    evict: 0.05,
  },
  {
    write: 6,
    del: 0.6,
    stale: 0.5,
    focus: 0.8,
    snap: 3,
    flush: 8,
    settle: 5,
    peer: 0.2,
    drop: 3,
    connect: 6,
    crash: 1.5,
    cut: 3,
    replay: 0.95,
    evict: 0.05,
  },
  {
    write: 6,
    del: 0.4,
    stale: 0.7,
    focus: 0.8,
    snap: 3,
    flush: 3,
    settle: 3,
    peer: 0.3,
    drop: 2,
    connect: 3,
    crash: 5,
    cut: 3,
    replay: 0.9,
    evict: 0.05,
  },
];

const runRandom: Gen = (cfg, seed, stop = STEPS) => {
  const r = rngOf(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  // a stream of its own for the second op, so the steps drawn from `r` are those of a one-op model
  const r2 = rngOf(seed * 104723 + 29);
  const second = (p: Path): Path | undefined => {
    if (r2() >= TWO_OPS) return undefined;
    const others = PATHS.filter((x) => x !== p);
    return others[Math.floor(r2() * others.length)];
  };
  const canBump = PATHS.filter(() => r() < 0.4);
  const schema = r() < 0.5 ? 1 + Math.floor(r() * 3) : undefined;
  const pr = pick(PROFILES);
  const focus = pick<Path>(['a', 'b']);
  const at = (): Path => (r() < pr.focus ? focus : pick(PATHS));
  const w = new World(cfg, {
    canBump,
    ...(schema === undefined ? {} : { schema }),
  });
  w.peer('a', true);
  w.peer('b', true);
  w.peer('', r() < 0.5);
  if (r() < EARLY) {
    for (let n = 1 + Math.floor(r() * 3); n > 0; n--) {
      w.wall += 1;
      w.write(pick(PATHS), r() < 0.3, 'live', r() < 0.4 ? 'delete' : 'set');
      if (r() < 0.5) w.flush();
      if (r() < 0.2) w.crash();
    }
  }
  w.connect();
  w.recv();
  w.flush();
  for (let i = 0; i < stop; i++) {
    w.wall += 1 + Math.floor(r() * 3);
    pickBy(r, [
      [
        pr.write,
        () => {
          const p = at();
          w.write(
            p,
            r() < 0.3,
            r() < pr.stale ? Math.floor(r() * 4) : 'live',
            r() < pr.del ? 'delete' : 'set',
            second(p),
          );
        },
      ],
      [2, () => w.fork()],
      [pr.flush, () => w.flush()],
      [8, () => w.send()],
      [8, () => w.relay()],
      [8, () => w.recv()],
      [pr.settle, () => w.settle()],
      [
        pr.peer,
        () =>
          w.peer(
            pick(PATHS),
            r() < 0.4,
            r() < 0.15 ? 1000 : 0,
            r() < PEER_DELETE ? 'delete' : 'set',
          ),
      ],
      [pr.snap, () => w.snap()],
      [pr.drop, () => w.disconnect()],
      [pr.connect, () => w.connect()],
      [pr.crash, () => w.crash(r() < 0.5 ? Math.floor(r() * (w.wall + 1)) : 0)],
      [pr.cut, () => w.cut(r() < pr.replay ? 'replay' : 'discard')],
      [pr.evict, () => w.evict()],
    ]);
  }
  if (stop === STEPS) {
    w.connect();
    w.settle();
  }
  return w;
};

const HUNT_STEPS = 70;
const HUNT_SEEDS = 1500;

const runHunt =
  (losesInstall: boolean, guard: boolean): Gen =>
  (cfg, seed, stop = HUNT_STEPS) => {
    const r = rngOf(seed * 7919 + 13);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const w = new World(cfg, { canBump: [] });
    const crash = (back = 0): void => {
      if (guard && w.installLagsRoom()) w.flushAll();
      w.crash(back);
    };
    w.peer('a', true);
    w.peer('b', true);
    w.peer('', r() < 0.5);
    w.connect();
    w.recv();
    w.flush();
    for (let i = 0; i < stop; i++) {
      w.wall += 1 + Math.floor(r() * 3);
      pickBy(r, [
        [
          9,
          () =>
            w.write(
              pick(PATHS),
              r() < 0.15,
              r() < 0.35 ? Math.floor(r() * 4) : 'live',
              r() < 0.5 ? 'delete' : 'set',
            ),
        ],
        [2, () => w.fork()],
        [6, () => w.flush()],
        [6, () => w.send()],
        [6, () => w.relay()],
        [6, () => w.recv()],
        [3, () => w.settle()],
        [
          3,
          () =>
            w.peer(
              pick(PATHS),
              r() < 0.5,
              r() < 0.15 ? 1000 : 0,
              r() < PEER_DELETE ? 'delete' : 'set',
            ),
        ],
        [3, () => w.snap()],
        [1.5, () => w.disconnect()],
        [3, () => w.connect()],
        [2, () => crash(r() < 0.5 ? Math.floor(r() * (w.wall + 1)) : 0)],
        [
          2,
          () => {
            crash();
            w.write(pick(PATHS), false, 'live', r() < 0.5 ? 'delete' : 'set');
          },
        ],
        [
          losesInstall ? 0 : 2,
          () => {
            if (!w.cut(r() < 0.8 ? 'replay' : 'discard')) return;
            w.connect();
            w.recv();
            w.flushAll();
            crash();
            w.write(pick(PATHS), false);
          },
        ],
        [
          losesInstall ? 2 : 0,
          () => {
            if (!w.cut(r() < 0.8 ? 'replay' : 'discard')) return;
            w.connect();
            w.recv();
            crash();
            w.write(pick(PATHS), false);
          },
        ],
        [
          1,
          () => {
            const f = w.fork();
            if (!w.cut(r() < 0.75 ? 'replay' : 'discard')) return;
            w.connect();
            w.recv();
            w.flush();
            w.write(pick(PATHS), false, f);
          },
        ],
        [1.5, () => w.cut(r() < 0.7 ? 'replay' : 'discard')],
        [0.4, () => w.evict()],
      ]);
    }
    if (stop === HUNT_STEPS) {
      w.connect();
      w.settle();
    }
    return w;
  };

// The receipt rules reached on purpose: one of the gate's two schedules per seed, with its own rng, the
// path, how the echo is lost and where the crash falls drawn, and peer and own noise off the path.
// (A) an own delete at epoch 1 admitted, its echo lost, a replay cut drops its tombstone, an install whose
// receipts ack it, a plain recreate. (B) an install with no own evidence at the path, an own write at
// epoch 1 admitted, its echo lost, a reconnect into the same generation whose receipts ack it, the install
// durable, a crash, a held edit, the send.
const RECEIPT_STEPS = 40;
const RECEIPT_SEEDS = 300;

const runReceipts: Gen = (cfg, seed, stop = RECEIPT_STEPS) => {
  const r = rngOf(seed * 104729 + 7);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const p = pick<Path>(['a', 'b']);
  const q: Path = p === 'a' ? 'b' : 'a';
  const w = new World(cfg, { canBump: r() < 0.5 ? [q] : [] });
  let n = 0;
  const go = (f: () => unknown): void => {
    if (n++ >= stop) return;
    w.wall += 1 + Math.floor(r() * 3);
    f();
  };
  const noise = (most: number, peerOnly = false): void => {
    for (let i = Math.floor(r() * (most + 1)); i > 0; i--) {
      const x = r();
      const at = pick<Path>([q, '']);
      if (peerOnly || x < 0.45)
        go(() =>
          w.peer(
            at,
            r() < 0.4,
            r() < 0.1 ? 1000 : 0,
            r() < PEER_DELETE ? 'delete' : 'set',
          ),
        );
      else if (x < 0.85)
        go(() => w.write(at, r() < 0.3, 'live', r() < 0.3 ? 'delete' : 'set'));
      else go(() => w.flush());
    }
  };
  const sendAll = (): void => {
    w.flushAll();
    while (w.send());
    while (w.relay());
  };
  const loseEcho = (): void => {
    const how = pick(['drop', 'crash', 'none'] as const);
    if (how === 'drop') go(() => w.disconnect());
    if (how === 'crash') go(() => w.crash(r() < 0.3 ? 5 : 0));
  };
  w.peer(p, true);
  w.peer(q, r() < 0.5);
  w.peer('', r() < 0.5);
  go(() => w.connect());
  go(() => w.recv());
  go(() => w.flush());
  if (r() < 0.5) {
    noise(3);
    go(() => w.settle());
    // A
    go(() => w.write(p, false, 'live', 'delete'));
    go(sendAll);
    loseEcho();
    noise(2, true);
    go(() => w.cut('replay'));
    go(() => w.connect());
    go(() => w.recv());
    const crash = pick(['none', 'durable', 'durable', 'lost'] as const);
    if (crash === 'durable') go(() => w.flushAll());
    if (crash !== 'none') go(() => w.crash());
    if (crash === 'lost' && r() < 0.5) {
      go(() => w.connect());
      go(() => w.recv());
      go(() => w.flushAll());
    }
    noise(1, true);
    go(() => w.write(p, false));
  } else {
    if (r() < 0.4) {
      noise(2);
      go(() => w.settle());
      go(() => w.cut('replay'));
      go(() => w.connect());
      go(() => w.recv());
      go(() => w.flush());
    }
    noise(2);
    go(() => w.settle());
    // B
    go(() => w.write(p, false));
    go(sendAll);
    if (r() < 0.6) go(() => w.disconnect());
    else go(() => w.crash(r() < 0.3 ? 5 : 0));
    noise(1, true);
    go(() => w.connect());
    go(() => w.recv());
    if (r() < 0.8) go(() => w.flushAll());
    noise(1);
    go(() => w.crash(r() < 0.3 ? 5 : 0));
    noise(1, true);
    go(() => w.write(p, false));
  }
  go(() => w.connect());
  go(() => w.settle());
  noise(3);
  if (stop === RECEIPT_STEPS) {
    w.connect();
    w.settle();
  }
  return w;
};

type SweepResult = {
  readonly checks: ReadonlySet<Check>;
  readonly examples: readonly string[];
  readonly reached: ReadonlyMap<Shape, number>;
  readonly kills: ReadonlyMap<Check, number>;
  readonly loweredKills: ReadonlyMap<Lowered | 'none', number>;
  readonly oldGen: readonly OldGen[];
  readonly emptyRoomWrites: number;
  readonly seedsSent: number;
  readonly e5: { readonly chances: number; readonly judged: number };
  readonly e7: World['e7'];
  readonly fJudged: World['fJudged'];
};
type SweepOpts = {
  readonly until?: Check;
  readonly seeds?: number;
  readonly gen?: Gen;
  readonly steps?: number;
  readonly e2?: boolean;
};

const sweep = (cfg: Cfg, o: SweepOpts = {}): SweepResult => {
  const gen = o.gen ?? runRandom;
  const steps = o.steps ?? STEPS;
  const checks = new Set<Check>();
  const kills = new Map<Check, number>();
  const loweredKills = new Map<Lowered | 'none', number>();
  const examples: string[] = [];
  const reached = new Map<Shape, number>();
  const oldGen: OldGen[] = [];
  let emptyRoomWrites = 0;
  let seedsSent = 0;
  let chances = 0;
  let judged = 0;
  const e7 = { both: 0, historyOnly: 0, registersOnly: 0 };
  const fJudged = { same: 0, bounded: 0, snapshot: 0 };
  for (let s = 1; s <= (o.seeds ?? SEEDS); s++) {
    const w = gen(cfg, s);
    w.finish();
    const vs = [...w.violations];
    if (o.e2 !== false) {
      vs.push(...e2(() => gen(cfg, s)));
      vs.push(...e2(() => gen(cfg, s, 1 + ((s * 37) % (steps - 1)))));
    }
    for (const c of new Set(vs.map((v) => v.check)))
      kills.set(c, (kills.get(c) ?? 0) + 1);
    for (const l of new Set(
      vs.flatMap((v) =>
        v.check === 'E7' && v.lowered !== undefined ? [v.lowered] : [],
      ),
    ))
      loweredKills.set(l, (loweredKills.get(l) ?? 0) + 1);
    for (const v of vs) {
      checks.add(v.check);
      if (examples.length < 6) examples.push(`seed ${s}: ${v.check} ${v.msg}`);
    }
    for (const x of w.reached) reached.set(x, (reached.get(x) ?? 0) + 1);
    oldGen.push(...w.oldGen);
    emptyRoomWrites += w.emptyRoomWrites;
    seedsSent += w.sends.filter((e) => e.seed === true).length;
    chances += w.e5Chances;
    judged += w.e5Judged;
    e7.both += w.e7.both;
    e7.historyOnly += w.e7.historyOnly;
    e7.registersOnly += w.e7.registersOnly;
    fJudged.same += w.fJudged.same;
    fJudged.bounded += w.fJudged.bounded;
    fJudged.snapshot += w.fJudged.snapshot;
    if (o.until !== undefined && checks.has(o.until)) break;
  }
  return {
    checks,
    examples,
    reached,
    kills,
    loweredKills,
    oldGen,
    emptyRoomWrites,
    seedsSent,
    e5: { chances, judged },
    e7,
    fJudged,
  };
};

let cleanSweep: SweepResult | null = null;
const clean = (): SweepResult => (cleanSweep ??= sweep(CLEAN));

const checksOf = (w: World): Check[] =>
  [...new Set(w.violations.map((v) => v.check))].sort();
const lawsOf = (w: World): Law[] =>
  [...new Set(w.violations.map((v) => lawOf(v.check)))].sort();
const e2Of = (make: () => World): Check[] =>
  [...new Set(e2(make).map((v) => v.check))].sort();
const M = (mutant: Mutant): Cfg => ({ mutant });

// ---------------------------------------------------------------- pinned schedules

const s1 = (cfg: Cfg) => {
  const w = new World(cfg, { canBump: [] });
  w.connect();
  w.settle();
  w.write('a', false);
  w.settle();
  w.crash();
  const held = w.write('a', false);
  w.connect();
  w.settle();
  return { w, held };
};

const s3 = (cfg: Cfg) => {
  const w = new World(cfg, { canBump: [] });
  w.peer('a', false, 5000);
  w.connect();
  w.settle();
  const own = w.write('a', false);
  w.settle();
  w.crash(10000);
  return { w, own };
};

const carriedThenReboot = (cfg: Cfg) => {
  const w = new World(cfg, { canBump: [] });
  w.peer('a', true);
  w.connect();
  w.settle();
  const carried = w.write('a', false);
  w.settle();
  return { w, carried };
};

const s4 = (cfg: Cfg) => {
  const { w, carried } = carriedThenReboot(cfg);
  w.crash();
  const held = w.write('a', false);
  w.connect();
  w.settle();
  return { w, carried, held };
};

const s5 = (cfg: Cfg) => {
  const w = new World(cfg, { canBump: [] });
  w.peer('a', true);
  w.connect();
  w.settle();
  const fork = w.fork();
  const carried = w.write('a', false);
  w.settle();
  w.snap();
  w.settle();
  const stale = w.write('a', false, fork);
  w.settle();
  return { w, carried, stale };
};

const s6 = (cfg: Cfg) => {
  const w = new World(cfg, { canBump: [] });
  w.connect();
  w.settle();
  const bumped = w.write('a', true);
  w.settle();
  const early = w.write('a', false);
  w.settle();
  w.snap();
  w.settle();
  const late = w.write('a', false);
  w.settle();
  return { w, bumped, early, late };
};

const s7 = (cfg: Cfg) => {
  const w = new World(cfg, { canBump: [], schema: 3 });
  w.peer('', false);
  w.peer('b', true);
  w.connect();
  w.settle();
  w.write('a', false);
  w.settle();
  w.evict();
  w.connect();
  w.settle();
  return { w };
};

const s8 = (cfg: Cfg) => {
  const w = new World(cfg, { canBump: [''] });
  w.connect();
  w.settle();
  w.write('', true);
  w.settle();
  w.evict();
  w.connect();
  w.settle();
  return { w };
};

const s18 = (cfg: Cfg) => {
  const w = new World(cfg, { canBump: [] });
  w.connect();
  w.settle();
  w.write('a', false);
  w.settle();
  const lost = w.write('b', false);
  w.send();
  w.relay();
  w.recv();
  w.crash();
  const again = w.write('b', false);
  w.connect();
  w.settle();
  return { w, lost, again };
};

const sameGenReboot = (cfg: Cfg) => {
  const { w, carried } = carriedThenReboot(cfg);
  w.crash();
  w.connect();
  w.settle();
  const stale = w.write('a', false, 0);
  w.settle();
  return { w, carried, stale };
};

const afterCut = (cfg: Cfg, policy: Policy) => {
  const { w } = carriedThenReboot(cfg);
  w.cut(policy);
  w.connect();
  w.settle();
  return { w };
};

// `boot`: the view the boot opened with, before the journal was loaded, which holds nothing
const crossCutFork = (cfg: Cfg, view: 'fork' | 'boot' = 'fork') => {
  const { w, carried } = carriedThenReboot(cfg);
  w.cut('replay');
  const fork = view === 'boot' ? 0 : w.fork();
  w.connect();
  w.settle();
  const stale = w.write('a', false, fork);
  w.settle();
  return { w, carried, stale };
};

const cutInstalled = (cfg: Cfg) => {
  const { w, carried } = carriedThenReboot(cfg);
  w.cut('replay');
  w.connect();
  w.settle();
  return { w, carried };
};

const cutInstallCrashHeld = (cfg: Cfg) => {
  const { w, carried } = cutInstalled(cfg);
  w.crash();
  const held = w.write('a', false);
  w.connect();
  w.settle();
  return { w, carried, held };
};

const droppedTombstone = (cfg: Cfg) => {
  const w = new World(cfg, { canBump: [] });
  w.peer('a', true);
  w.connect();
  w.settle();
  const del = w.write('a', false, 'live', 'delete');
  w.settle();
  w.cut('replay');
  w.connect();
  w.settle();
  const recreate = w.write('a', false);
  w.settle();
  return { w, del, recreate };
};

const evidenceThenDrop = (cfg: Cfg) => {
  const { w } = cutInstalled(cfg);
  const del = w.write('a', false, 'live', 'delete');
  w.settle();
  w.cut('replay');
  w.connect();
  w.settle();
  const recreate = w.write('a', false);
  w.settle();
  return { w, del, recreate };
};

const replayedTail = (cfg: Cfg, view: 'fork' | 'boot' = 'fork') => {
  const w = new World(cfg, { canBump: [] });
  w.peer('a', true);
  w.connect();
  w.settle();
  const carried = w.write('a', false);
  w.flush();
  w.cut('replay');
  const fork = view === 'boot' ? 0 : w.fork();
  w.connect();
  w.settle();
  const stale = w.write('a', false, fork);
  w.settle();
  return { w, carried, stale };
};

const ownLostInGen = (cfg: Cfg) => {
  const { w } = cutInstalled(cfg);
  w.peer('a', false);
  return w;
};

const evidenceLife = (cfg: Cfg) => {
  const w = ownLostInGen(cfg);
  const installed = w.probeEpoch('a');
  w.disconnect();
  w.connect();
  w.settle();
  const sameGen = w.probeEpoch('a');
  w.cut('replay');
  w.connect();
  w.settle();
  const nextGen = w.probeEpoch('a');
  return { w, installed, sameGen, nextGen };
};

const upToDate = (cfg: Cfg) => {
  const { w, carried } = cutInstalled(cfg);
  w.disconnect();
  w.connect();
  w.settle();
  w.crash();
  const held = w.write('a', false);
  w.connect();
  w.settle();
  return { w, carried, held };
};

const seedPending = (cfg: Cfg) => {
  const w = new World(cfg, { canBump: [] });
  w.peer('a', true);
  w.connect();
  w.settle();
  w.disconnect();
  const carried = w.write('a', false);
  w.flush();
  w.evict();
  w.connect();
  w.recv();
  w.flush();
  return { w, carried };
};

const carriedAcrossReboot = (cfg: Cfg, reboot: boolean) => {
  const { w, carried } = seedPending(cfg);
  if (reboot) {
    w.crash();
    w.connect();
    w.recv();
    w.flush();
  }
  const next = w.write('a', false);
  w.settle();
  return { w, carried, next };
};

const mintedBeforeDrop = (cfg: Cfg) => {
  const w = new World(cfg, { canBump: [] });
  w.peer('a', true);
  w.connect();
  w.settle();
  const del = w.write('a', false, 'live', 'delete');
  w.settle();
  w.disconnect();
  const recreate = w.write('a', false);
  w.flush();
  w.cut('replay');
  w.connect();
  w.settle();
  return { w, del, recreate };
};

const lostInstall = (cfg: Cfg, flushInstall: boolean) => {
  const w = new World(cfg, { canBump: [] });
  w.peer('a', true);
  w.connect();
  w.settle();
  const del = w.write('a', false, 'live', 'delete');
  w.settle();
  w.cut('replay');
  w.connect();
  w.recv();
  if (flushInstall) w.flush();
  w.crash();
  const genAtMint = w.roomGen();
  const held = w.write('a', false);
  w.connect();
  w.settle();
  return { w, del, held, genAtMint };
};

const lostInstallAcrossDiscard = (cfg: Cfg) => {
  const w = new World(cfg, { canBump: [] });
  w.peer('', true);
  w.connect();
  w.settle();
  const root = w.write('', false);
  w.settle();
  w.cut('discard');
  w.cut('replay');
  w.connect();
  w.recv();
  w.crash();
  const held = w.write('', false);
  w.connect();
  w.settle();
  return { w, root, held };
};

const skippedDiscard = (cfg: Cfg) => {
  const w = new World(cfg, { canBump: [] });
  w.peer('', true);
  w.connect();
  w.settle();
  const first = w.write('', false);
  w.settle();
  w.disconnect();
  const again = w.write('', false);
  w.flush();
  w.cut('discard');
  w.cut('replay');
  w.connect();
  w.settle();
  return { w, first, again };
};

// ---------------------------------------------------------------- tests

describe('MODEL resume: smoke', () => {
  it('a write is recorded, made durable, sent, admitted and acked', () => {
    const w = new World(CLEAN, { canBump: [] });
    w.connect();
    w.settle();
    const env = w.write('a', false);
    w.settle();
    expect(w.acks.has(env.version)).toBe(true);
    expect(w.sentAt(env.version)).toEqual(env);
    expect(w.violations).toEqual([]);
  });
});

describe('MODEL resume: the laws over random histories with crashes', () => {
  it(
    'E1 to E7 hold over every random history: at every durable prefix, at the relay, and E2 at the end and at one crash point inside',
    () => {
      const r = clean();
      expect(r.examples).toEqual([]);
      expect(r.emptyRoomWrites).toBe(0);
    },
    LONG,
  );

  it('the generator reaches every shape the laws need', () => {
    const r = clean();
    const all: Shape[] = [
      'carriedEpoch',
      'heldEdit',
      'heldBelowOwnExposed',
      'staleFork',
      'bumpRefused',
      'refusalBeforeSnapshot',
      'refusalAfterSnapshot',
      'crashUndurable',
      'versionReminted',
      'emptyTailReboot',
      'wallBack',
      'sameGenWelcome',
      'newGenReplay',
      'newGenDiscard',
      'seedAfterDeadLineage',
      'seedAcked',
      'replayedAdmittedInNewGen',
      'ownSiblingKeptByCut',
      'evidenceCarries',
      'heldOverEvidence',
      'ownTombstoneDropped',
      'recreateAfterDrop',
      'sameGenOwnLost',
      'upToDateWelcome',
      'seedPendingReboot',
      'plainRefusedOldGen',
      'lostInstallHeld',
      'ineligibleDiscarded',
      'peerDelete',
      'twoDeletesAtCut',
      'writeBeforeAdoption',
      'twoOpEnvelope',
      'twoOpRefused',
    ];
    expect(all.filter((s) => !r.reached.has(s))).toEqual([]);
  });

  it("E7's second exception is only the binding case: each excused refusal continued into a newer generation past a replay cut that dropped a tombstone at the path", () => {
    const r = clean();
    expect(r.oldGen.length).toBeGreaterThan(0);
    expect(r.oldGen.filter((x) => !x.tombstone)).toEqual([]);
  });

  it('E5 judges the writes its wording covers, live, bumped and forked', () => {
    const r = clean();
    expect(r.e5.judged).toBeGreaterThan(0);
    expect(r.e5.judged).toBeLessThanOrEqual(r.e5.chances);
  });
});

describe('MODEL resume: each broken variant turns its check red', () => {
  const table: [Mutant, Check][] = [
    ['bumpedOnlyFold', 'E1'],
    ['floorKeptAfterJudged', 'E5'],
    ['floorDroppedForAcked', 'E1'],
    ['highWaterOnlyWithTail', 'E3.probe'],
    ['highWaterOnlyWithTail', 'E2.version'],
    ['clockNotRestored', 'E4.probe'],
    ['clockNotRestored', 'E4.send'],
    ['clockNotRestored', 'E4.order'],
    ['loadNoObserve', 'E4.cites'],
    ['applyLosesOwn', 'E1'],
    ['applyKeepsOwn', 'E7'],
    ['cutGuardThree', 'E1'],
    ['seedCites', 'E6'],
    ['seedTakesFloor', 'E6'],
    ['floorsKeptAcrossGen', 'E7'],
    ['floorsClearedSameGen', 'E1'],
    ['foldDurableOnly', 'E1'],
    ['highWaterIgnoresJudged', 'E3.probe'],
    ['sendBeforeDurable', 'E3.remint'],
    ['sendBeforeDurable', 'E3.contents'],
    ['clockIgnoresSeed', 'E4.probe'],
    ['seedNoMark', 'E6'],
    ['seedNoSchema', 'E6'],
    ['floorFromLiveOnly', 'E1'],
    ['noEvidence', 'E1'],
    ['evidenceInMemory', 'E1'],
    ['evidenceInMemory', 'E2.epoch'],
    ['evidenceLoweredSameGen', 'E2.epoch'],
    ['evidenceKeptAcrossGen', 'E7'],
    ['replayedNotCounted', 'E1'],
    ['restoreRegistersCarried', 'E2.epoch'],
    ['upToDateClearsEvidence', 'E1'],
    ['seedCountsCarried', 'E7'],
    ['noEligibility', 'E7'],
    ['receiptCountsAtAdopt', 'E7'],
    ['receiptNeverCounts', 'E1'],
    ['bitNotCleared', 'E1'],
    ['settledKeptAcrossGen', 'E7'],
    ['stepKeepsSettled', 'F.bounded'],
    ['archiveSettled', 'F.bounded'],
    ['archiveNested', 'F.bounded'],
    ['archiveString', 'F.bounded'],
    ['archiveByPath', 'F.bounded'],
    ['firstOpOnly', 'E1'],
  ];
  for (const [mutant, check] of table)
    it(
      `${mutant}: ${check} is red over random histories`,
      () => {
        const r = sweep(M(mutant), {
          until: check,
          e2: check.startsWith('E2'),
        });
        expect([...r.checks]).toContain(check);
      },
      LONG,
    );
});

describe('MODEL resume: the evidence rules die on their own law in the random sweep', () => {
  for (const mutant of [
    'noEvidence',
    'evidenceInMemory',
    'upToDateClearsEvidence',
  ] as const)
    it(
      `${mutant}: E1 is red in at least 20 of ${SEEDS} seeds`,
      () => {
        expect(
          sweep(M(mutant), { e2: false }).kills.get('E1'),
        ).toBeGreaterThanOrEqual(20);
      },
      LONG,
    );

  it(
    'floorsKeptAcrossGen: E7 is red in at least 20 seeds at a path whose baseline a replay cut dropped with a tombstone, counted apart from discard cuts and new lineages',
    () => {
      const r = sweep(M('floorsKeptAcrossGen'), { e2: false });
      expect(r.loweredKills.get('tombstone')).toBeGreaterThanOrEqual(20);
      expect(r.loweredKills.get('discard')).toBeGreaterThan(0);
      expect(r.loweredKills.get('lineage')).toBeGreaterThan(0);
    },
    LONG,
  );
});

describe('MODEL resume: pinned schedules', () => {
  it('S-1: acked v1, empty tail, reboot: the next write is v2; with the high-water only beside a tail it is v1 again and the relay acks it as a duplicate', () => {
    const ok = s1(CLEAN);
    expect(ok.held.version).toBe(2);
    expect(ok.w.violations).toEqual([]);
    const bad = s1(M('highWaterOnlyWithTail'));
    expect(bad.held.version).toBe(1);
    expect(checksOf(bad.w)).toContain('E3.probe');
  });

  it("S-3: an own stamp far ahead of the wall, acked, reboot with the wall back: the next stamp is above it; with the clock not restored it is not, and the relay receives an own stamp below an older version's", () => {
    const ok = s3(CLEAN);
    expect(ok.own.stamp).toBeGreaterThan(5000);
    const next = ok.w.write('b', false);
    expect(next.stamp).toBeGreaterThan(ok.own.stamp);
    ok.w.connect();
    ok.w.settle();
    expect(ok.w.acks.has(next.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    const bad = s3(M('clockNotRestored'));
    expect(checksOf(bad.w)).toEqual(['E4.probe']);
    const low = bad.w.write('b', false);
    expect(low.stamp).toBeLessThan(bad.own.stamp);
    bad.w.connect();
    bad.w.settle();
    expect(checksOf(bad.w)).toEqual(['E4.order', 'E4.probe']);
  });

  it("S-4 and the review's third schedule: a carried epoch, acked, reboot, a held edit before the welcome: stamped at the carried epoch by the acked write of the current generation; a bumped-only fold, or one that drops acked writes, sends it at 0 and replaces the own sibling at 1", () => {
    const ok = s4(CLEAN);
    expect(ok.carried.ops[0]!.epoch).toBe(1);
    expect(ok.carried.bump).toBe(false);
    expect(ok.w.sentAt(ok.held.version)?.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.held.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    for (const m of ['bumpedOnlyFold', 'floorDroppedForAcked'] as const) {
      const bad = s4(M(m));
      expect(bad.w.sentAt(bad.held.version)?.ops[0]!.epoch).toBe(0);
      expect(lawsOf(bad.w)).toContain('E1');
    }
  });

  it('S-5: a fork opened before a snapshot commits at a path of an own carried epoch: it keeps the epoch; a bumped-only fold drops it', () => {
    const ok = s5(CLEAN);
    expect(ok.stale.ops[0]!.cites).toEqual([]);
    expect(ok.stale.ops[0]!.epoch).toBe(1);
    expect(ok.w.violations).toEqual([]);
    const bad = s5(M('bumpedOnlyFold'));
    expect(bad.stale.ops[0]!.epoch).toBe(0);
    expect(lawsOf(bad.w)).toContain('E1');
  });

  it('S-6: a refused bump, a plain write before the snapshot (still up, refused), the snapshot, a plain write (admitted at 0); a floor kept after judged stamps it 1 and it is refused', () => {
    const ok = s6(CLEAN);
    expect(ok.w.refusedVersions.has(ok.bumped.version)).toBe(true);
    expect(ok.early.ops[0]!.epoch).toBe(1);
    expect(ok.w.refusedVersions.has(ok.early.version)).toBe(true);
    expect(ok.late.ops[0]!.epoch).toBe(0);
    expect(ok.w.acks.has(ok.late.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    const bad = s6(M('floorKeptAfterJudged'));
    expect(bad.late.ops[0]!.epoch).toBe(1);
    expect(bad.w.refusedVersions.has(bad.late.version)).toBe(true);
    expect(lawsOf(bad.w)).toEqual(['E5', 'E7']);
  });

  it('S-7: a seed over live registers is one root set with no cites and no clears; stamped by the ordinary path it cites and clears', () => {
    const ok = s7(CLEAN);
    const seed = ok.w.sends.find((e) => e.seed === true);
    expect(seed?.ops).toEqual([{ path: '', kind: 'set', epoch: 0, cites: [] }]);
    expect(seed?.schema).toBe(3);
    expect(ok.w.violations).toEqual([]);
    const bad = s7(M('seedCites'));
    expect(lawsOf(bad.w)).toContain('E6');
  });

  it('S-8: a root floor above 0 before an eviction: the seed is at epoch 0; a seed that takes the floor is at 1', () => {
    const ok = s8(CLEAN);
    expect(ok.w.sends.find((e) => e.seed === true)?.ops[0]!.epoch).toBe(0);
    expect(ok.w.violations).toEqual([]);
    const bad = s8(M('seedTakesFloor'));
    expect(bad.w.sends.find((e) => e.seed === true)?.ops[0]!.epoch).toBe(1);
    expect(lawsOf(bad.w)).toContain('E6');
  });

  it('S18: a version minted and lost in a crash is minted again with other content and admitted; sent before durable, it is a reuse', () => {
    const ok = s18(CLEAN);
    expect(ok.again.version).toBe(ok.lost.version);
    expect(ok.again.content).not.toBe(ok.lost.content);
    expect(ok.w.sentAt(ok.again.version)?.content).toBe(ok.again.content);
    expect(ok.w.acks.has(ok.again.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    const bad = s18(M('sendBeforeDurable'));
    expect(checksOf(bad.w)).toContain('E3.remint');
  });

  it('a reboot into the same generation keeps the floors; emptied there, a stale write replaces the own sibling below its epoch', () => {
    const ok = sameGenReboot(CLEAN);
    expect(ok.stale.ops[0]!.epoch).toBe(1);
    expect(ok.w.violations).toEqual([]);
    const bad = sameGenReboot(M('floorsClearedSameGen'));
    expect(bad.stale.ops[0]!.epoch).toBe(0);
    expect(lawsOf(bad.w)).toContain('E1');
  });

  it('a replay cut that keeps the own sibling carries its epoch as evidence; a discard cut carries nothing over; without evidence (the old rule) the epoch is gone and a held edit after a reboot replaces the sibling below it', () => {
    const replay = afterCut(CLEAN, 'replay');
    expect(replay.w.probeEpoch('a')).toBe(1);
    expect(replay.w.violations).toEqual([]);
    const discard = afterCut(CLEAN, 'discard');
    expect(discard.w.probeEpoch('a')).toBe(0);
    expect(discard.w.violations).toEqual([]);
    expect(afterCut(M('noEvidence'), 'replay').w.probeEpoch('a')).toBe(0);
    const bad = cutInstallCrashHeld(M('noEvidence'));
    expect(bad.held.ops[0]!.epoch).toBe(0);
    expect(lawsOf(bad.w)).toEqual(['E1']);
  });
});

describe('MODEL resume: the rewritten floors rule', () => {
  it("a replay cut, a fork opened before the new welcome commits at the kept sibling's path: it cites the sibling it had seen, at its epoch", () => {
    const ok = crossCutFork(CLEAN);
    const { version, stamp } = ok.carried;
    expect(ok.stale.ops[0]!.cites).toEqual([
      expect.objectContaining({ origin: OWN, stamp }),
    ]);
    expect(version).toBeLessThan(ok.stale.version);
    expect(ok.stale.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.stale.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
  });

  it("a replay cut, a write in the view its boot opened with, at the kept sibling's path: stamped at the sibling's epoch; under the old rule it is 0 and replaces the own sibling at 1", () => {
    const ok = crossCutFork(CLEAN, 'boot');
    expect(ok.carried.ops[0]!.epoch).toBe(1);
    expect(ok.stale.ops[0]!.cites).toEqual([]);
    expect(ok.stale.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.stale.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    const bad = crossCutFork(M('noEvidence'), 'boot');
    expect(bad.stale.ops[0]!.epoch).toBe(0);
    expect(bad.w.acks.has(bad.stale.version)).toBe(true);
    expect(lawsOf(bad.w)).toContain('E1');
  });

  it("the review's first schedule: carried epoch acked, a replay cut, install, a crash, a held edit before the first welcome: stamped at the sibling's epoch by the durable evidence; evidence kept in memory only stamps it 0, and the same history lived without the crash stamps it 1", () => {
    const ok = cutInstallCrashHeld(CLEAN);
    expect(ok.held.ops[0]!.cites).toEqual([]);
    expect(ok.held.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.held.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    expect(e2Of(() => cutInstalled(CLEAN).w)).toEqual([]);
    const bad = cutInstallCrashHeld(M('evidenceInMemory'));
    expect(bad.held.ops[0]!.epoch).toBe(0);
    expect(lawsOf(bad.w)).toEqual(['E1']);
    expect(e2Of(() => cutInstalled(M('evidenceInMemory')).w)).toEqual([
      'E2.epoch',
    ]);
  });

  it("the review's second schedule: a delete carrying epoch 1, a replay cut drops the tombstone and its baseline, a plain recreate: stamped 0 and admitted; floors kept across the generation lift it to 1 and it is refused", () => {
    const ok = droppedTombstone(CLEAN);
    expect(ok.del.ops[0]!.kind).toBe('delete');
    expect(ok.del.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.del.version)).toBe(true);
    expect(ok.recreate.ops[0]!.cites).toEqual([]);
    expect(ok.recreate.ops[0]!.epoch).toBe(0);
    expect(ok.w.acks.has(ok.recreate.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    const bad = droppedTombstone(M('floorsKeptAcrossGen'));
    expect(bad.recreate.ops[0]!.epoch).toBe(1);
    expect(bad.w.refusedVersions.has(bad.recreate.version)).toBe(true);
    expect(bad.w.violations.map((v) => [v.check, v.lowered])).toEqual([
      ['E7', 'tombstone'],
    ]);
  });

  it("evidence from a kept own sibling, an own delete there in that generation, a replay cut that drops the tombstone: the new generation's install replaces the evidence by its own, so the recreate is stamped 0 and admitted; evidence kept across the generation stamps it 1 and it is refused", () => {
    const ok = evidenceThenDrop(CLEAN);
    expect(ok.del.ops[0]!.epoch).toBe(1);
    expect(ok.recreate.ops[0]!.epoch).toBe(0);
    expect(ok.w.acks.has(ok.recreate.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    const bad = evidenceThenDrop(M('evidenceKeptAcrossGen'));
    expect(bad.recreate.ops[0]!.epoch).toBe(1);
    expect(bad.w.refusedVersions.has(bad.recreate.version)).toBe(true);
    expect(bad.w.violations.map((v) => [v.check, v.lowered])).toEqual([
      ['E7', 'tombstone'],
    ]);
  });

  it('a pending write of the older generation replayed into the new one counts after that adopted; not counted, a stale fork replaces it below its epoch', () => {
    const ok = replayedTail(CLEAN, 'boot');
    expect(replayedTail(CLEAN).stale.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.carried.version)).toBe(true);
    expect(ok.stale.ops[0]!.epoch).toBe(1);
    expect(ok.w.violations).toEqual([]);
    const bad = replayedTail(M('replayedNotCounted'), 'boot');
    expect(bad.stale.ops[0]!.epoch).toBe(0);
    expect(lawsOf(bad.w)).toContain('E1');
  });

  it("the evidence is set by the install that adopts a generation and does not change inside it; a same-generation install that no longer shows the own sibling keeps it, the next generation's install removes it; lowered inside the generation, the engine resumed after a crash stamps below the one that lived on", () => {
    const ok = evidenceLife(CLEAN);
    expect([ok.installed, ok.sameGen, ok.nextGen]).toEqual([1, 1, 0]);
    expect(ok.w.violations).toEqual([]);
    expect(e2Of(() => ownLostInGen(CLEAN))).toEqual([]);
    const lowered = evidenceLife(M('evidenceLoweredSameGen'));
    expect(lowered.sameGen).toBe(0);
    expect(e2Of(() => ownLostInGen(M('evidenceLoweredSameGen')))).toEqual([
      'E2.epoch',
    ]);
    const kept = evidenceLife(M('evidenceKeptAcrossGen'));
    expect(kept.nextGen).toBe(1);
  });

  it('an up-to-date welcome carries no evidence and changes none; cleared there, a held edit after a reboot replaces the own sibling below its epoch', () => {
    const ok = upToDate(CLEAN);
    expect(ok.w.reached.has('upToDateWelcome')).toBe(true);
    expect(ok.held.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.held.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    const bad = upToDate(M('upToDateClearsEvidence'));
    expect(bad.held.ops[0]!.epoch).toBe(0);
    expect(lawsOf(bad.w)).toContain('E1');
  });

  it('a pending seed restored after a reboot registers the seed and its dependents only, so the next plain write cites nothing and is admitted at 0 as without the reboot; registering the carried entries cites a dead-lineage write and is refused, and the resumed engine stamps unlike the one that lived on', () => {
    for (const reboot of [false, true]) {
      const ok = carriedAcrossReboot(CLEAN, reboot);
      expect(ok.carried.ops[0]!.epoch).toBe(1);
      expect(ok.next.ops[0]!.cites).toEqual([]);
      expect(ok.next.ops[0]!.epoch).toBe(0);
      expect(ok.w.acks.has(ok.next.version)).toBe(true);
      expect(ok.w.violations).toEqual([]);
    }
    expect(e2Of(() => seedPending(CLEAN).w)).toEqual([]);
    const bad = carriedAcrossReboot(M('restoreRegistersCarried'), true);
    expect(bad.next.ops[0]!.cites).toEqual([
      { origin: OWN, stamp: bad.carried.stamp },
    ]);
    expect(bad.next.ops[0]!.epoch).toBe(1);
    expect(bad.w.refusedVersions.has(bad.next.version)).toBe(true);
    expect(lawsOf(bad.w)).toEqual(['E7']);
    expect(e2Of(() => seedPending(M('restoreRegistersCarried')).w)).toEqual([
      'E2.epoch',
    ]);
  });

  it('the entries a seed carries do not count as writes of the new lineage; counted, the next plain write is stamped at the carried epoch and refused', () => {
    const bad = carriedAcrossReboot(M('seedCountsCarried'), false);
    expect(bad.next.ops[0]!.cites).toEqual([]);
    expect(bad.next.ops[0]!.epoch).toBe(1);
    expect(bad.w.refusedVersions.has(bad.next.version)).toBe(true);
    expect(lawsOf(bad.w)).toEqual(['E7']);
  });
});

describe("MODEL resume: a write's generation is its binding, and eligibility", () => {
  it('a plain write minted offline in the older generation, carrying the epoch of an own tombstone the replay cut drops, is replayed into the new generation and refused epoch-bump: excused as the binding case', () => {
    const r = mintedBeforeDrop(CLEAN);
    expect(r.del.ops[0]!.epoch).toBe(1);
    expect(r.recreate.ops[0]!.cites).toEqual([
      { origin: OWN, stamp: r.del.stamp },
    ]);
    expect(r.recreate.ops[0]!.epoch).toBe(1);
    expect(r.w.refusedVersions.has(r.recreate.version)).toBe(true);
    expect(r.w.oldGen).toEqual([
      { version: r.recreate.version, tombstone: true, lost: false },
    ]);
    expect(r.w.violations).toEqual([]);
  });

  it("the hunt's schedule: a crash loses the first install of the new generation; a held edit after the reboot belongs to the restored generation, is stamped 1 by its acked delete, and is refused in the new one: excused for that reason; with the install durable it is stamped 0 and admitted", () => {
    const r = lostInstall(CLEAN, false);
    expect(r.del.ops[0]!.epoch).toBe(1);
    expect(r.w.acks.has(r.del.version)).toBe(true);
    expect(r.genAtMint).toBe(r.w.roomGen());
    expect(r.held.ops[0]!.epoch).toBe(1);
    expect(r.w.refusedVersions.has(r.held.version)).toBe(true);
    expect(r.w.oldGen).toEqual([
      { version: r.held.version, tombstone: true, lost: true },
    ]);
    expect(r.w.violations).toEqual([]);
    const control = lostInstall(CLEAN, true);
    expect(control.held.ops[0]!.epoch).toBe(0);
    expect(control.w.acks.has(control.held.version)).toBe(true);
    expect(control.w.oldGen).toEqual([]);
    expect(control.w.violations).toEqual([]);
  });

  it("the hunt's variant: a discard cut, a replay cut, the install lost in a crash, a held root edit stamped 1: under eligibility it is discarded at the install and never sent", () => {
    const r = lostInstallAcrossDiscard(CLEAN);
    expect(r.root.ops[0]!.epoch).toBe(1);
    expect(r.w.acks.has(r.root.version)).toBe(true);
    expect(r.held.ops[0]!.epoch).toBe(1);
    expect(r.w.discarded.has(r.held.version)).toBe(true);
    expect(r.w.sentAt(r.held.version)).toBeUndefined();
    expect(r.w.violations).toEqual([]);
  });

  it("the audit's schedule: a pending write across a discard cut the client never installed, then a replay cut: discarded, not refused; deciding by the welcome's policy alone replays it and it is refused, which E7 does not excuse", () => {
    const ok = skippedDiscard(CLEAN);
    expect(ok.first.ops[0]!.epoch).toBe(1);
    expect(ok.again.ops[0]!.epoch).toBe(1);
    expect(ok.w.discarded.has(ok.again.version)).toBe(true);
    expect(ok.w.sentAt(ok.again.version)).toBeUndefined();
    expect(ok.w.violations).toEqual([]);
    const bad = skippedDiscard(M('noEligibility'));
    expect(bad.w.refusedVersions.has(bad.again.version)).toBe(true);
    expect(lawsOf(bad.w)).toEqual(['E7']);
  });
});

describe('MODEL resume: the hunts (delete-heavy, no path may bump, crashes around installs)', () => {
  const hunt = (losesInstall: boolean, guard: boolean): SweepResult =>
    sweep(CLEAN, {
      gen: runHunt(losesInstall, guard),
      seeds: HUNT_SEEDS,
      steps: HUNT_STEPS,
    });

  for (const losesInstall of [false, true])
    it(
      `E1 to E7 hold, E2 included, with crashes that ${losesInstall ? 'lose' : 'keep'} the install of a new generation; every seed sent has the seed's shape; every excused refusal is the binding case`,
      () => {
        const r = hunt(losesInstall, false);
        expect(r.examples).toEqual([]);
        expect(r.seedsSent).toBeGreaterThan(0);
        expect(r.oldGen.length).toBeGreaterThan(0);
        expect(r.oldGen.filter((x) => !x.tombstone)).toEqual([]);
        if (losesInstall)
          expect(r.oldGen.filter((x) => x.lost).length).toBeGreaterThan(0);
      },
      LONG,
    );

  it(
    'with every crash that would lose the install of the room generation made durable first, no excused refusal comes from a lost install',
    () => {
      for (const losesInstall of [false, true]) {
        const r = hunt(losesInstall, true);
        expect(r.examples).toEqual([]);
        expect(r.oldGen.filter((x) => x.lost)).toEqual([]);
      }
    },
    LONG,
  );
});

describe('MODEL resume: a crash changes the stamps and nothing else', () => {
  const peerAhead = (cfg: Cfg) => {
    const w = new World(cfg, { canBump: [] });
    w.peer('a', false, 1000);
    w.connect();
    w.settle();
    w.flushAll();
    return w;
  };
  const evicted = (cfg: Cfg) => {
    const w = peerAhead(cfg);
    w.evict();
    return w;
  };

  it('the schedule: a peer far ahead, the client installs and mints nothing, an eviction into an empty lineage, one run crashes, both seed and then write: the stamps differ, version, epoch and cites are equal, no law is red; E2 is judged at that point', () => {
    const lived = evicted(CLEAN);
    const resumed = evicted(CLEAN);
    resumed.crash();
    const seeds: Env[] = [];
    const next: Env[] = [];
    for (const w of [lived, resumed]) {
      w.connect();
      w.settle();
      const seed = w.sends.find((e) => e.seed === true)!;
      expect(w.acks.has(seed.version)).toBe(true);
      seeds.push(seed);
      const x = w.write('b', false);
      w.settle();
      expect(w.acks.has(x.version)).toBe(true);
      next.push(x);
      expect(w.violations).toEqual([]);
    }
    const [sa, sb] = seeds as [Env, Env];
    const [a, b] = next as [Env, Env];
    expect(sa.stamp).toBeGreaterThan(1000);
    expect(sb.stamp).toBeLessThan(1000);
    expect(a.stamp).toBeGreaterThan(1000);
    expect(b.stamp).toBeLessThan(1000);
    expect([a.version, a.ops[0]!.epoch]).toEqual([b.version, b.ops[0]!.epoch]);
    expect(a.ops[0]!.cites.map((d) => lived.dotName(d))).toEqual(
      b.ops[0]!.cites.map((d) => resumed.dotName(d)),
    );
    const root = (w: World) => w.write('', false);
    const ra = root(lived);
    const rb = root(resumed);
    expect(ra.ops[0]!.cites.map((d) => lived.dotName(d))).toEqual([
      `${OWN}#${sa.version}`,
    ]);
    expect(rb.ops[0]!.cites.map((d) => resumed.dotName(d))).toEqual([
      `${OWN}#${sb.version}`,
    ]);
    expect(e2Of(() => evicted(CLEAN))).toEqual([]);
  });

  it('a held edit after a reboot is stamped above the own stamps only, so below the same edit made by the engine that lived on; E2 compares version, epoch and cites, never stamps', () => {
    const lived = peerAhead(CLEAN);
    const resumed = peerAhead(CLEAN);
    resumed.crash();
    const a = lived.write('a', false, 0);
    const b = resumed.write('a', false);
    expect(a.version).toBe(b.version);
    expect(a.ops[0]!.epoch).toBe(b.ops[0]!.epoch);
    expect(a.stamp).toBeGreaterThan(1000);
    expect(b.stamp).toBeLessThan(1000);
    resumed.connect();
    resumed.settle();
    expect(resumed.acks.has(b.version)).toBe(true);
    expect(resumed.violations).toEqual([]);
    expect(e2Of(() => peerAhead(CLEAN))).toEqual([]);
  });

  it("E4.cites: a write citing a peer sibling far ahead is stamped above it; with a load that does not observe the snapshot's stamps it is stamped below, and only E4.cites is red", () => {
    const run = (cfg: Cfg) => {
      const w = peerAhead(cfg);
      const x = w.write('a', false);
      w.settle();
      return { w, x };
    };
    const ok = run(CLEAN);
    expect(ok.x.ops[0]!.cites.length).toBe(1);
    expect(ok.x.stamp).toBeGreaterThan(ok.x.ops[0]!.cites[0]!.stamp);
    expect(ok.w.violations).toEqual([]);
    const bad = run(M('loadNoObserve'));
    expect(bad.x.stamp).toBeLessThan(bad.x.ops[0]!.cites[0]!.stamp);
    expect(checksOf(bad.w)).toEqual(['E4.cites']);
  });

  for (const [mutant, check, only] of [
    ['clockNotRestored', 'E4.order', false],
    ['loadNoObserve', 'E4.cites', true],
  ] as const)
    it(
      `${mutant}: ${check} is red in at least 20 of ${SEEDS} seeds${only ? ', and no other check is' : ''}`,
      () => {
        const r = sweep(M(mutant), { e2: false });
        expect(r.kills.get(check)).toBeGreaterThanOrEqual(20);
        if (only) expect([...r.kills.keys()]).toEqual([check]);
      },
      LONG,
    );

  const refusedThenReplaced = (cfg: Cfg) => {
    const w = new World(cfg, { canBump: [] });
    w.connect();
    w.settle();
    const f = w.fork();
    const refused = w.write('a', true);
    w.settle();
    const replaced = w.write('a', false, f);
    w.settle();
    const x = w.write('a', false);
    w.settle();
    return { w, refused, replaced, x };
  };

  it("E7's first exception from the registers: a refused bump, then an admitted fork commit at its path that replaces it; with the same-origin replacement broken the next plain write is lifted by the refused bump and refused: red, where the historical search excused it", () => {
    const ok = refusedThenReplaced(CLEAN);
    expect(ok.w.refusedVersions.has(ok.refused.version)).toBe(true);
    expect(ok.w.acks.has(ok.replaced.version)).toBe(true);
    expect(ok.x.ops[0]!.epoch).toBe(0);
    expect(ok.w.acks.has(ok.x.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    const bad = refusedThenReplaced(M('applyKeepsOwn'));
    expect(bad.w.acks.has(bad.replaced.version)).toBe(true);
    expect(bad.x.ops[0]!.epoch).toBe(1);
    expect(bad.w.refusedVersions.has(bad.x.version)).toBe(true);
    expect(lawsOf(bad.w)).toEqual(['E7']);
    expect(bad.w.e7).toEqual({ both: 0, historyOnly: 1, registersOnly: 0 });
  });

  it(
    "E7's first exception from the registers: over the random sweep and the hunts every excuse the historical search granted is still granted, and none is new",
    () => {
      const counts = [
        clean().e7,
        ...[false, true].map(
          (lose) =>
            sweep(CLEAN, {
              gen: runHunt(lose, false),
              seeds: HUNT_SEEDS,
              steps: HUNT_STEPS,
              e2: false,
            }).e7,
        ),
      ];
      for (const c of counts) {
        expect(c.both).toBeGreaterThan(0);
        expect([c.historyOnly, c.registersOnly]).toEqual([0, 0]);
      }
    },
    LONG,
  );

  const ownReplacedTwice = (cfg: Cfg) => {
    const w = new World(cfg, { canBump: [] });
    w.peer('a', true);
    w.connect();
    w.settle();
    w.write('a', false);
    w.settle();
    const second = w.write('a', false);
    w.settle();
    w.cut('replay');
    w.connect();
    w.settle();
    const held = w.roomHoldsOwn('a');
    const x = w.write('a', false);
    w.settle();
    return { w, second, held, x };
  };

  it("E1's witness is the relay's own: with the same-origin replacement broken so that the room's register loses the own sibling, the next write is stamped 0 and admitted, and E1 is red from the witness", () => {
    const ok = ownReplacedTwice(CLEAN);
    expect(ok.second.ops[0]!.epoch).toBe(1);
    expect(ok.held).toBe(true);
    expect(ok.x.ops[0]!.epoch).toBe(1);
    expect(ok.w.violations).toEqual([]);
    const bad = ownReplacedTwice(M('applyLosesOwn'));
    expect(bad.held).toBe(false);
    expect(bad.x.ops[0]!.epoch).toBe(0);
    expect(bad.w.acks.has(bad.x.version)).toBe(true);
    expect(lawsOf(bad.w)).toEqual(['E1']);
  });

  const twoDeletes = (cfg: Cfg) => {
    const w = new World(cfg, { canBump: [] });
    w.peer('a', true);
    w.connect();
    w.settle();
    w.write('a', false);
    w.settle();
    w.peer('a', false, 0, 'delete');
    w.crash();
    const del = w.write('a', false, 'live', 'delete');
    w.connect();
    w.settle();
    w.cut('replay');
    w.connect();
    w.settle();
    const recreate = w.write('a', false);
    w.settle();
    return { w, del, recreate };
  };

  it("peers delete too: a peer's delete and a concurrent own delete leave two tombstones, which a replay cut keeps; the recreate is stamped at the own tombstone's epoch; with the guard at three deletes the cut drops both, the recreate is stamped 0 and replaces the own tombstone at 1", () => {
    const ok = twoDeletes(CLEAN);
    expect(ok.del.ops[0]!.cites).toEqual([]);
    expect(ok.del.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.del.version)).toBe(true);
    expect(ok.w.reached.has('twoDeletesAtCut')).toBe(true);
    expect(ok.recreate.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.recreate.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    const bad = twoDeletes(M('cutGuardThree'));
    expect(bad.recreate.ops[0]!.epoch).toBe(0);
    expect(bad.w.acks.has(bad.recreate.version)).toBe(true);
    expect(lawsOf(bad.w)).toEqual(['E1']);
  });

  const early = (cfg: Cfg, crash: boolean) => {
    const w = new World(cfg, { canBump: [] });
    w.peer('a', true);
    w.peer('b', true);
    const x = w.write('a', false);
    const y = w.write('b', true, 'live', 'delete');
    w.flushAll();
    if (crash) w.crash();
    return { w, x, y };
  };

  it('a write before the first adoption: no generation until the first adopted binds it, sent after that install and admitted, across a reboot too; E2 holds at that point', () => {
    for (const crash of [false, true]) {
      const { w, x, y } = early(CLEAN, crash);
      expect(x.ops[0]).toEqual({ path: 'a', kind: 'set', epoch: 0, cites: [] });
      expect(y.ops[0]!.epoch).toBe(1);
      expect(w.sentAt(x.version)).toBeUndefined();
      w.connect();
      w.settle();
      expect(w.sentT(x.version)!).toBeGreaterThan(w.firstInstallT()!);
      expect(w.acks.has(x.version)).toBe(true);
      expect(w.acks.has(y.version)).toBe(true);
      expect(w.reached.has('writeBeforeAdoption')).toBe(true);
      expect(w.violations).toEqual([]);
      expect(e2Of(() => early(CLEAN, crash).w)).toEqual([]);
    }
  });
});

describe('MODEL resume: the fold is a reducer over one record at a time', () => {
  it(
    'F.same, F.bounded and F.snapshot are judged at every durable prefix and at the end of every history',
    () => {
      const r = clean();
      expect(r.fJudged.same).toBeGreaterThan(SEEDS);
      expect(r.fJudged.bounded).toBeGreaterThan(SEEDS);
      expect(r.fJudged.snapshot).toBeGreaterThan(SEEDS);
      expect(r.examples).toEqual([]);
    },
    LONG,
  );

  const receiptAtNewGen = (cfg: Cfg) => {
    const w = new World(cfg, { canBump: [] });
    w.peer('a', true);
    w.connect();
    w.settle();
    const del = w.write('a', false, 'live', 'delete');
    w.flush();
    w.send();
    w.relay();
    w.cut('replay');
    w.connect();
    w.settle();
    const recreate = w.write('a', false);
    w.settle();
    return { w, del, recreate };
  };

  const receiptSameGen = (cfg: Cfg) => {
    const w = new World(cfg, { canBump: [] });
    w.peer('a', true);
    w.connect();
    w.settle();
    const x = w.write('a', false);
    w.flush();
    w.send();
    w.relay();
    w.disconnect();
    w.connect();
    w.settle();
    w.crash();
    const held = w.write('a', false);
    w.connect();
    w.settle();
    return { w, x, held };
  };

  const ackOf = (w: World, version: number) =>
    w.stored().find((s) => s.rec.k === 'acked' && s.rec.version === version)
      ?.rec;

  it('an ack from the relay carries no receipt flag; an ack from the receipts of an install carries it, at the install of another generation and of the one held', () => {
    const relay = new World(CLEAN, { canBump: [] });
    relay.connect();
    relay.settle();
    const env = relay.write('a', false);
    relay.settle();
    expect(ackOf(relay, env.version)).toEqual({
      k: 'acked',
      version: env.version,
    });
    const other = receiptAtNewGen(CLEAN);
    expect(ackOf(other.w, other.del.version)).toEqual({
      k: 'acked',
      version: other.del.version,
      receipt: true,
    });
    const same = receiptSameGen(CLEAN);
    expect(ackOf(same.w, same.x.version)).toEqual({
      k: 'acked',
      version: same.x.version,
      receipt: true,
    });
  });

  it("a receipt ack at the install of another generation raises nothing: the delete's tombstone and baseline a replay cut dropped, the recreate is stamped 0 and admitted; with the flag ignored the ack raises the settled floor, the recreate is stamped 1 and refused", () => {
    const ok = receiptAtNewGen(CLEAN);
    expect(ok.del.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.del.version)).toBe(true);
    expect(ok.recreate.ops[0]!.epoch).toBe(0);
    expect(ok.w.acks.has(ok.recreate.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    const bad = receiptAtNewGen(M('receiptCountsAtAdopt'));
    expect(bad.recreate.ops[0]!.epoch).toBe(1);
    expect(bad.w.refusedVersions.has(bad.recreate.version)).toBe(true);
    expect(bad.w.violations.map((v) => [v.check, v.lowered])).toEqual([
      ['E7', 'tombstone'],
    ]);
  });

  it('a receipt ack at an install of the generation held counts: a held edit after a reboot is stamped at its epoch; with a receipt ack never counting, or the bit not cleared by that install, it is stamped 0 and replaces the own sibling at 1', () => {
    const ok = receiptSameGen(CLEAN);
    expect(ok.x.ops[0]!.epoch).toBe(1);
    expect(ok.held.ops[0]!.cites).toEqual([]);
    expect(ok.held.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.held.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    for (const m of ['receiptNeverCounts', 'bitNotCleared'] as const) {
      const bad = receiptSameGen(M(m));
      expect(bad.held.ops[0]!.epoch).toBe(0);
      expect(bad.w.acks.has(bad.held.version)).toBe(true);
      expect(lawsOf(bad.w)).toEqual(['E1']);
    }
  });

  it('the settled floor is emptied by an adopted of another generation; kept, the recreate after a replay cut that dropped the tombstone is stamped 1 and refused', () => {
    const bad = droppedTombstone(M('settledKeptAcrossGen'));
    expect(bad.w.acks.has(bad.del.version)).toBe(true);
    expect(bad.recreate.ops[0]!.epoch).toBe(1);
    expect(bad.w.refusedVersions.has(bad.recreate.version)).toBe(true);
    expect(bad.w.violations.map((v) => [v.check, v.lowered])).toEqual([
      ['E7', 'tombstone'],
    ]);
  });

  it('the state names no acked or judged write: a step that keeps the epochs of acked writes in a set of its own stamps the same and is red on F.bounded only', () => {
    const run = (cfg: Cfg) => {
      const w = new World(cfg, { canBump: [] });
      w.peer('a', true);
      w.connect();
      w.settle();
      const x = w.write('a', false);
      w.settle();
      w.crash();
      const held = w.write('a', false);
      w.connect();
      w.settle();
      return { w, x, held };
    };
    const ok = run(CLEAN);
    expect(ok.held.ops[0]!.epoch).toBe(1);
    expect(ok.w.violations).toEqual([]);
    const bad = run(M('stepKeepsSettled'));
    expect(bad.held.ops[0]!.epoch).toBe(1);
    expect(checksOf(bad.w)).toEqual(['F.bounded']);
  });
});

describe("MODEL resume: the second gate's conditions", () => {
  const ackedThenHeld = (cfg: Cfg) => {
    const w = new World(cfg, { canBump: [] });
    w.peer('a', true);
    w.connect();
    w.settle();
    w.write('a', false);
    w.settle();
    w.write('b', false, 'live', 'delete');
    w.settle();
    return w;
  };
  const archives = [
    'archiveSettled',
    'archiveNested',
    'archiveString',
    'archiveByPath',
  ] as const;

  it("F.bounded reads the state's shape: the gate's edit (every settled version kept in a list) and three forms a field-name check misses (a nested object, a string that grows, lists keyed by path) stamp the same, E2 holds, and only F.bounded is red", () => {
    const heldOf = (cfg: Cfg) => {
      const w = ackedThenHeld(cfg);
      w.crash();
      const held = w.write('a', false);
      w.connect();
      w.settle();
      return { w, held };
    };
    const ok = heldOf(CLEAN);
    expect(ok.held.ops[0]!.epoch).toBe(1);
    expect(ok.w.violations).toEqual([]);
    for (const m of archives) {
      const bad = heldOf(M(m));
      expect(bad.held.ops[0]!.epoch).toBe(1);
      expect(checksOf(bad.w)).toEqual(['F.bounded']);
      expect(e2Of(() => ackedThenHeld(M(m)))).toEqual([]);
    }
  });

  it(
    `the archive mutants: F.bounded is red in at least 1000 of ${SEEDS} seeds, and no other check is`,
    () => {
      for (const m of archives) {
        const r = sweep(M(m), { e2: false });
        expect([...r.kills.keys()]).toEqual(['F.bounded']);
        expect(r.kills.get('F.bounded')).toBeGreaterThanOrEqual(1000);
      }
    },
    LONG,
  );

  const receipts = (cfg: Cfg, e2 = true): SweepResult =>
    sweep(cfg, {
      gen: runReceipts,
      seeds: RECEIPT_SEEDS,
      steps: RECEIPT_STEPS,
      e2,
    });

  it(
    `the receipt generator, unbroken: E1 to E7 and F hold, E2 included, over ${RECEIPT_SEEDS} seeds; both of the gate's schedules are reached in at least 20 seeds each`,
    () => {
      const r = receipts(CLEAN);
      expect(r.examples).toEqual([]);
      expect(r.reached.get('receiptAckAcrossCut') ?? 0).toBeGreaterThanOrEqual(
        20,
      );
      expect(r.reached.get('receiptAckHeld') ?? 0).toBeGreaterThanOrEqual(20);
      expect(r.oldGen.filter((x) => !x.tombstone)).toEqual([]);
    },
    LONG,
  );

  for (const [mutant, check] of [
    ['receiptCountsAtAdopt', 'E7'],
    ['receiptNeverCounts', 'E1'],
    ['bitNotCleared', 'E1'],
  ] as const)
    it(
      `${mutant}: ${check} is red in at least 20 of ${RECEIPT_SEEDS} seeds of the receipt generator`,
      () => {
        expect(
          receipts(M(mutant), false).kills.get(check),
        ).toBeGreaterThanOrEqual(20);
      },
      LONG,
    );

  const pairAcked = (cfg: Cfg) => {
    const w = new World(cfg, { canBump: [] });
    w.peer('a', true);
    w.connect();
    w.settle();
    const pair = w.write('b', false, 'live', 'set', 'a');
    w.settle();
    w.crash();
    const held = w.write('b', false, 'live', 'set', 'a');
    w.connect();
    w.settle();
    return { w, pair, held };
  };

  const pairPending = (cfg: Cfg) => {
    const w = new World(cfg, { canBump: [] });
    w.peer('a', true);
    const f = w.fork();
    w.connect();
    w.settle();
    const pair = w.write('b', false, 'live', 'set', 'a');
    w.flush();
    const stale = w.write('b', false, f, 'set', 'a');
    w.settle();
    return { w, pair, stale };
  };

  it("an envelope with two ops: each op stamped by the stamping rule at its own path, the fold counts each op, acked or pending; counting only an envelope's first op, the second op of the next write is stamped 0 and replaces the own sibling at 1", () => {
    const ok = pairAcked(CLEAN);
    expect(ok.pair.ops.map((o) => [o.path, o.epoch])).toEqual([
      ['b', 0],
      ['a', 1],
    ]);
    expect(ok.w.acks.has(ok.pair.version)).toBe(true);
    expect(ok.held.ops.map((o) => [o.path, o.epoch])).toEqual([
      ['b', 0],
      ['a', 1],
    ]);
    expect(ok.w.acks.has(ok.held.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    const pend = pairPending(CLEAN);
    expect(pend.stale.ops[1]!.cites).toEqual([]);
    expect(pend.stale.ops[1]!.epoch).toBe(1);
    expect(pend.w.acks.has(pend.stale.version)).toBe(true);
    expect(pend.w.violations).toEqual([]);
    const bad = pairAcked(M('firstOpOnly'));
    expect(bad.held.ops.map((o) => [o.path, o.epoch])).toEqual([
      ['b', 0],
      ['a', 0],
    ]);
    expect(bad.w.acks.has(bad.held.version)).toBe(true);
    expect(lawsOf(bad.w)).toEqual(['E1']);
    const badPend = pairPending(M('firstOpOnly'));
    expect(badPend.stale.ops[1]!.epoch).toBe(0);
    expect(badPend.w.acks.has(badPend.stale.version)).toBe(true);
    expect(lawsOf(badPend.w)).toEqual(['E1']);
  });

  it('the relay judges every op: a bumped envelope whose first op may bump and whose second may not is refused whole', () => {
    const w = new World(CLEAN, { canBump: ['a'] });
    w.connect();
    w.settle();
    const pair = w.write('a', true, 'live', 'set', 'b');
    w.settle();
    expect(pair.ops.map((o) => [o.path, o.epoch])).toEqual([
      ['a', 1],
      ['b', 1],
    ]);
    expect(w.refusedVersions.has(pair.version)).toBe(true);
    expect(w.roomHoldsOwn('a')).toBe(false);
    expect(w.violations).toEqual([]);
  });

  it(
    `firstOpOnly: E1 is red in at least 20 of ${SEEDS} seeds`,
    () => {
      expect(
        sweep(M('firstOpOnly'), { e2: false }).kills.get('E1'),
      ).toBeGreaterThanOrEqual(20);
    },
    LONG,
  );
});
