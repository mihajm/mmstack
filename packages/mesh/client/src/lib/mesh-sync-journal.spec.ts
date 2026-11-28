import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  type ClientMsg,
  type Hlc,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  createJournal,
  store,
  storeJournalPort,
  type JournalEntry,
  type JournalStore,
  type OpEnvelope,
} from '@mmstack/primitives/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lockBrokerNames, lockBrokerState } from './lock-broker';
import { meshSync, type MeshSyncOptions, type MeshSyncRef } from './mesh-sync';
import { SESSION_JOURNAL_OPTIONS } from './session-journal-handle';
import { pendingEnvelopes, type JournalRecord } from './session-journal';
import { installFakeLocks, LOCK } from './testing/fake-locks';
import { mapJournalStore } from './testing/journal-kv';
import { directTransport, type MeshTransportFactory } from './transport';

// The browser shell over the journaled session, read from outside: one storage that every tab of a
// test shares, each call logged and either answered at once or held for the test to answer; the
// browser's lock manager (the in-process stand-in, or a stub for its failures); a transport scripted
// by hand. A second tab is a second meshSync over the same storage with an injector and a lock
// manager object of its own; the first tab of a test uses the page's own manager. A second handle of
// one page (`handle`) shares the page's manager, and so its lock broker.

type Doc = { a: number; b: number };
const initial = (): Doc => ({ a: 0, b: 0 });
const h = (p: number, l = 0): Hlc => ({ p, l });

type Call = {
  readonly n: number;
  readonly tab: string;
  readonly op: 'get' | 'claim' | 'del';
  readonly key: string;
  readonly rank?: number;
  readonly value?: unknown;
  answered: boolean;
};
type Held = {
  readonly call: Call;
  land(): void;
  refuse(): void;
  fail(why?: string): void;
  // stored, and then answered as a failure: a write whose fate the writer cannot know
  landThenFail(): void;
};
type Rule = (c: Call) => 'auto' | 'hold' | 'refuse' | 'fail';

function storage() {
  const map = new Map<string, JournalEntry>();
  const calls: Call[] = [];
  const held: Held[] = [];
  let rule: Rule = () => 'auto';
  let n = 0;
  const apply = (c: Call): boolean => {
    const cur = map.get(c.key);
    if (cur && cur.rank >= (c.rank as number)) return false;
    map.set(c.key, structuredClone({ value: c.value, rank: c.rank as number }));
    return true;
  };
  const answer = <V>(c: Call, run: () => V): V | Promise<V> => {
    const how = rule(c);
    if (how === 'auto') {
      c.answered = true;
      return run();
    }
    if (how === 'refuse' && c.op === 'claim') {
      c.answered = true;
      return false as V;
    }
    if (how === 'fail') {
      c.answered = true;
      return Promise.reject(new Error('quota'));
    }
    return new Promise<V>((resolve, reject) =>
      held.push({
        call: c,
        land: () => {
          c.answered = true;
          resolve(run());
        },
        refuse: () => {
          c.answered = true;
          resolve(false as V);
        },
        fail: (why = 'quota') => {
          c.answered = true;
          reject(new Error(why));
        },
        landThenFail: () => {
          c.answered = true;
          run();
          reject(new Error('lost answer'));
        },
      }),
    );
  };
  const log = (
    tab: string,
    op: Call['op'],
    key: string,
    rank?: number,
    value?: unknown,
  ): Call => {
    const c: Call = { n: ++n, tab, op, key, rank, value, answered: false };
    calls.push(c);
    return c;
  };
  const tab = (name: string): JournalStore => ({
    get: (k) => answer(log(name, 'get', k), () => structuredClone(map.get(k))),
    claim: (k, value, rank) => {
      const c = log(name, 'claim', k, rank, structuredClone(value));
      return answer(c, () => apply(c));
    },
    del: (k) =>
      answer(log(name, 'del', k), () => {
        map.delete(k);
      }),
  });
  const take = (pred: (c: Call) => boolean): Held => {
    const i = held.findIndex((x) => pred(x.call));
    if (i < 0) throw new Error('no held call');
    return held.splice(i, 1)[0];
  };
  return {
    map,
    calls,
    held,
    tab,
    rule: (r: Rule) => (rule = r),
    take,
    // what a fresh journal reads now
    load: async () => {
      const j = createJournal(
        storeJournalPort(
          {
            get: (k) => structuredClone(map.get(k)),
            claim: () => false,
          },
          'k',
        ),
        { ...SESSION_JOURNAL_OPTIONS, compactAfter: Infinity },
      );
      try {
        return await j.load();
      } finally {
        j.close();
      }
    },
    since: (mark: number, tab?: string) =>
      calls.filter((c) => c.n > mark && (tab === undefined || c.tab === tab)),
    mark: () => n,
    records: (): JournalRecord[] => {
      const log = map.get('k:log')?.value as
        | { batches: { records?: JournalRecord[] }[] }
        | undefined;
      return (log?.batches ?? []).flatMap((b) => b.records ?? []);
    },
  };
}
type Storage = ReturnType<typeof storage>;

function wire() {
  const sent: ClientMsg[] = [];
  let deliver: ((m: ServerMsg) => void) | undefined;
  let throwFactory = 0;
  let throwSend = 0;
  let connections = 0;
  const factory: MeshTransportFactory = () => {
    connections++;
    if (throwFactory > 0) {
      throwFactory--;
      throw new Error('factory');
    }
    const msgCbs = new Set<(m: ServerMsg) => void>();
    deliver = (m) => {
      for (const cb of [...msgCbs]) cb(m);
    };
    return {
      send: (m) => {
        if (throwSend > 0) {
          throwSend--;
          throw new Error('send');
        }
        sent.push(m);
      },
      onMessage: (cb) => {
        msgCbs.add(cb);
        return () => msgCbs.delete(cb);
      },
      onClose: () => () => undefined,
      close: () => undefined,
    };
  };
  return {
    sent,
    factory,
    connections: () => connections,
    throwFactory: (k = 1) => (throwFactory = k),
    throwSend: (k = 1) => (throwSend = k),
    push: (m: ServerMsg) => deliver?.(m),
    envs: () =>
      sent.flatMap((m) => (m.t === 'env' ? [m.env as OpEnvelope] : [])),
    hellos: () =>
      sent.flatMap((m) => (m.t === 'hello' ? [m] : [])) as Extract<
        ClientMsg,
        { t: 'hello' }
      >[],
  };
}

const welcome = (rid: number | undefined): ServerMsg =>
  ({
    t: 'welcome',
    room: 'r',
    rid,
    seq: 1,
    instance: 'g1',
    lineage: 'L',
    index: 0,
    replayBase: 0,
    empty: false,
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
            hlc: h(1),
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
  }) as ServerMsg;

async function micro(rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
}
async function settle(): Promise<void> {
  await micro();
  await new Promise<void>((r) => setTimeout(r, 0));
  await micro();
}

type Tab = {
  readonly name: string;
  readonly mesh: MeshSyncRef<Doc>;
  readonly net: ReturnType<typeof wire>;
  readonly doc: { (): Doc; set(v: Doc): void };
  write(patch: Partial<Doc>): void;
  answerHello(): void;
  eject(): void;
  destroy(): void;
};

