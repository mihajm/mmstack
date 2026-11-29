import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  pathPrefixAcl,
  type Relay,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  store,
  type JournalStore,
  type OpEnvelope,
} from '@mmstack/primitives/core';
import { meshSync, type MeshSyncOptions } from './mesh-sync';
import { installFakeLocks } from './testing/fake-locks';
import { directTransport, type MeshTransportFactory } from './transport';
import { kvJournalStore, storedRecords } from './testing/journal-kv';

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

function memStore(): { store: JournalStore; backing: Map<string, unknown> } {
  const backing = new Map<string, unknown>();
  return {
    backing,
    store: kvJournalStore({
      get: (k) => backing.get(k),
      set: (k, v) => void backing.set(k, v),
      del: (k) => void backing.delete(k),
    }),
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 14; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
  // the boot loads a journal first: let the store's reads and writes come back
  await new Promise<void>((r) => setTimeout(r, 0));
  for (let i = 0; i < 14; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
}

// the titles of the own writes the outbox's journal holds, from every stored batch
const titlesIn = (backing: Map<string, unknown>): unknown[] =>
  storedRecords(backing, 'k')
    .flatMap((r) => (r.k === 'write' ? [r.env as OpEnvelope] : []))
    .flatMap((e) =>
      e.ops.map((op) => (op.kind === 'set' ? op.next : undefined)),
    );

const never = () => new Promise<void>(() => undefined);

describe('meshSync acked: everything written through this handle is in the room', () => {
  // close() hands the journal's queued group to storage inside the call: the write is kept in the
  // outbox, and it still counts as outstanding, since the room never had it
  it('a store write in the same tick as close() is kept in the outbox and counts as outstanding', async () => {
    const relay = createRelay({ onCommit: never });
    const { store: disk, backing } = memStore();
    const a = peer(relay, 'wa', {
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    await settle();
    expect(a.mesh.status()).toBe('live');

    a.s.title.set('same-tick');
    const barrier = a.mesh.whenAcked();
    const rejected = expect(barrier).rejects.toThrow('closed');
    a.mesh.close();
    await settle();

    expect(titlesIn(backing)).toContain('same-tick');
    expect(a.mesh.acked()).toBe(false);
    await rejected;
  });

  it('closeWhenAcked() closes after a write made in the same tick is in the room', async () => {
    const relay = createRelay();
    const a = peer(relay, 'wa');
    await settle();
    const b = peer(relay, 'wb');
    await settle();
    a.s.title.set('last');
    let outcome = 'pending';
    const done = a.mesh.closeWhenAcked().then(
      () => (outcome = 'resolved'),
      (e: unknown) => (outcome = e instanceof Error ? e.message : 'rejected'),
    );
    expect(a.mesh.status()).not.toBe('closed');
    await settle();
    await done;
    expect(outcome).toBe('resolved');
    expect(a.mesh.status()).toBe('closed');
    expect(b.s.title()).toBe('last');
    b.mesh.close();
  });

  it('closeWhenAcked() waits while the room has not answered, and close() ends the wait with closed', async () => {
    const relay = createRelay({ onCommit: never });
    const a = peer(relay, 'wa');
    await settle();
    a.s.title.set('held');
    let outcome = 'pending';
    const done = a.mesh.closeWhenAcked().then(
      () => (outcome = 'resolved'),
      (e: unknown) => (outcome = e instanceof Error ? e.message : 'rejected'),
    );
    await settle();
    expect(outcome).toBe('pending');
    expect(a.mesh.status()).not.toBe('closed');
    a.mesh.close();
    await settle();
    await done;
    expect(outcome).toBe('closed');
    expect(a.mesh.status()).toBe('closed');
  });

  it('closing with nothing outstanding keeps acked() true and does not call onEject', async () => {
    const relay = createRelay();
    const onEject = vi.fn();
    const a = peer(relay, 'wa', { onEject });
    a.s.title.set('landed');
    TestBed.tick();
    await a.mesh.whenAcked();
    a.mesh.close();
    expect(a.mesh.status()).toBe('closed');
    expect(a.mesh.acked()).toBe(true);
    await expect(a.mesh.whenAcked()).resolves.toBeUndefined();
    expect(onEject).not.toHaveBeenCalled();
  });

  it('reads acked() false before the outbox has loaded, and true before any welcome once it has, when nothing was written', async () => {
    const silent: MeshTransportFactory = () => ({
      send: () => undefined,
      onMessage: () => () => undefined,
      onClose: () => () => undefined,
      close: () => undefined,
    });
    const a = TestBed.runInInjectionContext(() =>
      meshSync(store<State>(initial()), {
        room: 'm',
        writer: 'wa',
        transport: silent,
      }),
    );
    expect(a.status()).toBe('connecting');
    expect(a.acked()).toBe(false);
    expect(a.conflicts()).toEqual([]);
    await settle();
    expect(a.status()).toBe('connecting');
    expect(a.acked()).toBe(true);
    expect(a.conflicts()).toEqual([]);
    a.close();
  });

  it('a write the emit-side policy rejects is never in the room: acked() false, whenAcked() rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const policy = pathPrefixAcl([
        { prefix: ['v'], allow: () => true },
        { prefix: [], allow: (ctx) => ctx.writer !== 'scoped' },
      ]);
      const relay = createRelay({ policy });
      peer(relay, 'owner').s.title.set('seeded');
      TestBed.tick();
      // the owner creates the room before the scoped writer joins it
      await settle();
      const a = peer(relay, 'scoped', { policy });
      await settle();
      expect(a.mesh.status()).toBe('live');

      a.s.title.set('out-of-scope');
      TestBed.tick();
      expect(a.mesh.status()).toBe('ejected');
      expect(a.mesh.acked()).toBe(false);
      await expect(a.mesh.whenAcked()).rejects.toThrow('can-write');
      a.mesh.close();
    } finally {
      warn.mockRestore();
    }
  });

  it('a write after an eject never lands: acked() false and whenAcked() rejects with the reason', async () => {
    let deliver: ((m: ServerMsg) => void) | undefined;
    let rid: number | undefined;
    const scripted: MeshTransportFactory = () => ({
      send: (m) => {
        if (m.t === 'hello') rid = m.rid;
      },
      onMessage: (cb) => {
        deliver = cb;
        return () => (deliver = undefined);
      },
      onClose: () => () => undefined,
      close: () => undefined,
    });
    const a = TestBed.runInInjectionContext(() => {
      const s = store<State>(initial());
      return {
        s,
        mesh: meshSync(s, { room: 'm', writer: 'wa', transport: scripted }),
      };
    });
    await settle();
    deliver?.({
      t: 'welcome',
      room: 'm',
      rid,
      seq: 3,
      instance: 'i1',
      lineage: 'L',
      index: 0,
      replayBase: 0,
      empty: false,
      schemaVersion: 0,
      peers: [],
      members: [],
      mode: 'snapshot',
      registers: [
        {
          path: [],
          siblings: [
            {
              kind: 'set',
              value: initial(),
              writer: 'seed',
              origin: 'seed',
              hlc: { p: 1, l: 0 },
              epoch: 0,
            },
          ],
          water: {},
        },
      ],
      wm: {},
      reason: 'genesis',
      policy: 'replay',
      extent: {},
      preCutMax: {},
      firstStamps: {},
      receipts: {},
      ranges: {},
      settled: {},
    } as unknown as ServerMsg);
    expect(a.mesh.status()).toBe('live');
    deliver?.({ t: 'reject', room: 'm', reason: 'proto' } as ServerMsg);
    expect(a.mesh.status()).toBe('ejected');
    expect(a.mesh.acked()).toBe(true); // nothing was outstanding at the eject

    a.s.title.set('orphaned');
    TestBed.tick();
    expect(a.mesh.acked()).toBe(false);
    await expect(a.mesh.whenAcked()).rejects.toThrow('proto');
    a.mesh.close();
  });
});

