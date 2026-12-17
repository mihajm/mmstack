/**
 * The properties of records shared through git (`_alibi-share-model.md` section 3), over random histories of
 * edits, runs, forks, merges and clears, with and without `verify` and forged lines. The checks read the store's
 * lines with their own parser, not the model's, except where the model's decision is the thing judged. Each
 * rule's switch must break a property, each option the charter rejected must break one, and each of P6's
 * preconditions must be shown needed.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  forgingOp,
  history,
  honestOp,
  verifyingOp,
  type History,
} from './share.gen';
import {
  decide,
  exists,
  play,
  possible,
  run,
  setId,
  setLine,
  truth,
  type Commit,
  type Event,
  type Op,
  type Path,
  type Store,
  type Switches,
  type TestDef,
  type Tree,
  type World,
} from './share';

const SEEDS = Number(process.env['ALIBI_SEEDS'] ?? 1000);
const KILL_SEEDS = SEEDS * 10;

type RunEvent = Extract<Event, { k: 'run' }>;

const clear = (tree: Tree) => tree.s !== 2;
const key = (paths: string[], tree: Tree) =>
  [...new Set(paths)]
    .sort()
    .map((p) => `${p}=${tree[p as Path]}`)
    .join(',');

/** The verifier's own reading: a test's result lines whose set line exists and whose values match `tree`. */
function holding(
  store: Store,
  tree: Tree,
  test: string,
): { results: Set<string>; lines: string[] } {
  const fields = [...store].map((l) => l.split('|'));
  const sets = new Map(
    fields.filter((f) => f[0] === 'set').map((f) => [f[1]!, f[2]!]),
  );
  const lines: string[] = [];
  const results = new Set<string>();
  for (const f of fields) {
    if (f[0] !== 'res' || f[1] !== test) continue;
    const names = sets.get(f[2]!);
    if (names === undefined) continue;
    const values = names
      .split(',')
      .sort()
      .map((p) => tree[p as Path])
      .join(',');
    if (values !== f[3]) continue;
    results.add(f[4]!);
    lines.push(f.join('|'), `set|${f[2]}|${names}`);
  }
  return { results, lines };
}

const marked = (s: Store, t: string) => s.has(`flaky|${t}`);
const rosterOf = (s: Store, tree: Tree) =>
  [...s]
    .map((l) => l.split('|'))
    .filter((f) => f[0] === 'roster' && f[1] === `d=${tree.d}`)
    .map((f) => f[2]!.split(','));
const inUnit = (w: World, t: TestDef) =>
  w.couple !== undefined &&
  (t.id === w.tests[0]!.id || t.id === w.tests[1]!.id);
const unitBound = (w: World, tree: Tree, t: TestDef) =>
  inUnit(w, t) && tree[w.couple!] % 2 === 1;
const stateOn = (w: World, t: TestDef, tree: Tree) => {
  const paths: string[] = [t.root, 's'];
  if (tree[t.root] % 2 === 1) paths.push(t.next);
  if (inUnit(w, t)) paths.push(w.couple!);
  return key(paths, tree);
};

/** The verifier's own answer to "this store lets that test reuse a result here". */
function reuses(store: Store, tree: Tree, t: TestDef): string | undefined {
  if (marked(store, t.id) || store.has('pin')) return undefined;
  const r = holding(store, tree, t.id).results;
  return r.size === 1 ? [...r][0] : undefined;
}

/** A run that writes: not under `verify`, and some test ran. */
const wrote = (e: RunEvent) =>
  e.input.since === undefined && e.out.ran.size > 0;

type Prop = (h: History, sw: Switches) => string | undefined;

function onEvents(
  h: History,
  sw: Switches,
  f: (e: Event, forged: Set<string>) => string | undefined,
) {
  let bad: string | undefined;
  const forged = new Set<string>();
  play(h.world, h.start, h.ops, sw, (e) => {
    if (e.k === 'forge') forged.add(e.line);
    bad ??= f(e, forged);
  });
  return bad;
}

