// the wide sweeps of array-stamps.model.spec.ts; they run only with MMSTACK_NIGHTLY=1
import { describe, expect, it } from 'vitest';
import { sweep } from './testing/array-stamps.model';

const NIGHTLY =
  (globalThis as { process?: { env: Record<string, string | undefined> } })
    .process?.env?.['MMSTACK_NIGHTLY'] === '1';

describe.runIf(NIGHTLY)('stamps per field for arrays: wide sweeps', () => {
  it('random histories keep the laws, and every replica ends the same', () => {
    expect(sweep(100_000, 120_000)).toBeNull();
  }, 3_600_000);
});
