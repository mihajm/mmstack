// ─────────────────────────────────────────────────────────────────────────────
// What a replica does while a transaction is open: a pure model. Nothing here imports the store.
//
// Words. The BASE is what the replica has settled: what its registers fold to, with its own
// published writes. A CHANGE is one write as its author made it: its target (the node written,
// each row on the way by its identity), what was written there, and its CONDITIONS (what its
// author had observed, and a scope's bump and frontier). An INTENT is a change of an open
// transaction, or of one that ended well and is not published yet. The PROJECTION is what the
// document shows. A PLAIN write is one made by no transaction. A RIDER is a plain write that
// waits for a transaction. For any write three things are told apart: whether a document SHOWS
// it, whether it is LIVE in a register, and what the FOLD shows once everything is delivered.
//
// The rules (`RULES` below):
//   1  a write is captured when it is made. While a transaction holds an intent, every write, the
//      transaction's and a plain one alike, is captured at the node written, with its conditions
//      as they are at that moment. A peer's write that an intent hides from the author was not
//      seen: nothing from the first hidden write of that register on is cited. What an older
//      intent at a place hides is hidden under a later one there too. A move hides a peer's move of
//      its row: a change of the list that, read as rule 9 reads one, moves that row. A change that
//      leaves the row among those that keep their order is not hidden by it. A row put in under a
//      key does not hide that a peer has taken out the row it stands over. What was pending when
//      the first intent is made is one plain write
//   2  the projection is the base with the intents on it: each open transaction's intents, in the
//      order they were made (rule 7 has one exception, a plain write that waits), applied to the
//      base at their targets. A row put in, or moved, goes after the nearest of the rows before
//      it that is still there; where none is, it goes to the front. One written after every row that was
//      kept goes to the very end, past what a peer has pushed since
//   3  a peer's write lands in the base at once, and the projection is made again. An intent whose
//      target the base no longer has, or can no longer tell, is detached: it shows nothing, and it
//      waits
//   4  a plain write owns the change it makes. It is applied to the base as that change and
//      published at once, under its author's conditions. It carries nothing of an intent, and
//      leaves out nothing the base holds that its author did not take out. Where it puts a row in a
//      list, or moves one, each row held there is put anew after the rows it is seen after then, but
//      for those that were put or moved there later; so what is appended last stays last. The same
//      when a transaction is published, for what others hold
//   5  a plain write whose target the base has stands over an intent at that target and below it:
//      the intent is gone there. A row put in or taken out under a key is at that key's target,
//      so it stands over an older intent that put the row in, took it out, or edits it. A move is
//      a change at its row's place in the list: it stands over an older move of that row. An intent
//      the document hides is met by its address, each row on the way by its key.
//      ABOVE. Where an intent's value lies above a plain write, the intent takes the written value
//      in too: the write alone, with an empty record for each step on the way that the value
//      lacks. Nothing is copied from the base. A leaf the value had on the way is ended, and is
//      named when its transaction ends well; a gap is not named. A delete, or a move, puts nothing
//      in where the way is missing. Where the intent's own transaction has put something on the
//      way since, that takes the write in, and the older value is left as it is.
//      REMOVALS. A write that puts something below what an intent took out ends that removal, and
//      the removal is named when its transaction ends well; that of a plain write that waits is
//      ended the same way, and is named at once. A delete ends none. A list that is
//      deleted, or that replaces something else than a list, takes the rows put in it and the
//      moves in it along; a list written over a list is a change of it (rule 9).
//      5a A row put in where one was gone: what is held in that one and shown nowhere goes on in this
//      one where this one holds what it was made on. Where something else is there it is over, and
//      is named, but where what it wrote is there; what the same transaction had written is not
//      RIDERS. A plain write at or in what only an intent provides rides with that transaction,
//      the last one that put the place there: it is published after a good end, and dropped at an
//      abort. A plain delete there is taken into the intent's value: it makes nothing ride, and
//      there is nothing to send, or to name after an abort. A plain write is one unit: where a
//      part of it rides, all of it does, and where its parts need several transactions it waits
//      for all of them. It waits for a transaction only while that one still holds something in
//      this document. When nothing it waits for does, it is owed: it is published before anything
//      else that is owed (rule 6), `behind` is true until then, and a later abort takes nothing
//      of it.
//      KEYS. A write that gives a row of a list another key, by its key field or through the list,
//      or a value of a record another name (rule 9), is a RENAME, and while it is held it takes
//      hold of that list, or record. It needs every other transaction that holds something at or in
//      there; a plain one that needs none is a write on the base like any other. Until it is
//      published or dropped every write at or in there, by anyone but the transaction it is of,
//      needs it: that write waits for what the rename waits for, and for the one it is of. A plain
//      write there rides, whatever its target. So what needs it falls with it, at an abort of any
//      of those, and is named.
//      It is one change, in its place in the order: the key field written, or the value under its
//      new name. So a later write finds the row by its new key, the old key is free for another
//      row, a key that is there twice is told by content (rule 10), and what a peer writes in the
//      row under its old key shows in it. Nothing written after it in there ends an older change
//      there, takes the place of one, or is taken into one.
//      Where two transactions need each other so, OWED says who goes first. A row that one puts in
//      under a key the other's rename has yet to free has no place, and is named, with what is in
//      it; a rename that has none takes what needs it with it; and a row put in before the other
//      one gave its key to a second row stands beside that one. Where a value was written over under
//      the name it was given, only the old name goes when the rename is published: the older value is
//      not sent over the newer one. Renamed once more before that, the renames are named
//      SEEN. An intent the author of the write did not see, one that was detached then, is left
//      alone: it waits, and shows again over that write once the base has its target. An intent
//      that the removal of another transaction hides was seen: the same author made both. One in
//      what another transaction has put there and taken out again is detached
//   6  a good end publishes the intents that survive as one envelope: each applied to the base as
//      it is then, each under its own conditions. Inside one register they go as one write: what it
//      cites is what the earliest view of them had seen, its epoch is the highest that any of them
//      had observed, and it is bumped when one of them is. A rider that an intent of the transaction lies in goes in that
//      envelope, before the intent, under its own conditions, and so does a rider that one lies
//      in; the other riders go after it. An intent, or a rider, in a keyed row that is gone is
//      published all the same, whatever else is held: the row is put back as the base had it last under that key, at its last place, with
//      the edit on it, and the fold decides. Where that row has no place for the edit, its author's
//      value is taken from the first step on the way that is gone. A delete of a field is an edit
//      like any other. That is
//      asked only where the row is gone: where the row is there and the place in it is not, the
//      intent is detached. A row its own transaction took out is not put back, and neither is one
//      the write left as its author had it. A removal that finds nothing left to take out is over,
//      unless another transaction still holds what it took out; with no key it is named, for it
//      cannot be told whether the row is gone or has changed. Any other intent that is detached then
//      does not survive, and is named. What the replica itself has published at and below a
//      change's target counts as seen by that change, whatever view its author had, so the one
//      published later stands over it.
//      OWED. A transaction waits for another one that is open while one of its intents, a move and
//      a removal too, has no place on the base with this transaction's own work on it, and the
//      other one's work gives it that place. Of two that ended inside each other the first to end
//      goes first, and what it lacks is named, but for a rider that the value of the second has
//      taken in, which goes out in it; one that only waits for such two goes after them.
//      The end itself sends nothing: the publishing is owed, and runs before the next call that
//      reads the document whole, a write, a receive and a hydrate too. A write made in between is
//      made on the document as it is after it
//      6a A removal of a row, or of a field in one, under which something of a peer was hidden is
//      left out: it stays, with what the peer wrote. So is one under which an older edit of its own
//      transaction hid it. A row its author put in again after that is
//      what they changed between the two, on the row as it is, and so is one put in where a held
//      removal of another intent had taken it out. Otherwise the removal is named
//   7  a later saved change ends the older open intents at its target, by a row's key as in rule
//      5, but only those its author saw. Where an older open intent's value lies above it, that
//      intent takes the saved value in, and where one has taken out what it is in, that removal
//      is ended and named, both as in rule 5. The same holds for a rider, when the rider is
//      published; a rider that is ended so itself is named. Inside one transaction a later write
//      ends the older intents at and below its target when it is made, a detached one too, and a
//      detached removal above it: a transaction has seen everything it wrote. They are superseded:
//      gone, not sent and not named. A row put in stays where a value is written over it that has
//      no other place, as an item with no key: both are sent as one. A move stays when its transaction then takes the moved row
//      out, for other rows may stand after it. A detached plain write that waits for that
//      transaction is not its own: it waits on, and is applied after that write
//   8  an abort removes the transaction's intents and its riders, and emits nothing. A rider that
//      is dropped so is named: the app is told, as it is of an intent that did not survive. What it
//      takes from a transaction that has ended well is named when that one is published
//   9  a whole value written (an array, a record, the root) is read as the change from what its
//      author saw there to what they wrote: rows and keys put in, taken out, changed and moved. A
//      row carried along unchanged is no part of the change. So a plain leaf written where a
//      record or an array was is two things: what was in there is taken out, and the leaf is put
//      in. It stands over every intent in there (rules 5 and 7), and a later write in there ends
//      it as it ends a removal. A record put where a leaf was is put in.
//      A write that takes a keyed row out of a list, or a field out of a record, and with it writes
//      under another key, or name, of the same list, or record, a value that an intent of others
//      had put into what goes out, at the same place in it, is read as that row, or value, under a
//      new key: a rename (KEYS). Of several that go out it is the most alike, the earlier
//      on a tie. A value put into another container is the app's own copy. A transaction that
//      writes a list with a row under another key and nothing of an intent of others in it takes a
//      row out and puts one in: no rename, and a plain row put in under the old key stands over it
//   10 identity. A row is its key where the array has a key field and the key is there once. Its
//      address holds what the replica calls it, too, and that is asked first: so it is met under a
//      key it was given since, and beside another row that a peer has put in under its key.
//      Any other row, one whose key an intent has made stand there twice too, is followed by its
//      content: equal at its place, equal elsewhere, then the changed rows between two known ones.
//      Where as many stand there as before they are paired in order; the base asks for a shared
//      field, a write that is read does not. Otherwise those that share a field are paired, the
//      most alike first, the earlier on a tie, in the order they stand; where old rows times new
//      ones pass `GAP`, in order. The rest are taken out, or put in. A row that left and comes back
//      equal at its index is the same row again; at another index it is not. An address is never
//      an index
//   11 the rest. A scope inside a transaction gives its intents the scope's bump and frontier as
//      their conditions. A frontier keeps with what was applied what was hidden when it was taken:
//      per register, the first write of a peer that an intent hid then. A scope under it cites by
//      that, whatever has ended since. A snapshot is of the base. A hydrate sets the base, and the intents are
//      applied anew; of a write of a third replica that the snapshot lacks nothing is kept, and it
//      is taken when it comes again. A destroy drops the open transactions as an abort does, then
//      publishes what is owed; what is lost by that is named, a rider with it. `holding` is true exactly while an open transaction has a held write in this
//      document, or a plain write waits for its end. `behind` is true from a good end until its intents are published, and while a freed
//      plain write is owed; it is false for a plain write that waits for its own take-up. So while
//      anything is held back, one of the two says so
//   12 with no intent on the document the replica does what it does today
//
// What is named, by its place. An intent detached at its good end; a removal ended by a write
// below it, or a leaf that was in the way of one, when its transaction ends well; a plain write
// that is dropped with a transaction, or ended by a later one. A name is true when it is given:
// what it names does not hold at that place. That a later write replaces the place again does not
// take the name back. Superseded is not lost: an intent, or a rider, that a later write of an
// author who saw it stands over is gone, and is not named, also where that write itself had
// nothing to send or was aborted since.
//
// Choices. The rules above take the first side of each. Each other side is a rule set, and makes a
// named check speak:
//   rows    a row with no key is FOLLOWED by its content; or it is told by PLACE and content, and
//           is detached when they do not agree. Then it can be set aside and told again though no
//           peer touched it, and the write that brought it back counts as hidden (P3: a write its
//           author saw is left uncited)
//   put     an item with no key that its own transaction writes over STANDS where it was put in; or
//           GOES, and the value with it (P9: what was written does not read back)
//   beside  a held row stands beside a row that goes out AS SEEN by who put that there; or AS MADE,
//           and what was appended last shows before an older row that is held (P9)
//   gone    a saved intent in a keyed row that is gone is PUBLISHED; or DROPPED and named (P6: it
//           is not left to the fold)
//   inside  a saved transaction with an intent in what another open one added is OWED; or that
//           intent is LOST and named (P6: it does not wait)
//   removal a write BELOW what an older open transaction took out, made in what another one put
//           there, ENDS the removal, a plain write when it is made and a saved one or a rider when
//           it is published; or the removal STANDS and takes the write with it at its good end (P2
//           and P6: lost to an older write). Below means: a field of a removed record, or of a key
//           taken out of a record, at any depth, and a field of a removed row that has a key. A
//           removed row with no key is never met again, so nothing is below it. A write AT the
//           place, the record set again or the row put in again, is rules 5 and 7. The removal
//           goes whole; the other intents of its transaction stay as they are, and what the
//           removal had itself replaced does not come back. Where that transaction has since put
//           something there that takes the write in, the removal is not ended
//   parts   a plain write of which one part would ride and another would not, or would with another
//           transaction, RIDES WHOLE; or it is SPLIT (P3: it is sent in part); or it goes out WHOLE
//           NOW, and a container the base lacks is made there with the write's own content (P3: it
//           carries a container its author did not make; P2: beside a peer that makes the same one
//           the fold keeps one of the two whole, and what the other held is lost). A part that only
//           takes away what an intent provides makes nothing ride
//   within  inside one transaction a later write ENDS an older intent that is detached; or that
//           intent WAITS and goes on top (P6 and P5: the later value is never sent, never named
//           and not shown)
//   emptied a rider goes OUT once nothing it waits for holds anything; or it WAITS for their ends
//           (P12: it is held back, and neither `holding` nor `behind` says so)
// The other switches (`deep`, `needs`, `clears`, `inRider`, `back`, `met`, `alone`, `moves`,
// `gap`, `carried`, `renamer`, `behindRename`, `riderRow`, `frontier`, `moveHides`, `last`,
// `list`, `ends`, `moot`) hold one sentence of the rules each. Their other sides lose a write, name
// one that is not lost, or show another document than the one written; each has a pinned history.
//
// The promises, each a check with its number in the name of what it reports:
//   P1  nothing an open or aborted transaction authored is ever in an envelope or a register, in
//       any payload, also not inside a larger value. A value the app's own code writes at
//       another place is that write's content
//   P2  an abort emits nothing and moves nothing at a peer; after it, with everything delivered,
//       both replicas show the same content as if the transaction had never run, and every plain
//       write and every peer's write that nobody who saw it wrote over is in it, but for the plain
//       writes that rode, which are named
//   P3  a plain write's envelope changes, against the base it was applied to, exactly what its
//       author changed; it cites exactly what its author saw at its target
//       One that needs no transaction is sent at its take-up
//   P4  a good end's envelope cites, per change, only what that change's author saw; a peer's
//       write it did not see is live beside it afterwards
//   P5  the projection shows every peer's write except at a target an intent writes
//   P6  a transaction is published whole or not at all (detached intents apart, which are named);
//       its envelope changes nothing its author, or one who wrote into it since, did not change;
//       and what its good end showed is not lost to another write of the same replica, unless it lay
//       in what another transaction had put there and that one aborts
//   P7  with no transaction on the document, the replica sends what it sends today
//   P8  after every end, with everything delivered, two replicas show the same document
//   P9  right after a write the document shows what was written
//   P10 publishing what was saved does not change the document
//   P11 what is named did not hold at the places named, and nothing else is named
//   P12 whether a write is held back can be read at every moment from `holding` and `behind`
//
// Where a rule as written leaves a promise unkept, the model follows the rule, and the check
// counts the histories apart by a name of their own; each has a pinned history below:
//   - WAITED    an intent that was detached when a later write was made there shows again over it,
//               and is published over it: the older value of the same user wins (rules 5 and 7).
//               The two are of two transactions, or one of them is a plain write
//   - FIELDS    a write into the record another transaction had put there ends the older removal,
//               and brings back the fields of the record that was taken out, once that one aborts
//   - BESIDE    one write of several registers, a record set again, leaves uncited in all of them
//               what came with a peer's write that an intent hid in one
//   - a plain write that did not see a peer's bump cites nothing of it, and so loses to it
//   - with no key, a write of the whole array that changes how many rows stand between two known
//     ones, and in which a changed row shares no field with the row it was, or is as like another
//     one, or the gap passes `GAP`, cannot be read as an edit: the row goes out as shown, with
//     what an intent put into it (against P1)
// And by the folds, with no transaction needed: two own writes to one array beside a peer's
// concurrent write lose the first (a known defect), the same over three replicas, an array with
// no key keeps one side whole when a length changed, an array beside another kind of value at the
// same place keeps one side whole, and of two writes at one place in a row one stays. A peer's
// write that was hidden comes through at a good end, and can take the place of a write away.
//
// Costs: the rules hold, and the user may be surprised. Pinned below, those marked * with a loss
// that no name tells of:
//   - a plain write at or in what only an intent provides is undone when that transaction aborts.
//     It is named, and not kept
//   - while a transaction holds a rename in a list, an ordinary edit in any row of that list waits
//     for it, and is dropped and named when that is aborted. The same in a record
//   - a row that a transaction gives a new key while a peer edits it shows that edit, and is there
//     twice in the end: under the new key, and with the peer's edit under the old one. Whoever gave
//     the key had not seen the edit, and the fold tells rows by their key
//   - a saved write that waits for another transaction is lost when the page closes with no
//     destroy. An app that wants more than these two keeps a queue of its own, and it can, for
//     `holding` and `behind` tell it when
//   - a removal nobody saw: a value written around what a transaction has taken out takes none of
//     it, so after an abort a record written empty is not empty
//   - the order of rows: a swap of two rows is read as a move of one, which may be the other one;
//     a plain row put in at the end shows, and goes out, before a row that is held there; and a
//     row put after one that its own transaction then takes out goes to the front, also where a
//     peer has put another row there since; a row put after one that is moved again since loses
//     its place too, and one put after a row that another transaction holds elsewhere goes where the
//     base has that row
//   - two transactions at one new place, each written in by the other: what the first to end
//     lacks is named
//   - a row one transaction took out is put back by a later saved write of another one in it, and
//     what a saved removal found gone already comes back with a later write of a peer
//   - a saved edit of what another open transaction had put there is lost with that one's abort,
//     and is named
//   * a saved edit whose row was gone is sent, with the row; a later saved removal of all it is in,
//     whose author did not see it, takes it out again
//   * a write in a row that the whole list of an older intent lacks is not taken into that list,
//     and is gone when the list is saved
//   * an edit in what an aborted transaction had put there is gone when a later write of its own
//     transaction stands over the place
//
// NON-COVERAGE (what this model leaves out; each needs the real store or an argument):
//   - whatever raises, and who is told: no subscriber, clock or fold here runs code of its own
//   - how a write is caught at its node, signals, reactivity, the reference a value keeps
//   - an array inside a row: it has no key and is compared like any other array, but no history
//     here makes one; an array as the root
//   - a write into a row that an array inside an older intent's value lacks is only counted
//   - keys written at random on both sides are judged by the weaker law of `World.weakly` alone:
//     which of two rows under one key the fold keeps, and in what order, is not judged there
//   - a fold of the app's own, a policy on a leaf, a key that is a function and not a field
//   - the order of a record's keys; the order of rows after an abort is counted, not promised
//   - a page that closes with no destroy while a saved transaction is owed: what is owed is gone
//   - what grows while something is held: the places of rows the base no longer has, until nothing
//     is held; the names given, until the app has read them
//   - a seed (it is the snapshot of the base sent whole), the log, retention, gaps and resumes: an
//     envelope that comes out of order for its origin does not occur, across origins any order does
//   - a limit on the ops of one envelope; the cost of applying the intents anew
//   - two plain writes in one tick beside an intent: they go out as two envelopes, today as one
// ─────────────────────────────────────────────────────────────────────────────

// ── values ──────────────────────────────────────────────────────────────────

export type Leaf = string | number | boolean | null;
export type Val = Leaf | Rec | readonly Val[];
export interface Rec {
  readonly [key: string]: Val;
}
export const ABSENT = Symbol('absent');
export type Slot = Val | typeof ABSENT;

export const isArr = (v: unknown): v is readonly Val[] => Array.isArray(v);
export const isRec = (v: unknown): v is Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
export const slot = (r: Rec, key: string): Slot =>
  Object.hasOwn(r, key) ? r[key] : ABSENT;

export const same = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (isArr(a) && isArr(b))
    return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (!isRec(a) || !isRec(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && same(a[k], b[k]))
  );
};

// ── the merges: stand-ins for `merge3`, `positional` and `keyedArray` ───────

export type Merge = (ancestor: Slot, mine: Slot, theirs: Slot) => Slot;

export const mergeFields: Merge = (ancestor, mine, theirs) => {
  if (same(mine, theirs) || same(mine, ancestor)) return theirs;
  if (same(theirs, ancestor)) return mine;
  if (!isRec(ancestor) || !isRec(mine) || !isRec(theirs)) return mine;
  const out: Record<string, Val> = {};
  for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    const v = mergeFields(slot(ancestor, k), slot(mine, k), slot(theirs, k));
    if (v !== ABSENT) out[k] = v;
  }
  return out;
};

/** A changed slot holds what another slot held, and that other slot changed too. */
export const moved = (from: readonly Val[], to: readonly Val[]): boolean =>
  to.some(
    (v, i) =>
      !same(v, from[i]) &&
      from.some((w, j) => j !== i && same(v, w) && !same(to[j], w)),
  );

export const mergeSlots: Merge = (ancestor, mine, theirs) => {
  if (!isArr(ancestor) || !isArr(mine) || !isArr(theirs)) return mine;
  if (ancestor.length !== mine.length || ancestor.length !== theirs.length)
    return mine;
  if (moved(ancestor, mine) || moved(ancestor, theirs)) return mine;
  return mine.map((m, i) => mergeFields(ancestor[i], m, theirs[i]) as Val);
};

/** Which of `from` each of `list` is: equal ones first, then what is left in order; -1 for none. */
export const paired = (
  from: readonly Val[],
  list: readonly Val[],
): number[] => {
  const free = new Set(from.keys());
  const out = list.map((v) => {
    const hit = [...free].find((i) => same(from[i], v)) ?? -1;
    free.delete(hit);
    return hit;
  });
  const rest = [...free];
  return out.map((i) => (i < 0 ? (rest.shift() ?? -1) : i));
};

export const mergeKeyed =
  (field: string): Merge =>
  (ancestor, mine, theirs) => {
    if (!isArr(mine) || !isArr(theirs)) return mine;
    const from = isArr(ancestor) ? ancestor : [];
    const id = (v: Val): unknown => (isRec(v) ? v[field] : undefined);
    const mineOf = new Map<number, number>();
    const theirsOf = new Map<number, number>();
    const partner = new Map<number, number>();
    for (const key of new Set([...from, ...mine, ...theirs].map(id))) {
      const at = (list: readonly Val[]) =>
        list.flatMap((v, i) => (id(v) === key ? [i] : []));
      const [fs, ms, ts] = [at(from), at(mine), at(theirs)];
      const olds = fs.map((i) => from[i]);
      paired(
        olds,
        ms.map((i) => mine[i]),
      ).forEach((p, k) => mineOf.set(ms[k], p < 0 ? -1 : fs[p]));
      paired(
        olds,
        ts.map((i) => theirs[i]),
      ).forEach((p, k) => theirsOf.set(ts[k], p < 0 ? -1 : fs[p]));
      const newMine = ms.filter((i) => mineOf.get(i) === -1);
      const newTheirs = ts.filter((i) => theirsOf.get(i) === -1);
      paired(
        newTheirs.map((i) => theirs[i]),
        newMine.map((i) => mine[i]),
      ).forEach((p, k) => p >= 0 && partner.set(newMine[k], newTheirs[p]));
    }
    const theirsAt = new Map(
      [...theirsOf].flatMap(([t, a]) => (a < 0 ? [] : [[a, t] as const])),
    );
    const out: Val[] = [];
    mine.forEach((v, m) => {
      const a = mineOf.get(m) as number;
      const t = a < 0 ? partner.get(m) : theirsAt.get(a);
      if (t !== undefined)
        out.push(a < 0 ? v : (mergeFields(from[a], v, theirs[t]) as Val));
      else if (a < 0 || !same(v, from[a])) out.push(v);
    });
    const kept = new Set(mineOf.values());
    const met = new Set(partner.values());
    theirs.forEach((v, t) => {
      const a = theirsOf.get(t) as number;
      if (a < 0 ? !met.has(t) : !kept.has(a) && !same(v, from[a])) out.push(v);
    });
    return out;
  };

// ── the registers ───────────────────────────────────────────────────────────

/** The key field of each array that has one, by the array's path. */
export type Keys = Readonly<Record<string, string>>;
export type Dot = { readonly o: string; readonly s: number };
export type Sib = Dot & {
  readonly kind: 'set' | 'delete' | 'clear';
  readonly value: Slot;
  readonly prev: Slot;
  readonly epoch: number;
};
export type Reg = {
  readonly path: readonly string[];
  readonly sibs: Map<string, Sib>;
  readonly water: Map<string, number>;
};
export type Op = {
  readonly kind: 'set' | 'delete' | 'clear';
  readonly path: readonly string[];
  readonly next: Slot;
  readonly prev: Slot;
  readonly cites: readonly Dot[];
  readonly epoch: number;
};
export type RawOp = Pick<Op, 'kind' | 'path' | 'next' | 'prev'>;
export type Env = Dot & {
  readonly version: number;
  readonly ops: readonly Op[];
};

export const stronger = (a: Sib, b: Sib): number =>
  b.epoch - a.epoch ||
  Number(a.kind === 'clear') - Number(b.kind === 'clear') ||
  b.s - a.s ||
  (a.o < b.o ? 1 : -1);

/** The difference of two documents as ops: records key by key, an array as one value. */
export const opsOf = (
  a: Slot,
  b: Slot,
  path: readonly string[] = [],
): RawOp[] => {
  if (same(a, b)) return [];
  if (isRec(a) && isRec(b))
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) =>
      opsOf(slot(a, k), slot(b, k), [...path, k]),
    );
  return [{ kind: b === ABSENT ? 'delete' : 'set', path, next: b, prev: a }];
};

export const starts = (
  path: readonly string[],
  head: readonly string[],
): boolean => head.length <= path.length && head.every((k, i) => k === path[i]);
export const meets = (a: readonly string[], b: readonly string[]): boolean =>
  starts(a, b) || starts(b, a);

export class Registers {
  regs = new Map<string, Reg>();
  /** The highest stamp taken of each origin. */
  readonly applied = new Map<string, number>();
  readonly floors = new Map<string, number>();
  constructor(
    readonly origin: string,
    readonly keys: Keys,
  ) {}

  reg(path: readonly string[]): Reg {
    const key = path.join('.');
    let reg = this.regs.get(key);
    if (!reg)
      this.regs.set(key, (reg = { path, sibs: new Map(), water: new Map() }));
    return reg;
  }

  live(path: readonly string[]): Sib[] {
    const reg = this.regs.get(path.join('.'));
    if (!reg) return [];
    return [...reg.sibs.values()]
      .filter((s) => s.s > (reg.water.get(s.o) ?? -1))
      .sort((a, b) => (a.o < b.o ? -1 : 1));
  }

  fold(path: readonly string[]): Sib | undefined {
    const [first, ...rest] = this.live(path).sort(stronger);
    if (!first || first.kind !== 'set') return first;
    const field = this.keys[path.join('.')];
    const merge =
      field !== undefined
        ? mergeKeyed(field)
        : isArr(first.value)
          ? mergeSlots
          : undefined;
    if (!merge) return first;
    const value = rest
      .filter((s) => s.kind === 'set' && s.epoch === first.epoch)
      .reduce((acc, s) => merge(s.prev, acc, s.value), first.value);
    return { ...first, value };
  }

  below(path: readonly string[]): Reg[] {
    return [...this.regs.values()]
      .filter((r) => r.path.length > path.length && starts(r.path, path))
      .sort(
        (a, b) =>
          a.path.length - b.path.length ||
          (a.path.join('.') < b.path.join('.') ? -1 : 1),
      );
  }

  /** The document the registers fold to: each fold written over the ones above it. */
  document(): Rec {
    let tree = (this.fold([])?.value ?? {}) as Rec;
    for (const { path } of this.below([])) {
      const f = this.fold(path);
      if (!f || f.kind === 'clear' || !this.lands(path)) continue;
      tree = graft(tree, path, f.kind === 'set' ? f.value : ABSENT);
    }
    return tree;
  }

  /** Every write above holds a record on the way to the next one. */
  private lands(path: readonly string[]): boolean {
    let holder: { path: readonly string[]; value: Slot } | undefined;
    for (let n = 0; n <= path.length; n++) {
      const at = path.slice(0, n);
      const f = this.fold(at);
      if (n < path.length && (!f || f.kind === 'clear')) continue;
      if (holder) {
        let v = holder.value;
        for (const k of at.slice(holder.path.length, -1))
          v = isRec(v) ? slot(v, k) : ABSENT;
        if (!isRec(v)) return false;
      }
      if (f) holder = { path: at, value: f.kind === 'set' ? f.value : ABSENT };
    }
    return true;
  }

  /** `seen` says for an op what its author had observed; without it every live write is cited. */
  stamp(
    ops: readonly RawOp[],
    seen: (path: readonly string[]) => Cond | undefined,
  ): Op[] {
    const out: Op[] = [];
    const done = new Set(ops.map((op) => op.path.join('.')));
    const one = (
      op: RawOp,
      cond: Cond | undefined,
      epoch: number,
    ): Op | undefined => {
      const cites = this.live(op.path).filter(
        (s) => !cond || s.s <= (cond.seen.get(s.o) ?? -1),
      );
      if (op.kind === 'clear' && !cites.length) return undefined;
      return {
        ...op,
        cites: cites.map(({ o, s }) => ({ o, s })),
        epoch:
          Math.max(
            this.floors.get(op.path.join('.')) ?? 0,
            epoch,
            ...cites.map((s) => s.epoch),
          ) + Number(cond?.bump ?? false),
      };
    };
    for (const op of ops) {
      const cond = seen(op.path);
      out.push(one(op, cond, cond?.epoch ?? 0) as Op);
      for (const { path } of this.below(op.path)) {
        if (done.has(path.join('.')) || this.fold(path)?.kind === 'clear')
          continue;
        const clear = one(
          { kind: 'clear', path, next: ABSENT, prev: ABSENT },
          cond,
          0,
        );
        if (!clear) continue;
        done.add(path.join('.'));
        out.push(clear);
      }
    }
    return out;
  }

  take(env: Env): void {
    this.applied.set(env.o, Math.max(this.applied.get(env.o) ?? -1, env.s));
    for (const op of env.ops) {
      const reg = this.reg(op.path);
      for (const c of op.cites)
        if (c.o !== env.o || c.s !== env.s)
          reg.water.set(c.o, Math.max(reg.water.get(c.o) ?? -1, c.s));
      if ((reg.sibs.get(env.o)?.s ?? -1) < env.s)
        reg.sibs.set(env.o, {
          o: env.o,
          s: env.s,
          kind: op.kind,
          value: op.next,
          prev: op.kind === 'set' ? op.prev : ABSENT,
          epoch: op.epoch,
        });
      const key = op.path.join('.');
      if (env.o === this.origin && op.epoch)
        this.floors.set(key, Math.max(this.floors.get(key) ?? 0, op.epoch));
    }
  }

  load(from: Registers): void {
    this.regs = new Map(
      [...from.regs].map(([k, r]) => [
        k,
        { path: r.path, sibs: new Map(r.sibs), water: new Map(r.water) },
      ]),
    );
    for (const o of this.applied.keys())
      if (o !== this.origin) this.applied.delete(o);
    const observe = (o: string, s: number) =>
      this.applied.set(o, Math.max(this.applied.get(o) ?? -1, s));
    for (const r of this.regs.values()) {
      r.sibs.forEach((s) => observe(s.o, s.s));
      r.water.forEach((s, o) => observe(o, s));
    }
  }
}

export const graft = (node: Rec, path: readonly string[], v: Slot): Rec => {
  const [k, ...rest] = path;
  const old = slot(node, k);
  if (rest.length) {
    if (old !== ABSENT && !isRec(old)) return node;
    return { ...node, [k]: graft(old === ABSENT ? {} : old, rest, v) };
  }
  if (v !== ABSENT) return { ...node, [k]: v };
  const { [k]: _gone, ...others } = node;
  return others;
};

// ── the named document: every row of an array has a name of its own ─────────

export type Row = {
  readonly name: number;
  /** The row's key as the settled document has it, or as the row was put in. */
  readonly key: Val | undefined;
  readonly v: Node;
};
export class Rows {
  constructor(
    readonly rows: readonly Row[],
    readonly field: string | undefined,
  ) {}
}
export interface NodeRec {
  readonly [key: string]: Node;
}
export type Node = Leaf | Rows | NodeRec;

export const isNodeRec = (n: unknown): n is NodeRec =>
  isRec(n) && !(n instanceof Rows);

export const plains = new WeakMap<object, Val>();
export const plain = (n: Node): Val => {
  if (typeof n !== 'object' || n === null) return n;
  let v = plains.get(n);
  if (v === undefined) {
    v =
      n instanceof Rows
        ? n.rows.map((r) => plain(r.v))
        : Object.fromEntries(Object.entries(n).map(([k, x]) => [k, plain(x)]));
    plains.set(n, v);
  }
  return v;
};

/** A row as an address names it: one with a key by its name, and where no row has that, by its key. */
export type RowAt =
  | { readonly key: Val; readonly name?: number }
  | { readonly name: number }
  | { readonly index: number };
export type Step = string | RowAt;
export type At = readonly Step[];

export const find = (list: Rows, at: RowAt): number => {
  if ('index' in at) return at.index < list.rows.length ? at.index : -1;
  const named = list.rows.findIndex((r) => r.name === at.name);
  if (named >= 0 || !('key' in at)) return named;
  const hits = list.rows.flatMap((r, i) =>
    r.key !== undefined && same(r.key, at.key) ? [i] : [],
  );
  return hits.length === 1 ? hits[0] : -1;
};

/** The leading keys of an address, down to the array that is one register. */
export const register = (at: At): string[] => {
  const end = at.findIndex((s) => typeof s !== 'string');
  return (end < 0 ? at : at.slice(0, end)) as string[];
};

