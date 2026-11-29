import { places } from './decide';
import {
  DECISION_FORMAT,
  type DecidedTest,
  type SpecDecision,
} from './decision';
import { sameResult, type Result, type SpecRecord } from './record';
import { cutTest, type StoredTask } from './report';
import type { Shadow } from './settings';
import type { Entry } from './store';
import type { Tree } from './tree';

/**
 * A file whose results were reported from the store in this run, as its entry stands after the run; `notRun`:
 * none of its tests ran.
 */
export type Reported = { key: string; entry: Entry; notRun?: boolean };

/** What one shadow pass of a file runs: every test (`whole`), or the tests named, each with its group. */
export type Chosen = { whole: boolean; tests: string[]; estimate: number };

const isStored = (t: unknown): t is StoredTask =>
  typeof t === 'object' && t !== null && Array.isArray((t as StoredTask).tasks);

const node = (entry: Entry, id: string) => {
  const task = Object.hasOwn(entry.tasks, id) ? entry.tasks[id] : undefined;
  return task === undefined || !isStored(entry.tree)
    ? undefined
    : cutTest(entry.tree, task);
};

/** Every test of a record, in file order. */
export const testsOf = (rec: SpecRecord): string[] =>
  rec.order.filter((id) => rec.tests[id] !== undefined);

const ms = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;

/** The stored duration of one test's last run. */
export const durationOf = (entry: Entry, id: string) =>
  ms(
    (node(entry, id)?.['result'] as { duration?: unknown } | undefined)
      ?.duration,
  );

/** What a run of the file costs before its tests: the stored preparation, environment, setup and collection. */
export function loadOf(entry: Entry): number {
  const t = isStored(entry.tree) ? entry.tree : undefined;
  if (t === undefined) return 0;
  return (
    ms(t['prepareDuration']) +
    ms(t['environmentLoad']) +
    ms(t['setupDuration']) +
    ms(t['collectDuration'])
  );
}

/**
 * The tests of a record whose result was reported without running in this run (`now` is its counter), least
 * recently verified first.
 */
export function candidates(rec: SpecRecord, now: number): string[] {
  if (rec.uncacheable) return [];
  const verified = (id: string) => rec.verified[id] ?? 0;
  return rec.order
    .filter(
      (id) =>
        rec.tests[id]?.result !== undefined &&
        !rec.tests[id].skipped &&
        verified(id) !== now,
    )
    .map((id, at) => ({ id, at }))
    .sort((a, b) => verified(a.id) - verified(b.id) || a.at - b.at)
    .map(({ id }) => id);
}

/**
 * The time the cache saved for these files: the stored durations of their tests reported without running, and
 * the stored load of each file that did not run at all.
 */
export function saved(files: readonly Reported[], now: number): number {
  let total = 0;
  for (const f of files) {
    if (f.notRun === true) total += loadOf(f.entry);
    for (const id of candidates(f.entry.record, now))
      total += durationOf(f.entry, id);
  }
  return total;
}

/** How much of the second instance's time a shadow pass may spend. */
export const budgetOf = (setting: Shadow, savedMs: number): number =>
  setting === 'off'
    ? 0
    : setting === 'all'
      ? Infinity
      : setting.share * savedMs;

