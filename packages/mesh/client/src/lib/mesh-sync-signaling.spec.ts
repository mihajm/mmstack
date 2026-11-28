import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  type ClientMsg,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import { store } from '@mmstack/primitives/core';
import { meshSync, type MeshSyncOptions } from './mesh-sync';
import { directTransport, type MeshTransportFactory } from './transport';

const peer = (
  transport: MeshTransportFactory,
  options: Partial<MeshSyncOptions> = {},
) =>
  TestBed.runInInjectionContext(() => {
    const s = store({ title: 'initial' });
    const mesh = meshSync(s, { room: 'm', writer: 'w', transport, ...options });
    return Object.assign(mesh, { store: s });
  });

async function settle() {
  for (let i = 0; i < 20; i++) {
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
    connected: () => receive !== undefined,
    // a welcome the test hands over answers the last hello, as the relay's would
    receive: (msg: ServerMsg) =>
      receive?.(
        msg.t === 'welcome' && msg.rid === undefined
          ? { ...msg, rid: lastRid(sent) }
          : msg,
      ),
    disconnect: () => disconnect?.(1006, ''),
  };
}

const lastRid = (sent: ClientMsg[]): number | undefined =>
  sent.flatMap((m) => (m.t === 'hello' ? [m.rid] : [])).at(-1);

