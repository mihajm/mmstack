import { isRecord, structEq } from './predicates';

/** @internal A key that is not there. A key that holds `undefined` is another value. */
export const ABSENT: unique symbol = Symbol('absent');
/** @internal What a record holds at a key, or {@link ABSENT}. */
export type Slot = unknown;

/** @internal */
export const fieldOf = (r: Record<string, unknown>, k: string): Slot =>
  Object.hasOwn(r, k) ? r[k] : ABSENT;

/** @internal Same value, presence included: an absent key equals only an absent key. */
export const sameSlot = (a: Slot, b: Slot): boolean =>
  a === ABSENT || b === ABSENT ? a === b : structEq(a, b);

/** What an edit last showed, and over what: an unchanged part keeps the object it was. */
type Seen = { readonly over: Slot; readonly shown: Slot };

/** One place the fork covers: `next` is the value it wants there, {@link ABSENT} for a removed key. */
type Edit = { readonly next: Slot; seen?: Seen };
/** A record the fork covers only in parts, each by its key, in the order they were first written. */
type Parts = {
  readonly parts: ReadonlyMap<string, Edits>;
  /** What a rebase ended here. It covers nothing; the abort of a transaction that wrote it asks. */
  readonly ended?: ReadonlyMap<string, Edits>;
  /** The one edit a rebase made these parts of, while nobody wrote into them. */
  readonly split?: Edit;
  seen?: Seen;
};

/** @internal The edits a fork holds at one place and beneath it. Never changed in place. */
export type Edits = Edit | Parts;

const isParts = (edits: Edits | undefined): edits is Parts =>
  !!edits && 'parts' in edits;

const assign = (out: Record<string, unknown>, key: string, value: unknown) => {
  if (key !== '__proto__') out[key] = value;
  else
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
};

/** `out` with the symbol keys of `from`. Nothing is recorded by them, so they come along as they are. */
const withSymbols = (
  out: Record<string, unknown>,
  from: Record<PropertyKey, unknown>,
): Record<string, unknown> => {
  for (const key of Object.getOwnPropertySymbols(from))
    if (Object.prototype.propertyIsEnumerable.call(from, key))
      (out as Record<PropertyKey, unknown>)[key] = from[key];
  return out;
};

/** @internal The slot that `merge3` gives, see there. */
export function mergeSlot(ancestor: Slot, mine: Slot, theirs: Slot): Slot {
  // fast path: a copy-on-write side that kept its reference is unchanged, without a deep compare
  if (Object.is(mine, theirs) || Object.is(mine, ancestor)) return theirs;
  if (Object.is(theirs, ancestor)) return mine;
  if (sameSlot(mine, theirs) || sameSlot(mine, ancestor)) return theirs;
  // `theirs` equal to the ancestor needs no check of its own: the result is `mine` either way, and
  // walking records key by key keeps the base's references for the subtrees the fork left alone
  if (isRecord(ancestor) && isRecord(mine) && isRecord(theirs)) {
    const out: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
      const merged = mergeSlot(
        fieldOf(ancestor, key),
        fieldOf(mine, key),
        fieldOf(theirs, key),
      );
      if (merged !== ABSENT) assign(out, key, merged);
    }
    return withSymbols(withSymbols(out, theirs), mine);
  }
  return mine; // leaf / array / type-mismatch conflict → local wins
}

/**
 * `value` laid over `base`: the keys both hold stand in the order of `base` and the others after
 * them, and a part that equals the one in `base` is that very object.
 */
const laidOver = (base: Slot, value: Slot): Slot => {
  if (Object.is(base, value)) return base;
  if (!isRecord(base) || !isRecord(value))
    return sameSlot(base, value) ? base : value;
  const held = Object.keys(base);
  const given = Object.keys(value);
  const keys = [
    ...held.filter((k) => Object.hasOwn(value, k)),
    ...given.filter((k) => !Object.hasOwn(base, k)),
  ];
  const out: Record<string, unknown> = {};
  let isBase = keys.length === held.length;
  let isValue = true;
  keys.forEach((k, i) => {
    const was = fieldOf(base, k);
    const next = laidOver(was, value[k]);
    assign(out, k, next);
    isBase &&= Object.is(next, was);
    isValue &&= k === given[i] && Object.is(next, value[k]);
  });
  return isBase ? base : isValue ? value : withSymbols(out, value);
};

const showParts = (parts: Parts['parts'], base: Slot): Slot => {
  // an edit beneath something that is no record any more is held and not shown
  if (!isRecord(base)) return base;
  let out: Record<string, unknown> | undefined;
  let removed: Set<string> | undefined;
  for (const [key, edits] of parts) {
    const was = fieldOf(base, key);
    const next = shown(edits, was);
    if (Object.is(next, was)) continue;
    if (next === ABSENT) (removed ??= new Set()).add(key);
    else assign((out ??= { ...base }), key, next);
  }
  if (!removed) return out ?? base;
  const rest: Record<string, unknown> = {};
  const from = out ?? base;
  for (const key of Object.keys(from))
    if (!removed.has(key)) assign(rest, key, from[key]);
  return withSymbols(rest, from);
};