/** Every reported result, reused or run, is one a full run of the file can give now on this machine. */
const P2: Prop = (h, sw) =>
  onEvents(h, sw, (e) => {
    if (e.k !== 'run') return undefined;
    for (const [id, r] of e.out.report) {
      const t = h.world.tests.find((x) => x.id === id)!;
      if (!possible(h.world, t, e.before.tree, e.input.machine).includes(r))
        return `P2: ${id} reported ${r} at ${JSON.stringify(e.before.tree)} on machine ${e.input.machine}${e.out.decision.reused.has(id) ? ' (reused)' : ' (ran)'}`;
    }
    return undefined;
  });

/** The tests reported are the tests the file has. */
const R0: Prop = (h, sw) =>
  onEvents(h, sw, (e) => {
    if (e.k !== 'run') return undefined;
    const want = h.world.tests
      .filter((t) => exists(t, e.before.tree))
      .map((t) => t.id);
    const got = [...e.out.report.keys()].sort();
    return JSON.stringify(got) === JSON.stringify(want.sort())
      ? undefined
      : `R0: reported ${got.join(',')}, the file has ${want.join(',')}`;
  });

/** Nothing that holds is dropped, but the lines of a test the run marks flaky or that does not exist now. */
const P3: Prop = (h, sw) =>
  onEvents(h, sw, (e) => {
    if (e.k !== 'run' || !wrote(e)) return undefined;
    const tr = e.before.tree;
    const out = e.out.store;
    if (rosterOf(out, tr).length === 0)
      return `P3: no roster line for the current state`;
    for (const t of h.world.tests) {
      if (marked(e.before.store, t.id) && !marked(out, t.id))
        return `P3: dropped flaky|${t.id}`;
      if (!exists(t, tr) || marked(out, t.id)) continue;
      for (const l of holding(e.before.store, tr, t.id).lines)
        if (!out.has(l)) return `P3: dropped holding ${l}`;
    }
    return undefined;
  });

const inputOf = (e: RunEvent) => ({ ...e.input, since: undefined });

/** Forged lines can only make tests run: what the forged run reuses, the run without them reuses the same. */
const P4: Prop = (h, sw) =>
  onEvents(h, sw, (e, forged) => {
    if (e.k !== 'run' || e.input.since === undefined) return undefined;
    const since = e.input.since;
    const clean = new Set(
      [...e.before.store].filter((l) => since.has(l) || !forged.has(l)),
    );
    const other = run(h.world, clean, e.before.tree, e.input, sw);
    for (const [id, r] of e.out.decision.reused)
      if (other.decision.reused.get(id) !== r)
        return `P4: ${id} reused ${r} with forged lines, ${other.decision.reused.get(id) ?? 'ran'} without`;
    return undefined;
  });

let namedChecks = 0;
/** Every forged line added since `since` that an honest run here would not write is named. */
const P4named: Prop = (h, sw) =>
  onEvents(h, sw, (e, forged) => {
    if (e.k !== 'run' || e.input.since === undefined) return undefined;
    const since = e.input.since;
    const trusted = new Set(
      [...e.before.store].filter((l) => since.has(l) || l.startsWith('flaky|')),
    );
    const honest = run(h.world, trusted, e.before.tree, inputOf(e), sw);
    for (const l of e.before.store) {
      if (
        !forged.has(l) ||
        since.has(l) ||
        l.startsWith('flaky|') ||
        l === 'pin' ||
        honest.store.has(l)
      )
        continue;
      namedChecks++;
      if (!e.out.named.includes(l)) return `P4: forged ${l} not named`;
    }
    return undefined;
  });

const sameSet = (a: Store, b: Store) =>
  a.size === b.size && [...a].every((l) => b.has(l));

/** A second run writes nothing; but a run that pinned the file makes the next run all of it, which may find flips. */
const P5: Prop = (h, sw) =>
  onEvents(h, sw, (e) => {
    if (e.k !== 'run' || !wrote(e)) return undefined;
    if (e.after.store.has('pin') && !e.before.store.has('pin'))
      return undefined;
    const again = run(h.world, e.after.store, e.after.tree, inputOf(e), sw);
    return sameSet(again.store, e.after.store) && again.unchanged
      ? undefined
      : `P5: a second run wrote ${[...again.store].sort().join(' ')}`;
  });

