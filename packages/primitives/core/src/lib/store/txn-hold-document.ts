import { signal, untracked, type WritableSignal } from '@angular/core';
import {
  currentRecorder,
  declareWriteHold,
  markHeld,
  onTransactionClose,
  type WriteHold,
} from '../concurrent/active-transaction';
import type { Transaction } from '../concurrent/transaction';
import { STORE_KIND } from './internals';
import { holdableRootOf } from './is-settled';
import { applyOps, diffOps, type StoreOp } from './op-log';
import {
  type Lost,
  type LostPath,
  type MergeRow,
  Seen,
  TxnHold,
} from './txn-hold';
import { type Identity } from './txn-hold-tree';

// Read in place, not by `isDevMode()`: only so a production build drops what stands behind it.
declare const ngDevMode: boolean | undefined;

type Path = readonly (string | number)[];

/** What the author of a write had seen, as one replica counts it. Its own writes are always seen. */
export type SeatView = {
  /** Up to which arrival the writes of others were seen. */
  readonly seq: number;
  readonly bump: boolean;
  /** The highest epoch seen where the write goes. */
  readonly epoch: number;
};
type AllViews = ReadonlyMap<Seat, SeatView>;
/** What was hidden when a frontier was captured, for the writes that go out under it. */
export type Hidden = Seen<AllViews>;
export type ViewAt = (path: Path) => SeatView | undefined;

/** A write made around a transaction that did not come to stand, or only in part. */
export type LostWrite = {
  /**
   * What of it was lost: each place, a row by its key where the array has one, and what was written
   * there, if that is known. A place that was taken out has no value. A row or a field that was given
   * another key is there twice, under the old one and under the new one.
   */
  readonly places: readonly {
    readonly path: LostPath;
    readonly value?: unknown;
  }[];
  /**
   * `gone`: when the transaction had ended well, the place was not in the document any more.
   * `undone`: another write put something into what this one had taken out or replaced: a later one, or
   * an earlier one of a peer that its author was not shown.
   * `dropped`: it was made in something that only a transaction had put there, and that transaction
   * was aborted.
   */
  readonly why: 'gone' | 'undone' | 'dropped';
};

/** @internal The settled document of a synced signal, for tests. */
export const settledOf = (root: object): unknown =>
  untracked(() => documents.get(root)?.face());

/** What a document asks of a replica that syncs it. */
export type Seat = {
  /** Whether code that is only asked for an answer runs, or a stopped scope refuses writes. */
  isClosed(): boolean;
  /** What a write made now has seen. */
  view(): SeatView;
  /** With a frontier in force, what was hidden as it was captured. */
  hidden(): Hidden | undefined;
  epochAt(path: Path, seq: number): number;
  identityAt(path: Path): Identity | undefined;
  /** The function that merges the rows of the list at a path. Undefined: field by field. It never raises. */
  itemAt(path: Path): MergeRow | undefined;
  /** A row that the list at a path has lost while something is held, as it was last. */
  lastRow(path: Path, key: unknown): unknown;
  /** With a frontier in force, whether that had not met all that is written in a row, at `inner`. */
  isUnmet(path: Path, row: number, inner: Path): boolean;
  /** Takes up what the settled document shows and the registers lack. May raise. */
  takePending(): void;
  /**
   * Takes the way to `root` up as own writes, each as its author had seen it, and answers whether
   * it did. Never raises.
   */
  publish(root: unknown, viewAt: ViewAt): boolean;
  /** Sees to it that what is queued is told. */
  wake(): void;
};

const entrywise = (
  a: AllViews,
  b: AllViews,
  one: (a: SeatView, b: SeatView) => SeatView,
): AllViews => {
  const out = new Map(a);
  for (const [seat, view] of b) {
    const other = out.get(seat);
    if (other) out.set(seat, one(other, view));
  }
  return out;
};
const joined = (a: AllViews, b: AllViews): AllViews =>
  new Map([
    ...b,
    ...entrywise(a, b, (x, y) => ({
      seq: Math.min(x.seq, y.seq),
      epoch: Math.max(x.epoch, y.epoch),
      bump: x.bump || y.bump,
    })),
  ]);

