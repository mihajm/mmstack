import { mergeSlot } from './fork-edits';
import { isRecord, structEq } from './predicates';
import {
  ABSENT,
  type At,
  Book,
  Draft,
  type Edit,
  followed,
  Follower,
  type Identity,
  type Insert,
  isContainer,
  isList,
  isThere,
  type Move,
  movedRows,
  Order,
  type Others,
  overwrites,
  type Path,
  pathOf,
  plainOf,
  Reading,
  recordOf,
  registerOf,
  registersOf,
  renamedIn,
  type RowAt,
  type Step,
  takesOut,
  target,
  toldBy,
  Way,
  work,
} from './txn-hold-tree';

// What a document holds back while transactions are open on it.
//
// A write of an open transaction is shown and not sent. It is kept as the change its author made (a
// field set, a row put in, moved or taken out), and shown on top of what the document has settled,
// so what comes in from others stays visible around it. When the transaction ends well its changes
// are published together, each as far as its place is still there; when it aborts they are dropped,
// and nothing was ever sent.
//
// A plain write goes out at once, as its own change. Where it is made in something that only an open
// transaction provides, it waits for that transaction, and falls with it. A transaction made in what
// another one provides waits for that one's end too.
//
// A write that gives a row of a list another key, or a value of a record another name, together with
// what others hold in it, takes hold of that list, or record: until it is published every write in
// there waits for it, an ordinary edit of any row too, and falls with it at an abort.
//
// What a user of the document has to be told is in `takeLost`: every change that was dropped or
// had no place left when it was published.

export type Txn = unknown;

/** What the caller knows of what an author had seen. The hold only hands such views around. */
export type Views<V> = {
  /** The view, and in it nothing from the first write on that `until` does not hold either. */
  readonly limit: (view: V, until: V) => V;
  /** One view for two changes that are sent as one: the earlier of the two. */
  readonly joined: (a: V, b: V) => V;
  /** The view of a change made now in what is sent under `path`. */
  readonly made: (view: V, path: Path) => V;
};
/** A place by keys; a row by its key, or by its index then where no key tells it. */
export type LostPath = readonly (string | number | { readonly key: unknown })[];
export type Lost = {
  readonly txn: Txn | null;
  /** Which write it was: what `write` returned. */
  readonly write: number;
  readonly path: LostPath;
  /**
   * `gone`: its place was not there any more. `undone`: a later write put something below what it had
   * taken out, or replaced. `dropped`: it was made in what an aborted transaction had written.
   */
  readonly why: 'gone' | 'undone' | 'dropped';
};
export type Publishing<V> = {
  /** The settled document with the changes in it. */
  readonly base: unknown;
  readonly changes: readonly { readonly path: Path; readonly view: V }[];
  /** What the authors of the changes at, above and below a path had seen, as one view. */
  readonly viewAt: (path: Path) => V;
};
export type MergeRow = (
  ancestor: unknown,
  mine: unknown,
  theirs: unknown,
) => unknown;
export type HoldOptions<V> = {
  readonly views: Views<V>;
  /** What tells the rows of the array at a path apart; the same function each time. */
  readonly identityAt: (path: Path) => Identity | undefined;
  /** Merges a keyed row of the list at a path that two sides changed. Without one, field by field. */
  readonly itemAt?: (path: Path) => MergeRow | undefined;
  /** A keyed row of the list at a path that is not there any more, as it was there last, if known. */
  readonly lastRow?: (path: Path, key: unknown) => unknown;
  /**
   * Whether a write made now is made under a view that lacks something written in a row of the settled
   * list at a path, or at `inner` in that row. Without it a view lacks only what was hidden.
   */
  readonly isUnmet?: (path: Path, row: number, inner: Path) => boolean;
  /** Sends the changes, and returns the settled document after that. It must not throw. */
  readonly publish: (publishing: Publishing<V>) => unknown;
};
export type HoldWrite<V> = {
  readonly txn: Txn | null;
  /** The whole document as written, and the node that was written in it, rows by index. */
  readonly doc: unknown;
  readonly path: readonly PropertyKey[];
  readonly view: V;
  /** For a view taken earlier: what `hidden` returned then. */
  readonly hidden?: Seen<V>;
};

/** Views by the path they are of; a path meets those above and below it. */
export class Seen<V> {
  private readonly kids = new Map<string, Seen<V>>();
  private self?: V;
  private all?: V;
  constructor(private readonly joined: (a: V, b: V) => V) {}

  private join(a: V | undefined, b: V | undefined): V | undefined {
    if (a === undefined || b === undefined) return a ?? b;
    return this.joined(a, b);
  }
  add(path: Path, view: V): void {
    this.all = this.join(this.all, view);
    const end = path.reduce<Seen<V>>((at, k) => {
      let next = at.kids.get(k);
      if (!next) at.kids.set(k, (next = new Seen(this.joined)));
      next.all = this.join(next.all, view);
      return next;
    }, this);
    end.self = this.join(end.self, view);
  }
  at(path: Path): V | undefined {
    let out: V | undefined;
    let at: Seen<V> | undefined = this as Seen<V>;
    for (const k of path) {
      out = this.join(out, at.self);
      at = at.kids.get(k);
      if (!at) return out;
    }
    return this.join(out, at.all);
  }
}

/** A keyed row as the settled document had it last, and as the author of a change in it had it. */
type RowBack = {
  readonly at: At;
  readonly key: unknown;
  readonly name: number;
  readonly v: unknown;
  readonly order: Order;
  readonly n: number;
  readonly made: unknown;
};
type Change<V> = {
  readonly id: number;
  readonly write: number;
  /** Its place among the held ones. */
  seq: number;
  /** null for a plain write. */
  readonly txn: Txn | null;
  /** A plain write that waits: for these, dropped with any of them. */
  rides?: readonly Txn[];
  /** Others it falls with: those that held something where it gives another key, or name. */
  readonly needs?: readonly Txn[];
  edit: Edit;
  readonly view: V;
  /** What was seen before the first write of a peer that this change hides. */
  hides?: V;
  row?: RowBack;
  /**
   * The row as it was under the changes its author sees in it, where a function merges such rows: what
   * those had replaced, and else what was settled.
   */
  known?: unknown;
  /** The same as if no row its author sees had been put in there: for where that one does not go out first. */
  readonly unput?: unknown;
  /**
   * Of a removal in a row of a list: what was settled there, or what its author was shown where only
   * that is known.
   */
  readonly tookOut?: unknown;
  /** Of such a one: whether a peer wrote in there and its author had not seen it. A move is no such write. */
  isUnseen?: boolean;
  /** Of a row put in under a key that was there before: how it was last. */
  readonly formerly?: unknown;
  /** Of one a peer wrote under, or under what it lies over: how the place was before that. */
  before?: unknown;
  /** The held changes its author did not see. */
  readonly blind: ReadonlySet<Change<V>>;
  place: At;
};

/** A document with changes made on it one after another, on their way out. */
type Going<V> = {
  readonly tree: Draft;
  /** What was put back, or has no place any more: rows, and the containers of renames. */
  readonly back: Set<unknown>;
  /** The removals of rows that were left out. */
  readonly left: Change<V>[];
  /** All that goes out together. */
  readonly all: readonly Change<V>[];
  /** Edits in a row that went out with the one that put the row in. */
  readonly folded: Set<Change<V>>;
};

/** The held changes by the place of their target. */
class Spot<V> {
  readonly held = new Set<Change<V>>();
  /** Those that give a row, or a value, in here another key, in order. */
  readonly renames = new Set<Change<V>>();
  /** The last of these. */
  renamed?: Change<V>;
  private readonly keys = new Map<string, Spot<V>>();
  private readonly rows = new Map<unknown, Spot<V>>();
  private readonly names = new Map<number, Spot<V>>();

  kid(step: Step, make: boolean): Spot<V> | undefined {
    if (typeof step === 'string') return this.one(this.keys, step, make);
    return 'key' in step
      ? this.one(this.rows, step.key, make)
      : this.one(this.names, step.name, make);
  }
  private one<K>(
    of: Map<K, Spot<V>>,
    k: K,
    make: boolean,
  ): Spot<V> | undefined {
    const at = of.get(k);
    if (at || !make) return at;
    const next = new Spot<V>();
    of.set(k, next);
    return next;
  }
  /** Those on the way down to a place, by how many steps down they are; the place is the last. */
  way(at: At): Spot<V>[] {
    const out: Spot<V>[] = [this];
    for (const step of at) {
      work.steps++;
      const next = out[out.length - 1].kid(step, false);
      if (!next) break;
      out.push(next);
    }
    return out;
  }
  get(at: At): Spot<V> | undefined {
    return this.way(at)[at.length];
  }
  make(at: At): Spot<V> {
    return at.reduce<Spot<V>>((s, k) => s.kid(k, true) as Spot<V>, this);
  }
  put(c: Change<V>, holder?: At): void {
    this.make(c.place).held.add(c);
    if (!holder) return;
    const at = this.make(holder);
    at.renames.add(c);
    at.renamed = c;
  }
  drop(c: Change<V>, holder?: At): void {
    this.get(c.place)?.held.delete(c);
    const at = holder && this.get(holder);
    if (!at) return;
    at.renames.delete(c);
    if (at.renamed === c) at.renamed = [...at.renames].pop();
  }
  *within(): Generator<Change<V>> {
    work.steps++;
    yield* this.held;
    for (const of of [this.keys, this.rows, this.names])
      for (const kid of of.values()) yield* kid.within();
  }
}