/** Purity: a run in which no test ran writes nothing, but the roster line when it collected the file. */
const P5quiet: Prop = (h, sw) =>
  onEvents(h, sw, (e) => {
    if (e.k !== 'run' || e.out.ran.size > 0) return undefined;
    const added = [...e.out.store].filter((l) => !e.before.store.has(l));
    const lost = [...e.before.store].filter((l) => !e.out.store.has(l));
    return lost.length === 0 && added.every((l) => l.startsWith('roster|'))
      ? undefined
      : `P5: a run where nothing ran wrote ${added.join(' ')} and dropped ${lost.join(' ')}`;
  });

/**
 * A merge may drop a set line a result names: every reuse is then still one the world gives. (Dropping one can
 * add a reuse: the result it supported may have been the one that disagreed.)
 */
const SETS: Prop = (h, sw) =>
  onEvents(h, sw, (e) => {
    if (e.k !== 'run') return undefined;
    for (const l of e.before.store) {
      if (!l.startsWith('set|')) continue;
      const without = new Set([...e.before.store].filter((x) => x !== l));
      const d = decide(h.world, without, e.before.tree, sw);
      for (const [id, r] of d.reused) {
        const t = h.world.tests.find((x) => x.id === id)!;
        if (!possible(h.world, t, e.before.tree, e.input.machine).includes(r))
          return `SETS: dropping ${l} let ${id} reuse ${r}, which the world does not give`;
      }
    }
    return undefined;
  });

/** S1 b: a change to what decides the roster runs only what changed; the other tests are reused. */
const L2: Prop = (h, sw) =>
  onEvents(h, sw, (e) => {
    if (e.k !== 'run' || !wrote(e) || !clear(e.before.tree) || e.input.blind)
      return undefined;
    const tr = e.after.tree;
    if (tr.d === 0) return undefined;
    const moved: Tree = { ...tr, d: tr.d === 1 ? 2 : 1 };
    const again = run(h.world, e.after.store, moved, inputOf(e), sw);
    if (e.after.store.has('pin')) return undefined;
    for (const t of h.world.tests) {
      if (
        !exists(t, moved) ||
        marked(e.after.store, t.id) ||
        inUnit(h.world, t)
      )
        continue;
      if (holding(e.after.store, moved, t.id).results.size !== 1) continue;
      if (!again.decision.reused.has(t.id))
        return `L2: ${t.id} runs after only the roster changed`;
    }
    return undefined;
  });

/** Liveness: after a run that wrote, in a clear state and seeing every read, the same run again reuses every unmarked test. */
const L1: Prop = (h, sw) =>
  onEvents(h, sw, (e) => {
    if (e.k !== 'run' || !wrote(e) || !clear(e.before.tree) || e.input.blind)
      return undefined;
    if (e.after.store.has('pin')) return undefined;
    const again = run(h.world, e.after.store, e.after.tree, inputOf(e), sw);
    for (const t of h.world.tests)
      if (
        exists(t, e.after.tree) &&
        !marked(e.after.store, t.id) &&
        !(
          unitBound(h.world, e.after.tree, t) &&
          h.world.tests.slice(0, 2).some((u) => marked(e.after.store, u.id))
        ) &&
        !again.decision.reused.has(t.id)
      )
        return `L1: ${t.id} runs again on an unchanged clear tree`;
    return undefined;
  });

/** A test the world never makes flaky, whose reads never vary, is never marked flaky. */
const M1: Prop = (h, sw) =>
  onEvents(h, sw, (e) => {
    if (e.k !== 'run') return undefined;
    for (const t of h.world.tests)
      if (!t.flaky && !t.wobbly && marked(e.out.store, t.id))
        return `M1: steady ${t.id} marked flaky`;
    return undefined;
  });