let tabs = 0;
let made = 0;
function tab(
  st: Storage,
  over: Partial<MeshSyncOptions> & {
    crossTab?: 'queue' | 'off' | 'ephemeral';
  } = {},
  m?: object,
): Tab {
  const name = `t${++tabs}`;
  const fake = locks;
  const own = m ?? (made++ === 0 || !fake ? undefined : fake.tab());
  const inTab = <T>(f: () => T): T => (own && fake ? fake.as(own, f) : f());
  const net = wire();
  const injector = createEnvironmentInjector(
    [],
    TestBed.inject(EnvironmentInjector),
  );
  const doc = TestBed.runInInjectionContext(() =>
    store<Doc>(initial()),
  ) as unknown as Tab['doc'];
  const { crossTab, ...rest } = over;
  const ref = inTab(() =>
    meshSync(doc as never, {
      room: 'r',
      writer: 'w',
      transport: net.factory,
      injector,
      outbox: { key: 'k', store: st.tab(name), crossTab: crossTab ?? 'queue' },
      ...rest,
    }),
  ) as MeshSyncRef<Doc>;
  // a clear after an ending asks for the lock through this tab's manager
  const mesh: MeshSyncRef<Doc> = own
    ? Object.assign(Object.create(ref) as MeshSyncRef<Doc>, {
        clearOutbox: () => inTab(() => ref.clearOutbox()),
      })
    : ref;
  return {
    name,
    mesh,
    net,
    doc,
    write: (patch) => {
      doc.set({ ...doc(), ...patch });
      TestBed.tick();
    },
    answerHello: () => net.push(welcome(net.hellos().at(-1)?.rid)),
    eject: () =>
      net.push({ t: 'eject', room: 'r', writer: 'w', reason: 'kicked' }),
    destroy: () => injector.destroy(),
  };
}

type Watched = { state: 'pending' | 'resolved' | 'rejected'; reason?: string };
function watched(p: Promise<void>): Watched {
  const s: Watched = { state: 'pending' };
  p.then(
    () => (s.state = 'resolved'),
    (e: Error) => {
      s.state = 'rejected';
      s.reason = e.message;
    },
  );
  return s;
}

const NAME = LOCK('k');
let locks: ReturnType<typeof installFakeLocks> | undefined;
let warn: ReturnType<typeof vi.spyOn>;
let reported: unknown[];
let restoreReport: (() => void) | undefined;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  reported = [];
  const g = globalThis as { reportError?: (e: unknown) => void };
  const prev = Object.getOwnPropertyDescriptor(g, 'reportError');
  Object.defineProperty(g, 'reportError', {
    value: (e: unknown) => reported.push(e),
    configurable: true,
    writable: true,
  });
  restoreReport = () => {
    if (prev) Object.defineProperty(g, 'reportError', prev);
    else delete g.reportError;
  };
  locks = installFakeLocks();
  made = 0;
});
afterEach(() => {
  warn.mockRestore();
  restoreReport?.();
  locks?.restore();
  locks = undefined;
});

/** Another handle of this page: the page's own lock manager object. */
const handle = (st: Storage, over: Parameters<typeof tab>[1] = {}): Tab =>
  tab(st, over, locks?.main);

// a tab that boots live over the storage and holds the lock
async function live(
  st: Storage,
  over: Parameters<typeof tab>[1] = {},
  m?: object,
) {
  const t = tab(st, over, m);
  await settle();
  t.answerHello();
  await settle();
  expect(t.mesh.status()).toBe('live');
  return t;
}

const claimsOf = (calls: readonly Call[]) =>
  calls.filter((c) => c.op === 'claim');

describe('meshSync: the handle hears the journal stop', () => {
  it('a compaction the journal starts by itself, answered unknown with nothing in hand, ends the shell ejected with storage in that step', async () => {
    const st = storage();
    st.rule((c) => (c.op === 'claim' && c.key === 'k:snap' ? 'hold' : 'auto'));
    const a = await live(st);
    for (let i = 1; i <= 40 && !st.held.length; i++) {
      a.write({ a: i });
      await micro();
    }
    expect(st.held.map((x) => x.call.key)).toEqual(['k:snap']);
    expect(a.mesh.health().storing).toBe(0);
    st.take((c) => c.key === 'k:snap').fail('disk');
    for (let i = 0; i < 4; i++) await Promise.resolve();
    expect(a.mesh.status()).toBe('ejected');
    expect(a.mesh.health()).toMatchObject({
      status: 'storage',
      reason: 'storage',
    });
    // the manager frees a lock let go in its own time, a task later
    await settle();
    expect(locks?.held.has(NAME)).toBe(false);
  });
});

describe('meshSync: the boot, ended at every await', () => {
  type Stage = 'ready' | 'probe' | 'queue' | 'del' | 'log' | 'snap' | 'born';
  const STAGES: readonly Stage[] = [
    'ready',
    'probe',
    'queue',
    'del',
    'log',
    'snap',
    'born',
  ];
  const ENDINGS = ['close', 'destroy'] as const;
  const cases = STAGES.flatMap((stage) =>
    ENDINGS.flatMap((how) =>
      [false, true].map((wrote) => ({ stage, how, wrote })),
    ),
  );

  it.each(cases)(
    'ended at $stage by $how (a held write: $wrote): the lock goes in the ending step, no claim after it, waiters answered by the rule',
    async ({ stage, how, wrote }) => {
      const st = storage();
      let releaseReady!: () => void;
      const ready = new Promise<void>((r) => (releaseReady = r));
      let holder: Tab | undefined;
      if (stage === 'queue') holder = await live(st);
      st.rule((c) => {
        if (stage === 'del' && c.op === 'del' && c.tab !== holder?.name)
          return 'hold';
        if (stage === 'log' && c.op === 'get' && c.key === 'k:log')
          return 'hold';
        if (stage === 'snap' && c.op === 'get' && c.key === 'k:snap')
          return 'hold';
        if (stage === 'born' && c.op === 'claim') return 'hold';
        return 'auto';
      });
      const t = tab(st, stage === 'ready' ? { whenReady: () => ready } : {});
      if (stage !== 'probe') await micro();
      if (stage === 'queue') expect(t.mesh.status()).toBe('waiting');
      if (
        stage === 'del' ||
        stage === 'log' ||
        stage === 'snap' ||
        stage === 'born'
      )
        expect(st.held.length).toBe(1);
      if (wrote) t.write({ a: 5 });
      // the first record is counted as in storage's hands
      if (stage === 'born') expect(t.mesh.health().storing).toBe(1);
      const acked = watched(t.mesh.whenAcked());
      // a tab queued behind it takes the lock once it ends
      const next =
        stage === 'queue' ? undefined : tab(st, { crossTab: 'queue' });
      // at the probe the ending comes before any answer of the lock manager
      if (stage !== 'probe') await micro(2);
      const mark = st.mark();
      if (how === 'close') t.mesh.close();
      else t.destroy();
      expect(t.mesh.status()).toBe('closed');
      expect(t.mesh.health().storing).toBe(0);
      releaseReady();
      await micro();
      // nothing the store holds was answered, and the lock moved all the same
      if (stage === 'probe') expect(st.since(0, t.name)).toEqual([]);
      if (stage === 'queue') {
        expect(locks?.holders(NAME)).toEqual(['exclusive']);
        expect(st.since(mark, t.name)).toEqual([]);
      } else {
        // the lock let go is freed by the manager in its own time, a task later
        await settle();
        expect(next?.mesh.status()).not.toBe('waiting');
        expect(claimsOf(st.since(mark, t.name))).toEqual([]);
      }
      // ended during the delete, no load is issued: the waiters answer at once
      const inLoad = stage === 'log' || stage === 'snap';
      // a write made before the connection is asked for is the local base, not a write of its own
      const counted = wrote && stage !== 'ready';
      if (inLoad) {
        // the load's reads are let finish; the waiters answer from them
        expect(acked.state).toBe('pending');
        expect(t.mesh.acked()).toBe(false);
      } else {
        expect(acked).toEqual(
          counted
            ? { state: 'rejected', reason: 'closed' }
            : { state: 'resolved' },
        );
        expect(t.mesh.acked()).toBe(!counted);
      }
      st.rule(() => 'auto');
      for (const x of st.held.splice(0)) x.land();
      await settle();
      expect(claimsOf(st.since(mark, t.name))).toEqual([]);
      const reads = st.since(mark, t.name).filter((c) => c.op === 'get');
      if (stage === 'del') expect(reads).toEqual([]);
      // ended between the two reads, the second is answered all the same
      if (stage === 'log') expect(reads.map((c) => c.key)).toEqual(['k:snap']);
      expect(acked).toEqual(
        counted
          ? { state: 'rejected', reason: 'closed' }
          : { state: 'resolved' },
      );
      expect(t.mesh.acked()).toBe(!counted);
      expect(t.net.connections()).toBe(0);
      holder?.mesh.close();
      next?.mesh.close();
    },
  );
});

