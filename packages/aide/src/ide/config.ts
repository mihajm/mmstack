// The project list of the IDE tools: which tsconfigs count, each one a project of its own.
// File shape: { "root": ".", "projects": [{ "name": "engine-lib", "tsconfig": "libs/x/tsconfig.lib.json" }] }
// A relative root resolves against the session's project folder (CLAUDE_PROJECT_DIR, which Claude Code
// sets for hooks and for stdio MCP servers), else against the working folder.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { resolveRoot } from '../queries/config.ts';

export interface IdeProject {
  readonly name: string;
  /** Absolute root of the workspace; tsc runs here. */
  readonly root: string;
  /** Absolute tsconfig path. */
  readonly tsconfig: string;
  /** A short stable id of (root, tsconfig), used for cache file names: caches never mix across roots. */
  readonly id: string;
  /** The tsconfig path relative to the root, the same in every root (main checkout or worktree). */
  readonly rel: string;
}

export interface IdeConfig {
  readonly root: string;
  readonly projects: readonly IdeProject[];
  readonly cacheDir: string;
}

/** The cache lives under the home folder unless the config or a flag says otherwise. */
export const DEFAULT_CACHE = join(homedir(), '.cache', 'aide', 'ide');

const fail = (message: string): never => {
  throw new Error(`aide ide config: ${message}`);
};

export const projectId = (root: string, tsconfig: string): string =>
  createHash('sha256')
    .update(`${root}\n${tsconfig}`)
    .digest('hex')
    .slice(0, 16);

export const parseIdeConfig = (
  text: string,
  base: string,
  cacheDir = DEFAULT_CACHE,
): IdeConfig => {
  const doc = JSON.parse(text) as { root?: unknown; projects?: unknown } | null;
  const rootText = doc?.root ?? '.';
  if (typeof rootText !== 'string' || !rootText)
    return fail('"root" must be a non-empty string');
  const root = resolveRoot(rootText, base);
  const list = doc?.projects;
  if (!Array.isArray(list) || !list.length)
    return fail('"projects" must be a non-empty list');
  const seen = new Set<string>();
  const projects = list.map((entry: unknown, i): IdeProject => {
    const e = (entry ?? {}) as Record<string, unknown>;
    const name = e['name'];
    const tsconfig = e['tsconfig'];
    if (typeof name !== 'string' || !name)
      return fail(`project ${i} needs a "name"`);
    if (seen.has(name)) return fail(`project name ${name} is used twice`);
    seen.add(name);
    if (typeof tsconfig !== 'string' || !tsconfig)
      return fail(`project ${name} needs a "tsconfig"`);
    const abs = resolve(root, tsconfig);
    return {
      name,
      root,
      tsconfig: abs,
      id: projectId(root, abs),
      rel: relative(root, abs),
    };
  });
  return { root, projects, cacheDir };
};

/** The folder relative roots resolve against: the session's project folder, else `cwd`. */
export const baseFolder = (cwd: string): string =>
  process.env['CLAUDE_PROJECT_DIR'] || cwd;

export const loadIdeConfig = (
  path: string,
  base: string,
  cacheDir?: string,
): IdeConfig => parseIdeConfig(readFileSync(path, 'utf8'), base, cacheDir);

/** The same project list in another root (a worktree of the main checkout, or the main checkout). */
export const atRoot = (config: IdeConfig, root: string): IdeConfig =>
  root === config.root
    ? config
    : {
        root,
        cacheDir: config.cacheDir,
        projects: config.projects.map((p) => {
          const tsconfig = resolve(root, p.rel);
          return {
            name: p.name,
            root,
            tsconfig,
            id: projectId(root, tsconfig),
            rel: p.rel,
          };
        }),
      };