/** P6, over the lines the merge must keep: each a side added since the base, or one both sides hold. */
const mergeable =
  (need: { added: boolean; clean: boolean }): Prop =>
  (h, sw) =>
    onEvents(h, sw, (e) => {
      if (e.k !== 'merge') return undefined;
      if (need.clean && e.conflicted) return undefined;
      const m = e.after.tree;
      if (!clear(m)) return undefined;
      const sides = [e.ours, e.theirs];

      if (e.after.store.has('pin')) return undefined;
      const got = decide(h.world, e.after.store, m);
      for (const t of h.world.tests) {
        if (!exists(t, m) || t.wobbly || inUnit(h.world, t)) continue;
        if (sides.some((s) => marked(s.store, t.id))) continue;
        const results = sides.flatMap((s) => {
          if (
            s.tree.d !== m.d ||
            stateOn(h.world, t, s.tree) !== stateOn(h.world, t, m)
          )
            return [];
          const r = reuses(s.store, s.tree, t);
          if (r === undefined) return [];
          const other = s === e.ours ? e.theirs : e.ours;
          const needed = [...holding(s.store, s.tree, t.id).lines];
          const kept = (l: string) =>
            !e.base.store.has(l) || other.store.has(l);
          if (need.added && !needed.every(kept)) return [];
          return [r];
        });
        if (results.length === 0 || new Set(results).size > 1) continue;
        if (holding(e.after.store, m, t.id).results.size > 1) continue;
        if (!got.reused.has(t.id))
          return `P6: ${t.id} reused on a side at its state but runs after the merge (base ${e.base.id}, sides ${e.ours.id}, ${e.theirs.id})`;
      }
      return undefined;
    });
const P6 = mergeable({ added: true, clean: false });

/** What accumulates: after a run that wrote, one roster line, and every result line holds now. */
const P7: Prop = (h, sw) =>
  onEvents(h, sw, (e) => {
    if (e.k !== 'run' || !wrote(e)) return undefined;
    const tr = e.before.tree;
    const fields = [...e.out.store].map((l) => l.split('|'));
    const rosters = fields.filter((f) => f[0] === 'roster');
    if (rosters.length !== 1) return `P7: ${rosters.length} roster lines`;
    if (fields.filter((f) => f[0] === 'unit').length > 1)
      return `P7: more than one unit line`;
    const named = new Set(
      fields.filter((f) => f[0] === 'res').map((f) => f[2]),
    );
    for (const f of fields)
      if (f[0] === 'set' && !named.has(f[1]))
        return `P7: a set no result names ${f.join('|')}`;
    for (const t of h.world.tests) {
      const mine = fields.filter((f) => f[1] === t.id && f[0] === 'res');
      if (!exists(t, tr) && mine.length > 0)
        return `P7: lines of a deleted test ${t.id}`;
      if (marked(e.out.store, t.id) && mine.length > 0)
        return `P7: a flaky test keeps result lines`;
      const live = new Set(holding(e.out.store, tr, t.id).lines);
      for (const f of mine)
        if (!live.has(f.join('|'))) return `P7: a stale line ${f.join('|')}`;
    }
    return undefined;
  });

/**
 * A test seen giving two results on one state is never reused again downstream, nor while results disagree.
 * `alibi clear` forgets what it clears: downstream of a clear, and across a merge with a branch that cleared
 * since the base, flips seen up to the base no longer count (Miha, Q3 b).
 */
