import { describe, expect, it } from 'vitest';
import {
  type ArrayPolicy,
  type ArraySibling,
  type ArrayStamps,
  type ArrayView,
  commitArray,
  faultOf,
  foldArrays,
  meet,
  type Met,
  metIn,
  nameOf,
  readStamps,
  stampArray,
  viewArray,
  type WriteDot,
  writeStamps,
} from './array-stamps';
import {
  keyedArray,
  OP_PROTO_VERSION,
  type OpEnvelope,
  positional,
  validateEnvelope,
  wireValueViolation,
} from './op-sync';
import { opaque } from './opaque';

type Rows = readonly unknown[];
const ctx = { path: ['list'] };
const idOf = (row: unknown): unknown => (row as { id?: unknown }).id;
const POSITION: ArrayPolicy = { merge: (a, m, t) => positional(a, m, t, ctx) };
const BY_ID: ArrayPolicy = {
  identity: idOf,
  merge: (a, m, t) => keyedArray(idOf)(a, m, t, ctx),
};
const POLICIES = [
  ['position', POSITION],
  ['key', BY_ID],
] as const;

const dot = (origin: string, p: number, epoch = 0): WriteDot => ({
  origin,
  hlc: { p, l: 0 },
  epoch,
});
const json = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** The same data as another realm makes it, which is what a structured clone can hand back. */
const otherRealm = Object.create(null) as object;
const foreign = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map(foreign) as T;
  if (typeof value !== 'object' || value === null) return value;
  const copy = Object.create(otherRealm) as Record<string, unknown>;
  for (const [k, v] of Object.entries(value)) copy[k] = foreign(v);
  return copy as T;
};
const start = (rows: Rows): ArrayView =>
  viewArray(rows, { value: rows }, [], new Map());

/** One write as it arrives at a peer. */
const send = (
  view: ArrayView,
  value: Rows,
  own: WriteDot,
  policy: ArrayPolicy,
): ArraySibling => {
  const marks = stampArray(view, value, own, policy);
  return json({ ...own, value, st: writeStamps({ value, marks }, own) });
};
const shownBy = (
  siblings: readonly ArraySibling[],
  policy: ArrayPolicy,
): ArrayView => {
  const { value, marks } = foldArrays(siblings, policy);
  const writes = siblings.map((s) => ({ ...s, kind: 'set' }) as const);
  return viewArray(value, { value, marks }, [], metIn(writes, policy));
};
const setIn = (rows: Rows, i: number, fields: object): Rows =>
  rows.map((row, j) => (j === i ? { ...(row as object), ...fields } : row));
const many = (n: number): Rows =>
  Array.from({ length: n }, (_, id) => ({ id, a: 0, b: { x: 0 } }));