/** The node at an address; ABSENT for a key its record does not hold; undefined out of reach. */
export const node = (tree: Node, at: At): Node | typeof ABSENT | undefined => {
  let cur: Node | typeof ABSENT = tree;
  for (const s of at) {
    if (typeof s === 'string') {
      if (!isNodeRec(cur)) return undefined;
      cur = Object.hasOwn(cur, s) ? cur[s] : ABSENT;
    } else {
      if (!(cur instanceof Rows)) return undefined;
      const i = find(cur, s);
      if (i < 0) return undefined;
      cur = cur.rows[i].v;
    }
  }
  return cur;
};
export const holds = (tree: Node, at: At): boolean => {
  const n = node(tree, at);
  return n !== undefined && n !== ABSENT;
};

/** One address for one place, whichever way its rows are named. */
export const place = (tree: Node, at: At): string[] | undefined => {
  if (node(tree, at) === undefined) return undefined;
  let cur = tree;
  return at.map((s) => {
    if (typeof s === 'string') {
      cur = (cur as NodeRec)[s];
      return s;
    }
    const row = (cur as Rows).rows[find(cur as Rows, s)];
    cur = row.v;
    return `#${row.name}`;
  });
};

// ── a change, as its author made it ─────────────────────────────────────────

/** Where a row goes: after the nearest of the rows before it that is still there. */
export type Where = {
  readonly order: readonly RowAt[];
  readonly n: number;
  readonly last: boolean;
  /** Where it goes when none of the rows before it is there. */
  readonly alone: 'front' | 'end';
};
export type Edit =
  | {
      readonly k: 'set';
      readonly at: At;
      readonly v: Node;
      /** A write of the key field of a row: the row gets another key. */
      readonly rekeys?: boolean;
    }
  /** A value of a record gets another name. */
  | { readonly k: 'rename'; readonly at: At; readonly to: string }
  | { readonly k: 'delete' | 'remove'; readonly at: At }
  | {
      readonly k: 'insert';
      readonly at: At;
      readonly name: number;
      readonly v: Node;
      readonly to: Where;
      /** A rename published before it has given another row its key: it takes no place of that one. */
      readonly beside?: boolean;
    }
  | {
      readonly k: 'move';
      readonly at: At;
      readonly row: RowAt;
      readonly to: Where;
    };

export const target = (e: Edit): At => {
  if (e.k === 'insert') return [...e.at, { name: e.name }];
  if (e.k === 'rename') return [...e.at.slice(0, -1), e.to];
  return e.k === 'move' ? [...e.at, e.row] : e.at;
};
export const takesOut = (e: Edit): boolean =>
  e.k === 'delete' || e.k === 'remove';
/** The list, or the record, a rename is in: it takes hold of all of it. */
export const renamedIn = (e: Edit): At | undefined => {
  if (e.k === 'rename') return e.at.slice(0, -1);
  return e.k === 'set' && e.rekeys ? e.at.slice(0, -2) : undefined;
};
/** The registers a change writes. */
export const registers = (e: Edit): string[][] =>
  e.k === 'rename' ? [register(e.at), register(target(e))] : [register(e.at)];
export const overwrites = (e: Edit): boolean => e.k === 'set' || takesOut(e);

export const DETACHED = Symbol('detached');

export const within = (
  tree: Node,
  at: At,
  fn: (n: Node) => Node | typeof DETACHED,
): Node | typeof DETACHED => {
  if (!at.length) return fn(tree);
  const [s, ...rest] = at;
  if (typeof s === 'string') {
    if (!isNodeRec(tree) || !Object.hasOwn(tree, s)) return DETACHED;
    const v = within(tree[s], rest, fn);
    return v === DETACHED ? v : { ...tree, [s]: v };
  }
  if (!(tree instanceof Rows)) return DETACHED;
  const i = find(tree, s);
  if (i < 0) return DETACHED;
  const v = within(tree.rows[i].v, rest, fn);
  if (v === DETACHED) return v;
  return new Rows(
    tree.rows.map((r, j) => (j === i ? { ...r, v } : r)),
    tree.field,
  );
};

export const putRow = (list: Rows, row: Row, to: Where): Rows => {
  let i = to.last || (to.n && to.alone === 'end') ? list.rows.length : 0;
  if (!to.last)
    for (let k = to.n - 1; k >= 0; k--) {
      const before = find(list, to.order[k]);
      if (before < 0) continue;
      i = before + 1;
      break;
    }
  return new Rows(
    [...list.rows.slice(0, i), row, ...list.rows.slice(i)],
    list.field,
  );
};

export const keyIn = (field: string | undefined, v: Val): Val | undefined =>
  field !== undefined && isRec(v) ? v[field] : undefined;

/** The tree with one change made at its address, or DETACHED where the address is not there. */
export const applied = (tree: Node, e: Edit): Node | typeof DETACHED => {
  if (e.k === 'insert')
    return within(tree, e.at, (list) => {
      if (!(list instanceof Rows)) return DETACHED;
      const key = keyIn(list.field, plain(e.v));
      const row = { name: e.name, key, v: e.v };
      const met = key === undefined ? -1 : find(list, { key });
      if (met < 0 || e.beside) return putRow(list, row, e.to);
      return new Rows(
        list.rows.map((r, i) => (i === met ? row : r)),
        list.field,
      );
    });
  if (e.k === 'move')
    return within(tree, e.at, (list) => {
      if (!(list instanceof Rows)) return DETACHED;
      const i = find(list, e.row);
      if (i < 0) return DETACHED;
      const others = list.rows.filter((_, j) => j !== i);
      return putRow(new Rows(others, list.field), list.rows[i], e.to);
    });
  if (!e.at.length) return e.k === 'set' ? e.v : tree;
  const last = e.at[e.at.length - 1];
  if (e.k === 'set' && e.rekeys)
    return within(tree, e.at.slice(0, -2), (list) => {
      const i =
        list instanceof Rows ? find(list, e.at[e.at.length - 2] as RowAt) : -1;
      if (i < 0) return DETACHED;
      const { rows, field } = list as Rows;
      const v = applied(rows[i].v, { k: 'set', at: [last], v: e.v });
      if (v === DETACHED) return v;
      const row = { ...rows[i], key: keyIn(field, plain(v)), v };
      return new Rows(rows.with(i, row), field);
    });
  return within(tree, e.at.slice(0, -1), (n) => {
    if (typeof last === 'string') {
      if (!isNodeRec(n)) return DETACHED;
      if (e.k === 'set') return { ...n, [last]: e.v };
      if (e.k === 'rename' && !Object.hasOwn(n, last)) return DETACHED;
      const { [last]: gone, ...others } = n;
      if (e.k === 'rename') return { ...others, [e.to]: gone };
      return others;
    }
    if (!(n instanceof Rows)) return DETACHED;
    const i = find(n, last);
    if (e.k === 'remove') {
      const key = 'key' in last ? last.key : undefined;
      if (i < 0)
        return key !== undefined && !n.rows.some((r) => same(r.key, key))
          ? n
          : DETACHED;
      return new Rows(
        n.rows.filter((_, j) => j !== i),
        n.field,
      );
    }
    if (i < 0 || e.k !== 'set') return DETACHED;
    return new Rows(
      n.rows.map((r, j) => (j === i ? { ...r, v: e.v } : r)),
      n.field,
    );
  });
};

// ── which row is which ──────────────────────────────────────────────────────

export const sharesField = (a: Val, b: Val): boolean =>
  isRec(a) &&
  isRec(b) &&
  Object.keys(a).some((k) => Object.hasOwn(b, k) && same(a[k], b[k]));

/** How many fields two rows share. */
export const alikeness = (a: Val, b: Val): number =>
  isRec(a) && isRec(b)
    ? Object.keys(a).filter((k) => Object.hasOwn(b, k) && same(a[k], b[k]))
        .length
    : 0;

/**
 * Whether a value written holds, at the same place in it, one that was shown elsewhere and is of an
 * intent: `clean` is what is there without the intents, `had` what the written place held before.
 */
export const carries = (
  was: Slot,
  clean: Slot,
  now: Slot,
  had: Slot,
): boolean => {
  if (was === ABSENT || now === ABSENT || same(was, clean)) return false;
  const at = (v: Slot, k: string): Slot => (isRec(v) ? slot(v, k) : ABSENT);
  if (isRec(was) && isRec(now) && Object.keys(was).length)
    return Object.keys(was).some((k) =>
      carries(slot(was, k), at(clean, k), slot(now, k), at(had, k)),
    );
  if (isArr(was) && isArr(now) && was.length) {
    const has = (list: Slot, v: Val) =>
      isArr(list) && list.some((x) => same(x, v));
    return was.some((v) => !has(clean, v) && has(now, v) && !has(had, v));
  }
  return same(was, now) && !same(now, had);
};

/** A row, or a field, that goes out: as it was shown, and as it is without the work of others. */
export type Out<K> = { readonly k: K; readonly was: Val; readonly clean: Slot };

/** Old rows times new ones in a gap: past this they are paired in order. */
export const GAP = 1024;

/**
 * Which row of `from` each row of `to` is, -1 for a new one: by a key both hold once; equal at its
 * place; equal elsewhere; then the changed rows between two known ones: as many as there were in
 * order, and otherwise those that share a field, the most alike first, in the order they stand.
 */
export const followed = (
  from: readonly Val[],
  to: readonly Val[],
  field: string | undefined,
  alike: (a: Val, b: Val) => boolean = () => true,
  by: 'likeness' | 'place' = 'likeness',
): number[] => {
  const out = to.map(() => -1);
  const free = new Set(from.keys());
  const take = (i: number, j: number): void => {
    out[i] = j;
    free.delete(j);
  };
  const once = (list: readonly Val[]): (Val | undefined)[] => {
    const all = list.map((v) => keyIn(field, v));
    return all.map((k) =>
      all.filter((x) => same(x, k)).length === 1 ? k : undefined,
    );
  };
  const [keyFrom, keyTo] = [once(from), once(to)];
  keyTo.forEach((k, i) => {
    const j = k === undefined ? -1 : keyFrom.findIndex((x) => same(x, k));
    if (j >= 0) take(i, j);
  });
  const may = (i: number, j: number): boolean =>
    out[i] < 0 &&
    free.has(j) &&
    (keyTo[i] === undefined || keyFrom[j] === undefined);
  to.forEach((v, i) => {
    if (may(i, i) && same(v, from[i])) take(i, i);
  });
  to.forEach((v, i) => {
    const j = [...free].find((x) => may(i, x) && same(v, from[x]));
    if (j !== undefined) take(i, j);
  });
  const pair = (i: number, end: number, j: number, right: number): void => {
    const like = (a: number, b: number) =>
      may(a, b) ? alikeness(from[b], to[a]) : 0;
    if ((end - i) * (right - j) > GAP) {
      for (let k = 0; i + k < end && j + k < right; k++)
        if (like(i + k, j + k)) take(i + k, j + k);
      return;
    }
    let [most, x, y] = [0, -1, -1];
    for (let a = i; a < end; a++)
      for (let b = j; b < right; b++)
        if (like(a, b) > most) [most, x, y] = [like(a, b), a, b];
    if (!most) return;
    take(x, y);
    pair(i, x, j, y);
    pair(x + 1, end, y + 1, right);
  };
  for (let i = 0; i < to.length; i++) {
    if (out[i] >= 0) continue;
    let end = i;
    while (end < to.length && out[end] < 0) end++;
    const left = i ? out[i - 1] : -1;
    const right = end < to.length ? out[end] : from.length;
    const run = Array.from({ length: end - i }, (_, k) => k);
    const were = right - left - 1;
    if (were === run.length) {
      if (
        run.every(
          (k) =>
            may(i + k, left + 1 + k) && alike(from[left + 1 + k], to[i + k]),
        )
      )
        run.forEach((k) => take(i + k, left + 1 + k));
    } else if (were > 0 && by !== 'place') pair(i, end, left + 1, right);
    i = end;
  }
  return out;
};

/** By a key both hold once; otherwise a row is known only where it stands, unchanged. */
export const inPlace = (
  from: readonly Val[],
  to: readonly Val[],
  field: string | undefined,
): number[] => {
  const byKey = followed(from, to, field, () => false, 'place').map((j, i) =>
    j >= 0 &&
    field !== undefined &&
    same(keyIn(field, to[i]), keyIn(field, from[j]))
      ? j
      : -1,
  );
  const once = (v: Val, list: readonly Val[]) =>
    list.filter((x) => same(keyIn(field, x), keyIn(field, v))).length === 1;
  return to.map((v, i) => {
    if (keyIn(field, v) !== undefined && once(v, to) && byKey[i] >= 0)
      return byKey[i];
    return i < from.length && same(v, from[i]) ? i : -1;
  });
};

/** The members that keep their order: a longest rising run. */
export const rising = (xs: readonly number[]): Set<number> => {
  const best = xs.map((): number[] => []);
  let top: number[] = [];
  xs.forEach((x, i) => {
    let run: number[] = [];
    for (let j = 0; j < i; j++)
      if (xs[j] < x && best[j].length > run.length) run = best[j];
    best[i] = [...run, x];
    if (best[i].length > top.length) top = best[i];
  });
  return new Set(top);
};

// ── the rules ───────────────────────────────────────────────────────────────

export type Rules = {
  readonly name: string;
  // the choices
  /** A row with no key is followed by its content, or told by place and content. */
  readonly rows: 'followed' | 'place' | 'slot';
  /** Rule 6: an intent in a keyed row that is gone is dropped, or the row is put back with it. */
  readonly gone: 'dropped' | 'published';
  /** Rule 6: a transaction that ended with an intent inside what another open one added. */
  readonly inside: 'lost' | 'owed';
  /** Rules 5 and 7: a write below what a held intent took out: the removal stands, or is ended. */
  readonly removal: 'stands' | 'ended';
  /** Rule 5: a plain write of which a part would ride: split, or it rides whole, or goes out whole. */
  readonly parts: 'split' | 'whole-rides' | 'whole-now';
  // one per rule
  /** Rule 1: an intent's conditions are those of its making, or those of the end. */
  readonly conditions: 'made' | 'end';
  /** Rule 1: a plain write leaves uncited what an intent hid from its author, or cites all. */
  readonly hidden: 'uncited' | 'cited';
  /** Rule 2: the document shows the base with the intents on it, or the base alone. */
  readonly shows: 'intents' | 'base';
  /** Rule 3: a peer's write lands at once, is not taken, or lands and is not shown. */
  readonly lands: 'at-once' | 'never' | 'unshown';
  /** Rule 4: a plain write is its own change on the base, the shown document, or a merge by value. */
  readonly plain: 'change' | 'document' | 'merge';
  /** Rule 5: an intent at or below a plain write's target goes, or stays. */
  readonly under: 'ended' | 'kept';
  /** Rule 5: an intent whose value lies above a plain write takes the value in, or not. */
  readonly above: 'taken-in' | 'left';
  /** Rule 5: a plain write into what only an intent provides rides, or is dropped. */
  readonly riders: 'ride' | 'dropped';
  /** Rule 6: a good end is one envelope, or two. */
  readonly end: 'whole' | 'halves';
  /** Rule 6: changes in one register go under the earliest view, or the latest. */
  readonly join: 'earliest' | 'latest';
  /** Rule 6: what the replica itself has published at a target is seen, or as its author had it. */
  readonly ownSent: 'seen' | 'as-made';
  /** Rule 7: a later saved change ends the older open intents at its target, or not. */
  readonly later: 'ends-older' | 'beside';
  /** Rule 7: an older open intent whose value lies above a later one takes it in, a rider or not. */
  readonly inner: 'taken-in' | 'saved-only' | 'left';
  /** Rules 5 and 7: a row put in or taken out under a key is at that key's target, or only shown. */
  readonly keyed: 'target' | 'shown';
  /** Rules 5 and 7: an intent the author of a later write did not see waits, or is ended. */
  readonly unseen: 'waits' | 'ended';
  /** Rule 7: inside one transaction an older intent that is detached is ended, or waits. */
  readonly within: 'ended' | 'waits';
  /**
   * Rules 5 and 7: a write below a place an older value above it lacks: that value takes in the
   * write alone, or the write with what the base holds there, or nothing.
   */
  readonly deep: 'alone' | 'with-base' | 'left';
  /** Rule 6: what a transaction needs of another one is asked of its own work alone, or of all. */
  readonly needs: 'by-itself' | 'as-shown';
  /** Rule 5: a plain delete in what only an intent provides is taken into it, or does nothing. */
  readonly clears: 'taken-in' | 'nothing';
  /** Rule 6: a rider an intent of its transaction lies in goes before that intent, or after all. */
  readonly inRider: 'before' | 'after';
  /** Rule 6: a row is put back where it is gone, or also where only a place in it is. */
  readonly back: 'gone' | 'also-there';
  /** Rules 5 and 7: an intent the document hides is met by its address, or by its leading keys. */
  readonly met: 'by-address' | 'by-keys';
  /** Rule 2: a row whose earlier rows are all gone goes to the front, or to the end. */
  readonly alone: 'front' | 'end';
  /** Rules 5 and 7: a later move of a row ends the older one, or both are kept. */
  readonly moves: 'one' | 'all';
  /** Rule 10: changed rows where their number changed are told by what they share, or are new. */
  readonly gap: 'likeness' | 'place';
  /** Rule 9: a row, or a field, put in under another name by its container, or two writes. */
  readonly carried: 'as-key' | 'copy';
  /** Rule 5: a rename needs the transactions that hold something in its container, or none. */
  readonly renamer: 'needs' | 'alone';
  /** Rule 5: a write in the container of a held rename needs that rename, or not. */
  readonly behindRename: 'needs' | 'alone';
  /** Rule 6: a rider in a row that is gone is brought back as an intent is, or dropped. */
  readonly riderRow: 'brought-back' | 'dropped';
  /** Rules 1 and 11: what was hidden is part of a frontier, or is asked when the scope writes. */
  readonly frontier: 'frozen' | 'at-write';
  /** Rule 1: a move hides a peer's move of the same row, or hides nothing. */
  readonly moveHides: 'moves' | 'nothing';
  /** Rule 6: a row is put back as the base had it last, or as the edit's author had it. */
  readonly last: 'as-last' | 'as-made';
  /** Rules 5 and 7: a list that goes takes the rows put in it and the moves with it, or not. */
  readonly list: 'takes-all' | 'leaves-rows';
  /** Rules 5 and 7: only a write that puts something there ends a removal, or any write does. */
  readonly ends: 'puts' | 'any';
  /** Rule 6: a removal with nothing left to take out is over, or is named as lost. */
  readonly moot: 'over' | 'named';
  /** Rule 11: `holding` and `behind` are read as they are; or one of them is stuck, or late. */
  readonly told:
    | 'as-is'
    | 'holding-stuck'
    | 'holding-late'
    | 'behind-stuck'
    | 'behind-late';
  /** Rule 5: a plain write no longer waits for a transaction that holds nothing any more, or does. */
  readonly emptied: 'sent' | 'waits';
  /** Rule 9: a leaf put where a record was is a removal of what was in it, or only a value. */
  readonly leaf: 'removal' | 'value';
  /** Rule 8: a plain write that is dropped with a transaction is named, or not. */
  readonly undone: 'named' | 'unsaid';
  /** Rule 8: an abort sends nothing, or sends what it takes back. */
  readonly abort: 'silent' | 'sends';
  /**
   * Rule 7: an item that has no key and is written over by its own transaction stands where it was
   * put in, or goes.
   */
  readonly put: 'stands' | 'goes';
  /**
   * Rule 4: what is held in a list stands beside a row that goes out as the author of that sees it,
   * or as its own author put it.
   */
  readonly beside: 'as-seen' | 'as-made';
  /** Rule 9: a whole value written is read as a change, or is the change. */
  readonly whole: 'read' | 'as-written';
  /** Rule 10: a row is named by its key or its name, or every row by its index. */
  readonly address: 'identity' | 'index';
  /** Rule 11: a hydrate keeps the intents, or drops them. */
  readonly hydrate: 'keeps' | 'drops';
  /** Rule 11: a destroy publishes what is owed, or drops it. */
  readonly destroy: 'publishes' | 'drops';
  /** Rule 11: a scope's bump and frontier are its intents' conditions, or are ignored. */
  readonly scopes: 'kept' | 'ignored';
  /** Rule 12: the hold works while an intent is there, always, or never. */
  readonly active: 'with-intents' | 'always' | 'never';
};

export const RULES: Rules = {
  name: 'RULES',
  rows: 'followed',
  gone: 'published',
  inside: 'owed',
  removal: 'ended',
  parts: 'whole-rides',
  conditions: 'made',
  hidden: 'uncited',
  shows: 'intents',
  lands: 'at-once',
  plain: 'change',
  under: 'ended',
  above: 'taken-in',
  riders: 'ride',
  end: 'whole',
  join: 'earliest',
  ownSent: 'seen',
  later: 'ends-older',
  inner: 'taken-in',
  keyed: 'target',
  unseen: 'waits',
  within: 'ended',
  deep: 'alone',
  needs: 'by-itself',
  clears: 'taken-in',
  inRider: 'before',
  back: 'gone',
  met: 'by-address',
  alone: 'front',
  moves: 'one',
  gap: 'likeness',
  carried: 'as-key',
  renamer: 'needs',
  behindRename: 'needs',
  riderRow: 'brought-back',
  frontier: 'frozen',
  moveHides: 'moves',
  last: 'as-last',
  list: 'takes-all',
  ends: 'puts',
  moot: 'over',
  told: 'as-is',
  emptied: 'sent',
  leaf: 'removal',
  undone: 'named',
  abort: 'silent',
  whole: 'read',
  address: 'identity',
  hydrate: 'keeps',
  destroy: 'publishes',
  scopes: 'kept',
  active: 'with-intents',
  put: 'stands',
  beside: 'as-seen',
};

// ── the replica ─────────────────────────────────────────────────────────────

/** What the author of a write had observed: per origin the highest stamp, and when. */
export type Cond = {
  readonly at: number;
  readonly seen: ReadonlyMap<string, number>;
  readonly epoch: number;
  readonly bump: boolean;
  /** Of a frontier: per register what was observed before the first peer's write an intent hid. */
  readonly hid?: readonly {
    readonly path: readonly string[];
    readonly cond: Cond;
  }[];
};
export type Change = {
  readonly id: number;
  /** The transaction whose intent it is; null for a plain write. */
  readonly txn: number | null;
  /** A plain write that waits for these transactions: published after the last, dropped with any. */
  readonly rides?: readonly number[];
  readonly edit: Edit;
  readonly cond: Cond;
  /** What was observed before the first peer's write this change hides. */
  readonly hides?: Cond;
  /** Of a removal in a row of a list: what was settled there, else what its author was shown. */
  readonly tookOut?: Node;
  /** Of a row put in under a key a held removal took out: what that one took out. */
  readonly formerly?: Node;
  /** Of such a one: whether a peer wrote in there and it was hidden. */
  readonly isUnseen?: boolean;
  /** The keyed row it is in, as the base had it last, and as its author had it. */
  readonly row?: Edit & { k: 'insert' } & {
    readonly key: Val;
    readonly made: Node;
  };
  /** The held changes that were detached when it was made: its author did not see them. */
  readonly blind: ReadonlySet<number>;
  /** Of an intent: the other transactions it needs by a rename. It falls with each of them. */
  readonly needs?: readonly number[];
  /** The act it belongs to, for the record. */
  readonly made: number;
};
export const waitsFor = (c: Change, txn: number): boolean =>
  c.rides?.includes(txn) ?? false;
export type Lost = {
  readonly made: number;
  readonly txn: number | null;
  /** The places it names; the rest of the act is as it was. */
  readonly at: readonly string[];
  /** The keyed row it is in was gone, or it was in what a transaction still open had added. */
  readonly was?: 'in a gone row' | 'in an open one';
  /** `gone`: it had no place. `undone`: a later write ended it. `dropped`: it fell with an abort. */
  readonly why: 'gone' | 'undone' | 'dropped';
};
export type Kind = 'today' | 'plain' | 'saved' | 'rider' | 'aborted';
/** An envelope with what the checks want to know of it. */
export type Sent = {
  readonly env: Env;
  readonly kind: Kind;
  readonly by: readonly Change[];
  /** The acts it carries, for the record. */
  readonly made: readonly number[];
  readonly from: Val;
  readonly to: Val;
  /** What the registers hold once it is taken in. */
  readonly after: Rec;
};
/** A value with a write put in it, at which step of the way, and whether a leaf was there. */
export type Put = {
  readonly v: Node;
  readonly n: number;
  readonly ended: boolean;
};
export type Scope = { readonly bump?: boolean; readonly frontier?: Cond };
export type Wrote = {
  readonly doc: Rec;
  /** The node written through the store, rows by index. */
  readonly path: readonly (string | number)[];
};

export class Clock {
  stamp = 0;
  time = 0;
  names = 0;
  ids = 0;
}

/** The removals that were left out while a document is made, by the set it is made with. */
const stayed = new WeakMap<ReadonlySet<string>, readonly Change[]>();
/** What was changed between `was` and `mine`, on `now`. */
const changedIn = (was: Node, mine: Node, now: Node): Node => {
  if (same(plain(mine), plain(was))) return now;
  if (![was, mine, now].every(isNodeRec)) return mine;
  const [a, m, t] = [was, mine, now] as Record<string, Node>[];
  const out: Record<string, Node> = {};
  for (const k of new Set([...Object.keys(m), ...Object.keys(t)])) {
    const isSame = (x: Record<string, Node>, y: Record<string, Node>) =>
      Object.hasOwn(x, k) === Object.hasOwn(y, k) &&
      (!Object.hasOwn(x, k) || same(plain(x[k]), plain(y[k])));
    if (isSame(a, m)) {
      if (Object.hasOwn(t, k)) out[k] = t[k];
    } else if (!Object.hasOwn(m, k)) continue;
    else if (Object.hasOwn(a, k) && Object.hasOwn(t, k))
      out[k] = changedIn(a[k], m[k], t[k]);
    else out[k] = m[k];
  }
  return out as Node;
};
export class Replica {
  readonly regs: Registers;
  /** Per origin the last envelope taken. */
  readonly numbers = new Map<string, number>();
  base: Node;
  /** A plain write not taken up yet, with no intent on the document. */
  pending: Rec | undefined;
  private pendingMade: number[] = [];
  /** The rows that left while something was held: one that comes back is the same row (rule 10). */
  private away: { path: string; i: number; was: Val; name: number }[] = [];
  held: Change[] = [];
  owed: number[] = [];
  readonly open = new Set<number>();
  readonly lost: Lost[] = [];
  /** Removals that writes below them ended: named once their transaction has ended well. */
  readonly unmade: Lost[] = [];
  /** The same, of transactions still open. */
  ended: Lost[] = [];
  /** Changes that fell with another transaction: named once their own has ended well. */
  fallen: Lost[] = [];
  /** Plain writes that were dropped with a transaction they waited for: named. */
  readonly dropped: Lost[] = [];
  readonly sent: Sent[] = [];
  destroyed = false;
  /** For the plant that leaves `behind` stuck: the good ends so far. */
  private unread = 0;
  /** Rows the base no longer has, by where they were: one that comes back is the same row. */
  private view: Node;

  constructor(
    readonly origin: string,
    readonly rules: Rules,
    readonly keys: Keys,
    readonly clock: Clock,
    start: Env,
  ) {
    this.regs = new Registers(origin, keys);
    this.regs.take(start);
    this.numbers.set(start.o, start.version);
    this.base = this.named(undefined, this.regs.document(), '');
    this.view = this.base;
  }

  get active(): boolean {
    if (this.rules.active === 'always') return true;
    return this.held.length > 0;
  }
  shown(): Rec {
    return this.pending ?? (plain(this.view) as Rec);
  }
  settled(): Rec {
    return plain(this.base) as Rec;
  }
  /** Whether a transaction that ended well is not published yet, or a plain write not taken up. */
  behind(): boolean {
    if (this.held.some((c) => this.isFree(c)))
      return this.rules.told !== 'behind-late';
    if (this.rules.told === 'behind-stuck') return this.unread > 0;
    if (this.rules.told === 'behind-late') return this.owed.length > 1;
    return this.owed.length > 0;
  }
  /** Whether an open transaction holds a write in this document. */
  holding(): boolean {
    if (this.rules.told === 'holding-stuck') return this.open.size > 0;
    const open = this.held.filter(
      (c) => c.txn !== null && this.open.has(c.txn),
    );
    return open.length > (this.rules.told === 'holding-late' ? 1 : 0);
  }

  // ── calls ──

  write(
    txn: number | null,
    made: number,
    change: (doc: Rec) => Wrote | undefined,
    scope: Scope = {},
  ): void {
    if (this.rules.active === 'never') txn = null;
    this.publishOwed();
    const scoped = scope.bump || scope.frontier;
    if (scoped) this.flush();
    if (txn === null && !this.active) {
      const wrote = change(this.shown());
      if (wrote) {
        this.pending = wrote.doc;
        this.pendingMade.push(made);
      }
      if (scoped) this.flush(scope);
      return;
    }
    const wrote = change(this.shown());
    if (!wrote) return;
    this.flush();
    if (txn !== null) this.open.add(txn);
    const { edits, needs } = this.renaming(
      this.capture(this.view, wrote, txn),
      txn,
    );
    if (txn !== null) this.hold(txn, made, edits, scope, needs);
    else this.own(made, edits, scope, wrote, needs);
    this.release();
    this.redraw();
  }

  /** A plain write that waits for nothing any more, and is not sent yet: it is owed. */
  private isFree(c: Change): boolean {
    return c.rides?.length === 0;
  }

  /**
   * The switch `emptied`: a plain write no longer waits for a transaction that holds nothing; where
   * that was the last it waited for, it is owed.
   */
  private release(): void {
    if (this.rules.emptied === 'waits') return;
    const holds = new Set(this.held.map((h) => h.txn));
    this.held = this.held.map((c) =>
      c.rides?.some((t) => !holds.has(t))
        ? { ...c, rides: c.rides.filter((t) => holds.has(t)) }
        : c,
    );
  }
  private publishFree(): void {
    const free = this.held.filter((c) => this.isFree(c));
    if (!free.length) return;
    const left = this.held.filter((c) => this.isFree(c));
    this.held = this.held.filter((c) => !left.includes(c));
    this.publish(left, 'rider');
    this.release();
    this.redraw();
  }

  endWell(txn: number): void {
    this.open.delete(txn);
    if (
      this.held.some((c) => c.txn === txn || waitsFor(c, txn)) ||
      this.fallen.some((l) => l.txn === txn)
    )
      this.owed.push(txn);
    this.unread++;
    this.unmade.push(...this.ended.filter((l) => l.txn === txn));
    this.ended = this.ended.filter((l) => l.txn !== txn);
  }

  abort(txn: number): void {
    this.open.delete(txn);
    const gone = this.held.filter((c) => c.txn === txn);
    this.drop((c) => waitsFor(c, txn));
    this.held = this.held.filter((c) => c.txn !== txn);
    this.ended = this.ended.filter((l) => l.txn !== txn);
    this.fallen = this.fallen.filter((l) => l.txn !== txn);
    const fell = this.held.filter((c) => c.needs?.includes(txn));
    this.held = this.held.filter((c) => !fell.includes(c));
    for (const { made, txn: of, edit } of fell)
      // what the other one had put in is gone with it
      if (!takesOut(edit) || holds(this.base, edit.at))
        this.fallen.push({ made, txn: of, at: places(edit), why: 'dropped' });
    if (this.rules.abort === 'sends') this.publish(gone, 'aborted');
    this.release();
    this.redraw();
  }

  /** Takes plain writes that wait out, and names each of them once. */
  private drop(which: (c: Change) => boolean): void {
    const out = this.held.filter((c) => c.rides && which(c));
    this.held = this.held.filter((c) => !out.includes(c));
    if (this.rules.undone === 'named')
      for (const made of new Set(out.map((c) => c.made)))
        this.dropped.push({
          made,
          why: 'dropped',
          txn: null,
          at: out.filter((c) => c.made === made).flatMap((c) => places(c.edit)),
        });
  }

  tick(): void {
    this.publishOwed();
    this.flush();
  }

  receive(env: Env): void {
    if (env.version <= (this.numbers.get(env.o) ?? 0)) return;
    this.tick();
    if (this.active && this.rules.lands === 'never') return;
    const before = this.now({});
    this.numbers.set(env.o, env.version);
    this.regs.take(env);
    this.rebase(before);
    if (this.rules.lands !== 'unshown') this.redraw();
  }

  /** A frontier, for a scope opened later. */
  capturing(): Cond {
    this.tick();
    const hid = this.held
      .filter((h) => h.hides)
      .flatMap((h) =>
        registers(h.edit).map((path) => ({ path, cond: h.hides as Cond })),
      );
    return { ...this.now({}), hid };
  }

  hydrate(from: Replica): void {
    from.tick();
    this.tick();
    const before = this.now({});
    this.regs.load(from.regs);
    const covered = from.numbers.get(this.origin) ?? 0;
    for (const { env } of this.sent)
      if (env.version > covered) this.regs.take(env);
    for (const [o, n] of from.numbers)
      if (o !== this.origin || n > (this.numbers.get(o) ?? 0))
        this.numbers.set(o, n);
    for (const o of this.numbers.keys())
      if (o !== this.origin && !from.numbers.has(o)) this.numbers.delete(o);
    if (this.rules.hydrate === 'drops') this.held = [];
    this.rebase(before);
    this.redraw();
  }

  destroy(): void {
    for (const t of [...this.open]) this.abort(t);
    if (this.rules.destroy === 'publishes') this.publishOwed();
    this.held = [];
    this.owed = [];
    this.ended = [];
    this.redraw();
    this.destroyed = true;
  }

  // ── a write, read as changes (rules 1, 9 and 10) ──

  private capture(
    seen: Node,
    { doc, path }: Wrote,
    txn: number | null,
  ): Edit[] {
    const out: Edit[] = [];
    const at: Step[] = [];
    let s: Node = seen;
    let n: Val = doc;
    for (const step of path) {
      if (typeof step === 'string') {
        if (!isNodeRec(s) || !isRec(n)) break;
        const [had, has] = [Object.hasOwn(s, step), Object.hasOwn(n, step)];
        at.push(step);
        if (!has) return had ? [{ k: 'delete', at }] : [];
        if (!had) return [{ k: 'set', at, v: this.fresh(n[step], at) }];
        s = s[step];
        n = n[step];
      } else {
        if (!(s instanceof Rows) || !isArr(n)) break;
        at.push(this.rowAt(s, step, at));
        s = s.rows[step].v;
        n = n[step];
      }
    }
    // written through the store at a leaf: a write also when the value is the one shown
    if (
      at.length === path.length &&
      path.length &&
      !isObject(s) &&
      !isObject(n)
    )
      return [{ k: 'set', at, v: n as Leaf }];
    if (this.rules.whole === 'as-written') {
      const v = this.named(s, n, register(at).join('.'));
      return at.length ? [{ k: 'set', at, v }] : this.fields(s, n);
    }
    const own = this.held.filter((c) => txn !== null && c.txn === txn);
    // its own work alone: where that is in what another one has put there, with the way to it
    const clean = own.reduce<Node>((tree, { edit }) => {
      const next = applied(tree, edit);
      if (next !== DETACHED) return next;
      const made = this.inContainer(tree, edit);
      const put = made ? applied(tree, made) : DETACHED;
      return put === DETACHED ? tree : put;
    }, this.base);
    this.read(s, n, at, out, clean);
    return out;
  }