const flipsStay =
  (clearForgets: boolean): Prop =>
  (h, sw) => {
    const seen = new Map<Commit, Set<string>>();
    const ancestorsOf = (c: Commit): Set<Commit> => {
      const out = new Set<Commit>();
      const todo = [c];
      while (todo.length > 0) {
        const x = todo.pop()!;
        if (out.has(x)) continue;
        out.add(x);
        todo.push(...x.parents);
      }
      return out;
    };
    const clearedSince = (tip: Commit, base: Commit) => {
      const before = ancestorsOf(base);
      return [...ancestorsOf(tip)].some(
        (c) => c.cleared === true && !before.has(c),
      );
    };
    const of = (c: Commit): Set<string> => {
      const hit = seen.get(c);
      if (hit) return hit;
      const out = new Set<string>();
      if (!clearForgets || c.cleared !== true)
        for (const p of c.parents) for (const t of of(p)) out.add(t);
      seen.set(c, out);
      return out;
    };
    return onEvents(h, sw, (e) => {
      if (e.k === 'forge') return undefined;
      if (e.k === 'merge') {
        const base = of(e.base);
        const out = new Set<string>();
        for (const [side, other] of [
          [e.ours, e.theirs],
          [e.theirs, e.ours],
        ] as const)
          for (const t of of(side))
            if (!(clearForgets && base.has(t) && clearedSince(other, e.base)))
              out.add(t);
        seen.set(e.after, out);
        return undefined;
      }
      const tr = e.before.tree;
      const flipped = of(e.before);
      const mine = new Set(flipped);
      for (const t of h.world.tests) {
        if (!exists(t, tr)) continue;
        const results = new Set(holding(e.before.store, tr, t.id).results);
        const disagree = results.size > 1;
        if (e.out.decision.reused.has(t.id)) {
          if (flipped.has(t.id))
            return `P8: ${t.id} reused after a flip was seen upstream`;
          if (disagree)
            return `P8: ${t.id} reused while its holding results disagree`;
        }
        const r = e.out.ran.get(t.id);
        if (r !== undefined) results.add(r);
        if (results.size > 1 && e.input.since === undefined) mine.add(t.id);
      }
      seen.set(e.after, mine);
      return undefined;
    });
  };

const P8 = flipsStay(true);

const holds = (
  p: Prop,
  op: fc.Arbitrary<Op[]>,
  sw: Switches = {},
  numRuns = SEEDS,
) =>
  fc.check(
    fc.property(history(op), (h) => p(h, sw) === undefined),
    { numRuns },
  );
const failure = (
  p: Prop,
  op: fc.Arbitrary<Op[]>,
  sw: Switches = {},
  numRuns = SEEDS,
) => {
  const r = holds(p, op, sw, numRuns);
  return r.failed ? p(r.counterexample![0] as History, sw) : undefined;
};
const found = (p: Prop, op: fc.Arbitrary<Op[]>, sw: Switches = {}) =>
  failure(p, op, sw, KILL_SEEDS);

const CLAIMED: Record<string, Prop> = {
  P2,
  R0,
  P3,
  P5,
  P5quiet,
  P6,
  P7,
  P8,
  L1,
  L2,
  M1,
  SETS,
};

describe('records shared through git: the properties hold', () => {
  for (const [family, op] of [
    ['honest', honestOp],
    ['honest with verified runs', verifyingOp],
  ] as const)
    for (const [name, p] of Object.entries(CLAIMED))
      it(`${name} over ${family} histories`, () => {
        expect(failure(p, op)).toBeUndefined();
      });

  it('P4 over histories with forged lines and verified runs', () => {
    expect(failure(P4, forgingOp)).toBeUndefined();
  });

  it('P4: every forged line an honest run would not write is named, and the case is reached', () => {
    namedChecks = 0;
    expect(failure(P4named, forgingOp)).toBeUndefined();
    expect(namedChecks).toBeGreaterThan(SEEDS / 50);
  });
});

