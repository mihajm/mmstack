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
  validateEnvelope,
  type OpEnvelope,
  type WritableSignalStore,
} from '@mmstack/primitives/core';
import { meshSync, type MeshSyncOptions, type MeshSyncRef } from './mesh-sync';
import { pendingEnvelopes } from './session-journal';
import { SESSION_JOURNAL_OPTIONS } from './session-journal-handle';
import { directTransport, type MeshTransportFactory } from './transport';
import { kvJournalStore } from './testing/journal-kv';

type Doc = Record<string, unknown>;
const initial = (): Doc => ({ title: 'init', v: 0, meta: { n: 1 } });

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

/** A direct transport that keeps every envelope it sends; `onSend` sees each one first. */
function recording(
  relay: Relay,
  writer: string,
  onSend?: (env: OpEnvelope) => void,
) {
  const sent: OpEnvelope[] = [];
  const factory: MeshTransportFactory = () => {
    const inner = directTransport(relay, { writer })();
    return {
      ...inner,
      send: (msg: ClientMsg) => {
        if (msg.t === 'env') {
          onSend?.(msg.env);
          sent.push(msg.env);
        }
        inner.send(msg);
      },
    };
  };
  return { factory, sent };
}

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

const sets = (env: OpEnvelope) =>
  env.ops
    .filter((op) => op.kind === 'set')
    .map((op) => ({ path: op.path, epoch: op.epoch }));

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
  return (await storedPending(backing))[0].origin;
}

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

const held = (t: Tab, fn: (d: Doc) => Doc): void => {
  t.s.update(fn);
  TestBed.tick();
};

describe('meshSync held boot: a hold whose net change is empty wrote nothing', () => {
  const undos: [string, (t: Tab) => void][] = [
    [
      'an edit undone',
      (t) => {
        held(t, (d) => ({ ...d, v: 7 }));
        held(t, (d) => ({ ...d, v: 0 }));
      },
    ],
    ['a replace with an equal value', (t) => held(t, () => initial())],
    [
      'an edit, an override that writes nothing, the edit undone',
      (t) => {
        held(t, (d) => ({ ...d, v: 7 }));
        t.mesh.sync.override(() => undefined);
        held(t, (d) => ({ ...d, v: 0 }));
      },
    ],
    [
      'an edit, an override that undoes its own write, the edit undone',
      (t) => {
        held(t, (d) => ({ ...d, title: 'x' }));
        t.mesh.sync.override(() => {
          held(t, (d) => ({ ...d, v: 4 }));
          held(t, (d) => ({ ...d, v: 0 }));
        });
        held(t, (d) => ({ ...d, title: 'init' }));
      },
    ],
  ];

  it.each(undos)(
    '%s, then the boot: nothing is sent for it and acked() reads true once the outbox has loaded',
    async (_l, write) => {
      const relay = createRelay();
      const other = await roomWithState(relay);
      const wire = recording(relay, 'wa');
      const { disk, open } = gatedDisk(new Map());
      const t = tab('wa', wire.factory, {
        outbox: { key: 'k', store: disk, crossTab: 'off' },
      });
      await settle();
      write(t);
      expect(t.mesh.acked()).toBe(false);
      open();
      await settle();
      expect(t.mesh.status()).toBe('live');
      expect(wire.sent).toEqual([]);
      expect(t.mesh.acked()).toBe(true);
      await expect(t.mesh.whenAcked()).resolves.toBeUndefined();
      expect(t.s()).toEqual(other.s());
      other.mesh.close();
      t.mesh.close();
    },
  );

  it.each(undos)(
    '%s, then close during the hold: once the read in flight settles on an empty journal, whenAcked() resolves and acked() is true',
    async (_l, write) => {
      const { disk, open } = gatedDisk(new Map());
      const t = tab('wa', silent, {
        outbox: { key: 'k', store: disk, crossTab: 'off' },
      });
      await settle();
      write(t);
      const barrier = t.mesh.whenAcked();
      t.mesh.close();
      // closed before its journal loaded: nothing is known yet, so nothing is claimed
      expect(t.mesh.acked()).toBe(false);
      open();
      await expect(barrier).resolves.toBeUndefined();
      await expect(t.mesh.whenAcked()).resolves.toBeUndefined();
      expect(t.mesh.acked()).toBe(true);
      expect(t.mesh.status()).toBe('closed');
    },
  );
});

