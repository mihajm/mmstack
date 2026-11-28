import { createWatch } from '@angular/core/primitives/signals';
import type {
  ClientMsg,
  Hlc,
  OpPolicy,
  ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  createHlcClock,
  createJournal,
  createStoreContext,
  OP_PROTO_VERSION,
  opSync,
  store,
  storeJournalPort,
  type JournalEntry,
  type JournalStore,
  type OpEnvelope,
  type OpLogDriver,
} from '@mmstack/primitives/core';
import { describe, expect, it } from 'vitest';
import {
  meshSession,
  type MeshSession,
  type MeshSessionHooks,
} from './session';
import {
  floorAt,
  foldJournal,
  INITIAL_JOURNAL_STATE,
  restoreInput,
  type JournalRecord,
} from './session-journal';
import {
  SESSION_JOURNAL_OPTIONS,
  sessionJournal,
  type SessionJournal,
} from './session-journal-handle';
import type { MeshTransportFactory } from './transport';

// The session's welcome side over a real journal, a real engine and a relay scripted by hand: the
// install groups, generations and eligibility, the seed and its fates, the snapshot debt, the
// handshake and readiness. Storage is a memory store the test gates; a crash is a new journal,
// engine and session over the same storage. Assertions read what was sent, what the session shows,
// and what landed on storage (folded afresh).

type Doc = { a: number; b: number };
const initial = (): Doc => ({ a: 0, b: 0 });
const h = (p: number, l = 0): Hlc => ({ p, l });
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

type Gate = { records: readonly JournalRecord[]; go(): void };

// the records of the batch a log claim appends, read from the stored value
const lastBatch = (value: unknown): readonly JournalRecord[] => {
  const batches = (value as { batches: { records?: JournalRecord[] }[] })
    .batches;
  return batches[batches.length - 1].records ?? [];
};

function storage() {
  const map = new Map<string, JournalEntry>();
  let auto = true;
  const held: Gate[] = [];
  const stored: (readonly JournalRecord[])[] = [];
  const store: JournalStore = {
    get: (k) => structuredClone(map.get(k)),
    claim: (k, value, rank) =>
      new Promise<boolean>((resolve) => {
        const log = k.endsWith(':log');
        const go = () => {
          const cur = map.get(k);
          if (cur && cur.rank >= rank) return resolve(false);
          map.set(k, structuredClone({ value, rank }));
          if (log) stored.push(lastBatch(value));
          resolve(true);
        };
        if (!log || auto) go();
        else held.push({ records: lastBatch(value), go });
      }),
  };
  return {
    port: storeJournalPort(store, 'k'),
    stored,
    held,
    hold: () => (auto = false),
    flow: () => {
      auto = true;
      for (const g of held.splice(0)) g.go();
    },
    landNext: () => held.shift()?.go(),
    records: () => stored.flat(),
    groups: () => stored,
    folded: () => stored.flat().reduce(foldJournal, INITIAL_JOURNAL_STATE),
  };
}
type Storage = ReturnType<typeof storage>;

type Conn = {
  sent: ClientMsg[];
  // every send the session asked for, also after the transport was closed
  tried: ClientMsg[];
  push(m: ServerMsg): void;
  close(): void;
  closedByClient: boolean;
  // how often the client closed it
  closes: number;
};

function wire() {
  const conns: Conn[] = [];
  const taps: ((m: ClientMsg, conn: Conn) => void)[] = [];
  // a client close is told to the close listeners still subscribed, as a socket does
  const opts = { echoClose: false };
  const factory: MeshTransportFactory = () => {
    const msgCbs = new Set<(m: ServerMsg) => void>();
    const closeCbs = new Set<(code: number, reason: string) => void>();
    let shut = false;
    const conn: Conn = {
      sent: [],
      tried: [],
      push: (m) => {
        if (!shut) for (const cb of [...msgCbs]) cb(m);
      },
      close: () => {
        if (shut) return;
        shut = true;
        for (const cb of [...closeCbs]) cb(1006, 'gone');
      },
      closedByClient: false,
      closes: 0,
    };
    conns.push(conn);
    return {
      send: (m) => {
        conn.tried.push(m);
        if (shut) return;
        conn.sent.push(m);
        for (const tap of taps) tap(m, conn);
      },
      onMessage: (cb) => {
        msgCbs.add(cb);
        return () => msgCbs.delete(cb);
      },
      onClose: (cb) => {
        closeCbs.add(cb);
        return () => closeCbs.delete(cb);
      },
      close: () => {
        conn.closedByClient = true;
        conn.closes++;
        const was = shut;
        shut = true;
        if (opts.echoClose && !was)
          for (const cb of [...closeCbs]) cb(1000, 'closed by client');
      },
    };
  };
  const all = () => conns.flatMap((c) => c.sent);
  return {
    factory,
    conns,
    taps,
    opts,
    current: () => conns[conns.length - 1],
    push: (m: ServerMsg) => conns[conns.length - 1]?.push(m),
    envs: (msgs: readonly ClientMsg[] = all()) =>
      msgs.flatMap((m) => (m.t === 'env' ? [m.env as OpEnvelope] : [])),
    hellos: (msgs: readonly ClientMsg[] = all()) =>
      msgs.flatMap((m) => (m.t === 'hello' ? [m] : [])),
    compacts: () => all().flatMap((m) => (m.t === 'compact' ? [m.ready] : [])),
  };
}

