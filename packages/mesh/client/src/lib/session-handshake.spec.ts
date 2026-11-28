import { createWatch } from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import {
  extentOf,
  type ClientMsg,
  type Hlc,
  type RegisterCheckpoint,
  type SeqEnvelope,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  createJournal,
  createStoreContext,
  memoryJournalPort,
  OP_PROTO_VERSION,
  opSync,
  store,
  type AsyncStore,
  type OpEnvelope,
  type OpLogDriver,
} from '@mmstack/primitives/core';
import { describe, expect, it } from 'vitest';
import { meshSync } from './mesh-sync';
import { meshSession, type MeshStatus } from './session';
import { floorAt, restoreInput } from './session-journal';
import {
  SESSION_JOURNAL_OPTIONS,
  sessionJournal,
} from './session-journal-handle';
import { kvJournalStore } from './testing/journal-kv';
import type { MeshTransportFactory } from './transport';

// The client handshake over a scripted wire: request ids on hello and welcome, the snapshot an
// immediate refusal owes, the empty room, the handshake held while a welcome cannot be used, and a
// reboot from the journal. The session runs over a journal on a memory port.

type Doc = { title: string; count: number };
const initial = (): Doc => ({ title: 'init', count: 0 });
const h = (p: number, l = 0): Hlc => ({ p, l });

const flush = async (turns = 40): Promise<void> => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

function scripted() {
  const sent: ClientMsg[] = [];
  const taps: ((m: ClientMsg) => void)[] = [];
  const perConn: ClientMsg[][] = [];
  let deliver: ((m: ServerMsg) => void) | undefined;
  let close: ((code: number, reason: string) => void) | undefined;
  const factory: MeshTransportFactory = () => {
    const mine: ClientMsg[] = [];
    perConn.push(mine);
    const cbs = new Set<(m: ServerMsg) => void>();
    let onClose: ((code: number, reason: string) => void) | undefined;
    let shut = false;
    const fireClose = (code: number) => {
      if (shut) return;
      shut = true;
      onClose?.(code, '');
    };
    deliver = (m) => {
      if (!shut) for (const cb of [...cbs]) cb(m);
    };
    close = (code) => fireClose(code);
    return {
      send: (m) => {
        if (shut) return;
        for (const tap of taps) tap(m);
        sent.push(m);
        mine.push(m);
      },
      onMessage: (cb) => {
        cbs.add(cb);
        return () => cbs.delete(cb);
      },
      onClose: (cb) => {
        onClose = cb;
        return () => undefined;
      },
      close: () => queueMicrotask(() => fireClose(1000)),
    };
  };
  return {
    sent,
    taps,
    factory,
    opened: () => perConn.length,
    current: () => perConn.at(-1) ?? [],
    push: (m: ServerMsg) => deliver?.(m),
    drop: () => close?.(1006, ''),
  };
}
type Wire = ReturnType<typeof scripted>;

const isHello = (m: ClientMsg): m is Extract<ClientMsg, { t: 'hello' }> =>
  m.t === 'hello';
const isEnv = (m: ClientMsg): m is Extract<ClientMsg, { t: 'env' }> =>
  m.t === 'env';
const hellos = (msgs: readonly ClientMsg[]) => msgs.filter(isHello);
const seqless = (msgs: readonly ClientMsg[]) =>
  hellos(msgs).filter((m) => m.seq === undefined).length;
const sentEnvs = (msgs: readonly ClientMsg[]): OpEnvelope[] =>
  msgs.filter(isEnv).map((m) => m.env);
const ridOf = (m: object | undefined): number | undefined =>
  m === undefined
    ? undefined
    : ((m as Record<string, unknown>)['rid'] as number | undefined);
const lastRid = (wire: Wire): number | undefined =>
  ridOf(hellos(wire.current()).at(-1));
const withRid = (m: ServerMsg, rid: number | undefined): ServerMsg =>
  rid === undefined ? m : ({ ...m, rid } as unknown as ServerMsg);

