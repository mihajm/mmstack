import {
  computed,
  inject,
  Injector,
  signal,
  type Signal,
  untracked,
  type WritableSignal,
} from '@angular/core';
import {
  recordWrite,
  writeOutsideTransactions,
} from '../concurrent/active-transaction';
import { supersedeOwner } from '../concurrent/transaction';
import { getSignalEquality } from '../get-signal-equality';
import {
  type ArrayPolicy,
  type ArrayStamps,
  type ArrayView,
  faultOf,
  foldArrays,
  isPlainArray,
  nameOf,
  type LaidOver,
  meet,
  type Met,
  metIn,
  isRowUnmet,
  writeStamps,
  addLostRows,
  type LostRows,
  stampArray,
} from './array-stamps';
import {
  type ArrayCommit,
  type ArrayNow,
  type ArrayRoad,
  type ArrayStart,
  commitOver,
  isOtherGeneration,
  metAlone,
  ownDot,
  stampsOver,
  shownNow,
  viewFor,
  writeOver,
  writeUnder,
} from './array-writes';
import { mergeSlot } from './fork-edits';
import {
  createFork,
  merge3,
  type Fork,
  type ForkSeat,
  type ForkStoreOptions,
} from './fork-store';
import {
  compareHlc,
  compareTotal,
  createHlcClock,
  type Hlc,
  type HlcClock,
} from './hlc';
import {
  applyOps,
  createReplicaLog,
  diffOps,
  invertBatch,
  whileAsked,
  type AskedCalls,
  type DiffOpsOptions,
  type EmitContext,
  type OpLogDriver,
  type StoreOp,
} from './op-log';
import { adviseOnHold, isKeptByAnother } from './hold-advice';
import { ARRAY_ROAD, HOLD_JOIN, isStore, WRITTEN_AS } from './internals';
import { declareSync } from './is-settled';
import { hasControlChar, isCleanId, isRecord, structEq } from './predicates';
import type { TransactionHold } from './transaction-hold';
import type { Hidden, Seat, ViewAt } from './txn-hold-document';
import type { WritableSignalStore } from './types';

// Read in place, not by `isDevMode()`: only so a production build drops what stands behind it.
declare const ngDevMode: boolean | undefined;

/**
 * Wire protocol version. Version 2 ops carry `cites` + `epoch` (the dot-citation register).
 * Version 3 changes MATERIALIZATION semantics, not shape: grafts descend through plain arrays
 * (per-index ops materialize instead of silently dropping) and the documented drop rule is
 * enforced for non-plain ancestors — so a v2 replica and a v3 replica CANNOT converge on the
 * same op set, which is exactly what the version fence exists to make loud. Envelopes from
 * other versions are dropped loudly, and the tab-sync join protocol refuses to pair mismatched
 * peers: versions are never silently mixed, in shape OR in meaning.
 *
 * Version 4 changes the FOLD, not the shape: an array register with no matching merge policy folds
 * concurrent writes position by position ({@link positional}) instead of keeping the winner whole,
 * and `merge3` decides "unchanged" by value. A v3 and a v4 replica holding the same registers
 * materialize different arrays, so they must not share a room; the register format is unchanged,
 * so a v3 checkpoint still loads (it is re-materialized under the v4 fold, see `hydrate`).
 *
 * Version 5 changes the room contract around the same shape: a relay room may be cut into a new
 * generation (a snapshot welcome carries the generation record, a cut's own welcome its seed), an
 * empty path segment is rejected (`path-empty`), and citations are refused rather than ejected. A v4
 * client cannot read a cut welcome, so the fence moves with the relay's.
 *
 * Version 6: the handshake carries a request id.
 *
 * Version 7 changes MATERIALIZATION, not shape: a per-index write never changes an array's length.
 * A `set` whose last segment lands in a plain array shows only where the array holds that index,
 * and a `delete` at an array slot never shows; such a write is skipped as if absent and shows again
 * once its slot exists. With no register above it, the write is passed on and the value that holds
 * it applies the same rule, so an index write never creates an array. A `delete` whose last
 * segment is a number is refused (`index-delete`). A v6 and a v7 replica holding the same
 * registers can materialize different arrays; the register format is unchanged, so a v6
 * checkpoint still loads, and what sits under a register is re-materialized under the v7 rule.
 *
 * Version 8 changes the FOLD of an array, and adds a field for it: arrays written at the same time
 * fold by which write put each row and field there, which a write carries in `st`
 * ({@link ArrayStamps}). A write without `st` is folded as before. A v7 replica would drop the field
 * from its registers and fold them to another array, so the fence moves; a register without `st` is
 * valid, so a v7 checkpoint still loads.
 */
export const OP_PROTO_VERSION = 8;

type Key = string | number;

/**
 * A dot: the globally-unique identity of one op at one path, the emitting replica (`origin`)
 * plus its clock stamp. Origins are unique per replica and their clocks are monotone, so a dot
 * never collides. Citing a dot means "I observed this write and am replacing it".
 */
export type Dot = { readonly origin: string; readonly hlc: Hlc };

/**
 * A frozen observation point: the set of writes a replica had seen at a moment in time, captured
 * cheaply as a monotone sequence marker. Stamping emission against a frontier makes an op cite the
 * siblings that were live THEN, not the ones live now, so an edit made against stale knowledge (a
 * fork committed after the base moved on) stays a concurrent sibling instead of superseding writes
 * it never observed.
 */
export type DotFrontier = { readonly seq: number };

/**
 * A wire op: a structural {@link StoreOp} plus the causal metadata the register needs.
 * `cites` lists the sibling dot(s) the writer observed at the op's path when it wrote;
 * exactly those get superseded; a write nobody cited stays live as a concurrent sibling.
 * `epoch` is the op's precedence term: stamped at emission as the max of the cited dots'
 * epochs and the writer's own prior epoch at this path (monotone per writer per path), +1
 * for an authority-bumped write. `prev` (on the underlying op) stays purely an inversion
 * hint for undo/rebase and plays no role in convergence. `st` is there only where the write was
 * made at the path of an array, see {@link ArrayStamps}.
 */
export type SyncOp = StoreOp & {
  readonly cites: readonly Dot[];
  readonly epoch: number;
  readonly st?: ArrayStamps;
};

/**
 * The wire/journal record. `writer` is an opaque principal pseudonym (natural identity never
 * enters the envelope); `origin` identifies the emitting replica. All ops in one envelope share
 * the envelope stamp, and an envelope carries at most one op per path, so `(origin, hlc)` is a
 * unique dot per path register. Op VALUES are wire data under the JSON-fidelity law — see
 * {@link wireValueViolation}; emission lints them in dev mode.
 */
export type OpEnvelope = {
  readonly proto: number;
  /**
   * The room generation this envelope was written in (the relay's instance nonce, learned from
   * a welcome). The relay refuses an envelope from any other generation. Minted as `''` while no
   * generation is known yet; the transport stamps the tail with the first one it learns.
   */
  readonly instance: string;
  readonly origin: string;
  readonly writer: string;
  readonly version: number;
  readonly hlc: Hlc;
  readonly policyVersion: number;
  readonly ops: readonly SyncOp[];
  /**
   * Marks the write that creates the room's document: exactly one root `set` that cites nothing,
   * at epoch 0. Present, it must be `true` on that shape, or the envelope is malformed
   * (`'seed-shape'`).
   */
  readonly seed?: true;
};

const CONFLICT_BRAND = '~mmstackConflict';
const DELETED_BRAND = '~mmstackDeleted';

/**
 * A deleted option inside a {@link Conflicted}: a plain object, string-branded so it survives
 * structured clone and JSON (where `undefined` would not).
 */
export type Deleted = { readonly [DELETED_BRAND]: true };

export function isDeleted(value: unknown): value is Deleted {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { readonly [DELETED_BRAND]?: unknown })[DELETED_BRAND] === true
  );
}

/**
 * A preserved (jj-style) conflict: every concurrent write survives as data, sync never blocks,
 * and resolution is just a later write (which cites all surviving dots and collapses the set).
 * `siblings` holds every live top-precedence value, winner first; a concurrent delete surfaces
 * as a {@link Deleted} marker. `mine`/`theirs` alias the first two entries, the shape two-sided
 * reconcile seams (fork rebase) produce and consume. String-branded and free of `undefined`, so
 * it survives structured clone and JSON whenever its option values do.
 */
export type Conflicted<T = unknown> = {
  readonly [CONFLICT_BRAND]: true;
  readonly siblings: readonly (T | Deleted)[];
  readonly mine: T | Deleted;
  readonly theirs: T | Deleted;
  /**
   * The runner-up's `prev`: the value the second sibling replaced when it wrote. It is NOT a
   * common ancestor of the siblings; across a causal gap the winner may never have seen it.
   * Absent when the runner-up is a delete (a retained delete keeps no `prev`) or replaced
   * nothing: the key is omitted, never present holding `undefined`.
   */
  readonly ancestor?: T;
};

export function isConflicted<T = unknown>(
  value: unknown,
): value is Conflicted<T> {
  return typeof value === 'object' && value !== null && CONFLICT_BRAND in value;
}

const conflictOption = (value: unknown): unknown =>
  value === undefined ? { [DELETED_BRAND]: true } : value;

const conflictOf = (
  values: readonly unknown[],
  ancestor: unknown,
): Conflicted => ({
  [CONFLICT_BRAND]: true,
  siblings: values.map(conflictOption),
  mine: conflictOption(values[0]),
  theirs: conflictOption(values[1]),
  ...(ancestor === undefined ? {} : { ancestor }),
});

const isFiniteHlc = (h: unknown): boolean =>
  !!h &&
  typeof h === 'object' &&
  Number.isFinite((h as { p?: unknown }).p) &&
  Number.isFinite((h as { l?: unknown }).l);
/** What a version and an epoch must be: past it a next one is no longer above it. */
const isCount = (n: unknown): n is number =>
  Number.isSafeInteger(n) && (n as number) >= 0;
const hlcAbove = (a: Hlc, b: Hlc): boolean =>
  a.p > b.p || (a.p === b.p && a.l > b.l);

type OpShapeFault =
  | 'op'
  | 'kind'
  | 'path'
  | 'path-empty'
  | 'path-control'
  | 'path-proto'
  | 'root-op';

/** The checks of one op that read only its kind and path, shared by the envelope and batch checks. */
function opShapeFault(op: unknown): OpShapeFault | null {
  if (!op || typeof op !== 'object') return 'op';
  const { kind, path } = op as { kind?: unknown; path?: unknown };
  if (kind !== 'set' && kind !== 'delete' && kind !== 'clear') return 'kind';
  if (!Array.isArray(path)) return 'path';
  for (const seg of path as readonly unknown[]) {
    // a segment is a property key: an array or object would stringify into any key (`__proto__`,
    // or one spanning the separator) past the string checks below
    if (
      typeof seg !== 'string' &&
      !(typeof seg === 'number' && Number.isInteger(seg) && seg >= 0)
    )
      return 'path';
    // the register store keys a path by its segments joined with a control character, so an
    // empty segment or a control character inside one would make two paths one register
    if (seg === '') return 'path-empty';
    if (typeof seg === 'string' && hasControlChar(seg)) return 'path-control';
    if (seg === '__proto__') return 'path-proto';
  }
  if (path.length === 0 && kind !== 'set') return 'root-op';
  return null;
}

/**
 * Deterministic, total well-formedness check for a received envelope. Returns a short reason
 * string when the envelope must be rejected WHOLE, or `null` when it is well-formed. It reads only
 * the envelope (no clock, no local state), so every replica accepts or rejects a given envelope
 * identically. This validates SHAPE, not authority: it closes malformed input (control characters
 * in an id or path segment that could forge a path-key separator, a path segment that is neither a
 * string nor a non-negative integer, a version that is not a safe integer above 0, a schema version
 * that is not a safe integer (`'schema-version'`), an unknown op kind, an epoch that is not a safe
 * integer of 0 or more (`'epoch'`),
 * a malformed cite, a cite of the envelope's own origin above the envelope's own stamp, a root
 * delete, a `delete` whose last segment is an array index (`'index-delete'`: a length change
 * travels as a whole-array write), stamps of an array (`st`) that name no origin, write or place there
 * is (a reason that begins with `'stamps'`), two ops racing on one path). Last, a seed mark: present, it must
 * be `true` on exactly one root `set` that cites nothing at epoch 0, or the envelope is rejected
 * `'seed-shape'`. Authority and access control stay at the relay; direct peer-to-peer rooms are
 * trust-full for authority, so this shape check is a peer's only line against a malformed neighbor.
 */
export function validateEnvelope(env: OpEnvelope): string | null {
  if (!env || typeof env !== 'object') return 'envelope';
  // the generation may be EMPTY (minted before any welcome named one; the relay's fence refuses
  // it, a relay-less topology has no generation at all) but never unclean
  if (typeof env.instance !== 'string' || hasControlChar(env.instance))
    return 'instance';
  if (!isCleanId(env.origin)) return 'origin';
  if (!isCleanId(env.writer)) return 'writer';
  if (!isFiniteHlc(env.hlc)) return 'hlc';
  if (!isCount(env.version) || env.version === 0) return 'version';
  // a seed or a migration carries it on the wire, though this type does not name it
  const schemaVersion = (env as { readonly schemaVersion?: unknown })
    .schemaVersion;
  if (schemaVersion !== undefined && !Number.isSafeInteger(schemaVersion))
    return 'schema-version';
  if (!Array.isArray(env.ops)) return 'ops';
  const seenPaths = new Set<string>();
  for (const op of env.ops) {
    const fault = opShapeFault(op);
    if (fault) return fault;
    if (op.kind === 'delete' && typeof op.path[op.path.length - 1] === 'number')
      return 'index-delete';
    if (!isCount((op as SyncOp).epoch)) return 'epoch';
    const cites = (op as SyncOp).cites;
    if (!Array.isArray(cites)) return 'cites';
    for (const c of cites) {
      if (
        !c ||
        typeof c !== 'object' ||
        !isCleanId((c as Dot).origin) ||
        !isFiniteHlc((c as Dot).hlc)
      ) {
        return 'cites';
      }
      if ((c as Dot).origin === env.origin && hlcAbove((c as Dot).hlc, env.hlc))
        return 'cites';
    }
    const stampsFault = faultOf(op as SyncOp, env.hlc);
    if (stampsFault) return stampsFault;
    // one op per path per envelope: a dot is (origin, hlc), so two ops on one path in one envelope
    // would share a dot and break the register's per-origin bookkeeping. Segments with control
    // characters are already rejected above, so this join is unambiguous.
    const key = op.path.map(String).join(String.fromCharCode(0x1f));
    if (seenPaths.has(key)) return 'dup-path';
    seenPaths.add(key);
  }
  if (env.seed !== undefined && !isSeedShape(env)) return 'seed-shape';
  return null;
}

const isSeedShape = (env: OpEnvelope): boolean => {
  if ((env.seed as unknown) !== true || env.ops.length !== 1) return false;
  const op = env.ops[0];
  return (
    op.kind === 'set' &&
    op.path.length === 0 &&
    op.cites.length === 0 &&
    op.epoch === 0
  );
};

/**
 * Well-formedness check for a batch of authored ops, the ops one local write emits as one envelope.
 * A batch is well-formed when every op has a known kind and a path that can travel (the reasons
 * {@link validateEnvelope} gives: `'op'`, `'kind'`, `'path'`, `'path-empty'`, `'path-control'`,
 * `'path-proto'`, `'root-op'`, and `'index-delete'` for a `delete` whose last segment is an array
 * index), each path appears at most once (`'dup-path'`; a numeric segment
 * and its string form are one path), and an op sits under another op's path only when that other
 * op comes earlier and is a `set` of a plain record (`'nested-path'`; an opaque value, an array, a
 * scalar or `null` holds no children here). Returns the first reason in that order, or `null`.
 * The op log's own diffs never repeat or misnest a path, but a store key that is empty, holds a
 * control character or is `__proto__` still yields a path that cannot travel.
 * {@link OpSync.emitOps} refuses any batch this rejects.
 */
export function validateOps(
  ops: readonly StoreOp[],
): OpShapeFault | 'index-delete' | 'dup-path' | 'nested-path' | null {
  for (const op of ops) {
    const fault = opShapeFault(op);
    if (fault) return fault;
    if (op.kind === 'delete' && typeof op.path[op.path.length - 1] === 'number')
      return 'index-delete';
  }
  const at = new Map<string, number>();
  for (let i = 0; i < ops.length; i++) {
    const key = keyOf(ops[i].path);
    if (at.has(key)) return 'dup-path';
    at.set(key, i);
  }
  for (let i = 0; i < ops.length; i++) {
    const path = ops[i].path;
    let prefix = keyOf([]);
    for (let n = 0; n < path.length; n++) {
      const j = at.get(prefix);
      if (j !== undefined) {
        const anc = ops[j];
        if (!(j < i && anc.kind === 'set' && isRecord(anc.next)))
          return 'nested-path';
      }
      prefix = n === 0 ? String(path[0]) : prefix + SEP + String(path[n]);
    }
  }
  return null;
}

export function wireValueViolation(value: unknown): string | null {
  return violationAt(value, false, []);
}

function violationAt(
  value: unknown,
  nested: boolean,
  ancestors: unknown[],
): string | null {
  if (value === undefined) return nested ? 'undefined-in-container' : null;
  if (value === null) return null;
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return null;
  if (t === 'number') {
    if (!Number.isFinite(value)) return 'non-finite-number';
    return Object.is(value, -0) ? 'negative-zero' : null;
  }
  if (t === 'bigint') return 'bigint';
  if (t === 'function') return 'function';
  if (t === 'symbol') return 'symbol';
  if (ancestors.includes(value)) return 'cycle';
  ancestors.push(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (!Object.hasOwn(value, i)) return 'sparse-array';
        const reason = violationAt(value[i], true, ancestors);
        if (reason) return reason;
      }

      const keys = Object.keys(value);
      if (keys.length !== value.length) return 'array-named-property';
      for (const key of keys) {
        const idx = Number(key);
        if (
          String(idx) !== key ||
          !Number.isInteger(idx) ||
          idx < 0 ||
          idx >= value.length
        ) {
          return 'array-named-property';
        }
      }
      return null;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return 'non-plain-object';
    for (const key of Object.keys(value)) {
      const reason = violationAt(
        (value as Record<string, unknown>)[key],
        true,
        ancestors,
      );
      if (reason) return reason;
    }
    return null;
  } finally {
    ancestors.pop();
  }
}

// dev-only: one warning per offending batch names the first violating op, then stops
const lintWireValues = (ops: readonly SyncOp[]): void => {
  for (const op of ops) {
    const reason =
      (op.kind === 'set' ? wireValueViolation(op.next) : null) ??
      (op.kind !== 'clear' && Object.hasOwn(op, 'prev')
        ? wireValueViolation((op as { prev?: unknown }).prev)
        : null);
    if (!reason) continue;
    console.warn(
      `[@mmstack/primitives] op value at "${op.path.join('.')}" will not survive a JSON transport (${reason}): peers materialize a different value than this emitter, and the room can diverge. Op values must round-trip JSON unchanged; encode rich leaves as strings.`,
    );
    return;
  }
};

export type MergeContext = {
  readonly path: readonly Key[];
};

/**
 * Resolves a concurrent set-vs-set collision. Called with a deterministic argument order
 * (`mine` = the side winning the total order) so every peer computes the same value.
 */
export type MergeFn = (
  ancestor: unknown,
  mine: unknown,
  theirs: unknown,
  ctx: MergeContext,
) => unknown;

export type MergePolicyEntry = {
  /** `'todos.*.title'` or a segment array; `'*'` matches exactly one segment. */
  readonly path: string | readonly Key[];
  readonly merge: MergeFn;
};

export const lww: MergeFn = (_ancestor, mine) => mine;

export const mergeThree: MergeFn = (ancestor, mine, theirs) =>
  merge3(ancestor, mine, theirs);

export const preserve: MergeFn = (ancestor, mine, theirs) =>
  conflictOf([mine, theirs], ancestor);

/**
 * A path that is written whole and never merged: the last writer's value, as `lww`, and no
 * ancestor kept for it — a `set` here is stamped without its `prev`, so every replica's register
 * holds the value alone rather than the value beside what it replaced. For records that are
 * swapped, not reconciled (an archived branch, a frozen snapshot), where the ancestor would only
 * double what the register holds.
 */
export const replace: MergeFn = (_ancestor, mine) => mine;

/**
 * Pairs one side's occurrences of an identity with the ancestor's: an occurrence structurally
 * equal to an ancestor occurrence pairs with it (first free one, in order); the leftovers pair in
 * order up to the smaller count; the rest stay unpaired (-1: an addition). Returns, per side
 * occurrence, the index into `anc` it pairs with.
 */
function pairOccurrences(
  anc: readonly unknown[],
  side: readonly unknown[],
): number[] {
  const out = side.map(() => -1);
  const taken = anc.map(() => false);
  for (let s = 0; s < side.length; s++) {
    for (let a = 0; a < anc.length; a++) {
      if (!taken[a] && structEq(side[s], anc[a])) {
        out[s] = a;
        taken[a] = true;
        break;
      }
    }
  }
  const restS = out.flatMap((a, s) => (a === -1 ? [s] : []));
  const restA = taken.flatMap((t, a) => (t ? [] : [a]));
  restS.slice(0, restA.length).forEach((s, k) => (out[s] = restA[k]));
  return out;
}

/** Occurrence indices per identity, in array order. */
function groupBy(
  arr: readonly unknown[],
  identity: (item: unknown) => unknown,
): Map<unknown, number[]> {
  const g = new Map<unknown, number[]>();
  arr.forEach((x, i) => {
    const k = identity(x);
    const list = g.get(k);
    if (list) list.push(i);
    else g.set(k, [i]);
  });
  return g;
}

/**
 * An item on which the app's identity raises has no key, as one it returns `undefined` for. Raised
 * out of a merge, it would keep the envelope that brought the item from ever being taken.
 */
const neverRaising = (
  identity: (item: unknown) => unknown,
): ((item: unknown) => unknown) => {
  let isWarned = false;
  return (item) => {
    try {
      return identity(item);
    } catch (error) {
      if ((typeof ngDevMode === 'undefined' || ngDevMode) && !isWarned) {
        isWarned = true;
        console.warn(
          '[@mmstack/primitives] the identity given to `keyedArray` raised on an item. That item is treated as one with no key: it is told by its value. Return `undefined` for an item that has none.',
          error,
        );
      }
      return undefined;
    }
  };
};
type RowPolicy = {
  readonly identity: (item: unknown) => unknown;
  readonly item?: MergeFn | undefined;
};
// what tells the rows apart, and what merges one, by the merge function made for it
const rowPolicies = new WeakMap<MergeFn, RowPolicy>();
const identityOf = (merge: MergeFn | undefined) =>
  merge && rowPolicies.get(merge)?.identity;

/** How the stamps of an array under this merge function fold, undefined where they are not used. */
const arrayPolicyOf = (
  given: MergeFn | undefined,
  path: readonly Key[],
): ArrayPolicy | undefined => {
  const fn = given ?? positional;
  const rows = rowPolicies.get(fn);
  if (!rows && fn !== positional && fn !== mergeThree) return undefined;
  const bound =
    (f: MergeFn): ArrayPolicy['merge'] =>
    (a, m, t) =>
      f(a, m, t, { path });
  const item = rows?.item;
  return {
    identity: rows?.identity,
    // field by field is what the stamps do by themselves, and better
    item: item && item !== mergeThree ? bound(item) : undefined,
    merge: bound(fn),
  };
};

/**
 * Identity-aware array merge: reconciles two concurrent versions of an array item-wise by a
 * user-provided identity, instead of keeping one side whole. Items are matched by key; per-item
 * fields merge via `merge3` against the ancestor item (so by value); items added on either side
 * survive; an item removed on one side and unedited on the other stays removed (an edit beats a
 * removal). Item ORDER follows `mine` (the total-order winner), with `theirs`-only items
 * appended.
 *
 * Items that share a key cannot be told apart, so give each a key of its own. Where two people edit
 * the list at the same time and both have equally many items of a key, those pair in order. Where they
 * do not, the items of the one who changed them last stand and the other's go, also one just added.
 * Items with no key (`undefined`) share one. In an undo, a plain fork and a merge of values, which know
 * no writers, an item equal to one in the ancestor is that one, the rest pair in order, and what one
 * side has more of is an addition.
 *
 * An `item` function gets the item as it was before the other side's last write, not before its first, so
 * one that adds up counts too low where a side wrote the list again after it had counted. For an exact
 * counter keep a field per writer and add them up when read.
 *
 * Arrays still TRAVEL as whole-value sets. For a list whose elements move and edit concurrently,
 * model it as a keyed container (a record of elements ordered by `posBetween`), the
 * identity-on-the-wire form: `insertElement`/`moveElement`/`removeElement` write per element, so
 * a reorder and a concurrent edit both survive and elements travel one at a time.
 */
