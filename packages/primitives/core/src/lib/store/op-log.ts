import {
  computed,
  effect,
  inject,
  Injector,
  signal,
  type Signal,
  untracked,
  type WritableSignal,
} from '@angular/core';
import { isMutable } from '../mutable';
import { STORE_KIND, type StoreKind } from './internals';
import { isOpaque } from './opaque';
import { isRecord, structEq } from './predicates';

// Read in place, not by `isDevMode()`: only so a production build drops what stands behind it.
declare const ngDevMode: boolean | undefined;

type Key = string | number;

/**
 * One structural operation. `set` on a key that did not previously exist carries NO `prev`
 * property (an absent key is not the same as a key holding `undefined` — the merge3 lesson),
 * which is what lets {@link invertBatch} invert an add into a delete. A JSON text transport
 * collapses an own `prev: undefined` into an absent `prev` (structured-clone and in-process
 * channels preserve the distinction) — wire-serialized batches were already not invertible,
 * see {@link invertBatch}.
 *
 * `clear` is a sync-layer intent, not a value change: it retires a per-path register (the
 * observed-remove half of a subtree replace) and contributes NOTHING to a value: {@link applyOps}
 * treats it as a no-op and the structural diff ({@link diffOps}) never emits one. Only the sync
 * emission layer produces clears; they ride batches so undo/rebase plumbing can pass them through.
 */
export type StoreOp =
  | { kind: 'set'; path: readonly Key[]; next: unknown; prev?: unknown }
  | { kind: 'delete'; path: readonly Key[]; prev: unknown }
  | { kind: 'clear'; path: readonly Key[] };

/**
 * Delivered beside an emitted batch, to subscribers only (never part of the batch, so nothing new
 * reaches a transport). `root` is the value the batch's ops produce from the value they were
 * diffed from, captured when the batch was emitted: a subscriber notified later (a deferred sync
 * envelope) still sees the root of THIS change, not the store as it is by then. For an `opSync`
 * emission reconciled to its fold result, `root` stays the raw result of the ops, a value the store
 * may never have held; `shown` is what it held.
 */
export type EmitContext = {
  readonly root?: unknown;
  /**
   * Set by `opLog` and passed on by `opSync`: the value the batch was diffed from, the very object
   * the source held before the batch's ops. A subscriber that moves the source from where it
   * stood before this change starts from this object, so untouched values, and the root itself,
   * keep their identity.
   */
  readonly from?: unknown;
  /**
   * Set by `opSync`: the value the source held right after this emission, once the write landed
   * as the registers fold it. It is `root` itself unless the emission was reconciled; then it can
   * differ from `root`, and it is the very `from` object when the write showed nothing.
   */
  readonly shown?: unknown;
  /**
   * Set by `opSync`: the raw ops the envelope was stamped from (before cites, epochs and expansion
   * clears) and whether they were stamped as an authority override — the write's intent, what a
   * later re-stamp rebuilds from.
   */
  readonly raws?: readonly StoreOp[];
  readonly bump?: boolean;
};

/** One emission: every op derived from one commit window (a tick), in path order. */
export type OpBatch = {
  /** Identifies the emitting log — filter your own batches on a shared transport. */
  readonly origin: string;
  /** Per-log monotonic batch counter. */
  readonly version: number;
  readonly ops: readonly StoreOp[];
};

/**
 * Drives an {@link opLog}'s emission reaction. Given the `run` closure (which reads the source in
 * a tracking context and flushes the delta), a driver arranges for `run` to execute now and again
 * on every subsequent change, returning a handle that stops it. The default driver is an Angular
 * `effect` (needs an injector). Supply a custom driver to run an opLog with NO injector; a
 * renderer-independent one built on `@angular/core/primitives/signals` `createWatch` ships as
 * `microtaskOpLogDriver` from `@mmstack/worker/host` (the Web Worker seam).
 */
export type OpLogDriver = (run: () => void) => { destroy(): void };

