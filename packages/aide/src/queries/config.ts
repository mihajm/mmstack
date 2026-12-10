// The project list: which repositories the server answers for, and how each is opened.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export interface ProjectConfig {
  readonly name: string;
  /** Absolute root, resolved. */
  readonly root: string;
  /** Absolute tsconfig paths, resolved against the root. */
  readonly tsconfigs: readonly string[];
  readonly exclude: readonly string[];
}

const fail = (message: string): never => {
  throw new Error(`aide query config: ${message}`);
};

const trimSlash = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p);

/** `~` and `~/...` resolve against the home folder; any other relative path against `cwd`. */
export const resolveRoot = (root: string, cwd: string): string => {
  if (root === '~') return homedir();
  if (root.startsWith('~/')) return trimSlash(join(homedir(), root.slice(2)));
  return trimSlash(isAbsolute(root) ? resolve(root) : resolve(cwd, root));
};

const strings = (value: unknown, what: string): readonly string[] => {
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || list.some((v) => typeof v !== 'string')) {
    return fail(`${what} must be a string or a list of strings`);
  }
  return list as readonly string[];
};

/** Parses and validates a config document. Relative roots resolve against `cwd`. */
export const parseConfig = (
  text: string,
  cwd: string,
): readonly ProjectConfig[] => {
  const doc: unknown = JSON.parse(text);
  const list = (doc as { projects?: unknown } | null)?.projects;
  if (!Array.isArray(list) || !list.length)
    return fail('"projects" must be a non-empty list');
  const seen = new Set<string>();
  return list.map((entry: unknown, i): ProjectConfig => {
    const e = (entry ?? {}) as Record<string, unknown>;
    const name = e['name'];
    const root = e['root'];
    if (typeof name !== 'string' || !name)
      return fail(`project ${i} needs a "name"`);
    if (seen.has(name)) return fail(`project name ${name} is used twice`);
    seen.add(name);
    if (typeof root !== 'string' || !root)
      return fail(`project ${name} needs a "root"`);
    const tsconfigs = strings(e['tsconfig'], `project ${name} "tsconfig"`);
    if (!tsconfigs.length)
      return fail(`project ${name} needs at least one "tsconfig"`);
    const abs = resolveRoot(root, cwd);
    return {
      name,
      root: abs,
      tsconfigs: tsconfigs.map((t) => resolve(abs, t)),
      exclude:
        e['exclude'] === undefined
          ? []
          : strings(e['exclude'], `project ${name} "exclude"`),
    };
  });
};

export const loadConfig = (
  path: string,
  cwd: string,
): readonly ProjectConfig[] => parseConfig(readFileSync(path, 'utf8'), cwd);
