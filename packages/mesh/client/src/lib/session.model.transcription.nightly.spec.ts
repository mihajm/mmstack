// the long sweeps of session.model.transcription.spec.ts; they run only with MMSTACK_NIGHTLY=1
import { describe, expect, it } from 'vitest';
import {
  OFF,
  OPEN_DIFFERENCES,
  enumeratedPlans,
  filteredPlans,
  report,
  sweep,
  sweepPlans,
  tally,
} from './session.model.transcription.support';

const NIGHTLY =
  (globalThis as { process?: { env: Record<string, string | undefined> } })
    .process?.env?.['MMSTACK_NIGHTLY'] === '1';

if (NIGHTLY) {
  describe('TRANSCRIPTION: the client model against the real client', () => {
    it.skipIf(OFF)(
      "the write side: the model's schedules without cuts, evictions, new lineages or crashes",
      async () => {
        const t = tally();
        await sweep(
          filteredPlans(
            300,
            false,
            ['cut', 'evict', 'lineage'],
            7919,
            'write side',
          ),
          t,
        );
        expect(t.differ.size, report(t)).toBe(0);
      },
      1800000,
    );

    it.skipIf(OFF)(
      "crashes and reboots: the model's schedules without cuts, evictions or new lineages",
      async () => {
        const t = tally();
        await sweep(
          filteredPlans(
            300,
            true,
            ['cut', 'evict', 'lineage'],
            104723,
            'crashes',
          ),
          t,
        );
        expect(t.differ.size, report(t)).toBe(0);
      },
      1800000,
    );

    it.skipIf(OFF)(
      "generations: the model's schedules with cuts, without evictions or new lineages",
      async () => {
        const t = tally();
        await sweep(
          filteredPlans(
            300,
            true,
            ['evict', 'lineage'],
            15485867,
            'generations',
          ),
          t,
        );
        expect(t.differ.size, report(t)).toBe(0);
      },
      1800000,
    );

    it.skipIf(OFF)(
      "the model's faithful sweep, whole",
      async () => {
        const t = tally();
        await sweep(sweepPlans(), t);
        for (const x of [
          'a crash with a pending write',
          'an install of another generation',
          'a seed admitted',
          'a seed lost',
          'a refusal',
          'a conflict answered',
          'an unstored entry dismissed',
          'a held edit',
        ])
          expect(t.reach.get(x) ?? 0, `${x}\n${report(t)}`).toBeGreaterThan(0);
        // the open differences below, and no other
        expect([...t.differing].sort(), report(t)).toEqual(
          OPEN_DIFFERENCES.map(([, label]) => label).sort(),
        );
      },
      3600000,
    );

    it.skipIf(OFF)(
      'the enumerated rounds: the floors round, the conflict round, the waited seeds',
      async () => {
        const t = tally();
        await sweep(enumeratedPlans(), t);
        expect(t.differ.size, report(t)).toBe(0);
      },
      3600000,
    );
  });
} else {
  it.skip('nightly only, takes about fifteen minutes: MMSTACK_NIGHTLY=1 nx run mesh:test-model-nightly', () =>
    undefined);
}
