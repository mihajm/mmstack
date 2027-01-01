import { describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 120_000 });

// ─────────────────────────────────────────────────────────────────────────────
// The fork, an edit kept until its commit is taken: a pure model. Nothing here imports the store.
//
// A fork is a place to make edits over a store (the base) without writing the base. It holds
// edits, and shows the base with the edits written in. Its commit writes what it shows to the
// base.
//
// The rules (`RULES` below):
//   1  a fork holds a set of edits. An edit is a path and the value wanted there; "absent" means
//      the key is removed. No edit's path lies at or under another's. An array is one value
//   2  a fork shows the base as it is now with every edit that applies written in. An edit
//      applies when every step of its path above the last key is a plain record in the base.
//      One that does not apply is hidden: held, not shown. The order of keys is never an edit:
//      where the base holds a record, the keys both hold stand in the base's order and the
//      fork's new keys after them, and an edit that differs from the base only in that order
//      changes nothing
//   3  a read changes nothing
//   4  a write: the difference between what the fork showed and what was written is taken key by
//      key through plain records. For each difference: the edits at and under its path go; when
//      an edit sits above it, the written value goes into that edit's value; else a new edit
//      is added at its path. A write that changes nothing the fork shows adds nothing. No write
//      ends an edit: a region an edit covers stays covered
//   5  an edit ends when its commit is taken, at a discard, and at a rebase. After a rebase the
//      fork holds the difference between the base and what it shows, key by key, and nothing
//      else. Nothing the base does ends an edit or changes one
//   6  a commit sets the base to what the fork shows. Every edit is dropped when the commit was
//      taken: the call returned, or it raised and the store's own number is higher than it was
//      as the commit's body began. Otherwise every edit stays. The commit checks in its own
//      body that the base shows what was set, and raises if not: a base may take a part of a
//      write, or none. A commit with nothing to send drops every edit in its body, before
//      anybody is told
//   7  what a commit sends is the difference between the base and what the fork shows, an
//      array as one value. It is not the edits
//   8  a fork with a reconcile function of its own keeps the base as it was at its last write
//      and its own value then. The anchor moves at a write, a taken commit and a discard, and
//      never at a read
//   9  a commit that writes a path replaces a base write there of the fork's own origin, whose
//      stamp is lower since an origin's stamps go up; one of another origin that the commit
//      does not cite stays beside it as a concurrent sibling
//   10 a transaction that aborts puts the edits back as they were when it began, and takes
//      back what the commits inside it did to the base, latest first, where the base still
//      shows that; a path where a later one is no longer shown is left alone. Nothing of it
//      was stamped or sent. One that ends well is the same acts without it
//
// Checked:
//   W1  reads do not matter: reads added anywhere change no value
//   W2  the base does not touch an edit: a base change changes no edit, and a state of the base
//       that an edit was hiding does not decide what a later write leaves
//   W3  after a taken commit the fork equals a fresh fork over the same base: the same values,
//       the same differences and the same commits, whatever follows; after a discard it holds
//       nothing
//   W4  a commit that was not taken loses nothing: the edits are as before the call
//   W5  what a fork shows is the base with the applying edits: each one's value is at its path,
//       every other path is the base's, and a fork whose edits change nothing shows the base
//       object itself
//   W6  no edit lies at or under another
//   W7  a rebase changes nothing the fork shows, the order of keys included, and leaves
//       nothing held that is not shown
//   W8  against the fork as it is today (two values, the first moved at every read): the same
//       values, with reads anywhere, on histories where the base never shows an edit's value at
//       its path, no edit is hidden, and no edit holds a record where the base holds one
//   W9  a write is read back: right after a write the fork shows what was written
//   W10 the fork shows no record from nothing: a record it shows is one the base holds there,
//       or lies at or under an edit's path
//   W11 a write of one key moves no key
//   W19 where the base holds a record, the keys the fork shows there that the base holds too
//       stand in the base's order, and the fork's own keys after them (a key that is a whole
//       number aside: the language places those)
//   W12 a write leaves every edit off its path as it was
//   W13 after a transaction that aborts the edits are the ones from before, in their order,
//       and the base is as before when no other hand wrote it meanwhile
//   W14 a commit sends the difference between the base and what the fork showed, found a
//       second way, once, and nothing when there is none; a commit that won its fold leaves
//       the base showing it; a synced base changes only by what was sent
//   W15 a transaction that ends well leaves what the same acts leave without it
//   W16 a write and a rebase are taken key by key: no new edit holds a record where the fork
//       showed one, and after a rebase no edit holds a record where the base holds one
//   W17 a write of what the fork shows adds nothing
//   W18 what no applying edit touches is the base's own object
//
// NON-COVERAGE (what this model leaves out; each needs the real store or an argument):
//   - the registers. The base is a plain value. A commit that lost its fold is a taken commit
//     after which the base shows something else; rule 9 has a stand-in of its own, flat, with
//     one fold (the later stamp wins)
//   - how a write reaches the fork: here an act writes one path of what the fork shows
//   - arrays below their top (an array is one value), opaque values, `undefined` against absent
//   - reference identity beyond W5's last clause; reactivity; which reads re-run
//   - the own write's rules beyond the ways a commit's call can end (`Outcome`). That a
//     replica takes up no own write made inside an open transaction until it ends is the own
//     write's rule: here a commit inside a transaction acts at once, and an abort takes its
//     record of what was sent and its number back
//   - at an abort, another hand's write of the very value a commit wrote: by values the two
//     cannot be told apart, and the base goes back; and one under a record a commit made
//     stays with that record. On a synced store the replica's registers tell them apart (the
//     own write). A transaction's slices are left out too
//   - a mutable base, and `'coarse'` beyond "any base change drops the staged value"
//   - a frontier: the model's commit cites nothing. That a synced fork captures its frontier
//     again at a taken commit is a rule of the transcription, checked on the real store
// ─────────────────────────────────────────────────────────────────────────────

// ── values ──────────────────────────────────────────────────────────────────

type Val = number | readonly number[] | Rec;
interface Rec {
  readonly [key: string]: Val;
}
const ABSENT = Symbol('absent');
type Slot = Val | typeof ABSENT;
type Path = readonly string[];

const isArr = (v: Slot): v is readonly number[] => Array.isArray(v);
const isRec = (v: Slot): v is Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const same = (a: Slot, b: Slot): boolean => {
  if (a === b) return true;
  if (isArr(a) || isArr(b))
    return (
      isArr(a) &&
      isArr(b) &&
      a.length === b.length &&
      a.every((x, i) => x === b[i])
    );
  if (!isRec(a) || !isRec(b)) return false;
  const ka = Object.keys(a);
  return (
    ka.length === Object.keys(b).length &&
    ka.every((k) => k in b && same(a[k], b[k]))
  );
};

const slot = (r: Rec, key: string): Slot =>
  Object.hasOwn(r, key) ? r[key] : ABSENT;

const at = (root: Slot, path: Path): Slot => {
  let cur = root;
  for (const key of path) {
    if (!isRec(cur)) return ABSENT;
    cur = slot(cur, key);
  }
  return cur;
};

/** Every step of the path above its last key is a plain record. */
const reaches = (root: Rec, path: Path): boolean =>
  path.every((_, i) => isRec(at(root, path.slice(0, i))));

/** The record with one path written; the record itself when that changes nothing. */
const put = (node: Rec, path: Path, to: Slot): Rec => {
  const [key, ...rest] = path;
  const cur = slot(node, key);
  const next = rest.length ? put(cur as Rec, rest, to) : to;
  if (next === cur || (!rest.length && same(cur, next))) return node;
  if (next === ABSENT) {
    const { [key]: _gone, ...others } = node;
    return others;
  }
  return { ...node, [key]: next };
};

/** As `put`, and it makes records of whatever stands in the way. */
const force = (node: Slot, path: Path, to: Slot): Slot => {
  if (!path.length) return to;
  const [key, ...rest] = path;
  const rec: Rec = isRec(node) ? node : {};
  const next = force(slot(rec, key), rest, to);
  if (next === ABSENT) {
    const { [key]: _gone, ...others } = rec;
    return others;
  }
  return { ...rec, [key]: next };
};

type Diff = { readonly path: Path; readonly from: Slot; readonly to: Slot };

/** The keys of every record, in their order, values left out. */
const order = (v: Slot): string =>
  isRec(v) ? `{${Object.keys(v).map((k) => k + order(v[k]))}}` : '';

type How = {
  /** Records are not entered from this depth on. */
  readonly depth?: number;
};

const diff = (a: Slot, b: Slot, path: Path = [], how: How = {}): Diff[] => {
  if (same(a, b)) return [];
  if (!isRec(a) || !isRec(b) || path.length >= (how.depth ?? Infinity))
    return [{ path, from: a, to: b }];
  // the written record's keys in its order, then the keys it no longer has
  return [...new Set([...Object.keys(b), ...Object.keys(a)])].flatMap((k) =>
    diff(slot(a, k), slot(b, k), [...path, k], how),
  );
};

const text = (v: Slot): string => (v === ABSENT ? 'absent' : JSON.stringify(v));

/** `value` with the keys it shares with `base` in the base's order, and its other keys after. */
const inBaseOrder = (base: Slot, value: Slot): Slot => {
  if (value === base || !isRec(base) || !isRec(value)) return value;
  const keys = [
    ...Object.keys(base).filter((k) => Object.hasOwn(value, k)),
    ...Object.keys(value).filter((k) => !Object.hasOwn(base, k)),
  ];
  const out: Record<string, Val> = {};
  let changed = false;
  for (const k of keys) {
    const child = inBaseOrder(slot(base, k), value[k]) as Val;
    if (child !== value[k]) changed = true;
    out[k] = child;
  }
  const had = Object.keys(value);
  return changed || Object.keys(out).some((k, i) => k !== had[i]) ? out : value;
};

const isIndex = (key: string): boolean => /^(0|[1-9]\d*)$/.test(key);

/** W19, without `inBaseOrder`: the keys both hold, in the base's order, before the others. */
const inOrder = (base: Slot, value: Slot): boolean => {
  if (!isRec(base) || !isRec(value)) return true;
  const named = Object.keys(value).filter((k) => !isIndex(k));
  const shared = named.filter((k) => Object.hasOwn(base, k));
  const want = Object.keys(base).filter(
    (k) => !isIndex(k) && Object.hasOwn(value, k),
  );
  return (
    shared.every((k, i) => k === want[i]) &&
    shared.every((k, i) => k === named[i]) &&
    Object.keys(value).every((k) => inOrder(slot(base, k), value[k]))
  );
};

/** The same difference found a second way: every path of either value, compared as text. */
const changes = (a: Rec, b: Rec): Diff[] => {
  const out: Diff[] = [];
  const walk = (path: Path): void => {
    const from = at(a, path);
    const to = at(b, path);
    if (isRec(from) && isRec(to)) {
      for (const k of new Set([...Object.keys(from), ...Object.keys(to)]))
        walk([...path, k]);
    } else if (text(from) !== text(to)) out.push({ path, from, to });
  };
  walk([]);
  return out;
};

const eq = (p: Path, q: Path): boolean =>
  p.length === q.length && p.every((k, i) => k === q[i]);
