/**
 * MODEL: how concurrent writes of one array fold, when each write says for every field who put it there.
 * Independent of the store: it imports none of its code. The store is to be built from this file.
 *
 * WORDS
 *  - dot: one write, by origin, time and epoch. Ordered by epoch, then time, then origin.
 *  - stamp: the dot of the write that put a value where it stands. A stamp on a record or a row counts
 *    for everything in it that has none of its own. A row that a function for rows made of several
 *    writes has all their dots. One write can stand at two epochs, at places of its own. No stamp: it was there at the last change of shape.
 *  - place: `[row, ...keys]`, down through records. An array inside a row is one value, as is a scalar.
 *  - seen: per origin the latest stamp an author had met at this array and was shown, or was told of by
 *    a list they were shown, and when it went from it.
 *  - name (`base`): a hash of the array's content at its last change of shape.
 *  - answered: a stamp another side had met, while it shows something else in that place. It is out.
 *
 * WHAT TRAVELS: `Stamps`, beside the value of a `set`, and `seen` alone beside a delete, a clear or a
 * value that is no array. It names each origin once and refers to it by number. A register keeps it
 * with the sibling, a snapshot and a relay copy it.
 *
 * THE AUTHOR (`Replica.write`, `restamp`, `putNew`)
 *  A1. It compares what it writes with what it was shown, place by place. What differs gets its own dot,
 *      the rest keeps the stamp it was shown. A key that was removed leaves no stamp, only `seen`.
 *  A2. By position, a write that changes the length or moves a value starts a new shape: a new name, no
 *      stamps, and `seen` goes on. By identity there are no shapes; rows are paired by their key.
 *  A3. The first write of an array that came from above (a parent, a seed, the application) takes the
 *      name of the array as it came, without index writes that lie over it.
 *  A4. An array put where none was shown takes its own name. By identity its dot stands on the whole.
 *  A5. `seen` goes through deletes, clears and plain values, and leaves out what the stamps say already.
 *      It is told by the lists that are folded (F1), or by the one write that shows where no list does. A
 *      list that lost was taken in, and is cited, but what it holds was hidden: its author's next write
 *      answers none of it, so another list that has it keeps it.
 *      It has a bound that does not grow with those who ever wrote (`LIMITS`): the last `count` to go, and
 *      all that went in the last `span`, `most` at the most: a clock far ahead holds the span open. When a stamp went is the clock of the write that took it out of
 *      the array, and it goes along with the entry. Its own clock would be the wrong order: a row
 *      somebody edited long ago and removes now would be the first to be forgotten.
 *      Nothing says that more was met. A stamp that is left out reads as one the author had not met: it
 *      keeps or brings back what it stands in, and never takes an edit away that nobody had met.
 *  A6. An index write below the array puts its dot at its place in what the next author is shown. An
 *      epoch it has above the array's ends there: a stamp stands no higher than the write it is in.
 *      One that goes into an array within a row stands on the field that holds that array, or on the
 *      row, with the latest dot of those that wrote in it.
 *  A7. An override stamps only what it changed. The epoch in the dot makes it win those places.
 *  A8. A commit is folded in first and then written as by somebody who was shown all of it
 *      (`Replica.commit`). A fork keeps the array, its stamps and `seen` as they were when it first
 *      wrote the array. At the commit its array is compared with that start, which gives one side;
 *      the other is the array now shown; both go through the fold below. The result cites all that is
 *      live and has met what both had: by position with two shapes, or with no list on one side, only
 *      what the fork had.
 *      - The array now shown has met all that the start had, whatever was left out of `seen` since. What
 *        goes by that alone was hidden by now, and the result does not say that it was met.
 *      - Its epoch is the one the fork had met, or that of an own override since. Under a higher one
 *        the override stands, as beside any write: the fork's own array is sent, with what the fork had
 *        met and no more, and loses. It clears nothing beneath it: index writes there show over the
 *        override too, and nobody took them back.
 *      - A result equal to what is shown is not written.
 *      - With no array shown any more (deleted, a plain value, nothing) the fork's array is written
 *        whole. A commit that deletes the list, or puts a plain value there, takes all of it away.
 *  A9. A cut of the generation is one write of the whole document. No register, stamp or `seen` lives
 *      on: the array came from above (A3). A fork from before the cut is folded in without its stamps,
 *      by today's merge against the array it started from, and stamped by A1.
 *
 * THE FOLD (`foldArrays`, `join`), over the `set`s of arrays of the highest epoch, the winner first
 *  F1. By position only the arrays with the winner's name are folded, the others lose whole.
 *  F2. A place some sides lack stays out when every stamp in it that counts was met by one of them.
 *      With no such stamp: out if a side of the same name lacks it, else as the winner has it.
 *  F3. If it stays, those who lack it still answer what they had met in it.
 *  F4. Records are folded key by key. Elsewhere the highest stamp that is not answered shows, and with
 *      none the first side without a stamp. Where that is a record, the sides that have no record there
 *      are out, but answer in every field what they had met, as in F3.
 *      Before a place falls back to a value without a stamp, or to one that lacks it, it is asked again
 *      without those who lack what is around it: what stays has the edits of those who kept it.
 *  F5. By identity the order is the winner's, then the rows only others have.
 *  F6. Rows with one key pair in order when all sides have as many of them; else the side with the
 *      highest stamp among them shows all of them. Rows without a key share the key `undefined`.
 *  F7. With a function for rows (`item`), it is asked only for a row two sides changed: each has a stamp
 *      that counts and the other lacks. Its ancestor is
 *      the row in `prev`, mended down through records: where only one side changed a field, and where
 *      nobody did and only one still has it, as the other removed it. A row the lower side put in has no
 *      ancestor: it is folded field by field, and the function is not asked. The row has all the stamps it was
 *      made of, one for each origin, so who had met those has met it. It ranks as the latest of them.
 *      Who passes it on sends them all; who changes anything in it stamps the whole row as theirs.
 *      A field that is asked again by F4 goes in as the fold of fields has it.
 *  F8. Writes without stamps are merged in as before, against their `prev`, after the stamped ones. A
 *      list that only such a write holds has the name of what that replaced.
 *
 * THE RECEIVER (`faultOf`) reads the write alone, so a relay can do the same.
 *
 * CHOICES, each with the planted fault that is its other side: see `PLANTS`, run by the last test.
 *
 * PROMISES
 *  P1. A change no author who had met it wrote over is in the end, or lost its place to a later one,
 *      or its whole array lost: to a higher epoch, by position to another shape, or with the list.
 *  P2. What an author who had met it took back is not in the end, unless that author's array lost
 *      whole, or two authors each took back what the other kept: then one of the two shows. A row or
 *      a record that was removed stays for an edit its remover had not met, with all it had in it.
 *      The author of a commit had met what its fork had when it first wrote the array. `breaks` and
 *      `breaksAt` say the same in full, from who had met what alone.
 *  P3. Any order, duplicate, snapshot and collection gives one document. `settle` must not drop `seen`.
 *  P4. A write carries at most one stamp per place of the array, but on a row a function made one for each
 *      origin that wrote it since somebody last changed it with all of them met. And of what it met beside those no more
 *      than `count` and what went in the last `span`. P1 holds with any bound, but for what a thing that
 *      came back shows over. P2 holds while no more than that went between two writes made beside
 *      each other.
 *  P5. A commit that loses to an override its fork had not met leaves the list as it was shown, on its
 *      author and on everybody who takes it.
 *
 * COSTS A USER WOULD NOTICE
 *  - By position a change of length or a move beside an edit: the later array stays whole.
 *  - A reorder is lost when a later array from somebody who had not seen it wins.
 *  - A removed key leaves no stamp, so it does not keep a row that somebody else removes.
 *  - A parent replaced beside an edit of the list its author had not met: the edited list shows, also
 *    when the parent was the later write. As today: a deeper register lies over a higher one.
 *  - By identity, a list replaced whole beside an edit of the old one: the later array's rows, and of
 *    the other only those somebody had changed. Such a row goes again, with nobody removing it, when
 *    the key that was changed is removed and an array that never had the row comes in.
 *  - A commit after the list was deleted brings the whole list back, as a write beside the delete does,
 *    but as its fork had it: without the rows others had added meanwhile.
 *  - A delete of the list beside an edit it had not met: the later of the two wins, whole.
 *  - A row that comes back does so as those who kept it show it. An edit its remover made in it before
 *    is in no live array any more, so the value from before that edit shows.
 *  - By position a list replaced by one of the same length, with no value moved, is no new shape: an
 *    edit beside it lands in the row that is now in that place.
 *  - A commit that removes a row takes with it an edit its fork had not met, when that edit had already
 *    lost its place to a later one the fork had met.
 *  - An index write names a slot, not a row: beside a row removed or put in before it, it lands on
 *    another row, or on none. It shows over an array's edit of the same place, also a later one or an
 *    override. As today, and only for a store told to send index writes.
 *  - A commit that lost to an override is not shown. Should that override be taken away, an older index
 *    write of the author lies over what the fork had put in that cell.
 *  - A commit over a colleague's change of order or of length has the cost of a later write beside it.
 *  - Somebody who comes back from being away and had not met a removal brings the row back, when more
 *    than `count` origins had their last stamp go since, and the row had a stamp. When the row or
 *    a value in it was written later than an edit nobody else had met there, it shows over that edit.
 *  - Two people who put in a row with one key: a row function is not asked, so nothing is added up.
 *  - A row function counts too low where one side wrote the list again after it had counted, also in
 *    another row, and in a row it has merged before an edit can go the same way. So too where somebody
 *    passed the row on and another had met only one of those it is made of. In the second case it can also
 *    give back a field that was removed, or the value from before an edit. As before the stamps.
 *    So can a count in a row that one held transaction takes out and puts in again, of either side.
 *  - An edit that had already lost its place to a later one is kept by nobody who writes the list with
 *    both met, also when another live list still has it. When somebody who had met only the later one
 *    removes that, the first does not come back.
 *  - By position, what holds the list put anew with a changed list of the same length in it gives that list
 *    its own name: of an edit beside it and that, one list shows whole. Before the stamps they were merged.
 *  - By position a write that gives one row the value another changed row had is read as a move, so
 *    counting up every row of `[0, 1, 2]` is one. As before the stamps.
 *  - A list that lost to an override stays lost when the one who made the override then replaces the
 *    parent: the clear that goes with it has the epoch of the override.
 *  - Two people's index writes inside one array within a row stand as one: a third who had met only the
 *    later one and removes the field takes the earlier one away.
 *  - Size: a stamp for every place edited by a write of its own since the list got its name. 200 cells
 *    edited one by one are about 7 KB beside a list of 3 KB, and origins are as long as they are made.
 *  - A client that says it met what it never saw takes those edits away. No receiver can tell.
 *  - `seen` says "up to" for an origin. Who holds a later write of it and lacks an earlier one takes that
 *    away: a restart with the numbers of the outbox but not the document, or an index write whose
 *    earlier sibling never came. As before the stamps, or a hole in what was received. So does who was
 *    shown a later write of it while the earlier one was hidden, most often the one who made both.
 *  - What somebody took away can come back when a list that was hidden from them has an edit in it: an
 *    override or a delete lay over that list, or by position another shape. It is an edit its remover was
 *    not shown.
 *  - Two lists that each show an edit of one place, where the author of each had met the other's: an edit
 *    was taken back or lay under a later one, and stands in one list still. Neither counts, so what the
 *    first of the two has there shows, or nothing.
 *  - A store with two syncs that lead to the same people passes on by one what came in by the other, as a
 *    write of its own: an edit so goes out twice, and who took it away between the two gets it back.
 *  - A list prepared earlier and handed to a scope is compared with the one it was made over (`prev`),
 *    by values. Without `prev` that is told by the live writes its author had not met, so an edit that
 *    is only within one of those reads as taken back. By position two people who removed the same row,
 *    and an edit beside it: the later list stays whole.
 *  - Two edits of two rows with one key, beside one that changes how many there are: one side shows.
 *
 * OPEN: the commit of a fork that replaced what holds the list clears its author's own list beneath,
 * also one the fork had not met, since a register keeps one write per origin. As today.
 *
 * NON-COVERAGE: other merge functions for the whole array and `preserve`; index writes below an array by
 * identity whose parent is replaced; an identity that a fold of fields can change; a clock that goes
 * back; values JSON cannot carry; speed; the store's queue and undo.
 */

// ---------------------------------------------------------------- values

type Key = string | number;
type Rec = Record<string, unknown>;
export const ABSENT: unique symbol = Symbol('absent');

export const isRec = (v: unknown): v is Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const has = (v: unknown, k: Key): boolean =>
  typeof v === 'object' && v !== null && Object.hasOwn(v, k);
export const get = (v: unknown, k: Key): unknown =>
  has(v, k) ? (v as Rec)[k] : ABSENT;

export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((x, i) => same(x, b[i]))
    );
  if (!isRec(a) || !isRec(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && same(a[k], b[k]))
  );
}

