/**
 * MODEL: how a relay decides who creates a room, and which pending writes survive a chain of cuts.
 * A design record independent of the relay: it tests none of its code.
 *
 * One `Relay` is one relay process. It holds memory only: the room, its members, the answer queue. Storage is
 * the host's: an optional checkpoint and the groups of records written after it, of which a prefix is durable.
 * A crash boots a new relay from the durable groups; a hydrate boots a new relay from a checkpoint alone. The
 * two instances share nothing but a source of fresh ids. The oracle (`World`) keeps its own history, built from
 * the schedule (who sent what, which cuts with which policy, when durability advanced, when a crash or hydrate
 * happened) and from what the relay delivered or stored; it never reads the relay's room.
 *
 * Rules under test (property names in brackets).
 *  - lineage is minted at creation and kept by every cut [lineage]; instance is fresh at creation, at every cut
 *    and at every hydrate without fields [freshInstance]; index is 0 at creation, plus one per cut [index];
 *    replayBase is 0 at creation, kept by a replay cut, set to the cut's own index by a discard cut [replayBase].
 *    A cut writes them once into a cut record and a generation record that agree [recordsAgree]; every stored
 *    record matches the schedule and carries the next sequence number [storedRecords, sequence].
 *  - every welcome (snapshot, delta, up-to-date) carries lineage, instance, index, replayBase, empty, sequence
 *    and schema version [index, replayBase, emptyOnWelcome, sequence, schemaOnWelcome, variant].
 *  - a generation is announced only after the record that made it is durable [announcedDurable].
 *  - a pending write of (lineage L, index i) continues into a generation iff L is its lineage and
 *    i >= replayBase, which equals a walk of the cut policies between them [eligibility].
 *  - a room is empty until the first admission in its lineage; refusals do not end it. `empty` is a field of
 *    the checkpoint, restored exactly as stored; a checkpoint without the field hydrates as not empty
 *    [checkpointFields, emptyOnWelcome].
 *  - a checkpoint without the generation fields (any of lineage, instance, index, replayBase missing or invalid:
 *    lineage and instance must be non-empty strings, index a safe integer of 0 or more, replayBase a safe
 *    integer from 0 to index; instance and index alone are not the fields, and a protocol-5 generation record,
 *    legacy by the restore rule, is that "instance and index only" shape the generator already makes) hydrates as a new
 *    lineage with a fresh instance,
 *    index 0, replayBase 0, no maxima, no admissions, no refusals and no receipts: every answer in that lineage
 *    is the judgment of its own rows alone, with one exception: the registers that entered bound the origins
 *    they hold, so a version at or below the highest stamp they hold for its origin is refused 'order'
 *    [legacyForgets]. An origin they hold no trace of is new. Its boot writes ONE record of the cut kind, reason
 *    restore, at the next sequence number, holding the new generation fields [storedRecords, sequence]; every
 *    welcome and queued answer after it waits for its durability [announcedDurable, behindDurable]; lost in a
 *    crash, the next boot mints another lineage and instance [lineage, freshInstance]. A restore with the
 *    fields writes nothing and advances nothing [storedRecords, sequence, variant].
 *  - within one room's storage life a sequence number on a delivered welcome names one instance, so a hello
 *    with a checkpoint's sequence number after a restore without fields gets a snapshot [seqNamesInstance].
 *  - a marked seed must be one root set that cites nothing at epoch 0; anything else fails validation with
 *    reason seed-shape and ejects its sender, before the generation fence [ejectReason]. The label seed-shape
 *    is the model's; in the relay it is `reason: 'malformed'` with `detail: 'seed-shape'`.
 *  - admission order: generation fence, schema, duplicate (admitted in this generation or named by the
 *    lineage's receipts), remembered refusal (the same reason again), order, the empty test for a marked seed
 *    ('seeded'), room policy (ejects), admission gates [checkOrder]. The oracle states this order for itself;
 *    every answer is read where it was delivered to its sender, never from a return value.
 *  - the 'order' check: a version at or below its origin's last stamp is refused. The last stamp is the stamp
 *    of the origin's highest version admitted in the generation, or, before its first admission there, the
 *    stamp the generation started it from: at a cut the highest the room ever admitted from it (a cut's seed
 *    holds nothing above that), at a restore without fields the highest the restored registers hold for it,
 *    at creation none. So a version refused or never admitted before a cut is not judged afresh after it when
 *    the room already admitted a later one [checkOrder].
 *  - generation and order drops are answered at once, write no row and do not advance the sequence
 *    [atOnce, storedRecords, sequence]; also after a restore without fields before its record is durable, and
 *    such a drop names no generation [dropBeforeRestore]. "Everything after it waits" covers what names the
 *    generation or stands for committed state: welcomes, the answers of rows and the schema answer. Only a
 *    generation drop can happen in that window: an order drop needs an envelope stamped with the new instance,
 *    which no member learns before a welcome, and welcomes wait for the record. So dropBeforeRestore pins the
 *    generation case only, and the reach list asserts that the order case is never reached.
 *  - a schema drop (an envelope whose version is below the room's) is released through the queue: it is
 *    not a row, takes no sequence number and is not remembered, and it leaves only once everything queued
 *    ahead of it is durable [storedRecords, sequence, checkOrder, behindDurable]. At the moment it is
 *    delivered, the version it was judged against is durable: a FRESH instance booted from storage at that
 *    moment holds a room version above the envelope's [schemaDurable].
 *  - the hello's own schema reject is outside this model (the handshake is not modeled here); in the relay it
 *    follows the same rule, released through the queue.
 *  - a hello carries the instance its sender holds, none on a sender that holds none. A delta or
 *    up-to-date welcome is answered only when the hello's instance is the room's and its sequence allows it; a
 *    hello with no instance or another one is answered with a snapshot, whatever its sequence [variant].
 *  - a marked seed without a schema version is not tested at the schema step and, admitted into an empty room,
 *    leaves the room's version as it was [checkOrder, schemaOnWelcome].
 *  - an ordinary envelope carries no schema version and is not tested at the schema step, so after a
 *    raise a member's ordinary write is admitted. The one unmarked envelope with a version is a stale
 *    migration envelope, stamped below the room's version, which is dropped schema [checkOrder, schemaDurable].
 *  - the schema step is ordered: a version below the room's is dropped schema; equal or above goes on. A marked
 *    seed is tested like any envelope, so one below is dropped even in an empty room, which stays empty
 *    [checkOrder, schemaDurable, emptyOnWelcome]. Admitted into an empty room a seed creates it in the
 *    generation that is there; a marked seed never cuts and never changes a generation field [seedNeverCuts,
 *    index, replayBase, freshInstance, lineage].
 *  - the room takes a marked seed's schema version when it is higher: a seed admitted above the room's
 *    version raises it to its own, stored on its admission record and read back by a fresh instance
 *    [schemaOnWelcome, checkpointFields]; a seed at or below it leaves it. A seed is drawn one below, equal,
 *    one above and two or three above its welcome's version, so a raise of more than one is generated. A
 *    schema drop judged against a raise that is not yet durable waits for it, and is never heard if a crash
 *    loses it (gate schedules B1, B1b) [schemaDurable].
 *  - 'seeded' and gate refusals are rows with their own sequence number, remembered within their generation
 *    and forgotten at a cut. Every other answer and every welcome waits in one queue and leaves only once every
 *    row up to its place, its own row included, is durable [behindDurable]; so no seed hears 'seeded' unless an
 *    admission in its lineage is durable [seededHolds].
 *  - no version is admitted twice in a lineage [admittedOnce]; at most one marked seed is [oneSeed].
 *  - a well-formed marked seed that loses a non-empty room hears 'seeded' and its sender is not ejected
 *    [noEject]; a well-formed marked seed the room policy forbids in an empty room is ejected like any other
 *    write [ejectReason].
 *  - general validation runs before the seed shape: an envelope both malformed and a misshapen seed is
 *    ejected as malformed [ejectReason].
 *  - an envelope's origin is its sender's: one sent under another member's origin ejects its sender with
 *    reason origin-mismatch, after the seed shape and before the generation fence. Nothing of it is written,
 *    sequenced or answered, and only its sender hears of it [ejectReason]; every admitted envelope was sent
 *    by the member whose origin it carries [admittedFromOwnSeat].
 *  - a room is evicted iff it has no members, is empty, has schema version 0, ejected nobody, and storage knows
 *    nothing of it: no record was written for it past its creation record (no refusal row, no restore record,
 *    no cut) and it was not hydrated from a checkpoint. Eviction is read as its storage being deleted;
 *    the next join creates a new lineage [eviction]. A room that fails this stays, with its lineage and
 *    sequence number, whoever leaves.
 *  - within one room name, the sequence numbers of the records written to storage never repeat across
 *    lineages: read on every durable record after every step and on every stored record at an eviction, before
 *    it deletes them; creation records and the generation half of a cut are not counted [storedSeqOnce].
 *  - every envelope that is not ejected gets one answer and every join one welcome, unless a crash, a hydrate
 *    or an eviction drops the queue [answered].
 *
 * NON-COVERAGE:
 *  - values, registers, snapshots and deltas: an envelope is origin, version, instance, schema version, a seed
 *    mark and flags for its shape, the room policy and malformation. The admission gates are one condition of
 *    the room at the moment of a receive. Of the registers only their stamps are kept: every envelope is one
 *    root write that cites nothing, so the root register holds, per origin, the highest stamp admitted since
 *    the last discard cut, which installs a document none of the senders wrote.
 *  - the client: its seeding rule, its journal, its fates for a seed. Senders here send anything.
 *  - the handshake: hello ids, the reserved place of a welcome, join callbacks, the hello's schema reject. A
 *    hello carries only the instance and sequence its sender knows.
 *  - a second hello from one origin.
 *  - explicit, consensus and migration cuts are one operation; votes are not modeled; a migration cut only
 *    raises the schema version.
 *  - a present `seed: false`: the model writes "no mark" as `seed: false`, so that case belongs to the relay's
 *    own validation tests.
 *  - the seed's echo and what it tells an older client: no echo is modeled.
 *  - relay drops other than the generation fence; rate limits; direct messages; presence.
 *  - the delta journal: a delta is offered for any older sequence of the same instance.
 *  - a host restoring a record older than its latest durable one; one row illustrates what it breaks.
 *
 * ABSTRACTIONS:
 *  - bundled steps: a receive (judge, write its row, queue or deliver its answer); a cut (one group holding the
 *    cut record and the generation record, plus every welcome); a boot (read storage, fold it, write the
 *    restore record of a restored room without fields); an eviction (deletes the room's storage at once); one
 *    persist of n groups; one release of one answer. A drain is a bundle of releases and appears besides single
 *    releases.
 *  - the restore record is written in the boot here; the relay submits it through the release queue ahead of
 *    the first row or answer the room produces after the restore (the first hello, or a host's cut), and does
 *    not call the host from inside hydrate. No property can tell the two apart: in both, every welcome
 *    and every answer of a row waits behind the record, the drops that go at once name no generation, a
 *    checkpoint reads durable storage only, and a crash before the record is durable leaves nothing that
 *    named the lineage, so the next boot mints another.
 *  - an UNMARKED envelope above the room's version is a migration in the code. It stays outside this
 *    model, whose migration is the environment's migration cut; the relay's own migration tests cover it. An
 *    unmarked envelope here carries no version, or (a stale migration envelope) one below the room's. The
 *    generator never makes one at or above the room's (pinned: unmarkedAboveRoom and unmarkedAtRoom are never
 *    reached). Versions are integers; one below version 0 is -1.
 *  - crash points: before every step of a schedule, the final persist and releases included, so between a
 *    persist and a release, between two releases and right after a boot. Never inside one step.
 *  - an answer queued to a member who left is still delivered and counted.
 *  - the release queue releases only its head. So for an answer that writes no row (schema, duplicate, a
 *    remembered refusal), queuing it behind every group written so far and queuing it behind all but the last
 *    deliver the same: the group that raised the version, or admitted the write, has its own answer queued
 *    ahead at its own place. No test here tells those two apart; argued by reading, not run as a mutant. An
 *    answer that writes a row (admitted, a gate refusal, seeded) is told apart, and those edits are red.
 *  - fresh ids come from one source shared by every relay instance, standing in for random ids.
 *  - the creation record is the model's: the relay hands its host nothing at creation. It is stricter
 *    than the relay, and for eviction it counts as nothing written.
 *  - the sequence number is kept across a hydrate; creation does not advance it; a cut and the restore record
 *    of a restore without fields do.
 *  - the admission gates are one condition, labeled `citation`; `epoch-bump` behaves the same. The host refusal
 *    `compacting` is outside this model: the relay never emits it.
 *  - one pair of adjacent checks, duplicate and remembered refusal, never fails together in a generated history
 *    (a version is refused only when it is not admitted); its precedence is pinned with a hand-built stored
 *    shape, read on the delivered answer.
 *  - the generator shapes half of its hydrates as a round (two senders admit, are refused, the room is
 *    hydrated, both resend), so the answers after a hydrate show what it kept.
 *  - every tenth schedule opens with a race round (gate B1: a seed one above, then another member's seed at
 *    its welcome's version), so a schema drop judged against a raise that is not yet durable is generated; the
 *    round draws nothing, so every other draw of that schedule is unchanged.
 *
 * ASSUMPTIONS:
 *  - the extent on a hydrate without the generation fields cannot be broken in this model: it has no extent.
 *    Its maxima are generation state, cleared at every cut; the stamps a generation starts from are kept
 *    beside them.
 *  - storage keeps a durable prefix of the groups in order (atomic keys, one writer per room).
 *  - a sender stamps a generation it learned from a released welcome.
 *  - instance and lineage ids are never reused, also across crashes.
 *  - an envelope's stamp is its version: stamps rise with versions per origin, as an honest client's do.
 *  - a malformed envelope, a misshapen marked seed, an envelope under another origin or a room policy
 *    failure ejects its sender; nothing else does. The list of ejected senders lives in memory and is lost on a crash.
 */

// a module, so its top-level names stay out of the other import-free model specs' global scope
export {};

// a sweep here is 1,600 schedules; the default limit is too close beside a whole suite
vi.setConfig({ testTimeout: 120_000 });

type Policy = 'replay' | 'discard';
type Reason =
  | 'generation'
  | 'schema'
  | 'duplicate'
  | 'order'
  | 'seeded'
  | 'citation';
type Ejection = 'malformed' | 'seed-shape' | 'origin-mismatch' | 'policy';
type Check =
  | 'generation'
  | 'schema'
  | 'duplicate'
  | 'remembered'
  | 'order'
  | 'seeded'
  | 'policy'
  | 'gate';
const ORDER: readonly Check[] = [
  'generation',
  'schema',
  'duplicate',
  'remembered',
  'order',
  'seeded',
  'policy',
  'gate',
];

type Env = {
  readonly o: string;
  readonly v: number;
  readonly inst: string;
  readonly schema?: number;
  readonly seed: boolean;
  readonly rootShape: boolean;
  readonly policyOk: boolean;
  readonly malformed: boolean;
};
type GenFields = {
  readonly lineage: string;
  readonly inst: string;
  readonly index: number;
  readonly replayBase: number;
};
type GenRec = GenFields & { readonly k: 'gen'; readonly seq: number };
type CutRec = GenFields & {
  readonly k: 'cut';
  readonly reason: 'cut';
  readonly seq: number;
  readonly policy: Policy;
  readonly schema: number;
};
type RestoreRec = GenFields & {
  readonly k: 'cut';
  readonly reason: 'restore';
  readonly seq: number;
};
type Rec =
  | GenRec
  | CutRec
  | RestoreRec
  | {
      readonly k: 'admit';
      readonly seq: number;
      readonly o: string;
      readonly v: number;
      readonly schema?: number;
    }
  | {
      readonly k: 'refuse';
      readonly seq: number;
      readonly o: string;
      readonly v: number;
      readonly reason: Reason;
    };
type Group = readonly Rec[];

// a stored generation record as a host may hand it back: any field may be missing or of the wrong type
type StoredGen = { readonly [K in keyof GenFields]?: unknown };
type Checkpoint = {
  readonly seq: number;
  readonly schema: number;
  readonly inst: string;
  readonly gen?: StoredGen;
  readonly empty?: boolean;
  readonly admitted: readonly string[];
  readonly maxV: readonly (readonly [string, number])[];
  readonly refusals: readonly (readonly [string, Reason])[];
  readonly receipts: readonly string[];
  // per origin: the highest stamp the registers hold, the room ever admitted, the generation started from
  readonly held: readonly (readonly [string, number])[];
  readonly everMax: readonly (readonly [string, number])[];
  readonly floor: readonly (readonly [string, number])[];
};
type Storage = { base: Checkpoint | null; groups: Group[]; durable: number };

type Room = {
  gen: GenFields | null;
  legacyInst: string;
  seq: number;
  schema: number;
  empty: boolean;
  admitted: Set<string>;
  maxV: Map<string, number>;
  refusals: Map<string, Reason>;
  receipts: Set<string>;
  held: Map<string, number>;
  everMax: Map<string, number>;
  floor: Map<string, number>;
};

type Variant = 'snapshot' | 'delta' | 'up-to-date';
type Hello = { readonly inst?: string; readonly seq?: number };
type Welcome = GenFields & {
  readonly kind: 'welcome';
  readonly to: string;
  readonly variant: Variant;
  readonly seq: number;
  readonly schema: number;
  readonly empty: boolean;
};
type Out =
  | Welcome
  | {
      readonly kind: 'answer';
      readonly to: string;
      readonly o: string;
      readonly v: number;
      readonly reason: Reason | 'admitted';
    }
  | { readonly kind: 'eject'; readonly to: string; readonly reason: Ejection };

type Mutant =
  | 'emptyBySeq'
  | 'refusalEndsEmpty'
  | 'emptyPerGeneration'
  | 'noEmptyTest'
  | 'policyBeforeEmpty'
  | 'emptyBeforeDuplicate'
  | 'orderBeforeRemembered'
  | 'rememberedAsDuplicate'
  | 'forgetSeeded'
  | 'forgetCitation'
  | 'refusalsKeptAcrossCut'
  | 'duplicateThisGenerationOnly'
  | 'seededAtOnce'
  | 'seededBehindAdmissionsOnly'
  | 'duplicateAtOnce'
  | 'answersAtOnce'
  | 'welcomesAtOnce'
  | 'generationQueued'
  | 'schemaAtOnce'
  | 'orderQueued'
  | 'schemaRowed'
  | 'schemaAdvancesSeq'
  | 'schemaRemembered'
  | 'variantBySeq'
  | 'fenceAdvancesSeq'
  | 'ejectOnSeeded'
  | 'noSeedShape'
  | 'seedShapeAsMalformed'
  | 'fenceBeforeSeedShape'
  | 'replayBaseKeptOnDiscard'
  | 'replayBaseCapped'
  | 'replayBaseCappedAt50'
  | 'indexKeptOnDiscard'
  | 'cutKeepsInstance'
  | 'cutMintsLineage'
  | 'cutRecordStale'
  | 'welcomeBaseWrongPast2'
  | 'welcomeEmptyAfterCut'
  | 'upToDateWithoutBase'
  | 'variantAlwaysSnapshot'
  | 'checkpointNeverEmpty'
  | 'checkpointBaseZero'
  | 'restoreBaseZero'
  | 'missingEmptyMeansEmpty'
  | 'emptyDerivedOnHydrate'
  | 'legacyKeepsInstance'
  | 'legacyLineageReused'
  | 'legacyKeepsRefusals'
  | 'legacyKeepsReceipts'
  | 'legacyKeepsMaxima'
  | 'legacyKeepsAdmissions'
  | 'duplicateDeliveredAsRefusal'
  | 'admitsOtherOrigin'
  | 'hydrateRewritesRefusals'
  | 'hydrateKeepsOneMaximum'
  | 'legacyIgnoresStoredEmpty'
  | 'checkpointUndurable'
  | 'receiptDuplicateAtOnce'
  | 'evictAfterSeedShape'
  | 'durableMigratedCutBaseZero'
  | 'durableCutAsReplay'
  | 'durableCutSeqZero'
  | 'policySeedAnswered'
  | 'seedShapeBeforeMalformed'
  | 'hydrateForgetsMaxima'
  | 'hydrateForgetsReceipts'
  | 'hydrateForgetsRefusals'
  | 'evictKeepsQueue'
  | 'evictWithMembers'
  | 'evictAfterEject'
  | 'evictByEmptyAlone'
  | 'evictWritten'
  | 'evictRestored'
  | 'seedCuts'
  | 'seedSchemaByEquality'
  | 'lowSeedAdmitted'
  | 'lowSeedRowed'
  | 'seedVersionNotStored'
  | 'seedKeepsVersion'
  | 'restoreNoAdvance'
  | 'restoreAnnouncedEarly'
  | 'restoreWithFieldsWrites'
  | 'restoreWithFieldsAdvances'
  | 'partialAsFields'
  | 'invalidAsFields'
  | 'baseAboveIndexAsFields'
  | 'emptyLineageAsFields'
  | 'dropsBehindRestore'
  | 'versionlessSeedDropped'
  | 'versionlessSeedRaises'
  | 'versionlessSeedResets'
  | 'seedRaisesByOne'
  | 'cutForgetsStamps'
  | 'cutFloorFromSeedOnly'
  | 'restoreForgetsRegisters'
  | 'hydrateForgetsFloor';
type Rule = 'lineageAndBase' | 'baseOnly' | 'strict';
// swap: the relay's order with the entries at swap and swap + 1 exchanged
type Cfg = {
  readonly mutant?: Mutant;
  readonly rule?: Rule;
  readonly swap?: number;
};

const keyOf = (o: string, v: number): string => `${o}@${v}`;

// fresh ids come from outside every relay instance, like random ids; nothing else is shared
class Ids {
  private n = 0;
  next(prefix: string): string {
    return `${prefix}${++this.n}`;
  }
}

function checkOrder(cfg: Cfg): readonly Check[] {
  const m = cfg.mutant;
  const o = [...ORDER];
  const at = cfg.swap;
  if (at !== undefined) [o[at], o[at + 1]] = [o[at + 1], o[at]];
  const swap = (a: Check, b: Check) => {
    const i = o.indexOf(a);
    const j = o.indexOf(b);
    [o[i], o[j]] = [o[j], o[i]];
  };
  if (m === 'policyBeforeEmpty') swap('seeded', 'policy');
  if (m === 'orderBeforeRemembered') swap('remembered', 'order');
  if (m === 'emptyBeforeDuplicate') {
    o.splice(o.indexOf('seeded'), 1);
    o.splice(o.indexOf('duplicate'), 0, 'seeded');
  }
  return o;
}

const isId = (x: unknown): boolean => typeof x === 'string' && x.length > 0;
const isCount = (x: unknown): boolean =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const FIELDS = ['lineage', 'inst', 'index', 'replayBase'] as const;

// stored generation records that break one rule of meaning or type; each restores as legacy
const INVALID: readonly (readonly [string, (g: GenFields) => StoredGen])[] = [
  ['lineageEmpty', (g) => ({ ...g, lineage: '' })],
  ['lineageNumber', (g) => ({ ...g, lineage: 7 })],
  ['instEmpty', (g) => ({ ...g, inst: '' })],
  ['indexNegative', (g) => ({ ...g, index: -1 })],
  ['indexFraction', (g) => ({ ...g, index: 1.5 })],
  ['indexUnsafe', (g) => ({ ...g, index: 2 ** 53 })],
  ['baseAboveIndex', (g) => ({ ...g, replayBase: g.index + 1 })],
  ['baseNegative', (g) => ({ ...g, replayBase: -1 })],
  ['baseFraction', (g) => ({ ...g, replayBase: 0.5 })],
];

