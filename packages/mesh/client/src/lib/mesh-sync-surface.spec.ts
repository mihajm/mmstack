import {
  createEnvironmentInjector,
  EnvironmentInjector,
  runInInjectionContext,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  type ClientMsg,
  type Relay,
  type SeqEnvelope,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  injectTransitionScope,
  provideTransitionScope,
  store,
} from '@mmstack/primitives/core';
import { setAtPath } from './agent-seat';
import { meshSync, type MeshSyncOptions } from './mesh-sync';
import { installFakeLocks } from './testing/fake-locks';
import { mapJournalStore } from './testing/journal-kv';
import { directTransport, type MeshTransportFactory } from './transport';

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

async function settle(): Promise<void> {
  for (let i = 0; i < 16; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
}

function wire() {
  let receive: ((msg: ServerMsg) => void) | undefined;
  let disconnect: ((code: number, reason: string) => void) | undefined;
  const sent: ClientMsg[] = [];
  const transport: MeshTransportFactory = () => ({
    send: (msg) => void sent.push(msg),
    onMessage: (cb) => {
      receive = cb;
      return () => undefined;
    },
    onClose: (cb) => {
      disconnect = cb;
      return () => undefined;
    },
    close: () => undefined,
  });
  return {
    transport,
    sent,
    // a welcome the test hands over answers the last hello, as the relay's would
    receive: (msg: ServerMsg) =>
      receive?.(
        msg.t === 'welcome' && msg.rid === undefined
          ? {
              ...msg,
              rid: sent.flatMap((m) => (m.t === 'hello' ? [m.rid] : [])).at(-1),
            }
          : msg,
      ),
    disconnect: () => disconnect?.(1006, ''),
  };
}

const welcome = {
  t: 'welcome',
  room: 'm',
  instance: 'i',
  lineage: 'L',
  index: 0,
  replayBase: 0,
  empty: false,
  mode: 'snapshot',
  seq: 3,
  peers: [],
  members: [],
  schemaVersion: 0,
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
} as unknown as ServerMsg;

describe('meshSync conflicts and reauthor', () => {
  it('a refused override is a held conflict; reauthor() writes it again as an override and settles it', async () => {
    let allow = false;
    const envs: SeqEnvelope[] = [];
    const relay = createRelay({
      policy: { canBump: () => allow },
      onCommit: (_room, env) => void envs.push(env),
    });
    const a = peer(relay, 'wa');
    await settle();
    const b = peer(relay, 'wb');
    await settle();
    expect(a.mesh.conflicts()).toEqual([]);
    a.mesh.sync.override(() => a.s.title.set('loud'));
    await settle();
    expect(a.mesh.conflicts().map((c) => c.cause)).toEqual(['epoch-bump']);
    expect(b.s().title).toBe('init');

    allow = true;
    expect(a.mesh.conflicts()[0].reauthor()).toBe(true);
    await settle();
    expect(a.mesh.conflicts()).toEqual([]);
    expect(b.s().title).toBe('loud');
    expect(envs.at(-1)!.ops[0].epoch).toBeGreaterThan(0);
    a.mesh.close();
    b.mesh.close();
  });
});

describe('meshSync compaction and readiness', () => {
  it('declareReady reaches the census and compaction() reports it', async () => {
    const relay = createRelay({
      policy: { verifyCitations: true },
      compaction: { consensus: true },
    });
    const a = peer(relay, 'wa');
    await settle();
    const b = peer(relay, 'wb');
    await settle();
    await settle();
    expect(a.mesh.compaction()?.ready).toEqual([]);
    a.mesh.declareReady(true);
    await settle();
    expect(a.mesh.compaction()?.ready).toEqual([a.mesh.origin()]);
    a.mesh.close();
    b.mesh.close();
  });
});

describe('meshSync fork and the sync surface', () => {
  it('fork rebase() re-observes the room, so the commit supersedes the edit it saw', async () => {
    const relay = createRelay();
    const a = peer(relay, 'wa');
    await settle();
    const b = peer(relay, 'wb');
    await settle();
    const proposal = b.mesh.fork();
    a.s.title.set('room-edit');
    await settle();
    proposal.rebase();
    setAtPath(proposal.store, 'title', 'reviewed');
    proposal.commit();
    await settle();
    expect(a.s().title).toBe('reviewed');
    expect(a.mesh.sync.liveAt(['title'])).toHaveLength(1);
    a.mesh.close();
    b.mesh.close();
  });

  it('fork discard() drops the staged edits and re-observes the room', async () => {
    const relay = createRelay();
    const a = peer(relay, 'wa');
    await settle();
    const b = peer(relay, 'wb');
    await settle();
    const proposal = b.mesh.fork();
    setAtPath(proposal.store, 'title', 'staged');
    a.s.title.set('room-edit');
    await settle();
    proposal.discard();
    expect(proposal.ops()).toEqual([]);
    expect(proposal.store().title).toBe('room-edit');
    setAtPath(proposal.store, 'title', 'after-discard');
    proposal.commit();
    await settle();
    expect(a.s().title).toBe('after-discard');
    expect(a.mesh.sync.liveAt(['title'])).toHaveLength(1);
    a.mesh.close();
    b.mesh.close();
  });

  it('captureFrontier, commitScope and liveAt work after boot', async () => {
    const relay = createRelay();
    const a = peer(relay, 'wa');
    await settle();
    const b = peer(relay, 'wb');
    await settle();
    await settle();
    const frontier = a.mesh.sync.captureFrontier();
    expect(frontier).toEqual(
      expect.objectContaining({ seq: expect.any(Number) }),
    );
    a.mesh.sync.commitScope(frontier, () => a.s.title.set('scoped'));
    await settle();
    expect(b.s().title).toBe('scoped');
    expect(a.mesh.sync.liveAt(['title'])).toHaveLength(1);
    a.mesh.close();
    b.mesh.close();
  });
});

describe('meshSync health and lifetime', () => {
  it('health reads offline while the socket is down', async () => {
    vi.useFakeTimers();
    try {
      const socket = wire();
      const mesh = TestBed.runInInjectionContext(() =>
        meshSync(store<State>(initial()), {
          room: 'm',
          writer: 'w',
          transport: socket.transport,
        }),
      );
      await settle();
      socket.receive(welcome);
      expect(mesh.health().status).toBe('live');
      socket.disconnect();
      expect(mesh.status()).toBe('reconnecting');
      expect(mesh.health().status).toBe('offline');
      mesh.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('destroying the injector closes the session and the room sees the member leave', async () => {
    const relay = createRelay();
    const a = peer(relay, 'wa');
    await settle();
    const child = createEnvironmentInjector(
      [],
      TestBed.inject(EnvironmentInjector),
    );
    const b = runInInjectionContext(child, () =>
      meshSync(store<State>(initial()), {
        room: 'm',
        writer: 'wb',
        transport: directTransport(relay, { writer: 'wb' }),
        injector: child,
      }),
    );
    await settle();
    expect(a.mesh.members()).toEqual([b.origin()]);
    child.destroy();
    expect(b.status()).toBe('closed');
    expect(a.mesh.members()).toEqual([]);
    a.mesh.close();
  });
});

describe('meshSync register: the connection in a transition scope', () => {
  const scoped = (
    register: MeshSyncOptions['register'],
    transport: MeshTransportFactory,
    over?: Partial<MeshSyncOptions>,
  ) => {
    const child = createEnvironmentInjector(
      [provideTransitionScope()],
      TestBed.inject(EnvironmentInjector),
    );
    return runInInjectionContext(child, () => {
      const scope = injectTransitionScope();
      const mesh = meshSync(store<State>(initial()), {
        room: 'm',
        writer: 'w',
        transport,
        injector: child,
        ...(register ? { register } : {}),
        ...over,
      });
      return { scope, mesh, child };
    });
  };

  it('without register the scope never sees the connection', () => {
    const socket = wire();
    const { scope, mesh, child } = scoped(undefined, socket.transport);
    expect(mesh.status()).toBe('connecting');
    expect(scope.pending()).toBe(false);
    child.destroy();
  });

  it("'track': pending while connecting and reconnecting, settled when live, never suspends", async () => {
    vi.useFakeTimers();
    try {
      const socket = wire();
      const { scope, mesh, child } = scoped('track', socket.transport);
      expect(scope.pending()).toBe(true);
      expect(scope.suspended('loading')).toBe(false);
      await settle();
      socket.receive(welcome);
      expect(mesh.status()).toBe('live');
      expect(scope.pending()).toBe(false);
      expect(scope.errored()).toEqual([]);
      socket.disconnect();
      expect(scope.pending()).toBe(true);
      expect(scope.suspended('loading')).toBe(false);
      child.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("'track': an eject reaches the scope as a failure", async () => {
    const socket = wire();
    const { scope, mesh, child } = scoped('track', socket.transport);
    await settle();
    socket.receive(welcome);
    socket.receive({ t: 'reject', room: 'm', reason: 'proto' } as ServerMsg);
    expect(mesh.status()).toBe('ejected');
    await expect(scope.settled()).resolves.toBe('error');
    child.destroy();
  });

  it("'suspend': suspends while connecting and reconnecting, holds a value once live", async () => {
    vi.useFakeTimers();
    try {
      const socket = wire();
      const { scope, child } = scoped('suspend', socket.transport);
      expect(scope.suspended('loading')).toBe(true);
      await settle();
      socket.receive(welcome);
      expect(scope.suspended('loading')).toBe(false);
      expect(scope.suspended('value')).toBe(false);
      socket.disconnect();
      expect(scope.suspended('loading')).toBe(true);
      child.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("'suspend': a tab waiting for the outbox lock suspends", async () => {
    const fake = installFakeLocks();
    try {
      const relay = createRelay();
      const backing = new Map<string, unknown>();
      const disk = mapJournalStore(backing);
      const owner = peer(relay, 'wa', { outbox: { key: 'k', store: disk } });
      await settle();
      const { scope, mesh, child } = fake.as(fake.tab(), () =>
        scoped('suspend', directTransport(relay, { writer: 'w' }), {
          outbox: { key: 'k', store: disk },
        }),
      );
      await settle();
      expect(mesh.status()).toBe('waiting');
      expect(scope.suspended('loading')).toBe(true);
      owner.mesh.close();
      child.destroy();
    } finally {
      fake.restore();
    }
  });
});
