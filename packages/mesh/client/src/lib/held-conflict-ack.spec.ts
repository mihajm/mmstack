import { effect } from '@angular/core';
import { createWatch } from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  type ClientMsg,
  type Relay,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  createJournal,
  journalStore,
  createStoreContext,
  opSync,
  store,
  storeJournalPort,
  type JournalStore,
  type OpEnvelope,
  type OpLogDriver,
  type StoreOp,
  type WritableSignalStore,
} from '@mmstack/primitives/core';
import { agentSeat } from './agent-seat';
import { meshSync, type MeshSyncOptions, type MeshSyncRef } from './mesh-sync';
import { meshSession } from './session';
import { openSessionJournal, restoreEngine } from './session-boot';
import { floorAt } from './session-journal';
import {
  SESSION_JOURNAL_OPTIONS,
  sessionJournal,
} from './session-journal-handle';
import { directTransport, type MeshTransportFactory } from './transport';

type Doc = { title: string; v: number };
const initial = (): Doc => ({ title: 'init', v: 0 });

function scripted(room: string) {
  const sent: ClientMsg[] = [];
  let deliver: ((m: ServerMsg) => void) | undefined;
  const factory: MeshTransportFactory = () => {
    const cbs = new Set<(m: ServerMsg) => void>();
    deliver = (m) => {
      for (const cb of [...cbs]) cb(m);
    };
    return {
      send: (m) => sent.push(m),
      onMessage: (cb) => {
        cbs.add(cb);
        return () => cbs.delete(cb);
      },
      onClose: () => () => undefined,
      close: () => undefined,
    };
  };
  const envs = (): OpEnvelope[] =>
    sent.flatMap((m) => (m.t === 'env' ? [m.env] : []));
  const push = (m: ServerMsg): void => deliver?.(m);
  let seq = 5;
  const lastHello = () =>
    [...sent].reverse().find((m) => m.t === 'hello') as
      | Extract<ClientMsg, { t: 'hello' }>
      | undefined;
  return {
    factory,
    envs,
    // a first boot holds no state of the room: the answer to its hello is a snapshot
    welcome: () =>
      push({
        t: 'welcome',
        room,
        seq,
        instance: 'i1',
        lineage: 'L',
        index: 0,
        replayBase: 0,
        empty: false,
        rid: lastHello()?.rid,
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
      } as ServerMsg),
    drop: (
      env: OpEnvelope,
      reason: 'citation' | 'epoch-bump' | 'order' = 'citation',
    ) =>
      push({
        t: 'drop',
        room,
        origin: env.origin,
        version: env.version,
        instance: env.instance,
        reason,
        seq,
      }),
    echo: (env: OpEnvelope) =>
      push({ t: 'env', room, env: { ...env, seq: ++seq } }),
    // the room's data shape is newer than this client's: the hello is refused
    rejectSchema: () =>
      push({
        t: 'reject',
        room,
        reason: 'schema',
        rid: lastHello()?.rid,
      } as ServerMsg),
  };
}
type Wire = ReturnType<typeof scripted>;

const outcome = (p: Promise<void>) => {
  const box: { value?: string } = {};
  void p.then(
    () => (box.value = 'resolved'),
    (e: Error) => (box.value = `rejected:${e.message}`),
  );
  return box;
};
// a record lands, and what waits for it runs, a few turns after it is submitted
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise<void>((r) => setTimeout(r, 0));
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const microtaskDriver = (): OpLogDriver => (run) => {
  let scheduled = false;
  const w = createWatch(
    () => run(),
    (x) => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        x.run();
      });
    },
    false,
  );
  w.notify();
  return { destroy: () => w.destroy() };
};

/**
 * A bare session over a journal stored in `backing` (a reboot is a new one over the same backing);
 * every callback records what `acked()` reads at that moment.
 */
async function bare(backing = new Map<string, unknown>()) {
  const wire = scripted('r');
  const opened = await openSessionJournal({
    store: plainDisk(backing),
    key: 'k',
  });
  const journal = opened.journal;
  const doc = store<Doc>(initial(), createStoreContext());
  const sync = opSync(doc as never, {
    writer: 'w',
    origin: opened.origin,
    driver: microtaskDriver(),
    emissionFloor: (path) => floorAt(journal.state(), path),
  });
  restoreEngine(sync, journal);
  const seen: boolean[] = [];
  const told: number[] = [];
  const session = meshSession({
    room: 'r',
    writer: 'w',
    transport: wire.factory,
    sync,
    journal,
    policyVersion: 0,
    reauthor: (intent) => {
      seen.push(session.acked());
      sync.emitOps(intent.raws, { bump: intent.bump });
      seen.push(session.acked());
    },
    hooks: {
      onStatus: () => undefined,
      onChange: () => seen.push(session.acked()),
      onConflicts: (list) => {
        seen.push(session.acked());
        told.push(list.length);
      },
    },
  });
  // an own write is sent once its record is stored
  const write = async (patch: Partial<Doc>): Promise<OpEnvelope> => {
    doc.set({ ...doc(), ...patch });
    sync.flush();
    await flush();
    return wire.envs().at(-1)!;
  };
  const close = async (): Promise<void> => {
    session.close();
    await flush();
  };
  return { wire, session, sync, write, seen, told, backing, close };
}

