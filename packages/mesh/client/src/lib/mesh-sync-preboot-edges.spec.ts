import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { createRelay, pathPrefixAcl, type Relay } from '@mmstack/mesh-protocol';
import {
  storeJournalPort,
  createJournal,
  store,
  type OpEnvelope,
  type WritableSignalStore,
} from '@mmstack/primitives/core';
import { meshSync, type MeshSyncOptions, type MeshSyncRef } from './mesh-sync';
import { pendingEnvelopes } from './session-journal';
import { SESSION_JOURNAL_OPTIONS } from './session-journal-handle';
import { directTransport, type MeshTransportFactory } from './transport';
import { kvJournalStore } from './testing/journal-kv';

type Doc = { title: string; v: number };
const initial = (): Doc => ({ title: 'init', v: 0 });
type Tab = { s: WritableSignalStore<Doc>; mesh: MeshSyncRef<Doc> };
type Over = Partial<MeshSyncOptions>;

function tab(
  writer: string,
  transport: MeshTransportFactory,
  over?: Over,
): Tab {
  return TestBed.runInInjectionContext(() => {
    const s = store<Doc>(initial()) as WritableSignalStore<Doc>;
    return { s, mesh: meshSync(s, { room: 'm', writer, transport, ...over }) };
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

/** The pending writes of the journal stored under `k`, read by a fresh load of a copy. */
async function storedPending(
  backing: Map<string, unknown>,
): Promise<OpEnvelope[]> {
  const copy = new Map(structuredClone([...backing]));
  const j = createJournal(
    storeJournalPort(
      kvJournalStore({
        get: (k) => copy.get(k),
        set: (k, v) => void copy.set(k, v),
        del: (k) => void copy.delete(k),
      }),
      'k',
    ),
    SESSION_JOURNAL_OPTIONS,
  );
  await j.load();
  return pendingEnvelopes(j.durable());
}

const written = (envs: readonly OpEnvelope[]): string[] =>
  envs.flatMap((e) => e.ops.map((op) => op.path.join('.')));

const outcomeOf = (p: Promise<void>) => {
  const box: { value?: string } = {};
  void p.then(
    () => (box.value = 'resolved'),
    (e: Error) => (box.value = `rejected:${e.message}`),
  );
  return box;
};

type Listener = (e: unknown) => void;
const proc = (
  globalThis as unknown as {
    process: {
      on(event: string, cb: Listener): void;
      off(event: string, cb: Listener): void;
    };
  }
).process;

describe('meshSync held boot: a stored outbox the boot cannot read', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  beforeEach(() => {
    unhandled.length = 0;
    proc.on('unhandledRejection', onUnhandled);
  });
  afterEach(() => {
    proc.off('unhandledRejection', onUnhandled);
    vi.restoreAllMocks();
  });

  it.each<[string, string, unknown]>([
    ['a snapshot with only an origin', 'k:snap', { origin: 'x' }],
    [
      'a batch whose records is not an array',
      'k:log',
      {
        rank: 1,
        value: { v: 2, batches: [{ seq: 1, inst: 'x', records: 'no' }] },
      },
    ],
    [
      'a batch whose records hold a non-record',
      'k:log',
      {
        rank: 1,
        value: { v: 2, batches: [{ seq: 1, inst: 'x', records: [null] }] },
      },
    ],
  ])(
    '%s boots clean over memory: the held write is sent, whenAcked() resolves, a dev warning, nothing unhandled, and the stored value is left as it was',
    async (_l, key, damaged) => {
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      const relay = createRelay();
      const backing = new Map<string, unknown>([[key, damaged]]);
      const { disk, open } = gatedDisk(backing);
      const t = tab('wa', directTransport(relay, { writer: 'wa' }), {
        outbox: { key: 'k', store: disk, crossTab: 'off' },
      });
      await settle();
      t.s.v.set(7);
      TestBed.tick();
      const barrier = outcomeOf(t.mesh.whenAcked());
      open();
      await settle();
      await new Promise((r) => setTimeout(r, 0));
      expect(t.mesh.status()).toBe('live');
      expect(barrier.value).toBe('resolved');
      expect(t.mesh.acked()).toBe(true);
      expect(unhandled).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('saved outbox'),
      );
      const late = live(relay, 'wz');
      await settle();
      expect(late.s()).toEqual({ title: 'init', v: 7 });
      expect(backing.get(key)).toEqual(damaged);
      expect(t.mesh.health().outboxUnreadable).toBe(true);
      late.mesh.close();
      t.mesh.close();
    },
  );
});

describe('meshSync held boot: edges', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a held write the local policy rejects never lands: lost, and the stored journal keeps the tail without it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const policy = pathPrefixAcl([
      { prefix: ['v'], allow: () => true },
      { prefix: [], allow: (ctx) => ctx.writer !== 'scoped' },
    ]);
    const relay = createRelay({ policy });
    const owner = live(relay, 'owner');
    await settle();
    owner.s.title.set('seeded');
    TestBed.tick();
    await owner.mesh.whenAcked();

    const backing = new Map<string, unknown>();
    const plain = kvJournalStore({
      get: (k) => backing.get(k),
      set: (k, v) => void backing.set(k, v),
      del: (k) => void backing.delete(k),
    });
    const off = tab('scoped', silent, {
      policy,
      outbox: { key: 'k', store: plain, crossTab: 'off' },
    });
    await settle();
    off.s.v.set(4);
    TestBed.tick();
    await settle();
    off.mesh.close();
    await settle();
    expect(written(await storedPending(backing))).toEqual(['v']);

    const { disk, open } = gatedDisk(backing);
    const t = tab('scoped', directTransport(relay, { writer: 'scoped' }), {
      policy,
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    await settle();
    t.s.title.set('out-of-scope');
    TestBed.tick();
    open();
    await settle();
    expect(t.mesh.acked()).toBe(false);
    await expect(t.mesh.whenAcked()).rejects.toThrow('can-write');
    await settle();
    expect(written(await storedPending(backing))).toEqual(['v']);
    expect(owner.s().title).toBe('seeded');
    owner.mesh.close();
    t.mesh.close();
  });

  it('destroying the injector during the hold closes it: whenAcked() rejects closed, nothing is sent', async () => {
    const relay = createRelay();
    const { disk, open } = gatedDisk(new Map());
    const injector = createEnvironmentInjector(
      [],
      TestBed.inject(EnvironmentInjector),
    );
    const s = TestBed.runInInjectionContext(
      () => store<Doc>(initial()) as WritableSignalStore<Doc>,
    );
    const mesh = meshSync(s, {
      room: 'm',
      writer: 'wa',
      transport: directTransport(relay, { writer: 'wa' }),
      injector,
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    await settle();
    s.v.set(3);
    TestBed.tick();
    const barrier = outcomeOf(mesh.whenAcked());
    injector.destroy();
    await settle();
    expect(barrier.value).toBeUndefined(); // answered from what the read in flight returns
    open();
    await settle();
    expect(barrier.value).toBe('rejected:closed');
    expect(mesh.status()).toBe('closed');
    expect(mesh.acked()).toBe(false);
    expect(relay.room('m')?.seq ?? 0).toBe(0);
  });

  it("with no lock manager, a 'queue' tab's held write still reaches the room", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const nav = globalThis.navigator as unknown as { locks?: unknown };
    const prev = Object.getOwnPropertyDescriptor(nav, 'locks');
    Object.defineProperty(nav, 'locks', {
      value: undefined,
      configurable: true,
    });
    try {
      const relay = createRelay();
      const { disk, open } = gatedDisk(new Map());
      const t = tab('wa', directTransport(relay, { writer: 'wa' }), {
        outbox: { key: 'k', store: disk },
      });
      await settle();
      t.s.v.set(7);
      TestBed.tick();
      expect(t.mesh.acked()).toBe(false);
      open();
      await settle();
      await t.mesh.whenAcked();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Web Locks'));
      const late = live(relay, 'wz');
      await settle();
      expect(late.s()).toEqual({ title: 'init', v: 7 });
      late.mesh.close();
      t.mesh.close();
    } finally {
      if (prev) Object.defineProperty(nav, 'locks', prev);
      else delete nav.locks;
    }
  });
});
