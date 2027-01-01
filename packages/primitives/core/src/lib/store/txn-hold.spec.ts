import { describe, expect, it } from 'vitest';
import { opaque } from './opaque';
import { type Publishing, TxnHold } from './txn-hold';
import { GAP, work } from './txn-hold-tree';

// What `txn-hold.model.ts` leaves out: arrays in rows and at the root, references, cost, what is kept,
// and values that are no plain data. A view here is a number: what was seen up to then.

type Row = Record<string, unknown>;
type Doc = Record<string, unknown>;

const frozen = <T>(v: T): T => {
  if (Array.isArray(v) || Object.getPrototypeOf(v ?? 0) === Object.prototype) {
    Object.freeze(v);
    Object.values(v as object).forEach(frozen);
  }
  return v;
};
const byId = (v: unknown): unknown => (v as Row)['id'];

const setup = (
  start: unknown,
  keyed: readonly string[] = ['rows'],
  identity = (path: string) => (keyed.includes(path) ? byId : undefined),
) => {
  const sent: Publishing<number>[] = [];
  let now = 0;
  const hold = new TxnHold<number>(frozen(start), {
    views: {
      limit: Math.min,
      joined: Math.min,
      made: (view) => view,
    },
    identityAt: (path) => identity(path.join('.')),
    publish: (p) => {
      sent.push(p);
      return frozen(p.base);
    },
  });
  const write = (
    txn: string | null,
    to: (doc: never) => unknown,
    ...path: (string | number)[]
  ): number => {
    hold.settle();
    const doc = frozen(to(hold.shown() as never));
    return hold.write({ txn, doc, path, view: ++now });
  };
  const peer = (to: (doc: never) => unknown): void => {
    hold.settle();
    hold.rebase(frozen(to(hold.settled() as never)), now++);
  };
  const end = (txn: string): void => {
    hold.endWell(txn);
    hold.settle();
  };
  return { hold, sent, write, peer, end };
};
const at = (i: number, to: (row: Row) => Row) => (rows: readonly Row[]) =>
  rows.map((r, j) => (i === j ? to(r) : r));
const inRows =
  (to: (rows: readonly Row[]) => readonly unknown[]) =>
  (doc: Doc): Doc => ({ ...doc, rows: to(doc['rows'] as Row[]) });

describe('an array inside a row', () => {
  const start = {
    rows: [
      {
        id: 1,
        items: [
          { id: 'a', n: 1 },
          { id: 'b', n: 2 },
        ],
      },
      { id: 2, items: [] },
    ],
  };
  const items = (to: (items: readonly Row[]) => readonly Row[]) =>
    inRows(at(0, (r) => ({ ...r, items: to(r['items'] as Row[]) })));

  for (const keyed of [['rows', 'rows.*.items'], ['rows'], []])
    it(`keeps a held edit on its row, with keys at ${keyed.join() || 'none'}`, () => {
      const { hold, write, peer, end } = setup(start, keyed);
      write(
        't',
        items(at(1, (r) => ({ ...r, n: 9 }))),
        'rows',
        0,
        'items',
        1,
        'n',
      );
      peer(items((list) => [{ id: 'new', n: 0 }, ...list]));
      peer(inRows((rows) => [{ id: 0, items: [] }, ...rows]));
      const now = {
        rows: [
          { id: 0, items: [] },
          {
            id: 1,
            items: [
              { id: 'new', n: 0 },
              { id: 'a', n: 1 },
              { id: 'b', n: 9 },
            ],
          },
          { id: 2, items: [] },
        ],
      };
      expect(hold.shown()).toEqual(now);
      end('t');
      expect(hold.settled()).toEqual(now);
      expect(hold.takeLost()).toEqual([]);
    });

  it('puts a row in, moves one and takes one out', () => {
    const { hold, write, peer, end } = setup(start, ['rows', 'rows.*.items']);
    write(
      't',
      items(([a, b]) => [b, a, { id: 'c', n: 3 }]),
      'rows',
      0,
      'items',
    );
    write(
      't',
      items((list) => list.filter((r) => r['id'] !== 'a')),
      'rows',
      0,
      'items',
    );
    peer(items((list) => [...list, { id: 'd', n: 4 }]));
    end('t');
    const [row] = (hold.settled() as { rows: Row[] }).rows;
    expect((row['items'] as Row[]).map(byId)).toEqual(['b', 'd', 'c']);
  });
});