describe('the stamps of an array', () => {
  it('says in a frame who put what where', () => {
    const rows = [{ id: 1, title: '', done: false }];
    const first = send(
      start(rows),
      setIn(rows, 0, { title: 'milk' }),
      dot('tab-a', 5),
      POSITION,
    );
    const view = shownBy([first], POSITION);
    const met: Met = new Map(view.marks.seen);
    meet(met, 'tab-b', { p: 4, l: 2 });
    const second = send(
      { value: view.value, marks: { ...view.marks, seen: met } },
      setIn(view.value as Rows, 0, { done: true }),
      dot('tab-c', 6),
      POSITION,
    );
    expect(second.st).toEqual({
      base: nameOf(rows),
      origins: ['tab-a', 'tab-b'],
      dots: [[0, 5, 0]],
      places: [[[0, 'done']], [[0, 'title']]],
      seen: [[1, 4, 2]],
    });
  });

  it('are read and written back as they came', () => {
    const st: ArrayStamps = {
      base: 'x.y',
      origins: ['a', 'b', 'c'],
      dots: [
        [0, 3, 1],
        [1, 2, 0, 1],
      ],
      places: [[[1, 'n']], [[0, 'p', 'q']], [[2]]],
      seen: [[2, 9, 0, 1]],
    };
    const own = dot('me', 10, 1);
    const value = [{ p: { q: 1 } }, { n: 1 }, 5];
    const marks = readStamps(st, own);
    // the order of the first place decides the order of the writes
    expect(writeStamps({ value, marks }, own)).toEqual(st);
  });

  it('keep what was met through a delete, and say nothing where nothing was', () => {
    const value = undefined;
    const met: Met = new Map([['a', { p: 1, l: 2 }]]);
    const gone = viewArray(value, { value }, [], met);
    expect(writeStamps(gone, dot('me', 5))).toEqual({
      origins: ['a'],
      seen: [[0, 1, 2]],
    });
    const none = viewArray(value, { value }, [], new Map());
    expect(writeStamps(none, dot('me', 5))).toBeUndefined();
  });

  it.each(POLICIES)('fold two edits of one row by %s', (_, policy) => {
    const rows = many(2);
    const a = send(start(rows), setIn(rows, 0, { a: 1 }), dot('a', 1), policy);
    const b = send(
      start(rows),
      setIn(rows, 0, { b: { x: 2 } }),
      dot('b', 2),
      policy,
    );
    expect(foldArrays([b, a], policy).value).toEqual([
      { id: 0, a: 1, b: { x: 2 } },
      rows[1],
    ]);
  });

  it.each(POLICIES)(
    'an index write is in what the next author is shown, by %s',
    (_, policy) => {
      const rows = many(2);
      const value = setIn(rows, 1, { a: 7 });
      const laid = [{ place: [1, 'a'], dot: dot('x', 3, 2) }];
      const met: Met = new Map([['x', { p: 3, l: 0 }]]);
      const view = viewArray(value, { value: rows }, laid, met);
      expect(view.marks.base).toBe(nameOf(rows));
      const next = send(view, setIn(value, 0, { a: 1 }), dot('me', 4), policy);
      // it is in an array of epoch 0 now
      expect(next.st).toMatchObject({
        origins: ['x'],
        dots: [[0, 3, 0]],
        places: [[[0, 'a']], [[1, 'a']]],
      });
    },
  );

  it('leaves the marks of a fold alone when an index write is laid over it', () => {
    const rows = many(1);
    const { value, marks } = foldArrays(
      [send(start(rows), setIn(rows, 0, { a: 1 }), dot('a', 1), POSITION)],
      POSITION,
    );
    const before = writeStamps({ value, marks }, dot('me', 9));
    viewArray(
      value,
      { value, marks },
      [{ place: [0, 'a'], dot: dot('x', 3) }],
      new Map(),
    );
    expect(writeStamps({ value, marks }, dot('me', 9))).toEqual(before);
  });
});

describe('the commit of a fork', () => {
  const rows = many(2);
  const from = start(rows);
  const a = send(from, setIn(rows, 0, { a: 1 }), dot('a', 1), BY_ID);
  const now = shownBy([a], BY_ID);

  it('brings what it changed into the array as it is by now', () => {
    const out = commitArray(
      from,
      setIn(rows, 1, { a: 2 }),
      now,
      dot('me', 5),
      BY_ID,
    );
    expect(out?.value).toEqual([
      { id: 0, a: 1, b: { x: 0 } },
      { id: 1, a: 2, b: { x: 0 } },
    ]);
  });
  it('writes nothing when all of it is there by now', () => {
    const value = setIn(rows, 0, { a: 1 });
    const own = dot('me', 5);
    expect(commitArray(from, value, now, own, BY_ID)).toBeUndefined();
    expect(commitArray(from, rows, now, own, BY_ID)).toBeUndefined();
    const gone = viewArray(undefined, { value: undefined }, [], new Map());
    expect(commitArray(from, undefined, gone, own, BY_ID)).toBeUndefined();
  });
  it('deletes the list, and says no more was met than its fork was shown', () => {
    const own = dot('me', 5);
    const out = commitArray(from, undefined, now, own, BY_ID);
    expect(out?.value).toBeUndefined();
    expect(out && writeStamps(out, own)).toBeUndefined();
    const all = commitArray(now, undefined, now, own, BY_ID);
    expect(all && writeStamps(all, own)).toEqual({
      origins: ['a'],
      seen: [[0, 1, 0]],
    });
  });
  it.each([
    ['beside an array', start(rows)],
    ['where there is none', viewArray(null, { value: null }, [], new Map())],
  ])('from another generation has no old stamps, %s', (_, today) => {
    const value = setIn(now.value as Rows, 1, { a: 2 });
    const own = dot('me', 5);
    const out = commitArray(now, value, today, own, BY_ID, true);
    expect(out && writeStamps(out, own)?.origins).toBeUndefined();
  });
});

