/**
 * What a client with no saved outbox does with its writes when it was away for more cuts than the
 * room keeps an origin for: the room no longer answers for them, so none is sent again.
 */
import type { ServerMsg } from '@mmstack/mesh-protocol';
import {
  createTransaction,
  transactionHold,
  type LostWrite,
} from '@mmstack/primitives/core';
import { mapJournalStore } from './testing/journal-kv';
import {
  flush,
  hostDoc,
  originsWorld,
  type OriginsClient,
  type OriginsWorld,
} from './testing/origins-world';

type Snapshot = Extract<ServerMsg, { t: 'welcome'; mode: 'snapshot' }>;

const start = async (
  opt: Parameters<typeof originsWorld>[0] = { afterCuts: 1 },
  how: Parameters<OriginsWorld['client']>[1] = {},
) => {
  const w = originsWorld(opt);
  const b = await w.client('b', { saved: mapJournalStore(new Map()) });
  await w.pump();
  const a = await w.client('a', how);
  await w.pump();
  return { w, a, b };
};
const cuts = async (w: OriginsWorld, n = 2): Promise<void> => {
  for (let i = 0; i < n; i++) {
    expect(w.cut()).toBe(true);
    await w.pump();
  }
};
const back = async (w: OriginsWorld, c: OriginsClient): Promise<void> => {
  c.away = 0;
  await w.pump();
};
const told = (c: OriginsClient): string[] =>
  c.verdicts.map((v) => `${v.version} ${v.verdict}`);
const listed = (c: OriginsClient): string[] =>
  c.session.unstored().map((u) => `${u.env.version} ${u.reason}`);

/** `a` has a title in the room whose answer it never got, `b` replaced it, and `a` is away. */
const inFlight = async (opt?: Parameters<typeof originsWorld>[0]) => {
  const s = await start(opt);
  s.a.set('title', 'a1');
  await s.a.sendAll();
  await s.a.leave();
  await s.w.pump();
  s.b.set('title', 'b');
  await s.w.pump();
  return s;
};
/** Another passing origin comes, is replaced and goes: two cuts later it is dropped. */
const passerBy = async (w: OriginsWorld, b: OriginsClient): Promise<void> => {
  const o = await w.client('o');
  await w.pump();
  o.set('other', 'o1');
  await w.pump();
  await o.leave();
  b.set('other', 'b1');
  await w.pump();
};
/** Changes the snapshot welcome that answers `c`, before it is read. */
const answered = async (
  c: OriginsClient,
  change: (m: Snapshot) => Partial<Record<keyof Snapshot, unknown>>,
): Promise<void> => {
  c.away = 0;
  c.reconnect();
  await c.sendAll();
  const { down } = c.link();
  const at = down.findIndex((m) => m.t === 'welcome' && m.mode === 'snapshot');
  expect(at).toBeGreaterThanOrEqual(0);
  const m = down[at] as Snapshot;
  down[at] = { ...m, ...change(m) } as ServerMsg;
};