export type CreateOpLogOptions = {
  /** Transport identity for emitted batches. Defaults to a random id. */
  readonly origin?: string;
  /** Injection context for the default effect-based driver (required outside one). */
  readonly injector?: Injector;
  /**
   * Replaces the default Angular-`effect` emission driver. Supply a custom driver (e.g.
   * `microtaskOpLogDriver` from `@mmstack/worker/host`) to run an opLog with NO injector. When
   * given, `injector` is ignored and no injection context is required.
   */
  readonly driver?: OpLogDriver;
  /**
   * How emission diffs the source (see {@link DiffOpsOptions}). Absent: arrays per index, added
   * containers whole. `{ added: policy }` lets an app emit an added container leaf-wise (or per
   * path); `{ arrays: 'unit' }` emits every changed array as one `set`.
   */
  readonly emit?: DiffOpsOptions;
};

// oxlint-disable-next-line no-unused-vars
export type OpLog<T extends object> = {
  /**
   * Ordered, lossless delivery of every emitted batch. Synchronous — don't write back into
   * the observed source from inside a callback (route remote data through {@link OpLog.apply}).
   * The second argument carries the root the batch was diffed TO ({@link EmitContext}).
   */
  subscribe(cb: (batch: OpBatch, ctx?: EmitContext) => void): () => void;
  /** The most recent batch — a lossy sampling view (devtools); use `subscribe` for transport. */
  readonly latest: Signal<OpBatch | null>;
  /**
   * Synchronously diff the source and emit any pending change NOW, rather than waiting for the
   * driver's scheduled run (an app tick, or a custom driver's microtask). Idempotent
   * and coalescing: writes since the last emission compose into one batch, and a `flush()` with
   * nothing pending is a no-op. Use it to make emission deterministic — the worker host calls it
   * to settle its mirror synchronously (tests), and it underpins the flush-before-apply honesty of
   * {@link OpLog.apply}. Independent of the driver: a later scheduled run simply finds no diff.
   */
  flush(): void;
  /**
   * `true` while the source holds a write this log has not taken up yet: from the write until the
   * next emission (the driver's run or a `flush()`). A write that changes no value still reads
   * `true` until then. Not kept after `destroy()`.
   */
  readonly behind: Signal<boolean>;
  /**
   * Applies ops (a remote batch, a persisted journal entry, an {@link invertBatch} result)
   * atomically: ONE `set`, one notification wave. Also advances this log's diff baseline in
   * the same step, so an applied batch produces NO echo emission — sync loops terminate by
   * construction. Local writes pending in the current tick are flushed (emitted) first, so
   * they are never silently folded into the applied baseline.
   */
  apply(ops: OpBatch | readonly StoreOp[]): void;
  /** Stops observing and drops subscribers. Also happens when the injection context dies. */
  destroy(): void;
};

/** How many calls are in progress to code that is called for an answer only. */
export type AskedCalls = { running: number };

/** Runs `fn`, which may reach code that is called for an answer only, and counts it meanwhile. */
export const whileAsked = <R>(calls: AskedCalls, fn: () => R): R => {
  calls.running++;
  try {
    return fn();
  } finally {
    calls.running--;
  }
};

/** What a replica built on the log hands it. Internal: not in the public api. */
export type ReplicaSeat<T extends object> = {
  /** Counted up around the code the log calls for an answer. */
  readonly calls: AskedCalls;
  /** Replaces the flush of the driver's run. */
  readonly onRun: () => void;
  /**
   * Takes the place of the subscribers and of the baseline's move: `ops` lead from `from` to
   * `root`. The replica calls `moveBaseline` once the write is taken up; until then it is pending.
   */
  readonly takeUp: (ops: readonly StoreOp[], root: T, from: T) => void;
};

/** An {@link OpLog} with what a replica built on it needs. Internal: not in the public api. */
export type ReplicaLog<T extends object> = OpLog<T> & {
  /** The value the last emission, apply or `moveBaseline` left off at. */
  baseline(): T;
  /** Moves the baseline alone: what differs from `root` afterwards is a pending write. */
  moveBaseline(root: T): void;
  /** Whether the source, read now, holds a write not taken up. Raises when it cannot be read. */
  pending(): boolean;
  /** Whether that write is there and taking it up has not already raised on this very value. */
  worthRetrying(): boolean;
};