const rootReg = (title: string, count = 0): RegisterCheckpoint => ({
  path: [],
  siblings: [
    {
      kind: 'set',
      value: { title, count },
      writer: 'seed',
      origin: 'seed',
      hlc: h(1),
      epoch: 0,
    },
  ],
  water: {},
});
const snapshot = (
  instance: string,
  seq: number,
  gen: {
    index?: number;
    policy?: 'discard' | 'replay';
    replayBase?: number;
    lineage?: string;
    empty?: boolean;
  } = {},
): ServerMsg => {
  const index = gen.index ?? 0;
  const registers = gen.empty ? [] : [rootReg('init')];
  return {
    t: 'welcome',
    room: 'r',
    seq,
    instance,
    lineage: gen.lineage ?? 'L',
    index,
    replayBase:
      gen.replayBase ?? (index > 0 && gen.policy !== 'replay' ? index : 0),
    empty: gen.empty ?? false,
    schemaVersion: 0,
    peers: [],
    members: [],
    mode: 'snapshot',
    ...(index > 0 ? { seed: registers } : { registers }),
    wm: {},
    reason:
      index === 0
        ? 'genesis'
        : gen.policy === 'replay'
          ? 'compaction'
          : 'migration',
    policy: gen.policy ?? 'discard',
    extent: index > 0 ? extentOf(registers) : {},
    preCutMax: {},
    firstStamps: {},
    receipts: {},
    ranges: {},
    settled: {},
  } as ServerMsg;
};
const drop = (
  env: OpEnvelope,
  reason: 'order' | 'generation' | 'citation',
  seq: number,
): ServerMsg => ({
  t: 'drop',
  room: 'r',
  origin: env.origin,
  version: env.version,
  instance: env.instance,
  reason,
  seq,
});
const echo = (env: OpEnvelope, seq: number): ServerMsg => ({
  t: 'env',
  room: 'r',
  env: { ...env, seq } as SeqEnvelope,
});
const titleOf = (env?: OpEnvelope): unknown => {
  const op = env?.ops.find((o) => o.kind === 'set' && o.path.length === 0);
  return (op as { next?: Doc } | undefined)?.next?.title;
};
const migrationDelta = (from: string, to: string, seq: number): ServerMsg =>
  ({
    t: 'welcome',
    room: 'r',
    seq,
    instance: to,
    lineage: 'L',
    index: 1,
    replayBase: 1,
    empty: false,
    schemaVersion: 0,
    peers: [],
    members: [],
    mode: 'delta',
    envs: [
      {
        proto: OP_PROTO_VERSION,
        instance: from,
        origin: 'mig',
        writer: 'mig',
        version: 1,
        hlc: h(90),
        policyVersion: 0,
        ops: [
          {
            kind: 'set',
            path: [],
            next: { title: 'migrated', count: 100 },
            cites: [],
            epoch: 0,
          },
        ],
        seq,
      } as SeqEnvelope,
    ],
  }) as ServerMsg;

const microtaskDriver = (): OpLogDriver => (run) => {
  let scheduled = false;
  const w = createWatch(
    () => run(),
    (x) => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        x.run();
      });
    },
    false,
  );
  w.notify();
  return { destroy: () => w.destroy() };
};

function clock() {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    schedule: {
      set: (fn: () => void, ms: number) => {
        const id = ++next;
        timers.set(id, { at: now + ms, fn });
        return id;
      },
      clear: (id: unknown) => void timers.delete(id as number),
    },
    async advance(ms: number, step = 250): Promise<void> {
      const end = now + ms;
      while (now < end) {
        now = Math.min(end, now + step);
        for (;;) {
          const due = [...timers]
            .filter(([, t]) => t.at <= now)
            .sort((a, b) => a[1].at - b[1].at);
          if (!due.length) break;
          const [id, t] = due[0];
          timers.delete(id);
          t.fn();
          await flush();
        }
        await flush();
      }
    },
  };
}

let origins = 0;

