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

  it('two sides that each hold writes the other lacks both end with both on re-link', () => {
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
    expect(a.s()).toEqual({ title: 'only-a', nested: { a: 0, b: 2 } });
    expect(b.s()).toEqual(a.s());
    a.mesh.close();
    b.mesh.close();
  });

  it('a state that lacks an envelope this side holds is joined, and takes nothing away', () => {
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
    expect(a.s()).toEqual({ title: 'from-c', nested: { a: 0, b: 2 } });
    expect(b.s()).toEqual(a.s());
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

describe('webRtcMesh: peers catch up after what went wrong', () => {
  type Hub = ReturnType<typeof pairHub>;
  type Frame = {
    t: string;
    wm?: Record<string, number>;
    env?: { origin: string; version: number };
    state?: {
      wm: Record<string, number>;
      registers: { path: string[] }[];
    };
  };
  let errors: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    errors.mockRestore();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  /** A peer whose sends are recorded, and raise where `down` says so. */
  function peer(
    relay: Relay,
    hub: Hub,
    origin: string,
    extra: Partial<WebRtcMeshOptions> = {},
    doc = initial(),
  ) {
    const sent: { to: string; frame: Frame }[] = [];
    const wire = {
      sent,
      down: (_to: string, _frame: Frame): boolean => false,
    };
    const connector: PeerConnector = (o) => {
      const made = hub.connectorFor(origin)(o);
      const label = 'mmstack-mesh';
      const inner = made.channels?.[label] ?? made.channel;
      const channel: DataChannelLike = {
        ...inner,
        send: (f) => {
          const frame = JSON.parse(f) as Frame;
          if (wire.down(o.remote, frame)) throw new Error('send failed');
          sent.push({ to: o.remote, frame });
          inner.send(f);
        },
      };
      return { ...made, channel, channels: { [label]: channel } };
    };
    return TestBed.runInInjectionContext(() => {
      const s = store<State>(doc);
      const mesh = webRtcMesh(s, {
        room: 'p2p-mend',
        writer: `w${origin}`,
        origin,
        signaling: directTransport(relay, { writer: `w${origin}` }),
        connector,
        ...extra,
      });
      return { s, mesh, wire };
    });
  }
  const pass = (ms: number) => {
    vi.advanceTimersByTime(ms);
    TestBed.tick();
  };
  const once = (match: (to: string, f: Frame) => boolean) => {
    let isUsed = false;
    return (to: string, f: Frame) => !isUsed && match(to, f) && (isUsed = true);
  };
  const isEnv = (_to: string, f: Frame) => f.t === 'env';
  const end = (...peers: ReturnType<typeof peer>[]) => {
    for (const p of peers) p.mesh.close();
  };

  it('a peer that wrote before its first link opened takes nothing from the others', () => {
    const relay = createRelay();
    const hub = pairHub();
    hub.refuse('a', 'c', 1);
    hub.refuse('b', 'c', 1);
    const a = peer(relay, hub, 'a');
    const b = peer(relay, hub, 'b');
    a.s.nested.a.set(1);
    TestBed.tick();
    const c = peer(relay, hub, 'c');
    c.s.title.set('from-c');
    TestBed.tick();
    pass(120_000);
    a.s.nested.b.set(2);
    TestBed.tick();
    const all = { title: 'from-c', nested: { a: 1, b: 2 } };
    for (const p of [a, b, c]) expect(p.s()).toEqual(all);
    end(a, b, c);
  });

  it('a write whose send raised reaches that peer with no later write, and the others at once', () => {
    const relay = createRelay();
    const hub = pairHub();
    const [a, b, c] = ['a', 'b', 'c'].map((o) => peer(relay, hub, o));
    a.wire.down = once((to, f) => to === 'b' && isEnv(to, f));
    a.s.title.set('lost?');
    expect(() => TestBed.tick()).not.toThrow();
    expect(b.s().title).toBe('init');
    expect(c.s().title).toBe('lost?');
    expect(errors).toHaveBeenCalledTimes(1);
    pass(300);
    expect(b.s().title).toBe('lost?');
    end(a, b, c);
  });

  it('a later write shows that one is missing, and its writer is asked, also for its first', () => {
    const relay = createRelay();
    const hub = pairHub();
    const a = peer(relay, hub, 'a');
    const b = peer(relay, hub, 'b');
    a.wire.down = once(isEnv);
    a.s.title.set('first');
    TestBed.tick();
    a.s.nested.a.set(1);
    TestBed.tick();
    expect(b.s()).toEqual({ title: 'first', nested: { a: 1, b: 0 } });
    a.wire.down = once(isEnv);
    a.s.title.set('third');
    TestBed.tick();
    a.s.nested.a.set(2);
    TestBed.tick();
    expect(b.s()).toEqual({ title: 'third', nested: { a: 2, b: 0 } });
    end(a, b);
  });

  it('what a peer that left sent to only one of two reaches the other', () => {
    const relay = createRelay();
    const hub = pairHub();
    const [a, b, c] = ['a', 'b', 'c'].map((o) => peer(relay, hub, o));
    c.wire.down = (to, f) => to === 'b' && f.t !== 'uptodate';
    c.s.title.set('last-word');
    TestBed.tick();
    expect([a.s().title, b.s().title]).toEqual(['last-word', 'init']);
    c.mesh.close();
    expect(b.s().title).toBe('last-word');
    end(a, b);
  });

  it('a hole that is passed on is named, and filled by a peer that has the write', () => {
    const relay = createRelay();
    const hub = pairHub();
    const a = peer(relay, hub, 'a');
    const b = peer(relay, hub, 'b');
    // b never gets the first write, nor an answer
    a.wire.down = (to, f) =>
      to === 'b' && !(isEnv(to, f) && f.env?.version === 2);
    a.s.title.set('first');
    TestBed.tick();
    a.s.nested.a.set(1);
    TestBed.tick();
    expect(b.s()).toEqual({ title: 'init', nested: { a: 1, b: 0 } });
    hub.refuse('a', 'c', 1);
    const c = peer(relay, hub, 'c');
    expect(c.s()).toEqual({ title: 'init', nested: { a: 1, b: 0 } });
    const toC = b.wire.sent.filter(({ to }) => to === 'c');
    expect(toC.map(({ frame }) => frame.t)).toEqual(['hello', 'state', 'env']);
    expect(toC[1].frame.state?.wm).toEqual({ a: 0 });
    expect(toC[2].frame.env?.version).toBe(2);
    a.wire.down = () => false;
    pass(120_000);
    for (const p of [a, b, c])
      expect(p.s()).toEqual({ title: 'first', nested: { a: 1, b: 0 } });
    end(a, b, c);
  });

  it('a filled hole is not claimed as one any more', () => {
    const relay = createRelay();
    const hub = pairHub();
    const a = peer(relay, hub, 'a');
    const b = peer(relay, hub, 'b');
    a.wire.down = once(isEnv);
    a.s.title.set('first');
    TestBed.tick();
    a.s.nested.a.set(1);
    TestBed.tick();
    a.s.nested.b.set(1);
    TestBed.tick();
    const c = peer(relay, hub, 'c');
    const toC = b.wire.sent.filter(({ to }) => to === 'c');
    expect(toC[0].frame).toEqual({ t: 'hello', wm: { a: 3 } });
    end(a, b, c);
  });

  it('a write of a third peer stays in the registers when a state that lacks it is joined', () => {
    const relay = createRelay();
    const hub = pairHub();
    const [a, b, c] = ['a', 'b', 'c'].map((o) => peer(relay, hub, o));
    c.wire.down = (to) => to === 'b';
    c.s.title.set('from-c');
    TestBed.tick();
    b.wire.down = once(isEnv);
    b.s.nested.b.set(2);
    TestBed.tick();
    b.s.nested.a.set(1); // shows a that one is missing: b answers with a state that lacks c's write
    TestBed.tick();
    const d = peer(relay, hub, 'd');
    const { frame } = a.wire.sent.filter(
      ({ to, frame }) => to === 'd' && frame.t === 'state',
    )[0];
    expect(frame.state?.wm).toEqual({ b: 2, c: 1 });
    expect(
      frame.state?.registers.map(({ path }) => path.join('.')).sort(),
    ).toEqual(['nested.a', 'nested.b', 'title']);
    end(a, b, c, d);
  });

  it('a hello that claims more than this peer holds makes it ask', () => {
    const relay = createRelay();
    const hub = pairHub();
    const a = peer(relay, hub, 'a');
    const b = peer(relay, hub, 'b');
    b.wire.sent.length = 0;
    a.mesh.links.send('b', JSON.stringify({ t: 'hello', wm: { z: 3 } }));
    expect(b.wire.sent.map(({ frame }) => frame.t)).toEqual([
      'uptodate',
      'hello',
    ]);
    end(a, b);
  });

  it('a write passed on above a hole makes a peer ask the others for the rest', () => {
    const relay = createRelay();
    const hub = pairHub();
    const [a, b, c] = ['a', 'b', 'c'].map((o) => peer(relay, hub, o));
    a.s.title.set('x');
    TestBed.tick();
    const env = a.wire.sent.find(({ frame }) => frame.t === 'env')?.frame.env;
    c.wire.sent.length = 0;
    b.mesh.links.send(
      'c',
      JSON.stringify({ t: 'env', env: { ...env, origin: 'z', version: 2 } }),
    );
    expect(c.wire.sent).toEqual([
      { to: 'a', frame: { t: 'hello', wm: { a: 1, z: 0 } } },
    ]);
    end(a, b, c);
  });

  it('a peer that could not take a write in asks for it again', () => {
    const relay = createRelay();
    const hub = pairHub();
    let isBroken = true;
    const policies = (mayBreak: boolean) => [
      {
        path: 'title',
        merge: (_a: unknown, mine: unknown, theirs: unknown) => {
          if (mayBreak && isBroken) throw new Error('merge');
          return [mine, theirs].sort().join('+');
        },
      },
    ];
    const a = peer(relay, hub, 'a', { policies: policies(false) });
    const b = peer(relay, hub, 'b', { policies: policies(true) });
    a.s.title.set('A');
    b.s.title.set('B');
    expect(() => TestBed.tick()).not.toThrow();
    expect(a.s().title).toBe('A+B');
    expect(b.s().title).toBe('B');
    isBroken = false;
    pass(1000);
    expect(b.s().title).toBe('A+B');
    end(a, b);
  });

  it('a write that waits for the tick when the mesh closes is sent before the links go', () => {
    const relay = createRelay();
    const hub = pairHub();
    const a = peer(relay, hub, 'a');
    const b = peer(relay, hub, 'b');
    let held: Frame | undefined;
    b.wire.down = (to, f) => isEnv(to, f) && !!(held = f);
    b.s.nested.b.set(1);
    TestBed.tick();
    b.wire.down = () => false;
    a.s.title.set('last');
    b.mesh.links.send('a', JSON.stringify(held)); // taking it in takes the own write up first
    a.mesh.close();
    expect(b.s().title).toBe('last');
    end(b);
  });

  it('a send that never works is tried with a growing pause, and not after close', () => {
    const relay = createRelay();
    const hub = pairHub();
    const a = peer(relay, hub, 'a');
    const b = peer(relay, hub, 'b');
    let tries = 0;
    a.wire.down = (_to, f) => f.t !== 'hello' && ++tries > 0;
    a.s.title.set('never');
    TestBed.tick();
    for (let i = 0; i < 600; i++) pass(100);
    expect(tries).toBeGreaterThan(3);
    expect(tries).toBeLessThan(24);
    a.mesh.close();
    const after = tries;
    pass(60_000);
    expect(tries).toBe(after);
    end(b);
  });

  it.each([
    ['before it wrote', false],
    ['after it wrote', true],
  ])(
    'an origin used by an earlier page load ends the mesh loudly, %s',
    (_when, writes) => {
      const relay = createRelay();
      const hub = pairHub();
      const a = peer(relay, hub, 'a');
      const first = peer(relay, hub, 'tab');
      first.s.title.set('one');
      TestBed.tick();
      first.s.title.set('two');
      TestBed.tick();
      first.mesh.close();

      hub.refuse('a', 'tab', 1);
      const again = peer(relay, hub, 'tab');
      if (writes) {
        again.s.nested.a.set(7);
        TestBed.tick();
      }
      expect(errors).not.toHaveBeenCalled();
      pass(120_000);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls[0][0]).toContain(
        'a peer holds 2 writes of origin "tab"',
      );
      expect(again.mesh.peers()).toEqual([]);
      expect(a.mesh.peers()).toEqual([]);
      expect(a.s()).toEqual({ title: 'two', nested: { a: 0, b: 0 } });
      again.s.nested.b.set(8);
      TestBed.tick();
      expect(a.s().nested.b).toBe(0);
      end(a);
    },
  );

  it('sends the frames a peer of the version before knows, with the same fields', () => {
    const relay = createRelay();
    const hub = pairHub();
    const [a, b, c] = ['a', 'b', 'c'].map((o) => peer(relay, hub, o));
    a.wire.down = once(isEnv);
    a.s.title.set('x');
    TestBed.tick();
    a.s.title.set('y');
    TestBed.tick();
    pass(300);
    const fields: Record<string, string> = {
      hello: 't,wm',
      state: 'state,t',
      uptodate: 't',
      env: 'env,t',
    };
    const kinds = new Set<string>();
    for (const { frame } of [a, b, c].flatMap((p) => p.wire.sent)) {
      kinds.add(frame.t);
      expect(Object.keys(frame).sort().join()).toBe(fields[frame.t]);
    }
    expect([...kinds].sort()).toEqual(['env', 'hello', 'state', 'uptodate']);
    end(a, b, c);
  });
});
