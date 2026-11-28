import { askLock, lockBrokerNames, lockBrokerState } from './lock-broker';
import { installFakeLocks } from './testing/fake-locks';

type Fake = ReturnType<typeof installFakeLocks>;
type Mgr = {
  request(
    name: string,
    opts: object,
    cb: (lock: unknown) => unknown,
  ): Promise<unknown>;
};

const N = 'n';
const micro = async (k = 1) => {
  for (let i = 0; i < k; i++) await Promise.resolve();
};

/** Holds the lock through `m` until the returned function is called. */
const hold = (m: Mgr) => {
  let letGo!: () => void;
  let got = false;
  const done = m.request(N, { mode: 'exclusive' }, () => {
    got = true;
    return new Promise<void>((r) => (letGo = r));
  });
  return { done, got: () => got, letGo: () => letGo() };
};
/** A probe through `m`: what its callback was given. */
const probe = (m: Mgr) => {
  let lock: unknown = undefined;
  const done = m.request(N, { mode: 'exclusive', ifAvailable: true }, (l) => {
    lock = l;
  });
  return { done, lock: () => lock };
};

describe('the fake lock manager, against what three browsers do', () => {
  let fake: Fake;
  afterEach(() => fake.restore());

  it('a probe made right after the holder lets go is refused; one after its request settled is granted', async () => {
    fake = installFakeLocks();
    const other = fake.tab() as Mgr;
    const h = hold(other);
    await micro(3);
    expect(h.got()).toBe(true);
    h.letGo();
    const p = probe(fake.main as Mgr);
    await p.done;
    expect(p.lock()).toBeNull();
    await h.done;
    const q = probe(fake.main as Mgr);
    await q.done;
    expect(q.lock()).not.toBeNull();
  });

  for (const k of [1, 2])
    it(`a probe made ${k} microtask${k > 1 ? 's' : ''} after the holder lets go is still refused (no count of microtasks stands in for the request's settling)`, async () => {
      fake = installFakeLocks();
      const h = hold(fake.tab() as Mgr);
      await micro(3);
      h.letGo();
      await micro(k);
      const p = probe(fake.main as Mgr);
      await p.done;
      expect(p.lock()).toBeNull();
      await h.done;
    });

  it('judges in the order requests were made: a probe is refused while anything is queued, even with the lock free', async () => {
    fake = installFakeLocks({ manual: true });
    const a = hold(fake.main as Mgr);
    const b = hold(fake.tab() as Mgr);
    const p = probe(fake.tab() as Mgr);
    fake.judge();
    expect(fake.state(N)).toMatchObject({ held: 1, queued: [2] });
    expect(fake.state(N).unheard).toEqual([
      { n: 1, what: 'grant' },
      { n: 3, what: 'not' },
    ]);
    fake.hear(1);
    await micro();
    a.letGo();
    await micro(2);
    expect(fake.state(N)).toMatchObject({ held: 1, lettingGo: true });
    fake.free();
    expect(fake.state(N)).toMatchObject({ held: 2, queued: [] });
    expect(b.got()).toBe(false);
    fake.hear(2);
    expect(b.got()).toBe(true);
    fake.hear(3);
    await micro(2);
    expect(p.lock()).toBeNull();
    expect(fake.state(N).unheard).toEqual([
      { n: 1, what: 'settle' },
      { n: 3, what: 'settle' },
    ]);
  });

  it("a request's promise settles only when its settling is heard, after the freeing", async () => {
    fake = installFakeLocks({ manual: true });
    const a = hold(fake.main as Mgr);
    let settled = false;
    void a.done.then(() => (settled = true));
    fake.judge();
    fake.hear();
    await micro();
    a.letGo();
    await micro(3);
    expect(settled).toBe(false);
    fake.free();
    await micro(3);
    expect(settled).toBe(false);
    fake.settle(1);
    await micro();
    expect(settled).toBe(true);
  });

  it('a signal, a steal and a shared request throw', () => {
    fake = installFakeLocks();
    const m = fake.main as Mgr;
    const cb = () => undefined;
    expect(() => m.request(N, { signal: {} }, cb)).toThrow(/signal/);
    expect(() => m.request(N, { steal: true }, cb)).toThrow(/steal/);
    expect(() => m.request(N, { mode: 'shared' }, cb)).toThrow(/shared/);
  });
});

type U = {
  readonly label: string;
  got: number;
  no: number;
  broke: number;
  end: () => void;
};