async function direct(wire: Wire, firstHelloIdForTests?: number) {
  const time = clock();
  const j = createJournal(memoryJournalPort(), SESSION_JOURNAL_OPTIONS);
  await j.load();
  const journal = sessionJournal(j);
  const origin = `o${++origins}`;
  await journal.submit([{ k: 'born', origin }]);
  const doc = store<Doc>(initial(), createStoreContext());
  const sync = opSync(doc as never, {
    writer: 'w',
    origin,
    driver: microtaskDriver(),
    emissionFloor: (path) => floorAt(journal.state(), path),
  });
  const r = restoreInput(journal.state());
  sync.restore(r.envs, r.highWater, undefined, r.clock);
  const statuses: MeshStatus[] = [];
  const reasons: string[] = [];
  const installs: number[] = [];
  const directs: unknown[] = [];
  const disconnects: string[] = [];
  const stamps: { env: string; installed: string | undefined }[] = [];
  let installed: string | undefined;
  wire.taps.push((m) => {
    if (isEnv(m)) stamps.push({ env: m.env.instance, installed });
  });
  const session = meshSession({
    room: 'r',
    writer: 'w',
    transport: wire.factory,
    sync,
    journal,
    policyVersion: 0,
    schedule: time.schedule,
    firstHelloIdForTests,
    hooks: {
      onStatus: (s, reason) => {
        statuses.push(s);
        if (reason) reasons.push(reason);
      },
      onResync: (seq) => installs.push(seq),
      onGeneration: (g) => (installed = g?.instance),
      onDirect: (m) => directs.push(m.data),
      onDisconnect: (_code, reason) => disconnects.push(reason),
    },
  });
  const write = (fn: (d: Doc) => Doc): void => {
    doc.set(fn(doc()));
    sync.flush();
  };
  const refused = (): string[] =>
    session.unstored().map((u) => `${u.env.version}:${u.reason}`);
  return {
    doc,
    sync,
    session,
    write,
    statuses,
    reasons,
    refused,
    installs,
    directs,
    disconnects,
    stamps,
    time,
  };
}

/** Connected, the first hello answered by a snapshot of g1 at `seq` that echoes its rid. */
async function live(seq = 5) {
  const wire = scripted();
  const s = await direct(wire);
  s.session.connect();
  wire.push(withRid(snapshot('g1', seq), lastRid(wire)));
  await flush();
  return { wire, ...s };
}

/** `live`, then one write, sent once it is stored. */
async function wrote(title = 'x', seq = 5) {
  const s = await live(seq);
  s.write((d) => ({ ...d, title }));
  await flush();
  return s;
}