describe('a client that was away past the floor, with a sent write unanswered', () => {
  it('sends nothing again and is told of every write, the ones made while away too', async () => {
    const { w, a, b } = await inFlight();
    a.set('other', 'while away');
    await flush();
    const waiting = a.session.whenAcked().then(
      () => 'acked',
      (e: Error) => e.message,
    );
    await cuts(w);
    expect(a.welcome()?.index).toBe(0);
    await back(w, a);
    expect(a.welcome()).toMatchObject({ index: 2, floor: 1, receipts: {} });
    expect(told(a)).toEqual(['1 expired', '2 expired']);
    expect(listed(a)).toEqual(['1 expired', '2 expired']);
    expect(await waiting).toContain('expired');
    expect(w.admitted(a)).toEqual([1]);
    expect(a.doc()).toEqual(b.doc());
    expect(b.doc()).toMatchObject({ title: 'b', other: 'i' });

    a.set('other', 'new');
    await w.pump();
    expect(b.doc().other).toBe('new');
    expect(w.admitted(a)).toEqual([1, 3]);
    expect(w.faults).toEqual([]);
  });

  it('a write the room refused, below one it took, does not land when the room would take it later', async () => {
    const { w, a, b } = await start();
    a.sync.override(() => a.doc.other.set('refused then'));
    a.sync.flush();
    a.set('title', 'a2');
    await a.sendAll();
    await a.leave();
    await w.pump();
    expect(w.admitted(a)).toEqual([2]);
    b.set('title', 'b');
    await w.pump();
    await cuts(w);
    w.allowBumps(true);
    await back(w, a);
    expect(told(a)).toEqual(['1 expired', '2 expired']);
    expect(w.admitted(a)).toEqual([2]);
    expect(b.doc().other).toBe('i');
    expect(w.faults).toEqual([]);
  });

  it('a row in flight and a field of it set while away go together', async () => {
    const { w, a, b } = await start();
    await passerBy(w, b);
    a.set('items', { row: { n: 1 } });
    await flush();
    a.link().up.length = 0;
    await a.leave();
    a.doc.items['row'].m.set(5);
    a.sync.flush();
    await flush();
    await cuts(w);
    await back(w, a);
    expect(told(a)).toEqual(['1 expired', '2 expired']);
    expect(w.admitted(a)).toEqual([]);
    expect(b.doc().items).toEqual({});
    expect(a.doc().items).toEqual({});
    expect(w.faults).toEqual([]);
  });

  it('what was sent is remembered over a connection that died before its welcome', async () => {
    const { w, a } = await inFlight();
    await cuts(w);
    a.reconnect();
    await a.leave();
    await back(w, a);
    expect(told(a)).toEqual(['1 expired']);
    expect(w.admitted(a)).toEqual([1]);
    expect(w.faults).toEqual([]);
  });

  it('a pending seed is fenced, and what it parks expires', async () => {
    const w = originsWorld({ afterCuts: 1 });
    const s = await w.client('s');
    s.link().toRelay();
    s.link().toClient();
    await s.sendAll();
    s.set('title', 'behind the seed');
    await flush();
    await s.leave();
    const b = await w.client('b', { saved: mapJournalStore(new Map()) });
    await w.pump();
    expect(w.cut(hostDoc(w.now()))).toBe(true);
    await w.pump();
    await cuts(w);
    await back(w, s);
    expect(told(s)).toEqual(['1 fenced', '2 expired']);
    expect(w.admitted(s)).toEqual([1]);
    expect(s.doc()).toEqual(b.doc());
    expect(w.faults).toEqual([]);
  });

  it('its own seed alone is fenced, and nobody is told of a lost write', async () => {
    const w = originsWorld({ afterCuts: 1 });
    const s = await w.client('s');
    s.link().toRelay();
    s.link().toClient();
    await s.sendAll();
    const waiting = s.session.whenAcked();
    await s.leave();
    await w.client('b', { saved: mapJournalStore(new Map()) });
    await w.pump();
    w.cut(hostDoc(w.now()));
    await w.pump();
    await cuts(w);
    await back(w, s);
    expect(told(s)).toEqual(['1 fenced']);
    expect(listed(s)).toEqual([]);
    await expect(waiting).resolves.toBeUndefined();
  });

  /** `a` seeds a new room with a write it had sent to the old one in the seed, and loses to `b`. */
  const lostSeed = async (isSent: boolean) => {
    const { w, a, b } = await start();
    if (isSent) {
      a.set('title', 'a1');
      await a.sendAll();
    }
    await w.anew();
    a.reconnect();
    a.link().toRelay();
    b.reconnect();
    await b.sendAll();
    a.link().toClient();
    await flush();
    b.away = 0;
    while (b.link().down.length) b.link().toClient();
    await b.sendAll();
    await a.sendAll();
    a.set('other', 'behind the seed');
    await flush();
    while (!a.journal.state().lost && a.link().down.length) {
      a.link().toClient();
      await flush();
    }
    expect(a.journal.state().lost).not.toBeNull();
    await a.leave();
    await w.pump();
    await passerBy(w, b);
    await cuts(w);
    await back(w, a);
    return { w, a, b };
  };

  it('what a lost seed carried and parked expires', async () => {
    const { w, a } = await lostSeed(true);
    expect(told(a)).toEqual(['2 seeded', '1 expired', '3 expired']);
    expect(w.admitted(a)).toEqual([]);
    expect(w.faults).toEqual([]);
  });

  it('what a lost seed parked is discarded where none of it was ever sent: the room has none of it', async () => {
    const { w, a } = await lostSeed(false);
    expect(told(a)).toEqual(['1 seeded', '2 discarded']);
    expect(w.faults).toEqual([]);
  });
});

