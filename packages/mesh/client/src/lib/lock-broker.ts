/** What a user of a lock broker does at each answer. */
export type LockAsk = {
  /** Told "not available", it keeps waiting for the lock. */
  readonly waits: boolean;
  readonly granted: () => void;
  readonly refused: () => void;
  /** The lock manager failed: the user goes on without the lock. */
  readonly broken: () => void;
};

export type LockBrokerState =
  | 'none'
  | 'probing'
  | 'queued'
  | 'held'
  | 'returning';

type User = LockAsk & {
  readonly seq: number;
  waiter: boolean;
  ended: boolean;
};

type Manager = Pick<LockManager, 'request'>;

const report = (e: unknown): void => {
  const r = (globalThis as { reportError?: (e: unknown) => void }).reportError;
  if (typeof r === 'function') r(e);
  else console.error(e);
};
const call = (f: () => void): void => {
  try {
    f();
  } catch (e) {
    report(e);
  }
};

// One party per lock manager and name: at most one request out, never aborted, a probe first and a
// queued request only right after a refusal; what this page itself holds or queues for, it answers.
class Broker {
  state: LockBrokerState = 'none';
  private req: number | null = null;
  private count = 0;
  private seqs = 0;
  private queued = false;
  private probeFor: User | null = null;
  private holder: User | null = null;
  private release: { readonly req: number; readonly go: () => void } | null =
    null;
  private readonly line: User[] = [];
  private deciding = false;
  private again = false;

  constructor(
    private readonly m: Manager,
    private readonly name: string,
    private readonly idle: (b: Broker) => void,
  ) {}

  ask(a: LockAsk): () => void {
    const u: User = { ...a, seq: ++this.seqs, waiter: false, ended: false };
    this.line.push(u);
    this.redecide();
    return () => this.end(u);
  }

  private end(u: User): void {
    if (u.ended) return;
    u.ended = true;
    if (this.holder === u) return this.letGo();
    const at = this.line.indexOf(u);
    if (at >= 0) this.line.splice(at, 1);
  }

  private letGo(): void {
    this.holder = null;
    this.giveBack();
  }

  private giveBack(): void {
    this.state = 'returning';
    const r = this.release;
    if (r && r.req === this.req) {
      this.release = null;
      r.go();
    }
    this.redecide();
  }

  private settled(): void {
    this.state = 'none';
    this.req = null;
    this.queued = false;
    this.redecide();
  }

  private send(u: User, ifAvailable: boolean): void {
    const req = ++this.count;
    this.req = req;
    this.queued = !ifAvailable;
    this.state = ifAvailable ? 'probing' : 'queued';
    this.probeFor = ifAvailable ? u : null;
    // its callback has run: a rejection after that is a settling, not a broken manager
    const seen = { called: false };
    let p: Promise<unknown>;
    try {
      p = this.m.request(
        this.name,
        ifAvailable
          ? { mode: 'exclusive', ifAvailable }
          : { mode: 'exclusive' },
        (lock) => this.callback(req, lock, seen),
      );
    } catch {
      return this.broke(req);
    }
    p.then(
      () => this.heard('settle', req),
      () => (seen.called ? this.heard('settle', req) : this.broke(req)),
    );
  }

  private callback(
    req: number,
    lock: unknown,
    seen: { called: boolean },
  ): Promise<void> | undefined {
    seen.called = true;
    if (req !== this.req) return undefined;
    if (lock === null) {
      this.heard('not', req);
      return undefined;
    }
    return new Promise<void>((go) => {
      this.release = { req, go };
      this.heard('grant', req);
    });
  }

  private broke(req: number): void {
    if (req !== this.req) return;
    const p = this.probeFor;
    const told = [
      ...(p && !this.line.includes(p) ? [p] : []),
      ...this.line.splice(0),
    ];
    this.probeFor = null;
    this.state = 'none';
    this.req = null;
    this.queued = false;
    const outer = this.deciding;
    this.deciding = true;
    try {
      for (const u of told)
        if (!u.ended) {
          u.ended = true;
          call(u.broken);
        }
    } finally {
      this.deciding = outer;
    }
    this.redecide();
  }

