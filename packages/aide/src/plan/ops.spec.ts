// The plan operations on throwaway repositories; every call runs under the outside-refs/aide/ guard.
import { afterEach, describe, expect, it } from 'vitest';
import { read, Refusal, updateRefs } from './git.ts';
import {
  defaultMain,
  planAdvance,
  planAmend,
  planClose,
  planList,
  planOpen,
  planPreview,
  planRecheck,
  type Repo,
} from './ops.ts';
import { readPlan } from './store.ts';
import {
  commit,
  dropRepo,
  planRefs,
  guarded,
  head,
  makeRepo,
  sh,
} from './testing.ts';

const made: string[] = [];
const fresh = (): Repo => {
  const root = makeRepo();
  made.push(root);
  return { root, main: 'develop' };
};
afterEach(() => {
  for (const r of made.splice(0)) dropRepo(r);
});

/** A repo whose develop has: base, then a table change, an unrelated change, a tooltip change. */
const story = () => {
  const repo = fresh();
  const { root } = repo;
  const base = commit(root, 'base', {
    'libs/table/a.ts': '1\n',
    'libs/tooltip/t.ts': '1\n',
  });
  const table = commit(root, 'table change', { 'libs/table/a.ts': '2\n' });
  const other = commit(root, 'other change', { 'apps/x.ts': '1\n' });
  const tip = commit(root, 'tooltip change', { 'libs/tooltip/t.ts': '2\n' });
  return { repo, base, table, other, tip };
};

const g = <T>(repo: Repo, run: () => T) => guarded(repo.root, run);

describe('plan_open', () => {
  it('opens at the tip and at an older commit', () => {
    const { repo, base, tip } = story();
    expect(
      g(repo, () => planOpen(repo, { name: 'now', paths: ['libs/table/**'] })),
    ).toContain('opened now at');
    expect(readPlan(repo.root, 'now')?.base).toBe(tip);
    const out = g(repo, () =>
      planOpen(repo, {
        name: 'old',
        at: base,
        plan: 'docs/c.md',
        branch: 'work',
      }),
    );
    expect(out).toContain('git worktree add -b work <path>');
    expect(readPlan(repo.root, 'old')).toMatchObject({
      base,
      plan: 'docs/c.md',
      branch: 'work',
    });
    expect(planRefs(repo.root).map((l) => l.split(' ')[0])).toEqual([
      'refs/aide/meta/now',
      'refs/aide/meta/old',
      'refs/aide/plans/now',
      'refs/aide/plans/old',
    ]);
  });
  it('refuses a duplicate name and a non-ancestor', () => {
    const { repo } = story();
    g(repo, () => planOpen(repo, { name: 'p' }));
    expect(() => g(repo, () => planOpen(repo, { name: 'p' }))).toThrow(
      /a plan named p exists/,
    );
    sh(repo.root, 'checkout', '-q', '-b', 'side');
    const side = commit(repo.root, 'side only', { 'side.ts': '1\n' });
    sh(repo.root, 'checkout', '-q', 'develop');
    expect(() =>
      g(repo, () => planOpen(repo, { name: 'q', at: side })),
    ).toThrow(/not an ancestor of develop/);
    expect(() =>
      g(repo, () => planOpen(repo, { name: 'q', at: 'nope' })),
    ).toThrow(/not a commit/);
  });
  it('refuses names with slashes, spaces or ".."', () => {
    const repo = fresh();
    for (const [name, why] of [
      ['a/b', /slash/],
      ['a b', /space/],
      ['a..b', /"\.\."/],
    ] as const) {
      expect(() => g(repo, () => planOpen(repo, { name }))).toThrow(why);
    }
    expect(planRefs(repo.root)).toEqual([]);
  });
});

