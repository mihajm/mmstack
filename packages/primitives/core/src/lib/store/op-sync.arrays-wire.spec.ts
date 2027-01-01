import { signal, type WritableSignal } from '@angular/core';
import { createTransaction } from '../concurrent/transaction';
import { describe, expect, it } from 'vitest';
import {
  keyedArray,
  type MergeFn,
  type OpEnvelope,
  type OpSync,
  opSync,
  type OpSyncCheckpoint,
  syncedFork,
  validateEnvelope,
} from './op-sync';
import type { StoreOp } from './op-log';
import { createStoreContext, toStore } from './store';
import { rng } from './testing/array-stamps.model';
import { transactionHold } from './transaction-hold';

type Row = Record<string, unknown>;
type Doc = { list: unknown };
type How = 'position' | 'identity' | MergeFn;

const wired = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const ID = (row: unknown): unknown => (row as Row)['id'];
const set = (
  path: readonly (string | number)[],
  next: unknown,
  more: object = {},
): StoreOp => ({ kind: 'set', path, next, ...more }) as StoreOp;

/** A store that syncs, its own clock and all it has sent. */
const peer = (
  origin: string,
  list: unknown,
  how: How = 'identity',
  more: { after?: (p: number) => number; hold?: boolean } = {},
) => {
  let p = 0;
  let l = 0;
  const after = more.after ?? ((at: number) => at + 1);
  const doc = toStore(signal<Doc>({ list }), createStoreContext());
  const sync = opSync(doc as unknown as WritableSignal<Doc>, {
    origin,
    writer: origin,
    driver: () => ({ destroy: () => undefined }),
    policies:
      how === 'position'
        ? []
        : [
            {
              path: 'list',
              merge: how === 'identity' ? keyedArray(ID) : how,
            },
          ],
    clock: {
      next: () => {
        const at = after(p);
        [p, l] = [at, at === p ? l + 1 : 0];
        return { p, l };
      },
      observe: (hlc: { p: number; l: number }) => {
        if (hlc.p > p) [p, l] = [hlc.p, hlc.l];
        else if (hlc.p === p) l = Math.max(l, hlc.l);
      },
    } as never,
    ...(more.hold && { hold: transactionHold() }),
  });
  const sent: OpEnvelope[] = [];
  sync.subscribe((env) => sent.push(wired(env)));
  const list_ = (): unknown => (doc() as Doc).list;
  return {
    doc,
    sync,
    sent,
    list: list_,
    /** The next write is made at `at`. */
    at: (at: number): void => void (p = Math.max(p, at - 1)),
    write: (next: unknown): void => {
      (doc as unknown as { list: WritableSignal<unknown> }).list.set(next);
      sync.flush();
    },
    emit: (...ops: StoreOp[]): void => sync.emitOps(ops),
    take: (...from: { sent: OpEnvelope[] }[]): void => {
      for (const { sent: envs } of from)
        for (const env of envs)
          if (env.origin !== origin) sync.receive(wired(env));
    },
    fork: () => syncedFork(sync as unknown as OpSync, doc as never),
  };
};
type Peer = ReturnType<typeof peer>;
const stOf = (x: Peer, n = -1) =>
  x.sent.at(n)?.ops.find((op) => op.path.length === 1)?.st;
/** Everybody has everything, and nobody sent what a peer refuses. */
const settle = (...all: Peer[]): unknown => {
  for (const x of all) x.take(...all);
  for (const x of all) {
    for (const env of x.sent) expect(validateEnvelope(env)).toBeNull();
    expect(x.list()).toEqual(all[0].list());
  }
  return all[0].list();
};

const merged = (a: unknown, m: unknown, t: unknown): unknown => {
  const rec = (v: unknown): v is Row => typeof v === 'object' && v !== null;
  const [x, y] = [JSON.stringify(m), JSON.stringify(t)];
  if (x === y || x === JSON.stringify(a)) return t;
  if (!rec(a) || !rec(m) || !rec(t)) return m;
  const keys = new Set([...Object.keys(m), ...Object.keys(t)]);
  return Object.fromEntries(
    [...keys]
      .map((k) => [k, merged(a[k], m[k], t[k])] as const)
      .filter(([, v]) => v !== undefined),
  );
};
const nOf = (row: unknown): number =>
  Number((row as Row | undefined)?.['n'] ?? 0);
