import { createWatch } from '@angular/core/primitives/signals';
import {
  createRelay,
  extentOf,
  type ClientMsg,
  type Hlc,
  type RegisterCheckpoint,
  type Relay,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  createStoreContext,
  journalStore,
  opSync,
  store,
  type JournalStore,
  type OpEnvelope,
  type OpLogDriver,
} from '@mmstack/primitives/core';
import { describe, expect, it } from 'vitest';
import { coverOf, meshSession } from './session';
import { openSessionJournal, restoreEngine } from './session-boot';
import { floorAt } from './session-journal';
import { directTransport, type MeshTransportFactory } from './transport';

// A session collects its registers where each write lands, with its own admission evidence, and
// never replays an own write that an installed snapshot shows the relay will not admit.

type Doc = { title: string; v: number };
const initial = (): Doc => ({ title: 'init', v: 0 });

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise<void>((r) => setTimeout(r, 0));
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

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

const plainDisk = (backing: Map<string, unknown>): JournalStore =>
  journalStore({
    get: (k) => backing.get(k),
    update: (k, f) => void backing.set(k, structuredClone(f(backing.get(k)))),
    del: (k) => void backing.delete(k),
  });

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
  const envs = (): OpEnvelope[] =>
    sent.flatMap((m) => (m.t === 'env' ? [m.env] : []));
  const lastHello = () =>
    [...sent].reverse().find((m) => m.t === 'hello') as
      | Extract<ClientMsg, { t: 'hello' }>
      | undefined;
  return {
    factory,
    envs,
    push: (m: ServerMsg) => deliver?.(m),
    rid: () => lastHello()?.rid,
  };
}

async function client(transport: MeshTransportFactory, writer = 'w') {
  const opened = await openSessionJournal({
    store: plainDisk(new Map()),
    key: 'k',
  });
  const journal = opened.journal;
  const doc = store<Doc>(initial(), createStoreContext());
  const sync = opSync(doc as never, {
    writer,
    origin: opened.origin,
    driver: microtaskDriver(),
    emissionFloor: (path) => floorAt(journal.state(), path),
  });
  restoreEngine(sync, journal);
  const seen: ServerMsg['t'][] = [];
  const session = meshSession({
    room: 'r',
    writer,
    transport,
    sync,
    journal,
    policyVersion: 0,
    hooks: {
      onStatus: () => undefined,
      onMessage: (m) => seen.push(m.t),
    },
  });
  const write = async (patch: Partial<Doc>): Promise<void> => {
    doc.set({ ...doc(), ...patch });
    sync.flush();
    await flush();
  };
  const bump = async (patch: Partial<Doc>): Promise<void> => {
    sync.override(() => doc.set({ ...doc(), ...patch }));
    await flush();
  };
  return { session, sync, journal, doc, write, bump, seen };
}

const seedSibling = {
  kind: 'set' as const,
  value: initial(),
  writer: 'seed',
  origin: 'seed',
  hlc: { p: 1, l: 0 },
  epoch: 0,
};
const rootReg: RegisterCheckpoint = {
  path: [],
  siblings: [seedSibling],
  water: {},
};
const regOf = (
  env: OpEnvelope,
  extra: Partial<RegisterCheckpoint> = {},
): RegisterCheckpoint => {
  const op = env.ops[0];
  return {
    path: op.path,
    siblings: [
      {
        kind: 'set',
        value: op.kind === 'set' ? op.next : undefined,
        writer: env.writer,
        origin: env.origin,
        hlc: env.hlc,
        epoch: op.epoch,
      },
    ],
    water: {},
    ...extra,
  };
};

type Snap = {
  seq: number;
  instance?: string;
  index?: number;
  registers?: RegisterCheckpoint[];
  preCutMax?: Record<string, Hlc>;
  ranges?: Record<string, [number, number][]>;
  receipts?: Record<string, [number, number][]>;
  settled?: Record<string, Hlc>;
  rid?: number;
};
const snapshot = (s: Snap): ServerMsg => {
  const index = s.index ?? 0;
  const registers = s.registers ?? [rootReg];
  return {
    t: 'welcome',
    room: 'r',
    seq: s.seq,
    instance: s.instance ?? 'i1',
    lineage: 'L',
    index,
    replayBase: 0,
    empty: false,
    ...(s.rid !== undefined ? { rid: s.rid } : {}),
    schemaVersion: 0,
    peers: [],
    members: [],
    mode: 'snapshot',
    ...(index > 0 ? { seed: registers } : { registers }),
    wm: {},
    reason: index > 0 ? 'compaction' : 'genesis',
    policy: 'replay',
    extent: index > 0 ? extentOf(registers) : {},
    preCutMax: s.preCutMax ?? {},
    firstStamps: s.settled ?? {},
    receipts: s.receipts ?? s.ranges ?? {},
    ranges: s.ranges ?? {},
    settled: s.settled ?? {},
  } as ServerMsg;
};