describe('a client that keeps its writes', () => {
  it('every sent write was answered: what it wrote while away is sent and lands', async () => {
    const { w, a, b } = await start();
    a.set('title', 'a1');
    await w.pump();
    await a.leave();
    b.set('title', 'b');
    await w.pump();
    a.set('other', 'while away');
    await flush();
    await cuts(w);
    await back(w, a);
    expect(a.welcome()).toMatchObject({ floor: 1, receipts: {} });
    expect(told(a)).toEqual([]);
    expect(b.doc()).toMatchObject({ title: 'b', other: 'while away' });
    expect(w.faults).toEqual([]);
  });

  it('the room still holds receipts of it', async () => {
    const { w, a, b } = await start();
    await passerBy(w, b);
    a.set('title', 'a1');
    await a.sendAll();
    await a.leave();
    a.set('items', { x: { n: 1 } });
    await flush();
    await w.pump();
    await cuts(w);
    await back(w, a);
    expect(a.welcome()).toMatchObject({ floor: 1 });
    expect(told(a)).toEqual([]);
    expect(w.admitted(a)).toEqual([1, 2]);
    expect(b.doc()).toMatchObject({ title: 'a1', items: { x: { n: 1 } } });
    expect(w.faults).toEqual([]);
  });

  it('the generation it holds is the floor', async () => {
    const { w, a, b } = await start();
    await passerBy(w, b);
    await cuts(w, 1);
    a.set('title', 'a1');
    await flush();
    a.link().up.length = 0;
    await a.leave();
    await cuts(w, 1);
    await back(w, a);
    expect(a.welcome()).toMatchObject({ index: 2, floor: 1, receipts: {} });
    expect(told(a)).toEqual([]);
    expect(b.doc().title).toBe('a1');
    expect(w.faults).toEqual([]);
  });

  it('a room that dropped nothing', async () => {
    const { w, a, b } = await start();
    a.set('title', 'a1');
    await flush();
    a.link().up.length = 0;
    await a.leave();
    await cuts(w, 4);
    await back(w, a);
    expect(a.welcome()).toMatchObject({ index: 4, floor: 0 });
    expect(told(a)).toEqual([]);
    expect(b.doc().title).toBe('a1');
    expect(w.faults).toEqual([]);
  });

  it('a welcome with no floor expires nothing', async () => {
    const { w, a } = await inFlight();
    await cuts(w);
    await answered(a, () => ({ floor: undefined }));
    a.link().toClient();
    await flush();
    expect(told(a)).toEqual([]);
    expect(a.link().up).toMatchObject([{ t: 'env', env: { version: 1 } }]);
  });

  it('a room of another lineage judges them as before', async () => {
    const { w, a } = await inFlight();
    await cuts(w);
    await answered(a, () => ({ lineage: 'another' }));
    a.link().toClient();
    await flush();
    expect(told(a)).toEqual(['1 discarded']);
  });

  it('a client with a saved outbox never expires a write', async () => {
    const w = originsWorld({ afterCuts: 1 });
    const b = await w.client('b');
    await w.pump();
    const s = await w.client('s', { saved: mapJournalStore(new Map()) });
    await w.pump();
    s.set('title', 's1');
    await s.sendAll();
    await s.leave();
    await w.pump();
    b.set('title', 'b');
    await w.pump();
    await cuts(w, 3);
    await answered(s, () => ({ floor: 3, receipts: {} }));
    s.link().toClient();
    await flush();
    expect(told(s).filter((x) => x.endsWith('expired'))).toEqual([]);
  });
});

describe('a client that stays connected while the room is cut twice', () => {
  /** Two cuts wait for storage while a write of `a` is on its way; `first` is what happens first. */
  const cutTwice = async (afterCuts: number, first: 'hello' | 'release') => {
    const { w, a, b } = await start({ afterCuts, waits: true });
    a.set('title', 'a1');
    await w.pump();
    b.set('title', 'b');
    await w.pump();
    a.set('other', 'fresh');
    await flush();
    w.cut();
    w.cut();
    if (first === 'release')
      while (w.owed.length) {
        w.owed.shift()?.();
        await flush();
      }
    await a.sendAll();
    while (a.link().down.some((m) => m.t === 'drop')) {
      a.link().toClient();
      await flush();
    }
    // the refusal of its generation makes it say hello again
    if (first === 'hello') await a.sendAll();
    await w.pump();
    expect(w.faults).toEqual([]);
    return { a, b };
  };

  it('its second hello before they are released: its write expires with a limit of 1', async () => {
    const { a, b } = await cutTwice(1, 'hello');
    expect(told(a)).toEqual(['2 expired']);
    expect(b.doc().other).toBe('i');
  });

  it('and lands with a limit of 2', async () => {
    const { a, b } = await cutTwice(2, 'hello');
    expect(told(a)).toEqual([]);
    expect(b.doc().other).toBe('fresh');
  });

  it('its second hello after they are released: it installs both, and the write lands', async () => {
    const { a, b } = await cutTwice(1, 'release');
    expect(told(a)).toEqual([]);
    expect(b.doc().other).toBe('fresh');
  });
});

