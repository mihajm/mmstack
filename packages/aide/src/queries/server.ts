#!/usr/bin/env node
// The compiler query server. Usage:
//   aide-queries --config <projects.json> [--cache <dir>]
// Relative project roots in the config resolve against the working folder the server starts in.
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, type ProjectConfig } from './config.ts';
import { makeService, TOOLS } from './service.ts';
import { serve } from './stdio.ts';
import { makeStore } from './store.ts';

/** The cache lives under the home folder unless `--cache` says otherwise. */
export const DEFAULT_CACHE = join(homedir(), '.cache', 'aide', 'queries');

const flag = (argv: readonly string[], name: string): string | undefined => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};

/** The config, read again whenever the file changes, so edits apply without a restart. */
export const watchedConfig = (path: string, cwd: string) => {
  let stamp = '';
  let projects: readonly ProjectConfig[] = [];
  return (): readonly ProjectConfig[] => {
    const s = statSync(path, { throwIfNoEntry: false });
    const now = s ? `${s.mtimeMs}:${s.size}` : 'missing';
    if (now !== stamp) {
      projects = loadConfig(path, cwd);
      stamp = now;
    }
    return projects;
  };
};

const main = () => {
  const argv = process.argv.slice(2);
  const config = flag(argv, '--config');
  if (!config) {
    process.stderr.write(
      'usage: aide-queries --config <projects.json> [--cache <dir>]\n',
    );
    process.exit(2);
  }
  const cwd = process.cwd();
  const projects = watchedConfig(resolve(cwd, config), cwd);
  projects();
  const cacheDir = resolve(cwd, flag(argv, '--cache') ?? DEFAULT_CACHE);
  const service = makeService(projects, makeStore({ cacheDir }));
  serve({ name: 'aide-queries', tools: TOOLS, call: service.call });
};

// Started as a program (also through a bin link), not imported.
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename)
  main();