/** A session on a scripted wire that installed the genesis snapshot. */
async function onScript() {
  const wire = scripted();
  const c = await client(wire.factory);
  c.session.connect();
  wire.push(snapshot({ seq: 5, rid: wire.rid() }));
  await flush();
  return { ...c, wire };
}

describe('an own write a snapshot rules out is not replayed', () => {
  it('a version below its origin maximum in the snapshot is held as a conflict, never replayed', async () => {
    const c = await onScript();
    await c.write({ title: 'a' }); // refused by the relay; the answer is lost
    await c.write({ v: 1 }); // admitted
    const [w1, w2] = c.wire.envs();
    expect(c.doc().title).toBe('a');
    c.wire.push(
      snapshot({
        seq: 9,
        registers: [rootReg, regOf(w2)],
        ranges: { [w2.origin]: [[w2.version, w2.version]] },
        settled: { [w2.origin]: w2.hlc },
      }),
    );
    await flush();
    // held as a conflict: the person can write it again over the current state, or let it go
    expect(c.session.conflicts().map((x) => [x.env.version, x.cause])).toEqual([
      [w1.version, 'uncovered'],
    ]);
    expect(c.session.unstored()).toEqual([]);
    expect(c.doc()).toEqual({ title: 'init', v: 1 });
    expect(c.wire.envs().filter((e) => e.version === w1.version)).toHaveLength(
      1,
    );
    expect(c.session.hasUnacked()).toBe(false);
  });

  it('a stamp at or below its origin preCutMax in a new generation is held as a conflict, never replayed', async () => {
    const c = await onScript();
    await c.write({ title: 'a' }); // refused, the answer lost
    await c.write({ v: 1 }); // admitted, then the room is cut
    const [w1, w2] = c.wire.envs();
    c.wire.push(
      snapshot({
        seq: 10,
        instance: 'i2',
        index: 1,
        registers: [rootReg, regOf(w2)],
        preCutMax: { [w2.origin]: w2.hlc },
        receipts: { [w2.origin]: [[w2.version, w2.version]] },
      }),
    );
    await flush();
    // held as a conflict: the person can write it again over the current state, or let it go
    expect(c.session.conflicts().map((x) => [x.env.version, x.cause])).toEqual([
      [w1.version, 'uncovered'],
    ]);
    expect(c.session.unstored()).toEqual([]);
    expect(c.doc()).toEqual({ title: 'init', v: 1 });
    // nothing is sent into the new generation
    expect(c.wire.envs().filter((e) => e.instance === 'i2')).toEqual([]);
  });

  it('a write the receipts name is acknowledged, not barred, though the evidence alone would rule it out', async () => {
    const c = await onScript();
    await c.write({ title: 'a' });
    await c.write({ v: 1 });
    const [w1, w2] = c.wire.envs();
    c.wire.push(
      snapshot({
        seq: 9,
        registers: [rootReg, regOf(w1), regOf(w2)],
        ranges: { [w1.origin]: [[w1.version, w2.version]] },
        settled: { [w1.origin]: w2.hlc },
      }),
    );
    await flush();
    expect(c.session.unstored()).toEqual([]);
    expect(c.session.acked()).toBe(true);
    expect(c.doc()).toEqual({ title: 'a', v: 1 });
  });
});

describe('the emission floor after a snapshot that no longer holds an own value', () => {
  // the session bumps `v` (epoch 1); a peer supersedes it at that epoch; the relay collects the
  // session's value; the session installs a snapshot without it
  async function bumpedThenSuperseded() {
    const c = await onScript();
    await c.bump({ v: 1 });
    const [mine] = c.wire.envs();
    expect(mine.ops[0].epoch).toBe(1);
    c.wire.push({ t: 'env', room: 'r', env: { ...mine, seq: 6 } });
    await flush();
    const peer: OpEnvelope = {
      ...mine,
      origin: 'z',
      writer: 'z',
      version: 1,
      hlc: { p: mine.hlc.p + 1000, l: 0 },
      ops: [
        {
          kind: 'set',
          path: ['v'],
          next: 2,
          cites: [{ origin: mine.origin, hlc: mine.hlc }],
          epoch: 1,
        },
      ],
    };
    c.wire.push({ t: 'env', room: 'r', env: { ...peer, seq: 7 } });
    await flush();
    expect(floorAt(c.journal.state(), ['v'])).toBe(1);
    return { ...c, mine, peer };
  }

  it('the same generation: the floor stays at the epoch the session emitted', async () => {
    const c = await bumpedThenSuperseded();
    c.wire.push(
      snapshot({
        seq: 8,
        registers: [rootReg, regOf(c.peer, { epoch: 1 })],
        ranges: {
          [c.mine.origin]: [[c.mine.version, c.mine.version]],
          z: [[1, 1]],
        },
        settled: { [c.mine.origin]: c.mine.hlc, z: c.peer.hlc },
      }),
    );
    await flush();
    expect(c.doc().v).toBe(2);
    expect(floorAt(c.journal.state(), ['v'])).toBe(1);
  });

  it('a new generation: the floor is what the snapshot holds of the session (0 here), and a write still stamps the live epoch', async () => {
    const c = await bumpedThenSuperseded();
    c.wire.push(
      snapshot({
        seq: 9,
        instance: 'i2',
        index: 1,
        registers: [rootReg, regOf(c.peer)],
        preCutMax: { [c.mine.origin]: c.mine.hlc, z: c.peer.hlc },
        receipts: { [c.mine.origin]: [[c.mine.version, c.mine.version]] },
      }),
    );
    await flush();
    expect(floorAt(c.journal.state(), ['v'])).toBe(0);
    await c.write({ v: 3 });
    const next = c.wire.envs().at(-1) as OpEnvelope;
    expect(next.instance).toBe('i2');
    expect(next.ops[0].epoch).toBe(1);
  });
});

