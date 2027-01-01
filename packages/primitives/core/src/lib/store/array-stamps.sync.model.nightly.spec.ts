// the wide runs of array-stamps.sync.model.transcription.spec.ts; they run only with MMSTACK_NIGHTLY=1
import { describe, expect, it } from 'vitest';
import { withBound } from './testing/array-stamps.lockstep';
import { SYNC_KINDS, syncsPart } from './testing/array-stamps.sync.lockstep';

const NIGHTLY =
  (globalThis as { process?: { env: Record<string, string | undefined> } })
    .process?.env?.['MMSTACK_NIGHTLY'] === '1';

describe.runIf(NIGHTLY)(
  'stores that sync, in lockstep with the model of the array stamps: wide runs',
  () => {
    it.each(Object.keys(SYNC_KINDS))(
      '%s',
      (name) => {
        expect(syncsPart(name, 100_000, 110_000)).toBeNull();
      },
      3_600_000,
    );
    it.each(Object.keys(SYNC_KINDS))(
      'with a bound of two: %s',
      (name) => {
        expect(
          withBound(2, () => syncsPart(name, 100_000, 105_000)),
        ).toBeNull();
      },
      3_600_000,
    );
  },
);
