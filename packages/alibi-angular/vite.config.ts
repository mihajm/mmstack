/// <reference types="vitest" />
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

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
    include: ['src/**/*.spec.ts'],
    reporters: ['default'],
  },
});
