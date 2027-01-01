import { ABSENT } from './fork-edits';
import { compareHlc, type Hlc } from './hlc';
import { isOpaque } from './opaque';
import { isCleanId, isRecord, structEq } from './predicates';

/**
 * What a write of an array carries beside its value. An array travels whole, so the value alone does
 * not tell which fields the author changed and which it only passed on. The stamps do: they name, for
 * every place in the array, the write that put the value there.
 *
 * ```json
 * { "kind": "set", "path": ["todos"], "epoch": 0, "cites": [],
 *   "next": [{ "id": 1, "title": "milk", "done": true }],
 *   "st": {
 *     "base": "12sdyoh.17k2cya",
 *     "origins": ["tab-a", "tab-b"],
 *     "dots": [[0, 1767139200000, 3]],
 *     "places": [[[0, "done"]], [[0, "title"]]],
 *     "seen": [[1, 1767139100000, 0, 25000]]
 *   } }
 * ```
 *
 * Read it like this: this write set `done` in row 0. The write of `tab-a` with the clock
 * `{ p: 1767139200000, l: 3 }` had set `title` there. The author has also met every write of `tab-b`
 * up to `{ p: 1767139100000, l: 0 }`, and none of them shows any more: the last one went 25 seconds
 * after it was made. The `id` has no stamp: it was there when the array got the name in `base`.
 *
 * Beside a delete, a clear or a value that is no array only `origins` and `seen` are sent.
 */
export type ArrayStamps = {
  /**
   * The name of the array's content when its shape last changed, see {@link nameOf}. Two writes with
   * one name have the same rows in the same places. Always there beside an array, never elsewhere.
   */
  readonly base?: string;
  /** Every origin the stamps speak of, once. `dots` and `seen` refer to it by its index here. */
  readonly origins?: readonly string[];
  /** The other writes that put something in this array: `[origin, p, l]`, and the epoch unless 0. */
  readonly dots?: readonly (readonly [
    origin: number,
    p: number,
    l: number,
    epoch?: number,
  ])[];
  /**
   * What each write put there. `places[0]` belongs to the write that carries the stamps,
   * `places[i]` to `dots[i - 1]`. A place is `[row, ...keys]`, or `[]` for the whole array, and
   * counts for all beneath it that has no stamp of its own. An array inside a row is one value: a
   * place does not lead into it. A place in the lists of several writes is the work of all of them:
   * a row that a row function made, sent on by somebody who did not touch it.
   */
  readonly places?: readonly (readonly (readonly (string | number)[])[])[];
  /**
   * `[origin, p, l, lived]`: the latest write met of that origin, where no stamp above says as much.
   * An edit that was hidden from the author, by an override of another array for example, is not met:
   * it is cited, and left out here. `lived` is how long after `p` the write went from the array, and is
   * left out when this very write took it away. It went before this write was made, so `lived` is at
   * most the clock of that minus `p`. The last to go come first. What went long ago is left out, see
   * {@link seenLimits}.
   */
  readonly seen?: readonly (readonly [
    origin: number,
    p: number,
    l: number,
    lived?: number,
  ])[];
};

/** Which write: who made it, when, and at which epoch. A sibling of a register is one. */
export type WriteDot = {
  readonly origin: string;
  readonly hlc: Hlc;
  readonly epoch: number;
};

/** The clock of a write, and the time it went from the array when some author said so. */
type MetAt = Hlc & { readonly went?: number };
/** The latest write met of each origin. */
export type Met = Map<string, MetAt>;
type Seen = ReadonlyMap<string, MetAt>;

/**
 * How much `seen` holds, whoever wrote before: the last `count` to go, and all that went in the last
 * `ms`, but no more than `most`: with one clock far ahead, `ms` is over only when the time is there.
 * One that is left out counts as not met. So no edit is lost by it, but what it stood in can come
 * back when somebody returns who had not met its removal.
 * @internal
 */
export const seenLimits = { count: 64, ms: 60_000, most: 256 };

/** @internal */
export type Stamp = WriteDot & {
  /** Names the write. One write can stand at two epochs, each at places of its own. */
  readonly id: string;
  /** Of a row made of several writes by a row function: those writes, the latest of each origin. */
  readonly of?: readonly Stamp[];
};
type Node = {
  readonly s?: Stamp | undefined;
  readonly k?: ReadonlyMap<string, Node> | undefined;
};
type MutableNode = { s?: Stamp; k?: Map<string, MutableNode> };

/** Who put what into an array as it is shown. Made by this module and only handed back to it. */
export type ArrayMarks = {
  readonly base: string;
  readonly all?: Stamp | undefined;
  readonly rows: readonly (Node | undefined)[];
  readonly seen: Seen;
};

/**
 * What somebody is shown at the path of an array. `value` is what is there, also when that is no
 * array: `marks` then holds only what was met.
 */
export type ArrayView = {
  readonly value: unknown;
  readonly marks: ArrayMarks;
};

/** A live `set` of an array, as the register holds it. */
export type ArraySibling = WriteDot & {
  readonly value?: unknown;
  readonly prev?: unknown;
  readonly st?: ArrayStamps;
};

type Merge = (ancestor: unknown, mine: unknown, theirs: unknown) => unknown;

/** How the array at one path is folded. */
export type ArrayPolicy = {
  /** The key of a row. Without it rows are told apart by their position. */
  readonly identity?: ((row: unknown) => unknown) | undefined;
  /** Merges a row two sides changed, instead of field by field. Only with `identity`. */
  readonly item?: Merge | undefined;
  /** For a write without stamps: the merge of whole arrays against what the write replaced. */
  readonly merge: Merge;
};

type Rows = readonly unknown[];

/** A field of a record. One that is `undefined` is not there: on its way to a peer it is left out. */
const fieldOf = (of: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(of, key) && of[key] !== undefined ? of[key] : ABSENT;

export const isPlainArray = (v: unknown): v is Rows =>
  Array.isArray(v) && !isOpaque(v);

// JSON with sorted keys. It never throws, and what JSON drops or turns into `null` is so here too:
// the author names its own array and a peer names the one that came over the wire
const textOf = (v: unknown): string | undefined => {
  if (typeof v === 'bigint') return `${v}n`;
  if (typeof v !== 'object' || v === null) return JSON.stringify(v);
  if (typeof (v as { toJSON?: unknown }).toJSON === 'function') {
    const json = JSON.stringify(v) as string | undefined;
    return json === undefined ? undefined : textOf(JSON.parse(json));
  }
  if (Array.isArray(v))
    return `[${Array.from(v, (x) => textOf(x) ?? 'null').join()}]`;
  const fields: string[] = [];
  for (const key of Object.keys(v).sort()) {
    const field = textOf((v as Record<string, unknown>)[key]);
    if (field !== undefined) fields.push(`${JSON.stringify(key)}:${field}`);
  }
  return `{${fields.join()}}`;
};

/**
 * The name of an array's content: two 32 bit hashes of its text. Part of the wire format: all clients
 * must get the same name.
 *
 * The text is what `JSON.stringify` gives (ECMA-262: no white space, numbers and escapes as there, so
 * `-0` is `0` and `1e21` is `1e+21`), but for the order of keys: those of every record are sorted by
 * their UTF-16 code units, also keys that look like an index, so `"10"` comes before `"2"`. A field that
 * holds `undefined` is left out, an entry of an array that does is `null`.
 *
 * Both hashes go over the UTF-16 code units `c` of the text, in unsigned 32 bit arithmetic. `a` starts
 * at `0x811c9dc5` and is `(a ^ c) * 0x01000193` after each. `b` starts at `0x01000193` and is
 * `x ^ (x >>> 13)` with `x = (b ^ c) * 0x5bd1e995`. The name is `a`, a dot and `b`, in base 36 with
 * small letters.
 */
export const nameOf = (rows: Rows): string => {
  const text = textOf(rows) as string;
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
    b ^= b >>> 13;
  }
  return `${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`;
};

