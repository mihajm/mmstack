import {
  computed,
  inject,
  Injector,
  isDevMode,
  signal,
  type Signal,
  untracked,
  type WritableSignal,
} from '@angular/core';
import {
  forkStore,
  merge3,
  type Fork,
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
import { isOpaque } from './opaque';
import { isRecord, structEq } from './predicates';
import type { WritableSignalStore } from './types';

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
 */
export const OP_PROTO_VERSION = 7;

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
 * hint for undo/rebase and plays no role in convergence.
 */
export type SyncOp = StoreOp & {
  readonly cites: readonly Dot[];
  readonly epoch: number;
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

const hasControlChar = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 0x20) return true;
  return false;
};
const isCleanId = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && !hasControlChar(v);
const isFiniteHlc = (h: unknown): boolean =>
  !!h &&
  typeof h === 'object' &&
  Number.isFinite((h as { p?: unknown }).p) &&
  Number.isFinite((h as { l?: unknown }).l);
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
 * string nor a non-negative integer, a non-integer version, a schema version that is not a safe
 * integer (`'schema-version'`), an unknown op kind, a negative epoch,
 * a malformed cite, a cite of the envelope's own origin above the envelope's own stamp, a root
 * delete, a `delete` whose last segment is an array index (`'index-delete'`: a length change
 * travels as a whole-array write), two ops racing on one path). Last, a seed mark: present, it must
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
  if (!Number.isInteger(env.version) || env.version <= 0) return 'version';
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
    const epoch = (op as SyncOp).epoch;
    if (typeof epoch !== 'number' || !Number.isFinite(epoch) || epoch < 0)
      return 'epoch';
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
 * Identity-aware array merge: reconciles two concurrent versions of an array item-wise by a
 * user-provided identity, instead of keeping one side whole. Items are matched by key; per-item
 * fields merge via `merge3` against the ancestor item (so by value); items added on either side
 * survive; an item removed on one side and unedited on the other stays removed (an edit beats a
 * removal). Item ORDER follows `mine` (the total-order winner), with `theirs`-only items
 * appended.
 *
 * Duplicate identities (one key on several items) correspond by VALUE, per side against the
 * ancestor: an occurrence equal to an ancestor occurrence is that occurrence; the remaining ones
 * pair in order up to the smaller count; surplus ancestor occurrences were removed, surplus new
 * ones are additions. Additions of one identity on both sides pair the same way (equal first,
 * then in order) and fold to ONE item each (mine's), so two writers duplicating an item give two
 * copies, not three; the longer side's surplus stay additions. At unequal counts with nothing
 * equal, in-order pairing can merge an edit onto another occurrence: give such items distinct
 * identities.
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
  return (ancestor, mine, theirs, ctx) => {
    if (!Array.isArray(mine) || !Array.isArray(theirs)) {
      return mine; // type conflict → total-order winner, like lww
    }
    const anc = Array.isArray(ancestor) ? ancestor : [];
    const ga = groupBy(anc, identity);
    const gm = groupBy(mine, identity);
    const gt = groupBy(theirs, identity);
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
}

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
  if (s.kind === 'set' || !Object.hasOwn(s, 'prev')) return s;
  const { prev: _dropped, ...rest } = s;
  return rest;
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

const isPlainArray = (v: unknown): v is unknown[] =>
  Array.isArray(v) && !isOpaque(v);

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
};

/** One register's live siblings, as {@link ConvergingApply.liveUnder} reports them. */
export type LiveRegister = {
  readonly path: readonly Key[];
  readonly siblings: readonly SyncSibling[];
};