// The table above ends the boot at seven named awaits, by close or destroy, over the automatic lock
// manager. This sweep steps every moment of the boot one by one, those of the manual lock manager
// (judge, hear, free, settle) and those of a store that answers only when told, lock moments first
// or store moments first, past the boot into the live handle; and ends it there by close(), by
// clearOutbox(), by a store that fails from then on, or by clearOutbox() then close(), in 'queue' and
// 'ephemeral'. Its checks at rest: no lock request after a close or a store failure, the lock not
// held, no broker left, the status ended, whenAcked() and clearOutbox() settled, no store call left
// or made, and a write of the closing turn in storage when nothing was in storage's hands.
describe('meshSync: every ending at every moment of the boot', () => {
  type Gate = { what: string; go: () => void; fail: () => void };
  type Ending = 'close' | 'clear' | 'disk' | 'clear-then-close';

  /** A store over `backing` whose every call waits for the test to let it through, or fail it. */
  const gatedStore = (backing: Map<string, unknown>) => {
    const inner = mapJournalStore(backing);
    const queue: Gate[] = [];
    let calls = 0;
    const gate = <T>(what: string, f: () => T | PromiseLike<T>): Promise<T> => {
      calls++;
      return new Promise<T>((res, rej) =>
        queue.push({
          what,
          go: () => void Promise.resolve().then(f).then(res, rej),
          fail: () => rej(new Error('disk')),
        }),
      );
    };
    const s: JournalStore = {
      get: (k) => gate('get', () => inner.get(k)),
      claim: (k, v, r) => gate('claim', () => inner.claim(k, v, r)),
      del: (k) => gate('del', () => inner.del?.(k)),
    };
    return { store: s, queue, calls: () => calls };
  };

  const overRelay = (disk: JournalStore, mode: 'queue' | 'ephemeral') =>
    TestBed.runInInjectionContext(() => {
      const s = store<{ title: string }>({ title: 'init' });
      const mesh = meshSync(s, {
        room: 'm',
        writer: 'wa',
        transport: directTransport(createRelay(), { writer: 'wa' }),
        outbox: { key: 'k', store: disk, crossTab: mode },
      });
      return { s, mesh };
    });

  type Fake = ReturnType<typeof installFakeLocks>;
  /** One moment of the manual lock manager or of the store, by `order`; false when none is left. */
  const stepOnce = (
    fake: Fake,
    g: { queue: Gate[] },
    order: 'lock' | 'disk',
    failDisk: boolean,
  ): boolean => {
    const lock = (): boolean => {
      const st = fake.state(NAME);
      if (st.unjudged.length) return (fake.judge(), true);
      const h = st.unheard[0];
      if (h)
        return h.what === 'settle'
          ? fake.settle(h.n)
          : fake.hear(h.n, h.what as 'grant' | 'not' | 'fail');
      return fake.free();
    };
    const disk = (): boolean => {
      const x = g.queue.shift();
      if (!x) return false;
      if (failDisk) x.fail();
      else x.go();
      return true;
    };
    return order === 'lock' ? lock() || disk() : disk() || lock();
  };

  const flush = async () => {
    for (let i = 0; i < 4; i++) {
      await Promise.resolve();
      TestBed.tick();
    }
    await new Promise<void>((r) => setTimeout(r, 0));
  };
  const drain = async (k: number, step: () => boolean) => {
    for (let i = 0; i < k; i++) {
      await flush();
      if (!step()) {
        await flush();
        if (!step()) break;
      }
    }
  };

  const sweepOne = async (
    k: number,
    order: 'lock' | 'disk',
    ending: Ending,
    mode: 'queue' | 'ephemeral',
  ) => {
    const bad: string[] = [];
    const fake = installFakeLocks({ manual: true });
    const backing = new Map<string, unknown>();
    const g = gatedStore(backing);
    const h = overRelay(g.store, mode);
    const tag = `${ending} ${order} ${mode} at step ${k}`;
    const failing = ending === 'disk';
    try {
      await drain(k, () => stepOnce(fake, g, order, false));
      await flush();
      const was = h.mesh.status();
      const outAtEnd = g.queue.map((x) => x.what);
      const acked = h.mesh.whenAcked().then(
        () => 'ok',
        () => 'no',
      );
      let cleared: Promise<string> | null = null;
      fake.mark('end');
      if (was === 'live') h.s.title.set('zz-written');
      if (ending === 'close') h.mesh.close();
      if (ending === 'clear' || ending === 'clear-then-close')
        cleared = h.mesh.clearOutbox().then(
          () => 'ok',
          (e: Error) => e.message,
        );
      if (ending === 'clear-then-close') h.mesh.close();
      await drain(400, () => stepOnce(fake, g, order, failing));
      if (ending === 'clear' || ending === 'disk') {
        h.mesh.close();
        await drain(100, () => stepOnce(fake, g, order, failing));
      }
      const at = fake.events.findIndex((e) => e.k === 'mark');
      const later = fake.events.slice(at).filter((e) => e.k === 'request');
      if ((ending === 'close' || ending === 'disk') && later.length)
        bad.push(`${tag}: ${later.length} lock request(s) after the ending`);
      if (fake.state(NAME).held !== null)
        bad.push(`${tag}: the lock is held at rest`);
      if (lockBrokerNames(fake.main as LockManager).length)
        bad.push(`${tag}: a broker is left in the table`);
      const st = h.mesh.status();
      if (st !== 'closed' && st !== 'ejected')
        bad.push(`${tag}: status ${st} at rest`);
      const race = <T>(p: Promise<T>) =>
        Promise.race([p, flush().then(() => 'pending')]);
      if ((await race(acked)) === 'pending')
        bad.push(`${tag}: whenAcked() never settled`);
      if (cleared && (await race(cleared)) === 'pending')
        bad.push(`${tag}: clearOutbox() never settled`);
      if (g.queue.length)
        bad.push(`${tag}: ${g.queue.length} store call(s) left at rest`);
      const calls = g.calls();
      await flush();
      await flush();
      if (g.calls() !== calls) bad.push(`${tag}: a store call after rest`);
      // a write queued behind a save still out is not saved: the documented limit of close()
      const nothingOut = !outAtEnd.includes('claim');
      const saved = JSON.stringify([...backing]).includes('zz-written');
      if (
        was === 'live' &&
        nothingOut &&
        ending === 'close' &&
        mode === 'queue' &&
        !saved
      )
        bad.push(`${tag}: the closing turn's write is not in storage`);
      return { bad, was };
    } finally {
      fake.restore();
    }
  };

  for (const mode of ['queue', 'ephemeral'] as const)
    for (const ending of [
      'close',
      'clear',
      'disk',
      'clear-then-close',
    ] as const)
      it(`${mode}, ${ending}, at each of 25 moments, lock first and store first: the lock let go, the broker forgotten, every promise settled, nothing after`, async () => {
        const bad: string[] = [];
        const seen = new Set<string>();
        for (const order of ['lock', 'disk'] as const)
          for (let k = 0; k <= 24; k++) {
            const r = await sweepOne(k, order, ending, mode);
            seen.add(r.was);
            bad.push(...r.bad);
          }
        expect(bad.slice(0, 8)).toEqual([]);
        expect([...seen].sort()).toEqual(['connecting', 'live']);
      }, 120_000);
});

