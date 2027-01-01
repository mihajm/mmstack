import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  pathPrefixAcl,
  type ClientMsg,
  type OpPolicy,
  type Relay,
} from '@mmstack/mesh-protocol';
import {
  storeJournalPort,
  createJournal,
  store,
  type JournalStore,
  type Journal,
  type OpEnvelope,
  type WritableSignalStore,
} from '@mmstack/primitives/core';
import { meshSync, type MeshSyncOptions, type MeshSyncRef } from './mesh-sync';
import {
  floorAt,
  heldConflicts,
  pendingEnvelopes,
  type JournalRecord,
  type JournalState,
} from './session-journal';
import {
  SESSION_JOURNAL_OPTIONS,
  sessionJournal,
} from './session-journal-handle';
import { directTransport, type MeshTransportFactory } from './transport';
import { kvJournalStore, storedRecords } from './testing/journal-kv';

type Doc = { title: string; v: number; meta: { n: number } };
const initial = (): Doc => ({ title: 'init', v: 0, meta: { n: 0 } });
type Tab = { s: WritableSignalStore<Doc>; mesh: MeshSyncRef<Doc> };
type Slot = Record<string, unknown>;
type Stored = Map<string, unknown>;

function tab(
  writer: string,
  transport: MeshTransportFactory,
  over?: Partial<MeshSyncOptions>,
): Tab {
  return TestBed.runInInjectionContext(() => {
    const s = store<Doc>(initial()) as WritableSignalStore<Doc>;
    return { s, mesh: meshSync(s, { room: 'm', writer, transport, ...over }) };
  });
}

const plainDisk = (backing: Map<string, unknown>): JournalStore =>
  kvJournalStore({
    get: (k) => backing.get(k),
    set: (k, v) => void backing.set(k, v),
    del: (k) => void backing.delete(k),
  });

function gatedDisk(backing: Map<string, unknown>) {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const disk = kvJournalStore({
    get: async (k) => {
      await gate;
      return backing.get(k);
    },
    set: (k, v) => void backing.set(k, v),
    del: (k) => void backing.delete(k),
  });
  return { disk, open };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
  await new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
}

const openStored = async (
  backing: Stored,
): Promise<Journal<JournalRecord, JournalState>> => {
  const j = createJournal(
    storeJournalPort(plainDisk(backing), 'k'),
    SESSION_JOURNAL_OPTIONS,
  );
  await j.load();
  return j;
};

/** The state of the journal stored under `k`, read by a fresh load of a copy. */
const storedState = async (backing: Stored): Promise<JournalState> =>
  (await openStored(new Map(structuredClone([...backing])))).durable();

const outcomeOf = (p: Promise<void>) => {
  const box: { value?: string } = {};
  void p.then(
    () => (box.value = 'resolved'),
    (e: Error) => (box.value = `rejected:${e.message}`),
  );
  return box;
};

/**
 * The journal a real tab leaves: it joins the room (a generation and its admission evidence),
 * lands one write, then loses its outgoing envelopes and writes plain, overridden and nested
 * edits; one more write is held as a `citation` conflict. Compacted, so its state is the snapshot.
 */
async function savedJournal(relay: Relay): Promise<Stored> {
  const seeder = tab('wo', directTransport(relay, { writer: 'wo' }));
  await settle();
  seeder.s.title.set('seeded');
  TestBed.tick();
  await seeder.mesh.whenAcked();
  seeder.mesh.close();
  const backing: Stored = new Map();
  let offline = false;
  const factory: MeshTransportFactory = () => {
    const inner = directTransport(relay, { writer: 'wa' })();
    return {
      ...inner,
      send: (msg: ClientMsg) => {
        if (!(offline && msg.t === 'env')) inner.send(msg);
      },
    };
  };
  const w = tab('wa', factory, {
    outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
  });
  await settle();
  w.s.title.set('acked');
  TestBed.tick();
  await w.mesh.whenAcked();
  offline = true;
  w.s.v.set(1);
  TestBed.tick();
  w.mesh.sync.override(() => w.s.v.set(2));
  TestBed.tick();
  w.s.meta.n.set(3);
  TestBed.tick();
  await settle();
  w.mesh.close();
  await settle();
  const j = await openStored(backing);
  const h = sessionJournal(j);
  const s = j.durable();
  const [first] = s.entries;
  // a conflict entry as the session records one: an envelope that will not land as it stands
  await h.submit([
    {
      k: 'write',
      env: { ...first.env, version: 90 },
      intent: structuredClone(first.intent as NonNullable<typeof first.intent>),
    },
  ]);
  await h.submit([
    {
      k: 'judged',
      origin: s.origin as string,
      version: 90,
      verdict: 'citation',
    },
  ]);
  await j.compact();
  return new Map(structuredClone([...backing]));
}