/** One manual manager, and the users of its brokers, each act logged in order. */
const world = () => {
  const fake = installFakeLocks({ manual: true });
  const log: string[] = [];
  const ask = (
    label: string,
    waits: boolean,
    on: {
      granted?: () => void;
      refused?: () => void;
      broken?: () => void;
    } = {},
    m: object = fake.main,
    name = N,
  ): U => {
    const u: U = { label, got: 0, no: 0, broke: 0, end: () => undefined };
    u.end = askLock(m as LockManager, name, {
      waits,
      granted: () => {
        u.got++;
        log.push(`${label} granted`);
        on.granted?.();
      },
      refused: () => {
        u.no++;
        log.push(`${label} no`);
        on.refused?.();
      },
      broken: () => {
        u.broke++;
        log.push(`${label} broken`);
        on.broken?.();
      },
    });
    return u;
  };
  const state = (m: object = fake.main, name = N) =>
    lockBrokerState(m as LockManager, name);
  /** Another tab takes the lock and holds it until `letGo`. */
  const other = () => {
    const h = hold(fake.tab() as Mgr);
    return h;
  };
  /** Judge, then hear every judgment, settling included, until the manager is at rest. */
  const rest = async () => {
    for (let i = 0; i < 50; i++) {
      await micro(3);
      fake.judge();
      if (fake.hear() || fake.free() || fake.settle()) continue;
      await micro(3);
      if (!fake.hear() && !fake.free() && !fake.settle()) return;
    }
  };
  const asks = () =>
    fake.events.filter((e) => e.k === 'request').map((e) => e.n);
  return { fake, log, ask, state, other, rest, asks };
};
type W = ReturnType<typeof world>;
const requestsOf = (w: W) =>
  w.fake.events.flatMap((e) =>
    e.k === 'request' ? [e.ifAvailable ? 'probe' : 'queue'] : [],
  );
/** The other tab's lock, judged and heard. */
const otherHolds = async (w: W) => {
  const x = w.other();
  w.fake.judge();
  w.fake.hear();
  await micro();
  expect(x.got()).toBe(true);
  return x;
};

describe('the lock broker: the pinned schedules', () => {
  let w: W;
  beforeEach(() => (w = world()));
  afterEach(() => w.fake.restore());

  it('two probes of one tab asked before any hearing, the first user ended: its grant is given back, and the second asks after it settles and gets the lock', async () => {
    const a = w.ask('a', false);
    const b = w.ask('b', false);
    expect(w.asks()).toEqual([1]);
    a.end();
    w.fake.judge();
    w.fake.hear(1);
    expect(w.state()).toBe('returning');
    await w.rest();
    expect(a.got).toBe(0);
    expect(b.got).toBe(1);
    expect(requestsOf(w)).toEqual(['probe', 'probe']);
    expect(w.state()).toBe('held');
  });

  it('a clear after an ending whose attempt is ended while its probe is out, with another asker behind it: the other asker gets the lock', async () => {
    const clear = w.ask('clear', false);
    const boot = w.ask('boot', false);
    w.fake.judge();
    clear.end();
    await w.rest();
    expect(clear.got + clear.no).toBe(0);
    expect(boot.got).toBe(1);
  });

  it('ask, end, ask in one turn: the second user gets the lock', async () => {
    const a = w.ask('a', true);
    a.end();
    const b = w.ask('b', true);
    await w.rest();
    expect(a.got).toBe(0);
    expect(b).toMatchObject({ got: 1, no: 0 });
  });

  for (const waits of [false, true])
    it(`a second user beside a live holder${waits ? ' that waits' : ''}: told "not available" at its ask, and no request reaches the manager`, async () => {
      w.ask('a', false);
      await w.rest();
      const before = w.fake.requests();
      const b = w.ask('b', waits);
      expect(b.no).toBe(1);
      await w.rest();
      expect(w.fake.requests()).toBe(before);
      expect(b.got).toBe(0);
    });

  for (const third of [false, true])
    it(`two waiters behind another tab: ONE queued request, the first waiter gets it, and the second asks again by a probe when it lets go${third ? ', refused because a third tab queued first, and queues' : ''}`, async () => {
      const x = await otherHolds(w);
      const q1 = w.ask('q1', true);
      w.fake.judge();
      w.fake.hear();
      expect(q1.no).toBe(1);
      const q2 = w.ask('q2', true);
      expect(q2.no).toBe(1);
      w.fake.judge();
      expect(w.state()).toBe('queued');
      x.letGo();
      await micro(2);
      w.fake.free();
      w.fake.hear(undefined, 'grant');
      expect(q1.got).toBe(1);
      expect(q2.got).toBe(0);
      const z = third ? hold(w.fake.tab() as Mgr) : null;
      if (z) w.fake.judge();
      q1.end();
      await w.rest();
      const mine = requestsOf(w)
        .slice(1)
        .map((x, i) => (third && i === 2 ? `${x} (the third tab)` : x));
      expect(mine).toEqual(
        third
          ? ['probe', 'queue', 'queue (the third tab)', 'probe', 'queue']
          : ['probe', 'queue', 'probe'],
      );
      expect(q2.got).toBe(third ? 0 : 1);
      if (z) expect(z.got()).toBe(true);
    });

  it('a waiter that ends while its queued request is out, and a new waiter in its place: the request stays and the new waiter is given the grant', async () => {
    const x = await otherHolds(w);
    const q1 = w.ask('q1', true);
    w.fake.judge();
    w.fake.hear();
    w.fake.judge();
    q1.end();
    const q2 = w.ask('q2', true);
    expect(q2.no).toBe(1);
    x.letGo();
    await w.rest();
    expect(requestsOf(w).slice(1)).toEqual(['probe', 'queue']);
    expect(q1.got).toBe(0);
    expect(q2.got).toBe(1);
  });

  it('a probe out for P, B and C asking behind it, P ends: the grant is given back, B gets the lock, and C is told "not available" in that same hearing, not after B\'s life', async () => {
    const p = w.ask('p', false);
    const b = w.ask('b', false);
    const c = w.ask('c', false);
    p.end();
    await w.rest();
    expect(b.got).toBe(1);
    expect(w.log).toEqual(['b granted', 'c no']);
    expect(c.no).toBe(1);
  });

  for (const asker of ['an ephemeral boot', 'a clear after an ending'])
    it(`THE ACCEPTED LIMIT, the one stale answer (${asker}): the tab's queued request, which nobody wants any more, is granted and not yet heard when ${asker} asks; the broker answers "not available" from the manager's last word, and the grant is then heard and given back. Asking the manager at that ask (what it holds) would find that grant on its way, and after it drained the answer would be "granted"`, async () => {
      const x = await otherHolds(w);
      const q = w.ask('q', true);
      w.fake.judge();
      w.fake.hear();
      w.fake.judge();
      q.end();
      x.letGo();
      await micro(2);
      w.fake.free();
      expect(w.fake.state(N).held).toBe(3);
      const e = w.ask('e', false);
      expect(e.no).toBe(1);
      w.fake.hear(3, 'grant');
      expect(w.state()).toBe('returning');
      await w.rest();
      expect(e.got).toBe(0);
      expect(w.state()).toBe('none');
    });
});

