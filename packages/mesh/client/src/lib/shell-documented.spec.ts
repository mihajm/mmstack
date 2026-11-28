import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  type ClientMsg,
  type Relay,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  createStoreContext,
  journalStore,
  keyedArray,
  OP_PROTO_VERSION,
  preserve,
  store,
  tabSync,
  type JournalStore,
  type MergeFn,
  type OpEnvelope,
  type StoreOp,
  type WritableSignalStore,
} from '@mmstack/primitives/core';
import { del, get, update } from 'idb-keyval';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentSeat,
  describeOp,
  peerLinks,
  presenceChannel,
  rtcPeerConnector,
  rtcPresence,
  setAtPath,
  webRtcMesh,
  webSocketTransport,
} from '../index';
import { meshSync, type MeshSyncOptions, type MeshSyncRef } from './mesh-sync';
import { installFakeLocks } from './testing/fake-locks';
import { kvJournalStore } from './testing/journal-kv';
import { directTransport, type MeshTransportFactory } from './transport';

// What the doc comments of the two shells and the package README say, each sentence checked here
// from outside, over an in-process relay or a transport scripted by hand.

type State = { title: string; v: number };
const initial = (): State => ({ title: 'init', v: 0 });

type Shell = {
  readonly s: WritableSignalStore<State> & { (): State };
  readonly mesh: MeshSyncRef<State>;
};

function shell(
  over: Partial<MeshSyncOptions> & { transport: MeshTransportFactory },
): Shell {
  return TestBed.runInInjectionContext(() => {
    const s = store<State>(initial());
    const mesh = meshSync(s, { room: 'm', writer: 'a', ...over });
    return { s, mesh } as unknown as Shell;
  });
}

const onRelay = (
  relay: Relay,
  writer: string,
  over: Partial<MeshSyncOptions> = {},
) => shell({ writer, transport: directTransport(relay, { writer }), ...over });

async function micro(rounds = 14): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
}
async function settle(): Promise<void> {
  await micro();
  await new Promise<void>((r) => setTimeout(r, 0));
  await micro();
}

const outcome = (p: Promise<void>): Promise<string> =>
  p.then(
    () => 'resolved',
    (e: Error) => `rejected:${e.message}`,
  );

type Watched = { v: string };
const watched = (p: Promise<void>): Watched => {
  const w: Watched = { v: 'pending' };
  void outcome(p).then((v) => (w.v = v));
  return w;
};

function scripted() {
  const sent: ClientMsg[] = [];
  let deliver: ((m: ServerMsg) => void) | undefined;
  const factory: MeshTransportFactory = () => {
    const cbs = new Set<(m: ServerMsg) => void>();
    deliver = (m) => {
      for (const cb of [...cbs]) cb(m);
    };
    return {
      send: (m) => sent.push(m),
      onMessage: (cb) => {
        cbs.add(cb);
        return () => cbs.delete(cb);
      },
      onClose: () => () => undefined,
      close: () => undefined,
    };
  };
  const rid = (): number | undefined => {
    const hello = sent.findLast((m) => m.t === 'hello');
    return hello?.t === 'hello' ? hello.rid : undefined;
  };
  const push = (m: ServerMsg): void => deliver?.(m);
  return {
    sent,
    factory,
    rid,
    push,
    envs: (): OpEnvelope[] =>
      sent.flatMap((m) => (m.t === 'env' ? [m.env as OpEnvelope] : [])),
    welcome: (over: object = {}) => push(welcome(rid(), over)),
    eject: (writer = 'a') =>
      push({ t: 'eject', room: 'm', writer, reason: 'policy' }),
  };
}

const welcome = (rid: number | undefined, over: object = {}): ServerMsg =>
  ({
    t: 'welcome',
    room: 'm',
    rid,
    seq: 1,
    instance: 'i1',
    lineage: 'L',
    index: 0,
    replayBase: 0,
    empty: false,
    schemaVersion: 0,
    peers: [],
    members: [],
    mode: 'snapshot',
    registers: [
      {
        path: [],
        siblings: [
          {
            kind: 'set',
            value: initial(),
            writer: 'seed',
            origin: 'seed',
            hlc: { p: 1, l: 0 },
            epoch: 0,
          },
        ],
        water: {},
      },
    ],
    wm: {},
    reason: 'genesis',
    policy: 'replay',
    extent: {},
    preCutMax: {},
    firstStamps: {},
    receipts: {},
    ranges: {},
    settled: {},
    ...over,
  }) as ServerMsg;

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

type Ending =
  | 'clean close'
  | 'close with a write out'
  | 'clean eject'
  | 'eject with a write out';
const ENDINGS: readonly Ending[] = [
  'clean close',
  'close with a write out',
  'clean eject',
  'eject with a write out',
];

type Answers = {
  readonly atEnd: readonly [boolean, string];
  readonly sameTurn: boolean;
  readonly after: readonly [boolean, string];
};

async function shellAfterEnding(e: Ending): Promise<Answers> {
  const w = scripted();
  const { s, mesh } = shell({ transport: w.factory });
  await settle();
  w.welcome();
  await settle();
  if (e.includes('write out')) {
    s.update((x) => ({ ...x, title: 'out' }));
    await settle();
  }
  if (e.includes('close')) mesh.close();
  else w.eject();
  await settle();
  const atEnd = [mesh.acked(), await outcome(mesh.whenAcked())] as const;
  s.update((x) => ({ ...x, v: 5 }));
  const sameTurn = mesh.acked();
  await settle();
  const after = [mesh.acked(), await outcome(mesh.whenAcked())] as const;
  mesh.close();
  return { atEnd, sameTurn, after };
}

