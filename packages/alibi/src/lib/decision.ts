import { createHash } from 'node:crypto';
import { join } from 'node:path';

export const DECISION_FORMAT = 1;

/** The key under which the main process provides the folder of this invocation's decision files. */
export const PROVIDED = 'alibi:decisions';

export type DecidedTest = {
  /** The registration the recorded test came from, when it came from one. */
  cb?: string;
  /** The main process has a reason for the test to run. A test with neither this nor `replay` has no result to give back. */
  run?: true;
  /**
   * Present only when the test may be reported without running: the test's own node of the stored task tree
   * (its result, its `meta` without the tool's key, and whatever else the runner keeps on a test), without
   * its links to the suite and the file.
   */
  replay?: Record<string, unknown>;
};

/** What the main process tells the worker of one spec file before the file loads. */
export type SpecDecision = {
  format: number;
  /** `line:column` of each test registration of the file as it is now, as the runner reports a test's location. */
  places: Record<string, string>;
  /** Recorded tests by the name the cache gives a test. */
  tests: Record<string, DecidedTest>;
};

/** One decision file per project and spec file; the worker finds its own from what it knows when a file starts. */
export const decisionPath = (dir: string, project: string, file: string) =>
  join(
    dir,
    `${createHash('sha256').update(`${project}\n${file}`, 'utf8').digest('hex')}.json`,
  );

/** The tool's key on a task's `meta`, and the type of its annotation. */
export const KEY = 'alibi';

/** What a test reported without running says about itself where a reporter shows annotations. */
export const CACHED_NOTE = 'cached (nothing it depends on changed)';