async function heldBare() {
  const b = await bare();
  b.session.connect();
  b.wire.welcome();
  await flush();
  const env = await b.write({ title: 'a' });
  const early = outcome(b.session.whenAcked());
  b.wire.drop(env);
  await flush();
  return { ...b, early };
}

describe('meshSession: a held conflict is outstanding', () => {
  it('a waiter pending at the classification and a call made after it both reject with the cause', async () => {
    const { session, early } = await heldBare();
    expect(session.conflicts()).toHaveLength(1);
    // a held conflict is judged: nothing is pending, and nothing reads acknowledged either
    expect(session.hasUnacked()).toBe(false);
    expect(session.acked()).toBe(false);
    const late = outcome(session.whenAcked());
    await flush();
    expect(early.value).toBe('rejected:conflict: citation');
    expect(late.value).toBe('rejected:conflict: citation');
  });

  it('the oldest held conflict names the cause', async () => {
    const { session, write, wire } = await heldBare();
    const second = await write({ v: 1 });
    wire.drop(second, 'epoch-bump');
    await flush();
    expect(session.conflicts().map((c) => c.cause)).toEqual([
      'citation',
      'epoch-bump',
    ]);
    const late = outcome(session.whenAcked());
    await flush();
    expect(late.value).toBe('rejected:conflict: citation');
    session.conflicts()[0].discard();
    await flush();
    const next = outcome(session.whenAcked());
    await flush();
    expect(next.value).toBe('rejected:conflict: epoch-bump');
  });

  it('discarding the last held conflict reads acknowledged again', async () => {
    const { session } = await heldBare();
    session.conflicts()[0].discard();
    await flush();
    expect(session.acked()).toBe(true);
    const after = outcome(session.whenAcked());
    await flush();
    expect(after.value).toBe('resolved');
  });

  it('reauthor() never reads acknowledged before the replacement is in the tail, and reads acknowledged once it is echoed', async () => {
    const { session, wire, seen } = await heldBare();
    seen.length = 0;
    const sentBefore = wire.envs().length;
    expect(session.conflicts()[0].reauthor()).toBe(true);
    expect(session.conflicts()).toEqual([]);
    expect(session.hasUnacked()).toBe(true);
    const waiter = outcome(session.whenAcked());
    await flush();
    expect(seen.length).toBeGreaterThan(2);
    expect(seen).not.toContain(true);
    expect(wire.envs()).toHaveLength(sentBefore + 1);
    wire.echo(wire.envs().at(-1)!);
    await flush();
    expect(session.hasUnacked()).toBe(false);
    expect(waiter.value).toBe('resolved');
  });

  it('a terminal reason wins over a held conflict, also after the conflict is discarded', async () => {
    const { session } = await heldBare();
    session.close();
    const closed = outcome(session.whenAcked());
    session.conflicts()[0].discard();
    const discarded = outcome(session.whenAcked());
    await flush();
    expect(closed.value).toBe('rejected:closed');
    expect(discarded.value).toBe('rejected:closed');
    expect(session.acked()).toBe(false);
  });

  it('a refusal holds nothing: a pending waiter rejects, a later call resolves', async () => {
    const { session, wire, write } = await bare();
    session.connect();
    wire.welcome();
    await flush();
    const env = await write({ title: 'a' });
    const early = outcome(session.whenAcked());
    wire.drop(env, 'order');
    await flush();
    // later than the refusal's stored verdict, which rejects every waiter pending at that moment
    const late = outcome(session.whenAcked());
    await flush();
    expect(early.value).toBe('rejected:refused: order');
    expect(late.value).toBe('resolved');
    expect(session.hasUnacked()).toBe(false);
    expect(session.conflicts()).toEqual([]);
  });

  it('a restored conflict is outstanding from the moment the journal is loaded', async () => {
    const source = await bare();
    source.session.connect();
    source.wire.welcome();
    await flush();
    const env = await source.write({ title: 'a' });
    source.wire.drop(env);
    await flush();
    expect(source.session.conflicts()).toHaveLength(1);
    await source.close();

    const { session } = await bare(source.backing);
    expect(session.conflicts()).toHaveLength(1);
    expect(session.acked()).toBe(false);
    session.connect();
    expect(session.conflicts()).toHaveLength(1);
    expect(session.acked()).toBe(false);
    const late = outcome(session.whenAcked());
    await flush();
    expect(late.value).toBe('rejected:conflict: citation');
  });

  it('a boot that ends outdated before it told its restored conflict makes no notice at the ending; the list still reads it', async () => {
    const source = await bare();
    source.session.connect();
    source.wire.welcome();
    await flush();
    source.wire.drop(await source.write({ title: 'a' }));
    await flush();
    expect(source.told).toEqual([1]);
    await source.close();

    const { session, wire, told } = await bare(source.backing);
    const statuses: string[] = [];
    session.connect();
    wire.rejectSchema();
    await flush();
    statuses.push(session.status());
    expect(statuses).toEqual(['ejected']);
    expect(session.conflicts()).toHaveLength(1);
    expect(told).toEqual([]);
  });

  it('a waiter on a restored tail rejects at once when the loaded journal holds a conflict', async () => {
    const source = await bare();
    source.session.connect();
    source.wire.welcome();
    await flush();
    source.wire.drop(await source.write({ title: 'a' }));
    await flush();
    const pending = await source.write({ v: 1 });
    const tail = source.session.unackedEnvs();
    await source.close();
    expect(tail).toEqual([pending]);

    const { session } = await bare(source.backing);
    expect(session.unackedEnvs()).toEqual(tail);
    const early = outcome(session.whenAcked());
    await flush();
    expect(early.value).toBe('rejected:conflict: citation');
    session.connect();
    await flush();
    expect(early.value).toBe('rejected:conflict: citation');
  });
});

