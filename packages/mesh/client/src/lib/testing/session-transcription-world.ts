import { createWatch } from '@angular/core/primitives/signals';
import {
  checkEnvelope,
  pathKey,
  type ClientMsg,
  type Hlc,
  type RegisterCheckpoint,
  type ServerMsg,
  type SyncSibling,
} from '@mmstack/mesh-protocol';
import {
  compareHlc,
  createHlcClock,
  createStoreContext,
  OP_PROTO_VERSION,
  opSync,
  store,
  validateEnvelope,
  type JournalEntry,
  type JournalStore,
  type OpEnvelope,
  type OpLogDriver,
  type OpSync,
  type SyncOp,
} from '@mmstack/primitives/core';
import { meshSession, type MeshSession, type UnstoredReason } from '../session';
import {
  bootHold,
  judgeIncompatible,
  mintHeld,
  openSessionJournal,
  restoreEngine,
  type OpenedJournal,
} from '../session-boot';
import {
  floorAt,
  foldJournal,
  type Intent,
  type JournalRecord,
} from '../session-journal';
import type { SessionJournal } from '../session-journal-handle';
import type { MeshTransport } from '../transport';
import {
  Client,
  clientFold,
  initialState,
  keyOf,
  newStorage,
  PATHS,
  ToyJournal,
  World,
  type Act,
  type AppPlan,
  type Cfg,
  type Down,
  type Entry,
  type Gen,
  type Link,
  type Path,
  type Rec,
  type S,
  type Stamp,
  type Up,
  type Verdict,
  type Waiter,
  type Welcome,
  type Write,
} from './session-journal-model';

// The adapter of the transcription suite (`session.model.transcription.spec.ts`): a world of the client model whose client
// is the real one (`meshSession` over `createJournal` over a store that IS the world's storage, the real `opSync`
// with the journal's floors, the boot through `session-boot.ts`). It translates between the model's encoding and the
// real one and decides nothing: every send, verdict, record and answer is the real client's. A step it cannot
// translate throws `Unmappable`, which cuts the run there.

export class Unmappable extends Error {}

const ROOM = 'r';
const WRITER = 'w';
const KEY = 'out';
const PEER = 'z';
const NOW = 1000;

type Doc = Record<string, unknown>;
type Meta = { readonly boot: number; readonly schemaOk: boolean };
type Minted = {
  readonly env: OpEnvelope;
  readonly intent: Intent | null;
  readonly boot: number;
};

const dotText = (origin: string, h: Hlc): string => `${origin}|${h.p}|${h.l}`;
const valueOf = (env: OpEnvelope): unknown => {
  const op = env.ops[0];
  return op?.kind === 'set' ? op.next : undefined;
};

// what the adapter knows of both encodings, kept across boots by the world
export class Tables {
  readonly toModel = new Map<string, string>();
  readonly toReal = new Map<string, string>();
  readonly minted = new Map<string, Minted>();
  readonly dots = new Map<string, string>();
  readonly values = new Map<string, Meta>();
  readonly contents = new Map<string, string>();
  readonly peers = new Map<string, OpEnvelope>();
  readonly gens = new Map<string, Gen>();
  // the own writes the real fold parked behind a lost seed at their own `write` record
  readonly lostWindow = new Set<string>();
  private tokens = 0;

  token(boot: number, schemaOk: boolean): string {
    const t = `t${++this.tokens}`;
    this.values.set(t, { boot, schemaOk });
    return t;
  }

  name(real: string, model: string): void {
    if (this.toModel.has(real)) return;
    this.toModel.set(real, model);
    this.toReal.set(model, real);
  }

  modelOrigin(real: string): string {
    if (real === PEER) return PEER;
    const m = this.toModel.get(real);
    if (!m) throw new Unmappable(`origin ${real} has no model name`);
    return m;
  }

  realOrigin(model: string): string {
    if (model === PEER) return PEER;
    const r = this.toReal.get(model);
    if (!r) throw new Unmappable(`origin ${model} has no real name`);
    return r;
  }

  keyOfEnv(env: { readonly origin: string; readonly version: number }) {
    return keyOf(this.modelOrigin(env.origin), env.version);
  }

  mint(env: OpEnvelope, intent: Intent | null, boot: number): void {
    const key = this.keyOfEnv(env);
    this.minted.set(key, { env, intent, boot });
    this.dots.set(dotText(env.origin, env.hlc), key);
    this.stampRises(env);
  }

  // the model reads an origin's stamps as its versions: they must rise together, or a welcome's stamps say other than
  // the model's versions. A version minted again (its first mint never stored, so never sent) replaces it and every
  // version minted after it, which share its fate
  private readonly stamps = new Map<string, Map<number, Hlc>>();
  private stampRises(env: OpEnvelope): void {
    const at = this.stamps.get(env.origin) ?? new Map<number, Hlc>();
    this.stamps.set(env.origin, at);
    if (at.has(env.version))
      for (const v of [...at.keys()]) if (v >= env.version) at.delete(v);
    at.set(env.version, env.hlc);
    for (const [v, h] of at) {
      const c = compareHlc(h, env.hlc);
      if ((v < env.version && c >= 0) || (v > env.version && c <= 0))
        throw new Error(
          `stamps of ${env.origin} do not rise with its versions: ${v} at ${dotText(env.origin, h)}, ${env.version} at ${dotText(env.origin, env.hlc)}`,
        );
    }
  }