/** `p` lies strictly under `q`. */
const under = (p: Path, q: Path): boolean =>
  p.length > q.length && q.every((k, i) => k === p[i]);

// ── the fork ────────────────────────────────────────────────────────────────

type Edit = {
  readonly path: Path;
  readonly next: Slot;
  /** Only for the rule set that ends an edit written back to where it started. */
  readonly start?: Slot;
};

type Rules = {
  readonly name: string;
  /** What a write that brings an edit back does: nothing (the rule), or it ends the edit. */
  readonly typedBack: 'item' | 'start' | 'base-now';
  /** An edit beneath something the base removed or replaced. */
  readonly beneath: 'hidden' | 'alone';
  /** Convergent intent: an edit the base shows ends when the fork is read. */
  readonly readEnds: boolean;
  readonly below: 'replaced' | 'kept';
  readonly above: 'folded' | 'beside';
  readonly taken: 'body' | 'call' | 'returned' | 'never';
  readonly rebase: 'rederive' | 'keep' | 'drop';
  readonly discard: 'all' | 'shown';
  /** Where a touched edit stands among the edits: where it stood, or last. */
  readonly place: 'kept' | 'last';
  /** When a taken commit's edits go: as soon as it is taken, or when its call ends. */
  readonly drops: 'when-taken' | 'at-return';
  /** A commit checks in its body that the base shows what was set and raises if not, or does not look. */
  readonly check: 'body' | 'none';
  /** At an abort a path where a later commit's value is no longer shown is left alone, or each is tried. */
  readonly undo: 'latest-first' | 'each';
  /** Keys the base and the fork both hold stand in the base's order, or as the edit was written. */
  readonly order: 'base' | 'written';
  /** A transaction that aborts puts the edits back, or writes the old value to the fork. */
  readonly abort: 'edits' | 'writes';
  /** A transaction that ends well leaves the edits, or puts them back too. */
  readonly ends: 'kept' | 'restored';
  /** How deep a write is taken key by key. */
  readonly depth: number;
  /** A write of what the fork shows adds nothing, or pins the value as an edit. */
  readonly unchanged: 'nothing' | 'edit';
  /** A base change at or above an edit's path ends that edit. */
  readonly baseEnds: boolean;
  /** An edit that holds a record replaces the base's record, or is merged into it. */
  readonly records: 'whole' | 'merged';
  /** A write also ends every other edit the base shows. */
  readonly sweepsMet: boolean;
  /** What the fork shows is a copy. */
  readonly copies: boolean;
  /** A commit sends the difference, or its edits as they are. */
  readonly sends: 'difference' | 'edits';
};

const RULES: Rules = {
  name: 'RULES',
  typedBack: 'item',
  beneath: 'hidden',
  readEnds: false,
  below: 'replaced',
  above: 'folded',
  taken: 'body',
  rebase: 'rederive',
  discard: 'all',
  place: 'kept',
  drops: 'when-taken',
  check: 'body',
  undo: 'latest-first',
  order: 'base',
  abort: 'edits',
  ends: 'kept',
  depth: Infinity,
  unchanged: 'nothing',
  baseEnds: false,
  records: 'whole',
  sweepsMet: false,
  copies: false,
  sends: 'difference',
};
const without = (name: string, change: Partial<Rules>): Rules => ({
  ...RULES,
  ...change,
  name,
});
const BACK_TO_START = without('BACK_TO_START', { typedBack: 'start' });
const BACK_TO_BASE = without('BACK_TO_BASE', { typedBack: 'base-now' });
const SHOWN_ALONE = without('SHOWN_ALONE', { beneath: 'alone' });
const CONVERGENT = without('CONVERGENT', { readEnds: true });
const BELOW_KEPT = without('BELOW_KEPT', { below: 'kept' });
const ABOVE_BESIDE = without('ABOVE_BESIDE', { above: 'beside' });
const TAKEN_BY_CALL = without('TAKEN_BY_CALL', { taken: 'call' });
const TAKEN_WHEN_RETURNED = without('TAKEN_WHEN_RETURNED', {
  taken: 'returned',
});
const NEVER_FRESH = without('NEVER_FRESH', { taken: 'never' });
const REBASE_KEEPS = without('REBASE_KEEPS', { rebase: 'keep' });
const REBASE_DROPS = without('REBASE_DROPS', { rebase: 'drop' });
const DISCARD_KEEPS_UNSHOWN = without('DISCARD_KEEPS_UNSHOWN', {
  discard: 'shown',
});
const TOUCHED_GOES_LAST = without('TOUCHED_GOES_LAST', { place: 'last' });
const DROPS_AT_RETURN = without('DROPS_AT_RETURN', { drops: 'at-return' });
const NO_CHECK = without('NO_CHECK', { check: 'none' });
const ABORT_WRITES = without('ABORT_WRITES', { abort: 'writes' });
const TXN_RESTORES = without('TXN_RESTORES', { ends: 'restored' });
const WHOLE_WRITES = without('WHOLE_WRITES', { depth: 1 });
const SHALLOW_WRITES = without('SHALLOW_WRITES', { depth: 3 });
const WRITES_PIN = without('WRITES_PIN', { unchanged: 'edit' });
const BASE_ENDS = without('BASE_ENDS', { baseEnds: true });
const MERGES_RECORDS = without('MERGES_RECORDS', { records: 'merged' });
const WRITE_SWEEPS_MET = without('WRITE_SWEEPS_MET', { sweepsMet: true });
const COPIES = without('COPIES', { copies: true });
const SENDS_EDITS = without('SENDS_EDITS', { sends: 'edits' });
const WRITTEN_ORDER = without('WRITTEN_ORDER', { order: 'written' });
const UNDOES_EACH = without('UNDOES_EACH', { undo: 'each' });

/** Rule 2. */
const shows = (base: Rec, edits: readonly Edit[], rules: Rules): Rec => {
  let value: Rec = base;
  for (const e of edits) {
    if (reaches(base, e.path)) {
      const there = at(base, e.path);
      const merged =
        rules.records === 'merged' && isRec(e.next) && isRec(there)
          ? { ...there, ...e.next }
          : e.next;
      value = put(value, e.path, merged);
    } else if (rules.beneath === 'alone' && e.next !== ABSENT)
      value = force(value, e.path, e.next) as Rec;
  }
  if (rules.order === 'base') value = inBaseOrder(base, value) as Rec;
  return rules.copies && value !== base ? structuredClone(value) : value;
};

/**
 * Rule 4. It is given what the fork showed and what was written, and not the base: a write
 * cannot read what an edit hides. (`base` is there for the one rule set that does.)
 */
const written = (
  edits: readonly Edit[],
  showed: Rec,
  wrote: Rec,
  rules: Rules,
  base: Rec,
): Edit[] => {
  let out = [...edits];
  for (const d of diff(showed, wrote, [], { depth: rules.depth })) {
    const here = out.find((e) => eq(e.path, d.path));
    const above = out.find((e) => under(d.path, e.path));
    const below = out.filter((e) => under(e.path, d.path));
    let touched: Edit;
    if (here) touched = { ...here, next: d.to };
    else if (above && rules.above === 'folded')
      touched = {
        ...above,
        next:
          rules.below === 'kept'
            ? force(above.next, d.path.slice(above.path.length), d.to)
            : put(above.next as Rec, d.path.slice(above.path.length), d.to),
      };
    else touched = { path: d.path, next: d.to, start: d.from };
    const gone = (e: Edit): boolean =>
      e === here ||
      (e === above && rules.above === 'folded') ||
      (rules.below !== 'kept' && below.includes(e));
    const ends =
      (rules.typedBack === 'start' &&
        touched.start !== undefined &&
        same(touched.start, touched.next)) ||
      (rules.typedBack === 'base-now' &&
        same(at(base, touched.path), touched.next));
    // the touched edit stands where the first edit it replaces stood, so no key moves
    let placed = ends || rules.place === 'last';
    const next: Edit[] = [];
    for (const e of out) {
      if (!gone(e)) next.push(e);
      else if (!placed) {
        next.push(touched);
        placed = true;
      }
    }
    if (!ends && (!placed || rules.place === 'last')) next.push(touched);
    out = next;
  }
  return out;
};

/** Rule 5: after a rebase the fork holds what it shows against the base, and nothing else. */
const rebased = (
  base: Rec,
  edits: readonly Edit[],
  rules: Rules,
): readonly Edit[] =>
  rules.rebase === 'keep'
    ? edits
    : rules.rebase === 'drop'
      ? []
      : diff(base, shows(base, edits, rules)).map((d) => ({
          path: d.path,
          next: d.to,
          start: d.from,
        }));

/** Rule 7: what a commit would send. It is the difference, not the edits. */
const ops = (base: Rec, edits: readonly Edit[], rules: Rules): Diff[] =>
  rules.sends === 'edits'
    ? edits
        .filter((e) => reaches(base, e.path))
        .map((e) => ({ path: e.path, from: at(base, e.path), to: e.next }))
    : diff(base, shows(base, edits, rules));

/** `CONVERGENT` only: a read ends the edits the base shows. */
const read = (
  base: Rec,
  edits: readonly Edit[],
  rules: Rules,
): readonly Edit[] =>
  rules.readEnds
    ? edits.filter(
        (e) => !reaches(base, e.path) || !same(at(base, e.path), e.next),
      )
    : edits;

// ── the world: a base, a fork, and the store's own number ───────────────────

/** The four ways a commit's call can end (own write, rules 5 and 6). */
type Outcome =
  /** It returned. `lost`: the fold kept what the base showed. `raises`: a subscriber raised as it was told, after the write was taken. */
  | {
      readonly t: 'taken';
      readonly lost?: boolean;
      readonly raises?: boolean;
      /** A subscriber, as it is told of the commit, writes the fork. */
      readonly during?: { readonly path: Path; readonly to: Slot };
    }
  /** A plain fork: the base's set returned, and the base did not take the write. `part`: it took the values and no removal. */
  | {
      readonly t: 'dropped';
      readonly part?: boolean;
      /** A synced fork: the commit runs in a scope, which goes back whole when its body raises. */
      readonly synced?: boolean;
    }
  /** The scope's opening raised and the body did not run. `took`: it had taken up a write that was pending before the call. */
  | { readonly t: 'opening'; readonly took: boolean }
  /** The closing take-up raised: the base is set back. `also`: asked code wrote another path, kept on top. `refused`: the set back was refused, and the value stays shown. */
  | {
      readonly t: 'raised';
      readonly also?: { readonly path: Path; readonly to: Slot };
      readonly refused?: boolean;
    };

type Act =
  | { readonly t: 'write'; readonly path: Path; readonly to: Slot }
  | { readonly t: 'base'; readonly path: Path; readonly to: Slot }
  | { readonly t: 'read' }
  | { readonly t: 'discard' }
  | { readonly t: 'rebase' }
  | { readonly t: 'commit'; readonly outcome: Outcome }
  /** A transaction around acts on the fork; one that aborts undoes them. */
  | {
      readonly t: 'txn';
      readonly acts: readonly Act[];
      readonly abort: boolean;
    };

