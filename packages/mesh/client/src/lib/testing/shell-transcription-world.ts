import {
  createEnvironmentInjector,
  EnvironmentInjector,
  untracked,
} from '@angular/core';
import {
  SIGNAL,
  setPostProducerCreatedFn,
  setPostSignalSetFn,
  type ReactiveNode,
} from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  type ClientMsg,
  type Relay,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  store,
  type JournalEntry,
  type JournalStore,
  type OpEnvelope,
} from '@mmstack/primitives/core';
import { lockBrokerState } from '../lock-broker';
import { meshSync, type MeshSyncRef } from '../mesh-sync';
import type { JournalRecord } from '../session-journal';
import { directTransport, type MeshTransport } from '../transport';
import type { Act, CbKind, Mode, SEv, Thrown } from './shell-model';

// The real shell (`meshSync`) under the shell model's world: a lock manager the schedule steps, a store
// whose calls the schedule lands and answers, the real relay in process, and an application that acts
// at every callback as the model's application did. It decides nothing: every act, answer and grant
// comes from the model's event log; it records what the real side shows in the model's vocabulary.

export type View = {
  readonly locks: string[];
  readonly calls: string[];
  readonly cbs: string[];
  readonly status: string[];
  readonly health: string[];
  readonly settles: string[];
  reports: number;
  readonly probes: string[];
  /** Per tab: the claims its shells issued and its broker's letting go, in the order they came. */
  readonly order: string[];
};
export const emptyView = (): View => ({
  locks: [],
  calls: [],
  cbs: [],
  status: [],
  health: [],
  settles: [],
  reports: 0,
  probes: [],
  order: [],
});

export const fmtArgs = (kind: CbKind, args: readonly unknown[]): string =>
  kind === 'send'
    ? [...(args[0] as readonly number[])].sort((a, b) => a - b).join(',')
    : args.map((a) => (a === undefined ? 'null' : String(a))).join(' ');

export type Seen = {
  readonly status: string;
  readonly reason: string | null;
  readonly storing: number;
  readonly storage: string | null;
  readonly unreadable: boolean;
  readonly acked: boolean;
};
/** What is compared of a read inside a callback: `storing` and `acked()` also count the session's own batches there. */
export const fmtSeenCb = (s: Seen): string =>
  `${s.status} ${s.reason} ${s.storage} ${s.unreadable}`;
export const fmtSeen = (s: Seen): string =>
  `${s.status} ${s.reason} ${s.storing} ${s.storage} ${s.unreadable} ${s.acked}`;

/** What the application does at one callback, read from the model's log. */
export type Plan = {
  readonly head: string;
  readonly act: Act;
  readonly thrown: Thrown | null;
  readonly reporterFails: boolean;
  /** The shells a close, clear or write goes to, in order (its own, or others of its tab), each with the id of a promise it makes (a clear) and the records of a write. */
  readonly targets: readonly {
    readonly shell: string;
    readonly id: string | null;
    readonly records: readonly number[];
  }[];
  /** The id of a shell the act makes. */
  readonly shell: { id: string; tab: string; mode: Mode } | null;
};

type Doc = Record<string, number>;
type Part = 'log' | 'snap' | 'slot';
type RCall = {
  readonly shell: string;
  readonly op: 'get' | 'claim' | 'del';
  readonly part: Part;
  readonly value: unknown;
  readonly rank: number;
  landed: 'stored' | 'refused' | null;
  answered: boolean;
  resolve(v: unknown): void;
  reject(e: unknown): void;
};

/** The one lock name every shell asks for: one outbox key, so that the shells of a tab share its broker. */
export const LOCK_NAME = '@mmstack/mesh:outbox:k';

type LockReq = {
  readonly tab: string;
  /** Its place among its tab's requests, from 1. */
  readonly k: number;
  readonly ifAvailable: boolean;
  readonly cb: (lock: unknown) => unknown;
  readonly done: { resolve(v: unknown): void; reject(e: unknown): void };
  result: { readonly ok: boolean; readonly value: unknown } | null;
};
type LockWhat = 'grant' | 'not' | 'settle';
type Manager = {
  request(name: string, opts: unknown, cb?: unknown): Promise<unknown>;
};

/**
 * A manual lock manager over one exclusive lock, the moments of `testing/fake-locks.ts` in its manual mode:
 * it judges requests in the order made, the page hears each judgment when the schedule says, a holder lets
 * go when its callback's promise settles, the manager frees later and judges the queue then, and a
 * request's settlement is heard later still. One manager object per tab. And a tab's death, which the fake
 * does not offer: the dead tab's holder freed at once, its unjudged and queued requests and unheard
 * hearings dropped.
 */