function timers() {
  let now = 0;
  let next = 0;
  const due = new Map<number, { at: number; fn: () => void; ms: number }>();
  return {
    schedule: {
      set: (fn: () => void, ms: number) => {
        const id = ++next;
        due.set(id, { at: now + ms, fn, ms });
        return id;
      },
      clear: (id: unknown) => void due.delete(id as number),
    },
    pending: () => [...due.values()].map((t) => t.ms),
    /** Runs the earliest timer alone and returns the delay it was set with. */
    fireNext(): number {
      const first = [...due].sort((a, b) => a[1].at - b[1].at)[0];
      if (!first) return -1;
      due.delete(first[0]);
      now = first[1].at;
      first[1].fn();
      return first[1].ms;
    },
    advance(ms: number): void {
      const end = now + ms;
      for (;;) {
        const first = [...due]
          .filter(([, t]) => t.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!first) break;
        due.delete(first[0]);
        now = first[1].at;
        first[1].fn();
      }
      now = end;
    },
  };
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

type Sibling = {
  kind: 'set';
  value: unknown;
  writer: string;
  origin: string;
  hlc: Hlc;
  epoch: number;
};
type Registers = {
  path: (string | number)[];
  siblings: Sibling[];
  water: Record<string, Hlc>;
}[];

const rootRegisters = (doc: Doc = initial()): Registers => [
  {
    path: [],
    siblings: [
      {
        kind: 'set',
        value: doc,
        writer: 'seed',
        origin: 'seed',
        hlc: h(1),
        epoch: 0,
      },
    ],
    water: {},
  },
];

type Gen = {
  instance?: string;
  lineage?: string;
  index?: number;
  replayBase?: number;
  policy?: 'discard' | 'replay';
  empty?: boolean;
  schemaVersion?: number;
};

const head = (g: Gen, seq: number, rid?: number) => ({
  t: 'welcome' as const,
  room: 'r',
  seq,
  instance: g.instance ?? 'g1',
  lineage: g.lineage ?? 'L',
  index: g.index ?? 0,
  replayBase: g.replayBase ?? 0,
  empty: g.empty ?? false,
  schemaVersion: g.schemaVersion ?? 0,
  peers: [],
  members: [],
  ...(rid !== undefined ? { rid } : {}),
});

const snapshot = (
  g: Gen = {},
  o: {
    seq?: number;
    rid?: number;
    receipts?: Record<string, [number, number][]>;
    registers?: Registers;
  } = {},
): ServerMsg =>
  ({
    ...head(g, o.seq ?? 1, o.rid),
    mode: 'snapshot',
    registers: o.registers ?? (g.empty ? [] : rootRegisters()),
    wm: {},
    reason: (g.index ?? 0) === 0 ? 'genesis' : 'compaction',
    policy: g.policy ?? 'replay',
    extent: {},
    preCutMax: {},
    firstStamps: {},
    receipts: o.receipts ?? {},
    ranges: {},
    settled: {},
  }) as ServerMsg;

const upToDate = (g: Gen, seq: number, rid?: number): ServerMsg =>
  ({ ...head(g, seq, rid), mode: 'up-to-date' }) as ServerMsg;

type Reason =
  | 'duplicate'
  | 'generation'
  | 'schema'
  | 'order'
  | 'citation'
  | 'epoch-bump'
  | 'seeded'
  | 'compacting';

type Client = {
  session: MeshSession;
  journal: SessionJournal;
  net: ReturnType<typeof wire>;
  time: ReturnType<typeof timers>;
  origin: string;
  doc: { (): Doc; set(v: Doc): void };
  write(patch: Partial<Doc>): void;
  rid(): number | undefined;
  echo(env: OpEnvelope, seq: number): void;
  answer(env: OpEnvelope, reason: Reason, seq?: number): void;
  statuses: string[];
  generations: (string | undefined)[];
  directs: unknown[];
};

type BootOpts = {
  schemaVersion?: number;
  handshake?: { timeoutMs?: number; maxTimeoutMs?: number };
  hooks?: Partial<MeshSessionHooks>;
  policy?: OpPolicy;
};

async function boot(disk: Storage, o: BootOpts = {}): Promise<Client> {
  const j = createJournal(disk.port, SESSION_JOURNAL_OPTIONS);
  const loaded = j.load();
  disk.flow();
  await loaded;
  const journal = sessionJournal(j);
  let origin = journal.state().origin;
  if (!origin) {
    origin = `o${Math.random().toString(36).slice(2, 8)}`;
    const born = journal.submit([{ k: 'born', origin }]);
    await born;
  }
  const doc = store<Doc>(initial(), createStoreContext());
  const sync = opSync(doc as never, {
    writer: 'w',
    origin,
    driver: microtaskDriver(),
    clock: createHlcClock(() => 1000),
    instance: journal.state().gen?.instance,
    emissionFloor: (path) => floorAt(journal.state(), path),
  });
  const r = restoreInput(journal.state());
  sync.restore(r.envs, r.highWater, undefined, r.clock);
  const net = wire();
  const time = timers();
  const statuses: string[] = [];
  const generations: (string | undefined)[] = [];
  const directs: unknown[] = [];
  const session = meshSession({
    room: 'r',
    writer: 'w',
    transport: net.factory,
    sync,
    journal,
    policyVersion: 0,
    schemaVersion: o.schemaVersion,
    handshake: o.handshake,
    policy: o.policy,
    reauthor: (intent) => sync.emitOps(intent.raws, { bump: intent.bump }),
    schedule: time.schedule,
    hooks: {
      onStatus: (s, reason) => statuses.push(reason ? `${s}:${reason}` : s),
      onGeneration: (g) => generations.push(g?.instance),
      onDirect: (m) => directs.push(m.data),
      ...o.hooks,
    },
  });
  const typed = doc as unknown as Client['doc'];
  return {
    session,
    journal,
    net,
    time,
    origin,
    doc: typed,
    write: (patch) => {
      typed.set({ ...typed(), ...patch });
      sync.flush();
    },
    rid: () => net.hellos(net.current()?.sent ?? []).at(-1)?.rid,
    echo: (env, seq) => net.push({ t: 'env', room: 'r', env: { ...env, seq } }),
    answer: (env, reason, seq = 1) =>
      net.push({
        t: 'drop',
        room: 'r',
        origin: env.origin,
        version: env.version,
        instance: env.instance,
        reason,
        seq,
      }),
    statuses,
    generations,
    directs,
  };
}

/** Connected, its first hello answered by `welcome`, and the install group stored. */
async function live(
  disk: Storage,
  welcome: (rid: number | undefined) => ServerMsg = (rid) =>
    snapshot({}, { rid }),
  o: BootOpts = {},
): Promise<Client> {
  const c = await boot(disk, o);
  c.session.connect();
  c.net.push(welcome(c.rid()));
  await tick();
  return c;
}

const kinds = (recs: readonly JournalRecord[]) =>
  recs.map((r) =>
    r.k === 'judged'
      ? `judged:${r.version}:${r.verdict}`
      : r.k === 'acked'
        ? `acked:${r.version}${r.receipt ? ':receipt' : ''}`
        : r.k === 'seed'
          ? `seed:${r.env.version}:[${r.carried}]:[${r.conflicts}]`
          : r.k === 'adopted'
            ? `adopted:${r.gen.instance}${r.evidence ? `:ev${r.evidence.length}` : ''}`
            : r.k === 'write'
              ? `write:${r.env.version}`
              : r.k,
  );

const lastGroup = (disk: Storage) => kinds(disk.groups().at(-1) ?? []);

const versions = (envs: readonly OpEnvelope[]) => envs.map((e) => e.version);
const schemaOf = (env: OpEnvelope) =>
  (env as { schemaVersion?: number }).schemaVersion;

describe('meshSession welcome side: an install is one group', () => {
  it('the first snapshot is one group, adopted first, with its own evidence; nothing is sent before it is stored', async () => {
    const disk = storage();
    const c = await boot(disk);
    c.session.connect();
    c.write({ a: 1 });
    await tick();
    disk.hold();
    const registers = rootRegisters();
    registers.push({
      path: ['b'],
      siblings: [
        {
          kind: 'set',
          value: 5,
          writer: 'w',
          origin: c.origin,
          hlc: h(2),
          epoch: 3,
        },
      ],
      water: {},
    });
    c.net.push(snapshot({}, { rid: c.rid(), registers }));
    await tick();
    expect(c.net.envs()).toEqual([]);
    expect(c.session.status()).toBe('live');
    disk.landNext();
    await tick();
    const group = disk.groups().at(-1) ?? [];
    expect(group[0]).toEqual({
      k: 'adopted',
      gen: { lineage: 'L', instance: 'g1', index: 0, replayBase: 0 },
      evidence: [{ path: ['b'], epoch: 3 }],
    });
    expect(group).toHaveLength(1);
    expect(versions(c.net.envs())).toEqual([1]);
    expect(c.net.envs()[0].instance).toBe('g1');
  });

  it('receipts are read at an install of the generation held: a named write is acked with the flag and not sent again', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.net.current().close();
    c.time.advance(1000);
    c.net.push(
      snapshot(
        {},
        { seq: 2, rid: c.rid(), receipts: { [c.origin]: [[1, 1]] } },
      ),
    );
    await tick();
    expect(lastGroup(disk)).toEqual(['adopted:g1:ev0', 'acked:1:receipt']);
    expect(c.net.envs(c.net.current().sent)).toEqual([]);
    expect(c.session.hasUnacked()).toBe(false);
    expect(c.session.acked()).toBe(true);
  });

  it('a delta or up-to-date install carries no evidence', async () => {
    const disk = storage();
    const c = await live(disk);
    c.net.current().close();
    c.time.advance(1000);
    expect(c.net.hellos(c.net.current().sent)[0]).toMatchObject({
      instance: 'g1',
      seq: 1,
    });
    c.net.push(upToDate({}, 3, c.rid()));
    await tick();
    expect(disk.groups().at(-1)).toEqual([
      {
        k: 'adopted',
        gen: { lineage: 'L', instance: 'g1', index: 0, replayBase: 0 },
      },
    ]);
    expect(c.session.status()).toBe('live');
  });

  it('a crash between an install and its group landing: nothing was sent on it, the reboot installs it again', async () => {
    const disk = storage();
    const c = await boot(disk);
    c.write({ a: 1 });
    await tick();
    c.session.connect();
    disk.hold();
    c.net.push(snapshot({}, { rid: c.rid() }));
    await tick();
    expect(c.net.envs()).toEqual([]);
    // crash: the held append never lands
    disk.held.splice(0);
    expect(disk.folded().gen).toBeNull();
    const again = await boot(disk);
    again.session.connect();
    const hello = again.net.hellos()[0];
    expect(hello).not.toHaveProperty('instance');
    expect(hello).not.toHaveProperty('seq');
    again.net.push(snapshot({}, { rid: again.rid() }));
    await tick();
    expect(disk.folded().gen?.instance).toBe('g1');
    expect(versions(again.net.envs())).toEqual([1]);
  });
});

