#!/usr/bin/env node
// PreToolUse hook client (Edit|Write): takes this session's baseline for every listed project that
// may contain the file and has none yet. Prints nothing, never blocks. Budget default 8 s.
// Usage: aide-hook-pre [--config <file>] [--budget <s>] [--cache <dir>]
import { beforeEdit, main } from './hook.ts';

await main(beforeEdit, 8);
