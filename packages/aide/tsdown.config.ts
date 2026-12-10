import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'tsdown';

const outDir = '../../dist/packages/aide';

const read = (name: string) =>
  readFileSync(join(import.meta.dirname, name), 'utf8');

export default defineConfig({
  entry: {
    'queries-server': 'src/queries/server.ts',
    'ide-server': 'src/ide/server.ts',
    'plan-server': 'src/plan/server.ts',
    'hook-start': 'src/ide/hook-start.ts',
    'hook-pre': 'src/ide/hook-pre.ts',
    'hook-post': 'src/ide/hook-post.ts',
    // started by the hooks as a detached process, found beside them by name
    'warm-child': 'src/ide/warm-child.ts',
  },
  format: 'esm',
  platform: 'node',
  dts: false,
  clean: true,
  outDir,
  tsconfig: 'tsconfig.lib.json',
  // the package runs on its own TypeScript, installed beside it
  deps: { neverBundle: [/^typescript(\/|$)/] },
  plugins: [
    {
      name: 'aide-package',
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