describe('the name of an array', () => {
  it('is a fixed part of the wire', () => {
    expect(nameOf([])).toBe('w7k42t.j5dq94');
    expect(nameOf([{ id: 1, b: [true, null], a: 'é"' }, 2.5])).toBe(
      '11pcbqt.14sfs9',
    );
  });
  // made by a program in another language that follows the steps in the README of the protocol
  it.each([
    ['keys that look like an index', [{ 2: 1, 10: 2 }], '1lt88bh.wdbcdu'],
    [
      'a key of two code units beside one at U+E000',
      [{ '\uE000': 2, '\u{1F600}': 1 }],
      '1n8a9r.1ud7xs2',
    ],
    ['numbers', [0.1, 1e21, 1e-7, -0], '2rd4.cy2mq6'],
    [
      'nested `undefined`',
      [undefined, { a: [undefined], b: undefined }],
      'mxmtxy.15dbueh',
    ],
    ['text', ['\ud800 \n/\u00e9'], '1a5uinm.vqotxb'],
  ])('of %s', (_, rows, name) => {
    expect(nameOf(rows)).toBe(name);
    expect(nameOf(json(rows))).toBe(name);
  });
  it('does not know the order of keys, but the order of rows', () => {
    expect(nameOf([{ a: 1, 10: 2, 9: 3 }])).toBe(
      nameOf([{ 9: 3, 10: 2, a: 1 }]),
    );
    expect(nameOf([1, 2])).not.toBe(nameOf([2, 1]));
  });
  it('is the same before and after the wire', () => {
    const rich = [
      { a: undefined, b: NaN, c: new Date(0), d: () => 1, e: -0 },
      undefined,
      opaque({ z: 1, y: 2 }),
      { toJSON: () => ({ z: 1, a: 2 }) },
    ];
    expect(nameOf(rich)).toBe(nameOf(json(rich)));
    expect(() => nameOf([{ n: 1n }])).not.toThrow();
  });
});

describe('what is no plain record or array is one value', () => {
  class Money {
    constructor(
      readonly amount: number,
      readonly unit: string,
    ) {}
  }
  it.each([
    ['opaque rows', (a: number, u: string) => opaque({ a, u })],
    ['class instances', (a: number, u: string) => new Money(a, u)],
    ['arrays in a row', (a: number, u: string) => [a, u]],
  ])('%s', (_, make) => {
    const was = [make(0, 'eur')];
    const write = (value: Rows, own: WriteDot): ArraySibling => ({
      ...own,
      value,
      st: writeStamps(
        { value, marks: stampArray(start(was), value, own, POSITION) },
        own,
      ),
    });
    const a = write([make(1, 'eur')], dot('a', 1));
    const b = write([make(0, 'usd')], dot('b', 2));
    expect(a.st?.places).toEqual([[[0]]]);
    const { value } = foldArrays([b, a], POSITION);
    expect((value as Rows)[0]).toBe((b.value as Rows)[0]);
  });
  it.each(POLICIES)('an opaque array, by %s', (_, policy) => {
    const rows = many(2);
    const own = dot('a', 1);
    const value = opaque(setIn(rows, 0, { a: 1 }) as unknown[]) as Rows;
    const { st } = send(start(rows), value, own, policy);
    // for a peer it is a plain array: a new one, all of it this author's
    expect(st?.base).toBe(nameOf(value));
    expect(st?.places).toEqual(policy.identity ? [[[]]] : undefined);
    expect(
      faultOf({ kind: 'set', next: json(value), epoch: 0, st }, own.hlc),
    ).toBeNull();
    expect(foldArrays([{ ...own, value, st }], policy).value).toBe(value);
  });
});

