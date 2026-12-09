import { untracked, type WritableSignal } from '@angular/core';
import { isMutable } from '../mutable';
import { isStore } from '../store/internals';
import { isRecord } from '../store/predicates';
import { recordWrite, writeOutsideTransactions } from './active-transaction';
import {
  declareTracked,
  isWalked,
  storeAddressOf,
  type TrackHook,
  declareJournalProbe,
} from './journal-seam';
import { snapshot } from './snapshot';
import { supersedeOwner } from './transaction';
import { writeFace } from './write-face';

/**
 * What undoing one entry did. `'restored'`: it wrote the entry's `pre`. `'transferred'`: the next
 * live entry inherits its `pre`, nothing written. `'kept'`: a later writer explains the value (one
 * the journal was told of, one it saw on a tracked signal, or one it learnt of by consulting the
 * value), nothing written.
 */
export type UndoProvenance = 'restored' | 'transferred' | 'kept';

/** One write of a journaled transaction, as exposed for inspection. */
export interface TransactionJournalEntry<T = unknown> {
  /** From the journal's clock: increasing across every transaction of the journal. */
  readonly seq: number;
  /** The signal written: its tracked form when the journal tracks it, the store node when it is one. */
  readonly target: WritableSignal<T>;
  /** The value before this write. Undoing an earlier entry may hand its own `pre` on to this one. */
  readonly pre: T;
  /** The value this entry wrote. */
  readonly mine: T;
  /** The caller's attribution for this write; never read by the journal. */
  readonly tag: unknown;
  /** True while the entry is live: not undone, not cleared. */
  readonly open: boolean;
  /**
   * What undoing this entry did, part by part: one answer per part of the value it changed. Empty
   * until it is undone.
   */
  readonly undone: readonly {
    readonly path: readonly string[];
    readonly provenance: UndoProvenance;
  }[];
}

/**
 * One link of a target's write chain: a live entry, a write the journal was told of (`known`), or
 * a write to a tracked signal made outside any journaled transaction (`visitor`). Visitor writes
 * in a row are one link, holding the value the latest of them left.
 */
export type TransactionJournalLink =
  | { readonly kind: 'entry'; readonly entry: TransactionJournalEntry }
  | { readonly kind: 'known'; readonly seq: number | undefined }
  | { readonly kind: 'visitor'; readonly value: unknown };

export interface TransactionJournalOptions {
  /**
   * The clock entries take their `seq` from. Share it with your own events to order them against
   * the entries. Must strictly increase (the caller's obligation); the journal throws, before the
   * write lands, when it does not. Defaults to a counter.
   */
  readonly seq?: () => number;
  /**
   * When a target still holds an entry's `mine`. Defaults to `Object.is` (the reference rule); any
   * other equality changes which undos restore. In a store, records are compared key by key and
   * `equals` decides the values inside them. MUST be pure and must not throw; one that throws
   * leaves the undo writing nothing there, and its error is reported with the operation's.
   */
  readonly equals?: (a: unknown, b: unknown) => boolean;
  /**
   * Called once when a target's last live entry leaves, with the value it was left at: a historical
   * hold-end event (by delivery the target may be held again, with another value), nothing more.
   * For a store, the target is its root. The undo, restore or clear that released
   * it first finishes every state change, then calls back, in walk order, before it returns. A
   * callback may use the journal and other transactions (a write there starts a new hold); mutating
   * the releasing transaction throws. Errors do not stop the release: they are collected and thrown
   * once, as an `AggregateError`, when the operation is complete.
   */
  readonly onRelease?: (
    target: WritableSignal<unknown>,
    value: unknown,
  ) => void;
}

/**
 * A context over signals: per target, a write chain of the writes it knows about, and one seq
 * clock for every transaction it opens.
 *
 * A store and its members are one target, addressed by path: a write to a record in a store is a
 * write to each part it changes, and every other part keeps its own chain. A plain array is one
 * value. A signal that is not the root of a store is one value, whatever it holds.
 *
 * The journal knows a write when a transaction made it, when it was told (`write`), or when it
 * went through a signal the journal tracks (`track`), or a store built on one. Any other write (a
 * plain `set` on an untracked signal, another transaction) leaves no link: the journal learns of
 * it only by consulting the value when it undoes. Undo restores values, not invariants across
 * signals.
 */
