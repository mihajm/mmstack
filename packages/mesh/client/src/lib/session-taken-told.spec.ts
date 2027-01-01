import {
  createRelay,
  type Relay,
  type RoomState,
} from '@mmstack/mesh-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  client,
  conflicted,
  ends,
  pair,
  raisedBy,
  ROOM,
  settle,
} from './testing/taken-world';

// What a session says while the engine holds a write it has not told, and what an install, a
// re-author and a frame of the relay leave behind when application code raises or acts meanwhile.

type Client = Awaited<ReturnType<typeof client>>;
const verified = (): Relay =>
  createRelay({ policy: { verifyCitations: true } });

/** `a` live in a room, with `early` run as the engine tells a write, before the session hears it. */
async function early(act: (a: Client) => void) {
  let armed = false;
  const relay = verified();
  const a: Client = await client(relay, 'a', {
    early: () => {
      if (!armed) return;
      armed = false;
      act(a);
    },
  });
  await a.start();
  return { relay, a, arm: () => void (armed = true) };
}
const write = (c: Client, title: string): void => {
  c.doc.title.set(title);
  c.sync.flush();
};

afterEach(() => {
  for (const end of ends.splice(0)) end();
});

describe('meshSession: a write taken and not told yet is outstanding', () => {
  it('acked, hasUnacked and whenAcked count it', async () => {
    const seen: unknown[] = [];
    const { a, arm } = await early(({ session }) => {
      seen.push(session.acked(), session.hasUnacked());
      void session.whenAcked().then(() => seen.push(session.acked()));
    });
    arm();
    write(a, 'one');
    expect(seen).toEqual([false, true]);
    await settle();
    expect(seen).toEqual([false, true, true]);
  });

  it('inside a group, one that was told and is not recorded counts too', async () => {
    const { a } = await pair();
    const seen: unknown[] = [];
    a.session.recordTogether(() => {
      write(a, 'one');
      seen.push(a.session.acked(), a.session.hasUnacked());
    });
    expect(seen).toEqual([false, true]);
  });

  it('a press on Compact declares nothing before it is in the room', async () => {
    const { a, arm } = await early(({ session }) => session.declareReady(true));
    arm();
    write(a, 'one');
    expect(a.ready).not.toContain(true);
    await settle();
    expect(a.ready.at(-1)).toBe(true);
  });

  it('nor inside a group whose first write was told', async () => {
    const { a } = await pair();
    a.session.recordTogether(() => {
      write(a, 'one');
      a.session.declareReady(true);
    });
    expect(a.ready).not.toContain(true);
    await settle();
    expect(a.ready.at(-1)).toBe(true);
  });

  it('nor while an edit cannot be taken up', async () => {
    const { a } = await pair();
    a.arm('added', Number.POSITIVE_INFINITY);
    // `emit.added` is asked for a new record only
    a.doc.items.set({ k: { n: 1 } } as never);
    a.session.declareReady(true);
    expect(a.reported).toContain('added raised');
    expect(a.ready).not.toContain(true);
    a.arm('added', 0);
    a.sync.flush();
    await settle();
    expect(a.ready.at(-1)).toBe(true);
  });

  it('after an eject it is not saved, after a close it is none of the session', async () => {
    const seen: boolean[] = [];
    const { a, arm } = await early(({ session }) => seen.push(session.acked()));
    a.hand({ t: 'eject', room: ROOM, writer: 'a', reason: 'can-write' });
    expect(a.session.acked()).toBe(true);
    arm();
    write(a, 'late');
    expect(seen).toEqual([false]);

    const { a: c } = await pair();
    c.session.close();
    write(c, 'late');
    expect(c.session.acked()).toBe(true);
  });

  it('a rule that closes the session and says no: the write is not saved', async () => {
    let a: Client | undefined;
    let armed = false;
    a = await client(verified(), 'a', {
      policy: {
        canWrite: () => {
          if (armed) a?.session.close();
          return !armed;
        },
      },
    });
    await a.start();
    armed = true;
    write(a, 'no');
    expect(a.session.status()).toBe('closed');
    expect(a.session.acked()).toBe(false);
  });
});