describe('data of another realm', () => {
  const value = [{ id: 1, a: 1, p: { x: 1 } }, 5];
  const st: ArrayStamps = {
    base: 'n',
    origins: ['a', 'b'],
    dots: [[0, 5, 0]],
    places: [[[0, 'a']], [[0, 'p', 'x']]],
    seen: [[1, 9, 0]],
  };
  const op = { kind: 'set', path: ['list'], next: value, epoch: 1, st };

  it('is another realm here', () => {
    const made = foreign(op);
    expect(Object.getPrototypeOf(made.st)).not.toBe(Object.prototype);
    expect(Object.getPrototypeOf(made.next[0])).not.toBe(Object.prototype);
    expect(made).toEqual(op);
  });

  it('has its stamps and the places in its rows accepted', () => {
    expect(faultOf(op, { p: 10, l: 0 })).toBeNull();
    expect(faultOf(foreign(op), { p: 10, l: 0 })).toBeNull();
  });

  it('is an envelope that is accepted', () => {
    const env = {
      proto: OP_PROTO_VERSION,
      instance: 'g',
      origin: 'o',
      writer: 'w',
      version: 2,
      hlc: { p: 10, l: 0 },
      policyVersion: 0,
      ops: [{ ...op, cites: [] }],
    } as unknown as OpEnvelope;
    expect(validateEnvelope(env)).toBeNull();
    expect(validateEnvelope(foreign(env))).toBeNull();
  });

  it('can travel as a value, and what is not plain there cannot', () => {
    expect(wireValueViolation(foreign(value))).toBeNull();
    class Foo {}
    Object.setPrototypeOf(Foo.prototype, otherRealm);
    expect(wireValueViolation([new Foo()])).toBe('non-plain-object');
  });

  it.each(POLICIES)('folds as it does at home, by %s', (_, policy) => {
    const rows = many(2);
    const a = send(start(rows), setIn(rows, 0, { a: 1 }), dot('a', 1), policy);
    const b = send(
      start(rows),
      setIn(rows, 0, { b: { x: 2 } }),
      dot('b', 2),
      policy,
    );
    const home = foldArrays([b, a], policy);
    const away = foldArrays([foreign(b), foreign(a)], policy);
    expect(home.value).toEqual([
      { id: 0, a: 1, b: { x: 2 } },
      { id: 1, a: 0, b: { x: 0 } },
    ]);
    expect(JSON.stringify(away.value)).toBe(JSON.stringify(home.value));
    expect(JSON.stringify(writeStamps(away, dot('c', 3)))).toBe(
      JSON.stringify(writeStamps(home, dot('c', 3))),
    );
  });
});