async function seatAfterEnding(e: Ending): Promise<Answers> {
  const w = scripted();
  const seat = agentSeat<State>(initial(), {
    room: 'm',
    writer: 'a',
    transport: w.factory,
  });
  await settle();
  w.welcome();
  await settle();
  if (e.includes('write out')) {
    seat.setAtPath('title', 'out');
    await settle();
  }
  if (e.includes('close')) seat.close();
  else w.eject();
  await settle();
  const atEnd = [seat.acked(), await outcome(seat.whenAcked())] as const;
  seat.doc.v.set(5);
  const sameTurn = seat.acked();
  await settle();
  const after = [seat.acked(), await outcome(seat.whenAcked())] as const;
  seat.close();
  return { atEnd, sameTurn, after };
}

describe('acked() and whenAcked() after an ending, then a write', () => {
  it('meshSync: a close freezes the answer it had; after an eject a write turns it false and whenAcked() rejects with the reason', async () => {
    const seen: Record<string, Answers> = {};
    for (const e of ENDINGS) seen[e] = await shellAfterEnding(e);
    expect(seen).toEqual({
      'clean close': {
        atEnd: [true, 'resolved'],
        sameTurn: true,
        after: [true, 'resolved'],
      },
      'close with a write out': {
        atEnd: [false, 'rejected:closed'],
        sameTurn: false,
        after: [false, 'rejected:closed'],
      },
      'clean eject': {
        atEnd: [true, 'resolved'],
        sameTurn: true,
        after: [false, 'rejected:policy'],
      },
      'eject with a write out': {
        atEnd: [false, 'rejected:policy'],
        sameTurn: false,
        after: [false, 'rejected:policy'],
      },
    });
  });

  it('agentSeat: the same answers, and after an eject the write counts in its own turn', async () => {
    const seen: Record<string, Answers> = {};
    for (const e of ENDINGS) seen[e] = await seatAfterEnding(e);
    expect(seen).toEqual({
      'clean close': {
        atEnd: [true, 'resolved'],
        sameTurn: true,
        after: [true, 'resolved'],
      },
      'close with a write out': {
        atEnd: [false, 'rejected:closed'],
        sameTurn: false,
        after: [false, 'rejected:closed'],
      },
      'clean eject': {
        atEnd: [true, 'resolved'],
        sameTurn: false,
        after: [false, 'rejected:policy'],
      },
      'eject with a write out': {
        atEnd: [false, 'rejected:policy'],
        sameTurn: false,
        after: [false, 'rejected:policy'],
      },
    });
  });
});

describe('acked() in the turn of a write', () => {
  it('meshSync, a documented limit: acked() still reads true in the turn of a store write, false once the engine has taken it up; whenAcked() counts the write at once', async () => {
    const relay = createRelay();
    const { s, mesh } = onRelay(relay, 'a');
    await settle();
    expect([mesh.status(), mesh.acked()]).toEqual(['live', true]);
    s.update((x) => ({ ...x, title: 'x' }));
    const sameTurn = mesh.acked();
    TestBed.tick();
    const nextTick = mesh.acked();
    await settle();
    const landed = mesh.acked();
    s.update((x) => ({ ...x, title: 'y' }));
    const wait = watched(mesh.whenAcked());
    const afterWhenAcked = mesh.acked();
    await settle();
    expect({
      sameTurn,
      nextTick,
      landed,
      afterWhenAcked,
      final: mesh.acked(),
      wait: wait.v,
    }).toEqual({
      sameTurn: true,
      nextTick: false,
      landed: true,
      afterWhenAcked: false,
      final: true,
      wait: 'resolved',
    });
    mesh.close();
  });

  it('agentSeat: acked() is a function and counts a write made in its own turn', async () => {
    const relay = createRelay();
    const seat = agentSeat<State>(initial(), {
      room: 'm',
      writer: 'b',
      transport: directTransport(relay, { writer: 'b', kind: 'agent' }),
    });
    await settle();
    expect([seat.status(), seat.acked()]).toEqual(['live', true]);
    seat.doc.title.set('z');
    const sameTurn = seat.acked();
    await settle();
    expect({ sameTurn, final: seat.acked() }).toEqual({
      sameTurn: false,
      final: true,
    });
    seat.close();
  });
});

function kvStore() {
  const backing = new Map<string, unknown>();
  const flags = { readFails: false, answerLost: false };
  const kv = kvJournalStore({
    get: (k) =>
      flags.readFails ? Promise.reject(new Error('disk')) : backing.get(k),
    set: (k, v) => {
      backing.set(k, v);
      return flags.answerLost
        ? Promise.reject(new Error('lost answer'))
        : undefined;
    },
    del: (k) => void backing.delete(k),
  });
  return { backing, flags, kv };
}

async function ejectedOver(kv: ReturnType<typeof kvStore>['kv']) {
  const w = scripted();
  const t = shell({
    transport: w.factory,
    outbox: { key: 'k', store: kv, crossTab: 'off' },
  });
  await settle();
  w.welcome();
  await settle();
  t.s.update((x) => ({ ...x, title: 'out' }));
  await settle();
  w.eject();
  await settle();
  expect(t.mesh.status()).toBe('ejected');
  return t;
}