const sameList = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
const isRow = (s: Step | undefined): s is RowAt =>
  s !== undefined && typeof s !== 'string';
const bySeq = <V>(a: Change<V>, b: Change<V>): number => a.seq - b.seq;

/** The changes held for one document, and what the document shows with them. */
export class TxnHold<V> {
  private readonly book: Book;
  private readonly follower: Follower;
  private base: unknown;
  private view: unknown;
  private held = new Set<Change<V>>();
  private spots = new Spot<V>();
  /** The held changes that had no place when the document was drawn last. */
  private loose = new Set<Change<V>>();
  private unseen: ReadonlySet<Change<V>> | undefined;
  private waiting = new Set<Change<V>>();
  private renames = new Set<Change<V>>();
  private readonly counts = new Map<Txn, number>();
  private readonly drafts = new Map<Change<V>, Draft>();
  private readonly open = new Set<Txn>();
  private owed: Txn[] = [];
  /** What is told once the transaction it is of has ended well. */
  private later: Lost[] = [];
  private lost: Lost[] = [];
  private last = 0;
  private writes = 0;
  private lastWaiting = 0;

  constructor(
    base: unknown,
    private readonly opt: HoldOptions<V>,
  ) {
    this.book = new Book(opt.identityAt);
    this.follower = new Follower(this.book);
    this.base = this.view = base;
  }

  // ── what is asked of it ──

  /** What the document shows. */
  shown(): unknown {
    return this.view;
  }
  settled(): unknown {
    return this.base;
  }
  isEmpty(): boolean {
    return !this.held.size;
  }
  /** Whether an open transaction holds a write back. */
  holding(): boolean {
    for (const t of this.open) if (this.counts.get(t)) return true;
    return false;
  }
  /** Whether something is ready to be published and is not yet. */
  behind(): boolean {
    if (this.owed.length) return true;
    for (const c of this.waiting) if (!c.rides?.length) return true;
    return false;
  }
  /** Whether a plain write waits, of the last one made. */
  isWaiting(write: number): boolean {
    return this.lastWaiting === write;
  }
  /** The writes that can still be told as lost. */
  writesKept(): ReadonlySet<number> {
    const out = new Set(this.later.map((l) => l.write));
    for (const c of this.held) out.add(c.write);
    return out;
  }
  /** The changes that were lost since it was asked last. */
  takeLost(): readonly Lost[] {
    return this.lost.splice(0);
  }
  /** What is hidden now, to keep with a view that a later write is made under. */
  hidden(): Seen<V> {
    const out = new Seen(this.opt.views.joined);
    for (const c of this.held)
      if (c.hides !== undefined)
        for (const path of registersOf(c.edit)) out.add(path, c.hides);
    return out;
  }

  // ── what happens to it ──

  /**
   * A write made on the document as it is shown, after `settle`. With nothing held only that of a
   * transaction is given here. Returns its number, for `takeLost`.
   */
  write({
    txn,
    doc,
    path,
    view,
    hidden = this.hidden(),
  }: HoldWrite<V>): number {
    const write = ++this.writes;
    if (txn !== null) this.open.add(txn);
    const others = this.othersOf(txn);
    const read = new Reading(this.book, others, this.view, doc, path);
    const { edits, needs } = this.renaming(read.edits, txn);
    const { limit, made, joined } = this.opt.views;
    const views = edits.map((e) => {
      const paths = registersOf(e);
      const seen = paths.reduce((v, at) => {
        const until = hidden.at(at);
        return until === undefined ? v : limit(v, until);
      }, view);
      return paths.map((at) => made(seen, at)).reduce(joined);
    });
    if (!edits.length) return write;
    let drawn: readonly Change<V>[] | undefined;
    if (txn === null) this.plain(write, edits, views, needs);
    else drawn = this.hold(txn, write, edits, views, needs);
    this.release();
    if (drawn && read.asWritten && this.held.size) {
      this.view = doc;
      for (const c of drawn) {
        this.spots.drop(c);
        this.index(c);
      }
    } else this.redraw();
    return write;
  }

  /** The settled document changed under it; `before` is what was seen just before that. */
  rebase(base: unknown, before: V): void {
    const from = this.base;
    this.base = base;
    if (!this.held.size) {
      this.view = base;
      return;
    }
    this.follow(from);
    const moves = new Map<string, ReadonlySet<number>>();
    for (const c of this.held)
      if (
        (c.hides === undefined || (takesOut(c.edit) && !c.isUnseen)) &&
        this.isHidden(c.edit, from, moves)
      ) {
        if (c.hides === undefined)
          c.before = plainOf(this.book.node(from, this.placeIn(c.edit)));
        c.hides ??= before;
        c.isUnseen = true;
      }
    this.redraw();
  }
  /** Takes back that a peer wrote under a change where the settled document has nothing of it any more. */
  forgetGone(): void {
    for (const c of this.held) {
      if (!('before' in c)) continue;
      const is = plainOf(this.book.node(this.base, this.placeIn(c.edit)));
      if (!structEq(is, c.before)) continue;
      delete c.before;
      delete c.hides;
      c.isUnseen = false;
    }
  }
  /** The place of an edit in the settled document. */
  private placeIn(e: Edit): At {
    return e.k === 'insert' ? this.newPlace(e) : target(e);
  }

  endWell(txn: Txn): void {
    this.open.delete(txn);
    if (
      this.counts.get(txn) ||
      this.later.some((l) => l.txn === txn && l.why === 'dropped')
    )
      this.owed.push(txn);
    this.tell((l) => l.txn === txn && l.why === 'undone');
  }

  abort(txn: Txn): void {
    this.open.delete(txn);
    for (const c of [...this.waiting])
      if (c.rides?.includes(txn)) {
        this.take(c);
        this.lose(this.lost, c, 'dropped');
      }
    for (const c of [...this.held]) if (c.txn === txn) this.take(c);
    this.later = this.later.filter((l) => l.txn !== txn);
    for (const c of [...this.held])
      if (c.txn !== null && c.needs?.includes(txn)) {
        this.take(c);
        // what the other one had put in is gone with it
        if (!takesOut(c.edit) || this.book.holds(this.base, c.edit.at))
          this.lose(this.later, c, 'dropped');
      }
    this.release();
    this.redraw();
  }

  /** Publishes what is owed: before each call that reads the document whole, or writes to it. */
  settle(): void {
    for (;;) {
      this.publishFree();
      const txn = this.nextOwed();
      if (txn === undefined) return;
      this.publishEnded(txn);
    }
  }

  /** The document goes: what is open is dropped, and what is owed is published. */
  destroy(): void {
    for (const txn of [...this.open]) this.abort(txn);
    this.settle();
    for (const c of [...this.held]) this.take(c);
    this.owed = [];
    this.later = [];
    this.redraw();
  }

  // ── the held changes ──