class StepManager {
  holder: LockReq | null = null;
  lettingGo = false;
  readonly queue: LockReq[] = [];
  readonly pending: LockReq[] = [];
  readonly hearings: { readonly r: LockReq; readonly what: LockWhat }[] = [];
  private readonly made = new Map<string, LockReq[]>();
  private readonly objects = new Map<string, Manager>();
  private readonly dead = new Set<string>();
  constructor(private readonly w: RealWorld) {}
  of(tab: string): Manager {
    let m = this.objects.get(tab);
    if (!m)
      this.objects.set(
        tab,
        (m = {
          request: (name, opts, cb) =>
            this.request(tab, name, (cb ?? opts) as LockReq['cb'], opts),
        }),
      );
    return m;
  }
  private log(r: LockReq, what: string) {
    this.w.view.locks.push(`${r.tab} ${what} #${r.k}`);
  }
  private request(
    tab: string,
    name: string,
    cb: LockReq['cb'],
    opts: unknown,
  ): Promise<unknown> {
    const o = (typeof opts === 'function' ? {} : (opts ?? {})) as {
      mode?: string;
      ifAvailable?: boolean;
      signal?: unknown;
      steal?: boolean;
    };
    if (name !== LOCK_NAME || o.signal !== undefined || o.steal)
      throw new Error('the adapter manager: an unexpected request');
    if ((o.mode ?? 'exclusive') !== 'exclusive')
      throw new Error('the adapter manager: a shared request');
    return new Promise((resolve, reject) => {
      if (this.dead.has(tab)) return;
      const mine = this.made.get(tab) ?? [];
      this.made.set(tab, mine);
      const r: LockReq = {
        tab,
        k: mine.length + 1,
        ifAvailable: !!o.ifAvailable,
        cb,
        done: { resolve, reject },
        result: null,
      };
      mine.push(r);
      this.log(r, r.ifAvailable ? 'req if' : 'req');
      this.pending.push(r);
    });
  }
  private grantHead() {
    const r = this.queue.shift() as LockReq;
    this.holder = r;
    this.log(r, 'grant');
    this.hearings.push({ r, what: 'grant' });
  }
  /** The manager's step: every request made before it judged, in the order made. */
  judge() {
    if (!this.holder && this.queue.length) this.grantHead();
    for (const p of this.pending.splice(0)) {
      if (!p.ifAvailable) {
        this.queue.push(p);
        this.log(p, 'queue');
        if (!this.holder) this.grantHead();
        continue;
      }
      const ok = !this.holder && this.queue.length === 0;
      if (ok) this.holder = p;
      this.log(p, ok ? 'grant' : 'not');
      this.hearings.push({ r: p, what: ok ? 'grant' : 'not' });
    }
  }
  /** The page hears one judgment of the request `k` of `tab`; false when there is none. */
  hear(tab: string, k: number, what: LockWhat): boolean {
    const at = this.hearings.findIndex(
      (h) => h.r.tab === tab && h.r.k === k && h.what === what,
    );
    if (at < 0) return false;
    const [{ r }] = this.hearings.splice(at, 1);
    this.log(r, `hear ${what}`);
    if (what === 'settle') {
      if (r.result?.ok) r.done.resolve(r.result.value);
      else r.done.reject(r.result?.value);
      return true;
    }
    let out: unknown;
    const held = what === 'grant';
    try {
      out = r.cb(held ? { name: LOCK_NAME, mode: 'exclusive' } : null);
    } catch (e) {
      this.finish(r, { ok: false, value: e }, held);
      return true;
    }
    Promise.resolve(out).then(
      (value) => this.finish(r, { ok: true, value }, held),
      (value: unknown) => this.finish(r, { ok: false, value }, held),
    );
    return true;
  }
  private finish(r: LockReq, result: LockReq['result'], held: boolean) {
    if (this.dead.has(r.tab)) return;
    r.result = result;
    if (!held) return void this.hearings.push({ r, what: 'settle' });
    if (this.holder !== r) return;
    this.lettingGo = true;
    this.log(r, 'letgo');
  }
  /** The manager frees a lock its holder let go, and grants the queue's head in the same act. */
  free(): boolean {
    const h = this.holder;
    if (!h || !this.lettingGo) return false;
    this.holder = null;
    this.lettingGo = false;
    this.log(h, 'free');
    this.hearings.push({ r: h, what: 'settle' });
    if (this.queue.length) this.grantHead();
    return true;
  }
  dropTab(tab: string) {
    this.dead.add(tab);
    const h = this.holder;
    if (h && h.tab === tab) {
      this.holder = null;
      if (!this.lettingGo) this.log(h, 'letgo death');
      this.lettingGo = false;
      this.log(h, 'free death');
    }
    for (let i = this.hearings.length - 1; i >= 0; i--)
      if (this.hearings[i].r.tab === tab) this.hearings.splice(i, 1);
    for (const list of [this.queue, this.pending])
      for (let i = list.length - 1; i >= 0; i--)
        if (list[i].tab === tab) this.log(list.splice(i, 1)[0], 'cancel death');
  }
}