export function keyedArray(
  identity: (item: unknown) => unknown,
  opt?: { item?: MergeFn },
): MergeFn {
  const mergeItem: MergeFn = opt?.item ?? mergeThree;
  const keyOf = neverRaising(identity);
  const merge: MergeFn = (ancestor, mine, theirs, ctx) => {
    if (!Array.isArray(mine) || !Array.isArray(theirs)) {
      return mine; // type conflict → total-order winner, like lww
    }
    const anc = Array.isArray(ancestor) ? ancestor : [];
    const ga = groupBy(anc, keyOf);
    const gm = groupBy(mine, keyOf);
    const gt = groupBy(theirs, keyOf);
    // per occurrence: the ancestor occurrence it is (-1: added); a mine addition's theirs partner
    const mineToAnc = new Map<number, number>();
    const theirsToAnc = new Map<number, number>();
    const addPair = new Map<number, number>();
    const pairedTheirsAdds = new Set<number>();
    for (const id of new Set([...ga.keys(), ...gm.keys(), ...gt.keys()])) {
      const ai = ga.get(id) ?? [];
      const mi = gm.get(id) ?? [];
      const ti = gt.get(id) ?? [];
      const ancOf = (list: number[], side: readonly unknown[]) => {
        const p = pairOccurrences(
          ai.map((i) => anc[i]),
          list.map((i) => side[i]),
        );
        return list.map((_, k) => (p[k] === -1 ? -1 : ai[p[k]]));
      };
      const pm = ancOf(mi, mine);
      const pt = ancOf(ti, theirs);
      mi.forEach((m, k) => mineToAnc.set(m, pm[k]));
      ti.forEach((t, k) => theirsToAnc.set(t, pt[k]));
      const mAdds = mi.filter((_, k) => pm[k] === -1);
      const tAdds = ti.filter((_, k) => pt[k] === -1);
      pairOccurrences(
        tAdds.map((i) => theirs[i]),
        mAdds.map((i) => mine[i]),
      ).forEach((t, k) => {
        if (t === -1) return;
        addPair.set(mAdds[k], tAdds[t]);
        pairedTheirsAdds.add(tAdds[t]);
      });
    }
    const theirsByAnc = new Map<number, number>();
    for (const [t, a] of theirsToAnc) if (a !== -1) theirsByAnc.set(a, t);
    const mineByAnc = new Set<number>();
    for (const a of mineToAnc.values()) if (a !== -1) mineByAnc.add(a);

    const out: unknown[] = [];
    for (let m = 0; m < mine.length; m++) {
      const a = mineToAnc.get(m) ?? -1;
      const t = a === -1 ? addPair.get(m) : theirsByAnc.get(a);
      const item = mine[m];
      if (t !== undefined) {
        const other = theirs[t];
        // an addition on both sides has NO ancestor (not `undefined`): neither side is unchanged,
        // so the pair is mine's body
        out.push(
          a === -1 || structEq(item, other)
            ? item
            : mergeItem(anc[a], item, other, ctx),
        );
      } else if (a === -1 || !structEq(item, anc[a])) {
        out.push(item); // added by mine, or edited by mine while theirs removed it → keep
      }
      // else: theirs removed it and mine left it untouched → stays removed
    }
    for (let t = 0; t < theirs.length; t++) {
      if (pairedTheirsAdds.has(t)) continue; // folded into its mine partner
      const a = theirsToAnc.get(t) ?? -1;
      if (a !== -1 && mineByAnc.has(a)) continue; // merged in mine's pass
      if (a === -1 || !structEq(theirs[t], anc[a])) out.push(theirs[t]);
    }
    return out;
  };
  rowPolicies.set(merge, { identity: keyOf, item: opt?.item });
  return merge;
}

const withoutStamps = (op: StoreOp & { readonly st?: unknown }): StoreOp => {
  const { st: _st, ...kept } = op;
  return kept;
};

type CompiledPolicy = {
  readonly segments: readonly string[];
  readonly merge: MergeFn;
};

function compilePolicies(
  entries: readonly MergePolicyEntry[],
): CompiledPolicy[] {
  return entries.map((e) => ({
    segments:
      typeof e.path === 'string' ? e.path.split('.') : e.path.map(String),
    merge: e.merge,
  }));
}

function matchSegments(
  segments: readonly string[],
  path: readonly Key[],
): boolean {
  if (segments.length !== path.length) return false;
  for (let i = 0; i < path.length; i++) {
    if (segments[i] !== '*' && segments[i] !== String(path[i])) return false;
  }
  return true;
}

/** The first policy matching `path`, or `undefined` when none does (NOT `lww`: see {@link positional}). */
function policyFor(
  policies: readonly CompiledPolicy[],
  path: readonly Key[],
): MergeFn | undefined {
  for (const p of policies) {
    if (matchSegments(p.segments, path)) return p.merge;
  }
  return undefined;
}

/**
 * @internal The selective-undo dispatch (`storeHistory`'s `policies`/`folds`), per path of an
 * inverse `set(prev = N, next = P)` resolved against the current value `C` as `merge(N, P, C)`:
 * a custom fold ⇒ my inverse whole (a fold has no two-sided form); a `keyedArray` merge policy ⇒
 * that policy (identity-aware undo); `preserve` ⇒ whole (an undo never writes a conflict value);
 * any other explicit policy ⇒ that policy (`lww` = whole); NO policy ⇒ {@link undoMerge} for an
 * array, `merge3` for anything else.
 */
export function undoMergeFor(
  policies?: readonly MergePolicyEntry[],
  folds?: readonly FoldPolicyEntry[],
): (path: readonly Key[]) => MergeFn {
  const compiled = compilePolicies(policies ?? []);
  const custom = compilePolicies(
    (folds ?? []).map((f) => ({ path: f.path, merge: lww })),
  );
  return (path) => {
    if (custom.some((f) => matchSegments(f.segments, path))) return lww;
    const merge = policyFor(compiled, path);
    if (merge === undefined) return noPolicyUndo;
    if (merge === preserve) return lww;
    return merge;
  };
}

const noPolicyUndo: MergeFn = (ancestor, mine, theirs, ctx) =>
  isPlainArray(mine)
    ? undoMerge(ancestor, mine, theirs, ctx)
    : merge3(ancestor, mine, theirs);

const SEP = ''; // unit separator: keeps joined path keys prefix-unambiguous
const keyOf = (path: readonly Key[]): string => path.map(String).join(SEP);

/**
 * One retained concurrent write at a path. The register keeps at most one sibling per origin
 * (a replica's newer op replaces its own older one) plus a per-origin supersession watermark,
 * so state stays bounded by the concurrent-writer count, not the op count.
 */
export type SyncSibling = {
  readonly kind: 'set' | 'delete' | 'clear';
  /** The written value for a `set`; absent for `delete`/`clear`. */
  readonly value?: unknown;
  /**
   * On a `set` sibling only: the value the write replaced, the ancestor a value-merging fold
   * merges this sibling against. A `delete` or `clear` sibling never carries it, even though a
   * delete op on the wire does: there `prev` is the emitter's own inversion basis (undo, rebase,
   * replay), which reads the op and never a retained sibling.
   */
  readonly prev?: unknown;
  readonly writer: string;
  readonly origin: string;
  readonly hlc: Hlc;
  readonly epoch: number;
  /** The `st` of the op, whatever its kind; absent where the op had none. */
  readonly st?: ArrayStamps;
};

/**
 * What a fold decided for a path: a value to graft, a key removal, or `clear` (the register
 * abstains and the value at that path comes from the nearest ancestor write instead).
 */
export type FoldResult =
  | { readonly kind: 'set'; readonly value: unknown }
  | { readonly kind: 'delete' }
  | { readonly kind: 'clear' };

/**
 * A conflict-resolution fold over the live sibling set of one path register. Called with the
 * full set of causally-maximal concurrent writes; must be a pure function of that SET (never
 * of arrival order); then the materialized value converges on every peer by construction.
 *
 * A custom fold MUST keep `epoch` as its outermost comparison (prefer max-epoch siblings
 * unconditionally, as {@link compareSiblings} does). The epoch exists to retire stale values: a
 * long-partitioned replica can resurface an old write that nothing ever cited, and without the
 * epoch gate a fold that ranks it high would snap the value backwards. Folding a lower-epoch
 * sibling's content into the result reopens exactly that hazard.
 *
 * A fold of one sibling MUST return that sibling: its value for a `set` (structurally equal), a
 * `delete` for a delete, a `clear` for a clear. A plain local write cites every live sibling at its
 * path, so afterwards the writer's own write is the only live sibling there, and the writer keeps
 * the value it wrote without folding it. A fold that changes a lone sibling therefore shows one
 * value on the writer and another on every peer. In dev mode a local write at a custom-fold path
 * that breaks this logs a warning.
 */
export type FoldFn = (
  siblings: readonly SyncSibling[],
  ctx: MergeContext,
) => FoldResult;

export type FoldPolicyEntry = {
  /** `'todos.*.title'` or a segment array; `'*'` matches exactly one segment. */
  readonly path: string | readonly Key[];
  readonly fold: FoldFn;
};

/**
 * A sibling as the register keeps it: only a `set` keeps `prev` (a merge fold's ancestor). A
 * checkpoint written before that rule may hold a delete sibling with the whole deleted record as
 * `prev`; loading it drops the field, so the next checkpoint no longer carries it.
 */
const retained = (s: SyncSibling): SyncSibling => {
  const isPrevKept = s.kind === 'set' || !Object.hasOwn(s, 'prev');
  // nobody has checked a stored checkpoint: a fold may not meet stamps it cannot read
  const { kind, value: next, epoch, st } = s;
  const isSound = !st || faultOf({ kind, next, epoch, st }, s.hlc) === null;
  if (isPrevKept && isSound) return s;
  const { prev, st: _st, ...rest } = s;
  return {
    ...rest,
    ...(isPrevKept && Object.hasOwn(s, 'prev') ? { prev } : {}),
    ...(isSound && st ? { st } : {}),
  };
};

const kindClass = (k: SyncSibling['kind']): number => (k === 'clear' ? 0 : 1);

/**
 * The register's total order: max by `(epoch, kind-class, hlc, writer, origin)`, where `set`
 * and `delete` outrank `clear` at equal epoch. Epoch first makes an authority bump decisive
 * regardless of clocks (and closes stale-value resurrection); the kind-class tier makes a
 * concurrent edit's survival of a subtree replace categorical rather than a clock race; origin
 * last keeps the order strict when two replicas share a writer and a stamp.
 */
export function compareSiblings(a: SyncSibling, b: SyncSibling): number {
  if (a.epoch !== b.epoch) return a.epoch - b.epoch;
  const kc = kindClass(a.kind) - kindClass(b.kind);
  if (kc !== 0) return kc;
  const byTotal = compareTotal(a.hlc, a.writer, b.hlc, b.writer);
  if (byTotal !== 0) return byTotal;
  return a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0;
}

const maxSibling = (siblings: readonly SyncSibling[]): SyncSibling =>
  siblings.reduce((a, b) => (compareSiblings(a, b) >= 0 ? a : b));

/** Last-writer-wins over the live sibling set: the {@link compareSiblings} maximum, as-is. */
export const defaultFold: FoldFn = (siblings) => {
  const winner = maxSibling(siblings);
  return winner.kind === 'set'
    ? { kind: 'set', value: winner.value }
    : { kind: winner.kind };
};

// preserve on the register seam: every top-precedence live sibling survives as data. A delete
// competes as a value (it may surface inside the conflict as a `Deleted` marker); lower-epoch siblings
// never surface (the epoch gate stays outermost).
const preserveFold: FoldFn = (siblings) => {
  const winner = maxSibling(siblings);
  if (winner.kind === 'clear') return { kind: 'clear' };
  const top = siblings.filter(
    (s) => s.epoch === winner.epoch && s.kind !== 'clear',
  );
  if (top.length === 1) {
    return top[0].kind === 'set'
      ? { kind: 'set', value: top[0].value }
      : { kind: 'delete' };
  }
  const ordered = [...top].sort((a, b) => compareSiblings(b, a));
  const values = ordered.map((s) => (s.kind === 'set' ? s.value : undefined));
  // the runner-up's `prev` (what it replaced), not a common ancestor of the siblings; absent
  // when the runner-up is a delete, which keeps no `prev`
  return { kind: 'set', value: conflictOf(values, ordered[1].prev) };
};

// A two-sided MergeFn generalized to N siblings: reduce over the canonically-ordered
// top-precedence set, winner first, each step merging the next sibling against its own `prev`
// as the ancestor. The iteration order is a pure function of the set, so the result converges
// even for merges that are not associative (the reason pairwise-at-arrival diverged).
const mergeFold = (merge: MergeFn): FoldFn => {
  return (siblings, ctx) => {
    const ordered = [...siblings].sort((a, b) => compareSiblings(b, a));
    const winner = ordered[0];
    if (winner.kind !== 'set') return { kind: winner.kind };
    let acc = winner.value;
    for (let i = 1; i < ordered.length; i++) {
      const s = ordered[i];
      if (s.kind !== 'set' || s.epoch !== winner.epoch) continue;
      acc = merge(s.prev, acc, s.value, ctx);
    }
    return { kind: 'set', value: acc };
  };
};

/** A canonical array index as a property key (`'length'` and `'01'` are not). */
const INDEX_KEY = /^(?:0|[1-9]\d*)$/;

const UNGRAFTED: unique symbol = Symbol('ungrafted');

/**
 * Whether `side` moved a value: some slot changed to a value that structurally equals ANOTHER
 * ancestor slot, and that source slot changed too (the value left it). A copy (the source slot
 * kept its value) or an edit that happens to equal another slot is not a move; every pure move
 * (a swap, a rotation, a shift, a move among duplicates) is.
 */
function movedAgainst(
  anc: readonly unknown[],
  side: readonly unknown[],
): boolean {
  for (let i = 0; i < side.length; i++) {
    if (i < anc.length && structEq(side[i], anc[i])) continue;
    for (let j = 0; j < anc.length; j++) {
      if (
        j !== i &&
        structEq(side[i], anc[j]) &&
        (j >= side.length || !structEq(side[j], anc[j]))
      )
        return true;
    }
  }
  return false;
}

/** The positional three-way merge; `movedMine: false` ignores moves on `mine` (the undo merge). */
function positionalMerge(
  ancestor: unknown,
  mine: unknown,
  theirs: unknown,
  movedMine: boolean,
): unknown {
  if (!isPlainArray(ancestor) || !isPlainArray(mine) || !isPlainArray(theirs))
    return mine;
  if (ancestor.length !== mine.length || ancestor.length !== theirs.length)
    return mine;
  if (
    (movedMine && movedAgainst(ancestor, mine)) ||
    movedAgainst(ancestor, theirs)
  )
    return mine;
  // every index, holes included (a hole reads as `undefined`), so equal inputs give equal outputs
  let changed = false;
  const out = Array.from(mine, (m, i) => {
    const a = ancestor[i];
    const t = theirs[i];
    const v = structEq(m, a) ? t : structEq(t, a) ? m : merge3(a, m, t);
    if (!Object.is(v, m) || !(i in mine)) changed = true;
    return v;
  });
  return changed ? out : mine;
}

/**
 * The positional array merge, and the fold of an array path that matches NO merge policy.
 * Concurrent writes of one array merge slot by slot against the merged side's `prev` WHEN SAFE:
 * all three are plain arrays of equal length and neither side moved a value (see below). Then a
 * slot only one side changed takes that side's value, and a slot both changed merges like
 * {@link merge3} (records key by key, anything else `mine`). Otherwise `mine` (the total-order
 * winner) is kept whole, as `lww` would.
 *
 * A side moved a value when a changed slot structurally equals another ancestor slot whose own
 * value changed too. A copy into a slot is not a move; an equal-valued swap is invisible. The
 * merge is identity-blind: a reorder that also edits every moved element folds by slot, and a
 * replacement against an edit of the same slot merges the two field-wise. Lists whose elements
 * move and edit concurrently want the `keyedArray` merge policy or a keyed container. An explicit
 * `lww` policy keeps the winner whole.
 */
export const positional: MergeFn = (ancestor, mine, theirs) =>
  positionalMerge(ancestor, mine, theirs, true);

/**
 * The selective-undo merge for an array with no matching policy: `undoMerge(N, P, C)` with
 * `N` = my forward write's value, `P` = the value it replaced (what undo restores), `C` = the
 * current value. Like {@link positional} with `N` as the ancestor, except that only moves on the
 * CURRENT side count: my own write may itself have been a reorder, so a move between `P` and `N`
 * does not keep my inverse whole. Equal length and no move by others ⇒ slot by slot (a slot
 * nobody else changed returns to `P`, a slot others changed keeps their value, a slot both
 * changed merges like {@link merge3}); otherwise `P` whole.
 */
export const undoMerge: MergeFn = (ancestor, mine, theirs) =>
  positionalMerge(ancestor, mine, theirs, false);

const positionalFold = mergeFold(positional);

/** No matching policy: arrays fold by {@link positional}, everything else by {@link defaultFold}. */
const noPolicyFold: FoldFn = (siblings, ctx) => {
  const winner = maxSibling(siblings);
  return winner.kind === 'set' && isPlainArray(winner.value)
    ? positionalFold(siblings, ctx)
    : defaultFold(siblings, ctx);
};

/**
 * Per-path register state, serializable: the live + superseded siblings and the per-origin
 * supersession watermarks. This is what a snapshot ships, never a folded value: a
 * joiner seeded with only a value cannot supersede or be superseded correctly afterwards.
 */
export type RegisterCheckpoint = {
  readonly path: readonly Key[];
  readonly siblings: readonly SyncSibling[];
  readonly water: Readonly<Record<string, Hlc>>;
  /** The relay's epoch baseline at this path (wire twin of `RegisterCheckpoint.epoch`); the fold ignores it. */
  readonly epoch?: number;
  /** The name of an array no write holds, as it was before the first index write in it. */
  readonly base?: string;
};

/** One register's live siblings, as {@link ConvergingApply.liveUnder} reports them. */
export type LiveRegister = {
  readonly path: readonly Key[];
  readonly siblings: readonly SyncSibling[];
};

/**
 * The highest HLC this replica has applied from each origin: what it has observed, as a version
 * vector. A sibling whose `hlc` is at or below the vector's entry for its origin was observed by
 * this replica (one writer per origin, applied in that writer's order). Maintained on every ingest
 * and checkpoint load, and never lowered by pruning or a `reset()`. Only {@link OpSync.hydrate}
 * lowers an entry, where the checkpoint it loads lacks writes of that origin the replica held.
 */
export type AppliedFrontier = Readonly<Record<string, Hlc>>;

/**
 * Whether two {@link AppliedFrontier}s are the same observation: the same origins, each at the same
 * stamp. Replicas whose frontiers are equal have applied the same op set (one writer per origin,
 * applied in that writer's order), so by convergence they hold the same state. A derivation can
 * carry the frontier it was computed against, and a reader compares it with its own to tell
 * whether the result describes the document it is looking at.
 */
export function frontierEquals(
  a: AppliedFrontier,
  b: AppliedFrontier,
): boolean {
  const origins = Object.keys(a);
  if (origins.length !== Object.keys(b).length) return false;
  for (const o of origins) {
    if (!Object.hasOwn(b, o) || compareHlc(a[o], b[o]) !== 0) return false;
  }
  return true;
}

export type ConvergingApply = {
  /**
   * Fold an envelope into the per-path registers and return the materialization deltas the
   * local store must apply: plain `set`/`delete` ops (never `clear`), `[]` when no fold
   * winner changed. Pass `local: true` for envelopes this peer emitted itself: registered,
   * nothing returned, unless `reconcile: true` is also set, which registers the op locally AND
   * returns the fold delta. Every emission that lands as a peer receives it uses it (a fork commit,
   * any `emitOps`, a restored outbox): the store moves by the fold delta rather than showing the
   * raw ops. There is no stamp gate: a delayed or
   * concurrent op always folds, and garbage collection (`settle`) only ever removes what such an
   * op cannot observe.
   */
  ingest(
    env: OpEnvelope,
    opt?: { local?: boolean; reconcile?: boolean },
  ): StoreOp[];
  /**
   * Stamp locally-diffed ops for emission: each op cites the live dots at its path and adopts
   * `max(observed epoch, own prior epoch at the path)`, plus 1 per path when `bump` is set (an
   * authority override). A `set`/`delete` at a path additionally expands into one `clear` per
   * live descendant register (the observed-remove half of a subtree replace), so a concurrent
   * descendant edit this replica never saw stays live and survives the replace. Pass `frontier` to
   * cite only the siblings observed as of that point (a fork committing what it saw when it forked),
   * so mid-flight writes stay concurrent instead of being superseded. An op that loses to an override
   * the frontier does not cover gets no clears.
   */
  stamp(
    ops: readonly StoreOp[],
    opt?: {
      bump?: boolean;
      frontier?: DotFrontier;
      /** With a frontier, siblings this origin registered after `seq` count as observed too. */
      since?: { readonly origin: string; readonly seq: number };
      /** What the author of the op at a path had seen, instead of the above. */
      seenAt?: (path: readonly Key[]) => OpConditions | undefined;
    },
  ): SyncOp[];
  /** Capture the current observation frontier, for later scoped emission; O(1). */
  captureFrontier(): DotFrontier;
  /** The live (causally-maximal) siblings at a path: the emission-frontier read. */
  liveAt(path: readonly Key[]): readonly SyncSibling[];
  /**
   * The live registers at and under a path, shallow-first: what a reader compares its own
   * observation frontier against to tell "someone wrote here since I looked" for a whole
   * subtree (a fork's conflict projection). Registers with no live sibling are omitted.
   */
  liveUnder(path: readonly Key[]): readonly LiveRegister[];
  /** The per-origin observation vector; see {@link AppliedFrontier}. */
  appliedFrontier(): AppliedFrontier;
  /**
   * Deepest-live-wins materialization of the whole tree from the current register state: the
   * root register's fold value with every live descendant fold grafted on. This is what a
   * replica's root reads after loading a checkpoint, so a joiner given only register state
   * (never a folded value) can derive its root through its OWN fold configuration.
   */
  materialize(): unknown;
  /** Serializable register state for a snapshot/seed checkpoint. */
  checkpoint(): RegisterCheckpoint[];
  /**
   * Merge checkpointed register state in (idempotent; call after `reset()` on hydrate). Returns
   * the materialization of the loaded registers as deltas, each register taken as changed from
   * nothing: applied over the checkpoint's root they give the value this replica's fold derives
   * from that state (a checkpoint written under another fold carries a root that is stale here).
   */
  load(registers: readonly RegisterCheckpoint[]): StoreOp[];
  /**
   * Effect-preserving garbage collection, the twin of the relay's `settle`. `settled[o]` is the
   * stamp at or below which nothing new from origin `o` can arrive, a second delivery of an
   * envelope included: this interface keeps no version numbers, so one that comes again after a
   * settle would show a superseded value ({@link OpSync.receive} drops it first). Drops covered siblings and
   * watermarks at or below it; never a live tombstone. With `paths`, only the registers at those
   * paths are visited: a replica collects where a write landed.
   */
  settle(
    settled: Readonly<Record<string, Hlc>>,
    paths?: readonly (readonly Key[])[],
  ): void;
  /**
   * This replica's emission epoch floors: the highest epoch it has emitted per path. They are
   * the client half of the epoch baseline and must survive a reload: `load` recovers a floor
   * only from a retained own sibling, and garbage collection may have collected it. Persist
   * these beside the local snapshot and hand them back with `restoreFloors`.
   */
  emissionFloors(): readonly {
    readonly path: readonly Key[];
    readonly epoch: number;
  }[];
  /** Raise emission floors from a persisted set (idempotent, never lowers). */
  restoreFloors(
    floors: readonly {
      readonly path: readonly Key[];
      readonly epoch: number;
    }[],
  ): void;
  /** Drop every emission floor: baselines belong to a room generation, and a new one starts clean. */
  clearFloors(): void;
  /** Drop all registers (snapshot compaction / rehydration boundary). Emission epoch floors survive. */
  reset(): void;
};

/** What one op is stamped under, `epoch` the highest its author had seen there. */
type OpConditions = {
  readonly bump: boolean;
  readonly epoch: number;
  readonly frontier?: DotFrontier;
  readonly since?: { readonly origin: string; readonly seq: number };
};

type PathReg = {
  readonly path: readonly Key[];
  readonly siblings: Map<string, SyncSibling>;
  readonly water: Map<string, Hlc>;
  /** signature of the current live set, the cheap change detector. */
  sig: string;
  /** the last fold result: what the store currently materializes for this path. */
  result?: FoldResult;
  /** of an array that folds by its stamps: the result with who put what there. */
  view?: ArrayView;
  /** see `RegisterCheckpoint.base`. */
  base?: string;
};

/**
 * The graft-side container admission. MUST equal `diffNode`'s descent set (plain records and
 * plain non-opaque arrays) and `applyAt`'s copy set: emission, incremental apply and
 * checkpoint materialization decide "container or leaf" identically, or a checkpoint-seeded
 * replica and an incrementally-applied one disagree about the same op set.
 */
const isContainer = (v: unknown): v is Record<string, unknown> =>
  isPlainArray(v) || isRecord(v);

/**
 * The unsequenced-topology convergence core: a dot-citation multi-value register per path.
 * An op supersedes exactly the sibling dots it cites; uncited concurrent writes stay live; a
 * pluggable fold resolves the live set at read. Both the live set and any pure fold over it
 * are functions of the delivered op SET, so any arrival order of the same envelopes (split,
 * duplicated, cites-before-ops) yields the same state.
 */
export function createConvergingApply(opt?: {
  policies?: readonly MergePolicyEntry[];
  /** Per-path custom folds; take precedence over the `policies` mapping. */
  folds?: readonly FoldPolicyEntry[];
  /** The local replica id: lets loaded checkpoints restore this replica's emission epoch floors. */
  origin?: string;
  /**
   * The emission floor at a path, kept by the caller. Given, stamping asks it at every stamp and
   * this apply keeps no floors of its own: `emissionFloors()` is empty and `restoreFloors` and
   * `clearFloors` do nothing.
   */
  emissionFloor?: (path: readonly Key[]) => number;
}): ConvergingApply {
  const {
    reversible: _reversible,
    forget: _forget,
    epochAt: _epochAt,
    arrayAt: _arrayAt,
    commitAt: _commitAt,
    isKnown: _isKnown,
    resolve: _resolve,
    keepLost: _keepLost,
    metAt: _metAt,
    ...apply
  } = createReversibleApply(opt);
  return apply;
}