const stampOf = ({ origin, hlc, epoch }: WriteDot): Stamp => ({
  origin,
  hlc,
  epoch,
  id: `${hlc.p},${hlc.l}@${origin}`,
});

/**
 * Stands on a row that is the work of several writes, until somebody changes something in it. It ranks
 * as the latest of them. Of an origin the last write is enough: who has met that has met the others.
 */
const mixedOf = (stamps: readonly Stamp[]): Stamp => {
  const last = new Map<string, Stamp>();
  for (const d of stamps.flatMap((s) => s.of ?? [s])) {
    const was = last.get(d.origin);
    const by = was ? compareHlc(d.hlc, was.hlc) || d.epoch - was.epoch : 1;
    if (by > 0) last.set(d.origin, d);
  }
  const of = [...last.values()];
  if (of.length === 1) return of[0];
  const id = of.map((d) => d.id).sort();
  return { ...(latestOf(of) as Stamp), id: `(${id.join()})`, of };
};

const isLater = (a: Stamp, b: Stamp): boolean =>
  (a.epoch - b.epoch ||
    compareHlc(a.hlc, b.hlc) ||
    (a.origin > b.origin ? 1 : -1)) > 0;
const latestOf = (stamps: Iterable<Stamp>): Stamp | undefined => {
  let top: Stamp | undefined;
  for (const d of stamps) if (!top || isLater(d, top)) top = d;
  return top;
};

export const meet = (met: Met, origin: string, at: MetAt): void => {
  const was = met.get(origin);
  const by = was ? compareHlc(at, was) : 1;
  if (by > 0 || (!by && (at.went ?? -1) > (was?.went ?? -1)))
    met.set(origin, at);
};
const meetAll = (met: Met, from: Seen): Met => {
  for (const [origin, hlc] of from) meet(met, origin, hlc);
  return met;
};
const hasMet = (met: Seen, d: Stamp): boolean => {
  if (d.of) return d.of.every((x) => hasMet(met, x));
  const at = met.get(d.origin);
  return !!at && compareHlc(at, d.hlc) >= 0;
};

/** Whether somebody who had met `met` lacks something written in a row of an array, at `inner` in it. */
export const isRowUnmet = (
  { all, rows }: ArrayMarks,
  row: number,
  inner: readonly string[],
  met: Met,
): boolean => {
  let node = rows[row];
  let s = node?.s ?? all;
  for (const key of inner) {
    node = node?.k?.get(key);
    s = node?.s ?? s;
  }
  const lacks = (n: Node): boolean =>
    (!!n.s && !hasMet(met, n.s)) || [...(n.k?.values() ?? [])].some(lacks);
  return lacks({ s, k: node?.k });
};

/** Adds a stamp to those found so far. Of one write at two epochs the higher one speaks. */
const putStamp = (out: Map<string, Stamp>, s: Stamp): void => {
  const was = out.get(s.id);
  if (!was || s.epoch > was.epoch) out.set(s.id, s);
};

/** The node of a place, made where there is none. */
const nodeAt = (
  rows: MutableNode[],
  [row, ...keys]: readonly (string | number)[],
): MutableNode => {
  let node = (rows[row as number] ??= {});
  for (const key of keys) {
    node.k ??= new Map();
    let child = node.k.get(String(key));
    if (!child) node.k.set(String(key), (child = {}));
    node = child;
  }
  return node;
};

const stampsOf = (st: ArrayStamps, own: WriteDot): Stamp[] => [
  stampOf(own),
  ...(st.dots ?? []).map(([at, p, l, epoch = 0]) =>
    stampOf({ origin: st.origins?.[at] ?? '', hlc: { p, l }, epoch }),
  ),
];

/** Every write the author had met, by its stamps and by what it says beside them. */
const metOf = (
  st: ArrayStamps,
  stamps: readonly Stamp[],
  met: Met = new Map(),
): Met => {
  for (const [at, p, l, lived] of st.seen ?? []) {
    // `p + lived` can round up past the write that says so, and what is sent on is held against a clock
    const { p: now } = stamps[0].hlc;
    const went = lived === undefined ? now : Math.min(p + lived, now);
    meet(met, st.origins?.[at] ?? '', { p, l, went });
  }
  st.places?.forEach((list, i) => {
    if (list.length) meet(met, stamps[i].origin, stamps[i].hlc);
  });
  return met;
};

/** The marks a write brings along. `own` is that write. */
export function readStamps(st: ArrayStamps, own: WriteDot): ArrayMarks {
  const stamps = stampsOf(st, own);
  const rows: MutableNode[] = [];
  let all: Stamp | undefined;
  const with_ = (was: Stamp | undefined, s: Stamp): Stamp =>
    was ? mixedOf([was, s]) : s;
  st.places?.forEach((list, i) => {
    for (const place of list)
      if (place.length) {
        const node = nodeAt(rows, place);
        node.s = with_(node.s, stamps[i]);
      } else all = with_(all, stamps[i]);
  });
  return { base: st.base ?? '', all, rows, seen: metOf(st, stamps) };
}

const numbered = () => {
  const at = new Map<string, number>();
  return {
    at,
    of: (origin: string): number => {
      if (!at.has(origin)) at.set(origin, at.size);
      return at.get(origin) as number;
    },
  };
};

