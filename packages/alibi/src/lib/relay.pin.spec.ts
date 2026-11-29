import { describe, expect, it } from 'vitest';
import { copyPackage, edit, go, type Go } from './packages.support';

const FILE = 'src/lib/relay-durability.spec.ts';
const DEPENDENT = `${FILE} > relay: a persistence hook that throws has failed its row > a throw inside another hook, behind a pending predecessor: stalls at once, and the rows ahead of it are never released`;
const OBSERVED = 'void done?.catch(() => undefined);';
const BROKEN = "void done?.catch(() => { throw new Error('broken'); });";

describe('a test whose result depends on rejections raised in two other tests', () => {
  it(
    'after an edit of the function those two run, it runs, and reports what a plain run of the edited package reports',
    { timeout: 600_000 },
    async () => {
      const dir = copyPackage('packages/mesh/protocol', 'relay-pin');
      const o: Go = {
        test: { globals: true, environment: 'node', include: [FILE] },
        limitMs: 240_000,
      };
      const first = await go(dir, o);
      expect(first.tests[DEPENDENT]).toMatch(/^passed/);
      const cached = await go(dir, o);
      expect(cached.ran).toEqual([]);
      expect(cached.tests[DEPENDENT]).toMatch(/^passed/);
      edit(dir, 'src/lib/relay.ts', OBSERVED, BROKEN);
      const tool = await go(dir, o);
      const plain = await go(dir, { ...o, plugin: false });
      expect(plain.tests[DEPENDENT]).toMatch(/^failed /);
      expect(tool.ran).toContain(FILE);
      expect(tool.tests[DEPENDENT]).toBe(plain.tests[DEPENDENT]);
    },
  );
});
