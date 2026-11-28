import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  type Relay,
  type SeqEnvelope,
} from '@mmstack/mesh-protocol';
import {
  storeJournalPort,
  createJournal,
  OP_PROTO_VERSION,
  store,
  type JournalStore,
  type OpEnvelope,
  type WritableSignalStore,
} from '@mmstack/primitives/core';
import { meshSync, type MeshSyncOptions } from './mesh-sync';
import {
  pendingEnvelopes,
  type JournalRecord,
  type JournalState,
} from './session-journal';
import {
  SESSION_JOURNAL_OPTIONS,
  sessionJournal,
  type SessionJournal,
} from './session-journal-handle';
import { directTransport, type MeshTransportFactory } from './transport';
import { kvJournalStore } from './testing/journal-kv';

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

/** A synchronous in-memory AsyncStore (promises resolve on the microtask queue). */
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

// let the outbox's journal load, the connect, and every stored write come back
async function settle(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
  await new Promise<void>((r) => setTimeout(r, 0));
  for (let i = 0; i < 12; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
}

const offlineEnv = (): OpEnvelope => ({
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
    },
  ],
});

const plainDisk = (backing: Map<string, unknown>): JournalStore =>
  kvJournalStore({
    get: (k) => backing.get(k),
    set: (k, v) => void backing.set(k, v),
    del: (k) => void backing.delete(k),
  });

/** The journal stored under `key`, read from a copy so a running tab's storage is untouched. */
async function storedJournal(
  backing: Map<string, unknown>,
  key: string,
): Promise<SessionJournal> {
  const copy = new Map(structuredClone([...backing]));
  const j = createJournal(
    storeJournalPort(plainDisk(copy), key),
    SESSION_JOURNAL_OPTIONS,
  );
  await j.load();
  return sessionJournal(j);
}

/** Appends groups to the journal stored under `key`, as a tab that crashed after storing them would. */
async function append(
  backing: Map<string, unknown>,
  key: string,
  groups: (s: JournalState) => JournalRecord[][],
): Promise<void> {
  const j = createJournal(
    storeJournalPort(plainDisk(backing), key),
    SESSION_JOURNAL_OPTIONS,
  );
  await j.load();
  const journal = sessionJournal(j);
  for (const g of groups(journal.state())) await journal.submit(g);
}

const writeRecord = (env: OpEnvelope): JournalRecord => ({
  k: 'write',
  env,
  intent: { raws: [], bump: false },
});

// a transport that never answers: the tab writes offline and is never welcomed
const deadTransport: MeshTransportFactory = () => ({
  send: () => undefined,
  onMessage: () => () => undefined,
  onClose: () => () => undefined,
  close: () => undefined,
});

/** What a tab that wrote offline and never reached the room leaves under `key`. */
async function offlineBoot(
  backing: Map<string, unknown>,
  key: string,
  write: (s: WritableSignalStore<State>) => void,
): Promise<void> {
  const t = peer(createRelay(), 'wa', {
    transport: deadTransport,
    outbox: { key, store: plainDisk(backing), crossTab: 'off' },
  });
  await settle();
  write(t.s);
  TestBed.tick();
  await settle();
  t.mesh.close();
  await settle();
}

/** What a tab that reached the room and had everything acknowledged leaves under `key`. */
async function ackedBoot(
  relay: Relay,
  backing: Map<string, unknown>,
  key: string,
): Promise<void> {
  const t = peer(relay, 'wa', {
    outbox: { key, store: plainDisk(backing), crossTab: 'off' },
  });
  await settle();
  await t.mesh.whenAcked();
  t.mesh.close();
  await settle();
}