/** The JSON text of a value with its keys in order of their code units: what two authors both get. */
export const text = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map((x) => text(x ?? null)).join()}]`;
  if (!isRec(v)) return JSON.stringify(v);
  const keys = Object.keys(v).filter((k) => v[k] !== undefined);
  return `{${keys
    .sort()
    .map((k) => `${JSON.stringify(k)}:${text(v[k])}`)
    .join()}}`;
};

/** The name of an array's content: two 32 bit FNV-1a hashes of its text, in base 36. */
export const nameOf = (v: unknown): string => {
  const s = text(v);
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    a = Math.imul(a ^ s.charCodeAt(i), 0x01000193);
    b = Math.imul(b ^ s.charCodeAt(i), 0x5bd1e995);
    b ^= b >>> 13;
  }
  return `${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`;
};

// ---------------------------------------------------------------- today's merges, for what has no stamps

export type Merge = (anc: unknown, mine: unknown, theirs: unknown) => unknown;

const mergeSlot = (a: unknown, m: unknown, t: unknown): unknown => {
  if (same(m, t) || same(m, a)) return t;
  if (!isRec(a) || !isRec(m) || !isRec(t)) return m;
  const out: Rec = {};
  for (const k of new Set([...Object.keys(m), ...Object.keys(t)])) {
    const v = mergeSlot(get(a, k), get(m, k), get(t, k));
    if (v !== ABSENT) out[k] = v;
  }
  return out;
};
export const mergeThree: Merge = mergeSlot;

/** Some slot took the value of another slot that changed as well. */
const moved = (was: readonly unknown[], next: readonly unknown[]): boolean =>
  next.some(
    (v, i) =>
      !(i < was.length && same(v, was[i])) &&
      was.some(
        (w, j) =>
          j !== i && same(v, w) && (j >= next.length || !same(next[j], w)),
      ),
  );

export const todayByPosition: Merge = (a, m, t) => {
  if (!Array.isArray(a) || !Array.isArray(m) || !Array.isArray(t)) return m;
  if (a.length !== m.length || a.length !== t.length) return m;
  if (moved(a, m) || moved(a, t)) return m;
  return m.map((v, i) => mergeSlot(a[i], v, t[i]));
};

export type Identity = (row: unknown) => unknown;

/** Which free entry of `anc` each entry of `side` is: an equal one first, then in order. */
const pair = (anc: readonly unknown[], side: readonly unknown[]): number[] => {
  const free = new Set(anc.keys());
  const out = side.map((v) => {
    const at = [...free].find((i) => same(anc[i], v)) ?? -1;
    free.delete(at);
    return at;
  });
  const rest = [...free];
  return out.map((at) => (at >= 0 ? at : (rest.shift() ?? -1)));
};

const placesOf = (rows: readonly unknown[], id: Identity) => {
  const out = new Map<unknown, number[]>();
  rows.forEach((row, i) => {
    const key = id(row);
    const at = out.get(key);
    if (at) at.push(i);
    else out.set(key, [i]);
  });
  return out;
};

export const todayByIdentity =
  (id: Identity, item: Merge = mergeThree): Merge =>
  (a, m, t) => {
    if (!Array.isArray(m) || !Array.isArray(t)) return m;
    const anc: readonly unknown[] = Array.isArray(a) ? a : [];
    const [ga, gm, gt] = [anc, m, t].map((rows) => placesOf(rows, id));
    const mineIs = new Map<number, number>();
    const theirsIs = new Map<number, number>();
    const added = new Map<number, number>();
    for (const key of new Set([...ga.keys(), ...gm.keys(), ...gt.keys()])) {
      const [ai, mi, ti] = [ga, gm, gt].map((g) => g.get(key) ?? []);
      const of = (side: readonly unknown[], at: number[]) =>
        pair(
          ai.map((i) => anc[i]),
          at.map((i) => side[i]),
        ).map((p) => (p < 0 ? -1 : ai[p]));
      of(m, mi).forEach((p, k) => mineIs.set(mi[k], p));
      of(t, ti).forEach((p, k) => theirsIs.set(ti[k], p));
      const freeM = mi.filter((i) => mineIs.get(i) === -1);
      const freeT = ti.filter((i) => theirsIs.get(i) === -1);
      pair(
        freeT.map((i) => t[i]),
        freeM.map((i) => m[i]),
      ).forEach((p, k) => {
        if (p >= 0) added.set(freeM[k], freeT[p]);
      });
    }
    const theirsAt = new Map([...theirsIs].map(([i, p]) => [p, i]));
    const mineHas = new Set(mineIs.values());
    const out: unknown[] = [];
    m.forEach((row, i) => {
      const p = mineIs.get(i) as number;
      const other = p < 0 ? added.get(i) : theirsAt.get(p);
      if (other !== undefined)
        out.push(
          p < 0 || same(row, t[other]) ? row : item(anc[p], row, t[other]),
        );
      else if (p < 0 || !same(row, anc[p])) out.push(row);
    });
    const taken = new Set(added.values());
    t.forEach((row, i) => {
      const p = theirsIs.get(i) as number;
      if (taken.has(i) || (p >= 0 && mineHas.has(p))) return;
      if (p < 0 || !same(row, anc[p])) out.push(row);
    });
    return out;
  };

// ---------------------------------------------------------------- stamps

/** One write: who, when, and the epoch it was made at. */
export type Dot = {
  readonly o: string;
  readonly t: number;
  readonly e: number;
  /** Of a value made of several writes: their dots, the last of each origin. */
  readonly of?: readonly Dot[];
};

/**
 * What a write carries beside its value. `places[0]` are the places this very write set,
 * `places[i]` those of `dots[i - 1]`. A place is `[row, ...keys]`, or `[]` for the whole array.
 * An origin is named once, in `origins`, and by its number there everywhere else.
 */
export type Stamps = {
  /** The name of the content the array had at its last change of shape. Only beside an array. */
  readonly base?: string;
  readonly origins?: readonly string[];
  /** `[origin, time]`, with the epoch behind it when that is not 0. */
  readonly dots?: readonly (readonly [number, number, number?])[];
  readonly places?: readonly (readonly (readonly Key[])[])[];
  /**
   * `[origin, time, lived]`: the latest stamp met of that origin, where no stamp above says as much,
   * the last to go first. `lived` is how long it stood, left out when this write took it away.
   */
  readonly seen?: readonly (readonly [number, number, number?])[];
};

/** The bound of `seen`: the last `count` to go, and all that went in the last `span` of the clock. */
export const LIMITS = { count: 64, span: 60_000, most: 256 };
/** The clock on the wall at a time: several writes can fall into one tick of it. */
const wall = (t: number): number => Math.floor(t / 3);

/** Stamps by place: `s` counts for everything beneath it that has none of its own. */
export type Node = { s?: Dot | undefined; k?: Map<string, Node> };
/** `went`: when the stamp of that very time went, by the clock on the wall. Unknown: it has not yet. */
export class Seen extends Map<string, number> {
  readonly went = new Map<
    string,
    { readonly t: number; readonly at: number }
  >();
}
const copyOf = (seen: Seen): Seen => meetAll(new Seen(), seen);
export type Marks = {
  base: string;
  all?: Dot | undefined;
  rows: Node[];
  seen: Seen;
};
export type Shown = {
  readonly value: readonly unknown[];
  readonly marks: Marks;
};

/**
 * Stands where a value is the work of several writes, until somebody changes something in it. It ranks
 * as the latest of them. Of one origin the last is enough: who has met that has met the others.
 */
const mixedOf = (dots: readonly Dot[]): Dot => {
  const last = new Map<string, Dot>();
  for (const d of dots.flatMap((x) => x.of ?? [x])) {
    const was = last.get(d.o);
    if (!was || d.t > was.t || (d.t === was.t && d.e > was.e)) last.set(d.o, d);
  }
  const of = [...last.values()];
  if (of.length === 1) return of[0];
  return {
    ...(highest(of) as Dot),
    of: flawed('a mixed row forgets what it is made of') ? [] : of,
  };
};
const isMixed = (d: Dot): boolean => d.of !== undefined;

export const flaws = new Set<string>();
const flawed = (name: string): boolean => flaws.size > 0 && flaws.has(name);

const later = (a: Dot, b: Dot): number =>
  (flawed('stamps without epoch') ? 0 : a.e - b.e) ||
  a.t - b.t ||
  (a.o < b.o ? -1 : a.o > b.o ? 1 : 0);
const highest = (dots: Iterable<Dot>): Dot | undefined => {
  let top: Dot | undefined;
  for (const d of dots)
    if (
      !top ||
      (flawed('lowest stamp wins') ? later(d, top) < 0 : later(d, top) > 0)
    )
      top = d;
  return top;
};
const idOf = (d: Dot): string =>
  d.of ? `(${d.of.map(idOf).sort().join()})` : `${d.t}@${d.o}`;
const isSeen = (seen: Seen, d: Dot): boolean =>
  d.of?.length
    ? d.of.every((x) => isSeen(seen, x))
    : (seen.get(d.o) ?? -1) >= d.t;
const meet = (seen: Map<string, number>, o: string, t: number): void => {
  if (t > (seen.get(o) ?? -1)) seen.set(o, t);
};
const meetAll = (into: Seen, from: Seen): Seen => {
  for (const [o, t] of from) meet(into, o, t);
  for (const [o, x] of from.went) {
    const was = into.went.get(o);
    if (!was || x.t > was.t || (x.t === was.t && x.at > was.at))
      into.went.set(o, x);
  }
  return into;
};

/** Every stamp at a place and beneath it. */
const stampsIn = (
  node: Node | undefined,
  over: Dot | undefined,
  out = new Map<string, Dot>(),
): Map<string, Dot> => {
  const s = node?.s ?? over;
  // one write can stand at two epochs, at places of its own: over both the higher one speaks
  if (s && s.e >= (out.get(idOf(s))?.e ?? 0)) out.set(idOf(s), s);
  if (node?.k) for (const child of node.k.values()) stampsIn(child, s, out);
  return out;
};

/** Every stamp that stands in an array. */
const standing = (marks: Marks): Map<string, Dot> => {
  const out = new Map<string, Dot>();
  for (const node of marks.rows) stampsIn(node, marks.all, out);
  return out;
};

const placeNode = (rows: Node[], place: readonly Key[]): Node => {
  let node = (rows[place[0] as number] ??= {});
  for (const key of place.slice(1)) {
    node.k ??= new Map();
    let child = node.k.get(String(key));
    if (!child) node.k.set(String(key), (child = {}));
    node = child;
  }
  return node;
};

const seenIn = (st: Stamps, own: Dot): Seen => {
  const seen = new Seen();
  for (const [i, t, lived] of st.seen ?? []) {
    const o = st.origins?.[i] ?? '';
    seen.set(o, t);
    const at = lived === undefined ? wall(own.t) : wall(t) + lived;
    seen.went.set(o, { t, at });
  }
  return seen;
};

/** What of `gone` is sent, out of all that was met. */
const lastGone = (
  gone: readonly (readonly [string, number])[],
  met: Seen,
): (readonly [string, number, number?])[] => {
  const wentAt = (o: string, t: number): number => {
    const x = met.went.get(o);
    return x?.t === t ? x.at : Infinity;
  };
  const clocks = [...met].flatMap(([o, t]) => [wall(t), wentAt(o, t)]);
  const now = Math.max(0, ...clocks.filter(Number.isFinite));
  const order = gone
    .map(([o, t]) => ({ o, t, at: wentAt(o, t) }))
    .sort(
      (a, b) =>
        (flawed('the oldest stamp is forgotten first') || a.at === b.at
          ? 0
          : b.at - a.at) ||
        b.t - a.t ||
        (a.o < b.o ? -1 : 1),
    );
  return order
    .filter(
      ({ at }, i) =>
        i < LIMITS.count ||
        (at >= now - LIMITS.span &&
          i < LIMITS.most &&
          !flawed('what went a moment ago is forgotten')),
    )
    .map(({ o, t, at }) =>
      Number.isFinite(at) ? ([o, t, at - wall(t)] as const) : ([o, t] as const),
    );
};

/** The marks of a write as sent; `own` is that write's dot. */
export function readStamps(st: Stamps, own: Dot, length: number): Marks {
  const nameAt = (i: number): string => st.origins?.[i] ?? '';
  const marks: Marks = {
    base: st.base ?? '',
    rows: Array.from({ length }, () => ({})),
    seen: seenIn(st, own),
  };
  (st.places ?? []).forEach((places, i) => {
    const row = st.dots?.[i - 1];
    const dot = row ? { o: nameAt(row[0]), t: row[1], e: row[2] ?? 0 } : own;
    for (const place of places) {
      // a place in the lists of several writes is the work of all of them
      const with_ = (was: Dot | undefined): Dot =>
        was ? mixedOf([was, dot]) : dot;
      if (place.length) {
        const node = placeNode(marks.rows, place);
        node.s = with_(node.s);
      } else marks.all = with_(marks.all);
      meet(marks.seen, dot.o, dot.t);
    }
  });
  return marks;
}

/** The numbers of origins, each name given one when it is first asked for. */
const originTable = () => {
  const at = new Map<string, number>();
  return {
    names: at,
    of: (o: string): number => {
      if (!at.has(o)) at.set(o, at.size);
      return at.get(o) as number;
    },
  };
};

/** What goes beside a delete, a clear or a value that is no array. */
const seenAlone = (seen: Seen): { st?: Stamps } => {
  if (!seen.size || flawed('a delete or a clear forgets what was met'))
    return {};
  const sent = lastGone([...seen], seen);
  return {
    st: {
      origins: sent.map(([o]) => o),
      seen: sent.map(([, ...rest], i) => [i, ...rest] as const),
    },
  };
};

export function writeStamps(marks: Marks, own: Dot): Stamps {
  const table = new Map<string, { dot: Dot; places: Key[][] }>();
  // the epoch of an override at an index ends where an array of a lower one takes its value in
  const epochOf = ({ e }: Dot): number =>
    flawed('a stamp stands higher than its array') ? e : Math.min(e, own.e);
  const nameIn = (d: Dot): string =>
    flawed('one write stands at one epoch')
      ? idOf(d)
      : `${epochOf(d)} ${idOf(d)}`;
  table.set(nameIn(own), { dot: own, places: [] });
  /** What stands for a dot. A row its author had a part in is theirs. */
  const sent = (dot: Dot): readonly Dot[] =>
    !dot.of
      ? [dot]
      : !dot.of.length ||
          dot.of.some((d) => d.o === own.o && d.t === own.t) ||
          flawed('who passes a mixed row on claims it')
        ? [own]
        : dot.of;
  const put = (dot: Dot, place: Key[]): void => {
    for (const d of sent(dot)) {
      const at = table.get(nameIn(d));
      if (at) at.places.push(place);
      else table.set(nameIn(d), { dot: d, places: [place] });
    }
  };
  const sentAs = (dot: Dot): string => sent(dot).map(nameIn).sort().join();
  const walk = (node: Node, place: Key[], over: Dot | undefined): void => {
    if (node.s && !(over && sentAs(node.s) === sentAs(over)))
      put(node.s, place);
    for (const [k, child] of node.k ?? [])
      walk(child, [...place, k], node.s ?? over);
  };
  if (marks.all) put(marks.all, []);
  marks.rows.forEach((node, i) => walk(node, [i], marks.all));
  const entries = [...table.values()];
  const told = new Seen();
  for (const { dot, places } of entries)
    if (places.length) meet(told, dot.o, dot.t);
  const seen = [...marks.seen].filter(
    ([o, t]) => t > (told.get(o) ?? -1) && !(o === own.o && t === own.t),
  );
  const origins = originTable();
  const dots = entries.slice(1).map(({ dot }) => {
    const { o, t } = dot;
    const at = epochOf(dot);
    return at
      ? ([origins.of(o), t, at] as const)
      : ([origins.of(o), t] as const);
  });
  const met = flawed('seen is not sent')
    ? []
    : lastGone(seen, marks.seen).map(
        ([o, ...rest]) => [origins.of(o), ...rest] as const,
      );
  return {
    base: marks.base,
    ...(origins.names.size ? { origins: [...origins.names.keys()] } : {}),
    ...(dots.length ? { dots } : {}),
    ...(told.size ? { places: entries.map((x) => x.places) } : {}),
    ...(met.length ? { seen: met } : {}),
  };
}

// ---------------------------------------------------------------- the fold of one array

type Side = {
  readonly v: unknown;
  readonly n: Node | undefined;
  readonly over: Dot | undefined;
  readonly seen: Seen;
  readonly base: string;
  readonly prev?: unknown;
  readonly stands?: boolean | undefined;
};
type Joined = { v: unknown; n: Node } | typeof ABSENT;

const inForce = (s: Side): Dot | undefined => s.n?.s ?? s.over;

const NOTHING = new Seen();

/**
 * Per present side its stamps that still count: no other side had met one and shows something else.
 * `gone` is what the sides had met that lack the place, or one around it.
 */
const counting = (sides: readonly Side[], gone: Seen = NOTHING): Dot[][] => {
  const all = sides.map((s) => stampsIn(s.n, s.over));
  return all.map((mine, i) =>
    [...mine.values()].filter(
      (d) =>
        flawed('highest stamp only') ||
        (!isSeen(gone, d) &&
          !sides.some(
            (u, j) => j !== i && isSeen(u.seen, d) && !all[j].has(idOf(d)),
          )),
    ),
  );
};

const goneWith = (gone: Seen, lacking: readonly Side[]): Seen =>
  lacking.length && !flawed('who lacks a place has no say in it')
    ? lacking.reduce((m, s) => meetAll(m, s.seen), copyOf(gone))
    : gone;

/** Whether a thing some sides lack stays out. `first` tells whether the first side lacks it. */
const isOut = (
  lacking: readonly Side[],
  holding: readonly Side[],
  counts: readonly Dot[][],
  first: boolean,
): boolean => {
  const open = counts.flat();
  if (flawed('absence always wins')) return true;
  if (flawed('absence never wins')) return false;
  if (open.length)
    return flawed('one side must have met all')
      ? lacking.some((a) => open.every((d) => isSeen(a.seen, d)))
      : open.every((d) => lacking.some((a) => isSeen(a.seen, d)));
  return first || lacking.some((a) => holding.some((h) => h.base === a.base));
};

/**
 * The side that shows: the highest stamp that counts, else what a commit found there, else the first
 * side that has none.
 */
const pick = (sides: readonly Side[], counts: readonly Dot[][]): number => {
  let at = -1;
  let top: Dot | undefined;
  counts.forEach((dots, i) => {
    const d = highest(dots);
    if (d && (!top || highest([top, d]) === d)) [at, top] = [i, d];
  });
  if (at >= 0) return at;
  const now = sides.findIndex((s) => s.stands);
  if (now >= 0 && !flawed('a commit puts back what nobody changed')) return now;
  const plain = sides.findIndex((s) => !stampsIn(s.n, s.over).size);
  return Math.max(plain, 0);
};

/** One place of the array over all sides, the winner's first. */
function join(sides: readonly Side[], around: Seen = NOTHING): Joined {
  const holding = sides.filter((s) => s.v !== ABSENT);
  if (!holding.length) return ABSENT;
  const lacking = sides.filter((s) => s.v === ABSENT);
  let above = around;
  let counts = counting(holding, above);
  // what stays although somebody removed it stays as those who kept it have it, with their edits
  if (
    above.size &&
    counts.every((dots) => !dots.length) &&
    !flawed('what stays shows a start value over an edit')
  ) {
    above = NOTHING;
    counts = counting(holding);
  }
  if (lacking.length && isOut(lacking, holding, counts, sides[0].v === ABSENT))
    return ABSENT;
  let gone =
    above.size &&
    flawed('who lacks a field has no say in it when the row stays')
      ? above
      : goneWith(above, lacking);
  if (lacking.length) counts = counting(holding, gone);
  let among = holding;
  if (!holding.every((s) => isRec(s.v)) || flawed('one stamp per row')) {
    const won = holding[pick(holding, counts)];
    if (!isRec(won.v) || flawed('one stamp per row')) {
      const s = inForce(won);
      return { v: won.v, n: { ...won.n, ...(s ? { s } : {}) } };
    }
    among = holding.filter((s) => isRec(s.v));
    // a side with something else here lacks every field of the record, and has its say in them
    if (!flawed('who has no record there has no say in its fields'))
      gone = goneWith(
        gone,
        holding.filter((s) => !isRec(s.v)),
      );
    counts = counting(among, gone);
  }
  const s =
    highest(
      among.flatMap((x, i) => {
        const f = inForce(x);
        return f && counts[i].some((d) => idOf(d) === idOf(f)) ? [f] : [];
      }),
    ) ?? highest(among.flatMap((x) => inForce(x) ?? []));
  const v: Rec = {};
  const node: Node = s ? { s } : {};
  for (const key of new Set(among.flatMap((x) => Object.keys(x.v as Rec)))) {
    const at = join(
      among.map((x) => ({
        ...x,
        v: get(x.v, key),
        n: x.n?.k?.get(key),
        over: inForce(x),
      })),
      gone,
    );
    if (at === ABSENT) continue;
    v[key] = at.v;
    if (at.n.s || at.n.k) (node.k ??= new Map()).set(key, at.n);
  }
  return { v, n: node };
}

export type Policy =
  | { readonly by: 'position' }
  | { readonly by: 'identity'; readonly id: Identity; readonly item?: Merge };

export const POSITION: Policy = { by: 'position' };

export type Sib = {
  readonly kind: 'set' | 'delete' | 'clear';
  readonly o: string;
  readonly t: number;
  readonly e: number;
  readonly value?: unknown;
  readonly prev?: unknown;
  readonly st?: Stamps;
};
type ArraySide = Shown & {
  readonly prev?: unknown;
  /** The list a commit is folded with: where no stamp counts the fork changed nothing, so this stays. */
  readonly stands?: boolean;
};

/** By position: those of the winner's shape. The others lose whole. */
const alikeOf = (sides: readonly ArraySide[]): readonly ArraySide[] =>
  sides.filter(
    (s) =>
      (s.marks.base === sides[0].marks.base ||
        flawed('shape is not looked at')) &&
      s.value.length === sides[0].value.length,
  );

const joinByPosition = (sides: readonly ArraySide[]): Shown => {
  const [top] = sides;
  const alike = alikeOf(sides);
  const rows = top.value.map((_, i) =>
    join(
      alike.map((s) => ({
        v: s.value[i],
        n: s.marks.rows[i],
        over: s.marks.all,
        seen: s.marks.seen,
        base: s.marks.base,
        stands: s.stands,
      })),
    ),
  ) as Exclude<Joined, typeof ABSENT>[];
  return {
    value: rows.map((r) => r.v),
    marks: {
      base: top.marks.base,
      rows: rows.map((r) => r.n),
      seen: (flawed('a list that lost says what was met')
        ? sides
        : alike
      ).reduce((m, s) => meetAll(m, s.marks.seen), new Seen()),
    },
  };
};

/** The fields of a row in which no stamp counts, but one would without who lacks the row. */
const keptBeside = (
  sides: readonly Side[],
  counts: readonly Dot[][],
  gone: Seen,
): Map<string, unknown> => {
  const out = new Map<string, unknown>();
  if (!gone.size || flawed('what stays shows a start value over an edit'))
    return out;
  const isIn = (key: string, dots: readonly (readonly Dot[])[]): boolean =>
    sides.some((s, i) => {
      const there = stampsIn(s.n?.k?.get(key), inForce(s));
      return has(s.v, key) && dots[i].some((d) => there.has(idOf(d)));
    });
  const all = counting(sides);
  const row = join(sides, gone);
  if (row !== ABSENT && isRec(row.v))
    for (const [key, v] of Object.entries(row.v))
      if (!isIn(key, counts) && isIn(key, all)) out.set(key, v);
  return out;
};

/**
 * A row two sides changed, by the function of the policy. The ancestor is the row as the lower side
 * replaced it. A field only one of the two changed is mended there first, or an earlier write of one
 * side would read as unchanged.
 */
const mixRow = (sides: readonly Side[], gone: Seen, item: Merge): Joined => {
  const counts = counting(sides, gone);
  const open = sides.flatMap((s, i) => (counts[i].length ? [{ s, i }] : []));
  const isIn = (side: { i: number }, d: Dot): boolean =>
    !flawed('item: what both have is a change of each') &&
    counts[side.i].some((x) => idOf(x) === idOf(d));
  /** What `side` has that none of `others` has. */
  const beyond = (
    side: { i: number },
    others: readonly { i: number }[],
  ): Dot[] => counts[side.i].filter((d) => !others.some((x) => isIn(x, d)));
  const isAsked = (n: number): boolean => {
    const before = open.slice(0, n);
    return (
      beyond(open[n], before).length > 0 &&
      before.some((x) => beyond(x, [open[n]]).length > 0)
    );
  };
  if (!open.some((_, n) => isAsked(n))) return join(sides, gone);
  const opens = (
    side: { s: Side; i: number },
    at: readonly string[],
    others: readonly { i: number }[],
  ) => {
    let [n, over] = [side.s.n, inForce(side.s)];
    for (const key of at)
      [n, over] = [n?.k?.get(key), n?.k?.get(key)?.s ?? over];
    const s = stampsIn(n, over);
    return beyond(side, others).some((d) => s.has(idOf(d)));
  };
  // a row the lower side put in has no ancestor
  if (
    open.some(
      ({ s }, n) => isAsked(n) && (s.prev === undefined || s.prev === ABSENT),
    ) &&
    !flawed('item: a row put in anew is asked for')
  )
    return join(sides, gone);
  // a field only sides that are out had changed is as the fold of fields has it, also for the function
  const kept = keptBeside(sides, counts, gone);
  const withKept = (row: unknown): unknown =>
    kept.size && isRec(row) ? { ...row, ...Object.fromEntries(kept) } : row;
  let v = withKept(open[0].s.v);
  const done = [open[0]];
  for (const [n, next] of open.entries()) {
    if (!n) continue;
    if (!isAsked(n)) {
      if (beyond(next, done).length) v = withKept(next.s.v);
      done.push(next);
      continue;
    }
    const { prev } = next.s;
    if (prev === undefined || prev === ABSENT) continue;
    const theirs = withKept(next.s.v);
    let anc = withKept(prev);
    const mend = (
      was: unknown,
      a: unknown,
      b: unknown,
      at: string[],
    ): unknown => {
      if (!isRec(was) || !isRec(a) || !isRec(b)) return was;
      const mended: Rec = { ...was };
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const here = [...at, key];
        // a field only the function made is nobody's change
        if (!sides.some((s) => here.reduce<unknown>(get, s.v) !== ABSENT))
          continue;
        const all = [was, a, b].map((x) => get(x, key));
        if (
          all.every(isRec) &&
          !flawed('item: only the fields of the row are mended')
        ) {
          mended[key] = mend(all[0], all[1], all[2], here);
          continue;
        }
        const m = done.some((d) => opens(d, here, [next]));
        const t = opens(next, here, done);
        const [mine, other] = all.slice(1);
        // nobody changed it, and only one still has it: the other removed it
        const isRemoved =
          !m &&
          !t &&
          (mine === ABSENT || other === ABSENT) &&
          !flawed('item: a removed field is no part of the ancestor');
        if (m === t && !isRemoved) continue;
        const from = isRemoved
          ? mine === ABSENT
            ? other
            : mine
          : m
            ? other
            : mine;
        if (from === ABSENT) delete mended[key];
        else mended[key] = from;
      }
      return mended;
    };
    if (!flawed('item: the ancestor is not mended'))
      anc = mend(anc, v, theirs, []);
    v = item(anc, v, theirs);
    done.push(next);
  }
  return {
    v,
    n: flawed('item: a mixed row keeps a stamp')
      ? (open[0].s.n ?? {})
      : { s: mixedOf(open.flatMap(({ i }) => counts[i])) },
  };
};

const joinByIdentity = (
  sides: readonly ArraySide[],
  { id, item }: { id: Identity; item?: Merge | undefined },
): Shown => {
  const groups = sides.map((s) => placesOf(s.value, id));
  const before = sides.map((s) =>
    item && Array.isArray(s.prev) ? placesOf(s.prev, id) : undefined,
  );
  const found = new Map<unknown, Exclude<Joined, typeof ABSENT>[]>();
  const rowOf = (key: unknown, i: number, n: number): Side => {
    const s = sides[i];
    const at = groups[i].get(key)?.[n] ?? -1;
    const was = before[i]?.get(key)?.[n];
    return {
      v: at < 0 ? ABSENT : s.value[at],
      n: s.marks.rows[at],
      over: s.marks.all,
      seen: s.marks.seen,
      base: s.marks.base,
      stands: s.stands,
      prev: was === undefined ? ABSENT : (s.prev as unknown[])[was],
    };
  };
  for (const key of new Set(groups.flatMap((g) => [...g.keys()]))) {
    const count = sides.map((_, i) => groups[i].get(key)?.length ?? 0);
    const holding = sides.flatMap((_, i) => (count[i] ? [i] : []));
    /** The rows of one key as one place, for what is decided over all of them. */
    const whole = (i: number): Side => ({
      ...rowOf(key, i, 0),
      n: {
        k: new Map(
          (groups[i].get(key) ?? []).map((at, n) => [
            String(n),
            sides[i].marks.rows[at],
          ]),
        ),
      },
    });
    const wholes = holding.map(whole);
    let counts = counting(wholes);
    const lacking = sides.flatMap((_, i) => (count[i] ? [] : [whole(i)]));
    if (lacking.length && isOut(lacking, wholes, counts, !count[0])) continue;
    const gone = goneWith(NOTHING, lacking);
    if (lacking.length) counts = counting(wholes, gone);
    const isEven = holding.every((i) => count[i] === count[holding[0]]);
    if (
      !isEven &&
      !flawed('two rows with one key are always paired in order')
    ) {
      const i = holding[pick(wholes, counts)];
      found.set(
        key,
        Array.from({ length: count[i] }, (_, n) => {
          const { v, n: node, over } = rowOf(key, i, n);
          const s = node?.s ?? over;
          return { v, n: { ...node, ...(s ? { s } : {}) } };
        }),
      );
      continue;
    }
    found.set(
      key,
      Array.from({ length: Math.max(...count) }, (_, n) => {
        const rows = holding
          .map((i) => rowOf(key, i, n))
          .filter((r) => r.v !== ABSENT);
        return item ? mixRow(rows, gone, item) : join(rows, gone);
      }) as Exclude<Joined, typeof ABSENT>[],
    );
  }
  const value: unknown[] = [];
  const rows: Node[] = [];
  const placed = new Set<unknown>();
  const orders = flawed('order of the first writer')
    ? groups.toReversed()
    : groups;
  for (const group of orders) {
    const line = [...group].flatMap(([key, at]) =>
      at.map((i, n) => ({ key, i, n })),
    );
    for (const { key, n } of line.sort((a, b) => a.i - b.i)) {
      const row = found.get(key)?.[n];
      if (!row || placed.has(row)) continue;
      placed.add(row);
      value.push(row.v);
      rows.push(row.n);
    }
  }
  return {
    value,
    marks: {
      base: sides[0].marks.base,
      rows,
      seen: sides.reduce((m, s) => meetAll(m, s.marks.seen), new Seen()),
    },
  };
};

export const joinArrays = (
  sides: readonly ArraySide[],
  policy: Policy,
): Shown =>
  sides.length === 1
    ? sides[0]
    : policy.by === 'position'
      ? joinByPosition(sides)
      : joinByIdentity(sides, policy);

export const dotOf = ({ o, t, e }: Sib): Dot => ({ o, t, e });
const order = (a: Sib, b: Sib): number =>
  b.e - a.e ||
  Number(b.kind !== 'clear') - Number(a.kind !== 'clear') ||
  b.t - a.t ||
  (a.o < b.o ? 1 : -1);

const todayOf = (policy: Policy): Merge =>
  policy.by === 'position'
    ? todayByPosition
    : todayByIdentity(policy.id, policy.item);

/** The array the given `set`s of arrays show together, the winner first, all of one epoch. */
export function foldArrays(sibs: readonly Sib[], policy: Policy): Shown {
  const stamped = sibs.filter((s) => s.st?.base !== undefined);
  const bare = sibs.filter((s) => s.st?.base === undefined);
  let shown: Shown;
  if (stamped.length)
    shown = joinArrays(
      stamped.map((s) => {
        const value = s.value as unknown[];
        const marks = readStamps(s.st as Stamps, dotOf(s), value.length);
        return { value, marks, prev: s.prev };
      }),
      policy,
    );
  else {
    const [top] = bare.splice(0, 1);
    shown = Array.isArray(top.prev)
      ? restamp(
          {
            value: top.prev,
            marks: { ...bareMarks(top.prev), base: nameOf(top.prev) },
          },
          top.value as unknown[],
          dotOf(top),
          policy,
        )
      : putNew(top.value as unknown[], dotOf(top), policy, new Seen());
  }
  for (const s of bare) {
    const value = todayOf(policy)(s.prev, shown.value, s.value) as unknown[];
    const { marks } = restamp(shown, value, dotOf(s), policy);
    shown = { value, marks: { ...marks, seen: copyOf(marks.seen) } };
    meet(shown.marks.seen, s.o, s.t);
  }
  return shown;
}

export const bareMarks = (value: readonly unknown[]): Marks => ({
  base: '',
  rows: value.map(() => ({})),
  seen: new Seen(),
});

// ---------------------------------------------------------------- what an author stamps

/** The stamps of `next` at one place, over what was shown there. */
const restampAt = (
  was: unknown,
  next: unknown,
  node: Node | undefined,
  over: Dot | undefined,
  own: Dot,
): Node => {
  const keep = flawed('stamps are not copied') ? undefined : (node?.s ?? over);
  if (
    was !== ABSENT &&
    same(was, next) &&
    !flawed('a write claims every field')
  )
    return flawed('stamps are not copied')
      ? {}
      : { ...node, ...(keep ? { s: keep } : {}) };
  // of a row made of several writes nobody knows which field is whose
  if (
    !isRec(was) ||
    !isRec(next) ||
    (keep?.of && !flawed('a mixed row keeps its other writers'))
  )
    return { s: own };
  const out: Node = keep ? { s: keep } : {};
  for (const key of Object.keys(next)) {
    const child = restampAt(
      get(was, key),
      next[key],
      node?.k?.get(key),
      keep,
      own,
    );
    if (child.s || child.k) (out.k ??= new Map()).set(key, child);
  }
  return out;
};

/** An array put where the author was shown none. */
const putNew = (
  next: readonly unknown[],
  own: Dot,
  policy: Policy,
  seen: Seen,
): Shown => ({
  value: next,
  marks: {
    base: nameOf(next),
    // by identity rows of two new arrays stand beside each other, so each says who put it there
    ...(policy.by === 'identity' && !flawed('a new array claims no row')
      ? { all: own }
      : {}),
    rows: next.map(() => ({})),
    seen,
  },
});

export function restamp(
  shown: Shown,
  next: readonly unknown[],
  own: Dot,
  policy: Policy,
): Shown {
  const { value: was, marks } = shown;
  const seen = copyOf(marks.seen);
  for (const node of marks.rows)
    for (const d of stampsIn(node, marks.all).values())
      if (!isMixed(d)) meet(seen, d.o, d.t);
  if (policy.by === 'position') {
    if (
      was.length !== next.length ||
      (moved(was, next) && !flawed('a move is no new shape'))
    )
      return {
        value: next,
        marks: {
          base: flawed('a new shape keeps its name')
            ? marks.base
            : nameOf(next),
          rows: next.map(() => ({})),
          seen: flawed('a new shape forgets what was met') ? new Seen() : seen,
        },
      };
    const rows = next.map((v, i) =>
      restampAt(was[i], v, marks.rows[i], marks.all, own),
    );
    return { value: next, marks: { base: marks.base, rows, seen } };
  }
  const [old, now] = [was, next].map((rows) => placesOf(rows, policy.id));
  const rows: Node[] = next.map(() => ({ s: own }));
  for (const [key, at] of now) {
    const from = old.get(key) ?? [];
    if (from.length !== at.length) continue;
    at.forEach((i, n) => {
      const j = from[n];
      rows[i] = restampAt(was[j], next[i], marks.rows[j], marks.all, own);
    });
  }
  return { value: next, marks: { base: marks.base, rows, seen } };
}

// ---------------------------------------------------------------- a replica: registers by path

export type Path = readonly Key[];
type Cite = readonly [string, number];
export type Op = {
  readonly path: Path;
  readonly kind: 'set' | 'delete' | 'clear';
  readonly value?: unknown;
  readonly prev?: unknown;
  readonly cites: readonly Cite[];
  readonly e: number;
  readonly st?: Stamps;
};
export type Env = {
  readonly o: string;
  readonly t: number;
  readonly ops: readonly Op[];
};
type Reg = { path: Path; sibs: Map<string, Sib>; water: Map<string, number> };
export type Res = {
  kind: 'set';
  value: unknown;
  marks?: Marks;
  top: Sib;
  many: boolean;
};

export const LIST: Path = ['box', 'list'];
export const keyOf = (path: Path): string => path.join('/');
export const LIST_KEY = keyOf(LIST);

/** A write as the author means it: `value` ABSENT is a delete. */
export type Raw = { readonly path: Path; readonly value: unknown };
export type Under = {
  readonly bump?: boolean;
  /** The replica as it was when the fork first wrote the array. */
  readonly fork?: Replica | undefined;
};

export class Replica {
  regs = new Map<string, Reg>();
  clock = 0;
  /** Counts the cuts: what was written before the last one is in no register any more. */
  generation = 0;
  readonly floors = new Map<string, number>();
  constructor(
    readonly me: string,
    readonly policy: Policy,
    /** What the application starts with and no write holds. */
    readonly local?: unknown,
    /** Writes as protocol 7 did: `prev`, and no stamps. */
    readonly old = false,
  ) {}

  /** Another replica of the same kind: the library's stand-in for this model is one of its own. */
  protected anew(...of: ConstructorParameters<typeof Replica>): Replica {
    return new Replica(...of);
  }

  /** Starts anew from one write of the whole document as this replica shows it. */
  cut(me = this.me): Replica {
    const out = this.anew(me, this.policy);
    out.generation = this.generation + 1;
    const op: Op = {
      path: [],
      kind: 'set',
      value: this.document(),
      cites: [],
      e: 0,
    };
    out.ingest({ o: this.me, t: this.clock + 1, ops: [op] });
    return out;
  }
  copy(me = this.me): Replica {
    const out = this.anew(me, this.policy, this.local, this.old);
    out.load(JSON.parse(this.save()) as ReturnType<Replica['state']>);
    if (me === this.me) for (const [k, e] of this.floors) out.floors.set(k, e);
    return out;
  }
  state() {
    return {
      clock: this.clock,
      regs: [...this.regs.values()].map((r) => ({
        path: r.path,
        sibs: [...r.sibs.values()],
        water: [...r.water],
      })),
    };
  }
  save(): string {
    return JSON.stringify(this.state());
  }
  load({ clock, regs }: ReturnType<Replica['state']>): void {
    this.clock = Math.max(this.clock, clock);
    for (const r of regs) {
      const reg = this.reg(r.path);
      for (const s of r.sibs) {
        const bare = flawed('a snapshot leaves the stamps out') && s.st;
        this.keep(reg, bare ? { ...s, st: { base: s.st?.base ?? '' } } : s);
      }
      for (const [o, t] of r.water) meet(reg.water, o, t);
    }
  }
  reg(path: Path): Reg {
    const key = keyOf(path);
    let reg = this.regs.get(key);
    if (!reg)
      this.regs.set(key, (reg = { path, sibs: new Map(), water: new Map() }));
    return reg;
  }
  keep(reg: Reg, s: Sib): void {
    if ((reg.sibs.get(s.o)?.t ?? -1) < s.t) reg.sibs.set(s.o, s);
  }
  live(key: string): Sib[] {
    const reg = this.regs.get(key);
    if (!reg) return [];
    return [...reg.sibs.values()]
      .filter((s) => s.t > (reg.water.get(s.o) ?? -1))
      .sort(order);
  }
  under(key: string): string[] {
    return [...this.regs.keys()]
      .filter((k) => k !== key && (key === '' || k.startsWith(`${key}/`)))
      .sort(
        (a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1),
      );
  }

  ingest(env: Env): void {
    this.clock = Math.max(this.clock, env.t);
    for (const op of env.ops) {
      const reg = this.reg(op.path);
      for (const [o, t] of op.cites) meet(reg.water, o, t);
      const { path: _path, cites: _cites, ...kept } = op;
      this.keep(reg, { ...kept, o: env.o, t: env.t });
      if (env.o === this.me)
        this.floors.set(
          keyOf(op.path),
          Math.max(op.e, this.floors.get(keyOf(op.path)) ?? 0),
        );
    }
  }
  /** `done`: per origin a time at or below which nothing of it can still arrive here. */
  settle(done: ReadonlyMap<string, number>): void {
    for (const [key, reg] of [...this.regs]) {
      for (const [o, s] of [...reg.sibs]) {
        if (s.t <= Math.min(reg.water.get(o) ?? -1, done.get(o) ?? -1))
          reg.sibs.delete(o);
        else if (flawed('settle drops what was met') && s.st?.seen)
          reg.sibs.set(o, {
            ...s,
            st: {
              ...s.st,
              seen: s.st.seen.filter(
                ([i, t]) => t > (done.get(s.st?.origins?.[i] ?? '') ?? -1),
              ),
            },
          });
      }
      for (const [o, t] of [...reg.water])
        if (t <= (done.get(o) ?? -1)) reg.water.delete(o);
      if (!reg.sibs.size && !reg.water.size) this.regs.delete(key);
    }
  }

  /** What a register shows: its write, a delete, or nothing of its own. */
  result(key: string): Res | 'delete' | undefined {
    const live = this.live(key);
    const [top] = live;
    if (!top || top.kind === 'clear') return undefined;
    if (top.kind === 'delete') return 'delete';
    const arrays = live.filter(
      (s) => s.e === top.e && s.kind === 'set' && Array.isArray(s.value),
    );
    if (!Array.isArray(top.value) || key !== LIST_KEY)
      return { kind: 'set', value: top.value, top, many: false };
    const { value, marks } = foldArrays(arrays, this.policy);
    return { kind: 'set', value, marks, top, many: arrays.length > 1 };
  }

  /** The document, with every deeper write set into the shown value above it. */
  document(without = '-'): unknown {
    let root: unknown = this.local;
    for (const key of [...(this.regs.has('') ? [''] : []), ...this.under('')]) {
      if (key.startsWith(`${without}/`)) continue;
      const r = this.result(key);
      if (r)
        root = graft(
          root,
          key ? this.reg_(key).path : [],
          r === 'delete' ? ABSENT : r.value,
        );
    }
    return root;
  }
  protected reg_(key: string): Reg {
    return this.regs.get(key) as Reg;
  }
  list(): unknown {
    return LIST.reduce<unknown>((v, k) => get(v, k), this.document());
  }

  /** The list as shown, with a stamp for everything in it that some write put there. */
  shown(): Shown | undefined {
    const value = this.list();
    if (!Array.isArray(value)) return undefined;
    const r = this.result(LIST_KEY);
    const marks: Marks =
      r && r !== 'delete' && r.marks
        ? { ...r.marks, rows: structuredClone(r.marks.rows) }
        : {
            ...bareMarks(value),
            // the array as it came from above, without what index writes laid over it
            base: nameOf(
              flawed('the name takes index writes in')
                ? value
                : listOf(this.document(LIST_KEY)),
            ),
          };
    const seen = this.met();
    for (const key of this.under(LIST_KEY)) {
      const at = this.result(key);
      const place = this.reg_(key).path.slice(LIST.length);
      if (!at || at === 'delete' || !((place[0] as number) < value.length))
        continue;
      if (flawed('an index write leaves no stamp')) continue;
      // an array within a row is one value: the write stands on the field that holds it
      let depth = 1;
      for (
        let v = value[place[0] as number];
        depth < place.length && isRec(v);
        depth++
      )
        v = get(v, place[depth]);
      const isPart = depth < place.length;
      if (isPart && flawed('an index write in an inner array leaves no stamp'))
        continue;
      const dot = dotOf(at.top);
      let over = marks.all;
      for (let n = 1; n <= depth; n++)
        over = placeNode(marks.rows, place.slice(0, n)).s ?? over;
      const node = placeNode(marks.rows, place.slice(0, depth));
      node.s = isPart && over && later(over, dot) >= 0 ? over : dot;
      delete node.k;
    }
    return { value, marks: { ...marks, seen: meetAll(seen, marks.seen) } };
  }
  /**
   * The writes at the list that show: the lists that are folded, or the one that stands there instead.
   * A list that lost has been taken in, but nobody was shown what it holds.
   */
  private showing(live: Sib[]): Sib[] {
    const [top] = live;
    if (!top || flawed('a list that lost says what was met')) return live;
    const isList = (s: Sib): boolean =>
      s.kind === 'set' && Array.isArray(s.value);
    const high = live.filter((s) => s.e === top.e);
    if (top.kind === 'clear') return high;
    if (!isList(top)) return [top];
    const lists = high.filter(isList);
    const first = lists.find((x) => x.st?.base !== undefined);
    if (this.policy.by === 'identity' || !first) return lists;
    const length = (first.value as unknown[]).length;
    return lists.filter(
      (x) =>
        x.st?.base === undefined ||
        (x.st.base === first.st?.base &&
          (x.value as unknown[]).length === length),
    );
  }
  /** Every stamp the author has met at the list and was shown, or that is told by what they were shown. */
  met(liveAt = (key: string): Sib[] => this.live(key)): Seen {
    const seen = new Seen();
    for (const s of this.showing(liveAt(LIST_KEY))) {
      const length = Array.isArray(s.value) ? s.value.length : 0;
      if (s.st) meetAll(seen, readStamps(s.st, dotOf(s), length).seen);
      else if (Array.isArray(s.value)) meet(seen, s.o, s.t);
    }
    if (!flawed('a met index write is not in what was seen'))
      for (const key of this.under(LIST_KEY))
        for (const s of liveAt(key))
          if (s.kind !== 'clear') meet(seen, s.o, s.t);
    return seen;
  }

  /** Makes the write of `raw`, takes it in, and hands back what is sent. */
  write(raw: readonly Raw[], { bump = false, fork }: Under = {}): Env {
    const t = ++this.clock;
    const { me, policy } = this;
    const observed = (key: string): Sib[] =>
      this.live(key).filter(
        (s) => !fork || fork.live(key).some((x) => x.o === s.o && x.t === s.t),
      );
    const epoch = (key: string, live: readonly Sib[]): number =>
      Math.max(this.floors.get(key) ?? 0, ...live.map((s) => s.e)) +
      Number(bump);
    const cite = (live: readonly Sib[]): Cite[] => live.map((s) => [s.o, s.t]);
    const ops: Op[] = [];
    const authored = new Set(raw.map((r) => keyOf(r.path)));
    for (const { path, value } of raw) {
      const key = keyOf(path);
      const isFork = !!fork && key === LIST_KEY;
      const met = !isFork
        ? observed(key)
        : (this.isCutSince(fork) ? this : fork).live(key);
      const e = epoch(key, met);
      // an override the fork had not met stands, as it does against any write beside it
      const isBeside =
        isFork &&
        this.live(key).some((s) => s.e > e) &&
        !flawed('a commit goes over an override it had not met');
      if (isBeside && same(value, this.list())) continue;
      const isCommit = isFork && !isBeside;
      const live = isCommit ? this.live(key) : observed(key);
      const own: Dot = { o: me, t, e };
      let meant = value;
      let marks: Marks | undefined;
      if (isCommit) {
        const got = this.commit(value, own, fork);
        if (!got) continue;
        [meant, marks] = [got.value, got.marks];
      }
      let op: Op = {
        path,
        kind: meant === ABSENT ? 'delete' : 'set',
        ...(meant === ABSENT ? {} : { value: meant }),
        cites: cite(live),
        e,
      };
      if (key === LIST_KEY) {
        const keepsPrev = this.old || (policy.by === 'identity' && policy.item);
        const was = this.list();
        if (meant !== ABSENT && was !== ABSENT && keepsPrev)
          op = { ...op, prev: was };
        if (!this.old) {
          marks ??= (isBeside ? fork : this).marksOf(meant, own);
          op = {
            ...op,
            ...this.sent({ value: meant, marks }, own),
          };
        }
      }
      ops.push(op);
      // what stands at a path stands with all that lies over it there
      const stands = (k: string, own: number): boolean =>
        !!fork &&
        !isCommit &&
        this.live(k).some((s) => s.e > own) &&
        !flawed('a commit that loses clears what is beneath');
      if (stands(key, e)) continue;
      const kept: string[] = [];
      for (const k of this.under(key)) {
        if (kept.some((x) => k.startsWith(`${x}/`))) continue;
        const beneath = isCommit ? this.live(k) : observed(k);
        if (stands(k, epoch(k, beneath))) kept.push(k);
        if (authored.has(k)) continue;
        if (!beneath.length || beneath[0].kind === 'clear') continue;
        ops.push({
          path: this.reg_(k).path,
          kind: 'clear',
          cites: cite(beneath),
          e: epoch(k, beneath),
          ...(k === LIST_KEY && !this.old ? this.sentBeside(observed) : {}),
        });
      }
    }
    const env: Env = JSON.parse(JSON.stringify({ o: me, t, ops })) as Env;
    this.ingest(env);
    return env;
  }

  protected sent(
    { value, marks }: { value: unknown; marks: Marks },
    own: Dot,
  ): { st?: Stamps } {
    return Array.isArray(value)
      ? { st: writeStamps(marks, own) }
      : seenAlone(marks.seen);
  }
  /**
   * What a clear of the list carries, written beside what holds the list. It is told by the writes it
   * cites: what hid one of them from a fork and is gone since is not known any more.
   */
  protected sentBeside(liveAt: (key: string) => Sib[]): { st?: Stamps } {
    return seenAlone(this.met(liveAt));
  }

  /** The marks of `value`, written by somebody who was shown what this replica shows. */
  protected marksOf(value: unknown, own: Dot): Marks {
    if (!Array.isArray(value)) return { ...bareMarks([]), seen: this.met() };
    const shown = this.shown();
    return (
      shown
        ? restamp(shown, value, own, this.policy)
        : putNew(value, own, this.policy, this.met())
    ).marks;
  }

  /** The dots a fork from before a cut holds are of no use after it. */
  protected isCutSince(fork: Replica): boolean {
    return (
      fork.generation !== this.generation &&
      !flawed('a fork keeps its stamps over a cut')
    );
  }
  /**
   * What the commit of a fork writes here: the fork's own side, folded with what is shown by now.
   * Undefined when there is nothing to write.
   */
  protected commit(
    value: unknown,
    own: Dot,
    fork: Replica,
  ): { value: unknown; marks: Marks } | undefined {
    const start = flawed('a fork is compared with the live document')
      ? this
      : fork;
    const isCut = this.isCutSince(fork);
    let marks = (isCut ? this : start).marksOf(value, own);
    let out = value;
    const now = this.shown();
    if (
      Array.isArray(value) &&
      now &&
      !flawed('a commit is not folded with what is shown')
    ) {
      const was = start.list();
      if (isCut) {
        out = todayOf(this.policy)(was, value, now.value);
        marks = this.marksOf(out, own);
      } else {
        const side = { value: value as readonly unknown[], marks };
        const shown = copyOf(now.marks.seen);
        const mine = standing(marks);
        if (!flawed('a commit forgets what its fork had met'))
          meetAll(now.marks.seen, start.shown()?.marks.seen ?? start.met());
        const met = marks.seen;
        ({ value: out, marks } = joinArrays(
          [side, { ...now, prev: was, stands: true }],
          this.policy,
        ));
        if (flawed('a commit leaves out what only its author had met'))
          marks = { ...marks, seen: met };
        // what the fork had and is out by a list that says nothing of it was hidden, not taken back
        if (!flawed('a list that lost says what was met')) {
          const seen = copyOf(marks.seen);
          const left = standing(marks);
          for (const [id, d] of mine)
            if (!left.has(id) && !isSeen(shown, d))
              for (const { o } of d.of ?? [d]) {
                const went = shown.went.get(o);
                seen.delete(o);
                seen.went.delete(o);
                if (shown.has(o)) seen.set(o, shown.get(o) as number);
                if (went) seen.went.set(o, went);
              }
          marks = { ...marks, seen };
        }
      }
    }
    if (flawed('a list that lost says what was met'))
      marks = { ...marks, seen: meetAll(copyOf(marks.seen), this.met()) };
    return same(out, this.list()) ? undefined : { value: out, marks };
  }
}

/** Sets one value into a tree. An array keeps its length, and nothing is made to hold it. */
function graft(tree: unknown, path: Path, value: unknown): unknown {
  if (!path.length) return value;
  const [head, ...rest] = path;
  if (Array.isArray(tree)) {
    if (
      typeof head !== 'number' ||
      head >= tree.length ||
      (value === ABSENT && !rest.length)
    )
      return tree;
    return tree.map((v, i) => (i === head ? graft(v, rest, value) : v));
  }
  if (!isRec(tree)) return tree;
  if (rest.length && !has(tree, head)) return tree;
  if (!rest.length && value === ABSENT) {
    const { [String(head)]: _gone, ...left } = tree;
    return left;
  }
  return { ...tree, [head]: graft(tree[String(head)], rest, value) };
}

// ---------------------------------------------------------------- what a receiver checks

const isCleanName = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && [...v].every((c) => c >= ' ');

/** Why a write must be refused whole, or null. It reads nothing but the write itself. */
export function faultOf(env: Env): string | null {
  for (const op of env.ops) {
    const st = op.st as Record<string, unknown> | undefined;
    if (st === undefined) continue;
    if (!isRec(st)) return 'stamps';
    const isArray = op.kind === 'set' && Array.isArray(op.value);
    const { base, origins = [], dots = [], places = [], seen = [] } = st;
    if (
      isArray
        ? typeof base !== 'string'
        : ['base', 'dots', 'places'].some((k) => st[k] !== undefined)
    )
      return 'stamps-shape';
    if (![origins, dots, places, seen].every(Array.isArray))
      return 'stamps-shape';
    const names = origins as unknown[];
    if (!names.every(isCleanName) || new Set(names).size !== names.length)
      return 'stamps-origins';
    const isNamed = (i: unknown): boolean =>
      Number.isInteger(i) && (i as number) >= 0 && (i as number) < names.length;
    const count = (dots as unknown[]).length;
    const lists = (places as unknown[]).length;
    if (count ? lists !== count + 1 : lists > 1) return 'stamps-shape';
    const named = new Set<string>();
    for (const d of dots as unknown[]) {
      if (!Array.isArray(d) || !isNamed(d[0]) || !Number.isFinite(d[1]))
        return 'stamps-dot';
      const e: unknown = d[2] ?? 0;
      if (typeof e !== 'number' || !(e >= 0) || e > op.e) return 'stamps-epoch';
      if (d[1] >= env.t) return 'stamps-ahead';
      const name = `${d[1]}@${d[0]} ${e}`;
      if (named.has(name)) return 'stamps-dot';
      named.add(name);
    }
    const told = new Set<unknown>();
    for (const x of seen as unknown[]) {
      if (!Array.isArray(x) || !isNamed(x[0]) || told.has(x[0]))
        return 'stamps-seen';
      if (!Number.isFinite(x[1]) || x[1] >= env.t) return 'stamps-seen';
      const lived: unknown = x[2] ?? 0;
      if (typeof lived !== 'number' || !(lived >= 0)) return 'stamps-seen';
      if (lived > wall(env.t) - wall(x[1] as number)) return 'stamps-seen';
      told.add(x[0]);
    }
    for (const list of places as unknown[]) {
      if (!Array.isArray(list)) return 'stamps-place';
      // several writes can stand at one place, but none twice
      const taken = new Set<string>();
      for (const place of list as unknown[]) {
        if (!Array.isArray(place)) return 'stamps-place';
        const [row, ...keys] = place as unknown[];
        if (
          place.length &&
          !(
            Number.isInteger(row) &&
            (row as number) >= 0 &&
            (row as number) < (op.value as unknown[]).length
          )
        )
          return 'stamps-place';
        let v = (op.value as unknown[])[row as number];
        for (const k of keys) {
          if (typeof k !== 'string' || !isRec(v)) return 'stamps-place';
          v = get(v, k);
        }
        const name = JSON.stringify(place);
        if (taken.has(name)) return 'stamps-place';
        taken.add(name);
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------- histories

export const BY_ID: Policy = {
  by: 'identity',
  id: (row) => (isRec(row) ? row['id'] : row),
};

/** What a write does, from the document its author sees; `n` is new in every write. */
export type Act = (doc: unknown, n: number) => readonly Raw[];
export type Step = {
  readonly by: string;
  /** The earlier writes the author had taken in, by index. What those had seen comes along. */
  readonly saw: readonly number[];
  readonly act: Act;
  readonly bump?: boolean;
  /** A fork: what was taken in when it first wrote the array. */
  readonly fork?: readonly number[];
};
export type Entry = {
  readonly env: Env;
  /** What the author had met: for a commit, what its fork had when it first wrote the array. */
  readonly saw: ReadonlySet<number>;
  /** All the author's replica had taken in. The same, but for a commit. */
  readonly had: ReadonlySet<number>;
  /** The array the author was shown before it wrote: for a commit, in its fork. */
  readonly was: unknown;
  /** The array the author's replica showed when it sent. The same, but for a commit. */
  readonly now: unknown;
  /** The array it sent, null for a list that is gone (undefined: no write of the list). */
  readonly sent: unknown;
  readonly raw: readonly Raw[];
  readonly isCommit: boolean;
};
export type World = {
  readonly log: readonly Entry[];
  readonly policy: Policy;
  readonly base: unknown;
  readonly old: boolean;
};

export const root = (list: unknown): unknown => ({ box: { list } });
export const listOf = (doc: unknown): unknown =>
  LIST.reduce<unknown>((v, k) => get(v, k), doc);

export const replicaOf = (
  w: Pick<World, 'log' | 'policy' | 'base' | 'old'>,
  ids: Iterable<number>,
  me = 'reader',
): Replica => {
  const r = new Replica(me, w.policy, root(w.base), w.old);
  for (const i of ids) r.ingest(w.log[i].env);
  return r;
};

/** Everything in `ids`, with what those writes had seen and the earlier writes of the same origins. */
export const closed = (
  log: readonly Entry[],
  ids: readonly number[],
): Set<number> => {
  const out = new Set<number>();
  const add = (i: number): void => {
    if (out.has(i)) return;
    out.add(i);
    log[i].had.forEach(add);
    for (let j = 0; j < i; j++) if (log[j].env.o === log[i].env.o) add(j);
  };
  ids.forEach(add);
  return new Set([...out].sort((a, b) => a - b));
};

/** The list as the author meant it, also when it wrote what holds the list. */
const meantBy = ([{ path, value }]: readonly Raw[]): unknown =>
  LIST.slice(path.length).reduce<unknown>((v, k) => get(v, k), value);

export const play = (
  policy: Policy,
  base: unknown,
  steps: readonly Step[],
  old = false,
): World => {
  const log: Entry[] = [];
  const w: World = { log, policy, base, old };
  steps.forEach((step, n) => {
    const own = log.flatMap((x, i) => (x.env.o === step.by ? [i] : []));
    const saw = closed(log, [...step.saw, ...own]);
    const seenByFork = step.fork ? closed(log, step.fork) : undefined;
    const me = replicaOf(w, saw, step.by);
    const fork = seenByFork && replicaOf(w, seenByFork, step.by);
    const doc = (fork ?? me).document();
    const now = me.list();
    const raw = step.act(doc, 100 + n);
    const env = me.write(raw, { bump: !!step.bump, fork });
    const op = env.ops.find((x) => keyOf(x.path) === LIST_KEY);
    const above = env.ops.find(
      (x) => x.kind === 'set' && x.path.length < LIST.length,
    );
    log.push({
      env,
      saw: seenByFork ?? saw,
      had: saw,
      was: listOf(doc),
      now,
      sent: above
        ? meantBy(raw)
        : op
          ? op.kind === 'set'
            ? op.value
            : null
          : undefined,
      raw,
      isCommit: !!fork,
    });
  });
  return w;
};

export const finalOf = (w: World): Replica => replicaOf(w, w.log.keys());

// acts
export const list =
  (change: (rows: unknown[], n: number) => unknown): Act =>
  (doc, n) => {
    const rows = listOf(doc);
    return [
      {
        path: LIST,
        value: change(Array.isArray(rows) ? [...(rows as unknown[])] : [], n),
      },
    ];
  };
const put = (row: unknown, path: readonly string[], value: unknown): unknown =>
  !path.length
    ? value
    : graft(
        isRec(row) ? row : {},
        path.slice(0, 1),
        put(get(row, path[0]), path.slice(1), value),
      );
export const at = (i: number, field: string, value?: unknown): Act =>
  list((rows, n) => {
    if (i < rows.length)
      rows[i] = put(
        rows[i],
        field ? field.split('.') : [],
        value === undefined ? n : value,
      );
    return rows;
  });
const flip = (i: number, field: string): Act =>
  list((rows) => {
    rows[i] = put(rows[i], [field], 1 - Number(get(rows[i], field)));
    return rows;
  });
export const drop = (i: number): Act =>
  list((rows) => rows.filter((_, j) => j !== i));
export const raw =
  (path: Path, value: unknown): Act =>
  () => [{ path, value }];

// ---------------------------------------------------------------- the laws, said over what was written

/**
 * What a law lets pass, one name for each. The laws grant one only where they can say from the history
 * that it is this one, each with a history that needs it and one that it must
 * not excuse in `array-stamps.judge.model.spec.ts`.
 */
export const EXCUSES = [
  'another shape',
  'an override',
  'the later of a list and what is no list',
  'a list over what holds it',
  'the later of two that hold it',
  'another list',
  'the list was gone',
  'a commit that takes the list away',
  'kept as those had it who kept it',
  'went with a later one',
  'stays lost',
  'laid over',
  'a slot, not a row',
  'an epoch that ended',
  'a later order',
  'two rows with one key',
  'each had met what the other shows',
  'what is left when the rest went',
  'its own list under a commit',
  'up to a later write',
  'went with a later one, though a list has it',
] as const;
export type Excuse = (typeof EXCUSES)[number];
const UP_TO: Excuse = 'up to a later write';
/** Excuses that are not granted: what a history is called without them shows that it needs them. */
export const withheld = new Set<Excuse>();
const grants = (name: Excuse): boolean => !withheld.has(name);

/** What everybody had met: the values a list started with. */
const START = -1;
/** What the replica of a commit's author showed, as a side beside the fork. */
const NOW = -2;

/** A value in a place of a row, or that there is a record, said with `v` as `{}`. */
type Thing = {
  readonly k: number;
  readonly tag: string;
  readonly cell: string;
  readonly v: unknown;
};
type Rows = ReadonlyMap<string, unknown>;
type Tags = readonly string[];

const cellsOf = (v: unknown, cell = ''): (readonly [string, unknown])[] =>
  isRec(v)
    ? [
        [cell, {}],
        ...Object.entries(v).flatMap(([k, x]) =>
          cellsOf(x, cell ? `${cell}.${k}` : k),
        ),
      ]
    : [[cell, v]];
const inRow = (row: unknown, cell: string): unknown =>
  cell ? cell.split('.').reduce<unknown>((v, k) => get(v, k), row) : row;
const inRows = (rows: Rows, tag: string, cell: string): unknown =>
  rows.has(tag) ? inRow(rows.get(tag), cell) : ABSENT;
const shows = (rows: Rows, { tag, cell, v }: Thing): boolean => {
  const x = inRows(rows, tag, cell);
  return isRec(v) ? isRec(x) : same(x, v);
};
const isUnder = (a: string, b: string): boolean =>
  !b || a === b || a.startsWith(`${b}.`);
const overlaps = (a: string, b: string): boolean =>
  isUnder(a, b) || isUnder(b, a);
/** The places around a cell, the row first, and the cell itself where a record is meant. */
const around = ({ cell, v }: Thing): string[] => [
  ...(cell ? [''] : []),
  ...[...cell.matchAll(/\./g)].map((m) => cell.slice(0, m.index)),
  ...(isRec(v) ? [cell] : []),
];

const keyOfRow = (row: unknown): string =>
  isRec(row) ? String(get(row, 'id')) : text(row);
/** By identity a row is its key, the second with that key `key~1`. By position it is its slot. */
const tagsOf = (v: unknown, policy: Policy): string[] => {
  if (!Array.isArray(v)) return [];
  if (policy.by === 'position') return v.map((_, i) => `#${i}`);
  const many = new Map<string, number>();
  return v.map((row) => {
    const key = keyOfRow(row);
    const n = many.get(key) ?? 0;
    many.set(key, n + 1);
    return n ? `${key}~${n}` : key;
  });
};
const rowsOf = (v: unknown, policy: Policy): Rows => {
  const tags = tagsOf(v, policy);
  return new Map(tags.map((tag, i) => [tag, (v as unknown[])[i]]));
};
const thingsOf = (rows: Rows, k: number): Thing[] =>
  [...rows].flatMap(([tag, row]) =>
    cellsOf(row).map(([cell, v]) => ({ k, tag, cell, v })),
  );

