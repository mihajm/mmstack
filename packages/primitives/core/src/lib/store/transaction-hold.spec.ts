import {
  Injector,
  isDevMode,
  signal,
  type WritableSignal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { writeHoldOf } from '../concurrent/active-transaction';
import { pausableSignal } from '../concurrent/pausable';
import { createTransaction } from '../concurrent/transaction';
import { derived } from '../derived';
import { isHolding } from './is-settled';
import {
  type OpEnvelope,
  type OpSync,
  opSync,
  type OpSyncOptions,
} from './op-sync';
import { extendStore, mutableStore, store, toStore } from './store';
import { transactionHold } from './transaction-hold';
import { type LostWrite } from './txn-hold-document';

type Doc = { a: number; b: number; r?: { x: number; y?: number } };
const START: Doc = { a: 0, b: 0 };

const synced = (
  source: unknown,
  opt: Partial<OpSyncOptions> = {},
): { sync: OpSync<Doc>; sent: OpEnvelope[] } => {
  const sync = opSync(source as WritableSignal<Doc>, {
    writer: 'w',
    injector: TestBed.inject(Injector),
    ...opt,
  });
  const sent: OpEnvelope[] = [];
  sync.subscribe((env) => sent.push(env));
  return { sync, sent };
};
const inside = (run: () => void) => () => TestBed.runInInjectionContext(run);
const writes = (sent: readonly OpEnvelope[]) =>
  sent.map(({ ops }) =>
    ops.map((op) => [op.path.join('.'), 'next' in op ? op.next : undefined]),
  );
const held = () => ({ hold: transactionHold() });

let warn: ReturnType<typeof vi.spyOn>;
// a mutable store under a sync has a warning of its own, about something else
const warnings = (): string[] =>
  warn.mock.calls
    .map((call: readonly unknown[]) => String(call[0]))
    .filter((text: string) => !text.includes('opLog observes'));
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

describe('a sync with no hold', () => {
  it.each([{ hold: undefined }, { hold: false as const }])(
    'sends what a transaction writes at once, and the undo after an abort: $hold',
    ({ hold }) =>
      inside(() => {
        const doc = store<Doc>(START);
        const { sync, sent } = synced(doc, { hold });
        const txn = createTransaction();
        txn.enter(() => doc.a.set(1));
        expect([sync.holding(), isHolding(doc)]).toEqual([false, false]);
        sync.flush();
        expect(writes(sent)).toEqual([[['a', 1]]]);
        txn.restore();
        sync.flush();
        expect(writes(sent)).toEqual([[['a', 1]], [['a', 0]]]);
        expect([doc(), sync.holding()]).toEqual([START, false]);
      })(),
  );
});

describe('the hold given to several syncs', () => {
  const lose = (doc: ReturnType<typeof store<Doc>>) => {
    const txn = createTransaction();
    txn.enter(() => doc.r.set({ x: 1 }));
    doc.r.y.set(2 as never);
    txn.restore();
  };

  it(
    'of one store: they hold as one, and a lost write is told once',
    inside(() => {
      const told: LostWrite[] = [];
      const hold = transactionHold({ onLost: (lost) => told.push(lost) });
      const doc = store<Doc>(START);
      const one = synced(doc, { hold });
      const two = synced(doc, { hold });
      const txn = createTransaction();
      txn.enter(() => doc.a.set(1));
      one.sync.flush();
      two.sync.flush();
      expect([one.sent, two.sent]).toEqual([[], []]);
      txn.clear();
      one.sync.flush();
      two.sync.flush();
      expect([writes(one.sent), writes(two.sent)]).toEqual([
        [[['a', 1]]],
        [[['a', 1]]],
      ]);
      lose(doc);
      expect(told.length).toBe(1);
      one.sync.destroy();
      lose(doc);
      expect(told.length).toBe(2);
      expect(warnings()).toEqual([]);
    }),
  );

  it(
    'of one store, each with a hook of its own: both are told',
    inside(() => {
      const told: string[] = [];
      const doc = store<Doc>(START);
      for (const name of ['one', 'two'])
        synced(doc, {
          hold: transactionHold({ onLost: () => told.push(name) }),
        });
      lose(doc);
      expect(told).toEqual(['one', 'two']);
    }),
  );

  it(
    'of two stores: each holds for itself',
    inside(() => {
      const told: LostWrite[] = [];
      const hold = transactionHold({ onLost: (lost) => told.push(lost) });
      const docs = [store<Doc>(START), store<Doc>(START)];
      const [one, two] = docs.map((doc) => synced(doc, { hold }).sync);
      const txn = createTransaction();
      txn.enter(() => docs[0].a.set(1));
      expect([one.holding(), two.holding()]).toEqual([true, false]);
      txn.clear();
      docs.forEach(lose);
      expect(told.length).toBe(2);
    }),
  );
});

describe('the warning in dev mode', () => {
  const write = (doc: ReturnType<typeof store<Doc>>) => {
    const txn = createTransaction();
    txn.enter(() => doc.a.update((a) => a + 1));
    txn.clear();
  };

  it(
    'comes once for a store, as a transaction first writes it, and names the line to add',
    inside(() => {
      const doc = store<Doc>(START);
      synced(doc);
      doc.a.set(5);
      expect(warnings()).toEqual([]);
      write(doc);
      write(doc);
      synced(doc);
      write(doc);
      expect(warnings()).toEqual([
        expect.stringMatching(
          /sent at once.*abort sends the undo.*`hold: transactionHold\(\)`.*`hold: false`/,
        ),
      ]);
      const other = store<Doc>(START);
      synced(other);
      write(other);
      expect(warnings().length).toBe(2);
    }),
  );

  it(
    'comes for a write of the signal itself as well',
    inside(() => {
      const source = signal<Doc>(START);
      synced(source);
      createTransaction().set(source, { a: 1, b: 0 });
      expect(warnings().length).toBe(1);
    }),
  );

  it(
    'does not come with a hold, with `hold: false`, or once the sync is gone',
    inside(() => {
      const docs = [held(), { hold: false as const }, {}].map((opt) => {
        const doc = store<Doc>(START);
        return { doc, ...synced(doc, opt) };
      });
      docs[2].sync.destroy();
      for (const { doc } of docs) write(doc);
      expect(warnings()).toEqual([]);
    }),
  );

  it(
    'does not come for what a peer or `emitOps` writes inside a transaction',
    inside(() => {
      const doc = store<Doc>(START);
      const { sync } = synced(doc);
      const far = store<Doc>(START);
      const peer = synced(far, { hold: false });
      far.b.set(4);
      peer.sync.flush();
      const txn = createTransaction();
      txn.enter(() => {
        sync.receive(peer.sent[0]);
        sync.emitOps([{ kind: 'set', path: ['a'], prev: 0, next: 3 }]);
      });
      txn.clear();
      expect(doc()).toEqual({ a: 3, b: 4 });
      expect(warnings()).toEqual([]);
      write(doc);
      expect(warnings().length).toBe(1);
    }),
  );

  it(
    'changes nothing of what the transaction does',
    inside(() => {
      const doc = store<Doc>(START);
      synced(doc);
      const txn = createTransaction();
      txn.set(doc.a as WritableSignal<number>, 1);
      doc.b.set(7);
      txn.enter(() => doc.r.set({ x: 1 }));
      expect(warnings().length).toBe(1);
      txn.restore();
      expect(doc()).toEqual({ a: 0, b: 7 });
    }),
  );

  it(
    'leaves a node recorded that the transaction was told of by hand',
    inside(() => {
      const source = signal<Doc>(START);
      const doc = toStore(source) as ReturnType<typeof store<Doc>>;
      synced(doc);
      const txn = createTransaction();
      txn.record(doc.a as WritableSignal<unknown>);
      source.set({ a: 1, b: 0 });
      txn.restore();
      expect(doc()).toEqual(START);
    }),
  );

  const cannotHold: [string, () => ReturnType<typeof store<Doc>>][] = [
    [
      'derived',
      () => {
        const on = store<{ d: Doc }>({ d: START });
        return toStore(derived(on, 'd')) as never;
      },
    ],
    [
      'pausable',
      () =>
        toStore(pausableSignal<Doc>(START, { pause: signal(false) })) as never,
    ],
    ['mutable', () => mutableStore<Doc>({ ...START }) as never],
    [
      'extendStore',
      () => extendStore(store({ b: 0 }), { a: 0 } as Doc) as never,
    ],
  ];

  it.each(cannotHold)(
    'says of a store that cannot be held, a %s one, that the option does nothing',
    (name, make) =>
      inside(() => {
        const doc = make();
        const { sync, sent } = synced(doc, held());
        expect(warnings()).toEqual([
          expect.stringMatching(/`hold` was given.*cannot keep/),
        ]);
        synced(doc, held());
        write(doc);
        expect(sync.holding()).toBe(false);
        sync.flush();
        // nothing of a mutable store is seen by a sync
        expect(sent.length).toBe(name === 'mutable' ? 0 : 1);
        expect(warnings().length).toBe(1);
      })(),
  );

  it.each(cannotHold)(
    'does not name the option as the way out where it is none: a %s one',
    (_name, make) =>
      inside(() => {
        const doc = make();
        synced(doc);
        write(doc);
        write(doc);
        expect(warnings()).toEqual([
          expect.stringMatching(/sent at once.*cannot keep.*`hold: false`/),
        ]);
        expect(warnings()[0]).not.toContain('add `hold');
      })(),
  );

  it(
    'is not there in production, nor is anything a write would pay for',
    inside(() => {
      const scope = globalThis as { ngDevMode?: unknown };
      const was = scope.ngDevMode;
      scope.ngDevMode = false;
      try {
        expect(isDevMode()).toBe(false);
        const source = signal<Doc>(START);
        const doc = toStore(source) as ReturnType<typeof store<Doc>>;
        synced(doc);
        synced(doc, held()).sync.destroy();
        expect(writeHoldOf(source)).toBeUndefined();
        write(doc);
        synced(cannotHold[2][1](), held());
        expect(warnings()).toEqual([]);
      } finally {
        scope.ngDevMode = was;
      }
    }),
  );
});

describe('two syncs of one store that do not agree on the hold', () => {
  it.each([
    ['held first', true],
    ['held second', false],
  ])('are told of once: %s', (_name, isFirst) =>
    inside(() => {
      const doc = store<Doc>(START);
      synced(doc, isFirst ? held() : {});
      synced(doc, isFirst ? {} : held());
      synced(doc);
      expect(warnings()).toEqual([
        expect.stringContaining('do not agree on `hold`'),
      ]);
    })(),
  );

  it(
    'are told of nothing when none holds',
    inside(() => {
      const doc = store<Doc>(START);
      synced(doc);
      synced(doc, { hold: false });
      expect(warnings()).toEqual([]);
    }),
  );

  /** A store under two syncs, each with a peer of its own on the other end. */
  const pair = (isFirst: boolean) => {
    const doc = store<Doc>(START);
    const link = (hold: OpSyncOptions['hold']) => {
      const here = synced(doc, { hold });
      const far = store<Doc>(START);
      const there = synced(far, { hold });
      return { here, there, far };
    };
    const links = [
      link(isFirst && transactionHold()),
      link(!isFirst && transactionHold()),
    ];
    const carry = () => {
      for (let i = 0; i < 6; i++)
        for (const { here, there } of links) {
          here.sync.flush();
          there.sync.flush();
          for (const env of here.sent.splice(0)) there.sync.receive(env);
          for (const env of there.sent.splice(0)) here.sync.receive(env);
        }
    };
    return { doc, links, carry };
  };

  const steps: [string, (at: ReturnType<typeof pair>) => void][] = [
    ['nothing else', () => undefined],
    ['the writes carried before the end', ({ carry }) => carry()],
    [
      'an edit beside it',
      ({ doc, carry }) => {
        carry();
        doc.b.set(5);
        carry();
      },
    ],
    [
      'an edit of the same value by both peers',
      ({ links, carry }) => {
        links[0].far.a.set(7);
        carry();
        links[1].far.a.set(8);
        carry();
      },
    ],
    [
      'an edit by both peers the store meets only after the end',
      ({ links, carry }) => {
        carry();
        links[0].far.a.set(7);
        links[1].far.r.set({ x: 9 });
      },
    ],
    [
      'an edit in what only the transaction had put there',
      ({ doc, carry }) => {
        doc.r.y.set(3 as never);
        carry();
      },
    ],
  ];

  for (const isAborted of [false, true])
    for (const isFirst of [false, true])
      it.each(steps)(
        `end with the same document everywhere, ${isAborted ? 'after an abort' : 'after a good end'}, ${isFirst ? 'the first' : 'the second'} holding, with %s`,
        (_name, step) =>
          inside(() => {
            const at = pair(isFirst);
            const txn = createTransaction();
            txn.enter(() => {
              at.doc.a.set(1);
              at.doc.r.set({ x: 1 });
            });
            step(at);
            if (isAborted) txn.restore();
            else txn.clear();
            at.carry();
            const shown = at.doc();
            expect(at.links.map(({ far }) => far())).toEqual([shown, shown]);
            expect(at.links.map(({ here }) => here.sync.behind())).toEqual([
              false,
              false,
            ]);
            expect(isHolding(at.doc)).toBe(false);
          })(),
      );
});
