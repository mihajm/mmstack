import {
  createRelay,
  pathPrefixAcl,
  type ClientMsg,
  type PrincipalCtx,
  type Relay,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import { createStoreContext, store } from '@mmstack/primitives/core';
import { agentSeat, describeOp, setAtPath, type SeatEvent } from './agent-seat';
import { directTransport, type MeshTransportFactory } from './transport';

type Doc = { title: string; nested: { a: number } };
const initial = (): Doc => ({ title: 'init', nested: { a: 0 } });
const ROOM = 'c';

const seat = (relay: Relay, writer: string, over?: object) =>
  agentSeat<Doc>(initial(), {
    room: ROOM,
    writer,
    transport: directTransport(relay, { writer, kind: 'agent' }),
    ...over,
  });

const microtasks = async (n = 4) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

// the seat starts after its journal loads and records each write before sending it
const settle = async (): Promise<void> => {
  await microtasks(20);
  await new Promise<void>((r) => setTimeout(r, 0));
  await microtasks(20);
};

// the first seat seeds the empty room before the second joins
const pair = async (relay: Relay) => {
  const a = seat(relay, 'a');
  await settle();
  const b = seat(relay, 'b');
  await settle();
  return { a, b };
};

function pausable(relay: Relay, ctx: PrincipalCtx) {
  const inner = directTransport(relay, ctx);
  let paused = false;
  const queue: ServerMsg[] = [];
  let dispatch: ((m: ServerMsg) => void) | undefined;
  const factory: MeshTransportFactory = () => {
    const t = inner();
    const cbs = new Set<(m: ServerMsg) => void>();
    dispatch = (m) => {
      for (const cb of [...cbs]) cb(m);
    };
    t.onMessage((m) => (paused ? queue.push(m) : dispatch?.(m)));
    return {
      send: (m) => t.send(m),
      onMessage: (cb) => {
        cbs.add(cb);
        return () => cbs.delete(cb);
      },
      onClose: (cb) => t.onClose(cb),
      close: () => t.close(),
    };
  };
  return {
    factory,
    pause: () => (paused = true),
    resume: () => {
      paused = false;
      for (const m of queue.splice(0)) dispatch?.(m);
    },
  };
}

function scripted() {
  const sent: ClientMsg[] = [];
  let deliver: ((m: ServerMsg) => void) | undefined;
  const factory: MeshTransportFactory = () => ({
    send: (m) => sent.push(m),
    onMessage: (cb) => {
      deliver = cb;
      return () => (deliver = undefined);
    },
    onClose: () => () => undefined,
    close: () => undefined,
  });
  const rid = (): number | undefined => {
    const hello = sent.findLast((m) => m.t === 'hello');
    return hello?.t === 'hello' ? hello.rid : undefined;
  };
  return { sent, factory, rid, push: (m: ServerMsg) => deliver?.(m) };
}

const snapshotWelcome = (seq: number, rid: number | undefined): ServerMsg =>
  ({
    t: 'welcome',
    room: ROOM,
    rid,
    seq,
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
  }) as ServerMsg;

describe('agentSeat: direct doc writes', () => {
  it('a seat joins under an origin that starts with originPrefix', async () => {
    const joined: string[] = [];
    const relay = createRelay({
      onJoin: (_room, _ctx, origin) => joined.push(origin),
    });
    const a = seat(relay, 'a', { originPrefix: 'a/' });
    await settle();
    expect(joined).toHaveLength(1);
    expect(joined[0].startsWith('a/')).toBe(true);
    expect(joined[0].length).toBeGreaterThan('a/'.length);
    a.close();
  });

  it('a write straight to seat.doc reaches the room on its own, and so does the next one', async () => {
    const relay = createRelay();
    const { a, b } = await pair(relay);
    a.doc.title.set('direct1');
    await settle();
    expect(b.snapshot().title).toBe('direct1');
    a.doc.nested.a.set(2);
    await settle();
    expect(b.snapshot().nested.a).toBe(2);
    a.close();
    b.close();
  });

  it('acked() and whenAcked() count an unflushed doc write as outstanding', async () => {
    const relay = createRelay();
    const gate = pausable(relay, { writer: 'a', kind: 'agent' });
    const a = agentSeat<Doc>(initial(), {
      room: ROOM,
      writer: 'a',
      transport: gate.factory,
    });
    await settle();
    gate.pause();
    a.doc.title.set('x');
    expect(a.acked()).toBe(false);
    let landed = false;
    const barrier = a.whenAcked().then(() => (landed = true));
    await settle();
    expect(landed).toBe(false);
    gate.resume();
    await barrier;
    expect(a.acked()).toBe(true);
    a.close();
  });
});

describe('agentSeat: acked across the end of a seat', () => {
  it('a doc write in the same tick as close() counts as outstanding: acked() false, whenAcked() rejects', async () => {
    const relay = createRelay({ onCommit: () => new Promise(() => undefined) });
    const a = seat(relay, 'a');
    await settle();
    a.doc.title.set('same-tick');
    a.close();
    expect(a.acked()).toBe(false);
    await expect(a.whenAcked()).rejects.toThrow('closed');
  });

  it('closeWhenAcked() sends a write made in the same tick before it closes; close() does not', async () => {
    const relay = createRelay();
    const { a, b } = await pair(relay);
    a.doc.title.set('last');
    const done = a.closeWhenAcked();
    expect(a.status()).not.toBe('closed');
    await done;
    expect(a.status()).toBe('closed');
    await settle();
    expect(b.snapshot().title).toBe('last');

    const c = seat(relay, 'c');
    await settle();
    c.doc.title.set('lost');
    c.close();
    await settle();
    expect(b.snapshot().title).toBe('last');
    b.close();
  });

  it('closeWhenAcked() waits on a relay that does not answer, and close() ends the wait with closed', async () => {
    const relay = createRelay({ onCommit: () => new Promise(() => undefined) });
    const a = seat(relay, 'a');
    await settle();
    a.doc.title.set('held');
    let outcome = 'pending';
    const done = a.closeWhenAcked().then(
      () => (outcome = 'resolved'),
      (e: unknown) => (outcome = e instanceof Error ? e.message : 'rejected'),
    );
    await settle();
    expect(outcome).toBe('pending');
    expect(a.status()).not.toBe('closed');
    a.close();
    await done;
    expect(outcome).toBe('closed');
    expect(a.status()).toBe('closed');
  });

  it('closeWhenAcked() closes and rejects with the reason when a write can no longer land', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const policy = pathPrefixAcl([
        { prefix: ['nested'], allow: () => true },
        { prefix: [], allow: (ctx) => ctx.writer !== 'scoped' },
      ]);
      const relay = createRelay({ policy });
      const owner = seat(relay, 'owner');
      await settle();
      const rogue = seat(relay, 'scoped', { policy });
      await settle();
      rogue.setAtPath('title', 'out-of-scope');
      await expect(rogue.closeWhenAcked()).rejects.toThrow('can-write');
      expect(rogue.status()).toBe('ejected');
      expect(owner.snapshot().title).toBe('init');
      owner.close();
    } finally {
      warn.mockRestore();
    }
  });

  it('a clean close keeps acked() true and never calls onEject', async () => {
    const relay = createRelay();
    const onEject = vi.fn();
    const a = seat(relay, 'a', { onEject });
    a.setAtPath('title', 'landed');
    await a.whenAcked();
    a.close();
    expect(a.status()).toBe('closed');
    expect(a.acked()).toBe(true);
    await expect(a.whenAcked()).resolves.toBeUndefined();
    expect(onEject).not.toHaveBeenCalled();
  });

  it('an emit-side policy reject: acked() false, whenAcked() rejects with the reason, no stable snapshot', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const policy = pathPrefixAcl([
        { prefix: ['nested'], allow: () => true },
        { prefix: [], allow: (ctx) => ctx.writer !== 'scoped' },
      ]);
      const relay = createRelay({ policy });
      const owner = seat(relay, 'owner');
      await settle();
      const rogue = seat(relay, 'scoped', { policy });
      await settle();
      expect(rogue.status()).toBe('live');
      rogue.setAtPath('title', 'out-of-scope');
      await settle();
      expect(rogue.status()).toBe('ejected');
      expect(rogue.acked()).toBe(false);
      await expect(rogue.whenAcked()).rejects.toThrow('can-write');
      expect(rogue.stableSnapshot()).toBeNull();
      expect(owner.snapshot().title).toBe('init');
      owner.close();
      rogue.close();
    } finally {
      warn.mockRestore();
    }
  });

  it('a seat without onEject is ejected without throwing', async () => {
    const wire = scripted();
    const a = agentSeat<Doc>(initial(), {
      room: ROOM,
      writer: 'a',
      transport: wire.factory,
    });
    await settle();
    expect(() =>
      wire.push({ t: 'reject', room: ROOM, reason: 'proto' } as ServerMsg),
    ).not.toThrow();
    expect(a.status()).toBe('ejected');
    a.close();
  });

  it('a write after an eject never lands: acked() false, whenAcked() rejects', async () => {
    const wire = scripted();
    const a = agentSeat<Doc>(initial(), {
      room: ROOM,
      writer: 'a',
      transport: wire.factory,
    });
    await settle();
    wire.push(snapshotWelcome(3, wire.rid()));
    await settle();
    wire.push({ t: 'reject', room: ROOM, reason: 'proto' } as ServerMsg);
    await settle();
    expect(a.acked()).toBe(true);
    a.setAtPath('title', 'orphaned');
    expect(a.acked()).toBe(false);
    await expect(a.whenAcked()).rejects.toThrow('proto');
    a.close();
  });
});