export interface TransactionJournal {
  /** Open a journaled transaction. `tag` is the default tag of its entries. */
  begin(tag?: unknown): JournaledTransaction;
  /**
   * The tracked form of `sig`: the same value, and every write through it outside a journaled
   * transaction leaves a visitor link while the target is held. A store built on it
   * (`toStore(journal.track(sig))`) is tracked too: a write to one of its members is a visitor
   * write at that member's path. Writes to `sig` itself stay unseen. Tracking twice returns the same
   * signal.
   */
  track<T>(sig: WritableSignal<T>): WritableSignal<T>;
  /** Write `target` outside any transaction and tell the journal: a known link, no entry, no seq. */
  write<T>(target: WritableSignal<T>, value: T): void;
  /** True while `target`, or for a store member its store, has a live entry. */
  isHeld(target: WritableSignal<unknown>): boolean;
  /** While held: the value `target` had when the hold began. Otherwise its live value. */
  committedValue<T>(target: WritableSignal<T>): T;
  /** The write chain of `target`, oldest first, from its oldest live entry on; empty when not held. */
  chainOf(target: WritableSignal<unknown>): readonly TransactionJournalLink[];
}

/**
 * An undo log whose entries are inspectable, undoable one at a time, and movable into an
 * enclosing transaction. Every write is applied live and is its own entry.
 *
 * Undoing an entry removes it and yields where a later writer took over. The entry's `pre` passes
 * to the next link when that is a live entry (`transferred`). A live entry or a known write further
 * on explains the value (`kept`). Only visitor writes after it, or nothing: the value is consulted,
 * and `pre` written back when the target still holds the entry's `mine` (`restored`, else `kept`).
 * In a store this is decided for each part the entry changed; an object the entry created is taken
 * back or kept whole.
 */
export interface JournaledTransaction {
  /**
   * Write `target` live and append an entry. Throws once the transaction is closed, and while any
   * other write into the journal runs. The write is the journal's own: an enclosing
   * `createTransaction` or `startTransaction` does not record it.
   */
  set<T>(target: WritableSignal<T>, value: T, tag?: unknown): void;
  /**
   * {@link JournaledTransaction.set} with an updater applied to the current value. `pre` is taken
   * before the updater runs. While the write runs (the updater, the signal's `equal`), every other
   * write into this journal throws: updaters and equality hooks never write. The write completes only
   * if the updater catches such a refusal; an updater that throws skips the assignment and the
   * entry, and whatever it mutated in place stays, unrecorded. Updaters must be synchronous and
   * should be pure.
   */
  update<T>(
    target: WritableSignal<T>,
    fn: (value: T) => T,
    tag?: unknown,
  ): void;
  /** The live entries, oldest first. */
  entries(): readonly TransactionJournalEntry[];
  /**
   * Undo one live entry of this transaction and remove it; the transaction stays open. An entry no
   * longer live gives `'removed'` and does nothing. Throws for a live entry another transaction holds,
   * and for any object that is not an entry this journal handed out (a copy is not the entry). The
   * answer is the strongest of the entry's `undone` answers: `'restored'` when any part was written
   * back, else `'transferred'`, else `'kept'`.
   */
  undo(entry: TransactionJournalEntry): UndoProvenance | 'removed';
  /** Undo every live entry, newest first, and close (abort). A no-op once closed. */
  restore(): readonly {
    readonly entry: TransactionJournalEntry;
    readonly provenance: UndoProvenance;
  }[];
  /** Keep every write: each entry becomes a known link where it stands; close (commit). */
  clear(): void;
  /**
   * Move every live entry into `outer`, seq and chain position unchanged, and close (savepoint).
   * Releases nothing. Throws when either is closed, when `outer` is this transaction, or when it
   * belongs to another journal.
   */
  fold(outer: JournaledTransaction): void;
  /** True once restored, cleared or folded (and while restoring or clearing). */
  readonly closed: boolean;
  readonly tag: unknown;
}

interface Log {
  readonly journal: TransactionJournal;
  /** The live entries, oldest first (insertion order; a fold re-sorts by seq). */
  entries: Set<Entry>;
  state: 'open' | 'closing' | 'closed';
  /** True while an undo, restore or clear of this log runs (and its release callbacks with it). */
  releasing: boolean;
  /** Shared by every transaction of the journal: true while any write into it runs. */
  readonly guard: WriteGuard;
}

/** One per journal: true while a write into the journal runs (its updater, a signal's `equal`). */
interface WriteGuard {
  writing: boolean;
}

type Path = readonly string[];

/** A missing key; never shown to a caller. */
const GONE: unique symbol = Symbol('gone');

interface Entry {
  readonly seq: number;
  /** The signal as the caller named it (its tracked form when tracked, or the store node). */
  readonly target: WritableSignal<unknown>;
  /** The root the journal writes and keys its chains by. */
  readonly root: WritableSignal<unknown>;
  /** The path the caller named in that root. */
  readonly path: Path;
  pre: unknown;
  readonly mine: unknown;
  readonly tag: unknown;
  open: boolean;
  owner: Log;
  /** The lines it answers for. */
  lines: Line[];
  undone: { readonly path: Path; readonly provenance: UndoProvenance }[];
}

