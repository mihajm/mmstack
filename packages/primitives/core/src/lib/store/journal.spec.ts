import { describe, expect, it, vi } from 'vitest';
import {
  createJournal,
  journalStore,
  memoryJournalPort,
  storeJournalPort,
  type Journal,
  type JournalEntry,
  type JournalKeyValueStore,
  type JournalOptions,
  type JournalPort,
  type JournalStore,
} from './journal';

type Kind = 'get' | 'claim';
type Call = {
  readonly kind: Kind;
  readonly key: string;
  readonly value?: unknown;
  readonly rank?: number;
};
/** How a call is answered: as the store's contract says, or with a failure before or after it took effect. */
type Outcome = 'ok' | 'failBefore' | 'failAfter';
type Plan = Outcome | 'hold' | 'throwSync';
type Held = {
  readonly call: Call;
  release(outcome?: Outcome, reason?: string): void;
};

/** An in-memory JournalStore whose answers the test scripts: a call can fail before or after it took effect, throw, or be held. */
class ScriptedStore implements JournalStore {
  readonly data = new Map<string, JournalEntry>();
  readonly calls: Call[] = [];
  readonly held: Held[] = [];
  private readonly plans: {
    kind: Kind;
    key: string;
    plan: Plan;
    reason: string;
  }[] = [];

  constructor(private readonly sync = false) {}

  plan(kind: Kind, key: string, plan: Plan, reason = `failed ${kind} ${key}`) {
    this.plans.push({ kind, key, plan, reason });
  }
  hold(kind: Kind, key: string) {
    this.plan(kind, key, 'hold');
  }
  heldCall(kind: Kind, key: string): Held {
    const h = this.held.find((x) => x.call.kind === kind && x.call.key === key);
    if (!h) throw new Error(`nothing held for ${kind} ${key}`);
    this.held.splice(this.held.indexOf(h), 1);
    return h;
  }
  claims() {
    return this.calls.filter((c) => c.kind === 'claim');
  }
  dump() {
    return JSON.stringify(
      [...this.data].sort(([a], [b]) => a.localeCompare(b)),
    );
  }
  log(): { seq: number; inst: string; records?: number[]; clear?: true }[] {
    return (
      (this.data.get('j:log')?.value as { batches?: [] } | undefined)
        ?.batches ?? []
    );
  }

  get(key: string) {
    return this.answer({ kind: 'get', key }) as
      | JournalEntry
      | undefined
      | Promise<JournalEntry | undefined>;
  }
  claim(key: string, value: unknown, rank: number) {
    return this.answer({
      kind: 'claim',
      key,
      value: structuredClone(value),
      rank,
    }) as boolean | Promise<boolean>;
  }

  private land(c: Call): unknown {
    if (c.kind === 'get') return structuredClone(this.data.get(c.key));
    const cur = this.data.get(c.key);
    if (cur && cur.rank >= (c.rank as number)) return false;
    this.data.set(c.key, {
      value: structuredClone(c.value),
      rank: c.rank as number,
    });
    return true;
  }
  private answer(c: Call): unknown {
    this.calls.push(c);
    const i = this.plans.findIndex((p) => p.kind === c.kind && p.key === c.key);
    const p = i >= 0 ? this.plans.splice(i, 1)[0] : null;
    if (p?.plan === 'hold')
      return new Promise((resolve, reject) =>
        this.held.push({
          call: c,
          release: (outcome = 'ok', reason = `failed ${c.kind} ${c.key}`) => {
            const v = outcome === 'failBefore' ? undefined : this.land(c);
            if (outcome === 'ok') resolve(v);
            else reject(new Error(reason));
          },
        }),
      );
    if (p?.plan === 'throwSync') throw new Error(p.reason);
    const v = p?.plan === 'failBefore' ? undefined : this.land(c);
    if (p && p.plan !== 'ok') {
      const e = new Error(p.reason);
      if (this.sync) throw e;
      return Promise.reject(e);
    }
    return this.sync ? v : Promise.resolve(v);
  }
}

type List = readonly number[];
const isNum = (v: unknown): v is number => typeof v === 'number';
const isList = (v: unknown): v is List => Array.isArray(v) && v.every(isNum);
const OPTS: JournalOptions<number, List> = {
  fold: (s, r) => [...s, r],
  initial: [],
  isRecord: isNum,
  isState: isList,
};
const KEY = 'j';

const journalOver = (store: JournalStore, opts = OPTS) =>
  createJournal(storeJournalPort(store, KEY), opts);

async function loaded(store: JournalStore, opts = OPTS) {
  const j = journalOver(store, opts);
  await j.load();
  return j;
}

/** Lets every answered call and its continuations run. */
const settle = () => new Promise<void>((r) => setTimeout(r, 0));

type Seen<T> = {
  status: 'pending' | 'resolved' | 'rejected';
  value?: T;
  error?: Error;
};
function track<T>(p: Promise<T>): Seen<T> {
  const s: Seen<T> = { status: 'pending' };
  p.then(
    (v) => {
      s.status = 'resolved';
      s.value = v;
    },
    (e: Error) => {
      s.status = 'rejected';
      s.error = e;
    },
  );
  return s;
}
async function rejection(p: Promise<unknown>): Promise<Error> {
  return p.then(
    () => {
      throw new Error('expected a rejection, got a resolution');
    },
    (e: unknown) => {
      expect(e).toBeInstanceOf(Error);
      return e as Error;
    },
  );
}
const reasonOf = async (p: Promise<unknown>) => (await rejection(p)).message;
const freshState = async (store: JournalStore, opts = OPTS) =>
  (await journalOver(store, opts).load()).state;

describe('journal: order and batches', () => {
  it('records are stored in submission order and load back folded', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record(1);
    await j.record([2, 3]);
    await j.record(4);
    expect(j.durable()).toEqual([1, 2, 3, 4]);
    expect(await freshState(store)).toEqual([1, 2, 3, 4]);
  });

  it('records submitted in one synchronous turn share one stored batch', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await Promise.all([j.record(1), j.record([2, 3]), j.record(4)]);
    expect(store.claims().map((c) => [c.key, c.rank])).toEqual([['j:log', 1]]);
    expect(store.log().map((b) => b.records)).toEqual([[1, 2, 3, 4]]);
  });

  it('a record submitted while an append is in the store hands goes in the next batch', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.hold('claim', 'j:log');
    const first = track(j.record(1));
    await settle();
    const second = track(j.record(2));
    const third = track(j.record(3));
    await settle();
    expect(store.claims().length).toBe(1);
    expect([first.status, second.status, third.status]).toEqual([
      'pending',
      'pending',
      'pending',
    ]);
    store.heldCall('claim', 'j:log').release();
    await settle();
    expect([first.status, second.status, third.status]).toEqual([
      'resolved',
      'resolved',
      'resolved',
    ]);
    expect(store.log().map((b) => [b.seq, b.records])).toEqual([
      [1, [1]],
      [2, [2, 3]],
    ]);
    expect(await freshState(store)).toEqual([1, 2, 3]);
  });

  it('an idle journal starts its batch in the first microtask: a record made in the next microtask waits for the next batch', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    void j.record(1);
    queueMicrotask(() => void j.record(2));
    await settle();
    expect(store.log().map((b) => b.records)).toEqual([[1], [2]]);
  });

  it('the next batch starts in the continuation that released the last one: a record made by a released record waits for the batch after', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.hold('claim', 'j:log');
    void j.record(1).then(() => void j.record(3));
    await settle();
    void j.record(2);
    store.heldCall('claim', 'j:log').release();
    await settle();
    expect(store.log().map((b) => b.records)).toEqual([[1], [2], [3]]);
  });

  it('record() resolves only after its claim answered stored', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.hold('claim', 'j:log');
    const r = track(j.record(1));
    await settle();
    expect(r.status).toBe('pending');
    expect(j.durable()).toEqual([]);
    store.heldCall('claim', 'j:log').release();
    await settle();
    expect(r.status).toBe('resolved');
    expect(j.durable()).toEqual([1]);
    expect(j.tip()?.rank).toBe(1);
  });

  it('an empty group resolves with its batch, and alone it is an empty batch', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record([]);
    expect(store.log().map((b) => b.records)).toEqual([[]]);
    await Promise.all([j.record([]), j.record(7)]);
    expect(store.log().map((b) => b.records)).toEqual([[], [7]]);
    expect(await freshState(store)).toEqual([7]);
  });
});

describe('journal: endings', () => {
  it("a refused append rejects 'moved' for that batch and every later call, and is final", async () => {
    const store = new ScriptedStore();
    const a = await loaded(store);
    const b = await loaded(store);
    await b.record(1);
    const ga = a.record(2);
    expect(await reasonOf(ga)).toBe('moved');
    expect(a.failed()).toBe('moved');
    const before = store.calls.length;
    expect(await reasonOf(a.record(3))).toBe('moved');
    expect(await reasonOf(a.compact())).toBe('moved');
    expect(await reasonOf(a.clear())).toBe('moved');
    await settle();
    expect(store.calls.length).toBe(before);
    expect(await freshState(store)).toEqual([1]);
  });

  it('an append that fails before it took effect rejects with the store reason and its cause, and later calls reject with it', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record(1);
    store.hold('claim', 'j:log');
    const a = j.record(2);
    const b = j.record(3);
    await settle();
    const queued = j.record(4);
    store.heldCall('claim', 'j:log').release('failBefore', 'disk full');
    for (const p of [a, b, queued]) {
      const e = await rejection(p);
      expect(e.message).toBe('disk full');
      expect((e.cause as Error).message).toBe('disk full');
    }
    expect(j.failed()).toBe('disk full');
    expect(await reasonOf(j.record(5))).toBe('disk full');
    expect(j.tip()?.rank).toBe(1);
    expect(await freshState(store)).toEqual([1]);
  });

  it('an append that took effect and then failed rejects too: the instance says neither stored nor not stored', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.plan('claim', 'j:log', 'failAfter', 'timeout after write');
    expect(await reasonOf(j.record(1))).toBe('timeout after write');
    expect(j.failed()).toBe('timeout after write');
    expect(j.tip()?.rank).toBe(0);
    expect(await freshState(store)).toEqual([1]);
  });

  it('the cause is the value storage threw, even when it is not an Error', async () => {
    const thrown = { code: 7 };
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.claim = () => Promise.reject(thrown);
    const e = await rejection(j.record(1));
    expect(e.message).toBe('[object Object]');
    expect(e.cause).toBe(thrown);
    expect(j.failed()).toBe('[object Object]');
  });

  it('a snapshot claim that fails ends the journal with its reason', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record(1);
    store.plan('claim', 'j:snap', 'failBefore', 'no room');
    const e = await rejection(j.compact());
    expect(e.message).toBe('no room');
    expect(j.failed()).toBe('no room');
    expect(await reasonOf(j.record(2))).toBe('no room');
  });

  it('a refused snapshot claim does not end the journal: the compaction resolves and the next append trims', async () => {
    const store = new ScriptedStore();
    const a = await loaded(store);
    await a.record(1);
    await a.record(2);
    const b = await loaded(store);
    await b.compact();
    await a.compact();
    expect(a.failed()).toBeNull();
    await a.record(3);
    expect(store.log().map((x) => x.seq)).toEqual([3]);
    expect(await freshState(store)).toEqual([1, 2, 3]);
  });

  it('a fold that throws on a stored batch ends the journal with its reason and leaves no promise pending', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store, {
      ...OPTS,
      fold: (s, r) => {
        if (r === 13) throw new Error('unlucky');
        return [...s, r];
      },
    });
    store.hold('claim', 'j:log');
    const g = track(j.record(13));
    await settle();
    const k = track(j.compact());
    store.heldCall('claim', 'j:log').release();
    await settle();
    expect([g.status, k.status]).toEqual(['rejected', 'rejected']);
    expect(g.error?.message).toBe('unlucky');
    expect(j.failed()).toBe('unlucky');
  });

  it('a stored record the fold throws on makes load reject unreadable and writes nothing', async () => {
    const store = new ScriptedStore();
    const w = await loaded(store);
    await w.record(13);
    const before = store.dump();
    const j = journalOver(store, {
      ...OPTS,
      fold: () => {
        throw new Error('no');
      },
    });
    expect(await reasonOf(j.load())).toBe('unreadable');
    expect(j.failed()).toBe('unreadable');
    expect(store.dump()).toBe(before);
  });
});

describe('journal: refusals before load, after clear and after close', () => {
  it('before load() resolves, record(), compact() and clear() reject not loaded', async () => {
    const store = new ScriptedStore();
    const j = journalOver(store);
    expect(await reasonOf(j.record(1))).toBe('not loaded');
    store.hold('get', 'j:log');
    const load = track(j.load());
    expect(await reasonOf(j.record(1))).toBe('not loaded');
    expect(await reasonOf(j.compact())).toBe('not loaded');
    expect(await reasonOf(j.clear())).toBe('not loaded');
    expect(j.tip()).toBeNull();
    store.heldCall('get', 'j:log').release();
    await settle();
    expect(load.status).toBe('resolved');
    expect(store.claims()).toEqual([]);
    await j.record(1);
    expect(await freshState(store)).toEqual([1]);
  });

  it('after clear(), record(), compact() and clear() reject cleared', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record(1);
    await j.clear();
    expect(await reasonOf(j.record(2))).toBe('cleared');
    expect(await reasonOf(j.compact())).toBe('cleared');
    expect(await reasonOf(j.clear())).toBe('cleared');
    expect(j.failed()).toBeNull();
  });

  it('a later call on an ended journal gives the first reason it stopped for: clear() after a failure, then close()', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.plan('claim', 'j:log', 'failBefore', 'broken');
    expect(await reasonOf(j.record(1))).toBe('broken');
    expect(await reasonOf(j.clear())).toBe('broken');
    j.close();
    expect(await reasonOf(j.record(2))).toBe('broken');
    expect(j.failed()).toBe('broken');
  });

  it('load() twice returns the same promise', async () => {
    const store = new ScriptedStore();
    const j = journalOver(store);
    const p = j.load();
    expect(j.load()).toBe(p);
    await p;
    expect(store.calls.filter((c) => c.kind === 'get').length).toBe(2);
  });
});

describe('journal: load', () => {
  it('loads the initial state from an empty store, at the tip 0', async () => {
    const store = new ScriptedStore();
    const j = journalOver(store, { ...OPTS, initial: [42] });
    expect(await j.load()).toEqual({
      state: [42],
      tip: { rank: 0, instance: '' },
    });
    expect(j.durable()).toEqual([42]);
    expect(store.claims()).toEqual([]);
  });

  it('reads the log first, then the snapshot', async () => {
    const store = new ScriptedStore();
    await loaded(store);
    expect(store.calls.map((c) => c.key)).toEqual(['j:log', 'j:snap']);
  });

  it('folds the snapshot and the batches above it; the tip is the higher rank, named by its batch or snapshot', async () => {
    const store = new ScriptedStore();
    store.data.set('j:snap', {
      value: { v: 2, seq: 2, inst: 's', state: [1, 2] },
      rank: 2,
    });
    store.data.set('j:log', {
      value: {
        v: 2,
        batches: [
          { seq: 2, inst: 'x', records: [99] },
          { seq: 3, inst: 'y', records: [3] },
        ],
      },
      rank: 3,
    });
    const j = journalOver(store);
    expect(await j.load()).toEqual({
      state: [1, 2, 3],
      tip: { rank: 3, instance: 'y' },
    });
    await j.record(4);
    expect(store.log().map((b) => b.seq)).toEqual([3, 4]);
    expect(await freshState(store)).toEqual([1, 2, 3, 4]);
    store.data.set('j:snap', {
      value: { v: 2, seq: 5, inst: 'z', state: [5] },
      rank: 5,
    });
    expect((await journalOver(store).load()).tip).toEqual({
      rank: 5,
      instance: 'z',
    });
  });

  const write = (log: unknown, snap?: unknown) => {
    const store = new ScriptedStore();
    if (log !== undefined) store.data.set('j:log', log as JournalEntry);
    if (snap !== undefined) store.data.set('j:snap', snap as JournalEntry);
    return store;
  };
  const logAt = (v: number) => ({
    value: { v, batches: [{ seq: 1, inst: 'a', records: [1] }] },
    rank: 1,
  });
  const snapAt = (v: number) => ({
    value: { v, seq: 1, inst: 'a', state: [1] },
    rank: 1,
  });
  it('the same log and snapshot at the current format are readable', async () => {
    expect((await freshState(write(logAt(2)))).length).toBe(1);
    expect((await freshState(write(undefined, snapAt(2)))).length).toBe(1);
  });
  const cases: [string, ScriptedStore][] = [
    ['the log at the old format', write(logAt(1))],
    ['the log at a newer format', write(logAt(3))],
    ['the snapshot at the old format', write(undefined, snapAt(1))],
    ['the snapshot at a newer format', write(undefined, snapAt(3))],
    ['a null entry', write(null)],
    [
      'a record the options refuse',
      write({
        value: { v: 2, batches: [{ seq: 1, inst: 'a', records: ['x'] }] },
        rank: 1,
      }),
    ],
    ['a state the options refuse', undefined as unknown as ScriptedStore],
  ];
  cases[6][1] = write(undefined, {
    value: { v: 2, seq: 1, inst: 'a', state: 'x' },
    rank: 1,
  });
  for (const [name, store] of cases)
    it(`rejects unreadable over ${name}, issues no claim, and leaves the store unchanged`, async () => {
      const before = store.dump();
      const j = journalOver(store);
      expect(await reasonOf(j.load())).toBe('unreadable');
      expect(j.failed()).toBe('unreadable');
      expect(await reasonOf(j.record(1))).toBe('not loaded');
      await settle();
      expect(store.claims()).toEqual([]);
      expect(store.dump()).toBe(before);
    });
});