describe('meshSession: a re-author', () => {
  it('a subscriber discards the conflict as an earlier edit is told: nothing is written again', async () => {
    const { a, b } = await conflicted();
    const [conflict] = a.session.conflicts();
    let armed = true;
    a.sync.subscribe(() => {
      if (armed) conflict.discard();
      armed = false;
    });
    a.doc.other.set('x');
    expect(conflict.reauthor()).toBe(false);
    await settle();
    expect(b.doc()).toMatchObject({ title: 'init', other: 'x' });
  });

  it.each(['writes something else first', 'copies the ops'])(
    'a shell that %s: the conflict is answered by the right write',
    async (how) => {
      const isCopy = how === 'copies the ops';
      let mayBump = false;
      const relay = createRelay({ policy: { canBump: () => mayBump } });
      const a: Client = await client(relay, 'a', {
        session: {
          reauthor: ({ raws }) => {
            if (!isCopy)
              a.sync.emitOps([{ kind: 'set', path: ['other'], next: 'x' }]);
            a.sync.emitOps(isCopy ? raws.map((r) => ({ ...r })) : raws);
          },
        },
      });
      await a.start();
      a.sync.override(() => a.doc.title.set('mine'));
      await settle();
      mayBump = true;
      expect(a.session.conflicts()[0].reauthor()).toBe(true);
      await settle();
      expect(a.written().at(-1)).toBe(
        isCopy ? 'answer 2 by 3, write 3' : 'answer 2 by 4, write 3, write 4',
      );
      expect(a.session.acked()).toBe(true);
    },
  );
});

describe('meshSession: around the seed', () => {
  it('a write the engine takes up before it is carried, one made as it is told goes with it', async () => {
    const relay = verified();
    const a = await client(relay, 'a');
    const seed = a.sync.seed;
    a.sync.seed = () => {
      a.doc.title.set('before');
      seed();
    };
    a.sync.subscribe((env) => {
      if (env.seed) a.doc.other.set('after');
    });
    await a.start();
    expect(a.written()).toEqual(['adopted, write 1, seed 2, write 3']);
    expect(a.session.unstored()).toEqual([]);
    expect(a.session.acked()).toBe(true);
    const b = await client(relay, 'b');
    await b.start();
    expect(b.doc()).toMatchObject({ title: 'before', other: 'after' });
  });
});