const listOp = (x: Entry): Op | undefined =>
  x.env.ops.find((op) => keyOf(op.path) === LIST_KEY);
/** A write of what holds the list. */
const isAbove = (x: Entry): boolean => x.raw[0].path.length < LIST.length;
/** A write of one slot of the list. */
const isIndex = (x: Entry): boolean => x.raw[0].path.length > LIST.length;
const isLaterIn = (a: Env, ea: number, b: Env, eb: number): boolean =>
  (ea - eb || a.t - b.t || (a.o < b.o ? -1 : 1)) > 0;

/** By position: whether every row stands where it stood. Rows without an id only tell that all changed places. */
const keepsShape = (was: readonly unknown[], next: readonly unknown[]) => {
  if (was.length !== next.length) return false;
  const [a, b] = [was, next].map((rows) => rows.map((row) => get(row, 'id')));
  if ([...a, ...b].every((id) => id !== ABSENT))
    return b.every((id, i) => same(id, a[i]) || !a.some((x) => same(x, id)));
  const [x, y] = [was, next].map((rows) => rows.map(text).sort());
  return same(was, next) || !same(x, y);
};

/** One write of the list that a reader still holds, or the list as it is without one. */
type Held = {
  readonly k: number;
  readonly rows: Rows;
  readonly tags: readonly string[];
  /** What its author had met, itself, and the start. */
  readonly past: ReadonlySet<number>;
  /** Of these, what it goes on from: a write whose list had lost by then took nothing back. */
  readonly line: ReadonlySet<number>;
  readonly shape: string;
  readonly isIndex: boolean;
  readonly lost: Excuse | undefined;
};
/** What somebody was shown who took in the writes `ids`. */
type View = {
  readonly ids: ReadonlySet<number>;
  readonly list: unknown;
  readonly rows: Rows;
  readonly sides: readonly Held[];
  /** What shows where no list does. */
  readonly instead?: { readonly v: unknown };
  readonly shape: string;
  readonly things: readonly Thing[];
  /** What was changed in another shape, by position. */
  readonly others: readonly Thing[];
  /** The row each index write lands in, one for each place it writes. */
  readonly at: ReadonlyMap<number, Tags>;
};
type Over = 'a later one' | 'laid over' | 'an epoch that ended';
type Fate = Excuse | Over | 'shown' | 'answered';
type Found = {
  readonly why?: Fate;
  readonly by?: readonly Thing[];
  /** What it was lost to in the first place. */
  readonly of?: Fate;
  readonly bad?: string;
};