/** Counts what each side added to `n`, and merges the other fields. */
const COUNTS = keyedArray(ID, {
  item: (a, m, t) => ({
    ...(merged(a, m, t) as Row),
    n: nOf(m) + nOf(t) - nOf(a),
  }),
});

describe('one envelope with index writes at two epochs', () => {
  it.each(['a', 'b'])('each keeps its own, with the override in %s', (high) => {
    const start = [{ id: 0, a: 0, b: 0 }];
    const [a, b, c, e] = ['A', 'B', 'C', 'E'].map((o) => peer(o, start));
    e.sync.override(() => e.emit(set(['list', 0, high], 1)));
    a.take(e);
    a.at(3);
    a.emit(set(['list', 0, 'a'], 2), set(['list', 0, 'b'], 2));
    b.take(e, a);
    b.at(4);
    b.sync.override(() => b.write([{ id: 0, a: 2, b: 2 }, { id: 1 }]));
    c.at(2);
    c.sync.override(() => c.write([{ id: 0, a: 50, b: 50 }]));
    expect(stOf(b)?.dots).toHaveLength(2);
    const other = high === 'a' ? 'b' : 'a';
    expect(settle(a, b, c, e)).toEqual([
      { id: 0, [high]: 2, [other]: 50 },
      { id: 1 },
    ]);
  });
});

describe('a row a row function made, passed on by somebody who did not touch it', () => {
  const ROWS = [
    { id: 0, n: 0 },
    { id: 1, n: 0 },
  ];
  const world = () => {
    const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((o) => peer(o, ROWS, COUNTS));
    a.write([{ id: 0, n: 1 }, ROWS[1]]);
    b.at(2);
    b.write([{ id: 0, n: 1 }, ROWS[1]]);
    c.take(a, b);
    expect(c.list()).toEqual([{ id: 0, n: 2 }, ROWS[1]]);
    c.at(3);
    c.write([(c.list() as Row[])[0], { id: 1, n: 1 }]);
    return { a, b, c, d };
  };

  it('stays out when all who wrote it were met by the one who removed it', () => {
    const { a, b, c, d } = world();
    d.take(a, b);
    d.at(4);
    d.write([ROWS[1]]);
    expect(settle(a, b, c, d)).toEqual([{ id: 1, n: 1 }]);
  });

  it('stays when one of them was not met', () => {
    const { a, b, c, d } = world();
    d.take(a);
    d.at(4);
    d.write([ROWS[1]]);
    expect(settle(a, b, c, d)).toEqual([
      { id: 1, n: 1 },
      { id: 0, n: 2 },
    ]);
  });

  it('names all of them, and the one who changes it next alone', () => {
    const { b, c, d } = world();
    expect(stOf(c)?.places).toEqual([[[1, 'n']], [[0]], [[0]]]);
    d.take(c);
    d.write([{ id: 0, n: 3 }, (d.list() as Row[])[1]]);
    expect(stOf(d)?.places).toEqual([[[0]], [[1, 'n']]]);
    b.take(d, c);
    expect(b.list()).toEqual(d.list());
  });
});

