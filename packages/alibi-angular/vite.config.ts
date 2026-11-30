/// <reference types="vitest" />
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { configDefaults } from 'vitest/config';

// `test` runs the unit set, `test-model` the model set.
const MODEL_SPECS = ['src/**/*.model.spec.ts', 'src/**/*.model.*.spec.ts'];
const set = process.env['MMSTACK_TEST_SET'] ?? 'unit';

export default defineConfig({
  root: import.meta.dirname,
  resolve: {
    alias: {
      '@mmstack/alibi/addon': resolve(
        import.meta.dirname,
        '../alibi/src/lib/addon.ts',
      ),
      '@mmstack/alibi/testing': resolve(
        import.meta.dirname,
        '../alibi/src/testing.ts',
      ),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: set === 'model' ? MODEL_SPECS : ['src/**/*.spec.ts'],
    exclude:
      set === 'unit'
        ? [...configDefaults.exclude, ...MODEL_SPECS]
        : configDefaults.exclude,
    reporters: ['default'],
  },
});
