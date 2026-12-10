// A plan in git: `refs/aide/plans/<name>` is the base commit, `refs/aide/meta/<name>` a JSON blob with
// the rest. Both are written together in one ref transaction, so a reader never sees one without the
// other; a ref to a blob keeps the blob alive through gc and needs no file in any working tree.
import { checkRev } from './match.ts';
import {
  read,
  readOk,
  Refusal,
  updateRefs,
  writeBlob,
  type RefOp,
} from './git.ts';

export interface Left {
  /** The base the plan had before an advance. */
  readonly base: string;
  /** When it was left (ISO 8601). */
  readonly left: string;
}

export interface Meta {
  readonly plan?: string;
  readonly paths: readonly string[];
  readonly branch?: string;
  readonly history: readonly Left[];
}

export interface Plan extends Meta {
  readonly name: string;
  readonly base: string;
  /** Hash of the meta blob, the old value for the next transaction. */
  readonly metaHash: string;
}

export const planRef = (name: string) => `refs/aide/plans/${name}`;
export const metaRef = (name: string) => `refs/aide/meta/${name}`;

/** The commit a revision names, or undefined. */
export const commitOf = (root: string, rev: string): string | undefined => {
  const r = read(root, [
    'rev-parse',
    '--verify',
    '--quiet',
    '--end-of-options',
    `${rev}^{commit}`,
  ]);
  return r.status === 0 ? r.stdout.trim() : undefined;
};

/** The commit a user-given revision names; refuses when it names none. */
export const commitOrRefuse = (
  root: string,
  rev: string,
  what: string,
): string => {
  const hash = commitOf(root, checkRev(rev, what));
  if (!hash)
    throw new Refusal(`aide-plan: ${what} "${rev}" is not a commit in ${root}`);
  return hash;
};

/** True when `a` is an ancestor of (or equal to) `b`. */
export const isAncestor = (root: string, a: string, b: string): boolean => {
  const r = read(root, ['merge-base', '--is-ancestor', a, b]);
  if (r.status !== 0 && r.status !== 1)
    throw new Error(`git merge-base failed: ${r.stderr}`);
  return r.status === 0;
};

export const mergeBase = (
  root: string,
  a: string,
  b: string,
): string | undefined => {
  const r = read(root, ['merge-base', a, b]);
  return r.status === 0 ? r.stdout.trim() : undefined;
};

/** The local branch's tip, or undefined when no such branch exists. */
export const branchTip = (root: string, branch: string): string | undefined =>
  commitOf(root, `refs/heads/${branch}`);

const parseMeta = (text: string): Meta => {
  const raw = JSON.parse(text) as Record<string, unknown>;
  const str = (k: string) =>
    typeof raw[k] === 'string' && raw[k] !== '' ? raw[k] : undefined;
  const plan = str('plan');
  const branch = str('branch');
  const paths = Array.isArray(raw['paths'])
    ? raw['paths'].filter((p): p is string => typeof p === 'string')
    : [];
  const history = Array.isArray(raw['history'])
    ? (raw['history'] as Left[]).filter((h) => typeof h?.base === 'string')
    : [];
  return {
    ...(plan ? { plan } : {}),
    paths,
    ...(branch ? { branch } : {}),
    history,
  };
};

/** The blob's text: stable key order, one field per line, so `git cat-file -p` reads well. */
export const metaText = (m: Meta): string =>
  `${JSON.stringify(
    {
      version: 1,
      plan: m.plan ?? null,
      paths: m.paths,
      branch: m.branch ?? null,
      history: m.history,
    },
    null,
    2,
  )}\n`;

/** The refs under one prefix: full ref name to object hash. */
const refsUnder = (root: string, prefix: string): Map<string, string> => {
  const out = readOk(root, [
    'for-each-ref',
    '--format=%(refname) %(objectname)',
    prefix,
  ]);
  const map = new Map<string, string>();
  for (const line of out.split('\n')) {
    const [ref, hash] = line.split(' ');
    if (ref && hash) map.set(ref, hash);
  }
  return map;
};

/** Every plan's name, sorted. */
export const planNames = (root: string): readonly string[] =>
  [...refsUnder(root, 'refs/aide/plans/').keys()]
    .map((r) => r.slice('refs/aide/plans/'.length))
    .toSorted();

export const readPlan = (root: string, name: string): Plan | undefined => {
  const base = refsUnder(root, planRef(name)).get(planRef(name));
  if (!base) return undefined;
  const metaHash = refsUnder(root, metaRef(name)).get(metaRef(name));
  if (!metaHash)
    throw new Error(
      `aide-plan: plan ${name} has a base but no ${metaRef(name)}`,
    );
  const meta = parseMeta(readOk(root, ['cat-file', 'blob', metaHash]));
  return { name, base, metaHash, ...meta };
};

export const mustRead = (root: string, name: string): Plan => {
  const plan = readPlan(root, name);
  if (!plan) throw new Refusal(`aide-plan: no plan named ${name}`);
  return plan;
};

/** Creates both refs; fails when either already exists. */
export const createPlan = (
  root: string,
  name: string,
  base: string,
  meta: Meta,
): void => {
  const blob = writeBlob(root, metaText(meta));
  updateRefs(root, [
    { op: 'create', ref: planRef(name), to: base },
    { op: 'create', ref: metaRef(name), to: blob },
  ]);
};

/** Replaces the meta and, when given, the base; fails when the plan changed since `plan` was read. */
export const writePlan = (
  root: string,
  plan: Plan,
  meta: Meta,
  base = plan.base,
): void => {
  const blob = writeBlob(root, metaText(meta));
  const ops: RefOp[] = [];
  if (blob !== plan.metaHash) {
    ops.push({
      op: 'update',
      ref: metaRef(plan.name),
      to: blob,
      from: plan.metaHash,
    });
  }
  // Always listed, so a concurrent move of the base fails the whole transaction.
  ops.push({
    op: 'update',
    ref: planRef(plan.name),
    to: base,
    from: plan.base,
  });
  updateRefs(root, ops);
};

export const deletePlan = (root: string, plan: Plan): void =>
  updateRefs(root, [
    { op: 'delete', ref: planRef(plan.name), from: plan.base },
    { op: 'delete', ref: metaRef(plan.name), from: plan.metaHash },
  ]);