describe('meshSync durable outbox — reboot survival', () => {
  it('restores a persisted outbox on boot: applies the offline edit, resends to the room, a later joiner converges', async () => {
    const relay = createRelay();
    const { store: disk, backing } = memStore();
    // as a prior session left it: one unacked offline edit, never welcomed
    await offlineBoot(backing, 'm:A', (s) => s.title.set('offline'));

    const a = peer(relay, 'wa', {
      outbox: { key: 'm:A', store: disk, crossTab: 'off' },
    });
    await settle(); // A boots, restores 'offline', reconnects and resends it to the room

    expect(a.s().title).toBe('offline'); // offline edit applied on boot

    const b = peer(relay, 'wb'); // a joiner AFTER the room carries the restored edit
    await settle();
    expect(b.s().title).toBe('offline'); // the room replayed the restored write → B converges

    a.mesh.close();
    b.mesh.close();
  });

  it('a restored tail rides in the marked seed of an empty room, which cites nothing, so a citation-verifying relay admits the boot', async () => {
    const violations: unknown[] = [];
    const seen: SeqEnvelope[] = [];
    const relay = createRelay({
      policy: { verifyCitations: true },
      onViolation: (_room, v) => violations.push(v),
      onCommit: (_r, env) => {
        seen.push(env);
      },
    });
    const { store: disk, backing } = memStore();
    await offlineBoot(backing, 'm:Z', (s) => s.title.set('offline'));

    const a = peer(relay, 'wa', {
      outbox: { key: 'm:Z', store: disk, crossTab: 'off' },
    });
    await settle(); // boot restores the tail, joins a FRESH room, seeds it

    expect(violations).toEqual([]); // every cite was already retained when its envelope arrived
    expect(a.mesh.status()).toBe('live');
    // one envelope: the seed, carrying the tail; the tail entry is never sent as itself
    expect(seen.map((e) => [e.origin, e.seed === true])).toEqual([
      [a.mesh.origin(), true],
    ]);
    expect(seen[0].ops.flatMap((op) => op.cites)).toEqual([]);

    const b = peer(relay, 'wb'); // a joiner folds the seeded register state
    await settle();
    expect(b.s().title).toBe('offline');

    a.mesh.close();
    b.mesh.close();
  });

  it('flushes a tail restored across boots in journal order, so a citation chain on the one origin is admitted', async () => {
    const violations: unknown[] = [];
    const seen: SeqEnvelope[] = [];
    const relay = createRelay({
      policy: { verifyCitations: true },
      onViolation: (_room, v) => violations.push(v),
      onCommit: (_r, env) => {
        seen.push(env);
      },
    });
    const seeder = peer(relay, 'seed'); // the room exists, so the tail is sent as itself
    await settle();
    const { store: disk, backing } = memStore();
    // boot 1 wrote e1; boot 2 restored it, then wrote e2 citing e1's dot, on the same origin
    await offlineBoot(backing, 'm:multi', (s) => s.title.set('boot1'));
    await offlineBoot(backing, 'm:multi', (s) => s.title.set('boot2'));
    const tail = pendingEnvelopes(
      (await storedJournal(backing, 'm:multi')).state(),
    );
    expect(tail.map((e) => e.version)).toEqual([1, 2]);
    expect(tail[1].ops[0].cites).toContainEqual(
      expect.objectContaining({ origin: tail[0].origin, hlc: tail[0].hlc }),
    );
    seen.length = 0;

    const a = peer(relay, 'wa', {
      outbox: { key: 'm:multi', store: disk, crossTab: 'off' },
    });
    await settle();

    expect(violations).toEqual([]); // e1 was already retained when the envelope citing it arrived
    expect(a.mesh.status()).toBe('live');
    expect(seen.map((e) => [e.origin, e.version])).toEqual([
      [tail[0].origin, 1],
      [tail[0].origin, 2],
    ]);

    const b = peer(relay, 'wb');
    await settle();
    expect(b.s().title).toBe('boot2'); // the whole chain landed, in order

    a.mesh.close();
    b.mesh.close();
    seeder.mesh.close();
  });

  it('mints new writes on the SAME origin above the version high-water, so they never collide with an acked mint the journal no longer holds', async () => {
    const seen: SeqEnvelope[] = [];
    const relay = createRelay({
      onCommit: (_r, env) => {
        seen.push(env);
      },
    });
    const { store: disk, backing } = memStore();
    await ackedBoot(relay, backing, 'm:A');
    let base = 0;
    let origin = '';
    // three more writes: the first still unacked, the next two acked before the reboot (so the
    // journal no longer holds them)
    await append(backing, 'm:A', (s) => {
      base = s.versionHigh;
      origin = s.origin as string;
      const at = (version: number, next: string): OpEnvelope => ({
        ...offlineEnv(),
        origin,
        instance: s.gen?.instance ?? '',
        version,
        ops: [
          {
            kind: 'set',
            path: ['title'],
            next,
            prev: 'init',
            cites: [],
            epoch: 0,
          },
        ],
      });
      return [
        [writeRecord(at(base + 1, 'restored'))],
        [writeRecord(at(base + 2, 'x'))],
        [{ k: 'acked', origin, version: base + 2 }],
        [writeRecord(at(base + 3, 'y'))],
        [{ k: 'acked', origin, version: base + 3 }],
      ];
    });
    seen.length = 0;

    const a = peer(relay, 'wa', {
      outbox: { key: 'm:A', store: disk, crossTab: 'off' },
    });
    await settle();
    expect(a.mesh.origin()).toBe(origin); // the journal's origin, continued
    a.s.v.set(9); // a fresh local write after boot
    await settle();

    // the restored write is resent VERBATIM, then the fresh write takes the next version above
    // the high-water: the acked versions the journal let go of are never minted again
    expect(seen.map((e) => [e.origin, e.version])).toEqual([
      [origin, base + 1],
      [origin, base + 4],
    ]);

    a.mesh.close();
  });

  it('drops (loudly) a persisted tail recorded under a different writer instead of resending it as this principal', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const seen: SeqEnvelope[] = [];
      const relay = createRelay({
        onCommit: (_r, env) => {
          seen.push(env);
        },
      });
      const { store: disk, backing } = memStore();
      await ackedBoot(relay, backing, 'm:F');
      let origin = '';
      await append(backing, 'm:F', (s) => {
        origin = s.origin as string;
        return [
          [
            writeRecord({
              ...offlineEnv(),
              origin,
              instance: s.gen?.instance ?? '',
              version: s.versionHigh + 1,
              writer: 'someone-else',
            }),
          ],
        ];
      });
      seen.length = 0;

      const a = peer(relay, 'wa', {
        outbox: { key: 'm:F', store: disk, crossTab: 'off' },
      });
      await settle();

      expect(a.mesh.status()).toBe('live'); // stale disk is not a policy tripwire — no eject
      expect(a.s().title).toBe('init'); // the foreign write was not applied
      expect(a.mesh.health().droppedOfflineWrites).toBe(1); // and the loss is surfaced
      expect(seen.some((e) => e.origin === origin)).toBe(false); // never resent under this principal

      a.mesh.close();
    } finally {
      warn.mockRestore();
    }
  });

  it('a saved write the narrowed local policy rejects is dropped and counted; the boot stays live, the legal writes land, and the rejected one is listed and never pending again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const seen: SeqEnvelope[] = [];
      const relay = createRelay({
        onCommit: (_r, env) => {
          seen.push(env);
        },
      });
      const { store: disk, backing } = memStore();
      await ackedBoot(relay, backing, 'm:P');
      let base = 0;
      let origin = '';
      await append(backing, 'm:P', (s) => {
        base = s.versionHigh;
        origin = s.origin as string;
        const instance = s.gen?.instance ?? '';
        const legal = { ...offlineEnv(), origin, instance, version: base + 1 }; // sets title, still allowed
        const violating: OpEnvelope = {
          ...offlineEnv(),
          origin,
          instance,
          version: base + 2,
          ops: [
            {
              kind: 'set',
              path: ['v'],
              next: 99,
              prev: 0,
              cites: [],
              epoch: 0,
            },
          ],
        };
        return [[writeRecord(legal)], [writeRecord(violating)]];
      });
      seen.length = 0;

      // the app's policy narrowed between boots (same policyVersion): 'v' is not writable
      const a = peer(relay, 'wa', {
        policy: { canWrite: (_ctx, path) => path[0] !== 'v' },
        outbox: { key: 'm:P', store: disk, crossTab: 'off' },
      });
      await settle();

      expect(a.mesh.status()).toBe('live');
      expect(a.mesh.health().droppedOfflineWrites).toBe(1);
      expect(a.s().title).toBe('offline');
      expect(a.s().v).not.toBe(99);
      await a.mesh.whenAcked();
      expect(a.mesh.acked()).toBe(true);
      expect(
        seen.filter((e) => e.origin === origin).map((e) => e.version),
      ).toEqual([base + 1]);
      // the rejected write is listed as not stored, and the journal never holds it as pending again
      expect(a.mesh.unstored().map((u) => [u.env.version, u.reason])).toEqual([
        [base + 2, 'incompatible'],
      ]);
      a.mesh.close();
      await settle();
      expect(
        pendingEnvelopes((await storedJournal(backing, 'm:P')).state()),
      ).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('drops (loudly) a persisted tail recorded under a stale policyVersion pin instead of a boot-eject loop', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const seen: SeqEnvelope[] = [];
      const relay = createRelay({
        onCommit: (_r, env) => {
          seen.push(env);
        },
      });
      const { store: disk, backing } = memStore();
      await ackedBoot(relay, backing, 'm:V');
      let origin = '';
      await append(backing, 'm:V', (s) => {
        origin = s.origin as string;
        return [
          [
            writeRecord({
              ...offlineEnv(),
              origin,
              instance: s.gen?.instance ?? '',
              version: s.versionHigh + 1,
              policyVersion: 3, // recorded under an older pin
            }),
          ],
        ];
      });
      seen.length = 0;

      const a = peer(relay, 'wa', {
        outbox: { key: 'm:V', store: disk, crossTab: 'off' },
      });
      await settle();

      expect(a.mesh.status()).toBe('live'); // the relay would reject the stale pin — never resend it
      expect(a.mesh.health().droppedOfflineWrites).toBe(1);
      expect(seen.some((e) => e.origin === origin)).toBe(false);
      a.mesh.close();
    } finally {
      warn.mockRestore();
    }
  });

  it('a store with no persisted outbox boots clean and replicates through the deferred boot', async () => {
    const relay = createRelay();
    const { store: disk } = memStore();
    const a = peer(relay, 'wa', {
      outbox: { key: 'absent', store: disk, crossTab: 'off' },
    });
    await settle(); // deferred boot with an empty journal: a new origin, no restore

    a.s.title.set('live-write');
    await settle(); // A establishes the room with the write

    const b = peer(relay, 'wb');
    await settle();
    expect(b.s().title).toBe('live-write'); // normal replication works through the deferred boot

    a.mesh.close();
    b.mesh.close();
  });
});

