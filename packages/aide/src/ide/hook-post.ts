#!/usr/bin/env node
// PostToolUse hook client (Edit|Write): the delta against this session's baselines for the projects
// that contain the edited file, as additionalContext; no output when the delta is empty.
// Budget default 6 s. Usage: aide-hook-post [--config <file>] [--budget <s>]
import { afterEdit, main } from './hook.ts';

await main(afterEdit, 6);
