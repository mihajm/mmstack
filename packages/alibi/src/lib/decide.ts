import {
  DECISION_FORMAT,
  type DecidedTest,
  type SpecDecision,
} from './decision';
import {
  why,
  type Decision,
  type FsFact,
  type Marks,
  type Result,
  type SpecRecord,
  type WholeFile,
} from './record';
import type { Recording } from './recording';
import type { Entry } from './store';
import type { Tree } from './tree';

/** The 1-based `line:column` of an offset, as the runner reports a location: the inverse of `offsetAt`. */
export function locationOf(text: string, offset: number): string {
  let line = 1;
  let start = 0;
  for (
    let at = text.indexOf('\n');
    at >= 0 && at < offset;
    at = text.indexOf('\n', at + 1)
  ) {
    line++;
    start = at + 1;
  }
  return `${line}:${offset - start + 1}`;
}

/** Each test registration of the file as it is now, by its location, to the registration a recorded test names. */
export function places(
  tree: Tree,
  spec: string,
  text: string,
): Record<string, string> {
  const out: [string, string][] = [];
  for (const p of tree.placements(spec)) {
    const cb = p.kind === 'test' ? tree.regTest.get(p.callback) : undefined;
    if (cb === undefined) continue;
    out.push([locationOf(text, p.offset), cb]);
    if (tree.p.facts.callOnCallEarly && text[p.offset - 1] === ')')
      out.push([locationOf(text, p.offset - 1), cb]);
  }
  return Object.fromEntries(out);
}

/** A test's own node in a stored task tree, by the runner's id of its task. */
export type NodeOf = (
  tree: unknown,
  task: string,
) => Record<string, unknown> | undefined;

export type Plan =
  /** Every test runs: the file-level reasons, or the test-level decision where a run in part is not allowed. */
  | { run: 'full'; why: WholeFile | Decision }
  /** Nothing runs: every recorded test is reported from the stored tree. */
  | { run: 'cached'; why: Decision }
  | { run: 'part'; why: Decision; decision: SpecDecision };

export type Ask = {
  tree: Tree;
  spec: string;
  text: string;
  entry: Entry | undefined;
  marks: Marks;
  wholeFile: boolean;
  /** A run in part is allowed for the project. */
  part: boolean;
  node: NodeOf;
  /** The fact of a read key on the disk now; without it a recorded read is not compared. */
  fs?: FsFact;
  /** `false`: a stored failure is never reported again. */
  cacheFailures?: boolean;
};

const hasOwn = (o: object, key: string) => Object.hasOwn(o, key);

/** The stored node of every recorded test that could be reported without running; none when one is missing. */
function nodes(
  entry: Entry,
  node: NodeOf,
): Map<string, Record<string, unknown>> | undefined {
  const out = new Map<string, Record<string, unknown>>();
  for (const [id, t] of Object.entries(entry.record.tests)) {
    if (t.result === undefined && !t.skipped) continue;
    const task = hasOwn(entry.tasks, id) ? entry.tasks[id] : undefined;
    const got = task === undefined ? undefined : node(entry.tree, task);
    if (got === undefined) return undefined;
    out.set(id, got);
  }
  return out;
}

export function decide(ask: Ask): Plan {
  const stored = ask.entry && nodes(ask.entry, ask.node);
  const rec = stored ? ask.entry?.record : undefined;
  const d = why(
    ask.tree,
    ask.spec,
    rec,
    ask.marks,
    ask.wholeFile,
    ask.fs,
    ask.cacheFailures,
  );
  if ('file' in d || rec === undefined || stored === undefined)
    return { run: 'full', why: d };
  const reasons = Object.keys(d.reasons);
  if (reasons.length === 0 && d.gone.length === 0 && d.fresh.length === 0)
    return { run: 'cached', why: d };
  if (!ask.part) return { run: 'full', why: d };
  const gone = new Set(d.gone);
  const tests = Object.entries(rec.tests).flatMap(
    ([id, t]): [string, DecidedTest][] => {
      if (gone.has(id)) return [];
      const run = hasOwn(d.reasons, id);
      const replay =
        t.result !== undefined && !run ? stored.get(id) : undefined;
      return [
        [
          id,
          {
            ...(t.cb === undefined ? {} : { cb: t.cb }),
            ...(run ? { run: true as const } : {}),
            ...(replay === undefined ? {} : { replay }),
          },
        ],
      ];
    },
  );
  return {
    run: 'part',
    why: d,
    decision: {
      format: DECISION_FORMAT,
      places: places(ask.tree, ask.spec, ask.text),
      tests: Object.fromEntries(tests),
    },
  };
}

