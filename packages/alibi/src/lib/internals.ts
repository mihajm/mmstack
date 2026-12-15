import type { Vitest } from 'vitest/node';

/**
 * A member of vitest that alibi reaches although vitest's types do not name it. `seen` answers whether the
 * installed vitest still has it in the shape alibi uses.
 */
export type Internal = {
  name: string;
  /** What alibi cannot do without it. */
  for: string;
  seen: (vitest: Vitest) => boolean;
};

type Loose = Record<string, unknown>;

const of = (vitest: Vitest) => vitest as unknown as Loose;

/**
 * Every internal of vitest's main process alibi needs before it can report a stored result. A patch release of
 * vitest may move any of them; `missingInternals` names the ones that moved, and the run steps aside.
 *
 * Reached elsewhere, and checked by the specs that use them: a project's `_resolver.shouldExternalize`
 * (`pipelineOf`; without it the project is skipped), and in the workers `TestRunner.getCurrentSuite`, the
 * runner's `snapshotClient` and `onTestAnnotate`, and the console's `_stdout` and `_stderr` (`runner.ts`).
 */
export const INTERNALS: readonly Internal[] = [
  {
    name: 'Vitest._reportFileTask',
    for: 'report a file it does not run',
    seen: (v) => typeof of(v)['_reportFileTask'] === 'function',
  },
  {
    name: 'Vitest.state.errorsSet',
    for: "move a run's unhandled errors to the run that reports them",
    seen: (v) =>
      (of(v)['state'] as Loose | undefined)?.['errorsSet'] instanceof Set,
  },
  {
    name: 'Vitest.reporters',
    for: 'hold the reports of a file that may run again in full',
    seen: (v) => Array.isArray(of(v)['reporters']),
  },
  {
    name: 'Vitest.isCancelling',
    for: 'tell a cancelled run from a finished one',
    seen: (v) => typeof of(v)['isCancelling'] === 'boolean',
  },
];

/** The internals the installed vitest lacks, in the order of `INTERNALS`. */
export const missingInternals = (vitest: Vitest): Internal[] =>
  INTERNALS.filter((i) => !i.seen(vitest));