describe('meshSession: an install the engine did not take', () => {
  it('generation() still names the room the document is of', async () => {
    let room = verified();
    const seen: unknown[] = [];
    const a: Client = await client(() => room, 'a', {
      hooks: {
        onDisconnect: (_c, why) =>
          void (
            why === 'raised' && seen.push(a.session.generation()?.instance)
          ),
      },
    });
    await a.start();
    const old = a.session.generation()?.instance;
    room = verified();
    const b = await client(room, 'b');
    await b.start();
    a.raiseAtInstall('before');
    a.lose();
    await settle();
    await a.live();
    expect(seen).toEqual([old]);
    expect(a.session.generation()?.instance).toBe(b.session.instance());
  });

  it('what was delivered before it still fences an older state of the room', async () => {
    const policy = { verifyCitations: true };
    let state!: RoomState;
    const first = createRelay({
      policy,
      onCommit: (_r, _e, s) => void (state = s),
    });
    let relay = first;
    const a = await client(() => relay, 'a');
    await a.start();
    write(a, 'a');
    await settle();
    const { checkpoint, ...older } = state;
    const saved = { ...older, registers: checkpoint() };
    const b = await client(first, 'b');
    await b.start();
    write(b, 'later');
    await settle();
    expect(a.doc().title).toBe('later');
    // the cut's welcome is not installed, and the host starts again from a checkpoint before `later`
    a.arm('added');
    a.doc.items.set({ k: { n: 1 } });
    relay = createRelay({ policy });
    relay.hydrate(ROOM, saved);
    first.cut(ROOM, { reason: 'compaction' });
    await settle();
    await vi.waitFor(() => expect(a.reported).toContain('added raised'));
    await new Promise<void>((r) => setTimeout(r, 150));
    await settle();
    expect(a.doc().title).toBe('later');
  });

  it('of a room created anew: what the old room delivered does not fence the new one', async () => {
    const policy = { verifyCitations: true, canBump: () => false };
    let relay = createRelay({ policy });
    const a = await client(() => relay, 'a');
    await a.start();
    for (const title of ['1', '2', '3', '4', '5', '6']) write(a, title);
    await settle();
    relay = createRelay({ policy });
    const b = await client(relay, 'b');
    await b.start();
    a.raiseAtInstall('before');
    a.lose();
    await vi.waitFor(() => expect(a.reported).toEqual(['the fold raised']));
    await a.live();
    // a refused write asks for the room again, whose count is still below the old one's
    a.sync.override(() => a.doc.title.set('refused'));
    await settle();
    expect(a.doc()).toEqual(b.doc());
  });

  it('a refused write it left on the document is carried into an empty room, and is no conflict there', async () => {
    const refusing = () => createRelay({ policy: { canBump: () => false } });
    let room = refusing();
    const a = await client(() => room, 'a');
    await a.start();
    a.raiseAtInstall('before', () => void (room = refusing()));
    a.sync.override(() => a.doc.title.set('refused'));
    await settle();
    await a.live();
    const c = await client(room, 'c');
    await c.start();
    expect(c.doc().title).toBe('refused');
    expect(a.session.conflicts()).toEqual([]);
    expect(a.session.acked()).toBe(true);
  });

  it('what a pending seed parks is still on the document, and goes into an empty room', async () => {
    let room = verified();
    const first = room;
    const a0 = await client(first, 'a');
    a0.link.mute = true;
    await a0.start();
    write(a0, 'A wrote this');
    await settle();
    const keeper = await client(first, 'keeper');
    keeper.link.mute = true;
    await keeper.start();
    a0.session.close();
    const b = await client(first, 'b');
    await b.start();
    const a = await client(() => room, 'a', { backing: a0.backing });
    a.raiseAtInstall('before', () => void (room = verified()));
    await a.start();
    const c = await client(room, 'c');
    await c.start();
    expect(c.doc().title).toBe('A wrote this');
    expect(a.session.unstored()).toEqual([]);
    expect(a.session.acked()).toBe(true);
  });

  it('the reporter loses the connection too: the next one still asks for the whole room', async () => {
    let fails = false;
    const { relay, a: b } = await pair();
    const a: Client = await client(relay, 'c', {
      hooks: {
        onCallbackError: () => {
          if (fails) a.session.sendDirect('x', 1);
        },
      },
      transport: (t) => ({
        ...t,
        send: (m) => {
          if (m.t === 'direct' && fails) {
            fails = false;
            throw new Error('send raised');
          }
          t.send(m);
        },
      }),
    });
    await a.start();
    a.lose();
    write(b, 'missed');
    relay.cut(ROOM, { reason: 'compaction' });
    fails = true;
    a.raiseAtInstall('before');
    await settle();
    await a.live();
    expect(fails).toBe(false);
    expect(a.doc()).toEqual(b.doc());
  });

  it('a write is told while a cut comes in, after another subscriber raised: nothing is lost or doubled', async () => {
    const { relay, a, b } = await pair();
    let armed = true;
    a.sync.subscribe(() => {
      if (!armed) return;
      armed = false;
      a.doc.other.set('two');
      a.sync.flush();
      relay.cut(ROOM, { reason: 'compaction' });
    });
    a.arm('subscriber');
    a.doc.title.set('one');
    expect(raisedBy(() => a.sync.flush())).toBe('subscriber raised');
    await settle();
    await a.live();
    expect(b.doc()).toMatchObject({ title: 'one', other: 'two' });
    expect(a.doc()).toEqual(b.doc());
    expect(a.session.unstored()).toEqual([]);
    expect(a.session.acked()).toBe(true);
  });
});

