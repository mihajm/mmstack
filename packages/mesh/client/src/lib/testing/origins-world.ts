import { createWatch } from '@angular/core/primitives/signals';
import {
  createRelay,
  type ClientMsg,
  type Hlc,
  type RegisterCheckpoint,
  type Relay,
  type RoomSnapshot,
  type RoomState,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  createStoreContext,
  createHlcClock,
  opSync,
  store,
  type transactionHold,
  type JournalStore,
  type WritableSignalStore,
  type OpSync,
} from '@mmstack/primitives/core';
import { meshSession, type MeshSession } from '../session';
import { openSessionJournal, restoreEngine } from '../session-boot';
import { floorAt, type JournalVerdict } from '../session-journal';
import type { SessionJournal } from '../session-journal-handle';

// Real sessions over a real relay that forgets silent origins, on connections moved by hand: a frame
// goes up or down only when a step moves it. A ledger outside the relay keeps what the relay may
// have forgotten, and every admission and every verdict is judged against it.

export const ROOM = 'r';
export type Doc = {
  title: string;
  other: string;
  items: Record<string, { n: number; m?: number }>;
};
type Welcome = Extract<ServerMsg, { t: 'welcome' }>;
type Timer = { readonly fn: () => void; readonly ms: number };

const later = (a: Hlc, b: Hlc): boolean =>
  a.p > b.p || (a.p === b.p && a.l > b.l);
const copy = <T>(x: T): T => structuredClone(x);

export const flush = async (): Promise<void> => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};

/** A document of the host, from no origin a client has. */
export const hostDoc = (p: number): RegisterCheckpoint[] => [
  {
    path: [],
    siblings: [
      {
        kind: 'set',
        writer: 'h',
        origin: 'host',
        hlc: { p, l: 0 },
        epoch: 0,
        value: { title: 'h', other: 'h', items: {} },
      },
    ],
    water: {},
  },
];

/** One connection: what waits to go up and what waits to come down. */
class Link {
  readonly up: ClientMsg[] = [];
  readonly down: ServerMsg[] = [];
  open = true;
  taken = true;
  private readonly heard = new Set<(m: ServerMsg) => void>();
  private readonly closed = new Set<(code: number, reason: string) => void>();
  private readonly conn: ReturnType<Relay['connect']>;

  constructor(
    relay: Relay,
    writer: string,
    private readonly onWelcome: (m: Welcome) => void,
    private readonly onEnv: (version: number) => void,
  ) {
    this.conn = relay.connect(
      {
        send: (m) => void this.down.push(copy(m)),
        close: () => void (this.taken = false),
      },
      { writer },
    );
  }

  readonly transport = {
    send: (m: ClientMsg): void => {
      if (m.t === 'env') this.onEnv(m.env.version);
      if (this.open) this.up.push(copy(m));
    },
    onMessage: (cb: (m: ServerMsg) => void) => {
      this.heard.add(cb);
      return () => void this.heard.delete(cb);
    },
    onClose: (cb: (code: number, reason: string) => void) => {
      this.closed.add(cb);
      return () => void this.closed.delete(cb);
    },
    close: () => void (this.open = false),
  };

  toRelay(): void {
    const m = this.up.shift();
    if (m && this.taken) this.conn.receive(m);
  }
  toClient(): void {
    const m = this.down.shift();
    if (!m || !this.open) return;
    if (m.t === 'welcome') this.onWelcome(m);
    for (const cb of [...this.heard]) cb(m);
  }
  /** The client's side is lost. */
  lose(): void {
    if (!this.open) return;
    this.open = false;
    for (const cb of [...this.closed]) cb(1006, '');
  }
  /** The relay hears of it. */
  gone(): void {
    if (!this.taken) return;
    this.taken = false;
    this.conn.disconnect();
  }
}

type Ledger = {
  readonly admitted: Map<string, number>;
  readonly highest: Map<string, number>;
  readonly handedOut: Map<string, Hlc>;
  dropped: boolean;
};
const copyLedger = (l: Ledger): Ledger => ({
  admitted: new Map(l.admitted),
  highest: new Map(l.highest),
  handedOut: new Map(l.handedOut),
  dropped: l.dropped,
});

