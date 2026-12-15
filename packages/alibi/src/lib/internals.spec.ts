import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TestRunner } from 'vitest';
import { createVitest, type Vitest } from 'vitest/node';
import { INTERNALS, missingInternals } from './internals';

/**
 * The check before a vitest bump: on the installed vitest every internal alibi reaches is still there. When a
 * bump moves one, this file names it before any other spec of the tool fails for it.
 */
describe('the vitest internals alibi reaches', () => {
  let vitest: Vitest;

  beforeAll(async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-internals-')));
    vitest = await createVitest(
      'test',
      { root: dir, config: false, watch: false, reporters: [] },
      { logLevel: 'silent' },
    );
  });

  afterAll(() => vitest?.close());

  it.each(INTERNALS.map((i) => [i.name, i] as const))(
    '%s is there',
    (_name, i) => {
      expect(i.seen(vitest)).toBe(true);
    },
  );

  it('names none as missing', () => {
    expect(missingInternals(vitest)).toEqual([]);
  });

  it("the worker's runner still has getCurrentSuite", () => {
    expect(
      typeof (TestRunner as unknown as { getCurrentSuite?: unknown })
        .getCurrentSuite,
    ).toBe('function');
  });

  it('names each one an object lacks, in order', () => {
    expect(missingInternals({} as Vitest).map((i) => i.name)).toEqual(
      INTERNALS.map((i) => i.name),
    );
  });
});