// the relay's reading of a stored generation record: all four fields present and meaningful, or none.
// Meaningful: lineage and instance non-empty strings, index a safe integer of 0 or more, replayBase a safe
// integer from 0 to index
function fieldsIn(g: StoredGen | undefined, m?: Mutant): GenFields | null {
  if (!g) return null;
  const present = FIELDS.every((f) => g[f] !== undefined);
  const lineageOk =
    m === 'emptyLineageAsFields'
      ? typeof g.lineage === 'string'
      : isId(g.lineage);
  const baseOk =
    isCount(g.replayBase) &&
    (m === 'baseAboveIndexAsFields' ||
      (g.replayBase as number) <= (g.index as number));
  const valid = lineageOk && isId(g.inst) && isCount(g.index) && baseOk;
  const whole =
    m === 'partialAsFields' ? true : m === 'invalidAsFields' ? present : valid;
  if (!whole) return null;
  return {
    lineage: g.lineage as string,
    inst: g.inst as string,
    index: g.index as number,
    replayBase: g.replayBase as number,
  };
}

function restore(cp: Checkpoint, cfg: Cfg): Room {
  const m = cfg.mutant;
  const gen = fieldsIn(cp.gen, m);
  const empty =
    cp.empty === undefined
      ? m === 'missingEmptyMeansEmpty'
      : m === 'emptyDerivedOnHydrate'
        ? cp.admitted.length + cp.receipts.length === 0
        : cp.empty;
  const room: Room = {
    gen: null,
    legacyInst: cp.inst,
    seq: cp.seq,
    schema: cp.schema,
    empty,
    admitted: new Set(),
    maxV: new Map(),
    refusals: new Map(),
    receipts: new Set(),
    held: new Map(cp.held),
    everMax: new Map(),
    floor: new Map(),
  };
  if (!gen) {
    if (m === 'legacyKeepsRefusals') room.refusals = new Map(cp.refusals);
    if (m === 'legacyKeepsReceipts') room.receipts = new Set(cp.receipts);
    if (m === 'legacyIgnoresStoredEmpty') room.empty = false;
    // the room's maxima, not the registers, then bound the new lineage
    if (m === 'legacyKeepsMaxima') room.everMax = new Map(cp.everMax);
    if (m === 'legacyKeepsAdmissions') room.admitted = new Set(cp.admitted);
    return room;
  }
  room.everMax = new Map(cp.everMax);
  room.floor = new Map(m === 'hydrateForgetsFloor' ? [] : cp.floor);
  room.gen = m === 'restoreBaseZero' ? { ...gen, replayBase: 0 } : gen;
  room.admitted = new Set(cp.admitted);
  room.maxV = new Map(
    m === 'hydrateForgetsMaxima'
      ? []
      : m === 'hydrateKeepsOneMaximum'
        ? cp.maxV.slice(0, 1)
        : cp.maxV,
  );
  room.refusals = new Map(
    m === 'hydrateForgetsRefusals'
      ? []
      : m === 'hydrateRewritesRefusals'
        ? cp.refusals.map(([k]) => [k, 'citation'] as const)
        : cp.refusals,
  );
  room.receipts = new Set(m === 'hydrateForgetsReceipts' ? [] : cp.receipts);
  return room;
}

function apply(room: Room | null, r: Rec, cfg: Cfg): Room {
  const m = cfg.mutant;
  if (r.k === 'gen') {
    const gen = {
      lineage: r.lineage,
      inst: r.inst,
      index: r.index,
      replayBase: r.replayBase,
    };
    if (room) {
      room.gen = gen;
      return room;
    }
    return {
      gen,
      legacyInst: r.inst,
      seq: r.seq,
      schema: 0,
      empty: true,
      admitted: new Set(),
      maxV: new Map(),
      refusals: new Map(),
      receipts: new Set(),
      held: new Map(),
      everMax: new Map(),
      floor: new Map(),
    };
  }
  if (!room) throw new Error(`record ${r.k} before a generation`);
  const raise = (to: Map<string, number>, o: string, v: number) =>
    to.set(o, Math.max(to.get(o) ?? 0, v));
  const restoring = r.k === 'cut' && r.reason === 'restore';
  if (!(restoring && m === 'restoreNoAdvance')) room.seq++;
  if (r.k === 'admit') {
    const key = keyOf(r.o, r.v);
    room.admitted.add(key);
    room.maxV.set(r.o, Math.max(room.maxV.get(r.o) ?? 0, r.v));
    raise(room.held, r.o, r.v);
    raise(room.everMax, r.o, r.v);
    room.empty = false;
    if (r.schema !== undefined) room.schema = r.schema;
  } else if (r.k === 'cut' && r.reason === 'restore') {
    room.gen = {
      lineage: r.lineage,
      inst: r.inst,
      index: r.index,
      replayBase: r.replayBase,
    };
    // what entered bounds every origin it holds a trace of; nothing else of the old lineage does
    for (const [o, v] of room.held) raise(room.everMax, o, v);
    room.floor =
      m === 'restoreForgetsRegisters' ? new Map() : new Map(room.everMax);
  } else if (r.k === 'refuse') {
    const forget =
      (m === 'forgetCitation' && r.reason === 'citation') ||
      (m === 'forgetSeeded' && r.reason === 'seeded');
    if (!forget) room.refusals.set(keyOf(r.o, r.v), r.reason);
    if (m === 'refusalEndsEmpty') room.empty = false;
  } else {
    for (const k of room.admitted) room.receipts.add(k);
    room.admitted = new Set();
    if (m !== 'refusalsKeptAcrossCut') room.refusals = new Map();
    room.maxV = new Map();
    // the seed holds nothing above what the room admitted, so the room's maxima are the floor
    room.floor =
      m === 'cutForgetsStamps'
        ? new Map()
        : m === 'cutFloorFromSeedOnly'
          ? new Map(r.policy === 'replay' ? room.held : [])
          : new Map(room.everMax);
    if (r.policy === 'discard') room.held = new Map();
    room.schema = r.schema;
    if (m === 'emptyPerGeneration') room.empty = true;
  }
  if (m === 'emptyBySeq') room.empty = room.seq === 0;
  return room;
}

const isCreation = (g: Group): boolean => g.length === 1 && g[0].k === 'gen';

function foldStorage(
  base: Checkpoint | null,
  groups: readonly Group[],
  cfg: Cfg,
): Room | null {
  let room = base ? restore(base, cfg) : null;
  for (const g of groups) for (const r of g) room = apply(room, r, cfg);
  return room;
}

// one relay process: a fresh instance boots from storage alone (after a crash) or from a checkpoint alone
class Relay {
  room: Room | null;
  readonly members = new Set<string>();
  readonly queue: { readonly out: Out; readonly at: number }[] = [];
  readonly outbox: Out[] = [];
  ejectedAny = false;
  private readonly schemaDropped = new Set<string>();
  private restored = false;
  private restoreEnd = 0;
  private readonly order: readonly Check[];
  // what storage knows of the room past its creation record: a record written, a checkpoint it booted from
  private wrote: boolean;
  private hydrated: boolean;

  constructor(
    readonly storage: Storage,
    private readonly ids: Ids,
    readonly cfg: Cfg = {},
  ) {
    this.order = checkOrder(cfg);
    this.hydrated = storage.base !== null;
    this.wrote = storage.groups.some((g) => !isCreation(g));
    this.room = foldStorage(storage.base, storage.groups, cfg);
    const room = this.room;
    const m = cfg.mutant;
    if (room && !room.gen) {
      this.write([
        {
          k: 'cut',
          reason: 'restore',
          seq: room.seq + (m === 'restoreNoAdvance' ? 0 : 1),
          lineage: m === 'legacyLineageReused' ? 'L0' : ids.next('L'),
          inst: m === 'legacyKeepsInstance' ? room.legacyInst : ids.next('i'),
          index: 0,
          replayBase: 0,
        },
      ]);
      this.restored = true;
      this.restoreEnd = storage.groups.length;
    } else if (room?.gen && storage.base && storage.groups.length === 0) {
      if (m === 'restoreWithFieldsWrites')
        this.write([
          { k: 'cut', reason: 'restore', seq: room.seq + 1, ...room.gen },
        ]);
      if (m === 'restoreWithFieldsAdvances') room.seq++;
    }
  }

  private write(group: Group): void {
    if (!isCreation(group)) this.wrote = true;
    this.storage.groups.push(group);
    for (const r of group) this.room = apply(this.room, r, this.cfg);
  }

  persist(n: number): void {
    const s = this.storage;
    s.durable = Math.min(s.groups.length, s.durable + n);
    const m = this.cfg.mutant;
    if (
      m !== 'durableMigratedCutBaseZero' &&
      m !== 'durableCutAsReplay' &&
      m !== 'durableCutSeqZero'
    )
      return;
    const rewrite = (r: Rec): Rec =>
      r.k !== 'cut' || r.reason !== 'cut'
        ? r
        : m === 'durableMigratedCutBaseZero' && r.schema > 0
          ? { ...r, replayBase: 0 }
          : m === 'durableCutAsReplay'
            ? { ...r, policy: 'replay' }
            : m === 'durableCutSeqZero'
              ? { ...r, seq: 0 }
              : r;
    for (let j = 0; j < s.durable; j++) s.groups[j] = s.groups[j].map(rewrite);
  }

  releaseOne(): boolean {
    const head = this.queue[0];
    if (!head || head.at > this.storage.durable) return false;
    this.queue.shift();
    this.outbox.push(head.out);
    return true;
  }

  drain(): void {
    while (this.releaseOne());
  }

  private send(out: Out, now: boolean, at = this.storage.groups.length): void {
    const m = this.cfg.mutant;
    const early = m === 'restoreAnnouncedEarly' && this.restored ? 1 : 0;
    const held =
      m === 'dropsBehindRestore' &&
      this.restored &&
      this.storage.durable < this.restoreEnd;
    if (now && held) this.queue.push({ out, at: this.restoreEnd });
    else if (now || m === 'answersAtOnce') this.outbox.push(out);
    else this.queue.push({ out, at: at - early });
  }

  private welcome(to: string, variant: Variant): void {
    const room = this.room as Room;
    const gen = room.gen as GenFields;
    const m = this.cfg.mutant;
    let w: Welcome = {
      kind: 'welcome',
      to,
      variant,
      seq: room.seq,
      schema: room.schema,
      empty: room.empty,
      ...gen,
    };
    if (m === 'welcomeBaseWrongPast2' && gen.index > 2)
      w = { ...w, replayBase: 0 };
    if (m === 'welcomeEmptyAfterCut' && gen.index > 0)
      w = { ...w, empty: true };
    if (m === 'upToDateWithoutBase' && variant === 'up-to-date')
      w = { ...w, replayBase: undefined as unknown as number };
    this.send(w, m === 'welcomesAtOnce');
  }

  join(m: string, hello: Hello): void {
    if (!this.room)
      this.write([
        {
          k: 'gen',
          seq: 0,
          lineage: this.ids.next('L'),
          inst: this.ids.next('i'),
          index: 0,
          replayBase: 0,
        },
      ]);
    this.members.add(m);
    const room = this.room as Room;
    const gen = room.gen as GenFields;
    let variant: Variant = 'snapshot';
    const ours = hello.inst === gen.inst || this.cfg.mutant === 'variantBySeq';
    if (
      ours &&
      hello.seq !== undefined &&
      this.cfg.mutant !== 'variantAlwaysSnapshot'
    )
      variant =
        hello.seq === room.seq
          ? 'up-to-date'
          : hello.seq < room.seq
            ? 'delta'
            : 'snapshot';
    this.welcome(m, variant);
  }

  leave(m: string): void {
    this.members.delete(m);
  }

  cut(policy: Policy, migrate: boolean): void {
    const room = this.room;
    const g = room?.gen;
    if (!room || !g) return;
    const m = this.cfg.mutant;
    const index =
      m === 'indexKeptOnDiscard' && policy === 'discard'
        ? g.index
        : g.index + 1;
    let replayBase = policy === 'replay' ? g.replayBase : index;
    if (m === 'replayBaseKeptOnDiscard') replayBase = g.replayBase;
    if (m === 'replayBaseCapped' && policy === 'replay')
      replayBase = Math.max(g.replayBase, index - 3);
    if (m === 'replayBaseCappedAt50' && policy === 'replay')
      replayBase = Math.max(g.replayBase, index - 50);
    const fields: GenFields = {
      lineage: m === 'cutMintsLineage' ? this.ids.next('L') : g.lineage,
      inst: m === 'cutKeepsInstance' ? g.inst : this.ids.next('i'),
      index,
      replayBase,
    };
    const onCut =
      m === 'cutRecordStale'
        ? { ...fields, index: g.index, replayBase: g.replayBase }
        : fields;
    const seq = room.seq + 1;
    const schema = room.schema + (migrate ? 1 : 0);
    this.write([
      { k: 'cut', reason: 'cut', seq, policy, schema, ...onCut },
      { k: 'gen', seq, ...fields },
    ]);
    for (const x of this.members) this.welcome(x, 'snapshot');
  }

  evict(): boolean {
    const room = this.room;
    if (!room) return false;
    const m = this.cfg.mutant;
    const noMembers = m === 'evictWithMembers' || this.members.size === 0;
    const empty = room.empty;
    const schemaZero = room.schema === 0;
    const nobodyEjected = m === 'evictAfterEject' || !this.ejectedAny;
    const oldRule = m === 'evictByEmptyAlone';
    const nothingWritten = oldRule || m === 'evictWritten' || !this.wrote;
    const notHydrated = oldRule || m === 'evictRestored' || !this.hydrated;
    if (
      !noMembers ||
      !empty ||
      !schemaZero ||
      !nobodyEjected ||
      !nothingWritten ||
      !notHydrated
    )
      return false;
    this.storage.base = null;
    this.storage.groups = [];
    this.storage.durable = 0;
    this.room = null;
    this.wrote = this.hydrated = false;
    if (m !== 'evictKeepsQueue') this.queue.length = 0;
    this.members.clear();
    return true;
  }

  checkpoint(): Checkpoint | null {
    const s = this.storage;
    const m = this.cfg.mutant;
    const r = foldStorage(
      s.base,
      m === 'checkpointUndurable' ? s.groups : s.groups.slice(0, s.durable),
      this.cfg,
    );
    if (!r) return null;
    const gen = r.gen
      ? m === 'checkpointBaseZero'
        ? { ...r.gen, replayBase: 0 }
        : { ...r.gen }
      : undefined;
    return {
      seq: r.seq,
      schema: r.schema,
      inst: r.gen?.inst ?? r.legacyInst,
      ...(gen ? { gen } : {}),
      empty: m === 'checkpointNeverEmpty' ? false : r.empty,
      admitted: [...r.admitted],
      maxV: [...r.maxV],
      refusals: [...r.refusals],
      receipts: [...r.receipts],
      held: [...r.held],
      everMax: [...r.everMax],
      floor: [...r.floor],
    };
  }

  private eject(to: string, reason: Ejection): Ejection {
    this.members.delete(to);
    if (reason !== 'seed-shape' || this.cfg.mutant !== 'evictAfterSeedShape')
      this.ejectedAny = true;
    this.outbox.push({ kind: 'eject', to, reason });
    return reason;
  }

  private failing(
    c: Check,
    r: Room,
    env: Env,
    gateRefuses: boolean,
  ): Reason | 'policy' | null {
    const key = keyOf(env.o, env.v);
    const m = this.cfg.mutant;
    switch (c) {
      case 'generation':
        if (env.inst === r.gen?.inst) return null;
        if (m === 'fenceAdvancesSeq') r.seq++;
        return 'generation';
      case 'schema':
        if (env.schema === undefined)
          return m === 'versionlessSeedDropped' ? 'schema' : null;
        if (env.seed && m === 'seedSchemaByEquality')
          return env.schema === r.schema ? null : 'schema';
        if (env.seed && m === 'lowSeedAdmitted') return null;
        return env.schema < r.schema ? 'schema' : null;
      case 'duplicate':
        return r.admitted.has(key) ||
          (m !== 'duplicateThisGenerationOnly' && r.receipts.has(key))
          ? 'duplicate'
          : null;
      case 'remembered': {
        const was = r.refusals.get(key);
        if (!was) return null;
        return m === 'rememberedAsDuplicate' ? 'duplicate' : was;
      }
      case 'order': {
        const last = Math.max(r.maxV.get(env.o) ?? 0, r.floor.get(env.o) ?? 0);
        return env.v <= last ? 'order' : null;
      }
      case 'seeded':
        return env.seed && !r.empty && m !== 'noEmptyTest' ? 'seeded' : null;
      case 'policy':
        return env.policyOk ? null : 'policy';
      case 'gate':
        return gateRefuses ? 'citation' : null;
    }
  }

  receive(
    from: string,
    env: Env,
    gateRefuses = false,
  ): Reason | 'admitted' | Ejection | null {
    const r = this.room;
    if (!r?.gen || !this.members.has(from)) return null;
    const m = this.cfg.mutant;
    const key = keyOf(env.o, env.v);
    const answer = (reason: Reason | 'admitted', now: boolean, at?: number) =>
      this.send(
        {
          kind: 'answer',
          to: from,
          o: env.o,
          v: env.v,
          reason:
            m === 'duplicateDeliveredAsRefusal' && reason === 'duplicate'
              ? (r.refusals.get(key) ?? reason)
              : reason,
        },
        now,
        at,
      );
    if (
      m === 'seedShapeBeforeMalformed' &&
      env.malformed &&
      env.seed &&
      !env.rootShape
    )
      return this.eject(from, 'seed-shape');
    if (env.malformed) return this.eject(from, 'malformed');
    if (m === 'fenceBeforeSeedShape' && env.inst !== r.gen.inst) {
      answer('generation', true);
      return 'generation';
    }
    if (env.seed && !env.rootShape && m !== 'noSeedShape')
      return this.eject(
        from,
        m === 'seedShapeAsMalformed' ? 'malformed' : 'seed-shape',
      );
    if (env.o !== from && m !== 'admitsOtherOrigin')
      return this.eject(from, 'origin-mismatch');
    if (m === 'schemaRemembered' && this.schemaDropped.has(key)) {
      answer('schema', false);
      return 'schema';
    }
    for (const c of this.order) {
      const reason = this.failing(c, r, env, gateRefuses);
      if (!reason) continue;
      if (reason === 'policy' && env.seed && m === 'policySeedAnswered')
        continue;
      if (reason === 'policy') return this.eject(from, 'policy');
      if (reason === 'schema' && m === 'schemaRemembered')
        this.schemaDropped.add(key);
      if (reason === 'schema' && m === 'schemaAdvancesSeq') r.seq++;
      if (
        c === 'seeded' ||
        c === 'gate' ||
        (m === 'schemaRowed' && c === 'schema') ||
        (m === 'lowSeedRowed' && c === 'schema' && env.seed)
      )
        this.write([
          { k: 'refuse', seq: r.seq + 1, o: env.o, v: env.v, reason },
        ]);
      const now =
        (reason === 'generation' && m !== 'generationQueued') ||
        (reason === 'schema' && m === 'schemaAtOnce') ||
        (reason === 'order' && m !== 'orderQueued') ||
        (reason === 'seeded' && m === 'seededAtOnce') ||
        (reason === 'duplicate' && m === 'duplicateAtOnce') ||
        (reason === 'duplicate' &&
          m === 'receiptDuplicateAtOnce' &&
          !r.admitted.has(key));
      const behindOwnRow = !(
        m === 'seededBehindAdmissionsOnly' && reason === 'seeded'
      );
      answer(reason, now, this.storage.groups.length - (behindOwnRow ? 0 : 1));
      if (reason === 'seeded' && m === 'ejectOnSeeded')
        this.eject(from, 'policy');
      return reason;
    }
    const was = r.schema;
    const versionless = env.seed && env.schema === undefined;
    const target =
      versionless && m === 'versionlessSeedRaises'
        ? was + 1
        : versionless && m === 'versionlessSeedResets'
          ? 0
          : m === 'seedRaisesByOne' && env.schema !== undefined
            ? Math.min(env.schema, was + 1)
            : env.schema;
    const above = target !== undefined && target > was;
    const raises =
      env.seed &&
      target !== undefined &&
      (versionless ? target !== was : above && m !== 'seedKeepsVersion');
    const stored = raises && m !== 'seedVersionNotStored';
    this.write([
      {
        k: 'admit',
        seq: r.seq + 1,
        o: env.o,
        v: env.v,
        ...(stored ? { schema: target } : {}),
      },
    ]);
    if (raises && !stored) r.schema = target as number;
    answer('admitted', false);
    if (m === 'seedCuts' && env.seed && above) this.cut('discard', true);
    return 'admitted';
  }
}

// THE ORACLE. It is built only from the schedule (joins, leaves, sends, cuts with their policy, persists,
// crashes, hydrates, evictions) and from what the relay delivered or stored. It keeps its own history of
// rows, never reads the relay's maps, and counts generations, bases and emptiness for itself.
// what the generation hydrated from a checkpoint without fields had admitted and refused, and the room's
// maxima; none of it may count, only the registers that entered with it
type Old = {
  readonly max: ReadonlyMap<string, number>;
  readonly admitted: ReadonlySet<string>;
  readonly receipts: ReadonlySet<string>;
  readonly refused: ReadonlyMap<string, Reason>;
};
// from: the sequence number of the checkpoint a restore without fields minted this lineage from
type SLin = {
  readonly n: number;
  initialEmpty: boolean;
  readonly old?: Old;
  readonly from?: number;
};

// the oracle's own reading of the admission order: the generation fence, the schema, an admitted version
// (duplicate), a remembered refusal, a version at or below its origin's last stamp ('order'), the empty test
// for a marked seed, the room policy, the admission gates
const ORACLE_ORDER = [
  'generation',
  'schema',
  'duplicate',
  'remembered',
  'order',
  'seeded',
  'policy',
  'gate',
] as const satisfies readonly Check[];
type SGen = {
  readonly lin: SLin;
  readonly parent: SGen | null;
  readonly policy?: Policy;
  readonly migrate: boolean;
  readonly rootSchema: number;
};
// gen: a room created (no sequence number); restore: a lineage minted from a checkpoint without fields
type SRow =
  | { readonly k: 'gen' | 'cut' | 'restore'; readonly g: SGen }
  | {
      readonly k: 'admit';
      readonly g: SGen;
      readonly o: string;
      readonly v: number;
      readonly seed: boolean;
      readonly schema?: number;
    }
  | {
      readonly k: 'refuse';
      readonly g: SGen;
      readonly o: string;
      readonly v: number;
      readonly reason: Reason;
    };
type Expect =
  | {
      readonly kind: 'welcome';
      readonly g: SGen;
      readonly empty: boolean;
      readonly seq: number;
      readonly schema: number;
      readonly variant: Variant;
      readonly place: number;
    }
  | {
      readonly kind: 'answer';
      readonly g: SGen;
      readonly o: string;
      readonly v: number;
      readonly seed: boolean;
      readonly reason: Reason | 'admitted';
      readonly place: number;
    }
  | { readonly kind: 'eject'; readonly reason: Ejection };

const isGenRow = (r: SRow) =>
  r.k === 'gen' || r.k === 'cut' || r.k === 'restore';