/** The files in the order they are checked: the one whose least recently verified candidate is oldest first. */
export function inOrder(files: readonly Reported[], now: number): Reported[] {
  const oldest = (f: Reported) => {
    const first = candidates(f.entry.record, now)[0];
    return first === undefined
      ? Infinity
      : (f.entry.record.verified[first] ?? 0);
  };
  return [...files]
    .filter((f) => candidates(f.entry.record, now).length > 0)
    .sort(
      (a, b) =>
        oldest(a) - oldest(b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );
}

const withGroups = (rec: SpecRecord, want: Set<string>) => {
  for (const g of rec.groups)
    if (g.some((id) => want.has(id))) for (const id of g) want.add(id);
  return want;
};

/**
 * What a pass of the file runs within `left` ms: the whole file when its estimate fits, else its
 * candidates least recently verified first, each with its group, every one that still fits; one that does not
 * is passed over. A file in whole-file mode is one group: it runs whole or not at all.
 */
export function choose(
  f: Reported,
  now: number,
  left: number,
): Chosen | undefined {
  const rec = f.entry.record;
  const load = loadOf(f.entry);
  const cost = (ids: Iterable<string>) => {
    let n = load;
    for (const id of ids) n += durationOf(f.entry, id);
    return n;
  };
  const all = testsOf(rec);
  const whole = cost(all);
  if (whole <= left) return { whole: true, tests: all, estimate: whole };
  if (rec.wholeFile) return undefined;
  let want = new Set<string>();
  let estimate = 0;
  for (const id of candidates(rec, now)) {
    if (want.has(id)) continue;
    const next = withGroups(rec, new Set([...want, id]));
    const c = cost(next);
    if (c > left) continue;
    want = next;
    estimate = c;
  }
  if (want.size === 0) return undefined;
  return {
    whole: false,
    tests: rec.order.filter((id) => want.has(id)),
    estimate,
  };
}

/** The decision of a shadow pass: the tests chosen run, every other test with a result is given back from its stored node. */
export function shadowDecision(
  tree: Tree,
  spec: string,
  text: string,
  entry: Entry,
  tests: readonly string[],
): SpecDecision {
  const chosen = new Set(tests);
  const out: Record<string, DecidedTest> = {};
  for (const [id, t] of Object.entries(entry.record.tests)) {
    const cb = t.cb === undefined ? {} : { cb: t.cb };
    const replay =
      chosen.has(id) || t.result === undefined ? undefined : node(entry, id);
    out[id] = chosen.has(id)
      ? { ...cb, run: true }
      : { ...cb, ...(replay === undefined ? {} : { replay }) };
  }
  return {
    format: DECISION_FORMAT,
    places: places(tree, spec, text),
    tests: out,
  };
}

export type Checked = {
  rec: SpecRecord;
  checked: string[];
  mismatches: string[];
};

/**
 * What a shadow pass does to a record: a result seen again is verified at `now`; another result, or an error
 * outside every test, makes the test flaky and pins the file, which then runs as a whole.
 */
export function checked(
  old: SpecRecord,
  ran: readonly string[],
  again: ReadonlyMap<string, Result>,
  errored: boolean,
  now: number,
): Checked {
  const rec = structuredClone(old);
  const out: Checked = { rec, checked: [], mismatches: [] };
  for (const id of ran) {
    const was = rec.tests[id]?.result;
    if (was === undefined || rec.tests[id]!.skipped) continue;
    out.checked.push(id);
    if (!errored && sameResult(again.get(id), was)) {
      rec.verified[id] = now;
      continue;
    }
    out.mismatches.push(id);
    if (!rec.flaky.includes(id)) rec.flaky.push(id);
    rec.pinned = true;
  }
  for (const id of rec.flaky) delete rec.tests[id]?.result;
  if (rec.pinned) rec.wholeFile = true;
  return out;
}

/** A record after the whole file ran once more; `depends`: the tests that mismatched only without the rest of the file. */
export type Rechecked = Checked & { depends: string[] };

/**
 * After a pass of a part of a file mismatched, the whole file ran once more. Every stored result seen again:
 * the tests that mismatched depend on others of the file, which is pinned to whole-file mode, and nothing is
 * flaky. Another result: the stored report was wrong, as a mismatch of a whole-file pass is.
 */
export function rechecked(
  old: SpecRecord,
  part: Checked,
  again: ReadonlyMap<string, Result>,
  errored: boolean,
  now: number,
): Rechecked {
  const whole = checked(old, testsOf(old), again, errored, now);
  if (whole.mismatches.length > 0) return { ...whole, depends: [] };
  whole.rec.pinned = true;
  whole.rec.wholeFile = true;
  return { ...whole, depends: part.mismatches };
}

/** How many runs ago the least recently verified of these results was last seen again; `undefined` for none. */
export function staleness(
  recs: readonly SpecRecord[],
  now: number,
): number | undefined {
  let most: number | undefined;
  for (const rec of recs) {
    if (rec.uncacheable) continue;
    for (const id of rec.order) {
      const t = rec.tests[id];
      if (t?.result === undefined || t.skipped) continue;
      const ago = now - (rec.verified[id] ?? 0);
      most = most === undefined ? ago : Math.max(most, ago);
    }
  }
  return most;
}
