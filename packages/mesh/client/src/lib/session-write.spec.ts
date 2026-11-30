import { createWatch } from '@angular/core/primitives/signals';
import type { ClientMsg, Hlc, ServerMsg } from '@mmstack/mesh-protocol';
import {
  createHlcClock,
  createJournal,
  createStoreContext,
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
import { floorAt, restoreInput, type JournalRecord } from './session-journal';
import {
  SESSION_JOURNAL_OPTIONS,
  sessionJournal,
  type SessionJournal,
} from './session-journal-handle';
import type { MeshTransportFactory } from './transport';

// The session's write side over a real journal, a real engine and a transport scripted by hand.
// Storage is a memory store the test gates: an append lands, is refused, fails, or is left in flight;
// a crash is a new journal, engine and session over the same storage.

type Doc = { a: number; b: number };
const initial = (): Doc => ({ a: 0, b: 0 });
const h = (p: number, l = 0): Hlc => ({ p, l });
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

type Gate = {
  records: readonly JournalRecord[];
  go(): void;
  fail(e: unknown): void;
  refuse(): void;
};

// the records of the batch a log claim appends, read from the stored value
const lastBatch = (value: unknown): readonly JournalRecord[] => {
  const batches = (value as { batches: { records?: JournalRecord[] }[] })
    .batches;
  return batches[batches.length - 1].records ?? [];
};

function storage(map: Map<string, JournalEntry> = new Map()) {
  let auto = true;
  let holdSnapshots = false;
  const held: Gate[] = [];
  const heldSnaps: (() => void)[] = [];
  const stored: (readonly JournalRecord[])[] = [];
  const store: JournalStore = {
    get: (k) => structuredClone(map.get(k)),
    claim: (k, value, rank) =>
      new Promise<boolean>((resolve, reject) => {
        const log = k.endsWith(':log');
        const go = () => {
          const cur = map.get(k);
          if (cur && cur.rank >= rank) return resolve(false);
          map.set(k, structuredClone({ value, rank }));
          if (log) stored.push(lastBatch(value));
          resolve(true);
        };
        if (!log) {
          if (holdSnapshots) heldSnaps.push(go);
          else go();
        } else if (auto) go();
        else
          held.push({
            records: lastBatch(value),
            go,
            fail: reject,
            refuse: () => resolve(false),
          });
      }),
  };
  return {
    map,
    port: storeJournalPort(store, 'k'),
    stored,
    held,
    hold: () => (auto = false),
    flow: () => {
      auto = true;
      for (const g of held.splice(0)) g.go();
    },
    landNext: () => held.shift()?.go(),
    failNext: (why: string) => held.shift()?.fail(new Error(why)),
    refuseNext: () => held.shift()?.refuse(),
    holdSnapshots: () => (holdSnapshots = true),
    landSnapshots: () => {
      for (const go of heldSnaps.splice(0)) go();
    },
    records: () => stored.flat(),
  };
}
type Storage = ReturnType<typeof storage>;

// `tap` sees every call the session makes into the transport, before it is answered: the factory,
// each send, each close and each listener added or removed
type Tap = (
  call: 'factory' | 'send' | 'close' | 'listen' | 'unlisten',
  frame?: ClientMsg,
) => void;

function wire(tap: Tap = () => undefined) {
  const sent: ClientMsg[] = [];
  let deliver: ((m: ServerMsg) => void) | undefined;
  let close: ((code: number, reason: string) => void) | undefined;
  let connections = 0;
  let listening = 0;
  const factory: MeshTransportFactory = () => {
    tap('factory');
    connections++;
    const msgCbs = new Set<(m: ServerMsg) => void>();
    const closeCbs = new Set<(code: number, reason: string) => void>();
    deliver = (m) => {
      for (const cb of [...msgCbs]) cb(m);
    };
    close = (code, reason) => {
      for (const cb of [...closeCbs]) cb(code, reason);
    };
    const listen = <F>(cbs: Set<F>, cb: F) => {
      tap('listen');
      listening++;
      cbs.add(cb);
      return () => {
        if (!cbs.delete(cb)) return;
        listening--;
        tap('unlisten');
      };
    };
    return {
      send: (m) => {
        tap('send', m);
        sent.push(m);
      },
      onMessage: (cb) => listen(msgCbs, cb),
      onClose: (cb) => listen(closeCbs, cb),
      close: () => tap('close'),
    };
  };
  return {
    sent,
    factory,
    connections: () => connections,
    listening: () => listening,
    push: (m: ServerMsg) => deliver?.(m),
    drop: () => close?.(1006, 'gone'),
    envs: () =>
      sent.flatMap((m) => (m.t === 'env' ? [m.env as OpEnvelope] : [])),
    hellos: () => sent.filter((m) => m.t === 'hello'),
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

type Registers = {
  path: (string | number)[];
  siblings: {
    kind: 'set';
    value: unknown;
    writer: string;
    origin: string;
    hlc: Hlc;
    epoch: number;
  }[];
  water: Record<string, Hlc>;
}[];

const rootRegisters = (): Registers => [
  {
    path: [],
    siblings: [
      {
        kind: 'set',
        value: initial(),
        writer: 'seed',
        origin: 'seed',
        hlc: h(1),
        epoch: 0,
      },
    ],
    water: {},
  },
];

const snapshot = (
  o: {
    seq?: number;
    receipts?: Record<string, [number, number][]>;
    registers?: Registers;
  } = {},
): ServerMsg =>
  ({
    t: 'welcome',
    room: 'r',
    seq: o.seq ?? 1,
    instance: 'g1',
    lineage: 'L',
    index: 0,
    replayBase: 0,
    empty: false,
    schemaVersion: 0,
    peers: [],
    members: [],
    mode: 'snapshot',
    registers: o.registers ?? rootRegisters(),
    wm: {},
    reason: 'genesis',
    policy: 'replay',
    extent: {},
    preCutMax: {},
    firstStamps: {},
    receipts: o.receipts ?? {},
    ranges: {},
    settled: {},
  }) as ServerMsg;

const upToDate = (seq: number): ServerMsg =>
  ({
    t: 'welcome',
    room: 'r',
    seq,
    instance: 'g1',
    lineage: 'L',
    index: 0,
    replayBase: 0,
    empty: false,
    schemaVersion: 0,
    peers: [],
    members: [],
    mode: 'up-to-date',
  }) as ServerMsg;

type Client = {
  session: MeshSession;
  journal: SessionJournal;
  net: ReturnType<typeof wire>;
  doc: { (): Doc; set(v: Doc): void };
  write(patch: Partial<Doc>): void;
  echo(env: OpEnvelope, seq: number): void;
  answer(
    env: OpEnvelope,
    reason:
      | 'duplicate'
      | 'generation'
      | 'schema'
      | 'order'
      | 'citation'
      | 'epoch-bump'
      | 'compacting',
    seq?: number,
  ): void;
  statuses: string[];
  changes: () => number;
  /** Timers set and not cleared or fired. */
  timers: () => number;
  /** Timers set so far. */
  timersSet: () => number;
  /** Runs every timer that is set. */
  fire: () => void;
};

type BootOpts = {
  reauthorThrows?: boolean;
  hooks?: Partial<MeshSessionHooks>;
  tap?: Tap;
  /** Runs when a group's batch is stored, before the session hears of it. */
  atSettle?: () => void;
};

async function boot(disk: Storage, o: BootOpts = {}): Promise<Client> {
  const j = createJournal(disk.port, SESSION_JOURNAL_OPTIONS);
  const record = j.record;
  j.record = (records) => {
    const p = record(records);
    p.then(
      () => o.atSettle?.(),
      () => undefined,
    );
    return p;
  };
  const loaded = j.load();
  disk.flow();
  await loaded;
  const journal = sessionJournal(j);
  let origin = journal.state().origin;
  if (!origin) {
    origin = `o${Math.random().toString(36).slice(2, 8)}`;
    const born = journal.submit([{ k: 'born', origin }]);
    disk.flow();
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
  const net = wire(o.tap);
  const statuses: string[] = [];
  let changes = 0;
  const timers = new Map<number, () => void>();
  let timersSet = 0;
  const session = meshSession({
    room: 'r',
    writer: 'w',
    transport: net.factory,
    sync,
    journal,
    policyVersion: 0,
    reauthor: (intent) => {
      sync.emitOps(intent.raws, { bump: intent.bump });
      if (o.reauthorThrows) throw new Error('shell');
    },
    schedule: {
      set: (fn) => {
        const id = ++timersSet;
        timers.set(id, fn);
        return id;
      },
      clear: (id) => timers.delete(id as number),
    },
    hooks: {
      ...o.hooks,
      onStatus: (s, reason) => {
        statuses.push(reason ? `${s}:${reason}` : s);
        o.hooks?.onStatus?.(s, reason);
      },
      onChange: () => {
        changes++;
        o.hooks?.onChange?.();
      },
    },
  });
  const typed = doc as unknown as Client['doc'];
  return {
    session,
    journal,
    net,
    doc: typed,
    write: (patch) => {
      typed.set({ ...typed(), ...patch });
      sync.flush();
    },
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
    changes: () => changes,
    timers: () => timers.size,
    timersSet: () => timersSet,
    fire: () => {
      for (const [id, fn] of [...timers]) {
        timers.delete(id);
        fn();
      }
    },
  };
}

/** A client that has installed the first snapshot and whose install group is stored. */
async function live(disk: Storage, o: BootOpts = {}): Promise<Client> {
  const c = await boot(disk, o);
  c.session.connect();
  const hello = c.net.hellos().at(-1);
  c.net.push({ ...snapshot(), rid: hello?.rid } as ServerMsg);
  await tick();
  return c;
}

type Settled = { state: 'pending' | 'resolved' | 'rejected'; reason?: string };
function watch(p: Promise<void>): Settled {
  const s: Settled = { state: 'pending' };
  p.then(
    () => (s.state = 'resolved'),
    (e: Error) => {
      s.state = 'rejected';
      s.reason = e.message;
    },
  );
  return s;
}

const kinds = (recs: readonly JournalRecord[]) => recs.map((r) => r.k);

describe('meshSession over a journal: an own write from mint to send', () => {
  it('sends nothing before its record is stored, sends it once stored, once per connection', async () => {
    const disk = storage();
    const c = await live(disk);
    disk.hold();
    c.write({ a: 1 });
    await tick();
    expect(c.net.envs()).toEqual([]);
    expect(c.session.unackedEnvs()).toHaveLength(1);
    disk.landNext();
    await tick();
    expect(c.net.envs().map((e) => e.version)).toEqual([1]);
    disk.flow();
    // the same generation again on the same connection hands nothing over again
    c.net.push(upToDate(1));
    c.net.push(snapshot());
    await tick();
    expect(c.net.envs()).toHaveLength(1);
    // a new connection sends the pending write again
    c.net.drop();
    c.session.connect();
    c.net.push(snapshot());
    await tick();
    expect(c.net.envs().map((e) => e.version)).toEqual([1, 1]);
  });

  it('keeps mint order: a later stored write waits behind an earlier one that is not stored', async () => {
    const disk = storage();
    const c = await live(disk);
    disk.hold();
    c.write({ a: 1 });
    await tick();
    c.write({ b: 2 });
    await tick();
    expect(c.net.envs()).toEqual([]);
    disk.landNext();
    await tick();
    expect(c.net.envs().map((e) => e.version)).toEqual([1]);
    disk.landNext();
    await tick();
    expect(c.net.envs().map((e) => e.version)).toEqual([1, 2]);
  });

  it('a boot sends nothing before its welcome, and nothing before the install group is stored', async () => {
    const disk = storage();
    const first = await live(disk);
    first.write({ a: 1 });
    await tick();
    const again = await boot(disk);
    again.session.connect();
    await tick();
    expect(again.net.envs()).toEqual([]);
    disk.hold();
    again.net.push(snapshot());
    await tick();
    expect(again.net.envs()).toEqual([]);
    disk.landNext();
    await tick();
    expect(again.net.envs().map((e) => e.version)).toEqual([1]);
  });

  it('a write before any welcome is bound by the first adoption and sent with its instance', async () => {
    const disk = storage();
    const c = await boot(disk);
    c.session.connect();
    c.write({ a: 3 });
    await tick();
    expect(c.session.unackedEnvs()[0].instance).toBe('');
    c.net.push(snapshot());
    await tick();
    expect(c.net.envs().map((e) => e.instance)).toEqual(['g1']);
  });

  it('a write made after the session ended is not recorded and counts as outstanding', async () => {
    const disk = storage();
    const c = await live(disk);
    c.net.push({ t: 'eject', room: 'r', writer: 'w', reason: 'kicked' });
    const before = disk.records().length;
    c.write({ a: 9 });
    await tick();
    expect(disk.records()).toHaveLength(before);
    expect(c.session.hasUnacked()).toBe(true);
    const w = watch(c.session.whenAcked());
    await tick();
    expect(w).toEqual({ state: 'rejected', reason: 'kicked' });
  });
});

describe('meshSession over a journal: the relay answers about own writes', () => {
  it('an echo records acked; the acknowledgement shows only once that record is stored', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const [env] = c.net.envs();
    disk.hold();
    const w = watch(c.session.whenAcked());
    c.echo(env, 2);
    await tick();
    expect(c.session.hasUnacked()).toBe(true);
    expect(w.state).toBe('pending');
    disk.landNext();
    await tick();
    expect(disk.records().at(-1)).toEqual({
      k: 'acked',
      origin: env.origin,
      version: env.version,
    });
    expect(c.session.hasUnacked()).toBe(false);
    expect(w.state).toBe('resolved');
  });

  it('a duplicate drop is an acknowledgement', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.answer(c.net.envs()[0], 'duplicate');
    await tick();
    expect(disk.records().at(-1)?.k).toBe('acked');
    expect(c.session.hasUnacked()).toBe(false);
  });

  for (const reason of ['schema', 'order', 'compacting'] as const) {
    it(`a '${reason}' drop records the verdict and lists the write once stored`, async () => {
      const disk = storage();
      const c = await live(disk);
      c.write({ a: 1 });
      await tick();
      const [env] = c.net.envs();
      const w = watch(c.session.whenAcked());
      const hellos = c.net.hellos().length;
      disk.hold();
      c.answer(env, reason, 5);
      await tick();
      expect(c.session.unstored()).toEqual([]);
      expect(w.state).toBe('pending');
      // a snapshot is owed: the hello asking for it names no state
      expect(c.net.hellos()).toHaveLength(hellos + 1);
      expect(c.net.hellos().at(-1)).not.toHaveProperty('instance');
      disk.landNext();
      await tick();
      expect(disk.records().at(-1)).toEqual({
        k: 'judged',
        origin: env.origin,
        version: env.version,
        verdict: reason,
      });
      expect(
        c.session.unstored().map((u) => [u.env.version, u.reason]),
      ).toEqual([[1, reason]]);
      expect(w).toEqual({ state: 'rejected', reason: `refused: ${reason}` });
      expect(c.session.hasUnacked()).toBe(false);
      await expect(c.session.whenAcked()).resolves.toBeUndefined();
    });
  }

  it('a generation drop is not a verdict: the write stays pending and a snapshot is asked for', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const before = disk.records().length;
    const hellos = c.net.hellos().length;
    c.answer(c.net.envs()[0], 'generation');
    await tick();
    expect(disk.records()).toHaveLength(before);
    expect(c.session.unackedEnvs().map((e) => e.version)).toEqual([1]);
    expect(c.session.unstored()).toEqual([]);
    expect(c.net.hellos()).toHaveLength(hellos + 1);
  });

  for (const cause of ['citation', 'epoch-bump'] as const) {
    it(`a '${cause}' refusal is a conflict offered once its verdict is stored`, async () => {
      const disk = storage();
      const c = await live(disk);
      c.write({ a: 1 });
      await tick();
      disk.hold();
      c.answer(c.net.envs()[0], cause);
      await tick();
      expect(c.session.conflicts()).toEqual([]);
      disk.landNext();
      await tick();
      expect(c.session.conflicts().map((x) => x.cause)).toEqual([cause]);
      // a held conflict is judged: nothing is unacked, and nothing is acked either
      expect(c.session.hasUnacked()).toBe(false);
      expect(c.session.acked()).toBe(false);
      await expect(c.session.whenAcked()).rejects.toThrow(`conflict: ${cause}`);
    });
  }

  it('an answer for a write that is not pending changes nothing', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.write({ b: 1 });
    await tick();
    c.write({ a: 2 });
    await tick();
    const [one, two, three] = c.net.envs();
    c.answer(one, 'schema');
    c.echo(two, 2);
    c.answer(three, 'citation');
    await tick();
    c.session.conflicts()[0].discard();
    await tick();
    const count = disk.records().length;
    const listed = c.session.unstored().map((u) => u.env.version);
    c.echo(one, 3); // an echo after a verdict
    c.answer(two, 'order'); // a drop after an ack
    c.answer(three, 'epoch-bump'); // a refusal after a discard
    await tick();
    expect(disk.records()).toHaveLength(count);
    expect(c.session.unstored().map((u) => u.env.version)).toEqual(listed);
    expect(c.session.conflicts()).toEqual([]);
  });
});

