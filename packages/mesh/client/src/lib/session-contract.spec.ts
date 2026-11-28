import { createWatch } from '@angular/core/primitives/signals';
import {
  createRegisterStore,
  extentOf,
  MESH_DIRECT_VERSION,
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
  type JournalPort,
  type OpEnvelope,
  type OpLogDriver,
} from '@mmstack/primitives/core';
import { describe, expect, it, vi } from 'vitest';
import { agentSeat } from './agent-seat';
import { coverContext, emptyAdmission, uncoveredCites } from './generation';
import {
  meshSession,
  type Intent,
  type MeshSessionHooks,
  type MeshSessionOptions,
} from './session';
import { floorAt, heldConflicts, restoreInput } from './session-journal';
import {
  SESSION_JOURNAL_OPTIONS,
  sessionJournal,
} from './session-journal-handle';
import type { MeshTransportFactory } from './transport';

// Session contracts over a scripted wire: what the relay says is pushed by hand, what the session
// sends is captured. The session runs over a journal on a memory port; a reboot is a new journal,
// engine and session over the same port. A welcome pushed without a request id answers the last
// hello sent; `unprompted` pushes one as the relay sends it after a cut.

type Doc = { title: string; count: number };
const initial = (): Doc => ({ title: 'init', count: 0 });
const h = (p: number, l = 0): Hlc => ({ p, l });
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

type Disk = JournalPort;
const disk = (): Disk => memoryJournalPort();

function scripted() {
  const sent: ClientMsg[] = [];
  let deliver: ((m: ServerMsg) => void) | undefined;
  let close: ((code: number, reason: string) => void) | undefined;
  let opened = 0;
  const factory: MeshTransportFactory = () => {
    opened++;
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
      onClose: (cb) => {
        close = cb;
        return () => undefined;
      },
      close: () => undefined,
    };
  };
  const lastHello = () =>
    sent.filter((m) => m.t === 'hello').at(-1) as
      | Extract<ClientMsg, { t: 'hello' }>
      | undefined;
  return {
    sent,
    factory,
    opened: () => opened,
    push: (m: ServerMsg) => {
      const rid = lastHello()?.rid;
      deliver?.(
        m.t === 'welcome' && !('rid' in m) && rid !== undefined
          ? ({ ...m, rid } as ServerMsg)
          : m,
      );
    },
    unprompted: (m: ServerMsg) => deliver?.(m),
    drop: () => close?.(1006, ''),
  };
}
type Wire = ReturnType<typeof scripted>;
const sentEnvs = (wire: Wire): OpEnvelope[] =>
  wire.sent
    .filter((m): m is Extract<ClientMsg, { t: 'env' }> => m.t === 'env')
    .map((m) => m.env);
const hellos = (wire: Wire) =>
  wire.sent.filter(
    (m): m is Extract<ClientMsg, { t: 'hello' }> => m.t === 'hello',
  );
const compacts = (wire: Wire) =>
  wire.sent.filter(
    (m): m is Extract<ClientMsg, { t: 'compact' }> => m.t === 'compact',
  );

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
type Gen = {
  index?: number;
  policy?: 'discard' | 'replay';
  replayBase?: number;
  empty?: boolean;
  registers?: RegisterCheckpoint[];
  receipts?: Record<string, [number, number][]>;
};
const head = (instance: string, seq: number, index: number) => ({
  t: 'welcome' as const,
  room: 'r',
  seq,
  instance,
  lineage: 'L',
  index,
  schemaVersion: 0,
  peers: [],
  members: [],
});
const snapshot = (instance: string, seq: number, gen: Gen = {}): ServerMsg => {
  const index = gen.index ?? 0;
  const registers = gen.empty ? [] : (gen.registers ?? [rootReg('init')]);
  return {
    ...head(instance, seq, index),
    replayBase:
      gen.replayBase ?? (index > 0 && gen.policy !== 'replay' ? index : 0),
    empty: gen.empty ?? false,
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
    receipts: gen.receipts ?? {},
    ranges: {},
    settled: {},
  } as ServerMsg;
};
const upToDate = (instance: string, seq: number): ServerMsg =>
  ({
    ...head(instance, seq, 0),
    replayBase: 0,
    empty: false,
    mode: 'up-to-date',
  }) as ServerMsg;