describe('meshSession welcome side: a welcome of another generation', () => {
  const cut = (g: Gen, rid?: number, registers?: Registers) =>
    snapshot(
      { instance: 'g2', index: 1, replayBase: 0, ...g },
      { seq: 5, rid, registers },
    );

  it('an eligible write continues: replayed into the new instance, pre-checked, sent once stored', async () => {
    const disk = storage();
    const c = await live(disk);
    c.net.current().close();
    c.write({ a: 1 });
    await tick();
    c.time.advance(1000);
    c.net.push(cut({}, c.rid()));
    await tick();
    expect(lastGroup(disk)).toEqual(['adopted:g2:ev0']);
    const sent = c.net.envs(c.net.current().sent);
    expect(versions(sent)).toEqual([1]);
    expect(sent[0].instance).toBe('g2');
    expect(c.doc().a).toBe(1);
    expect(c.generations).toEqual(['g1', 'g2']);
  });

  it('a write below the replay base is discarded in the install group, listed and never sent', async () => {
    const disk = storage();
    const c = await live(disk);
    c.net.current().close();
    c.write({ a: 1 });
    await tick();
    const w = c.session.whenAcked();
    w.catch(() => undefined);
    c.time.advance(1000);
    c.net.push(cut({ index: 2, replayBase: 1 }, c.rid()));
    await tick();
    expect(lastGroup(disk)).toEqual(['adopted:g2:ev0', 'judged:1:discarded']);
    expect(c.net.envs(c.net.current().sent)).toEqual([]);
    expect(c.session.unstored().map((u) => [u.env.version, u.reason])).toEqual([
      [1, 'generation'],
    ]);
    expect(c.doc().a).toBe(0);
    await expect(w).rejects.toThrow('refused: generation');
  });

  it('receipts at a cut: a named write is acked with the flag, not replayed, and its epoch counts toward no floor', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.net.current().close();
    c.time.advance(1000);
    c.net.push(
      snapshot(
        { instance: 'g2', index: 1 },
        { seq: 5, rid: c.rid(), receipts: { [c.origin]: [[1, 1]] } },
      ),
    );
    await tick();
    expect(lastGroup(disk)).toEqual(['adopted:g2:ev0', 'acked:1:receipt']);
    expect(c.net.envs(c.net.current().sent)).toEqual([]);
    expect(disk.folded().settled).toEqual([]);
  });

  it('a write of another lineage is discarded whatever its index', async () => {
    const disk = storage();
    const c = await live(disk);
    c.net.current().close();
    c.write({ a: 1 });
    await tick();
    c.time.advance(1000);
    c.net.push(cut({ lineage: 'M', index: 0 }, c.rid()));
    await tick();
    expect(lastGroup(disk)).toEqual(['adopted:g2:ev0', 'judged:1:discarded']);
  });

  it('a write whose cite the new generation does not hold fails the pre-check: a conflict, never sent', async () => {
    const disk = storage();
    const c = await live(disk);
    c.echo(
      {
        proto: OP_PROTO_VERSION,
        instance: 'g1',
        origin: 'peer',
        writer: 'p',
        version: 1,
        hlc: h(500),
        policyVersion: 0,
        ops: [{ kind: 'set', path: ['a'], next: 7, cites: [], epoch: 0 }],
      } as unknown as OpEnvelope,
      2,
    );
    c.net.current().close();
    c.write({ a: 8 });
    await tick();
    const mine = c.session.unackedEnvs()[0];
    expect(mine.ops[0].cites?.map((d) => d.origin)).toEqual(['peer']);
    c.time.advance(1000);
    c.net.push(cut({}, c.rid()));
    await tick();
    expect(lastGroup(disk)).toEqual(['adopted:g2:ev0', 'judged:1:uncovered']);
    expect(c.net.envs(c.net.current().sent)).toEqual([]);
    expect(c.session.conflicts().map((x) => x.cause)).toEqual(['uncovered']);
  });

  it('a write already handed into the instance on this connection is not pre-checked again by a later install', async () => {
    const disk = storage();
    const c = await live(disk);
    c.net.current().close();
    c.write({ a: 1 });
    await tick();
    c.time.advance(1000);
    c.net.push(cut({}, c.rid()));
    await tick();
    expect(versions(c.net.envs(c.net.current().sent))).toEqual([1]);
    // an unprompted snapshot of the same instance that no longer covers anything: the copy in
    // flight is the relay's to answer
    c.net.push(
      snapshot(
        { instance: 'g2', index: 1 },
        { seq: 6, registers: rootRegisters({ a: 0, b: 9 }) },
      ),
    );
    await tick();
    expect(lastGroup(disk)).toEqual(['adopted:g2:ev0']);
    expect(versions(c.net.envs(c.net.current().sent))).toEqual([1]);
  });
});

describe('meshSession welcome side: a welcome of an earlier state', () => {
  it('a welcome of another lineage with a lower index than the one held is installed: the room created anew is joined', async () => {
    const disk = storage();
    const c = await live(disk, (rid) =>
      snapshot({ instance: 'g3', index: 2 }, { seq: 7, rid }),
    );
    c.net.push(snapshot({ instance: 'g1', index: 0 }, { seq: 9 }));
    await tick();
    expect(c.session.instance()).toBe('g3');
    expect(c.session.lastSeq()).toBe(7);
    c.net.push(
      snapshot({ instance: 'h1', lineage: 'M', index: 0 }, { seq: 1 }),
    );
    await tick();
    expect(lastGroup(disk)).toEqual(['adopted:h1:ev0']);
    expect(c.session.instance()).toBe('h1');
    expect(c.session.lastSeq()).toBe(1);
    expect(c.generations).toEqual(['g3', 'h1']);
  });

  it('after a reboot, before anything is installed: a welcome of an older generation of the held lineage is fenced, and its hello times out', async () => {
    const disk = storage();
    const first = await live(disk, (rid) =>
      snapshot({ instance: 'g2', index: 1 }, { seq: 4, rid }),
    );
    first.write({ a: 1 });
    await tick();
    const stored = disk.records().length;
    const again = await boot(disk);
    again.session.connect();
    again.net.push(
      snapshot({ instance: 'g1', index: 0 }, { seq: 9, rid: again.rid() }),
    );
    await tick();
    expect(disk.records()).toHaveLength(stored);
    expect(again.session.instance()).toBe('g2');
    expect(again.session.lastSeq()).toBe(0);
    expect(again.session.status()).not.toBe('live');
    expect(again.net.envs()).toEqual([]);
    expect(again.generations).toEqual([]);
    // the fenced welcome answered nothing: the hello times out and the next connection asks again
    again.time.advance(15_200);
    expect(again.net.conns).toHaveLength(1);
    again.time.advance(1_000);
    expect(again.net.conns).toHaveLength(2);
    again.net.push(
      snapshot({ instance: 'g2', index: 1 }, { seq: 5, rid: again.rid() }),
    );
    await tick();
    expect(again.session.status()).toBe('live');
    expect(again.session.lastSeq()).toBe(5);
    expect(versions(again.net.envs(again.net.current().sent))).toEqual([1]);
  });
});

describe('meshSession welcome side: a newer data shape', () => {
  it('a welcome above the client schema version ends the session as outdated before anything is installed', async () => {
    const disk = storage();
    const c = await boot(disk, { schemaVersion: 1 });
    c.write({ a: 1 });
    await tick();
    c.session.connect();
    const before = disk.records().length;
    c.net.push(snapshot({ schemaVersion: 2 }, { rid: c.rid() }));
    await tick();
    expect(c.session.status()).toBe('ejected');
    expect(c.statuses.at(-1)).toBe('ejected:schema');
    expect(disk.records()).toHaveLength(before);
    expect(c.net.envs()).toEqual([]);
    expect(c.session.hasUnacked()).toBe(true);
  });

  it('a hello rejected for its schema ends the session as outdated', async () => {
    const disk = storage();
    const c = await boot(disk, { schemaVersion: 1 });
    c.session.connect();
    c.net.push({ t: 'reject', room: 'r', reason: 'schema', expected: 2 });
    await tick();
    expect(c.statuses.at(-1)).toBe('ejected:schema');
    c.time.advance(60_000);
    expect(c.net.conns).toHaveLength(1);
  });
});