describe('meshSession over a journal: conflicts', () => {
  it('discard records answered; the conflict leaves the list', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.answer(c.net.envs()[0], 'citation');
    await tick();
    c.session.conflicts()[0].discard();
    expect(c.session.conflicts()).toEqual([]);
    await tick();
    expect(disk.records().at(-1)).toMatchObject({
      k: 'answered',
      how: 'discard',
      replacement: null,
    });
    expect(c.session.hasUnacked()).toBe(false);
  });

  it('reauthor records the answer and the new write in one group, which lands whole or not at all', async () => {
    const reauthored = async (lands: boolean) => {
      const disk = storage();
      const c = await live(disk);
      c.write({ a: 1 });
      await tick();
      c.answer(c.net.envs()[0], 'epoch-bump');
      await tick();
      disk.hold();
      expect(c.session.conflicts()[0].reauthor()).toBe(true);
      await tick();
      expect(kinds(disk.held[0].records)).toEqual(['answered', 'write']);
      if (lands) disk.flow();
      await tick();
      return live(storage(disk.map));
    };
    // a crash before the group landed: the conflict is still there and no new write exists
    const crashed = await reauthored(false);
    expect(crashed.session.conflicts().map((x) => x.env.version)).toEqual([1]);
    expect(crashed.session.unackedEnvs()).toEqual([]);
    // the group landed: a fresh boot sees the new write pending and no conflict
    const after = await reauthored(true);
    expect(after.session.conflicts()).toEqual([]);
    expect(after.session.unackedEnvs().map((e) => e.version)).toEqual([2]);
    await tick();
    expect(after.net.envs().map((e) => e.version)).toEqual([2]);
  });

  it('lists conflicts in the order the writes were made, whatever order the verdicts came in', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.write({ b: 1 });
    await tick();
    const [one, two] = c.net.envs();
    c.answer(two, 'citation');
    await tick();
    c.answer(one, 'epoch-bump');
    await tick();
    expect(c.session.conflicts().map((x) => x.env.version)).toEqual([1, 2]);
    const fresh = await live(storage(disk.map));
    expect(fresh.session.conflicts().map((x) => x.env.version)).toEqual([1, 2]);
  });
});