describe('each rule carries weight: its switch breaks a property', () => {
  const cases: [string, Switches, Prop, fc.Arbitrary<Op[]>][] = [
    ['R1 holds', { noHolds: true }, P2, honestOp],
    ['R2 the mark', { ignoreMark: true }, P8, honestOp],
    ['R2 agreement', { noAgree: true }, P8, honestOp],
    ['R2 a unit runs whole', { splitUnits: true }, P2, honestOp],
    ['R3 flip', { noFlip: true }, P8, honestOp],
    ['R4 keyed roster', { unkeyedRoster: true }, R0, honestOp],
    [
      'R4 a collected file is decided test by test (S1 b)',
      { collectRunsAll: true },
      L2,
      honestOp,
    ],
    [
      'R1 a result holds only with its set line',
      { setOptional: true },
      SETS,
      honestOp,
    ],
    ['R5 opaque writes no result', { writeOpaque: true }, P2, honestOp],
    ['R5 a blind run writes no result', { writeBlind: true }, P2, honestOp],
    [
      'R6 a result line keys the file facts',
      { noFileInDeps: true },
      P2,
      honestOp,
    ],
    ['R7 drops stale lines (A3)', { keepStale: true }, P7, honestOp],
    ['R7 keeps what holds (A4)', { onlyRan: true }, P3, honestOp],
    [
      'R7 a flaky test keeps only its mark',
      { keepFlakyLines: true },
      P7,
      honestOp,
    ],
    [
      'R7 a run where nothing ran writes nothing',
      { rewriteAlways: true },
      P5quiet,
      honestOp,
    ],
    ['R8 verify', { trustAll: true }, P4, forgingOp],

    [
      'R8 a line not believed still stops a reuse',
      { unbelievedBlocksNot: true },
      P8,
      verifyingOp,
    ],
    [
      'R8 verify names every added line it does not produce',
      { looseVerify: true },
      P4named,
      forgingOp,
    ],
    [
      'union, not regenerate on conflict (A1a)',
      { dropOnConflict: true },
      P6,
      honestOp,
    ],
    ['union, not one side whole (A1b)', { oneSide: true }, P6, honestOp],
  ];
  for (const [name, sw, p, op] of cases)
    it(name, () => {
      expect(found(p, op, sw)).toBeDefined();
    });
});

const T0: Tree = { a: 0, b: 0, c: 0, d: 1, s: 0 };
const steady = (
  id: string,
  root: TestDef['root'],
  fn: number,
  more: Partial<TestDef> = {},
): TestDef => ({
  id,
  root,
  next: 'b',
  fn,
  flaky: false,
  deletable: false,
  wobbly: false,
  ...more,
});
const flakyT0: World = {
  tests: [
    steady('t0', 'a', 3, { flaky: true }),
    steady('t1', 'c', 20),
    steady('t2', 'c', 37, { deletable: true }),
  ],
};
const GONE_AND_BACK: History = {
  world: {
    tests: [
      steady('t0', 'c', 3),
      steady('t1', 'c', 20),
      steady('t2', 'a', 37, { flaky: true, deletable: true }),
    ],
  },
  start: T0,
  ops: [
    { k: 'fork', from: 0, to: 1 },
    { k: 'run', b: 0, machine: 0, coins: 0 },
    { k: 'run', b: 1, machine: 0, coins: 4 },
    { k: 'merge', from: 1, into: 0, choice: 0 },
    { k: 'run', b: 0, machine: 0, coins: 0 },
    { k: 'edit', b: 0, p: 'd', v: 0 },
    { k: 'run', b: 0, machine: 0, coins: 0 },
    { k: 'edit', b: 0, p: 'd', v: 1 },
    { k: 'run', b: 0, machine: 0, coins: 0 },
    { k: 'run', b: 0, machine: 0, coins: 0 },
  ],
};

/** Two branches saw t0 give two results; one marks it; a third keeps t0's old line; the merge may keep both. */
const markBesideOldLine = (choice: number): History => ({
  world: flakyT0,
  start: T0,
  ops: [
    { k: 'fork', from: 0, to: 1 },
    { k: 'run', b: 0, machine: 0, coins: 0 },
    { k: 'run', b: 1, machine: 0, coins: 1 },
    { k: 'fork', from: 0, to: 2 },
    { k: 'merge', from: 1, into: 0, choice: 0 },
    { k: 'run', b: 0, machine: 0, coins: 0 },
    { k: 'edit', b: 2, p: 'c', v: 1 },
    { k: 'run', b: 2, machine: 0, coins: 0 },
    { k: 'merge', from: 2, into: 0, choice },
    { k: 'run', b: 0, machine: 0, coins: 0, verify: 1 },
  ],
});