// the oracle's own reading of a whole stored generation record
const wholeRecord = (g: StoredGen | undefined): boolean =>
  !!g &&
  typeof g.lineage === 'string' &&
  g.lineage !== '' &&
  typeof g.inst === 'string' &&
  g.inst !== '' &&
  [g.index, g.replayBase].every(
    (n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0,
  ) &&
  (g.replayBase as number) <= (g.index as number);

function indexOf(g: SGen): number {
  let n = 0;
  for (let x = g; x.parent; x = x.parent) n++;
  return n;
}

function baseOf(g: SGen): number {
  let x = g;
  while (x.policy === 'replay' && x.parent) x = x.parent;
  return indexOf(x);
}

// a write minted in generation `from` survives into `to` iff every cut on the path between them was replay
function chainKeeps(from: SGen, to: SGen): boolean {
  let x: SGen | null = to;
  while (x && x !== from) {
    if (x.policy !== 'replay') return false;
    x = x.parent;
  }
  return x === from;
}

function ruleKeeps(
  t: GenFields,
  g: GenFields,
  rule: Rule = 'lineageAndBase',
): boolean {
  if (rule === 'baseOnly') return t.index >= g.replayBase;
  if (rule === 'strict')
    return t.lineage === g.lineage && t.index > g.replayBase;
  return t.lineage === g.lineage && t.index >= g.replayBase;
}

type Client = {
  known?: Welcome;
  g?: SGen;
  readonly insts: string[];
  readonly sent: Env[];
  nextV: number;
  readonly tokens: { readonly f: GenFields; readonly g: SGen }[];
};

const fieldsOf = (w: GenFields): GenFields => ({
  lineage: w.lineage,
  inst: w.inst,
  index: w.index,
  replayBase: w.replayBase,
});

class World {
  readonly ids = new Ids();
  storage: Storage = { base: null, groups: [], durable: 0 };
  relay: Relay;
  readonly delivered: Out[] = [];
  readonly broken = new Map<string, string>();
  readonly reached = new Set<string>();
  readonly clients = new Map<string, Client>();

  private rows: SRow[] = [];
  private durable = 0;
  private roomStart = 0;
  private storageStart = 0;
  private checked = 0;
  private copies: string[] = [];
  private legacyBase: {
    readonly empty: boolean;
    readonly schema: number;
    readonly old: Old;
    readonly seq: number;
  } | null = null;
  private readonly members = new Set<string>();
  private ejected = false;
  private readonly ejectedFor = new Set<Ejection>();
  private fifo = new Map<string, Expect[]>();
  // restore: the drop was sent while the room's restore record was not yet durable
  private now: {
    readonly m: string;
    readonly e: Expect;
    readonly restore?: boolean;
  } | null = null;
  private late: { readonly m: string; readonly e: Expect }[] = [];
  private lins = 0;
  private readonly linId = new Map<SLin, string>();
  private readonly idLin = new Map<string, SLin>();
  private readonly instId = new Map<SGen, string>();
  private readonly idInst = new Map<string, SGen>();
  private readonly toldSeed = new Set<SLin>();
  private readonly keptMaxima = new Map<SGen, Set<string>>();
  private readonly toldAdmitted = new Map<SLin, Set<string>>();
  private seqInst = new Map<number, string>();
  private hydratedRoom = false;
  // every sequence number storage was handed for this room name, with the lineage it was written in
  private readonly seqLineage = new Map<
    number,
    { readonly lin: string; readonly k: Rec['k'] }
  >();

  constructor(readonly cfg: Cfg = {}) {
    this.relay = new Relay(this.storage, this.ids, cfg);
  }

  fail(law: string, why: string): void {
    if (!this.broken.has(law)) this.broken.set(law, why);
  }

  client(m: string): Client {
    let c = this.clients.get(m);
    if (!c) {
      c = { insts: [], sent: [], nextV: 0, tokens: [] };
      this.clients.set(m, c);
    }
    return c;
  }

  told(m: string): (Reason | 'admitted' | Ejection)[] {
    return this.delivered
      .filter((d) => d.to === m && d.kind !== 'welcome')
      .map((d) => (d as { reason: Reason | 'admitted' | Ejection }).reason);
  }

  welcomes(m: string): Welcome[] {
    return this.delivered.filter(
      (d): d is Welcome => d.to === m && d.kind === 'welcome',
    );
  }

  private cur(end = this.rows.length): SGen | null {
    for (let i = end - 1; i >= this.roomStart; i--)
      if (isGenRow(this.rows[i])) return this.rows[i].g;
    return null;
  }

  private emptyAt(lin: SLin, end: number): boolean {
    if (!lin.initialEmpty) return false;
    for (let i = this.roomStart; i < end; i++) {
      const r = this.rows[i];
      if (r.k === 'admit' && r.g.lin === lin) return false;
    }
    return true;
  }

  private restoreUndurable(): boolean {
    for (let i = this.rows.length - 1; i >= this.roomStart; i--)
      if (this.rows[i].k === 'restore') return i >= this.durable;
    return false;
  }

  private seqAt(end: number): number {
    let n = 0;
    for (let i = this.roomStart; i < end; i++)
      if (this.rows[i].k !== 'gen') n++;
    return n;
  }

  // the room's schema version after the rows before `end`, folded from the oracle's own rows: a lineage's
  // root sets it, a migration cut raises it by one and an admitted marked seed above it raises it to its own;
  // raised: whether a seed did
  private schemaAt(end: number): { s: number; raised: boolean } {
    let s = 0;
    let raised = false;
    for (let i = this.roomStart; i < end; i++) {
      const r = this.rows[i];
      if (r.k === 'gen' || r.k === 'restore') s = r.g.rootSchema;
      else if (r.k === 'cut' && r.g.migrate) s++;
      else if (
        r.k === 'admit' &&
        r.seed &&
        r.schema !== undefined &&
        r.schema > s
      ) {
        s = r.schema;
        raised = true;
      }
    }
    return { s, raised };
  }

  private schema(end = this.rows.length): number {
    return this.schemaAt(end).s;
  }

  // an origin's stamps after the rows before `end`, folded from the oracle's own rows (a stamp is its
  // version): held, the highest the registers hold, which a discard cut's document replaces; ever, the
  // highest the room admitted, which a restore without fields restarts from what the registers hold
  private stampsAt(end: number, o: string): { held: number; ever: number } {
    let held = 0;
    let ever = 0;
    for (let i = this.roomStart; i < end; i++) {
      const r = this.rows[i];
      if (r.k === 'admit' && r.o === o) {
        held = Math.max(held, r.v);
        ever = Math.max(ever, r.v);
      } else if (r.k === 'cut' && r.g.policy === 'discard') held = 0;
      else if (r.k === 'restore') ever = held;
    }
    return { held, ever };
  }

  // the stamp generation g started an origin from: the room's highest at a cut, the registers' highest at a
  // restore without fields, none at creation
  private floorOf(g: SGen, o: string): number {
    for (let i = this.roomStart; i < this.rows.length; i++) {
      const r = this.rows[i];
      if (!isGenRow(r) || r.g !== g) continue;
      const { held, ever } = this.stampsAt(i, o);
      return r.k === 'cut' ? ever : r.k === 'restore' ? held : 0;
    }
    return 0;
  }

  private newLineage(
    k: 'gen' | 'restore',
    initialEmpty: boolean,
    rootSchema: number,
    old?: Old,
    from?: number,
  ): void {
    const lin = { n: ++this.lins, initialEmpty, old, from };
    this.rows.push({
      k,
      g: { lin, parent: null, migrate: false, rootSchema },
    });
  }

  private bindLin(lin: SLin, id: string): void {
    const a = this.linId.get(lin);
    const b = this.idLin.get(id);
    if ((a !== undefined && a !== id) || (b !== undefined && b !== lin))
      return this.fail(
        'lineage',
        `lineage ${id} for oracle lineage ${lin.n} (${a})`,
      );
    this.linId.set(lin, id);
    this.idLin.set(id, lin);
  }

  private bindInst(g: SGen, id: string): void {
    const a = this.instId.get(g);
    const b = this.idInst.get(id);
    if ((a !== undefined && a !== id) || (b !== undefined && b !== g))
      return this.fail(
        'freshInstance',
        `instance ${id} reused or changed (${a})`,
      );
    this.instId.set(g, id);
    this.idInst.set(id, g);
  }

  private expect(m: string, e: Expect): void {
    const q = this.fifo.get(m) ?? [];
    q.push(e);
    this.fifo.set(m, q);
  }

  private welcomeFor(m: string, g: SGen, variant: Variant): void {
    const end = this.rows.length;
    this.expect(m, {
      kind: 'welcome',
      g,
      empty: this.emptyAt(g.lin, end),
      seq: this.seqAt(end),
      schema: this.schema(end),
      variant,
      place: end,
    });
  }

  private dropQueue(): void {
    this.fifo = new Map();
    this.now = null;
    this.late = [];
  }

  // sent: a hand-built hello in place of the one the client's last welcome makes
  join(m: string, forget = false, sent?: Hello): void {
    const c = this.client(m);
    const hello: Hello =
      sent ??
      (forget || !c.known ? {} : { inst: c.known.inst, seq: c.known.seq });
    if (!this.cur()) this.newLineage('gen', true, 0);
    const g = this.cur() as SGen;
    this.members.add(m);
    const seq = this.seqAt(this.rows.length);
    if (g.lin.from !== undefined && hello.seq === g.lin.from)
      this.reached.add('restore:helloOldSeq');
    const same = hello.inst !== undefined && hello.inst === this.instId.get(g);
    if (hello.inst === undefined) this.reached.add('hello:noInstance');
    else if (!same && hello.seq !== undefined && hello.seq <= seq)
      this.reached.add('hello:otherInstance:seqAtOrBelow');
    const variant: Variant =
      same && hello.seq === seq
        ? 'up-to-date'
        : same && (hello.seq as number) < seq
          ? 'delta'
          : 'snapshot';
    this.welcomeFor(m, g, variant);
    this.relay.join(m, hello);
    this.after();
  }

  leave(m: string): void {
    this.members.delete(m);
    this.relay.leave(m);
    this.after();
  }

  mint(m: string): void {
    const c = this.client(m);
    if (c.known && c.g) c.tokens.push({ f: fieldsOf(c.known), g: c.g });
  }

  persist(n = Infinity): void {
    this.relay.persist(n);
    this.durable = Math.min(this.rows.length, this.durable + n);
    this.after();
  }

  release(): void {
    this.relay.releaseOne();
    this.after();
  }

  drain(): void {
    this.relay.drain();
    this.after();
  }

  settle(): void {
    this.persist();
    this.drain();
  }

  cut(policy: Policy, migrate = false): void {
    const g = this.cur();
    if (g) {
      const next: SGen = {
        lin: g.lin,
        parent: g,
        policy,
        migrate,
        rootSchema: 0,
      };
      this.rows.push({ k: 'cut', g: next });
      if (migrate) this.reached.add('migrated');
      for (const m of this.members) this.welcomeFor(m, next, 'snapshot');
    }
    this.relay.cut(policy, migrate);
    this.after();
  }

  send(m: string, env: Env, gateRefuses = false): void {
    const c = this.client(m);
    c.sent.push(env);
    const g = this.cur();
    if (!g || !this.members.has(m)) {
      this.relay.receive(m, env, gateRefuses);
      return this.after();
    }
    const { want, check } = this.judge(g, m, env, gateRefuses);
    this.now = null;
    if (
      want === 'malformed' ||
      want === 'seed-shape' ||
      want === 'origin-mismatch' ||
      want === 'policy'
    ) {
      this.members.delete(m);
      this.ejected = true;
      this.ejectedFor.add(want);
      if (want === 'origin-mismatch') this.reached.add('otherOriginEjected');
      if (want === 'policy' && env.seed) this.reached.add('policySeedEjected');
      if (want === 'malformed' && env.seed && !env.rootShape)
        this.reached.add('malformedMisshapenSeed');
      this.now = { m, e: { kind: 'eject', reason: want } };
    } else {
      const e: Expect = {
        kind: 'answer',
        g,
        o: env.o,
        v: env.v,
        seed: env.seed,
        reason: want,
        place: 0,
      };
      if (want === 'admitted')
        this.rows.push({
          k: 'admit',
          g,
          o: env.o,
          v: env.v,
          seed: env.seed,
          schema: env.schema,
        });
      if ((check === 'seeded' || check === 'gate') && want !== 'admitted')
        this.rows.push({ k: 'refuse', g, o: env.o, v: env.v, reason: want });
      if (want === 'schema') {
        this.reached.add('queued:schema');
        if ((env.schema as number) >= this.schema(this.durable))
          this.reached.add('queued:schema:raiseNotDurable');
      }
      if (want === 'generation' || want === 'order') {
        this.reached.add(`atOnce:${want}`);
        this.now = { m, e, restore: this.restoreUndurable() };
      } else this.expect(m, { ...e, place: this.rows.length });
    }
    const wellFormedSeed = env.seed && env.rootShape && !env.malformed;
    const written = this.storage.groups.length;
    this.relay.receive(m, env, gateRefuses);
    for (const gr of this.storage.groups.slice(written))
      for (const r of gr)
        if (r.k === 'admit' && r.o !== m)
          this.fail(
            'admittedFromOwnSeat',
            `${m} sent ${keyOf(r.o, r.v)} and it was admitted`,
          );
    if (env.seed)
      for (const gr of this.storage.groups.slice(written))
        if (gr.some((r) => r.k === 'cut' || r.k === 'gen'))
          this.fail(
            'seedNeverCuts',
            `a marked seed wrote ${gr.map((r) => r.k).join('+')}`,
          );
    this.after(wellFormedSeed);
  }

  // the stated admission order, with every predicate read off the oracle's own rows
  private judge(
    g: SGen,
    from: string,
    env: Env,
    gateRefuses: boolean,
  ): { want: Reason | 'admitted' | Ejection; check?: Check } {
    if (env.malformed) return { want: 'malformed' };
    if (env.seed && !env.rootShape) return { want: 'seed-shape' };
    if (env.o !== from) return { want: 'origin-mismatch' };
    const rows = this.rows.slice(this.roomStart);
    const same = (r: SRow) =>
      (r.k === 'admit' || r.k === 'refuse') && r.o === env.o && r.v === env.v;
    const refusal = rows.find((r) => r.k === 'refuse' && r.g === g && same(r));
    const top = Math.max(
      0,
      ...rows.map((r) =>
        r.k === 'admit' && r.g === g && r.o === env.o ? r.v : 0,
      ),
    );
    const floor = this.floorOf(g, env.o);
    const roomSchema = this.schema();
    const fails: Record<Check, Reason | 'policy' | null> = {
      generation: env.inst !== this.instId.get(g) ? 'generation' : null,
      schema:
        env.schema !== undefined && env.schema < roomSchema ? 'schema' : null,
      duplicate: rows.some(
        (r) => r.k === 'admit' && r.g.lin === g.lin && same(r),
      )
        ? 'duplicate'
        : null,
      remembered: refusal?.k === 'refuse' ? refusal.reason : null,
      order: env.v <= Math.max(top, floor) ? 'order' : null,
      seeded:
        env.seed && !this.emptyAt(g.lin, this.rows.length) ? 'seeded' : null,
      policy: env.policyOk ? null : 'policy',
      gate: gateRefuses ? 'citation' : null,
    };
    const steps = ORACLE_ORDER;
    for (let i = 0; i + 1 < steps.length; i++)
      if (fails[steps[i]] && fails[steps[i + 1]])
        this.reached.add(`pair:${steps[i]}+${steps[i + 1]}`);
    const first = steps.find((k) => fails[k]);
    const want = first ? (fails[first] as Reason | 'policy') : 'admitted';
    const reaches = !fails.generation && !fails.schema;
    const started = g.parent ? 'Cut' : g.lin.old ? 'Restore' : null;
    if (started && first === 'order' && env.v > top)
      this.reached.add(`stamp:after${started}`);
    if (started && want === 'admitted')
      this.reached.add(`admitted:after${started}`);
    this.markRestored(g, env, rows, first);
    const old = g.lin.old;
    if (old && reaches && !fails.duplicate) {
      const key = keyOf(env.o, env.v);
      if (old.admitted.has(key)) this.reached.add('legacy:admissions');
      if (old.receipts.has(key)) this.reached.add('legacy:receipts');
      const was = old.refused.get(key);
      if (!g.parent && !fails.remembered && was && was !== want)
        this.reached.add('legacy:refusals');
      if (
        !g.parent &&
        !fails.remembered &&
        !fails.order &&
        env.v < (old.max.get(env.o) ?? 0)
      )
        this.reached.add('legacy:maxima');
    }
    if (reaches && env.seed && fails.duplicate)
      this.reached.add('duplicateSeed');
    if (reaches && !fails.duplicate && fails.remembered) {
      if (env.seed && fails.remembered === 'seeded')
        this.reached.add('refusedSeedResent');
      if (fails.remembered === 'citation' && !gateRefuses)
        this.reached.add('rememberedWithoutGate');
    }
    const earlier = rows.some(
      (r) => r.k === 'refuse' && r.g !== g && r.g.lin === g.lin && same(r),
    );
    if (
      reaches &&
      earlier &&
      !fails.duplicate &&
      !fails.remembered &&
      !gateRefuses
    )
      this.reached.add('forgottenAfterCut');
    if (want === 'admitted' && env.seed) this.reached.add('seedAdmitted');
    const version = env.schema;
    if (!env.seed && version !== undefined && version > roomSchema)
      this.reached.add('unmarkedAboveRoom');
    if (!env.seed && version !== undefined && version === roomSchema)
      this.reached.add('unmarkedAtRoom');
    if (!env.seed && !fails.generation && version !== undefined)
      if (version < roomSchema) this.reached.add('unmarkedBelow');
    if (env.seed && !fails.generation && version === undefined) {
      if (want === 'admitted' || want === 'seeded')
        this.reached.add(`seedVersionless:${want}`);
      if (want === 'admitted' && roomSchema > 0)
        this.reached.add('seedVersionless:admittedAboveZero');
    }
    if (env.seed && !fails.generation && version !== undefined) {
      const empty = this.emptyAt(g.lin, this.rows.length);
      if (version < roomSchema)
        this.reached.add(`seedBelow:${empty ? 'empty' : 'notEmpty'}`);
      if (version > roomSchema && (want === 'admitted' || want === 'seeded'))
        this.reached.add(`seedAbove:${want}`);
      if (version > roomSchema && want === 'admitted' && g.parent)
        this.reached.add('seedAbove:afterCut');
      if (version >= roomSchema + 2 && want === 'admitted')
        this.reached.add('seedAbove:byTwoOrMore');
    }
    if (want === 'citation' && this.emptyAt(g.lin, this.rows.length))
      this.reached.add('refusedWhileEmpty');
    if (want === 'generation' && this.rows.length > this.roomStart)
      this.reached.add('fenceInRoom');
    return { want, check: first };
  }

  // reach: an answer due only to what a hydrate with the generation fields restored into this generation
  private markRestored(
    g: SGen,
    env: Env,
    rows: readonly SRow[],
    first: Check | undefined,
  ): void {
    const pre = rows.slice(0, Math.max(0, this.storageStart - this.roomStart));
    const post = rows.slice(pre.length);
    const own = (r: SRow) => r.k === 'admit' && r.g === g && r.o === env.o;
    const above = (r: SRow) => own(r) && (r as { v: number }).v > env.v;
    const same = (r: SRow) =>
      (r.k === 'admit' || r.k === 'refuse') &&
      r.g === g &&
      r.o === env.o &&
      r.v === env.v;
    if (first === 'duplicate' && pre.some((r) => r.k === 'admit' && same(r)))
      this.reached.add('kept:admissions');
    const refusal = pre.find((r) => r.k === 'refuse' && same(r));
    if (first === 'remembered' && refusal?.k === 'refuse')
      this.reached.add(`kept:refusal:${refusal.reason}`);
    if (first === 'order' && pre.some(above) && !post.some(above)) {
      const origins = this.keptMaxima.get(g) ?? new Set<string>();
      origins.add(env.o);
      this.keptMaxima.set(g, origins);
      this.reached.add(
        origins.size > 1 ? 'kept:maxima:twoOrigins' : 'kept:maxima',
      );
    }
  }

  crash(): void {
    const s = this.storage;
    s.groups = s.groups.slice(0, s.durable);
    this.checked = Math.min(this.checked, s.groups.length);
    this.copies.length = Math.min(this.copies.length, s.groups.length);
    this.relay = new Relay(s, this.ids, this.cfg);
    for (const q of this.fifo.values())
      for (const e of q)
        if (e.kind !== 'eject' && e.place <= this.durable) {
          this.reached.add('crashWithReleasable');
          if (e.kind === 'answer' && e.reason === 'seeded')
            this.reached.add('seededLostInCrash');
        }
    this.rows = this.rows.slice(0, this.durable);
    this.members.clear();
    this.ejected = false;
    this.ejectedFor.clear();
    this.dropQueue();
    const restored = this.rows.slice(this.storageStart).some(isGenRow);
    if (this.legacyBase && !restored) {
      this.reached.add('legacyRemintAfterCrash');
      this.newLineage(
        'restore',
        this.legacyBase.empty,
        this.legacyBase.schema,
        this.legacyBase.old,
        this.legacyBase.seq,
      );
    }
    if (this.schemaAt(this.rows.length).raised)
      this.reached.add('seedRaise:afterBoot');
    this.after();
  }

  // what counts is the room's storage being deleted, not what evict() returns
  evict(): boolean {
    const g = this.cur();
    const past = this.rows.slice(this.roomStart + 1);
    const want =
      !!g &&
      this.members.size === 0 &&
      !this.ejected &&
      this.emptyAt(g.lin, this.rows.length) &&
      this.schema() === 0 &&
      past.length === 0 &&
      !this.hydratedRoom;
    if (g && !want) {
      const blocks = [
        this.members.size > 0 && 'members',
        this.ejected && 'ejected',
        !this.emptyAt(g.lin, this.rows.length) && 'notEmpty',
        this.schema() !== 0 && 'schema',
        past.length > 0 && 'written',
        this.hydratedRoom && 'hydrated',
      ].filter(Boolean);
      if (blocks.length === 1) this.reached.add(`evictBlockedBy:${blocks[0]}`);
      if (
        blocks.length === 1 &&
        blocks[0] === 'written' &&
        past.every((r) => r.k === 'refuse')
      )
        this.reached.add('evictBlockedBy:refusalsOnly');
      if (
        blocks.length === 1 &&
        blocks[0] === 'ejected' &&
        [...this.ejectedFor].every((x) => x === 'seed-shape')
      )
        this.reached.add('evictBlockedBy:seedShapeOnly');
    }
    const s = this.storage;
    const held = s.base !== null || s.groups.length > 0;
    const stored = s.groups;
    const base = s.base;
    const said = this.relay.evict();
    const got = held && s.base === null && s.groups.length === 0;
    if (got) this.noteStored(stored, base);
    if (got !== said)
      this.fail('eviction', `said evicted ${said}, storage deleted ${got}`);
    if (got !== want) this.fail('eviction', `evicted ${got}, want ${want}`);
    if (got) {
      this.reached.add('evicted');
      this.roomStart = this.storageStart = this.durable = this.rows.length;
      this.checked = 0;
      this.copies = [];
      this.legacyBase = null;
      this.hydratedRoom = false;
      this.seqInst = new Map();
      this.members.clear();
      this.dropQueue();
    }
    this.after();
    return got;
  }

  // the durable room as the oracle sees it: its generation (null while a restored legacy room has not yet
  // durably minted its lineage), its emptiness and its schema
  private durableRoom(): {
    g: SGen | null;
    empty: boolean;
    schema: number;
  } | null {
    const minted = this.rows
      .slice(this.storageStart, this.durable)
      .some(isGenRow);
    if (this.legacyBase && !minted)
      return {
        g: null,
        empty: this.legacyBase.empty,
        schema: this.legacyBase.schema,
      };
    const g = this.cur(this.durable);
    if (!g) return null;
    return {
      g,
      empty: this.emptyAt(g.lin, this.durable),
      schema: this.schema(this.durable),
    };
  }

  private evidenceOf(g: SGen): Old {
    const max = new Map<string, number>();
    const admitted = new Set<string>();
    const receipts = new Set<string>();
    const refused = new Map<string, Reason>();
    for (const r of this.rows.slice(this.roomStart)) {
      if (r.k === 'admit' && r.g.lin === g.lin) {
        const key = keyOf(r.o, r.v);
        if (r.g !== g) receipts.add(key);
        else admitted.add(key);
      }
      if (r.k === 'admit' && !max.has(r.o))
        max.set(r.o, this.stampsAt(this.rows.length, r.o).ever);
      if (r.k === 'refuse' && r.g === g) refused.set(keyOf(r.o, r.v), r.reason);
    }
    return { max, admitted, receipts, refused };
  }

  // gen: keep the stored generation record, drop it, keep instance and index only, or break it by the shape
  // INVALID[bad]
  hydrate(
    gen: GenStrip | boolean,
    stripEmpty: boolean,
    bad = 0,
  ): Checkpoint | null {
    const strip: GenStrip =
      gen === true ? 'drop' : gen === false ? 'keep' : gen;
    const cp = this.relay.checkpoint();
    const want = this.durableRoom();
    if (want && this.rows.length > this.durable)
      this.reached.add('hydrate:undurableRows');
    if (!cp || !want) {
      if (!!cp !== !!want)
        this.fail('checkpointFields', `room ${!!cp}, want ${!!want}`);
      return null;
    }
    this.hydratedRoom = true;
    const seq = this.seqAt(this.durable);
    if (cp.empty !== want.empty)
      this.fail('checkpointFields', `empty ${cp.empty}, want ${want.empty}`);
    if (cp.seq !== seq)
      this.fail('sequence', `checkpoint seq ${cp.seq}, want ${seq}`);
    if (cp.schema !== want.schema)
      this.fail('checkpointFields', `schema ${cp.schema}`);
    if (want.g) {
      const got = cp.gen as GenFields | undefined;
      if (!got) this.fail('checkpointFields', 'no generation record');
      else {
        this.bindLin(want.g.lin, got.lineage);
        this.bindInst(want.g, got.inst);
        if (got.index !== indexOf(want.g) || got.replayBase !== baseOf(want.g))
          this.fail(
            'checkpointFields',
            `index ${got.index} base ${got.replayBase}`,
          );
      }
    } else if (cp.gen)
      this.fail('checkpointFields', 'generation before it is durable');
    const { gen: kept, empty, ...rest } = cp;
    const [field, breakIt] = INVALID[bad % INVALID.length];
    const storedGen: StoredGen | undefined = !kept
      ? undefined
      : strip === 'keep'
        ? kept
        : strip === 'partial'
          ? { inst: kept.inst, index: kept.index }
          : strip === 'invalid'
            ? breakIt(kept as GenFields)
            : undefined;
    const stored: Checkpoint = {
      ...rest,
      ...(storedGen ? { gen: storedGen } : {}),
      ...(empty !== undefined && !stripEmpty ? { empty } : {}),
    };
    this.storage = { base: stored, groups: [], durable: 0 };
    this.relay = new Relay(this.storage, this.ids, this.cfg);
    this.rows = this.rows.slice(0, this.durable);
    this.storageStart = this.rows.length;
    this.checked = 0;
    this.copies = [];
    this.members.clear();
    this.ejected = false;
    this.ejectedFor.clear();
    this.dropQueue();
    const restoredEmpty = stripEmpty ? false : want.empty;
    const whole = wholeRecord(stored.gen);
    const shape = `${whole ? 'gen' : 'noGen'}+${stored.empty === undefined ? 'noEmpty' : 'empty'}`;
    this.reached.add(`hydrate:${shape}`);
    if (stored.gen && !whole)
      this.reached.add(
        strip === 'partial' ? 'hydrate:partialGen' : `hydrate:invalid:${field}`,
      );
    if (restoredEmpty && want.empty) this.reached.add('hydratedEmpty');
    if (want.g && whole) {
      this.legacyBase = null;
      if (!restoredEmpty) want.g.lin.initialEmpty = false;
    } else {
      const old = want.g
        ? this.evidenceOf(want.g)
        : (this.legacyBase as { old: Old }).old;
      this.legacyBase = {
        empty: restoredEmpty,
        schema: want.schema,
        old,
        seq,
      };
      this.newLineage('restore', restoredEmpty, want.schema, old, seq);
    }
    if (this.schemaAt(this.rows.length).raised)
      this.reached.add('seedRaise:afterBoot');
    this.after();
    return stored;
  }

  private after(wellFormedSeed = false): void {
    const outs = this.relay.outbox.splice(0);
    for (const d of outs) this.take(d, wellFormedSeed);
    if (this.now) {
      if (this.now.e.kind === 'eject')
        this.fail(
          'ejectReason',
          `${this.now.m} not ejected for ${this.now.e.reason}`,
        );
      this.fail(
        'atOnce',
        `${this.now.e.kind} to ${this.now.m} not delivered at once`,
      );
      if (this.now.restore)
        this.fail(
          'dropBeforeRestore',
          `drop to ${this.now.m} held behind the restore record`,
        );
      this.late.push({ m: this.now.m, e: this.now.e });
      this.now = null;
    }
    this.checkStored();
    this.noteStored(this.storage.groups.slice(0, this.storage.durable));
  }

  // the lineage of each stored record, read off storage alone: the checkpoint's generation record when whole,
  // then every record that carries generation fields
  private noteStored(
    groups: readonly Group[],
    from: Checkpoint | null = this.storage.base,
  ): void {
    let lin = wholeRecord(from?.gen) ? (from?.gen?.lineage as string) : '?';
    for (const gr of groups)
      for (const r of gr) {
        if (r.k === 'gen' || r.k === 'cut') lin = r.lineage;
        if (r.k === 'gen') continue;
        const was = this.seqLineage.get(r.seq);
        if (was?.lin === lin) continue;
        if (was) {
          this.reached.add(`seqRepeat:${was.k}>${r.k}`);
          this.fail(
            'storedSeqOnce',
            `sequence ${r.seq}: ${was.k} in lineage ${was.lin}, ${r.k} in ${lin}`,
          );
        }
        this.seqLineage.set(r.seq, { lin, k: r.k });
      }
  }

  // an answer the oracle did not expect; in a lineage minted from a checkpoint without fields it is also
  // evidence that something of the old lineage counts beyond the registers that entered, or that they do not
  private wrong(lin: SLin | undefined, why: string): void {
    this.fail('checkOrder', why);
    if (lin?.old) this.fail('legacyForgets', why);
  }

  private take(d: Out, wellFormedSeed: boolean): void {
    this.delivered.push(d);
    const named = d.kind === 'welcome' ? this.idInst.get(d.inst) : undefined;
    if (
      named &&
      this.rows.findIndex((r) => isGenRow(r) && r.g === named) < this.roomStart
    )
      this.fail(
        'announcedDurable',
        `welcome for a generation of an evicted room`,
      );
    const now = this.now;
    if (now && now.m === d.to && now.e.kind === d.kind) {
      if (d.kind === 'eject' && now.e.kind === 'eject') {
        if (d.reason !== now.e.reason)
          this.fail(
            'ejectReason',
            `ejected for ${d.reason}, want ${now.e.reason}`,
          );
        this.now = null;
        return;
      }
      if (
        d.kind === 'answer' &&
        now.e.kind === 'answer' &&
        d.o === now.e.o &&
        d.v === now.e.v
      ) {
        if (d.reason !== now.e.reason)
          this.wrong(
            now.e.g.lin,
            `${d.o}@${d.v}: ${d.reason}, want ${now.e.reason}`,
          );
        if (now.restore) {
          this.reached.add('drop:beforeRestoreDurable');
          this.reached.add(`drop:beforeRestoreDurable:${d.reason}`);
          if (FIELDS.some((f) => f in d))
            this.fail(
              'dropBeforeRestore',
              `${d.reason} drop names a generation`,
            );
        }
        this.now = null;
        return;
      }
    }
    if (d.kind === 'eject')
      return this.fail(
        wellFormedSeed ? 'noEject' : 'checkOrder',
        `${d.to} ejected for ${d.reason}`,
      );
    const li = this.late.findIndex(
      (x) =>
        x.m === d.to &&
        x.e.kind === d.kind &&
        (d.kind !== 'answer' ||
          (x.e.kind === 'answer' && x.e.o === d.o && x.e.v === d.v)),
    );
    if (li >= 0) {
      const [{ e }] = this.late.splice(li, 1);
      if (d.kind === 'answer' && e.kind === 'answer' && d.reason !== e.reason)
        this.wrong(e.g.lin, `${d.o}@${d.v}: ${d.reason}, want ${e.reason}`);
      return;
    }
    const e = this.fifo.get(d.to)?.shift();
    if (!e || e.kind !== d.kind)
      return this.wrong(this.cur()?.lin, `unexpected ${d.kind} to ${d.to}`);
    if (e.place > this.durable)
      this.fail(
        'behindDurable',
        `${d.kind} to ${d.to} before row ${e.place} is durable`,
      );
    if (d.kind === 'answer' && e.kind === 'answer') this.answerDelivered(d, e);
    if (d.kind === 'welcome' && e.kind === 'welcome')
      this.welcomeDelivered(d, e);
  }

  // the room's schema version as a FRESH relay booted from the durable storage at this moment stores it; the
  // copy keeps the relay under test and its storage untouched
  private bootedSchema(): number | null {
    const s = this.storage;
    const fresh = new Relay(
      {
        base: s.base,
        groups: s.groups.slice(0, s.durable),
        durable: s.durable,
      },
      new Ids(),
      this.cfg,
    );
    return fresh.checkpoint()?.schema ?? null;
  }

  // the stamp is read from what the receiver sent under the delivered identity, never from the relay
  private schemaHeld(d: Extract<Out, { kind: 'answer' }>): void {
    const stamp = this.client(d.to).sent.find(
      (x) => x.o === d.o && x.v === d.v,
    )?.schema;
    if (stamp === undefined) return;
    const held = this.bootedSchema();
    if (held === null || held <= stamp)
      this.fail(
        'schemaDurable',
        `${d.o}@${d.v} told schema (stamp ${stamp}) while storage holds ${held}`,
      );
  }

  private answerDelivered(
    d: Extract<Out, { kind: 'answer' }>,
    e: Extract<Expect, { kind: 'answer' }>,
  ): void {
    if (d.o !== e.o || d.v !== e.v || d.reason !== e.reason)
      this.wrong(
        e.g.lin,
        `${d.o}@${d.v}: ${d.reason}, want ${e.o}@${e.v} ${e.reason}`,
      );
    const lin = e.g.lin;
    if (d.reason === 'schema') this.schemaHeld(d);
    if (d.reason === 'seeded') {
      this.reached.add('seededAnswered');
      if (this.emptyAt(lin, this.durable))
        this.fail(
          'seededHolds',
          `told ${d.o}@${d.v} it lost while no admission is durable`,
        );
    }
    if (d.reason !== 'admitted') return;
    if (e.seed && d.o === e.o && d.v === e.v) {
      if (this.toldSeed.has(lin))
        this.fail('oneSeed', `second seed admitted in ${lin.n}`);
      this.toldSeed.add(lin);
    }
    const keys = this.toldAdmitted.get(lin) ?? new Set<string>();
    const key = keyOf(d.o, d.v);
    if (keys.has(key))
      this.fail('admittedOnce', `${key} admitted twice in ${lin.n}`);
    keys.add(key);
    this.toldAdmitted.set(lin, keys);
  }

  private welcomeDelivered(
    d: Welcome,
    e: Extract<Expect, { kind: 'welcome' }>,
  ): void {
    const g = e.g;
    this.bindLin(g.lin, d.lineage);
    this.bindInst(g, d.inst);
    if (d.index !== indexOf(g))
      this.fail('index', `welcome index ${d.index}, want ${indexOf(g)}`);
    if (d.replayBase !== baseOf(g))
      this.fail(
        'replayBase',
        `welcome replayBase ${d.replayBase}, want ${baseOf(g)}`,
      );
    if (d.empty !== e.empty)
      this.fail('emptyOnWelcome', `welcome empty ${d.empty}, want ${e.empty}`);
    if (d.seq !== e.seq)
      this.fail('sequence', `welcome seq ${d.seq}, want ${e.seq}`);
    if (d.schema !== e.schema)
      this.fail('schemaOnWelcome', `welcome schema ${d.schema}`);
    if (d.variant !== e.variant)
      this.fail('variant', `${d.variant}, want ${e.variant}`);
    const named = this.seqInst.get(d.seq);
    if (named !== undefined && named !== d.inst)
      this.fail(
        'seqNamesInstance',
        `sequence ${d.seq} on welcomes of ${named} and ${d.inst}`,
      );
    this.seqInst.set(d.seq, d.inst);
    const at = this.rows.findIndex((r) => isGenRow(r) && r.g === g);
    if (at < 0 || at >= this.durable)
      this.fail(
        'announcedDurable',
        `welcome for a generation whose record is not durable`,
      );
    this.reached.add(`welcome:${d.variant}`);
    if (d.index - d.replayBase >= 3) this.reached.add('longReplayRun');
    const c = this.client(d.to);
    for (const t of c.tokens) {
      if (t.g === g) continue;
      const want = chainKeeps(t.g, g);
      if (ruleKeeps(t.f, d, this.cfg.rule) !== want)
        this.fail(
          'eligibility',
          `write of index ${t.f.index} into index ${d.index}`,
        );
      this.reached.add(want ? 'eligibleKept' : 'eligibleDropped');
    }
    c.known = d;
    c.g = g;
    if (!c.insts.includes(d.inst)) c.insts.push(d.inst);
  }

  // every stored group against the oracle's rows: kinds, identities, generation fields, sequence numbers.
  // A group is copied when first seen; every durable group is checked again at every step and must still
  // equal its copy, so a stored record never changes once written.
  private checkStored(): void {
    const groups = this.storage.groups;
    const rows = this.rows.slice(this.storageStart);
    if (groups.length !== rows.length) {
      this.fail(
        'storedRecords',
        `${groups.length} stored groups, want ${rows.length}`,
      );
      this.checked = Math.min(groups.length, rows.length);
      this.copies.length = Math.min(this.copies.length, this.checked);
      return;
    }
    let seq = this.seqAt(this.storageStart);
    const end = Math.max(this.checked, this.storage.durable);
    for (let j = 0; j < groups.length; j++) {
      if (rows[j].k !== 'gen') seq++;
      if (j >= this.checked) this.copies[j] = JSON.stringify(groups[j]);
      else if (j >= end) continue;
      else if (JSON.stringify(groups[j]) !== this.copies[j])
        this.fail(
          'storedRecords',
          `durable group ${j} changed after it was written`,
        );
      this.checkGroup(groups[j], rows[j], seq, this.storageStart + j + 1);
    }
    this.checked = groups.length;
  }

  private checkGroup(gr: Group, row: SRow, seq: number, end: number): void {
    const kinds = gr.map((r) => r.k).join('+');
    const want =
      row.k === 'cut' ? 'cut+gen' : row.k === 'restore' ? 'cut' : row.k;
    if (kinds !== want)
      return this.fail('storedRecords', `stored ${kinds}, want ${want}`);
    const reason = (gr[0] as { reason?: string }).reason;
    if (row.k === 'restore' && reason !== 'restore')
      this.fail('storedRecords', `restore stored with reason ${reason}`);
    if (row.k === 'cut' && reason !== 'cut')
      this.fail('storedRecords', `cut stored with reason ${reason}`);
    for (const r of gr)
      if (r.seq !== seq)
        this.fail('sequence', `stored ${r.k} seq ${r.seq}, want ${seq}`);
    if (row.k === 'admit' || row.k === 'refuse') {
      const r = gr[0] as Extract<Rec, { k: 'admit' | 'refuse' }>;
      const reason = r.k === 'refuse' ? r.reason : undefined;
      const wantReason = row.k === 'refuse' ? row.reason : undefined;
      if (r.o !== row.o || r.v !== row.v || reason !== wantReason)
        this.fail('storedRecords', `stored ${r.k} ${r.o}@${r.v}`);
      return;
    }
    const gen = gr[gr.length - 1] as GenFields;
    this.bindLin(row.g.lin, gen.lineage);
    this.bindInst(row.g, gen.inst);
    if (gen.index !== indexOf(row.g))
      this.fail('index', `stored index ${gen.index}, want ${indexOf(row.g)}`);
    if (gen.replayBase !== baseOf(row.g))
      this.fail(
        'replayBase',
        `stored replayBase ${gen.replayBase}, want ${baseOf(row.g)}`,
      );
    if (row.k === 'cut') {
      const cut = gr[0] as CutRec;
      if (cut.policy !== row.g.policy || cut.schema !== this.schema(end))
        this.fail('storedRecords', `cut ${cut.policy} schema ${cut.schema}`);
      const same = FIELDS.every((f) => cut[f] === gen[f]);
      if (!same)
        this.fail('recordsAgree', `cut record and generation record differ`);
    }
  }

  // after the last release: every envelope that was not ejected got its one answer, every join its welcome
  finish(): void {
    const left = [...this.fifo.values()].reduce((n, q) => n + q.length, 0);
    if (left || this.late.length)
      this.fail(
        'answered',
        `${left + this.late.length} answers never delivered`,
      );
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

type SendSpec = {
  readonly fresh: boolean;
  readonly pick: number;
  readonly stale: boolean;
  readonly seed: boolean;
  readonly rootShape: boolean;
  readonly schemaWrong: boolean;
  readonly policyOk: boolean;
  readonly malformed: boolean;
  readonly gateRefuses: boolean;
  readonly foreign: boolean;
  readonly schemaUp: number;
  readonly noVersion: boolean;
  readonly ago?: number;
};
type GenStrip = 'keep' | 'drop' | 'partial' | 'invalid';
type Act =
  | { readonly t: 'join'; readonly m: string; readonly forget: boolean }
  | { readonly t: 'leave' | 'mint'; readonly m: string }
  | { readonly t: 'send'; readonly m: string; readonly s: SendSpec }
  | { readonly t: 'persist'; readonly n: number }
  | { readonly t: 'release' | 'drain' | 'crash' | 'evict' }
  | { readonly t: 'cut'; readonly policy: Policy; readonly migrate: boolean }
  | {
      readonly t: 'hydrate';
      readonly gen: GenStrip;
      readonly stripEmpty: boolean;
      readonly bad: number;
    };

// a share of the hydrates strips the generation record: wholly, to instance and index, or by one bad field
function hydrateAct(rng: () => number, stripShare: number): Act {
  const r = rng() / stripShare;
  const gen: GenStrip =
    r >= 1 ? 'keep' : r < 0.5 ? 'drop' : r < 0.65 ? 'partial' : 'invalid';
  const stripEmpty = rng() < 0.35;
  const bad = gen === 'invalid' ? Math.floor(rng() * INVALID.length) : 0;
  return { t: 'hydrate', gen, stripEmpty, bad };
}

const MEMBERS = ['a', 'b', 'c', 'd', 'e'];

// how far above its welcome's version a seed is stamped: one in a fifth of the seeds, by one, two or three
const upOf = (r: number): number =>
  r < 0.12 ? 1 : r < 0.16 ? 2 : r < 0.2 ? 3 : 0;

// race: the opening is followed by raceRound, which draws nothing, so every other draw stays as it was
function schedule(
  rng: () => number,
  steps: number,
  crashes: boolean,
  race = false,
): Act[] {
  const m = () => MEMBERS[Math.floor(rng() * MEMBERS.length)];
  const acts: Act[] = [];
  const opening = 1 + Math.floor(rng() * 3);
  for (let i = 0; i < opening; i++)
    acts.push({ t: 'join', m: m(), forget: false });
  if (rng() < 0.7) acts.push({ t: 'persist', n: Infinity }, { t: 'drain' });
  if (race) acts.push(...raceRound());
  for (let i = 0; i < steps; i++) {
    const r = rng();
    if (r < 0.4)
      acts.push({
        t: 'send',
        m: m(),
        s: {
          fresh: rng() < 0.55,
          pick: rng(),
          stale: rng() < 0.15,
          seed: rng() < 0.3,
          rootShape: rng() < 0.95,
          schemaWrong: rng() < 0.08,
          policyOk: rng() < 0.93,
          malformed: rng() < 0.05,
          gateRefuses: rng() < 0.12,
          foreign: rng() < 0.1,
          schemaUp: upOf(rng()),
          noVersion: rng() < 0.15,
        },
      });
    else if (r < 0.5) acts.push({ t: 'persist', n: 1 + Math.floor(rng() * 3) });
    else if (r < 0.58) acts.push({ t: 'release' });
    else if (r < 0.64) acts.push({ t: 'drain' });
    else if (r < 0.7) acts.push({ t: 'persist', n: Infinity }, { t: 'drain' });
    else if (r < 0.8) acts.push({ t: 'join', m: m(), forget: rng() < 0.2 });
    else if (r < 0.84) acts.push({ t: 'leave', m: m() });
    else if (r < 0.88) acts.push({ t: 'mint', m: m() });
    else if (r < 0.93)
      acts.push({
        t: 'cut',
        policy: rng() < 0.6 ? 'replay' : 'discard',
        migrate: rng() < 0.1,
      });
    else if (r < 0.96) acts.push({ t: crashes ? 'crash' : 'release' });
    else if (r < 0.98) {
      const e = rng();
      if (e < 1 / 3) acts.push({ t: 'evict' });
      else if (e < 2 / 3) acts.push(...evictRound(m()));
      else acts.push(...leaveRound(m()));
    } else if (rng() < 0.5) acts.push(hydrateAct(rng, 0.35));
    else {
      const i = Math.floor(rng() * MEMBERS.length);
      const j =
        (i + 1 + Math.floor(rng() * (MEMBERS.length - 1))) % MEMBERS.length;
      acts.push(...hydrateRound(rng, MEMBERS[i], MEMBERS[j]));
    }
  }
  acts.push(
    { t: 'persist', n: Infinity },
    { t: 'release' },
    { t: 'release' },
    { t: 'drain' },
  );
  return acts;
}

// two senders join and the room is cut; each sends one version stamped with the old instance (fenced), then
// admits two; one has a fourth refused by a gate, the other sends a marked seed into the room they filled; the
// room is hydrated, both rejoin and resend all eight in a random order: what the generation after the hydrate
// answers shows what it kept (a fenced version below a kept maximum is an order drop). In a quarter of the
// rounds a discard cut replaces their document first, so a hydrate without fields finds no trace of either
// sender in the registers; its one draw comes last, so the round's other draws are as they were
function hydrateRound(rng: () => number, m: string, n: string): Act[] {
  const s = (who: string, o: Partial<SendSpec>): Act => ({
    t: 'send',
    m: who,
    s: {
      fresh: true,
      pick: 0,
      stale: false,
      seed: false,
      rootShape: true,
      schemaWrong: false,
      policyOk: true,
      malformed: false,
      gateRefuses: false,
      foreign: false,
      schemaUp: 0,
      noVersion: false,
      ...o,
    },
  });
  const settle: Act[] = [{ t: 'persist', n: Infinity }, { t: 'drain' }];
  const resends = [m, n]
    .flatMap((who) => [0, 1, 2, 3].map((ago) => ({ who, ago })))
    .sort(() => rng() - 0.5)
    .map(({ who, ago }) =>
      s(who, { fresh: false, ago, gateRefuses: rng() < 0.12 }),
    );
  const hydrate = hydrateAct(rng, 0.5);
  const wipe: Act[] =
    rng() < 0.25
      ? [{ t: 'cut', policy: 'discard', migrate: false }, ...settle]
      : [];
  return [
    { t: 'join', m, forget: false },
    { t: 'join', m: n, forget: false },
    ...settle,
    { t: 'cut', policy: 'replay', migrate: false },
    ...settle,
    s(m, { stale: true }),
    s(n, { stale: true }),
    s(m, {}),
    s(n, {}),
    s(m, {}),
    s(n, {}),
    s(m, { gateRefuses: true }),
    s(n, { seed: true }),
    ...settle,
    ...wipe,
    hydrate,
    { t: 'join', m, forget: false },
    { t: 'join', m: n, forget: false },
    ...settle,
    ...resends,
  ];
}

// gate schedule B1: two senders join; one sends a seed one above its welcome's version, the other a seed at
// its welcome's version while the first may not be durable yet; the random steps after it persist, release or
// crash at any point
function raceRound(): Act[] {
  const seed = (who: string, schemaUp: number): Act => ({
    t: 'send',
    m: who,
    s: {
      fresh: true,
      pick: 0,
      stale: false,
      seed: true,
      rootShape: true,
      schemaWrong: false,
      policyOk: true,
      malformed: false,
      gateRefuses: false,
      foreign: false,
      schemaUp,
      noVersion: false,
    },
  });
  return [
    { t: 'join', m: 'a', forget: false },
    { t: 'join', m: 'b', forget: false },
    { t: 'persist', n: Infinity },
    { t: 'drain' },
    seed('a', 1),
    seed('b', 0),
  ];
}

// a sender joins and leaves before its welcome is durable, then the room is offered for eviction
function leaveRound(m: string): Act[] {
  return [
    ...MEMBERS.map((x): Act => ({ t: 'leave', m: x })),
    { t: 'join', m, forget: false },
    { t: 'leave', m },
    { t: 'evict' },
  ];
}

// a sender joins and sends a misshapen marked seed, then everybody leaves and the room is offered for eviction
function evictRound(m: string): Act[] {
  return [
    { t: 'join', m, forget: false },
    { t: 'persist', n: Infinity },
    { t: 'drain' },
    {
      t: 'send',
      m,
      s: {
        fresh: true,
        pick: 0,
        stale: false,
        seed: true,
        rootShape: false,
        schemaWrong: false,
        policyOk: true,
        malformed: false,
        gateRefuses: false,
        foreign: false,
        schemaUp: 0,
        noVersion: false,
      },
    },
    ...MEMBERS.map((x): Act => ({ t: 'leave', m: x })),
    { t: 'evict' },
  ];
}

// a sender stamps the generation it learned from its last welcome, or an older one it learned before. An
// ordinary envelope carries no schema version unless it is a stale migration envelope, one below the version
// it learned; a seed carries one below, equal, or one to three above, or none
function envelope(w: World, m: string, s: SendSpec): Env | null {
  const c = w.client(m);
  const known = c.known;
  if (!known) return null;
  if (!s.fresh && s.ago !== undefined) {
    const v = c.nextV - s.ago;
    const base = c.sent.find((e) => e.o === m && e.v === v);
    return base ? { ...base, inst: known.inst } : null;
  }
  const others = [...w.clients.values()].flatMap((x) =>
    x === c ? [] : x.sent,
  );
  if (s.foreign && others.length) {
    const base = others[Math.floor(s.pick * others.length)];
    return { ...base, inst: s.stale ? base.inst : known.inst };
  }
  if (!s.fresh && c.sent.length) {
    const base = c.sent[Math.floor(s.pick * c.sent.length)];
    return { ...base, inst: s.stale ? base.inst : known.inst };
  }
  const olds = c.insts.filter((i) => i !== known.inst);
  return {
    o: m,
    v: ++c.nextV,
    inst:
      s.stale && olds.length
        ? olds[Math.floor(s.pick * olds.length)]
        : known.inst,
    schema: !s.seed
      ? s.schemaWrong
        ? known.schema - 1
        : undefined
      : s.noVersion
        ? undefined
        : known.schema + (s.schemaWrong ? -1 : s.schemaUp),
    seed: s.seed,
    rootShape: s.rootShape,
    policyOk: s.policyOk,
    malformed: s.malformed,
  };
}

function exec(w: World, a: Act): void {
  switch (a.t) {
    case 'join':
      return w.join(a.m, a.forget);
    case 'leave':
      return w.leave(a.m);
    case 'mint':
      return w.mint(a.m);
    case 'send': {
      const env = envelope(w, a.m, a.s);
      if (env) w.send(a.m, env, a.s.gateRefuses);
      return;
    }
    case 'persist':
      return w.persist(a.n);
    case 'release':
      return w.release();
    case 'drain':
      return w.drain();
    case 'cut':
      return w.cut(a.policy, a.migrate);
    case 'crash':
      return w.crash();
    case 'evict':
      w.evict();
      return;
    case 'hydrate':
      w.hydrate(a.gen, a.stripEmpty, a.bad);
      return;
  }
}

type RunOpts = {
  steps?: number;
  crashes?: boolean;
  crashAt?: number;
  race?: boolean;
};
function run(cfg: Cfg, seed: number, o: RunOpts = {}): World {
  const acts = schedule(rngOf(seed), o.steps ?? 80, o.crashes ?? true, o.race);
  if (o.crashAt !== undefined) acts.splice(o.crashAt, 0, { t: 'crash' });
  const w = new World(cfg);
  for (const a of acts) exec(w, a);
  w.finish();
  return w;
}

type Sweep = { laws: string[]; examples: string[]; reached: Set<string> };
function collect(worlds: Iterable<World>): Sweep {
  const laws = new Map<string, string>();
  const reached = new Set<string>();
  for (const w of worlds) {
    for (const [law, why] of w.broken) if (!laws.has(law)) laws.set(law, why);
    w.reached.forEach((x) => reached.add(x));
  }
  const sorted = [...laws.keys()].sort();
  return {
    laws: sorted,
    examples: sorted.map((l) => `${l}: ${laws.get(l)}`),
    reached,
  };
}

// every tenth schedule opens with the race round
const raced = (s: number) => s % 10 === 0;

function* randomRuns(cfg: Cfg, seeds: number) {
  for (let s = 1; s <= seeds; s++) yield run(cfg, s * 7919, { race: raced(s) });
}

// every schedule again with one crash inserted before each of its steps, the final releases included
function* crashRuns(cfg: Cfg, seeds: number, steps = 30) {
  for (let s = 1; s <= seeds; s++)
    for (
      let k = 0, n = schedule(rngOf(s * 104729), steps, false, raced(s)).length;
      k <= n;
      k++
    )
      yield run(cfg, s * 104729, {
        steps,
        crashes: false,
        crashAt: k,
        race: raced(s),
      });
}

const SEEDS = 1500;
const CRASH_SEEDS = 100;
const sweeps = new Map<string, Sweep>();
const sweep = (cfg: Cfg): Sweep => {
  const key = JSON.stringify(cfg);
  let s = sweeps.get(key);
  if (!s) {
    s = collect(
      (function* () {
        yield* randomRuns(cfg, SEEDS);
        yield* crashRuns(cfg, CRASH_SEEDS);
      })(),
    );
    sweeps.set(key, s);
  }
  return s;
};

const REACHED = [
  'atOnce:generation',
  'atOnce:order',
  'queued:schema',
  'queued:schema:raiseNotDurable',
  'hello:noInstance',
  'hello:otherInstance:seqAtOrBelow',
  'crashWithReleasable',
  'duplicateSeed',
  'eligibleDropped',
  'eligibleKept',
  'evictBlockedBy:ejected',
  'evictBlockedBy:members',
  'evictBlockedBy:hydrated',
  'evictBlockedBy:refusalsOnly',
  'evictBlockedBy:seedShapeOnly',
  'evictBlockedBy:written',
  'malformedMisshapenSeed',
  'policySeedEjected',
  'evicted',
  'fenceInRoom',
  'kept:admissions',
  'kept:maxima',
  'kept:maxima:twoOrigins',
  'kept:refusal:citation',
  'kept:refusal:seeded',
  'forgottenAfterCut',
  'otherOriginEjected',
  'hydrate:gen+empty',
  'hydrate:gen+noEmpty',
  'hydrate:noGen+empty',
  'hydrate:noGen+noEmpty',
  'hydrate:undurableRows',
  'hydratedEmpty',
  'legacy:admissions',
  'legacy:maxima',
  'legacy:receipts',
  'legacy:refusals',
  'legacyRemintAfterCrash',
  'longReplayRun',
  'migrated',
  'pair:generation+schema',
  'pair:order+seeded',
  'pair:policy+gate',
  'pair:remembered+order',
  'pair:schema+duplicate',
  'pair:seeded+policy',
  'refusedSeedResent',
  'refusedWhileEmpty',
  'rememberedWithoutGate',
  'seedAdmitted',
  'seededAnswered',
  'seededLostInCrash',
  'welcome:delta',
  'welcome:snapshot',
  'welcome:up-to-date',
  ...INVALID.map(([name]) => `hydrate:invalid:${name}`),
  'hydrate:partialGen',
  'drop:beforeRestoreDurable',
  'drop:beforeRestoreDurable:generation',
  'seedAbove:byTwoOrMore',
  'unmarkedBelow',
  'seedVersionless:admitted',
  'seedVersionless:admittedAboveZero',
  'seedVersionless:seeded',
  'restore:helloOldSeq',
  'seedAbove:admitted',
  'seedAbove:afterCut',
  'seedAbove:seeded',
  'seedBelow:empty',
  'seedBelow:notEmpty',
  'seedRaise:afterBoot',
  'admitted:afterCut',
  'admitted:afterRestore',
  'stamp:afterCut',
  'stamp:afterRestore',
];

// shapes that cannot happen: an order drop before a restore record is durable (no member holds the new
// instance before a welcome), eviction kept off by emptiness or schema alone (an admission, a raise and a
// migration each write a record, so storage knows the room), an unmarked envelope at or above the room's
// version (a migration in the code, outside this model). A change that makes one reachable turns the reach
// test red
const NEVER = [
  'drop:beforeRestoreDurable:order',
  'evictBlockedBy:notEmpty',
  'evictBlockedBy:schema',
  'unmarkedAboveRoom',
  'unmarkedAtRoom',
];

describe('MODEL room creation: properties over random schedules', () => {
  it('every property holds on the model', () => {
    expect(sweep({}).examples).toEqual([]);
  });

  // duplicate+remembered cannot co-fail when one identity means one content; it is pinned with a stored shape.
  // every shape in NEVER stays unreached
  it('the generator reaches every listed shape and none of the impossible ones', () => {
    const reached = sweep({}).reached;
    expect(NEVER.filter((x) => reached.has(x))).toEqual([]);
    expect([...reached].sort()).toEqual([...REACHED].sort());
  });
});

describe('MODEL room creation: each neutered rule breaks a named property', () => {
  const table: [string, Cfg, string[]][] = [
    [
      'emptiness tested by sequence 0',
      { mutant: 'emptyBySeq' },
      ['checkOrder', 'emptyOnWelcome'],
    ],
    [
      'a refusal ends emptiness',
      { mutant: 'refusalEndsEmpty' },
      ['checkOrder', 'emptyOnWelcome'],
    ],
    [
      'emptiness per generation, not per lineage',
      { mutant: 'emptyPerGeneration' },
      ['checkOrder', 'emptyOnWelcome', 'noEject'],
    ],
    [
      'no empty test for a marked seed',
      { mutant: 'noEmptyTest' },
      ['checkOrder', 'noEject'],
    ],
    [
      'room policy before the empty test',
      { mutant: 'policyBeforeEmpty' },
      ['checkOrder', 'noEject'],
    ],
    [
      'empty test before the duplicate check',
      { mutant: 'emptyBeforeDuplicate' },
      ['checkOrder'],
    ],
    [
      'order before the remembered refusal',
      { mutant: 'orderBeforeRemembered' },
      ['checkOrder'],
    ],
    [
      'a remembered refusal answered as duplicate',
      { mutant: 'rememberedAsDuplicate' },
      ['checkOrder'],
    ],
    [
      "'seeded' not remembered",
      { mutant: 'forgetSeeded' },
      ['checkOrder', 'storedRecords'],
    ],
    [
      'a gate refusal not remembered',
      { mutant: 'forgetCitation' },
      ['checkOrder', 'storedRecords'],
    ],
    [
      'refusals kept across a cut',
      { mutant: 'refusalsKeptAcrossCut' },
      ['checkOrder', 'storedRecords'],
    ],
    [
      // nothing is admitted twice: a version admitted before the cut is at or below the stamp the cut
      // started its origin from, so it is refused order instead of acknowledged
      'the duplicate step reads the current generation only',
      { mutant: 'duplicateThisGenerationOnly' },
      ['checkOrder'],
    ],
    [
      "'seeded' released at once",
      { mutant: 'seededAtOnce' },
      ['behindDurable', 'seededHolds'],
    ],
    [
      "'seeded' released behind the admissions ahead of it but not its own row",
      { mutant: 'seededBehindAdmissionsOnly' },
      ['behindDurable'],
    ],
    [
      'duplicate released at once',
      { mutant: 'duplicateAtOnce' },
      ['behindDurable'],
    ],
    [
      'every answer released at once',
      { mutant: 'answersAtOnce' },
      [
        'admittedOnce',
        'announcedDurable',
        'behindDurable',
        'eligibility',
        'oneSeed',
        'seededHolds',
      ],
    ],
    [
      'welcomes released at once',
      { mutant: 'welcomesAtOnce' },
      ['announcedDurable', 'eligibility'],
    ],
    ['a generation drop queued', { mutant: 'generationQueued' }, ['atOnce']],
    [
      'a schema drop answered at once',
      { mutant: 'schemaAtOnce' },
      ['schemaDurable'],
    ],
    ['an order drop queued', { mutant: 'orderQueued' }, ['atOnce']],
    [
      'a schema drop written as a refusal row',
      { mutant: 'schemaRowed' },
      ['sequence', 'storedRecords'],
    ],
    [
      'a schema drop that takes a sequence number',
      { mutant: 'schemaAdvancesSeq' },
      ['sequence'],
    ],
    [
      'a schema drop remembered and answered again without being judged',
      { mutant: 'schemaRemembered' },
      ['checkOrder'],
    ],
    [
      'a delta or up-to-date answered by sequence number alone',
      { mutant: 'variantBySeq' },
      ['variant'],
    ],
    [
      'a generation drop advances the sequence',
      { mutant: 'fenceAdvancesSeq' },
      ['sequence'],
    ],
    ['a losing seed is ejected', { mutant: 'ejectOnSeeded' }, ['noEject']],
    [
      'a seed the room policy forbids in an empty room is answered instead of ejected',
      { mutant: 'policySeedAnswered' },
      ['ejectReason'],
    ],
    [
      'an envelope both malformed and a misshapen seed reported as seed-shape',
      { mutant: 'seedShapeBeforeMalformed' },
      ['ejectReason'],
    ],
    [
      'a durable migrated cut record rewritten to replayBase 0',
      { mutant: 'durableMigratedCutBaseZero' },
      ['recordsAgree', 'storedRecords'],
    ],
    [
      'a durable cut record rewritten to policy replay',
      { mutant: 'durableCutAsReplay' },
      ['storedRecords'],
    ],
    [
      'a durable cut record rewritten to sequence 0',
      { mutant: 'durableCutSeqZero' },
      ['sequence', 'storedRecords'],
    ],
    [
      'a room that ejected only a misshapen seed evicted',
      { mutant: 'evictAfterSeedShape' },
      ['eviction'],
    ],
    ['no seed shape check', { mutant: 'noSeedShape' }, ['ejectReason']],
    [
      'a misshapen seed ejected as malformed',
      { mutant: 'seedShapeAsMalformed' },
      ['ejectReason'],
    ],
    [
      'the generation fence before seed validation',
      { mutant: 'fenceBeforeSeedShape' },
      ['atOnce', 'checkOrder'],
    ],
    [
      'replayBase kept by a discard cut',
      { mutant: 'replayBaseKeptOnDiscard' },
      ['eligibility', 'replayBase'],
    ],
    [
      'replayBase capped at three cuts back',
      { mutant: 'replayBaseCapped' },
      ['eligibility', 'replayBase'],
    ],
    [
      'a discard cut keeps the index',
      { mutant: 'indexKeptOnDiscard' },
      ['eligibility', 'index'],
    ],
    [
      'a cut keeps the instance',
      { mutant: 'cutKeepsInstance' },
      ['freshInstance'],
    ],
    [
      'a cut mints a lineage',
      { mutant: 'cutMintsLineage' },
      ['eligibility', 'lineage'],
    ],
    [
      'the cut record carries the previous generation',
      { mutant: 'cutRecordStale' },
      ['recordsAgree'],
    ],
    [
      'welcomes past index 2 carry replayBase 0',
      { mutant: 'welcomeBaseWrongPast2' },
      ['replayBase'],
    ],
    [
      'welcomes after a cut say empty',
      { mutant: 'welcomeEmptyAfterCut' },
      ['emptyOnWelcome'],
    ],
    [
      'an up-to-date welcome without replayBase',
      { mutant: 'upToDateWithoutBase' },
      ['replayBase'],
    ],
    [
      'every welcome a snapshot',
      { mutant: 'variantAlwaysSnapshot' },
      ['variant'],
    ],
    [
      'the checkpoint never says empty',
      { mutant: 'checkpointNeverEmpty' },
      ['checkpointFields', 'emptyOnWelcome'],
    ],
    [
      'the checkpoint stores replayBase 0',
      { mutant: 'checkpointBaseZero' },
      ['checkpointFields', 'replayBase'],
    ],
    [
      'hydrate restores replayBase 0',
      { mutant: 'restoreBaseZero' },
      ['replayBase'],
    ],
    [
      'a checkpoint without the empty field hydrates empty',
      { mutant: 'missingEmptyMeansEmpty' },
      ['checkOrder', 'emptyOnWelcome'],
    ],
    [
      'hydrate derives emptiness from the admission evidence',
      { mutant: 'emptyDerivedOnHydrate' },
      ['checkOrder', 'emptyOnWelcome'],
    ],
    [
      'a checkpoint without fields keeps its instance',
      { mutant: 'legacyKeepsInstance' },
      ['freshInstance'],
    ],
    [
      'a checkpoint without fields reuses one lineage',
      { mutant: 'legacyLineageReused' },
      ['lineage'],
    ],
    [
      'a checkpoint without fields keeps its refusals',
      { mutant: 'legacyKeepsRefusals' },
      ['checkOrder', 'legacyForgets', 'storedRecords'],
    ],
    [
      'a checkpoint without fields keeps its receipts',
      { mutant: 'legacyKeepsReceipts' },
      ['checkOrder', 'legacyForgets'],
    ],
    [
      "a checkpoint without fields keeps the room's maxima as the stamps the new lineage starts from",
      { mutant: 'legacyKeepsMaxima' },
      ['checkOrder', 'legacyForgets'],
    ],
    [
      'a checkpoint without fields keeps its admissions',
      { mutant: 'legacyKeepsAdmissions' },
      ['checkOrder', 'legacyForgets'],
    ],
    [
      'a checkpoint without fields whose registers bound nothing, so every earlier version is judged afresh',
      { mutant: 'restoreForgetsRegisters' },
      ['checkOrder', 'legacyForgets'],
    ],
    [
      'a cut that starts every origin from nothing, so a version refused or never admitted before it is judged afresh',
      { mutant: 'cutForgetsStamps' },
      ['checkOrder'],
    ],
    [
      "a cut that starts every origin from its seed alone, not from the room's maxima",
      { mutant: 'cutFloorFromSeedOnly' },
      ['checkOrder'],
    ],
    [
      'a hydrate with the fields that forgets the stamps its generation started from',
      { mutant: 'hydrateForgetsFloor' },
      ['checkOrder'],
    ],
    [
      'an envelope under another origin admitted instead of ejecting its sender',
      { mutant: 'admitsOtherOrigin' },
      ['admittedFromOwnSeat', 'ejectReason'],
    ],
    [
      'a hydrate that forgets the maxima',
      { mutant: 'hydrateForgetsMaxima' },
      ['atOnce', 'checkOrder'],
    ],
    [
      "a hydrate that keeps the first origin's maximum only",
      { mutant: 'hydrateKeepsOneMaximum' },
      ['atOnce', 'checkOrder'],
    ],
    [
      'a checkpoint without fields restored as not empty although it stores empty',
      { mutant: 'legacyIgnoresStoredEmpty' },
      ['checkOrder', 'emptyOnWelcome'],
    ],
    [
      'a checkpoint that holds records not yet durable',
      { mutant: 'checkpointUndurable' },
      ['checkpointFields', 'sequence'],
    ],
    [
      'a duplicate named by the receipts released at once',
      { mutant: 'receiptDuplicateAtOnce' },
      ['behindDurable'],
    ],
    [
      'a hydrate that restores every refusal as a gate refusal',
      { mutant: 'hydrateRewritesRefusals' },
      ['checkOrder'],
    ],
    [
      // as above: the forgotten receipt is refused order, never admitted twice
      'a hydrate that forgets the receipts',
      { mutant: 'hydrateForgetsReceipts' },
      ['checkOrder'],
    ],
    [
      'a hydrate that forgets the refusals',
      { mutant: 'hydrateForgetsRefusals' },
      ['checkOrder'],
    ],
    [
      'an eviction that keeps the answer queue',
      { mutant: 'evictKeepsQueue' },
      ['announcedDurable'],
    ],
    [
      'a room with members evicted',
      { mutant: 'evictWithMembers' },
      ['eviction'],
    ],
    [
      'a room that ejected a member evicted',
      { mutant: 'evictAfterEject' },
      ['eviction'],
    ],
    [
      'eviction by emptiness alone, the old rule',
      { mutant: 'evictByEmptyAlone' },
      ['eviction', 'storedSeqOnce'],
    ],
    [
      'a room storage holds records of evicted',
      { mutant: 'evictWritten' },
      ['eviction', 'storedSeqOnce'],
    ],
    [
      'a room hydrated from a checkpoint evicted',
      { mutant: 'evictRestored' },
      ['eviction', 'storedSeqOnce'],
    ],
    [
      'eligibility without the lineage test',
      { rule: 'baseOnly' },
      ['eligibility'],
    ],
    [
      'eligibility with index above replayBase',
      { rule: 'strict' },
      ['eligibility'],
    ],
  ];
  for (const [name, cfg, laws] of table)
    it(`${name}: red on ${laws.join(', ')}`, () => {
      expect(sweep(cfg).laws).toEqual(expect.arrayContaining(laws));
    });

  it("eviction by emptiness alone: the sweep evicts an empty room holding a refusal row and a new lineage admits at that row's sequence number", () => {
    const { reached } = sweep({ mutant: 'evictByEmptyAlone' });
    expect(reached.has('seqRepeat:refuse>admit')).toBe(true);
  });

  // the schema step, a restored checkpoint and the hello
  const section11: [string, Mutant, string[]][] = [
    [
      'a marked seed above the room version admitted as a migration that cuts',
      'seedCuts',
      ['checkOrder', 'seedNeverCuts', 'storedRecords'],
    ],
    [
      'a marked seed above the room version dropped as if the schema step tested equality',
      'seedSchemaByEquality',
      ['checkOrder'],
    ],
    [
      'a marked seed below the room version admitted',
      'lowSeedAdmitted',
      ['checkOrder'],
    ],
    [
      'a marked seed below the room version takes a row and a sequence number',
      'lowSeedRowed',
      ['sequence', 'storedRecords'],
    ],
    [
      'a version raised by a seed kept in memory only, so a fresh instance does not restore it',
      'seedVersionNotStored',
      ['checkpointFields', 'schemaOnWelcome'],
    ],
    [
      'a seed above the room version that does not raise it',
      'seedKeepsVersion',
      ['schemaOnWelcome'],
    ],
    [
      'a seed two or more above the room version that raises it by one, not to its own',
      'seedRaisesByOne',
      ['schemaOnWelcome'],
    ],
    [
      'a legacy restore that does not advance the sequence',
      'restoreNoAdvance',
      ['seqNamesInstance', 'sequence'],
    ],
    [
      'a legacy restore announced before its record is durable',
      'restoreAnnouncedEarly',
      ['announcedDurable', 'behindDurable'],
    ],
    [
      'a restore with the fields that writes a restore record',
      'restoreWithFieldsWrites',
      ['sequence', 'storedRecords'],
    ],
    [
      'a restore with the fields that advances the sequence',
      'restoreWithFieldsAdvances',
      ['sequence'],
    ],
    [
      'a partial generation record (instance and index only) read as whole',
      'partialAsFields',
      ['freshInstance', 'storedRecords'],
    ],
    [
      'a generation record with a field of the wrong type or meaning read as whole',
      'invalidAsFields',
      ['storedRecords'],
    ],
    [
      'a generation record whose replayBase is above its index read as whole',
      'baseAboveIndexAsFields',
      ['freshInstance', 'storedRecords'],
    ],
    [
      'a generation record with an empty lineage read as whole',
      'emptyLineageAsFields',
      ['freshInstance', 'storedRecords'],
    ],
    [
      'a drop held behind a restore record that is not yet durable',
      'dropsBehindRestore',
      ['atOnce', 'dropBeforeRestore'],
    ],
    [
      'a marked seed without a version dropped schema',
      'versionlessSeedDropped',
      ['checkOrder'],
    ],
    [
      'a marked seed without a version that raises the room version',
      'versionlessSeedRaises',
      ['schemaOnWelcome'],
    ],
    [
      'a marked seed without a version that resets the room version',
      'versionlessSeedResets',
      ['schemaOnWelcome'],
    ],
  ];
  for (const [name, mutant, laws] of section11)
    it(`${name}: red on ${laws.join(', ')}`, () => {
      expect(sweep({ mutant }).laws).toEqual(expect.arrayContaining(laws));
    });

  // duplicate and remembered never fail together in a generated history; that swap is caught by a stored shape
  for (const swap of [0, 1, 3, 4, 5, 6])
    it(`the relay's order with ${ORDER[swap]} and ${ORDER[swap + 1]} exchanged: red on checkOrder`, () => {
      expect(sweep({ swap }).laws).toEqual(
        expect.arrayContaining(['checkOrder']),
      );
    });
});

// a fresh envelope stamped with the generation the sender learned from its last welcome; an ordinary one
// carries no schema version, a seed carries the version of that welcome
const env = (w: World, m: string, extra: Partial<Env> = {}): Env => {
  const c = w.client(m);
  const known = c.known as Welcome;
  return {
    o: m,
    v: ++c.nextV,
    inst: known.inst,
    seed: false,
    rootShape: true,
    policyOk: true,
    malformed: false,
    ...extra,
  };
};
const seedOf = (w: World, m: string, extra: Partial<Env> = {}): Env =>
  env(w, m, {
    seed: true,
    schema: (w.client(m).known as Welcome).schema,
    ...extra,
  });
const again = (w: World, m: string, e: Env): Env => ({
  ...e,
  inst: (w.client(m).known as Welcome).inst,
});
const lastWelcome = (w: World, m: string): Welcome =>
  w.welcomes(m).at(-1) as Welcome;
const clean = (w: World): string[] => {
  w.finish();
  return [...w.broken.keys()].sort();
};

describe('MODEL room creation: pinned schedules for emptiness and the seed', () => {
  const firstRefused = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    w.send('a', env(w, 'a'), true);
    w.join('b');
    w.settle();
    const welcome = lastWelcome(w, 'b');
    w.send('b', seedOf(w, 'b'));
    w.settle();
    return { w, welcome };
  };

  it('a room whose first envelope was refused is at sequence 1 and still empty, and admits a seed', () => {
    const { w, welcome } = firstRefused({});
    expect(w.told('a')).toEqual(['citation']);
    expect([welcome.seq, welcome.empty]).toEqual([1, true]);
    expect(w.told('b')).toEqual(['admitted']);
    expect(clean(w)).toEqual([]);
  });

  it('testing emptiness by sequence 0 tells the next client the room is not empty and refuses its seed', () => {
    const { w, welcome } = firstRefused({ mutant: 'emptyBySeq' });
    expect(welcome.empty).toBe(false);
    expect(w.told('b')).toEqual(['seeded']);
    expect(clean(w)).toEqual(
      expect.arrayContaining(['checkOrder', 'emptyOnWelcome']),
    );
  });

  const race = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    const sa = seedOf(w, 'a');
    const sb = seedOf(w, 'b');
    w.send('a', sa);
    w.send('b', sb);
    w.release();
    const before = { a: w.told('a'), b: w.told('b') };
    w.crash();
    w.join('b');
    w.join('a');
    w.settle();
    const empty = [lastWelcome(w, 'a').empty, lastWelcome(w, 'b').empty];
    w.send('b', again(w, 'b', sb));
    w.send('a', again(w, 'a', sa));
    w.settle();
    return { w, before, empty };
  };

  it('two seeds in one tick, the winner lost before it was durable: nobody heard it lost, the other seed wins on resend', () => {
    const { w, before, empty } = race({});
    expect(before).toEqual({ a: [], b: [] });
    expect(empty).toEqual([true, true]);
    expect(w.told('a')).toEqual(['seeded']);
    expect(w.told('b')).toEqual(['admitted']);
    expect(clean(w)).toEqual([]);
  });

  it("releasing 'seeded' at once tells the loser it lost a race nobody won", () => {
    const { w, before } = race({ mutant: 'seededAtOnce' });
    expect(before.b).toEqual(['seeded']);
    expect(clean(w)).toEqual(
      expect.arrayContaining(['behindDurable', 'seededHolds']),
    );
  });

  const inFlight = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    const sb = seedOf(w, 'b');
    const sa = seedOf(w, 'a');
    w.send('b', sb);
    w.send('a', sa);
    const atOnce = w.told('a');
    w.persist(1);
    w.release();
    w.release();
    const afterAdmission = { a: w.told('a'), b: w.told('b') };
    w.persist(1);
    w.drain();
    const afterOwnRow = w.told('a');
    w.send('a', again(w, 'a', sa));
    w.send('b', again(w, 'b', sb));
    w.settle();
    return { w, atOnce, afterAdmission, afterOwnRow };
  };

  it("a crashed boot's seed in flight when a peer creates the room hears 'seeded' only once the admission and its own refusal row are durable, and stays a member", () => {
    const { w, atOnce, afterAdmission, afterOwnRow } = inFlight({});
    expect(atOnce).toEqual([]);
    expect(afterAdmission).toEqual({ a: [], b: ['admitted'] });
    expect(afterOwnRow).toEqual(['seeded']);
    expect(w.told('a')).toEqual(['seeded', 'seeded']);
    expect(w.told('b')).toEqual(['admitted', 'duplicate']);
    expect(clean(w)).toEqual([]);
  });

  it("releasing 'seeded' behind the admissions but before its own row is durable is caught", () => {
    const { w, afterAdmission } = inFlight({
      mutant: 'seededBehindAdmissionsOnly',
    });
    expect(afterAdmission.a).toEqual(['seeded']);
    expect(clean(w)).toEqual(['behindDurable']);
  });

  it('an empty room evicted on disconnect while a seed is pending: the next join is a new lineage and the old seed is fenced', () => {
    const w = new World();
    w.join('a');
    w.settle();
    const old = lastWelcome(w, 'a');
    w.leave('a');
    expect(w.evict()).toBe(true);
    w.join('a');
    w.settle();
    const next = lastWelcome(w, 'a');
    expect(next.lineage).not.toBe(old.lineage);
    expect(next.inst).not.toBe(old.inst);
    expect(next.empty).toBe(true);
    w.send('a', seedOf(w, 'a', { inst: old.inst }));
    w.send('a', seedOf(w, 'a'));
    w.settle();
    expect(w.told('a')).toEqual(['generation', 'admitted']);
    expect(clean(w)).toEqual([]);
  });

  it('a room whose seed is admitted but not durable is not evicted; after a crash loses it, the room is empty and is', () => {
    const w = new World();
    w.join('a');
    w.settle();
    w.send('a', seedOf(w, 'a'));
    w.leave('a');
    expect(w.evict()).toBe(false);
    w.crash();
    expect(w.evict()).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  it('a lost seed in a room that survived: same lineage and instance, empty again, the same seed is admitted on resend', () => {
    const w = new World();
    w.join('a');
    w.settle();
    const before = lastWelcome(w, 'a');
    const s = seedOf(w, 'a');
    w.send('a', s);
    w.crash();
    w.join('a');
    w.settle();
    const after = lastWelcome(w, 'a');
    expect([after.lineage, after.inst, after.empty]).toEqual([
      before.lineage,
      before.inst,
      true,
    ]);
    expect(w.told('a')).toEqual([]);
    w.send('a', again(w, 'a', s));
    w.settle();
    expect(w.told('a')).toEqual(['admitted']);
    expect(clean(w)).toEqual([]);
  });

  it('a lost seed in a room recreated after its creation was lost: a new lineage, and the old seed is fenced', () => {
    const w = new World();
    w.join('a');
    const lost = (w.storage.groups[0][0] as GenRec).inst;
    w.crash();
    w.join('a');
    w.settle();
    expect(lastWelcome(w, 'a').inst).not.toBe(lost);
    w.send('a', seedOf(w, 'a', { inst: lost }));
    w.send('a', seedOf(w, 'a'));
    w.settle();
    expect(w.told('a')).toEqual(['generation', 'admitted']);
    expect(clean(w)).toEqual([]);
  });

  const misshapen = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    w.send('a', seedOf(w, 'a', { rootShape: false, inst: 'elsewhere' }));
    w.join('b');
    w.settle();
    return { w, empty: lastWelcome(w, 'b').empty };
  };

  it('a misshapen marked envelope fails validation with reason seed-shape and ejects its sender, even when stamped with another generation', () => {
    const { w, empty } = misshapen({});
    expect(w.told('a')).toEqual(['seed-shape']);
    expect(empty).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  it('a misshapen seed reported as malformed, or fenced before validation, is caught', () => {
    const asMalformed = misshapen({ mutant: 'seedShapeAsMalformed' });
    expect(asMalformed.w.told('a')).toEqual(['malformed']);
    expect(clean(asMalformed.w)).toEqual(['ejectReason']);
    const fencedFirst = misshapen({ mutant: 'fenceBeforeSeedShape' });
    expect(fencedFirst.w.told('a')).toEqual(['generation']);
    expect(clean(fencedFirst.w)).toEqual(
      expect.arrayContaining(['atOnce', 'checkOrder']),
    );
  });

  const policyAndSeeded = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    w.send('a', seedOf(w, 'a'));
    w.send('b', seedOf(w, 'b', { policyOk: false }));
    w.settle();
    return w;
  };

  it("a marked seed into a non-empty room that the room policy would reject hears 'seeded' and its sender stays", () => {
    const w = policyAndSeeded({});
    expect(w.told('b')).toEqual(['seeded']);
    expect(clean(w)).toEqual([]);
  });

  it('running the room policy before the empty test ejects that sender', () => {
    const w = policyAndSeeded({ mutant: 'policyBeforeEmpty' });
    expect(w.told('b')).toEqual(['policy']);
    expect(clean(w)).toEqual(expect.arrayContaining(['noEject']));
  });

  const acrossCut = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    const s = seedOf(w, 'a');
    const e = env(w, 'a');
    w.send('a', s);
    w.send('a', e);
    w.cut('replay');
    w.settle();
    w.send('a', again(w, 'a', s));
    w.send('a', again(w, 'a', e));
    w.settle();
    return w;
  };

  it('a seed and a write admitted before a cut and resent into the next generation hear duplicate', () => {
    const w = acrossCut({});
    expect(w.told('a')).toEqual([
      'admitted',
      'admitted',
      'duplicate',
      'duplicate',
    ]);
    expect(clean(w)).toEqual([]);
  });

  it('a duplicate step that reads the current generation only answers both resends order, not duplicate: the stamp the cut started a from refuses them', () => {
    const w = acrossCut({ mutant: 'duplicateThisGenerationOnly' });
    expect(w.told('a')).toEqual(['admitted', 'admitted', 'order', 'order']);
    expect(clean(w)).toEqual(expect.arrayContaining(['checkOrder']));
  });
});

describe('MODEL room creation: pinned schedules for refusals, drops and eviction', () => {
  const misshapenThenEvict = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    w.send('a', seedOf(w, 'a', { rootShape: false }));
    w.join('b');
    w.settle();
    const empty = lastWelcome(w, 'b').empty;
    w.leave('b');
    return { w, empty, evicted: w.evict() };
  };

  it('an empty room that ejected a sender of a misshapen seed is not evicted', () => {
    const { w, empty, evicted } = misshapenThenEvict({});
    expect(w.told('a')).toEqual(['seed-shape']);
    expect([empty, evicted]).toEqual([true, false]);
    expect(clean(w)).toEqual([]);
  });

  it('an eviction that ignores a seed-shape ejection is caught', () => {
    const { w, evicted } = misshapenThenEvict({
      mutant: 'evictAfterSeedShape',
    });
    expect(evicted).toBe(true);
    expect(clean(w)).toEqual(['eviction']);
  });

  const malformedSeed = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    w.send('a', seedOf(w, 'a', { rootShape: false, malformed: true }));
    return w;
  };

  it('an envelope that is both malformed and a misshapen seed is ejected as malformed', () => {
    const w = malformedSeed({});
    expect(w.told('a')).toEqual(['malformed']);
    expect(clean(w)).toEqual([]);
  });

  it('reporting seed-shape for an envelope that is also malformed is caught', () => {
    const w = malformedSeed({ mutant: 'seedShapeBeforeMalformed' });
    expect(w.told('a')).toEqual(['seed-shape']);
    expect(clean(w)).toEqual(['ejectReason']);
  });

  const forbiddenSeed = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    w.send('a', seedOf(w, 'a', { policyOk: false }));
    w.settle();
    return w;
  };

  it('a well-formed marked seed that the room policy forbids in an empty room ejects its sender', () => {
    const w = forbiddenSeed({});
    expect(w.told('a')).toEqual(['policy']);
    expect(clean(w)).toEqual([]);
  });

  it('answering that seed instead of ejecting its sender is caught', () => {
    const w = forbiddenSeed({ mutant: 'policySeedAnswered' });
    expect(w.told('a')).toEqual(['admitted']);
    expect(clean(w)).toEqual(expect.arrayContaining(['ejectReason']));
  });

  const remembered = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    const e = env(w, 'a');
    w.send('a', e, true);
    w.settle();
    const rows = w.storage.groups.length;
    w.send('a', again(w, 'a', e));
    w.settle();
    const rowsAfterResend = w.storage.groups.length - rows;
    w.cut('replay');
    w.settle();
    w.send('a', again(w, 'a', e));
    w.send('b', seedOf(w, 'b'));
    w.settle();
    return { w, rowsAfterResend };
  };

  it('a gate refusal is answered again to a resend within its generation without a new row, and is forgotten after a cut', () => {
    const { w, rowsAfterResend } = remembered({});
    expect(w.told('a')).toEqual(['citation', 'citation', 'admitted']);
    expect(rowsAfterResend).toBe(0);
    expect(clean(w)).toEqual([]);
  });

  it('forgetting a gate refusal admits the resend at once in the same generation', () => {
    const { w } = remembered({ mutant: 'forgetCitation' });
    expect(w.told('a')).toEqual(['citation', 'admitted', 'duplicate']);
    expect(clean(w)).toEqual(expect.arrayContaining(['checkOrder']));
  });

  it('keeping refusals across a cut refuses the resend in the next generation again', () => {
    const { w } = remembered({ mutant: 'refusalsKeptAcrossCut' });
    expect(w.told('a')).toEqual(['citation', 'citation', 'citation']);
    expect(clean(w)).toEqual(expect.arrayContaining(['checkOrder']));
  });

  it('a refused seed resent after a cut is judged again and gets a fresh refusal row', () => {
    const w = new World();
    w.join('a');
    w.join('b');
    w.settle();
    w.send('a', seedOf(w, 'a'));
    const s = seedOf(w, 'b');
    w.send('b', s);
    w.cut('replay');
    w.settle();
    w.send('b', again(w, 'b', s));
    w.settle();
    expect(w.told('b')).toEqual(['seeded', 'seeded']);
    const refusals = w.storage.groups.flat().filter((r) => r.k === 'refuse');
    expect(refusals.map((r) => r.seq)).toEqual([2, 4]);
    expect(clean(w)).toEqual([]);
  });

  const drops = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    const low = env(w, 'a');
    w.send('a', env(w, 'a'));
    w.settle();
    const rows = w.storage.groups.length;
    const step = (f: () => void) => {
      const n = w.told('a').length;
      f();
      return w.told('a').slice(n);
    };
    const heard = [
      step(() => w.send('a', again(w, 'a', low))),
      step(() => w.send('a', env(w, 'a', { schema: -1 }))),
      step(() => w.send('a', env(w, 'a', { inst: 'gone' }))),
    ];
    const newRows = w.storage.groups.length - rows;
    heard.push(step(() => w.release()));
    w.send('a', env(w, 'a'));
    w.join('b');
    w.settle();
    return { w, heard, newRows, seq: lastWelcome(w, 'b').seq };
  };

  it('order and generation drops are answered at once, a schema drop leaves through the queue; none writes a row or moves the sequence', () => {
    const { w, heard, newRows, seq } = drops({});
    expect(heard).toEqual([['order'], [], ['generation'], ['schema']]);
    expect(newRows).toBe(0);
    expect(seq).toBe(2);
    expect(w.storage.groups.flat().map((r) => r.seq)).toEqual([0, 1, 2]);
    expect(clean(w)).toEqual([]);
  });

  it('queuing the order drop, advancing the sequence on a generation or a schema drop, or giving a schema drop a row, is caught', () => {
    const order = drops({ mutant: 'orderQueued' });
    expect(order.heard[0]).toEqual([]);
    expect(clean(order.w)).toEqual(['atOnce']);
    const fence = drops({ mutant: 'fenceAdvancesSeq' });
    expect(fence.seq).toBe(3);
    expect(clean(fence.w)).toEqual(['sequence']);
    const counted = drops({ mutant: 'schemaAdvancesSeq' });
    expect(counted.seq).toBe(3);
    expect(clean(counted.w)).toEqual(['sequence']);
    const rowed = drops({ mutant: 'schemaRowed' });
    expect([rowed.newRows, rowed.seq]).toEqual([1, 3]);
    expect(clean(rowed.w)).toEqual(
      expect.arrayContaining(['sequence', 'storedRecords']),
    );
  });

  const droppedThenCut = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    const stale = env(w, 'a', { schema: -1 });
    w.send('a', stale);
    w.settle();
    const old = lastWelcome(w, 'a');
    w.cut('replay');
    w.settle();
    w.send('a', { ...stale, inst: old.inst });
    const atOnce = w.told('a');
    w.settle();
    return { w, atOnce };
  };

  it('a schema drop is not remembered: resent with the old instance after a cut it is judged again and fenced at once', () => {
    const { w, atOnce } = droppedThenCut({});
    expect(atOnce).toEqual(['schema', 'generation']);
    expect(clean(w)).toEqual([]);
  });

  it('a schema drop remembered and answered again without being judged is caught', () => {
    const { w, atOnce } = droppedThenCut({ mutant: 'schemaRemembered' });
    expect(atOnce).toEqual(['schema']);
    expect(w.told('a')).toEqual(['schema', 'schema']);
    expect(clean(w)).toEqual(expect.arrayContaining(['atOnce', 'checkOrder']));
  });

  const evictAfter = (cfg: Cfg, setup: (w: World) => void) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    setup(w);
    w.settle();
    w.leave('a');
    w.leave('b');
    return { w, evicted: w.evict() };
  };
  const refusedFirst = (w: World) => w.send('a', env(w, 'a'), true);

  it('an empty room holding a refusal row is not evicted when its last member leaves; the next hello gets the same lineage at sequence 1, still empty', () => {
    const { w, evicted } = evictAfter({}, refusedFirst);
    const before = lastWelcome(w, 'a');
    expect(evicted).toBe(false);
    w.join('a');
    w.settle();
    const next = lastWelcome(w, 'a');
    expect([next.lineage, next.inst, next.seq, next.empty]).toEqual([
      before.lineage,
      before.inst,
      1,
      true,
    ]);
    expect(clean(w)).toEqual([]);
  });

  it('evicting that room by emptiness alone lets the next lineage store sequence 1 again', () => {
    const { w, evicted } = evictAfter(
      { mutant: 'evictByEmptyAlone' },
      refusedFirst,
    );
    expect(evicted).toBe(true);
    w.join('a');
    w.settle();
    w.send('a', env(w, 'a'));
    w.settle();
    expect(w.told('a')).toEqual(['citation', 'admitted']);
    expect(clean(w)).toEqual(['eviction', 'storedSeqOnce']);
  });

  const hydratedEmpty = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    const before = lastWelcome(w, 'a');
    w.hydrate(false, false);
    return { w, before, evicted: w.evict() };
  };

  it('an empty room hydrated from a checkpoint that holds nothing but its creation is not evicted; the next hello gets the same lineage, still empty', () => {
    const { w, before, evicted } = hydratedEmpty({});
    expect(evicted).toBe(false);
    w.join('a');
    w.settle();
    const next = lastWelcome(w, 'a');
    expect([next.lineage, next.inst, next.seq, next.empty]).toEqual([
      before.lineage,
      before.inst,
      0,
      true,
    ]);
    expect(clean(w)).toEqual([]);
  });

  it('evicting a hydrated room, or any room by emptiness alone, is caught', () => {
    for (const mutant of ['evictRestored', 'evictByEmptyAlone'] as const) {
      const { w, evicted } = hydratedEmpty({ mutant });
      expect([mutant, evicted, clean(w)]).toEqual([mutant, true, ['eviction']]);
    }
  });

  const ejects = (w: World) => w.send('a', env(w, 'a', { malformed: true }));
  const migrates = (w: World) => w.cut('replay', true);

  it('an empty room that ejected a member, or that migrated its schema, is not evicted; the ejection and the members each have their own mutant', () => {
    expect(evictAfter({}, ejects).evicted).toBe(false);
    expect(evictAfter({}, migrates).evicted).toBe(false);
    const afterEject = evictAfter({ mutant: 'evictAfterEject' }, ejects);
    expect([afterEject.evicted, clean(afterEject.w)]).toEqual([
      true,
      ['eviction'],
    ]);
    const w = new World({ mutant: 'evictWithMembers' });
    w.join('a');
    expect(w.evict()).toBe(true);
    expect(clean(w)).toEqual(['eviction']);
  });

  it('a migration cut leaves an empty room empty, raises the schema on the welcome, drops a stale migration envelope stamped with the old version through the queue and admits an ordinary write, which carries no version', () => {
    const w = new World();
    w.join('a');
    w.settle();
    const old = env(w, 'a', { schema: 0 });
    const plain = env(w, 'a');
    w.cut('replay', true);
    w.settle();
    const welcome = lastWelcome(w, 'a');
    expect([welcome.schema, welcome.empty, welcome.index]).toEqual([
      1,
      true,
      1,
    ]);
    w.send('a', { ...old, inst: welcome.inst });
    expect(w.told('a')).toEqual([]);
    w.release();
    expect(w.told('a')).toEqual(['schema']);
    w.send('a', { ...plain, inst: welcome.inst });
    w.settle();
    expect(w.told('a')).toEqual(['schema', 'admitted']);
    expect(clean(w)).toEqual([]);
  });
});