/** The rows of `seen` for what is met and stands nowhere, the last to go first. */
const goneRows = (
  met: Seen,
  isGone: (origin: string, hlc: Hlc) => boolean,
  origins: ReturnType<typeof numbered>,
) => {
  let now = 0;
  for (const { p, went = p } of met.values()) now = Math.max(now, p, went);
  const { count, ms, most } = seenLimits;
  return [...met]
    .filter(([origin, hlc]) => isGone(origin, hlc))
    .sort(
      ([a, x], [b, y]) =>
        // `Infinity`: this very write took it away
        (x.went === y.went ? 0 : (y.went ?? Infinity) - (x.went ?? Infinity)) ||
        compareHlc(y, x) ||
        (a < b ? -1 : 1),
    )
    .filter(
      ([, { went = Infinity }], i) =>
        i < count || (i < most && went >= now - ms),
    )
    .map(([origin, { p, l, went }]) => {
      const row = [origins.of(origin), p, l] as const;
      return went === undefined ? row : ([...row, went - p] as const);
    });
};

/** What `own` sends beside `view.value`, or undefined where nothing was met and no array is there. */
export function writeStamps(
  { value, marks }: ArrayView,
  own: WriteDot,
): ArrayStamps | undefined {
  const origins = numbered();
  if (!Array.isArray(value)) {
    const seen = goneRows(marks.seen, () => true, origins);
    return seen.length ? { origins: [...origins.at.keys()], seen } : undefined;
  }
  type Entry = { stamp: Stamp; places: (string | number)[][] };
  const first: Entry = { stamp: stampOf(own), places: [] };
  // the epoch of an override at an index ends where an array of a lower one takes its value in
  const epochOf = ({ epoch }: Stamp): number => Math.min(epoch, own.epoch);
  const nameOfEntry = (s: Stamp): string => `${epochOf(s)},${s.id}`;
  const entries = new Map<string, Entry>([[nameOfEntry(first.stamp), first]]);
  /** What is sent for a stamp. A row its author had a part in is theirs. */
  const sent = (s: Stamp): readonly Stamp[] =>
    !s.of
      ? [s]
      : s.of.some((d) => d.id === first.stamp.id)
        ? [first.stamp]
        : s.of;
  const put = (stamp: Stamp, place: (string | number)[]): void => {
    for (const s of sent(stamp)) {
      const name = nameOfEntry(s);
      const entry = entries.get(name);
      if (entry) entry.places.push(place);
      else entries.set(name, { stamp: s, places: [place] });
    }
  };
  const isSame = (a: Stamp, b: Stamp | undefined): boolean =>
    a === b ||
    (!!b &&
      sent(a).map(nameOfEntry).sort().join() ===
        sent(b).map(nameOfEntry).sort().join());
  const walk = (
    { s: held, k }: Node,
    at: unknown,
    place: (string | number)[],
    over: Stamp | undefined,
  ): void => {
    if (held && !isSame(held, over)) put(held, place);
    for (const [key, child] of k ?? [])
      // an index write can have been met at a place the array no longer has
      if (isRecord(at) && fieldOf(at, key) !== ABSENT)
        walk(child, at[key], [...place, key], held ?? over);
  };
  const { all } = marks;
  if (all) put(all, []);
  value.forEach((row: unknown, i) => {
    const node = marks.rows[i];
    if (node) walk(node, row, [i], all);
  });
  const told: Met = new Map();
  for (const { stamp, places } of entries.values())
    if (places.length) meet(told, stamp.origin, stamp.hlc);
  const dots = [...entries.values()].slice(1).map(({ stamp }) => {
    const { origin, hlc } = stamp;
    const dot = [origins.of(origin), hlc.p, hlc.l] as const;
    const epoch = epochOf(stamp);
    return epoch ? ([...dot, epoch] as const) : dot;
  });
  const seen = goneRows(
    marks.seen,
    (origin, hlc) => {
      const at = told.get(origin);
      return (
        !(at && compareHlc(at, hlc) >= 0) &&
        !(origin === own.origin && !compareHlc(hlc, own.hlc))
      );
    },
    origins,
  );
  return {
    base: marks.base,
    ...(origins.at.size ? { origins: [...origins.at.keys()] } : {}),
    ...(dots.length ? { dots } : {}),
    ...(told.size
      ? { places: Array.from(entries.values(), (x) => x.places) }
      : {}),
    ...(seen.length ? { seen } : {}),
  };
}

// one place of the array on one side
type Side = {
  readonly v: unknown;
  readonly n: Node | undefined;
  /** The stamp around it. */
  readonly over: Stamp | undefined;
  readonly from: Writer;
  readonly prev?: unknown;
  readonly stands?: boolean | undefined;
};
type Writer = Pick<ArrayMarks, 'base' | 'seen'>;
type Joined = { readonly v: unknown; readonly n: Node };

/** How many of all sides have met a write. What they have met is read once per fold. */
type Count = (d: Stamp) => number;
const countOver = (writers: readonly Writer[]): Count => {
  const times = new Map<string, Hlc[]>();
  for (const { seen } of writers)
    for (const [origin, hlc] of seen) {
      const at = times.get(origin);
      if (at) at.push(hlc);
      else times.set(origin, [hlc]);
    }
  for (const at of times.values()) at.sort(compareHlc);
  return ({ origin, hlc }) => {
    const at = times.get(origin) ?? [];
    let from = 0;
    let to = at.length;
    while (from < to) {
      const mid = (from + to) >> 1;
      if (compareHlc(at[mid], hlc) < 0) from = mid + 1;
      else to = mid;
    }
    return at.length - from;
  };
};

const NOTHING: Seen = new Map();

const inForce = (s: Side): Stamp | undefined => s.n?.s ?? s.over;

/** Every stamp at a place and beneath it. */
const stampsIn = (
  node: Node | undefined,
  over: Stamp | undefined,
  out = new Map<string, Stamp>(),
): Map<string, Stamp> => {
  const s = node?.s ?? over;
  if (s) putStamp(out, s);
  if (node?.k) for (const child of node.k.values()) stampsIn(child, s, out);
  return out;
};

/**
 * Per side its stamps that still count: nobody who had met one shows something else here. `gone` is
 * what those had met who lack the place, or what is around it.
 */
const counting = (
  sides: readonly Side[],
  gone: Seen,
  count: Count,
): Stamp[][] => {
  const all = sides.map((s) => stampsIn(s.n, s.over));
  const held = new Map<string, number>();
  for (const mine of all)
    for (const id of mine.keys()) held.set(id, (held.get(id) ?? 0) + 1);
  const known = new Map<string, boolean>();
  const isOpen = (d: Stamp): boolean => {
    let open = known.get(d.id);
    if (open === undefined) {
      const holders = held.get(d.id) as number;
      open =
        !hasMet(gone, d) &&
        (holders === sides.length ||
          (!d.of && count(d) === holders) ||
          !sides.some((s, i) => !all[i].has(d.id) && hasMet(s.from.seen, d)));
      known.set(d.id, open);
    }
    return open;
  };
  return all.map((mine) => [...mine.values()].filter(isOpen));
};

const isAny = (counts: readonly Stamp[][]): boolean =>
  counts.some((stamps) => stamps.length > 0);

type Weighed = {
  readonly holding: readonly Side[];
  readonly counts: Stamp[][];
  readonly gone: Seen;
};

