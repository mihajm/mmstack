// the larger sizes of origins-collector.model.spec.ts; they run only with MMSTACK_NIGHTLY=1
import { describe, expect, it } from 'vitest';
import {
  DESIGN,
  explore,
  kindOf,
  SOUND,
  WRONG,
} from './origins-collector.model.support';

const NIGHTLY =
  (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env?.['MMSTACK_NIGHTLY'] === '1';

const SIZES = [
  { paths: 1, versions: 3, cuts: 4 },
  { paths: 2, versions: 2, cuts: 4 },
];

if (NIGHTLY) {
  describe.each(SIZES)(
    'an origin that is dropped: $paths path(s), $versions writes, $cuts cuts',
    (size) => {
      it.each(SOUND)(
        '$name: no fault',
        ({ change }) => {
          const r = explore({ ...DESIGN, ...size, ...change });
          expect(r.capped).toBe(false);
          expect(Object.fromEntries(r.faults)).toEqual({});
          expect(r.stuck).toBe(0);
        },
        600_000,
      );
      it.each(WRONG)(
        '$name: shown as $expect',
        ({ change, expect: kinds }) => {
          const r = explore({ ...DESIGN, ...size, ...change }, kinds);
          const seen = new Set([...r.faults.keys()].map(kindOf));
          expect([...seen]).toEqual(expect.arrayContaining([...kinds]));
        },
        600_000,
      );
    },
  );
} else {
  it.skip('nightly only, takes minutes: MMSTACK_NIGHTLY=1 nx run mesh-protocol:test-model', () =>
    undefined);
}