describe('an array as the root', () => {
  for (const keyed of [[''], []])
    it(`holds an edit, a row put in and one taken out, ${keyed.length ? 'a' : 'no'} key`, () => {
      const start = [
        { id: 1, t: 'x' },
        { id: 2, t: 'y' },
        { id: 3, t: 'z' },
      ];
      const { hold, write, peer, end } = setup(start, keyed);
      write(
        't',
        at(1, (r) => ({ ...r, t: 'held' })),
        1,
        't',
      );
      write('t', (rows: Row[]) => [...rows.slice(1), { id: 4, t: 'in' }]);
      peer((rows: Row[]) => [{ id: 0, t: 'peer' }, ...rows]);
      const now = [
        { id: 0, t: 'peer' },
        { id: 2, t: 'held' },
        { id: 3, t: 'z' },
        { id: 4, t: 'in' },
      ];
      expect(hold.shown()).toEqual(now);
      expect(hold.settled()).toHaveLength(4);
      end('t');
      expect(hold.settled()).toEqual(now);
    });
});

describe('a row that gets another key', () => {
  const start = {
    rows: [
      { id: 1, n: 1 },
      { id: 2, n: 2 },
      { id: 3, n: 3 },
    ],
  };
  const cell = (i: number, field: string, v: unknown) =>
    [inRows(at(i, (r) => ({ ...r, [field]: v }))), 'rows', i, field] as const;
  const cellWhole = (i: number, row: Row) =>
    [inRows(at(i, () => row)), 'rows'] as const;

  it('waits with what is written in the list after it, and is told by both keys', () => {
    const { hold, sent, write } = setup(start);
    write('t', ...cell(0, 'n', 10));
    const key = write(null, ...cell(0, 'id', 9));
    const other = write(null, ...cell(2, 'n', 30));
    hold.settle();
    expect(sent).toEqual([]);
    expect(hold.shown()).toEqual({
      rows: [
        { id: 9, n: 10 },
        { id: 2, n: 2 },
        { id: 3, n: 30 },
      ],
    });
    hold.abort('t');
    hold.settle();
    expect(hold.shown()).toEqual(start);
    expect(hold.takeLost()).toEqual([
      { txn: null, write: key, path: ['rows', { key: 1 }], why: 'dropped' },
      { txn: null, write: key, path: ['rows', { key: 9 }], why: 'dropped' },
      {
        txn: null,
        write: other,
        path: ['rows', { key: 3 }, 'n'],
        why: 'dropped',
      },
    ]);
  });
  it('takes no row out that another one put in under its old key, when it gets that key back', () => {
    const put = { id: 1, n: 7 };
    const again = { id: 1, n: 1, m: 'x' };
    for (const by of ['one', null])
      for (const how of ['end', 'abort'] as const) {
        const { hold, sent, write, end } = setup(start);
        write('two', ...cellWhole(0, { ...again, id: 5 }));
        write(
          by,
          inRows((rows) => [put, ...rows]),
          'rows',
        );
        const { rows: shown } = hold.shown() as { rows: Row[] };
        const five = shown.findIndex((r) => r['id'] === 5);
        write('two', ...cell(five, 'id', 1));
        if (how === 'end') end('one');
        else hold.abort('one');
        end('two');
        const { rows } = hold.settled() as { rows: Row[] };
        const isKept = by === null || how === 'end';
        expect(rows.filter((r) => r['n'] === 7)).toEqual(isKept ? [put] : []);
        // the key given back needs the row put in there, and falls with it
        const key = isKept ? 1 : 5;
        expect(rows.filter((r) => r['m'] === 'x')).toEqual([
          { ...again, id: key },
        ]);
        expect(rows).toHaveLength(isKept ? 4 : 3);
        expect(sent.at(-1)?.base).toEqual(hold.settled());
        expect(hold.takeLost().map((l) => l.why)).toEqual(
          isKept ? [] : ['dropped', 'dropped'],
        );
      }
  });

  it('is sent as one change, and what a peer wrote in the row shows in it', () => {
    const { hold, sent, write, peer, end } = setup(start);
    write('t', ...cell(0, 'id', 9));
    peer(cell(0, 'n', 11)[0]);
    const renamed = {
      rows: [
        { id: 9, n: 11 },
        { id: 2, n: 2 },
        { id: 3, n: 3 },
      ],
    };
    expect(hold.shown()).toEqual(renamed);
    end('t');
    expect(sent.map((p) => p.base)).toEqual([renamed]);
    expect(hold.takeLost()).toEqual([]);
  });
  it('is told by a key that lies deeper in the row, and by the key of its own array', () => {
    const keyOf: Record<string, (v: unknown) => unknown> = {
      rows: byId,
      'rows.*.items': (v) => (v as { m: { k: unknown } }).m.k,
    };
    const doc = {
      rows: [{ id: 1, items: [{ m: { k: 'a' }, n: 1, id: 7 }] }],
    };
    const items = (v: unknown) => inRows(at(0, (r) => ({ ...r, items: v })));
    const { hold, sent, write, end } = setup(doc, [], (path) => keyOf[path]);
    write(
      't',
      items([{ m: { k: 'a' }, n: 2, id: 7 }]),
      ...['rows', 0, 'items', 0, 'n'],
    );
    write(
      null,
      items([{ m: { k: 'b' }, n: 2, id: 7 }]),
      ...['rows', 0, 'items', 0, 'm', 'k'],
    );
    write(
      'u',
      items([
        { m: { k: 'b' }, n: 2, id: 7 },
        { m: { k: 'a' }, id: 7 },
      ]),
      ...['rows', 0, 'items'],
    );
    expect(sent).toEqual([]);
    end('t');
    end('u');
    expect(hold.settled()).toEqual({
      rows: [
        {
          id: 1,
          items: [
            { m: { k: 'b' }, n: 2, id: 7 },
            { m: { k: 'a' }, id: 7 },
          ],
        },
      ],
    });
    expect(hold.takeLost()).toEqual([]);
  });
});