/** Who has the place and what counts there, or undefined where it stays out. */
const weigh = (
  sides: readonly Side[],
  above: Seen,
  count: Count,
): Weighed | undefined => {
  const holding = sides.filter((s) => s.v !== ABSENT);
  if (!holding.length) return undefined;
  const lacking = sides.filter((s) => s.v === ABSENT);
  const gone = lacking.length
    ? lacking.reduce((met, s) => meetAll(met, s.from.seen), new Map(above))
    : above;
  const counts = counting(holding, gone, count);
  if (isAny(counts)) return { holding, counts, gone };
  if (above.size || lacking.length) {
    const isMet = isAny(counting(holding, above, count));
    // what stays although somebody removed it stays as those who kept it have it, with their edits
    if (above.size && !isMet) return weigh(sides, NOTHING, count);
    if (lacking.length) {
      const names = new Set(holding.map((s) => s.from.base));
      if (
        isMet ||
        sides[0].v === ABSENT ||
        lacking.some((s) => names.has(s.from.base))
      )
        return undefined;
    }
  }
  return { holding, counts, gone };
};

/**
 * The side that shows: the latest stamp that counts, else what a commit found there, else the first
 * side that has none.
 */
const pick = (sides: readonly Side[], counts: readonly Stamp[][]): number => {
  let at = -1;
  let top: Stamp | undefined;
  counts.forEach((stamps, i) => {
    const d = latestOf(stamps);
    if (d && (!top || isLater(d, top))) [at, top] = [i, d];
  });
  if (at >= 0) return at;
  const now = sides.findIndex((s) => s.stands);
  return now < 0
    ? Math.max(
        sides.findIndex((s) => !stampsIn(s.n, s.over).size),
        0,
      )
    : now;
};

/** The place as one side has it. */
const asIn = (side: Side): Joined => ({
  v: side.v,
  n: { s: inForce(side), k: side.n?.k },
});

/** One place of the array over all sides, the winner's first. */
const join = (
  sides: readonly Side[],
  above: Seen,
  count: Count,
): Joined | undefined => {
  const { v: same } = sides[0];
  // most places: nobody wrote there, and all have the same
  if (sides.every((x) => !x.n && !x.over && structEq(x.v, same)))
    return same === ABSENT ? undefined : { v: same, n: {} };
  const weighed = weigh(sides, above, count);
  if (!weighed) return undefined;
  let { holding, counts, gone } = weighed;
  if (!holding.every((s) => isRecord(s.v))) {
    const won = holding[pick(holding, counts)];
    if (!isRecord(won.v)) return asIn(won);
    // who has something else here lacks every field of the record, and has its say in them
    gone = new Map(gone);
    for (const s of holding)
      if (!isRecord(s.v)) meetAll(gone as Met, s.from.seen);
    holding = holding.filter((s) => isRecord(s.v));
    counts = counting(holding, gone, count);
  }
  const forces = holding.map(inForce);
  const s =
    latestOf(
      forces.flatMap((f, i) =>
        f && counts[i].some((d) => d.id === f.id) ? [f] : [],
      ),
    ) ?? latestOf(forces.flatMap((f) => f ?? []));
  const first = holding[0].v as Record<string, unknown>;
  const fields: [string, unknown][] = [];
  const k = new Map<string, Node>();
  let isFirst = true;
  for (const key of new Set(
    holding.flatMap((x) => Object.keys(x.v as object)),
  )) {
    const at = join(
      holding.map((x, i) => ({
        v: fieldOf(x.v as Record<string, unknown>, key),
        n: x.n?.k?.get(key),
        over: forces[i],
        from: x.from,
        stands: x.stands,
      })),
      gone,
      count,
    );
    if (!at) continue;
    fields.push([key, at.v]);
    isFirst &&= Object.is(at.v, fieldOf(first, key));
    if (at.n.s || at.n.k) k.set(key, at.n);
  }
  return {
    // `fromEntries` makes an own field of every key, `__proto__` too
    v:
      isFirst && fields.length === Object.keys(first).length
        ? first
        : Object.fromEntries(fields),
    n: { s, k: k.size ? k : undefined },
  };
};

type ArraySide = ArrayView & {
  readonly value: Rows;
  readonly prev?: unknown;
  /** What a commit is folded with: where no stamp counts the fork changed nothing, so this stays. */
  readonly stands?: boolean;
};

/** One row of a side, or its lack of one. */
const rowAt = (
  { value, marks, stands }: ArraySide,
  at: number | undefined,
  prev?: unknown,
): Side => ({
  v: at === undefined ? ABSENT : value[at],
  n: at === undefined ? undefined : marks.rows[at],
  over: marks.all,
  from: marks,
  prev,
  stands,
});

const joinByPosition = (sides: readonly ArraySide[]): ArrayView => {
  const [top] = sides;
  // another name is another shape: its rows have nothing to do with these
  const alike = sides.filter(
    (s) =>
      s.marks.base === top.marks.base && s.value.length === top.value.length,
  );
  const count = countOver(alike.map((s) => s.marks));
  const rowOf = (_: unknown, i: number): Joined =>
    join(
      alike.map((s) => rowAt(s, i)),
      NOTHING,
      count,
    ) as Joined;
  return viewOf(alike, Array.from(top.value, rowOf));
};

/** The joined rows as an array, the winner's own one where it has them all. */
const viewOf = (
  sides: readonly ArraySide[],
  rows: readonly Joined[],
): ArrayView => {
  const [{ value, marks }] = sides;
  const isTop =
    rows.length === value.length &&
    rows.every((r, i) => Object.is(r.v, value[i]));
  return {
    value: isTop ? value : rows.map((r) => r.v),
    marks: {
      base: marks.base,
      rows: rows.map((r) => r.n),
      seen: sides.reduce((met, s) => meetAll(met, s.marks.seen), new Map()),
    },
  };
};

/** A side and those of its stamps that count. */
type Open = { readonly s: Side; readonly stamps: readonly Stamp[] };

/** Those of the stamps that stand at a place of the row, or beneath it. */
const openAt = (
  { s, stamps }: Open,
  place: readonly string[],
): readonly Stamp[] => {
  let node = s.n;
  let over = inForce(s);
  for (const key of place) {
    node = node?.k?.get(key);
    over = node?.s ?? over;
  }
  const there = stampsIn(node, over);
  return stamps.filter((d) => there.has(d.id));
};

/**
 * The ancestor of `mine` and `theirs` as a function for rows needs it, down through records. A field only
 * one of the two changed is there as the other has it, or an earlier write of one side would read as
 * unchanged. One that nobody changed and only one still has is there too: the other removed it.
 */
