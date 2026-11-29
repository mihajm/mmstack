/**
 * The reference runner against vitest itself. Random programs are written
 * out as real spec files and run by the installed vitest; every test must
 * get the result the reference runner gives it. This is where the runner's
 * own behavior is measured (collection order, hooks, skip, only, fails,
 * tests that run interleaved) and the loader's under vite (cycles,
 * `export *`, an import of a name that is not exported).
 */
import { describe, expect, it } from 'vitest';
import { editProgram, genProgram } from './gen';
import { showProgram, type Program } from './lang';
import { comparableWithVitest, differences, runVitest } from './real';

const SEEDS = Number(process.env['ALIBI_VITEST'] ?? 40);
const EDITS = 2;

vi.setConfig({ testTimeout: Math.max(120_000, SEEDS * 3000) });

describe('the reference runner against vitest', () => {
  it('every test of every comparable random program gets the same result under vitest', () => {
    const rows: { name: string; p: Program }[] = [];
    const left: Record<string, number> = {};
    const take = (seed: number, given: Program, kind: string) => {
      const p: Program = { ...given, platform: 'vitest' };
      const why = comparableWithVitest(p);
      if (why === undefined) rows.push({ name: `seed ${seed} (${kind})`, p });
      else left[why] = (left[why] ?? 0) + 1;
    };
    for (let seed = 0; seed < SEEDS; seed++) {
      const o = { fragment: seed % 4 === 3 ? 'any' : 'direct' } as const;
      const p = genProgram(seed, o);
      take(seed, p, 'as generated');
      for (let k = 1; k <= EDITS; k++) {
        const edited = editProgram(p, seed * 31 + k, o);
        if (edited.kind !== 'none') take(seed, edited.p, edited.kind);
      }
    }
    const { compared, lines } = differences(rows, runVitest);
    console.log(
      `compared ${rows.length} programs, ${compared} tests; ${lines.length} lines differ; left out: ${JSON.stringify(left)}`,
    );
    const first = lines[0];
    const shown = first
      ? rows.find((r) => first.startsWith(r.name))
      : undefined;
    expect(
      lines.slice(0, 25).concat(shown ? [showProgram(shown.p)] : []),
    ).toEqual([]);
  });
});
