/**
 * Runs every step even when one raises, then raises the first. A watcher can raise as a signal is
 * set, and so can a handler; what comes after it must still happen.
 */
export function runEach(steps: Iterable<() => void>): void {
  let raised: { readonly error: unknown } | undefined;
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      raised ??= { error };
    }
  }
  if (raised) throw raised.error;
}