describe('meshSync: the lock', () => {
  it('is held from the grant to the ending; a queued tab waits, then boots in the step the holder ends', async () => {
    const st = storage();
    const a = await live(st);
    const b = tab(st);
    await settle();
    expect(b.mesh.status()).toBe('waiting');
    expect(b.mesh.health().status).toBe('waiting');
    a.mesh.close();
    await settle();
    expect(b.mesh.status()).toBe('connecting');
    b.answerHello();
    await settle();
    expect(b.mesh.status()).toBe('live');
    b.mesh.close();
  });

  it('a tab closed while it waits: its queued request stays, is granted when the holder closes and is given back at once; then the lock is free', async () => {
    const st = storage();
    const a = await live(st);
    const b = tab(st);
    await settle();
    expect(b.mesh.status()).toBe('waiting');
    b.mesh.close();
    await settle();
    a.mesh.close();
    await settle();
    await settle(); // two freeings in a row: A's, then B's grant given back
    expect(locks?.held.has(NAME)).toBe(false);
    expect(st.calls.filter((c) => c.tab === b.name)).toEqual([]);
  });

  it('a grant that comes after the ending is released at once, and nothing is read', async () => {
    locks?.restore();
    locks = undefined;
    let grant!: (lock: unknown) => void;
    let released = false;
    const nav = globalThis.navigator as unknown as { locks?: unknown };
    Object.defineProperty(nav, 'locks', {
      configurable: true,
      value: {
        request: (_n: string, _o: unknown, cb: (l: unknown) => unknown) =>
          new Promise((resolve) => {
            grant = (l) =>
              Promise.resolve(cb(l)).then((v) => {
                released = true;
                resolve(v);
              });
          }),
      },
    });
    try {
      const st = storage();
      const t = tab(st);
      t.mesh.close();
      grant({ name: NAME });
      await settle();
      expect(released).toBe(true);
      expect(st.calls).toEqual([]);
    } finally {
      delete nav.locks;
    }
  });

  it('a lock request that rejects boots without a lock', async () => {
    locks?.restore();
    locks = undefined;
    const nav = globalThis.navigator as unknown as { locks?: unknown };
    Object.defineProperty(nav, 'locks', {
      configurable: true,
      value: { request: () => Promise.reject(new Error('broken')) },
    });
    try {
      const st = storage();
      const t = await live(st);
      t.write({ a: 1 });
      await settle();
      expect(t.net.envs()).toHaveLength(1);
      t.mesh.close();
    } finally {
      delete nav.locks;
    }
  });

  it('with no lock manager two tabs over one storage: one ends moved, and storage holds one chain', async () => {
    locks?.restore();
    locks = undefined;
    const st = storage();
    const a = await live(st, { crossTab: 'off' });
    const b = await live(st, { crossTab: 'off' });
    a.write({ a: 1 });
    await settle();
    b.write({ b: 2 });
    await settle();
    expect([a.mesh.status(), b.mesh.status()].sort()).toEqual([
      'ejected',
      'live',
    ]);
    const moved = a.mesh.status() === 'ejected' ? a : b;
    expect(moved.mesh.health()).toMatchObject({
      status: 'storage',
      reason: 'moved',
    });
    await expect(moved.mesh.whenAcked()).rejects.toThrow('moved');
    await expect(st.load()).resolves.toBeTruthy();
    a.mesh.close();
    b.mesh.close();
  });
});

describe('meshSync: one page asks for the lock as one party', () => {
  const claimsBy = (st: Storage, t: Tab) =>
    claimsOf(st.calls.filter((c) => c.tab === t.name));
  /** A handle of another tab: a lock manager object of its own. */
  const elsewhere = <T>(m: object, f: () => T): T =>
    (locks as NonNullable<typeof locks>).as(m, f);

  it("a clear inside the eject callback with another tab's handle queued behind: the lock goes to that tab, and the clear is 'busy'", async () => {
    const st = storage();
    let wipe: Watched | undefined;
    let mesh!: MeshSyncRef<Doc>;
    const a = await live(st, {
      onEject: () => (wipe = watched(mesh.clearOutbox())),
    });
    mesh = a.mesh;
    const b = elsewhere(locks?.tab() as object, () => tab(st));
    await settle();
    expect(b.mesh.status()).toBe('waiting');
    a.eject();
    await settle();
    expect(wipe).toEqual({ state: 'rejected', reason: 'busy' });
    expect(b.mesh.status()).toBe('connecting');
    b.mesh.close();
  });

  for (const mode of ['queue', 'ephemeral'] as const)
    it(`close() and a new handle over the same key in one turn ('${mode}'): the new one takes the lock, restores the saved outbox and saves`, async () => {
      const st = storage();
      const a = await live(st, { crossTab: mode });
      a.write({ a: 1 });
      await settle();
      expect(a.net.envs()).toHaveLength(1);
      a.mesh.close();
      const b = handle(st, { crossTab: mode });
      await settle();
      b.answerHello();
      await settle();
      expect(b.mesh.status()).toBe('live');
      expect(b.net.envs()).toHaveLength(1);
      b.write({ b: 2 });
      await settle();
      expect(claimsBy(st, b).length).toBeGreaterThan(0);
      expect(locks?.held.has(NAME)).toBe(true);
      b.mesh.close();
    });

  it("two handles made in one turn and the first closed ('ephemeral'): the second takes the lock and saves", async () => {
    const st = storage();
    const a = handle(st, { crossTab: 'ephemeral' });
    const b = handle(st, { crossTab: 'ephemeral' });
    a.mesh.close();
    await settle();
    b.answerHello();
    await settle();
    expect(b.mesh.status()).toBe('live');
    b.write({ b: 2 });
    await settle();
    expect(claimsBy(st, b).length).toBeGreaterThan(0);
    expect(locks?.held.has(NAME)).toBe(true);
    b.mesh.close();
  });

  it("a handle made beside a live one of this page, the live one closed right after ('ephemeral'): at its ask the lock was this page's own live handle's, so it was told the lock is taken and runs over memory for its life", async () => {
    const st = storage();
    const a = await live(st, { crossTab: 'ephemeral' });
    const b = handle(st, { crossTab: 'ephemeral' });
    a.mesh.close();
    await settle();
    b.answerHello();
    await settle();
    expect(b.mesh.status()).toBe('live');
    b.write({ b: 2 });
    await settle();
    expect(claimsBy(st, b)).toEqual([]);
    expect(st.calls.filter((c) => c.tab === b.name)).toEqual([]);
    b.mesh.close();
  });

  it("a 'queue' handle closed while it waits: no request is cancelled; when the owner leaves its request takes the lock and gives it back at once, and a third tab's queued handle then boots", async () => {
    const st = storage();
    const o = await elsewhere(locks?.tab() as object, () => live(st));
    const y = handle(st);
    await settle();
    expect(y.mesh.status()).toBe('waiting');
    const z = elsewhere(locks?.tab() as object, () => tab(st));
    await settle();
    expect(z.mesh.status()).toBe('waiting');
    y.mesh.close();
    await settle();
    o.mesh.close();
    await settle();
    await settle();
    expect(z.mesh.status()).toBe('connecting');
    const ev = locks?.events ?? [];
    const [yq, zq] = ev.flatMap((e) =>
      e.k === 'request' && !e.ifAvailable ? [e.n] : [],
    );
    const at = (k: string, n: number) =>
      ev.findIndex((e) => e.k === k && 'n' in e && e.n === n);
    expect(at('grant', yq)).toBeGreaterThan(-1);
    expect(at('letgo', yq)).toBeGreaterThan(at('grant', yq));
    expect(at('free', yq)).toBeGreaterThan(at('letgo', yq));
    expect(at('grant', zq)).toBeGreaterThan(at('free', yq));
    expect(st.calls.filter((c) => c.tab === y.name)).toEqual([]);
    z.mesh.close();
  });

  it('an ending with a write of the closing turn: the claim the close hands over is issued inside close(), before the lock is let go', async () => {
    const st = storage();
    const a = await live(st);
    let claimed = false;
    st.rule((c) => {
      if (c.op === 'claim' && c.tab === a.name && !claimed) {
        claimed = true;
        locks?.mark('claim');
      }
      return 'auto';
    });
    a.write({ a: 1 });
    a.mesh.close();
    expect(claimed).toBe(true);
    await settle();
    const ev = locks?.events ?? [];
    const claim = ev.findIndex((e) => e.k === 'mark');
    const letgo = ev.findIndex((e) => e.k === 'letgo');
    expect(claim).toBeGreaterThan(-1);
    expect(letgo).toBeGreaterThan(claim);
    expect(locks?.held.has(NAME)).toBe(false);
  });

  const statuses = (...ts: Tab[]) => ts.map((t) => t.mesh.status());
  const brokers = () => lockBrokerNames(locks?.main as LockManager);

  it("made, closed, made, closed, made, all in one turn ('queue'): the last takes the lock and saves", async () => {
    const st = storage();
    const a = handle(st);
    a.mesh.close();
    const b = handle(st);
    b.mesh.close();
    const c = handle(st);
    await settle();
    expect(statuses(a, b, c)).toEqual(['closed', 'closed', 'connecting']);
    expect(claimsBy(st, c).length).toBeGreaterThan(0);
    c.mesh.close();
    await settle();
    expect(locks?.held.size).toBe(0);
  });

  it("three handles made in one turn ('queue'): the first holds, the others wait, and each close hands the lock on in the order they were made; at the end the broker is forgotten", async () => {
    const st = storage();
    const a = handle(st);
    const b = handle(st);
    const c = handle(st);
    await settle();
    expect(statuses(a, b, c)).toEqual(['connecting', 'waiting', 'waiting']);
    a.mesh.close();
    await settle();
    expect(statuses(b, c)).toEqual(['connecting', 'waiting']);
    b.mesh.close();
    await settle();
    expect(c.mesh.status()).toBe('connecting');
    expect(c.mesh.origin()).toBe(a.mesh.origin());
    c.mesh.close();
    await settle();
    expect(locks?.held.size).toBe(0);
    expect(brokers()).toEqual([]);
  });

  for (const closed of ['second', 'first'] as const)
    it(`two handles made in one turn ('queue'), the ${closed} closed in it: the other takes the lock and saves`, async () => {
      const st = storage();
      const a = handle(st);
      const b = handle(st);
      (closed === 'first' ? a : b).mesh.close();
      const other = closed === 'first' ? b : a;
      await settle();
      expect(other.mesh.status()).toBe('connecting');
      expect(claimsBy(st, other).length).toBeGreaterThan(0);
      expect(claimsBy(st, closed === 'first' ? a : b)).toEqual([]);
      other.mesh.close();
      await settle();
      expect(locks?.held.size).toBe(0);
    });

  it("a waiting handle closed and a new one made in that turn ('queue'): the new one waits, and takes the lock when the live one closes", async () => {
    const st = storage();
    const a = await live(st, {}, locks?.main);
    const b = handle(st);
    await settle();
    expect(b.mesh.status()).toBe('waiting');
    b.mesh.close();
    const c = handle(st);
    await settle();
    expect(c.mesh.status()).toBe('waiting');
    a.mesh.close();
    await settle();
    expect(c.mesh.status()).toBe('connecting');
    expect(st.calls.filter((x) => x.tab === b.name)).toEqual([]);
    c.mesh.close();
    await settle();
    expect(locks?.held.size).toBe(0);
  });
});