const bare = { base: undefined, dots: undefined, places: undefined };
describe('hostile input', () => {
  const value = [{ id: 1, a: 1, p: { x: 1 } }, 5];
  const st: ArrayStamps = {
    base: 'n',
    origins: ['a', 'b'],
    dots: [[0, 5, 0]],
    places: [[[0, 'a']], [[0, 'p', 'x']]],
    seen: [[1, 9, 0]],
  };
  const fault = (over: object, op: object = {}): string | null =>
    faultOf(
      {
        kind: 'set',
        next: value,
        epoch: 1,
        st: json({ ...st, ...over }),
        ...op,
      },
      { p: 10, l: 0 },
    );

  it('takes what is right', () => {
    expect(fault({})).toBeNull();
    expect(fault({ dots: [[0, 9, 7, 1]] })).toBeNull();
    expect(fault({ places: [[], [[]]] })).toBeNull();
    expect(fault({ places: [[[]], [[]]] })).toBeNull();
    expect(fault({ places: [[[0, 'a']], [[0, 'a']]] })).toBeNull();
    const twice = [
      [0, 5, 0],
      [0, 5, 0, 1],
    ];
    expect(fault({ dots: twice, places: [[], [], []] })).toBeNull();
    expect(fault({ seen: [[1, 9, 0, 1]] })).toBeNull();
    expect(fault({ later: 1 })).toBeNull();
    const more = { ...bare, later: 1 };
    expect(fault(more, { kind: 'clear', next: undefined })).toBeNull();
    expect(fault(bare, { kind: 'delete', next: undefined })).toBeNull();
    expect(fault(bare, { kind: 'clear', next: undefined })).toBeNull();
    expect(fault(bare, { next: 5 })).toBeNull();
    expect(fault({}, { st: undefined })).toBeNull();
  });

  it.each<[string, object, object?]>([
    ['stamps', {}, { st: null }],
    ['stamps', {}, { st: [] }],
    ['stamps', {}, { st: new Date(0) }],
    ['stamps-shape', { base: undefined }],
    ['stamps-shape', { base: 5 }],
    ['stamps-shape', { dots: null }],
    ['stamps-shape', { seen: {} }],
    ['stamps-shape', { places: [[]] }],
    ['stamps-shape', { dots: undefined }],
    ['stamps-shape', {}, { kind: 'delete', next: undefined }],
    ['stamps-shape', { ...bare, base: 'n' }, { kind: 'clear' }],
    ['stamps-shape', { ...bare, dots: [] }, { kind: 'delete' }],
    ['stamps-shape', { ...bare, places: [] }, { next: 5 }],
    ['stamps-shape', {}, { next: { length: 2 } }],
    [
      'stamps-shape',
      JSON.parse('{"base":null,"__proto__":{"base":"n"}}') as object,
    ],
    ['stamps-origins', { origins: ['a', 'a'] }],
    ['stamps-origins', { origins: ['a', ''] }],
    ['stamps-origins', { origins: ['a', 'b\u001f'] }],
    ['stamps-origins', { origins: ['a', 1] }],
    ['stamps-dot', { dots: [[2, 5, 0]] }],
    ['stamps-dot', { dots: [[-1, 5, 0]] }],
    ['stamps-dot', { dots: [['length', 5, 0]] }],
    ['stamps-dot', { dots: [[0, 5]] }],
    ['stamps-dot', { dots: [[0, null, 0]] }],
    ['stamps-dot', { dots: [[0, 5, 0, 0, 0]] }],
    ['stamps-dot', { dots: [5] }],
    [
      'stamps-dot',
      {
        dots: [
          [0, 5, 0],
          [0, 5, 0],
        ],
        places: [[], [], []],
      },
    ],
    ['stamps-epoch', { dots: [[0, 5, 0, 2]] }],
    ['stamps-epoch', { dots: [[0, 5, 0, -1]] }],
    ['stamps-epoch', { dots: [[0, 5, 0, '0']] }],
    ['stamps-ahead', { dots: [[0, 10, 0]] }],
    ['stamps-ahead', { dots: [[0, 11, 0]] }],
    ['stamps-seen', { seen: [[1, 10, 0]] }],
    ['stamps-seen', { seen: [[2, 1, 0]] }],
    ['stamps-seen', { seen: [[1, 1, 0, -1]] }],
    ['stamps-seen', { seen: [[1, 1, 0, 'x']] }],
    ['stamps-seen', { seen: [[1, 1, 0, '1']] }],
    ['stamps-seen', { seen: [[1, 1, 0, 9.5]] }],
    ['stamps-seen', { seen: [[1, 9, 0, 1e300]] }],
    ['stamps-seen', { seen: [[1, 1, 0, 0, 0]] }],
    [
      'stamps-seen',
      {
        seen: [
          [1, 1, 0],
          [1, 2, 0],
        ],
      },
    ],
    ['stamps-place', { places: [[[2]], []] }],
    ['stamps-place', { places: [[[-1]], []] }],
    ['stamps-place', { places: [[['0']], []] }],
    ['stamps-place', { places: [[['length']], []] }],
    ['stamps-place', { places: [[[0, 1]], []] }],
    ['stamps-place', { places: [[[0, 'none', 'x']], []] }],
    ['stamps-place', { places: [[[0, 'toString', 'x']], []] }],
    ['stamps-place', { places: [[[0, '__proto__', 'x']], []] }],
    ['stamps-place', { places: [[[1, 'a']], []] }],
    ['stamps-place', { places: [[[0, 'a', 'b']], []] }],
    [
      'stamps-place',
      {
        places: [
          [
            [0, 'a'],
            [0, 'a'],
          ],
          [],
        ],
      },
    ],
    ['stamps-place', { places: [[], [[], []]] }],
    ['stamps-place', { places: [5, []] }],
    ['stamps-place', { places: [[5], []] }],
  ])('is refused: %s %j', (want, over, op) => {
    expect(fault(over, op)).toBe(want);
  });

  it('takes the write of a field that holds `undefined`, which JSON drops', () => {
    const rows = many(1);
    const a = send(
      start(rows),
      setIn(rows, 0, { a: undefined }),
      dot('a', 1),
      POSITION,
    );
    expect(a.value).toEqual([{ id: 0, b: { x: 0 } }]);
    expect(
      faultOf({ kind: 'set', next: a.value, epoch: 0, st: a.st }, a.hlc),
    ).toBeNull();
    const b = send(
      start(rows),
      setIn(rows, 0, { b: { x: 1 } }),
      dot('b', 2),
      POSITION,
    );
    expect(foldArrays([b, a], POSITION).value).toHaveLength(1);
  });

  it('refuses a place of a hundred thousand keys without falling over', () => {
    const place = [0, ...Array.from({ length: 100_000 }, () => 'p')];
    expect(fault({ places: [[place], []] })).toBe('stamps-place');
  });

  it.each(POLICIES)(
    'keys like `__proto__` are data and reach no prototype, by %s',
    (_, policy) => {
      const rows = JSON.parse(
        '[{"id":1,"__proto__":{"x":0,"y":0},"constructor":0,"hasOwnProperty":0}]',
      ) as Rows;
      const edit = (text: string): Rows => JSON.parse(text) as Rows;
      const a = send(
        start(rows),
        edit(
          '[{"id":1,"__proto__":{"x":1,"y":0},"constructor":0,"hasOwnProperty":0}]',
        ),
        dot('a', 1),
        policy,
      );
      const b = send(
        start(rows),
        edit(
          '[{"id":1,"__proto__":{"x":0,"y":2},"constructor":3,"hasOwnProperty":0}]',
        ),
        dot('b', 2),
        policy,
      );
      expect(a.st?.places).toEqual([[[0, '__proto__', 'x']]]);
      const { value } = foldArrays([b, a], policy);
      expect(JSON.stringify(value)).toBe(
        '[{"id":1,"__proto__":{"x":1,"y":2},"constructor":3,"hasOwnProperty":0}]',
      );
      expect(Object.getPrototypeOf((value as Rows)[0])).toBe(Object.prototype);
      expect(({} as Record<string, unknown>)['x']).toBeUndefined();
    },
  );

  it.each(POLICIES)(
    'a lie that is well formed folds without a raise, by %s',
    (_, policy) => {
      let seed = 1;
      const int = (n: number): number => {
        seed = (Math.imul(seed, 48271) >>> 0) % 2147483647;
        return seed % n;
      };
      let taken = 0;
      for (let i = 0; i < 3000; i++) {
        const lie = (origin: string, p: number): ArraySibling => {
          const rows = setIn(many(3).slice(int(3)), int(3), {
            a: i,
            b: int(2) ? 5 : { x: i },
          });
          const place = (): (string | number)[] =>
            [[], [int(3)], [int(3), 'a'], [int(3), 'b'], [int(3), 'b', 'x']][
              int(5)
            ];
          const lied = {
            base: ['n', 'm'][int(2)],
            origins: ['a', 'b', 'c'],
            dots: [
              [int(3), int(p), int(2)],
              [int(3), int(p), int(2)],
            ],
            places: [[place()], [place()], int(2) ? [place()] : []],
            seen: [[int(3), int(p), 0]],
          } as unknown as ArrayStamps;
          const own = dot(origin, p);
          const isTaken = !faultOf(
            { kind: 'set', next: rows, epoch: 0, st: lied },
            own.hlc,
          );
          taken += Number(isTaken);
          return isTaken
            ? { ...own, value: rows, st: lied }
            : send(start(many(3)), rows, own, policy);
        };
        const all = [lie('c', 12), lie('b', 11), lie('a', 10)];
        const view = shownBy(all, policy);
        const next = send(
          view,
          setIn(view.value as Rows, 0, { a: -1 }),
          dot('d', 20),
          policy,
        );
        expect(
          faultOf(
            { kind: 'set', next: next.value, epoch: 0, st: next.st },
            next.hlc,
          ),
        ).toBeNull();
      }
      expect(taken).toBeGreaterThan(500);
    },
  );
});