type Conn = {
  open: boolean;
  readonly msg: Set<(m: ServerMsg) => void>;
  readonly close: Set<(code: number, reason: string) => void>;
  readonly disconnect: () => void;
  readonly push: (m: ServerMsg) => void;
};

export class RealShell {
  dead = false;
  told: { s: string; r: string | null } = { s: 'connecting', r: null };
  toldEnded = false;
  health = { storing: 0, unreadable: false };
  private queue: (readonly [string, unknown, unknown])[] = [];
  /** The shell runs over a memory journal (its writes are stored in the step they are made): it read no stored journal, or fell back from one. */
  onMemory(): boolean {
    return (
      !this.calls.some((c) => c.op === 'get') ||
      !!untracked(this.ref.health).outboxUnreadable
    );
  }
  private telling = false;
  readonly calls: RCall[] = [];
  readonly dels: RCall[] = [];
  conn: Conn | null = null;
  ref!: MeshSyncRef<Doc>;
  doc!: { (): Doc; set(v: Doc): void };
  reasonNode!: ReactiveNode & { value: unknown };
  /** The records the application wrote through this shell, and those the room's echo brought back on its connection. */
  readonly written = new Set<number>();
  readonly echoed = new Set<number>();
  /** Connections made, and the one open when each record was written (0: none open, the write is held or waits). */
  connN = 0;
  /** Inside the transport factory: a write there is made on the connection being opened. */
  opening = false;
  readonly writtenOn = new Map<number, number>();
  /** A write of this shell the room has not acknowledged to it: the real `acked()` waits for that, the model has no room. */
  roomOwes(): boolean {
    if (this.ackOutAtEnd) return true;
    for (const r of this.written) if (!this.echoed.has(r)) return true;
    return false;
  }
  /** The shell ended with groups of the session's own in its journal (the room's acknowledgements, not yet stored): the real `acked()` stays false. */
  ackOutAtEnd = false;
  /** The room owed this shell a write at some point of the step: at its start, or a write or a load made in it. */
  owedInStep = false;
  owe(r: number) {
    this.written.add(r);
    if (!this.echoed.has(r)) this.owedInStep = true;
  }
  /** Env versions already sent once: a later frame of the same version is a resend. */
  readonly sentVersions = new Set<string>();
  constructor(
    readonly w: RealWorld,
    readonly id: string,
    readonly tab: string,
    readonly mode: Mode,
  ) {}

  ended(): boolean {
    const s = untracked(this.ref.status);
    return s === 'closed' || s === 'ejected';
  }
  seen(): Seen {
    return untracked(() => {
      const h = this.ref.health();
      return {
        status: this.ref.status(),
        reason: (this.reasonNode.value as string | undefined) ?? null,
        storing: h.storing,
        storage: h.status === 'storage' ? (h.reason ?? null) : null,
        unreadable: !!h.outboxUnreadable,
        acked: this.ref.acked(),
      };
    });
  }
  /** The shell's change counter was set: what changed since the listeners were last told is noted now and told a microtask later, as an observer of the signals hears it. */
  changed() {
    if (this.dead) return;
    const s = this.seen();
    if (s.status !== this.told.s || s.reason !== this.told.r) {
      this.told = { s: s.status, r: s.reason };
      this.queue.push(['status', s.status, s.reason]);
      if (
        (s.status === 'closed' || s.status === 'ejected') &&
        !this.toldEnded
      ) {
        this.toldEnded = true;
        if (this.health.storing > 0) this.ackOutAtEnd = true;
      }
    }
    if (
      !this.toldEnded &&
      (s.storing !== this.health.storing ||
        s.unreadable !== this.health.unreadable)
    ) {
      this.health = { storing: s.storing, unreadable: s.unreadable };
      this.queue.push(['health', s.storing, s.unreadable]);
    }
    if (this.telling || !this.queue.length) return;
    this.telling = true;
    queueMicrotask(() => {
      try {
        for (let t = this.queue.shift(); t; t = this.queue.shift()) {
          if (this.dead) break;
          if (t[0] === 'health') this.listen('health', [t[1], t[2]]);
          else
            for (let k = 0; k < 2; k++) this.listen('status', [k, t[1], t[2]]);
        }
      } finally {
        this.telling = false;
      }
    });
  }
  /** A listener the application observes the signals with: its throw is the framework's to report. */
  private listen(kind: CbKind, args: readonly unknown[]) {
    try {
      this.w.callback(this, kind, args);
    } catch (e) {
      try {
        (globalThis as { reportError?: (e: unknown) => void }).reportError?.(e);
      } catch {
        // a failing reporter changes nothing
      }
    }
  }
}

