import { createWatch } from '@angular/core/primitives/signals';
import {
  extentOf,
  pathKey,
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
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { agentSeat } from './agent-seat';
import { intentOf, trimByReceipts, welcomeVerdict } from './generation';
import { meshSync } from './mesh-sync';
import {
  meshSession,
  type MeshSession,
  type MeshSessionHooks,
  type MeshSessionOptions,
} from './session';
import { floorAt, restoreInput } from './session-journal';
import {
  SESSION_JOURNAL_OPTIONS,
  sessionJournal,
} from './session-journal-handle';
import type { MeshTransportFactory } from './transport';

// The client half of the generation cut, over a scripted wire: what the relay says is pushed by
// hand, what the session sends is captured. Welcomes carry the generation record (P-1).
// A welcome pushed without a request id answers the last hello sent; `unprompted` pushes one as
// the relay sends it after a cut. Sessions run over a journal on a memory port.

type Doc = { title: string; count: number };
const initial = (): Doc => ({ title: 'init', count: 0 });
const h = (p: number): Hlc => ({ p, l: 0 });
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

function scripted() {
  const sent: ClientMsg[] = [];
  let deliver: ((m: ServerMsg) => void) | undefined;
  let close: ((code: number, reason: string) => void) | undefined;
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
  registers?: RegisterCheckpoint[];
  preCutMax?: Record<string, Hlc>;
  receipts?: Record<string, [number, number][]>;
  ranges?: Record<string, [number, number][]>;
};
/** A snapshot welcome; generation index > 0 is a cut's own welcome (it carries the seed). */
const snapshot = (instance: string, seq: number, gen: Gen = {}): ServerMsg => {
  const index = gen.index ?? 0;
  const registers = gen.registers ?? [rootReg('init')];
  return {
    t: 'welcome',
    room: 'r',
    seq,
    instance,
    lineage: 'L',
    index,
    replayBase: index > 0 && gen.policy !== 'replay' ? index : 0,
    empty: false,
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
    preCutMax: gen.preCutMax ?? {},
    firstStamps: {},
    receipts: gen.receipts ?? {},
    ranges: gen.ranges ?? {},
    settled: {},
  } as ServerMsg;
};
const remote = (
  origin: string,
  version: number,
  seq: number,
  path: string[],
  next: unknown,
  cites: { origin: string; hlc: Hlc }[] = [],
  instance = 'g1',
): SeqEnvelope => ({
  proto: OP_PROTO_VERSION,
  instance,
  origin,
  writer: origin,
  version,
  hlc: h(seq * 10),
  policyVersion: 0,
  ops: [{ kind: 'set', path, next, cites, epoch: 0 }],
  seq,
});

/** An agent seat that has booted and installed the first snapshot. */
async function seat(wire: Wire) {
  const a = agentSeat<Doc>(initial(), {
    room: 'r',
    writer: 'w',
    transport: wire.factory,
  });
  await tick();
  return a;
}

describe('session: a compaction cut replays the pending tail (D5′, D7, D9)', () => {
  it('trims by receipts (exact membership), resends the rest VERBATIM in version order, and classifies a replay whose cite the cut folded away as a conflict — never sent, never applied', async () => {
    const wire = scripted();
    const a = await seat(wire);
    wire.push(snapshot('g1', 1));
    await tick();
    wire.push({
      t: 'env',
      room: 'r',
      env: remote('pa', 1, 2, ['title'], 'pa'),
    });
    a.setAtPath('count', 3); // v1: admitted before the cut, its ack lost
    a.setAtPath('title', 'mine'); // v2: cites pa's dot at title
    a.setAtPath('count', 4); // v3: cites its own v1 at count
    await tick();
    const [e1, e2, e3] = sentEnvs(wire);
    expect(e2.ops[0].cites).toEqual([{ origin: 'pa', hlc: h(20) }]);
    // the cut: pb superseded pa at title before it; the seed keeps pb's and the client's v1 siblings
    const seed: RegisterCheckpoint[] = [
      rootReg('init'),
      {
        path: ['title'],
        siblings: [
          {
            kind: 'set',
            value: 'pb',
            writer: 'pb',
            origin: 'pb',
            hlc: h(30),
            epoch: 0,
          },
        ],
        water: {},
      },
      {
        path: ['count'],
        siblings: [
          {
            kind: 'set',
            value: 3,
            writer: 'w',
            origin: e1.origin,
            hlc: e1.hlc,
            epoch: 0,
          },
        ],
        water: {},
      },
    ];
    const before = sentEnvs(wire).length;
    wire.unprompted(
      snapshot('g2', 9, {
        index: 1,
        policy: 'replay',
        registers: seed,
        preCutMax: { seed: h(1), pa: h(20), pb: h(30), [e1.origin]: e1.hlc },
        receipts: { [e1.origin]: [[1, 1]] },
      }),
    );
    await tick();
    const resent = sentEnvs(wire).slice(before);
    // v1 trimmed, v2 a conflict, v3 resent as it was written: same ops, dot, version
    expect(resent).toEqual([{ ...e3, instance: 'g2' }]);
    expect(a.conflicts().map((c) => [c.env.version, c.cause])).toEqual([
      [2, 'uncovered'],
    ]);
    expect(a.conflicts()[0].env).toEqual(e2);
    expect(a.snapshot()).toEqual({ title: 'pb', count: 4 }); // the conflict's effect is not applied
    // the echo of the replay acknowledges it in the new generation
    a.close();
  });

  it('re-author writes the raw ops again as a NEW write citing the current state; discard lets it go', async () => {
    const wire = scripted();
    const a = await seat(wire);
    wire.push(snapshot('g1', 1));
    await tick();
    wire.push({
      t: 'env',
      room: 'r',
      env: remote('pa', 1, 2, ['title'], 'pa'),
    });
    a.setAtPath('title', 'mine');
    a.setAtPath('count', 7);
    await tick();
    const [e1, e2] = sentEnvs(wire);
    const seed: RegisterCheckpoint[] = [
      rootReg('init'),
      {
        path: ['title'],
        siblings: [
          {
            kind: 'set',
            value: 'pb',
            writer: 'pb',
            origin: 'pb',
            hlc: h(30),
            epoch: 0,
          },
        ],
        water: {},
      },
      {
        path: ['count'],
        siblings: [
          {
            kind: 'set',
            value: 1,
            writer: 'pc',
            origin: 'pc',
            hlc: h(40),
            epoch: 0,
          },
        ],
        water: {},
      },
    ];
    wire.unprompted(
      snapshot('g2', 9, {
        index: 1,
        policy: 'replay',
        registers: seed,
        preCutMax: { seed: h(1), pa: h(20), pb: h(30), pc: h(40) },
      }),
    );
    await tick();
    // e1 cites pa (folded away): a conflict; e2 cited nothing at count (a create): resent
    expect(a.conflicts().map((c) => c.env.version)).toEqual([e1.version]);
    expect(a.snapshot()).toEqual({ title: 'pb', count: 7 });
    const before = sentEnvs(wire).length;
    expect(a.conflicts()[0].reauthor()).toBe(true);
    expect(a.conflicts()).toEqual([]);
    await tick();
    const [again] = sentEnvs(wire).slice(before);
    expect(again.instance).toBe('g2');
    expect(again.version).toBeGreaterThan(e2.version);
    // the authored raw op exactly (its `prev` as written), re-stamped with the CURRENT cites
    expect(again.ops).toEqual([
      {
        kind: 'set',
        path: ['title'],
        next: 'mine',
        prev: 'pa',
        cites: [{ origin: 'pb', hlc: h(30) }],
        epoch: 0,
      },
    ]);
    expect(a.snapshot().title).toBe('mine');
    a.close();
  });
});

describe('session: refusals are conflicts, and the snapshot they owe is asked for until it installs (D-b, D-b″)', () => {
  it('a citation refusal lands as a conflict and owes a snapshot: hello without seq; an unprompted snapshot replaces the store but does not pay; the answer to that hello does; a repeated reply finds nothing to classify', async () => {
    const wire = scripted();
    const a = await seat(wire);
    wire.push(snapshot('g1', 1));
    await tick();
    a.setAtPath('title', 'refused');
    await tick();
    const [env] = sentEnvs(wire);
    const barrier = a.whenAcked();
    const before = hellos(wire).length;
    const drop = (seq: number): ServerMsg => ({
      t: 'drop',
      room: 'r',
      origin: env.origin,
      version: env.version,
      instance: env.instance,
      reason: 'citation',
      seq,
    });
    wire.push(drop(7));
    await expect(barrier).rejects.toThrow('conflict: citation');
    expect(a.conflicts().map((c) => c.cause)).toEqual(['citation']);
    expect(hellos(wire).length).toBe(before + 1);
    expect(hellos(wire)[before].seq).toBeUndefined();
    wire.push(drop(8)); // the resend's answer, repeated: nothing left to classify
    await tick();
    expect(a.conflicts()).toHaveLength(1);
    expect(a.snapshot().title).toBe('refused'); // still shown until a snapshot lands
    // unprompted, it answers no hello: the store is replaced, the debt stays, nothing new is asked
    wire.unprompted(snapshot('g1', 5));
    await tick();
    expect(a.snapshot().title).toBe('init'); // retracted
    expect(hellos(wire).length).toBe(before + 1);
    wire.push(snapshot('g1', 8));
    await tick();
    expect(a.snapshot().title).toBe('init');
    expect(hellos(wire).length).toBe(before + 1);
    a.close();
  });

  it('an epoch-bump refusal is a conflict too; `order` and `schema` stay refusals', async () => {
    const wire = scripted();
    const a = await seat(wire);
    wire.push(snapshot('g1', 1));
    await tick();
    a.setAtPath('title', 'x');
    a.setAtPath('count', 1);
    await tick();
    const [e1, e2] = sentEnvs(wire);
    wire.push({
      t: 'drop',
      room: 'r',
      origin: e1.origin,
      version: e1.version,
      instance: e1.instance,
      reason: 'epoch-bump',
      seq: 3,
    });
    wire.push({
      t: 'drop',
      room: 'r',
      origin: e2.origin,
      version: e2.version,
      instance: e2.instance,
      reason: 'order',
      seq: 3,
    });
    await tick();
    expect(a.conflicts().map((c) => c.cause)).toEqual(['epoch-bump']);
    expect(a.unstored().map((u) => u.reason)).toEqual(['order']);
    a.close();
  });
});

describe('session: welcomes and ingress (D-d, D10)', () => {
  it('sequence knowledge advances on a deduplicated relay echo, so an older snapshot of the generation is ignored', async () => {
    const wire = scripted();
    const a = await seat(wire);
    const changes: number[] = [];
    a.changes((e) => e.kind === 'change' && changes.push(e.seq));
    wire.push(snapshot('g1', 1));
    await tick();
    wire.push({
      t: 'env',
      room: 'r',
      env: remote('pa', 1, 2, ['title'], 'pa'),
    });
    a.setAtPath('count', 5);
    await tick();
    const [own] = sentEnvs(wire);
    wire.push({ t: 'env', room: 'r', env: { ...own, seq: 4 } }); // the own echo: deduplicated
    wire.push({
      t: 'env',
      room: 'r',
      env: remote('pa', 1, 2, ['title'], 'pa'),
    }); // a duplicate delivery
    await tick();
    expect(changes).toEqual([2]); // applied once: the duplicate reaches nothing
    expect(a.status()).toBe('live');
    wire.unprompted(snapshot('g1', 3)); // older than the echo at 4
    await tick();
    expect(a.snapshot()).toEqual({ title: 'pa', count: 5 });
    wire.unprompted(snapshot('g1', 0)); // older than the installed snapshot: stale
    await tick();
    expect(a.snapshot()).toEqual({ title: 'pa', count: 5 });
    a.close();
  });

  it('an envelope of another generation is fenced: never ingested, and it teaches no sequence', async () => {
    const wire = scripted();
    const a = await seat(wire);
    wire.push(snapshot('g1', 1));
    await tick();
    wire.push({
      t: 'env',
      room: 'r',
      env: remote('pa', 1, 5, ['title'], 'stray', [], 'g0'),
    });
    expect(a.snapshot().title).toBe('init');
    wire.unprompted(snapshot('g1', 2)); // not older than anything ingested: installs
    await tick();
    expect(a.stableSnapshot()?.seq).toBe(2);
    a.close();
  });

  it('a stale welcome of an older generation, arriving after the newer one, is ignored', async () => {
    const wire = scripted();
    const a = await seat(wire);
    wire.push(snapshot('g1', 1));
    await tick();
    wire.unprompted(
      snapshot('g2', 4, {
        index: 1,
        policy: 'replay',
        registers: [rootReg('two')],
      }),
    );
    await tick();
    wire.unprompted(snapshot('g1', 6, { registers: [rootReg('one')] }));
    await tick();
    expect(a.snapshot().title).toBe('two');
    a.setAtPath('count', 1);
    await tick();
    expect(sentEnvs(wire).at(-1)?.instance).toBe('g2');
    a.close();
  });
});

// a session driven directly (the census verbs and the journal live below the seats)
const microtaskDriver = (): OpLogDriver => (run) => {
  let scheduled = false;
  const watch = createWatch(
    () => run(),
    (w) => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        w.run();
      });
    },
    false,
  );
  watch.notify();
  return { destroy: () => watch.destroy() };
};