/** The rows that lists have lost, by the list's path key. */
type LostByList = Map<string, LostRows>;
type StampOptions = NonNullable<Parameters<ConvergingApply['stamp']>[1]> & {
  /** The document before the ops, for what no register holds. */
  from?: unknown;
  /** Under a frontier: the last write of each origin that had been taken as it was captured. */
  taken?: AppliedFrontier | undefined;
  /** The ops are the settled document with their authors' changes in it, whatever these had met. */
  isSettled?: boolean;
  /** What such an author may have put back. */
  lost?: LostByList;
  /** Writes of arrays that are folded with all that is live there, by the path's key. */
  arrays?: ReadonlyMap<string, ArrayCommit> | undefined;
};
/** A {@link ConvergingApply} whose register writes can be taken back. Not in the public api. */
type ReversibleApply = Omit<ConvergingApply, 'stamp' | 'ingest'> & {
  /** `root`: the document as it was before these writes. */
  ingest(
    env: OpEnvelope,
    opt?: Parameters<ConvergingApply['ingest']>[1] & { root?: unknown },
  ): StoreOp[];
  stamp(ops: readonly StoreOp[], opt?: StampOptions): SyncOp[];
  /** What is shown at the path of an array, `shown` where no register holds it. */
  arrayAt(path: readonly Key[], shown: unknown): ArrayNow | undefined;
  /** What somebody had met of the array shown at a path; see `StampOptions.taken`. */
  metAt(
    path: readonly Key[],
    conditions: OpConditions,
    view: ArrayView,
    taken: AppliedFrontier | undefined,
  ): Met;
  /**
   * What the commit of a fork writes there, where the document shows `shown`: undefined when that is
   * nothing. Beneath an override the fork had not met it is the fork's own array.
   */
  commitAt(
    path: readonly Key[],
    start: ArrayStart,
    value: unknown,
    shown: unknown,
    /** The same without what no register was given yet: a held write, or a pending one. */
    settled: unknown,
    bump: boolean,
    cuts: number,
    /** Takes in the rows that were there as the fork began and are not any more. */
    lost?: LostByList,
  ): ArrayCommit | undefined;
  /**
   * The same writes as somebody makes them who had not met all that is live at an array: what they
   * had not met is folded in, and a write that leaves nothing to say is left out.
   */
  resolve(
    ops: readonly StoreOp[],
    opt: Omit<StampOptions, 'from'>,
    from: unknown,
  ): {
    readonly ops: readonly StoreOp[];
    readonly arrays: ReadonlyMap<string, ArrayCommit> | undefined;
  };
  /** Runs `write`, and keeps the rows that the lists at, above and below `paths` lose by it. */
  keepLost<R>(
    lost: LostByList,
    paths: readonly (readonly Key[])[],
    root: unknown,
    write: () => R,
  ): R;
  /** Whether the write of `s` at a path is held, or was written over by one that is held. */
  isKnown(path: readonly Key[], s: Dot): boolean;
  /**
   * Runs `write` and hands back what it returned with an `undo` for everything it changed. A raise
   * undoes it first. The ingest counter is the one thing kept: a frontier captured meanwhile must
   * not cover a later write.
   */
  reversible<R>(write: () => R): { readonly value: R; undo(): void };
  /** Drops what was observed of these origins: the state that held it is about to be replaced. */
  forget(origins: Iterable<string>): void;
  /** The highest epoch a write of `origin` at a path has seen, of others up to arrival `seq`. */
  epochAt(path: readonly Key[], origin: string, seq: number): number;
};

const NAMES_KEPT = 16;
const FORGOTTEN: ArrayName = { name: '', since: -1 };
/** A name the array at a path had. Undefined: not known. `isCut`: nor whether it was another array before. */
type ArrayName = {
  readonly name: string | undefined;
  readonly since: number;
  readonly isCut?: boolean;
};
/** A write at a place in an array. `prev` is undefined where it replaced nothing. */
type Placed = { readonly seq: number; readonly prev: unknown };
const PLACED_KEPT = 8;
// how many writes that went from the registers keep their place in the arrivals
const GONE_KEPT = 1024;

