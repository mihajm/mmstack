import { describe, expect, it } from 'vitest';
import { base, copyPackages, differ, run } from './builder.check.support';

describe(
  'under the Angular builder the recorder changes no result',
  { timeout: 900_000 },
  () => {
    it('packages/di: plain, a first run with the tool, and a run with nothing changed', () => {
      const dir = base();
      copyPackages(dir, ['packages/di']);
      const plain = run(dir, 'di', false);
      expect(plain.tests.size, plain.text.slice(-2000)).toBeGreaterThan(0);
      const first = run(dir, 'di', true);
      expect(differ(first, plain)).toEqual([]);
      expect(first.ran).toEqual([...plain.tests.keys()].sort());
      const second = run(dir, 'di', true);
      expect(differ(second, plain)).toEqual([]);
      expect(second.ran.length).toBeLessThan(plain.tests.size);
    });
  },
);