describe('references', () => {
  const start = {
    a: { b: { c: 1 }, d: { e: 1 } },
    rows: [
      { id: 1, in: { x: 1 } },
      { id: 2, in: { x: 2 } },
    ],
    other: { deep: [1, 2] },
  };
  type Start = typeof start;
  const set = (b: unknown) => (doc: Doc) => ({
    ...doc,
    a: { ...(doc['a'] as object), b },
  });

  it('shares with the settled document what nothing held touches', () => {
    const { hold, write, peer } = setup(start);
    write('t', set({ c: 2 }), 'a', 'b');
    write('t', inRows(at(1, (r) => ({ ...r, t: 1 }))), 'rows', 1, 't');
    peer((doc: Doc) => ({ ...doc, n: 1 }));
    const [shown, settled] = [hold.shown() as Start, hold.settled() as Start];
    expect(shown.other).toBe(settled.other);
    expect(shown.a.d).toBe(settled.a.d);
    expect(shown.rows[0]).toBe(settled.rows[0]);
    expect(shown.rows[1].in).toBe(settled.rows[1].in);
    expect(settled.a).toBe(start.a);
  });
  it('is the settled document itself with nothing held', () => {
    const { hold, write, end } = setup(start);
    expect(hold.shown()).toBe(start);
    write('t', set({ c: 2 }), 'a', 'b');
    hold.abort('t');
    expect(hold.shown()).toBe(start);
    write('t', set({ c: 3 }), 'a', 'b');
    end('t');
    expect(hold.shown()).toBe(hold.settled());
  });
  it('shows the object it showed where a change brings nothing new', () => {
    const { hold, write, peer } = setup(start);
    write('t', set({ c: 2 }), 'a', 'b');
    write(
      't',
      inRows((rows) => [...rows, { id: 3 }]),
      'rows',
    );
    write('t', inRows(at(0, (r) => ({ ...r, t: 1 }))), 'rows', 0, 't');
    const was = hold.shown() as Start;
    peer((doc: Doc) => ({ ...doc }));
    expect(hold.shown()).toBe(was);
    peer((doc: Doc) => ({ ...doc, n: 1 }));
    expect((hold.shown() as Start).rows).toBe(was.rows);
    expect((hold.shown() as Start).a).toBe(was.a);
  });
});

