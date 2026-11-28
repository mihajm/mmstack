import type { ClientMsg, SeqEnvelope, ServerMsg } from '@mmstack/mesh-protocol';
import { OP_PROTO_VERSION, type OpEnvelope } from '@mmstack/primitives/core';
import { describe, expect, it } from 'vitest';
import { agentSeat } from './agent-seat';
import type { MeshTransportFactory } from './transport';

// The session's side of the relay's per-envelope answers and of the generation fence, driven
// through the injector-free seat over a scripted wire: what the relay says is pushed by hand,
// what the session sends is captured.

type Doc = { title: string; count: number };
const initial = (): Doc => ({ title: 'init', count: 0 });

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
  return { sent, factory, push: (m: ServerMsg) => deliver?.(m) };
}

// a seat starts a moment after it is created (its journal loads), and an own write is sent once
// its record is stored
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise<void>((r) => setTimeout(r, 0));
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/**
 * A snapshot welcome: generation `index` (0 = genesis) with its record fields. A cut's own welcome
 * carries the seed; `policy` is what that generation does with an earlier generation's tail.
 */
const snapshotWelcome = (
  instance: string,
  seq: number,
  title: string,
  gen: {
    index?: number;
    policy?: 'discard' | 'replay';
    receipts?: Record<string, [number, number][]>;
    rid?: number;
  } = {},
): ServerMsg => {
  const registers = [
    {
      path: [],
      siblings: [
        {
          kind: 'set' as const,
          value: { title, count: 0 },
          writer: 'seed',
          origin: 'seed',
          hlc: { p: 1, l: 0 },
          epoch: 0,
        },
      ],
      water: {},
    },
  ];
  const index = gen.index ?? 0;
  return {
    t: 'welcome',
    room: 'r',
    seq,
    instance,
    lineage: 'L',
    // a discard cut replays nothing of the generations before it
    replayBase: gen.policy === 'discard' && index > 0 ? index : 0,
    empty: false,
    ...(gen.rid !== undefined ? { rid: gen.rid } : {}),
    schemaVersion: 0,
    peers: [],
    members: [],
    mode: 'snapshot',
    ...(index > 0 ? { seed: registers } : { registers }),
    wm: index > 0 ? {} : { seed: 1 },
    index,
    reason:
      index === 0
        ? 'genesis'
        : gen.policy === 'replay'
          ? 'compaction'
          : 'migration',
    policy: gen.policy ?? 'discard',
    extent: { '': { seed: { p: 1, l: 0 } } },
    preCutMax: index > 0 ? { seed: { p: 1, l: 0 } } : {},
    firstStamps: index > 0 ? {} : { seed: { p: 1, l: 0 } },
    receipts: gen.receipts ?? {},
    ranges: index > 0 ? {} : { seed: [[1, 1]] },
    settled: index > 0 ? {} : { seed: { p: 1, l: 0 } },
  } as ServerMsg;
};

const sentEnvs = (wire: ReturnType<typeof scripted>): OpEnvelope[] =>
  wire.sent
    .filter((m): m is Extract<ClientMsg, { t: 'env' }> => m.t === 'env')
    .map((m) => m.env);
const hellos = (wire: ReturnType<typeof scripted>) =>
  wire.sent.filter(
    (m): m is Extract<ClientMsg, { t: 'hello' }> => m.t === 'hello',
  );
const lastRid = (wire: ReturnType<typeof scripted>): number | undefined =>
  hellos(wire).at(-1)?.rid;