const asJson = <T>(m: T): T => JSON.parse(JSON.stringify(m)) as T;
const partOf = (k: string): Part =>
  k.endsWith(':log') ? 'log' : k.endsWith(':snap') ? 'snap' : 'slot';

/** The records of an app write: the store paths it sets are `r<n>`. */
export const recsOf = (env: OpEnvelope): number[] =>
  env.ops
    .map((op) => String((op as { path?: readonly unknown[] }).path?.[0] ?? ''))
    .filter((p) => /^r\d+$/.test(p))
    .map((p) => Number(p.slice(1)))
    .sort((a, b) => a - b);

type Batch = {
  readonly seq: number;
  readonly inst: string;
  readonly records?: readonly JournalRecord[];
  readonly clear?: true;
};
const lastBatch = (value: unknown): Batch | undefined =>
  (value as { batches?: readonly Batch[] } | undefined)?.batches?.at(-1);
/** A batch of the model's: it carries an app write, a first record, or a clear. */
const modelsBatch = (b: Batch | undefined): boolean =>
  !!b &&
  (b.clear === true ||
    (b.records ?? []).some(
      (r) => r.k === 'born' || (r.k === 'write' && recsOf(r.env).length > 0),
    ));

/** The records of the stored writes since the last clear that no `acked` or `judged` record answers: the room owes them. */
const owedIn = (value: unknown): number[] => {
  const bs = (value as { batches?: readonly Batch[] } | undefined)?.batches;
  const open = new Map<string, number[]>();
  for (const b of bs ?? []) {
    if (b.clear) open.clear();
    for (const r of b.records ?? []) {
      if (r.k === 'write')
        open.set(`${r.env.origin}@${r.env.version}`, recsOf(r.env));
      if (r.k === 'acked' || r.k === 'judged')
        open.delete(`${r.origin}@${r.version}`);
    }
  }
  return [...open.values()].flat();
};

export class RealWorld {
  view: View = emptyView();
  readonly shells: RealShell[] = [];
  readonly map = new Map<Part, JournalEntry>();
  readonly locks: StepManager | null;
  readonly relay: Relay = createRelay();
  /** Runs `f` with the lock manager of `tab` as the page's `navigator.locks`, as code running in that tab sees it. */
  inTab<T>(tab: string, f: () => T): T {
    const nav = globalThis.navigator as unknown as Record<string, unknown>;
    const prev = Object.getOwnPropertyDescriptor(nav, 'locks');
    Object.defineProperty(nav, 'locks', {
      configurable: true,
      value: this.locks?.of(tab),
    });
    try {
      return f();
    } finally {
      if (prev) Object.defineProperty(nav, 'locks', prev);
    }
  }
  /** The state each tab's broker was last seen in: a letting go is seen where the state turns 'returning'. */
  private readonly brokerSeen = new Map<string, string>();
  /** Notes in `order` the letting go of `tab`'s broker, when it has let go since it was last looked at. */
  seeRelease(tab: string) {
    if (!this.locks || this.deadTabs.has(tab)) return;
    const st = lockBrokerState(this.locks.of(tab), LOCK_NAME);
    if (st === 'returning' && this.brokerSeen.get(tab) !== 'returning')
      this.view.order.push(`${tab} rel`);
    this.brokerSeen.set(tab, st);
  }
  readonly deadTabs = new Set<string>();
  /** Calls with no model counterpart, answered STORED (or REFUSED) at once: counted by kind. */
  readonly extra = { log: 0, snap: 0 };
  readonly notes: string[] = [];
  note(x: string) {
    this.notes.push(x);
    this.trace.push('wire ' + x);
  }
  /** A claim of the model's was refused because a batch of the session's own holds its rank. */
  tookRank = false;
  /** The shell a schedule's reconnect is for, until the step's end; another shell's reconnect timer fired with it. */
  connectFor: string | null = null;
  otherTimer = false;
  /** A batch of the session's own was refused: another instance holds its rank (the model has no such batch). */
  ownRefused = false;
  /** The relay closed or displaced a connection: two live shells of one client (one origin) were connected. */
  displaced = false;
  readonly origins = new Map<string, string>();
  private readonly byNode = new Map<ReactiveNode, RealShell>();
  /** The application's plans, per shell and per kind of listener, each matched in its order. */
  private queues = new Map<
    string,
    { plans: Plan[]; at: number; stopped: boolean }
  >();
  private failing: unknown = undefined;
  private failingSet = false;
  private prevSet: ((node: ReactiveNode) => void) | null = null;
  private prevLocks: PropertyDescriptor | undefined;
  private prevReport: PropertyDescriptor | undefined;
  /** Promise ids in the order they settled, with the outcome. */
  readonly settled = new Map<string, string>();