describe('the floor outlives the option', () => {
  it.each([
    ['a larger limit', 8],
    ['no limit', 0],
  ])('after a restart with %s the write still expires', async (_, next) => {
    const { w, a } = await inFlight();
    await cuts(w);
    await w.restart(next);
    await back(w, a);
    expect(told(a)).toEqual(['1 expired']);
    expect(w.admitted(a)).toEqual([1]);
    expect(w.faults).toEqual([]);
  });
});

describe('a transaction open over a write that expires', () => {
  /**
   * `a` sent a row and got no answer; an open transaction set a field of it, and the title. Then the
   * row leaves the document: it expires, or, with no limit, a rollback of the room discards it.
   */
  const open = async (afterCuts: number | undefined, isInRow = true) => {
    const lost: LostWrite[] = [];
    const { w, a, b } = await start(
      { afterCuts },
      { hold: transactionHold({ onLost: (x) => lost.push(x) }) },
    );
    await passerBy(w, b);
    a.set('items', { row: { n: 1 } });
    await flush();
    a.link().up.length = 0;
    await a.leave();
    const txn = createTransaction();
    txn.enter(() => {
      if (isInRow) a.doc.items['row'].m.set(5);
      a.doc.title.set('kept back');
    });
    a.sync.flush();
    await flush();
    expect(a.session.acked()).toBe(false);
    const waiting = a.session.whenAcked().then(
      () => 'acked',
      (e: Error) => e.message,
    );
    if (afterCuts === undefined) {
      expect(w.cut(w.registers())).toBe(true);
      await w.pump();
    } else await cuts(w);
    await back(w, a);
    return { w, a, b, txn, lost, waiting };
  };

  it.each<[string, number | undefined, string, string]>([
    ['expired', 1, '1 expired', 'expired'],
    [
      'discarded with its generation, as before',
      undefined,
      '1 discarded',
      'generation',
    ],
  ])(
    '%s: the field goes with the row and is told as lost, the title is sent when it ends',
    async (_, afterCuts, verdict, reason) => {
      const { w, a, b, txn, lost, waiting } = await open(afterCuts);
      expect(told(a)).toEqual([verdict]);
      expect(await waiting).toContain(reason);
      expect(a.doc()).toMatchObject({ title: 'kept back', items: {} });
      expect(b.doc().title).toBe('i');
      expect(a.sync.holding()).toBe(true);

      txn.clear();
      a.sync.flush();
      await w.pump();
      expect(a.session.acked()).toBe(true);
      expect(a.sync.settled()).toBe(true);
      expect(b.doc()).toMatchObject({ title: 'kept back', items: {} });
      expect(a.doc()).toEqual(b.doc());
      expect(lost).toMatchObject([
        { why: 'gone', places: [{ path: ['items', 'row', 'm'], value: 5 }] },
      ]);
      expect(w.admitted(a)).toHaveLength(1);
      expect(w.faults).toEqual([]);
    },
  );

  it.each([1, undefined])(
    'with a limit of %s: a write elsewhere is outstanding until it is sent',
    async (afterCuts) => {
      const { w, a, b, txn, lost } = await open(afterCuts, false);
      expect(a.sync.holding()).toBe(true);
      let isTold = false;
      const next = a.session.whenAcked().then(() => (isTold = true));
      await flush();
      expect(isTold).toBe(false);
      txn.clear();
      a.sync.flush();
      await w.pump();
      await next;
      expect(b.doc().title).toBe('kept back');
      expect(lost).toEqual([]);
      expect(w.faults).toEqual([]);
    },
  );
});