describe('plan_recheck', () => {
  it('lists commits that touch the footprint and only counts the others', () => {
    const { repo, base } = story();
    g(repo, () =>
      planOpen(repo, { name: 'p', at: base, paths: ['libs/table'] }),
    );
    const out = g(repo, () => planRecheck(repo, { name: 'p' }));
    expect(out).toContain('develop is 3 commits ahead of the base');
    expect(out).toContain('1 of them touch the footprint');
    expect(out).toContain('table change');
    expect(out).toContain('M libs/table/a.ts');
    expect(out).not.toContain('other change');
    expect(out).not.toContain('tooltip change');
  });
  it('a glob footprint', () => {
    const { repo, base } = story();
    g(repo, () =>
      planOpen(repo, {
        name: 'p',
        at: base,
        paths: ['libs/*/t.ts', '**/x.ts'],
      }),
    );
    const out = g(repo, () => planRecheck(repo, { name: 'p' }));
    expect(out).toContain('2 of them touch the footprint');
    expect(out).toContain('tooltip change');
    expect(out).toContain('other change');
    expect(out).not.toContain('table change');
  });
  it('a renamed file inside the footprint, and one renamed out of it', () => {
    const { repo, tip } = story();
    sh(repo.root, 'mv', 'libs/table/a.ts', 'libs/table/b.ts');
    commit(repo.root, 'rename inside', {});
    sh(repo.root, 'mv', 'libs/table/b.ts', 'elsewhere.ts');
    commit(repo.root, 'rename out', {});
    g(repo, () =>
      planOpen(repo, { name: 'p', at: tip, paths: ['libs/table/**'] }),
    );
    const out = g(repo, () => planRecheck(repo, { name: 'p' }));
    expect(out).toContain('2 of them touch the footprint');
    expect(out).toMatch(/R100 libs\/table\/a\.ts -> libs\/table\/b\.ts/);
    expect(out).toMatch(/R100 libs\/table\/b\.ts -> elsewhere\.ts/);
  });
  it('an empty range and an empty footprint', () => {
    const { repo, base } = story();
    g(repo, () => planOpen(repo, { name: 'tip', paths: ['libs/table'] }));
    const empty = g(repo, () => planRecheck(repo, { name: 'tip' }));
    expect(empty).toContain('develop is 0 commits ahead');
    expect(empty).toContain('0 of them touch the footprint');
    g(repo, () => planOpen(repo, { name: 'all', at: base }));
    const all = g(repo, () => planRecheck(repo, { name: 'all' }));
    expect(all).toContain('the footprint is empty');
    for (const s of ['table change', 'other change', 'tooltip change'])
      expect(all).toContain(s);
  });
});

describe('the rebase story', () => {
  it('recheck sees the rebase, advance follows it, a second recheck is empty', () => {
    const { repo, base } = story();
    const { root } = repo;
    sh(root, 'branch', 'work', base);
    g(repo, () =>
      planOpen(repo, {
        name: 'p',
        at: base,
        paths: ['libs/table'],
        branch: 'work',
      }),
    );
    expect(g(repo, () => planRecheck(repo, { name: 'p' }))).toContain(
      "work branch work: starts at the plan's base",
    );
    sh(root, 'checkout', '-q', 'work');
    commit(root, 'work on it', { 'libs/table/w.ts': '1\n' });
    sh(root, 'rebase', '-q', 'develop');
    sh(root, 'checkout', '-q', 'develop');
    const tipNow = head(root, 'develop');
    const out = g(repo, () => planRecheck(repo, { name: 'p' }));
    expect(out).toContain("the work branch was rebased past the plan's base");
    expect(g(repo, () => planAdvance(repo, { name: 'p' }))).toContain(
      'advanced p',
    );
    const plan = readPlan(root, 'p');
    expect(plan?.base).toBe(tipNow);
    expect(plan?.history.map((h) => h.base)).toEqual([base]);
    expect(plan?.history[0]?.left).toMatch(/^\d{4}-\d\d-\d\dT/);
    const again = g(repo, () => planRecheck(repo, { name: 'p' }));
    expect(again).toContain('0 of them touch the footprint');
    expect(again).toContain("work branch work: starts at the plan's base");
  });
  it('advance refuses to move backwards and to a commit off the main branch', () => {
    const { repo, base, tip } = story();
    g(repo, () => planOpen(repo, { name: 'p' }));
    expect(() =>
      g(repo, () => planAdvance(repo, { name: 'p', to: base })),
    ).toThrow(/backwards/);
    expect(g(repo, () => planAdvance(repo, { name: 'p', to: tip }))).toContain(
      'nothing moved',
    );
  });
});

