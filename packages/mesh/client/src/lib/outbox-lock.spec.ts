import { TestBed } from '@angular/core/testing';
import { createRelay, type Relay } from '@mmstack/mesh-protocol';
import {
  storeJournalPort,
  createJournal,
  store,
  type JournalStore,
} from '@mmstack/primitives/core';
import { meshSync, type MeshSyncOptions as Opts } from './mesh-sync';
import {
  SESSION_JOURNAL_OPTIONS,
  sessionJournal,
} from './session-journal-handle';
import { installFakeLocks, LOCK } from './testing/fake-locks';
import { directTransport } from './transport';
import { kvJournalStore } from './testing/journal-kv';

type State = { title: string };

function peer(relay: Relay, writer: string, over?: Partial<Opts>) {
  return TestBed.runInInjectionContext(() => {
    const s = store<State>({ title: 'init' });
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

/** The origin of the journal stored under `key`, read from a copy so the running tab's storage is untouched. */
async function storedOrigin(
  backing: Map<string, unknown>,
  key: string,
): Promise<string | null> {
  const copy = new Map(structuredClone([...backing]));
  const j = createJournal(
    storeJournalPort(
      kvJournalStore({
        get: (k) => copy.get(k),
        set: (k, v) => void copy.set(k, v),
        del: (k) => void copy.delete(k),
      }),
      key,
    ),
    SESSION_JOURNAL_OPTIONS,
  );
  await j.load();
  return sessionJournal(j).state().origin;
}

describe('meshSync durable outbox — cross-tab single-writer lock', () => {
  let fake: ReturnType<typeof installFakeLocks> | undefined;
  afterEach(() => {
    fake?.restore();
    fake = undefined;
  });
  /** A handle of another tab: a lock manager object of its own. */
  const elsewhere = <T>(f: () => T): T =>
    (fake as NonNullable<typeof fake>).as(fake?.tab(), f);

  it('crossTab:"queue" (default) acquires the lock and boots live', async () => {
    fake = installFakeLocks();
    const relay = createRelay();
    const { store: disk } = memStore();
    const a = peer(relay, 'wa', { outbox: { key: 'k', store: disk } }); // default crossTab
    await settle();

    expect(a.mesh.status()).toBe('live');
    expect(fake.held.has(LOCK('k'))).toBe(true); // held for this tab's lifetime
    expect(fake.requests()).toBe(1);

    a.mesh.close();
    await settle();
    expect(fake.held.has(LOCK('k'))).toBe(false); // released on close
  });

  it('a second tab on the same key WAITS while the first holds, then takes over on close (continuing the outbox origin)', async () => {
    fake = installFakeLocks();
    const relay = createRelay();
    const { store: disk, backing } = memStore();

    const a = peer(relay, 'wa', { outbox: { key: 'shared', store: disk } });
    await settle();
    expect(a.mesh.status()).toBe('live');
    const ownedOrigin = await storedOrigin(backing, 'shared');
    expect(ownedOrigin).toBe(a.mesh.origin());

    // B contends for the SAME key — it must not boot while A holds the lock
    const b = elsewhere(() =>
      peer(relay, 'wb', { outbox: { key: 'shared', store: disk } }),
    );
    await settle();
    expect(b.mesh.status()).toBe('waiting'); // queued, never went live
    expect(fake.held.has(LOCK('shared'))).toBe(true); // still A's

    // A closes → the lock hands off → B boots. The origin belongs to the outbox's journal, so B
    // continues it: versions continue from the journal, and nothing is minted twice.
    a.mesh.close();
    await settle();
    expect(b.mesh.status()).toBe('live');
    expect(b.mesh.origin()).toBe(ownedOrigin);
    expect(await storedOrigin(backing, 'shared')).toBe(ownedOrigin);

    b.mesh.close();
  });

  it('distinct keys do not contend — both tabs are live at once', async () => {
    fake = installFakeLocks();
    const relay = createRelay();
    const { store: disk } = memStore();

    const a = peer(relay, 'wa', { outbox: { key: 'ka', store: disk } });
    const b = elsewhere(() =>
      peer(relay, 'wb', { outbox: { key: 'kb', store: disk } }),
    );
    await settle();

    expect(a.mesh.status()).toBe('live');
    expect(b.mesh.status()).toBe('live');
    expect(fake.held.has(LOCK('ka'))).toBe(true);
    expect(fake.held.has(LOCK('kb'))).toBe(true);

    a.mesh.close();
    b.mesh.close();
  });

  it('crossTab:"off" never touches the lock — two tabs on one key both boot without waiting, storage takes the place of the second, and it warns in development', async () => {
    fake = installFakeLocks();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const relay = createRelay();
      const { store: disk } = memStore();

      const a = peer(relay, 'wa', {
        outbox: { key: 'k', store: disk, crossTab: 'off' },
      });
      const b = elsewhere(() =>
        peer(relay, 'wb', {
          outbox: { key: 'k', store: disk, crossTab: 'off' },
        }),
      );
      await settle();

      expect(a.mesh.status()).toBe('live');
      // no lock, no waiting: both wrote the same place, and storage refused the second
      expect(b.mesh.status()).toBe('ejected');
      expect(b.mesh.health()).toMatchObject({
        status: 'storage',
        reason: 'moved',
      });
      expect(fake.requests()).toBe(0); // the lock manager was never asked
      // both tabs write as the same client: the warning says so, once per tab
      const offWarnings = warn.mock.calls.filter((c) =>
        String(c[0]).includes('crossTab:"off"'),
      );
      expect(offWarnings).toHaveLength(2);
      expect(String(offWarnings[0][0])).toContain('as the same client');
    } finally {
      warn.mockRestore();
    }
  });

  it('closing a WAITING tab never keeps the lock from the next waiter: its queued request is granted and given back at once', async () => {
    fake = installFakeLocks();
    const relay = createRelay();
    const { store: disk } = memStore();

    const a = peer(relay, 'wa', { outbox: { key: 'shared', store: disk } });
    await settle();
    const b = elsewhere(() =>
      peer(relay, 'wb', { outbox: { key: 'shared', store: disk } }),
    ); // queued behind A
    const c = elsewhere(() =>
      peer(relay, 'wc', { outbox: { key: 'shared', store: disk } }),
    ); // queued behind B
    await settle();
    expect(b.mesh.status()).toBe('waiting');
    expect(c.mesh.status()).toBe('waiting');

    b.mesh.close(); // B stops waiting; its queued request stays with the manager
    await settle();
    expect(b.mesh.status()).toBe('closed');

    a.mesh.close(); // hand off: B's request is granted and given back at once, and C acquires
    await settle();
    await settle(); // two freeings in a row: A's, then B's grant given back
    expect(c.mesh.status()).toBe('live');
    expect(b.mesh.status()).toBe('closed'); // B stayed torn down, never resurrected by a late grant

    c.mesh.close();
  });

  it('without navigator.locks, crossTab:"queue" warns in dev and boots without a lock', async () => {
    // no installFakeLocks — jsdom has no navigator.locks
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const relay = createRelay();
      const { store: disk } = memStore();
      const a = peer(relay, 'wa', { outbox: { key: 'k', store: disk } });
      await settle();

      expect(a.mesh.status()).toBe('live'); // degrades gracefully to no-lock
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Web Locks'));
      a.mesh.close();
    } finally {
      warn.mockRestore();
    }
  });
});
