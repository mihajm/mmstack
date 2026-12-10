// `rename` and `move_file` on a short-lived language server. The server sees the projects that
// contain the file (one of each project's own files is opened, so the server loads them all), and
// its edit is checked before anything is written: every file inside the workspace root, none in
// node_modules. Renames use the server preference `useAliasesForRenames: false` (see lsp.ts), so a
// barrel's re-export is renamed rather than kept as `export { new as old }`.
// The server edits only what it loaded. The tsconfigs of the file's own folder are loaded too when
// the project list lacks them, and files that mention the name (or the moved file) outside every
// loaded project are returned as `unseen`, so a missed user is named and not passed over.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, lastResult } from './check.ts';
import { projectId, type IdeConfig, type IdeProject } from './config.ts';
import { uri, withServer, type Lsp } from './lsp.ts';
import { real } from './proc.ts';
import { membership, uncovered } from './session.ts';
import { rootOf } from './target.ts';

interface Position {
  readonly line: number;
  readonly character: number;
}
interface TextEdit {
  readonly range: { readonly start: Position; readonly end: Position };
  readonly newText: string;
}
interface WorkspaceEdit {
  readonly changes?: Record<string, readonly TextEdit[]>;
  readonly documentChanges?: readonly {
    textDocument?: { uri: string };
    edits?: TextEdit[];
  }[];
}

export interface Planned {
  readonly file: string;
  readonly edits: readonly TextEdit[];
}

export type RefactorResult =
  | {
      readonly ok: true;
      readonly files: readonly { file: string; edits: number }[];
      /** Files that mention the name or the moved file and are in no loaded project. */
      readonly unseen?: readonly string[];
      readonly note?: string;
    }
  | { readonly ok: false; readonly reason: string };

const offsets = (text: string): number[] => {
  const starts = [0];
  for (let i = 0; i < text.length; i++)
    if (text[i] === '\n') starts.push(i + 1);
  return starts;
};

/** Applies LSP edits (UTF-16 positions, as JS strings index) to a text. */
export const applyEdits = (
  text: string,
  edits: readonly TextEdit[],
): string => {
  const starts = offsets(text);
  const at = (p: Position) => (starts[p.line] ?? text.length) + p.character;
  const sorted = edits
    .map((e) => ({
      from: at(e.range.start),
      to: at(e.range.end),
      text: e.newText,
    }))
    .toSorted((a, b) => b.from - a.from);
  let out = text;
  for (const e of sorted) out = out.slice(0, e.from) + e.text + out.slice(e.to);
  return out;
};

const plan = (edit: WorkspaceEdit | null): Planned[] => {
  const byFile = new Map<string, TextEdit[]>();
  for (const [u, edits] of Object.entries(edit?.changes ?? {})) {
    byFile.set(fileURLToPath(u), [...edits]);
  }
  for (const change of edit?.documentChanges ?? []) {
    if (!change.textDocument || !change.edits) continue;
    const file = fileURLToPath(change.textDocument.uri);
    byFile.set(file, [...(byFile.get(file) ?? []), ...change.edits]);
  }
  return [...byFile].map(([file, edits]) => ({ file, edits }));
};

/**
 * Why an edit may not be applied, or undefined when it may. `roots` are the known roots: a file in
 * a worktree nested inside `root` is outside `root` too.
 */
export const refusal = (
  root: string,
  planned: readonly Planned[],
  roots: readonly string[] = [root],
): string | undefined => {
  for (const { file } of planned) {
    const rel = relative(root, file);
    const outside =
      rel.startsWith('..') ||
      rel === '' ||
      rootOf([root, ...roots], file) !== root;
    if (outside)
      return `the edit touches ${file}, outside the target root ${root}`;
    if (file.includes('/node_modules/'))
      return `the edit touches ${file}, inside node_modules`;
  }
  return undefined;
};

const write = (planned: readonly Planned[]) => {
  for (const { file, edits } of planned) {
    writeFileSync(file, applyEdits(readFileSync(file, 'utf8'), edits));
  }
};

const summary = (root: string, planned: readonly Planned[]) =>
  planned
    .map(({ file, edits }) => ({
      file: relative(root, file),
      edits: edits.length,
    }))
    .toSorted((a, b) => a.file.localeCompare(b.file));