function generateOrigin(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  if (c?.getRandomValues)
    return Array.from(c.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
  // the time prefix keeps it non-empty even when Math.random() returns 0
  return Date.now().toString(36) + Math.random().toString(36).substring(2);
}

const isPlainArray = (v: unknown): v is unknown[] =>
  Array.isArray(v) && !isOpaque(v);

/**
 * Reference-identity-pruned structural diff — the same short-circuit discipline as `merge3`:
 * an untouched subtree kept its reference (the store's copy-on-write contract), so the walk
 * descends only where refs differ. O(changed paths), not O(tree). `unit` = the `'unit'` array mode.
 */
function diffNode(
  prev: unknown,
  next: unknown,
  path: readonly Key[],
  ops: StoreOp[],
  added?: AddedPolicy,
  unit = false,
): void {
  if (Object.is(prev, next)) return;

  if (isRecord(prev) && isRecord(next)) {
    for (const key of Object.keys(prev)) {
      if (!Object.hasOwn(next, key))
        ops.push({ kind: 'delete', path: [...path, key], prev: prev[key] });
    }
    for (const key of Object.keys(next)) {
      if (!Object.hasOwn(prev, key)) {
        // added key: deliberately NO `prev` property (absent ≠ undefined)
        if (added) addValue(next[key], [...path, key], ops, added);
        else ops.push({ kind: 'set', path: [...path, key], next: next[key] });
      } else {
        diffNode(prev[key], next[key], [...path, key], ops, added, unit);
      }
    }
    return;
  }

  if (isPlainArray(prev) && isPlainArray(next)) {
    if (unit) {
      // one unit: equal values (a rebuilt-but-equal array) emit nothing, anything else one `set`
      if (!structEq(prev, next)) ops.push({ kind: 'set', path, prev, next });
      return;
    }
    // same length → per-index descent (matches `arr[i].x.set(...)` writes); a length
    // change is a whole unit — index attribution lies under insert/remove/reorder
    if (prev.length === next.length) {
      for (let i = 0; i < next.length; i++)
        diffNode(prev[i], next[i], [...path, i], ops, added);
      return;
    }
    ops.push({ kind: 'set', path, prev, next });
    return;
  }

  // leaf / type change / opaque — one unit, prev present (the slot existed)
  ops.push({ kind: 'set', path, prev, next });
}

/**
 * An added value under an `added` policy. A plain record the policy marks `'leaves'` becomes an
 * empty-record anchor followed by its children, recursively (the policy is asked again for every
 * nested record); anything else (a `'whole'` record, a leaf, an array, an opaque value) is one add.
 * The anchor is what lets the leaves materialize on a peer: the converging register only grafts a
 * deep write through containers that exist in the nearest ancestor register's value.
 */
function addValue(
  value: unknown,
  path: readonly Key[],
  ops: StoreOp[],
  added: AddedPolicy,
): void {
  const mode = !isRecord(value)
    ? 'whole'
    : typeof added === 'function'
      ? added(path, value)
      : added;
  if (mode !== 'leaves') {
    ops.push({ kind: 'set', path, next: value });
    return;
  }
  const record = value as Record<string, unknown>;
  ops.push({ kind: 'set', path, next: {} });
  for (const key of Object.keys(record))
    addValue(record[key], [...path, key], ops, added);
}

/** A key a write may target: any string but `'__proto__'`, or a non-negative integer index. */
const isSafeSegment = (seg: unknown): boolean =>
  typeof seg === 'string'
    ? seg !== '__proto__'
    : Number.isInteger(seg) && (seg as number) >= 0;

const IGNORED: unique symbol = Symbol('ignored');

/** A canonical array index as a property key (`'length'` and `'01'` are not). */
const INDEX_KEY = /^(?:0|[1-9]\d*)$/;

/**
 * Immutably applies one op along its path, vivifying missing records `'auto'`-style. An index
 * write never changes an array's length: an op that would write an index the array does not
 * hold, delete in an array, or create an array returns {@link IGNORED} and changes nothing.
 */
function applyAt(
  container: unknown,
  path: readonly Key[],
  idx: number,
  op: Exclude<StoreOp, { kind: 'clear' }>,
): unknown {
  const seg = path[idx];
  const last = idx === path.length - 1;
  let base: Record<Key, unknown> | unknown[];
  if (isPlainArray(container)) {
    const key = String(seg);
    if (
      (last && op.kind === 'delete') ||
      !INDEX_KEY.test(key) ||
      !Object.hasOwn(container, key)
    )
      return IGNORED;
    base = container.slice();
  } else if (isRecord(container)) {
    base = { ...container };
  } else {
    if (typeof seg === 'number') return IGNORED;
    base = {};
  }

  if (last) {
    if (op.kind === 'delete') delete (base as Record<Key, unknown>)[seg];
    else (base as Record<Key, unknown>)[seg] = op.next;
    return base;
  }

  const child = applyAt((base as Record<Key, unknown>)[seg], path, idx + 1, op);
  if (child === IGNORED) return IGNORED;
  (base as Record<Key, unknown>)[seg] = child;
  return base;
}

/**
 * Pure, store-free application of ops onto a plain root value, returning the next immutable root
 * (structural-sharing along op paths, missing containers vivified `'auto'`-style). This is the
 * same transform {@link OpLog.apply} runs, extracted so a replica can fold a received batch into
 * a value WITHOUT owning a diffing {@link opLog} — e.g. the worker-graph read-replica seam.
 * Accepts a batch or a bare op list. An op whose path holds a segment that is not a string or a
 * non-negative integer, or holds `'__proto__'`, is ignored. An op never changes an array's length:
 * one that would write an index the array does not hold, delete in an array, or create an array
 * through a numeric segment is ignored whole.
 */
export function applyOps<T>(root: T, ops: OpBatch | readonly StoreOp[]): T {
  const list = Array.isArray(ops) ? ops : (ops as OpBatch).ops;
  let next: unknown = root;
  for (const op of list) {
    if (op.kind === 'clear') continue; // register retirement, never a value change
    if (op.path.length === 0) {
      if (op.kind === 'set') next = op.next;
      continue; // a root delete is meaningless — ignore (mirrors OpLog.apply)
    }
    if (!op.path.every(isSafeSegment)) continue; // never coerced into a key: the op is dropped whole
    const applied = applyAt(next, op.path, 0, op);
    if (applied !== IGNORED) next = applied;
  }
  return next as T;
}

/**
 * How an added plain record is emitted: `'whole'` (one `set`), `'leaves'` (an empty-record anchor
 * plus its children), or a per-path predicate asked for every added plain record (`path` is the
 * added key's path, `value` its record), nested ones included, so a collection can be leafy while
 * its entries stay whole.
 */
export type AddedPolicy =
  | 'whole'
  | 'leaves'
  | ((
      path: readonly (string | number)[],
      value: unknown,
    ) => 'whole' | 'leaves');

export type DiffOpsOptions = {
  /**
   * How a record key absent in `prev` is emitted. `'whole'` (default): one `set` of the whole
   * value, which mints a sync register at the container path, so two replicas adding the same new
   * container concurrently fold to ONE of them. `'leaves'`: an added plain record is emitted as an
   * empty-record anchor `set` plus its children, recursively, so every leaf is its own register and
   * concurrent adds of one container merge key by key. A predicate decides per added record (e.g.
   * leafy collections whose entries stay atomic). Arrays, opaque values and anything replacing an
   * existing slot stay whole in every mode.
   */
  readonly added?: AddedPolicy;
  /**
   * How a changed plain array is emitted. `'index'` (default): a same-length change descends per
   * index (`['todos', 2, 'done']`), a length change is one `set`. `'unit'`: the array is ONE unit,
   * nothing when the two arrays are structurally equal, else one `set` carrying `prev` and
   * `next`, so a reorder or an edit travels whole and the receiving register merges whole arrays
   * (`opSync` emits in this mode by default). Opaque arrays are leaves in both modes.
   */
  readonly arrays?: 'unit' | 'index';
};

/** `undefined` for the default (`'whole'`), so the default walk is exactly the pre-option one. */
const policyOf = (opt?: DiffOpsOptions): AddedPolicy | undefined =>
  opt?.added === undefined || opt.added === 'whole' ? undefined : opt.added;

/**
 * Pure reference-pruned structural diff of two roots into minimal ops (the emission core of
 * {@link opLog}, exported so code outside a log can produce a batch — e.g. diffing a scratch
 * draft against a replica's current value to route a write to its owner). Trusts the
 * copy-on-write contract: an untouched subtree that kept its reference is skipped. Emits only
 * `set` and `delete`; `clear` is an emission-layer intent, never a diff product. See
 * {@link DiffOpsOptions} for leaf-wise emission of added containers.
 */
export function diffOps(
  prev: unknown,
  next: unknown,
  opt?: DiffOpsOptions,
): StoreOp[] {
  const ops: StoreOp[] = [];
  diffNode(prev, next, [], ops, policyOf(opt), opt?.arrays === 'unit');
  return ops;
}

/**
 * Inverts a batch for undo: reversed order, `set`↔its own inverse (an add — a `set` with no
 * `prev` — inverts to a `delete`; a `delete` inverts to a `set` restoring `prev`). Feed the
 * result to {@link OpLog.apply}. Requires the ops' `prev`s, which in-memory batches always
 * carry (a wire-serialized batch that stripped them is not invertible). A `clear` is skipped:
 * it never changed a value, so it has no independent inverse (the accompanying subtree `set`'s
 * `prev` subsumes restoration).
 */
export function invertBatch(batch: OpBatch | readonly StoreOp[]): StoreOp[] {
  const ops = Array.isArray(batch) ? batch : (batch as OpBatch).ops;
  const inverted: StoreOp[] = [];
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    if (op.kind === 'clear') continue;
    if (op.kind === 'delete') {
      // no `prev`: the key is ABSENT once the delete applied, so this inverse is an add —
      // inverting it again yields the delete back (redo removes the key, not sets undefined)
      inverted.push({ kind: 'set', path: op.path, next: op.prev });
      continue;
    }
    if (!Object.hasOwn(op, 'prev')) {
      inverted.push({ kind: 'delete', path: op.path, prev: op.next });
    } else {
      inverted.push({
        kind: 'set',
        path: op.path,
        next: op.prev,
        prev: op.next,
      });
    }
  }
  return inverted;
}