/** `unit`: a part a write changed. `field`: a held path beneath a unit. `inside`: its entry wrote beneath this path. */
interface Line {
  readonly kind: 'unit' | 'field' | 'inside';
  /** The entry that answers for it now. */
  entry: Entry;
  readonly path: Path;
  readonly key: string;
  readonly chain: Chain;
  pre: unknown;
  mine: unknown;
  /** A unit's fields. */
  readonly fields: Line[];
  node: ChainNode;
}

type Link =
  | { readonly kind: 'line'; readonly line: Line }
  | { readonly kind: 'known'; readonly seq: number | undefined }
  | { readonly kind: 'visitor'; value: unknown };

/** A link's place in its chain: a doubly linked list, so a line leaves it in O(1). */
interface ChainNode {
  link: Link;
  prev: ChainNode | null;
  next: ChainNode | null;
}

/** The write chain of one path of a root, oldest first. Two visitor links never stand in a row. */
interface Chain {
  readonly path: Path;
  readonly key: string;
  head: ChainNode | null;
  tail: ChainNode | null;
}

/** A held root: its chains by path, its live entries, and its value when the hold began. */
interface Root {
  readonly chains: Map<string, Chain>;
  entries: number;
  readonly frozen: unknown;
}

interface Unit {
  readonly path: Path;
  readonly pre: unknown;
  readonly mine: unknown;
}

const logs = new WeakMap<JournaledTransaction, Log>();

/** Any write into the journal is refused while another write into it runs: hooks never write. */
function refuseWrite(guard: WriteGuard, what: string): void {
  if (guard.writing)
    throw new Error(
      `transaction journal: ${what}() during a write into this journal (updaters and equality hooks must not write)`,
    );
}

/** Mutating calls are refused while the same transaction releases, or while the journal writes. */
function refuseReentry(log: Log, what: string): void {
  if (log.releasing)
    throw new Error(
      `transaction journal: ${what}() re-entered a transaction while it releases`,
    );
  refuseWrite(log.guard, what);
}

const UNCLONEABLE =
  'transaction journal: a mutable signal holding a value that cannot be cloned cannot be journaled; hold plain data or write it through a plain signal';

// ─── values ──────────────────────────────────────────────────────────────────────────────

const pathKey = (p: Path): string => JSON.stringify(p);
const startsWith = (p: Path, prefix: Path) =>
  prefix.length <= p.length && prefix.every((k, i) => p[i] === k);
const shown = (v: unknown) => (v === GONE ? undefined : v);
const INDEX = /^(0|[1-9]\d*)$/;

