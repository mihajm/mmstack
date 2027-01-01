// the long run of a room that forgets silent origins (see session-histories.spec.ts); it runs only
// with MMSTACK_NIGHTLY=1
import { originsHistories } from './testing/origins-histories';

const NIGHTLY =
  (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env?.['MMSTACK_NIGHTLY'] === '1';

if (NIGHTLY) {
  describe.each([
    { afterCuts: undefined, restarts: false },
    { afterCuts: 1, restarts: false },
    { afterCuts: 2, restarts: false },
    { afterCuts: 1, restarts: true },
    { afterCuts: 2, restarts: true },
  ])('a room with a limit of $afterCuts, restarts: $restarts', (opt) => {
    it.each([1000, 1250])(
      'seeds from %i',
      async (from) => {
        const { wrong, counts } = await originsHistories(from, 250, opt);
        expect(wrong).toEqual([]);
        expect(!!counts['dropped']).toBe(opt.afterCuts !== undefined);
        expect(!!counts['expired']).toBe(opt.afterCuts !== undefined);
      },
      600_000,
    );
  });
} else {
  it.skip('nightly only, takes minutes: MMSTACK_NIGHTLY=1 nx run mesh:test-model-nightly', () =>
    undefined);
}
