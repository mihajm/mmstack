/**
 * @internal A deep copy of a mutable signal's value, so its in-place writes cannot reach the copy.
 * A value that cannot be cloned is refused with `refusal`.
 */
export function snapshot(value: unknown, refusal: string): unknown {
  try {
    return structuredClone(value);
  } catch (e) {
    if ((e as { name?: unknown } | null)?.name !== 'DataCloneError') throw e;
    throw new Error(refusal, { cause: e });
  }
}