describe('meshSession welcome side: the seed', () => {
  const empty = (g: Gen = {}) => ({ ...g, empty: true });

  async function seeded(disk: Storage, o: BootOpts = {}) {
    const c = await boot(disk, o);
    c.write({ a: 1 });
    await tick();
    c.session.connect();
    c.net.push(snapshot(empty(), { rid: c.rid() }));
    await tick();
    const seed = c.net.envs().find((e) => e.seed);
    return { c, seed: seed as OpEnvelope };
  }

  it('an empty welcome with no pending seed mints one carrying the tail: adopted first, one group, the seed sent alone', async () => {
    const disk = storage();
    const { c, seed } = await seeded(disk, { schemaVersion: 1 });
    expect(lastGroup(disk)).toEqual(['adopted:g1:ev0', 'seed:2:[1]:[]']);
    expect(c.net.envs().map((e) => [e.version, e.seed === true])).toEqual([
      [2, true],
    ]);
    expect(seed.ops).toHaveLength(1);
    expect(seed.ops[0]).toMatchObject({ path: [], cites: [], epoch: 0 });
    expect(schemaOf(seed)).toBe(1);
    expect(disk.folded().seed).toMatchObject({ version: 2, schema: 1 });
    // a write after it waits behind it
    c.write({ b: 2 });
    await tick();
    expect(versions(c.net.envs())).toEqual([2]);
    expect(c.session.unackedEnvs().map((e) => e.version)).toEqual([1, 2, 3]);
  });

  it('admitted by its echo: the seed and what it carries are acked; the dependents are sent then', async () => {
    const disk = storage();
    const { c, seed } = await seeded(disk);
    c.write({ b: 2 });
    await tick();
    c.echo(seed, 1);
    await tick();
    expect(lastGroup(disk)).toEqual(['acked:2', 'acked:1']);
    expect(versions(c.net.envs())).toEqual([2, 3]);
  });

  it('admitted by receipts in a later welcome: acked with the flag, the dependents continue as ordinary writes', async () => {
    const disk = storage();
    const { c } = await seeded(disk);
    c.write({ b: 2 });
    await tick();
    c.net.current().close();
    c.time.advance(1000);
    c.net.push(
      snapshot(
        {},
        { seq: 2, rid: c.rid(), receipts: { [c.origin]: [[2, 2]] } },
      ),
    );
    await tick();
    expect(lastGroup(disk)).toEqual([
      'adopted:g1:ev0',
      'acked:2:receipt',
      'acked:1:receipt',
    ]);
    expect(versions(c.net.envs(c.net.current().sent))).toEqual([3]);
  });

  it('contested: a snapshot of its own instance that is not empty replaces the store; the seed stays pending and is not replayed', async () => {
    const disk = storage();
    const { c } = await seeded(disk);
    c.net.current().close();
    c.time.advance(1000);
    c.net.push(
      snapshot(
        {},
        { seq: 3, rid: c.rid(), registers: rootRegisters({ a: 0, b: 7 }) },
      ),
    );
    await tick();
    expect(lastGroup(disk)).toEqual(['adopted:g1:ev0']);
    expect(c.doc()).toEqual({ a: 0, b: 7 });
    // the same seed goes again on the new connection, and the relay decides
    expect(c.net.envs(c.net.current().sent).map((e) => e.version)).toEqual([2]);
    expect(disk.folded().seed?.version).toBe(2);
  });

  it('contested, then lost to seeded: what the snapshot removed is discarded and listed at the drop', async () => {
    const disk = storage();
    const { c, seed } = await seeded(disk);
    c.net.current().close();
    c.time.advance(1000);
    c.net.push(
      snapshot(
        {},
        { seq: 3, rid: c.rid(), registers: rootRegisters({ a: 0, b: 7 }) },
      ),
    );
    await tick();
    c.answer({ ...seed, instance: 'g1' }, 'seeded', 4);
    await tick();
    expect(lastGroup(disk)).toEqual(['judged:2:seeded', 'judged:1:discarded']);
    expect(c.session.unstored().map((u) => [u.env.version, u.reason])).toEqual([
      [1, 'generation'],
    ]);
    expect(c.session.snapshotOwed()).toBe(true);
  });

  it('fenced: a welcome of another instance that is not empty judges the seed and discards what it carried', async () => {
    const disk = storage();
    const { c } = await seeded(disk);
    c.write({ b: 2 });
    await tick();
    c.net.current().close();
    c.time.advance(1000);
    c.net.push(
      snapshot({ instance: 'g9', lineage: 'M' }, { seq: 4, rid: c.rid() }),
    );
    await tick();
    expect(lastGroup(disk)).toEqual([
      'adopted:g9:ev0',
      'judged:2:fenced',
      'judged:1:discarded',
      'judged:3:discarded',
    ]);
    expect(versions(c.session.unstored().map((u) => u.env))).toEqual([1, 3]);
    expect(c.net.envs(c.net.current().sent)).toEqual([]);
  });

  it('lost to seeded: nothing else is decided at the drop; a write in the lost window is never sent; a non-empty snapshot then discards all', async () => {
    const disk = storage();
    const { c, seed } = await seeded(disk);
    c.answer(seed, 'seeded', 2);
    await tick();
    expect(lastGroup(disk)).toEqual(['judged:2:seeded']);
    expect(c.session.unstored()).toEqual([]);
    expect(c.session.snapshotOwed()).toBe(true);
    const ask = c.net.hellos().at(-1);
    expect(ask).not.toHaveProperty('instance');
    c.write({ b: 2 });
    await tick();
    expect(versions(c.net.envs())).toEqual([2]);
    c.net.push(snapshot({}, { seq: 3, rid: ask?.rid }));
    await tick();
    expect(lastGroup(disk)).toEqual([
      'adopted:g1:ev0',
      'judged:1:discarded',
      'judged:3:discarded',
    ]);
    expect(versions(c.net.envs())).toEqual([2]);
    expect(c.session.snapshotOwed()).toBe(false);
    expect(versions(c.session.unstored().map((u) => u.env))).toEqual([1, 3]);
  });

  it('a reboot after a lost seed sends nothing before its welcome; a snapshot that is not empty decides what the seed parked', async () => {
    const disk = storage();
    const { c, seed } = await seeded(disk);
    c.answer(seed, 'seeded', 2);
    c.write({ b: 2 });
    await tick();
    const again = await boot(disk);
    again.session.connect();
    expect(again.net.envs()).toEqual([]);
    expect(again.net.hellos()[0]).not.toHaveProperty('instance');
    again.net.push(snapshot({}, { seq: 3, rid: again.rid() }));
    await tick();
    expect(lastGroup(disk)).toEqual([
      'adopted:g1:ev0',
      'judged:1:discarded',
      'judged:3:discarded',
    ]);
    expect(again.net.envs()).toEqual([]);
    expect(versions(again.session.unstored().map((u) => u.env))).toEqual([
      1, 3,
    ]);
  });

  it('lost to order, then an empty welcome: the next seed carries what the lost one parked and the lost-window write', async () => {
    const disk = storage();
    const { c, seed } = await seeded(disk);
    c.answer(seed, 'order', 2);
    await tick();
    expect(lastGroup(disk)).toEqual(['judged:2:order']);
    c.write({ b: 2 });
    await tick();
    const ask = c.net.hellos().at(-1);
    c.net.push(
      snapshot(empty({ instance: 'g3', lineage: 'N' }), {
        seq: 0,
        rid: ask?.rid,
      }),
    );
    await tick();
    expect(lastGroup(disk)).toEqual(['adopted:g3:ev0', 'seed:4:[1,3]:[]']);
    expect(c.session.unstored()).toEqual([]);
    const sent = c.net.envs().filter((e) => e.seed);
    expect(versions(sent)).toEqual([2, 4]);
  });

  it('a seed of another schema version is superseded at an empty welcome of its own instance', async () => {
    const disk = storage();
    await seeded(disk, { schemaVersion: 1 });
    const up = await boot(disk, { schemaVersion: 2 });
    up.session.connect();
    up.net.push(snapshot(empty(), { rid: up.rid() }));
    await tick();
    expect(lastGroup(disk)).toEqual([
      'adopted:g1:ev0',
      'judged:2:superseded',
      'seed:3:[1]:[]',
    ]);
    const sent = up.net.envs();
    expect(sent.map((e) => [e.version, schemaOf(e)])).toEqual([[3, 2]]);
  });

  it('the same instance still empty with a pending seed: the same seed stays pending and goes again on a new connection', async () => {
    const disk = storage();
    const { c } = await seeded(disk);
    c.net.current().close();
    c.time.advance(1000);
    // the same empty state, at the seq the first welcome named (an earlier one is fenced)
    c.net.push(snapshot(empty(), { seq: 1, rid: c.rid() }));
    await tick();
    expect(lastGroup(disk)).toEqual(['adopted:g1:ev0']);
    expect(versions(c.net.envs(c.net.current().sent))).toEqual([2]);
  });

  it('a host refusal of a seed is no verdict: it stays pending, a snapshot is owed, it goes again at the next install', async () => {
    const disk = storage();
    const { c, seed } = await seeded(disk);
    const before = disk.records().length;
    c.answer(seed, 'compacting', 1);
    await tick();
    expect(disk.records()).toHaveLength(before);
    expect(c.session.snapshotOwed()).toBe(true);
    expect(versions(c.net.envs())).toEqual([2]);
    c.net.push(snapshot(empty(), { seq: 1, rid: c.rid() }));
    await tick();
    expect(versions(c.net.envs())).toEqual([2, 2]);
    expect(c.session.snapshotOwed()).toBe(false);
    expect(c.session.unstored()).toEqual([]);
  });

  it('a host refusal of a pending seed asks for a snapshot at once, a seed restored from storage too; the answer sends the seed again', async () => {
    const disk = storage();
    await seeded(disk);
    const again = await boot(disk);
    again.session.connect();
    again.net.push(snapshot(empty(), { rid: again.rid() }));
    await tick();
    const [seed] = again.net.envs();
    expect(seed.seed).toBe(true);
    again.answer(seed, 'compacting', 1);
    await tick();
    const asks = again.net.hellos();
    expect(asks).toHaveLength(2);
    expect(asks[1]).not.toHaveProperty('seq');
    expect(again.session.snapshotOwed()).toBe(true);
    again.net.push(snapshot(empty(), { rid: again.rid() }));
    await tick();
    expect(versions(again.net.envs())).toEqual([seed.version, seed.version]);
    expect(again.session.snapshotOwed()).toBe(false);
  });

  it('a second welcome while a write is pending and the first install is stored: nothing is sent until the second group has landed', async () => {
    const disk = storage();
    const { c, seed } = await seeded(disk);
    c.answer(seed, 'compacting', 1);
    await tick();
    expect(versions(c.net.envs())).toEqual([2]);
    disk.hold();
    c.net.push(snapshot(empty(), { seq: 1, rid: c.rid() }));
    await tick();
    expect(versions(c.net.envs())).toEqual([2]);
    disk.landNext();
    await tick();
    expect(lastGroup(disk)).toEqual(['adopted:g1:ev0']);
    expect(versions(c.net.envs())).toEqual([2, 2]);
  });

  it('a seed dropped schema ends the session as outdated: nothing judged, the seed stays pending', async () => {
    const disk = storage();
    const { c, seed } = await seeded(disk, { schemaVersion: 1 });
    const before = disk.records().length;
    c.answer(seed, 'schema', 1);
    await tick();
    expect(c.statuses.at(-1)).toBe('ejected:schema');
    expect(disk.records()).toHaveLength(before);
    expect(disk.folded().seed?.version).toBe(2);
  });

  it('a refused write whose effect is still in the store is carried by the seed as a conflict, hidden, and subsumed when the seed is admitted', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const [env] = c.net.envs();
    c.answer(env, 'citation', 2);
    await tick();
    expect(c.session.conflicts().map((x) => x.cause)).toEqual(['citation']);
    const ask = c.net.hellos().at(-1);
    c.net.push(
      snapshot(
        { instance: 'g5', lineage: 'Z', empty: true },
        { seq: 0, rid: ask?.rid },
      ),
    );
    await tick();
    expect(lastGroup(disk)).toEqual(['adopted:g5:ev0', 'seed:2:[]:[1]']);
    expect(c.session.conflicts()).toEqual([]);
    expect(c.session.acked()).toBe(false);
    const seed = c.net.envs().find((e) => e.seed) as OpEnvelope;
    c.echo({ ...seed, instance: 'g5' }, 1);
    await tick();
    expect(lastGroup(disk)).toEqual(['acked:2', 'judged:1:subsumed']);
    expect(c.session.conflicts()).toEqual([]);
    expect(c.session.acked()).toBe(true);
  });

  it('only a marked seed goes into a room known to be empty', async () => {
    const disk = storage();
    const { c, seed } = await seeded(disk);
    c.answer(seed, 'seeded', 2);
    await tick();
    c.write({ b: 3 });
    await tick();
    expect(c.net.envs().filter((e) => !e.seed)).toEqual([]);
  });
});