  private push(c: Change<V>): void {
    c.seq = ++this.last;
    this.held.add(c);
    if (c.txn === null) {
      this.waiting.add(c);
      this.lastWaiting = Math.max(this.lastWaiting, c.write);
    } else this.counts.set(c.txn, (this.counts.get(c.txn) ?? 0) + 1);
    if (renamedIn(c.edit)) this.renames.add(c);
    this.index(c);
  }
  private index(c: Change<V>): void {
    const holder = renamedIn(c.edit);
    c.place = this.placeOf(c);
    this.spots.put(c, holder && this.spot(holder));
  }
  private take(c: Change<V>): void {
    if (!this.held.delete(c)) return;
    this.waiting.delete(c);
    this.renames.delete(c);
    this.drafts.delete(c);
    const holder = renamedIn(c.edit);
    this.spots.drop(c, holder && this.spot(holder));
    if (c.txn === null) return;
    const left = (this.counts.get(c.txn) ?? 0) - 1;
    if (left) this.counts.set(c.txn, left);
    else this.counts.delete(c.txn);
  }
  private change(
    who: Pick<Change<V>, 'txn' | 'rides' | 'needs' | 'write'>,
    edit: Edit,
    view: V,
    blind: ReadonlySet<Change<V>>,
    over = this.over(edit),
  ): Change<V> {
    const row = this.rowOf(edit, who.txn);
    return {
      ...who,
      id: ++this.last,
      seq: 0,
      edit,
      view,
      blind,
      row,
      place: [],
      hides: this.hiddenBy(over),
      ...(row && {
        known: this.knownRow(row, blind, over),
        unput: this.knownRow(row, blind, over, true),
      }),
      ...this.beforeUnder(edit, over),
      ...(takesOut(edit) &&
        edit.at.some(isRow) && {
          tookOut: plainOf(
            [this.base, this.view]
              .map((doc) => this.book.node(doc, edit.at))
              .find(isThere),
          ),
          isUnseen:
            over.some((c) => c.hides !== undefined && c.edit.k !== 'move') ||
            this.isUnmet(edit.at),
        }),
      ...(edit.k === 'insert' && { formerly: this.formerRow(edit, over) }),
    };
  }
  /** What a removal finds where a peer had written nothing under what it lies over. */
  private beforeUnder(
    edit: Edit,
    over: readonly Change<V>[],
  ): Pick<Change<V>, 'before'> {
    const under = over.filter((c) => 'before' in c && !takesOut(c.edit));
    if (!takesOut(edit) || !under.length) return {};
    // of what one of them hides is not known how the place was before that
    if (over.some((c) => c.hides !== undefined && !('before' in c))) return {};
    const was = new Draft(this.base, this.book);
    for (const { edit: e, before: v } of [...under].reverse())
      if (e.k !== 'insert') {
        const at = target(e);
        was.apply(v === undefined ? { k: 'delete', at } : { k: 'set', at, v });
      }
    return { before: plainOf(this.book.node(was.done(), target(edit))) };
  }
  private knownRow(
    { at, key, made }: RowBack,
    blind: ReadonlySet<Change<V>>,
    over: readonly Change<V>[],
    isUnput = false,
  ): unknown {
    if (!this.opt.itemAt?.(pathOf(at))) return undefined;
    // an edit in a row its author put in is part of that row
    const isOwn = (c: Change<V>) => !blind.has(c) && this.isPut(c, at, key);
    if (!isUnput && [...this.held].some(isOwn)) return undefined;
    const p = this.spot([...at, { key }]);
    const inRow = this.spots.get(p)?.within() ?? [];
    let known = made;
    for (const c of [...new Set([...inRow, ...over])].sort(bySeq))
      if (c.known !== undefined && !blind.has(c) && isIn(c, at, key))
        known = this.laid(known, c, this.book.node(c.known, innerOf(c)));
    return known;
  }
  /** A row, as its author knew it, with what a change in it wrote. */
  private wrote(
    row: unknown,
    { edit, row: back }: Change<V>,
    at = (back as RowBack).at,
  ): unknown {
    const out = new Draft(row, this.book, [...registerOf(at), '*']);
    out.apply({ ...edit, at: edit.at.slice(at.length + 1) } as Edit);
    return out.done();
  }
  /** A row with `v`, which can be missing, at the place of a change in it. */
  private laid(row: unknown, c: Change<V>, v: unknown): unknown {
    const at = innerOf(c);
    const out = new Draft(row, this.book, this.pathOfRow(c));
    out.apply(
      isThere(v) ? { k: 'set', at, v: plainOf(v) } : { k: 'delete', at },
    );
    return out.done();
  }
  private pathOfRow({ row }: Change<V>): Path {
    return [...registerOf((row as RowBack).at), '*'];
  }
  private isUnmet(at: At): boolean {
    const n = at.findIndex(isRow);
    const list = this.book.node(this.base, at.slice(0, n));
    const row = isList(list)
      ? this.rowsAt(list, at.slice(0, n)).find(at[n] as RowAt)
      : -1;
    const [path, inner] = [at.slice(0, n), at.slice(n + 1)].map(pathOf);
    return row >= 0 && !!this.opt.isUnmet?.(path, row, inner);
  }
  private formerRow(e: Insert, over: readonly Change<V>[]): unknown {
    const key = this.keyOf(e);
    if (key === undefined) return undefined;
    // what a removal that is held took out is what was shown last
    const out = over.findLast(
      (c) =>
        c.edit.k === 'remove' &&
        Object.is(this.book.keyOf(c.tookOut, pathOf(e.at)), key),
    );
    return out ? out.tookOut : this.opt.lastRow?.(pathOf(e.at), key);
  }
  /** The changes that a new one comes over, or lies in. */
  private over(
    edit: Edit,
    p = this.spot(this.newPlace(edit)),
    way = this.spots.way(p),
  ): Change<V>[] {
    const above = way.slice(0, p.length).flatMap((s) => [...s.held]);
    return [...(overwrites(edit) ? above : []), ...this.insideOf(edit, p, way)];
  }
  /** What these hide is hidden under the new one too. */
  private hiddenBy(over: readonly Change<V>[]): V | undefined {
    return over
      .map((c) => c.hides)
      .reduce(
        (a, b) =>
          a === undefined || b === undefined
            ? (a ?? b)
            : this.opt.views.joined(a, b),
        undefined,
      );
  }
  private insideOf(edit: Edit, p: At, way: readonly Spot<V>[]): Change<V>[] {
    if (edit.k === 'rename') return [];
    const all = [...(way[p.length]?.within() ?? [])];
    return edit.k === 'move' ? all.filter((c) => this.isMove(c, p)) : all;
  }
  private behindOf(c: Change<V>): readonly Txn[] {
    return c.txn === null ? (c.rides ?? []) : [c.txn];
  }
  /** A plain write waits no longer for a transaction that holds nothing. */
  private release(): void {
    for (const c of this.waiting)
      if (!c.rides?.every((t) => this.counts.has(t)))
        c.rides = c.rides?.filter((t) => this.counts.has(t));
  }

  private lose(to: Lost[], c: Change<V>, why: Lost['why'], at?: At): void {
    for (const p of at ? [at] : toldBy(c.edit))
      to.push({
        txn: c.txn,
        write: c.write,
        path: this.told(p, c.edit),
        why,
      });
  }
  private tell(which: (l: Lost) => boolean): void {
    this.lost.push(...this.later.filter(which));
    this.later = this.later.filter((l) => !which(l));
  }
  private told(at: At, e: Edit): LostPath {
    const out: (string | number | { readonly key: unknown })[] = [];
    for (const [i, s] of at.entries()) {
      if (typeof s === 'string' || 'key' in s) {
        out.push(typeof s === 'string' ? s : { key: s.key });
        continue;
      }
      const list = this.book.node(this.view, at.slice(0, i));
      const n = isList(list) ? this.rowsAt(list, at.slice(0, i)).find(s) : -1;
      const key = e.k === 'insert' ? this.keyOf(e) : undefined;
      if (key !== undefined) out.push({ key });
      else if (n >= 0) out.push(n);
      else break;
    }
    return out;
  }

  // ── places ──

  private rowsAt(list: readonly unknown[], at: At) {
    return this.book.rows(list, pathOf(at));
  }
  private isPut({ edit }: Change<V>, at: At, key: unknown): boolean {
    return (
      edit.k === 'insert' &&
      sameAt(edit.at, at) &&
      Object.is(this.keyOf(edit), key)
    );
  }
  /** The key of the row a change puts in. */
  private keyOf(e: Insert): unknown {
    return this.book.keyOf(e.v, pathOf(e.at));
  }
  /** One address for one place: a row that is shown by its name, any other by its key. */
  private spot(at: At): At {
    if (!at.some(isRow)) return at;
    return at.map((s, i) => {
      if (!isRow(s)) return s;
      const list = this.book.node(this.view, at.slice(0, i));
      const rows = isList(list) ? this.rowsAt(list, at.slice(0, i)) : undefined;
      const n = rows?.find(s) ?? -1;
      if (rows && n >= 0) return { name: rows.names[n] };
      return 'key' in s ? { key: s.key } : s;
    });
  }
  /** Where the target of a change is. A row put in is at its key when another one took its place. */
  private placeOf({ edit }: Change<V>): At {
    const at = target(edit);
    if (edit.k !== 'insert' || this.book.node(this.view, at) !== undefined)
      return this.spot(at);
    return this.spot(this.newPlace(edit));
  }

  /** The held changes on the way to an address, in order, and how many steps down each is. */
  private onWay(at: At): { readonly c: Change<V>; readonly n: number }[] {
    this.seal();
    return this.spots
      .way(this.spot(at))
      .flatMap((s, n) => [...s.held].map((c) => ({ c, n })))
      .sort((a, b) => bySeq(a.c, b.c));
  }
  /** The last rename in each container on the way to a place. */
  private renamesOver(p: At): Change<V>[] {
    if (!this.renames.size) return [];
    return this.spots.way(p).flatMap((s) => s.renamed ?? []);
  }
  /** Whether the settled document, with some of the held changes on it, has a place. */
  private holdsThen(at: At, which: (c: Change<V>) => boolean): boolean {
    return isThere(this.wayWith(at, which).value());
  }
  /** What some of the held changes make of the settled document on the way to a place. */
  private wayWith(
    at: At,
    which: (c: Change<V>) => boolean,
    on = this.onWay(at),
  ): Way {
    const way = new Way(this.base, at, this.book);
    for (const { c, n } of on) if (which(c)) way.apply(c.edit, n);
    return way;
  }