describe('meshSync: the order of an ending', () => {
  /** 'rejected:<reason>' or 'resolved' when `p` had settled before this call, else 'open'. */
  const already = (p: Promise<unknown>) =>
    Promise.race([
      p.then(
        () => 'resolved',
        (e: Error) => `rejected:${e.message}`,
      ),
      Promise.resolve().then(() => 'open'),
    ]);
  const broker = () => lockBrokerState(locks?.main as LockManager, NAME);

  it("an eject of a live handle with a write in storage's hands: when onEject runs, the journal is closed (nothing in storage's hands) and the lock is let go", async () => {
    const st = storage();
    const seen: unknown[] = [];
    let mesh!: MeshSyncRef<Doc>;
    const a = await live(st, {
      onEject: () =>
        seen.push({
          storing: mesh.health().storing,
          broker: broker(),
          status: mesh.status(),
        }),
    });
    mesh = a.mesh;
    st.rule((c) => (c.op === 'claim' ? 'hold' : 'auto'));
    a.write({ a: 1 });
    await micro();
    expect([a.mesh.health().storing, broker()]).toEqual([1, 'held']);
    a.eject();
    expect(seen).toEqual([
      { storing: 0, broker: 'returning', status: 'ejected' },
    ]);
    await settle();
    expect(locks?.held.has(NAME)).toBe(false);
  });

  it('an eject while a clear runs: when onEject runs, the lock is let go and the clear has already rejected with the reason', async () => {
    const st = storage();
    const seen: string[] = [];
    let wipe: Promise<void> | null = null;
    const a = await live(st, {
      onEject: () => {
        seen.push(`broker ${broker()}`);
        void already(wipe as Promise<void>).then((s) =>
          seen.push(`clear ${s}`),
        );
      },
    });
    st.rule((c) => (c.op === 'claim' ? 'hold' : 'auto'));
    wipe = a.mesh.clearOutbox();
    wipe.catch(() => undefined);
    await micro();
    expect(st.held.map((x) => x.call.op)).toEqual(['claim']);
    a.eject();
    await settle();
    expect(seen).toEqual(['broker returning', 'clear rejected:kicked']);
  });

  it('a boot whose first write fails, with whenAcked() and clearOutbox() asked before it: when onEject runs, the lock is let go and both have already rejected', async () => {
    const st = storage();
    st.rule((c) => (c.op === 'claim' ? 'fail' : 'auto'));
    const seen: string[] = [];
    const owed: Promise<void>[] = [];
    const a = tab(st, {
      onEject: () => {
        seen.push(`broker ${broker()}`);
        void Promise.all(owed.map(already)).then((s) => seen.push(...s));
      },
    });
    a.write({ a: 1 });
    owed.push(a.mesh.whenAcked(), a.mesh.clearOutbox());
    owed.forEach((p) => p.catch(() => undefined));
    await settle();
    expect(a.mesh.status()).toBe('ejected');
    expect(seen).toEqual([
      'broker returning',
      'rejected:storage',
      'rejected:storage',
    ]);
    await settle();
    expect(locks?.held.has(NAME)).toBe(false);
  });

  it("THE DOCUMENTED LIMIT of close(): a handle just live, the record it stores as it starts still in storage's hands, a write and close() in one turn: the write is not saved, acked() is false and whenAcked() rejects 'closed'", async () => {
    const st = storage();
    const a = tab(st);
    await settle();
    st.rule((c) => (c.op === 'claim' && c.tab === a.name ? 'hold' : 'auto'));
    a.answerHello();
    await micro();
    expect(a.mesh.status()).toBe('live');
    expect(st.held.map((x) => x.call.op)).toEqual(['claim']);
    expect(a.mesh.health().storing).toBe(1);
    a.write({ a: 7 });
    const acked = watched(a.mesh.whenAcked());
    a.mesh.close();
    st.rule(() => 'auto');
    for (const x of st.held.splice(0)) x.land();
    await settle();
    expect(st.records().length).toBeGreaterThan(0);
    expect(st.records().filter((r) => r.k === 'write')).toEqual([]);
    expect(a.mesh.acked()).toBe(false);
    expect(acked).toEqual({ state: 'rejected', reason: 'closed' });
  });
});