describe('meshSession welcome side: the snapshot debt', () => {
  it('a refusal raises it; an unprompted snapshot and one answering an earlier hello do not clear it; the answer to the hello after it does', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    c.write({ b: 1 });
    await tick();
    const [one] = c.net.envs();
    c.answer(one, 'epoch-bump', 3);
    await tick();
    expect(c.session.snapshotOwed()).toBe(true);
    const asks = c.net.hellos();
    expect(asks).toHaveLength(2);
    expect(asks[1]).not.toHaveProperty('seq');
    // unprompted
    c.net.push(snapshot({}, { seq: 4 }));
    await tick();
    expect(c.session.snapshotOwed()).toBe(true);
    // a forged id: handled as unprompted
    c.net.push(snapshot({}, { seq: 4, rid: 99 }));
    await tick();
    expect(c.session.snapshotOwed()).toBe(true);
    c.net.push(snapshot({}, { seq: 5, rid: asks[1].rid }));
    await tick();
    expect(c.session.snapshotOwed()).toBe(false);
    expect(c.net.hellos()).toHaveLength(2);
  });

  it('a new debt while a snapshot hello is unanswered sends nothing; the answer to the earlier hello asks again', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    c.write({ b: 1 });
    await tick();
    const [one, two] = c.net.envs();
    c.answer(one, 'epoch-bump', 3);
    await tick();
    const first = c.net.hellos().at(-1);
    c.answer(two, 'epoch-bump', 4);
    await tick();
    expect(c.net.hellos()).toHaveLength(2);
    c.net.push(snapshot({}, { seq: 4, rid: first?.rid }));
    await tick();
    expect(c.session.snapshotOwed()).toBe(true);
    expect(c.net.hellos()).toHaveLength(3);
    c.net.push(snapshot({}, { seq: 5, rid: c.rid() }));
    await tick();
    expect(c.session.snapshotOwed()).toBe(false);
  });

  it('a generation drop for the held generation raises a debt; one for an older generation does not', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const [env] = c.net.envs();
    c.net.push(snapshot({ instance: 'g2', index: 1 }, { seq: 4 }));
    await tick();
    expect(versions(c.net.envs())).toEqual([1, 1]);
    c.answer(env, 'generation', 4);
    await tick();
    expect(c.session.snapshotOwed()).toBe(false);
    c.answer({ ...env, instance: 'g2' }, 'generation', 4);
    await tick();
    expect(c.session.snapshotOwed()).toBe(true);
  });

  it('an empty snapshot clears the debt and nothing else: the refused write stays carried', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.answer(c.net.envs()[0], 'citation', 2);
    await tick();
    c.net.push(
      snapshot(
        { instance: 'g7', lineage: 'Q', empty: true },
        { seq: 0, rid: c.rid() },
      ),
    );
    await tick();
    expect(c.session.snapshotOwed()).toBe(false);
    expect(lastGroup(disk)).toEqual(['adopted:g7:ev0', 'seed:2:[]:[1]']);
  });
});

describe('meshSession welcome side: the handshake', () => {
  it('a debt survives a reconnect: the first hello of the new connection asks, and its answer pays', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.answer(c.net.envs()[0], 'citation', 2);
    await tick();
    c.net.current().close();
    c.time.advance(1000);
    const [first] = c.net.hellos(c.net.current().sent);
    expect(first.rid).toBe(1);
    expect(first).not.toHaveProperty('seq');
    expect(c.session.snapshotOwed()).toBe(true);
    c.net.push(snapshot({}, { seq: 3, rid: 1 }));
    await tick();
    expect(c.session.snapshotOwed()).toBe(false);
  });

  it('an answer delivered inside the send of its hello still pays the debt', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.net.taps.push((m, conn) => {
      if (m.t === 'hello' && m.rid > 1)
        conn.push(snapshot({}, { seq: 3, rid: m.rid }));
    });
    c.answer(c.net.envs()[0], 'citation', 2);
    await tick();
    expect(c.net.hellos()).toHaveLength(2);
    expect(c.session.snapshotOwed()).toBe(false);
  });

  it('a direct frame waits while the handshake is suspended and is handed over at the install', async () => {
    const disk = storage();
    await live(disk);
    const c = await boot(disk);
    c.session.connect();
    c.net.push(upToDate({}, 1, c.rid()));
    c.net.push({ t: 'direct', room: 'r', from: 'p', v: 1, data: 7 });
    await tick();
    expect(c.directs).toEqual([]);
    c.net.push(snapshot({}, { seq: 2, rid: c.rid() }));
    await tick();
    expect(c.directs).toEqual([7]);
  });

  it('a reconnect names the instance and the last sequence; while a snapshot is owed it names neither', async () => {
    const disk = storage();
    const c = await live(disk);
    c.net.current().close();
    c.time.advance(1000);
    expect(c.net.hellos(c.net.current().sent)[0]).toMatchObject({
      rid: 1,
      instance: 'g1',
      seq: 1,
    });
    c.net.push(upToDate({}, 1, 1));
    await tick();
    c.write({ a: 1 });
    await tick();
    c.answer(c.net.envs().at(-1) as OpEnvelope, 'citation', 2);
    await tick();
    c.net.current().close();
    c.time.advance(1000);
    const h1 = c.net.hellos(c.net.current().sent)[0];
    expect(h1.rid).toBe(1);
    expect(h1).not.toHaveProperty('instance');
    expect(h1).not.toHaveProperty('seq');
  });

  it('an unanswered hello resets its connection at its limit, the limit doubles up to its cap, and an answer starts it again', async () => {
    const disk = storage();
    const c = await boot(disk, {
      handshake: { timeoutMs: 1000, maxTimeoutMs: 3000 },
    });
    c.session.connect();
    const limits: number[] = [];
    const backoffs: number[] = [];
    for (let i = 0; i < 4; i++) {
      expect(c.time.pending()).toHaveLength(1);
      const ms = c.time.fireNext();
      limits.push(Math.floor(ms / 1000) * 1000);
      // jitter on top of the limit, never below it, within the backoff's bound
      expect(ms - Math.floor(ms / 1000) * 1000).toBeLessThan(100);
      expect(c.net.conns[i].closedByClient).toBe(true);
      expect(c.statuses.at(-1)).toBe('reconnecting');
      // the reconnect backoff grows with the timeouts too: one ladder
      backoffs.push(c.time.fireNext());
    }
    expect(limits).toEqual([1000, 2000, 3000, 3000]);
    expect(backoffs.map((ms) => Math.floor(ms / 100) * 100)).toEqual([
      500, 1000, 2000, 4000,
    ]);
    c.net.push(snapshot({}, { rid: c.rid() }));
    await tick();
    expect(c.time.pending()).toEqual([]);
    c.net.current().close();
    expect(Math.floor(c.time.fireNext() / 100) * 100).toBe(500);
    expect(c.time.pending()[0]).toBeLessThan(1100);
  });

  it('a displaced reject resets and reconnects; a malformed one ends the session for good', async () => {
    const disk = storage();
    const c = await live(disk);
    c.net.push({ t: 'reject', room: 'r', reason: 'displaced' });
    await tick();
    expect(c.statuses.at(-1)).toBe('reconnecting');
    c.time.advance(1000);
    expect(c.net.conns).toHaveLength(2);
    c.net.push({ t: 'reject', room: 'r', reason: 'malformed' });
    await tick();
    expect(c.statuses.at(-1)).toBe('ejected:malformed');
    c.time.advance(60_000);
    expect(c.net.conns).toHaveLength(2);
  });

  it('an envelope on a second connection before its welcome is dropped', async () => {
    const disk = storage();
    const c = await live(disk);
    c.net.current().close();
    c.time.advance(1000);
    c.net.push({
      t: 'env',
      room: 'r',
      env: {
        proto: OP_PROTO_VERSION,
        instance: 'g1',
        origin: 'peer',
        writer: 'p',
        version: 1,
        hlc: h(600),
        policyVersion: 0,
        ops: [{ kind: 'set', path: ['b'], next: 4, cites: [], epoch: 0 }],
        seq: 2,
      },
    } as ServerMsg);
    await tick();
    expect(c.doc().b).toBe(0);
  });

  it('a non-snapshot welcome of an instance this boot holds no state of suspends the handshake until a snapshot installs', async () => {
    const disk = storage();
    await live(disk);
    const c = await boot(disk);
    c.write({ a: 1 });
    await tick();
    c.session.connect();
    c.net.push(upToDate({}, 1, c.rid()));
    await tick();
    expect(c.session.status()).toBe('reconnecting');
    expect(c.net.envs()).toEqual([]);
    expect(c.session.snapshotOwed()).toBe(true);
    const ask = c.net.hellos().at(-1);
    expect(ask?.rid).toBe(2);
    expect(ask).not.toHaveProperty('instance');
    c.net.push(snapshot({}, { seq: 2, rid: ask?.rid }));
    await tick();
    expect(c.session.status()).toBe('live');
    expect(c.session.snapshotOwed()).toBe(false);
    expect(versions(c.net.envs())).toEqual([1]);
  });
});