describe('meshSync acked before the boot', () => {
  let fake: ReturnType<typeof installFakeLocks> | undefined;
  afterEach(() => {
    fake?.restore();
    fake = undefined;
  });
  /** A handle of another tab: a lock manager object of its own. */
  const elsewhere = <T>(f: () => T): T =>
    (fake as NonNullable<typeof fake>).as(fake?.tab(), f);

  it('a write made while the tab waits for the lock is not acked until the room has it, then it is', async () => {
    fake = installFakeLocks();
    const relay = createRelay();
    const { store: disk } = memStore();
    const first = peer(relay, 'wa', { outbox: { key: 'k', store: disk } });
    await settle();
    first.s.title.set('room-value');
    TestBed.tick();
    await settle();

    const b = elsewhere(() =>
      peer(relay, 'wb', { outbox: { key: 'k', store: disk } }),
    );
    await settle();
    expect(b.mesh.status()).toBe('waiting');
    b.s.v.set(7);
    TestBed.tick();
    expect(b.mesh.acked()).toBe(false);
    let outcome: string | undefined;
    void b.mesh.whenAcked().then(
      () => (outcome = 'resolved'),
      (e: Error) => (outcome = `rejected:${e.message}`),
    );
    await settle();
    expect(outcome).toBeUndefined();

    first.mesh.close();
    await settle();
    expect(b.mesh.status()).toBe('live');
    const late = peer(relay, 'wc');
    await settle();
    expect(late.s()).toEqual({ title: 'room-value', v: 7 });
    expect(b.s()).toEqual(late.s());
    expect(b.mesh.acked()).toBe(true);
    expect(outcome).toBe('resolved');
    await expect(b.mesh.whenAcked()).resolves.toBeUndefined();
    b.mesh.close();
    late.mesh.close();
  });

  it('a write made while the slot is read reaches a fresh room, and is acked once the room has it', async () => {
    const relay = createRelay();
    let release!: () => void;
    const read = new Promise<void>((r) => (release = r));
    const disk = kvJournalStore({
      get: () => read.then(() => undefined),
      set: () => undefined,
      del: () => undefined,
    });
    const a = peer(relay, 'wa', {
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    a.s.title.set('held');
    TestBed.tick();
    expect(a.mesh.status()).toBe('connecting');
    expect(a.mesh.acked()).toBe(false);
    const barrier = a.mesh.whenAcked();

    release();
    await settle();
    expect(a.mesh.status()).toBe('live');
    await expect(barrier).resolves.toBeUndefined();
    expect(a.mesh.acked()).toBe(true);
    const late = peer(relay, 'wb');
    await settle();
    expect(late.s().title).toBe('held');
    a.mesh.close();
    late.mesh.close();
  });

  it('a write in the closing turn of one tab is kept in the outbox: the tab waiting on the same store and key boots and sends it', async () => {
    fake = installFakeLocks();
    const relay = createRelay();
    const { store: disk, backing } = memStore();
    const unsent: MeshTransportFactory = () => ({
      send: () => undefined,
      onMessage: () => () => undefined,
      onClose: () => () => undefined,
      close: () => undefined,
    });
    const first = peer(relay, 'wa', {
      transport: unsent,
      outbox: { key: 'k', store: disk },
    });
    await settle();
    const next = elsewhere(() =>
      peer(relay, 'wa', { outbox: { key: 'k', store: disk } }),
    );
    await settle();
    expect(next.mesh.status()).toBe('waiting');

    first.s.title.set('closing-turn');
    first.mesh.close();
    expect(titlesIn(backing)).toContain('closing-turn');
    expect(first.mesh.acked()).toBe(false);
    await settle();
    expect(next.mesh.status()).toBe('live');
    const late = peer(relay, 'wc');
    await settle();
    expect(late.s().title).toBe('closing-turn');
    expect(next.mesh.acked()).toBe(true);
    next.mesh.close();
    late.mesh.close();
  });

  it('closing a held boot with a write in it rejects the barrier with closed', async () => {
    const relay = createRelay();
    const disk = kvJournalStore({
      get: () => new Promise(() => undefined),
      set: () => undefined,
      del: () => undefined,
    });
    const a = peer(relay, 'wa', {
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    a.s.v.set(1);
    TestBed.tick();
    const barrier = a.mesh.whenAcked();
    a.mesh.close();
    await expect(barrier).rejects.toThrow('closed');
    expect(a.mesh.acked()).toBe(false);
    expect(a.mesh.status()).toBe('closed');
  });
});