  /**
   * The held changes the author of a write made now does not see. One that only a removal of another
   * transaction hides was seen: the same user made it.
   */
  private blind(): ReadonlySet<Change<V>> {
    if (this.unseen) return this.unseen;
    const out = new Set(this.loose);
    const done: Change<V>[] = [];
    for (const c of this.loose) {
      const alike = (h: Change<V>) =>
        h.txn === c.txn && sameList(h.rides ?? [], c.rides ?? []);
      if (done.some(alike)) continue;
      done.push(c);
      const draft = new Draft(this.base, this.book);
      for (const h of this.held) {
        const others = h.txn !== c.txn && !c.rides?.includes(h.txn);
        if (others && this.takesAway(draft, h.edit)) continue;
        if (draft.apply(h.edit) && alike(h)) out.delete(h);
      }
    }
    return (this.unseen = out);
  }
  /** A removal, or a leaf over what holds others. */
  private takesAway(draft: Draft, e: Edit): boolean {
    if (e.k !== 'set') return takesOut(e);
    return !isContainer(e.v) && isContainer(draft.node(e.at));
  }

  // ── a write is held (rules within one transaction) ──

  /** What is held of a write; nothing where the document has to be drawn anew to show it. */
  private hold(
    txn: Txn,
    write: number,
    edits: readonly Edit[],
    views: readonly V[],
    needs: readonly Txn[],
  ): readonly Change<V>[] | undefined {
    const pushed: Change<V>[] = [];
    const who = { txn, write, ...(needs.length && { needs }) };
    const blind = this.blind();
    let simple = !this.loose.size;
    const own = (c: Change<V>) => c.txn === txn || !!c.rides?.includes(txn);
    // a transaction has seen what it wrote; a plain write that waits for it is another matter
    const ends = (c: Change<V>) => blind.has(c) && c.txn === txn;
    const waits = (c: Change<V>) => blind.has(c) && own(c) && !ends(c);
    edits.forEach((edit, i) => {
      const p = this.spot(this.newPlace(edit));
      const way = this.spots.way(p);
      const over = this.over(edit, p, way);
      const kept = this.keptUnder(edit, way);
      const inside = this.insideOf(edit, p, way);
      const above = way.slice(0, p.length).flatMap((s) => [...s.held]);
      const added =
        overwrites(edit) &&
        inside.some((c) => own(c) && c.edit.k === 'insert' && this.isAt(c, p));
      const drops = (c: Change<V>): boolean => {
        if (!own(c) || waits(c) || kept(c)) return false;
        if (edit.k === 'move' || ends(c)) return true;
        if (edit.k === 'insert') return false;
        if (this.goesWith(c, edit, p) && !this.isAt(c, p)) return true;
        if (c.edit.k === 'remove' && edit.k !== 'remove') return false;
        return overwrites(c.edit) || added;
      };
      const puts = (c: Change<V>) =>
        (c.edit.k === 'insert' || c.edit.k === 'move') && this.isAt(c, p);
      let gone = inside.filter(drops);
      // an item with no key has no place but where it was put in
      if (added && edit.k === 'set') {
        const left = (c: Change<V>) => !gone.includes(c);
        if (!this.holdsThen(edit.at, left)) gone = gone.filter((c) => !puts(c));
      }
      if (!takesOut(edit))
        for (const c of above)
          if (ends(c) && !kept(c))
            if (takesOut(c.edit) || this.noPlace(c.edit, edit)) gone.push(c);
      // an edit in a row that was gone, which this puts there again, is an edit in this one
      const again = gone.filter((c) => ends(c) && this.isAgain(c, edit));
      for (const c of gone) {
        simple &&= overwrites(c.edit);
        this.take(c);
      }
      // what others have in there may stand on what goes, or be told by a row that comes or goes
      simple &&= !inside.some((c) => this.held.has(c));
      if (added && !this.holdsThen(edit.at, () => true)) return;
      const c = this.change(who, edit, views[i], blind, over);
      this.push(c);
      pushed.push(c);
      // what was not seen goes on top of the write
      if (edit.k !== 'move')
        for (const h of inside.sort(bySeq))
          if (again.includes(h) || (this.held.has(h) && waits(h) && !kept(h))) {
            this.take(h);
            this.push(h);
          }
    });
    return simple && !this.renames.size ? pushed : undefined;
  }
  /**
   * A row is put in where one was gone. The edits held in that one go on in this one, and are handed
   * back, where it holds what they were made on; where something else was written they are over, and
   * are named unless it is what they wrote.
   */
  private takeUp(put: Edit, blind: ReadonlySet<Change<V>>): Change<V>[] {
    if (put.k !== 'insert' || !blind.size) return [];
    const p = this.spot(this.newPlace(put));
    const inside = this.insideOf(put, p, this.spots.way(p)).filter(
      (h) => blind.has(h) && !this.isAt(h, p),
    );
    return inside.filter((h) => {
      if (this.isAgain(h, put)) return true;
      const wrote = h.edit.k === 'set' ? plainOf(h.edit.v) : undefined;
      if (!this.putHolds(h, put, wrote))
        this.lose(this.namesOf(h), h, 'undone');
      this.take(h);
      return false;
    });
  }
  /** Whether a row that is put in holds what a change in the row before it was made on. */
  private isAgain(h: Change<V>, put: Edit): boolean {
    if (put.k !== 'insert') return false;
    if (h.edit.k === 'insert') return true;
    if (!h.row) return false;
    const was = this.book.node(h.row.made, innerOf(h));
    return this.putHolds(h, put, plainOf(was));
  }
  /** Whether a row that is put in has a value at the place of a change in the row before it. */
  private putHolds(h: Change<V>, put: Edit, v: unknown): boolean {
    if (put.k !== 'insert' || !h.row || !overwrites(h.edit)) return false;
    return structEq(plainOf(this.book.node(put.v, innerOf(h))), v);
  }
  /** What a write leaves as it is: all that was held in its container before the last rename there. */
  private keptUnder(
    e: Edit,
    way: readonly Spot<V>[],
  ): (c: Change<V>) => boolean {
    const own = renamedIn(e)?.length;
    if (own === undefined && !this.renames.size) return () => false;
    const until = way.map((s, n) => (n === own ? Infinity : s.renamed?.seq));
    return (c) =>
      until.some(
        (seq, n) => seq !== undefined && c.seq <= seq && c.place.length >= n,
      );
  }
  /** What a write is at: a row put in is at its key. */
  private newPlace(e: Edit): At {
    const key = e.k === 'insert' ? this.keyOf(e) : undefined;
    return key === undefined ? target(e) : [...e.at, { key }];
  }
  private isAt(c: Change<V>, p: At): boolean {
    return c.place.length === p.length;
  }
  private isMove(c: Change<V>, p: At): boolean {
    return c.edit.k === 'move' && this.isAt(c, p);
  }
  /** What is in a list, or a record, that goes with it: a row put in there or moved, too. */
  private goesWith(c: Change<V>, e: Edit, p: At): boolean {
    return !this.isAt(c, p) || (c.edit.k === 'move' && takesOut(e));
  }

  // ── a plain write beside held ones ──

  private plain(
    write: number,
    edits: readonly Edit[],
    views: readonly V[],
    needs: readonly Txn[],
  ): void {
    const by = edits.map((e) => this.provider(e));
    const whole = this.asUnit(edits, by, needs);
    const blind = this.blind();
    const direct: Change<V>[] = [];
    const riders: Change<V>[] = [];
    const again: Change<V>[] = [];
    edits.forEach((edit, i) => {
      const rides = whole ?? by[i];
      const c = this.change({ txn: null, write }, edit, views[i], blind);
      if (rides.length && (whole || !takesOut(edit))) {
        riders.push({ ...c, rides });
        again.push(...this.takeUp(edit, blind));
        return;
      }
      const at = this.spot(edit.at);
      this.takeUp(edit, blind);
      this.standsOver(c, at, (h) => !blind.has(h));
      // what only a transaction provides is taken out of its value, and there is nothing to send
      if (!rides.length) {
        this.endRemovals(c, at);
        direct.push(c);
      }
      for (const h of this.above(edit, at))
        if (!blind.has(h)) this.takesIn(h, edit, at);
    });
    for (const c of riders) this.push(c);
    for (const h of again.sort(bySeq)) {
      this.take(h);
      this.push(h);
    }
    this.seal();
    this.publish(direct);
  }
  /** A write is one unit: where a part of it waits, all of it does, for all it needs. */
  private asUnit(
    edits: readonly Edit[],
    by: readonly (readonly Txn[])[],
    needs: readonly Txn[],
  ): readonly Txn[] | undefined {
    const all = () => [...new Set([...needs, ...by.flat()])];
    if (needs.length) return all();
    if (!edits.some((e, i) => by[i].length && !takesOut(e))) return undefined;
    return by.every((b) => sameList(b, by[0])) ? undefined : all();
  }
  /** Ends the older changes at and below what a change writes. */
  private standsOver(
    c: Change<V>,
    at: At,
    may: (h: Change<V>) => boolean,
  ): void {
    const { edit } = c;
    if (edit.k === 'rename') return;
    // a row put in that is shown is met by its name, and what is at its key and not shown by that
    const places = overwrites(edit)
      ? [at]
      : [
          this.placeOf(c),
          [...this.spot(edit.at), ...this.newPlace(edit).slice(edit.at.length)],
        ];
    for (const p of places)
      for (const h of [...(this.spots.get(p)?.within() ?? [])]) {
        if (!may(h)) continue;
        const goes =
          edit.k === 'move'
            ? this.isMove(h, p)
            : edit.k !== 'set' ||
              overwrites(h.edit) ||
              this.goesWith(h, edit, p);
        if (goes) this.take(h);
      }
  }
  /** The held changes whose value may lie above what a change writes. */
  private above(e: Edit, at: At): Change<V>[] {
    const n = at.length + (overwrites(e) ? 0 : 1);
    return this.spots
      .way(at)
      .slice(0, n)
      .flatMap((s) => [...s.held]);
  }