describe('session handshake: the fresh snapshot an immediate refusal owes', () => {
  it('a refusal whose seq the restarted relay never reaches costs one seq-less hello, not one per welcome', async () => {
    const { wire, session } = await wrote();
    const [e] = sentEnvs(wire.sent);
    wire.push(drop(e, 'order', 50));
    await flush();
    const asked = lastRid(wire);
    const before = seqless(wire.sent);
    wire.push(withRid(snapshot('g1', 10), asked));
    for (let i = 0; i < 25; i++) wire.push(snapshot('g1', 10));
    await flush();
    expect({
      paired: asked !== undefined,
      extra: seqless(wire.sent) - before,
      owed: session.snapshotOwed(),
    }).toEqual({ paired: true, extra: 0, owed: false });
    session.close();
  });

  it('an unprompted cut welcome during a fresh debt installs and does not pay it', async () => {
    const { wire, session } = await wrote();
    const [e] = sentEnvs(wire.sent);
    wire.push(drop(e, 'order', 9));
    await flush();
    const asked = lastRid(wire);
    wire.push(snapshot('g2', 9, { index: 1, policy: 'replay' }));
    await flush();
    expect(session.instance()).toBe('g2');
    expect(session.snapshotOwed()).toBe(true);
    wire.push(
      withRid(snapshot('g2', 9, { index: 1, policy: 'replay' }), asked),
    );
    await flush();
    expect(session.snapshotOwed()).toBe(false);
    session.close();
  });

  it('a welcome echoing the rid that fails installation pays nothing', async () => {
    const { wire, session } = await wrote();
    const [e] = sentEnvs(wire.sent);
    wire.push(drop(e, 'order', 9));
    await flush();
    wire.push(withRid(snapshot('g1', 3), lastRid(wire)));
    await flush();
    expect(session.snapshotOwed()).toBe(true);
    session.close();
  });

  it('a fresh debt nobody answers resets the connection after 15 seconds and asks again on the next one', async () => {
    const { wire, session, time } = await wrote();
    const [e] = sentEnvs(wire.sent);
    wire.push(drop(e, 'order', 9));
    await flush();
    await time.advance(14_500);
    const early = wire.opened();
    await time.advance(2_000);
    expect({ early, later: wire.opened() }).toEqual({ early: 1, later: 2 });
    expect(hellos(wire.current())[0].seq).toBeUndefined();
    expect(session.snapshotOwed()).toBe(true);
    wire.push(withRid(snapshot('g1', 7), lastRid(wire)));
    await flush();
    expect(session.snapshotOwed()).toBe(false);
    session.close();
  });

  it('a welcome echoing a rid this connection never sent is handled as unprompted: it installs and resets nothing', async () => {
    const { wire, session, time, installs } = await live(5);
    const sent = hellos(wire.current()).map(ridOf);
    const before = installs.length;
    wire.push(withRid(snapshot('g1', 6), 999));
    await time.advance(2_000);
    expect({
      sent: sent.includes(999),
      opened: wire.opened(),
      installed: installs.slice(before),
      status: session.status(),
    }).toEqual({
      sent: false,
      opened: 1,
      installed: [6],
      status: 'live',
    });
    session.close();
  });
});

describe('session handshake: the empty room', () => {
  const recreated = async () => {
    const s = await wrote();
    let settled: string | undefined;
    s.session.whenAcked().then(
      () => (settled = 'resolved'),
      (e: Error) => (settled = `rejected: ${e.message}`),
    );
    s.wire.drop();
    await s.time.advance(2_000);
    const before = s.wire.sent.length;
    s.wire.push(
      withRid(
        snapshot('g9', 0, { lineage: 'M', empty: true }),
        lastRid(s.wire),
      ),
    );
    await flush();
    const seed = sentEnvs(s.wire.sent.slice(before)).find(
      (e) => e.instance === 'g9',
    );
    return { ...s, seed, settled: () => settled };
  };

  it('an empty room met with a pending tail reports nothing refused, and the seed carries the pending values; every pending envelope is listed', async () => {
    const { session, refused, seed, wire } = await recreated();
    const [pending] = sentEnvs(wire.sent);
    expect({
      refused: refused(),
      seed: titleOf(seed),
      marked: seed?.seed,
      tail: session.unackedEnvs().map((e) => e.version),
    }).toEqual({
      refused: [],
      seed: 'x',
      marked: true,
      tail: [pending.version, seed?.version],
    });
    session.close();
  });

  it('the acknowledgement barrier stays unresolved from before the install until the seed is echoed', async () => {
    const { wire, session, seed, settled } = await recreated();
    await flush();
    const atInstall = settled();
    wire.push(echo(seed!, 1));
    await flush();
    expect({ atInstall, afterEcho: settled() }).toEqual({
      atInstall: undefined,
      afterEcho: 'resolved',
    });
    session.close();
  });

  it('a seed dropped order is lost and never reported; what it carried is listed at the snapshot it owes', async () => {
    const { wire, session, refused, seed } = await recreated();
    const [pending] = sentEnvs(wire.sent);
    wire.push(drop(seed!, 'order', 0));
    await flush();
    expect(refused()).toEqual([]);
    expect(session.snapshotOwed()).toBe(true);
    wire.push(withRid(snapshot('g9', 3, { lineage: 'M' }), lastRid(wire)));
    await flush();
    expect(refused()).toEqual([`${pending.version}:generation`]);
    session.close();
  });
});