function child(v: unknown, k: string): unknown {
  return isRecord(v) && Object.hasOwn(v, k) ? v[k] : GONE;
}
function at(v: unknown, p: Path): unknown {
  return p.reduce<unknown>(child, v);
}
/** The value held at `k`: a record's key, or a slot of a plain array. */
function slot(v: unknown, k: string): unknown {
  if (Array.isArray(v)) return INDEX.test(k) && +k < v.length ? v[+k] : GONE;
  return child(v, k);
}
/** What a store reads at `k`: `__proto__` is no store key, so it reads nothing there. */
function member(v: unknown, k: string): unknown {
  return k === '__proto__' ? GONE : slot(v, k);
}
function rawAt(v: unknown, p: Path): unknown {
  return p.reduce<unknown>(member, v);
}
/** Whether a store can write `k` of `parent`: a key of a record other than `__proto__`, a slot of a plain array up to its end. */
function accepts(parent: unknown, k: string): boolean {
  if (k === '__proto__') return false;
  if (isRecord(parent)) return true;
  return Array.isArray(parent) && INDEX.test(k) && +k <= parent.length;
}
/** The path the journal keeps for a store path: a member inside a plain array is addressed as the array. */
function cut(v: unknown, p: Path): Path {
  if (Array.isArray(v)) return [];
  let x = v;
  for (let i = 0; i < p.length; i++) {
    x = member(x, p[i]);
    if (Array.isArray(x)) return p.slice(0, i + 1);
  }
  return p;
}
/** `v` with `value` at `p`, copied along the way; `GONE` removes the key. */
function put(v: unknown, p: Path, value: unknown): unknown {
  if (!p.length) return value;
  const [k, ...rest] = p;
  const copy = (Array.isArray(v) ? [...v] : { ...(v as object) }) as Record<
    string,
    unknown
  >;
  const next = put(slot(v, k), rest, value);
  if (next === GONE) delete copy[k];
  // an own data property whatever the key is called a record written whole may hold `__proto__`
  else
    Object.defineProperty(copy, k, {
      value: next,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  return copy;
}

const nodeLine = (n: ChainNode | null): Line | undefined =>
  n?.link.kind === 'line' ? n.link.line : undefined;

/**
 * Create a journal. Entries are opened with `journal.begin()`; see {@link JournaledTransaction}.
 *
 * @example
 * const journal = createTransactionJournal({ onRelease: (target, value) => publish(target, value) });
 * const count = journal.track(signal(0));
 * const tx = journal.begin();
 * tx.set(count, 1, 'first');
 * tx.set(count, 2, 'second');
 * for (const e of [...tx.entries()].reverse()) if (e.tag === 'second') tx.undo(e); // count: 1
 * tx.clear(); // count stays 1, released
 */
export function createTransactionJournal(
  options: TransactionJournalOptions = {},
): TransactionJournal {
  const equals = options.equals ?? Object.is;
  const roots = new Map<WritableSignal<unknown>, Root>();
  /** Every entry this journal made: the identity an undo is checked against. */
  const made = new WeakSet<Entry>();
  const rawOf = new WeakMap<WritableSignal<unknown>, WritableSignal<unknown>>();
  const trackedOf = new WeakMap<
    WritableSignal<unknown>,
    WritableSignal<unknown>
  >();
  const key = (t: WritableSignal<unknown>) => rawOf.get(t) ?? t;
  const face = (raw: WritableSignal<unknown>) => trackedOf.get(raw) ?? raw;
  /**
   * The journal's own write. No transaction records it, and a transaction that wrote the same
   * signal before yields to it: `Transaction.set` would have recorded `written`, its root or the
   * root's tracked form, and a signal that records its own writes names what it records.
   */
  const ownWrite = <R>(
    written: WritableSignal<unknown>,
    raw: WritableSignal<unknown>,
    fn: () => R,
  ): R =>
    writeOutsideTransactions(supersedeOwner, () => {
      for (const sig of new Set([written, raw, face(raw)]))
        if (!isStore(sig)) recordWrite(sig);
      return fn();
    });
  let last = 0;
  let patched = 0;
  let adoptedFields = 0;
  const guard: WriteGuard = { writing: false };

  const nextSeq = (): number => {
    const s = options.seq ? options.seq() : last + 1;
    if (!(s > last))
      throw new Error(
        `transaction journal: the clock gave ${s} after ${last}; it must strictly increase`,
      );
    return (last = s);
  };

  /** The root, the path in it, and the signal a write goes through. */
  const addressOf = (target: WritableSignal<unknown>) => {
    const a = storeAddressOf(target);
    if (a)
      return {
        root: key(a.root),
        path: a.path.map(String) as Path,
        source: a.source,
      };
    const raw = key(target);
    return { root: raw, path: [] as Path, source: raw };
  };
  /** A root that is not an immutable store's is one value. */
  const isPlain = (raw: WritableSignal<unknown>) =>
    !isWalked(raw) || isMutable(raw);
  const readBefore = (raw: WritableSignal<unknown>) => {
    const v = untracked(raw);
    return isMutable(raw) ? snapshot(v, UNCLONEABLE) : v;
  };

  /** Whether the root still holds `mine`: records by structure, anything else by `equals`. */
  const same = (a: unknown, b: unknown): boolean => {
    if (a === GONE || b === GONE) return a === b;
    if (!isRecord(a) || !isRecord(b)) return equals(a, b);
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((k) => Object.hasOwn(b, k) && same(a[k], b[k]))
    );
  };

  const append = (chain: Chain, link: Link): ChainNode => {
    const node: ChainNode = { link, prev: chain.tail, next: null };
    if (chain.tail) chain.tail.next = node;
    else chain.head = node;
    chain.tail = node;
    return node;
  };
  const unlink = (chain: Chain, node: ChainNode): void => {
    if (node.prev) node.prev.next = node.next;
    else chain.head = node.next;
    if (node.next) node.next.prev = node.prev;
    else chain.tail = node.prev;
    node.prev = node.next = null;
  };
  const chainAt = (r: Root, path: Path): Chain => {
    const k = pathKey(path);
    let chain = r.chains.get(k);
    if (!chain)
      r.chains.set(k, (chain = { path, key: k, head: null, tail: null }));
    return chain;
  };
  const addLine = (
    chain: Chain,
    kind: Line['kind'],
    entry: Entry,
    pre: unknown,
    mine: unknown,
  ): Line => {
    const line = {
      kind,
      entry,
      path: chain.path,
      key: chain.key,
      chain,
      pre,
      mine,
      fields: [],
    } as Omit<Line, 'node'> as Line;
    line.node = append(chain, { kind: 'line', line });
    return line;
  };
  const hasUnit = (chain: Chain) => {
    for (let n = chain.head; n; n = n.next)
      if (n.link.kind === 'line' && n.link.line.kind === 'unit') return true;
    return false;
  };

  /**
   * The units of a write that turned `before` into `after`, having named the store path `full`.
   * `inside` is true for a write that named a record: it wrote an equal value to each held leaf in
   * it that it did not change, and only "wrote inside" everywhere else it reaches.
   */
  const plan = (
    r: Root | undefined,
    plain: boolean,
    before: unknown,
    after: unknown,
    full: Path,
  ): { units: Unit[]; inside: boolean } => {
    const whole = (path: Path): Unit => ({
      path,
      pre: at(before, path),
      mine: at(after, path),
    });
    if (plain)
      return { units: [{ path: [], pre: before, mine: after }], inside: false };
    const named = cut(before, full);
    const units: Unit[] = [];
    const walk = (path: Path, b: unknown, a: unknown) => {
      if (Object.is(b, a)) return;
      if (!isRecord(b) || !isRecord(a))
        return void units.push({ path, pre: b, mine: a });
      for (const k of new Set([...Object.keys(b), ...Object.keys(a)]))
        walk([...path, k], child(b, k), child(a, k));
    };
    walk([], before, after);
    // a write under something that holds no members was dropped: it names no value
    if (
      full.length &&
      !accepts(rawAt(after, full.slice(0, -1)), full[full.length - 1])
    )
      return { units, inside: false };
    const overlap = (p: Path) =>
      units.some((u) => startsWith(u.path, p) || startsWith(p, u.path));
    const here = whole(named);
    if (!isRecord(here.pre) || !isRecord(here.mine)) {
      if (!overlap(named)) units.push(here);
      return { units, inside: false };
    }
    // a record was named: an equal value for every held leaf in it that the write did not change
    const leaves = [...(r?.chains.values() ?? [])]
      .filter(
        (c) =>
          startsWith(c.path, named) &&
          hasUnit(c) &&
          !isRecord(at(after, c.path)) &&
          isRecord(at(after, c.path.slice(0, -1))),
      )
      .sort((x, y) => x.path.length - y.path.length);
    for (const c of leaves) if (!overlap(c.path)) units.push(whole(c.path));
    return { units, inside: true };
  };

  /** The held chains above or beneath a unit (or the path a write that named a record named), not at a unit. */
  const overlapped = (
    held: readonly Chain[],
    units: readonly Unit[],
    named?: Path,
  ): Chain[] => {
    const atUnit = new Set(units.map((u) => pathKey(u.path)));
    const reach = named
      ? [...units.map((u) => u.path), named]
      : units.map((u) => u.path);
    return held.filter(
      (c) =>
        !atUnit.has(c.key) &&
        reach.some((p) => startsWith(p, c.path) || startsWith(c.path, p)),
    );
  };

  /** A write outside any transaction that the journal sees: a link in every held chain it overlaps. */
  const land = (
    raw: WritableSignal<unknown>,
    full: Path,
    before: unknown,
    after: unknown,
    link: { readonly kind: 'known' } | { readonly kind: 'visitor' },
  ): void => {
    const r = roots.get(raw);
    if (!r) return;
    const { units, inside } = plan(r, isPlain(raw), before, after, full);
    const held = [...r.chains.values()];
    const keys = new Set(units.map((u) => pathKey(u.path)));
    const reached = [
      ...held.filter((c) => keys.has(c.key)),
      ...overlapped(held, units, inside ? full : undefined),
    ];
    for (const chain of reached) {
      if (link.kind === 'known') {
        append(chain, { kind: 'known', seq: undefined });
        continue;
      }
      const value = at(after, chain.path);
      const tail = chain.tail?.link;
      // two visitor writes in a row are one link
      if (tail?.kind === 'visitor') tail.value = value;
      else append(chain, { kind: 'visitor', value });
    }
  };

  /** One running undo / restore / clear: hook errors, and the releases its first phase settled. */
  interface Operation {
    readonly errors: unknown[];
    readonly released: {
      readonly raw: WritableSignal<unknown>;
      readonly value: unknown;
    }[];
  }
  const operations: Operation[] = [];
  const operation = () => operations[operations.length - 1];

  const dropLine = (line: Line) => {
    line.entry.lines = line.entry.lines.filter((x) => x !== line);
  };

  /** Drop what lies before each chain's oldest unit or field; release when no entry is left (callback later). */
  const settle = (raw: WritableSignal<unknown>): void => {
    const r = roots.get(raw);
    if (!r) return;
    for (const [k, chain] of r.chains) {
      for (
        let head = chain.head;
        head &&
        nodeLine(head)?.kind !== 'unit' &&
        nodeLine(head)?.kind !== 'field';
        head = chain.head
      ) {
        const line = nodeLine(head);
        if (line) dropLine(line);
        unlink(chain, head);
      }
      if (!chain.head) r.chains.delete(k);
    }
    if (r.entries > 0) return;
    roots.delete(raw);
    operation().released.push({ raw, value: untracked(raw) });
  };

  /**
   * Carry an undo, restore or clear of `log` through two phases. First every state change: entries
   * closed or removed, chains and holds settled. Then the release callbacks, in walk order, with the
   * values the targets were released at. Neither a hook nor a callback can stop it, and a callback
   * may not re-enter `log`. Errors are rethrown once, together, after both phases.
   */
  const releasing = <R>(log: Log, fn: () => R): R => {
    const op: Operation = { errors: [], released: [] };
    operations.push(op);
    log.releasing = true;
    let out: R;
    try {
      try {
        out = untracked(fn);
      } finally {
        operations.pop();
      }
      untracked(() => {
        for (const { raw, value } of op.released) {
          try {
            options.onRelease?.(face(raw), value);
          } catch (e) {
            op.errors.push(e);
          }
        }
      });
    } finally {
      log.releasing = false;
    }
    if (op.errors.length)
      throw new AggregateError(
        op.errors,
        'transaction journal: a hook or onRelease threw',
      );
    return out;
  };

  /** Undo one live entry, each unit it answers for deepest first, in one write of its root. */
  const undoEntry = (e: Entry): UndoProvenance => {
    e.open = false;
    e.owner.entries.delete(e);
    const plain = isPlain(e.root);
    const errors = operation().errors;
    let value = untracked(e.root);
    let wrote = false;
    const answers: { path: Path; provenance: UndoProvenance }[] = [];

    /** Leave its chain; two visitor links that now stand in a row are one. */
    const leave = (line: Line) => {
      const { prev, next } = line.node;
      unlink(line.chain, line.node);
      if (prev?.link.kind === 'visitor' && next?.link.kind === 'visitor')
        unlink(line.chain, prev);
    };
    /** `v` with `u.pre` written back, and into it the `pre` of each of its fields. */
    const takeBack = (
      u: Line,
      v: unknown,
    ): { value: unknown; patched: number } => {
      let out = put(v, u.path, u.pre);
      let n = 0;
      // outer fields first: an inner one needs its parent back before it can be written
      const fields = [...u.fields].sort(
        (x, y) => x.path.length - y.path.length,
      );
      for (const f of fields) {
        if (!isRecord(at(out, f.path.slice(0, -1)))) continue;
        if (same(at(out, f.path), f.pre)) continue;
        out = put(out, f.path, f.pre);
        n++;
      }
      return { value: out, patched: n };
    };
    /**
     * Hand `pre` to the line `to`. What its entry holds beneath that path was read from the value
     * `to` had before: it is read from the handed value again (a finer `pre` then comes from the
     * fields of the line that hands over, right after).
     */
    const handOver = (to: Line, pre: unknown) => {
      to.pre = pre;
      if (to.kind === 'unit' && to.key === pathKey(to.entry.path))
        to.entry.pre = shown(pre);
      const unit =
        to.kind === 'unit'
          ? to
          : to.entry.lines.find((l) => l.fields.includes(to));
      for (const f of unit?.fields ?? [])
        if (f !== to && startsWith(f.path, to.path))
          f.pre = at(pre, f.path.slice(to.path.length));
    };
    const consult = (u: Line): UndoProvenance => {
      try {
        const under =
          !u.path.length || isRecord(at(value, u.path.slice(0, -1)));
        const mine = plain
          ? equals(value, u.mine)
          : same(at(value, u.path), u.mine);
        if (!under || !mine) return 'kept';
        const back = takeBack(u, value);
        value = back.value;
        patched += back.patched;
      } catch (err) {
        // hooks must be pure and must not throw; if one does, the walk goes on and the error is reported
        errors.push(err);
        return 'kept';
      }
      wrote = true;
      return 'restored';
    };

    const units = e.lines
      .filter((l) => l.kind === 'unit')
      .sort((a, b) => b.path.length - a.path.length);
    guard.writing = true;
    try {
      for (const u of units) {
        const next = u.node.next;
        const heir = nodeLine(next);
        let p: UndoProvenance;
        // only visitors or nothing after it: visitor links never stand in a row
        if (!next || (next.link.kind === 'visitor' && !next.next))
          p = consult(u);
        else if (heir) {
          p = 'transferred';
          if (heir.kind === 'inside') {
            // the entry that wrote inside this unit answers for it from now on
            unlink(u.chain, next);
            dropLine(heir);
            adoptedFields += u.fields.length;
            for (const line of [u, ...u.fields]) {
              line.entry = heir.entry;
              heir.entry.lines.push(line);
            }
            answers.push({ path: u.path, provenance: p });
            continue;
          }
          handOver(heir, u.pre);
        } else p = 'kept';
        // a field hands its `pre` on like any line; it is never consulted by itself
        for (const f of u.fields) {
          const n = nodeLine(f.node.next);
          if (n && n.kind !== 'inside') handOver(n, f.pre);
          leave(f);
        }
        leave(u);
        answers.push({ path: u.path, provenance: p });
      }
      for (const line of e.lines) if (line.kind === 'inside') leave(line);
      e.lines = [];
      if (wrote) {
        try {
          ownWrite(e.root, e.root, () => e.root.set(value));
        } catch (err) {
          errors.push(err);
          // nothing was written back
          for (const a of answers)
            if (a.provenance === 'restored') a.provenance = 'kept';
        }
      }
    } finally {
      guard.writing = false;
    }
    e.undone = answers;
    (roots.get(e.root) as Root).entries--;
    settle(e.root);
    const ps = answers.map((a) => a.provenance);
    return ps.includes('restored')
      ? 'restored'
      : ps.includes('transferred')
        ? 'transferred'
        : 'kept';
  };

  const journal: TransactionJournal = {
    begin: (tag) => {
      const log: Log = {
        journal,
        entries: new Set(),
        state: 'open',
        releasing: false,
        guard,
      };
      /** `pre` is taken before `next` runs, so an updater that mutates in place cannot reach it. */
      const write = <T>(
        target: WritableSignal<T>,
        next: (current: T) => T,
        own: unknown,
      ) => {
        refuseReentry(log, 'set');
        if (log.state !== 'open')
          throw new Error('transaction journal: set() on a closed transaction');
        const address = addressOf(target as WritableSignal<unknown>);
        const seq = nextSeq();
        const raw = address.root;
        const source = address.source as WritableSignal<T>;
        const plain = isPlain(raw);
        const before = readBefore(raw);
        const current = untracked(source);
        const pre =
          address.source === raw
            ? before
            : isMutable(source)
              ? snapshot(current, UNCLONEABLE)
              : current;
        let value: T;
        guard.writing = true;
        try {
          value = ownWrite(source as WritableSignal<unknown>, raw, () => {
            const v = next(current);
            source.set(v);
            return v;
          });
        } finally {
          guard.writing = false;
        }
        // a plain root keeps what was written, as a signal's equality may have kept the old value
        const after = plain && address.source === raw ? value : untracked(raw);
        const held = roots.get(raw);
        const { units, inside } = plan(
          held,
          plain,
          before,
          after,
          address.path,
        );
        const e: Entry = {
          seq,
          target: storeAddressOf(target)
            ? (target as WritableSignal<unknown>)
            : face(raw),
          root: raw,
          path: address.path,
          pre,
          mine: value,
          tag: own ?? tag,
          open: true,
          owner: log,
          lines: [],
          undone: [],
        };
        made.add(e);
        log.entries.add(e);
        let r = held;
        if (!r)
          roots.set(
            raw,
            (r = { chains: new Map(), entries: 0, frozen: before }),
          );
        r.entries++;
        const chains = [...r.chains.values()];
        const mine = units.map((u) => {
          const line = addLine(chainAt(r, u.path), 'unit', e, u.pre, u.mine);
          e.lines.push(line);
          return line;
        });
        for (const chain of overlapped(
          chains,
          units,
          inside ? address.path : undefined,
        )) {
          const above = mine.find((u) => startsWith(chain.path, u.path));
          const line = above
            ? addLine(
                chain,
                'field',
                e,
                at(before, chain.path),
                at(after, chain.path),
              )
            : addLine(chain, 'inside', e, undefined, undefined);
          above?.fields.push(line);
          e.lines.push(line);
        }
      };
      const txn: JournaledTransaction = {
        set: (target, value, own) => write(target, () => value, own),
        update: (target, fn, own) => write(target, fn, own),
        entries: () => [...log.entries],
        undo: (entry) => {
          refuseReentry(log, 'undo');
          const e = entry as Entry;
          // An entry is an identity: a copy (a store, a log, devtools) is refused, never searched for.
          if (!made.has(e))
            throw new Error(
              'transaction journal: undo() of an object that is not an entry of this journal',
            );
          if (!e.open) return 'removed';
          if (e.owner !== log)
            throw new Error(
              'transaction journal: undo() of an entry another transaction holds',
            );
          return releasing(log, () => undoEntry(e));
        },
        restore: () => {
          refuseReentry(log, 'restore');
          if (log.state !== 'open') return [];
          log.state = 'closing';
          const out: {
            entry: TransactionJournalEntry;
            provenance: UndoProvenance;
          }[] = [];
          releasing(log, () => {
            try {
              for (const e of [...log.entries].reverse())
                if (e.open && e.owner === log)
                  out.push({ entry: e, provenance: undoEntry(e) });
            } finally {
              log.entries = new Set();
              log.state = 'closed';
            }
          });
          return out;
        },
        clear: () => {
          refuseReentry(log, 'clear');
          if (log.state !== 'open') return;
          log.state = 'closing';
          const touched = new Set<WritableSignal<unknown>>();
          for (const e of log.entries) {
            e.open = false;
            for (const line of e.lines)
              line.node.link = { kind: 'known', seq: e.seq };
            e.lines = [];
            (roots.get(e.root) as Root).entries--;
            touched.add(e.root);
          }
          log.entries = new Set();
          log.state = 'closed';
          releasing(log, () => touched.forEach(settle));
        },
        fold: (outer) => {
          refuseReentry(log, 'fold');
          const into = logs.get(outer);
          if (!into || into.journal !== journal)
            throw new Error(
              'transaction journal: fold() into a transaction of another journal',
            );
          refuseReentry(into, 'fold');
          if (log.state !== 'open')
            throw new Error(
              'transaction journal: fold() of a closed transaction',
            );
          if (into === log)
            throw new Error('transaction journal: fold() into itself');
          if (into.state !== 'open')
            throw new Error(
              'transaction journal: fold() into a closed transaction',
            );
          for (const e of log.entries) e.owner = into;
          into.entries = new Set(
            [...into.entries, ...log.entries].sort((a, b) => a.seq - b.seq),
          );
          log.entries = new Set();
          log.state = 'closed';
        },
        get closed() {
          return log.state !== 'open';
        },
        tag,
      };
      logs.set(txn, log);
      return txn;
    },
    track: <T>(sig: WritableSignal<T>): WritableSignal<T> => {
      const raw = key(sig as WritableSignal<unknown>);
      const existing = trackedOf.get(raw);
      if (existing) return existing as WritableSignal<T>;
      let depth = 0;
      let pending: { path: Path; before: unknown } | undefined;
      // a write that reaches another tracked write while it runs is part of the outer one
      const hook: TrackHook = {
        raw,
        before: (path, write) => {
          refuseWrite(guard, write);
          if (depth === 0 && roots.has(raw))
            pending = { path: path.map(String), before: readBefore(raw) };
          depth++;
        },
        after: (landed) => {
          depth--;
          if (depth > 0 || !pending) return;
          const p = pending;
          pending = undefined;
          if (landed)
            land(raw, p.path, p.before, untracked(raw), { kind: 'visitor' });
        },
      };
      const tracked = writeFace(raw, {
        before: (write) => hook.before([], write),
        settled: (_, landed) => hook.after(landed),
      });
      rawOf.set(tracked, raw);
      trackedOf.set(raw, tracked);
      declareTracked(tracked, hook);
      return tracked as WritableSignal<T>;
    },
    write: (target, value) => {
      refuseWrite(guard, 'write');
      const address = addressOf(target as WritableSignal<unknown>);
      const raw = address.root;
      const before = roots.has(raw) ? readBefore(raw) : undefined;
      ownWrite(address.source, raw, () => address.source.set(value));
      if (roots.has(raw))
        land(raw, address.path, before, untracked(raw), { kind: 'known' });
    },
    isHeld: (target) => roots.has(addressOf(target).root),
    committedValue: <T>(target: WritableSignal<T>): T => {
      const address = addressOf(target as WritableSignal<unknown>);
      const r = roots.get(address.root);
      if (!r) return untracked(target);
      return shown(rawAt(r.frozen, address.path)) as T;
    },
    chainOf: (target) => {
      const address = addressOf(target);
      const r = roots.get(address.root);
      if (!r) return [];
      const path = isPlain(address.root)
        ? []
        : cut(untracked(address.root), address.path);
      const out: TransactionJournalLink[] = [];
      for (let n = r.chains.get(pathKey(path))?.head ?? null; n; n = n.next) {
        const l = n.link;
        out.push(
          l.kind === 'line'
            ? { kind: 'entry', entry: l.line.entry }
            : l.kind === 'known'
              ? { kind: 'known', seq: l.seq }
              : { kind: 'visitor', value: shown(l.value) },
        );
      }
      return out;
    },
  };
  const chainTexts = (root: WritableSignal<unknown>) => {
    const out = new Map<string, string>();
    for (const [k, c] of roots.get(root)?.chains ?? []) {
      const parts: string[] = [];
      for (let n = c.head; n; n = n.next) {
        const l = n.link;
        parts.push(
          l.kind === 'line'
            ? `${l.line.kind === 'unit' ? 'e' : l.line.kind[0]}${l.line.entry.seq}`
            : l.kind === 'known'
              ? `k${l.seq ?? ''}`
              : 'v',
        );
      }
      out.set(k, parts.join());
    }
    return out;
  };
  const count = () => {
    let chains = 0;
    let links = 0;
    let visitorLinks = 0;
    let entries = 0;
    for (const r of roots.values()) {
      entries += r.entries;
      for (const c of r.chains.values()) {
        chains++;
        for (let n = c.head; n; n = n.next) {
          links++;
          if (n.link.kind === 'visitor') visitorLinks++;
        }
      }
    }
    return {
      chains,
      links,
      visitorLinks,
      frozen: roots.size,
      entries,
      patched,
      adoptedFields,
    };
  };
  declareJournalProbe(journal, { count, chains: chainTexts });
  return journal;
}
