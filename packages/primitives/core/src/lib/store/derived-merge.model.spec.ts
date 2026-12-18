import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { diffOps } from './op-log';
import {
  compareSiblings,
  createConvergingApply,
  OP_PROTO_VERSION,
  type ConvergingApply,
  type OpEnvelope,
  type SyncSibling,
} from './op-sync';

// Which values derived from a replica can be merged on their own?
//
// A derivation `f` reads a replica and returns a value. Two replicas merge by taking the union of the
// envelopes they hold. `f` can be merged at the derived level only when its value is enough to predict
// its value after any merge:
//
//   f(a) = f(a')  implies  f(a + b) = f(a' + b)   for every replica b
//
// The search below looks for a break of that rule: two replicas with the same derived value that part
// once the same third replica is merged into both. A hit means the derived value has dropped something
// a later merge needs. No hit in a bounded search is evidence, not a proof.
//
// A world is a short run of real writes and deliveries between a few replicas over one seeded document.
// Every write is diffed and stamped by the real store code against what its writer holds, so a world
// holds only envelopes a client can emit. The replicas compared are the causally closed subsets of the
// world's envelopes: each is a state some replica can be in.
//
// NON-COVERAGE (what this search does not reach):
// - delivery that skips a causal predecessor: every replica here holds a write's whole past
// - commits against a captured frontier (fork commit), raw `emitOps` batches, seeds after the first
// - custom folds, merge policies, arrays, opaque values: only the default fold over scalars and records
// - garbage collection (`settle`), checkpoints, `hydrate`, `restore`, emission floors across a reload
// - two origins sharing a writer, two writers sharing an origin
// - the relay: admission, generations, cuts
// - worlds above 8 envelopes or 3 writers, and values outside a few small integers
// - the clock is this file's own: a write is stamped above everything its writer has applied, plus a
//   jump; `createHlcClock` is assumed to give the same guarantee and is not run here

type Doc = Record<string, unknown>;
type Edit = (doc: Doc, value: number) => Doc;

type Step =
  | {
      readonly do: 'write';
      readonly origin: number;
      readonly edit: number;
      readonly value: number;
      readonly bump: boolean;
      readonly jump: number;
    }
  | { readonly do: 'deliver'; readonly to: number; readonly pick: number };

type Rules = {
  readonly root: Doc;
  readonly edits: readonly Edit[];
  /** `false` models a wall clock: a writer's stamp ignores the stamps it has applied. */
  readonly observe?: boolean;
  /** A write holding an op at exactly this path is always written as an override. */
  readonly overrideAt?: readonly string[];
};

type World = {
  readonly seed: OpEnvelope;
  readonly envs: readonly OpEnvelope[];
  /** Per envelope, the envelopes its writer held when it wrote, as a bit mask. */
  readonly past: readonly number[];
};

type Derive = (replica: ConvergingApply) => unknown;

type Witness = {
  readonly a: number;
  readonly other: number;
  readonly b: number;
  readonly same: string;
  readonly afterA: string;
  readonly afterOther: string;
};

const ORIGINS = 3;
const MAX_ENVS = 8;

const isRec = (v: unknown): v is Doc =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const without = (doc: Doc, key: string): Doc => {
  if (!Object.hasOwn(doc, key)) return doc;
  const { [key]: _gone, ...rest } = doc;
  return rest;
};

const samePath = (
  path: readonly (string | number)[],
  other: readonly string[] | undefined,
): boolean =>
  !!other &&
  path.length === other.length &&
  path.every((seg, i) => seg === other[i]);

const seedOf = (root: Doc): OpEnvelope => ({
  proto: OP_PROTO_VERSION,
  instance: 'room',
  origin: 'seed',
  writer: 'seed',
  version: 1,
  hlc: { p: 0, l: 0 },
  policyVersion: 0,
  ops: [{ kind: 'set', path: [], next: root, cites: [], epoch: 0 }],
  seed: true,
});