/** The laws over one history. It knows no stamp: only who had met what, what each meant and what it sent. */
class Laws {
  private readonly kept = new Map<string, unknown>();
  constructor(readonly w: World) {}
  private once<T>(key: string, make: () => T): T {
    if (!this.kept.has(key)) this.kept.set(key, make());
    return this.kept.get(key) as T;
  }
  private entry(k: number): Entry {
    return this.w.log[k];
  }
  private get isByPosition(): boolean {
    return this.w.policy.by === 'position';
  }

  // what is written

  /** The writes a register still holds, the one that shows first. */
  liveAt(ids: Iterable<number>, key: string): { k: number; op: Op }[] {
    const at = [...ids].flatMap((k) =>
      k < 0
        ? []
        : this.entry(k)
            .env.ops.filter((op) => keyOf(op.path) === key)
            .map((op) => ({ k, op, env: this.entry(k).env })),
    );
    return at
      .filter(
        ({ env }) =>
          !at.some(
            (x) =>
              (x.env.o === env.o && x.env.t > env.t) ||
              x.op.cites.some(([o, t]) => o === env.o && t >= env.t),
          ),
      )
      .sort(
        (a, b) =>
          b.op.e - a.op.e ||
          Number(a.op.kind === 'clear') - Number(b.op.kind === 'clear') ||
          (isLaterIn(a.env, 0, b.env, 0) ? -1 : 1),
      );
  }
  private indexKeys(ids: Iterable<number>): string[] {
    const keys = [...ids].flatMap((k) =>
      k < 0 ? [] : this.entry(k).env.ops.map((op) => keyOf(op.path)),
    );
    return [...new Set(keys)].filter((key) => key.startsWith(`${LIST_KEY}/`));
  }
  /** What holds the list, the write that shows first, and the list it gives. */
  private above(ids: Iterable<number>): { ks: number[]; list: unknown } {
    const live = ['', keyOf(LIST.slice(0, -1))].flatMap((key) =>
      this.liveAt(ids, key).filter(({ op }) => op.kind !== 'clear'),
    );
    const box = live.filter(({ op }) => op.path.length > 0);
    const ks = (box.length ? box : live).map(({ k }) => k);
    const list = ks.length ? this.meant(ks[0]) : this.w.base;
    return { ks: ks.length ? ks : [START], list };
  }
  meant(k: number): unknown {
    return isIndex(this.entry(k)) ? ABSENT : meantBy(this.entry(k).raw);
  }
  /** The content of the list at its last change of shape, as text. */
  shapeOf(k: number): string {
    return this.once(`shape ${k}`, () => {
      const x = this.entry(k);
      const meant = this.meant(k);
      if (!Array.isArray(meant)) return '';
      return this.isBirth(k) ? text(meant) : this.shapeShown(x.saw);
    });
  }
  /** Whether write `k` put a list where it met none, or by position a new shape. */
  isBirth(k: number): boolean {
    const x = this.entry(k);
    const meant = this.meant(k);
    if (isIndex(x)) return false;
    if (isAbove(x) || !Array.isArray(x.was) || !Array.isArray(meant))
      return true;
    return this.isByPosition && !keepsShape(x.was, meant);
  }
  shapeShown(ids: ReadonlySet<number>): string {
    const [top] = this.liveAt(ids, LIST_KEY);
    if (top && top.op.kind !== 'clear') return this.shapeOf(top.k);
    const { list } = this.above(ids);
    return Array.isArray(list) ? text(list) : '';
  }