const welcome = (members: string[], ice?: unknown): ServerMsg =>
  ({
    t: 'welcome',
    room: 'm',
    instance: 'i',
    lineage: 'L',
    index: 0,
    replayBase: 0,
    empty: false,
    mode: 'snapshot',
    seq: 1,
    peers: [],
    members,
    schemaVersion: 0,
    registers: [
      {
        path: [],
        siblings: [
          {
            kind: 'set',
            value: { title: 'initial' },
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
    ...(ice ? { ice } : {}),
  }) as unknown as ServerMsg;

const signal = (from: string, data: unknown = from): ServerMsg => ({
  t: 'signal',
  room: 'm',
  from,
  data,
});

const signalsOf = (seen: ServerMsg[]) =>
  seen.flatMap((m) => (m.t === 'signal' ? [m.from] : []));

describe('meshSync signaling port: the early-signal buffer', () => {
  it('hands nothing to a listener attached before any welcome', async () => {
    const socket = wire();
    const mesh = peer(socket.transport);
    await settle();
    const seen: ServerMsg[] = [];
    mesh.signaling.onMessage((m) => seen.push(m));
    expect(seen).toEqual([]);
    mesh.close();
  });

  it('a close before any welcome retires no member', async () => {
    const socket = wire();
    const mesh = peer(socket.transport);
    await settle();
    const seen: ServerMsg[] = [];
    mesh.signaling.onMessage((m) => seen.push(m));
    mesh.close();
    expect(seen).toEqual([]);
  });

  it('keeps the welcome ICE servers across later frames', async () => {
    const socket = wire();
    const mesh = peer(socket.transport);
    await settle();
    const ice = [{ urls: 'stun:example.org' }];
    socket.receive(welcome(['a'], ice));
    socket.receive({ t: 'member', room: 'm', origin: 'b' });
    socket.receive(signal('a'));
    expect(mesh.signaling.iceServers?.()).toEqual(ice);
    mesh.close();
  });

  it('a departure drops only the leaver: frames held from peers still in the room are delivered', async () => {
    const socket = wire();
    const mesh = peer(socket.transport);
    await settle();
    socket.receive(welcome(['a', 'b']));
    socket.receive(signal('a'));
    socket.receive(signal('b'));
    socket.receive({ t: 'member', room: 'm', origin: 'a', gone: true });
    const seen: ServerMsg[] = [];
    mesh.signaling.onMessage((m) => seen.push(m));
    expect(signalsOf(seen)).toEqual(['b']);
    mesh.close();
  });

  it('a join for an origin that takes over on a new socket drops its stale held frames', async () => {
    const socket = wire();
    const mesh = peer(socket.transport);
    await settle();
    socket.receive(welcome(['a', 'b']));
    socket.receive(signal('a', 'old-offer'));
    socket.receive(signal('b'));
    socket.receive({ t: 'member', room: 'm', origin: 'a' });
    socket.receive(signal('a', 'new-offer'));
    const seen: ServerMsg[] = [];
    mesh.signaling.onMessage((m) => seen.push(m));
    expect(seen.flatMap((m) => (m.t === 'signal' ? [m.data] : []))).toEqual([
      'b',
      'new-offer',
    ]);
    mesh.close();
  });

  it('clears held frames on a socket drop, so a listener attached before the next welcome gets none', async () => {
    vi.useFakeTimers();
    try {
      const socket = wire();
      const mesh = peer(socket.transport);
      await settle();
      await settle();
      socket.receive(welcome(['a']));
      socket.receive(signal('a'));
      socket.disconnect();
      const seen: ServerMsg[] = [];
      mesh.signaling.onMessage((m) => seen.push(m));
      expect(signalsOf(seen)).toEqual([]);
      mesh.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('the buffer serves only the first listener: a reconnect does not re-arm it for a second one', async () => {
    vi.useFakeTimers();
    try {
      const socket = wire();
      const mesh = peer(socket.transport);
      await settle();
      await settle();
      socket.receive(welcome(['a']));
      const first: ServerMsg[] = [];
      mesh.signaling.onMessage((m) => first.push(m));
      socket.disconnect();
      await vi.advanceTimersByTimeAsync(1000);
      socket.receive(welcome(['a']));
      socket.receive(signal('a'));
      expect(signalsOf(first)).toEqual(['a']);
      const second: ServerMsg[] = [];
      mesh.signaling.onMessage((m) => second.push(m));
      expect(signalsOf(second)).toEqual([]);
      mesh.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('the unsubscribe from onMessage stops delivery', async () => {
    const socket = wire();
    const mesh = peer(socket.transport);
    await settle();
    socket.receive(welcome(['a']));
    const seen: ServerMsg[] = [];
    const off = mesh.signaling.onMessage((m) => seen.push(m));
    socket.receive(signal('a'));
    off();
    socket.receive(signal('a'));
    expect(signalsOf(seen)).toEqual(['a']);
    mesh.close();
  });
});

describe('meshSync before the session exists', () => {
  const held = () => {
    let ready!: () => void;
    const whenReady = () => new Promise<void>((r) => (ready = r));
    return { whenReady, ready: () => ready() };
  };

  it('presence, signaling, declareReady and the sync surface are safe and well-formed', async () => {
    const relay = createRelay();
    const gate = held();
    const a = peer(directTransport(relay, { writer: 'a' }), {
      writer: 'a',
      whenReady: gate.whenReady,
    });
    expect(() => a.setPresence({ section: 'x' })).not.toThrow();
    expect(() =>
      a.signaling.send({ t: 'signal', room: 'm', to: 'b', data: 1 }),
    ).not.toThrow();
    expect(() => a.declareReady(true)).not.toThrow();
    expect(a.sync.captureFrontier()).toEqual({ seq: 0 });
    expect(a.sync.liveUnder([])).toEqual([]);
    expect(a.sync.liveAt(['title'])).toEqual([]);
    expect(a.sync.appliedFrontier()).toEqual({});

    await settle();
    gate.ready();
    await settle();
    expect(a.status()).toBe('live');
    const b = peer(directTransport(relay, { writer: 'b' }), { writer: 'b' });
    await settle();
    expect(b.peers()).toEqual([
      expect.objectContaining({ writer: 'a', data: { section: 'x' } }),
    ]);
    a.close();
    b.close();
  });

  it('a rejecting whenReady is treated as ready', async () => {
    const relay = createRelay();
    const a = peer(directTransport(relay, { writer: 'a' }), {
      writer: 'a',
      whenReady: () => Promise.reject(new Error('x')),
    });
    await settle();
    expect(a.status()).toBe('live');
    a.close();
  });

  it('a close while whenReady is pending stops the boot: no hello is ever sent', async () => {
    const socket = wire();
    const gate = held();
    const a = peer(socket.transport, { whenReady: gate.whenReady });
    await settle();
    a.close();
    gate.ready();
    await settle();
    expect(a.status()).toBe('closed');
    expect(socket.connected()).toBe(false);
    expect(socket.sent).toEqual([]);
  });
});