/**
 * Observes a copy-on-write signal (a `store`'s root, or any `WritableSignal` holding
 * immutably-updated objects) and emits its changes as minimal structural op batches — the
 * shared substrate for sync (ship batches, `apply` remote ones), persistence (journal
 * batches, replay on boot), undo ({@link invertBatch}), and devtools (`latest`).
 *
 * Zero store-core involvement and zero cost when unused: emission is a reference-pruned diff
 * of the root value per tick (structural sharing makes it O(changed paths)), driven by one
 * effect. A batch therefore coalesces everything written in one tick — for coarser,
 * intentional units, stage writes on a `forkStore` and `commit()` (one set → one batch).
 *
 * NOT supported on mutable stores/signals: in-place mutation keeps reference identity, which
 * defeats the diff (same reason `forkStore`'s `'fine'` strategy refuses them) — a dev-mode
 * warning fires and nothing emits.
 *
 * ```ts
 * const s = store({ todos: [{ done: false }] });
 * const log = opLog(s, { origin: 'tab-a' });
 * log.subscribe((b) => channel.postMessage(encode(b)));   // ship
 * channel.onmessage = (m) => log.apply(decode(m.data));    // apply — echo-free
 * s.todos[0].done.set(true); // → { kind: 'set', path: ['todos', 0, 'done'], … }
 * ```
 */