  /** The rows an index write lands in: slots of what is shown, whatever row its author meant. */
  private tagsOfIndex(
    k: number,
    ids: ReadonlySet<number>,
    list: unknown,
  ): Tags {
    const x = this.entry(k);
    const slots = x.raw.map(({ path }) => path[LIST.length] as number);
    const { policy } = this.w;
    const was = tagsOf(x.was, policy);
    const own = slots.map((slot) => was[slot] ?? `#${slot}`);
    if (this.isByPosition || !grants('a slot, not a row')) return own;
    const taker = [...ids].find(
      (j) => j >= 0 && !isIndex(this.entry(j)) && this.entry(j).had.has(k),
    );
    const at = taker === undefined ? list : this.entry(taker).now;
    const tags = tagsOf(at, policy);
    return slots.map((slot, i) => tags[slot] ?? own[i]);
  }
  /** Every row an index write was taken in at: readers of lists in another order put it in several. */
  private landings(v: View, k: number): Tags {
    if (this.isByPosition || !grants('a slot, not a row')) return [];
    const { policy } = this.w;
    const slots = this.entry(k).raw.map(
      ({ path }) => path[LIST.length] as number,
    );
    const lists = [...v.ids].flatMap((j) =>
      j < 0 || isIndex(this.entry(j)) || !this.entry(j).had.has(k)
        ? []
        : [this.entry(j).now, this.entry(j).was],
    );
    const tags = [v.list, ...lists].flatMap((rows) => {
      const all = tagsOf(rows, policy);
      return slots.map((slot) => all[slot] ?? '');
    });
    return [...new Set(tags)];
  }
  /** Whether an index write that was taken in at several rows had this cell of one of them. */
  private isStrewn(v: View, { tag, cell }: Thing): boolean {
    return [...v.ids].some(
      (k) =>
        k >= 0 &&
        isIndex(this.entry(k)) &&
        this.changesOf(k).some((d) => overlaps(d.cell, cell)) &&
        this.landings(v, k).length > 1 &&
        this.landings(v, k).includes(tag),
    );
  }
  /**
   * What write `k` made of the rows its author was shown, `at` where an index write lands. With `only`
   * the one place of several an index write names.
   */
  private made(k: number, at?: Tags, only?: number): { was: Rows; next: Rows } {
    return this.once(`made ${k} ${at?.join()} ${only}`, () => {
      const x = this.entry(k);
      const { policy } = this.w;
      if (!isIndex(x))
        return {
          was: rowsOf(x.was, policy),
          next: rowsOf(this.meant(k), policy),
        };
      const was = new Map<string, unknown>();
      const next = new Map<string, unknown>();
      x.raw.forEach(({ path, value }, i) => {
        if (only !== undefined && only !== i) return;
        const [slot, ...rest] = path.slice(LIST.length);
        // where its author had no row it says nothing but the value in it
        const there = get(x.was, slot);
        const row = there === ABSENT && rest.length ? {} : there;
        const tag = at?.[i] ?? `#${slot}`;
        if (row !== ABSENT) was.set(tag, row);
        const made = graft(next.has(tag) ? next.get(tag) : row, rest, value);
        if (made !== ABSENT) next.set(tag, made);
      });
      return { was, next };
    });
  }
  /** What write `k` set, against what its author was shown. */
  changesOf(k: number, at?: Tags): Thing[] {
    return this.once(`changes ${k} ${at?.join()}`, () => {
      const { was, next } = this.made(k, at);
      return thingsOf(next, k).filter((c) => !shows(was, c));
    });
  }
  /** Whether write `k` changed or removed something in the place of `c`. */
  private touches(k: number, c: Thing, at?: Tags): boolean {
    if (this.isByPosition && this.isBirth(k)) return true;
    const places = this.once(`places ${k} ${at?.join()}`, () => {
      const { was, next } = this.made(k, at);
      return [
        ...this.changesOf(k, at),
        ...thingsOf(was, k).filter(
          ({ tag, cell }) => inRows(next, tag, cell) === ABSENT,
        ),
      ];
    });
    return places.some((d) => d.tag === c.tag && overlaps(d.cell, c.cell));
  }
  /** Write `k` changed the place of `c`, had met it, and has something else there. */
  private answers(k: number, c: Thing, at?: Tags): boolean {
    return (
      k >= 0 &&
      k !== c.k &&
      (c.k === START || this.entry(k).saw.has(c.k)) &&
      !shows(this.made(k, at).next, c) &&
      this.touches(k, c, at)
    );
  }
  private pastOf(k: number, at?: Path): Set<number> {
    if (k === START) return new Set([START]);
    const x = this.entry(k);
    if (isIndex(x)) {
      // it says something of its own places alone, and of what its author had put or met there
      const places = at ? [at] : x.raw.map(({ path }) => path);
      const isThere = (j: number): boolean =>
        this.entry(j).raw.some(({ path }) =>
          places.some((place) => place.every((key, i) => path[i] === key)),
        );
      return new Set([...[...x.had].filter(isThere), k]);
    }
    return new Set([START, ...(isAbove(x) ? x.saw : x.had), k]);
  }
  private lineOf(k: number): ReadonlySet<number> {
    return this.once(`line ${k}`, () => {
      if (k === START || isIndex(this.entry(k))) return this.pastOf(k);
      const { isCommit } = this.entry(k);
      const views = isCommit ? [this.inFork(k)] : [this.before(k)];
      // of what its author was shown a commit speaks only where the fork's list is folded with that
      const isFolded = isCommit && !this.nowLost(k);
      if (isFolded) views.push(this.before(k));
      const line = new Set(views.flatMap((v) => this.linesIn(v)));
      if (isFolded) for (const j of this.hiddenIn(k)) line.delete(j);
      return new Set([k, START, ...line]);
    });
  }
  /** What the fork of a commit had and a list hides that its author was shown: nobody took it back. */
  private hiddenIn(k: number): number[] {
    const { policy } = this.w;
    const rows = rowsOf(this.entry(k).sent, policy);
    const mine = rowsOf(this.meant(k), policy);
    const shown = new Set(this.linesIn(this.before(k)));
    const had = this.inFork(k).things.filter((d) => shows(mine, d));
    const left = new Set(had.filter((d) => shows(rows, d)).map((d) => d.k));
    return had.map((d) => d.k).filter((j) => !left.has(j) && !shown.has(j));
  }
  private linesIn(v: View): number[] {
    return this.inForce(v).flatMap((m) => [...m.line]);
  }
  private epochOf(k: number): number {
    const x = this.entry(k);
    const own = x.env.ops[0]?.e;
    if (own !== undefined)
      return listOp(x)?.kind === 'clear' ? own : (listOp(x)?.e ?? own);
    return Math.max(
      0,
      ...[...x.had]
        .filter((j) => x.saw.has(j) || this.entry(j).env.o === x.env.o)
        .map((j) => listOp(this.entry(j))?.e ?? 0),
    );
  }

  /** One write by index has an epoch of its own in each place it writes. */
  private epochIn(v: View, { k, tag, cell }: Thing): number {
    const x = this.entry(k);
    if (!isIndex(x)) return this.epochOf(k);
    const tags = v.at.get(k);
    const at = x.raw.find(
      ({ path }, i) =>
        (!tags || tags[i] === tag) &&
        isUnder(cell, path.slice(LIST.length + 1).join('.')),
    );
    const op = at && x.env.ops.find((o) => keyOf(o.path) === keyOf(at.path));
    return op?.e ?? this.epochOf(k);
  }

  // what is shown

  private sideOf(
    k: number,
    list: unknown,
    lost?: Excuse,
    more: Partial<Held> = {},
  ): Held {
    return {
      k,
      rows: rowsOf(list, this.w.policy),
      tags: tagsOf(list, this.w.policy),
      past: k === NOW ? new Set() : this.pastOf(k),
      line: k === NOW ? new Set() : this.lineOf(k),
      shape: k < 0 ? text(list) : this.shapeOf(k),
      isIndex: false,
      lost,
      ...more,
    };
  }
  view(ids: ReadonlySet<number>, list: unknown): View {
    const { w } = this;
    const own = this.liveAt(ids, LIST_KEY);
    const above = this.above(ids);
    const [top] = own;
    const sides: Held[] = [];
    let instead: View['instead'];
    let shape = '';
    if (top && top.op.kind !== 'clear') {
      if (!Array.isArray(top.op.value))
        instead = { v: top.op.kind === 'delete' ? ABSENT : top.op.value };
      else shape = this.shapeOf(top.k);
      for (const { k, op } of own) {
        const lost: Excuse | undefined =
          op.e < top.op.e
            ? 'an override'
            : op.kind === 'clear'
              ? 'a list over what holds it'
              : k !== top.k &&
                  !(Array.isArray(op.value) && Array.isArray(top.op.value))
                ? 'the later of a list and what is no list'
                : this.isByPosition && this.shapeOf(k) !== shape
                  ? 'another shape'
                  : undefined;
        sides.push(this.sideOf(k, op.value, lost));
      }
      for (const k of above.ks)
        if (k >= 0 && !sides.some((s) => s.k === k))
          sides.push(
            this.sideOf(k, this.meant(k), 'a list over what holds it'),
          );
    } else {
      if (!Array.isArray(above.list)) instead = { v: above.list };
      shape = Array.isArray(above.list) ? text(above.list) : '';
      above.ks.forEach((k, i) =>
        sides.push(
          this.sideOf(
            k,
            k < 0 ? above.list : this.meant(k),
            i ? 'the later of two that hold it' : undefined,
          ),
        ),
      );
      for (const { k, op } of own)
        if (!sides.some((s) => s.k === k))
          sides.push(this.sideOf(k, op.value, 'an override'));
    }
    const length = Array.isArray(list) ? list.length : 0;
    const at = new Map<number, Tags>();
    for (const k of ids)
      if (k >= 0 && isIndex(this.entry(k)))
        at.set(k, this.tagsOfIndex(k, ids, list));
    for (const key of this.indexKeys(ids)) {
      const live = this.liveAt(ids, key);
      for (const { k, op } of live) {
        if (op.kind === 'clear') continue;
        const slot = op.path[LIST.length] as number;
        const i = this.entry(k).raw.findIndex((x) => keyOf(x.path) === key);
        sides.push(
          this.sideOf(
            k,
            null,
            slot >= length
              ? 'a slot, not a row'
              : op.e < live[0].op.e
                ? 'an override'
                : undefined,
            {
              rows: this.made(k, at.get(k), i).next,
              past: this.pastOf(k, op.path),
              line: this.pastOf(k, op.path),
              isIndex: true,
              shape: '',
            },
          ),
        );
      }
    }
    return {
      ids,
      list,
      rows: rowsOf(list, w.policy),
      sides,
      ...(instead ? { instead } : {}),
      shape,
      things: this.thingsIn(ids, shape, at),
      others: this.thingsElsewhere(ids, shape),
      at,
    };
  }
  private thingsElsewhere(ids: Iterable<number>, shape: string): Thing[] {
    if (!this.isByPosition) return [];
    return [...ids].flatMap((k) =>
      k < 0 || isIndex(this.entry(k)) || this.shapeOf(k) === shape
        ? []
        : this.changesOf(k).filter((c) => !this.isAnsweredAsStart(ids, c)),
    );
  }
  /** Who puts a list as it was has values others took back in it: there they are what all started with. */
  private isAnsweredAsStart(ids: Iterable<number>, c: Thing): boolean {
    return (
      this.isBirth(c.k) &&
      [...ids].some(
        (k) =>
          k >= 0 &&
          k !== c.k &&
          !isIndex(this.entry(k)) &&
          !this.entry(k).had.has(c.k) &&
          this.shapeOf(k) === this.shapeOf(c.k) &&
          this.answers(k, { ...c, k: START }),
      )
    );
  }
  private thingsIn(
    ids: Iterable<number>,
    shape: string,
    at: ReadonlyMap<number, Tags>,
  ): Thing[] {
    const { policy, base } = this.w;
    const start = this.isByPosition
      ? shape && (JSON.parse(shape) as unknown)
      : base;
    return [
      ...thingsOf(rowsOf(start, policy), START),
      ...[...ids].flatMap((k) => {
        if (k < 0) return [];
        if (isIndex(this.entry(k))) return this.changesOf(k, at.get(k));
        const isHere =
          !this.isByPosition || (this.shapeOf(k) === shape && !this.isBirth(k));
        return isHere ? this.changesOf(k) : [];
      }),
    ];
  }
  /** What the author of write `k` was shown when it sent. */
  before(k: number): View {
    const x = this.entry(k);
    return this.once(`before ${k}`, () => this.view(x.had, x.now));
  }
  inFork(k: number): View {
    const x = this.entry(k);
    return this.once(`fork ${k}`, () => this.view(x.saw, x.was));
  }
  /** Why what the author of commit `k` was shown is no part of what it writes. */
  private nowLost(k: number): Excuse | undefined {
    const x = this.entry(k);
    if (isAbove(x) || !Array.isArray(this.meant(k)))
      return 'a commit that takes the list away';
    if (!Array.isArray(x.now)) return 'the list was gone';
    return this.isByPosition && this.before(k).shape !== this.shapeOf(k)
      ? 'another shape'
      : undefined;
  }
  /** A commit as what it is: the fork's list as one side, what its author was shown as the other. */
  commit(k: number): View {
    return this.once(`commit ${k}`, () => {
      const x = this.entry(k);
      const { policy } = this.w;
      const before = this.before(k);
      const meant = this.meant(k);
      const list = x.env.ops.length ? x.sent : x.now;
      const e = this.liveAt(x.had, LIST_KEY)[0]?.op.e ?? 0;
      const shape = this.shapeOf(k);
      const mine = this.sideOf(
        k,
        meant,
        e > this.epochOf(k) ? 'an override' : undefined,
        {
          past: new Set([START, ...x.saw, k]),
          line: new Set([START, ...this.linesIn(this.inFork(k)), k]),
        },
      );
      const gone = this.nowLost(k);
      const theirs = this.sideOf(
        NOW,
        x.now,
        gone === 'the list was gone' && !grants(gone) ? undefined : gone,
        {
          past: new Set([START, ...x.had]),
          line: new Set([START, ...this.linesIn(before)]),
          shape: before.shape,
        },
      );
      const ids = new Set([...x.had, k]);
      const { at } = before;
      return {
        ids,
        list,
        rows: rowsOf(list, policy),
        sides: [mine, theirs],
        shape,
        things: this.thingsIn(ids, shape, at),
        others: this.thingsElsewhere(ids, shape),
        at,
      };
    });
  }

  // P1

  /**
   * Who answered `c` of those the author of `m` goes on from, when `m` does not have it. `of` its past:
   * also those it had met whose own list had lost, who wrote over `c` all the same.
   */
  private takers(v: View, m: Held, c: Thing, of = m.line): number[] {
    return shows(m.rows, c)
      ? []
      : [...of].filter(
          (k) =>
            this.isOfShape(v, k, c) &&
            (of !== m.line ||
              c.k < 0 ||
              (k === m.k ? m.line : this.lineOf(k)).has(c.k)) &&
            this.answers(k, c, v.at.get(k)),
        );
  }
  /** By position a slot of another shape is another place. */
  private isOfShape(v: View, k: number, c: Thing): boolean {
    if (!this.isByPosition || k < 0) return true;
    // who replaced what holds the list, or put no list there, spoke of all of it
    if (isAbove(this.entry(k)) || !Array.isArray(this.meant(k))) return true;
    return this.shapeOf(k) === this.homeOf(v, c);
  }
  /** By position: the shape `c` is in. An index write is in the one that lay beneath when it was taken in. */
  private homeOf(v: View, c: Thing): string {
    if (c.k < 0) return v.shape;
    if (!isIndex(this.entry(c.k))) return this.shapeOf(c.k);
    if (this.isLaid(v, c)) return v.shape;
    const by = [...v.ids].find(
      (k) => !isIndex(this.entry(k)) && this.entry(k).had.has(c.k),
    );
    return by === undefined ? v.shape : this.shapeShown(this.entry(by).had);
  }
  private inForce(v: View): Held[] {
    return v.sides.filter((m) => !m.lost);
  }
  private isTaken(v: View, c: Thing): boolean {
    return this.inForce(v).some((m) => this.takers(v, m, c).length > 0);
  }
  private isLaid(v: View, c: Thing): boolean {
    return v.sides.some(
      (m) => m.k === c.k && m.isIndex && !m.lost && shows(m.rows, c),
    );
  }
  /** Whether `d`, in the place of `c`, may show there instead. */
  private isOver(v: View, d: Thing, c: Thing): Over | undefined {
    if (d.k < 0 || d.k === c.k || d.tag !== c.tag) return undefined;
    // that something is a record says nothing of the fields others have in it
    if (!(isRec(d.v) ? isUnder(d.cell, c.cell) : overlaps(d.cell, c.cell)))
      return undefined;
    if (isRec(d.v) && isRec(c.v)) return undefined;
    if (c.k === START) return 'a later one';
    const [x, y] = [this.entry(d.k), this.entry(c.k)];
    const [a, b] = [this.epochIn(v, d), this.epochIn(v, c)];
    if (isLaterIn(x.env, a, y.env, b)) return 'a later one';
    if (this.isLaid(v, d) && grants('laid over')) return 'laid over';
    if (isIndex(y) && !this.isLaid(v, c) && grants('an epoch that ended')) {
      const by = [...v.ids].filter(
        (k) => !isIndex(this.entry(k)) && this.entry(k).had.has(c.k),
      );
      const ended = Math.min(b, ...by.map((k) => this.epochOf(k)));
      if (isLaterIn(x.env, a, y.env, ended)) return 'an epoch that ended';
    }
    return undefined;
  }
  private over(v: View, c: Thing): Thing[] {
    return v.things.filter((d) => shows(v.rows, d) && this.isOver(v, d, c));
  }
  /** Whether `c` is of the list as it was put there whole, which is not the list that shows. */
  private isOfAnotherList(v: View, c: Thing): boolean {
    if (this.isByPosition || (c.k >= 0 && !isAbove(this.entry(c.k))))
      return false;
    const of = c.k < 0 ? text(this.w.base) : this.shapeOf(c.k);
    return of !== v.shape && grants('another list');
  }