describe('what it costs', () => {
  // made from text: the test runner can follow what a function of this file reads, with maps of its
  // own, and would count itself for ever
  // oxlint-disable-next-line typescript/no-implied-eval
  const counted = new Function(
    'was',
    'tick',
    'return function (...args) { tick.n++; return was.apply(this, args); }',
  ) as (was: unknown, tick: { n: number }) => unknown;
  /** How often a run looks into a map or a set, compares two values, or looks for a key. */
  const stepsOf = (run: () => unknown): number => {
    const tick = { n: 0 };
    const watch = [
      [Map.prototype, 'get'],
      [Map.prototype, 'has'],
      [Map.prototype, 'set'],
      [Set.prototype, 'has'],
      [Set.prototype, 'add'],
      [Object, 'is'],
      [Object, 'hasOwn'],
      [Object, 'getPrototypeOf'],
      [String.prototype, 'charCodeAt'],
    ] as unknown as [Record<string, unknown>, string][];
    const was = watch.map(([on, name]) => on[name]);
    watch.forEach(([on, name], k) => (on[name] = counted(was[k], tick)));
    try {
      run();
    } finally {
      watch.forEach(([on, name], k) => (on[name] = was[k]));
    }
    return tick.n;
  };
  /** Rows that count each look into them. */
  const watched = (n: number) => {
    let looks = 0;
    const rows = many(n).map(
      (row) =>
        new Proxy(row as object, {
          get: (t, k) => (looks++, Reflect.get(t, k) as unknown),
          ownKeys: (t) => (looks++, Reflect.ownKeys(t)),
        }),
    );
    return { rows, looks: () => looks };
  };
  /** Twice as much input takes about twice the steps. */
  const isLinear = (make: (n: number) => () => unknown, n: number): void => {
    const [one, two] = [n, 2 * n].map((k) => stepsOf(make(k)));
    expect(one).toBeGreaterThan(n);
    expect(two / one).toBeLessThan(2.4);
  };

  it('a write of one field does not look into the rows it left alone', () => {
    const { rows, looks } = watched(1000);
    const view = start(rows);
    const next = rows.slice();
    next[500] = { ...(many(501)[500] as object), a: 1 };
    const before = looks();
    const own = dot('me', 1);
    const marks = stampArray(view, next, own, POSITION);
    expect(writeStamps({ value: next, marks }, own)?.places).toEqual([
      [[500, 'a']],
    ]);
    expect(looks() - before).toBeLessThan(20);
  });
  it('by key it reads the key of each row, and no more', () => {
    const { rows, looks } = watched(1000);
    const view = start(rows);
    const next = rows.slice();
    next[500] = { ...(many(501)[500] as object), a: 1 };
    const before = looks();
    stampArray(view, next, dot('me', 1), BY_ID);
    expect(looks() - before).toBeLessThan(2020);
  });
  it.each(POLICIES)('one sibling is shown as it is, by %s', (_, policy) => {
    const { rows, looks } = watched(1000);
    const st = { base: 'n', places: [[[1, 'a']]] };
    const only = { ...dot('a', 1), value: rows, prev: many(1000), st };
    expect(foldArrays([only], policy).value).toBe(rows);
    expect(foldArrays([{ ...only, st: undefined }], policy).value).toBe(rows);
    expect(looks()).toBe(0);
  });
  it.each(POLICIES)(
    'a fold keeps the objects nobody changed, by %s',
    (_, policy) => {
      const rows = many(3);
      const a = send(
        start(rows),
        setIn(rows, 0, { a: 1 }),
        dot('a', 1),
        policy,
      );
      const b = send(
        start(rows),
        setIn(rows, 1, { a: 2 }),
        dot('b', 2),
        policy,
      );
      const value = foldArrays([b, a], policy).value as Rows;
      expect(value[1]).toBe((b.value as Rows)[1]);
      expect(value[2]).toBe((b.value as Rows)[2]);
      const again = send(shownBy([b, a], policy), value, dot('a', 3), policy);
      expect(foldArrays([again, b], policy).value).toBe(again.value);
    },
  );

  it.each(POLICIES)('a fold is linear in rows, by %s', (_, policy) => {
    isLinear((n) => {
      const rows = many(n);
      const sides = ['b', 'a'].map((o, i) =>
        send(
          start(rows),
          rows.map((r) => ({ ...(r as object), [i ? 'a' : 'b']: i })),
          dot(o, 2 - i),
          policy,
        ),
      );
      return () => writeStamps(foldArrays(sides, policy), dot('me', 9));
    }, 200);
  });
  it.each([
    [
      'all edited',
      (n: number) => many(n).map((r) => ({ ...(r as object), a: 1 })),
    ],
    ['turned around', (n: number) => many(n).toReversed()],
    [
      'replaced by others',
      (n: number) => many(n).map((r, i) => ({ ...(r as object), id: n + i })),
    ],
  ])('a write is linear in rows: %s', (_, next) => {
    for (const [, policy] of POLICIES)
      isLinear((n) => {
        const view = start(many(n));
        const value = next(n);
        return () => stampArray(view, value, dot('me', 1), policy);
      }, 200);
  });
  it.each(POLICIES)(
    'a fold is linear in siblings that all want one row, by %s',
    (_, policy) => {
      const rows = many(1);
      isLinear((n) => {
        const sides = Array.from({ length: n }, (_x, i) =>
          send(
            start(rows),
            setIn(rows, 0, { a: i + 1 }),
            dot(`o${i}`, 100 + i),
            policy,
          ),
        ).toReversed();
        return () => foldArrays(sides, policy);
      }, 100);
    },
  );
  it('a fold with a row function is linear in siblings', () => {
    const rows = many(1);
    const item = (_a: unknown, m: unknown): unknown => m;
    const policy = { ...BY_ID, item };
    isLinear((n) => {
      const sides = Array.from({ length: n }, (_x, i) => ({
        ...send(
          start(rows),
          setIn(rows, 0, { a: i + 1 }),
          dot(`o${i}`, 100 + i),
          policy,
        ),
        prev: rows,
      })).toReversed();
      return () => foldArrays(sides, policy);
    }, 100);
  });
  it('what is sent is linear in stamps and in origins', () => {
    isLinear((n) => {
      const met: Met = new Map(
        Array.from({ length: n }, (_x, i) => [`o${i}`, { p: i, l: 0 }]),
      );
      const rows = many(n);
      const laid = rows.map((_r, i) => ({
        place: [i, 'a'],
        dot: dot(`o${i}`, i),
      }));
      return () => {
        const own = dot('me', n + 1);
        const view = viewArray(rows, { value: rows }, laid, met);
        const st = writeStamps(view, own) as ArrayStamps;
        faultOf({ kind: 'set', next: rows, epoch: 0, st }, own.hlc);
        readStamps(st, own);
      };
    }, 200);
  });
});