/**
 * The highest HLC this replica has applied from each origin: what it has observed, as a version
 * vector. A sibling whose `hlc` is at or below the vector's entry for its origin was observed by
 * this replica (one writer per origin, applied in that writer's order). Monotone: maintained on
 * every ingest and checkpoint load, never lowered by pruning or reset.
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
   * so mid-flight writes stay concurrent instead of being superseded.
   */
  stamp(
    ops: readonly StoreOp[],
    opt?: {
      bump?: boolean;
      frontier?: DotFrontier;
      /** With a frontier, siblings this origin registered after `seq` count as observed too. */
      since?: { readonly origin: string; readonly seq: number };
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
   * stamp at or below which nothing new from origin `o` can arrive. Drops covered siblings and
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

type PathReg = {
  readonly path: readonly Key[];
  readonly siblings: Map<string, SyncSibling>;
  readonly water: Map<string, Hlc>;
  /** signature of the current live set, the cheap change detector. */
  sig: string;
  /** the last fold result: what the store currently materializes for this path. */
  result?: FoldResult;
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
  const { reversible: _internal, ...apply } = createReversibleApply(opt);
  return apply;
}

/** A {@link ConvergingApply} whose register writes can be taken back. Not in the public api. */
type ReversibleApply = ConvergingApply & {
  /**
   * Runs `write` and hands back what it returned with an `undo` for everything it changed. A raise
   * undoes it first. The ingest counter is the one thing kept: a frontier captured meanwhile must
   * not cover a later write.
   */
  reversible<R>(write: () => R): { readonly value: R; undo(): void };
};

function createReversibleApply(
  opt?: Parameters<typeof createConvergingApply>[0],
): ReversibleApply {
  // set while a reversible write runs: how to take back each change so far, oldest first
  let changes: (() => void)[] | undefined;
  const put = <K, V>(map: Map<K, V>, key: K, value: V): void => {
    if (changes) {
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
  const floors = new Map<string, number>();
  const floorPaths = new Map<string, readonly Key[]>();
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
  let seqs = new Map<string, Map<string, number>>();
  // per-origin highest HLC applied: the observation vector (survives reset — knowledge, not state)
  const applied = new Map<string, Hlc>();
  const observeApplied = (origin: string, hlc: Hlc): void => {
    const cur = applied.get(origin);
    if (!cur || compareHlc(hlc, cur) > 0) put(applied, origin, hlc);
  };
  const setSeq = (key: string, origin: string, seq: number): void => {
    let sm = seqs.get(key);
    if (!sm) put(seqs, key, (sm = new Map()));
    put(sm, origin, seq);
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
      put(registers, key, reg);
    }
    return reg;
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
    if (changes) {
      const { sig: sigBefore, result } = reg;
      changes.push(() => {
        reg.sig = sigBefore;
        reg.result = result;
      });
    }
    reg.sig = sig;
    const next = live.length
      ? foldFor(reg.path)(live, { path: reg.path })
      : undefined;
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
  const materializeAt = (base: PathReg): unknown => {
    const res = base.result;
    let tree: unknown = res && res.kind === 'set' ? res.value : undefined;
    const made = new Set<unknown>();
    for (const d of descendantsOf(keyOf(base.path))) {
      const r = d.result;
      if (!r || r.kind === 'clear') continue;
      if (!shows(d)) continue; // dropped under a deleted/scalar ancestor, or skipped (matches applied deltas)
      tree = graft(tree, d.path.slice(base.path.length), r, made);
    }
    return tree;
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
      const touched = new Map<string, Changed>();
      const seq = ++ingestSeq;
      observeApplied(env.origin, env.hlc);

      for (const op of env.ops) {
        if (!op.path.length && op.kind !== 'set') continue;
        const reg = regAt(op.path);
        const key = keyOf(op.path);
        if (!touched.has(key)) touched.set(key, { reg, before: reg.result });

        const sop = op as SyncOp;
        for (const c of sop.cites ?? []) {
          // a self-citation (the op citing its own dot) would born-dead the write; ignore it
          if (c.origin === env.origin && compareHlc(c.hlc, env.hlc) === 0)
            continue;
          const cur = reg.water.get(c.origin);
          if (!cur || compareHlc(c.hlc, cur) > 0)
            put(reg.water, c.origin, c.hlc);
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
          put(reg.siblings, env.origin, sib);
          setSeq(key, env.origin, seq);
        }

        if (o?.local && (sop.epoch ?? 0) > 0) {
          raiseFloor(op.path, sop.epoch as number);
        }
      }

      const changed: Changed[] = [];
      for (const c of touched.values()) {
        if (refresh(c.reg)) changed.push(c);
      }
      if (o?.local && !o?.reconcile && customFolds.length && isDevMode()) {
        lintLoneFolds(env);
      }
      if ((o?.local && !o?.reconcile) || !changed.length) return [];
      return deltas(changed);
    },

    stamp: (ops, o) => {
      const out: SyncOp[] = [];
      const bump = o?.bump ? 1 : 0;
      const frontier = o?.frontier;
      const since = o?.since;
      const authoredKeys = new Set(ops.map((op) => keyOf(op.path)));
      const clearedKeys = new Set<string>();
      const epochFor = (
        path: readonly Key[],
        key: string,
        live: readonly SyncSibling[],
      ): number => {
        let e = holder ? heldFloor(path) : (floors.get(key) ?? 0);
        for (const s of live) if (s.epoch > e) e = s.epoch;
        return e + bump;
      };
      for (const op of ops) {
        const key = keyOf(op.path);
        const reg = registers.get(key);
        const live = reg ? liveObserved(reg, frontier, since) : [];
        // a `replace` path keeps no ancestor: the set travels and registers without its `prev`
        // (the local op log keeps its own for inversion; `raws` carry the authored op whole)
        const authored =
          op.kind === 'set' &&
          Object.hasOwn(op, 'prev') &&
          policyFor(policies, op.path) === replace
            ? (({ prev: _dropped, ...kept }) => kept)(op)
            : op;
        out.push({
          ...authored,
          cites: live.map((s) => ({ origin: s.origin, hlc: s.hlc })),
          epoch: epochFor(op.path, key, live),
        } as SyncOp);
        if (op.kind === 'clear') continue;
        for (const d of descendantsOf(key)) {
          if (d.result?.kind === 'clear') continue; // already abstaining
          const dkey = keyOf(d.path);
          // one op per path: an authored op there stands, and one generated clear covers the rest
          if (authoredKeys.has(dkey) || clearedKeys.has(dkey)) continue;
          const dlive = liveObserved(d, frontier, since);
          if (!dlive.length) continue;
          clearedKeys.add(dkey);
          out.push({
            kind: 'clear',
            path: d.path,
            cites: dlive.map((s) => ({ origin: s.origin, hlc: s.hlc })),
            epoch: epochFor(d.path, dkey, dlive),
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

    materialize: () => {
      const root = registers.get('');
      const res = root?.result;
      let tree: unknown = res && res.kind === 'set' ? res.value : undefined;
      const made = new Set<unknown>();
      for (const d of descendantsOf('')) {
        const r = d.result;
        if (!r || r.kind === 'clear') continue;
        if (!shows(d)) continue; // dropped under a deleted/scalar ancestor, or skipped (matches applied deltas)
        if (tree === undefined) tree = {}; // vivify: deeper registers materialize without a root write
        tree = graft(tree, d.path, r, made);
      }
      return tree;
    },

    checkpoint: () => {
      const out: RegisterCheckpoint[] = [];
      for (const reg of registers.values()) {
        out.push({
          path: reg.path,
          siblings: [...reg.siblings.values()],
          water: Object.fromEntries(reg.water),
        });
      }
      return out;
    },

    load: (regs) => {
      const seq = ++ingestSeq;
      const loaded = new Map<string, Changed>();
      for (const r of regs) {
        const reg = regAt(r.path);
        loaded.set(keyOf(r.path), { reg, before: undefined });
        const key = keyOf(r.path);
        for (const s of r.siblings) {
          observeApplied(s.origin, s.hlc);
          const cur = reg.siblings.get(s.origin);
          if (!cur || compareHlc(s.hlc, cur.hlc) > 0) {
            put(reg.siblings, s.origin, retained(s));
            setSeq(key, s.origin, seq);
          }
        }
        for (const [o, h] of Object.entries(r.water)) {
          observeApplied(o, h); // a cited write was applied by the room this state came from
          const cur = reg.water.get(o);
          if (!cur || compareHlc(h, cur) > 0) put(reg.water, o, h);
        }
        if (opt?.origin) {
          const own = reg.siblings.get(opt.origin);
          if (own) {
            raiseFloor(r.path, own.epoch);
          }
        }
        refresh(reg);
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
      floors.clear();
      floorPaths.clear();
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
            reg.siblings.delete(o);
            sm?.delete(o);
          }
        }
        for (const [o, h] of [...reg.water]) {
          const done = settled[o];
          if (done && compareHlc(h, done) <= 0) reg.water.delete(o);
        }
        if (reg.siblings.size === 0 && reg.water.size === 0) {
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
        const before = { registers, seqs };
        changes.push(() => {
          ({ registers, seqs } = before);
        });
      }
      registers = new Map();
      seqs = new Map();
    },
    reversible: (write) => {
      const made: (() => void)[] = [];
      const undo = (): void => {
        for (let i = made.length - 1; i >= 0; i--) made[i]();
        made.length = 0;
      };
      changes = made;
      try {
        return { value: write(), undo };
      } catch (e) {
        undo();
        throw e;
      } finally {
        changes = undefined;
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
   * `receive` or `hydrate` under way has not happened. It should not write the document either:
   * see {@link OpSync.receive}.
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
  /** A version gap from a known origin (missed envelopes) — the resync hook. */
  readonly onGap?: (origin: string, expected: number, got: number) => void;
  /** A received envelope rejected as malformed by {@link validateEnvelope}, with the reason. */
  readonly onReject?: (env: OpEnvelope, reason: string) => void;
  /**
   * The emission floor at a path, for a writer that keeps its floors itself (in a journal).
   * Called at every stamp, once for each path stamped, and never cached: a write's epoch at a path
   * is the highest of this number and the epochs of the live siblings it observed there, plus one
   * for a bump. Given, the instance keeps no floors of its own: {@link OpSync.floors} is empty, and
   * `restore` ignores its floors argument. It must return a finite number that is not negative,
   * the epochs an envelope may carry, and must not throw: any other value throws a `TypeError`
   * from the write, and a write whose stamping throws is not sent. The store keeps showing that
   * write's value, and no peer ever receives it.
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
 * cites only the dots the fork observed when it was created (or last rebased), so an edit that
 * landed on the base mid-flight stays a concurrent sibling and the configured fold decides between
 * them; an approval click never silently discards a concurrent write.
 */
export type SyncedFork<T> = Fork<T> & {
  /**
   * Re-observe the base: a following `commit()` cites the dots visible NOW, so the fork's edits
   * supersede everything currently on the base (the reviewed-and-apply step). Keeps the staged
   * edits; only advances what the next commit claims to have seen.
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
   * while a `receive` or a `hydrate` is under way: an own write they took up is told when the call
   * ends, or on the next tick without a driver. A subscriber may call the replica back, `receive`
   * and `hydrate` included. When a subscriber throws, the subscribers after it do not hear that
   * envelope, the caller hears the error, and the envelopes behind it are told later.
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
   * caller. The clock is not put back.
   *
   * A local write that is pending when the call starts is stamped first, so it never cites what
   * the envelope brings. Code that keeps writing the document as those writes are stamped ends the
   * call with an error after a hundred of them.
   *
   * A fold, a merge function or a getter that writes the document while the envelope is being
   * taken ends the call with an error (`code that is only asked wrote the document`): the envelope
   * has not happened, and that write goes out as a write of its own. Code that writes on every
   * call keeps its envelope out for good.
   */
  receive(env: OpEnvelope): void;
  /**
   * Synchronously emit any pending local delta now: tells what waited, takes the pending write
   * up, and tells it. Does nothing when called by code the replica calls for an answer.
   */
  flush(): void;
  /**
   * `true` while a local write has not been told to every subscriber yet: the source holds a write
   * the engine has not taken up, or an envelope waits to be told (it reads `true` to a subscriber
   * that is being told of it). `flush()` settles both. Not kept after `destroy()`.
   */
  readonly behind: Signal<boolean>;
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
   */
  emitOps(ops: readonly StoreOp[], opt?: { readonly bump?: boolean }): void;
  /**
   * Run `fn` and emit the writes it makes as authority-bumped ops: each written path gets
   * epoch `max(observed at that path) + 1`, and a bumped subtree replace bumps every path it
   * clears, so concurrent edits under it lose the fold instead of surviving. Scoped and
   * synchronous: writes before/after emit normally. WHO may bump is admission policy at the
   * transport/relay, not merge semantics; the register accepts any well-formed epoch. When `fn`
   * throws, the writes it made are still emitted with the bump, and the error propagates.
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
   * When `fn` throws, the writes it made are still emitted against the frontier, and the error
   * propagates.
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
  /** Per-origin latest versions — the handshake watermark. */
  watermark(): Record<string, number>;
  /**
   * The full checkpoint (root + register state + watermark), for answering a peer's hello. It
   * leaves out this replica's emission floors (see {@link OpSyncCheckpoint}). Pending local
   * writes are flushed first; a write a subscriber makes while that flush tells it is not in the
   * checkpoint and stays pending. Throws when called by code the replica calls for an answer.
   */
  snapshot(): OpSyncCheckpoint<T>;
  /**
   * Start a new lineage from the CURRENT root: the fresh-room seed of the relay contract. Pending
   * local writes are flushed first (they emit as ordinary writes); then every register and the
   * recent own envelopes `hydrate` would replay are dropped, and so are this replica's own emission
   * floors. It then emits ONE envelope marked `seed: true`: a single root `set` of the store as it
   * stands, citing nothing, with no clears, at epoch 0 even inside {@link override} or a
   * {@link commitScope}, under the next version and stamp. The seed is registered as a local write,
   * so the next write cites it. The ingest sequence keeps counting, so a frontier captured before
   * the seed observes none of what follows it.
   */
  seed(): void;
  /**
   * Replace local state with a peer's checkpoint, atomically (one notification wave): adopt
   * its root, load its register state, and fold its watermark. Local envelopes the checkpoint
   * doesn't cover (per its watermark) are re-applied on top, so writes made before hydration
   * are never silently lost; the next emitted version continues past the folded watermark and
   * past every re-applied envelope's version. Pass `pending` (a durable outbox) to rebase from it
   * instead of the bounded in-memory recent ring, so an offline burst larger than that ring is not
   * dropped from the rebase. The clock observes every loaded stamp, the re-applied envelopes
   * included, so the next local write is stamped after all of them.
   *
   * Like {@link OpSync.receive}, it happens wholly or not at all: when code the replica calls for
   * an answer throws, or writes the document while the checkpoint is being loaded, the replica is
   * as it was and loading the checkpoint again works. Own envelopes that wait to be told are
   * re-applied with the rest, in version order.
   */
  hydrate(state: OpSyncCheckpoint<T>, pending?: readonly OpEnvelope[]): void;
  /**
   * Continue a writer on boot from what it persisted, WITHOUT minting new versions: each envelope
   * of its unacknowledged tail is registered as a local write and the store shows what the
   * registers then hold (echo-free, as a receiver of the envelope would show it). Nothing is handed
   * to subscribers: the caller already holds the tail it persisted and resends it VERBATIM itself.
   * Envelopes are accepted regardless of origin; their versions track per recorded origin, and each
   * one is kept for a later `hydrate` to replay. An envelope of another protocol is dropped and
   * reported to `onReject`. `highWater` is the emit high-water (>= every `env.version`, including
   * any acked then dropped from the tail): of the tail's origin when envelopes are kept, of this
   * instance's own origin when none is given or none is kept, so the next write is minted above
   * it either way. `floors`
   * are raised as persisted (ignored when the instance was given an `emissionFloor`). `clock` is
   * the persisted clock high-water: the clock observes it and every restored stamp, so the next
   * write is stamped after all of them. Call once, first, on a FRESH instance, before any
   * `receive`/`hydrate`: a restored envelope keeps the cites it was written with, so against
   * registers that have moved on the fold decides what shows, and it may show nothing.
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

type Raised = { readonly error: unknown };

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
  };
  // own envelopes whose telling has not ended, oldest first
  const queue = signal<readonly Queued[]>([]);
  const wakes = signal(0);
  // receives and hydrates in progress: nobody is told of an own write meanwhile
  let taking = 0;
  let bumping = false;
  // set while a synced fork's commit is emitting: freezes emission cites to what the fork observed
  let scopeFrontier: DotFrontier | undefined;
  // the ingest seq at scope entry: own writes registered after it are observed by later emissions
  let scopeEntry: number | undefined;

  let ready = false;
  const onRun = (): void => {
    if (canDefer) wakes();
    let raised: Raised | undefined;
    try {
      ask(source); // track every commit
    } catch (error) {
      raised = { error }; // what waits is told all the same
    }
    runEach(raised, () => {
      if (ready) untracked(flush);
    });
  };
  const log = createReplicaLog(
    source,
    opt.driver
      ? { origin, driver: opt.driver, emit }
      : { origin, injector: resolvedInjector as Injector, emit },
    { calls, onRun },
  );
  ready = true;

  /**
   * Makes the next tick run when an own write is left queued or pending. Never raises. A write
   * being told, or one left inside a receive, is the outer call's to wake for: a tick run from
   * in there would otherwise wake itself without end.
   */
  const wake = (): void => {
    if (!canDefer || taking) return;
    try {
      if (untracked(queue).some((q) => !q.to) || log.worthRetrying())
        wakes.update((n) => n + 1);
    } catch {
      // a document that cannot be read is not woken for: every tick would raise again
    }
  };

  /**
   * Tells every queued envelope, oldest first. A call made by a subscriber first finishes the
   * envelope being told; an envelope leaves the queue when the call that began its telling ends.
   */
  const tellQueued = (): void => {
    for (;;) {
      const next = untracked(queue).find(
        (q) => !q.to || q.called < q.to.length,
      );
      if (!next) return;
      const began = !next.to;
      const to = (next.to ??= [...subscribers]);
      let raised: Raised | undefined;
      while (next.called < to.length) {
        try {
          to[next.called++](next.env, next.ctx);
        } catch (error) {
          raised = { error };
          next.called = to.length; // the subscribers after it do not hear this one
        }
      }
      if (began)
        runEach(raised, () =>
          ask(() => queue.update((all) => all.filter((q) => q !== next))),
        );
      else if (raised) throw raised.error;
    }
  };

  /** Tells what an own emission queued, unless older ones wait for the tick: then it waits too. */
  const tellEmitted = (): void => {
    if (taking) return;
    const waiting = untracked(queue).filter((q) => !q.to);
    if (canDefer && waiting.length > 1) return;
    tellQueued();
  };

  const flush = (): void => {
    if (calls.running) return;
    try {
      if (!taking) tellQueued();
      log.flush();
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

  /**
   * Writes the registers and sets the document as one change, whole or not at all. `write` fills
   * the registers; `roots` gives, from the document as it was, what to set and where the baseline
   * moves (nothing when the document stays). Once it holds, `taken` records it in plain values
   * and `announce` may set a signal.
   */
  const step = (
    write: () => StoreOp[],
    roots: (
      now: T,
      deltas: readonly StoreOp[],
    ) => { readonly next: T; readonly base: T } | undefined,
    taken: (base?: T) => void,
    announce?: () => void,
  ): void => {
    const before = readDocument();
    const refuseWrite = (): void => {
      if (Object.is(readDocument(), before)) return;
      throw new Error(
        '[@mmstack/primitives] code that is only asked wrote the document while an envelope, a checkpoint or an emission was being taken. Nothing of it was taken, and that write goes out as a write of its own: write from a subscriber or from the app, never from a fold, a merge function or a getter.',
      );
    };
    const { value: deltas, undo } = conv.reversible(() => ask(write));
    let to: { readonly next: T; readonly base: T } | undefined;
    try {
      refuseWrite();
      to = ask(() => roots(before, deltas));
      refuseWrite();
    } catch (e) {
      undo();
      throw e;
    }
    if (!to) {
      taken();
      return;
    }

    const { next, base } = to;
    let raised: Raised | undefined;
    try {
      ask(() => source.set(next));
    } catch (error) {
      raised = { error };
      let now: { readonly root: T } | undefined;
      try {
        now = { root: readDocument() };
      } catch {
        // what it shows is not known: the baseline stays
      }
      // the same object before and after cannot tell the two apart: it did not happen
      if (!now || !Object.is(now.root, next) || Object.is(next, before)) {
        undo();
        const shown = now ? now.root : before;
        // a third object: nothing of it may go out as an own write
        runEach(raised, () => {
          if (!Object.is(shown, before)) log.moveBaseline(shown);
        });
        return;
      }
    }
    taken(base);
    runEach(
      raised,
      () => log.moveBaseline(base),
      () => announce?.(),
    );
  };

  /**
   * `root`: the store value these ops produced (before any reconcile). `before`: the store value
   * before the write, by identity. A `peer` write, or any write under a frontier, lands as a peer
   * receives it: the store ends at `before` moved by the deltas the registers return, never at the
   * raw result, and a write still pending stays so.
   */
  const emitLocal = (
    ops: readonly StoreOp[],
    root: unknown,
    before?: unknown,
    peer = false,
  ): void => {
    const bump = bumping;
    const frontier = scopeFrontier;
    const since =
      scopeEntry === undefined ? undefined : { origin, seq: scopeEntry };
    const stamped = ask(() => {
      const out = conv.stamp(ops, { bump, frontier, since });
      if (isDevMode()) lintWireValues(out);
      return out;
    });
    const nextVersion = (versions.get(origin) ?? 0) + 1;
    const env: OpEnvelope = {
      proto: OP_PROTO_VERSION,
      instance: instance ?? '',
      origin,
      writer: opt.writer,
      version: nextVersion,
      hlc: ask(() => clock.next()),
      policyVersion: opt.policyVersion ?? 0,
      ops: stamped,
    };
    lastStamp = env.hlc;
    if (peer || frontier) {
      const from = (before ?? readDocument()) as T;
      let shown = from;
      step(
        () => conv.ingest(env, { local: true, reconcile: true }),
        (now, deltas) => {
          // the write may lose its fold: the store shows what the registers hold
          const base = applyOps(from, deltas);
          const taken = log.baseline();
          if (Object.is(now, taken)) return { next: base, base };
          const start = Object.is(from, taken)
            ? now
            : applyOps(from, diffOps(taken, now));
          return { next: applyOps(start, deltas), base };
        },
        (base) => {
          shown = base as T;
          versions.set(origin, nextVersion);
          keepRecent(env);
        },
        () => enqueue(env, { root, from, shown, raws: ops, bump }),
      );
    } else {
      versions.set(origin, nextVersion);
      ask(() => conv.ingest(env, { local: true }));
      keepRecent(env);
      enqueue(
        env,
        before === undefined
          ? { root, shown: root, raws: ops, bump }
          : { root, from: before, shown: root, raws: ops, bump },
      );
    }
    tellEmitted();
  };

  /** Takes the own write up until nothing is pending. */
  const takeUpAll = (): void => {
    for (let taken = 0; log.pending(); taken++) {
      if (taken === TAKE_UP_LIMIT)
        throw new Error(
          `[@mmstack/primitives] code that is only asked keeps writing the document: after ${TAKE_UP_LIMIT} own writes in a row another one was waiting, so what was being taken was not. A clock, a fold or an emission floor returns an answer; it does not write the document each time it is asked.`,
        );
      log.flush();
    }
  };

  /** Stamps every own write before the step: what comes in was not seen by whoever made them. */
  const open = (stamps: readonly Hlc[]): void => {
    takeUpAll();
    for (const hlc of stamps) ask(() => clock.observe(hlc));
    takeUpAll();
  };

  /** The frame of a receive or a hydrate: nobody is told inside; `tells` once it ended well. */
  const take = (run: () => void, tells: boolean): void => {
    const outermost = taking === 0;
    taking++;
    try {
      try {
        run();
      } finally {
        taking--;
      }
      if (outermost && tells) tellQueued();
    } finally {
      if (outermost) wake();
    }
  };

  const mintSeed = (): void => {
    log.flush();
    conv.reset();
    recentLocal.length = 0;
    if (!opt.emissionFloor) conv.clearFloors();
    const root = untracked(source);
    const ops: SyncOp[] = [
      { kind: 'set', path: [], next: root, cites: [], epoch: 0 },
    ];
    if (isDevMode()) ask(() => lintWireValues(ops));
    const version = (versions.get(origin) ?? 0) + 1;
    const env: OpEnvelope = {
      proto: OP_PROTO_VERSION,
      instance: instance ?? '',
      origin,
      writer: opt.writer,
      version,
      hlc: ask(() => clock.next()),
      policyVersion: opt.policyVersion ?? 0,
      ops,
      seed: true,
    };
    versions.set(origin, version);
    lastStamp = env.hlc;
    ask(() => conv.ingest(env, { local: true }));
    keepRecent(env);
    enqueue(env, {
      root,
      shown: root,
      raws: [{ kind: 'set', path: [], next: root }],
      bump: false,
    });
    tellEmitted();
  };

  const unsub = log.subscribe((batch, ctx) =>
    emitLocal(batch.ops, ctx?.root ?? untracked(source), ctx?.from),
  );

  const behind = computed(() => log.behind() || queue().length > 0);

  const runBumped = (fn: () => void): void => {
    log.flush(); // earlier pending writes emit un-bumped
    const was = bumping;
    bumping = true;
    let failed = false;
    let error: unknown;
    try {
      fn();
    } catch (e) {
      failed = true;
      error = e;
    }
    try {
      log.flush(); // the writes fn made carry the bump, also when fn threw
    } catch (e) {
      if (!failed) {
        failed = true;
        error = e;
      }
    } finally {
      bumping = was;
    }
    if (failed) throw error;
  };

  const runScoped = (frontier: DotFrontier, fn: () => void): void => {
    log.flush(); // earlier pending writes emit against the frontier in force, not this one
    const outer = scopeFrontier;
    const outerEntry = scopeEntry;
    scopeFrontier = frontier;
    scopeEntry = conv.captureFrontier().seq;
    let failed = false;
    let error: unknown;
    try {
      fn();
    } catch (e) {
      failed = true;
      error = e;
    }
    try {
      log.flush(); // stamp + register the scoped writes now, while the frontier is frozen
    } catch (e) {
      // the body's error wins over a flush error behind it
      if (!failed) {
        failed = true;
        error = e;
      }
    } finally {
      // restore, never clear: a scope opened inside another (a fork commit inside a manager
      // emission) hands the outer one back its frontier for the writes that follow
      scopeFrontier = outer;
      scopeEntry = outerEntry;
    }
    if (failed) throw error;
  };

  const restoreTail: OpSync<T>['restore'] = (
    all,
    highWater,
    floors,
    clockHigh,
  ) => {
    // an outbox written under another protocol folds differently: drop it, loudly
    const envs = all.filter((env) => {
      if (env.proto === OP_PROTO_VERSION) return true;
      const reason = `proto ${env.proto} (expected ${OP_PROTO_VERSION})`;
      if (isDevMode()) {
        console.warn(
          `[@mmstack/primitives] restore dropped an outbox envelope with ${reason}: an offline tail from another protocol version is never replayed`,
        );
      }
      opt.onReject?.(env, reason);
      return false;
    });
    if (floors) conv.restoreFloors(floors);
    if (clockHigh) ask(() => clock.observe(clockHigh)); // an acked, dropped tail still moved the clock
    let tailOrigin: string | undefined;
    for (const env of envs) {
      ask(() => clock.observe(env.hlc)); // keep the clock ≥ restored stamps before any future mint
      // register it as a local write (survives a reconnect merge) and show what the registers
      // hold, as a receiver would: one echo-free set per envelope
      const deltas = ask(() =>
        conv.ingest(env, { local: true, reconcile: true }),
      );
      if (deltas.length) log.apply(deltas);
      keepRecent(env);
      versions.set(
        env.origin,
        Math.max(versions.get(env.origin) ?? 0, env.version),
      );
      tailOrigin = env.origin;
    }
    if (highWater != null) {
      const at = tailOrigin ?? origin;
      versions.set(at, Math.max(versions.get(at) ?? 0, highWater));
    }
  };

  return {
    origin,
    subscribe: (cb) => {
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
    receive: (env) => {
      refuseIfAsked('receive');
      const { from, proto } = ask(() => ({
        from: env.origin,
        proto: env.proto,
      }));
      if (from === origin) return;
      if (proto !== OP_PROTO_VERSION) {
        if (isDevMode()) {
          console.warn(
            `[@mmstack/primitives] dropped envelope with proto ${proto} (expected ${OP_PROTO_VERSION}: ops must carry cites + epoch; emitters from another protocol version are rejected rather than silently mixed)`,
          );
        }
        return;
      }
      const reason = ask(() => validateEnvelope(env));
      if (reason !== null) {
        if (isDevMode()) {
          console.warn(
            `[@mmstack/primitives] dropped malformed envelope (${reason}) from origin ${String(from)}`,
          );
        }
        opt.onReject?.(env, reason);
        return;
      }

      const { version, hlc } = ask(() => ({
        version: env.version,
        hlc: { p: env.hlc.p, l: env.hlc.l },
      }));
      const covered = (): boolean => (versions.get(from) ?? -1) >= version;
      if (covered()) return; // duplicate: idempotent
      take(() => {
        const known = versions.get(from);
        if (known !== undefined && version !== known + 1) {
          opt.onGap?.(from, known + 1, version);
          if (covered()) return; // the gap callback may have taken it
        }
        open([hlc]);
        step(
          () => conv.ingest(env),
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
        );
      }, !canDefer);
    },
    flush,
    behind,
    emitOps: (ops, o) => {
      refuseIfAsked('emitOps');
      const fault = ask(() => validateOps(ops));
      if (fault)
        throw new Error(
          `[@mmstack/primitives] emitOps: ill-formed batch (${fault})`,
        );
      const was = bumping;
      try {
        log.flush(); // earlier pending writes emit first, on their own
        // not the live document: a write a subscriber just made is a write of its own
        const pre = log.baseline();
        const root = ask(() => applyOps(pre, ops));
        bumping = was || !!o?.bump;
        emitLocal(ops, root, pre, true);
      } finally {
        bumping = was;
        wake();
      }
    },
    override: (fn) => {
      refuseIfAsked('override');
      try {
        runBumped(fn);
      } finally {
        wake();
      }
    },
    captureFrontier: () => {
      if (calls.running) return conv.captureFrontier();
      try {
        log.flush(); // fold pending base writes in first, so they count as observed
        return conv.captureFrontier();
      } finally {
        wake();
      }
    },
    liveUnder: (path) => conv.liveUnder(path),
    liveAt: (path) => conv.liveAt(path),
    appliedFrontier: () => conv.appliedFrontier(),
    commitScope: (frontier, fn) => {
      refuseIfAsked('commitScope');
      try {
        runScoped(frontier, fn);
      } finally {
        wake();
      }
    },
    watermark: () => Object.fromEntries(versions),
    settle: (settled, paths) => {
      refuseIfAsked('settle');
      try {
        conv.settle(settled, paths);
      } finally {
        wake();
      }
    },
    adopt: (next) => {
      refuseIfAsked('adopt');
      if (instance !== undefined && instance !== '' && next !== instance)
        conv.clearFloors();
      instance = next;
      wake();
    },
    floors: () => conv.emissionFloors(),
    lastStamp: () => lastStamp,
    snapshot: () => {
      refuseIfAsked('snapshot');
      flush();
      return {
        proto: OP_PROTO_VERSION,
        // not the live document: a write made since the flush is in no register yet
        root: log.baseline(),
        registers: conv.checkpoint(),
        wm: Object.fromEntries(versions),
      };
    },
    seed: () => {
      refuseIfAsked('seed');
      try {
        mintSeed();
      } finally {
        wake();
      }
    },
    hydrate: (state, pending) => {
      refuseIfAsked('hydrate');
      const proto = ask(() => state.proto);
      // absent = written before the field existed = 3; below 3 registers lack cites + epoch, above
      // they may mean something this fold cannot read: neither is guessed at
      // 4, 5 and 6 are the current register shape too (5 changed the room contract, 6 the
      // handshake and 7 the materialization, not the checkpoint)
      if (
        proto !== undefined &&
        proto !== 3 &&
        proto !== 4 &&
        proto !== 5 &&
        proto !== 6 &&
        proto !== OP_PROTO_VERSION
      ) {
        throw new Error(
          `[@mmstack/primitives] cannot hydrate a checkpoint written by protocol ${proto}: this replica speaks protocol ${OP_PROTO_VERSION} and loads only protocol 3 (or unversioned), 4, 5, 6 and ${OP_PROTO_VERSION} checkpoints`,
        );
      }

      type Replayed = {
        readonly env: OpEnvelope;
        readonly origin: string;
        readonly version: number;
        readonly hlc: Hlc;
      };
      const read = ask(() => {
        const numbers = new Map(Object.entries(state.wm ?? {}));
        const stamps: Hlc[] = [];
        const keep = ({ p, l }: Hlc): Hlc => ({ p, l });
        for (const r of state.registers ?? []) {
          for (const s of r.siblings) stamps.push(keep(s.hlc));
          for (const h of Object.values(r.water)) stamps.push(keep(h));
        }
        const uncovered = (envs: readonly OpEnvelope[]): Replayed[] =>
          envs
            .map((env) => ({
              env,
              origin: env.origin,
              version: env.version,
              hlc: keep(env.hlc),
            }))
            .filter((e) => e.version > (numbers.get(e.origin) ?? 0));
        const given = pending && uncovered(pending);
        // like receive: local stamps must sort after every write this state carries
        for (const e of given ?? uncovered(recentLocal)) stamps.push(e.hlc);
        return { numbers, stamps, uncovered, given };
      });

      take(() => {
        open(read.stamps);
        const replayed = ask(() => {
          const once = new Map<string, Replayed>();
          for (const e of [
            ...(read.given ?? read.uncovered(recentLocal)),
            ...read.uncovered(untracked(queue).map((q) => q.env)),
          ]) {
            const key = `${e.version}:${e.origin}`;
            if (!once.has(key)) once.set(key, e);
          }
          return [...once.values()].sort((a, b) => a.version - b.version);
        });
        step(
          () => {
            conv.reset();
            // parity: the root is what THIS fold derives from the loaded registers, whatever fold
            // wrote the checkpoint's root (a v3 checkpoint's root keeps array winners whole)
            const deltas = conv.load(state.registers ?? []);
            for (const e of replayed)
              deltas.push(
                ...conv.ingest(e.env, { local: true, reconcile: true }),
              );
            return deltas;
          },
          (_now, deltas) => {
            const next = applyOps(state.root, deltas);
            return { next, base: next };
          },
          () => {
            const raise = (o: string, v: number): void => {
              versions.set(o, Math.max(versions.get(o) ?? 0, v));
            };
            for (const e of replayed) raise(e.origin, e.version);
            for (const [o, v] of read.numbers) raise(o, v);
          },
        );
      }, true);
    },
    restore: (envs, highWater, floors, clockHigh) => {
      refuseIfAsked('restore');
      try {
        restoreTail(envs, highWater, floors, clockHigh);
      } finally {
        wake();
      }
    },
    destroy: () => {
      refuseIfAsked('destroy');
      try {
        tellQueued(); // don't silently drop frozen-but-unsent local writes
      } catch (e) {
        wake();
        throw e;
      }
      unsub();
      subscribers.clear();
      log.destroy();
    },
  };
}

/**
 * Fork a synced store for isolated edits (an agent branch, a staged review), keeping the correct
 * emission semantics on commit. The fork observes the base as it was when this call ran; committing
 * emits its diff citing only those observed dots, so an edit that landed on the base mid-flight
 * stays a concurrent sibling and the configured fold decides between them, rather than the commit
 * overwriting a write it never saw. `rebase()` re-observes the base (a following commit then
 * supersedes what is visible now, the reviewed-and-apply step). `discard()` drops the staged edits
 * and re-observes the base as well. A commit replaces the committer's OWN earlier write at the same
 * path even when the fork did not observe it (one live write per writer per path); writes by other
 * writers stay concurrent. After `commit()` the base shows what the registers hold, the same value
 * every peer shows (a store that agreed with its registers, seeded or hydrated, agrees after; a
 * value no register knows stays); a synchronous read inside the commit sees the raw staged value
 * until the commit's scope flushes. Pass the same `store` and `sync`
 * that are wired together; the fork is a plain {@link Fork} otherwise, so `forkStore` itself stays
 * sync-agnostic.
 */
export function syncedFork<T extends Record<string, any>>(
  sync: OpSync,
  store: WritableSignalStore<T>,
  opt?: ForkStoreOptions<T>,
): SyncedFork<T> {
  let frontier = sync.captureFrontier();
  const f = forkStore(store, opt);
  return {
    store: f.store,
    ops: f.ops,
    commit: () => sync.commitScope(frontier, () => f.commit()),
    discard: () => {
      f.discard();
      frontier = sync.captureFrontier();
    },
    rebase: () => {
      frontier = sync.captureFrontier();
    },
  };
}