  /**
   * Rule 5, KEYS: the edits with each write of a key field told as a rename, and the transactions
   * they need: a rename those that hold something in its container, any other write there those
   * that a rename held before it needs, and the one that is of.
   */
  private renaming(
    edits: readonly Edit[],
    txn: number | null,
  ): { readonly edits: readonly Edit[]; readonly needs: readonly number[] } {
    const { renamer, behindRename } = this.rules;
    const needs = new Set<number>();
    const add = (c: Change) =>
      [...this.behindOf(c), ...(c.needs ?? [])]
        .filter((t) => t !== txn)
        .forEach((t) => needs.add(t));
    const out = edits.map((e): Edit => {
      const list = node(this.view, e.at.slice(0, -2));
      if (e.k !== 'set' || !(list instanceof Rows)) return e;
      if (list.field !== e.at[e.at.length - 1]) return e;
      const was = node(this.view, e.at);
      if (was === undefined || typeof was === 'symbol') return e;
      return same(plain(was), plain(e.v)) ? e : { ...e, rekeys: true };
    });
    for (const e of out) {
      const holder = renamedIn(e);
      if (holder && renamer === 'needs') {
        const p = this.spot(holder);
        this.held.filter((c) => starts(this.placeOf(c), p)).forEach(add);
      }
      if (behindRename === 'needs') this.renamesAt(e).forEach(add);
    }
    return { edits: out, needs: [...needs] };
  }

  /** The held renames in whose container a change is. */
  private renamesAt(e: Edit): Change[] {
    const p = this.spot(target(e));
    return this.held.filter((c) => {
      const holder = renamedIn(c.edit);
      return holder !== undefined && starts(p, this.spot(holder));
    });
  }
  /**
   * What a change leaves as it is: all that was written in its container before the last rename
   * there, or before itself where it is one.
   */
  private keeps(e: Edit): ReadonlySet<Change> {
    const own = renamedIn(e);
    const last = this.renamesAt(e).map((c) => this.held.indexOf(c));
    const holders = [
      ...(own ? [{ holder: own, n: this.held.length }] : []),
      ...last.map((n) => ({ holder: renamedIn(this.held[n].edit) as At, n })),
    ];
    return new Set(
      holders.flatMap(({ holder, n }) => {
        const p = this.spot(holder);
        return this.held.filter((c, i) => i <= n && starts(this.placeOf(c), p));
      }),
    );
  }

  /**
   * Rule 9: which of the rows, or fields, that go out each one written is, with a value that others
   * put into it at the same place. Of several it is the most alike, the earlier on a tie.
   */
  private carried<K>(
    gone: readonly Out<K>[],
    now: Val,
    had: Slot,
  ): K | undefined {
    if (this.rules.carried === 'copy') return undefined;
    return gone
      .filter((g) => carries(g.was, g.clean, now, had))
      .sort((a, b) => alikeness(b.was, now) - alikeness(a.was, now))[0]?.k;
  }

  /** For the rule set that takes a value as written: each key of the root that differs. */
  private fields(s: Node, n: Val): Edit[] {
    const [from, to] = [plain(s) as Rec, n as Rec];
    return [...new Set([...Object.keys(from), ...Object.keys(to)])]
      .filter((k) => !same(slot(from, k), slot(to, k)))
      .map((k): Edit =>
        Object.hasOwn(to, k)
          ? {
              k: 'set',
              at: [k],
              v: this.named((s as NodeRec)[k], to[k], k),
            }
          : { k: 'delete', at: [k] },
      );
  }

  private read(s: Node, n: Val, at: At, out: Edit[], clean: Node): void {
    const without = (to: At): Slot => {
      const v = node(clean, to);
      return v === undefined || v === ABSENT ? ABSENT : plain(v as Node);
    };
    if (isNodeRec(s) && isRec(n)) {
      let gone = Object.keys(s)
        .filter((k) => !Object.hasOwn(n, k))
        .map((k): Out<string> => ({
          k,
          was: plain(s[k]),
          clean: without([...at, k]),
        }));
      const from = new Map<string, string>();
      for (const k of gone.length ? Object.keys(n) : []) {
        const had = Object.hasOwn(s, k) ? plain(s[k]) : ABSENT;
        const one = this.carried(gone, n[k], had);
        if (one === undefined) continue;
        from.set(k, one);
        gone = gone.filter((g) => g.k !== one);
      }
      for (const { k } of gone) out.push({ k: 'delete', at: [...at, k] });
      for (const [to, k] of from) {
        out.push({ k: 'rename', at: [...at, k], to });
        this.read(s[k], n[to], [...at, to], out, clean);
      }
      for (const k of Object.keys(n))
        if (from.has(k)) continue;
        else if (Object.hasOwn(s, k))
          this.read(s[k], n[k], [...at, k], out, clean);
        else {
          const to = [...at, k];
          out.push({ k: 'set', at: to, v: this.fresh(n[k], to) });
        }
      return;
    }
    if (s instanceof Rows && isArr(n)) {
      const from = s.rows.map((r) => plain(r.v));
      const by = this.rules.gap;
      const is = followed(from, n, s.field, undefined, by);
      const renamed = this.renamedRows(s, n, is, (j) =>
        without([...at, this.rowAt(s, j, at)]),
      );
      from.forEach((_, j) => {
        if (!is.includes(j))
          out.push({ k: 'remove', at: [...at, this.rowAt(s, j, at)] });
      });
      const still = rising(is.filter((j) => j >= 0));
      const stays = (i: number) => is[i] >= 0 && still.has(is[i]);
      const order = is.map((j): RowAt =>
        j < 0 ? { name: ++this.clock.names } : this.rowAt(s, j, at),
      );
      const inside = (i: number) =>
        this.read(s.rows[is[i]].v, n[i], [...at, order[i]], out, clean);
      renamed.forEach(inside);
      const lastKept = n.findLastIndex((_, i) => stays(i));
      n.forEach((v, i) => {
        if (stays(i)) return;
        const { alone } = this.rules;
        const to = { order, n: i, last: i > lastKept, alone };
        const row = order[i];
        if (is[i] < 0) {
          const { name } = row as { name: number };
          out.push({ k: 'insert', at, name, v: this.fresh(v, at), to });
        } else out.push({ k: 'move', at, row, to });
      });
      n.forEach((_, i) => {
        if (is[i] >= 0 && !renamed.has(i)) inside(i);
      });
      return;
    }
    if (!same(plain(s), n)) out.push({ k: 'set', at, v: this.fresh(n, at) });
  }
  /** Tells in `is` the rows of a list that are one that goes out, under another key. */
  private renamedRows(
    s: Rows,
    n: readonly Val[],
    is: number[],
    clean: (j: number) => Slot,
  ): ReadonlySet<number> {
    const renamed = new Set<number>();
    let gone = s.rows.flatMap((r, k): Out<number>[] =>
      r.key === undefined || is.includes(k)
        ? []
        : [{ k, was: plain(r.v), clean: clean(k) }],
    );
    for (const [i, v] of gone.length ? n.entries() : []) {
      const one = this.carried(
        gone,
        v,
        is[i] < 0 ? ABSENT : plain(s.rows[is[i]].v),
      );
      if (one === undefined) continue;
      is[i] = one;
      renamed.add(i);
      gone = gone.filter((g) => g.k !== one);
    }
    return renamed;
  }

  /** The address of a row of a list that is shown at a place, or that the base has. */
  private rowAt(list: Rows, i: number, at?: At): RowAt {
    if (this.rules.address === 'index') return { index: i };
    const { key, name } = list.rows[i];
    const once =
      key !== undefined &&
      list.rows.filter((r) => same(r.key, key)).length === 1;
    // one put in since a rename in the list may have a key that a row of the base has, or will have
    const base = once && at && node(this.base, at);
    const since =
      base instanceof Rows &&
      !base.rows.some((r) => r.name === name) &&
      this.held.some((h) => {
        const holder = renamedIn(h.edit);
        return holder && same(this.spot(holder), this.spot(at as At));
      });
    if (once && !since) return { key, name };
    return this.rules.rows === 'slot' ? { index: i } : { name };
  }

  // ── conditions (rule 1) ──

  private now({ bump, frontier }: Scope): Cond {
    const seen = new Map(this.regs.applied);
    if (frontier && this.rules.scopes === 'kept') {
      const own = seen.get(this.origin);
      const then = new Map(frontier.seen);
      if (own !== undefined) then.set(this.origin, own);
      const { at, hid } = frontier;
      return { at, seen: then, epoch: 0, bump: !!bump, hid };
    }
    const bumped = !!bump && this.rules.scopes === 'kept';
    return { at: ++this.clock.time, seen, epoch: 0, bump: bumped };
  }

  /** What the author of a change saw of its register: nothing from the first hidden write on. */
  private conditions(e: Edit, scope: Scope): Cond {
    const paths = registers(e);
    const c = paths.reduce((x, p) => this.limited(x, p), this.now(scope));
    const epochs = paths
      .flatMap((p) => this.regs.live(p))
      .filter((s) => s.s <= (c.seen.get(s.o) ?? -1))
      .map((s) => s.epoch);
    return { ...c, epoch: Math.max(0, ...epochs) };
  }

  /** A view of a register, up to the first write in it that an intent hid from that view. */
  private limited({ hid, ...c }: Cond, path: readonly string[]): Cond {
    if (this.rules.hidden === 'cited') return c;
    const now = this.held.flatMap((h) =>
      h.hides
        ? registers(h.edit).map((p) => ({ path: p, cond: h.hides as Cond }))
        : [],
    );
    const own = c.seen.get(this.origin);
    for (const h of hid && this.rules.frontier === 'frozen' ? hid : now)
      if (meets(h.path, path) && h.cond.at < c.at) {
        const seen = new Map(h.cond.seen);
        if (hid && own !== undefined) seen.set(this.origin, own);
        c = { ...c, at: h.cond.at, seen };
      }
    return c;
  }

  private joined(list: readonly Cond[]): Cond {
    const latest = this.rules.join === 'latest';
    const one = list.reduce((a, b) => (b.at < a.at !== latest ? b : a));
    return {
      ...one,
      epoch: Math.max(...list.map((c) => c.epoch)),
      bump: list.some((c) => c.bump),
    };
  }

  // ── intents (rules 1, 5 and 7) ──

  private change(
    who: Pick<Change, 'txn' | 'rides' | 'needs'>,
    made: number,
    edit: Edit,
    cond: Cond,
    blind: ReadonlySet<number>,
    hides?: Cond,
    isUnseen = this.isOverHidden(edit),
  ): Change {
    const row = this.rowOf(edit, who.txn);
    const id = ++this.clock.ids;
    const was = takesOut(edit) && edit.at.some((s) => typeof s !== 'string');
    const tookOut = [this.base, this.view]
      .map((doc) => (was ? node(doc, edit.at) : undefined))
      .find((n): n is Node => n !== undefined && n !== ABSENT);
    const formerly =
      edit.k === 'insert'
        ? this.held.findLast((c) => this.isRemovalOf(c, edit))?.tookOut
        : undefined;
    const base = { id, ...who, edit, cond, made, hides, row, blind };
    return { ...base, tookOut, formerly, isUnseen: was && isUnseen };
  }
  /** Whether it comes over a held change that hides what a peer wrote. */
  private isOverHidden(edit: Edit): boolean {
    const at = this.spot(target(edit));
    return this.held.some(
      (c) => c.hides && c.edit.k !== 'move' && meets(this.placeOf(c), at),
    );
  }
  /** What an intent hides at a target is hidden under a later write there too. */
  private hiddenBy(is: (c: Change) => boolean): Cond | undefined {
    return this.held
      .filter((c) => c.hides && is(c))
      .map((c) => c.hides as Cond)
      .sort((a, b) => a.at - b.at)[0];
  }
  private hiddenUnder(edit: Edit): Cond | undefined {
    const at = this.spot(target(edit));
    if (overwrites(edit))
      return this.hiddenBy((c) => meets(this.placeOf(c), at));
    return this.hiddenBy(
      (c) => this.inRow(c, edit) || (edit.k === 'move' && this.movesAt(c, at)),
    );
  }
  /**
   * Rule 5a. A row is put in where one was gone: a detached change in that one goes on in this one
   * where this one holds what it was made on. The others are over, as beneath any later write.
   */
  private takeUp(
    edit: Edit,
    may: (c: Change) => boolean,
    isNamed = false,
  ): ReadonlySet<Change> {
    const again = new Set<Change>();
    if (edit.k !== 'insert') return again;
    const list = edit.at.length;
    for (const c of this.held) {
      if (!may(c) || !this.inRow(c, edit) || target(c.edit).length <= list + 1)
        continue;
      if (c.edit.k === 'insert') {
        again.add(c);
        continue;
      }
      let isHeldBy = false;
      if (c.row && overwrites(c.edit)) {
        const inner = c.edit.at.slice(list + 1);
        const [is, was] = [edit.v, c.row.made].map((v) => node(v, inner));
        const value = (n: Node | typeof ABSENT | undefined): Slot =>
          n === undefined || n === ABSENT ? ABSENT : plain(n as Node);
        if (same(value(is), value(was))) {
          again.add(c);
          continue;
        }
        const wrote = c.edit.k === 'set' ? plain(c.edit.v) : ABSENT;
        isHeldBy = same(value(is), wrote);
      }
      this.held = this.held.filter((h) => h !== c);
      // what it wrote is there: nothing is lost
      if (isNamed && !isHeldBy) this.nameEnded(c);
    }
    return again;
  }

  /** Names a held change that a later write ended. */
  private nameEnded({ made, txn, edit }: Change): void {
    const name: Lost = { made, txn, at: places(edit), why: 'undone' };
    if (txn === null) this.lost.push(name);
    else (this.open.has(txn) ? this.ended : this.unmade).push(name);
  }

  /**
   * The held changes the author of a write made now does not see. One that a removal of another
   * transaction hides was seen: the same user made it.
   */
  unseen(): Change[] {
    if (this.rules.met === 'by-keys') return this.detached();
    return this.detached().filter((c) => {
      let tree = this.base;
      for (const h of this.held) {
        const next = applied(tree, h.edit);
        if (next === DETACHED) continue;
        if (h === c) return false;
        const others = h.txn !== c.txn && !waitsFor(c, h.txn ?? -1);
        if (!others || !(takesOut(h.edit) || h.edit.k === 'set')) tree = next;
        // a leaf over a record hides what was in it, as a removal does
        else if (!takesOut(h.edit) && !this.hides(tree, h.edit)) tree = next;
      }
      return true;
    });
  }
  private hides(tree: Node, e: Edit): boolean {
    const was = node(tree, e.at);
    return e.k === 'set' && isObject(was as Node) && !isObject(e.v);
  }
  private blind(): ReadonlySet<number> {
    const waits = this.rules.unseen === 'waits';
    return new Set(waits ? this.unseen().map((c) => c.id) : []);
  }

  /** The held changes that show nothing: the base does not have, or cannot tell, their target. */
  detached(): Change[] {
    let tree = this.base;
    return this.held.filter((c) => {
      const next = applied(tree, c.edit);
      if (next !== DETACHED) tree = next;
      return next === DETACHED;
    });
  }

  /** The key of the row a change puts in or takes out. */
  private keyOf(e: Edit): Val | undefined {
    if (this.rules.keyed === 'shown') return undefined;
    if (e.k === 'insert')
      return keyIn(this.keys[register(e.at).join('.')], plain(e.v));
    if (e.k !== 'remove') return undefined;
    const last = e.at[e.at.length - 1] as RowAt;
    return 'key' in last ? last.key : undefined;
  }

  /** Whether a held change is at the row a put-in or a removal is of, or in it (rule 10). */
  private inRow(c: Change, e: Edit): boolean {
    const key = this.keyOf(e);
    if (key === undefined) return false;
    const list = e.k === 'insert' ? e.at : e.at.slice(0, -1);
    const at = target(c.edit);
    if (!same(at.slice(0, list.length), list)) return false;
    const step = at[list.length];
    // where a record was in place of the list, the step is a field
    const row = typeof step === 'string' ? undefined : step;
    const rows = node(this.view, list);
    // a row that has another key by now is not at this one
    const now =
      row && 'name' in row && rows instanceof Rows
        ? rows.rows.find((r) => r.name === row.name)
        : undefined;
    if (now && !same(now.key, key)) return false;
    // nor is it at a row beside it that is there under the same key
    if (now && e.k === 'insert' && e.name !== now.name)
      if ((rows as Rows).rows.some((r) => r.name === e.name)) return false;
    return (
      (row !== undefined && 'key' in row && same(row.key, key)) ||
      (c.edit.k === 'insert' &&
        c.edit.at.length === list.length &&
        same(this.keyOf(c.edit), key))
    );
  }

  /** The keyed row a change is in, as a row to put in; none where its transaction took it out. */
  private rowOf(e: Edit, txn: number | null): Change['row'] {
    const i = e.at.findIndex((s) => typeof s !== 'string');
    if (e.k !== 'set' && e.k !== 'delete' && e.k !== 'rename') return undefined;
    if (i < 0 || !('key' in (e.at[i] as RowAt))) return undefined;
    const at = e.at.slice(0, i);
    const list = node(this.base, at);
    if (!(list instanceof Rows)) return undefined;
    const n = find(list, e.at[i] as RowAt);
    if (n < 0) return undefined;
    const mine = this.held.filter((h) => h.txn === txn);
    if (this.rules.back === 'gone' && txn !== null)
      if (!holds(this.over(this.base, mine), e.at.slice(0, i + 1)))
        return undefined;
    return this.asRow(list, n, at, list.rows[n].v);
  }
  private asRow(
    list: Rows,
    n: number,
    at: At,
    made: Node,
  ): NonNullable<Change['row']> {
    const { name, v } = list.rows[n];
    const key = list.rows[n].key as Val;
    const order = list.rows.map((_, j) => this.rowAt(list, j));
    const to = { order, n, last: false, alone: this.rules.alone };
    return { k: 'insert', key, at, name, v, to, made };
  }
  /** The row a change is in, as the base has it now; where it is gone, as it had it last. */
  private lastRow(c: Change): Change {
    if (!c.row || this.rules.last === 'as-made') return c;
    const { at, made } = c.row;
    const list = node(this.base, at);
    const n = list instanceof Rows ? find(list, c.row) : -1;
    if (n < 0) return c;
    return { ...c, row: this.asRow(list as Rows, n, at, made) };
  }

  /** Whether the last write of a transaction moved a row that it had moved before. */
  movedAgain = false;
  private hold(
    txn: number,
    made: number,
    edits: readonly Edit[],
    scope: Scope,
    needs: readonly number[],
  ): void {
    this.movedAgain = false;
    const who = needs.length ? { txn, needs } : { txn };
    const conds = edits.map((e) => this.conditions(e, scope));
    const blind = this.blind();
    const own = (c: Change) => c.txn === txn || waitsFor(c, txn);
    // a transaction has seen what it wrote; a plain write that waits for it is another matter
    const ends = (c: Change) =>
      this.rules.within === 'ended' && blind.has(c.id) && c.txn === txn;
    const waits = (c: Change) => blind.has(c.id) && own(c) && !ends(c);
    // what was not seen goes on top of the write, as it does with a plain one
    const onTop = (is: (c: Change) => boolean): void => {
      const over = this.held.filter((c) => waits(c) && is(c));
      this.held = [...this.held.filter((c) => !over.includes(c)), ...over];
    };
    /** A detached removal of its own above it: what the write puts there would go with it. */
    const above = (c: Change, edit: Edit, p: readonly string[]) =>
      ends(c) &&
      !takesOut(edit) &&
      (takesOut(c.edit) || this.leavesNoPlace(c.edit, edit)) &&
      starts(p, this.placeOf(c)) &&
      p.length > this.placeOf(c).length;
    edits.forEach((edit, i) => {
      const keeps = this.keeps(edit);
      const goes = (c: Change) => own(c) && !waits(c) && !keeps.has(c);
      if (!overwrites(edit)) {
        const at = this.spot(target(edit));
        const over = this.hiddenUnder(edit);
        const again = this.takeUp(edit, (c) => ends(c) && !keeps.has(c));
        if (edit.k === 'move') {
          const had = this.held.length;
          this.held = this.held.filter((c) => !goes(c) || !this.movesAt(c, at));
          this.movedAgain ||= this.held.length < had;
        }
        this.held = this.held.filter(
          (c) =>
            !ends(c) ||
            keeps.has(c) ||
            again.has(c) ||
            !(this.inRow(c, edit) || above(c, edit, at)),
        );
        this.held.push(this.change(who, made, edit, conds[i], blind, over));
        const over_ = this.held.filter(
          (c) =>
            again.has(c) || (waits(c) && !keeps.has(c) && this.inRow(c, edit)),
        );
        this.held = [...this.held.filter((c) => !over_.includes(c)), ...over_];
        return;
      }
      const p = this.spot(edit.at);
      const hides = this.hiddenUnder(edit);
      // its own older edit in there goes, and with it what tells that something was hidden
      const isUnseen = this.isOverHidden(edit);
      const puts = (c: Change) =>
        own(c) && c.edit.k === 'insert' && this.isAt(c, p);
      const added = this.held.some(puts);
      const had = this.held;
      this.held = this.held.filter(
        (c) =>
          !goes(c) ||
          (!above(c, edit, p) &&
            ((!starts(this.placeOf(c), p) &&
              !(ends(c) && this.inRow(c, edit))) ||
              (!ends(c) &&
                !(this.goesWith(c, edit, p) && !this.isAt(c, p)) &&
                (!(overwrites(c.edit) || added) ||
                  (c.edit.k === 'remove' && edit.k !== 'remove'))))),
      );
      if (added && !holds(this.over(this.base), edit.at)) {
        if (edit.k !== 'set' || this.rules.put === 'goes') return;
        // the item stands where it was put in, with the new value
        const left = new Set(this.held);
        const at = this.spot(target(edit));
        this.held = had.filter(
          (c) => left.has(c) || puts(c) || (goes(c) && this.movesAt(c, at)),
        );
      }
      this.held.push(
        this.change(who, made, edit, conds[i], blind, hides, isUnseen),
      );
      onTop(
        (c) =>
          !keeps.has(c) && (this.inRow(c, edit) || starts(this.placeOf(c), p)),
      );
    });
  }

  /** The transactions a held change needs. */
  private behindOf(c: Change): readonly number[] {
    return c.txn === null ? (c.rides ?? []) : [c.txn];
  }
  private placeOf(c: Change): readonly string[] {
    const at = target(c.edit);
    if (this.rules.met === 'by-keys')
      return place(this.view, at) ?? [...register(at), `?${c.id}`];
    // a row put in is at its key, also where another one put in the row that is shown
    const key = place(this.view, at) ? undefined : this.keyOf(c.edit);
    return this.spot(key === undefined ? at : [...at.slice(0, -1), { key }]);
  }
  /** One address for one place, as far as the document tells; from there on a row by its key. */
  private spot(at: At): readonly string[] {
    if (this.rules.met === 'by-keys')
      return place(this.view, at) ?? register(at);
    let cur: Node | undefined = this.view;
    return at.map((s) => {
      if (typeof s === 'string') {
        cur = cur !== undefined && isNodeRec(cur) ? cur[s] : undefined;
        return s;
      }
      const i: number = cur instanceof Rows ? find(cur, s) : -1;
      if (i >= 0) {
        const row = (cur as Rows).rows[i];
        cur = row.v;
        return `#${row.name}`;
      }
      cur = undefined;
      if ('key' in s) return `=${JSON.stringify(s.key)}`;
      return 'name' in s ? `#${s.name}` : `?${s.index}`;
    });
  }
  /** What is in a list, or a record, that goes with it: a row put in there or moved, too. */
  private goesWith(c: Change, e: Edit, p: readonly string[]): boolean {
    const at = this.placeOf(c);
    if (this.rules.list === 'leaves-rows' || !starts(at, p)) return false;
    return at.length > p.length || (c.edit.k === 'move' && takesOut(e));
  }
  /** Whether a held change is a move of the row at a place. */
  private movesAt(c: Change, p: readonly string[]): boolean {
    return this.rules.moves === 'one' && c.edit.k === 'move' && this.isAt(c, p);
  }
  private isAt(c: Change, p: readonly string[]): boolean {
    return this.placeOf(c).length === p.length && starts(this.placeOf(c), p);
  }

  // ── a plain write beside intents (rules 4 and 5) ──

  private own(
    made: number,
    edits: readonly Edit[],
    scope: Scope,
    wrote: Wrote,
    needs: readonly number[],
  ): void {
    const given = edits.flatMap((e) => this.provider(e));
    const unit = needs.length
      ? { rides: [...new Set([...needs, ...given])], now: undefined }
      : this.asUnit(edits);
    const sent = unit.now ?? edits;
    const conds = sent.map((e) => this.conditions(e, scope));
    const blind = this.blind();
    const direct: Change[] = [];
    const riders: Change[] = [];
    const again = new Set<Change>();
    edits.forEach((edit, i) => {
      const at = overwrites(edit) ? edit.at : edit.at.slice();
      const p = this.spot(at);
      const provided = unit.rides ?? this.provider(edit);
      const by = unit.now && !takesOut(edit) ? [] : provided;
      const change = this.change(
        { txn: null },
        made,
        sent[i],
        conds[i],
        blind,
        this.hiddenUnder(edit),
      );
      const removes = takesOut(edit);
      if (by.length && (!removes || unit.rides)) {
        if (this.rules.riders === 'ride') riders.push({ ...change, rides: by });
        this.takeUp(edit, (c) => blind.has(c.id), true).forEach((c) =>
          again.add(c),
        );
        return;
      }
      this.takeUp(edit, (c) => blind.has(c.id), true);
      if (this.rules.under === 'ended')
        this.held = this.held.filter(
          (c) =>
            change.blind.has(c.id) ||
            (!this.inRow(c, edit) &&
              !(
                edit.k === 'move' && this.movesAt(c, this.spot(target(edit)))
              ) &&
              (!overwrites(edit) ||
                !starts(this.placeOf(c), p) ||
                (!removes &&
                  !this.goesWith(c, edit, p) &&
                  (c.edit.k === 'move' || c.edit.k === 'insert')))),
        );
      if (by.length && this.rules.clears === 'nothing') return;
      if (!by.length) this.endRemovals(change, edit, p);
      if (this.rules.above === 'taken-in')
        this.held = this.held.map((c) =>
          change.blind.has(c.id) ? c : this.takesIn(c, edit, p),
        );
      // what only an intent provides is taken out of the intent, and there is nothing to send
      if (!by.length) direct.push(change);
    });
    const over = this.held.filter((c) => again.has(c));
    this.held = this.held.filter((c) => !again.has(c));
    this.held.push(...riders, ...over);
    if (this.rules.plain === 'change') return this.publish(direct, 'plain');
    if (!direct.length) return;
    const next =
      this.rules.plain === 'document'
        ? wrote.doc
        : (this.merged(this.shown(), wrote.doc, this.settled(), []) as Rec);
    const named = this.named(this.base, next, '');
    this.publish(direct, 'plain', named);
  }

  /**
   * The switch `parts`: a write of which one part would ride and another not, or not with the same
   * transaction, is one unit. It waits whole, or its missing containers are made and it goes out.
   */
  private asUnit(edits: readonly Edit[]): {
    readonly now?: readonly Edit[];
    readonly rides?: readonly number[];
  } {
    if (this.rules.parts === 'split') return {};
    const by = edits.map((e) => this.provider(e));
    if (!edits.some((e, i) => by[i].length && !takesOut(e))) return {};
    if (by.every((b) => same(b, by[0]))) return {};
    const now = this.rules.parts === 'whole-now' && this.contained(edits, by);
    return now ? { now } : { rides: [...new Set(by.flat())] };
  }

  /** The edits with each container the base lacks made around them, or undefined where none can be. */
  private contained(
    edits: readonly Edit[],
    by: readonly (readonly number[])[],
  ): Edit[] | undefined {
    let tree = this.base;
    const out: Edit[] = [];
    for (const [i, e] of edits.entries()) {
      const made = by[i].length && !takesOut(e) ? this.inContainer(tree, e) : e;
      if (!made) return undefined;
      out.push(made);
      if (by[i].length && takesOut(e)) continue;
      const next = applied(tree, made);
      if (next === DETACHED) return undefined;
      tree = next;
    }
    return out;
  }

  /** A change as the set of the first container that is missing on its way, with nothing else in it. */
  private inContainer(tree: Node, e: Edit): Edit | undefined {
    const holder =
      e.k === 'insert' || e.k === 'move' ? e.at : e.at.slice(0, -1);
    const lacks = holder.findIndex(
      (_, i) => !holds(tree, e.at.slice(0, i + 1)),
    );
    if (lacks < 0) return e;
    if (e.k !== 'set' && e.k !== 'insert') return undefined;
    if (e.at.slice(lacks).some((s) => typeof s !== 'string')) return undefined;
    const field = this.keys[register(e.at).join('.')];
    const inner =
      e.k === 'set'
        ? e.v
        : new Rows(
            [{ name: e.name, key: keyIn(field, plain(e.v)), v: e.v }],
            field,
          );
    const v = (e.at.slice(lacks + 1) as string[]).reduceRight<Node>(
      (n, k) => ({ [k]: n }),
      inner,
    );
    return { k: 'set', at: e.at.slice(0, lacks + 1), v };
  }

  /**
   * The switch `removal`: a write that is applied to the base ends an older held removal it lies
   * below, unless the transaction that removed has itself put something there since.
   */
  private endRemovals(
    w: Change,
    e: Edit,
    p: readonly string[],
    ending?: number,
  ): void {
    if (this.rules.removal === 'stands') return;
    if (this.rules.ends === 'puts' && (takesOut(e) || e.k === 'move')) return;
    const strictly = overwrites(e) ? 1 : 0;
    const gone = this.held.filter((c) => {
      const at = this.placeOf(c);
      return (
        (takesOut(c.edit) || this.leavesNoPlace(c.edit, e)) &&
        c.id < w.id &&
        // a transaction ends its own when it writes; each plain write is by itself
        (c.txn === null ? c.made !== w.made : c.txn !== w.txn) &&
        // one that is published with it is under what is published after it
        (c.txn !== ending || c.txn === null) &&
        !w.blind.has(c.id) &&
        starts(p, at) &&
        p.length >= at.length + strictly &&
        !this.held.some(
          (h) =>
            h.id > c.id &&
            h.txn === c.txn &&
            !takesOut(h.edit) &&
            this.isAt(h, at),
        )
      );
    });
    this.held = this.held.filter((c) => !gone.includes(c));
    for (const c of gone) this.nameEnded(c);
  }

  /** A leaf put where a write has a record, or an array: what was in there is taken out. */
  private leavesNoPlace(over: Edit, e: Edit): boolean {
    if (this.rules.leaf === 'value' || over.k !== 'set') return false;
    if (e.at.length === over.at.length)
      return !overwrites(e) && !(over.v instanceof Rows);
    return typeof e.at[over.at.length] === 'string'
      ? !isNodeRec(over.v)
      : !(over.v instanceof Rows);
  }

  /** An intent whose value lies above a write takes the written value into it. */
  private takesIn(c: Change, e: Edit, p: readonly string[]): Change {
    if (c.edit.k !== 'set' && c.edit.k !== 'insert') return c;
    const at = target(c.edit);
    const above =
      this.rules.met === 'by-keys' ? place(this.view, at) : this.placeOf(c);
    const strictly = overwrites(e) ? 1 : 0;
    if (!above || !starts(p, above) || p.length < above.length + strictly)
      return c;
    const inner = { ...e, at: e.at.slice(at.length) };
    const v = applied(c.edit.v, inner);
    if (v !== DETACHED) return { ...c, edit: { ...c.edit, v } };
    if (this.rules.deep === 'left') return c;
    const alone = this.rules.deep === 'alone';
    if (alone && (takesOut(e) || e.k === 'move')) return c;
    // where its transaction has put something there itself since, that takes the write in
    const since = this.held.some((h) => {
      const to = this.placeOf(h);
      return (
        h.id > c.id &&
        h.txn === c.txn &&
        (h.edit.k === 'set' || h.edit.k === 'insert') &&
        to.length > above.length &&
        starts(p, to)
      );
    });
    if (alone && since) return c;
    const put = alone
      ? this.putAlone(c.edit.v, inner, this.keys[register(e.at).join('.')])
      : this.putIn(c.edit.v, inner, at, e);
    if (!put) return c;
    if (c.txn !== null && put.ended)
      (this.open.has(c.txn) ? this.ended : this.unmade).push({
        why: 'undone',
        made: c.made,
        txn: c.txn,
        at: [whereOf([...at, ...inner.at.slice(0, put.n)], c.edit)],
      });
    return { ...c, edit: { ...c.edit, v: put.v } };
  }

  /**
   * The value with the write in it, and an empty record for each step on the way to it that the
   * value lacks; and whether a leaf was there. In a row the value does not hold nothing is put.
   */
  private putAlone(
    v: Node,
    inner: Edit,
    field: string | undefined,
  ): Put | undefined {
    const way = overwrites(inner) ? inner.at.slice(0, -1) : inner.at;
    const fits = (n: number) => {
      const has = node(v, way.slice(0, n));
      return typeof inner.at[n] === 'string'
        ? isNodeRec(has as Node)
        : has instanceof Rows;
    };
    const n = way.findIndex((_, i) => !fits(i + 1)) + 1;
    const has = node(v, way.slice(0, n));
    const rest = inner.at.slice(n);
    if (!n || has === undefined || rest.some((s) => typeof s !== 'string'))
      return undefined;
    let put: Node;
    if (inner.k === 'set') put = inner.v;
    else if (inner.k === 'insert') {
      const { name, v: row } = inner;
      put = new Rows([{ name, key: keyIn(field, plain(row)), v: row }], field);
    } else return undefined;
    for (const k of [...rest].reverse()) put = { [k as string]: put };
    const next = applied(v, { k: 'set', at: way.slice(0, n), v: put });
    if (next === DETACHED) return undefined;
    return { v: next, n, ended: has !== ABSENT };
  }

  /** The other side of the switch `deep`: with the write goes what the base holds there. */
  private putIn(v: Node, inner: Edit, at: At, e: Edit): Put | undefined {
    const now = applied(this.base, e);
    if (now === DETACHED) return undefined;
    const way = overwrites(e) ? inner.at.slice(0, -1) : inner.at;
    for (let n = 1; n <= way.length; n++) {
      const has = node(v, way.slice(0, n));
      const next = inner.at[n];
      const fits =
        typeof next === 'string' ? isNodeRec(has as Node) : has instanceof Rows;
      if (fits) continue;
      const there = node(now, [...at, ...way.slice(0, n)]);
      if (there === undefined || there === ABSENT) return undefined;
      const put = applied(v, { k: 'set', at: way.slice(0, n), v: there });
      return put === DETACHED ? undefined : { v: put, n, ended: true };
    }
    return undefined;
  }