export type OriginsWorld = ReturnType<typeof originsWorld>;
export type OriginsClient = {
  readonly name: string;
  readonly origin: string;
  readonly isSaved: boolean;
  readonly doc: WritableSignalStore<Doc>;
  readonly sync: OpSync<Doc>;
  readonly session: MeshSession;
  readonly journal: SessionJournal;
  readonly verdicts: readonly { version: number; verdict: JournalVerdict }[];
  readonly links: readonly Link[];
  isAlive: boolean;
  /** Steps it stays without a connection. */
  away: number;
  link(): Link;
  /** The last snapshot or delta it read. */
  welcome(): Welcome | undefined;
  set<K extends keyof Doc>(key: K, value: Doc[K]): void;
  /** Runs the reconnect that waits, if one does; the limit of a hello stays. */
  reconnect(): boolean;
  sendAll(): Promise<void>;
  leave(steps?: number): Promise<void>;
  kill(): void;
};

export function originsWorld(
  opt: {
    readonly afterCuts?: number;
    /** A row is stored only when `owed` is told so. */
    readonly waits?: boolean;
    readonly journalLimit?: number;
  } = {},
) {
  const faults: string[] = [];
  const counts = new Map<string, number>();
  const count = (what: string): void =>
    void counts.set(what, (counts.get(what) ?? 0) + 1);
  const limit = opt.afterCuts ?? Infinity;

  let now = 1_000_000;
  let mayBump = false;
  let index = 0;
  let ledger: Ledger = {
    admitted: new Map(),
    highest: new Map(),
    handedOut: new Map(),
    dropped: false,
  };
  type Stored = { readonly room: RoomSnapshot; readonly ledger: Ledger };
  let latest: Stored | undefined;
  let durable: Stored | undefined;
  const owed: (() => void)[] = [];
  const older: (readonly RegisterCheckpoint[])[] = [];

  const persist = (s: RoomState): void | Promise<void> => {
    const g = s.generation;
    if (g.index !== index) {
      index = g.index;
      count('cut');
      const before = latest?.room.generation;
      for (const o of Object.keys(before?.receipts ?? {}))
        if (
          !Object.hasOwn(g.receipts, o) ||
          (before?.passing?.[o] !== undefined && g.passing?.[o] === undefined)
        ) {
          ledger.dropped = true;
          count('dropped');
        }
      for (const [o, h] of Object.entries(g.preCutMax)) {
        const had = ledger.handedOut.get(o);
        if (!had || later(h, had)) ledger.handedOut.set(o, h);
      }
      if ((g.floor ?? 0) > 0 && !ledger.dropped)
        faults.push('FLOOR above 0 in a room that dropped nothing');
    }
    const { checkpoint, ...plain } = s;
    const mine: Stored = {
      room: copy({ ...plain, registers: checkpoint() }) as RoomSnapshot,
      ledger: copyLedger(ledger),
    };
    latest = mine;
    if (!opt.waits) return void (durable = mine);
    return new Promise<void>((done) =>
      owed.push(() => {
        durable = mine;
        done();
      }),
    );
  };

  const boot = (afterCuts = opt.afterCuts, from?: RoomSnapshot): Relay => {
    const made = createRelay({
      journalLimit: opt.journalLimit,
      policy: { verifyCitations: true, canBump: () => mayBump },
      ...(afterCuts === undefined
        ? {}
        : { compaction: { origins: { afterCuts } } }),
      onCommit: (_, e, s) => {
        const key = `${e.origin}#${e.version}`;
        if (ledger.admitted.has(key)) faults.push(`TWICE ${key} was admitted`);
        const out = ledger.handedOut.get(e.origin);
        if (out && !later(e.hlc, out))
          faults.push(`BELOW ${key} is at or below a stamp handed out`);
        if (e.version < (ledger.highest.get(e.origin) ?? 0))
          faults.push(`BELOW ${key} came after a later one`);
        ledger.highest.set(e.origin, e.version);
        ledger.admitted.set(key, index);
        count('admitted');
        return persist(s);
      },
      onRow: (_, __, s) => persist(s),
    });
    if (from) made.hydrate(ROOM, copy(from));
    return made;
  };
  let relay = boot();

  const clients: OriginsClient[] = [];

  const client = async (
    name: string,
    how: {
      readonly saved?: JournalStore;
      readonly hold?: ReturnType<typeof transactionHold>;
    } = {},
  ): Promise<OriginsClient> => {
    const { journal, origin } = await openSessionJournal(
      how.saved ? { store: how.saved, key: 'k' } : undefined,
    );
    const writer = how.saved ? 'saved' : name;
    const verdicts: { version: number; verdict: JournalVerdict }[] = [];
    const links: Link[] = [];
    let timers: Timer[] = [];
    let handed = 0;
    let welcome: Welcome | undefined;

    const isAway = (held = Infinity): boolean => held < (welcome?.floor ?? 0);
    const judge = (group: Parameters<typeof journal.submit>[0]): void => {
      const before = journal.state();
      const pending = before.entries.filter((e) => e.verdict === null);
      const expired: number[] = [];
      for (const r of group) {
        if (r.k !== 'judged' && r.k !== 'acked') continue;
        const had = ledger.admitted.has(`${origin}#${r.version}`);
        const of = `${name}#${r.version}`;
        if (r.k === 'acked') {
          if (!had && !before.carried.includes(r.version))
            faults.push(`FALSE ${of} told as taken, never was`);
          continue;
        }
        verdicts.push({ version: r.version, verdict: r.verdict });
        count(`${r.verdict}${had ? ', and the room had it' : ''}`);
        if (r.verdict === 'expired') expired.push(r.version);
        // a seed of a room that no longer answers for it is fenced, taken or not: it lists no write
        else if (
          had &&
          pending.some((e) => e.env.version === r.version) &&
          !(r.verdict === 'fenced' && isAway(before.gen?.index))
        )
          faults.push(`FALSE ${of} told ${r.verdict}, was taken`);
      }
      if (!expired.length) return;
      const held = before.gen?.index ?? Infinity;
      const w = welcome as Welcome;
      if (how.saved) faults.push(`EXPIRED ${name} has a saved outbox`);
      if (held >= (w.floor ?? 0))
        faults.push(`EXPIRED ${name} held ${held}, the floor is ${w.floor}`);
      if (held >= w.index - limit)
        faults.push(`EXPIRED ${name} was away for ${limit} cuts or fewer`);
      if (!pending.some((e) => e.env.version <= handed))
        faults.push(`EXPIRED ${name} had no sent write without an answer`);
      const left = pending.filter(
        (e) =>
          !group.some((r) => r.k === 'judged' && r.version === e.env.version),
      );
      if (left.length)
        faults.push(
          `HALF ${name} expired ${expired}, kept ${left.map((e) => e.env.version)}`,
        );
    };
    const submit = journal.submit;
    journal.submit = (group) => {
      judge(group);
      return submit(group);
    };

    const doc = store<Doc>(
      { title: 'i', other: 'i', items: {} },
      createStoreContext(),
    );
    const sync = opSync(doc as never, {
      writer,
      origin,
      clock: createHlcClock(() => now),
      driver: (run) => {
        const w = createWatch(
          () => run(),
          () => undefined,
          false,
        );
        w.notify();
        return { destroy: () => w.destroy() };
      },
      emissionFloor: (path) => floorAt(journal.state(), path),
      hold: how.hold,
    }) as OpSync<Doc>;
    restoreEngine(sync, journal);
    const session: MeshSession = meshSession({
      room: ROOM,
      writer,
      sync,
      journal,
      policyVersion: 0,
      passing: !how.saved,
      holds: !!how.hold,
      transport: () => {
        const link = new Link(
          relay,
          writer,
          (m) => (welcome = m),
          (version) => (handed = Math.max(handed, version)),
        );
        links.push(link);
        return link.transport;
      },
      // below the limit of a hello, which `reconnect` tells it apart by
      reconnect: { maxDelayMs: 8_000 },
      schedule: {
        set: (fn, ms) => {
          const t: Timer = { fn, ms };
          timers.push(t);
          return t;
        },
        clear: (t) => void (timers = timers.filter((x) => x !== t)),
      },
      reauthor: (i) => sync.emitOps(i.raws, { bump: i.bump }),
      hooks: {
        onStatus: () => undefined,
        onCallbackError: (e) => faults.push(`RAISED ${name}: ${e}`),
      },
    });
    const c: OriginsClient = {
      name,
      origin,
      isSaved: !!how.saved,
      doc,
      sync,
      session,
      journal,
      verdicts,
      links,
      isAlive: true,
      away: 0,
      link: () => links[links.length - 1],
      welcome: () => welcome,
      set: <K extends keyof Doc>(key: K, value: Doc[K]): void => {
        now++;
        (doc[key] as { set(v: Doc[K]): void }).set(value);
        sync.flush();
      },
      reconnect: () => {
        const t = timers.find((x) => x.ms < 14_000);
        timers = timers.filter((x) => x !== t);
        t?.fn();
        return !!t;
      },
      sendAll: async (): Promise<void> => {
        await flush();
        while (links[links.length - 1].up.length) {
          links[links.length - 1].toRelay();
          await flush();
        }
      },
      leave: async (steps = Infinity): Promise<void> => {
        links[links.length - 1].lose();
        links[links.length - 1].gone();
        c.away = steps;
        await flush();
      },
      kill: (): void => {
        c.isAlive = false;
        for (const l of links) l.open = false;
        session.close();
        sync.destroy();
      },
    };
    clients.push(c);
    session.connect();
    await flush();
    return c;
  };

  /** Moves everything until nothing moves; a client that is away stays away. */
  const pump = async (): Promise<void> => {
    await flush();
    for (let round = 0; round < 3000; round++) {
      let moved = false;
      while (owed.length) {
        owed.shift()?.();
        moved = true;
        await flush();
      }
      for (const c of clients)
        for (const l of c.links) {
          if (!l.open && l.taken && !l.up.length) {
            l.gone();
            moved = true;
          }
          while (l.up.length) {
            l.toRelay();
            moved = true;
            await flush();
          }
          while (l.down.length) {
            l.toClient();
            moved = true;
            await flush();
          }
        }
      for (const c of clients)
        if (c.isAlive && c.away <= 0 && c.reconnect()) {
          moved = true;
          await flush();
        }
      if (!moved) return;
    }
    faults.push('NEVER quiet');
  };

  return {
    faults,
    counts,
    count,
    clients,
    client,
    pump,
    owed,
    older,
    admitted: (c: { origin: string }): number[] =>
      [...ledger.admitted.keys()]
        .filter((k) => k.startsWith(`${c.origin}#`))
        .map((k) => Number(k.split('#')[1])),
    index: () => index,
    now: () => now,
    pass: (ms: number) => void (now += ms),
    allowBumps: (may: boolean) => void (mayBump = may),
    registers: () => copy(latest?.room.registers ?? []),
    cut: (seed?: readonly RegisterCheckpoint[]): boolean => {
      now++;
      if (!latest) return false;
      const was = latest.room.registers ?? [];
      const done = relay.cut(
        ROOM,
        seed ? { reason: 'rollback', seed } : { reason: 'compaction' },
      );
      if (done) older.push(copy(was));
      return done;
    },
    /** The room is lost: the relay starts with none. */
    anew: async (): Promise<void> => {
      latest = durable = undefined;
      index = 0;
      ledger = {
        admitted: new Map(),
        highest: new Map(),
        handedOut: new Map(),
        dropped: false,
      };
      for (const c of clients) for (const l of c.links) l.taken = false;
      relay = boot();
      for (const c of clients) if (c.isAlive) c.link().lose();
      await flush();
    },
    /** The relay dies and starts from what was stored, with another limit if one is given. */
    restart: async (afterCuts = opt.afterCuts): Promise<void> => {
      if (!durable) return;
      owed.length = 0;
      for (const c of clients)
        for (const l of c.links) {
          l.taken = false;
          l.up.length = 0;
          l.down.length = 0;
        }
      latest = durable;
      ledger = copyLedger(durable.ledger);
      index = durable.room.generation?.index ?? 0;
      relay = boot(afterCuts, durable.room);
      count('restart');
      for (const c of clients) if (c.isAlive) c.link().lose();
      await flush();
    },
  };
}