describe('cost, in steps', () => {
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: i, t: `t${i}`, u: i % 7 }));
  const steps = (fn: () => void): number => {
    const from = work.steps;
    fn();
    return work.steps - from;
  };

  for (const keyed of [['rows'], []])
    it(`10,000 rows and 50 held edits, keys at ${keyed.join() || 'none'}`, () => {
      const { hold, write, peer, end } = setup(
        { rows: rows(10_000), x: 0 },
        keyed,
      );
      for (let i = 0; i < 50; i++)
        write(
          't',
          inRows(at(i * 199, (r) => ({ ...r, t: 'held' }))),
          'rows',
          i * 199,
          't',
        );
      expect(steps(() => peer((d: Doc) => ({ ...d, x: 1 })))).toBeLessThan(
        60_000,
      );
      const edit = inRows(at(5, (r) => ({ ...r, u: 'peer' })));
      expect(steps(() => peer(edit))).toBeLessThan(200_000);
      const first = inRows((list) => [{ id: -1 }, ...list]);
      expect(steps(() => peer(first))).toBeLessThan(300_000);
      expect(steps(() => end('t'))).toBeLessThan(400_000);
      expect(hold.settled()).toEqual(hold.shown());
      expect(
        (hold.settled() as { rows: Row[] }).rows.filter(
          (r) => r['t'] === 'held',
        ),
      ).toHaveLength(50);
    });

  it('1,000 held edits in one transaction, in one write and one by one', () => {
    const edited = inRows((list) => list.map((r) => ({ ...r, t: 'held' })));
    const one = setup({ rows: rows(1000) });
    expect(steps(() => one.write('t', edited))).toBeLessThan(60_000);
    expect(steps(() => one.peer((d: Doc) => ({ ...d, x: 1 })))).toBeLessThan(
      60_000,
    );
    expect(steps(() => one.peer(inRows(() => [])))).toBeLessThan(60_000);
    expect(
      steps(() => one.write('u', (d: Doc) => ({ ...d, y: 1 }), 'y')),
    ).toBeLessThan(60_000);
    expect(steps(() => one.end('t'))).toBeLessThan(200_000);
    expect((one.hold.settled() as { rows: Row[] }).rows).toHaveLength(1000);

    const many = setup({ fields: {} });
    const set = (i: number) => () =>
      many.write(
        't',
        (d: { fields: Doc }) => ({ fields: { ...d.fields, [`k${i}`]: i } }),
        'fields',
        `k${i}`,
      );
    for (let i = 0; i < 999; i++) set(i)();
    expect(steps(set(999))).toBeLessThan(50);
    expect(steps(() => many.end('t'))).toBeLessThan(60_000);
  });
  it('a record of 10,000 keys', () => {
    const fields = Object.fromEntries(rows(10_000).map((r) => [r.t, r]));
    const { write, peer, end } = setup({ fields, x: 0 });
    const set = (k: string, v: unknown) => (d: Doc) => ({
      ...d,
      fields: { ...(d['fields'] as Doc), [k]: v },
    });
    for (let i = 0; i < 50; i++) write('t', set(`t${i}`, i), 'fields', `t${i}`);
    expect(steps(() => peer((d: Doc) => ({ ...d, x: 1 })))).toBeLessThan(
      40_000,
    );
    expect(
      steps(() => write(null, set('t99', 1), 'fields', 't99')),
    ).toBeLessThan(80_000);
    expect(steps(() => end('t'))).toBeLessThan(80_000);
  });
  it('1,000 rows put in between 10,000, and all turned around', () => {
    const { hold, write, peer } = setup({ rows: rows(10_000) });
    const put = inRows((list) =>
      list.flatMap((r, i) => (i % 10 ? [r] : [r, { id: `n${i}` }])),
    );
    expect(steps(() => write('t', put))).toBeLessThan(150_000);
    expect(steps(() => peer((d: Doc) => ({ ...d, x: 1 })))).toBeLessThan(
      150_000,
    );
    expect(
      steps(() =>
        write(
          't',
          inRows((l) => [...l].reverse()),
        ),
      ),
    ).toBeLessThan(400_000);
    expect((hold.shown() as { rows: Row[] }).rows).toHaveLength(11_000);
  });
  it('1,000 rows that all get another key, over an edit of another transaction', () => {
    const start = {
      rows: Array.from({ length: 1_000 }, (_, id) => ({ id, n: id })),
    };
    const { hold, write, end } = setup(start);
    write('t', inRows(at(0, (r) => ({ ...r, n: 5 }))), 'rows', 0, 'n');
    const all = inRows((rows) =>
      rows.map((r) => ({ ...r, id: (r['id'] as number) + 2_000 })),
    );
    const one = (i: number) => inRows(at(i, (r) => ({ ...r, id: -i })));
    work.steps = 0;
    for (let i = 1; i < 200; i++) write('u', one(i), 'rows', i, 'id');
    expect(work.steps / 200).toBeLessThan(20_000);
    work.steps = 0;
    write('u', all, 'rows');
    expect(work.steps).toBeLessThan(200_000);
    work.steps = 0;
    end('t');
    end('u');
    expect(work.steps).toBeLessThan(400_000);
    expect(hold.isEmpty()).toBe(true);
  });
  it('rows with no key are compared one with another only in small gaps', () => {
    const n = 4 * Math.ceil(Math.sqrt(GAP));
    const list = (k: string) => Array.from({ length: n }, (_, i) => ({ k, i }));
    const { write } = setup({ rows: list('a') }, []);
    const all = inRows(() => [...list('b'), { k: 'c', i: 1 }]);
    expect(steps(() => write('t', all))).toBeLessThan(40 * n);
  });
});