  gen(inst: string): Gen | null {
    if (inst === '') return null;
    const g = this.gens.get(inst);
    if (!g) throw new Unmappable(`instance ${inst} unknown`);
    return g;
  }

  dotKey(origin: string, h: Hlc): string {
    const k = this.dots.get(dotText(origin, h));
    if (!k) throw new Unmappable(`dot ${dotText(origin, h)} unknown`);
    return k;
  }

  // a peer's write as a real envelope, built from the relay's admission row
  peer(
    key: string,
    row: { path: Path; epoch: number; cites: readonly string[]; v: number },
  ): OpEnvelope {
    const had = this.peers.get(key);
    if (had) return had;
    const hlc: Hlc = { p: 10, l: row.v };
    const op: SyncOp = {
      kind: 'set',
      path: [row.path],
      next: key,
      cites: row.cites.map((k) => this.dotOf(k)),
      epoch: row.epoch,
    };
    const env: OpEnvelope = {
      proto: OP_PROTO_VERSION,
      instance: '',
      origin: PEER,
      writer: PEER,
      version: row.v,
      hlc,
      policyVersion: 0,
      ops: [op],
    };
    this.peers.set(key, env);
    this.dots.set(dotText(PEER, hlc), key);
    this.stampRises(env);
    return env;
  }

  envOf(key: string): OpEnvelope {
    const env = this.minted.get(key)?.env ?? this.peers.get(key);
    if (!env) throw new Unmappable(`no envelope for ${key}`);
    return env;
  }

  dotOf(key: string): { origin: string; hlc: Hlc } {
    const env = this.envOf(key);
    return { origin: env.origin, hlc: env.hlc };
  }

  // a real own envelope as a model write: the model's identity, path, bump flag, epoch, cites, binding, content tag
  write(key: string): Write {
    const m = this.minted.get(key);
    if (!m) throw new Unmappable(`no minted envelope for ${key}`);
    const env = m.env;
    const [o, v] = [this.modelOrigin(env.origin), env.version];
    const g = this.gen(env.instance);
    const bind = {
      inst: env.instance,
      lineage: g?.lineage ?? '',
      index: g?.index ?? -1,
    };
    if (env.seed)
      return {
        o,
        v,
        path: 'p',
        bump: false,
        epoch: 0,
        cites: [],
        ...bind,
        content: `seed:${key}#${m.boot}`,
        schemaOk: true,
        seed: true,
      };
    if (env.ops.length !== 1)
      throw new Unmappable(`${key} has ${env.ops.length} ops`);
    const op = env.ops[0];
    const path = op.path[0] as Path;
    if (op.path.length !== 1 || !PATHS.includes(path) || op.kind !== 'set')
      throw new Unmappable(`${key} writes ${JSON.stringify(op.path)}`);
    const token = String(valueOf(env));
    const meta = this.values.get(token);
    if (!meta) throw new Unmappable(`${key} holds no token`);
    let content = this.contents.get(token);
    if (!content) {
      content = `${key}#${meta.boot}`;
      this.contents.set(token, content);
    }
    return {
      o,
      v,
      path,
      bump: !!m.intent?.bump,
      epoch: op.epoch,
      cites: op.cites.map((d) => this.dotKey(d.origin, d.hlc)),
      ...bind,
      content,
      schemaOk: meta.schemaOk,
    };
  }

  key(origin: string, version: number): string {
    return keyOf(this.modelOrigin(origin), version);
  }

  // a real record as the model's records (a real `seed` is the model's `write` marked seed and its `seed`)
  records(r: JournalRecord): Rec[] {
    switch (r.k) {
      case 'born':
        return [{ k: 'born', origin: this.modelOrigin(r.origin) }];
      case 'write':
        return [{ k: 'write', w: this.write(this.keyOfEnv(r.env)) }];
      case 'seed': {
        const key = this.keyOfEnv(r.env);
        const o = r.env.origin;
        return [
          { k: 'write', w: this.write(key) },
          {
            k: 'seed',
            key,
            carried: r.carried.map((v) => this.key(o, v)),
            conflicts: r.conflicts.map((v) => this.key(o, v)),
            schema: r.schema ?? 0,
          },
        ];
      }
      case 'adopted': {
        const gen: Gen = {
          lineage: r.gen.lineage,
          inst: r.gen.instance,
          index: r.gen.index,
          replayBase: r.gen.replayBase,
        };
        if (!r.evidence) return [{ k: 'adopted', gen }];
        const at = (p: readonly (string | number)[]) =>
          r.evidence?.find((x) => pathKey(x.path) === pathKey(p))?.epoch;
        const evidence: [Path, number][] = [];
        for (const p of PATHS) {
          const e = at([p]) ?? at([]);
          if (e !== undefined) evidence.push([p, e]);
        }
        return [{ k: 'adopted', gen, evidence }];
      }
      case 'acked':
        return [
          {
            k: 'acked',
            key: this.key(r.origin, r.version),
            ...(r.receipt ? { receipt: true as const } : {}),
          },
        ];
      case 'judged':
        if (r.verdict === 'incompatible')
          throw new Unmappable('a write judged incompatible');
        return [
          {
            k: 'judged',
            key: this.key(r.origin, r.version),
            verdict: r.verdict as Verdict,
          },
        ];
      case 'answered':
        return [
          {
            k: 'answered',
            key: this.key(r.origin, r.version),
            how: r.how,
            replacement:
              r.replacement === null ? null : this.key(r.origin, r.replacement),
          },
        ];
      case 'reported':
        if (r.verdict === 'incompatible')
          throw new Unmappable('a write reported incompatible');
        return [
          {
            k: 'reported',
            key: this.key(r.origin, r.version),
            verdict: r.verdict as Verdict,
          },
        ];
    }
  }
}