describe('meshSync: endings never wait for storage', () => {
  it.each(['late write lands first', 'next tab lands first'] as const)(
    'a close with an append out, then the next tab writes (%s): one write is refused, nothing waits',
    async (order) => {
      const st = storage();
      const a = await live(st);
      const b = tab(st);
      await settle();
      st.rule((c) => (c.op === 'claim' && c.tab === a.name ? 'hold' : 'auto'));
      a.write({ a: 1 });
      await micro();
      expect(a.mesh.health().storing).toBe(1);
      const lateOut = st.take((c) => c.tab === a.name);
      a.mesh.close();
      expect(a.mesh.health().storing).toBe(0);
      await settle();
      // the next tab was granted and has loaded while the late write is still out
      expect(b.mesh.status()).toBe('connecting');
      expect(lateOut.call.answered).toBe(false);
      st.rule(() => 'auto');
      const written = (): unknown[] =>
        st.records().flatMap((r) => (r.k === 'write' ? [r.env.ops] : []));
      if (order === 'late write lands first') {
        lateOut.land();
        await settle();
        // the next tab's first group (its welcome's) takes the place the late write took
        b.answerHello();
        await settle();
        expect(b.mesh.status()).toBe('ejected');
        expect(b.mesh.health()).toMatchObject({
          status: 'storage',
          reason: 'moved',
        });
        expect(written()).toHaveLength(1);
      } else {
        b.answerHello();
        await settle();
        b.write({ b: 2 });
        await settle();
        lateOut.land();
        await settle();
        expect(b.mesh.status()).toBe('live');
        expect(written()).toHaveLength(1);
        expect(JSON.stringify(written())).toContain('"b"');
      }
      await expect(st.load()).resolves.toBeTruthy();
      b.mesh.close();
    },
  );

  it('a store call that never answers: the shell stays live, storing above zero, and a close releases at once', async () => {
    const st = storage();
    const a = await live(st);
    const b = tab(st);
    await settle();
    st.rule((c) => (c.op === 'claim' ? 'hold' : 'auto'));
    a.write({ a: 1 });
    await settle();
    expect(a.mesh.status()).toBe('live');
    expect(a.mesh.health().storing).toBe(1);
    expect(b.mesh.status()).toBe('waiting');
    a.mesh.close();
    expect(a.mesh.health().storing).toBe(0);
    await settle();
    expect(b.mesh.status()).toBe('connecting');
    b.mesh.close();
  });

  it('health read inside the ending callback while the ending rejects several groups: nothing in storage hands, not acknowledged', async () => {
    const st = storage();
    const seen: unknown[] = [];
    let mesh!: MeshSyncRef<Doc>;
    const a = await live(st, {
      onEject: () => seen.push({ ...mesh.health(), acked: mesh.acked() }),
    });
    mesh = a.mesh;
    st.rule((c) => (c.op === 'claim' ? 'hold' : 'auto'));
    a.write({ a: 1 });
    await micro();
    a.write({ a: 2 });
    await micro();
    a.write({ a: 3 });
    await micro();
    expect(a.mesh.health().storing).toBe(3);
    st.take((c) => c.op === 'claim').fail('disk');
    await settle();
    expect(seen).toEqual([
      expect.objectContaining({ status: 'storage', storing: 0, acked: false }),
    ]);
  });
});

describe('meshSync: what the application hands in cannot change the path', () => {
  it('an onEject that throws at a boot failure is reported once, and the lock goes all the same', async () => {
    const st = storage();
    st.rule((c) => (c.op === 'claim' ? 'fail' : 'auto'));
    const a = tab(st, {
      onEject: () => {
        throw new Error('app');
      },
    });
    const b = tab(st);
    await settle();
    expect(a.mesh.health()).toMatchObject({ status: 'storage' });
    expect(reported).toEqual([new Error('app')]);
    expect(b.mesh.status()).not.toBe('waiting');
    a.mesh.close();
    b.mesh.close();
  });

  it('an onEject that throws at a clear is reported once; the clear resolves and the lock goes', async () => {
    const st = storage();
    const a = await live(st, {
      onEject: () => {
        throw 'app';
      },
    });
    const b = tab(st);
    await settle();
    const wipe = watched(a.mesh.clearOutbox());
    await settle();
    expect(wipe.state).toBe('resolved');
    expect(a.mesh.status()).toBe('closed');
    expect(reported).toEqual(['app']);
    expect(b.mesh.status()).toBe('connecting');
    b.mesh.close();
  });

  it('a reporter that throws changes nothing', async () => {
    (globalThis as { reportError?: unknown }).reportError = () => {
      throw new Error('reporter');
    };
    const st = storage();
    const a = await live(st, {
      onEject: () => {
        throw new Error('app');
      },
    });
    const b = tab(st);
    await settle();
    a.eject();
    await settle();
    expect(a.mesh.status()).toBe('ejected');
    expect(b.mesh.status()).toBe('connecting');
    b.mesh.close();
  });

  it('a transport factory and a send that throw are reported and lose the connection', async () => {
    const st = storage();
    const a = tab(st);
    a.net.throwFactory();
    await settle();
    expect(a.mesh.status()).toBe('reconnecting');
    expect(reported).toEqual([new Error('factory')]);
    a.mesh.close();
    const b = await live(st);
    b.net.throwSend();
    b.write({ a: 1 });
    await settle();
    expect(b.mesh.status()).toBe('reconnecting');
    expect(reported).toEqual([new Error('factory'), new Error('send')]);
    b.mesh.close();
  });

  it('a direct and a signaling listener that throw are reported; the next listener still hears it', async () => {
    const st = storage();
    const a = await live(st);
    const heard: string[] = [];
    a.mesh.direct(() => {
      throw new Error('first');
    });
    a.mesh.direct(() => heard.push('direct'));
    a.mesh.signaling.onMessage(() => {
      throw new Error('signal');
    });
    a.mesh.signaling.onMessage(() => heard.push('signal'));
    a.net.push({ t: 'direct', room: 'r', from: 'x', v: 1, data: 1 } as never);
    a.net.push({ t: 'member', room: 'r', origin: 'x' } as never);
    await settle();
    expect(heard).toEqual(['direct', 'signal']);
    expect(reported).toEqual([new Error('first'), new Error('signal')]);
    a.mesh.close();
  });

  it('a listener that clears from inside the eject callback: the clear after the ending wipes the outbox', async () => {
    const st = storage();
    let wipe: Watched | undefined;
    let mesh!: MeshSyncRef<Doc>;
    const a = await live(st, {
      onEject: () => (wipe = watched(mesh.clearOutbox())),
    });
    mesh = a.mesh;
    a.write({ a: 1 });
    await settle();
    expect(st.records().some((r) => r.k === 'write')).toBe(true);
    a.eject();
    await settle();
    expect(a.mesh.status()).toBe('ejected');
    expect(wipe).toEqual({ state: 'resolved' });
    expect(pendingEnvelopes((await st.load()).state)).toEqual([]);
    expect(a.mesh.acked()).toBe(false);
    await expect(a.mesh.whenAcked()).rejects.toThrow('cleared');
    // the manager frees the clear's lock in its own time, a task later
    await settle();
    expect(locks?.held.has(NAME)).toBe(false);
  });
});

describe('meshSync: clearOutbox while it runs, and before', () => {
  it('a clear keeps the lock and the status until storage answers, then ends closed with cleared', async () => {
    const st = storage();
    const a = await live(st);
    const b = tab(st);
    await settle();
    a.write({ a: 1 });
    await settle();
    const before = watched(a.mesh.whenAcked());
    st.rule((c) => (c.op === 'claim' ? 'hold' : 'auto'));
    const wipe = watched(a.mesh.clearOutbox());
    await settle();
    expect(a.mesh.status()).toBe('live');
    expect(a.mesh.acked()).toBe(false);
    expect(before).toEqual({ state: 'rejected', reason: 'cleared' });
    await expect(a.mesh.whenAcked()).rejects.toThrow('cleared');
    expect(b.mesh.status()).toBe('waiting');
    expect(wipe.state).toBe('pending');
    const again = watched(a.mesh.clearOutbox());
    st.take((c) => c.op === 'claim').land();
    await settle();
    expect(wipe.state).toBe('resolved');
    expect(again.state).toBe('resolved');
    expect(a.mesh.status()).toBe('closed');
    expect(b.mesh.status()).toBe('connecting');
    b.mesh.close();
  });

  it.each([
    ['refused', 'moved'],
    ['unknown', 'storage'],
  ] as const)(
    'a clear whose batch is %s rejects %s and ends the shell with it',
    async (how, reason) => {
      const st = storage();
      const a = await live(st);
      st.rule((c) => (c.op === 'claim' ? 'hold' : 'auto'));
      const wipe = watched(a.mesh.clearOutbox());
      await micro();
      const c = st.take((x) => x.op === 'claim');
      if (how === 'refused') c.refuse();
      else c.fail();
      await settle();
      expect(wipe).toEqual({ state: 'rejected', reason });
      expect(a.mesh.status()).toBe('ejected');
      expect(a.mesh.health()).toMatchObject({ status: 'storage', reason });
    },
  );

  it('a close while clearing ends the shell closed at once and the clear rejects closed', async () => {
    const st = storage();
    const a = await live(st);
    const b = tab(st);
    await settle();
    st.rule((c) => (c.op === 'claim' ? 'hold' : 'auto'));
    const wipe = watched(a.mesh.clearOutbox());
    await micro();
    a.mesh.close();
    await settle();
    expect(wipe).toEqual({ state: 'rejected', reason: 'closed' });
    expect(b.mesh.status()).toBe('connecting');
    b.mesh.close();
  });

  it('a clear asked for before the boot finished begins in the start step; one asked before a boot that fails rejects with its reason', async () => {
    const st = storage();
    const a = tab(st);
    const wipe = watched(a.mesh.clearOutbox());
    await settle();
    expect(wipe.state).toBe('resolved');
    expect(a.net.connections()).toBe(0);
    expect(a.mesh.status()).toBe('closed');
    const bad = storage();
    bad.rule((c) => (c.op === 'claim' ? 'fail' : 'auto'));
    const b = tab(bad);
    const refused = watched(b.mesh.clearOutbox());
    await settle();
    expect(refused).toEqual({ state: 'rejected', reason: 'storage' });
  });

  it('an unreadable outbox: the lock goes at the fallback, and the health says so before the shell is live', async () => {
    const st = storage();
    st.map.set('k:log', { value: { v: 99 }, rank: 1 });
    const a = tab(st);
    const b = tab(st);
    await settle();
    expect(a.mesh.health().outboxUnreadable).toBe(true);
    expect(a.mesh.status()).not.toBe('live');
    expect(b.mesh.status()).not.toBe('waiting');
    a.answerHello();
    await settle();
    expect(a.mesh.status()).toBe('live');
    await expect(a.mesh.clearOutbox()).resolves.toBeUndefined();
    expect(st.map.get('k:log')).toEqual({ value: { v: 99 }, rank: 1 });
    const c = await live(storage());
    expect(c.mesh.health().outboxUnreadable).toBeUndefined();
    b.mesh.close();
    c.mesh.close();
  });
});

