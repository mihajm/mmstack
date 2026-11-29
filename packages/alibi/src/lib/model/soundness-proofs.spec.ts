/**
 * The claim, checked on random programs and random edits: a test the cache
 * does not run would have produced the result the cache reports, had it run
 * in a full run of the edited tree.
 *
 * Scope. The toy language has modules, classes, top-level state, a registry
 * no rule can see into, files, packages, setup files and a runner with
 * hooks, modifiers, tests that run interleaved and work that outlives its
 * test. The random programs never share a worker between spec files, never
 * give two results on the same inputs and never time out: those rules rest
 * on the pinned cases in the other spec files.
 *
 * A mismatch is the tool's fault unless the program breaks an assumption,
 * and whether it does is decided without the cache (check.ts).
 */
import { compare, runCached, runFull, type Store } from './cache';
import { explain, isolated, standsAlone, step } from './check';
import { editProgram, genProgram, shrink, type GenOptions } from './gen';
import type { Program } from './lang';
import { builds } from './truth';
import { RULES, type Rules } from './units';

const SEEDS = Number(process.env['ALIBI_SEEDS'] ?? 400);
const EDITS = 6;

/** Every test here is one loop over all seeds: the time it may take grows with them. */
vi.setConfig({ testTimeout: Math.max(20_000, SEEDS * 50) });

function unsound(
  before: Program,
  after: Program,
  seed: number,
  kind: string,
): never {
  const small = shrink(
    before,
    after,
    (b, a) => step(b, a, R).verdict.kind === 'unsound',
  );
  const v = step(small.before, small.after, R).verdict;
  throw new Error(
    `seed ${seed}, edit "${kind}"\n${explain(small.before, small.after, v.kind === 'unsound' ? v.diffs : [])}`,
  );
}

/** The rules of the seed in hand: both ways of running some of a file's tests take turns. */
let R: Rules = RULES;

function eachProgram(
  fragment: GenOptions['fragment'],
  visit: (p: Program, seed: number, o: GenOptions) => void,
) {
  for (let seed = 0; seed < SEEDS; seed++) {
    R = { ...RULES, partial: seed % 2 ? 'tests' : 'suites' };
    visit(genProgram(seed, { fragment }), seed, { fragment });
  }
}

describe.each(['direct', 'any'] as const)(
  'the cache against a full run (%s programs)',
  (fragment) => {
    it('a first run reports what a full run reports', () => {
      eachProgram(fragment, (p, seed) => {
        const diffs = compare(runCached(p, new Map(), R).report, runFull(p, R));
        if (diffs.length) throw new Error(`seed ${seed}\n${diffs.join('\n')}`);
      });
    });

    it('with nothing changed, only tests without a reusable result run, and the report is the same', () => {
      eachProgram(fragment, (p, seed) => {
        const first = runCached(p, new Map(), R);
        const second = runCached(p, first.store, R);
        for (const [spec, r] of second.report) {
          const rec = first.store.get(spec)!;
          if (rec.uncacheable) continue;
          const again = r.ran.filter(
            (id) =>
              rec.tests[id]?.result !== undefined &&
              !r.pulled.includes(id) &&
              !rec.groups.flat().includes(id) &&
              !second.store.get(spec)!.groups.flat().includes(id) &&
              !rec.wholeFile &&
              !second.store.get(spec)!.pinned,
          );
          if (again.length && isolated(p, first.store, R))
            throw new Error(
              `seed ${seed}: ${spec} ran ${again.join(', ')} again`,
            );
        }
        const diffs = compare(second.report, runFull(p, R));
        if (diffs.length) throw new Error(`seed ${seed}\n${diffs.join('\n')}`);
      });
    });

    it('after one edit, every reported result is the full run result', () => {
      let cachedWhileChanged = 0;
      eachProgram(fragment, (before, seed, o) => {
        const store = runCached(before, new Map(), R).store;
        const was = runFull(before, R);
        for (let e = 0; e < EDITS; e++) {
          const { p: after, kind } = editProgram(before, seed * 31 + e, o);
          const { verdict } = step(before, after, R, store);
          if (verdict.kind === 'unsound') unsound(before, after, seed, kind);
          if (verdict.kind !== 'sound' || verdict.ran === verdict.total)
            continue;
          const now = runFull(after, R);
          const moved = [...now].some(([spec, r]) =>
            [...r.tests].some(
              ([id, t]) =>
                JSON.stringify(was.get(spec)?.tests.get(id)) !==
                JSON.stringify(t),
            ),
          );
          if (moved) cachedWhileChanged++;
        }
      });
      expect(cachedWhileChanged).toBeGreaterThan(SEEDS / 4);
    });

    it('over a history of edits, with the store carried from step to step', () => {
      eachProgram(fragment, (start, seed, o) => {
        let tree = start;
        let store: Store = runCached(start, new Map(), R).store;
        for (let e = 0; e < 5; e++) {
          const { p: next, kind } = editProgram(tree, seed * 131 + e, o);
          const out = step(tree, next, R, store);
          if (out.verdict.kind === 'unsound') {
            throw new Error(
              `seed ${seed}, step ${e}, edit "${kind}" (store carried over)\n${explain(tree, next, out.verdict.diffs)}`,
            );
          }
          if (out.verdict.kind === 'assumption') break;
          tree = next;
          store = out.store;
        }
      });
    });

    it('a run leaves a store that asks for nothing more on the same tree', () => {
      eachProgram(fragment, (before, seed, o) => {
        const store = runCached(before, new Map(), R).store;
        const { p: after } = editProgram(before, seed * 17, o);
        const once = runCached(after, store, R);
        const twice = runCached(after, once.store, R);
        for (const [spec, r] of twice.report) {
          const rec = once.store.get(spec)!;
          if (rec.uncacheable) continue;
          const again = r.ran.filter(
            (id) =>
              rec.tests[id]?.result !== undefined &&
              !r.pulled.includes(id) &&
              !rec.groups.flat().includes(id) &&
              !twice.store.get(spec)!.groups.flat().includes(id) &&
              !rec.wholeFile &&
              !twice.store.get(spec)!.pinned,
          );
          if (again.length && isolated(after, once.store, R))
            throw new Error(
              `seed ${seed}: ${spec} ran ${again.join(', ')} again`,
            );
        }
      });
    });

    it('an edit to a prose comment or an erased type runs nothing', () => {
      let seen = 0;
      let asserted = 0;
      eachProgram(fragment, (before, seed, o) => {
        const store = runCached(before, new Map(), R).store;
        for (let e = 0; e < 40; e++) {
          const { p: after, kind } = editProgram(before, seed * 53 + e, o);
          if (kind !== 'inert') continue;
          seen++;
          const second = runCached(after, store, R);
          const fresh = [...second.report].flatMap(([spec, r]) => {
            const was = store.get(spec);
            const now = second.store.get(spec)!;
            if (!was || was.uncacheable || was.wholeFile || now.wholeFile)
              return [];
            asserted++;
            const grouped = new Set([
              ...was.groups.flat(),
              ...now.groups.flat(),
            ]);
            return r.ran.filter(
              (id) =>
                was.tests[id]?.result !== undefined &&
                !r.pulled.includes(id) &&
                !grouped.has(id),
            );
          });
          if (fresh.length && isolated(before, store, R))
            throw new Error(
              `seed ${seed}: an inert edit ran ${fresh.join(', ')}`,
            );
          if (compare(second.report, runFull(after, R)).length)
            throw new Error(`seed ${seed}: an inert edit changed a result`);
        }
      });
      expect(seen).toBeGreaterThan(SEEDS / 4);
      expect(asserted).toBeGreaterThan(seen / 2);
    });
  },
);

