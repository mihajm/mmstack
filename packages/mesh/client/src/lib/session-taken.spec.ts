import {
  createEnvironmentInjector,
  EnvironmentInjector,
  untracked,
} from '@angular/core';
import { createWatch } from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import { createRelay, type OpPolicy, type Relay } from '@mmstack/mesh-protocol';
import { store } from '@mmstack/primitives/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentSeat } from './agent-seat';
import { meshSync } from './mesh-sync';
import {
  client,
  conflicted,
  ends,
  initial,
  pair,
  raisedBy,
  ROOM,
  settle,
  type Doc,
} from './testing/taken-world';
import { directTransport } from './transport';

// Application code raises between the moment the engine takes a write and the moment the session
// records it, or as something of the room comes in. A real session, a real relay and a second client.

afterEach(() => {
  for (const end of ends.splice(0)) end();
});

describe('meshSession: a write the engine took is recorded and sent', () => {
  it("a policy that raises has not answered: the caller hears it, the relay judges, and the next write at the path isn't refused", async () => {
    const { a, b } = await pair();
    a.arm('policy');
    a.doc.title.set('one');
    expect(raisedBy(() => a.sync.flush())).toBe('policy raised');
    await settle();
    expect(b.doc().title).toBe('one');
    expect(a.session.acked()).toBe(true);
    a.doc.title.set('two');
    await settle();
    expect(b.doc().title).toBe('two');
    expect(a.session.conflicts()).toEqual([]);
  });

  it('a write the policy refuses ends the session, which does not say it is saved', async () => {
    let allows = true;
    const { a, b } = await pair({}, { canWrite: () => allows });
    allows = false;
    a.doc.title.set('no');
    a.sync.flush();
    await settle();
    expect(a.session.status()).toBe('ejected');
    expect(a.session.acked()).toBe(false);
    expect(a.session.hasUnacked()).toBe(true);
    await expect(a.session.whenAcked()).rejects.toThrow('can-write');
    expect(b.doc().title).toBe('init');
  });

  it('a re-author, and another subscriber raises: the write is stored with the answer, and sent', async () => {
    const { a, b } = await conflicted();
    a.arm('subscriber');
    expect(raisedBy(() => void a.session.conflicts()[0].reauthor())).toBe(
      'subscriber raised',
    );
    await settle();
    expect(a.written().at(-1)).toBe('answer 2 by 3, write 3');
    expect(a.session.conflicts()).toEqual([]);
    expect(b.doc().title).toBe('mine');
    expect(a.session.acked()).toBe(true);
  });

  it('a group, and another subscriber raises at its first write: it is recorded as one group', async () => {
    const { a, b } = await pair();
    a.arm('subscriber');
    const raised = raisedBy(() =>
      a.session.recordTogether(() => {
        a.doc.title.set('one');
        a.sync.flush();
        a.doc.other.set('two');
      }),
    );
    expect(raised).toBe('subscriber raised');
    await settle();
    expect(a.written().at(-1)).toMatch(/^write 2/);
    expect(b.doc().title).toBe('one');
    expect(a.session.acked()).toBe(true);
  });

  it('a re-author inside an override whose scope the engine stopped: it is stored and sent, and so is what comes later', async () => {
    const { a, b } = await conflicted();
    let first = true;
    a.sync.subscribe(() => {
      if (!first) return;
      first = false;
      a.arm('clock', Number.POSITIVE_INFINITY);
      a.doc.other.set('from a subscriber');
    });
    const raised = raisedBy(() =>
      a.sync.override(() => void a.session.conflicts()[0].reauthor()),
    );
    expect(raised).toBe('clock raised');
    a.arm('clock', 0);
    a.sync.flush();
    await settle();
    expect(a.written().slice(-2)).toEqual([
      'answer 2 by 3, write 3',
      'write 4',
    ]);
    a.doc.items.set({ later: 1 });
    a.sync.flush();
    await settle();
    expect(b.doc()).toEqual({
      title: 'mine',
      other: 'from a subscriber',
      items: { later: 1 },
    });
    expect(a.session.acked()).toBe(true);
  });

  it('an override, then a commit over an older frontier in the same group: the commit carries the epoch of the override', async () => {
    const { a } = await pair();
    const frontier = a.sync.captureFrontier();
    a.session.recordTogether(() => {
      a.sync.override(() => a.doc.title.set('over'));
      a.sync.commitScope(frontier, () => a.doc.title.set('commit'));
    });
    await settle();
    expect(a.sent.slice(-2).map((e) => e.ops[0].epoch)).toEqual([1, 1]);
  });
});