describe('clearOutbox() after the handle ended by itself: the two storage reasons', () => {
  it("rejects 'unreadable' when the outbox cannot be read again; a later call over a working store resolves", async () => {
    const st = kvStore();
    const { mesh } = await ejectedOver(st.kv);
    st.flags.readFails = true;
    const first = await outcome(mesh.clearOutbox());
    st.flags.readFails = false;
    expect([first, await outcome(mesh.clearOutbox())]).toEqual([
      'rejected:unreadable',
      'resolved',
    ]);
    mesh.close();
  });

  it("rejects 'storage' when the store does not say whether the wipe was stored; a later call resolves", async () => {
    const st = kvStore();
    const { mesh } = await ejectedOver(st.kv);
    st.flags.answerLost = true;
    const first = await outcome(mesh.clearOutbox());
    st.flags.answerLost = false;
    expect([first, await outcome(mesh.clearOutbox())]).toEqual([
      'rejected:storage',
      'resolved',
    ]);
    mesh.close();
  });
});

// one write the relay refused as a conflict and one it refused outright, so both lists hold an entry
async function refuseTwo(
  w: ReturnType<typeof scripted>,
  write: (title: string) => void,
): Promise<void> {
  const reasons = ['citation', 'order'];
  for (const [i, reason] of reasons.entries()) {
    write(`w${i}`);
    await settle();
    const env = w.envs()[i];
    w.push({
      t: 'drop',
      room: 'm',
      origin: env.origin,
      version: env.version,
      instance: env.instance,
      reason,
      seq: 1,
    } as ServerMsg);
    await settle();
  }
}

describe('clearOutbox() empties conflicts() and unstored()', () => {
  const listed = (h: {
    conflicts(): readonly unknown[];
    unstored(): readonly unknown[];
  }) => ({ conflicts: h.conflicts().length, unstored: h.unstored().length });

  for (const when of ['after an eject', 'while live'] as const) {
    it(`meshSync, ${when}`, async () => {
      const w = scripted();
      const { s, mesh } = shell({
        transport: w.factory,
        outbox: { key: 'k', store: kvStore().kv, crossTab: 'off' },
      });
      await settle();
      w.welcome();
      await settle();
      await refuseTwo(w, (title) => s.update((x) => ({ ...x, title })));
      if (when === 'after an eject') {
        w.eject();
        await settle();
        expect(mesh.status()).toBe('ejected');
      }
      expect(listed(mesh)).toEqual({ conflicts: 1, unstored: 1 });
      const generation = mesh.generation();
      expect(await outcome(mesh.clearOutbox())).toBe('resolved');
      await settle();
      expect(listed(mesh)).toEqual({ conflicts: 0, unstored: 0 });
      expect(mesh.generation()).toEqual(generation);
      mesh.close();
    });

    it(`agentSeat, ${when}`, async () => {
      const w = scripted();
      const seat = agentSeat<State>(initial(), {
        room: 'm',
        writer: 'a',
        transport: w.factory,
      });
      await settle();
      w.welcome();
      await settle();
      await refuseTwo(w, (title) => seat.setAtPath('title', title));
      if (when === 'after an eject') {
        w.eject();
        await settle();
        expect(seat.status()).toBe('ejected');
      }
      expect(listed(seat)).toEqual({ conflicts: 1, unstored: 1 });
      expect(await outcome(seat.clearOutbox())).toBe('resolved');
      await settle();
      expect(listed(seat)).toEqual({ conflicts: 0, unstored: 0 });
      seat.close();
    });
  }
});

describe('a malformed envelope of another origin is dropped, and is not taken as delivered', () => {
  const from = (over: object): ServerMsg =>
    ({
      t: 'env',
      room: 'm',
      env: {
        proto: OP_PROTO_VERSION,
        instance: 'i1',
        origin: 'peer',
        writer: 'p',
        version: 1,
        hlc: { p: 5, l: 0 },
        policyVersion: 0,
        ops: [
          { kind: 'set', path: ['title'], next: 'ok', cites: [], epoch: 0 },
        ],
        seq: 2,
        ...over,
      },
    }) as unknown as ServerMsg;

  it('the same origin and version, well-formed, still lands after it', async () => {
    const w = scripted();
    const { s, mesh } = shell({ transport: w.factory });
    await settle();
    w.welcome();
    await settle();
    w.push(
      from({
        ops: [
          { kind: 'set', path: ['title'], next: 'bad', cites: [], epoch: -1 },
        ],
      }),
    );
    await settle();
    expect([s().title, mesh.health().droppedInvalidEnvelopes]).toEqual([
      'init',
      1,
    ]);
    w.push(from({ seq: 3 }));
    await settle();
    expect(s().title).toBe('ok');
    mesh.close();
  });

  it('ops that are not a list are counted as dropped, and nothing throws', async () => {
    const w = scripted();
    const { s, mesh } = shell({ transport: w.factory });
    await settle();
    w.welcome();
    await settle();
    expect(() => w.push(from({ ops: null }))).not.toThrow();
    await settle();
    expect([s().title, mesh.health().droppedInvalidEnvelopes]).toEqual([
      'init',
      1,
    ]);
    mesh.close();
  });
});

const deadTransport: MeshTransportFactory = () => ({
  send: () => undefined,
  onMessage: () => () => undefined,
  onClose: () => () => undefined,
  close: () => undefined,
});

