import {
  createJournal,
  OP_PROTO_VERSION,
  storeJournalPort,
  type JournalEntry,
  type JournalStore,
  type OpEnvelope,
} from '@mmstack/primitives/core';
import { describe, expect, it, vi } from 'vitest';
import { openSessionJournal, sessionBoot, type BootRead } from './session-boot';
import type { JournalRecord } from './session-journal';
import {
  SESSION_JOURNAL_OPTIONS,
  sessionJournal,
  type SessionJournal,
} from './session-journal-handle';

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

const env = (version: number, origin = 'o'): OpEnvelope => ({
  proto: OP_PROTO_VERSION,
  instance: '',
  origin,
  writer: 'w',
  version,
  hlc: { p: 1000, l: version },
  policyVersion: 0,
  ops: [{ kind: 'set', path: ['a'], next: version, cites: [], epoch: 0 }],
});
const write = (version: number, origin = 'o'): JournalRecord => ({
  k: 'write',
  env: env(version, origin),
  intent: { raws: [{ kind: 'set', path: ['a'], next: version }], bump: false },
});

type Held = {
  readonly go: () => void;
  readonly refuse: () => void;
  readonly fail: (e: unknown) => void;
};

// a store that keeps its own copy of each value, and holds every claim until the test answers it
function gated() {
  const map = new Map<string, JournalEntry>();
  let auto = true;
  const held: Held[] = [];
  const store: JournalStore = {
    get: (k) => structuredClone(map.get(k)),
    claim: (k, value, rank) =>
      new Promise<boolean>((resolve, reject) => {
        const go = () => {
          const cur = map.get(k);
          if (cur && cur.rank >= rank) return resolve(false);
          map.set(k, structuredClone({ value, rank }));
          resolve(true);
        };
        if (auto) go();
        else held.push({ go, refuse: () => resolve(false), fail: reject });
      }),
  };
  return {
    map,
    store,
    hold: () => (auto = false),
    landNext: () => held.shift()?.go(),
    refuseNext: () => held.shift()?.refuse(),
    failNext: () => held.shift()?.fail(new Error('disk full')),
    held: () => held.length,
  };
}

async function open(store: JournalStore) {
  const j = createJournal(
    storeJournalPort(store, 'k'),
    SESSION_JOURNAL_OPTIONS,
  );
  await j.load();
  return sessionJournal(j);
}

async function born(store: JournalStore) {
  const h = await open(store);
  await h.submit([{ k: 'born', origin: 'o' }]);
  return h;
}

const ends = (h: SessionJournal) => {
  const seen: unknown[] = [];
  h.onEnd((e) => seen.push(e));
  return seen;
};