describe('agentSeat: peers, changes, fork', () => {
  it('peers() lists another seat with its presence payload', async () => {
    const relay = createRelay();
    const { a, b } = await pair(relay);
    b.setPresence({ name: 'B' });
    await settle();
    expect(a.peers()).toEqual([
      expect.objectContaining({ writer: 'b', data: { name: 'B' } }),
    ]);
    a.close();
    b.close();
  });

  it('the unsubscribe returned by changes() stops the stream', async () => {
    const relay = createRelay();
    const { a, b } = await pair(relay);
    const seen: SeatEvent[] = [];
    const off = a.changes((e) => seen.push(e));
    b.setAtPath('title', 'one');
    await settle();
    expect(seen).toHaveLength(1);
    off();
    b.setAtPath('title', 'two');
    await settle();
    expect(seen).toHaveLength(1);
    a.close();
    b.close();
  });

  it('fork rebase() re-observes the room, so the commit supersedes the edit it saw', async () => {
    const relay = createRelay();
    const { a, b } = await pair(relay);
    const proposal = b.fork();
    a.setAtPath('title', 'room-edit');
    await settle();
    proposal.rebase();
    setAtPath(proposal.store, 'title', 'reviewed');
    proposal.commit();
    await settle();
    expect(a.snapshot().title).toBe('reviewed');
    expect(a.sync.liveAt(['title'])).toHaveLength(1);
    a.close();
    b.close();
  });

  it('without rebase() the commit stays concurrent with the room edit', async () => {
    const relay = createRelay();
    const { a, b } = await pair(relay);
    const proposal = b.fork();
    a.setAtPath('title', 'room-edit');
    await settle();
    setAtPath(proposal.store, 'title', 'stale');
    proposal.commit();
    await settle();
    expect(a.sync.liveAt(['title'])).toHaveLength(2);
    a.close();
    b.close();
  });

  it('fork discard() drops the staged edits and re-observes the room', async () => {
    const relay = createRelay();
    const { a, b } = await pair(relay);
    const proposal = b.fork();
    setAtPath(proposal.store, 'title', 'staged');
    a.setAtPath('title', 'room-edit');
    await settle();
    proposal.discard();
    expect(proposal.ops()).toEqual([]);
    expect(proposal.store().title).toBe('room-edit');
    setAtPath(proposal.store, 'title', 'after-discard');
    proposal.commit();
    await settle();
    expect(a.snapshot().title).toBe('after-discard');
    expect(a.sync.liveAt(['title'])).toHaveLength(1);
    a.close();
    b.close();
  });
});

