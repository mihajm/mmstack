import { TestBed } from '@angular/core/testing';
import { createRelay, type Relay } from '@mmstack/mesh-protocol';
import {
  storeJournalPort,
  createJournal,
  journalStore,
  store,
  type JournalStore,
  type OpEnvelope,
} from '@mmstack/primitives/core';
import { meshSync, type MeshSyncOptions as Opts } from './mesh-sync';
import { pendingEnvelopes, type JournalState } from './session-journal';
import {
  SESSION_JOURNAL_OPTIONS,
  sessionJournal,
} from './session-journal-handle';
import { installFakeLocks, LOCK } from './testing/fake-locks';
import { directTransport } from './transport';
import { kvJournalStore } from './testing/journal-kv';

// W2 + W3: `crossTab: 'ephemeral'` on the real client. The persisted
// outbox is a single-writer journal; a tab that did not get the lock runs live on its own origin and
// never reads or writes it. Every tab here uses ONE writer (the same user in two tabs).

type State = { title: string; note: string };
const WRITER = 'w';

function peer(relay: Relay, over?: Partial<Opts>) {
  return TestBed.runInInjectionContext(() => {
    const s = store<State>({ title: 'init', note: '' });
    const mesh = meshSync(s, {
      room: 'm',
      writer: WRITER,
      transport: directTransport(relay, { writer: WRITER }),
      ...over,
    });
    return { s, mesh };
  });
}

/** Every origin a stored value names, outside the citations it holds. */
function originsIn(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) originsIn(v, into);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'cites') continue;
      if (k === 'origin' && typeof v === 'string') {
        if (!into.includes(v)) into.push(v);
      } else originsIn(v, into);
    }
  }
  return into;
}

/** The sets whose payload names an origin other than `origin`. */
const foreign = (
  sets: readonly { key: string; origins: string[] }[],
  origin: string,
) => sets.filter((s) => s.origins.some((o) => o !== origin));

/**
 * A memory journal store that records every access: `get` keys, and for each claim that lands its key
 * with the origins the stored value names. A claim is checked and written in one step, when it lands.
 */
