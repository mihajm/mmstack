/**
 * One step of the claim: record a tree, edit it, run through the cache, and
 * compare with a full run of the edited tree.
 */
import { showProgram, type Program } from './lang';
import type { Stmt } from './lang';
import { builds, runSpec, type Binding, type Collected } from './truth';
import {
  compare,
  runCached,
  runFull,
  testIds,
  type Report,
  type Store,
} from './cache';
import { RULES, Tree, type Rules } from './units';

export type Verdict =
  | { kind: 'sound'; ran: number; total: number }
  /** The program breaks the independence the claim assumes; the mismatch is the program's. */
  | { kind: 'assumption'; where: string }
  | { kind: 'unsound'; diffs: string[] };

const subset = (
  truth: Report,
  spec: string,
  ids: string[],
  got: Report,
): boolean => {
  const want = truth.get(spec)!;
  const have = got.get(spec)!;
  if (have.fileError !== want.fileError) return false;
  return ids.every(
    (id) =>
      JSON.stringify(have.tests.get(id)) === JSON.stringify(want.tests.get(id)),
  );
};

/** Every test gives its full-run result when only it and its group run. */
export function isolated(
  p: Program,
  store: Store,
  rules: Rules = RULES,
): boolean {
  const truth = runFull(p, rules);
  for (const spec of p.specs) {
    const rec = store.get(spec);
    if (!rec || rec.uncacheable || rec.wholeFile) continue;
    const grouped = new Set(rec.groups.flat());
    const parts = [
      ...rec.groups,
      ...rec.order.filter((id) => !grouped.has(id)).map((id) => [id]),
    ];
    for (const part of parts) {
      if (
        !subset(
          truth,
          spec,
          part,
          runFull(p, rules, new Map([[spec, new Set(part)]])),
        )
      )
        return false;
    }
  }
  return true;
}

/**
 * What the claim lets tests of one file share, worked out from a full run of
 * the reference runner alone, with nothing taken from the cache. A watched
 * binding is a top-level one or one declared in a suite body. A test is
 * exposed to it when its first access is not a plain write; exposed tests
 * and the other tests that write it belong together, and so do tests the
 * runner runs interleaved. This is the stated rule written a second time,
 * apart from the cache's own code. `whole`: a hook or work outside every
 * test shares a written binding with a test. Suites are told apart by the
 * runner's own numbers, never by name. In whole-file mode the file is one
 * part by the user's own setting.
 */
export function allowedParts(
  p: Program,
  spec: string,
  rules: Rules = RULES,
): string[][] | 'whole' {
  if (rules.wholeFile) return 'whole';
  const tree = new Tree(p, rules);
  const locals = new Map<Stmt, number>();
  const key = (b: Binding) => {
    if ('mod' in b) return `${b.mod}#${b.name}`;
    if (!b.suite) return undefined;
    if (!locals.has(b.local)) locals.set(b.local, locals.size);
    return `suite#${locals.get(b.local)!}`;
  };
  let ids = new Map<number, string>();
  let infos: Collected[] = [];
  const open: string[] = [];
  const touched = new Map<string, Set<string>>();
  const exposed = new Map<string, Set<string>>();
  const wrote = new Map<string, Set<string>>();
  type HookRun = {
    /** The suite the hook belongs to and the suites around it, by the runner's numbers. */
    chain: number[];
    exposed: Set<string>;
    touched: Set<string>;
    wrote: Set<string>;
  };
  const hooks: HookRun[] = [];
  let hook: HookRun | undefined;
  let stray = false;
  let began = false;
  runSpec(
    p,
    spec,
    {
      collected: (tests) => {
        began = true;
        infos = tests;
        ids = testIds(tree, tests);
      },
      testStart: (t) => void open.push(ids.get(t.ordinal)!),
      testEnd: (t) => void open.splice(open.indexOf(ids.get(t.ordinal)!), 1),
      hookStart: (_suite, _phase, chain) => {
        hook = {
          chain,
          exposed: new Set(),
          touched: new Set(),
          wrote: new Set(),
        };
        hooks.push(hook);
      },
      hookEnd: () => void (hook = undefined),
      access: (b, kind) => {
        const k = key(b);
        if (k === undefined) return;
        if (open.length === 0 && hook) {
          if (!hook.touched.has(k) && kind !== 'write') hook.exposed.add(k);
          hook.touched.add(k);
          if (kind !== 'read') hook.wrote.add(k);
        } else if (open.length === 0 && began) stray = true;
        for (const id of open) {
          if (!touched.get(id)?.has(k) && kind !== 'write')
            exposed.set(id, (exposed.get(id) ?? new Set()).add(k));
          touched.set(id, (touched.get(id) ?? new Set()).add(k));
          if (kind !== 'read')
            wrote.set(id, (wrote.get(id) ?? new Set()).add(k));
        }
      },
    },
    undefined,
    undefined,
    { partial: rules.partial },
  );
  const order = infos.map((t) => ids.get(t.ordinal)!);
  const byTests = new Set([...wrote.values()].flatMap((w) => [...w]));
  const under = (h: HookRun, chain: number[]) =>
    chain.includes(h.chain[h.chain.length - 1]!);
  const suitesOf = new Map(
    infos.map((t) => [ids.get(t.ordinal)!, [0, ...t.within.map((s) => s.id)]]),
  );
  const readsWhatTestsWrite = hooks.some((h) =>
    [...h.exposed].some((k) => byTests.has(k)),
  );
  const feedsOutsiders =
    rules.partial === 'suites' &&
    hooks.some((h) =>
      [...h.wrote].some(
        (k) =>
          order.some(
            (id) => exposed.get(id)?.has(k) && !under(h, suitesOf.get(id)!),
          ) ||
          hooks.some((o) => o !== h && o.exposed.has(k) && !under(h, o.chain)),
      ),
    );
  if (stray || readsWhatTestsWrite || feedsOutsiders) return 'whole';
  const parent = new Map<string, string>();
  const find = (x: string): string =>
    parent.get(x) === undefined || parent.get(x) === x
      ? x
      : find(parent.get(x)!);
  const link = (members: string[]) =>
    members.forEach((m) => parent.set(find(m), find(members[0]!)));
  for (const k of byTests) {
    const sinks = order.filter((id) => exposed.get(id)?.has(k));
    const sources = order.filter((id) => wrote.get(id)?.has(k));
    if (sinks.some((a) => sources.some((b) => a !== b)))
      link([...sinks, ...sources]);
  }
  const batches = new Map<number, string[]>();
  for (const t of infos)
    if (t.batch !== undefined)
      batches.set(t.batch, [
        ...(batches.get(t.batch) ?? []),
        ids.get(t.ordinal)!,
      ]);
  for (const members of batches.values()) link(members);
  const parts = new Map<string, string[]>();
  for (const id of order)
    parts.set(find(id), [...(parts.get(find(id)) ?? []), id]);
  return [...parts.values()];
}

