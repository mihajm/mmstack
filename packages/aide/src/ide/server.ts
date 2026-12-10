#!/usr/bin/env node
// The `aide-ide` MCP server: target, diagnostics, reset_baseline, rename, move_file. Usage:
//   aide-ide --config <file> [--cache <dir>] [--no-incremental]
// It holds no state beyond the cache folder. JSON-RPC plumbing is src/queries/stdio.ts's `handler`
// for every method but tools/call, which is answered here because these tools are asynchronous.
// Every tool acts on the session's target root (see target.ts); the default is AIDE_IDE_ROOT, else
// the root the server started in (CLAUDE_PROJECT_DIR).
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { handler, type Tool } from '../queries/stdio.ts';
import { atRoot, baseFolder, loadIdeConfig, type IdeConfig } from './config.ts';
import { render, report, resetBaselines } from './ops.ts';
import { node, real } from './proc.ts';
import { moveFile, rename } from './refactor.ts';
import { findSession, readMeta } from './session.ts';
import { startWarmUp } from './warm.ts';
import {
  knownRoots,
  readPending,
  rootFor,
  rootOf,
  sessionOfParent,
  sessionTarget,
  setTarget,
  writePending,
} from './target.ts';

const str = { type: 'string' } as const;
const files = {
  type: 'array',
  items: str,
  description:
    "Files (absolute, or relative to the session's target root). Default: every listed project.",
};
const session = {
  type: 'string',
  description:
    'Claude Code session id. Default: the session this server was started by.',
};

export const TOOLS: readonly Tool[] = [
  {
    name: 'target',
    description:
      "The session's target root: the main checkout or one of its worktrees. All aide-ide tools and the edit hooks act on it; edits in other roots are not checked. With a path (a root, or any file or folder inside one): switch to its root (the old root's baselines are kept; the new root takes its baseline at the next edit). Without: report the target and the known roots.",
    inputSchema: {
      type: 'object',
      properties: { path: str, session },
      required: [],
    },
  },
  {
    name: 'diagnostics',
    description:
      'Compiler errors as a delta against the session baseline (the state before the session first edited each project): introduced, fixed, and a count of unchanged ones. unchanged: true also lists the unchanged ones, which with the fixed ones are the whole baseline. Checks every listed project that contains the files, so callers in other projects are included. The first line names the TypeScript version that checked. Lines: file:line:col TSnnnn message, grouped by file.',
    inputSchema: {
      type: 'object',
      properties: { files, unchanged: { type: 'boolean' }, session },
      required: [],
    },
  },
  {
    name: 'reset_baseline',
    description:
      "Replace the session baseline of the projects containing the files (default: all) with the current errors. Use after a 'baseline missing' notice, or to accept the current errors.",
    inputSchema: {
      type: 'object',
      properties: { files, session },
      required: [],
    },
  },
  {
    name: 'rename',
    description:
      'Rename a symbol everywhere through the TypeScript language server and write the edits (re-exports renamed, not aliased). Give the file and either the name (first whole-word match in the file) or line and col (1-based). dryRun: list the files and edit counts, write nothing. Refuses when the server cannot rename there or the edit leaves the workspace or touches node_modules.',
    inputSchema: {
      type: 'object',
      properties: {
        file: str,
        name: str,
        line: { type: 'number' },
        col: { type: 'number' },
        newName: str,
        dryRun: { type: 'boolean' },
      },
      required: ['file', 'newName'],
    },
  },
  {
    name: 'move_file',
    description:
      "Move a file and update every import of it (the language server's willRenameFiles edits). dryRun: list the edits, move nothing.",
    inputSchema: {
      type: 'object',
      properties: { from: str, to: str, dryRun: { type: 'boolean' } },
      required: ['from', 'to'],
    },
  },
];

type Args = Record<string, unknown>;
const text = (a: Args, k: string) =>
  typeof a[k] === 'string' ? a[k] : undefined;
const num = (a: Args, k: string) =>
  typeof a[k] === 'number' ? a[k] : undefined;

