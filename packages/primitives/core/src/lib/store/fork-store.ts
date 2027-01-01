import {
  computed,
  type Signal,
  signal,
  untracked,
  type WritableSignal,
} from '@angular/core';
import {
  declareRecordOptions,
  recordsElsewhere,
  recordWrite,
} from '../concurrent/active-transaction';
import type { RecordOptions } from '../concurrent/transaction';
import { toWritable } from '../to-writable';
import { arrayStarts } from './fork-arrays';
import type { ArrayRoad } from './array-writes';
import {
  ABSENT,
  fieldOf,
  holdsAt,
  mergeSlot,
  narrowed,
  sameSlot,
  shown,
  takenBack,
  written,
  type Edits,
} from './fork-edits';
import { STORE_SHARED_OPTIONS } from './internals';
import { diffOps, type StoreOp } from './op-log';
import type { UnwrapOpaque } from './opaque';
import { isRecord, structEq } from './predicates';
import { toStore, type toStoreOptions } from './store';
import type { WritableSignalStore } from './types';

// Read in place, not by `isDevMode()`: only so a production build drops what stands behind it.
declare const ngDevMode: boolean | undefined;

/**
 * A 3-way merge of a forked value against a changed base: given the common `ancestor` (the base as
 * it was when the fork was last written, committed or discarded, or was made), `mine` (the fork's
 * value then) and `theirs` (the base now), return the reconciled value. It is asked again for each
 * change of the base, always with that same `ancestor` and `mine`: a read of the fork moves
 * neither. While the base has not changed since, it is not asked and the fork shows `mine`. Over a
 * base that is computed from something else, a change that is undone before anyone read the base is
 * no change.
 */
export type ReconcileFn<T> = (ancestor: T, mine: T, theirs: T) => T;

/**
 * How a fork reconciles when the base changes underneath it:
 *  - `'fine'` (default for immutable stores): the fork keeps its edits, each a path and the value
 *    it wants there, and shows the base as it is now with them written in. Any other path is the
 *    base's. Survives concurrent base changes. See {@link Fork} for what an edit is and when it
 *    ends. UNSUPPORTED on a mutable base (in-place mutation keeps the same reference, so a change
 *    cannot be told: `forkStore` warns and falls back to `'coarse'`).
 *  - `'coarse'`: whole-value re-link: any base change resets the WHOLE fork (drops staged writes).
 *    The cheapest strategy; correct when the base is held for the fork's lifetime (transitions).
 *    What counts as a change of the base is said at {@link ReconcileFn}.
 *    The default for a MUTABLE base.
 *  - a {@link ReconcileFn}: bring your own merge (e.g. Immer patches, array-by-id, CRDT-ish).
 *    NOTE: any reference-based 3-way merge has the same mutable-store problem as `'fine'`; on a
 *    mutable base a custom fn receives `ancestor === theirs` (the same mutated object).
 */
export type ForkStrategy<T> = 'fine' | 'coarse' | ReconcileFn<T>;

/**
 * A forked store: an isolated, writable overlay on a base store. Writes stay LOCAL to the fork
 * (the base is untouched); unedited paths read through to the base. `commit()` writes the fork's
 * value to the base; `discard()` drops the staged writes.
 *
 * What follows is about the default strategy, `'fine'`. The fork holds edits and shows the base as
 * it is now with them written in, so reading a fork never changes what it shows later.
 *
 * What makes an edit:
 *  - A write is compared with what the fork showed, key by key through plain records. Each
 *    difference is one edit; a write of what the fork already shows is none.
 *  - An array is one value. A changed array is an edit of the whole array, so a commit writes the
 *    whole array, also over a row that was changed in the base meanwhile, and nothing says so. Only
 *    `syncedFork` lays what the fork changed in it into the array as it is by then.
 *  - The order of keys is no edit. A record the base holds shows its keys in the base's order and
 *    the fork's new keys after them.
 *
 * How long an edit stays:
 *  - Until its commit is taken, a `discard()`, or the `rebase()` of a `SyncedFork`. The base
 *    reaching the edit's value, or passing through it, does not end it, nor does a commit that
 *    was not taken: it throws, and committing again sends the same edits.
 *  - A value typed and typed back is an edit too: when the base then changes there, the fork keeps
 *    the value that was typed. So is a key added and removed again: a fork that goes through
 *    thousands of those gets slower with each, until it is committed, discarded or rebased.
 *  - Where both changed the same path the fork shows its own value.
 *  - An edit beneath a record that the base removed or replaced is not shown and not committed. It
 *    is held, and shows again when the record is back; a commit ends it unsent.
 *  - A record written where the fork had put something else, or where the base had none, is one
 *    edit. Keys the base adds under it later are not shown, and a commit removes them.
 *
 * In a transaction the edits are what is recorded: when it aborts they are as they were before it,
 * also when the fork was committed or discarded inside. What others wrote, committed or discarded
 * on the fork meanwhile stays done; a field they wrote in a record that the transaction made keeps
 * that record.
 *
 * Reactivity note: the fork reads through a single signal, so a read subscribes to the whole
 * record (coarser than the base store's per-leaf tracking) and is worked out again on any base
 * change, along the edited paths only. A part that did not change keeps its object.
 */