  /** What became of `c`, which somebody wrote or everybody started with. */
  fateOf(v: View, c: Thing, trail: ReadonlySet<string> = new Set()): Found {
    if (this.isByPosition && v.shape && this.homeOf(v, c) !== v.shape)
      return this.lostTo('another shape');
    if (shows(v.rows, c)) return { why: 'shown' };
    const id = text([c.k, c.tag, c.cell]);
    if (trail.has(id)) return {};
    const next = new Set([...trail, id]);
    const over = this.over(v, c);
    const good = over.filter((d) => !this.isTaken(v, d));
    if (good.length) return { why: this.isOver(v, good[0], c), by: good };
    const here = this.inForce(v);
    const carriers = here.filter((m) => m.past.has(c.k) && shows(m.rows, c));
    const takers = here.filter((m) => this.takers(v, m, c, m.past).length > 0);
    if (takers.length) {
      // whose list lacks what is around it had met it, but that stays: then so does this, or another edit
      const isWithout = (m: Held): boolean =>
        around(c).some(
          (place) =>
            isRec(inRows(v.rows, c.tag, place)) &&
            !isRec(inRows(m.rows, c.tag, place)),
        );
      const isBare = !v.things.some(
        (d) =>
          (d.k >= 0 || c.k < 0) &&
          d.tag === c.tag &&
          (isUnder(d.cell, c.cell) ||
            (!isRec(d.v) && isUnder(c.cell, d.cell))) &&
          shows(v.rows, d),
      );
      if (!(carriers.length && isBare && takers.every(isWithout)))
        return { why: 'answered' };
      const went = this.wentAt(v, c, here, carriers, next);
      return went.why ? went : { bad: 'a start value over' };
    }
    // who took it back is out of sight too, and nobody whose list is in force was shown it
    if (
      c.k >= 0 &&
      !here.some((m) => m.line.has(c.k)) &&
      [...v.ids].some(
        (k) => this.isOfShape(v, k, c) && this.answers(k, c, v.at.get(k)),
      )
    )
      return { why: 'answered' };
    for (const met of [
      v.sides.filter((m) => m.past.has(c.k)),
      v.sides.filter((m) => m.line.has(c.k)),
    ])
      if (met.length && met.every((m) => m.lost))
        return this.lostTo(met[0].lost as Excuse);
    if (this.isStandoff(v, c))
      return { why: 'each had met what the other shows' };
    if (!carriers.length && this.isUnderCommit(v, c))
      return { why: 'its own list under a commit' };
    const isNew = (m: Held): boolean =>
      !m.isIndex && !m.past.has(c.k) && !m.rows.has(c.tag);
    if (!v.rows.has(c.tag) && this.isOfAnotherList(v, c))
      if (here.some(isNew) || !here[0]?.rows.has(c.tag))
        return { why: 'another list' };
    const went = this.wentAt(v, c, here, carriers, next);
    if (went.why) return went;
    const isSlot =
      c.k >= 0 && isIndex(this.entry(c.k))
        ? this.landings(v, c.k).length > 1
        : !!c.cell && this.isStrewn(v, c);
    if (isSlot) return { why: 'a slot, not a row' };
    // where its author's record was hidden another one stood there: then its fields tell where it went
    const within = v.things.filter(
      (d) =>
        d.k === c.k &&
        d.tag === c.tag &&
        d.cell !== c.cell &&
        isUnder(d.cell, c.cell),
    );
    const [field] = within.map((d) => this.fateOf(v, d, next));
    if (
      isRec(c.v) &&
      !went.bad &&
      !here.some((m) => m.line.has(c.k)) &&
      field?.why &&
      within.every((d) => this.fateOf(v, d, next).why)
    )
      return field;
    return went.bad ? went : { bad: over.length ? 'came back over' : 'lost' };
  }
  /** Whether all that stands in the place of `c` is met by somebody else in force who shows another. */
  private isStandoff(v: View, c: Thing): boolean {
    const here = this.inForce(v).filter((m) => !m.isIndex);
    const there = here.map((m) =>
      this.thereIn(v, m, c).filter((d) => d.k >= 0),
    );
    const isMet = (d: Thing): boolean =>
      here.some(
        (j, i) => there[i].length > 0 && j.past.has(d.k) && !shows(j.rows, d),
      );
    return (
      there.flat().some((d) => d.k === c.k) &&
      there.flat().every(isMet) &&
      // a fork that changed nothing there puts nothing back
      !here.some((m) => m.k === NOW) &&
      grants('each had met what the other shows')
    );
  }
  private lostTo(why: Excuse): Found {
    return grants(why) ? { why } : { bad: 'lost' };
  }
  /** Somebody had met `c` and was not shown it any more: then it is where what they were shown is. */
  private wentAt(
    v: View,
    c: Thing,
    here: readonly Held[],
    carriers: readonly Held[],
    trail: ReadonlySet<string>,
  ): Found {
    let bad: string | undefined;
    const stillIn = (why?: Fate): string =>
      `lost, though a list in force has it, by "${why}"`;
    for (const m of here) {
      if (m.isIndex || m.k === START || !m.past.has(c.k)) continue;
      const seen = this.seenBy(v, m, c);
      if (!seen) continue;
      const { why, by, of = why } = this.fateOf(seen, c);
      // the fork of a commit does not bring back what was lost since. Any other list in force that
      // still has it is one nobody took it from
      const isLeft = carriers.some((x) => m.k !== NOW || x !== v.sides[0]);
      if (by) {
        const there = by.filter((d) => shows(v.rows, d));
        // what lay over it may be no later than it, but is taken in by now
        if (there.some((d) => !this.isBack(v, d)))
          return why === 'a later one'
            ? { why: 'went with a later one' }
            : { why, by };
        const gone = by
          .filter((d) => !there.includes(d))
          .map((d) => this.fateOf(v, d, trail));
        if (
          gone.some((x) => x.why) ||
          (there.length && why === 'a later one')
        ) {
          const name = isLeft
            ? 'went with a later one, though a list has it'
            : 'went with a later one';
          if (grants(name)) return { why: name };
          if (isLeft) bad ??= stillIn('went with a later one');
        }
        bad ??= gone.find((x) => x.bad)?.bad;
        if (isLeft) bad ??= stillIn('went with a later one');
      } else if (why === 'answered') {
        if (m.k === NOW && !isLeft) return { why };
      } else if (why && why !== 'shown') {
        if (!isLeft) {
          const is = why === UP_TO ? why : of;
          if (grants('stays lost')) return { why: 'stays lost', of: is };
        } else if ([why, of].includes(UP_TO) || this.isUpTo(m, c))
          return { why: UP_TO, of };
        else if (of === 'each had met what the other shows') return { why: of };
        else if (
          (of === 'went with a later one' ||
            of === 'went with a later one, though a list has it') &&
          grants('went with a later one, though a list has it')
        )
          return { why: 'went with a later one, though a list has it' };
        else bad ??= stillIn(of);
      }
    }
    return { bad };
  }
  /** `seen` says up to when for an origin: with a later write of it, `m` says this one was met as well. */
  private isUpTo(m: Held, c: Thing): boolean {
    if (c.k < 0 || !grants('up to a later write')) return false;
    const isFolded = m.k >= 0 && this.entry(m.k).isCommit && !this.nowLost(m.k);
    // a commit had it in its fork, and it may be hidden in what its author was shown
    const isShown =
      m.line.has(c.k) &&
      !(isFolded && !this.linesIn(this.before(m.k)).includes(c.k));
    if (isShown) return false;
    const { o, t } = this.entry(c.k).env;
    return [...m.line].some(
      (k) => k >= 0 && this.entry(k).env.o === o && this.entry(k).env.t > t,
    );
  }
  private seenBy(v: View, m: Held, c: Thing): View | undefined {
    if (m.k === NOW) return this.before(v.sides[0].k);
    const x = this.entry(m.k);
    if (x.isCommit && !isAbove(x) && v !== this.commit(m.k))
      return shows(rowsOf(x.now, this.w.policy), c)
        ? this.commit(m.k)
        : this.before(m.k);
    return x.isCommit ? this.inFork(m.k) : this.before(m.k);
  }
  /** OPEN in the header: a register keeps one write of an author, also one its fork had not met. */
  private isUnderCommit(v: View, c: Thing): boolean {
    return (
      grants('its own list under a commit') &&
      [...v.ids].some((k) => {
        const x = this.entry(k);
        return (
          x.isCommit &&
          isAbove(x) &&
          [...x.had].some(
            (j) =>
              !x.saw.has(j) &&
              this.entry(j).env.o === x.env.o &&
              (j === c.k || this.entry(j).had.has(c.k)),
          )
        );
      })
    );
  }

  // P2

  /** Why `t` may show though the author of `m` had taken it back, or nothing. */
  private mayShow(v: View, m: Held, t: Thing): Excuse | undefined {
    const here = this.inForce(v);
    const [top] = here;
    const isKept = here.some((s) => s !== m && shows(s.rows, t));
    const stays = around(t).some(
      (place) =>
        !isRec(inRows(m.rows, t.tag, place)) &&
        v.things.some(
          (d) =>
            d.k >= 0 &&
            d.tag === t.tag &&
            isUnder(d.cell, place) &&
            !m.line.has(d.k) &&
            shows(v.rows, d) &&
            !this.isTaken(v, d),
        ),
    );
    if (isKept && stays && grants('kept as those had it who kept it'))
      return 'kept as those had it who kept it';
    const there = this.thereIn(v, m, t);
    if (there.length && there.every((d) => this.isStandoff(v, d)))
      return 'each had met what the other shows';
    if (
      m.shape &&
      m.shape !== v.shape &&
      !m.isIndex &&
      this.isBareIn(v, top, t)
    )
      return 'another list';
    // a fork still has what was lost since: who took this back in there lost it too
    const [mine, theirs] = v.sides;
    if (theirs?.k === NOW && m === mine && grants('stays lost'))
      if (!this.takers(v, m, t).includes(m.k) && shows(theirs.rows, t))
        if (!this.isBack(this.before(m.k), t)) return 'stays lost';
    return undefined;
  }
  /** With lists of two names the later one tells of what stands as it was put there. */
  private isBareIn(v: View, top: Held | undefined, t: Thing): boolean {
    return (
      !this.isByPosition &&
      grants('another list') &&
      !!top &&
      shows(top.rows, t) &&
      (t.k < 0 || isAbove(this.entry(t.k)))
    );
  }
  /** Whether all that those who took `t` back have there is gone itself, each for a reason of its own. */
  private isLeftOver(v: View, t: Thing): boolean {
    if (!grants('what is left when the rest went')) return false;
    return this.inForce(v)
      .filter((m) => this.takers(v, m, t).length && !this.mayShow(v, m, t))
      .every((m) => {
        const there = this.thereIn(v, m, t).map((d) => this.fateOf(v, d).why);
        return (
          there.length > 0 &&
          there.every((why) => why && (t.k < 0 || why === 'a later one'))
        );
      });
  }
  /** What side `m` has in the place of `t`. */
  private thereIn(v: View, m: Held, t: Thing): Thing[] {
    return v.things.filter(
      (d) =>
        d.tag === t.tag &&
        (isUnder(d.cell, t.cell) || (!isRec(d.v) && isUnder(t.cell, d.cell))) &&
        shows(m.rows, d),
    );
  }
  private isBack(v: View, t: Thing): Held | undefined {
    return this.inForce(v).find(
      (m) => this.takers(v, m, t).length > 0 && !this.mayShow(v, m, t),
    );
  }

  // the laws

  /** A commit that an override stands over is sent all the same, unless what it changed is there. */
  isLeftOut(k: number): boolean {
    const { had, now } = this.entry(k);
    const [top] = this.liveAt(had, LIST_KEY);
    const rows = rowsOf(now, this.w.policy);
    return (
      !!top &&
      top.op.e > this.epochOf(k) &&
      !(this.isByPosition && this.isBirth(k)) &&
      this.changesOf(k).some((c) => !shows(rows, c))
    );
  }
  /**
   * What only the fork of a commit still had and did not write: an edit that was lost since does not come
   * back with it, unless the fork wrote in a row or a record that was gone, or its author had met what
   * shows there now and was shown this instead.
   */
  private broughtBack(v: View): string[] {
    const [mine, theirs] = v.sides;
    if (theirs?.k !== NOW || theirs.lost || mine.lost) return [];
    if (mine.shape !== theirs.shape) return [];
    const own = v.things.filter((d) => d.k === mine.k);
    return thingsOf(v.rows, START).flatMap((c) => {
      if (isRec(c.v) || shows(theirs.rows, c)) return [];
      const isOwn = own.some(
        (d) => d.tag === c.tag && overlaps(d.cell, c.cell),
      );
      const isWith = around(c).some(
        (place) =>
          !isRec(inRows(theirs.rows, c.tag, place)) &&
          own.some((d) => d.tag === c.tag && isUnder(d.cell, place)),
      );
      const isMet = this.thereIn(v, theirs, c).some(
        (d) => d.k >= 0 && mine.past.has(d.k),
      );
      return isOwn || isWith || isMet
        ? []
        : [`brought back: row ${c.tag} ${c.cell}`];
    });
  }

  /** Every law a list breaks for somebody who took in what `v` says. */
  broken(v: View): string[] {
    const say = (what: string, { k, tag, cell }: Thing): string =>
      `${what}: write ${k}, row ${tag} ${cell}`;
    const lost = (things: readonly Thing[]): string[] =>
      things.flatMap((c) => {
        const { bad } = this.fateOf(v, c);
        return bad ? [say(bad, c)] : [];
      });
    if (v.instead)
      return same(v.list, v.instead.v)
        ? lost([...v.things, ...v.others].filter((c) => c.k >= 0))
        : [`shows ${text(v.list)} where the list is gone`];
    if (!Array.isArray(v.list)) return ['shows no list'];
    const double = this.doubled(v);
    const isSingle = ({ tag }: Pick<Thing, 'tag'>): boolean =>
      !double.has(tag.split('~')[0]);
    const out: string[] = this.misplaced(v);
    for (const [key, isWhole] of double)
      if (!isWhole) out.push(`shows no side's rows of key ${key}`);
    out.push(...lost(v.things.filter(isSingle)), ...lost(v.others));
    for (const c of thingsOf(v.rows, START)) {
      if (!isSingle(c)) continue;
      const from = v.things.filter(
        (t) => t.tag === c.tag && t.cell === c.cell && shows(v.rows, t),
      );
      // a record is there with whatever may show in it
      const isIn = (d: Thing): boolean =>
        d.tag === c.tag &&
        d.cell !== c.cell &&
        isUnder(d.cell, c.cell) &&
        shows(v.rows, d) &&
        !this.isBack(v, d);
      const isLanded = (): boolean =>
        [...v.ids].some(
          (k) =>
            k >= 0 &&
            isIndex(this.entry(k)) &&
            this.entry(k).raw.some(({ value }) => same(value, c.v)) &&
            this.landings(v, k).includes(c.tag),
        );
      if (!from.length) {
        if (!isLanded()) out.push(say('nobody wrote', c));
      } else if (isRec(c.v) && v.things.some(isIn)) continue;
      else if (
        from.every((t) => this.isBack(v, t)) &&
        !from.some((t) => this.isLeftOver(v, t)) &&
        !(c.cell && this.isStrewn(v, c))
      )
        out.push(say('came back', from[0]));
    }
    out.push(...this.broughtBack(v));
    return out;
  }
  /** Keys some side has more often than another, and whether what shows is one side's rows of it. */
  private doubled(v: View): Map<string, boolean> {
    const out = new Map<string, boolean>();
    if (this.isByPosition || !grants('two rows with one key')) return out;
    const lists = [...this.inForce(v).filter((m) => !m.isIndex), v];
    const rowsWith = (rows: Rows, key: string): unknown[] =>
      [...rows].flatMap(([tag, row]) =>
        tag.split('~')[0] === key ? [row] : [],
      );
    const keys = lists.flatMap(({ rows }) =>
      [...rows.keys()].flatMap((tag) => {
        const [key, n] = tag.split('~');
        return n ? [key] : [];
      }),
    );
    for (const key of keys) {
      const all = lists.map(({ rows }) => rowsWith(rows, key));
      if (new Set(all.map((rows) => rows.length)).size < 2) continue;
      // the side with the latest edit in them shows all of them
      const edits = v.things.filter(
        (c) => c.k >= 0 && c.tag.split('~')[0] === key,
      );
      const last = edits.find((c) =>
        edits.every(
          (d) =>
            d.k === c.k ||
            this.isOver(v, c, { ...d, tag: c.tag, cell: c.cell }),
        ),
      );
      const isIn = (rows: readonly unknown[]): boolean =>
        !last || rows.some((row) => same(inRow(row, last.cell), last.v));
      out.set(
        key,
        all.slice(0, -1).some((rows) => same(rows, all.at(-1)) && isIn(rows)),
      );
    }
    return out;
  }
  /** By identity the rows stand as in the list that wins, and a change of order is lost only to a later list. */
  private misplaced(v: View): string[] {
    if (this.isByPosition) return [];
    const lists = this.inForce(v).filter((m) => !m.isIndex);
    const got = [...v.rows.keys()];
    const isAs = (tags: readonly string[]): boolean =>
      same(
        tags.filter((x) => got.includes(x)),
        got.filter((x) => tags.includes(x)),
      );
    const [top] = lists;
    if (!top || lists.every((m) => !isAs(m.tags)))
      return ['shows the rows in an order nobody had'];
    if (!isAs(top.tags))
      return ['shows the rows in the order of an earlier list'];
    if (grants('a later order')) return [];
    const isMoved = (k: number): boolean => {
      if (k < 0 || isIndex(this.entry(k))) return false;
      const { was, next } = this.made(k);
      const [a, b] = [was, next].map((rows) => [...rows.keys()]);
      return !same(
        a.filter((x) => next.has(x)),
        b.filter((x) => was.has(x)),
      );
    };
    return lists
      .slice(1)
      .filter(
        (m) =>
          !isAs(m.tags) &&
          [...m.past].some((k) => !top.past.has(k) && isMoved(k)),
      )
      .map((m) => `the order of write ${m.k} is lost`);
  }
}

const lawsOf = new WeakMap<World, { laws: Laws; at: string }>();
const lawsFor = (w: World): Laws => {
  // a history that is still being written, or excuses that are withheld, are looked at anew
  const at = `${w.log.length} ${[...withheld].join()}`;
  let kept = lawsOf.get(w);
  if (kept?.at !== at) lawsOf.set(w, (kept = { laws: new Laws(w), at }));
  return kept.laws;
};

/**
 * P1 and P2 over the writes `ids`, against the list `shown` to somebody who took in exactly those.
 * Knows no stamp: only who had met what, and what each author meant and sent. Which writes a register
 * still holds it works out from what they cite, and says so when `reader` holds others.
 *
 * It asks of every value somebody wrote or everybody started with, and of every record: is it there? If
 * not, one of these must be so: a later one is in its place; somebody whose list is in force had met it
 * and wrote or removed in that very place; or an excuse. Of all that is there it asks: did somebody write
 * it, and did nobody whose list is in force take it back? By position it speaks of the slots of one
 * shape, by identity of rows by their key.
 */
export const breaks = (
  w: World,
  ids: ReadonlySet<number>,
  shown: unknown,
  reader: Replica,
): string | null => breaksAll(w, ids, shown, reader)[0] ?? null;

const breaksAll = (
  w: World,
  ids: ReadonlySet<number>,
  shown: unknown,
  reader: Replica,
): string[] => {
  const laws = lawsFor(w);
  const wrote = new Set([...ids].filter((k) => w.log[k].env.ops.length));
  const [held, live] = [
    reader.live(LIST_KEY).map((s) => [s.o, s.t]),
    laws.liveAt(wrote, LIST_KEY).map(({ k }) => {
      const { o, t } = w.log[k].env;
      return [o, t];
    }),
  ];
  return [
    ...(same(held, live) ? [] : ['the register holds other writes']),
    ...laws.broken(laws.view(wrote, shown)),
  ];
};

/** What is said of one write, against what its author's replica held. */
const breaksAt = (w: World, k: number): string | null => {
  const x = w.log[k];
  const { env, sent, now, isCommit } = x;
  const laws = lawsFor(w);
  const fault = faultOf(env);
  if (fault) return `is refused: ${fault}`;
  const meant = meantBy(x.raw);
  const ofFold = (): string | null => {
    const [first] = laws.broken(laws.commit(k));
    return first ? `is not what its fork and its author had, ${first}` : null;
  };
  if (!env.ops.length) {
    if (!isCommit) return 'wrote nothing';
    if (laws.isLeftOut(k)) return 'was left out';
    return Array.isArray(now) && Array.isArray(meant)
      ? ofFold()
      : same(now, meant)
        ? null
        : 'was left out';
  }
  const op = listOp(x);
  if (!op || op.kind === 'clear') return null;
  const raised = [...x.had].some((j) => (listOp(w.log[j])?.e ?? 0) > op.e);
  if (raised) {
    const { e, st, cites } = op;
    if (!isCommit || [...x.saw].some((j) => (listOp(w.log[j])?.e ?? 0) > e))
      return 'went under an override';
    if (!same(sent, meant === ABSENT ? null : meant))
      return 'sent another list than its fork held, beneath an override';
    const length = Array.isArray(sent) ? sent.length : 0;
    const own: Dot = { o: env.o, t: env.t, e };
    const named = [...cites, ...(st ? readStamps(st, own, length).seen : [])];
    const isMet = ([o, t]: Cite): boolean =>
      (o === env.o && t === env.t) ||
      [...x.saw].some((j) => w.log[j].env.o === o && w.log[j].env.t === t);
    if (!named.every(isMet))
      return 'answered for what its fork had not met, beneath an override';
    // on its author, and on somebody who took in all that was written before it
    for (const ids of [[...x.had], [...w.log.keys()].slice(0, k)]) {
      const [before, after] = [ids, [...ids, k]].map((all) =>
        replicaOf(w, all).list(),
      );
      if (!same(before, after))
        return 'lost, and changed the list all the same';
    }
    return null;
  }
  const isWhole = !isCommit || !Array.isArray(now) || !Array.isArray(meant);
  if (isWhole && !same(sent, meant === ABSENT ? null : meant))
    return 'sent another list';
  if (!Array.isArray(meant)) return null;
  // the name is a hash of what the list held at its last change of shape: this asks what is sent, not why
  if (w.policy.by === 'position' && !w.old)
    if (op.st?.base !== nameOf(JSON.parse(laws.shapeOf(k)) as unknown))
      return 'has a wrong name';
  return isCommit ? ofFold() : null;
};

/** Every law broken anywhere in a history, not only the first. */
export const judgeAll = (w: World): string[] => {
  const out: string[] = [];
  for (const [k, x] of w.log.entries()) {
    const say = (found: string[]): void =>
      found.forEach((what) => out.push(`before write ${k}, ${what}`));
    say(breaksAll(w, x.saw, x.was, replicaOf(w, x.saw)));
    if (x.isCommit) say(breaksAll(w, x.had, x.now, replicaOf(w, x.had)));
    const bad = breaksAt(w, k);
    if (bad) out.push(`write ${k} ${bad}`);
  }
  const end = finalOf(w);
  return [...out, ...breaksAll(w, new Set(w.log.keys()), end.list(), end)];
};

/** The laws for the end of a history, for every write, and for what each author was shown. */
export const judge = (w: World): string | null => {
  for (const [k, x] of w.log.entries()) {
    const found =
      breaks(w, x.saw, x.was, replicaOf(w, x.saw)) ??
      (x.isCommit ? breaks(w, x.had, x.now, replicaOf(w, x.had)) : null);
    if (found) return `before write ${k}, ${found}`;
    const bad = breaksAt(w, k);
    if (bad) return `write ${k} ${bad}`;
  }
  const end = finalOf(w);
  return breaks(w, new Set(w.log.keys()), end.list(), end);
};

