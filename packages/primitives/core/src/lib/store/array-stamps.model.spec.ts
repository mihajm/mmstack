// The model is `testing/array-stamps.model.ts`, with the rules, the promises and the costs in its header.
// The wide sweeps are in `array-stamps.model.nightly.spec.ts`.
import { describe, expect, it } from 'vitest';
import {
  ab,
  at,
  BY_ID,
  caseFails,
  CASES,
  caughtBy,
  closed,
  cutsFail,
  differs,
  faultOf,
  finalOf,
  firstBreak,
  flaws,
  judge,
  listOf,
  MIXES,
  PLANTS,
  play,
  POSITION,
  randomSteps,
  randomWorld,
  Replica,
  replicaOf,
  rng,
  root,
  small,
  STAYS,
  sweep,
  type Env,
  type Stamps,
  type World,
} from './testing/array-stamps.model';

describe('stamps per field for arrays: model', () => {
  it.each(CASES.map((c) => [c[0], c] as const))('%s', (_, c) => {
    expect(caseFails(c)).toBeNull();
  });

  it.each([
    ['position', POSITION],
    ['identity', BY_ID],
  ] as const)(
    'every history of three writes by %s ends at the latest write of each field',
    (_, policy) => {
      const found = small(3, policy);
      expect(found.count).toBeGreaterThan(1000);
      expect(found).toMatchObject({ wrong: 0, todayWasRight: 0 });
      expect(found.wrongToday).toBeGreaterThan(0);
    },
    60_000,
  );

  it('random histories keep the laws, and every replica ends the same', () => {
    expect(sweep(1, 300)).toBeNull();
  }, 120_000);

  it('the laws alone see a start value or a removed field over an edit', () => {
    const name = 'what stays shows a start value over an edit';
    flaws.add(name);
    try {
      for (const [, policy, base, steps] of STAYS)
        expect(judge(play(policy, base, steps))).toContain(
          'a start value over: write 0',
        );
    } finally {
      flaws.clear();
    }
  });

  it.each([
    ['commits by position', 2931],
    ['forks by position', 4803],
    ['forks by identity', 2890],
    ['index writes, overrides and commits by position', 172],
    ['index writes, overrides and commits by position', 27001],
    ['whole lists by position', 45208],
    ['whole lists by identity', 23269],
    ['whole lists by identity', 103810],
    ['whole lists by identity', 201021],
    ['edits by position', 904],
    ['rows by identity', 38],
  ] as const)('%s, seed %i: a history that was red once', (name, seed) => {
    expect(firstBreak(MIXES[name], seed, seed + 1)).toBeNull();
  });

  it.each([
    ['position', POSITION],
    ['identity', BY_ID],
  ] as const)(
    'writes without stamps from before, beside new ones, by %s',
    (_, policy) => {
      for (let seed = 1; seed < 400; seed++) {
        const { base, steps } = randomSteps(seed, { policy, shapes: true });
        const cut = 3;
        const old = play(policy, base, steps.slice(0, cut), true);
        const log = [...old.log];
        const w: World = { ...old, log, old: false };
        // before anybody writes anew it shows what it showed
        expect(finalOf(w).list()).toEqual(finalOf(old).list());
        steps.slice(cut).forEach((step, i) => {
          const saw = closed(log, [
            ...step.saw,
            ...log.flatMap((x, k) => (x.env.o === step.by ? [k] : [])),
          ]);
          const me = replicaOf(w, saw, step.by);
          const doc = me.document();
          const meant = step.act(doc, 200 + i);
          const env = me.write(meant);
          log.push({
            env,
            saw,
            had: saw,
            now: listOf(doc),
            isCommit: false,
            was: listOf(doc),
            sent: env.ops[0].value,
            raw: meant,
          });
        });
        expect(differs(w, seed)).toBeNull();
      }
    },
    60_000,
  );

  it('a write that lies about its stamps is refused or folds the same everywhere', () => {
    for (let seed = 1; seed < 800; seed++) {
      const r = rng(seed);
      const int = (n: number): number => Math.floor(r() * n);
      const w = randomWorld(
        seed,
        seed % 2 ? { policy: BY_ID, shapes: true } : { policy: POSITION },
      );
      const log = w.log.map((x) => {
        const [op, ...rest] = x.env.ops;
        if (!Array.isArray(op.value) || r() < 0.5) return x;
        const n = op.value.length;
        const st: Stamps = {
          base: r() < 0.7 ? (op.st?.base ?? '') : 'x',
          origins: r() < 0.9 ? ['ABZ'[int(3)], 'Q', 'C'] : ['Q', 'Q', 'C'],
          dots: [
            [int(4), int(x.env.t + 2)],
            [1, int(x.env.t + 1), int(2)],
          ],
          places: [
            [],
            n ? [[int(n + 1), 'a']] : [],
            r() < 0.3 ? [[]] : n ? [[int(n), 'p', 'x']] : [],
          ],
          seen: [
            [0, int(x.env.t + 1)],
            [2, int(x.env.t + 1)],
          ],
        };
        const env: Env = { ...x.env, ops: [{ ...op, st }, ...rest] };
        return faultOf(env) ? x : { ...x, env };
      });
      expect(differs({ ...w, log }, seed)).toBeNull();
    }
  }, 60_000);

  it('a fork from before a cut brings what it changed, and nothing else', () => {
    expect(cutsFail()).toBeNull();
  });

  it('what a write carries is bounded by the array and the origins, not by the writes', () => {
    const me = ['A', 'B', 'C'].map((o) => new Replica(o, BY_ID, root(ab(5))));
    let most = 0;
    const r = rng(1);
    for (let i = 0; i < 600; i++) {
      const [env] = [
        me[i % 3].write(
          at(Math.floor(r() * 5), r() < 0.5 ? 'a' : 'b')(
            me[i % 3].document(),
            i,
          ),
        ),
      ];
      me.forEach((x, j) => j !== i % 3 && x.ingest(env));
      const { places = [], seen = [] } = env.ops[0].st as Stamps;
      most = Math.max(most, places.flat().length + seen.length);
    }
    expect(most).toBeLessThanOrEqual(5 * 2 + 3);
  });

  it.each(PLANTS)(
    'is red with: %s',
    (name) => {
      expect(caughtBy(name, 400)).not.toBeNull();
    },
    120_000,
  );
});
