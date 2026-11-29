import { places } from './decide';
import {
  DECISION_FORMAT,
  type DecidedTest,
  type SpecDecision,
} from './decision';
import {
  confirmation,
  type Confirm,
  type Confirmation,
  type Result,
  type Settle,
  type SpecRecord,
} from './record';
import type { Recording } from './recording';
import { cutTest, type StoredTask } from './report';
import type { Tree } from './tree';

/** What the second pass gave: the results of the tests that ran in it, and whether it raised an error outside them. */
export type Again = { again: ReadonlyMap<string, Result>; errored: boolean };

/** A second pass of some tests of a file; `undefined` when it could not run at all. */
export type Pass = (tests: readonly string[]) => Promise<Again | undefined>;

export type Settled = {
  rec: SpecRecord;
  ask?: Confirm;
  confirmed?: Confirmation;
};

/**
 * The record of a finished run, its fresh failures run once more first: `make` is the run's `record` call
 * with every argument but the last, `ask` its `toConfirm`. Nothing to confirm, or a pass that could not run:
 * the record as made, which keeps no fresh failure.
 */
export async function settled(
  make: (settle: Settle) => SpecRecord,
  ask: (rec: SpecRecord) => Confirm | undefined,
  first: ReadonlyMap<string, Result>,
  pass: Pass,
  cacheFailures: boolean,
): Promise<Settled> {
  const rec = make({ cacheFailures });
  const want = ask(rec);
  if (want === undefined) return { rec };
  const got = await pass(want.tests);
  if (got === undefined) return { rec, ask: want };
  const confirmed = confirmation(want, first, got.again, got.errored);
  return { rec: make({ confirmed, cacheFailures }), ask: want, confirmed };
}

/**
 * The decision of a second pass: the tests named run, every other test of the run is given back from its node
 * of the run's own tree, so it does not run. The suite hooks of a suite with nothing chosen still run.
 */
export function passDecision(
  tree: Tree,
  spec: string,
  text: string,
  r: Recording,
  ran: StoredTask | undefined,
  tests: readonly string[],
): SpecDecision {
  const chosen = new Set(tests);
  const out: Record<string, DecidedTest> = {};
  for (const id of r.order) {
    const t = r.tests[id];
    if (t === undefined) continue;
    const cb = t.cb === undefined ? {} : { cb: t.cb };
    const replay =
      chosen.has(id) || ran === undefined ? undefined : cutTest(ran, t.task);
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