const REASON_VERDICT: Record<UnstoredReason, Verdict> = {
  generation: 'discarded',
  schema: 'schema',
  order: 'order',
  compacting: 'compacting',
  incompatible: 'discarded',
  expired: 'discarded',
};

type StoredBatch = {
  readonly seq: number;
  readonly records?: readonly JournalRecord[];
  readonly clear?: true;
};
type Held = {
  readonly rank: number;
  readonly value: { readonly batches: readonly StoredBatch[] };
  readonly batch: StoredBatch;
  readonly resolve: (stored: boolean) => void;
  readonly reject: (e: unknown) => void;
  readonly groups: Group[];
};
type Group = {
  readonly recs: readonly JournalRecord[];
  readonly stamp: Stamp;
  landed: boolean;
};

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

// the world's storage for the real journal, a `JournalStore` with `claim` per boot (`tab`): a claim of the log's tail
// waits for the world's `land`, `fail` and `crash` (the tail is rewritten at each claim; the batch the world lands is
// its last); a clear batch's claim, a snapshot's claim, every read and the boot's delete are answered at once. A boot
// that crashed is answered nothing more
export class Disk {
  readonly map = new Map<string, JournalEntry>();
  held: Held | null = null;
  limbo: Held | null = null;
  // the groups submitted through the session's journal, in order, not yet in a batch
  queue: Group[] = [];
  onBatch: ((h: Held) => void) | null = null;
  onLand: ((h: Held) => void) | null = null;
  // reach only: the journal closes this world saw, and each claim issued inside one (`log`, `clear` or `snap`)
  closing = false;
  closes = 0;
  handedAtClose: string[] = [];

  private put(k: string, value: unknown, rank: number): boolean {
    const cur = this.map.get(k);
    if (cur && cur.rank >= rank) return false;
    this.map.set(k, structuredClone({ value, rank }));
    return true;
  }

  tab(live: () => boolean): JournalStore {
    return {
      get: (k) => (live() ? structuredClone(this.map.get(k)) : never()),
      claim: (k, value, rank) => {
        if (!live()) return never();
        const v = structuredClone(value) as Held['value'];
        const batch = v.batches?.[v.batches.length - 1];
        if (this.closing)
          this.handedAtClose.push(
            k !== `${KEY}:log` ? 'snap' : batch?.clear ? 'clear' : 'log',
          );
        if (k !== `${KEY}:log` || !batch || batch.clear)
          return this.put(k, v, rank);
        return new Promise<boolean>((resolve, reject) => {
          const h: Held = {
            rank,
            value: v,
            batch,
            resolve,
            reject,
            groups: [],
          };
          this.held = h;
          this.onBatch?.(h);
        });
      },
      del: (k) => {
        if (live()) this.map.delete(k);
      },
    };
  }

  land(): boolean {
    const h = this.held;
    if (!h) return false;
    this.held = null;
    const stored = this.put(`${KEY}:log`, h.value, h.rank);
    if (stored) this.onLand?.(h);
    h.resolve(stored);
    return true;
  }

  fail(landed: boolean): boolean {
    const h = this.held;
    if (!h) return false;
    this.held = null;
    this.limbo = landed ? h : null;
    h.reject(new Error('append refused'));
    return true;
  }

  crash(inflightLands: boolean): void {
    for (const h of [inflightLands ? this.held : null, this.limbo])
      if (h && this.put(`${KEY}:log`, h.value, h.rank)) this.onLand?.(h);
    this.held = null;
    this.limbo = null;
    this.queue = [];
  }
}

const microtaskDriver = (): OpLogDriver => (run) => {
  let scheduled = false;
  const w = createWatch(
    () => run(),
    (x) => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        x.run();
      });
    },
    false,
  );
  w.notify();
  return { destroy: () => w.destroy() };
};

// the shell's boot filter (`mesh-sync.ts`, `sendable`), for this suite's writer, protocol and policy version
const sendable = (env: OpEnvelope): boolean =>
  validateEnvelope(env) === null &&
  env.proto === OP_PROTO_VERSION &&
  env.writer === WRITER &&
  env.policyVersion === 0 &&
  checkEnvelope(undefined, env, { writer: WRITER }, ROOM, {
    seq: 0,
    empty: !!env.seed,
  }) === null;

type Wire = {
  readonly link: Link;
  readonly msgCbs: Set<(m: ServerMsg) => void>;
  readonly closeCbs: Set<(code: number, reason: string) => void>;
  closed: boolean;
  closeFired: boolean;
  welcomes: number;
};

const SHARED = new WeakMap<World, Shared>();
type Shared = { readonly tables: Tables; readonly disk: Disk };
const shared = (w: World): Shared => {
  let s = SHARED.get(w);
  if (!s) {
    s = { tables: new Tables(), disk: new Disk() };
    SHARED.set(w, s);
  }
  return s;
};

