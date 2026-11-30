/// <reference types="vitest" />
import { defineConfig } from 'vite';
import { configDefaults } from 'vitest/config';

/**
 * Under mutation (the nx `mutate` targets set STRYKER_RUN) every mutant runs
 * the suite again, so the suite is the pinned cases and the random properties
 * at a low seed count, plus the plain specs of the real code. The comparisons
 * against node, bun and vitest check the reference runner, not the cache
 * rules, and are left out; so are the specs that start a compiler or a runner
 * per case.
 */
const mutation = process.env['STRYKER_RUN'] !== undefined;

// `test` runs the unit set, `test-model` the model set.
const MODEL_SPECS = ['src/**/*.model.spec.ts', 'src/**/*.model.*.spec.ts'];
const set = process.env['MMSTACK_TEST_SET'] ?? 'unit';

export default defineConfig({
  root: import.meta.dirname,
  test: {
    globals: true,
    environment: 'node',
    include: mutation
      ? [
          'src/lib/model/hunts.model.spec.ts',
          'src/lib/model/wrong-reports.model.spec.ts',
          'src/lib/model/wrong-reports-2.model.spec.ts',
          'src/lib/model/wrong-reports-3.model.spec.ts',
          'src/lib/model/check.model.spec.ts',
          'src/lib/model/soundness.model.spec.ts',
          'src/lib/parse.spec.ts',
          'src/lib/written.spec.ts',
          'src/lib/normal.spec.ts',
          'src/lib/scope.spec.ts',
          'src/lib/forms.spec.ts',
          'src/lib/registration.spec.ts',
          'src/lib/summary.spec.ts',
          'src/lib/tree.spec.ts',
        ]
      : set === 'model'
        ? MODEL_SPECS
        : ['src/**/*.spec.ts'],
    exclude:
      !mutation && set === 'unit'
        ? [...configDefaults.exclude, ...MODEL_SPECS]
        : configDefaults.exclude,
    env: mutation ? { ALIBI_SEEDS: '80' } : {},
    reporters: ['default'],
  },
});