describe('clearOutbox() on a live handle that runs over memory', () => {
  it('beside an unreadable outbox: the clear resolves and ends the handle cleared, the saved outbox is left, and the next boot that can read it sends its write', async () => {
    const relay = createRelay();
    const st = kvStore();
    const first = shell({
      transport: deadTransport,
      outbox: { key: 'k', store: st.kv, crossTab: 'off' },
    });
    await settle();
    first.s.update((x) => ({ ...x, title: 'saved-offline' }));
    await settle();
    expect(first.mesh.acked()).toBe(false);
    first.mesh.close();
    await settle();
    st.flags.readFails = true;
    const ejects: string[] = [];
    const overMemory = onRelay(relay, 'a', {
      outbox: { key: 'k', store: st.kv, crossTab: 'off' },
      onEject: (r) => ejects.push(r),
    });
    await settle();
    st.flags.readFails = false;
    expect(overMemory.mesh.health().outboxUnreadable).toBe(true);
    const before = JSON.stringify([...st.backing]);
    const cleared = await outcome(overMemory.mesh.clearOutbox());
    await settle();
    const untouched = JSON.stringify([...st.backing]) === before;
    const next = onRelay(relay, 'a', {
      outbox: { key: 'k', store: st.kv, crossTab: 'off' },
    });
    await settle();
    const watcher = onRelay(relay, 'w');
    await settle();
    expect({
      cleared,
      status: overMemory.mesh.status(),
      ejects,
      untouched,
      nextSees: next.s().title,
      roomSees: watcher.s().title,
    }).toEqual({
      cleared: 'resolved',
      status: 'closed',
      ejects: ['cleared'],
      untouched: true,
      nextSees: 'saved-offline',
      roomSees: 'saved-offline',
    });
    next.mesh.close();
    watcher.mesh.close();
  });

  it('with no outbox: the clear discards the write not yet in the room, resolves and ends the handle cleared', async () => {
    const ejects: string[] = [];
    const { s, mesh } = shell({
      transport: deadTransport,
      onEject: (r) => ejects.push(r),
    });
    await settle();
    s.update((x) => ({ ...x, title: 'local' }));
    await settle();
    const before = mesh.acked();
    const cleared = await outcome(mesh.clearOutbox());
    expect({
      before,
      cleared,
      status: mesh.status(),
      ejects,
      acked: mesh.acked(),
      wait: await outcome(mesh.whenAcked()),
    }).toEqual({
      before: false,
      cleared: 'resolved',
      status: 'closed',
      ejects: ['cleared'],
      acked: false,
      wait: 'rejected:cleared',
    });
  });

  describe('with a lock manager', () => {
    let locks: ReturnType<typeof installFakeLocks>;
    beforeEach(() => (locks = installFakeLocks()));
    afterEach(() => locks.restore());

    it("an 'ephemeral' handle beside a tab that holds the outbox: the clear resolves and ends it cleared; the holder's saved write is untouched and still sent", async () => {
      const relay = createRelay();
      const st = kvStore();
      const holder = shell({
        transport: deadTransport,
        outbox: { key: 'k', store: st.kv },
      });
      await settle();
      holder.s.update((x) => ({ ...x, title: 'saved' }));
      await settle();
      expect([holder.mesh.status(), holder.mesh.acked()]).toEqual([
        'connecting',
        false,
      ]);
      const ejects: string[] = [];
      const eph = locks.as(locks.tab(), () =>
        onRelay(relay, 'a', {
          outbox: { key: 'k', store: st.kv, crossTab: 'ephemeral' },
          onEject: (r) => ejects.push(r),
        }),
      );
      await settle();
      expect(eph.mesh.status()).toBe('live');
      eph.s.update((x) => ({ ...x, v: 9 }));
      await settle();
      const before = JSON.stringify([...st.backing]);
      const cleared = await outcome(eph.mesh.clearOutbox());
      await settle();
      const untouched = JSON.stringify([...st.backing]) === before;
      holder.mesh.close();
      await settle();
      const next = onRelay(relay, 'a', { outbox: { key: 'k', store: st.kv } });
      await settle();
      const watcher = onRelay(relay, 'w');
      await settle();
      expect({
        cleared,
        status: eph.mesh.status(),
        ejects,
        untouched,
        next: next.mesh.status(),
        roomSees: watcher.s().title,
      }).toEqual({
        cleared: 'resolved',
        status: 'closed',
        ejects: ['cleared'],
        untouched: true,
        next: 'live',
        roomSees: 'saved',
      });
      next.mesh.close();
      watcher.mesh.close();
    });
  });
});

describe('an outbox whose read fails', () => {
  it('boots live over memory with outboxUnreadable set; health reads live, not storage, and the write held in the boot is acknowledged', async () => {
    const relay = createRelay();
    const ejects: string[] = [];
    const failing = kvJournalStore({
      get: () => Promise.reject(new Error('disk')),
      set: () => Promise.reject(new Error('disk')),
      del: () => Promise.reject(new Error('disk')),
    });
    const { s, mesh } = onRelay(relay, 'a', {
      outbox: { key: 'k', store: failing, crossTab: 'off' },
      onEject: (r) => ejects.push(r),
    });
    s.update((x) => ({ ...x, title: 'held' }));
    const early = outcome(mesh.whenAcked());
    await settle();
    expect({
      status: mesh.status(),
      health: mesh.health().status,
      unreadable: mesh.health().outboxUnreadable,
      acked: mesh.acked(),
      early: await early,
      warned: warn.mock.calls.some((c: unknown[]) =>
        String(c[0]).includes('cannot be read by this build'),
      ),
      clear: await outcome(mesh.clearOutbox()),
      ejects,
      after: mesh.status(),
    }).toEqual({
      status: 'live',
      health: 'live',
      unreadable: true,
      acked: true,
      early: 'resolved',
      warned: true,
      clear: 'resolved',
      ejects: ['cleared'],
      after: 'closed',
    });
  });
});

