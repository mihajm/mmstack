/** Random histories for the shared-records model: work that mostly ends in a run, branches, merges, forgeries. */
import fc from 'fast-check';
import {
  BRANCHES,
  setId,
  setLine,
  type Op,
  type Path,
  type TestDef,
  type Tree,
  type World,
} from './share';

const testPath = fc.constantFrom<Exclude<Path, 's'>>('a', 'b', 'c', 'd');
const testDef = (id: string, deletable: boolean): fc.Arbitrary<TestDef> =>
  fc.record({
    id: fc.constant(id),
    root: testPath,
    next: testPath,
    fn: fc.integer({ min: 0, max: 100 }),
    flaky: fc.integer({ min: 0, max: 4 }).map((n) => n === 0),
    deletable: fc.constant(deletable),
    wobbly: fc.integer({ min: 0, max: 4 }).map((n) => n === 0),
  });
const world: fc.Arbitrary<World> = fc
  .tuple(
    testDef('t0', false),
    testDef('t1', false),
    testDef('t2', true),
    fc.option(testPath, { nil: undefined }),
  )
  .map(([t0, t1, t2, couple]) =>
    couple === undefined
      ? { tests: [t0, t1, t2] }
      : { tests: [t0, t1, t2], couple },
  );
const value = fc.integer({ min: 0, max: 2 });
const tree: fc.Arbitrary<Tree> = fc.record({
  a: value,
  b: value,
  c: value,
  d: value,
  s: value,
});
const branch = fc.integer({ min: 0, max: BRANCHES - 1 });

const testValuePath = fc.constantFrom<Path>(
  'a',
  'b',
  'c',
  'd',
  'a',
  'b',
  'c',
  'd',
  's',
);
const edit = fc.record({
  k: fc.constant('edit' as const),
  b: branch,
  p: testValuePath,
  v: value,
});
const machine = fc.constantFrom(0 as const, 1 as const);
const coins = fc.integer({ min: 0, max: 7 });
const wobbles = fc.integer({ min: 0, max: 7 });
const blind = fc.integer({ min: 0, max: 7 }).map((n) => n === 0);
const runOn = (b: number) =>
  fc.record({
    k: fc.constant('run' as const),
    b: fc.constant(b),
    machine,
    coins,
    wobbles,
    blind,
  });
const honestRun = branch.chain(runOn);
const merge = fc.record({
  k: fc.constant('merge' as const),
  from: branch,
  into: branch,
  choice: fc.nat(),
});

/** Work on a branch: a few edits, then the gate. Most work ends in a run, as when everyone runs it. */
const workOn = (b: number) =>
  fc
    .tuple(
      fc.array(
        fc.record({
          k: fc.constant('edit' as const),
          b: fc.constant(b),
          p: testValuePath,
          v: value,
        }),
        {
          minLength: 1,
          maxLength: 3,
        },
      ),
      fc.option(runOn(b), { freq: 5, nil: undefined }),
    )
    .map(([edits, r]): Op[] => (r ? [...edits, r] : edits));
const work = branch.chain(workOn);
const branchOff = fc
  .tuple(branch, branch)
  .chain(([from, to]) =>
    fc
      .tuple(fc.constant<Op>({ k: 'fork', from, to }), workOn(to))
      .map(([f, w]): Op[] => [f, ...w]),
  );
const land = merge.chain((m) =>
  fc
    .option(runOn(m.into), { freq: 2, nil: undefined })
    .map((r): Op[] => (r ? [m, r] : [m])),
);

export const honestOp: fc.Arbitrary<Op[]> = fc.oneof(
  { arbitrary: work, weight: 5 },
  { arbitrary: branchOff, weight: 3 },
  { arbitrary: land, weight: 4 },
  { arbitrary: edit.map((e): Op[] => [e]), weight: 1 },
  { arbitrary: honestRun.map((r): Op[] => [r]), weight: 1 },
  { arbitrary: branch.map((b): Op[] => [{ k: 'clear', b }]), weight: 1 },
);

const forgedPaths = fc
  .tuple(testPath, fc.option(testPath, { nil: undefined }))
  .map(([p, q]) => [...new Set<Path>([p, ...(q ? [q] : []), 's'])].sort());
const testId = fc.constantFrom('t0', 't1', 't2');
const forgedLine = fc.oneof(
  fc
    .tuple(
      testId,
      forgedPaths,
      fc.array(value, { minLength: 3, maxLength: 3 }),
      fc.constantFrom('pass', 'fail'),
      fc.constantFrom('', 't0,t1'),
    )
    .map(
      ([t, paths, vs, r, u]) =>
        `res|${t}|${setId(paths)}|${paths.map((_, i) => vs[i]).join(',')}|${r}|${u}`,
    ),
  forgedPaths.map((paths) => setLine(paths)),
  fc
    .tuple(value, fc.boolean())
    .map(([v, all]) => `roster|d=${v}|${all ? 't0,t1,t2' : 't0,t1'}`),
  fc.constant('pin'),
  testId.map((t) => `flaky|${t}`),
);
const forge = fc.record({
  k: fc.constant('forge' as const),
  b: branch,
  line: forgedLine,
});
const verifiedRun = fc.record({
  k: fc.constant('run' as const),
  b: branch,
  machine,
  coins,
  wobbles,
  verify: fc.nat(),
});
export const verifyingOp: fc.Arbitrary<Op[]> = fc.oneof(
  { arbitrary: honestOp, weight: 5 },
  { arbitrary: verifiedRun.map((r): Op[] => [r]), weight: 2 },
);
const forgeFlip = fc.record({
  k: fc.constant('forgeFlip' as const),
  b: branch,
  at: fc.nat(),
});
/** An outsider turns a result on a branch, and a verified run follows there. */
const flipThenVerify = fc
  .tuple(forgeFlip, machine, coins, fc.nat())
  .map(([f, m, c, v]): Op[] => [
    f,
    { k: 'run', b: f.b, machine: m, coins: c, verify: v },
  ]);
export const forgingOp: fc.Arbitrary<Op[]> = fc.oneof(
  { arbitrary: honestOp, weight: 5 },
  { arbitrary: verifiedRun.map((r): Op[] => [r]), weight: 2 },
  { arbitrary: forge.map((f): Op[] => [f]), weight: 2 },
  { arbitrary: flipThenVerify, weight: 3 },
);

export const history = (op: fc.Arbitrary<Op[]>) =>
  fc.record({
    world,
    start: tree.map((t) => ({ ...t, s: 0 })),
    ops: fc.array(op, { minLength: 4, maxLength: 24 }).map((xs) => xs.flat()),
  });

export type History = { world: World; start: Tree; ops: Op[] };