describe('MODEL room creation: pinned schedule for an envelope under another origin', () => {
  const underOther = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    const written = w.storage.groups.length;
    const theirs = env(w, 'b');
    w.send('a', theirs);
    w.settle();
    const stored = w.storage.groups.length - written;
    w.send('b', theirs);
    w.settle();
    return { w, stored };
  };

  it("an envelope sent under another member's origin ejects its sender and writes nothing; the origin's own send of it is admitted", () => {
    const { w, stored } = underOther({});
    expect(w.told('a')).toEqual(['origin-mismatch']);
    expect(w.welcomes('a')).toHaveLength(1);
    expect(stored).toBe(0);
    expect(w.told('b')).toEqual(['admitted']);
    expect(w.welcomes('b')).toHaveLength(1);
    expect(clean(w)).toEqual([]);
  });

  it('admitting that envelope under the other origin is caught', () => {
    const { w, stored } = underOther({ mutant: 'admitsOtherOrigin' });
    expect([w.told('a'), w.told('b'), stored]).toEqual([
      ['admitted'],
      ['duplicate'],
      1,
    ]);
    expect(clean(w)).toEqual(expect.arrayContaining(['admittedFromOwnSeat']));
  });
});

describe('MODEL room creation: pinned schedules for generations', () => {
  const offline = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    w.mint('a');
    w.leave('a');
    w.cut('discard');
    w.settle();
    w.mint('b');
    w.cut('replay');
    w.settle();
    w.join('a');
    w.settle();
    const [atZero] = w.client('a').tokens;
    const [atOne] = w.client('b').tokens;
    return { w, atZero, atOne, a: lastWelcome(w, 'a'), b: lastWelcome(w, 'b') };
  };

  it('offline across a discard cut and then a replay cut: a write from before the discard is dropped, one from after it continues', () => {
    const { w, atZero, atOne, a, b } = offline({});
    expect([a.index, a.replayBase, b.index, b.replayBase]).toEqual([
      2, 1, 2, 1,
    ]);
    expect([atZero.f.index, atOne.f.index]).toEqual([0, 1]);
    expect(ruleKeeps(atZero.f, a)).toBe(false);
    expect(ruleKeeps(atOne.f, b)).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  it('a discard cut that keeps replayBase lets the write from before it through', () => {
    const { w, atZero, a } = offline({ mutant: 'replayBaseKeptOnDiscard' });
    expect(a.replayBase).toBe(0);
    expect(ruleKeeps(atZero.f, a)).toBe(true);
    expect(clean(w)).toEqual(
      expect.arrayContaining(['eligibility', 'replayBase']),
    );
  });

  const longRun = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    w.mint('a');
    w.leave('a');
    for (let i = 0; i < 120; i++) {
      w.cut('replay');
      w.settle();
    }
    w.crash();
    w.join('a');
    w.settle();
    return { w, welcome: lastWelcome(w, 'a'), token: w.client('a').tokens[0] };
  };

  it('a hundred and twenty durable replay cuts while the sender is down, then a restart: replayBase stays 0 and the write continues', () => {
    const { w, welcome, token } = longRun({});
    expect([welcome.index, welcome.replayBase]).toEqual([120, 0]);
    expect(welcome.lineage).toBe(token.f.lineage);
    expect(ruleKeeps(token.f, welcome)).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  it('a cap on the replay run, even fifty cuts back, drops a write that every cut replayed', () => {
    for (const [mutant, base] of [
      ['replayBaseCappedAt50', 70],
      ['replayBaseCapped', 117],
    ] as const) {
      const { w, welcome, token } = longRun({ mutant });
      expect(welcome.replayBase).toBe(base);
      expect(ruleKeeps(token.f, welcome)).toBe(false);
      expect(clean(w)).toEqual(['eligibility', 'replayBase']);
    }
  });

  const cuts = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    w.cut('replay');
    w.cut('discard');
    w.cut('replay');
    w.settle();
    return w;
  };

  it('every cut writes a cut record and a generation record that carry the same four fields', () => {
    const w = cuts({});
    const pairs = w.storage.groups.filter((g) => g.length === 2);
    expect(pairs.map((g) => g.map((r) => r.k))).toEqual([
      ['cut', 'gen'],
      ['cut', 'gen'],
      ['cut', 'gen'],
    ]);
    const four = (r: Rec) => fieldsOf(r as GenRec);
    for (const [cut, gen] of pairs) expect(four(cut)).toEqual(four(gen));
    expect(
      pairs.map(([, gen]) => [
        (gen as GenRec).index,
        (gen as GenRec).replayBase,
      ]),
    ).toEqual([
      [1, 0],
      [2, 2],
      [3, 2],
    ]);
    expect(
      pairs.map(([cut]) => [
        (cut as CutRec).policy,
        (cut as CutRec).schema,
        cut.seq,
      ]),
    ).toEqual([
      ['replay', 0, 1],
      ['discard', 0, 2],
      ['replay', 0, 3],
    ]);
    expect(clean(w)).toEqual([]);
  });

  const migratingDiscard = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    w.cut('discard', true);
    w.settle();
    w.persist();
    const [cut, gen] = w.storage.groups[1] as [CutRec, GenRec];
    return { w, cut, gen };
  };

  it('a migrating discard cut stores a cut record with its own index as replayBase, its policy, schema and sequence, and it stays so once durable', () => {
    const { w, cut, gen } = migratingDiscard({});
    expect([
      cut.index,
      cut.replayBase,
      cut.policy,
      cut.schema,
      cut.seq,
    ]).toEqual([1, 1, 'discard', 1, 1]);
    expect(fieldsOf(cut)).toEqual(fieldsOf(gen));
    expect(clean(w)).toEqual([]);
  });

  it('a durable cut record rewritten after it was written is caught', () => {
    for (const [mutant, field, value, laws] of [
      [
        'durableMigratedCutBaseZero',
        'replayBase',
        0,
        ['recordsAgree', 'storedRecords'],
      ],
      ['durableCutAsReplay', 'policy', 'replay', ['storedRecords']],
      ['durableCutSeqZero', 'seq', 0, ['sequence', 'storedRecords']],
    ] as const) {
      const { w, cut } = migratingDiscard({ mutant });
      expect([mutant, cut[field]]).toEqual([mutant, value]);
      expect(clean(w)).toEqual(expect.arrayContaining([...laws]));
    }
  });

  it('a cut record that disagrees with its generation record is caught', () => {
    expect(clean(cuts({ mutant: 'cutRecordStale' }))).toEqual(['recordsAgree']);
  });

  const roundTrip = (cfg: Cfg) => {
    const w = cuts(cfg);
    const before = lastWelcome(w, 'a');
    const stored = w.hydrate(false, false) as Checkpoint;
    w.join('a');
    w.settle();
    return { w, before, stored, after: lastWelcome(w, 'a') };
  };

  it('a fresh relay hydrated from the checkpoint restores the stored generation fields and emptiness without deriving them', () => {
    const { w, before, stored, after } = roundTrip({});
    expect(stored.gen).toEqual(fieldsOf(before));
    expect(stored.empty).toBe(true);
    expect(fieldsOf(after)).toEqual(fieldsOf(before));
    expect([after.variant, after.empty]).toEqual(['up-to-date', true]);
    expect(clean(w)).toEqual([]);
  });

  it('a checkpoint or a hydrate that loses replayBase is caught', () => {
    const stored = roundTrip({ mutant: 'checkpointBaseZero' });
    expect(stored.after.replayBase).toBe(0);
    expect(clean(stored.w)).toEqual(['checkpointFields', 'replayBase']);
    const restored = roundTrip({ mutant: 'restoreBaseZero' });
    expect(restored.after.replayBase).toBe(0);
    expect(clean(restored.w)).toEqual(['replayBase']);
  });

  it('every welcome variant carries the generation fields and emptiness', () => {
    const w = new World();
    w.join('a');
    w.join('b');
    w.settle();
    w.cut('discard');
    w.cut('replay');
    w.settle();
    w.leave('a');
    w.join('a');
    w.settle();
    w.leave('a');
    w.send('b', env(w, 'b'));
    w.settle();
    w.join('a');
    w.join('c');
    w.settle();
    const seen = [
      w.welcomes('a').at(-2),
      w.welcomes('a').at(-1),
      lastWelcome(w, 'c'),
    ].map((x) => {
      const welcome = x as Welcome;
      return [
        welcome.variant,
        welcome.index,
        welcome.replayBase,
        welcome.empty,
      ];
    });
    expect(seen).toEqual([
      ['up-to-date', 2, 1, true],
      ['delta', 2, 1, false],
      ['snapshot', 2, 1, false],
    ]);
    expect(clean(w)).toEqual([]);
  });
});