  /** A write that puts something below what an older change took out ends that change. */
  private endRemovals(w: Change<V>, at: At, ending?: Txn): void {
    if (takesOut(w.edit) || w.edit.k === 'move') return;
    const since = (c: Change<V>) =>
      [...(this.spots.get(c.place)?.held ?? [])].some(
        (h) => h.id > c.id && h.txn === c.txn && !takesOut(h.edit),
      );
    for (const c of this.above(w.edit, at)) {
      if (!takesOut(c.edit) && !this.noPlace(c.edit, w.edit)) continue;
      if (c.id >= w.id || w.blind.has(c) || since(c)) continue;
      if (c.txn === null ? c.write === w.write : c.txn === w.txn) continue;
      // one that is published with it is under what is published after it
      if (c.txn !== null && c.txn === ending) continue;
      this.take(c);
      this.lose(this.namesOf(c), c, 'undone');
    }
  }
  private namesOf(c: Change<V>): Lost[] {
    return c.txn !== null && this.open.has(c.txn) ? this.later : this.lost;
  }
  /** Whether a value put in has no place for a change in it, as a leaf over a record. */
  private noPlace(over: Edit, e: Edit): boolean {
    if (over.k !== 'set') return false;
    const step = e.at[over.at.length];
    if (step === undefined) return !overwrites(e) && !isList(over.v);
    return typeof step === 'string' ? !isRecord(over.v) : !isList(over.v);
  }

  /** The value of a held change takes in what is written below it; whether it changed. */
  private takesIn(c: Change<V>, e: Edit, p: At): boolean {
    if (c.edit.k !== 'set' && c.edit.k !== 'insert') return false;
    const at = target(c.edit);
    const inner = { ...e, at: e.at.slice(at.length) } as Edit;
    let draft = this.drafts.get(c);
    if (!draft) {
      const path = at.map((s) => (typeof s === 'string' ? s : '*'));
      draft = new Draft(c.edit.v, this.book, path);
      this.drafts.set(c, draft);
    }
    if (draft.apply(inner)) return true;
    if (takesOut(e) || e.k === 'move') return false;
    // where its transaction has put something there itself since, that takes the write in
    const since = this.spots
      .way(p)
      .slice(c.place.length + 1)
      .some((s) =>
        [...s.held].some(
          (h) =>
            h.id > c.id &&
            h.txn === c.txn &&
            (h.edit.k === 'set' || h.edit.k === 'insert'),
        ),
      );
    return !since && this.putAlone(c, draft, at, inner);
  }
  /** Puts a write into a value that lacks the way to it, with an empty record for each step. */
  private putAlone(c: Change<V>, draft: Draft, at: At, e: Edit): boolean {
    const way = this.wayTo(draft, e);
    if (!way || !draft.apply(way.put)) return false;
    if (way.isOver && c.txn !== null)
      this.lose(this.namesOf(c), c, 'undone', [...at, ...way.put.at]);
    return true;
  }
  /** What puts a write where a value lacks the way to it, and whether it is over something. */
  private wayTo(
    draft: Draft,
    e: Edit,
  ): { readonly put: Edit; readonly isOver: boolean } | undefined {
    if (e.k !== 'set' && e.k !== 'insert') return undefined;
    const way = e.k === 'set' ? e.at.slice(0, -1) : e.at;
    const fits = (n: number) => {
      const has = draft.node(way.slice(0, n));
      return typeof e.at[n] === 'string' ? isRecord(has) : isList(has);
    };
    const n = way.findIndex((_, i) => !fits(i + 1)) + 1;
    const rest = e.at.slice(n);
    const at = way.slice(0, n);
    const has = draft.node(at);
    if (!n || has === undefined || rest.some(isRow)) return undefined;
    const v = rest.reduceRight<unknown>(
      (inner, k) => recordOf(k as string, inner),
      e.k === 'set' ? e.v : [e.v],
    );
    return { put: { k: 'set', at, v }, isOver: has !== ABSENT };
  }
  private seal(): void {
    for (const [c, draft] of this.drafts)
      if (c.edit.k === 'set' || c.edit.k === 'insert')
        c.edit = { ...c.edit, v: draft.done(c.edit.v) };
    this.drafts.clear();
  }

  // ── what a change needs of others ──

  private provider(e: Edit, c?: Change<V>): readonly Txn[] {
    const giver = this.giver(e, c);
    return giver ? this.behindOf(giver) : [];
  }
  /**
   * The held change that gives a change what it is made in, or to, where neither the settled document
   * nor the work of its own author has it. Of several, the last: that is what its author saw.
   */
  private giver(e: Edit, c?: Change<V>): Change<V> | undefined {
    const goal = placeAsked(e);
    const own = (h: Change<V>) =>
      h.txn === (c ? c.txn : undefined) &&
      (h.txn !== null || h.write === c?.write);
    const before = c?.seq ?? Infinity;
    const way = this.onWay(goal).filter(({ c: h }) => h.seq < before);
    if (!way.length) return undefined;
    const has = (w: Way, inside: boolean): boolean => {
      const v = w.value(goal.length - Number(inside));
      if (!inside) return isThere(v);
      return isRow(goal[goal.length - 1]) ? isList(v) : isRecord(v);
    };
    const isNew = e.k === 'insert';
    const mine = this.wayWith(goal, own, way);
    if (has(mine, isNew)) return undefined;
    const inside =
      isNew ||
      !has(
        this.wayWith(goal, () => true, way),
        false,
      );
    if (has(mine, inside)) return undefined;
    const tree = new Way(this.base, goal, this.book);
    let was = has(tree, inside);
    let by: Change<V> | undefined;
    for (const { c: h, n } of way) {
      if (!tree.apply(h.edit, n)) continue;
      const now = has(tree, inside);
      if (now && !was) by = h;
      was = now;
    }
    return was ? by : undefined;
  }

  // ── rows, and values, that get another key ──

  /**
   * Tells the writes that give a row another key, and what a write needs of others: such a one all
   * that hold something in, at or around its container, and any other what such a one before it
   * needs, and the one that is of.
   */
  private renaming(
    read: readonly Edit[],
    txn: Txn | null,
  ): { readonly edits: readonly Edit[]; readonly needs: readonly Txn[] } {
    const needs = new Set<Txn>();
    const asked = new Set<unknown>();
    const once = (of: unknown): boolean => !asked.has(of) && !!asked.add(of);
    const add = (c: Change<V>): void => {
      if (once(c))
        for (const t of [...this.behindOf(c), ...(c.needs ?? [])])
          if (t !== txn) needs.add(t);
    };
    const edits = read.map((e) => this.rekeying(e));
    for (const e of edits) {
      const holder = renamedIn(e);
      if (holder) {
        const at = this.spots.make(this.spot(holder));
        if (once(at)) {
          for (const c of at.within()) add(c);
        }
      }
      this.renamesOver(this.spot(target(e))).forEach(add);
    }
    return { edits, needs: [...needs] };
  }
  /** A write in a row, told by the key it gives the row where that is another one. */
  private rekeying(e: Edit): Edit {
    const i = e.at.findLastIndex(isRow);
    if (e.k !== 'set' || i < 0 || i === e.at.length - 1) return e;
    const path = pathOf(e.at.slice(0, i));
    const row = this.book.node(this.view, e.at.slice(0, i + 1));
    const was = this.book.keyOf(row, path);
    if (was === undefined || !this.book.holds(this.view, e.at)) return e;
    const next = new Draft(row, this.book, [...path, '*']);
    next.apply({ ...e, at: e.at.slice(i + 1) });
    const key = this.book.keyOf(next.done(), path);
    return Object.is(was, key) ? e : { ...e, rekeys: { key } };
  }
  private othersOf(txn: Txn | null): Others {
    let clean: Draft | undefined;
    return {
      without: (at) => {
        const p = this.spot(at);
        // under another name what others hold is not at its place
        if (!this.othersIn(p, txn).length && !this.renamesOver(p).length)
          return undefined;
        clean ??= this.ownWork(txn);
        return { v: clean.node(at) };
      },
      isSince: (at, { name }) => {
        if (!this.renames.size || !this.spots.get(this.spot(at))?.renames.size)
          return false;
        const list = this.book.node(this.base, at);
        return isList(list) && this.rowsAt(list, at).find({ name }) < 0;
      },
    };
  }
  /** What a transaction alone makes of the settled document, with the way to it where that lacks. */
  private ownWork(txn: Txn | null): Draft {
    const out = new Draft(this.base, this.book);
    if (txn === null) return out;
    for (const { txn: of, edit } of this.held)
      if (of === txn && !out.apply(edit)) {
        const way = this.wayTo(out, edit);
        if (way) out.apply(way.put);
      }
    return out;
  }
  /** What the author of a write sees of others in, at, or around a place: no moves. */
  private othersIn(p: At, txn: Txn | null): Change<V>[] {
    const unseen = this.blind();
    const way = this.spots.way(p);
    const around = way.slice(0, p.length).flatMap((s) => [...s.held]);
    const inside = [...(way[p.length]?.within() ?? [])];
    return [...around.filter((c) => !takesOut(c.edit)), ...inside].filter(
      (c) =>
        (txn === null || c.txn !== txn) &&
        !unseen.has(c) &&
        c.edit.k !== 'move',
    );
  }
  // ── what is owed ──