const delta = (instance: string, seq: number, envs: SeqEnvelope[]): ServerMsg =>
  ({
    ...head(instance, seq, 0),
    replayBase: 0,
    empty: false,
    mode: 'delta',
    envs,
  }) as ServerMsg;
const remote = (
  origin: string,
  version: number,
  seq: number,
  path: string[],
  next: unknown,
): SeqEnvelope => ({
  proto: OP_PROTO_VERSION,
  instance: 'g1',
  origin,
  writer: origin,
  version,
  hlc: h(seq * 10),
  policyVersion: 0,
  ops: [{ kind: 'set', path, next, cites: [], epoch: 0 }],
  seq,
});
const drop = (
  env: OpEnvelope,
  reason: 'citation' | 'epoch-bump' | 'order',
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

let origins = 0;

async function direct(
  wire: Wire,
  extra: {
    disk?: Disk;
    schedule?: MeshSessionOptions<Doc>['schedule'];
    hooks?: Partial<MeshSessionHooks>;
    reauthor?: (intent: Intent) => void;
  } = {},
) {
  const port = extra.disk ?? disk();
  const j = createJournal(port, SESSION_JOURNAL_OPTIONS);
  await j.load();
  const journal = sessionJournal(j);
  let origin = journal.state().origin;
  if (!origin) {
    origin = `o${++origins}`;
    await journal.submit([{ k: 'born', origin }]);
  }
  const doc = store<Doc>(initial(), createStoreContext());
  const sync = opSync(doc as never, {
    writer: 'w',
    origin,
    driver: microtaskDriver(),
    instance: journal.state().gen?.instance,
    emissionFloor: (path) => floorAt(journal.state(), path),
  });
  const r = restoreInput(journal.state());
  sync.restore(r.envs, r.highWater, undefined, r.clock);
  const reauthor = extra.reauthor;
  const session = meshSession({
    room: 'r',
    writer: 'w',
    transport: wire.factory,
    sync,
    journal,
    policyVersion: 0,
    schedule: extra.schedule,
    ...(reauthor
      ? {
          reauthor: (intent: Intent) => {
            reauthor(intent);
            sync.emitOps(intent.raws, { bump: intent.bump });
          },
        }
      : {}),
    hooks: { onStatus: () => undefined, ...extra.hooks },
  });
  const write = (fn: (d: Doc) => Doc): void => {
    doc.set(fn(doc()));
    sync.flush();
  };
  return { doc, sync, session, write, journal, disk: port };
}

describe('session contract: conflicts and their verbs', () => {
  it('discard settles one conflict and keeps the others; a settled handle re-authors nothing', async () => {
    const wire = scripted();
    const authored: unknown[] = [];
    const conflictsSeen: number[] = [];
    const { session, write, journal } = await direct(wire, {
      reauthor: (intent) => authored.push(intent),
      hooks: { onConflicts: (list) => conflictsSeen.push(list.length) },
    });
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    write((d) => ({ ...d, title: 'a' }));
    write((d) => ({ ...d, count: 1 }));
    await tick();
    const [e1, e2] = sentEnvs(wire);
    wire.push(drop(e1, 'citation', 3));
    wire.push(drop(e2, 'citation', 4));
    await tick();
    expect(conflictsSeen.at(-1)).toBe(2);
    const [first] = session.conflicts();
    first.discard();
    expect(session.conflicts().map((c) => c.env.version)).toEqual([e2.version]);
    await tick();
    expect(heldConflicts(journal.durable()).map((c) => c.env.version)).toEqual([
      e2.version,
    ]);
    expect(conflictsSeen.at(-1)).toBe(1);
    expect(first.reauthor()).toBe(false);
    const [second] = session.conflicts();
    expect(second.reauthor()).toBe(true);
    expect(second.reauthor()).toBe(false);
    expect(authored).toHaveLength(1);
    expect(session.conflicts()).toEqual([]);
    session.close();
  });
});

const echo = (env: OpEnvelope, seq: number): ServerMsg => ({
  t: 'env',
  room: 'r',
  env: { ...env, seq } as SeqEnvelope,
});

describe('session contract: the acknowledgement barrier', () => {
  it('whenAcked() waits for every outstanding write, not the first echo', async () => {
    const wire = scripted();
    const { session, write } = await direct(wire);
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    write((d) => ({ ...d, title: 'a' }));
    write((d) => ({ ...d, count: 1 }));
    await tick();
    const [e1, e2] = sentEnvs(wire);
    let done = false;
    void session.whenAcked().then(() => (done = true));
    wire.push(echo(e1, 2));
    await tick();
    expect(done).toBe(false);
    wire.push(echo(e2, 3));
    await tick();
    expect(done).toBe(true);
    session.close();
  });

  it("a write made before the first welcome is this generation's own: sent, never refused, acknowledged by its echo", async () => {
    const wire = scripted();
    const { session, write } = await direct(wire);
    session.connect();
    write((d) => ({ ...d, title: 'early' }));
    await tick();
    wire.push(snapshot('g1', 1));
    await tick();
    const [env] = sentEnvs(wire);
    expect(env.instance).toBe('g1');
    wire.push(echo(env, 2));
    await tick();
    expect(session.unstored()).toEqual([]);
    await expect(session.whenAcked()).resolves.toBeUndefined();
    session.close();
  });

  it("a write made before a fresh room's first welcome is refused by a later migration cut, not resent", async () => {
    const wire = scripted();
    const { session, write } = await direct(wire);
    session.connect();
    write((d) => ({ ...d, title: 'early' }));
    await tick();
    const [early] = session.unackedEnvs();
    wire.push(snapshot('g1', 0, { empty: true }));
    await tick();
    const [seed] = sentEnvs(wire);
    expect(seed.seed).toBe(true);
    expect(seed.instance).toBe('g1');
    expect(sentEnvs(wire).map((e) => e.version)).not.toContain(early.version);
    const before = sentEnvs(wire).length;
    wire.unprompted(snapshot('g2', 4, { index: 1, policy: 'discard' }));
    await tick();
    expect(
      session.unstored().map((u) => `${u.env.version}:${u.reason}`),
    ).toContain(`${early.version}:generation`);
    expect(sentEnvs(wire).length).toBe(before);
    session.close();
  });

  it('a cut whose receipts admit the whole tail resolves a pending barrier', async () => {
    const wire = scripted();
    const { session, write } = await direct(wire);
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    write((d) => ({ ...d, count: 5 }));
    await tick();
    const [env] = sentEnvs(wire);
    const barrier = session.whenAcked();
    wire.unprompted(
      snapshot('g2', 6, {
        index: 1,
        policy: 'replay',
        receipts: { [env.origin]: [[env.version, env.version]] },
      }),
    );
    await expect(barrier).resolves.toBeUndefined();
    expect(session.hasUnacked()).toBe(false);
    session.close();
  });

  it('two offline writes to one path both replay after a cut without receipts; neither is a conflict', async () => {
    const wire = scripted();
    const { session, write } = await direct(wire);
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    write((d) => ({ ...d, count: 1 }));
    write((d) => ({ ...d, count: 2 }));
    await tick();
    const [e1, e2] = sentEnvs(wire);
    const before = sentEnvs(wire).length;
    wire.unprompted(snapshot('g2', 5, { index: 1, policy: 'replay' }));
    await tick();
    expect(
      sentEnvs(wire)
        .slice(before)
        .map((e) => [e.version, e.instance]),
    ).toEqual([
      [e1.version, 'g2'],
      [e2.version, 'g2'],
    ]);
    expect(session.conflicts()).toEqual([]);
    session.close();
  });

  it('a restored tail is acknowledged by its echo after a reboot', async () => {
    const wire = scripted();
    const first = await direct(wire);
    first.session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    first.write((d) => ({ ...d, count: 3 }));
    await tick();
    const [pending] = sentEnvs(wire);
    first.session.close();
    await tick();
    const again = scripted();
    const next = await direct(again, { disk: first.disk });
    next.session.connect();
    again.push(snapshot('g1', 2));
    await tick();
    again.push(echo(pending, 3));
    await tick();
    expect(next.session.hasUnacked()).toBe(false);
    next.session.close();
  });
});

describe('session contract: welcomes', () => {
  it('an older snapshot of the installed generation never rolls the doc back', async () => {
    const wire = scripted();
    const { session, doc } = await direct(wire);
    session.connect();
    wire.push(snapshot('g1', 5, { registers: [rootReg('new')] }));
    await tick();
    wire.unprompted(snapshot('g1', 3, { registers: [rootReg('old')] }));
    await tick();
    expect(doc().title).toBe('new');
    expect(session.lastSeq()).toBe(5);
    session.close();
  });

  it('a stale welcome of an older generation with a higher seq teaches no sequence', async () => {
    const wire = scripted();
    const { session } = await direct(wire);
    session.connect();
    wire.push(snapshot('g2', 4, { index: 1 }));
    await tick();
    wire.unprompted(snapshot('g1', 9));
    await tick();
    expect(session.lastSeq()).toBe(4);
    session.close();
  });

  it('a reconnect answered up-to-date sends no seed write into the live room', async () => {
    const wire = scripted();
    const timers: (() => void)[] = [];
    const { session, write } = await direct(wire, {
      schedule: { set: (fn) => timers.push(fn), clear: () => undefined },
    });
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    write((d) => ({ ...d, title: 'a' }));
    await tick();
    const [env] = sentEnvs(wire);
    wire.push(echo(env, 2));
    await tick();
    wire.drop();
    for (const fn of timers.splice(0)) fn();
    const before = sentEnvs(wire).length;
    wire.push(upToDate('g1', 2));
    await tick();
    expect(session.status()).toBe('live');
    expect(sentEnvs(wire).length).toBe(before);
    session.close();
  });

  it('a snapshot answering a hello sent after the refusal completes the rehydration: the next reconnect asks for a delta', async () => {
    const wire = scripted();
    const timers: (() => void)[] = [];
    const { session, write, journal } = await direct(wire, {
      schedule: { set: (fn) => timers.push(fn), clear: () => undefined },
    });
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    write((d) => ({ ...d, title: 'x' }));
    await tick();
    const [env] = sentEnvs(wire);
    wire.push(drop(env, 'citation', 5));
    await tick();
    expect(session.snapshotOwed()).toBe(true);
    // a restart asks for a snapshot anyway: no handshake state is journaled
    expect(journal.durable()).not.toHaveProperty('owed');
    expect(journal.durable()).not.toHaveProperty('rehydrateOwed');
    wire.push(snapshot('g1', 5));
    await tick();
    expect(session.snapshotOwed()).toBe(false);
    wire.drop();
    for (const fn of timers.splice(0)) fn();
    expect(hellos(wire).at(-1)?.seq).toBe(5);
    session.close();
  });
});

describe('session contract: census, reconnect, wire', () => {
  const ready = (wire: Wire) => compacts(wire).map((m) => m.ready);

  it('a same-generation snapshot (the re-hello after a refusal) re-declares the press; a reconnect releases it', async () => {
    const wire = scripted();
    const timers: (() => void)[] = [];
    const { session, write } = await direct(wire, {
      schedule: { set: (fn) => timers.push(fn), clear: () => undefined },
    });
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    session.declareReady(true);
    expect(ready(wire)).toEqual([true]);
    write((d) => ({ ...d, title: 'x' }));
    await tick();
    const [env] = sentEnvs(wire);
    wire.push(drop(env, 'citation', 3));
    await tick();
    const before = ready(wire).length;
    wire.push(snapshot('g1', 3)); // the relay reset every declaration at the re-hello
    await tick();
    expect(ready(wire).slice(before)).toEqual([true]);
    wire.drop();
    for (const fn of timers.splice(0)) fn();
    const rejoin = ready(wire).length;
    wire.push(snapshot('g1', 3));
    await tick();
    expect(ready(wire).slice(rejoin)).not.toContain(true);
    session.close();
  });

  it('the reconnect delay grows while connects keep failing', async () => {
    const wire = scripted();
    const delays: number[] = [];
    const timers: (() => void)[] = [];
    // the reconnect timer is the one set right after the disconnect is told
    let disconnected = false;
    const { session } = await direct(wire, {
      hooks: { onDisconnect: () => (disconnected = true) },
      schedule: {
        set: (fn, ms) => {
          if (disconnected) delays.push(ms);
          disconnected = false;
          timers.push(fn);
        },
        clear: () => undefined,
      },
    });
    session.connect();
    for (let i = 0; i < 4; i++) {
      wire.drop();
      for (const fn of timers.splice(0)) fn();
    }
    expect(delays).toHaveLength(4);
    for (let i = 1; i < delays.length; i++)
      expect(delays[i]).toBeGreaterThan(delays[i - 1]);
    session.close();
  });

  it('signals and direct frames sent while the socket is down are lost, never thrown', async () => {
    const wire = scripted();
    const { session } = await direct(wire, {
      schedule: { set: () => undefined, clear: () => undefined },
    });
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    wire.drop();
    expect(() => session.sendDirect('x', { hi: 1 })).not.toThrow();
    expect(() =>
      session.sendSignal({
        t: 'signal',
        room: 'r',
        to: 'x',
        data: {},
      } as never),
    ).not.toThrow();
    session.close();
  });

  it('frames of another room reach no hook', async () => {
    const wire = scripted();
    const onMessage = vi.fn();
    const onDirect = vi.fn();
    const { session } = await direct(wire, { hooks: { onMessage, onDirect } });
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    onMessage.mockClear();
    wire.push({ t: 'member', room: 'other', origin: 'z' } as ServerMsg);
    wire.push({
      t: 'direct',
      room: 'other',
      from: 'z',
      v: 1,
      data: 1,
    } as ServerMsg);
    expect(onMessage).not.toHaveBeenCalled();
    expect(onDirect).not.toHaveBeenCalled();
    session.close();
  });

  it('a settled notice leaves the compaction state alone', async () => {
    const wire = scripted();
    const onCompaction = vi.fn();
    const { session } = await direct(wire, { hooks: { onCompaction } });
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    wire.push({ t: 'settled', room: 'r', settled: {} });
    expect(onCompaction).not.toHaveBeenCalled();
    session.close();
  });

  it('agentSeat: a presence frame lists the peer and never throws; an eject then close stays ejected', async () => {
    const wire = scripted();
    const onEject = vi.fn();
    const a = agentSeat<Doc>(initial(), {
      room: 'r',
      writer: 'w',
      transport: wire.factory,
      onEject,
    });
    await tick();
    wire.push(snapshot('g1', 1));
    await tick();
    expect(() =>
      wire.push({
        t: 'presence',
        room: 'r',
        peer: { origin: 'b', writer: 'b', data: { name: 'B' } },
      }),
    ).not.toThrow();
    expect(a.peers()).toEqual([
      { origin: 'b', writer: 'b', data: { name: 'B' } },
    ]);
    wire.push({ t: 'reject', room: 'r', reason: 'proto' });
    a.close();
    expect(a.status()).toBe('ejected');
    expect(onEject).toHaveBeenCalledTimes(1);
  });
});

describe('session contract: the journal', () => {
  it('conflicts and intents survive a reboot: listed with env, intent and cause, and discard works', async () => {
    const wire = scripted();
    const first = await direct(wire);
    first.session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    first.write((d) => ({ ...d, title: 'refused' }));
    first.sync.override(() => first.doc.count.set(2));
    first.sync.flush();
    await tick();
    const [e1, e2] = sentEnvs(wire);
    expect(first.journal.durable().entries.map((x) => x.intent?.bump)).toEqual([
      false,
      true,
    ]);
    wire.push(drop(e1, 'citation', 3));
    await tick();
    const stored = first.journal.durable();
    expect(
      heldConflicts(stored).map((c) => ({
        env: c.env,
        intent: c.intent,
        cause: c.verdict,
      })),
    ).toEqual([
      {
        env: e1,
        intent: {
          raws: [
            { kind: 'set', path: ['title'], next: 'refused', prev: 'init' },
          ],
          bump: false,
        },
        cause: 'citation',
      },
    ]);
    first.session.close();
    await tick();

    const again = scripted();
    const next = await direct(again, { disk: first.disk });
    expect(next.session.unackedEnvs().map((e) => e.version)).toEqual([
      e2.version,
    ]);
    // the list is state, read from the journal at boot, before any connection
    expect(next.session.conflicts()).toHaveLength(1);
    next.session.connect();
    expect(
      next.session.conflicts().map((c) => [c.env, c.intent, c.cause]),
    ).toEqual([[e1, heldConflicts(stored)[0].intent, 'citation']]);
    expect(next.journal.durable().entries.map((x) => x.intent)).toEqual(
      stored.entries.map((x) => x.intent),
    );
    next.session.conflicts()[0].discard();
    expect(next.session.conflicts()).toEqual([]);
    await tick();
    expect(heldConflicts(next.journal.durable())).toEqual([]);
    next.session.close();
  });

  it('an override write records its bump, and keeps it through the journal', async () => {
    const wire = scripted();
    const { session, sync, doc, journal } = await direct(wire);
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    sync.override(() => doc.title.set('mine'));
    sync.flush();
    await tick();
    const [env] = sentEnvs(wire);
    wire.push(drop(env, 'citation', 3));
    await tick();
    expect(session.conflicts()[0].intent.bump).toBe(true);
    expect(heldConflicts(journal.durable())[0].intent?.bump).toBe(true);
    session.close();
  });
});

describe('generation: the replay pre-check', () => {
  const env = (cites: { origin: string; hlc: Hlc }[]): OpEnvelope => ({
    proto: OP_PROTO_VERSION,
    instance: 'g2',
    origin: 'me',
    writer: 'w',
    version: 3,
    hlc: h(50, 2),
    policyVersion: 0,
    ops: [{ kind: 'set', path: ['title'], next: 'x', cites, epoch: 0 }],
  });
  const gen = { extent: {}, preCutMax: {} };

  it("an own earlier dot in the same millisecond is a cite like any other; only the envelope's own dot is skipped", () => {
    const store = createRegisterStore();
    const ctx = coverContext(gen, emptyAdmission());
    expect(
      uncoveredCites(store, ctx, env([{ origin: 'me', hlc: h(50, 1) }])),
    ).toHaveLength(1);
    expect(
      uncoveredCites(store, ctx, env([{ origin: 'me', hlc: h(50, 2) }])),
    ).toEqual([]);
  });

  it('a dot the store no longer holds is covered by the settled vector, floored at the first stamp', () => {
    const store = createRegisterStore();
    const a = emptyAdmission();
    a.settled.set('o', h(40));
    const cite = [{ origin: 'o', hlc: h(30) }];
    expect(uncoveredCites(store, coverContext(gen, a), env(cite))).toHaveLength(
      1,
    ); // no floor
    a.firstStamps.set('o', h(20));
    expect(uncoveredCites(store, coverContext(gen, a), env(cite))).toEqual([]);
    a.firstStamps.set('o', h(35));
    expect(uncoveredCites(store, coverContext(gen, a), env(cite))).toHaveLength(
      1,
    ); // below the floor
  });
});

describe("session contract: a relay delivery below its origin's held maximum (per-origin order broke)", () => {
  it('ingests nothing of it, owes a snapshot and asks once; only the answer to that hello repairs the view', async () => {
    const wire = scripted();
    const remoteSeen: number[] = [];
    const { session, doc } = await direct(wire, {
      hooks: { onRemote: (b) => remoteSeen.push(b.seq) },
    });
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    wire.push({ t: 'env', room: 'r', env: remote('pa', 2, 3, ['count'], 2) });
    const asked = hellos(wire).length;
    wire.push({ t: 'env', room: 'r', env: remote('pa', 2, 3, ['count'], 2) }); // a duplicate
    expect(hellos(wire).length).toBe(asked);
    expect(session.snapshotOwed()).toBe(false);
    wire.push({
      t: 'env',
      room: 'r',
      env: remote('pa', 1, 2, ['title'], 'late'),
    });
    expect(remoteSeen).toEqual([3]);
    expect(doc()).toEqual({ title: 'init', count: 2 });
    expect(session.snapshotOwed()).toBe(true);
    expect(hellos(wire).length).toBe(asked + 1);
    expect(hellos(wire).at(-1)?.seq).toBeUndefined();
    // unprompted: it answers no hello, so it pays nothing and asks nothing new
    wire.unprompted(snapshot('g1', 3, { registers: [rootReg('cut', 2)] }));
    await tick();
    expect(session.snapshotOwed()).toBe(true);
    expect(hellos(wire).length).toBe(asked + 1);
    wire.push(snapshot('g1', 3, { registers: [rootReg('late', 2)] }));
    await tick();
    expect(session.snapshotOwed()).toBe(false);
    expect(doc()).toEqual({ title: 'late', count: 2 });
    session.close();
  });

  it('inside a delta welcome: nothing of it applies and one hello follows the welcome', async () => {
    const wire = scripted();
    const timers: (() => void)[] = [];
    const { session, doc } = await direct(wire, {
      schedule: { set: (fn) => timers.push(fn), clear: () => undefined },
    });
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    wire.drop();
    for (const fn of timers.splice(0)) fn();
    const asked = hellos(wire).length;
    wire.push(
      delta('g1', 3, [
        remote('pa', 2, 2, ['count'], 2),
        remote('pa', 1, 3, ['title'], 'late'),
      ]),
    );
    await tick();
    expect(session.status()).toBe('live');
    expect(doc()).toEqual({ title: 'init', count: 2 });
    expect(session.snapshotOwed()).toBe(true);
    expect(hellos(wire).length).toBe(asked + 1);
    session.close();
  });

  it('a version above a hole is admitted: versions have legitimate holes, nothing is owed', async () => {
    const wire = scripted();
    const { session, doc } = await direct(wire);
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    const asked = hellos(wire).length;
    wire.push({ t: 'env', room: 'r', env: remote('pa', 1, 2, ['count'], 1) });
    wire.push({ t: 'env', room: 'r', env: remote('pa', 4, 7, ['count'], 4) });
    expect(doc().count).toBe(4);
    expect(session.snapshotOwed()).toBe(false);
    expect(hellos(wire).length).toBe(asked);
    session.close();
  });
});

describe('session contract: a tail replayed after a restart keeps causal order', () => {
  it('a write made after a restart, citing the restored tail, replays after the entry it cites; nothing is a conflict', async () => {
    const wire = scripted();
    const first = await direct(wire);
    first.session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    first.write((d) => ({ ...d, count: 7 }));
    first.write((d) => ({ ...d, count: 8 }));
    first.write((d) => ({ ...d, count: 9 }));
    await tick();
    const tail = sentEnvs(wire);
    first.session.close();
    await tick();

    const again = scripted();
    const next = await direct(again, { disk: first.disk });
    next.session.connect();
    next.write((d) => ({ ...d, count: 10 }));
    await tick();
    expect(sentEnvs(again)).toEqual([]);
    const fresh = next.session.unackedEnvs().at(-1) as OpEnvelope;
    expect(fresh.origin).toBe(tail[0].origin);
    expect(fresh.version).toBe(4);
    expect(fresh.ops[0].cites).toEqual([
      { origin: tail[2].origin, hlc: tail[2].hlc },
    ]);
    const before = sentEnvs(again).length;
    again.push(snapshot('g2', 5, { index: 1, policy: 'replay' }));
    await tick();
    expect(
      sentEnvs(again)
        .slice(before)
        .map((e) => [e.version === fresh.version ? 'F' : 'R', e.version]),
    ).toEqual([
      ['R', 1],
      ['R', 2],
      ['R', 3],
      ['F', 4],
    ]);
    expect(next.session.conflicts()).toEqual([]);
    expect(next.doc().count).toBe(10);
    next.session.close();
  });
});

describe('session contract: direct frames held before the welcome', () => {
  const frame = (data: unknown): ServerMsg =>
    ({
      t: 'direct',
      room: 'r',
      from: 'b',
      v: MESH_DIRECT_VERSION,
      data,
    }) as ServerMsg;

  it('a held frame is handed over once, not again at a second welcome on the same connection', async () => {
    const wire = scripted();
    const got: unknown[] = [];
    const { session, write } = await direct(wire, {
      hooks: { onDirect: (m) => got.push(m.data) },
    });
    session.connect();
    wire.push(frame(1));
    expect(got).toEqual([]);
    wire.push(snapshot('g1', 1));
    expect(got).toEqual([1]);
    await tick();
    write((d) => ({ ...d, title: 'x' }));
    await tick();
    const [env] = sentEnvs(wire);
    wire.push(drop(env, 'citation', 3));
    await tick();
    wire.push(snapshot('g1', 3));
    await tick();
    expect(got).toEqual([1]);
    session.close();
  });

  it('a listener that closes the session on the first held frame gets no other', async () => {
    const wire = scripted();
    const got: unknown[] = [];
    const ref: { close?: () => void } = {};
    const { session } = await direct(wire, {
      hooks: {
        onDirect: (m) => {
          got.push(m.data);
          ref.close?.();
        },
      },
    });
    ref.close = () => session.close();
    session.connect();
    wire.push(frame(1));
    wire.push(frame(2));
    wire.push(snapshot('g1', 1));
    expect(got).toEqual([1]);
  });
});