  constructor(withLocks: boolean) {
    this.locks = withLocks ? new StepManager(this) : null;
    const nav = globalThis.navigator as unknown as Record<string, unknown>;
    this.prevLocks = Object.getOwnPropertyDescriptor(nav, 'locks');
    Object.defineProperty(nav, 'locks', {
      configurable: true,
      value: undefined,
    });
    const g = globalThis as Record<string, unknown>;
    this.prevReport = Object.getOwnPropertyDescriptor(g, 'reportError');
    Object.defineProperty(g, 'reportError', {
      configurable: true,
      writable: true,
      value: (e: unknown) => {
        this.view.reports++;
        this.trace.push('report');
        if (this.failingSet && Object.is(e, this.failing)) {
          this.failingSet = false;
          throw new Error('the reporter fails');
        }
      },
    });
    this.prevSet = setPostSignalSetFn((node) => {
      this.prevSet?.(node);
      this.byNode.get(node)?.changed();
    }) as ((node: ReactiveNode) => void) | null;
  }
  dispose() {
    setPostSignalSetFn(this.prevSet as never);
    const nav = globalThis.navigator as unknown as Record<string, unknown>;
    if (this.prevLocks) Object.defineProperty(nav, 'locks', this.prevLocks);
    else delete nav['locks'];
    const g = globalThis as Record<string, unknown>;
    if (this.prevReport)
      Object.defineProperty(g, 'reportError', this.prevReport);
    else delete g['reportError'];
  }
  reset() {
    this.view = this.traced(emptyView());
    this.prevTrace = this.trace.splice(0);
    this.claimed.clear();
    this.connectFor = null;
    for (const sh of this.shells) sh.owedInStep = sh.roomOwes();
    for (const sh of this.shells)
      if (sh.calls.some((c) => c.op === 'claim' && !c.answered))
        this.claimed.add(sh.id);
    this.storedThisStep.clear();
  }
  /** What the real side showed in this step, in the order it happened (for reading a difference). */
  readonly trace: string[] = [];
  prevTrace: string[] = [];
  private traced(v: View): View {
    for (const k of [
      'locks',
      'calls',
      'cbs',
      'status',
      'health',
      'settles',
      'probes',
      'order',
    ] as const) {
      const a = v[k];
      const push = a.push.bind(a);
      a.push = (...xs: string[]) => {
        for (const x of xs) this.trace.push(`${k} ${x}`);
        return push(...xs);
      };
    }
    return v;
  }
  isDead(id: string): boolean {
    return this.shells.find((s) => s.id === id)?.dead ?? false;
  }
  shell(id: string): RealShell {
    const s = this.shells.find((x) => x.id === id);
    if (!s) throw new Error('no real shell ' + id);
    return s;
  }
  /** The application's plans for the callbacks of this step, in order. */
  setPlans(plans: Plan[]) {
    this.queues = new Map();
    for (const p of plans) {
      const k = RealWorld.queueOf(p.head);
      const q = this.queues.get(k) ?? { plans: [], at: 0, stopped: false };
      q.plans.push(p);
      this.queues.set(k, q);
    }
  }
  private static queueOf(head: string): string {
    const [shell, kind] = head.split(' ');
    return `${shell} ${kind === 'health' || kind === 'status' ? kind : 'cb'}`;
  }
  /** Whether a real callback came that its plan did not foresee. */
  strayed = false;
  /** The room exists before the run: a client of its own seeds it and leaves, so no shell meets an empty room. */
  async openRoom(drain: () => Promise<void>) {
    const injector = createEnvironmentInjector(
      [],
      TestBed.inject(EnvironmentInjector),
    );
    const doc = TestBed.runInInjectionContext(() =>
      store<Doc>({}),
    ) as unknown as RealShell['doc'];
    const ref = meshSync(doc as never, {
      room: 'r',
      writer: 'w',
      transport: directTransport(this.relay, { writer: 'w', kind: 'human' }),
      injector,
    });
    await drain();
    doc.set({ room: 1 });
    TestBed.tick();
    await drain();
    ref.close();
    await drain();
    this.reset();
  }

