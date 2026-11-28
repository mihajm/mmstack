import { Injector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { createRelay, type Relay } from '@mmstack/mesh-protocol';
import { store } from '@mmstack/primitives/core';
import { pairHub } from './testing/pair-hub';
import { directTransport } from './transport';
import {
  webRtcMesh,
  type DataChannelLike,
  type PeerConnector,
  type WebRtcMeshOptions,
} from './webrtc-mesh';

type State = { title: string; nested: { a: number; b: number } };
const initial = (): State => ({ title: 'init', nested: { a: 0, b: 0 } });

function fakeHub() {
  type Half = {
    channel: DataChannelLike;
    deliver(frame: string): void;
    fireOpen(): void;
    fireClose(): void;
    link(other: Half): void;
  };
  let parked: Half | null = null;

  const makeHalf = (): Half => {
    const messageCbs = new Set<(f: string) => void>();
    const openCbs = new Set<() => void>();
    const closeCbs = new Set<() => void>();
    const buffered: string[] = [];
    const inbound: string[] = [];
    let remote: Half | null = null;
    let open = false;
    const half: Half = {
      channel: {
        send: (frame) => {
          if (open && remote) remote.deliver(frame);
          else buffered.push(frame);
        },
        onMessage: (cb) => {
          for (const frame of inbound.splice(0)) cb(frame);
          messageCbs.add(cb);
          return () => messageCbs.delete(cb);
        },
        onOpen: (cb) => {
          if (open) cb();
          openCbs.add(cb);
          return () => openCbs.delete(cb);
        },
        onClose: (cb) => (closeCbs.add(cb), () => closeCbs.delete(cb)),
        close: () => {
          if (!open) return;
          open = false;
          remote?.fireClose();
          half.fireClose();
        },
      },
      deliver: (frame) => {
        if (messageCbs.size === 0) inbound.push(frame);
        else for (const cb of [...messageCbs]) cb(frame);
      },
      fireOpen: () => {
        open = true;
        const frames = buffered.splice(0);
        for (const cb of [...openCbs]) cb();
        for (const frame of frames) remote?.deliver(frame);
      },
      fireClose: () => {
        open = false;
        for (const cb of [...closeCbs]) cb();
      },
      link: (other) => {
        remote = other;
      },
    };
    return half;
  };

  const connector: PeerConnector = () => {
    const mine = makeHalf();
    if (parked) {
      const theirs = parked;
      parked = null;
      mine.link(theirs);
      theirs.link(mine);
      mine.fireOpen();
      theirs.fireOpen();
    } else {
      parked = mine;
    }
    return {
      channel: mine.channel,
      signal: () => undefined,
      close: () => mine.channel.close(),
    };
  };

  return { connector };
}

describe('webRtcMesh (P2P converging over linked channels)', () => {
  function peer(relay: Relay, hub: ReturnType<typeof fakeHub>, writer: string) {
    return TestBed.runInInjectionContext(() => {
      const s = store<State>(initial());
      const mesh = webRtcMesh(s, {
        room: 'p2p',
        writer,
        signaling: directTransport(relay, { writer }),
        connector: hub.connector,
      });
      return { s, mesh };
    });
  }

  const flush = () => TestBed.tick();

  it('two peers converge over data channels; the relay only signals', () => {
    const relay = createRelay();
    const hub = fakeHub();
    const a = peer(relay, hub, 'wa');
    const b = peer(relay, hub, 'wb');

    expect(a.mesh.status()).toBe('live');
    expect(b.mesh.status()).toBe('live');
    expect(a.mesh.peers().length).toBe(1);
    expect(b.mesh.peers().length).toBe(1);

    a.s.title.set('over-rtc');
    flush();
    expect(b.s().title).toBe('over-rtc');

    b.s.nested.b.set(2);
    a.s.nested.a.set(1);
    flush();
    expect(a.s()).toEqual(b.s());
    expect(a.s().nested).toEqual({ a: 1, b: 2 });

    expect(relay.room('p2p')!.seq).toBe(0);
  });

  it('a late joiner hydrates pairwise from the peer whose state covers it', () => {
    const relay = createRelay();
    const hub = fakeHub();
    const a = peer(relay, hub, 'wa');
    a.s.title.set('pre-existing');
    flush();

    const b = peer(relay, hub, 'wb');
    expect(b.s().title).toBe('pre-existing');
    b.s.title.set('and-back');
    flush();
    expect(a.s().title).toBe('and-back');
  });

  it('a dropped channel removes the peer and a re-link re-converges', () => {
    const relay = createRelay();
    const hub = fakeHub();
    const a = peer(relay, hub, 'wa');
    const b = peer(relay, hub, 'wb');
    expect(a.mesh.peers().length).toBe(1);

    b.mesh.close();
    expect(a.mesh.peers().length).toBe(0);

    a.s.title.set('while-b-gone');
    flush();

    const b2 = peer(relay, hub, 'wb');
    expect(a.mesh.peers().length).toBe(1);
    expect(b2.s().title).toBe('while-b-gone');
  });

  it('emit: a first suppression on a missing `lint` ships two anchors + ONE entry set over the peer link; absent ⇒ unchanged', () => {
    const LEAFY = new Set([
      '["lint"]',
      '["lint","rules"]',
      '["lint","suppress"]',
    ]);
    const addedPolicy = (path: readonly (string | number)[]) =>
      LEAFY.has(JSON.stringify(path))
        ? ('leaves' as const)
        : ('whole' as const);
    const entry = {
      rule: 'r1',
      path: ['x'],
      reason: 'why',
      by: 'agent',
      at: 1,
    };
    const sent = (leafy: boolean) => {
      const relay = createRelay();
      const hub = fakeHub();
      const frames: string[] = [];
      const recording: PeerConnector = (...args) => {
        const c = hub.connector(...args);
        return {
          ...c,
          channel: {
            ...c.channel,
            send: (f: string) => {
              frames.push(f);
              c.channel.send(f);
            },
          },
        };
      };
      type Doc = State & { lint?: Record<string, Record<string, unknown>> };
      const mk = (writer: string, connector: PeerConnector) =>
        TestBed.runInInjectionContext(() => {
          const s = store<Doc>(initial());
          webRtcMesh(s, {
            room: 'p2p-emit',
            writer,
            signaling: directTransport(relay, { writer }),
            connector,
            ...(leafy ? { emit: { added: addedPolicy } } : {}),
          });
          return s;
        });
      const a = mk('wa', recording);
      mk('wb', recording);
      flush();
      frames.length = 0;
      a.set({ ...a(), lint: { suppress: { k: entry } } });
      flush();
      return frames
        .map(
          (f) =>
            JSON.parse(f) as {
              t: string;
              env?: {
                origin: string;
                ops: { path: (string | number)[]; next?: unknown }[];
              };
            },
        )
        .flatMap((m) =>
          m.t === 'env' && m.env?.ops.some((o) => o.path[0] === 'lint')
            ? [m.env.ops.map((o) => ({ path: o.path, next: o.next }))]
            : [],
        );
    };
    const leafy = sent(true);
    expect(leafy.length).toBeGreaterThan(0);
    for (const ops of leafy)
      expect(ops).toEqual([
        { path: ['lint'], next: {} },
        { path: ['lint', 'suppress'], next: {} },
        { path: ['lint', 'suppress', 'k'], next: entry },
      ]);
    const plain = sent(false);
    expect(plain.length).toBeGreaterThan(0);
    for (const ops of plain)
      expect(ops).toEqual([
        { path: ['lint'], next: { suppress: { k: entry } } },
      ]);
  });
});

describe('webRtcMesh catch-up and channel separation', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  type Hub = ReturnType<typeof pairHub>;
  function peer(
    relay: Relay,
    hub: Hub,
    origin: string,
    extra: Partial<WebRtcMeshOptions> = {},
  ) {
    return TestBed.runInInjectionContext(() => {
      const s = store<State>(initial());
      const mesh = webRtcMesh(s, {
        room: 'p2p-catchup',
        writer: `w${origin}`,
        origin,
        signaling: directTransport(relay, { writer: `w${origin}` }),
        connector: hub.connectorFor(origin),
        ...extra,
      });
      return { s, mesh };
    });
  }
  const flush = () => TestBed.tick();
  const relink = (hub: Hub) => {
    hub.fail('a', 'b', 'both');
    flush();
  };
  const rebuild = () => {
    vi.advanceTimersByTime(2000);
    flush();
  };

  it('a side that is behind but has history hydrates on re-link', () => {
    const relay = createRelay();
    const hub = pairHub();
    const a = peer(relay, hub, 'a');
    const b = peer(relay, hub, 'b');
    a.s.title.set('a1');
    b.s.nested.b.set(1);
    flush();
    expect(b.s().title).toBe('a1');
    relink(hub);
    expect(a.mesh.peers()).toEqual([]);
    a.s.title.set('a2');
    flush();
    expect(b.s().title).toBe('a1');
    rebuild();
    expect(a.mesh.peers()).toEqual(['b']);
    expect(b.s()).toEqual({ title: 'a2', nested: { a: 0, b: 1 } });
    a.mesh.close();
    b.mesh.close();
  });

  it('two sides that each hold writes the other lacks keep their own on re-link', () => {
    const relay = createRelay();
    const hub = pairHub();
    const a = peer(relay, hub, 'a');
    const b = peer(relay, hub, 'b');
    relink(hub);
    a.s.title.set('only-a');
    b.s.nested.b.set(2);
    flush();
    rebuild();
    expect(a.mesh.peers()).toEqual(['b']);
    expect(a.s().title).toBe('only-a');
    expect(b.s().nested.b).toBe(2);
    a.mesh.close();
    b.mesh.close();
  });

  it('a side never hydrates from a state that lacks an envelope it holds', () => {
    const relay = createRelay();
    const hub = pairHub();
    const a = peer(relay, hub, 'a');
    const b = peer(relay, hub, 'b');
    const c = peer(relay, hub, 'c');
    hub.refuse('b', 'c', 1000);
    hub.fail('b', 'c', 'both');
    hub.fail('a', 'b', 'both');
    flush();
    c.s.title.set('from-c');
    b.s.nested.b.set(2);
    flush();
    expect(a.s().title).toBe('from-c');
    rebuild();
    expect(a.mesh.peers()).toContain('b');
    expect(a.s().title).toBe('from-c');
    expect(b.s().nested.b).toBe(2);
    for (const p of [a, b, c]) p.mesh.close();
  });

  it('frames on another channel of the same links never reach the mesh', () => {
    const relay = createRelay();
    const hub = pairHub();
    const held: string[] = [];
    let swallow = true;
    const tapping: PeerConnector = (o) => {
      const made = hub.connectorFor('a')(o);
      const mesh = made.channels!['mmstack-mesh'];
      const tapped = {
        ...mesh,
        send: (f: string) => (swallow ? void held.push(f) : mesh.send(f)),
      };
      return {
        ...made,
        channel: tapped,
        channels: { ...made.channels, 'mmstack-mesh': tapped },
      };
    };
    const channels = [{ label: 'x' }];
    const a = peer(relay, hub, 'a', { connector: tapping, channels });
    const b = peer(relay, hub, 'b', { channels });
    a.s.title.set('side');
    flush();
    const frame = held.find((f) => JSON.parse(f).t === 'env')!;
    expect(frame).toBeDefined();
    a.mesh.links.send('b', frame, 'x');
    expect(b.s().title).toBe('init');
    swallow = false;
    a.mesh.links.send('b', frame);
    expect(b.s().title).toBe('side');
    a.mesh.close();
    b.mesh.close();
  });

  it('a malformed frame from a peer is ignored and the mesh keeps syncing', () => {
    const relay = createRelay();
    const hub = pairHub();
    const a = peer(relay, hub, 'a');
    const b = peer(relay, hub, 'b');
    expect(() => a.mesh.links.send('b', 'not json{')).not.toThrow();
    a.s.title.set('after');
    flush();
    expect(b.s().title).toBe('after');
    a.mesh.close();
    b.mesh.close();
  });

  it('takes an explicit injector outside an injection context', () => {
    const relay = createRelay();
    const hub = pairHub();
    const s = TestBed.runInInjectionContext(() => store<State>(initial()));
    const a = webRtcMesh(s, {
      room: 'p2p-catchup',
      writer: 'wa',
      origin: 'a',
      signaling: directTransport(relay, { writer: 'wa' }),
      connector: hub.connectorFor('a'),
      injector: TestBed.inject(Injector),
    });
    const b = peer(relay, hub, 'b');
    s.title.set('explicit');
    flush();
    expect(b.s().title).toBe('explicit');
    a.close();
    b.mesh.close();
  });
});