describe('MODEL room creation: pinned schedules for checkpoints', () => {
  const refusalsOnly = (cfg: Cfg, stripEmpty: boolean) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    w.send('a', env(w, 'a'), true);
    w.settle();
    const stored = w.hydrate(false, stripEmpty) as Checkpoint;
    w.join('b');
    w.settle();
    const empty = lastWelcome(w, 'b').empty;
    w.send('b', seedOf(w, 'b'));
    w.settle();
    return { w, stored, empty };
  };

  it('a room that only refused stores empty in its checkpoint, hydrates empty and admits a seed', () => {
    const { w, stored, empty } = refusalsOnly({}, false);
    expect([stored.seq, stored.empty, empty]).toEqual([1, true, true]);
    expect(w.told('b')).toEqual(['admitted']);
    expect(clean(w)).toEqual([]);
  });

  it('a checkpoint writer that never stores empty loses that room to nobody: no seed is ever admitted', () => {
    const { w, empty } = refusalsOnly(
      { mutant: 'checkpointNeverEmpty' },
      false,
    );
    expect(empty).toBe(false);
    expect(w.told('b')).toEqual(['seeded']);
    expect(clean(w)).toEqual(
      expect.arrayContaining(['checkpointFields', 'emptyOnWelcome']),
    );
  });

  it('a checkpoint without the empty field hydrates as not empty, whatever it holds, and refuses a seed', () => {
    const { w, stored, empty } = refusalsOnly({}, true);
    expect(stored.empty).toBeUndefined();
    expect(empty).toBe(false);
    expect(w.told('b')).toEqual(['seeded']);
    expect(clean(w)).toEqual([]);
  });

  it('reading a missing empty field as empty admits that seed', () => {
    const { w, empty } = refusalsOnly(
      { mutant: 'missingEmptyMeansEmpty' },
      true,
    );
    expect(empty).toBe(true);
    expect(w.told('b')).toEqual(['admitted']);
    expect(clean(w)).toEqual(
      expect.arrayContaining(['checkOrder', 'emptyOnWelcome']),
    );
  });

  const twoHydrates = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    w.hydrate(true, true);
    w.persist();
    const stored = w.hydrate(false, false) as Checkpoint;
    w.join('b');
    w.settle();
    const welcome = lastWelcome(w, 'b');
    w.send('b', seedOf(w, 'b'));
    w.settle();
    return { w, stored, welcome };
  };

  it('a not-empty flag restored from a checkpoint without fields is stored again as written, though the room holds no admission evidence', () => {
    const { w, stored, welcome } = twoHydrates({});
    expect([
      stored.empty,
      stored.admitted.length,
      stored.receipts.length,
    ]).toEqual([false, 0, 0]);
    expect(welcome.empty).toBe(false);
    expect(w.told('b')).toEqual(['seeded']);
    expect(clean(w)).toEqual([]);
  });

  it('deriving emptiness from the admission evidence at hydrate admits a seed over that room', () => {
    const { w, welcome } = twoHydrates({ mutant: 'emptyDerivedOnHydrate' });
    expect(welcome.empty).toBe(true);
    expect(w.told('b')).toEqual(['admitted']);
    expect(clean(w)).toEqual(
      expect.arrayContaining(['checkOrder', 'emptyOnWelcome']),
    );
  });

  const legacy = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    const first = lastWelcome(w, 'a');
    const admitted = env(w, 'a');
    const refused = env(w, 'a');
    w.send('a', admitted);
    w.cut('replay');
    w.settle();
    w.send('a', again(w, 'a', refused), true);
    w.settle();
    w.mint('a');
    const old = lastWelcome(w, 'a');
    const stored = w.hydrate(true, false) as Checkpoint;
    w.persist();
    w.join('a');
    w.settle();
    const next = lastWelcome(w, 'a');
    w.send('a', { ...admitted, inst: old.inst });
    w.send('a', again(w, 'a', admitted));
    w.send('a', again(w, 'a', refused));
    w.settle();
    return { w, first, old, stored, next };
  };

  it('a checkpoint without the generation fields hydrates a new lineage with a fresh instance, index 0, replayBase 0, no refusals and no receipts, and its old instance is fenced; the version its registers hold is refused order and the refused one above it is admitted', () => {
    const { w, first, old, stored, next } = legacy({});
    expect(stored.gen).toBeUndefined();
    expect(next.lineage).not.toBe(old.lineage);
    expect([first.inst, old.inst]).not.toContain(next.inst);
    expect([next.index, next.replayBase, next.empty]).toEqual([0, 0, false]);
    expect(ruleKeeps(w.client('a').tokens[0].f, next)).toBe(false);
    expect(w.told('a').slice(-3)).toEqual(['generation', 'order', 'admitted']);
    expect(clean(w)).toEqual([]);
  });

  it('a hydrate without fields that keeps the instance, the receipts or the refusals is caught', () => {
    const inst = legacy({ mutant: 'legacyKeepsInstance' });
    expect(inst.next.inst).toBe(inst.old.inst);
    expect(clean(inst.w)).toEqual(expect.arrayContaining(['freshInstance']));
    const receipts = legacy({ mutant: 'legacyKeepsReceipts' });
    expect(receipts.w.told('a').slice(-3)).toEqual([
      'generation',
      'duplicate',
      'admitted',
    ]);
    expect(clean(receipts.w)).toEqual(expect.arrayContaining(['checkOrder']));
    const refusals = legacy({ mutant: 'legacyKeepsRefusals' });
    expect(refusals.w.told('a').slice(-3)).toEqual([
      'generation',
      'order',
      'citation',
    ]);
    expect(clean(refusals.w)).toEqual(expect.arrayContaining(['checkOrder']));
  });

  const restoreLost = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    w.send('a', env(w, 'a'));
    w.settle();
    const stored = w.hydrate(true, false) as Checkpoint;
    const lost = w.storage.groups[0] as Group;
    w.join('a');
    w.drain();
    const heldBehind = w.welcomes('a').length;
    w.crash();
    w.join('a');
    w.settle();
    return { w, stored, lost, heldBehind, next: w.storage.groups[0] as Group };
  };

  it('a restore without fields writes one cut-kind restore record at the next sequence number; lost in a crash, the next boot mints another lineage and instance, and no welcome named the lost ones', () => {
    const { w, stored, lost, heldBehind, next } = restoreLost({});
    const [rec] = lost as [RestoreRec];
    expect(lost.length).toBe(1);
    expect([rec.k, rec.reason, rec.seq, rec.index, rec.replayBase]).toEqual([
      'cut',
      'restore',
      stored.seq + 1,
      0,
      0,
    ]);
    expect(heldBehind).toBe(1);
    const [again] = next as [RestoreRec];
    expect([again.reason, again.seq]).toEqual(['restore', stored.seq + 1]);
    expect(again.lineage).not.toBe(rec.lineage);
    expect(again.inst).not.toBe(rec.inst);
    const seen = w.welcomes('a');
    expect(seen.length).toBe(2);
    expect(seen.map((x) => x.lineage)).not.toContain(rec.lineage);
    expect(seen.map((x) => x.inst)).not.toContain(rec.inst);
    expect([seen[1].lineage, seen[1].seq]).toEqual([
      again.lineage,
      stored.seq + 1,
    ]);
    expect(clean(w)).toEqual([]);
  });

  it('a restore announced before its record is durable names the lineage the crash loses', () => {
    const { w, lost, heldBehind } = restoreLost({
      mutant: 'restoreAnnouncedEarly',
    });
    expect(heldBehind).toBe(2);
    expect(w.welcomes('a')[1].lineage).toBe((lost[0] as RestoreRec).lineage);
    expect(clean(w)).toEqual(
      expect.arrayContaining(['announcedDurable', 'behindDurable']),
    );
  });

  const storedShape = (cfg: Cfg) => {
    const r = new Relay(
      {
        base: {
          seq: 2,
          schema: 1,
          inst: 'i',
          gen: { lineage: 'L', inst: 'i', index: 0, replayBase: 0 },
          empty: false,
          admitted: ['a@1'],
          maxV: [['a', 3]],
          refusals: [['a@1', 'citation']],
          receipts: [],
          held: [],
          everMax: [],
          floor: [],
        },
        groups: [],
        durable: 0,
      },
      new Ids(),
      cfg,
    );
    const heard = () =>
      r.outbox
        .filter((d) => d.kind === 'answer' && d.to === 'a')
        .map((d) => (d as { reason: string }).reason);
    r.join('a', {});
    r.drain();
    const e: Env = {
      o: 'a',
      v: 1,
      inst: 'i',
      seed: false,
      rootShape: true,
      policyOk: true,
      malformed: false,
    };
    r.receive('a', { ...e, schema: 0 });
    const atOnce = heard();
    r.receive('a', e);
    r.persist(Infinity);
    r.drain();
    return { atOnce, heard: heard(), rows: r.storage.groups.length };
  };

  it('a stored shape that holds one version admitted, refused and below the highest delivers duplicate, and a wrong schema, released through the queue, before all three', () => {
    const { atOnce, heard, rows } = storedShape({});
    expect(atOnce).toEqual([]);
    expect(heard).toEqual(['schema', 'duplicate']);
    expect(rows).toBe(0);
  });

  it('the remembered refusal checked before the duplicate, or delivered in place of duplicate, is caught on the delivered answer', () => {
    expect(storedShape({ swap: 2 }).heard).toEqual(['schema', 'citation']);
    expect(
      storedShape({ mutant: 'duplicateDeliveredAsRefusal' }).heard,
    ).toEqual(['schema', 'citation']);
  });
});