describe('an index write in an array within a row', () => {
  const START = [{ id: 1, x: [0], y: [0] }];
  it.each(['identity', 'position'] as const)(
    'stands on the field that holds it, by %s',
    (how) => {
      const start = how === 'identity' ? START : [...START, { id: 2 }];
      const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((o) => peer(o, start, how));
      a.emit(set(['list', 0, 'y', 0], 1));
      b.at(3);
      b.emit(set(['list', 0, 'x', 0], 1));
      d.take(a, b);
      d.at(4);
      const rows = d.list() as Row[];
      d.write([...rows.slice(0, 1), { id: 2, z: 1 }]);
      c.at(2);
      c.write([{ id: 1, x: [2], y: [0] }, ...start.slice(1)]);
      const got = settle(a, b, c, d) as Row[];
      expect(got[0]).toEqual({ id: 1, x: [1], y: [1] });
      expect(stOf(d)?.places?.flat()).toEqual(
        expect.arrayContaining([
          [0, 'x'],
          [0, 'y'],
        ]),
      );
    },
  );

  it('stands on the row where a row is an array', () => {
    const start = [[0, 0], [0]];
    const [a, c, d] = ['A', 'C', 'D'].map((o) => peer(o, start, 'position'));
    a.at(3);
    a.emit(set(['list', 0, 1], 1));
    d.take(a);
    d.at(4);
    d.write([(d.list() as unknown[])[0], [7]]);
    c.at(2);
    c.write([[5, 5], [0]]);
    expect(settle(a, c, d)).toEqual([[0, 1], [7]]);
  });

  it('is the latest of those that wrote in the field', () => {
    const start = [{ id: 1, x: [0, 0] }];
    const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((o) => peer(o, start));
    a.at(5);
    a.emit(set(['list', 0, 'x', 0], 1));
    b.emit(set(['list', 0, 'x', 1], 1));
    d.take(a, b);
    d.write([...(d.list() as Row[]), { id: 2 }]);
    c.at(4);
    c.write([{ id: 1, x: [9, 9] }]);
    expect(settle(a, b, c, d)).toEqual([{ id: 1, x: [1, 1] }, { id: 2 }]);
  });
});

describe('the name of a list no write holds, after an index write in it', () => {
  const START = [{ x: 0, y: 0, z: 0 }];
  const beside = (b: Peer) => {
    const c = peer('C', START, 'position');
    b.write([{ x: 1, y: 1, z: 0 }]);
    c.write([{ x: 0, y: 0, z: 1 }]);
    expect(stOf(b)?.base).toBe(stOf(c)?.base);
    b.take(c);
    expect(b.list()).toEqual([{ x: 1, y: 1, z: 1 }]);
  };
  const edited = () => {
    const a = peer('A', START, 'position');
    a.emit(set(['list', 0, 'x'], 1));
    return a;
  };

  it('is that of the list as it came, for its author', () => beside(edited()));
  it('and for who took it', () => {
    const b = peer('B', START, 'position');
    b.take(edited());
    beside(b);
  });
  it('and over a checkpoint', () => {
    const b = peer('B', [], 'position');
    b.sync.hydrate(wired(edited().sync.snapshot()) as OpSyncCheckpoint<Doc>);
    beside(b);
  });
});