describe('meshSession over a journal: unstored', () => {
  it('lists in record order once stored; dismiss removes at once and for good once stored', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.write({ b: 1 });
    await tick();
    const [one, two] = c.net.envs();
    c.answer(two, 'order');
    await tick();
    c.answer(one, 'compacting');
    await tick();
    expect(c.session.unstored().map((u) => [u.env.version, u.reason])).toEqual([
      [1, 'compacting'],
      [2, 'order'],
    ]);
    expect(c.session.unstored()[0].intent.raws.length).toBeGreaterThan(0);
    disk.hold();
    c.session.unstored()[0].dismiss();
    expect(c.session.unstored().map((u) => u.env.version)).toEqual([2]);
    // a crash before the dismissal landed lists it again
    const crashed = await live(storage(disk.map));
    expect(crashed.session.unstored().map((u) => u.env.version)).toEqual([
      1, 2,
    ]);
  });

  it('a dismissal once stored is never listed again', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.answer(c.net.envs()[0], 'order');
    await tick();
    c.session.unstored()[0].dismiss();
    await tick();
    const after = await live(storage(disk.map));
    expect(after.session.unstored()).toEqual([]);
    expect(after.session.hasUnacked()).toBe(false);
  });
});

describe('meshSession over a journal: the acknowledgement API at every stage', () => {
  it('is never acknowledged one step early', async () => {
    const disk = storage();
    const c = await live(disk);
    const stages: [string, boolean, string][] = [];
    const look = (name: string, w: Settled) =>
      stages.push([name, c.session.hasUnacked(), w.state]);
    disk.hold();
    c.write({ a: 1 });
    const w = watch(c.session.whenAcked());
    await tick();
    look('write submitted', w);
    disk.landNext();
    await tick();
    look('write stored', w);
    const [env] = c.net.envs();
    c.echo(env, 2);
    await tick();
    look('acked submitted', w);
    disk.landNext();
    await tick();
    look('acked stored', w);
    expect(stages).toEqual([
      ['write submitted', true, 'pending'],
      ['write stored', true, 'pending'],
      ['acked submitted', true, 'pending'],
      ['acked stored', false, 'resolved'],
    ]);
  });

  it('a conflict answer counts only once stored', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.answer(c.net.envs()[0], 'citation');
    await tick();
    disk.hold();
    c.session.conflicts()[0].discard();
    await tick();
    expect(c.session.acked()).toBe(false);
    const w = watch(c.session.whenAcked());
    await tick();
    expect(w.state).toBe('pending');
    disk.landNext();
    await tick();
    expect(c.session.acked()).toBe(true);
    expect(c.session.hasUnacked()).toBe(false);
    expect(w.state).toBe('resolved');
  });
});

