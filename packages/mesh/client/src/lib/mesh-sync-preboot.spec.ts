import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  type ClientMsg,
  type Relay,
} from '@mmstack/mesh-protocol';
import {
  storeJournalPort,
  createJournal,
  store,
  type AsyncStore,
  type JournalStore,
  type MergePolicyEntry,
  type OpEnvelope,
  type WritableSignalStore,
} from '@mmstack/primitives/core';
import { meshSync, type MeshSyncOptions, type MeshSyncRef } from './mesh-sync';
import { pendingEnvelopes } from './session-journal';
import { SESSION_JOURNAL_OPTIONS } from './session-journal-handle';
import { installFakeLocks } from './testing/fake-locks';
import { directTransport, type MeshTransportFactory } from './transport';
import { kvJournalStore } from './testing/journal-kv';

type Doc = Record<string, unknown>;
const initial = (): Doc => ({
  title: 'init',
  v: 0,
  tags: ['a', 'b'],
  meta: { n: 1 },
  p: { x: 0 },
  gone: 'here',
});

type Tab = { s: WritableSignalStore<Doc>; mesh: MeshSyncRef<Doc> };
type Over = Partial<MeshSyncOptions>;

function tab(
  writer: string,
  transport: MeshTransportFactory,
  over?: Over,
): Tab {
  return TestBed.runInInjectionContext(() => {
    const s = store<Doc>(initial()) as WritableSignalStore<Doc>;
    const mesh = meshSync(s, { room: 'm', writer, transport, ...over });
    return { s, mesh };
  });
}

const live = (relay: Relay, writer: string, over?: Over) =>
  tab(writer, directTransport(relay, { writer }), over);

const silent: MeshTransportFactory = () => ({
  send: () => undefined,
  onMessage: () => () => undefined,
  onClose: () => () => undefined,
  close: () => undefined,
});

/** A direct transport that keeps every envelope it sends. */
function recording(relay: Relay, writer: string) {
  const sent: OpEnvelope[] = [];
  const factory: MeshTransportFactory = () => {
    const inner = directTransport(relay, { writer })();
    return {
      ...inner,
      send: (msg: ClientMsg) => {
        if (msg.t === 'env') sent.push(msg.env);
        inner.send(msg);
      },
    };
  };
  return { factory, sent };
}

/** A slot store whose reads wait for `open()`: the held boot lasts until then. */
function gatedDisk(backing: Map<string, unknown>) {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const kv: AsyncStore = {
    get: async (k) => {
      await gate;
      return backing.get(k);
    },
    set: (k, v) => void backing.set(k, v),
    del: (k) => void backing.delete(k),
  };
  return { disk: kvJournalStore(kv), kv, open };
}

const plainDisk = (backing: Map<string, unknown>): JournalStore =>
  kvJournalStore({
    get: (k) => backing.get(k),
    set: (k, v) => void backing.set(k, v),
    del: (k) => void backing.delete(k),
  });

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

/** The pending writes of the journal stored under `k`, read by a fresh load of a copy. */
async function storedPending(
  backing: Map<string, unknown>,
): Promise<OpEnvelope[]> {
  const j = createJournal(
    storeJournalPort(plainDisk(new Map(structuredClone([...backing]))), 'k'),
    SESSION_JOURNAL_OPTIONS,
  );
  await j.load();
  return pendingEnvelopes(j.durable());
}

const outcomeOf = (p: Promise<void>) => {
  const box: { value?: string } = {};
  void p.then(
    () => (box.value = 'resolved'),
    (e: Error) => (box.value = `rejected:${e.message}`),
  );
  return box;
};

/** Leaves an offline tail in `backing` under writer `wa`, as a tab that never reached the room. */
async function offlineTail(
  backing: Map<string, unknown>,
  write: (d: Doc) => Doc,
  over?: Over,
): Promise<string> {
  const t = tab('wa', silent, {
    ...over,
    outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
  });
  await settle();
  t.s.update(write);
  TestBed.tick();
  await settle();
  t.mesh.close();
  await settle();
  const envs = await storedPending(backing);
  expect(envs.length).toBeGreaterThan(0);
  return envs[0].origin;
}