// a journal as the world handles it, over the real journal's storage: the world lands, refuses and crashes the
// append in flight and asks for a compaction; what it reads (`durableState`, `unlanded`) is translated
class RealJournalView extends ToyJournal<Rec, S> {
  constructor(private readonly rc: RealClient) {
    super(newStorage(), clientFold({}), {
      boot: rc.boot,
      step: () => rc.host.now(),
    });
    const props: PropertyDescriptorMap = {
      failed: { get: () => rc.journalFailed() },
      closed: { get: () => rc.journalClosed() },
      inflight: {
        get: () =>
          rc.disk.held && !rc.dead ? { seq: 0, recs: [], stamps: [] } : null,
      },
      durableState: { get: () => rc.durableModel() },
    };
    Object.defineProperties(this, props);
  }
  override submit(): number[] | null {
    return null;
  }
  override isDurable(): boolean {
    return false;
  }
  override unstored(): readonly Rec[] {
    return [];
  }
  override allDurable(): boolean {
    return !this.rc.disk.held && !this.rc.disk.queue.length;
  }
  override unlanded(): readonly Rec[] {
    return this.rc.unlandedModel();
  }
  override start(): boolean {
    return false;
  }
  override land(): boolean {
    return this.rc.disk.land();
  }
  override fail(landed: boolean): boolean {
    return this.rc.disk.fail(landed);
  }
  override crash(inflightLands: boolean): void {
    this.rc.disk.crash(inflightLands);
  }
  // the real journal compacts by its own count (`compactAfter`), its snapshot claims answered at once; the model's
  // compaction act is the model's alone, and a failing one is dropped from both runs by the suite
  override compact(): 'done' | 'failed' | 'idle' {
    return 'idle';
  }
  override clear(): void {
    return;
  }
}

const WAIT_REASONS: Record<string, string> = {
  storage: 'storage',
  cleared: 'cleared',
  schema: 'outdated',
};

export class RealClient extends Client {
  // off only to show an earlier difference, which was this adapter holding a hello behind a landing's frame
  static passHeld = true;
  // off only to show the earlier sampling, which told a clearing session's empty list to the application
  static quietWhileClearing = true;
  readonly tables: Tables;
  readonly disk: Disk;
  dead = false;
  act: Act['t'] | null = null;
  private doc = store<Doc>({}, createStoreContext());
  private hold = bootHold<Doc>(() => this.doc(), undefined);
  private opened: OpenedJournal | null = null;
  private handle: SessionJournal | null = null;
  private bootFailed = false;
  private sync: OpSync<Doc> | null = null;
  session: MeshSession | null = null;
  private wire: Wire | null = null;
  private connectedOnce = false;
  private reconnects: (() => void)[] = [];
  private rReady = false;
  private rPressed = true;
  private outbox: { wire: Wire; up: Up; at: number }[] = [];
  private grp = 0;
  private heldPlain = false;
  private rWaiters: Waiter[] = [];
  private rNoticed = '';
  private ending: string | null = null;

  constructor(host: World, boot: number) {
    super(host, boot);
    const s = shared(host);
    this.tables = s.tables;
    this.disk = s.disk;
    this.hold.start();
    Object.defineProperty(this, 'pressed', {
      get: () => this.rPressed,
      set: (on: boolean) => {
        this.rPressed = on;
        if (!this.dead) this.session?.declareReady(on);
      },
    });
    this.journal = new RealJournalView(this);
    this.disk.onBatch = (h) => this.batchStarted(h);
    this.disk.onLand = (h) => this.batchLanded(h);
  }

  private get world(): World {
    return this.host as unknown as World;
  }

  journalFailed(): string | null {
    if (this.bootFailed) return 'storage';
    const end = this.handle?.ended()?.kind;
    return end && end !== 'cleared' ? end : null;
  }

  journalClosed(): 'cleared' | null {
    return this.handle?.ended()?.kind === 'cleared' ? 'cleared' : null;
  }

  // the durable state as the model's, enough for what the world reads of it (the conflicts held on storage)
  durableModel(): S {
    const s = initialState();
    const d = this.handle?.durable();
    if (!d) return s;
    for (const e of d.entries) {
      const key = this.tables.keyOfEnv(e.env);
      s.order.push(key);
      if (e.verdict) s.judged.set(key, e.verdict as Verdict);
    }
    return s;
  }

  unlandedModel(): Rec[] {
    const out: Rec[] = [];
    for (const g of [...(this.disk.held?.groups ?? []), ...this.disk.queue])
      if (!g.landed)
        for (const r of g.recs) out.push(...this.tables.records(r));
    return out;
  }

  // a translation that fails inside a callback of the real client cuts the run; it is never thrown into that code
  guard(f: () => void): void {
    try {
      f();
    } catch (e) {
      if (!(e instanceof Unmappable)) throw e;
      const w = this.host as unknown as RealWorld;
      w.cut ??= e.message;
    }
  }

  private batchStarted(h: Held): void {
    if (this.dead) return;
    this.guard(() => this.assign(h));
  }

  private assign(h: Held): void {
    const records = h.batch.records ?? [];
    const n = records.length;
    let got = 0;
    while (got < n && this.disk.queue.length) {
      const g = this.disk.queue.shift() as Group;
      h.groups.push(g);
      got += g.recs.length;
    }
    if (got === 0 && n === 1 && records[0].k === 'born') {
      const r = records[0];
      this.tables.name(r.origin, `c${this.boot}`);
      h.groups.push({
        recs: records,
        stamp: { step: this.host.now(), grp: ++this.grp },
        landed: false,
      });
      got = 1;
    }
    if (got !== n)
      throw new Unmappable(`a batch of ${n} records, ${got} known`);
  }