type Fault =
  | 'not-read-back'
  | 'base-touched'
  | 'not-fresh'
  | 'edit-lost'
  | 'not-base-with-edits'
  | 'nested'
  | 'rebase-moved'
  | 'held-unshown'
  | 'from-nothing'
  | 'reordered'
  | 'not-in-base-order'
  | 'edit-touched'
  | 'commit-not-shown'
  | 'abort-left-an-edit'
  | 'txn-changed'
  | 'abort-moved-the-base'
  | 'not-key-by-key'
  | 'edit-from-nothing'
  | 'copied';

type World = {
  base: Rec;
  edits: readonly Edit[];
  number: number;
  /** What each commit sent: the model's record, kept beside the fork. */
  readonly sent: Diff[][];
  /** Inside a transaction: what each commit did to the base, for the undo. */
  log?: Diff[][];
  readonly faults: Fault[];
  /** How often a thing the rules are about happened. */
  readonly reach: Record<string, number>;
};

const world = (base: Rec): World => ({
  base,
  edits: [],
  number: 0,
  sent: [],
  faults: [],
  reach: {},
});
const reached = (w: World, what: string): void => {
  w.reach[what] = (w.reach[what] ?? 0) + 1;
};
const fault = (w: World, kind: Fault): void => {
  w.faults.push(kind);
};

const sameEdits = (a: readonly Edit[], b: readonly Edit[]): boolean =>
  a.length === b.length &&
  a.every((e) => b.some((f) => eq(e.path, f.path) && same(e.next, f.next)));

const sameSent = (a: readonly Diff[][], b: readonly Diff[][]): boolean =>
  a.length === b.length &&
  a.every(
    (ds, i) =>
      ds.length === b[i].length &&
      ds.every((d) =>
        b[i].some((f) => eq(d.path, f.path) && text(d.to) === text(f.to)),
      ),
  );

/** The same edits in the same order, the order of keys in their values included. */
const sameList = (a: readonly Edit[], b: readonly Edit[]): boolean =>
  a.length === b.length &&
  a.every(
    (e, i) =>
      eq(e.path, b[i].path) &&
      same(e.next, b[i].next) &&
      order(e.next) === order(b[i].next),
  );

/** W5, W6 and W10, after every act. */
const atRest = (w: World, rules: Rules): void => {
  const value = shows(w.base, w.edits, rules);
  let expected: Rec = w.base;
  let changes = false;
  for (const e of w.edits) {
    if (
      w.edits.some(
        (f) => f !== e && (eq(f.path, e.path) || under(f.path, e.path)),
      )
    )
      fault(w, 'nested');
    if (!reaches(w.base, e.path)) {
      reached(w, 'hidden');
      continue;
    }
    if (!same(at(value, e.path), e.next)) fault(w, 'not-base-with-edits');
    if (same(at(w.base, e.path), e.next)) reached(w, 'met');
    else changes = true;
    expected = force(expected, e.path, e.next) as Rec;
  }
  if (rules.beneath === 'hidden' && !same(value, expected))
    fault(w, 'not-base-with-edits');
  if (!changes && value !== w.base && rules.beneath === 'hidden')
    fault(w, 'not-base-with-edits');
  // W19
  if (!inOrder(w.base, value)) fault(w, 'not-in-base-order');
  // W10
  const walk = (node: Slot, path: Path): void => {
    if (!isRec(node)) return;
    const held = w.edits.some((e) => eq(path, e.path) || under(path, e.path));
    if (!held && !isRec(at(w.base, path))) fault(w, 'from-nothing');
    for (const k of Object.keys(node)) walk(node[k], [...path, k]);
  };
  walk(value, []);
  // W18
  const own = (node: Slot, path: Path): void => {
    if (typeof node !== 'object') return;
    const touched = w.edits.some(
      (e) =>
        reaches(w.base, e.path) &&
        (eq(e.path, path) || under(e.path, path) || under(path, e.path)),
    );
    if (!touched) {
      if (at(value, path) !== node) fault(w, 'copied');
    } else if (isRec(node))
      for (const k of Object.keys(node)) own(node[k], [...path, k]);
  };
  if (rules.beneath === 'hidden') own(w.base, []);
};

const perform = (w: World, act: Act, rules: Rules): void => {
  const before = w.edits;
  if (act.t === 'read') {
    w.edits = read(w.base, w.edits, rules);
  } else if (act.t === 'base') {
    if (!reaches(w.base, act.path)) return;
    w.base = put(w.base, act.path, act.to);
    if (rules.baseEnds)
      w.edits = w.edits.filter(
        (e) => !eq(e.path, act.path) && !under(e.path, act.path),
      );
    // W2, the first half
    if (!sameList(w.edits, before)) fault(w, 'base-touched');
    if (w.edits.some((e) => eq(e.path, act.path) || under(act.path, e.path)))
      reached(w, 'base-under-edit');
    if (w.edits.some((e) => under(e.path, act.path)))
      reached(w, 'base-above-edit');
  } else if (act.t === 'write') {
    const showed = shows(w.base, w.edits, rules);
    if (!reaches(showed, act.path)) return;
    const wrote = put(showed, act.path, act.to);
    if (wrote === showed) reached(w, 'write-of-nothing');
    w.edits = written(w.edits, showed, wrote, rules, w.base);
    const off = (e: Edit): boolean =>
      !eq(e.path, act.path) &&
      !under(e.path, act.path) &&
      !under(act.path, e.path);
    if (
      rules.unchanged === 'edit' &&
      wrote === showed &&
      act.to !== ABSENT &&
      w.edits.every(off)
    )
      w.edits = [...w.edits, { path: act.path, next: act.to }];
    if (rules.sweepsMet)
      w.edits = w.edits.filter(
        (e) => !off(e) || !same(at(w.base, e.path), e.next),
      );
    // W9
    const after = shows(w.base, w.edits, rules);
    if (!same(after, wrote)) fault(w, 'not-read-back');
    // W11: a write of one key moves no key, unless it brings back a key the fork holds an edit
    // at, above or beneath (one it removed, or one hidden since the base removed it).
    // (A record written over a record is taken key by key: its old keys stay where they were.)
    const one = diff(showed, wrote);
    // the keys inside the written value are W19's
    const level = (v: Rec): Rec =>
      act.to === ABSENT ? v : put(v, act.path, 0);
    const back =
      at(showed, act.path) === ABSENT &&
      (at(w.base, act.path) !== ABSENT ||
        before.some(
          (e) =>
            eq(e.path, act.path) ||
            under(act.path, e.path) ||
            under(e.path, act.path),
        ));
    if (
      one.length === 1 &&
      eq(one[0].path, act.path) &&
      !back &&
      same(after, wrote) &&
      order(level(after)) !== order(level(wrote))
    )
      fault(w, 'reordered');
    // W12: an edit off the written path is as it was
    for (const e of before)
      if (off(e) && !w.edits.includes(e)) fault(w, 'edit-touched');
    // W16
    for (const e of w.edits)
      if (
        !before.some((f) => eq(f.path, e.path)) &&
        isRec(e.next) &&
        isRec(at(showed, e.path))
      )
        fault(w, 'not-key-by-key');
    // W17
    if (wrote === showed && !sameList(w.edits, before))
      fault(w, 'edit-from-nothing');
    if (w.edits.some((e) => same(at(w.base, e.path), e.next)))
      reached(w, 'written-to-the-base-value');
  } else if (act.t === 'discard') {
    // `DISCARD_KEEPS_UNSHOWN`: only what shows is dropped, so a met or hidden edit comes back
    w.edits =
      rules.discard === 'all'
        ? []
        : w.edits.filter(
            (e) => !reaches(w.base, e.path) || same(at(w.base, e.path), e.next),
          );
    // W3: after a discard the fork is a fresh fork too
    if (w.edits.length) fault(w, 'not-fresh');
  } else if (act.t === 'rebase') {
    const showed = shows(w.base, w.edits, rules);
    w.edits = rebased(w.base, w.edits, rules);
    // W7
    const after = shows(w.base, w.edits, rules);
    if (!same(after, showed) || order(after) !== order(showed))
      fault(w, 'rebase-moved');
    if (
      w.edits.some(
        (e) => !reaches(w.base, e.path) || same(at(w.base, e.path), e.next),
      )
    )
      fault(w, 'held-unshown');
    // W16
    if (w.edits.some((e) => isRec(e.next) && isRec(at(w.base, e.path))))
      fault(w, 'not-key-by-key');
  } else if (act.t === 'txn') {
    const then = {
      base: w.base,
      edits: w.edits,
      sent: w.sent.length,
      number: w.number,
    };
    const outer = w.log;
    const log: Diff[][] = [];
    w.log = log;
    // the same acts with no transaction around them
    const flat: World = { ...world(w.base), edits: w.edits, number: w.number };
    flat.sent.push(...w.sent);
    // what stood at the last act's path before it, when another hand's write is that act
    let stood: Slot | undefined;
    for (const inner of act.acts) {
      stood =
        inner.t === 'base' && reaches(w.base, inner.path)
          ? at(w.base, inner.path)
          : undefined;
      perform(w, inner, rules);
      if (!act.abort) perform(flat, inner, rules);
      if (inner.t === 'base') reached(w, 'base-changed-in-a-transaction');
      if (inner.t === 'commit' && inner.outcome.t !== 'taken')
        reached(w, 'commit-not-taken-in-a-transaction');
    }
    w.log = outer;
    if (act.abort) {
      // the base's own undo takes back what the commits inside wrote, where the base still
      // shows it; what another hand wrote meanwhile stays
      const wrote = [...log].reverse().flatMap((ds) => [...ds].reverse());
      const live = w.base;
      const left: Path[] = [];
      for (const d of wrote) {
        const alone = left.some(
          (p) => eq(p, d.path) || under(p, d.path) || under(d.path, p),
        );
        if (
          rules.undo === 'each' ||
          (!alone && reaches(w.base, d.path) && same(at(w.base, d.path), d.to))
        ) {
          if (reaches(w.base, d.path) && same(at(w.base, d.path), d.to))
            w.base = put(w.base, d.path, d.from);
        } else left.push(d.path);
      }
      // nothing made inside was stamped or sent
      w.sent.splice(then.sent);
      w.number = then.number;
      // W13, the base: with no other hand's write inside, it is as it was; and what another
      // hand wrote last, over a commit's own value there, stays
      const hands = act.acts.flatMap((a, i) =>
        a.t === 'base' ? [{ a, i }] : [],
      );
      if (!hands.length && !same(w.base, then.base))
        fault(w, 'abort-moved-the-base');
      const last = hands.at(-1);
      if (last && last.i === act.acts.length - 1 && stood !== undefined) {
        const here = wrote.filter(
          (d) =>
            eq(d.path, last.a.path) ||
            under(d.path, last.a.path) ||
            under(last.a.path, d.path),
        );
        // by values alone a commit's own value cannot be told from the same value written
        // by another hand: where one still shows, and no later one at, over or under its path
        // has gone, nothing is asked
        const shown = (d: Diff): boolean =>
          reaches(live, d.path) && same(at(live, d.path), d.to);
        const told = here.some(
          (d) =>
            shown(d) &&
            !wrote
              .slice(0, wrote.indexOf(d))
              .some(
                (f) =>
                  !shown(f) &&
                  (eq(f.path, d.path) ||
                    under(f.path, d.path) ||
                    under(d.path, f.path)),
              ),
        );
        if (!told && !same(stood, last.a.to)) {
          if (here.length) reached(w, 'aborted-over-another-hand');
          if (
            reaches(w.base, last.a.path) &&
            !same(at(w.base, last.a.path), last.a.to)
          )
            fault(w, 'abort-moved-the-base');
        }
      }
      if (rules.abort === 'edits') w.edits = then.edits;
      else {
        // as a store's abort does today: it sets the signal to the value from before
        const now = shows(w.base, w.edits, rules);
        const pre = shows(then.base, then.edits, rules);
        w.edits = written(w.edits, now, pre, rules, w.base);
      }
      reached(w, 'aborted');
      if (wrote.length) reached(w, 'aborted-with-a-commit');
    } else {
      if (rules.ends === 'restored') w.edits = then.edits;
      reached(w, 'transaction-ended-well');
      // W15
      if (
        !sameList(w.edits, flat.edits) ||
        !same(w.base, flat.base) ||
        !sameSent(w.sent, flat.sent)
      )
        fault(w, 'txn-changed');
    }
  } else {
    const o = act.outcome;
    const asCalled = w.number;
    let asBodyBegan: number | undefined;
    let returned = false;
    let sent = false;
    let dropped = false;
    let already = false;
    let toldWrote: Rec | undefined;
    const showedThen = shows(w.base, w.edits, rules);
    const baseThen = w.base;
    const sentThen = w.sent.length;
    if (o.t === 'opening') {
      if (o.took) w.number++;
      reached(w, o.took ? 'opening-took-and-raised' : 'opening-raised');
    } else {
      asBodyBegan = w.number;
      const value = shows(w.base, w.edits, rules);
      const d = ops(w.base, w.edits, rules);
      if (o.t === 'taken') {
        if (d.length) {
          w.number++;
          w.sent.push(d);
          sent = true;
          if (!o.lost) w.base = value;
          else reached(w, 'lost-the-fold');
        }
        if (o.during) {
          // a subscriber is told now, before the call ends, and writes the fork: of this
          // commit, or of an older write the closing fold delivers when nothing was sent
          if (rules.drops === 'when-taken') {
            w.edits = [];
            already = true;
          }
          const showed = shows(w.base, w.edits, rules);
          if (reaches(showed, o.during.path)) {
            toldWrote = put(showed, o.during.path, o.during.to);
            w.edits = written(w.edits, showed, toldWrote, rules, w.base);
            reached(
              w,
              d.length
                ? 'written-as-the-commit-is-told'
                : 'written-as-a-commit-of-nothing-is-told',
            );
          }
        }
        returned = !(o.raises && sent);
        if (!returned) reached(w, 'taken-and-raised');
        if (!d.length && w.edits.length) reached(w, 'commit-of-nothing-shown');
      } else if (o.t === 'dropped') {
        // the base takes the values and no removal, or nothing
        if (o.part)
          for (const x of d)
            if (x.to !== ABSENT && reaches(w.base, x.path))
              w.base = put(w.base, x.path, x.to);
        dropped = !same(w.base, value);
        if (dropped) reached(w, 'base-dropped-the-write');
        if (dropped && w.base !== baseThen) reached(w, 'base-took-a-part');
        if (dropped && rules.check === 'body') {
          // the commit sees in its body that the base does not show the draft, and raises
          if (o.synced) {
            w.base = baseThen;
            reached(w, 'synced-commit-went-back');
          }
        } else {
          returned = true;
          if (!dropped && d.length) {
            w.number++;
            w.sent.push(d);
            sent = true;
          } else if (dropped && o.synced && w.base !== baseThen) {
            // what the base took is stamped and goes out
            w.number++;
            w.sent.push(changes(baseThen, w.base));
          }
        }
      } else if (o.refused && d.length) {
        w.base = value;
        reached(w, 'set-back-refused');
      } else if (o.also && reaches(w.base, o.also.path)) {
        w.base = put(w.base, o.also.path, o.also.to);
        reached(w, 'set-back-with-another-path');
      } else reached(w, 'set-back');
    }
    const taken =
      rules.taken === 'never'
        ? false
        : rules.taken === 'returned'
          ? returned
          : rules.taken === 'call'
            ? returned || w.number > asCalled
            : returned || (asBodyBegan !== undefined && w.number > asBodyBegan);
    if (taken && !already) w.edits = [];
    // W14: what went out is the difference between the base and what the fork showed, found a
    // second way; nothing goes out when there is none; a commit that won shows it
    const out = w.sent.slice(sentThen);
    const due = changes(baseThen, showedThen);
    if (
      out.length > 1 ||
      (out.length === 1 && !sameSent(out, [due])) ||
      ((o.t === 'taken' || returned) &&
        due.length > 0 !== (out.length === 1)) ||
      (o.t === 'taken' && !o.lost && !same(w.base, showedThen)) ||
      // a synced base changes only by what was sent
      (o.t === 'dropped' && o.synced && !out.length && w.base !== baseThen)
    )
      fault(w, 'commit-not-shown');
    if (w.log && w.base !== baseThen) w.log.push(changes(baseThen, w.base));
    // W3 and W4, by what can be seen from outside: something was sent, or the call returned
    // and the base shows what the fork showed
    if (sent || (returned && same(w.base, showedThen))) {
      // a fresh fork, with what a subscriber wrote as it was told and nothing else
      const fresh = toldWrote
        ? written([], w.base, toldWrote, RULES, w.base)
        : [];
      if (!sameEdits(w.edits, fresh))
        fault(w, toldWrote && !w.edits.length ? 'edit-lost' : 'not-fresh');
    } else if (!sameList(w.edits, before)) fault(w, 'edit-lost');
  }
  // W13
  if (act.t === 'txn' && act.abort && !sameList(w.edits, before))
    fault(w, 'abort-left-an-edit');
  atRest(w, rules);
};

