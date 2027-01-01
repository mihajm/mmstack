import { Injector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { transactional } from '../concurrent/active-transaction';
import { createTransaction } from '../concurrent/transaction';
import { keyedArray, type OpEnvelope, opSync } from './op-sync';
import { createStoreContext, toStore } from './store';
import { transactionHold } from './transaction-hold';
import { type LostWrite } from './txn-hold-document';

type Doc = Record<string, any>;
const setUp = (
  start: Doc,
  {
    origin = 'A',
    key,
    equal,
    hold = true,
  }: {
    origin?: string;
    key?: (row: any) => unknown;
    equal?: (a: Doc, b: Doc) => boolean;
    hold?: boolean;
  } = {},
) => {
  const root = signal<Doc>(start, { equal });
  const doc = toStore(root, createStoreContext()) as any;
  const lost: LostWrite[] = [];
  const add = (as: string, isHolding: boolean) => {
    const sync = opSync<Doc>(doc, {
      origin: as,
      writer: as,
      policyVersion: 0,
      injector: TestBed.inject(Injector),
      policies: key ? [{ path: 'rows', merge: keyedArray(key) }] : [],
      hold: isHolding && transactionHold({ onLost: (one) => lost.push(one) }),
    });
    const sent: OpEnvelope[] = [];
    sync.subscribe((env) => sent.push(env));
    return { sync, sent };
  };
  return { root, doc, lost, add, ...add(origin, hold) };
};
const values = (sent: readonly OpEnvelope[]) =>
  sent.flatMap((env) =>
    env.ops.map((op) => [op.path.join('.'), (op as { next?: unknown }).next]),
  );
const inside = (run: () => void) => TestBed.runInInjectionContext(run);

describe('an item of a list of plain values that its own transaction writes again', () => {
  for (const [name, start, put, end] of [
    ['at the end', ['a'], ['a', 'b'], ['a', 'c']],
    ['in the middle', ['a', 'z'], ['a', 'b', 'z'], ['a', 'c', 'z']],
    ['in an empty list', [], ['b'], ['c']],
  ] as const)
    it(`stands where it was put in: ${name}`, () =>
      inside(() => {
        const { doc, sync, sent } = setUp({ tags: start });
        const txn = createTransaction();
        txn.enter(() => doc.tags.set([...put]));
        txn.enter(() => doc.tags[put.indexOf('b' as never)].set('c'));
        expect(doc().tags).toEqual(end);
        txn.clear();
        sync.flush();
        expect(doc().tags).toEqual(end);
        expect(values(sent)).toEqual([['tags', end]]);
      }));

  it('counts from what it was put in with', () =>
    inside(() => {
      const { doc, sync, sent } = setUp({ n: [1] });
      const txn = createTransaction();
      txn.enter(() => {
        doc.n.set([1, 0]);
        doc.n[1].update((n: number) => n + 1);
        doc.n[1].update((n: number) => n + 1);
      });
      txn.clear();
      sync.flush();
      expect(values(sent)).toEqual([['n', [1, 2]]]);
    }));

  it('may be a list, be moved, be taken out and put in again', () =>
    inside(() => {
      const { doc, sync, sent } = setUp({ in: [['a']] });
      const txn = createTransaction();
      const read = (to: unknown) => expect(doc().in).toEqual(to);
      txn.enter(() => {
        doc.in.set([['a'], ['b']]);
        doc.in[1][0].set('c');
        read([['a'], ['c']]);
        doc.in.set([['c'], ['a']]);
        doc.in[0].set('leaf');
        read(['leaf', ['a']]);
        doc.in.set([['a']]);
        doc.in.set([['a'], ['d']]);
        doc.in[1].set(['e', 'f']);
      });
      read([['a'], ['e', 'f']]);
      txn.clear();
      sync.flush();
      expect(values(sent)).toEqual([['in', [['a'], ['e', 'f']]]]);
    }));

  it('stays where it was moved to outside since', () =>
    inside(() => {
      const { doc } = setUp({ tags: ['a', 'z'] });
      const txn = createTransaction();
      txn.enter(() => doc.tags.set(['b', 'a', 'z']));
      doc.tags.set(['a', 'z', 'b']);
      txn.enter(() => doc.tags[2].set('c'));
      expect(doc().tags).toEqual(['a', 'z', 'c']);
    }));

  it('may have been put there outside, in what the transaction made', () =>
    inside(() => {
      const { doc, sync, sent } = setUp({});
      const txn = createTransaction();
      txn.enter(() => doc.tags.set(['a']));
      doc.tags.set(['a', 'b']);
      txn.enter(() => doc.tags[1].set('c'));
      expect(doc().tags).toEqual(['a', 'c']);
      txn.restore();
      sync.flush();
      expect([doc(), sent]).toEqual([{}, []]);
    }));
});

describe('a transaction that ends while its own write is under way', () => {
  for (const isAborted of [true, false]) {
    const close = (txn: ReturnType<typeof createTransaction>) =>
      isAborted ? txn.restore() : txn.clear();
    const how = isAborted ? 'abort' : 'good end';
    const end = isAborted ? { a: 0, b: 0 } : { a: 1, b: 5 };
    const check = (run: (s: ReturnType<typeof setUp>) => void) =>
      inside(() => {
        const s = setUp({ a: 0, b: 0 });
        run(s);
        s.sync.flush();
        expect(s.doc()).toEqual(end);
        expect(s.sync.holding() || s.sync.behind()).toBe(false);
        expect(values(s.sent)).toEqual(
          isAborted
            ? []
            : [
                ['a', 1],
                ['b', 5],
              ],
        );
      });

    it(`${how} after a write of the signal, in one slice`, () =>
      check(({ root, doc }) => {
        const raw = transactional(root);
        const txn = createTransaction();
        txn.enter(() => doc.b.set(5));
        txn.enter(() => {
          raw.set({ a: 1, b: 5 });
          close(txn);
        });
      }));
    it(`${how} in the updater of a write of the store`, () =>
      check(({ doc }) => {
        const txn = createTransaction();
        txn.enter(() => doc.b.set(5));
        txn.enter(() =>
          doc.a.update((v: number) => {
            close(txn);
            return v + 1;
          }),
        );
      }));
    it(`${how} in the updater of a write of the signal`, () =>
      check(({ root, doc }) => {
        const raw = transactional(root);
        const txn = createTransaction();
        txn.enter(() => doc.b.set(5));
        txn.enter(() =>
          raw.update((d) => {
            close(txn);
            return { ...d, a: 1 };
          }),
        );
      }));
  }

  it('and others that end there with it, in the order they were ended', () =>
    inside(() => {
      const { doc, sync, sent } = setUp({ a: 0, b: 0, c: 0 });
      const [one, two, three] = [1, 2, 3].map(() => createTransaction());
      one.enter(() => doc.a.set(1));
      two.enter(() => doc.b.set(2));
      three.enter(() =>
        doc.c.update(() => {
          two.clear();
          three.clear();
          one.restore();
          return 3;
        }),
      );
      sync.flush();
      expect(doc()).toEqual({ a: 0, b: 2, c: 3 });
      expect(values(sent)).toEqual([
        ['b', 2],
        ['c', 3],
      ]);
      expect(sync.holding() || sync.behind()).toBe(false);
    }));

  it('and one that ends there although the updater raises', () =>
    inside(() => {
      const { doc, sync, sent } = setUp({ a: 0, b: 0 });
      const txn = createTransaction();
      txn.enter(() => doc.b.set(5));
      const run = () =>
        txn.enter(() =>
          doc.a.update(() => {
            txn.restore();
            throw new Error('updater');
          }),
        );
      expect(run).toThrow('updater');
      sync.flush();
      expect([doc(), sent, sync.holding()]).toEqual([
        { a: 0, b: 0 },
        [],
        false,
      ]);
    }));
});

describe('a document whose `equal` raises as a transaction ends', () => {
  for (const isAborted of [true, false])
    it(`is owed what it is to show: ${isAborted ? 'abort' : 'good end'}`, () =>
      inside(() => {
        let raises = false;
        const { doc, sync, sent } = setUp(
          { a: 0, b: 0 },
          {
            equal: (x, y) => {
              if (raises) throw new Error('equal');
              return Object.is(x, y);
            },
          },
        );
        const [txn, other] = [createTransaction(), createTransaction()];
        txn.enter(() => doc.a.set(1));
        other.enter(() => doc.b.set(2));
        raises = true;
        if (isAborted) expect(() => txn.restore()).toThrow('equal');
        else txn.clear();
        if (isAborted) expect(() => sync.flush()).toThrow('equal');
        expect(sent.flatMap((e) => e.ops).some((op) => isAborted && !!op)).toBe(
          false,
        );
        expect(sync.holding()).toBe(true);
        raises = false;
        sync.flush();
        expect(doc()).toEqual({ a: isAborted ? 0 : 1, b: 2 });
        other.restore();
        sync.flush();
        expect(doc()).toEqual({ a: isAborted ? 0 : 1, b: 0 });
        expect(values(sent)).toEqual(isAborted ? [] : [['a', 1]]);
        expect(sync.holding() || sync.behind()).toBe(false);
      }));
});

describe('a row on which the identity of `keyedArray` raises has no key', () => {
  const key = (row: any) => row.meta.id;
  const row = (id: number, n: number) => ({ meta: { id }, n });
  beforeEach(() => void vi.spyOn(console, 'warn').mockReturnValue(undefined));
  afterEach(() => vi.restoreAllMocks());

  it('in what a transaction writes, and dev mode warns once', () =>
    inside(() => {
      const { doc, sync, sent } = setUp({ rows: [row(1, 1)] }, { key });
      const txn = createTransaction();
      txn.enter(() => doc.rows.set([row(1, 1), { n: 2 }]));
      txn.enter(() => doc.rows[1].n.set(3));
      expect(doc().rows).toEqual([row(1, 1), { n: 3 }]);
      txn.restore();
      sync.flush();
      expect([doc().rows, sent]).toEqual([[row(1, 1)], []]);
      expect(console.warn).toHaveBeenCalledTimes(1);
    }));

  for (const hold of [true, false])
    it(`in what a peer sends, ${hold ? 'while a transaction holds a row' : 'with no hold'}: both end the same`, () =>
      inside(() => {
        const start = { rows: [row(1, 1)] };
        const a = setUp({}, { key, hold });
        const b = setUp(start, { key, hold, origin: 'B' });
        a.sync.hydrate(b.sync.snapshot());
        const txn = createTransaction();
        txn.enter(() => a.doc.rows[0].n.set(7));
        b.doc.rows.set([row(1, 1), { n: 2 }]);
        b.sync.flush();
        for (const env of b.sent) a.sync.receive(env);
        txn.clear();
        a.sync.flush();
        for (const env of a.sent) b.sync.receive(env);
        expect(a.doc().rows).toEqual([row(1, 7), { n: 2 }]);
        expect(b.doc().rows).toEqual(a.doc().rows);
        expect(a.sync.behind()).toBe(false);
      }));
});

it('what was typed in a place that an abort takes away is told once, with the last text', () =>
  inside(() => {
    const { doc, lost } = setUp(
      { rows: [{ id: 0 }] },
      { key: (row) => row.id },
    );
    const txn = createTransaction();
    txn.enter(() => doc.rows.set([{ id: 0 }, { id: 1, t: '', u: 0 }]));
    for (const t of ['a', 'ab', 'abc']) doc.rows[1].t.set(t);
    doc.rows[1].u.set(1);
    txn.restore();
    const at = (field: string, value: unknown) => ({
      why: 'dropped',
      places: [{ path: ['rows', { key: 1 }, field], value }],
    });
    expect(lost).toEqual([at('t', 'abc'), at('u', 1)]);
  }));

describe('what is appended last stays last', () => {
  for (const key of [undefined, (row: any) => row.id])
    for (const isMiddle of [false, true])
      it(`beside a held row ${isMiddle ? 'put in between' : 'at the end'}, ${key ? 'a key' : 'no key'}`, () =>
        inside(() => {
          const r = (id: string) => ({ id });
          const { doc, sync, sent } = setUp(
            { rows: [r('x'), r('y')] },
            { key },
          );
          const ids = () =>
            doc()
              .rows.map((row: Doc) => row['id'])
              .join('');
          const put = (id: string, i: number) =>
            doc.rows.update((rows: Doc[]) => rows.toSpliced(i, 0, r(id)));
          const txn = createTransaction();
          txn.enter(() => put('H', isMiddle ? 1 : 2));
          put('l', isMiddle ? 2 : 3);
          put('m', isMiddle ? 3 : 4);
          const end = isMiddle ? 'xHlmy' : 'xyHlm';
          expect(ids()).toBe(end);
          txn.clear();
          sync.flush();
          expect(ids()).toBe(end);
          expect(values(sent).at(-1)?.[1]).toEqual(doc().rows);
        }));

  it('also where another transaction appended it, and ends first', () =>
    inside(() => {
      const { doc, sync } = setUp({ tags: ['x'] });
      const [one, two] = [createTransaction(), createTransaction()];
      one.enter(() => doc.tags.set(['x', 'one']));
      two.enter(() => doc.tags.set(['x', 'one', 'two']));
      two.clear();
      sync.flush();
      expect(doc().tags).toEqual(['x', 'one', 'two']);
      one.clear();
      sync.flush();
      expect(doc().tags).toEqual(['x', 'one', 'two']);
    }));
});

it('a sync with no hold beside one that has it says so when it cannot take an envelope', () =>
  inside(() => {
    vi.spyOn(console, 'warn').mockReturnValue(undefined);
    const { root, add } = setUp(
      { a: 0 },
      { equal: (x, y) => x['a'] === y['a'] },
    );
    const { sync } = add('A2', false);
    const env = {
      ...({ proto: 7, instance: '', origin: 'B', writer: 'B' } as const),
      ...{ version: 1, hlc: { p: 1, l: 0 }, policyVersion: 0 },
      ops: [{ kind: 'set', path: ['b'], next: 1, cites: [], epoch: 0 }],
    } as unknown as OpEnvelope;
    expect(() => sync.receive(env)).toThrow('the same `hold`');
    expect(root()).toEqual({ a: 0 });
    vi.restoreAllMocks();
  }));

it('an end that could not be drawn is owed, also when nothing is held any more', () =>
  inside(() => {
    let raises = false;
    const { doc, sync, sent } = setUp(
      { a: 0, b: 0 },
      {
        equal: (x, y) => {
          if (raises) throw new Error('equal');
          return Object.is(x, y);
        },
      },
    );
    const txn = createTransaction();
    txn.enter(() => doc.a.set(1));
    raises = true;
    expect(() => txn.restore()).toThrow('equal');
    expect([sync.behind(), sync.holding()]).toEqual([true, true]);
    raises = false;
    doc.b.set(4);
    sync.flush();
    expect(doc()).toEqual({ a: 0, b: 4 });
    expect(values(sent)).toEqual([['b', 4]]);
    expect([sync.behind(), sync.holding()]).toEqual([false, false]);
  }));

describe('the epoch of joined views', () => {
  it('is the highest of what goes out as one write of a list', () =>
    inside(() => {
      const v = (...all: number[]) => all.map((n) => ({ n }));
      const { doc, sync, sent } = setUp({ l: v(0, 0, 0) });
      const txn = createTransaction();
      txn.enter(() => doc.l[0].n.set(1));
      const b = setUp({}, { origin: 'B' });
      b.sync.hydrate(sync.snapshot());
      b.sync.override(() => b.doc.l[1].n.set(2));
      b.sync.flush();
      for (const env of b.sent) sync.receive(env);
      txn.enter(() => doc.l[2].n.set(3));
      txn.clear();
      sync.flush();
      expect(doc().l).toEqual(v(1, 2, 3));
      expect(sent.map((env) => env.ops.map((op) => op.epoch))).toEqual([[1]]);
    }));

  it('is the highest that was seen, so an edit made after an override stands over it', () =>
    inside(() => {
      const { doc, sync, sent } = setUp({ r: { x: 0, y: 0 } });
      const txn = createTransaction();
      txn.enter(() => doc.r.x.set(1));
      sync.override(() => doc.r.set({ x: 2, y: 2 }));
      sync.flush();
      const over = sent.at(-1)?.ops.map((op) => op.epoch);
      expect(over?.some((epoch) => (epoch ?? 0) > 0)).toBe(true);
      txn.enter(() => doc.r.x.set(3));
      txn.clear();
      sync.flush();
      expect(doc().r.x).toBe(3);
      expect(sent.at(-1)?.ops[0].epoch).toBe(Math.max(...(over as number[])));
    }));
});