  private heard(what: 'grant' | 'not' | 'settle', req: number): void {
    if (req !== this.req) return;
    if (this.deciding) return this.answer(what);
    this.deciding = true;
    try {
      this.answer(what);
    } finally {
      this.deciding = false;
    }
    this.redecide();
  }

  // a hearing is done whole before anyone waiting is decided: an ask made by a user it calls joins the end
  private answer(what: 'grant' | 'not' | 'settle'): void {
    if (what === 'settle') return this.settled();
    const p = this.probeFor;
    this.probeFor = null;
    if (what === 'not') {
      this.state = 'none';
      this.req = null;
      if (p && !p.ended && !p.waiter) this.tellNo(p);
      const waiter = this.line.find((x) => x.waiter && !x.ended);
      if (waiter) this.send(waiter, false);
      return this.redecide();
    }
    const to = !this.queued
      ? p && !p.ended
        ? p
        : null
      : (this.line.find((x) => x.waiter && !x.ended) ?? null);
    this.queued = false;
    if (!to) return this.giveBack();
    this.give(to);
  }

  private give(to: User): void {
    const at = this.line.indexOf(to);
    if (at >= 0) this.line.splice(at, 1);
    this.state = 'held';
    this.holder = to;
    call(to.granted);
    this.redecide();
  }

  private tellNo(u: User): void {
    if (u.waits) {
      u.waiter = true;
      const at = this.line.findIndex((x) => x.seq > u.seq);
      this.line.splice(at < 0 ? this.line.length : at, 0, u);
    }
    call(u.refused);
  }

  private redecide(): void {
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
    // nothing at the manager and nobody to serve: a late hearing of an old request changes nothing
    if (this.state === 'none' && !this.holder && this.line.length === 0)
      this.idle(this);
  }

  private pass(): void {
    for (const u of [...this.line]) {
      if (!this.line.includes(u)) continue;
      if (u.ended) {
        this.line.splice(this.line.indexOf(u), 1);
        continue;
      }
      if (u.waiter) {
        if (this.state === 'none') this.send(u, true);
        continue;
      }
      const held = !!this.holder && !this.holder.ended;
      if (held || this.state === 'queued') {
        this.line.splice(this.line.indexOf(u), 1);
        this.tellNo(u);
      } else if (this.state === 'none') {
        this.line.splice(this.line.indexOf(u), 1);
        this.send(u, true);
      }
    }
  }
}

// one table per lock manager object: where the runtime has one lock manager for the whole process
// (Node has one), every handle in that process is a handle of one page to it
const brokers = new WeakMap<object, Map<string, Broker>>();

const forget = (m: Manager, name: string, b: Broker): void => {
  const byName = brokers.get(m);
  if (byName?.get(name) !== b) return;
  byName.delete(name);
  if (byName.size === 0) brokers.delete(m);
};

const brokerOf = (m: Manager, name: string): Broker => {
  let byName = brokers.get(m);
  if (!byName) brokers.set(m, (byName = new Map()));
  let b = byName.get(name);
  if (!b)
    byName.set(name, (b = new Broker(m, name, (x) => forget(m, name, x))));
  return b;
};

/**
 * Asks for the exclusive lock `name` of `locks`, through the one broker this page has for that
 * lock manager and name. Returns the user's one act: end (let go of the lock, or stop waiting).
 */
export const askLock = (
  locks: Manager,
  name: string,
  ask: LockAsk,
): (() => void) => brokerOf(locks, name).ask(ask);

/** The lock names `locks` has a broker for; a broker with nothing out and nobody to serve is forgotten. */
export const lockBrokerNames = (locks: Manager): readonly string[] => [
  ...(brokers.get(locks)?.keys() ?? []),
];

/** The state of the broker for `locks` and `name` (`'none'` when there is none). */
export const lockBrokerState = (
  locks: Manager,
  name: string,
): LockBrokerState => brokers.get(locks)?.get(name)?.state ?? 'none';