/** @internal `base` with the edits written in: `base` itself when they change nothing. */
export const shown = (edits: Edits | undefined, base: Slot): Slot => {
  if (!edits) return base;
  if (edits.seen && Object.is(edits.seen.over, base)) return edits.seen.shown;
  const value = isParts(edits)
    ? showParts(edits.parts, base)
    : laidOver(base, edits.next);
  edits.seen = { over: base, shown: value };
  return value;
};

/**
 * @internal The edits once `wrote` is written where they showed `showed`. The difference is taken
 * key by key through plain records, and a place an edit covers stays covered.
 */
export const written = (
  edits: Edits | undefined,
  showed: Slot,
  wrote: Slot,
): Edits | undefined => {
  if (Object.is(showed, wrote)) return edits;
  if (edits && !isParts(edits)) {
    const next = laidOver(edits.next, wrote);
    return Object.is(next, edits.next) ? edits : { next };
  }
  if (!isRecord(showed) || !isRecord(wrote))
    return sameSlot(showed, wrote) ? edits : { next: wrote };
  let parts: Map<string, Edits> | undefined;
  const take = (key: string): void => {
    const was = edits?.parts.get(key);
    const next = written(was, fieldOf(showed, key), fieldOf(wrote, key));
    if (next && next !== was) (parts ??= new Map(edits?.parts)).set(key, next);
  };
  const before = Object.keys(showed);
  const after = Object.keys(wrote);
  // most writes keep the keys and their order, and then no key has to be looked up
  let alike = 0;
  while (alike < after.length && before[alike] === after[alike]) {
    const key = after[alike++];
    if (!Object.is(showed[key], wrote[key])) take(key);
  }
  let shared = alike;
  for (let i = alike; i < after.length; i++) {
    const key = after[i];
    const isShared = Object.hasOwn(showed, key);
    if (isShared) shared++;
    if (!isShared || !Object.is(showed[key], wrote[key])) take(key);
  }
  if (shared < before.length)
    for (let i = alike; i < before.length; i++)
      if (!Object.hasOwn(wrote, before[i])) take(before[i]);
  return parts ? { parts, ended: edits?.ended } : edits;
};

/** @internal Whether an edit stands at a place, around it or beneath it. */
export const holdsAt = (
  edits: Edits | undefined,
  path: readonly (string | number)[],
): boolean => {
  let at = edits;
  for (const key of path) {
    if (!at || !isParts(at)) break;
    at = at.parts.get(String(key));
  }
  return !!at;
};

/**
 * @internal The edits after a rebase, which leaves of `edits` only what `next` covers. An edit that
 * stands where it stood with the value it had is the very object it was, and what ended or was
 * split is remembered: {@link takenBack} tells by the object who wrote an edit, and a rebase writes
 * none.
 */
export const narrowed = (
  edits: Edits | undefined,
  next: Edits | undefined,
): Edits | undefined => {
  if (!edits) return next;
  if (!isParts(edits)) {
    if (!next) return undefined;
    if (isParts(next)) return { parts: next.parts, split: edits };
    return sameSlot(edits.next, next.next) ? edits : next;
  }
  if (next && !isParts(next)) return next;
  const parts = new Map<string, Edits>();
  const ended = new Map(edits.ended);
  let isSame = true;
  for (const [key, was] of edits.parts) {
    if (next?.parts.has(key)) continue;
    ended.set(key, was);
    isSame = false;
  }
  for (const [key, edit] of next?.parts ?? []) {
    const was = edits.parts.get(key);
    const now = narrowed(was, edit) ?? edit;
    parts.set(key, now);
    isSame &&= now === was;
  }
  return isSame ? edits : { parts, ended, split: edits.split };
};

/**
 * @internal The edits `now` with what led from `before` to `mine` taken back: all of it when
 * nobody wrote since, and else all but the places somebody wrote. Within a record held as one edit
 * the places are its keys. A rebase since then is no write.
 */
export const takenBack = (
  mine: Edits | undefined,
  now: Edits | undefined,
  before: Edits | undefined,
): Edits | undefined => {
  if (mine === now) return before;
  if (mine === before) return now;
  if (now && !isParts(now)) {
    if (!mine || !before || isParts(mine) || isParts(before)) return now;
    if (![mine.next, now.next, before.next].every(isRecord)) return now;
    const next = mergeSlot(mine.next, now.next, before.next);
    return Object.is(next, now.next) ? now : { next };
  }
  if (mine && now?.split === mine) return before;
  const old = isParts(before) ? before.parts : undefined;
  const own = isParts(mine) ? mine.parts : undefined;
  if ((before && !old) || (mine && !own)) return now;
  const parts = new Map<string, Edits>();
  for (const key of new Set([
    ...(old?.keys() ?? []),
    ...(now?.parts.keys() ?? []),
  ])) {
    const was = old?.get(key);
    const wrote = own?.get(key);
    const held = now?.parts.get(key);
    const over = held ? undefined : now?.ended?.get(key);
    const next = takenBack(wrote, held ?? over, was);
    if (next && next !== over) parts.set(key, next);
  }
  return parts.size || now?.ended ? { parts, ended: now?.ended } : undefined;
};
