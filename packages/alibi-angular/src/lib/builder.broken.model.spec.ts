import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  base,
  breakables,
  copyPackages,
  differ,
  moved,
  run,
  sample,
} from './builder.check.support';

const SAMPLE = Number(process.env['ALIBI_K_SAMPLE'] ?? 8);
const SEED = 20261127;

function sources(root: string, at = 'src'): string[] {
  return readdirSync(join(root, at)).flatMap((name) => {
    const rel = `${at}/${name}`;
    if (statSync(join(root, rel)).isDirectory()) return sources(root, rel);
    return /\.ts$/.test(name) && !/\.(spec|test)\.ts$/.test(name) ? [rel] : [];
  });
}

describe(
  'under the Angular builder a broken function is run by every test it changes',
  { timeout: 1_800_000 },
  () => {
    it(`packages/di: ${SAMPLE} functions, seed ${SEED}`, () => {
      const dir = base();
      copyPackages(dir, ['packages/di']);
      const pkg = join(dir, 'packages/di');
      const all = sources(pkg)
        .sort()
        .flatMap((f) => breakables(f, readFileSync(join(pkg, f), 'utf8')));
      run(dir, 'di', true);
      run(dir, 'di', true);
      const plain = run(dir, 'di', false);
      const breaks: string[] = [];
      let changed = 0;
      for (const fn of sample(all, SAMPLE, SEED)) {
        const path = join(pkg, fn.file);
        const original = readFileSync(path, 'utf8');
        writeFileSync(path, fn.broken);
        let tool, full;
        try {
          tool = run(dir, 'di', true);
          full = run(dir, 'di', false);
        } finally {
          writeFileSync(path, original);
        }
        expect(full.tests.size, full.text.slice(-2000)).toBeGreaterThan(0);
        changed += moved(plain, full).length;
        breaks.push(
          ...differ(tool, full).map((d) => `${fn.file}:${fn.line} ${d}`),
        );
      }
      expect(changed, 'no broken function changed any test').toBeGreaterThan(0);
      expect(breaks.slice(0, 10), `${breaks.length} breaks`).toEqual([]);
    });
  },
);
