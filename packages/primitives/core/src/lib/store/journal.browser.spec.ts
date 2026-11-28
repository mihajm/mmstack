import { clear, createStore, del, get, update } from 'idb-keyval';
import {
  createJournal,
  journalStore,
  storeJournalPort,
  type JournalOptions,
} from './journal';

type List = readonly number[];
const isNum = (v: unknown): v is number => typeof v === 'number';
const OPTS: JournalOptions<number, List> = {
  fold: (s, r) => [...s, r],
  initial: [],
  isRecord: isNum,
  isState: (v): v is List => Array.isArray(v) && v.every(isNum),
};

const KEY = 'browser-journal';
const raw = createStore('mm-journal-browser', 'keyval');
const idb = () =>
  journalStore({
    get: (k) => get(k, raw),
    update: (k, u) => update(k, u, raw),
    del: (k) => del(k, raw),
  });

const journal = () => createJournal(storeJournalPort(idb(), KEY), OPTS);

describe('journal on a real IndexedDB', () => {
  beforeEach(() => clear(raw));
  afterEach(() => clear(raw));

  it('records, compacts, records again, and a fresh journal loads the fold', async () => {
    const j = journal();
    expect((await j.load()).state).toEqual([]);
    await j.record(1);
    await j.record([2, 3]);
    await j.record(4);
    await j.compact();
    await j.record(5);
    expect(j.durable()).toEqual([1, 2, 3, 4, 5]);

    const fresh = await journal().load();
    expect(fresh.state).toEqual([1, 2, 3, 4, 5]);
    expect(fresh.tip).toEqual(j.tip());
  });

  it('two journals over the same keys race appends: exactly one goes on, the other ends moved, and a fresh load holds one chain', async () => {
    const a = journal();
    const b = journal();
    await Promise.all([a.load(), b.load()]);
    const results = await Promise.allSettled([a.record(1), b.record(2)]);
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    expect(ok).toBe(1);
    const lost = results.find((r) => r.status === 'rejected') as
      | PromiseRejectedResult
      | undefined;
    expect((lost?.reason as Error | undefined)?.message).toBe('moved');
    const winner = results[0].status === 'fulfilled' ? a : b;
    await winner.record(3);
    const fresh = await journal().load();
    expect(fresh.state).toEqual(
      results[0].status === 'fulfilled' ? [1, 3] : [2, 3],
    );
    expect(fresh.tip).toEqual(winner.tip());
  });

  it('IndexedDB keeps its own copy: record objects, the loaded state and the tip changed by the caller change nothing stored', async () => {
    type O = { n: number };
    const isO = (v: unknown): v is O =>
      typeof v === 'object' && v !== null && typeof (v as O).n === 'number';
    const opts: JournalOptions<O, readonly O[]> = {
      fold: (s, r) => [...s, r],
      initial: [],
      isRecord: isO,
      isState: (v): v is readonly O[] => Array.isArray(v) && v.every(isO),
    };
    const objJournal = () => createJournal(storeJournalPort(idb(), KEY), opts);
    const j = objJournal();
    const l = await j.load();
    const a = { n: 1 };
    await j.record(a);
    a.n = 99;
    (l.state as O[]).push({ n: 98 });
    await j.compact();
    const b = { n: 2 };
    const p = j.record(b);
    b.n = 97;
    await p;
    (j.tip() as { rank: number }).rank = 40;
    expect(j.durable()).toEqual([{ n: 1 }, { n: 2 }]);
    expect((await objJournal().load()).state).toEqual([{ n: 1 }, { n: 2 }]);
    await j.record({ n: 3 });
    expect(j.tip()?.rank).toBe(3);
    expect((await objJournal().load()).state).toEqual([
      { n: 1 },
      { n: 2 },
      { n: 3 },
    ]);
  });

  it("record(); close() in one turn: the record rejects 'closed', and a fresh journal over the same store loads it", async () => {
    const j = journal();
    await j.load();
    await j.record(1);
    const last = j.record([2, 3]).catch((e: Error) => e.message);
    j.close();
    expect(await last).toBe('closed');
    const fresh = await journal().load();
    expect(fresh.state).toEqual([1, 2, 3]);
    expect(fresh.tip).toEqual({ rank: 2, instance: j.instance() });
  });

  it('a claim refused and a claim stored are told apart', async () => {
    const s = idb();
    expect(await s.claim('k', 'first', 2)).toBe(true);
    expect(await s.claim('k', 'lower', 1)).toBe(false);
    expect(await s.claim('k', 'equal', 2)).toBe(false);
    expect(await s.get('k')).toEqual({ value: 'first', rank: 2 });
    expect(await s.claim('k', 'higher', 3)).toBe(true);
    expect(await s.get('k')).toEqual({ value: 'higher', rank: 3 });
  });
});
