/// <reference types="vitest" />
import { defineConfig } from 'vite';
import { configDefaults } from 'vitest/config';

// `test` runs the unit set, `test-model` the model set, a mutation run with --models both.
const MODEL_SPECS = ['src/**/*.model.spec.ts', 'src/**/*.model.*.spec.ts'];
const set = process.env['MMSTACK_TEST_SET'] ?? 'unit';

export default defineConfig({
  root: __dirname,
  test: {
    globals: true,
    environment: 'node',
    include: set === 'model' ? MODEL_SPECS : ['src/**/*.spec.ts'],
    exclude:
      set === 'unit'
        ? [...configDefaults.exclude, ...MODEL_SPECS]
        : configDefaults.exclude,
    // a model spec walks many histories: five seconds end a sound one on a loaded machine
    testTimeout: set === 'model' ? 60_000 : 5_000,
    reporters: ['default'],
  },
});