describe('meshSync: a clear after an ending', () => {
  async function ejected(st: Storage, m?: object) {
    const a = await live(st, {}, m);
    a.write({ a: 1 });
    await settle();
    a.eject();
    await settle();
    expect(a.mesh.status()).toBe('ejected');
    return a;
  }

  it('resolves when the lock is free and nobody wrote since: storage holds nothing pending, and waiters reject cleared', async () => {
    const st = storage();
    const a = await ejected(st);
    await expect(a.mesh.clearOutbox()).resolves.toBeUndefined();
    expect(pendingEnvelopes((await st.load()).state)).toEqual([]);
    expect(a.mesh.acked()).toBe(false);
    await expect(a.mesh.whenAcked()).rejects.toThrow('cleared');
    await expect(a.mesh.clearOutbox()).resolves.toBeUndefined();
    // the manager frees the clear's lock in its own time, a task later
    await settle();
    expect(locks?.held.has(NAME)).toBe(false);
  });

  it('rejects busy when another tab holds the lock', async () => {
    const st = storage();
    const a = await live(st);
    const b = tab(st);
    await settle();
    a.eject();
    await settle();
    await expect(a.mesh.clearOutbox()).rejects.toThrow('busy');
    b.mesh.close();
  });

  it('rejects moved when another tab wrote after the ending, and leaves its write', async () => {
    const st = storage();
    const a = await ejected(st);
    const b = await live(st);
    b.write({ b: 2 });
    await settle();
    b.mesh.close();
    await settle();
    await expect(a.mesh.clearOutbox()).rejects.toThrow('moved');
    expect(pendingEnvelopes((await st.load()).state).length).toBeGreaterThan(0);
    // the manager frees the clear's lock in its own time, a task later
    await settle();
    expect(locks?.held.has(NAME)).toBe(false);
  });

  it("its own write refused after the ending does not make the next tab's batch at that place its own: moved", async () => {
    const st = storage();
    const a = await live(st);
    const b = tab(st);
    await settle();
    st.rule((c) => (c.op === 'claim' && c.tab === a.name ? 'hold' : 'auto'));
    a.write({ a: 1 });
    await micro();
    const late = st.take((c) => c.tab === a.name);
    a.eject();
    await settle();
    expect(a.mesh.status()).toBe('ejected');
    b.answerHello();
    await settle();
    expect(b.mesh.status()).toBe('live');
    late.land(); // refused: the next tab's group holds that place
    await settle();
    b.mesh.close();
    await settle();
    st.rule(() => 'auto');
    const before = st.map.get('k:log');
    await expect(a.mesh.clearOutbox()).rejects.toThrow('moved');
    expect(st.map.get('k:log')).toEqual(before);
  });

  it('repeated after an unknown answer: the first rejects storage, the second resolves', async () => {
    const st = storage();
    const a = await ejected(st);
    st.rule((c) => (c.op === 'claim' ? 'hold' : 'auto'));
    const first = watched(a.mesh.clearOutbox());
    await settle();
    st.take((c) => c.op === 'claim').landThenFail();
    await settle();
    expect(first).toEqual({ state: 'rejected', reason: 'storage' });
    st.rule(() => 'auto');
    await expect(a.mesh.clearOutbox()).resolves.toBeUndefined();
  });

  it('never after the application closed it, nor for a shell over a memory journal', async () => {
    const st = storage();
    const a = await live(st);
    a.mesh.close();
    await expect(a.mesh.clearOutbox()).rejects.toThrow('closed');
    const b = await live(st);
    const e = await live(st, { crossTab: 'ephemeral' });
    e.eject();
    await settle();
    await expect(e.mesh.clearOutbox()).rejects.toThrow('closed');
    b.mesh.close();
  });

  it.each(['probe', 'read', 'batch'] as const)(
    'ended by close and by destroy while its %s is out: rejects closed, the lock goes in that step (a new handle of the page is not made to wait), its journal calls nothing more',
    async (stage) => {
      for (const how of ['close', 'destroy'] as const) {
        const st = storage();
        const a = await ejected(st, locks?.main);
        if (stage === 'read')
          st.rule((c) =>
            c.op === 'get' && c.tab === a.name ? 'hold' : 'auto',
          );
        if (stage === 'batch')
          st.rule((c) =>
            c.op === 'claim' && c.tab === a.name ? 'hold' : 'auto',
          );
        const wipe = watched(a.mesh.clearOutbox());
        if (stage !== 'probe') await micro();
        const mark = st.mark();
        if (how === 'close') a.mesh.close();
        else a.destroy();
        await micro(2);
        expect(wipe).toEqual({ state: 'rejected', reason: 'closed' });
        const b = handle(st);
        await micro();
        expect(b.mesh.status()).not.toBe('waiting');
        st.rule(() => 'auto');
        for (const x of st.held.splice(0)) x.land();
        await settle();
        expect(st.since(mark, a.name)).toEqual([]);
        b.mesh.close();
      }
    },
  );
  it.each(['probe', 'read', 'batch'] as const)(
    'ended by close and by destroy while its %s is out: rejects closed, the lock goes in that step (another tab is not made to wait once the manager has freed it), its journal calls nothing more',
    async (stage) => {
      for (const how of ['close', 'destroy'] as const) {
        const st = storage();
        const a = await ejected(st);
        if (stage === 'read')
          st.rule((c) =>
            c.op === 'get' && c.tab === a.name ? 'hold' : 'auto',
          );
        if (stage === 'batch')
          st.rule((c) =>
            c.op === 'claim' && c.tab === a.name ? 'hold' : 'auto',
          );
        const wipe = watched(a.mesh.clearOutbox());
        if (stage !== 'probe') await micro();
        const mark = st.mark();
        if (how === 'close') a.mesh.close();
        else a.destroy();
        await micro(2);
        expect(wipe).toEqual({ state: 'rejected', reason: 'closed' });
        // the manager frees a lock let go in its own time, a task later
        await settle();
        const b = tab(st);
        await micro();
        expect(b.mesh.status()).not.toBe('waiting');
        st.rule(() => 'auto');
        for (const x of st.held.splice(0)) x.land();
        await settle();
        expect(st.since(mark, a.name)).toEqual([]);
        b.mesh.close();
      }
    },
  );
});