type Disk = JournalPort;
let origins = 0;

async function direct(
  wire: Wire,
  extra: {
    disk?: Disk;
    schedule?: MeshSessionOptions<Doc>['schedule'];
    hooks?: Partial<MeshSessionHooks>;
  } = {},
) {
  const port = extra.disk ?? memoryJournalPort();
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
  const session: MeshSession = meshSession({
    room: 'r',
    writer: 'w',
    transport: wire.factory,
    sync,
    journal,
    policyVersion: 0,
    schedule: extra.schedule,
    hooks: { onStatus: () => undefined, ...extra.hooks },
  });
  const write = (fn: (d: Doc) => Doc): void => {
    doc.set(fn(doc()));
    sync.flush();
  };
  return { doc, sync, session, write, journal, disk: port };
}

describe('session: census readiness is client-declared', () => {
  it('declares ready while pressed with nothing outstanding, re-declares on every change, bound to the generation; a reconnect and a new generation release the press', async () => {
    const wire = scripted();
    const { session, write } = await direct(wire);
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    expect(compacts(wire)).toEqual([]);
    session.declareReady(true);
    expect(compacts(wire).map((m) => [m.instance, m.ready])).toEqual([
      ['g1', true],
    ]);
    write((d) => ({ ...d, count: 1 })); // the outbox fills: not ready
    await tick();
    const [env] = sentEnvs(wire);
    wire.push({ t: 'env', room: 'r', env: { ...env, seq: 2 } }); // acknowledged: ready again
    await tick();
    expect(compacts(wire).map((m) => m.ready)).toEqual([true, false, true]);
    wire.unprompted(snapshot('g2', 3, { index: 1, policy: 'replay' })); // a cut: nobody is pressed
    await tick();
    expect(compacts(wire).map((m) => m.ready)).toEqual([true, false, true]);
    session.declareReady(true);
    expect(compacts(wire).at(-1)).toMatchObject({
      instance: 'g2',
      ready: true,
    });
    wire.drop(); // a reconnect is a leave and a join
    session.close();
  });

  for (const pressed of [true, false])
    it(`keeps a write made in the turn a snapshot arrives, ${pressed ? 'also while pressed' : 'and not pressed'}: it is shown and sent`, async () => {
      const wire = scripted();
      const { doc, session } = await direct(wire);
      session.connect();
      wire.push(snapshot('g1', 1));
      await tick();
      session.declareReady(pressed);
      doc.update((d) => ({ ...d, count: 7 })); // not flushed: the snapshot finds it pending
      wire.unprompted(snapshot('g1', 2));
      await tick();
      expect(sentEnvs(wire).map((e) => e.ops[0].path)).toEqual([['count']]);
      expect(doc()).toEqual({ title: 'init', count: 7 });
      expect(session.hasUnacked()).toBe(true);
      expect(compacts(wire).filter((m) => m.ready)).toHaveLength(
        pressed ? 1 : 0,
      );
      session.close();
    });

  it('surfaces the compaction notice', async () => {
    const wire = scripted();
    const seen: unknown[] = [];
    const { session } = await direct(wire, {
      hooks: { onCompaction: (s) => seen.push(s) },
    });
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    wire.push({
      t: 'compaction',
      room: 'r',
      count: 3,
      budget: 300,
      ready: ['x'],
    });
    expect(seen).toEqual([{ count: 3, budget: 300, ready: ['x'] }]);
    session.close();
  });
});

