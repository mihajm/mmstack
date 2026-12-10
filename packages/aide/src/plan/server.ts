#!/usr/bin/env node
// The `aide-plan` MCP server: plan baselines kept as refs under refs/aide/. Usage:
//   aide-plan --repo <absolute root> [--main <branch>]
// --repo is required and never defaulted to the current folder; --main defaults to develop, else
// main, else master. The server holds no state: every call reads the refs afresh.
import { realpathSync } from 'node:fs';
import { serve, type Tool } from '../queries/stdio.ts';
import { checkRoot, Refusal } from './git.ts';
import {
  defaultMain,
  planAdvance,
  planAmend,
  planClose,
  planList,
  planOpen,
  planPreview,
  planRecheck,
  type Repo,
} from './ops.ts';

const str = { type: 'string' } as const;
const name = {
  type: 'string',
  description: 'The plan name: letters, digits, ".", "_", "-".',
};
const paths = {
  type: 'array',
  items: str,
  description:
    'Footprint: repository-relative paths or globs. "**" crosses folders, "*" and "?" do not; a path also covers everything under it.',
};
const plan = {
  type: 'string',
  description: 'The path of the plan\'s document ("" clears on amend).',
};
const branch = {
  type: 'string',
  description: 'The work branch (local; "" clears on amend).',
};

export const TOOLS: readonly Tool[] = [
  {
    name: 'plan_open',
    description:
      "Create a plan whose base is the main branch's tip, or `at` (a commit on the main branch). Refuses an existing name or a non-ancestor. Prints the git worktree command to start the work; runs nothing.",
    inputSchema: {
      type: 'object',
      properties: { name, plan, paths, at: str, branch },
      required: ['name'],
    },
  },
  {
    name: 'plan_amend',
    description:
      "Replace a plan's document path, footprint or work branch. Never moves the base.",
    inputSchema: {
      type: 'object',
      properties: { name, plan, paths, branch },
      required: ['name'],
    },
  },
  {
    name: 'plan_list',
    description:
      'Every plan: base (short hash, date, subject), how far the main branch is ahead, how many of those commits touch the footprint, the plan document, and the worktree command.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'plan_recheck',
    description:
      "Read-only. The commits from the plan's base to the main branch's tip that touch its footprint (hash, date, subject, matching files), the range's size, and where the work branch stands. Moves nothing.",
    inputSchema: { type: 'object', properties: { name }, required: ['name'] },
  },
  {
    name: 'plan_advance',
    description:
      "Move the base forward to `to`; default the work branch's merge base with the main branch when a work branch exists, else the main branch's tip. Records the old base. Refuses to move backwards.",
    inputSchema: {
      type: 'object',
      properties: { name, to: str },
      required: ['name'],
    },
  },
  {
    name: 'plan_close',
    description:
      "Remove the plan's refs and return its last state as text to keep.",
    inputSchema: { type: 'object', properties: { name }, required: ['name'] },
  },
  {
    name: 'plan_preview',
    description:
      'What plan_recheck would print for this base and footprint, without creating a plan.',
    inputSchema: {
      type: 'object',
      properties: { base: str, paths },
      required: ['base'],
    },
  },
];

type Args = Record<string, unknown>;
const s = (a: Args, k: string) => (typeof a[k] === 'string' ? a[k] : undefined);
const list = (a: Args, k: string) =>
  Array.isArray(a[k])
    ? a[k].filter((p): p is string => typeof p === 'string')
    : undefined;
/** Only the keys that are present, so absent stays absent under exactOptionalPropertyTypes. */
const pick = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };

export const makeCall =
  (repo: Repo) =>
  (tool: string, a: Args): { text: string; isError: boolean } => {
    try {
      const n = s(a, 'name') ?? '';
      const text =
        tool === 'plan_open'
          ? planOpen(repo, {
              name: n,
              ...pick({
                plan: s(a, 'plan'),
                paths: list(a, 'paths'),
                at: s(a, 'at'),
              }),
              ...pick({ branch: s(a, 'branch') }),
            })
          : tool === 'plan_amend'
            ? planAmend(repo, {
                name: n,
                ...pick({
                  plan: s(a, 'plan'),
                  paths: list(a, 'paths'),
                  branch: s(a, 'branch'),
                }),
              })
            : tool === 'plan_list'
              ? planList(repo)
              : tool === 'plan_recheck'
                ? planRecheck(repo, { name: n })
                : tool === 'plan_advance'
                  ? planAdvance(repo, { name: n, ...pick({ to: s(a, 'to') }) })
                  : tool === 'plan_close'
                    ? planClose(repo, { name: n })
                    : tool === 'plan_preview'
                      ? planPreview(repo, {
                          base: s(a, 'base') ?? '',
                          ...pick({ paths: list(a, 'paths') }),
                        })
                      : undefined;
      if (text === undefined)
        return { text: `unknown tool ${tool}`, isError: true };
      return { text, isError: false };
    } catch (e) {
      if (e instanceof Refusal) return { text: e.message, isError: true };
      throw e;
    }
  };

const flag = (argv: readonly string[], key: string) => {
  const at = argv.indexOf(key);
  return at >= 0 ? argv[at + 1] : undefined;
};

const main = () => {
  const argv = process.argv.slice(2);
  const given = flag(argv, '--repo');
  if (!given || !given.startsWith('/')) {
    process.stderr.write(
      'usage: aide-plan --repo <absolute repository root> [--main <branch>]\n',
    );
    process.exit(2);
  }
  const root = checkRoot(given);
  const repo: Repo = { root, main: flag(argv, '--main') ?? defaultMain(root) };
  serve({ name: 'aide-plan', tools: TOOLS, call: makeCall(repo) });
};

// Started as a program (also through a bin link), not imported.
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename)
  main();
