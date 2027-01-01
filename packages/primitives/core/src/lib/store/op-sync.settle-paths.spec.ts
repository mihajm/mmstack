import { describe, expect, it, vi } from 'vitest';
import { compareHlc, type Hlc } from './hlc';
import type { StoreOp } from './op-log';
import {
  createConvergingApply,
  OP_PROTO_VERSION,
  type ConvergingApply,
  type DotFrontier,
  type OpEnvelope,
  type RegisterCheckpoint,
  type SyncOp,
} from './op-sync';

// the random runs take seconds; the default limit is too close when the whole suite runs beside them
vi.setConfig({ testTimeout: 60_000 });

// `settle(settled, paths)` collects where a write landed, in place. Collection must stay invisible:
// a fold that collects after every ingest emits the same deltas, reports the same applied frontier
// and stamps the same cites (with and without a frontier) as one that never collects. Writers stamp
// honestly from their own folds and deliver in per-origin order, interleaved across origins, so a
// cite can arrive before the write it cites.

type Key = string | number;
const h = (p: number): Hlc => ({ p, l: 0 });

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

const PATHS: readonly (readonly Key[])[] = [
  [],
  ['a'],
  ['b'],
  ['a', 'x'],
  ['a', 'y'],
  ['b', 'z'],
];
const keyOf = (p: readonly Key[]) => p.map(String).join('/');
const isPrefix = (a: readonly Key[], b: readonly Key[]) =>
  a.length < b.length && a.every((s, i) => String(s) === String(b[i]));

const norm = (regs: readonly RegisterCheckpoint[]) =>
  JSON.stringify(
    [...regs]
      .map((r) => ({
        path: r.path.map(String),
        siblings: [...r.siblings].sort((x, y) =>
          x.origin < y.origin ? -1 : 1,
        ),
        water: Object.fromEntries(
          Object.entries(r.water).sort(([x], [y]) => (x < y ? -1 : 1)),
        ),
      }))
      .sort((x, y) => (keyOf(x.path) < keyOf(y.path) ? -1 : 1)),
  );

const fullPass = (
  regs: readonly RegisterCheckpoint[],
  bound: Readonly<Record<string, Hlc>>,
) => {
  const c = createConvergingApply();
  c.load(regs);
  c.settle(bound);
  return c.checkpoint();
};

function randomOps(r: () => number, tick: number): StoreOp[] {
  const n = 1 + Math.floor(r() * 3);
  const chosen: (readonly Key[])[] = [];
  for (let i = 0; i < 6 && chosen.length < n; i++) {
    const p = PATHS[Math.floor(r() * PATHS.length)];
    if (
      chosen.some(
        (c) => keyOf(c) === keyOf(p) || isPrefix(c, p) || isPrefix(p, c),
      )
    )
      continue;
    chosen.push(p);
  }
  return chosen.map((path): StoreOp => {
    const k = r();
    if (path.length && k < 0.2)
      return { kind: 'delete', path, prev: undefined };
    if (path.length < 2 && k < 0.5)
      return { kind: 'set', path, next: { v: tick }, prev: undefined };
    return { kind: 'set', path, next: tick, prev: undefined };
  });
}

type Writer = {
  readonly origin: string;
  readonly fold: ConvergingApply;
  readonly sent: OpEnvelope[];
  /** per other origin, how many of its envelopes this writer has applied */
  readonly seen: Map<string, number>;
  marks: DotFrontier[];
};

type Run = {
  readonly differences: string[];
  readonly reach: { collected: number; citesAhead: number; scoped: number };
};

/**
 * One random run. `eager` collects with a bound past what was delivered (teeth: that must be seen).
 */