const mendedAt = (
  [anc, mine, theirs]: readonly [unknown, unknown, unknown],
  isHeld: (place: readonly string[]) => boolean,
  changed: (place: readonly string[]) => readonly [boolean, boolean],
  place: readonly string[] = [],
): unknown => {
  if (!isRecord(anc) || !isRecord(mine) || !isRecord(theirs)) return anc;
  const out = new Map(Object.entries(anc));
  for (const key of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    const at = [...place, key];
    // a field only the function made is nobody's change
    if (!isHeld(at)) continue;
    const [was, m, t] = [anc, mine, theirs].map((x) => fieldOf(x, key));
    if ([was, m, t].every(isRecord)) {
      out.set(key, mendedAt([was, m, t], isHeld, changed, at));
      continue;
    }
    const [isMine, isTheirs] = changed(at);
    if (isMine === isTheirs) {
      if (!isMine && (m === ABSENT || t === ABSENT))
        out.set(key, m === ABSENT ? t : m);
      continue;
    }
    const from = isMine ? t : m;
    if (from === ABSENT) out.delete(key);
    else out.set(key, from);
  }
  return Object.fromEntries(out);
};

/**
 * A row two sides changed, by the function of the policy. Its ancestor is the row the lower side
 * replaced, see {@link mendedAt}. A row the lower side put in has none, and is folded field by field.
 */
const mixRow = (
  sides: readonly Side[],
  gone: Seen,
  item: Merge,
  count: Count,
): Joined => {
  const counts = counting(sides, gone, count);
  const open = sides.flatMap((s, i) =>
    counts[i].length ? [{ s, stamps: counts[i] }] : [],
  );
  // what an earlier side has as well is no change of a later one
  const ids = open.map((x) => new Set(x.stamps.map((d) => d.id)));
  const first = new Map<string, number>();
  ids.forEach((of, i) => {
    for (const id of of) if (!first.has(id)) first.set(id, i);
  });
  const own = open.map(({ s, stamps }, i) => ({
    s,
    stamps: stamps.filter((d) => first.get(d.id) === i),
  }));
  /** Whether both a side and those before it have changes the other lacks. */
  const isAsked = open.map(
    (_, i) =>
      own[i].stamps.length > 0 &&
      own.slice(0, i).some((x) => x.stamps.some((d) => !ids[i].has(d.id))),
  );
  if (
    !isAsked.includes(true) ||
    open.some(({ s }, i) => isAsked[i] && s.prev === undefined)
  )
    return join(sides, gone, count) as Joined;
  const keys = new Set(
    sides.flatMap((s) => (isRecord(s.v) ? Object.keys(s.v) : [])),
  );
  /** The fields one of these stamps of the side stands in. */
  const fieldsOf = (x: Open): string[] =>
    [...keys].filter((key) => openAt(x, [key]).length > 0);
  // a field only those had changed who are out: the function gets it as the fold of fields has it
  const kept: [string, unknown][] = [];
  const plain = gone.size ? join(sides, gone, count)?.v : undefined;
  if (isRecord(plain)) {
    const isHeld = (s: Side, key: string): boolean =>
      isRecord(s.v) && fieldOf(s.v, key) !== ABSENT;
    const isOpen = new Set(
      open.flatMap((x) => fieldsOf(x).filter((k) => isHeld(x.s, k))),
    );
    const isChanged = new Set(
      counting(sides, NOTHING, count).flatMap((stamps, i) =>
        fieldsOf({ s: sides[i], stamps }).filter((k) => isHeld(sides[i], k)),
      ),
    );
    for (const field of Object.entries(plain))
      if (isChanged.has(field[0]) && !isOpen.has(field[0])) kept.push(field);
  }
  const withKept = (row: unknown): unknown =>
    kept.length && isRecord(row)
      ? Object.fromEntries([...Object.entries(row), ...kept])
      : row;
  let v = withKept(open[0].s.v);
  // each place is looked up once for all sides, so a fold of many stays linear
  type Found = readonly [
    isHeld: boolean,
    by: readonly (readonly [side: number, stamps: readonly Stamp[]])[],
  ];
  const found = new Map<string, Found>();
  const lookAt = (place: readonly string[]) => {
    const name = JSON.stringify(place);
    let at = found.get(name);
    if (!at) {
      const isHeld = sides.some((s) => {
        let v = s.v;
        for (const key of place) v = isRecord(v) ? fieldOf(v, key) : ABSENT;
        return v !== ABSENT;
      });
      const by = own.flatMap(({ s, stamps }, i) => {
        const there = openAt({ s, stamps }, place);
        return there.length ? [[i, there] as const] : [];
      });
      found.set(name, (at = [isHeld, by]));
    }
    return at;
  };
  for (let i = 1; i < open.length; i++) {
    if (!own[i].stamps.length) continue;
    const theirs = withKept(open[i].s.v);
    if (!isAsked[i]) {
      v = theirs;
      continue;
    }
    const anc = mendedAt(
      [withKept(open[i].s.prev), v, theirs],
      (at) => lookAt(at)[0],
      (at) => {
        const [, by] = lookAt(at);
        return [
          by.some(([j, all]) => j < i && all.some((d) => !ids[i].has(d.id))),
          by.some(([j]) => j === i),
        ];
      },
    );
    v = item(anc, v, theirs);
  }
  return { v, n: { s: mixedOf(open.flatMap((x) => x.stamps)) } };
};

type Identity = (row: unknown) => unknown;

/** Where the rows of each key are, in order. */
const placesOf = (rows: Rows, identity: Identity): Map<unknown, number[]> => {
  const out = new Map<unknown, number[]>();
  for (let i = 0; i < rows.length; i++) {
    const key = identity(rows[i]);
    const at = out.get(key);
    if (at) at.push(i);
    else out.set(key, [i]);
  }
  return out;
};