describe('a session against a relay that collects at the write', () => {
  const holds = (regs: readonly RegisterCheckpoint[], origin: string) =>
    regs.some(
      (r) =>
        r.siblings.some(
          (s) =>
            s.origin === origin && s.kind === 'set' && s.value === 'branch',
        ) || Object.hasOwn(r.water, origin),
    );

  it('a superseded value leaves the fold and the register store of every session, with no settled notice', async () => {
    const relay: Relay = createRelay();
    const a = await client(directTransport(relay, { writer: 'a' }), 'a');
    a.session.connect();
    await flush();
    const b = await client(directTransport(relay, { writer: 'b' }), 'b');
    b.session.connect();
    await flush();
    const c = await client(directTransport(relay, { writer: 'c' }), 'c');
    c.session.connect();
    await flush();
    await a.write({ title: 'branch' });
    const origin = a.sync.origin;
    for (const x of [a, b, c]) {
      expect(x.doc().title).toBe('branch');
      expect(holds(x.sync.snapshot().registers, origin)).toBe(true);
    }
    await b.write({ title: 'main' });
    for (const x of [a, b, c]) {
      expect(x.doc().title).toBe('main');
      expect(holds(x.sync.snapshot().registers, origin), 'fold').toBe(false);
      expect(holds(coverOf(x.session) ?? [], origin), 'cover').toBe(false);
      expect(x.seen).not.toContain('settled');
    }
    for (const x of [a, b, c]) x.session.close();
  });

  it('a newcomer drops the watermark of a late cite, though the extent alone names the cited origin', async () => {
    let atRelay: readonly RegisterCheckpoint[] = [];
    let last: OpEnvelope | undefined;
    const relay: Relay = createRelay({
      policy: { verifyCitations: true },
      onCommit: (_room, env, state) => {
        last = env;
        atRelay = state.checkpoint();
      },
    });
    let isDeaf = false;
    const deafened =
      (open: MeshTransportFactory): MeshTransportFactory =>
      () => {
        const t = open();
        return {
          ...t,
          onMessage: (cb) =>
            t.onMessage((m) => {
              if (!isDeaf) cb(m);
            }),
        };
      };
    const join = async (writer: string) => {
      const direct = directTransport(relay, { writer });
      const x = await client(
        writer === 'c' ? deafened(direct) : direct,
        writer,
      );
      x.session.connect();
      await flush();
      return x;
    };
    // the first one seeds the room, so the root is not a value of `a`
    const b = await join('b');
    const a = await join('a');
    const c = await join('c');
    await a.write({ title: 'branch' });
    const origin = a.sync.origin;
    expect(relay.cut('r', { reason: 'compaction' })).toBe(true);
    await flush();

    // `b` replaces the value of `a`; `c` does not hear of it and replaces it as well
    isDeaf = true;
    await b.write({ title: 'main' });
    expect(holds(atRelay, origin)).toBe(false);
    const newcomer = await join('d');
    await c.write({ title: 'side' });
    expect(last?.origin).toBe(c.sync.origin);
    expect(last?.ops[0].cites.map((x) => x.origin)).toEqual([origin]);

    expect(holds(atRelay, origin), 'relay').toBe(false);
    expect(holds(newcomer.sync.snapshot().registers, origin), 'fold').toBe(
      false,
    );
    expect(holds(coverOf(newcomer.session) ?? [], origin), 'cover').toBe(false);
    for (const x of [a, b, c, newcomer]) x.session.close();
  });
});