function run(seed: number, steps: number, eager = false): Run {
  const r = rng(seed * 7919 + 13);
  let clock = 0;
  const differences: string[] = [];
  const reach = { collected: 0, citesAhead: 0, scoped: 0 };
  const writers: Writer[] = ['A', 'B', 'C'].map((origin) => ({
    origin,
    fold: createConvergingApply(),
    sent: [],
    seen: new Map(),
    marks: [],
  }));
  // the observed pair: `never` never collects, `col` collects at every ingest
  const never = createConvergingApply({ origin: 'O' });
  const col = createConvergingApply({ origin: 'O' });
  const delivered = new Map<string, number>();
  const settled: Record<string, Hlc> = {};
  const marks: DotFrontier[] = [];
  const ownSent: OpEnvelope[] = [];
  let ownVersion = 0;

  const fail = (what: string): void => {
    if (differences.length < 5) differences.push(`seed ${seed}: ${what}`);
  };
  const compareStamps = (ops: StoreOp[], label: string): void => {
    const variants: {
      frontier?: DotFrontier;
      since?: { origin: string; seq: number };
    }[] = [{}];
    if (marks.length) {
      const f = marks[Math.floor(r() * marks.length)];
      variants.push({ frontier: f });
      variants.push({ frontier: f, since: { origin: 'O', seq: f.seq } });
      reach.scoped++;
    }
    for (const v of variants) {
      const a = JSON.stringify(never.stamp(ops, v));
      const b = JSON.stringify(col.stamp(ops, v));
      if (a !== b) fail(`${label}: stamp ${JSON.stringify(v)} ${a} vs ${b}`);
    }
  };
  const ingestBoth = (e: OpEnvelope, local: boolean): void => {
    const opt = local ? { local: true, reconcile: true } : undefined;
    const a = JSON.stringify(never.ingest(e, opt));
    const b = JSON.stringify(col.ingest(e, opt));
    if (a !== b) fail(`deltas of ${e.origin}@${e.hlc.p}: ${a} vs ${b}`);
    const cur = settled[e.origin];
    if (!cur || compareHlc(e.hlc, cur) > 0) settled[e.origin] = e.hlc;
    const bound = eager
      ? Object.fromEntries(
          ['A', 'B', 'C', 'O'].map((o) => [o, h(clock + 1000)]),
        )
      : settled;
    const ingested = col.checkpoint();
    col.settle(
      bound,
      e.ops.map((op) => op.path),
    );
    const after = col.checkpoint();
    if (norm(after) !== norm(ingested)) reach.collected++;
    // only the written registers may change
    const written = new Set(e.ops.map((op) => keyOf(op.path)));
    const untouched = (regs: readonly RegisterCheckpoint[]) =>
      regs.filter((x) => !written.has(keyOf(x.path)));
    if (norm(untouched(after)) !== norm(untouched(ingested)))
      fail(`settle with paths changed a register it was not given`);
    if (!eager && norm(after) !== norm(fullPass(never.checkpoint(), settled)))
      fail(`collected fold is not a full pass of the uncollected one`);
    const fa = JSON.stringify(never.appliedFrontier());
    const fb = JSON.stringify(col.appliedFrontier());
    if (fa !== fb) fail(`appliedFrontier ${fa} vs ${fb}`);
    const ma = JSON.stringify(never.materialize());
    const mb = JSON.stringify(col.materialize());
    if (ma !== mb) fail(`materialize ${ma} vs ${mb}`);
  };

  for (let step = 0; step < steps && differences.length === 0; step++) {
    const k = r();
    if (k < 0.3) {
      // a writer writes, sometimes against an earlier frontier of its own fold
      const w = writers[Math.floor(r() * writers.length)];
      const ops = randomOps(r, ++clock);
      const frontier =
        w.marks.length && r() < 0.3
          ? w.marks[Math.floor(r() * w.marks.length)]
          : undefined;
      const stamped = w.fold.stamp(ops, frontier ? { frontier } : undefined);
      const e: OpEnvelope = {
        proto: OP_PROTO_VERSION,
        instance: 'g',
        origin: w.origin,
        writer: w.origin,
        version: w.sent.length + 1,
        hlc: h(clock),
        policyVersion: 0,
        ops: stamped,
      };
      w.fold.ingest(e, { local: true });
      w.sent.push(e);
      if (r() < 0.4) w.marks.push(w.fold.captureFrontier());
    } else if (k < 0.5) {
      // a writer learns another origin's next write
      const w = writers[Math.floor(r() * writers.length)];
      const from = writers[Math.floor(r() * writers.length)];
      const at = w.seen.get(from.origin) ?? 0;
      if (from === w || at >= from.sent.length) continue;
      w.fold.ingest(from.sent[at]);
      w.seen.set(from.origin, at + 1);
      if (r() < 0.3) w.marks.push(w.fold.captureFrontier());
    } else if (k < 0.62) {
      // the observed pair writes itself; both stamp the same ops the same way
      const ops = randomOps(r, ++clock);
      compareStamps(ops, 'own write');
      const stamped = never.stamp(ops);
      const e: OpEnvelope = {
        proto: OP_PROTO_VERSION,
        instance: 'g',
        origin: 'O',
        writer: 'O',
        version: ++ownVersion,
        hlc: h(clock),
        policyVersion: 0,
        ops: stamped,
      };
      ingestBoth(e, true);
      ownSent.push(e);
    } else if (k < 0.7) {
      marks.push(col.captureFrontier());
      if (never.captureFrontier().seq !== marks.at(-1)?.seq)
        fail('ingest sequence differs');
    } else {
      // the pair is delivered one origin's next write, in that origin's order
      const from = writers[Math.floor(r() * writers.length)];
      const at = delivered.get(from.origin) ?? 0;
      if (at >= from.sent.length) continue;
      const e = from.sent[at];
      delivered.set(from.origin, at + 1);
      for (const op of e.ops)
        for (const c of op.cites)
          if (
            c.origin !== 'O' &&
            (delivered.get(c.origin) ?? 0) <
              writers
                .find((w) => w.origin === c.origin)!
                .sent.findIndex((x) => compareHlc(x.hlc, c.hlc) === 0) +
                1
          )
            reach.citesAhead++;
      ingestBoth(e, false);
      // the writers learn the observer's writes too, so later cites name them
      for (const w of writers) {
        const seenO = w.seen.get('O') ?? 0;
        if (seenO < ownSent.length && r() < 0.5) {
          w.fold.ingest(ownSent[seenO]);
          w.seen.set('O', seenO + 1);
        }
      }
    }
    if (r() < 0.25) compareStamps(randomOps(r, clock), 'probe');
  }
  return { differences, reach };
}