describe('session handshake: a welcome the client cannot use holds the handshake', () => {
  const suspended = async () => {
    const s = await live(5);
    s.write((d) => ({ ...d, title: 'before' }));
    await flush();
    const sentBefore = s.wire.sent.length;
    s.wire.push(migrationDelta('g1', 'g2', 6));
    await flush();
    return { ...s, sentBefore };
  };

  it('the client keeps its instance, is not live, and asks for a snapshot with a rid', async () => {
    const { wire, session, sentBefore } = await suspended();
    const after = wire.sent.slice(sentBefore);
    expect({
      status: session.status(),
      instance: session.instance(),
      asked: hellos(after).map((m) => ({ seq: m.seq, rid: typeof ridOf(m) })),
      envs: sentEnvs(after).length,
    }).toEqual({
      status: 'reconnecting',
      instance: 'g1',
      asked: [{ seq: undefined, rid: 'number' }],
      envs: 0,
    });
    session.close();
  });

  it('a write made while held is stamped with the old instance and not sent', async () => {
    const { wire, session, write, sentBefore } = await suspended();
    write((d) => ({ ...d, count: d.count + 1 }));
    await flush();
    expect(sentEnvs(wire.sent.slice(sentBefore))).toEqual([]);
    expect(session.unackedEnvs().map((e) => e.instance)).toEqual(['g1', 'g1']);
    session.close();
  });

  for (const policy of ['discard', 'replay'] as const)
    it(`${policy}: the install classifies the whole old tail, the held write included, then the client goes live`, async () => {
      const { wire, session, write, refused, sentBefore } = await suspended();
      write((d) => ({ ...d, count: d.count + 1 }));
      await flush();
      const versions = session.unackedEnvs().map((e) => e.version);
      wire.push(
        withRid(snapshot('g2', 7, { index: 1, policy }), lastRid(wire)),
      );
      await flush();
      const sent = sentEnvs(wire.sent.slice(sentBefore));
      expect(session.status()).toBe('live');
      expect(session.instance()).toBe('g2');
      if (policy === 'discard') {
        expect(refused()).toEqual(versions.map((v) => `${v}:generation`));
        expect(sent).toEqual([]);
      } else {
        expect(refused()).toEqual([]);
        expect(sent.map((e) => [e.version, e.instance])).toEqual(
          versions.map((v) => [v, 'g2']),
        );
      }
      session.close();
    });

  it('a refusal that arrives while held is ignored: nothing is listed before the snapshot, and after it the write is sent again into the new generation as any pending write', async () => {
    const { wire, session, refused, sentBefore } = await suspended();
    const [w] = sentEnvs(wire.sent);
    wire.push(drop(w, 'citation', 6));
    await flush();
    const whileHeld = {
      conflicts: session.conflicts().length,
      refused: refused(),
      pending: session.unackedEnvs().map((e) => e.version),
    };
    wire.push(
      withRid(snapshot('g2', 7, { index: 1, policy: 'replay' }), lastRid(wire)),
    );
    await flush();
    expect({
      whileHeld,
      status: session.status(),
      conflicts: session.conflicts().length,
      refused: refused(),
      pending: session.unackedEnvs().map((e) => e.version),
      sent: sentEnvs(wire.sent.slice(sentBefore)).map((e) => [
        e.version,
        e.instance,
      ]),
    }).toEqual({
      whileHeld: { conflicts: 0, refused: [], pending: [w.version] },
      status: 'live',
      conflicts: 0,
      refused: [],
      pending: [w.version],
      sent: [[w.version, 'g2']],
    });
    session.close();
  });

  it('no envelope is ever sent stamped with an instance the client has not installed', async () => {
    const { wire, session, write, stamps } = await suspended();
    write((d) => ({ ...d, count: d.count + 1 }));
    await flush();
    wire.push(
      withRid(snapshot('g2', 7, { index: 1, policy: 'replay' }), lastRid(wire)),
    );
    await flush();
    write((d) => ({ ...d, count: d.count + 1 }));
    await flush();
    expect(stamps.filter((x) => x.env === 'g2').length).toBeGreaterThan(0);
    expect(stamps.filter((x) => x.env !== x.installed)).toEqual([]);
    session.close();
  });

  it('a stalled answer keeps the client reconnecting with backoff and never live; the answer then lets it in', async () => {
    const { wire, session, statuses, time } = await suspended();
    const mark = statuses.length;
    const opens: number[] = [];
    let at = 0;
    for (let i = 0; i < 240; i++) {
      const before = wire.opened();
      await time.advance(5_000);
      at += 5_000;
      if (wire.opened() > before) opens.push(at);
    }
    const gaps = opens.slice(1).map((t, i) => t - opens[i]);
    expect(opens.length).toBeGreaterThanOrEqual(3);
    expect(gaps.at(-1)!).toBeGreaterThanOrEqual(gaps[0]);
    expect(statuses.slice(mark)).not.toContain('live');
    expect(session.status()).not.toBe('live');
    wire.push(
      withRid(snapshot('g2', 7, { index: 1, policy: 'replay' }), lastRid(wire)),
    );
    await flush();
    expect(session.status()).toBe('live');
    session.close();
  });
});