function createReversibleApply(
  opt?: Parameters<typeof createConvergingApply>[0],
): ReversibleApply {
  // set while a reversible write runs: how to take back each change so far, oldest first
  let changes: (() => void)[] | undefined;
  // set once such a write swapped the maps: undoing the swap undoes what is put in the new ones
  let isSwapped = false;
  // the maps such a swap replaced: a write they held already keeps its place in the arrivals
  let replaced:
    | {
        readonly registers: typeof registers;
        readonly seqs: typeof seqs;
        readonly placed: typeof placed;
      }
    | undefined;
  const put = <K, V>(
    map: Map<K, V>,
    key: K,
    value: V,
    isUndoneBySwap = false,
  ): void => {
    if (changes && !(isSwapped && isUndoneBySwap)) {
      const had = map.has(key);
      const was = map.get(key) as V;
      changes.push(() => {
        if (had) map.set(key, was);
        else map.delete(key);
      });
    }
    map.set(key, value);
  };

  let registers = new Map<string, PathReg>();
  const self = opt?.origin ?? '';
  const holder = opt?.emissionFloor;
  // a number that is not a valid epoch must fail here, at its source, never reach an envelope
  const heldFloor = (path: readonly Key[]): number => {
    const n = (holder as (path: readonly Key[]) => number)(path);
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
      throw new TypeError(
        `[@mmstack/primitives] emissionFloor must return a finite number that is not negative for every path: it returned ${String(n)} at ${JSON.stringify(path)}`,
      );
    }
    return n;
  };
  // per-path floor of this replica's own emitted epochs: monotone, survives reset() so a
  // rehydrated replica can never re-emit below an epoch it already exposed
  let floors = new Map<string, number>();
  let floorPaths = new Map<string, readonly Key[]>();
  const raiseFloor = (path: readonly Key[], epoch: number): void => {
    if (holder || epoch <= 0) return;
    const key = keyOf(path);
    put(floorPaths, key, path);
    put(floors, key, Math.max(floors.get(key) ?? 0, epoch));
  };
  // monotone ingest counter + the seq at which each live sibling arrived (keyed pathKey → origin).
  // captureFrontier() reads the counter in O(1); a frontier-scoped stamp cites only siblings at or
  // below the captured seq. Side-mapped so the public sibling/checkpoint shapes stay unchanged.
  let ingestSeq = 0;
  // the last names of the array at a path, the latest first, each with when it came. An author can have
  // seen one before a checkpoint was loaded, so these stay
  const namesAt = new Map<string, readonly ArrayName[]>();
  const nameAt = (
    key: string,
    name: string | undefined,
    isCut = name === undefined,
  ): void => {
    const names = namesAt.get(key) ?? [];
    if (names.length && names[0].name === name) return;
    // of what is left out only this is known: it was another one
    const older =
      names.length < NAMES_KEPT ? names : [...names.slice(0, -2), FORGOTTEN];
    put(namesAt, key, [{ name, since: ingestSeq, isCut }, ...older]);
  };
  let seqs = new Map<string, Map<string, number>>();
  // the last writes at a place in an array, the oldest first: when each came, and what it replaced
  let placed = new Map<string, readonly Placed[]>();
  // the arrivals of writes the registers hold no more: a state that is loaded can bring one again
  const gone = new Map<string, { readonly hlc: Hlc; readonly seq: number }>();
  const goneKey = (key: string, origin: string): string =>
    key + SEP + SEP + origin;
  const isOlder = (a: Hlc | undefined, b: Hlc | undefined): boolean =>
    !!b && (!a || compareHlc(a, b) < 0);
  const keepGone = (
    key: string,
    { origin, hlc }: Pick<SyncSibling, 'origin' | 'hlc'>,
    seq: number | undefined,
  ): void => {
    const id = goneKey(key, origin);
    if (seq === undefined || isOlder(hlc, gone.get(id)?.hlc)) return;
    gone.delete(id);
    gone.set(id, { hlc, seq });
    if (gone.size > GONE_KEPT) gone.delete(gone.keys().next().value as string);
  };
  // per-origin highest HLC applied: the observation vector (survives reset — knowledge, not state)
  let applied = new Map<string, Hlc>();
  const keepLater = (
    clocks: Map<string, Hlc>,
    origin: string,
    hlc: Hlc,
  ): void => {
    const cur = clocks.get(origin);
    if (!cur || compareHlc(hlc, cur) > 0) put(clocks, origin, hlc, true);
  };
  const setSeq = (
    { path }: PathReg,
    { origin, hlc }: SyncSibling,
    prev: unknown,
    arrived: number,
  ): void => {
    const key = keyOf(path);
    const held = replaced?.registers.get(key)?.siblings.get(origin);
    const before = [
      held && { hlc: held.hlc, seq: replaced?.seqs.get(key)?.get(origin) },
      gone.get(goneKey(key, origin)),
    ];
    // who was there for a later write of its author at this path was there for this one
    const seq =
      before.find((b) => b && compareHlc(b.hlc, hlc) >= 0)?.seq ?? arrived;
    let sm = seqs.get(key);
    if (!sm) put(seqs, key, (sm = new Map()), true);
    put(sm, origin, seq, true);
    if (!path.some((k) => typeof k === 'number')) return;
    const had = placed.get(key) ?? replaced?.placed.get(key) ?? [];
    const isNew = seq === arrived || !had.length;
    const all = isNew ? [...had, { seq, prev }] : had;
    put(placed, key, all.slice(-PLACED_KEPT), true);
  };
  const policies = compilePolicies(opt?.policies ?? []);
  const customFolds = (opt?.folds ?? []).map((e) => ({
    segments:
      typeof e.path === 'string' ? e.path.split('.') : e.path.map(String),
    fold: e.fold,
  }));

  const customFoldAt = (path: readonly Key[]): FoldFn | undefined => {
    for (const f of customFolds) {
      if (matchSegments(f.segments, path)) return f.fold;
    }
    return undefined;
  };

  const foldFor = (path: readonly Key[]): FoldFn => {
    const custom = customFoldAt(path);
    if (custom) return custom;
    const merge = policyFor(policies, path);
    if (merge === undefined) return noPolicyFold;
    if (merge === lww || merge === replace) return defaultFold;
    if (merge === preserve) return preserveFold;
    return mergeFold(merge);
  };

  const arrayPolicyAt = (path: readonly Key[]): ArrayPolicy | undefined =>
    customFoldAt(path)
      ? undefined
      : arrayPolicyOf(policyFor(policies, path), path);

  /** The arrays that are live together, when the winner is one that folds by its stamps. */
  const arraysOf = (
    path: readonly Key[],
    live: readonly SyncSibling[],
  ): ArrayView | undefined => {
    if (!live.some((s) => isPlainArray(s.value))) return undefined;
    const winner = maxSibling(live);
    if (!isPlainArray(winner.value)) return undefined;
    const policy = arrayPolicyAt(path);
    if (!policy) return undefined;
    const sides = live.filter(
      (s) => s.epoch === winner.epoch && isPlainArray(s.value),
    );
    return foldArrays(
      sides.sort((a, b) => compareSiblings(b, a)),
      policy,
    );
  };

  // dev-only, once per path: a plain local write is not reconciled, so a custom fold that changes a
  // lone sibling leaves the writer on its raw value while peers apply the fold (the FoldFn law)
  const warnedFolds = new Set<string>();
  const lintLoneFolds = (env: OpEnvelope): void => {
    for (const op of env.ops) {
      const fold = customFoldAt(op.path);
      if (!fold) continue;
      const key = keyOf(op.path);
      const own = registers.get(key)?.siblings.get(env.origin);
      if (!own || warnedFolds.has(key)) continue;
      const res = fold([own], { path: op.path });
      const keeps =
        res.kind === own.kind &&
        (own.kind !== 'set' ||
          structEq((res as { value: unknown }).value, own.value));
      if (keeps) continue;
      warnedFolds.add(key);
      console.warn(
        `[@mmstack/primitives] the custom fold at "${op.path.join('.')}" changed a lone ${own.kind}: a fold of one sibling must return that sibling. This replica keeps the value it wrote while every peer shows the fold result, so the room diverges.`,
      );
    }
  };

  const regAt = (path: readonly Key[]): PathReg => {
    const key = keyOf(path);
    let reg = registers.get(key);
    if (!reg) {
      reg = { path, siblings: new Map(), water: new Map(), sig: '' };
      put(registers, key, reg, true);
    }
    return reg;
  };

  // each index write asks for it, and it takes a walk of the whole list
  const namesAbove = new WeakMap<object, string>();
  /** Names an array that came with what holds it, by what it was without the index writes in it. */
  const nameFromAbove = (path: readonly Key[]): void => {
    const value = fromAbove(path, undefined);
    if (!isPlainArray(value)) return;
    const name = namesAbove.get(value) ?? nameOf(value);
    namesAbove.set(value, name);
    nameAt(keyOf(path), name);
  };

  /**
   * Keeps the name of each array an index write goes into while no write holds it: afterwards the value
   * that is shown has the write in it, and somebody who has not met that gives the array another name.
   */
  const keepNames = (ops: readonly StoreOp[], root: unknown): void => {
    for (const { path } of ops) {
      let at = root;
      for (let n = 0; n < path.length; n++) {
        const over = path.slice(0, n);
        if (isPlainArray(at) && arrayPolicyAt(over)) {
          const from = nearestContributing(path.slice(0, n + 1));
          if (from && from.path.length < n) nameFromAbove(over);
          else if (!from && !registers.get(keyOf(over))?.base) {
            const isClean = !beneathOf(over).length;
            const reg = regAt(over);
            changes?.push(() => delete reg.base);
            reg.base = nameOf(at);
            nameAt(keyOf(over), isClean ? reg.base : undefined);
          }
        }
        if (!isRecord(at) && !isPlainArray(at)) break;
        at = (at as Record<string, unknown>)[String(path[n])];
      }
    }
  };

  const liveOf = (reg: PathReg): SyncSibling[] => {
    const out: SyncSibling[] = [];
    for (const [o, s] of reg.siblings) {
      const w = reg.water.get(o);
      if (!w || compareHlc(s.hlc, w) > 0) out.push(s);
    }
    return out.sort((a, b) =>
      a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0,
    );
  };

  const liveObserved = (
    reg: PathReg,
    frontier: DotFrontier | undefined,
    since: { readonly origin: string; readonly seq: number } | undefined,
  ): SyncSibling[] => {
    const live = liveOf(reg);
    if (!frontier) return live;
    const sm = seqs.get(keyOf(reg.path));
    return live.filter((s) => {
      const seq = sm?.get(s.origin) ?? 0;
      return (
        seq <= frontier.seq ||
        (since !== undefined && s.origin === since.origin && seq > since.seq)
      );
    });
  };

  const sigOf = (live: readonly SyncSibling[]): string =>
    JSON.stringify(
      live.map((s) => [s.origin, s.hlc.p, s.hlc.l, s.epoch, s.kind]),
    );

  /** Recompute the fold cache; true iff the materialized result meaningfully changed. */
  const refresh = (reg: PathReg): boolean => {
    const live = liveOf(reg);
    const sig = sigOf(live);
    if (sig === reg.sig) return false;
    if (changes && !isSwapped) {
      const { sig: sigBefore, result, view } = reg;
      changes.push(() => {
        reg.sig = sigBefore;
        reg.result = result;
        reg.view = view;
      });
    }
    reg.sig = sig;
    const view = arraysOf(reg.path, live);
    if (view) {
      const key = keyOf(reg.path);
      const isBare = live.some(
        (s) => isPlainArray(s.value) && s.st?.base === undefined,
      );
      const base = isBare ? view.marks.base : maxSibling(live).st?.base;
      // a write without stamps does not say whether it is of the array that was there
      if (base !== undefined) nameAt(key, base, isBare);
    }
    let next: FoldResult | undefined;
    if (view) next = { kind: 'set', value: view.value };
    else if (live.length) next = foldFor(reg.path)(live, { path: reg.path });
    reg.view = view;
    const prev = reg.result;
    const same =
      prev === next ||
      (!!prev &&
        !!next &&
        prev.kind === next.kind &&
        (prev.kind !== 'set' ||
          next.kind !== 'set' ||
          Object.is(prev.value, next.value) ||
          structEq(prev.value, next.value)));
    if (same) return false; // keep the previous result object: reference identity is the contract
    reg.result = next;
    return true;
  };

  const descendantsOf = (key: string): PathReg[] => {
    const out: PathReg[] = [];
    for (const [k, r] of registers) {
      if (k === key) continue;
      if (key === '' ? k !== '' : k.startsWith(key + SEP)) out.push(r);
    }
    return out.sort(
      (a, b) =>
        a.path.length - b.path.length ||
        (keyOf(a.path) < keyOf(b.path) ? -1 : 1),
    );
  };

  /** Nearest ancestor register that contributes a value or a deletion (clears and skipped writes abstain). */
  const nearestContributing = (path: readonly Key[]): PathReg | undefined => {
    for (let len = path.length - 1; len >= 0; len--) {
      const reg = registers.get(keyOf(path.slice(0, len)));
      if (reg?.result && reg.result.kind !== 'clear' && !skipped(reg))
        return reg;
    }
    return undefined;
  };

  /**
   * Grafts one write into `tree`, under the same length rule as `applyOps`: it never creates an
   * array, writes an index an array does not hold, writes a non-index key into an array or deletes
   * in an array. Such a write leaves `tree` as it was, records vivified on the way included.
   *
   * `made` holds the containers this rebuild copied or created itself. A graft writes into those in
   * place and copies any other container once before writing, so a record with many keys is copied
   * once per rebuild, not once per key. A register's value and an earlier result are never in it.
   */
  const graft = (
    tree: unknown,
    rel: readonly Key[],
    res: FoldResult,
    made: Set<unknown>,
  ): unknown => {
    const out = graftAt(tree, rel, res, made);
    return out === UNGRAFTED ? tree : out;
  };

  const graftAt = (
    tree: unknown,
    rel: readonly Key[],
    res: FoldResult,
    made: Set<unknown>,
  ): unknown => {
    if (!isContainer(tree)) return tree;
    const head = String(rel[0]);

    if (head === '__proto__') return tree;
    if (
      isPlainArray(tree) &&
      (!INDEX_KEY.test(head) ||
        !Object.hasOwn(tree, head) ||
        (rel.length === 1 && res.kind === 'delete'))
    )
      return UNGRAFTED;
    // a container made here sits only inside containers made here, so writing into it is unseen
    const writable = (): Record<string, unknown> => {
      if (made.has(tree)) return tree;
      const copy = (isPlainArray(tree) ? tree.slice() : { ...tree }) as Record<
        string,
        unknown
      >;
      made.add(copy);
      return copy;
    };
    if (rel.length === 1) {
      if (res.kind === 'delete') {
        if (!Object.hasOwn(tree, head)) return tree;
        const copy = writable();

        delete copy[head];
        return copy;
      }
      const copy = writable();
      copy[head] = (res as { value: unknown }).value;
      return copy;
    }
    if (!Object.hasOwn(tree, head)) {
      if (typeof rel[1] === 'number') return UNGRAFTED;
      const vivified = graftAt({}, rel.slice(1), res, made);
      if (vivified === UNGRAFTED) return UNGRAFTED;
      const copy = writable();
      copy[head] = vivified;
      return copy;
    }
    const child = graftAt(tree[head], rel.slice(1), res, made);
    if (child === UNGRAFTED) return UNGRAFTED;
    if (child === tree[head]) return tree;
    const copy = writable();
    copy[head] = child;
    return copy;
  };

  /** The container a value at `rel` under `value` lands in, per the graft rules, if any. */
  const parentAt = (
    value: unknown,
    rel: readonly Key[],
  ): Record<string, unknown> | undefined => {
    let cur = value;
    for (let i = 0; i < rel.length - 1; i++) {
      if (!isContainer(cur) || !Object.hasOwn(cur, String(rel[i])))
        return undefined;
      cur = cur[String(rel[i])];
    }
    return isContainer(cur) ? cur : undefined;
  };

  /**
   * Where one write lands under its holder (the nearest shown ancestor): `'drop'` hides it and
   * everything below it, `'skip'` leaves it out as if absent. The length rule skips an index write
   * that would change an array's length: a `set` at an index the array does not hold, or a
   * `delete` in an array. With no holder the registers do not know what the value holds, so the
   * write shows and whoever holds the value applies the rule (`applyOps` on a store, `graft` here);
   * only a `delete` whose last segment is a number is skipped there too, so it never hides the
   * writes below it.
   */
  const place = (
    holder: PathReg | undefined,
    path: readonly Key[],
    res: FoldResult,
  ): 'show' | 'drop' | 'skip' => {
    if (!holder)
      return res.kind === 'delete' && typeof path[path.length - 1] === 'number'
        ? 'skip'
        : 'show';
    const hres = holder.result;
    if (!hres || hres.kind !== 'set') return 'drop';
    const rel = path.slice(holder.path.length);
    const parent = parentAt(hres.value, rel);
    if (!parent) return 'drop';
    if (!isPlainArray(parent)) return 'show';
    const key = String(rel[rel.length - 1]);
    return res.kind === 'set' &&
      INDEX_KEY.test(key) &&
      Object.hasOwn(parent, key)
      ? 'show'
      : 'skip';
  };

  /**
   * How a write at `path` materializes: every contributing ancestor register down the chain must
   * be a `set` whose value composes containers to the next one. The drop rule is checked against
   * the WHOLE chain, since a graft fine under its nearest ancestor can still drop at a scalar
   * further up. A skipped ancestor is passed over, so it hides nothing below it.
   */
  const placement = (
    path: readonly Key[],
    res: FoldResult,
  ): 'show' | 'drop' | 'skip' => {
    let holder: PathReg | undefined;
    for (let len = 0; len < path.length; len++) {
      const reg = registers.get(keyOf(path.slice(0, len)));
      const r = reg?.result;
      if (!reg || !r || r.kind === 'clear') continue;
      const p = place(holder, reg.path, r);
      if (p === 'drop') return 'drop';
      if (p === 'show') holder = reg;
    }
    return place(holder, path, res);
  };

  const shows = (reg: PathReg): boolean =>
    !!reg.result && placement(reg.path, reg.result) === 'show';

  const skipped = (reg: PathReg): boolean =>
    !!reg.result &&
    reg.result.kind !== 'clear' &&
    placement(reg.path, reg.result) === 'skip';

  /** Deepest-live-wins subtree value: the register's fold value with every live descendant fold grafted on. */
  const materializeAt = ({
    path,
    result,
  }: Pick<PathReg, 'path' | 'result'>): unknown => {
    let tree: unknown = result?.kind === 'set' ? result.value : undefined;
    const made = new Set<unknown>();
    for (const d of descendantsOf(keyOf(path))) {
      const r = d.result;
      if (!r || r.kind === 'clear') continue;
      if (!shows(d)) continue; // dropped under a deleted/scalar ancestor, or skipped (matches applied deltas)
      if (tree === undefined) tree = {}; // vivify: deeper registers materialize without a root write
      tree = graft(tree, d.path.slice(path.length), r, made);
    }
    return tree;
  };

  const epochFor = (
    path: readonly Key[],
    live: readonly SyncSibling[],
    bump: boolean,
    seen: number,
  ): number => {
    let e = holder ? heldFloor(path) : (floors.get(keyOf(path)) ?? 0);
    if (seen > e) e = seen;
    for (const s of live) if (s.epoch > e) e = s.epoch;
    // a checkpoint or a persisted floor may hold what no envelope may carry
    return Math.min(Math.ceil(e), Number.MAX_SAFE_INTEGER) + Number(bump);
  };

  type Beneath = {
    readonly reg: PathReg;
    readonly live: readonly SyncSibling[];
  };
  const beneathOf = (
    path: readonly Key[],
    frontier?: DotFrontier,
    since?: OpConditions['since'],
  ): Beneath[] =>
    descendantsOf(keyOf(path)).map((reg) => ({
      reg,
      live: liveObserved(reg, frontier, since),
    }));

  /** What was met at the path of an array by who was shown what `live` and `beneath` show. */
  const metAt = (
    path: readonly Key[],
    live: readonly SyncSibling[],
    beneath: readonly Beneath[],
  ): Met => {
    const policy = arrayPolicyAt(path);
    const ordered = [...live].sort((a, b) => compareSiblings(b, a));
    const met: Met = policy ? metIn(ordered, policy) : new Map();
    for (const { live: own } of beneath)
      for (const s of own) if (s.kind !== 'clear') meet(met, s.origin, s.hlc);
    return met;
  };

  /** The value a path has without its own register: `shown` where no register above holds one. */
  const fromAbove = (path: readonly Key[], shown: unknown): unknown => {
    const above = nearestContributing(path);
    const res = above?.result;
    if (!above || !res) return shown;
    return res.kind === 'set' && shows(above)
      ? lookupAt(res.value, path.slice(above.path.length)).value
      : undefined;
  };

  /** What an author who had met `met` is shown at the path of an array. */
  const viewAt = (
    path: readonly Key[],
    beneath: readonly Beneath[],
    met: Met,
    shown: unknown,
  ): ArrayView => {
    const reg = registers.get(keyOf(path));
    const res = reg?.result;
    const isOwn = reg && res && res.kind !== 'clear' && shows(reg);
    const under: Parameters<typeof viewFor>[1] = isOwn
      ? {
          value: res.kind === 'set' ? res.value : undefined,
          marks: reg.view?.marks,
        }
      : {
          value: fromAbove(path, shown),
          base: nearestContributing(path) ? undefined : reg?.base,
        };
    let { value } = under;
    const laid: LaidOver[] = [];
    const made = new Set<unknown>();
    for (const { reg: d } of beneath) {
      const r = d.result;
      if (!r || r.kind === 'clear' || !shows(d)) continue;
      const place = d.path.slice(path.length);
      value = graft(value, place, r, made);
      if (r.kind === 'set' && isPlainArray(value) && String(place[0]) in value)
        laid.push({ place, dot: maxSibling(liveOf(d)) });
    }
    return viewFor(value, under, laid, met);
  };

  const arrayAt = (
    path: readonly Key[],
    shown: unknown,
  ): ArrayNow | undefined => {
    if (!arrayPolicyAt(path)) return undefined;
    const reg = registers.get(keyOf(path));
    const live = reg ? liveOf(reg) : [];
    const beneath = beneathOf(path);
    return {
      view: viewAt(path, beneath, metAt(path, live, beneath), shown),
      epoch: live.reduce((e, s) => Math.max(e, s.epoch), 0),
    };
  };

  const isStamped = (s: SyncSibling): boolean =>
    !!s.st || isPlainArray(s.value);

  /** The `st` of a write at the path of an array, by an author who had met what is given. */
  const stampsFor = (
    op: StoreOp,
    live: readonly SyncSibling[],
    beneath: readonly Beneath[],
    epoch: number,
    o: Parameters<ReversibleApply['stamp']>[1],
  ): ArrayStamps | undefined => {
    const next = op.kind === 'set' ? op.next : undefined;
    const prev = op.kind === 'clear' ? undefined : op.prev;
    if (!Array.isArray(next) && !Array.isArray(prev) && !live.some(isStamped))
      return undefined;
    const policy = arrayPolicyAt(op.path);
    if (!policy) return undefined;
    const shown =
      o?.from === undefined ? prev : lookupAt(o.from, op.path).value;
    const view = viewAt(op.path, beneath, metAt(op.path, live, beneath), shown);
    return stampsOver(view, next, ownDot(self, epoch), policy);
  };

  /**
   * What an author had met of what `now` shows, by the last write of each origin that was taken then.
   * With no such list: by what was live and seen, and of an own write since only itself.
   */
  const metUnder = (
    path: readonly Key[],
    { frontier, since }: OpConditions,
    { marks }: ArrayView,
    taken: AppliedFrontier | undefined,
  ): Met => {
    const key = keyOf(path);
    const reg = registers.get(key);
    if (taken) {
      const met: Met = new Map();
      for (const [origin, at] of marks.seen) {
        const isOwn = origin === self && !!since;
        const until = isOwn ? at : taken[origin];
        if (!until) continue;
        // a later write of the origin, or one that cites it, was here before this one came
        const came = !isOwn && reg?.siblings.get(origin)?.hlc;
        const isLate =
          came &&
          compareHlc(came, until) <= 0 &&
          (seqs.get(key)?.get(origin) ?? 0) > (frontier?.seq ?? Infinity);
        if (!isLate) met.set(origin, compareHlc(until, at) < 0 ? until : at);
        // of what came before it nothing is taken away
        else if (came.l > 0) met.set(origin, { p: came.p, l: came.l - 1 });
        else if (came.p > 0)
          met.set(origin, { p: came.p - 1, l: Number.MAX_SAFE_INTEGER });
      }
      return met;
    }
    const live = reg ? liveObserved(reg, frontier, undefined) : [];
    const met = metAt(path, live, beneathOf(path, frontier));
    const own = since && marks.seen.get(self);
    if (own) meet(met, self, own);
    return met;
  };

  /**
   * What the author of `op` means over the array `shown` by now. A list made earlier says nothing against
   * what came in since: only what differs from the one it was made over is its author's. That is `prev`
   * where the op has one. Else it is told by the live writes the author had not met, each against what it
   * replaced: those of the list first, then those by index.
   */
  const meantOver = (
    op: StoreOp & { readonly kind: 'set' },
    met: Met,
    shown: unknown,
    policy: ArrayPolicy,
    frontier: DotFrontier,
  ): unknown => {
    const { next, path } = op;
    const { merge } = policy;
    const over = (prev: unknown, mine: unknown): unknown => {
      if (![prev, shown].every(isPlainArray) || structEq(prev, shown))
        return mine;
      return structEq(prev, mine) ? shown : merge(prev, mine, shown);
    };
    if (Object.hasOwn(op, 'prev')) return over(op.prev, next);
    const reg = registers.get(keyOf(path));
    const isMet = ({ origin, hlc }: SyncSibling): boolean => {
      const until = met.get(origin);
      return !!until && compareHlc(until, hlc) >= 0;
    };
    const mine = (reg ? liveOf(reg) : [])
      .filter((s) => !isMet(s) && isPlainArray(s.prev) && isPlainArray(s.value))
      .sort((a, b) => compareSiblings(b, a))
      .reduce<unknown>(
        (list, s) =>
          structEq(s.prev, list) ? s.value : merge(s.prev, list, s.value),
        next,
      );
    return over(unindexed(path, shown, frontier), mine);
  };

  /** The list that is shown as it was without the writes by index that came after a frontier. */
  const unindexed = (
    path: readonly Key[],
    shown: unknown,
    { seq }: DotFrontier,
  ): unknown => {
    const made = new Set<unknown>();
    return descendantsOf(keyOf(path))
      .filter((reg) => reg.result && reg.result.kind !== 'clear' && shows(reg))
      .flatMap(({ path: at }) => {
        const all = placed.get(keyOf(at)) ?? [];
        const first = all.find((p) => p.seq > seq);
        // what came before the first that is kept is not known
        const isKnown = all.length < PLACED_KEPT || first !== all[0];
        return first && isKnown ? [{ at, ...first }] : [];
      })
      .sort((a, b) => b.seq - a.seq || b.at.length - a.at.length)
      .reduce<unknown>((list, { at, prev }) => {
        const place = at.slice(path.length);
        if (!lookupAt(list, place.slice(0, -1)).found) return list;
        const was: FoldResult =
          prev === undefined
            ? { kind: 'delete' }
            : { kind: 'set', value: prev };
        return graft(list, place, was, made);
      }, shown);
  };

  /** Whether what holds an array was written after a frontier, with another array in it than before. */
  const isAnew = (path: readonly Key[], { seq }: DotFrontier): boolean => {
    const above = nearestContributing(path);
    if (!above) return false;
    const { origin, value, prev } = maxSibling(liveOf(above));
    if ((seqs.get(keyOf(above.path))?.get(origin) ?? 0) <= seq) return false;
    const within = path.slice(above.path.length);
    const [is, was] = [value, prev].map((v) => lookupAt(v, within).value);
    return was !== undefined && !structEq(is, was);
  };

  /**
   * Whether the array the author of `op` was shown is another one than the array `base` names. Where
   * that cannot be told it is the same: taken for another one, what a peer wrote in it would be lost.
   */
  const isRenamed = (
    key: string,
    op: StoreOp & { readonly kind: 'set' },
    frontier: DotFrontier,
    base: string,
  ): boolean => {
    const names = namesAt.get(key) ?? [];
    const given = isPlainArray(op.prev) ? nameOf(op.prev) : undefined;
    const then = names.findIndex(({ since }) => since <= frontier.seq);
    const isNamed = then >= 0;
    const shown = isNamed ? names[then].name : given;
    if (given === base || shown === base) return false;
    const since = names.slice(0, isNamed ? then + 1 : names.length);
    if (since.some((n) => n.name === undefined) && isAnew(op.path, frontier))
      return given !== undefined;
    let [first, last] = [shown, shown];
    for (const { name, isCut } of names
      .slice(0, isNamed ? then : names.length)
      .reverse()) {
      if (isCut) {
        if (first !== last) return true;
        first = name;
      }
      first ??= name;
      last = name;
    }
    const isKnown = !names.length || names[0].name !== undefined;
    return isKnown && first !== undefined && first !== base;
  };

  /** What `op` writes at an array where its author may not have met all that is live. */
  const resolved = (
    op: StoreOp,
    conditions: OpConditions,
    from: unknown,
    { taken, isSettled, lost }: Omit<StampOptions, 'from'>,
  ): ArrayCommit | 'as it is' | undefined => {
    const { bump, epoch: seen, frontier, since } = conditions;
    if (!frontier || op.kind !== 'set' || !isPlainArray(op.next))
      return 'as it is';
    const { next } = op;
    const policy = arrayPolicyAt(op.path);
    const shown = lookupAt(from, op.path).value;
    const now = policy && arrayAt(op.path, shown);
    if (!policy || !now) return 'as it is';
    const key = keyOf(op.path);
    const reg = registers.get(key);
    const live = reg ? liveObserved(reg, frontier, since) : [];
    const epoch = epochFor(op.path, live, bump, seen);
    // an override they had not met stands: this goes out beside it, as any other value does
    if (now.epoch > epoch) return 'as it is';
    const own = ownDot(self, epoch);
    if (isSettled) {
      const rows = lost?.get(key) ?? new Map();
      return { view: writeOver(now.view, rows, next, own, policy), epoch };
    }
    const met = metUnder(op.path, conditions, now.view, taken);
    // by position a list of another shape is another list, and stands beside this one as it was given
    const isOther =
      !policy.identity && isRenamed(key, op, frontier, now.view.marks.base);
    const meant = isOther ? next : meantOver(op, met, shown, policy, frontier);
    const isEarlier = meant !== next;
    const isAll = [...now.view.marks.seen].every(([origin, at]) => {
      const until = met.get(origin);
      return !!until && compareHlc(until, at) >= 0;
    });
    if (isAll && !isEarlier) return 'as it is';
    const over = shownNow(now, shown, own, policy);
    const view = writeUnder(met, meant, over, own, policy);
    return view && { view, epoch, ...(isEarlier && { prev: shown }) };
  };

  /** The paths of the outermost arrays at, above and below a path. */
  const arraysAround = (
    root: unknown,
    path: readonly Key[],
  ): (readonly Key[])[] => {
    let at = root;
    for (let n = 0; n < path.length; n++) {
      if (isPlainArray(at)) return [path.slice(0, n)];
      if (!isRecord(at)) return [];
      at = at[String(path[n])];
    }
    const within = (v: unknown, p: readonly Key[]): (readonly Key[])[] => {
      if (isPlainArray(v)) return [p];
      if (!isRecord(v)) return [];
      return Object.keys(v).flatMap((k) => within(v[k], [...p, k]));
    };
    return within(at, path);
  };

  /** What the clear of an array carries, written beside what holds the array. */
  const clearedMet = (
    reg: PathReg,
    beneath: readonly Beneath[],
    live: readonly SyncSibling[],
  ): ArrayStamps | undefined => {
    if (!live.some(isStamped) || !arrayPolicyAt(reg.path)) return undefined;
    const key = keyOf(reg.path) + SEP;
    const met = metAt(
      reg.path,
      live,
      beneath.filter((b) => keyOf(b.reg.path).startsWith(key)),
    );
    return metAlone(met);
  };

  type Changed = { reg: PathReg; before: FoldResult | undefined };

  const deltas = (changed: Changed[]): StoreOp[] => {
    changed.sort(
      (a, b) =>
        a.reg.path.length - b.reg.path.length ||
        (keyOf(a.reg.path) < keyOf(b.reg.path) ? -1 : 1),
    );
    const out: StoreOp[] = [];
    const regions: string[] = [];
    const covered = (key: string): boolean =>
      regions.some(
        (r) => key === r || (r === '' ? true : key.startsWith(r + SEP)),
      );

    for (const { reg, before } of changed) {
      const key = keyOf(reg.path);
      if (covered(key)) continue;
      const res = reg.result;
      // a shown set that now folds to a skipped write leaves its slot to the region above
      const vacated =
        !!res &&
        res.kind !== 'clear' &&
        before?.kind === 'set' &&
        skipped(reg) &&
        placement(reg.path, before) === 'show';

      if (!res || res.kind === 'clear' || vacated) {
        // the register now abstains: re-materialize the nearest ancestor region it cleared out of
        if (!reg.path.length) continue;
        const anc = nearestContributing(reg.path);
        const ares = anc?.result;
        if (!anc || !ares || ares.kind !== 'set' || !shows(anc)) continue;
        out.push({ kind: 'set', path: anc.path, next: materializeAt(anc) });
        regions.push(keyOf(anc.path));
        continue;
      }

      if (!shows(reg)) continue; // dropped by the type-change rule or a deleted parent, or skipped

      if (res.kind === 'delete') {
        if (!reg.path.length) continue; // a root delete is meaningless
        out.push({
          kind: 'delete',
          path: reg.path,
          prev: before?.kind === 'set' ? before.value : undefined,
        });
      } else {
        out.push({ kind: 'set', path: reg.path, next: materializeAt(reg) });
      }
      regions.push(key);
    }
    return out;
  };

  return {
    ingest: (env, o) => {
      if (o && 'root' in o) keepNames(env.ops, o.root);
      const touched = new Map<string, Changed>();
      const seq = ++ingestSeq;
      keepLater(applied, env.origin, env.hlc);

      for (const op of env.ops) {
        if (!op.path.length && op.kind !== 'set') continue;
        const reg = regAt(op.path);
        const key = keyOf(op.path);
        if (!touched.has(key)) {
          touched.set(key, { reg, before: reg.result });
        }

        const sop = op as SyncOp;
        for (const c of sop.cites ?? []) {
          // a self-citation (the op citing its own dot) would born-dead the write; ignore it
          if (c.origin === env.origin && compareHlc(c.hlc, env.hlc) === 0)
            continue;
          keepLater(reg.water, c.origin, c.hlc);
        }
        const best = reg.siblings.get(env.origin);
        if (!best || compareHlc(env.hlc, best.hlc) > 0) {
          const sib: {
            -readonly [K in keyof SyncSibling]: SyncSibling[K];
          } = {
            kind: op.kind,
            writer: env.writer,
            origin: env.origin,
            hlc: env.hlc,
            epoch: sop.epoch ?? 0,
          };
          if (op.kind === 'set') sib.value = op.next;
          // the op keeps `prev` for its emitter's inversion; the register keeps it on a set only
          if (op.kind === 'set' && Object.hasOwn(op, 'prev')) {
            sib.prev = op.prev;
          }
          if (sop.st !== undefined) sib.st = sop.st;
          put(reg.siblings, env.origin, sib, true);
          setSeq(reg, sib, 'prev' in op ? op.prev : undefined, seq);
        }

        if (o?.local && (sop.epoch ?? 0) > 0) {
          raiseFloor(op.path, sop.epoch as number);
        }
      }

      const changed: Changed[] = [];
      for (const c of touched.values()) {
        if (refresh(c.reg)) changed.push(c);
      }
      if (
        o?.local &&
        !o?.reconcile &&
        customFolds.length &&
        (typeof ngDevMode === 'undefined' || ngDevMode)
      ) {
        lintLoneFolds(env);
      }
      if ((o?.local && !o?.reconcile) || !changed.length) return [];
      return deltas(changed);
    },

    stamp: (ops, o) => {
      const out: SyncOp[] = [];
      const all: OpConditions = {
        bump: !!o?.bump,
        epoch: 0,
        frontier: o?.frontier,
        since: o?.since,
      };
      const authoredKeys = new Set(ops.map((op) => keyOf(op.path)));
      const clearedKeys = new Set<string>();
      const cite = (live: readonly SyncSibling[]): Dot[] =>
        live.map(({ origin, hlc }) => ({ origin, hlc }));
      for (const given of ops) {
        // stamps speak of what their author was shown: those of another write say nothing here
        const op = 'st' in given ? withoutStamps(given) : given;
        const key = keyOf(op.path);
        const next = op.kind === 'set' ? op.next : undefined;
        const planned = o?.arrays?.get(key);
        // a commit was folded with all that is live, so it has seen all of that
        const commit =
          planned && Object.is(planned.view.value, next) ? planned : undefined;
        const { bump, epoch, frontier, since } =
          commit && !commit.isBeside
            ? { ...all, epoch: commit.epoch, frontier: undefined }
            : (o?.seenAt?.(op.path) ?? all);
        const reg = registers.get(key);
        const live = reg ? liveObserved(reg, frontier, since) : [];
        const e = commit ? commit.epoch : epochFor(op.path, live, bump, epoch);
        // a `replace` path keeps no ancestor: the set travels and registers without its `prev`
        // (the local op log keeps its own for inversion; `raws` carry the authored op whole)
        const authored =
          op.kind === 'set' &&
          Object.hasOwn(op, 'prev') &&
          policyFor(policies, op.path) === replace
            ? (({ prev: _dropped, ...kept }) => kept)(op)
            : op;
        const beneath = beneathOf(op.path, frontier, since);
        const st = commit
          ? writeStamps(
              { value: next, marks: commit.view.marks },
              ownDot(self, e),
            )
          : stampsFor(op, live, beneath, e, o);
        out.push({
          ...authored,
          cites: cite(live),
          epoch: e,
          ...(st && { st }),
        } as SyncOp);
        if (op.kind === 'clear') continue;
        // a write that loses to an override its author had not met takes nothing away beneath it
        const loses = (at: PathReg, own: number): boolean =>
          liveOf(at).some((s) => s.epoch > own);
        if (frontier && reg && loses(reg, e)) continue;
        const kept: string[] = [];
        for (const { reg: d, live: dlive } of beneath) {
          const dkey = keyOf(d.path);
          if (kept.some((key) => dkey.startsWith(key))) continue;
          if (frontier && loses(d, epochFor(d.path, dlive, bump, 0)))
            kept.push(dkey + SEP);
          if (d.result?.kind === 'clear') continue; // already abstaining
          // one op per path: an authored op there stands, and one generated clear covers the rest
          if (authoredKeys.has(dkey) || clearedKeys.has(dkey)) continue;
          if (!dlive.length) continue;
          clearedKeys.add(dkey);
          const de = epochFor(d.path, dlive, bump, 0);
          const met = clearedMet(d, beneath, dlive);
          out.push({
            kind: 'clear',
            path: d.path,
            cites: cite(dlive),
            epoch: de,
            ...(met && { st: met }),
          });
        }
      }
      return out;
    },

    captureFrontier: () => ({ seq: ingestSeq }),

    appliedFrontier: () => Object.fromEntries(applied),

    liveAt: (path) => {
      const reg = registers.get(keyOf(path));
      return reg ? liveOf(reg) : [];
    },

    liveUnder: (path) => {
      const key = keyOf(path);
      const out: LiveRegister[] = [];
      const at = registers.get(key);
      for (const reg of at ? [at, ...descendantsOf(key)] : descendantsOf(key)) {
        const siblings = liveOf(reg);
        if (siblings.length) out.push({ path: reg.path, siblings });
      }
      return out;
    },

    materialize: () => materializeAt(registers.get(keyOf([])) ?? { path: [] }),

    checkpoint: () => {
      const out: RegisterCheckpoint[] = [];
      for (const reg of registers.values()) {
        out.push({
          path: reg.path,
          siblings: [...reg.siblings.values()],
          water: Object.fromEntries(reg.water),
          ...(reg.base !== undefined && { base: reg.base }),
        });
      }
      return out;
    },

    load: (regs) => {
      const seq = ++ingestSeq;
      const loaded = new Map<string, Changed>();
      const lists = new Map<string, readonly Key[]>();
      for (const r of regs) {
        const reg = regAt(r.path);
        const key = keyOf(r.path);
        loaded.set(key, { reg, before: undefined });
        if (r.base !== undefined && reg.base === undefined) {
          changes?.push(() => delete reg.base);
          reg.base = r.base;
        }
        for (let n = 0; n < r.path.length; n++)
          if (typeof r.path[n] === 'number') {
            const list = r.path.slice(0, n);
            lists.set(keyOf(list), list);
          }
        if (r.base !== undefined) lists.set(key, r.path);
        for (const s of r.siblings) {
          keepLater(applied, s.origin, s.hlc);
          const cur = reg.siblings.get(s.origin);
          if (!cur || compareHlc(s.hlc, cur.hlc) > 0) {
            put(reg.siblings, s.origin, retained(s), true);
            setSeq(reg, s, s.prev, seq);
          }
        }
        for (const [o, h] of Object.entries(r.water)) {
          keepLater(applied, o, h); // a cited write was applied by the room this state came from
          keepLater(reg.water, o, h);
        }
        if (opt?.origin) {
          const own = reg.siblings.get(opt.origin);
          if (own) {
            raiseFloor(r.path, own.epoch);
          }
        }
        refresh(reg);
      }
      for (const [key, path] of lists) {
        const reg = registers.get(key);
        // one that a write holds was named by it
        if (reg && liveOf(reg).length) continue;
        if (nearestContributing(path)) nameFromAbove(path);
        else nameAt(key, reg?.base);
      }
      return deltas([...loaded.values()]);
    },

    emissionFloors: () =>
      [...floors].map(([key, epoch]) => ({
        path: floorPaths.get(key) as readonly Key[],
        epoch,
      })),
    restoreFloors: (entries) => {
      for (const f of entries) raiseFloor(f.path, f.epoch);
    },
    clearFloors: () => {
      if (changes) {
        const before = { floors, floorPaths };
        changes.push(() => {
          ({ floors, floorPaths } = before);
        });
      }
      floors = new Map();
      floorPaths = new Map();
    },
    settle: (settled, paths) => {
      const collect = (key: string, reg: PathReg): void => {
        const sm = seqs.get(key);
        for (const [o, s] of [...reg.siblings]) {
          const w = reg.water.get(o);
          const done = settled[o];
          if (
            w &&
            done &&
            compareHlc(s.hlc, w) <= 0 &&
            compareHlc(s.hlc, done) <= 0
          ) {
            keepGone(key, s, sm?.get(o));
            reg.siblings.delete(o);
            sm?.delete(o);
          }
        }
        for (const [o, h] of [...reg.water]) {
          const done = settled[o];
          if (done && compareHlc(h, done) <= 0) reg.water.delete(o);
        }
        if (reg.siblings.size + reg.water.size === 0 && !reg.base) {
          registers.delete(key);
          seqs.delete(key);
          // the emission floor is this replica's epoch baseline: it outlives the register (C4)
        }
      };
      if (!paths) {
        for (const [key, reg] of [...registers]) collect(key, reg);
        return;
      }
      for (const path of paths) {
        const key = keyOf(path);
        const reg = registers.get(key);
        if (reg) collect(key, reg);
      }
    },
    reset: () => {
      if (changes) {
        const before = { registers, seqs, placed, applied };
        changes.push(() => {
          ({ registers, seqs, placed, applied } = before);
        });
        applied = new Map(applied);
        isSwapped = true;
        replaced = { registers, seqs, placed };
      }
      registers = new Map();
      seqs = new Map();
      placed = new Map();
    },
    reversible: (write) => {
      const made: (() => void)[] = [];
      const undo = (): void => {
        for (let i = made.length - 1; i >= 0; i--) made[i]();
        made.length = 0;
      };
      changes = made;
      try {
        const value = write();
        for (const [key, reg] of replaced?.registers ?? [])
          for (const [o, s] of reg.siblings)
            if (isOlder(registers.get(key)?.siblings.get(o)?.hlc, s.hlc))
              keepGone(key, s, replaced?.seqs.get(key)?.get(o));
        return { value, undo };
      } catch (e) {
        undo();
        throw e;
      } finally {
        changes = undefined;
        isSwapped = false;
        replaced = undefined;
      }
    },
    metAt: metUnder,
    arrayAt,
    commitAt: (path, start, value, shown, settled, bump, cuts, lost) => {
      const policy = arrayPolicyAt(path);
      const now = arrayAt(path, settled);
      if (!policy || !now) return undefined;
      const isOther = isOtherGeneration(start, cuts);
      if (lost && !isOther) {
        const key = keyOf(path);
        const rows: LostRows = new Map([
          ...start.lost,
          ...(lost.get(key) ?? []),
        ]);
        addLostRows(rows, start.view, now.view.value, policy, true);
        lost.set(key, rows);
      }
      const met = isOther ? now.epoch : start.epoch;
      const epoch = epochFor(path, [], bump, met);
      const own = ownDot(self, epoch);
      if (now.epoch > epoch) {
        const marks = stampArray(start.view, value, own, policy);
        return { view: { value, marks }, epoch, isBeside: true };
      }
      const view = commitOver(start, value, now, shown, own, policy, isOther);
      return view && { view, epoch };
    },
    resolve: (ops, o, from) => {
      const { bump = false, frontier, since, seenAt, arrays: planned } = o;
      const all: OpConditions = { bump, epoch: 0, frontier, since };
      let arrays: Map<string, ArrayCommit> | undefined;
      const out = ops.flatMap((op): StoreOp[] => {
        const key = keyOf(op.path);
        if (planned?.has(key)) return [op];
        // what was hidden as the frontier was captured had been taken all the same
        const under = seenAt?.(op.path);
        const limits = under ? { ...o, taken: undefined } : o;
        const write = resolved(op, under ?? all, from, limits);
        if (write === 'as it is') return [op];
        if (!write) return [];
        (arrays ??= new Map(planned)).set(key, write);
        if (op.kind !== 'set') return [op];
        const { view, prev = op.prev } = write;
        const isPrev = Object.hasOwn(op, 'prev');
        return [{ ...op, next: view.value, ...(isPrev && { prev }) }];
      });
      return { ops: out, arrays: arrays ?? planned };
    },
    keepLost: (lost, paths, root, write) => {
      const had = new Map<string, readonly [readonly Key[], ArrayView]>();
      for (const path of paths.flatMap((p) => arraysAround(root, p))) {
        const key = keyOf(path);
        const now = had.has(key)
          ? undefined
          : arrayAt(path, lookupAt(root, path).value);
        if (now) had.set(key, [path, now.view]);
      }
      const out = write();
      for (const [key, [path, was]] of had) {
        const policy = arrayPolicyAt(path);
        const now = arrayAt(path, was.value);
        if (!policy || !now) continue;
        const rows: LostRows = lost.get(key) ?? new Map();
        addLostRows(rows, was, now.view.value, policy);
        if (rows.size) lost.set(key, rows);
      }
      return out;
    },
    isKnown: (path, { origin, hlc }) => {
      const reg = registers.get(keyOf(path));
      const held = reg?.siblings.get(origin)?.hlc;
      const over = reg?.water.get(origin);
      return [held, over].some((at) => !!at && compareHlc(at, hlc) >= 0);
    },
    epochAt: (path, own, seq) => {
      const reg = registers.get(keyOf(path));
      if (!reg) return 0;
      const seen = liveObserved(reg, { seq }, { origin: own, seq: -1 });
      return seen.reduce((e, s) => Math.max(e, s.epoch), 0);
    },
    forget: (origins) => {
      for (const o of origins) {
        const map = applied;
        const hlc = map.get(o);
        if (!hlc) continue;
        changes?.push(() => map.set(o, hlc));
        map.delete(o);
      }
    },
  };
}