describe('meshSession: a call whose write is told after it returned', () => {
  // inside the telling of a write another subscriber raised about, nothing else is told
  async function answeredInATelling() {
    const p = await conflicted();
    const { a } = p;
    const inner: unknown[] = [];
    let armed = true;
    a.sync.subscribe(() => {
      if (!armed) return;
      armed = false;
      const [conflict] = a.session.conflicts();
      inner.push(conflict.reauthor(), a.session.acked());
      inner.push(conflict.reauthor());
      conflict.discard();
    });
    a.arm('subscriber');
    a.doc.other.set('x');
    const raised = raisedBy(() => a.sync.flush());
    return { ...p, inner, raised };
  }

  it('a re-author: it answers true, takes no second answer, and is recorded with its answer once told', async () => {
    const { a, b, inner, raised } = await answeredInATelling();
    expect(raised).toBe('subscriber raised');
    expect(inner).toEqual([true, false, false]);
    a.sync.flush();
    await settle();
    expect(a.written().slice(-2)).toEqual([
      'write 3',
      'answer 2 by 4, write 4',
    ]);
    expect(b.doc()).toMatchObject({ title: 'mine', other: 'x' });
    expect(a.session.acked()).toBe(true);
  });

  it('a group opened before it is told does not take it', async () => {
    const { a, b } = await answeredInATelling();
    a.session.recordTogether(() => a.doc.items.set({ k: 1 }));
    await settle();
    expect(a.written().slice(-3)).toEqual([
      'write 3',
      'answer 2 by 4, write 4',
      'write 5',
    ]);
    expect(b.doc()).toEqual(a.doc());
  });
});

describe('meshSession: the seed, and what comes in', () => {
  it.each([
    ['a watcher of behind', 'behind'],
    ['another subscriber', 'subscriber'],
    ['the policy', 'policy'],
    ['the clock', 'clock'],
  ] as const)('%s raises at the seed: live all the same', async (_n, who) => {
    const relay = createRelay({ policy: { verifyCitations: true } });
    const a = await client(relay, 'a');
    a.arm(who);
    await a.start();
    expect(a.reported).toEqual([`${who} raised`]);
    expect(a.written().at(-1)).toMatch(/adopted, seed 1$/);
    expect(a.session.acked()).toBe(true);
    const b = await client(relay, 'b');
    await b.start();
    expect(b.doc()).toEqual(initial());
  });

  it('the engine took a write of the application, then the seed raised: the write is recorded, and the next seed carries it', async () => {
    const relay = createRelay({ policy: { verifyCitations: true } });
    const a = await client(relay, 'a');
    const seed = a.sync.seed;
    let first = true;
    (a.sync as { seed: () => void }).seed = () => {
      if (first) {
        first = false;
        a.doc.title.set('written meanwhile');
        a.arm('clock', 2, 1);
      }
      seed();
    };
    await a.start();
    expect(a.written()).toEqual(['write 1', 'adopted, seed 2']);
    expect(a.session.acked()).toBe(true);
    const b = await client(relay, 'b');
    await b.start();
    expect(b.doc().title).toBe('written meanwhile');
  });

  it.each(['live', 'in a delta'])(
    'the clock raises as an envelope comes in, %s: reported, and a snapshot brings it',
    async (when) => {
      const { a, b } = await pair();
      if (when === 'in a delta') {
        a.lose();
        b.doc.title.set('peer');
        b.doc.other.set('peer');
        b.sync.flush();
      }
      a.arm('clock');
      if (when === 'live') {
        b.doc.title.set('peer');
        b.sync.flush();
      }
      await settle();
      await a.live();
      expect(a.reported).toContain('clock raised');
      expect(a.doc()).toEqual(b.doc());
      expect(a.session.snapshotOwed()).toBe(false);
    },
  );

  it('an install raises over a refused write: the next one takes the write off the document', async () => {
    const { a, b } = await pair({ canBump: () => false });
    const hydrate = a.sync.hydrate;
    let times = 2;
    a.sync.hydrate = (...x) => {
      if (times-- > 0) throw new Error('the fold raised');
      hydrate(...x);
    };
    a.sync.override(() => a.doc.title.set('refused'));
    await settle();
    await a.live();
    expect(a.reported).toEqual(['the fold raised', 'the fold raised']);
    expect(a.doc()).toEqual(b.doc());
    expect(a.session.conflicts()).toHaveLength(1);
  });

  it('emit.added raises while Compact is pressed: reported, and declared once the write is out', async () => {
    const { a, b } = await pair();
    a.session.declareReady(true);
    a.arm('added');
    a.doc.items.set({ k: { n: 1 } } as never);
    expect(raisedBy(() => a.session.declareReady(true))).toBeUndefined();
    expect(a.reported).toContain('added raised');
    await settle();
    a.sync.flush();
    await settle();
    expect(b.doc().items).toEqual({ k: { n: 1 } });
  });
});