  // ---- the tabs
  mkShell(id: string, tab: string, mode: Mode): RealShell {
    const sh = new RealShell(this, id, tab, mode);
    this.shells.push(sh);
    const injector = createEnvironmentInjector(
      [],
      TestBed.inject(EnvironmentInjector),
    );
    sh.doc = TestBed.runInInjectionContext(() =>
      store<Doc>({}),
    ) as unknown as RealShell['doc'];
    const nodes: ReactiveNode[] = [];
    const prev = setPostProducerCreatedFn((n) => nodes.push(n));
    try {
      sh.ref = meshSync(sh.doc as never, {
        room: 'r',
        writer: 'w',
        transport: () => this.factory(sh),
        injector,
        onEject: (reason) => this.callback(sh, 'eject', [reason]),
        outbox: { key: 'k', store: this.storeOf(sh), crossTab: mode },
      }) as MeshSyncRef<Doc>;
    } finally {
      setPostProducerCreatedFn(prev);
    }
    const sigs = nodes.filter(
      (n) => (n as { kind?: string }).kind === 'signal',
    ) as (ReactiveNode & { value: unknown })[];
    const statusNode = (sh.ref.status as unknown as Record<symbol, unknown>)[
      SIGNAL
    ];
    if (sigs[0] !== statusNode || sigs[3].value !== undefined)
      throw new Error('the shell signals are not where the adapter reads them');
    sh.reasonNode = sigs[3];
    this.byNode.set(sigs[7], sh);
    // an observer begins at the end of the construction: what changed inside it (the broker's own "not available") is heard then
    sh.changed();
    return sh;
  }
  kill(tab: string) {
    this.deadTabs.add(tab);
    for (const s of this.shells)
      if (s.tab === tab && !s.dead) {
        s.dead = true;
        if (s.conn?.open) {
          s.conn.open = false;
          s.conn.disconnect();
        }
      }
    this.locks?.dropTab(tab);
  }

  // ---- the store
  private storeOf(sh: RealShell): JournalStore {
    return {
      get: (k) => this.call(sh, 'get', partOf(k)) as Promise<JournalEntry>,
      claim: (k, value, rank) =>
        this.call(sh, 'claim', partOf(k), value, rank) as Promise<boolean>,
      del: () => this.call(sh, 'del', 'slot') as Promise<void>,
    };
  }
  private call(
    sh: RealShell,
    op: RCall['op'],
    part: Part,
    value?: unknown,
    rank = 0,
  ): Promise<unknown> {
    if (sh.dead) {
      this.note(`${sh.id} (dead) ${op} ${part}`);
      return new Promise(() => undefined);
    }
    const copy = value === undefined ? undefined : structuredClone(value);
    if (op === 'claim' && part === 'log') {
      const b = lastBatch(copy);
      for (const r of b?.records ?? [])
        if (r.k === 'born') this.origins.set(r.origin, sh.id);
      if (!modelsBatch(b)) {
        this.extra.log++;
        const ok = this.apply(part, copy, rank);
        if (!ok) this.ownRefused = true;
        return Promise.resolve(ok);
      }
    }
    if (op === 'claim' && part === 'snap') {
      this.extra.snap++;
      return Promise.resolve(this.apply(part, copy, rank));
    }
    return new Promise((resolve, reject) => {
      const c: RCall = {
        shell: sh.id,
        op,
        part,
        value: copy,
        rank,
        landed: null,
        answered: false,
        resolve,
        reject,
      };
      (op === 'del' ? sh.dels : sh.calls).push(c);
      if (op === 'claim') {
        this.claimed.add(sh.id);
        this.seeRelease(sh.tab);
        this.view.order.push(`${sh.tab} claim ${sh.id}`);
      }
      this.view.calls.push(
        `${sh.id} ${op === 'del' ? 'del' : `${op} ${part}`}`,
      );
    });
  }
  private apply(part: Part, value: unknown, rank: number): boolean {
    const cur = this.map.get(part);
    if (cur && cur.rank >= rank) return false;
    this.map.set(part, structuredClone({ value, rank }));
    if (part === 'log') this.logRanks.set(rank, false);
    return true;
  }
  /** Who holds each rank of the log: a batch of the model's (true) or of the session's own (false). */
  private readonly logRanks = new Map<number, boolean>();
  land(c: RCall, model: 'stored' | 'refused') {
    if (c.op !== 'claim' || c.landed) return;
    c.landed = this.apply(c.part, c.value, c.rank) ? 'stored' : 'refused';
    if (c.landed === 'stored' && c.part === 'log')
      this.logRanks.set(c.rank, true);
    if (
      c.landed === 'refused' &&
      model === 'stored' &&
      c.part === 'log' &&
      this.logRanks.get(c.rank) === false
    )
      this.tookRank = true;
    this.view.calls.push(`${c.shell} land ${c.landed}`);
  }
  answer(
    c: RCall,
    how: 'read' | 'stored' | 'refused' | 'unknown',
    why: string,
  ) {
    if (c.answered) return;
    c.answered = true;
    if (this.isDead(c.shell)) return;
    if (how === 'unknown') return c.reject(new Error(why));
    if (c.op === 'get') {
      const read = this.map.get(c.part as 'log' | 'snap');
      if (c.part === 'log')
        for (const r of owedIn(read?.value)) this.shell(c.shell).owe(r);
      return c.resolve(structuredClone(read));
    }
    if (c.op === 'del') return c.resolve(undefined);
    c.resolve(c.landed === 'stored');
  }
  answerDel(c: RCall, ok: boolean) {
    if (c.answered) return;
    c.answered = true;
    if (this.isDead(c.shell)) return;
    if (ok) c.resolve(undefined);
    else c.reject(new Error('del'));
  }

