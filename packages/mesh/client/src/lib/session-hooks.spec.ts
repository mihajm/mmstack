import { createWatch } from '@angular/core/primitives/signals';
import type {
  ClientMsg,
  Hlc,
  OpPolicy,
  RegisterCheckpoint,
  SeqEnvelope,
  ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  createJournal,
  createStoreContext,
  OP_PROTO_VERSION,
  opSync,
  store,
  storeJournalPort,
  type JournalEntry,
  type JournalStore,
  type OpEnvelope,
  type OpLogDriver,
} from '@mmstack/primitives/core';
import { describe, expect, it } from 'vitest';
import {
  meshSession,
  type Intent,
  type MeshSessionHooks,
  type MeshSessionOptions,
} from './session';
import { floorAt, restoreInput, type JournalRecord } from './session-journal';
import {
  SESSION_JOURNAL_OPTIONS,
  sessionJournal,
} from './session-journal-handle';
import type { MeshTransportFactory } from './transport';

type Doc = { title: string; count: number };
const initial = (): Doc => ({ title: 'init', count: 0 });
const h = (p: number, l = 0): Hlc => ({ p, l });
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

const lastBatch = (value: unknown): readonly JournalRecord[] => {
  const batches = (value as { batches: { records?: JournalRecord[] }[] })
    .batches;
  return batches[batches.length - 1].records ?? [];
};
type Gate = {
  records: readonly JournalRecord[];
  go: () => void;
  fail: (e: Error) => void;
  refuse: () => void;
};
function storage(map: Map<string, JournalEntry> = new Map()) {
  let auto = true;
  const held: Gate[] = [];
  const stored: (readonly JournalRecord[])[] = [];
  const st: JournalStore = {
    get: (k) => structuredClone(map.get(k)),
    claim: (k, value, rank) =>
      new Promise<boolean>((resolve, reject) => {
        const log = k.endsWith(':log');
        const go = () => {
          const cur = map.get(k);
          if (cur && cur.rank >= rank) return resolve(false);
          map.set(k, structuredClone({ value, rank }));
          if (log) stored.push(lastBatch(value));
          resolve(true);
        };
        if (!log || auto) go();
        else
          held.push({
            records: lastBatch(value),
            go,
            fail: reject,
            refuse: () => resolve(false),
          });
      }),
  };
  return {
    map,
    port: () => storeJournalPort(st, 'k'),
    stored,
    held,
    hold: () => (auto = false),
    flow: () => {
      auto = true;
      for (const g of held.splice(0)) g.go();
    },
    landNext: () => held.shift()?.go(),
    records: () => stored.flat(),
  };
}
type Storage = ReturnType<typeof storage>;

function scripted() {
  const sent: ClientMsg[] = [];
  let deliver: ((m: ServerMsg) => void) | undefined;
  let close: ((code: number, reason: string) => void) | undefined;
  let opened = 0;
  let closedCount = 0;
  let listeners = 0;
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
        listeners++;
        return () => {
          if (cbs.delete(cb)) listeners--;
        };
      },
      onClose: (cb) => {
        close = cb;
        return () => undefined;
      },
      close: () => {
        closedCount++;
      },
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
    closed: () => closedCount,
    listeners: () => listeners,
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
const hellos = (wire: Wire) => wire.sent.filter((m) => m.t === 'hello');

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
  o: { empty?: boolean; receipts?: Record<string, [number, number][]> } = {},
): ServerMsg =>
  ({
    t: 'welcome',
    room: 'r',
    seq,
    instance,
    lineage: 'L',
    index: 0,
    schemaVersion: 0,
    peers: [],
    members: [],
    replayBase: 0,
    empty: o.empty ?? false,
    mode: 'snapshot',
    registers: o.empty ? [] : [rootReg('init')],
    wm: {},
    reason: 'genesis',
    policy: 'discard',
    extent: {},
    preCutMax: {},
    firstStamps: {},
    receipts: o.receipts ?? {},
    ranges: {},
    settled: {},
  }) as ServerMsg;