export type Fork<T> = {
  /** The forked store: use it like any store (read/write/extend). */
  readonly store: WritableSignalStore<T>;
  /**
   * Write what the fork shows to the base. Every edit then ends, the ones that are not shown too,
   * and the fork follows the base as a new one would.
   *
   * It throws when the base does not show the written value right after: a store whose `equal`
   * calls the two values equal, a node whose parent is gone, or a store of `extendStore` that is
   * to lose a key. The fork then keeps every edit, and what the base did take of the write stays in
   * it (a `SyncedFork` sets it back).
   */
  commit(): void;
  /** Drop staged writes: the fork reads through to the base again. */
  discard(): void;
  /**
   * What a commit would change now, as structural ops against the CURRENT base (inspect, persist,
   * invert). An edit the base already shows, and one that is not shown, is held and not in here.
   */
  ops(): StoreOp[];
};

/**
 * Per-path 3-way merge by VALUE. A side whose value equals the ancestor made no change and yields
 * to the other side: `mine` equal to the ancestor takes the live base, `theirs` equal to the
 * ancestor keeps the fork's edit. When both sides changed a plain record, it merges key by key;
 * any other conflict (a leaf, an array, a type change) keeps the fork's value. Arrays are atomic
 * here (no positional merge); supply a {@link ReconcileFn} for array-aware merging.
 *
 * Equality is structural over plain data: plain records and plain arrays compare deeply,
 * primitives by `Object.is`, and everything else (a `Date`, `Map`, class instance, opaque value)
 * only by reference. So a side that edited a value and then wrote it back as a fresh copy counts
 * as unchanged: with ancestor `{ arr: [0] }`, a fork that wrote `[1]` and then a fresh `[0]`, and
 * a base now at `{ arr: [2] }`, the merge is `{ arr: [2] }`. A fork with the default strategy does
 * not go by this function and keeps such an edit, see {@link Fork}; one that is given `merge3` as
 * its {@link ReconcileFn} merges as described here.
 *
 * Fast path: before any deep compare, reference identity is checked first. A subtree the fork
 * never touched keeps its reference under copy-on-write writes (`toStore` rebuilds only the
 * edited path), so it is recognised as unchanged at the cost of one comparison, and only paths
 * whose references differ are compared by value.
 *
 * An absent key and a key holding `undefined` are different values here, because `diffOps` (and
 * so `Fork.ops()` and every sync layer built on it) turns one into the other with a `set` or a
 * `delete`. Presence merges like any value: a key the base deleted and the fork left alone is
 * absent, a key the fork deleted is absent, and only a deliberate `undefined` survives as a key.
 */
export function merge3<T>(ancestor: T, mine: T, theirs: T): T {
  return mergeSlot(ancestor, mine, theirs) as T;
}

/**
 * ForkStoreOptions, vivify/noUnionLeaves should remain the same & are automatically inherited, override carefully (advanced usecases)
 */
export type ForkStoreOptions<T> = toStoreOptions & {
  strategy?: ForkStrategy<T>;
};

/** What a fork holds over its base, by its strategy. `isFresh` asks as if it held nothing. */
type Draft<V> = {
  value(isFresh: boolean): V;
  write(showed: V, wrote: V): void;
  clear(): void;
  /** Whether it holds an edit at a path or around it. */
  holdsAt(path: readonly (string | number)[]): boolean;
  /** Keeps what it shows and gives up what the base shows by itself. */
  narrow(): void;
};

/** Sets a signal of the fork: a transaction that aborts puts it back. */
const keep = <V>(sig: WritableSignal<V>, next: V): void => {
  if (Object.is(untracked(sig), next)) return;
  recordWrite(sig as WritableSignal<unknown>);
  sig.set(next);
};