describe('meshSession: an install that raises', () => {
  const quick = { handshake: { timeoutMs: 100, maxTimeoutMs: 100 } };
  const verified = (): Relay =>
    createRelay({ policy: { verifyCitations: true } });

  it.each(['before', 'after'] as const)(
    'of a room created anew, once, %s the engine took it: live, and its writes reach the room',
    async (when) => {
      let room = verified();
      const b = await client(() => room, 'b');
      await b.start();
      const a = await client(() => room, 'a', { session: quick });
      await a.start();
      room = verified();
      b.lose();
      await settle();
      await b.live();
      b.doc.title.set('anew');
      b.sync.flush();
      await settle();
      a.raiseAtInstall(when);
      a.lose();
      await settle();
      await a.live();
      expect(a.reported).toHaveLength(1);
      expect(a.session.generation()?.instance).toBe(b.session.instance());
      a.doc.other.set('mine');
      a.sync.flush();
      await settle();
      expect(b.doc()).toMatchObject({ title: 'anew', other: 'mine' });
      expect(a.doc()).toEqual(b.doc());
      expect(a.session.acked()).toBe(true);
    },
  );

  it('a watcher that raises at every change of the document: live all the same, and each raise is reported', async () => {
    const relay = verified();
    const b = await client(relay, 'b');
    await b.start();
    b.doc.title.set('theirs');
    b.sync.flush();
    await settle();
    const a = await client(relay, 'a');
    a.arm('watch', Number.POSITIVE_INFINITY);
    await a.start();
    expect(a.doc()).toEqual(b.doc());
    expect(a.statuses).toEqual(['live']);
    expect(a.reported).toEqual(['watch raised']);
  });

  it.each([false, true])(
    'a pending seed is replaced by the room (a watcher raises: %s), then the room is created anew: what the seed parked is listed',
    async (raises) => {
      let room = verified();
      const first = room;
      const a0 = await client(() => room, 'a');
      a0.link.mute = true;
      await a0.start();
      a0.doc.title.set('A wrote this');
      a0.sync.flush();
      await settle();
      // a member that is never heard keeps the empty room in memory
      const keeper = await client(first, 'keeper');
      keeper.link.mute = true;
      await keeper.start();
      a0.session.close();
      const b = await client(first, 'b');
      await b.start();
      b.doc.other.set('b');
      b.sync.flush();
      await settle();

      const a = await client(() => room, 'a', { backing: a0.backing });
      a.link.mute = true;
      const createAnew = (): void => {
        room = verified();
        a.link.mute = false;
      };
      if (raises) a.raiseAtInstall('after', createAnew);
      await a.start();
      if (!raises) createAnew();
      expect(a.doc()).toEqual(b.doc());
      a.lose();
      await settle();
      await a.live();
      expect(
        a.session.unstored().map((u) => [u.env.version, u.reason]),
      ).toEqual([[2, 'generation']]);
    },
  );

  it.each([false, true])(
    'a refused write is taken off the document (a watcher raises: %s), then the room is created anew: the conflict stays listed',
    async (raises) => {
      const refusing = () =>
        createRelay({
          policy: { verifyCitations: true, canBump: () => false },
        });
      let room = refusing();
      const a = await client(() => room, 'a');
      await a.start();
      const createAnew = (): void => void (room = refusing());
      if (raises) a.raiseAtInstall('after', createAnew);
      a.sync.override(() => a.doc.title.set('refused'));
      await settle();
      await a.live();
      if (!raises) createAnew();
      expect(a.doc().title).toBe('init');
      a.lose();
      await settle();
      await a.live();
      expect(a.session.conflicts()).toHaveLength(1);
      expect(a.session.acked()).toBe(false);
    },
  );

  it('over a refused write with an admitted one after it: the refused one does not stay on the document', async () => {
    const { a, b } = await pair({ canBump: () => false });
    a.raiseAtInstall('before');
    a.sync.override(() => a.doc.title.set('refused'));
    a.doc.other.set('fine');
    a.sync.flush();
    await settle();
    await a.live();
    expect(a.reported).toEqual(['the fold raised']);
    expect(b.doc()).toMatchObject({ title: 'init', other: 'fine' });
    expect(a.doc()).toEqual(b.doc());
    expect(a.session.conflicts()).toHaveLength(1);
  });
});

