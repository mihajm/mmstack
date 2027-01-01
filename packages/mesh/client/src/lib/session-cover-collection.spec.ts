import {
  createRegisterStore,
  createRelay,
  MESH_PROTO_VERSION,
  type Dot,
  type Hlc,
  type RegisterStore,
  type RelayConnection,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  createConvergingApply,
  OP_PROTO_VERSION,
  type ConvergingApply,
  type DotFrontier,
  type OpEnvelope,
  type StoreOp,
} from '@mmstack/primitives/core';
import { describe, expect, it } from 'vitest';
import {
  admissionOf,
  admitLocal,
  collectionBound,
  coverContext,
  receiptsHold,
  ruledOut,
  uncoveredCites,
  type ClientAdmission,
  type InstalledGeneration,
} from './generation';

// The replay pre-check reads a register store the client collects where each write lands. Over a
// random run through the real relay (citation gate on, compaction cuts, clients that lag, writes
// held back before they are sent), every honest pending write gets the same answer from the
// collected store as from one that never collects: the same uncovered cites, at every install and
// at random points between.

type Key = string | number;
const PATHS: readonly (readonly Key[])[] = [['a'], ['b'], ['c'], ['a', 'x']];

const rng = (seed: number) => {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
};

type Client = {
  readonly origin: string;
  readonly conn: RelayConnection;
  readonly inbox: ServerMsg[];
  rid: number;
  instance: string | undefined;
  gen: Pick<InstalledGeneration, 'extent' | 'preCutMax'>;
  admission: ClientAdmission;
  fold: ConvergingApply;
  never: RegisterStore;
  col: RegisterStore;
  /** own writes neither acknowledged nor judged, oldest first */
  pending: OpEnvelope[];
  /** of those, the versions handed to the relay in the installed generation */
  sentIn: Set<number>;
  marks: DotFrontier[];
  version: number;
};

type Reach = {
  installs: number;
  compared: number;
  uncovered: number;
  collected: number;
  barred: number;
  cuts: number;
  refused: number;
  forged: number;
};

/**
 * `forged`: also probe cites no honest writer makes. `'overcollected'` probes them against a store
 * that collects one stamp above what the evidence bounds (teeth: the comparison must see it).
 */
