import {
  computed,
  createEnvironmentInjector,
  EnvironmentInjector,
  PLATFORM_ID,
  signal,
  type WritableSignal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { store, toStore } from './store';
import {
  MESSAGE_BUS,
  MessageBus,
  tabSync,
  type StoreTabSyncOptions,
  type TabSyncBus,
} from './tab-sync';

type Msg = { t: string; to?: string; from?: string; [k: string]: unknown };

class Net {
  readonly log: { from: Bus; id: string; value: Msg }[] = [];
  private readonly buses = new Set<Bus>();
  add(b: Bus): void {
    this.buses.add(b);
  }
  broadcast(from: Bus, id: string, value: Msg): void {
    this.log.push({ from, id, value });
    for (const b of this.buses) if (b !== from) b.receive(id, value);
  }
  answersTo(origin: string): Msg[] {
    return this.log
      .map((e) => e.value)
      .filter(
        (m) => (m.t === 'state' || m.t === 'uptodate') && m.to === origin,
      );
  }
  sentBy(b: Bus): Msg[] {
    return this.log.filter((e) => e.from === b).map((e) => e.value);
  }
}

class Bus implements TabSyncBus {
  private readonly listeners = new Map<string, Set<(v: unknown) => void>>();
  private queue: [string, Msg][] | null = null;
  readonly subscribed: string[] = [];
  /** How many of the next posts raise, or which. */
  down: number | ((v: Msg) => boolean) = 0;
  constructor(readonly net: Net) {
    net.add(this);
  }
  subscribe<T>(id: string, cb: (v: T) => void) {
    this.subscribed.push(id);
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    const wrapped = (v: unknown) => cb(v as T);
    set.add(wrapped);
    return {
      unsub: () => void set?.delete(wrapped),
      post: (v: T) => {
        const msg = structuredClone(v) as Msg;
        const isDown =
          typeof this.down === 'function' ? this.down(msg) : this.down-- > 0;
        if (isDown) throw new Error('the bus is down');
        this.net.broadcast(this, id, msg);
      },
    };
  }
  post(id: string, value: Msg): void {
    this.net.broadcast(this, id, value);
  }
  hold(): void {
    this.queue ??= [];
  }
  release(): void {
    const q = this.queue ?? [];
    this.queue = null;
    for (const [id, v] of q) this.receive(id, v);
  }
  receive(id: string, value: Msg): void {
    if (this.queue) return void this.queue.push([id, value]);
    for (const l of [...(this.listeners.get(id) ?? [])]) l(value);
  }
}

type Doc = { title: string; x: number };
const base = (): Doc => ({ title: 'base', x: 0 });

function tab(net: Net, opt: Partial<StoreTabSyncOptions> = {}, init = base()) {
  const bus = new Bus(net);
  const injector = createEnvironmentInjector(
    [],
    TestBed.inject(EnvironmentInjector),
  );
  const s = tabSync(store(init, { injector }), {
    id: 'doc',
    injector,
    bus,
    ...opt,
  });
  const origin = () =>
    net.sentBy(bus).find((m) => m.t === 'hello')?.from as string;
  return { s, bus, injector, origin };
}

const advance = (ms: number) => {
  vi.advanceTimersByTime(ms);
  TestBed.tick();
};

function liveTab(net: Net, opt: Partial<StoreTabSyncOptions> = {}) {
  const t = tab(net, opt);
  advance(300);
  return t;
}

function foreignEnv(title: string) {
  const net = new Net();
  const t = liveTab(net);
  t.s.title.set(title);
  TestBed.tick();
  const env = net.sentBy(t.bus).find((m) => m.t === 'env');
  t.injector.destroy();
  if (!env) throw new Error('no envelope captured');
  return env;
}

function foreignState(title: string) {
  const net = new Net();
  const t = liveTab(net, { jitterMs: 0 });
  t.s.title.set(title);
  TestBed.tick();
  const raw = new Bus(net);
  raw.post('doc', {
    t: 'hello',
    proto: helloProto(net),
    from: 'probe',
    wm: {},
  });
  const state = net.answersTo('probe').find((m) => m.t === 'state');
  t.injector.destroy();
  if (!state) throw new Error('no state captured');
  return state;
}

function helloProto(net: Net): number {
  const hello = net.log.find((e) => e.value.t === 'hello');
  return hello?.value['proto'] as number;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('tabSync store mode: the join answer', () => {
  it('with two live responders exactly one answers a joiner', () => {
    const net = new Net();
    const a = liveTab(net);
    a.s.title.set('from-a');
    TestBed.tick();
    const c = tab(net);
    advance(300);
    expect(c.s().title).toBe('from-a');

    const b = tab(net);
    advance(300);
    expect(net.answersTo(b.origin())).toHaveLength(1);
    expect(b.s().title).toBe('from-a');
    for (const t of [a, b, c]) t.injector.destroy();
  });

  it('an uptodate answer ends the join at once: peer writes land without waiting for the timeout', () => {
    const net = new Net();
    const a = liveTab(net, { jitterMs: 0 });
    const b = tab(net);
    expect(net.answersTo(b.origin()).map((m) => m.t)).toEqual(['uptodate']);
    a.s.title.set('after-join');
    TestBed.tick();
    expect(b.s().title).toBe('after-join');
    a.injector.destroy();
    b.injector.destroy();
  });

  it('a state answer hydrates and ends the join at once', () => {
    const net = new Net();
    const a = liveTab(net, { jitterMs: 0 });
    a.s.title.set('before');
    TestBed.tick();
    const b = tab(net);
    expect(b.s().title).toBe('before');
    a.s.x.set(7);
    TestBed.tick();
    expect(b.s()).toEqual({ title: 'before', x: 7 });
    a.injector.destroy();
    b.injector.destroy();
  });

  it('a joining tab never answers another joiner', () => {
    const net = new Net();
    const a = liveTab(net);
    a.s.title.set('from-a');
    TestBed.tick();
    const b = tab(net, { jitterMs: 0 });
    const c = tab(net, { jitterMs: 0 });
    advance(300);
    expect(net.sentBy(b.bus).some((m) => m.t !== 'hello')).toBe(false);
    expect(c.s().title).toBe('from-a');
    for (const t of [a, b, c]) t.injector.destroy();
  });

  it('a live tab joins a late state answer with what it holds', () => {
    const net = new Net();
    const b = liveTab(net);
    b.s.x.set(5);
    TestBed.tick();
    const late = foreignState('other');
    new Bus(net).post('doc', { ...late, to: b.origin() });
    expect(b.s()).toEqual({ title: 'other', x: 5 });
    b.injector.destroy();
  });
});

describe('tabSync store mode: the join window', () => {
  it('keeps an envelope that arrives while joining and applies it when the join times out', () => {
    const env = foreignEnv('foreign');
    const net = new Net();
    const b = tab(net);
    new Bus(net).post('doc', env);
    expect(b.s().title).toBe('base');
    advance(300);
    expect(b.s().title).toBe('foreign');
    b.injector.destroy();
  });

  it('keeps an envelope that the hydrating snapshot lacks', () => {
    const env = foreignEnv('foreign');
    const net = new Net();
    const a = liveTab(net);
    a.s.x.set(1);
    TestBed.tick();
    const b = tab(net);
    a.bus.hold();
    new Bus(net).post('doc', env);
    advance(30);
    a.bus.release();
    advance(300);
    expect(net.answersTo(b.origin()).map((m) => m.t)).toEqual(['state']);
    expect(b.s()).toEqual({ title: 'foreign', x: 1 });
    a.injector.destroy();
    b.injector.destroy();
  });
});

describe('tabSync store mode: catching up', () => {
  let errors: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => errors.mockRestore());

  const write = (t: ReturnType<typeof tab>, doc: Partial<Doc>) => {
    t.s.update((d) => ({ ...d, ...doc }));
    TestBed.tick();
  };
  const end = (...tabs: ReturnType<typeof tab>[]) => {
    for (const t of tabs) t.injector.destroy();
  };

  it('a tab that went live without an answer takes the late one, and hands on no hole', () => {
    const net = new Net();
    const a = liveTab(net, { jitterMs: 0 });
    write(a, { title: 'early' });
    a.bus.hold();
    const b = liveTab(net, { jitterMs: 0 });
    expect(b.s().title).toBe('base');
    a.bus.release();
    expect(b.s().title).toBe('early');
    write(a, { x: 1 });
    a.bus.hold();
    const c = tab(net);
    advance(300);
    expect(c.s()).toEqual({ title: 'early', x: 1 });
    end(a, b, c);
  });

  it('a tab that lacks a write says so to the next tab, which gets it from the one that has it', () => {
    const net = new Net();
    const a = liveTab(net, { jitterMs: 0 });
    write(a, { title: 'early' });
    a.bus.hold();
    const b = liveTab(net, { jitterMs: 0 });
    write(a, { x: 1 }); // b hears of version 2 and asks; the answer waits
    expect(b.s()).toEqual({ title: 'base', x: 1 });
    const c = tab(net);
    advance(300);
    expect(c.s()).toEqual({ title: 'base', x: 1 });
    a.bus.release();
    advance(300);
    for (const t of [a, b, c]) expect(t.s()).toEqual({ title: 'early', x: 1 });
    end(a, b, c);
  });

  it('a tab that holds nothing does not silence the one that holds a write', () => {
    const net = new Net();
    const a = liveTab(net);
    write(a, { title: 'held' });
    const b = tab(net, { helloTimeoutMs: 1000 });
    const empty = new Bus(net);
    empty.post('doc', {
      t: 'uptodate',
      proto: helloProto(net),
      to: b.origin(),
    });
    expect(b.s().title).toBe('base');
    advance(30);
    expect(b.s().title).toBe('held');
    end(a, b);
  });

  it('a write whose post raised reaches the others with no later write', () => {
    const net = new Net();
    const a = liveTab(net);
    const b = liveTab(net);
    a.bus.down = 1;
    expect(() => write(a, { title: 'lost?' })).not.toThrow();
    expect(b.s().title).toBe('base');
    expect(errors).toHaveBeenCalledTimes(1);
    advance(300);
    expect(b.s().title).toBe('lost?');
    end(a, b);
  });

  it('a later write shows the others that one is missing, and they ask for it', () => {
    const net = new Net();
    const a = liveTab(net);
    const b = liveTab(net);
    write(a, { x: 1 });
    a.bus.down = 1;
    write(a, { title: 'missed' });
    write(a, { x: 2 });
    advance(30);
    expect(b.s()).toEqual({ title: 'missed', x: 2 });
    // the first write of an origin that is heard counts from 1
    const c = liveTab(net);
    c.bus.down = 1;
    write(c, { title: 'first' });
    write(c, { x: 3 });
    advance(100);
    for (const t of [a, b]) expect(t.s()).toEqual({ title: 'first', x: 3 });
    end(a, b, c);
  });

  it('a hello and an answer that raised are sent again', () => {
    const net = new Net();
    const a = liveTab(net);
    write(a, { title: 'held' });
    a.bus.down = (m) => m.t === 'state';
    const b = tab(net);
    advance(300);
    expect(b.s().title).toBe('base');
    a.bus.down = 0;
    advance(1000);
    expect(b.s().title).toBe('held');

    const bus = new Bus(net);
    bus.down = 1;
    const injector = createEnvironmentInjector(
      [],
      TestBed.inject(EnvironmentInjector),
    );
    const s = tabSync(store(base(), { injector }), {
      id: 'doc',
      injector,
      bus,
    });
    advance(300);
    advance(300);
    expect(s().title).toBe('held');
    injector.destroy();
    end(a, b);
  });

  it('two tabs that open together: the one that was asked while joining answers once live', () => {
    const net = new Net();
    const a = tab(net);
    write(a, { title: 'first' }); // nobody else is there yet
    const b = tab(net);
    advance(300);
    advance(300);
    expect(b.s().title).toBe('first');
    end(a, b);
  });

  it('keeps more own writes from before the answer than the replica remembers', () => {
    const net = new Net();
    const a = liveTab(net);
    write(a, { x: -1 });
    a.bus.hold();
    const b = tab(net, { helloTimeoutMs: 10_000 });
    b.bus.down = () => true;
    write(b, { title: 'mine' });
    for (let i = 0; i < 70; i++) write(b, { x: i });
    b.bus.down = 0;
    a.bus.release();
    advance(30);
    advance(1000);
    expect(b.s()).toEqual({ title: 'mine', x: 69 });
    expect(a.s()).toEqual(b.s());
    end(a, b);
  });

  const hellos = (net: Net, t: ReturnType<typeof tab>) =>
    net.sentBy(t.bus).filter((m) => m.t === 'hello');

  it.each(['live', 'joining'])(
    'a %s tab that hears another one being told more than it holds asks too',
    (phase) => {
      const state = foreignState('more');
      const net = new Net();
      const b = phase === 'live' ? liveTab(net) : tab(net);
      new Bus(net).post('doc', { ...state, to: 'another' });
      if (phase === 'joining') {
        expect(hellos(net, b)).toHaveLength(1);
        advance(300);
      }
      expect(hellos(net, b)).toHaveLength(2);
      // told the same again while it waits, it does not ask twice
      new Bus(net).post('doc', { ...state, to: 'another' });
      expect(hellos(net, b)).toHaveLength(2);
      end(b);
    },
  );

  it('a hole that shows while an answer is awaited is asked about after it', () => {
    const net = new Net();
    const a = liveTab(net);
    const b = liveTab(net);
    const c = liveTab(net);
    const before = hellos(net, b).length;
    for (const t of [a, c]) {
      t.bus.hold();
      t.bus.down = 1;
      write(t, { title: 'missed' });
      write(t, { x: t === a ? 1 : 2 });
    }
    expect(hellos(net, b)).toHaveLength(before + 1);
    new Bus(net).post('doc', {
      t: 'uptodate',
      proto: helloProto(net),
      to: b.origin(),
    });
    expect(hellos(net, b)).toHaveLength(before + 2);
    end(a, b, c);
  });

  it('once a hole is filled the tab says it holds all of it again', () => {
    const net = new Net();
    const a = liveTab(net);
    const b = liveTab(net);
    a.bus.down = 1;
    write(a, { title: 'missed' });
    write(a, { x: 1 });
    expect(hellos(net, b).at(-1)?.['wm']).toEqual({ [a.origin()]: 0 });
    advance(30);
    new Bus(net).post('doc', {
      t: 'hello',
      proto: helloProto(net),
      from: 'probe',
      wm: {},
    });
    a.injector.destroy();
    advance(30);
    const [answer] = net.answersTo('probe');
    expect(answer['state']).toMatchObject({ wm: { [a.origin()]: 2 } });
    end(b);
  });

  it('a new tab takes values nobody wrote from its first answer, also when it wrote itself', () => {
    const net = new Net();
    const a = tab(net, {}, { title: 'base', x: 9 });
    advance(300);
    write(a, { title: 'first' });
    advance(1);
    const b = tab(net);
    b.bus.down = 1;
    write(b, { title: 'mine' });
    advance(300);
    advance(300);
    expect(b.s()).toEqual({ title: 'mine', x: 9 });
    expect(a.s()).toEqual(b.s());
    end(a, b);
  });

  it('a tab that could not take a write in asks for it again', () => {
    const net = new Net();
    let isBroken = false;
    const policies = [
      {
        path: 'title',
        merge: (_a: unknown, mine: unknown) => {
          if (isBroken) throw new Error('merge');
          return mine;
        },
      },
    ];
    const a = liveTab(net, { policies });
    const b = liveTab(net, { policies });
    a.bus.hold();
    b.bus.hold();
    write(b, { title: 'B' });
    advance(1);
    write(a, { title: 'A' });
    isBroken = true;
    b.bus.release();
    expect(b.s().title).toBe('B');
    isBroken = false;
    a.bus.release();
    advance(300);
    advance(300);
    for (const t of [a, b]) expect(t.s().title).toBe('A');
    end(a, b);
  });

  it('a tab closed while the bus is back sends what it still holds', () => {
    const net = new Net();
    const a = liveTab(net);
    const b = liveTab(net);
    a.bus.down = 1;
    write(a, { title: 'last' });
    a.injector.destroy();
    expect(b.s().title).toBe('last');
    end(b);
  });

  it('a post that never works is tried with a growing pause, and said once per failure', () => {
    const net = new Net();
    const a = liveTab(net);
    let tries = 0;
    a.bus.down = (m) => m.t === 'env' && ++tries > 0;
    write(a, { title: 'never' });
    for (let i = 0; i < 600; i++) advance(100);
    expect(tries).toBeLessThan(12);
    expect(errors).toHaveBeenCalledTimes(1);
    end(a);
    const after = tries;
    advance(60_000);
    expect(tries).toBe(after);
  });

  it('sends the messages a tab of the version before knows, with the same fields', () => {
    const net = new Net();
    const a = liveTab(net);
    write(a, { x: 1 });
    a.bus.down = 1;
    write(a, { x: 2 });
    write(a, { x: 3 });
    const b = liveTab(net);
    write(b, { title: 'b' });
    const fields: Record<string, string> = {
      hello: 'from,proto,t,wm',
      state: 'proto,state,t,to',
      uptodate: 'proto,t,to',
      env: 'env,t',
    };
    for (const { value } of net.log)
      expect(Object.keys(value).sort().join()).toBe(fields[value.t]);
    end(a, b);
  });
});

describe('tabSync store mode: teardown', () => {
  it('a destroyed tab applies no remote writes', () => {
    const net = new Net();
    const a = liveTab(net);
    const b = tab(net);
    advance(300);
    a.injector.destroy();
    b.s.title.set('after');
    TestBed.tick();
    expect(a.s().title).toBe('base');
    b.injector.destroy();
  });

  it('a tab destroyed while joining never replays its buffered envelopes', () => {
    const env = foreignEnv('foreign');
    const net = new Net();
    const b = tab(net);
    new Bus(net).post('doc', env);
    b.injector.destroy();
    advance(300);
    expect(b.s().title).toBe('base');
  });

  it('a tab destroyed before its jittered answer never answers', () => {
    const net = new Net();
    const a = liveTab(net);
    const b = tab(net);
    a.injector.destroy();
    advance(300);
    expect(net.answersTo(b.origin())).toEqual([]);
    b.injector.destroy();
  });

  it('a local write still owed to the outbox reaches peers when the tab is destroyed', () => {
    const net = new Net();
    const a = liveTab(net);
    const b = tab(net);
    advance(300);
    a.bus.hold();
    b.s.x.set(5);
    TestBed.tick();
    a.s.title.set('last-word');
    a.bus.release();
    a.injector.destroy();
    TestBed.tick();
    expect(b.s()).toEqual({ title: 'last-word', x: 5 });
    b.injector.destroy();
  });
});

describe('tabSync: options and modes', () => {
  function signalTab(net: Net) {
    const bus = new Bus(net);
    const injector = createEnvironmentInjector(
      [{ provide: MESSAGE_BUS, useValue: bus }],
      TestBed.inject(EnvironmentInjector),
    );
    return { bus, injector };
  }

  it('the string shorthand is the channel id', () => {
    const net = new Net();
    const { bus, injector } = signalTab(net);
    const theme = injector.runInContext(() => tabSync(signal('a'), 'theme'));
    expect(bus.subscribed).toEqual(['theme']);
    new Bus(net).post('theme', 'b' as never);
    expect(theme()).toBe('b');
    injector.destroy();
  });

  it('on the server the signal is returned unsynced', () => {
    TestBed.configureTestingModule({
      providers: [{ provide: PLATFORM_ID, useValue: 'server' }],
    });
    const bus = new Bus(new Net());
    const subscribe = vi.spyOn(bus, 'subscribe');
    const sig = signal(1);
    const out = TestBed.runInInjectionContext(() =>
      tabSync(sig, { id: 'srv', bus }),
    );
    expect(out).toBe(sig);
    expect(subscribe).not.toHaveBeenCalled();
  });

  it('a readonly store is not synced and says so', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const net = new Net();
    const bus = new Bus(net);
    const src = signal({ v: 1 });
    TestBed.runInInjectionContext(() =>
      tabSync(toStore(computed(() => src())) as never, { id: 'ro', bus }),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('readonly'));
    src.set({ v: 2 });
    TestBed.tick();
    expect(net.log).toEqual([]);
    expect(bus.subscribed).toEqual([]);
    warn.mockRestore();
  });

  it('a plain signal syncs without a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const net = new Net();
    const bus = new Bus(net);
    const sig: WritableSignal<number> = signal(0);
    TestBed.runInInjectionContext(() => tabSync(sig, { id: 'plain', bus }));
    expect(warn).not.toHaveBeenCalled();
    sig.set(1);
    TestBed.tick();
    expect(net.log.map((e) => e.value)).toEqual([1]);
    warn.mockRestore();
  });

  it('id-less calls from different call sites get different channels', () => {
    const net = new Net();
    const { bus, injector } = signalTab(net);
    injector.runInContext(() => {
      expect(() => tabSync(signal(0))).not.toThrow();
      tabSync(signal(0));
    });
    expect(bus.subscribed).toHaveLength(2);
    expect(bus.subscribed[0]).not.toBe(bus.subscribed[1]);
    injector.destroy();
  });

  it('MessageBus closes its channel when its injector is destroyed', async () => {
    vi.useRealTimers();
    const env = createEnvironmentInjector(
      [],
      TestBed.inject(EnvironmentInjector),
    );
    const bus = env.runInContext(() => new MessageBus());
    const listener = vi.fn();
    bus.subscribe('closing', listener);
    env.destroy();
    const peer = new BroadcastChannel('mmstack-tab-sync-bus');
    peer.postMessage({ id: 'closing', value: 1 });
    await new Promise((r) => setTimeout(r, 20));
    peer.close();
    expect(listener).not.toHaveBeenCalled();
  });
});
