// The two Claude Code hook clients' shared body. Contract (code.claude.com/docs/en/hooks, read
// 2026-11-16): the hook's JSON arrives on stdin (`session_id`, `cwd`, `hook_event_name`, `tool_name`,
// `tool_input.file_path` absolute for Write and Edit); exit 0 with no output = no decision, the tool
// call goes on; PostToolUse may print one JSON object
// `{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"..."}}`.
// Neither client ever blocks, denies or fails a tool call: every error ends in exit 0 and no output.
import { relative, resolve } from 'node:path';
import { atRoot, baseFolder, loadIdeConfig, type IdeConfig } from './config.ts';
import { isEmpty, render, report, settle, takeBaselines } from './ops.ts';
import { node, readStdin, real } from './proc.ts';
import { coverageNotice } from './session.ts';
import { place } from './target.ts';
import { killActive } from './tsc.ts';

export interface HookInput {
  readonly session_id?: string;
  readonly cwd?: string;
  readonly hook_event_name?: string;
  readonly tool_name?: string;
  readonly tool_input?: {
    readonly file_path?: string;
    readonly notebook_path?: string;
  };
}

export interface HookOptions {
  readonly config: string;
  readonly cache?: string | undefined;
  /** Seconds. */
  readonly budget: number;
  readonly incremental?: boolean;
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

export const parseArgs = (
  argv: readonly string[],
  budget: number,
): HookOptions => {
  const flag = (name: string) => {
    const at = argv.indexOf(name);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const seconds = Number(flag('--budget') ?? budget);
  return {
    config: flag('--config') ?? resolve(process.cwd(), 'aide.ide.json'),
    cache: flag('--cache'),
    budget: Number.isFinite(seconds) && seconds > 0 ? seconds : budget,
    incremental: !argv.includes('--no-incremental'),
  };
};

type Prepared =
  | {
      readonly kind: 'target';
      readonly config: IdeConfig;
      readonly session: string;
      readonly file: string;
    }
  | { readonly kind: 'line'; readonly line: string };

const context = (text: string) =>
  text
    ? JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: text,
        },
      })
    : '';

/** The starting config (root: CLAUDE_PROJECT_DIR, else the hook's cwd) and where the file stands. */
const prepare = (
  input: HookInput,
  options: HookOptions,
  notify: boolean,
): Prepared | undefined => {
  if (!input.session_id || !input.tool_name || !EDIT_TOOLS.has(input.tool_name))
    return undefined;
  const raw = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (!raw) return undefined;
  const cwd = input.cwd ?? process.cwd();
  const base = loadIdeConfig(
    resolve(cwd, options.config),
    baseFolder(cwd),
    options.cache,
  );
  const session = input.session_id;
  const file = real(resolve(cwd, raw));
  const at = place(base, session, file, notify);
  if (at.kind === 'ignore') {
    if (!notify || !at.root) return undefined;
    const line = coverageNotice(atRoot(base, at.root), session, file, []);
    return line ? { kind: 'line', line } : undefined;
  }
  if (at.kind === 'outside') {
    if (!at.first) return undefined;
    return {
      kind: 'line',
      line: `aide-ide: ${relative(at.root, file)} is in root ${at.root}, not this session's target ${at.target}; edits there are not checked. Call the target tool (aide-ide) to switch.`,
    };
  }
  return { kind: 'target', config: at.config, session, file };
};

/** Before an edit: take the missing baselines; prints nothing, whatever happens. */
export const beforeEdit = async (
  input: HookInput,
  options: HookOptions,
): Promise<string> => {
  const ready = prepare(input, options, false);
  if (ready?.kind !== 'target') return '';
  await takeBaselines(ready.config, ready.session, [ready.file], {
    deadline: Date.now() + options.budget * 1000,
    ...(options.incremental === false ? { incremental: false } : {}),
  });
  return '';
};

/**
 * After an edit: the delta as added context. Nothing when the delta is empty, except on the edit
 * that clears the errors an earlier edit introduced, and the once-per-folder coverage line.
 */
export const afterEdit = async (
  input: HookInput,
  options: HookOptions,
): Promise<string> => {
  const ready = prepare(input, options, true);
  if (!ready) return '';
  if (ready.kind === 'line') return context(ready.line);
  const { config, session, file } = ready;
  const outcomes = await report(config, session, [file], {
    deadline: Date.now() + options.budget * 1000,
    markMissing: true,
    ...(options.incremental === false ? { incremental: false } : {}),
  });
  const cleared = settle(config, session, outcomes);
  const quiet = !outcomes.length || (isEmpty(outcomes) && !cleared.length);
  const lines = [
    quiet ? '' : render(config.root, outcomes),
    coverageNotice(
      config,
      session,
      file,
      outcomes.map((o) => o.project),
    ),
  ];
  return context(lines.filter(Boolean).join('\n'));
};

const stop = () => {
  killActive();
  process.exit(0);
};

/** Runs a client as a process: stdin in, stdout out, exit 0 always. */
export const main = async (
  run: (input: HookInput, options: HookOptions) => Promise<string>,
  budget: number,
) => {
  node.on('SIGTERM', stop);
  node.on('SIGINT', stop);
  let out = '';
  try {
    const input = JSON.parse(await readStdin()) as HookInput;
    out = await run(input, parseArgs(process.argv.slice(2), budget));
  } catch (e) {
    if (process.env['AIDE_IDE_DEBUG'])
      process.stderr.write(`aide-ide hook: ${String(e)}\n`);
    out = '';
  }
  if (out) process.stdout.write(`${out}\n`);
  killActive();
  node.exitCode = 0;
};