describe('the lock broker: its eight rules', () => {
  let w: W;
  beforeEach(() => (w = world()));
  afterEach(() => w.fake.restore());

  it('1. one request at the manager at a time: nothing is sent while a probe is out, or while a lock let go has not settled', async () => {
    const a = w.ask('a', false);
    w.ask('b', false);
    w.ask('c', true);
    expect(w.fake.requests()).toBe(1);
    w.fake.judge();
    w.fake.hear();
    a.end();
    w.ask('d', false);
    await micro(2);
    w.fake.free();
    await micro(2);
    expect(w.state()).toBe('returning');
    expect(w.fake.requests()).toBe(1);
    w.fake.settle();
    await micro();
    expect(w.fake.requests()).toBe(2);
  });

  it('2. never aborted: a grant nobody wants is given back at once, through its callback', async () => {
    const a = w.ask('a', false);
    a.end();
    w.fake.judge();
    w.fake.hear();
    expect(w.state()).toBe('returning');
    await micro(2);
    expect(w.fake.state(N)).toMatchObject({ held: 1, lettingGo: true });
    w.fake.free();
    w.fake.settle();
    await micro();
    expect(w.state()).toBe('none');
  });

  it('3. a probe first, and a queued request only as the next act after a refusal, for a live waiter', async () => {
    await otherHolds(w);
    const e = w.ask('e', false);
    w.fake.judge();
    w.fake.hear();
    expect(e.no).toBe(1);
    expect(requestsOf(w).slice(1)).toEqual(['probe']);
    const q = w.ask('q', true);
    expect(requestsOf(w).slice(1)).toEqual(['probe', 'probe']);
    w.fake.judge();
    w.fake.hear();
    expect(q.no).toBe(1);
    expect(requestsOf(w).slice(1)).toEqual(['probe', 'probe', 'queue']);
    expect(w.state()).toBe('queued');
  });

  it('4. an ask is decided in order: ended, dropped; a live holder, "not available"; queued, "not available"; probing or returning, it waits; none, its probe', async () => {
    const a = w.ask('a', false);
    const gone = w.ask('gone', false);
    gone.end();
    await w.rest();
    expect(gone.got + gone.no).toBe(0);
    expect(w.ask('beside', false).no).toBe(1);
    a.end();
    const waits = w.ask('waits', false);
    expect(waits.no + waits.got).toBe(0);
    expect(w.state()).toBe('returning');
    await w.rest();
    expect(waits.got).toBe(1);
    expect(requestsOf(w)).toEqual(['probe', 'probe']);
  });

  it('5. a grant goes to the asker of the probe, recorded before it is called; with nobody live it is given back', async () => {
    let seen = '';
    let inner: U | null = null;
    w.ask('a', false, {
      granted: () => {
        seen = w.state();
        inner = w.ask('inner', false);
      },
    });
    await w.rest();
    expect(seen).toBe('held');
    expect(inner).toMatchObject({ no: 1, got: 0 });
  });

  it('6. no handover: a holder that ends while another waits gives the lock back, and the other asks again', async () => {
    const a = w.ask('a', false);
    await w.rest();
    const q = w.ask('q', true);
    expect(q.no).toBe(1);
    a.end();
    expect(q.got).toBe(0);
    expect(w.state()).toBe('returning');
    await w.rest();
    expect(q.got).toBe(1);
    expect(requestsOf(w)).toEqual(['probe', 'probe']);
  });

  it('7. every change re-decides everyone waiting in the order they asked; an ask made inside a callback joins the end', async () => {
    const p = w.ask('p', false, { granted: () => void w.ask('d', false) });
    w.ask('b', false);
    w.ask('c', false);
    await w.rest();
    expect(p.got).toBe(1);
    expect(w.log).toEqual(['p granted', 'b no', 'c no', 'd no']);
  });

  it('8. a user that ends lets go of what it holds and stops waiting, and nothing else changes', async () => {
    await otherHolds(w);
    const q = w.ask('q', true);
    w.fake.judge();
    w.fake.hear();
    w.fake.judge();
    const before = w.fake.events.length;
    q.end();
    q.end();
    expect(w.state()).toBe('queued');
    expect(w.fake.events.length).toBe(before);
  });
});

