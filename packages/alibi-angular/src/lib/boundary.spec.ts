import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseSync } from 'vite';
import { describe, expect, it } from 'vitest';

const SRC = resolve(import.meta.dirname, '..');
const PACKAGE = resolve(SRC, '..');
const CORE = '@mmstack/alibi';
const ENTRY = `${CORE}/addon`;

type Source = {
  file: string;
  text: string;
  parsed: ReturnType<typeof parseSync>;
};

const specOrSupport = (file: string): boolean =>
  file.endsWith('.spec.ts') || file.endsWith('.support.ts');

const read = (file: string, text: string): Source => ({
  file,
  text,
  parsed: parseSync(file, text, { lang: 'ts' }),
});

const shipped: Source[] = ['.', 'lib'].flatMap((folder) =>
  readdirSync(join(SRC, folder))
    .filter((name) => name.endsWith('.ts') && !specOrSupport(name))
    .map((name) => {
      const file = join(folder, name).replace(/^\.\//, '');
      return read(file, readFileSync(join(SRC, file), 'utf8'));
    }),
);

const unquoted = (text: string): string | undefined =>
  /^(['"`])([^'"`$]*)\1$/.exec(text.trim())?.[2];

function imported({ text, parsed: { module } }: Source): string[] {
  return [
    ...module.staticImports.map((found) => found.moduleRequest.value),
    ...module.staticExports.flatMap((found) =>
      found.entries.flatMap((entry) => entry.moduleRequest?.value ?? []),
    ),
    ...module.dynamicImports.flatMap(
      (found) =>
        unquoted(
          text.slice(found.moduleRequest.start, found.moduleRequest.end),
        ) ?? [],
    ),
  ];
}

function crossing(source: Source): string[] {
  return imported(source)
    .filter((specifier) => {
      if (specifier.startsWith('.')) {
        const path = relative(
          PACKAGE,
          resolve(SRC, dirname(source.file), specifier),
        );
        return path.startsWith('..') || path.split(sep)[0] !== 'src';
      }
      return (
        (specifier === CORE || specifier.startsWith(`${CORE}/`)) &&
        specifier !== ENTRY
      );
    })
    .map((specifier) => `${source.file} imports ${specifier}`);
}

describe('the line between the addon and the core', () => {
  it('reads every shipped file of the addon', () => {
    expect(shipped.length).toBeGreaterThanOrEqual(10);
    expect(shipped.every(({ parsed }) => parsed.errors.length === 0)).toBe(
      true,
    );
    expect(shipped.map(({ file }) => file)).toContain('index.ts');
  });

  it('a shipped file of the addon reaches the core only through the entry', () => {
    expect(shipped.flatMap(crossing)).toEqual([]);
  });

  it('a path out of the folder and any other name of the core are crossings', () => {
    const source = read(
      'lib/x.ts',
      [
        "import { a } from '../../../alibi/src/lib/run';",
        "import { b } from '@mmstack/alibi';",
        "export { c } from '@mmstack/alibi/plugin';",
        "import { d } from '@mmstack/alibi/addon';",
        "import { e } from './placed';",
        "import { f } from '../index';",
        "import { g } from '@mmstack/alibi-angular';",
        "const h = () => import('../../../alibi/src/lib/store');",
      ].join('\n'),
    );
    expect(crossing(source)).toEqual([
      'lib/x.ts imports ../../../alibi/src/lib/run',
      'lib/x.ts imports @mmstack/alibi',
      'lib/x.ts imports @mmstack/alibi/plugin',
      'lib/x.ts imports ../../../alibi/src/lib/store',
    ]);
  });
});