async function heldSeat() {
  const wire = scripted('w');
  const a = agentSeat<Doc>(initial(), {
    room: 'w',
    writer: 'a',
    transport: wire.factory,
  });
  await flush();
  wire.welcome();
  await flush();
  a.setAtPath('title', 'mine');
  await flush();
  const early = outcome(a.whenAcked());
  wire.drop(wire.envs().at(-1)!);
  await flush();
  return { a, wire, early };
}

describe('agentSeat: a held conflict is outstanding', () => {
  it('acked() is false while held; whenAcked() rejects with the cause before and after the classification', async () => {
    const { a, early } = await heldSeat();
    expect(a.conflicts()).toHaveLength(1);
    expect(a.acked()).toBe(false);
    const late = outcome(a.whenAcked());
    await flush();
    expect(early.value).toBe('rejected:conflict: citation');
    expect(late.value).toBe('rejected:conflict: citation');
    a.close();
  });

  it('discard() reads acknowledged again', async () => {
    const { a } = await heldSeat();
    a.conflicts()[0].discard();
    await flush();
    expect(a.acked()).toBe(true);
    const after = outcome(a.whenAcked());
    await flush();
    expect(after.value).toBe('resolved');
    a.close();
  });

  it('reauthor() reads unacknowledged until the replacement is echoed, then acknowledged', async () => {
    const { a, wire } = await heldSeat();
    expect(a.conflicts()[0].reauthor()).toBe(true);
    expect(a.conflicts()).toEqual([]);
    expect(a.acked()).toBe(false);
    await flush();
    expect(a.acked()).toBe(false);
    wire.echo(wire.envs().at(-1)!);
    await flush();
    expect(a.acked()).toBe(true);
    const after = outcome(a.whenAcked());
    await flush();
    expect(after.value).toBe('resolved');
    a.close();
  });

  it('a close with a conflict held rejects with the terminal reason', async () => {
    const { a } = await heldSeat();
    a.close();
    const after = outcome(a.whenAcked());
    await flush();
    expect(after.value).toBe('rejected:closed');
    expect(a.acked()).toBe(false);
  });
});

type Tab = { s: WritableSignalStore<Doc>; mesh: MeshSyncRef<Doc> };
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

async function heldTab(): Promise<{
  t: Tab;
  wire: Wire;
  early: { value?: string };
}> {
  const wire = scripted('m');
  const t = tab('wa', wire.factory);
  await settle();
  wire.welcome();
  await settle();
  t.s.title.set('mine');
  TestBed.tick();
  await settle();
  const early = outcome(t.mesh.whenAcked());
  wire.drop(wire.envs().at(-1)!);
  await settle();
  return { t, wire, early };
}

