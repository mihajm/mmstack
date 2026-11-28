import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  type ClientMsg,
  type Relay,
} from '@mmstack/mesh-protocol';
import {
  storeJournalPort,
  createJournal,
  OP_PROTO_VERSION,
  store,
  type JournalStore,
  type OpEnvelope,
} from '@mmstack/primitives/core';
import { meshSync, type MeshSyncOptions } from './mesh-sync';
import type { JournalRecord } from './session-journal';
import { SESSION_JOURNAL_OPTIONS } from './session-journal-handle';
import { installFakeLocks, LOCK } from './testing/fake-locks';
import { directTransport, type MeshTransportFactory } from './transport';
import { kvJournalStore, plantBatch } from './testing/journal-kv';

type State = { title: string; v: number };
const initial = (): State => ({ title: 'init', v: 0 });

function peer(relay: Relay, writer: string, over?: Partial<MeshSyncOptions>) {
  return TestBed.runInInjectionContext(() => {
    const s = store<State>(initial());
    const mesh = meshSync(s, {
      room: 'm',
      writer,
      transport: directTransport(relay, { writer }),
      ...over,
    });
    return { s, mesh };
  });
}

function spyStore() {
  const backing = new Map<string, unknown>();
  const sets: unknown[] = [];
  const disk = kvJournalStore({
    get: (k) => backing.get(k),
    set: (k, v) => {
      sets.push(v);
      backing.set(k, v);
    },
    del: (k) => void backing.delete(k),
  });
  return { disk, backing, sets };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 16; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
  // the boot loads a journal first: let the store's reads and writes come back
  await new Promise<void>((r) => setTimeout(r, 0));
  for (let i = 0; i < 16; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
}

const plainDisk = (backing: Map<string, unknown>): JournalStore =>
  kvJournalStore({
    get: (k) => backing.get(k),
    set: (k, v) => void backing.set(k, v),
    del: (k) => void backing.delete(k),
  });

/** The journal a real tab leaves under `k` after one acked write, and its origin. */
async function savedJournal(
  relay: Relay,
): Promise<{ backing: Map<string, unknown>; origin: string }> {
  const backing = new Map<string, unknown>();
  const w = peer(relay, 'wa', {
    outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
  });
  await settle();
  w.s.title.set('acked');
  TestBed.tick();
  await w.mesh.whenAcked();
  w.mesh.close();
  await settle();
  return { backing, origin: w.mesh.origin() as string };
}

/** Appends `groups` to the journal stored in `backing`, as a tab that crashed after writing them would. */
async function append(
  backing: Map<string, unknown>,
  groups: (origin: string) => JournalRecord[][],
): Promise<void> {
  // through the journal itself, which checks a record only when it is read back: a damaged record can be planted
  const journal = createJournal(
    storeJournalPort(plainDisk(backing), 'k'),
    SESSION_JOURNAL_OPTIONS,
  );
  const { state } = await journal.load();
  for (const g of groups(state.origin as string)) await journal.record(g);
}

function sendingPeer(relay: Relay, over?: Partial<MeshSyncOptions>) {
  const sent: OpEnvelope[] = [];
  const transport: MeshTransportFactory = () => {
    const inner = directTransport(relay, { writer: 'wa' })();
    return {
      ...inner,
      send: (msg: ClientMsg) => {
        if (msg.t === 'env') sent.push(msg.env);
        inner.send(msg);
      },
    };
  };
  return { ...peer(relay, 'wa', { transport, ...over }), sent };
}

const env = (over: Partial<OpEnvelope> = {}, op: object = {}): OpEnvelope =>
  ({
    proto: OP_PROTO_VERSION,
    instance: '',
    origin: 'A',
    writer: 'wa',
    version: 1,
    hlc: { p: Date.now(), l: 0 },
    policyVersion: 0,
    ops: [
      {
        kind: 'set',
        path: ['title'],
        next: 'offline',
        prev: 'init',
        cites: [],
        epoch: 0,
        ...op,
      },
    ],
    ...over,
  }) as OpEnvelope;

function withLocks(request: (...args: unknown[]) => Promise<unknown>) {
  const nav = globalThis.navigator as unknown as { locks?: unknown };
  const prev = Object.getOwnPropertyDescriptor(nav, 'locks');
  Object.defineProperty(nav, 'locks', {
    value: { request },
    configurable: true,
  });
  return () => {
    if (prev) Object.defineProperty(nav, 'locks', prev);
    else delete nav.locks;
  };
}

describe('meshSync durable outbox: what a stored outbox restores', () => {
  it('a journal whose only trace of a future clock is a settled write moves the next mint past it', async () => {
    const relay = createRelay();
    const { backing } = await savedJournal(relay);
    const future = { p: Date.now() + 60_000, l: 0 };
    await append(backing, (origin) => [
      [
        {
          k: 'write',
          env: env({ origin, version: 90, hlc: future }),
          intent: { raws: [], bump: false },
        },
      ],
      [{ k: 'acked', origin, version: 90 }],
    ]);
    const a = sendingPeer(relay, {
      outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
    });
    await settle();
    a.s.title.set('x');
    await settle();
    expect(a.sent).toHaveLength(1);
    expect(a.sent[0].hlc.p).toBeGreaterThanOrEqual(future.p);
    a.mesh.close();
  });

  it.each([
    ['an older protocol version', env({ proto: OP_PROTO_VERSION - 1 })],
  ])(
    'drops a persisted envelope with %s and counts it',
    async (_label, bad) => {
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      try {
        const relay = createRelay();
        const { backing } = await savedJournal(relay);
        await append(backing, (origin) => [
          [
            {
              k: 'write',
              env: { ...bad, origin, version: 90 },
              intent: { raws: [], bump: false },
            },
          ],
        ]);
        const a = peer(relay, 'wa', {
          outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
        });
        await settle();
        expect(a.mesh.status()).toBe('live');
        expect(a.mesh.health().droppedOfflineWrites).toBe(1);
        expect(a.mesh.health().droppedInvalidEnvelopes).toBeUndefined();
        a.mesh.close();
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each([
    ['an op without an epoch', env({}, { epoch: undefined })],
    [
      'a second op without cites',
      {
        ...env(),
        ops: [env().ops[0], { kind: 'set', path: ['v'], next: 1, epoch: 0 }],
      } as OpEnvelope,
    ],
  ])(
    'a stored write with %s makes the journal unreadable: the boot runs over memory and leaves it untouched',
    async (_label, bad) => {
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      try {
        const relay = createRelay();
        const saved = await savedJournal(relay);
        const { backing } = saved;
        plantBatch(backing, 'k', [
          {
            k: 'write',
            env: { ...bad, origin: saved.origin, version: 90 },
            intent: { raws: [], bump: false },
          },
        ]);
        const before = structuredClone([...backing]);
        const a = peer(relay, 'wa', {
          outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
        });
        await settle();
        expect(a.mesh.status()).toBe('live');
        expect(a.mesh.health().outboxUnreadable).toBe(true);
        expect(a.mesh.health().droppedOfflineWrites).toBeUndefined();
        expect(a.mesh.health().droppedInvalidEnvelopes).toBeUndefined();
        expect(a.mesh.origin()).not.toBe(saved.origin);
        a.s.title.set('memory only');
        await settle();
        expect([...backing]).toEqual(before);
        a.mesh.close();
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('a slot holding something that is not an outbox boots clean', async () => {
    const relay = createRelay();
    const { disk, backing } = spyStore();
    backing.set('k', {});
    const a = peer(relay, 'wa', {
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    await settle();
    expect(a.mesh.status()).toBe('live');
    a.mesh.close();
  });

  it('a store whose set throws synchronously ends the boot as a storage failure and still releases the lock', async () => {
    const fake = installFakeLocks();
    try {
      const relay = createRelay();
      const disk = kvJournalStore({
        get: () => undefined,
        set: () => {
          throw new Error('quota');
        },
        del: () => undefined,
      });
      const a = peer(relay, 'wa', { outbox: { key: 'k', store: disk } });
      await settle();
      expect(a.mesh.status()).toBe('ejected');
      expect(a.mesh.health().status).toBe('storage');
      a.s.title.set('x');
      await settle();
      a.mesh.close();
      await settle();
      expect(fake.held.has(LOCK('k'))).toBe(false);
    } finally {
      fake.restore();
    }
  });

  it('a close while the slot is being read never connects', async () => {
    const sent: ClientMsg[] = [];
    const recording: MeshTransportFactory = () => ({
      send: (m) => void sent.push(m),
      onMessage: () => () => undefined,
      onClose: () => () => undefined,
      close: () => undefined,
    });
    let release!: () => void;
    const read = new Promise<void>((r) => (release = r));
    const disk = kvJournalStore({
      get: () => read.then(() => undefined),
      set: () => undefined,
      del: () => undefined,
    });
    const a = TestBed.runInInjectionContext(() =>
      meshSync(store<State>(initial()), {
        room: 'm',
        writer: 'wa',
        transport: recording,
        outbox: { key: 'k', store: disk, crossTab: 'off' },
      }),
    );
    await settle();
    a.close();
    release();
    await settle();
    expect(a.status()).toBe('closed');
    expect(sent).toEqual([]);
  });
});

describe('meshSync durable outbox: the Web Lock paths', () => {
  let undo: (() => void) | undefined;
  afterEach(() => {
    undo?.();
    undo = undefined;
    vi.unstubAllGlobals();
  });

  it('a close before the grant arrives releases the lock: the next tab on the key goes live', async () => {
    const fake = installFakeLocks();
    undo = fake.restore;
    const relay = createRelay();
    const { disk } = spyStore();
    const a = peer(relay, 'wa', { outbox: { key: 'k', store: disk } });
    a.mesh.close();
    await settle();
    expect(a.mesh.status()).toBe('closed');
    expect(fake.held.has(LOCK('k'))).toBe(false);
    const b = fake.as(fake.tab(), () =>
      peer(relay, 'wb', { outbox: { key: 'k', store: disk } }),
    );
    await settle();
    expect(b.mesh.status()).toBe('live');
    b.mesh.close();
  });

  it('a tab closed while its probe is answered stays closed', async () => {
    const fake = installFakeLocks();
    undo = fake.restore;
    const relay = createRelay();
    const { disk } = spyStore();
    const a = peer(relay, 'wa', { outbox: { key: 'k', store: disk } });
    await settle();
    const b = fake.as(fake.tab(), () =>
      peer(relay, 'wb', { outbox: { key: 'k', store: disk } }),
    );
    b.mesh.close();
    await settle();
    expect(b.mesh.status()).toBe('closed');
    a.mesh.close();
    await settle();
    expect(b.mesh.status()).toBe('closed');
    expect(fake.held.has(LOCK('k'))).toBe(false);
  });

  it('a queued request that fails for another reason boots without the lock', async () => {
    undo = withLocks((_name, opts, cb) =>
      (opts as { ifAvailable?: boolean }).ifAvailable
        ? Promise.resolve().then(() => (cb as (l: null) => unknown)(null))
        : Promise.reject(new DOMException('gone', 'InvalidStateError')),
    );
    const relay = createRelay();
    let release!: () => void;
    const read = new Promise<void>((r) => (release = r));
    const disk = kvJournalStore({
      get: () => read.then(() => undefined),
      set: () => undefined,
      del: () => undefined,
    });
    const a = peer(relay, 'wa', { outbox: { key: 'k', store: disk } });
    await settle();
    expect(a.mesh.status()).toBe('connecting');
    release();
    await settle();
    expect(a.mesh.status()).toBe('live');
    a.mesh.close();
  });

  it('a lock manager whose probe rejects degrades to running without a lock', async () => {
    undo = withLocks(() =>
      Promise.reject(new DOMException('x', 'SecurityError')),
    );
    const relay = createRelay();
    const { disk } = spyStore();
    const a = peer(relay, 'wa', { outbox: { key: 'k', store: disk } });
    await settle();
    expect(a.mesh.status()).toBe('live');
    a.mesh.close();
  });

  it('no navigator at all degrades to running without a lock', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      vi.stubGlobal('navigator', undefined);
      const relay = createRelay();
      const { disk } = spyStore();
      const a = peer(relay, 'wa', { outbox: { key: 'k', store: disk } });
      await settle();
      expect(a.mesh.status()).toBe('live');
      a.mesh.close();
    } finally {
      warn.mockRestore();
    }
  });
});