  private batchLanded(h: Held): void {
    this.guard(() => this.landed(h));
  }

  private landed(h: Held): void {
    const recs: Rec[] = [];
    const stamps: Stamp[] = [];
    for (const g of h.groups) {
      g.landed = true;
      for (const r of g.recs)
        for (const m of this.tables.records(r)) {
          recs.push(m);
          stamps.push(g.stamp);
        }
    }
    const st = this.world.storage;
    const seq = h.batch.seq;
    st.history.push({
      seq,
      recs,
      stamps,
      boot: this.boot,
      step: this.host.now(),
    });
  }

  override load(): void {
    if (this.phase === 'loading') this.phase = 'reading';
  }

  override read(unreadable: boolean): void {
    if (this.phase !== 'reading') return;
    if (unreadable) throw new Unmappable('an unreadable journal');
    this.phase = 'birthing';
    const store = this.disk.tab(() => !this.dead);
    openSessionJournal({ store, key: KEY }).then(
      (o) => {
        if (!this.dead) this.opened = o;
      },
      () => {
        if (!this.dead) {
          this.bootFailed = true;
          this.ended = 'storage';
          this.hold.drop();
        }
      },
    );
  }

  // the `write` records of a group that the real fold parks behind a lost seed: a lost seed is held when the fold
  // reaches the record (session-journal.ts, `step`, case 'write'). Folded record by record, as the journal does
  private parkedByLostSeed(
    inner: SessionJournal,
    group: readonly JournalRecord[],
  ): string[] {
    const out: string[] = [];
    let s = inner.state();
    for (const r of group) {
      if (r.k === 'write' && s.lost) out.push(this.tables.keyOfEnv(r.env));
      try {
        s = foldJournal(s, r);
      } catch {
        return out;
      }
    }
    return out;
  }

  private wrap(inner: SessionJournal): SessionJournal {
    return {
      ...inner,
      submit: (group) => {
        const parked = this.parkedByLostSeed(inner, group);
        const p = inner.submit(group);
        if (p) for (const k of parked) this.tables.lostWindow.add(k);
        if (!p) return p;
        const g: Group = {
          recs: group,
          stamp: { step: this.host.now(), grp: ++this.grp },
          landed: false,
        };
        for (const r of group)
          if (r.k === 'write') this.tables.mint(r.env, r.intent, this.boot);
          else if (r.k === 'seed') this.tables.mint(r.env, null, this.boot);
        this.disk.queue.push(g);
        p.catch(() => {
          const i = this.disk.queue.indexOf(g);
          if (i >= 0) this.disk.queue.splice(i, 1);
        });
        return p;
      },
      close: () => {
        this.disk.closes++;
        this.disk.closing = true;
        try {
          inner.close();
        } finally {
          this.disk.closing = false;
        }
      },
    };
  }

  private startSession(): void {
    const j = this.opened as OpenedJournal;
    if (!this.tables.toModel.has(j.origin))
      this.tables.name(j.origin, `c${this.boot}`);
    const journal = this.wrap(j.journal);
    this.handle = journal;
    for (const e of journal.state().entries) {
      if (!this.tables.minted.has(this.tables.keyOfEnv(e.env)))
        this.tables.mint(e.env, e.intent, this.boot);
      if (e.bind)
        this.tables.gens.set(e.bind.instance, {
          lineage: e.bind.lineage,
          inst: e.bind.instance,
          index: e.bind.index,
          replayBase: -1,
        });
    }
    const held = this.hold.take();
    const sync = opSync(this.doc, {
      writer: WRITER,
      origin: j.origin,
      instance: journal.state().gen?.instance,
      driver: microtaskDriver(),
      clock: createHlcClock(() => NOW),
      emissionFloor: (path) => floorAt(journal.state(), path),
    });
    this.sync = sync;
    judgeIncompatible(journal, sendable);
    const observed = restoreEngine(sync, journal);
    this.session = meshSession({
      room: ROOM,
      writer: WRITER,
      transport: () => this.transport(),
      sync,
      journal,
      policyVersion: 0,
      schemaVersion: this.schema,
      reauthor: (intent) => sync.emitOps(intent.raws, { bump: intent.bump }),
      reconnect: { maxDelayMs: 1 },
      handshake: { timeoutMs: 1e9, maxTimeoutMs: 2e9 },
      schedule: {
        set: (fn, ms) => {
          if (ms < 1e6) this.reconnects.push(fn);
          return fn;
        },
        clear: (h) => {
          this.reconnects = this.reconnects.filter((f) => f !== h);
        },
      },
      hooks: {
        onStatus: (s, reason) => {
          if (s === 'ejected' || s === 'closed') this.ending ??= reason ?? s;
          if (s !== 'live') this.rReady = false;
        },
      },
    });
    mintHeld(sync, observed, held, this.session.recordTogether);
    this.phase = 'running';
    for (const w of this.rWaiters.splice(0)) this.attach(w);
  }

  private transport(): MeshTransport {
    const link = this.host.open(this.boot);
    const wire: Wire = {
      link,
      msgCbs: new Set(),
      closeCbs: new Set(),
      closed: false,
      closeFired: false,
      welcomes: 0,
    };
    this.wire = wire;
    this.conn = link;
    this.rReady = false;
    return {
      send: (m) => this.out(wire, m),
      onMessage: (cb) => {
        wire.msgCbs.add(cb);
        return () => wire.msgCbs.delete(cb);
      },
      onClose: (cb) => {
        wire.closeCbs.add(cb);
        return () => wire.closeCbs.delete(cb);
      },
      close: () => {
        if (wire.closed) return;
        wire.closed = true;
        if (this.conn === link) this.conn = null;
        if (!this.dead) this.host.close(link);
      },
    };
  }