  /** For the rule set that merges by value: what was seen, what was written, the base. */
  private merged(a: Slot, m: Slot, t: Slot, path: readonly string[]): Slot {
    if (same(a, m)) return t;
    if (isRec(a) && isRec(m) && isRec(t)) {
      const out: Record<string, Val> = {};
      for (const k of new Set([...Object.keys(m), ...Object.keys(t)])) {
        const v = this.merged(slot(a, k), slot(m, k), slot(t, k), [...path, k]);
        if (v !== ABSENT) out[k] = v;
      }
      return out;
    }
    const field = this.keys[path.join('.')];
    if (!isArr(m)) return m;
    return (field === undefined ? mergeSlots : mergeKeyed(field))(a, m, t);
  }

  /**
   * The transactions a change needs: those of the held change that gives it what it is made in, or
   * to, where the base, or the base with the work of its own transaction, does not have it. Where
   * several put something there one after another, it is the last: that is what its author saw.
   */
  private provider(e: Edit, c?: Change): readonly number[] {
    if (this.rules.needs === 'as-shown') return this.providerAsShown(e);
    const giver = this.giver(e, c);
    return giver ? this.behindOf(giver) : [];
  }
  private giver(e: Edit, c?: Change): Change | undefined {
    const before = c ? this.held.slice(0, this.held.indexOf(c)) : this.held;
    const put = (list: readonly Change[]) => this.over(this.base, list);
    const goal = e.k === 'rename' ? e.at : target(e);
    const inside = e.k === 'insert' || !holds(put(before), goal);
    const at = inside ? goal.slice(0, -1) : goal;
    const has = (tree: Node): boolean => {
      if (!inside || this.rules.leaf === 'value') return holds(tree, at);
      const n = node(tree, at);
      // a leaf where the record was is no place for what is made in the record
      return typeof goal[at.length] === 'string'
        ? isNodeRec(n)
        : n instanceof Rows;
    };
    // of plain writes that wait each act is apart: one may lie in what another has put there
    const own = (h: Change) =>
      h.txn === c?.txn && (h.txn !== null || h.made === c.made);
    if (has(put(before.filter(own)))) return;
    let tree = this.base;
    let [was, by] = [has(tree), undefined as Change | undefined];
    for (const h of before) {
      const next = applied(tree, h.edit);
      if (next === DETACHED) continue;
      tree = next;
      const now = has(tree);
      if (now && !was) by = h;
      was = now;
    }
    return was ? by : undefined;
  }

  /** The other side of the switch `needs`: the change itself is part of what is asked. */
  private providerAsShown(e: Edit): readonly number[] {
    const goal = target(e);
    const inside = e.k === 'insert' || !holds(this.view, goal);
    const at = inside ? goal.slice(0, -1) : goal;
    const has = (tree: Node): boolean => {
      if (!inside || this.rules.leaf === 'value') return holds(tree, at);
      const n = node(tree, at);
      // a leaf where the record was is no place for what is made in the record
      return typeof goal[at.length] === 'string'
        ? isNodeRec(n)
        : n instanceof Rows;
    };
    if (has(this.base)) return [];
    let tree = this.base;
    for (const c of this.held) {
      const next = applied(tree, c.edit);
      if (next === DETACHED) continue;
      tree = next;
      if (has(tree)) return this.behindOf(c);
    }
    return [];
  }

  // ── the ends (rules 6, 7 and 8) ──

  private publishOwed(): void {
    for (;;) {
      this.publishFree();
      const t = this.nextOwed();
      if (t === undefined) return;
      this.publishEnded(t);
    }
  }

  private nextOwed(): number | undefined {
    if (this.rules.inside === 'lost') return this.owed[0];
    const waits = (t: number): number[] =>
      this.held
        .filter((c) => c.txn === t)
        .flatMap((c) => [
          ...this.provider(c.edit, c),
          ...(c.needs ?? []).filter(
            (u) => this.open.has(u) || this.owed.includes(u),
          ),
        ])
        .filter((u) => u !== t);
    const all = (t: number, met = new Set<number>()): Set<number> => {
      for (const u of waits(t))
        if (!met.has(u)) {
          met.add(u);
          all(u, met);
        }
      return met;
    };
    const ready = this.owed.filter(
      (t) => ![...all(t)].some((u) => this.open.has(u)),
    );
    // two that ended inside each other: the first to end goes first, and what it lacks is named;
    // one that only waits for such two goes after them
    return (
      ready.find((t) => !waits(t).length) ?? ready.find((t) => all(t).has(t))
    );
  }

  private publishEnded(txn: number): void {
    this.owed = this.owed.filter((t) => t !== txn);
    this.lost.push(...this.fallen.filter((l) => l.txn === txn));
    this.fallen = this.fallen.filter((l) => l.txn !== txn);
    const first = this.neededRiders(txn);
    const mine = this.held.filter((c) => c.txn === txn || first.has(c.made));
    let tree = this.base;
    const by: Change[] = [];
    const put = new Set<string>();
    for (const c of mine) {
      const next = this.putOn(tree, c, put);
      if (next === DETACHED) {
        if (renamedIn(c.edit)) this.fallWith(c, mine);
        if (this.isMoot(tree, c.edit) && !this.isGiven(c)) continue;
        // it moved a row that it took out itself since
        const out = (h: Change) =>
          h.id > c.id && h.edit.k === 'remove' && this.inRow(c, h.edit);
        if (c.edit.k === 'move' && mine.some(out)) continue;
        this.lost.push({
          made: c.made,
          txn: c.txn,
          at: places(c.edit),
          was: this.whyLost(tree, c),
          why: 'gone',
        });
        continue;
      }
      tree = next;
      by.push(c);
    }
    this.nameStayed(put);
    // a rider that waits for another one as well goes on waiting for that one
    this.held = this.held.map((c) =>
      c.rides && c.rides.length > 1 && waitsFor(c, txn)
        ? { ...c, rides: c.rides.filter((t) => t !== txn) }
        : c,
    );
    const riders = this.held.filter(
      (c) => waitsFor(c, txn) && !first.has(c.made),
    );
    this.standOver(by, txn);
    const taken = this.standOver(riders, txn);
    // one that has no place without the transaction that comes next goes out in the value of that one
    const fits = new Set(this.fitting(tree, riders).map((c) => c.id));
    this.held = this.held.filter((c) => !taken.has(c.id) || fits.has(c.id));
    this.held = this.held.filter((c) => c.txn !== txn && !first.has(c.made));
    if (this.rules.end === 'whole') this.publish(by, 'saved', tree);
    else {
      this.publish(by.slice(0, 1), 'saved');
      this.publish(by.slice(1), 'saved');
    }
    // as rule 7 left them: a rider that was written over is not sent
    const left = this.held.filter((c) => waitsFor(c, txn));
    this.held = this.held.filter((c) => !waitsFor(c, txn));
    this.publish(left, 'rider');
    this.release();
    this.redraw();
  }

  /** A change made on a document, a keyed row that is gone put back for it. */
  private putOn(
    tree: Node,
    c: Change,
    put: Set<string>,
  ): Node | typeof DETACHED {
    if (this.takesNoRow(tree, c, put)) return DETACHED;
    // rule 6a: what a peer wrote in there was hidden from who took it out: it stays
    const isThere = (n: Node) =>
      ![undefined, ABSENT].includes(node(n, c.edit.at) as never);
    if (
      c.tookOut !== undefined &&
      c.isUnseen &&
      isThere(tree) &&
      isThere(this.base)
    ) {
      stayed.set(put, [...(stayed.get(put) ?? []), c]);
      return tree;
    }
    let next = applied(...this.overStayed(tree, c, put));
    const drops = c.txn === null && this.rules.riderRow === 'dropped';
    if (next === DETACHED && !drops) next = this.broughtBack(tree, c, put);
    const holder = renamedIn(c.edit);
    if (next === DETACHED && holder) put.add(`@${this.spot(holder).join('/')}`);
    return next;
  }

  /** Rule 6a: a row put in again where the same author's removal of it was left out. */
  private overStayed(
    tree: Node,
    c: Change,
    put: ReadonlySet<string>,
  ): [Node, Edit] {
    const { edit } = c;
    if (edit.k !== 'insert') return [tree, edit];
    const key = this.keyOf(edit);
    if (key === undefined) return [tree, edit];
    const left = stayed.get(put) ?? [];
    const own = left.findLast(
      (o) => o.txn === c.txn && this.isRemovalOf(o, edit),
    );
    const was = own ? own.tookOut : c.formerly;
    const at = [...edit.at, { key, name: -1 }];
    const now = node(tree, at);
    if (was === undefined || now === undefined || now === ABSENT)
      return [tree, edit];
    stayed.set(
      put,
      left.filter((o) => o !== own),
    );
    const v = changedIn(was, edit.v, now);
    // it goes where its author put it; where the removal is over by itself it stands where the row does
    const without = own ? applied(tree, { k: 'remove', at }) : tree;
    return [without === DETACHED ? tree : without, { ...edit, v }];
  }
  /** Whether a change took out the keyed row that `edit` puts in. */
  private isRemovalOf({ edit: o, tookOut }: Change, edit: Edit): boolean {
    if (o.k !== 'remove' || edit.k !== 'insert' || tookOut === undefined)
      return false;
    const key = this.keyOf(edit);
    const list = this.spot(edit.at);
    if (key === undefined || !same(this.spot(o.at.slice(0, -1)), list))
      return false;
    const field = this.keys[register(edit.at).join('.')];
    return same(keyIn(field, plain(tookOut)) ?? null, key);
  }
  private nameStayed(put: ReadonlySet<string>): void {
    for (const { made, txn, edit } of stayed.get(put) ?? [])
      this.lost.push({ made, txn, at: places(edit), why: 'undone' });
  }

  /**
   * Of two transactions that need each other by a rename one goes first. A row it puts in under a
   * key that only the other one's rename has freed has no place yet, nor has what is in that row;
   * and where a rename has none, nothing written in its container after it has.
   */
  private takesNoRow(tree: Node, c: Change, put: Set<string>): boolean {
    const { edit } = c;
    const names = edit.at.flatMap((s) =>
      typeof s !== 'string' && 'name' in s ? [s.name] : [],
    );
    if (names.some((n) => put.has(`#${n}`))) return true;
    const p = this.spot(target(edit));
    if (p.some((_, i) => put.has(`@${p.slice(0, i).join('/')}`))) return true;
    if (edit.k !== 'insert') return false;
    const [list, key] = [node(tree, edit.at), this.keyOf(edit)];
    if (key === undefined || !(list instanceof Rows)) return false;
    const before = this.held.slice(0, this.held.indexOf(c));
    const freed = this.renamesAt(edit).some(
      (h) =>
        before.includes(h) &&
        !(h.txn === null ? h.made === c.made : h.txn === c.txn),
    );
    if (!freed || !list.rows.some((r) => same(r.key, key))) return false;
    put.add(`#${edit.name}`);
    return true;
  }

  /** Those that have a place in a document, each made after the ones before it. */
  private fitting(tree: Node, list: readonly Change[]): Change[] {
    const put = new Set<string>();
    return list.filter((c) => {
      const next = this.putOn(tree, c, put);
      if (next !== DETACHED) tree = next;
      return next !== DETACHED;
    });
  }

  /**
   * Rule 7: what is published now stands over the older held changes, as a plain write does. The
   * changes that the value of one of those has taken in.
   */
  private standOver(
    list: readonly Change[],
    txn: number | undefined,
  ): ReadonlySet<number> {
    const taken = new Set<number>();
    for (const c of list)
      if (c.edit.k === 'insert' || (c.edit.k === 'set' && c.edit.rekeys))
        this.held = this.held.map((h) => this.besideOf(h, c));
    if (this.rules.later === 'ends-older')
      for (const c of list) {
        const p =
          overwrites(c.edit) &&
          (this.rules.met === 'by-keys'
            ? place(this.view, c.edit.at)
            : this.placeOf(c));
        this.held = this.held.filter(
          (h) =>
            h.txn === txn ||
            h.id >= c.id ||
            c.blind.has(h.id) ||
            (!this.inRow(h, c.edit) &&
              !(
                c.edit.k === 'move' &&
                this.movesAt(h, this.spot(target(c.edit)))
              ) &&
              (!p ||
                !starts(this.placeOf(h), p) ||
                (!overwrites(h.edit) && !this.goesWith(h, c.edit, p)))),
        );
      }
    // a value that got another name and is written over there since: only the old name goes. One
    // that got a third name before that has no place any more, nor has what was renamed after it
    for (const c of list)
      for (const h of this.held) {
        if (h.edit.k !== 'rename' || h.id >= c.id || h.txn === txn) continue;
        if (!overwrites(c.edit) || c.blind.has(h.id)) continue;
        const p = this.placeOf(h);
        if (!same(this.spot(c.edit.at), p)) continue;
        const again = this.held.some(
          ({ id, edit }) =>
            id > h.id &&
            id < c.id &&
            edit.k === 'rename' &&
            same(this.spot(edit.at), p),
        );
        const { at } = h.edit;
        if (again) {
          this.fallWith(h, [
            ...list,
            ...this.held.filter((x) => x.txn === txn),
          ]);
          this.held = this.held.filter((x) => x !== h);
          this.lost.push({
            made: h.made,
            txn: h.txn,
            at: places(h.edit),
            why: 'gone',
          });
        } else
          this.held = this.held.map((x) =>
            x === h ? { ...h, edit: { k: 'delete', at } } : x,
          );
      }
    for (const c of list)
      this.endRemovals(c, c.edit, this.spot(c.edit.at), txn);
    if (this.rules.inner === 'left') return taken;
    // those of the list go out one after another: taken in as well, a row with no key is there twice
    const among = new Set(list.map((c) => c.id));
    const into = (h: Change, c: Change, p: readonly string[]): Change => {
      const next = this.takesIn(h, c.edit, p);
      if (next !== h) taken.add(c.id);
      return next;
    };
    for (const c of list) {
      if (c.rides && this.rules.inner === 'saved-only') continue;
      const at = overwrites(c.edit) ? c.edit.at : register(c.edit.at);
      const p = this.spot(at);
      this.held = this.held.map((h) =>
        h.txn === txn || among.has(h.id) || h.id > c.id || c.blind.has(h.id)
          ? h
          : into(h, c, p),
      );
    }
    return taken;
  }

  /** What others wrote in the container of a rename that is lost falls with it, and is named. */
  private fallWith(c: Change, mine: readonly Change[]): void {
    const fell = this.held.filter(
      (h) =>
        !mine.includes(h) && h.id > c.id && this.renamesAt(h.edit).includes(c),
    );
    this.held = this.held.filter((h) => !fell.includes(h));
    for (const { made, txn, edit } of fell)
      this.lost.push({ made, txn, at: places(edit), why: 'gone' });
  }

  /** A row put in before another one was given its key, which goes out first: both rows stand. */
  private besideOf(h: Change, c: Change): Change {
    const { edit } = h;
    if (h.id >= c.id || h.txn === c.txn || edit.k !== 'insert') return h;
    if (this.inRow(h, c.edit) || c.blind.has(h.id)) return h;
    const [at, v] =
      c.edit.k === 'insert'
        ? [c.edit.at, this.keyOf(c.edit)]
        : [renamedIn(c.edit) as At, plain((c.edit as { v: Node }).v)];
    if (v === undefined || !same(this.keyOf(edit), v)) return h;
    if (!same(this.spot(edit.at), this.spot(at))) return h;
    return { ...h, edit: { ...edit, beside: true } };
  }

  /** The riders an intent of a transaction lies in, and those that one lies in, by their acts. */
  private neededRiders(txn: number): ReadonlySet<number> {
    const out = new Set<number>();
    if (this.rules.inRider === 'after') return out;
    const ask = (c: Change): void => {
      const by = this.giver(c.edit, c);
      if (!by?.rides?.every((t) => t === txn) || out.has(by.made)) return;
      out.add(by.made);
      this.held.filter((h) => h.made === by.made).forEach(ask);
    };
    this.held.filter((c) => c.txn === txn).forEach(ask);
    // what is held in the container of a rename goes in the order it was written
    for (const h of this.held)
      if (
        h.rides?.every((t) => t === txn) &&
        (renamedIn(h.edit) || this.renamesAt(h.edit).length)
      )
        out.add(h.made);
    return out;
  }

  /** A removal that finds nothing to take out is over. A row told by no key may still be there. */
  private isMoot(tree: Node, e: Edit): boolean {
    if (this.rules.moot === 'named' || !takesOut(e)) return false;
    return !(node(tree, e.at.slice(0, -1)) instanceof Rows);
  }

  /** Whether another transaction still holds what a removal takes out. */
  private isGiven(c: Change): boolean {
    const by = this.giver(c.edit, c);
    if (!by || by.txn === c.txn) return false;
    const p = this.placeOf(c);
    const others = this.held
      .slice(0, this.held.indexOf(c))
      .filter((h) => h.txn !== c.txn || !starts(this.placeOf(h), p));
    return holds(this.over(this.base, others), c.edit.at);
  }

  private whyLost(tree: Node, c: Change): Lost['was'] {
    if (this.provider(c.edit, c).some((t) => this.open.has(t)))
      return 'in an open one';
    const back = c.row && applied(tree, c.row);
    // put back, the row would not have the place either
    if (!back || back === DETACHED || applied(back, c.edit) === DETACHED)
      return undefined;
    const list = c.row && node(tree, c.row.at);
    const key = c.row?.key;
    return list instanceof Rows && !list.rows.some((r) => same(r.key, key))
      ? 'in a gone row'
      : undefined;
  }

  /**
   * The switch `gone`: a keyed row that is not there is put back as the base had it last, edited.
   * Where that row has no place for the edit, its author's value is taken from the first step on.
   */
  private broughtBack(
    tree: Node,
    c: Change,
    put: Set<string>,
  ): Node | typeof DETACHED {
    if (this.rules.gone === 'dropped' || !c.row) return DETACHED;
    const { at, key, name, made } = c.row;
    const id = JSON.stringify([register(at), key]);
    const list = node(tree, at);
    if (put.has(id)) return this.edited(tree, c);
    if (this.rules.back === 'gone' && list instanceof Rows)
      if (list.rows.some((r) => same(r.key, key))) return DETACHED;
    // a row its author left as it was is not an edit: the removal stands
    const inner = c.edit.at.slice(at.length + 1);
    const wrote = applied(made, { ...c.edit, at: inner });
    if (wrote !== DETACHED && same(plain(wrote), plain(made))) return tree;
    const back = applied(tree, { ...c.row, name });
    if (back === DETACHED) return DETACHED;
    const next = this.edited(back, c);
    if (next !== DETACHED) put.add(id);
    return next;
  }
  private edited(tree: Node, c: Change): Node | typeof DETACHED {
    const now = applied(tree, c.edit);
    if (now !== DETACHED || !c.row || this.rules.last === 'as-made') return now;
    const row = c.row.at.length + 1;
    for (let n = row + 1; n < c.edit.at.length; n++) {
      const at = c.edit.at.slice(0, n);
      if (isNodeRec(node(tree, at))) continue;
      const was = node(c.row.made, at.slice(row));
      if (was === undefined || was === ABSENT) return DETACHED;
      const mended = applied(tree, { k: 'set', at, v: was });
      return mended === DETACHED ? mended : applied(mended, c.edit);
    }
    return DETACHED;
  }

  /** Sends changes as one envelope: each on the base, each under its own conditions. */
  /** What is held in a list stands where the author sees it beside what goes out there now. */
  private anchor(changes: readonly Change[], kind: Kind): void {
    const lists = changes.flatMap(({ edit: e }) =>
      e.k === 'insert' || e.k === 'move' ? [e.at] : [],
    );
    if (!lists.length || !this.held.length) return;
    let shown = this.view;
    if (kind === 'plain')
      for (const c of changes) {
        const next = applied(shown, c.edit);
        if (next !== DETACHED) shown = next;
      }
    for (const at of lists) {
      const list = node(shown, at);
      if (!(list instanceof Rows)) continue;
      const p = this.spot(at);
      const order = list.rows.map((_, j) => this.rowAt(list, j));
      const isHere = (c: Change) =>
        (c.edit.k === 'insert' || c.edit.k === 'move') &&
        same(this.spot(c.edit.at), p);
      const rowOf = (e: Edit): number =>
        e.k === 'insert'
          ? find(list, { name: e.name })
          : e.k === 'move'
            ? find(list, e.row)
            : -1;
      const here = new Set(this.held.filter(isHere).map((c) => rowOf(c.edit)));
      // those that are put, or moved, there after it are not there yet
      const later = new Set(here);
      this.held = this.held.map((c) => {
        const e = c.edit;
        if (!isHere(c) || (e.k !== 'insert' && e.k !== 'move')) return c;
        const i = rowOf(e);
        if (i < 0) return c;
        later.delete(i);
        const last = e.to.last && order.every((_, j) => j <= i || here.has(j));
        const before = order.filter((_, j) => j < i && !later.has(j));
        const to = { ...e.to, order: before, n: before.length, last };
        return { ...c, edit: { ...e, to } };
      });
    }
  }
  private publish(changes: readonly Change[], kind: Kind, given?: Node): void {
    if (this.rules.beside === 'as-seen') this.anchor(changes, kind);
    let next = given ?? this.base;
    const put = new Set<string>();
    if (!given)
      for (const c of changes) {
        const n = this.putOn(next, c, put);
        if (n !== DETACHED) next = n;
        else if (!this.isMoot(next, c.edit))
          this.lost.push({
            made: c.made,
            txn: c.txn,
            at: places(c.edit),
            why: 'gone',
          });
      }
    if (!given) this.nameStayed(put);
    const ops = opsOf(this.settled(), plain(next));
    const from = this.base;
    this.base = next;
    if (!ops.length) return;
    this.send(ops, kind, changes, plain(from), plain(next), (path) => {
      if (this.rules.conditions === 'end' && kind === 'saved')
        return this.now({});
      const at = changes.filter((c) =>
        registers(c.edit).some((p) => meets(p, path)),
      );
      const one = this.joined((at.length ? at : changes).map((c) => c.cond));
      const sent = this.regs.applied.get(this.origin);
      if (this.rules.ownSent === 'as-made' || sent === undefined) return one;
      return { ...one, seen: new Map(one.seen).set(this.origin, sent) };
    });
  }

  /** Takes up a plain write made with no intent on the document, as today. */
  flush(scope?: Scope): void {
    const next = this.pending;
    if (!next) return;
    this.pending = undefined;
    const made = this.pendingMade.splice(0);
    const from = this.settled();
    const ops = opsOf(from, next);
    if (!ops.length) return;
    this.base = this.named(this.base, next, '');
    const cond = scope && this.now(scope);
    const seen = (path: readonly string[]) => cond && this.limited(cond, path);
    this.send(ops, 'today', [], from, next, seen, made);
    this.redraw();
  }

  private send(
    ops: readonly RawOp[],
    kind: Kind,
    by: readonly Change[],
    from: Val,
    to: Val,
    seen: (path: readonly string[]) => Cond | undefined,
    made: readonly number[] = by.map((c) => c.made),
  ): void {
    const version = (this.numbers.get(this.origin) ?? 0) + 1;
    const stamped = this.regs.stamp(ops, seen);
    const s = ++this.clock.stamp;
    const env: Env = { o: this.origin, s, version, ops: stamped };
    this.numbers.set(this.origin, version);
    this.regs.take(env);
    const after = this.regs.document();
    this.sent.push({ env, kind, by, made, from, to, after });
    this.base = this.named(this.base, after, '');
  }

  // ── the base moves (rules 2, 3 and 10) ──

  private over(tree: Node, held: readonly Change[] = this.held): Node {
    for (const c of held) {
      const next = applied(tree, c.edit);
      if (next !== DETACHED) tree = next;
    }
    return tree;
  }

  private redraw(): void {
    if (!this.held.length) this.away = [];
    this.held = this.held.map((c) => this.lastRow(c));
    this.view = this.rules.shows === 'base' ? this.base : this.over(this.base);
  }

  /** What came in moved the registers: the base is made again, and what an intent hides is noted. */
  private rebase(before: Cond): void {
    const from = this.base;
    this.base = this.named(from, this.regs.document(), '');
    this.held = this.held.map((c) => {
      const { edit } = c;
      if (c.hides && (!takesOut(edit) || c.isUnseen)) return c;
      let { at } = edit;
      if (edit.k === 'move') {
        const { moveHides } = this.rules;
        const [a, b] = [node(from, at), node(this.base, at)];
        if (moveHides === 'nothing' || !(a instanceof Rows)) return c;
        if (!(b instanceof Rows)) return c;
        const list = (n: Rows) => n.rows.map((r) => plain(r.v));
        const is = followed(list(a), list(b), a.field);
        const j = find(a, edit.row);
        const still = rising(is.filter((x) => x >= 0));
        const moves = j >= 0 && is.includes(j) && !still.has(j);
        return moves ? { ...c, hides: before } : c;
      }
      if (edit.k === 'insert') {
        const key = keyIn(this.keys[register(at).join('.')], plain(edit.v));
        if (key === undefined) return c;
        at = [...at, { key, name: edit.name }];
      }
      if (edit.k === 'rename') at = target(edit);
      const was = node(from, at);
      const is = node(this.base, at);
      if (is === undefined) return c;
      const value = (n: Node | typeof ABSENT): Slot =>
        typeof n === 'symbol' ? ABSENT : plain(n);
      if (was !== undefined && same(value(was), value(is))) return c;
      return { ...c, hides: c.hides ?? before, isUnseen: true };
    });
  }

  private fresh(v: Val, at: At): Node {
    const whole = register(at).length === at.length;
    return this.named(undefined, v, whole ? register(at).join('.') : '*');
  }

  /** A value with its rows named: a row that was there keeps its name. */
  private named(old: Node | undefined, v: Val, path: string): Node {
    if (isRec(v))
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [
          k,
          this.named(
            isNodeRec(old) && Object.hasOwn(old, k) ? old[k] : undefined,
            x,
            path ? `${path}.${k}` : k,
          ),
        ]),
      );
    if (!isArr(v)) return v;
    const field = this.keys[path];
    const was = old instanceof Rows ? old.rows : [];
    const from = was.map((r) => plain(r.v));
    const is =
      this.rules.rows === 'place'
        ? inPlace(from, v, field)
        : followed(from, v, field, sharesField);
    const rows = v.map((x, i): Row => {
      const row = was[is[i]] as Row | undefined;
      const back = this.away.findIndex(
        (a) => !row && a.path === path && a.i === i && same(a.was, x),
      );
      const name =
        row?.name ??
        (back < 0 ? ++this.clock.names : this.away.splice(back, 1)[0].name);
      return {
        name,
        key: keyIn(field, x),
        v: this.named(row?.v, x, `${path}.*`),
      };
    });
    was.forEach((r, i) => {
      if (!is.includes(i))
        this.away.push({ path, i, was: from[i], name: r.name });
    });
    return new Rows(rows, field);
  }
}

export const isObject = (v: Node | Val): boolean =>
  typeof v === 'object' && v !== null;

// ── what an act writes ──────────────────────────────────────────────────────

export type Write =
  /** A leaf or a record through the store. */
  | { readonly w: 'set'; readonly p: string; readonly v: Val }
  | { readonly w: 'delete'; readonly p: string }
  /** A place in a row, through the store: written, or taken out where no value is given. */
  | {
      readonly w: 'in-row';
      readonly id: Val;
      readonly p: string;
      readonly v?: Val;
    }
  /** A field of a row, through the store or by a set of the whole array. */
  | {
      readonly w: 'cell' | 'cell-whole';
      readonly id: Val;
      readonly f: string;
      readonly v: Val;
      /** The mark of the row where the list gets one under a key that is new to it. */
      readonly m?: string;
    }
  | {
      readonly w: 'push' | 'first';
      readonly id: Val;
      readonly v: Val;
      readonly m?: string;
    }
  | { readonly w: 'cut' | 'top' | 'bottom'; readonly id: Val }
  /** One whole set that edits a row and takes another out. */
  | {
      readonly w: 'edit-and-cut';
      readonly id: Val;
      readonly v: Val;
      readonly cut: Val;
    }
  /** A field of a record put under another name, by a write of the record. */
  | { readonly w: 'rename'; readonly p: string; readonly to: string }
  /** A row taken out of the array and put elsewhere, as it is shown. */
  | { readonly w: 'archive'; readonly id: Val }
  /** A row put after another. */
  | {
      readonly w: 'after';
      readonly id: Val;
      readonly v: Val;
      readonly row: Val;
    }
  /**
   * A list of plain values, or of lists: an item written through the store, or one put in, taken out
   * or moved by a write of the list. `i` and `to` count round the list, `end` is after the last.
   */
  | {
      readonly w: 'item';
      readonly p: string;
      readonly i: number | 'end';
      readonly v: Val;
    }
  | {
      readonly w: 'item-in';
      readonly p: string;
      readonly i: number | 'end';
      readonly v: Val;
    }
  | { readonly w: 'item-out'; readonly p: string; readonly i: number }
  | {
      readonly w: 'item-to';
      readonly p: string;
      readonly i: number;
      readonly to: number;
    }
  /** Whatever a pinned history needs: written at `path`, the whole document by default. */
  | {
      readonly w: 'do';
      readonly to: (doc: Rec) => Rec;
      readonly path?: Wrote['path'];
    };

const writtenItem = (
  w: Extract<Write, { w: `item${string}` }>,
  doc: Rec,
): Wrote | undefined => {
  const path = w.p.split('.').map((s) => (/^\d+$/.test(s) ? Number(s) : s));
  const list = path.reduce<unknown>((v, k) => (v as any)?.[k], doc);
  if (!isArr(list)) return undefined;
  const to = (next: Val, at: readonly (string | number)[] = path): Wrote => {
    const put = (v: Val, n: number): Val => {
      if (n === at.length) return next;
      const k = at[n];
      if (isArr(v)) return v.with(k as number, put(v[k as number], n + 1));
      return { ...(v as Rec), [k]: put((v as Rec)[k], n + 1) };
    };
    return { doc: put(doc, 0) as Rec, path: at };
  };
  if (w.w === 'item-in') {
    const i = w.i === 'end' ? list.length : w.i % (list.length + 1);
    return to(list.toSpliced(i, 0, w.v));
  }
  if (!list.length) return undefined;
  const i = (w.i === 'end' ? list.length - 1 : w.i) % list.length;
  if (w.w === 'item') return to(w.v, [...path, i]);
  const others = list.toSpliced(i, 1);
  if (w.w === 'item-out') return to(others);
  const n = w.to % list.length;
  return n === i ? undefined : to(others.toSpliced(n, 0, list[i]));
};

/** `mark` tells the row where a history is played again without some of its acts. */
export const written =
  (w: Write, mark?: string) =>
  (doc: Rec): Wrote | undefined => {
    if (w.w === 'do') return { doc: w.to(doc), path: w.path ?? [] };
    if (
      w.w === 'item' ||
      w.w === 'item-in' ||
      w.w === 'item-out' ||
      w.w === 'item-to'
    )
      return writtenItem(w, doc);
    if (w.w === 'set' || w.w === 'delete') {
      const path = w.p.split('.');
      const above = path
        .slice(0, -1)
        .reduce<Slot>((v, k) => (isRec(v) ? slot(v, k) : ABSENT), doc);
      const last = path[path.length - 1];
      if (!isRec(above)) return undefined;
      if (w.w === 'delete' && !Object.hasOwn(above, last)) return undefined;
      return { doc: graft(doc, path, w.w === 'set' ? w.v : ABSENT), path };
    }
    if (w.w === 'rename') {
      const path = w.p.split('.');
      const holder = path
        .slice(0, -1)
        .reduce<Slot>((v, k) => (isRec(v) ? slot(v, k) : ABSENT), doc);
      const { [path[path.length - 1]]: v, ...rest } = isRec(holder)
        ? holder
        : {};
      if (v === undefined) return undefined;
      const at = path.slice(0, -1);
      const next = { ...rest, [w.to]: v };
      return { doc: at.length ? graft(doc, at, next) : next, path: at };
    }
    const rows = slot(doc, 'rows');
    if (!isArr(rows)) return undefined;
    const to = (list: readonly Val[], path: Wrote['path'] = ['rows']) => ({
      doc: { ...doc, rows: list },
      path,
    });
    // a row with an id the screen already shows is not put in a second time
    if (w.w === 'push' || w.w === 'first')
      if (rows.some((r) => isRec(r) && `${r['id']}` === `${w.id}`))
        return undefined;
    if (w.w === 'push' || w.w === 'first') {
      const put = { id: w.id, t: w.v, ...(w.m && { m: w.m }) };
      return to(w.w === 'push' ? [...rows, put] : [put, ...rows]);
    }
    if (w.w === 'after') {
      const i = rowIds(doc).indexOf(String(w.row)) + 1;
      if (!i || rowIds(doc).includes(String(w.id))) return undefined;
      return to([...rows.slice(0, i), { id: w.id, t: w.v }, ...rows.slice(i)]);
    }
    const i = rows.findIndex((r) =>
      mark === undefined ? isRec(r) && same(r['id'], w.id) : markOf(r) === mark,
    );
    if (i < 0) return undefined;
    const row = rows[i] as Rec;
    const others = rows.filter((_, j) => j !== i);
    const edited = (f: string, v: Val) =>
      rows.map((r, j) => (j === i ? { ...row, [f]: v } : r));
    switch (w.w) {
      case 'cell':
        return to(edited(w.f, w.v), ['rows', i, w.f]);
      case 'cell-whole':
        const { m } = w;
        if (!m || rows.some((r) => isRec(r) && same(r['id'], w.v)))
          return to(edited(w.f, w.v));
        return to(
          rows.map((r, j) => (j === i ? { ...row, [w.f]: w.v, m } : r)),
        );
      case 'in-row': {
        const path = w.p.split('.');
        const inner = written(
          w.v === undefined
            ? { w: 'delete', p: w.p }
            : { w: 'set', p: w.p, v: w.v },
        )(row);
        return (
          inner &&
          to(
            rows.map((r, j) => (j === i ? inner.doc : r)),
            ['rows', i, ...path],
          )
        );
      }
      case 'cut':
        return to(others);
      case 'top':
        return i === 0 ? undefined : to([row, ...others]);
      case 'bottom':
        return i === rows.length - 1 ? undefined : to([...others, row]);
      case 'edit-and-cut': {
        if (same(w.id, w.cut)) return undefined;
        if (!rows.some((r) => isRec(r) && same(r['id'], w.cut)))
          return undefined;
        return to(
          edited('u', w.v).filter((r) => !isRec(r) || !same(r['id'], w.cut)),
        );
      }
      case 'archive': {
        const old = slot(doc, 'old');
        const at = String(w.id);
        return {
          doc: {
            ...doc,
            rows: others,
            old: { ...(isRec(old) ? old : {}), [at]: row },
          },
          path: [],
        };
      }
    }
  };