/** With edits of whole fields only: every field holds its latest write, said without any fold. */
export const latest = (w: World): unknown => {
  const rows = structuredClone(w.base) as Rec[];
  const stamps = new Map<string, Dot>();
  for (const { env, was, raw } of w.log)
    (raw[0].value as Rec[]).forEach((row, i) => {
      for (const [f, v] of Object.entries(row)) {
        const d: Dot = { o: env.o, t: env.t, e: 0 };
        if (same(v, get((was as unknown[])[i], f))) continue;
        const before = stamps.get(`${i}.${f}`);
        if (before && later(before, d) > 0) continue;
        stamps.set(`${i}.${f}`, d);
        rows[i] = { ...rows[i], [f]: v };
      }
    });
  return rows;
};

export const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Three replicas fed in their own order, with duplicates, snapshots of each other and collections. */
export const differs = (w: World, seed: number): string | null => {
  const r = rng(seed);
  const want = finalOf(w);
  const sure = text([want.list(), want.shown()?.marks.base]);
  const reps = [0, 1, 2].map((i) => ({
    r: new Replica(`r${i}`, w.policy, root(w.base), w.old),
    took: new Set<number>(),
    done: new Map<string, number>(),
  }));
  const inOrder = r() < 0.7;
  const left = reps.map(() => [...w.log.keys()]);
  for (let guard = 0; left.some((l) => l.length) && guard < 500; guard++) {
    const i = Math.floor(r() * 3);
    const me = reps[i];
    const x = r();
    if (x < 0.1 && me.took.size) {
      const { env } = w.log[[...me.took][Math.floor(r() * me.took.size)]];
      // what was collected is not taken in again: a store drops a version it has
      if (!inOrder || (me.done.get(env.o) ?? -1) < env.t) me.r.ingest(env);
    } else if (x < 0.25 && inOrder) me.r.settle(me.done);
    else if (x < 0.33) {
      const from = reps[(i + 1) % 3];
      if (![...me.took].every((k) => from.took.has(k))) continue;
      me.r = new Replica(`r${i}`, w.policy, root(w.base), w.old);
      me.r.load(JSON.parse(from.r.save()) as ReturnType<Replica['state']>);
      me.took = new Set(from.took);
      me.done = new Map(from.done);
      left[i] = [...left[(i + 1) % 3]];
    } else if (left[i].length) {
      const open = inOrder
        ? left[i].filter((k, _, all) =>
            all.every((j) => j >= k || w.log[j].env.o !== w.log[k].env.o),
          )
        : left[i];
      const k = open[Math.floor(r() * open.length)];
      left[i] = left[i].filter((j) => j !== k);
      me.r.ingest(w.log[k].env);
      me.took.add(k);
      meet(me.done, w.log[k].env.o, w.log[k].env.t);
    }
  }
  for (const { r: rep, done } of reps) {
    if (inOrder) rep.settle(done);
    const got = text([rep.list(), rep.shown()?.marks.base]);
    if (got !== sure)
      return `a replica shows ${got}, the whole set gives ${sure}`;
  }
  return null;
};

export type Mix = {
  readonly policy: Policy;
  readonly shapes?: boolean;
  readonly forks?: boolean;
  readonly bumps?: boolean;
  readonly index?: boolean;
  /** Rows hold an array, and index writes go into it. */
  readonly inner?: boolean;
  /** Lists deleted, replaced by a plain value or with their parent, and set again. */
  readonly whole?: boolean;
  readonly max?: number;
  /**
   * Many page loads, each an origin of its own, that are at most two writes behind each other. `away`:
   * one person writes early, is gone, and comes back at the end with writes from then. `two away`: two
   * of them, who meanwhile see each other.
   */
  readonly many?: 'here' | 'away' | 'two away';
};
const FIELDS = ['a', 'b', 'p.x', 'p.y'];
const startRows = (n: number): Rec[] =>
  Array.from({ length: n }, (_, i) => ({
    id: i,
    a: 0,
    b: 0,
    p: { x: 0, y: 0 },
  }));

export const randomSteps = (
  seed: number,
  mix: Mix,
): { base: Rec[]; steps: Step[] } => {
  const r = rng(seed);
  const int = (n: number): number => Math.floor(r() * n);
  const origins = 3 + int(2);
  const count = mix.many ? 14 + int(10) : 4 + int((mix.max ?? 9) - 3);
  const steps: Step[] = [];
  const some = (n: number, p: number): number[] =>
    Array.from({ length: n }, (_, i) => i).filter(() => r() < p);
  const isAway = r() < 0.4;
  const act = (): Act => {
    const x = r();
    const field = FIELDS[int(FIELDS.length)];
    const slot = int(4);
    const on = (
      change: (rows: unknown[], i: number, n: number) => unknown,
    ): Act =>
      list((rows, n) =>
        rows.length ? change(rows, slot % rows.length, n) : rows,
      );
    if (mix.inner && x < 0.35)
      return (doc, n) => {
        const rows = listOf(doc);
        const i = Array.isArray(rows) ? slot % Math.max(1, rows.length) : 0;
        const xs = get(get(rows, i), 'xs');
        if (!Array.isArray(xs)) return at(i, 'xs', [n, n])(doc, n);
        return x < 0.08
          ? at(i, 'xs', [n, 0])(doc, n)
          : [{ path: [...LIST, i, 'xs', slot % 2], value: n }];
      };
    if (mix.index && x < 0.2)
      return (doc, n) => {
        const rows = listOf(doc) as unknown[];
        return [
          { path: [...LIST, slot % Math.max(1, rows.length), 'a'], value: n },
        ];
      };
    if (mix.whole && x < 0.16) {
      if (x < 0.05) return raw(LIST, ABSENT);
      if (x < 0.07) return raw(LIST, 'none');
      const fresh = (n: number): Rec[] =>
        [n, n + 1000].map((v) => ({ id: v, a: v, b: v, p: { x: v, y: v } }));
      if (x < 0.12)
        return (_, n) => [{ path: ['box'], value: { list: fresh(n) } }];
      return (doc, n) => [
        { path: LIST, value: Array.isArray(listOf(doc)) ? [] : fresh(n) },
      ];
    }
    if (x > 0.9)
      return on(
        (rows, i) => ((rows[i] = put(rows[i], ['p', 'x'], ABSENT)), rows),
      );
    if (x > 0.84)
      return on((rows, i, n) => ((rows[i] = put(rows[i], ['p'], n)), rows));
    if (mix.shapes) {
      if (x < 0.32)
        return list((rows, n) => [
          ...rows.slice(0, slot),
          { id: n, a: n, b: n, p: { x: n, y: n } },
          ...rows.slice(slot),
        ]);
      if (x < 0.46) return on((rows, i) => rows.filter((_, j) => j !== i));
      if (x < 0.52)
        return on((rows, i) => [...rows.slice(i), ...rows.slice(0, i)]);
    }
    return on(
      (rows, i, n) => ((rows[i] = put(rows[i], field.split('.'), n)), rows),
    );
  };
  if (mix.many) {
    const goes = mix.many === 'here' ? count : 1 + int(3);
    const back = mix.many === 'here' ? count : count - 1 - int(3);
    const gone =
      mix.many === 'two away' ? [0, 1] : mix.many === 'away' ? [0] : [];
    const page = [0, 1, 2, 3].map((p) => `${'ABCD'[p]}0`);
    let pages = 0;
    for (let k = 0; k < count; k++) {
      const isBack = k >= back;
      const p = isBack
        ? gone[int(gone.length)]
        : k < goes
          ? int(4)
          : gone.length + int(4 - gone.length);
      // who is away keeps its page; the others load it anew half of the time
      if (!isBack && r() < 0.5) page[p] = `${'ABCD'[p]}${++pages}`;
      const upTo = isBack ? goes : k - int(3);
      const saw = Array.from({ length: k }, (_, i) => i).filter(
        (i) => i < upTo || (isBack && i >= back && r() < 0.7),
      );
      const start = int(k + 1);
      steps.push({
        by: page[p],
        saw,
        act: act(),
        ...(mix.bumps && r() < 0.1 ? { bump: true } : {}),
        ...(mix.forks && r() < 0.25
          ? { fork: saw.filter((i) => i < start) }
          : {}),
      });
    }
    return { base: startRows(3 + int(4)), steps };
  }
  for (let k = 0; k < count; k++) {
    const o = int(origins);
    const saw = isAway && o === 0 ? [] : some(k, 0.4);
    steps.push({
      by: 'ABCD'[o],
      saw,
      act: act(),
      ...(mix.bumps && r() < 0.15 ? { bump: true } : {}),
      ...(mix.forks && r() < 0.3 ? { fork: saw.filter(() => r() < 0.5) } : {}),
    });
  }
  const base = startRows(2 + int(2));
  return {
    base: mix.inner ? base.map((row) => ({ ...row, xs: [0, 0] })) : base,
    steps,
  };
};
export const randomWorld = (seed: number, mix: Mix): World => {
  const { base, steps } = randomSteps(seed, mix);
  // an index write needs a row, and a write that changes nothing is none
  return play(mix.policy, base, steps);
};

export const MIXES: Readonly<Record<string, Mix>> = {
  'edits by position': { policy: POSITION },
  'edits by identity': { policy: BY_ID },
  'shapes by position': { policy: POSITION, shapes: true },
  'rows by identity': { policy: BY_ID, shapes: true },
  'forks by position': { policy: POSITION, forks: true, shapes: true },
  'forks by identity': { policy: BY_ID, forks: true, shapes: true },
  'overrides by position': { policy: POSITION, bumps: true, shapes: true },
  'overrides by identity': {
    policy: BY_ID,
    bumps: true,
    shapes: true,
    forks: true,
  },
  'index writes by position': { policy: POSITION, index: true },
  'commits by position': { policy: POSITION, forks: true },
  'commits by identity': { policy: BY_ID, forks: true },
  'index writes by identity': { policy: BY_ID, index: true },
  'index writes, overrides and commits by position': {
    policy: POSITION,
    index: true,
    bumps: true,
    forks: true,
  },
  'index writes, overrides and commits by identity': {
    policy: BY_ID,
    index: true,
    bumps: true,
    forks: true,
  },
  'whole lists by position': {
    policy: POSITION,
    whole: true,
    shapes: true,
    forks: true,
  },
  'whole lists by identity': {
    policy: BY_ID,
    whole: true,
    shapes: true,
    forks: true,
  },
};

// ---------------------------------------------------------------- checks

const add: Merge = (a, m, t) =>
  isRec(a) && isRec(m) && isRec(t)
    ? {
        ...(mergeThree(a, m, t) as Rec),
        n: Number(m['n']) + Number(t['n']) - Number(a['n']),
      }
    : m;
export const COUNTS: Policy = {
  ...BY_ID,
  by: 'identity',
  id: (row) => get(row, 'id'),
  item: add,
};
export const plus = (i: number): Act =>
  list(
    (rows) => (
      (rows[i] = put(rows[i], ['n'], Number(get(rows[i], 'n')) + 1)),
      rows
    ),
  );
export const by = (
  o: string,
  saw: readonly number[],
  act: Act,
  more: Partial<Step> = {},
): Step => ({ by: o, saw, act, ...more });
export const ab = (n: number): Rec[] =>
  Array.from({ length: n }, (_, id) => ({ id, a: 0, b: 0 }));

export type Case = readonly [string, Policy, unknown, readonly Step[], unknown];
/** A row or a record that stays though somebody removed it, and an edit in it that the remover had met. */
export const STAYS: readonly Case[] = [
  [
    'a row that stays for one edit has the other edit too, though its remover knew that one',
    BY_ID,
    ab(2),
    [
      by('A', [], at(0, 'a')),
      by('E', [0], at(0, 'b')),
      by('D', [0], drop(0)),
      by('C', [], at(1, 'b')),
    ],
    [
      { id: 0, a: 100, b: 101 },
      { id: 1, a: 0, b: 103 },
    ],
  ],
  ...[POSITION, BY_ID].map((policy): Case => [
    `a record that stays for one edit has the other edit too, by ${policy.by}`,
    policy,
    startRows(2),
    [
      by('A', [], at(0, 'p.y')),
      by('E', [0], at(0, 'p.x')),
      by('D', [0], at(0, 'p', ABSENT)),
      by('C', [], at(1, 'b')),
    ],
    [
      { id: 0, a: 0, b: 0, p: { x: 101, y: 100 } },
      { id: 1, a: 0, b: 103, p: { x: 0, y: 0 } },
    ],
  ]),
  [
    'in a row that stays, a removed field gives way to an edit its remover had not met',
    BY_ID,
    ab(1),
    [
      by('A', [], at(0, 'a')),
      by('E', [0], at(0, 'b')),
      by('D', [0], drop(0)),
      by('C', [], at(0, 'a', ABSENT)),
    ],
    [{ id: 0, a: 100, b: 101 }],
  ],
];

const putIn = (i: number, id: number): Act =>
  list((rows) => [...rows.slice(0, i), { id }, ...rows.slice(i)]);
const none: Act = list(() => []);

/**
 * An edit somebody had taken in while something else showed there. Their next write does not answer for
 * it: a list in force still has it, so it stays.
 */
export const HIDDEN: readonly Case[] = [
  [
    'an edit in another shape',
    POSITION,
    ab(1),
    [
      by('C', [], at(0, 'b')),
      by('C', [0], at(0, 'p')),
      by('A', [], at(0, 'a')),
      by('A', [2], putIn(1, 7)),
      by('B', [2], at(0, 'b')),
      by('C', [0, 1, 2, 3], at(0, 'p')),
    ],
    [{ id: 0, a: 102, b: 104, p: 105 }],
  ],
  [
    'an edit beside a row that is put in and taken out again',
    POSITION,
    ab(2),
    [
      by('A', [], at(0, 'a')),
      by('B', [], putIn(0, 7)),
      by('D', [1], drop(0)),
      by('B', [0, 1], putIn(0, 8)),
      by('A', [0], at(1, 'b')),
      by('B', [0, 1, 2, 3], at(1, 'a')),
    ],
    [
      { id: 0, a: 100, b: 0 },
      { id: 1, a: 105, b: 104 },
    ],
  ],
  [
    'an edit under an override',
    BY_ID,
    ab(1),
    [
      by('C', [], at(0, 'a')),
      by('B', [], at(0, 'b'), { bump: true }),
      by('C', [0], at(0, 'p'), { bump: true }),
      by('D', [0, 1], putIn(1, 7)),
    ],
    [{ id: 0, a: 100, b: 101, p: 102 }, { id: 7 }],
  ],
  [
    'a row under an override, for who then removes every other',
    BY_ID,
    ab(1),
    [
      by('B', [], putIn(1, 7)),
      by('B', [0], at(0, 'p'), { bump: true }),
      by('A', [], at(0, 'a'), { bump: true }),
      by('A', [0, 2], none),
    ],
    [{ id: 0, a: 0, b: 0, p: 101 }, { id: 7 }],
  ],
  [
    'a row under an override that emptied the list',
    BY_ID,
    ab(1),
    [
      by('C', [], putIn(0, 7)),
      by('D', [], none, { bump: true }),
      by('C', [0], putIn(2, 8), { bump: true }),
      by('A', [0, 1], putIn(0, 9)),
    ],
    [{ id: 7 }, { id: 8 }, { id: 9 }],
  ],
  [
    'a row under an override its author made before the fork is committed',
    BY_ID,
    ab(1),
    [
      by('A', [], putIn(1, 7)),
      by('B', [], at(0, 'a'), { bump: true }),
      by('A', [0], at(0, 'p'), { bump: true }),
      by('B', [0, 1], at(0, 'b'), { fork: [0] }),
    ],
    [{ id: 0, a: 101, b: 103, p: 102 }, { id: 7 }],
  ],
  [
    'an edit under a delete',
    BY_ID,
    ab(1),
    [
      by('B', [], at(0, 'a')),
      by('C', [], raw(LIST, ABSENT)),
      by('B', [0], putIn(1, 7)),
      by('C', [0, 1], none),
    ],
    [{ id: 0, a: 100, b: 0 }, { id: 7 }],
  ],
  [
    'a row the fork of a commit that takes the list away was not shown',
    BY_ID,
    ab(1),
    [
      by('A', [], putIn(1, 7)),
      by('A', [0], at(0, 'a')),
      by('C', [0], raw(LIST, ABSENT), { fork: [] }),
      by('C', [0, 2], none),
    ],
    [{ id: 0, a: 101, b: 0 }, { id: 7 }],
  ],
  [
    'an edit in a row that no override touched',
    BY_ID,
    ab(2),
    [
      by('B', [], at(1, 'a')),
      by('C', [], at(0, 'b'), { bump: true }),
      by('D', [0], at(0, 'a'), { bump: true }),
      by('A', [0, 1], putIn(2, 7)),
    ],
    [{ id: 0, a: 102, b: 101 }, { id: 1, a: 100, b: 0 }, { id: 7 }],
  ],
  [
    'an edit beside two commits over another shape',
    POSITION,
    [{ id: 0 }],
    [
      by('C', [], at(0, 'a')),
      by('C', [0], putIn(0, 7)),
      by('C', [0, 1], at(0, 'p'), { fork: [0] }),
      by('B', [0, 1], at(0, 'p'), { fork: [] }),
    ],
    [{ id: 0, a: 100, p: 102 }],
  ],
  [
    'a row under a value that is no list',
    BY_ID,
    ab(1),
    [
      by('B', [], putIn(1, 7)),
      by('D', [], raw(LIST, 'none')),
      by('A', [0, 1], raw(LIST, [])),
      by('B', [0], putIn(2, 8)),
    ],
    [{ id: 0, a: 0, b: 0 }, { id: 7 }, { id: 8 }],
  ],
];