/** The tsconfigs of the file's own folder that the project list lacks, as projects of this call. */
const ownProjects = (config: IdeConfig, file: string): IdeProject[] => {
  const gap = uncovered(config, file);
  return (gap?.tsconfigs ?? []).map((name) => {
    const tsconfig = join(gap?.folder ?? '', name);
    const rel = relative(config.root, tsconfig);
    return {
      name: rel.replace(/[^A-Za-z0-9_-]/g, '_'),
      root: config.root,
      tsconfig,
      id: projectId(config.root, tsconfig),
      rel,
    };
  });
};

/**
 * Opens the file and, for every project that contains it, one file of that project's folder that
 * no other project contains (a lib file opened alone would load only the lib project: the server
 * picks one default project per open file, so a spec project needs a spec file). The projects are
 * the listed ones and the file's own unlisted ones. Returns every file of the loaded projects.
 */
const openProjects = async (
  config: IdeConfig,
  lsp: Lsp,
  file: string,
): Promise<ReadonlySet<string>> => {
  const open = new Set([file]);
  const { members, candidates } = membership(config, file);
  const lists = new Map(
    config.projects.map((p) => [
      p,
      new Set(lastResult(config.cacheDir, p)?.files ?? []),
    ]),
  );
  const own: IdeProject[] = [];
  for (const p of ownProjects(config, file)) {
    // one run at a time, by design
    const got = await check(p, {
      cacheDir: config.cacheDir,
      incremental: true,
    });
    // A tsconfig that only references others has no files and fails the check: nothing to load.
    if (got.status !== 'done') continue;
    lists.set(p, new Set(got.result.files));
    own.push(p);
  }
  const loaded = new Set<string>();
  for (const p of [...members, ...candidates, ...own]) {
    for (const f of lists.get(p) ?? []) loaded.add(f);
    const files = [...(lists.get(p) ?? [])].filter(
      (f) => !relative(dirname(p.tsconfig), f).startsWith('..'),
    );
    const others = [...lists].filter(([q]) => q !== p).map(([, s]) => s);
    const only = files.find((f) => others.every((s) => !s.has(f))) ?? files[0];
    if (only) open.add(only);
  }
  for (const f of open) {
    if (!existsSync(f)) continue;
    lsp.notify('textDocument/didOpen', {
      textDocument: {
        uri: uri(f),
        languageId: 'typescript',
        version: 1,
        text: readFileSync(f, 'utf8'),
      },
    });
  }
  return loaded;
};

const UNSEEN_CAP = 20;

/**
 * Source files under the root that match a pattern (`git grep`, untracked files included, ignored
 * ones not) and that no loaded project contains and the edit does not touch.
 */