/**
 * What the record tells a row by, whatever the replica knows of it: a mark `m` that no write
 * changes, where the history gives its rows one, and otherwise the `id`.
 */
export const markOf = (r: Val): string | undefined =>
  !isRec(r)
    ? undefined
    : 'm' in r
      ? `${r['m']}`
      : 'id' in r
        ? `${r['id']}`
        : undefined;

export const gather = (v: Slot, at: string, out: Map<string, Leaf>): void => {
  const under = (k: string) => (at ? `${at}/${k}` : k);
  if (isArr(v)) {
    out.set(under('[]'), true);
    v.forEach((r, i) => gather(r, under(markOf(r) ?? `#${i}`), out));
  } else if (isRec(v)) {
    out.set(under('{}'), true);
    for (const k of Object.keys(v)) gather(v[k], under(k), out);
  } else if (v !== ABSENT) out.set(at, v);
};
export const whole = new WeakMap<object, ReadonlyMap<string, Leaf>>();
/**
 * Every leaf by its place, a row by its mark. A record and a list
 * have a mark of their own, so an empty one is not none.
 */
export const leaves = (v: Slot, at = ''): ReadonlyMap<string, Leaf> => {
  const known = !at && isRec(v) ? whole.get(v) : undefined;
  if (known) return known;
  const out = new Map<string, Leaf>();
  gather(v, at, out);
  if (!at && isRec(v)) whole.set(v, out);
  return out;
};
export type Diff = {
  readonly at: string;
  readonly from: Leaf | typeof ABSENT;
  readonly to: Leaf | typeof ABSENT;
};
export const differ = (a: Slot, b: Slot, at = ''): Diff[] => {
  const [x, y] = [leaves(a, at), leaves(b, at)];
  return [...new Set([...x.keys(), ...y.keys()])].flatMap((k) => {
    const from = x.has(k) ? (x.get(k) as Leaf) : ABSENT;
    const to = y.has(k) ? (y.get(k) as Leaf) : ABSENT;
    return from === to ? [] : [{ at: k, from, to }];
  });
};
export const under = (a: string, b: string): boolean =>
  a === b || a.startsWith(`${b}/`);
/** The row a place is in, or the place: the fold keeps or drops a row whole. */
export const inRow = (at: string): string =>
  /^rows\/[^/]+(?=\/)/.exec(at)?.[0] ?? at;
export const isMark = (at: string): boolean =>
  at.endsWith('{}') || at.endsWith('[]');
/** The place a change stands for: a record or a list that comes or goes stands for all below it. */
export const rooted = (at: string): string =>
  isMark(at) && at.length > 2 ? at.slice(0, -3) : at;
export const is = (doc: ReadonlyMap<string, Leaf>, at: string): Diff['to'] =>
  doc.has(at) ? (doc.get(at) as Leaf) : ABSENT;
/** Whether anything is at a place, of whatever kind. */
export const stood = (doc: Val, at: string): boolean =>
  [at, `${at}/{}`, `${at}/[]`].some((x) => leaves(doc).has(x));
/** Whether one change touches the place of another. */
export const touches = (a: string, b: string): boolean =>
  under(rooted(a), rooted(b)) || under(rooted(b), rooted(a));
/** A change that writes over a place, or takes out or replaces what the place is in. */
export const writesOver = (d: Diff, at: string): boolean =>
  under(at, rooted(d.at));
/** A change after which another is not to be looked for: it wrote over it, or put something there. */
export const undoes = (d: Diff, c: Diff): boolean =>
  c.to === ABSENT
    ? d.to !== ABSENT && touches(d.at, c.at)
    : writesOver(d, c.at);
export const rowIds = (doc: Val): string[] => {
  const rows = isRec(doc) ? slot(doc, 'rows') : ABSENT;
  return isArr(rows) ? rows.map((r) => markOf(r) ?? JSON.stringify(r)) : [];
};
/** Whether the rows two documents both have stand in one order. */
export const sameOrder = (a: Rec, b: Rec): boolean => {
  const [x, y] = [rowIds(a), rowIds(b)];
  return same(
    x.filter((id) => y.includes(id)),
    y.filter((id) => x.includes(id)),
  );
};
/** Two rows whose order is a write's: it put them the other way round, or put one of them in. */
export type Flip = readonly [string, string];
export const flipped = (from: Rec, to: Rec): Flip[] => {
  const [was, now] = [rowIds(from), rowIds(to)];
  if (new Set(was).size < was.length || new Set(now).size < now.length)
    return [];
  return now.flatMap((x, i) =>
    now
      .slice(i + 1)
      .filter((y) => {
        const [a, b] = [was.indexOf(x), was.indexOf(y)];
        return a < 0 || b < 0 ? a !== b : b < a;
      })
      .map((y): Flip => [x, y]),
  );
};
/** Whether two rows stand so, where both are there. */
/** The rows that do not keep their order from one document to the next. */
export const shifted = (from: Rec, to: Rec): ReadonlySet<string> => {
  const was = rowIds(from);
  const now = rowIds(to).filter((x) => was.includes(x));
  const still = rising(now.map((x) => was.indexOf(x)));
  return new Set(now.filter((x) => !still.has(was.indexOf(x))));
};
/** The rows that one document has moved, and that another one shows in an order of its own. */
export const displaced = (from: Rec, to: Rec, on: Rec): ReadonlySet<string> => {
  const other = flipped(to, on).flat();
  return new Set([...shifted(from, to)].filter((x) => other.includes(x)));
};
export const stand = (doc: Rec, [x, y]: Flip): boolean => {
  const ids = rowIds(doc);
  const [i, j] = [ids.indexOf(x), ids.indexOf(y)];
  return i < 0 || j < 0 || i < j;
};

// ── a history, and the record kept beside it ────────────────────────────────

export type Who = 'A' | 'B' | 'C';
export type Act =
  | {
      readonly t: 'write';
      readonly at: Who;
      readonly txn?: number;
      readonly w: Write;
      readonly bump?: boolean;
      /** Made in a scope opened with the frontier the replica marked last. */
      readonly scoped?: boolean;
      readonly now?: boolean;
      /** The row it is about, where that is not told by its `id`. */
      readonly mark?: string;
    }
  | { readonly t: 'end' | 'abort'; readonly at: Who; readonly txn: number }
  | { readonly t: 'tick' | 'mark' | 'destroy'; readonly at: Who }
  /** The next envelope of `from` reaches `at`. */
  | {
      readonly t: 'take' | 'hydrate';
      readonly at: Who;
      readonly from: Who;
      readonly now?: boolean;
    };
/** `now` is a call with no take-up before it: what is owed is published by the call itself. */
export const atOnce = (a: Act): Act =>
  a.t === 'write' || a.t === 'take' || a.t === 'hydrate'
    ? { ...a, now: true }
    : a;

/** One write that took effect. */
export type Made = {
  readonly n: number;
  readonly act: number;
  readonly at: Who;
  readonly txn: number | null;
  readonly changes: readonly Diff[];
  /** The writes its author saw, per register, and those that were hidden there. */
  readonly saw: ReadonlySet<string>;
  readonly unseen: ReadonlySet<string>;
  /** Those the screen showed, whatever frontier the write was made under. */
  readonly onScreen: ReadonlySet<string>;
  /** Everything up to the first write an open intent covers: what a plain write has to cite. */
  readonly owes: ReadonlySet<string>;
  /** Everything from the first write on that arrived under an intent still there. */
  readonly beside: ReadonlySet<string>;
  readonly structural: boolean;
  readonly flips: readonly Flip[];
  /** The rows it moved. */
  readonly shifted: ReadonlySet<string>;
  /** The transactions it needs by a rename, its own or one held before it. */
  readonly needs: readonly number[];
  /** The lists and records in which it gives a row another key, or a value another name. */
  readonly renames: readonly string[];
  /** The writes of others its replica held when it was made. */
  readonly near: ReadonlySet<number>;
  /** The base when it was made, and the document before it and after. */
  readonly base: Rec;
  readonly before: Rec;
  readonly doc: Rec;
  /** How many envelopes had come by then. */
  readonly had: number;
  readonly bump: boolean;
  /** Its author's own held writes that showed nothing then, by where they are. */
  readonly blind: readonly { readonly n: number; readonly at: string }[];
  /** The places where the base already held what was written. */
  readonly idle: ReadonlySet<string>;
  /** The transactions a plain write rides with, and whether it did when it was made. */
  rode?: readonly number[];
  waited?: boolean;
};
/** The place of a target as the record names it; a row told by no key stands for its array. */
export const whereOf = (at: At, e: Edit): string => {
  const out: string[] = [];
  for (const s of at) {
    if (typeof s === 'string') out.push(s);
    else if ('key' in s) out.push(String(s.key));
    else {
      const id = e.k === 'insert' ? keyIn('id', plain(e.v)) : undefined;
      if (id === undefined) break;
      out.push(String(id));
    }
  }
  return out.join('/');
};
export const placed = (e: Edit): string => whereOf(target(e), e);
/** What a change is named by: a rename by its row, or value, under both keys or names. */
export const places = (e: Edit): string[] => {
  if (e.k === 'rename') return [whereOf(e.at, e), placed(e)];
  if (e.k !== 'set' || !e.rekeys) return [placed(e)];
  const row = e.at.slice(0, -1);
  const to = [...row.slice(0, -1), { key: plain(e.v) }];
  return [whereOf(row, e), whereOf(to, e)];
};
/** Whether a name of what did not hold covers a place. */
export const speaksOf = (l: Lost, at: string): boolean =>
  l.at.some((p) => under(rooted(at), p));
/**
 * Whether the author of `o` saw what `m` had written at a place, both on one replica. A transaction
 * saw all it wrote.
 */
export const sawIt = (o: Made, m: Made, at: string): boolean =>
  o.at !== m.at ||
  (o.txn !== null && o.txn === m.txn) ||
  !o.blind.some((b) => b.n === m.n && touches(b.at, at));
/** The outermost place a write took out, or with `puts` put in, of one that went with it. */
export const top = (m: Made, c: Diff, puts = false): Diff => {
  const by = m.changes.filter(
    (x) =>
      (puts || c.to === ABSENT) &&
      (x.to === ABSENT) === (c.to === ABSENT) &&
      isMark(x.at) &&
      under(c.at, rooted(x.at)),
  );
  return by.reduce(
    (a, b) => (rooted(b.at).length < rooted(a.at).length ? b : a),
    c,
  );
};
export type Arrived = {
  readonly dot: string;
  readonly o: string;
  readonly path: string;
  readonly changes: readonly Diff[];
  /** What the base showed otherwise once it had arrived. */
  readonly moved: readonly Diff[];
  /** Rows the base had kept stand in another order since. */
  readonly turned: boolean;
  /** The rows that did not keep their order. */
  readonly shifted: ReadonlySet<string>;
  /** Of those the ones that the screen showed in another order than the base. */
  readonly displaced: ReadonlySet<string>;
  /** The document it was shown in first. */
  readonly on: ReadonlyMap<string, Leaf>;
  /** The held writes that stood where it wrote when it arrived. */
  readonly under: readonly Made[];
  readonly epoch: number;
  /** What of it the screen has not shown at any moment since. */
  hid: readonly Part[];
  /** A snapshot without it was loaded since: it is no longer there. */
  lapsed?: boolean;
};
/** A place a write changed, or two rows it put the other way round. */
export type Part = Diff & { readonly flip?: Flip };
export const ofFlip = (flip: Flip): Part => ({
  at: 'rows/[]',
  from: true,
  to: true,
  flip,
});
export const onIt = (
  doc: Rec,
  has: ReadonlyMap<string, Leaf>,
  p: Part,
): boolean => {
  if (!p.flip) return is(has, p.at) === p.to;
  const [i, j] = p.flip.map((x) => rowIds(doc).indexOf(x));
  return i >= 0 && i < j;
};
/** Of what came, by its dot: what is hidden, what a write has to cite, what came beside an intent. */
export type Sight = {
  readonly hid: ReadonlySet<string>;
  readonly owes: ReadonlySet<string>;
  readonly beside: ReadonlySet<string>;
};
export type State = 'open' | 'ended' | 'aborted';

export type Setup = {
  readonly keyed: boolean;
  readonly peers?: 2 | 3;
  readonly start?: Rec;
  /** Lists of plain values, whose items the record kept here cannot tell apart. */
  readonly bare?: boolean;
};
export const START: Rec = {
  x: 'x0',
  a: { b: 'b0', c: 'c0' },
  rows: [
    { id: '1', t: 't1', u: 'u1' },
    { id: '2', t: 't2', u: 'u2' },
    { id: '3', t: 't3', u: 'u3' },
  ],
};

export const NOT_LEFT =
  'P6 a saved edit in a keyed row that is gone is not left to the fold';
export const NOT_KEPT =
  'P6 a saved write in what an open transaction added does not wait for it';
export const FIELDS =
  'a record put where another was taken out is written: the fields of the old one come back';
export const CONTAINER = 'P3 carries a container its author did not make';
export const DROPPED =
  'a plain write is dropped whole with the transaction it waited for, and is named';
export const UNSAID =
  'P2 a plain write is dropped with a transaction and is not named';
export const COVERED =
  'a plain write that waited was written over by its own transaction, which then aborted';
export const WAITED =
  'a write is under an older intent its author did not see: it had waited';
export const TWICE = 'a plain write waits for two transactions';
export const UNMADE =
  'a saved removal, or what a value held, is ended by a write below it, and is named';
export const BESIDE =
  "a peer's write is left uncited: with it came one that an intent hid";
export const COPIED = 'a value of a transaction is copied elsewhere by the app';
export const ORDER =
  'rows stand otherwise than written: another held write moved or put in some';
export const RETURNS =
  'a write its author did not see is on top of what was just written';
export const THROUGH =
  "a peer's write its author did not see comes through what was just written";
export const HIDDEN =
  'a good end shows a saved write that was hidden until then';
export const WITH_IT =
  'a saved write is lost with the transaction it waited for';
export const EACH_OTHER =
  'a saved write is lost: two transactions were each inside the other';
export const SINCE =
  'a write is lost: a peer took its place away while it was held';
export const STAYED =
  'a removal is left out: a peer wrote in what it took out, hidden from its author';
export const LOADED =
  'a removal is left out: a state was loaded that has otherwise what it took out';
export const MET = "a good end changes the document where a peer's write is";
export const NOT_THERE =
  'a held write left the screen: a row with no key was not told';
export const NOT_TOLD =
  'a removal is named as lost: with no key it cannot be told whether the row is there';
export const ROW_BACK =
  'a row one write took out is put back by a later saved write in it';
export const NOT_HELD =
  'a write in a row that the whole list of an older held write lacks is not taken into that list';
export const OVER_NAMED =
  'a write that was written over since is named as lost';
export const OWN_OVER =
  'a write that lost its place with an aborted transaction is under a later one of its own';
export const TAKEN_LATER =
  'a saved write is sent, and a later saved removal of all it is in takes it out unseen';
export const NOT_READ_BACK = 'P9 what a transaction writes does not read back';
export const NOT_WRITTEN =
  'P9 after a write the document is not what was written';
export const MOVES = 'P10 publishing what was saved changes the document';
export const SHOWN_LOST =
  'P6 a saved write that was shown at its good end is lost';
export const UNTRUE = 'P11 a name is not true';
export const UNREAD =
  'P12 a write is held back, and neither `holding` nor `behind` says so';
export const STUCK = 'P12 `holding` or `behind` is true with nothing held back';
export const BUMPED = 'a bump stands over every write that did not see it';
export const ROW_GONE = 'P2 a plain write in a row that is gone is dropped';
export const LATE =
  'P6 what is owed is not published by the next call that reads the document whole';
export const NEEDLESS =
  'P3 a plain write that needs no transaction is not sent at its take-up';
export const FOREIGN =
  'P6 a saved envelope carries a change its author did not make';
export const PUT_BACK =
  'P6 a row is put back otherwise than the base had it last, but for the edit';

export const ONE_KEY =
  'two replicas write at one key at once, and the fold tells rows by their key';
export const SILENT = 'a write is neither sent, nor named, nor written over';
export type Eve = NonNullable<ReturnType<World['eve']>>;

export class World {
  readonly clock = new Clock();
  readonly all: Replica[];
  readonly acts: Act[] = [];
  readonly made: Made[] = [];
  /** Where a state was loaded, and when. */
  readonly loads: { readonly at: Who; readonly act: number }[] = [];
  readonly txns = new Map<number, State>();
  /** The acts that wrote nothing, and still had what was owed published. */
  readonly idle = new Set<number>();
  readonly faults = new Set<string>();
  /** What a promise does not cover, each kind by its name. */
  readonly named = new Map<string, number>();
  readonly start: Rec;
  private readonly arrived = new Map<string, Arrived[]>();
  private readonly passed = new Map<string, number>();
  private readonly marks = new Map<
    string,
    { cond: Cond; had: ReadonlySet<string>; sight: Sight }
  >();
  private readonly checked = new Map<string, number>();
  /** Per transaction the document it was published into; with nothing to send, those it may have met. */
  private readonly into = new Map<number, readonly Rec[]>();
  /** Per transaction the document at its end, and when that was. */
  private readonly ends = new Map<
    number,
    { readonly act: number; readonly doc: Rec; readonly had: number }
  >();
  private readonly told = new Map<string, readonly [number, number, number]>();
  private readonly first: Env;
  private readonly initial: ReadonlySet<Leaf>;

  constructor(
    readonly rules: Rules,
    readonly setup: Setup,
  ) {
    this.start = setup.start ?? START;
    this.initial = new Set(leaves(this.start).values());
    const env: Env = {
      o: '0',
      s: 0,
      version: 1,
      ops: [
        {
          kind: 'set',
          path: [],
          next: this.start,
          prev: ABSENT,
          cites: [],
          epoch: 0,
        },
      ],
    };
    this.first = env;
    const keys: Keys = setup.keyed ? { rows: 'id' } : {};
    this.all = (['A', 'B', 'C'] as const)
      .slice(0, setup.peers ?? 2)
      .map((o) => new Replica(o, rules, keys, this.clock, env));
    for (const r of this.all) this.arrived.set(r.origin, []);
  }

  at(o: Who): Replica {
    return this.all.find((r) => r.origin === o) as Replica;
  }
  doc(o: Who): Rec {
    return this.at(o).shown();
  }
  count(name: string): void {
    this.named.set(name, (this.named.get(name) ?? 0) + 1);
  }

  run(acts: readonly Act[]): this {
    for (const act of acts) this.play(act);
    return this;
  }

  /** Everything that is open ends in one way, and everything sent is delivered. */
  close(how: 'end' | 'abort' | 'mixed' = 'end'): this {
    const open = [...this.txns].filter(([, s]) => s === 'open');
    open.forEach(([txn], i) => {
      const at = this.made.find((m) => m.txn === txn)?.at ?? 'A';
      const t = how === 'mixed' ? (i % 2 ? 'end' : 'abort') : how;
      this.play({ t, at, txn });
    });
    this.deliver();
    this.atEnd();
    return this;
  }

  /** Everything `from` has sent reaches `at`. */
  pass(from: Who, at: Who): this {
    this.play({ t: 'tick', at: from });
    while ((this.passed.get(from + at) ?? 0) < this.at(from).sent.length)
      this.play({ t: 'take', at, from });
    return this;
  }

  deliver(): this {
    for (let again = 0; again < 4; again++)
      for (const { origin: x } of this.all) {
        this.play({ t: 'tick', at: x as Who });
        for (const { origin: y } of this.all)
          if (x !== y) this.pass(x as Who, y as Who);
      }
    return this;
  }

  play(act: Act): void {
    const r = this.at(act.at);
    if (r.destroyed && act.t !== 'take') return;
    if (act.t === 'write' && act.txn !== undefined)
      if ((this.txns.get(act.txn) ?? 'open') !== 'open') return;
    this.acts.push(act);
    if (act.t !== 'end' && act.t !== 'abort' && act.t !== 'destroy') {
      const now = 'now' in act && act.now;
      if (act.t === 'hydrate' && !now) this.settle(this.at(act.from));
      if (!now) this.settle(r);
    }
    let refused = false;
    const eves = [r, ...(act.t === 'hydrate' ? [this.at(act.from)] : [])].map(
      (x) => [x, this.eve(x)] as const,
    );
    switch (act.t) {
      case 'write': {
        this.write(r, act);
        break;
      }
      case 'end':
      case 'abort': {
        if (this.txns.get(act.txn) !== 'open') return;
        this.txns.set(act.txn, act.t === 'end' ? 'ended' : 'aborted');
        this.ends.set(act.txn, {
          act: this.acts.length,
          doc: r.shown(),
          had: this.arrived.get(act.at)?.length ?? 0,
        });
        const before = r.sent.length;
        if (act.t === 'end') r.endWell(act.txn);
        else r.abort(act.txn);
        if (r.sent.length > before)
          this.faults.add(
            `P2 ${act.t === 'end' ? 'an end' : 'an abort'} sends`,
          );
        break;
      }
      case 'tick':
        r.tick();
        break;
      case 'mark': {
        const cond = r.capturing();
        this.marks.set(act.at, {
          cond,
          had: new Set(this.arrived.get(act.at)?.map((a) => a.dot)),
          sight: this.sight(r),
        });
        break;
      }
      case 'destroy': {
        for (const [t, s] of this.txns)
          if (
            s === 'open' &&
            this.made.some((m) => m.txn === t && m.at === act.at)
          )
            this.txns.set(t, 'aborted');
        const owed = [...r.owed];
        const base = r.settled();
        r.destroy();
        for (const t of owed) this.publishedInto(r, t, [base]);
        this.told.set(r.origin, [
          r.lost.length,
          r.unmade.length,
          r.dropped.length,
        ]);
        break;
      }
      case 'take': {
        const pair = act.from + act.at;
        const next = this.at(act.from).sent[this.passed.get(pair) ?? 0];
        if (!next) return;
        this.passed.set(pair, (this.passed.get(pair) ?? 0) + 1);
        if (r.destroyed) return;
        const known = r.numbers.get(act.from) ?? 0;
        refused = next.env.version <= known;
        const [settled, had] = [r.settled(), r.sent.length];
        r.receive(next.env);
        this.sentOf(r);
        this.intoOf(eves[0]);
        const base = r.sent.length > had ? this.lastSent(r) : settled;
        if (next.env.version > known)
          this.arrive(act.at, next.env, base, r.settled());
        break;
      }
      case 'hydrate': {
        const from = this.at(act.from);
        const [settled, sent] = [r.settled(), r.sent.length];
        r.hydrate(from);
        this.loads.push({ at: act.at, act: this.acts.length });
        this.sentOf(r);
        this.sentOf(from);
        eves.forEach((e) => this.intoOf(e));
        const base = r.sent.length > sent ? this.lastSent(r) : settled;
        for (const a of this.arrived.get(act.at) ?? [])
          if (a.o !== act.at && a.o !== '0')
            if (
              Number(a.dot.slice(1, a.dot.indexOf('@'))) >
              (r.regs.applied.get(a.o) ?? -1)
            )
              a.lapsed = true;
        for (const x of this.all) {
          const pair = x.origin + act.at;
          const n = Math.min(
            this.passed.get(pair) ?? 0,
            r.numbers.get(x.origin) ?? 0,
          );
          this.passed.set(pair, n);
        }
        const had = new Set(
          this.arrived.get(act.at)?.flatMap((a) => (a.lapsed ? [] : a.dot)),
        );
        const moved = differ(base, r.settled());
        const turned = !sameOrder(base, r.settled());
        const list = this.arrived.get(act.at) as Arrived[];
        for (const a of this.arrived.get(act.from) ?? [])
          if (!had.has(a.dot) && !a.lapsed && a.o !== act.at)
            list.push({
              ...a,
              moved,
              turned,
              shifted: shifted(base, r.settled()),
              displaced: displaced(base, r.settled(), r.shown()),
              on: leaves(r.shown()),
              hid: this.hiding(r, a.changes, moved, []),
            });
        // what it had sent itself comes with the snapshot too
        for (const { env } of from.sent)
          if (!list.some((a) => a.dot.startsWith(`${env.o}${env.s}@`)))
            this.arrive(act.at, env, base, r.settled());
        break;
      }
    }
    for (const x of this.all) {
      this.freed(x);
      this.sentOf(x);
      this.names(x);
      this.readable(x);
      this.rowsOf(x, x.settled());
    }
    for (const [x, eve] of eves)
      if (eve && !eve.open && !refused && act.t !== 'end' && act.t !== 'abort')
        if (eve.owed.some((t) => x.owed.includes(t))) this.faults.add(LATE);
    if (r.destroyed) return;
    this.shows(r);
    const doc = r.shown();
    for (const a of this.arrived.get(r.origin) ?? [])
      if (a.hid.length) a.hid = a.hid.filter((p) => !onIt(doc, leaves(doc), p));
  }

  /** What the settled document was made of last. */
  private lastSent(r: Replica): Rec {
    return r.sent[r.sent.length - 1].after;
  }

  /** The parts of a write that came which the base took and the screen does not show. */
  private hiding(
    r: Replica,
    changes: readonly Diff[],
    moved: readonly Diff[],
    flips: readonly Flip[],
  ): readonly Part[] {
    const doc = r.shown();
    const took = changes.filter((c) => moved.some((d) => touches(d.at, c.at)));
    return [...took, ...flips.map(ofFlip)].filter(
      (p) => !onIt(doc, leaves(doc), p),
    );
  }

  /** P10: what is owed is published by itself, so that what it does to the document is seen apart. */
  private settle(r: Replica): void {
    const eve = this.eve(r);
    if (!eve) return;
    r.tick();
    this.published(r, eve, r.shown());
  }

  /** What there is before a call that publishes what is owed. */
  eve(r: Replica) {
    const owed = [...r.owed];
    if (r.destroyed || !owed.length) return undefined;
    const was = r.shown();
    const held = this.waiting(r);
    const hidden = r
      .detached()
      .map((c) => this.byMark(c.made, placed(c.row ?? c.edit)));
    const [lost, ended] = [
      r.lost.length,
      new Set(this.marked([...r.ended, ...r.unmade])),
    ];
    const [base, sent] = [r.settled(), r.sent.length];
    const open = [...this.txns].some(
      ([t, s]) =>
        s === 'open' && this.made.some((m) => m.txn === t && m.at === r.origin),
    );
    return { owed, was, held, hidden, lost, ended, base, sent, open };
  }

  /** Which document each of them was published into. */
  private intoOf([r, eve]: readonly [Replica, Eve | undefined]): void {
    for (const t of eve?.owed ?? []) {
      if (!eve || r.owed.includes(t) || this.into.has(t)) continue;
      const met = r.sent.slice(eve.sent).map((s) => s.to as Rec);
      this.publishedInto(r, t, [eve.base, ...met]);
    }
  }

  /** P10, of the document as it is once what was owed is published. */
  private published(r: Replica, eve: Eve, now: Rec): void {
    const { was, held, hidden, lost, ended } = eve;
    this.sentOf(r);
    this.names(r);
    this.intoOf([r, eve]);
    const names = () => this.marked([...r.ended, ...r.unmade]);
    const at = (p: string, d: Diff) => touches(p, d.at);
    // a removal that a write hidden till now has ended gives back all it had taken out
    const over = names()
      .filter((l) => !ended.has(l))
      .flatMap((l) => l.at)
      .filter((p) => hidden.some((h) => under(h, p)));
    const gone = this.marked(r.lost.slice(lost)).flatMap((l) => l.at);
    const moved = differ(was, now);
    const met = this.arrived.get(r.origin) ?? [];
    for (const d of moved) {
      if ([...hidden, ...over].some((p) => at(p, d))) this.count(HIDDEN);
      else if (met.some((a) => a.changes.some((c) => at(inRow(c.at), d))))
        this.count(MET);
      else if (d.at.startsWith('rows/') && this.foldLoses())
        this.count(this.foldLoses() as string);
      else if (!gone.some((p) => at(p, d))) this.faults.add(MOVES);
    }
    if (moved.length || same(rowIds(was), rowIds(now))) return;
    const others = new Set(held.flatMap((m) => (m.structural ? m.txn : [])));
    // of two moves of one row the later one stands, also once it is published
    const again = held.some((m) =>
      held.some(
        (o) =>
          o.n > m.n &&
          o.txn !== m.txn &&
          eve.owed.some((t) => t === o.txn) &&
          !held.some((h) => h.n > o.n && h.structural && h.txn !== o.txn) &&
          [...m.shifted].some(
            (x) =>
              o.shifted.has(x) &&
              // behind a row that another one holds elsewhere it goes where the base has that row
              !rowIds(o.doc)
                .slice(0, rowIds(o.doc).indexOf(x))
                .some((y) =>
                  held.some((h) => h.txn !== o.txn && h.shifted.has(y)),
                ) &&
              flipped(was, now).some(
                (f) =>
                  f.includes(x) &&
                  !held.some((h) =>
                    f.some(
                      (y) =>
                        y !== x &&
                        (h.shifted.has(y) ||
                          h.changes.some((c) => c.at === `rows/${y}/{}`)),
                    ),
                  ),
              ),
          ),
      ),
    );
    if (hidden.length || (others.size > 1 && !again)) this.count(ORDER);
    else if (met.some((a) => a.path === 'rows')) this.count(MET);
    else this.faults.add(MOVES);
  }

  /** The document a transaction was published into, or those it met where it had nothing to send. */
  private publishedInto(r: Replica, txn: number, met: readonly Rec[]): void {
    const one = r.sent.find(
      (s) => s.kind === 'saved' && s.by.some((c) => c.txn === txn),
    );
    this.into.set(txn, one ? [one.to as Rec] : met);
  }

  /** A plain write no longer rides with a transaction it has stopped waiting for. */
  private freed(r: Replica): void {
    for (const m of this.made) {
      if (
        m.at !== r.origin ||
        !m.rode?.some((t) => this.txns.get(t) === 'open')
      )
        continue;
      const c = r.held.find((h) => h.made === m.n && h.rides);
      if (c) m.rode = m.rode.filter((t) => c.rides?.includes(t));
      else if (this.publishedBy(m)) m.rode = undefined;
    }
  }

  /** P12: whether a write is held back can be read at every moment. */
  private readable(r: Replica): void {
    if (r.held.length && !r.holding() && !r.behind()) this.faults.add(UNREAD);
    const open = r.held.some(
      (c) =>
        (c.txn !== null && this.txns.get(c.txn) === 'open') ||
        c.rides?.some((t) => this.txns.get(t) === 'open'),
    );
    if (r.holding() !== open) this.faults.add(open ? UNREAD : STUCK);
    if (!r.held.length && !r.owed.length)
      if (r.holding() || r.behind()) this.faults.add(STUCK);
  }

  private readonly inMarks = new WeakMap<Lost, Lost>();
  /** The names a replica gives are by keys; the record tells the rows by their marks. */
  marked(list: readonly Lost[]): Lost[] {
    return list.map((l) => {
      const known = this.inMarks.get(l);
      if (known) return known;
      const to = { ...l, at: l.at.map((p) => this.byMark(l.made, p)) };
      this.inMarks.set(l, to);
      return to;
    });
  }
  private byMark(made: number, at: string): string {
    const { before, doc, base } = this.made[made];
    const key = /^rows\/([^/]+)/.exec(at)?.[1];
    if (key === undefined) return at;
    for (const d of [before, doc, base]) {
      const rows = slot(d, 'rows');
      if (!isArr(rows)) continue;
      const row = rows.find((r) => isRec(r) && `${r['id']}` === key);
      const mark = row !== undefined && markOf(row);
      if (mark) return `rows/${mark}${at.slice(5 + key.length)}`;
    }
    return at;
  }

  /** P11: what is named did not hold, at the places named; and what may be lost at all (P6). */
  private names(r: Replica): void {
    const [lost, unmade, dropped] = this.told.get(r.origin) ?? [0, 0, 0];
    this.told.set(r.origin, [r.lost.length, r.unmade.length, r.dropped.length]);
    // of a transaction that is over nothing is kept back
    if (r.ended.some((l) => l.txn !== null && this.txns.get(l.txn) !== 'open'))
      this.faults.add(UNTRUE);
    const settled = leaves(r.settled());
    for (const l of this.marked(r.lost.slice(lost))) {
      const m = this.made[l.made];
      const not = m.changes.filter(
        (c) => speaksOf(l, c.at) && is(settled, c.at) !== c.to,
      );
      const moves = m.flips.some((f) =>
        f.some((x) => speaksOf(l, `rows/${x}`)),
      );
      const since = this.made.some(
        (o) =>
          o.at === m.at &&
          o.n > m.n &&
          m.changes.some(
            (c) =>
              speaksOf(l, c.at) && o.changes.some((d) => writesOver(d, c.at)),
          ),
      );
      if (!not.length && !moves)
        if (l.at.includes('rows') && !this.setup.keyed) this.count(NOT_TOLD);
        else if (
          since ||
          m.changes.every(
            (c) =>
              !speaksOf(l, c.at) ||
              m.idle.has(c.at) ||
              // what it put back is there, for what it had replaced is lost with it
              this.made.some(
                (o) =>
                  o.n < m.n &&
                  o.changes.some((d) => d.at === c.at && d.to === c.to),
              ),
          )
        )
          this.count(OVER_NAMED);
        // the other one had something there, and a peer took it away as it was published
        else if (
          m.changes.some(
            (c) =>
              speaksOf(l, c.at) &&
              this.made.some(
                (o) =>
                  o.at === m.at &&
                  o.txn !== m.txn &&
                  o.n < m.n &&
                  o.changes.some((d) => d.at === c.at && d.to !== ABSENT),
              ) &&
              this.arrived
                .get(m.at)
                ?.some((a) => a.changes.some((d) => touches(d.at, c.at))),
          )
        )
          this.count(MET);
        else this.faults.add(UNTRUE);
      for (const c of not) this.mayBeLost(m, c);
      // a plain write that waited brings its row back, whatever else there is
      if (l.txn === null)
        for (const c of not) {
          const row = `${inRow(c.at)}/{}`;
          if (c.at === row || row === `${c.at}/{}` || settled.has(row))
            continue;
          // into its list: where a peer has taken that away there is no place for a row
          if (!settled.has(`${row.slice(0, row.indexOf('/'))}/[]`)) continue;
          if (leaves(m.base).has(row) && this.setup.keyed)
            if (!m.changes.some((d) => d.at === row)) this.faults.add(ROW_GONE);
        }
    }
    for (const l of this.marked(r.unmade.slice(unmade)))
      if (!l.at.every((p) => this.wasEnded(this.made[l.made], p)))
        this.faults.add(UNTRUE);
    for (const l of r.dropped.slice(dropped)) {
      const m = this.made[l.made];
      if (!m.rode?.some((t) => this.txns.get(t) === 'aborted'))
        this.faults.add(UNTRUE);
    }
  }

