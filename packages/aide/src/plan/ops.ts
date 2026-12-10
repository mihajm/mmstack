// The plan operations. Each takes the repository explicitly ({root, main}) and returns text; a
// refusal throws `Refusal`. Only open, amend, advance and close write, and only under refs/aide/.
import { checkRoot, Refusal } from './git.ts';
import { checkBranch, checkName } from './match.ts';
import {
  describeCommit,
  rangeOf,
  renderTouching,
  type Range,
} from './range.ts';
import {
  branchTip,
  commitOrRefuse,
  createPlan,
  deletePlan,
  isAncestor,
  mergeBase,
  metaText,
  mustRead,
  planNames,
  readPlan,
  writePlan,
  type Meta,
  type Plan,
} from './store.ts';

export interface Repo {
  /** Absolute path of the repository root; never defaulted. */
  readonly root: string;
  /** The main branch (or any revision naming its tip, e.g. origin/develop). */
  readonly main: string;
}

/** `develop` when that branch exists, else `main`, else `master`. */
export const defaultMain = (root: string): string => {
  for (const b of ['develop', 'main', 'master'])
    if (branchTip(checkRoot(root), b)) return b;
  throw new Refusal(
    `aide-plan: ${root} has no develop, main or master branch; pass --main`,
  );
};

const tipOf = (repo: Repo) =>
  commitOrRefuse(repo.root, repo.main, 'main branch');

const oneLine = (root: string, hash: string) => {
  const d = describeCommit(root, hash);
  return `${d.short} (${d.date}) ${d.subject}`;
};

const paths = (v: unknown): string[] | undefined =>
  Array.isArray(v)
    ? v.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
    : undefined;

/** The command a person would run to start the work; the tool never runs it. */
const worktreeHint = (
  root: string,
  plan: { name: string; base: string; branch?: string },
) => {
  const short = describeCommit(root, plan.base).short;
  if (plan.branch && branchTip(root, plan.branch)) {
    return `git worktree add <path> ${plan.branch}`;
  }
  return `git worktree add -b ${plan.branch ?? '<branch>'} <path> ${short}`;
};

export interface OpenArgs {
  readonly name: string;
  readonly plan?: string;
  readonly paths?: readonly string[];
  readonly at?: string;
  readonly branch?: string;
}

export const planOpen = (repo: Repo, a: OpenArgs): string => {
  const name = checkName(a.name);
  const tip = tipOf(repo);
  if (readPlan(repo.root, name))
    throw new Refusal(`aide-plan: a plan named ${name} exists`);
  const base =
    a.at === undefined ? tip : commitOrRefuse(repo.root, a.at, 'commit');
  if (!isAncestor(repo.root, base, tip)) {
    throw new Refusal(`aide-plan: ${a.at} is not an ancestor of ${repo.main}`);
  }
  const branch = a.branch ? checkBranch(a.branch) : undefined;
  const meta: Meta = {
    ...(a.plan ? { plan: a.plan } : {}),
    paths: paths(a.paths) ?? [],
    ...(branch ? { branch } : {}),
    history: [],
  };
  createPlan(repo.root, name, base, meta);
  return [
    `opened ${name} at ${oneLine(repo.root, base)}`,
    `to start the work: ${worktreeHint(repo.root, { name, base, ...(branch ? { branch } : {}) })}`,
  ].join('\n');
};

export interface AmendArgs {
  readonly name: string;
  readonly plan?: string;
  readonly paths?: readonly string[];
  readonly branch?: string;
}

/** Replaces the given fields ("" clears the plan's path or the branch, [] clears the footprint). */
export const planAmend = (repo: Repo, a: AmendArgs): string => {
  const plan = mustRead(repo.root, checkName(a.name));
  const doc = a.plan === undefined ? plan.plan : a.plan || undefined;
  const branch =
    a.branch === undefined
      ? plan.branch
      : a.branch
        ? checkBranch(a.branch)
        : undefined;
  const meta: Meta = {
    ...(doc ? { plan: doc } : {}),
    paths: paths(a.paths) ?? plan.paths,
    ...(branch ? { branch } : {}),
    history: plan.history,
  };
  writePlan(repo.root, plan, meta);
  return `amended ${plan.name}; base unchanged at ${oneLine(repo.root, plan.base)}\n${state(meta)}`;
};

const state = (m: Meta) =>
  [
    `plan: ${m.plan ?? '(none)'}`,
    `footprint: ${m.paths.length ? m.paths.join(', ') : '(empty)'}`,
    `branch: ${m.branch ?? '(none)'}`,
  ].join('\n');

export const planList = (repo: Repo): string => {
  const names = planNames(repo.root);
  if (!names.length) return 'no plans';
  const tip = tipOf(repo);
  return names
    .map((name) => {
      const plan = mustRead(repo.root, name);
      const r = rangeOf(repo.root, plan.base, tip, plan.paths);
      const touch = r.emptyFootprint
        ? 'footprint empty'
        : `${r.touching.length} touch the footprint`;
      return [
        `${name}: base ${oneLine(repo.root, plan.base)}`,
        `  ${repo.main} is ${r.commits.length} commits ahead, ${touch}`,
        `  plan: ${plan.plan ?? '(none)'}`,
        `  to start the work: ${worktreeHint(repo.root, plan)}`,
      ].join('\n');
    })
    .join('\n');
};

