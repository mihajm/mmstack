import {
  createRelay,
  type ClientMsg,
  type PrincipalCtx,
  type Relay,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import { OP_PROTO_VERSION } from '@mmstack/primitives/core';
import { agentSeat, setAtPath } from './agent-seat';
import { directTransport, type MeshTransportFactory } from './transport';

type Doc = { title: string; nested: { a: number } };
const initial = (): Doc => ({ title: 'init', nested: { a: 0 } });
const ROOM = 'w';

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise<void>((r) => setTimeout(r, 0));
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** Holds inbound frames while paused and hands them over one at a time. */
function steppedTransport(relay: Relay, ctx: PrincipalCtx) {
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
    t.onMessage((m) => {
      if (paused) queue.push(m);
      else dispatch?.(m);
    });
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
    queued: () => queue.map((m) => m.t),
    pause: () => {
      paused = true;
    },
    step: () => {
      const m = queue.shift();
      if (m) dispatch?.(m);
    },
    resume: () => {
      paused = false;
      for (const m of queue.splice(0)) dispatch?.(m);
    },
  };
}

describe('agentSeat stableSnapshot is a window around a refusal', () => {
  it('turns null at a refusal, returns once the rehydrate lands, and an old held conflict does not end it again', async () => {
    const relay = createRelay({ policy: { canBump: () => false } });
    const gate = steppedTransport(relay, { writer: 'a', kind: 'agent' });
    const a = agentSeat<Doc>(initial(), {
      room: ROOM,
      writer: 'a',
      transport: gate.factory,
    });
    await settle(); // the room is seeded before b joins
    const b = agentSeat<Doc>(initial(), {
      room: ROOM,
      writer: 'b',
      transport: directTransport(relay, { writer: 'b', kind: 'agent' }),
    });
    await settle();
    a.setAtPath('title', 'base');
    await settle();
    expect(a.stableSnapshot()).toEqual({
      seq: relay.room(ROOM)!.seq,
      doc: { ...initial(), title: 'base' },
    });

    gate.pause();
    a.write(() => a.sync.override(() => setAtPath(a.doc, 'title', 'loud')));
    a.write(() => a.sync.override(() => setAtPath(a.doc, 'title', 'louder')));
    await settle();
    expect(gate.queued()).toEqual(['drop', 'drop']);
    expect(a.stableSnapshot()).toBeNull();

    gate.step();
    gate.step();
    await settle();
    expect(a.snapshot().title).toBe('louder'); // still applied: the rehydrate has not landed
    expect(a.acked()).toBe(false); // both conflicts are held
    expect(a.stableSnapshot()).toBeNull();
    expect(gate.queued()).toEqual(['welcome']);

    gate.step();
    await settle();
    expect(a.snapshot().title).toBe('base');
    expect(a.conflicts().map((c) => c.cause)).toEqual([
      'epoch-bump',
      'epoch-bump',
    ]);
    // that answer was to a hello sent before the second refusal: only the next one clears the debt
    expect(a.stableSnapshot()).toBeNull();
    expect(gate.queued()).toEqual(['welcome']);

    gate.step();
    await settle();
    expect(a.stableSnapshot()).toEqual({
      seq: relay.room(ROOM)!.seq,
      doc: { ...initial(), title: 'base' },
    });

    gate.resume();
    a.conflicts()[0].discard(); // the session reports the one still held
    await settle();
    expect(a.conflicts()).toHaveLength(1);
    expect(a.stableSnapshot()).not.toBeNull();

    a.setAtPath('nested.a', 1);
    await settle();
    const later = a.stableSnapshot();
    expect(later).toEqual({
      seq: relay.room(ROOM)!.seq,
      doc: { title: 'base', nested: { a: 1 } },
    });
    expect(later).toEqual(b.stableSnapshot());
    a.close();
    b.close();
  });
});

describe('agentSeat stableSnapshot around a refusal (scripted relay)', () => {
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
    return { sent, factory, rid, push: (m: ServerMsg) => deliver?.(m) };
  }

  const welcome = (seq: number, rid: number | undefined): ServerMsg =>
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

  it.each(['order', 'schema', 'compacting'] as const)(
    'a %s refusal keeps it null until the owed snapshot lands',
    async (reason) => {
      const wire = scripted();
      const a = agentSeat<Doc>(initial(), {
        room: ROOM,
        writer: 'a',
        transport: wire.factory,
      });
      await settle();
      wire.push(welcome(5, wire.rid()));
      await settle();
      a.setAtPath('title', 'mine');
      await settle();
      const env = wire.sent.findLast((m) => m.t === 'env');
      if (env?.t !== 'env') throw new Error('no env sent');
      wire.push({
        t: 'drop',
        room: ROOM,
        origin: env.env.origin,
        version: env.env.version,
        instance: env.env.instance,
        reason,
        seq: 6,
      });
      await settle();
      expect(a.unstored().map((u) => u.reason)).toEqual([reason]);
      expect(a.acked()).toBe(true); // the refused write left the tail
      expect(a.snapshot().title).toBe('mine');
      expect(a.stableSnapshot()).toBeNull();
      a.close();
    },
  );

  it('a seat that ends with an unrelated write in flight never stamps it', async () => {
    const wire = scripted();
    const a = agentSeat<Doc>(initial(), {
      room: ROOM,
      writer: 'a',
      transport: wire.factory,
      schemaVersion: 1,
    });
    await settle();
    wire.push({ ...welcome(5, wire.rid()), schemaVersion: 1 } as ServerMsg);
    await settle();
    a.setAtPath('title', 'in-flight');
    await settle();
    expect(wire.sent.some((m) => m.t === 'env')).toBe(true);
    wire.push({
      t: 'env',
      room: ROOM,
      env: {
        proto: OP_PROTO_VERSION,
        instance: 'i1',
        origin: 'migrator',
        writer: 'deploy',
        version: 1,
        hlc: { p: 1, l: 0 },
        policyVersion: 0,
        schemaVersion: 2,
        ops: [
          { kind: 'set', path: ['title'], next: 'v2', cites: [], epoch: 0 },
        ],
        seq: 6,
      },
    });
    await settle();
    expect(a.status()).toBe('ejected');
    expect(a.stableSnapshot()).toBeNull();
    expect(a.acked()).toBe(false);
    a.close();
  });
});