describe('MODEL room creation: what the eligibility rule needs', () => {
  it('announcing a generation before its cut is durable: the cut is lost, its index is reused, the rule keeps a write the chain drops', () => {
    const w = new World({ mutant: 'welcomesAtOnce' });
    w.join('a');
    w.settle();
    w.cut('discard');
    w.mint('a');
    const t = w.client('a').tokens[0];
    w.crash();
    w.join('a');
    w.cut('replay');
    w.settle();
    const welcome = lastWelcome(w, 'a');
    expect([t.f.index, welcome.index, welcome.replayBase]).toEqual([1, 1, 0]);
    expect(t.f.inst).not.toBe(welcome.inst);
    expect(ruleKeeps(t.f, welcome)).toBe(true);
    expect(clean(w)).toEqual(
      expect.arrayContaining(['announcedDurable', 'eligibility']),
    );
  });

  it('outside the model, for illustration: restoring a record older than the latest reuses the indexes of one lineage, and the rule keeps a write a discard cut dropped', () => {
    const w = new World();
    w.join('a');
    w.settle();
    w.cut('replay');
    w.settle();
    const older = w.relay.checkpoint() as Checkpoint;
    w.cut('discard');
    w.settle();
    w.mint('a');
    const t = w.client('a').tokens[0];
    const forked = new Relay({ base: older, groups: [], durable: 0 }, w.ids);
    forked.join('a', {});
    forked.cut('replay', false);
    forked.persist(Infinity);
    forked.drain();
    const welcome = forked.outbox
      .filter((d): d is Welcome => d.kind === 'welcome')
      .at(-1) as Welcome;
    expect([
      t.f.index,
      t.f.replayBase,
      welcome.index,
      welcome.replayBase,
    ]).toEqual([2, 2, 2, 0]);
    expect([welcome.lineage, welcome.inst === t.f.inst]).toEqual([
      t.f.lineage,
      false,
    ]);
    expect(ruleKeeps(t.f, welcome)).toBe(true);
  });
});