describe('meshSession welcome side: readiness', () => {
  it('ready only when nothing is pending, nothing is in flight and no snapshot is owed', async () => {
    const disk = storage();
    const c = await live(disk);
    c.session.declareReady(true);
    await tick();
    expect(c.net.compacts().at(-1)).toBe(true);
    c.write({ a: 1 });
    await tick();
    expect(c.net.compacts().at(-1)).toBe(false);
    c.answer(c.net.envs()[0], 'citation', 2);
    await tick();
    expect(c.session.snapshotOwed()).toBe(true);
    expect(c.net.compacts().at(-1)).toBe(false);
    c.net.push(snapshot({}, { seq: 3, rid: c.rid() }));
    await tick();
    expect(c.session.snapshotOwed()).toBe(false);
    expect(c.net.compacts().at(-1)).toBe(true);
  });
});

describe('meshSession welcome side: an answer that arrives inside a send', () => {
  const empty = (g: Gen = {}) => ({ ...g, empty: true });
  // the relay answers the hello with `id` (and every later one when `id` is absent) inside its send
  const answerInside = (
    c: Client,
    welcome: (rid: number) => ServerMsg,
    id?: number,
  ) =>
    c.net.taps.push((m, conn) => {
      if (m.t === 'hello' && (id === undefined ? m.rid > 1 : m.rid === id))
        conn.push(welcome(m.rid));
    });

  async function seeded(disk: Storage) {
    const c = await boot(disk);
    c.write({ a: 1 });
    await tick();
    c.session.connect();
    c.net.push(snapshot(empty(), { rid: c.rid() }));
    await tick();
    return { c, seed: c.net.envs().find((e) => e.seed) as OpEnvelope };
  }

  it('a host refusal of a pending seed answered at once by an empty snapshot: the seed goes again and creates the room', async () => {
    const disk = storage();
    const { c, seed } = await seeded(disk);
    answerInside(c, (rid) => snapshot(empty(), { seq: 1, rid }));
    c.answer(seed, 'compacting', 1);
    await tick();
    expect(c.net.hellos()).toHaveLength(2);
    expect(c.session.snapshotOwed()).toBe(false);
    expect(versions(c.net.envs())).toEqual([2, 2]);
    c.echo(seed, 2);
    await tick();
    expect(disk.folded().seed).toBeNull();
    expect(c.session.unackedEnvs()).toEqual([]);
    expect(c.session.acked()).toBe(true);
  });

  it('a seed lost to seeded answered at once by a snapshot that is not empty: what it parked is discarded in that install, and a later write is sent', async () => {
    const disk = storage();
    const { c, seed } = await seeded(disk);
    answerInside(c, (rid) => snapshot({}, { seq: 3, rid }));
    c.answer(seed, 'seeded', 2);
    await tick();
    expect(kinds(disk.records().slice(-3))).toEqual([
      'judged:2:seeded',
      'adopted:g1:ev0',
      'judged:1:discarded',
    ]);
    expect(c.session.unstored().map((u) => [u.env.version, u.reason])).toEqual([
      [1, 'generation'],
    ]);
    expect(c.session.snapshotOwed()).toBe(false);
    c.write({ b: 2 });
    await tick();
    expect(versions(c.net.envs())).toEqual([2, 3]);
  });

  it('a refused write answered at once by a snapshot: it is not replayed over it, the conflict is offered and the debt is paid', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const [env] = c.net.envs();
    answerInside(c, (rid) => snapshot({}, { seq: 3, rid }));
    c.answer(env, 'citation', 2);
    await tick();
    expect(c.net.hellos()).toHaveLength(2);
    expect(c.doc()).toEqual({ a: 0, b: 0 });
    expect(c.session.conflicts().map((x) => x.cause)).toEqual(['citation']);
    expect(c.session.snapshotOwed()).toBe(false);
    expect(versions(c.net.envs())).toEqual([1]);
  });

  it('a newer generation answered inside the hello an older one asked for: the newer one is held, nothing goes into the older', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const [env] = c.net.envs();
    // two drops raise the debt twice while the first hello they asked for is outstanding
    c.answer(env, 'generation', 2);
    c.answer(env, 'generation', 3);
    await tick();
    expect(c.net.hellos()).toHaveLength(2);
    answerInside(
      c,
      (rid) => snapshot({ instance: 'g3', index: 2 }, { seq: 5, rid }),
      3,
    );
    c.net.push(snapshot({ instance: 'g2', index: 1 }, { seq: 4, rid: 2 }));
    await tick();
    expect(c.net.hellos()).toHaveLength(3);
    expect(c.session.instance()).toBe('g3');
    expect(c.session.generation()?.index).toBe(2);
    expect(disk.folded().gen?.instance).toBe('g3');
    expect(c.session.snapshotOwed()).toBe(false);
    expect(c.net.envs().map((e) => e.instance)).toEqual(['g1', 'g3']);
  });
});