/** The base with the fork's edits written in. */
const editsOver = <V>(base: Signal<V>): Draft<V> => {
  const edits = signal<Edits | undefined>(undefined);
  declareRecordOptions(edits as WritableSignal<unknown>, {
    reconcile: takenBack as RecordOptions['reconcile'],
  });
  const value = (isFresh: boolean): V => {
    const held = edits();
    return shown(isFresh ? undefined : held, base()) as V;
  };
  return {
    value,
    write: (showed, wrote) =>
      keep(edits, written(untracked(edits), showed, wrote)),
    clear: () => keep(edits, undefined),
    holdsAt: (path) => holdsAt(untracked(edits), path),
    narrow: () =>
      untracked(() =>
        keep(
          edits,
          narrowed(edits(), written(undefined, base(), value(false))),
        ),
      ),
  };
};

const slotAt = (root: unknown, path: readonly (string | number)[]): unknown =>
  path.reduce<unknown>(
    (at, key) => (isRecord(at) ? fieldOf(at, String(key)) : ABSENT),
    root,
  );

/** The fork's own value while the base stands still, and the strategy's answer once it moved. */
const mergedOver = <V>(base: Signal<V>, merge: ReconcileFn<V>): Draft<V> => {
  // a new object for each change of the base: a base may change and hold the same value again
  const now = computed(() => ({ value: base() }));
  const fresh = () => {
    const at = untracked(now);
    return { at, mine: at.value };
  };
  const held = signal(fresh());
  const value = (isFresh: boolean): V => {
    const { at, mine } = held();
    const theirs = now();
    if (isFresh) return theirs.value;
    return at === theirs ? mine : merge(at.value, mine, theirs.value);
  };
  return {
    value,
    write: (showed, wrote) => {
      if (!Object.is(showed, wrote))
        keep(held, { at: untracked(now), mine: wrote });
    },
    clear: () => keep(held, fresh()),
    holdsAt: (path) =>
      untracked(
        () => !sameSlot(slotAt(value(false), path), slotAt(base(), path)),
      ),
    narrow: () => undefined,
  };
};

/** @internal How a fork of a synced store commits, and what tells whether that was taken. */
export type ForkSeat = {
  /** Runs the body as one write against what the fork has observed. */
  commit(body: () => void): void;
  /** How many writes the replica has stamped. It goes up when a commit is taken. */
  stamped(): number;
  /** From now on the fork has observed what the base shows. */
  observe(): void;
  /** A commit was taken: what the fork had observed is over, and the next one observes first. */
  forget(): void;
  /**
   * Runs a write of the base, and hands back what `read` gave as the base had taken it: before what
   * open transactions hold is shown on it again. Without it nothing is held.
   */
  readonly written?: (<R>(write: () => void, read: () => R) => R) | undefined;
  /** Where the arrays the fork writes are looked up. Without it a commit writes them as they are. */
  readonly arrays?: ArrayRoad | undefined;
};

const NOT_TAKEN =
  '[@mmstack/primitives] the store did not take the commit of a fork: right after it was set it does not show what the fork showed. A store drops a write when its `equal` calls the two values equal or when the parent of its node is gone, and a store made by `extendStore` keeps a key that a write leaves out. The fork still holds its edits. Mend the store or the edits and commit again, or discard them.';