/** Boots `wa` on a gated slot, runs `held` during the hold, then opens the slot. */
async function heldBoot(
  relay: Relay,
  backing: Map<string, unknown>,
  held: (d: Doc) => Doc,
  over?: Over,
  transport: MeshTransportFactory = directTransport(relay, { writer: 'wa' }),
): Promise<Tab> {
  const { disk, open } = gatedDisk(backing);
  const t = tab('wa', transport, {
    ...over,
    outbox: { key: 'k', store: disk, crossTab: 'off' },
  });
  await settle();
  expect(t.mesh.status()).toBe('connecting');
  t.s.update(held);
  TestBed.tick();
  open();
  await settle();
  expect(t.mesh.status()).toBe('live');
  return t;
}

/** The tab, a late joiner (and so the room's registers) and any other member agree. */
async function agreeing(
  relay: Relay,
  t: Tab,
  others: readonly Tab[] = [],
  over?: Over,
): Promise<Doc> {
  await t.mesh.whenAcked();
  const late = live(relay, 'wz', over);
  await settle();
  expect(late.s()).toEqual(t.s());
  for (const o of others) expect(o.s()).toEqual(t.s());
  late.mesh.close();
  return t.s();
}

/** A room another writer seeded and wrote `title: 'room'` into. */
async function roomWithState(relay: Relay, over?: Over): Promise<Tab> {
  const other = live(relay, 'wo', over);
  await settle();
  other.s.update((d) => ({ ...d, title: 'room' }));
  TestBed.tick();
  await other.mesh.whenAcked();
  return other;
}

const maxOfV: Over = {
  policies: [
    {
      path: ['v'],
      merge: (_a, mine, theirs) => Math.max(mine as number, theirs as number),
    } satisfies MergePolicyEntry,
  ],
};

describe('meshSync held boot: the held write is the user write, concurrent with the restored tail', () => {
  let fake: ReturnType<typeof installFakeLocks> | undefined;
  afterEach(() => {
    fake?.restore();
    fake = undefined;
  });

  it('a tab queued behind another writes during the lock wait; after takeover the tab, the room and a late joiner read it', async () => {
    fake = installFakeLocks();
    const relay = createRelay();
    const backing = new Map<string, unknown>();
    const first = live(relay, 'wa', {
      outbox: { key: 'k', store: plainDisk(backing) },
    });
    await settle();
    first.s.update((d) => ({ ...d, title: 'room-value' }));
    TestBed.tick();
    await settle();

    const b = (fake as NonNullable<typeof fake>).as(fake?.tab(), () =>
      live(relay, 'wb', {
        outbox: { key: 'k', store: plainDisk(backing) },
      }),
    );
    await settle();
    expect(b.mesh.status()).toBe('waiting');
    b.s.update((d) => ({ ...d, v: 7 }));
    TestBed.tick();

    first.mesh.close();
    await settle();
    expect(b.mesh.status()).toBe('live');
    const doc = await agreeing(relay, b);
    expect(doc['v']).toBe(7);
    expect(doc['title']).toBe('room-value');
    b.mesh.close();
  });

  it.each([['a fresh room'], ['a room with state']])(
    'a held write and a restored tail on different paths both land in %s',
    async (room) => {
      const relay = createRelay();
      const other =
        room === 'a fresh room' ? undefined : await roomWithState(relay);
      const backing = new Map<string, unknown>();
      await offlineTail(backing, (d) => ({ ...d, meta: { n: 9 } }));
      const t = await heldBoot(relay, backing, (d) => ({ ...d, v: 7 }));
      const doc = await agreeing(relay, t, other ? [other] : []);
      expect(doc['meta']).toEqual({ n: 9 });
      expect(doc['v']).toBe(7);
      other?.mesh.close();
      t.mesh.close();
    },
  );
});