describe('a clear in the gap after a save', () => {
  it('called at each of the microtasks after storage answered a save: the clear resolves, the handle ends cleared, and nothing is sent after the call', async () => {
    const seen: unknown[] = [];
    for (let k = 0; k <= 8; k++) {
      const backing = new Map<string, unknown>();
      let gate: (() => void)[] | null = null;
      const kv = kvJournalStore({
        get: (key) => backing.get(key),
        set: (key, v) => {
          if (!gate) return void backing.set(key, v);
          const g = gate;
          return new Promise<void>((res) =>
            g.push(() => {
              backing.set(key, v);
              res();
            }),
          );
        },
        del: (key) => void backing.delete(key),
      });
      const w = scripted();
      const ejects: string[] = [];
      const { s, mesh } = shell({
        transport: w.factory,
        outbox: { key: 'k', store: kv, crossTab: 'off' },
        onEject: (r) => ejects.push(r),
      });
      await settle();
      w.welcome();
      await settle();
      gate = [];
      s.update((x) => ({ ...x, title: 'x' }));
      await micro();
      const held = (gate as (() => void)[]).splice(0);
      gate = null;
      expect(held).toHaveLength(1);
      held[0]();
      for (let i = 0; i < k; i++) await Promise.resolve();
      const atCall = w.envs().length;
      const clear = watched(mesh.clearOutbox());
      await settle();
      seen.push({
        k,
        clear: clear.v,
        status: mesh.status(),
        ejects,
        sentAfter: w.envs().length - atCall,
      });
      mesh.close();
    }
    expect(seen).toEqual(
      Array.from({ length: 9 }, (_, k) => ({
        k,
        clear: 'resolved',
        status: 'closed',
        ejects: ['cleared'],
        sentAfter: 0,
      })),
    );
  });
});

describe('a conflict answered, then an empty room', () => {
  it('discard() answers the conflict and leaves the store as it is; the seed of an empty room is the store as it stands, holding that write', async () => {
    const w = scripted();
    const { s, mesh } = shell({ transport: w.factory });
    await settle();
    w.welcome();
    await settle();
    s.update((x) => ({ ...x, title: 'x' }));
    await settle();
    const [env] = w.envs();
    w.push({
      t: 'drop',
      room: 'm',
      origin: env.origin,
      version: env.version,
      instance: env.instance,
      reason: 'citation',
      seq: 1,
    } as ServerMsg);
    await settle();
    expect(mesh.conflicts().map((c) => c.cause)).toEqual(['citation']);
    mesh.conflicts()[0].discard();
    await settle();
    expect({
      conflicts: mesh.conflicts().length,
      title: s().title,
      acked: mesh.acked(),
    }).toEqual({ conflicts: 0, title: 'x', acked: true });
    const before = w.envs().length;
    w.welcome({
      instance: 'j1',
      lineage: 'M',
      empty: true,
      registers: [],
      seq: 0,
    });
    await settle();
    expect(
      w
        .envs()
        .slice(before)
        .map((e) => ({ seed: e.seed, ops: e.ops })),
    ).toEqual([
      {
        seed: true,
        ops: [
          {
            kind: 'set',
            path: [],
            next: { title: 'x', v: 0 },
            cites: [],
            epoch: 0,
          },
        ],
      },
    ]);
    mesh.close();
  });
});

function rankedStore() {
  const map = new Map<string, { value: unknown; rank: number }>();
  const held: { tab: string; land(): void }[] = [];
  let holds: (tab: string) => boolean = () => false;
  const apply = (key: string, value: unknown, rank: number): boolean => {
    const cur = map.get(key);
    if (cur && cur.rank >= rank) return false;
    map.set(key, structuredClone({ value, rank }));
    return true;
  };
  const tab = (name: string): JournalStore => ({
    get: (key) => structuredClone(map.get(key)),
    claim: (key, value, rank) => {
      if (!holds(name)) return apply(key, value, rank);
      const copy = structuredClone(value);
      return new Promise<boolean>((resolve) =>
        held.push({ tab: name, land: () => resolve(apply(key, copy, rank)) }),
      );
    },
    del: (key) => void map.delete(key),
  });
  return {
    tab,
    hold: (f: (tab: string) => boolean) => (holds = f),
    land: (name: string) => {
      const i = held.findIndex((h) => h.tab === name);
      held.splice(i, 1)[0].land();
    },
  };
}

describe('a save still on its way when its tab ends', () => {
  it("lands after the next tab has read the outbox: that tab's next save is refused and its handle ends ejected 'moved', health storage 'moved'", async () => {
    const st = rankedStore();
    const wa = scripted();
    const a = shell({
      transport: wa.factory,
      outbox: { key: 'k', store: st.tab('A'), crossTab: 'off' },
    });
    await settle();
    wa.welcome();
    await settle();
    expect(a.mesh.status()).toBe('live');
    st.hold((t) => t === 'A');
    a.s.update((x) => ({ ...x, title: 'late' }));
    await micro();
    a.mesh.close();
    const ejects: string[] = [];
    const b = shell({
      transport: scripted().factory,
      outbox: { key: 'k', store: st.tab('B'), crossTab: 'off' },
      onEject: (r) => ejects.push(r),
    });
    await settle();
    const before = b.mesh.status();
    st.land('A');
    await settle();
    b.s.update((x) => ({ ...x, v: 2 }));
    await settle();
    expect({
      before,
      status: b.mesh.status(),
      health: [b.mesh.health().status, b.mesh.health().reason],
      ejects,
    }).toEqual({
      before: 'connecting',
      status: 'ejected',
      health: ['storage', 'moved'],
      ejects: ['moved'],
    });
    b.mesh.close();
  });
});

const peer = onRelay;
const seat = (relay: Relay, writer: string, over?: object) =>
  agentSeat<State>(initial(), {
    room: 'm',
    writer,
    transport: directTransport(relay, { writer, kind: 'agent' }),
    ...over,
  });

