import { computed, effect, Injector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { writeHoldOf } from '../concurrent/active-transaction';
import { createTransaction } from '../concurrent/transaction';
import {
  keyedArray,
  type OpEnvelope,
  type OpSync,
  opSync,
  type OpSyncOptions,
  syncedFork,
} from './op-sync';
import { isHolding } from './is-settled';
import { store } from './store';
import {
  transactionHold,
  type TransactionHoldOptions,
} from './transaction-hold';
import { type LostWrite } from './txn-hold-document';

type Doc = { a: number; b: number; r?: { x: number; y?: number } };
const START: Doc = { a: 0, b: 0 };

const peer = (
  origin: string,
  opt: Partial<OpSyncOptions> = {},
  on = store<Doc>(START),
) => {
  const sync: OpSync<Doc> = opSync(on, {
    origin,
    writer: origin,
    policyVersion: 0,
    injector: TestBed.inject(Injector),
    hold: transactionHold(),
    ...opt,
  });
  const sent: OpEnvelope[] = [];
  sync.subscribe((env) => sent.push(env));
  return { doc: on, sync, sent };
};
type Rows = {
  rows: { id: number; v: number; items?: { id: number; n: number }[] }[];
  named?: Record<string, { n: number; m?: number }>;
};
/** With `rows`, and `items` in a row, told apart by their `id`. */
const rowsPeer = (
  origin: string,
  onLost?: TransactionHoldOptions['onLost'],
  start: Rows = {
    rows: [
      { id: 1, v: 0 },
      { id: 2, v: 0 },
    ],
  },
) => {
  const byId = keyedArray((row) => (row as { id: number }).id);
  const doc = store<Rows>(start);
  const sync = opSync(doc, {
    origin,
    writer: origin,
    policyVersion: 0,
    injector: TestBed.inject(Injector),
    policies: [
      { path: 'rows', merge: byId },
      { path: 'rows.*.items', merge: byId },
    ],
    hold: transactionHold({ onLost }),
  });
  const sent: OpEnvelope[] = [];
  sync.subscribe((env) => sent.push(env));
  return { doc, sync, sent };
};
const inside = (run: () => void) => TestBed.runInInjectionContext(run);
const paths = (env: OpEnvelope) => env.ops.map((op) => op.path.join('.'));

describe('what an open transaction wrote on a synced document', () => {
  it('is shown and kept back, and sent as one envelope once the transaction ends well', () =>
    inside(() => {
      const { doc, sync, sent } = peer('A');
      const txn = createTransaction();
      txn.enter(() => {
        doc.a.set(1);
        doc.b.set(2);
      });
      sync.flush();
      expect(doc()).toEqual({ a: 1, b: 2 });
      expect(sync.holding()).toBe(true);
      expect(sync.snapshot().root).toEqual(START);
      expect(sent).toEqual([]);
      txn.clear();
      expect([sync.holding(), sync.behind(), sent.length]).toEqual([
        false,
        true,
        0,
      ]);
      sync.flush();
      expect(sent.map(paths)).toEqual([['a', 'b']]);
      expect([sync.holding(), sync.behind()]).toEqual([false, false]);
      expect(sync.snapshot().root).toBe(doc());
    }));

  it('goes with an abort, and nothing was ever sent', () =>
    inside(() => {
      const { doc, sync, sent } = peer('A');
      const txn = createTransaction();
      txn.enter(() => doc.a.set(1));
      doc.b.set(5);
      sync.flush();
      expect(sent.map(paths)).toEqual([['b']]);
      txn.restore();
      sync.flush();
      expect(doc()).toEqual({ a: 0, b: 5 });
      expect(sent).toHaveLength(1);
      expect(txn.entries()).toEqual([]);
    }));

  it('hides the write of a peer, and is sent without having seen it', () =>
    inside(() => {
      const one = peer('A');
      const two = peer('B');
      const txn = createTransaction();
      txn.enter(() => one.doc.a.set(1));
      two.doc.a.set(7);
      two.doc.b.set(8);
      two.sync.flush();
      one.sync.receive(two.sent[0]);
      expect(one.doc()).toEqual({ a: 1, b: 8 });
      expect(one.sync.snapshot().root).toEqual({ a: 7, b: 8 });
      txn.clear();
      one.sync.flush();
      expect(one.sent[0].ops.map((op) => op.cites)).toEqual([[]]);
      two.sync.receive(one.sent[0]);
      expect(two.doc()).toEqual(one.doc());
    }));

  it('is kept apart for two transactions, each by its own end', () =>
    inside(() => {
      const { doc, sync, sent } = peer('A');
      const [one, two] = [createTransaction(), createTransaction()];
      one.enter(() => doc.a.set(1));
      two.enter(() => doc.b.set(2));
      one.restore();
      two.clear();
      sync.flush();
      expect(doc()).toEqual({ a: 0, b: 2 });
      expect(sent.map(paths)).toEqual([['b']]);
    }));

  it('is sent by every sync of the document', () =>
    inside(() => {
      const one = peer('A');
      const two = peer('B', {}, one.doc);
      const txn = createTransaction();
      txn.enter(() => one.doc.a.set(1));
      one.sync.flush();
      two.sync.flush();
      expect([one.sent, two.sent]).toEqual([[], []]);
      txn.clear();
      one.sync.flush();
      two.sync.flush();
      expect([one.sent.map(paths), two.sent.map(paths)]).toEqual([
        [['a']],
        [['a']],
      ]);
    }));

  it('goes on being pending when it could not be sent', () =>
    inside(() => {
      let isBroken = false;
      let time = 1;
      const { doc, sync, sent } = peer('A', {
        clock: {
          next: () => {
            if (isBroken) throw new Error('no time');
            return { p: time++, l: 0 };
          },
          observe: () => undefined,
        } as unknown as OpSyncOptions['clock'],
      });
      const txn = createTransaction();
      txn.enter(() => doc.a.set(1));
      isBroken = true;
      txn.clear();
      expect(() => sync.flush()).toThrow('no time');
      expect([doc().a, sync.behind(), sent.length]).toEqual([1, true, 0]);
      isBroken = false;
      sync.flush();
      expect([sent.map(paths), sync.behind()]).toEqual([[['a']], false]);
    }));

  it('takes a write of the signal itself, inside a transaction and outside one', () =>
    inside(() => {
      const source = signal<Doc>(START);
      const sync = opSync(source, {
        origin: 'A',
        writer: 'A',
        policyVersion: 0,
        injector: TestBed.inject(Injector),
        hold: transactionHold(),
      });
      const sent: OpEnvelope[] = [];
      sync.subscribe((env) => sent.push(env));
      const txn = createTransaction();
      txn.set(source, { a: 1, b: 0 });
      source.set({ a: 1, b: 3 });
      sync.flush();
      expect(sent.map(paths)).toEqual([['b']]);
      txn.restore();
      expect(source()).toEqual({ a: 0, b: 3 });
    }));

  it('keeps what it wrote before the sync came the old way', () =>
    inside(() => {
      const doc = store<Doc>(START);
      const txn = createTransaction();
      txn.enter(() => doc.a.set(1));
      const { sync, sent } = peer('A', {}, doc);
      txn.enter(() => doc.b.set(2));
      sync.flush();
      expect(sent).toEqual([]);
      txn.restore();
      expect(doc()).toEqual(START);
    }));

  it('goes out as the transaction ends: what the app reads then is what it is to stay', () =>
    inside(() => {
      const [one, two] = [rowsPeer('A'), rowsPeer('B')];
      const txn = createTransaction();
      txn.enter(() => one.doc.rows[1].v.set(5));
      two.doc.rows.set([{ id: 1, v: 0 }]);
      two.sync.flush();
      one.sync.receive(two.sent[0]);
      expect(one.doc.rows()).toEqual([{ id: 1, v: 0 }]);
      txn.clear();
      // the edited row is back, and a list written from what is read has it
      expect(one.doc.rows()).toEqual([
        { id: 1, v: 0 },
        { id: 2, v: 5 },
      ]);
      one.doc.rows.set([...one.doc.rows(), { id: 3, v: 0 }]);
      one.sync.flush();
      one.sent.forEach((env) => two.sync.receive(env));
      expect(one.doc().rows.map((row) => row.id)).toEqual([1, 2, 3]);
      expect(two.doc()).toEqual(one.doc());
    }));

  it('waits for the next call when the transaction ends in code that is only asked', () =>
    inside(() => {
      const txn = createTransaction();
      let time = 1;
      const { doc, sync, sent } = peer('A', {
        clock: {
          next: () => {
            txn.clear();
            return { p: time++, l: 0 };
          },
          observe: () => undefined,
        } as unknown as OpSyncOptions['clock'],
      });
      txn.enter(() => doc.a.set(1));
      doc.b.set(2);
      expect(sync.behind()).toBe(true);
      sync.flush();
      sync.flush();
      expect(sent.map(paths)).toEqual([['b'], ['a']]);
      expect([sync.holding(), sync.behind()]).toEqual([false, false]);
    }));

  describe('once the last sync has left', () => {
    const left = () => {
      const one = peer('A');
      const txn = createTransaction();
      txn.enter(() => one.doc.a.set(1));
      one.doc.b.set(5);
      one.sync.destroy();
      expect(one.doc()).toEqual({ a: 1, b: 5 });
      expect([one.sync.holding(), one.sync.behind()]).toEqual([false, false]);
      expect(one.sent.map(paths)).toEqual([['b']]);
      return { ...one, txn };
    };
    const isLetGo = (root: object) => writeHoldOf(root) === undefined;

    it('stays shown, and a good end leaves it', () =>
      inside(() => {
        const { doc, txn, sent } = left();
        doc.b.set(6);
        txn.clear();
        expect(doc()).toEqual({ a: 1, b: 6 });
        doc.a.set(2);
        expect(doc()).toEqual({ a: 2, b: 6 });
        expect(sent).toHaveLength(1);
      }));

    it('goes with an abort, and with nothing else', () =>
      inside(() => {
        const { doc, txn, sent } = left();
        doc.b.set(6);
        txn.restore();
        expect(doc()).toEqual({ a: 0, b: 6 });
        expect(sent).toHaveLength(1);
      }));

    it('is let go with the end of the last transaction', () =>
      inside(() => {
        const source = signal<Doc>(START);
        const { sync } = peer('A', {}, source as never);
        const [one, two] = [createTransaction(), createTransaction()];
        one.set(source, { a: 1, b: 0 });
        sync.destroy();
        two.set(source, { a: 1, b: 2 });
        one.restore();
        expect(source()).toEqual({ a: 0, b: 2 });
        expect(isLetGo(source)).toBe(false);
        two.clear();
        expect(isLetGo(source)).toBe(true);
        expect(source()).toEqual({ a: 0, b: 2 });
        const again = peer('B', {}, source as never);
        const three = createTransaction();
        three.set(source, { a: 3, b: 2 });
        expect([again.sync.holding(), isLetGo(source)]).toEqual([true, false]);
        three.restore();
      }));

    it('is joined by a sync that comes meanwhile, which starts from the settled document', () =>
      inside(() => {
        const { doc, txn } = left();
        const two = peer('B', {}, doc);
        expect(two.sync.snapshot().root).toEqual({ a: 0, b: 5 });
        expect(two.sync.holding()).toBe(true);
        two.sync.flush();
        expect(two.sent).toEqual([]);
        txn.clear();
        two.sync.flush();
        expect(two.sent.map(paths)).toEqual([['a']]);
        expect(doc()).toEqual({ a: 1, b: 5 });
      }));
  });

  it('leaves an edit alone that was made once nothing was held, though its own were lost', () =>
    inside(() => {
      const told: LostWrite[] = [];
      const { doc, sync, sent } = rowsPeer('A', (lost) => told.push(lost));
      const [one, two] = [createTransaction(), createTransaction()];
      one.enter(() => doc.rows[0].id.set(5));
      two.enter(() => doc.rows[1].v.set(4));
      one.restore();
      doc.rows[0].v.set(6);
      sync.flush();
      two.clear();
      sync.flush();
      expect(doc.rows()).toEqual([
        { id: 1, v: 6 },
        { id: 2, v: 0 },
      ]);
      expect(sent).toHaveLength(1);
      expect(told).toEqual([
        {
          places: [{ path: ['rows', { key: 2 }, 'v'], value: 4 }],
          why: 'dropped',
        },
      ]);
    }));

  describe('goes out before whatever is called next, when it could not go out at the end', () => {
    /** `a` is owed: its transaction ended while `b` was being sent. */
    const owed = () => {
      const txn = createTransaction();
      let time = 1;
      const one = peer('A', {
        clock: {
          next: () => {
            txn.clear();
            return { p: time++, l: 0 };
          },
          observe: () => undefined,
        } as unknown as OpSyncOptions['clock'],
      });
      txn.enter(() => one.doc.a.set(1));
      one.doc.b.set(2);
      return one;
    };
    const told = ({ sent }: { sent: OpEnvelope[] }) =>
      sent.map(({ version, ops }) => [
        version,
        ...ops.map((op) => `${op.path} ${(op as { next?: unknown }).next}`),
      ]);

    it('a write', () =>
      inside(() => {
        const one = owed();
        one.doc.a.set(9);
        one.sync.flush();
        expect(told(one)).toEqual([
          [1, 'b 2'],
          [2, 'a 1'],
          [3, 'a 9'],
        ]);
      }));

    it('a receive', () =>
      inside(() => {
        const [one, two] = [owed(), peer('B')];
        two.doc.a.set(7);
        two.sync.flush();
        one.sync.receive(two.sent[0]);
        one.sync.flush();
        expect(one.sent[1].ops[0]).toMatchObject({ next: 1, prev: 0 });
      }));

    it('a restore', () =>
      inside(() => {
        const old = peer('A');
        old.doc.a.set(4);
        old.sync.flush();
        const one = owed();
        one.sync.restore([{ ...old.sent[0], version: 5 }]);
        one.sync.flush();
        expect(told(one)).toEqual([
          [1, 'b 2'],
          [2, 'a 1'],
        ]);
      }));

    it('a destroy', () =>
      inside(() => {
        const one = owed();
        one.sync.destroy();
        expect(told(one)).toEqual([
          [1, 'b 2'],
          [2, 'a 1'],
        ]);
      }));
  });

  it('is sent by each sync as that one had seen the document', () =>
    inside(() => {
      const [one, far] = [peer('A'), peer('B')];
      for (const b of [1, 2, 3, 4]) {
        far.doc.b.set(b);
        far.sync.flush();
      }
      far.sent.forEach((env) => one.sync.receive(env));
      const two = peer('C', {}, one.doc);
      two.sync.hydrate(far.sync.snapshot());
      const txn = createTransaction();
      txn.enter(() => one.doc.a.set(1));
      far.doc.a.set(7);
      far.sync.flush();
      one.sync.receive(far.sent[4]);
      two.sync.receive(far.sent[4]);
      txn.clear();
      for (const { sync, sent } of [one, two]) {
        sync.flush();
        const op = sent.at(-1)?.ops.find(({ path }) => path[0] === 'a');
        expect(op?.cites?.filter(({ origin }) => origin === 'B')).toEqual([]);
      }
    }));

  it('keeps the epoch its author had seen, when what had it was replaced unseen', () =>
    inside(() => {
      const [one, two] = [peer('A'), peer('B')];
      two.sync.override(() => two.doc.a.set(7));
      two.sync.flush();
      one.sync.receive(two.sent[0]);
      const txn = createTransaction();
      txn.enter(() => one.doc.a.set(1));
      two.doc.a.set(8);
      two.sync.flush();
      one.sync.receive(two.sent[1]);
      txn.clear();
      one.sync.flush();
      expect(one.sent[0].ops[0]).toMatchObject({ epoch: 1, cites: [] });
    }));

  it('is told by the driver of the app, with no call of its own', () =>
    inside(() => {
      const injector = TestBed.inject(Injector);
      const { doc, sent } = peer('A', {
        driver: (run) => effect(run, { injector }),
      });
      const txn = createTransaction();
      txn.enter(() => doc.a.set(1));
      TestBed.tick();
      expect(sent).toEqual([]);
      txn.clear();
      TestBed.tick();
      expect(sent.map(paths)).toEqual([['a']]);
    }));

  it('is not tried again by a tick alone once it could not be sent', () =>
    inside(() => {
      let asked = 0;
      const { doc, sync } = peer('A', {
        clock: {
          next: () => {
            asked++;
            throw new Error('no time');
          },
          observe: () => undefined,
        } as unknown as OpSyncOptions['clock'],
      });
      TestBed.tick();
      const txn = createTransaction();
      txn.enter(() => doc.a.set(1));
      txn.clear();
      expect(() => sync.flush()).toThrow('no time');
      const before = asked;
      for (let i = 0; i < 5; i++)
        try {
          TestBed.tick();
        } catch {
          // the tick that follows the end itself may try
        }
      expect(asked - before).toBeLessThanOrEqual(1);
    }));

  it('stays as it was when the document does not take what came in under it', () =>
    inside(() => {
      const source = signal<Doc>(START, { equal: (x, y) => x.a === y.a });
      const one = peer('A', {}, source as never);
      const two = peer('B');
      const txn = createTransaction();
      txn.set(source, { a: 1, b: 0 });
      two.doc.b.set(7);
      two.sync.flush();
      expect(() => one.sync.receive(two.sent[0])).toThrow('did not take');
      expect(one.sync.snapshot().root).toEqual(START);
      txn.clear();
      one.sync.flush();
      expect(one.sent.map(paths)).toEqual([['a']]);
      expect(source()).toEqual({ a: 1, b: 0 });
    }));

  describe('with keys', () => {
    it('goes on telling the rows apart by key when the sync that knew it has left', () =>
      inside(() => {
        const one = rowsPeer('A');
        const plain = opSync(one.doc, {
          origin: 'C',
          writer: 'C',
          policyVersion: 0,
          injector: TestBed.inject(Injector),
          hold: transactionHold(),
        });
        const two = rowsPeer('B');
        const txn = createTransaction();
        txn.enter(() => one.doc.rows[1].v.set(5));
        one.sync.destroy();
        // by their content row 4 would be the one that was edited
        two.doc.rows.set([
          { id: 4, v: 0 },
          { id: 2, v: 8 },
          { id: 1, v: 0 },
        ]);
        two.sync.flush();
        plain.receive(two.sent[0]);
        expect(one.doc.rows()).toEqual([
          { id: 4, v: 0 },
          { id: 2, v: 5 },
          { id: 1, v: 0 },
        ]);
        txn.restore();
        plain.destroy();
      }));

    const nested = (): Rows => ({
      rows: [
        { id: 1, v: 0, items: [{ id: 1, n: 0 }] },
        {
          id: 2,
          v: 0,
          items: [
            { id: 1, n: 0 },
            { id: 2, n: 0 },
          ],
        },
      ],
    });

    it('finds an item of a row by its key, also when a peer has moved both', () =>
      inside(() => {
        const told: LostWrite[] = [];
        const one = rowsPeer('A', (lost) => told.push(lost), nested());
        const two = rowsPeer('B', undefined, nested());
        const txn = createTransaction();
        txn.enter(() => one.doc.rows[1].items?.[1].n.set(5));
        const [first, second] = two.doc.rows();
        const items = [{ id: 2, n: 0 }];
        two.doc.rows.set([{ ...second, items }, first]);
        two.sync.flush();
        one.sync.receive(two.sent[0]);
        const wanted = [{ id: 2, v: 0, items: [{ id: 2, n: 5 }] }, first];
        expect(one.doc.rows()).toEqual(wanted);
        txn.clear();
        one.sync.flush();
        one.sent.forEach((env) => two.sync.receive(env));
        expect([one.doc.rows(), two.doc.rows()]).toEqual([wanted, wanted]);
        expect(told).toEqual([]);
      }));

    it('names an item of a row that was lost, with its value', () =>
      inside(() => {
        const told: LostWrite[] = [];
        const { doc } = rowsPeer('A', (lost) => told.push(lost), nested());
        const txn = createTransaction();
        txn.enter(() =>
          doc.rows[0].items?.set([
            { id: 1, n: 0 },
            { id: 7, n: 0 },
          ]),
        );
        doc.rows[0].items?.[1].n.set(3);
        txn.restore();
        expect(told).toEqual([
          {
            places: [
              {
                path: ['rows', { key: 1 }, 'items', { key: 7 }, 'n'],
                value: 3,
              },
            ],
            why: 'dropped',
          },
        ]);
      }));

    it('keeps a row put in under a key when another row gets that key back', () =>
      inside(() => {
        const [one, two] = [rowsPeer('A'), rowsPeer('B')];
        const [rename, put] = [createTransaction(), createTransaction()];
        const { rows } = one.doc;
        rename.enter(() =>
          rows.set(rows().map((row) => (row.id === 1 ? { id: 5, v: 1 } : row))),
        );
        put.enter(() => rows.set([{ id: 1, v: 9 }, ...rows()]));
        rename.enter(() =>
          rows[rows().findIndex(({ id }) => id === 5)].id.set(1),
        );
        rename.clear();
        put.clear();
        one.sync.flush();
        one.sent.forEach((env) => two.sync.receive(env));
        expect(rows()).toContainEqual({ id: 1, v: 9 });
        expect(two.doc.rows()).toEqual(rows());
      }));

    const renamed = () => {
      const told: LostWrite[] = [];
      const start: Rows = { rows: [], named: { a: { n: 0 } } };
      const one = rowsPeer('A', (lost) => told.push(lost), start);
      const two = rowsPeer('B', undefined, start);
      const [edit, rename] = [createTransaction(), createTransaction()];
      edit.enter(() => one.doc.named?.['a'].n.set(5));
      rename.enter(() => one.doc.named?.set({ b: { n: 5 } }));
      return { one, two, edit, rename, told };
    };

    it('sends a value of a record under its new name, out under the old one', () =>
      inside(() => {
        const { one, two, edit, rename, told } = renamed();
        rename.clear();
        one.sync.flush();
        expect([one.sent.length, one.sync.behind()]).toEqual([0, true]);
        edit.clear();
        one.sync.flush();
        one.sent.forEach((env) => two.sync.receive(env));
        expect(one.doc().named).toEqual({ b: { n: 5 } });
        expect(two.doc()).toEqual(one.doc());
        expect(told).toEqual([]);
      }));

    it('tells one loss for a value that got another name', () =>
      inside(() => {
        const { one, edit, rename, told } = renamed();
        edit.restore();
        rename.clear();
        one.sync.flush();
        expect([one.doc().named, one.sent]).toEqual([{ a: { n: 0 } }, []]);
        expect(told).toEqual([
          {
            places: [
              { path: ['named', 'a'] },
              { path: ['named', 'b'], value: { n: 5 } },
            ],
            why: 'dropped',
          },
        ]);
      }));
  });

  describe('and the other calls inside an open transaction', () => {
    const cites = (env: OpEnvelope) =>
      env.ops.map((op) => op.cites?.map((c) => `${c.origin}${env.version}`));
    /** A has `a` written in a transaction, over a write of B it has not seen. */
    const overB = () => {
      const [one, two] = [peer('A'), peer('B')];
      const txn = createTransaction();
      txn.enter(() => one.doc.a.set(1));
      two.doc.a.set(7);
      two.sync.flush();
      one.sync.receive(two.sent[0]);
      return { one, two, txn };
    };
    const settledIn = ({ sync }: { sync: OpSync<Doc> }) => sync.snapshot().root;

    it('emitOps is sent at once, under what is held, and an abort takes nothing of it back', () =>
      inside(() => {
        const { one, two, txn } = overB();
        txn.enter(() =>
          one.sync.emitOps([
            { kind: 'set', path: ['a'], next: 3 },
            { kind: 'set', path: ['b'], next: 4 },
          ]),
        );
        one.sync.flush();
        expect(one.sent.map(paths)).toEqual([['a', 'b']]);
        // B's write at `a` was hidden: it is not replaced unseen
        expect(cites(one.sent[0])).toEqual([[], []]);
        expect(one.doc()).toEqual({ a: 1, b: 4 });
        txn.restore();
        one.sync.flush();
        expect(one.sent).toHaveLength(1);
        two.sync.receive(one.sent[0]);
        expect(one.doc()).toEqual({ a: 3, b: 4 });
        expect(two.doc()).toEqual(one.doc());
      }));

    it('a clear in emitOps goes out with it', () =>
      inside(() => {
        const one = peer('A');
        one.doc.b.set(1);
        one.sync.flush();
        const txn = createTransaction();
        txn.enter(() => one.doc.a.set(1));
        one.sync.emitOps([
          { kind: 'clear', path: ['b'] },
          { kind: 'set', path: ['a'], next: 2 },
        ]);
        one.sync.flush();
        expect(one.sent[1].ops.map(({ kind }) => kind)).toEqual([
          'clear',
          'set',
        ]);
        expect(one.sync.liveAt(['b']).map(({ kind }) => kind)).toEqual([
          'clear',
        ]);
        txn.clear();
      }));

    it('a seed carries the settled document, and what is held stays above it', () =>
      inside(() => {
        const { one, txn } = overB();
        txn.enter(() => one.sync.seed());
        one.sync.flush();
        expect(one.sent[0].seed).toBe(true);
        expect(one.sent[0].ops[0]).toMatchObject({ next: { a: 7, b: 0 } });
        expect(one.doc()).toEqual({ a: 1, b: 0 });
        txn.clear();
        one.sync.flush();
        expect(one.sent.slice(1).map(paths)).toEqual([['a']]);
      }));

    it('a restored tail lies under what is held', () =>
      inside(() => {
        const old = peer('A');
        old.doc.set({ a: 4, b: 4 });
        old.sync.flush();
        const one = peer('A');
        const txn = createTransaction();
        txn.enter(() => {
          one.doc.a.set(1);
          one.sync.restore(old.sent);
        });
        expect(one.doc()).toEqual({ a: 1, b: 4 });
        expect(settledIn(one)).toEqual({ a: 4, b: 4 });
        txn.restore();
        one.sync.flush();
        expect(one.doc()).toEqual({ a: 4, b: 4 });
        expect(one.sent).toEqual([]);
        expect(one.sync.versionOf('A')).toBe(1);
      }));

    it('adopt names the instance of what is sent at the end', () =>
      inside(() => {
        const { one, txn } = overB();
        txn.enter(() => one.sync.adopt('next'));
        expect(one.doc().a).toBe(1);
        expect(one.sync.holding()).toBe(true);
        txn.clear();
        one.sync.flush();
        expect(one.sent.map(({ instance }) => instance)).toEqual(['next']);
      }));

    it('the commit of a fork is sent as the transaction ends well, citing what the fork had seen', () =>
      inside(() => {
        for (const isAborted of [false, true]) {
          const [one, two] = [peer('A'), peer('B')];
          const fork = syncedFork(one.sync, one.doc);
          fork.store.a.set(1);
          two.doc.a.set(7);
          two.sync.flush();
          one.sync.receive(two.sent[0]);
          const txn = createTransaction();
          txn.enter(() => fork.commit());
          one.sync.flush();
          expect([one.doc().a, one.sent.length]).toEqual([1, 0]);
          if (isAborted) txn.restore();
          else txn.clear();
          one.sync.flush();
          expect(one.sent.map(cites)).toEqual(isAborted ? [] : [[[]]]);
          expect(one.doc().a).toBe(isAborted ? 7 : 1);
          expect(fork.store.a()).toBe(1);
        }
      }));

    it('a fork that is rebased on what is held has seen that, and not what it hides', () =>
      inside(() => {
        const { one, two, txn } = overB();
        const fork = syncedFork(one.sync, one.doc);
        txn.enter(() => fork.rebase());
        fork.store.a.set(2);
        fork.commit();
        txn.clear();
        one.sync.flush();
        expect(one.sent.flatMap((env) => cites(env).flat(2))).not.toContain(
          'B1',
        );
        one.sent.forEach((env) => two.sync.receive(env));
        expect(one.doc().a).toBe(2);
        expect(two.doc()).toEqual(one.doc());
      }));

    it('a scope of one of two syncs is a scope for that one alone', () =>
      inside(() => {
        const one = peer('A');
        const two = peer('C', {}, one.doc);
        const far = peer('B');
        const frontier = one.sync.captureFrontier();
        const txn = createTransaction();
        txn.enter(() => one.doc.b.set(1));
        far.doc.b.set(7);
        far.sync.flush();
        one.sync.receive(far.sent[0]);
        two.sync.flush();
        two.sync.receive(far.sent[0]);
        // 7 is shown nowhere: neither sync may say that the author of 8 had seen it
        one.sync.commitScope(frontier, () => one.doc.b.set(8));
        one.sync.flush();
        two.sync.flush();
        const bOf = ({ sent }: { sent: OpEnvelope[] }) =>
          sent.flatMap((env) =>
            env.ops
              .filter((op) => op.path[0] === 'b')
              .map((op) => op.cites?.map((c) => c.origin)),
          );
        expect(bOf(one).flat()).not.toContain('B');
        expect(bOf(two).at(-1)).not.toContain('B');
        expect(one.doc().b).toBe(8);
        txn.restore();
      }));
  });

  describe('what is lost', () => {
    const lostIn = (onLost?: TransactionHoldOptions['onLost']) => {
      const one = peer('A', { hold: transactionHold({ onLost }) });
      const txn = createTransaction();
      txn.enter(() => one.doc.r.set({ x: 1 }));
      one.doc.r.y.set(2 as never);
      txn.restore();
      return one;
    };

    it('is told once, with its place, its value and the reason', () =>
      inside(() => {
        const told: LostWrite[] = [];
        const { doc, sync, sent } = lostIn((lost) => told.push(lost));
        expect(told).toEqual([
          { places: [{ path: ['r', 'y'], value: 2 }], why: 'dropped' },
        ]);
        sync.flush();
        expect([sent, doc()]).toEqual([[], START]);
      }));

    it('may be written again from the hook', () =>
      inside(() => {
        const { doc, sync, sent } = peer('A');
        const again = opSync(doc, {
          origin: 'C',
          writer: 'C',
          policyVersion: 0,
          injector: TestBed.inject(Injector),
          hold: transactionHold({ onLost: () => doc.b.set(9) }),
        });
        const txn = createTransaction();
        txn.enter(() => doc.r.set({ x: 1 }));
        doc.r.y.set(2 as never);
        txn.restore();
        sync.flush();
        again.flush();
        expect(doc()).toEqual({ a: 0, b: 9 });
        expect(sent.map(paths)).toEqual([['b']]);
      }));

    it('is a warning in dev mode when no hook is given', () =>
      inside(() => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => void 0);
        lostIn();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain('["r","y"]');
        warn.mockClear();
        lostIn(() => undefined);
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
      }));
  });

  it('is read by isHolding, from any node, also where nothing is synced', () =>
    inside(() => {
      const { doc, sync } = peer('A');
      const isHeld = computed(() => isHolding(doc.b));
      const txn = createTransaction();
      expect([isHeld(), isHolding(store({ a: 1 }))]).toEqual([false, false]);
      txn.enter(() => doc.a.set(1));
      expect(isHeld()).toBe(true);
      sync.destroy();
      expect(isHeld()).toBe(false);
      txn.clear();
    }));
});
