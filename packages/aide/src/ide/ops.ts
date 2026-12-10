// The flows the hooks and the MCP tools share: take baselines before an edit, report the delta after.
// Checks run one after another (never two compiler runs from one caller at once), cheapest first.
import { check, lastResult, type Checked, type Keyed } from './check.ts';
import type { IdeConfig, IdeProject } from './config.ts';
import {
  delta,
  formatList,
  membership,
  mergeDeltas,
  readBaseline,
  readMeta,
  writeBaseline,
  writeMeta,
  type Delta,
} from './session.ts';
import { COMPILER, ownCompiler } from './tsc.ts';

export interface Budget {
  /** After an edit: a project with no baseline gets a 'missing' one instead of a listing. */
  readonly markMissing?: boolean;
  /** Date.now() deadline for all checks of the call. */
  readonly deadline?: number;
  /** `--incremental` with build-info in the cache (default true; measured faster, see the log). */
  readonly incremental?: boolean;
  readonly onRun?: (project: string) => void;
}

const byCost = (config: IdeConfig, projects: readonly IdeProject[]) =>
  projects.toSorted(
    (a, b) =>
      (lastResult(config.cacheDir, a)?.ms ?? 1e9) -
      (lastResult(config.cacheDir, b)?.ms ?? 1e9),
  );

const run = (
  config: IdeConfig,
  project: IdeProject,
  budget: Budget,
): Promise<Checked> =>
  check(project, {
    cacheDir: config.cacheDir,
    ...(budget.deadline === undefined ? {} : { deadline: budget.deadline }),
    incremental: budget.incremental !== false,
    ...(budget.onRun ? { onRun: budget.onRun } : {}),
  });

const missing = (
  config: IdeConfig,
  session: string,
  p: IdeProject,
  reason: string,
) =>
  writeBaseline(config.cacheDir, session, p, {
    status: 'missing',
    takenAt: Date.now(),
    reason,
  });

/** The projects a list of files touches (members and candidates), or every project for none. */
export const touched = (
  config: IdeConfig,
  files: readonly string[] | undefined,
) => {
  if (!files?.length)
    return { members: config.projects, candidates: [] as IdeProject[] };
  const members = new Set<IdeProject>();
  const candidates = new Set<IdeProject>();
  for (const f of files) {
    const m = membership(config, f);
    for (const p of m.members) members.add(p);
    for (const p of m.candidates) candidates.add(p);
  }
  return {
    members: [...members],
    candidates: [...candidates].filter((p) => !members.has(p)),
  };
};

/**
 * Before an edit: a baseline for every project that has none in this session and may contain the
 * files. Past the deadline, the projects not done are marked missing. Never throws.
 */
export const takeBaselines = async (
  config: IdeConfig,
  session: string,
  files: readonly string[],
  budget: Budget,
) => {
  const { members, candidates } = touched(config, files);
  const todo = byCost(
    config,
    [...members, ...candidates].filter(
      (p) => !readBaseline(config.cacheDir, session, p),
    ),
  );
  const outcome: Record<string, string> = {};
  for (const p of todo) {
    // one run at a time, by design
    const got = await run(config, p, budget);
    if (got.status === 'done') {
      writeBaseline(config.cacheDir, session, p, {
        status: 'taken',
        takenAt: got.result.startedAt,
        diagnostics: got.result.diagnostics,
      });
      outcome[p.name] = 'taken';
    } else {
      // A baseline taken after the edit would hide what the edit broke: missing, until reset_baseline.
      missing(
        config,
        session,
        p,
        `the check before the first edit did not finish (${got.status})`,
      );
      outcome[p.name] = 'missing';
    }
  }
  return outcome;
};

/** Replaces the baselines of the touched projects (all, for no files) with the current state. */
export const resetBaselines = async (
  config: IdeConfig,
  session: string,
  files: readonly string[] | undefined,
  budget: Budget,
) => {
  const { members, candidates } = touched(config, files);
  const lines: string[] = [];
  for (const p of byCost(config, [...members, ...candidates])) {
    // one run at a time, by design
    const got = await run(config, p, budget);
    if (got.status !== 'done') {
      lines.push(
        `${p.name}: check did not finish (${got.status}); baseline unchanged`,
      );
      continue;
    }
    if (
      !members.includes(p) &&
      !files?.some((f) => got.result.files.includes(f))
    )
      continue;
    writeBaseline(config.cacheDir, session, p, {
      status: 'taken',
      takenAt: got.result.startedAt,
      diagnostics: got.result.diagnostics,
    });
    lines.push(
      `${p.name}: baseline reset, ${got.result.diagnostics.length} errors`,
    );
  }
  return lines.length
    ? lines.join('\n')
    : 'no listed project contains these files';
};

export type Outcome =
  | { readonly project: string; readonly kind: 'delta'; readonly delta: Delta }
  | {
      readonly project: string;
      readonly kind: 'missing';
      readonly reason: string;
    }
  | {
      readonly project: string;
      readonly kind: 'none';
      readonly current: readonly Keyed[];
    }
  | {
      readonly project: string;
      readonly kind: 'unfinished';
      readonly detail: string;
    };