describe('journal: compact', () => {
  it('claims the snapshot at the tip, and the next append trims the log to the batches above it', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record(1);
    await j.record(2);
    await j.compact();
    expect(store.data.get('j:snap')?.rank).toBe(2);
    expect(store.log().map((b) => b.seq)).toEqual([1, 2]);
    await j.record(3);
    expect(store.log().map((b) => b.seq)).toEqual([3]);
    expect(await freshState(store)).toEqual([1, 2, 3]);
  });

  it('with nothing above the known snapshot it resolves without a store call', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.compact();
    await j.record(1);
    await j.compact();
    const n = store.calls.length;
    await j.compact();
    expect(store.calls.length).toBe(n);
  });

  it('a second call while one runs joins it, and one snapshot claim is made: a clear() during the claim rejects neither', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record(1);
    store.hold('claim', 'j:snap');
    const a = track(j.compact());
    await settle();
    const b = track(j.compact());
    const c = track(j.clear());
    store.heldCall('claim', 'j:snap').release();
    await settle();
    expect([a.status, b.status, c.status]).toEqual([
      'resolved',
      'resolved',
      'resolved',
    ]);
    expect(store.claims().filter((x) => x.key === 'j:snap').length).toBe(1);
  });

  it('a compaction asked for while an append is out goes before the next append', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.hold('claim', 'j:log');
    void j.record(1);
    await settle();
    const k = j.compact();
    void j.record(2);
    store.heldCall('claim', 'j:log').release();
    await k;
    await settle();
    expect(store.claims().map((c) => [c.key, c.rank])).toEqual([
      ['j:log', 1],
      ['j:snap', 1],
      ['j:log', 2],
    ]);
  });
});

describe('journal: clear', () => {
  it('a clear batch is a tail of itself; a fresh journal loads the initial state and the cleared one rejects records', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record(1);
    await j.record(2);
    await j.clear();
    expect(store.log()).toEqual([
      { seq: 3, inst: expect.any(String), clear: true },
    ]);
    expect(j.durable()).toEqual([]);
    expect(await freshState(store)).toEqual([]);
    const k = await loaded(store);
    await k.record(5);
    expect(await freshState(store)).toEqual([5]);
  });

  it('waits for the append in the store hands, whose records resolve, and rejects records not yet appended', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.hold('claim', 'j:log');
    const inflight = track(j.record(1));
    await settle();
    const queued = track(j.record(2));
    const cleared = track(j.clear());
    await settle();
    expect(queued.status).toBe('rejected');
    expect(queued.error?.message).toBe('cleared');
    store.heldCall('claim', 'j:log').release();
    await settle();
    expect([inflight.status, cleared.status]).toEqual(['resolved', 'resolved']);
    expect(await freshState(store)).toEqual([]);
  });
});

describe('journal: synchronous stores', () => {
  it('works over a store whose methods answer without promises', async () => {
    const store = new ScriptedStore(true);
    const j = await loaded(store);
    await j.record(1);
    await j.compact();
    await j.record(2);
    expect(await freshState(store)).toEqual([1, 2]);
  });

  it('a claim that throws synchronously ends the journal with its reason', async () => {
    const store = new ScriptedStore(true);
    const j = await loaded(store);
    store.plan('claim', 'j:log', 'throwSync', 'sync boom');
    expect(await reasonOf(j.record(1))).toBe('sync boom');
    expect(j.failed()).toBe('sync boom');
  });

  it('a get that throws synchronously makes load reject unreadable', async () => {
    const store = new ScriptedStore(true);
    store.plan('get', 'j:log', 'throwSync');
    expect(await reasonOf(journalOver(store).load())).toBe('unreadable');
  });
});

describe('journal: the stored format', () => {
  it('lays out the two keys and their values exactly', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record([1, 2]);
    await j.compact();
    await j.record(3);
    const me = j.tip()?.instance;
    expect(store.dump()).toBe(
      JSON.stringify([
        [
          'j:log',
          {
            value: { v: 2, batches: [{ seq: 2, inst: me, records: [3] }] },
            rank: 2,
          },
        ],
        [
          'j:snap',
          { value: { v: 2, seq: 1, inst: me, state: [1, 2] }, rank: 1 },
        ],
      ]),
    );
  });
});

describe('journal: delivery timing', () => {
  it('close() between the two reads of a load: the load rejects closed and no further call is made', async () => {
    const store = new ScriptedStore();
    store.hold('get', 'j:snap');
    const j = journalOver(store);
    const load = track(j.load());
    await settle();
    expect(store.calls.map((c) => c.key)).toEqual(['j:log', 'j:snap']);
    j.close();
    store.heldCall('get', 'j:snap').release();
    await settle();
    expect(load.error?.message).toBe('closed');
    expect(store.calls.length).toBe(2);
    expect(j.tip()).toBeNull();
  });

  it('close() while the log read is held: the second read is never issued', async () => {
    const store = new ScriptedStore();
    store.hold('get', 'j:log');
    const j = journalOver(store);
    const load = track(j.load());
    j.close();
    store.heldCall('get', 'j:log').release();
    await settle();
    expect(load.error?.message).toBe('closed');
    expect(store.calls.map((c) => c.key)).toEqual(['j:log']);
  });

  it('close() and clear() called in the delivery of the load: nothing is claimed after close(), and a clear claims only its batch', async () => {
    const store = new ScriptedStore();
    const a = journalOver(store);
    const after = await a.load().then(() => {
      a.close();
      return reasonOf(a.record(1));
    });
    await settle();
    expect(after).toBe('closed');
    expect(store.claims()).toEqual([]);
    const b = journalOver(store);
    const cleared = await b.load().then(() => b.clear());
    expect(cleared).toBeUndefined();
    expect(store.log()).toEqual([
      { seq: 1, inst: expect.any(String), clear: true },
    ]);
  });

  it('close() in the delivery of a stored record: the batch already in the store hands rejects closed and no call follows', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.hold('claim', 'j:log');
    const first = j.record(1);
    await settle();
    const second = track(j.record(2));
    const closedIn = first.then(() => j.close());
    store.heldCall('claim', 'j:log').release();
    await closedIn;
    await settle();
    expect(store.claims().length).toBe(2);
    expect(second.error?.message).toBe('closed');
    expect(store.held.length).toBe(0);
    expect(await freshState(store)).toEqual([1, 2]);
  });

  it('clear() in the delivery of a stored record, with a batch in the store hands: the clear is the next call', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.hold('claim', 'j:log');
    const first = j.record(1);
    await settle();
    const second = track(j.record(2));
    const third = track(j.record(3));
    let cleared: Seen<void> | null = null;
    void first.then(() => {
      void j.record(4).catch(() => undefined);
      cleared = track(j.clear());
    });
    store.heldCall('claim', 'j:log').release();
    await settle();
    await settle();
    expect([second.status, third.status]).toEqual(['resolved', 'resolved']);
    expect(cleared!.status).toBe('resolved');
    expect(store.claims().map((c) => c.rank)).toEqual([1, 2, 3]);
    expect(await freshState(store)).toEqual([]);
  });

  it('close() before load(): load rejects closed without a read', async () => {
    const store = new ScriptedStore();
    const j = journalOver(store);
    j.close();
    expect(await reasonOf(j.load())).toBe('closed');
    expect(store.calls).toEqual([]);
  });

  for (const which of ['j:log', 'j:snap'])
    it(`a failure of the ${which === 'j:log' ? 'first' : 'second'} read makes load reject unreadable, with no call after it`, async () => {
      const store = new ScriptedStore();
      store.plan('get', which, 'failBefore', 'read failed');
      const j = journalOver(store);
      expect(await reasonOf(j.load())).toBe('unreadable');
      expect(j.failed()).toBe('unreadable');
      await settle();
      expect(store.calls.map((c) => c.key)).toEqual(
        which === 'j:log' ? ['j:log'] : ['j:log', 'j:snap'],
      );
    });
});

describe('journal: value isolation', () => {
  it('a record array changed after record() does not change what is stored', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    const group = [1, 2];
    const p = j.record(group);
    group.push(3);
    await p;
    expect(store.log().map((b) => b.records)).toEqual([[1, 2]]);
  });

  it('the state returned by load() is a copy: changing it changes no snapshot and no later load', async () => {
    const store = new ScriptedStore();
    const w = await loaded(store);
    await w.record(1);
    const j = journalOver(store);
    const l = (await j.load()).state as number[];
    l.push(666);
    expect(j.durable()).not.toBe(l);
    await j.record(2);
    await j.compact();
    expect(store.data.get('j:snap')?.value).toMatchObject({ state: [1, 2] });
    expect(j.durable()).toEqual([1, 2]);
    expect(await freshState(store)).toEqual([1, 2]);
  });

  it('durable() is the journal own state: the same object at two calls with nothing stored between, a new one after a batch is stored', async () => {
    const store = new ScriptedStore();
    const j = journalOver(store);
    const before = j.durable();
    expect(j.durable()).toBe(before);
    await j.load();
    const a = j.durable();
    expect(j.durable()).toBe(a);
    store.hold('claim', 'j:log');
    const p = j.record(1);
    await settle();
    expect(j.durable()).toBe(a);
    store.heldCall('claim', 'j:log').release();
    await p;
    const b = j.durable();
    expect(b).not.toBe(a);
    expect(b).toEqual([1]);
    expect(j.durable()).toBe(b);
    await j.compact();
    expect(j.durable()).toBe(b);
    await j.record([2, 3]);
    expect(j.durable()).not.toBe(b);
    expect(j.durable()).toEqual([1, 2, 3]);
  });

  it('a claim is handed the journal own copy of each record, never the object given to record()', async () => {
    const given: unknown[] = [];
    const inner = new ScriptedStore();
    const store: JournalStore = {
      get: (k) => inner.get(k),
      claim: (k, v, r) => {
        for (const b of (v as { batches: { records?: unknown[] }[] }).batches)
          given.push(...(b.records ?? []));
        return inner.claim(k, v, r);
      },
    };
    const objs = [{ n: 1 }, { n: 2 }];
    const j = await loaded(store, {
      fold: (s, r) => [...s, (r as unknown as { n: number }).n],
      initial: [],
      isRecord: (v): v is number =>
        typeof (v as { n?: unknown }).n === 'number',
      isState: isList,
    });
    await j.record(objs as never);
    await j.record({ n: 3 } as never);
    expect(given.length).toBe(5);
    expect(given.some((r) => objs.includes(r as { n: number }))).toBe(false);
  });

  it('options are read once at creation: initial copied, compactAfter, fold, isRecord and isState changed afterwards change nothing', async () => {
    const store = new ScriptedStore();
    const opts = { ...OPTS, initial: [9], compactAfter: 1 } as {
      -readonly [K in keyof typeof OPTS]-?: (typeof OPTS)[K];
    };
    const j = journalOver(store, opts);
    (opts.initial as number[]).push(8);
    opts.compactAfter = Infinity;
    opts.fold = () => [666];
    opts.isRecord = (v): v is number => v === 'never';
    opts.isState = (v): v is List => v === 'never';
    expect((await j.load()).state).toEqual([9]);
    await j.record(1);
    await j.record(2);
    await settle();
    expect(store.data.get('j:snap')?.rank).toBe(2);
    expect(j.durable()).toEqual([9, 1, 2]);
  });

  it('tip() and the tip of load() are new objects at each call', async () => {
    const store = new ScriptedStore();
    const j = journalOver(store);
    const l = await j.load();
    expect(j.tip()).not.toBe(l.tip);
    expect(j.tip()).not.toBe(j.tip());
    expect(j.tip()).toEqual(l.tip);
  });
});

describe('journal: a record is refused at the call', () => {
  it("a group holding a record isRecord refuses rejects 'invalid' with no cause; nothing of it is stored, and the groups beside it share their batch", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    const bad = track(j.record([4, 'x' as never, 5]));
    await Promise.all([j.record(1), j.record(2)]);
    expect(bad.status).toBe('rejected');
    expect(bad.error?.message).toBe('invalid');
    expect(bad.error && 'cause' in bad.error).toBe(false);
    expect(store.log().map((b) => b.records)).toEqual([[1, 2]]);
    expect(j.failed()).toBeNull();
    await j.record(3);
    expect(await freshState(store)).toEqual([1, 2, 3]);
  });

  it("an isRecord that throws, and a group that cannot be copied, reject 'invalid' with the error as cause, and the journal goes on", async () => {
    const boom = new Error('guard broke');
    const store = new ScriptedStore();
    const j = await loaded(store, {
      ...OPTS,
      isRecord: (v): v is number => {
        if (v === 13) throw boom;
        return isNum(v);
      },
    });
    const a = await rejection(j.record(13));
    expect([a.message, a.cause]).toEqual(['invalid', boom]);
    const b = await rejection(j.record((() => 1) as never));
    expect(b.message).toBe('invalid');
    expect(b.cause).toBeInstanceOf(Error);
    expect(store.claims()).toEqual([]);
    await j.record(1);
    expect(await freshState(store)).toEqual([1]);
  });

  it("before the load and after an ending the first reason comes before 'invalid'", async () => {
    const store = new ScriptedStore();
    const j = journalOver(store);
    expect(await reasonOf(j.record('x' as never))).toBe('not loaded');
    await j.load();
    j.close();
    expect(await reasonOf(j.record('x' as never))).toBe('closed');
  });
});

describe('journal: every promise settles', () => {
  type Odd = { readonly n: number; readonly f?: () => number };
  const isOdd = (v: unknown): v is Odd => typeof v === 'object' && v !== null;
  const ODD: JournalOptions<number, Odd> = {
    fold: (s, r) => ({ n: s.n + r, f: () => r }),
    initial: { n: 0 },
    isRecord: isNum,
    isState: isOdd,
  };

  it('a compaction of a state the store cannot copy ends the journal with the store error as an unknown outcome; what is queued rejects with it', async () => {
    for (const port of ['scripted', 'memory'] as const) {
      const store = new ScriptedStore();
      const j = createJournal(
        port === 'memory' ? memoryJournalPort() : storeJournalPort(store, KEY),
        ODD,
      );
      await j.load();
      await j.record(1);
      const k = track(j.compact());
      await settle();
      const r = track(j.record(2));
      await settle();
      expect([k.status, r.status], port).toEqual(['rejected', 'rejected']);
      expect(k.error?.cause, port).toBeInstanceOf(Error);
      expect(r.error?.message, port).toBe(k.error?.message);
      expect(j.failed(), port).toBe(k.error?.message);
    }
  });

  it("a load whose state cannot be copied rejects 'unreadable' with the error as cause, is not loaded, and takes no record", async () => {
    const store = new ScriptedStore();
    store.data.set('j:log', {
      value: { v: 2, batches: [{ seq: 1, inst: 'w', records: [1] }] },
      rank: 1,
    });
    const j = journalOver(store, ODD as never);
    const e = await rejection(j.load());
    expect(e.message).toBe('unreadable');
    expect(e.cause).toBeInstanceOf(Error);
    expect(j.failed()).toBe('unreadable');
    expect(j.tip()).toBeNull();
    expect(await reasonOf(j.record(2))).toBe('not loaded');
    await settle();
    expect(store.claims()).toEqual([]);
  });

  it('createJournal throws when initial cannot be copied, and makes no store call', () => {
    const store = new ScriptedStore();
    expect(() =>
      journalOver(store, { ...OPTS, initial: [() => 1] as never }),
    ).toThrow();
    expect(store.calls).toEqual([]);
  });

  it("a store failure whose value has no string form, or an Error whose message cannot be read, is reported 'unknown' with that value as cause", async () => {
    const bare = Object.create(null) as object;
    const sly = new Error('x');
    Object.defineProperty(sly, 'message', {
      get() {
        throw new Error('no message');
      },
    });
    for (const thrown of [bare, sly]) {
      const store = new ScriptedStore();
      const j = await loaded(store);
      store.claim = () => Promise.reject(thrown);
      const g = j.record(1);
      const q = j.record(2);
      const e = await rejection(g);
      expect([e.message, e.cause]).toEqual(['unknown', thrown]);
      expect(await reasonOf(q)).toBe('unknown');
      expect(j.failed()).toBe('unknown');
    }
  });

  it('a port whose claim or read throws synchronously: the claim is an unknown outcome, the read makes the load unreadable', async () => {
    const mem = memoryJournalPort();
    const j = createJournal(
      {
        read: mem.read,
        claim: () => {
          throw new Error('port broke');
        },
      },
      OPTS,
    );
    await j.load();
    expect(await reasonOf(j.record(1))).toBe('port broke');
    const k = createJournal(
      {
        read: () => {
          throw new Error('no read');
        },
        claim: mem.claim,
      },
      OPTS,
    );
    expect(await reasonOf(k.load())).toBe('unreadable');
  });
});