function run(steps: readonly Step[], rules: Rules): World {
  const seed = seedOf(rules.root);
  const envs: OpEnvelope[] = [];
  const past: number[] = [];
  const replicas = Array.from({ length: ORIGINS }, (_, i) => {
    const conv = createConvergingApply({ origin: `o${i}` });
    conv.ingest(seed);
    return { id: `o${i}`, conv, held: 0, clock: 0, version: 0 };
  });

  for (const step of steps) {
    if (step.do === 'write') {
      if (envs.length === MAX_ENVS) continue;
      const r = replicas[step.origin];
      const before = r.conv.materialize() as Doc;
      const after = rules.edits[step.edit](before, step.value);
      const ops = diffOps(before, after, { arrays: 'unit' });
      if (!ops.length) continue;
      r.clock += 1 + step.jump;
      const env: OpEnvelope = {
        proto: OP_PROTO_VERSION,
        instance: 'room',
        origin: r.id,
        writer: r.id,
        version: ++r.version,
        hlc: { p: r.clock, l: 0 },
        policyVersion: 0,
        ops: r.conv.stamp(ops, {
          bump:
            step.bump || ops.some((op) => samePath(op.path, rules.overrideAt)),
        }),
      };
      r.conv.ingest(env, { local: true });
      past.push(r.held);
      r.held |= 1 << envs.length;
      envs.push(env);
    } else {
      if (!envs.length) continue;
      const r = replicas[step.to];
      const i = step.pick % envs.length;
      const missing = (past[i] | (1 << i)) & ~r.held;
      for (let j = 0; j < envs.length; j++) {
        if (!(missing & (1 << j))) continue;
        r.conv.ingest(envs[j]);
        if (rules.observe !== false) r.clock = Math.max(r.clock, envs[j].hlc.p);
      }
      r.held |= missing;
    }
  }
  return { seed, envs, past };
}

function replay(world: World, mask: number): ConvergingApply {
  const conv = createConvergingApply();
  conv.ingest(world.seed);
  world.envs.forEach((env, i) => {
    if (mask & (1 << i)) conv.ingest(env);
  });
  return conv;
}

/** Every subset of the world's envelopes that holds the whole past of each envelope in it. */
function closedSets(world: World): number[] {
  const out: number[] = [];
  for (let mask = 0; mask < 1 << world.envs.length; mask++) {
    let closed = true;
    for (let i = 0; closed && i < world.envs.length; i++) {
      if (mask & (1 << i) && (world.past[i] & mask) !== world.past[i])
        closed = false;
    }
    if (closed) out.push(mask);
  }
  return out;
}

const bits = (mask: number): number => {
  let n = 0;
  for (let m = mask; m; m &= m - 1) n++;
  return n;
};

/** The smallest break of the rule in this world, or `null`. */
function findWitness(world: World, derive: Derive): Witness | null {
  const sets = closedSets(world);
  const derived = new Map<number, string>();
  for (const mask of sets)
    derived.set(mask, JSON.stringify(derive(replay(world, mask)) ?? null));

  let best: Witness | null = null;
  let bestSize = Infinity;
  for (const b of sets) {
    const first = new Map<string, number>();
    for (const a of sets) {
      const same = derived.get(a) as string;
      const other = first.get(same);
      if (other === undefined) {
        first.set(same, a);
        continue;
      }
      const afterA = derived.get(a | b) as string;
      const afterOther = derived.get(other | b) as string;
      if (afterA === afterOther) continue;
      const size = bits(a) + bits(other) + bits(b);
      if (size < bestSize) {
        bestSize = size;
        best = { a, other, b, same, afterA, afterOther };
      }
    }
  }
  return best;
}

const winnerAt =
  (path: readonly string[]): Derive =>
  (replica) => {
    const live = replica.liveAt(path);
    if (!live.length) return null;
    return live.reduce((x: SyncSibling, y: SyncSibling) =>
      compareSiblings(x, y) >= 0 ? x : y,
    );
  };