describe('whenReady', () => {
  it('meshSync: whenReady that never settles, then close: status, acked, whenAcked', async () => {
    const relay = createRelay();
    const { mesh } = peer(relay, 'a', {
      whenReady: () => new Promise<void>(() => undefined),
    });
    await settle();
    expect(mesh.status()).toBe('connecting');
    const before = outcome(mesh.whenAcked());
    mesh.close();
    await settle();
    expect({
      status: mesh.status(),
      acked: mesh.acked(),
      before: await before,
      after: await outcome(mesh.whenAcked()),
    }).toEqual({
      status: 'closed',
      acked: true,
      before: 'resolved',
      after: 'resolved',
    });
  });

  it('meshSync: whenReady that throws synchronously is treated as ready', async () => {
    const relay = createRelay();
    const { mesh } = peer(relay, 'a', {
      whenReady: () => {
        throw new Error('boom');
      },
    });
    await settle();
    expect(mesh.status()).toBe('live');
  });
});

describe('every public member after close', () => {
  it('meshSync: every member called after close throws nothing', async () => {
    const relay = createRelay();
    const { s, mesh } = peer(relay, 'a');
    await settle();
    const originAtClose = mesh.origin();
    mesh.close();
    await settle();
    const thrown: string[] = [];
    const tryIt = (name: string, fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        thrown.push(`${name}: ${(e as Error).message}`);
      }
    };
    tryIt('setPresence', () => mesh.setPresence({ a: 1 }));
    tryIt('send', () => mesh.send('x', { a: 1 }));
    tryIt('direct', () => mesh.direct(() => undefined)());
    tryIt('declareReady', () => mesh.declareReady(true));
    tryIt('fork', () => {
      const f = mesh.fork();
      f.store.title.set('f');
      f.ops();
      f.commit();
      f.rebase();
      f.discard();
    });
    tryIt('override', () =>
      mesh.sync.override(() => s.update((x) => ({ ...x, v: 9 }))),
    );
    tryIt('captureFrontier', () => mesh.sync.captureFrontier());
    tryIt('commitScope', () =>
      mesh.sync.commitScope({ seq: 0 }, () => undefined),
    );
    tryIt('liveAt', () => mesh.sync.liveAt(['title']));
    tryIt('liveUnder', () => mesh.sync.liveUnder([]));
    tryIt('appliedFrontier', () => mesh.sync.appliedFrontier());
    tryIt('signaling', () => {
      mesh.signaling.send({ t: 'signal', room: 'm', to: 'x', data: {} });
      mesh.signaling.onMessage(() => undefined)();
      mesh.signaling.members();
    });
    tryIt('close again', () => mesh.close());
    const clear = await outcome(mesh.clearOutbox());
    await settle();
    expect({
      thrown,
      clear,
      origin: mesh.origin(),
      status: mesh.status(),
    }).toEqual({
      thrown: [],
      clear: 'rejected:closed',
      origin: originAtClose,
      status: 'closed',
    });
  });

  it('agentSeat: every member called after close throws nothing', async () => {
    const relay = createRelay();
    const a = seat(relay, 'a');
    await settle();
    a.close();
    await settle();
    const thrown: string[] = [];
    const tryIt = (name: string, fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        thrown.push(`${name}: ${(e as Error).message}`);
      }
    };
    tryIt('setPresence', () => a.setPresence({ a: 1 }));
    tryIt('send', () => a.send('x', { a: 1 }));
    tryIt('direct', () => a.direct(() => undefined)());
    tryIt('declareReady', () => a.declareReady(true));
    tryIt('write', () => a.write(() => a.doc.v.set(3)));
    tryIt('fork', () => {
      const f = a.fork();
      f.store.title.set('f');
      f.commit();
      f.rebase();
      f.discard();
    });
    tryIt('override', () => a.sync.override(() => a.doc.v.set(9)));
    tryIt('captureFrontier', () => a.sync.captureFrontier());
    tryIt('liveAt', () => a.sync.liveAt(['title']));
    tryIt('appliedFrontier', () => a.sync.appliedFrontier());
    tryIt('stableSnapshot', () => a.stableSnapshot());
    tryIt('changes', () => a.changes(() => undefined)());
    tryIt('close again', () => a.close());
    const clear = await outcome(a.clearOutbox());
    expect({
      thrown,
      clear,
      status: a.status(),
      peers: a.peers(),
      snap: a.stableSnapshot(),
    }).toEqual({
      thrown: [],
      clear: 'rejected:closed',
      status: 'closed',
      peers: [],
      snap: null,
    });
  });
});

describe('two seats sharing one store context', () => {
  it('two seats over one context keep their own replicas and both converge', async () => {
    const relay = createRelay();
    const context = createStoreContext();
    const a = seat(relay, 'a', { context });
    await settle();
    const b = seat(relay, 'b', { context });
    await settle();
    a.setAtPath('title', 'from-a');
    await settle();
    b.setAtPath('v', 7);
    await settle();
    expect({ a: a.snapshot(), b: b.snapshot() }).toEqual({
      a: { title: 'from-a', v: 7 },
      b: { title: 'from-a', v: 7 },
    });
    expect({ ea: a.acked(), eb: b.acked() }).toEqual({ ea: true, eb: true });
  });
});

