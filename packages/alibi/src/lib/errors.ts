import type { Vitest } from 'vitest/node';

type State = { errorsSet?: unknown };

function errorsOf(vitest: Vitest): Set<unknown> | undefined {
  const set = (vitest.state as unknown as State).errorsSet;
  return set instanceof Set ? set : undefined;
}

/** Whether the installed vitest keeps a run's unhandled errors where the tool can move them. */
export function canMoveErrors(vitest: Vitest): boolean {
  return errorsOf(vitest) !== undefined;
}

const fileOf = (e: unknown) =>
  typeof e === 'object' && e !== null
    ? (e as Record<string, unknown>)['VITEST_TEST_PATH']
    : undefined;

/**
 * A file's run is reported by another run of it: the unhandled errors the first one raised while the worker
 * was on that file are taken out of this instance's run, and the other run's are put in as its own.
 */
export function moveErrors(
  vitest: Vitest,
  moduleId: string,
  errors: readonly unknown[],
): number {
  const set = errorsOf(vitest);
  if (set === undefined) return 0;
  let out = 0;
  for (const e of [...set])
    if (fileOf(e) === moduleId) {
      set.delete(e);
      out++;
    }
  for (const e of errors) set.add(e);
  return out;
}