function run(
  seed: number,
  steps: number,
  forged?: 'collected' | 'overcollected',
) {
  const r = rng(seed * 104729 + 7);
  const relay = createRelay({ policy: { verifyCitations: true } as never });
  let clock = 0;
  const differences: string[] = [];
  const reach: Reach = {
    installs: 0,
    compared: 0,
    uncovered: 0,
    collected: 0,
    barred: 0,
    cuts: 0,
    refused: 0,
    forged: 0,
  };
  const fail = (what: string) => {
    if (differences.length < 3) differences.push(`seed ${seed}: ${what}`);
  };

  const boundOf = (x: Client): Record<string, Hlc> =>
    collectionBound(x.gen.preCutMax, x.admission);
  const collect = (x: Client, paths?: readonly (readonly Key[])[]) => {
    const before = JSON.stringify(x.col.checkpoint());
    x.col.settle(boundOf(x), paths);
    if (JSON.stringify(x.col.checkpoint()) !== before) reach.collected++;
  };
  const compare = (x: Client, env: OpEnvelope): boolean => {
    const ctx = coverContext(x.gen, x.admission);
    const a = JSON.stringify(uncoveredCites(x.never, ctx, env));
    const b = JSON.stringify(uncoveredCites(x.col, ctx, env));
    reach.compared++;
    if (a !== b)
      fail(`${x.origin}@${env.version}: uncollected ${a}, collected ${b}`);
    return a !== '[]';
  };
  const ingest = (x: Client, env: OpEnvelope) => {
    x.never.ingest(env);
    x.col.ingest(env);
    collect(
      x,
      env.ops.map((op) => op.path),
    );
  };
  const hello = (x: Client) =>
    x.conn.receive({
      t: 'hello',
      room: 'r',
      origin: x.origin,
      proto: MESH_PROTO_VERSION,
      policyVersion: 0,
      rid: ++x.rid,
    });
  const send = (x: Client, env: OpEnvelope) => {
    if (x.instance === undefined) return;
    x.sentIn.add(env.version);
    x.conn.receive({
      t: 'env',
      room: 'r',
      env: { ...env, instance: x.instance },
    });
  };

  const install = (x: Client, msg: Extract<ServerMsg, { t: 'welcome' }>) => {
    if (msg.mode !== 'snapshot') return;
    reach.installs++;
    const registers = msg.seed ?? msg.registers;
    const newer = x.instance !== msg.instance;
    x.instance = msg.instance;
    x.gen = { extent: msg.extent, preCutMax: msg.preCutMax };
    x.admission = admissionOf(msg);
    const evidence = admissionOf(msg);
    x.fold = createConvergingApply();
    x.fold.load(registers);
    x.marks = [];
    x.never = createRegisterStore();
    x.never.load(registers);
    x.col = createRegisterStore();
    x.col.load(registers);
    collect(x);
    const keep: OpEnvelope[] = [];
    for (const env of x.pending) {
      if (receiptsHold(msg.receipts, x.origin, env.version)) continue;
      if (ruledOut(msg.preCutMax, evidence, env)) {
        reach.barred++;
        continue;
      }
      // the pre-check gates a write handed into a newer generation
      if (newer || !x.sentIn.has(env.version)) {
        if (compare(x, env)) {
          reach.uncovered++;
          continue;
        }
      }
      admitLocal(x.admission, env, x.gen.preCutMax);
      ingest(x, env);
      x.fold.ingest(env, { local: true });
      keep.push(env);
    }
    x.pending = keep;
    if (newer) x.sentIn = new Set();
  };

  const handle = (x: Client, msg: ServerMsg) => {
    switch (msg.t) {
      case 'welcome':
        if (msg.mode === 'snapshot') install(x, msg);
        return;
      case 'env': {
        const env = msg.env;
        if (env.instance !== x.instance) return;
        if (env.origin === x.origin) {
          x.pending = x.pending.filter((e) => e.version !== env.version);
          return;
        }
        const verdict = admitLocal(x.admission, env, x.gen.preCutMax);
        if (verdict === 'below-max') return hello(x);
        if (verdict !== 'admitted') return;
        ingest(x, env);
        x.fold.ingest(env);
        if (r() < 0.3) x.marks.push(x.fold.captureFrontier());
        return;
      }
      case 'drop':
        if (msg.origin !== x.origin) return;
        if (msg.reason === 'generation') return;
        if (msg.reason !== 'duplicate') reach.refused++;
        x.pending = x.pending.filter((e) => e.version !== msg.version);
        // a refused write's effect stays until a snapshot replaces the store
        if (msg.reason !== 'duplicate') hello(x);
        return;
    }
  };

  const clients: Client[] = ['a', 'b', 'c'].map((origin) => {
    const inbox: ServerMsg[] = [];
    const x = {
      origin,
      inbox,
      rid: 0,
      instance: undefined,
      gen: { extent: {}, preCutMax: {} },
      admission: admissionOf({ ranges: {}, settled: {}, firstStamps: {} }),
      fold: createConvergingApply(),
      never: createRegisterStore(),
      col: createRegisterStore(),
      pending: [],
      sentIn: new Set<number>(),
      marks: [],
      version: 0,
    } as unknown as Client;
    (x as { conn: RelayConnection }).conn = relay.connect(
      { send: (m) => inbox.push(structuredClone(m)), close: () => undefined },
      { writer: origin },
    );
    return x;
  });
  const drain = (x: Client, n = Infinity) => {
    for (let i = 0; i < n && x.inbox.length; i++)
      handle(x, x.inbox.shift() as ServerMsg);
  };

  // the first client seeds the room, the others join after
  const [first] = clients;
  hello(first);
  drain(first);
  const seedEnv: OpEnvelope = {
    proto: OP_PROTO_VERSION,
    instance: first.instance ?? '',
    origin: first.origin,
    writer: first.origin,
    version: ++first.version,
    hlc: { p: ++clock, l: 0 },
    policyVersion: 0,
    ops: [{ kind: 'set', path: [], next: {}, cites: [], epoch: 0 }],
    seed: true,
  };
  first.conn.receive({ t: 'env', room: 'r', env: seedEnv });
  for (const x of clients.slice(1)) hello(x);
  hello(first);
  for (const x of clients) drain(x);

  const write = (x: Client) => {
    const path = PATHS[Math.floor(r() * PATHS.length)];
    const op: StoreOp =
      path.length === 1 && r() < 0.3
        ? { kind: 'set', path, next: { x: clock }, prev: undefined }
        : r() < 0.15
          ? { kind: 'delete', path, prev: undefined }
          : { kind: 'set', path, next: clock, prev: undefined };
    const frontier =
      x.marks.length && r() < 0.25
        ? x.marks[Math.floor(r() * x.marks.length)]
        : undefined;
    const env: OpEnvelope = {
      proto: OP_PROTO_VERSION,
      instance: x.instance ?? '',
      origin: x.origin,
      writer: x.origin,
      version: ++x.version,
      hlc: { p: ++clock, l: 0 },
      policyVersion: 0,
      ops: x.fold.stamp([op], frontier ? { frontier } : undefined),
    };
    admitLocal(x.admission, env, x.gen.preCutMax);
    ingest(x, env);
    x.fold.ingest(env, { local: true });
    x.pending.push(env);
    if (r() < 0.6) send(x, env);
  };

  // two cites at a register where the uncollected store still holds a superseded value the other one
  // let go: below the cited origin's first stamp, and at a watermark above everything it wrote
  const probeForged = (x: Client) => {
    const held = new Set(
      x.col
        .checkpoint()
        .flatMap((reg) =>
          reg.siblings.map((sib) => `${reg.path.join('/')} ${sib.origin}`),
        ),
    );
    const cites = (path: readonly Key[], dot: Dot): OpEnvelope => ({
      proto: OP_PROTO_VERSION,
      instance: x.instance ?? '',
      origin: x.origin,
      writer: x.origin,
      version: x.version + 1,
      hlc: { p: clock + 1, l: 0 },
      policyVersion: 0,
      ops: [{ kind: 'set', path, next: 0, cites: [dot], epoch: 0 }],
    });
    for (const reg of x.never.checkpoint()) {
      for (const { origin } of reg.siblings) {
        if (origin === x.origin || x.gen.preCutMax[origin]) continue;
        if (held.has(`${reg.path.join('/')} ${origin}`)) continue;
        reach.forged++;
        compare(x, cites(reg.path, { origin, hlc: { p: 0, l: 1 } }));

        const last = boundOf(x)[origin];
        const above = { p: last.p, l: last.l + 1 };
        const marked = cites(reg.path, { origin, hlc: above });
        const [never, col] = [x.never, x.col].map((store) => {
          const copy = createRegisterStore();
          copy.load(store.checkpoint());
          copy.ingest({ ...marked, origin: 'forger' });
          return copy;
        });
        col.settle(
          forged === 'overcollected'
            ? { ...boundOf(x), [origin]: above }
            : boundOf(x),
        );
        compare({ ...x, never, col }, marked);
        return;
      }
    }
  };

  for (let step = 0; step < steps && !differences.length; step++) {
    const x = clients[Math.floor(r() * clients.length)];
    const k = r();
    if (k < 0.35) write(x);
    else if (k < 0.45) {
      // a held-back write goes out, in order
      const next = x.pending.find((e) => !x.sentIn.has(e.version));
      if (next) send(x, next);
    } else if (k < 0.8) drain(x, 1 + Math.floor(r() * 3));
    else if (k < 0.88) {
      for (const env of x.pending) compare(x, env);
      if (forged) probeForged(x);
    } else if (k < 0.93) {
      if (relay.cut('r', { reason: 'compaction' })) reach.cuts++;
    } else if (k < 0.96) hello(x);
  }
  return { differences, reach };
}