describe('a seat across a generation cut', () => {
  it('a live seat across a compaction cut: events, change seqs, stable snapshots', async () => {
    const relay = createRelay({ policy: { verifyCitations: true } as never });
    const a = seat(relay, 'a');
    await settle();
    const b = seat(relay, 'b');
    const events: string[] = [];
    b.changes((e) => events.push(`${e.kind}@${e.seq}`));
    await settle();
    a.setAtPath('v', 1);
    await settle();
    a.setAtPath('v', 2);
    await settle();
    const before = b.stableSnapshot();
    expect(relay.cut('m', { reason: 'compaction' })).toBeTruthy();
    await settle();
    const atCut = b.stableSnapshot();
    a.setAtPath('title', 'post');
    await settle();
    const after = b.stableSnapshot();
    const changeSeqs: number[] = [];
    let bad = '';
    for (const e of events) {
      const [kind, seq] = e.split('@');
      if (kind === 'resync') changeSeqs.length = 0;
      else {
        if (
          changeSeqs.length &&
          Number(seq) <= changeSeqs[changeSeqs.length - 1]
        )
          bad = e;
        changeSeqs.push(Number(seq));
      }
    }
    expect({ events, before, atCut, after }).toEqual({
      events: ['resync@1', 'change@2', 'change@3', 'resync@4', 'change@5'],
      before: { seq: 3, doc: { title: 'init', v: 2 } },
      atCut: { seq: 4, doc: { title: 'init', v: 2 } },
      after: { seq: 5, doc: { title: 'post', v: 2 } },
    });
    expect(bad).toBe('');
    expect(events.filter((e) => e.startsWith('resync')).length).toBeGreaterThan(
      1,
    );
    if (before && after && before.seq === after.seq)
      expect(after.doc).toEqual(before.doc);
    expect(b.snapshot()).toEqual(a.snapshot());
    a.close();
    b.close();
  });
});

describe('a slow store', () => {
  it('storing, acked() and whenAcked() agree at every moment of a slow save', async () => {
    const relay = createRelay();
    const backing = new Map<string, unknown>();
    let gate: (() => void)[] | null = null;
    const kv = kvJournalStore({
      get: (k) => backing.get(k),
      set: (k, v) => {
        if (!gate) return void backing.set(k, v);
        const g = gate;
        return new Promise<void>((r) =>
          g.push(() => {
            backing.set(k, v);
            r();
          }),
        );
      },
      del: (k) => void backing.delete(k),
    });
    const { s, mesh } = peer(relay, 'a', {
      outbox: { key: 'k', store: kv, crossTab: 'off' },
    });
    await settle();
    expect(mesh.status()).toBe('live');
    const seen: string[] = [];
    const look = (label: string, p: Promise<string>, done: { v?: string }) =>
      seen.push(
        `${label}:storing=${mesh.health().storing},acked=${mesh.acked()},wait=${done.v ?? 'pending'}`,
      );
    gate = [];
    s.update((x) => ({ ...x, title: 'slow' }));
    await settle();
    const done: { v?: string } = {};
    const p = outcome(mesh.whenAcked()).then((v) => (done.v = v));
    await settle();
    look('held', p, done);
    const g = gate as (() => void)[];
    gate = null;
    for (const f of g.splice(0)) f();
    await settle();
    look('released', p, done);
    expect(seen).toEqual([
      'held:storing=1,acked=false,wait=pending',
      'released:storing=0,acked=true,wait=resolved',
    ]);
    mesh.close();
  });
});

describe('after an eject, and a whenReady that resolves after close', () => {
  it('both shells: setPresence, send, declareReady after an eject send nothing; health and status stay', async () => {
    const wires = [scripted(), scripted()];
    const ejects: string[] = [];
    const seatA = agentSeat<State>(initial(), {
      room: 'm',
      writer: 'a',
      transport: wires[0].factory,
      onEject: (r) => ejects.push(`seat:${r}`),
    });
    const shell = TestBed.runInInjectionContext(() =>
      meshSync(store<State>(initial()), {
        room: 'm',
        writer: 'b',
        transport: wires[1].factory,
        onEject: (r) => ejects.push(`shell:${r}`),
      }),
    );
    await settle();
    for (const w of wires) w.push(welcome(w.rid()));
    await settle();
    expect([seatA.status(), shell.status()]).toEqual(['live', 'live']);
    wires[0].push({ t: 'eject', room: 'm', writer: 'a', reason: 'policy' });
    wires[1].push({ t: 'eject', room: 'm', writer: 'b', reason: 'policy' });
    await settle();
    const before = wires.map((w) => w.sent.length);
    const healthAt = shell.health();
    seatA.setPresence({ x: 1 });
    seatA.send('peer-b', { x: 1 });
    seatA.declareReady(true);
    shell.setPresence({ x: 1 });
    shell.send('peer-b', { x: 1 });
    shell.declareReady(true);
    await settle();
    expect({
      sent: wires.map((w) => w.sent.length),
      ejects,
      statuses: [seatA.status(), shell.status()],
      health: shell.health(),
    }).toEqual({
      sent: before,
      ejects: ['seat:policy', 'shell:policy'],
      statuses: ['ejected', 'ejected'],
      health: healthAt,
    });
    expect(healthAt.status).toBe('ejected');
    seatA.close();
    shell.close();
  });

  it('meshSync: a whenReady that resolves after close connects nothing', async () => {
    const wire = scripted();
    let ready!: () => void;
    const shell = TestBed.runInInjectionContext(() =>
      meshSync(store<State>(initial()), {
        room: 'm',
        writer: 'b',
        transport: wire.factory,
        whenReady: () => new Promise<void>((r) => (ready = r)),
      }),
    );
    await settle();
    shell.close();
    ready();
    await settle();
    expect({ sent: wire.sent.length, status: shell.status() }).toEqual({
      sent: 0,
      status: 'closed',
    });
  });
});