describe('meshSession over a journal: endings', () => {
  it('a storage failure ends the session: the reason, nothing more sent, waiters reject', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const w = watch(c.session.whenAcked());
    disk.hold();
    c.write({ b: 1 });
    await tick();
    disk.failNext('disk full');
    await tick();
    expect(c.statuses.at(-1)).toBe('ejected:storage');
    expect(w).toEqual({ state: 'rejected', reason: 'storage' });
    const sent = c.net.sent.length;
    c.write({ a: 5 });
    c.net.push(upToDate(1));
    await tick();
    expect(c.net.sent).toHaveLength(sent);
    await expect(c.session.whenAcked()).rejects.toThrow('storage');
  });

  it('a group the fold cannot place ends the session as a storage failure', async () => {
    const disk = storage();
    const c = await live(disk);
    expect(
      c.journal.submit([
        { k: 'seed', env: {} as never, carried: [], conflicts: [] },
      ]),
    ).toBeNull();
    expect(c.journal.ended()?.kind).toBe('storage');
    expect(c.statuses.at(-1)).toBe('ejected:storage');
  });

  it('a close while clearing ends the session closed at once, and the clear rejects closed', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const w = watch(c.session.whenAcked());
    disk.hold();
    const wipe = watch(c.session.clear());
    c.session.close();
    expect(c.statuses.at(-1)).toBe('closed');
    await tick();
    expect(w).toEqual({ state: 'rejected', reason: 'cleared' });
    expect(wipe).toEqual({ state: 'rejected', reason: 'closed' });
    expect(c.session.acked()).toBe(false);
    await expect(c.session.whenAcked()).rejects.toThrow('closed');
  });

  it('clear: the answers stand at once, the promise is the durability', async () => {
    const disk = storage();
    const c = await live(disk);
    disk.hold();
    c.write({ a: 1 });
    await tick();
    disk.landNext();
    await tick();
    const sent = c.net.envs().length;
    const w = watch(c.session.whenAcked());
    const wipe = watch(c.session.clear());
    await tick();
    expect(c.session.hasUnacked()).toBe(false);
    expect(c.session.acked()).toBe(false);
    expect(w).toEqual({ state: 'rejected', reason: 'cleared' });
    expect(c.statuses.at(-1)).toBe('live');
    expect(c.session.unstored()).toEqual([]);
    expect(wipe.state).toBe('pending');
    expect(c.net.envs()).toHaveLength(sent);
    // a crash before the wipe landed: the next boot continues the journal and sends its write
    const crashed = await live(storage(disk.map));
    expect(crashed.session.unackedEnvs().map((e) => e.version)).toEqual([1]);
    expect(crashed.net.envs().map((e) => e.version)).toEqual([1]);
  });

  it('clear after a storage failure: nothing counts as outstanding, the waiters keep the first reason', async () => {
    const disk = storage();
    const c = await live(disk);
    disk.hold();
    c.write({ a: 1 });
    await tick();
    disk.failNext('disk full');
    await tick();
    expect(c.session.hasUnacked()).toBe(true);
    const w = watch(c.session.whenAcked());
    void c.session.clear().catch(() => undefined);
    expect(c.session.hasUnacked()).toBe(false);
    expect(c.session.acked()).toBe(false);
    await tick();
    expect(w).toEqual({ state: 'rejected', reason: 'storage' });
    await expect(c.session.whenAcked()).rejects.toThrow('storage');
  });

  it('clear with a write record in flight: the answers stand at once, nothing is sent, and the next boot after the wipe is a new client', async () => {
    const disk = storage();
    const c = await live(disk);
    const origin = c.journal.state().origin;
    disk.hold();
    c.write({ a: 1 });
    await tick();
    const w = watch(c.session.whenAcked());
    const wipe = watch(c.session.clear());
    await tick();
    expect([c.session.hasUnacked(), c.session.acked(), w]).toEqual([
      false,
      false,
      { state: 'rejected', reason: 'cleared' },
    ]);
    disk.flow();
    await tick();
    await tick();
    expect(wipe.state).toBe('resolved');
    expect(c.net.envs()).toEqual([]);
    const next = await boot(disk);
    expect(next.journal.state().origin).not.toBe(origin);
    expect(next.session.unackedEnvs()).toEqual([]);
  });

  it('clear: conflicts and unstored writes are gone at the call, before the wipe is stored', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.write({ b: 1 });
    await tick();
    const [one, two] = c.net.envs();
    c.answer(one, 'citation');
    c.answer(two, 'order');
    await tick();
    expect(c.session.conflicts().map((x) => x.cause)).toEqual(['citation']);
    expect(c.session.unstored().map((u) => u.reason)).toEqual(['order']);
    disk.hold();
    const wipe = watch(c.session.clear());
    expect(c.session.conflicts()).toEqual([]);
    expect(c.session.unstored()).toEqual([]);
    await tick();
    expect(wipe.state).toBe('pending');
    expect(c.session.conflicts()).toEqual([]);
    expect(c.session.unstored()).toEqual([]);
  });

  it('after an eject with nothing outstanding acked() reads true, as whenAcked() resolves; a clear then makes both fail', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.echo(c.net.envs()[0], 2);
    await tick();
    c.net.push({ t: 'reject', room: 'r', reason: 'proto' });
    expect(c.statuses.at(-1)).toBe('ejected:proto');
    expect(c.session.acked()).toBe(true);
    await expect(c.session.whenAcked()).resolves.toBeUndefined();
    void c.session.clear();
    expect(c.session.acked()).toBe(false);
    await expect(c.session.whenAcked()).rejects.toThrow('proto');
  });

  it('after an eject a write is outstanding for good: acked() false, whenAcked() rejects with the reason', async () => {
    const disk = storage();
    const c = await live(disk);
    c.net.push({ t: 'reject', room: 'r', reason: 'proto' });
    expect(c.session.acked()).toBe(true);
    c.write({ a: 1 });
    expect(c.session.acked()).toBe(false);
    expect(c.session.hasUnacked()).toBe(true);
    await expect(c.session.whenAcked()).rejects.toThrow('proto');
  });

  it('clear: once the wipe is stored the next boot starts a new journal', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const origin = c.journal.state().origin;
    await c.session.clear();
    const after = await live(storage(disk.map));
    expect(after.session.unackedEnvs()).toEqual([]);
    expect(after.net.envs()).toEqual([]);
    expect(after.journal.state().origin).not.toBe(origin);
  });
});

