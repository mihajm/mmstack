import {
  createRelay,
  type ClientMsg,
  type Relay,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import type { OpEnvelope } from '@mmstack/primitives/core';
import { agentSeat, type AgentSeat } from '../agent-seat';
import type { MeshTransport } from '../transport';
import type { CbKind } from './shell-model';
import { fmtArgs, recsOf, type Plan } from './shell-transcription-world';

// Real agent seats under the shell model's world: the real relay in process, and an application that
// acts at every callback as the model's application did. It decides nothing: every act comes from the
// model's event log; it records what the real side shows in the model's vocabulary.

export type SeatView = {
  readonly cbs: string[];
  readonly settles: string[];
  reports: number;
  readonly probes: string[];
};
export const emptySeatView = (): SeatView => ({
  cbs: [],
  settles: [],
  reports: 0,
  probes: [],
});

type Doc = Record<string, number>;
const ROOM = 'r';
const WRITER = 'w';
const CTX = { writer: WRITER, kind: 'agent' } as const;

type Conn = {
  open: boolean;
  readonly msg: Set<(m: ServerMsg) => void>;
  readonly close: Set<(code: number, reason: string) => void>;
  readonly disconnect: () => void;
  readonly push: (m: ServerMsg) => void;
};

const asJson = <T>(m: T): T => JSON.parse(JSON.stringify(m)) as T;

export class SeatShell {
  dead = false;
  conn: Conn | null = null;
  ref!: AgentSeat<Doc>;
  /** Connections made; inside the factory a write is made on the connection being opened. */
  connN = 0;
  opening = false;
  /** The records written through this seat, the connection open at each write (0: none), and those the room's echo brought back. */
  readonly written = new Set<number>();
  readonly writtenOn = new Map<number, number>();
  readonly echoed = new Set<number>();
  /** Env versions already sent once: a later frame of the same version is a resend. */
  readonly sentVersions = new Set<string>();
  /** The room owed this seat a write at some point of the step. */
  owedInStep = false;
  /** The room's echo of a write of this seat came in this step: the seat then records the room's acknowledgement in its journal. */
  echoedInStep = false;
  constructor(
    readonly id: string,
    readonly tab: string,
  ) {}
  /** The seat ended in the step the room's echo of its write came: its acknowledgement may not have been stored, and the real `acked()` stays false. */
  ackOutAtEnd = false;
  roomOwes(): boolean {
    if (this.ackOutAtEnd) return true;
    for (const r of this.written) if (!this.echoed.has(r)) return true;
    return false;
  }
  owe(r: number) {
    this.written.add(r);
    if (!this.echoed.has(r)) this.owedInStep = true;
  }
  /** What a seat shows: its status and `acked()`. */
  seen(): string {
    return `${this.ref.status()} ${this.ref.acked()}`;
  }
}

export class SeatWorld {
  view: SeatView = emptySeatView();
  readonly seats: SeatShell[] = [];
  readonly relay: Relay = createRelay();
  readonly deadTabs = new Set<string>();
  /** What the real side did in this step and the one before, in order (for reading a difference). */
  readonly trace: string[] = [];
  prevTrace: string[] = [];
  /** The seat a schedule's reconnect is for, until the step's end; another live seat's reconnect timer fired with it. */
  connectFor: string | null = null;
  otherTimer = false;
  /** The relay displaced or closed a connection of a seat. */
  displaced = false;
  /** A real callback came that its plan did not foresee. */
  strayed = false;
  private queues = new Map<
    string,
    { plans: Plan[]; at: number; stopped: boolean }
  >();
  private failing: unknown = undefined;
  private failingSet = false;
  private prevReport: PropertyDescriptor | undefined;

  constructor() {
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
  }
  dispose() {
    for (const s of this.seats) s.ref.close();
    const g = globalThis as Record<string, unknown>;
    if (this.prevReport)
      Object.defineProperty(g, 'reportError', this.prevReport);
    else delete g['reportError'];
  }
  reset() {
    this.view = emptySeatView();
    this.prevTrace = this.trace.splice(0);
    this.connectFor = null;
    for (const s of this.seats) {
      s.owedInStep = s.roomOwes();
      s.echoedInStep = false;
    }
  }
  note(x: string) {
    this.trace.push(x);
  }
  seat(id: string): SeatShell {
    const s = this.seats.find((x) => x.id === id);
    if (!s) throw new Error('no real seat ' + id);
    return s;
  }
  /** The room exists before the run: a seat of its own seeds it and leaves, so no seat meets an empty room. */
  async openRoom(drain: () => Promise<void>) {
    const ref = agentSeat<Doc>(
      {},
      {
        room: ROOM,
        writer: WRITER,
        transport: () => this.wire(null),
      },
    );
    await drain();
    ref.write(() =>
      (ref.doc as unknown as { set(v: Doc): void }).set({ room: 1 }),
    );
    await drain();
    ref.close();
    await drain();
    this.reset();
  }
  mkSeat(id: string, tab: string): SeatShell {
    const sh = new SeatShell(id, tab);
    this.seats.push(sh);
    this.note(`mk ${id}`);
    sh.ref = agentSeat<Doc>(
      {},
      {
        room: ROOM,
        writer: WRITER,
        transport: () => this.factory(sh),
        onEject: (reason) => this.callback(sh, 'eject', [reason]),
      },
    );
    return sh;
  }
  kill(tab: string) {
    this.deadTabs.add(tab);
    for (const s of this.seats)
      if (s.tab === tab && !s.dead) {
        s.dead = true;
        if (s.conn?.open) {
          s.conn.open = false;
          s.conn.disconnect();
        }
      }
  }

  // ---- the wire
  private factory(sh: SeatShell): MeshTransport {
    sh.connN++;
    // a dead tab runs no timer: one that fires in this process is not the tab's
    if (this.connectFor !== null && this.connectFor !== sh.id && !sh.dead)
      this.otherTimer = true;
    sh.opening = true;
    try {
      this.callback(sh, 'transport', []);
    } finally {
      sh.opening = false;
    }
    return this.wire(sh);
  }
  private wire(sh: SeatShell | null): MeshTransport {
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
          if (sh && (m.t === 'eject' || m.t === 'reject'))
            if (m.reason === 'displaced') this.displaced = true;
          if (sh)
            this.note(
              `${sh.id} <- ${m.t} ${(m as { reason?: string }).reason ?? ''}`,
            );
          if (sh && m.t === 'env' && conn.open)
            for (const r of recsOf(m.env as OpEnvelope)) {
              if (sh.written.has(r)) sh.echoedInStep = true;
              sh.echoed.add(r);
            }
          conn.push(m);
        },
        close: () => {
          if (!conn.open) return;
          if (sh) this.displaced = true;
          conn.open = false;
          link.disconnect();
          for (const cb of [...close]) cb(1000, '');
        },
      },
      CTX,
    );
    if (sh) sh.conn = conn;
    return {
      send: (m: ClientMsg) => {
        if (!conn.open || sh?.dead) return;
        if (sh && m.t === 'env') {
          const env = m.env as OpEnvelope;
          const recs = recsOf(env);
          const mark = `${env.origin}@${env.version}`;
          const ok = recs.length > 0 && this.sendable(sh, mark, recs);
          this.note(`${sh.id} -> env [${recs}] ${ok}`);
          if (ok) {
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
  /** A send is the model's when it was not sent before and its records were written while this connection was open or being opened, or held for the first one; else it is the session's resend after a welcome. */
  private sendable(
    sh: SeatShell,
    mark: string,
    recs: readonly number[],
  ): boolean {
    if (sh.sentVersions.has(mark)) return false;
    return recs.every((r) => {
      const on = sh.writtenOn.get(r) ?? 0;
      return on === sh.connN || (on === 0 && sh.connN === 1);
    });
  }
  eject(sh: SeatShell, reason: string): boolean {
    const c = sh.conn;
    if (!c?.open) return false;
    c.push({ t: 'eject', room: ROOM, writer: WRITER, reason } as ServerMsg);
    return true;
  }
  drop(sh: SeatShell): boolean {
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
    this.note(`settle ${id} ${how}`);
    this.view.settles.push(`${id} ${how}`);
  }
  write(sh: SeatShell, recs: readonly number[]) {
    for (const r of recs) {
      sh.owe(r);
      sh.writtenOn.set(r, sh.conn?.open || sh.opening ? sh.connN : 0);
    }
    const next: Doc = { ...(sh.ref.snapshot() as Doc) };
    for (const r of recs) next['r' + r] = r;
    sh.ref.write(() =>
      (sh.ref.doc as unknown as { set(v: Doc): void }).set(next),
    );
  }
  /** The application's plans for the callbacks of this step, per seat, each matched in its order. */
  setPlans(plans: readonly Plan[]) {
    this.queues = new Map();
    for (const p of plans) {
      const k = p.head.split(' ')[0];
      const q = this.queues.get(k) ?? { plans: [], at: 0, stopped: false };
      q.plans.push(p);
      this.queues.set(k, q);
    }
  }
  callback(sh: SeatShell, kind: CbKind, args: readonly unknown[]): void {
    if (sh.dead) return;
    const head = `${sh.id} ${kind} ${fmtArgs(kind, args)}`;
    const line = `${head} | ${sh.seen().split(' ')[0]}`;
    this.note('cb ' + line);
    this.view.cbs.push(line);
    const q = this.queues.get(sh.id);
    if (!q || q.stopped) return;
    const plan = q.plans[q.at++];
    if (!plan || plan.head !== head) {
      q.stopped = true;
      this.strayed = true;
      return;
    }
    if (plan.act !== 'throw') return this.act(plan);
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
      const n = plan.shell as { id: string; tab: string };
      this.mkSeat(n.id, n.tab);
      return;
    }
    for (const t of plan.targets) {
      const to = this.seat(t.shell);
      if (to.dead) continue;
      if (plan.act === 'close') to.ref.close();
      else if (plan.act === 'clear')
        this.track(t.id as string, to.ref.clearOutbox());
      else if (plan.act === 'write') this.write(to, t.records);
    }
  }
  /** What each seat shows at the end of a step. */
  probe() {
    for (const s of this.seats)
      if (!s.dead) this.view.probes.push(`${s.id} ${s.seen()}`);
  }
}