describe('the lock broker: what a faithful-looking broker gets wrong', () => {
  let w: W;
  beforeEach(() => (w = world()));
  afterEach(() => w.fake.restore());

  it("the lock's callback promise stays pending while a user holds, and another tab cannot take the lock", async () => {
    const a = w.ask('a', false);
    await w.rest();
    expect(a.got).toBe(1);
    expect(w.fake.state(N)).toMatchObject({ held: 1, lettingGo: false });
    const p = probe(w.fake.tab() as Mgr);
    w.fake.judge();
    w.fake.hear();
    await micro(2);
    expect(p.lock()).toBeNull();
    expect(w.fake.state(N)).toMatchObject({ held: 1, lettingGo: false });
  });

  it("between letting go and the settling heard the broker is 'returning', not 'none', and a newcomer waits", async () => {
    const a = w.ask('a', false);
    await w.rest();
    a.end();
    expect(w.state()).toBe('returning');
    await micro(2);
    w.fake.free();
    await micro(2);
    const b = w.ask('b', false);
    expect(w.state()).toBe('returning');
    expect(w.fake.requests()).toBe(1);
    expect(b.got + b.no).toBe(0);
    w.fake.settle();
    await micro();
    expect(w.state()).toBe('probing');
    await w.rest();
    expect(b.got).toBe(1);
  });

  for (const late of [false, true])
    it(`an old refused probe's settling heard ${late ? 'after the queued request was granted' : 'while the queued request is out'} resets nothing`, async () => {
      const x = await otherHolds(w);
      const q = w.ask('q', true);
      w.fake.judge();
      w.fake.hear(2, 'not');
      await micro(2);
      w.fake.judge();
      if (late) {
        x.letGo();
        await micro(2);
        w.fake.free();
        w.fake.hear(3, 'grant');
      }
      expect(w.fake.state(N).unheard).toContainEqual({ n: 2, what: 'settle' });
      w.fake.settle(2);
      await micro(2);
      expect(w.state()).toBe(late ? 'held' : 'queued');
      expect(w.fake.requests()).toBe(3);
      expect(q.got).toBe(late ? 1 : 0);
    });

  it('a user that ends and another that asks, both inside the grant call: one holder, the right one', async () => {
    let b: U | null = null;
    const a: U = w.ask('a', false, {
      granted: () => {
        a.end();
        b = w.ask('b', false);
      },
    });
    let holders = 0;
    await w.rest();
    expect(a.got).toBe(1);
    expect(b).toMatchObject({ got: 1, no: 0 });
    for (const e of w.log) holders += e.endsWith('granted') ? 1 : 0;
    expect(holders).toBe(2);
    expect(w.state()).toBe('held');
    expect(w.fake.state(N).held).toBe(2);
  });

  it('two names on one manager are two brokers: what one holds, waits for or gives back changes nothing for the other', async () => {
    const a = w.ask('a', false, {}, w.fake.main, 'one');
    await w.rest();
    const b = w.ask('b', false, {}, w.fake.main, 'two');
    expect(b.no).toBe(0);
    await w.rest();
    expect(b.got).toBe(1);
    a.end();
    expect(w.state(w.fake.main, 'one')).toBe('returning');
    expect(w.state(w.fake.main, 'two')).toBe('held');
    expect(w.ask('c', false, {}, w.fake.main, 'two').no).toBe(1);
  });

  it('two manager objects are two brokers, as two tabs', async () => {
    w.ask('a', false);
    await w.rest();
    const t = w.fake.tab();
    const b = w.ask('b', false, {}, t);
    expect(b.no).toBe(0);
    await w.rest();
    expect(b.no).toBe(1);
    expect(requestsOf(w)).toEqual(['probe', 'probe']);
  });

  it('inside the "not available" told to waiter B, the holder A is ended: B is not stranded, it asks again after the settling and gets the lock', async () => {
    const a = w.ask('a', false);
    await w.rest();
    const b = w.ask('b', true, { refused: () => a.end() });
    expect(b.no).toBe(1);
    expect(w.state()).toBe('returning');
    await w.rest();
    expect(w.log).toEqual(['a granted', 'b no', 'b granted']);
    expect(requestsOf(w)).toEqual(['probe', 'probe']);
  });

  it('inside the grant to A, the waiting B is ended and C asks: A is the one holder, B is told nothing, C is told "not available"', async () => {
    let b: U | null = null;
    w.ask('a', false, {
      granted: () => {
        b?.end();
        w.ask('c', false);
      },
    });
    b = w.ask('b', false);
    await w.rest();
    expect(w.log).toEqual(['a granted', 'c no']);
    expect(w.state()).toBe('held');
    expect(w.fake.requests()).toBe(1);
  });

  for (const how of ['throw', 'reject'] as const)
    it(`a broken manager (its request ${how === 'throw' ? 'throws' : 'rejects before any callback'}): everyone asking is told "broken", the broker is back in 'none', and a later ask works`, async () => {
      w.fake.breakNext(how);
      const a = w.ask('a', true);
      const b = w.ask('b', false);
      if (how === 'throw') expect(a.broke).toBe(1);
      await w.rest();
      expect(a.broke).toBe(1);
      expect(a.got + a.no).toBe(0);
      if (how === 'reject') {
        expect(b.broke).toBe(1);
        expect(b.got + b.no).toBe(0);
        expect(w.state()).toBe('none');
      } else expect(b.got).toBe(1);
      b.end();
      await w.rest();
      expect(w.state()).toBe('none');
      const c = w.ask('c', false);
      await w.rest();
      expect(c.got).toBe(1);
    });
});