function spyStore(): {
  store: JournalStore;
  backing: Map<string, unknown>;
  gets: string[];
  sets: { key: string; origins: string[] }[];
  /** From now on every claim waits; `release` lands them in order, `fail` answers them as failures. */
  hold: () => { release: () => void; fail: () => void; count: () => number };
} {
  const backing = new Map<string, unknown>();
  const gets: string[] = [];
  const sets: { key: string; origins: string[] }[] = [];
  let held: { land: () => void; fail: () => void }[] | undefined;
  const write = (k: string, f: (old: unknown) => unknown): void => {
    const next = structuredClone(f(backing.get(k)));
    sets.push({ key: k, origins: originsIn(next) });
    backing.set(k, next);
  };
  const store = journalStore({
    get: (k) => {
      gets.push(k);
      return backing.get(k);
    },
    update: (k, f) => {
      const queue = held;
      if (!queue) return write(k, f);
      return new Promise<void>((resolve, reject) =>
        queue.push({
          land: () => {
            try {
              write(k, f);
              resolve();
            } catch (e) {
              reject(e);
            }
          },
          fail: () => reject(new Error('save failed')),
        }),
      );
    },
    del: (k) => void backing.delete(k),
  });
  return {
    backing,
    gets,
    sets,
    store,
    hold: () => {
      const queue: { land: () => void; fail: () => void }[] = [];
      held = queue;
      const settle = (how: 'land' | 'fail') => {
        held = undefined;
        for (const c of queue.splice(0)) c[how]();
      };
      return {
        release: () => settle('land'),
        fail: () => settle('fail'),
        count: () => queue.length,
      };
    },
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

/** A relay that records the origin of every committed envelope. */
function recordingRelay(): {
  relay: Relay;
  origins: string[];
  envs: OpEnvelope[];
} {
  const origins: string[] = [];
  const envs: OpEnvelope[] = [];
  const relay = createRelay({
    onCommit: (_r, env) => {
      origins.push(env.origin);
      envs.push(env);
    },
  });
  return { relay, origins, envs };
}

/** The state of the journal stored under `key`, read from a copy so a running tab's storage is untouched. */
async function storedState(
  backing: Map<string, unknown>,
  key = 'k',
): Promise<JournalState> {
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
  return sessionJournal(j).state();
}

const slotOrigin = async (
  backing: Map<string, unknown>,
  key = 'k',
): Promise<string> => (await storedState(backing, key)).origin as string;

/** A store the ephemeral tab must never touch: every call is recorded and throws. */
function trapStore(): { store: JournalStore; calls: string[] } {
  const calls: string[] = [];
  const boom = (op: string): never => {
    calls.push(op);
    throw new Error(`an ephemeral tab touched the outbox: ${op}`);
  };
  return {
    calls,
    store: {
      get: () => boom('get'),
      claim: () => boom('claim'),
      del: () => boom('del'),
    },
  };
}

const eph = (disk: JournalStore, key = 'k'): Partial<Opts> => ({
  outbox: { key, store: disk, crossTab: 'ephemeral' },
});
const queue = (disk: JournalStore, key = 'k'): Partial<Opts> => ({
  outbox: { key, store: disk, crossTab: 'queue' },
});

/** Lets the stored writes in flight come back before counting store writes. */
const timers = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

describe("meshSync durable outbox — crossTab:'ephemeral' (W2)", () => {
  let fake: ReturnType<typeof installFakeLocks> | undefined;
  afterEach(() => {
    fake?.restore();
    fake = undefined;
  });
  /** A handle of another tab: a lock manager object of its own. */
  const elsewhere = <T>(f: () => T): T =>
    (fake as NonNullable<typeof fake>).as(fake?.tab(), f);

  it.each(['queue', 'ephemeral'] as const)(
    "lock held by a '%s' owner: an 'ephemeral' second tab is live at once and never touches the slot",
    async (ownerMode) => {
      fake = installFakeLocks();
      const { relay, origins } = recordingRelay();
      const disk = spyStore();
      const a = peer(
        relay,
        ownerMode === 'queue' ? queue(disk.store) : eph(disk.store),
      );
      await settle();
      expect(a.mesh.status()).toBe('live');
      const aOrigin = await slotOrigin(disk.backing);
      const setsBeforeB = disk.sets.length;
      const getsAtA = disk.gets.length;

      const b = elsewhere(() => peer(relay, eph(disk.store)));
      await settle();
      expect(b.mesh.status()).toBe('live');
      expect(b.mesh.health().status).toBe('live');
      expect(fake.held.has(LOCK('k'))).toBe(true); // still A's
      expect(fake.grants()).toBe(1);
      expect(disk.gets.length).toBe(getsAtA); // A's restore, and only that
      expect(disk.sets.length).toBe(setsBeforeB); // nothing written between B's open and B live
      expect(foreign(disk.sets, aOrigin)).toEqual([]);

      // B's writes go out on its own origin, which is not the slot's
      b.s.note.set('from b');
      await settle();
      await timers();
      const bOrigins = origins.filter((o) => o !== aOrigin);
      expect(bOrigins.length).toBeGreaterThan(0);
      expect(await slotOrigin(disk.backing)).toBe(aOrigin);
      expect(
        disk.sets.filter((s) => s.origins.some((o) => bOrigins.includes(o))),
      ).toEqual([]);

      a.mesh.close();
      b.mesh.close();
    },
  );

  it('a live ephemeral tab writes through the room; the slot never carries its origin', async () => {
    fake = installFakeLocks();
    const { relay, origins } = recordingRelay();
    const disk = spyStore();
    const a = peer(relay, eph(disk.store));
    await settle();
    const aOrigin = await slotOrigin(disk.backing);
    const getsAtA = disk.gets.length;
    const b = elsewhere(() => peer(relay, eph(disk.store)));
    await settle();

    a.s.title.set('from a'); // A persists on its own outbox changes
    b.s.note.set('from b');
    await settle();
    await timers();

    expect(a.s.note()).toBe('from b'); // B's write reached the relay, and A through it
    const bOrigins = origins.filter((o) => o !== aOrigin);
    expect(bOrigins.length).toBeGreaterThan(0);
    expect(disk.sets.length).toBeGreaterThan(1); // A did persist
    expect(foreign(disk.sets, aOrigin)).toEqual([]); // none attributable to B
    expect(disk.gets.length).toBe(getsAtA);

    a.mesh.close();
    b.mesh.close();
  });

  it('D2: the owner closes → the ephemeral tab stays ephemeral and live; the NEXT tab to open owns and continues the outbox origin', async () => {
    fake = installFakeLocks();
    const { relay, origins } = recordingRelay();
    const disk = spyStore();
    const a = peer(relay, eph(disk.store));
    await settle();
    const aOrigin = await slotOrigin(disk.backing);
    const getsAtA = disk.gets.length;
    const b = elsewhere(() => peer(relay, eph(disk.store)));
    await settle();

    a.mesh.close();
    await settle();
    expect(b.mesh.status()).toBe('live');
    expect(fake.held.size).toBe(0); // nobody owns the slot now; B was not promoted
    expect(fake.grants()).toBe(1);

    b.s.note.set('after a');
    await settle();
    await timers();
    const bOrigins = origins.filter((o) => o !== aOrigin);
    expect(bOrigins.length).toBeGreaterThan(0);
    expect(disk.gets.length).toBe(getsAtA); // B never read
    expect(foreign(disk.sets, aOrigin)).toEqual([]); // B never wrote

    const c = elsewhere(() => peer(relay, eph(disk.store)));
    await settle();
    expect(c.mesh.status()).toBe('live');
    expect(fake.held.has(LOCK('k'))).toBe(true);
    expect(fake.grants()).toBe(2); // C was granted the lock
    expect(disk.gets.length).toBeGreaterThan(getsAtA); // C restored
    // C continues the outbox's journal, and with it A's origin; B's stays its own
    const cOrigin = await slotOrigin(disk.backing);
    expect(cOrigin).toBe(aOrigin);
    expect(c.mesh.origin()).toBe(aOrigin);
    expect(bOrigins).not.toContain(cOrigin);

    b.mesh.close();
    c.mesh.close();
  });

  it("lock free: an 'ephemeral' tab boots as owner exactly like a 'queue' tab", async () => {
    const observe = async (mode: 'queue' | 'ephemeral') => {
      fake = installFakeLocks();
      const { relay } = recordingRelay();
      const disk = spyStore();
      const a = peer(
        relay,
        mode === 'queue' ? queue(disk.store) : eph(disk.store),
      );
      await settle();
      const own = await slotOrigin(disk.backing);
      const seen = {
        status: a.mesh.status(),
        held: fake.held.has(LOCK('k')),
        grants: fake.grants(),
        // the keys the restore read (the journal reads several)
        gets: [...new Set(disk.gets)].sort(),
        setsOwnOrigin:
          disk.sets.length > 0 && foreign(disk.sets, own).length === 0,
      };
      a.mesh.close();
      fake.restore();
      fake = undefined;
      return seen;
    };
    const q = await observe('queue');
    expect(q).toEqual({
      status: 'live',
      held: true,
      grants: 1,
      gets: ['k:log', 'k:snap'],
      setsOwnOrigin: true,
    });
    expect(await observe('ephemeral')).toEqual(q);
  });

  it("'queue' second tab reports 'waiting' while the owner holds, then goes live when it closes", async () => {
    fake = installFakeLocks();
    const { relay } = recordingRelay();
    const disk = spyStore();
    const a = peer(relay, queue(disk.store));
    await settle();
    const getsAtA = disk.gets.length;
    // the manager frees a lock in a task of its own, and the boot that follows runs whole in it:
    // the status is also sampled at each store call of the boot
    let atStore = (): void => undefined;
    const sampling: JournalStore = {
      get: (k) => (atStore(), disk.store.get(k)),
      claim: (k, v, r) => disk.store.claim(k, v, r),
      del: (k) => (atStore(), disk.store.del?.(k)),
    };
    const b = elsewhere(() => peer(relay, queue(sampling)));
    const seen: string[] = [b.mesh.status()];
    const sample = (): void => {
      if (seen[seen.length - 1] !== b.mesh.status()) seen.push(b.mesh.status());
    };
    atStore = sample;
    const sampled = async (): Promise<void> => {
      for (let i = 0; i < 14; i++) {
        await Promise.resolve();
        sample();
        TestBed.tick();
        sample();
      }
      // the boot loads a journal first: let the store's reads and writes come back
      await new Promise<void>((r) => setTimeout(r, 0));
      for (let i = 0; i < 14; i++) {
        await Promise.resolve();
        sample();
        TestBed.tick();
        sample();
      }
    };
    await sampled();
    expect(b.mesh.status()).toBe('waiting');
    expect(b.mesh.health().status).toBe('waiting');
    expect(disk.gets.length).toBe(getsAtA); // a waiting tab has not read the outbox

    a.mesh.close();
    await sampled();
    expect(b.mesh.status()).toBe('live');
    // the grant ends the wait: 'connecting' until the welcome, never 'waiting' again
    expect(seen.slice(seen.indexOf('waiting'))).toEqual([
      'waiting',
      'connecting',
      'live',
    ]);
    expect(b.mesh.health().status).toBe('live');
    expect(disk.gets.length).toBeGreaterThan(getsAtA);

    b.mesh.close();
  });

  it("closing a 'waiting' handle of the page ends it 'closed', never resurrected by a late grant", async () => {
    fake = installFakeLocks();
    const { relay } = recordingRelay();
    const disk = spyStore();
    const a = peer(relay, queue(disk.store));
    await settle();
    const b = peer(relay, queue(disk.store)); // waits beside A, in this page
    const c = peer(relay, queue(disk.store)); // waits behind B
    await settle();
    expect(b.mesh.status()).toBe('waiting');
    expect(c.mesh.status()).toBe('waiting');

    b.mesh.close();
    await settle();
    expect(b.mesh.status()).toBe('closed');

    a.mesh.close(); // hand off: C acquires; the closed B holds no request of its own
    await settle();
    expect(c.mesh.status()).toBe('live');
    expect(b.mesh.status()).toBe('closed');
    expect(fake.grants()).toBe(2);

    c.mesh.close();
  });

  it("closing a 'waiting' tab ends it 'closed', never resurrected by a late grant", async () => {
    fake = installFakeLocks();
    const { relay } = recordingRelay();
    const disk = spyStore();
    const a = peer(relay, queue(disk.store));
    await settle();
    const b = elsewhere(() => peer(relay, queue(disk.store))); // queued behind A
    const c = elsewhere(() => peer(relay, queue(disk.store))); // queued behind B
    await settle();
    expect(b.mesh.status()).toBe('waiting');
    expect(c.mesh.status()).toBe('waiting');

    b.mesh.close();
    await settle();
    expect(b.mesh.status()).toBe('closed');

    a.mesh.close(); // hand off: B's queued request is granted and given back at once; C acquires
    await settle();
    await settle(); // two freeings in a row: A's, then B's grant given back
    expect(c.mesh.status()).toBe('live');
    expect(b.mesh.status()).toBe('closed');
    expect(fake.grants()).toBe(3); // A, B's given back, C

    c.mesh.close();
  });

  it("without navigator.locks, 'ephemeral' warns in dev and boots as the outbox owner", async () => {
    // no installFakeLocks — jsdom has no navigator.locks
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { relay } = recordingRelay();
      const disk = spyStore();
      const a = peer(relay, eph(disk.store));
      await settle();
      expect(a.mesh.status()).toBe('live');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Web Locks'));
      expect(disk.gets.length).toBeGreaterThan(0);
      expect(disk.sets.length).toBeGreaterThan(0); // durable: it pins its origin in the journal
      expect(foreign(disk.sets, await slotOrigin(disk.backing))).toEqual([]);
      a.mesh.close();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('meshSync durable outbox — hand-off and isolation (W2)', () => {
  let fake: ReturnType<typeof installFakeLocks> | undefined;
  afterEach(() => {
    fake?.restore();
    fake = undefined;
  });
  /** A handle of another tab: a lock manager object of its own. */
  const elsewhere = <T>(f: () => T): T =>
    (fake as NonNullable<typeof fake>).as(fake?.tab(), f);

  it("the owner releases the lock at its close with its last write in storage's hands; the successor boots at once and storage keeps one chain", async () => {
    fake = installFakeLocks();
    const relay = createRelay({
      onCommit: () => new Promise<void>(() => undefined),
    }); // never acks
    const disk = spyStore();
    const a = peer(relay, queue(disk.store));
    await settle();
    const aOrigin = await slotOrigin(disk.backing);
    const getsAtA = disk.gets.length;
    const b = elsewhere(() => peer(relay, queue(disk.store)));
    await settle();
    expect(b.mesh.status()).toBe('waiting');

    const slow = disk.hold();
    a.s.title.set('offline'); // its record's append is in flight
    await settle();
    await timers();
    expect(slow.count()).toBe(1);
    expect(a.mesh.acked()).toBe(false); // A has an unacked tail
    expect(a.mesh.health().storing).toBe(1);
    a.mesh.close();
    await settle();
    await timers();
    // nothing waits for storage before the release: B holds the lock and has read the outbox
    expect(fake.grants()).toBe(2);
    expect(disk.gets.length).toBeGreaterThan(getsAtA);
    expect(b.mesh.status()).toBe('connecting'); // this relay never commits: never welcomed
    expect(b.mesh.origin()).toBe(aOrigin); // B continues the outbox's origin
    expect(b.s.title()).toBe('init'); // A's write was not stored when B read

    slow.release(); // A's append lands after B's read
    await settle();
    const tail = pendingEnvelopes(await storedState(disk.backing));
    expect(tail.map((e) => e.origin)).toContain(aOrigin);
    b.mesh.close();
  });

  it('an ephemeral tab never calls its store: boot, write, ack, the owner closing, its own close', async () => {
    fake = installFakeLocks();
    const { relay, origins } = recordingRelay();
    const disk = spyStore();
    const trap = trapStore();
    const a = peer(relay, queue(disk.store));
    await settle();
    const aOrigin = await slotOrigin(disk.backing);

    const b = elsewhere(() => peer(relay, eph(trap.store)));
    await settle();
    expect(b.mesh.status()).toBe('live');
    b.s.note.set('one');
    await settle();
    await timers();
    expect(b.mesh.acked()).toBe(true);
    expect(a.s.note()).toBe('one');

    a.mesh.close();
    await settle();
    b.s.note.set('two');
    await settle();
    await timers();
    expect(b.mesh.status()).toBe('live');
    expect(b.mesh.acked()).toBe(true);

    b.mesh.close();
    await settle();
    await timers();
    expect(b.mesh.status()).toBe('closed');
    expect(trap.calls).toEqual([]);
    expect(origins.filter((o) => o !== aOrigin).length).toBeGreaterThan(0);
    expect(foreign(disk.sets, aOrigin)).toEqual([]);
  });

  it("mixed: a 'queue' tab waits and takes over; an 'ephemeral' tab is live throughout and never waits", async () => {
    fake = installFakeLocks();
    const { relay } = recordingRelay();
    const disk = spyStore();
    const trap = trapStore();
    const a = peer(relay, queue(disk.store));
    await settle();
    const getsAtA = disk.gets.length;
    const b = elsewhere(() => peer(relay, queue(disk.store)));
    const c = elsewhere(() => peer(relay, eph(trap.store)));
    const seen = new Set<string>([c.mesh.status()]);
    // sample C's status after every microtask turn and every tick, across both phases
    const sampled = async (): Promise<void> => {
      for (let i = 0; i < 14; i++) {
        await Promise.resolve();
        seen.add(c.mesh.status());
        TestBed.tick();
        seen.add(c.mesh.status());
      }
      // the boot loads a journal first: let the store's reads and writes come back
      await new Promise<void>((r) => setTimeout(r, 0));
      for (let i = 0; i < 14; i++) {
        await Promise.resolve();
        seen.add(c.mesh.status());
        TestBed.tick();
        seen.add(c.mesh.status());
      }
    };
    await sampled();
    expect(b.mesh.status()).toBe('waiting');
    expect(c.mesh.status()).toBe('live');

    a.mesh.close();
    await sampled();
    expect(b.mesh.status()).toBe('live'); // B owns now
    expect(fake.grants()).toBe(2);
    expect(disk.gets.length).toBeGreaterThan(getsAtA); // A's restore, then B's
    expect(c.mesh.status()).toBe('live');
    expect([...seen]).toEqual(['connecting', 'live']);
    expect(trap.calls).toEqual([]);

    b.mesh.close();
    c.mesh.close();
  });
});

describe('meshSync durable outbox — a write-free journal keeps its floors, clock and version', () => {
  it('restores the floors state and the clock and version high-waters with every write acknowledged and compacted away', async () => {
    const { relay, envs } = recordingRelay();
    const disk = spyStore();
    const opts: Partial<Opts> = {
      outbox: { key: 'k', store: disk.store, crossTab: 'off' },
    };
    const a = peer(relay, opts);
    await settle();
    a.s.note.set('x');
    await settle();
    await a.mesh.whenAcked();
    a.mesh.close();
    await settle();
    const own = a.mesh.origin();
    const last = envs.filter((e) => e.origin === own).at(-1) as OpEnvelope;
    const before = await storedState(disk.backing);
    expect(pendingEnvelopes(before)).toEqual([]); // an empty tail

    const b = peer(relay, opts);
    await settle(); // a load claims nothing: the tail under compactAfter stays as it is
    expect(b.mesh.status()).toBe('live');
    expect(disk.backing.has('k:snap')).toBe(false);
    const booted = await storedState(disk.backing);
    expect(booted.origin).toBe(own); // the same client continues
    expect(booted.settled).toEqual(before.settled);
    expect(booted.clockHigh).toEqual(before.clockHigh);
    expect(booted.versionHigh).toBe(last.version);

    b.s.note.set('y'); // the first mint is above both high-waters
    await settle();
    const next = envs.filter((e) => e.origin === own).at(-1) as OpEnvelope;
    expect(next.version).toBe(last.version + 1);
    expect(
      next.hlc.p > last.hlc.p ||
        (next.hlc.p === last.hlc.p && next.hlc.l > last.hlc.l),
    ).toBe(true);

    b.mesh.close();
  });
});

describe('meshSync durable outbox — two live tabs on one key converge (W3)', () => {
  let fake: ReturnType<typeof installFakeLocks> | undefined;
  afterEach(() => {
    fake?.restore();
    fake = undefined;
  });
  /** A handle of another tab: a lock manager object of its own. */
  const elsewhere = <T>(f: () => T): T =>
    (fake as NonNullable<typeof fake>).as(fake?.tab(), f);

  it('owner and ephemeral both write and converge; the ephemeral tab keeps landing writes after the owner closes', async () => {
    fake = installFakeLocks();
    const relay = createRelay();
    const disk = spyStore();
    const a = peer(relay, eph(disk.store)); // owner: the lock was free
    await settle();
    const b = elsewhere(() => peer(relay, eph(disk.store))); // ephemeral
    const watcher = peer(relay); // no outbox: a plain reader of the room
    await settle();

    a.s.title.set('from a');
    b.s.note.set('from b');
    await settle();
    const union = { title: 'from a', note: 'from b' };
    expect(a.s()).toEqual(union);
    expect(b.s()).toEqual(union);

    a.mesh.close();
    b.s.note.set('after a');
    await settle();
    expect(b.mesh.status()).toBe('live');
    expect(watcher.s()).toEqual({ title: 'from a', note: 'after a' }); // ownership never gated the room

    b.mesh.close();
    watcher.mesh.close();
  });
});