describe('session: the relay answers every envelope it does not echo', () => {
  it('stamps a write with the generation the welcome named, and takes "duplicate" as the acknowledgement', async () => {
    const wire = scripted();
    const a = agentSeat<Doc>(initial(), {
      room: 'r',
      writer: 'w',
      transport: wire.factory,
    });
    await settle();
    wire.push(snapshotWelcome('g1', 1, 'init', { rid: lastRid(wire) }));
    await settle();
    expect(a.status()).toBe('live');
    a.setAtPath('title', 'mine');
    await settle();
    const [env] = sentEnvs(wire);
    expect(env.instance).toBe('g1');
    expect(a.acked()).toBe(false);
    const barrier = a.whenAcked();
    // the echo was lost; the resend after a reconnect is answered "duplicate"
    wire.push({
      t: 'drop',
      room: 'r',
      origin: env.origin,
      version: env.version,
      instance: env.instance,
      reason: 'duplicate',
      seq: 1,
    });
    await expect(barrier).resolves.toBeUndefined();
    expect(a.acked()).toBe(true);
    expect(a.snapshot().title).toBe('mine');
    a.close();
  });

  it('a "generation" reply keeps the write for the new generation and asks for a fresh snapshot; a migration (discard) then lists it as not stored', async () => {
    const wire = scripted();
    const a = agentSeat<Doc>(initial(), {
      room: 'r',
      writer: 'w',
      transport: wire.factory,
    });
    const refused = () =>
      a.unstored().map((u) => ({ env: u.env, reason: u.reason }));
    await settle();
    wire.push(snapshotWelcome('g1', 1, 'init', { rid: lastRid(wire) }));
    await settle();
    a.setAtPath('title', 'stale');
    await settle();
    const [env] = sentEnvs(wire);
    const barrier = a.whenAcked();
    const hellosBefore = hellos(wire).length;
    wire.push({
      t: 'drop',
      room: 'r',
      origin: env.origin,
      version: env.version,
      instance: env.instance,
      reason: 'generation',
      seq: 4,
    });
    await settle();
    // the write is not refused by the reply: it waits for the welcome that names the new generation
    expect(refused()).toEqual([]);
    expect(a.acked()).toBe(false);
    // the rehydrate: one more hello, without a sequence, so the relay answers with a snapshot
    const after = hellos(wire);
    expect(after.length).toBe(hellosBefore + 1);
    expect(after[after.length - 1].seq).toBeUndefined();
    expect(a.stableSnapshot()).toBeNull(); // the write is still shown until the snapshot lands
    wire.push(
      snapshotWelcome('g2', 5, 'theirs', {
        index: 1,
        policy: 'discard',
        rid: lastRid(wire),
      }),
    );
    await expect(barrier).rejects.toThrow('refused: generation');
    await settle();
    expect(refused()).toEqual([
      {
        env: expect.objectContaining({ version: env.version }),
        reason: 'generation',
      },
    ]);
    expect(refused()[0].env.ops[0]).toMatchObject({
      kind: 'set',
      path: ['title'],
      next: 'stale',
    });
    expect(a.snapshot().title).toBe('theirs'); // gone locally: the room never had it
    expect(a.status()).toBe('live');
    a.close();
  });

  it('a migration welcome (policy discard) lists the whole unacknowledged tail as not stored and replaces the applied state', async () => {
    const wire = scripted();
    const a = agentSeat<Doc>(initial(), {
      room: 'r',
      writer: 'w',
      transport: wire.factory,
    });
    const refused = () => a.unstored().map((u) => u.reason);
    await settle();
    wire.push(snapshotWelcome('g1', 1, 'init', { rid: lastRid(wire) }));
    await settle();
    a.setAtPath('title', 'old-gen');
    a.setAtPath('count', 3);
    await settle();
    const barrier = a.whenAcked();
    expect(sentEnvs(wire).every((e) => e.instance === 'g1')).toBe(true);
    // the cut: the relay re-welcomes under a new nonce with its seed
    wire.push(
      snapshotWelcome('g2', 2, 'fresh', { index: 1, policy: 'discard' }),
    );
    await expect(barrier).rejects.toThrow('refused: generation');
    await settle();
    expect(refused()).toEqual(['generation', 'generation']);
    expect(a.snapshot()).toEqual({ title: 'fresh', count: 0 });
    expect(a.acked()).toBe(true); // nothing outstanding: the old tail was classified, not lost silently
    // a write after the cut carries the new generation
    a.setAtPath('title', 'new-gen');
    await settle();
    const envs = sentEnvs(wire);
    expect(envs[envs.length - 1].instance).toBe('g2');
    a.close();
  });

  it('a settled notice is applied to the fold without changing the value', async () => {
    const wire = scripted();
    const a = agentSeat<Doc>(initial(), {
      room: 'r',
      writer: 'w',
      transport: wire.factory,
    });
    await settle();
    // a first boot holds no state of the room: its first welcome is a snapshot
    wire.push(snapshotWelcome('g1', 0, 'init', { rid: lastRid(wire) }));
    await settle();
    const remote = (
      origin: string,
      version: number,
      seq: number,
      title: string,
      cites: OpEnvelope['ops'][number]['cites'],
    ): SeqEnvelope => ({
      proto: OP_PROTO_VERSION,
      instance: 'g1',
      origin,
      writer: origin,
      version,
      hlc: { p: seq * 10, l: 0 },
      policyVersion: 0,
      ops: [{ kind: 'set', path: ['title'], next: title, cites, epoch: 0 }],
      seq,
    });
    wire.push({ t: 'env', room: 'r', env: remote('pa', 1, 1, 'first', []) });
    wire.push({
      t: 'env',
      room: 'r',
      env: remote('pb', 1, 2, 'second', [
        { origin: 'pa', hlc: { p: 10, l: 0 } },
      ]),
    });
    expect(a.snapshot().title).toBe('second');
    expect(a.sync.liveAt(['title']).map((s) => s.origin)).toEqual(['pb']);
    wire.push({
      t: 'settled',
      room: 'r',
      settled: { pa: { p: 10, l: 0 }, pb: { p: 20, l: 0 } },
    });
    expect(a.snapshot().title).toBe('second');
    expect(a.sync.liveAt(['title']).map((s) => s.origin)).toEqual(['pb']);
    a.close();
  });
});