/** After an edit, or on request: the delta per touched project. */
export const report = async (
  config: IdeConfig,
  session: string,
  files: readonly string[] | undefined,
  budget: Budget,
): Promise<readonly Outcome[]> => {
  const { members, candidates } = touched(config, files);
  const out: Outcome[] = [];
  for (const p of byCost(config, [...members, ...candidates])) {
    const base = readBaseline(config.cacheDir, session, p);
    const never = 'no baseline was taken before the edit';
    if (
      members.includes(p) &&
      (base?.status === 'missing' || (!base && budget.markMissing))
    ) {
      if (!base) missing(config, session, p, never);
      out.push({
        project: p.name,
        kind: 'missing',
        reason: base?.status === 'missing' ? base.reason : never,
      });
      continue;
    }
    // one run at a time, by design
    const got = await run(config, p, budget);
    if (got.status !== 'done') {
      out.push({
        project: p.name,
        kind: 'unfinished',
        detail:
          got.status === 'failed'
            ? `failed: ${got.detail.split('\n')[0] ?? ''}`
            : got.status,
      });
      continue;
    }
    // A candidate that turns out not to contain any of the files is not reported.
    if (
      !members.includes(p) &&
      !files?.some((f) => got.result.files.includes(f))
    )
      continue;
    if (!base && budget.markMissing) {
      missing(config, session, p, never);
      out.push({ project: p.name, kind: 'missing', reason: never });
    } else if (!base)
      out.push({
        project: p.name,
        kind: 'none',
        current: got.result.diagnostics,
      });
    else if (base.status === 'missing') {
      out.push({ project: p.name, kind: 'missing', reason: base.reason });
    } else
      out.push({
        project: p.name,
        kind: 'delta',
        delta: delta(base.diagnostics, got.result.diagnostics),
      });
  }
  return out;
};

export const isEmpty = (outcomes: readonly Outcome[]) =>
  outcomes.every(
    (o) =>
      o.kind === 'delta' && !o.delta.introduced.length && !o.delta.fixed.length,
  );

/**
 * Records which projects the edit hook last showed with introduced errors, and returns the ones
 * that are now back at their baseline: an edit that clears errors must not look like a hook that
 * did not run.
 */
export const settle = (
  config: IdeConfig,
  session: string,
  outcomes: readonly Outcome[],
): readonly string[] => {
  const meta = readMeta(config.cacheDir, session);
  const open = new Set(meta?.open);
  const before = open.size;
  const cleared: string[] = [];
  for (const o of outcomes) {
    if (o.kind !== 'delta') continue;
    const key = `${config.root}:${o.project}`;
    if (o.delta.introduced.length) open.add(key);
    else if (open.delete(key)) cleared.push(o.project);
  }
  if (meta && (cleared.length || open.size !== before))
    writeMeta(config.cacheDir, { ...meta, open: [...open] });
  return cleared;
};

/** Which compiler checked, and the workspace's own when that is another version. */
const checkedWith = (root: string) => {
  const own = ownCompiler(root);
  return own && own !== COMPILER
    ? `checked with TypeScript ${COMPILER}; this workspace's own is ${own} and may report differently`
    : `checked with TypeScript ${COMPILER}`;
};

export interface RenderOptions {
  /** At most this many errors per list (default 40). */
  readonly cap?: number;
  /** Also list the baseline errors that are still there. */
  readonly unchanged?: boolean;
}

/** The text of a report. */
export const render = (
  root: string,
  outcomes: readonly Outcome[],
  options: RenderOptions = {},
): string => {
  const cap = options.cap ?? 40;
  const lines: string[] = [];
  const deltas = outcomes.filter((o) => o.kind === 'delta');
  const d = mergeDeltas(deltas.map((o) => o.delta));
  const others = outcomes.some((o) => o.kind !== 'delta');
  // An empty delta beside other notices adds nothing: the notices stand alone.
  if (deltas.length && (d.introduced.length || d.fixed.length || !others)) {
    const names = deltas.map((o) => o.project).join(', ');
    lines.push(
      `aide-ide: ${d.introduced.length} introduced, ${d.fixed.length} fixed, ${d.unchanged.length} unchanged since the session baseline (${names}); ${checkedWith(root)}`,
    );
    if (d.introduced.length)
      lines.push('introduced:', ...formatList(root, d.introduced, cap));
    if (d.fixed.length) lines.push('fixed:', ...formatList(root, d.fixed, cap));
    if (options.unchanged && d.unchanged.length)
      lines.push('unchanged:', ...formatList(root, d.unchanged, cap));
  }
  for (const o of outcomes) {
    if (o.kind === 'missing') {
      lines.push(
        `aide-ide: ${o.project}: baseline missing (${o.reason}); no delta. Call reset_baseline (aide-ide) to start one from the current state.`,
      );
    } else if (o.kind === 'none') {
      lines.push(
        `aide-ide: ${o.project}: no baseline in this session; ${o.current.length} current errors, ${checkedWith(root)}. Call reset_baseline to take one.`,
        ...formatList(root, o.current, cap),
      );
    }
  }
  const unfinished = outcomes.filter((o) => o.kind === 'unfinished');
  if (unfinished.length) {
    const names = unfinished
      .map((o) => `${o.project} (${o.detail})`)
      .join(', ');
    lines.push(
      `aide-ide: the check did not finish for ${names}; call the diagnostics tool (aide-ide) for the result.`,
    );
  }
  return lines.join('\n');
};