describe('meshSession welcome side: from the executing review', () => {
  it('a write refused compacting, then the room created anew before the owed snapshot: the seed carries it, and its admission takes the entry off unstored', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 5 });
    await tick();
    const [env] = c.net.envs();
    c.answer(env, 'compacting', 2);
    await tick();
    expect(c.session.unstored().map((u) => [u.env.version, u.reason])).toEqual([
      [1, 'compacting'],
    ]);
    c.net.current().close();
    c.time.advance(1000);
    c.net.push(
      snapshot(
        { instance: 'g9', lineage: 'L2', empty: true },
        { seq: 0, rid: c.rid() },
      ),
    );
    await tick();
    const seed = c.net.envs().find((e) => e.seed) as OpEnvelope;
    expect((seed.ops[0] as unknown as { next: Doc }).next.a).toBe(5);
    c.echo({ ...seed, instance: 'g9' }, 1);
    await tick();
    expect(lastGroup(disk)).toEqual(['acked:2', 'judged:1:subsumed']);
    expect(c.session.unstored()).toEqual([]);
    expect(c.session.acked()).toBe(true);
  });

  it('a write refused compacting, carried by a seed still pending across a reboot: the admission after the reboot takes the entry off unstored, and nothing is reported', async () => {
    const disk = storage();
    const a = await live(disk);
    a.write({ a: 5 });
    await tick();
    const [env] = a.net.envs();
    a.answer(env, 'compacting', 2);
    await tick();
    a.net.current().close();
    a.time.advance(1000);
    a.net.push(
      snapshot(
        { instance: 'g9', lineage: 'L2', empty: true },
        { seq: 0, rid: a.rid() },
      ),
    );
    await tick();
    const seed = a.net.envs().find((e) => e.seed) as OpEnvelope;
    expect(disk.folded().seed?.version).toBe(seed.version);
    a.session.close();
    await tick();

    const b = await boot(disk);
    expect(b.session.unstored().map((u) => [u.env.version, u.reason])).toEqual([
      [1, 'compacting'],
    ]);
    b.session.connect();
    b.net.push(
      snapshot(
        { instance: 'g9', lineage: 'L2', empty: true },
        { seq: 0, rid: b.rid() },
      ),
    );
    await tick();
    expect(b.net.envs()).toEqual([seed]);
    b.echo({ ...seed, instance: 'g9' }, 1);
    await tick();
    expect(lastGroup(disk)).toEqual([
      `acked:${seed.version}`,
      'judged:1:subsumed',
    ]);
    expect(disk.records().some((r) => r.k === 'reported')).toBe(false);
    expect(b.session.unstored()).toEqual([]);
    expect(disk.folded().entries).toEqual([]);
    expect(b.session.acked()).toBe(true);
  });

  it('a snapshot older than traffic already delivered installs nothing and pays no debt; a later one answering the same hello pays it', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.echo(c.net.envs()[0], 5);
    await tick();
    c.write({ b: 2 });
    await tick();
    c.answer(c.net.envs()[1], 'compacting', 6);
    await tick();
    expect(c.session.snapshotOwed()).toBe(true);
    const rid = c.rid();
    expect(rid).toBe(2);
    const before = disk.records().length;
    c.net.push(snapshot({}, { seq: 3, rid }));
    await tick();
    expect(c.session.snapshotOwed()).toBe(true);
    expect(disk.records()).toHaveLength(before);
    expect(c.doc().b).toBe(2);
    c.net.push(snapshot({}, { seq: 7, rid }));
    await tick();
    expect(c.session.snapshotOwed()).toBe(false);
  });

  it('a second welcome while the first install group is in flight: nothing is sent until both land, then the write once, into the newer instance', async () => {
    const disk = storage();
    const c = await boot(disk);
    c.write({ a: 1 });
    await tick();
    c.session.connect();
    disk.hold();
    c.net.push(snapshot({}, { rid: c.rid() }));
    await tick();
    c.net.push(snapshot({ instance: 'g2', index: 1 }, { seq: 2 }));
    await tick();
    expect(disk.held).toHaveLength(1);
    disk.landNext();
    await tick();
    expect(c.net.envs()).toEqual([]);
    expect(disk.held).toHaveLength(1);
    disk.landNext();
    await tick();
    expect(c.net.envs().map((e) => [e.version, e.instance])).toEqual([
      [1, 'g2'],
    ]);
  });

  it('receipts naming a judged write or versions never written change nothing', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.answer(c.net.envs()[0], 'order', 2);
    await tick();
    c.net.current().close();
    c.time.advance(1000);
    c.net.push(
      snapshot(
        {},
        { seq: 3, rid: c.rid(), receipts: { [c.origin]: [[1, 9]] } },
      ),
    );
    await tick();
    expect(c.session.unstored().map((u) => u.env.version)).toEqual([1]);
    expect(c.journal.state().entries.map((e) => e.verdict)).toEqual(['order']);
  });

  it('a seed pending across a reboot goes again unchanged after the first empty welcome of its instance', async () => {
    const disk = storage();
    const a = await boot(disk);
    a.write({ a: 1 });
    await tick();
    a.session.connect();
    a.net.push(snapshot({ empty: true }, { rid: a.rid() }));
    await tick();
    const seed = a.net.envs().find((e) => e.seed) as OpEnvelope;
    const b = await boot(disk);
    b.session.connect();
    b.net.push(snapshot({ empty: true }, { rid: b.rid() }));
    await tick();
    expect(b.net.envs()).toEqual([seed]);
  });
});

describe('meshSession welcome side: from the re-check of the fixes', () => {
  const watch = (p: Promise<void>) => {
    const w: { state: string; reason?: string } = { state: 'pending' };
    p.then(
      () => (w.state = 'resolved'),
      (e: Error) => {
        w.state = 'rejected';
        w.reason = e.message;
      },
    );
    return w;
  };

  it('a seed of an empty room refused order, its corrective snapshot withheld: the waiter rejects refused, it does not resolve', async () => {
    const disk = storage();
    const c = await boot(disk);
    c.session.connect();
    c.net.push(snapshot({ empty: true }, { rid: c.rid() }));
    await tick();
    const seed = c.net.envs().find((e) => e.seed) as OpEnvelope;
    expect(seed).toBeDefined();
    expect(disk.folded().seed?.version).toBe(seed.version);
    const w = watch(c.session.whenAcked());
    await tick();
    expect(w.state).toBe('pending');
    c.answer(seed, 'order', 1);
    await tick();
    expect(lastGroup(disk)).toEqual([`judged:${seed.version}:order`]);
    expect(c.session.snapshotOwed()).toBe(true);
    expect(w).toEqual({ state: 'rejected', reason: 'refused: order' });
  });

  it('connect() asked inside the peers notification of a welcome happens after it: the new transport is sent the hello alone and is not live', async () => {
    const disk = storage();
    let reconnect = (): void => undefined;
    let asked = false;
    const c = await boot(disk, {
      hooks: {
        onPeers: () => {
          if (asked) return;
          asked = true;
          reconnect();
        },
      },
    });
    reconnect = () => c.session.connect();
    c.write({ a: 1 });
    await tick();
    expect(disk.folded().entries.map((e) => e.env.version)).toEqual([1]);
    c.session.connect();
    c.net.push(snapshot({}, { rid: c.rid() }));
    await tick();
    await tick();
    expect(asked).toBe(true);
    expect(c.net.conns).toHaveLength(2);
    expect(c.net.conns[1].sent.map((m) => m.t)).toEqual(['hello']);
    expect(c.session.status()).not.toBe('live');
  });

  it('connect() asked while the session is live: the transport it replaces is closed once, the new one is sent one hello, and no reconnect follows the close', async () => {
    const disk = storage();
    const disconnects: number[] = [];
    const c = await live(disk, undefined, {
      hooks: { onDisconnect: (code) => disconnects.push(code) },
    });
    c.net.opts.echoClose = true;
    expect(c.session.status()).toBe('live');
    c.session.connect();
    await tick();
    expect(c.net.conns).toHaveLength(2);
    expect(c.net.conns[0].closes).toBe(1);
    expect(c.net.conns[1].closes).toBe(0);
    expect(c.net.conns[1].sent.map((m) => m.t)).toEqual(['hello']);
    expect(disconnects).toEqual([]);
    c.net.push(snapshot({}, { rid: c.rid() }));
    await tick();
    expect(c.session.status()).toBe('live');
    c.time.advance(120_000);
    await tick();
    expect(c.net.conns).toHaveLength(2);
    expect(disconnects).toEqual([]);
    expect(c.session.status()).toBe('live');
  });
});

describe('meshSession welcome side: a close or a clear from inside a hook a shell hands to the application', () => {
  type Mark = { tried: number; submitted: number };
  const mark = (c: Client): Mark => ({
    tried: c.net.conns.reduce((n, x) => n + x.tried.length, 0),
    submitted: c.journal.submitted(),
  });
  const end = (c: Client, how: 'close' | 'clear') =>
    how === 'close'
      ? c.session.close()
      : void c.session.clear().catch(() => undefined);
  const peerEnv = (seq: number, version: number) => ({
    proto: OP_PROTO_VERSION,
    instance: 'g1',
    origin: 'peer',
    writer: 'w2',
    version,
    hlc: h(2000, version),
    policyVersion: 0,
    ops: [{ kind: 'set', path: ['b'], next: version, cites: [], epoch: 0 }],
    seq,
  });
  // the hook runs `how` the first time it is called while `armed`; what was asked of storage and
  // of the transport is read as it returns
  const rig = async (
    hook: keyof MeshSessionHooks,
    how: 'close' | 'clear',
    o: BootOpts = {},
  ) => {
    const disk = storage();
    const at: { mark?: Mark } = {};
    let armed = false;
    let c!: Client;
    c = await boot(disk, {
      ...o,
      hooks: {
        [hook]: () => {
          if (!armed || at.mark) return;
          end(c, how);
          at.mark = mark(c);
        },
      },
    });
    return {
      c,
      disk,
      at,
      arm: () => (armed = true),
      // nothing recorded and nothing sent after the hook returned
      after: async () => {
        await tick();
        await tick();
        expect(at.mark).toBeDefined();
        expect(mark(c)).toEqual(at.mark);
        expect(c.session.status()).not.toBe('live');
      },
    };
  };

  for (const how of ['close', 'clear'] as const) {
    it(`onResync of a snapshot welcome calls ${how}(): nothing more is recorded or sent`, async () => {
      const r = await rig('onResync', how);
      r.c.write({ a: 1 });
      await tick();
      r.c.session.setPresence({ x: 1 });
      r.c.session.connect();
      r.arm();
      r.c.net.push(snapshot({}, { rid: r.c.rid() }));
      await r.after();
    });

    it(`onRemote inside a delta welcome calls ${how}(): nothing more is recorded or sent`, async () => {
      const r = await rig('onRemote', how);
      r.c.session.connect();
      r.c.net.push(snapshot({}, { rid: r.c.rid() }));
      await tick();
      r.c.write({ a: 1 });
      await tick();
      r.c.session.setPresence({ x: 1 });
      r.c.net.current().close();
      r.c.time.advance(1000);
      r.arm();
      r.c.net.push({
        ...head({}, 3, r.c.rid()),
        mode: 'delta',
        envs: [peerEnv(2, 1), peerEnv(3, 2)],
      } as ServerMsg);
      await r.after();
    });

    it(`onDirect of a frame held for the welcome calls ${how}(): the next held frame is not handed over, nothing more is recorded or sent`, async () => {
      const seen: unknown[] = [];
      const disk = storage();
      let c!: Client;
      let at: Mark | undefined;
      c = await boot(disk, {
        hooks: {
          onDirect: (m) => {
            seen.push(m.data);
            if (at) return;
            end(c, how);
            at = mark(c);
          },
        },
      });
      c.write({ a: 1 });
      await tick();
      c.session.setPresence({ x: 1 });
      c.session.connect();
      c.net.push({ t: 'direct', room: 'r', from: 'p', v: 1, data: 1 });
      c.net.push({ t: 'direct', room: 'r', from: 'p', v: 1, data: 2 });
      c.net.push(snapshot({}, { rid: c.rid() }));
      await tick();
      await tick();
      expect(seen).toEqual([1]);
      expect(mark(c)).toEqual(at);
    });

    it(`onStatus of an outdated welcome calls ${how}(): nothing more is recorded or sent`, async () => {
      const r = await rig('onStatus', how, { schemaVersion: 1 });
      r.c.write({ a: 1 });
      await tick();
      r.c.session.setPresence({ x: 1 });
      r.c.session.connect();
      r.arm();
      r.c.net.push(snapshot({ schemaVersion: 2 }, { rid: r.c.rid() }));
      await r.after();
    });

    it(`onStatus of a seed refused schema calls ${how}(): nothing more is recorded or sent`, async () => {
      const r = await rig('onStatus', how, { schemaVersion: 1 });
      r.c.write({ a: 1 });
      await tick();
      r.c.session.connect();
      r.c.net.push(snapshot({ empty: true }, { rid: r.c.rid() }));
      await tick();
      const seed = r.c.net.envs().find((e) => e.seed) as OpEnvelope;
      r.arm();
      r.c.answer(seed, 'schema', 1);
      await r.after();
    });
  }
});