class HiddenOfEach extends Seen<AllViews> {
  constructor(private readonly of: ReadonlyMap<Seat, Hidden>) {
    super(joined);
  }
  override at(path: readonly string[]): AllViews | undefined {
    const out = new Map<Seat, SeatView>();
    for (const [seat, hidden] of this.of) {
      const view = hidden.at(path)?.get(seat);
      if (view) out.set(seat, view);
    }
    return out.size ? out : undefined;
  }
}

const documents = new WeakMap<object, HeldDocument>();

/**
 * A document that is synced: what open transactions wrote on it is shown and kept back until they
 * end. Every sync of the document shares it. A replica works on the `face`: the settled document,
 * which is the document itself while nothing is held.
 */
export class HeldDocument implements WriteHold {
  readonly isKeeping = true;
  readonly holding = signal(false);
  readonly owes = signal(false);
  readonly face: WritableSignal<unknown>;
  private readonly seats = new Set<Seat>();
  private readonly listeners = new Map<Seat, (lost: LostWrite) => void>();
  // who tells the rows apart: the same ones for as long as something is held
  private readers: readonly Seat[] = [];
  private readonly hold: TxnHold<AllViews>;
  // what the source shows by the hold: anything else was written since by code no hook told of
  private drawn: unknown;
  private lastBase: unknown;
  private over: { shown: unknown; drawn: unknown; on: unknown; out: unknown } =
    {
      shown: undefined,
      drawn: undefined,
      on: undefined,
      out: undefined,
    };
  // the settled document while the replicas take up what is published
  private current: { root: unknown } | undefined;
  // set while the hold works: what the source shows is looked at after it
  private isAside = false;
  // set while a write of a store node runs
  private isWriting = false;
  // asked once a write is in the document, before what is held is shown on it
  private look: (() => void) | undefined;
  // a transaction recorded the source and is about to set it
  private expected: Transaction | undefined;
  private readonly open = new Set<Transaction>();
  // ends that came while a write of the document was under way: they follow it, in their order
  private late: (() => void)[] = [];
  // the document raised as it was drawn: until it is, what it shows is not what is held
  private isUndrawn = false;
  // what was written, for as long as it may have to be told as lost
  private readonly written = new Map<
    number,
    { readonly path: readonly PropertyKey[]; readonly value: unknown }
  >();
  private untold: readonly LostWrite[] = [];
  private readonly warned = new WeakSet<object>();
  // what the replicas had seen before the change that is under way
  private before: AllViews | undefined;

  constructor(private readonly source: WritableSignal<unknown>) {
    this.drawn = this.lastBase = untracked(source);
    this.hold = new TxnHold<AllViews>(this.drawn, {
      views: {
        limit: (view, until) =>
          entrywise(view, until, (v, u) =>
            u.seq < v.seq ? { ...v, seq: u.seq } : v,
          ),
        joined,
        made: (view, path) =>
          new Map(
            [...view].map(([seat, v]) => [
              seat,
              { ...v, epoch: seat.epochAt(path as Path, v.seq) },
            ]),
          ),
      },
      identityAt: (path) => this.identityAt(path as Path),
      itemAt: (path) => {
        for (const seat of this.readers) {
          const found = seat.itemAt(path as Path);
          if (found) return found;
        }
        return undefined;
      },
      lastRow: (path, key) => {
        for (const seat of this.readers) {
          const row = seat.lastRow(path as Path, key);
          if (row !== undefined) return row;
        }
        return undefined;
      },
      isUnmet: (path, row, inner) =>
        this.readers.some((seat) =>
          seat.isUnmet(path as Path, row, inner as Path),
        ),
      publish: ({ base, viewAt }) =>
        this.publish(
          base,
          (seat) => (path) => viewAt(path.map(String))?.get(seat),
        ),
    });
    const read = (): unknown => this.baseOf(source());
    this.face = Object.assign(read, {
      set: (next: unknown) => this.setBase(next),
      update: (fn: (value: unknown) => unknown) =>
        this.setBase(fn(untracked(read))),
      asReadonly: () => read,
      [STORE_KIND]: (source as { [STORE_KIND]?: unknown })[STORE_KIND],
    }) as unknown as WritableSignal<unknown>;
  }