const echo = (env: OpEnvelope, seq: number): ServerMsg => ({
  t: 'env',
  room: 'r',
  env: { ...env, seq } as SeqEnvelope,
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

function manualClock() {
  let id = 0;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  return {
    schedule: {
      set: (fn: () => void, ms: number) => {
        timers.set(++id, { fn, ms });
        return id;
      },
      clear: (handle: unknown) => {
        timers.delete(handle as number);
      },
    },
    timers,
    fireAll: () => {
      for (const [k, t] of [...timers]) {
        timers.delete(k);
        t.fn();
      }
    },
  };
}

let origins = 0;
async function boot(
  wire: Wire,
  extra: {
    disk?: Storage;
    schedule?: MeshSessionOptions<Doc>['schedule'];
    hooks?: Partial<MeshSessionHooks>;
    reauthor?: (intent: Intent) => void;
    reauthorEmits?: boolean;
    policy?: OpPolicy;
  } = {},
) {
  const disk = extra.disk ?? storage();
  const j = createJournal(disk.port(), SESSION_JOURNAL_OPTIONS);
  await j.load();
  const journal = sessionJournal(j);
  let origin = journal.state().origin;
  if (!origin) {
    origin = `c${++origins}`;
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
  const statuses: string[] = [];
  const session = meshSession({
    room: 'r',
    writer: 'w',
    transport: wire.factory,
    sync,
    journal,
    policyVersion: 0,
    policy: extra.policy,
    schedule: extra.schedule,
    ...(reauthor
      ? {
          reauthor: (intent: Intent) => {
            reauthor(intent);
            if (extra.reauthorEmits !== false)
              sync.emitOps(intent.raws, { bump: intent.bump });
          },
        }
      : {}),
    hooks: {
      ...extra.hooks,
      onStatus: (s, why) => {
        statuses.push(why ? `${s}:${why}` : s);
        extra.hooks?.onStatus?.(s, why);
      },
    },
  });
  const write = (fn: (d: Doc) => Doc): void => {
    doc.set(fn(doc()));
    sync.flush();
  };
  return { doc, sync, session, write, journal, disk, statuses };
}

function watch(p: Promise<void>) {
  const w: { state: string; reason?: string } = { state: 'pending' };
  p.then(
    () => (w.state = 'resolved'),
    (e: unknown) => {
      w.state = 'rejected';
      w.reason = e instanceof Error ? e.message : String(e);
    },
  );
  return w;
}

async function live(
  extra: Parameters<typeof boot>[1] = {},
  wire: Wire = scripted(),
) {
  const c = await boot(wire, extra);
  c.session.connect();
  wire.push(snapshot('g1', 1));
  await tick();
  return { ...c, wire };
}

const messages = (errors: unknown[]) =>
  errors.map((e) => (e instanceof Error ? e.message : String(e)));
const once = (): (() => void) => {
  let armed = true;
  return () => {
    if (!armed) return;
    armed = false;
    throw new Error('shell');
  };
};
type Listener = (e: unknown) => void;
const proc = (
  globalThis as unknown as {
    process: {
      on(event: string, cb: Listener): void;
      off(event: string, cb: Listener): void;
    };
  }
).process;
function unhandled() {
  const seen: unknown[] = [];
  const on = (e: unknown) => seen.push(e);
  proc.on('unhandledRejection', on);
  return { seen, stop: () => proc.off('unhandledRejection', on) };
}

describe('meshSession: a hook that throws breaks nothing', () => {
  it('onTerminal throws at close(): the waiter settles, the transport closes, the status reads closed, no listener or timer is left', async () => {
    const clock = manualClock();
    const errors: unknown[] = [];
    const c = await live({
      schedule: clock.schedule,
      hooks: { onTerminal: once(), onCallbackError: (e) => errors.push(e) },
    });
    c.disk.hold();
    c.write((d) => ({ ...d, title: 'a' }));
    await tick();
    const w = watch(c.session.whenAcked());
    let threw = false;
    try {
      c.session.close();
    } catch {
      threw = true;
    }
    await tick();
    expect({
      threw,
      waiter: w.state,
      transportClosed: c.wire.closed(),
      listeners: c.wire.listeners(),
      timers: clock.timers.size,
      status: c.session.status(),
      lastStatus: c.statuses.at(-1),
      errors: messages(errors),
    }).toEqual({
      threw: false,
      waiter: 'rejected',
      transportClosed: 1,
      listeners: 0,
      timers: 0,
      status: 'closed',
      lastStatus: 'closed',
      errors: ['shell'],
    });
  });

  it('onPeers throws at the first welcome: the session goes live', async () => {
    const clock = manualClock();
    const errors: unknown[] = [];
    const wire = scripted();
    const c = await boot(wire, {
      schedule: clock.schedule,
      hooks: { onPeers: once(), onCallbackError: (e) => errors.push(e) },
    });
    c.session.connect();
    let threw = false;
    try {
      wire.push(snapshot('g1', 1));
    } catch {
      threw = true;
    }
    await tick();
    expect({
      threw,
      status: c.session.status(),
      hellos: hellos(wire).length,
      errors: messages(errors),
    }).toEqual({ threw: false, status: 'live', hellos: 1, errors: ['shell'] });
    c.session.close();
  });

  it('onChange throws while the first welcome installs: the session goes live, a later write is sent, nothing is left unhandled', async () => {
    const errors: unknown[] = [];
    const wire = scripted();
    let throwing: () => void = () => undefined;
    const c = await boot(wire, {
      hooks: {
        onChange: () => throwing(),
        onCallbackError: (e) => errors.push(e),
      },
    });
    c.session.connect();
    const rejections = unhandled();
    throwing = once();
    let threw = false;
    try {
      wire.push(snapshot('g1', 1));
    } catch {
      threw = true;
    }
    await tick();
    c.write((d) => ({ ...d, title: 'after' }));
    await tick();
    await tick();
    await new Promise<void>((r) => setTimeout(r, 20));
    rejections.stop();
    expect({
      threw,
      status: c.session.status(),
      sent: sentEnvs(wire).length,
      unhandled: rejections.seen.length,
      errors: messages(errors),
    }).toEqual({
      threw: false,
      status: 'live',
      sent: 1,
      unhandled: 0,
      errors: ['shell'],
    });
    c.session.close();
  });

  it('onMessage throws on the eject that ends the session: the error is reported and the session ends ejected', async () => {
    const errors: unknown[] = [];
    const c = await live({
      hooks: {
        onMessage: (m) => {
          if (m.t === 'eject') throw new Error('shell');
        },
        onCallbackError: (e) => errors.push(e),
      },
    });
    let threw = false;
    try {
      c.wire.push({
        t: 'eject',
        room: 'r',
        writer: 'w',
        reason: 'kicked',
      } as ServerMsg);
    } catch {
      threw = true;
    }
    await tick();
    expect({
      threw,
      status: c.session.status(),
      errors: messages(errors),
    }).toEqual({ threw: false, status: 'ejected', errors: ['shell'] });
    c.session.close();
  });

  it('a reporter that throws changes nothing', async () => {
    const wire = scripted();
    const c = await boot(wire, {
      hooks: {
        onPeers: once(),
        onCallbackError: () => {
          throw new Error('reporter');
        },
      },
    });
    c.session.connect();
    wire.push(snapshot('g1', 1));
    await tick();
    expect(c.session.status()).toBe('live');
    c.session.close();
  });
});

const shape = (records: readonly JournalRecord[]) =>
  records.map((r) =>
    r.k === 'write'
      ? `write ${JSON.stringify(r.env.ops.map((o) => (o.kind === 'set' ? o.next : null)))}`
      : r.k,
  );

describe('meshSession: recordTogether', () => {
  it('fn writes through the store without a flush, then throws: the error reaches the caller, and the write is recorded and sent once', async () => {
    const c = await live();
    expect(() =>
      c.session.recordTogether(() => {
        c.doc.set({ ...c.doc(), title: 'deferred' });
        throw new Error('boom');
      }),
    ).toThrow('boom');
    await tick();
    await tick();
    expect({
      sent: sentEnvs(c.wire).length,
      recordedWrites: c.disk.records().filter((r) => r.k === 'write').length,
      unacked: c.session.hasUnacked(),
    }).toEqual({ sent: 1, recordedWrites: 1, unacked: true });
    c.session.close();
  });

  it('a flush that throws on the way out of a throwing fn does not hide the error of fn', async () => {
    const c = await live();
    const flush = c.sync.flush;
    c.sync.flush = () => {
      throw new Error('flush');
    };
    try {
      expect(() =>
        c.session.recordTogether(() => {
          throw new Error('boom');
        }),
      ).toThrow('boom');
    } finally {
      c.sync.flush = flush;
    }
    c.session.close();
  });

  it('reauthor() inside recordTogether answers false: the group fn made is stored as one group, in the order made, and the conflict is still listed', async () => {
    const c = await live({ reauthor: () => undefined });
    c.write((d) => ({ ...d, title: 'x' }));
    await tick();
    const [x] = sentEnvs(c.wire);
    c.wire.push(drop(x, 'citation', 2));
    await tick();
    expect(c.session.conflicts()).toHaveLength(1);
    const before = c.disk.stored.length;
    let answer: boolean | undefined;
    c.session.recordTogether(() => {
      c.write((d) => ({ ...d, count: 1 }));
      answer = c.session.conflicts()[0].reauthor();
      c.write((d) => ({ ...d, count: 2 }));
    });
    await tick();
    await tick();
    const sentOrder = sentEnvs(c.wire).map((e) => e.version);
    expect({
      answer,
      groups: c.disk.stored.slice(before).map(shape),
      sentOrder: [...sentOrder].sort((p, q) => p - q),
      conflicts: c.session.conflicts().map((k) => k.cause),
    }).toEqual({
      answer: false,
      groups: [['write [1]', 'write [2]']],
      sentOrder,
      conflicts: ['citation'],
    });
    c.session.close();
  });
});

const detail = (records: readonly JournalRecord[]) =>
  records.map((r) =>
    r.k === 'write'
      ? `write v${r.env.version} ${JSON.stringify(r.env.ops.map((o) => (o.kind === 'set' ? o.next : null)))}`
      : r.k === 'answered'
        ? `answered v${r.version} ${r.how} -> ${String(r.replacement)}`
        : r.k === 'reported'
          ? `reported v${r.version}`
          : r.k,
  );

describe('meshSession: answering inside recordTogether', () => {
  for (const verb of ['discard', 'dismiss'] as const)
    it(`${verb}() inside recordTogether: the answer is stored and the writes fn made stay together, in the order made`, async () => {
      const c = await live({ reauthor: () => undefined });
      c.write((d) => ({ ...d, title: 'x' }));
      await tick();
      const [x] = sentEnvs(c.wire);
      c.wire.push(drop(x, verb === 'discard' ? 'citation' : 'order', 2));
      await tick();
      const before = c.disk.stored.length;
      c.session.recordTogether(() => {
        c.write((d) => ({ ...d, count: 1 }));
        if (verb === 'discard') c.session.conflicts()[0].discard();
        else c.session.unstored()[0].dismiss();
        c.write((d) => ({ ...d, count: 2 }));
      });
      await tick();
      await tick();
      expect({
        stored: c.disk.stored.slice(before).map(detail),
        sent: sentEnvs(c.wire).map((e) => e.version),
        conflicts: c.session.conflicts().length,
        unstored: c.session.unstored().length,
      }).toEqual({
        stored: [
          [
            verb === 'discard' ? 'answered v1 discard -> null' : 'reported v1',
            'write v2 [1]',
            'write v3 [2]',
          ],
        ],
        sent: [1, 2, 3],
        conflicts: 0,
        unstored: 0,
      });
      c.session.close();
    });
});

describe('meshSession: a write made from a hook while a snapshot installs', () => {
  it('a documented limit: a write onChange makes during the install of a reconnect snapshot is recorded, sent and acknowledged, and missing from the document', async () => {
    let armed = false;
    let write: ((fn: (d: Doc) => Doc) => void) | undefined;
    const c = await live({
      hooks: {
        onChange: () => {
          if (!armed || !write) return;
          armed = false;
          write((d) => ({ ...d, title: 'inside' }));
        },
      },
    });
    write = c.write;
    c.wire.drop();
    await new Promise<void>((r) => setTimeout(r, 700));
    expect(c.wire.opened()).toBe(2);
    armed = true;
    c.wire.push(snapshot('g1', 3));
    await tick();
    await tick();
    const sent = sentEnvs(c.wire);
    const before = c.doc().title;
    c.wire.push(echo(sent[0], 4));
    await tick();
    await tick();
    expect({
      armedLeft: armed,
      sent: sent.map((e) =>
        e.ops.map((o) => (o.kind === 'set' ? o.next : null)),
      ),
      titleAfterInstall: before,
      acked: c.session.acked(),
      titleAfterEcho: c.doc().title,
    }).toEqual({
      armedLeft: false,
      sent: [['inside']],
      titleAfterInstall: 'init',
      acked: true,
      titleAfterEcho: 'init',
    });
    c.session.close();
  }, 10_000);
});

describe('meshSession: acknowledgement against what is stored', () => {
  it('a write the relay refused `order` is listed as not stored and does not hold acked() false', async () => {
    const c = await live();
    c.write((d) => ({ ...d, title: 'a' }));
    await tick();
    const [a] = sentEnvs(c.wire);
    c.wire.push(drop(a, 'order', 2));
    await tick();
    const w = watch(c.session.whenAcked());
    await tick();
    expect({
      unstored: c.session.unstored().map((u) => u.reason),
      acked: c.session.acked(),
      unacked: c.session.hasUnacked(),
      waiter: w.state,
    }).toEqual({
      unstored: ['order'],
      acked: true,
      unacked: false,
      waiter: 'resolved',
    });
    c.session.close();
  });
});

describe('meshSession: a clear and an ending', () => {
  it('close() during a clear: the clear rejects `closed`, and a waiter asked after it rejects `closed`, the first ending', async () => {
    const c = await live();
    c.disk.hold();
    const cl = watch(c.session.clear());
    c.session.close();
    await tick();
    const w = watch(c.session.whenAcked());
    c.disk.flow();
    await tick();
    expect({ clear: cl, waiter: w, statuses: c.statuses }).toEqual({
      clear: { state: 'rejected', reason: 'closed' },
      waiter: { state: 'rejected', reason: 'closed' },
      statuses: ['live', 'closed'],
    });
  });

  it('an eject during a clear ends the session ejected when nothing closes the journal at the ending', async () => {
    const terminals: string[] = [];
    const c = await live({
      hooks: { onTerminal: (s, why) => terminals.push(`${s}:${String(why)}`) },
    });
    c.disk.hold();
    const cl = watch(c.session.clear());
    c.wire.push({
      t: 'eject',
      room: 'r',
      writer: 'w',
      reason: 'kicked',
    } as ServerMsg);
    await tick();
    c.disk.flow();
    await tick();
    expect({
      clear: cl,
      terminals,
      statuses: c.statuses,
      status: c.session.status(),
    }).toEqual({
      clear: { state: 'resolved' },
      terminals: ['ejected:kicked'],
      statuses: ['live', 'ejected:kicked'],
      status: 'ejected',
    });
  });
});

describe('meshSession: timers', () => {
  it('no timer is left once the session has closed or been ejected', async () => {
    for (const how of ['close', 'eject'] as const) {
      const clock = manualClock();
      const wire = scripted();
      const c = await boot(wire, { schedule: clock.schedule });
      c.session.connect();
      expect(clock.timers.size).toBe(1);
      if (how === 'close') c.session.close();
      else
        wire.push({
          t: 'eject',
          room: 'r',
          writer: 'w',
          reason: 'x',
        } as ServerMsg);
      expect(clock.timers.size).toBe(0);
      c.session.close();
    }
  });

  it('hello timeouts double up to the cap, reconnect delays grow, and an answered hello restarts both', async () => {
    const clock = manualClock();
    const wire = scripted();
    const c = await boot(wire, {
      schedule: clock.schedule,
    });
    const ms: number[] = [];
    const fire = () => {
      const [k, t] = [...clock.timers][0];
      ms.push(Math.floor(t.ms));
      clock.timers.delete(k);
      t.fn();
    };
    c.session.connect();
    for (let i = 0; i < 8; i++) fire();
    expect(ms.map((x) => x - (x % 100))).toEqual([
      15000, 500, 30000, 1000, 60000, 2000, 120000, 4000,
    ]);
    wire.push(snapshot('g1', 1));
    await tick();
    wire.drop();
    fire();
    fire();
    expect(ms.slice(8).map((x) => x - (x % 100))).toEqual([500, 15000]);
    c.session.close();
  });
});

const HOOKS = [
  'onOrigin',
  'onMembers',
  'onPeers',
  'onSynced',
  'onStatus',
  'onChange',
  'onConflicts',
  'onRemote',
  'onResync',
  'onGeneration',
  'onMessage',
  'onDisconnect',
] as const;
const other = (version: number, seq: number, next: string): ServerMsg => ({
  t: 'env',
  room: 'r',
  env: {
    proto: OP_PROTO_VERSION,
    instance: 'g1',
    origin: 'zz',
    writer: 'zz',
    version,
    hlc: h(seq * 10),
    policyVersion: 0,
    ops: [{ kind: 'set', path: ['title'], next, cites: [], epoch: 0 }],
    seq,
  } as SeqEnvelope,
});

async function sweep(
  hook: (typeof HOOKS)[number],
  act: 'close' | 'clear' | 'write',
) {
  const clock = manualClock();
  const wire = scripted();
  const disk = storage();
  const faults: string[] = [];
  let fired = false;
  let after: number | undefined;
  let c: Awaited<ReturnType<typeof boot>> | undefined;
  const base = wire.factory;
  const factory: MeshTransportFactory = () => {
    const t = base();
    return {
      ...t,
      send: (m) => {
        if (after !== undefined) faults.push(`sent ${m.t} after ${act}`);
        if (m.t === 'env') {
          const stored = disk
            .records()
            .some(
              (r) =>
                (r.k === 'write' || r.k === 'seed') &&
                r.env.version === m.env.version,
            );
          if (!stored) faults.push(`v${m.env.version} sent before stored`);
        }
        t.send(m);
      },
    };
  };
  const cb = () => {
    if (fired || !c) return;
    fired = true;
    if (act === 'close') {
      c.session.close();
      after = wire.sent.length;
    } else if (act === 'clear') {
      void c.session.clear().catch(() => undefined);
      after = wire.sent.length;
    } else c.write((d) => ({ ...d, count: d.count + 100 }));
  };
  c = await boot({ ...wire, factory } as Wire, {
    disk,
    schedule: clock.schedule,
    hooks: { [hook]: cb },
  });
  const w = watch(c.session.whenAcked());
  const run = async (f: () => void) => {
    try {
      f();
    } catch (e) {
      faults.push(`threw ${String(e)}`);
    }
    await tick();
  };
  await run(() => c?.session.connect());
  await run(() => wire.push(snapshot('g1', 1)));
  await run(() => c?.write((d) => ({ ...d, title: 'a' })));
  const [a] = sentEnvs(wire);
  if (a) await run(() => wire.push(echo(a, 2)));
  await run(() => wire.push(other(1, 3, 'z')));
  await run(() => c?.write((d) => ({ ...d, count: 1 })));
  const b = sentEnvs(wire).at(-1);
  if (b && b !== a) await run(() => wire.push(drop(b, 'citation', 4)));
  await run(() => wire.drop());
  await run(() => clock.fireAll());
  await run(() => wire.push(snapshot('g1', 4)));
  await tick();
  if (act !== 'write') {
    if (clock.timers.size) faults.push(`${clock.timers.size} timers left`);
    if (w.state === 'pending') faults.push('waiter pending');
    if (act === 'close' && wire.listeners()) faults.push('listener left');
  }
  c.session.close();
  return { fired, faults };
}

// checks: no frame is sent after a close or a clear, no envelope is sent before its record is
// stored, no call into the session throws; after a close or a clear no timer is left and no waiter
// is pending, and after a close no listener is left
describe('meshSession: a hook that calls back in', () => {
  for (const act of ['close', 'clear', 'write'] as const)
    for (const hook of HOOKS)
      it(`${hook} calls ${act}: the session stays within its rules`, async () => {
        const r = await sweep(hook, act);
        expect(r).toEqual({ fired: r.fired, faults: [] });
      }, 10_000);
});

describe('meshSession: a seed across a crash', () => {
  for (const admitted of [true, false])
    it(`an offline write carried by a seed, a crash before its echo, the relay ${admitted ? 'admitted' : 'lost'} the seed: nothing is lost or sent twice`, async () => {
      const disk = storage();
      const w1 = scripted();
      const a = await boot(w1, { disk });
      a.write((d) => ({ ...d, title: 'offline' }));
      await tick();
      a.session.connect();
      w1.push(snapshot('g1', 0, { empty: true }));
      await tick();
      await tick();
      const first = sentEnvs(w1);
      expect(first.map((e) => !!e.seed)).toEqual([true]);
      const seed = first[0];
      const w2 = scripted();
      const b = await boot(w2, { disk });
      b.session.connect();
      if (admitted)
        w2.push(
          snapshot('g1', 1, {
            receipts: { [seed.origin]: [[seed.version, seed.version]] },
          }),
        );
      else w2.push(snapshot('g1', 0, { empty: true }));
      await tick();
      await tick();
      const again = sentEnvs(w2);
      if (!admitted && again[0]) w2.push(echo(again[0], 1));
      await tick();
      const w = watch(b.session.whenAcked());
      await tick();
      expect({
        resent: again.map((e) => `${e.seed ? 'seed' : 'write'}:v${e.version}`),
        waiter: w.state,
        unstored: b.session.unstored().length,
        conflicts: b.session.conflicts().length,
      }).toEqual({
        resent: admitted ? [] : [`seed:v${seed.version}`],
        waiter: 'resolved',
        unstored: 0,
        conflicts: 0,
      });
      a.session.close();
      b.session.close();
    });
});

describe('meshSession: a refusal before its verdict is stored, across a reconnect', () => {
  it('not shown before it is stored, not sent again, then listed, and the barrier rejects', async () => {
    const clock = manualClock();
    const c = await live({ schedule: clock.schedule });
    c.write((d) => ({ ...d, title: 'w' }));
    await tick();
    const [w] = sentEnvs(c.wire);
    c.disk.hold();
    c.wire.push(drop(w, 'citation', 2));
    await tick();
    const shownEarly = c.session.conflicts().length;
    const barrier = watch(c.session.whenAcked());
    c.wire.drop();
    clock.fireAll();
    c.wire.push(snapshot('g1', 2));
    await tick();
    const resent = sentEnvs(c.wire).filter(
      (e) => e.version === w.version,
    ).length;
    const waiterBefore = barrier.state;
    c.disk.flow();
    await tick();
    await tick();
    expect({
      shownEarly,
      resent,
      waiterBefore,
      listed: c.session.conflicts().map((x) => x.cause),
      barrier,
    }).toEqual({
      shownEarly: 0,
      resent: 1,
      waiterBefore: 'pending',
      listed: ['citation'],
      barrier: { state: 'rejected', reason: 'conflict: citation' },
    });
    c.session.close();
  });
});

describe('meshSession: an application write not yet flushed when reauthor() is called', () => {
  const held = async (extra: Parameters<typeof boot>[1] = {}) => {
    const c = await live({ reauthor: () => undefined, ...extra });
    c.write((d) => ({ ...d, title: 'x' }));
    await tick();
    const [x] = sentEnvs(c.wire);
    c.wire.push(drop(x, 'citation', 2));
    await tick();
    expect(c.session.conflicts()).toHaveLength(1);
    return { ...c, before: c.disk.stored.length };
  };

  it('the application write is recorded on its own before the answer, and the answer names the re-authored write', async () => {
    const c = await held();
    c.doc.set({ ...c.doc(), count: 5 });
    const answer = c.session.conflicts()[0].reauthor();
    await tick();
    await tick();
    const sent = sentEnvs(c.wire).map((e) => e.version);
    expect({
      answer,
      stored: c.disk.stored.slice(c.before).map(detail),
      sent,
      conflicts: c.session.conflicts().length,
    }).toEqual({
      answer: true,
      stored: [['write v2 [5]', 'answered v1 reauthor -> 3', 'write v3 ["x"]']],
      sent: [1, 2, 3],
      conflicts: 0,
    });
    c.session.close();
  });

  it('a re-author that emits nothing: reauthor() answers false, the application write is recorded and sent as any write, no answer is stored, the conflict stays listed', async () => {
    const c = await held({ reauthorEmits: false });
    c.doc.set({ ...c.doc(), count: 5 });
    const answer = c.session.conflicts()[0].reauthor();
    await tick();
    await tick();
    expect({
      answer,
      stored: c.disk.stored.slice(c.before).map(detail),
      sent: sentEnvs(c.wire).map((e) => e.version),
      conflicts: c.session.conflicts().map((k) => k.cause),
    }).toEqual({
      answer: false,
      stored: [['write v2 [5]']],
      sent: [1, 2],
      conflicts: ['citation'],
    });
    c.session.close();
  });

  it('an application write the emit-side policy refuses: the session ends ejected as for any refused write, and reauthor() answers false with nothing of the answer stored', async () => {
    const c = await held({
      policy: { canWrite: (_ctx, path) => path[0] !== 'count' },
    });
    c.doc.set({ ...c.doc(), count: 5 });
    const answer = c.session.conflicts()[0].reauthor();
    await tick();
    await tick();
    expect({
      answer,
      status: c.session.status(),
      stored: c.disk.stored.slice(c.before).map(detail),
      sent: sentEnvs(c.wire).map((e) => e.version),
    }).toEqual({
      answer: false,
      status: 'ejected',
      stored: [],
      sent: [1],
    });
    c.session.close();
  });
});
