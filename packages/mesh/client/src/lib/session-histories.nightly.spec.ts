// the long run of session-histories.spec.ts; it runs only with MMSTACK_NIGHTLY=1
import { histories } from './testing/session-histories';

const NIGHTLY =
  (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env?.['MMSTACK_NIGHTLY'] === '1';

if (NIGHTLY) {
  describe('meshSession: random histories, nightly', () => {
    it.each(Array.from({ length: 20 }, (_, i) => 1000 + i * 1000))(
      'seeds from %i',
      async (from) => {
        expect((await histories(from, 1000)).wrong).toEqual([]);
      },
      600_000,
    );
  });
} else {
  it.skip('nightly only, takes about ten minutes: MMSTACK_NIGHTLY=1 nx run mesh:test-model-nightly', () =>
    undefined);
}