const joinByIdentity = (
  sides: readonly ArraySide[],
  identity: Identity,
  item: Merge | undefined,
): ArrayView => {
  const groups = sides.map((s) => placesOf(s.value, identity));
  const before = sides.map((s) =>
    item && isPlainArray(s.prev) ? placesOf(s.prev, identity) : undefined,
  );
  const count = countOver(sides.map((s) => s.marks));
  const rowOf = (key: unknown, i: number, n: number): Side => {
    const was = before[i]?.get(key)?.[n];
    return rowAt(
      sides[i],
      groups[i].get(key)?.[n],
      was === undefined ? undefined : (sides[i].prev as Rows)[was],
    );
  };
  const rowsOf = (key: unknown): readonly (Joined | undefined)[] => {
    const counts = groups.map((g) => g.get(key)?.length ?? 0);
    const most = Math.max(...counts);
    if (most === 1 && !item)
      return [
        join(
          sides.map((_, i) => rowOf(key, i, 0)),
          NOTHING,
          count,
        ),
      ];
    // all rows of the key as one place, for what is decided over them together
    const whole = weigh(
      sides.map((s, i) => ({
        ...rowOf(key, i, 0),
        n: {
          k: new Map(
            (groups[i].get(key) ?? []).map((at, n) => [
              String(n),
              s.marks.rows[at] ?? {},
            ]),
          ),
        },
      })),
      NOTHING,
      count,
    );
    if (!whole) return [];
    const holding = sides.flatMap((_, i) => (counts[i] ? [i] : []));
    if (holding.some((i) => counts[i] !== most)) {
      const i = holding[pick(whole.holding, whole.counts)];
      return Array.from({ length: counts[i] }, (_, n) =>
        asIn(rowOf(key, i, n)),
      );
    }
    return Array.from({ length: most }, (_, n) => {
      const rows = holding.map((i) => rowOf(key, i, n));
      return item
        ? mixRow(rows, whole.gone, item, count)
        : join(rows, whole.gone, count);
    });
  };
  // the winner's order, then the rows only others have
  const found = new Map<unknown, readonly (Joined | undefined)[]>();
  const rows = new Set<Joined>();
  for (const group of groups) {
    const line: Joined[] = [];
    for (const [key, at] of group) {
      let made = found.get(key);
      if (!made) found.set(key, (made = rowsOf(key)));
      at.forEach((i, n) => {
        const row = made[n];
        if (row) line[i] = row;
      });
    }
    line.forEach((row) => rows.add(row));
  }
  return viewOf(sides, [...rows]);
};

const joinArrays = (
  sides: readonly ArraySide[],
  { identity, item }: ArrayPolicy,
): ArrayView =>
  identity ? joinByIdentity(sides, identity, item) : joinByPosition(sides);

/**
 * The array the given live `set`s of arrays show together: all of the highest epoch, the winner
 * first. One alone is shown as it is, and its marks are read only when somebody asks for them.
 */
export function foldArrays(
  siblings: readonly ArraySibling[],
  policy: ArrayPolicy,
): ArrayView {
  const [top] = siblings;
  if (!isPlainArray(top.value))
    return { value: top.value, marks: marksBare([[top.origin, top.hlc]]) };
  const arrays = siblings.filter((s) => isPlainArray(s.value));
  const stamped = arrays.filter((s) => s.st?.base !== undefined);
  const bare = arrays.filter((s) => s.st?.base === undefined);
  let shown: ArrayView;
  if (stamped.length) {
    const sides = stamped.map((s) =>
      lazily(s.value as Rows, () => readStamps(s.st as ArrayStamps, s), s.prev),
    );
    shown = sides.length === 1 ? sides[0] : joinArrays(sides, policy);
  } else {
    const first = bare.shift() as ArraySibling;
    const value = first.value as Rows;
    shown = lazily(value, () =>
      withMet(
        isPlainArray(first.prev)
          ? restamp(
              {
                value: first.prev,
                marks: { ...NONE, base: nameOf(first.prev) },
              },
              value,
              first,
              policy,
            )
          : putNew(value, first, policy, NOTHING),
        first,
      ),
    );
  }
  // a write without stamps is merged as before there were any, against what it replaced
  for (const s of bare) {
    const value = policy.merge(s.prev, shown.value, s.value) as Rows;
    const marks = restamp(shown as ArraySide, value, s, policy);
    shown = { value, marks: withMet(marks, s) };
  }
  return shown;
}

const NONE: ArrayMarks = { base: '', rows: [], seen: NOTHING };
const marksBare = (met: Iterable<readonly [string, Hlc]>): ArrayMarks => ({
  ...NONE,
  seen: new Map(met),
});
const withMet = (marks: ArrayMarks, { origin, hlc }: WriteDot): ArrayMarks => {
  const seen = new Map(marks.seen);
  meet(seen, origin, hlc);
  return { ...marks, seen };
};
const lazily = (
  value: Rows,
  read: () => ArrayMarks,
  prev?: unknown,
): ArraySide => {
  let marks: ArrayMarks | undefined;
  return {
    value,
    prev,
    get marks() {
      return (marks ??= read());
    },
  };
};

/** The stamps of `next` at one place, over what was shown there. */
const restampAt = (
  was: unknown,
  next: unknown,
  node: Node | undefined,
  over: Stamp | undefined,
  own: Stamp,
): Node | undefined => {
  const s = node?.s ?? over;
  if (structEq(was, next)) return node?.s === s ? node : { s, k: node?.k };
  // of a row made of several writes nobody knows which field is whose: a change makes all of it theirs
  if (!isRecord(was) || !isRecord(next) || s?.of) return { s: own };
  const k = new Map<string, Node>();
  for (const key of Object.keys(next)) {
    if (fieldOf(next, key) === ABSENT) continue;
    const at = fieldOf(was, key);
    const child =
      at === ABSENT
        ? { s: own }
        : restampAt(at, next[key], node?.k?.get(key), s, own);
    if (child) k.set(key, child);
  }
  return { s, k };
};

/** Whether some row took the value of another row that changed as well. As many rows in both. */
const isMoved = (was: Rows, next: Rows): boolean => {
  const changed: number[] = [];
  for (let i = 0; i < next.length; i++)
    if (!structEq(was[i], next[i])) changed.push(i);
  if (changed.length < 2) return false;
  // by text first: comparing each changed row with each other one is a square of them
  const left = new Map<string | undefined, number[]>();
  for (const i of changed) {
    const text = textOf(was[i]);
    const at = left.get(text);
    if (at) at.push(i);
    else left.set(text, [i]);
  }
  return changed.some((i) =>
    left
      .get(textOf(next[i]))
      ?.some((j) => j !== i && structEq(was[j], next[i])),
  );
};

/** The marks of an array put where its author was shown none. */
const putNew = (
  next: Rows,
  own: WriteDot,
  { identity }: ArrayPolicy,
  seen: Seen,
): ArrayMarks => ({
  base: nameOf(next),
  // by key the rows of two new arrays stand beside each other, so each says who put it there
  all: identity && stampOf(own),
  rows: [],
  seen,
});

const restamp = (
  { value: was, marks }: ArraySide,
  next: Rows,
  dot: WriteDot,
  { identity }: ArrayPolicy,
): ArrayMarks => {
  const { base, all, seen } = marks;
  const own = stampOf(dot);
  if (!identity) {
    if (was.length !== next.length || isMoved(was, next))
      return { base: nameOf(next), rows: [], seen };
    const rows = Array.from(next, (v, i) =>
      restampAt(was[i], v, marks.rows[i], all, own),
    );
    return { base, rows, seen };
  }
  const old = placesOf(was, identity);
  const rows: (Node | undefined)[] = Array.from(next, () => ({ s: own }));
  for (const [key, at] of placesOf(next, identity)) {
    const from = old.get(key);
    if (from?.length !== at.length) continue;
    at.forEach((i, n) => {
      const j = from[n];
      rows[i] = restampAt(was[j], next[i], marks.rows[j], all, own);
    });
  }
  return { base, rows, seen };
};