/** The stored snapshot's state, damaged by `fn`. */
const withState = (backing: Stored, fn: (state: Slot) => Slot): Stored => {
  const copy: Stored = new Map(structuredClone([...backing]));
  const snap = copy.get('k:snap') as { rank: number; value: Slot };
  copy.set('k:snap', {
    ...snap,
    value: { ...snap.value, state: fn(snap.value['state'] as Slot) },
  });
  return copy;
};

const tailDoc: Doc = { title: 'acked', v: 2, meta: { n: 3 } };

type Listener = (e: unknown) => void;
const proc = (
  globalThis as unknown as {
    process: {
      on(event: string, cb: Listener): void;
      off(event: string, cb: Listener): void;
    };
  }
).process;

type Booted = {
  t: Tab;
  late: Tab;
  early: { value?: string };
  barrier: { value?: string };
};

// every stamp a later one: a clean boot keeps no clock high-water, and two writes in one
// millisecond would tie
const steadyClock = (): void => {
  let now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => (now += 1));
};

/** Boots a tab of the same writer from a stored journal, with one held write, then a late joiner. */
async function bootFrom(relay: Relay, stored: Stored): Promise<Booted> {
  const backing: Stored = new Map(structuredClone([...stored]));
  const { disk, open } = gatedDisk(backing);
  const t = tab('wa', directTransport(relay, { writer: 'wa' }), {
    outbox: { key: 'k', store: disk, crossTab: 'off' },
  });
  await settle();
  t.s.title.set('held');
  TestBed.tick();
  const early = outcomeOf(t.mesh.whenAcked());
  open();
  await settle();
  const barrier = outcomeOf(t.mesh.whenAcked());
  await settle();
  await new Promise((r) => setTimeout(r, 0));
  await settle();
  const late = tab('wz', directTransport(relay, { writer: 'wz' }));
  await settle();
  return { t, late, early, barrier };
}