describe('the lock broker: the order of asking', () => {
  let w: W;
  beforeEach(() => (w = world()));
  afterEach(() => w.fake.restore());

  it('a waiter told "not available" keeps its place by the order of asking: inside A\'s "not available" B and C ask, inside B\'s the holder H is ended, A ends; at the settling the next probe is for B, which asked before C', async () => {
    const h = w.ask('h', false);
    await w.rest();
    const a = w.ask('a', true, {
      refused: () => {
        w.ask('b', true, { refused: () => h.end() });
        w.ask('c', true);
      },
    });
    expect(w.log).toEqual(['h granted', 'a no', 'b no']);
    expect(w.state()).toBe('returning');
    a.end();
    await w.rest();
    expect(w.log).toEqual(['h granted', 'a no', 'b no', 'b granted', 'c no']);
    expect(requestsOf(w)).toEqual(['probe', 'probe']);
  });

  it('an ask made inside a refusal heard from the manager joins the end: B and C, asked before it, are probed first', async () => {
    await otherHolds(w);
    w.ask('a', false, { refused: () => void w.ask('d', false) });
    w.ask('b', false);
    w.ask('c', false);
    await w.rest();
    expect(w.log).toEqual(['a no', 'b no', 'c no', 'd no']);
    expect(requestsOf(w).slice(1)).toEqual([
      'probe',
      'probe',
      'probe',
      'probe',
    ]);
  });

  it('an ask made inside a local "not available" joins the end: C, asked before it, is told first', async () => {
    const p = w.ask('p', false);
    w.ask('b', false, { refused: () => void w.ask('d', false) });
    w.ask('c', false);
    await w.rest();
    expect(p.got).toBe(1);
    expect(w.log).toEqual(['p granted', 'b no', 'c no', 'd no']);
  });

  it('an ask made inside a "broken" call joins the end: everyone asking before it is told "broken" first, in the order they asked, and only then is it decided', async () => {
    w.fake.breakNext('reject');
    let d: U | null = null;
    let seen = -1;
    w.ask('a', false, { broken: () => void (d = w.ask('d', false)) });
    w.ask('b', false, { broken: () => void (seen = w.fake.requests()) });
    w.ask('c', true);
    await w.rest();
    expect(w.log).toEqual(['a broken', 'b broken', 'c broken', 'd granted']);
    expect(seen).toBe(1);
    expect(d).toMatchObject({ got: 1, broke: 0 });
  });
});

