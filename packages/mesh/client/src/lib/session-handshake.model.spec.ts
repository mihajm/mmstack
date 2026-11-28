/**
 * MODEL: the handshake between a sync client and a relay: request ids, the snapshot a client owes, the
 * suspended handshake, the hello timeout and the displacement of an earlier connection of the same origin.
 * A design record independent of the client and the relay: it tests none of their code.
 *
 * Separate process instances. One `Relay` is the relay; one `Client` is one boot of one client. A client crash
 * drops its instance; the reboot is a new instance that folds the durable records of the journal (writes,
 * acks, judgments, the adopted generation; no handshake state). The crashed boot's connection may stay open
 * and keep the frames it had sent. Other connections, of the client's origin or of a stranger's, may say
 * hello too. The client instances share nothing; the relay and the clients share only the wire. The oracle
 * (`World`) keeps its own history and its own copy of the room from the schedule, from the frames on the wire,
 * from what the client reported and from the journal's stored records; it never reads the relay's room or
 * the client's fields.
 *
 * Rules under test (property names in brackets).
 *  - every hello carries a request id, increasing on its connection; a counter that would pass its cap closes
 *    the connection instead of wrapping [ids]. The relay echoes the id on the welcome that answers the hello
 *    and puts none on a welcome it sends unprompted [echo]. A valid id is a finite positive safe integer above
 *    every id already used on that connection; any other hello, from any origin, including the one whose seat
 *    another connection holds, is answered 'malformed' at once and does nothing else: it joins nothing and
 *    displaces nobody [malformed]. The client drops an echoed id it did not issue on that connection and
 *    handles the welcome as unprompted: it may install and end a suspension, never clear a debt
 *    [laterAnswer, installs under a forging relay]. A 'malformed' reject is terminal for the client: it
 *    opens no connection after it; only 'displaced' resets and reconnects (pinned with the client fed
 *    directly, since the client never sends a malformed hello).
 *  - a hello that reports state names the instance its sender holds and the last sequence it saw of it; a
 *    hello that asks for a snapshot names no state, neither a sequence nor an instance [asks]. The relay
 *    answers `delta` or `up-to-date` only when the hello's instance is the room's and its sequence allows it,
 *    otherwise a snapshot.
 *  - the answer's place in the release queue is reserved before any join callback runs, so the first welcome
 *    a connection receives answers a hello of that connection; the client sends nothing on a connection
 *    before that answer [firstWelcome]. A second hello on a connection whose first answer is still queued in
 *    the same seat replaces that answer in its place: one welcome goes out, for the later hello, with the
 *    later id and the content captured at the later hello, released behind the durability of what it then
 *    announces; nothing is closed. The faithful client never sends one (one hello outstanding); it is pinned
 *    with the mutant that does and with another connection's two hellos. The answer's content is captured
 *    at the reservation: every field of every welcome (kind, lineage, instance, index, replay base, variant,
 *    sequence number, `empty`, rows) is what the room held when its place was reserved, whatever is admitted
 *    or cut before its release [capture].
 *  - a client ignores every frame of a connection it has closed or reset: such a frame makes it neither
 *    report nor send anything [stale].
 *  - a refusal of an own write, a generation drop for the generation the client holds or a newer one and an
 *    unusable welcome make a snapshot owed, and every new debt moves the threshold to a hello sent after it.
 *    "Held or newer" is compared by generation index. A generation drop for a lower index raises no debt: the
 *    write is sent again at once; a hello after the first on a connection is sent only while a debt is open
 *    [followUp]. At most one hello asking for a snapshot is outstanding on a connection: a debt raised while
 *    one is unanswered sends nothing [oneAsk]; an answer that leaves a debt open sends the next one then, so
 *    while a debt is open on a connection exactly one such hello is outstanding [askAgain]; the timeout times
 *    that one hello [timeout]. Only a snapshot that installs and answers a hello sent
 *    after the latest debt clears it; an unprompted welcome never does, nor does an answer captured or
 *    requested before; a debt raised inside an install's callback needs a later answer [laterAnswer]. While a
 *    snapshot is owed every hello asks for one [asks]. Every debt clears once the relay answers and the
 *    connection stays up [debtEnds].
 *  - the faithful relay sends no welcome the client cannot use: every non-snapshot welcome names the instance
 *    the client holds [usable]; every unprompted welcome is a snapshot [unpromptedSnapshot]; so a suspension
 *    starts only on an answer [suspendsOnAnswer], and with the faithful relay never. The client's rule stays
 *    general: an unusable non-snapshot welcome suspends the handshake whenever one arrives, which the separate
 *    environment `DEFENSE` tests (see ABSTRACTIONS). Suspended: the client is not live, no envelope leaves,
 *    no direct is delivered, the client is not ready and no tail entry is acked, judged or sent until ANY
 *    snapshot installs, unprompted ones included; a debt stays open after that until its own answer
 *    [suspended]. This model names no statuses: "not live" is not ready with nothing sent, which the client
 *    shows as status 'reconnecting'. A local write made while suspended is recorded behind the
 *    tail, and every recorded write settles in the end [records]. Request bookkeeping is recorded before the
 *    hello is sent, as a transport may answer inside the send [debtEnds].
 *  - a live client holds nothing back: every direct is delivered and every pending write is sent, up to the
 *    first one dropped for the generation the client still holds, which waits for an install; a write
 *    dropped for a lower generation index is sent again at once under the held one [held].
 *  - the hello timeout is settable and grows: `handshake: { timeoutMs, maxTimeoutMs }`, defaults 15,000 and
 *    120,000. The limit of a hello is min(timeoutMs * 2^n, maxTimeoutMs), n the number of consecutive hellos
 *    that timed out since the last answered hello (a welcome that answers it and installs: a snapshot, or a
 *    usable delta or up-to-date); jitter is added on top, bounded by the reconnect backoff's jitter bound
 *    `JITTER`, 100 ms. A hello unanswered at its limit plus its jitter closes its connection, never before
 *    its limit and never after its limit plus that bound [timeout]. n is boot memory: a reboot starts at 0; an
 *    unprompted welcome, an unusable answer, a new connection and a debt leave n as it is.
 *  - a hello from an origin whose seat another connection holds displaces it: nothing received on the
 *    displaced connection afterwards is admitted, and nothing is answered or echoed to it, until a hello
 *    buffered on it retakes the seat [displaced]; no write is admitted twice [admittedOnce]. The displaced
 *    connection is told at once (a reject with reason 'displaced') and then closed by the relay; the client
 *    treats that as a reset [told]. Every client with a working connection ends up holding a seat [seated].
 *  - a client learns emptiness from the welcome's field, never from the sequence number; the relay's field
 *    on every welcome says whether anything was admitted in the lineage before it [empty]. A hello that
 *    names no sequence is answered with a snapshot [asks]. The client installs exactly the snapshots the rules
 *    let it install [installs].
 *  - no handshake state is journaled: the journal holds only its records, each with exactly its fields, never
 *    a request id, a debt threshold, a suspension or a timer [stored]. A reboot loses ids, debts, the
 *    suspension and timers: its first hello asks for a snapshot, and a debt open at the crash stays open until
 *    a snapshot answering the reboot installs [rebootAsks, laterAnswer]. A reboot keeps the adopted generation
 *    of its journal [adopted]. An install is one group: `adopted` with an ack for every pending write its
 *    welcome names, so no crash leaves `adopted` stored without those acks [group].
 *
 * NON-COVERAGE:
 *  - what an install does with the tail: every pending write continues into the installed generation and is
 *    restamped. Eligibility, replay, seeds, conflicts and reports belong to the relay and client models.
 *  - the journal's own laws: a write and an install's group are durable at once; the ack or judgment of an
 *    answer is durable after a later journal step, so a reboot may resend a write the relay already answered.
 *    Seeds, conflicts and judgments at an install write no records here.
 *  - values, registers, epochs, citations: a write is a token (origin, version). A relay judges a token by a
 *    fixed fate drawn from the seed: admitted, refused with a row (answered behind durability) or refused
 *    at once (an order drop).
 *  - relay crashes, hydrates, eviction, schema migration and welcomes of a newer schema; so one lineage, and a
 *    welcome's lineage and kind cannot change between its reservation and its release.
 *  - `schema` answers: an envelope's `schema` drop and the hello's own `schema` reject, which the relay
 *    releases through its queue, are not modeled here.
 *  - peer links: a signalling hello is an ordinary hello (peer links that own their connection say hello with
 *    their origin, carry a request id, take that origin's seat and displace an earlier connection of it; peer
 *    links that ride on a session's connection say no hello), so the relay half is the hello modeled here.
 *    The peer-links client's duties are not modeled: a request id recorded before the send, a reset on
 *    'displaced', ignoring frames of a closed connection. It has no debts and no suspension.
 *  - backoff: a closed client reconnects when the schedule says so. "One ladder" (a timed-out hello
 *    counts as a failed attempt for the reconnect backoff, which resets when a hello is answered, not when
 *    the socket opens) is declared, not modeled: this model has no reconnect backoff. Only its jitter bound
 *    is here, as the constant `JITTER` the hello timeout shares.
 *  - presence, votes, the content of directs. Peers are relay-side writes and direct senders.
 *
 * ABSTRACTIONS:
 *  - no ghost fields: "this welcome answers that hello" and "made before the seat was taken" are rebuilt from
 *    the schedule. Each consumed hello and each cut adds the welcome it owes to its connection's list, with a
 *    copy of the oracle's room at that moment; emitted welcomes are matched against that list in order. A row
 *    is dated by its sequence, an envelope answer by the envelopes the connection sent while seated.
 *  - the oracle's room is driven by the schedule (the cut plans, peers and fates it sets) and by the envelopes
 *    it carries to a connection it holds seated, judged by the admission order assumed below. Only the laws
 *    on admissions (admitted once, nothing admitted from a displaced connection) read the relay's stored
 *    records, the relay's durable output.
 *  - the world keeps its own record of each hello it carries beside the frame; the relay sees the frame only.
 *  - a state change a late frame causes without any report or frame in that step (a row moving the held
 *    sequence) is seen only through later laws.
 *  - crash points: a crash may fall before any relay step (consume, persist, release, close), before any
 *    frame a client task sends and before any journal write, so also inside a settle, a drain, a delivery
 *    with the client's reaction and a synchronous transport's inline run. Three bundles stay one step: one
 *    relay consume (judge, record, queue or send its answers, run the join callback), because the relay is
 *    not crashed in this model; the part of a client task between two sends or writes, because it changes
 *    only memory, which a crash discards, so a crash inside it equals a crash at its next send or write; and
 *    the reboot's load, because it folds the durable records and writes nothing, so a crash during it leaves
 *    the same journal to the next boot.
 *  - an install's group is one journal write, so one crash point.
 *  - the faithful relay sends no unusable welcome, so every unusable welcome comes from the environment
 *    `DEFENSE`, a relay the rules do not allow. Per seed it picks the kind of an answer by sequence alone,
 *    across cuts (`deltaBySeqOnly`: an answer to a hello naming an old instance is a delta of the new one),
 *    or serves the unprompted welcome after a cut as a delta by sequence (`cutDelta`: a suspension can also
 *    start on a connection that is already live), or both. Its own sweep breaks exactly [usable,
 *    unpromptedSnapshot, suspendsOnAnswer]; every other law, liveness included, still holds there under the
 *    fair finish. Every mutant that acts only on an unusable welcome or while suspended is swept there.
 *  - welcomes on one connection never go back in generation, so no stamp is newer than the held generation in
 *    any schedule of this world; that case is pinned by feeding the client directly.
 *  - the sequence a hello names is the last one the client saw for its generation; a lagging one only makes a
 *    longer delta.
 *  - the id cap is a parameter; the real one is the largest safe integer.
 *  - time is milliseconds advanced by tick steps; the client checks its timers at each tick.
 *  - jitter is a nondeterministic fraction from 0 to 1 the world chooses for each hello, when the
 *    configuration's `jitter` is on (off in pinned worlds unless a pin plans it); the client scales it by its
 *    bound `JITTER`. The oracle scales the same fraction by its own copy of the bound, so "never before the
 *    limit" and "closed at the limit plus its jitter" are both exact, and no wait passes the limit plus the
 *    bound.
 *  - the client fixes a hello's limit when it sends it. With one hello outstanding per connection, n changes
 *    only by that hello's answer or its timeout, so reading n at the send or at each tick is the same rule.
 *  - the oracle counts consecutive timeouts from the closes the client reports with reason timeout (each
 *    judged against the oracle's own limit), resets its count on a delivered welcome that answers a hello of
 *    this boot and installs by the oracle's own rule, and at a crash.
 *  - the world reads the relay's queue, its connections' open and closing flags and the wire's buffers to label reached
 *    states and to drive the schedule; no property reads them. A sync storm deeper than 200 nested sends, and
 *    a hello past the 200th on one connection, are cut and counted as debtEnds.
 *  - a schedule may set the fate of the next write (a refusal at once) to build the race in which a retaken
 *    connection sends a write the reboot already got admitted.
 *  - the held-back check runs after each top-level delivery and each scheduled write, not inside nested
 *    synchronous sends.
 *
 * FAIRNESS the liveness laws [debtEnds, askAgain, seated, records] assume, stated for the faithful relay, and
 * that every schedule's finish provides (no new cuts, refusals, peers, drops or crashes; everything persisted,
 * every frame delivered, timers ticked):
 *  - the relay answers a hello within `maxTimeoutMs`. A relay that answers within it is heard in the end,
 *    because the limit grows to the cap; one that never answers within the cap leaves the client resetting
 *    at the capped pace forever. That remaining limit is accepted and documented, not modeled away;
 *  - new debts stop for one round trip: a debt raised before every answer arrives keeps a snapshot owed;
 *  - at most one live boot per origin: two would displace each other forever. The world drives one client;
 *    a crashed boot only leaves the frames it had already sent.
 * Under `DEFENSE` the same laws hold once the unusable welcomes stop; a relay that keeps sending them keeps the
 * client suspended for as long as it does (each one raises a debt, so this is the second assumption).
 *
 * ASSUMPTIONS:
 *  - generations: lineage minted at creation and kept by cuts, a fresh instance and the next index at every
 *    cut, the replay base kept by a replay cut and set to its own index by a discarding one; every welcome
 *    carries its generation and `empty`; a cut admits nothing.
 *  - admission: generation fence and order drops at once without a row (a `schema` drop waits in the release
 *    queue, and is not modeled); duplicate (any version the
 *    lineage admitted); a remembered refusal answered the same within its generation; refusals with a row are
 *    answered behind their own durability; every answer and welcome waits in one queue.
 *  - one origin per journal: a reboot continues its origin and its versions. Established by the client's
 *    journal model (`session-journal.model.spec.ts`, a version with a stored record is never stored again);
 *    no law here checks it.
 *  - every answer and welcome is released behind the durability of what it announces or answers (refusals
 *    with a row included). Established by the relay's model (`room-creation.model.spec.ts`, released behind
 *    durability, a generation announced only once durable); no law here checks it: with relay crashes out of
 *    scope, durability here orders releases only.
 *  - a refused write makes a snapshot owed.
 *  - every envelope a client sends is durable, so the reboot's tail holds every write its crashed boot sent.
 *  - the wire is FIFO per connection in each direction; the relay answers each hello at most once (once,
 *    unless a later hello on its connection replaced its queued answer).
 */

export {};

const TIMEOUT = 15_000;
const MAX_TIMEOUT = 120_000;
// the reconnect backoff's jitter bound, which the hello timeout's jitter shares
const JITTER = 100;

type Fate = 'admit' | 'row' | 'order';
type Variant = 'snapshot' | 'delta' | 'up-to-date';
type Gen = {
  readonly lineage: string;
  readonly inst: string;
  readonly index: number;
  readonly replayBase: number;
};
// what a cut does, given by the schedule: the new instance and the cut's policy
type Plan = { readonly inst: string; readonly kind: 'replay' | 'discard' };
const nextGen = (g: Gen, p: Plan): Gen => ({
  lineage: g.lineage,
  inst: p.inst,
  index: g.index + 1,
  replayBase: p.kind === 'discard' ? g.index + 1 : g.replayBase,
});

type HelloF = {
  readonly k: 'hello';
  readonly o: string;
  readonly id?: unknown;
  readonly inst?: string;
  readonly seq?: number;
};
type EnvF = {
  readonly k: 'env';
  readonly o: string;
  readonly v: number;
  readonly inst: string;
};
type Up = HelloF | EnvF;

type WelcomeF = Gen & {
  readonly k: 'welcome';
  readonly variant: Variant;
  readonly seq: number;
  readonly empty: boolean;
  readonly id?: unknown;
  readonly rows: readonly string[];
};
type Reason = 'admitted' | 'duplicate' | 'refused' | 'generation';
type AnswerF = {
  readonly k: 'answer';
  readonly key: string;
  readonly reason: Reason;
};
type Down =
  | WelcomeF
  | AnswerF
  | { readonly k: 'row'; readonly inst: string; readonly seq: number }
  | { readonly k: 'direct' }
  | { readonly k: 'reject'; readonly reason: 'malformed' | 'displaced' };

type Stored =
  | { readonly k: 'admit'; readonly key: string; readonly lineage: string }
  | { readonly k: 'refuse'; readonly key: string }
  | { readonly k: 'cut'; readonly gen: Gen };

type RelayMutant =
  | 'idOnUnprompted'
  | 'keepFirstId'
  | 'keepFirstContent'
  | 'acceptMissingId'
  | 'acceptNaN'
  | 'acceptRepeated'
  | 'malformedDisplaces'
  | 'maxIdOnFirstHello'
  | 'reserveAfterCallback'
  | 'captureAfterCallback'
  | 'noDisplace'
  | 'noRetake'
  | 'silentDisplace'
  | 'releaseToDisplaced'
  | 'displacedAdmits'
  | 'noDuplicateCheck'
  | 'upToDateAtSeqZero'
  | 'relayEmptyBySeq'
  | 'lateInstance'
  | 'lateRows'
  | 'lateIndex'
  | 'lateReplayBase'
  | 'lateEmpty'
  | 'lateSeq'
  | 'lateVariant'
  | 'answerEachHello';
type ClientMutant =
  | 'wrapIds'
  | 'noCap'
  | 'noValidate'
  | 'invalidIdDropsWelcome'
  | 'unpromptedClears'
  | 'anyAnswerClears'
  | 'offByOne'
  | 'clearAfterHooks'
  | 'refusalNoDebt'
  | 'generationNoDebt'
  | 'keepFirstMark'
  | 'olderDropDebt'
  | 'heldDropNoDebt'
  | 'unusableNoDebt'
  | 'noFollowUp'
  | 'helloPerDebt'
  | 'noAskAgain'
  | 'markAfterSend'
  | 'debtHelloWithSeq'
  | 'snapshotHelloNamesInstance'
  | 'malformedResets'
  | 'jitterPastBound'
  | 'flushWhileSuspended'
  | 'liveIgnoresSuspension'
  | 'flushOnce'
  | 'directsWhileSuspended'
  | 'applyUnusableRows'
  | 'adoptUnusable'
  | 'stallOlderDrop'
  | 'olderByInstance'
  | 'refuseWriteWhileSuspended'
  | 'suspendUntilAnswer'
  | 'staleFrames'
  | 'applyLateRows'
  | 'writeAheadWhileSuspended'
  | 'rebootKeepsGeneration'
  | 'rebootErasesAdopted'
  | 'splitInstall'
  | 'journalDebtMark'
  | 'journalSuspension'
  | 'noTimeout'
  | 'shortTimeout'
  | 'lateTimeout'
  | 'fixedLimit'
  | 'noResetOnAnswer'
  | 'resetOnUnprompted'
  | 'ignoreCap'
  | 'resetOnOpen'
  | 'growPerDebt'
  | 'firstHelloOnly'
  | 'retimeOnDebt'
  | 'emptyBySeq'
  | 'readyWithPending';
type Mutant = RelayMutant | ClientMutant;

type Env = {
  readonly sync: boolean;
  readonly deltaBySeqOnly: boolean;
  readonly lateFrames: boolean;
  readonly cap: number;
  readonly forge: boolean;
  readonly cutDelta: boolean;
  // whether the world adds an extra wait to each hello (a fraction of the client's jitter bound)
  readonly jitter: boolean;
  readonly handshake?: {
    readonly timeoutMs?: number;
    readonly maxTimeoutMs?: number;
  };
};
type Cfg = Env & { readonly mutant?: Mutant };

const ENV: Env = {
  sync: false,
  deltaBySeqOnly: false,
  lateFrames: false,
  cap: Number.MAX_SAFE_INTEGER,
  forge: false,
  cutDelta: false,
  jitter: false,
};

const validId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id >= 1;

const keyOf = (o: string, v: number): string => `${o}@${v}`;

