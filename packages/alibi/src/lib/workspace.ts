import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { searchForWorkspaceRoot } from 'vite';
import { settingsFiles } from './settings';

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/**
 * The folder a settings file is read from, for a run or a command started in `dir`, as a real path: walking up
 * from it, the first folder that holds a settings file; with none, the workspace root by vite's own rule.
 */
export function settingsRoot(dir: string): string {
  const from = real(dir);
  for (let at = from; ;) {
    if (settingsFiles(at).length > 0) return at;
    const up = dirname(at);
    if (up === at) return real(searchForWorkspaceRoot(from));
    at = up;
  }
}
