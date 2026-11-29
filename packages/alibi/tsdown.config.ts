import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'tsdown';

const outDir = '../../dist/packages/alibi';

const read = (name: string) =>
  readFileSync(join(import.meta.dirname, name), 'utf8');

export default defineConfig({
  entry: {
    addon: 'src/lib/addon.ts',
    cli: 'src/cli.ts',
    plugin: 'src/lib/plugin.ts',
    runner: 'src/lib/runner.ts',
  },
  format: 'esm',
  platform: 'node',
  dts: false,
  clean: true,
  outDir,
  tsconfig: 'tsconfig.lib.json',
  deps: { neverBundle: ['vite', /^vitest(\/|$)/] },
  plugins: [
    {
      name: 'alibi-package',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'package.json',
          source: read('package.json'),
        });
      },
    },
  ],
});
