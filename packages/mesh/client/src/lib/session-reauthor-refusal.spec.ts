import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  pathPrefixAcl,
  type ClientMsg,
  type Relay,
} from '@mmstack/mesh-protocol';
import {
  createJournal,
  journalStore,
  store,
  storeJournalPort,
  type JournalStore,
  type OpEnvelope,
  type StoreOp,
  type WritableSignalStore,
} from '@mmstack/primitives/core';
import { meshSync, type MeshSyncOptions, type MeshSyncRef } from './mesh-sync';
import { heldConflicts } from './session-journal';
import {
  SESSION_JOURNAL_OPTIONS,
  sessionJournal,
  type SessionJournal,
} from './session-journal-handle';
import { directTransport, type MeshTransportFactory } from './transport';

type Doc = { title: string; v: number; meta: { n: number } };
const initial = (): Doc => ({ title: 'init', v: 0, meta: { n: 0 } });
type Tab = { s: WritableSignalStore<Doc>; mesh: MeshSyncRef<Doc> };
type Saved = { backing: Map<string, unknown>; acked: OpEnvelope };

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

// a store held in a map, through the journal's own adapter for a store of idb-keyval's shape
const plainDisk = (backing: Map<string, unknown>): JournalStore =>
  journalStore({
    get: (k) => backing.get(k),
    update: (k, f) => void backing.set(k, structuredClone(f(backing.get(k)))),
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

const openJournal = async (
  backing: Map<string, unknown>,
): Promise<SessionJournal> => {
  const j = createJournal(
    storeJournalPort(plainDisk(backing), 'k'),
    SESSION_JOURNAL_OPTIONS,
  );
  await j.load();
  return sessionJournal(j);
};

/** The journal a real tab leaves after one acked write, and that write's envelope. */
async function savedJournal(relay: Relay): Promise<Saved> {
  const backing = new Map<string, unknown>();
  const envs: OpEnvelope[] = [];
  const factory: MeshTransportFactory = () => {
    const inner = directTransport(relay, { writer: 'wa' })();
    return {
      ...inner,
      send: (msg: ClientMsg) => {
        if (msg.t === 'env') envs.push(msg.env);
        inner.send(msg);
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
  w.mesh.close();
  await settle();
  return { backing, acked: envs.at(-1) as OpEnvelope };
}

/**
 * The saved journal with one more write, held as a `citation` conflict and carrying `raws` as its
 * intent: what a tab leaves after a refusal it never answered.
 */
async function withConflict(
  saved: Saved,
  raws: readonly StoreOp[],
): Promise<Map<string, unknown>> {
  const backing = new Map(structuredClone([...saved.backing]));
  const journal = await openJournal(backing);
  const origin = journal.state().origin as string;
  const env: OpEnvelope = {
    ...saved.acked,
    version: 90,
    ops: [{ kind: 'set', path: ['v'], next: 1, cites: [], epoch: 0 }],
  };
  await journal.submit([{ k: 'write', env, intent: { raws, bump: false } }]);
  await journal.submit([
    { k: 'judged', origin, version: 90, verdict: 'citation' },
  ]);
  return backing;
}

type Booted = {
  t: Tab;
  sent: OpEnvelope[];
  backing: Map<string, unknown>;
};

async function bootFrom(
  relay: Relay,
  backing: Map<string, unknown>,
  over?: Partial<MeshSyncOptions>,
): Promise<Booted> {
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
    outbox: {
      key: 'k',
      store: plainDisk(backing),
      crossTab: 'off',
    },
    ...over,
  });
  await settle();
  return { t, sent, backing };
}

/** The conflicts held in the stored journal, read from a copy so the running tab's storage is untouched. */
const savedConflicts = async (
  backing: Map<string, unknown>,
): Promise<{ intent: { raws: unknown } | null }[]> =>
  heldConflicts(
    (await openJournal(new Map(structuredClone([...backing])))).durable(),
  );

describe('MeshConflict.reauthor on a batch the engine would refuse', () => {
  beforeEach(() => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1));
  });
  afterEach(() => vi.restoreAllMocks());

  it.each<[string, StoreOp[]]>([
    [
      'the same path twice',
      [
        { kind: 'set', path: ['v'], next: 5 },
        { kind: 'set', path: ['v'], next: 6 },
      ],
    ],
    [
      'a child under a deleted parent',
      [
        { kind: 'delete', path: ['meta'], prev: { n: 0 } },
        { kind: 'set', path: ['meta', 'n'], next: 7 },
      ],
    ],
  ])(
    'a restored conflict whose ops hold %s: reauthor() is false, sends nothing, the conflict stays held and saved, discard() still settles it',
    async (_label, raws) => {
      const relay = createRelay();
      const slot = await withConflict(await savedJournal(relay), raws);
      const { t, sent, backing } = await bootFrom(relay, slot);
      expect(t.mesh.status()).toBe('live');
      expect(t.mesh.conflicts()).toHaveLength(1);
      expect(await savedConflicts(backing)).toHaveLength(1);
      const before = t.s();
      const sentBefore = sent.length;

      let out: boolean | undefined;
      expect(() => (out = t.mesh.conflicts()[0].reauthor())).not.toThrow();
      expect(out).toBe(false);
      await settle();

      expect(sent).toHaveLength(sentBefore);
      expect(t.s()).toEqual(before);
      expect(t.mesh.status()).toBe('live');
      expect(t.mesh.conflicts()).toHaveLength(1);
      expect(t.mesh.conflicts()[0].intent.raws).toEqual(raws);
      expect(await savedConflicts(backing)).toHaveLength(1);
      expect((await savedConflicts(backing))[0].intent?.raws).toEqual(raws);

      t.mesh.conflicts()[0].discard();
      await settle();
      expect(t.mesh.conflicts()).toEqual([]);
      expect(await savedConflicts(backing)).toEqual([]);
      expect(sent).toHaveLength(sentBefore);
      t.mesh.close();
    },
  );

  it('a restored conflict whose ops are well-formed: reauthor() is true, writes them again and settles the conflict', async () => {
    const relay = createRelay();
    const raws: StoreOp[] = [
      { kind: 'set', path: ['v'], next: 5 },
      { kind: 'set', path: ['meta', 'n'], next: 7 },
    ];
    const slot = await withConflict(await savedJournal(relay), raws);
    const { t, sent, backing } = await bootFrom(relay, slot);
    expect(t.mesh.status()).toBe('live');
    expect(t.mesh.conflicts()).toHaveLength(1);
    expect(await savedConflicts(backing)).toHaveLength(1);
    const sentBefore = sent.length;

    expect(t.mesh.conflicts()[0].reauthor()).toBe(true);
    await settle();
    await t.mesh.whenAcked();

    expect(sent).toHaveLength(sentBefore + 1);
    expect(sent[sent.length - 1].ops.map((op) => op.path)).toEqual([
      ['v'],
      ['meta', 'n'],
    ]);
    expect(t.s()).toEqual({ title: 'acked', v: 5, meta: { n: 7 } });
    expect(t.mesh.conflicts()).toEqual([]);
    expect(await savedConflicts(backing)).toEqual([]);

    const late = tab('wz', directTransport(relay, { writer: 'wz' }));
    await settle();
    expect(late.s()).toEqual(t.s());
    late.mesh.close();
    t.mesh.close();
  });

  it.each<[string, (t: Tab) => void]>([
    ['closed', (t) => t.mesh.close()],
    [
      'ejected',
      (t) => {
        t.s.title.set('denied');
        TestBed.tick();
      },
    ],
  ])(
    'once the session is %s: reauthor() is false, sends nothing and leaves the conflict held; discard() records nothing either',
    async (state, end) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const relay = createRelay();
      const raws: StoreOp[] = [{ kind: 'set', path: ['v'], next: 5 }];
      const slot = await withConflict(await savedJournal(relay), raws);
      const { t, sent, backing } = await bootFrom(relay, slot, {
        policy: pathPrefixAcl([
          { prefix: ['v'], allow: () => true },
          { prefix: ['meta'], allow: () => true },
        ]),
      });
      expect(t.mesh.status()).toBe('live');
      expect(t.mesh.conflicts()).toHaveLength(1);
      end(t);
      await settle();
      expect(t.mesh.status()).toBe(state);
      const sentBefore = sent.length;
      const [conflict] = t.mesh.conflicts();

      expect(conflict.reauthor()).toBe(false);
      await settle();

      expect(sent).toHaveLength(sentBefore);
      expect(t.mesh.conflicts()).toHaveLength(1);
      expect(t.mesh.conflicts()[0].intent.raws).toEqual(raws);
      expect(t.s().v).toBe(0);

      // after the ending nothing is recorded: the conflict stays held, and stored for the next boot
      t.mesh.conflicts()[0].discard();
      await settle();
      expect(t.mesh.conflicts()).toHaveLength(1);
      expect(await savedConflicts(backing)).toHaveLength(1);
      expect(sent).toHaveLength(sentBefore);
      t.mesh.close();
    },
  );
});