describe('sessionJournal', () => {
  it('a staged write is not in durable() although another group lands, and is once its own does', async () => {
    const h = await born(gated().store);
    const versions = () => h.durable().entries.map((e) => e.env.version);
    await h.submit([write(1)]);
    const second = write(2);
    h.stage(second);
    await h.submit([{ k: 'acked', origin: 'o', version: 1 }]);
    expect(h.state().entries.map((e) => e.env.version)).toContain(2);
    expect(versions()).not.toContain(2);
    await h.submit([second]);
    expect(versions()).toContain(2);
  });

  it('a record that could not be read back is not staged', async () => {
    const h = await born(gated().store);
    h.stage({ ...write(1), intent: undefined } as never);
    expect(h.state().entries).toEqual([]);
    expect(h.ended()).toBeNull();
  });

  it('folds a group into state() at submission and into durable() once it lands', async () => {
    const g = gated();
    const h = await born(g.store);
    g.hold();
    const landed = h.submit([write(1)]);
    expect(h.state().entries.map((e) => e.env.version)).toEqual([1]);
    expect(h.durable().entries).toEqual([]);
    expect(h.ownUnlanded()).toBe(true);
    await tick();
    g.landNext();
    await landed;
    expect(h.durable().entries.map((e) => e.env.version)).toEqual([1]);
    expect(h.ownUnlanded()).toBe(false);
  });

  it('counts only groups that hold an own envelope as unlanded', async () => {
    const g = gated();
    const h = await born(g.store);
    g.hold();
    void h.submit([{ k: 'acked', origin: 'o', version: 9 }]);
    expect(h.ownUnlanded()).toBe(false);
  });

  it('counts every group in flight, own envelopes or not, until it lands', async () => {
    const g = gated();
    const h = await born(g.store);
    expect(h.inFlight()).toBe(false);
    g.hold();
    const landed = h.submit([{ k: 'acked', origin: 'o', version: 9 }]);
    expect(h.inFlight()).toBe(true);
    await tick();
    g.landNext();
    await landed;
    expect(h.inFlight()).toBe(false);
  });

  it('lands groups and runs their continuations in submission order', async () => {
    const g = gated();
    const h = await born(g.store);
    g.hold();
    const order: number[] = [];
    void h.submit([write(1)])?.then(() => order.push(1));
    await tick();
    void h.submit([write(2)])?.then(() => order.push(2));
    void h.submit([write(3)])?.then(() => order.push(3));
    g.landNext();
    await tick();
    g.landNext();
    await tick();
    expect(order).toEqual([1, 2, 3]);
  });

  it('a group the fold refuses is not recorded and ends the journal as a storage failure', async () => {
    const g = gated();
    const h = await born(g.store);
    const seen = ends(h);
    expect(h.submit([write(1), write(1, 'other')])).toBeNull();
    expect(h.ended()).toMatchObject({ kind: 'storage' });
    expect(h.state().entries).toEqual([]);
    expect(h.submit([write(2)])).toBeNull();
    const fresh = await open(g.store);
    expect(fresh.state().entries).toEqual([]);
    expect(seen).toEqual([expect.objectContaining({ kind: 'storage' })]);
  });

  it('a group with a record the load would refuse is not recorded, and ends the journal naming it', async () => {
    const g = gated();
    const h = await born(g.store);
    const bad = write(2);
    const badEnv = bad.k === 'write' ? bad.env : env(2);
    const unreadable: JournalRecord = {
      k: 'write',
      env: { ...badEnv, ops: [{ ...badEnv.ops[0], epoch: Number.NaN }] },
      intent: { raws: [], bump: false },
    };
    const seen = ends(h);
    expect(h.submit([write(1), unreadable])).toBeNull();
    expect(seen).toEqual([
      {
        kind: 'storage',
        reason: expect.stringMatching(/could not read back.*"epoch":"NaN"/),
      },
    ]);
    expect(h.state().entries).toEqual([]);
    const fresh = createJournal(
      storeJournalPort(g.store, 'k'),
      SESSION_JOURNAL_OPTIONS,
    );
    await fresh.load();
    expect(fresh.failed()).toBeNull();
    expect(fresh.durable().origin).toBe('o');
    expect(fresh.durable().entries).toEqual([]);
  });

  it('a store failure ends it as a storage failure with the reason, once', async () => {
    const g = gated();
    const h = await born(g.store);
    const seen = ends(h);
    g.hold();
    const landed = h.submit([write(1)]);
    await tick();
    g.failNext();
    await expect(landed).rejects.toThrow('disk full');
    expect(seen).toEqual([{ kind: 'storage', reason: 'disk full' }]);
    expect(h.submit([write(2)])).toBeNull();
  });

  it('a refused append ends it moved', async () => {
    const g = gated();
    const h = await born(g.store);
    const seen = ends(h);
    g.hold();
    const landed = h.submit([write(1)]);
    await tick();
    g.refuseNext();
    await expect(landed).rejects.toThrow('moved');
    expect(seen).toEqual([{ kind: 'moved' }]);
    expect(h.ended()).toEqual({ kind: 'moved' });
    expect(h.submit([write(2)])).toBeNull();
  });

  it('a journal at the end of its sequence numbers ends it exhausted', async () => {
    const g = gated();
    const top = Number.MAX_SAFE_INTEGER;
    g.map.set('k:log', {
      rank: top,
      value: { v: 2, batches: [{ seq: top, inst: 'x', clear: true }] },
    });
    const h = await open(g.store);
    const seen = ends(h);
    await expect(h.submit([{ k: 'born', origin: 'o' }])).rejects.toThrow(
      'exhausted',
    );
    expect(seen).toEqual([{ kind: 'exhausted' }]);
  });

  it('a clear takes no group from the call and ends cleared once the wipe is stored', async () => {
    const g = gated();
    const h = await born(g.store);
    const seen = ends(h);
    let changes = 0;
    h.onChange(() => changes++);
    g.hold();
    const wipe = h.clear();
    expect(h.clearing()).toBe(true);
    expect(h.ended()).toBeNull();
    expect(h.submit([write(1)])).toBeNull();
    expect([seen, changes]).toEqual([[], 0]);
    await tick();
    g.landNext();
    await wipe;
    expect(h.ended()).toEqual({ kind: 'cleared' });
    expect(h.clearing()).toBe(false);
    expect([seen, changes]).toEqual([[{ kind: 'cleared' }], 1]);
    const fresh = await open(g.store);
    expect(fresh.state().origin).toBeNull();
  });

  it('a second clear returns the first one', async () => {
    const g = gated();
    const h = await born(g.store);
    g.hold();
    const first = h.clear();
    expect(h.clear()).toBe(first);
  });

  it('a refused clear ends it moved, and one with no known outcome as a storage failure', async () => {
    const g = gated();
    const h = await born(g.store);
    const seen = ends(h);
    g.hold();
    const wipe = h.clear();
    await tick();
    g.refuseNext();
    await expect(wipe).rejects.toThrow('moved');
    expect(seen).toEqual([{ kind: 'moved' }]);

    const g2 = gated();
    const h2 = await born(g2.store);
    const seen2 = ends(h2);
    g2.hold();
    const wipe2 = h2.clear();
    await tick();
    g2.failNext();
    await expect(wipe2).rejects.toThrow('disk full');
    expect(seen2).toEqual([{ kind: 'storage', reason: 'disk full' }]);
  });

  it('a close while clearing rejects the clear closed and announces no ending', async () => {
    const g = gated();
    const h = await born(g.store);
    const seen = ends(h);
    let changes = 0;
    h.onChange(() => changes++);
    g.hold();
    const wipe = h.clear();
    h.close();
    expect(h.clearing()).toBe(false);
    await expect(wipe).rejects.toThrow('closed');
    await tick();
    expect([seen, changes, h.ended()]).toEqual([[], 0, null]);
  });

  it('a close takes no group from the call, rejects what is open, and announces nothing', async () => {
    const g = gated();
    const h = await born(g.store);
    const seen = ends(h);
    g.hold();
    const landed = h.submit([write(1)]);
    void h.submit([write(2)])?.catch(() => undefined);
    await tick();
    let changes = 0;
    h.onChange(() => changes++);
    h.close();
    expect(h.submit([write(3)])).toBeNull();
    await expect(landed).rejects.toThrow('closed');
    g.landNext();
    await tick();
    expect([seen, changes, h.ended(), h.landed()]).toEqual([[], 0, null, 1]);
  });

  it('storing counts the groups in the journal hands, and is zero at once after a close', async () => {
    const g = gated();
    const h = await born(g.store);
    expect(h.storing()).toBe(0);
    g.hold();
    const a = h.submit([write(1)]);
    await tick();
    const b = h.submit([write(2)]);
    const c = h.submit([write(3)]);
    expect(h.storing()).toBe(3);
    g.landNext();
    await a;
    expect(h.storing()).toBe(2);
    h.close();
    expect(h.storing()).toBe(0);
    await Promise.allSettled([b, c]);
    expect(h.storing()).toBe(0);
  });

  it('storing is zero in the first notification of an ending that rejects several groups', async () => {
    for (const answer of ['refuse', 'fail'] as const) {
      const g = gated();
      const h = await born(g.store);
      g.hold();
      const seen: number[] = [];
      h.onEnd(() => seen.push(h.storing()));
      const a = h.submit([write(1)]);
      await tick();
      const b = h.submit([write(2)]);
      const c = h.submit([write(3)]);
      if (answer === 'refuse') g.refuseNext();
      else g.failNext();
      await Promise.allSettled([a, b, c]);
      expect([answer, seen]).toEqual([answer, [0]]);
    }
    const g = gated();
    const h = await born(g.store);
    g.hold();
    const seen: number[] = [];
    h.onEnd(() => seen.push(h.storing()));
    const a = h.submit([write(1)]);
    await tick();
    const b = h.submit([write(2)]);
    void b?.catch(() => undefined);
    const wipe = h.clear();
    g.landNext();
    await tick();
    g.landNext();
    await Promise.allSettled([a, b, wipe]);
    expect(seen).toEqual([0]);
    expect(h.ended()).toEqual({ kind: 'cleared' });
  });

  it('the tip is the journal own', async () => {
    const g = gated();
    const h = await born(g.store);
    expect(h.tip()).toEqual({ rank: 1, instance: expect.any(String) });
  });

  it('tells its listeners about a submission, a landing and the ending', async () => {
    const g = gated();
    const h = await born(g.store);
    let n = 0;
    h.onChange(() => n++);
    g.hold();
    void h.submit([write(1)]);
    expect(n).toBe(1);
    await tick();
    g.landNext();
    await tick();
    expect(n).toBe(2);
    const wipe = h.clear();
    expect(n).toBe(2);
    await tick();
    g.landNext();
    await wipe;
    expect(n).toBe(3);
  });

  it('counts the groups submitted and landed; the landed count has risen when a landing is announced', async () => {
    const g = gated();
    const h = await born(g.store);
    expect([h.submitted(), h.landed()]).toEqual([1, 1]);
    g.hold();
    const seen: number[][] = [];
    h.onChange(() => seen.push([h.submitted(), h.landed()]));
    void h.submit([write(1)]);
    void h.submit([{ k: 'acked', origin: 'o', version: 1 }]);
    expect(h.submit([write(2), write(2, 'other')])).toBeNull();
    expect([h.submitted(), h.landed()]).toEqual([3, 1]);
    await tick();
    g.landNext();
    await tick();
    expect(seen).toEqual([
      [2, 1],
      [3, 1],
      [3, 1],
    ]);
  });

  it('two groups that land in one batch reach durable() one at a time, each with its landed count', async () => {
    const g = gated();
    const h = await born(g.store);
    g.hold();
    const seen: [number, number[]][] = [];
    h.onChange(() =>
      seen.push([h.landed(), h.durable().entries.map((e) => e.env.version)]),
    );
    const first = h.submit([write(1)]);
    const second = h.submit([write(2)]);
    await tick();
    g.landNext();
    await Promise.all([first, second]);
    expect(g.held()).toBe(0);
    expect(seen).toEqual([
      [1, []],
      [1, []],
      [2, [1]],
      [3, [1, 2]],
    ]);
  });
});