  private out(wire: Wire, m: ClientMsg): void {
    if (wire.closed || this.dead) return;
    this.guard(() => this.emit(wire, m));
  }

  private emit(wire: Wire, m: ClientMsg): void {
    if (m.t === 'compact') {
      if (wire === this.wire) this.rReady = m.ready;
      return;
    }
    let up: Up;
    if (m.t === 'hello')
      up = {
        t: 'hello',
        origin: this.tables.modelOrigin(m.origin),
        id: m.rid,
        since:
          m.instance !== undefined
            ? { inst: m.instance, seq: m.seq ?? 0 }
            : null,
        schema: m.schemaVersion ?? 0,
      };
    else if (m.t === 'env') {
      const key = this.tables.keyOfEnv(m.env);
      const g = this.tables.gen(m.env.instance);
      up = {
        t: 'env',
        w: this.tables.write(key),
        inst: m.env.instance,
        lineage: g?.lineage ?? '',
        index: g?.index ?? -1,
        ...(m.env.seed
          ? { schema: (m.env as { schemaVersion?: number }).schemaVersion ?? 0 }
          : {}),
      };
    } else return;
    // what the real client hands over while a landing continues is handed to the world at the next release, where
    // the model hands it over; a frame of any other step is handed over at its step, as the model does, so it
    // passes the held ones (a hello at a refusal is the model's at the refusal, the landing's frames at the release)
    // a frame held for a connection that is gone was never handed over, as in the model, which hands nothing there
    this.outbox = this.outbox.filter(
      (x) => !x.wire.closed && this.host.isUp(x.wire.link),
    );
    if (
      this.act === 'land' ||
      (this.act === 'release' && this.outbox.length) ||
      (!RealClient.passHeld && this.outbox.length)
    )
      this.outbox.push({ wire, up, at: wire.welcomes });
    else this.host.hand(wire.link, up);
  }

  override write(path: Path, bump: boolean, schemaOk: boolean): void {
    const token = this.tables.token(this.boot, schemaOk);
    const set = () => this.doc.set({ ...this.doc(), [path]: token });
    if (!this.sync) {
      if (!this.hold.active()) return;
      if (!bump && this.heldPlain)
        throw new Unmappable('two plain held edits share one segment');
      this.heldPlain = !bump;
      if (bump) this.hold.override(set);
      else set();
      return;
    }
    if (bump) this.sync.override(set);
    else set();
    this.sync.flush();
  }

  override conflicts(): string[] {
    return (this.session?.conflicts() ?? []).map((c) =>
      this.tables.keyOfEnv(c.env),
    );
  }

  override answer(key: string, how: 'discard' | 'reauthor'): void {
    const c = this.session
      ?.conflicts()
      .find((x) => this.tables.keyOfEnv(x.env) === key);
    if (!c) return;
    if (how === 'discard') c.discard();
    else c.reauthor();
  }

  override unstored(): readonly Entry[] {
    return (this.session?.unstored() ?? []).map((u) => ({
      key: this.tables.keyOfEnv(u.env),
      verdict: REASON_VERDICT[u.reason],
    }));
  }

  override dismiss(key: string): void {
    this.session
      ?.unstored()
      .find((u) => this.tables.keyOfEnv(u.env) === key)
      ?.dismiss();
  }

  override acked(): boolean {
    return this.session?.acked() ?? false;
  }

  override hasUnacked(): boolean {
    return this.session?.hasUnacked() ?? true;
  }

  private attach(w: Waiter): void {
    // a crashed boot is gone: what its session does after the crash is never seen, its waiters included
    (this.session as MeshSession).whenAcked().then(
      () => {
        if (!this.dead) w.settled = { status: 'resolved' };
      },
      (e: unknown) => {
        if (this.dead) return;
        const msg = e instanceof Error ? e.message : String(e);
        const reason = msg.startsWith('conflict')
          ? 'conflict'
          : msg.startsWith('refused')
            ? 'refused'
            : (WAIT_REASONS[msg] ?? msg);
        w.settled = { status: 'rejected', reason } as Waiter['settled'];
      },
    );
  }

  override whenAcked(): Waiter {
    const w: Waiter = { settled: { status: 'pending' }, boot: this.boot };
    if (this.session) this.attach(w);
    else this.rWaiters.push(w);
    return w;
  }

  override settleWaiters(): void {
    return;
  }

  override ready(): boolean {
    return !!this.session && this.session.status() === 'live' && this.rReady;
  }

  override live(): boolean {
    return !!this.session && this.session.status() === 'live';
  }

  override connect(): void {
    const s = this.session;
    if (!s || this.dead) return;
    if (!this.connectedOnce) {
      this.connectedOnce = true;
      s.connect();
    } else {
      const fire = this.reconnects.shift();
      this.reconnects = [];
      fire?.();
    }
  }

  override dropped(): void {
    this.conn = null;
  }

  override deliver(): boolean {
    const wire = this.wire;
    if (!wire || wire.closed || !this.session) return false;
    if (!this.host.isUp(wire.link) || !this.host.hasDown(wire.link))
      return false;
    const d = this.host.take(wire.link) as Down;
    const msg = this.toReal(d);
    if (d.t === 'welcome') {
      this.rReady = false;
      wire.welcomes++;
    }
    for (const cb of [...wire.msgCbs]) cb(msg);
    return true;
  }