class Ids {
  private n = 0;
  next(prefix: string): string {
    return `${prefix}${++this.n}`;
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

function fateOf(seed: number, key: string): Fate {
  let h = seed | 0;
  for (let i = 0; i < key.length; i++)
    h = Math.imul(h ^ key.charCodeAt(i), 0x9e3779b1);
  const r = ((h ^ (h >>> 13)) >>> 0) / 4294967296;
  return r < 0.7 ? 'admit' : r < 0.85 ? 'row' : 'order';
}

// THE RELAY. One room, one release queue behind durability, a seat per origin.
type RConn = {
  readonly id: number;
  open: boolean;
  closing: boolean;
  seated: boolean;
  displaced: boolean;
  epoch: number;
  maxId: number;
  lastId?: unknown;
  o?: string;
};
type QItem = {
  readonly conn: number;
  readonly epoch: number;
  readonly at: number;
  readonly f: Down;
  readonly hello?: HelloF;
};
type RelayIO = {
  emit(conn: number, f: Down): void;
  fate(key: string): Fate;
  closed(conn: number): void;
};

class Relay {
  gen: Gen;
  seq = 0;
  empty = true;
  durable = 0;
  readonly stored: Stored[] = [];
  readonly queue: QItem[] = [];
  readonly conns = new Map<number, RConn>();
  private readonly admitted = new Set<string>();
  private refusals = new Map<string, Fate>();
  private readonly history: { readonly seq: number; readonly key?: string }[] =
    [];
  private readonly seats = new Map<string, number>();
  private epochs = 0;
  private forges = 0;

  constructor(
    private readonly cfg: Cfg,
    gen: Gen,
    private readonly io: RelayIO,
  ) {
    this.gen = gen;
  }

  connect(id: number): void {
    this.conns.set(id, {
      id,
      open: true,
      closing: false,
      seated: false,
      displaced: false,
      epoch: 0,
      maxId: 0,
    });
  }

  // `cb`: the join callback cuts the room with this plan
  process(conn: number, f: Up, cb: Plan | null): void {
    const c = this.conns.get(conn);
    if (!c?.open) return;
    if (f.k === 'hello') this.hello(c, f, cb);
    else this.envelope(c, f);
  }

  // a valid id is a finite positive safe integer above every id already used on the connection
  private accepts(c: RConn, id: unknown): boolean {
    const m = this.cfg.mutant;
    if (m === 'acceptMissingId' && id === undefined) return true;
    if (m === 'acceptNaN' && Number.isNaN(id)) return true;
    return validId(id) && (id > c.maxId || m === 'acceptRepeated');
  }

  private hello(c: RConn, f: HelloF, cb: Plan | null): void {
    const m = this.cfg.mutant;
    const ok = this.accepts(c, f.id);
    const seat = this.seats.get(f.o);
    if (!ok && m === 'malformedDisplaces' && seat !== undefined)
      this.displace(seat);
    if (!ok) {
      this.io.emit(c.id, { k: 'reject', reason: 'malformed' });
      this.close(c.id);
      this.io.closed(c.id);
      return;
    }
    if (typeof f.id === 'number' && !(m === 'maxIdOnFirstHello' && c.seated))
      c.maxId = f.id;
    if (c.displaced && m === 'noRetake') return;
    const prev = this.seats.get(f.o);
    if (prev !== undefined && prev !== c.id && m !== 'noDisplace')
      this.displace(prev);
    this.seats.set(f.o, c.id);
    if (!c.seated) c.epoch = ++this.epochs;
    Object.assign(c, {
      seated: true,
      displaced: false,
      closing: false,
      o: f.o,
      lastId: f.id,
    });
    if (m === 'reserveAfterCallback') {
      if (cb) this.cut(cb);
      this.answer(c, f);
    } else if (m === 'captureAfterCallback') {
      const i = this.answer(c, f);
      if (cb) this.cut(cb);
      this.queue[i] = { ...this.queue[i], f: this.welcome(c, f) };
    } else {
      this.answer(c, f);
      if (cb) this.cut(cb);
    }
  }

  private displace(id: number): void {
    const p = this.conns.get(id);
    if (!p) return;
    p.seated = false;
    p.displaced = true;
    if (!p.open || this.cfg.mutant === 'silentDisplace') return;
    this.io.emit(p.id, { k: 'reject', reason: 'displaced' });
    p.closing = true;
  }

  // a hello whose connection still has an answer queued in the same seat replaces that answer in its place;
  // returns the answer's index in the queue
  private answer(c: RConn, f: HelloF): number {
    const m = this.cfg.mutant;
    const item: QItem = {
      conn: c.id,
      epoch: c.epoch,
      at: this.stored.length,
      f: this.welcome(c, f),
      hello: f,
    };
    const i =
      m === 'answerEachHello'
        ? -1
        : this.queue.findIndex(
            (q) => q.conn === c.id && q.epoch === c.epoch && q.hello,
          );
    if (i < 0) return this.queue.push(item) - 1;
    const was = this.queue[i];
    this.queue[i] =
      m === 'keepFirstId'
        ? { ...item, f: { ...item.f, id: was.hello?.id } as WelcomeF }
        : m === 'keepFirstContent'
          ? { ...was, hello: f, f: { ...was.f, id: f.id } as WelcomeF }
          : item;
    return i;
  }

  // `from`: an unprompted cut welcome served as a delta by sequence alone, from the sequence before the cut
  private welcome(c: RConn, hello?: HelloF, from?: number): WelcomeF {
    const m = this.cfg.mutant;
    let variant: Variant = from === undefined ? 'snapshot' : 'delta';
    if (
      hello?.seq !== undefined &&
      (this.cfg.deltaBySeqOnly || hello.inst === this.gen.inst)
    )
      variant =
        hello.seq === this.seq
          ? 'up-to-date'
          : hello.seq < this.seq
            ? 'delta'
            : 'snapshot';
    if (m === 'upToDateAtSeqZero' && hello && this.seq === 0)
      variant = 'up-to-date';
    const since = hello?.seq ?? from ?? 0;
    const rows =
      variant === 'snapshot'
        ? [...this.admitted]
        : variant === 'delta'
          ? this.history.flatMap((r) =>
              r.seq > since && r.key !== undefined ? [r.key] : [],
            )
          : [];
    let id: unknown = hello?.id;
    if (!hello && m === 'idOnUnprompted') id = c.lastId;
    if (!hello && this.cfg.forge)
      id = this.forges++ % 2 ? 0.5 : (validId(c.lastId) ? c.lastId : 0) + 1000;
    return {
      k: 'welcome',
      ...this.gen,
      variant,
      seq: this.seq,
      empty: m === 'relayEmptyBySeq' ? this.seq === 0 : this.empty,
      ...(id !== undefined ? { id } : {}),
      rows,
    };
  }

  private envelope(c: RConn, f: EnvF): void {
    const m = this.cfg.mutant;
    if (!c.seated && m !== 'displacedAdmits') return;
    const key = keyOf(f.o, f.v);
    const make = (reason: Reason): AnswerF => ({ k: 'answer', key, reason });
    const now = (reason: Reason) => this.io.emit(c.id, make(reason));
    const later = (reason: Reason) => this.queueTo(c, make(reason));
    if (f.inst !== this.gen.inst) return now('generation');
    if (this.admitted.has(key) && m !== 'noDuplicateCheck')
      return later('duplicate');
    const was = this.refusals.get(key);
    if (was) return was === 'order' ? now('refused') : later('refused');
    const fate = this.io.fate(key);
    if (fate !== 'admit') this.refusals.set(key, fate);
    if (fate === 'order') return now('refused');
    if (fate === 'row') {
      this.stored.push({ k: 'refuse', key });
      this.history.push({ seq: ++this.seq });
      return later('refused');
    }
    this.admit(key);
    later('admitted');
    this.echo(c.id);
  }

  private queueTo(c: RConn, f: Down): void {
    this.queue.push({ conn: c.id, epoch: c.epoch, at: this.stored.length, f });
  }

  private admit(key: string): void {
    this.stored.push({ k: 'admit', key, lineage: this.gen.lineage });
    this.admitted.add(key);
    this.empty = false;
    this.history.push({ seq: ++this.seq, key });
  }

  private echo(except: number | null): void {
    for (const c of this.conns.values())
      if (c.open && c.seated && c.id !== except)
        this.queueTo(c, { k: 'row', inst: this.gen.inst, seq: this.seq });
  }

  peer(key: string): void {
    this.admit(key);
    this.echo(null);
  }

  cut(p: Plan): void {
    const from = this.cfg.cutDelta ? this.seq : undefined;
    this.gen = nextGen(this.gen, p);
    this.refusals = new Map();
    this.stored.push({ k: 'cut', gen: this.gen });
    this.history.push({ seq: ++this.seq });
    for (const c of this.conns.values())
      if (c.open && c.seated) this.queueTo(c, this.welcome(c, undefined, from));
  }

  direct(): void {
    for (const c of this.conns.values())
      if (c.open && c.seated) this.io.emit(c.id, { k: 'direct' });
  }

  persist(n: number): void {
    this.durable = Math.min(this.stored.length, this.durable + n);
  }

  release(): boolean {
    const head = this.queue[0];
    if (!head || head.at > this.durable) return false;
    this.queue.shift();
    const c = this.conns.get(head.conn);
    const m = this.cfg.mutant;
    if (!c?.open) return true;
    if (m !== 'releaseToDisplaced' && (!c.seated || c.epoch !== head.epoch))
      return true;
    const f = head.f;
    this.io.emit(c.id, f.k === 'welcome' ? this.late(c, head, f) : f);
    return true;
  }

  // the mutants that fill a field of a queued welcome at release instead of at the reservation
  private late(c: RConn, head: QItem, f: WelcomeF): WelcomeF {
    switch (this.cfg.mutant) {
      case 'lateInstance':
        return { ...f, inst: this.gen.inst };
      case 'lateRows':
        return { ...f, rows: [...this.admitted] };
      case 'lateIndex':
        return { ...f, index: this.gen.index };
      case 'lateReplayBase':
        return { ...f, replayBase: this.gen.replayBase };
      case 'lateEmpty':
        return { ...f, empty: this.empty };
      case 'lateSeq':
        return { ...f, seq: this.seq };
      case 'lateVariant':
        return { ...f, variant: this.welcome(c, head.hello).variant };
      default:
        return f;
    }
  }

  // the far end closed the connection
  close(id: number): void {
    const c = this.conns.get(id);
    if (!c) return;
    c.open = false;
    c.closing = false;
    if (c.seated && c.o !== undefined && this.seats.get(c.o) === id)
      this.seats.delete(c.o);
    c.seated = false;
  }

  // the relay finishes closing one displaced connection; returns its id
  finishClosing(): number | null {
    for (const c of this.conns.values())
      if (c.open && c.closing) {
        c.open = false;
        c.closing = false;
        return c.id;
      }
    return null;
  }
}

// THE CLIENT. One boot. Everything here is memory; only the tail's tokens come from the journal.
type Why = 'timeout' | 'counter' | 'drop' | 'displaced';
type Out =
  | { readonly t: 'minted' | 'acked' | 'judged'; readonly key: string }
  | { readonly t: 'sent'; readonly key: string; readonly wire: number }
  | { readonly t: 'direct' }
  | { readonly t: 'ready'; readonly v: boolean }
  | { readonly t: 'installed'; readonly inst: string; readonly empty: boolean }
  | { readonly t: 'booted'; readonly adopted?: Gen };
// the journal's stored shape: the records of the client's journal, nothing of the handshake
type Rec =
  | { readonly k: 'write' | 'acked' | 'judged'; readonly v: number }
  | ({ readonly k: 'adopted' } & Gen);
type ClientIO = {
  open(): number;
  close(wire: number, why: Why): void;
  send(wire: number, f: HelloF | EnvF): void;
  now(): number;
  // a fraction from 0 to 1 of the jitter bound
  jitter(): number;
  out(e: Out): void;
  store(r: Rec): void;
  group(rs: readonly Rec[]): void;
  hook(): boolean;
};
type CConn = {
  readonly no: number;
  readonly wire: number;
  nextId: number;
  readonly out: Map<number, { at: number; readonly wait: number }>;
  welcomed: boolean;
  heldDirects: number;
  readonly stamps: Map<
    string,
    { readonly inst: string; readonly index: number }
  >;
};
type Entry = {
  readonly key: string;
  readonly v: number;
  sentOn?: number;
  blockedIn?: string;
};
type Mark = { readonly no: number; readonly id: number };
type Held = { inst: string; seq: number; index: number };
const genOf = (g: Gen): Gen => ({
  lineage: g.lineage,
  inst: g.inst,
  index: g.index,
  replayBase: g.replayBase,
});

class Client {
  private conn: CConn | null = null;
  private connNo = 0;
  private held: Held | null;
  private suspended: Mark | null = null;
  private owed: Mark | null = null;
  private readonly tail: Entry[] = [];
  private v = 0;
  private adopted: Gen | undefined;
  private readyNow = false;
  private ended = false;
  private timedOut = 0;

  constructor(
    private readonly cfg: Cfg,
    private readonly io: ClientIO,
    readonly origin: string,
    journal: readonly Rec[],
  ) {
    this.held = null;
    const settled = new Set<number>();
    for (const r of journal)
      if (r.k === 'acked' || r.k === 'judged') settled.add(r.v);
    for (const r of journal) {
      if (r.k === 'write') {
        this.v = Math.max(this.v, r.v);
        if (!settled.has(r.v))
          this.tail.push({ key: keyOf(origin, r.v), v: r.v });
      } else if (r.k === 'adopted' && !this.m('rebootErasesAdopted')) {
        this.adopted = genOf(r);
        const seq = (r as { seq?: unknown }).seq;
        if (typeof seq === 'number')
          this.held = { inst: r.inst, seq, index: r.index };
      }
    }
    this.io.out({
      t: 'booted',
      ...(this.adopted ? { adopted: this.adopted } : {}),
    });
  }

  // an install is one group: `adopted` with an ack for every pending write the welcome's receipts name;
  // returns the writes it acked, whose reports follow
  private adopt(f: WelcomeF): Entry[] {
    this.adopted = genOf(f);
    const r = {
      k: 'adopted',
      ...this.adopted,
      ...(this.m('rebootKeepsGeneration') ? { seq: f.seq } : {}),
    } as Rec;
    if (this.m('splitInstall')) {
      this.io.store(r);
      return [];
    }
    const keys = new Set(f.rows);
    const acked = this.tail.filter((e) => keys.has(e.key));
    this.io.group([r, ...acked.map((e): Rec => ({ k: 'acked', v: e.v }))]);
    for (const e of acked) this.tail.splice(this.tail.indexOf(e), 1);
    return acked;
  }

  private reportAcked(acked: readonly Entry[]): void {
    for (const e of acked) this.io.out({ t: 'acked', key: e.key });
  }

  private m(x: ClientMutant): boolean {
    return this.cfg.mutant === x;
  }

  open(): void {
    if (this.conn || this.ended) return;
    if (this.m('resetOnOpen')) this.timedOut = 0;
    const wire = this.io.open();
    this.conn = {
      no: ++this.connNo,
      wire,
      nextId: 1,
      out: new Map(),
      welcomed: false,
      heldDirects: 0,
      stamps: new Map(),
    };
    this.hello(!this.held || this.owed !== null || this.suspended !== null);
    this.report();
  }

  private hello(snapshot: boolean): void {
    const c = this.conn;
    if (!c) return;
    if (c.nextId > this.cfg.cap) {
      if (this.m('wrapIds')) c.nextId = 1;
      else if (!this.m('noCap')) return this.reset('counter');
    }
    const id = c.nextId++;
    const named = this.held && (!snapshot || this.m('debtHelloWithSeq'));
    const f: HelloF = {
      k: 'hello',
      o: this.origin,
      id,
      ...(named && this.held
        ? { inst: this.held.inst, seq: this.held.seq }
        : this.held && this.m('snapshotHelloNamesInstance')
          ? { inst: this.held.inst }
          : {}),
    };
    const bound = this.m('jitterPastBound') ? 20 * JITTER : JITTER;
    const wait = this.limit() + Math.floor(this.io.jitter() * bound);
    if (!this.m('markAfterSend')) c.out.set(id, { at: this.io.now(), wait });
    this.io.send(c.wire, f);
    if (this.m('markAfterSend') && this.conn === c)
      c.out.set(id, { at: this.io.now(), wait });
  }

  // min(timeoutMs * 2^n, maxTimeoutMs), n the consecutive timed-out hellos since the last answered one
  private limit(): number {
    const base = this.cfg.handshake?.timeoutMs ?? TIMEOUT;
    const cap = this.cfg.handshake?.maxTimeoutMs ?? MAX_TIMEOUT;
    const n = this.m('fixedLimit') ? 0 : this.timedOut;
    const limit = this.m('ignoreCap')
      ? base * 2 ** n
      : Math.min(base * 2 ** n, cap);
    return this.m('shortTimeout') ? Math.floor(limit / 3) : limit;
  }

  private ladder(answered: boolean): void {
    if (
      answered
        ? !this.m('noResetOnAnswer') && !this.m('resetOnOpen')
        : this.m('resetOnUnprompted')
    )
      this.timedOut = 0;
  }

  private raise(owe = true): void {
    const c = this.conn;
    if (owe && !(this.m('keepFirstMark') && this.owed))
      this.owed = c
        ? { no: c.no, id: c.nextId }
        : { no: this.connNo + 1, id: 1 };
    if (owe && this.m('growPerDebt')) this.timedOut++;
    if (owe && this.m('journalDebtMark'))
      this.io.store({ k: 'owed', ...this.owed } as unknown as Rec);
    if (!c || this.m('noFollowUp')) return;
    if (c.out.size === 0 || this.m('helloPerDebt')) this.hello(true);
    else if (this.m('retimeOnDebt'))
      for (const t of c.out.values()) t.at = this.io.now();
  }

  // at most one snapshot hello waits on a connection: an answer that leaves a debt open sends the next one
  private askAgain(c: CConn): void {
    if (this.conn === c && this.owed !== null && c.out.size === 0)
      this.hello(true);
  }

  private reset(why: Why): void {
    const c = this.conn;
    if (!c) return;
    this.conn = null;
    this.io.close(c.wire, why);
    this.report();
  }

  drop(): void {
    this.reset('drop');
  }

  // the relay closed the connection
  closed(wire: number): void {
    if (this.conn?.wire !== wire) return;
    this.conn = null;
    this.report();
  }

  tick(): void {
    const c = this.conn;
    if (!c || this.m('noTimeout')) return;
    for (const [id, t] of c.out) {
      if (this.m('firstHelloOnly') && id !== 1) continue;
      const waited = this.io.now() - t.at;
      if (this.m('lateTimeout') ? waited > t.wait : waited >= t.wait) {
        if (!this.m('growPerDebt')) this.timedOut++;
        return this.reset('timeout');
      }
    }
  }

  mint(): void {
    if (this.suspended && this.m('refuseWriteWhileSuspended')) return;
    const v = ++this.v;
    const key = keyOf(this.origin, v);
    if (this.suspended && this.m('writeAheadWhileSuspended'))
      this.tail.unshift({ key, v });
    else this.tail.push({ key, v });
    this.io.store({ k: 'write', v });
    this.io.out({ t: 'minted', key });
    this.flush();
    this.report();
  }

  private live(): boolean {
    if (this.m('liveIgnoresSuspension')) return !!this.conn?.welcomed;
    return !!this.conn?.welcomed && !this.suspended;
  }

  private flush(): void {
    const c = this.conn;
    const may = () =>
      this.live() || (this.m('flushWhileSuspended') && !!this.suspended);
    if (!c || !may()) return;
    for (const e of [...this.tail]) {
      const held = this.held;
      if (this.conn !== c || !held || !(may() || this.m('flushOnce'))) return;
      if (!this.tail.includes(e)) continue;
      if (e.blockedIn !== undefined && e.blockedIn === held.inst) return;
      if (e.sentOn === c.wire) continue;
      e.sentOn = c.wire;
      c.stamps.set(e.key, { inst: held.inst, index: held.index });
      this.io.out({ t: 'sent', key: e.key, wire: c.wire });
      this.io.send(c.wire, {
        k: 'env',
        o: this.origin,
        v: e.v,
        inst: held.inst,
      });
    }
  }

  receive(wire: number, f: Down): void {
    const c = this.conn;
    if (this.ended || !c) return;
    if (wire !== c.wire && !this.m('staleFrames')) {
      if (!this.m('applyLateRows') || f.k !== 'row') return;
    }
    if (f.k === 'welcome') this.welcome(c, f);
    else if (f.k === 'answer') this.answer(c, f);
    else if (f.k === 'row') {
      if (!this.suspended && this.held && f.inst === this.held.inst)
        this.held.seq = Math.max(this.held.seq, f.seq);
    } else if (f.k === 'direct') {
      if (this.live() || this.m('directsWhileSuspended'))
        this.io.out({ t: 'direct' });
      else c.heldDirects++;
    } else if (f.reason === 'displaced' || this.m('malformedResets')) {
      return this.reset('displaced');
    } else {
      this.ended = true;
      this.conn = null;
    }
    this.flush();
    this.report();
  }

  private welcome(c: CConn, f: WelcomeF): void {
    let id = f.id;
    const valid =
      id !== undefined &&
      (this.m('noValidate')
        ? typeof id === 'number'
        : validId(id) && c.out.has(id));
    if (id !== undefined && !valid) {
      if (this.m('invalidIdDropsWelcome')) return;
      id = undefined;
    }
    const answered = typeof id === 'number';
    if (answered) c.out.delete(id as number);
    const slack = this.m('offByOne') ? 1 : 0;
    const after = (mk: Mark | null): boolean =>
      mk !== null &&
      typeof id === 'number' &&
      (c.no > mk.no || id >= mk.id - slack);
    const clears =
      this.owed !== null &&
      (this.m('unpromptedClears')
        ? f.variant === 'snapshot'
        : this.m('anyAnswerClears')
          ? id !== undefined
          : after(this.owed));
    if (f.variant === 'snapshot') {
      if (
        this.suspended &&
        this.m('suspendUntilAnswer') &&
        !after(this.suspended)
      )
        return;
      this.install(c, f, clears, answered);
    } else if (
      (this.held && f.inst === this.held.inst && !this.suspended) ||
      this.m('adoptUnusable')
    ) {
      this.held = { inst: f.inst, seq: f.seq, index: f.index };
      this.ladder(answered);
      this.reportAcked(this.adopt(f));
      this.ackRows(f.rows);
      c.welcomed = true;
      this.releaseDirects(c);
    } else {
      if (!this.suspended) this.suspended = { no: c.no, id: c.nextId };
      if (this.m('journalSuspension'))
        this.io.store({ k: 'suspended', ...this.suspended } as unknown as Rec);
      if (this.m('applyUnusableRows')) this.ackRows(f.rows);
      this.raise(!this.m('unusableNoDebt'));
    }
    if (answered && !this.m('noAskAgain')) this.askAgain(c);
  }

  private install(
    c: CConn,
    f: WelcomeF,
    clears: boolean,
    answered: boolean,
  ): void {
    const late = this.m('clearAfterHooks');
    if (clears && !late) this.owed = null;
    this.ladder(answered);
    this.held = { inst: f.inst, seq: f.seq, index: f.index };
    const acked = this.adopt(f);
    this.suspended = null;
    c.welcomed = true;
    this.io.out({
      t: 'installed',
      inst: f.inst,
      empty: this.m('emptyBySeq') ? f.seq === 0 : f.empty,
    });
    this.reportAcked(acked);
    this.ackRows(f.rows);
    for (const e of this.tail)
      if (e.blockedIn !== f.inst) e.blockedIn = undefined;
    this.releaseDirects(c);
    if (this.io.hook()) this.mint();
    if (clears && late) this.owed = null;
  }

  private ackRows(rows: readonly string[]): void {
    const keys = new Set(rows);
    for (const e of [...this.tail])
      if (keys.has(e.key)) this.settle(e, 'acked');
  }

  private settle(e: Entry, t: 'acked' | 'judged'): void {
    const i = this.tail.indexOf(e);
    if (i < 0) return;
    this.tail.splice(i, 1);
    this.io.store({ k: t, v: e.v });
    this.io.out({ t, key: e.key });
  }

  private releaseDirects(c: CConn): void {
    if (!this.live()) return;
    for (; c.heldDirects > 0; c.heldDirects--) this.io.out({ t: 'direct' });
  }

  private answer(c: CConn, f: AnswerF): void {
    const e = this.tail.find((x) => x.key === f.key);
    if (f.reason === 'admitted' || f.reason === 'duplicate') {
      if (e) this.settle(e, 'acked');
      return;
    }
    if (f.reason === 'refused') {
      if (e) this.settle(e, 'judged');
      if (!this.m('refusalNoDebt')) this.raise();
      return;
    }
    const stamp = c.stamps.get(f.key);
    const older =
      !!this.held &&
      stamp !== undefined &&
      (this.m('olderByInstance')
        ? stamp.inst !== this.held.inst
        : stamp.index < this.held.index);
    if (e) {
      e.sentOn = undefined;
      if (!older) e.blockedIn = this.held?.inst;
      else if (this.m('stallOlderDrop') && this.held)
        e.blockedIn = this.held.inst;
    }
    if (this.m('generationNoDebt')) return;
    if (older ? this.m('olderDropDebt') : !this.m('heldDropNoDebt'))
      this.raise();
  }

  private ready(): boolean {
    return (
      !!this.conn?.welcomed &&
      !!this.held &&
      !this.suspended &&
      this.owed === null &&
      (this.tail.length === 0 || this.m('readyWithPending'))
    );
  }

  private report(): void {
    const r = this.ready();
    if (r === this.readyNow) return;
    this.readyNow = r;
    this.io.out({ t: 'ready', v: r });
  }
}

// THE WIRE AND THE ORACLE. The world runs the schedule, carries frames, crashes and reboots the client. Its
// oracle state (the `o*` fields) is built only from the schedule, the frames, the client's reports and the
// relay's stored records.
type HelloRec = {
  readonly serial: number;
  readonly wire: number;
  readonly boot: number;
  readonly id: unknown;
  readonly named: boolean;
  readonly ev: number;
  readonly time: number;
  // the oracle's limit for this hello and the count of consecutive timeouts it was computed from
  readonly limit: number;
  readonly rung: number;
  // the extra wait the world gave this hello, scaled by the oracle's copy of the bound
  readonly jitter: number;
};
// the world's own record of each frame it carries up; the relay sees only `f`
type Carried = { readonly f: Up; readonly rec?: HelloRec };
type Wire = {
  readonly id: number;
  readonly owner: number | null;
  readonly up: Carried[];
  readonly down: Down[];
  open: boolean;
};
// a welcome the relay owes a connection, in the order the rules reserve it, with the number of stored records
// at the moment its content is captured
type Snap = {
  readonly gen: Gen;
  readonly seq: number;
  readonly empty: boolean;
  readonly admitted: readonly string[];
  readonly history: readonly { readonly seq: number; readonly key?: string }[];
};
type Expect =
  | {
      readonly kind: 'answer';
      readonly h: HelloRec;
      readonly hello: HelloF;
      readonly room: Snap;
    }
  | { readonly kind: 'cut'; readonly room: Snap; readonly from?: number };

// the oracle's own copy of the room, driven by the schedule: the cuts and peers it runs, the fates it sets and
// the envelopes it carries to a connection the oracle holds seated, judged by the admission order the model
// assumes
class Room {
  seq = 0;
  empty = true;
  private readonly admitted: string[] = [];
  private readonly history: { readonly seq: number; readonly key?: string }[] =
    [];
  private refusals = new Map<string, Fate>();

  private readonly indexes = new Map<string, number>();

  constructor(public gen: Gen) {
    this.indexes.set(gen.inst, gen.index);
  }

  indexOf(inst: string): number {
    return this.indexes.get(inst) ?? -1;
  }

  envelope(key: string, inst: string, fate: () => Fate): void {
    if (inst !== this.gen.inst || this.admitted.includes(key)) return;
    if (this.refusals.has(key)) return;
    const f = fate();
    if (f !== 'admit') this.refusals.set(key, f);
    if (f === 'order') return;
    if (f === 'row') this.history.push({ seq: ++this.seq });
    else this.admit(key);
  }

  admit(key: string): void {
    this.admitted.push(key);
    this.empty = false;
    this.history.push({ seq: ++this.seq, key });
  }

  cut(p: Plan): void {
    const { lineage, index, replayBase } = this.gen;
    this.gen = {
      lineage,
      inst: p.inst,
      index: index + 1,
      replayBase: p.kind === 'replay' ? replayBase : index + 1,
    };
    this.indexes.set(p.inst, index + 1);
    this.refusals = new Map();
    this.history.push({ seq: ++this.seq });
  }

  snap(): Snap {
    return {
      gen: this.gen,
      seq: this.seq,
      empty: this.empty,
      admitted: [...this.admitted],
      history: [...this.history],
    };
  }
}

// the welcome the rules owe for an expected entry, from the room as it stood when its place was reserved
function owedWelcome(x: Expect, env: Env): Omit<WelcomeF, 'id'> {
  const r = x.room;
  const hello = x.kind === 'answer' ? x.hello : undefined;
  const from = x.kind === 'cut' ? x.from : undefined;
  let variant: Variant = from === undefined ? 'snapshot' : 'delta';
  if (
    hello?.seq !== undefined &&
    (env.deltaBySeqOnly || hello.inst === r.gen.inst)
  )
    variant =
      hello.seq === r.seq
        ? 'up-to-date'
        : hello.seq < r.seq
          ? 'delta'
          : variant;
  const since = hello?.seq ?? from ?? 0;
  const rows =
    variant === 'snapshot'
      ? [...r.admitted]
      : variant === 'delta'
        ? r.history.flatMap((h) =>
            h.seq > since && h.key !== undefined ? [h.key] : [],
          )
        : [];
  return { k: 'welcome', ...r.gen, variant, seq: r.seq, empty: r.empty, rows };
}
const WELCOME_FIELDS = [
  'k',
  'lineage',
  'inst',
  'index',
  'replayBase',
  'variant',
  'seq',
  'empty',
  'rows',
] as const;
function idKind(id: unknown, max: number): string {
  if (id === undefined) return 'missing';
  if (typeof id !== 'number') return 'wrong type';
  if (Number.isNaN(id)) return 'NaN';
  if (!Number.isFinite(id)) return 'infinite';
  if (!Number.isInteger(id)) return 'fractional';
  if (id === 0) return 'zero';
  if (id < 0) return 'negative';
  if (!Number.isSafeInteger(id)) return 'unsafe';
  return id === max ? 'repeated' : id < max ? 'lower' : 'valid';
}
const ID_KINDS = [
  'missing',
  'wrong type',
  'NaN',
  'infinite',
  'fractional',
  'zero',
  'negative',
  'unsafe',
  'repeated',
  'lower',
] as const;
// the oracle's own copies of what it must not share with the client and the relay
const LIMIT_MS = 15_000;
const CAP_MS = 120_000;
const JITTER_MS = 100;
const tokenOf = (o: string, v: number): string => o + '@' + String(v);
const isFreshId = (id: unknown, max: number): id is number =>
  idKind(id, max) === 'valid';
const generationOn = (f: WelcomeF): Gen => ({
  lineage: f.lineage,
  inst: f.inst,
  index: f.index,
  replayBase: f.replayBase,
});
const kindOf = (seed: number, n: number): Plan['kind'] =>
  fateOf(seed ^ 0x2f6b, `cut${n}`) === 'admit' ? 'replay' : 'discard';
const ORIGIN = 'A';

class World {
  readonly ids = new Ids();
  readonly relay: Relay;
  private readonly room: Room;
  private cuts = 0;
  client: Client;
  boot = 1;
  time = 0;
  readonly wires = new Map<number, Wire>();
  readonly broken = new Map<string, string>();
  readonly reached = new Set<string>();
  readonly outs: { readonly boot: number; readonly e: Out }[] = [];
  readonly emitted: { readonly wire: number; readonly f: Down }[] = [];
  readonly delivered: { readonly wire: number; readonly f: Down }[] = [];
  readonly sentUp: Up[] = [];
  readonly hellos: HelloRec[] = [];
  hookPlan: boolean[] = [];
  readonly fates = new Map<string, Fate>();
  hookRate = 0.3;
  jitterPlan: number[] = [];
  private readonly jitterRng: () => number;
  private oTimedOut = 0;
  private oJitter = 0;
  private serials = 0;
  private sends = 0;
  private wireIds = 0;
  private hookOpen = false;
  private sendingHello = 0;
  private sendingEnv = 0;
  points = 0;
  crashPoint: number | null = null;
  private inTask = 0;
  private inSettle = 0;
  private depth = 0;
  private readonly hookRng: () => number;
  private readonly minted: number[] = [];
  readonly stored: {
    readonly r: Rec;
    durable: boolean;
    readonly needs?: readonly number[];
  }[] = [];
  private oDelivering: WelcomeF | null = null;
  private oAdopted: Gen | null = null;
  private oAdopting: Gen | null = null;

  private ev = 0;
  private oWire: number | null = null;
  private oHeld: string | null = null;
  private oHeldIndex = -1;
  private oSuspendedAt: number | null = null;
  private oOwedAt: number | null = null;
  private oReady = false;
  private oExpect: { readonly empty: boolean } | null = null;
  private readonly oSeats = new Map<string, number>();
  private readonly oMaxId = new Map<number, number>();
  private oBootHellos = 0;
  private readonly oDisplaced = new Set<number>();
  private readonly oSeatAt = new Map<number, number>();
  private readonly oKeys = new Map<number, Map<string, number>>();
  private readonly oOwes = new Map<number, Expect[]>();
  private readonly oStale = new Map<number, Expect[]>();
  private readonly oMatched = new Map<Down, Expect>();
  private readonly oAnswered = new Set<number>();
  private readonly oAsking = new Map<number, Set<number>>();
  private oPending = new Set<string>();
  private readonly oStamp = new Map<string, string>();
  private oSentOn = new Map<string, number>();
  private oWaiting = new Map<string, string>();
  private oSeqSeen = new Map<string, number>();
  private readonly oFirstSent = new Map<
    number,
    { max: number; readonly keys: Set<string> }
  >();
  private oDirectsIn = 0;
  private oDirectsOut = 0;
  private readonly oFirstHello = new Map<number, number>();
  private readonly oLastId = new Map<number, number>();
  private readonly oFirstWelcome = new Set<number>();
  private readonly oAnsweredFirst = new Set<number>();
  private readonly oNeverJoined = new Set<number>();
  private readonly oAdmitted = new Map<string, Set<string>>();
  private oScanned = 0;

  constructor(
    readonly cfg: Cfg,
    readonly seed = 1,
  ) {
    this.hookRng = rngOf(seed * 31 + 7);
    this.jitterRng = rngOf(seed * 131 + 3);
    const gen: Gen = {
      lineage: this.ids.next('L'),
      inst: this.ids.next('i'),
      index: 0,
      replayBase: 0,
    };
    this.room = new Room(gen);
    this.relay = new Relay(cfg, gen, {
      emit: (conn, f) => this.emit(conn, f),
      fate: (key) => this.fate(key),
      closed: (conn) => this.relayClosed(conn),
    });
    this.client = this.spawn([]);
  }

  fate(key: string): Fate {
    return this.fates.get(key) ?? fateOf(this.seed, key);
  }

  // the extra wait for one hello, as a fraction of the client's bound, chosen by the schedule
  private jitter(): number {
    this.oJitter = this.drawJitter();
    return this.oJitter;
  }

  private drawJitter(): number {
    const planned = this.jitterPlan.shift();
    if (planned !== undefined) return planned;
    if (!this.cfg.jitter) return 0;
    const r = this.jitterRng();
    return r < 0.3 ? 0 : r < 0.6 ? 1 : this.jitterRng();
  }

  // the oracle's own statement of the one-ladder rule, from the configuration and its own count
  private limitOf(rung: number): number {
    const base = this.cfg.handshake?.timeoutMs ?? LIMIT_MS;
    const cap = this.cfg.handshake?.maxTimeoutMs ?? CAP_MS;
    let limit = base;
    for (let i = 0; i < rung && limit < cap; i++) limit *= 2;
    return limit < cap ? limit : cap;
  }

  fail(law: string, why: string): void {
    if (!this.broken.has(law)) this.broken.set(law, why);
  }

  private spawn(journal: readonly Rec[]): Client {
    const n = this.boot;
    const alive = () => n === this.boot;
    return new Client(
      this.cfg,
      {
        open: () => (alive() ? this.openWire(n) : -1),
        close: (wire, why) => alive() && this.clientClosed(wire, why),
        send: (wire, f) => alive() && this.send(wire, f, n),
        now: () => this.time,
        jitter: () => this.jitter(),
        out: (e) => alive() && this.out(e),
        store: (r) => alive() && this.store(r),
        group: (rs) => alive() && this.group(rs),
        hook: () => {
          const h = this.hookPlan.length
            ? (this.hookPlan.shift() as boolean)
            : this.hookRng() < this.hookRate;
          if (h) this.hookOpen = true;
          return h;
        },
      },
      ORIGIN,
      journal,
    );
  }

  private openWire(owner: number | null): number {
    const id = ++this.wireIds;
    this.wires.set(id, { id, owner, up: [], down: [], open: true });
    this.relay.connect(id);
    if (owner !== null) {
      this.ev++;
      this.oWire = id;
      this.oDirectsIn = this.oDirectsOut = 0;
    }
    return id;
  }

  private clientClosed(wire: number, why: Why): void {
    const w = this.wires.get(wire);
    if (!w) return;
    this.ev++;
    w.open = false;
    w.up.length = 0;
    if (!this.cfg.lateFrames) w.down.length = 0;
    this.relay.close(wire);
    if (this.oWire === wire) this.oWire = null;
    if (why === 'displaced') this.reached.add('toldDisplaced');
    if (why === 'counter') {
      this.reached.add('counterAtLimit');
      if (this.oLastId.get(wire) !== this.cfg.cap)
        this.fail(
          'ids',
          `closed for the counter at id ${this.oLastId.get(wire)}`,
        );
    }
    if (why === 'timeout') {
      this.reached.add('timeout');
      const waiting = this.hellos.filter(
        (h) => h.wire === wire && !this.oAnswered.has(h.serial),
      );
      const due = waiting.find((h) => this.time - h.time >= h.limit);
      if (!due)
        this.fail(
          'timeout',
          `closed at ${this.time} before its hello's limit: ${waiting.map((h) => `hello ${String(h.id)} waited ${this.time - h.time} ms of ${h.limit}`).join(', ') || 'no hello waiting'}`,
        );
      else {
        const base = this.limitOf(0);
        if (due.limit > base) this.reached.add('timeoutGrown');
        if (due.limit < base * 2 ** due.rung) this.reached.add('timeoutCapped');
      }
      this.oTimedOut++;
      if (this.relay.queue.some((q) => q.conn === wire) || w.down.length)
        this.reached.add('timeoutWithAnswerInFlight');
    }
  }

  // a place where a real runtime can be interrupted: before every relay step, every frame a client task sends
  // and every journal write. A sweep crashes the client at one of them
  private point(): boolean {
    if (this.points++ !== this.crashPoint) return false;
    if (this.inTask) this.reached.add('crashInsideTask');
    if (this.inSettle) this.reached.add('crashInsideSettle');
    this.crash();
    return true;
  }

  private send(wire: number, f: HelloF | EnvF, boot: number): void {
    const w = this.wires.get(wire);
    if (!w?.open || this.point()) return;
    if (f.k === 'hello' && typeof f.id === 'number' && f.id > 200)
      return this.fail('debtEnds', 'a hello storm on one connection');
    this.ev++;
    this.sends++;
    this.sentUp.push(f);
    const rec = f.k === 'hello' ? this.onHello(wire, f, boot) : undefined;
    if (f.k === 'env') {
      this.onEnvelope(wire, f);
      this.oStamp.set(`${wire}|${tokenOf(f.o, f.v)}`, f.inst);
    }
    w.up.push({ f, ...(rec ? { rec } : {}) });
    if (!this.cfg.sync) return;
    if (this.depth > 200)
      return this.fail('debtEnds', 'a hello storm on a synchronous transport');
    this.depth++;
    if (f.k === 'hello') this.sendingHello++;
    else this.sendingEnv++;
    while (w.up.length && this.relay.conns.get(wire)?.open)
      this.consume(wire, false);
    this.drain();
    while (w.down.length) this.deliver(wire);
    if (f.k === 'hello') this.sendingHello--;
    else this.sendingEnv--;
    this.depth--;
  }

  private emit(conn: number, f: Down): void {
    const w = this.wires.get(conn);
    if (!w) return;
    this.emitted.push({ wire: conn, f });
    this.onEmit(conn, f);
    w.down.push(f);
  }

  // the relay consumes the next frame buffered on a connection
  consume(wire: number, cb: boolean): void {
    this.point();
    const w = this.wires.get(wire);
    const item = w?.up.shift();
    if (!w || !item) return;
    if (!this.relay.conns.get(wire)?.open) {
      w.up.length = 0;
      return;
    }
    const f = item.f;
    const stored = this.relay.stored.length;
    const emitted = this.emitted.length;
    const seated = f.k === 'env' && this.seatedWire(f.o) === wire;
    const plan = cb ? this.plan() : null;
    const valid = f.k === 'hello' && this.validOn(wire, f.id);
    const ousted =
      f.k === 'hello' && item.rec
        ? this.onConsumeHello(wire, item.rec, f, plan)
        : undefined;
    if (f.k === 'env' && seated) {
      this.room.envelope(tokenOf(f.o, f.v), f.inst, () =>
        this.fate(tokenOf(f.o, f.v)),
      );
      const keys = this.oKeys.get(wire) as Map<string, number>;
      const key = tokenOf(f.o, f.v);
      keys.set(key, (keys.get(key) ?? 0) + 1);
      const again = [...this.oAdmitted.values()].some((s) => s.has(key));
      if (again && (w.owner ?? this.boot) < this.boot)
        this.reached.add('retakenDuplicate');
    }
    this.relay.process(wire, f, plan);
    const added = this.relay.stored.slice(stored);
    const rejected = (to: number, reason: string) =>
      this.emitted
        .slice(emitted)
        .some(
          (e) => e.wire === to && e.f.k === 'reject' && e.f.reason === reason,
        );
    if (ousted !== undefined && !rejected(ousted, 'displaced'))
      this.fail(
        'told',
        `connection ${ousted} was displaced and not told at once`,
      );
    if (f.k === 'hello') {
      const caused = this.emitted.slice(emitted);
      if (!valid && (caused.length !== 1 || !rejected(wire, 'malformed')))
        this.fail(
          'malformed',
          `hello with id ${String(f.id)} from ${f.o} caused ${JSON.stringify(caused)}, not one malformed reject`,
        );
      if (plan && valid) this.reached.add('callbackCut');
    } else if (!seated) {
      this.reached.add('displacedEnvelope');
      if (added.some((r) => r.k === 'admit'))
        this.fail(
          'displaced',
          `${tokenOf(f.o, f.v)} from a displaced connection was admitted`,
        );
    }
    this.scan();
  }

  deliver(wire: number): void {
    if (this.point()) return;
    const w = this.wires.get(wire);
    const f = w?.down.shift();
    if (!w || !f) return;
    if (w.owner !== this.boot || (!w.open && !this.cfg.lateFrames)) return;
    this.ev++;
    this.delivered.push({ wire, f });
    const late = this.oWire !== wire;
    if (late) {
      this.reached.add('lateFrame');
      if (this.oWire !== null) this.reached.add('lateFrameWhileConnected');
      if (f.k === 'row' && f.seq > (this.oSeqSeen.get(f.inst) ?? -1))
        this.reached.add('lateRowAhead');
    } else this.onDeliver(wire, f);
    const [outs, sends] = [this.outs.length, this.sends];
    const delivering = this.oDelivering;
    this.oDelivering = f.k === 'welcome' ? f : null;
    this.task(() => this.client.receive(wire, f));
    this.oDelivering = delivering;
    if (late && (this.outs.length > outs || this.sends > sends))
      this.fail(
        'stale',
        `a ${f.k} of closed connection ${wire} made the client report or send`,
      );
    if (this.oExpect) {
      this.fail(
        'installs',
        `a snapshot of ${(f as WelcomeF).inst} that installs was not installed`,
      );
      this.oExpect = null;
    }
    this.hookOpen = false;
    this.oAdopting = null;
    if (this.inTask === 0) this.checkHeld();
    this.checkAsking();
  }

  // a live client holds nothing back: every direct delivered is reported, and every pending write is sent on
  // the connection, up to the first one that waits for an install
  private checkHeld(): void {
    const wire = this.oWire;
    if (this.depth > 0 || wire === null || this.oHeld === null) return;
    if (!this.oAnsweredFirst.has(wire) || this.oSuspendedAt !== null) return;
    if (this.oDirectsOut !== this.oDirectsIn)
      this.fail(
        'held',
        `a live client reported ${this.oDirectsOut} of ${this.oDirectsIn} directs`,
      );
    const order = [...this.oPending].sort(
      (a, b) => Number(a.split('@')[1]) - Number(b.split('@')[1]),
    );
    for (const k of order) {
      if (this.oWaiting.has(k)) return;
      if (this.oSentOn.get(k) !== wire)
        return this.fail('held', `a live client holds back ${k}`);
    }
  }

  private out(e: Out): void {
    this.outs.push({ boot: this.boot, e });
    this.onOut(e);
  }

  private task(run: () => void): void {
    this.inTask++;
    run();
    this.inTask--;
  }

  mint(): void {
    const [before, boot] = [this.minted.length, this.boot];
    this.task(() => this.client.mint());
    if (this.boot === boot && this.minted.length === before)
      this.fail('records', 'a local write was not recorded in the tail');
    this.checkHeld();
    this.checkAsking();
  }

  open(): void {
    this.task(() => this.client.open());
    this.checkAsking();
  }

  drop(): void {
    this.task(() => this.client.drop());
  }

  persist(n = Infinity): void {
    this.point();
    this.relay.persist(n);
  }

  release(): boolean {
    this.point();
    return this.relay.release();
  }

  drain(): void {
    this.inSettle++;
    while (this.release());
    this.inSettle--;
  }

  private plan(kind?: Plan['kind']): Plan {
    const n = ++this.cuts;
    return { inst: this.ids.next('i'), kind: kind ?? kindOf(this.seed, n) };
  }

  cut(kind?: Plan['kind']): void {
    const p = this.plan(kind);
    this.relay.cut(p);
    this.room.cut(p);
    this.owesCut();
    this.scan();
  }

  peer(): void {
    const key = `P@${++this.serials}`;
    this.relay.peer(key);
    this.room.admit(key);
    this.scan();
  }

  direct(): void {
    this.relay.direct();
  }

  tick(ms: number): void {
    this.time += ms;
    this.task(() => this.client.tick());
    this.checkTimers();
    this.checkAsking();
  }

  journal(): void {
    for (const x of this.stored) x.durable = true;
  }

  // a write, an adopted generation and an install's group are durable at once; any other ack or judgment
  // after a later journal step
  private store(r: Rec): void {
    if (this.point()) return;
    this.keep(r, r.k === 'write' || r.k === 'adopted');
  }

  private group(rs: readonly Rec[]): void {
    if (this.point()) return;
    for (const r of rs) this.keep(r, true);
  }

  private keep(r: Rec, durable: boolean): void {
    const keys = Object.keys(r).sort().join(',');
    const shape =
      r.k === 'adopted'
        ? 'index,inst,k,lineage,replayBase'
        : r.k === 'write' || r.k === 'acked' || r.k === 'judged'
          ? 'k,v'
          : null;
    if (keys !== shape)
      this.fail(
        'stored',
        `the journal stored ${JSON.stringify(r)}, which is not one of its records`,
      );
    const needs = r.k === 'adopted' ? { needs: this.receipts() } : {};
    this.stored.push({ r, durable, ...needs });
  }

  // the client's pending writes that the welcome being delivered names as receipts
  private receipts(): number[] {
    const f = this.oDelivering;
    return (f?.rows ?? [])
      .filter((k) => this.oPending.has(k))
      .map((k) => Number(k.split('@')[1]));
  }

  relayClose(): void {
    this.point();
    const id = this.relay.finishClosing();
    if (id === null) return;
    const w = this.wires.get(id);
    if (!w) return;
    if (w.open && !this.oDisplaced.has(id))
      this.fail(
        'told',
        `the relay closed connection ${id}, which holds its seat`,
      );
    w.up.length = 0;
    if (!this.cfg.lateFrames) w.down.length = 0;
    if (!w.open) return;
    w.open = false;
    if (w.owner === this.boot) {
      this.ev++;
      if (this.oWire === id) this.oWire = null;
      this.client.closed(id);
    }
  }

  private clientWire(): number | undefined {
    for (const w of this.wires.values())
      if (w.owner === this.boot && w.open) return w.id;
    return undefined;
  }

  processClient(): void {
    const id = this.clientWire();
    if (id !== undefined) this.consume(id, false);
  }

  deliverClient(): void {
    const id = this.clientWire();
    if (id !== undefined) this.deliver(id);
  }

  refuseNext(): void {
    this.fates.set(tokenOf(ORIGIN, Math.max(0, ...this.minted) + 1), 'order');
  }

  processZombie(): void {
    for (const w of this.wires.values())
      if (w.owner !== null && w.owner < this.boot && w.up.length)
        return this.consume(w.id, false);
  }

  zombieDies(): void {
    for (const w of this.wires.values())
      if (w.open && w.owner !== null && w.owner < this.boot) {
        w.open = false;
        w.up.length = 0;
        this.relay.close(w.id);
      }
  }

  // another connection, of the client's origin or of a stranger's, that buffers hellos with these ids
  stranger(o: string, ids: readonly unknown[]): number {
    const wire = this.openWire(null);
    for (const id of ids) {
      const f: Up = { k: 'hello', o, ...(id !== undefined ? { id } : {}) };
      const rec: HelloRec = {
        serial: ++this.serials,
        wire,
        boot: 0,
        id,
        named: false,
        ev: this.ev,
        time: this.time,
        limit: Infinity,
        rung: 0,
        jitter: 0,
      };
      this.hellos.push(rec);
      if (!this.oFirstHello.has(wire)) this.oFirstHello.set(wire, rec.serial);
      (this.wires.get(wire) as Wire).up.push({ f, rec });
    }
    return wire;
  }

  processStranger(): void {
    const ws = [...this.wires.values()].filter(
      (w) => w.owner === null && w.up.length,
    );
    const w = ws.at(-1);
    if (w) this.consume(w.id, false);
  }

  // the relay closed a connection on its own (after a malformed hello)
  private relayClosed(id: number): void {
    const w = this.wires.get(id);
    if (!w?.open) return;
    w.open = false;
    w.up.length = 0;
    if (!this.cfg.lateFrames) w.down.length = 0;
    if (w.owner !== this.boot) return;
    this.ev++;
    if (this.oWire === id) this.oWire = null;
    this.client.closed(id);
  }

  crash(): void {
    if (this.oSuspendedAt !== null) this.reached.add('crashWhileSuspended');
    if (this.oOwedAt !== null) this.reached.add('crashWhileOwed');
    if (this.oTimedOut > 0) this.reached.add('timeoutResetByReboot');
    this.oTimedOut = 0;
    const open = [...this.wires.values()].find(
      (w) => w.owner === this.boot && w.open,
    );
    if (open?.up.length) this.reached.add('crashWithBufferedFrame');
    const kept = this.stored.filter((x) => x.durable);
    const settled = new Set(
      kept.flatMap((x) =>
        x.r.k === 'acked' || x.r.k === 'judged' ? [x.r.v] : [],
      ),
    );
    const acked = new Set(
      kept.flatMap((x) => (x.r.k === 'acked' ? [x.r.v] : [])),
    );
    for (const x of kept)
      for (const v of x.needs ?? [])
        if (!acked.has(v))
          this.fail(
            'group',
            `the crash left adopted ${(x.r as Gen).inst} stored without the ack of ${tokenOf(ORIGIN, v)} its welcome named`,
          );
    const tail = this.minted.filter((v) => !settled.has(v));
    this.boot++;
    this.ev++;
    this.oWire = null;
    this.oHeld = null;
    this.oSuspendedAt = null;
    this.oReady = false;
    this.oBootHellos = 0;
    this.oPending = new Set(tail.map((v) => tokenOf(ORIGIN, v)));
    this.oSentOn = new Map();
    this.oWaiting = new Map();
    this.oSeqSeen = new Map();
    this.stored.splice(0, this.stored.length, ...kept);
    this.client = this.spawn(
      JSON.parse(JSON.stringify(kept.map((x) => x.r))) as Rec[],
    );
    this.oAdopting = null;
    this.oExpect = null;
    this.hookOpen = false;
  }

  private onHello(wire: number, f: HelloF, boot: number): HelloRec {
    const named = f.seq !== undefined || f.inst !== undefined;
    if ((f.seq === undefined) !== (f.inst === undefined))
      this.fail(
        'asks',
        `a hello names ${f.seq === undefined ? `instance ${f.inst} and no sequence` : `sequence ${f.seq} and no instance`}`,
      );
    const rec: HelloRec = {
      serial: ++this.serials,
      wire,
      boot,
      id: f.id,
      named,
      ev: this.ev,
      time: this.time,
      limit: this.limitOf(this.oTimedOut),
      rung: this.oTimedOut,
      jitter: Math.floor(this.oJitter * JITTER_MS),
    };
    if (!this.oFirstHello.has(wire)) this.oFirstHello.set(wire, rec.serial);
    else if (this.oOwedAt === null)
      this.fail(
        'followUp',
        `hello ${String(f.id)} on connection ${wire} follows no open debt`,
      );
    if (!named && this.asking(wire))
      this.fail(
        'oneAsk',
        `hello ${String(f.id)} asks for a snapshot while another one is unanswered on connection ${wire}`,
      );
    this.hellos.push(rec);
    if (!named) this.askingOn(wire).add(rec.serial);
    const last = this.oLastId.get(wire) ?? 0;
    if (!isFreshId(f.id, last) || f.id > this.cfg.cap)
      this.fail(
        'ids',
        `hello id ${String(f.id)} after ${last} on one connection`,
      );
    if (isFreshId(f.id, 0)) this.oLastId.set(wire, f.id);
    const owes =
      this.oOwedAt !== null ||
      this.oHeld === null ||
      this.oSuspendedAt !== null;
    if (named && f.inst !== undefined && f.seq !== undefined) {
      const seen = this.oSeqSeen.get(f.inst);
      if (seen === undefined || f.seq > seen)
        this.fail(
          'stale',
          `a hello names sequence ${f.seq} of ${f.inst}; the client received at most ${seen} on its open connections`,
        );
    }
    if (named && owes)
      this.fail(
        'asks',
        `a hello named state (instance ${f.inst}, sequence ${f.seq}) while a snapshot is owed`,
      );
    if (boot > 1 && this.oBootHellos === 0 && named)
      this.fail(
        'rebootAsks',
        'the first hello after a reboot named a sequence',
      );
    this.oBootHellos++;
    return rec;
  }

  private onEnvelope(wire: number, f: EnvF): void {
    const sent = this.oFirstSent.get(wire) ?? { max: 0, keys: new Set() };
    this.oFirstSent.set(wire, sent);
    const key = tokenOf(f.o, f.v);
    if (!sent.keys.has(key)) {
      if (f.v < sent.max)
        this.fail(
          'records',
          `${key} was first sent after a later write on connection ${wire}`,
        );
      sent.keys.add(key);
      sent.max = Math.max(sent.max, f.v);
    }
    if (this.oSuspendedAt !== null)
      this.fail('suspended', 'an envelope left a suspended client');
    if (!this.oAnsweredFirst.has(wire))
      this.fail(
        'firstWelcome',
        'an envelope left before the answer to the first hello',
      );
  }

  private seatedWire(o: string = ORIGIN): number | undefined {
    const s = this.oSeats.get(o);
    return s !== undefined && this.wires.get(s)?.open && !this.oDisplaced.has(s)
      ? s
      : undefined;
  }

  private validOn(wire: number, id: unknown): boolean {
    return isFreshId(id, this.oMaxId.get(wire) ?? 0);
  }

  private stale(wire: number): void {
    const owes = this.oOwes.get(wire) ?? [];
    this.oStale.set(wire, [...(this.oStale.get(wire) ?? []), ...owes]);
    this.oOwes.set(wire, []);
  }

  private owe(wire: number, x: Expect): void {
    this.oOwes.set(wire, [...(this.oOwes.get(wire) ?? []), x]);
  }

  private owesCut(): void {
    const room = this.room.snap();
    const from = this.cfg.cutDelta ? { from: room.seq - 1 } : {};
    for (const o of this.oSeats.keys()) {
      const s = this.seatedWire(o);
      if (s !== undefined) this.owe(s, { kind: 'cut', room, ...from });
    }
  }

  // returns the connection this hello displaces
  private onConsumeHello(
    wire: number,
    h: HelloRec,
    hello: HelloF,
    cb: Plan | null,
  ): number | undefined {
    const o = hello.o;
    if (!this.validOn(wire, h.id)) {
      this.reached.add('malformedHello');
      const holder = this.seatedWire(o);
      const kind = idKind(h.id, this.oMaxId.get(wire) ?? 0);
      if (o !== ORIGIN) this.reached.add(`malformed ${kind} from a stranger`);
      else if (holder !== undefined && holder !== wire)
        this.reached.add(`malformed ${kind} from the seated origin`);
      if (!this.oSeatAt.has(wire)) this.oNeverJoined.add(wire);
      return undefined;
    }
    this.oMaxId.set(wire, h.id as number);
    if (this.oDisplaced.has(wire)) this.reached.add('retake');
    const at = this.room.seq;
    let prev: number | undefined;
    if (this.seatedWire(o) !== wire) {
      prev = this.seatedWire(o);
      if (prev !== undefined) {
        this.oDisplaced.add(prev);
        this.stale(prev);
        this.reached.add('displacement');
        if (this.wires.get(prev)?.up.length)
          this.reached.add('displacedWithBufferedFrame');
      }
      this.oSeats.set(o, wire);
      this.oDisplaced.delete(wire);
      this.stale(wire);
      this.oSeatAt.set(wire, at);
      this.oKeys.set(wire, new Map());
    }
    const x: Expect = { kind: 'answer', h, hello, room: this.room.snap() };
    const owes = this.oOwes.get(wire) ?? [];
    const queued = owes.findIndex((y) => y.kind === 'answer');
    if (queued >= 0) {
      owes[queued] = x;
      this.reached.add('answerReplaced');
    } else this.owe(wire, x);
    if (cb) {
      this.reached.add('callbackRan');
      this.room.cut(cb);
      this.owesCut();
    }
    return prev;
  }

  private fits(x: Expect, f: WelcomeF): boolean {
    return (
      f.id === (x.kind === 'answer' ? x.h.id : undefined) &&
      f.index === x.room.gen.index &&
      f.seq === x.room.seq
    );
  }

  // which owed welcome this one is: the next one owed, unless it is one owed before the seat was lost
  private match(conn: number, f: WelcomeF): Expect | undefined {
    const owes = this.oOwes.get(conn) ?? [];
    if (owes[0] && this.fits(owes[0], f)) return owes.shift();
    const stale = this.oStale.get(conn) ?? [];
    const i = stale.findIndex((x) => this.fits(x, f));
    if (i >= 0) {
      this.fail(
        'displaced',
        `a welcome owed before connection ${conn} took its seat reached it`,
      );
      return stale.splice(i, 1)[0];
    }
    return owes.shift();
  }

  private onWelcome(conn: number, f: WelcomeF): void {
    const x = this.match(conn, f);
    if (!x)
      return this.fail('echo', `connection ${conn} got a welcome nobody owed`);
    this.oMatched.set(f, x);
    const h = x.kind === 'answer' ? x.h : undefined;
    if (x.kind === 'cut' && f.variant !== 'snapshot')
      this.fail(
        'unpromptedSnapshot',
        `an unprompted welcome to ${conn} is a ${f.variant}`,
      );
    const owed = owedWelcome(x, this.cfg);
    const off = WELCOME_FIELDS.filter(
      (k) => JSON.stringify(f[k]) !== JSON.stringify(owed[k]),
    );
    if (off.length)
      this.fail(
        'capture',
        `a welcome to ${conn} differs from the room at its reservation in ${off.map((k) => `${k} ${JSON.stringify(f[k])} (owed ${JSON.stringify(owed[k])})`).join(', ')}`,
      );
    if (f.id !== h?.id)
      this.fail('echo', `welcome to ${conn} carries id ${String(f.id)}`);
    if (f.empty !== x.room.empty)
      this.fail(
        'empty',
        `a welcome says empty ${f.empty}; the lineage had admissions: ${!x.room.empty}`,
      );
    if (h && !h.named && f.variant !== 'snapshot')
      this.fail(
        'asks',
        `a hello asking for a snapshot was answered ${f.variant}`,
      );
    if (!this.oFirstWelcome.has(conn)) {
      this.oFirstWelcome.add(conn);
      if (h?.wire !== conn || f.id !== h.id)
        this.fail(
          'firstWelcome',
          `the first welcome connection ${conn} receives answers no hello of that connection`,
        );
    }
  }

  private onEmit(conn: number, f: Down): void {
    if (f.k === 'reject') {
      if (f.reason === 'displaced' && !this.oDisplaced.has(conn))
        this.fail('told', `connection ${conn} holds its seat and was rejected`);
      return;
    }
    if (this.oNeverJoined.has(conn))
      return this.fail(
        'malformed',
        `a ${f.k} reached a connection whose only hello was malformed`,
      );
    if (this.oDisplaced.has(conn))
      return this.fail(
        'displaced',
        `a ${f.k} reached displaced connection ${conn}`,
      );
    const since = this.oSeatAt.get(conn);
    if (since === undefined)
      return this.fail('displaced', `a ${f.k} reached unseated ${conn}`);
    if (f.k === 'welcome') return this.onWelcome(conn, f);
    if (f.k === 'row' && f.seq <= since)
      this.fail(
        'displaced',
        `a row admitted before connection ${conn} took its seat reached it`,
      );
    if (f.k === 'answer') {
      const keys = this.oKeys.get(conn) as Map<string, number>;
      const n = keys.get(f.key) ?? 0;
      if (n === 0)
        this.fail(
          'displaced',
          `${conn} got an answer for ${f.key}, which it did not send while seated`,
        );
      else keys.set(f.key, n - 1);
    }
  }

  private onDeliver(wire: number, f: Down): void {
    if (f.k === 'welcome' || f.k === 'row')
      this.oSeqSeen.set(
        f.inst,
        Math.max(this.oSeqSeen.get(f.inst) ?? -1, f.seq),
      );
    if (f.k === 'answer') {
      const stamp = this.oStamp.get(`${wire}|${f.key}`);
      const older =
        f.reason === 'generation' &&
        this.oHeld !== null &&
        stamp !== undefined &&
        this.room.indexOf(stamp) < this.oHeldIndex;
      if (older) this.reached.add('olderDrop');
      if (f.reason === 'refused' || (f.reason === 'generation' && !older)) {
        this.oweDebt(wire);
        this.reached.add(
          f.reason === 'generation'
            ? 'generationDrop'
            : this.fate(f.key) === 'row'
              ? 'refusedWithRow'
              : 'refusedAtOnce',
        );
        if (this.hookOpen) this.reached.add('debtInCallback');
      }
      if (f.reason === 'generation' && this.oPending.has(f.key)) {
        this.oSentOn.delete(f.key);
        if (!older && this.oHeld !== null) this.oWaiting.set(f.key, this.oHeld);
      }
      return;
    }
    if (f.k === 'direct') {
      this.oDirectsIn++;
      if (!this.oAnsweredFirst.has(wire) || this.oSuspendedAt !== null)
        this.reached.add('directHeld');
      return;
    }
    if (f.k !== 'welcome') return;
    const x = this.oMatched.get(f);
    const h = x?.kind === 'answer' ? x.h : undefined;
    const answer =
      !!h && h.wire === wire && h.boot === this.boot && f.id === h.id
        ? h
        : undefined;
    const wasLive = this.oAnsweredFirst.has(wire);
    if (answer) {
      this.oAnswered.add(answer.serial);
      this.askingOn(wire).delete(answer.serial);
      this.oAnsweredFirst.add(wire);
      if (this.sendingHello) this.reached.add('answerInsideSend');
    } else if (f.id !== undefined) {
      this.reached.add('invalidIdIgnored');
    }
    if (f.empty && f.seq > 0) this.reached.add('emptyAboveSequenceZero');
    const installs =
      f.variant === 'snapshot' ||
      (this.oHeld === f.inst && this.oSuspendedAt === null);
    if (installs && this.oTimedOut > 0)
      this.reached.add(
        answer ? 'timeoutResetByAnswer' : 'unpromptedAfterTimeout',
      );
    if (installs && answer) this.oTimedOut = 0;
    if (f.variant === 'snapshot') {
      this.oAdopting = generationOn(f);
      if (this.oSuspendedAt !== null && this.oOwedAt !== null && !answer)
        this.reached.add('unpromptedEndsSuspension');
      if (this.oOwedAt !== null) {
        if (answer && answer.ev > this.oOwedAt) {
          this.oOwedAt = null;
          this.reached.add('clearedByAnswer');
        } else
          this.reached.add(
            answer ? 'earlierAnswerWhileOwed' : 'unpromptedWhileOwed',
          );
      }
      this.oHeld = f.inst;
      this.oHeldIndex = f.index;
      this.oSuspendedAt = null;
      this.oExpect = { empty: f.empty };
      return;
    }
    if (this.oHeld === f.inst && this.oSuspendedAt === null) return;
    this.reached.add('unusable');
    this.fail(
      'usable',
      `a ${f.variant} welcome of ${f.inst} reached connection ${wire}; the client holds ${this.oHeld ?? 'nothing'}${this.oSuspendedAt !== null ? ' and is suspended' : ''}`,
    );
    if (!answer)
      this.fail(
        'suspendsOnAnswer',
        `an unusable welcome that answers no hello reached connection ${wire}`,
      );
    if (wasLive && this.oSuspendedAt === null)
      this.reached.add('suspendedWhileLive');
    if (this.sendingEnv > 0) this.reached.add('suspendedInsideSend');
    if (this.oSuspendedAt === null) this.oSuspendedAt = this.ev;
    this.oweDebt(wire);
  }

  // a debt: the threshold moves to "a hello sent after this one"
  private oweDebt(wire: number): void {
    if (this.oOwedAt !== null) this.reached.add('secondDebt');
    if (this.asking(wire)) this.reached.add('debtWhileAsking');
    this.oOwedAt = this.ev;
  }

  // the hellos a client sent on the connection that asked for a snapshot and that no delivered welcome
  // answered (a connection belongs to one boot)
  private askingOn(wire: number): Set<number> {
    const s = this.oAsking.get(wire) ?? new Set<number>();
    this.oAsking.set(wire, s);
    return s;
  }

  private asking(wire: number): boolean {
    return this.askingOn(wire).size > 0;
  }

  // while a debt is open on a connection, a hello asking for a snapshot is outstanding on it
  private checkAsking(): void {
    const wire = this.oWire;
    if (this.depth > 0 || this.inTask > 0 || wire === null) return;
    if (this.oOwedAt !== null && !this.asking(wire))
      this.fail(
        'askAgain',
        `a debt is open on connection ${wire} and no hello asking for a snapshot is outstanding`,
      );
  }

  private onOut(e: Out): void {
    if (e.t === 'booted') {
      const may = [
        this.oAdopted ?? undefined,
        this.oAdopting ?? this.oAdopted,
      ].map((g) => JSON.stringify(g));
      if (!may.includes(JSON.stringify(e.adopted)))
        this.fail(
          'adopted',
          `a reboot restored generation ${e.adopted?.inst}, the journal adopted ${this.oAdopted?.inst}`,
        );
      return;
    }
    if (e.t === 'minted') {
      this.minted.push(Number(e.key.split('@')[1]));
      this.oPending.add(e.key);
    }
    if (e.t === 'acked' || e.t === 'judged') {
      this.oPending.delete(e.key);
      this.oWaiting.delete(e.key);
    }
    if (e.t === 'sent') this.oSentOn.set(e.key, e.wire);
    if (e.t === 'direct') this.oDirectsOut++;
    if (e.t === 'installed')
      for (const [k, inst] of this.oWaiting)
        if (inst !== e.inst) this.oWaiting.delete(k);
    if (
      (e.t === 'acked' || e.t === 'judged' || e.t === 'direct') &&
      this.oSuspendedAt !== null
    )
      this.fail('suspended', `${e.t} while suspended`);
    if (e.t === 'installed') {
      if (!this.oExpect)
        return this.fail(
          'installs',
          `installed ${e.inst}, which the rules ignore`,
        );
      this.oAdopted = this.oAdopting;
      if (e.empty !== this.oExpect.empty)
        this.fail(
          'empty',
          `acted on empty ${e.empty}, the welcome said ${this.oExpect.empty}`,
        );
      this.oExpect = null;
    }
    if (e.t !== 'ready') return;
    this.oReady = e.v;
    if (!e.v) return;
    if (this.oOwedAt !== null)
      this.fail('laterAnswer', 'ready while a snapshot is owed');
    if (this.oSuspendedAt !== null)
      this.fail('suspended', 'ready while suspended');
    if (this.oPending.size)
      this.fail(
        'records',
        `ready while ${[...this.oPending].join(', ')} are pending`,
      );
    if (this.oHeld === null)
      this.fail('rebootAsks', 'ready before a snapshot installed in this boot');
    if (this.oWire === null || !this.oAnsweredFirst.has(this.oWire))
      this.fail('firstWelcome', 'ready before the answer to the first hello');
  }

  private checkTimers(): void {
    for (const h of this.hellos)
      if (
        h.boot === this.boot &&
        h.wire === this.oWire &&
        !this.oAnswered.has(h.serial) &&
        this.time - h.time >= h.limit + h.jitter
      )
        return this.fail(
          'timeout',
          `hello ${String(h.id)} unanswered for ${this.time - h.time} ms, past its limit ${h.limit} and its jitter ${h.jitter} (bound ${JITTER_MS}), and still open`,
        );
  }

  private scan(): void {
    for (; this.oScanned < this.relay.stored.length; this.oScanned++) {
      const r = this.relay.stored[this.oScanned];
      if (r.k !== 'admit') continue;
      const s = this.oAdmitted.get(r.lineage) ?? new Set<string>();
      if (s.has(r.key)) this.fail('admittedOnce', `${r.key} admitted twice`);
      s.add(r.key);
      this.oAdmitted.set(r.lineage, s);
    }
  }

  // every step the relay and the wire can take, until nothing moves
  settle(): void {
    this.inSettle++;
    this.settleSteps();
    this.inSettle--;
  }

  private settleSteps(): void {
    for (let guard = 0; guard < 5000; guard++) {
      let moved = false;
      while ([...this.relay.conns.values()].some((c) => c.open && c.closing)) {
        this.relayClose();
        moved = true;
      }
      this.persist();
      while (this.release()) moved = true;
      for (const w of this.wires.values())
        while (w.up.length) {
          this.consume(w.id, false);
          moved = true;
        }
      for (const w of this.wires.values())
        while (w.down.length) {
          this.deliver(w.id);
          moved = true;
        }
      if (!moved) return;
    }
  }

  finish(): void {
    this.crashPoint = null;
    for (let round = 0; round < 60; round++) {
      this.settle();
      if (this.oWire === null) {
        this.open();
        continue;
      }
      if (this.oReady) break;
      this.tick(LIMIT_MS + 1_000);
    }
    this.settle();
    if (this.oWire === null || !this.oReady)
      this.fail(
        'debtEnds',
        `no quiescence: wire ${this.oWire}, ready ${this.oReady}, owed ${this.oOwedAt !== null}`,
      );
    else if (this.oOwedAt !== null)
      this.fail('debtEnds', 'a debt is still open at quiescence');
    if (this.oWire !== null && this.seatedWire() !== this.oWire)
      this.fail(
        'seated',
        `at quiescence the client's connection ${this.oWire} holds no seat`,
      );
    for (const id of this.oDisplaced)
      if (this.wires.get(id)?.open)
        this.fail('told', `displaced connection ${id} was never closed`);
    if (this.oPending.size)
      this.fail(
        'records',
        `writes ${[...this.oPending].join(', ')} never settled`,
      );
  }

  ready(): boolean {
    return this.oReady;
  }
}

// SCHEDULES
type Act =
  | {
      readonly t:
        | 'mint'
        | 'open'
        | 'drop'
        | 'release'
        | 'drain'
        | 'settle'
        | 'cut'
        | 'peer'
        | 'direct'
        | 'crash'
        | 'relayClose'
        | 'zombieDies'
        | 'journal'
        | 'processClient'
        | 'deliverClient'
        | 'processZombie'
        | 'processStranger'
        | 'refuseNext';
    }
  | { readonly t: 'process'; readonly cb: boolean; readonly pick: number }
  | { readonly t: 'deliver'; readonly pick: number }
  | { readonly t: 'persist'; readonly n: number }
  | { readonly t: 'tick'; readonly ms: number }
  | {
      readonly t: 'stranger';
      readonly o: string;
      readonly ids: readonly unknown[];
    };

// the hellos of a connection whose last id is malformed, per kind: a first hello alone, or valid ids first
const BAD_IDS: Readonly<
  Record<(typeof ID_KINDS)[number], readonly (readonly unknown[])[]>
> = {
  missing: [[undefined]],
  'wrong type': [['x'], ['2'], [null], [true]],
  NaN: [[NaN]],
  infinite: [[Infinity], [-Infinity]],
  fractional: [[1.5], [0.5]],
  zero: [[0]],
  negative: [[-1], [-7]],
  unsafe: [[Number.MAX_SAFE_INTEGER + 1], [2 ** 60]],
  repeated: [
    [5, 5],
    [5, 7, 7],
  ],
  lower: [
    [5, 3],
    [5, 7, 6],
  ],
};
const badIds = (
  kind: (typeof ID_KINDS)[number],
  pick: number,
): readonly unknown[] => {
  const xs = BAD_IDS[kind];
  return xs[Math.floor(pick * xs.length)];
};

function schedule(rng: () => number, steps: number, crashes: boolean): Act[] {
  const acts: Act[] = [{ t: 'open' }];
  if (rng() < 0.6) acts.push({ t: 'settle' });
  if (rng() < 0.08) acts.push(...duplicateOpening());
  for (let i = 0; i < steps; i++) {
    const r = rng();
    if (r < 0.12) acts.push({ t: 'mint' });
    else if (r < 0.32)
      acts.push({ t: 'process', cb: rng() < 0.15, pick: rng() });
    else if (r < 0.52) acts.push({ t: 'deliver', pick: rng() });
    else if (r < 0.6) acts.push({ t: 'persist', n: 1 + Math.floor(rng() * 3) });
    else if (r < 0.65) acts.push({ t: 'release' });
    else if (r < 0.68) acts.push({ t: 'drain' });
    else if (r < 0.72) acts.push({ t: 'settle' });
    else if (r < 0.76) acts.push({ t: 'cut' });
    else if (r < 0.79) acts.push({ t: 'peer' });
    else if (r < 0.81) acts.push({ t: 'direct' });
    else if (r < 0.85)
      acts.push({
        t: 'tick',
        ms:
          rng() < 0.5
            ? 1_000 + Math.floor(rng() * 5_000)
            : 15_000 + Math.floor(rng() * 6_000),
      });
    else if (r < 0.87) acts.push({ t: crashes ? 'crash' : 'release' });
    else if (r < 0.89) acts.push({ t: 'drop' });
    else if (r < 0.93) acts.push({ t: 'open' });
    else if (r < 0.95) acts.push({ t: 'relayClose' });
    else if (r < 0.96) acts.push({ t: 'zombieDies' });
    else if (r < 0.975) acts.push({ t: 'journal' });
    else if (r < 0.98) acts.push(...strangerRound(rng));
    else if (r < 0.987) acts.push(...zombieRound(rng));
    else if (r < 0.992) acts.push(...awayRound(rng));
    else if (r < 0.996) acts.push(...lateRowRound());
    else if (r < 0.998) acts.push(...stallRound());
    else acts.push(...slowRelayRound(rng, crashes));
  }
  return acts;
}

// a malformed hello from a stranger or from the client's own origin while the client holds the seat. A
// repeated or lower id follows a valid one on the same connection; from the client's origin that valid hello
// takes the seat, the client is told, reconnects and takes it back, and the malformed hello then arrives on
// the displaced connection, where a valid one would retake the seat
function strangerRound(rng: () => number): Act[] {
  const kind = ID_KINDS[Math.floor(rng() * ID_KINDS.length)];
  const o = rng() < 0.5 ? ORIGIN : 'S';
  const dance = o === ORIGIN && (kind === 'repeated' || kind === 'lower');
  const acts: Act[] = [
    { t: 'settle' },
    { t: 'stranger', o, ids: badIds(kind, dance ? 0 : rng()) },
  ];
  if (dance)
    acts.push(
      { t: 'processStranger' },
      { t: 'deliverClient' },
      { t: 'open' },
      { t: 'processClient' },
    );
  if (rng() < 0.7) acts.push({ t: 'processStranger' });
  return acts;
}

// a write is dropped for its generation, its follow-up hello is still buffered when the client crashes, and
// the reboot's hello reaches the relay before the crashed boot's buffered frames
function zombieRound(rng: () => number): Act[] {
  const acts: Act[] = [
    { t: 'cut' },
    { t: 'mint' },
    { t: 'mint' },
    { t: 'processClient' },
    { t: 'deliverClient' },
    { t: 'crash' },
    { t: 'open' },
    { t: 'processClient' },
  ];
  if (rng() < 0.5) acts.push({ t: 'persist', n: Infinity }, { t: 'drain' });
  acts.push(
    { t: 'processZombie' },
    { t: 'processZombie' },
    { t: 'processZombie' },
  );
  return acts;
}

// a refusal leaves the crashed boot with a buffered write, hello and write; the reboot's writes are admitted
// first, then the buffered hello retakes the seat and the last buffered write arrives again
function duplicateOpening(): Act[] {
  return [
    { t: 'settle' },
    { t: 'refuseNext' },
    { t: 'mint' },
    { t: 'mint' },
    { t: 'processClient' },
    { t: 'deliverClient' },
    { t: 'mint' },
    { t: 'crash' },
    { t: 'open' },
    { t: 'processClient' },
    { t: 'persist', n: Infinity },
    { t: 'drain' },
    { t: 'deliverClient' },
    { t: 'processClient' },
    { t: 'processClient' },
    { t: 'processClient' },
    { t: 'processZombie' },
    { t: 'processZombie' },
    { t: 'processZombie' },
  ];
}

// the client is away across a cut and comes back naming its old generation; a cut may follow the answer
function awayRound(rng: () => number): Act[] {
  const acts: Act[] = [
    { t: 'settle' },
    { t: 'drop' },
    { t: 'cut' },
    { t: 'mint' },
    { t: 'open' },
  ];
  acts.push(
    { t: 'processClient' },
    { t: 'persist', n: Infinity },
    { t: 'drain' },
    { t: 'deliverClient' },
  );
  if (rng() < 0.5)
    acts.push({ t: 'cut' }, { t: 'persist', n: Infinity }, { t: 'drain' });
  if (rng() < 0.5) acts.push({ t: 'direct' }, { t: 'deliverClient' });
  if (rng() < 0.5) acts.push({ t: 'deliverClient' }, { t: 'deliverClient' });
  return acts;
}

// a row is still on the wire when the client drops its connection; it arrives late while the successor's
// hello waits, and the successor is dropped too, so the next hello names a sequence again
function lateRowRound(): Act[] {
  return [
    { t: 'settle' },
    { t: 'peer' },
    { t: 'persist', n: Infinity },
    { t: 'drain' },
    { t: 'drop' },
    { t: 'open' },
    { t: 'deliver', pick: 0 },
    { t: 'drop' },
    { t: 'open' },
  ];
}

// answers stall behind an unpersisted row while refusals at once raise debts a few seconds apart
function stallRound(): Act[] {
  const batch: Act[] = [
    { t: 'mint' },
    { t: 'mint' },
    { t: 'mint' },
    { t: 'processClient' },
    { t: 'processClient' },
    { t: 'processClient' },
    { t: 'deliverClient' },
    { t: 'deliverClient' },
    { t: 'deliverClient' },
  ];
  return [
    { t: 'settle' },
    { t: 'peer' },
    ...batch,
    { t: 'tick', ms: 6_000 },
    ...batch,
    { t: 'tick', ms: 10_000 },
    ...batch,
    { t: 'tick', ms: 10_000 },
  ];
}

// a relay that answers late or not at all: each reconnect's hello waits a tick near a rung of the default
// ladder or of a short one, sometimes it is answered (and the connection then dropped), sometimes the client
// crashes between timeouts
const RUNGS = [
  999, 1_000, 1_999, 2_000, 3_999, 4_000, 6_000, 14_999, 15_000, 29_999, 30_000,
  59_999, 60_000, 119_999, 120_000, 130_000,
];
function slowRelayRound(rng: () => number, crashes: boolean): Act[] {
  const acts: Act[] = [{ t: 'settle' }, { t: 'drop' }];
  for (let i = 0, n = 2 + Math.floor(rng() * 8); i < n; i++) {
    acts.push({ t: 'open' });
    const r = rng();
    if (r < 0.2)
      acts.push(
        { t: 'processClient' },
        { t: 'persist', n: Infinity },
        { t: 'drain' },
        { t: 'deliverClient' },
        { t: 'drop' },
      );
    else if (r < 0.3 && crashes) acts.push({ t: 'crash' });
    else if (r < 0.45)
      acts.push(
        { t: 'drop' },
        { t: 'cut' },
        { t: 'open' },
        { t: 'processClient' },
        { t: 'persist', n: Infinity },
        { t: 'drain' },
        { t: 'deliverClient' },
        { t: 'cut' },
        { t: 'persist', n: Infinity },
        { t: 'drain' },
        { t: 'deliverClient' },
        { t: 'tick', ms: RUNGS[Math.floor(rng() * RUNGS.length)] },
        { t: 'open' },
        { t: 'tick', ms: RUNGS[Math.floor(rng() * RUNGS.length)] },
      );
    else acts.push({ t: 'tick', ms: RUNGS[Math.floor(rng() * RUNGS.length)] });
  }
  return acts;
}

function pickWire(w: World, pick: number, side: 'up' | 'down'): number | null {
  const ws = [...w.wires.values()].filter((x) => x[side].length > 0);
  return ws.length ? ws[Math.floor(pick * ws.length)].id : null;
}

function exec(w: World, a: Act): void {
  switch (a.t) {
    case 'process': {
      const id = pickWire(w, a.pick, 'up');
      if (id !== null) w.consume(id, a.cb);
      return;
    }
    case 'deliver': {
      const id = pickWire(w, a.pick, 'down');
      if (id !== null) w.deliver(id);
      return;
    }
    case 'persist':
      return w.persist(a.n);
    case 'tick':
      return w.tick(a.ms);
    case 'stranger':
      w.stranger(a.o, a.ids);
      return;
    default:
      w[a.t]();
  }
}

type Spec = {
  readonly mutant?: Mutant;
  readonly force?: Partial<Env>;
  // the environment outside the rules: a relay that serves a welcome of an instance the client does not hold
  readonly defense?: boolean;
};

// the faithful relay answers `delta` or `up-to-date` only when the hello's instance is the room's and sends
// every unprompted welcome as a snapshot; the defensive environment draws, per seed, a relay that picks the
// kind by sequence alone, one that serves the unprompted welcome after a cut as a delta, or both
function cfgOf(spec: Spec, seed: number): Cfg {
  const rng = rngOf(seed ^ 0x5bd1e995);
  const sync = rng() < 0.3;
  const draw = rng();
  const fault = spec.defense ? draw : -1;
  return {
    sync,
    deltaBySeqOnly: fault >= 0 && fault < 2 / 3,
    lateFrames: rng() < 0.4,
    cap: rng() < 0.25 ? 3 : Number.MAX_SAFE_INTEGER,
    forge: false,
    cutDelta: fault >= 1 / 3,
    jitter: rng() >= 0.5,
    ...(rng() < 0.6
      ? {}
      : {
          handshake:
            rng() < 0.5
              ? { timeoutMs: 1_000, maxTimeoutMs: 4_000 }
              : { timeoutMs: 2_000 },
        }),
    ...spec.force,
    ...(spec.mutant ? { mutant: spec.mutant } : {}),
  };
}

type RunOpts = {
  readonly steps?: number;
  readonly crashes?: boolean;
  readonly crashAt?: number;
  readonly crashPoint?: number;
};
function run(spec: Spec, seed: number, o: RunOpts = {}): World {
  const acts = schedule(rngOf(seed), o.steps ?? 90, o.crashes ?? true);
  if (o.crashAt !== undefined) acts.splice(o.crashAt, 0, { t: 'crash' });
  const w = new World(cfgOf(spec, seed), seed);
  w.crashPoint = o.crashPoint ?? null;
  for (const a of acts) exec(w, a);
  const points = w.points;
  w.finish();
  w.points = points;
  return w;
}

const SEEDS = 6000;
const CRASH_SEEDS = 300;
const CRASH_STEPS = 30;
const POINT_SEEDS = 150;

function* runs(spec: Spec) {
  for (let s = 1; s <= SEEDS; s++) yield run(spec, s * 7919);
  for (let s = 1; s <= CRASH_SEEDS; s++) {
    const n = schedule(rngOf(s * 104729), CRASH_STEPS, false).length;
    for (let k = 0; k <= n; k++)
      yield run(spec, s * 104729, {
        steps: CRASH_STEPS,
        crashes: false,
        crashAt: k,
      });
  }
  for (let s = 1; s <= POINT_SEEDS; s++) {
    const o = { steps: CRASH_STEPS, crashes: false };
    const n = run(spec, s * 15485863, o).points;
    for (let p = 0; p < n; p++)
      yield run(spec, s * 15485863, { ...o, crashPoint: p });
  }
}

// the separate environment that tests the client's defense against an unusable welcome
const DEFENSE: Spec = { defense: true };

type Sweep = { laws: string[]; examples: string[]; reached: Set<string> };
const sweeps = new Map<string, Sweep>();
// a sweep may stop once every law in `until` has failed
function sweep(spec: Spec, until?: readonly string[]): Sweep {
  const key = JSON.stringify([spec, until ?? null]);
  const hit = sweeps.get(key);
  if (hit) return hit;
  const laws = new Map<string, string>();
  const reached = new Set<string>();
  for (const w of runs(spec)) {
    for (const [law, why] of w.broken) if (!laws.has(law)) laws.set(law, why);
    w.reached.forEach((x) => reached.add(x));
    if (until && until.every((l) => laws.has(l))) break;
  }
  const sorted = [...laws.keys()].sort();
  const s = {
    laws: sorted,
    examples: sorted.map((l) => `${l}: ${laws.get(l)}`),
    reached,
  };
  sweeps.set(key, s);
  return s;
}

describe('MODEL handshake: properties over random schedules', () => {
  // each test that runs a whole sweep takes about five seconds alone, more on a loaded machine
  it('every property holds, and the faithful relay sends no welcome the client cannot use', () => {
    const s = sweep({});
    expect(s.examples).toEqual([]);
    expect(s.reached.has('unusable')).toBe(false);
  }, 120_000);

  it('a relay that forges ids on unprompted welcomes breaks only the echo law: the client drops the ids and handles the welcomes as unprompted', () => {
    const s = sweep({ force: { forge: true } });
    expect(s.laws).toEqual(['echo']);
    expect(s.reached.has('invalidIdIgnored')).toBe(true);
  }, 120_000);

  it('a relay outside the rules, which picks the kind of an answer by sequence alone or serves the unprompted welcome after a cut as a delta, breaks only the laws that every welcome is usable, that every unprompted welcome is a snapshot and that a suspension starts only on an answer: the client suspends on each unusable one, even on a live connection, a crash may fall inside the suspension, an unprompted snapshot ends it, and every other law holds, liveness included', () => {
    const s = sweep(DEFENSE);
    expect(s.laws).toEqual([
      'suspendsOnAnswer',
      'unpromptedSnapshot',
      'usable',
    ]);
    const want = [
      'suspendedWhileLive',
      'suspendedInsideSend',
      'crashWhileSuspended',
      'unpromptedAfterTimeout',
      'unpromptedEndsSuspension',
      'unusable',
    ];
    expect(want.filter((x) => !s.reached.has(x))).toEqual([]);
  }, 120_000);

  it('the generator reaches every state a property depends on', () => {
    expect([...sweep({}).reached].sort()).toEqual(
      [
        'answerInsideSend',
        'answerReplaced',
        'callbackCut',
        'callbackRan',
        'clearedByAnswer',
        'counterAtLimit',
        'crashWhileOwed',
        'crashWithBufferedFrame',
        'crashInsideTask',
        'crashInsideSettle',
        'debtInCallback',
        'debtWhileAsking',
        'directHeld',
        'displacement',
        'displacedEnvelope',
        'displacedWithBufferedFrame',
        'earlierAnswerWhileOwed',
        'emptyAboveSequenceZero',
        'generationDrop',
        'lateFrame',
        'lateFrameWhileConnected',
        'lateRowAhead',
        'malformedHello',
        ...ID_KINDS.flatMap((k) => [
          `malformed ${k} from a stranger`,
          `malformed ${k} from the seated origin`,
        ]),
        'olderDrop',
        'refusedAtOnce',
        'refusedWithRow',
        'retake',
        'retakenDuplicate',
        'secondDebt',
        'toldDisplaced',
        'timeout',
        'timeoutCapped',
        'timeoutGrown',
        'timeoutResetByAnswer',
        'timeoutResetByReboot',
        'timeoutWithAnswerInFlight',
        'unpromptedWhileOwed',
      ].sort(),
    );
  }, 120_000);
});

describe('MODEL handshake: each neutered rule breaks a named property', () => {
  const sync = { force: { sync: true } };
  const cap3 = { force: { cap: 3 } };
  const forge = { force: { forge: true } };
  const late = { force: { lateFrames: true } };
  const table: [string, Spec, string[]][] = [
    [
      'the relay copies the latest id onto an unprompted welcome',
      { mutant: 'idOnUnprompted' },
      ['echo'],
    ],
    [
      'a hello that replaces a queued answer keeps the id of the replaced one',
      { mutant: 'keepFirstId' },
      ['echo'],
    ],
    [
      'a hello that replaces a queued answer keeps the content captured at the replaced one',
      { mutant: 'keepFirstContent' },
      ['capture'],
    ],
    [
      'the relay answers a second hello on a connection though the first answer is still queued',
      { mutant: 'answerEachHello' },
      ['echo'],
    ],
    [
      'the relay admits a hello without an id',
      { mutant: 'acceptMissingId' },
      ['malformed'],
    ],
    [
      'the relay admits a hello whose id is NaN',
      { mutant: 'acceptNaN' },
      ['malformed'],
    ],
    [
      'the relay admits a hello whose id is not above the ids already used on its connection',
      { mutant: 'acceptRepeated' },
      ['malformed'],
    ],
    [
      'the relay remembers only the first id of a connection',
      { mutant: 'maxIdOnFirstHello' },
      ['malformed'],
    ],
    [
      'a malformed hello displaces the connection that holds the seat of its origin',
      { mutant: 'malformedDisplaces' },
      ['malformed', 'told'],
    ],
    [
      'the relay runs the join callback before it reserves the answer',
      { mutant: 'reserveAfterCallback' },
      ['firstWelcome'],
    ],
    [
      'the relay captures the answer after the join callback ran',
      { mutant: 'captureAfterCallback' },
      ['capture'],
    ],
    ...(
      [
        ['instance', 'lateInstance'],
        ['rows', 'lateRows'],
        ['index', 'lateIndex'],
        ['replay base', 'lateReplayBase'],
        ['empty field', 'lateEmpty'],
        ['sequence number', 'lateSeq'],
        ['variant', 'lateVariant'],
      ] as const
    ).map(([field, mutant]): [string, Spec, string[]] => [
      `the relay fills in the ${field} of a queued welcome when it releases it`,
      { mutant },
      ['capture'],
    ]),
    [
      'the relay keeps the earlier connection seated',
      { mutant: 'noDisplace' },
      ['displaced'],
    ],
    [
      'the relay ignores a hello buffered on a displaced connection',
      { mutant: 'noRetake' },
      ['told'],
    ],
    [
      'the relay neither tells nor closes a displaced connection',
      { mutant: 'silentDisplace' },
      ['seated'],
    ],
    [
      'the relay admits a write again when it arrives after a retake',
      { mutant: 'noDuplicateCheck' },
      ['admittedOnce'],
    ],
    [
      'the relay releases queued frames to a displaced connection',
      { mutant: 'releaseToDisplaced' },
      ['displaced'],
    ],
    [
      'the relay admits envelopes of a displaced connection without answering',
      { mutant: 'displacedAdmits' },
      ['displaced'],
    ],
    [
      'the relay answers up-to-date to any hello at sequence 0',
      { mutant: 'upToDateAtSeqZero' },
      ['asks', 'debtEnds'],
    ],
    [
      'the relay says empty by sequence 0',
      { mutant: 'relayEmptyBySeq' },
      ['empty'],
    ],
    ['ids wrap to 1 at the cap', { mutant: 'wrapIds', ...cap3 }, ['ids']],
    ['ids pass the cap', { mutant: 'noCap', ...cap3 }, ['ids']],
    [
      'the client trusts any numeric echoed id',
      { mutant: 'noValidate', ...forge },
      ['laterAnswer'],
    ],
    [
      'the client drops a whole welcome for an invalid echoed id, not just the id',
      { mutant: 'invalidIdDropsWelcome', ...forge },
      ['installs'],
    ],
    [
      'an unprompted snapshot clears the debt',
      { mutant: 'unpromptedClears' },
      ['laterAnswer'],
    ],
    [
      'an answer to a hello sent before the debt clears it',
      { mutant: 'anyAnswerClears' },
      ['laterAnswer'],
    ],
    [
      'the hello just before the debt counts as after it',
      { mutant: 'offByOne' },
      ['laterAnswer'],
    ],
    [
      'the install clears its debt after its callbacks ran',
      { mutant: 'clearAfterHooks', ...sync },
      ['laterAnswer'],
    ],
    ['a refusal raises no debt', { mutant: 'refusalNoDebt' }, ['laterAnswer']],
    [
      'a generation drop raises no debt',
      { mutant: 'generationNoDebt' },
      ['laterAnswer'],
    ],
    [
      'a debt raised while one is owed keeps the first threshold',
      { mutant: 'keepFirstMark' },
      ['laterAnswer'],
    ],
    [
      'a generation drop for an older instance than the held one raises a debt',
      { mutant: 'olderDropDebt' },
      ['followUp'],
    ],
    [
      'a generation drop for the held instance raises no debt',
      { mutant: 'heldDropNoDebt' },
      ['laterAnswer'],
    ],
    [
      'an unusable welcome suspends but raises no debt',
      { mutant: 'unusableNoDebt', ...DEFENSE },
      ['asks'],
    ],
    [
      'every debt sends its own hello, though one asking for a snapshot is still unanswered',
      { mutant: 'helloPerDebt' },
      ['oneAsk'],
    ],
    [
      'an answer that leaves a debt open sends no new hello',
      { mutant: 'noAskAgain' },
      ['askAgain'],
    ],
    [
      'a debt sends no hello until the next connection',
      { mutant: 'noFollowUp' },
      ['debtEnds'],
    ],
    [
      'the hello is recorded after it is sent',
      { mutant: 'markAfterSend', ...sync },
      ['debtEnds'],
    ],
    [
      'a hello asking for a snapshot names the held sequence',
      { mutant: 'debtHelloWithSeq' },
      ['asks'],
    ],
    [
      'a suspended client sends its tail',
      { mutant: 'flushWhileSuspended', ...DEFENSE },
      ['suspended'],
    ],
    [
      'a client suspended on a connection that was already live keeps sending and delivering',
      { mutant: 'liveIgnoresSuspension', ...DEFENSE },
      ['suspended'],
    ],
    [
      'a send that suspends the client inside its own flush lets the rest of the tail leave',
      { mutant: 'flushOnce', force: { sync: true, cutDelta: true } },
      ['suspended'],
    ],
    [
      'a suspended client delivers directs',
      { mutant: 'directsWhileSuspended', ...DEFENSE },
      ['suspended'],
    ],
    [
      'a suspended client acks the rows of the unusable welcome',
      { mutant: 'applyUnusableRows', ...DEFENSE },
      ['suspended'],
    ],
    [
      'the client adopts an unusable welcome',
      { mutant: 'adoptUnusable', ...DEFENSE },
      ['suspended'],
    ],
    [
      'a write dropped for an older instance than the held one waits for the next install',
      { mutant: 'stallOlderDrop' },
      ['held'],
    ],
    [
      'a suspended client refuses new local writes',
      { mutant: 'refuseWriteWhileSuspended', ...DEFENSE },
      ['records'],
    ],
    [
      'a write made while suspended goes ahead of the pending tail',
      { mutant: 'writeAheadWhileSuspended', ...DEFENSE },
      ['records'],
    ],
    [
      'only the answer to a hello sent after the suspension ends it; other snapshots are ignored',
      { mutant: 'suspendUntilAnswer', ...DEFENSE },
      ['installs'],
    ],
    [
      'the client acts on frames of a connection it closed',
      { mutant: 'staleFrames', ...late },
      ['stale'],
    ],
    [
      'the client applies late rows of a connection it closed to its sequence',
      { mutant: 'applyLateRows', ...late },
      ['stale'],
    ],
    [
      'the journal keeps the sequence the client saw and the reboot names it',
      { mutant: 'rebootKeepsGeneration' },
      ['rebootAsks'],
    ],
    [
      'a reboot drops the adopted generation its journal holds',
      { mutant: 'rebootErasesAdopted' },
      ['adopted'],
    ],
    [
      'an install stores adopted at once and its acks after a later journal step',
      { mutant: 'splitInstall' },
      ['group'],
    ],
    [
      'the client journals the threshold of its debt',
      { mutant: 'journalDebtMark' },
      ['stored'],
    ],
    [
      'the client journals its suspension',
      { mutant: 'journalSuspension', ...DEFENSE },
      ['stored'],
    ],
    ['no hello timeout', { mutant: 'noTimeout' }, ['timeout']],
    [
      'a hello timeout of a third of its limit (5 seconds at the base)',
      { mutant: 'shortTimeout' },
      ['timeout'],
    ],
    ['the limit never grows', { mutant: 'fixedLimit' }, ['timeout']],
    [
      'an answered hello does not reset the count of timeouts',
      { mutant: 'noResetOnAnswer' },
      ['timeout'],
    ],
    [
      'a welcome that answers no hello also resets the count of timeouts',
      { mutant: 'resetOnUnprompted', force: { deltaBySeqOnly: true } },
      ['timeout'],
    ],
    ['the limit passes the cap', { mutant: 'ignoreCap' }, ['timeout']],
    [
      'a new connection resets the count of timeouts, an answer does not',
      { mutant: 'resetOnOpen' },
      ['timeout'],
    ],
    [
      'the limit grows with every debt instead of every timed-out hello',
      { mutant: 'growPerDebt' },
      ['timeout'],
    ],
    [
      'only the first hello of a connection is timed',
      { mutant: 'firstHelloOnly' },
      ['timeout'],
    ],
    [
      "a debt raised while a snapshot hello waits restarts that hello's timer",
      { mutant: 'retimeOnDebt' },
      ['timeout'],
    ],
    [
      'the client is ready while writes are pending',
      { mutant: 'readyWithPending' },
      ['records'],
    ],
    [
      'the client infers emptiness from sequence 0',
      { mutant: 'emptyBySeq' },
      ['empty'],
    ],
    [
      'a hello asking for a snapshot names the held instance',
      { mutant: 'snapshotHelloNamesInstance' },
      ['asks'],
    ],
    [
      "the hello timeout's jitter passes the reconnect backoff's bound",
      { mutant: 'jitterPastBound', force: { jitter: true } },
      ['timeout'],
    ],
  ];
  for (const [name, spec, laws] of table)
    it(`${name}: red on ${laws.join(', ')}`, () => {
      expect(sweep(spec, laws).laws).toEqual(expect.arrayContaining(laws));
    });
});

const cfgWith = (over: Partial<Cfg> = {}): Cfg => ({
  ...ENV,
  ...over,
});
// a pinned world: no install hook writes unless the schedule plans one
const pinned = (over: Partial<Cfg> = {}): World => {
  const w = new World(cfgWith(over));
  w.hookRate = 0;
  return w;
};
const welcomesTo = (w: World, wire: number): WelcomeF[] =>
  w.emitted.flatMap((e) =>
    e.wire === wire && e.f.k === 'welcome' ? [e.f] : [],
  );
const deliveredWelcomes = (w: World, wire: number): WelcomeF[] =>
  w.delivered.flatMap((e) =>
    e.wire === wire && e.f.k === 'welcome' ? [e.f] : [],
  );
const outsOf = (w: World, t: Out['t']): Out[] =>
  w.outs.flatMap((x) => (x.e.t === t ? [x.e] : []));
const pendingOf = (w: World): number => {
  const n = new Map<string, number>();
  for (const { e } of w.outs)
    if (e.t === 'minted' || e.t === 'acked' || e.t === 'judged')
      n.set(e.key, (n.get(e.key) ?? 0) + (e.t === 'minted' ? 1 : -1));
  return [...n.values()].filter((x) => x > 0).length;
};
// the hellos sent on a connection that asked for a snapshot and that no delivered welcome has answered yet
const unanswered = (w: World, wire: number): unknown[] => {
  const echoed = new Set(deliveredWelcomes(w, wire).map((f) => f.id));
  return w.hellos
    .filter((h) => h.wire === wire && !h.named && !echoed.has(h.id))
    .map((h) => h.id);
};
// what only a client in debt does: on a new connection it asks for a snapshot although it holds a
// generation; a client without a debt names its sequence. The probe drops the connection and opens another
const debtProbe = (w: World): 'asks for a snapshot' | 'names its sequence' => {
  w.drop();
  w.open();
  return w.hellos.at(-1)?.named ? 'names its sequence' : 'asks for a snapshot';
};
const idsOn = (w: World, wire: number): unknown[] =>
  w.hellos.filter((h) => h.wire === wire).map((h) => h.id);
const clean = (w: World): string[] => {
  w.finish();
  return [...w.broken.keys()].sort();
};

describe('MODEL handshake: pinned schedules for request ids and debts', () => {
  const callbackCut = (mutant?: Mutant) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.open();
    w.consume(1, true);
    w.settle();
    return w;
  };

  it('a join callback cuts the room before the answer is released: the client first receives the answer with its id, naming the generation the room had when the hello was taken, then the cut snapshot without an id, and ends ready on the new generation', () => {
    const w = callbackCut();
    expect(w.reached.has('callbackCut')).toBe(true);
    const [first, second] = deliveredWelcomes(w, 1);
    expect([first.id, first.index, first.seq]).toEqual([1, 0, 0]);
    expect([second.id, second.index, second.seq]).toEqual([undefined, 1, 1]);
    expect(outsOf(w, 'installed').at(-1)).toMatchObject({ inst: second.inst });
    expect(w.ready()).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  it('reserving the answer after the callback sends the cut snapshot first: caught', () => {
    const w = callbackCut('reserveAfterCallback');
    expect(deliveredWelcomes(w, 1)[0].id).toBeUndefined();
    expect(clean(w)).toContain('firstWelcome');
  });

  const lateFill = (mutant?: Mutant) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.open();
    w.consume(1, false);
    w.peer();
    w.cut();
    w.settle();
    return { w, first: deliveredWelcomes(w, 1)[0] };
  };

  it('the answer carries the whole room as it stood when its place was reserved: a write admitted and a cut made before its release appear in none of its fields', () => {
    const { w, first } = lateFill();
    expect(first).toEqual({
      k: 'welcome',
      lineage: 'L1',
      inst: 'i2',
      index: 0,
      replayBase: 0,
      variant: 'snapshot',
      seq: 0,
      empty: true,
      id: 1,
      rows: [],
    });
    expect(deliveredWelcomes(w, 1)[1]).toMatchObject({
      inst: 'i3',
      index: 1,
      seq: 2,
      empty: false,
      rows: ['P@2'],
    });
    expect(clean(w)).toEqual([]);
  });

  it('an answer whose instance, rows, index, emptiness or sequence number is filled in at release: caught', () => {
    const late: [Mutant, Partial<WelcomeF>][] = [
      ['lateInstance', { inst: 'i3' }],
      ['lateRows', { rows: ['P@2'] }],
      ['lateIndex', { index: 1 }],
      ['lateEmpty', { empty: false }],
      ['lateSeq', { seq: 2 }],
    ];
    for (const [mutant, field] of late) {
      const { w, first } = lateFill(mutant);
      expect(first).toMatchObject(field);
      expect(clean(w)).toContain('capture');
    }
  });

  const lateKind = (mutant?: Mutant) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.open();
    w.settle();
    w.drop();
    w.open();
    w.consume(2, false);
    w.peer();
    w.cut('discard');
    w.settle();
    return { w, first: deliveredWelcomes(w, 2)[0] };
  };

  it('an up-to-date answer stays up-to-date with the replay base of its reservation, though a write is admitted and a discarding cut is made before its release', () => {
    const { w, first } = lateKind();
    expect([first.variant, first.replayBase, first.rows]).toEqual([
      'up-to-date',
      0,
      [],
    ]);
    expect(deliveredWelcomes(w, 2)[1].replayBase).toBe(1);
    expect(clean(w)).toEqual([]);
  });

  it('an answer whose variant or replay base is filled in at release: caught', () => {
    const v = lateKind('lateVariant');
    expect(v.first.variant).toBe('snapshot');
    expect(clean(v.w)).toContain('capture');
    const b = lateKind('lateReplayBase');
    expect(b.first.replayBase).toBe(1);
    expect(clean(b.w)).toContain('capture');
  });

  it('capturing the answer after the callback makes the answer to a hello taken before the cut name the new generation: caught', () => {
    const w = callbackCut('captureAfterCallback');
    const first = deliveredWelcomes(w, 1)[0];
    expect([first.id, first.index]).toEqual([1, 1]);
    expect(clean(w)).toContain('capture');
  });

  const refusalThenCut = (mutant?: Mutant, probe = false) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.open();
    w.settle();
    w.fates.set('A@1', 'order');
    w.mint();
    w.consume(1, false);
    w.deliver(1);
    w.cut();
    w.consume(1, false);
    w.persist();
    w.release();
    w.deliver(1);
    const afterCut = {
      ready: w.ready(),
      pending: pendingOf(w),
      asks: probe ? debtProbe(w) : unanswered(w, 1),
    };
    w.release();
    w.deliver(1);
    return { w, afterCut };
  };

  it('an immediate refusal, then an unprompted cut welcome, then the answer: the cut snapshot installs but clears nothing, and only the answer makes the client ready', () => {
    const { w, afterCut } = refusalThenCut();
    expect(outsOf(w, 'judged')).toEqual([{ t: 'judged', key: 'A@1' }]);
    expect(afterCut).toEqual({ ready: false, pending: 0, asks: [2] });
    expect(refusalThenCut(undefined, true).afterCut.asks).toBe(
      'asks for a snapshot',
    );
    expect(outsOf(w, 'installed')).toHaveLength(3);
    expect(w.ready()).toBe(true);
    expect(debtProbe(w)).toBe('names its sequence');
    expect(clean(w)).toEqual([]);
  });

  it('clearing the debt on the unprompted cut snapshot makes the client ready before the answer, and a new connection names its sequence: caught', () => {
    const { w, afterCut } = refusalThenCut('unpromptedClears');
    expect(afterCut.ready).toBe(true);
    expect(refusalThenCut('unpromptedClears', true).afterCut.asks).toBe(
      'names its sequence',
    );
    expect(clean(w)).toContain('laterAnswer');
  });

  const syncDebt = (mutant?: Mutant) => {
    const w = pinned({ sync: true, ...(mutant ? { mutant } : {}) });
    w.open();
    w.fates.set('A@1', 'order');
    w.mint();
    return w;
  };

  it('the answer arrives inside the send of the hello and still clears the debt, because the hello is recorded before it is sent', () => {
    const w = syncDebt();
    expect(w.reached.has('answerInsideSend')).toBe(true);
    expect(outsOf(w, 'judged')).toEqual([{ t: 'judged', key: 'A@1' }]);
    expect(idsOn(w, 1)).toEqual([1, 2]);
    expect(w.ready()).toBe(true);
    expect(debtProbe(w)).toBe('names its sequence');
    expect(clean(w)).toEqual([]);
  });

  it('recording the hello after the send ignores the inline answer, never clears the debt and reconnects after every timeout: caught', () => {
    const w = syncDebt('markAfterSend');
    expect(w.ready()).toBe(false);
    expect(clean(w)).toContain('debtEnds');
    expect(w.hellos.length).toBeGreaterThan(4);
  });

  const twoWaiting = (mutant?: Mutant) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.open();
    w.settle();
    w.peer();
    w.fates.set('A@1', 'order');
    w.fates.set('A@2', 'order');
    w.mint();
    w.consume(1, false);
    w.deliver(1);
    w.consume(1, false);
    w.tick(6_000);
    w.mint();
    w.consume(1, false);
    w.deliver(1);
    w.consume(1, false);
    w.tick(10_000);
    return w;
  };