export const makeCall = (
  config: IdeConfig,
  options: { incremental?: boolean; parent: number; configPath?: string },
) => {
  const sessionOf = (a: Args) =>
    text(a, 'session') ??
    findSession(config.cacheDir, config.root, options.parent) ??
    `mcp-${options.parent}`;
  /** Tool choice (session meta or pending for this Claude Code process), AIDE_IDE_ROOT, first edit. */
  const targetOf = (id: string) => {
    const meta = readMeta(config.cacheDir, id);
    const pending =
      meta?.targetSource === 'tool'
        ? undefined
        : readPending(config.cacheDir, [options.parent]);
    return pending ?? sessionTarget(config, meta) ?? config.root;
  };
  const budget = options.incremental === false ? { incremental: false } : {};
  return async (
    tool: string,
    a: Args,
  ): Promise<{ text: string; isError: boolean }> => {
    const sid = sessionOf(a);
    const target = targetOf(sid);
    const cfg = atRoot(config, target);
    const roots = knownRoots(config, [target]);
    const path = (p: string) => real(resolve(target, p));
    const given =
      Array.isArray(a['files']) && a['files'].length
        ? a['files'].filter((f): f is string => typeof f === 'string').map(path)
        : undefined;
    const inTarget = given?.filter((f) => rootOf(roots, f) === target);
    const skipped = given?.filter((f) => rootOf(roots, f) !== target) ?? [];
    const note = skipped.length
      ? `\naide-ide: not in the target root ${target}, not checked: ${skipped.join(', ')}`
      : '';
    if (tool === 'target') {
      const want = text(a, 'path');
      if (!want) {
        const listed = roots
          .map((r) => `${r === target ? '* ' : '  '}${r}`)
          .join('\n');
        return {
          text: `target: ${target}\nknown roots:\n${listed}`,
          isError: false,
        };
      }
      const root = rootFor(config, resolve(target, want));
      if (!root) {
        return {
          text: `aide-ide: ${want} is in no root where the project list resolves`,
          isError: true,
        };
      }
      // Written for the session met by the hooks, and as pending for this Claude Code process.
      writePending(config.cacheDir, options.parent, root);
      // The new root's first before-edit run should find fresh results, as after SessionStart.
      if (options.configPath && root !== target) {
        startWarmUp(
          options.configPath,
          root,
          config.cacheDir,
          options.incremental !== false,
        );
      }
      const owner =
        text(a, 'session') ?? sessionOfParent(config, options.parent);
      const meta = owner ? readMeta(config.cacheDir, owner) : undefined;
      if (meta) setTarget(config, meta, root, 'tool');
      return {
        text: `target: ${root} (was ${target}); baselines of other roots are kept; warm-up started for the new root`,
        isError: false,
      };
    }
    if (given && !inTarget?.length) {
      return { text: note.trim() || 'aide-ide: no files', isError: false };
    }
    if (tool === 'diagnostics') {
      const outcomes = await report(cfg, sid, inTarget, budget);
      const body = render(target, outcomes, {
        unchanged: a['unchanged'] === true,
      });
      return {
        text:
          (body || 'aide-ide: no listed project contains these files') + note,
        isError: false,
      };
    }
    if (tool === 'reset_baseline') {
      return {
        text: (await resetBaselines(cfg, sid, inTarget, budget)) + note,
        isError: false,
      };
    }
    if (tool === 'rename' || tool === 'move_file') {
      const got =
        tool === 'rename'
          ? await rename(
              cfg,
              {
                file: path(text(a, 'file') ?? ''),
                name: text(a, 'name'),
                line: num(a, 'line'),
                col: num(a, 'col'),
                newName: text(a, 'newName') ?? '',
                dryRun: a['dryRun'] === true,
              },
              roots,
            )
          : await moveFile(
              cfg,
              {
                from: path(text(a, 'from') ?? ''),
                to: path(text(a, 'to') ?? ''),
                dryRun: a['dryRun'] === true,
              },
              roots,
            );
      return { text: JSON.stringify(got), isError: !got.ok };
    }
    return { text: `unknown tool ${tool}`, isError: true };
  };
};

export const serveAsync = (
  call: ReturnType<typeof makeCall>,
  write: (line: string) => void = (line) => process.stdout.write(line),
) => {
  const sync = handler({
    name: 'aide-ide',
    tools: TOOLS,
    call: () => ({ text: 'unreachable', isError: true }),
  });
  const reply = (value: unknown) => write(`${JSON.stringify(value)}\n`);
  return (line: string) => {
    let message: { id?: unknown; method?: unknown; params?: Args } | undefined;
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      message = undefined;
    }
    if (message?.method !== 'tools/call' || message.id === undefined) {
      const out = sync(line);
      if (out !== undefined) reply(out);
      return;
    }
    const { id, params } = message;
    const tool = typeof params?.['name'] === 'string' ? params['name'] : '';
    const args = (params?.['arguments'] ?? {}) as Args;
    const content = (t: string, isError: boolean) => ({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: t }], isError },
    });
    call(tool, args).then(
      (r) => reply(content(r.text, r.isError)),
      (e: unknown) =>
        reply(
          content(
            `tool failed: ${e instanceof Error ? e.message : String(e)}`,
            true,
          ),
        ),
    );
  };
};

const flag = (argv: readonly string[], name: string) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};

const main = () => {
  const argv = process.argv.slice(2);
  const configPath = flag(argv, '--config');
  if (!configPath) {
    process.stderr.write(
      'usage: aide-ide --config <file> [--cache <dir>] [--no-incremental]\n',
    );
    process.exit(2);
  }
  const cwd = process.cwd();
  const cache = flag(argv, '--cache');
  const config = loadIdeConfig(
    resolve(cwd, configPath),
    baseFolder(cwd),
    cache && resolve(cwd, cache),
  );
  const onLine = serveAsync(
    makeCall(config, {
      incremental: !argv.includes('--no-incremental'),
      parent: node.ppid,
      configPath: resolve(cwd, configPath),
    }),
  );
  createInterface({ input: process.stdin }).on('line', onLine);
};

// Started as a program (also through a bin link), not imported.
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename)
  main();