  override onStorageFailure(): void {
    return;
  }

  override clear(): void {
    if (this.phase === 'reading' || this.phase === 'loading') return;
    if (!this.session) throw new Unmappable('a clear before the session');
    // a frame the real client sent while a landing continued is the model's at its next release, which a clear
    // forestalls: the real one went out before the clear, the model's never does
    if (this.outbox.some((x) => !x.wire.closed && this.host.isUp(x.wire.link)))
      throw new Unmappable('a frame held past a clear');
    this.session.clear().catch(() => undefined);
  }

  override pumpSends(): void {
    return;
  }

  override release(): void {
    return;
  }

  // the end of a world step, after the real client's promises drained
  afterStep(): void {
    if (this.dead) return;
    this.guard(() => this.cachePeers());
    const a = this.act;
    if (
      (a === 'read' || a === 'release') &&
      this.opened &&
      !this.session &&
      !this.bootFailed
    )
      this.startSession();
    if (a === 'release') {
      for (const { wire, up, at } of this.outbox.splice(0))
        if (!wire.closed && this.host.isUp(wire.link)) {
          // the model hands a frame over only at a release; one the real client handed over while a landing
          // continued, before a welcome that came after it, cannot be placed in the model's order
          if (at !== wire.welcomes)
            this.guard(() => {
              throw new Unmappable(
                'a frame held past a welcome (release step)',
              );
            });
          this.host.hand(wire.link, up);
        }
      // the shell reads the list as state; the application samples it at each release, as the model's release does.
      // A clearing session tells the application nothing (the real `onConflicts` waits for `told()`),
      // so the list is not sampled from a clear's call until the session ends
      const clearing =
        RealClient.quietWhileClearing &&
        !!this.handle?.clearing() &&
        this.ending === null;
      // an outdated session tells nothing more (the real `release` skips the notice once it ended `schema`)
      const outdated = this.ending === 'schema';
      const list = this.session ? this.conflicts() : [];
      if (!clearing && !outdated && list.join() !== this.rNoticed) {
        this.rNoticed = list.join();
        this.host.app.conflicts(this.boot, list);
      }
    }
    const wire = this.wire;
    if (
      wire &&
      !wire.closed &&
      !wire.closeFired &&
      !this.host.isUp(wire.link)
    ) {
      wire.closeFired = true;
      if (this.conn === wire.link) this.conn = null;
      for (const cb of [...wire.closeCbs]) cb(1006, 'gone');
    }
    if (this.ending && !this.ended)
      this.ended =
        this.ending === 'schema'
          ? 'outdated'
          : this.ending === 'cleared' || this.ending === 'closed'
            ? this.ending
            : 'storage';
  }

  // the model's `close` acts only while clearing, and so does this: the real session's `close()`
  // then, nothing elsewhere
  override close(): void {
    if (this.session && this.handle?.clearing() && this.ending === null)
      this.session.close();
  }

  // ---- the model's messages as real ones

  private seqOf(key: string): number {
    const r = this.world.relay;
    const i = r.rows.findIndex((x) => x.k === 'admit' && x.key === key);
    if (i < 0) throw new Unmappable(`no row for ${key}`);
    return r.st.seqBase + i + 1;
  }

  private peerRow(key: string) {
    const r = this.world.relay;
    const row = r.rows.find((x) => x.k === 'admit' && x.key === key);
    if (!row || row.k !== 'admit')
      throw new Unmappable(`no admission row for ${key}`);
    return row;
  }

  // every peer admission the relay holds, as a real envelope, before a crash or a new lineage can drop its row
  cachePeers(): void {
    for (const row of this.world.relay.rows)
      if (
        row.k === 'admit' &&
        row.o === PEER &&
        !this.tables.peers.has(row.key)
      )
        this.tables.peer(row.key, row);
  }

  private envFor(key: string): OpEnvelope {
    const cached = this.tables.peers.get(key);
    if (cached) return cached;
    if (key.startsWith(`${PEER}@`)) {
      const row = this.peerRow(key);
      return this.tables.peer(key, row);
    }
    return this.tables.envOf(key);
  }

  private toReal(d: Down): ServerMsg {
    const t = this.tables;
    switch (d.t) {
      case 'welcome':
        return this.welcome(d);
      case 'rejected':
        return { t: 'reject', room: ROOM, reason: 'schema' };
      case 'echo': {
        const env = this.envFor(d.key);
        return {
          t: 'env',
          room: ROOM,
          env: { ...env, instance: d.inst, seq: d.seq },
        };
      }
      case 'peer': {
        const env = this.envFor(d.key);
        return {
          t: 'env',
          room: ROOM,
          env: { ...env, instance: d.inst, seq: d.seq },
        };
      }
      case 'refused':
      case 'dropped': {
        const env = t.envOf(d.key);
        return {
          t: 'drop',
          room: ROOM,
          origin: env.origin,
          version: env.version,
          instance: d.inst,
          reason: d.reason,
          seq: d.t === 'refused' ? d.seq : 0,
        };
      }
    }
  }