describe('what is kept', () => {
  const sizes = (hold: TxnHold<number>) => {
    const of = hold as unknown as Record<
      string,
      { size?: number; length?: number }
    >;
    const follower = of['follower'] as unknown as {
      away: Map<string, unknown>;
    };
    return [
      ...[
        'held',
        'loose',
        'waiting',
        'renames',
        'counts',
        'drafts',
        'open',
      ].map((k) => of[k].size),
      ...['owed', 'later', 'lost'].map((k) => of[k].length),
      follower.away.size,
      [...(of['spots'] as unknown as { within(): Iterable<unknown> }).within()]
        .length,
    ];
  };
  for (const how of ['end', 'abort', 'destroy'] as const)
    it(`is nothing once nothing is held, after ${how}`, () => {
      const start = { rows: [{ t: 1 }, { t: 2 }, { t: 3 }], a: { b: 1 } };
      const { hold, write, peer, end } = setup(start, []);
      write('t', inRows(at(1, (r) => ({ ...r, t: 5 }))), 'rows', 1, 't');
      write('u', (d: Doc) => ({ ...d, n: { m: 1 } }), 'n');
      write(null, (d: Doc) => ({ ...d, n: { m: 1, k: 2 } }), 'n', 'k');
      peer(inRows((rows) => rows.slice(2)));
      expect(sizes(hold).some((n) => n !== 0)).toBe(true);
      if (how === 'destroy') hold.destroy();
      else
        for (const t of ['t', 'u'])
          if (how === 'end') end(t);
          else hold.abort(t);
      hold.takeLost();
      expect(sizes(hold)).toEqual(sizes(hold).map(() => 0));
      expect([hold.holding(), hold.behind()]).toEqual([false, false]);
    });
});