describe('meshSync: the generation signal', () => {
  it('a cut welcome flips it; a same-generation welcome does not', async () => {
    const wire = scripted();
    const mesh = TestBed.runInInjectionContext(() =>
      meshSync(store<Doc>(initial()), {
        room: 'r',
        writer: 'w',
        transport: wire.factory,
      }),
    );
    await tick();
    expect(mesh.generation()).toBeUndefined();
    wire.push(snapshot('g1', 1));
    await tick();
    const first = mesh.generation();
    expect(first).toEqual({
      instance: 'g1',
      index: 0,
      reason: 'genesis',
      policy: 'discard',
    });
    wire.unprompted(snapshot('g1', 2)); // the installed generation: untouched
    await tick();
    expect(mesh.generation()).toBe(first);
    wire.unprompted(snapshot('g2', 3, { index: 1, policy: 'replay' })); // the cut's welcome
    await tick();
    expect(mesh.generation()).toEqual({
      instance: 'g2',
      index: 1,
      reason: 'compaction',
      policy: 'replay',
    });
    mesh.close();
  });
});

describe('session: the journal (D-d)', () => {
  it("round-trips: the journal keeps the tail's generation and intents but NO registers, no sequence and no admission evidence; a restart installs nothing from disk, sends hello WITHOUT seq and sends the tail only after its welcome", async () => {
    const wire = scripted();
    const first = await direct(wire);
    first.session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    wire.push({
      t: 'env',
      room: 'r',
      env: remote('pa', 1, 2, ['title'], 'pa'),
    });
    first.write((d) => ({ ...d, count: 9 }));
    await tick();
    const [pending] = sentEnvs(wire);
    const stored = first.journal.durable();
    expect(stored.gen).toEqual({
      lineage: 'L',
      instance: 'g1',
      index: 0,
      replayBase: 0,
    });
    expect(stored).not.toHaveProperty('registers');
    expect(stored).not.toHaveProperty('maxSeq');
    expect(stored).not.toHaveProperty('admission');
    expect(stored.entries.map((e) => [e.env.version, e.intent])).toEqual([
      [
        pending.version,
        {
          raws: [{ kind: 'set', path: ['count'], next: 9, prev: 0 }],
          bump: false,
        },
      ],
    ]);
    first.session.close();
    await tick();

    const again = scripted();
    const next = await direct(again, { disk: first.disk });
    next.session.connect();
    expect(next.doc()).toEqual({ title: 'init', count: 9 }); // the tail only: no stale registers
    expect(again.sent.map((m) => m.t)).toEqual(['hello']); // nothing before its welcome
    expect(hellos(again)[0].seq).toBeUndefined(); // a snapshot is asked for
    // any snapshot of the tail's generation installs (no sequence knowledge survived), the
    // un-admitted own write stays applied over it
    again.push(snapshot('g1', 1, { registers: [rootReg('fresh')] }));
    await tick();
    expect(next.doc()).toEqual({ title: 'fresh', count: 9 });
    expect(again.sent.map((m) => m.t)).toEqual(['hello', 'env']);
    expect(next.session.unackedEnvs().map((e) => e.version)).toEqual([
      pending.version,
    ]);
    next.session.close();
  });

  it('a replay admitted under the NEW instance is trimmed at the next cut by its version, never resent', async () => {
    const wire = scripted();
    const first = await direct(wire);
    first.session.connect();
    wire.push(snapshot('g0', 1));
    await tick();
    first.write((d) => ({ ...d, count: 1 })); // g0:B#1, pending
    await tick();
    const [b1] = sentEnvs(wire);
    expect(b1.instance).toBe('g0');
    // cut g1: B#1 replays verbatim as g1:B#1; the relay admits it; B goes before its ack is stored
    wire.unprompted(snapshot('g1', 2, { index: 1, policy: 'replay' }));
    await tick();
    expect(sentEnvs(wire).at(-1)).toEqual({ ...b1, instance: 'g1' });
    first.session.close();
    await tick();

    const again = scripted();
    const next = await direct(again, { disk: first.disk });
    next.session.connect();
    const before = sentEnvs(again).length;
    // cut g2: its receipts name B's version 1, whatever generation admitted it
    again.push(
      snapshot('g2', 4, {
        index: 2,
        policy: 'replay',
        receipts: { [b1.origin]: [[1, 1]] },
      }),
    );
    await tick();
    expect(sentEnvs(again).slice(before)).toEqual([]); // never resent: the write is in the room once
    expect(next.session.unackedEnvs()).toEqual([]);
    expect(next.session.conflicts()).toEqual([]);
    next.session.close();
  });

  it('pins `pathKey` as the extent key (the welcome and the client agree on register identity)', () => {
    expect(pathKey(['count'])).toBe('count');
    expect(Object.keys(extentOf([rootReg('x')]))).toEqual(['']);
  });
});