  // ---- the wire
  private factory(sh: RealShell): MeshTransport {
    sh.connN++;
    if (this.connectFor !== null && this.connectFor !== sh.id)
      this.otherTimer = true;
    sh.opening = true;
    try {
      this.callback(sh, 'transport', []);
    } finally {
      sh.opening = false;
    }
    const msg = new Set<(m: ServerMsg) => void>();
    const close = new Set<(code: number, reason: string) => void>();
    const conn: Conn = {
      open: true,
      msg,
      close,
      disconnect: () => link.disconnect(),
      push: (m) => {
        if (!conn.open) return;
        for (const cb of [...msg]) cb(asJson(m));
      },
    };
    const link = this.relay.connect(
      {
        send: (m: ServerMsg) => {
          if ((m.t === 'eject' || m.t === 'reject') && m.reason === 'displaced')
            this.displaced = true;
          this.note(
            `${sh.id} <- ${m.t} ${(m as { reason?: string }).reason ?? ''}`,
          );
          if (m.t === 'env' && conn.open)
            for (const r of recsOf(m.env as OpEnvelope)) sh.echoed.add(r);
          conn.push(m);
        },
        close: () => {
          if (!conn.open) return;
          this.displaced = true;
          conn.open = false;
          link.disconnect();
          for (const cb of [...close]) cb(1000, '');
        },
      },
      { writer: 'w', kind: 'human' },
    );
    sh.conn = conn;
    return {
      send: (m: ClientMsg) => {
        if (!conn.open || sh.dead) return;
        if (m.t === 'env') {
          const env = m.env as OpEnvelope;
          const recs = recsOf(env);
          const mark = `${env.origin}@${env.version}`;
          this.note(
            `${sh.id} -> env [${recs}] ${sh.onMemory() ? 'memory' : ''} ${this.sendable(sh, mark, recs)}`,
          );
          if (recs.length && this.sendable(sh, mark, recs)) {
            sh.sentVersions.add(mark);
            this.callback(sh, 'send', [recs]);
          }
        }
        if (conn.open) link.receive(asJson(m));
      },
      onMessage: (cb) => {
        msg.add(cb);
        return () => msg.delete(cb);
      },
      onClose: (cb) => {
        close.add(cb);
        return () => close.delete(cb);
      },
      close: () => {
        if (!conn.open) return;
        conn.open = false;
        link.disconnect();
      },
    };
  }
  /** A send is the model's when it was not sent before and its write was stored in this step (over a memory journal, which stores at once: written while this connection was open, or held for the first one). */
  storedThisStep = new Set<string>();
  private sendable(
    sh: RealShell,
    mark: string,
    recs: readonly number[],
  ): boolean {
    if (sh.sentVersions.has(mark)) return false;
    if (!sh.onMemory()) return this.storedThisStep.has(mark);
    return recs.every((r) => {
      const on = sh.writtenOn.get(r) ?? 0;
      return on === sh.connN || (on === 0 && sh.connN === 1);
    });
  }
  /** The writes a stored claim carried, by origin and version: they may be sent in this step. */
  noteStored(c: RCall) {
    for (const r of lastBatch(c.value)?.records ?? [])
      if (r.k === 'write')
        this.storedThisStep.add(`${r.env.origin}@${r.env.version}`);
  }
  eject(sh: RealShell, reason: string): boolean {
    const c = sh.conn;
    if (!c?.open) return false;
    c.push({ t: 'eject', room: 'r', writer: 'w', reason } as ServerMsg);
    return true;
  }
  drop(sh: RealShell): boolean {
    const c = sh.conn;
    if (!c?.open) return false;
    c.open = false;
    c.disconnect();
    for (const cb of [...c.close]) cb(1006, 'dropped');
    return true;
  }