const play = (
  base: Rec,
  acts: readonly Act[],
  rules: Rules,
): { readonly w: World; readonly values: Rec[] } => {
  const w = world(base);
  const values: Rec[] = [];
  for (const act of acts) {
    perform(w, act, rules);
    values.push(shows(w.base, w.edits, rules));
  }
  return { w, values };
};

// ── the fork as it is today: two values, the first moved at every read ──────

const merge3 = (ancestor: Slot, mine: Slot, theirs: Slot): Slot => {
  if (same(mine, theirs) || same(mine, ancestor)) return theirs;
  if (isRec(ancestor) && isRec(mine) && isRec(theirs)) {
    let out: Rec = {};
    for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
      const merged = merge3(slot(ancestor, k), slot(mine, k), slot(theirs, k));
      if (merged !== ABSENT) out = { ...out, [k]: merged };
    }
    return out;
  }
  return mine;
};

type Today = { readonly anchor: Rec; readonly mine: Rec };
const todayShows = (t: Today, base: Rec): Rec =>
  merge3(t.anchor, t.mine, base) as Rec;
const todayRead = (t: Today, base: Rec): Today => ({
  anchor: base,
  mine: todayShows(t, base),
});
const todayWrite = (t: Today, base: Rec, path: Path, to: Slot): Today => {
  const showed = todayShows(t, base);
  if (!reaches(showed, path)) return { anchor: base, mine: showed };
  return { anchor: base, mine: put(showed, path, to) };
};

// ── generators ──────────────────────────────────────────────────────────────

const random = (seed: number): (() => number) => {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 16), 0x85ebca6b);
    t = Math.imul(t ^ (t >>> 13), 0xc2b2ae35);
    return ((t ^ (t >>> 16)) >>> 0) / 4294967296;
  };
};

const START: Rec = { x: 0, k: { z: 0, w: 0, m: { p: 0 } } };
const PATHS: readonly Path[] = [
  ['x'],
  ['k'],
  ['k', 'z'],
  ['k', 'w'],
  ['k', 'm'],
  ['k', 'm', 'p'],
  ['k', 'e'],
  ['q'],
];
const VALUES: readonly Slot[] = [
  0,
  1,
  2,
  ABSENT,
  { z: 1 },
  { z: 0, w: 0, m: { p: 0 } },
  { z: 0, w: 0, m: { p: 1 } },
  { m: { p: 0 }, w: 0, z: 0 },
  { w: 1, z: 0 },
  { p: 1 },
  {},
  [1],
  [2],
  [1, 2],
  [2, 1],
];
const OUTCOMES: readonly Outcome[] = [
  { t: 'taken' },
  { t: 'taken' },
  { t: 'taken', lost: true },
  { t: 'taken', raises: true },
  { t: 'taken', lost: true, raises: true },
  { t: 'opening', took: false },
  { t: 'opening', took: true },
  { t: 'raised' },
  { t: 'raised', also: { path: ['q'], to: 2 } },
  { t: 'raised', refused: true },
  { t: 'taken', during: { path: ['x'], to: 2 } },
  { t: 'taken', lost: true, during: { path: ['k', 'z'], to: 1 } },
  { t: 'taken', raises: true, during: { path: ['k'], to: 2 } },
  { t: 'dropped' },
  { t: 'dropped', part: true },
  { t: 'dropped', synced: true },
  { t: 'dropped', part: true, synced: true },
];

type Mix = {
  readonly reads?: boolean;
  readonly commits?: boolean;
  readonly rebases?: boolean;
};

const acts = (seed: number, length: number, mix: Mix = {}): Act[] => {
  const rnd = random(seed);
  const pick = <X>(xs: readonly X[]): X => xs[Math.floor(rnd() * xs.length)];
  const write = (): Act => ({
    t: 'write',
    path: pick(PATHS),
    to: pick(VALUES),
  });
  const base = (): Act => ({ t: 'base', path: pick(PATHS), to: pick(VALUES) });
  const commit = (): Act => ({ t: 'commit', outcome: pick(OUTCOMES) });
  // a kind the mix leaves out is a write
  return Array.from({ length }, (): Act => {
    const roll = rnd();
    if (roll < 0.4) return write();
    if (roll < 0.75) return base();
    if (roll < 0.83) return mix.reads ? { t: 'read' } : write();
    if (roll < 0.9) return mix.commits ? commit() : write();
    if (roll < 0.94) return mix.rebases ? { t: 'rebase' } : write();
    if (roll < 0.96) return { t: 'discard' };
    if (!mix.commits) return write();
    if (rnd() < 0.2) {
      // two commits at one path and then another hand there, which chance seldom makes
      const path = pick(PATHS);
      const first = pick(VALUES);
      const taken: Act = { t: 'commit', outcome: { t: 'taken' } };
      return {
        t: 'txn',
        acts: [
          { t: 'write', path, to: first },
          taken,
          { t: 'write', path, to: pick(VALUES) },
          taken,
          { t: 'base', path, to: rnd() < 0.6 ? first : pick(VALUES) },
        ],
        abort: rnd() < 0.8,
      };
    }
    const inner = Array.from({ length: 1 + Math.floor(rnd() * 4) }, (): Act => {
      const kind = rnd();
      if (kind < 0.45) return write();
      if (kind < 0.6) return base();
      if (kind < 0.8) return commit();
      if (kind < 0.87) return { t: 'read' };
      if (kind < 0.94) return { t: 'rebase' };
      return { t: 'discard' };
    });
    return { t: 'txn', acts: inner, abort: rnd() < 0.6 };
  });
};