  /** The document of a sync's source, or `undefined` where nothing can be held back. */
  static join(
    source: WritableSignal<unknown>,
    seat: Seat,
    onLost?: (lost: LostWrite) => void,
  ): HeldDocument | undefined {
    const root = holdableRootOf(source);
    if (!root) return undefined;
    let doc = documents.get(root);
    if (!doc) {
      documents.set(root, (doc = new HeldDocument(root)));
      declareWriteHold(root, doc);
    }
    doc.seats.add(seat);
    if (onLost) doc.listeners.set(seat, onLost);
    return doc;
  }

  /**
   * Takes a replica off, which sends what is owed first unless `isLost`. With the last one gone the
   * document keeps what open transactions wrote, each until it ends.
   */
  leave(seat: Seat, isLost = false): void {
    if (!this.seats.has(seat)) return;
    try {
      if (!isLost) this.settle();
    } finally {
      this.seats.delete(seat);
      this.listeners.delete(seat);
      try {
        this.settle();
      } finally {
        this.release();
      }
    }
  }

  /** Lets the document go once no replica is on it and nothing is held. */
  private release(): void {
    if (this.seats.size || !this.isIdle()) return;
    if (documents.get(this.source) !== this) return;
    documents.delete(this.source);
    declareWriteHold(this.source, undefined);
  }

  nothingHidden(): Hidden {
    return new Seen(joined);
  }

  hiddenNow(): Hidden | undefined {
    return this.isHeld() ? this.hold.hidden() : undefined;
  }

  /** A state was loaded: what a peer had written may not be in it. */
  forgetGone(): void {
    this.hold.forgetGone();
  }
  /** Whether the document may show something else than what is settled. */
  isHeld(): boolean {
    return !this.hold.isEmpty() || this.isUndrawn;
  }

  // ── writes ──

  write<R>(path: readonly PropertyKey[], run: () => R, recorded: () => R): R {
    const txn = this.isBusy() ? undefined : openTransaction();
    if (this.isBusy() || (!txn && this.isIdle())) return recorded();
    this.settle();
    if (!txn && this.isIdle()) return recorded();
    if (txn) this.begin(txn);
    const before = untracked(this.source);
    let hasRun = false;
    this.isWriting = true;
    let out: R;
    try {
      out = this.aside(run);
      hasRun = true;
    } finally {
      this.isWriting = false;
      try {
        const { look } = this;
        this.look = undefined;
        if (hasRun) look?.();
        const doc = untracked(this.source);
        if (hasRun || !Object.is(doc, before)) this.take(txn, doc, path);
      } finally {
        this.runLate();
      }
    }
    this.tellLost();
    return out;
  }

  /** Runs a write, and hands back what `read` gives once it is in, before what is held is shown on it. */
  writtenAs<R>(write: () => void, read: () => R): R {
    let seen: { readonly value: R } | undefined;
    this.look = () => void (seen = { value: read() });
    try {
      write();
    } finally {
      this.look = undefined;
    }
    return seen ? seen.value : read();
  }

  expect(recorder: object): (() => void) | true | undefined {
    if (this.isWriting) return true;
    if (this.isBusy()) return undefined;
    const txn = recorder as Transaction;
    this.settle();
    this.begin(txn);
    this.expected = txn;
    return () => this.settle();
  }