/** The value at `path` with presence: a key holding `undefined` is found, an absent one is not. */
function lookupAt(
  root: unknown,
  path: readonly Key[],
): { found: boolean; value: unknown } {
  let cur: unknown = root;
  for (const seg of path) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, seg))
      return { found: false, value: undefined };
    cur = (cur as Record<Key, unknown>)[seg];
  }
  return { found: true, value: cur };
}

export type RebaseResult<T = unknown> = {
  root: T;
  /** Pending batches re-based onto the remote state, `prev`s refreshed. */
  pending: StoreOp[][];
};

/**
 * The shared rebase routine: invert pending, apply remote, re-apply
 * pending through the merge policies. Pure — branching's `rebase()` and the sequenced relay
 * client both call this.
 */
export function rebaseOps<T>(
  root: T,
  pending: readonly (readonly StoreOp[])[],
  remote: readonly StoreOp[],
  policies?: readonly MergePolicyEntry[],
): RebaseResult<T> {
  const compiled = compilePolicies(policies ?? []);

  let base: unknown = root;
  for (let i = pending.length - 1; i >= 0; i--) {
    base = applyOps(base, invertBatch(pending[i]));
  }
  base = applyOps(base, remote);

  const rebased: StoreOp[][] = [];
  for (const batch of pending) {
    const next: StoreOp[] = [];
    for (const op of batch) {
      if (op.kind === 'clear') {
        next.push(op); // a register intent, not a value change: passes through untouched
        continue;
      }
      const here = lookupAt(base, op.path);
      const cur = here.value;
      if (op.kind === 'delete') {
        next.push({ kind: 'delete', path: op.path, prev: cur });
      } else if (!here.found) {
        // absent now: an add (no `prev`); a key holding `undefined` is present and merges below
        next.push({ kind: 'set', path: op.path, next: op.next });
      } else if (Object.hasOwn(op, 'prev') && !structEq(op.prev, cur)) {
        const merge = policyFor(compiled, op.path) ?? positional;
        const resolved = merge(op.prev, op.next, cur, { path: op.path });
        next.push({ kind: 'set', path: op.path, next: resolved, prev: cur });
      } else {
        next.push({ kind: 'set', path: op.path, next: op.next, prev: cur });
      }
    }
    base = applyOps(base, next);
    rebased.push(next);
  }

  return { root: base as T, pending: rebased };
}

const UNIT: DiffOpsOptions = { arrays: 'unit' };

/**
 * A per-path-policy `ForkStrategy` for `forkStore`: a three-way reconcile built from the
 * shared rebase (invert mine → apply theirs' delta → re-apply mine through the policies).
 * Paths only one side touched resolve like `merge3`; paths BOTH touched go through the
 * matching {@link MergePolicyEntry} (`lww` — fork wins, matching `'fine'`; or `mergeThree` /
 * `preserve` / custom). Arrays diff as units, so an array policy sees whole arrays; an array
 * path with NO matching policy merges by {@link positional}, an explicit `lww` keeps the fork's
 * array whole. Same copy-on-write contract as `'fine'`.
 */
export function policyStrategy<T>(
  policies: readonly MergePolicyEntry[],
): (ancestor: T, mine: T, theirs: T) => T {
  return (ancestor, mine, theirs) =>
    rebaseOps(
      mine,
      [diffOps(ancestor, mine, UNIT)],
      diffOps(ancestor, theirs, UNIT),
      policies,
    ).root;
}

export type OpSyncOptions = {
  /** Opaque principal pseudonym — provided by the app, never minted here. */
  readonly writer: string;
  readonly origin?: string;
  /** The room generation to stamp emissions with, when already known (a restored session). */
  readonly instance?: string;
  readonly policyVersion?: number;
  readonly policies?: readonly MergePolicyEntry[];
  /**
   * Per-path custom register folds; take precedence over the `policies` mapping.
   *
   * A fold, a merge function, the clock, the emission floor, a function given as `emit.added`, the
   * document's comparator, whatever watches the document or `behind`, and a getter on a record the
   * replica copies are all called for an answer while the replica works. Such code may read the
   * replica (`watermark()`, `behind()`, `liveAt()`). A call from it that writes (`receive`,
   * `hydrate`, `emitOps`, `override`, `commitScope`, `restore`, `seed`, `settle`, `adopt`,
   * `destroy`) or `snapshot()` throws, and a `flush()` from it does nothing. When it throws, the
   * `receive` or `hydrate` under way has not happened, an own write being taken up stays pending
   * and is tried again by the next `flush()`, and an `emitOps` or a `seed` has not happened; a
   * `restore` it stops ends the replica. A write that an `override` or a `commitScope` ends with is
   * taken back instead: see {@link OpSync.override}. It should not write the document either: see
   * {@link OpSync.receive}.
   */
  readonly folds?: readonly FoldPolicyEntry[];
  /** The clock that stamps own writes and observes incoming stamps. Called for an answer only (see `folds`). */
  readonly clock?: HlcClock;
  readonly injector?: Injector;
  readonly driver?: OpLogDriver;
  /**
   * Emission diff options for local writes, forwarded to the underlying `opLog` (see
   * `DiffOpsOptions`). `arrays` defaults to `'unit'` here (an `opLog` alone defaults to `'index'`).
   */
  readonly emit?: DiffOpsOptions;
  /**
   * Writes of an origin are missing: `expected` is the first of them, `got` the version that came.
   * The hook to ask a peer for its state. The first write of an origin counts from version 1, so
   * one that comes in at a higher number is told too. The envelope is taken after the hook returns,
   * unless the hook took it or loaded a checkpoint that covers it; a checkpoint that lacks still
   * more is told once more. `override` and `commitScope` throw when they are called from it.
   */
  readonly onGap?: (origin: string, expected: number, got: number) => void;
  /**
   * A received envelope rejected as malformed by {@link validateEnvelope}, or one of another
   * protocol that `restore` dropped, with the reason. The replica may be called from it.
   */
  readonly onReject?: (env: OpEnvelope, reason: string) => void;
  /**
   * With `transactionHold()`, what a transaction writes on the store is kept back until it ends, and
   * no peer sees a write that is aborted: see {@link transactionHold} for what it costs.
   *
   * Without it a transaction's write is sent as it is made, like any other, and an abort sends the
   * undo. Dev mode says so once for a store, the first time a transaction writes it; `false` is the
   * same with no warning. Give every sync of a store the same.
   */
  readonly hold?: TransactionHold | false;
  /**
   * The emission floor at a path, for a writer that keeps its floors itself (in a journal).
   * Called at every stamp, once for each path stamped, and never cached: a write's epoch at a path
   * is the highest of this number and the epochs of the live siblings it observed there, plus one
   * for a bump. Given, the instance keeps no floors of its own: {@link OpSync.floors} is empty, and
   * `restore` ignores its floors argument. It must return a finite number that is not negative
   * (an epoch is a whole number, so a fraction is rounded up), and must not throw: any other value throws a `TypeError`
   * from the call that takes the write up. That write stays in the store, pending: the next
   * `flush()` stamps it again, and until that works every call that takes it up first throws too.
   * Only a write that an `override` or a `commitScope` ends with is taken back instead.
   */
  readonly emissionFloor?: (path: readonly Key[]) => number;
};

/**
 * A peer-state checkpoint: the current root as the materialization base, the per-path register
 * state (siblings + watermarks), and the per-origin version watermark. Register state rides
 * along because a value alone is not enough to join a room: a peer hydrated from a bare value
 * cannot tell a late straggler from a live concurrent write, so an already-superseded op would
 * resurrect on it while every established peer keeps ignoring it.
 *
 * A checkpoint never carries emission epoch floors: they are the replica's own emission state,
 * and `hydrate` takes a checkpoint from any peer. To persist a replica locally, save
 * {@link OpSync.floors} beside its outbox and hand them back with
 * `restore(envs, highWater, floors)` on boot.
 */
export type OpSyncCheckpoint<T = unknown> = {
  /**
   * The {@link OP_PROTO_VERSION} of the writer. `hydrate` re-materializes every checkpoint under
   * its own fold, so a protocol 3 (or unversioned, i.e. written before this field existed) or a
   * current checkpoint loads; any other version throws (older registers lack cites + epoch,
   * newer ones may mean something this version cannot fold).
   */
  readonly proto?: number;
  readonly root: T;
  readonly registers: readonly RegisterCheckpoint[];
  readonly wm: Readonly<Record<string, number>>;
};

/**
 * A {@link Fork} of a synced store. Everything a plain fork does, plus `rebase()`. Committing it
 * cites only the dots the fork observed when it was created (or last committed, discarded or
 * rebased), so an edit that landed on the base mid-flight stays a concurrent sibling and the
 * configured fold decides between them; an approval click never silently discards a concurrent
 * write. Where an {@link OpSync.override} landed mid-flight, what the fork wrote at that very path
 * loses, and takes nothing away beneath it.
 *
 * After a commit that was taken the fork is as a new one over the base, also when the commit lost
 * the fold: it shows the base, and the next commit does not send the lost value again. A commit is
 * taken when the call returns, and also when it throws after the write was stamped (a subscriber
 * threw as it was told). When it throws before that, the fork keeps every edit and committing again
 * sends them. When the base takes only a part of the write, or none, the commit sets the base back
 * and throws, and nothing of it is sent; what the store will not give back, as a key a store of
 * `extendStore` took on, is sent, and the edits stay.
 *
 * `discard()` observes the base first. When a write of the base is waiting and cannot be stamped,
 * it throws, and the fork is as it was.
 */
export type SyncedFork<T> = Fork<T> & {
  /**
   * Re-observe the base: a following `commit()` cites the dots visible NOW, so the fork's edits
   * supersede everything currently on the base (the reviewed-and-apply step).
   *
   * What the fork shows stays as it is, and from then on it holds only what differs from the base.
   * An edit the base already shows ends, so the fork follows the base there again, and so does one
   * that is not shown because its record is gone. A record the fork wrote whole is held by the
   * keys that differ: when the base then removes that record, they go with it. With `'coarse'` or a
   * function of your own as the strategy only what the next commit claims to have seen moves.
   *
   * A transaction that wrote the fork and aborts later still takes its own edits back. When it
   * throws, the fork is as it was.
   */
  rebase(): void;
};

export type OpSync<T = unknown> = {
  readonly origin: string;
  /**
   * Locally-emitted envelopes, ready for a transport. The second argument
   * ({@link EmitContext}) carries the store root the envelope's ops produced, captured when it
   * was minted (before any reconcile to the fold result, and kept for an envelope whose delivery
   * was deferred); it is never part of the envelope.
   *
   * Envelopes are told oldest first, each to every subscriber before the next. Nobody is told
   * while a `receive`, a `hydrate`, an `emitOps` or a `seed` is under way: an own write they took
   * up is told when the call ends, or on the next tick without a driver. Inside an `override` or a
   * `commitScope` a call that tells also tells what subscribers wrote meanwhile, and what they
   * write there goes out as plain writes, without the bump or the frontier. A subscriber may call
   * the replica back, `receive` and `hydrate` included, but not `restore` while such a scope is open. When a subscriber throws, the others still
   * hear that envelope, the call that began telling it throws the first such error, and the
   * envelopes behind it are told by a later call. After a call that threw because a write could not
   * be taken up, nobody is told by that call.
   */
  subscribe(cb: (env: OpEnvelope, ctx?: EmitContext) => void): () => void;
  /**
   * Converging apply of a remote envelope (echo-free; own-origin envelopes are ignored).
   *
   * It happens wholly or not at all. When code the replica calls for an answer throws (a fold, the
   * clock, the document's comparator, a watcher), the error reaches the caller and the replica is
   * as if the envelope had not arrived: registers, document and `watermark()` are unchanged, so
   * delivering it again takes it. One exception: when the document already holds the new value as
   * a watcher or the comparator throws, the envelope is held and the error still reaches the
   * caller. When the document cannot be read right after it was set, the envelope was not taken. The
   * document may then need a later call to show what it did before: see {@link OpSync.settled}.
   * The clock is not put back.
   *
   * A local write that is pending when the call starts is stamped first, so it never cites what
   * the envelope brings. Code that keeps writing the document as those writes are stamped ends the
   * call with an error after a hundred of them.
   *
   * A fold, a merge function or a getter that writes the document while the envelope is being
   * taken ends the call with an error (`code that is only asked wrote the document`): the envelope
   * has not happened, and that write goes out as a write of its own. Code that writes on every
   * call keeps its envelope out for good. Inside an `override` or a `commitScope` that write is put
   * back instead, also one made by the clock or a watcher: see {@link OpSync.override}.
   */
  receive(env: OpEnvelope): void;
  /**
   * Synchronously emit any pending local delta now: tells what waited, takes the pending write
   * up, and tells it. Does nothing when called by code the replica calls for an answer. Inside an
   * `override` or a `commitScope` it takes the pending write up as a write of that scope first.
   */
  flush(): void;
  /**
   * `true` while a local write has not been told to every subscriber yet: the source holds a write
   * the engine has not taken up, or an envelope waits to be told (it reads `true` to a subscriber
   * that is being told of it). `flush()` settles both. What a call that raised left shown is no such
   * write, and is not sent: {@link OpSync.settled} tells of it. It reads `false` once the replica
   * has ended, by `destroy()` or by a `restore` that failed.
   */
  readonly behind: Signal<boolean>;
  /**
   * With a {@link OpSyncOptions.hold hold}: whether a write is kept back until an open transaction
   * ends, one the transaction made, or one made in what only the transaction has put there. What is
   * kept back is shown here and sent to nobody. Once the transaction has ended well `behind` is `true`
   * until it is sent. Without a hold nothing is kept back, and it is always `false`.
   */
  readonly holding: Signal<boolean>;
  /**
   * `false` while a call that raised has not taken back all it wrote, or while it is not known what
   * the document shows, as it could not be read since. Nothing of that is sent. Every call first
   * tries again to set the document right, and a peer's writes are taken meanwhile. While that does
   * not work, `override`, `commitScope` and `emitOps` throw before they write. A checkpoint leaves
   * out what is still to be taken back; a `seed()` takes the document as it stands. A write of a
   * subscriber that waited as a scope stopped is none of it: the next `flush()` sends it, also while
   * `behind` is `false`.
   *
   * It speaks of this replica. Another one on the same document cannot tell what is left shown from
   * a write of the app, and sends it.
   *
   * What the app writes while the document cannot be read may be taken back with the rest, unsent,
   * and so may what a subscriber wrote in a scope that stopped while nothing could be read. An app
   * that must not lose an edit keeps it until this is `true`: call `flush()`, then read this, then
   * write. It reads `true` once the replica has ended. Where only the store is at hand,
   * {@link isSettled} reads it from there.
   */
  readonly settled: Signal<boolean>;
  /**
   * Emit raw ops as ONE envelope, stamped like any local write: cites and epochs from the current
   * registers (`bump`: as an authority override), expansion clears included. For re-writing a
   * recorded intent as a new write. The store then shows what the registers hold after the write,
   * as a peer receiving the envelope does. An op the registers do not let through leaves the store
   * as it was: a child under a parent that was deleted or is no longer a record, anywhere; inside a
   * {@link commitScope} with a stale frontier, also a write that loses to a concurrent one it did
   * not observe (a lower value under a custom max-style fold, a bumped write). Outside a scope the
   * write cites what the registers hold, so it supersedes them and lands. A write that changes no
   * fold result keeps the very root object. When the
   * store agreed with its registers before the write (a seeded or hydrated store), it agrees after;
   * a value no register knows (an unseeded base) stays. The {@link EmitContext} root is the raw
   * result, the ops applied to the store as it was. The batch must be well-formed (see
   * {@link validateOps}): an ill-formed one throws and changes nothing.
   *
   * Pending local writes are taken up first, each as a write of its own; when one cannot be, the
   * call throws and emits nothing. Subscribers hear those writes and this one after the call has
   * done its work, or on the next tick when, without a driver, older writes wait for it. It also
   * throws, and this write is not taken, when its version, or with `bump` the epoch it would take,
   * is not a safe integer, when the document's `equal` calls a changed value equal to the one shown,
   * and while {@link OpSync.settled} stays `false`.
   *
   * With a {@link OpSyncOptions.hold hold} it is not kept back by an open transaction, also when it is
   * called inside one: it goes out at once, an abort takes nothing of it back, and what a transaction
   * holds at these paths stays shown over it. A peer's write hidden by that is not cited.
   */
  emitOps(ops: readonly StoreOp[], opt?: { readonly bump?: boolean }): void;
  /**
   * Run `fn` and emit the writes it makes as authority-bumped ops: each written path gets
   * epoch `max(observed at that path) + 1`, and a bumped subtree replace bumps every path it
   * clears, so concurrent edits under it lose the fold instead of surviving. Scoped and
   * synchronous: writes before/after emit normally. WHO may bump is admission policy at the
   * transport/relay, not merge semantics; the register accepts any well-formed epoch.
   *
   * What was written before is taken up and told first; when that throws, `fn` does not run. The
   * writes `fn` made last are taken up as it returns and told after. When `fn` throws, they are
   * still taken up with the bump and the error propagates; they are told by the next run of the
   * driver or the next `flush()`.
   *
   * A call that raises takes back what it wrote. So when the last writes of `fn` cannot be taken up
   * (the clock throws, or the version or an epoch they would take is not a safe integer), the
   * document shows what it showed before them, and the call throws.
   *
   * Inside `fn`, subscribers are told by each call that tells, and what they write goes out without
   * the bump. When such a write cannot be taken up, or code that is only asked writes the document
   * while a write of `fn` is taken up, the scope stops: every later call in `fn` that writes
   * throws, what `fn` writes after that is taken back, and `override` throws the error that stopped
   * it, whatever `fn` does. The write of the subscriber is kept, and goes out without the bump. Code
   * that is only asked may never write the document in here: its write is put back, and the call it
   * ran in throws. One failed read of the document does not stop the scope by itself.
   *
   * What cannot be taken back at once stays shown: the document's `equal` calls the two values
   * equal, code that is only asked writes it again, or the document cannot be read. It is not sent,
   * and every later call tries again. Until that works {@link OpSync.settled} is `false`, and
   * `override`, `commitScope` and `emitOps` throw before they write. A scope around this one, and
   * one that was telling the subscriber that opened it, stops as well.
   *
   * An array that goes out whole takes along what it still shows: with `emit.arrays: 'unit'` that is
   * every write of it, with `'index'` one that changes its length. Where arrays go out by index, an
   * item past the end that peers have is not shown by them.
   */
  override(fn: () => void): void;
  /**
   * Capture the current observation frontier: the set of writes this peer has seen right now, as a
   * cheap marker. Pair with {@link commitScope} to emit later against what was observed then (the
   * fork-commit seam); {@link syncedFork} wires both together.
   */
  captureFrontier(): DotFrontier;
  /**
   * Run `fn` and stamp the writes it makes against `frontier` rather than the current register
   * state, so they cite only the siblings observed as of that frontier. A write against a stale
   * frontier lands as a concurrent sibling (the fold decides) instead of superseding writes it
   * never saw. Scoped and synchronous, like {@link override}. When `commitScope` returns, the store
   * shows the fold result, as every peer does; reads inside `fn` see the raw writes until the scope
   * flushes (`flush()`, `captureFrontier()` or an `emitOps` inside `fn` reconcile mid-scope).
   * Several emissions inside one scope are ordered among themselves, a later one observes what the
   * earlier ones wrote; the scope as a whole stays concurrent with what its frontier does not cover.
   * A write at the path of an override the frontier does not cover loses and takes nothing away.
   * It opens, stops and ends as {@link OpSync.override} does: when `fn` throws, the writes it made
   * are still emitted against the frontier, later, and the error propagates; when it raises over
   * writes that cannot be taken up, it takes them back, at once or by a later call.
   */
  commitScope(frontier: DotFrontier, fn: () => void): void;
  /**
   * Read the live registers at and under a path (see {@link ConvergingApply.liveUnder}). A pure
   * read of what this peer has applied: pending local writes are not in it until they flush.
   */
  liveUnder(path: readonly Key[]): readonly LiveRegister[];
  /** The live siblings at one path (see {@link ConvergingApply.liveAt}); a pure read like `liveUnder`. */
  liveAt(path: readonly Key[]): readonly SyncSibling[];
  /**
   * What this replica has observed, per origin (see {@link AppliedFrontier}). A pure read: pending
   * local writes are not in it until they flush. The comparable form for "did the writer of this
   * sibling's register see that write" questions, which relay order can never answer.
   */
  appliedFrontier(): AppliedFrontier;
  /**
   * Per-origin latest versions, the handshake watermark. The number of another origin falls when
   * `hydrate` loads a checkpoint that lacks writes this replica held; its own never does.
   */
  watermark(): Record<string, number>;
  /**
   * The latest version of one origin, or 0 when none is known: {@link OpSync.watermark} at that
   * origin, without building the whole record. For code that asks at every write. A pure read.
   */
  versionOf(origin: string): number;
  /**
   * The full checkpoint (root + register state + watermark), for answering a peer's hello. It
   * leaves out this replica's emission floors (see {@link OpSyncCheckpoint}). Pending local
   * writes are flushed first; a write a subscriber makes while that flush tells it is not in the
   * checkpoint and stays pending, except inside an `override` or a `commitScope`, where it is taken
   * up too. Throws when called by code the replica calls for an answer.
   */
  snapshot(): OpSyncCheckpoint<T>;
  /**
   * Start a new lineage from the CURRENT root: the fresh-room seed of the relay contract. Pending
   * local writes are taken up first (they emit as ordinary writes); then every register and the
   * recent own envelopes `hydrate` would replay are dropped, and so are this replica's own emission
   * floors. It then emits ONE envelope marked `seed: true`: a single root `set` of the store as it
   * stands, citing nothing, with no clears, at epoch 0 even inside {@link override} or a
   * {@link commitScope}, under the next version and stamp. The seed is registered as a local write,
   * so the next write cites it. The ingest sequence keeps counting, so a frontier captured before
   * the seed observes none of what follows it. When it throws before the seed is registered (a
   * pending write cannot be taken up, the clock or a fold throws, no version is left), nothing was
   * dropped and no seed is sent. Subscribers hear all of it after the call has done its work.
   */
  seed(): void;
  /**
   * Replace local state with a peer's checkpoint, atomically (one notification wave): adopt
   * its root, load its register state, and fold its watermark. Local envelopes the checkpoint
   * doesn't cover (per its watermark) are re-applied on top, so writes made before hydration
   * are never silently lost; the next emitted version continues past the folded watermark and
   * past every re-applied envelope's version. A write of another origin the checkpoint lacks goes
   * with the state that held it, and {@link OpSync.watermark} and {@link OpSync.appliedFrontier}
   * stop claiming it: a second delivery is taken, and the next write of that origin tells `onGap`.
   * A checkpoint that lacks a write below its own number is taken at that number. An entry of `wm`
   * that is not a safe integer of 0 or more is left out. Pass `pending` (a durable outbox) to rebase
   * from it instead of the bounded in-memory recent ring, so an offline burst larger than that ring is not
   * dropped from the rebase. One of another protocol makes the call throw with nothing taken, unless
   * the checkpoint covers it. The clock observes every loaded stamp, the re-applied envelopes
   * included, so the next local write is stamped after all of them.
   *
   * Like {@link OpSync.receive}, it happens wholly or not at all: when code the replica calls for
   * an answer throws, or writes the document while the checkpoint is being loaded, the replica is
   * as it was and loading the checkpoint again works. Own envelopes that wait to be told are
   * re-applied with the rest, in version order.
   */
  hydrate(state: OpSyncCheckpoint<T>, pending?: readonly OpEnvelope[]): void;
  /**
   * Continue a writer on boot from what it persisted, WITHOUT minting new versions: each envelope of
   * its unacknowledged tail is registered as a local write and the store shows what the registers
   * then hold (echo-free, as a receiver of the envelope would show it). Nothing is handed to
   * subscribers: the caller already holds the tail it persisted and resends it VERBATIM itself.
   * Envelopes are accepted regardless of origin; their versions track per recorded origin, and each
   * one is kept for a later `hydrate` to replay. An envelope of another protocol is dropped and
   * reported to `onReject` as the last thing the call does, once the tail is in: a call that throws
   * before that reports nothing. The reports end at the first hook that throws, which the call
   * throws, and when the replica has ended; so one that did not come says nothing about whether the
   * tail is in. The replica keeps the `path` arrays of the ops it is handed: do not change them
   * afterwards. `highWater` is the emit high-water (>= every `env.version`,
   * including any acked then dropped from the tail): of the tail's origin when envelopes are kept,
   * of this instance's own origin when none is given or none is kept, so the next write is minted
   * above it either way. `floors` are raised as persisted (ignored when the instance was given an
   * `emissionFloor`). `clock` is the persisted clock high-water: the clock observes it and every
   * restored stamp, so the next write is stamped after all of them. Call once, first, on a FRESH
   * instance, before any `receive`/`hydrate`: a restored envelope keeps the cites it was written
   * with, so against registers that have moved on the fold decides what shows, and it may show
   * nothing.
   *
   * The tail is taken as one step. A local write that is pending stays on top and goes out later,
   * above the tail. When the tail cannot be read (a getter on it throws) or the step fails (the
   * clock, a fold or the document's `equal` throws, or the document does not take the values),
   * nothing of the tail was taken and the replica ends, as by `destroy()`: what waits to be told is
   * told, and the call throws. A pending edit the restored document has no place for, as an item
   * past the end of an array that is shorter now, is not shown: it goes out as a write of its own,
   * and shows once its place exists. When it cannot be stamped, the call throws and names it; the
   * tail is in then. A tail whose versions leave no safe integer for one more write is
   * refused: the call throws, nothing of it was taken, and the replica lives. So is a call made
   * while an `override` or a `commitScope` is open, also by a subscriber that is told in it.
   */
  restore(
    envs: readonly OpEnvelope[],
    highWater?: number,
    floors?: readonly {
      readonly path: readonly Key[];
      readonly epoch: number;
    }[],
    clock?: Hlc,
  ): void;
  /**
   * Effect-preserving garbage collection on a settled vector (per origin, a stamp at or below
   * which nothing new from it can arrive): superseded siblings and citation watermarks at or below
   * it go; live tombstones and epoch floors never do. Never changes the current value, and never
   * changes how any later envelope folds. With `paths`, only the registers at those paths are
   * visited, so a replica can collect where each write landed.
   */
  settle(
    settled: Readonly<Record<string, Hlc>>,
    paths?: readonly (readonly Key[])[],
  ): void;
  /**
   * Adopt the room generation for every emission from now on (learned from a welcome). A change
   * from a known generation to another drops the emission floors: baselines belong to a
   * generation. An instance given an `emissionFloor` keeps none, so there is nothing to drop.
   */
  adopt(instance: string): void;
  /**
   * This replica's emission epoch floors (persist them with the outbox). Empty when the instance
   * was given an `emissionFloor`.
   */
  floors(): readonly {
    readonly path: readonly Key[];
    readonly epoch: number;
  }[];
  /** The stamp of the last envelope this replica minted, for persisting the clock high-water. */
  lastStamp(): Hlc | undefined;
  /**
   * Ends the replica and tells every envelope that waits, then throws the first error of a
   * subscriber in that telling. A local write that is pending is not taken up. Afterwards the reads
   * still answer, `override` and `commitScope` run their function and nothing else, and every other
   * call does nothing.
   */
  destroy(): void;
};