/** @internal {@link forkStore}, with the seat of a synced one. Not in the public api. */
export function createFork<T extends Record<string, any>>(
  base: WritableSignalStore<T>,
  opt?: ForkStoreOptions<T>,
  seat?: ForkSeat,
): Fork<T> & { rebase(): void } {
  // A mutable base mutates in place, so its value reference is stable across changes and a change cannot be told by identity
  const mutableBase =
    typeof (base as { mutate?: unknown }).mutate === 'function';
  let strategy = opt?.strategy ?? (mutableBase ? 'coarse' : 'fine');
  if (mutableBase && strategy === 'fine') {
    if (typeof ngDevMode === 'undefined' || ngDevMode)
      console.warn(
        "[fork] strategy 'fine' relies on reference-identity change detection, but the base is a " +
          "mutable store (in-place mutation keeps the same reference) — falling back to 'coarse'.",
      );
    strategy = 'coarse';
  }

  type Value = UnwrapOpaque<T>;
  const source = base as unknown as Signal<Value>;
  const draft: Draft<Value> =
    strategy === 'fine'
      ? editsOver(source)
      : mergedOver(
          source,
          strategy === 'coarse'
            ? (_ancestor, _mine, theirs) => theirs // re-link to the new base (whole-value reset)
            : (strategy as unknown as ReconcileFn<Value>),
        );

  const arrays =
    seat?.arrays && arrayStarts(seat.arrays, (path) => draft.holdsAt(path));
  const clear = (): void => {
    draft.clear();
    arrays?.clear();
  };
  /** What a commit writes: what is staged, with the arrays folded into what the base shows. */
  const committed = (before: Value): Value => {
    const value = untracked(staged);
    return arrays ? arrays.resolve(before, value) : value;
  };

  // While a commit's call runs, others are told of it and may read or write the fork. Whether the
  // edits are still the fork's is then for the replica's number to say.
  let underway: { readonly from: number } | undefined;
  const isTaken = (): boolean =>
    !!underway && !!seat && seat.stamped() > underway.from;
  /** Drops the edits of a commit that was taken while its call still runs. */
  const settle = (): void => {
    if (!isTaken()) return;
    underway = undefined;
    clear();
    seat?.forget();
  };

  const staged: WritableSignal<Value> = toWritable(
    computed(() => draft.value(isTaken())),
    (wrote) => {
      settle();
      const showed = untracked(staged);
      arrays?.wrote(untracked(source), showed, wrote);
      draft.write(showed, wrote);
    },
    undefined,
    { pure: false },
  );
  // a write of the fork is undone by its edits, never by writing the old value
  recordsElsewhere(staged);
  const store = toStore(staged as unknown as WritableSignal<T>, {
    ...(base as any)[STORE_SHARED_OPTIONS],
    ...opt,
  }) as unknown as WritableSignalStore<T>;

  const written =
    seat?.written ??
    (<R>(write: () => void, read: () => R): R => {
      write();
      return read();
    });
  /** Sets the base to what the fork shows, and throws when it does not show that then. */
  const flush = (before: Value, value: Value): void => {
    const write = (): void => base.set(value);
    const read = (): Value => untracked(source);
    if (structEq(written(write, read), value)) return;
    // what a synced store took of it must not go out
    if (seat) base.set(before);
    throw new Error(NOT_TAKEN);
  };

  const commitTo = (to: ForkSeat): void => {
    settle();
    let own: { readonly from: number } | undefined;
    let isDone = false;
    let failed: { readonly error: unknown } | undefined;
    try {
      to.commit(() => {
        const from = to.stamped();
        const before = untracked(source);
        const value = committed(before);
        flush(before, value);
        if (!structEq(before, value)) {
          own = underway = { from };
          return;
        }
        // nothing to send: no number will tell, and others may write the fork before the call ends
        isDone = true;
        clear();
      });
      isDone = true;
    } catch (error) {
      failed = { error };
      isDone ||= !!own && to.stamped() > own.from;
    }
    if (own && underway === own) {
      underway = undefined;
      if (isDone) clear();
    }
    if (isDone)
      try {
        to.forget();
        to.observe();
      } catch (error) {
        failed ??= { error };
      }
    if (failed) throw failed.error;
  };

  return {
    store,
    commit: () => {
      if (seat) return commitTo(seat);
      flush(untracked(source), untracked(staged));
      clear();
    },
    discard: () => {
      settle();
      seat?.observe();
      clear();
    },
    rebase: () => {
      settle();
      seat?.observe();
      draft.narrow();
      arrays?.rebased(untracked(source));
    },
    ops: () => {
      const before = untracked(source);
      return diffOps(before, committed(before));
    },
  };
}

/**
 * Forks a store for isolated edits: a form draft, an agent's branch, a change staged for review.
 * The fork shows the base with its edits written in, `commit()` writes that to the base and
 * `discard()` drops the edits. Reading a fork never changes what it shows later. How long an edit
 * stays and what makes one is described at {@link Fork}, the choice of strategy at
 * {@link ForkStrategy}. To fork a synced store use `syncedFork`.
 *
 * ```ts
 * const base = store({ user: { name: 'Alice', age: 30 } });
 * const draft = forkStore(base);
 * draft.store.user.name.set('Bob'); // base.user.name() is still 'Alice'
 * base.user.age.set(31);            // draft.store.user() is { name: 'Bob', age: 31 }
 * draft.commit();                   // base.user() is { name: 'Bob', age: 31 }
 * ```
 */
export function forkStore<T extends Record<string, any>>(
  base: WritableSignalStore<T>,
  opt?: ForkStoreOptions<T>,
): Fork<T> {
  const { store, commit, discard, ops } = createFork(base, opt);
  return { store, commit, discard, ops };
}