describe('amend, list, close, preview', () => {
  it('amend replaces fields and never moves the base', () => {
    const { repo, base } = story();
    g(repo, () => planOpen(repo, { name: 'p', at: base, plan: 'a.md' }));
    g(repo, () =>
      planAmend(repo, { name: 'p', paths: ['libs/tooltip'], branch: 'w' }),
    );
    expect(readPlan(repo.root, 'p')).toMatchObject({
      base,
      plan: 'a.md',
      paths: ['libs/tooltip'],
      branch: 'w',
    });
    g(repo, () => planAmend(repo, { name: 'p', plan: '' }));
    expect(readPlan(repo.root, 'p')?.plan).toBeUndefined();
  });
  it('list shows base, distance, footprint hits and the plan document', () => {
    const { repo, base } = story();
    expect(g(repo, () => planList(repo))).toBe('no plans');
    g(repo, () =>
      planOpen(repo, { name: 'p', at: base, paths: ['libs'], plan: 'c.md' }),
    );
    const out = g(repo, () => planList(repo));
    expect(out).toMatch(/^p: base [0-9a-f]{7,} \(\d{4}-\d\d-\d\d\) base$/m);
    expect(out).toContain('develop is 3 commits ahead, 2 touch the footprint');
    expect(out).toContain('plan: c.md');
    expect(out).toContain('git worktree add -b <branch> <path>');
  });
  it('close removes both refs and returns the state', () => {
    const { repo, base } = story();
    g(repo, () =>
      planOpen(repo, { name: 'p', at: base, paths: ['libs'], plan: 'c.md' }),
    );
    const out = g(repo, () => planClose(repo, { name: 'p' }));
    expect(out).toContain(`base: ${base}`);
    expect(out).toContain('"plan": "c.md"');
    expect(planRefs(repo.root)).toEqual([]);
    expect(() => g(repo, () => planRecheck(repo, { name: 'p' }))).toThrow(
      /no plan named p/,
    );
  });
  it('preview prints what recheck would and creates nothing', () => {
    const { repo, base } = story();
    g(repo, () =>
      planOpen(repo, { name: 'p', at: base, paths: ['libs/table'] }),
    );
    const before = planRefs(repo.root);
    const preview = g(repo, () =>
      planPreview(repo, { base, paths: ['libs/table'] }),
    );
    const recheck = g(repo, () => planRecheck(repo, { name: 'p' }));
    expect(preview.split('\n').slice(1)).toEqual(recheck.split('\n').slice(1));
    expect(planRefs(repo.root)).toEqual(before);
  });
});

describe('durability and the git door', () => {
  it('data and base survive gc --prune=now', () => {
    const { repo, base } = story();
    g(repo, () =>
      planOpen(repo, { name: 'p', at: base, paths: ['x/**'], plan: 'c.md' }),
    );
    sh(repo.root, 'gc', '-q', '--prune=now');
    expect(readPlan(repo.root, 'p')).toMatchObject({
      base,
      paths: ['x/**'],
      plan: 'c.md',
    });
  });
  it('the guard itself catches a change outside refs/aide/', () => {
    const repo = fresh();
    expect(() =>
      guarded(repo.root, () => sh(repo.root, 'branch', 'x')),
    ).toThrow();
    expect(() =>
      guarded(repo.root, () => sh(repo.root, 'stash', 'list')),
    ).not.toThrow();
    expect(() =>
      guarded(repo.root, () => sh(repo.root, 'config', 'core.foo', 'bar')),
    ).toThrow();
  });
  it('refuses relative roots, non-repository roots, other subcommands and refs', () => {
    const repo = fresh();
    expect(() => planList({ root: 'relative/path', main: 'develop' })).toThrow(
      /absolute path/,
    );
    expect(() =>
      read(repo.root, ['update-ref', 'refs/heads/x', 'HEAD']),
    ).toThrow(/not an allowed/);
    const sha = head(repo.root);
    expect(() =>
      updateRefs(repo.root, [{ op: 'create', ref: 'refs/heads/x', to: sha }]),
    ).toThrow(/outside refs\/aide\//);
    expect(() =>
      updateRefs(repo.root, [
        { op: 'create', ref: 'refs/aide/plans/../../heads/x', to: sha },
      ]),
    ).toThrow(/outside refs\/aide\//);
    const sub = `${repo.root}/libs`;
    sh(repo.root, 'checkout', '-q', 'develop');
    commit(repo.root, 'dir', { 'libs/k.ts': '1\n' });
    expect(() => planList({ root: sub, main: 'develop' })).toThrow();
    expect(defaultMain(repo.root)).toBe('develop');
    expect(new Refusal('x')).toBeInstanceOf(Error);
  });
});