describe('meshSession welcome side: nothing is sent or recorded once the session has closed', () => {
  const tried = (c: Client) =>
    c.net.conns.reduce((n, x) => n + x.tried.length, 0);

  it('a seed refused compacting asks for a snapshot, and the origin notification before that hello closes the session: nothing is sent after the close', async () => {
    const disk = storage();
    let armed = false;
    let at: number | undefined;
    let c!: Client;
    c = await boot(disk, {
      hooks: {
        onOrigin: () => {
          if (!armed || at !== undefined) return;
          c.session.close();
          at = tried(c);
        },
      },
    });
    c.session.connect();
    c.net.push(snapshot({ empty: true }, { rid: c.rid() }));
    await tick();
    const seed = c.net.envs().find((e) => e.seed) as OpEnvelope;
    expect(seed).toBeDefined();
    expect(disk.folded().seed?.version).toBe(seed.version);
    armed = true;
    c.answer(seed, 'compacting', 1);
    await tick();
    expect(at).toBeDefined();
    expect(tried(c)).toBe(at);
    expect(c.net.current().tried.map((m) => m.t)).toEqual(['hello', 'env']);
    expect(c.time.pending()).toEqual([]);
  });

  // every hook a session calls; a hook added to the type and missing here fails to compile
  const HOOKS: Record<keyof MeshSessionHooks, true> = {
    onStatus: true,
    onOrigin: true,
    onMembers: true,
    onMessage: true,
    onDirect: true,
    onSynced: true,
    onPeers: true,
    onRemote: true,
    onResync: true,
    onChange: true,
    onLocalReject: true,
    onDisconnect: true,
    onTerminal: true,
    onConflicts: true,
    onCompaction: true,
    onGeneration: true,
    onCallbackError: true,
  };
  const hooks = Object.keys(HOOKS) as (keyof MeshSessionHooks)[];
  const peerEnv = (seq: number, version: number) => ({
    proto: OP_PROTO_VERSION,
    instance: 'g1',
    origin: 'peer',
    writer: 'w2',
    version,
    hlc: h(2000, version),
    policyVersion: 0,
    ops: [{ kind: 'set', path: ['b'], next: version, cites: [], epoch: 0 }],
    seq,
  });
  // a local write of 99 breaks the room policy
  const policy: OpPolicy = {
    validate: (op) => (op as { next?: unknown }).next !== 99,
  };
  type Mark = { tried: number; submitted: number };

  // a welcome with a direct frame held for it, room traffic, a write sent and refused, the snapshot
  // it owes, a dropped connection and its reconnect, a send that throws and its reconnect, and a
  // write the policy refuses; `close` closes the session at the nth call of one hook. Public calls
  // are made after the script
  const run = async (close?: { hook: keyof MeshSessionHooks; nth: number }) => {
    const disk = storage();
    const calls = new Map<string, number>();
    let at: Mark | undefined;
    let c!: Client;
    const mark = (): Mark => ({
      tried: tried(c),
      submitted: c.journal.submitted(),
    });
    const tap = (name: keyof MeshSessionHooks) => () => {
      const n = (calls.get(name) ?? 0) + 1;
      calls.set(name, n);
      if (!close || at || name !== close.hook || n !== close.nth) return;
      c.session.close();
      at = mark();
    };
    c = await boot(disk, {
      policy,
      hooks: Object.fromEntries(
        hooks.map((name) => [name, tap(name)]),
      ) as unknown as MeshSessionHooks,
    });
    c.session.setPresence({ x: 1 });
    c.session.connect();
    c.net.push({ t: 'direct', room: 'r', from: 'p', v: 1, data: 1 });
    c.net.push(snapshot({}, { rid: c.rid() }));
    await tick();
    c.net.push({
      t: 'compaction',
      room: 'r',
      count: 1,
      budget: 10,
      ready: [],
    });
    c.net.push({
      t: 'presence',
      room: 'r',
      peer: { origin: 'p', writer: 'w2', data: 1 },
    });
    c.net.push({ t: 'member', room: 'r', origin: 'p' });
    c.net.push({ t: 'env', room: 'r', env: peerEnv(2, 1) } as ServerMsg);
    await tick();
    c.write({ a: 1 });
    await tick();
    c.write({ b: 5 });
    await tick();
    // the second refusal raises a debt while the first one's hello is unanswered: that answer asks
    // again from inside its welcome, before the install
    const mine = c.net.envs().filter((e) => e.origin === c.origin);
    for (const env of mine) c.answer(env, 'citation', 2);
    await tick();
    c.net.push(snapshot({}, { rid: c.rid(), seq: 2 }));
    await tick();
    c.net.push(snapshot({}, { rid: c.rid(), seq: 2 }));
    await tick();
    c.net.current().close();
    c.time.fireNext();
    c.net.push(snapshot({}, { rid: c.rid(), seq: 2 }));
    await tick();
    let throwOnce = true;
    c.net.taps.push((m) => {
      if (!throwOnce || m.t !== 'presence') return;
      throwOnce = false;
      throw new Error('send failed');
    });
    c.session.setPresence({ x: 3 });
    c.time.fireNext();
    c.net.push(snapshot({}, { rid: c.rid(), seq: 2 }));
    await tick();
    c.write({ a: 99 });
    await tick();
    const end = mark();
    c.session.sendDirect('p', 2);
    c.session.sendSignal({ t: 'signal', room: 'r', to: 'p', data: 1 });
    c.session.setPresence({ x: 2 });
    c.session.declareReady(true);
    await tick();
    return { calls, at, end, now: mark(), c, sent: mine.length };
  };

  it('the scripted run reaches every hook and ends ejected by the policy (control)', async () => {
    const r = await run();
    expect(r.sent).toBe(2);
    expect(r.c.net.hellos(r.c.net.conns[0].sent)).toHaveLength(3);
    for (const name of hooks)
      expect(r.calls.get(name) ?? 0, name).toBeGreaterThan(0);
    expect(r.c.session.status()).toBe('ejected');
    expect(r.c.net.conns).toHaveLength(3);
    expect(r.now).toEqual(r.end);
  });

  it.each(hooks)(
    '%s closes the session at each of its calls: nothing is sent on any transport and nothing is submitted after',
    async (hook) => {
      const dry = await run();
      const count = dry.calls.get(hook) ?? 0;
      expect(count).toBeGreaterThan(0);
      for (let nth = 1; nth <= count; nth++) {
        const r = await run({ hook, nth });
        expect(r.at, `${hook} call ${nth}`).toBeDefined();
        expect(r.now, `${hook} call ${nth}`).toEqual(r.at);
      }
    },
  );
});