  private publishFree(): void {
    const free = [...this.waiting].filter((c) => !c.rides?.length).sort(bySeq);
    if (!free.length) return;
    for (const c of free) this.take(c);
    this.seal();
    this.publish(free);
    this.release();
    this.redraw();
  }

  /**
   * The next transaction to publish: one that waits for no other. Of two that ended inside each other
   * the first to end goes first; one that only waits for such two goes after them.
   */
  private nextOwed(): Txn | undefined {
    if (!this.owed.length) return undefined;
    const waits = new Map<Txn, Set<Txn>>();
    const wait = (txn: Txn, list: readonly Txn[] = []): void => {
      const of = waits.get(txn) ?? new Set();
      waits.set(txn, of);
      for (const t of list) if (t !== txn) of.add(t);
    };
    for (const { txn, needs } of this.held)
      if (txn !== null)
        wait(
          txn,
          needs?.filter((t) => this.open.has(t) || this.owed.includes(t)),
        );
    for (const c of this.held)
      if (c.txn !== null) wait(c.txn, this.provider(c.edit, c));
    const all = (txn: Txn): Set<Txn> => {
      const met = new Set(waits.get(txn));
      for (const t of met) waits.get(t)?.forEach((u) => met.add(u));
      return met;
    };
    const ready = this.owed.filter(
      (t) => ![...all(t)].some((u) => this.open.has(u)),
    );
    return (
      ready.find((t) => !waits.get(t)?.size) ?? ready.find((t) => all(t).has(t))
    );
  }

  private publishEnded(txn: Txn): void {
    this.owed = this.owed.filter((t) => t !== txn);
    this.tell((l) => l.txn === txn && l.why === 'dropped');
    const first = this.neededRiders(txn);
    const mine = [...this.held].filter(
      (c) => c.txn === txn || (c.txn === null && first.has(c.write)),
    );
    const going = this.going(mine);
    const { tree } = going;
    const by = mine.filter((c) => {
      if (this.putOn(going, c)) return true;
      if (renamedIn(c.edit)) this.fallWith(c, mine);
      if (this.isMoot(tree, c.edit) && !this.isGiven(c)) return false;
      if (c.edit.k === 'move' && this.isOut(c)) return false;
      this.lose(this.lost, c, 'gone');
      return false;
    });
    // a plain write that waits for another one as well goes on waiting for that one
    for (const c of this.waiting)
      if (c.rides && c.rides.length > 1 && c.rides.includes(txn))
        c.rides = c.rides.filter((t) => t !== txn);
    const riders = [...this.waiting]
      .filter((c) => c.rides?.includes(txn) && !first.has(c.write))
      .sort(bySeq);
    this.standOver(by, txn);
    const taken = this.standOver(riders, txn);
    // one with no place but in what the next transaction has put there goes out in the value of that
    for (const c of riders)
      if (!this.putOn(going, c) && taken.has(c)) this.take(c);
    for (const c of mine) this.take(c);
    this.seal();
    this.publish(by);
    const left = riders.filter((c) => this.held.has(c));
    for (const c of left) this.take(c);
    this.publish(left);
    this.release();
    this.redraw();
  }
  /** Whether its own transaction took out the row a change moves, since: where a key tells it. */
  private isOut(c: Change<V>): boolean {
    if (c.edit.k !== 'move' || !('key' in c.edit.row)) return false;
    return [...(this.spots.get(c.place)?.held ?? [])].some(
      (h) => h.id > c.id && h.txn === c.txn && h.edit.k === 'remove',
    );
  }
  /** What others wrote in the container of a rename that has no place is lost with it. */
  private fallWith(c: Change<V>, mine: readonly Change<V>[]): void {
    const holder = this.spots.get(this.spot(renamedIn(c.edit) as At));
    const among = new Set(mine);
    for (const h of [...(holder?.within() ?? [])].sort(bySeq)) {
      if (among.has(h) || h.id <= c.id) continue;
      this.take(h);
      this.lose(this.lost, h, 'gone');
    }
  }
  /** What is published stands over the older held changes; those that a value of one took in. */
  private standOver(
    list: readonly Change<V>[],
    txn: Txn | undefined,
  ): ReadonlySet<Change<V>> {
    const taken = new Set<Change<V>>();
    const older = (c: Change<V>) => (h: Change<V>) =>
      h.txn !== txn && h.id < c.id && !c.blind.has(h);
    if (this.renames.size) {
      const going = [...list, ...[...this.held].filter((h) => h.txn === txn)];
      for (const c of list) this.endsRename(c, older(c), going);
    }
    const puts = [...this.held].filter((h) => h.edit.k === 'insert');
    if (puts.length) for (const c of list) this.setBeside(c, puts, older(c));
    const places = list.map((c) =>
      c.edit.k === 'rename'
        ? this.spot(c.edit.at)
        : c.place.slice(0, c.edit.at.length),
    );
    list.forEach((c, i) => this.standsOver(c, places[i], older(c)));
    list.forEach((c, i) => this.endRemovals(c, places[i], txn));
    // those of the list go out one after another: taken in as well, one would be there twice
    const among = new Set(list);
    list.forEach((c, i) => {
      for (const h of this.above(c.edit, places[i]))
        if (older(c)(h) && !among.has(h) && this.takesIn(h, c.edit, places[i]))
          taken.add(c);
    });
    return taken;
  }

  /**
   * A value that got another name and is written over there since: only the old name goes. One that
   * got a third name before that has no place any more, nor has what was renamed after it.
   */
  private endsRename(
    c: Change<V>,
    may: (h: Change<V>) => boolean,
    going: readonly Change<V>[],
  ): void {
    if (!overwrites(c.edit)) return;
    for (const h of [...(this.spots.get(this.spot(c.edit.at))?.held ?? [])]) {
      if (h.edit.k !== 'rename' || !may(h)) continue;
      const isAgain = [...this.renames].some(
        ({ id, edit }) =>
          id > h.id &&
          id < c.id &&
          edit.k === 'rename' &&
          sameAt(this.spot(edit.at), h.place),
      );
      if (isAgain) {
        this.fallWith(h, going);
        this.take(h);
        this.lose(this.lost, h, 'gone');
        continue;
      }
      this.spots.drop(h, this.spot(renamedIn(h.edit) as At));
      this.renames.delete(h);
      h.edit = { k: 'delete', at: h.edit.at };
      this.index(h);
    }
  }
  /** A row put in before another one was given its key, which goes out first, stays beside that. */
  private setBeside(
    c: Change<V>,
    puts: readonly Change<V>[],
    may: (h: Change<V>) => boolean,
  ): void {
    const { edit } = c;
    let at = renamedIn(edit);
    let key = edit.k === 'set' ? edit.rekeys?.key : undefined;
    if (edit.k === 'insert' && this.renames.size)
      [at, key] = [edit.at, this.keyOf(edit)];
    if (!at || key === undefined) return;
    const p = this.spot(at);
    const row = edit.k === 'insert' ? this.spot([...p, { key }]) : undefined;
    for (const h of puts)
      if (h.edit.k === 'insert' && h.txn !== c.txn && may(h))
        if (
          Object.is(this.keyOf(h.edit), key) &&
          sameAt(this.spot(h.edit.at), p)
        )
          if (!row || !sameAt(h.place, row))
            h.edit = { ...h.edit, beside: true };
  }

  /** The plain writes that a change of a transaction lies in, and those that one of these lies in. */
  private neededRiders(txn: Txn): ReadonlySet<number> {
    const out = new Set<number>();
    if (!this.waiting.size) return out;
    const ask = (c: Change<V>): void => {
      const by = this.giver(c.edit, c);
      if (!by?.rides?.every((t) => t === txn) || out.has(by.write)) return;
      out.add(by.write);
      for (const h of [...this.waiting]) if (h.write === by.write) ask(h);
    };
    for (const c of [...this.held]) if (c.txn === txn) ask(c);
    // what is held in the container of a rename goes in the order it was written
    for (const h of this.renames.size ? this.waiting : [])
      if (h.rides?.every((t) => t === txn) && this.isUnderRename(h))
        out.add(h.write);
    return out;
  }