describe('meshSession over a journal: a crash at each point of one write', () => {
  it('submitted, not stored: the write is gone and its version was never sent', async () => {
    const disk = storage();
    const c = await live(disk);
    disk.hold();
    c.write({ a: 1 });
    await tick();
    expect(c.net.envs()).toEqual([]);
    const after = await live(storage(disk.map));
    expect(after.session.unackedEnvs()).toEqual([]);
    after.write({ b: 7 });
    await tick();
    expect(after.net.envs().map((e) => [e.version, e.ops[0].path])).toEqual([
      [1, ['b']],
    ]);
  });

  it('stored, not sent: the next boot sends it after its welcome', async () => {
    const disk = storage();
    const c = await boot(disk);
    c.write({ a: 1 });
    await tick();
    const after = await live(storage(disk.map));
    expect(after.net.envs().map((e) => e.version)).toEqual([1]);
    expect(after.doc().a).toBe(1);
  });

  it('sent, acknowledgement not stored: receipts settle it and it is not sent again', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const [env] = c.net.envs();
    disk.hold();
    c.echo(env, 2);
    await tick();
    const after = await boot(storage(disk.map));
    after.session.connect();
    after.net.push(snapshot({ seq: 2, receipts: { [env.origin]: [[1, 1]] } }));
    await tick();
    expect(after.net.envs()).toEqual([]);
    expect(after.session.hasUnacked()).toBe(false);
  });

  it('acknowledged and stored: nothing pending, and the next write takes the next version', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.echo(c.net.envs()[0], 2);
    await tick();
    const after = await live(storage(disk.map));
    expect(after.session.unackedEnvs()).toEqual([]);
    after.write({ b: 1 });
    await tick();
    expect(after.net.envs().map((e) => e.version)).toEqual([2]);
  });

  it('judged and stored: listed after the reboot and never sent again', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    c.answer(c.net.envs()[0], 'schema');
    await tick();
    const after = await live(storage(disk.map));
    expect(after.net.envs()).toEqual([]);
    expect(after.session.unstored().map((u) => u.reason)).toEqual(['schema']);
  });
});

describe('meshSession over a journal: the welcome it handles', () => {
  it('records adopted first, then acked with the receipt flag for what the receipts name', async () => {
    const disk = storage();
    const c = await boot(disk);
    c.session.connect();
    c.write({ a: 1 });
    await tick();
    c.write({ b: 1 });
    await tick();
    const origin = c.journal.state().origin as string;
    c.net.push(snapshot({ receipts: { [origin]: [[1, 1]] } }));
    await tick();
    const group = disk.stored.at(-1) as JournalRecord[];
    expect(kinds(group)).toEqual(['adopted', 'acked']);
    expect(group[1]).toEqual({ k: 'acked', origin, version: 1, receipt: true });
    expect(c.net.envs().map((e) => e.version)).toEqual([2]);
  });

  it('reads the own evidence from the snapshot before replaying the pending writes', async () => {
    const disk = storage();
    const c = await boot(disk);
    c.session.connect();
    const origin = c.journal.state().origin as string;
    const registers = rootRegisters();
    registers.push({
      path: ['a'],
      siblings: [
        { kind: 'set', value: 4, writer: 'w', origin, hlc: h(2), epoch: 2 },
      ],
      water: {},
    });
    c.write({ b: 3 });
    await tick();
    c.net.push(snapshot({ registers }));
    await tick();
    const adopted = (disk.stored.at(-1) as JournalRecord[])[0];
    expect(adopted).toEqual({
      k: 'adopted',
      gen: { lineage: 'L', instance: 'g1', index: 0, replayBase: 0 },
      evidence: [{ path: ['a'], epoch: 2 }],
    });
    expect(c.doc()).toEqual({ a: 4, b: 3 });
  });

  it('a delta or up-to-date welcome records adopted without evidence', async () => {
    const disk = storage();
    const c = await live(disk);
    c.net.drop();
    c.session.connect();
    expect(c.net.hellos().at(-1)).toMatchObject({ instance: 'g1', seq: 1 });
    c.net.push(upToDate(1));
    await tick();
    expect(disk.stored.at(-1)).toEqual([
      {
        k: 'adopted',
        gen: { lineage: 'L', instance: 'g1', index: 0, replayBase: 0 },
      },
    ]);
  });

  it('drops an envelope that arrives on a connection before its welcome', async () => {
    const disk = storage();
    const c = await boot(disk);
    c.session.connect();
    c.net.push({
      t: 'env',
      room: 'r',
      env: {
        proto: 7,
        instance: 'g1',
        origin: 'peer',
        writer: 'p',
        version: 1,
        hlc: h(5),
        policyVersion: 0,
        ops: [{ kind: 'set', path: ['a'], next: 8, cites: [], epoch: 0 }],
        seq: 1,
      },
    } as ServerMsg);
    await tick();
    expect(c.doc()).toEqual({ a: 0, b: 0 });
    expect(c.session.lastSeq()).toBe(0);
    c.net.push(snapshot());
    await tick();
    expect(c.doc()).toEqual({ a: 0, b: 0 });
    expect(c.session.lastSeq()).toBe(1);
  });

  it('the hello carries a request id per connection and names no state on a first boot', async () => {
    const disk = storage();
    const c = await boot(disk);
    c.session.connect();
    expect(c.net.hellos()).toEqual([
      expect.objectContaining({ t: 'hello', rid: 1 }),
    ]);
    expect(c.net.hellos()[0]).not.toHaveProperty('instance');
    expect(c.net.hellos()[0]).not.toHaveProperty('seq');
  });
});