describe('generation: the pure pieces the session and the proof share', () => {
  it('the intent of an envelope is its raw ops without expansion clears, cites, epoch or stamps; it bumped when an epoch rises above the baseline', () => {
    const env: OpEnvelope = {
      proto: OP_PROTO_VERSION,
      instance: 'g1',
      origin: 'o',
      writer: 'w',
      version: 1,
      hlc: h(5),
      policyVersion: 0,
      ops: [
        {
          kind: 'set',
          path: ['b'],
          next: { c: 9 },
          cites: [{ origin: 'x', hlc: h(1) }],
          epoch: 2,
        },
        {
          kind: 'clear',
          path: ['b', 'c'],
          cites: [{ origin: 'y', hlc: h(2) }],
          epoch: 0,
        },
        {
          kind: 'delete',
          path: ['k'],
          prev: 1,
          cites: [],
          epoch: 0,
          st: { origins: ['x'], seen: [[0, 1, 0]] },
        },
      ],
    };
    expect(intentOf(env, () => 2)).toEqual({
      raws: [
        { kind: 'set', path: ['b'], next: { c: 9 } },
        { kind: 'delete', path: ['k'], prev: 1 },
      ],
      bump: false,
    });
    expect(
      intentOf(env, (p) => (p[0] === 'b' && p.length === 1 ? 1 : 0)).bump,
    ).toBe(true);
  });

  it('the welcome fence and the receipt trim', () => {
    const fence = { index: 1, instance: 'g1', seq: 4, maxSeq: 6 };
    expect(welcomeVerdict(fence, { index: 2, instance: 'g2', seq: 1 })).toBe(
      'newer',
    );
    expect(welcomeVerdict(fence, { index: 1, instance: 'g1', seq: 6 })).toBe(
      'same',
    );
    expect(welcomeVerdict(fence, { index: 1, instance: 'g1', seq: 5 })).toBe(
      'older-than-traffic',
    );
    expect(welcomeVerdict(fence, { index: 1, instance: 'g1', seq: 3 })).toBe(
      'stale',
    );
    expect(welcomeVerdict(fence, { index: 0, instance: 'g0', seq: 9 })).toBe(
      'stale',
    );
    const t = (version: number, origin = 'o') => ({
      env: { origin, instance: 'g0', version },
    });
    const { trimmed, keep } = trimByReceipts([t(3), t(1), t(2), t(4)], {
      o: [
        [1, 1],
        [3, 3],
      ],
    });
    expect(trimmed.map((x) => x.env.version)).toEqual([1, 3]);
    expect(keep.map((x) => x.env.version)).toEqual([2, 4]); // the hole below 3 is kept, never lost
    // receipts are per origin for the lineage: a version of the origin is admitted whatever
    // generation took it; another origin's receipt is not
    const later = trimByReceipts([t(2), t(4)], {
      o: [[4, 4]],
      x: [[2, 2]],
    });
    expect(later.trimmed.map((x) => x.env.version)).toEqual([4]);
    expect(later.keep.map((x) => x.env.version)).toEqual([2]);
  });
});