describe('a list prepared earlier, handed to a scope under what was seen then', () => {
  const START = [{ id: 0, a: 0, b: 0 }];
  const world = (how: How, isPrev: boolean, start: unknown = START) => {
    const [a, b] = [peer('A', start, how), peer('B', start, how)];
    const frontier = a.sync.captureFrontier();
    return {
      ...{ a, b },
      /** What came in between, then the list as it was prepared. */
      run: (theirs: unknown, mine: unknown): unknown => {
        b.write(theirs);
        a.take(b);
        a.sync.commitScope(frontier, () =>
          a.emit(set(['list'], mine, isPrev ? { prev: start } : {})),
        );
        return settle(a, b);
      },
    };
  };

  for (const how of ['identity', 'position'] as const)
    for (const isPrev of [true, false]) {
      const says = `${how}, ${isPrev ? 'with' : 'without'} its \`prev\``;
      it(`keeps what a peer wrote in between, by ${says}`, () => {
        const got = world(how, isPrev).run(
          [{ id: 0, a: 0, b: 200 }],
          [{ id: 0, a: 100, b: 0 }],
        );
        expect(got).toEqual([{ id: 0, a: 100, b: 200 }]);
      });
    }

  it('leaves a removed row out and an added one in', () => {
    const start = [...START, { id: 1, a: 0, b: 0 }, { id: 2, a: 0, b: 0 }];
    const got = world('identity', true, start).run(
      [start[0], { id: 2, a: 0, b: 5 }, { id: 3 }],
      [{ id: 0, a: 7, b: 0 }, start[1]],
    );
    // 1 went there, 2 was edited there and removed here, 3 is new there
    expect(got).toEqual([
      { id: 0, a: 7, b: 0 },
      { id: 2, a: 0, b: 5 },
      { id: 3 },
    ]);
  });

  it('counts once what both counted', () => {
    const got = world(COUNTS, true, [{ id: 0, n: 5 }]).run(
      [{ id: 0, n: 6 }],
      [{ id: 0, n: 7 }],
    );
    expect(got).toEqual([{ id: 0, n: 8 }]);
  });

  it('a write of the store in the scope is what it was: it says what it changed in the list shown now', () => {
    const { a, b } = world('identity', false);
    const frontier = a.sync.captureFrontier();
    b.write([{ id: 0, a: 0, b: 200 }, { id: 1 }]);
    a.take(b);
    a.sync.commitScope(frontier, () => a.write([{ id: 0, a: 100, b: 0 }]));
    expect(settle(a, b)).toEqual([{ id: 0, a: 100, b: 0 }, { id: 1 }]);
    expect(stOf(a)?.places).toEqual([
      [
        [0, 'a'],
        [0, 'b'],
      ],
      [[1]],
    ]);
  });

  it('by key gives what the commit of a fork gives', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      let v = 0;
      const start = [0, 1].map((id) => ({ id, a: 0, b: 0 }));
      const next = (x: Peer): Row[] => {
        const rows = x.list() as Row[];
        const i = Math.floor(r() * rows.length);
        const way = r();
        v++;
        if (way < 0.2) return rows.filter((_, j) => j !== i);
        if (way < 0.35) return [...rows, { id: 10 + v, a: v, b: v }];
        const key = r() < 0.5 ? 'a' : 'b';
        return rows.map((y, j) => (j === i ? { ...y, [key]: v } : y));
      };
      const [a, f, b, c] = ['A', 'A', 'B', 'C'].map((o) => peer(o, start));
      if (r() < 0.6) {
        b.write(next(b));
        for (const x of [a, f, c]) x.take(b);
      }
      const frontier = a.sync.captureFrontier();
      const fork = f.fork();
      const shown = a.list();
      const mine = next(a);
      fork.store['list'].set(mine as never);
      for (const x of [b, c, b]) {
        if (r() < 0.6) x.write(next(x));
        if (r() < 0.4) (x === b ? c : b).take(x);
      }
      for (const x of [a, f]) x.take(b, c);
      fork.commit();
      a.sync.commitScope(frontier, () =>
        a.emit(set(['list'], mine, { prev: shown })),
      );
      const byKey = (rows: unknown): unknown[] =>
        [...(rows as Row[])].sort((x, y) => Number(x['id']) - Number(y['id']));
      expect(byKey(a.list())).toEqual(byKey(f.list()));
    }
  });

  it.each([true, false])(
    'over a pending write of before the restart, in two steps (with `prev`: %s)',
    (isPrev) => {
      const old = peer('A', START);
      old.write([{ id: 0, a: 0, b: 200 }]);
      const a = peer('A', START);
      const frontier = a.sync.captureFrontier();
      a.sync.restore(wired(old.sent));
      const steps = [
        START,
        [{ id: 0, a: 100, b: 0 }, { id: 1 }],
        [{ id: 0, a: 101, b: 0 }],
      ];
      a.sync.commitScope(frontier, () => {
        for (const n of [1, 2])
          a.emit(set(['list'], steps[n], isPrev ? { prev: steps[n - 1] } : {}));
      });
      const b = peer('B', START);
      b.take(old, a);
      expect(a.list()).toEqual([{ id: 0, a: 101, b: isPrev ? 200 : 0 }]);
      expect(b.list()).toEqual(a.list());
    },
  );
});