describe('what the assumption is, and where it is not needed', () => {
  it('when tests share state only through top-level bindings, every test stands alone with its group, before and after any edit', () => {
    eachProgram('direct', (before, seed, o) => {
      const first = runCached(before, new Map(), R);
      if (!isolated(before, first.store, R))
        throw new Error(`seed ${seed}: the generated program is not isolated`);
      for (let e = 0; e < EDITS; e++) {
        const { p: after, kind } = editProgram(before, seed * 31 + e, o);
        const out = step(before, after, R, first.store);
        if (out.verdict.kind === 'unsound') unsound(before, after, seed, kind);
        if (!builds(after)) continue;
        if (out.verdict.kind === 'assumption') {
          throw new Error(
            `seed ${seed}, edit "${kind}": the claim needed the assumption in ${out.verdict.where}`,
          );
        }
        if (!isolated(after, out.store, R))
          throw new Error(
            `seed ${seed}, edit "${kind}": not isolated after the edit`,
          );
      }
    });
  });

  it('whole-file mode needs no assumption at all', () => {
    eachProgram('any', (before, seed, o) => {
      const rules = { ...R, wholeFile: true };
      const store = runCached(before, new Map(), rules).store;
      for (let e = 0; e < EDITS; e++) {
        const { p: after, kind } = editProgram(before, seed * 31 + e, o);
        if (!builds(after)) continue;
        const second = runCached(after, store, rules);
        const diffs = compare(second.report, runFull(after, rules));
        if (diffs.length)
          throw new Error(`seed ${seed}, edit "${kind}"\n${diffs.join('\n')}`);
      }
    });
  });

  it('the generator reaches programs that break the assumption, so the sorting of mismatches is exercised', () => {
    let broken = 0;
    eachProgram('any', (p) => {
      if (!isolated(p, runCached(p, new Map(), R).store, R)) broken++;
    });
    expect(broken).toBeGreaterThan(0);
  });
});

describe('the sorting of a mismatch takes nothing from the cache', () => {
  it("with state groups off, the mismatches are the tool's fault, not the program's", () => {
    let unsoundSteps = 0;
    let excused = 0;
    for (let seed = 0; seed < Math.min(SEEDS, 400); seed++) {
      const o: GenOptions = { fragment: 'direct' };
      const rules: Rules = { ...RULES, stateGroups: 'off' };
      const before = genProgram(seed, o);
      const store = runCached(before, new Map(), rules).store;
      for (let e = 0; e < EDITS; e++) {
        const { p: after } = editProgram(before, seed * 31 + e, o);
        const { verdict } = step(before, after, rules, store);
        if (verdict.kind === 'unsound') unsoundSteps++;
        if (verdict.kind === 'assumption' && builds(after)) excused++;
      }
    }
    expect(unsoundSteps).toBeGreaterThan(0);
    expect(excused).toBe(0);
  });

  it('a program of the by-name fragment always stands alone by the independent check', () => {
    eachProgram('direct', (p, seed) => {
      for (const spec of p.specs)
        if (!standsAlone(p, spec, R))
          throw new Error(`seed ${seed}: ${spec} does not stand alone`);
    });
  });
});