  // ---- the application
  track(id: string, p: Promise<void>) {
    p.then(
      () => this.settle(id, 'ok'),
      (e: unknown) =>
        this.settle(id, e instanceof Error ? e.message : String(e)),
    );
  }
  private settle(id: string, how: string) {
    this.settled.set(id, how);
    this.view.settles.push(`${id} ${how}`);
  }
  write(sh: RealShell, recs: readonly number[]) {
    for (const r of recs) {
      sh.owe(r);
      sh.writtenOn.set(r, sh.conn?.open || sh.opening ? sh.connN : 0);
    }
    const next: Doc = { ...untracked(sh.doc) };
    for (const r of recs) next['r' + r] = r;
    sh.doc.set(next);
  }
  /** Shells with a claim of the model's out at some point of this step: the session's own groups may be counted in their storing. */
  readonly claimed = new Set<string>();
  /** A real health value matches the model's when equal, or, for a shell in `claimed`, when its storing is at least the model's. */
  healthFits(model: string, real: string): boolean {
    if (model === real) return true;
    const [ms, , mn, mf] = model.split(' ');
    const [rs, , rn, rf] = real.split(' ');
    return ms === rs && mf === rf && this.claimed.has(ms) && +rn >= +mn;
  }
  callback(sh: RealShell, kind: CbKind, args: readonly unknown[]): void {
    if (sh.dead) return;
    const head = `${sh.id} ${kind} ${fmtArgs(kind, args)}`;
    const line =
      kind === 'health' || kind === 'status'
        ? head
        : `${head} | ${fmtSeenCb(sh.seen())}`;
    this.view[
      kind === 'health' ? 'health' : kind === 'status' ? 'status' : 'cbs'
    ].push(line);
    const q = this.queues.get(RealWorld.queueOf(head));
    if (!q || q.stopped) return;
    const plan = q.plans[q.at];
    if (kind === 'health') {
      if (!plan || !this.healthFits(plan.head, head)) return;
      q.at++;
    } else {
      q.at++;
      if (!plan || plan.head !== head) {
        q.stopped = true;
        this.strayed = true;
        return;
      }
    }
    if (plan.act !== 'throw') return this.inTab(sh.tab, () => this.act(plan));
    const v =
      plan.thrown === 'error'
        ? new Error('application callback')
        : plan.thrown === 'string'
          ? 'application callback'
          : plan.thrown === 'object'
            ? { callback: true }
            : undefined;
    this.failing = v;
    this.failingSet = plan.reporterFails;
    throw v;
  }
  private act(plan: Plan) {
    if (plan.act === 'shell') {
      const n = plan.shell as { id: string; tab: string; mode: Mode };
      this.mkShell(n.id, n.tab, n.mode);
      return;
    }
    for (const t of plan.targets) {
      const to = this.shell(t.shell);
      if (to.dead) continue;
      if (plan.act === 'close') to.ref.close();
      else if (plan.act === 'clear')
        this.track(t.id as string, to.ref.clearOutbox());
      else if (plan.act === 'write') this.write(to, t.records);
    }
  }
  // ---- what the real side shows
  probe() {
    for (const t of new Set(this.shells.map((x) => x.tab))) this.seeRelease(t);
    for (const s of this.shells)
      if (!s.dead) this.view.probes.push(`${s.id} ${fmtSeen(s.seen())}`);
  }
  /** What a fresh load of the store reads: the records since the last clear, as the model names them. */
  finalRecords(): string[] | null {
    if (this.map.has('snap')) return null;
    const bs =
      (this.map.get('log')?.value as { batches?: Batch[] } | undefined)
        ?.batches ?? [];
    let from = 0;
    bs.forEach((b, i) => {
      if (b.clear) from = i + 1;
    });
    const out: string[] = [];
    for (const b of bs.slice(from))
      for (const r of b.records ?? []) {
        if (r.k === 'born')
          out.push('born:' + (this.origins.get(r.origin) ?? '?'));
        if (r.k === 'write') for (const n of recsOf(r.env)) out.push(String(n));
      }
    return out;
  }
}

export type { SEv };