describe('meshSync held boot: what a stored journal may hold', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  beforeEach(() => {
    unhandled.length = 0;
    steadyClock();
    proc.on('unhandledRejection', onUnhandled);
    proc.on('uncaughtException', onUnhandled);
  });
  afterEach(() => {
    proc.off('unhandledRejection', onUnhandled);
    proc.off('uncaughtException', onUnhandled);
    vi.restoreAllMocks();
  });

  it('a journal the real writer stored restores whole: the tail and the held write land everywhere', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const relay = createRelay();
    const stored = await savedJournal(relay);
    const state = await storedState(stored);
    expect(pendingEnvelopes(state)).toHaveLength(3);
    expect(heldConflicts(state)).toHaveLength(1);
    expect(floorAt(state, ['v'])).toBe(1);
    const { t, late, barrier } = await bootFrom(relay, stored);
    expect(t.mesh.status()).toBe('live');
    expect(barrier.value).toBe('rejected:conflict: citation'); // the saved conflict is still held
    expect(late.s()).toEqual({ ...tailDoc, title: 'held' });
    expect(t.s()).toEqual(late.s());
    expect(t.mesh.health().droppedOfflineWrites).toBeUndefined();
    expect(t.mesh.conflicts()).toHaveLength(1);
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('saved outbox'),
    );
    expect(unhandled).toEqual([]);
    late.mesh.close();
    t.mesh.close();
  });

  const entry0 = (state: Slot, fn: (e: Slot) => Slot): Slot => {
    const entries = state['entries'] as Slot[];
    return { ...state, entries: [fn(entries[0]), ...entries.slice(1)] };
  };
  const env0 = (state: Slot, fn: (env: Slot) => Slot): Slot =>
    entry0(state, (e) => ({ ...e, env: fn(e['env'] as Slot) }));

  it.each<[string, (state: Slot) => Slot]>([
    ['a floors entry that is null', (st) => ({ ...st, settled: [null] })],
    ['a negative version', (st) => ({ ...st, versionHigh: -1 })],
    ['a fractional version', (st) => ({ ...st, versionHigh: 1.5 })],
    [
      'a floor epoch that is negative',
      (st) => ({ ...st, settled: [{ path: ['v'], epoch: -1 }] }),
    ],
    [
      'a floor epoch that is not finite',
      (st) => ({ ...st, settled: [{ path: ['v'], epoch: Infinity }] }),
    ],
    [
      'a floor path holding an object',
      (st) => ({ ...st, settled: [{ path: [{}], epoch: 1 }] }),
    ],
    ['a clock with no counter', (st) => ({ ...st, clockHigh: { p: 5 } })],
    [
      'a generation with no index',
      (st) => {
        const { index: _gone, ...gen } = st['gen'] as Slot;
        return { ...st, gen };
      },
    ],
    ['an entry that is null', (st) => entry0(st, () => null as never)],
    [
      'a conflict with an unknown cause',
      (st) => {
        const entries = st['entries'] as Slot[];
        return {
          ...st,
          entries: entries.map((e) =>
            e['verdict'] === 'citation' ? { ...e, verdict: 'other' } : e,
          ),
        };
      },
    ],
  ])(
    'a stored journal with %s is unreadable: a clean boot with a dev warning, the held write lands, nothing hangs',
    async (_l, damage) => {
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      const relay = createRelay();
      const { t, late, barrier } = await bootFrom(
        relay,
        withState(await savedJournal(relay), damage),
      );
      expect(t.mesh.status()).toBe('live');
      expect(barrier.value).toBe('resolved');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('saved outbox'),
      );
      expect(late.s()).toEqual({ ...initial(), title: 'held' });
      expect(t.s()).toEqual(late.s());
      expect(unhandled).toEqual([]);
      late.mesh.close();
      t.mesh.close();
    },
  );

  it.each<[string, (env: Slot) => Slot]>([
    [
      'no hlc',
      (env) => {
        const { hlc: _gone, ...rest } = env;
        return rest;
      },
    ],
    ['a fractional version', (env) => ({ ...env, version: 1.5 })],
    [
      'an op whose path holds an object',
      (env) => ({
        ...env,
        ops: (env['ops'] as Slot[]).map((op) => ({ ...op, path: [{}] })),
      }),
    ],
  ])(
    'a stored envelope with %s makes the journal unreadable: a clean boot with a dev warning, the held write lands, nothing hangs',
    async (_l, damage) => {
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      const relay = createRelay();
      const { t, late, barrier } = await bootFrom(
        relay,
        withState(await savedJournal(relay), (st) => env0(st, damage)),
      );
      expect(t.mesh.status()).toBe('live');
      expect(barrier.value).toBe('resolved');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('saved outbox'),
      );
      expect(t.mesh.health().droppedOfflineWrites).toBeUndefined();
      expect(late.s()).toEqual({ ...initial(), title: 'held' });
      expect(t.s()).toEqual(late.s());
      expect(unhandled).toEqual([]);
      late.mesh.close();
      t.mesh.close();
    },
  );

  it('a peer write at an epoch that is not whole is refused by the relay, and costs the next boot of another no outbox', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const relay = createRelay();
    const halving: MeshTransportFactory = () => {
      const inner = directTransport(relay, { writer: 'wo' })();
      return {
        ...inner,
        send: (msg: ClientMsg) =>
          inner.send(
            // the room's creating seed stays at epoch 0, as every seed is
            msg.t === 'env' && !msg.env.seed
              ? {
                  ...msg,
                  env: {
                    ...msg.env,
                    ops: msg.env.ops.map((op) => ({ ...op, epoch: 0.5 })),
                  },
                }
              : msg,
          ),
      };
    };
    const peer = tab('wo', halving);
    await settle();
    peer.s.v.set(1);
    TestBed.tick();
    await settle();

    const backing = new Map<string, unknown>();
    let offline = false;
    const cut: MeshTransportFactory = () => {
      const inner = directTransport(relay, { writer: 'wa' })();
      return {
        ...inner,
        send: (msg: ClientMsg) => {
          if (!(offline && msg.t === 'env')) inner.send(msg);
        },
      };
    };
    const a = tab('wa', cut, {
      outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
    });
    await settle();
    expect(a.s().v).toBe(0);
    offline = true;
    a.s.v.set(2);
    TestBed.tick();
    a.s.title.set('offline');
    TestBed.tick();
    await settle();
    a.mesh.close();
    await settle();
    // both offline writes are recorded (read raw: what the next boot's load will judge)
    const recorded = storedRecords(backing, 'k').filter((r) => r.k === 'write');
    expect(recorded).toHaveLength(2);

    const b = tab('wa', directTransport(relay, { writer: 'wa' }), {
      outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
    });
    await settle();
    await b.mesh.whenAcked();
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('saved outbox'),
    );
    expect(b.mesh.health().droppedOfflineWrites).toBeUndefined();
    const late = tab('wz', directTransport(relay, { writer: 'wz' }));
    await settle();
    for (const x of [b, late]) {
      expect(x.s().v).toBe(2);
      expect(x.s().title).toBe('offline');
    }
    expect(unhandled).toEqual([]);
    late.mesh.close();
    b.mesh.close();
    peer.mesh.close();
  });
});