describe('the lock broker: an idle broker is forgotten', () => {
  let w: W;
  beforeEach(() => (w = world()));
  afterEach(() => w.fake.restore());
  const names = () => lockBrokerNames(w.fake.main as LockManager);

  it("after the last user ends and the settling is heard the broker is forgotten: 'none', and a new ask works", async () => {
    const a = w.ask('a', false);
    await w.rest();
    expect(names()).toEqual([N]);
    a.end();
    expect(names()).toEqual([N]);
    await w.rest();
    expect(w.state()).toBe('none');
    expect(names()).toEqual([]);
    const b = w.ask('b', false);
    expect(names()).toEqual([N]);
    await w.rest();
    expect(b.got).toBe(1);
  });

  it("a late settling of a forgotten broker's refused probe changes nothing in the new one", async () => {
    const x = await otherHolds(w);
    const a = w.ask('a', false);
    w.fake.judge();
    w.fake.hear(2, 'not');
    await micro(2);
    expect(a.no).toBe(1);
    expect(names()).toEqual([]);
    expect(w.fake.state(N).unheard).toContainEqual({ n: 2, what: 'settle' });
    const b = w.ask('b', false);
    expect(w.state()).toBe('probing');
    w.fake.settle(2);
    await micro(2);
    expect(w.state()).toBe('probing');
    expect(w.fake.requests()).toBe(3);
    w.fake.judge();
    w.fake.hear(3, 'not');
    await micro(2);
    expect(b.no).toBe(1);
    x.letGo();
    await w.rest();
    const c = w.ask('c', false);
    await w.rest();
    expect(c.got).toBe(1);
    expect(requestsOf(w).slice(1)).toEqual(['probe', 'probe', 'probe']);
  });

  it("a broker that is 'returning' is not forgotten: a newcomer waits for its settling and sends nothing", async () => {
    const a = w.ask('a', false);
    await w.rest();
    a.end();
    expect(w.state()).toBe('returning');
    await micro(2);
    w.fake.free();
    await micro(2);
    expect(names()).toEqual([N]);
    const b = w.ask('b', false);
    expect(w.state()).toBe('returning');
    expect(w.fake.requests()).toBe(1);
    expect(b.got + b.no).toBe(0);
    await w.rest();
    expect(b.got).toBe(1);
    expect(requestsOf(w)).toEqual(['probe', 'probe']);
  });
});

describe('the lock broker: no request carries a signal', () => {
  it('every request it makes names the exclusive mode and no signal', async () => {
    const w = world();
    const seen: object[] = [];
    const m = w.fake.tab() as Mgr;
    const spy = {
      request: (n: string, o: object, cb: (l: unknown) => unknown) => {
        seen.push(o);
        return m.request(n, o, cb);
      },
    };
    await otherHolds(w);
    w.ask('q', true, {}, spy);
    w.fake.judge();
    w.fake.hear();
    w.ask('e', false, {}, spy);
    expect(seen).toEqual([
      { mode: 'exclusive', ifAvailable: true },
      { mode: 'exclusive' },
    ]);
    w.fake.restore();
  });
});

describe('the lock broker: a user callback that throws', () => {
  let w: W;
  let reported: unknown[];
  let was: PropertyDescriptor | undefined;
  const g = globalThis as { reportError?: (e: unknown) => void };
  beforeEach(() => {
    w = world();
    reported = [];
    was = Object.getOwnPropertyDescriptor(g, 'reportError');
    Object.defineProperty(g, 'reportError', {
      value: (e: unknown) => void reported.push(e),
      configurable: true,
      writable: true,
    });
  });
  afterEach(() => {
    if (was) Object.defineProperty(g, 'reportError', was);
    else delete g.reportError;
    w.fake.restore();
  });
  const messages = () => reported.map((e) => (e as Error).message);
  const names = () => lockBrokerNames(w.fake.main as LockManager);

  it('granted and refused that throw: each error is reported once, the holder holds, the waiter gets the lock after it, and the idle broker is forgotten', async () => {
    const a = w.ask('a', false, {
      granted: () => {
        throw new Error('a');
      },
    });
    await w.rest();
    expect([a.got, w.state(), w.fake.state(N).held]).toEqual([1, 'held', 1]);
    const b = w.ask('b', true, {
      refused: () => {
        throw new Error('b');
      },
    });
    expect(b.no).toBe(1);
    expect(w.ask('c', false).no).toBe(1);
    expect(w.state()).toBe('held');
    expect(messages()).toEqual(['a', 'b']);
    a.end();
    await w.rest();
    expect(b.got).toBe(1);
    expect(w.state()).toBe('held');
    b.end();
    await w.rest();
    expect(w.fake.held.size).toBe(0);
    expect(names()).toEqual([]);
    expect(messages()).toEqual(['a', 'b']);
  });

  for (const how of ['throw', 'reject'] as const)
    it(`a broken call that throws (the request ${how === 'throw' ? 'throws' : 'rejects'}): reported once, everyone asking after it is still told "broken" in order, and a later ask gets the lock`, async () => {
      w.fake.breakNext(how);
      const a = w.ask('a', true, {
        broken: () => {
          throw new Error('x');
        },
      });
      const b = how === 'reject' ? w.ask('b', false) : null;
      await w.rest();
      expect(a.broke).toBe(1);
      if (b) expect(b.broke).toBe(1);
      expect(w.log).toEqual(b ? ['a broken', 'b broken'] : ['a broken']);
      expect(w.state()).toBe('none');
      expect(messages()).toEqual(['x']);
      const c = w.ask('c', false);
      await w.rest();
      expect(c.got).toBe(1);
      c.end();
      await w.rest();
      expect(names()).toEqual([]);
    });
});