describe('MODEL room creation: what a hydrate keeps', () => {
  const orderAfterHydrate = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    const low = env(w, 'a');
    w.send('a', env(w, 'a'));
    w.settle();
    w.hydrate(false, false);
    w.join('a');
    w.settle();
    w.send('a', again(w, 'a', low));
    const heard = w.told('a').at(-1);
    w.settle();
    return { w, heard };
  };

  it('a version below the highest admitted one is still an order drop after a hydrate in the same generation', () => {
    const { w, heard } = orderAfterHydrate({});
    expect(heard).toBe('order');
    expect(clean(w)).toEqual([]);
  });

  it('a hydrate that forgets the per-origin maxima admits that version', () => {
    const { w } = orderAfterHydrate({ mutant: 'hydrateForgetsMaxima' });
    expect(w.told('a').at(-1)).toBe('admitted');
    expect(clean(w)).toEqual(expect.arrayContaining(['atOnce', 'checkOrder']));
  });

  const keptByHydrate = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    const lowA = env(w, 'a');
    const lowB = env(w, 'b');
    w.send('a', env(w, 'a'));
    w.send('b', env(w, 'b'));
    const refused = env(w, 'a');
    const seed = seedOf(w, 'b');
    w.send('a', refused, true);
    w.send('b', seed);
    w.settle();
    w.hydrate(false, false);
    w.join('a');
    w.join('b');
    w.settle();
    w.send('a', again(w, 'a', lowA));
    w.send('b', again(w, 'b', lowB));
    w.send('a', again(w, 'a', refused));
    w.send('b', again(w, 'b', seed));
    w.settle();
    return { w, heard: [w.told('a').slice(-2), w.told('b').slice(-2)] };
  };

  it("a hydrate with the generation fields keeps every origin's maximum and every refusal with its own reason", () => {
    const { w, heard } = keptByHydrate({});
    expect(heard).toEqual([
      ['order', 'citation'],
      ['order', 'seeded'],
    ]);
    expect(clean(w)).toEqual([]);
  });

  it('a hydrate that keeps one maximum, rewrites or forgets the refusals, or forgets the maxima is caught on the delivered answers', () => {
    for (const [mutant, heard] of [
      [
        'hydrateKeepsOneMaximum',
        [
          ['order', 'citation'],
          ['admitted', 'seeded'],
        ],
      ],
      [
        'hydrateRewritesRefusals',
        [
          ['order', 'citation'],
          ['order', 'citation'],
        ],
      ],
      [
        'hydrateForgetsRefusals',
        [
          ['order', 'admitted'],
          ['order', 'seeded'],
        ],
      ],
      [
        'hydrateForgetsMaxima',
        [
          ['admitted', 'citation'],
          ['admitted', 'seeded'],
        ],
      ],
    ] as const) {
      const run = keptByHydrate({ mutant });
      expect([mutant, run.heard]).toEqual([mutant, heard]);
      expect(clean(run.w)).toEqual(expect.arrayContaining(['checkOrder']));
    }
  });

  const freshLineage = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    const low = env(w, 'a');
    const early = env(w, 'a');
    w.send('a', early);
    w.cut('replay');
    w.settle();
    const mid = env(w, 'a');
    const refused = env(w, 'a');
    w.send('a', again(w, 'a', mid));
    w.send('a', again(w, 'a', refused), true);
    w.settle();
    w.hydrate(true, false);
    w.join('a');
    w.settle();
    for (const e of [low, early, mid, refused]) w.send('a', again(w, 'a', e));
    w.settle();
    return { w, heard: w.told('a').slice(-4) };
  };

  it('a checkpoint without the generation fields restores no maxima, admissions, receipts or refusals, only its registers: every version at or below the highest they hold is refused order under the new lineage, and the version refused before above it is admitted', () => {
    const { w, heard } = freshLineage({});
    expect(w.told('a').slice(0, 3)).toEqual([
      'admitted',
      'admitted',
      'citation',
    ]);
    expect(heard).toEqual(['order', 'order', 'order', 'admitted']);
    expect(clean(w)).toEqual([]);
  });

  it('a hydrate without fields that keeps the admissions, the receipts or the refusals, or whose registers bound nothing, is caught on the delivered answers', () => {
    for (const [mutant, heard] of [
      [
        'restoreForgetsRegisters',
        ['admitted', 'admitted', 'admitted', 'admitted'],
      ],
      ['legacyKeepsAdmissions', ['order', 'order', 'duplicate', 'admitted']],
      // order drops leave at once and a duplicate through the queue, so a@2's duplicate is heard after them
      ['legacyKeepsReceipts', ['order', 'order', 'duplicate', 'admitted']],
      ['legacyKeepsRefusals', ['order', 'order', 'order', 'citation']],
    ] as const) {
      const run = freshLineage({ mutant });
      expect([mutant, run.heard]).toEqual([mutant, heard]);
      expect(clean(run.w)).toEqual(
        expect.arrayContaining(['checkOrder', 'legacyForgets']),
      );
    }
  });

  // a's one admission is replaced by a discard cut's document; b writes after it
  const restoredAfterDiscard = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    const refused = env(w, 'a');
    w.send('a', refused, true);
    w.send('a', env(w, 'a'));
    w.settle();
    w.cut('discard');
    w.settle();
    const held = env(w, 'b');
    w.send('b', held);
    w.settle();
    w.hydrate(true, false);
    w.join('a');
    w.join('b');
    w.settle();
    w.send('a', again(w, 'a', refused));
    w.send('b', again(w, 'b', held));
    w.settle();
    return { w, heard: [w.told('a').at(-1), w.told('b').at(-1)] };
  };

  it("a checkpoint without the generation fields: an origin its registers hold no trace of is new, so its version below the room's old maximum is admitted, and one they hold is refused order", () => {
    const { w, heard } = restoredAfterDiscard({});
    expect(heard).toEqual(['admitted', 'order']);
    expect(clean(w)).toEqual([]);
  });

  it("a hydrate without fields that starts from the room's maxima, or from nothing, is caught on the delivered answers", () => {
    for (const [mutant, heard] of [
      ['legacyKeepsMaxima', ['order', 'order']],
      ['restoreForgetsRegisters', ['admitted', 'admitted']],
    ] as const) {
      const run = restoredAfterDiscard({ mutant });
      expect([mutant, run.heard]).toEqual([mutant, heard]);
      expect(clean(run.w)).toEqual(
        expect.arrayContaining(['checkOrder', 'legacyForgets']),
      );
    }
  });
});