describe('meshSession over a journal: writes emitted and never recorded', () => {
  it('a group whose function throws after it wrote: acked(), hasUnacked() and whenAcked() read one fact', async () => {
    const disk = storage();
    const c = await live(disk);
    expect(c.session.acked()).toBe(true);
    expect(() =>
      c.session.recordTogether(() => {
        c.write({ a: 7 });
        throw new Error('boom');
      }),
    ).toThrow('boom');
    await tick();
    expect(c.doc().a).toBe(7);
    expect(c.net.envs()).toEqual([]);
    const w = watch(c.session.whenAcked());
    await tick();
    expect({
      unacked: c.session.hasUnacked(),
      acked: c.session.acked(),
      waiter: w.state,
    }).toEqual({ unacked: true, acked: false, waiter: 'pending' });
    c.session.close();
    await tick();
    expect(w).toEqual({ state: 'rejected', reason: 'closed' });
    expect(c.session.acked()).toBe(false);
  });

  it('a re-author that throws after it wrote: the write counts as never saved, also once the conflict is discarded', async () => {
    const disk = storage();
    const c = await live(disk, { reauthorThrows: true });
    c.write({ a: 1 });
    await tick();
    c.answer(c.net.envs()[0], 'citation');
    await tick();
    expect(c.session.hasUnacked()).toBe(false);
    expect(() => c.session.conflicts()[0].reauthor()).toThrow('shell');
    await tick();
    expect(c.session.hasUnacked()).toBe(true);
    expect(c.session.conflicts()).toHaveLength(1);
    c.session.conflicts()[0].discard();
    await tick();
    expect(c.session.conflicts()).toEqual([]);
    const w = watch(c.session.whenAcked());
    await tick();
    expect({
      unacked: c.session.hasUnacked(),
      acked: c.session.acked(),
      waiter: w.state,
    }).toEqual({ unacked: true, acked: false, waiter: 'pending' });
    expect(c.net.envs()).toHaveLength(1);
  });
});

describe('meshSession over a journal: a refusal answers once its verdict is stored', () => {
  const otherRoom = (rid: number | undefined): ServerMsg =>
    ({ ...snapshot(), lineage: 'M', instance: 'm0', rid }) as ServerMsg;

  it('a write whose own record is not stored, judged by a new room: the waiter waits for the verdict to land, then rejects', async () => {
    const disk = storage();
    const c = await live(disk);
    disk.hold();
    c.write({ a: 1 });
    await tick();
    const w = watch(c.session.whenAcked());
    c.net.drop();
    c.session.connect();
    c.net.push(otherRoom(c.net.hellos().at(-1)?.rid));
    await tick();
    expect(c.journal.state().entries.map((e) => e.verdict)).toEqual([
      'discarded',
    ]);
    expect(w.state).toBe('pending');
    disk.flow();
    await tick();
    expect(w).toEqual({ state: 'rejected', reason: 'refused: generation' });
  });

  it('a write whose own record is stored and whose verdict is not: the waiter waits for the verdict to land, then rejects', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const w = watch(c.session.whenAcked());
    disk.hold();
    c.net.drop();
    c.session.connect();
    c.net.push(otherRoom(c.net.hellos().at(-1)?.rid));
    await tick();
    expect(w.state).toBe('pending');
    disk.flow();
    await tick();
    expect(w).toEqual({ state: 'rejected', reason: 'refused: generation' });
  });

  it('a conflict verdict shows nothing and rejects nothing until it is stored', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const w = watch(c.session.whenAcked());
    disk.hold();
    c.answer(c.net.envs()[0], 'citation', 2);
    await tick();
    expect(c.session.conflicts()).toEqual([]);
    expect(w.state).toBe('pending');
    expect(c.session.acked()).toBe(false);
    disk.flow();
    await tick();
    expect(c.session.conflicts().map((x) => x.cause)).toEqual(['citation']);
    expect(w).toEqual({ state: 'rejected', reason: 'conflict: citation' });
  });

  it('a write and the install that judges it land in one batch: the waiter rejects, it does not resolve', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const w = watch(c.session.whenAcked());
    disk.hold();
    c.write({ b: 1 });
    c.net.drop();
    c.session.connect();
    c.net.push(otherRoom(c.net.hellos().at(-1)?.rid));
    await tick();
    expect(disk.held).toHaveLength(1);
    expect(kinds(disk.held[0].records)).toEqual([
      'write',
      'adopted',
      'judged',
      'judged',
    ]);
    expect(w.state).toBe('pending');
    disk.flow();
    await tick();
    expect(w).toEqual({ state: 'rejected', reason: 'refused: generation' });
  });

  it('a verdict and a new write land in one batch: the waiter rejects at the verdict', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const [env] = c.net.envs();
    const w = watch(c.session.whenAcked());
    disk.hold();
    c.answer(env, 'order', 5);
    c.write({ b: 1 });
    await tick();
    expect(disk.held).toHaveLength(1);
    expect(kinds(disk.held[0].records)).toEqual(['judged', 'write']);
    expect(w.state).toBe('pending');
    disk.flow();
    await tick();
    expect(w).toEqual({ state: 'rejected', reason: 'refused: order' });
  });
});