describe('meshSync held boot: the hold keeps the order and the authority of what was written', () => {
  it.each<[string, (t: Tab) => void, boolean]>([
    ['a plain held write', (t) => held(t, (d) => ({ ...d, v: 3 })), false],
    [
      'an override during the hold',
      (t) => t.mesh.sync.override(() => held(t, (d) => ({ ...d, v: 3 }))),
      true,
    ],
    [
      'a commitScope during the hold, on a frontier from the waiting handle',
      (t) => {
        const seen = t.mesh.sync.captureFrontier();
        t.mesh.sync.commitScope(seen, () => held(t, (d) => ({ ...d, v: 3 })));
      },
      false,
    ],
  ])(
    '%s after a tail write of the same outbox under a max fold: the held write replaces it on every replica',
    async (_l, write, bumped) => {
      const expected = 3;
      const relay = createRelay();
      const other = await roomWithState(relay, maxOfV);
      const backing = new Map<string, unknown>();
      const tailOrigin = await offlineTail(
        backing,
        (d) => ({ ...d, v: 9 }),
        maxOfV,
      );
      const tailVersions = (await storedPending(backing)).map((e) => e.version);
      const wire = recording(relay, 'wa');
      const { disk, open } = gatedDisk(backing);
      const t = tab('wa', wire.factory, {
        ...maxOfV,
        outbox: { key: 'k', store: disk, crossTab: 'off' },
      });
      await settle();
      write(t);
      open();
      await settle();
      await t.mesh.whenAcked();
      const late = live(relay, 'wz', maxOfV);
      await settle();
      for (const x of [t, other, late]) expect(x.s()['v']).toBe(expected);
      expect(wire.sent.every((e) => e.origin === tailOrigin)).toBe(true);
      const fresh = wire.sent.filter((e) => !tailVersions.includes(e.version));
      expect(fresh).toHaveLength(1);
      expect(sets(fresh[0])).toEqual([{ path: ['v'], epoch: bumped ? 1 : 0 }]);
      late.mesh.close();
      other.mesh.close();
      t.mesh.close();
    },
  );

  it('an override whose callback throws during the hold: the error reaches the caller, its write is sent at boot bumped as its own segment', async () => {
    const relay = createRelay();
    const other = await roomWithState(relay);
    const wire = recording(relay, 'wa');
    const { disk, open } = gatedDisk(new Map());
    const t = tab('wa', wire.factory, {
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    await settle();
    const boom = new Error('boom');
    let caught: unknown;
    try {
      t.mesh.sync.override(() => {
        held(t, (d) => ({ ...d, v: 3 }));
        throw boom;
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(boom);
    expect(t.mesh.acked()).toBe(false);
    open();
    await settle();
    await t.mesh.whenAcked();
    expect(wire.sent.map(sets)).toEqual([[{ path: ['v'], epoch: 1 }]]);
    const late = live(relay, 'wz');
    await settle();
    for (const x of [t, other, late]) expect(x.s()['v']).toBe(3);
    late.mesh.close();
    other.mesh.close();
    t.mesh.close();
  });

  const throwingOverride = (t: Tab, write?: (d: Doc) => Doc): void => {
    expect(() =>
      t.mesh.sync.override(() => {
        if (write) t.s.update(write);
        throw new Error('boom');
      }),
    ).toThrow('boom');
  };
  const plainThrowPlain = (t: Tab): void => {
    held(t, (d) => ({ ...d, title: 'first' }));
    throwingOverride(t, (d) => ({ ...d, v: 5 }));
    held(t, (d) => ({ ...d, meta: { n: 4 } }));
  };
  const plainThrowPlainWire = [
    [{ path: ['title'], epoch: 0 }],
    [{ path: ['v'], epoch: 1 }],
    [{ path: ['meta', 'n'], epoch: 0 }],
  ];

  it('plain, an override that writes and throws, plain in one hold: three envelopes with epochs 0, 1, 0 in write order', async () => {
    const relay = createRelay();
    const other = await roomWithState(relay);
    const wire = recording(relay, 'wa');
    const { disk, open } = gatedDisk(new Map());
    const t = tab('wa', wire.factory, {
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    await settle();
    plainThrowPlain(t);
    open();
    await settle();
    await t.mesh.whenAcked();
    expect(wire.sent.map(sets)).toEqual(plainThrowPlainWire);
    const late = live(relay, 'wz');
    await settle();
    for (const x of [t, other, late]) {
      expect(x.s()).toEqual(t.s());
      expect(x.s()['v']).toBe(5);
      expect(x.s()['meta']).toEqual({ n: 4 });
    }
    late.mesh.close();
    other.mesh.close();
    t.mesh.close();
  });

  it.each<[string, (t: Tab) => void, unknown[]]>([
    ['on an empty hold', (t) => throwingOverride(t), []],
    [
      'between two plain edits',
      (t) => {
        held(t, (d) => ({ ...d, title: 'first' }));
        throwingOverride(t);
        held(t, (d) => ({ ...d, v: 2 }));
      },
      [
        [
          { path: ['title'], epoch: 0 },
          { path: ['v'], epoch: 0 },
        ],
      ],
    ],
  ])(
    'an override that throws after writing nothing, %s, leaves the hold as it was',
    async (_l, write, expected) => {
      const relay = createRelay();
      const other = await roomWithState(relay);
      const wire = recording(relay, 'wa');
      const { disk, open } = gatedDisk(new Map());
      const t = tab('wa', wire.factory, {
        outbox: { key: 'k', store: disk, crossTab: 'off' },
      });
      await settle();
      write(t);
      expect(t.mesh.acked()).toBe(false);
      open();
      await settle();
      await t.mesh.whenAcked();
      expect(wire.sent.map(sets)).toEqual(expected);
      expect(t.s()).toEqual(other.s());
      other.mesh.close();
      t.mesh.close();
    },
  );

  it('plain, an override that writes and throws, plain: a live handle and a held boot send the same epochs', async () => {
    const relay = createRelay();
    const other = await roomWithState(relay);
    const liveWire = recording(relay, 'wl');
    const started = tab('wl', liveWire.factory);
    await settle();
    expect(started.mesh.status()).toBe('live');
    plainThrowPlain(started);
    await started.mesh.whenAcked();
    started.mesh.close();
    await settle();

    const heldWire = recording(relay, 'wa');
    const { disk, open } = gatedDisk(new Map());
    const t = tab('wa', heldWire.factory, {
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    await settle();
    plainThrowPlain(t);
    open();
    await settle();
    await t.mesh.whenAcked();

    expect(liveWire.sent.map(sets)).toEqual(plainThrowPlainWire);
    expect(heldWire.sent.map(sets)).toEqual(liveWire.sent.map(sets));
    other.mesh.close();
    t.mesh.close();
  });

  it.each<[string, (t: Tab) => void, unknown]>([
    [
      'replaces the parent of an earlier child',
      (t) => {
        held(t, (d) => ({ ...d, meta: { n: 4 } }));
        t.mesh.sync.override(() => held(t, (d) => ({ ...d, meta: 'flat' })));
        held(t, (d) => ({ ...d, meta: { n: 1, q: 2 } }));
      },
      { n: 1, q: 2 },
    ],
    [
      'deletes the parent of an earlier child',
      (t) => {
        held(t, (d) => ({ ...d, meta: { n: 4 } }));
        t.mesh.sync.override(() => held(t, (d) => ({ ...d, v: 5 })));
        held(t, ({ meta: _gone, ...rest }) => rest);
      },
      undefined,
    ],
    [
      'deletes, inside an override, the parent of an earlier child',
      (t) => {
        held(t, (d) => ({ ...d, meta: { n: 4 } }));
        t.mesh.sync.override(() => held(t, ({ meta: _gone, ...rest }) => rest));
      },
      undefined,
    ],
  ])(
    'a later held segment that %s: every replica reads meta as the store showed it before the boot',
    async (_l, write, meta) => {
      const relay = createRelay();
      const other = await roomWithState(relay);
      const { disk, open } = gatedDisk(new Map());
      const t = tab('wa', directTransport(relay, { writer: 'wa' }), {
        outbox: { key: 'k', store: disk, crossTab: 'off' },
      });
      await settle();
      write(t);
      expect(t.s()['meta']).toEqual(meta);
      open();
      await settle();
      await t.mesh.whenAcked();
      const late = live(relay, 'wz');
      await settle();
      for (const x of [t, other, late]) expect(x.s()['meta']).toEqual(meta);
      for (const x of [t, other, late]) expect('meta' in x.s()).toBe(!!meta);
      late.mesh.close();
      other.mesh.close();
      t.mesh.close();
    },
  );

  const threeSegments = (t: Tab): void => {
    held(t, (d) => ({ ...d, title: 'first' }));
    t.mesh.sync.override(() => held(t, (d) => ({ ...d, v: 5 })));
    held(t, (d) => ({ ...d, meta: { n: 4 } }));
  };
  const threeEnvelopes = (after = 0) => [
    { version: after + 1, sets: [{ path: ['title'], epoch: 0 }] },
    { version: after + 2, sets: [{ path: ['v'], epoch: 1 }] },
    { version: after + 3, sets: [{ path: ['meta', 'n'], epoch: 0 }] },
  ];

  it('plain, override, plain in one hold: three envelopes in order, all in the stored journal before the first is sent', async () => {
    const relay = createRelay();
    const other = await roomWithState(relay);
    const backing = new Map<string, unknown>();
    const tailOrigin = await offlineTail(backing, (d) => ({ ...d, v: 9 }));
    const tailVersions = (await storedPending(backing)).map((e) => e.version);
    let storedAtFirstSend: Map<string, unknown> | undefined;
    const wire = recording(relay, 'wa', () => {
      storedAtFirstSend ??= new Map(structuredClone([...backing]));
    });
    const { disk, open } = gatedDisk(backing);
    const t = tab('wa', wire.factory, {
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    await settle();
    threeSegments(t);
    open();
    await settle();
    await t.mesh.whenAcked();

    expect(wire.sent.every((e) => e.origin === tailOrigin)).toBe(true);
    const fresh = wire.sent.filter((e) => !tailVersions.includes(e.version));
    const after = Math.max(...tailVersions);
    expect(fresh.map((e) => ({ version: e.version, sets: sets(e) }))).toEqual(
      threeEnvelopes(after),
    );
    expect(
      (await storedPending(storedAtFirstSend ?? new Map())).map((e) =>
        tailVersions.includes(e.version) ? 'tail' : e.version,
      ),
    ).toEqual(['tail', after + 1, after + 2, after + 3]);
    const late = live(relay, 'wz');
    await settle();
    const doc = { ...initial(), title: 'first', v: 5, meta: { n: 4 } };
    for (const x of [t, other, late]) expect(x.s()).toEqual(doc);
    late.mesh.close();
    other.mesh.close();
    t.mesh.close();
  });

  it('a crash right after the boot keeps each held envelope, epochs kept, and the next boot continues its origin and carries them in the seed of the fresh room', async () => {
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
    threeSegments(crashed);
    open();
    await settle();
    const firstOrigin = crashed.mesh.origin();
    expect(
      (await storedPending(backing)).map((e) => ({
        version: e.version,
        sets: sets(e),
      })),
    ).toEqual(threeEnvelopes());
    dead = true;

    const wire = recording(relay, 'wa');
    const next = tab('wa', wire.factory, {
      outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
    });
    await settle();
    await next.mesh.whenAcked();
    expect(next.mesh.origin()).toBe(firstOrigin);
    // the fresh room is created by one seed, which carries the three held envelopes
    expect(
      wire.sent.map((e) => ({
        origin: e.origin,
        version: e.version,
        seed: e.seed,
      })),
    ).toEqual([{ origin: firstOrigin, version: 4, seed: true }]);
    expect(await storedPending(backing)).toEqual([]);
    const late = live(relay, 'wz');
    await settle();
    expect(late.s()).toEqual({
      ...initial(),
      title: 'first',
      v: 5,
      meta: { n: 4 },
    });
    late.mesh.close();
    next.mesh.close();
  });
});

describe('meshSync held boot: leaf adds over a restored child', () => {
  const leaves: Over = { emit: { added: 'leaves' } };

  it('re-adding a record whose child the restored tail also wrote: the boot stays live, every envelope is well-formed, every replica agrees', async () => {
    const relay = createRelay();
    const other = await roomWithState(relay, leaves);
    const backing = new Map<string, unknown>();
    const tailOrigin = await offlineTail(
      backing,
      (d) => ({ ...d, a: { b: 9 } }),
      leaves,
    );
    const tailVersions = (await storedPending(backing)).map((e) => e.version);
    const wire = recording(relay, 'wa');
    const { disk, open } = gatedDisk(backing);
    const t = tab('wa', wire.factory, {
      ...leaves,
      outbox: { key: 'k', store: disk, crossTab: 'off' },
    });
    await settle();
    held(t, (d) => ({ ...d, a: { b: 1 } }));
    t.mesh.sync.override(() => held(t, (d) => ({ ...d, z: 1 })));
    held(t, ({ a: _gone, ...rest }) => rest);
    t.mesh.sync.override(() => held(t, (d) => ({ ...d, z: 2 })));
    held(t, (d) => ({ ...d, a: { b: 2 } }));
    const barrier = t.mesh.whenAcked();
    open();
    await settle();
    await expect(barrier).resolves.toBeUndefined();
    expect(t.mesh.status()).toBe('live');

    for (const e of wire.sent) expect(validateEnvelope(e)).toBeNull();
    const opsOf = (e: OpEnvelope) =>
      e.ops.map((op) => `${op.kind}:${op.path.join('.')}`);
    expect(wire.sent.every((e) => e.origin === tailOrigin)).toBe(true);
    const tail = wire.sent.filter((e) => tailVersions.includes(e.version));
    expect(tail.map(opsOf)).toEqual([['set:a', 'set:a.b']]);
    const fresh = wire.sent.filter((e) => !tailVersions.includes(e.version));
    expect(fresh.map(opsOf)).toEqual([
      ['set:a', 'set:a.b'],
      ['set:z'],
      ['delete:a', 'clear:a.b'],
      ['set:z'],
      ['set:a', 'set:a.b'],
    ]);

    const late = live(relay, 'wz', leaves);
    await settle();
    expect(t.mesh.status()).toBe('live');
    expect(t.s()['z']).toBe(2);
    expect(t.s()['a']).toEqual({ b: 2 });
    expect(other.s()).toEqual(t.s());
    expect(late.s()).toEqual(t.s());
    late.mesh.close();
    other.mesh.close();
    t.mesh.close();
  });
});