/** t0 is seen flipping and marked; one branch clears; the merge may drop the mark the other branch kept. */
const clearedAcrossMerge = (choice: number): History => ({
  world: flakyT0,
  start: T0,
  ops: [
    { k: 'fork', from: 0, to: 1 },
    { k: 'run', b: 0, machine: 0, coins: 0 },
    { k: 'run', b: 1, machine: 1, coins: 1 },
    { k: 'merge', from: 1, into: 0, choice: 0 },
    { k: 'run', b: 0, machine: 0, coins: 0 },
    { k: 'fork', from: 0, to: 1 },
    { k: 'clear', b: 1 },
    { k: 'edit', b: 0, p: 'c', v: 1 },
    { k: 'run', b: 0, machine: 0, coins: 0 },
    { k: 'merge', from: 1, into: 0, choice },
    { k: 'run', b: 0, machine: 0, coins: 0 },
    { k: 'run', b: 0, machine: 0, coins: 0 },
  ],
});

describe('Q3 b: a clear forgets marks, also across a merge', () => {
  it('a merge with a branch that cleared can drop the mark the other branch kept, and the test is reused again', () => {
    const dropped = Array.from({ length: 64 }, (_, c) =>
      clearedAcrossMerge(c),
    ).filter((h) => flipsStay(false)(h, {}) !== undefined);
    expect(dropped.length).toBeGreaterThan(0);
    for (const h of dropped) expect(P8(h, {})).toBeUndefined();
  });
});

describe('rules whose histories random runs rarely reach: shown on a pinned history', () => {
  it('R4 two holding roster lines that differ count as none', () => {
    const w: World = {
      tests: [
        steady('t0', 'a', 1),
        steady('t1', 'b', 2),
        steady('t2', 'c', 3, { deletable: true }),
      ],
    };
    const honest = run(w, new Set(), T0, { machine: 0, coins: 0 }).store;
    const store = new Set([...honest, 'roster|d=1|t0,t2']);
    const h: History = { world: w, start: T0, ops: [] };
    const report = (sw: Switches) =>
      [...run(w, store, T0, { machine: 0, coins: 0 }, sw).report.keys()].sort();
    expect(report({})).toEqual(['t0', 't1', 't2']);
    expect(report({ firstRoster: true })).not.toEqual(['t0', 't1', 't2']);
    expect(h.ops).toEqual([]);
  });

  it('R8 every mark is believed', () => {
    const kept = Array.from({ length: 64 }, (_, c) =>
      markBesideOldLine(c),
    ).filter((h) => {
      let merged: Store | undefined;
      play(h.world, h.start, h.ops, {}, (e) => {
        if (e.k === 'merge') merged = e.after.store;
      });
      return (
        merged!.has('flaky|t0') && holding(merged!, T0, 't0').results.size > 0
      );
    });
    expect(kept.length).toBeGreaterThan(0);
    for (const h of kept) {
      expect(P8(h, {})).toBeUndefined();
      expect(P8(h, { sinceMarks: true })).toBeDefined();
    }
  });

  it('R7 a gone test keeps its mark: carried by the pin, which stays', () => {
    expect(P8(GONE_AND_BACK, {})).toBeUndefined();
    expect(P8(GONE_AND_BACK, { dropGoneMarks: true })).toBeUndefined();
  });
});

describe('P6 needs each of its preconditions', () => {
  it('a line the merge need not keep: a stale line in the base is dropped by the side that ran past it', () => {
    expect(
      found(mergeable({ added: false, clean: true }), honestOp),
    ).toBeDefined();
  });
});

const runsOf = (w: World, ops: Op[]) => {
  const evs: RunEvent[] = [];
  const heads = play(w, T0, ops, {}, (e) => {
    if (e.k === 'run') evs.push(e);
  });
  return { evs, heads };
};

