// The only door to git for the plan tool. Every call names the repository root explicitly (never the
// current folder) and runs git with an argument list, no shell. Reads go through an allowlist of
// read-only subcommands; the only writes are `hash-object -w` (a blob) and `update-ref --stdin`
// transactions whose refs all lie under refs/aide/.
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

export const NAMESPACE = 'refs/aide/';

/** A refusal the caller should show as is (a bad name, a missing plan, a backwards move). */
export class Refusal extends Error {}

const READS = new Set([
  'rev-parse',
  'for-each-ref',
  'merge-base',
  'cat-file',
  'log',
]);

// Variables that would point git somewhere other than the given root, or rename its refs.
const REDIRECTS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
];

export interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** The real path of a repository root; refuses a relative or missing path. */
export const checkRoot = (root: string): string => {
  if (typeof root !== 'string' || !isAbsolute(root)) {
    throw new Refusal(
      `aide-plan: the repository root must be an absolute path, got ${root}`,
    );
  }
  if (!existsSync(root)) throw new Refusal(`aide-plan: no such folder ${root}`);
  return realpathSync(root);
};

const exec = (root: string, args: readonly string[], input?: string): Run => {
  const at = checkRoot(root);
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of REDIRECTS) delete env[k];
  // Discovery may not climb above the root: a root that is not itself a repository fails.
  env['GIT_CEILING_DIRECTORIES'] = dirname(at);
  env['GIT_OPTIONAL_LOCKS'] = '0';
  env['GIT_TERMINAL_PROMPT'] = '0';
  const full = [
    '-C',
    at,
    '-c',
    'gc.auto=0',
    '-c',
    'maintenance.auto=false',
    '-c',
    'core.quotePath=false',
    ...args,
  ];
  const r = spawnSync('git', full, {
    encoding: 'utf8',
    cwd: at,
    env,
    ...(input === undefined ? {} : { input }),
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

/** Runs a read-only git subcommand; any other subcommand throws before git starts. */
export const read = (root: string, args: readonly string[]): Run => {
  const sub = args[0] ?? '';
  if (!READS.has(sub))
    throw new Error(`aide-plan: ${sub} is not an allowed read`);
  return exec(root, args);
};

/** Like `read`, but a non-zero exit throws with git's message. */
export const readOk = (root: string, args: readonly string[]): string => {
  const r = read(root, args);
  if (r.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed: ${r.stderr.trim() || `exit ${r.status}`}`,
    );
  }
  return r.stdout;
};

/** Writes a blob into the object store and returns its hash. */
export const writeBlob = (root: string, text: string): string => {
  const r = exec(root, ['hash-object', '-w', '--no-filters', '--stdin'], text);
  if (r.status !== 0)
    throw new Error(`git hash-object failed: ${r.stderr.trim()}`);
  return r.stdout.trim();
};

export type RefOp =
  | { readonly op: 'create'; readonly ref: string; readonly to: string }
  | {
      readonly op: 'update';
      readonly ref: string;
      readonly to: string;
      readonly from: string;
    }
  | { readonly op: 'delete'; readonly ref: string; readonly from: string };

const HASH = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const SAFE_REF = /^refs\/aide\/(plans|meta)\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Applies the ref changes as one transaction: all or none, and each fails when the ref no longer
 * holds the expected old value. Refs outside refs/aide/ throw before git starts.
 */
export const updateRefs = (root: string, ops: readonly RefOp[]): void => {
  for (const o of ops) {
    if (
      !SAFE_REF.test(o.ref) ||
      o.ref.includes('..') ||
      o.ref.endsWith('.lock')
    ) {
      throw new Error(
        `aide-plan: refusing to write ${o.ref}: outside ${NAMESPACE}`,
      );
    }
    for (const h of [
      o.op === 'delete' ? o.from : o.to,
      o.op === 'update' ? o.from : '',
    ]) {
      if (h !== '' && !HASH.test(h))
        throw new Error(`aide-plan: not a full hash: ${h}`);
    }
  }
  const lines = ops.map((o) =>
    o.op === 'create'
      ? `create ${o.ref} ${o.to}`
      : o.op === 'update'
        ? `update ${o.ref} ${o.to} ${o.from}`
        : `delete ${o.ref} ${o.from}`,
  );
  const r = exec(root, ['update-ref', '--stdin'], `${lines.join('\n')}\n`);
  if (r.status !== 0) {
    throw new Refusal(
      `aide-plan: the plan's refs changed underneath this call, nothing written (${r.stderr.trim()})`,
    );
  }
};