/** The journal a writer leaves after three offline writes, v=1, title='denied', v=2, in a seeded room. */
async function offlineJournal(relay: Relay): Promise<Stored> {
  const seeder = tab('wo', directTransport(relay, { writer: 'wo' }));
  await settle();
  seeder.mesh.close();
  const backing = new Map<string, unknown>();
  let offline = false;
  const factory: MeshTransportFactory = () => {
    const inner = directTransport(relay, { writer: 'wa' })();
    return {
      ...inner,
      send: (msg: ClientMsg) => {
        if (!(offline && msg.t === 'env')) inner.send(msg);
      },
    };
  };
  const w = tab('wa', factory, {
    outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
  });
  await settle();
  offline = true;
  w.s.v.set(1);
  TestBed.tick();
  w.s.title.set('denied');
  TestBed.tick();
  w.s.v.set(2);
  TestBed.tick();
  await settle();
  w.mesh.close();
  await settle();
  return new Map(structuredClone([...backing]));
}

const writes = (env: OpEnvelope): string[] =>
  env.ops.map(
    (op) =>
      `${op.path.join('.')}=${op.kind === 'set' ? JSON.stringify(op.next) : op.kind}`,
  );

describe('meshSync boot: a saved envelope the local policy rejects', () => {
  beforeEach(() => steadyClock());
  afterEach(() => vi.restoreAllMocks());

  it.each<[string, OpPolicy, string[][], Partial<Doc>, number | undefined]>([
    [
      'rejects the title write: it alone is dropped and counted, the boot stays live, the rest restores',
      pathPrefixAcl([
        { prefix: ['v'], allow: () => true },
        { prefix: [], allow: (ctx) => ctx.writer !== 'wa' },
      ]),
      [['v=1'], ['v=2']],
      { title: 'init', v: 2 },
      1,
    ],
    [
      'allows every write: the whole tail restores',
      pathPrefixAcl([{ prefix: [], allow: () => true }]),
      [['v=1'], ['title="denied"'], ['v=2']],
      { title: 'denied', v: 2 },
      undefined,
    ],
  ])('a policy that %s', async (_l, policy, wrote, doc, dropped) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const relay = createRelay({ policy });
    const backing = await offlineJournal(relay);
    expect(pendingEnvelopes(await storedState(backing)).map(writes)).toEqual([
      ['v=1'],
      ['title="denied"'],
      ['v=2'],
    ]);
    // the records of each batch this boot stores
    const saves: JournalRecord[][] = [];
    const disk = kvJournalStore({
      get: (k) => backing.get(k),
      set: (k, v) => {
        // a claim of the log holds the tail; the batch it adds is the last one
        if (k === 'k:log') {
          const { batches } = (
            v as { value: { batches: { records?: JournalRecord[] }[] } }
          ).value;
          saves.push(batches[batches.length - 1].records ?? []);
        }
        backing.set(k, v);
      },
      del: (k) => void backing.delete(k),
    });
    const sent: OpEnvelope[] = [];
    const factory: MeshTransportFactory = () => {
      const inner = directTransport(relay, { writer: 'wa' })();
      return {
        ...inner,
        send: (msg: ClientMsg) => {
          if (msg.t === 'env') sent.push(msg.env);
          inner.send(msg);
        },
      };
    };
    const t = tab('wa', factory, {
      policy,
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    await settle();
    await new Promise((r) => setTimeout(r, 0));
    await settle();

    expect(t.mesh.status()).toBe('live');
    expect(t.mesh.health().droppedOfflineWrites).toBe(dropped);
    expect(
      warn.mock.calls.some((c) =>
        String(c[0]).includes('rejected by the room policy'),
      ),
    ).toBe(dropped !== undefined);
    expect(sent.map(writes)).toEqual(wrote);
    // the boot's verdicts are one group, stored before anything is sent
    const judged = saves.flatMap((g) =>
      g.flatMap((r) => (r.k === 'judged' ? [`${r.verdict}:${r.version}`] : [])),
    );
    expect(judged).toEqual(dropped ? ['incompatible:2'] : []);
    expect(
      t.mesh.unstored().map((u) => u.env.ops.map((op) => op.path.join('.'))),
    ).toEqual(dropped ? [['title']] : []);
    await t.mesh.whenAcked();
    expect(t.s()).toEqual({ ...initial(), ...doc });
    const late = tab('wz', directTransport(relay, { writer: 'wz' }));
    await settle();
    expect(late.s()).toEqual(t.s());
    late.mesh.close();
    t.mesh.close();
    await settle();
    expect(pendingEnvelopes(await storedState(backing))).toEqual([]);
  });
});

const mulberry32 = (seed: number): (() => number) => {
  let a = (seed + 0x9e3779b9) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
};

type Holder = Record<string | number, unknown>;
type Spot = { holder: Holder; key: string | number; at: string };

function spots(value: unknown, at = '', out: Spot[] = []): Spot[] {
  if (typeof value !== 'object' || value === null) return out;
  const holder = value as Holder;
  const keys: (string | number)[] = Array.isArray(value)
    ? value.map((_v, i) => i)
    : Object.keys(value);
  for (const key of keys) {
    const here = at ? `${at}.${key}` : String(key);
    out.push({ holder, key, at: here });
    spots(holder[key], here, out);
  }
  return out;
}

const damages = ['drop', 'null', 'swap', 'negative', 'fraction'] as const;

function swapped(v: unknown): unknown {
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return v.length;
  if (typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return {};
  if (v === null) return 0;
  return [];
}

function damage(spot: Spot, kind: (typeof damages)[number]): string {
  const { holder, key, at } = spot;
  const v = holder[key];
  if (kind === 'drop') {
    if (Array.isArray(holder)) holder.splice(key as number, 1);
    else delete holder[key];
    return `drop ${at}`;
  }
  if (kind === 'negative' && typeof v === 'number') {
    holder[key] = -v - 1;
    return `negate ${at}`;
  }
  if (kind === 'fraction' && typeof v === 'number') {
    holder[key] = v + 0.5;
    return `fraction ${at}`;
  }
  if (kind === 'swap') {
    holder[key] = swapped(v);
    return `swap ${at}`;
  }
  holder[key] = null;
  return `null ${at}`;
}

describe('meshSync held boot: a stored journal damaged at random', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  beforeEach(() => {
    steadyClock();
    proc.on('unhandledRejection', onUnhandled);
    proc.on('uncaughtException', onUnhandled);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    proc.off('unhandledRejection', onUnhandled);
    proc.off('uncaughtException', onUnhandled);
    vi.restoreAllMocks();
  });

  it('boots live, settles whenAcked() and converges with a late joiner, for 200 seeds', async () => {
    const seen = { whole: 0, dropped: 0, clean: 0 };
    for (let seed = 1; seed <= 200; seed++) {
      unhandled.length = 0;
      const warn = vi.mocked(console.warn);
      warn.mockClear();
      const rnd = mulberry32(seed);
      const relay = createRelay();
      const stored = await savedJournal(relay);
      const slot: Slot = Object.fromEntries(stored);
      const done: string[] = [];
      const count = 1 + Math.floor(rnd() * 3);
      for (let i = 0; i < count; i++) {
        const all = spots(slot);
        if (!all.length) break;
        const spot = all[Math.floor(rnd() * all.length)];
        done.push(damage(spot, damages[Math.floor(rnd() * damages.length)]));
      }
      const why = `seed ${seed} (${done.join(', ')})`;
      let booted: Booted | undefined;
      try {
        booted = await bootFrom(relay, new Map(Object.entries(slot)));
      } catch (e) {
        throw new Error(`${why}: the boot threw ${String(e)}`);
      }
      const { t, late, early, barrier } = booted;
      expect(t.mesh.status(), why).toBe('live');
      expect(early.value, why).toBeDefined();
      expect(barrier.value, why).toBeDefined();
      expect(t.s(), why).toEqual(late.s());
      expect(unhandled, why).toEqual([]);
      const warned = warn.mock.calls.some((c) =>
        String(c[0]).includes('saved outbox'),
      );
      if (warned) seen.clean++;
      else if (t.mesh.health().droppedOfflineWrites) seen.dropped++;
      else seen.whole++;
      late.mesh.close();
      t.mesh.close();
    }
    // the damage reaches both branches: a journal refused whole, a journal kept; a damaged envelope
    // makes its record unreadable, so no damage drops one envelope alone
    expect(seen.clean).toBeGreaterThan(20);
    expect(seen.dropped).toBe(0);
    expect(seen.whole).toBeGreaterThan(0);
  }, 120_000);
});