  /**
   * Publishes what is owed, then takes a write that no hook told of. Before each write, and before
   * each call of a replica that reads the document whole.
   */
  settle(): void {
    if (this.isBusy() || (this.isIdle() && !this.expected)) return;
    this.aside(() => {
      this.takePending();
      this.hold.settle();
    });
    const txn = this.expected;
    const written = this.writtenSince();
    try {
      this.draw(written);
    } finally {
      this.after();
    }
    this.expected = undefined;
    try {
      if (written.length && (txn || this.isHeld()))
        this.take(txn, untracked(this.source), []);
    } finally {
      this.runLate();
    }
    this.tellLost();
  }

  /** Runs one change of a replica: what was seen before it is what the hold is told. */
  during<R>(run: () => R): R {
    if (this.hold.isEmpty() || this.before) return run();
    this.before = this.views();
    try {
      return run();
    } finally {
      this.before = undefined;
    }
  }

  /** With nothing held the hold does not follow the document: it starts from what is shown now. */
  private restart(): void {
    this.readers = [...this.seats];
    const now = untracked(this.source);
    this.hold.rebase(now, this.views());
    this.drawn = this.lastBase = now;
  }

  private begin(txn: Transaction): void {
    if (this.hold.isEmpty()) {
      this.restart();
      this.aside(() => this.takePending());
      this.restart();
    }
    markHeld(txn, this.source, untracked(this.source));
    if (this.open.has(txn)) return;
    this.open.add(txn);
    onTransactionClose(txn, (isAborted) => this.end(txn, isAborted));
  }

  private end(txn: Transaction, isAborted: boolean): void {
    const isExpected = this.expected === txn;
    // the updater of its own write may have ended it: that write is still to come
    if (this.isWriting || (isExpected && !this.writtenSince().length)) {
      this.late.push(() => this.end(txn, isAborted));
      return;
    }
    if (isExpected) {
      this.expected = undefined;
      try {
        this.take(txn, untracked(this.source), []);
      } finally {
        this.finish(txn, isAborted);
      }
    } else this.finish(txn, isAborted);
  }

  /** Every end is run, whatever one raises. The first raise is thrown. */
  private runLate(): void {
    const end = this.late.shift();
    if (!end) return;
    try {
      end();
    } finally {
      this.runLate();
    }
  }

  private finish(txn: Transaction, isAborted: boolean): void {
    this.open.delete(txn);
    if (documents.get(this.source) !== this) return;
    // with nothing held the document has moved on without the hold, which may still have to name what
    // the transaction lost
    if (this.isIdle()) this.restart();
    const written = this.writtenSince();
    if (isAborted) this.hold.abort(txn);
    else this.hold.endWell(txn);
    try {
      this.draw(written);
    } finally {
      this.after();
    }
    // what is owed goes out now, before the app reads a document that is about to change
    this.settle();
    this.forget();
    this.tellLost();
  }

  private take(
    txn: Transaction | undefined,
    doc: unknown,
    path: readonly PropertyKey[],
  ): void {
    const hidden = this.hiddenOfEach();
    const write = this.aside(() =>
      this.hold.write({
        txn: txn ?? null,
        doc,
        path,
        view: this.views(),
        ...(hidden ? { hidden } : {}),
      }),
    );
    this.written.set(write, {
      path,
      value: path.reduce((v, key) => (v as any)?.[key], doc),
    });
    this.drawn = untracked(this.source);
    try {
      this.draw([]);
    } finally {
      this.after();
      // a plain write that does not wait is sent, or was told of just now
      if (!txn && !this.hold.isWaiting(write)) this.written.delete(write);
    }
  }

  /** With a frontier in force on some replica: what was hidden, for each as it counts for that one. */
  private hiddenOfEach(): Hidden | undefined {
    const all = [...this.seats].map((seat) => [seat, seat.hidden()] as const);
    if (!all.some(([, hidden]) => hidden)) return undefined;
    const now = this.hold.hidden();
    return new HiddenOfEach(
      new Map(all.map(([seat, hidden]) => [seat, hidden ?? now])),
    );
  }