describe('journal: a check or a copy that stops the journal during record()', () => {
  const stoppingCheck = (
    stop: (j: Journal<number, List>) => void,
  ): {
    opts: JournalOptions<number, List>;
    arm(j: Journal<number, List>): void;
  } => {
    let target: Journal<number, List> | null = null;
    return {
      opts: {
        ...OPTS,
        isRecord: (v): v is number => {
          const j = target;
          target = null;
          if (j) stop(j);
          return isNum(v);
        },
      },
      arm: (j) => {
        target = j;
      },
    };
  };

  it("an isRecord that calls close(): the record rejects 'closed' and nothing of it is stored", async () => {
    const store = new ScriptedStore();
    const c = stoppingCheck((j) => j.close());
    const j = await loaded(store, c.opts);
    c.arm(j);
    expect(await reasonOf(j.record(1))).toBe('closed');
    await settle();
    expect(store.claims()).toEqual([]);
    expect(await freshState(store)).toEqual([]);
  });

  it("an isRecord that calls close() and refuses the record: the record rejects 'closed', as a call after close() does", async () => {
    const store = new ScriptedStore();
    const c = stoppingCheck((j) => j.close());
    const j = await loaded(store, c.opts);
    c.arm(j);
    expect(await reasonOf(j.record('x' as never))).toBe('closed');
  });

  it("an isRecord that calls clear(): the record rejects 'cleared', the clear is stored and nothing of the record is", async () => {
    const store = new ScriptedStore();
    let cleared: Promise<void> | null = null;
    const c = stoppingCheck((j) => {
      cleared = j.clear();
    });
    const j = await loaded(store, c.opts);
    await j.record(0);
    c.arm(j);
    expect(await reasonOf(j.record(1))).toBe('cleared');
    await cleared;
    expect(store.log()).toEqual([{ seq: 2, inst: j.instance(), clear: true }]);
    expect(await freshState(store)).toEqual([]);
  });

  it("a record whose getter calls close() while it is copied: the record rejects 'closed' and nothing is stored", async () => {
    type Rec = { readonly n: number };
    const isRec = (v: unknown): v is Rec =>
      typeof v === 'object' && v !== null && typeof (v as Rec).n === 'number';
    const store = new ScriptedStore();
    const j = createJournal<Rec, readonly Rec[]>(storeJournalPort(store, KEY), {
      fold: (s, r) => [...s, r],
      initial: [],
      isRecord: isRec,
      isState: (v): v is readonly Rec[] => Array.isArray(v),
    });
    await j.load();
    const rec = {
      get n() {
        j.close();
        return 1;
      },
    };
    expect(await reasonOf(j.record(rec))).toBe('closed');
    await settle();
    expect(store.claims()).toEqual([]);
  });
});

describe('journal: what a store answers', () => {
  it('a claim answer that is neither true nor false is an unknown outcome with the answer as cause, at an append and at a snapshot', async () => {
    for (const answer of [undefined, null, 0, 1, 'true', {}]) {
      const store = new ScriptedStore();
      const j = await loaded(store);
      store.claim = () => Promise.resolve(answer as never);
      const e = await rejection(j.record(1));
      expect(e.message, String(answer)).not.toBe('moved');
      expect(e.message).toBe(String(answer));
      expect(e.cause).toBe(answer);
      expect(j.failed()).toBe(String(answer));
      const s = new ScriptedStore();
      const k = await loaded(s);
      await k.record(1);
      const real = s.claim.bind(s);
      s.claim = (key, v, r) =>
        key === 'j:snap' ? Promise.resolve(answer as never) : real(key, v, r);
      const c = await rejection(k.compact());
      expect(c.cause, String(answer)).toBe(answer);
    }
  });

  it("a store failure whose message is one of the journal words is reported as 'storage: <word>', at an append and at a snapshot", async () => {
    const words = [
      'moved',
      'cleared',
      'closed',
      'exhausted',
      'unreadable',
      'not loaded',
      'invalid',
    ];
    for (const word of words) {
      const store = new ScriptedStore();
      const j = await loaded(store);
      store.plan('claim', 'j:log', 'failBefore', word);
      const e = await rejection(j.record(1));
      expect(e.message).toBe('storage: ' + word);
      expect((e.cause as Error).message).toBe(word);
      expect(j.failed()).toBe('storage: ' + word);
      const s = new ScriptedStore();
      const k = await loaded(s);
      await k.record(1);
      s.plan('claim', 'j:snap', 'failAfter', word);
      expect(await reasonOf(k.compact())).toBe('storage: ' + word);
    }
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.plan('claim', 'j:log', 'failBefore', 'moved on');
    expect(await reasonOf(j.record(1))).toBe('moved on');
  });

  it('a store that rejects with nothing: the rejection carries the cause undefined', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.claim = () => Promise.reject(undefined);
    const e = await rejection(j.record(1));
    expect(e.message).toBe('undefined');
    expect('cause' in e).toBe(true);
    expect(e.cause).toBeUndefined();
  });

  it('compactAfter must be a whole number of at least 1, or Infinity: anything else throws at creation', () => {
    for (const bad of [0, -1, 0.5, 1.5, Number.NaN, -Infinity, '3'])
      expect(
        () =>
          journalOver(new ScriptedStore(), {
            ...OPTS,
            compactAfter: bad as number,
          }),
        String(bad),
      ).toThrow(RangeError);
    for (const good of [1, 2, 1_000_000, Infinity, undefined])
      expect(() =>
        journalOver(new ScriptedStore(), { ...OPTS, compactAfter: good }),
      ).not.toThrow();
  });
});

describe('journal: instance identifiers', () => {
  it('journals opened one after another over one store never repeat an identifier, and no tip token equals another at the same rank', async () => {
    const port = memoryJournalPort();
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const j = createJournal(port, OPTS);
      await j.load();
      await j.record(i);
      const t = j.tip();
      expect(t?.rank).toBe(i + 1);
      expect(seen.has(t?.instance ?? '')).toBe(false);
      seen.add(t?.instance ?? '');
      j.close();
    }
    const a = createJournal(memoryJournalPort(), OPTS);
    const b = createJournal(memoryJournalPort(), OPTS);
    await Promise.all([a.load(), b.load()]);
    await Promise.all([a.record(1), b.record(1)]);
    expect(a.tip()?.rank).toBe(b.tip()?.rank);
    expect(a.tip()?.instance).not.toBe(b.tip()?.instance);
  });
  it('instance() is readable before the load and is the instance in the tip and in the stored batch after the first stored batch', async () => {
    const store = new ScriptedStore();
    const j = journalOver(store);
    const before = j.instance();
    expect(typeof before).toBe('string');
    expect(before).not.toBe('');
    expect(store.calls).toEqual([]);
    await j.load();
    expect(j.instance()).toBe(before);
    await j.record(1);
    expect(j.tip()).toEqual({ rank: 1, instance: before });
    expect(store.log().at(-1)?.inst).toBe(before);
    j.close();
    expect(j.instance()).toBe(before);
  });
  it('instance() differs between two journals over one store, and each names its own batches', async () => {
    const store = new ScriptedStore();
    const a = await loaded(store);
    await a.record(1);
    a.close();
    const b = await loaded(store);
    expect(b.instance()).not.toBe(a.instance());
    expect(b.tip()).toEqual({ rank: 1, instance: a.instance() });
    await b.record(2);
    expect(store.log().map((x) => x.inst)).toEqual([
      a.instance(),
      b.instance(),
    ]);
    expect(b.tip()).toEqual({ rank: 2, instance: b.instance() });
  });
});

describe('journal: limits', () => {
  const seeded = (rank: number) => {
    const store = new ScriptedStore();
    store.data.set('j:log', {
      value: { v: 2, batches: [{ seq: rank, inst: 'w0', records: [5] }] },
      rank,
    });
    store.data.set('j:snap', {
      value: { v: 2, seq: rank - 1, inst: 'w0', state: [4] },
      rank: rank - 1,
    });
    return store;
  };
  for (const rank of [2 ** 31 - 2, 2 ** 31, 2 ** 32 - 1, 2 ** 32 + 1])
    it(`appends and a clear after loading the rank ${rank} claim the next whole numbers`, async () => {
      const store = seeded(rank);
      const j = await loaded(store);
      await j.record(6);
      await j.record(7);
      await j.clear();
      expect(store.claims().map((c) => c.rank)).toEqual([
        rank + 1,
        rank + 2,
        rank + 3,
      ]);
      expect((await journalOver(store).load()).tip.rank).toBe(rank + 3);
    });

  it("just below the highest safe integer: the last append is stored, the next is not issued and ends 'exhausted', and clear() rejects with it", async () => {
    const MAX = Number.MAX_SAFE_INTEGER;
    const store = seeded(MAX - 2);
    const j = await loaded(store);
    await j.record(6);
    await j.compact();
    await j.record(7);
    expect(j.tip()?.rank).toBe(MAX);
    const n = store.claims().length;
    expect(await reasonOf(j.record(8))).toBe('exhausted');
    expect(j.failed()).toBe('exhausted');
    expect(await reasonOf(j.clear())).toBe('exhausted');
    expect(store.claims().length).toBe(n);
    expect(await freshState(store)).toEqual([4, 5, 6, 7]);
  });

  it('a single batch far larger than compactAfter batches of records is one batch, stored whole, and compacted after', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store, { ...OPTS, compactAfter: 2 });
    const big = Array.from({ length: 10_000 }, (_, i) => i);
    await j.record(big);
    expect(store.log().length).toBe(1);
    await j.record(1);
    await j.record(2);
    await settle();
    expect(store.data.get('j:snap')?.rank).toBe(3);
    await j.record(3);
    expect(store.log().map((b) => b.seq)).toEqual([4]);
    expect(await freshState(store)).toEqual([...big, 1, 2, 3]);
  });

  it('compactAfter 1 snapshots after every second batch kept, and the stored log never holds more than two batches', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store, { ...OPTS, compactAfter: 1 });
    for (let r = 1; r <= 10; r++) {
      await j.record(r);
      await settle();
      expect(store.log().length).toBeLessThanOrEqual(2);
    }
    expect(await freshState(store)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(store.claims().some((c) => c.key === 'j:snap')).toBe(true);
  });

  it('a large compactAfter never compacts on its own, and the default is 32 batches', async () => {
    const big = new ScriptedStore();
    const a = await loaded(big, { ...OPTS, compactAfter: 1_000_000 });
    for (let r = 1; r <= 40; r++) await a.record(r);
    expect(big.claims().some((c) => c.key === 'j:snap')).toBe(false);
    const dflt = new ScriptedStore();
    const b = await loaded(dflt);
    for (let r = 1; r <= 32; r++) await b.record(r);
    await settle();
    expect(dflt.claims().some((c) => c.key === 'j:snap')).toBe(false);
    await b.record(33);
    await settle();
    expect(dflt.data.get('j:snap')?.rank).toBe(33);
  });

  const overLongLog = async () => {
    const store = new ScriptedStore();
    const w = await loaded(store, { ...OPTS, compactAfter: 100 });
    for (let r = 1; r <= 5; r++) await w.record(r);
    w.close();
    const j = journalOver(store, { ...OPTS, compactAfter: 2 });
    await j.load();
    await settle();
    const after = store.calls.map((c) => c.kind).lastIndexOf('get') + 1;
    const since = () =>
      store.calls
        .slice(after)
        .map(
          (c) =>
            `${c.kind} ${c.key}${c.rank === undefined ? '' : ' ' + c.rank}`,
        );
    return { store, j, since };
  };
  it('a load over a log longer than compactAfter makes no store call, and nothing follows while the journal is not used', async () => {
    const { store, j, since } = await overLongLog();
    expect(store.calls.slice(-2).map((c) => c.kind)).toEqual(['get', 'get']);
    await settle();
    await settle();
    expect(since()).toEqual([]);
    expect(store.data.has('j:snap')).toBe(false);
    expect(j.tip()?.rank).toBe(5);
    expect(j.failed()).toBeNull();
  });
  it('then one record(): nothing went out before it, the snapshot claim goes first, then the append over the trimmed log', async () => {
    const { store, j, since } = await overLongLog();
    expect(since()).toEqual([]);
    await j.record(6);
    expect(since()).toEqual(['claim j:snap 5', 'claim j:log 6']);
    expect(store.data.get('j:snap')?.rank).toBe(5);
    expect(store.log().map((b) => b.seq)).toEqual([6]);
    expect((await freshState(store)).slice()).toEqual([1, 2, 3, 4, 5, 6]);
  });
  it('then clear(): the clear batch goes out alone, with no snapshot claim', async () => {
    const { store, j, since } = await overLongLog();
    await j.clear();
    await settle();
    expect(since()).toEqual(['claim j:log 6']);
    expect(store.log()).toEqual([{ seq: 6, inst: j.instance(), clear: true }]);
    expect(store.data.has('j:snap')).toBe(false);
    expect(await freshState(store)).toEqual([]);
  });
  it('then close(): nothing is issued', async () => {
    const { j, since } = await overLongLog();
    j.close();
    await settle();
    await settle();
    expect(since()).toEqual([]);
  });
});

describe('memoryJournalPort', () => {
  it('records, compacts, and a second journal over the same port loads the fold', async () => {
    const port = memoryJournalPort();
    const j = createJournal(port, OPTS);
    await j.load();
    await j.record(1);
    await j.compact();
    await j.record(2);
    expect((await createJournal(port, OPTS).load()).state).toEqual([1, 2]);
    expect(
      (await createJournal(memoryJournalPort(), OPTS).load()).state,
    ).toEqual([]);
  });
});

/** A store of idb-keyval's shape: each update runs its updater in one transaction, after a delay the test can set. */
class KeyValue implements JournalKeyValueStore {
  readonly data = new Map<string, unknown>();
  /** Fails a transaction after its updater ran, before it completes. */
  failAfterUpdater = false;
  get(key: string) {
    return Promise.resolve(structuredClone(this.data.get(key)));
  }
  async update(key: string, updater: (old: unknown) => unknown) {
    await Promise.resolve();
    const next = updater(structuredClone(this.data.get(key)));
    if (this.failAfterUpdater) throw new Error('transaction aborted');
    this.data.set(key, structuredClone(next));
  }
  del(key: string) {
    this.data.delete(key);
  }
}

describe('journalStore', () => {
  it('two adapters over one store racing claims at equal ranks: exactly one is true', async () => {
    const kv = new KeyValue();
    const a = journalStore(kv);
    const b = journalStore(kv);
    for (const rank of [1, 2, 3]) {
      const got = await Promise.all([
        a.claim('k', 'a' + rank, rank),
        b.claim('k', 'b' + rank, rank),
      ]);
      expect(got.filter(Boolean).length).toBe(1);
    }
    expect(await a.get('k')).toEqual({ value: 'a3', rank: 3 });
  });

  it('a failure after the updater ran and before the transaction completed rejects: it never says true', async () => {
    const kv = new KeyValue();
    const s = journalStore(kv);
    kv.failAfterUpdater = true;
    expect(await reasonOf(Promise.resolve(s.claim('k', 'v', 1)))).toBe(
      'transaction aborted',
    );
    expect(await s.get('k')).toBeUndefined();
  });

  it('a refusal is false and never a rejection; a higher rank is stored', async () => {
    const kv = new KeyValue();
    const s = journalStore(kv);
    expect(await s.claim('k', 'v1', 2)).toBe(true);
    expect(await s.claim('k', 'v0', 1)).toBe(false);
    expect(await s.claim('k', 'v2', 2)).toBe(false);
    expect(await s.get('k')).toEqual({ value: 'v1', rank: 2 });
    expect(await s.claim('k', 'v3', 3)).toBe(true);
    expect(kv.data.get('k')).toEqual({ rank: 3, value: 'v3' });
  });

  it('a key holding a value without a rank refuses every claim and reads as unreadable', async () => {
    const kv = new KeyValue();
    kv.data.set('j:log', { v: 1, seq: 2 });
    kv.data.set('j:snap', 'junk');
    const s = journalStore(kv);
    expect(await s.claim('j:log', 'x', 9)).toBe(false);
    expect(
      await reasonOf(createJournal(storeJournalPort(s, 'j'), OPTS).load()),
    ).toBe('unreadable');
  });

  it('passes del through when the store has one, and the journal over it round-trips', async () => {
    const kv = new KeyValue();
    const s = journalStore(kv);
    const j = createJournal(storeJournalPort(s, 'n'), OPTS);
    await j.load();
    await j.record([1, 2]);
    await j.compact();
    await j.record(3);
    expect(
      (
        await createJournal(
          storeJournalPort(journalStore(kv), 'n'),
          OPTS,
        ).load()
      ).state,
    ).toEqual([1, 2, 3]);
    await s.del?.('n:log');
    expect(kv.data.has('n:log')).toBe(false);
    const { del: _, ...noDel } = kv;
    void _;
    expect(
      'del' in
        journalStore({
          get: (k) => kv.get(k),
          update: (k, u) => kv.update(k, u),
          ...noDel,
        } as JournalKeyValueStore),
    ).toBe(false);
  });
});

