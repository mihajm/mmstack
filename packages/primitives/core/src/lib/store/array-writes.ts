import {
  addLostRows,
  type ArrayPolicy,
  type ArrayStamps,
  type ArrayView,
  commitArray,
  isPlainArray,
  type LaidOver,
  type LostRows,
  type Met,
  stampArray,
  viewArray,
  withLostRows,
  type WriteDot,
  writeStamps,
} from './array-stamps';
import { structEq } from './predicates';

type Path = readonly (string | number)[];
type Rows = readonly unknown[];

/**
 * The write that is being stamped. Its clock is not drawn yet, and nothing it sends names it: its own
 * places come first, without a dot. It stands above every write met, as its clock will.
 */
export const ownDot = (origin: string, epoch: number): WriteDot => ({
  origin,
  epoch,
  hlc: { p: Infinity, l: Infinity },
});

/** What the registers show at the path of an array. */
export type ArrayNow = {
  readonly view: ArrayView;
  /** The highest live epoch at the path. */
  readonly epoch: number;
};

/** An array as a fork found it when it first wrote there. */
export type ArrayStart = ArrayNow & {
  /** What the fork was shown: the registers' array, and what no register held yet. */
  readonly shown: unknown;
  /** Rows the registers' array had lost by then, that something held may have shown again. */
  readonly lost: LostRows;
  /** How often the replica had lost its registers to a document started anew. */
  readonly cuts: number;
};

/** What a commit writes at the path of an array, and the epoch it goes out at. */
export type ArrayCommit = {
  readonly view: ArrayView;
  readonly epoch: number;
  /** An override its author had not met stands there: it goes out beside that, by what they had met. */
  readonly isBeside?: boolean;
  /** What it goes over, where its author made it over an earlier array. */
  readonly prev?: unknown;
};

/** The view of an author who had met no more than `met`, whatever the shown array carries. */
export const viewFor = (
  value: unknown,
  under: Parameters<typeof viewArray>[1],
  laid: readonly LaidOver[],
  met: Met,
): ArrayView => {
  const { marks } = under;
  const bare = marks && { ...marks, seen: new Map() };
  return viewArray(value, { ...under, marks: bare }, laid, met);
};

/** The `st` of a plain write of `next` (undefined: a delete or a clear) over `view`. */
export const stampsOver = (
  view: ArrayView,
  next: unknown,
  own: WriteDot,
  policy: ArrayPolicy,
): ArrayStamps | undefined =>
  writeStamps({ value: next, marks: stampArray(view, next, own, policy) }, own);

/** The `st` of a clear: only what its author had met. */
export const metAlone = (met: Met): ArrayStamps | undefined =>
  writeStamps(
    { value: undefined, marks: { base: '', rows: [], seen: met } },
    ownDot('', 0),
  );

/**
 * Whether the document was started anew since `start`. Only the count of the replica tells that: the
 * stamps leave out what went long ago, and a list that was deleted and made again has another name too.
 */
export const isOtherGeneration = (start: ArrayStart, cuts: number): boolean =>
  start.cuts !== cuts;

/**
 * `next` with the rows that only `shown` has after the ones they stand after there. At the end they
 * would be rows that were moved, and a commit that moves a held row waits for what holds it.
 */
const inPlace = (
  next: Rows,
  mine: Rows,
  shown: Rows,
  { identity }: ArrayPolicy,
): Rows => {
  if (!identity) return next;
  const rows = new Map(next.map((row) => [identity(row), row]));
  if (rows.size !== next.length) return next;
  const own = new Set(mine.map(identity));
  const after = new Map<unknown, unknown[]>();
  let last: unknown = NO_ROW;
  for (const key of shown.map(identity))
    if (own.has(key) && rows.has(key)) last = key;
    else if (rows.has(key)) after.set(last, [...(after.get(last) ?? []), key]);
  const kept = [...rows.keys()].filter((key) => own.has(key));
  return [NO_ROW, ...kept]
    .flatMap((key) => [key, ...(after.get(key) ?? [])])
    .slice(1)
    .map((key) => rows.get(key));
};
const NO_ROW = Symbol('no row');

