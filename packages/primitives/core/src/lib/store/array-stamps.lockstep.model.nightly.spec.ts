// the wide runs of array-stamps.lockstep.model.transcription.spec.ts; they run only with MMSTACK_NIGHTLY=1
import { describe, expect, it } from 'vitest';
import {
  LOCKSTEP_KINDS,
  MANY_KINDS,
  parted,
  withBound,
} from './testing/array-stamps.lockstep';

const NIGHTLY =
  (globalThis as { process?: { env: Record<string, string | undefined> } })
    .process?.env?.['MMSTACK_NIGHTLY'] === '1';

describe.runIf(NIGHTLY)(
  'the stamps of arrays do what their model does: wide runs',
  () => {
    it.each(Object.keys(LOCKSTEP_KINDS))(
      '%s',
      (name) => {
        expect(parted(LOCKSTEP_KINDS[name], 100_000, 110_000)).toBeNull();
      },
      3_600_000,
    );
    const all = { ...LOCKSTEP_KINDS, ...MANY_KINDS };
    it.each(Object.keys(all))(
      'with a bound of two: %s',
      (name) => {
        expect(
          withBound(2, () => parted(all[name], 100_000, 105_000)),
        ).toBeNull();
      },
      3_600_000,
    );
  },
);