/* ---------------- a second harness: a store whose every call the test lands and answers */

const flush = async (n = 60) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

const reason = async (p: Promise<unknown>) =>
  p.then(
    () => 'RESOLVED',
    (e: unknown) => (e instanceof Error ? e.message : 'NOT AN ERROR'),
  );

type WCall = {
  readonly j: string;
  readonly kind: 'get' | 'claim';
  readonly key: string;
  readonly value?: unknown;
  readonly rank?: number;
  landed: boolean;
  answered: boolean;
  result?: unknown;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
};

/** A store of my own: lands and answers at once (auto) or when the test says. */
class World {
  readonly data = new Map<string, JournalEntry>();
  readonly calls: WCall[] = [];
  readonly landings: { key: string; value: unknown; rank: number }[] = [];
  auto = true;
  hook: ((c: WCall) => void) | null = null;

  store(j = 'x'): JournalStore {
    return {
      get: (key) =>
        this.call({ j, kind: 'get', key }) as Promise<JournalEntry | undefined>,
      claim: (key, value, rank) =>
        this.call({
          j,
          kind: 'claim',
          key,
          value: structuredClone(value),
          rank,
        }) as Promise<boolean>,
    };
  }
  port(j = 'x') {
    return storeJournalPort(this.store(j), 'j');
  }
  seed(key: string, value: unknown, rank: number) {
    this.data.set(key, { value: structuredClone(value), rank });
    this.landings.push({ key, value: structuredClone(value), rank });
  }
  private call(c0: {
    j: string;
    kind: 'get' | 'claim';
    key: string;
    value?: unknown;
    rank?: number;
  }) {
    let resolve!: (v: unknown) => void;
    let reject!: (e: unknown) => void;
    const p = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const c: WCall = { ...c0, landed: false, answered: false, resolve, reject };
    this.calls.push(c);
    this.hook?.(c);
    if (this.auto && !c.answered) {
      this.land(c);
      this.answer(c);
    }
    return p;
  }
  land(c: WCall) {
    c.landed = true;
    if (c.kind === 'get') {
      c.result = structuredClone(this.data.get(c.key));
      return;
    }
    const cur = this.data.get(c.key);
    const rank = c.rank as number;
    if (!cur || cur.rank < rank) {
      this.data.set(c.key, { value: structuredClone(c.value), rank });
      this.landings.push({ key: c.key, value: structuredClone(c.value), rank });
      c.result = true;
    } else c.result = false;
  }
  answer(c: WCall, ok = true, why: unknown = new Error('lost')) {
    c.answered = true;
    if (ok) c.resolve(c.result);
    else c.reject(why);
  }
  claims(key?: string) {
    return this.calls.filter(
      (c) => c.kind === 'claim' && (!key || c.key === key),
    );
  }
  batches(): Record<string, unknown>[] {
    const v = this.data.get('j:log')?.value as
      | { batches?: Record<string, unknown>[] }
      | undefined;
    return v?.batches ?? [];
  }
}

/** A load over the world's data with no logging and no write. */
async function fresh<R, S>(w: World, o: JournalOptions<R, S>) {
  const store: JournalStore = {
    get: (k) => structuredClone(w.data.get(k)),
    claim: () => {
      throw new Error('a fresh load wrote');
    },
  };
  const j = createJournal(storeJournalPort(store, 'j'), {
    ...o,
    compactAfter: Infinity,
  });
  return j.load();
}

type Str = readonly string[];
const isStr = (v: unknown): v is string => typeof v === 'string';
const STR: JournalOptions<string, Str> = {
  fold: (s, r) => [...s, r],
  initial: [],
  isRecord: isStr,
  isState: (v): v is Str => Array.isArray(v) && v.every(isStr),
};

type O = { n: number };
type OS = readonly O[];
const isO = (v: unknown): v is O =>
  typeof v === 'object' && v !== null && typeof (v as O).n === 'number';
const isOS = (v: unknown): v is OS => Array.isArray(v) && v.every(isO);
/** A fold that copies each record into the state. */
const OBJ_COPY: JournalOptions<O, OS> = {
  fold: (s, r) => [...s, { n: r.n }],
  initial: [],
  isRecord: isO,
  isState: isOS,
};
/** A pure fold that keeps the record it was given (a common, pure fold). */
const OBJ_KEEP: JournalOptions<O, OS> = {
  ...OBJ_COPY,
  fold: (s, r) => [...s, r],
};

async function loadedOver<R, S>(
  w: World,
  o: JournalOptions<R, S>,
  name = 'x',
): Promise<Journal<R, S>> {
  const j = createJournal(w.port(name), o);
  await j.load();
  return j;
}

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Proc = {
  listeners(e: string): ((...a: unknown[]) => void)[];
  removeAllListeners(e: string): void;
  on(e: string, f: (...a: unknown[]) => void): void;
  off(e: string, f: (...a: unknown[]) => void): void;
};

/* ---------------------------------------------------------------- control */

/* ------------------------------------------- 1. references the caller keeps */

