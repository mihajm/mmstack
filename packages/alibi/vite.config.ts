/// <reference types="vitest" />
import { defineConfig } from 'vite';

/**
 * Under mutation (the nx `mutate` targets set STRYKER_RUN) every mutant runs
 * the suite again, so the suite is the pinned cases and the random properties
 * at a low seed count, plus the plain specs of the real code. The comparisons
 * against node, bun and vitest check the reference runner, not the cache
 * rules, and are left out; so are the specs that start a compiler or a runner
 * per case.
 */
const mutation = process.env['STRYKER_RUN'] !== undefined;

export default defineConfig({
  root: import.meta.dirname,
  test: {
    globals: true,
    environment: 'node',
    include: mutation
      ? [
          'src/lib/model/hunts.spec.ts',
          'src/lib/model/wrong-reports.spec.ts',
          'src/lib/model/wrong-reports-2.spec.ts',
          'src/lib/model/wrong-reports-3.spec.ts',
          'src/lib/model/check.spec.ts',
          'src/lib/model/soundness-proofs.spec.ts',
          'src/lib/parse.spec.ts',
          'src/lib/written.spec.ts',
          'src/lib/normal.spec.ts',
          'src/lib/scope.spec.ts',
          'src/lib/forms.spec.ts',
          'src/lib/registration.spec.ts',
          'src/lib/summary.spec.ts',
          'src/lib/tree.spec.ts',
        ]
      : ['src/**/*.spec.ts'],
    env: mutation ? { ALIBI_SEEDS: '80' } : {},
    reporters: ['default'],
  },
});