/**
 * The assumption says: whichever parts run, every test that runs gives its
 * full-run result. This checks the cheapest instances of it, each part run
 * alone, without the cache. `step` adds the one further instance a mismatch
 * needs: the parts the cache's run touched, run together.
 */
export function standsAlone(
  p: Program,
  spec: string,
  rules: Rules = RULES,
): boolean {
  if (!p.modules[spec]) return true;
  const parts = allowedParts(p, spec, rules);
  if (parts === 'whole') return true;
  const truth = runFull(p, rules);
  if (truth.get(spec)?.fileError !== undefined) return true;
  return parts.every((part) =>
    subset(
      truth,
      spec,
      part,
      runFull(p, rules, new Map([[spec, new Set(part)]])),
    ),
  );
}

export function step(
  before: Program,
  after: Program,
  rules: Rules = RULES,
  from?: Store,
): { verdict: Verdict; store: Store } {
  const first = from ?? runCached(before, new Map(), rules).store;
  const second = runCached(after, first, rules);
  const truth = runFull(after, rules);
  const diffs = compare(second.report, truth);
  let ran = 0;
  let total = 0;
  for (const r of second.report.values()) {
    ran += r.ran.length;
    total += r.tests.size;
  }
  if (!diffs.length)
    return { verdict: { kind: 'sound', ran, total }, store: second.store };
  const assumed = (where: string) => ({
    verdict: { kind: 'assumption' as const, where },
    store: second.store,
  });
  if (!builds(after)) return assumed('a tree that does not build');
  const wrong = after.specs.filter(
    (spec) =>
      compare(
        new Map([[spec, second.report.get(spec)!]]),
        new Map([[spec, truth.get(spec)!]]),
      ).length > 0,
  );
  for (const spec of wrong) {
    if (
      builds(before) &&
      before.specs.includes(spec) &&
      !standsAlone(before, spec, rules)
    )
      return assumed('the recorded tree');
    if (!standsAlone(after, spec, rules)) return assumed('the edited tree');
    const r = second.report.get(spec)!;
    const parts = allowedParts(after, spec, rules);
    if (
      parts === 'whole' ||
      r.ran.length === 0 ||
      r.ran.length === r.tests.size
    )
      continue;
    const ranWith = new Set(
      parts.filter((part) => part.some((id) => r.ran.includes(id))).flat(),
    );
    const closed = [...ranWith];
    if (
      !subset(
        truth,
        spec,
        closed,
        runFull(after, rules, new Map([[spec, ranWith]])),
      )
    )
      return assumed('the selected run');
  }
  return { verdict: { kind: 'unsound', diffs }, store: second.store };
}

export function explain(
  before: Program,
  after: Program,
  diffs: string[],
): string {
  return [
    '--- recorded tree',
    showProgram(before),
    '--- edited tree',
    showProgram(after),
    '--- mismatches',
    ...diffs,
  ].join('\n');
}
