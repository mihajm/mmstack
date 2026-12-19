import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { compareHlc, type Hlc } from './hlc';
import {
  createConvergingApply,
  type ConvergingApply,
  type OpEnvelope,
} from './op-sync';
import {
  isRec,
  MAX_ENVS,
  run,
  SEED,
  stepsFor,
  without,
  type Rules,
  type Step,
  type World,
} from './testing/replica-worlds';

// the searches run for seconds; the default limit is too close when the whole suite runs beside them
vi.setConfig({ testTimeout: 60_000 });

// A collection (`settle`) must stay invisible to everything that comes after it.
//
// `op-sync.settle-paths.spec.ts` holds that for a replica that is handed each origin's writes in that
// origin's order and collects after every one. This search covers what that leaves out:
//
// - the writes of a world arrive in any order, also the writes of one origin out of their order, so
//   a write can arrive before the writes it was written over
// - the replica collects once, at some point, with the bound the contract allows: per origin, the
//   highest stamp received so far that lies below every stamp of that origin still to come
// - a second replica is saved after the collection and loaded into a fresh instance
//
// All three then receive the rest, and are compared on the value, the live writes of every register and
// what a next write at each register would cite and at which epoch.
//
// The worlds and what they do not reach: `testing/replica-worlds.ts`. On top of that:
// - the replica compared only receives: it never writes, so its emission floors stay empty and
//   `restoreFloors` has nothing to do (`op-sync.floors.spec.ts` covers the floors)
// - one collection per run, over every register; `settle` with paths is the other spec's subject

type Bound = Readonly<Record<string, Hlc>>;

type Schedule = {
  readonly order: readonly number[];
  readonly cut: number;
};

const TREE: Rules = {
  root: { s: { t: 0 }, x: 0 },
  edits: [
    (doc, v) => ({ ...doc, s: { ...(isRec(doc['s']) ? doc['s'] : {}), t: v } }),
    (doc) => (isRec(doc['s']) ? { ...doc, s: without(doc['s'], 't') } : doc),
    (doc, v) => ({ ...doc, s: v }),
    (doc) => without(doc, 's'),
    (doc, v) => ({ ...doc, x: v }),
  ],
  gaps: true,
};

const scheduleOf = (
  world: World,
  ranks: readonly number[],
  cut: number,
): Schedule => {
  const n = world.envs.length;
  const order = world.envs
    .map((_, i) => i)
    .sort((a, b) => ranks[a] - ranks[b] || a - b);
  return { order, cut: n < 2 ? n : 1 + (cut % (n - 1)) };
};

const highest = (a: Hlc | undefined, b: Hlc): Hlc =>
  !a || compareHlc(b, a) > 0 ? b : a;

/** Per origin, the highest stamp received that lies below every stamp of that origin still to come. */
function allowedBound(
  received: readonly OpEnvelope[],
  toCome: readonly OpEnvelope[],
): Bound {
  const next = new Map<string, Hlc>();
  for (const e of toCome) {
    const cur = next.get(e.origin);
    if (!cur || compareHlc(e.hlc, cur) < 0) next.set(e.origin, e.hlc);
  }
  const bound: Record<string, Hlc> = {};
  for (const e of received) {
    const limit = next.get(e.origin);
    if (limit && compareHlc(e.hlc, limit) >= 0) continue;
    bound[e.origin] = highest(bound[e.origin], e.hlc);
  }
  return bound;
}

/** A bound that ignores what is still to come: the control. */
function eagerBound(received: readonly OpEnvelope[]): Bound {
  const bound: Record<string, Hlc> = {};
  for (const e of received) bound[e.origin] = highest(bound[e.origin], e.hlc);
  return bound;
}

const byOrigin = <T extends { readonly origin: string }>(
  xs: readonly T[],
): T[] => [...xs].sort((a, b) => (a.origin < b.origin ? -1 : 1));

function seen(replica: ConvergingApply): string {
  const live = [...replica.liveUnder([])]
    .map((reg) => ({
      path: reg.path.map(String),
      siblings: byOrigin(reg.siblings),
    }))
    .sort((a, b) => (a.path.join('/') < b.path.join('/') ? -1 : 1));
  const next = [[], ['x'], ['s'], ['s', 't']].map((path) => {
    const [op] = replica.stamp([{ kind: 'set', path, next: 9 }]);
    return { path, epoch: op.epoch, cites: byOrigin(op.cites) };
  });
  return JSON.stringify({ value: replica.materialize() ?? null, live, next });
}

type Outcome = {
  readonly plain: string;
  readonly collected: string;
  readonly reloaded: string;
  readonly dropped: boolean;
};

