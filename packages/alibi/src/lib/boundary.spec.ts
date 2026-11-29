import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { parseSync } from 'vite';
import { describe, expect, it } from 'vitest';

const NAMES = [
  'angular',
  'esbuild',
  'webpack',
  'rolldown',
  'nx',
  'react',
  'svelte',
  'lit',
  'vue',
];

const LIB = import.meta.dirname;
const ADDON_PACKAGE = '@mmstack/alibi-angular';
const ADDON_FOLDER = resolve(LIB, '../../../alibi-angular');

type Source = {
  file: string;
  text: string;
  parsed: ReturnType<typeof parseSync>;
};

const sources: Source[] = ['.', 'model'].flatMap((folder) =>
  readdirSync(join(LIB, folder))
    .filter((name) => name.endsWith('.ts'))
    .map((name) => {
      const file = join(folder, name).replace(/^\.\//, '');
      const text = readFileSync(join(LIB, file), 'utf8');
      return { file, text, parsed: parseSync(file, text, { lang: 'ts' }) };
    }),
);

const specOrSupport = (file: string): boolean =>
  file.endsWith('.spec.ts') || file.endsWith('.support.ts');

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

function intoAddon(source: Source, specifier: string): boolean {
  if (specifier === ADDON_PACKAGE || specifier.startsWith(`${ADDON_PACKAGE}/`))
    return true;
  if (!specifier.startsWith('.')) return false;
  const path = resolve(LIB, dirname(source.file), specifier);
  return path === ADDON_FOLDER || path.startsWith(`${ADDON_FOLDER}${sep}`);
}

const words = (text: string): string[] =>
  (text.match(/[A-Za-z]+/g) ?? []).flatMap(
    (run) => run.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? [],
  );

function named(source: Source, names: readonly string[]): string[] {
  const { text, parsed } = source;
  const inComment = (at: number): boolean =>
    parsed.comments.some(({ start, end }) => start <= at && at < end);
  const hits: string[] = [];
  text.split('\n').reduce((at, line, index) => {
    for (const match of line.matchAll(/[A-Za-z]+/g)) {
      for (const word of words(match[0])) {
        if (!names.includes(word.toLowerCase())) continue;
        const where = inComment(at + match.index) ? 'comment' : 'code';
        hits.push(`${source.file}:${index + 1} ${word} (${where})`);
      }
    }
    return at + line.length + 1;
  }, 0);
  return hits;
}

describe('the line between the core and the builder', () => {
  it('reads every file of the folder', () => {
    expect(sources.length).toBeGreaterThan(100);
    expect(sources.every(({ parsed }) => parsed.errors.length === 0)).toBe(
      true,
    );
  });

  it("no core file imports the addon's package or a file of its folder", () => {
    const crossing = sources.flatMap((source) =>
      imported(source)
        .filter((specifier) => intoAddon(source, specifier))
        .map((specifier) => `${source.file} imports ${specifier}`),
    );
    expect(crossing).toEqual([]);
  });

  it('no shipped core file names a framework, a bundler or a build tool', () => {
    const hits = sources
      .filter(({ file }) => !specOrSupport(file))
      .flatMap((source) => named(source, NAMES));
    expect(hits).toEqual([]);
  });

  it('a name is matched as a whole word, in any case and inside a compound name', () => {
    const source = (text: string): Source => ({
      file: 'x.ts',
      text,
      parsed: parseSync('x.ts', text, { lang: 'ts' }),
    });
    expect(
      named(
        source(
          'const NX_DAEMON = angularEdges;\n// React and VUE\nconst onxyz = next;',
        ),
        NAMES,
      ),
    ).toEqual([
      'x.ts:1 NX (code)',
      'x.ts:1 angular (code)',
      'x.ts:2 React (comment)',
      'x.ts:2 VUE (comment)',
    ]);
    expect(
      named(
        source('unix, split, literal, revue, jsx, lite, nxt, Angularjs'),
        NAMES,
      ),
    ).toEqual([]);
  });
});
