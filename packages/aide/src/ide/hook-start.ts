#!/usr/bin/env node
// SessionStart hook client: records the session and starts the warm-up of its starting root
// (AIDE_IDE_ROOT or a target set earlier, else CLAUDE_PROJECT_DIR / the hook's cwd) in a detached
// child, then returns at once with no output. Never fails the session start.
// Usage: aide-hook-start [--config <file>] [--cache <dir>] [--no-incremental]
import { resolve } from 'node:path';
import { baseFolder, loadIdeConfig } from './config.ts';
import { main, type HookInput, type HookOptions } from './hook.ts';
import { sessionMeta, sessionTarget, validRoot } from './target.ts';
import { startWarmUp } from './warm.ts';

export const sessionStart = async (
  input: HookInput,
  options: HookOptions,
): Promise<string> => {
  if (!input.session_id) return '';
  const cwd = input.cwd ?? process.cwd();
  const configPath = resolve(cwd, options.config);
  const base = loadIdeConfig(configPath, baseFolder(cwd), options.cache);
  const root =
    sessionTarget(base, sessionMeta(base, input.session_id)) ?? base.root;
  if (!validRoot(base, root)) return '';
  startWarmUp(configPath, root, base.cacheDir, options.incremental !== false);
  return '';
};

await main(sessionStart, 1);