  /** An edit in a row that was gone, where another one was put in that has something else there. */
  private isInOneBefore(m: Made, p: string): boolean {
    return m.changes.some(
      (c) =>
        under(rooted(c.at), p) &&
        this.made.some(
          (o) =>
            o.at === m.at &&
            o.n > m.n &&
            is(leaves(o.doc), c.at) !== c.from &&
            o.changes.some(
              (d) =>
                isMark(d.at) &&
                d.to !== ABSENT &&
                inRow(d.at) === rooted(d.at) &&
                inRow(c.at) === rooted(d.at),
            ),
        ),
    );
  }
  /** A removal, or a leaf, below which another write of this replica has put something since. */
  private wasEnded(m: Made, p: string): boolean {
    if (this.isInOneBefore(m, p)) return true;
    /** A record is in the way of a row as a list is of a field. */
    const otherKind = (c: Diff) =>
      this.made.some(
        (o) =>
          o.at === m.at &&
          o.n > m.n &&
          leaves(o.doc).has(`${p}/${c.at.endsWith('[]') ? '{}' : '[]'}`),
      );
    const what = m.changes.some(
      (c) =>
        rooted(c.at) === p &&
        (c.to === ABSENT || !isMark(c.at) || otherKind(c)),
    );
    const puts = (o: Made, below: boolean) =>
      o.at === m.at &&
      o.n > m.n &&
      o.changes.some(
        (d) =>
          d.to !== ABSENT &&
          (below ? under(d.at, p) && rooted(d.at) !== p : rooted(d.at) === p),
      );
    const other = this.made.filter(
      (o) =>
        o.txn !== m.txn &&
        (o.txn === null || this.txns.get(o.txn) === 'ended') &&
        puts(o, true),
    );
    // where the transaction itself has put something there since, nothing of it is ended
    return (
      what &&
      other.some(
        (o) =>
          !this.made.some(
            (x) => x.txn === m.txn && x.n < o.n && puts(x, false),
          ),
      )
    );
  }

  /** P6 and P2: what was shown may be lost to a peer, or with what it waited for; not otherwise. */
  private mayBeLost(m: Made, c: Diff): void {
    const end = m.txn === null ? undefined : this.ends.get(m.txn);
    const doc = m.txn === null ? m.doc : end?.doc;
    if (!doc || is(leaves(doc), c.at) !== c.to) return;
    // where it is shown, what came since it was made is under it: its author has not seen that
    const all = this.arrived.get(m.at) ?? [];
    const since = all.slice(m.had);
    // and what a peer had put there before, hidden from its author, comes through in the end
    const hidden = (o: Made) => (a: Arrived, i: number) =>
      i < o.had && (o.unseen.has(a.dot) || o.beside.has(a.dot));
    const hid = all.filter(hidden(m));
    /** The record it was written in went so, and it with that; its own transaction took none out. */
    const settled = leaves(this.at(m.at).settled());
    const tookOut = (at: string) =>
      m.txn !== null &&
      this.made.some(
        (o) =>
          o.txn === m.txn &&
          o.changes.some((d) => d.to === ABSENT && writesOver(d, at)),
      );
    const withIt = this.made.some(
      (o) =>
        o.at === m.at &&
        o.n < m.n &&
        o.changes.some(
          (x) =>
            x.to !== ABSENT &&
            isMark(x.at) &&
            under(c.at, rooted(x.at)) &&
            is(settled, x.at) !== x.to &&
            !tookOut(x.at),
        ) &&
        all.some(
          (a, i) =>
            (i >= o.had || hidden(o)(a, i)) &&
            a.changes.some((d) => o.changes.some((x) => touches(d.at, x.at))),
        ),
    );
    // what a removal took out goes or stays as a whole: an edit of one field keeps the others
    const at = m.changes.reduce(
      (whole, d) =>
        isMark(d.at) && d.to === ABSENT && under(whole, rooted(d.at))
          ? d.at
          : whole,
      c.at,
    );
    const wroteIn = (a: Arrived) => a.changes.some((d) => touches(d.at, at));
    if (c.to === ABSENT && [...since, ...hid].some(wroteIn))
      return this.count(STAYED);
    if (
      c.to === ABSENT &&
      this.loads.some((l) => l.at === m.at && l.act >= m.act)
    )
      return this.count(LOADED);
    if (
      since.some((a) =>
        [...a.changes, ...a.moved].some((d) => touches(d.at, at)),
      ) ||
      hid.some((a) =>
        a.changes.some((d) => d.to !== ABSENT && touches(d.at, at)),
      ) ||
      withIt
    )
      return this.count(SINCE);
    const fold = under(c.at, 'rows') && since.length && this.foldLoses();
    if (fold) return this.count(fold);
    // of what it wrote then something was written over since, and it is named all the same
    const over = this.made.some(
      (o) =>
        o.at === m.at &&
        o.n > m.n &&
        (!end || o.act >= end.act) &&
        o.changes.some((d) => writesOver(d, c.at)),
    );
    if (over) return this.count(OVER_NAMED);
    /** Whether a transaction put in what a change is in. */
    const holder = (t: number, d: Diff) =>
      this.made.some(
        (o) =>
          (o.txn === t || o.rode?.includes(t)) &&
          o.at === m.at &&
          o.changes.some(
            (x) =>
              x.to !== ABSENT &&
              isMark(x.at) &&
              x.at !== d.at &&
              under(d.at, rooted(x.at)),
          ),
      );
    /** The same, or put in the place itself. */
    const atOrIn = (t: number, d: Diff) =>
      holder(t, d) ||
      this.made.some(
        (o) =>
          o.txn === t &&
          o.at === m.at &&
          o.changes.some(
            (x) =>
              x.to !== ABSENT &&
              rooted(x.at) === rooted(d.at) &&
              // it was not there, or a peer has taken it out since
              (x.from === ABSENT ||
                all
                  .slice(o.had)
                  .some((a) =>
                    a.moved.some((y) => y.at === x.at && y.to === ABSENT),
                  )),
          ),
      );
    // what is taken out is the place itself
    const put = c.to === ABSENT ? atOrIn : holder;
    const by = [...this.txns].filter(([t]) => t !== m.txn && put(t, c));
    /** What it, and what it is in, needs by a rename. */
    const madeOf = [
      ...m.needs,
      ...[m.txn, ...by.map(([t]) => t)].flatMap((t) =>
        this.made.flatMap((o) =>
          t !== null &&
          o.txn === t &&
          o.changes.some((x) => under(c.at, rooted(x.at)))
            ? o.needs
            : [],
        ),
      ),
    ];
    if (
      by.some(([, s]) => s === 'aborted') ||
      madeOf.some((t) => this.txns.get(t) === 'aborted')
    )
      return this.count(WITH_IT);
    /** It is of, or waits for, two that need each other: one is published before the other. */
    const of = [
      ...(m.txn === null ? [] : [m.txn]),
      ...m.needs,
      ...by.map(([t]) => t),
    ];
    const isIn = (o: Made, u: number) =>
      this.made.some(
        (p) =>
          p.txn === u &&
          p.n < o.n &&
          p.changes.some(
            (d) =>
              d.to !== ABSENT &&
              isMark(d.at) &&
              o.changes.some((x) => under(x.at, rooted(d.at))),
          ),
      );
    const need = (t: number, u: number) =>
      this.made.some((o) => o.txn === t && (o.needs.includes(u) || isIn(o, u)));
    const mutual = of.some((t) =>
      of.some((u) => u !== t && need(t, u) && need(u, t)),
    );
    if (mutual || (m.txn !== null && madeOf.includes(m.txn)))
      return this.count(EACH_OTHER);
    const gives = (d: Diff) => m.txn !== null && atOrIn(m.txn, d);
    /** It moved a row that the other one had put in. */
    const movedOne = (o: Made) => {
      const ids = rowIds(o.before);
      return o.flips.some(
        (f) =>
          f.every((x) => ids.includes(x)) &&
          f.some((x) => gives({ at: `rows/${x}/{}`, from: true, to: true })),
      );
    };
    const both = by.some(([t]) =>
      this.made.some(
        (o) => o.txn === t && (o.changes.some(gives) || movedOne(o)),
      ),
    );
    if (both) return this.count(EACH_OTHER);
    const bumped = all.some(
      (a) => a.epoch > 0 && touches(a.path.replaceAll('.', '/'), c.at),
    );
    if (bumped) return this.count(BUMPED);
    this.faults.add(
      m.txn === null ? 'P2 a plain write that was shown is lost' : SHOWN_LOST,
    );
  }

  /** Whether another write had a hand in how two rows stand, or the rows they were put after. */
  private disturbed(m: Made, pair: Flip): boolean {
    const ids = rowIds(m.doc);
    const last = Math.max(...pair.map((x) => ids.indexOf(x)));
    const first = new Set(ids.slice(0, last));
    const hand = (o: Made) =>
      o.flips.some((f) => f.some((x) => first.has(x))) ||
      pair.some(
        (x) =>
          o.flips.some((f) => f.includes(x)) ||
          o.changes.some((c) => writesOver(c, `rows/${x}/{}`)),
      );
    // the fold of a peer's write put one of them elsewhere, or back
    const came = (this.arrived.get(m.at) ?? [])
      .slice(m.had)
      .some(
        (a) =>
          a.turned ||
          a.moved.some((d) => pair.some((x) => d.at === `rows/${x}/{}`)),
      );
    return (
      came ||
      this.made.some(
        (o) =>
          o !== m &&
          // a peer that moves rows moves what a row was put after
          (o.at !== m.at
            ? hand(o) || o.flips.length > 0
            : hand(o) &&
              (o.n > m.n ||
                // an older move of the same row is what this one stands over
                (m.near.has(o.n) &&
                  !pair.some((x) => m.shifted.has(x) && o.shifted.has(x))) ||
                // a move that a held one hid from the author
                o.flips.some((f) => !stand(m.before, f)))),
      )
    );
  }
  /** It moved a row again that one of its own had moved, and a row was put after that one between. */
  private movedAgain(m: Made): boolean {
    return this.made.some(
      (o) =>
        o.at === m.at &&
        o.n < m.n &&
        [...o.shifted].some((x) => m.shifted.has(x)) &&
        this.made.some(
          (q) => q.at === m.at && q.n > o.n && q.n < m.n && q.structural,
        ),
    );
  }
  private misplaced(m: Made, doc: Rec): boolean {
    if (this.movedAgain(m)) return false;
    return m.flips.some((f) => !stand(doc, f) && !this.disturbed(m, f));
  }

  private arrive(at: Who, env: Env, base: Rec, now: Rec): void {
    const waiting = this.waiting(this.at(at));
    const moved = differ(base, now);
    const turned = !sameOrder(base, now);
    const on = leaves(this.doc(at));
    for (const op of env.ops) {
      const changes =
        op.kind === 'clear' ? [] : differ(op.prev, op.next, op.path.join('/'));
      const lists =
        op.path.join('.') === 'rows' && isArr(op.prev) && isArr(op.next);
      const flips =
        turned && lists
          ? flipped({ rows: op.prev as Val }, { rows: op.next as Val })
          : [];
      this.arrived.get(at)?.push({
        dot: `${env.o}${env.s}@${op.path.join('.')}`,
        o: env.o,
        path: op.path.join('.'),
        changes,
        moved,
        turned,
        shifted: shifted(base, now),
        displaced: displaced(base, now, this.doc(at)),
        on,
        epoch: op.epoch,
        hid: this.hiding(this.at(at), changes, moved, flips),
        under: waiting.filter((m) =>
          m.changes.some((c) =>
            [...changes, ...moved].some((d) => touches(c.at, d.at)),
          ),
        ),
      });
    }
  }

  /** Whether what a write made is still shown over the base: open, or ended and not published. */
  private stands(m: Made): boolean {
    if (m.txn === null) return false;
    const s = this.txns.get(m.txn);
    return (
      s === 'open' || (s === 'ended' && !!this.at(m.at)?.owed.includes(m.txn))
    );
  }
  private rides(m: Made): boolean {
    return this.at(m.at).held.some(
      (c) => c.made === m.n && c.rides !== undefined,
    );
  }
  /** The writes a replica holds that its base does not have. */
  private waiting(r: Replica): Made[] {
    return this.made.filter(
      (m) => m.at === r.origin && (this.stands(m) || this.rides(m)),
    );
  }

  private write(r: Replica, act: Act & { t: 'write' }): void {
    const n = this.made.length;
    const eve = act.now ? this.eve(r) : undefined;
    if (!act.now) r.tick();
    const sent = r.sent.length;
    r.write(
      act.txn ?? null,
      n,
      (before) => {
        if (eve) this.published(r, eve, before);
        const wrote = written(act.w, act.mark)(before);
        if (wrote) this.record(r, act, before, wrote);
        return wrote;
      },
      {
        bump: act.bump,
        frontier: act.scoped ? this.marks.get(act.at)?.cond : undefined,
      },
    );
    const m = this.made[n];
    if (!m && (eve || r.sent.length > sent))
      this.idle.add(this.acts.length - 1);
    if (!m) return;
    if (act.txn !== undefined) this.txns.set(act.txn, 'open');
    const c = r.held.find((h) => h.made === n && h.rides);
    if (c) {
      const needs = this.needs(m);
      m.rode = c.rides?.filter((t) => needs.has(t));
      if (m.rode?.length !== c.rides?.length) this.faults.add(NEEDLESS);
      m.waited = true;
      if ((m.rode?.length ?? 0) > 1) this.count(TWICE);
    }
    const orders = this.named.get(ORDER);
    this.asWritten(r, m);
    // what was put after a row stands otherwise once that row is moved again, or taken out
    const isTurned = r.movedAgain || this.named.get(ORDER) !== orders;
    const read = (doc: Rec) => canonical(doc, isTurned);
    if (m.txn !== null && !m.blind.length && read(m.doc) !== read(r.shown()))
      this.faults.add(NOT_READ_BACK);
  }

  /** The lists and records an act gives a row, or a value, of another key or name, and its needs. */
  private keysOf(
    r: Replica,
    { w, txn }: Act & { t: 'write' },
    [before, doc, settled]: readonly [Rec, Rec, Rec],
    made: Pick<Made, 'changes' | 'flips'>,
  ): Pick<Made, 'needs' | 'renames'> {
    const { changes } = made;
    const [was, now, base] = [leaves(before), leaves(doc), leaves(settled)];
    const held = this.made.filter(
      (m) => m.at === r.origin && r.held.some((h) => h.made === m.n),
    );
    const others = held.filter((m) => m.txn === null || m.txn !== txn);
    const needs = new Set<number>();
    const add = (m: Made): void =>
      [...(m.txn === null ? (m.rode ?? []) : [m.txn]), ...m.needs]
        .filter((t) => t !== txn && this.txns.get(t) !== 'aborted')
        .forEach((t) => needs.add(t));
    /** Whether a write is at or in a container, or put it there. */
    const writes = (m: Pick<Made, 'changes' | 'flips'>, holder: string) =>
      !holder ||
      m.changes.some((c) => touches(c.at, holder)) ||
      (holder === 'rows' && m.flips.length > 0);
    const renames = new Set<string>();
    const ids = (d: ReadonlyMap<string, Leaf>) =>
      new Map(
        [...d].flatMap(([p, v]) => {
          const row = /^rows\/([^/]+)\/id$/.exec(p)?.[1];
          return row === undefined ? [] : [[row, v] as const];
        }),
      );
    /** What others put at a place, and is not in the base. */
    const theirs = (at: string, v: Diff['to']) =>
      is(base, at) !== v &&
      others.some((m) => m.changes.some((e) => e.at === at && e.to === v));
    if (this.setup.keyed) {
      const had = ids(was);
      const by = w.w === 'cell' && w.f === 'id';
      if (by && `${String(w.id)}` !== `${String(w.v)}`) renames.add('rows');
      for (const [row, to] of ids(now)) {
        const from = had.get(row);
        if (from === undefined || from === to) continue;
        const there = [...had].some(([x, k]) => x !== row && k === to);
        const carried = [...now].some(
          ([p, v]) =>
            under(p, `rows/${row}`) && was.get(p) === v && theirs(p, v),
        );
        if (there || carried) renames.add('rows');
      }
    }
    // the same value, at the same place under another name, and the name it had is gone
    for (const c of changes)
      for (const d of changes) {
        if (typeof c.to !== 'string' || d.to !== ABSENT || d.from !== c.to)
          continue;
        const [x, y] = [c.at.split('/'), d.at.split('/')];
        const off = x.flatMap((k, i) => (k === y[i] ? [] : [i]));
        if (x.length !== y.length || off.length !== 1) continue;
        const gone = y.slice(0, off[0] + 1).join('/');
        if ([...now.keys()].some((k) => under(k, gone))) continue;
        const holder = y.slice(0, off[0]).join('/');
        if (holder === 'rows' && !this.setup.keyed) continue;
        if (theirs(d.at, d.from)) renames.add(holder);
      }
    for (const holder of renames)
      others.filter((m) => writes(m, holder)).forEach(add);
    for (const m of held)
      if (m.renames.some((holder) => writes(made, holder))) add(m);
    return {
      needs: [...needs],
      renames: txn === undefined && !needs.size ? [] : [...renames],
    };
  }

  /** The transactions a plain write needs: the base lacks what it is at or in, and they gave it. */
  private needs(m: Made): ReadonlySet<number> {
    const base = leaves(m.base);
    const has = (at: string) => is(base, at) !== ABSENT;
    const out = new Set<number>(m.needs);
    const mine = new Set(
      m.changes.flatMap((c) => (c.to === ABSENT ? [] : c.at)),
    );
    /** A leaf in place of a record is no new place, but for what is put in the record. */
    const from = (at: string, kind = true) => {
      const own = rooted(at);
      const put = (o: Made, anew: boolean) =>
        o.n < m.n &&
        m.near.has(o.n) &&
        o.changes.some(
          (c) =>
            (kind ? c.at === at : rooted(c.at) === own) &&
            c.to !== ABSENT &&
            (!anew || (kind ? c.from === ABSENT : !stood(o.before, own))),
        );
      // the last that put the place there, not one that wrote over what was there
      const by =
        this.made.findLast((o) => put(o, true)) ??
        this.made.find((o) => put(o, false));
      for (const t of by ? (by.txn === null ? (by.rode ?? []) : [by.txn]) : [])
        out.add(t);
    };
    for (const c of m.changes) {
      if (c.from !== ABSENT && !has(c.at)) from(c.at, false);
      const way = rooted(c.at).split('/');
      for (let i = 1; i < way.length; i++)
        for (const mark of ['{}', '[]']) {
          const at = `${way.slice(0, i).join('/')}/${mark}`;
          if (!has(at) && !mine.has(at)) from(at);
        }
    }
    for (const x of m.flips.flat())
      if (!has(`rows/${x}/{}`)) from(`rows/${x}/{}`);
    if (m.flips.length && !has('rows/[]')) from('rows/[]');
    return out;
  }

  /**
   * The held writes of its own that a replica does not show: not on the screen, and no later one of
   * its own is why.
   */
  private blindTo(r: Replica, doc: Rec): Made['blind'] {
    const has = leaves(doc);
    const waiting = this.waiting(r);
    return waiting.flatMap((m) =>
      m.changes.flatMap((one) => {
        const c = top(m, one, true);
        const own = rooted(c.at);
        const above = own.slice(0, own.lastIndexOf('/'));
        const mark = leaves(m.doc).has(`${above}/[]`) ? '[]' : '{}';
        const gone =
          c.to === ABSENT
            ? own.includes('/') && !has.has(`${above}/${mark}`)
            : is(has, c.at) !== c.to;
        // what another transaction puts there and takes out again hides nothing
        const since = this.made.some(
          (o) =>
            o.at === m.at &&
            o.n > m.n &&
            o.changes.some(
              (d) =>
                (d.to !== ABSENT || o.txn === null || o.txn === m.txn) &&
                (writesOver(d, c.at) ||
                  (c.to === ABSENT && writesOver(d, `${above}/${mark}`))),
            ),
        );
        // where the base has a place for it, a held write of its own is what hides it
        const place = leaves(r.settled()).has(`${above}/${mark}`);
        return gone && !since && !place && own.includes('/')
          ? [{ n: m.n, at: own }]
          : [];
      }),
    );
  }

  /** What of all that came a replica's screen hides now. */
  private sight(r: Replica): Sight {
    const list = (this.arrived.get(r.origin) ?? []).filter((a) => !a.lapsed);
    const waiting = this.waiting(r);
    /** A plain write, or a published one, has stood over it since: it no longer hides anything. */
    const ended = (m: Made, at: string) =>
      this.made.some(
        (o) =>
          o.at === m.at &&
          o.n > m.n &&
          !waiting.includes(o) &&
          (o.txn === null || this.txns.get(o.txn) === 'ended') &&
          sawIt(o, m, at) &&
          o.changes.some((d) => writesOver(d, at)),
      );
    /** An intent of this replica stands over the write, and its author had not seen it. */
    const over = (a: Arrived, d: Diff, asOwed = false) => {
      const by = waiting.filter((m) =>
        m.changes.some((c) => touches(c.at, d.at) && !ended(m, c.at)),
      );
      // what one held write hid is hidden under a later one at the same place, too
      const saw = (m: Made) =>
        m.onScreen.has(a.dot) && !(asOwed && m.beside.has(a.dot));
      return by.length > 0 && !by.some(saw);
    };
    /** The order of rows is hidden by what stands over the whole list. */
    const overAll = (a: Arrived) =>
      waiting.some(
        (m) =>
          !m.onScreen.has(a.dot) &&
          m.changes.some((c) => writesOver(c, 'rows/[]') && !ended(m, c.at)),
      );
    // a write is hidden where the base took it and the screen has never shown it since
    const hidden = (a: Arrived) =>
      [...a.displaced].some((x) => overMove(a, x)) ||
      a.hid.some((p) =>
        p.flip
          ? overAll(a) || p.flip.some((x) => overMove(a, x))
          : over(a, p) && !putIn(p),
      );
    /** A row that the write moved is where a held move has put it. */
    const overMove = (a: Arrived, x: string) =>
      a.shifted.has(x) &&
      waiting.some(
        (m) =>
          m.shifted.has(x) &&
          !m.onScreen.has(a.dot) &&
          !ended(m, `rows/${x}/{}`),
      );
    /** A row put in under a key hides no removal of the row it stands over. */
    const putIn = (p: Part) =>
      p.to === ABSENT &&
      waiting.some((m) =>
        m.changes.some((c) => c.to !== ABSENT && c.at === `${inRow(p.at)}/{}`),
      );
    const covered = (a: Arrived) =>
      [...a.changes, ...a.moved].some((d) => over(a, d, true)) ||
      (a.turned && overAll(a)) ||
      waiting.some((m) => [...m.shifted].some((x) => a.shifted.has(x))) ||
      waiting.some(
        (m) =>
          m.beside.has(a.dot) &&
          m.changes.some((c) => touches(c.at, a.path.replaceAll('.', '/'))),
      );
    const first = list.findIndex(covered);
    const sent = (a: Arrived) => a.dot.slice(0, a.dot.indexOf('@'));
    const met = list.find((a) => a.under.some((m) => waiting.includes(m)));
    // an envelope comes whole: what stands before that write in it came with it
    const under = met ? list.findIndex((a) => sent(a) === sent(met)) : -1;
    const dots = (of: readonly Arrived[]) => new Set(of.map((a) => a.dot));
    return {
      hid: dots(list.filter(hidden)),
      owes: dots(list.slice(0, first < 0 ? list.length : first)),
      beside: dots(under < 0 ? [] : list.slice(under)),
    };
  }

  private record(
    r: Replica,
    act: Act & { t: 'write' },
    before: Rec,
    wrote: Wrote,
  ): void {
    this.sentOf(r);
    const settled = r.settled();
    const every = this.arrived.get(act.at) as Arrived[];
    const list = every.filter((a) => !a.lapsed);
    const base = leaves(settled);
    const waiting = this.waiting(r);
    const now = this.sight(r);
    // of a frontier: what it could not have seen was hidden when it was taken
    const mark = act.scoped ? this.marks.get(act.at) : undefined;
    const at = mark?.sight ?? now;
    const known = (a: Arrived) => !mark || mark.had.has(a.dot);
    const unseen = new Set(
      list.filter((a) => !known(a) || at.hid.has(a.dot)).map((a) => a.dot),
    );
    const changes = differ(before, wrote.doc);
    // a leaf written with the value it had is a write all the same
    if (!changes.length && wrote.path.length) {
      const at = wrote.path.map((k) =>
        typeof k === 'number' ? rowIds(before)[k] : k,
      );
      const v = leaves(before).get(at.join('/'));
      if (v !== undefined) changes.push({ at: at.join('/'), from: v, to: v });
    }
    const flips = flipped(before, wrote.doc);
    this.made.push({
      n: this.made.length,
      act: this.acts.length - 1,
      at: act.at,
      txn: act.txn ?? null,
      changes,
      saw: new Set(list.map((a) => a.dot).filter((d) => !unseen.has(d))),
      unseen,
      onScreen: new Set(list.flatMap((a) => (now.hid.has(a.dot) ? [] : a.dot))),
      owes: new Set(list.flatMap((a) => (at.owes.has(a.dot) ? a.dot : []))),
      beside: new Set([...now.beside, ...at.beside]),
      bump: !!act.bump,
      blind: this.blindTo(r, before),
      idle: new Set(
        changes.filter((c) => is(base, c.at) === c.to).map((c) => c.at),
      ),
      structural: !same(rowIds(before), rowIds(wrote.doc)),
      flips,
      shifted: shifted(before, wrote.doc),
      ...this.keysOf(r, act, [before, wrote.doc, settled], { changes, flips }),
      near: new Set(
        waiting
          .filter((m) => m.txn === null || m.txn !== act.txn)
          .map((m) => m.n),
      ),
      base: settled,
      before,
      doc: wrote.doc,
      had: every.length,
    });
  }

  /** P9: the document is what was written. P3: so is the base, where a plain write went out. */
  private asWritten(r: Replica, m: Made): void {
    const shown = r.shown();
    const other = differ(m.doc, shown);
    // what an older intent hid is hidden under a later one, also once the older is published
    const met = (this.arrived.get(m.at) ?? []).filter(
      (a, i) =>
        m.unseen.has(a.dot) ||
        m.beside.has(a.dot) ||
        (i < m.had && !m.owes.has(a.dot)),
    );
    const through = (at: string) =>
      m.txn === null &&
      met.some((a) => a.changes.some((c) => touches(inRow(c.at), at)));
    const bumped = (at: string) =>
      (this.arrived.get(m.at) ?? []).some(
        (a, i) =>
          i < m.had &&
          a.epoch > 0 &&
          !m.owes.has(a.dot) &&
          touches(a.path.replaceAll('.', '/'), at),
      );
    for (const d of other)
      if (m.blind.some((b) => touches(b.at, d.at))) this.count(RETURNS);
      else if (through(d.at)) this.count(THROUGH);
      else if (bumped(d.at)) this.count(BUMPED);
      else this.faults.add(NOT_WRITTEN);
    const order = !same(rowIds(m.doc), rowIds(shown));
    if (order && bumped('rows')) this.count(BUMPED);
    else if (!other.length && order) {
      const near = [...m.near].some((n) => this.made[n].structural);
      // a plain move between two of its own: which of the rows it moved is a reading
      const between = this.made.some(
        (o) =>
          o.at === m.at &&
          o.txn === null &&
          o.structural &&
          o.n < m.n &&
          this.made.some((w) => w.n < o.n && w.structural && w.txn === m.txn),
      );
      // it took out the row that one it moved before was put after, and a peer moved others since
      const alone = this.made.some(
        (o) =>
          o.at === m.at &&
          o.n < m.n &&
          o.txn === m.txn &&
          o.flips.some((f) =>
            f.some((x) =>
              m.changes.some((c) => c.to === ABSENT && c.at === `rows/${x}/{}`),
            ),
          ) &&
          (this.arrived.get(m.at) ?? []).slice(o.had).some((a) => a.turned),
      );
      if (
        near ||
        alone ||
        this.movedAgain(m) ||
        m.blind.length ||
        (m.txn !== null && between)
      )
        this.count(ORDER);
      else this.faults.add(NOT_WRITTEN);
    }
    if (this.misplaced(m, shown) && !bumped('rows'))
      this.faults.add(NOT_WRITTEN);
    if (m.txn !== null || m.rode || r.pending) return;
    if (r.lost.some((l) => l.made === m.n)) return;
    const base = leaves(r.settled());
    if (
      m.changes.some(
        (c) => is(base, c.at) !== c.to && !through(c.at) && !bumped(c.at),
      ) ||
      (this.misplaced(m, r.settled()) && !bumped('rows'))
    )
      this.faults.add('P3 a plain write is not in what it was applied to');
  }

  // ── the promises, at each moment ──

  /** A value nobody but open and aborted transactions wrote. */
  private secret(v: Leaf): boolean {
    if (typeof v !== 'string' || this.initial.has(v)) return false;
    // each value is written once: who wrote it first made it, and any other one has copied it
    const by = this.made.find((m) => m.changes.some((d) => d.to === v));
    return !!by && by.txn !== null && this.txns.get(by.txn) !== 'ended';
  }
  /** A value the app has put into another container than the one it was shown in. */
  private isCopy(m: Made, c: Diff): boolean {
    const [was, now] = [leaves(m.before), leaves(m.doc)];
    const from = [...was].filter(([, v]) => v === c.to).map(([at]) => at);
    return !from.some((at) => {
      const [x, y] = [at.split('/'), c.at.split('/')];
      const off = x.flatMap((k, i) => (k === y[i] ? [] : [i]));
      if (x.length !== y.length || off.length !== 1) return false;
      const gone = x.slice(0, off[0] + 1).join('/');
      if (gone.startsWith('rows/') && !this.setup.keyed) return false;
      return ![...now.keys()].some((k) => under(k, gone));
    });
  }

  private sentOf(r: Replica): void {
    for (let i = this.checked.get(r.origin) ?? 0; i < r.sent.length; i++) {
      this.checked.set(r.origin, i + 1);
      this.envelope(r, r.sent[i]);
    }
  }

  private envelope(r: Replica, sent: Sent): void {
    const { env, kind, by, from, to, after } = sent;
    this.rowsOf(r, from as Rec);
    this.judge(r, env, kind, by, from, to);
    this.rowsOf(r, after);
  }

  /** Per replica each row as its base had it last. */
  private readonly lastRows = new Map<string, ReadonlyMap<string, Leaf>>();
  private rowsOf(r: Replica, doc: Rec): void {
    const has = leaves(doc);
    for (const id of rowIds(doc)) this.lastRows.set(`${r.origin}/${id}`, has);
  }

  private judge(
    r: Replica,
    env: Env,
    kind: Kind,
    by: readonly Change[],
    from: Val,
    to: Val,
  ): void {
    const authors = [...new Set(by.map((c) => this.made[c.made]))];
    // P1
    const own = this.made
      .filter((m) => m.txn === null || this.txns.get(m.txn) === 'ended')
      .flatMap((m) => m.changes.filter((c) => this.isCopy(m, c)));
    for (const op of env.ops)
      for (const v of [op.next, op.prev] as Slot[])
        for (const [at, x] of leaves(v, op.path.join('/')))
          if (this.secret(x) && !own.some((d) => d.at === at && d.to === x))
            this.faults.add('P1 an unsaved value is sent');
    // P2
    if (
      authors.some((m) => m.txn !== null && this.txns.get(m.txn) === 'aborted')
    )
      this.faults.add('P2 an aborted write is sent');
    // P3: what a plain write's envelope changes is what its author changed
    if (kind === 'plain' || kind === 'rider') {
      // one that waited has taken in what was written into its value since
      const into = this.made.filter(
        (o) =>
          kind === 'rider' &&
          o.at === r.origin &&
          (o.txn === null || this.txns.get(o.txn) === 'ended') &&
          authors.some((m) => m.n < o.n),
      );
      const wrote = authors.flatMap((m) => m.changes);
      const was = leaves(from);
      const back = new Set<string>();
      for (const d of differ(from, to)) {
        const row = /^rows\/[^/]+(?=\/)/.exec(d.at)?.[0];
        if (kind === 'rider' && row && !was.has(`${row}/{}`))
          if (!wrote.some((c) => c.at === `${row}/{}`)) {
            back.add(row);
            continue;
          }
        if (
          !into.some((o) =>
            o.changes.some(
              (c) => c.to !== ABSENT && c.at === d.at && c.to === d.to,
            ),
          ) &&
          !wrote.some(
            (c) =>
              (c.at === d.at && c.to === d.to) ||
              // a whole record or row taken out or put in owns what goes with it
              (d.to === ABSENT && writesOver(c, d.at)),
          )
        )
          this.faults.add(
            d.at.endsWith('/{}') &&
              d.to !== ABSENT &&
              wrote.some((c) => c.to !== ABSENT && under(c.at, rooted(d.at)))
              ? CONTAINER
              : 'P3 carries a change its author did not make',
          );
      }
      this.putBack(r, by, back, wrote, leaves(to));
      const has = leaves(to);
      if (kind === 'plain')
        for (const m of authors) {
          if (this.rides(m) || r.lost.some((l) => l.made === m.n)) continue;
          for (const c of m.changes)
            if ((has.has(c.at) ? has.get(c.at) : ABSENT) !== c.to)
              this.faults.add("P3 lacks its author's change");
        }
    }
    // P3 and P4: what is cited
    if (kind !== 'today' && kind !== 'aborted')
      for (const op of env.ops) {
        const path = op.path.join('.');
        const p = kind === 'saved' ? 'P4' : 'P3';
        const makers = this.makers(by, op.path);
        const live = this.arrived.get(r.origin) ?? [];
        for (const c of op.cites) {
          if (c.o === r.origin || c.o === '0') continue;
          for (const a of live) {
            const s = Number(a.dot.slice(1, a.dot.indexOf('@')));
            if (a.o !== c.o || s > c.s || a.path !== path) continue;
            if (makers.some((m) => m.unseen.has(a.dot) || !m.saw.has(a.dot)))
              this.faults.add(`${p} cites a write its author did not see`);
          }
        }
        if (op.kind === 'clear') continue;
        for (const a of live) {
          // the one intent hid a write of another register, or the value it showed itself
          const beside =
            makers.some((m) => m.beside.has(a.dot)) &&
            makers.every((m) => m.saw.has(a.dot));
          if (a.path !== path) continue;
          if (!beside && !makers.every((m) => m.owes.has(a.dot))) continue;
          const s = Number(a.dot.slice(1, a.dot.indexOf('@')));
          const sib = r.regs.live(op.path).find((x) => x.o === a.o);
          if (!sib || sib.s !== s) continue;
          if (beside) this.count(BESIDE);
          else this.faults.add(`${p} leaves uncited a write its author saw`);
        }
      }
    // P4: the bump
    for (const op of env.ops)
      if (
        by.some((c) => c.edit.at.length > 0) &&
        op.kind !== 'clear' &&
        !op.epoch &&
        this.makers(by, op.path).some((m) => m.bump)
      )
        this.faults.add('P4 a bump is not sent');
    // P6
    if (kind !== 'saved') return;
    const saved = new Set(
      authors.flatMap((m) => (m.txn === null ? [] : m.txn)),
    );
    if (saved.size > 1) this.faults.add('P6 two transactions in one envelope');
    this.carries(r, by, authors, from, to);
  }