describe('meshSync held boot: a leaf both touched folds by the merge policy', () => {
  it.each([['a fresh room'], ['a room with state']])(
    'default policy, %s: the later stamp wins, which is the held write',
    async (room) => {
      const relay = createRelay();
      const other =
        room === 'a fresh room' ? undefined : await roomWithState(relay);
      const backing = new Map<string, unknown>();
      await offlineTail(backing, (d) => ({ ...d, v: 9 }));
      const t = await heldBoot(relay, backing, (d) => ({ ...d, v: 3 }));
      expect(t.s()['v']).toBe(3);
      const doc = await agreeing(relay, t, other ? [other] : []);
      expect(doc['v']).toBe(3);
      other?.mesh.close();
      t.mesh.close();
    },
  );

  it.each([['a fresh room'], ['a room with state']])(
    "a merge policy that is not last-writer-wins, %s: the held write replaces the tail's value at that leaf, every replica shows it",
    async (room) => {
      const relay = createRelay();
      const other =
        room === 'a fresh room'
          ? undefined
          : await roomWithState(relay, maxOfV);
      const backing = new Map<string, unknown>();
      await offlineTail(backing, (d) => ({ ...d, v: 9 }), maxOfV);
      const t = await heldBoot(relay, backing, (d) => ({ ...d, v: 3 }), maxOfV);
      expect(t.s()['v']).toBe(3);
      const doc = await agreeing(relay, t, other ? [other] : [], maxOfV);
      expect(doc['v']).toBe(3);
      other?.mesh.close();
      t.mesh.close();
    },
  );

  it('the held envelope cites no dot of the restored tail, and the whole hold is one envelope', async () => {
    const relay = createRelay();
    const other = await roomWithState(relay);
    const backing = new Map<string, unknown>();
    const tailOrigin = await offlineTail(backing, (d) => ({ ...d, v: 9 }));
    const tailVersions = (await storedPending(backing)).map((e) => e.version);
    const wire = recording(relay, 'wa');
    const { disk, open } = gatedDisk(backing);
    const t = tab('wa', wire.factory, {
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    await settle();
    t.s.update((d) => ({ ...d, v: 3 }));
    TestBed.tick();
    t.s.update((d) => ({ ...d, title: 'held', v: 4 }));
    TestBed.tick();
    open();
    await settle();
    await agreeing(relay, t, [other]);

    // one journal, one origin: the hold continues the tail's versions
    expect(wire.sent.every((e) => e.origin === tailOrigin)).toBe(true);
    expect(wire.sent.some((e) => tailVersions.includes(e.version))).toBe(true);
    const fresh = wire.sent.filter((e) => !tailVersions.includes(e.version));
    expect(fresh.map((e) => e.version)).toEqual([
      Math.max(...tailVersions) + 1,
    ]);
    const cited = fresh[0].ops.flatMap((op) => op.cites.map((c) => c.origin));
    expect(cited).not.toContain(tailOrigin);
    expect(
      fresh[0].ops
        .filter((op) => op.kind === 'set')
        .map((op) => [op.path, op.kind === 'set' ? op.next : undefined]),
    ).toEqual([
      [['title'], 'held'],
      [['v'], 4],
    ]);
    other.mesh.close();
    t.mesh.close();
  });

  it.each<[string, (d: Doc) => Doc, (d: Doc) => Doc]>([
    [
      'the tail deletes the parent, the held write edits its child',
      ({ p: _p, ...rest }) => rest,
      (d) => ({ ...d, p: { ...(d['p'] as Doc), x: 7 } }),
    ],
    [
      'the tail edits the child, the held write deletes its parent',
      (d) => ({ ...d, p: { ...(d['p'] as Doc), x: 5 } }),
      ({ p: _p, ...rest }) => rest,
    ],
  ])(
    '%s: the child does not show under the deleted parent, anywhere',
    async (_l, tail, held) => {
      const relay = createRelay();
      const other = await roomWithState(relay);
      const backing = new Map<string, unknown>();
      await offlineTail(backing, tail);
      const t = await heldBoot(relay, backing, held);
      const doc = await agreeing(relay, t, [other]);
      expect(Object.hasOwn(doc, 'p')).toBe(false);
      expect(doc['title']).toBe('room');
      other.mesh.close();
      t.mesh.close();
    },
  );
});

describe('meshSync held boot: arrays travel as one unit', () => {
  it.each<[string, string[], string[], string[]]>([
    // lengths differ from the common ancestor: the positional fold keeps the winner whole
    ['both append', ['a', 'b', 't'], ['a', 'b', 'h'], ['a', 'b', 'h']],
    // the held array was made before the tail was there, so it says nothing against the tail's slot
    ['each edits its own slot', ['x', 'b'], ['a', 'y'], ['x', 'y']],
  ])('%s, in a fresh room', async (_l, tailTags, heldTags, expected) => {
    const relay = createRelay();
    const backing = new Map<string, unknown>();
    await offlineTail(backing, (d) => ({ ...d, tags: tailTags }));
    const t = await heldBoot(relay, backing, (d) => ({ ...d, tags: heldTags }));
    const doc = await agreeing(relay, t);
    expect(doc['tags']).toEqual(expected);
    t.mesh.close();
  });
});

describe('meshSync held boot: what reaches the room', () => {
  it('a held write into a room that moved on is rebased over it; room edits on other paths survive', async () => {
    const relay = createRelay();
    const other = live(relay, 'wo');
    await settle();
    other.s.update((d) => ({ ...d, title: 'room', meta: { n: 2 } }));
    TestBed.tick();
    await other.mesh.whenAcked();

    const t = await heldBoot(relay, new Map(), (d) => ({ ...d, v: 7 }));
    const doc = await agreeing(relay, t, [other]);
    expect(doc).toEqual({ ...initial(), title: 'room', meta: { n: 2 }, v: 7 });
    other.mesh.close();
    t.mesh.close();
  });

  it.each<[string, (d: Doc) => Doc, Doc]>([
    [
      'a delete',
      ({ gone: _g, ...rest }) => rest,
      (({ gone: _g, ...rest }) => rest)(initial()),
    ],
    [
      'an array edit',
      (d) => ({ ...d, tags: ['b', 'a', 'c'] }),
      { ...initial(), tags: ['b', 'a', 'c'] },
    ],
    [
      'a nested add',
      (d) => ({ ...d, meta: { ...(d['meta'] as Doc), deep: { x: 1 } } }),
      { ...initial(), meta: { n: 1, deep: { x: 1 } } },
    ],
  ])('a held %s reaches the room', async (_label, held, expected) => {
    const relay = createRelay();
    const other = await roomWithState(relay);
    const t = await heldBoot(relay, new Map(), held);
    const doc = await agreeing(relay, t, [other]);
    expect(doc).toEqual({ ...expected, title: 'room' });
    other.mesh.close();
    t.mesh.close();
  });

  it('across a generation cut: a high-version restored entry and the held write, the next version of the same origin, both replay; no conflict', async () => {
    const relay = createRelay({
      policy: { verifyCitations: true },
      compaction: { consensus: true },
    });
    // a press that a new generation does not release would cut the room forever: the frames past
    // a few are dropped, so the test ends and the count below says so
    let pressedFrames = 0;
    const capped: MeshTransportFactory = () => {
      const inner = directTransport(relay, { writer: 'wo' })();
      return {
        ...inner,
        send: (m) => {
          if (m.t === 'compact' && m.ready && ++pressedFrames > 4) return;
          inner.send(m);
        },
      };
    };
    const other = await roomWithState(relay, { transport: capped });
    const backing = new Map<string, unknown>();
    let paused = false;
    const pausable: MeshTransportFactory = () => {
      const inner = directTransport(relay, { writer: 'wa' })();
      return { ...inner, send: (m) => (paused ? undefined : inner.send(m)) };
    };
    const a = tab('wa', pausable, {
      outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
    });
    await settle();
    for (let i = 1; i <= 19; i++) {
      a.s.update((d) => ({ ...d, meta: { n: i } }));
      TestBed.tick();
    }
    await a.mesh.whenAcked();
    paused = true;
    a.s.update((d) => ({ ...d, title: 'tail' }));
    TestBed.tick();
    await settle();
    a.mesh.close();
    await settle();
    const [restored] = await storedPending(backing);
    expect(restored.version).toBeGreaterThan(10);
    const before = relay.room('m')?.instance;

    other.mesh.declareReady(true);
    await settle();
    const cutTo = relay.room('m')?.instance;
    expect(cutTo).not.toBe(before);

    const wire = recording(relay, 'wa');
    const t = await heldBoot(
      relay,
      backing,
      (d) => ({ ...d, title: 'held', v: 7 }),
      undefined,
      wire.factory,
    );
    const doc = await agreeing(relay, t, [other]);
    expect(t.mesh.conflicts()).toEqual([]);
    const replayed = wire.sent
      .filter((e) => e.instance === cutTo)
      .map((e) => [e.origin === restored.origin, e.version]);
    expect(replayed).toContainEqual([true, restored.version]);
    expect(replayed).toContainEqual([true, restored.version + 1]);
    expect(doc['title']).toBe('held');
    expect(doc['v']).toBe(7);
    expect(doc['meta']).toEqual({ n: 19 });
    // the press was for one cut: the new generation released it
    expect(pressedFrames).toBe(1);
    other.mesh.close();
    t.mesh.close();
  });
});

const setsV = (env: OpEnvelope): boolean =>
  env.ops.some((op) => op.kind === 'set' && op.path[0] === 'v');

/** Writes `v`, or is a seed whose document holds the held `v: 7`. */
const carriesV = (env: OpEnvelope): boolean =>
  setsV(env) ||
  (!!env.seed &&
    env.ops.some(
      (op) => op.kind === 'set' && (op.next as Doc | undefined)?.['v'] === 7,
    ));

/** A direct transport that counts the envelopes it sends which carry the write of `v`. */
function counting(relay: Relay, writer: string) {
  const sent = { v: 0 };
  const factory: MeshTransportFactory = () => {
    const inner = directTransport(relay, { writer })();
    return {
      ...inner,
      send: (msg) => {
        if (msg.t === 'env' && carriesV(msg.env)) sent.v++;
        inner.send(msg);
      },
    };
  };
  return { factory, sent };
}

describe('meshSync held boot: acknowledgement, durability, base and close', () => {
  let fake: ReturnType<typeof installFakeLocks> | undefined;
  afterEach(() => {
    fake?.restore();
    fake = undefined;
  });

  it('acked() is false before the load and from the held write until its echo; it is in the stored journal; whenAcked() resolves on the echo', async () => {
    let gating = false;
    const commits: (() => void)[] = [];
    const relay = createRelay({
      onCommit: () =>
        gating ? new Promise<void>((r) => commits.push(r)) : Promise.resolve(),
    });
    const other = live(relay, 'wo');
    await settle();
    other.s.update((d) => ({ ...d, title: 'room' }));
    TestBed.tick();
    await other.mesh.whenAcked();
    gating = true;

    const backing = new Map<string, unknown>();
    const { disk, open } = gatedDisk(backing);
    const t = live(relay, 'wa', {
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    await settle();
    expect(t.mesh.acked()).toBe(false);
    t.s.update((d) => ({ ...d, v: 7 }));
    TestBed.tick();
    expect(t.mesh.acked()).toBe(false);
    let outcome: string | undefined;
    void t.mesh.whenAcked().then(
      () => (outcome = 'resolved'),
      (e: Error) => (outcome = `rejected:${e.message}`),
    );
    open();
    await settle();
    expect(t.mesh.status()).toBe('live');
    expect(t.s()['v']).toBe(7);
    expect(t.mesh.acked()).toBe(false);
    expect(outcome).toBeUndefined();
    expect((await storedPending(backing)).filter(setsV)).toHaveLength(1);

    gating = false;
    for (const c of commits.splice(0)) c();
    await settle();
    expect(outcome).toBe('resolved');
    expect(t.mesh.acked()).toBe(true);
    expect(other.s()['v']).toBe(7);
    other.mesh.close();
    t.mesh.close();
  });

  it('a tab dropped right after the engine started replays the held write on the next boot, once', async () => {
    const relay = createRelay();
    const backing = new Map<string, unknown>();
    const { kv, open } = gatedDisk(backing);
    let dead = false;
    const crashing = kvJournalStore({
      get: (k) => kv.get(k),
      set: (k, v) => (dead ? undefined : kv.set(k, v)),
      del: (k) => (dead ? undefined : kv.del(k)),
    });
    const crashed = tab('wa', silent, {
      outbox: { key: 'k', store: crashing, crossTab: 'off' },
    });
    await settle();
    crashed.s.update((d) => ({ ...d, v: 7 }));
    TestBed.tick();
    open();
    await settle();
    expect((await storedPending(backing)).filter(setsV)).toHaveLength(1);
    dead = true; // the tab is gone: no teardown, no later save

    const { factory, sent } = counting(relay, 'wa');
    const next = tab('wa', factory, {
      outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
    });
    await settle();
    expect(next.s()['v']).toBe(7);
    const doc = await agreeing(relay, next);
    expect(doc['v']).toBe(7);
    expect(sent.v).toBe(1);
    next.mesh.close();
  });

  it('writes inside whenReady stay base: a room with state replaces them and nothing is sent for them', async () => {
    const relay = createRelay();
    const other = live(relay, 'wo');
    await settle();
    other.s.update((d) => ({ ...d, title: 'room' }));
    TestBed.tick();
    await other.mesh.whenAcked();

    const backing = new Map<string, unknown>();
    const t = TestBed.runInInjectionContext(() => {
      const s = store<Doc>(initial()) as WritableSignalStore<Doc>;
      const mesh = meshSync(s, {
        room: 'm',
        writer: 'wa',
        transport: directTransport(relay, { writer: 'wa' }),
        outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
        whenReady: async () => {
          await Promise.resolve();
          s.update((d) => ({ ...d, title: 'hydrated', v: 3 }));
        },
      });
      return { s, mesh };
    });
    await settle();
    expect(t.mesh.status()).toBe('live');
    expect(t.s()).toEqual({ ...initial(), title: 'room' });
    expect(t.mesh.acked()).toBe(true);
    expect(await storedPending(backing)).toEqual([]);
    expect(other.s()).toEqual(t.s());
    other.mesh.close();
    t.mesh.close();
  });

  it('closing during the hold: whenAcked() rejects closed and nothing is ever sent', async () => {
    const relay = createRelay();
    const backing = new Map<string, unknown>();
    const { disk, open } = gatedDisk(backing);
    const { factory, sent } = counting(relay, 'wa');
    const t = tab('wa', factory, {
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    await settle();
    t.s.update((d) => ({ ...d, v: 7 }));
    TestBed.tick();
    const barrier = outcomeOf(t.mesh.whenAcked());
    t.mesh.close();
    const after = outcomeOf(t.mesh.whenAcked());
    await settle();
    // answered from what the read in flight returns
    expect([barrier.value, after.value]).toEqual([undefined, undefined]);
    expect(t.mesh.acked()).toBe(false);
    open();
    await settle();
    expect([barrier.value, after.value]).toEqual([
      'rejected:closed',
      'rejected:closed',
    ]);
    expect(t.mesh.status()).toBe('closed');
    expect(sent.v).toBe(0);
    expect(relay.room('m')?.seq ?? 0).toBe(0);
    expect(await storedPending(backing)).toEqual([]);
  });

  it("an 'ephemeral' tab writing before its lock probe answers keeps the write", async () => {
    fake = installFakeLocks();
    const relay = createRelay();
    const backing = new Map<string, unknown>();
    const owner = live(relay, 'wa', {
      outbox: { key: 'k', store: plainDisk(backing) },
    });
    await settle();
    owner.s.update((d) => ({ ...d, title: 'room' }));
    TestBed.tick();
    await owner.mesh.whenAcked();

    const b = (fake as NonNullable<typeof fake>).as(fake?.tab(), () =>
      live(relay, 'wb', {
        outbox: { key: 'k', store: plainDisk(backing), crossTab: 'ephemeral' },
      }),
    );
    b.s.update((d) => ({ ...d, v: 7 }));
    TestBed.tick();
    expect(b.mesh.acked()).toBe(false);
    await settle();
    expect(b.mesh.status()).toBe('live');
    const doc = await agreeing(relay, b);
    expect(doc).toEqual({ ...initial(), title: 'room', v: 7 });
    expect(owner.s()).toEqual(doc);
    owner.mesh.close();
    b.mesh.close();
  });
});