describe('values', () => {
  class Money {
    constructor(readonly n: number) {}
  }
  it('takes what is no plain data as one value', () => {
    const leaves = {
      date: new Date(0),
      money: new Money(1),
      fn: () => 1,
      box: opaque({ in: { x: 1 } }),
      list: opaque([1, 2]) as unknown,
    };
    const { hold, write, end } = setup({ v: leaves });
    const next: Doc = {
      ...leaves,
      date: new Date(1),
      list: opaque([1, 3]),
      money: new Money(1),
      box: opaque({ in: 2 }),
    };
    write('t', () => ({ v: next }));
    expect(hold.shown()).toEqual({ v: next });
    write(null, (d: { v: Doc }) => ({ v: { ...d.v, z: 1 } }), 'v', 'z');
    const shown = (hold.shown() as { v: Doc }).v;
    for (const k of Object.keys(next)) expect(shown[k]).toBe(next[k]);
    expect((hold.settled() as { v: Doc }).v['date']).toBe(leaves.date);
    end('t');
    expect((hold.settled() as { v: Doc }).v['money']).toBe(next['money']);
    expect((hold.settled() as { v: Doc }).v['list']).toBe(next['list']);
  });
  it('keeps undefined apart from a field that is not there', () => {
    const { hold, write, end } = setup({ a: { x: 1 } });
    write('t', () => ({ a: { x: undefined, y: undefined } }));
    end('t');
    const { a } = hold.settled() as { a: Doc };
    expect(Object.keys(a)).toEqual(['x', 'y']);
    write('t', () => ({ a: { y: undefined } }), 'a', 'x');
    end('t');
    expect(Object.keys((hold.settled() as { a: Doc }).a)).toEqual(['y']);
  });
  it('writes `__proto__` as a field like any other', () => {
    const proto = (v: unknown): Doc =>
      Object.defineProperty({ k: 1 }, '__proto__', {
        value: v,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    const { hold, write, peer, end } = setup({ a: { k: 1 } });
    write('t', () => ({ a: proto({ x: 2 }) }), 'a', '__proto__');
    peer((d: Doc) => ({ ...d, n: 1 }));
    end('t');
    const { a } = hold.settled() as { a: Doc };
    expect(Object.getPrototypeOf(a)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(a, '__proto__')?.value).toEqual({
      x: 2,
    });
  });
});

describe('what is told, and what an author had seen', () => {
  const start = {
    a: { b: 1 },
    rows: [
      { id: 1, t: 1 },
      { id: 2, t: 2 },
    ],
  };

  it('names a place by its keys, and says why', () => {
    const { hold, write, peer, end } = setup(start);
    const first = write(
      't',
      (d: Doc) => ({ ...d, a: { b: 1, n: { m: 1 } } }),
      'a',
      'n',
    );
    const second = write(
      null,
      (d: Doc) => ({ ...d, a: { b: 1, n: { m: 2 } } }),
      'a',
      'n',
      'm',
    );
    expect(hold.takeLost()).toEqual([]);
    hold.abort('t');
    expect(hold.takeLost()).toEqual([
      { txn: null, write: second, path: ['a', 'n', 'm'], why: 'dropped' },
    ]);
    const third = write('u', (d: Doc) => ({ ...d, a: { b: 3 } }), 'a', 'b');
    peer((d: Doc) => ({ ...d, a: 0 }));
    end('u');
    expect(hold.takeLost()).toEqual([
      { txn: 'u', write: third, path: ['a', 'b'], why: 'gone' },
    ]);
    expect([first, second, third]).toEqual([1, 2, 3]);
  });
  it('does not tell a value as lost where its transaction has put another one there since', () => {
    const { hold, write, peer, end } = setup({ x: 0 });
    write('t', () => ({ x: { n: 1 } }), 'x');
    write('t', () => ({ x: { n: { q: 1 } } }), 'x', 'n');
    peer(() => ({ x: { n: { m: 0 } } }));
    write('u', () => ({ x: { n: { q: 1, m: 3 } } }), 'x', 'n', 'm');
    end('u');
    end('t');
    expect(hold.settled()).toEqual({ x: { n: { q: 1, m: 3 } } });
    expect(hold.takeLost()).toEqual([]);
  });
  it('tells a row by its key', () => {
    const { hold, write } = setup(start);
    write(
      't',
      inRows((rows) => [...rows, { id: 3 }]),
      'rows',
    );
    write(null, inRows(at(2, (r) => ({ ...r, t: 3 }))), 'rows', 2, 't');
    hold.abort('t');
    expect(hold.takeLost()[0].path).toEqual(['rows', { key: 3 }, 't']);
  });
  it('tells a row in a row by both keys', () => {
    const items = (v: unknown) => inRows(at(0, (r) => ({ ...r, items: v })));
    const { hold, write, peer, end } = setup(
      { rows: [{ id: 1, items: [{ id: 'a', n: 1 }] }] },
      ['rows', 'rows.*.items'],
    );
    write('t', items([{ id: 'a', n: 2 }]), 'rows', 0, 'items', 0, 'n');
    peer(items(0));
    end('t');
    expect(hold.takeLost()[0].path).toEqual([
      'rows',
      { key: 1 },
      'items',
      { key: 'a' },
      'n',
    ]);
  });
  it('limits a view to before the write of a peer that was hidden', () => {
    const { hold, sent, write, peer, end } = setup(start);
    write('t', (d: Doc) => ({ ...d, a: { b: 2 } }), 'a', 'b');
    peer((d: Doc) => ({ ...d, a: { b: 7 } }));
    const hidden = hold.hidden();
    expect([hidden.at(['a']), hidden.at(['a', 'b']), hidden.at(['x'])]).toEqual(
      [1, 1, undefined],
    );
    write('t', (d: Doc) => ({ ...d, a: { b: 3 } }), 'a', 'b');
    // what the first one hid is hidden under the one that took its place
    expect(hold.hidden().at(['a', 'b'])).toBe(1);
    end('t');
    expect(sent[0].viewAt(['a', 'b'])).toBe(1);
    write('u', (d: Doc) => ({ ...d, x: 1 }), 'x');
    const doc = { ...(hold.shown() as Doc), a: { b: 4 } };
    hold.write({ txn: 'u', doc, path: ['a', 'b'], view: 9, hidden });
    end('u');
    expect(sent[1].viewAt(['a', 'b'])).toBe(1);
    expect(sent[1].viewAt(['x'])).toBeGreaterThan(1);
  });
});