const ALL: Mix = { reads: true, commits: true, rebases: true };

type Tally = {
  runs: number;
  readonly faults: Partial<Record<Fault, number>>;
  readonly reach: Record<string, number>;
};
const tally = (): Tally => ({ runs: 0, faults: {}, reach: {} });
const count = (t: Tally, w: World): void => {
  t.runs++;
  for (const f of w.faults) t.faults[f] = (t.faults[f] ?? 0) + 1;
  for (const [k, n] of Object.entries(w.reach))
    t.reach[k] = (t.reach[k] ?? 0) + n;
};

const sweep = (rules: Rules, runs = 4000): Tally => {
  const t = tally();
  for (let seed = 1; seed <= runs; seed++)
    count(t, play(START, acts(seed, 14, ALL), rules).w);
  return t;
};
const kinds = (t: Tally): Fault[] => (Object.keys(t.faults) as Fault[]).sort();

/**
 * W2, the second half. Two worlds are given the same acts. In the second the base is also
 * changed where an edit that applies covers it, so the fork shows the same in both. After
 * every act the edits must be equal. A path that an act uncovered is set to the first world's
 * value, so the worlds stay comparable.
 */
const hiddenStates = (
  rules: Rules,
  runs = 4000,
): { differ: number; moved: number } => {
  let differ = 0;
  let moved = 0;
  for (let seed = 1; seed <= runs; seed++) {
    const rnd = random(seed * 7919);
    const pick = <X>(xs: readonly X[]): X => xs[Math.floor(rnd() * xs.length)];
    const one = world(START);
    const two = world(START);
    const covered = (w: World, p: Path): boolean =>
      w.edits.some(
        (e) => reaches(w.base, e.path) && (eq(p, e.path) || under(p, e.path)),
      );
    for (const act of acts(seed, 14, { commits: false })) {
      perform(one, act, rules);
      perform(two, act, rules);
      if (!sameList(one.edits, two.edits)) {
        differ++;
        break;
      }
      // what an act uncovered is shown again, and is the same in both from here
      for (const p of PATHS)
        if (!covered(two, p) && !same(at(one.base, p), at(two.base, p)))
          if (reaches(two.base, p))
            two.base = put(two.base, p, at(one.base, p));
      // and so is the order of the keys of a record that no edit hides
      for (const p of [[], ...PATHS]) {
        const like = at(one.base, p);
        const mine = at(two.base, p);
        if (!isRec(like) || !isRec(mine) || (p.length && covered(two, p)))
          continue;
        const keys = [
          ...Object.keys(like).filter((k) => Object.hasOwn(mine, k)),
          ...Object.keys(mine).filter((k) => !Object.hasOwn(like, k)),
        ];
        const set = (node: Rec, path: Path): Rec =>
          path.length
            ? { ...node, [path[0]]: set(node[path[0]] as Rec, path.slice(1)) }
            : Object.fromEntries(keys.map((k) => [k, mine[k]]));
        if (keys.some((k, i) => k !== Object.keys(mine)[i]))
          two.base = set(two.base, p);
      }
      // the second world's base moves where an edit hides it
      const p = pick(PATHS);
      if (rnd() < 0.5 && covered(two, p) && reaches(two.base, p)) {
        const showed = shows(two.base, two.edits, rules);
        const next = put(two.base, p, pick(VALUES));
        const then = shows(next, two.edits, rules);
        // the order of the base's keys shows through an edit, so it is not hidden
        if (same(then, showed) && order(then) === order(showed)) {
          if (next !== two.base) moved++;
          two.base = next;
        }
      }
    }
  }
  return { differ, moved };
};

/** W1: the same acts with reads added give the same values at the acts they share. */
const readsMatter = (rules: Rules, runs = 4000): number => {
  let differ = 0;
  for (let seed = 1; seed <= runs; seed++) {
    const rnd = random(seed * 104729);
    const plain = acts(seed, 14, { commits: true, rebases: true });
    const one = world(START);
    const two = world(START);
    for (const act of plain) {
      perform(one, act, rules);
      if (rnd() < 0.5) perform(two, { t: 'read' }, rules);
      perform(two, act, rules);
      if (
        !same(
          shows(one.base, one.edits, rules),
          shows(two.base, two.edits, rules),
        )
      ) {
        differ++;
        break;
      }
    }
  }
  return differ;
};

/**
 * W3, by what can be observed: after a commit that was sent or that returned, a copy with a
 * fresh fork is given the same acts. Every value, every difference and every commit sent must
 * be equal from there on.
 */
const freshAfterCommit = (
  rules: Rules,
  runs = 4000,
): { differ: number; compared: number } => {
  let differ = 0;
  let compared = 0;
  for (let seed = 1; seed <= runs; seed++) {
    const all = acts(seed, 16, ALL);
    const used = world(START);
    let fresh: World | undefined;
    for (const act of all) {
      const sentBefore = used.sent.length;
      const numberBefore = used.number;
      perform(used, act, rules);
      if (fresh) {
        perform(fresh, act, RULES);
        compared++;
        const a = shows(used.base, used.edits, rules);
        const b = shows(fresh.base, fresh.edits, RULES);
        const lastA = used.sent.at(-1) ?? [];
        const lastB = fresh.sent.at(-1) ?? [];
        if (
          !same(a, b) ||
          !same(used.base, fresh.base) ||
          used.sent.length - fresh.sent.length !== 0 ||
          lastA.length !== lastB.length ||
          lastA.some(
            (d, i) => !eq(d.path, lastB[i].path) || !same(d.to, lastB[i].to),
          )
        ) {
          differ++;
          break;
        }
        continue;
      }
      const o = act.t === 'commit' ? act.outcome : undefined;
      const tookIt =
        o !== undefined &&
        (used.sent.length > sentBefore ||
          (o.t === 'taken' && used.number === numberBefore));
      if (tookIt) {
        fresh = world(used.base);
        fresh.number = used.number;
        fresh.sent.push(...used.sent);
        // what a subscriber wrote as it was told is a write to the fresh fork too
        if (o.t === 'taken' && o.during)
          perform(fresh, { t: 'write', ...o.during }, RULES);
      }
    }
  }
  return { differ, compared };
};

/** W8: where the fork of today and the rules may differ, and where they must not. */
const againstToday = (
  runs = 6000,
  allowed?: 'met' | 'hidden' | 'record-over-record',
): {
  readonly differ: number;
  readonly compared: number;
  readonly conflicts: number;
  readonly example?: string;
} => {
  let differ = 0;
  let compared = 0;
  let conflicts = 0;
  let example: string | undefined;
  for (let seed = 1; seed <= runs; seed++) {
    const rnd = random(seed * 31337);
    const w = world(START);
    let today: Today = { anchor: START, mine: START };
    const done: string[] = [];
    for (const act of acts(seed, 12)) {
      if (rnd() < 0.4) today = todayRead(today, w.base);
      if (act.t === 'write')
        today = todayWrite(today, w.base, act.path, act.to);
      perform(w, act, RULES);
      if (act.t === 'discard') today = { anchor: w.base, mine: w.base };
      done.push(
        act.t === 'write' || act.t === 'base'
          ? `${act.t} ${act.path.join('.')}=${act.to === ABSENT ? 'absent' : JSON.stringify(act.to)}`
          : act.t,
      );
      const excluded = w.edits.some(
        (e) =>
          (allowed !== 'hidden' && !reaches(w.base, e.path)) ||
          (allowed !== 'met' && same(at(w.base, e.path), e.next)) ||
          (allowed !== 'record-over-record' &&
            isRec(e.next) &&
            isRec(at(w.base, e.path))),
      );
      if (excluded) break;
      compared++;
      if (
        act.t === 'base' &&
        w.edits.some((e) => eq(e.path, act.path) || under(act.path, e.path))
      )
        conflicts++;
      if (!same(shows(w.base, w.edits, RULES), todayShows(today, w.base))) {
        differ++;
        example ??= `${done.join('; ')} | rules ${JSON.stringify(shows(w.base, w.edits, RULES))} | today ${JSON.stringify(todayShows(today, w.base))}`;
        break;
      }
    }
  }
  return { differ, compared, conflicts, example };
};

// ── rule 8: a fork with a reconcile function of its own ─────────────────────

type Anchored = {
  readonly anchor: Rec;
  readonly mine: Rec;
  /** The base's count of changes as the anchor was taken. */
  readonly asOf: number;
};
type Reconcile = (ancestor: Rec, mine: Rec, theirs: Rec) => Rec;
const anchoredShows = (
  f: Anchored,
  base: Rec,
  changes: number,
  fn: Reconcile,
): Rec => (changes === f.asOf ? f.mine : fn(f.anchor, f.mine, base));
/** A write moves the anchor to the base as it is now. A read moves nothing. */
const anchoredWrite = (
  f: Anchored,
  base: Rec,
  changes: number,
  fn: Reconcile,
  path: Path,
  to: Slot,
): Anchored => ({
  anchor: base,
  mine: put(anchoredShows(f, base, changes, fn), path, to),
  asOf: changes,
});
/** A taken commit and a discard: the fork is the base again. */
const anchoredFresh = (base: Rec, changes: number): Anchored => ({
  anchor: base,
  mine: base,
  asOf: changes,
});

// ── rule 9: a flat stand-in for one path's register ─────────────────────────

type Sibling = {
  readonly origin: string;
  readonly stamp: number;
  readonly value: number;
};
/**
 * One write per origin, the one with the higher stamp; a write removes the siblings it cites.
 * The later stamp is shown.
 */
const registerWrite = (
  held: readonly Sibling[],
  write: Sibling,
  cites: readonly Sibling[],
): Sibling[] => {
  const kept = held.filter((s) => !cites.includes(s));
  return kept.some((s) => s.origin === write.origin && s.stamp > write.stamp)
    ? kept
    : [...kept.filter((s) => s.origin !== write.origin), write];
};
const registerShows = (held: readonly Sibling[]): number =>
  [...held].sort((a, b) => b.stamp - a.stamp)[0].value;

// ── the tests ───────────────────────────────────────────────────────────────

