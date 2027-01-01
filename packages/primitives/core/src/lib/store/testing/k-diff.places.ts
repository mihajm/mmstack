import { isRecord, structEq } from '../predicates';

type Place = {
  readonly path: readonly string[];
  /** absent where the key was taken out */
  readonly to?: { readonly value: unknown };
};

/** One write of an array: what its author had, and what they wrote. */
export type ArrayWrite = {
  readonly prev: readonly unknown[];
  readonly next: readonly unknown[];
};

const changedPlaces = ({ prev, next }: ArrayWrite): readonly Place[] => {
  const out: Place[] = [];
  const walk = (a: unknown, b: unknown, path: readonly string[]): void => {
    if (structEq(a, b)) return;
    if (!isRecord(a) || !isRecord(b))
      return void out.push({ path, to: { value: b } });
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (Object.hasOwn(b, k)) walk(a[k], b[k], [...path, k]);
      else out.push({ path: [...path, k] });
    }
  };
  prev.forEach((v, i) => walk(v, next[i], [String(i)]));
  return out;
};

const isWithin = (a: readonly string[], b: readonly string[]): boolean =>
  a.every((k, i) => i >= b.length || k === b[i]);

const withPlace = (
  value: unknown,
  [k, ...rest]: readonly string[],
  to: Place['to'],
): unknown => {
  const copy: any = Array.isArray(value)
    ? [...value]
    : { ...(value as object) };
  if (rest.length) copy[k] = withPlace(copy[k], rest, to);
  else if (to) copy[k] = to.value;
  else delete copy[k];
  return copy;
};

/** Whether a slot took the value of another slot that changed as well. */
const isMoved = ({ prev, next }: ArrayWrite): boolean => {
  const changed = next.flatMap((v, i) => (structEq(v, prev[i]) ? [] : [i]));
  return changed.some((i) =>
    changed.some((j) => j !== i && structEq(next[i], prev[j])),
  );
};

/**
 * `base` with every write put in, or undefined where that has no one answer: somebody changed the
 * length or moved a value, which writes the array as a whole, or two writes changed one place. Of those
 * `array-stamps.sync.lockstep` compares the replicas with the array model.
 */
export const allWritesOf = (
  base: readonly unknown[],
  writes: readonly ArrayWrite[],
): readonly unknown[] | undefined => {
  const met: Place[] = [];
  let out: unknown = base;
  for (const write of writes) {
    if (write.prev.length !== base.length || write.next.length !== base.length)
      return undefined;
    if (isMoved(write)) return undefined;
    const places = changedPlaces(write);
    for (const { path, to } of places) {
      if (met.some((other) => isWithin(other.path, path))) return undefined;
      out = withPlace(out, path, to);
    }
    met.push(...places);
  }
  return out as readonly unknown[];
};
