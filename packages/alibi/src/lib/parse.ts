import { parseSync, type ESTree } from 'vite';

export type Program = ESTree.Program;

export type Comment = {
  type: 'Line' | 'Block';
  value: string;
  start: number;
  end: number;
};

export type Parsed = {
  path: string;
  text: string;
  program: Program;
  comments: Comment[];
  /** The parser's own record of the static imports and exports, found without a walk of the tree. */
  module: ReturnType<typeof parseSync>['module'];
};

type Lang = 'ts' | 'tsx' | 'js' | 'jsx';

const LANGS: ReadonlyArray<readonly [string, Lang]> = [
  ['.ts', 'ts'],
  ['.mts', 'ts'],
  ['.cts', 'ts'],
  ['.tsx', 'tsx'],
  ['.js', 'js'],
  ['.mjs', 'js'],
  ['.cjs', 'js'],
  ['.jsx', 'jsx'],
];

function langOf(path: string): Lang {
  if (['.d.ts', '.d.mts', '.d.cts'].some((end) => path.endsWith(end)))
    throw new Error(`a declaration file has no code to parse: ${path}`);
  const found = LANGS.find(([extension]) => path.endsWith(extension));
  if (found === undefined)
    throw new Error(`not a script or TypeScript file: ${path}`);
  return found[1];
}

/** `undefined` when the file does not parse. */
export function parse(path: string, text: string): Parsed | undefined {
  const result = parseSync(path, text, {
    lang: langOf(path),
    astType: 'ts',
    preserveParens: false,
  });
  if (result.errors.length > 0) return undefined;
  return {
    path,
    text,
    program: result.program,
    comments: result.comments.map(({ type, value, start, end }) => ({
      type,
      value,
      start,
      end,
    })),
    module: result.module,
  };
}