describe('sessionJournal: a group a clear drops', () => {
  it('is announced, with storing() lowered in the notification; a close announces nothing', async () => {
    const g = gated();
    const h = await born(g.store);
    g.hold();
    void h.submit([write(1)])?.catch(() => undefined);
    await tick();
    void h.submit([write(2)])?.catch(() => undefined);
    expect(h.storing()).toBe(2);
    const seen: number[] = [];
    h.onChange(() => seen.push(h.storing()));
    void h.clear().catch(() => undefined);
    await tick();
    expect(seen).toEqual([1]);
    h.close();
    await tick();
    expect(seen).toEqual([1]);
  });
});

type BootCall = {
  readonly op: 'get' | 'claim' | 'del';
  readonly key: string;
  answer(): void;
  refuse(): void;
  fail(): void;
};

// a store whose every call waits for the test: get, claim and del, each answered by hand
function manual(seed?: Map<string, JournalEntry>) {
  const map = seed ?? new Map<string, JournalEntry>();
  const calls: BootCall[] = [];
  const open: BootCall[] = [];
  const call = <V>(
    op: BootCall['op'],
    key: string,
    run: () => V,
    refused: V,
  ): Promise<V> =>
    new Promise<V>((resolve, reject) => {
      const c: BootCall = {
        op,
        key,
        answer: () => resolve(run()),
        refuse: () => resolve(refused),
        fail: () => reject(new Error('disk')),
      };
      calls.push(c);
      open.push(c);
    });
  const store: JournalStore = {
    get: (k) => call('get', k, () => structuredClone(map.get(k)), undefined),
    claim: (k, value, rank) =>
      call(
        'claim',
        k,
        () => {
          const cur = map.get(k);
          if (cur && cur.rank >= rank) return false;
          map.set(k, structuredClone({ value, rank }));
          return true;
        },
        false,
      ),
    del: (k) => call('del', k, () => void map.delete(k), undefined),
  };
  const next = (op: BootCall['op']): BootCall => {
    const i = open.findIndex((c) => c.op === op);
    if (i < 0) throw new Error(`no ${op} out`);
    return open.splice(i, 1)[0];
  };
  return { map, store, calls, next, out: () => open.length };
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const outcome = <T>(p: Promise<T>) => {
  const s: { state: string; value?: T; reason?: string } = {
    state: 'pending',
  };
  p.then(
    (value) => Object.assign(s, { state: 'resolved', value }),
    (e: Error) => Object.assign(s, { state: 'rejected', reason: e.message }),
  );
  return s;
};

// a stored journal another writer left behind, with an origin and one batch
async function written() {
  const g = gated();
  await born(g.store);
  return g.map;
}

describe('sessionBoot: the origin prefix', () => {
  const booted = async (store: JournalStore, prefix?: string) => {
    const boot = sessionBoot({ store, key: 'k' }, {}, prefix);
    await boot.loaded;
    const opened = boot.open();
    await opened.born;
    opened.journal.close();
    return opened.origin;
  };

  it('a minted origin starts with the prefix, and is stored with it', async () => {
    const g = gated();
    const origin = await booted(g.store, 'w1/');
    expect(origin.startsWith('w1/')).toBe(true);
    expect(origin.length).toBeGreaterThan('w1/'.length);
    expect(await booted(g.store, 'w1/')).toBe(origin);
  });

  it('two boots under one prefix mint different origins', async () => {
    const a = await booted(gated().store, 'w1/');
    const b = await booted(gated().store, 'w1/');
    expect(a).not.toBe(b);
  });

  it('a journal that holds an origin keeps it, whatever the prefix of a later boot', async () => {
    const g = gated();
    const origin = await booted(g.store);
    expect(await booted(g.store, 'w2/')).toBe(origin);
    expect(origin.startsWith('w2/')).toBe(false);
  });

  it('a memory journal mints under the prefix too', async () => {
    const boot = sessionBoot(undefined, {}, 'w1/');
    await boot.loaded;
    const opened = boot.open();
    await opened.born;
    expect(opened.origin.startsWith('w1/')).toBe(true);
    boot.end();
  });
});

describe('sessionBoot: ended at each step', () => {
  it('during the delete: no read is ever issued, and the load rejects closed', async () => {
    const m = manual();
    const boot = sessionBoot({ store: m.store, key: 'k' });
    const loaded = outcome(boot.loaded);
    await flush();
    expect(m.calls.map((c) => c.op)).toEqual(['del']);
    expect(boot.reading()).toBe(false);
    boot.end();
    m.next('del').answer();
    await flush();
    expect(m.calls.map((c) => c.op)).toEqual(['del']);
    expect(loaded).toEqual({ state: 'rejected', reason: 'closed' });
    expect(boot.instance()).toBeNull();
    expect(boot.tip()).toBeNull();
  });

  it('between the two reads: the second read is answered, nothing is claimed, and the load answers from them', async () => {
    const m = manual(await written());
    const boot = sessionBoot({ store: m.store, key: 'k' });
    const loaded = outcome(boot.loaded);
    await flush();
    m.next('del').answer();
    await flush();
    m.next('get').answer();
    await flush();
    expect(m.calls.map((c) => `${c.op} ${c.key}`)).toEqual([
      'del k',
      'get k:log',
      'get k:snap',
    ]);
    expect(boot.reading()).toBe(true);
    boot.end();
    expect(loaded.state).toBe('pending');
    m.next('get').answer();
    await flush();
    expect(loaded.state).toBe('resolved');
    expect((loaded.value as BootRead).stored?.origin).toBe('o');
    expect(boot.reading()).toBe(false);
    expect(boot.tip()).toMatchObject({ rank: 1 });
    expect(boot.instance()).toEqual(expect.any(String));
    expect(() => boot.open()).toThrow();
    await flush();
    expect(m.calls.filter((c) => c.op === 'claim')).toEqual([]);
  });

  it('right after the load: no first record and no claim; the tip and the instance stay readable', async () => {
    const m = manual();
    const boot = sessionBoot({ store: m.store, key: 'k' });
    await flush();
    m.next('del').answer();
    await flush();
    m.next('get').answer();
    await flush();
    m.next('get').answer();
    await boot.loaded;
    boot.end();
    expect(() => boot.open()).toThrow();
    await flush();
    expect(m.calls.filter((c) => c.op === 'claim')).toEqual([]);
    expect(boot.tip()).toEqual({ rank: 0, instance: '' });
    expect(boot.instance()).toEqual(expect.any(String));
  });

  it('while the first record is out: the handle is closed at once, and a late answer changes nothing', async () => {
    const m = manual();
    const boot = sessionBoot({ store: m.store, key: 'k' });
    await flush();
    m.next('del').answer();
    await flush();
    m.next('get').answer();
    await flush();
    m.next('get').answer();
    await boot.loaded;
    const opened = boot.open();
    const born = outcome(opened.born);
    expect(opened.journal.storing()).toBe(1);
    await flush();
    const claim = m.next('claim');
    boot.end();
    expect(opened.journal.storing()).toBe(0);
    expect(opened.journal.submit([write(1)])).toBeNull();
    await flush();
    expect(born).toEqual({ state: 'rejected', reason: 'closed' });
    claim.answer();
    await flush();
    expect(opened.journal.landed()).toBe(0);
    expect(boot.tip()).toEqual({ rank: 0, instance: '' });
    expect(m.calls.filter((c) => c.op === 'claim')).toHaveLength(1);
  });

  it.each([
    ['refused', 'moved'],
    ['unknown', 'storage'],
  ] as const)('a first record that is %s rejects %s', async (how, reason) => {
    const m = manual();
    const boot = sessionBoot({ store: m.store, key: 'k' });
    await flush();
    m.next('del').answer();
    await flush();
    m.next('get').answer();
    await flush();
    m.next('get').answer();
    await boot.loaded;
    const opened = boot.open();
    const born = outcome(opened.born);
    await flush();
    const claim = m.next('claim');
    if (how === 'refused') claim.refuse();
    else claim.fail();
    await flush();
    expect(born).toEqual({ state: 'rejected', reason });
  });

  it('an unreadable stored journal is told, and the boot goes on over a memory journal', async () => {
    const m = manual(new Map([['k:log', { value: { v: 99 }, rank: 1 }]]));
    const told: string[] = [];
    const boot = sessionBoot(
      { store: m.store, key: 'k' },
      { onUnreadable: (why) => told.push(why) },
    );
    await flush();
    m.next('del').answer();
    await flush();
    m.next('get').answer();
    await flush();
    m.next('get').answer();
    const read = await boot.loaded;
    expect(told).toEqual(['unreadable']);
    expect(read).toEqual({
      stored: null,
      unreadable: 'unreadable',
      memory: true,
    });
    const opened = boot.open();
    await opened.born;
    expect(opened.memory).toBe(true);
    expect(m.calls.filter((c) => c.op === 'claim')).toEqual([]);
  });
});

describe('sessionBoot: the origin a new journal is given', () => {
  const originOf = async (): Promise<string> =>
    (await openSessionJournal(undefined)).origin;

  it('without crypto.randomUUID: 32 hex characters from crypto.getRandomValues, a new one each time', async () => {
    const real = globalThis.crypto;
    vi.stubGlobal('crypto', {
      getRandomValues: <T extends ArrayBufferView>(a: T): T =>
        real.getRandomValues(a as never) as T,
    });
    try {
      const [a, b] = [await originOf(), await originOf()];
      expect({
        a: /^[0-9a-f]{32}$/.test(a),
        b: /^[0-9a-f]{32}$/.test(b),
        differ: a !== b,
      }).toEqual({ a: true, b: true, differ: true });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(globalThis.crypto).toBe(real);
  });

  it('without crypto at all: still an origin', async () => {
    const real = globalThis.crypto;
    vi.stubGlobal('crypto', undefined);
    try {
      expect((await originOf()).length).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(globalThis.crypto).toBe(real);
  });
});
