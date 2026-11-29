/**
 * The reference interpreter against JavaScript itself. Random programs are
 * written out as real ES modules and run by node (V8) and, where it is
 * installed, by bun (JavaScriptCore); every test must get the result the
 * reference runner gives it. The expected values in the programs are the
 * ones the reference runner observed, so a value that differs shows up as
 * an assertion that fails under the real engine.
 */
import { describe, expect, it } from 'vitest';
import { editProgram, genProgram } from './gen';
import { showProgram, type Program } from './lang';
import {
  bun,
  comparable,
  differences,
  runBun,
  runReal,
  type RealReport,
} from './real';

const SEEDS = Number(process.env['ALIBI_REAL'] ?? 300);
/** Edited copies of each program: edits reach the paths where something throws. */
const EDITS = 3;

vi.setConfig({ testTimeout: Math.max(60_000, SEEDS * 200) });

function rows() {
  const out: { name: string; p: Program }[] = [];
  const left: Record<string, number> = {};
  // Compared as plain vitest runs it: what a bundler does to an early read
  // is the bundler's, not the language's.
  const take = (seed: number, given: Program, kind: string) => {
    const p: Program = { ...given, platform: 'vitest' };
    const why = comparable(p);
    if (why === undefined) out.push({ name: `seed ${seed} (${kind})`, p });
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
  return { out, left };
}

function compare(engine: string, run: (programs: Program[]) => RealReport[]) {
  const { out, left } = rows();
  const { compared, lines } = differences(out, run);
  console.log(
    `${engine}: compared ${out.length} programs, ${compared} tests; ${lines.length} lines differ; left out: ${JSON.stringify(left)}`,
  );
  const first = lines[0];
  const shown = first ? out.find((r) => first.startsWith(r.name)) : undefined;
  expect(out.length).toBeGreaterThan(SEEDS / 10);
  expect(
    lines.slice(0, 12).concat(shown ? [showProgram(shown.p)] : []),
  ).toEqual([]);
}

describe('the reference interpreter against a real engine', () => {
  it('every test of every comparable random program gets the same result under node', () => {
    compare('node', runReal);
  });

  it.skipIf(bun() === undefined)('and under bun, a second engine', () => {
    compare('bun', runBun);
  });
});