describe('meshSync over a store that answers late', () => {
  it('boots, saves, clears and closes with every call answered a task later', async () => {
    const st = storage();
    const late = (name: string): JournalStore => {
      const s = st.tab(name);
      const later = <V>(v: () => V | Promise<V>) =>
        new Promise<V>((r) => setTimeout(() => r(v()), 1));
      return {
        get: (k) => later(() => s.get(k)),
        claim: (k, v, rank) => later(() => s.claim(k, v, rank)),
        del: (k) => later(() => s.del?.(k)),
      };
    };
    const slow = async () => {
      for (let i = 0; i < 8; i++) {
        await settle();
        await new Promise<void>((r) => setTimeout(r, 3));
      }
    };
    const t = tab(st, { outbox: { key: 'k', store: late('slow') } });
    const q = tab(st);
    await slow();
    t.answerHello();
    await slow();
    t.write({ a: 1 });
    await slow();
    expect(t.net.envs()).toHaveLength(1);
    const wipe = watched(t.mesh.clearOutbox());
    await slow();
    expect(wipe.state).toBe('resolved');
    expect(t.mesh.status()).toBe('closed');
    expect(q.mesh.status()).not.toBe('waiting');
    q.mesh.close();
  });
});

describe('meshSync: the boot as one thing that ends', () => {
  it('ended at any microtask around the end of the load: no claim after close() returns, and inside it at most the one append of what the journal held', async () => {
    let handed = 0;
    for (let k = 0; k <= 12; k++) {
      const st = storage();
      st.rule((c) => (c.op === 'get' && c.key === 'k:snap' ? 'hold' : 'auto'));
      const t = tab(st);
      await micro();
      const snap = st.take((c) => c.key === 'k:snap');
      snap.land();
      for (let i = 0; i < k; i++) await Promise.resolve();
      const mark = st.mark();
      t.mesh.close();
      const inside = claimsOf(st.since(mark, t.name));
      await settle();
      expect(claimsOf(st.since(mark, t.name))).toEqual(inside);
      expect(inside.map((c) => c.key)).toEqual(inside.length ? ['k:log'] : []);
      handed += inside.length;
      expect(st.map.has('k:log')).toBe(
        claimsOf(st.since(0, t.name)).length > 0,
      );
      await expect(t.mesh.whenAcked()).resolves.toBeUndefined();
    }
    expect(handed).toBeGreaterThan(0);
  });

  it('a first record that is refused ends the shell moved; one with no known answer, storage', async () => {
    for (const [how, reason] of [
      ['refuse', 'moved'],
      ['fail', 'storage'],
    ] as const) {
      const st = storage();
      st.rule((c) => (c.op === 'claim' ? how : 'auto'));
      const t = tab(st);
      await settle();
      expect(t.mesh.status()).toBe('ejected');
      expect(t.mesh.health()).toMatchObject({ status: 'storage', reason });
      await expect(t.mesh.whenAcked()).rejects.toThrow(reason);
      expect(locks?.held.has(NAME)).toBe(false);
      expect(t.net.connections()).toBe(0);
    }
  });

  // a storage another tab wrote and cleared: a tab that loads it writes its first record over that tip
  async function clearedByAnother(st: Storage) {
    const p = await live(st);
    p.write({ a: 1 });
    await settle();
    await p.mesh.clearOutbox();
    await settle();
    expect(st.map.get('k:log')?.rank).toBeGreaterThan(1);
  }

  it.each(['not stored', 'stored'] as const)(
    'a shell ended at its first record (answer unknown, %s): a clear after the ending knows the tip and its own instance, and resolves',
    async (landed) => {
      const st = storage();
      await clearedByAnother(st);
      st.rule((c) => (c.op === 'claim' ? 'hold' : 'auto'));
      const a = tab(st);
      await settle();
      const born = st.take((c) => c.op === 'claim' && c.tab === a.name);
      if (landed === 'stored') born.landThenFail();
      else born.fail('disk');
      await settle();
      expect(a.mesh.health()).toMatchObject({
        status: 'storage',
        reason: 'storage',
      });
      st.rule(() => 'auto');
      await expect(a.mesh.clearOutbox()).resolves.toBeUndefined();
      expect((await st.load()).state.origin).toBeNull();
    },
  );

  it('a shell ended at its first record: a clear after the ending is moved once another tab wrote', async () => {
    const st = storage();
    await clearedByAnother(st);
    st.rule((c) => (c.op === 'claim' ? 'hold' : 'auto'));
    const a = tab(st);
    await settle();
    st.take((c) => c.op === 'claim' && c.tab === a.name).fail('disk');
    await settle();
    st.rule(() => 'auto');
    const b = await live(st);
    b.write({ b: 1 });
    await settle();
    b.mesh.close();
    await settle();
    const before = st.map.get('k:log');
    await expect(a.mesh.clearOutbox()).rejects.toThrow('moved');
    expect(st.map.get('k:log')).toEqual(before);
  });
});

describe('meshSync: storing while it clears', () => {
  it('a group the clear drops lowers storing in the health at once', async () => {
    const st = storage();
    const a = await live(st);
    st.rule((c) => (c.op === 'claim' ? 'hold' : 'auto'));
    a.write({ a: 1 });
    await micro();
    a.write({ a: 2 });
    await micro();
    expect(a.mesh.health().storing).toBe(2);
    const wipe = watched(a.mesh.clearOutbox());
    await micro();
    expect(a.mesh.status()).toBe('live');
    expect(a.mesh.health().storing).toBe(1);
    st.take((c) => c.op === 'claim').land();
    await settle();
    st.take((c) => c.op === 'claim').land();
    await settle();
    expect(wipe.state).toBe('resolved');
  });
});

describe('meshSync: a clear after an ending, when the lock manager fails', () => {
  it('an ifAvailable request that rejects goes on as with no lock manager', async () => {
    locks?.restore();
    locks = undefined;
    let calls = 0;
    const nav = globalThis.navigator as unknown as { locks?: unknown };
    Object.defineProperty(nav, 'locks', {
      configurable: true,
      value: {
        request: (_n: string, _o: unknown, cb: (l: unknown) => unknown) => {
          // the boot's probe is granted and held; every later request fails
          if (++calls > 1) return Promise.reject(new Error('broken'));
          return Promise.resolve().then(() => cb({ name: NAME }));
        },
      },
    });
    try {
      const st = storage();
      const a = await live(st);
      a.write({ a: 1 });
      await settle();
      a.eject();
      await settle();
      expect(a.mesh.status()).toBe('ejected');
      await expect(a.mesh.clearOutbox()).resolves.toBeUndefined();
      expect(calls).toBe(2);
      expect(pendingEnvelopes((await st.load()).state)).toEqual([]);
    } finally {
      delete nav.locks;
    }
  });
});

describe('meshSync: a close or a clear between the journal and the shell', () => {
  it.each(['close', 'clear'] as const)(
    'a %s at any microtask after a group is stored: nothing is sent after it, and nothing more is claimed than the clear',
    async (how) => {
      for (let k = 0; k <= 8; k++) {
        const st = storage();
        const a = await live(st);
        st.rule((c) => (c.op === 'claim' ? 'hold' : 'auto'));
        a.write({ a: 1 });
        await micro();
        const out = st.take((c) => c.op === 'claim');
        const sent = a.net.envs().length;
        out.land();
        for (let i = 0; i < k; i++) await Promise.resolve();
        const before = a.net.envs().length;
        const statuses: string[] = [];
        const mark = st.mark();
        st.rule(() => 'auto');
        if (how === 'close') a.mesh.close();
        else void a.mesh.clearOutbox().catch(() => undefined);
        const at = a.mesh.status();
        await settle();
        statuses.push(a.mesh.status());
        expect(a.net.envs().length).toBe(before);
        expect(before - sent).toBeLessThanOrEqual(1);
        const claims = claimsOf(st.since(mark, a.name));
        if (how === 'close') {
          expect(claims).toEqual([]);
          expect([at, ...statuses]).toEqual(['closed', 'closed']);
        } else {
          expect(claims).toHaveLength(1);
          expect(statuses).toEqual(['closed']);
          expect(pendingEnvelopes((await st.load()).state)).toEqual([]);
        }
        a.mesh.close();
      }
    },
  );
});