function play(
  world: World,
  { order, cut }: Schedule,
  boundOf: typeof allowedBound,
): Outcome {
  const envs = order.map((i) => world.envs[i]);
  const start = (): ConvergingApply => {
    const replica = createConvergingApply({ origin: 'reader' });
    replica.ingest(world.seed);
    for (const e of envs.slice(0, cut)) replica.ingest(e);
    return replica;
  };
  const plain = start();
  const collected = start();
  const before = JSON.stringify(collected.checkpoint());
  collected.settle(
    boundOf([world.seed, ...envs.slice(0, cut)], envs.slice(cut)),
  );
  const saved = collected.checkpoint();
  const reloaded = createConvergingApply({ origin: 'reader' });
  reloaded.load(saved);
  for (const e of envs.slice(cut)) {
    plain.ingest(e);
    collected.ingest(e);
    reloaded.ingest(e);
  }
  return {
    plain: seen(plain),
    collected: seen(collected),
    reloaded: seen(reloaded),
    dropped: JSON.stringify(saved) !== before,
  };
}

const differs = (out: Outcome): boolean =>
  out.plain !== out.collected || out.plain !== out.reloaded;

// ranks from a small range leave most writes in the order they were written
const ranks = (spread: number): fc.Arbitrary<number[]> =>
  fc.array(fc.nat(spread), { minLength: MAX_ENVS, maxLength: MAX_ENVS });

const runs = fc.tuple(
  stepsFor(TREE),
  fc.oneof(ranks(1), ranks(2), ranks(99)),
  fc.nat(MAX_ENVS),
);

type Run = [Step[], number[], number];

const outcomeOf = (
  [steps, ranks, cut]: Run,
  boundOf: typeof allowedBound,
): Outcome | null => {
  const world = run(steps, TREE);
  if (world.envs.length < 2) return null;
  return play(world, scheduleOf(world, ranks, cut), boundOf);
};

/** Searches for a run where the collection shows afterwards; returns what the three replicas saw, or `null`. */
function search(boundOf: typeof allowedBound, numRuns: number): Outcome | null {
  const out = fc.check(
    fc.property(runs, (r) => {
      const outcome = outcomeOf(r, boundOf);
      return !outcome || !differs(outcome);
    }),
    { numRuns, seed: SEED },
  );
  if (!out.failed) return null;
  const outcome = outcomeOf((out.counterexample as [Run])[0], boundOf);
  // a run that failed without a difference that replays is a fault of this search, never a result
  if (!outcome || !differs(outcome))
    throw new Error(
      `the search stopped on a run that shows no difference when replayed\n${String((out as { errorInstance?: unknown }).errorInstance ?? '')}`,
    );
  return outcome;
}

describe('a collection and the writes that come after it, in any order', () => {
  it('builds runs that drop something, hand over one origin’s writes out of order, and a write before its past', () => {
    let total = 0;
    let dropped = 0;
    let outOfOrder = 0;
    let beforePast = 0;
    fc.assert(
      fc.property(runs, ([steps, ranks, cut]) => {
        const world = run(steps, TREE);
        if (world.envs.length < 2) return;
        const schedule = scheduleOf(world, ranks, cut);
        total++;
        if (play(world, schedule, allowedBound).dropped) dropped++;
        const { order } = schedule;
        if (
          order.some((i, at) =>
            order
              .slice(at + 1)
              .some(
                (j) =>
                  world.envs[j].origin === world.envs[i].origin &&
                  compareHlc(world.envs[j].hlc, world.envs[i].hlc) < 0,
              ),
          )
        )
          outOfOrder++;
        let held = 0;
        for (const i of order) {
          if ((world.past[i] & held) !== world.past[i]) {
            beforePast++;
            break;
          }
          held |= 1 << i;
        }
      }),
      { numRuns: 400, seed: SEED },
    );
    // a third of the runs drop something: with one origin's writes out of order the bound is often empty
    expect(dropped / total).toBeGreaterThan(0.25);
    expect(outOfOrder / total).toBeGreaterThan(0.5);
    expect(beforePast / total).toBeGreaterThan(0.5);
  });

  it('with the bound the contract allows, nothing after it tells the three replicas apart', () => {
    const found = search(allowedBound, 3000);
    expect(found).toBeNull();
  });

  it('with a bound that ignores what is still to come, something does', () => {
    expect(search(eagerBound, 1500)).not.toBeNull();
  });

  it('pinned: a write collected as covered comes back when the write it lost to was itself still to come', () => {
    const world = run(
      [
        { do: 'write', origin: 0, edit: 4, value: 1, bump: false, jump: 0 },
        { do: 'deliver', to: 1, pick: 0 },
        { do: 'write', origin: 1, edit: 4, value: 2, bump: false, jump: 0 },
      ],
      TREE,
    );
    const late: Schedule = { order: [1, 0], cut: 1 };
    const allowed = play(world, late, allowedBound);
    expect(allowed.collected).toBe(allowed.plain);
    const eager = play(world, late, (received) => ({
      ...eagerBound(received),
      o0: { p: 1, l: 0 },
    }));
    expect(eager.collected).not.toBe(eager.plain);
  });
});