  private isUnderRename(c: Change<V>): boolean {
    return !!renamedIn(c.edit) || !!this.renamesOver(c.place).length;
  }
  /** A removal that finds nothing to take out is over. A row told by no key may still be there. */
  private isMoot(tree: Draft, e: Edit): boolean {
    return takesOut(e) && !isList(tree.node(e.at.slice(0, -1)));
  }
  /** Whether another transaction still holds what a removal takes out. */
  private isGiven(c: Change<V>): boolean {
    const by = this.giver(c.edit, c);
    if (!by || by.txn === c.txn) return false;
    const n = c.place.length;
    const below = (h: Change<V>) =>
      h.place.length >= n && c.place.every((s, i) => sameStep(s, h.place[i]));
    return this.holdsThen(
      c.edit.at,
      (h) => h.seq < c.seq && (h.txn !== c.txn || !below(h)),
    );
  }

  // ── a keyed row that is gone is put back ──

  private rowOf(e: Edit, txn: Txn | null): RowBack | undefined {
    if (e.k !== 'set' && e.k !== 'delete' && e.k !== 'rename') return undefined;
    const i = e.at.findIndex(isRow);
    const step = e.at[i];
    if (!isRow(step) || !('key' in step)) return undefined;
    const at = e.at.slice(0, i);
    const list = this.book.node(this.base, at);
    if (!isList(list)) return undefined;
    const n = this.rowsAt(list, at).find(step);
    if (n < 0) return undefined;
    const mine = (h: Change<V>) => h.txn === txn;
    if (txn !== null && !this.holdsThen(e.at.slice(0, i + 1), mine))
      return undefined;
    return this.asRow(list, n, at, step.key, list[n]);
  }
  private asRow(
    list: readonly unknown[],
    n: number,
    at: At,
    key: unknown,
    made: unknown,
  ): RowBack {
    const rows = this.rowsAt(list, at);
    const name = rows.names[n];
    return { at, key, name, v: list[n], order: new Order(rows), n, made };
  }
  /** The row a change is in, as the settled document has it now, or had it last. */
  private lastRow(c: Change<V>): void {
    if (!c.row) return;
    const { at, key, name, made } = c.row;
    const list = this.book.node(this.base, at);
    const n = isList(list) ? this.rowsAt(list, at).find({ key, name }) : -1;
    if (n >= 0) c.row = this.asRow(list as unknown[], n, at, key, made);
  }

  private going(all: readonly Change<V>[]): Going<V> {
    const tree = new Draft(this.base, this.book);
    return { tree, back: new Set(), left: [], all, folded: new Set() };
  }
  /** Makes a change on a document, the keyed row that is gone put back for it. */
  private putOn(going: Going<V>, c: Change<V>): boolean {
    const { tree, back } = going;
    if (going.folded.has(c)) return true;
    if (this.isCutOff(tree, c, back)) return false;
    if (this.isOverUnseen(tree, c)) {
      going.left.push(c);
      return true;
    }
    const edit = this.overUnseen(going, c) ?? c.edit;
    if (tree.apply(edit) || this.putBack(tree, c, back)) return true;
    const holder = renamedIn(c.edit);
    if (holder) back.add(this.spots.make(this.spot(holder)).renames);
    return false;
  }
  /**
   * Whether a change takes out of a list what others have written in meanwhile, hidden from its author:
   * then that stays. What only its own transaction had put there goes.
   */
  private isOverUnseen(tree: Draft, c: Change<V>): boolean {
    if (c.tookOut === undefined || !c.isUnseen) return false;
    return tree.holds(c.edit.at) && this.book.holds(this.base, c.edit.at);
  }
  /**
   * A row put in where there is one its author was not shown: the one they had taken out, which stayed,
   * or one that came back since. Only what they changed against the row they knew is laid on it.
   */
  private overUnseen(
    { tree, left, all, folded }: Going<V>,
    put: Change<V>,
  ): Insert | undefined {
    const { edit, txn, formerly } = put;
    if (edit.k !== 'insert') return undefined;
    const key = this.keyOf(edit);
    const at = [...edit.at, { key }];
    if (key === undefined || !tree.holds(at)) return undefined;
    const isIt = (o: Change<V>): boolean =>
      o.txn === txn &&
      o.edit.k === 'remove' &&
      sameAt(o.edit.at.slice(0, -1), edit.at) &&
      Object.is(this.book.keyOf(o.tookOut, pathOf(edit.at)), key);
    const n = left.findLastIndex(isIt);
    const stayed = n < 0 ? undefined : left.splice(n, 1)[0];
    const was = stayed ? stayed.tookOut : formerly;
    if (was === undefined) return undefined;
    const item = this.opt.itemAt?.(pathOf(edit.at));
    let mine = edit.v;
    // the function gets the row with all its author wrote in it
    if (item)
      for (const c of all)
        if (c.id > put.id && !c.blind.has(put) && isInPut(c, edit, key)) {
          mine = this.wrote(mine, c, edit.at);
          folded.add(c);
        }
    const v = (item ?? mergeSlot)(was, mine, plainOf(tree.node(at)));
    // it goes where its author put it
    if (stayed) tree.apply({ k: 'remove', at });
    return { ...edit, v };
  }
  /**
   * Of two that need each other one goes first: a row it puts in under a key that the other one has
   * yet to free has no place, nor has what is in that row; and where a rename has none, nothing that
   * was written in its container after it has.
   */
  private isCutOff(tree: Draft, c: Change<V>, back: Set<unknown>): boolean {
    if (!back.size && !this.renames.size) return false;
    const { edit } = c;
    if (edit.at.some((s) => isRow(s) && back.has(s.name))) return true;
    const p = this.spot(target(edit));
    if (this.spots.way(p.slice(0, -1)).some((s) => back.has(s.renames)))
      return true;
    const key = edit.k === 'insert' ? this.keyOf(edit) : undefined;
    if (edit.k !== 'insert' || key === undefined) return false;
    const list = tree.node(edit.at);
    if (!isList(list) || !tree.hasKey(list, key, pathOf(edit.at))) return false;
    const isOwn = (h: Change<V>) =>
      h.txn === null ? h.write === c.write : h.txn === c.txn;
    const isFreed = this.spots
      .way(p)
      .some((s) => [...s.renames].some((h) => h.seq < c.seq && !isOwn(h)));
    if (!isFreed) return false;
    back.add(edit.name);
    return true;
  }
  private putBack(tree: Draft, c: Change<V>, back: Set<unknown>): boolean {
    if (!c.row) return false;
    const { at, key, name, v, order, n, made } = c.row;
    const id = this.spots.make([...at, { key }]);
    if (back.has(id)) return this.mend(tree, c.edit, at.length + 1, made);
    const list = tree.node(at);
    if (!isList(list)) return false;
    if (tree.hasKey(list, key, registerOf(at))) return false;
    // a row its author left as it was is not an edit: the removal stands
    const inner = { ...c.edit, at: c.edit.at.slice(at.length + 1) } as Edit;
    const path = [...registerOf(at), '*'];
    const wrote = new Draft(made, this.book, path);
    if (wrote.apply(inner) && structEq(wrote.done(), made)) return true;
    const row = new Draft(v, this.book, path);
    if (!this.mend(row, inner, 0, made)) return false;
    const to = { order, n, last: false };
    tree.apply({ k: 'insert', at, name, v, to });
    back.add(id);
    return this.mend(tree, c.edit, at.length + 1, made);
  }
  /** Where a row has no place for a change, its author's value is taken from the first step on. */
  private mend(tree: Draft, e: Edit, row: number, made: unknown): boolean {
    if (tree.apply(e)) return true;
    for (let n = row + 1; n < e.at.length; n++) {
      const at = e.at.slice(0, n);
      if (isRecord(tree.node(at))) continue;
      const was = this.book.node(made, at.slice(row));
      if (was === undefined || was === ABSENT) return false;
      const inner = new Draft(plainOf(was), this.book);
      if (!inner.apply({ ...e, at: e.at.slice(n) } as Edit)) return false;
      return tree.apply({ k: 'set', at, v: inner.done() });
    }
    return false;
  }

  // ── the base moves ──