describe('meshSync: a held conflict is outstanding', () => {
  it('acked is false while held; whenAcked() rejects with the cause before and after the classification', async () => {
    const { t, early } = await heldTab();
    expect(t.mesh.conflicts()).toHaveLength(1);
    expect(t.mesh.acked()).toBe(false);
    const late = outcome(t.mesh.whenAcked());
    await flush();
    expect(early.value).toBe('rejected:conflict: citation');
    expect(late.value).toBe('rejected:conflict: citation');
    t.mesh.close();
  });

  it('discard() reads acknowledged again', async () => {
    const { t } = await heldTab();
    t.mesh.conflicts()[0].discard();
    await settle();
    expect(t.mesh.acked()).toBe(true);
    const after = outcome(t.mesh.whenAcked());
    await flush();
    expect(after.value).toBe('resolved');
    t.mesh.close();
  });

  it('reauthor() never reads acknowledged until the replacement is echoed', async () => {
    const { t, wire } = await heldTab();
    const seen: boolean[] = [];
    TestBed.runInInjectionContext(() =>
      effect(() => {
        seen.push(t.mesh.acked());
      }),
    );
    TestBed.tick();
    expect(t.mesh.conflicts()[0].reauthor()).toBe(true);
    seen.push(t.mesh.acked());
    TestBed.tick();
    expect(t.mesh.conflicts()).toEqual([]);
    await settle();
    expect(seen).not.toContain(true);
    wire.echo(wire.envs().at(-1)!);
    await settle();
    expect(seen.at(-1)).toBe(true);
    expect(t.mesh.acked()).toBe(true);
    t.mesh.close();
  });

  it('a close with a conflict held rejects with the terminal reason and stays unacknowledged after a discard', async () => {
    const { t } = await heldTab();
    t.mesh.close();
    t.mesh.conflicts()[0].discard();
    const after = outcome(t.mesh.whenAcked());
    await flush();
    expect(after.value).toBe('rejected:closed');
    expect(t.mesh.acked()).toBe(false);
  });
});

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

/**
 * A stored journal whose only own write that is not acked is a conflict carrying `raws`: a real
 * tab's journal after one acked write, with a write and its `citation` verdict appended.
 */
async function conflictJournal(
  relay: Relay,
  raws: readonly StoreOp[],
): Promise<Map<string, unknown>> {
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
  const j = createJournal(
    storeJournalPort(plainDisk(backing), 'k'),
    SESSION_JOURNAL_OPTIONS,
  );
  await j.load();
  const journal = sessionJournal(j);
  const origin = journal.state().origin as string;
  const env: OpEnvelope = {
    ...(envs.at(-1) as OpEnvelope),
    version: 90,
    ops: [{ kind: 'set', path: ['v'], next: 1, cites: [], epoch: 0 }],
  };
  await journal.submit([{ k: 'write', env, intent: { raws, bump: false } }]);
  await journal.submit([
    { k: 'judged', origin, version: 90, verdict: 'citation' },
  ]);
  return backing;
}

describe('meshSync: a restored conflict is outstanding', () => {
  beforeEach(() => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1));
  });
  afterEach(() => vi.restoreAllMocks());

  it('reads unacknowledged right after the boot, rejects with its cause, and discard() acknowledges', async () => {
    const relay = createRelay();
    const backing = await conflictJournal(relay, [
      { kind: 'set', path: ['v'], next: 5 },
    ]);
    const t = tab('wa', directTransport(relay, { writer: 'wa' }), {
      outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
    });
    await settle();
    expect(t.mesh.status()).toBe('live');
    expect(t.mesh.conflicts()).toHaveLength(1);
    expect(t.mesh.acked()).toBe(false);
    const late = outcome(t.mesh.whenAcked());
    await flush();
    expect(late.value).toBe('rejected:conflict: citation');
    t.mesh.conflicts()[0].discard();
    await settle();
    expect(t.mesh.acked()).toBe(true);
    await expect(t.mesh.whenAcked()).resolves.toBeUndefined();
    t.mesh.close();
  });

  it('reads unacknowledged before any welcome arrives', async () => {
    const relay = createRelay();
    const backing = await conflictJournal(relay, [
      { kind: 'set', path: ['v'], next: 5 },
    ]);
    const wire = scripted('m');
    const t = tab('wa', wire.factory, {
      outbox: { key: 'k', store: plainDisk(backing), crossTab: 'off' },
    });
    await settle();
    expect(t.mesh.status()).toBe('connecting');
    expect(t.mesh.conflicts()).toHaveLength(1);
    expect(t.mesh.acked()).toBe(false);
    t.mesh.close();
  });
});