/** A timer seam the spec fires by hand: `run()` fires every pending timer. */
function manualTimers() {
  const due: (() => void)[] = [];
  return {
    schedule: {
      set: (fn: () => void) => due.push(fn),
      clear: () => undefined,
    },
    run: () => {
      for (const fn of due.splice(0)) fn();
    },
  };
}

describe('session: a refusal that leaves the write applied owes a snapshot (order, schema, compacting)', () => {
  it.each(['order', 'schema', 'compacting'] as const)(
    'a %s refusal, then a disconnect before the snapshot welcome: the reconnect still asks for a snapshot and the write is retracted',
    async (reason) => {
      const wire = scripted();
      const timers = manualTimers();
      const { session, doc, write } = await direct(wire, {
        schedule: timers.schedule,
      });
      session.connect();
      wire.push(snapshot('g1', 1));
      await tick();
      write((d) => ({ ...d, title: 'refused' }));
      await tick();
      const [env] = sentEnvs(wire);
      const asked = hellos(wire).length;
      wire.push({
        t: 'drop',
        room: 'r',
        origin: env.origin,
        version: env.version,
        instance: env.instance,
        reason,
        seq: 4,
      });
      expect(hellos(wire).length).toBe(asked + 1); // asked at once
      expect(hellos(wire).at(-1)?.seq).toBeUndefined();
      expect(doc().title).toBe('refused'); // still applied until the snapshot lands
      wire.drop();
      timers.run();
      const last = hellos(wire).at(-1);
      expect(last?.seq).toBeUndefined();
      expect(session.snapshotOwed()).toBe(true);
      wire.push(snapshot('g1', 4));
      await tick();
      expect(doc().title).toBe('init');
      expect(session.snapshotOwed()).toBe(false);
      session.close();
    },
  );
});