const renderRange = (
  repo: Repo,
  header: string,
  range: Range,
  fp: readonly string[],
) => {
  const lines = [
    header,
    `${repo.main} is ${range.commits.length} commits ahead of the base`,
  ];
  if (range.emptyFootprint) {
    lines.push('the footprint is empty: every commit in the range is listed');
  } else {
    lines.push(`footprint: ${fp.join(', ')}`);
    lines.push(`${range.touching.length} of them touch the footprint`);
  }
  if (range.touching.length) lines.push(renderTouching(range));
  return lines;
};

/** The commits under the footprint since the base, and the work branch's position. Read-only. */
export const planRecheck = (repo: Repo, a: { name: string }): string => {
  const plan = mustRead(repo.root, checkName(a.name));
  const tip = tipOf(repo);
  const range = rangeOf(repo.root, plan.base, tip, plan.paths);
  const lines = renderRange(
    repo,
    `${plan.name}: base ${oneLine(repo.root, plan.base)}`,
    range,
    plan.paths,
  );
  lines.push(...branchLines(repo, plan, tip));
  return lines.join('\n');
};

const branchLines = (repo: Repo, plan: Plan, tip: string): string[] => {
  if (!plan.branch) return [];
  const head = branchTip(repo.root, plan.branch);
  if (!head) return [`work branch ${plan.branch}: does not exist`];
  const mb = mergeBase(repo.root, head, tip);
  if (!mb)
    return [`work branch ${plan.branch}: no common history with ${repo.main}`];
  if (mb === plan.base)
    return [`work branch ${plan.branch}: starts at the plan's base`];
  const where = `merge base with ${repo.main} is ${oneLine(repo.root, mb)}`;
  if (isAncestor(repo.root, plan.base, mb)) {
    return [
      `work branch ${plan.branch}: ${where}`,
      "the work branch was rebased past the plan's base",
    ];
  }
  if (isAncestor(repo.root, mb, plan.base)) {
    return [
      `work branch ${plan.branch}: ${where}`,
      "the work branch starts before the plan's base",
    ];
  }
  return [
    `work branch ${plan.branch}: ${where}`,
    "the merge base and the plan's base diverge",
  ];
};

export const planAdvance = (
  repo: Repo,
  a: { name: string; to?: string },
): string => {
  const plan = mustRead(repo.root, checkName(a.name));
  const tip = tipOf(repo);
  const head = plan.branch ? branchTip(repo.root, plan.branch) : undefined;
  const to =
    a.to !== undefined
      ? commitOrRefuse(repo.root, a.to, 'commit')
      : head
        ? (mergeBase(repo.root, head, tip) ?? tip)
        : tip;
  if (!isAncestor(repo.root, to, tip)) {
    throw new Refusal(
      `aide-plan: ${a.to ?? to} is not an ancestor of ${repo.main}`,
    );
  }
  if (to === plan.base)
    return `${plan.name}: already at ${oneLine(repo.root, to)}; nothing moved`;
  if (!isAncestor(repo.root, plan.base, to)) {
    throw new Refusal(
      `aide-plan: refusing to move ${plan.name} backwards: ${oneLine(repo.root, to)} does not descend from the base ${oneLine(repo.root, plan.base)}`,
    );
  }
  const history = [
    ...plan.history,
    { base: plan.base, left: new Date().toISOString() },
  ];
  writePlan(repo.root, plan, { ...plan, history }, to);
  return `advanced ${plan.name} from ${oneLine(repo.root, plan.base)} to ${oneLine(repo.root, to)}`;
};

/** Removes both refs and returns the last state, meta blob text included, for the caller to keep. */
export const planClose = (repo: Repo, a: { name: string }): string => {
  const plan = mustRead(repo.root, checkName(a.name));
  const text = [
    `closed ${plan.name}; its refs are removed. Last state:`,
    `base: ${plan.base} ${oneLine(repo.root, plan.base)}`,
    metaText(plan).trimEnd(),
  ].join('\n');
  deletePlan(repo.root, plan);
  return text;
};

/** What a recheck would print for this base and footprint, creating nothing. */
export const planPreview = (
  repo: Repo,
  a: { base: string; paths?: readonly string[] },
): string => {
  const base = commitOrRefuse(repo.root, a.base, 'base');
  const tip = tipOf(repo);
  const fp = paths(a.paths) ?? [];
  const lines = renderRange(
    repo,
    `preview: base ${oneLine(repo.root, base)}`,
    rangeOf(repo.root, base, tip, fp),
    fp,
  );
  if (!isAncestor(repo.root, base, tip))
    lines.push(`note: the base is not an ancestor of ${repo.main}`);
  return lines.join('\n');
};