describe("journal: what a caller hands in or gets back is not the journal's own", () => {
  it("a record object changed after its batch was stored: the next append rewrites the old batch from the journal's copy, and a fresh load agrees with the writer", async () => {
    const w = new World();
    const j = await loadedOver(w, OBJ_COPY);
    const r = { n: 1 };
    await j.record(r);
    expect(w.batches()).toEqual([
      { seq: 1, inst: expect.any(String), records: [{ n: 1 }] },
    ]);
    r.n = 99;
    await j.record({ n: 2 });
    expect(j.durable()).toEqual([{ n: 1 }, { n: 2 }]);
    expect((await fresh(w, OBJ_COPY)).state).toEqual(j.durable());
  });

  it('a record object changed while its batch is in the store hands: stored as given, and the next append does not rewrite it changed', async () => {
    const w = new World();
    const j = await loadedOver(w, OBJ_COPY);
    w.auto = false;
    const r = { n: 1 };
    const p = j.record(r);
    await flush();
    const c = w.calls[w.calls.length - 1];
    r.n = 7;
    w.land(c);
    w.answer(c);
    await p;
    expect(w.batches()[0]).toMatchObject({ records: [{ n: 1 }] });
    w.auto = true;
    await j.record({ n: 2 });
    expect(w.batches()[0]).toMatchObject({ records: [{ n: 1 }] });
  });

  it('a record changed after a compaction trimmed its batch is not rewritten', async () => {
    const w = new World();
    const j = await loadedOver(w, OBJ_COPY);
    const r = { n: 1 };
    await j.record(r);
    await j.compact();
    r.n = 99;
    await j.record({ n: 2 });
    expect((await fresh(w, OBJ_COPY)).state).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it('with a pure fold that keeps the record, changing a stored record changes neither durable() nor the next snapshot', async () => {
    const w = new World();
    const j = await loadedOver(w, OBJ_KEEP);
    const r = { n: 1 };
    await j.record(r);
    r.n = 5;
    expect(j.durable()).toEqual([{ n: 1 }]);
    await j.compact();
    expect(w.data.get('j:snap')?.value).toMatchObject({ state: [{ n: 1 }] });
  });

  it('a record changed in the same turn after record() is stored as it was at the call', async () => {
    const w = new World();
    const j = await loadedOver(w, OBJ_COPY);
    const r = { n: 1 };
    const p = j.record(r);
    r.n = 3;
    await p;
    expect(w.batches()[0]).toMatchObject({ records: [{ n: 1 }] });
  });

  it('the tip returned by tip() is a copy: raising its rank moves no claim, and a later load reads', async () => {
    const w = new World();
    const j = await loadedOver(w, STR);
    await j.record('a');
    (j.tip() as { rank: number }).rank = 41;
    await j.record('b').catch(() => undefined);
    expect(w.claims('j:log').map((c) => c.rank)).toEqual([1, 2]);
    expect(await reason(fresh(w, STR))).toBe('RESOLVED');
  });

  it('the tip in the object load() resolved with is a copy: lowering its rank moves no claim', async () => {
    const w = new World();
    const a = await loadedOver(w, STR);
    await a.record('a');
    await a.record('b');
    const j = createJournal(w.port(), STR);
    const l = await j.load();
    (l.tip as { rank: number }).rank = 0;
    expect(await reason(j.record('c'))).toBe('RESOLVED');
  });

  it('changing the state load() returned changes no append, snapshot or reload', async () => {
    const w = new World();
    const j = createJournal(w.port(), STR);
    const l = await j.load();
    (l.state as string[]).push('evil');
    await j.record('a');
    await j.compact();
    expect((await fresh(w, STR)).state).toEqual(['a']);
  });

  it('over a store that returns its own live objects, the journal never changes a value the store returned', async () => {
    const w = new World();
    const seedLog = { v: 2, batches: [{ seq: 1, inst: 's', records: ['a'] }] };
    const live = new Map<string, JournalEntry>([
      ['j:log', { value: seedLog, rank: 1 }],
    ]);
    const before = JSON.stringify([...live]);
    const store: JournalStore = {
      get: (k) => live.get(k),
      claim: (k, v, r) => {
        w.seed(k, v, r);
        return true;
      },
    };
    const j = createJournal(storeJournalPort(store, 'j'), STR);
    await j.load();
    await j.record('b');
    await j.compact();
    expect(JSON.stringify([...live])).toBe(before);
  });

  it('options.fold swapped on the options object after createJournal is not read: the load and the appends fold with the fold given at creation', async () => {
    const w = new World();
    const seed = await loadedOver(w, STR);
    await seed.record('a');
    const opts = { ...STR } as {
      -readonly [K in keyof typeof STR]: (typeof STR)[K];
    };
    const j = createJournal(w.port(), opts);
    opts.fold = (s, r) => [...s, r.toUpperCase()];
    await j.load();
    await j.record('b');
    expect(j.durable()).toEqual(['a', 'b']);
  });

  it('options.initial changed in place after a load over an empty store changes nothing: it was copied at creation', async () => {
    const w = new World();
    const initial: string[] = [];
    const j = createJournal(w.port(), { ...STR, initial });
    await j.load();
    initial.push('ghost');
    expect(j.durable()).toEqual([]);
  });
});

/* ------------------------------------------------ 2. writers over one store */

type Act = 'rec' | 'compact' | 'clear' | 'close';
type Lane = { readonly name: string; readonly acts: readonly Act[] };
type Out = { kind: Act | 'load'; rec?: string; seen: Seen<unknown> };
const DOCUMENTED = new Set([
  'not loaded',
  'unreadable',
  'moved',
  'cleared',
  'closed',
  'exhausted',
  'lost',
]);

async function runOne(
  lanes: readonly Lane[],
  choose: (n: number) => number,
  unknown: boolean,
  seed?: (w: World) => void,
  make: typeof createJournal = createJournal,
) {
  const w = new World();
  seed?.(w);
  w.auto = false;
  const st = lanes.map((l) => ({
    l,
    j: make(w.port(l.name), { ...STR, compactAfter: 2 }),
    next: 0,
    k: 0,
    outs: [] as Out[],
    load: null as Seen<unknown> | null,
  }));
  for (const s of st) {
    s.load = track(s.j.load());
    s.outs.push({ kind: 'load', seen: s.load });
  }
  const trace: string[] = [];
  const issue = (s: (typeof st)[number], a: Act) => {
    if (a === 'close') return s.j.close();
    if (a === 'rec') {
      const r = s.l.name + ++s.k;
      s.outs.push({ kind: a, rec: r, seen: track(s.j.record(r)) });
    } else
      s.outs.push({
        kind: a,
        seen: track(a === 'compact' ? s.j.compact() : s.j.clear()),
      });
  };
  await flush();
  for (let step = 0; step < 500; step++) {
    const en: [string, () => void][] = [];
    for (const c of w.calls) {
      if (c.kind === 'get') {
        if (!c.answered) {
          en.push([`${c.j} reads ${c.key}`, () => (w.land(c), w.answer(c))]);
          if (unknown)
            en.push([`${c.j} read ${c.key} fails`, () => w.answer(c, false)]);
        }
        continue;
      }
      if (!c.landed)
        en.push([`${c.j} ${c.key}@${c.rank} lands`, () => w.land(c)]);
      if (!c.answered) {
        if (c.landed)
          en.push([
            `${c.j} ${c.key}@${c.rank} answered ${c.result}`,
            () => w.answer(c),
          ]);
        if (unknown)
          en.push([
            `${c.j} ${c.key}@${c.rank} fails`,
            () => w.answer(c, false),
          ]);
      }
    }
    for (const s of st)
      if (s.load?.status === 'resolved' && s.next < s.l.acts.length) {
        const a = s.l.acts[s.next];
        en.push([`${s.l.name}.${a}`, () => (s.next++, issue(s, a))]);
      }
    if (!en.length) break;
    const i = choose(en.length);
    trace.push(en[i][0]);
    en[i][1]();
    await flush();
  }
  return { errs: await check(w, st), trace };
}

async function check(
  w: World,
  st: { l: Lane; j: Journal<string, Str>; outs: Out[] }[],
) {
  const errs: string[] = [];
  const bySeq = new Map<number, string>();
  const recSeq = new Map<string, number>();
  let top = 0;
  for (const L of w.landings.filter((x) => x.key === 'j:log')) {
    const bs = (
      L.value as {
        batches: { seq: number; inst: string; records?: string[] }[];
      }
    ).batches;
    bs.forEach((b, i) => {
      if (i && b.seq !== bs[i - 1].seq + 1)
        errs.push(`tail gap at rank ${L.rank}`);
      const js = JSON.stringify(b);
      const was = bySeq.get(b.seq);
      if (was !== undefined && was !== js)
        errs.push(`batch ${b.seq} rewritten`);
      if (was === undefined) bySeq.set(b.seq, js);
      for (const r of b.records ?? []) recSeq.set(r, b.seq);
    });
    if (bs[bs.length - 1].seq !== L.rank)
      errs.push(`tail end != rank ${L.rank}`);
    top = Math.max(top, L.rank);
  }
  const foldTo = (n: number): string[] | null => {
    let s: string[] = [];
    for (let k = 1; k <= n; k++) {
      const b = bySeq.get(k);
      if (b === undefined) return null;
      const o = JSON.parse(b) as { clear?: true; records?: string[] };
      s = o.clear ? [] : [...s, ...(o.records ?? [])];
    }
    return s;
  };
  let snapTop = 0;
  for (const L of w.landings.filter((x) => x.key === 'j:snap')) {
    const v = L.value as { state: string[]; inst: string };
    snapTop = Math.max(snapTop, L.rank);
    if (JSON.stringify(v.state) !== JSON.stringify(foldTo(L.rank)))
      errs.push(`snapshot ${L.rank} is not the chain`);
    const b = bySeq.get(L.rank);
    if (b && (JSON.parse(b) as { inst: string }).inst !== v.inst)
      errs.push(`snapshot ${L.rank} names another batch`);
  }
  for (const s of st)
    for (const o of s.outs) {
      if (o.seen.status === 'pending')
        errs.push(`${s.l.name} ${o.kind} ${o.rec ?? ''} pending`);
      if (
        o.seen.status === 'rejected' &&
        !DOCUMENTED.has(o.seen.error?.message ?? '')
      )
        errs.push(`${s.l.name} ${o.kind} odd reason ${o.seen.error?.message}`);
      if (
        o.kind === 'rec' &&
        o.seen.status === 'resolved' &&
        !recSeq.has(o.rec as string)
      )
        errs.push(`${o.rec} told stored, not in any stored batch`);
      if (
        o.kind === 'rec' &&
        o.seen.status === 'rejected' &&
        ['moved', 'cleared'].includes(o.seen.error?.message ?? '') &&
        recSeq.has(o.rec as string)
      )
        errs.push(`${o.rec} told ${o.seen.error?.message}, but stored`);
      if (o.kind === 'load' && o.seen.status === 'resolved') {
        const l = o.seen.value as {
          state: string[];
          tip: { rank: number; instance: string };
        };
        if (JSON.stringify(l.state) !== JSON.stringify(foldTo(l.tip.rank)))
          errs.push(`${s.l.name} load is not a prefix`);
      }
    }
  for (const c of w.calls) if (!c.answered) errs.push(`unanswered call left`);
  try {
    const f = await fresh(w, STR);
    const want = foldTo(Math.max(top, snapTop));
    if (JSON.stringify(f.state) !== JSON.stringify(want))
      errs.push(
        `fresh load ${JSON.stringify(f.state)} != chain ${JSON.stringify(want)}`,
      );
    if (f.tip.rank !== Math.max(top, snapTop))
      errs.push(`fresh tip ${f.tip.rank}`);
  } catch (e) {
    errs.push(`fresh load rejected ${(e as Error).message}`);
  }
  return errs;
}

async function explore(
  lanes: readonly Lane[],
  unknown: boolean,
  cap: number,
  seed?: (w: World) => void,
  make?: typeof createJournal,
) {
  let path: number[] = [];
  let runs = 0;
  const bad: string[] = [];
  for (;;) {
    const widths: number[] = [];
    let d = 0;
    const choose = (n: number) => {
      const c = d < path.length ? path[d] : 0;
      widths.push(n);
      d++;
      return c;
    };
    const { errs, trace } = await runOne(lanes, choose, unknown, seed, make);
    runs++;
    if (errs.length && bad.length < 2)
      bad.push(trace.join(' > ') + ' :: ' + errs.join('; '));
    const p = widths.map((_, i) => (i < path.length ? path[i] : 0));
    let i = p.length - 1;
    while (i >= 0 && p[i] + 1 >= widths[i]) i--;
    if (i < 0) return { runs, complete: true, bad };
    path = [...p.slice(0, i), p[i] + 1];
    if (runs >= cap) return { runs, complete: false, bad };
  }
}

async function sample(
  lanes: readonly Lane[],
  unknown: boolean,
  n: number,
  seed?: (w: World) => void,
) {
  const bad: string[] = [];
  for (let k = 0; k < n; k++) {
    const r = rng(k + 1);
    const { errs, trace } = await runOne(
      lanes,
      (m) => Math.floor(r() * m),
      unknown,
      seed,
    );
    if (errs.length && bad.length < 2)
      bad.push(
        `seed ${k + 1}: ` + trace.join(' > ') + ' :: ' + errs.join('; '),
      );
  }
  return bad;
}

const seedChain = (w: World) => {
  w.seed(
    'j:log',
    {
      v: 2,
      batches: [
        { seq: 1, inst: 's0', records: ['S1'] },
        { seq: 2, inst: 's0', records: ['S2'] },
      ],
    },
    2,
  );
};

describe('journal: two and three journals over one store, every order', () => {
  it('every order of A.record and B.record with a loader beside them, each call landing and answering at its own step: exhaustive', async () => {
    const out = await explore(
      [
        { name: 'A', acts: ['rec'] },
        { name: 'B', acts: ['rec'] },
        { name: 'L', acts: [] },
      ],
      false,
      200_000,
    );
    expect(out.bad).toEqual([]);
    expect(out.complete).toBe(true);
  }, 600_000);

  it('every order of A.record,compact and B.record over a seeded chain: exhaustive', async () => {
    const out = await explore(
      [
        { name: 'A', acts: ['rec', 'compact'] },
        { name: 'B', acts: ['rec'] },
      ],
      false,
      200_000,
      seedChain,
    );
    expect(out.bad).toEqual([]);
    expect(out.complete).toBe(true);
  }, 600_000);

  it('every order of A.clear and B.record over a seeded chain: exhaustive', async () => {
    const out = await explore(
      [
        { name: 'A', acts: ['clear'] },
        { name: 'B', acts: ['rec'] },
      ],
      false,
      200_000,
      seedChain,
    );
    expect(out.bad).toEqual([]);
    expect(out.complete).toBe(true);
  }, 600_000);

  it('every order of A.record and B.record where any call may fail before or after landing and land later: exhaustive', async () => {
    const out = await explore(
      [
        { name: 'A', acts: ['rec'] },
        { name: 'B', acts: ['rec'] },
      ],
      true,
      200_000,
    );
    expect(out.bad).toEqual([]);
    expect(out.complete).toBe(true);
  }, 600_000);

  it('3000 random orders each: appends racing, compaction racing appends, clear racing appends, three journals, late landings, closes, failures', async () => {
    const sets: [string, Lane[], boolean][] = [
      [
        'appends',
        [
          { name: 'A', acts: ['rec', 'rec', 'rec'] },
          { name: 'B', acts: ['rec', 'rec', 'rec'] },
        ],
        false,
      ],
      [
        'compact vs append',
        [
          { name: 'A', acts: ['rec', 'compact', 'rec', 'rec'] },
          { name: 'B', acts: ['rec', 'compact', 'rec'] },
          { name: 'L', acts: [] },
        ],
        false,
      ],
      [
        'clear vs append',
        [
          { name: 'A', acts: ['rec', 'clear'] },
          { name: 'B', acts: ['rec', 'rec', 'compact', 'rec'] },
        ],
        false,
      ],
      [
        'three',
        [
          { name: 'A', acts: ['rec', 'compact', 'rec'] },
          { name: 'B', acts: ['rec', 'clear'] },
          { name: 'C', acts: ['rec', 'rec', 'compact'] },
          { name: 'L', acts: [] },
        ],
        false,
      ],
      [
        'closes',
        [
          { name: 'A', acts: ['rec', 'rec', 'close', 'rec'] },
          { name: 'B', acts: ['rec', 'compact', 'rec', 'close'] },
        ],
        false,
      ],
      [
        'failures',
        [
          { name: 'A', acts: ['rec', 'compact', 'rec'] },
          { name: 'B', acts: ['rec', 'rec', 'clear'] },
          { name: 'L', acts: [] },
        ],
        true,
      ],
    ];
    const bad: string[] = [];
    for (const [name, lanes, unk] of sets) {
      for (const sd of [undefined, seedChain])
        bad.push(
          ...(await sample(lanes, unk, 250, sd)).map((b) => name + ' ' + b),
        );
    }
    expect(bad).toEqual([]);
  }, 600_000);
});

/* ------------------------------------------------------------ 3. adapter */

class FakeKV implements JournalKeyValueStore {
  readonly data = new Map<string, unknown>();
  mode:
    | 'normal'
    | 'retryOriginal'
    | 'retrySeesOwn'
    | 'rejectAfterStore'
    | 'rejectBeforeStore'
    | 'nullForMissing' = 'normal';
  updaterRuns = 0;
  get(key: string) {
    return Promise.resolve(structuredClone(this.data.get(key)));
  }
  async update(key: string, updater: (old: unknown) => unknown) {
    await Promise.resolve();
    const run = (old: unknown) => {
      this.updaterRuns++;
      return updater(old);
    };
    const old = this.data.has(key)
      ? structuredClone(this.data.get(key))
      : this.mode === 'nullForMissing'
        ? null
        : undefined;
    if (this.mode === 'retryOriginal') {
      try {
        run(structuredClone(old));
      } catch {
        /* the first attempt aborts */
      }
    }
    const next = run(old);
    if (this.mode === 'rejectBeforeStore') throw new Error('aborted');
    this.data.set(key, structuredClone(next));
    if (this.mode === 'rejectAfterStore')
      throw new Error('commit not confirmed');
    if (this.mode === 'retrySeesOwn') run(structuredClone(this.data.get(key)));
  }
}

describe('journalStore: retries, failures and foreign values', () => {
  it('a refusal is false, a failure rejects with its error, and a failure after storing rejects (never true)', async () => {
    const kv = new FakeKV();
    const s = journalStore(kv);
    expect(await s.claim('k', 'a', 2)).toBe(true);
    expect(await s.claim('k', 'b', 2)).toBe(false);
    kv.mode = 'rejectBeforeStore';
    expect(await reason(Promise.resolve(s.claim('k', 'c', 3)))).toBe('aborted');
    kv.mode = 'rejectAfterStore';
    expect(await reason(Promise.resolve(s.claim('k', 'd', 4)))).toBe(
      'commit not confirmed',
    );
    expect(kv.data.get('k')).toEqual({ rank: 4, value: 'd' });
  });

  it('an updater run twice by a store that retries from the original value answers by the run that counts', async () => {
    const kv = new FakeKV();
    kv.mode = 'retryOriginal';
    const s = journalStore(kv);
    expect(await s.claim('k', 'a', 1)).toBe(true);
    expect(await s.claim('k', 'b', 1)).toBe(false);
    expect(kv.updaterRuns).toBe(4);
    expect(kv.data.get('k')).toEqual({ rank: 1, value: 'a' });
  });

  it('foreign values (bare string, null, number, object with no rank, object with NaN rank): claim refuses, a load is unreadable, nothing written', async () => {
    for (const foreign of [
      'bare',
      null,
      5,
      { value: 1 },
      { rank: Number.NaN, value: 1 },
      { rank: Infinity, value: 1 },
    ]) {
      const kv = new FakeKV();
      kv.data.set('j:log', foreign);
      const s = journalStore(kv);
      expect(await s.claim('j:log', 'x', 9)).toBe(false);
      const e = await s.get('j:log');
      expect(e).toBeDefined();
      expect(
        await reason(createJournal(storeJournalPort(s, 'j'), STR).load()),
      ).toBe('unreadable');
      expect(kv.data.get('j:log')).toEqual(foreign);
    }
  });

  it('get() of a stored object whose rank is not a number gives the rank NaN', async () => {
    const kv = new FakeKV();
    kv.data.set('k', { rank: '3', value: 'v' });
    const e = await journalStore(kv).get('k');
    expect(e?.rank).toBeNaN();
    kv.data.set('j:log', {
      rank: '1',
      value: { v: 2, batches: [{ seq: 1, inst: 'w', records: ['a'] }] },
    });
    expect(
      await reason(
        createJournal(storeJournalPort(journalStore(kv), 'j'), STR).load(),
      ),
    ).toBe('unreadable');
  });

  it('a foreign object with a numeric rank below the claim is overwritten: a claim stores over a lower rank', async () => {
    const kv = new FakeKV();
    kv.data.set('k', { rank: -1, value: 'theirs', other: 1 });
    expect(await journalStore(kv).claim('k', 'mine', 1)).toBe(true);
    expect(kv.data.get('k')).toEqual({ rank: 1, value: 'mine' });
  });

  it('get of a missing key is undefined; del is passed through bound, and absent when the store has none', async () => {
    const kv = new FakeKV();
    expect(await journalStore(kv).get('nope')).toBeUndefined();
    const self: unknown[] = [];
    const withDel = journalStore({
      get: (k) => kv.get(k),
      update: (k, u) => kv.update(k, u),
      del(this: unknown) {
        self.push(this);
      },
    });
    await withDel.del?.('x');
    expect(self.length).toBe(1);
    expect(
      'del' in
        journalStore({
          get: (k) => kv.get(k),
          update: (k, u) => kv.update(k, u),
        }),
    ).toBe(false);
  });

  it('a get or update that throws synchronously becomes a rejection, not a throw', async () => {
    const s = journalStore({
      get: () => {
        throw new Error('g');
      },
      update: () => {
        throw new Error('u');
      },
    });
    expect(await reason(Promise.resolve().then(() => s.get('k')))).toBe('g');
    expect(await reason(Promise.resolve().then(() => s.claim('k', 1, 1)))).toBe(
      'u',
    );
  });
});

/* -------------------------------------------------------------- 4. moments */

describe('journal: moments', () => {
  it('in the same turn as load(): record, compact and clear reject not loaded; close() rejects the load closed and no read is answered into it', async () => {
    const w = new World();
    const j = createJournal(w.port(), STR);
    const l = j.load();
    const sameTurn = [j.record('a'), j.compact(), j.clear()];
    j.close();
    expect(await Promise.all(sameTurn.map(reason))).toEqual([
      'not loaded',
      'not loaded',
      'not loaded',
    ]);
    expect(await reason(l)).toBe('closed');
    await tick();
    expect(w.calls.length).toBe(1);
  });

  it('record, compact, clear and close called from the continuations of each other all settle, every pair', async () => {
    const acts = ['record', 'compact', 'clear', 'close'] as const;
    for (const a of acts)
      for (const b of acts) {
        const w = new World();
        const j = await loadedOver(w, STR);
        await j.record('s');
        const run = (x: (typeof acts)[number]): Promise<unknown> =>
          x === 'record'
            ? j.record('r')
            : x === 'compact'
              ? j.compact()
              : x === 'clear'
                ? j.clear()
                : Promise.resolve(j.close());
        let inner: Seen<unknown> | null = null;
        const outer = track(run(a).finally(() => (inner = track(run(b)))));
        await tick();
        await tick();
        expect(outer.status, `${a} then ${b}`).not.toBe('pending');
        expect(
          (inner as Seen<unknown> | null)?.status,
          `${a} then ${b}`,
        ).not.toBe('pending');
        await reason(fresh(w, STR)).then((r) =>
          expect(r, `${a} then ${b}`).toBe('RESOLVED'),
        );
      }
  });

  it('close() called synchronously inside the store claim: the batch rejects closed and no store call follows', async () => {
    const w = new World();
    const j = await loadedOver(w, STR);
    w.hook = (c) => {
      if (c.kind === 'claim') j.close();
    };
    expect(await reason(j.record('a'))).toBe('closed');
    const n = w.calls.length;
    expect(await reason(j.record('b'))).toBe('closed');
    await tick();
    expect(w.calls.length).toBe(n);
  });

  it('clear() and compact() called synchronously inside the store claim of an append: the clear is the next call, the compact rejects cleared', async () => {
    const w = new World();
    const j = await loadedOver(w, STR);
    let k: Seen<unknown> | null = null;
    let c: Seen<unknown> | null = null;
    w.hook = (call) => {
      if (call.kind === 'claim' && !c) {
        k = track(j.compact());
        c = track(j.clear());
      }
    };
    await j.record('a');
    await tick();
    expect((k as Seen<unknown> | null)?.error?.message).toBe('cleared');
    expect((c as Seen<unknown> | null)?.status).toBe('resolved');
    expect(w.claims().map((x) => [x.key, x.rank])).toEqual([
      ['j:log', 1],
      ['j:log', 2],
    ]);
  });

  it('compact() called synchronously inside its own snapshot claim joins it; a clear() during a snapshot claim lets the joined compaction resolve and rejects the waiting one', async () => {
    const w = new World();
    const j = await loadedOver(w, STR);
    await j.record('a');
    w.auto = false;
    const a = track(j.compact());
    await flush();
    const joined = track(j.compact());
    const cl = track(j.clear());
    const snap = w.calls[w.calls.length - 1];
    expect(snap.key).toBe('j:snap');
    w.land(snap);
    w.answer(snap);
    await flush();
    const clr = w.calls[w.calls.length - 1];
    w.land(clr);
    w.answer(clr);
    await flush();
    expect([a.status, joined.status, cl.status]).toEqual([
      'resolved',
      'resolved',
      'resolved',
    ]);
  });

  for (const more of [false, true])
    it(`between the two reads of a load another journal appends and compacts${more ? ' and appends again' : ''}: the load is the snapshot's prefix and the next append ${more ? 'is refused moved' : 'is stored above it'}`, async () => {
      const w = new World();
      const b = await loadedOver(w, STR, 'B');
      await b.record('b1');
      w.auto = false;
      const j = createJournal(w.port('J'), STR);
      const l = track(j.load());
      await flush();
      const r1 = w.calls[w.calls.length - 1];
      w.land(r1);
      w.answer(r1);
      await flush();
      const r2 = w.calls[w.calls.length - 1];
      w.auto = true;
      await b.record('b2');
      await b.compact();
      if (more) await b.record('b3');
      w.land(r2);
      w.answer(r2);
      await flush();
      expect((l.value as { state: Str }).state).toEqual(['b1', 'b2']);
      expect(await reason(j.record('j1'))).toBe(more ? 'moved' : 'RESOLVED');
      expect((await fresh(w, STR)).state).toEqual(
        more ? ['b1', 'b2', 'b3'] : ['b1', 'b2', 'j1'],
      );
    });

  it('after each kind of stop, record, compact and clear reject at once with the first reason, load() is the same promise, and no store call follows', async () => {
    const kinds: [
      string,
      (w: World, j: Journal<string, Str>) => Promise<void>,
      string,
    ][] = [
      [
        'moved',
        async (w) => {
          const o = await loadedOver(w, STR, 'o');
          await o.record('o');
        },
        'moved',
      ],
      [
        'store reason',
        async (w) => {
          w.hook = (c) => {
            if (c.kind === 'claim') {
              w.hook = null;
              c.answered = true;
              c.reject(new Error('disk'));
            }
          };
        },
        'disk',
      ],
      [
        'cleared',
        async (_w, j) => {
          await j.clear();
        },
        'cleared',
      ],
      ['closed', async (_w, j) => j.close(), 'closed'],
    ];
    for (const [name, stop, why] of kinds) {
      const w = new World();
      const j = await loadedOver(w, STR);
      const l = j.load();
      await stop(w, j);
      await j.record('x').catch(() => undefined);
      const n = w.calls.length;
      expect(await reason(j.record('y')), name).toBe(why);
      expect(await reason(j.compact()), name).toBe(why);
      expect(await reason(j.clear()), name).toBe(why);
      expect(j.load(), name).toBe(l);
      await tick();
      expect(w.calls.length, name).toBe(n);
    }
  });

  it("a record that cannot be copied rejects invalid at the call, with the copy's error as cause, and the journal goes on", async () => {
    const errs: unknown[] = [];
    const real = globalThis.queueMicrotask.bind(globalThis);
    const spy = vi
      .spyOn(globalThis, 'queueMicrotask')
      .mockImplementation((cb: () => void) =>
        real(() => {
          try {
            cb();
          } catch (e) {
            errs.push(e);
          }
        }),
      );
    try {
      const w = new World();
      const j = await loadedOver(w, OBJ_COPY);
      const n = w.calls.length;
      const a = track(j.record({ n: 1, f: () => 1 } as O));
      await tick();
      const b = track(j.record({ n: 2 }));
      const k = track(j.compact());
      await tick();
      await tick();
      expect(errs.length).toBe(0);
      expect(w.calls.length).toBe(n + 1);
      expect([a.status, b.status, k.status]).toEqual([
        'rejected',
        'resolved',
        'resolved',
      ]);
      expect(a.error?.message).toBe('invalid');
      expect(a.error?.cause).toBeInstanceOf(Error);
    } finally {
      spy.mockRestore();
    }
  });

  it('a state the store cannot copy at a compaction ends the journal as an unknown outcome: the compaction and every later record reject with that reason, and nothing is left pending', async () => {
    const errs: unknown[] = [];
    const real = globalThis.queueMicrotask.bind(globalThis);
    const spy = vi
      .spyOn(globalThis, 'queueMicrotask')
      .mockImplementation((cb: () => void) =>
        real(() => {
          try {
            cb();
          } catch (e) {
            errs.push(e);
          }
        }),
      );
    try {
      type FS = { readonly n: number; readonly sym?: symbol };
      const opts: JournalOptions<number, FS> = {
        fold: (s, r) => ({ n: s.n + r, sym: Symbol('x') }),
        initial: { n: 0 },
        isRecord: (v): v is number => typeof v === 'number',
        isState: (v): v is FS => typeof v === 'object' && v !== null,
      };
      const w = new World();
      const j = await loadedOver(w, opts);
      await j.record(1);
      const n = w.calls.length;
      const k = track(j.compact());
      await tick();
      const r = track(j.record(2));
      await tick();
      await tick();
      expect(errs.length).toBe(0);
      expect(w.calls.length).toBe(n);
      expect([k.status, r.status]).toEqual(['rejected', 'rejected']);
      expect(k.error?.cause).toBeInstanceOf(Error);
      expect(r.error?.message).toBe(k.error?.message);
    } finally {
      spy.mockRestore();
    }
  });

  it("a stored chain whose fold gives a state that cannot be copied: load() rejects unreadable with the copy's error as cause, nothing is claimed, and record() rejects not loaded", async () => {
    const process = (globalThis as unknown as { process: Proc }).process;
    const saved = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    const caught: unknown[] = [];
    const h = (e: unknown) => void caught.push(e);
    process.on('unhandledRejection', h);
    try {
      type FS = { readonly n: number; readonly sym?: symbol };
      const opts: JournalOptions<number, FS> = {
        fold: (s, r) => ({ n: s.n + r, sym: Symbol('x') }),
        initial: { n: 0 },
        isRecord: (v): v is number => typeof v === 'number',
        isState: (v): v is FS => typeof v === 'object' && v !== null,
      };
      const w = new World();
      w.seed(
        'j:log',
        { v: 2, batches: [{ seq: 1, inst: 's', records: [1] }] },
        1,
      );
      const j = createJournal(w.port(), opts);
      const l = track(j.load());
      await tick();
      await new Promise((r) => setTimeout(r, 20));
      const after = await reason(j.record(2));
      expect(caught.length).toBe(0);
      expect(after).toBe('not loaded');
      expect(l.status).toBe('rejected');
      expect(l.error?.message).toBe('unreadable');
      expect(l.error?.cause).toBeInstanceOf(Error);
      expect(w.claims()).toEqual([]);
    } finally {
      process.off('unhandledRejection', h);
      for (const f of saved) process.on('unhandledRejection', f);
    }
  });

  it('a store that never answers: only what waits on that call stays pending, and close() settles it', async () => {
    const w = new World();
    const j = await loadedOver(w, STR);
    w.auto = false;
    const a = track(j.record('a'));
    await flush();
    const b = track(j.record('b'));
    const k = track(j.compact());
    await tick();
    expect([a.status, b.status, k.status]).toEqual([
      'pending',
      'pending',
      'pending',
    ]);
    j.close();
    await flush();
    expect([a.error?.message, b.error?.message, k.error?.message]).toEqual([
      'closed',
      'closed',
      'closed',
    ]);
  });
});

/* -------------------------------------------------------- 5. options, fold */

describe('journal: options and the fold', () => {
  it('record() refuses at the call a value isRecord refuses, with invalid, stores nothing of it, and goes on; a later journal loads and can clear', async () => {
    const w = new World();
    const j = await loadedOver(w, STR);
    expect(await reason(j.record(42 as unknown as string))).toBe('invalid');
    await j.record('b');
    const k = createJournal(w.port('k'), STR);
    expect(await reason(k.load())).toBe('RESOLVED');
    expect(await reason(k.clear())).toBe('RESOLVED');
    expect(await reason(fresh(w, STR))).toBe('RESOLVED');
  });

  it('a record isRecord accepts but not after a structured clone (a class instance) is refused invalid: isRecord runs on the copy', async () => {
    class Rec {
      constructor(readonly n: number) {}
    }
    const opts: JournalOptions<Rec, number> = {
      fold: (s, r) => s + r.n,
      initial: 0,
      isRecord: (v): v is Rec => v instanceof Rec,
      isState: (v): v is number => typeof v === 'number',
    };
    const w = new World();
    const j = await loadedOver(w, opts);
    expect(await reason(j.record(new Rec(1)))).toBe('invalid');
    expect(j.durable()).toBe(0);
    expect(await reason(fresh(w, opts))).toBe('RESOLVED');
  });

  it('a fold that throws on a stored record: at load unreadable; after an append the journal ends with the fold reason and the stored record stays', async () => {
    const boom: JournalOptions<string, Str> = {
      ...STR,
      fold: (s, r) => {
        if (r === 'bad') throw new Error('fold broke');
        return [...s, r];
      },
    };
    const w = new World();
    const j = await loadedOver(w, boom);
    expect(await reason(j.record('bad'))).toBe('fold broke');
    expect(j.failed()).toBe('fold broke');
    expect(await reason(j.record('x'))).toBe('fold broke');
    expect(await reason(fresh(w, boom))).toBe('unreadable');
    expect((await fresh(w, STR)).state).toEqual(['bad']);
  });

  it("a fold that throws Error('moved') reads as a failure, never as a refusal: at a load unreadable; after an append 'fold: moved'", async () => {
    const moved: JournalOptions<string, Str> = {
      ...STR,
      fold: (s, r) => {
        if (r === 'bad') throw new Error('moved');
        return [...s, r];
      },
    };
    const w = new World();
    const j = await loadedOver(w, moved);
    const e = await rejection(j.record('bad'));
    expect(e.message).toBe('fold: moved');
    expect((e.cause as Error).message).toBe('moved');
    expect(j.failed()).toBe('fold: moved');
    expect(await reason(j.record('x'))).toBe('fold: moved');
    const k = createJournal(w.port(), moved);
    expect(await reason(k.load())).toBe('unreadable');
    expect(k.failed()).toBe('unreadable');
  });

  it('isRecord or isState that throw at load make it unreadable, not a throw', async () => {
    const w = new World();
    const j = await loadedOver(w, STR);
    await j.record('a');
    await j.compact();
    await j.record('b');
    const thr = () => {
      throw new Error('t');
    };
    expect(await reason(fresh(w, { ...STR, isRecord: thr as never }))).toBe(
      'unreadable',
    );
    expect(await reason(fresh(w, { ...STR, isState: thr as never }))).toBe(
      'unreadable',
    );
  });

  it('compactAfter 0, 0.5, -3, NaN, -Infinity and 1.5 make createJournal throw; with 1 and Infinity every chain loads back whole, 1 compacts twice in five appends and Infinity never', async () => {
    const snaps: Record<string, number> = {};
    for (const ca of [0, 0.5, -3, Number.NaN, -Infinity, 1.5])
      expect(
        () => createJournal(new World().port(), { ...STR, compactAfter: ca }),
        String(ca),
      ).toThrow(RangeError);
    for (const ca of [1, Infinity]) {
      const w = new World();
      const j = await loadedOver(w, { ...STR, compactAfter: ca });
      for (const r of ['a', 'b', 'c', 'd', 'e']) await j.record(r);
      await tick();
      expect((await fresh(w, STR)).state, String(ca)).toEqual([
        'a',
        'b',
        'c',
        'd',
        'e',
      ]);
      snaps[String(ca)] = w.claims('j:snap').length;
    }
    expect(snaps).toEqual({ '1': 2, Infinity: 0 });
  });

  it("a fold that changes its state in place changes only the journal's own copy of initial: a second journal over an empty store loads the initial state", async () => {
    const shared: JournalOptions<string, string[]> = {
      fold: (s, r) => (s.push(r), s),
      initial: [],
      isRecord: isStr,
      isState: (v): v is string[] => Array.isArray(v),
    };
    const a = await loadedOver(new World(), shared);
    await a.record('leak');
    const b = createJournal(new World().port(), shared);
    expect((await b.load()).state).toEqual([]);
  });

  it('a record type that is an array is split into records: a group of arrays is stored, and a bare array of numbers is refused invalid', async () => {
    const opts: JournalOptions<number[], number> = {
      fold: (s, r) => s + r.length,
      initial: 0,
      isRecord: (v): v is number[] => Array.isArray(v),
      isState: (v): v is number => typeof v === 'number',
    };
    const w = new World();
    const j = await loadedOver(w, opts);
    await j.record([[1, 2]]);
    expect(j.durable()).toBe(2);
    expect(await reason(j.record([3, 4] as unknown as number[]))).toBe(
      'invalid',
    );
    expect(j.durable()).toBe(2);
    expect(await reason(fresh(w, opts))).toBe('RESOLVED');
  });
});

/* --------------------------------------------------- 6. numbers and values */

describe('journal: numbers and stored values', () => {
  const MAX = Number.MAX_SAFE_INTEGER;
  const logOf = (batches: unknown[], rank: unknown) =>
    ({ value: { v: 2, batches }, rank }) as JournalEntry;
  const b = (seq: number, records: string[] = ['r' + seq]) => ({
    seq,
    inst: 'w',
    records,
  });
  const snapAt = (seq: number) =>
    ({
      value: { v: 2, seq, inst: 'w', state: ['s'] },
      rank: seq,
    }) as JournalEntry;
  const loadOver = async (log?: JournalEntry, snap?: JournalEntry) => {
    const w = new World();
    if (log) w.data.set('j:log', log);
    if (snap) w.data.set('j:snap', snap);
    const before = JSON.stringify([...w.data]);
    const j = createJournal(w.port(), STR);
    const r = await j.load().then(
      (l) => l,
      (e: Error) => e.message,
    );
    await tick();
    return {
      r,
      j,
      w,
      wrote: JSON.stringify([...w.data]) !== before || w.claims().length > 0,
    };
  };

  it('ranks at 2^31 - 1, 2^31, 2^53 - 2: load, append and compact claim exact whole numbers; at 2^53 - 1 the next append is exhausted with no claim', async () => {
    for (const r of [2 ** 31 - 1, 2 ** 31, MAX - 2]) {
      const { j, w } = await loadOver(logOf([b(r)], r), snapAt(r - 1));
      await j.record('n');
      await j.compact();
      expect(
        w.claims().map((c) => c.rank),
        String(r),
      ).toEqual([r + 1, r + 1]);
    }
    const { j, w } = await loadOver(logOf([b(MAX)], MAX), snapAt(MAX - 1));
    expect(await reason(j.record('n'))).toBe('exhausted');
    expect(w.claims()).toEqual([]);
    expect(await reason(j.compact())).toBe('exhausted');
  });

  it('unreadable and nothing written: rank above the safe range, fractional rank, string rank, rank != last batch, a gap, a tail above the snapshot + 1, format 1 and 3 on non-empty values of either key, a clear with records', async () => {
    const snap = (seq: number, v = 2, rank: unknown = seq) =>
      ({ value: { v, seq, inst: 'w', state: ['s'] }, rank }) as JournalEntry;
    const cases: [
      string,
      JournalEntry | undefined,
      JournalEntry | undefined,
    ][] = [
      ['rank 2^53', logOf([b(MAX + 1)], MAX + 1), undefined],
      [
        'fraction',
        logOf([{ seq: 1.5, inst: 'w', records: [] }], 1.5),
        undefined,
      ],
      ['string rank', logOf([b(1)], '1'), undefined],
      ['rank disagrees', logOf([b(1), b(2)], 3), undefined],
      ['gap', logOf([b(1), b(3)], 3), undefined],
      ['tail above snapshot + 1', logOf([b(5), b(6)], 6), snap(3)],
      [
        'log format 1',
        { value: { v: 1, batches: [b(1)] }, rank: 1 },
        undefined,
      ],
      [
        'log format 3',
        { value: { v: 3, batches: [b(1)] }, rank: 1 },
        undefined,
      ],
      ['snap format 1', logOf([b(1)], 1), snap(1, 1)],
      ['snap format 3', undefined, snap(1, 3)],
      ['snap rank != seq', undefined, snap(2, 2, 3)],
      [
        'clear with records',
        logOf([{ seq: 1, inst: 'w', clear: true, records: [] }], 1),
        undefined,
      ],
      ['empty inst', logOf([{ seq: 1, inst: '', records: [] }], 1), undefined],
    ];
    for (const [name, log, sn] of cases) {
      const { r, wrote } = await loadOver(log, sn);
      expect(r, name).toBe('unreadable');
      expect(wrote, name).toBe(false);
    }
  });

  it('a snapshot above the log loads at the snapshot tip and writes nothing; the next append starts a tail of its own above it', async () => {
    const { r, j, w, wrote } = await loadOver(logOf([b(1), b(2), b(3)], 3), {
      value: { v: 2, seq: 5, inst: 'z', state: ['s5'] },
      rank: 5,
    });
    expect(r).toEqual({ state: ['s5'], tip: { rank: 5, instance: 'z' } });
    expect(wrote).toBe(false);
    await j.record('x');
    expect(w.batches().map((x) => x['seq'])).toEqual([6]);
    expect((await fresh(w, STR)).state).toEqual(['s5', 'x']);
  });

  it('a tail that starts above the snapshot + 1 with a clear loads as cleared; a tail with batches below the snapshot loads only those above', async () => {
    const one = await loadOver(
      logOf([{ seq: 7, inst: 'w', clear: true }, b(8)], 8),
      { value: { v: 2, seq: 3, inst: 'w', state: ['s'] }, rank: 3 },
    );
    expect(one.r).toMatchObject({ state: ['r8'], tip: { rank: 8 } });
    const two = await loadOver(logOf([b(2), b(3), b(4)], 4), {
      value: { v: 2, seq: 3, inst: 'w', state: ['s3'] },
      rank: 3,
    });
    expect(two.r).toMatchObject({ state: ['s3', 'r4'] });
  });
});

/* ---------------------------------------------------------- 7. doc comments */

describe('journal: what the doc comments say', () => {
  it('failed() holds the reason of a fold that threw on a stored batch', async () => {
    const w = new World();
    const j = await loadedOver(w, {
      ...STR,
      fold: () => {
        throw new Error('fold');
      },
    });
    await j.record('a').catch(() => undefined);
    expect(j.failed()).toBe('fold');
  });

  it('a store that rejects with nothing: the message is undefined and the cause is undefined', async () => {
    const w = new World();
    const j = await loadedOver(w, STR);
    w.hook = (c) => {
      if (c.kind === 'claim') {
        c.answered = true;
        c.reject(undefined);
      }
    };
    const e = await j.record('a').then(
      () => null,
      (x: Error) => x,
    );
    expect(e?.message).toBe('undefined');
    expect(e && 'cause' in e).toBe(true);
  });

  it('a store that rejects with Error("moved") is reported as storage: moved, never as a refusal', async () => {
    const w = new World();
    const j = await loadedOver(w, STR);
    w.hook = (c) => {
      if (c.kind === 'claim') {
        c.answered = true;
        c.reject(new Error('moved'));
      }
    };
    expect(await reason(j.record('a'))).toBe('storage: moved');
    expect(j.failed()).toBe('storage: moved');
  });

  it('a store whose claim resolves undefined, not a boolean, is an unknown outcome and not a refusal', async () => {
    const w = new World();
    const j = await loadedOver(w, STR);
    w.hook = (c) => {
      if (c.kind === 'claim') {
        c.answered = true;
        c.resolve(undefined);
      }
    };
    expect(await reason(j.record('a'))).toBe('undefined');
    expect(j.failed()).toBe('undefined');
  });

  it('before load, durable() returns the initial state, tip() null and failed() null', async () => {
    const j = createJournal(new World().port(), { ...STR, initial: ['i'] });
    expect(j.durable()).toEqual(['i']);
    expect(j.tip()).toBeNull();
    expect(j.failed()).toBeNull();
  });
});

describe('journal: onEnd', () => {
  const listen = (j: Journal<number, List>) => {
    const heard: string[] = [];
    j.onEnd((r) => void heard.push(r));
    return heard;
  };

  it("a refused append calls the listener once with 'moved'", async () => {
    const store = new ScriptedStore();
    const a = await loaded(store);
    const b = await loaded(store);
    const heard = listen(a);
    await b.record(1);
    expect(await reasonOf(a.record(2))).toBe('moved');
    await a.record(3).catch(() => undefined);
    a.close();
    expect(heard).toEqual(['moved']);
  });

  it("an append with an unknown answer calls the listener once with the store's reason, prefixed when it is one of the journal's words", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    const heard = listen(j);
    store.plan('claim', 'j:log', 'failBefore', 'disk full');
    expect(await reasonOf(j.record(1))).toBe('disk full');
    j.close();
    expect(heard).toEqual(['disk full']);

    const s2 = new ScriptedStore();
    const k = await loaded(s2);
    const heard2 = listen(k);
    s2.plan('claim', 'j:log', 'failAfter', 'moved');
    expect(await reasonOf(k.record(1))).toBe('storage: moved');
    expect(heard2).toEqual(['storage: moved']);
  });

  it('a compaction the journal started by itself, with nothing queued and no compact() asked, that gets an unknown answer calls the listener', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store, { ...OPTS, compactAfter: 1 });
    const heard = listen(j);
    store.plan('claim', 'j:snap', 'failBefore', 'no room');
    await j.record(1);
    await j.record(2);
    expect(heard).toEqual([]);
    await settle();
    expect(store.claims().map((c) => c.key)).toEqual([
      'j:log',
      'j:log',
      'j:snap',
    ]);
    expect(heard).toEqual(['no room']);
    expect(j.failed()).toBe('no room');
    expect(await reasonOf(j.record(3))).toBe('no room');
    expect(heard).toEqual(['no room']);
  });

  it("clear() calls the listener with 'cleared' at its call, synchronously, and not again at its answer", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    const heard: string[] = [];
    let inside: Promise<void> | null = null;
    j.onEnd((r) => {
      heard.push(r);
      inside = j.record(9);
    });
    store.hold('claim', 'j:log');
    const c = track(j.clear());
    expect(heard).toEqual(['cleared']);
    expect(j.failed()).toBeNull();
    expect(await reasonOf(inside as unknown as Promise<void>)).toBe('cleared');
    await settle();
    expect(c.status).toBe('pending');
    store.heldCall('claim', 'j:log').release();
    await settle();
    expect(c.status).toBe('resolved');
    j.close();
    expect(heard).toEqual(['cleared']);
  });

  it("a clear whose batch is refused: the listener heard 'cleared' at the call and is not called again; failed() then says 'moved'", async () => {
    const store = new ScriptedStore();
    const a = await loaded(store);
    const b = await loaded(store);
    await b.record(1);
    const heard = listen(a);
    const c = a.clear();
    expect(heard).toEqual(['cleared']);
    expect(await reasonOf(c)).toBe('moved');
    expect(a.failed()).toBe('moved');
    expect(heard).toEqual(['cleared']);
  });

  it("close() calls the listener with 'closed', synchronously, also before the load", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    const heard = listen(j);
    j.close();
    expect(heard).toEqual(['closed']);
    j.close();
    expect(heard).toEqual(['closed']);

    const k = journalOver(new ScriptedStore());
    const heard2 = listen(k);
    k.close();
    expect(heard2).toEqual(['closed']);
  });

  it("the end of the sequence numbers calls the listener with 'exhausted'", async () => {
    const MAX = Number.MAX_SAFE_INTEGER;
    const store = new ScriptedStore();
    store.data.set('j:log', {
      value: { v: 2, batches: [{ seq: MAX, inst: 'w0', records: [5] }] },
      rank: MAX,
    });
    store.data.set('j:snap', {
      value: { v: 2, seq: MAX - 1, inst: 'w0', state: [4] },
      rank: MAX - 1,
    });
    const j = await loaded(store);
    const heard = listen(j);
    expect(await reasonOf(j.record(6))).toBe('exhausted');
    expect(heard).toEqual(['exhausted']);
  });

  it("a fold that throws on a stored batch calls the listener with the fold's reason", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store, {
      ...OPTS,
      fold: (s, r) => {
        if (r === 13) throw new Error('unlucky');
        return [...s, r];
      },
    });
    const heard = listen(j);
    expect(await reasonOf(j.record(13))).toBe('unlucky');
    expect(heard).toEqual(['unlucky']);

    const k = await loaded(new ScriptedStore(), {
      ...OPTS,
      fold: () => {
        throw new Error('moved');
      },
    });
    const heard2 = listen(k);
    expect(await reasonOf(k.record(1))).toBe('fold: moved');
    expect(heard2).toEqual(['fold: moved']);
  });

  it("a refused load calls the listener with 'unreadable', after failed() says so and before the load rejects", async () => {
    const store = new ScriptedStore();
    store.data.set('j:log', { value: 'garbage', rank: 1 });
    const j = journalOver(store);
    const events: string[] = [];
    j.onEnd((r) => {
      events.push(`heard ${r} failed ${j.failed()}`);
      void j.record(1).catch((e: Error) => events.push(`inside ${e.message}`));
    });
    const l = j.load().catch((e: Error) => events.push(`load ${e.message}`));
    await l;
    expect(events).toEqual([
      'heard unreadable failed unreadable',
      'inside not loaded',
      'load unreadable',
    ]);
  });

  it('the listener runs after failed() and record() answer as stopped, and before the promises the stop rejects', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    const events: string[] = [];
    store.hold('claim', 'j:log');
    void j.record(1).catch((e: Error) => events.push(`flight ${e.message}`));
    await settle();
    void j.record(2).catch((e: Error) => events.push(`queued ${e.message}`));
    void j.compact().catch((e: Error) => events.push(`compact ${e.message}`));
    j.onEnd((r) => {
      events.push(`heard ${r} failed ${j.failed()}`);
      void j.record(3).catch((e: Error) => events.push(`inside ${e.message}`));
    });
    store.heldCall('claim', 'j:log').release('failBefore', 'disk full');
    await settle();
    expect(events).toEqual([
      'heard disk full failed disk full',
      'inside disk full',
      'flight disk full',
      'queued disk full',
      'compact disk full',
    ]);
  });

  it("a listener that calls close() does not change the reason the stop's promises reject with", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.hold('claim', 'j:log');
    const a = track(j.record(1));
    await settle();
    const b = track(j.record(2));
    const heard: string[] = [];
    j.onEnd((r) => {
      heard.push(r);
      j.close();
    });
    store.heldCall('claim', 'j:log').release('failBefore', 'disk full');
    await settle();
    expect(heard).toEqual(['disk full']);
    expect([a.error?.message, b.error?.message]).toEqual([
      'disk full',
      'disk full',
    ]);
  });

  it('a listener added after the stop is called at once, synchronously, with the reason', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.plan('claim', 'j:log', 'failBefore', 'disk full');
    await j.record(1).catch(() => undefined);
    const heard: string[] = [];
    const off = j.onEnd((r) => void heard.push(r));
    expect(heard).toEqual(['disk full']);
    off();
    j.close();
    expect(heard).toEqual(['disk full']);
  });

  it('several listeners are called in the order they were added; a removed one is not called', async () => {
    const j = await loaded(new ScriptedStore());
    const heard: string[] = [];
    j.onEnd(() => void heard.push('a'));
    const offB = j.onEnd(() => void heard.push('b'));
    j.onEnd(() => {
      heard.push('c');
      offD();
    });
    const offD = j.onEnd(() => void heard.push('d'));
    j.onEnd(() => void heard.push('e'));
    offB();
    j.close();
    expect(heard).toEqual(['a', 'c', 'e']);
  });

  it('a listener that throws does not keep the next from being called nor change the stop; its error is reported after the stop', async () => {
    const reported: unknown[] = [];
    const boom = new Error('listener broke');
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.hold('claim', 'j:log');
    const a = track(j.record(1));
    await settle();
    const heard: string[] = [];
    j.onEnd(() => {
      throw boom;
    });
    j.onEnd((r) => void heard.push(r));
    vi.stubGlobal('reportError', (e: unknown) => {
      reported.push(e);
      expect(heard).toEqual(['closed']);
    });
    try {
      j.close();
      expect(reported).toEqual([boom]);
    } finally {
      vi.unstubAllGlobals();
    }
    await settle();
    expect(a.error?.message).toBe('closed');
    expect(j.failed()).toBeNull();
    expect(await reasonOf(j.record(2))).toBe('closed');
  });

  it('without reportError, a throwing listener is thrown in a microtask, as an uncaught error', async () => {
    const process = (globalThis as unknown as { process: Proc }).process;
    const saved = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    const caught: unknown[] = [];
    const h = (e: unknown) => void caught.push(e);
    process.on('uncaughtException', h);
    const boom = new Error('listener broke');
    try {
      vi.stubGlobal('reportError', undefined);
      const j = await loaded(new ScriptedStore());
      j.onEnd(() => {
        throw boom;
      });
      expect(() => j.close()).not.toThrow();
      expect(caught).toEqual([]);
      await settle();
      expect(caught).toEqual([boom]);
      j.onEnd(() => {
        throw boom;
      });
      await settle();
      expect(caught).toEqual([boom, boom]);
    } finally {
      vi.unstubAllGlobals();
      process.off('uncaughtException', h);
      for (const f of saved) process.on('uncaughtException', f);
    }
  });
});