describe('MODEL room creation: the stamp an origin starts a generation from', () => {
  // a@1 is refused by a gate, a@2 admitted; after the cut a@1 is resent and a@3 sent
  const afterCut = (cfg: Cfg, policy: Policy) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    const refused = env(w, 'a');
    w.send('a', refused, true);
    w.send('a', env(w, 'a'));
    w.settle();
    w.cut(policy);
    w.settle();
    w.send('a', again(w, 'a', refused));
    w.send('a', env(w, 'a'));
    w.settle();
    return w;
  };

  it('a version refused before a replay or a discard cut, below one the room admitted, is refused order after it, never judged afresh; the next version is admitted', () => {
    for (const policy of ['replay', 'discard'] as const) {
      const w = afterCut({}, policy);
      expect([policy, w.told('a')]).toEqual([
        policy,
        ['citation', 'admitted', 'order', 'admitted'],
      ]);
      expect(clean(w)).toEqual([]);
    }
  });

  it('a cut that starts every origin from nothing, or a discard cut that starts it from its seed alone, admits that version: the earlier rule, caught', () => {
    for (const [mutant, policy] of [
      ['cutForgetsStamps', 'replay'],
      ['cutForgetsStamps', 'discard'],
      ['cutFloorFromSeedOnly', 'discard'],
    ] as const) {
      const w = afterCut({ mutant }, policy);
      expect([mutant, policy, w.told('a')]).toEqual([
        mutant,
        policy,
        ['citation', 'admitted', 'admitted', 'admitted'],
      ]);
      expect(clean(w)).toEqual(expect.arrayContaining(['checkOrder']));
    }
  });
});

describe('MODEL room creation: pinned schedules for the ordered schema step and the seed', () => {
  const higherSeed = (cfg: Cfg, cutFirst: boolean) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    if (cutFirst) {
      w.cut('discard');
      w.settle();
    }
    const before = lastWelcome(w, 'b');
    const written = w.storage.groups.length;
    w.send('a', seedOf(w, 'a', { schema: before.schema + 1 }));
    w.settle();
    w.send('b', env(w, 'b'));
    w.settle();
    const heard = w.told('b').at(-1);
    w.leave('b');
    w.join('b');
    w.settle();
    const kinds = w.storage.groups
      .slice(written)
      .flat()
      .map((r) => r.k);
    return { w, before, after: lastWelcome(w, 'b'), heard, kinds };
  };

  for (const cutFirst of [false, true])
    it(`a marked seed above the room version creates the room in the generation that is there and raises the room to its version${cutFirst ? ', after a discard cut' : ''}; a member's ordinary write after it carries no version and is admitted, and its next hello sees the same generation fields`, () => {
      const { w, before, after, heard, kinds } = higherSeed({}, cutFirst);
      expect(w.told('a')).toEqual(['admitted']);
      expect(fieldsOf(after)).toEqual(fieldsOf(before));
      expect([after.index, after.replayBase]).toEqual(
        cutFirst ? [1, 1] : [0, 0],
      );
      expect(after.empty).toBe(false);
      expect(after.schema).toBe(before.schema + 1);
      expect(heard).toBe('admitted');
      expect(kinds).toEqual(['admit', 'admit']);
      expect(clean(w)).toEqual([]);
    });

  it('a seed above the room version that does not raise it is caught on the welcome', () => {
    const { w, before, after } = higherSeed(
      { mutant: 'seedKeepsVersion' },
      false,
    );
    expect(after.schema).toBe(before.schema);
    expect(clean(w)).toEqual(expect.arrayContaining(['schemaOnWelcome']));
  });

  const farSeed = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    w.send('a', seedOf(w, 'a', { schema: 2 }));
    w.settle();
    w.leave('a');
    w.join('a');
    w.settle();
    return { w, after: lastWelcome(w, 'a') };
  };

  it('a marked seed two versions above an empty room at version 0 is admitted and the room takes its version', () => {
    const { w, after } = farSeed({});
    expect(w.told('a')).toEqual(['admitted']);
    expect([after.schema, after.empty]).toEqual([2, false]);
    expect(clean(w)).toEqual([]);
  });

  it('a seed two above that raises the room by one only is caught on the welcome', () => {
    const { w, after } = farSeed({ mutant: 'seedRaisesByOne' });
    expect(after.schema).toBe(1);
    expect(clean(w)).toEqual(['schemaOnWelcome']);
  });

  // gate schedules B1 and B1b: a's seed at version 1 is admitted but not durable,
  // then b sends a seed at version 0 (B1) or an unmarked envelope stamped 0 (B1b), which the raised room drops
  // schema; the answer waits for the raise
  const lostRaise = (cfg: Cfg, second: 'seed' | 'stale', crash: boolean) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    w.send('a', seedOf(w, 'a', { schema: 1 }));
    w.send(
      'b',
      second === 'seed' ? seedOf(w, 'b') : env(w, 'b', { schema: 0 }),
    );
    w.drain();
    const undurable = { a: w.told('a'), b: w.told('b') };
    const durable = w.storage.durable;
    if (crash) {
      w.crash();
      w.join('a');
      w.join('b');
    } else w.persist(1);
    const raised = { a: w.told('a'), b: w.told('b') };
    w.settle();
    const after = crash
      ? [lastWelcome(w, 'a'), lastWelcome(w, 'b')].map((x) => [
          x.schema,
          x.empty,
        ])
      : [];
    return { w, undurable, durable, raised, after };
  };
  const B1: readonly ['seed' | 'stale', string][] = [
    ['seed', 'B1, a seed at version 0'],
    ['stale', 'B1b, an unmarked envelope stamped 0'],
  ];

  it('a schema drop judged against a raise that is not durable is not heard before it is; if the relay crashes first it is never heard, and both rejoin an empty room at version 0', () => {
    for (const [second, name] of B1) {
      const { w, undurable, durable, raised, after } = lostRaise(
        {},
        second,
        true,
      );
      expect([name, durable]).toEqual([name, 1]);
      expect([name, undurable]).toEqual([name, { a: [], b: [] }]);
      expect([name, raised]).toEqual([name, { a: [], b: [] }]);
      expect([name, after]).toEqual([
        name,
        [
          [0, true],
          [0, true],
        ],
      ]);
      expect([name, w.told('b')]).toEqual([name, []]);
      expect([name, clean(w)]).toEqual([name, []]);
    }
  });

  it('a schema drop judged against a raise that is not durable arrives once the raise is durable', () => {
    for (const [second, name] of B1) {
      const { w, undurable, raised } = lostRaise({}, second, false);
      expect([name, undurable]).toEqual([name, { a: [], b: [] }]);
      expect([name, raised]).toEqual([name, { a: [], b: [] }]);
      expect([name, w.told('a'), w.told('b')]).toEqual([
        name,
        ['admitted'],
        ['schema'],
      ]);
      expect([name, clean(w)]).toEqual([name, []]);
    }
  });

  // an earlier row (a's gate refusal) is not durable ahead of the raise either; only the refusal becomes durable
  const raiseBehindRow = (crash: boolean) => {
    const w = new World();
    w.join('a');
    w.join('b');
    w.settle();
    w.send('a', env(w, 'a'), true);
    w.send('a', seedOf(w, 'a', { schema: 1 }));
    w.send('b', seedOf(w, 'b'));
    w.drain();
    const sent = w.told('b');
    w.persist(1);
    w.drain();
    const refusalDurable = { a: w.told('a'), b: w.told('b') };
    if (crash) {
      w.crash();
      w.join('a');
      w.join('b');
    } else w.persist(1);
    w.settle();
    return { w, sent, refusalDurable, b: lastWelcome(w, 'b') };
  };

  it('a schema drop behind an earlier row and the raise is not heard when the earlier row alone is durable, and is heard once the raise is', () => {
    const { w, sent, refusalDurable } = raiseBehindRow(false);
    expect(sent).toEqual([]);
    expect(refusalDurable).toEqual({ a: ['citation'], b: [] });
    expect([w.told('a'), w.told('b')]).toEqual([
      ['citation', 'admitted'],
      ['schema'],
    ]);
    expect(clean(w)).toEqual([]);
  });

  it('a schema drop behind an earlier row and the raise, the raise lost in a crash after the earlier row is durable: never heard, the room is back at version 0', () => {
    const { w, refusalDurable, b } = raiseBehindRow(true);
    expect(refusalDurable).toEqual({ a: ['citation'], b: [] });
    expect([w.told('a'), w.told('b')]).toEqual([['citation'], []]);
    expect([b.schema, b.empty]).toEqual([0, true]);
    expect(clean(w)).toEqual([]);
  });

  it('a schema drop answered at once, before the raise it was judged against is durable, is caught', () => {
    for (const [second, name] of B1) {
      const { w, undurable } = lostRaise(
        { mutant: 'schemaAtOnce' },
        second,
        true,
      );
      expect([name, undurable.b]).toEqual([name, ['schema']]);
      expect([name, clean(w)]).toEqual([
        name,
        expect.arrayContaining(['schemaDurable']),
      ]);
    }
  });

  it('a seed handled as a migration cuts a generation and is caught', () => {
    const { w, before, after, kinds } = higherSeed(
      { mutant: 'seedCuts' },
      false,
    );
    expect(after.index).toBe(before.index + 1);
    expect(kinds).toContain('cut');
    expect(clean(w)).toEqual(
      expect.arrayContaining(['seedNeverCuts', 'storedRecords']),
    );
  });

  it('a schema step by equality drops the higher seed', () => {
    const { w } = higherSeed({ mutant: 'seedSchemaByEquality' }, false);
    expect(w.told('a')).toEqual(['schema']);
    expect(clean(w)).toEqual(expect.arrayContaining(['checkOrder']));
  });

  it('a raised version kept in memory only is lost by a fresh instance after a crash', () => {
    const w = new World({ mutant: 'seedVersionNotStored' });
    w.join('a');
    w.settle();
    w.send('a', seedOf(w, 'a', { schema: 1 }));
    w.settle();
    w.crash();
    w.join('a');
    w.settle();
    expect(lastWelcome(w, 'a').schema).toBe(0);
    expect(clean(w)).toEqual(expect.arrayContaining(['schemaOnWelcome']));
  });

  it('the raised version is read back by a fresh instance after a crash and after a hydrate', () => {
    const w = new World();
    w.join('a');
    w.settle();
    w.send('a', seedOf(w, 'a', { schema: 1 }));
    w.settle();
    w.crash();
    w.join('a');
    w.settle();
    const afterCrash = lastWelcome(w, 'a').schema;
    const stored = w.hydrate(false, false) as Checkpoint;
    w.join('a');
    w.settle();
    expect([afterCrash, stored.schema, lastWelcome(w, 'a').schema]).toEqual([
      1, 1, 1,
    ]);
    expect(clean(w)).toEqual([]);
  });

  const lowerSeed = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    w.cut('replay', true);
    w.settle();
    const room = lastWelcome(w, 'a');
    const rows = w.storage.groups.length;
    w.send('a', seedOf(w, 'a', { schema: room.schema - 1 }));
    const atOnce = w.told('a');
    w.release();
    const heard = w.told('a').at(-1);
    const newRows = w.storage.groups.length - rows;
    w.join('c');
    w.settle();
    const c = lastWelcome(w, 'c');
    w.send('b', seedOf(w, 'b'));
    w.settle();
    return { w, room, atOnce, heard, newRows, c };
  };

  it('a marked seed below the room version in an empty room is dropped schema through the queue with no row, the room stays empty and the next good seed wins', () => {
    const { w, room, atOnce, heard, newRows, c } = lowerSeed({});
    expect([room.schema, room.empty]).toEqual([1, true]);
    expect(atOnce).toEqual([]);
    expect(heard).toBe('schema');
    expect(newRows).toBe(0);
    expect([c.empty, c.seq]).toEqual([true, room.seq]);
    expect(w.told('a')).toEqual(['schema']);
    expect(w.told('b')).toEqual(['admitted']);
    expect(clean(w)).toEqual([]);
  });

  it('a lower seed admitted, or given a row, is caught', () => {
    const admitted = lowerSeed({ mutant: 'lowSeedAdmitted' });
    expect(admitted.w.told('a')).toEqual(['admitted']);
    expect(admitted.w.told('b')).toEqual(['seeded']);
    expect(clean(admitted.w)).toEqual(expect.arrayContaining(['checkOrder']));
    const rowed = lowerSeed({ mutant: 'lowSeedRowed' });
    expect([rowed.newRows, rowed.c.seq]).toEqual([1, rowed.room.seq + 1]);
    expect(clean(rowed.w)).toEqual(
      expect.arrayContaining(['sequence', 'storedRecords']),
    );
  });
});

describe('MODEL room creation: pinned schedules for a restored checkpoint', () => {
  const oldHello = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    w.send('a', env(w, 'a'));
    w.settle();
    w.leave('a');
    w.join('a');
    w.settle();
    const old = lastWelcome(w, 'a');
    const stored = w.hydrate(true, false) as Checkpoint;
    w.join('a');
    w.settle();
    return { w, old, stored, next: lastWelcome(w, 'a') };
  };

  // the hello names the instance its sender holds, so the old instance gets a snapshot; were the restore
  // not to advance the sequence, a choice by sequence alone would read the pair below as up-to-date, which
  // seqNamesInstance catches
  it('a hello with the checkpoint sequence number after a restore without fields is answered with a snapshot one sequence number later', () => {
    const { w, old, stored, next } = oldHello({});
    expect(old.seq).toBe(stored.seq);
    expect([next.variant, next.seq]).toEqual(['snapshot', stored.seq + 1]);
    expect(next.inst).not.toBe(old.inst);
    expect(clean(w)).toEqual([]);
  });

  it('a restore without fields that does not advance the sequence gives two instances one sequence number', () => {
    const { w, old, next } = oldHello({ mutant: 'restoreNoAdvance' });
    expect(next.seq).toBe(old.seq);
    expect(next.inst).not.toBe(old.inst);
    expect(clean(w)).toEqual(
      expect.arrayContaining(['seqNamesInstance', 'sequence']),
    );
  });

  const withFields = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    w.send('a', env(w, 'a'));
    w.settle();
    w.leave('a');
    w.join('a');
    w.settle();
    const old = lastWelcome(w, 'a');
    w.hydrate(false, false);
    const written = w.storage.groups.length;
    w.join('a');
    w.settle();
    return { w, old, written, next: lastWelcome(w, 'a') };
  };

  it('a restore with the generation fields writes nothing and advances nothing: the same hello is up to date', () => {
    const { w, old, written, next } = withFields({});
    expect(written).toBe(0);
    expect(w.storage.groups.length).toBe(0);
    expect([next.variant, next.seq, next.inst]).toEqual([
      'up-to-date',
      old.seq,
      old.inst,
    ]);
    expect(clean(w)).toEqual([]);
  });

  it('a restore with the fields that writes a record or advances the sequence is caught', () => {
    const writes = withFields({ mutant: 'restoreWithFieldsWrites' });
    expect(writes.written).toBe(1);
    expect(clean(writes.w)).toEqual(
      expect.arrayContaining(['sequence', 'storedRecords']),
    );
    const advances = withFields({ mutant: 'restoreWithFieldsAdvances' });
    expect(advances.next.seq).toBe(advances.old.seq + 1);
    expect(clean(advances.w)).toEqual(expect.arrayContaining(['sequence']));
  });

  const partial = (cfg: Cfg, gen: GenStrip, bad = 0) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    const old = lastWelcome(w, 'a');
    const stored = w.hydrate(gen, false, bad) as Checkpoint;
    w.join('a');
    w.settle();
    return { w, old, stored, next: lastWelcome(w, 'a') };
  };

  const shapeAt = (name: string) => INVALID.findIndex(([n]) => n === name);

  it('a stored generation record with instance and index only, or with one field of the wrong type or meaning, restores as a new lineage with a restore record', () => {
    const shapes: [GenStrip, number][] = [
      ['partial', 0],
      ...INVALID.map((_, i): [GenStrip, number] => ['invalid', i]),
    ];
    for (const [gen, bad] of shapes) {
      const { w, old, stored, next } = partial({}, gen, bad);
      const [rec] = w.storage.groups[0] as [RestoreRec];
      expect([gen, bad, rec.k, rec.reason]).toEqual([
        gen,
        bad,
        'cut',
        'restore',
      ]);
      expect(stored.gen).toBeDefined();
      expect(next.lineage).not.toBe(old.lineage);
      expect(next.inst).not.toBe(old.inst);
      expect([next.index, next.replayBase, next.seq]).toEqual([
        0,
        0,
        stored.seq + 1,
      ]);
      expect([gen, bad, clean(w)]).toEqual([gen, bad, []]);
    }
  });

  it('reading a partial record, or one with a field of the wrong type or meaning, as whole is caught', () => {
    const asWhole = partial({ mutant: 'partialAsFields' }, 'partial');
    expect(asWhole.next.inst).toBe(asWhole.old.inst);
    expect(asWhole.next.lineage).toBeUndefined();
    expect(clean(asWhole.w)).toEqual(
      expect.arrayContaining(['freshInstance', 'storedRecords']),
    );
    const typed = partial(
      { mutant: 'invalidAsFields' },
      'invalid',
      shapeAt('indexNegative'),
    );
    expect(typed.next.index).toBe(-1);
    expect(clean(typed.w)).toEqual(
      expect.arrayContaining(['index', 'storedRecords']),
    );
    const above = partial(
      { mutant: 'baseAboveIndexAsFields' },
      'invalid',
      shapeAt('baseAboveIndex'),
    );
    expect([above.next.index, above.next.replayBase]).toEqual([0, 1]);
    expect(above.next.inst).toBe(above.old.inst);
    expect(clean(above.w)).toEqual(
      expect.arrayContaining(['freshInstance', 'replayBase', 'storedRecords']),
    );
    const blank = partial(
      { mutant: 'emptyLineageAsFields' },
      'invalid',
      shapeAt('lineageEmpty'),
    );
    expect(blank.next.lineage).toBe('');
    expect(clean(blank.w)).toEqual(
      expect.arrayContaining(['freshInstance', 'storedRecords']),
    );
  });

  const dropAfterRestore = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    w.hydrate(true, false);
    w.join('a');
    const stale = w.client('a').known as Welcome;
    w.send('a', { ...env(w, 'a'), inst: stale.inst });
    const heard = w.delivered.filter(
      (d) => d.kind === 'answer' && d.to === 'a',
    );
    const durableThen = w.storage.durable;
    w.settle();
    return { w, heard, durableThen };
  };

  it('a generation drop sent after a restore without fields, before its record is durable, is answered at once and names no generation', () => {
    const { w, heard, durableThen } = dropAfterRestore({});
    expect(durableThen).toBe(0);
    expect(heard.map((d) => (d as { reason: string }).reason)).toEqual([
      'generation',
    ]);
    for (const f of FIELDS) expect(f in heard[0]).toBe(false);
    expect(clean(w)).toEqual([]);
  });

  it('a drop held behind the restore record is caught', () => {
    const { w, heard } = dropAfterRestore({ mutant: 'dropsBehindRestore' });
    expect(heard).toEqual([]);
    expect(w.told('a')).toEqual(['generation']);
    expect(clean(w)).toEqual(
      expect.arrayContaining(['atOnce', 'dropBeforeRestore']),
    );
  });
});

describe('MODEL room creation: pinned schedules for the hello', () => {
  // the room is at sequence 3 of its second instance; the first instance ended at sequence 2
  const hellos = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.settle();
    const first = lastWelcome(w, 'a').inst;
    w.send('a', env(w, 'a'));
    w.cut('replay');
    w.settle();
    const room = lastWelcome(w, 'a').inst;
    w.send('a', env(w, 'a'));
    w.settle();
    const sent: [string, Hello][] = [
      ['b', { inst: room, seq: 3 }],
      ['c', { inst: room, seq: 2 }],
      ['d', { seq: 2 }],
      ['e', { inst: first, seq: 3 }],
      ['f', { inst: first, seq: 1 }],
    ];
    for (const [m, hello] of sent) w.join(m, false, hello);
    w.settle();
    return {
      w,
      seen: sent.map(([m]) => [
        m,
        lastWelcome(w, m).variant,
        lastWelcome(w, m).seq,
      ]),
    };
  };

  it("delta and up-to-date answer only a hello that names the room's instance; a hello with no instance or another one is answered with a snapshot", () => {
    const { w, seen } = hellos({});
    expect(seen).toEqual([
      ['b', 'up-to-date', 3],
      ['c', 'delta', 3],
      ['d', 'snapshot', 3],
      ['e', 'snapshot', 3],
      ['f', 'snapshot', 3],
    ]);
    expect(clean(w)).toEqual([]);
  });

  it('a welcome kind picked by sequence number alone is caught on the delivered welcome', () => {
    const { w, seen } = hellos({ mutant: 'variantBySeq' });
    expect(seen.map(([, variant]) => variant)).toEqual([
      'up-to-date',
      'delta',
      'delta',
      'up-to-date',
      'delta',
    ]);
    expect(clean(w)).toEqual(['variant']);
  });
});

describe('MODEL room creation: pinned schedules for a marked seed without a version', () => {
  const versionless = (cfg: Cfg) => {
    const w = new World(cfg);
    w.join('a');
    w.join('b');
    w.settle();
    w.cut('replay', true);
    w.settle();
    w.hydrate(false, false);
    w.join('a');
    w.join('b');
    w.settle();
    const before = lastWelcome(w, 'b');
    w.send('a', seedOf(w, 'a', { schema: undefined }));
    w.settle();
    w.leave('b');
    w.join('b');
    w.settle();
    return { w, before, after: lastWelcome(w, 'b') };
  };

  it('a marked seed without a version into a hydrated empty room at version 1 skips the schema step, is admitted and leaves the version and the generation fields as they were', () => {
    const { w, before, after } = versionless({});
    expect([before.schema, before.empty]).toEqual([1, true]);
    expect(w.told('a')).toEqual(['admitted']);
    expect([after.schema, after.empty]).toEqual([1, false]);
    expect(fieldsOf(after)).toEqual(fieldsOf(before));
    expect(clean(w)).toEqual([]);
  });

  it('a seed without a version dropped schema, or one that raises or resets the version, is caught', () => {
    const dropped = versionless({ mutant: 'versionlessSeedDropped' });
    expect(dropped.w.told('a')).toEqual(['schema']);
    expect(clean(dropped.w)).toEqual(expect.arrayContaining(['checkOrder']));
    for (const [mutant, schema] of [
      ['versionlessSeedRaises', 2],
      ['versionlessSeedResets', 0],
    ] as const) {
      const run = versionless({ mutant });
      expect([mutant, run.after.schema]).toEqual([mutant, schema]);
      expect(clean(run.w)).toEqual(expect.arrayContaining(['schemaOnWelcome']));
    }
  });
});