/** `base` with the rows of the start that only it lacks: both sides changed the row they knew. */
const withStartRows = (
  base: unknown,
  start: unknown,
  mine: unknown,
  shown: unknown,
  { identity }: ArrayPolicy,
): unknown => {
  if (!identity) return base;
  const [has, own, held] = [base, mine, shown].map(
    (rows) => new Set((rows as Rows).map(identity)),
  );
  const back = (start as Rows).filter((row) => {
    const key = identity(row);
    return !has.has(key) && own.has(key) && held.has(key);
  });
  return back.length ? [...(base as Rows), ...back] : base;
};

/** `now` as it is shown, where that is more than the registers hold: the rest is the author's own. */
export const shownNow = (
  { view }: ArrayNow,
  shown: unknown,
  own: WriteDot,
  policy: ArrayPolicy,
): ArrayView =>
  structEq(view.value, shown)
    ? view
    : { value: shown, marks: stampArray(view, shown, own, policy) };

/**
 * What the commit of a fork that holds `value` writes over `shown`, or undefined when it writes
 * nothing. `own.epoch` is the one the fork had met, or that of an own override since.
 */
export const commitOver = (
  start: ArrayStart,
  value: unknown,
  now: ArrayNow,
  shown: unknown,
  own: WriteDot,
  policy: ArrayPolicy,
  isOther: boolean,
): ArrayView | undefined => {
  const { view } = start;
  const over = shownNow(now, shown, own, policy);
  const settled = now.view.value;
  const isBeyond =
    !isOther &&
    [start.shown, value, shown, settled, view.value].every(isPlainArray) &&
    !(structEq(start.shown, view.value) && structEq(shown, settled));
  if (!isBeyond) return commitArray(view, value, over, own, policy, isOther);
  // the fork began, or is committed, over values no register holds, and those have no stamps: what it
  // changed is laid on what is settled, and that, beside what is held by now, on both
  const base = policy.merge(view.value, settled, start.shown);
  const mine = policy.merge(start.shown, value, base);
  const next = inPlace(
    policy.merge(
      withStartRows(base, start.shown, mine, shown, policy),
      mine,
      shown,
    ) as Rows,
    mine as Rows,
    shown as Rows,
    policy,
  );
  if (structEq(next, shown)) return undefined;
  const lost: LostRows = new Map(start.lost);
  addLostRows(lost, view, over.value, policy);
  return writeOver(over, lost, next, own, policy);
};

/** `next`, as somebody writes it who has met all that `now` shows, and who was shown the rows of `lost`. */
export const writeOver = (
  now: ArrayView,
  lost: LostRows,
  next: unknown,
  own: WriteDot,
  policy: ArrayPolicy,
): ArrayView => ({
  value: next,
  marks: stampArray(withLostRows(now, lost, next, policy), next, own, policy),
});

/**
 * What somebody writes who meant `value`, which is the array shown now with their own changes in it, but
 * had met no more than `met`. Undefined when nothing is left to write.
 */
export const writeUnder = (
  met: Met,
  value: unknown,
  now: ArrayView,
  own: WriteDot,
  policy: ArrayPolicy,
): ArrayView | undefined =>
  // the stamps stay, so an edit both sides show is no difference; one they no longer show was not met
  commitArray(
    { value: now.value, marks: { ...now.marks, seen: met } },
    value,
    now,
    own,
    policy,
  );

/** How a fork of a synced store asks the replica about the arrays it writes. */
export type ArrayRoad = {
  /** What the replica shows at a path of `root`, undefined where arrays carry no stamps. */
  startAt(root: unknown, path: Path): ArrayStart | undefined;
  /** `value` with each array of `starts` as a commit over `root` leaves it. */
  resolve(
    root: unknown,
    value: unknown,
    starts: Iterable<readonly [Path, ArrayStart]>,
  ): unknown;
};