  private publish(base: unknown, viewsOf: (seat: Seat) => ViewAt): unknown {
    const from = this.hold.settled();
    const current = (this.current = { root: from });
    try {
      let root = base;
      for (const seat of this.seats) {
        // not taken: it stands in the document all the same, and that replica has it pending
        if (!seat.publish(root, viewsOf(seat))) current.root = root;
        root = current.root;
      }
      return this.seats.size ? root : base;
    } finally {
      this.current = undefined;
    }
  }

  private takePending(): void {
    for (const seat of this.seats)
      try {
        seat.takePending();
      } catch {
        // it stays pending, and the next call of that replica raises again
      }
  }

  // ── the face ──

  private baseOf(shown: unknown): unknown {
    const { current, hold, drawn, over } = this;
    if (!current && !this.isAside && !this.isHeld()) return shown;
    const on = current ? current.root : hold.settled();
    if (this.isAside || Object.is(shown, drawn)) return on;
    if (over.shown !== shown || over.drawn !== drawn || over.on !== on)
      this.over = { shown, drawn, on, out: applyOps(on, diff(drawn, shown)) };
    return this.over.out;
  }

  private setBase(next: unknown): void {
    if (this.current) {
      this.current.root = next;
      return;
    }
    const { hold } = this;
    if (!this.isHeld()) {
      this.source.set(next);
      return;
    }
    const was = hold.settled();
    const before = this.before ?? this.views();
    hold.rebase(next, before);
    if (this.isAside) return;
    const shown = untracked(this.source);
    this.drawn = shown;
    try {
      this.draw([]);
    } finally {
      // the document did not take it: the caller finds the old one
      if (!Object.is(this.drawn, untracked(this.source))) {
        hold.rebase(was, before);
        hold.forgetGone();
        this.drawn = untracked(this.source);
      }
    }
    this.after();
  }

  /** Shows what the hold shows, with `written` on top of it. */
  private draw(written: readonly StoreOp[]): void {
    const next = this.hold.shown();
    const doc = written.length ? applyOps(next, written) : next;
    this.isUndrawn = true;
    if (!Object.is(doc, untracked(this.source))) this.source.set(doc);
    this.isUndrawn = false;
    const shown = untracked(this.source);
    const isTaken = Object.is(shown, doc) || !diff(shown, doc).length;
    this.drawn = isTaken && !written.length ? shown : next;
  }

  private writtenSince(): readonly StoreOp[] {
    const shown = untracked(this.source);
    return Object.is(shown, this.drawn) ? [] : diff(this.drawn, shown);
  }

  // ── the rest ──

  private identityAt(path: Path): Identity | undefined {
    for (const seat of this.readers) {
      const found = seat.identityAt(path);
      if (found) return found;
    }
    return undefined;
  }

  private views(): AllViews {
    return new Map([...this.seats].map((seat) => [seat, seat.view()]));
  }
  private isBusy(): boolean {
    if (this.isAside || this.current) return true;
    for (const seat of this.seats) if (seat.isClosed()) return true;
    return false;
  }
  private isIdle(): boolean {
    return !this.isHeld() && !this.hold.behind();
  }
  private aside<R>(run: () => R): R {
    const was = this.isAside;
    this.isAside = true;
    try {
      return run();
    } finally {
      this.isAside = was;
    }
  }

  private after(): void {
    const { hold } = this;
    const base = hold.settled();
    const owes = hold.behind() || this.isUndrawn;
    const isMoved =
      !Object.is(base, this.lastBase) || owes !== untracked(this.owes);
    this.lastBase = base;
    this.holding.set(hold.holding() || this.isUndrawn);
    this.owes.set(owes);
    if (isMoved) for (const seat of this.seats) seat.wake();
    const lost = hold.takeLost();
    if (lost.length) this.untold = [...this.untold, ...this.lostWrites(lost)];
    if (this.isIdle() && !this.open.size) this.written.clear();
    this.release();
  }

  /** Lets go of what was written by those that ended, and of what was written over since. */
  private forget(): void {
    if (!this.written.size) return;
    const kept = this.hold.writesKept();
    for (const write of this.written.keys())
      if (!kept.has(write)) this.written.delete(write);
  }