describe('settle with paths: collection where a write landed', () => {
  it('visits only the registers it is given', () => {
    const fold = createConvergingApply();
    const write = (origin: string, p: number, ops: SyncOp[]): OpEnvelope => ({
      proto: OP_PROTO_VERSION,
      instance: 'g',
      origin,
      writer: origin,
      version: 1,
      hlc: h(p),
      policyVersion: 0,
      ops,
    });
    fold.ingest(
      write('A', 1, [
        { kind: 'set', path: ['x'], next: 1, cites: [], epoch: 0 },
        { kind: 'set', path: ['y'], next: 1, cites: [], epoch: 0 },
      ]),
    );
    fold.ingest(
      write('B', 2, [
        {
          kind: 'set',
          path: ['x'],
          next: 2,
          cites: [{ origin: 'A', hlc: h(1) }],
          epoch: 0,
        },
        {
          kind: 'set',
          path: ['y'],
          next: 2,
          cites: [{ origin: 'A', hlc: h(1) }],
          epoch: 0,
        },
      ]),
    );
    fold.settle({ A: h(1), B: h(2) }, [['x']]);
    const regs = fold.checkpoint();
    const at = (k: string) => regs.find((r) => keyOf(r.path) === k);
    expect(at('x')?.siblings.map((s) => s.origin)).toEqual(['B']);
    expect(at('x')?.water).toEqual({});
    expect(
      at('y')
        ?.siblings.map((s) => s.origin)
        .sort(),
    ).toEqual(['A', 'B']);
    expect(at('y')?.water).toEqual({ A: h(1) });
    // a path with no register is a no-op
    fold.settle({ A: h(1), B: h(2) }, [['nowhere']]);
    expect(norm(fold.checkpoint())).toBe(norm(regs));
  });

  it('a collecting fold is the never-collecting one in deltas, applied frontier and stamps (300 seeds x 120 steps)', () => {
    const differences: string[] = [];
    const reach = { collected: 0, citesAhead: 0, scoped: 0 };
    for (let seed = 1; seed <= 300; seed++) {
      const out = run(seed, 120);
      differences.push(...out.differences);
      reach.collected += out.reach.collected;
      reach.citesAhead += out.reach.citesAhead;
      reach.scoped += out.reach.scoped;
    }
    expect(differences).toEqual([]);
    expect(reach.collected).toBeGreaterThan(1000);
    expect(reach.citesAhead).toBeGreaterThan(100);
    expect(reach.scoped).toBeGreaterThan(1000);
  });

  it('teeth: collecting past what was delivered is seen', () => {
    let seen = 0;
    for (let seed = 1; seed <= 60 && seen === 0; seed++)
      if (run(seed, 120, true).differences.length) seen++;
    expect(seen).toBeGreaterThan(0);
  });
});