const valueAt =
  (path: readonly string[]): Derive =>
  (replica) => {
    let cur: unknown = replica.materialize();
    for (const key of path) cur = isRec(cur) ? cur[key] : undefined;
    return cur;
  };

const liveAt =
  (...paths: readonly (readonly string[])[]): Derive =>
  (replica) =>
    paths.map((path) => replica.liveAt(path));

const num = (v: unknown): number => (typeof v === 'number' ? v : 0);

const FLAT: Rules = {
  root: { x: 0 },
  edits: [(doc, v) => ({ ...doc, x: v }), (doc) => without(doc, 'x')],
};

const PAIR: Rules = {
  root: { x: 0, y: 0 },
  edits: [(doc, v) => ({ ...doc, x: v }), (doc, v) => ({ ...doc, y: v })],
};

const TREE: Rules = {
  root: { s: { t: 0 } },
  edits: [
    (doc, v) => ({ ...doc, s: { ...(isRec(doc['s']) ? doc['s'] : {}), t: v } }),
    (doc) => (isRec(doc['s']) ? { ...doc, s: without(doc['s'], 't') } : doc),
    (doc, v) => ({ ...doc, s: v }),
    (doc) => without(doc, 's'),
  ],
};

const stepsFor = (rules: Rules): fc.Arbitrary<Step[]> =>
  fc.array(
    fc.oneof(
      {
        weight: 2,
        arbitrary: fc.record({
          do: fc.constant('write' as const),
          origin: fc.nat(ORIGINS - 1),
          edit: fc.nat(rules.edits.length - 1),
          value: fc.integer({ min: 1, max: 4 }),
          bump: fc.oneof(
            { weight: 9, arbitrary: fc.constant(false) },
            { weight: 1, arbitrary: fc.constant(true) },
          ),
          jump: fc.nat(2),
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          do: fc.constant('deliver' as const),
          to: fc.nat(ORIGINS - 1),
          pick: fc.nat(MAX_ENVS - 1),
        }),
      },
    ),
    { maxLength: 30, size: 'max' },
  );

const SEED = 20261218;

const show = (world: World, mask: number): string =>
  world.envs
    .filter((_, i) => mask & (1 << i))
    .map(
      (e) =>
        `${e.origin}@${e.hlc.p} ` +
        e.ops
          .map(
            (op) =>
              `${op.kind} ${op.path.join('.')}` +
              (op.kind === 'set' ? `=${JSON.stringify(op.next)}` : '') +
              ` epoch ${op.epoch} cites [${op.cites.map((c) => `${c.origin}@${c.hlc.p}`).join(', ')}]`,
          )
          .join(' + '),
    )
    .join(' | ') || '(the seed alone)';

const explain = (world: World, w: Witness): string =>
  [
    `a:        ${show(world, w.a)}`,
    `a':       ${show(world, w.other)}`,
    `b:        ${show(world, w.b)}`,
    `f(a) = f(a') = ${w.same}`,
    `f(a + b)  = ${w.afterA}`,
    `f(a' + b) = ${w.afterOther}`,
  ].join('\n');

type Found = { readonly world: World; readonly witness: Witness };

/** Searches generated worlds for a break of the rule; returns the shrunk one, or `null`. */
function search(rules: Rules, derive: Derive, numRuns: number): Found | null {
  const out = fc.check(
    fc.property(
      stepsFor(rules),
      (steps) => findWitness(run(steps, rules), derive) === null,
    ),
    { numRuns, seed: SEED },
  );
  if (!out.failed) return null;
  const world = run((out.counterexample as [Step[]])[0], rules);
  return { world, witness: findWitness(world, derive) as Witness };
}

const merges = (rules: Rules, derive: Derive): void => {
  const found = search(rules, derive, 5000);
  expect(found && explain(found.world, found.witness)).toBeNull();
};

const write = (
  origin: number,
  edit: number,
  value: number,
  jump = 0,
): Step => ({
  do: 'write',
  origin,
  edit,
  value,
  bump: false,
  jump,
});
const deliver = (to: number, pick: number): Step => ({
  do: 'deliver',
  to,
  pick,
});