const rng = (seed: number) => {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
};

type Seen = { granted: number; refused: number; broken: number; nots: number };
type Who = 'asking' | 'waiting' | 'holding' | 'done';
type Rand = { id: number; waits: boolean; st: Who; end: () => void };

/** The page's own manager over the fake, noting which request numbers are this page's. */
const ownManager = (fake: Fake) => {
  const mine = new Set<number>();
  const m: Mgr = {
    request: (name, opts, cb) => {
      const p = fake.request(name, opts, cb);
      mine.add(fake.requests());
      return p;
    },
  };
  return { m: m as unknown as LockManager, mine };
};

/** This page's requests still at the manager, as the page heard it: not refused, settled or failed. */
const outstanding = (fake: Fake, mine: Set<number>): number[] => {
  const over = new Set<number>();
  for (const e of fake.events)
    if (e.k === 'hear' && e.what !== 'grant') over.add(e.n);
  return [...mine].filter((n) => !over.has(n));
};

/**
 * One random schedule of 120 steps over the manual fake: asks (waiting or not), ends of random
 * users, judgments, a random unheard hearing in any order, freeings, another tab taking and letting
 * go, broken requests, microtask flushes; a user's callback may end itself, end another user, or ask
 * again. Returns every broken check, by seed.
 */
const explore = async (seed: number, withTab: boolean, breaks: boolean) => {
  const r = rng(seed);
  const fake = installFakeLocks({ manual: true });
  const { m, mine } = ownManager(fake);
  const users: Rand[] = [];
  const bad: string[] = [];
  const seen: Seen = { granted: 0, refused: 0, broken: 0, nots: 0 };
  const check = (what: string, ok: boolean) => {
    if (!ok) bad.push(`seed ${seed}: ${what}`);
  };
  const live = () => users.filter((u) => u.st !== 'done');
  const holders = () => users.filter((u) => u.st === 'holding');
  let tabHold: { letGo: () => void } | null = null;
  const sideAct = (self: Rand) => {
    const x = r();
    if (x < 0.15) self.end();
    else if (x < 0.25) {
      const o = live();
      if (o.length) o[Math.floor(r() * o.length)].end();
    } else if (x < 0.35) ask();
  };
  const ask = (): Rand => {
    const u: Rand = {
      id: users.length,
      waits: r() < 0.5,
      st: 'asking',
      end: () => undefined,
    };
    users.push(u);
    const endIt = askLock(m, N, {
      waits: u.waits,
      granted: () => {
        check(
          `u${u.id} granted while ${u.st}`,
          u.st === 'asking' || u.st === 'waiting',
        );
        check(`u${u.id} granted beside a holder`, holders().length === 0);
        const held = fake.state(N).held;
        check(
          `u${u.id} granted, the manager's holder ${held} not ours`,
          held !== null && mine.has(held),
        );
        seen.granted++;
        u.st = 'holding';
        sideAct(u);
      },
      refused: () => {
        check(`u${u.id} refused while ${u.st}`, u.st === 'asking');
        if (!withTab)
          check(
            `u${u.id} told "not available" alone with no live holder`,
            holders().length > 0,
          );
        seen.refused++;
        u.st = u.waits ? 'waiting' : 'done';
        sideAct(u);
      },
      broken: () => {
        check(
          `u${u.id} broken while ${u.st}`,
          u.st === 'asking' || u.st === 'waiting',
        );
        seen.broken++;
        u.st = 'done';
        sideAct(u);
      },
    });
    u.end = () => {
      u.st = 'done';
      endIt();
    };
    return u;
  };
  try {
    for (let step = 0; step < 120; step++) {
      const x = r();
      const unheard = fake.state(N).unheard;
      if (x < 0.15) ask();
      else if (x < 0.25) {
        const o = live();
        if (o.length) o[Math.floor(r() * o.length)].end();
      } else if (x < 0.35) fake.judge();
      else if (x < 0.55 && unheard.length) {
        const h = unheard[Math.floor(r() * unheard.length)];
        if (h.what === 'settle') fake.settle(h.n);
        else fake.hear(h.n, h.what as 'grant' | 'not' | 'fail');
      } else if (x < 0.62) fake.free();
      else if (x < 0.66 && withTab && !tabHold) {
        let go: (() => void) | undefined;
        let gone = false;
        try {
          const done = (fake.tab() as Mgr).request(
            N,
            { mode: 'exclusive' },
            () => (gone ? undefined : new Promise<void>((res) => (go = res))),
          );
          done.catch(() => undefined);
          tabHold = {
            letGo: () => {
              gone = true;
              go?.();
            },
          };
        } catch {
          // a break meant for the page's next request hit the other tab's instead
        }
      } else if (x < 0.7 && tabHold) {
        tabHold.letGo();
        tabHold = null;
      } else if (x < 0.72 && breaks)
        fake.breakNext(r() < 0.5 ? 'throw' : 'reject');
      else await micro(r() < 0.5 ? 1 : 3);
      const out = outstanding(fake, mine);
      check(`more than one request out: ${out}`, out.length <= 1);
    }
    tabHold?.letGo();
    for (let i = 0; i < 60; i++) {
      await micro(3);
      fake.judge();
      if (fake.hear() || fake.free() || fake.settle()) continue;
      await micro(3);
      if (!fake.hear() && !fake.free() && !fake.settle()) break;
    }
    const asking = users.filter((u) => u.st === 'asking').map((u) => u.id);
    check(`at rest users still asking: ${asking}`, asking.length === 0);
    const waiting = users.filter((u) => u.st === 'waiting').map((u) => u.id);
    check(
      `at rest waiters ${waiting} and no holder`,
      waiting.length === 0 || holders().length === 1,
    );
    const held = fake.state(N).held;
    check(
      `at rest the manager holds ${held} for nobody`,
      held === null || !mine.has(held) || holders().length === 1,
    );
    check(
      `at rest the manager holds ${held}, not ours`,
      held === null || mine.has(held),
    );
    if (live().length === 0)
      check(
        `an idle broker not forgotten (${lockBrokerState(m, N)})`,
        lockBrokerNames(m).length === 0,
      );
    seen.nots = fake.events.filter((e) => e.k === 'not').length;
    for (const u of live()) u.end();
  } finally {
    fake.restore();
  }
  return { bad, seen };
};