describe('meshSession: a transport that throws once is a lost connection', () => {
  it.each(['close', 'onMessage', 'onClose'] as const)('%s', async (what) => {
    const relay = createRelay();
    const b = await client(relay, 'b');
    await b.start();
    let isBad = false;
    let isDeaf = false;
    const hit = (who: string): void => {
      if (!isBad || who !== what) return;
      isBad = false;
      throw new Error(`${who} raised`);
    };
    const a = await client(relay, 'a', {
      session: { handshake: { timeoutMs: 20, maxTimeoutMs: 20 } },
      transport: (t) => ({
        send: (m) => {
          if (!isDeaf) t.send(m);
        },
        close: () => {
          hit('close');
          t.close();
        },
        onMessage: (cb) => {
          hit('onMessage');
          return t.onMessage(cb);
        },
        onClose: (cb) => {
          hit('onClose');
          return t.onClose(cb);
        },
      }),
    });
    await a.start();
    isBad = true;
    // the next hello goes unanswered, so the client closes that connection itself
    isDeaf = what === 'close';
    a.lose();
    await vi.waitFor(() => expect(isBad).toBe(false));
    isDeaf = false;
    await a.live();
    expect(a.reported).toEqual([`${what} raised`]);
    b.doc.title.set('peer');
    b.sync.flush();
    await settle();
    expect(a.doc()).toEqual(b.doc());
  });

  it('what else it throws as it is given up is reported, and the next connection is live', async () => {
    const relay = createRelay();
    let isBad = false;
    const a = await client(relay, 'a', {
      transport: (t) => {
        const unsub = (off: () => void, who: string) => () => {
          off();
          if (isBad) throw new Error(`${who} raised`);
        };
        return {
          send: (m) => {
            if (isBad) throw new Error('send raised');
            t.send(m);
          },
          onMessage: (cb) => unsub(t.onMessage(cb), 'the first unsubscribe'),
          onClose: (cb) => unsub(t.onClose(cb), 'the second unsubscribe'),
          close: () => {
            t.close();
            if (!isBad) return;
            isBad = false;
            throw new Error('close raised');
          },
        };
      },
    });
    await a.start();
    isBad = true;
    a.doc.title.set('mine');
    a.sync.flush();
    await a.live();
    expect(a.reported).toEqual([
      'send raised',
      'the first unsubscribe raised',
      'the second unsubscribe raised',
      'close raised',
    ]);
    await a.session.whenAcked();
  });

  it('an unsubscribe that throws as the session ends: reported, and the waiters are answered', async () => {
    const relay = createRelay();
    const a = await client(relay, 'a', {
      transport: (t) => ({
        ...t,
        onMessage: (cb) => {
          const off = t.onMessage(cb);
          return () => {
            off();
            throw new Error('the unsubscribe raised');
          };
        },
      }),
    });
    await a.start();
    a.link.mute = true;
    a.doc.title.set('mine');
    a.sync.flush();
    const waited = a.session.whenAcked().catch((e: Error) => e.message);
    a.session.close();
    expect(await waited).toBe('closed');
    expect(a.reported).toEqual(['the unsubscribe raised']);
  });
});