  /** One for each write, with all that it lost. */
  private lostWrites(lost: readonly Lost[]): LostWrite[] {
    const byWrite = new Map<string, Lost[]>();
    for (const one of lastOfEach(lost)) {
      const key = `${one.write} ${one.why}`;
      byWrite.set(key, [...(byWrite.get(key) ?? []), one]);
    }
    if ((typeof ngDevMode === 'undefined' || ngDevMode) && !this.listeners.size)
      this.warn(lost);
    return [...byWrite.values()].map((all) => ({
      why: all[0].why,
      places: all.map((one) => {
        const value = this.valueOf(one);
        return { path: one.path, ...(value === undefined ? {} : { value }) };
      }),
    }));
  }
  private valueOf({ write, path }: Lost): unknown {
    const wrote = this.written.get(write);
    if (!wrote || path.length < wrote.path.length) return undefined;
    const way = path.map((step) => (typeof step === 'string' ? step : '*'));
    return path.slice(wrote.path.length).reduce((v: unknown, step, i) => {
      if (typeof step !== 'object') return (v as any)?.[step];
      const identity = this.identityAt(way.slice(0, wrote.path.length + i));
      return (
        Array.isArray(v) &&
        v.find((row) => Object.is(identity?.(row), step.key))
      );
    }, wrote.value);
  }
  /** Once for a transaction, however much it lost. */
  private warn(lost: readonly Lost[]): void {
    const isNew = ({ txn }: Lost) => !txn || !this.warned.has(txn as object);
    const told = lost.filter(isNew);
    if (!told.length || !this.seats.size) return;
    for (const { txn } of told) if (txn) this.warned.add(txn as object);
    const places = told
      .slice(0, 5)
      .map(({ path }) => JSON.stringify(path))
      .join(', ');
    console.warn(
      `[@mmstack/primitives] an edit made while a transaction was open on a synced store was lost, at ${places}. Its place was gone when the transaction ended, a later edit took it back, or it was made in something that only an aborted transaction had put there. Pass \`onLost\` to \`transactionHold\` to hear of each one and tell the user.`,
    );
  }
  /** Tells what was lost, once the document is as it is to stay. The first raise is thrown. */
  private tellLost(): void {
    if (!this.untold.length || this.isBusy()) return;
    const lost = this.untold;
    this.untold = [];
    let raised: { readonly error: unknown } | undefined;
    for (const one of lost)
      // syncs that were given the same hook are told as one
      for (const onLost of new Set(this.listeners.values()))
        try {
          untracked(() => onLost(one));
        } catch (error) {
          raised ??= { error };
        }
    if (raised) throw raised.error;
  }
}

const sameLost = (a: Lost, b: Lost): boolean =>
  a.why === b.why &&
  a.txn === b.txn &&
  a.path.length === b.path.length &&
  a.path.every((step, i) => {
    const other = b.path[i];
    return typeof step === 'object' && typeof other === 'object'
      ? Object.is(step.key, other.key)
      : step === other;
  });
/** Of the writes that lost one place for one reason, as each letter typed there does, the last. */
const lastOfEach = (lost: readonly Lost[]): readonly Lost[] => {
  const alike = new Map<string, Lost[]>();
  for (const one of lost) {
    const at = one.path.map((s) => String(typeof s === 'object' ? s.key : s));
    const id = at.join('/');
    const met = alike.get(id) ?? [];
    alike.set(id, met);
    const n = met.findIndex((other) => sameLost(one, other));
    if (n < 0) met.push(one);
    else if (met[n].write < one.write) met[n] = one;
  }
  const last = new Set([...alike.values()].flat());
  return lost.filter((one) => last.has(one));
};

const diff = (from: unknown, to: unknown): StoreOp[] =>
  diffOps(from, to, { arrays: 'unit' });

const openTransaction = (): Transaction | undefined => {
  const txn = currentRecorder() as Transaction | null;
  return txn && !txn.closed ? txn : undefined;
};