/** The marks of `next`, written by somebody who is shown `view`. */
export function stampArray(
  view: ArrayView,
  next: unknown,
  own: WriteDot,
  policy: ArrayPolicy,
): ArrayMarks {
  const { value, marks } = view;
  if (!Array.isArray(next)) return marksBare(marks.seen);
  // an opaque array is one value: whoever writes it puts all of it there
  return isPlainArray(value) && isPlainArray(next)
    ? restamp({ value, marks }, next, own, policy)
    : putNew(next, own, policy, marks.seen);
}

/** Rows that a list has lost, by their key, each as it stood there with its stamps. */
export type LostRows = Map<unknown, readonly Joined[]>;

/**
 * Adds to `lost` the rows of `was` that `now` has no more. By key only: a place is no name for a row.
 * One that is in `lost` already is told anew, unless `was` is the older of the two.
 */
export function addLostRows(
  lost: LostRows,
  was: ArrayView,
  now: unknown,
  { identity }: ArrayPolicy,
  isOlder = false,
): void {
  if (!identity || !isPlainArray(was.value) || was.value === now) return;
  const rows = was.value;
  const has = placesOf(isPlainArray(now) ? now : [], identity);
  for (const [key, at] of placesOf(rows, identity)) {
    if (has.has(key) || (isOlder && lost.has(key))) continue;
    // the stamp around the rows was that of the array they stood in
    const { all, rows: nodes } = was.marks;
    const nodeOf = (i: number): Node => ({
      s: nodes[i]?.s ?? all,
      k: nodes[i]?.k,
    });
    lost.set(
      key,
      at.map((i) => ({ v: rows[i], n: nodeOf(i) })),
    );
  }
}

/**
 * `now` with the rows of `next` it has lost, as they stood there. Whoever wrote `next` was shown them,
 * so of such a row only what differs is theirs. A row that is back as it was is put in anew, or those
 * who have met its removal would take it out again.
 */
export function withLostRows(
  now: ArrayView,
  lost: LostRows,
  next: unknown,
  { identity }: ArrayPolicy,
): ArrayView {
  if (!identity || !lost.size) return now;
  if (!isPlainArray(now.value) || !isPlainArray(next)) return now;
  const has = placesOf(now.value, identity);
  const back = [...placesOf(next, identity)].flatMap(([key, at]) => {
    const rows = has.has(key) ? undefined : lost.get(key);
    return rows?.some(({ v }, n) => !structEq(v, next[at[n]])) ? rows : [];
  });
  if (!back.length) return now;
  const nodes = [...now.marks.rows];
  const from = now.value.length;
  back.forEach(({ n }, i) => (nodes[from + i] = n));
  return {
    value: [...now.value, ...back.map(({ v }) => v)],
    marks: { ...now.marks, rows: nodes },
  };
}

/** An index write that shows over the array: where, and which write it is. */
export type LaidOver = {
  readonly place: readonly (string | number)[];
  readonly dot: WriteDot;
};

/** `node` with `s` at a place beneath it. `isPart`: it wrote only a part of the value there. */
const nodeWith = (
  node: Node | undefined,
  keys: readonly (string | number)[],
  s: Stamp,
  isPart: boolean,
  over: Stamp | undefined,
): Node => {
  const at = node?.s ?? over;
  if (!keys.length) return { s: isPart && at && !isLater(s, at) ? at : s };
  const key = String(keys[0]);
  const k = new Map(node?.k);
  const child = nodeWith(k.get(key), keys.slice(1), s, isPart, at);
  return { s: node?.s, k: k.set(key, child) };
};

/** How far a place leads down through records: an array inside a row is one value. */
const depthOf = (
  rows: Rows,
  [row, ...keys]: readonly (string | number)[],
): number => {
  let at = rows[row as number];
  let n = 0;
  while (n < keys.length && isRecord(at)) at = at[String(keys[n++])];
  return n;
};

/**
 * What an author is shown at the path of the array. `value` is the array with the index writes laid
 * over it, `under` what stands there without them: the fold of the register, or the value that came
 * from above, which has no marks. `under.base` is the name of the latter where it is known, as the
 * value may have the index writes in it. `met` is what was met at the path or beneath it, see
 * {@link metIn}.
 */
export function viewArray(
  value: unknown,
  under: {
    readonly value: unknown;
    readonly marks?: ArrayMarks | undefined;
    readonly base?: string | undefined;
  },
  laid: readonly LaidOver[],
  met: Seen,
): ArrayView {
  if (!isPlainArray(value)) return { value, marks: marksBare(met) };
  const { base, all, rows, seen } = under.marks ?? {
    ...NONE,
    base: under.base ?? nameOf(isPlainArray(under.value) ? under.value : value),
  };
  const next = laid.length ? [...rows] : rows;
  for (const { place, dot } of laid) {
    const [row, ...keys] = place;
    const depth = depthOf(value, place);
    (next as (Node | undefined)[])[row as number] = nodeWith(
      next[row as number],
      keys.slice(0, depth),
      stampOf(dot),
      depth < keys.length,
      all,
    );
  }
  return {
    value,
    marks: { base, all, rows: next, seen: meetAll(new Map(met), seen) },
  };
}

/** A live write at the path of an array, of any kind. */
export type ArrayWrite = ArraySibling & {
  readonly kind: 'set' | 'delete' | 'clear';
};

/**
 * Of the live writes at the path of an array, the winner first, those that show: the arrays that are
 * folded, or the one write that stands there instead. What an array holds that lost was hidden.
 */
const showing = (
  siblings: readonly ArrayWrite[],
  { identity }: ArrayPolicy,
): readonly ArrayWrite[] => {
  const [top] = siblings;
  if (!top) return siblings;
  const isArray = (s: ArrayWrite): boolean =>
    s.kind === 'set' && isPlainArray(s.value);
  const high = siblings.filter((s) => s.epoch === top.epoch);
  if (top.kind === 'clear') return high;
  if (!isArray(top)) return [top];
  const arrays = high.filter(isArray);
  const first = arrays.find((s) => s.st?.base !== undefined);
  if (identity || !first) return arrays;
  const { length } = first.value as Rows;
  return arrays.filter(
    (s) =>
      s.st?.base === undefined ||
      (s.st.base === first.st?.base && (s.value as Rows).length === length),
  );
};

/**
 * Every write somebody had met who was shown what `siblings` show, the live writes at the path of an
 * array with the winner first: also through a delete. It leaves out what only an array says that lost,
 * so whoever writes next does not answer for it, and another array that has it keeps it.
 */
export function metIn(
  siblings: readonly ArrayWrite[],
  policy: ArrayPolicy,
): Met {
  const met: Met = new Map();
  for (const s of showing(siblings, policy)) {
    if (s.st) metOf(s.st, stampsOf(s.st, s), met);
    else if (Array.isArray(s.value)) meet(met, s.origin, s.hlc);
  }
  return met;
}