/**
 * The epochs a checkpoint shows of one origin's writes: for every register holding a sibling of
 * `origin`, its path and that sibling's epoch. Epoch 0 is left out. A pure read of the given
 * registers, for a writer that records what a snapshot holds of its own before it replays its
 * pending writes over it.
 */
export function ownEpochs(
  registers: readonly RegisterCheckpoint[],
  origin: string,
): { readonly path: readonly Key[]; readonly epoch: number }[] {
  const out: { readonly path: readonly Key[]; readonly epoch: number }[] = [];
  for (const r of registers) {
    let epoch = 0;
    for (const s of r.siblings)
      if (s.origin === origin && s.epoch > epoch) epoch = s.epoch;
    if (epoch > 0) out.push({ path: r.path, epoch });
  }
  return out;
}

function generateOrigin(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  if (c?.getRandomValues)
    return Array.from(c.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
  // the time prefix keeps it non-empty: `Math.random()` may return 0, whose digits are ''
  return Date.now().toString(36) + Math.random().toString(36).substring(2);
}

/**
 * A handed envelope with its head as plain values, each read once: a getter may raise, call the
 * replica or answer something else the next time. The ops stay the caller's, so a value in them
 * keeps its identity. Total, as {@link validateEnvelope} is, which judges what comes out: a value it
 * refuses is handed on as it is, or as another one it refuses.
 */
const headOf = (
  env: OpEnvelope,
  proto: OpEnvelope['proto'],
  origin: string,
): OpEnvelope => {
  const { instance, writer, version, hlc, policyVersion, ops, seed } = env;
  // not in the type, and judged with the rest
  const { schemaVersion } = env as { readonly schemaVersion?: unknown };
  return {
    proto,
    instance,
    origin,
    writer,
    version,
    // a plain copy of a callable stamp would pass
    hlc:
      typeof hlc === 'object' && hlc !== null
        ? { p: hlc.p, l: hlc.l }
        : (null as unknown as Hlc),
    policyVersion,
    ops,
    ...(seed === undefined ? {} : { seed }),
    ...(schemaVersion === undefined ? {} : { schemaVersion }),
  };
};

type Raised = { readonly error: unknown };

const raiseOf = (run: () => void): Raised | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    return { error };
  }
};

/** What an own write is stamped under: a bump, and the frontier a commit was made against. */
type Conditions = {
  readonly bump: boolean;
  readonly frontier?: DotFrontier;
  /** The ingest seq as a commit began: own writes registered after it are observed by it. */
  readonly since?: { readonly origin: string; readonly seq: number };
  /** Of the commit of a fork: what it writes at the paths of arrays, by the path's key. */
  readonly arrays?: ReadonlyMap<string, ArrayCommit>;
};
const PLAIN: Conditions = { bump: false };

/** Whether `value` answers by a getter where it is not the very object `known` holds there. */
const hasAccessor = (value: unknown, known: unknown): boolean => {
  if (Object.is(value, known)) return false;
  if (!isRecord(value) && !isPlainArray(value)) return false;
  return Object.keys(value).some((key) => {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (d?.get) return true;
    const there =
      known && typeof known === 'object'
        ? Object.getOwnPropertyDescriptor(known, key)?.value
        : undefined;
    return hasAccessor(d?.value, there);
  });
};

const NOWHERE: unique symbol = Symbol('nowhere');

/** The baseline over which only what differs from every one of `bases` is a change of `shown`. */
const surest = (
  bases: readonly unknown[],
  shown: unknown,
  index: boolean,
): unknown => {
  if (bases.some((b) => b !== NOWHERE && structEq(b, shown))) return shown;
  if (isRecord(shown) && bases.some(isRecord)) {
    const out: Record<string, unknown> = {};
    const keys = new Set(
      [shown, ...bases.filter(isRecord)].flatMap((r) => Object.keys(r)),
    );
    for (const key of keys) {
      const at = bases.map((b) =>
        isRecord(b) && Object.hasOwn(b, key) ? b[key] : NOWHERE,
      );
      if (!Object.hasOwn(shown, key)) {
        if (!at.includes(NOWHERE)) out[key] = at[0];
        continue;
      }
      const base = surest(at, shown[key], index);
      if (base !== NOWHERE) out[key] = base;
    }
    return out;
  }
  if (index && isPlainArray(shown)) {
    const alike = bases.filter(
      (b) => isPlainArray(b) && b.length === shown.length,
    ) as unknown[][];
    if (alike.length)
      return shown.map((v, i) =>
        surest(
          alike.map((b) => b[i]),
          v,
          index,
        ),
      );
  }
  return bases[0];
};

/** Whether a place where `now` should show `root` still shows what it `was` before the set. */
const keepsLeft = (root: unknown, now: unknown, was: unknown): boolean => {
  if (Object.is(now, root)) return false;
  if (structEq(now, was)) return !structEq(now, root);
  const isBoth = (is: (value: unknown) => boolean): boolean =>
    is(now) && is(was);
  if (!isBoth(isRecord) && !isBoth(isPlainArray)) return false;
  const at = (from: unknown, key: string): unknown =>
    (isRecord(from) || isPlainArray(from)) && Object.hasOwn(from, key)
      ? (from as Record<string, unknown>)[key]
      : NOWHERE;
  const all = isRecord(root) ? [root, now, was] : [now, was];
  return [...new Set(all.flatMap((o) => Object.keys(o as object)))].some(
    (key) => keepsLeft(at(root, key), at(now, key), at(was, key)),
  );
};

/** A document, and the baseline it goes with. */
type Shown<T> = { readonly root: T; readonly base: T };

/** What is left shown once a set back did not hold: the baseline has it, the registers do not. */
type Left<T> = {
  /** The document with every write taken up, and without what is left. */
  readonly settled: T;
  /** Only while it could not be read since: what it may show. */
  readonly either?: readonly Shown<T>[];
  /** It was not read before the set back either, so it may show what no read has seen. */
  readonly isBlind?: boolean;
  /** What waited as a scope stopped, `root` over `base`: an own write, taken up before any other. */
  readonly waits?: Shown<T>;
  /** What the document showed after a try that a tick made: the next tick may be of its making. */
  readonly afterTick?: T;
};

/** An `override` or a `commitScope` whose body runs, and what stopped it, if anything did. */
type Scope<T> = {
  stop?: Stop<T>;
  /** What the document showed before asked code raised, while no read has worked since. */
  doubt?: T;
  /** The set back it ended with did not hold: it left something shown. */
  leftShown?: true;
};
type Stop<T> = {
  /** The document as the scope stopped. */
  readonly at: Shown<T>;
  /** Thrown by every call the stopped scope refuses. */
  readonly error: unknown;
  /** What the call that stopped it raised first: thrown by the scope. */
  readonly first: unknown;
};

/** Runs every one, also after a raise. The first raise, `raised` before any, is thrown at the end. */
const runEach = (
  raised: Raised | undefined,
  ...runs: readonly (() => void)[]
): void => {
  for (const run of runs) {
    try {
      run();
    } catch (error) {
      raised ??= { error };
    }
  }
  if (raised) throw raised.error;
};

/**
 * Wires a copy-on-write signal (a `store` root) to the op protocol: local writes emit
 * stamped envelopes (citing the sibling dots they observed), received envelopes fold in
 * through the converging register. The unsequenced-topology client core that
 * `tabSync(store)` and P2P transports build on.
 */
const RECENT_LOCAL_CAP = 64;
const TAKE_UP_LIMIT = 100;
/** How often the baseline follows a document that is written as it moves. */
const SET_BACK_LIMIT = 5;