// What each check holds. At every step: at most one of the page's requests out (rule 1). In every
// callback: a grant only to a user still asking or waiting, never beside a live holder, and only
// while the manager's holder is this page's own request (rule 5, the one-holder guarantee, rule 8);
// "not available" and "broken" told once, to a user still asking or waiting (rule 4); alone, "not
// available" only beside a live holder (rule 4: probing or returning, it waits). At rest: nobody
// still asking and no waiter without a holder (rule 7, nobody stranded); the manager holding for
// nobody only while a user holds (rule 2, a grant nobody wants is given back); no holder that is
// not ours once the other tab let go; an idle broker forgotten.
describe('the lock broker: random schedules', () => {
  const SEEDS = Array.from({ length: 300 }, (_, i) => (i + 1) * 7919);
  for (const [withTab, breaks] of [
    [false, false],
    [true, false],
    [true, true],
  ] as const)
    it(`300 fixed schedules${withTab ? ' with another tab' : ', the page alone'}${breaks ? ', with broken requests' : ''}: every check holds at every step and at rest`, async () => {
      const bad: string[] = [];
      const all: Seen = { granted: 0, refused: 0, broken: 0, nots: 0 };
      for (const s of SEEDS) {
        const run = await explore(
          s + (withTab ? 1 : 0) + (breaks ? 2 : 0),
          withTab,
          breaks,
        );
        bad.push(...run.bad);
        for (const k of Object.keys(all) as (keyof Seen)[])
          all[k] += run.seen[k];
      }
      expect(bad.slice(0, 10)).toEqual([]);
      expect(all.granted).toBeGreaterThan(300);
      expect(all.refused).toBeGreaterThan(100);
      if (withTab) expect(all.nots).toBeGreaterThan(100);
      if (breaks) expect(all.broken).toBeGreaterThan(20);
    }, 60_000);
});
