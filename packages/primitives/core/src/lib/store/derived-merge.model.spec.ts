import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  compareSiblings,
  type ConvergingApply,
  type SyncSibling,
} from './op-sync';
import {
  closedSets,
  bits,
  commit,
  deliver,
  isRec,
  replay,
  run,
  searchWorlds,
  SEED,
  show,
  stage,
  stepsFor,
  valueAt,
  without,
  write,
  type Found,
  type Rules,
  type World,
} from './testing/replica-worlds';

// the searches run for seconds; the default limit is too close when the whole suite runs beside them
vi.setConfig({ testTimeout: 60_000 });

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
// Every search compares replicas of ONE world, where a stamp names one envelope and so one past. That
// one way of merging works for every world is a stronger claim, and for the live writes alone it is
// false: the pinned two-world case shows it, and why a register keeps its citation watermarks.
//
// The worlds, the states compared and what they do not reach: `testing/replica-worlds.ts`. On top of
// that this search does not reach garbage collection (`settle`), checkpoints, `hydrate`, `restore` and
// emission floors across a reload.

type Derive = (replica: ConvergingApply) => unknown;

type Witness = {
  readonly a: number;
  readonly other: number;
  readonly b: number;
  readonly same: string;
  readonly afterA: string;
  readonly afterOther: string;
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

const liveAt =
  (...paths: readonly (readonly string[])[]): Derive =>
  (replica) =>
    paths.map((path) => replica.liveAt(path));

/** The live writes at a path and the register's citation watermarks, as a checkpoint holds them. */
const liveAndWaterAt =
  (path: readonly string[]): Derive =>
  (replica) => {
    const reg = replica
      .checkpoint()
      .find((r) => r.path.join('/') === path.join('/'));
    const water = Object.entries(reg?.water ?? {}).sort(([x], [y]) =>
      x < y ? -1 : 1,
    );
    return { live: replica.liveAt(path), water };
  };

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

const explain = (world: World, w: Witness): string =>
  [
    `a:        ${show(world, w.a)}`,
    `a':       ${show(world, w.other)}`,
    `b:        ${show(world, w.b)}`,
    `f(a) = f(a') = ${w.same}`,
    `f(a + b)  = ${w.afterA}`,
    `f(a' + b) = ${w.afterOther}`,
  ].join('\n');

/** Searches generated worlds for a break of the rule; returns the shrunk one, or `null`. */
const search = (
  rules: Rules,
  derive: Derive,
  numRuns: number,
): Found<Witness> | null =>
  searchWorlds(rules, (world) => findWitness(world, derive), numRuns);

const merges = (rules: Rules, derive: Derive, numRuns = 5000): void => {
  const found = search(rules, derive, numRuns);
  expect(found && explain(found.world, found.witness)).toBeNull();
};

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
const [SET_LEAF, DROP_LEAF, SET_RECORD_TO_SCALAR] = [0, 1, 2];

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

    it('pinned: in two worlds the same live writes on both sides merge to different values, and only the watermark tells the worlds apart', () => {
      const rest = [
        deliver(2, 1),
        write(2, SET_RECORD_TO_SCALAR, 0),
        write(2, SET_LEAF, 9),
      ];
      const seen = run(
        [write(0, SET_LEAF, 1), deliver(1, 0), write(1, DROP_LEAF, 0), ...rest],
        TREE,
      );
      const unseen = run(
        [write(0, SET_LEAF, 1), write(1, DROP_LEAF, 0, 1), ...rest],
        TREE,
      );
      // the delete cites the leaf write in one world only; every other envelope is the same in both
      expect(seen.envs[1].ops[0].cites).toHaveLength(1);
      expect(unseen.envs[1].ops[0].cites).toHaveLength(0);
      expect(unseen.envs[0]).toEqual(seen.envs[0]);
      expect(unseen.envs.slice(2)).toEqual(seen.envs.slice(2));

      // one replica holds the last write with its whole past, the other holds the leaf write alone
      const [last, lastUnseen, leaf] = [0b1111, 0b1110, 0b0001];
      expect(closedSets(seen)).toEqual(expect.arrayContaining([last, leaf]));
      expect(closedSets(unseen)).toEqual(
        expect.arrayContaining([lastUnseen, leaf]),
      );
      const live = (world: World, mask: number) =>
        replay(world, mask).liveUnder([]);
      expect(live(unseen, lastUnseen)).toEqual(live(seen, last));
      expect(live(unseen, leaf)).toEqual(live(seen, leaf));

      const read = valueAt(['s', 't']);
      expect(read(replay(seen, last | leaf))).toBe(9);
      expect(read(replay(unseen, lastUnseen | leaf))).toBe(1);

      const water = liveAndWaterAt(['s', 't']);
      expect(water(replay(unseen, lastUnseen))).not.toEqual(
        water(replay(seen, last)),
      );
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
  describe('when a delivery can skip what a write was written over', () => {
    const FLAT_GAPS: Rules = { ...FLAT, gaps: true };

    it('builds worlds with states that lack the past of a write, some of them written from', () => {
      let worlds = 0;
      let skipped = 0;
      let chained = 0;
      fc.assert(
        fc.property(stepsFor(FLAT_GAPS), (steps) => {
          const world = run(steps, FLAT_GAPS);
          worlds++;
          const open = world.past.some((held, i) =>
            world.past.some(
              (earlier, j) =>
                j < i && held & (1 << j) && (earlier & held) !== earlier,
            ),
          );
          if (open) skipped++;
          if (world.past.some((held) => held !== 0)) chained++;
        }),
        { numRuns: 400, seed: SEED },
      );
      // most worlds hold a state without a write's past; in fewer a writer itself wrote from one
      expect(chained / worlds).toBeGreaterThan(0.6);
      expect(skipped / worlds).toBeGreaterThan(0.1);
    });

    it('the winning write, with its stamp, still merges on its own', () => {
      merges(FLAT_GAPS, winnerAt(['x']), 2000);
    });

    it('the live writes of the register no longer do', () => {
      expect(search(FLAT_GAPS, liveAt(['x']), 1500)).not.toBeNull();
    });

    it('pinned: a write held without the write it replaced hides what that one had retired', () => {
      const world = run(
        [
          write(0, SET_X, 1),
          deliver(1, 0),
          write(1, SET_X, 2),
          deliver(2, 1),
          write(2, SET_X, 3),
        ],
        FLAT_GAPS,
      );
      expect(world.envs[2].ops[0].cites).toEqual([
        { origin: 'o1', hlc: { p: 2, l: 0 } },
      ]);
      expect(parts(world, liveAt(['x']), 0b110, 0b100, 0b001)).toEqual(BREAK);
    });

    // near a tautology: a register moves only by ops at its path, so this checks that the retired
    // writes can be dropped and nothing else
    it('the live writes with the citation watermarks do', () => {
      merges(FLAT_GAPS, liveAndWaterAt(['x']), 2000);
    });

    it('and so they do under a record that can be replaced', () => {
      merges({ ...TREE, gaps: true }, liveAndWaterAt(['s', 't']), 2000);
    });
  });

  describe('when a write is stamped against an earlier view', () => {
    const FLAT_FORKS: Rules = { ...FLAT, forks: true };

    it('builds worlds where a commit leaves a live write uncited', () => {
      let worlds = 0;
      let stale = 0;
      fc.assert(
        fc.property(stepsFor(FLAT_FORKS), (steps) => {
          worlds++;
          if (run(steps, FLAT_FORKS).stale > 0) stale++;
        }),
        { numRuns: 400, seed: SEED },
      );
      expect(stale / worlds).toBeGreaterThan(0.3);
    });

    it('pinned: a commit replaces its own later write without citing it', () => {
      const world = run(
        [write(0, SET_X, 1), stage(0, SET_X, 2), commit(0)],
        FLAT_FORKS,
      );
      expect(world.envs[1].ops[0]).toMatchObject({
        kind: 'set',
        next: 2,
        cites: [],
      });
      expect(replay(world, 0b11).liveAt(['x'])).toMatchObject([{ value: 2 }]);
    });

    it('the winning write, with its stamp, still merges on its own', () => {
      merges(FLAT_FORKS, winnerAt(['x']), 1500);
    });

    it('so do the live writes of the register', () => {
      merges(FLAT_FORKS, liveAt(['x']), 1500);
    });

    it('and the live writes under a record that can be replaced', () => {
      merges({ ...TREE, forks: true }, liveAt(['s', 't']), 1500);
    });

    it('with gaps too: the winning write merges', () => {
      merges({ ...FLAT_FORKS, gaps: true }, winnerAt(['x']), 1500);
    });

    it('with gaps too: the live writes with the citation watermarks merge', () => {
      merges({ ...FLAT_FORKS, gaps: true }, liveAndWaterAt(['x']), 1500);
    });
  });
});