export function opSync<T extends object>(
  source: WritableSignal<T>,
  opt: OpSyncOptions,
): OpSync<T> {
  const origin = opt.origin ?? generateOrigin();
  const clock = opt.clock ?? createHlcClock();
  const conv = createReversibleApply({
    policies: opt.policies,
    folds: opt.folds,
    origin,
    emissionFloor: opt.emissionFloor,
  });
  const subscribers = new Set<(env: OpEnvelope, ctx?: EmitContext) => void>();
  const versions = new Map<string, number>();
  const recentLocal: OpEnvelope[] = [];
  let instance = opt.instance;
  let lastStamp: Hlc | undefined;

  const resolvedInjector = opt.driver
    ? null
    : (opt.injector ?? inject(Injector));

  // a sync emits every changed array as ONE unit unless the caller chose otherwise: the register
  // folds whole arrays (see `positional`), and per-index ops would bypass it
  const emit: DiffOpsOptions = {
    ...opt.emit,
    arrays: opt.emit?.arrays ?? 'unit',
  };
  const calls: AskedCalls = { running: 0 };
  const ask = <R>(fn: () => R): R => whileAsked(calls, fn);
  const refuseIfAsked = (method: string): void => {
    if (!calls.running) return;
    throw new Error(
      `[@mmstack/primitives] ${method} was called by code that is only asked for an answer (a clock, a fold, an emission floor, or whatever runs while the document is read or set). Such code may not call the replica: let it return its answer, and make the call once the replica is done.`,
    );
  };

  const canDefer = !opt.driver;
  type Queued = {
    readonly env: OpEnvelope;
    readonly ctx: EmitContext;
    /** The subscribers as its telling began, and how many of them were called. */
    to?: readonly ((env: OpEnvelope, ctx?: EmitContext) => void)[];
    called: number;
    /** The first raise of a subscriber told of it, whichever call told that subscriber. */
    raised?: Raised;
  };
  // subscribers being called, one inside another
  let tellings = 0;
  const isUntold = (q: Queued): boolean => !q.to || q.called < q.to.length;
  // own envelopes whose telling has not ended, oldest first
  const queue = signal<readonly Queued[]>([]);
  const wakes = signal(0);
  // calls in progress that tell last: nobody is told of an own write meanwhile
  let taking = 0;
  // set by `destroy`, and by a `restore` that took nothing: every later call does nothing
  let hasEnded = false;
  // the same for `behind`: a signal may not be read by a watcher that is being notified
  const ended = signal(false);
  let takeOff = (): void => undefined;
  let conditions = PLAIN;
  // the scopes whose conditions are in force, outermost first: none while subscribers are told
  let scopes: readonly Scope<T>[] = [];
  // every scope with an open body, also while its conditions are set aside
  let openScopes = 0;
  // `onGap` runs inside the receive that found the gap, before the envelope is taken
  let gapsTold = 0;
  // goes up as the registers take a change: what raised after that stands
  let changesHeld = 0;
  // goes up as the document is started anew: what a fork met before that says nothing about it
  let cuts = 0;
  let left: Left<T> | undefined;
  // whether there is one, for the app: set only as that changes
  const hasLeft = signal(false);
  const setLeft = (next: Left<T> | undefined): void => {
    left = next;
    if (untracked(hasLeft) !== !!next)
      raiseOf(() => ask(() => hasLeft.set(!!next)));
  };
  /** The same with what waits kept. Nothing is left when the document shows `base` and nothing waits. */
  const leave = (next: Left<T>, base?: T): void => {
    const waits = 'waits' in next ? next.waits : left?.waits;
    setLeft(
      Object.is(next.settled, base) && !waits ? undefined : { ...next, waits },
    );
  };
  // where the last scope that stopped went back to, and `changesHeld` then: only within one call
  let stopped: { readonly at: Shown<T>; readonly held: number } | undefined;
  // whether a call left it and has not ended yet, which is when it is tried again
  let isFresh = false;
  // the calls under way, a call of a subscriber inside another one included
  let depth = 0;
  // the innermost telling with the conditions set aside, and the raise of a call made meanwhile
  // that left something shown
  type Telling = { leftShown?: Raised };
  let telling: Telling | undefined;

  let ready = false;
  const onRun = (): void => {
    if (canDefer) wakes();
    // track every commit; what waits is told also when that raises
    const raised = raiseOf(() => ask(source));
    runEach(raised, () => {
      if (ready) untracked(() => during(flushAll, true));
    });
  };
  // the last try to take what the hold wrote raised: only a call tries again, never a tick by itself
  let hasRefused = false;
  let takeAuthored = (): void => undefined;
  const hiddenAt = new WeakMap<DotFrontier, Hidden>();
  const takenAt = new WeakMap<DotFrontier, AppliedFrontier>();
  // what lists have lost since something is held: an edit that is held can put a row back
  const lostRows: LostByList = new Map();
  const startAnew = (): void => {
    cuts++;
    lostRows.clear();
  };
  const settledRoot = (): T => left?.settled ?? log.baseline();
  const keepingLost = <R>(
    paths: readonly (readonly Key[])[],
    write: () => R,
  ): R => {
    if (kept?.isHeld())
      return conv.keepLost(lostRows, paths, settledRoot(), write);
    lostRows.clear();
    return write();
  };
  const ingest = (
    env: OpEnvelope,
    o?: Parameters<ReversibleApply['ingest']>[1],
  ): StoreOp[] =>
    keepingLost(
      env.ops.map(({ path }) => path),
      () => conv.ingest(env, { ...o, root: settledRoot() }),
    );
  const seatOf = (): Seat => {
    const policies = compilePolicies(opt.policies ?? []);
    // written by the hold and not taken yet, each with what its authors had seen; oldest first
    const authored: { readonly root: T; readonly viewAt: ViewAt }[] = [];
    takeAuthored = () => {
      for (;;) {
        const next = authored.at(0);
        if (!next) return;
        const from = log.baseline();
        const ops = overOwed(ask(() => diffOps(from, next.root, emit)));
        hasRefused = true;
        const last = versions.get(origin);
        try {
          if (ops.length)
            emitLocal(ops, next.root, from, 'emission', next.viewAt);
          else log.moveBaseline(next.root);
        } catch (error) {
          // it has its number: made again it would be another write, over what this one gave way to
          if (versions.get(origin) !== last) {
            hasRefused = false;
            authored.shift();
          }
          throw error;
        }
        hasRefused = false;
        authored.shift();
      }
    };
    return {
      isClosed: () => calls.running > 0 || !!scopes.at(-1)?.stop,
      view: () => {
        const { frontier, bump } = conditions;
        const { seq } = frontier ?? conv.captureFrontier();
        return { seq, bump, epoch: 0 };
      },
      hidden: () =>
        conditions.frontier &&
        (hiddenAt.get(conditions.frontier) ?? kept?.nothingHidden()),
      // a fork had met an override that came in before its first edit there
      epochAt: (path, seq) =>
        Math.max(
          conv.epochAt(path, origin, seq),
          conditions.arrays?.get(keyOf(path))?.epoch ?? 0,
        ),
      identityAt: (path) => identityOf(policyFor(policies, path)),
      itemAt: (path) => {
        const item = arrayPolicyOf(policyFor(policies, path), path)?.item;
        return (
          item &&
          ((ancestor, mine, theirs) => {
            try {
              // of a conflict kept there, the side the author had seen is the one they wrote over
              const sides = isConflicted(theirs)
                ? theirs.siblings.filter((side) => !structEq(side, ancestor))
                : [theirs];
              return ask(() =>
                sides.reduce((row, side) => item(ancestor, row, side), mine),
              );
            } catch (error) {
              console.error(
                '[@mmstack/primitives] the `item` function given to `keyedArray` raised on a row as a transaction ended. That row is merged field by field.',
                error,
              );
              return mergeSlot(ancestor, mine, theirs);
            }
          })
        );
      },
      lastRow: (path, key) => lostRows.get(keyOf(path))?.get(key)?.[0].v,
      isUnmet: (path, row, inner) => {
        const { bump, frontier, since } = conditions;
        if (!frontier) return false;
        const now = ask(() => conv.arrayAt(path, settledAt(path)));
        if (!now) return false;
        const under = underHidden()?.(path);
        const met = conv.metAt(
          path,
          under ?? { bump, epoch: 0, frontier, since },
          now.view,
          under ? undefined : takenAt.get(frontier),
        );
        return isRowUnmet(now.view.marks, row, inner.map(String), met);
      },
      takePending: () => {
        if (left || authored.length || log.pending()) flushTaken();
      },
      publish: (root, viewAt) => {
        authored.push({ root: root as T, viewAt });
        const held = changesHeld;
        raiseOf(takeAuthored);
        return !authored.length && changesHeld > held;
      },
      wake: () => wake(),
    };
  };
  const seat = opt.hold ? seatOf() : undefined;
  const kept =
    opt.hold && seat
      ? opt.hold[HOLD_JOIN](source as WritableSignal<unknown>, seat)
      : undefined;
  const app = source;
  if (kept) source = kept.face as WritableSignal<T>;

  const log = createReplicaLog(
    source,
    opt.driver
      ? { origin, driver: opt.driver, emit }
      : { origin, injector: resolvedInjector as Injector, emit },
    {
      calls,
      onRun,
      takeUp: (ops, root, from) => {
        const own = overOwed(ops);
        if (own.length) emitLocal(own, root, from);
        else log.moveBaseline(root);
      },
    },
  );
  ready = true;

  /**
   * Makes the next tick run when an own write is left queued or pending. Never raises. A write
   * being told, or one left inside a receive, is the outer call's to wake for: a tick run from
   * in there would otherwise wake itself without end.
   */
  const wake = (): void => {
    if (!canDefer || taking || hasEnded) return;
    try {
      // what waits is taken up before what is pending: a tick would only raise again
      const isWorth = !left?.waits && !hasRefused && log.worthRetrying();
      if (isWorth || untracked(queue).some((q) => !q.to))
        wakes.update((n) => n + 1);
    } catch {
      // a document that cannot be read is not woken for: every tick would raise again
    }
  };

  /**
   * Tells every queued envelope, oldest first, each to every subscriber. A call made by a
   * subscriber first finishes the envelope being told; an envelope leaves the queue when the call
   * that began its telling ends, and that call throws the first raise about it. The envelopes
   * behind one that met a raise wait for a call of their own, unless the replica has ended.
   */
  const tellQueued = (): void => {
    for (;;) {
      const queued = untracked(queue);
      const next = queued.find(isUntold);
      if (!next) return;
      const began = !next.to;
      if (began && !hasEnded && queued.some((q) => q.raised)) return;
      const to = (next.to ??= [...subscribers]);
      while (next.called < to.length) {
        tellings++;
        try {
          to[next.called++](next.env, next.ctx);
        } catch (error) {
          next.raised ??= { error };
        } finally {
          tellings--;
        }
      }
      if (!began) continue;
      const { raised } = next;
      next.raised = undefined; // its telling is over: nothing waits behind it any more
      runEach(raised, () =>
        ask(() => queue.update((all) => all.filter((q) => q !== next))),
      );
    }
  };

  /** Tells all that is queued, also after a raise, and throws the first one at the end. */
  const tellAll = (): void => {
    let raised: Raised | undefined;
    while (untracked(queue).some(isUntold)) {
      try {
        tellQueued();
      } catch (error) {
        raised ??= { error };
      }
    }
    if (raised) throw raised.error;
  };

  /** Ends the replica for every call but this telling, then throws the first raise, if any. */
  const end = (raised?: Raised): void => {
    // a document that cannot be read raises here: the replica ends all the same
    raiseOf(() => seat && kept?.leave(seat, true));
    hasEnded = true;
    runEach(
      raised,
      () => ask(() => ended.set(true)),
      () => ask(takeOff),
      () => log.destroy(),
      tellAll,
      () => subscribers.clear(),
    );
  };

  /** Without a driver, whether own writes queued earlier wait for the tick. */
  const waitsForTick = (): boolean =>
    canDefer && untracked(queue).some((q) => !q.to);

  const refuseIfStopped = (): void => {
    const stop = scopes.at(-1)?.stop;
    if (stop) throw stop.error;
  };

  const flushAll = (): void => {
    if (calls.running || hasEnded) return;
    refuseIfStopped();
    try {
      if (scopes.length) {
        takeUpAndTell();
        return;
      }
      if (!taking) tellQueued();
      flushLog();
      if (!taking) tellQueued();
    } finally {
      wake();
    }
  };

  const keepRecent = (env: OpEnvelope): void => {
    recentLocal.push(env);
    if (recentLocal.length > RECENT_LOCAL_CAP) recentLocal.shift();
  };
  const enqueue = (env: OpEnvelope, ctx: EmitContext): void =>
    ask(() => queue.update((all) => [...all, { env, ctx, called: 0 }]));

  const readDocument = (): T => ask(() => untracked(source));

  /** What leads from one document to another, as the replica diffs its own writes. */
  const changesBetween = (from: T, to: T): StoreOp[] =>
    diffOps(from, to, { arrays: emit.arrays });

  /** `base`, with what was written from `read` to `now` kept on top. */
  const withWritesSince = (base: T, read: T, now: T): T =>
    Object.is(read, now) ? base : applyOps(base, changesBetween(read, now));

  /** The number of the next own write. Raises, with nothing written, when none is left. */
  const nextVersion = (): number => {
    const last = versions.get(origin) ?? 0;
    if (Number.isSafeInteger(last + 1)) return last + 1;
    throw new Error(
      `[@mmstack/primitives] this replica has no number left for its next write: no safe integer follows version ${last} of origin "${origin}". This write was not taken. Outside an \`override\` or a \`commitScope\` an edit of the document stays pending; one of those takes its own edits back. Go on with a new replica under a new origin.`,
    );
  };

  /** A bump mints an epoch, which has to be a safe integer. A plain write goes out at any. */
  const refuseSpentEpochs = (stamped: readonly SyncOp[]): void => {
    for (const op of stamped) {
      if (Number.isSafeInteger(op.epoch)) continue;
      throw new Error(
        `[@mmstack/primitives] a bump at ${JSON.stringify(op.path)} would take the epoch ${op.epoch}, which is not a safe integer, so this write was not taken. The path may be one that the write clears: a bump of anything above it can be refused for the same reason. A write without a bump still goes out there.`,
      );
    }
  };

  /** A write no peer would take may not go out: stamps speak only of writes before it. */
  const refuseFaultyStamps = ({ ops, hlc }: OpEnvelope): void => {
    for (const op of ops) {
      const fault = faultOf(op, hlc);
      if (!fault) continue;
      throw new Error(
        `[@mmstack/primitives] this write was not taken: every peer would refuse what it says of the array at ${JSON.stringify(op.path)} (${fault}). Most likely the \`clock\` handed to \`opSync\` went back behind a write this replica has seen. It must always give a later time than the last one it gave or observed.`,
      );
    }
  };

  /** The envelope of an own write, under the next number and stamp. Nothing is written yet. */
  const mint = (ops: readonly SyncOp[], seed = false): OpEnvelope => {
    if (tellings >= TAKE_UP_LIMIT)
      throw new Error(
        `[@mmstack/primitives] a subscriber writes, and makes a call that tells the write, each time it is told of one: ${TAKE_UP_LIMIT} tellings were under way inside one another, so this write was not taken. An edit of the document stays pending. Let the subscriber write only when there is something to change, or leave the \`flush()\` to the app.`,
      );
    return {
      proto: OP_PROTO_VERSION,
      instance: instance ?? '',
      origin,
      writer: opt.writer,
      version: nextVersion(),
      hlc: ask(() => clock.next()),
      policyVersion: opt.policyVersion ?? 0,
      ops,
      ...(seed ? { seed: true } : {}),
    };
  };

  /** The registers hold the envelope: from here on the write is taken up. */
  const takeNumber = (env: OpEnvelope): void => {
    changesHeld++;
    versions.set(origin, env.version);
    lastStamp = env.hlc;
    keepRecent(env);
  };

  const stillAt = (before: T): boolean => {
    try {
      return Object.is(readDocument(), before);
    } catch {
      return false; // what it shows is not known, and its set did not raise
    }
  };

  /**
   * Whether the document, which showed `before`, did not take `next`. When it shows a third value,
   * asked code wrote: its `equal` tells a `next` that was never set from one that was written over.
   * That function is read from Angular's internals, so only a plain `true` counts.
   */
  const isRefused = (before: T, shown: T, next: T): boolean => {
    if (Object.is(shown, next)) return false;
    if (Object.is(shown, before)) return true;
    let answer: unknown;
    raiseOf(() => {
      answer = ask(
        () =>
          changesBetween(shown, next).length > 0 &&
          getSignalEquality(app)(shown, next),
      );
    });
    return answer === true;
  };

  /** Raises when `next`, which the document did not take, holds other values than `before`. */
  const refuseUninstalled = (before: T, next: T): void => {
    if (!ask(() => changesBetween(before, next)).length) return;
    if (!kept && isKeptByAnother(app))
      throw new Error(
        '[@mmstack/primitives] the document did not take a value the replica set: another sync of this store was given a `hold` and shows what an open transaction wrote, and this sync was not. The envelope, the restored tail, the emission or the commit that brought the value was not taken. Give every sync of the store the same `hold`; until then, try again once the transaction has ended.',
      );
    throw new Error(
      '[@mmstack/primitives] the document did not take a value the replica set: its `equal` calls that value equal to the one it shows. The envelope, the restored tail, the emission or the commit that brought the value was not taken. The `equal` of a synced document must tell apart every two values the diff tells apart: leave it out, or make it compare more closely.',
    );
  };

  const askedWrote = (): Error =>
    new Error(
      scopes.length
        ? `[@mmstack/primitives] code that is only asked wrote the document in an \`override\` or a \`commitScope\`, while a write of its body, an envelope, a checkpoint, an emission or a seed was being taken. Nothing of it was taken. The replica tried to set the document back to what it showed before: write from a subscriber or from the app, never from a clock, a fold, an emission floor or a getter.`
        : '[@mmstack/primitives] code that is only asked wrote the document while an envelope, a checkpoint, a restored tail or an emission was being taken. Nothing of it was taken, and that write goes out as a write of its own, unless a failed restore has ended the replica: write from a subscriber or from the app, never from a fold, a merge function or a getter.',
    );
  const mayHaveWritten = (): Error =>
    new Error(
      `[@mmstack/primitives] code that is only asked may have written the document in an \`override\` or a \`commitScope\`: a call raised, the document could not be read right after it, and now it shows something else. What the body wrote since the last take-up was not taken, and the replica tried to set the document back to before it. A body that catches such an error and goes on: call \`flush()\` before you write again.`,
    );
  const watcherWrote = (): Error =>
    new Error(
      `[@mmstack/primitives] code that is only asked wrote the document in an \`override\` or a \`commitScope\`, once a write of its body, an envelope, a checkpoint, an emission or a seed had been taken. What was taken stands, and the replica tried to set the document back to before what that code wrote: write from a subscriber or from the app, never from code that runs as the document or \`behind\` changes.`,
    );

  /** In a scope code that is only asked may not write the document, which showed `read`. */
  const refuseWriteInScope = (read: T): void => {
    if (scopes.length && !stillAt(read)) throw askedWrote();
  };

  /** The document, or `other` when it cannot be read: for reads that follow a raise. */
  const shownOr = <O>(other: O): T | O => {
    try {
      return readDocument();
    } catch {
      return other;
    }
  };

  /**
   * Finds out what an unread document shows. Only what is in none of the documents it may show is a
   * write that waits, and not even that when it may show what no read has seen. Until it can be
   * read this raises, so a take-up, which asks first, sends nothing.
   */
  const settleLeft = (read: () => T = readDocument): void => {
    if (!left?.either) return;
    const { settled, either, isBlind } = left;
    const shown = read();
    const known = either.find(({ root }) => Object.is(root, shown));
    let base =
      known?.base ??
      (ask(() =>
        surest(
          either.map((e) => e.base),
          shown,
          emit.arrays === 'index',
        ),
      ) as T);
    if (isBlind && !known) {
      if (typeof ngDevMode === 'undefined' || ngDevMode)
        warnTakenBack(ask(() => changesBetween(base, shown)));
      base = shown;
    }
    leave({ settled }, base);
    raiseOf(() => log.moveBaseline(base));
  };
  const warnTakenBack = (ops: readonly StoreOp[]): void => {
    if (!ops.length) return;
    const places = ops.slice(0, 5).map(({ path }) => JSON.stringify(path));
    if (ops.length > places.length)
      places.push(`${ops.length - places.length} more`);
    console.warn(
      `[@mmstack/primitives] a call raised while the document could not be read. Now it can, and it shows changes nobody could see being made, at ${places.join(', ')}: by that call, or by the app since. They are not sent, and the document is set back. If the app made one of them, make it again. To lose none, keep an edit until \`settled\` is \`true\`: call \`flush()\`, then read it, then write.`,
    );
  };
  const isPending = (): boolean => {
    settleLeft();
    return !!left?.waits || log.pending();
  };
  const flushTaken = (): void => {
    settleLeft();
    takeWaiting();
    takeAuthored();
    log.flush();
  };
  const flushLog = (): void => {
    kept?.settle();
    flushTaken();
  };

  /**
   * Stamps what waited as a scope stopped, also while the document cannot be set right. It is older
   * than all that waits and than all that comes in, so it goes first, and a raise ends the call.
   */
  const takeWaiting = (): void => {
    if (!left?.waits) return;
    const { settled, waits } = left;
    const root = ask(() =>
      applyOps(settled, changesBetween(waits.base, waits.root)),
    );
    const ops = ask(() => diffOps(settled, root, emit));
    if (ops.length) emitLocal(ops, root, settled, 'waiting');
    else leave({ ...left, waits: undefined });
  };

  /**
   * The same changes over the document that is owed, as what is left shown was no value of a
   * register. One that changes nothing there is none.
   */
  const overOwed = (ops: readonly StoreOp[]): readonly StoreOp[] => {
    if (!left) return ops;
    const { settled } = left;
    return ask(() =>
      ops.flatMap((op): StoreOp[] => {
        if (op.kind === 'clear') return [op];
        const { found, value: prev } = lookupAt(settled, op.path);
        if (op.kind === 'delete') return found ? [{ ...op, prev }] : [];
        const { kind, path, next } = op;
        if (!found) return [{ kind, path, next }];
        return diffOps({ at: prev }, { at: next }, emit).length
          ? [{ ...op, prev }]
          : [];
      }),
    );
  };

  /** A document that cannot be read counts as one that holds a write. */
  const mayWait = (): boolean => {
    try {
      return isPending();
    } catch {
      return true;
    }
  };

  /**
   * Where a scope that stops now goes back to at its end. When the document cannot be read, that is
   * where the last one that stopped went back to, unless a write was taken up since.
   */
  const stopsAt = (): Shown<T> => {
    const shown = shownOr(undefined);
    if (shown) raiseOf(() => settleLeft(() => shown));
    if (shown && !left?.either) return { root: shown, base: log.baseline() };
    if (stopped?.held === changesHeld) return stopped.at;
    const root = left?.settled ?? log.baseline();
    return { root, base: root };
  };

  /** From here on the scope whose body runs takes nothing up. */
  const stopScope = (error: unknown): void => {
    const scope = scopes.at(-1);
    if (scope) scope.stop ??= { at: stopsAt(), error, first: error };
  };

  /**
   * A set back left something shown: an array written again would carry it, under conditions it was
   * not written under. So the scope stops, and so does each that is telling meanwhile.
   */
  const stopOverShown = (error: unknown): void => {
    stopScope(error);
    if (telling) telling.leftShown ??= { error };
  };

  const leaveUnread = (either: readonly Shown<T>[], isBlind = false): void => {
    isFresh = true;
    leave({
      settled: left?.settled ?? log.baseline(),
      either: either.filter(
        (e, i) => either.findIndex((o) => Object.is(o.root, e.root)) === i,
      ),
      isBlind,
    });
  };
  /** What is shown stays, and none of it is sent. */
  const leaveShown = (shown: T): void => {
    isFresh = true;
    leave({ settled: left?.settled ?? log.baseline() });
    raiseOf(() => log.moveBaseline(shown));
  };

  /**
   * Whether the document shows `root`, or its values. Then the baseline is `base` again. With `was`,
   * the document before the set, it is enough that nothing that was to go is still shown.
   */
  const holds = ({ root, base }: Shown<T>, was?: T): boolean => {
    let shown: T | undefined;
    let isWhole = true;
    raiseOf(() => {
      const now = readDocument();
      ask(() => {
        if (!Object.is(now, root)) {
          if (hasAccessor(now, root)) return;
          isWhole = !changesBetween(now, root).length;
          if (!isWhole && (!was || keepsLeft(root, now, was))) return;
        }
        shown = now;
      });
    });
    if (!shown || !stillAt(shown)) return false;
    const next = isWhole && Object.is(root, base) ? shown : base;
    if (left && was && Object.is(left.settled, base)) setLeft(undefined);
    else if (left) leave({ settled: left.settled }, base);
    if (Object.is(log.baseline(), next)) return true;
    raiseOf(() => log.moveBaseline(next));
    return !!was || stillAt(shown);
  };

  const keepWaiting = ({ root, base }: Shown<T>): void => {
    if (!left || Object.is(root, base)) return;
    const { waits } = left;
    setLeft({
      ...left,
      waits: waits
        ? {
            root: ask(() => applyOps(waits.root, changesBetween(base, root))),
            base: waits.base,
          }
        : { root, base },
    });
  };

  /** What is left, once the registers took `deltas`: they are not owed. */
  const leftAfter = (was: Left<T>, deltas: readonly StoreOp[]): Left<T> => ({
    ...was,
    settled: applyOps(was.settled, deltas),
  });

  /** The changes from one document to another that still are one on `settled`. */
  const changesOver = (settled: T, from: T, to: T): StoreOp[] =>
    changesBetween(from, to).filter(
      (op) => op.kind !== 'delete' || lookupAt(settled, op.path).found,
    );

  /**
   * Sets the document back, and answers whether it held. It follows a raise, so its own is thrown
   * by nobody. When it did not hold, all that is shown is left there, whoever wrote it. `waiting`:
   * what `to` has over its baseline is no write of a body, so it is kept for the next try.
   */
  const goBack = (to: Shown<T>, waiting?: 'waiting'): boolean => {
    if (hasEnded || holds(to)) return true;
    const before = shownOr(undefined);
    const older = before
      ? [{ root: before, base: before }]
      : (left?.either ?? []);
    raiseOf(() => ask(() => setAside(to.root)));
    let wasRead = false;
    for (let moved = 0; moved < SET_BACK_LIMIT; moved++) {
      const shown = shownOr(undefined);
      if (!shown) continue;
      if (holds(to)) return true;
      wasRead = true;
      leaveShown(shown);
      // a watcher may write as the baseline moves
      if (stillAt(shown)) break;
    }
    if (!wasRead)
      leaveUnread([{ root: to.root, base: to.root }, ...older], !before);
    if (waiting) raiseOf(() => keepWaiting(to));
    return false;
  };

  /**
   * Tries once more to set the document to what it should show, with the app's writes since on
   * top. Whatever raises in it, nobody throws. When it does not hold, what is left stays left.
   */
  const setRight = (isTick = false): void => {
    if (!left || openScopes || calls.running || hasEnded) return;
    isFresh = false;
    raiseOf(() => {
      settleLeft();
      if (!left) return;
      const { settled, afterTick, waits } = left;
      const base = log.baseline();
      const shown = readDocument();
      if (isTick && afterTick && Object.is(afterTick, shown)) {
        left = { ...left, afterTick: undefined }; // that try may have caused this tick, not the next
        return;
      }
      const owed = waits
        ? ask(() =>
            applyOps(settled, changesOver(settled, waits.base, waits.root)),
          )
        : settled;
      const writes = ask(() => changesOver(owed, base, shown));
      const root = ask(() => applyOps(owed, writes));
      const to = { root, base: settled };
      if (!stillAt(shown)) return;
      if (holds(to, shown)) return;
      raiseOf(() => ask(() => setAside(root)));
      const now = shownOr(undefined);
      if (!now) {
        leave({
          settled,
          either: [
            { root, base: owed },
            { root: shown, base },
          ],
        });
        return;
      }
      if (!Object.is(now, shown)) {
        if (holds(to, shown)) return;
        // written by code that is only asked: only the app's writes stay pending
        log.moveBaseline(ask(() => applyOps(now, invertBatch(writes))));
      }
      leave({ settled, afterTick: isTick ? now : undefined });
    });
  };

  /** Runs one call. What is left shown is tried again first, and once more when this left it. */
  const during = <R>(run: () => R, isTick = false): R => {
    setRight(isTick);
    depth++;
    try {
      return run();
    } finally {
      depth--;
      if (!depth) {
        stopped = undefined;
        if (isFresh) setRight();
      }
    }
  };

  /** What is written under conditions may not carry what is left shown. */
  const refuseOverLeft = (method: string): void => {
    if (!left) return;
    throw new Error(
      `[@mmstack/primitives] ${method} was called while the document still shows a write that an earlier call could not take back: its \`equal\` calls the two equal, code that is only asked writes it again, or it cannot be read. Nothing was written. Look for the error that earlier call threw and mend its cause. Then call \`flush()\`, which tries again to set the document back, and make this call once \`settled\` is \`true\`.`,
    );
  };

  /**
   * Runs one change of the replica. In a scope, what asked code wrote meanwhile goes back and the
   * change raises. `own`: it takes up a write of the body, so such a write also stops the scope.
   * `closing`: it is the scope's last, so a raise takes the body's write back with it. A set back
   * that did not hold stops the scope, and the one around it when it was the last.
   */
  const guarded = (
    change: 'own' | 'closing' | 'incoming',
    run: () => void,
  ): void => {
    const scope = scopes.at(-1);
    if (!scope && !telling) {
      run();
      return;
    }
    const from = log.baseline();
    const held = changesHeld;
    if (!scope) {
      const failed = raiseOf(run);
      if (!failed) return;
      raiseOf(settleLeft);
      if (left) stopOverShown(failed.error);
      throw failed.error;
    }

    let isBack = true;
    let read = from;
    let raised = raiseOf(() => {
      read = readDocument();
    });
    const { doubt } = scope;
    if (doubt && !raised) scope.doubt = undefined;
    if (doubt && !raised && !Object.is(read, doubt)) {
      raised = { error: mayHaveWritten() };
      isBack = goBack({ root: from, base: from });
      if (change !== 'closing') stopScope(raised.error);
    } else if (raised) {
      if (change === 'closing') isBack = goBack({ root: from, base: from });
    } else {
      raised = raiseOf(run);
      if (held === changesHeld && Object.is(log.baseline(), from)) {
        let now = shownOr(undefined);
        for (let i = 1; !now && i < SET_BACK_LIMIT; i++)
          now = shownOr(undefined);
        // whether it wrote is settled by the first read that works, at the latest the closing one
        const isOpen = !now && change !== 'closing' && !left?.either;
        if (isOpen) scope.doubt = read;
        const wrote = !isOpen && !Object.is(now, read);
        if (wrote) raised ??= { error: askedWrote() };
        if (wrote || (raised && change === 'closing'))
          isBack = goBack({ root: from, base: from });
        else {
          raiseOf(settleLeft);
          isBack = !left; // it was refused, and no read says yet what is shown
        }
        if (raised && wrote && change === 'own') stopScope(raised.error);
      } else {
        isBack = !left;
        if (mayWait()) {
          raised ??= { error: watcherWrote() };
          const base = log.baseline();
          isBack = goBack({ root: base, base }) && isBack;
        }
      }
    }
    if (!raised) return;
    if (!isBack && change === 'closing') scope.leftShown = true;
    else if (!isBack) stopOverShown(raised.error);
    throw raised.error;
  };

  /**
   * Reads what a call was handed, before the call does anything. In a scope, what a getter wrote
   * goes back and the call raises; the body's own write stays pending.
   */
  const readHanded = <R>(read: () => R): R => {
    if (!scopes.length) return ask(read);
    const before = readDocument();
    let raised: Raised | undefined;
    try {
      const out = ask(read);
      if (stillAt(before)) return out;
    } catch (error) {
      raised = { error };
      if (stillAt(before)) throw error;
    }
    const { error } = raised ?? { error: askedWrote() };
    if (!goBack({ root: before, base: log.baseline() })) stopOverShown(error);
    throw error;
  };

  /**
   * Writes the registers and sets the document as one change, whole or not at all. `write` fills
   * the registers; `roots` gives, from the document as it was, what to set and where the baseline
   * moves (nothing when the document stays). Once it holds, `taken` records it in plain values
   * and `announce` may set a signal.
   */
  /**
   * Sets the document to what no open transaction wrote: an abort would take that back, and the
   * replica would send the way back as an own write. A hold tells the two apart by itself.
   */
  const setAside = (next: T): void => {
    if (kept) source.set(next);
    else
      writeOutsideTransactions(supersedeOwner, () => {
        // a store over this very signal may have recorded it
        if (!isStore(source)) recordWrite(source as WritableSignal<unknown>);
        source.set(next);
      });
  };
  const step = (...change: Parameters<typeof stepAlone>): void =>
    kept ? kept.during(() => stepAlone(...change)) : stepAlone(...change);
  const stepAlone = (
    by: 'own' | 'incoming',
    write: () => StoreOp[],
    roots: (
      now: T,
      deltas: readonly StoreOp[],
    ) => { readonly next: T; readonly base: T } | undefined,
    taken: (base?: T) => void,
    announce?: () => void,
  ): void => {
    const before = readDocument();
    settleLeft(() => before);
    const refuseWrite = (): void => {
      if (!Object.is(readDocument(), before)) throw askedWrote();
    };
    const { value: deltas, undo } = conv.reversible(() => ask(write));
    const was = left;
    let still: Left<T> | undefined;
    let to: { readonly next: T; readonly base: T } | undefined;
    try {
      refuseWrite();
      to = ask(() => roots(before, deltas));
      if (was) still = ask(() => leftAfter(was, deltas));
      refuseWrite();
    } catch (e) {
      undo();
      throw e;
    }
    if (!to) {
      changesHeld++;
      taken();
      return;
    }

    const { next } = to;
    let { base } = to;
    const raised = raiseOf(() =>
      ask(() => (by === 'own' ? source.set(next) : setAside(next))),
    );
    let shown = before;
    const unread = raiseOf(() => {
      shown = readDocument();
    });
    if (unread) {
      undo();
      leaveUnread([
        { root: next, base },
        { root: before, base: log.baseline() },
      ]);
      throw (raised ?? unread).error;
    }
    // the same object before and after cannot tell the two apart: it did not happen
    if (raised && (!Object.is(shown, next) || Object.is(next, before))) {
      undo();
      // a third object: nothing of it may go out as an own write
      if (!Object.is(shown, before)) leaveShown(shown);
      throw raised.error;
    }
    if (!raised && isRefused(before, shown, next)) {
      try {
        refuseUninstalled(before, next);
      } catch (e) {
        undo();
        throw e;
      }
      // it showed every value of `next` already: the baseline moves to the document as it was
      if (Object.is(base, next)) base = before;
    }
    changesHeld++;
    if (still) setLeft(still);
    taken(base);
    runEach(
      raised,
      () => log.moveBaseline(base),
      () => announce?.(),
    );
  };

  /**
   * Takes one own write up. `from`: the document before the write, by identity. `root`: the value
   * these ops produced from it. A `waiting` write leaves the document as it is: what is shown there is
   * not known to be it. An `emission` was not set yet. It, or any write under a frontier,
   * lands as a peer receives it: the document ends at `from` moved by the deltas the registers
   * return, never at the raw result, and what was written meanwhile at other paths stays pending.
   */
  const emitLocal = (
    ops: readonly StoreOp[],
    root: T,
    from: T,
    kind?: 'emission' | 'waiting',
    viewAt?: ViewAt,
  ): void => {
    const emission = kind === 'emission';
    const { frontier, since, arrays } = conditions;
    let { bump } = conditions;
    const seenAt = viewAt ? seenBy(viewAt) : underHidden();
    const read = emission ? from : root;
    // the write may lose its fold: the store shows what the registers hold
    const landed = (now: T, deltas: readonly StoreOp[]) => {
      const base = applyOps(from, deltas);
      if (Object.is(now, read)) return { next: base, base };
      const start = emission ? now : withWritesSince(from, read, now);
      return { next: applyOps(start, deltas), base };
    };
    const stamped = ask(() => {
      if (viewAt) bump = ops.some(({ path }) => viewAt(path)?.bump);
      const o = {
        ...{ bump, frontier, since, seenAt },
        taken: frontier && takenAt.get(frontier),
        ...{ isSettled: !!viewAt, lost: lostRows },
        arrays: viewAt ? undefined : arrays,
      };
      const write = viewAt || frontier ? conv.resolve(ops, o, from) : { ops };
      const out = conv.stamp(write.ops, { ...o, from, ...write });
      if (typeof ngDevMode === 'undefined' || ngDevMode) lintWireValues(out);
      return out;
    });
    if (!stamped.length && ops.length) {
      refuseWriteInScope(read);
      step(
        'own',
        () => [],
        landed,
        () => undefined,
      );
      return;
    }
    if (bump) refuseSpentEpochs(stamped);
    const env = mint(stamped);
    if (typeof ngDevMode === 'undefined' || ngDevMode)
      ask(() => refuseFaultyStamps(env));
    refuseWriteInScope(read);
    if (emission || frontier) {
      let shown = from;
      step(
        'own',
        () => ingest(env, { local: true, reconcile: true }),
        landed,
        (base) => {
          shown = base as T;
          takeNumber(env);
        },
        () => enqueue(env, { root, from, shown, raws: ops, bump }),
      );
    } else {
      const was = left;
      const { value: still } = conv.reversible(() => {
        const deltas = ask(() =>
          ingest(env, { local: true, reconcile: !!was }),
        );
        refuseWriteInScope(root);
        return was && ask(() => leftAfter(was, deltas));
      });
      takeNumber(env);
      const isWaiting = kind === 'waiting';
      if (still) setLeft(isWaiting ? { ...still, waits: undefined } : still);
      runEach(
        undefined,
        () => isWaiting || log.moveBaseline(root),
        () => enqueue(env, { root, from, shown: root, raws: ops, bump }),
      );
    }
  };

  const seenBy =
    (viewAt: ViewAt) =>
    (path: readonly Key[]): OpConditions => {
      const view = viewAt(path);
      if (!view) return { bump: false, epoch: 0 };
      const { seq, bump, epoch } = view;
      return { bump, epoch, frontier: { seq }, since: { origin, seq: -1 } };
    };
  /** Under a frontier: nothing from the first write on that was hidden as it was captured. */
  const underHidden = () => {
    const { bump, frontier, since } = conditions;
    const hidden = frontier && hiddenAt.get(frontier);
    if (!hidden || !seat) return undefined;
    return (path: readonly Key[]): OpConditions | undefined => {
      const until = hidden.at(path.map(String))?.get(seat);
      if (!until || until.seq >= frontier.seq) return undefined;
      return { bump, epoch: 0, frontier: { seq: until.seq }, since };
    };
  };
  const capture = (): DotFrontier => {
    const frontier = conv.captureFrontier();
    const hidden = kept?.hiddenNow();
    if (hidden) hiddenAt.set(frontier, hidden);
    takenAt.set(frontier, conv.appliedFrontier());
    return frontier;
  };

  /** Takes the own write up until nothing is pending. */
  const takeUpAll = (): void => {
    kept?.settle();
    if (scopes.at(-1)?.doubt) guarded('incoming', () => undefined);
    for (let taken = 0; isPending(); taken++) {
      if (taken === TAKE_UP_LIMIT)
        throw new Error(
          `[@mmstack/primitives] code that is only asked keeps writing the document: after ${TAKE_UP_LIMIT} own writes in a row another one was waiting, so the call that took them up gave up, and what it was to take after them was not taken. A clock, a fold or an emission floor returns an answer; it does not write the document each time it is asked.`,
        );
      guarded('own', flushLog);
    }
  };

  /**
   * Tells what is queued with no scope's conditions in force, and takes up and tells what the
   * subscribers wrote meanwhile, as plain writes, until nothing is pending. After a raise nobody
   * is told, and what is pending is still taken up. When something waits all the same, or a set
   * back in a call of a subscriber left something shown, the scope whose body asked for the telling
   * is stopped.
   */
  const tellAside = (): void => {
    if (taking || hasEnded) return;
    const inForce = { conditions, scopes };
    conditions = PLAIN;
    scopes = [];
    let raised: Raised | undefined;
    let stop: Stop<T> | undefined;
    const outer = telling;
    const here: Telling = {};
    // as a scope opens, no body carries yet what a subscriber left
    telling = inForce.scopes.length || outer ? here : undefined;
    try {
      // also when the subscriber caught it
      raised = raiseOf(tellQueued) ?? here.leftShown;
      for (let taken = 0; !stop && mayWait(); taken++) {
        const held = changesHeld;
        const failed = raiseOf(() => {
          if (taken === TAKE_UP_LIMIT)
            throw new Error(
              `[@mmstack/primitives] a subscriber writes the document each time it is told of a write: after ${TAKE_UP_LIMIT} own writes in a row another one was waiting, so the telling ended there, and an \`override\` or a \`commitScope\` under way takes nothing more up. Let the subscriber write only when there is something to change.`,
            );
          flushLog();
        });
        raised ??= failed;
        if (failed && raised && held === changesHeld && mayWait())
          stop = {
            at: stopsAt(),
            error: failed.error,
            first: raised.error,
          };
        raised ??= raiseOf(tellQueued) ?? here.leftShown;
      }
    } finally {
      ({ conditions, scopes } = inForce);
      telling = outer;
    }
    const { leftShown } = here;
    if (leftShown) {
      stop = {
        at: stopsAt(),
        error: leftShown.error,
        first: (raised ?? leftShown).error,
      };
      if (outer) outer.leftShown ??= leftShown;
    }
    const scope = scopes.at(-1);
    if (stop && scope) scope.stop = stop;
    if (raised) throw raised.error;
  };

  /** How every call that tells ends while a scope's body runs. */
  const takeUpAndTell = (): void => {
    takeUpAll();
    tellAside();
  };

  /** Stamps every own write before the step: what comes in was not seen by whoever made them. */
  const open = (highest?: Hlc): void => {
    takeUpAll();
    guarded('incoming', () => {
      if (highest) ask(() => clock.observe(highest));
    });
    takeUpAll();
  };

  /** The frame of a call that tells last: nobody is told inside; `tells` once it ended well. */
  const take = (run: () => void, tells: boolean): void => {
    const outermost = taking === 0;
    taking++;
    try {
      try {
        run();
      } finally {
        taking--;
      }
      if (!outermost || !tells) return;
      if (scopes.length) takeUpAndTell();
      else tellQueued();
    } finally {
      if (outermost) wake();
    }
  };

  /**
   * The frame of an emission or a seed. Without a driver, when older writes wait for the tick as
   * it begins, its own wait with them, except in a scope's body.
   */
  const takeOwn = (run: () => void): void =>
    take(run, scopes.length > 0 || !waitsForTick());

  const mintSeed = (): void => {
    // what waits is in the seed where it is shown: sent before it, it could differ from it at a peer
    const waits = left?.waits;
    if (left && waits) left = { ...left, waits: undefined };
    try {
      takeSeed();
    } catch (error) {
      if (left && waits) {
        const { settled } = left;
        const { root, base } = waits;
        const at = (doc: T, { path }: StoreOp) => lookupAt(doc, path).value;
        // no seed went out, so it still waits, but for what a pending write replaced since
        const still = ask(() =>
          changesBetween(base, root).filter((op) =>
            Object.is(at(settled, op), at(base, op)),
          ),
        );
        left = {
          ...left,
          waits: still.length
            ? { root: ask(() => applyOps(base, still)), base }
            : undefined,
        };
      }
      throw error;
    }
  };
  const takeSeed = (): void => {
    takeUpAll();
    guarded('incoming', () => {
      const root = readDocument();
      const ops: SyncOp[] = [
        { kind: 'set', path: [], next: root, cites: [], epoch: 0 },
      ];
      if (typeof ngDevMode === 'undefined' || ngDevMode)
        ask(() => lintWireValues(ops));
      const env = mint(ops, true);
      refuseWriteInScope(root);
      conv.reversible(() => {
        conv.reset();
        if (!opt.emissionFloor) conv.clearFloors();
        ask(() => conv.ingest(env, { local: true }));
        refuseWriteInScope(root);
      });
      recentLocal.length = 0;
      startAnew();
      setLeft(undefined); // the registers hold all that is shown
      takeNumber(env);
      enqueue(env, {
        root,
        shown: root,
        raws: [{ kind: 'set', path: [], next: root }],
        bump: false,
      });
    });
  };

  const behind = computed(
    () => !ended() && (log.behind() || queue().length > 0 || !!kept?.owes()),
  );
  const holding = computed(() => !ended() && !!kept?.holding());

  const settled = computed(() => ended() || !hasLeft());
  const leaveApp = declareSync(app, { settled, holding });
  const endAdvice =
    typeof ngDevMode === 'undefined' || ngDevMode
      ? adviseOnHold(app, opt.hold, () => calls.running > 0)
      : undefined;
  takeOff = () => {
    endAdvice?.();
    leaveApp();
  };

  /** The body of a scope under `inForce`, and the take-up it closes with, or its way back. */
  const runUnder = (inForce: Conditions, fn: () => void): void => {
    const outer = { conditions, scopes };
    const scope: Scope<T> = {};
    conditions = inForce;
    scopes = [...scopes, scope];
    openScopes++;
    let failed: Raised | undefined;
    try {
      failed = raiseOf(fn);
      const { stop } = scope;
      if (hasEnded) {
        // it sets no document and takes nothing up any more
      } else if (!stop) {
        const closing = raiseOf(() => guarded('closing', flushLog));
        failed ??= closing; // the body's error wins over the one behind it
      } else if (!goBack(stop.at, 'waiting')) scope.leftShown = true;
    } finally {
      ({ conditions, scopes } = outer);
      openScopes--;
    }
    const { stop } = scope;
    const around = scopes.at(-1);
    // what still waits is not for the scope around it to send either
    if (stop) stopped = { at: stop.at, held: changesHeld };
    if (stop && around) around.stop = { ...stop, at: stopsAt() };
    if (stop) failed = { error: stop.first };
    if (!failed) return;
    if (scope.leftShown) stopOverShown(failed.error);
    throw failed.error;
  };

  /**
   * A scope: what `fn` writes is stamped under the conditions `begin` gives. All that is older is
   * taken up and told before they begin, and what the scope took up is told once they have ended.
   */
  const within = (
    method: string,
    begin: () => Conditions,
    fn: () => void,
  ): void => {
    if (hasEnded) {
      fn(); // the body is the caller's: what it writes is shown and taken up by nobody
      return;
    }
    refuseIfAsked(method);
    if (gapsTold)
      throw new Error(
        `[@mmstack/primitives] ${method} was called from \`onGap\`, while the envelope that told the gap is being received: nobody could be told of what the scope writes. Nothing was written, and the envelope is not taken unless the hook catches this. Ask for what is missing in \`onGap\`, and open the scope once \`receive\` has returned.`,
      );
    refuseIfStopped();
    refuseOverLeft(method);
    try {
      takeUpAndTell();
      if (hasEnded) {
        fn();
        return;
      }
      setRight();
      refuseOverLeft(method);
      // opened by a subscriber: what is queued behind a write that met a raise waits untold
      const queued = untracked(queue);
      const kept = queued.find((q) => q.raised)?.raised;
      if (kept && queued.some((q) => !q.to)) throw kept.error;

      let olderWait = false;
      runUnder(begin(), () => {
        fn();
        olderWait = waitsForTick();
      });
      if (scopes.length) takeUpAndTell();
      else if (!taking && !olderWait) tellQueued();
    } finally {
      wake();
    }
  };

  /** A tail as plain values: nothing the caller handed is read once the step begins, but the ops. */
  const readTail = (
    ...[all, highWater, floors, clockHigh]: Parameters<OpSync<T>['restore']>
  ) => {
    const envs: OpEnvelope[] = [];
    const dropped: { readonly env: OpEnvelope; readonly reason: string }[] = [];
    for (const env of all) {
      const { proto } = env;
      if (proto === OP_PROTO_VERSION) envs.push(headOf(env, proto, env.origin));
      else
        dropped.push({
          env,
          reason: `proto ${proto} (expected ${OP_PROTO_VERSION})`,
        });
    }
    const numbers = new Map<string, number>();
    const raise = (o: string, version: number): void => {
      numbers.set(o, Math.max(numbers.get(o) ?? 0, version));
    };
    for (const env of envs) raise(env.origin, env.version);
    if (highWater != null) raise(envs.at(-1)?.origin ?? origin, highWater);
    return {
      envs,
      dropped,
      numbers,
      floors: floors?.map(({ path, epoch }) => ({ path: [...path], epoch })),
      clockHigh: clockHigh && { p: clockHigh.p, l: clockHigh.l },
    };
  };

  /**
   * Takes up edits that were pending and that the restored document has no place for (an index past
   * the end of an array): no diff finds them any more, and the registers show one once its place is
   * there.
   */
  const sendUnplaced = (ops: readonly StoreOp[]): void => {
    const pre = log.baseline();
    try {
      emitLocal(ops, pre, pre, 'emission');
    } catch (cause) {
      const places = ops.map(({ path }) => JSON.stringify(path)).join(', ');
      throw new Error(
        `[@mmstack/primitives] the tail was restored, but an edit that was pending is lost, at ${places}: the restored document has no place for it, and it could not be sent (${String(cause)}). Make it again if it is still wanted.`,
        { cause },
      );
    }
  };

  const restoreTail: OpSync<T>['restore'] = (...handed) => {
    let tail: ReturnType<typeof readTail>;
    try {
      tail = readHanded(() => readTail(...handed));
    } catch (error) {
      end({ error }); // its numbers are not known, so no next number is safe
      return;
    }
    const { envs, dropped, numbers, floors, clockHigh } = tail;
    const highest = Math.max(0, ...numbers.values());
    if (!Number.isSafeInteger(highest + 1))
      throw new Error(
        `[@mmstack/primitives] this tail cannot be restored: no safe integer follows its highest version, ${highest}, so the next write would have no number. Nothing of the tail was taken, and the replica goes on without it. Go on with a new replica under a new origin.`,
      );

    kept?.settle();
    let took = false;
    let unplaced: readonly StoreOp[] = [];
    try {
      ask(() => {
        if (clockHigh) clock.observe(clockHigh); // an acked, dropped tail still moved the clock
        for (const env of envs) clock.observe(env.hlc); // the next own write is stamped above them
      });
      step(
        'incoming',
        () => {
          if (floors) conv.restoreFloors(floors);
          return envs.flatMap((env) =>
            ingest(env, { local: true, reconcile: true }),
          );
        },
        (now, deltas) => {
          if (!deltas.length) return undefined;
          const pre = log.baseline();
          const base = applyOps(pre, deltas);
          let next = base;
          if (!Object.is(pre, now))
            unplaced = changesBetween(pre, now).filter((op) => {
              const without = next;
              next = applyOps(without, [op]);
              return Object.is(next, without);
            });
          return { next, base };
        },
        () => {
          took = true;
          for (const env of envs) keepRecent(env);
          for (const [o, v] of numbers)
            versions.set(o, Math.max(versions.get(o) ?? 0, v));
        },
      );
    } catch (error) {
      if (took) throw error;
      end({ error });
    }
    if (unplaced.length) sendUnplaced(unplaced);

    // an outbox written under another protocol folds differently: it is dropped, loudly, and only
    // now, so that a write of the hook goes out above the tail
    for (const { env, reason } of dropped) {
      if (hasEnded) return;
      if (typeof ngDevMode === 'undefined' || ngDevMode) {
        console.warn(
          `[@mmstack/primitives] restore dropped an outbox envelope with ${reason}: an offline tail from another protocol version is never replayed`,
        );
      }
      opt.onReject?.(env, reason);
    }
  };

  const sync: OpSync<T> = {
    origin,
    subscribe: (cb) => {
      if (!hasEnded) subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
    receive: (env) => {
      if (hasEnded) return;
      refuseIfAsked('receive');
      refuseIfStopped();
      const {
        proto,
        origin: from,
        head,
      } = readHanded(() => {
        const { proto, origin: from } = env;
        if (from === origin || proto !== OP_PROTO_VERSION)
          return { proto, origin: from };
        // a callable envelope is refused, and its head as a record would pass
        const head = typeof env === 'object' ? headOf(env, proto, from) : env;
        return { proto, origin: from, head };
      });
      if (from === origin) return;
      if (!head) {
        if (typeof ngDevMode === 'undefined' || ngDevMode) {
          console.warn(
            `[@mmstack/primitives] dropped envelope with proto ${proto} (expected ${OP_PROTO_VERSION}: ops must carry cites + epoch; emitters from another protocol version are rejected rather than silently mixed)`,
          );
        }
        return;
      }
      const reason = readHanded(() => validateEnvelope(head));
      if (reason !== null) {
        if (typeof ngDevMode === 'undefined' || ngDevMode) {
          console.warn(
            `[@mmstack/primitives] dropped malformed envelope (${reason}) from origin ${String(from)}`,
          );
        }
        opt.onReject?.(env, reason);
        return;
      }

      const { version, hlc } = head;
      const covered = (): boolean => (versions.get(from) ?? -1) >= version;
      if (covered()) return; // duplicate: idempotent
      take(() => {
        // told again only when the hook loaded a checkpoint that lacks still more
        for (let told = Infinity; ;) {
          const held = versions.get(from) ?? 0;
          if (version === held + 1 || held >= told) break;
          told = held;
          gapsTold++;
          try {
            opt.onGap?.(from, held + 1, version);
          } finally {
            gapsTold--;
          }
          // the gap callback may have ended it, stopped the scope or taken this
          if (hasEnded) return;
          refuseIfStopped();
          if (covered()) return;
        }
        open(hlc);
        guarded('incoming', () =>
          step(
            'incoming',
            () => ingest(head),
            (now, deltas) => {
              if (!deltas.length) return undefined;
              const next = applyOps(now, deltas);
              const taken = log.baseline();
              return {
                next,
                base: Object.is(now, taken) ? next : applyOps(taken, deltas),
              };
            },
            () => versions.set(from, version),
          ),
        );
      }, !canDefer);
    },
    flush: flushAll,
    holding,
    behind,
    settled,
    emitOps: (ops, o) => {
      if (hasEnded) return;
      refuseIfAsked('emitOps');
      refuseIfStopped();
      refuseOverLeft('emitOps');
      const { fault, bump } = readHanded(() => ({
        fault: validateOps(ops),
        bump: !!o?.bump,
      }));
      if (fault)
        throw new Error(
          `[@mmstack/primitives] emitOps: ill-formed batch (${fault})`,
        );
      takeOwn(() => {
        takeUpAll(); // earlier writes go out first, on their own
        const pre = log.baseline();
        const root = readHanded(() => applyOps(pre, ops));
        const outer = conditions;
        conditions = { ...outer, bump: outer.bump || bump };
        // what an open transaction hides from the app was not seen by it
        if (kept?.isHeld() && !outer.frontier)
          conditions = {
            ...conditions,
            frontier: capture(),
            since: { origin, seq: -1 },
          };
        try {
          guarded('own', () => emitLocal(ops, root, pre, 'emission'));
        } finally {
          conditions = outer;
        }
      });
    },
    override: (fn) =>
      within('override', () => ({ ...conditions, bump: true }), fn),
    captureFrontier: () => {
      if (calls.running || scopes.at(-1)?.stop) return capture();
      try {
        // fold pending base writes in first, so they count as observed
        if (scopes.length) takeUpAndTell();
        else {
          const olderWait = waitsForTick();
          const held = changesHeld;
          flushLog();
          if (held !== changesHeld && !taking && !olderWait) tellQueued();
        }
        return capture();
      } finally {
        wake();
      }
    },
    liveUnder: (path) => conv.liveUnder(path),
    liveAt: (path) => conv.liveAt(path),
    appliedFrontier: () => conv.appliedFrontier(),
    commitScope: (frontier, fn) =>
      within(
        'commitScope',
        () => ({
          bump: conditions.bump,
          frontier,
          since: { origin, seq: conv.captureFrontier().seq },
        }),
        fn,
      ),
    watermark: () => Object.fromEntries(versions),
    versionOf: (o) => versions.get(o) ?? 0,
    settle: (settled, paths) => {
      if (hasEnded) return;
      refuseIfAsked('settle');
      refuseIfStopped();
      try {
        conv.settle(settled, paths);
      } finally {
        wake();
      }
    },
    adopt: (next) => {
      if (hasEnded) return;
      refuseIfAsked('adopt');
      refuseIfStopped();
      if (instance !== undefined && instance !== '' && next !== instance) {
        conv.clearFloors();
        startAnew();
      }
      instance = next;
      wake();
    },
    floors: () => conv.emissionFloors(),
    lastStamp: () => lastStamp,
    snapshot: () => {
      refuseIfAsked('snapshot');
      if (!scopes.at(-1)?.stop) flushAll();
      return {
        proto: OP_PROTO_VERSION,
        // not the live document: a write made since the flush is in no register yet
        root: left?.settled ?? log.baseline(),
        registers: conv.checkpoint(),
        wm: Object.fromEntries(versions),
      };
    },
    seed: () => {
      if (hasEnded) return;
      refuseIfAsked('seed');
      refuseIfStopped();
      takeOwn(mintSeed);
    },
    hydrate: (state, pending) => {
      if (hasEnded) return;
      refuseIfAsked('hydrate');
      refuseIfStopped();
      const proto = readHanded(() => state.proto);
      // absent = written before the field existed = 3; below 3 registers lack cites + epoch, above
      // they may mean something this fold cannot read: neither is guessed at
      // 4 to 7 are the current register shape too (5 changed the room contract, 6 the handshake and
      // 7 the materialization, not the checkpoint; 8 added the stamps, which a register may lack)
      if (
        proto !== undefined &&
        proto !== 3 &&
        proto !== 4 &&
        proto !== 5 &&
        proto !== 6 &&
        proto !== 7 &&
        proto !== OP_PROTO_VERSION
      ) {
        throw new Error(
          `[@mmstack/primitives] cannot hydrate a checkpoint written by protocol ${proto}: this replica speaks protocol ${OP_PROTO_VERSION} and loads only protocol 3 (or unversioned), 4, 5, 6, 7 and ${OP_PROTO_VERSION} checkpoints`,
        );
      }

      const read = readHanded(() => {
        // an entry that is no version claims nothing
        const numbers = new Map(
          Object.entries(state.wm ?? {}).filter(([, v]) => isCount(v)),
        );
        let highest: Hlc | undefined;
        const keep = ({ p, l }: Hlc): void => {
          const hlc = { p, l };
          if (!highest || compareHlc(hlc, highest) > 0) highest = hlc;
        };
        for (const r of state.registers ?? []) {
          for (const s of r.siblings) keep(s.hlc);
          for (const h of Object.values(r.water)) keep(h);
        }
        const uncovered = (envs: readonly OpEnvelope[]): OpEnvelope[] =>
          envs.filter((env) => env.version > (numbers.get(env.origin) ?? 0));
        const given =
          pending &&
          uncovered(pending.map((env) => headOf(env, env.proto, env.origin)));
        for (const { proto } of given ?? []) {
          if (proto === OP_PROTO_VERSION) continue;
          throw new Error(
            `[@mmstack/primitives] cannot hydrate with a pending envelope written by protocol ${proto}: this replica speaks protocol ${OP_PROTO_VERSION}, and the checkpoint does not cover that envelope. Nothing was taken, of the checkpoint or of the pending envelopes.`,
          );
        }
        // like receive: local stamps must sort after every write this state carries
        for (const env of given ?? uncovered(recentLocal)) keep(env.hlc);
        return { numbers, highest, uncovered, given };
      });

      take(() => {
        open(read.highest);
        const replayed = ask(() => {
          const once = new Map<string, OpEnvelope>();
          for (const e of [
            ...(read.given ?? read.uncovered(recentLocal)),
            ...read.uncovered(untracked(queue).map((q) => q.env)),
          ]) {
            const key = `${e.version}:${e.origin}`;
            if (!once.has(key)) once.set(key, e);
          }
          return [...once.values()].sort((a, b) => a.version - b.version);
        });
        const numbers = new Map(read.numbers);
        for (const { origin: o, version } of replayed)
          numbers.set(o, Math.max(numbers.get(o) ?? 0, version));
        // the state that goes held writes of these that the new one lacks. The own number stays:
        // the next write is counted from it
        const fallen = [...versions]
          .filter(([o, v]) => o !== origin && v > (numbers.get(o) ?? 0))
          .map(([o]) => o);
        const isShort =
          (versions.get(origin) ?? 0) > (numbers.get(origin) ?? 0);
        const isFallen = new Set(isShort ? [...fallen, origin] : fallen);
        const before = isFallen.size ? conv.liveUnder([]) : [];
        guarded('incoming', () =>
          step(
            'incoming',
            () =>
              keepingLost([[]], () => {
                conv.reset();
                conv.forget(fallen);
                // parity: the root is what THIS fold derives from the loaded registers, whatever fold
                // wrote the checkpoint's root (a v3 checkpoint's root keeps array winners whole)
                const deltas = conv.load(state.registers ?? []);
                for (const e of replayed)
                  deltas.push(
                    ...conv.ingest(e, {
                      ...{ local: true, reconcile: true },
                      root: state.root,
                    }),
                  );
                return deltas;
              }),
            (_now, deltas) => {
              const next = applyOps(state.root, deltas);
              return { next, base: next };
            },
            () => {
              setLeft(undefined);
              kept?.forgetGone();
              // a state that knows nothing of a write shown until now does not go on from it
              const isAnew = before.some(({ path, siblings }) =>
                siblings.some(
                  (s) => isFallen.has(s.origin) && !conv.isKnown(path, s),
                ),
              );
              if (isAnew) startAnew();
              for (const o of fallen) versions.delete(o);
              for (const [o, v] of numbers)
                versions.set(o, Math.max(versions.get(o) ?? 0, v));
            },
          ),
        );
      }, true);
    },
    restore: (envs, highWater, floors, clockHigh) => {
      if (hasEnded) return;
      refuseIfAsked('restore');
      refuseIfStopped();
      if (openScopes)
        throw new Error(
          '[@mmstack/primitives] restore was called while an `override` or a `commitScope` is under way. Nothing of the tail was taken, and the replica goes on without it. Restore before the scope opens, or once it has returned.',
        );
      try {
        restoreTail(envs, highWater, floors, clockHigh);
      } finally {
        wake();
      }
    },
    destroy: () => {
      if (hasEnded) return;
      refuseIfAsked('destroy');
      end(raiseOf(() => seat && kept?.leave(seat)));
    },
  };
  const settledAt = (path: readonly Key[]): unknown =>
    lookupAt(settledRoot(), path).value;
  /** The arrays of a fork. Its commit asks inside its scope, and that scope sends what was asked. */
  const road: ArrayRoad = {
    startAt: (root, path) => {
      if (hasEnded || calls.running) return undefined;
      const shown = lookupAt(root, path).value;
      const now = ask(() => conv.arrayAt(path, settledAt(path)));
      const lost = new Map(lostRows.get(keyOf(path)));
      return now && { ...now, shown, lost, cuts };
    },
    resolve: (root, value, starts) => {
      if (hasEnded) return value;
      const arrays = new Map<string, ArrayCommit>();
      let out = value;
      for (const [path, start] of starts) {
        const was = lookupAt(root, path);
        const meant = lookupAt(value, path);
        // the same as what is shown can still be a change: two people counted one up
        if (!was.found && !meant.found) continue;
        if (![was.value, meant.value, start.shown].some(isPlainArray)) continue;
        const { bump } = conditions;
        const commit = ask(() =>
          conv.commitAt(
            path,
            start,
            meant.value,
            was.value,
            settledAt(path),
            bump,
            cuts,
            // what a transaction commits is held: a row of its start can come back when that ends
            scopes.length && kept ? lostRows : undefined,
          ),
        );
        if (commit) arrays.set(keyOf(path), commit);
        if (commit && !isPlainArray(commit.view.value)) continue;
        const next = commit ? commit.view.value : was.value;
        const isKept = commit || was.found;
        out = applyOps(out, [
          isKept
            ? { kind: 'set', path, next }
            : { kind: 'delete', path, prev: meant.value },
        ]);
      }
      if (scopes.length) conditions = { ...conditions, arrays };
      return out;
    },
  };

  const wired: OpSync<T> & {
    readonly [ARRAY_ROAD]: ArrayRoad;
    readonly [WRITTEN_AS]?: ForkSeat['written'];
  } = {
    ...sync,
    [ARRAY_ROAD]: road,
    [WRITTEN_AS]: kept && ((write, read) => kept.writtenAs(write, read)),
    receive: (env) => during(() => sync.receive(env)),
    flush: () => during(sync.flush),
    emitOps: (ops, o) => during(() => sync.emitOps(ops, o)),
    override: (fn) => during(() => sync.override(fn)),
    captureFrontier: () => during(sync.captureFrontier),
    commitScope: (frontier, fn) => during(() => sync.commitScope(frontier, fn)),
    snapshot: () => during(sync.snapshot),
    seed: () => during(sync.seed),
    hydrate: (state, pending) => during(() => sync.hydrate(state, pending)),
    restore: (...tail) => during(() => sync.restore(...tail)),
    settle: (...vector) => during(() => sync.settle(...vector)),
    adopt: (next) => during(() => sync.adopt(next)),
  };
  return wired;
}

/**
 * Fork a synced store for isolated edits (an agent branch, a staged review), keeping the correct
 * emission semantics on commit. The fork observes the base as it was when this call ran; committing
 * emits its diff citing only those observed dots, so an edit that landed on the base mid-flight
 * stays a concurrent sibling and the configured fold decides between them, rather than the commit
 * overwriting a write it never saw. `rebase()` re-observes the base (a following commit then
 * supersedes what is visible now, the reviewed-and-apply step) and ends the edits the base already
 * shows. `discard()` drops the staged edits and re-observes the base as well, and so does a commit
 * that was taken: see {@link SyncedFork}. With a {@link OpSyncOptions.hold hold} a commit
 * inside a transaction is sent when that ends well. A transaction that aborts puts the edits back, and what
 * the fork had observed with them. A commit replaces the committer's OWN earlier write at the same
 * path even when the fork did not observe it (one live write per writer per path); writes by other
 * writers stay concurrent. A checkpoint loaded meanwhile (`hydrate`) changes nothing of what the fork
 * observed: a write it had seen is still replaced, one the checkpoint brings is not. After `commit()` the base shows what the registers hold, the same value
 * every peer shows (a store that agreed with its registers, seeded or hydrated, agrees after; a
 * value no register knows stays); a synchronous read inside the commit sees the raw staged value
 * until the commit's scope flushes. Pass the same `store` and `sync`
 * that are wired together; the fork is a plain {@link Fork} otherwise, so `forkStore` itself stays
 * sync-agnostic.
 */
export function syncedFork<T extends Record<string, any>>(
  sync: Pick<
    OpSync,
    'origin' | 'captureFrontier' | 'commitScope' | 'versionOf'
  >,
  store: WritableSignalStore<T>,
  opt?: ForkStoreOptions<T>,
): SyncedFork<T> {
  const frontier = signal<DotFrontier | undefined>(sync.captureFrontier());
  // recorded, so a transaction that aborts puts it back with the edits
  const set = (next: DotFrontier | undefined): void => {
    recordWrite(frontier as WritableSignal<unknown>);
    frontier.set(next);
  };
  return createFork(store, opt, {
    commit: (body) =>
      sync.commitScope(untracked(frontier) ?? sync.captureFrontier(), body),
    stamped: () => sync.versionOf(sync.origin),
    observe: () => set(sync.captureFrontier()),
    forget: () => set(undefined),
    arrays: (sync as { readonly [ARRAY_ROAD]?: ArrayRoad })[ARRAY_ROAD],
    written: (sync as { readonly [WRITTEN_AS]?: ForkSeat['written'] })[
      WRITTEN_AS
    ],
  });
}