/** Every stamp that stands in an array. */
const standingIn = (value: Rows, { all, rows }: ArrayMarks) => {
  const out = new Map<string, Stamp>();
  value.forEach((_, i) => stampsIn(rows[i], all, out));
  return out;
};

/**
 * What the commit of a fork writes at the path of an array, or undefined when it changes nothing.
 * `start` is what the fork was shown when it first wrote there, `value` what it holds now
 * (undefined: it deleted the array), and `now` what is shown by now. The result cites every live
 * sibling. It says that what `now` says was met, too, only where the two are folded: where it takes the
 * place of `now` whole, its author's fork was not shown that.
 *
 * `isOtherGeneration`: the document was started anew since the fork was made. Its stamps mean
 * nothing any more, so its array is merged by `policy.merge` against the array it started from.
 *
 * An override the fork had not met stands: ask for that first, it is no matter of the values.
 */
export function commitArray(
  start: ArrayView,
  value: unknown,
  now: ArrayView,
  own: WriteDot,
  policy: ArrayPolicy,
  isOtherGeneration = false,
): ArrayView | undefined {
  const isBoth = isPlainArray(value) && isPlainArray(now.value);
  const merged =
    isBoth && isOtherGeneration
      ? policy.merge(start.value, value, now.value)
      : value;
  const shown = isOtherGeneration ? now : start;
  let out: ArrayView = {
    value: merged,
    marks: stampArray(shown, merged, own, policy),
  };
  if (isBoth && !isOtherGeneration) {
    const mine = standingIn(value, out.marks);
    // by now all is met that was met at the start, also what `seen` has left out since
    const met = meetAll(new Map(now.marks.seen), start.marks.seen);
    const marks = { ...now.marks, seen: met };
    out = joinArrays(
      [
        out as ArraySide,
        { value: now.value, marks, prev: start.value, stands: true },
      ],
      policy,
    );
    // what the fork had and is out by an array that says nothing of it was hidden, not taken back
    const seen = new Map(out.marks.seen);
    const left = standingIn(out.value as Rows, out.marks);
    for (const [id, d] of mine)
      if (!left.has(id) && !hasMet(now.marks.seen, d))
        for (const { origin } of d.of ?? [d]) {
          const at = now.marks.seen.get(origin);
          if (at) seen.set(origin, at);
          else seen.delete(origin);
        }
    out = { value: out.value, marks: { ...out.marks, seen } };
  }
  return structEq(out.value, now.value) ? undefined : out;
}

export type ArrayStampsFault =
  | 'stamps'
  | 'stamps-shape'
  | 'stamps-origins'
  | 'stamps-dot'
  | 'stamps-epoch'
  | 'stamps-ahead'
  | 'stamps-seen'
  | 'stamps-place';

/**
 * Why the stamps of one op must be refused, and with it the whole write, or null. It reads nothing
 * but the write, so a relay and every client answer alike. `hlc` is the clock of the write; it and
 * the epoch have been checked before.
 */
export function faultOf(
  op: {
    readonly kind: string;
    readonly next?: unknown;
    readonly epoch: number;
    readonly st?: unknown;
  },
  hlc: Hlc,
): ArrayStampsFault | null {
  if (op.st === undefined) return null;
  if (!isRecord(op.st)) return 'stamps';
  const st = new Map(Object.entries(op.st));
  const rows =
    op.kind === 'set' && Array.isArray(op.next) ? op.next : undefined;
  if (
    rows
      ? typeof st.get('base') !== 'string'
      : ['base', 'dots', 'places'].some((k) => st.get(k) !== undefined)
  )
    return 'stamps-shape';
  const lists = ['origins', 'dots', 'places', 'seen'].map((k) =>
    st.get(k) === undefined ? [] : st.get(k),
  );
  if (!lists.every(Array.isArray)) return 'stamps-shape';
  const [origins, dots, places, seen] = lists as unknown[][];
  if (
    places.length > dots.length + 1 ||
    (dots.length > 0 && places.length !== dots.length + 1)
  )
    return 'stamps-shape';
  if (!origins.every(isCleanId) || new Set(origins).size !== origins.length)
    return 'stamps-origins';
  /** `[origin, p, l]` of a write before this one, else what is wrong with it. */
  const wrong = (v: unknown, most: number): 'shape' | 'ahead' | null => {
    if (!Array.isArray(v) || v.length < 3 || v.length > most) return 'shape';
    const [o, p, l] = v as unknown[];
    return !(Number.isInteger(o) && (o as number) in origins) ||
      !Number.isFinite(p) ||
      !Number.isFinite(l)
      ? 'shape'
      : compareHlc({ p, l } as Hlc, hlc) < 0
        ? null
        : 'ahead';
  };
  const named = new Set<string>();
  for (const dot of dots) {
    const fault = wrong(dot, 4);
    if (fault === 'shape') return 'stamps-dot';
    const [o, p, l, epoch = 0] = dot as number[];
    if (!Number.isFinite(epoch) || epoch < 0 || epoch > op.epoch)
      return 'stamps-epoch';
    if (fault) return 'stamps-ahead';
    const name = `${o},${p},${l},${epoch}`;
    if (named.has(name)) return 'stamps-dot';
    named.add(name);
  }
  const told = new Set<unknown>();
  for (const at of seen) {
    if (wrong(at, 4)) return 'stamps-seen';
    const [origin, p, , lived = 0] = at as number[];
    // not `p + lived`, which can round up past the clock
    const most = hlc.p - p;
    if (
      told.has(origin) ||
      !Number.isFinite(lived) ||
      lived < 0 ||
      lived > most
    )
      return 'stamps-seen';
    told.add(origin);
  }
  const nodes: MutableNode[] = [];
  for (const list of places) {
    if (!Array.isArray(list)) return 'stamps-place';
    // several writes can stand at one place, but none twice
    let hasAll = false;
    const mark = {} as Stamp;
    for (const place of list as unknown[]) {
      if (!Array.isArray(place)) return 'stamps-place';
      const [row, ...keys] = place as unknown[];
      if (!place.length) {
        if (hasAll) return 'stamps-place';
        hasAll = true;
        continue;
      }
      if (!Number.isInteger(row) || !((row as number) in (rows as Rows)))
        return 'stamps-place';
      // a field that held `undefined` is gone after JSON, so the last key may lack; what is around it
      // may not, which bounds how deep a place can be
      let at = (rows as Rows)[row as number];
      for (const key of keys) {
        if (typeof key !== 'string' || !isRecord(at)) return 'stamps-place';
        at = fieldOf(at, key);
      }
      const node = nodeAt(nodes, place as (string | number)[]);
      if (node.s === mark) return 'stamps-place';
      node.s = mark;
    }
  }
  return null;
}