export type Guard =
  | 'error'
  | 'lost'
  | 'grew'
  | 'lost dependency'
  | 'bare'
  | 'hook appeared'
  | 'hook vanished'
  | 'whole file'
  | 'group';

/**
 * A run in part that must be replaced by a run of the whole file. `pin` pins
 * the file's record; `keep` names the record whose pin and flaky tests the
 * full run keeps.
 */
export type Tripped = {
  guard: Guard;
  pin: boolean;
  keep: 'old' | 'new';
  about: string[];
};

export type After = {
  /** The record the run was decided from, and its decision. */
  old: SpecRecord;
  why: Decision;
  recording: Recording;
  /** The tests that really ran. */
  results: ReadonlyMap<string, Result>;
  /** The run raised an error outside every test. */
  errored: boolean;
  /** What `record` made of the run. */
  rec: SpecRecord;
  wholeFile: boolean;
  passWithNoTests: boolean;
};

const trip = (
  guard: Guard,
  about: string[],
  pin = false,
  keep: 'old' | 'new' = 'old',
): Tripped => ({ guard, pin, keep, about });

const told = (r: Recording) => r as Recording & { reflects?: true };

const beyond = (term: string, have: string[], now: string[]) =>
  now.filter((x) => !have.includes(x)).map((x) => `${term}:${x}`);

/** The first guard a run in part trips, judged after the file's run; none when what it reported stands. */
export function guard(a: After): Tripped | undefined {
  const { old, recording: r, results } = a;
  if (a.errored) return trip('error', [], true);
  const gone = new Set(a.why.gone);
  const base = Object.entries(old.tests).filter(([id]) => !gone.has(id));
  const collected = new Set(r.order);
  const selected = new Set(Object.keys(a.why.reasons));
  const explained = (cb: string | undefined) =>
    cb !== undefined &&
    base.some(([other, t]) => t.cb === cb && selected.has(other));
  const lost = base.flatMap(([id, t]) =>
    collected.has(id) || explained(t.cb) ? [] : [id],
  );
  if (lost.length > 0) return trip('lost', lost, true);
  const grew = [
    ...beyond('fns', old.fns, r.fns),
    ...beyond('expands', old.expands, r.expands),
    ...beyond('fs', old.fs, r.fs ?? []),
    ...beyond('dynRoots', old.dynRoots, r.dynRoots),
    ...(told(r).reflects === true && !old.reflects ? ['reflects'] : []),
  ];
  if (grew.length > 0) return trip('grew', grew);
  const lostNow = [
    ...(r.unnamed && !old.unnamed ? ['unnamed'] : []),
    ...(r.blind === true && old.blind !== true ? ['blind'] : []),
    ...beyond('unseen', old.unseen ?? [], r.unseen ?? []),
    ...beyond('unplaced', old.unplaced, r.unplaced),
    ...beyond('lost', old.lost, r.lost),
  ];
  if (lostNow.length > 0) return trip('lost dependency', lostNow, false, 'new');
  if (r.bare > 0 && !a.passWithNoTests) return trip('bare', [`${r.bare}`]);
  const appeared = Object.keys(r.hooks).filter(
    (key) => !hasOwn(old.hooks, key),
  );
  if (appeared.length > 0) return trip('hook appeared', appeared);
  const runnable = (suite: string) =>
    r.order.some((id) => {
      const t = r.tests[id];
      return (
        t !== undefined &&
        !t.skipped &&
        `${t.name} > `.startsWith(`${suite} > `)
      );
    });
  const vanished = Object.keys(old.anchors).filter(
    (suite) => suite !== '' && !runnable(suite),
  );
  if (vanished.length > 0) return trip('hook vanished', vanished);
  if (results.size === 0) return undefined;
  const notRun = r.order.filter((id) => !results.has(id));
  if ((a.rec.wholeFile || a.wholeFile) && notRun.length > 0)
    return trip('whole file', notRun, false, 'new');
  const split = a.rec.groups.find(
    (g) => g.some((id) => results.has(id)) && g.some((id) => !results.has(id)),
  );
  if (split)
    return trip(
      'group',
      split.filter((id) => !results.has(id)),
      false,
      'new',
    );
  return undefined;
}

/**
 * After the second pass of a run in part: a record that now runs as a whole, of which some test did not
 * run, runs in full in the same invocation, keeping this record's pin and flaky tests.
 */
export function rerun(a: {
  rec: SpecRecord;
  recording: Recording;
  results: ReadonlyMap<string, Result>;
  wholeFile: boolean;
}): Tripped | undefined {
  const notRun = a.recording.order.filter((id) => !a.results.has(id));
  if (!(a.rec.wholeFile || a.wholeFile) || notRun.length === 0)
    return undefined;
  return trip('whole file', notRun, false, 'new');
}