describe('session handshake: the hello id counter at its limit', () => {
  it('a session whose next hello id would pass the limit resets the connection and says hello again from a fresh count; nothing pending is lost', async () => {
    const wire = scripted();
    const s = await direct(wire, Number.MAX_SAFE_INTEGER);
    s.session.connect();
    wire.push(withRid(snapshot('g1', 5), lastRid(wire)));
    await flush();
    s.write((d) => ({ ...d, title: 'kept' }));
    await flush();
    const [w] = sentEnvs(wire.sent);
    wire.push(drop(w, 'generation', 6));
    await flush();
    const atReset = { status: s.session.status(), opened: wire.opened() };
    await s.time.advance(1_000);
    wire.push(withRid(snapshot('g1', 6), lastRid(wire)));
    await flush();
    const resent = sentEnvs(wire.current());
    if (resent[0]) wire.push(echo(resent[0], 7));
    await flush();
    expect({
      rids: hellos(wire.sent).map(ridOf),
      disconnects: s.disconnects,
      atReset,
      opened: wire.opened(),
      resent: resent.map((e) => e.version),
      acked: s.session.acked(),
      status: s.session.status(),
    }).toEqual({
      rids: [Number.MAX_SAFE_INTEGER, 1],
      disconnects: ['counter'],
      atReset: { status: 'reconnecting', opened: 1 },
      opened: 2,
      resent: [w.version],
      acked: true,
      status: 'live',
    });
    s.session.close();
  });
});