describe('a list deleted and made anew', () => {
  it('is no document started anew: a stale fork does not go over an override it had not met', () => {
    const start = [{ id: 1, a: 0, b: 0 }];
    const [a, b, s] = ['A', 'B', 'S'].map((o) => peer(o, start));
    s.emit(set([], { list: start }));
    for (const x of [a, b]) x.take(s);
    const fork = b.fork();
    fork.store['list'].set([{ id: 1, a: 200, b: 0 }] as never);
    a.at(5);
    a.emit({ kind: 'delete', path: ['list'], prev: a.list() } as StoreOp);
    const anew = [{ id: 1, a: 100, b: 0 }, { id: 2 }];
    a.sync.override(() => a.emit(set(['list'], anew)));
    b.take(a);
    b.at(20);
    fork.commit();
    expect(settle(a, b, s)).toEqual(anew);
    expect(b.sent.at(-1)?.ops[0].epoch).toBe(0);
  });
});

describe('a list a write of protocol 7 holds', () => {
  it('has the name of what that replaced', () => {
    const row = (a: number, b: number, c: number) => [{ a, b, c }];
    const b = peer('B', row(0, 0, 0), 'position');
    const bare = {
      ...{ kind: 'set' as const, value: row(1, 0, 0), prev: row(0, 0, 0) },
      ...{ writer: 'A', origin: 'A', hlc: { p: 1, l: 0 }, epoch: 0 },
    } as const;
    b.sync.hydrate({
      proto: 7,
      root: { list: bare.value },
      registers: [{ path: ['list'], siblings: [bare], water: {} }],
      wm: { A: 1 },
    });
    b.at(5);
    b.write(row(1, 2, 0));
    const c = peer('C', row(0, 0, 0), 'position');
    c.at(3);
    c.write(row(0, 0, 3));
    expect(stOf(b)?.base).toBe(stOf(c)?.base);
    b.take(c);
    expect(b.list()).toEqual(row(1, 2, 3));
  });
});

describe('how long an edit stood, by a clock that gives fractions', () => {
  it('is never more than any peer takes, through commits, transactions and restarts', () => {
    let told = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed);
      const start = [0, 1, 2].map((id) => ({ id, a: 0, b: 0 }));
      const more = {
        // often the same tick again, as for writes made in one task
        after: (p: number) =>
          r() < 0.7 ? p : (r() < 0.3 ? p * (1 + 3 * r()) : p) + (r() * r()) / 7,
        hold: true,
      };
      const make = (o: string) => peer(o, start, 'identity', more);
      const all = ['A', 'B', 'C'].map(make);
      const log: OpEnvelope[] = [];
      const next = (rows: Row[]): Row[] => {
        const i = Math.floor(r() * rows.length);
        if (r() < 0.3) return rows.filter((_, j) => j !== i);
        if (r() < 0.3) return [...rows, { id: r(), a: r(), b: r() }];
        return rows.map((x, j) => (j === i ? { ...x, a: r() } : x));
      };
      for (let n = 0; n < 14; n++) {
        const i = Math.floor(r() * 3);
        const x = all[i];
        const from = x.sent.length;
        const rows = (y: Peer): Row[] => y.list() as Row[];
        const way = r();
        if (way < 0.4) x.write(next(rows(x)));
        else {
          const fork = x.fork();
          (fork.store as unknown as { list: WritableSignal<unknown> }).list.set(
            next(rows(x)),
          );
          if (log.length) x.take({ sent: log });
          if (way < 0.7) fork.commit();
          else {
            const txn = createTransaction();
            txn.enter(() => fork.commit());
            txn.clear();
          }
          x.sync.flush();
        }
        for (const env of x.sent.slice(from)) {
          expect(validateEnvelope(env)).toBeNull();
          told += env.ops.filter((op) =>
            op.st?.seen?.some((at) => at.length > 3),
          ).length;
          log.push(env);
          for (const y of all)
            if (y !== x && r() < 0.7) y.take({ sent: [env] });
        }
        if (r() < 0.2) {
          const anew = make(x.sync.origin);
          if (r() < 0.5) anew.sync.hydrate(wired(x.sync.snapshot()) as never);
          else
            anew.sync.restore(
              wired(log.filter((e) => e.origin === x.sync.origin)),
            );
          anew.sent.push(...x.sent);
          all[i] = anew;
        }
      }
    }
    expect(told).toBeGreaterThan(500);
  });
});