describe('pinned: the counterexamples that changed the model', () => {
  it('two machines saw one state give two results: after the merge the test runs and is marked', () => {
    const { heads } = runsOf(flakyT0, [
      { k: 'fork', from: 0, to: 1 },
      { k: 'run', b: 0, machine: 0, coins: 1 },
      { k: 'run', b: 1, machine: 1, coins: 0 },
      { k: 'edit', b: 0, p: 'b', v: 1 },
      { k: 'edit', b: 1, p: 'c', v: 1 },
      { k: 'merge', from: 1, into: 0, choice: 0 },
    ]);
    const h = heads[0]!;
    expect(holding(h.store, h.tree, 't0').results).toEqual(
      new Set(['pass', 'fail']),
    );
    expect(decide(flakyT0, h.store, h.tree).reused.has('t0')).toBe(false);
    expect(
      run(flakyT0, h.store, h.tree, { machine: 0, coins: 0 }).store.has(
        'flaky|t0',
      ),
    ).toBe(true);
  });

  it('a verified run is a gate: it writes nothing', () => {
    const { evs } = runsOf(flakyT0, [
      { k: 'run', b: 0, machine: 0, coins: 0 },
      { k: 'edit', b: 0, p: 'c', v: 1 },
      { k: 'run', b: 0, machine: 0, coins: 1, verify: 1 },
    ]);
    expect(evs[1]!.after.store).toBe(evs[1]!.before.store);
  });

  it('a verified run whose since is older than a mark believes the mark and does not reuse', () => {
    const { evs } = runsOf(flakyT0, [
      { k: 'fork', from: 0, to: 1 },
      { k: 'run', b: 0, machine: 0, coins: 0 },
      { k: 'run', b: 1, machine: 0, coins: 1 },
      { k: 'merge', from: 1, into: 0, choice: 0 },
      { k: 'run', b: 0, machine: 0, coins: 0 },
      { k: 'run', b: 0, machine: 0, coins: 0, verify: 1 },
    ]);
    expect(evs[2]!.after.store.has('flaky|t0')).toBe(true);
    expect(evs[3]!.out.decision.reused.has('t0')).toBe(false);
  });

  it('a flaky test that is deleted and comes back keeps its mark', () => {
    const { evs } = runsOf(GONE_AND_BACK.world, GONE_AND_BACK.ops);
    expect(evs[2]!.after.store.has('flaky|t2')).toBe(true);
    expect(evs[3]!.after.store.has('flaky|t2')).toBe(true);
    expect(evs[5]!.out.decision.reused.has('t2')).toBe(false);
  });

  const one: World = { tests: [steady('t0', 'a', 0)] };
  const main = run(one, new Set(), T0, { machine: 0, coins: 0 }).store;
  const now = truth(one, one.tests[0]!, T0, {
    machine: 0,
    coin: false,
    wobble: false,
    partnerRan: true,
  });

  it('verify: a result keyed by the setup alone, true now, is named (probe A)', () => {
    const lines = [setLine(['s']), `res|t0|${setId(['s'])}|0|${now}|`];
    const v = run(one, new Set([...main, ...lines]), T0, {
      machine: 0,
      coins: 0,
      since: main,
    });
    expect(v.named).toEqual([...lines].sort());
  });

  it('verify: a result line for a state that does not hold yet is named (probe B)', () => {
    const lines = [
      setLine(['a', 'b', 's']),
      `res|t0|${setId(['a', 'b', 's'])}|1,1,0|fail|`,
    ];
    const v = run(one, new Set([...main, ...lines]), T0, {
      machine: 0,
      coins: 0,
      since: main,
    });
    expect(v.named).toEqual([...lines].sort());
  });

  it('in a criss-cross the merge is against the bases merged into one, as git does', () => {
    let base: Commit | undefined;
    play(
      one,
      T0,
      [
        { k: 'fork', from: 0, to: 1 },
        { k: 'edit', b: 0, p: 'a', v: 1 },
        { k: 'run', b: 0, machine: 0, coins: 0 },
        { k: 'edit', b: 1, p: 'a', v: 2 },
        { k: 'run', b: 1, machine: 0, coins: 0 },
        { k: 'fork', from: 0, to: 2 },
        { k: 'merge', from: 1, into: 2, choice: 0 },
        { k: 'merge', from: 0, into: 1, choice: 0 },
        { k: 'edit', b: 2, p: 'b', v: 1 },
        { k: 'edit', b: 1, p: 'c', v: 1 },
        { k: 'merge', from: 1, into: 2, choice: 0 },
      ],
      {},
      (e) => {
        if (e.k === 'merge') base = e.base;
      },
    );
    expect(base!.id).toBe(-1);
    expect(base!.parents.length).toBe(2);
  });
});