  /** P6: a saved envelope changes what its authors changed, and puts a row that is gone back whole. */
  private carries(
    r: Replica,
    by: readonly Change[],
    authors: readonly Made[],
    from: Val,
    to: Val,
  ): void {
    const wrote = authors.flatMap((m) => m.changes);
    // a value takes in what was written into it since, with what that write is in
    const taken = this.made
      .filter(
        (m) =>
          m.at === r.origin &&
          (m.txn === null || this.txns.get(m.txn) === 'ended'),
      )
      .flatMap((m) => m.changes);
    const [was, has] = [leaves(from), leaves(to)];
    const back = new Set<string>();
    for (const d of differ(from, to)) {
      const id = /^rows\/([^/]+)\//.exec(d.at)?.[1];
      const row = `rows/${id}`;
      const known =
        wrote.some(
          (c) =>
            (c.at === d.at && c.to === d.to) ||
            (d.to === ABSENT && writesOver(c, d.at)),
        ) ||
        taken.some(
          (c) =>
            c.to !== ABSENT &&
            ((c.at === d.at && c.to === d.to) ||
              (isMark(d.at) && d.to !== ABSENT && under(c.at, rooted(d.at)))),
        );
      if (known) continue;
      if (id !== undefined && !was.has(`${row}/{}`)) back.add(row);
      else this.faults.add(FOREIGN);
    }
    this.putBack(r, by, back, wrote, has);
  }

  /** A row that was gone is there as the base had it last, but for what the authors changed. */
  private putBack(
    r: Replica,
    by: readonly Change[],
    back: ReadonlySet<string>,
    wrote: readonly Diff[],
    has: ReadonlyMap<string, Leaf>,
  ): void {
    for (const row of back) {
      const c = by.find((x) => under(this.byMark(x.made, placed(x.edit)), row));
      if (!c) {
        this.faults.add(FOREIGN);
        continue;
      }
      const then = leaves(this.made[c.made].base);
      const last = this.lastRows.get(`${r.origin}/${row.slice(5)}`) ?? then;
      // where the last row has no place for an edit, the author's value is there from that step on
      const step = (at: string) =>
        `${row}/${at.slice(row.length + 1).split('/')[0]}`;
      const noPlace = (at: string) =>
        !last.has(`${step(at)}/{}`) &&
        wrote.some((x) => x.at.startsWith(`${step(at)}/`));
      for (const at of new Set([
        ...then.keys(),
        ...last.keys(),
        ...has.keys(),
      ])) {
        if (!under(at, row) || is(has, at) === is(last, at)) continue;
        if (is(has, at) === is(then, at) && noPlace(at)) continue;
        if (!wrote.some((x) => under(at, rooted(x.at))))
          this.faults.add(PUT_BACK);
      }
    }
  }

  private makers(by: readonly Change[], path: readonly string[]): Made[] {
    const at = by.filter((c) => meets(register(c.edit.at), path));
    return (at.length ? at : by).map((c) => this.made[c.made]);
  }

  /** P5, and that a held write is on the screen. */
  private shows(r: Replica): void {
    if (!r.active || r.pending) return;
    const [settled, shown] = [r.settled(), r.shown()];
    const waiting = this.waiting(r);
    const ofList = (c: Diff) => rooted(c.at) === 'rows';
    const covers = waiting.flatMap((m) => m.changes);
    for (const d of differ(settled, shown))
      if (!covers.some((c) => touches(c.at, d.at)))
        this.faults.add(
          'P5 the document differs from the base with no intent there',
        );
    if (!waiting.some((m) => m.structural || m.changes.some(ofList))) {
      const ids = new Set(rowIds(shown));
      if (
        !same(
          rowIds(settled).filter((x) => ids.has(x)),
          rowIds(shown),
        )
      )
        this.faults.add('P5 the order of rows is not the base');
    }
    const [has, held] = [leaves(shown), leaves(settled)];
    const latest = new Map<string, { m: Made; to: Diff['to']; c: Diff }>();
    for (const m of this.made) {
      if (m.at !== r.origin) continue;
      if (m.txn !== null && this.txns.get(m.txn) === 'aborted') continue;
      for (const c of m.changes) {
        for (const at of latest.keys())
          if (writesOver(c, at)) latest.delete(at);
        latest.set(c.at, { m, to: c.to, c });
      }
    }
    for (const [at, { m, to, c }] of latest) {
      if (!this.stands(m) && !this.rides(m)) continue;
      if (this.ownAgain(m, c)) continue;
      if (is(has, at) === to || this.waitedOver(m, at)) continue;
      // a leaf or a removal, ended by a write below it
      const over = this.marked([
        ...r.ended,
        ...r.unmade,
        ...r.lost,
        ...r.fallen,
      ]);
      if (over.some((l) => l.made === m.n && speaksOf(l, at))) continue;
      const own = rooted(at);
      const above = own.slice(0, own.lastIndexOf('/'));
      // a row wants a list there, and a field a record
      const mark = leaves(m.doc).has(`${above}/[]`) ? '[]' : '{}';
      const holder = (doc: ReadonlyMap<string, Leaf>) =>
        doc.has(`${above}/${mark}`);
      const there =
        !own.includes('/') ||
        (holder(held) && (holder(has) || !this.takenOut(m, above)));
      if (!there) this.count('a held write is detached: its place is gone');
      else if (at.startsWith('rows/') && !this.setup.keyed)
        this.count(NOT_THERE);
      else if (to === ABSENT)
        this.faults.add('P5 what a held write took out is shown');
      else this.faults.add('P5 a held write is not shown');
    }
    if (waiting.some((m) => this.misplaced(m, shown)))
      if (this.setup.keyed) this.faults.add('P5 a held move is not shown');
      else this.count(NOT_THERE);
  }

  /** An older plain write that a plain write did not see is on top of it. */
  private waitedOver(m: Made, at: string): boolean {
    return this.made.some(
      (o) =>
        o.at === m.at &&
        o.txn === null &&
        m.txn === null &&
        o.n < m.n &&
        !sawIt(m, o, at) &&
        o.changes.some((d) => writesOver(d, at)),
    );
  }

  /** An intent still there took a record out, or put a leaf there, before this write was made in it. */
  private takenOut(m: Made, at: string): boolean {
    return this.made.some(
      (o) =>
        o.at === m.at &&
        o.n < m.n &&
        this.stands(o) &&
        o.changes.some(
          // what is put in above it covers what the base has there, too
          (d) => under(at, rooted(d.at)),
        ),
    );
  }

  /**
   * One transaction took a record out, another put one there, a write went into that one, and the
   * other aborted: the write is under a removal older than it.
   */
  underRemoval(m: Made): boolean {
    const at = (o: Made, d: Diff) => o.at === m.at && d.at.endsWith('/{}');
    return this.made.some(
      (o) =>
        o.n < m.n &&
        o.txn !== null &&
        o.txn !== m.txn &&
        o.changes.some(
          (d) =>
            at(o, d) &&
            d.to === ABSENT &&
            // what is put in at the place itself is at the removal's target, not below it
            !m.changes.some((x) => x.at === d.at && x.to !== ABSENT) &&
            m.changes.some((c) => touches(c.at, d.at)) &&
            this.made.some(
              (p) =>
                p.n > o.n &&
                p.n <= m.n + 1 &&
                p.txn !== o.txn &&
                p.changes.some((x) => x.at === d.at && x.to !== ABSENT),
            ),
        ),
    );
  }

  // ── the promises, once everything is delivered ──

  private atEnd(): void {
    const alive = this.all.filter((r) => !r.destroyed);
    const [first, ...others] = alive;
    for (const r of others)
      if (!same(r.shown(), first.shown()))
        this.faults.add('P8 two replicas differ');
    for (const r of alive) {
      if (!same(r.shown(), r.settled()))
        this.faults.add('P8 the document is not what the registers hold');
      if (r.behind()) this.faults.add('P8 something is still owed');
    }
    for (const r of alive) for (const _ of r.unmade) this.count(UNMADE);
    this.whole();
    this.units();
    this.plainSent(leaves(first.shown()));
    this.kept(leaves(first.shown()));
  }

  private publishedBy(m: Made): boolean {
    return this.at(m.at).sent.some((s) => s.made.includes(m.n));
  }

  /** P2: a plain write is sent, or it rode with a transaction that aborted, or it is named. */
  private plainSent(end: ReadonlyMap<string, Leaf>): void {
    for (const m of this.made) {
      if (m.txn !== null || this.at(m.at).destroyed || this.publishedBy(m))
        continue;
      const lost = this.marked(this.at(m.at).lost).filter(
        (l) => l.made === m.n,
      );
      if (lost.length) this.count('a plain write is lost and named');
      if (m.rode?.some((t) => this.txns.get(t) === 'aborted')) {
        this.droppedOne(m);
        continue;
      }
      for (const c of m.changes) {
        if (is(end, c.at) === c.to || m.idle.has(c.at)) continue;
        if (lost.some((l) => speaksOf(l, c.at))) continue;
        const over = this.made.some(
          (o) =>
            (o.at !== m.at || o.n > m.n || !sawIt(m, o, c.at)) &&
            o.changes.some(
              (d) =>
                undoes(d, c) ||
                // a peer that writes in what was taken out brings it back by the fold
                (c.to === ABSENT &&
                  o.at !== m.at &&
                  under(d.at, rooted(top(m, c).at))) ||
                (o.at === m.at && o.n > m.n && writesOver(d, c.at)),
            ),
        );
        if (!over)
          this.faults.add('P2 a plain write is neither sent nor named');
      }
    }
  }

  /** A plain write that rode with a transaction that aborted is named, unless it was written over. */
  private droppedOne(m: Made): void {
    const said = this.marked(this.at(m.at).dropped).filter(
      (l) => l.made === m.n,
    );
    if (said.length) this.count(DROPPED);
    const over = (at: string) =>
      this.made.filter(
        (o) =>
          o.at === m.at &&
          o.n > m.n &&
          sawIt(o, m, at) &&
          o.changes.some((d) => writesOver(d, at)),
      );
    const by = m.changes.flatMap(({ at, to }) =>
      to === ABSENT || isMark(at) || said.some((l) => speaksOf(l, at))
        ? []
        : [over(at)],
    );
    if (by.some((list) => !list.length)) this.faults.add(UNSAID);
    else if (by.some((list) => list.every((o) => this.took(o.txn))))
      this.count(COVERED);
  }
  private took(txn: number | null): boolean {
    return txn !== null && this.txns.get(txn) === 'aborted';
  }

  /**
   * It took out what its own transaction had put in where the document showed nothing. That is no
   * removal of what the base has there, which another transaction hid.
   */
  private ownAgain(m: Made, c: Diff): boolean {
    return (
      c.to === ABSENT &&
      m.txn !== null &&
      this.made.some(
        (o) =>
          o.txn === m.txn &&
          o.n < m.n &&
          o.changes.some((d) => d.from === ABSENT && writesOver(d, c.at)),
      )
    );
  }

  /** P3: a plain write is one unit, but for what was written over since, or lost and named. */
  private units(): void {
    for (const m of this.made) {
      if (m.txn !== null || m.changes.length < 2) continue;
      const r = this.at(m.at);
      const sent = r.sent.filter((s) => s.made.includes(m.n));
      if (!sent.length || r.lost.some((l) => l.made === m.n)) continue;
      if (sent.length > 1)
        this.faults.add('P3 a plain write is in two envelopes');
      const has = leaves(sent[0].to);
      for (const c of m.changes) {
        if (is(has, c.at) === c.to) continue;
        // it took out what only a held write gave, and that is not there to be sent
        if (c.to === ABSENT && m.idle.has(c.at)) continue;
        const over = this.made.some(
          (o) =>
            o.at === m.at &&
            o.n > m.n &&
            o.changes.some((d) => touches(d.at, c.at)),
        );
        if (!over) this.faults.add('P3 a plain write is sent in part');
      }
    }
  }

  /** P6: a saved transaction is in one envelope, and what is not in it was named or written over. */
  private whole(): void {
    for (const [txn, state] of this.txns) {
      if (state !== 'ended') continue;
      const mine = this.made.filter((m) => m.txn === txn);
      if (!mine.length) continue;
      const r = this.at(mine[0].at);
      if (r.destroyed && !this.into.has(txn)) continue;
      const sent = r.sent.filter(
        (s) =>
          s.kind === 'saved' && s.by.some((c) => this.made[c.made].txn === txn),
      );
      if (sent.length > 1)
        this.faults.add('P6 one transaction in two envelopes');
      const into = this.into.get(txn) ?? [r.settled()];
      const has = into.map((d) => leaves(d));
      for (const l of this.marked(r.lost))
        if (l.txn === txn && l.was)
          this.faults.add(l.was === 'in a gone row' ? NOT_LEFT : NOT_KEPT);
      for (const m of mine) {
        for (const c of m.changes) {
          if (has.some((d) => is(d, c.at) === c.to)) continue;
          const said = (l: Lost) => l.made === m.n && speaksOf(l, c.at);
          if (this.marked(r.lost).some(said)) {
            if (c.to !== ABSENT && !isMark(c.at))
              this.count('a saved write is lost and named');
            continue;
          }
          if (this.marked(r.unmade).some(said) || this.ownAgain(m, c)) continue;
          // it left the row as it was, and that does not put it back
          const row = `${inRow(c.at)}/{}`;
          if (c.from === c.to && c.at.startsWith('rows/'))
            if (has.every((d) => !d.has(row))) continue;
          const over = this.made.some(
            (o) =>
              o.at === m.at &&
              o.n > m.n &&
              (o.txn === null ||
                o.txn === txn ||
                this.txns.get(o.txn) === 'ended') &&
              sawIt(o, m, c.at) &&
              // a later removal of the place has taken the older one over
              o.changes.some(
                (d) =>
                  undoes(d, c) ||
                  writesOver(d, c.at) ||
                  // it wrote in there itself since, and so took what is there as it is
                  (o.txn === txn &&
                    (under(d.at, rooted(c.at)) ||
                      (undoes(d, top(m, c)) && leaves(o.doc).has(c.at)))),
              ),
          );
          if (over) continue;
          this.faults.add(
            c.to === ABSENT
              ? 'P6 what a saved write took out is neither taken out nor named'
              : 'P6 a saved write is neither sent nor named',
          );
        }
        const placed = into.some((d) => !this.misplaced(m, d));
        if (!placed && !r.lost.some((l) => l.made === m.n))
          if (this.setup.keyed)
            this.faults.add('P6 a saved move is neither sent nor named');
          else this.count(NOT_THERE);
      }
    }
  }

  /** Where peers wrote what the author of a later write did not see. */
  unseenPlaces(): readonly string[] {
    return this.made.flatMap((m) =>
      (this.arrived.get(m.at) ?? []).flatMap((a) =>
        m.unseen.has(a.dot) ? a.changes.map((c) => inRow(c.at)) : [],
      ),
    );
  }

  /** P2: a published value is in the end document unless a write that did not see it stands over it. */
  private kept(end: ReadonlyMap<string, Leaf>): void {
    const live = this.made.filter((m) =>
      m.txn === null
        ? !m.rode?.some((t) => this.txns.get(t) === 'aborted')
        : this.txns.get(m.txn) === 'ended',
    );
    const out = live.filter((m) => this.publishedBy(m));
    for (const m of live) {
      const { lost, unmade } = this.at(m.at);
      const names = this.marked([...lost, ...unmade]).filter(
        (l) => l.made === m.n,
      );
      const sent = out.includes(m);
      for (const c of m.changes) {
        if (is(end, c.at) === c.to || names.some((l) => speaksOf(l, c.at)))
          continue;
        // of a value that was not sent the other checks ask
        if (c.to !== ABSENT ? !sent : this.at(m.at).destroyed) continue;
        if (this.ownAgain(m, c)) continue;
        // a removal that held when it was published is no longer asked of what came after it
        const held =
          c.to === ABSENT &&
          m.txn !== null &&
          !!this.into.get(m.txn)?.some((d) => !leaves(d).has(c.at));
        const over = (c.to === ABSENT ? live : out).some(
          (o) =>
            o !== m &&
            (o.at !== m.at || o.n > m.n) &&
            (held || sawIt(o, m, c.at)) &&
            o.changes.some((d) => {
              if (o.at === m.at) return undoes(d, c) || writesOver(d, c.at);
              // a peer that writes in what was taken out brings all of it back by the fold, also
              // where it takes something out in there
              const out = rooted(top(m, c).at);
              const inside = under(d.at, out) && rooted(d.at) !== out;
              if (undoes(d, top(m, c)) || writesOver(d, c.at)) return true;
              return c.to === ABSENT && inside;
            }),
        );
        const waited = live.some(
          (o) =>
            o.at === m.at &&
            o.n < m.n &&
            !sawIt(m, o, c.at) &&
            o.changes.some((d) =>
              c.to === ABSENT
                ? undoes(d, c)
                : (d.at === c.at &&
                    (d.to === is(end, c.at) || !!this.foldLoses(o, d))) ||
                  // it is a whole record, and has nothing at this place
                  (isMark(d.at) &&
                    d.to !== ABSENT &&
                    under(c.at, rooted(d.at)) &&
                    !leaves(o.doc).has(c.at) &&
                    is(end, c.at) === ABSENT),
            ),
        );
        if (waited) this.count(WAITED);
        if (waited || over || this.superseded(m, c.at)) continue;
        const who = m.txn === null ? 'P2 a published' : 'P6 a saved';
        const defect = under(c.at, 'rows') && this.foldLoses(m, c);
        const row = inRow(top(m, c).at);
        const inIt = (o: Made, wrote: boolean) =>
          o.at === m.at &&
          o.n > m.n === wrote &&
          o.txn !== null &&
          this.txns.get(o.txn) === 'ended' &&
          o.changes.some((d) =>
            wrote
              ? d.at.startsWith(`${row}/`) && row.includes('/')
              : d.to !== ABSENT && rooted(d.at) === 'rows',
          );
        // what of it waited was written over by the transaction it waited for, which then aborted
        const covered =
          !!m.waited &&
          this.made.some(
            (o) =>
              o.at === m.at &&
              o.n > m.n &&
              this.took(o.txn) &&
              sawIt(o, m, c.at) &&
              o.changes.some((d) => writesOver(d, c.at)),
          );
        const sentAt = (o: Made) =>
          this.at(o.at).sent.findIndex((s) => s.made.includes(o.n));
        const takenLater =
          c.to !== ABSENT &&
          out.some(
            (o) =>
              o.at === m.at &&
              o.n > m.n &&
              sentAt(o) > sentAt(m) &&
              o.changes.some((d) => d.to === ABSENT && writesOver(d, c.at)),
          );
        if (defect) this.count(defect);
        else if (covered) this.count(COVERED);
        else if (takenLater) this.count(TAKEN_LATER);
        // its row was gone when it was published, and was put back
        else if (c.to === ABSENT && live.some((o) => inIt(o, true)))
          this.count(ROW_BACK);
        else if (c.to !== ABSENT && live.some((o) => inIt(o, false)))
          this.count(NOT_HELD);
        else if (c.to === ABSENT)
          this.faults.add(
            `${m.txn === null ? 'P2 what a plain' : 'P6 what a saved'} write took out is back, and nobody put it there`,
          );
        else if (
          out.some(
            (o) =>
              o.at === m.at &&
              o.n < m.n &&
              o.changes.some((d) => d.at === c.at),
          )
        )
          this.faults.add(
            `${who} value is lost to an older write of its author`,
          );
        else this.faults.add(`${who} value is lost, nobody wrote there`);
      }
    }
  }

  /**
   * A plain write or a saved one that saw it wrote over it, though it sent nothing itself: what it
   * wrote over was in a row or a record a transaction had added. That is no loss, and is not named.
   */
  private superseded(m: Made, at: string): boolean {
    // a write that rode was dropped with the transaction: so was the row, where that one added it
    const added = this.made.some(
      (o) =>
        o.at === m.at &&
        o.n < m.n &&
        o.txn !== null &&
        this.txns.get(o.txn) === 'aborted' &&
        o.changes.some(
          (d) =>
            d.at.endsWith('/{}') && d.to !== ABSENT && under(at, rooted(d.at)),
        ),
    );
    return this.made.some(
      (o) =>
        o.at === m.at &&
        o.n > m.n &&
        (o.txn === null || this.txns.get(o.txn) === 'ended') &&
        !this.publishedBy(o) &&
        (!o.rode || added || !o.rode.some((t) => this.took(t))) &&
        sawIt(o, m, at) &&
        o.changes.some((d) => writesOver(d, at)),
    );
  }

  /**
   * Whether the fold alone loses a change: it was sent, no envelope changes that place otherwise,
   * and the same envelopes folded by registers with no hold over them do not have it.
   */
  private foldAlone(m: Made, c: Diff): boolean {
    const sent = this.all
      .flatMap((r) => r.sent)
      .sort((a, b) => a.env.s - b.env.s);
    // the last that put it there: what one took out another may have put in again
    const at =
      sent.findLast(
        (s) =>
          is(leaves(s.from), c.at) !== c.to && is(leaves(s.to), c.at) === c.to,
      ) ??
      sent.find((s) => s.made.includes(m.n) && is(leaves(s.to), c.at) === c.to);
    if (!at) return false;
    const undone = sent.some(
      (s) =>
        s.env.s > at.env.s &&
        is(leaves(s.from), c.at) === c.to &&
        is(leaves(s.to), c.at) !== c.to,
    );
    if (undone) return false;
    const keys: Keys = this.setup.keyed ? { rows: 'id' } : {};
    const bare = new Registers('0', keys);
    for (const env of [this.first, ...sent.map((s) => s.env)].sort(
      (a, b) => a.s - b.s,
    ))
      bare.take(env);
    return is(leaves(bare.document()), c.at) !== c.to;
  }

  /**
   * What holds where both sides give rows keys at once, and the fold, which tells a row by its key,
   * may keep either: the replicas agree (P8), nothing of an open or aborted transaction is out (P1),
   * and each write is sent, named, or written over on its own replica.
   */
  weakly(): ReadonlySet<string> {
    const out = new Set(
      [...this.faults].filter((f) => /^P[18] /.test(f) || f === NOT_READ_BACK),
    );
    if (this.setup.bare) return out;
    for (const m of this.made) {
      const r = this.at(m.at);
      if (m.txn !== null && this.txns.get(m.txn) !== 'ended') continue;
      if (r.destroyed || [...r.lost, ...r.dropped].some((l) => l.made === m.n))
        continue;
      const id = (doc: Rec, at: string) => is(leaves(doc), `${inRow(at)}/id`);
      // rows change their keys and stand twice: a value is met in any of them, for each act writes
      // values of its own; a key, or a row, in the one of that key or that mark
      const has = (doc: Rec, c: Diff): boolean => {
        const [, mark, ...way] = c.at.split('/');
        const rows = slot(doc, 'rows');
        if (!way.length || !isArr(rows) || !c.at.startsWith('rows/'))
          return is(leaves(doc), c.at) === c.to;
        const out = c.to === ABSENT;
        const key = id(out ? m.before : m.doc, c.at);
        // a row taken out under one key may stand under the one a peer gave it
        const own = rows.filter((x) => {
          if (!out && way[0] !== 'id' && !isMark(c.at)) return true;
          const isKey = isRec(x) && x['id'] === key;
          return out && key !== ABSENT
            ? isKey && markOf(x) === mark
            : isKey || markOf(x) === mark;
        });
        return own.length
          ? own.some((x) => is(leaves(x), way.join('/')) === c.to)
          : c.to === ABSENT;
      };
      const silent = m.changes.some((c) => {
        const key = id(c.to === ABSENT ? m.before : m.doc, c.at);
        return (
          // nothing to send where the base has it, a write and its undoing in one take-up too
          !m.idle.has(c.at) &&
          // carried along in a row that gets another key it is no write: a peer's may show there
          !m.changes.some((d) => d.to === ABSENT && d.from === c.to) &&
          ![r.settled(), ...r.sent.map((s) => s.to as Rec)].some((doc) =>
            has(doc, c),
          ) &&
          // a row that a peer has written in, unseen, outlives a removal
          !(
            c.to === ABSENT &&
            this.made.some(
              (o) =>
                o.at !== m.at &&
                !m.near.has(o.n) &&
                o.changes.some((d) => touches(d.at, inRow(c.at))),
            )
          ) &&
          !this.made.some(
            (o) =>
              o.at === m.at &&
              o.n > m.n &&
              o.changes.some(
                (d) =>
                  touches(d.at, c.at) ||
                  (key !== ABSENT &&
                    d.to !== ABSENT &&
                    id(o.doc, d.at) === key),
              ),
          )
        );
      });
      if (silent) out.add(SILENT);
    }
    return out;
  }

  /** What today's fold of an array is known to lose, by the envelopes sent. */
  foldLoses(m?: Made, c?: Diff): string | undefined {
    if (m && c && !this.foldAlone(m, c)) return undefined;
    if (m && !this.publishedBy(m)) m = undefined;
    const at = this.all.flatMap((r) =>
      r.sent.flatMap((s) =>
        s.env.ops
          .filter((op) => op.path[0] === 'rows')
          .map((op) => ({
            o: s.env.o,
            s: s.env.s,
            op,
            mine: !m || s.made.includes(m.n),
          })),
      ),
    );
    type One = (typeof at)[number];
    const on = (b: One, a: One): boolean =>
      b.op.cites.some((c) => c.o === a.o && c.s >= a.s);
    const apart = (a: One, b: One): boolean =>
      a.o !== b.o && !on(a, b) && !on(b, a);
    if (!at.some((a) => at.some((b) => apart(a, b)))) return undefined;
    if (at.some((a) => a.op.epoch > 0)) return BUMPED;
    const other = (a: One) => a.op.path.length > 1 || !isArr(a.op.next);
    if (at.some((a) => other(a) && at.some((b) => apart(a, b))))
      return 'beside another kind of value the fold keeps one side whole';
    const there = (b: One) =>
      !!m &&
      !!c &&
      differ(b.op.prev, b.op.next, 'rows').some((d) =>
        touches(d.at, top(m, c).at),
      );
    const keys = new Set(
      this.made.flatMap((o) => {
        const id = c && is(leaves(o.doc), `${inRow(top(m ?? o, c).at)}/id`);
        return id === undefined || id === ABSENT ? [] : [id];
      }),
    );
    const byKey = (v: unknown, k: Leaf): readonly Val[] =>
      isArr(v) ? v.filter((x) => isRec(x) && x['id'] === k) : [];
    /** Whether both write at a key of the row, and one of them puts a row there, or takes it out. */
    const atKey = (a: One, b: One) =>
      [...keys].some((k) => {
        const rows = [a, b].map(({ op }) =>
          [op.prev, op.next].map((v) => byKey(v, k)),
        );
        return (
          rows.every(([x, y]) => !same(x, y)) &&
          rows.some(([x, y]) => !same(x.map(markOf), y.map(markOf)))
        );
      });
    if (
      this.setup.keyed &&
      at.some((a) => a.mine && at.some((b) => apart(a, b) && atKey(a, b))) &&
      !at.some((a) => a.mine && at.some((b) => apart(a, b) && there(b)))
    )
      return ONE_KEY;
    if (at.some((a) => a.mine && at.some((b) => apart(a, b) && there(b))))
      return 'beside a write at the same place in a row the fold keeps one of the two';
    if (!this.setup.keyed)
      return "with no key the array's fold keeps one side whole";
    const beside = (b: One) => at.some((c) => apart(b, c));
    if (
      at.some(
        (b) =>
          beside(b) &&
          at.some((a) => a.o === b.o && a.s < b.s && (!m || b.o === m.at)),
      )
    )
      return 'known defect: two own writes of one array beside a peer';
    if (
      at.some(
        (b) => beside(b) && at.some((a) => on(b, a) && (a.mine || b.mine)),
      )
    )
      return 'the same defect over three replicas: a write made on another, beside a third';
    return undefined;
  }
}

export const played = (
  acts: readonly Act[],
  setup: Setup,
  rules: Rules = RULES,
  how: 'end' | 'abort' | 'mixed' = 'end',
): World => new World(rules, setup).run(acts).close(how);