/** Histories with their end said by hand. */
export const CASES: readonly Case[] = [
  [
    'two quick edits beside a later edit of a colleague',
    POSITION,
    [0, 0, 0],
    [
      by('A', [], at(0, '')),
      by('A', [], at(2, '')),
      by('B', [], at(1, '')),
      by('B', [], at(1, '')),
    ],
    [100, 103, 101],
  ],
  [
    'a value taken back by who saw it stays away',
    POSITION,
    [0, 0, 0],
    [
      by('A', [], at(0, '')),
      by('A', [], at(2, '')),
      by('B', [0], at(0, '', 0)),
      by('B', [], at(1, '')),
    ],
    [0, 103, 101],
  ],
  [
    'a move is a new shape: the later array stays whole',
    POSITION,
    [1, 2, 3],
    [
      by(
        'A',
        [],
        list((r) => [r[1], r[0], r[2]]),
      ),
      by('B', [], at(0, '')),
    ],
    [101, 2, 3],
  ],
  [
    'two new arrays by identity',
    BY_ID,
    null,
    [
      by('A', [], raw(LIST, [{ id: 1, a: 1 }])),
      by('B', [], raw(LIST, [{ id: 2, a: 2 }])),
    ],
    [
      { id: 2, a: 2 },
      { id: 1, a: 1 },
    ],
  ],
  [
    'a row that went with a deleted list stays away',
    BY_ID,
    ab(2),
    [
      by('A', [], at(1, 'a')),
      by('C', [0], at(0, 'b')),
      by('B', [0], raw(LIST, ABSENT)),
      by('B', [], raw(LIST, ab(1))),
    ],
    ab(1),
  ],
  [
    'a row that went with a replaced parent stays away',
    BY_ID,
    ab(2),
    [
      by('A', [], at(1, 'a')),
      by('C', [0], at(0, 'b')),
      by('B', [0], raw(['box'], { list: ab(1) })),
      by('B', [], at(0, 'a')),
      by('B', [], at(0, 'a')),
    ],
    [{ id: 0, a: 104, b: 101 }],
  ],
  [
    'two rows with one key, one removed beside an edit',
    BY_ID,
    [
      { id: 5, a: 0 },
      { id: 5, a: 1 },
    ],
    [by('A', [], drop(0)), by('B', [], at(1, 'a'))],
    [
      { id: 5, a: 0 },
      { id: 5, a: 101 },
    ],
  ],
  [
    'a written key is a removed and an added row',
    BY_ID,
    ab(1),
    [by('A', [], at(0, 'id', 7)), by('B', [], at(0, 'a'))],
    [
      { id: 0, a: 101, b: 0 },
      { id: 7, a: 0, b: 0 },
    ],
  ],
  [
    'an array inside a row is one field',
    BY_ID,
    [{ id: 0, t: [1, 2] }],
    [by('A', [], at(0, 't', [9, 2])), by('B', [], at(0, 't', [1, 9]))],
    [{ id: 0, t: [1, 9] }],
  ],
  [
    'a row function adds what both did, and an earlier field stays',
    COUNTS,
    [{ id: 0, n: 0, m: 0 }],
    [
      by('A', [], at(0, 'm')),
      by('A', [], plus(0)),
      by('B', [], plus(0)),
      by('B', [], plus(0)),
      by('B', [], plus(0)),
    ],
    [{ id: 0, n: 4, m: 100 }],
  ],
  [
    "a row made by the function is its next author's",
    COUNTS,
    [
      { id: 0, n: 0 },
      { id: 1, n: 0 },
    ],
    [
      by('A', [], plus(0)),
      by('B', [], plus(0)),
      by('C', [0, 1], plus(1)),
      by('D', [1], plus(1)),
      by('D', [], plus(1)),
      by('D', [], plus(1)),
    ],
    [
      { id: 0, n: 2 },
      { id: 1, n: 4 },
    ],
  ],
  [
    'a field an override set beats a plain write that a later override carries',
    POSITION,
    ab(1),
    [
      by('B', [], at(0, 'a'), { bump: true }),
      by('A', [], at(0, 'a')),
      by('A', [], at(0, 'a')),
      by('D', [2], at(0, 'b'), { bump: true }),
    ],
    [{ id: 0, a: 100, b: 103 }],
  ],
  [
    'a removed field takes the edit it knew with it, not a lower one it did not',
    BY_ID,
    ab(2),
    [
      by('C', [], at(0, 'a')),
      by('B', [0], at(1, 'b')),
      by('C', [], at(0, 'a', ABSENT)),
      by('A', [], at(0, 'a')),
    ],
    [
      { id: 0, a: 103, b: 0 },
      { id: 1, a: 0, b: 101 },
    ],
  ],
  [
    'a record in place of a value: an edit nobody had met beats one that value had replaced',
    POSITION,
    [{ id: 0, p: { x: 0, y: 0 } }],
    [
      by('D', [], at(0, 'p.y')),
      by('C', [0], at(0, 'p')),
      by('A', [], at(0, 'p.y')),
      by('D', [], at(0, 'p.x')),
      by('D', [], at(0, 'p.x')),
    ],
    [{ id: 0, p: { x: 104, y: 102 } }],
  ],
  [
    'two people each took back the edit they knew',
    BY_ID,
    ab(2),
    [
      by('A', [], at(1, 'a')),
      by('B', [], at(1, 'b')),
      by('C', [0], drop(1)),
      by('D', [1], drop(1)),
      by('A', [], at(0, 'a')),
      by('B', [], at(0, 'b')),
    ],
    [{ id: 0, a: 104, b: 105 }],
  ],
  [
    'a commit beside an own row that a colleague has edited since',
    BY_ID,
    ab(3),
    [
      by('A', [], at(2, 'a')),
      by(
        'C',
        [],
        list((rows, n) => [...rows, { id: n, a: n, b: n }]),
      ),
      by('A', [1], at(3, 'a')),
      by('C', [2], at(1, 'b'), { fork: [] }),
    ],
    [
      { id: 0, a: 0, b: 0 },
      { id: 1, a: 0, b: 103 },
      { id: 2, a: 100, b: 0 },
      { id: 101, a: 102, b: 101 },
    ],
  ],
  [
    'a commit brings what it changed into the array as it is by now',
    POSITION,
    ab(2),
    [
      by('A', [], at(0, 'a')),
      by('B', [0], at(0, 'b')),
      by('A', [], at(1, 'a')),
      by('B', [0, 2], at(1, 'b'), { fork: [0] }),
      by('A', [3], at(0, 'a')),
    ],
    [
      { id: 0, a: 104, b: 101 },
      { id: 1, a: 102, b: 103 },
    ],
  ],
  [
    'a commit in an old shape: its array stays whole',
    POSITION,
    ab(2),
    [by('A', [], drop(0)), by('B', [0], at(1, 'b'), { fork: [] })],
    [
      { id: 0, a: 0, b: 0 },
      { id: 1, a: 0, b: 101 },
    ],
  ],
  [
    'a commit beneath an override its fork had not met is sent, and loses',
    BY_ID,
    ab(1),
    [
      by('A', [], at(0, 'a'), { bump: true }),
      by('B', [0], at(0, 'b'), { fork: [] }),
    ],
    [{ id: 0, a: 100, b: 0 }],
  ],
  [
    'a commit that loses takes no override beneath the list away',
    BY_ID,
    ab(1),
    [
      by('B', [], raw([...LIST, 0, 'a'], 100), { bump: true }),
      by('A', [], at(0, 'b'), { bump: true }),
      by('B', [0, 1], at(0, 'b'), { fork: [0] }),
    ],
    [{ id: 0, a: 100, b: 101 }],
  ],
  [
    'a commit that loses takes no index write beneath the list away',
    BY_ID,
    ab(1),
    [
      by('B', [], raw([...LIST, 0, 'a'], 100)),
      by('A', [], at(0, 'b'), { bump: true }),
      by('B', [0, 1], at(0, 'b'), { fork: [0] }),
    ],
    [{ id: 0, a: 100, b: 101 }],
  ],
  [
    'an override made in a fork takes the places it changed and leaves the rest',
    BY_ID,
    ab(1),
    [
      by('A', [], at(0, 'a')),
      by('A', [], at(0, 'b')),
      by('B', [0, 1], at(0, 'a'), { fork: [], bump: true }),
    ],
    [{ id: 0, a: 102, b: 101 }],
  ],
  [
    'a commit removes the row, but not one somebody has edited since',
    BY_ID,
    ab(3),
    [
      by('A', [], at(1, 'a')),
      by('B', [0], (doc, n) => [...drop(0)(doc, n)], { fork: [] }),
      by('B', [], drop(0), { fork: [] }),
      by(
        'C',
        [2],
        list((r) => r.slice(2)),
        { fork: [] },
      ),
    ],
    [
      { id: 2, a: 0, b: 0 },
      { id: 1, a: 100, b: 0 },
    ],
  ],
  [
    'a list deleted meanwhile comes back with the commit',
    BY_ID,
    ab(2),
    [by('A', [], raw(LIST, ABSENT)), by('B', [0], at(0, 'a'), { fork: [] })],
    [
      { id: 0, a: 101, b: 0 },
      { id: 1, a: 0, b: 0 },
    ],
  ],
  [
    'a commit that deletes the list takes what was edited meanwhile with it',
    BY_ID,
    ab(2),
    [
      by('A', [], at(0, 'a')),
      by('B', [0], raw(LIST, ABSENT), { fork: [] }),
      by('B', [], raw(LIST, ab(1))),
    ],
    ab(1),
  ],
  [
    'a row function counts what a fork did once',
    COUNTS,
    [{ id: 0, n: 0 }],
    [
      by('A', [], plus(0)),
      by('B', [], plus(0)),
      by('C', [0, 1], plus(0), { fork: [0] }),
      by('C', [], plus(0)),
      by('A', [], plus(0)),
    ],
    [{ id: 0, n: 5 }],
  ],
  [
    'a row function keeps what both changed in a record within the row',
    COUNTS,
    [{ id: 0, n: 0, p: { x: 0, y: 0 } }],
    [
      by('A', [], at(0, 'p.x')),
      by('A', [0], plus(0)),
      by('B', [], at(0, 'p.y')),
      by('B', [2], plus(0)),
    ],
    [{ id: 0, n: 2, p: { x: 100, y: 102 } }],
  ],
  [
    'a row function is not asked for a row that all have and one changed',
    COUNTS,
    [{ id: 1, n: 0 }],
    [
      by('C', [], putIn(0, 7)),
      by('A', [0], at(0, 'a')),
      by('A', [0, 1], at(1, 'a')),
      by('B', [0], at(1, 'b')),
    ],
    [
      { id: 7, a: 101 },
      { id: 1, n: 0, a: 102, b: 103 },
    ],
  ],
  [
    'nor for a row two of three have, one of them with a change',
    COUNTS,
    [{ id: 1, n: 0 }],
    [
      by('C', [], plus(0)),
      by('A', [0], at(0, 'a')),
      by('B', [0], at(0, 'b')),
      by('D', [], plus(0)),
    ],
    [{ id: 1, n: 2, a: 101, b: 102 }],
  ],
  [
    'a field removed before a row function is asked stays out',
    COUNTS,
    [
      { id: 0, n: 0, x: 10 },
      { id: 1, n: 0 },
    ],
    [
      by('A', [], at(0, 'x', ABSENT)),
      by('B', [0], plus(0)),
      by('C', [], at(1, 'y', 5)),
      by('C', [2], plus(0)),
    ],
    [
      { id: 0, n: 2 },
      { id: 1, n: 0, y: 5 },
    ],
  ],
  [
    'two rows put in with one key are folded field by field, and no function is asked',
    COUNTS,
    [{ id: 0, n: 0 }],
    [
      by(
        'A',
        [],
        list((rows) => [...rows, { id: 9, n: 1, a: 100 }]),
      ),
      by(
        'B',
        [],
        list((rows) => [...rows, { id: 9, n: 1, b: 200 }]),
      ),
    ],
    [
      { id: 0, n: 0 },
      { id: 9, n: 1, a: 100, b: 200 },
    ],
  ],
  [
    'a commit removes a row that a row function had made',
    COUNTS,
    [
      { id: 0, n: 0 },
      { id: 1, n: 0 },
    ],
    [
      by('A', [], plus(0)),
      by('B', [], plus(0)),
      by('C', [0, 1], drop(0), { fork: [0, 1] }),
    ],
    [{ id: 1, n: 0 }],
  ],
  [
    'a commit whose epoch was replaced since',
    BY_ID,
    ab(2),
    [
      by('A', [], at(0, 'a'), { bump: true }),
      by('A', [], at(1, 'a')),
      by('B', [0, 1], at(1, 'b'), { fork: [0] }),
    ],
    [
      { id: 0, a: 100, b: 0 },
      { id: 1, a: 101, b: 102 },
    ],
  ],
  [
    'what lies over an edit that a fork still had and did not touch',
    BY_ID,
    ab(1),
    [
      by('D', [], at(0, 'b')),
      by('B', [], at(0, 'b')),
      by('D', [0], drop(0)),
      by('B', [1], at(0, 'a')),
      by('D', [0, 1, 2, 3], at(0, 'a'), { fork: [0, 1, 3] }),
    ],
    [{ id: 0, a: 104, b: 101 }],
  ],
  ...STAYS,
  ...HIDDEN,
  [
    'a row function has the edits of a row that stays, also one its remover knew',
    COUNTS,
    [
      { id: 0, n: 0, m: 0 },
      { id: 1, n: 0, m: 0 },
    ],
    [
      by('A', [], at(0, 'm')),
      by('B', [], plus(0)),
      by('C', [], plus(0)),
      by('D', [0], drop(0)),
      by('E', [0], at(1, 'm')),
    ],
    [
      { id: 0, n: 2, m: 100 },
      { id: 1, n: 0, m: 104 },
    ],
  ],
  [
    'one write by index at two epochs keeps both',
    BY_ID,
    [{ id: 0, a: 0, b: 0 }],
    [
      by('E', [], raw([...LIST, 0, 'a'], 1), { bump: true }),
      by(
        'C',
        [],
        list(() => [{ id: 0, a: 50, b: 50 }]),
        { bump: true },
      ),
      by('A', [0], () => [
        { path: [...LIST, 0, 'a'], value: 2 },
        { path: [...LIST, 0, 'b'], value: 2 },
      ]),
      by(
        'B',
        [0, 2],
        list((r) => [...r, { id: 1 }]),
        { bump: true },
      ),
    ],
    [{ id: 0, a: 2, b: 50 }, { id: 1 }],
  ],
  [
    'a row a row function made stays out for who had met all its writers, also when passed on',
    COUNTS,
    ab(2).map((row) => ({ ...row, n: 0 })),
    [
      by('A', [], plus(0)),
      by('B', [], plus(0)),
      by('C', [0, 1], plus(1)),
      by('D', [0, 1], drop(0)),
    ],
    [{ id: 1, a: 0, b: 0, n: 1 }],
  ],
  [
    'it stays for who had met one of them, with what both counted',
    COUNTS,
    ab(2).map((row) => ({ ...row, n: 0 })),
    [
      by('A', [], plus(0)),
      by('B', [], plus(0)),
      by('C', [0, 1], plus(1)),
      by('D', [0], drop(0)),
    ],
    [
      { id: 1, a: 0, b: 0, n: 1 },
      { id: 0, a: 0, b: 0, n: 2 },
    ],
  ],
  [
    'who changes a row of several writes has it alone, and who had met only that takes it out',
    COUNTS,
    ab(2).map((row) => ({ ...row, n: 0 })),
    [
      by('A', [], plus(0)),
      by('B', [], plus(0)),
      by('C', [0, 1], at(0, 'a')),
      by('D', [2], plus(1)),
      by('E', [2], drop(0)),
    ],
    [{ id: 1, a: 0, b: 0, n: 1 }],
  ],
  [
    'an index write in an array within a row stands on the field that holds it',
    BY_ID,
    [{ id: 0, x: [0], y: [0] }],
    [
      by('A', [], raw([...LIST, 0, 'y', 0], 1)),
      by('B', [], at(0, 'x', [2])),
      by('C', [], raw([...LIST, 0, 'x', 0], 1)),
      by(
        'D',
        [0, 2],
        list((r) => [...r, { id: 2 }]),
      ),
    ],
    [{ id: 0, x: [1], y: [1] }, { id: 2 }],
  ],
  [
    'who removed a field has met every index write there, also one that did not show',
    POSITION,
    ab(2),
    [
      by('A', [], raw([...LIST, 0, 'a'], 100)),
      by('B', [], raw([...LIST, 0, 'a'], 101)),
      by('D', [0], at(1, 'b')),
      by('C', [0, 1], at(0, 'a', ABSENT)),
    ],
    [
      { id: 0, b: 0 },
      { id: 1, a: 0, b: 102 },
    ],
  ],
  [
    'in a row that stays, who removed a field still answers the edit of it that was known',
    BY_ID,
    startRows(1),
    [
      by('A', [], at(0, 'a')),
      by('A', [], at(0, 'p.x')),
      by('C', [], at(0, 'p.x')),
      by('B', [1], at(0, 'p.x', ABSENT)),
      by('E', [1], at(0, 'b')),
      by('D', [0], drop(0)),
    ],
    [{ id: 0, a: 100, b: 104, p: { x: 102, y: 0 } }],
  ],
];
export const caseFails = ([
  ,
  policy,
  base,
  steps,
  want,
]: (typeof CASES)[number]): string | null => {
  const w = play(policy, base, steps);
  const refused = w.log.map((x) => faultOf(x.env)).find((x) => x);
  const got = finalOf(w).list();
  // the laws tell rows apart by their id, need values that are new in every write, and know no index
  // write in an array within a row
  const isPlain =
    !(policy.by === 'identity' && policy.item) &&
    (!Array.isArray(base) ||
      base.every(
        (row) => isRec(row) && !Object.values(row).some(Array.isArray),
      ));
  return (
    refused ??
    (same(got, want) ? null : `shows ${text(got)}`) ??
    (isPlain ? judge(w) : null) ??
    differs(w, 7)
  );
};

/** Every history of `n` writes by three origins over two fields, each a new value or a flip. */
export const everyHistory = (
  n: number,
  policy: Policy,
  each: (w: World) => void,
): number => {
  let count = 0;
  const base = [
    { id: 0, a: 0 },
    { id: 1, a: 0 },
  ];
  const go = (steps: Step[], used: number): void => {
    if (steps.length === n) {
      count++;
      each(play(policy, base, steps));
      return;
    }
    for (let o = 0; o <= Math.min(used, 2); o++)
      for (let bits = 0; bits < 1 << steps.length; bits++) {
        const saw = steps.flatMap((_, i) => ((bits >> i) & 1 ? [i] : []));
        // sets that only leave out what comes along anyway are one history
        if (
          steps.some(
            (s, i) =>
              !saw.includes(i) &&
              saw.some(
                (j) =>
                  j > i && (steps[j].saw.includes(i) || steps[j].by === s.by),
              ),
          )
        )
          continue;
        for (const act of [at(0, 'a'), at(1, 'a'), flip(0, 'a'), flip(1, 'a')])
          go([...steps, { by: 'ABC'[o], saw, act }], Math.max(used, o + 1));
      }
  };
  go([], 0);
  return count;
};

export const firstBreak = (
  mix: Mix,
  from: number,
  to: number,
): string | null => {
  for (let seed = from; seed < to; seed++) {
    const w = randomWorld(seed, mix);
    const found = judge(w) ?? differs(w, seed);
    if (found) return `seed ${seed}: ${found}`;
  }
  return null;
};
export const sweep = (from: number, to: number): string | null => {
  for (const [name, mix] of Object.entries(MIXES)) {
    const found = firstBreak(mix, from, to);
    if (found) return `${name}, ${found}`;
  }
  return null;
};

export const small = (n: number, policy: Policy) => {
  let wrong = 0;
  let wrongToday = 0;
  let todayWasRight = 0;
  const count = everyHistory(n, policy, (w) => {
    const want = latest(w);
    const isWrong = !same(finalOf(w).list(), want);
    if (isWrong) wrong++;
    if (flaws.size) return;
    const old = play(
      policy,
      w.base,
      w.log.map((x, i) => ({
        by: x.env.o,
        saw: [...x.saw],
        act: () => w.log[i].raw,
      })),
      true,
    );
    if (same(finalOf(old).list(), want)) todayWasRight += Number(isWrong);
    else wrongToday++;
  });
  return { count, wrong, wrongToday, todayWasRight };
};

/** A cut between the start of a fork and its commit, with edits of whole fields only. */
const cutFails = (seed: number, policy: Policy): string | null => {
  const { base, steps } = randomSteps(seed, { policy, bumps: true });
  const w = play(policy, base, steps.slice(0, 4));
  const r = rng(seed);
  const fork = replicaOf(w, closed(w.log, r() < 0.5 ? [0] : [1]), 'F');
  const start = fork.list() as Rec[];
  const before = finalOf(w);
  const [a, b] = [before.cut('A'), before.cut('F')];
  if (!same(a.list(), before.list())) return 'the cut shows something else';
  const edit = (n: number): Raw => {
    const rows = structuredClone(a.list()) as Rec[];
    rows[Math.floor(r() * rows.length)]['ab'[n % 2]] = 200 + n;
    return { path: LIST, value: rows };
  };
  for (let n = 0; n < 3; n++) {
    const env = a.write([edit(n)]);
    if (n === 0 && env.ops[0].st?.seen)
      return 'a write after the cut names the past';
    b.ingest(env);
  }
  const now = b.list() as Rec[];
  const meant = structuredClone(start);
  const at = Math.floor(r() * meant.length);
  meant[at]['b'] = 300;
  const env = b.write([{ path: LIST, value: meant }], { fork });
  a.ingest(env);
  const want = now.map((row, i) => (i === at ? { ...row, b: 300 } : row));
  return (
    faultOf(env) ??
    ([a, b].every((x) => same(x.list(), want))
      ? null
      : `seed ${seed} shows ${text(b.list())}, not ${text(want)}`)
  );
};
export const cutsFail = (): string | null => {
  for (let seed = 1; seed < 200; seed++)
    for (const policy of [POSITION, BY_ID]) {
      const found = cutFails(seed, policy);
      if (found) return found;
    }
  return null;
};

export const PLANTS: readonly string[] = [
  'a fork keeps its stamps over a cut',
  'stamps without epoch',
  'lowest stamp wins',
  'seen is not sent',
  'absence always wins',
  'absence never wins',
  'one side must have met all',
  'one stamp per row',
  'shape is not looked at',
  'item: the ancestor is not mended',
  'item: only the fields of the row are mended',
  'item: a removed field is no part of the ancestor',
  'item: a row put in anew is asked for',
  'item: a mixed row keeps a stamp',
  'item: what both have is a change of each',
  'two rows with one key are always paired in order',
  'stamps are not copied',
  'a write claims every field',
  'a new array claims no row',
  'a move is no new shape',
  'a new shape keeps its name',
  'a snapshot leaves the stamps out',
  'settle drops what was met',
  'an index write leaves no stamp',
  'the name takes index writes in',
  'a fork is compared with the live document',
  'a delete or a clear forgets what was met',
  'a commit is not folded with what is shown',
  'a commit goes over an override it had not met',
  'a commit that loses clears what is beneath',
  'a commit leaves out what only its author had met',
  'a commit puts back what nobody changed',
  'a mixed row forgets what it is made of',
  'a stamp stands higher than its array',
  'one write stands at one epoch',
  'who passes a mixed row on claims it',
  'an index write in an inner array leaves no stamp',
  'who lacks a place has no say in it',
  'who has no record there has no say in its fields',
  'what stays shows a start value over an edit',
  'who lacks a field has no say in it when the row stays',
  'a met index write is not in what was seen',
  'a list that lost says what was met',
];
/** Faults of the bound of `seen`. The laws hold with any bound, so only a lockstep turns them red. */
export const BOUND_PLANTS = [
  'the oldest stamp is forgotten first',
  'what went a moment ago is forgotten',
  'a commit forgets what its fork had met',
];
/** Which check a planted fault turns red. */
export const caughtBy = (name: string, seeds: number): string | null => {
  flaws.add(name);
  try {
    for (const c of CASES) if (caseFails(c)) return `case: ${c[0]}`;
    return cutsFail() ?? sweep(1, seeds);
  } catch (e) {
    return `raised: ${String(e)}`;
  } finally {
    flaws.clear();
  }
};