export function opLog<T extends object>(
  source: WritableSignal<T>,
  opt?: CreateOpLogOptions,
): OpLog<T> {
  const { subscribe, latest, flush, behind, apply, destroy } = createReplicaLog(
    source,
    opt,
  );
  return { subscribe, latest, flush, behind, apply, destroy };
}

/**
 * {@link opLog}, or with `replica` the log of a replica, which takes a write up itself and moves
 * the baseline last. Internal: not in the public api.
 */
export function createReplicaLog<T extends object>(
  source: WritableSignal<T>,
  opt?: CreateOpLogOptions,
  replica?: ReplicaSeat<T>,
): ReplicaLog<T> {
  const calls = replica?.calls ?? { running: 0 };
  const origin = opt?.origin ?? generateOrigin();

  const storeKind = (source as { [STORE_KIND]?: StoreKind })[STORE_KIND];
  const mutableSource = storeKind ? storeKind === 'mutable' : isMutable(source);

  if ((typeof ngDevMode === 'undefined' || ngDevMode) && mutableSource) {
    console.warn(
      '[@mmstack/primitives] opLog observes copy-on-write updates via reference identity — a MUTABLE store/signal mutates in place, so changes are invisible to it. Use an immutable store, or set whole values.',
    );
  }

  const added = policyOf(opt?.emit);
  const unit = opt?.emit?.arrays === 'unit';
  // the root the last emission or apply left off at
  const baseline = signal<T>(untracked(source), { equal: Object.is });
  const behind = computed(() => !Object.is(source(), baseline()));
  let version = 0;
  let destroyed = false;
  const subscribers = new Set<(batch: OpBatch, ctx?: EmitContext) => void>();
  const latest = signal<OpBatch | null>(null);
  // the value being taken up, kept when that raised: a retry would raise again until it changes
  let raisedOn: { readonly root: T } | undefined;

  const read = (): T => whileAsked(calls, () => untracked(source));
  const moveBaseline = (root: T): void => {
    raisedOn = undefined;
    whileAsked(calls, () => baseline.set(root));
  };
  const pending = (): boolean =>
    !destroyed && !Object.is(read(), untracked(baseline));

  /** Diff now, emit if there's a delta, advance the baseline. */
  const flush = () => {
    if (destroyed) return;
    const next = read();
    const from = untracked(baseline);
    if (Object.is(from, next)) return;
    const ops: StoreOp[] = [];
    raisedOn = { root: next };
    whileAsked(calls, () => diffNode(from, next, [], ops, added, unit));
    if (replica && ops.length) {
      replica.takeUp(ops, next, from);
      return;
    }
    moveBaseline(next);
    if (!ops.length) return; // fresh refs, equal values — spurious-write tolerance
    const batch: OpBatch = { origin, version: ++version, ops };
    latest.set(batch);
    const ctx: EmitContext = { root: next, from };
    for (const cb of [...subscribers]) cb(batch, ctx);
  };

  const run =
    replica?.onRun ??
    (() => {
      source(); // track every commit…
      untracked(flush); // …and emit the delta since the last flush
    });

  // default driver is an Angular effect (needs an injector); a supplied driver runs injector-free
  // (the worker-side seam, e.g. microtaskOpLogDriver from @mmstack/worker/host)
  const ref = opt?.driver
    ? opt.driver(run)
    : effect(run, { injector: opt?.injector ?? inject(Injector) });

  return {
    latest: latest.asReadonly(),
    subscribe: (cb) => {
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
    // the emission core, callable on demand — reads the source untracked, so it never disturbs the
    // driver's subscription; a subsequent scheduled run just finds the baseline already advanced
    flush: () => flush(),
    behind,
    apply: (batchOrOps) => {
      const ops = Array.isArray(batchOrOps)
        ? (batchOrOps as readonly StoreOp[])
        : (batchOrOps as OpBatch).ops;
      if (!ops.length) return;
      // pending local writes must emit BEFORE the baseline advances past them
      flush();
      whileAsked(calls, () => {
        const root = applyOps(untracked(source), ops); // one atomic root, structural-shared
        source.set(root);
        baseline.set(root); // an applied batch never echoes
      });
    },
    baseline: () => untracked(baseline),
    moveBaseline,
    pending,
    worthRetrying: () => {
      if (destroyed) return false;
      const root = read();
      if (raisedOn && Object.is(root, raisedOn.root)) return false;
      return !Object.is(root, untracked(baseline));
    },
    destroy: () => {
      destroyed = true;
      subscribers.clear();
      ref.destroy();
    },
  };
}