/** The end document with its rows in no order: what a promise about content compares. */
const canonical = (v: unknown, inNoOrder: boolean): string => {
  if (isArr(v)) {
    const items = v.map((x) => canonical(x, inNoOrder));
    return `[${(inNoOrder ? items.sort() : items).join()}]`;
  }
  if (!isRec(v)) return JSON.stringify(v);
  return `{${Object.keys(v)
    .sort()
    .map((k) => `${k}:${canonical(v[k], inNoOrder)}`)
    .join()}}`;
};
export const content = (doc: Rec): string =>
  JSON.stringify([...leaves(doc)].sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * All that is there and would not be is what a transaction had taken out when a value was written
 * around it: its author did not see it, and so did not take it out.
 */
export const unseenRemoval = (
  w: World,
  ref: World,
  gone: readonly number[],
): boolean =>
  differ(ref.doc('A'), w.doc('A')).every(
    ({ at, to }) =>
      to !== ABSENT &&
      w.made.some(
        (m) =>
          m.txn !== null &&
          gone.includes(m.txn) &&
          m.changes.some((c) => {
            const out = rooted(c.at);
            return (
              c.to === ABSENT &&
              under(at, out) &&
              w.made.some(
                (o) =>
                  o.at === m.at &&
                  o.n > m.n &&
                  o.changes.some((d) =>
                    touches(
                      d.at,
                      out.slice(0, Math.max(0, out.lastIndexOf('/'))),
                    ),
                  ),
              )
            );
          }),
      ),
  );

/** A write holds, at another place, a value an aborted transaction wrote. */
export const copies = (w: World, m: Made, gone: readonly number[]): boolean =>
  !(m.txn !== null && gone.includes(m.txn)) &&
  m.changes.some((c) =>
    w.made.some(
      (o) =>
        o.n < m.n &&
        o.txn !== null &&
        gone.includes(o.txn) &&
        o.changes.some(
          (d) => d.to === c.to && d.at !== c.at && typeof c.to === 'string',
        ),
    ),
  );

/** P2: the same history without what the aborted transactions wrote, and what rode on them. */
export const asIfNever = (w: World): string | undefined => {
  const gone = [...w.txns].flatMap(([t, s]) => (s === 'aborted' ? [t] : []));
  if (!gone.length || w.all.some((r) => r.destroyed)) return undefined;
  const took = new Map(w.made.map((m) => [m.act, m]));
  const rode = (m: Made) => !!m.rode?.some((t) => gone.includes(t));
  const atOnce = (m: Made) =>
    w.all.some((r) =>
      r.sent.some(
        (s) =>
          (s.kind === 'plain' || (s.kind === 'rider' && !m.rode)) &&
          s.made.includes(m.n),
      ),
    );
  // the same writes are sent at the same moments: the hold only changes what they carry
  const acts = w.acts.flatMap((a, i): Act[] => {
    if (a.t === 'end' || a.t === 'abort')
      return gone.includes(a.txn) ? [] : [a];
    if (a.t !== 'write') return [a];
    const m = took.get(i);
    const tick: Act = { t: 'tick', at: a.at };
    if (!m) return a.now && !w.idle.has(i) ? [] : [tick];
    if ((m.txn !== null && gone.includes(m.txn)) || rode(m)) return [tick];
    const rows = slot(m.before, 'rows');
    const { w: wrote } = a;
    const row =
      'id' in wrote && isArr(rows)
        ? rows.find((r) => isRec(r) && same(r['id'], wrote.id))
        : undefined;
    const mark = row === undefined ? undefined : markOf(row);
    const again = { ...a, mark };
    return atOnce(m) ? [again, tick] : [again];
  });
  const ref = new World(w.rules, w.setup).run(acts).deliver();
  if (ref.made.length !== acts.filter((a) => a.t === 'write').length)
    return 'an act that writes nothing without it';
  // a list written whole is a function of the one shown
  const places = (x: World) =>
    x.made
      .filter((m) => {
        const act = x.acts[m.act];
        const mine = m.txn === null || !gone.includes(m.txn);
        return mine && act.t === 'write' && act.w.w === 'do' && !m.rode;
      })
      .map((m) => m.changes.map((c) => c.at));
  if (!same(places(w), places(ref)))
    return 'a list written whole is another one without it';
  if (content(ref.doc('A')) !== content(w.doc('A'))) {
    if (unseenRemoval(w, ref, gone)) return 'a removal nobody saw';
    const named = w.all.flatMap((r) => w.marked(r.lost));
    const unseen = w.unseenPlaces();
    const stay = leaves(w.doc('A'));
    // a write in a row that is gone would have brought all of the row back
    const told = (d: Diff) =>
      named.some((l) =>
        l.at.some(
          (p) =>
            touches(p, d.at) ||
            (!stay.has(`${inRow(d.at)}/{}`) && inRow(p) === inRow(d.at)),
        ),
      );
    const off = differ(ref.doc('A'), w.doc('A')).filter((d) => !told(d));
    if (!off.length) return 'a write was lost and named';
    if (off.every((d) => unseen.some((p) => touches(p, d.at))))
      return "a peer's write its author did not see";
    if (w.rules.removal === 'ended' && w.made.some((m) => w.underRemoval(m)))
      return FIELDS;
    if (w.made.some((m) => copies(w, m, gone))) return COPIED;
    const adds = (m: Made, at: string) =>
      m.changes.some((c) => c.at === at && c.to !== ABSENT);
    const twice = w.made.some((m) =>
      m.changes.some(
        (c) =>
          c.at.endsWith('/{}') &&
          adds(m, c.at) &&
          w.made.some((o) => o.at !== m.at && adds(o, c.at)),
      ),
    );
    if (twice) return 'a record put in on both sides is one value';
    // what is named is told already: today's fold is asked for the rest
    if (
      off.every((d) => d.at.startsWith('rows/')) &&
      (w.foldLoses() ?? ref.foldLoses())
    )
      return "today's fold of an array";
    const tookOut = w.made.some(
      (m) =>
        !(m.txn !== null && gone.includes(m.txn)) &&
        m.changes.some(
          (c) =>
            c.to === ABSENT &&
            w.made.some(
              (o) =>
                o.n < m.n &&
                o.txn !== null &&
                gone.includes(o.txn) &&
                adds(o, c.at),
            ),
        ),
    );
    if (tookOut) return 'a removal of what the transaction had put there';
    // what lay in the aborted one's record was detached; the next write of its own stands over it
    const stoodOver = w.made.some((m) =>
      m.changes.some(
        (c) =>
          w.made.some(
            (o) =>
              o.n < m.n &&
              o.txn !== null &&
              gone.includes(o.txn) &&
              o.changes.some(
                (d) =>
                  isMark(d.at) && d.to !== ABSENT && under(c.at, rooted(d.at)),
              ),
          ) &&
          w.made.some(
            (o) =>
              o.n > m.n &&
              o.txn === m.txn &&
              o.changes.some((d) => writesOver(d, c.at)),
          ),
      ),
    );
    if (stoodOver) return OWN_OVER;
    const onScreen = w.made.some((m) => {
      const act = w.acts[m.act];
      if (act.t !== 'write' || (act.w.w !== 'set' && act.w.w !== 'in-row'))
        return false;
      const { p, v } = act.w;
      const row = act.w.w === 'in-row' ? `rows/${act.w.id}/` : '';
      const at = row + p.replaceAll('.', '/');
      if (!isObject(v ?? '') || m.changes.some((c) => rooted(c.at) === at))
        return false;
      return w.made.some(
        (o) =>
          o.n < m.n &&
          o.txn !== null &&
          gone.includes(o.txn) &&
          o.changes.some((c) => touches(c.at, at)),
      );
    });
    const putOver = w.made.some(
      (m) =>
        !(m.txn !== null && gone.includes(m.txn)) &&
        m.changes.some(
          (c) =>
            isMark(c.at) &&
            c.to !== ABSENT &&
            w.made.some(
              (o) =>
                o.n < m.n &&
                o.txn !== null &&
                gone.includes(o.txn) &&
                o.changes.some((d) => d.at === c.at && d.to === ABSENT),
            ),
        ),
    );
    if (putOver)
      return 'a value put where the transaction had taken one out is put in whole';
    if (onScreen)
      return 'a record or a list written was on the screen already, by the transaction';
    if (w.named.has(WAITED) || w.made.some((m) => m.blind.length))
      return WAITED;
    if (w.named.has(BESIDE)) return BESIDE;
    return 'content';
  }
  return same(ref.doc('A'), w.doc('A')) ? undefined : 'order';
};

/** P7: with no transaction the replica sends what it sends today. */
export const asToday = (w: World): boolean => {
  const today = new World({ ...w.rules, active: 'never' }, w.setup).run(w.acts);
  return w.all.every((r, i) =>
    same(
      JSON.parse(JSON.stringify(r.sent.map((s) => s.env))),
      JSON.parse(JSON.stringify(today.all[i].sent.map((s) => s.env))),
    ),
  );
};

// ── histories ───────────────────────────────────────────────────────────────

export const random = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

export type Kinds = {
  readonly name: string;
  readonly setup: Setup;
  /** `again` is a push of a row by an id met before. */
  readonly writes: readonly (
    | Write['w']
    | 'again'
    | 'edit-and-push'
    | 'push-deep'
    | 'two-edits'
    /** A row given a key of `ids`, by its field or by the list; a row put in under one. */
    | 'key'
    | 'key-by-list'
    | 'put'
  )[];
  /** The lists of plain values that `item` and its kin write, and what they put there. */
  readonly lists?: readonly Put1[];
  readonly paths?: readonly string[];
  /** Transactions of A, and of B. */
  readonly txns?: readonly [number, number];
  readonly how?: 'end' | 'abort' | 'mixed';
  readonly more?: readonly ('hydrate' | 'bump' | 'scoped' | 'destroy')[];
  /** Values from a pool of two, so that two writes can write the same. */
  readonly few?: boolean;
  /** Who writes, where not everyone does. */
  readonly writers?: readonly Who[];
  /** The keys rows are found under and given. */
  readonly ids?: readonly string[];
  /** Judged by the weaker law alone, `World.weakly`. */
  readonly weak?: boolean;
  /** How often `more` has its turn, a quarter of the acts by default. */
  readonly often?: number;
  /** What a `set` writes, and where; what a `delete` takes out; the same in a row. */
  readonly sets?: readonly Put1[];
  readonly outs?: readonly string[];
  readonly inRow?: readonly (Put1 | readonly [string])[];
};
export type Put1 = readonly [string, (v: string) => Val];

export const ROWS: readonly Write['w'][] = [
  'cell',
  'cell',
  'cell',
  'cell-whole',
  'push',
  'first',
  'cut',
  'top',
  'bottom',
];
export const RECORDS = ['x', 'a.b', 'a.c', 'a.n', 'a', 'r', 'r.k', 'r.n'];

/** A plain leaf written where the record `a` is. */
export const LEAF = 'a, a leaf';

export const generate = (k: Kinds, seed: number): Act[] => {
  const r = random(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const names = (['A', 'B', 'C'] as const).slice(0, k.setup.peers ?? 2);
  const [na, nb] = k.txns ?? [2, 0];
  const ids = [...(k.ids ?? ['1', '2', '3'])];
  const fresh = (i: number): string => (k.few ? pick(['p', 'q']) : `v${i}`);
  const write = (i: number): Write => {
    const w = pick(k.writes);
    const v = fresh(i);
    if (w === 'set' && k.sets) {
      const [p, make] = pick(k.sets);
      return { w, p, v: make(v) };
    }
    if (w === 'delete' && k.outs) return { w, p: pick(k.outs) };
    if (w === 'in-row') {
      const [p, make] = pick(k.inRow ?? []);
      return { w, id: pick(ids), p, v: make?.(v) };
    }
    if (w === 'set') {
      const p = pick(k.paths ?? RECORDS);
      if (p === LEAF) return { w, p: 'a', v };
      return { w, p, v: p === 'a' ? { b: v } : p === 'r' ? { k: v } : v };
    }
    if (w === 'delete') return { w, p: pick(['a', 'r']) };
    if (w === 'push' || w === 'first') {
      const id = `n${i}`;
      ids.push(id);
      return { w, id, v };
    }
    if (w === 'put')
      return {
        w: pick(['push', 'first'] as const),
        id: pick(ids),
        v,
        m: `m${i}`,
      };
    if (w === 'key' || w === 'key-by-list') {
      const id = pick(ids);
      const to = pick(ids.filter((x) => x !== id));
      const by = { id, f: 'id', v: to };
      return w === 'key'
        ? { w: 'cell', ...by }
        : { w: 'cell-whole', ...by, m: `m${i}` };
    }
    if (w === 'rename') {
      const p = pick(['a.b', 'a.c', 'x', 'r.k']);
      return { w, p, to: pick(p === 'x' ? ['y', 'z'] : ['b', 'c', 'n']) };
    }
    if (w === 'push-deep') {
      const id = pick(ids);
      return all((rows) => [
        ...rows.filter((r) => r['id'] !== id),
        { id, s: { k: v } },
      ]);
    }
    if (w === 'edit-and-push') {
      const id = pick(ids);
      ids.push(`n${i}`);
      return all((rows) => [
        ...rows.map((r) => (r['id'] === id ? { ...r, u: v } : r)),
        { id: `n${i}`, t: v },
      ]);
    }
    if (w === 'two-edits') {
      const [a, b] = [pick(ids), pick(ids)];
      return all((rows) =>
        rows.map((r) =>
          r['id'] === a
            ? { ...r, t: v }
            : r['id'] === b
              ? { ...r, u: `${v}u` }
              : r,
        ),
      );
    }
    const id = pick(ids);
    if (w === 'again') return { w: 'push', id, v };
    if (w === 'cell' || w === 'cell-whole')
      return { w, id, f: pick(['t', 'u']), v };
    if (w === 'after') {
      const row = pick(ids);
      ids.push(`n${i}`);
      return { w, id: `n${i}`, v, row };
    }
    if (w === 'do') return { w, to: (d) => d };
    if (
      w === 'item' ||
      w === 'item-in' ||
      w === 'item-out' ||
      w === 'item-to'
    ) {
      const [p, make] = pick(k.lists ?? []);
      const i = Math.floor(r() * 5);
      if (w === 'item-out') return { w, p, i };
      if (w === 'item-to') return { w, p, i, to: Math.floor(r() * 5) };
      return { w, p, i: r() < 0.5 ? 'end' : i, v: make(v) };
    }
    if (w === 'edit-and-cut') return { w, id, v, cut: pick(ids) };
    return { w, id };
  };
  const acts: Act[] = [];
  const n = 3 + Math.floor(r() * 9);
  for (let i = 0; i < n; i++) {
    const x = r();
    const at = pick(k.writers ?? names);
    const other = pick(names.filter((o) => o !== at));
    const mine = at === 'A' ? na : at === 'B' ? nb : 0;
    const txn = (at === 'A' ? 0 : 10) + 1 + Math.floor(r() * mine);
    const flag =
      k.more?.length && r() < (k.often ?? 0.25) ? pick(k.more) : undefined;
    if (flag === 'hydrate') acts.push({ t: 'hydrate', at, from: other });
    else if (flag === 'destroy' && r() < 0.3)
      acts.push({ t: 'destroy', at: 'A' });
    else if (flag === 'scoped' && r() < 0.5) acts.push({ t: 'mark', at });
    else if (x < 0.3) acts.push({ t: 'take', at, from: other });
    else if (x < 0.38 && mine) acts.push({ t: 'end', at, txn });
    else if (x < 0.43 && mine) acts.push({ t: 'abort', at, txn });
    else if (x < 0.46) acts.push({ t: 'tick', at });
    else
      acts.push({
        t: 'write',
        at,
        w: write(i),
        ...(mine && r() < 0.6 ? { txn } : {}),
        ...(flag === 'bump' ? { bump: true } : {}),
        ...(flag === 'scoped' ? { scoped: true } : {}),
      });
  }
  const now = random(seed ^ 0x5bd1);
  return acts.map((a) => (now() < 0.5 ? atOnce(a) : a));
};

export const said = (acts: readonly Act[]): string =>
  acts
    .map((a) => {
      if (a.t === 'take' || a.t === 'hydrate')
        return `${a.at} ${a.t}s from ${a.from}`;
      if (a.t === 'end' || a.t === 'abort') return `T${a.txn} ${a.t}s`;
      if (a.t !== 'write') return `${a.at} ${a.t}s`;
      const { w, ...rest } = a.w;
      const what = `${w} ${JSON.stringify(rest).replaceAll('"', '')}`;
      return `${a.now ? '!' : ''}${a.at}${a.txn ? `.T${a.txn}` : ''}${a.bump ? ' bump' : ''}${a.scoped ? ' scoped' : ''} ${what}`;
    })
    .join('; ');

export const shrunk = (
  acts: readonly Act[],
  bad: (acts: readonly Act[]) => boolean,
): readonly Act[] => {
  for (let i = 0; i < acts.length; i++) {
    const cut = acts.filter((_, j) => j !== i);
    if (bad(cut)) return shrunk(cut, bad);
  }
  return acts;
};

export type Tally = {
  histories: number;
  readonly faults: Map<string, { n: number; example: string }>;
  readonly named: Map<string, number>;
  /** The shortest history met for each of them. */
  readonly shortest: Map<string, readonly Act[]>;
  /** The histories that did not end as if the aborted transactions had never run. */
  readonly never: (readonly Act[])[];
};
export const NEVER = 'P2 after an abort, not as if it never ran';
export const TODAY = 'P7 with no transaction, not what is sent today';
export const tally = (): Tally => ({
  histories: 0,
  faults: new Map(),
  named: new Map(),
  shortest: new Map(),
  never: [],
});
export const add = (
  out: Tally,
  acts: readonly Act[],
  k: Pick<Kinds, 'setup' | 'how' | 'weak'>,
  rules: Rules,
): void => {
  const w = played(acts, k.setup, rules, k.how);
  out.histories++;
  if (k.weak) {
    for (const f of w.weakly()) {
      const bad = (h: readonly Act[]) =>
        played(h, k.setup, rules, k.how).weakly().has(f);
      const was = out.faults.get(f);
      if (was) was.n++;
      else out.faults.set(f, { n: 1, example: said(shrunk(acts, bad)) });
    }
    return;
  }
  const never = asIfNever(w);
  if (never === 'content') w.faults.add(NEVER);
  if (!w.txns.size && !asToday(w)) w.faults.add(TODAY);
  for (const f of w.faults) {
    const was = out.faults.get(f);
    if (was) was.n++;
    else {
      const bad = (h: readonly Act[]) =>
        f === NEVER
          ? asIfNever(played(h, k.setup, rules, k.how)) === 'content'
          : f === TODAY
            ? !asToday(played(h, k.setup, rules, k.how))
            : played(h, k.setup, rules, k.how).faults.has(f);
      out.faults.set(f, { n: 1, example: said(shrunk(acts, bad)) });
    }
  }
  for (const [name, n] of w.named) {
    out.named.set(name, (out.named.get(name) ?? 0) + n);
    if (acts.length < (out.shortest.get(name)?.length ?? Infinity))
      out.shortest.set(name, acts);
  }
  if (never) {
    const name = `after an abort, not as if it never ran: ${never}`;
    out.named.set(name, (out.named.get(name) ?? 0) + 1);
    out.never.push(acts);
  }
};
/** `enough` stops a sweep early; `first` is the history it starts at. */
export type Enough = (t: Tally) => boolean;
export const sweep = (
  k: Kinds,
  n: number,
  rules: Rules = RULES,
  seed = 1,
  enough: Enough = () => false,
  first = 0,
): Tally => {
  const out = tally();
  for (let i = first; i < n && !enough(out); i++)
    add(out, generate(k, seed * 1e6 + i), k, rules);
  return out;
};

export const KINDS: readonly Kinds[] = [
  {
    name: 'records',
    setup: { keyed: false },
    writes: ['set', 'set', 'set', 'set', 'delete'],
  },
  { name: 'keyed rows', setup: { keyed: true }, writes: ROWS },
  { name: 'rows with no key', setup: { keyed: false }, writes: ROWS },
  {
    name: 'both, both sides hold',
    setup: { keyed: true },
    writes: [...ROWS, 'set', 'set', 'delete'],
    txns: [2, 2],
  },
  {
    name: 'three replicas',
    setup: { keyed: true, peers: 3 },
    writes: [...ROWS, 'set', 'set', 'delete'],
    txns: [2, 1],
  },
  {
    name: 'hydrate, bump and scopes',
    setup: { keyed: true },
    writes: [...ROWS, 'set', 'set', 'set'],
    more: ['hydrate', 'bump', 'scoped'],
  },
  {
    name: 'scopes on few places',
    setup: { keyed: true },
    writes: ['set', 'set', 'cell'],
    paths: ['x', 'a.b'],
    more: ['bump', 'scoped', 'scoped', 'scoped'],
  },
  {
    name: 'rows carried and copied',
    setup: { keyed: true },
    writes: ['cell', 'cell', 'push', 'after', 'archive', 'edit-and-cut'],
  },
  {
    name: 'values met twice',
    setup: { keyed: true },
    writes: ['cell', 'cell', 'cell', 'set', 'set', 'set', 'cut'],
    paths: ['x', 'a.b'],
    txns: [2, 1],
    few: true,
  },
  {
    name: 'destroy',
    setup: { keyed: true },
    writes: [...ROWS, 'set', 'set'],
    more: ['destroy'],
  },
  {
    name: 'no transaction',
    setup: { keyed: true },
    writes: [...ROWS, 'set', 'set', 'delete'],
    txns: [0, 0],
  },
];

/** Made for the switch `removal`, and for the switch `parts`: the kinds above seldom reach them. */
export const MORE: readonly Kinds[] = [
  {
    name: 'put back where it was taken out',
    setup: { keyed: true },
    writes: ['set', 'set', 'set', 'delete', 'cut', 'again', 'cell', 'cell'],
    paths: ['a', 'a.b', 'a.c'],
    txns: [3, 0],
  },
  {
    name: 'writes with two targets',
    setup: { keyed: true },
    writes: ['archive', 'archive', 'archive', 'cell', 'push', 'edit-and-cut'],
    txns: [2, 0],
  },
  {
    name: 'a record replaced by a leaf',
    setup: { keyed: false },
    writes: ['set', 'set', 'set', 'set', 'set', 'delete'],
    paths: ['a', 'a', 'a.b', 'a.c', LEAF],
  },
  {
    name: 'three transactions on one record',
    setup: { keyed: false },
    writes: ['set', 'set', 'set', 'delete'],
    paths: ['a', 'a.b', 'a.c'],
    txns: [3, 0],
  },
];

/** Made for what the last review found. */
/** Rows with a mark of their own, so that their keys can be written. */
export const MARKED: Rec = {
  x: 'x0',
  a: { b: 'b0', c: 'c0' },
  rows: [
    { id: '1', m: 'r1', t: 't1', u: 'u1' },
    { id: '2', m: 'r2', t: 't2', u: 'u2' },
  ],
};
/** Keys and names that are written, and frontiers taken at any moment. */
export const RENAMES: readonly Kinds[] = [
  {
    name: 'rows given another key',
    setup: { keyed: true, start: MARKED },
    writes: ['key', 'key', 'put', 'put', 'cell', 'cell'],
    ids: ['1', '2', '5'],
    writers: ['A'],
    txns: [2, 0],
  },
  {
    name: 'rows given another key on both sides',
    setup: { keyed: true, start: MARKED },
    writes: ['key', 'key-by-list', 'put', 'cell', 'cell', 'cell-whole', 'top'],
    ids: ['1', '2', '5'],
    txns: [2, 1],
    weak: true,
  },
  {
    name: 'fields of a record given another name',
    setup: { keyed: true },
    writes: ['rename', 'rename', 'set', 'set', 'delete'],
    paths: ['x', 'a.b', 'a.c', 'r.k'],
    outs: ['a.b', 'a.c', 'r'],
    txns: [2, 0],
  },
  {
    name: 'scopes under a frontier taken at any moment',
    setup: { keyed: true },
    writes: ['set', 'set', 'cell', 'top', 'bottom', 'push'],
    paths: ['x', 'a.b'],
    more: ['scoped'],
    often: 0.5,
    txns: [2, 0],
  },
];
/** Lists of plain values: no row in them has a field to be told by. */
const ITEMS: readonly Write['w'][] = [
  'item',
  'item',
  'item',
  'item-in',
  'item-in',
  'item-out',
  'item-to',
];
const BARE: Rec = { x: 'x0', tags: ['t1', 't2', 't1'], n: [1, 0, 1] };
const NESTED: Rec = { x: 'x0', in: [['p', 'q'], ['r'], []] };
const COUNT = (v: string): Val => Number(v.replace(/\D/g, '')) || 0;
export const ITEM_KINDS: readonly Kinds[] = [
  {
    name: 'a list of strings, and one of numbers',
    setup: { keyed: false, start: BARE, bare: true },
    writes: ITEMS,
    lists: [
      ['tags', (v) => v],
      ['n', COUNT],
    ],
    weak: true,
  },
  {
    name: 'strings that are there twice',
    setup: { keyed: false, start: BARE, bare: true },
    writes: ITEMS,
    lists: [['tags', (v) => (v === 'p' ? 't1' : 't2')]],
    few: true,
    weak: true,
  },
  {
    name: 'a list of strings, both sides hold, and three replicas',
    setup: { keyed: false, start: BARE, bare: true, peers: 3 },
    writes: [...ITEMS, 'set'],
    paths: ['x', 'tags'],
    lists: [['tags', (v) => v]],
    txns: [2, 1],
    more: ['hydrate', 'bump'],
    weak: true,
  },
  {
    name: 'a list in a list',
    setup: { keyed: false, start: NESTED, bare: true },
    writes: ITEMS,
    lists: [
      ['in', (v) => [v]],
      ['in', (v) => v],
      ['in.0', (v) => v],
      ['in.1', (v) => v],
    ],
    weak: true,
  },
];

export const EXTRA: readonly Kinds[] = [
  {
    name: 'three replicas with hydrate',
    setup: { keyed: true, peers: 3 },
    writes: [...ROWS, 'set', 'set', 'delete'],
    txns: [2, 1],
    more: ['hydrate', 'hydrate', 'bump'],
  },
  {
    name: 'three replicas on few places',
    setup: { keyed: false, peers: 3 },
    writes: ['set', 'set', 'set', 'delete'],
    paths: ['x', 'a', 'a.b'],
    more: ['hydrate'],
  },
  {
    name: 'lists written whole, no key',
    setup: { keyed: false },
    writes: ['edit-and-push', 'two-edits', 'edit-and-cut', 'cell', 'cut'],
  },
  {
    name: 'lists written whole, a key',
    setup: { keyed: true },
    writes: ['edit-and-push', 'two-edits', 'edit-and-cut', 'cell', 'cut'],
  },
  {
    name: 'one row moved',
    setup: { keyed: true },
    writes: ['top', 'bottom', 'top', 'bottom', 'push', 'cut'],
  },
  {
    name: 'one row moved, no key',
    setup: { keyed: false },
    writes: ['top', 'bottom', 'top', 'bottom', 'push', 'cut'],
  },
  {
    name: 'a record in a row put in',
    setup: { keyed: true },
    writes: ['push-deep', 'in-row', 'in-row', 'cut', 'cell'],
    inRow: [
      ['s.k', (v) => v],
      ['s.n', (v) => v],
      ['s', (v) => ({ k: v })],
    ],
  },
];

export const FLAT = (v: string): Val => v;
export const REC =
  (...keys: string[]) =>
  (v: string): Val =>
    Object.fromEntries(keys.map((k) => [k, v]));
export const LIST =
  (...ids: string[]) =>
  (v: string): Val =>
    ids.map((id) => ({ id, t: v }));
export const DEEP: Pick<Kinds, 'sets' | 'outs' | 'writes'> = {
  writes: ['set', 'set', 'set', 'set', 'delete'],
  sets: [
    ['a', REC('x')],
    ['a', REC('n')],
    ['a', (v) => ({ n: { k: v } })],
    ['a', (v) => ({ n: { q: { z: v } } })],
    ['a', FLAT],
    ['a', REC()],
    ['a.n', REC('k')],
    ['a.n', (v) => ({ q: { z: v } })],
    ['a.n', FLAT],
    ['a.n', REC()],
    ['a.n.q', REC('z')],
    ['a.n.q', REC('z', 'y')],
    ['a.n.q', FLAT],
    ['a.n.k', FLAT],
    ['a.n.j', FLAT],
    ['a.n.q.z', FLAT],
    ['a.n.q.y', FLAT],
    ['a.x', FLAT],
  ],
  outs: ['a', 'a.n', 'a.n', 'a.n.q', 'a.n.q.z', 'a.n.k', 'a.x'],
};
export const DEEP_START: Rec = {
  a: { n: { q: { z: 'z0', y: 'y0' }, k: 'k0', j: 'j0' }, x: 'x0' },
};
export const TURNS: Pick<Kinds, 'sets' | 'outs' | 'writes'> = {
  writes: ['set', 'set', 'set', 'delete', 'cell', 'cell', 'again', 'cut'],
  sets: [
    ['rows', FLAT],
    ['rows', REC('k')],
    ['rows', LIST('1')],
    ['rows', LIST('1', '9')],
    ['rows', LIST()],
    ['rows.k', FLAT],
  ],
  outs: ['rows'],
};
export const TWO_ROWS: Rec = {
  rows: [
    { id: '1', t: 't1', u: 'u1' },
    { id: '2', t: 't2', u: 'u2' },
  ],
};
/** What the kinds above do not make: places deeper down, and one place that is of another kind. */
export const DEEPER: readonly Kinds[] = [
  {
    name: 'records three deep',
    setup: { keyed: false, start: DEEP_START },
    ...DEEP,
    txns: [3, 0],
  },
  {
    name: 'records three deep, three replicas',
    setup: { keyed: false, start: DEEP_START, peers: 3 },
    ...DEEP,
    txns: [2, 1],
  },
  {
    name: 'records in rows',
    setup: {
      keyed: true,
      start: {
        rows: [
          { id: '1', t: 't1', s: { k: 'k0', j: 'j0' } },
          { id: '2', t: 't2' },
        ],
      },
    },
    writes: ['in-row', 'in-row', 'in-row', 'in-row', 'cell', 'cut', 'again'],
    inRow: [
      ['s', REC('k')],
      ['s', REC('k')],
      ['s', REC()],
      ['s', FLAT],
      ['s'],
      ['s.k', FLAT],
      ['s.k', FLAT],
      ['s.j', FLAT],
      ['s.k'],
      ['s.q', REC('z')],
      ['s.q.z', FLAT],
    ],
    txns: [3, 0],
  },
  {
    name: 'a leaf, a record and a list in turn',
    setup: { keyed: true, start: TWO_ROWS },
    ...TURNS,
    txns: [3, 0],
  },
  {
    name: 'the same in turn, both sides hold',
    setup: { keyed: true, start: TWO_ROWS },
    ...TURNS,
    txns: [2, 1],
  },
  {
    // a list written anew holds other rows where there is no key, so none is written here
    name: 'the same in turn, no key',
    setup: { keyed: false, start: TWO_ROWS },
    ...TURNS,
    writes: ['set', 'set', 'set', 'delete', 'cell', 'cell', 'push', 'cut'],
    sets: TURNS.sets?.filter(([, v]) => !isArr(v('')) || !(v('') as []).length),
  },
  {
    name: 'two rows put elsewhere at once',
    setup: { keyed: true },
    writes: ['archive', 'archive', 'archive', 'again', 'cut', 'cell', 'set'],
    sets: [
      ['old.1.t', FLAT],
      ['old.2', REC('t')],
      ['old.8', FLAT],
      ['old', REC()],
    ],
    txns: [3, 0],
  },
  {
    name: 'moves',
    setup: { keyed: true },
    writes: ['top', 'bottom', 'top', 'bottom', 'after', 'push', 'first', 'cut'],
    txns: [2, 1],
  },
  {
    name: 'moves, no key',
    setup: { keyed: false },
    writes: ['top', 'bottom', 'top', 'bottom', 'after', 'push', 'cut', 'cell'],
  },
];

/** The acts every short history is made of: a value names the act's place in it. */
export const SMALL: readonly {
  readonly name: string;
  readonly setup: Setup;
  readonly size: number;
  readonly acts: readonly ((i: number) => Act)[];
}[] = (() => {
  const key = (id: string, v: string) => (): Write => ({
    w: 'cell',
    id,
    f: 'id',
    v,
  });
  const by =
    (at: Who, w: (v: string) => Write, txn?: number) =>
    (i: number): Act => ({ t: 'write', at, w: w(`v${i}`), txn });
  const ends: readonly ((i: number) => Act)[] = [
    () => ({ t: 'take', at: 'A', from: 'B' }),
    () => ({ t: 'end', at: 'A', txn: 1 }),
    () => ({ t: 'abort', at: 'A', txn: 1 }),
    () => ({ t: 'end', at: 'A', txn: 2 }),
  ];
  const leaf = (v: string): Write => ({ w: 'set', p: 'a.b', v });
  const other = (v: string): Write => ({ w: 'set', p: 'a.c', v });
  const whole = (v: string): Write => ({ w: 'set', p: 'a', v: { b: v } });
  const gone = (): Write => ({ w: 'delete', p: 'a' });
  const flat = (v: string): Write => ({ w: 'set', p: 'a', v });
  const cell =
    (id: string) =>
    (v: string): Write => ({ w: 'cell', id, f: 't', v });
  const push = (v: string): Write => ({ w: 'push', id: '3', v });
  const cut = (): Write => ({ w: 'cut', id: '1' });
  const back = (v: string): Write => ({ w: 'push', id: '1', v });
  const archive = (id: string) => (): Write => ({ w: 'archive', id });
  const rows: Rec = {
    rows: [
      { id: '1', t: 't1' },
      { id: '2', t: 't2' },
    ],
  };
  const arrays = [
    by('A', cell('1'), 1),
    by('A', cut, 1),
    by('A', push, 1),
    by('A', cell('3'), 2),
    by('A', cell('1')),
    by('A', cell('2')),
    by('A', cell('3')),
    by('A', cut),
    by('B', cell('1')),
    by('B', cut),
    by('B', (v) => ({ w: 'first', id: '9', v })),
    ...ends,
  ];
  return [
    {
      name: 'one record',
      setup: { keyed: false, start: { a: { b: 'b0', c: 'c0' } } },
      size: 4,
      acts: [
        by('A', leaf, 1),
        by('A', whole, 1),
        by('A', gone, 1),
        by('A', leaf, 2),
        by('A', gone, 2),
        by('A', leaf),
        by('A', other),
        by('A', whole),
        by('A', gone),
        by('B', leaf),
        by('B', gone),
        ...ends,
      ],
    },
    {
      name: 'keyed rows',
      setup: { keyed: true, start: rows },
      size: 4,
      acts: arrays,
    },
    {
      name: 'rows with no key',
      setup: { keyed: false, start: rows },
      size: 4,
      acts: arrays,
    },
    {
      name: 'a row put back under its key',
      setup: { keyed: true, start: rows },
      size: 4,
      acts: [
        by('A', cut, 1),
        by('A', back, 1),
        by('A', cell('1'), 1),
        by('A', cut, 2),
        by('A', back, 2),
        by('A', cell('1'), 2),
        by('A', cut),
        by('A', back),
        by('A', cell('1')),
        by('B', cell('1')),
        by('B', cut),
        ...ends,
      ],
    },
    {
      name: 'rows put elsewhere',
      setup: { keyed: true, start: rows },
      size: 4,
      acts: [
        by('A', archive('1'), 1),
        by('A', archive('2'), 1),
        by('A', push, 1),
        by('A', archive('1'), 2),
        by('A', push, 2),
        by('A', archive('1')),
        by('A', archive('2')),
        by('A', archive('3')),
        by('A', cell('2')),
        by('B', cell('1')),
        by('B', archive('2')),
        ...ends,
      ],
    },
    {
      name: 'a record replaced by a leaf',
      setup: { keyed: false, start: { a: { b: 'b0', c: 'c0' } } },
      size: 4,
      acts: [
        by('A', leaf, 1),
        by('A', whole, 1),
        by('A', flat, 1),
        by('A', leaf, 2),
        by('A', whole, 2),
        by('A', flat, 2),
        by('A', leaf),
        by('A', whole),
        by('A', flat),
        by('B', leaf),
        by('B', flat),
        ...ends,
      ],
    },
    {
      name: 'rows given another key',
      setup: {
        keyed: true,
        start: { rows: (MARKED['rows'] as readonly Val[]).slice(0, 2) },
      },
      size: 4,
      acts: [
        ...[1, 2, undefined].flatMap((txn) => [
          by('A', key('1', '5'), txn),
          by('A', key('2', '1'), txn),
          by('A', cell('1'), txn),
          by('A', cell('5'), txn),
          (i: number): Act => ({
            t: 'write',
            at: 'A',
            txn,
            w: { w: 'push', id: '1', v: `v${i}`, m: `m${i}` },
          }),
        ]),
        by('B', cell('1')),
        by('B', cut),
        ...ends,
      ],
    },
  ];
})();

/** Every history of `size` acts, each ended both ways; one that repeats a shorter one is left out. */
export const every = (
  k: (typeof SMALL)[number],
  rules: Rules = RULES,
  enough: Enough = () => false,
  first = 0,
  size = k.size,
): Tally => {
  const out = tally();
  let at = -1;
  const walk = (acts: readonly Act[]): void => {
    if (enough(out)) return;
    if (acts.length === size) {
      if (!acts.some((a) => a.t === 'write' && a.txn !== undefined)) return;
      for (const how of ['end', 'abort'] as const) {
        at++;
        if (at < first || enough(out)) continue;
        const now = random(at)() < 0.5;
        const one = now ? acts.map(atOnce) : acts;
        add(out, one, { setup: k.setup, how }, rules);
      }
      return;
    }
    for (const make of k.acts) walk([...acts, make(acts.length)]);
  };
  walk([]);
  return out;
};

// ── the tests' own words ────────────────────────────────────────────────────

/** A short way to tell a history over a document of its own. */
export class Scene {
  readonly w: World;
  constructor(
    start: Rec,
    keyed = false,
    rules: Rules = RULES,
    peers: 2 | 3 = 2,
  ) {
    this.w = new World(rules, { keyed, start, peers });
  }
  act(...acts: readonly Act[]): this {
    this.w.run(acts);
    return this;
  }
  /** A write of A, in a transaction or plain. */
  a(w: Write, txn?: number): this {
    return this.act({ t: 'write', at: 'A', w, txn });
  }
  /** A write of B that reaches A. */
  b(w: Write): this {
    return this.act({ t: 'write', at: 'B', w }).pass('B', 'A');
  }
  pass(from: Who, at: Who): this {
    this.w.pass(from, at);
    return this;
  }
  end(...txns: number[]): this {
    return this.act(...txns.map((txn): Act => ({ t: 'end', at: 'A', txn })));
  }
  abort(...txns: number[]): this {
    return this.act(...txns.map((txn): Act => ({ t: 'abort', at: 'A', txn })));
  }
  deliver(): this {
    this.w.deliver();
    return this;
  }
  docs(): [Rec, Rec] {
    return [this.w.doc('A'), this.w.doc('B')];
  }
  live(path: string): string {
    const live = this.w.at('A').regs.live(path.split('.'));
    return live.map((s) => s.o).join('');
  }
  /** What A sent: kind, path, prev, next, epoch, the origins it cites. */
  sent(): unknown[] {
    return this.w
      .at('A')
      .sent.map(({ env }) =>
        env.ops.map((op) => [
          op.kind,
          op.path.join('.'),
          op.prev === ABSENT ? '-' : op.prev,
          op.next === ABSENT ? '-' : op.next,
          op.epoch,
          op.cites.map((c) => c.o).join(''),
        ]),
      );
  }
  lost(): number {
    return this.w.at('A').lost.length;
  }
  /** Everything ends and is delivered, and the promises speak. */
  faults(how: 'end' | 'abort' = 'end'): string[] {
    return [...this.w.close(how).faults];
  }
}
export const set = (p: string, v: Val): Write => ({ w: 'set', p, v });
export const cell = (id: Val, f: string, v: Val): Write => ({
  w: 'cell',
  id,
  f,
  v,
});
/** The whole array written, as a function of the one shown. */
export const all = (to: (rows: readonly Rec[]) => readonly Val[]): Write => ({
  w: 'do',
  path: ['rows'],
  to: (doc) => ({ ...doc, rows: to(doc['rows'] as readonly Rec[]) }),
});
/** The field of a row that is told by its place alone. */
export const nth = (i: number, f: string, v: Val): Write => ({
  w: 'do',
  path: ['rows', i, f],
  to: (doc) => ({
    ...doc,
    rows: (doc['rows'] as readonly Rec[]).map((r, j) =>
      j === i ? { ...r, [f]: v } : r,
    ),
  }),
});
export const row = (id: Val, t: Val, more: Rec = {}): Rec => ({
  id,
  t,
  ...more,
});
export const both = (doc: Rec): [Rec, Rec] => [doc, doc];

export const faultsOf = (t: Tally): Record<string, string> =>
  Object.fromEntries(
    [...t.faults].map(([f, { n, example }]) => [f, `${n}: ${example}`]),
  );