  /**
   * What is held in a list is put after the rows its author sees it after, beside what goes out
   * there now. Without that a row appended last would stand before an older one that is held.
   */
  private anchor(changes: readonly Change<V>[]): void {
    const lists = changes.flatMap(({ edit: e }) => (isPlaced(e) ? [e.at] : []));
    if (!lists.length || !this.held.size) return;
    let shown = this.view;
    if (changes[0].txn === null && !changes[0].rides) {
      const tree = new Draft(this.view, this.book);
      for (const c of changes) tree.apply(c.edit);
      shown = tree.done();
    }
    const done: At[] = [];
    for (const at of lists) {
      const p = this.spot(at);
      if (done.some((other) => sameAt(other, p))) continue;
      done.push(p);
      const here = [...this.held].filter(
        (c) => isPlaced(c.edit) && sameAt(this.spot(c.edit.at), p),
      );
      const list = here.length ? this.book.node(shown, at) : undefined;
      if (!isList(list)) continue;
      const rows = this.rowsAt(list, at);
      const places = here.map(({ edit: e }) =>
        e.k === 'insert'
          ? rows.find({ name: e.name })
          : e.k === 'move'
            ? rows.find(e.row)
            : -1,
      );
      const held = new Set(places);
      let end = list.length;
      while (held.has(end - 1)) end--;
      // those that are put, or moved, there after it are not there yet
      const later = new Set(places);
      for (const [k, c] of here.entries()) {
        const i = places[k];
        if (i < 0 || !isPlaced(c.edit)) continue;
        later.delete(i);
        const from: number[] = [];
        for (let j = 0; j < i; j++) if (!later.has(j)) from.push(j);
        work.steps += i;
        const last = c.edit.to.last && i >= end;
        const to = { order: new Order(rows, from), n: from.length, last };
        c.edit = { ...c.edit, to };
      }
    }
  }
  private publish(changes: readonly Change<V>[]): void {
    if (!changes.length) return;
    this.anchor(changes);
    const going = this.going(changes);
    const { tree } = going;
    for (const c of changes)
      if (!this.putOn(going, c) && !this.isMoot(tree, c.edit))
        this.lose(this.lost, c, 'gone');
    this.mixRows(going, changes);
    for (const c of going.left) this.lose(this.lost, c, 'undone');
    const from = this.base;
    const next = tree.done();
    if (structEq(from, next)) {
      this.follow(next);
      return;
    }
    const views = new Seen(this.opt.views.joined);
    const sent = changes.flatMap(({ edit, view }) =>
      registersOf(edit).map((path) => ({ path, view })),
    );
    for (const { path, view } of sent) views.add(path, view);
    this.base = this.opt.publish({
      base: next,
      changes: sent,
      viewAt: (path) => (views.at(path) ?? views.at([])) as V,
    });
    this.knowPut(changes);
    this.follow(next);
  }
  /**
   * A row in which a change goes over what a peer wrote there, hidden from its author, is given to the
   * function that merges such rows, as the fold gives it a row two sides changed.
   */
  private mixRows({ tree, left }: Going<V>, changes: readonly Change<V>[]) {
    const rows = new Map<Spot<V>, Change<V>[]>();
    for (const c of changes) {
      if (!c.row || left.includes(c)) continue;
      const { at, key } = c.row;
      const isPutIn = (p: Change<V>) => p.id < c.id && this.isPut(p, at, key);
      if (c.known === undefined && !changes.some(isPutIn)) c.known = c.unput;
      if (c.known === undefined) continue;
      // a row put in after it stands in its place
      const isOver = (p: Change<V>) => p.id > c.id && this.isPut(p, at, key);
      if (changes.some(isOver)) continue;
      const spot = this.spots.make(
        this.spot([...c.row.at, { key: c.row.key }]),
      );
      rows.set(spot, [...(rows.get(spot) ?? []), c]);
    }
    for (const [spot, mine] of rows) {
      const { at, key } = mine[0].row as RowBack;
      const last = mine.reduce((a, b) => (a.id > b.id ? a : b));
      // merged into something that has no key it is still where the edit finds it
      const byKey = [...at, { key }];
      const isKeyed = tree.holds(byKey);
      const row = isKeyed ? byKey : last.edit.at.slice(0, at.length + 1);
      const value = mine.reduce((v, c) => this.wrote(v, c), last.known);
      // for who saw these, what they wrote is what was there
      for (const h of spot.within())
        if (h.known !== undefined && isIn(h, at, key))
          for (const c of mine)
            if (h.id > c.id && !h.blind.has(c))
              h.known = this.wrote(h.known, c);
      const theirs = plainOf(this.book.node(this.base, row));
      // one that has another key by now was given that, and nothing was merged
      if (!isKeyed && this.book.keyOf(theirs, pathOf(at)) !== undefined)
        continue;
      const item = this.opt.itemAt?.(pathOf(at));
      if (!item || theirs === undefined || !tree.holds(row)) continue;
      if (isKeyed && mine.every((c) => c.hides === undefined)) continue;
      tree.apply({ k: 'set', at: row, v: item(last.known, value, theirs) });
    }
  }
  /** For who saw a row before it went out, and wrote in it, that is the row as they knew it. */
  private knowPut(changes: readonly Change<V>[]): void {
    for (const put of changes) {
      const { edit } = put;
      if (edit.k !== 'insert' || !this.opt.itemAt?.(pathOf(edit.at))) continue;
      const key = this.keyOf(edit);
      if (key === undefined) continue;
      const spot = this.spots.make(this.spot([...edit.at, { key }]));
      for (const h of spot.within()) {
        if (h.known !== undefined || h.blind.has(put)) continue;
        // it is in another one, put in since
        const isSince = (p: Change<V>) =>
          p.id > put.id && !h.blind.has(p) && this.isPut(p, edit.at, key);
        if ([...this.held].some(isSince)) continue;
        h.row ??= this.rowOf(h.edit, null);
        if (!isIn(h, edit.at, key)) continue;
        h.known = changes
          .filter(
            (c) => c.id > put.id && !h.blind.has(c) && isInPut(c, edit, key),
          )
          .reduce((row, c) => this.wrote(row, c, edit.at), edit.v);
      }
    }
  }
  /** Keeps the rows known from the document before, for what is held and what is published next. */
  private follow(from: unknown): void {
    this.follower.follow(from, this.base, this.addresses());
  }
  private *addresses(): Generator<At> {
    for (const c of this.held) yield c.edit.at;
  }

  /** Whether what came in lies under what a held change shows. */
  private isHidden(
    e: Edit,
    from: unknown,
    moves: Map<string, ReadonlySet<number>>,
  ): boolean {
    if (e.k === 'move') return this.isMoved(e, from, moves);
    let at = e.k === 'rename' ? target(e) : e.at;
    if (e.k === 'insert') {
      const key = this.keyOf(e);
      if (key === undefined) return false;
      at = [...at, { key }];
    }
    const is = this.book.node(this.base, at);
    if (is === undefined) return false;
    const was = this.book.node(from, at);
    return was === undefined
      ? true
      : was === ABSENT || is === ABSENT
        ? was !== is
        : !structEq(plainOf(was), plainOf(is));
  }
  private isMoved(
    { at, row }: Move,
    from: unknown,
    moves: Map<string, ReadonlySet<number>>,
  ): boolean {
    const [s, n] = [this.book.node(from, at), this.book.node(this.base, at)];
    if (!isList(s) || !isList(n) || s === n) return false;
    const path = registerOf(at);
    const id = JSON.stringify(at);
    let moved = moves.get(id);
    if (!moved) {
      const keys = (list: readonly unknown[]) => this.book.keysOf(list, path);
      moved = new Set(movedRows(followed(s, n, keys(s), keys(n))).moved);
      moves.set(id, moved);
    }
    return moved.has(this.rowsAt(s, at).find(row));
  }

  private redraw(): void {
    this.unseen = undefined;
    this.loose = new Set();
    this.spots = new Spot();
    if (!this.held.size) {
      this.view = this.base;
      this.renames.clear();
      this.follower.clear();
      this.book.clear();
      return;
    }
    const tree = new Draft(this.base, this.book);
    for (const c of this.held) {
      this.lastRow(c);
      if (!tree.apply(c.edit)) this.loose.add(c);
    }
    this.view = tree.done(this.view);
    this.reindex();
  }
  private reindex(): void {
    for (const c of this.held) this.index(c);
  }
}

/** Whether a change is in the row of a key, or is that row. */
const isIn = <V>({ row }: Change<V>, at: At, key: unknown): boolean =>
  !!row && Object.is(row.key, key) && sameAt(row.at, at);
/** Whether a change is in a row that was put in. It may have been made before any other knew the row. */
const isInPut = <V>({ edit }: Change<V>, put: Insert, key: unknown) => {
  if (edit.k !== 'set' && edit.k !== 'delete' && edit.k !== 'rename')
    return false;
  const n = put.at.length;
  const step = edit.at[n];
  if (edit.at.length <= n + 1 || !sameAt(edit.at.slice(0, n), put.at))
    return false;
  return isRow(step) && 'key' in step
    ? Object.is(step.key, key)
    : isRow(step) && step.name === put.name;
};
/** The place of such a change in its row. */
const innerOf = <V>({ edit, row }: Change<V>): At =>
  edit.at.slice((row as RowBack).at.length + 1);
const isPlaced = (e: Edit): e is Insert | Move =>
  e.k === 'insert' || e.k === 'move';
/** The place a change has to find. */
const placeAsked = (e: Edit): At => (e.k === 'rename' ? e.at : target(e));
const sameStep = (a: Step, b: Step | undefined): boolean => {
  if (!isRow(a) || !isRow(b)) return a === b;
  if ('key' in a) return 'key' in b && Object.is(a.key, b.key);
  return 'name' in b && a.name === b.name;
};
const sameAt = (a: At, b: At): boolean =>
  a.length === b.length && a.every((s, i) => sameStep(s, b[i]));