describe('meshSession over a journal: the ending, the clear and the gates', () => {
  const boom = new Error('boom');
  const eject = {
    t: 'eject',
    room: 'r',
    writer: 'w',
    reason: 'kicked',
  } as ServerMsg;
  const answered = (c: Client): ServerMsg =>
    ({ ...snapshot(), rid: c.net.hellos().at(-1)?.rid }) as ServerMsg;

  for (const how of ['close', 'eject'] as const)
    it(`the terminal hook comes first at a ${how}: before the unsubscriptions, the transport close and every other hook`, async () => {
      const log: string[] = [];
      const c = await live(storage(), {
        tap: (call) => log.push(call),
        hooks: {
          onTerminal: () => log.push('terminal'),
          onPeers: () => log.push('peers'),
          onMembers: () => log.push('members'),
          onStatus: (s) => log.push(`status:${s}`),
          onConflicts: () => log.push('conflicts'),
        },
      });
      log.length = 0;
      if (how === 'close') c.session.close();
      else c.net.push(eject);
      expect(log[0]).toBe('terminal');
      expect(log).toEqual(
        expect.arrayContaining(['unlisten', 'close', 'peers', 'members']),
      );
      expect(log.at(-1)).toMatch(/^status:(closed|ejected)$/);
    });

  it('a refused append ends the session ejected with reason moved, and its waiters reject moved', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const w = watch(c.session.whenAcked());
    disk.hold();
    c.write({ b: 1 });
    await tick();
    disk.refuseNext();
    await tick();
    expect(c.statuses.at(-1)).toBe('ejected:moved');
    expect(w).toEqual({ state: 'rejected', reason: 'moved' });
    expect(c.session.acked()).toBe(false);
  });

  it('a journal at the end of its sequence numbers ends the session ejected with reason exhausted', async () => {
    const top = Number.MAX_SAFE_INTEGER;
    const map = new Map<string, JournalEntry>([
      [
        'k:log',
        {
          rank: top - 1,
          value: { v: 2, batches: [{ seq: top - 1, inst: 'x', clear: true }] },
        },
      ],
    ]);
    const c = await live(storage(map));
    expect(c.statuses.at(-1)).toBe('ejected:exhausted');
  });

  it('a clear tells nothing at its call: nothing more is sent or recorded, acked() is false, waiters reject cleared; it ends closed:cleared once the wipe is stored', async () => {
    const disk = storage();
    const c = await live(disk);
    c.write({ a: 1 });
    await tick();
    const w = watch(c.session.whenAcked());
    disk.hold();
    c.write({ b: 1 });
    await tick();
    const told = [c.statuses.length, c.changes()];
    const sent = c.net.sent.length;
    const wipe = c.session.clear();
    const settled = watch(wipe);
    expect(c.session.clear()).toBe(wipe);
    expect(c.journal.clear()).toBe(wipe);
    expect(c.session.acked()).toBe(false);
    expect(c.session.hasUnacked()).toBe(false);
    await tick();
    expect(w).toEqual({ state: 'rejected', reason: 'cleared' });
    await expect(c.session.whenAcked()).rejects.toThrow('cleared');
    c.write({ a: 2 });
    await tick();
    disk.landNext();
    await tick();
    expect([c.statuses.length, c.changes()]).toEqual(told);
    expect(c.net.sent).toHaveLength(sent);
    expect(settled.state).toBe('pending');
    disk.landNext();
    await tick();
    expect(settled.state).toBe('resolved');
    expect(c.statuses.slice(told[0])).toEqual(['closed:cleared']);
    expect(kinds(disk.records()).filter((k) => k === 'write')).toHaveLength(2);
    expect(c.net.sent).toHaveLength(sent);
  });

  for (const [what, msg, status] of [
    ['an eject', eject, 'ejected:kicked'],
    [
      'an outdated ending',
      { t: 'reject', room: 'r', reason: 'schema' },
      'ejected:schema',
    ],
  ] as const)
    it(`${what} while clearing ends the session with its own reason`, async () => {
      const disk = storage();
      const c = await live(disk);
      disk.hold();
      const wipe = watch(c.session.clear());
      c.net.push(msg as ServerMsg);
      expect(c.statuses.at(-1)).toBe(status);
      const told = c.statuses.length;
      await tick();
      disk.landNext();
      await tick();
      expect(wipe.state).toBe('resolved');
      expect(c.statuses).toHaveLength(told);
      await expect(c.session.whenAcked()).rejects.toThrow();
    });

  it('while clearing nothing goes out and nothing reads as acknowledged, with nothing outstanding too', async () => {
    const disk = storage();
    const c = await live(disk);
    expect(c.session.acked()).toBe(true);
    disk.hold();
    const sent = c.net.sent.length;
    void c.session.clear();
    expect(c.session.acked()).toBe(false);
    c.session.setPresence({ x: 1 });
    c.session.sendDirect('peer', { y: 1 });
    c.session.sendSignal({
      t: 'signal',
      room: 'r',
      to: 'peer',
      data: {},
    } as never);
    c.session.declareReady(true);
    expect(c.net.sent).toHaveLength(sent);
  });

  it('a refused wipe ends the session ejected moved, and the clear rejects moved', async () => {
    const disk = storage();
    const c = await live(disk);
    disk.hold();
    const wipe = watch(c.session.clear());
    await tick();
    disk.refuseNext();
    await tick();
    expect(wipe).toEqual({ state: 'rejected', reason: 'moved' });
    expect(c.statuses.at(-1)).toBe('ejected:moved');
  });

  it('a lost connection after a hook closed the session does nothing: no status, no timer', async () => {
    let me: Client | undefined;
    let arm = false;
    const c = await live(storage(), {
      hooks: {
        onMembers: () => {
          if (arm) me?.session.close();
        },
      },
    });
    me = c;
    arm = true;
    const set = c.timersSet();
    c.net.drop();
    expect(c.statuses.at(-1)).toBe('closed');
    expect([c.timersSet(), c.timers()]).toEqual([set, 0]);
  });

  it('a timer set before the ending is cleared by it', async () => {
    const c = await live(storage());
    c.net.drop();
    expect(c.timers()).toBe(1);
    c.session.close();
    expect(c.timers()).toBe(0);
    const d = await boot(storage());
    d.session.connect();
    expect(d.timers()).toBe(1);
    d.net.push(eject);
    expect(d.timers()).toBe(0);
  });

  it('a transport factory that throws is reported and treated as a lost connection', async () => {
    const errors: unknown[] = [];
    let throwing = true;
    const c = await boot(storage(), {
      tap: (call) => {
        if (call === 'factory' && throwing) throw boom;
      },
      hooks: { onCallbackError: (e) => errors.push(e) },
    });
    expect(() => c.session.connect()).not.toThrow();
    expect(errors).toEqual([boom]);
    expect(c.statuses.at(-1)).toBe('reconnecting');
    expect(c.timers()).toBe(1);
    throwing = false;
    c.fire();
    c.net.push(answered(c));
    expect(c.statuses.at(-1)).toBe('live');
  });

  it('a send that throws is reported and treated as a lost connection', async () => {
    const errors: unknown[] = [];
    let throwOn: ClientMsg['t'] | null = 'hello';
    const c = await boot(storage(), {
      tap: (call, frame) => {
        if (call === 'send' && frame?.t === throwOn) {
          throwOn = null;
          throw boom;
        }
      },
      hooks: { onCallbackError: (e) => errors.push(e) },
    });
    expect(() => c.session.connect()).not.toThrow();
    expect(errors).toEqual([boom]);
    expect(c.statuses.at(-1)).toBe('reconnecting');
    expect(c.net.listening()).toBe(0);
    c.fire();
    c.net.push(answered(c));
    await tick();
    expect(c.statuses.at(-1)).toBe('live');
    throwOn = 'env';
    c.write({ a: 1 });
    await tick();
    expect(errors).toEqual([boom, boom]);
    expect(c.statuses.at(-1)).toBe('reconnecting');
    expect(c.timers()).toBe(1);
    c.fire();
    c.net.push(answered(c));
    await tick();
    expect(c.net.envs().map((e) => e.version)).toEqual([1]);
  });

  for (const act of ['close', 'clear'] as const)
    it(`a ${act} between the store's answer to a group and the session's continuation: no send, no record, no status after it`, async () => {
      const disk = storage();
      let me: Client | undefined;
      let arm = false;
      const c = await live(disk, {
        atSettle: () => {
          if (!arm || !me) return;
          arm = false;
          if (act === 'close') me.session.close();
          else void me.session.clear().catch(() => undefined);
        },
      });
      me = c;
      const told = c.statuses.length;
      arm = true;
      c.write({ a: 1 });
      await tick();
      await tick();
      c.write({ b: 1 });
      await tick();
      expect(c.net.envs()).toEqual([]);
      expect(kinds(disk.records()).filter((k) => k === 'write')).toHaveLength(
        1,
      );
      expect(c.statuses.slice(told)).toEqual([
        act === 'close' ? 'closed' : 'closed:cleared',
      ]);
    });

  for (const kind of ['close', 'eject', 'moved', 'storage'] as const)
    it(`storing reads zero in the first notifications of a ${kind} ending that rejects several groups`, async () => {
      const disk = storage();
      const seen: number[] = [];
      let me: Client | undefined;
      const c = await live(disk, {
        hooks: {
          onTerminal: () => {
            // a storage ending is the journal's own: read before the shell closes it, as its ending does
            const before = me?.journal.storing() ?? -1;
            me?.journal.close();
            const own = kind === 'moved' || kind === 'storage';
            seen.push(own ? before : (me?.journal.storing() ?? -1));
          },
          onStatus: (s) => {
            if (s === 'closed' || s === 'ejected')
              seen.push(me?.journal.storing() ?? -1);
          },
        },
      });
      me = c;
      disk.hold();
      c.write({ a: 1 });
      await tick();
      c.write({ b: 1 });
      c.write({ c: 1 } as Partial<Doc>);
      expect(c.journal.storing()).toBe(3);
      if (kind === 'close') c.session.close();
      else if (kind === 'eject') c.net.push(eject);
      else if (kind === 'moved') disk.refuseNext();
      else disk.failNext('disk full');
      await tick();
      expect(seen).toEqual([0, 0]);
    });

  type Site = 'status' | 'send' | 'factory' | 'inbound';
  for (const site of ['status', 'send', 'factory', 'inbound'] as Site[])
    for (const act of ['close', 'clear'] as const)
      it(`a ${act} from the ${site} callback: no later record, send, timer or subscription`, async () => {
        const disk = storage();
        let me: Client | undefined;
        let arm = false;
        let at: number[] | undefined;
        const heard: string[] = [];
        let afterAct = -1;
        const fire = (here: Site) => {
          if (!arm || here !== site || !me) return;
          arm = false;
          // a frame being sent is not a later send
          const sending = here === 'send' ? 1 : 0;
          at = [
            me.journal.submitted(),
            me.net.sent.length + sending,
            me.timersSet(),
          ];
          if (act === 'close') me.session.close();
          else void me.session.clear().catch(() => undefined);
          afterAct = heard.length;
        };
        const hear = (name: string) => (): void => {
          heard.push(name);
        };
        const c = await boot(disk, {
          tap: (call, frame) => {
            if (call === 'factory') fire('factory');
            if (call === 'send' && frame?.t === 'hello') fire('send');
          },
          hooks: {
            onStatus: (s) => {
              heard.push(`status:${s}`);
              if (s === 'live') fire('status');
            },
            onPeers: () => {
              heard.push('peers');
              fire('inbound');
            },
            onTerminal: hear('terminal'),
            onMembers: hear('members'),
            onOrigin: hear('origin'),
            onSynced: hear('synced'),
            onResync: hear('resync'),
            onGeneration: hear('generation'),
            onMessage: hear('message'),
            onConflicts: hear('conflicts'),
            onDisconnect: hear('disconnect'),
          },
        });
        me = c;
        arm = true;
        c.session.connect();
        if (c.net.hellos().length) c.net.push(answered(c));
        await tick();
        c.write({ a: 1 });
        await tick();
        await tick();
        expect(at).toBeDefined();
        expect([
          c.journal.submitted(),
          c.net.sent.length,
          c.timersSet(),
        ]).toEqual(at);
        expect([c.net.listening(), c.timers()]).toEqual([0, 0]);
        expect(c.statuses.at(-1)).toBe(
          act === 'close' ? 'closed' : 'closed:cleared',
        );
        // after the act only the ending tells anything, and it begins with its terminal hook
        const later = heard.slice(afterAct);
        expect(later.length === 0 || later[0] === 'terminal').toBe(true);
        if (act === 'clear') expect(later[0]).toBe('terminal');
      });
});