describe('session: a write after an eject is never sent and never reported acknowledged', () => {
  it('hasUnacked() turns true for good, whenAcked() rejects with the eject reason, no hook fires after the ending, nothing is sent', async () => {
    const wire = scripted();
    let changed = 0;
    const { session, write } = await direct(wire, {
      hooks: { onChange: () => changed++ },
    });
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    wire.push({ t: 'reject', room: 'r', reason: 'proto' });
    expect(session.status()).toBe('ejected');
    expect(session.hasUnacked()).toBe(false);
    await expect(session.whenAcked()).resolves.toBeUndefined();
    const sent = wire.sent.length;
    const before = changed;
    write((d) => ({ ...d, title: 'after' }));
    expect(wire.sent.length).toBe(sent);
    expect(session.unackedEnvs()).toEqual([]);
    expect(session.hasUnacked()).toBe(true);
    expect(changed).toBe(before);
    await expect(session.whenAcked()).rejects.toThrow('proto');
    write((d) => ({ ...d, title: 'again' }));
    expect(session.hasUnacked()).toBe(true);
    await expect(session.whenAcked()).rejects.toThrow('proto');
  });

  it('a waiter pending at the eject keeps the reason of the end; a later write does not change it', async () => {
    const wire = scripted();
    const { session, write } = await direct(wire);
    session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    write((d) => ({ ...d, count: 1 }));
    await tick();
    const barrier = session.whenAcked();
    wire.push({ t: 'reject', room: 'r', reason: 'proto' });
    await expect(barrier).rejects.toThrow('proto');
    write((d) => ({ ...d, count: 2 }));
    await expect(session.whenAcked()).rejects.toThrow('proto');
  });

  it('agentSeat: acked() is false and whenAcked() rejects after a write made once the seat is ejected', async () => {
    const wire = scripted();
    const a = await seat(wire);
    wire.push(snapshot('g1', 1));
    await tick();
    wire.push({ t: 'reject', room: 'r', reason: 'proto' });
    expect(a.acked()).toBe(true);
    a.setAtPath('title', 'late');
    expect(a.acked()).toBe(false);
    await expect(a.whenAcked()).rejects.toThrow('proto');
    a.close();
  });

  it('a clean close with nothing outstanding stays acknowledged', async () => {
    const wire = scripted();
    const a = await seat(wire);
    wire.push(snapshot('g1', 1));
    await tick();
    a.close();
    expect(a.acked()).toBe(true);
    await expect(a.whenAcked()).resolves.toBeUndefined();
  });
});

describe('session: a restored journal', () => {
  it('the first snapshot of a session announces its generation, even when the restored journal already names it', async () => {
    const wire = scripted();
    const first = await direct(wire);
    first.session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    first.write((d) => ({ ...d, count: 9 }));
    await tick();
    first.session.close();
    await tick();

    const again = scripted();
    const gens: unknown[] = [];
    const next = await direct(again, {
      disk: first.disk,
      hooks: { onGeneration: (g) => gens.push(g) },
    });
    expect(next.journal.state().gen?.instance).toBe('g1');
    next.session.connect();
    expect(gens).toEqual([]);
    again.push(snapshot('g1', 2));
    await tick();
    expect(gens).toEqual([
      { instance: 'g1', index: 0, reason: 'genesis', policy: 'discard' },
    ]);
    again.unprompted(snapshot('g1', 3)); // a later welcome of the same generation stays silent
    await tick();
    expect(gens).toHaveLength(1);
    next.session.close();
  });
});