  it('a second debt raised while a snapshot hello waits behind a stalled row sends no new hello, and that one hello closes the connection 15 seconds after it was sent, though the second debt is only 10 seconds old', () => {
    const w = twoWaiting();
    expect(idsOn(w, 1)).toEqual([1, 2]);
    expect(w.wires.get(1)?.open).toBe(false);
    expect(w.reached.has('debtWhileAsking')).toBe(true);
    expect(w.reached.has('timeoutWithAnswerInFlight')).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  it('restarting the timer of the waiting hello at the second debt keeps the connection open past its 15 seconds: caught', () => {
    const w = twoWaiting('retimeOnDebt');
    expect(w.wires.get(1)?.open).toBe(true);
    expect(clean(w)).toContain('timeout');
  });

  it('growing the limit with every debt instead of every timed-out hello gives that hello, sent after one debt and no timeout, 30 seconds: caught', () => {
    const w = twoWaiting('growPerDebt');
    expect(idsOn(w, 1)).toEqual([1, 2]);
    expect(w.wires.get(1)?.open).toBe(true);
    expect(clean(w)).toContain('timeout');
  });

  const burst = (mutant?: Mutant) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.open();
    w.settle();
    for (const v of [1, 2, 3]) w.fates.set(`A@${v}`, 'order');
    w.mint();
    w.mint();
    w.mint();
    w.consume(1, false);
    w.consume(1, false);
    w.consume(1, false);
    w.deliver(1);
    w.deliver(1);
    w.deliver(1);
    const afterBurst = [...idsOn(w, 1)];
    w.consume(1, false);
    w.persist();
    w.drain();
    w.deliver(1);
    const afterAnswer = { hellos: [...idsOn(w, 1)], ready: w.ready() };
    w.settle();
    return { w, afterBurst, afterAnswer };
  };

  it('a burst of three debts sends one hello asking for a snapshot; its answer, to a hello sent before the last two debts, installs and leaves the debt open, so exactly one new hello is sent then, and its answer makes the client ready', () => {
    const { w, afterBurst, afterAnswer } = burst();
    expect(w.reached.has('debtWhileAsking')).toBe(true);
    expect(afterBurst).toEqual([1, 2]);
    expect(afterAnswer).toEqual({ hellos: [1, 2, 3], ready: false });
    expect(idsOn(w, 1)).toEqual([1, 2, 3]);
    expect(outsOf(w, 'judged')).toHaveLength(3);
    expect(w.ready()).toBe(true);
    expect(debtProbe(w)).toBe('names its sequence');
    expect(clean(w)).toEqual([]);
  });

  it('a hello for every debt of the burst, or no new hello after the answer that leaves the debt open: caught', () => {
    const each = burst('helloPerDebt');
    expect(each.afterBurst).toEqual([1, 2, 3, 4]);
    expect(clean(each.w)).toContain('oneAsk');
    const none = burst('noAskAgain');
    expect(none.afterAnswer.hellos).toEqual([1, 2]);
    expect(clean(none.w)).toContain('askAgain');
  });

  const olderDrop = (mutant?: Mutant) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.fates.set('A@1', 'admit');
    w.open();
    w.settle();
    w.mint();
    w.cut();
    w.persist();
    w.drain();
    w.consume(1, false);
    w.deliver(1);
    const at = w.sentUp.length;
    w.deliver(1);
    const resent = w.sentUp
      .slice(at)
      .flatMap((f) => (f.k === 'env' ? [f.inst] : []));
    return { w, resent, held: outsOf(w, 'installed').at(-1) };
  };

