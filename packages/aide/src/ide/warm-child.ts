// The detached warm-up child that hook-start.ts starts: checks every project of one root, then exits.
// Usage: node warm-child.ts --config <file> --root <root> --cache <dir> [--no-incremental]
import { resolve } from 'node:path';
import { atRoot, loadIdeConfig } from './config.ts';
import { warmUp } from './warm.ts';

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};
const root = resolve(flag('--root') ?? process.cwd());
const config = atRoot(
  loadIdeConfig(resolve(flag('--config') ?? ''), root, flag('--cache')),
  root,
);
try {
  await warmUp(config, !argv.includes('--no-incremental'));
} catch {
  // nothing to report to: the hook returned long ago
}