// README examples, type-checked by the build of this file; never run
export const readmeExamples = (
  currentUserId: string,
  agentId: string,
  x: number,
  y: number,
): void => {
  type Board = { title: string; todos: { id: string }[] };
  const initialBoard = (): Board => ({ title: '', todos: [] });
  const board = store<Board>(initialBoard());
  const mesh = meshSync(board, {
    room: 'board-42',
    writer: currentUserId,
    transport: webSocketTransport('wss://sync.example.com'),
  });
  const st:
    | 'connecting'
    | 'waiting'
    | 'live'
    | 'reconnecting'
    | 'ejected'
    | 'closed' = mesh.status();
  void st;
  const origin = mesh.origin();
  if (origin !== null && mesh.status() === 'live') {
    peerLinks({ room: 'board-42', origin, signaling: mesh.signaling });
  }
  const transport = webSocketTransport('wss://sync.example.com');
  meshSync(board, {
    room: 'board-42',
    writer: currentUserId,
    transport,
    policies: [
      { path: 'todos', merge: keyedArray((t) => (t as { id: string }).id) },
      { path: 'title', merge: preserve },
    ],
  });
  const leafy = new Set(['lint', 'lint.rules', 'lint.suppress']);
  meshSync(board, {
    room: 'r',
    writer: currentUserId,
    transport,
    emit: { added: (path) => (leafy.has(path.join('.')) ? 'leaves' : 'whole') },
  });
  const yjsDoc: MergeFn = (_ancestor, mine) => mine;
  meshSync(board, {
    room: 'r',
    writer: currentUserId,
    transport,
    policies: [{ path: 'doc', merge: yjsDoc }],
  });
  meshSync(board, {
    room: 'board-42',
    writer: currentUserId,
    transport,
    outbox: { key: 'board-42', store: journalStore({ get, update, del }) },
    whenReady: () => Promise.resolve(),
  });
  tabSync(board, { id: 'board-42' });
  mesh.setPresence({ cursor: [x, y], section: 'pricing' });
  for (const p of mesh.peers()) void [p.writer, p.origin, p.data];
  mesh.send('o', { ask: 'list' });
  const stop = mesh.direct(({ from, data }) => void [from, data]);
  stop();
  meshSync(board, {
    room: 'r',
    writer: currentUserId,
    transport,
    ctx: { kind: 'human', claims: { role: 'editor' } },
  });
  const seat = agentSeat(initialBoard(), {
    room: 'board-42',
    writer: agentId,
    transport: webSocketTransport('wss://sync.example.com'),
    ctx: { kind: 'agent' },
    onEject: (reason) => void reason,
  });
  seat.snapshot();
  const activity: string[] = [];
  seat.changes((e) => {
    if (e.kind === 'change')
      activity.push(...e.ops.map((op) => describeOp(op, e.writer)));
  });
  seat.setAtPath('tasks.t1.done', true);
  seat.setPresence({ name: 'Scribe', kind: 'agent' });
  const proposal = seat.fork();
  setAtPath(proposal.store, 'plan.endDate', '2026-10-11');
  const staged: readonly StoreOp[] = proposal.ops();
  void staged;
  proposal.commit();
  proposal.rebase();
  proposal.discard();
  let base = seat.stableSnapshot();
  if (base) void [base.seq, base.doc.title];
  base = null;
  const h = mesh.health();
  const hs: number = h.storing;
  void [
    hs,
    h.status,
    h.reason,
    h.lastSyncedAt,
    h.droppedOfflineWrites,
    h.outboxUnreadable,
    h.droppedInvalidEnvelopes,
  ];
  const ok: boolean = mesh.acked();
  void [ok, mesh.whenAcked()];
  for (const w of mesh.unstored()) {
    void [w.env, w.reason];
    w.dismiss();
  }
  meshSync(board, { room: 'r', writer: 'w', transport, schemaVersion: 2 });
  meshSync(board, {
    room: 'r',
    writer: 'w',
    transport,
    handshake: { timeoutMs: 10_000, maxTimeoutMs: 60_000 },
    onDisconnect: (code, reason) => void [code, reason],
  });
  const relay = createRelay({
    iceServers: (room, o) => [
      { urls: 'turn:turn.example.com', username: room + o },
    ],
  });
  directTransport(relay, { writer: 'w' }, { byReference: true });
  const rtc = webRtcMesh(board, {
    room: 'call-7',
    writer: currentUserId,
    signaling: webSocketTransport('wss://sync.example.com'),
    channels: [presenceChannel],
  });
  const pointers = rtcPresence<{ x: number; y: number }>(rtc.links, {
    roster: rtc.links.onMembers,
  });
  pointers.set({ x, y });
  const m: ReadonlyMap<string, { x: number; y: number }> = pointers.peers();
  void [m, rtc.origin];
  const links = peerLinks({
    room: 'call-7',
    origin: 'tab',
    signaling: webSocketTransport('wss://sync.example.com'),
    channels: [presenceChannel],
  });
  links.stalled();
  rtcPeerConnector({ iceServers: [] });
};

describe('the sync surface', () => {
  it('is one object for the life of the handle: taken before the boot, it works over the engine once the outbox has loaded', async () => {
    const relay = createRelay();
    const { s, mesh } = onRelay(relay, 'a');
    const early = mesh.sync;
    const before = early.liveAt(['title']).length;
    await settle();
    s.update((x) => ({ ...x, title: 'x' }));
    await settle();
    expect({
      same: mesh.sync === early,
      before,
      after: early.liveAt(['title']).length,
    }).toEqual({ same: true, before: 0, after: 1 });
    mesh.close();
  });
});