describe('the fork, an edit kept until its commit is taken (a pure model)', () => {
  const run = (
    acts_: readonly Act[],
    rules: Rules = RULES,
    base: Rec = START,
  ): { readonly w: World; readonly values: Rec[] } => play(base, acts_, rules);
  const W = (path: string, to: Slot): Act => ({
    t: 'write',
    path: path.split('.'),
    to,
  });
  const B = (path: string, to: Slot): Act => ({
    t: 'base',
    path: path.split('.'),
    to,
  });
  const READ: Act = { t: 'read' };
  const C = (outcome: Outcome = { t: 'taken' }): Act => ({
    t: 'commit',
    outcome,
  });

  describe('the rules hold', () => {
    it('over random histories no check speaks, and the histories reach what the rules are about', () => {
      const t = sweep(RULES, 20_000);
      expect(t.faults).toEqual({});
      for (const what of [
        'hidden',
        'met',
        'base-under-edit',
        'base-above-edit',
        'write-of-nothing',
        'written-to-the-base-value',
        'lost-the-fold',
        'taken-and-raised',
        'commit-of-nothing-shown',
        'opening-raised',
        'opening-took-and-raised',
        'set-back',
        'set-back-with-another-path',
        'set-back-refused',
        'aborted',
        'written-as-the-commit-is-told',
        'base-dropped-the-write',
        'base-took-a-part',
        'transaction-ended-well',
        'aborted-with-a-commit',
        'base-changed-in-a-transaction',
        'commit-not-taken-in-a-transaction',
        'synced-commit-went-back',
        'written-as-a-commit-of-nothing-is-told',
        'aborted-over-another-hand',
      ])
        expect(t.reach[what] ?? 0, what).toBeGreaterThan(100);
    });

    it('W1: reads added anywhere change no value', () => {
      expect(readsMatter(RULES)).toBe(0);
    });

    it('W2: a state of the base that an edit hides does not decide what a write leaves', () => {
      const out = hiddenStates(RULES);
      expect(out.differ).toBe(0);
      expect(out.moved).toBeGreaterThan(1000);
    });

    it('W3: after a commit that was taken the fork is a fresh fork, whatever follows', () => {
      const out = freshAfterCommit(RULES);
      expect(out.differ).toBe(0);
      expect(out.compared).toBeGreaterThan(5000);
    });
  });

  describe('each rule is needed', () => {
    const speaks = (rules: Rules, ...faults: Fault[]): void => {
      const found = kinds(sweep(rules));
      for (const f of faults) expect(found, rules.name).toContain(f);
    };

    it('an edit that ends when it is written back to where it started: the write is not read back', () => {
      speaks(BACK_TO_START, 'not-read-back');
    });

    it('an edit that ends when it is written to what the base shows: a hidden state of the base decides', () => {
      expect(kinds(sweep(BACK_TO_BASE))).toEqual([]);
      expect(hiddenStates(BACK_TO_BASE).differ).toBeGreaterThan(80);
    });

    it('convergent intent, an edit the base shows ends at a read: reads matter', () => {
      expect(readsMatter(CONVERGENT)).toBeGreaterThan(50);
    });

    it('an edit beneath a removed record shown alone: a record from nothing', () => {
      speaks(SHOWN_ALONE, 'from-nothing');
    });

    it('a write that keeps the edits under it, or sets one beside the edit above it: nested edits', () => {
      speaks(BELOW_KEPT, 'nested');
      speaks(ABOVE_BESIDE, 'nested');
    });

    it('taken by the number as the call began: an edit lost to a commit that sent nothing', () => {
      speaks(TAKEN_BY_CALL, 'edit-lost');
    });

    it('taken only when the call returned, or never: a fork that is not fresh after its commit was sent', () => {
      speaks(TAKEN_WHEN_RETURNED, 'not-fresh');
      expect(freshAfterCommit(TAKEN_WHEN_RETURNED).differ).toBeGreaterThan(20);
      speaks(NEVER_FRESH, 'not-fresh');
      expect(freshAfterCommit(NEVER_FRESH).differ).toBeGreaterThan(50);
    });

    it('a discard that drops only what shows: an edit comes back later', () => {
      speaks(DISCARD_KEEPS_UNSHOWN, 'not-fresh');
    });

    it('a touched edit that goes last: a key moves as the user types', () => {
      speaks(TOUCHED_GOES_LAST, 'reordered');
    });

    it('a taken commit whose edits go only when its call ends: what a subscriber wrote as it was told is lost', () => {
      speaks(DROPS_AT_RETURN, 'edit-lost');
    });

    it('a commit that does not look whether the base took the write: edits lost to a base that dropped it, and a part sent as the whole', () => {
      speaks(NO_CHECK, 'edit-lost', 'commit-not-shown');
    });

    it('keys shown in the order the edit was written: the order of keys is an edit, and a rebase moves a key', () => {
      speaks(WRITTEN_ORDER, 'not-in-base-order', 'rebase-moved');
    });

    it("an abort that tries every commit by its value: another hand's write is taken back", () => {
      speaks(UNDOES_EACH, 'abort-moved-the-base');
    });

    it('an abort that writes the old value to the fork: it leaves an edit', () => {
      speaks(ABORT_WRITES, 'abort-left-an-edit');
    });

    it('a rebase that keeps every edit, or drops every edit', () => {
      speaks(REBASE_KEEPS, 'held-unshown');
      speaks(REBASE_DROPS, 'rebase-moved');
    });

    it('a transaction that ends well and puts the edits back: it is not the same acts without it', () => {
      speaks(TXN_RESTORES, 'txn-changed');
    });

    it('a write taken as one edit, or key by key to a depth only: an edit holds a record where the fork showed one', () => {
      speaks(WHOLE_WRITES, 'not-key-by-key');
      speaks(SHALLOW_WRITES, 'not-key-by-key');
    });

    it('a write of what the fork shows that pins the value: an edit from nothing', () => {
      speaks(WRITES_PIN, 'edit-from-nothing');
    });

    it('a base change that ends the edit at its path: the base touched an edit', () => {
      speaks(BASE_ENDS, 'base-touched');
    });

    it('an edit that holds a record merged into the base record: the write is not read back', () => {
      speaks(MERGES_RECORDS, 'not-read-back', 'not-base-with-edits');
    });

    it('a write that also ends the other edits the base shows: an edit off its path is touched, and a hidden state of the base decides', () => {
      speaks(WRITE_SWEEPS_MET, 'edit-touched');
      expect(hiddenStates(WRITE_SWEEPS_MET).differ).toBeGreaterThan(100);
    });

    it('a fork that shows a copy: what no edit touches is not the base object', () => {
      speaks(COPIES, 'copied');
    });

    it('a commit that sends its edits: it is not the difference', () => {
      speaks(SENDS_EDITS, 'commit-not-shown');
    });
  });

  describe('pinned', () => {
    it('the base passes through the edit and back: the edit stays, where today a read in the gap drops it', () => {
      const history = [W('x', 1), B('x', 1), B('x', 0)];
      expect(run(history).values.map((v) => v['x'])).toEqual([1, 1, 1]);
      expect(
        run([W('x', 1), B('x', 1), READ, B('x', 0)]).values.at(-1),
      ).toEqual(run(history).values.at(-1));

      const today = (readInTheGap: boolean): Val => {
        let t = todayWrite({ anchor: START, mine: START }, START, ['x'], 1);
        const one = put(START, ['x'], 1);
        if (readInTheGap) t = todayRead(t, one);
        return todayShows(t, START)['x'];
      };
      expect(today(false)).toBe(1);
      expect(today(true)).toBe(0);
    });

    it('typed back: it is an edit, kept; the two other ways each break a check', () => {
      // the user types 1 over 0 and then 0 again; a peer writes 2 before or after the second
      const before = [W('x', 1), B('x', 2), W('x', 0)];
      const after = [W('x', 1), W('x', 0), B('x', 2)];
      expect(run(before).values.at(-1)).toEqual({ ...START, x: 0 });
      expect(run(after).values.at(-1)).toEqual({ ...START, x: 0 });

      // to what the base shows: the same acts, the two orders, two values
      expect(run(before, BACK_TO_BASE).values.at(-1)?.['x']).toBe(0);
      expect(run(after, BACK_TO_BASE).values.at(-1)?.['x']).toBe(2);

      // to where it started: the user writes 0 and the fork shows 2
      const start = run(before, BACK_TO_START);
      expect(start.values.at(-1)?.['x']).toBe(2);
      expect(start.w.faults).toContain('not-read-back');
    });

    it('an edit beneath a record the base removed is hidden, and shows again when the record is back', () => {
      const out = run([
        W('k.z', 1),
        B('k', ABSENT),
        B('k', { z: 5, w: 5 }),
        B('k', 7),
      ]);
      expect(out.values[1]).toEqual({ x: 0 });
      expect(out.values[2]).toEqual({ x: 0, k: { z: 1, w: 5 } });
      expect(out.values[3]).toEqual({ x: 0, k: 7 });
      expect(out.w.edits).toEqual([{ path: ['k', 'z'], next: 1, start: 0 }]);
      expect(out.w.faults).toEqual([]);

      // shown alone: a record with fields missing
      expect(run([W('k.z', 1), B('k', ABSENT)], SHOWN_ALONE).values[1]).toEqual(
        {
          x: 0,
          k: { z: 1 },
        },
      );

      // today: the record comes back as it was last read, so a read decides what `w` is
      const today = (readBetween: boolean): Rec => {
        let t = todayWrite(
          { anchor: START, mine: START },
          START,
          ['k', 'z'],
          1,
        );
        const moved = put(START, ['k', 'w'], 5);
        if (readBetween) t = todayRead(t, moved);
        return todayShows(t, put(moved, ['k'], ABSENT));
      };
      expect(at(today(false), ['k', 'w'])).toBe(0);
      expect(at(today(true), ['k', 'w'])).toBe(5);
    });

    it('a write over a record replaces the edits under it, and that place stays covered', () => {
      const out = run([
        W('k.z', 1),
        W('k', 5),
        B('k.z', 2),
        W('k', { z: 0, w: 0, m: { p: 0 } }),
        B('k.w', 9),
      ]);
      expect(out.w.edits.map((e) => e.path.join('.'))).toEqual(['k']);
      expect(out.values.at(-1)?.['k']).toEqual({ z: 0, w: 0, m: { p: 0 } });
      expect(out.w.faults).toEqual([]);
    });

    it('a write under an edit that set a whole record goes into that edit', () => {
      const out = run([
        B('k', ABSENT),
        W('k', { z: 1 }),
        W('k.z', 2),
        W('k.e', 1),
      ]);
      expect(out.w.edits).toEqual([
        { path: ['k'], next: { z: 2, e: 1 }, start: ABSENT },
      ]);
    });

    it('a commit that raised and was not taken: the edit stays, and a retry sends it (three ways a set back can go)', () => {
      // a clean set back
      const clean = run([W('x', 1), C({ t: 'raised' }), C()]);
      expect(clean.w.sent).toEqual([[{ path: ['x'], from: 0, to: 1 }]]);
      // the clock also wrote another path, which the set back kept
      const also = run([
        W('x', 1),
        C({ t: 'raised', also: { path: ['q'], to: 2 } }),
        C(),
      ]);
      expect(also.values[1]).toEqual({ ...START, x: 1, q: 2 });
      expect(also.w.sent).toEqual([[{ path: ['x'], from: 0, to: 1 }]]);
      // the set back was refused: not covered. The value is shown, and a retry sends nothing
      const refused = run([W('x', 1), C({ t: 'raised', refused: true }), C()]);
      expect(refused.w.base['x']).toBe(1);
      expect(refused.w.sent).toEqual([]);
      expect(refused.w.edits).toEqual([]);
    });

    it('the opening took up an older write and then raised: by the number as the call began the edit is lost', () => {
      const history = [W('x', 1), C({ t: 'opening', took: true }), C()];
      expect(run(history).w.sent).toEqual([[{ path: ['x'], from: 0, to: 1 }]]);
      const byCall = run(history, TAKEN_BY_CALL);
      expect(byCall.w.sent).toEqual([]);
      expect(byCall.w.faults).toContain('edit-lost');
    });

    it('a commit that lost its fold, and one that raised after it was taken: the fork is fresh', () => {
      const lost = run([W('x', 1), C({ t: 'taken', lost: true }), B('x', 2)]);
      expect(lost.values.map((v) => v['x'])).toEqual([1, 0, 2]);
      const raised = run([
        W('x', 1),
        C({ t: 'taken', raises: true }),
        B('x', 2),
      ]);
      expect(raised.values.map((v) => v['x'])).toEqual([1, 1, 2]);

      // taken only when the call returned: the fork sends the same edit again and again
      const thrice = [
        W('x', 1),
        C({ t: 'taken', lost: true, raises: true }),
        C({ t: 'taken', lost: true, raises: true }),
        C({ t: 'taken', lost: true }),
      ];
      expect(run(thrice).w.sent.length).toBe(1);
      expect(run(thrice, TAKEN_WHEN_RETURNED).w.sent.length).toBe(3);
    });

    it('a transaction that aborts puts the edits back; written as a value it would leave an edit nobody made', () => {
      const history: Act[] = [
        { t: 'txn', acts: [W('x', 1)], abort: true },
        B('x', 2),
      ];
      expect(run(history).w.edits).toEqual([]);
      expect(run(history).values.at(-1)?.['x']).toBe(2);
      const asWrite = run(history, ABORT_WRITES);
      expect(asWrite.values.at(-1)?.['x']).toBe(0);
      expect(asWrite.w.faults).toContain('abort-left-an-edit');
    });

    it('a commit inside a transaction that aborts: the draft is back', () => {
      const out = run([W('x', 1), { t: 'txn', acts: [C()], abort: true }]);
      expect(out.w.base['x']).toBe(0);
      expect(out.values.at(-1)?.['x']).toBe(1);
      expect(out.w.faults).toEqual([]);
    });

    it('a subscriber writes the fork as the commit is told: that edit is kept, on a fresh fork', () => {
      const told = C({ t: 'taken', during: { path: ['k', 'z'], to: 2 } });
      const out = run([W('x', 1), told]);
      expect(out.w.edits.map((e) => e.path.join('.'))).toEqual(['k.z']);
      expect(out.values.at(-1)).toEqual({
        x: 1,
        k: { z: 2, w: 0, m: { p: 0 } },
      });
      expect(run([W('x', 1), told], DROPS_AT_RETURN).w.edits).toEqual([]);
      // the same when the call then raises: the commit was taken
      const raised = run([
        W('x', 1),
        C({ t: 'taken', raises: true, during: { path: ['k', 'z'], to: 2 } }),
      ]);
      expect(raised.w.edits.map((e) => e.path.join('.'))).toEqual(['k.z']);
      expect(raised.w.faults).toEqual([]);
    });

    it('a base that dropped the write: the commit raises in its body and the edits stay', () => {
      const out = run([W('x', 1), C({ t: 'dropped' })]);
      expect(out.values.at(-1)?.['x']).toBe(1);
      expect(out.w.number).toBe(0);
      expect(run([W('x', 1), C({ t: 'dropped' })], NO_CHECK).w.edits).toEqual(
        [],
      );
    });

    it('a synced base that took a part: the scope goes back whole and nothing is sent', () => {
      const history = [
        W('x', ABSENT),
        W('q', 1),
        C({ t: 'dropped', part: true, synced: true }),
      ];
      const out = run(history);
      expect(out.w.base).toEqual(START);
      expect(out.w.sent).toEqual([]);
      expect(out.w.number).toBe(0);
      expect(out.w.edits.map((e) => e.path.join('.'))).toEqual(['x', 'q']);
      expect(out.w.faults).toEqual([]);
      // without the look: the part is stamped and sent, and the removal is lost with the edits
      const blind = run(history, NO_CHECK);
      expect(blind.w.sent).toEqual([[{ path: ['q'], from: ABSENT, to: 1 }]]);
      expect(blind.w.edits).toEqual([]);
      expect(blind.w.faults).toContain('commit-not-shown');
    });

    it('keys keep their order as the user types', () => {
      const history = [W('k.e', 1), W('q', 1), W('k.e', 2)];
      expect(Object.keys(run(history).values.at(-1) ?? {})).toEqual([
        'x',
        'k',
        'q',
      ]);
      expect(
        run([W('q', 1), W('r', 1), W('q', 2)]).w.edits.map((e) => e.path[0]),
      ).toEqual(['q', 'r']);
      expect(
        run([W('q', 1), W('r', 1), W('q', 2)], TOUCHED_GOES_LAST).w.edits.map(
          (e) => e.path[0],
        ),
      ).toEqual(['r', 'q']);
    });

    it('what the rules cost, pinned: a whole-record edit removes a key the base added; a commit ends a hidden edit; a rebase narrows a record', () => {
      // the fork made `k` a number and a record again; the base adds `k.e`; the commit removes it
      const whole = run([W('k', 5), W('k', { z: 1 }), B('k.e', 9), C()]);
      expect(whole.w.sent.at(-1)).toContainEqual({
        path: ['k', 'e'],
        from: 9,
        to: ABSENT,
      });
      // an edit hidden at the commit is gone when the record comes back
      const hidden = run([W('k.z', 1), B('k', ABSENT), C(), B('k', { z: 5 })]);
      expect(hidden.values.at(-1)?.['k']).toEqual({ z: 5 });
      // both made a record; after a rebase only the difference is held, and it hides with the record
      const narrowed = [B('k', ABSENT), W('k', { z: 1 }), B('k', { z: 0 })];
      expect(run([...narrowed, B('k', ABSENT)]).values.at(-1)?.['k']).toEqual({
        z: 1,
      });
      expect(
        run([...narrowed, { t: 'rebase' }, B('k', ABSENT)]).values.at(-1)?.[
          'k'
        ],
      ).toBeUndefined();
    });

    it("the order of keys is never an edit: the base's order where both hold a key, at a write and at a rebase", () => {
      const history: Act[] = [
        W('k.m', [1, 2]),
        W('k.m', { z: 0, w: 0, m: { p: 0 } }),
        W('k.m.p', {}),
        { t: 'rebase' },
      ];
      const out = run(history);
      expect(Object.keys(at(out.values[2], ['k', 'm']) as Rec)).toEqual([
        'p',
        'z',
        'w',
        'm',
      ]);
      expect(order(out.values[3])).toBe(order(out.values[2]));
      expect(out.w.edits.map((e) => e.path.join('.'))).toEqual([
        'k.m.p',
        'k.m.z',
        'k.m.w',
        'k.m.m',
      ]);
      expect(out.w.faults).toEqual([]);

      // a record written in another order over the same record changes nothing
      const met = run([W('k', { m: { p: 0 }, w: 0, z: 0 })]);
      expect(met.values[0]).toBe(START);
      expect(met.w.edits).toEqual([]);

      // a whole-record edit the base then meets in its own order, written under again
      const typed = run(
        [W('k', { b: 2, a: 1 }), B('k', { a: 1, b: 2 }), W('k.a', 3)],
        RULES,
        {},
      );
      expect(Object.keys(typed.values[1]['k'] as Rec)).toEqual(['a', 'b']);
      expect(Object.keys(typed.values[2]['k'] as Rec)).toEqual(['a', 'b']);
      expect(typed.w.faults).toEqual([]);
      const asWritten = run(
        [W('k', { b: 2, a: 1 }), B('k', { a: 1, b: 0 })],
        WRITTEN_ORDER,
        {},
      );
      expect(asWritten.w.faults).toContain('not-in-base-order');

      // nested, at a rebase
      const nested = run(
        [
          W('k', { m: { b: 2, a: 1 }, n: 4 }),
          B('k', { m: { a: 1, b: 2 }, n: 0 }),
          { t: 'rebase' },
        ],
        RULES,
        {},
      );
      expect(nested.w.edits.map((e) => e.path.join('.'))).toEqual(['k.n']);
      expect(nested.w.faults).toEqual([]);
    });

    it('a rebase leaves a key the base adds later visible: no edit grows to the record above it', () => {
      // a key that is a whole number stands first in a record, whatever the order of writing
      const index = run(
        [W('k.1', 2), { t: 'rebase' }, B('k.new', 3), C()],
        RULES,
        { k: { a: 1 } },
      );
      expect(index.w.sent).toEqual([
        [{ path: ['k', '1'], from: ABSENT, to: 2 }],
      ]);
      expect(index.w.base).toEqual({ k: { 1: 2, a: 1, new: 3 } });
      // the base meets one key of a record the fork wrote whole, then changes the other
      const met = run(
        [
          W('k', { b: 2, a: 1 }),
          B('k', { a: 1, b: 0 }),
          { t: 'rebase' },
          B('k.a', 9),
          C(),
        ],
        RULES,
        {},
      );
      expect(met.w.sent).toEqual([[{ path: ['k', 'b'], from: 0, to: 2 }]]);
      expect(met.w.base).toEqual({ k: { a: 9, b: 2 } });
      expect(met.w.faults).toEqual([]);
    });

    it('a write is taken key by key at any depth', () => {
      const history = [
        B('k.m', { z: 0, w: 0, m: { p: 0 } }),
        W('k.m', { z: 0, w: 0, m: { p: 1 } }),
      ];
      const paths = (rules: Rules): string[] =>
        run(history, rules).w.edits.map((e) => e.path.join('.'));
      expect(paths(RULES)).toEqual(['k.m.m.p']);
      expect(paths(SHALLOW_WRITES)).toEqual(['k.m.m']);
      expect(paths(WHOLE_WRITES)).toEqual(['k']);
    });

    it('an array is one value, compared by what it holds and in which order', () => {
      expect(run([W('x', [1]), W('x', [2])]).values.at(-1)).toEqual({
        ...START,
        x: [2],
      });
      expect(run([W('x', [1, 2]), W('x', [2, 1])]).values.at(-1)).toEqual({
        ...START,
        x: [2, 1],
      });
      expect(same([1], [2])).toBe(false);
      expect(same([1, 2], [2, 1])).toBe(false);
      const one: Edit = { path: ['x'], next: 1 };
      const other: Edit = { path: ['q'], next: 1 };
      expect(sameEdits([one], [{ path: ['x'], next: 2 }])).toBe(false);
      expect(sameList([one, other], [other, one])).toBe(false);
      expect(sameList([one, other], [one, other])).toBe(true);
    });

    it('a transaction that ends well changes nothing; one that aborts leaves what another hand wrote', () => {
      const well: Act[] = [
        { t: 'txn', acts: [W('x', 1)], abort: false },
        B('x', 2),
      ];
      expect(run(well).values.at(-1)?.['x']).toBe(1);
      expect(run(well, TXN_RESTORES).w.faults).toContain('txn-changed');

      const beside = run([
        W('x', 1),
        { t: 'txn', acts: [C(), B('k.z', 5)], abort: true },
      ]);
      expect(beside.w.base).toEqual({ x: 0, k: { z: 5, w: 0, m: { p: 0 } } });
      expect(beside.values.at(-1)?.['x']).toBe(1);

      // another hand wrote the committed path after the commit: its value stays
      const over = run([
        W('x', 1),
        { t: 'txn', acts: [C(), B('x', 7)], abort: true },
      ]);
      expect(over.w.base['x']).toBe(7);
      expect(over.values.at(-1)?.['x']).toBe(1);
      expect(over.w.faults).toEqual([]);
    });

    it('what a commit would send is the difference, not the edits (rule 7)', () => {
      const met = run([W('x', 1), B('x', 1)]);
      expect(ops(met.w.base, met.w.edits, RULES)).toEqual([]);
      expect(ops(met.w.base, met.w.edits, SENDS_EDITS).length).toBe(1);
      const hidden = run([W('k.z', 1), B('k', ABSENT)]);
      expect(ops(hidden.w.base, hidden.w.edits, RULES)).toEqual([]);
      const whole = run([W('k', 5), W('k', { z: 1 })]);
      expect(
        ops(whole.w.base, whole.w.edits, RULES).map((d) => d.path.join('.')),
      ).toEqual(['k.z', 'k.w', 'k.m']);
    });

    it('an abort undoes what the commits did to the base, latest first, and leaves a path another hand wrote since', () => {
      const AB = (...acts_: Act[]): Act => ({
        t: 'txn',
        acts: acts_,
        abort: true,
      });
      const X: Rec = { x: 0 };
      // two commits and nobody else: back to the start, nothing sent, the number as it was
      const double = run([AB(W('x', 1), C(), W('x', 2), C())], RULES, X);
      expect(double.w.base).toEqual(X);
      expect(double.w.sent).toEqual([]);
      expect(double.w.number).toBe(0);
      // another hand writes the first commit's value over the second's: it stays
      const other = [AB(W('x', 1), C(), W('x', 2), C(), B('x', 1))];
      expect(run(other, RULES, X).w.base).toEqual({ x: 1 });
      const each = run(other, UNDOES_EACH, X);
      expect(each.w.base).toEqual(X);
      expect(each.w.faults).toContain('abort-moved-the-base');
      // a commit that lost its fold changed nothing, so nothing is undone
      const lost = run(
        [W('x', 1), AB(C({ t: 'taken', lost: true }), B('x', 1))],
        RULES,
        X,
      );
      expect(lost.w.base).toEqual({ x: 1 });
      // a base that took a part: the part is undone, though nothing was sent
      const part = run(
        [W('x', ABSENT), W('own', 1), AB(C({ t: 'dropped', part: true }))],
        RULES,
        { x: 0, own: 0 },
      );
      expect(part.w.base).toEqual({ x: 0, own: 0 });
      expect(part.w.edits.map((e) => e.path.join('.'))).toEqual(['x', 'own']);
      expect(part.w.faults).toEqual([]);
    });

    it('a commit with nothing to send that tells of an older write: what a subscriber then writes is kept', () => {
      const told = C({ t: 'taken', during: { path: ['k', 'z'], to: 2 } });
      const history = [W('x', 1), B('x', 1), told];
      const out = run(history);
      expect(out.w.sent).toEqual([]);
      expect(out.w.edits.map((e) => e.path.join('.'))).toEqual(['k.z']);
      expect(out.w.faults).toEqual([]);
      const late = run(history, DROPS_AT_RETURN);
      expect(late.w.edits).toEqual([]);
      expect(late.w.faults).toContain('edit-lost');
    });

    it('a plain fork whose base took a part of the write keeps every edit', () => {
      const out = run([
        W('x', ABSENT),
        W('q', 1),
        C({ t: 'dropped', part: true }),
      ]);
      expect(out.w.base).toEqual({ ...START, q: 1 });
      expect(out.w.edits.map((e) => e.path.join('.'))).toEqual(['x', 'q']);
      expect(out.values.at(-1)).toEqual({ k: START['k'], q: 1 });
      expect(out.w.faults).toEqual([]);
    });

    it('a rebase: an edit the base shows and a hidden one are gone, and the rest start from the base', () => {
      const out = run([
        W('x', 1),
        W('k.z', 1),
        W('k.m.p', 1),
        B('x', 1),
        B('k.m', 3),
        { t: 'rebase' },
        B('x', 2),
        B('k.m', { p: 0 }),
      ]);
      expect(out.w.edits.map((e) => e.path.join('.'))).toEqual(['k.z']);
      expect(out.values.at(-1)).toEqual({
        x: 2,
        k: { z: 1, w: 0, m: { p: 0 } },
      });
    });
  });

  describe('W8: against the fork as it is today', () => {
    it('the same values with reads anywhere, where no edit is met, hidden, or a record over a record', () => {
      const out = againstToday();
      expect(out.example).toBeUndefined();
      expect(out.differ).toBe(0);
      expect(out.compared).toBeGreaterThan(10_000);
      expect(out.conflicts).toBeGreaterThan(300);
    });

    it('each of the three is a place where the two differ', () => {
      expect(againstToday(6000, 'met').differ).toBeGreaterThan(20);
      expect(againstToday(6000, 'hidden').differ).toBeGreaterThan(20);
      expect(againstToday(6000, 'record-over-record').differ).toBeGreaterThan(
        5,
      );
    });

    it('pinned: a record over a record is whole here, and key by key today', () => {
      // the fork replaces the record by a number and then by a record again; the base adds a key
      const history = [W('k', 5), W('k', { z: 1 }), B('k.e', 9)];
      expect(run(history).values.at(-1)?.['k']).toEqual({ z: 1 });
      let t = todayWrite({ anchor: START, mine: START }, START, ['k'], 5);
      t = todayWrite(t, START, ['k'], { z: 1 });
      expect(todayShows(t, put(START, ['k', 'e'], 9))['k']).toEqual({
        z: 1,
        e: 9,
      });
    });
  });

  describe('rule 8: a fork with a reconcile function of its own', () => {
    const fn: Reconcile = (a, m, t) => merge3(a, m, t) as Rec;

    it('shows its own value while the base has not changed, and the function of the anchor once it has', () => {
      const wrote = put(START, ['x'], 1);
      const f: Anchored = { anchor: START, mine: wrote, asOf: 0 };
      expect(anchoredShows(f, START, 0, fn)).toBe(wrote);
      const moved = put(START, ['k', 'z'], 2);
      expect(anchoredShows(f, moved, 1, fn)).toEqual({
        x: 1,
        k: { z: 2, w: 0, m: { p: 0 } },
      });
    });

    it('the base passes through the edit and back: nothing moves the anchor but a write', () => {
      const f: Anchored = {
        anchor: START,
        mine: put(START, ['x'], 1),
        asOf: 0,
      };
      // read or not at `x = 1`, the anchor is the base as it was at the write
      expect(anchoredShows(f, put(START, ['x'], 1), 1, fn)['x']).toBe(1);
      expect(anchoredShows(f, START, 2, fn)['x']).toBe(1);
    });

    it('"has not changed" is a count of base changes, not the base object: back at the same object the function is still asked', () => {
      const marking: Reconcile = (a, m, t) => ({
        ...(merge3(a, m, t) as Rec),
        asked: 1,
      });
      const f: Anchored = {
        anchor: START,
        mine: put(START, ['x'], 1),
        asOf: 0,
      };
      expect(anchoredShows(f, START, 0, marking)['asked']).toBeUndefined();
      expect(anchoredShows(f, START, 2, marking)['asked']).toBe(1);
    });

    it('the anchor moves at a write, a taken commit and a discard', () => {
      const f: Anchored = {
        anchor: START,
        mine: put(START, ['x'], 1),
        asOf: 0,
      };
      const moved = put(START, ['k', 'z'], 2);
      const wrote = anchoredWrite(f, moved, 1, fn, ['q'], 3);
      expect(wrote.anchor).toBe(moved);
      expect(wrote.mine).toEqual({
        x: 1,
        k: { z: 2, w: 0, m: { p: 0 } },
        q: 3,
      });
      // the base goes back to where it started: the fork's own `k.z` is not an edit, so it follows
      expect(anchoredShows(wrote, START, 2, fn)).toEqual({
        ...START,
        x: 1,
        q: 3,
      });
      const fresh = anchoredFresh(moved, 1);
      expect(anchoredShows(fresh, START, 2, fn)).toBe(START);
    });

    it('whole-value reset (`coarse`): any base change drops the staged value', () => {
      const coarse: Reconcile = (_a, _m, t) => t;
      const f: Anchored = {
        anchor: START,
        mine: put(START, ['x'], 1),
        asOf: 0,
      };
      expect(anchoredShows(f, START, 0, coarse)['x']).toBe(1);
      const moved = put(START, ['k', 'z'], 2);
      expect(anchoredShows(f, moved, 1, coarse)).toBe(moved);
    });
  });

  describe('rule 9: a later base write at the path of an edit', () => {
    const seen: Sibling = { origin: 'peer', stamp: 1, value: 0 };

    it('of another origin: both are held as siblings, and the fold decides', () => {
      const later: Sibling = { origin: 'peer2', stamp: 5, value: 7 };
      const base = registerWrite([seen], later, []);
      const commit: Sibling = { origin: 'me', stamp: 4, value: 1 };
      const held = registerWrite(base, commit, [seen]);
      expect(held.map((s) => s.origin).sort()).toEqual(['me', 'peer2']);
      // the commit lost its fold, and the fork is fresh all the same (rule 6)
      expect(registerShows(held)).toBe(7);
      const out = run([W('x', 1), C({ t: 'taken', lost: true })]);
      expect(out.w.edits).toEqual([]);
    });

    it('of the same peer the commit saw, written after it: only what the frontier saw is cited', () => {
      const later: Sibling = { origin: 'peer', stamp: 5, value: 7 };
      const base = registerWrite([seen], later, []);
      expect(base).toEqual([later]);
      const commit: Sibling = { origin: 'me', stamp: 4, value: 1 };
      const held = registerWrite(base, commit, [seen]);
      expect(held).toEqual([later, commit]);
      expect(registerShows(held)).toBe(7);
    });

    it('the fold decides, wherever the winner stands among the siblings', () => {
      const older: Sibling = { origin: 'peer2', stamp: 2, value: 7 };
      const commit: Sibling = { origin: 'me', stamp: 4, value: 1 };
      const held = registerWrite([seen, older], commit, [seen]);
      expect(held).toEqual([older, commit]);
      expect(registerShows(held)).toBe(1);
    });

    it('of the own origin: the commit replaces it, and no sibling is kept', () => {
      const later: Sibling = { origin: 'me', stamp: 3, value: 7 };
      const base = registerWrite([seen], later, [seen]);
      const commit: Sibling = { origin: 'me', stamp: 4, value: 1 };
      // the commit cites only what its frontier saw: `seen`, which is gone already
      const held = registerWrite(base, commit, [seen]);
      expect(held).toEqual([commit]);
      expect(registerShows(held)).toBe(1);
      // a sibling of another origin that the commit does not cite stays
      const beside: Sibling = { origin: 'peer2', stamp: 2, value: 5 };
      expect(registerWrite([later, beside], commit, [])).toEqual([
        beside,
        commit,
      ]);
      // an origin's stamps go up. A stamp that did not is not this rule's: the higher one stays
      const ahead: Sibling = { origin: 'me', stamp: 9, value: 7 };
      expect(registerWrite([ahead], commit, [])).toEqual([ahead]);
    });

    it('a commit of an edit the base already shows writes nothing, so nothing is replaced', () => {
      const out = run([W('x', 1), B('x', 1), C()]);
      expect(out.w.sent).toEqual([]);
      expect(out.w.number).toBe(0);
      expect(out.w.edits).toEqual([]);
    });
  });
});