describe('setAtPath: containers that are missing, null or arrays', () => {
  type Loose = {
    list: number[];
    meta: { x?: number } | null;
    opt?: { x?: number };
    tasks: Record<string, unknown>;
  };
  const make = () =>
    store<Loose>(
      { list: [1, 2], meta: null, opt: undefined, tasks: {} },
      createStoreContext(),
    );

  it('appends an array item by index and keeps the array an array', () => {
    const s = make();
    setAtPath(s, 'list.2', 3);
    expect(Array.isArray(s().list)).toBe(true);
    expect(s().list).toEqual([1, 2, 3]);
    setAtPath(s, ['list', 3, 'deep'], 1);
    expect(Array.isArray(s().list)).toBe(true);
    expect(s().list).toEqual([1, 2, 3, { deep: 1 }]);
  });

  it('replaces a null intermediate with a container', () => {
    const s = make();
    setAtPath(s, 'meta.x', 1);
    expect(s().meta).toEqual({ x: 1 });
  });

  it('replaces an undefined intermediate with a container', () => {
    const s = make();
    setAtPath(s, 'opt.x', 1);
    expect(s().opt).toEqual({ x: 1 });
  });

  it('sets an absent root key named like a store method', () => {
    const s = make();
    setAtPath(s, ['update'], 1);
    setAtPath(s, 'set.inner', 2);
    expect((s() as Record<string, unknown>)['update']).toBe(1);
    expect((s() as Record<string, unknown>)['set']).toEqual({ inner: 2 });
    expect(s().list).toEqual([1, 2]);
  });
});

describe('describeOp: values JSON cannot print', () => {
  it('narrates an undefined value without throwing', () => {
    expect(
      describeOp({ kind: 'set', path: ['a'], next: undefined } as never, 'w'),
    ).toBe('w set a to undefined');
  });
});