/** A hand-built break: `a` and `other` derive the same, and part once `b` is merged into both. */
function parts(
  world: World,
  derive: Derive,
  a: number,
  other: number,
  b: number,
): { closed: boolean; same: boolean; sameAfter: boolean } {
  const key = (mask: number): string =>
    JSON.stringify(derive(replay(world, mask)) ?? null);
  const sets = closedSets(world);
  return {
    closed: [a, other, b].every((m) => sets.includes(m)),
    same: key(a) === key(other),
    sameAfter: key(a | b) === key(other | b),
  };
}

const BREAK = { closed: true, same: true, sameAfter: false };

const sum: Derive = (r) => num(valueAt(['x'])(r)) + num(valueAt(['y'])(r));
const ordered: Derive = (r) => num(valueAt(['x'])(r)) <= num(valueAt(['y'])(r));
const liveSetsOnly =
  (path: readonly string[]): Derive =>
  (replica) =>
    replica.liveAt(path).filter((s) => s.kind !== 'clear');

const [SET_X, DROP_X] = [0, 1];
const SET_Y = 1;
const [SET_LEAF, , SET_RECORD_TO_SCALAR] = [0, 1, 2];

describe('derived values under merge', () => {
  describe('the search reaches what it must', () => {
    it('builds worlds of several writes, with concurrent writes, equal derived values and clears', () => {
      let worlds = 0;
      let envelopes = 0;
      let concurrent = 0;
      let equal = 0;
      let clears = 0;
      const derive = winnerAt(['s', 't']);
      fc.assert(
        fc.property(stepsFor(TREE), (steps) => {
          const world = run(steps, TREE);
          const sets = closedSets(world);
          worlds++;
          envelopes += world.envs.length;
          if (sets.some((m) => replay(world, m).liveAt(['s', 't']).length > 1))
            concurrent++;
          const keys = sets.map((m) =>
            JSON.stringify(derive(replay(world, m))),
          );
          if (new Set(keys).size < keys.length) equal++;
          if (world.envs.some((e) => e.ops.some((op) => op.kind === 'clear')))
            clears++;
        }),
        { numRuns: 400, seed: SEED },
      );
      expect(envelopes / worlds).toBeGreaterThan(4);
      expect(concurrent / worlds).toBeGreaterThan(0.4);
      expect(equal / worlds).toBeGreaterThan(0.4);
      expect(clears / worlds).toBeGreaterThan(0.4);
    });
  });

  describe('one register, sets and deletes', () => {
    it('the winning write, with its stamp, merges on its own', () => {
      merges(FLAT, winnerAt(['x']));
    });

    it('the winning value without its stamp does not', () => {
      expect(search(FLAT, valueAt(['x']), 1500)).not.toBeNull();
    });

    it('pinned: two equal values from different writers part under a third write', () => {
      const world = run(
        [write(2, SET_X, 1), write(0, SET_X, 1), write(1, SET_X, 2)],
        FLAT,
      );
      expect(parts(world, valueAt(['x']), 0b001, 0b010, 0b100)).toEqual(BREAK);
    });

    it('nor does the winning write under a clock that ignores what it has seen', () => {
      expect(
        search({ ...FLAT, observe: false }, winnerAt(['x']), 1500),
      ).not.toBeNull();
    });

    it('pinned: a write stamped below the write it replaces hides that it replaced it', () => {
      const wall: Rules = { ...FLAT, observe: false };
      const world = run(
        [
          write(1, SET_X, 1, 1),
          deliver(0, 0),
          write(0, SET_X, 2),
          write(2, SET_X, 1),
        ],
        wall,
      );
      expect(world.envs[1].ops[0].cites).toEqual([
        { origin: 'o1', hlc: { p: 2, l: 0 } },
      ]);
      expect(world.envs[1].hlc.p).toBe(1);
      expect(parts(world, winnerAt(['x']), 0b111, 0b100, 0b001)).toEqual(BREAK);
    });

    it('a delete is a write like any other here', () => {
      const world = run(
        [write(0, SET_X, 1), deliver(1, 0), write(1, DROP_X, 0)],
        FLAT,
      );
      expect(world.envs[1].ops[0].kind).toBe('delete');
      expect(findWitness(world, winnerAt(['x']))).toBeNull();
    });
  });

  describe('two registers', () => {
    it('a sum of their values does not merge on its own', () => {
      expect(search(PAIR, sum, 1500)).not.toBeNull();
    });

    it('pinned: two equal sums part when one side already holds what is merged in', () => {
      const world = run([write(1, SET_Y, 3), write(0, SET_X, 3)], PAIR);
      expect(parts(world, sum, 0b01, 0b10, 0b10)).toEqual(BREAK);
    });

    it('a rule that reads both does not merge on its own', () => {
      expect(search(PAIR, ordered, 1500)).not.toBeNull();
    });

    it('pinned: the rule holds on both sides and fails on one after the same merge', () => {
      const world = run([write(0, SET_X, 1), write(0, SET_Y, 1)], PAIR);
      expect(parts(world, ordered, 0b11, 0b00, 0b01)).toEqual(BREAK);
    });

    it('the live writes of both registers do', () => {
      merges(PAIR, liveAt(['x'], ['y']));
    });
  });

  describe('a register under a record that can be replaced', () => {
    it('the winning write, with its stamp, does not merge on its own', () => {
      const found = search(TREE, winnerAt(['s', 't']), 1500);
      expect(found).not.toBeNull();
      // every break found so far runs through a clear: the replacement of the record above
      expect(
        found?.world.envs.some((e) => e.ops.some((op) => op.kind === 'clear')),
      ).toBe(true);
    });

    it('pinned: a writer replaces the record over its own leaf write, and a lower concurrent write is left winning', () => {
      const world = run(
        [
          write(0, SET_LEAF, 1),
          write(1, SET_LEAF, 2),
          write(1, SET_RECORD_TO_SCALAR, 3),
        ],
        TREE,
      );
      expect(world.envs[2].ops.map((op) => op.kind)).toEqual(['set', 'clear']);
      expect(world.envs[2].ops[1].cites).toEqual([
        { origin: 'o1', hlc: { p: 1, l: 0 } },
      ]);
      expect(parts(world, winnerAt(['s', 't']), 0b111, 0b001, 0b010)).toEqual(
        BREAK,
      );
    });

    it('pinned: a third writer replaces the record having seen only the winner, and the loser comes back', () => {
      const world = run(
        [
          write(0, SET_LEAF, 1, 1),
          write(1, SET_LEAF, 2),
          deliver(2, 0),
          write(2, SET_RECORD_TO_SCALAR, 3),
        ],
        TREE,
      );
      expect(world.envs[2].ops[1]).toMatchObject({
        kind: 'clear',
        cites: [{ origin: 'o0', hlc: { p: 2, l: 0 } }],
      });
      expect(parts(world, winnerAt(['s', 't']), 0b001, 0b011, 0b101)).toEqual(
        BREAK,
      );
    });

    it('it merges again once every replacement of the record is an override', () => {
      merges({ ...TREE, overrideAt: ['s'] }, winnerAt(['s', 't']));
    });

    it('the live writes of the register merge on their own', () => {
      merges(TREE, liveAt(['s', 't']));
    });

    it('but not with the clears left out', () => {
      expect(search(TREE, liveSetsOnly(['s', 't']), 1500)).not.toBeNull();
    });

    it('pinned: a clear left out hides that a write was retired', () => {
      const world = run(
        [
          write(0, SET_LEAF, 1),
          write(1, SET_LEAF, 2),
          write(1, SET_RECORD_TO_SCALAR, 3),
        ],
        TREE,
      );
      expect(
        parts(world, liveSetsOnly(['s', 't']), 0b111, 0b001, 0b010),
      ).toEqual(BREAK);
    });
  });
});