describe('meshSession: a room created anew is met while nobody is told', () => {
  // another subscriber raised, and the application connects again before the telling is over
  it.each([false, true])(
    'with a write taken and not told: %s. Everything reaches the new room once',
    async (isUntold) => {
      let room = verified();
      const a: Client = await client(() => room, 'a');
      await a.start();
      let armed = true;
      a.sync.subscribe(() => {
        if (!armed) return;
        armed = false;
        if (isUntold) {
          a.doc.other.set('two');
          a.sync.flush();
        }
        room = verified();
        a.session.connect();
      });
      a.arm('subscriber');
      a.doc.title.set('one');
      expect(raisedBy(() => a.sync.flush())).toBe('subscriber raised');
      await settle();
      await a.live();
      const b = await client(room, 'b');
      await b.start();
      expect(b.doc()).toMatchObject({
        title: 'one',
        other: isUntold ? 'two' : 'init',
      });
      expect(a.doc()).toEqual(b.doc());
      expect(a.session.unstored()).toEqual([]);
      expect(a.session.acked()).toBe(true);
    },
  );
});

describe('meshSession: a frame of the relay', () => {
  it('a watcher raises at an envelope the engine took: reported, and the connection stays', async () => {
    const { a, b } = await pair();
    a.arm('watch');
    write(b, 'peer');
    await settle();
    expect(a.reported).toEqual(['watch raised']);
    expect(a.statuses).toEqual(['live']);
    expect(a.doc().title).toBe('peer');
  });

  it('nothing of a delta is delivered past an envelope that was not taken', async () => {
    const titles: unknown[] = [];
    const relay = verified();
    const b = await client(relay, 'b');
    await b.start();
    const a = await client(relay, 'a', {
      hooks: {
        onRemote: ({ ops }) =>
          void titles.push(ops[0].kind === 'set' && ops[0].next),
      },
    });
    await a.start();
    a.lose();
    write(b, 'one');
    write(b, 'two');
    a.arm('clock');
    await settle();
    await a.live();
    expect(titles).toEqual([]);
    expect(a.doc()).toEqual(b.doc());
  });

  it('the engine throws at collecting after a peer wrote: reported, and the write is delivered', async () => {
    const { a, b } = await pair();
    a.sync.settle = () => {
      throw new Error('raised');
    };
    expect(raisedBy(() => write(b, 'peer'))).toBeUndefined();
    await settle();
    expect(a.reported).toEqual(['raised']);
    expect(a.doc().title).toBe('peer');
  });

  it('what the engine throws at a settled frame or a malformed envelope is reported, not thrown at the transport', async () => {
    const { a } = await pair();
    const boom = (): never => {
      throw new Error('raised');
    };
    a.sync.settle = boom;
    a.sync.receive = boom;
    a.hand({ t: 'settled', room: ROOM, settled: {} });
    a.hand({
      t: 'env',
      room: ROOM,
      env: { ...a.sent[0], origin: 'x', proto: 1, seq: 9 },
    } as never);
    expect(a.reported).toEqual(['raised', 'raised']);
    expect(a.session.status()).toBe('live');
  });
});

describe('meshSession: many waiters', () => {
  it('one landing asks what is outstanding a fixed number of times, whatever waits', async () => {
    const reads = async (n: number): Promise<number> => {
      const { a } = await pair();
      const watermark = a.sync.watermark;
      let count = 0;
      a.sync.watermark = () => (count++, watermark());
      write(a, 'one');
      const waiting = Array.from({ length: n }, () => a.session.whenAcked());
      count = 0;
      await Promise.all(waiting);
      return count;
    };
    expect(await reads(50)).toBe(await reads(1));
  });
});