describe('session handshake: seeded schedules against a scripted relay', () => {
  function rng(seed: number) {
    let s = seed;
    return () => {
      let t = (s += 0x6d2b79f5);
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  async function schedule(seed: number) {
    const r = rng(seed);
    const wire = scripted();
    const { session, write, installs, time } = await direct(wire);
    let clockAt = 0;
    let admitted = 0;
    let durable = 0;
    let handled = 0;
    let refusals = 0;
    let lastRefusal = -1;
    let installedCap = -1;
    const violations = new Set<string>();
    type Out = { msg: ServerMsg; wait: number; cap?: number };
    let queue: Out[] = [];
    let conn = 1;
    const release = () => {
      while (queue.length && queue[0].wait <= durable) {
        const o = queue.shift()!;
        const n = installs.length;
        wire.push(o.msg);
        if (o.cap !== undefined && installs.length > n) installedCap = o.cap;
      }
    };
    const check = () => {
      if (
        lastRefusal >= 0 &&
        !session.snapshotOwed() &&
        installedCap <= lastRefusal
      )
        violations.add('H1');
      if (seqless(wire.sent) > refusals + wire.opened() + 1)
        violations.add('H2');
    };
    session.connect();
    for (let step = 0; step < 60; step++) {
      if (wire.opened() !== conn) {
        conn = wire.opened();
        handled = 0;
        queue = [];
      }
      const inbox = wire.current();
      const a = r();
      if (a < 0.3 && handled < inbox.length) {
        const m = inbox[handled++];
        clockAt++;
        if (isHello(m)) {
          queue.push({
            msg: withRid(snapshot('g1', admitted), ridOf(m)),
            wait: admitted,
            cap: clockAt,
          });
          release();
        } else if (isEnv(m)) {
          if (r() < 0.35) {
            refusals++;
            lastRefusal = clockAt;
            wire.push(drop(m.env, 'order', admitted));
          } else {
            admitted++;
            queue.push({
              msg: {
                t: 'env',
                room: 'r',
                env: { ...m.env, seq: admitted } as SeqEnvelope,
              },
              wait: admitted,
            });
            release();
          }
        }
      } else if (a < 0.55 && durable < admitted) {
        durable++;
        release();
      } else if (a < 0.7) {
        write((d) => ({ ...d, count: d.count + 1 }));
      } else if (a < 0.75) {
        admitted = durable;
        clockAt++;
        wire.drop();
        await time.advance(20_000);
      } else {
        await time.advance(1_000);
      }
      await flush();
      check();
    }
    session.close();
    return { violations: [...violations], refusals, opened: wire.opened() };
  }

  it('over 60 seeds: no fresh debt is paid by a snapshot captured before its refusal, and seq-less hellos stay bounded', async () => {
    const all = new Set<string>();
    let withRefusal = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const out = await schedule(seed);
      if (out.refusals) withRefusal++;
      for (const v of out.violations) all.add(v);
    }
    expect(withRefusal).toBeGreaterThan(20);
    expect([...all]).toEqual([]);
  });
});

describe('session handshake: a crash and a reboot from the journal', () => {
  // the journal's storage: a crash keeps a copy of every key as it stood at that moment
  const memoryDisk = (from?: Map<string, unknown>) => {
    const backing = new Map<string, unknown>(from ? structuredClone(from) : []);
    const disk: AsyncStore = {
      get: (k) => structuredClone(backing.get(k)),
      set: (k, v) => void backing.set(k, structuredClone(v)),
      del: (k) => void backing.delete(k),
    };
    return { disk, saved: () => structuredClone(backing) };
  };
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 16; i++) {
      await flush();
      TestBed.tick();
    }
  };
  const timers = async (): Promise<void> => {
    await new Promise((r) => setTimeout(r, 5));
    await settle();
  };
  const bootOn = (wire: Wire, disk: AsyncStore) =>
    TestBed.runInInjectionContext(() => {
      const doc = store<Doc>(initial());
      const mesh = meshSync(doc, {
        room: 'r',
        writer: 'w',
        transport: wire.factory,
        outbox: { key: 'k', store: kvJournalStore(disk), crossTab: 'off' },
      });
      return { doc, mesh };
    });
  const refusedOf = (mesh: ReturnType<typeof bootOn>['mesh']) =>
    mesh.unstored().map((u) => `${u.env.version}:${u.reason}`);
  const verbatim = (e: OpEnvelope) => ({
    origin: e.origin,
    version: e.version,
    hlc: e.hlc,
    ops: e.ops,
  });

  for (const policy of ['discard', 'replay'] as const)
    it(`${policy}: a crash after a cut was received and before its install was stored ends where the live client ends`, async () => {
      const a = { wire: scripted() };
      const slotA = memoryDisk();
      const online = bootOn(a.wire, slotA.disk);
      await settle();
      a.wire.push(withRid(snapshot('g1', 5), lastRid(a.wire)));
      await settle();
      online.doc.set({ ...online.doc(), title: 'x' });
      await settle();
      await timers();
      expect(sentEnvs(a.wire.sent).map((e) => e.instance)).toEqual(['g1']);
      const crashed = slotA.saved();
      a.wire.push(snapshot('g2', 6, { index: 1, policy }));
      await timers();

      const b = { wire: scripted() };
      const rebooted = bootOn(b.wire, memoryDisk(crashed).disk);
      await settle();
      const [hello] = hellos(b.wire.current());
      expect(hello?.seq).toBeUndefined();
      b.wire.push(
        withRid(snapshot('g2', 6, { index: 1, policy }), ridOf(hello)),
      );
      await settle();
      const replayed = (wire: Wire) =>
        sentEnvs(wire.sent)
          .filter((e) => e.instance === 'g2')
          .map(verbatim);
      expect({
        refused: refusedOf(rebooted.mesh),
        replayed: replayed(b.wire),
        doc: rebooted.doc(),
      }).toEqual({
        refused: refusedOf(online.mesh),
        replayed: replayed(a.wire),
        doc: online.doc(),
      });
      expect(replayed(a.wire)).toHaveLength(policy === 'replay' ? 1 : 0);
      online.mesh.close();
      rebooted.mesh.close();
    });

  const onlineAt = async (slot: ReturnType<typeof memoryDisk>) => {
    const a = { wire: scripted() };
    const online = bootOn(a.wire, slot.disk);
    await settle();
    a.wire.push(withRid(snapshot('g1', 5), lastRid(a.wire)));
    await settle();
    online.doc.set({ ...online.doc(), title: 'x' });
    await settle();
    await timers();
    return { ...a, ...online };
  };
  const rebootFrom = async (
    crashed: Map<string, unknown>,
    answer: ServerMsg,
  ) => {
    const b = { wire: scripted() };
    const rebooted = bootOn(b.wire, memoryDisk(crashed).disk);
    await settle();
    const [hello] = hellos(b.wire.current());
    b.wire.push(withRid(answer, ridOf(hello)));
    await settle();
    return { ...b, ...rebooted };
  };
  const stampedIn = (wire: Wire, instance: string) =>
    sentEnvs(wire.sent).filter((e) => e.instance === instance);

  it('a crash that loses a discard install before a replay cut: the reboot two cuts ahead discards as the live client did', async () => {
    const slotA = memoryDisk();
    const a = await onlineAt(slotA);
    const crashed = slotA.saved();
    a.wire.push(snapshot('g2', 6, { index: 1, policy: 'discard' }));
    await timers();
    a.wire.push(
      snapshot('g3', 7, { index: 2, policy: 'replay', replayBase: 1 }),
    );
    await settle();
    const b = await rebootFrom(
      crashed,
      snapshot('g3', 7, { index: 2, policy: 'replay', replayBase: 1 }),
    );
    expect({
      refused: refusedOf(b.mesh),
      replayed: stampedIn(b.wire, 'g3').map(verbatim),
    }).toEqual({
      refused: refusedOf(a.mesh),
      replayed: stampedIn(a.wire, 'g3').map(verbatim),
    });
    expect(refusedOf(a.mesh)).toHaveLength(1);
    a.mesh.close();
    b.mesh.close();
  });

  it('a crash before an empty-room seed was stored, after which a peer created the room: the live seed carries the tail unreported, the reboot discards it', async () => {
    const slotA = memoryDisk();
    const a = await onlineAt(slotA);
    const crashed = slotA.saved();
    a.wire.push(snapshot('g9', 0, { lineage: 'M', empty: true }));
    await settle();
    const [seed] = stampedIn(a.wire, 'g9');
    a.wire.push(echo(seed, 2));
    await settle();
    const b = await rebootFrom(crashed, snapshot('g9', 1, { lineage: 'M' }));
    expect({
      online: { refused: refusedOf(a.mesh), seed: titleOf(seed) },
      rebooted: {
        refused: refusedOf(b.mesh).length,
        seeds: stampedIn(b.wire, 'g9').map(titleOf),
      },
    }).toEqual({
      online: { refused: [], seed: 'x' },
      rebooted: { refused: 1, seeds: [] },
    });
    a.mesh.close();
    b.mesh.close();
  });
});