describe('journal: what close() hands over', () => {
  type Stored = { seq: number; inst: string; records?: number[]; clear?: true };
  const sent = (store: ScriptedStore) =>
    store.claims().map((c) => `${c.key} ${c.rank}`);
  const batchesOf = (c: Call | undefined) =>
    ((c?.value as { batches?: Stored[] } | undefined)?.batches ?? []).map((b) =>
      b.clear ? `clear ${b.seq}` : `${b.seq}:${b.records?.join(',')}`,
    );
  const lastClaim = (store: ScriptedStore) => store.claims().at(-1);
  const ends = (j: Journal<number, List>) => {
    const heard: string[] = [];
    j.onEnd((r) => heard.push(r));
    return heard;
  };

  it("record(); close() in one turn on an idle loaded journal: the append goes out inside close(), its promise rejects 'closed', and a fresh journal loads the record", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    const heard = ends(j);
    const g = track(j.record(1));
    j.close();
    expect(sent(store)).toEqual(['j:log 1']);
    expect(batchesOf(lastClaim(store))).toEqual(['1:1']);
    await settle();
    expect(g.error?.message).toBe('closed');
    expect([j.durable(), j.tip(), j.failed(), heard]).toEqual([
      [],
      { rank: 0, instance: '' },
      null,
      ['closed'],
    ]);
    expect(await freshState(store)).toEqual([1]);
  });

  it("two groups in the turn of the close: one batch holding both, in order, and both reject 'closed'", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    const a = track(j.record(1));
    const b = track(j.record([2, 3]));
    j.close();
    expect(sent(store)).toEqual(['j:log 1']);
    expect(batchesOf(lastClaim(store))).toEqual(['1:1,2,3']);
    await settle();
    expect([a.error?.message, b.error?.message]).toEqual(['closed', 'closed']);
    expect(await freshState(store)).toEqual([1, 2, 3]);
  });

  it("an empty group alone in the turn of the close: the empty batch goes out, and the group rejects 'closed'", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    const g = track(j.record([]));
    j.close();
    expect(sent(store)).toEqual(['j:log 1']);
    expect(batchesOf(lastClaim(store))).toEqual(['1:']);
    await settle();
    expect(g.error?.message).toBe('closed');
    expect((await journalOver(store).load()).tip.rank).toBe(1);
  });

  it('claim has been called when close() returns, with nothing awaited between', async () => {
    const seen: string[] = [];
    const port = storeJournalPort(
      {
        get: () => undefined,
        claim: (key, _value, rank) => {
          seen.push(`${key} ${rank}`);
          return true;
        },
      },
      KEY,
    );
    const j = createJournal(port, OPTS);
    await j.load();
    const g = j.record(1).catch((e: Error) => e.message);
    j.close();
    expect(seen).toEqual(['j:log 1']);
    expect(await g).toBe('closed');
  });

  it("the claim refused because another writer took the rank first: nobody is told, failed() stays null, and the other writer's record stays", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    const other = await loaded(store);
    await other.record(50);
    const heard = ends(j);
    const g = track(j.record(1));
    j.close();
    expect(sent(store)).toEqual(['j:log 1', 'j:log 1']);
    await settle();
    expect(store.claims().length).toBe(2);
    expect([g.error?.message, j.failed(), j.tip(), heard]).toEqual([
      'closed',
      null,
      { rank: 0, instance: '' },
      ['closed'],
    ]);
    expect(await freshState(store)).toEqual([50]);
  });

  it('the handed-over claim answered with a failure: nothing changes, and nothing is left unhandled', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.plan('claim', 'j:log', 'failAfter', 'disk gone');
    const g = track(j.record(1));
    j.close();
    await settle();
    expect([g.error?.message, j.failed(), j.tip()?.rank]).toEqual([
      'closed',
      null,
      0,
    ]);
    expect(await freshState(store)).toEqual([1]);
  });

  it('a handed-over claim answered stored after the close resolves nothing: durable(), tip() and failed() stay', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record(1);
    store.hold('claim', 'j:log');
    const g = track(j.record(2));
    j.close();
    const state = j.durable();
    store.heldCall('claim', 'j:log').release();
    await settle();
    expect(g.error?.message).toBe('closed');
    expect([j.durable(), j.tip()?.rank, j.failed()]).toEqual([state, 1, null]);
    expect(j.durable()).toBe(state);
    expect(await freshState(store)).toEqual([1, 2]);
  });

  it("clear(); close() in one turn: the clear batch goes out inside close(), the clear rejects 'closed', and a fresh load is empty", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record(1);
    const x = track(j.clear());
    j.close();
    expect(sent(store)).toEqual(['j:log 1', 'j:log 2']);
    expect(batchesOf(lastClaim(store))).toEqual(['clear 2']);
    await settle();
    expect(x.error?.message).toBe('closed');
    expect(await freshState(store)).toEqual([]);
  });

  it("record(); clear(); close() in one turn: the group rejects 'cleared', and the clear batch alone goes out", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    const g = track(j.record(1));
    const x = track(j.clear());
    j.close();
    expect(sent(store)).toEqual(['j:log 1']);
    expect(batchesOf(lastClaim(store))).toEqual(['clear 1']);
    await settle();
    expect([g.error?.message, x.error?.message]).toEqual(['cleared', 'closed']);
    expect(await freshState(store)).toEqual([]);
  });

  it("a close with an append out and a group queued behind it: nothing more is claimed, both reject 'closed', and the append still lands", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.hold('claim', 'j:log');
    const a = track(j.record(1));
    await settle();
    const b = track(j.record(2));
    j.close();
    expect(sent(store)).toEqual(['j:log 1']);
    store.heldCall('claim', 'j:log').release();
    await settle();
    expect(sent(store)).toEqual(['j:log 1']);
    expect([a.error?.message, b.error?.message]).toEqual(['closed', 'closed']);
    expect(await freshState(store)).toEqual([1]);
  });

  it('a close with the clear batch out: nothing more is claimed', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.hold('claim', 'j:log');
    const x = track(j.clear());
    await settle();
    j.close();
    store.heldCall('claim', 'j:log').release();
    await settle();
    expect(sent(store)).toEqual(['j:log 1']);
    expect(x.error?.message).toBe('closed');
  });

  for (const first of ['snapshot', 'append', 'snapshot never'] as const)
    it(`a close with a snapshot claim out and a group queued: the append goes out beside it over the untrimmed tail, the compaction rejects 'closed'; the ${first} lands first`, async () => {
      const store = new ScriptedStore();
      const j = await loaded(store);
      await j.record(1);
      await j.record(2);
      store.hold('claim', 'j:snap');
      store.hold('claim', 'j:log');
      const k = track(j.compact());
      await settle();
      const g = track(j.record(3));
      j.close();
      expect(sent(store)).toEqual([
        'j:log 1',
        'j:log 2',
        'j:snap 2',
        'j:log 3',
      ]);
      expect(batchesOf(lastClaim(store))).toEqual(['1:1', '2:2', '3:3']);
      const snap = store.heldCall('claim', 'j:snap');
      const log = store.heldCall('claim', 'j:log');
      if (first === 'snapshot') snap.release();
      log.release();
      if (first === 'append') snap.release();
      await settle();
      expect([k.error?.message, g.error?.message]).toEqual([
        'closed',
        'closed',
      ]);
      expect([j.tip()?.rank, j.failed()]).toEqual([2, null]);
      const fresh = await journalOver(store).load();
      expect([fresh.state, fresh.tip.rank]).toEqual([[1, 2, 3], 3]);
    });

  it("a close with a snapshot claim out and a clear waiting: the clear batch goes out beside it, and both reject 'closed'", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record(1);
    store.hold('claim', 'j:snap');
    const k = track(j.compact());
    await settle();
    const x = track(j.clear());
    await settle();
    expect(sent(store)).toEqual(['j:log 1', 'j:snap 1']);
    j.close();
    expect(sent(store)).toEqual(['j:log 1', 'j:snap 1', 'j:log 2']);
    expect(batchesOf(lastClaim(store))).toEqual(['clear 2']);
    store.heldCall('claim', 'j:snap').release();
    await settle();
    expect([k.error?.message, x.error?.message]).toEqual(['closed', 'closed']);
    expect(await freshState(store)).toEqual([]);
  });

  it("compact(); record(); close() in one turn on an idle journal: the append goes out, no snapshot claim, and the compaction rejects 'closed'", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record(1);
    const k = track(j.compact());
    const g = track(j.record(2));
    j.close();
    expect(sent(store)).toEqual(['j:log 1', 'j:log 2']);
    expect(batchesOf(lastClaim(store))).toEqual(['1:1', '2:2']);
    await settle();
    expect([k.error?.message, g.error?.message]).toEqual(['closed', 'closed']);
    expect(store.data.has('j:snap')).toBe(false);
    expect(await freshState(store)).toEqual([1, 2]);
  });

  it('a load over a log longer than compactAfter, then record(); close(): the append over the whole log, and no snapshot claim', async () => {
    const store = new ScriptedStore();
    const w = await loaded(store, { ...OPTS, compactAfter: 100 });
    for (let r = 1; r <= 4; r++) await w.record(r);
    w.close();
    const j = await loaded(store, { ...OPTS, compactAfter: 2 });
    void j.record(5).catch(() => undefined);
    j.close();
    expect(sent(store).slice(4)).toEqual(['j:log 5']);
    expect(batchesOf(lastClaim(store))).toEqual([
      '1:1',
      '2:2',
      '3:3',
      '4:4',
      '5:5',
    ]);
    await settle();
    expect(store.data.has('j:snap')).toBe(false);
    expect(await freshState(store)).toEqual([1, 2, 3, 4, 5]);
  });

  it('a compaction answered before the close: the handed-over append is trimmed as the next append would be', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record(1);
    await j.record(2);
    await j.compact();
    void j.record(3).catch(() => undefined);
    j.close();
    expect(sent(store)).toEqual(['j:log 1', 'j:log 2', 'j:snap 2', 'j:log 3']);
    expect(batchesOf(lastClaim(store))).toEqual(['3:3']);
    await settle();
    expect(await freshState(store)).toEqual([1, 2, 3]);
  });

  it('a close in the continuation of an answer, with a record() of that turn and nothing else due: the append is handed over', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    let g: Seen<void> | null = null;
    await j.record(1).then(() => {
      g = track(j.record(2));
      j.close();
      expect(sent(store)).toEqual(['j:log 1', 'j:log 2']);
    });
    await settle();
    expect(g!.error?.message).toBe('closed');
    expect(await freshState(store)).toEqual([1, 2]);
  });

  it("a clear waiting behind an append goes out in that append's answer, so a close after it finds the clear batch out and claims nothing more", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.hold('claim', 'j:log');
    store.hold('claim', 'j:log');
    const g = j.record(1);
    await settle();
    const x = track(j.clear());
    const closedIn = g.then(() => j.close());
    store.heldCall('claim', 'j:log').release();
    await closedIn;
    expect(sent(store)).toEqual(['j:log 1', 'j:log 2']);
    store.heldCall('claim', 'j:log').release();
    await settle();
    expect(sent(store)).toEqual(['j:log 1', 'j:log 2']);
    expect(x.error?.message).toBe('closed');
    expect(await freshState(store)).toEqual([]);
  });

  const atRank = (rank: number) => {
    const store = new ScriptedStore();
    store.data.set('j:log', {
      value: { v: 2, batches: [{ seq: rank, inst: 'w0', records: [5] }] },
      rank,
    });
    store.data.set('j:snap', {
      value: { v: 2, seq: rank - 1, inst: 'w0', state: [4] },
      rank: rank - 1,
    });
    return store;
  };
  it('one below the highest safe integer: record(); close() hands over the append at the last rank', async () => {
    const MAX = Number.MAX_SAFE_INTEGER;
    const store = atRank(MAX - 1);
    const j = await loaded(store);
    void j.record(9).catch(() => undefined);
    j.close();
    expect(store.claims().map((c) => c.rank)).toEqual([MAX]);
    await settle();
    expect(await freshState(store)).toEqual([4, 5, 9]);
  });

  it("at the highest safe integer: record(); close() claims nothing, the group rejects 'closed', and the journal does not end 'exhausted'", async () => {
    const store = atRank(Number.MAX_SAFE_INTEGER);
    const j = await loaded(store);
    const heard = ends(j);
    const g = track(j.record(9));
    j.close();
    await settle();
    expect(store.claims()).toEqual([]);
    expect([g.error?.message, j.failed(), heard]).toEqual([
      'closed',
      null,
      ['closed'],
    ]);
  });

  it('a close before the load resolved claims nothing', async () => {
    const store = new ScriptedStore();
    store.hold('get', 'j:snap');
    const j = journalOver(store);
    const load = track(j.load());
    await settle();
    const g = track(j.record(1));
    j.close();
    store.heldCall('get', 'j:snap').release();
    await settle();
    expect(store.claims()).toEqual([]);
    expect([load.error?.message, g.error?.message]).toEqual([
      'closed',
      'not loaded',
    ]);
  });

  it("a close after the journal ended 'moved' or by a store failure, with records submitted after it: nothing is claimed", async () => {
    for (const how of ['moved', 'failure'] as const) {
      const store = new ScriptedStore();
      const j = await loaded(store);
      if (how === 'moved') await (await loaded(store)).record(50);
      else store.plan('claim', 'j:log', 'failBefore', 'disk gone');
      await rejection(j.record(1));
      const n = store.claims().length;
      const g = track(j.record(2));
      j.close();
      await settle();
      expect(store.claims().length).toBe(n);
      expect([g.error?.message, j.failed()]).toEqual(
        how === 'moved' ? ['moved', 'moved'] : ['disk gone', 'disk gone'],
      );
    }
  });

  it('a close of a journal that is loaded and holds nothing claims nothing', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record(1);
    j.close();
    await settle();
    expect(sent(store)).toEqual(['j:log 1']);
  });

  it('a store or port whose claim throws synchronously inside close(): the close completes, nothing escapes it, and nothing is left unhandled', async () => {
    const proc = (globalThis as unknown as { process: Proc }).process;
    const unhandled: unknown[] = [];
    const h = (e: unknown) => void unhandled.push(e);
    proc.on('unhandledRejection', h);
    try {
      const store = new ScriptedStore();
      const a = await loaded(store);
      store.plan('claim', 'j:log', 'throwSync', 'thrown');
      const ga = track(a.record(1));
      expect(() => a.close()).not.toThrow();
      const port: JournalPort = {
        read: () => Promise.resolve(undefined),
        claim: () => {
          throw new Error('thrown by the port');
        },
      };
      const b = createJournal(port, OPTS);
      await b.load();
      const heard = ends(b);
      const gb = track(b.record(1));
      expect(() => b.close()).not.toThrow();
      await settle();
      await settle();
      expect([ga.error?.message, gb.error?.message]).toEqual([
        'closed',
        'closed',
      ]);
      expect([a.failed(), b.failed(), heard]).toEqual([null, null, ['closed']]);
      expect(unhandled).toEqual([]);
    } finally {
      proc.off('unhandledRejection', h);
    }
  });

  it('every promise the close leaves open is already rejected when close() returns: a handler attached before it has run one microtask after it', async () => {
    const opened = async () => {
      const store = new ScriptedStore();
      const j = await loaded(store);
      await j.record(1);
      return { store, j };
    };
    const cases: [
      string,
      () => Promise<{ j: Journal<number, List>; open: Seen<unknown>[] }>,
    ][] = [
      [
        'handed over: two groups and a compaction',
        async () => {
          const { j } = await opened();
          return {
            j,
            open: [track(j.compact()), track(j.record(2)), track(j.record(3))],
          };
        },
      ],
      [
        'an append out and a group behind it',
        async () => {
          const { store, j } = await opened();
          store.hold('claim', 'j:log');
          const a = track(j.record(2));
          await settle();
          return { j, open: [a, track(j.record(3)), track(j.compact())] };
        },
      ],
      [
        'a snapshot claim out, a compaction joined to it, and a group',
        async () => {
          const { store, j } = await opened();
          store.hold('claim', 'j:snap');
          const k = track(j.compact());
          await settle();
          return { j, open: [k, track(j.compact()), track(j.record(2))] };
        },
      ],
      [
        'a clear waiting',
        async () => {
          const { j } = await opened();
          return { j, open: [track(j.clear())] };
        },
      ],
      [
        'a load out',
        async () => {
          const store = new ScriptedStore();
          store.hold('get', 'j:log');
          const j = journalOver(store);
          return { j, open: [track(j.load())] };
        },
      ],
    ];
    for (const [name, make] of cases) {
      const { j, open } = await make();
      expect(
        open.map((s) => s.status),
        name,
      ).toEqual(open.map(() => 'pending'));
      j.close();
      await Promise.resolve();
      expect(
        open.map((s) => `${s.status} ${s.error?.message}`),
        name,
      ).toEqual(open.map(() => 'rejected closed'));
    }
  });

  for (const first of ['handed', 'successor'] as const)
    it(`A record(2); close() hands over the append at 1; B loaded the empty journal before it lands and appends at 1; the ${first === 'handed' ? 'hand-over' : "successor's append"} lands first`, async () => {
      const store = new ScriptedStore();
      const a = await loaded(store);
      const b = await loaded(store);
      store.hold('claim', 'j:log');
      store.hold('claim', 'j:log');
      const ga = track(a.record(2));
      a.close();
      const gb = track(b.record(5));
      await settle();
      const handed = store.heldCall('claim', 'j:log');
      const successor = store.heldCall('claim', 'j:log');
      const order =
        first === 'handed' ? [handed, successor] : [successor, handed];
      for (const h of order) {
        h.release();
        await settle();
      }
      expect([ga.error?.message, a.failed()]).toEqual(['closed', null]);
      expect(gb.status === 'resolved' ? 'resolved' : gb.error?.message).toBe(
        first === 'handed' ? 'moved' : 'resolved',
      );
      const fresh = await journalOver(store).load();
      expect([fresh.state, fresh.tip.instance]).toEqual(
        first === 'handed' ? [[2], a.instance()] : [[5], b.instance()],
      );
    });

  for (const first of ['handed', 'successor'] as const)
    it(`A appends 1; B loads at 1; A clear(); close() hands over [clear 2]; B appends at 2; the ${first === 'handed' ? 'clear' : "successor's append"} lands first`, async () => {
      const store = new ScriptedStore();
      const a = await loaded(store);
      await a.record(1);
      const b = await loaded(store);
      store.hold('claim', 'j:log');
      store.hold('claim', 'j:log');
      const x = track(a.clear());
      a.close();
      const gb = track(b.record(5));
      await settle();
      const handed = store.heldCall('claim', 'j:log');
      const successor = store.heldCall('claim', 'j:log');
      expect(batchesOf(handed.call)).toEqual(['clear 2']);
      const order =
        first === 'handed' ? [handed, successor] : [successor, handed];
      for (const h of order) {
        h.release();
        await settle();
      }
      expect([x.error?.message, a.failed()]).toEqual(['closed', null]);
      expect(gb.status === 'resolved' ? 'resolved' : gb.error?.message).toBe(
        first === 'handed' ? 'moved' : 'resolved',
      );
      expect(await freshState(store)).toEqual(first === 'handed' ? [] : [1, 5]);
    });

  /** The scripted store, with `inside` run inside each claim call, after the call is logged and before it returns. */
  const reentrant = (store: ScriptedStore) => {
    const t = {
      inside: (_key: string): void => undefined,
      store: null as unknown as JournalStore,
    };
    t.store = {
      get: (k) => store.get(k),
      claim: (k, v, r) => {
        const answer = store.claim(k, v, r);
        t.inside(k);
        return answer;
      },
    };
    return t;
  };

  it("a store that calls record(), clear(), compact(), close(), onEnd() and load() from inside the handed-over claim finds the journal stopped: nothing is taken, nothing more is claimed, and every listener hears 'closed' once", async () => {
    const store = new ScriptedStore();
    const t = reentrant(store);
    const j = await loaded(t.store);
    const heard = ends(j);
    const innerHeard: string[] = [];
    const inner: Seen<unknown>[] = [];
    let reload: Seen<unknown> | null = null;
    t.inside = () => {
      t.inside = () => undefined;
      inner.push(track(j.record(9)), track(j.clear()), track(j.compact()));
      j.close();
      j.onEnd((r) => innerHeard.push(r));
      reload = track(j.load());
    };
    const a = track(j.record(1));
    const b = track(j.record([2, 3]));
    j.close();
    expect(sent(store)).toEqual(['j:log 1']);
    expect(batchesOf(lastClaim(store))).toEqual(['1:1,2,3']);
    await Promise.resolve();
    expect(
      [a, b, ...inner].map((s) => `${s.status} ${s.error?.message}`),
    ).toEqual([a, b, ...inner].map(() => 'rejected closed'));
    await settle();
    expect(reload!.status).toBe('resolved');
    expect([heard, innerHeard]).toEqual([['closed'], ['closed']]);
    expect([j.durable(), j.tip(), j.failed()]).toEqual([
      [],
      { rank: 0, instance: '' },
      null,
    ]);
    expect(sent(store)).toEqual(['j:log 1']);
    expect(await freshState(store)).toEqual([1, 2, 3]);
  });

  it('a store whose handed-over claim calls close() again and then throws: close() returns, the group rejects closed, one call, and nothing is left unhandled', async () => {
    const proc = (globalThis as unknown as { process: Proc }).process;
    const unhandled: unknown[] = [];
    const h = (e: unknown) => void unhandled.push(e);
    proc.on('unhandledRejection', h);
    try {
      const store = new ScriptedStore();
      const t = reentrant(store);
      const j = await loaded(t.store);
      t.inside = () => {
        t.inside = () => undefined;
        j.close();
        throw new Error('thrown inside');
      };
      const g = track(j.record(1));
      expect(() => j.close()).not.toThrow();
      await settle();
      await settle();
      expect([g.error?.message, j.failed(), sent(store)]).toEqual([
        'closed',
        null,
        ['j:log 1'],
      ]);
      expect(unhandled).toEqual([]);
    } finally {
      proc.off('unhandledRejection', h);
    }
  });

  it("close() inside a listener told 'cleared' by clear(): the clear batch is handed over in one call, the clear rejects 'closed', and a fresh load is empty", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    await j.record([1, 2]);
    j.onEnd(() => j.close());
    const x = track(j.clear());
    expect(sent(store)).toEqual(['j:log 1', 'j:log 2']);
    expect(batchesOf(lastClaim(store))).toEqual(['clear 2']);
    await settle();
    expect(x.error?.message).toBe('closed');
    expect(sent(store)).toEqual(['j:log 1', 'j:log 2']);
    expect(await freshState(store)).toEqual([]);
  });

  it('close() inside the fold of an answer, with a record() of that turn: that append is handed over at the next rank, and nothing after', async () => {
    const store = new ScriptedStore();
    let j!: Journal<number, List>;
    let late: Seen<void> | null = null;
    j = await loaded(store, {
      ...OPTS,
      fold: (s, r) => {
        if (r === 1 && !late) {
          late = track(j.record(2));
          j.close();
        }
        return [...s, r];
      },
    });
    void j.record(1).catch(() => undefined);
    await settle();
    await settle();
    expect(sent(store)).toEqual(['j:log 1', 'j:log 2']);
    expect(batchesOf(lastClaim(store))).toEqual(['1:1', '2:2']);
    expect(late!.error?.message).toBe('closed');
    expect(await freshState(store)).toEqual([1, 2]);
  });

  it('close() twice: the second hands nothing over', async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    const g = track(j.record(1));
    j.close();
    j.close();
    await settle();
    expect(sent(store)).toEqual(['j:log 1']);
    expect(g.error?.message).toBe('closed');
  });

  it('close() from inside the snapshot claim call, with groups queued: the append goes out beside it over the untrimmed tail, and the snapshot answer after it changes nothing', async () => {
    const store = new ScriptedStore();
    const t = reentrant(store);
    const j = await loaded(t.store, { ...OPTS, compactAfter: 100 });
    await j.record(1);
    await j.record(2);
    store.hold('claim', 'j:snap');
    let late: Seen<void> | null = null;
    t.inside = (key) => {
      if (key !== 'j:snap') return;
      t.inside = () => undefined;
      late = track(j.record(3));
      j.close();
    };
    const k = track(j.compact());
    const r = track(j.record(4));
    await settle();
    expect(sent(store)).toEqual(['j:log 1', 'j:log 2', 'j:snap 2', 'j:log 3']);
    expect(batchesOf(lastClaim(store))).toEqual(['1:1', '2:2', '3:4,3']);
    const before = [j.tip(), j.durable(), j.failed()];
    store.heldCall('claim', 'j:snap').release();
    await settle();
    expect([j.tip(), j.durable(), j.failed()]).toEqual(before);
    expect([k, r, late!].map((s) => s.error?.message)).toEqual([
      'closed',
      'closed',
      'closed',
    ]);
    expect(await freshState(store)).toEqual([1, 2, 4, 3]);
  });

  it("a clear waiting behind an append that is out: close() claims nothing more, both reject 'closed', and the append's answer changes nothing", async () => {
    const store = new ScriptedStore();
    const j = await loaded(store);
    store.hold('claim', 'j:log');
    const a = track(j.record(1));
    await settle();
    const x = track(j.clear());
    j.close();
    store.heldCall('claim', 'j:log').release();
    await settle();
    expect(sent(store)).toEqual(['j:log 1']);
    expect([a.error?.message, x.error?.message]).toEqual(['closed', 'closed']);
    expect([j.tip(), j.durable(), j.failed()]).toEqual([
      { rank: 0, instance: '' },
      [],
      null,
    ]);
    expect(await freshState(store)).toEqual([1]);
  });
});
