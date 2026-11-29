import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { defineConfig } from 'tsdown';

const outDir = '../../dist/packages/alibi-angular';

const read = (name: string) =>
  readFileSync(join(import.meta.dirname, name), 'utf8');

const entry = {
  index: 'src/index.ts',
  executor: 'src/lib/executor.ts',
  ng: 'src/lib/ng.ts',
};

/**
 * A built table of the package (`executors.json`, `builders.json`): each implementation as the source table names
 * it, named from the output folder; a source file of an entry is named by the file built from it.
 */
function tableBuilt(
  file: string,
  field: 'executors' | 'builders',
  built: Set<string>,
): string {
  const table = JSON.parse(read(file)) as Record<
    string,
    Record<string, { implementation: string }>
  >;
  const out = resolve(import.meta.dirname, outDir);
  for (const [name, e] of Object.entries(table[field]!)) {
    const at = resolve(import.meta.dirname, e.implementation);
    const source = Object.entries(entry).find(
      ([, s]) => resolve(import.meta.dirname, s) === at,
    );
    const made = source === undefined ? relative(out, at) : `${source[0]}.mjs`;
    if (!built.has(made))
      throw new Error(
        `${file}: "${name}" names ${e.implementation}, which this build does not make`,
      );
    e.implementation = `./${made}`;
  }
  return `${JSON.stringify(table, null, 2)}\n`;
}

export default defineConfig({
  entry,
  format: 'esm',
  platform: 'node',
  dts: false,
  clean: true,
  outDir,
  tsconfig: 'tsconfig.lib.json',
  deps: {
    neverBundle: ['vite', /^vitest(\/|$)/, /^@mmstack\/alibi(\/|$)/],
  },
  plugins: [
    {
      name: 'alibi-angular-package',
      generateBundle(_, bundle) {
        const built = new Set(Object.keys(bundle));
        for (const [fileName, field] of [
          ['executors.json', 'executors'],
          ['builders.json', 'builders'],
        ] as const)
          this.emitFile({
            type: 'asset',
            fileName,
            source: tableBuilt(fileName, field, built),
          });
        for (const fileName of [
          'package.json',
          'executor.schema.json',
          'builder.schema.json',
        ])
          this.emitFile({ type: 'asset', fileName, source: read(fileName) });
      },
    },
  ],
});