describe('the replay pre-check over a register store that collects at the write', () => {
  it('answers every honest pending write as an uncollected store does (60 seeds x 160 steps, through the relay, with cuts)', () => {
    const differences: string[] = [];
    const reach: Reach = {
      installs: 0,
      compared: 0,
      uncovered: 0,
      collected: 0,
      barred: 0,
      cuts: 0,
      refused: 0,
      forged: 0,
    };
    for (let seed = 1; seed <= 60; seed++) {
      const out = run(seed, 160);
      differences.push(...out.differences);
      for (const k of Object.keys(reach) as (keyof Reach)[])
        reach[k] += out.reach[k];
    }
    expect(differences).toEqual([]);
    expect(reach.installs).toBeGreaterThan(300);
    expect(reach.cuts).toBeGreaterThan(100);
    expect(reach.compared).toBeGreaterThan(1000);
    expect(reach.collected).toBeGreaterThan(300);
    expect(reach.uncovered + reach.refused).toBeGreaterThan(0);
  });

  it('answers a cite no honest writer makes the same as well', () => {
    let forged = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const { differences, reach } = run(seed, 160, 'collected');
      expect(differences).toEqual([]);
      forged += reach.forged;
    }
    expect(forged).toBeGreaterThan(50);
  });

  it('teeth: a store that collects above what the evidence bounds is told apart', () => {
    let seen = 0;
    for (let seed = 1; seed <= 60 && seen === 0; seed++)
      if (run(seed, 160, 'overcollected').differences.length) seen++;
    expect(seen).toBeGreaterThan(0);
  });
});