  private welcome(d: Welcome): ServerMsg {
    const t = this.tables;
    t.gens.set(d.gen.inst, d.gen);
    const base = {
      t: 'welcome' as const,
      room: ROOM,
      seq: d.seq,
      instance: d.gen.inst,
      lineage: d.gen.lineage,
      index: d.gen.index,
      replayBase: d.gen.replayBase,
      empty: d.empty,
      schemaVersion: d.schema,
      peers: [],
      members: [],
      ...(d.answers !== null ? { rid: d.answers } : {}),
    };
    if (d.kind === 'up-to-date') return { ...base, mode: 'up-to-date' };
    if (d.kind === 'delta')
      return {
        ...base,
        mode: 'delta',
        envs: d.known.map((k) => ({
          ...this.envFor(k),
          instance: d.gen.inst,
          seq: this.seqOf(k),
        })),
      };
    const registers: RegisterCheckpoint[] = [];
    let root: SyncSibling | null = null;
    for (const [p, reg] of d.regs) {
      const siblings: SyncSibling[] = [];
      for (const [, k, epoch] of reg.sibs ?? []) {
        const env = this.envFor(k);
        const sib: SyncSibling = {
          kind: 'set',
          value: valueOf(env),
          writer: env.writer,
          origin: env.origin,
          hlc: env.hlc,
          epoch,
        };
        if (env.seed) root = sib;
        else siblings.push(sib);
      }
      if (siblings.length || reg.epoch > 0)
        registers.push({
          path: [p],
          siblings,
          water: {},
          ...(reg.epoch > 0 ? { epoch: reg.epoch } : {}),
        });
    }
    if (root) registers.unshift({ path: [], siblings: [root], water: {} });
    const versions = new Map<string, number[]>();
    for (const k of d.receipts) {
      const i = k.lastIndexOf('@');
      const o = k.slice(0, i);
      versions.set(o, [...(versions.get(o) ?? []), Number(k.slice(i + 1))]);
    }
    const receipts: Record<string, [number, number][]> = {};
    for (const [o, vs] of versions) {
      const sorted = [...vs].sort((a, b) => a - b);
      const rs: [number, number][] = [];
      for (const v of sorted) {
        const last = rs[rs.length - 1];
        if (last && v <= last[1] + 1) last[1] = Math.max(last[1], v);
        else rs.push([v, v]);
      }
      receipts[t.realOrigin(o)] = rs;
    }
    // this generation's evidence as a real relay holds it: its ranges, the stamps of each origin's first and highest
    // admitted version, and the cut's `preCutMax` and extent, every version read as its write's stamp
    const ev = d.ev ?? { ranges: [], pre: [], extent: [] };
    const stampOf = (o: string, v: number): Hlc => this.envFor(keyOf(o, v)).hlc;
    const ranges: Record<string, [number, number][]> = {};
    const wm: Record<string, number> = {};
    const settled: Record<string, Hlc> = {};
    const firstStamps: Record<string, Hlc> = {};
    for (const [o, rs] of ev.ranges) {
      if (!rs.length) continue;
      const ro = t.realOrigin(o);
      const top = rs[rs.length - 1][1];
      ranges[ro] = rs.map(([a, b]): [number, number] => [a, b]);
      wm[ro] = top;
      settled[ro] = stampOf(o, top);
      firstStamps[ro] = stampOf(o, rs[0][0]);
    }
    const preCutMax: Record<string, Hlc> = {};
    for (const [o, v] of ev.pre) preCutMax[t.realOrigin(o)] = stampOf(o, v);
    const extent: Record<string, Record<string, Hlc>> = {};
    for (const [at, byOrigin] of ev.extent) {
      const cur: Record<string, Hlc> = {};
      for (const [o, v] of byOrigin) cur[t.realOrigin(o)] = stampOf(o, v);
      extent[pathKey(at === '' ? [] : [at])] = cur;
    }
    return {
      ...base,
      mode: 'snapshot',
      registers,
      wm,
      reason: d.gen.index === 0 ? 'genesis' : 'compaction',
      policy: 'replay',
      extent,
      preCutMax,
      firstStamps,
      receipts,
      ranges,
      settled,
    };
  }
}

const immediate = (globalThis as { setImmediate?: (f: () => void) => void })
  .setImmediate;
const drain = (): Promise<void> =>
  new Promise<void>((r) => (immediate ? immediate(r) : setTimeout(r, 0)));

// a world of the client model whose client is the real one; each step is applied, the real client's promises are
// drained, then the turn ends (what the application reads is read then)
export class RealWorld extends World {
  cut: string | null = null;

  constructor(cfg: Cfg = {}, plan?: AppPlan) {
    super(cfg, plan);
    const show = this.app.show.bind(this.app);
    const app = this.app as { show: typeof show };
    let deferred = false;
    app.show = (boot, list) => {
      if (!deferred) show(boot, list);
    };
    this.endTurn = () => {
      deferred = false;
      this.app.show(this.client.boot, this.client.unstored());
      deferred = true;
    };
    deferred = true;
  }

  private endTurn: () => void;

  protected override newClient(): Client {
    const old = (this as { client?: Client }).client;
    if (old instanceof RealClient) old.dead = true;
    return new RealClient(this, this.boot);
  }

  get real(): RealClient {
    return this.client as RealClient;
  }

  override exec(a: Act): void {
    if (this.client instanceof RealClient) this.client.act = a.t;
    super.exec(a);
  }

  async advance(a: Act): Promise<void> {
    try {
      this.exec(a);
      await drain();
      this.real.afterStep();
      await drain();
    } catch (e) {
      if (e instanceof Unmappable) this.cut = e.message;
      else throw e;
    }
    this.endTurn();
  }
}