describe('meshSync whenReady — assemble the local base before connecting', () => {
  it('holds the connection until whenReady resolves, and loads the outbox only after', async () => {
    const relay = createRelay();
    const order: string[] = [];
    const backing = new Map<string, unknown>();
    const disk = kvJournalStore({
      get: (k) => {
        // the journal reads several keys; the first read is when the load starts
        if (!order.includes('outbox-load')) order.push('outbox-load');
        return backing.get(k);
      },
      set: (k, v) => void backing.set(k, v),
      del: (k) => void backing.delete(k),
    });
    let release!: () => void;
    const ready = new Promise<void>((r) => (release = r));
    const a = peer(relay, 'wa', {
      whenReady: () => {
        order.push('ready-start');
        return ready.then(() => void order.push('ready-done'));
      },
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    await settle();
    expect(a.mesh.status()).toBe('connecting'); // gated: no connect yet
    expect(order).toEqual(['ready-start']); // and the outbox has not loaded

    release();
    await settle();
    expect(a.mesh.status()).toBe('live');
    expect(order).toEqual(['ready-start', 'ready-done', 'outbox-load']); // base, then outbox, then connect
    a.mesh.close();
  });

  it('the room supersedes the assembled base, while an outbox edit rebases on top (worker + outbox + mesh)', async () => {
    const relay = createRelay();
    const seeder = peer(relay, 'seed');
    await settle();
    seeder.s.title.set('room-title'); // the room's truth
    await settle();

    const backing = new Map<string, unknown>();
    const disk = plainDisk(backing);
    // an offline edit persisted in the outbox: sets v = 42
    await offlineBoot(backing, 'k', (s) => s.v.set(42));

    let release!: () => void;
    const ready = new Promise<void>((r) => (release = r));
    const a = peer(relay, 'wa', {
      whenReady: () => ready,
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    // an external source (a worker, say) fills the base while the connection is gated
    a.s.title.set('worker-base');
    a.s.v.set(7);
    release();
    await settle();

    const out = a.s();
    expect(out.title).toBe('room-title'); // the room supersedes the assembled base
    expect(out.v).toBe(42); // the outbox edit rebased on top of the room, not the base's 7

    a.mesh.close();
    seeder.mesh.close();
  });
});

describe('meshSync durable outbox — the generation rides with the tail', () => {
  it('stores the room generation, the floors state and the clock and version high-waters in the journal', async () => {
    const relay = createRelay();
    const { store: disk, backing } = memStore();
    const a = peer(relay, 'wa', {
      outbox: { key: 'm:P', store: disk, crossTab: 'off' },
    });
    await settle();
    a.s.title.set('written');
    await settle();
    a.mesh.close();
    await settle();
    const kept = (await storedJournal(backing, 'm:P')).state();
    expect(kept.gen?.instance).toBe(relay.room('m')?.instance);
    expect(Array.isArray(kept.settled)).toBe(true);
    expect(kept.clockHigh).toEqual(
      expect.objectContaining({ p: expect.any(Number) }),
    );
    expect(kept.versionHigh).toBeGreaterThan(0);
  });

  it('a persisted tail from another generation meets an empty room: the seed carries it, nothing is refused', async () => {
    const elsewhere = createRelay();
    const relay = createRelay();
    const { store: disk, backing } = memStore();
    await ackedBoot(elsewhere, backing, 'm:A');
    await append(backing, 'm:A', (s) => [
      [
        writeRecord({
          ...offlineEnv(),
          origin: s.origin as string,
          instance: s.gen?.instance ?? '',
          version: s.versionHigh + 1,
        }),
      ],
    ]);
    const a = peer(relay, 'wa', {
      outbox: { key: 'm:A', store: disk, crossTab: 'off' },
    });
    await settle();
    expect(a.mesh.status()).toBe('live');
    // the room was EMPTY, so the boot seeded it with the local document, which holds the restored
    // edit, and the seed carries the tail: nothing is listed as not stored
    expect(a.mesh.unstored()).toEqual([]);
    const b = peer(relay, 'wb');
    await settle();
    expect(b.s().title).toBe('offline');
    a.mesh.close();
    b.mesh.close();
  });

  it('a persisted tail with no generation yet adopts the first one it meets and is admitted', async () => {
    const seen: SeqEnvelope[] = [];
    const relay = createRelay({
      onCommit: (_r, env) => {
        seen.push(env);
      },
    });
    const seeder = peer(relay, 'seed'); // the room exists, so the tail is sent as itself
    await settle();
    const { store: disk, backing } = memStore();
    await offlineBoot(backing, 'm:N', (s) => s.title.set('offline')); // instance '': written before any welcome
    const a = peer(relay, 'wa', {
      outbox: { key: 'm:N', store: disk, crossTab: 'off' },
    });
    await settle();
    expect(a.mesh.unstored()).toEqual([]);
    expect(
      seen.filter((e) => e.origin === a.mesh.origin()).map((e) => e.instance),
    ).toEqual([relay.room('m')?.instance]);
    const b = peer(relay, 'wb');
    await settle();
    expect(b.s().title).toBe('offline');
    a.mesh.close();
    b.mesh.close();
    seeder.mesh.close();
  });
});