const unseen = (
  config: IdeConfig,
  roots: readonly string[],
  loaded: ReadonlySet<string>,
  planned: readonly Planned[],
  pattern: readonly string[],
  what: string,
): { unseen?: readonly string[]; note?: string } => {
  const git = spawnSync(
    'git',
    [
      '-C',
      config.root,
      'grep',
      '-l',
      '--untracked',
      ...pattern,
      '--',
      '*.ts',
      '*.tsx',
      '*.mts',
      '*.cts',
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  if (git.status !== 0) return {};
  const touched = new Set(planned.map((p) => p.file));
  const files = git.stdout
    .split('\n')
    .filter(Boolean)
    .map((rel) => join(config.root, rel))
    .filter(
      (f) =>
        !loaded.has(f) &&
        !touched.has(f) &&
        rootOf([config.root, ...roots], f) === config.root,
    )
    .map((f) => relative(config.root, f))
    .toSorted();
  if (!files.length) return {};
  const more = files.length - UNSEEN_CAP;
  return {
    unseen: files.slice(0, UNSEEN_CAP),
    note: `unseen: files that mention ${what} and are in no loaded project; they were not looked at${more > 0 ? ` (and ${more} more)` : ''}`,
  };
};

const IDENTIFIER = /[\w$]+/y;

/** The identifier that starts at or spans a position. */
const nameAt = (text: string, position: Position): string | undefined => {
  const line = text.split('\n')[position.line] ?? '';
  let start = position.character;
  while (start > 0 && /[\w$]/.test(line[start - 1] ?? '')) start--;
  IDENTIFIER.lastIndex = start;
  return IDENTIFIER.exec(line)?.[0];
};

/** The first whole-word occurrence of a name in a text, as an LSP position. */
export const findName = (text: string, name: string): Position | undefined => {
  const lines = text.split('\n');
  const word = new RegExp(
    `(?<![\\w$])${name.replace(/[$]/g, '\\$')}(?![\\w$])`,
  );
  for (let line = 0; line < lines.length; line++) {
    const m = word.exec(lines[line] ?? '');
    if (m) return { line, character: m.index };
  }
  return undefined;
};

export interface RenameInput {
  readonly file: string;
  readonly name?: string | undefined;
  /** 1-based line and column, as compiler messages print them. */
  readonly line?: number | undefined;
  readonly col?: number | undefined;
  readonly newName: string;
  readonly dryRun?: boolean | undefined;
}

export const rename = async (
  config: IdeConfig,
  input: RenameInput,
  roots: readonly string[] = [config.root],
): Promise<RefactorResult> => {
  const file = real(input.file);
  const outsideFile = refusal(config.root, [{ file, edits: [] }], roots);
  if (outsideFile)
    return {
      ok: false,
      reason: outsideFile.replace('the edit touches', 'the file'),
    };
  if (!existsSync(file)) return { ok: false, reason: `no file ${file}` };
  const position =
    input.line !== undefined && input.col !== undefined
      ? { line: input.line - 1, character: input.col - 1 }
      : input.name
        ? findName(readFileSync(file, 'utf8'), input.name)
        : undefined;
  if (!position)
    return {
      ok: false,
      reason: 'give "name" (found in the file) or "line" and "col"',
    };
  const oldName = input.name ?? nameAt(readFileSync(file, 'utf8'), position);
  return withServer(config.root, async (lsp) => {
    const loaded = await openProjects(config, lsp, file);
    const textDocument = { uri: uri(file) };
    const prepared = await lsp
      .request('textDocument/prepareRename', { textDocument, position })
      .catch(() => null);
    if (!prepared)
      return { ok: false, reason: 'the server cannot rename at that position' };
    const edit = (await lsp.request('textDocument/rename', {
      textDocument,
      position,
      newName: input.newName,
    })) as WorkspaceEdit | null;
    const planned = plan(edit);
    if (!planned.length)
      return { ok: false, reason: 'the server returned no edit' };
    const refused = refusal(config.root, planned, roots);
    if (refused) return { ok: false, reason: refused };
    if (!input.dryRun) write(planned);
    return {
      ok: true,
      files: summary(config.root, planned),
      ...(oldName
        ? unseen(
            config,
            roots,
            loaded,
            planned,
            ['-wF', '-e', oldName],
            oldName,
          )
        : {}),
    };
  });
};

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** How an import names a file: its name without the extension, or its folder for an index file. */
const importName = (file: string) => {
  const stem = basename(file).replace(/\.[cm]?[jt]sx?$/, '');
  return stem === 'index' ? basename(dirname(file)) : stem;
};

export const moveFile = async (
  config: IdeConfig,
  input: { from: string; to: string; dryRun?: boolean | undefined },
  roots: readonly string[] = [config.root],
): Promise<RefactorResult> => {
  const from = real(input.from);
  const to = real(input.to);
  if (!existsSync(from)) return { ok: false, reason: `no file ${from}` };
  if (existsSync(to)) return { ok: false, reason: `${to} exists` };
  const outside = refusal(
    config.root,
    [
      { file: from, edits: [] },
      { file: to, edits: [] },
    ],
    roots,
  );
  if (outside) return { ok: false, reason: outside };
  return withServer(config.root, async (lsp) => {
    const loaded = await openProjects(config, lsp, from);
    const edit = (await lsp.request('workspace/willRenameFiles', {
      files: [{ oldUri: uri(from), newUri: uri(to) }],
    })) as WorkspaceEdit | null;
    // An edit addressed to the new path belongs to the file before it moves.
    const planned = plan(edit).map((p) =>
      p.file === to ? { file: from, edits: p.edits } : p,
    );
    const refused = refusal(config.root, planned, roots);
    if (refused) return { ok: false, reason: refused };
    if (!input.dryRun) {
      write(planned);
      mkdirSync(dirname(to), { recursive: true });
      renameSync(from, to);
    }
    return {
      ok: true,
      files: [
        ...summary(config.root, planned),
        {
          file: `${relative(config.root, from)} -> ${relative(config.root, to)}`,
          edits: 0,
        },
      ],
      ...unseen(
        config,
        roots,
        loaded,
        [...planned, { file: from, edits: [] }],
        ['-E', '-e', `['"/]${escaped(importName(from))}(\\.[cm]?[jt]sx?)?['"]`],
        `an import of ${importName(from)}`,
      ),
    };
  });
};