  it('a generation drop for a write stamped with an older instance than the one the client now holds is resent at once under the held instance, without waiting for another install', () => {
    const { w, resent, held } = olderDrop();
    expect(w.reached.has('olderDrop')).toBe(true);
    expect(resent).toEqual([(held as { inst: string }).inst]);
    expect(clean(w)).toEqual([]);
    expect(w.ready()).toBe(true);
  });

  it('holding that write until another install stalls it forever: caught', () => {
    const { w, resent } = olderDrop('stallOlderDrop');
    expect(resent).toEqual([]);
    expect(clean(w)).toEqual(expect.arrayContaining(['held', 'debtEnds']));
  });

  it('the older-instance drop raises no debt: no hello follows it, and the client is ready once the resend is admitted, with no further welcome', () => {
    const { w } = olderDrop();
    expect(idsOn(w, 1)).toEqual([1]);
    const welcomes = deliveredWelcomes(w, 1).length;
    w.processClient();
    w.persist();
    w.drain();
    w.deliverClient();
    expect(deliveredWelcomes(w, 1)).toHaveLength(welcomes);
    expect(idsOn(w, 1)).toEqual([1]);
    expect(w.ready()).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  it('raising a debt for the older-instance drop sends a hello no debt calls for: caught', () => {
    const { w } = olderDrop('olderDropDebt');
    expect(idsOn(w, 1)).toEqual([1, 2]);
    expect(clean(w)).toContain('followUp');
  });

  // no relay here lets the held generation go back, so the client is fed directly: a snapshot of index 2, a
  // write sent under it, a snapshot of index 1, then a generation drop for that write, stamped with a newer
  // generation than the one now held
  const newerDrop = (mutant?: Mutant) => {
    const sent: (HelloF | EnvF)[] = [];
    const client = new Client(
      cfgWith(mutant ? { mutant } : {}),
      {
        open: () => 1,
        close: () => undefined,
        send: (_wire, f) => sent.push(f),
        now: () => 0,
        jitter: () => 0,
        out: () => undefined,
        store: () => undefined,
        group: () => undefined,
        hook: () => false,
      },
      ORIGIN,
      [],
    );
    const snapshot = (inst: string, index: number, id?: number): WelcomeF => ({
      k: 'welcome',
      lineage: 'L1',
      inst,
      index,
      replayBase: 0,
      variant: 'snapshot',
      seq: index,
      empty: true,
      ...(id !== undefined ? { id } : {}),
      rows: [],
    });
    client.open();
    client.receive(1, snapshot('iNew', 2, 1));
    client.mint();
    client.receive(1, snapshot('iOld', 1));
    const at = sent.length;
    client.receive(1, { k: 'answer', key: 'A@1', reason: 'generation' });
    return sent
      .slice(at)
      .map((f) =>
        f.k === 'hello' ? `hello ${String(f.id)}` : `env ${f.inst}`,
      );
  };

  it('a generation drop for a write stamped with a newer generation index than the one held raises a debt, like one for the held generation: a hello asking for a snapshot follows and the write is not resent', () => {
    expect(newerDrop()).toEqual(['hello 2']);
  });

  it('telling an older drop by a different instance instead of a lower index takes that newer drop for an older one and resends at once: caught', () => {
    expect(newerDrop('olderByInstance')).toEqual(['env iOld']);
  });

  const heldDrop = (mutant?: Mutant) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.fates.set('A@1', 'admit');
    w.open();
    w.settle();
    w.mint();
    w.cut();
    w.consume(1, false);
    w.deliver(1);
    const afterDrop = { hellos: [...idsOn(w, 1)], ready: w.ready() };
    w.persist();
    w.drain();
    w.deliver(1);
    const afterCut = { ready: w.ready(), asking: unanswered(w, 1) };
    w.consume(1, false);
    w.consume(1, false);
    w.persist();
    w.drain();
    w.deliver(1);
    const afterOne = w.ready();
    w.settle();
    return { w, afterDrop, afterCut, afterOne };
  };

  it('a generation drop for the instance the client holds raises a debt: a hello asking for a snapshot follows at once and is still unanswered after the unprompted cut snapshot installs, and the client is ready only after that hello is answered', () => {
    const { w, afterDrop, afterCut } = heldDrop();
    expect(w.reached.has('generationDrop')).toBe(true);
    expect(afterDrop).toEqual({ hellos: [1, 2], ready: false });
    expect(afterCut).toEqual({ ready: false, asking: [2] });
    expect(w.ready()).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  it('raising no debt for that drop makes the client ready once the resent write is admitted, before any answer: caught', () => {
    const { w, afterDrop, afterCut, afterOne } = heldDrop('heldDropNoDebt');
    expect(afterDrop.hellos).toEqual([1]);
    expect([afterCut.asking, afterOne]).toEqual([[], true]);
    expect(clean(w)).toContain('laterAnswer');
  });

  const twoDebts = (mutant?: Mutant) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.open();
    w.settle();
    w.fates.set('A@1', 'order');
    w.fates.set('A@2', 'order');
    w.mint();
    w.consume(1, false);
    w.deliver(1);
    w.mint();
    w.consume(1, false);
    w.consume(1, false);
    w.deliver(1);
    w.persist();
    w.release();
    w.deliver(1);
    const between = {
      answered: deliveredWelcomes(w, 1).map((f) => f.id),
      hellos: [...idsOn(w, 1)],
      ready: w.ready(),
      pending: pendingOf(w),
    };
    w.settle();
    return { w, between };
  };

  it('two debts, and the answer to a hello sent between them: it installs but clears nothing, because the second debt moved the threshold; only the answer to the hello sent after the second debt makes the client ready', () => {
    const { w, between } = twoDebts();
    expect(w.reached.has('secondDebt')).toBe(true);
    expect(between).toEqual({
      answered: [1, 2],
      hellos: [1, 2, 3],
      ready: false,
      pending: 0,
    });
    expect(deliveredWelcomes(w, 1).map((f) => f.id)).toEqual([1, 2, 3]);
    expect(w.ready()).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  it('keeping the first threshold lets that answer clear the second debt: caught', () => {
    const { w, between } = twoDebts('keepFirstMark');
    expect(between.ready).toBe(true);
    expect(clean(w)).toContain('laterAnswer');
  });

  const capped = (mutant?: Mutant) => {
    const w = pinned({ cap: 2, ...(mutant ? { mutant } : {}) });
    w.open();
    w.settle();
    w.fates.set('A@1', 'order');
    w.fates.set('A@2', 'order');
    w.mint();
    w.settle();
    w.mint();
    w.settle();
    return w;
  };

  it('the id counter at its cap: the client closes the connection instead of passing the cap, the next connection starts at 1 again, and ids never wrap', () => {
    const w = capped();
    expect(w.reached.has('counterAtLimit')).toBe(true);
    expect(idsOn(w, 1)).toEqual([1, 2]);
    w.open();
    w.settle();
    expect(idsOn(w, 2)).toEqual([1]);
    expect(w.ready()).toBe(true);
    expect(debtProbe(w)).toBe('names its sequence');
    expect(clean(w)).toEqual([]);
  });

  it('wrapping the counter sends id 1 again on the same connection: caught', () => {
    const w = capped('wrapIds');
    expect(idsOn(w, 1)).toEqual([1, 2, 1]);
    expect(clean(w)).toContain('ids');
  });

  const stateOf = (f: HelloF): string =>
    f.inst !== undefined && f.seq !== undefined
      ? 'both'
      : f.inst !== undefined
        ? 'instance only'
        : f.seq !== undefined
          ? 'sequence only'
          : 'none';
  const sentHellos = (w: World): string[] =>
    w.sentUp.flatMap((f) => (f.k === 'hello' ? [stateOf(f)] : []));

  it('a hello that asks for a snapshot names no state, neither a sequence number nor an instance, also while the client holds a generation; a hello that reports state names both', () => {
    const { w } = heldDrop();
    expect(debtProbe(w)).toBe('names its sequence');
    expect(sentHellos(w)).toEqual(['none', 'none', 'both']);
    expect(clean(w)).toEqual([]);
  });

  it('a hello asking for a snapshot that names the held instance: caught', () => {
    const { w } = heldDrop('snapshotHelloNamesInstance');
    expect(sentHellos(w).slice(0, 2)).toEqual(['none', 'instance only']);
    expect(clean(w)).toContain('asks');
  });

  // a client that sends a second hello while the answer to its first is still queued at the relay
  const secondHello = () => {
    const w = pinned({ mutant: 'helloPerDebt' });
    w.open();
    w.settle();
    w.fates.set('A@1', 'order');
    w.fates.set('A@2', 'order');
    w.mint();
    w.mint();
    w.consume(1, false);
    w.consume(1, false);
    w.deliver(1);
    w.deliver(1);
    const hellos = [...idsOn(w, 1)];
    w.consume(1, false);
    w.peer();
    w.consume(1, false);
    w.persist();
    w.drain();
    while (w.wires.get(1)?.down.length) w.deliver(1);
    return { w, hellos };
  };

  it('a second hello on a connection whose first answer is still queued replaces it: one welcome goes out, for the later hello, with its id and the room as it stood at the later hello, and nothing is closed', () => {
    const { w, hellos } = secondHello();
    expect(hellos).toEqual([1, 2, 3]);
    expect(w.reached.has('answerReplaced')).toBe(true);
    const welcomes = deliveredWelcomes(w, 1);
    expect(welcomes.map((f) => f.id)).toEqual([1, 3]);
    expect(welcomes[1]).toMatchObject({ variant: 'snapshot', seq: 1 });
    expect(welcomes[1].rows).toHaveLength(1);
    expect(w.wires.get(1)?.open).toBe(true);
    expect(w.emitted.some((e) => e.f.k === 'reject')).toBe(false);
    expect(clean(w)).toEqual(['oneAsk']);
  });

  const strangerTwice = (mutant?: Mutant) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.open();
    w.settle();
    const s = w.stranger('S', [5, 7]);
    w.consume(s, false);
    w.peer();
    w.consume(s, false);
    w.settle();
    const got = welcomesTo(w, s).map((f) => [f.id, f.seq]);
    return { w, got, open: w.wires.get(s)?.open };
  };

  it('two hellos of another connection, the second taken while the answer to the first is queued: one welcome, for the second, with the room at the second', () => {
    const { w, got, open } = strangerTwice();
    expect([got, open]).toEqual([[[7, 1]], true]);
    expect(clean(w)).toEqual([]);
  });

  it('a relay that answers each of those hellos: caught', () => {
    const { w, got } = strangerTwice('answerEachHello');
    expect(got).toEqual([
      [5, 0],
      [7, 1],
    ]);
    expect(clean(w)).toContain('echo');
  });
});

describe('MODEL handshake: pinned schedules for suspension, timeout and displacement', () => {
  const suspendThenCrash = (mutant?: Mutant, deltaBySeqOnly = true) => {
    const w = pinned({ deltaBySeqOnly, ...(mutant ? { mutant } : {}) });
    w.fates.set('A@1', 'admit');
    w.open();
    w.settle();
    w.mint();
    w.settle();
    w.drop();
    w.cut();
    w.peer();
    w.open();
    w.consume(2, false);
    w.persist();
    w.drain();
    const at = w.outs.length;
    w.deliver(2);
    w.fates.set('A@2', 'admit');
    w.mint();
    w.direct();
    w.deliver(2);
    const suspended = w.outs.length;
    w.crash();
    w.open();
    return { w, during: w.outs.slice(at, suspended).map((x) => x.e) };
  };

  it('under a relay outside the rules that picks the kind by sequence alone, an unusable delta suspends the client; a crash during the suspension leaves a reboot that asks for a snapshot, and the write made while suspended leaves only after the reboot installs; only the law that every welcome is usable breaks', () => {
    const { w, during } = suspendThenCrash();
    expect(w.reached.has('unusable')).toBe(true);
    expect(w.reached.has('crashWhileSuspended')).toBe(true);
    expect(during).toEqual([{ t: 'minted', key: 'A@2' }]);
    const reboot = w.hellos.filter((h) => h.boot === 2);
    expect(reboot.map((h) => h.named)).toEqual([false]);
    w.settle();
    const installed = w.outs.findIndex(
      (x) => x.boot === 2 && x.e.t === 'installed',
    );
    const sent = w.outs.findIndex((x) => x.e.t === 'sent' && x.e.key === 'A@2');
    expect(installed).toBeGreaterThan(-1);
    expect(sent).toBeGreaterThan(installed);
    expect(w.ready()).toBe(true);
    expect(clean(w)).toEqual(['usable']);
  });

  it('the faithful relay answers the same hello, which names an instance the room no longer holds, with a snapshot: nothing suspends', () => {
    const { w, during } = suspendThenCrash(undefined, false);
    expect(w.reached.has('unusable')).toBe(false);
    expect(
      during.flatMap((e) =>
        e.t === 'installed' || e.t === 'sent' || e.t === 'direct' ? [e.t] : [],
      ),
    ).toEqual(['installed', 'sent', 'direct']);
    expect(clean(w)).toEqual([]);
  });

  const unpromptedDuringSuspension = (
    over: Partial<Cfg> = {},
    probe = false,
  ) => {
    const w = pinned({ deltaBySeqOnly: true, ...over });
    w.fates.set('A@1', 'admit');
    w.fates.set('A@2', 'admit');
    w.open();
    w.settle();
    w.mint();
    w.settle();
    w.drop();
    w.cut();
    w.peer();
    w.open();
    w.consume(2, false);
    w.persist();
    w.drain();
    w.deliver(2);
    w.mint();
    w.direct();
    w.cut();
    w.persist();
    w.drain();
    w.deliver(2);
    const at = w.outs.length;
    w.deliver(2);
    const after = {
      outs: w.outs.slice(at).map((x) => x.e.t),
      ready: w.ready(),
      asks: probe ? debtProbe(w) : unanswered(w, 2),
    };
    w.settle();
    return { w, after };
  };

  it('under a relay outside the rules that picks the kind by sequence alone, an unprompted snapshot that installs during a suspension ends the suspension at once, releasing the held direct and the write recorded behind the tail, but leaves the debt open until the answer to the later hello', () => {
    for (const forge of [false, true]) {
      const { w, after } = unpromptedDuringSuspension({ forge });
      expect(w.reached.has('unusable')).toBe(true);
      expect(w.reached.has('unpromptedEndsSuspension')).toBe(true);
      expect(after).toEqual({
        outs: ['installed', 'direct', 'sent'],
        ready: false,
        asks: [2],
      });
      expect(unpromptedDuringSuspension({ forge }, true).after.asks).toBe(
        'asks for a snapshot',
      );
      expect(w.ready()).toBe(true);
      expect(clean(w)).toEqual(forge ? ['echo', 'usable'] : ['usable']);
    }
  });

  const suspendLive = (mutant?: Mutant) => {
    const w = pinned({ cutDelta: true, ...(mutant ? { mutant } : {}) });
    w.fates.set('A@1', 'admit');
    w.open();
    w.settle();
    w.cut();
    w.persist();
    w.drain();
    w.deliver(1);
    const at = w.outs.length;
    w.mint();
    w.direct();
    w.deliver(1);
    const during = w.outs.slice(at).map((x) => x.e.t);
    const asking = unanswered(w, 1);
    w.settle();
    return { w, during, asking };
  };

  it('a relay outside the rules serves the unprompted cut welcome as a delta of an instance the client does not hold: the client suspends a connection that is already live, a write made then is recorded and not sent, a direct is held, the client asks for a snapshot, and both leave when it installs; only the three laws of the faithful relay break', () => {
    const { w, during, asking } = suspendLive();
    expect(w.reached.has('suspendedWhileLive')).toBe(true);
    expect(deliveredWelcomes(w, 1)[1].variant).toBe('delta');
    expect(during).toEqual(['minted']);
    expect(asking).toEqual([2]);
    expect(outsOf(w, 'installed')).toHaveLength(2);
    expect(outsOf(w, 'direct')).toHaveLength(1);
    expect(outsOf(w, 'sent')).toEqual([{ t: 'sent', key: 'A@1', wire: 1 }]);
    expect(w.ready()).toBe(true);
    expect(clean(w)).toEqual([
      'suspendsOnAnswer',
      'unpromptedSnapshot',
      'usable',
    ]);
  });

  const insideFlush = (mutant?: Mutant) => {
    const w = pinned({
      sync: true,
      cutDelta: true,
      ...(mutant ? { mutant } : {}),
    });
    w.fates.set('A@1', 'admit');
    w.fates.set('A@2', 'admit');
    w.open();
    w.drop();
    w.mint();
    w.mint();
    w.peer();
    w.open();
    w.cut();
    w.persist();
    w.peer();
    w.release();
    const at = w.outs.length;
    w.deliverClient();
    const sent = w.outs
      .slice(at)
      .flatMap(({ e }) =>
        e.t === 'sent' ? [e.key] : e.t === 'installed' ? ['installed'] : [],
      );
    return { w, sent };
  };

  it('under that relay on a synchronous transport, the first send of a flush delivers the unprompted delta inside the send and suspends the client: the rest of the tail stays unsent until the snapshot installs', () => {
    const { w, sent } = insideFlush();
    expect(w.reached.has('suspendedInsideSend')).toBe(true);
    expect(sent).toEqual(['A@1']);
    expect(clean(w)).toEqual([
      'suspendsOnAnswer',
      'unpromptedSnapshot',
      'usable',
    ]);
    const order = w.outs.flatMap(({ e }) =>
      e.t === 'installed' || (e.t === 'sent' && e.key === 'A@2') ? [e.t] : [],
    );
    expect(order.slice(-2)).toEqual(['installed', 'sent']);
    expect(w.ready()).toBe(true);
  });

  it('a flush that checks for a suspension only before its first send sends the next write while suspended: caught', () => {
    const { w, sent } = insideFlush('flushOnce');
    expect(sent).toEqual(['A@1', 'A@2']);
    expect(clean(w)).toContain('suspended');
  });

  it('under that relay, a client whose suspension does not stop sends on a live connection: caught', () => {
    const { w, during } = suspendLive('liveIgnoresSuspension');
    expect(during).toEqual(['minted', 'sent', 'direct']);
    expect(clean(w)).toContain('suspended');
  });

  it('ending the suspension only on the answer ignores the unprompted snapshot: caught', () => {
    const { w, after } = unpromptedDuringSuspension({
      mutant: 'suspendUntilAnswer',
    });
    expect(after.outs).toEqual([]);
    expect(clean(w)).toContain('installs');
  });

  const rebootDuringSuspension = (mutant?: Mutant) => {
    const w = pinned({ deltaBySeqOnly: true, ...(mutant ? { mutant } : {}) });
    w.fates.set('A@1', 'admit');
    w.fates.set('A@2', 'admit');
    w.open();
    w.settle();
    const adopted = deliveredWelcomes(w, 1)[0];
    w.mint();
    w.settle();
    w.drop();
    w.cut();
    w.peer();
    w.open();
    w.consume(2, false);
    w.persist();
    w.drain();
    w.deliver(2);
    w.mint();
    w.tick(10_000);
    const before = { asking: unanswered(w, 2), ready: w.ready() };
    w.crash();
    const booted = outsOf(w, 'booted').at(-1);
    w.open();
    w.tick(6_000);
    const reboot = w.hellos.filter((h) => h.boot === 2);
    const after = {
      hellos: reboot.map((h) => [h.wire, h.id, h.named]),
      open: w.wires.get(3)?.open,
      sent: outsOf(w, 'sent').length,
    };
    w.settle();
    return { w, adopted, before, booted, after };
  };

  it('under a relay outside the rules that picks the kind by sequence alone, a reboot loses request ids, the debt, the suspension and the hello timers, and keeps the generation its journal adopted: it reports that generation, its first hello is id 1 and names no sequence, an unanswered hello of the crashed boot does not time it out, and once its snapshot installs the write held by the suspension leaves', () => {
    const { w, adopted, before, booted, after } = rebootDuringSuspension();
    expect(before).toEqual({ asking: [2], ready: false });
    expect(booted).toEqual({
      t: 'booted',
      adopted: {
        lineage: adopted.lineage,
        inst: adopted.inst,
        index: adopted.index,
        replayBase: adopted.replayBase,
      },
    });
    expect(after).toEqual({ hellos: [[3, 1, false]], open: true, sent: 1 });
    expect(outsOf(w, 'sent').at(-1)).toMatchObject({ key: 'A@2', wire: 3 });
    expect(w.ready()).toBe(true);
    expect(clean(w)).toEqual(['usable']);
  });

  it('under that relay, through a debt, a suspension and a crash the journal holds only write, acked, judged and adopted records with exactly their fields: no request id, debt threshold, suspension or timer', () => {
    const { w } = rebootDuringSuspension();
    const shapes = new Set(
      w.stored.map((x) => [x.r.k, ...Object.keys(x.r).sort()].join(' ')),
    );
    expect([...shapes].sort()).toEqual([
      'acked k v',
      'adopted index inst k lineage replayBase',
      'write k v',
    ]);
    expect(clean(w)).toEqual(['usable']);
  });

  const installCrash = (mutant?: Mutant) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.fates.set('A@1', 'admit');
    w.open();
    w.settle();
    w.mint();
    w.consume(1, false);
    w.drop();
    w.open();
    w.consume(2, false);
    w.persist();
    w.drain();
    w.deliver(2);
    const rows = deliveredWelcomes(w, 2)[0].rows;
    w.crash();
    const stored = w.stored.map((x) => x.r.k);
    const at = w.sentUp.length;
    w.open();
    w.settle();
    const resent = w.sentUp
      .slice(at)
      .flatMap((f) => (f.k === 'env' ? [`${f.o}@${f.v}`] : []));
    return { w, rows, stored, resent };
  };

  it("an install is one group: a crash right after a delta names a pending write leaves adopted stored together with that write's ack, and the reboot does not send the write again", () => {
    const { w, rows, stored, resent } = installCrash();
    expect(rows).toEqual(['A@1']);
    expect(stored).toEqual(['adopted', 'write', 'adopted', 'acked']);
    expect(resent).toEqual([]);
    expect(clean(w)).toEqual([]);
  });

  it('storing adopted alone and its acks after a later journal step leaves adopted stored without the ack at that crash: caught', () => {
    const { w, stored } = installCrash('splitInstall');
    expect(stored).toEqual(['adopted', 'write', 'adopted']);
    expect(clean(w)).toContain('group');
  });

  it('a client that journals its debt threshold or its suspension: caught', () => {
    for (const [mutant, k] of [
      ['journalDebtMark', 'owed'],
      ['journalSuspension', 'suspended'],
    ] as const) {
      const { w } = rebootDuringSuspension(mutant);
      expect(clean(w)).toContain('stored');
      expect(w.broken.get('stored')).toContain(`"k":"${k}"`);
    }
  });

  it('a reboot that drops the adopted generation of its journal: caught', () => {
    const { w, booted } = rebootDuringSuspension('rebootErasesAdopted');
    expect(booted).toEqual({ t: 'booted' });
    expect(clean(w)).toContain('adopted');
  });

  it('a suspended client that sends its tail on the reconnect, or a reboot that names its journaled generation: caught', () => {
    expect(clean(suspendThenCrash('flushWhileSuspended').w)).toContain(
      'suspended',
    );
    expect(clean(suspendThenCrash('rebootKeepsGeneration').w)).toContain(
      'rebootAsks',
    );
  });

  const boundary = (mutant?: Mutant) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.open();
    w.tick(14_999);
    const before = w.wires.get(1)?.open;
    w.tick(1);
    return { w, before, after: w.wires.get(1)?.open };
  };

  it('a hello unanswered for 14,999 ms keeps its connection open; at 15,000 ms the client resets it', () => {
    const { w, before, after } = boundary();
    expect([before, after]).toEqual([true, false]);
    expect(w.reached.has('timeout')).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  it('a timeout that fires before 15,000 ms, or only after it: caught', () => {
    const short = boundary('shortTimeout');
    expect(short.before).toBe(false);
    expect(clean(short.w)).toContain('timeout');
    const late = boundary('lateTimeout');
    expect([late.before, late.after]).toEqual([true, true]);
    expect(clean(late.w)).toContain('timeout');
  });

  const lateAnswer = (mutant?: Mutant, probe = false) => {
    const w = pinned({ lateFrames: true, ...(mutant ? { mutant } : {}) });
    w.open();
    w.settle();
    w.fates.set('A@1', 'order');
    w.mint();
    w.consume(1, false);
    w.deliver(1);
    w.peer();
    w.consume(1, false);
    w.persist();
    w.drain();
    w.tick(LIMIT_MS);
    w.fates.set('A@2', 'admit');
    w.mint();
    w.open();
    const [outs, hellos] = [w.outs.length, w.hellos.length];
    w.deliver(1);
    w.deliver(1);
    const afterLate = {
      ready: w.ready(),
      asks: probe ? debtProbe(w) : unanswered(w, 2),
      sent: outsOf(w, 'sent').filter(
        (e) => (e as { key: string }).key === 'A@2',
      ).length,
      reports: w.outs.length - outs,
      hellos: w.hellos.length - hellos,
    };
    w.settle();
    return { w, afterLate };
  };

  it("the timeout fires while the answer is on the wire: the late frames reach the client after the reset and change nothing, not a report and not a frame, and the successor connection's answer clears the debt", () => {
    const { w, afterLate } = lateAnswer();
    expect(w.reached.has('timeoutWithAnswerInFlight')).toBe(true);
    expect(w.reached.has('lateFrameWhileConnected')).toBe(true);
    expect(afterLate).toEqual({
      ready: false,
      asks: [1],
      sent: 0,
      reports: 0,
      hellos: 0,
    });
    expect(lateAnswer(undefined, true).afterLate.asks).toBe(
      'asks for a snapshot',
    );
    expect(idsOn(w, 2)).toEqual([1]);
    expect(w.ready()).toBe(true);
    expect(debtProbe(w)).toBe('names its sequence');
    expect(clean(w)).toEqual([]);
  });

  const lateRow = (mutant?: Mutant) => {
    const w = pinned({ lateFrames: true, ...(mutant ? { mutant } : {}) });
    w.open();
    w.settle();
    w.peer();
    w.persist();
    w.drain();
    w.drop();
    w.open();
    w.deliver(1);
    w.drop();
    w.open();
    const named = w.hellos.filter((h) => h.wire === 3).map((h) => h.named);
    return { w, named, seq: (w.sentUp.at(-1) as HelloF).seq };
  };

  it('a row still on the wire when the client dropped its connection arrives late and does not move the sequence the next hello names', () => {
    const { w, named, seq } = lateRow();
    expect(w.reached.has('lateRowAhead')).toBe(true);
    expect([named, seq]).toEqual([[true], 0]);
    expect(clean(w)).toEqual([]);
  });

  it('a client that applies the late row names a sequence it never received on an open connection: caught', () => {
    const { w, seq } = lateRow('applyLateRows');
    expect(seq).toBe(1);
    expect(clean(w)).toContain('stale');
  });

  it('a client that acts on the late answer goes live on the successor before its answer: caught', () => {
    const { w, afterLate } = lateAnswer('staleFrames');
    expect(afterLate.sent).toBe(1);
    expect(clean(w)).toEqual(expect.arrayContaining(['stale', 'firstWelcome']));
  });

  const zombie = (over: Partial<Cfg> = {}, journal = false) => {
    const w = pinned(over);
    w.open();
    w.settle();
    w.fates.set('A@1', 'order');
    w.fates.set('A@2', 'admit');
    w.fates.set('A@3', 'admit');
    w.mint();
    w.mint();
    w.consume(1, false);
    w.deliver(1);
    w.mint();
    const buffered = w.wires.get(1)?.up.map((x) => x.f.k);
    if (journal) w.journal();
    w.crash();
    const mark = w.emitted.length;
    w.open();
    w.consume(2, false);
    w.persist();
    w.drain();
    w.deliver(2);
    while (w.wires.get(2)?.up.length) w.consume(2, false);
    const stored = w.relay.stored.length;
    w.consume(1, false);
    const afterDisplacedWrite = w.relay.stored.length - stored;
    w.consume(1, false);
    w.consume(1, false);
    while (w.wires.get(2)?.down.length) w.deliver(2);
    w.settle();
    const toCrashed = () =>
      w.emitted
        .slice(mark)
        .filter((e) => e.wire === 1)
        .map((e) => e.f);
    const admits = () =>
      w.relay.stored.flatMap((r) => (r.k === 'admit' ? [r.key] : []));
    return { w, buffered, afterDisplacedWrite, toCrashed, admits };
  };

  const kinds = (fs: readonly Down[]) =>
    fs.map((f) =>
      f.k === 'answer'
        ? f.reason
        : f.k === 'reject'
          ? `reject ${f.reason}`
          : f.k,
    );
  const rebootWires = (w: World) => [
    ...new Set(w.hellos.filter((h) => h.boot === 2).map((h) => h.wire)),
  ];

  it("a reboot while the crashed boot's connection holds a buffered write, hello and write: the crashed boot's connection is told it was displaced, its first write is not admitted, its hello retakes the seat, its last write hears duplicate, and every write is admitted once", () => {
    const { w, buffered, afterDisplacedWrite, toCrashed, admits } = zombie();
    expect(buffered).toEqual(['env', 'hello', 'env']);
    expect(afterDisplacedWrite).toBe(0);
    expect(w.reached.has('retake')).toBe(true);
    expect(kinds(toCrashed())).toEqual([
      'reject displaced',
      'welcome',
      'duplicate',
    ]);
    expect(clean(w)).toEqual([]);
    expect(admits().sort()).toEqual(['A@2', 'A@3']);
    expect(w.ready()).toBe(true);
  });

  it("a reboot whose seat the crashed boot's buffered hello retook is told it was displaced, resets, reconnects and takes its seat back, and its writes settle", () => {
    const { w } = zombie({}, true);
    const told = w.delivered.filter((e) => e.wire === 2).map((e) => e.f);
    expect(kinds(told).at(-1)).toBe('reject displaced');
    expect(w.reached.has('toldDisplaced')).toBe(true);
    expect(clean(w)).toEqual([]);
    expect(rebootWires(w)).toEqual([2, 3]);
    expect(w.ready()).toBe(true);
  });

  it('a relay that neither tells nor closes the displaced connection leaves that reboot connected without a seat, waiting forever: caught', () => {
    const { w } = zombie({ mutant: 'silentDisplace' }, true);
    expect(clean(w)).toContain('seated');
    expect(rebootWires(w)).toEqual([2]);
  });

  it("a relay that ignores the crashed boot's buffered hello on its displaced connection: caught", () => {
    const { w, toCrashed } = zombie({ mutant: 'noRetake' });
    expect(kinds(toCrashed())).toEqual(['reject displaced']);
    expect(clean(w)).toContain('told');
  });

  it('without the duplicate check the write after the retake is admitted a second time; without displacement the displaced write is admitted: caught', () => {
    expect(clean(zombie({ mutant: 'noDuplicateCheck' }).w)).toContain(
      'admittedOnce',
    );
    expect(clean(zombie({ mutant: 'noDisplace' }).w)).toContain('displaced');
  });
});

// the client's open connection of the current boot
const clientWireOf = (w: World): number | undefined =>
  [...w.wires.values()].filter((x) => x.owner === w.boot && x.open).at(-1)?.id;
// a relay that answers each hello `after` ms after it was sent (it leaves the hello buffered until then): per
// connection, how long its hello waited before the client closed it, or 'heard' when the answer came in time
const slowRelay = (
  after: number,
  rounds: number,
  over: Partial<Cfg> = {},
  w: World = pinned(over),
) => {
  const waits: (number | 'heard')[] = [];
  for (let round = 0; round < rounds && !w.ready(); round++) {
    w.open();
    const wire = clientWireOf(w) as number;
    const sent = w.time;
    while (w.wires.get(wire)?.open && w.time - sent < after) w.tick(500);
    if (w.wires.get(wire)?.open) {
      w.settle();
      waits.push('heard');
    } else waits.push(w.time - sent);
  }
  return { w, waits };
};
const SHORT = { handshake: { timeoutMs: 1_000, maxTimeoutMs: 4_000 } };

describe('MODEL handshake: pinned schedules for the settable, growing hello timeout', () => {
  it('a relay that answers 20 seconds after each hello is heard on the second hello: the first is closed at 15 seconds, the second waits up to 30', () => {
    const { w, waits } = slowRelay(20_000, 5);
    expect(waits).toEqual([15_000, 'heard']);
    expect(w.ready()).toBe(true);
    expect(w.reached.has('timeoutGrown')).toBe(false);
    expect(clean(w)).toEqual([]);
  });

  it('a limit that never grows, or a count of timeouts that a new connection resets, never hears that relay: caught', () => {
    for (const mutant of ['fixedLimit', 'resetOnOpen'] as const) {
      const { w, waits } = slowRelay(20_000, 5, { mutant });
      expect(waits).toEqual([15_000, 15_000, 15_000, 15_000, 15_000]);
      expect(w.ready()).toBe(false);
      expect(clean(w)).toContain('timeout');
    }
  });

  it('a relay that answers 100 seconds after each hello is heard on the fourth: 15, 30 and 60 seconds, then up to 120', () => {
    const { w, waits } = slowRelay(100_000, 6);
    expect(waits).toEqual([15_000, 30_000, 60_000, 'heard']);
    expect(w.reached.has('timeoutGrown')).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  it('a relay that answers 130 seconds after each hello is never heard: the limit stops at the 120 second cap and the client resets at that pace', () => {
    const { w, waits } = slowRelay(130_000, 7);
    expect(waits).toEqual([
      15_000, 30_000, 60_000, 120_000, 120_000, 120_000, 120_000,
    ]);
    expect(w.ready()).toBe(false);
    expect(w.reached.has('timeoutCapped')).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  it('a limit that passes the cap waits 240 seconds on the fifth hello and so hears that relay: caught', () => {
    const { w, waits } = slowRelay(130_000, 7, { mutant: 'ignoreCap' });
    expect(waits).toEqual([15_000, 30_000, 60_000, 120_000, 'heard']);
    expect(clean(w)).toContain('timeout');
  });

  it('settings other than the defaults: with 1,000 and 4,000 a relay answering after 3 seconds is heard on the third hello, one answering after 5 seconds never, at a 4 second pace; with only timeoutMs 2,000 the cap stays 120 seconds', () => {
    const three = slowRelay(3_000, 6, SHORT);
    expect(three.waits).toEqual([1_000, 2_000, 'heard']);
    expect(clean(three.w)).toEqual([]);
    const five = slowRelay(5_000, 6, SHORT);
    expect(five.waits).toEqual([1_000, 2_000, 4_000, 4_000, 4_000, 4_000]);
    expect(five.w.ready()).toBe(false);
    expect(clean(five.w)).toEqual([]);
    const base = slowRelay(100_000, 8, { handshake: { timeoutMs: 2_000 } });
    expect(base.waits).toEqual([
      2_000,
      4_000,
      8_000,
      16_000,
      32_000,
      64_000,
      'heard',
    ]);
    expect(clean(base.w)).toEqual([]);
  });

  const jittered = (mutant?: Mutant) => {
    const w = pinned({ jitter: true, ...(mutant ? { mutant } : {}) });
    w.jitterPlan = [1];
    w.open();
    w.tick(15_000);
    const atLimit = w.wires.get(1)?.open;
    w.tick(99);
    const before = w.wires.get(1)?.open;
    w.tick(1);
    return { w, open: [atLimit, before, w.wires.get(1)?.open] };
  };

  it("jitter is added on top and bounded by the reconnect backoff's jitter bound of 100 ms: a hello with the full jitter is still open at 15,000 and 15,099 ms and closed at 15,100, never earlier", () => {
    const { w, open } = jittered();
    expect(open).toEqual([true, true, false]);
    expect(clean(w)).toEqual([]);
  });

  it('jitter past that bound keeps the hello open at its limit plus 100 ms: caught', () => {
    const { w, open } = jittered('jitterPastBound');
    expect(open).toEqual([true, true, true]);
    expect(clean(w)).toContain('timeout');
  });

  const rebootBetween = (reboot: boolean) => {
    const first = slowRelay(20_000, 1);
    if (reboot) first.w.crash();
    return slowRelay(20_000, 1, {}, first.w);
  };

  it('a reboot between timeouts starts again at the base: after one timeout the next hello waits 30 seconds, after one timeout and a crash only 15', () => {
    expect(rebootBetween(false).waits).toEqual(['heard']);
    const { w, waits } = rebootBetween(true);
    expect(waits).toEqual([15_000]);
    expect(w.reached.has('timeoutResetByReboot')).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  const answerBetween = (mutant?: Mutant) => {
    const first = slowRelay(20_000, 3, mutant ? { mutant } : {});
    first.w.drop();
    const second = slowRelay(40_000, 1, {}, first.w);
    return { w: second.w, waits: [...first.waits, ...second.waits] };
  };

  it('an answered hello between timeouts resets the count: a timeout, an answer, a drop, and the next unanswered hello is closed at 15 seconds again', () => {
    const { w, waits } = answerBetween();
    expect(waits).toEqual([15_000, 'heard', 15_000]);
    expect(w.reached.has('timeoutResetByAnswer')).toBe(true);
    expect(clean(w)).toEqual([]);
  });

  const upToDateBetween = (mutant?: Mutant) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.open();
    w.settle();
    w.drop();
    const waits = slowRelay(20_000, 2, {}, w).waits;
    const named = w.hellos.slice(-2).map((h) => h.named);
    const answer = deliveredWelcomes(w, clientWireOf(w) as number).map(
      (f) => f.variant,
    );
    w.drop();
    waits.push(...slowRelay(40_000, 1, {}, w).waits);
    return { w, waits, named, answer };
  };

  it('an up-to-date answer to a named hello is an answered hello that installs (it adopts its generation, as a usable delta does): it resets the count as a snapshot does', () => {
    const { w, waits, named, answer } = upToDateBetween();
    expect(named).toEqual([true, true]);
    expect(answer).toEqual(['up-to-date']);
    expect(waits).toEqual([15_000, 'heard', 15_000]);
    expect(clean(w)).toEqual([]);
    expect(clean(upToDateBetween('noResetOnAnswer').w)).toContain('timeout');
  });

  it('a count that an answered hello does not reset closes that hello only at 30 seconds: caught', () => {
    const { w, waits } = answerBetween('noResetOnAnswer');
    expect(waits).toEqual([15_000, 'heard', 30_000]);
    expect(clean(w)).toContain('timeout');
  });

  // a timeout; the next connection's named hello is answered by a delta of a newer instance (unusable: it
  // suspends, raises a debt and sends a snapshot hello); an unprompted cut snapshot installs; that snapshot
  // hello is never answered and times out; the next connection's hello is timed
  const unpromptedBetween = (mutant?: Mutant) => {
    const w = pinned({ deltaBySeqOnly: true, ...(mutant ? { mutant } : {}) });
    w.open();
    w.settle();
    w.drop();
    w.cut();
    w.open();
    w.tick(15_000);
    w.open();
    const wire = clientWireOf(w) as number;
    w.processClient();
    w.persist();
    w.drain();
    w.deliverClient();
    const suspendedAsk = unanswered(w, wire);
    w.cut();
    w.persist();
    w.drain();
    w.deliverClient();
    const installs = outsOf(w, 'installed').length;
    const sent = w.time;
    while (w.wires.get(wire)?.open && w.time - sent < 70_000) w.tick(500);
    const second = w.time - sent;
    const third = slowRelay(70_000, 1, {}, w);
    return { w, suspendedAsk, installs, waits: [second, ...third.waits] };
  };

  it('an unprompted welcome between timeouts does not reset the count: under a relay outside the rules that picks the kind by sequence alone, after a timeout, an unusable answer and an unprompted snapshot that installs, the waiting snapshot hello is closed at 30 seconds and the next hello at 60', () => {
    const { w, suspendedAsk, installs, waits } = unpromptedBetween();
    expect(suspendedAsk).toEqual([2]);
    expect(installs).toBe(2);
    expect(waits).toEqual([30_000, 60_000]);
    expect(w.reached.has('unpromptedAfterTimeout')).toBe(true);
    expect(clean(w)).toEqual(['usable']);
  });

  it('a count that an unprompted welcome resets closes the next hello at 30 seconds: caught', () => {
    const { w, waits } = unpromptedBetween('resetOnUnprompted');
    expect(waits).toEqual([30_000, 30_000]);
    expect(clean(w)).toContain('timeout');
  });
});

describe('MODEL handshake: what happens without the fairness the liveness laws assume', () => {
  const clientWires = (w: World) =>
    [...w.wires.values()].filter((x) => x.owner !== null).length;
  const deliverAll = (w: World) => {
    for (const x of w.wires.values()) while (x.down.length) w.deliver(x.id);
  };

  it('a relay that always answers 130 seconds after a hello, past the 120 second cap, never lets the client become ready: the limit grows to the cap and every connection is then reset at the capped pace before its answer arrives; once the relay answers in time the client is ready', () => {
    const w = pinned();
    w.open();
    w.settle();
    w.fates.set('A@1', 'order');
    w.mint();
    w.consume(1, false);
    w.deliver(1);
    let ready = 0;
    const waits: number[] = [];
    for (let round = 0; round < 20; round++) {
      w.peer();
      w.open();
      const wire = clientWireOf(w) as number;
      const sent = w.time;
      w.processClient();
      w.processClient();
      while (w.wires.get(wire)?.open && w.time - sent < 130_000) w.tick(1_000);
      waits.push(w.time - sent);
      w.persist();
      w.drain();
      deliverAll(w);
      if (w.ready()) ready++;
    }
    expect(waits).toEqual([
      15_000,
      30_000,
      60_000,
      ...Array<number>(17).fill(120_000),
    ]);
    expect([ready, clientWires(w)]).toEqual([0, 20]);
    expect([...w.broken.keys()]).toEqual([]);
    expect(clean(w)).toEqual([]);
    expect(w.ready()).toBe(true);
  });

  it('a new debt in every round, each raised before the answer to the previous one arrives, keeps a snapshot owed in every round; it clears as soon as the debts stop', () => {
    const w = pinned();
    w.open();
    w.settle();
    let ready = 0;
    let asking = 0;
    for (let round = 1; round <= 20; round++) {
      w.fates.set(`A@${round}`, 'admit');
      w.mint();
      w.cut();
      while (w.wires.get(1)?.up.length) w.processClient();
      w.deliverClient();
      w.persist();
      w.drain();
      deliverAll(w);
      if (w.ready()) ready++;
      if (unanswered(w, 1).length) asking++;
    }
    expect([ready, asking]).toEqual([0, 20]);
    expect(w.reached.has('secondDebt')).toBe(true);
    expect([...w.broken.keys()]).toEqual([]);
    expect(clean(w)).toEqual([]);
    expect(w.ready()).toBe(true);
    expect(pendingOf(w)).toBe(0);
  });

  it('two live boots of one origin cannot be expressed here: after a crash the old boot sends nothing and opens nothing, and its connection keeps only the frames it had already buffered', () => {
    const w = pinned();
    w.open();
    w.settle();
    w.mint();
    const old = w.client;
    w.crash();
    const [up, wires] = [w.sentUp.length, w.wires.size];
    old.mint();
    old.drop();
    old.open();
    expect([w.sentUp.length, w.wires.size]).toEqual([up, wires]);
    expect(w.wires.get(1)?.up.map((x) => x.f.k)).toEqual(['env']);
    w.open();
    expect(clean(w)).toEqual([]);
    expect(w.ready()).toBe(true);
  });
});

describe('MODEL handshake: pinned schedules for malformed hellos, forged ids and emptiness', () => {
  const strangers = (mutant?: Mutant) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.open();
    w.settle();
    const got: Record<string, string[]> = {};
    const strangerSaid = (kind: string, ids: readonly unknown[]) => {
      const s = w.stranger('S', ids);
      while (w.wires.get(s)?.up.length) w.consume(s, false);
      w.settle();
      got[`${kind} ${JSON.stringify(ids)} from S`] = w.emitted
        .filter((e) => e.wire === s)
        .map((e) => (e.f.k === 'reject' ? `reject ${e.f.reason}` : e.f.k));
    };
    for (const kind of ID_KINDS) {
      BAD_IDS[kind].forEach((ids) => strangerSaid(kind, ids));
      const s = w.stranger(ORIGIN, badIds(kind, 0));
      w.consume(s, false);
      if (kind === 'repeated' || kind === 'lower') {
        w.deliverClient();
        w.open();
        w.processClient();
      }
      w.consume(s, false);
      w.settle();
      got[`${kind} from A`] = w.emitted
        .filter((e) => e.wire === s)
        .map((e) => (e.f.k === 'reject' ? `reject ${e.f.reason}` : e.f.k));
    }
    w.peer();
    w.cut();
    w.settle();
    const told = w.emitted.filter(
      (e) =>
        w.wires.get(e.wire)?.owner !== null &&
        e.f.k === 'reject' &&
        e.f.reason === 'displaced',
    ).length;
    return { w, got, told };
  };

  it('a hello whose id is missing, of the wrong type, NaN, infinite, fractional, zero, negative, unsafe, repeated or lower is answered malformed at once, joins nothing and displaces nobody, from a stranger and from the origin whose seat the client holds', () => {
    const { w, got, told } = strangers();
    for (const kind of ID_KINDS) {
      expect(w.reached.has(`malformed ${kind} from a stranger`)).toBe(true);
      expect(w.reached.has(`malformed ${kind} from the seated origin`)).toBe(
        true,
      );
      for (const ids of BAD_IDS[kind])
        expect(got[`${kind} ${JSON.stringify(ids)} from S`]).toEqual([
          'reject malformed',
        ]);
      expect(got[`${kind} from A`]).toEqual(
        kind === 'repeated' || kind === 'lower'
          ? ['reject displaced', 'reject malformed']
          : ['reject malformed'],
      );
    }
    expect(told).toBe(2);
    expect(clean(w)).toEqual([]);
    expect(w.ready()).toBe(true);
  });

  it('a relay that admits a hello without an id, with a NaN id or with a repeated id, or that lets a malformed hello displace the seat of its origin: caught', () => {
    expect(clean(strangers('acceptMissingId').w)).toContain('malformed');
    expect(clean(strangers('acceptNaN').w)).toContain('malformed');
    expect(clean(strangers('acceptRepeated').w)).toContain('malformed');
    expect(clean(strangers('maxIdOnFirstHello').w)).toContain('malformed');
    const c07 = strangers('malformedDisplaces');
    expect(c07.told).toBeGreaterThan(2);
    expect(clean(c07.w)).toEqual(expect.arrayContaining(['malformed', 'told']));
  });

  const forged = (mutant?: Mutant, probe = false) => {
    const w = pinned({ forge: true, ...(mutant ? { mutant } : {}) });
    w.open();
    w.settle();
    w.fates.set('A@1', 'order');
    w.mint();
    w.consume(1, false);
    w.deliver(1);
    w.cut();
    w.persist();
    w.drain();
    w.deliver(1);
    return {
      w,
      after: {
        ready: w.ready(),
        id: welcomesTo(w, 1).at(-1)?.id,
        asks: probe ? debtProbe(w) : unanswered(w, 1),
      },
    };
  };

  it('an unprompted welcome with a forged id installs as unprompted and clears no debt; only the forging relay law breaks', () => {
    const { w, after } = forged();
    expect(after).toEqual({ ready: false, id: 1001, asks: [2] });
    expect(forged(undefined, true).after.asks).toBe('asks for a snapshot');
    expect(w.reached.has('invalidIdIgnored')).toBe(true);
    expect(clean(w)).toEqual(['echo']);
    expect(w.ready()).toBe(true);
  });

  it('a client that trusts the forged id clears its debt: caught', () => {
    const { w, after } = forged('noValidate');
    expect(after.ready).toBe(true);
    expect(forged('noValidate', true).after.asks).toBe('names its sequence');
    expect(clean(w)).toContain('laterAnswer');
  });

  const firstRefused = (mutant?: Mutant) => {
    const w = pinned({ ...(mutant ? { mutant } : {}) });
    w.open();
    w.settle();
    w.fates.set('A@1', 'row');
    w.mint();
    w.settle();
    return w;
  };

  it('a room whose first write was refused is at sequence 1 and still empty, and the client acts on the field, not the sequence', () => {
    const w = firstRefused();
    const last = welcomesTo(w, 1).at(-1) as WelcomeF;
    expect([last.seq, last.empty]).toEqual([1, true]);
    expect(outsOf(w, 'installed').at(-1)).toEqual({
      t: 'installed',
      inst: last.inst,
      empty: true,
    });
    expect(clean(w)).toEqual([]);
  });

  it('inferring emptiness from sequence 0 is caught', () => {
    expect(clean(firstRefused('emptyBySeq'))).toContain('empty');
  });

  // the client fed a reject directly, then asked to open again
  const told = (reason: 'malformed' | 'displaced', mutant?: Mutant) => {
    const wires: number[] = [];
    const sent: (HelloF | EnvF)[] = [];
    const client = new Client(
      cfgWith(mutant ? { mutant } : {}),
      {
        open: () => wires.push(wires.length + 1),
        close: () => undefined,
        send: (_wire, f) => sent.push(f),
        now: () => 0,
        jitter: () => 0,
        out: () => undefined,
        store: () => undefined,
        group: () => undefined,
        hook: () => false,
      },
      ORIGIN,
      [],
    );
    client.open();
    client.receive(1, { k: 'reject', reason });
    client.open();
    return {
      wires: wires.length,
      hellos: sent.filter((f) => f.k === 'hello').length,
    };
  };

  it("a 'malformed' reject is terminal: the client opens no connection after it; a 'displaced' reject resets and the client reconnects", () => {
    expect(told('malformed')).toEqual({ wires: 1, hellos: 1 });
    expect(told('displaced')).toEqual({ wires: 2, hellos: 2 });
  });

  it("a client that reconnects after a 'malformed' reject: caught", () => {
    expect(told('malformed', 'malformedResets')).toEqual({
      wires: 2,
      hellos: 2,
    });
  });
});