describe('the shells', () => {
  beforeEach(() => {
    (globalThis as { reportError?: unknown }).reportError = () => undefined;
  });
  afterEach(() => {
    delete (globalThis as { reportError?: unknown }).reportError;
  });

  const shell = (kind: 'seat' | 'mesh', relay: Relay, policy: OpPolicy) => {
    const opt = {
      room: ROOM,
      writer: 'a',
      transport: directTransport(relay, { writer: 'a' }),
      policy,
    };
    if (kind === 'seat') {
      const seat = agentSeat<Doc>(initial(), opt);
      ends.push(() => seat.close());
      return { h: seat, doc: seat.doc };
    }
    const injector = createEnvironmentInjector(
      [],
      TestBed.inject(EnvironmentInjector),
    );
    const doc = TestBed.runInInjectionContext(() => store<Doc>(initial()));
    const mesh = meshSync(doc, { ...opt, injector });
    ends.push(() => injector.destroy());
    return { h: mesh, doc };
  };
  const ticked = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) {
      raisedBy(() => TestBed.tick());
      await settle();
    }
  };

  it.each(['seat', 'mesh'] as const)(
    '%s: a policy that raises once loses no write',
    async (kind) => {
      const relay = createRelay({ policy: { verifyCitations: true } });
      let raises = 0;
      const { h, doc } = shell(kind, relay, {
        canWrite: () => {
          if (raises-- > 0) throw new Error('policy raised');
          return true;
        },
      });
      await ticked();
      const b = await client(relay, 'b');
      await b.start();
      raises = 1;
      doc.title.set('one');
      expect(raisedBy(() => void h.whenAcked())).toBe('policy raised');
      await ticked();
      expect(b.doc().title).toBe('one');
      doc.title.set('two');
      await ticked();
      expect(b.doc().title).toBe('two');
      expect(h.acked()).toBe(true);
    },
  );

  it('mesh: a write after the session ended tells the watchers of acked, and what one raises does not reach the writer', async () => {
    let allows = true;
    const { h, doc } = shell('mesh', createRelay(), {
      canWrite: () => allows,
    });
    await ticked();
    allows = false;
    doc.title.set('no');
    await ticked();
    expect(h.status()).toBe('ejected');
    let raises = 0;
    const w = createWatch(
      () => void h.acked(),
      () => {
        raises++;
        throw new Error('watch raised');
      },
      true,
    );
    w.run();
    doc.title.set('late');
    expect(raisedBy(() => TestBed.tick())).toBeUndefined();
    expect(raises).toBe(1);
    w.destroy();
  });

  it.each(['health', 'acked'] as const)(
    'mesh: a synchronous watcher of %s that raises: the write is in the room, or the start has ended and says so',
    async (name) => {
      let sent = 0;
      for (let at = 1; at <= 5; at++) {
        const relay = createRelay();
        const b = await client(relay, 'b');
        await b.start();
        const { h, doc } = shell('mesh', relay, {});
        let n = 0;
        const w = createWatch(
          () => void (h as unknown as Record<string, () => unknown>)[name](),
          (x) => {
            queueMicrotask(() => x.run());
            if (++n === at) throw new Error('watch raised');
          },
          true,
        );
        w.run();
        await ticked();
        doc.title.set(`t${at}`);
        await ticked();
        w.destroy();
        const isIn = b.doc().title === `t${at}`;
        expect([at, isIn, h.status()]).toEqual([
          at,
          isIn,
          isIn ? 'live' : 'ejected',
        ]);
        expect(untracked(() => h.acked())).toBe(isIn);
        sent += +isIn;
      }
      expect(sent).toBeGreaterThan(1);
    },
  );
});
