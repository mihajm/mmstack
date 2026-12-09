/**
 * ORACLE + generators for a transaction journal whose targets are a root and a path. Written from
 * the prose semantics, in its own primitives (its own walk, its own equality, its own notion of a
 * missing key), never from the ledger or the journal it judges.
 *
 * The prose it encodes:
 *  - A write turns a root's old value into a new one. Walking both from the top: where both are
 *    records, walk into them; where they differ and are not both records, that path is a UNIT of the
 *    write, with the old and the new value there, whole. A plain array is one value.
 *  - A write under something that is not a record is dropped and leaves nothing. A plain array
 *    holds members by index for the store: a write through an index lands, and is a write of the
 *    array (the path the journal keeps stops at the first plain array on the way).
 *  - A write that changed nothing at, above or beneath the path it named: when the value there is
 *    not a record, that path is its unit; when it is a record, the write is a write of an equal
 *    value to each leaf at or beneath it where a live unit stands, and it only "wrote inside"
 *    everything else it overlaps.
 *  - A unit is taken back whole or it stays whole.
 *  - Ideal value of a root: every node holds what its last surviving unit left there; a unit
 *    survives unless it was taken back. A node under something that is not a record does not exist.
 *  - Undoing a live entry judges each unit it answers for, deepest first. Take the later writes that
 *    leave a link (live or cleared entries, known and visitor writes) and overlap the unit's path
 *    (above, at or beneath it). None, or only visitors: the value is consulted, and the unit is taken
 *    back when the root still holds the unit's value there (records by structure) under a record
 *    (`restored`), else it stays (`kept`). The first of them is a live entry: `transferred`; when that
 *    entry wrote at or above the path the unit is gone with it, and when it only wrote inside the
 *    unit's value it answers for the unit from then on. Anything else: `kept`, the unit stays.
 *  - One word per undo: `restored` if any unit was taken back, else `transferred`, else `kept`.
 *  - A root is held while it has a live entry; its committed value is its value when the hold
 *    began; one release when the last live entry leaves.
 *
 * ADMITTED DOMAIN. Value and provenance checks skip a root, until its next release, once (a) a
 * unit was handed on although an invisible write that overlaps it came after it (the heir took its
 * `pre` from that write, and the hand-over writes over it), or (b) a consult took a unit back over
 * a visitor or invisible write that overlapped it (the value was the unit's again: ABA). At the release the live value becomes the base of what follows.
 * The oracle reads each write's old and new value from the driver; which value a write lands is
 * the driver's, what follows from it is the oracle's.
 */

export const GONE: unique symbol = Symbol('gone');
export type Path = readonly string[];
export type Provenance = 'restored' | 'transferred' | 'kept';
export type UndoWord = Provenance | 'removed';

export interface UnitAnswer {
  /** The unit's path, as `pathKey` gives it. */
  readonly path: string;
  readonly provenance: Provenance;
}
export interface UndoAnswer {
  readonly word: UndoWord;
  /** The units this undo judged, its own and the ones handed to it; in no particular order. */
  readonly units: readonly UnitAnswer[];
}
export interface PathEntryView {
  readonly seq: number;
  readonly root: number;
  /** The path the write named. */
  readonly path: Path;
  readonly tag: unknown;
}

/** What a trace drives. Roots are indices; transactions are numbers. */
export interface PathDriver {
  read(root: number): unknown;
  /** A write the journal never sees. */
  invisible(root: number, path: Path, value: unknown): void;
  /** A write through a tracked form, outside any transaction. */
  visit(root: number, path: Path, value: unknown): void;
  /** `journal.write`: a write the journal is told of. */
  known(root: number, path: Path, value: unknown): void;
  begin(tx: number, tag?: string): void;
  set(tx: number, root: number, path: Path, value: unknown, tag?: string): void;
  entries(tx: number): readonly PathEntryView[];
  undo(tx: number, seq: number): UndoAnswer;
  restore(
    tx: number,
  ): readonly { readonly seq: number; readonly answer: UndoAnswer }[];
  clear(tx: number): void;
  fold(inner: number, outer: number): void;
  isHeld(root: number): boolean;
  committedValue(root: number): unknown;
  tick(): number;
  readonly releases: readonly {
    readonly root: number;
    readonly value: unknown;
  }[];
  /** Every write of a root's whole value made through the journal or a tracked form, in order. */
  readonly writes: readonly {
    readonly root: number;
    readonly value: unknown;
  }[];
  /** What the journal retains right now. */
  retained(): Retained;
  /** True for a root that is not a store's: one value, never walked. */
  oneValue?(root: number): boolean;
  /** Counts of rare machinery, when the driver can tell them. */
  stats?(): { readonly patched: number; readonly adoptedFields: number };
}

export interface Retained {
  /** Chains that hold at least one link. */
  readonly chains: number;
  readonly links: number;
  /** Links that are neither visitor links nor of a live entry... counted apart for the bound. */
  readonly visitorLinks: number;
  /** Hold-start values kept. */
  readonly frozen: number;
  /** Live entries. */
  readonly entries: number;
}

export const pathKey = (p: Path): string => JSON.stringify(p);

// ─── the oracle's own primitives ─────────────────────────────────────────────────────────

const isRec = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const has = (r: Record<string, unknown>, k: string) => Object.hasOwn(r, k);
const child = (v: unknown, k: string): unknown =>
  isRec(v) && has(v, k) ? v[k] : GONE;
const at = (v: unknown, p: Path): unknown => p.reduce(child, v);
const startsWith = (p: Path, prefix: Path) =>
  prefix.length <= p.length && prefix.every((k, i) => p[i] === k);
const overlaps = (a: Path, b: Path) => startsWith(a, b) || startsWith(b, a);

/** Same value: records by structure, anything else by `Object.is`; a missing key only equals a missing key. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!isRec(a) || !isRec(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => has(b, k) && sameValue(a[k], b[k]))
  );
}

/** Whether a write naming `named` can have landed: the path's parent is a record. */
const landed = (root: unknown, named: Path) =>
  !named.length || isRec(at(root, named.slice(0, -1)));

// what a store path means, in the oracle's own terms: records by key, plain arrays by index
const isIndex = (k: string) => /^(0|[1-9]\d*)$/.test(k);
const storeChild = (v: unknown, k: string): unknown =>
  k === '__proto__'
    ? GONE
    : Array.isArray(v)
      ? isIndex(k) && Number(k) < v.length
        ? v[Number(k)]
        : GONE
      : child(v, k);
/** The value at a store path. */
export const storeAt = (v: unknown, p: Path): unknown =>
  p.reduce(storeChild, v);
/** Whether a store write naming `p` lands: its parent is a record, or a plain array with that slot or its end. */
export const storeLands = (root: unknown, p: Path): boolean => {
  if (!p.length) return true;
  const parent = storeAt(root, p.slice(0, -1));
  const k = p[p.length - 1];
  if (k === '__proto__') return false;
  return (
    isRec(parent) ||
    (Array.isArray(parent) && isIndex(k) && Number(k) <= parent.length)
  );
};
/** The path the journal keeps for a store path: up to and with the first plain array on the way. */
export const journalPath = (root: unknown, p: Path): Path => {
  if (Array.isArray(root)) return [];
  let v = root;
  for (let i = 0; i < p.length; i++) {
    v = storeChild(v, p[i]);
    if (Array.isArray(v)) return p.slice(0, i + 1);
  }
  return p;
};
/** Whether the member at `p` already reads `value`: a missing key reads `undefined`. */
export const storeReads = (root: unknown, p: Path, value: unknown): boolean => {
  const now = storeAt(root, p);
  return Object.is(now === GONE ? undefined : now, value);
};
/** The root a store write of `value` at `p` must leave: only that path changed. */
export const storeWrite = (root: unknown, p: Path, value: unknown): unknown => {
  if (!p.length) return value;
  if (!storeLands(root, p) || storeReads(root, p, value)) return root;
  const [k, ...rest] = p;
  const next = storeWrite(storeChild(root, k), rest, value);
  if (Array.isArray(root)) {
    const out = root.slice();
    out.splice(Number(k), 1, next);
    return out;
  }
  return Object.fromEntries([
    ...Object.entries(root as Record<string, unknown>).filter(([x]) => x !== k),
    [k, next],
  ]);
};
/** Same data: records and plain arrays by structure, anything else by `Object.is`. */
export const sameData = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b))
    // every own key, so a property hung on an array is a difference
    return (
      a.length === b.length &&
      Object.keys(a).length === Object.keys(b).length &&
      Object.keys(a).every(
        (k) =>
          has(b as never, k) &&
          sameData(
            (a as unknown as Record<string, unknown>)[k],
            (b as unknown as Record<string, unknown>)[k],
          ),
      )
    );
  if (!isRec(a) || !isRec(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => has(b, k) && sameData(a[k], b[k]))
  );
};

interface RawUnit {
  readonly path: Path;
  readonly pre: unknown;
  readonly mine: unknown;
}

/** The units of a write that turned `before` into `after`, having named the store path `full`. */
export function unitsOf(
  before: unknown,
  after: unknown,
  full: Path,
): RawUnit[] {
  const named = journalPath(before, full);
  const out: RawUnit[] = [];
  const walk = (path: Path, b: unknown, a: unknown) => {
    if (Object.is(b, a)) return;
    if (isRec(b) && isRec(a)) {
      for (const k of [...new Set([...Object.keys(b), ...Object.keys(a)])])
        walk([...path, k], child(b, k), child(a, k));
      return;
    }
    out.push({ path, pre: b, mine: a });
  };
  walk([], before, after);
  const here = { path: named, pre: at(before, named), mine: at(after, named) };
  if (
    !out.some((u) => overlaps(u.path, named)) &&
    !(isRec(here.pre) && isRec(here.mine)) &&
    storeLands(after, full)
  )
    out.push(here);
  return out;
}

type Node =
  | { readonly k: 'gone' }
  | { readonly k: 'rec' }
  | { readonly k: 'leaf'; readonly v: unknown };
interface Placed {
  readonly path: Path;
  readonly node: Node;
}

function flatten(path: Path, v: unknown, out: Map<string, Placed>): void {
  if (v === GONE) {
    out.set(pathKey(path), { path, node: { k: 'gone' } });
  } else if (isRec(v)) {
    out.set(pathKey(path), { path, node: { k: 'rec' } });
    for (const k of Object.keys(v)) flatten([...path, k], v[k], out);
  } else out.set(pathKey(path), { path, node: { k: 'leaf', v } });
}

/** What a unit leaves at every node it reaches: the new value's nodes, and `gone` where only the old value had one. */
function nodesOf(u: RawUnit): Map<string, Placed> {
  const old = new Map<string, Placed>();
  flatten(u.path, u.pre, old);
  const out = new Map<string, Placed>();
  for (const [k, p] of old) out.set(k, { path: p.path, node: { k: 'gone' } });
  flatten(u.path, u.mine, out);
  return out;
}

function materialize(nodes: Map<string, Placed>): unknown {
  const kids = new Map<string, Placed[]>();
  for (const p of nodes.values()) {
    if (!p.path.length || p.node.k === 'gone') continue;
    const parent = pathKey(p.path.slice(0, -1));
    kids.set(parent, [...(kids.get(parent) ?? []), p]);
  }
  const build = (p: Placed): unknown =>
    p.node.k === 'leaf'
      ? p.node.v
      : // own data properties, whatever a key is called
        Object.fromEntries(
          (kids.get(pathKey(p.path)) ?? []).map((c) => [
            c.path[c.path.length - 1],
            build(c),
          ]),
        );
  const top = nodes.get(pathKey([]));
  return top && top.node.k !== 'gone' ? build(top) : GONE;
}

// ─── the oracle's own trace ──────────────────────────────────────────────────────────────

interface OUnit extends RawUnit {
  readonly nodes: Map<string, Placed>;
  /** `dead`: taken back. `kept`: its entry was undone, the unit stayed. `committed`: cleared. */
  state: 'live' | 'dead' | 'kept' | 'committed';
  readonly origin: OWrite;
  /** The live entry that answers for it now. */
  holder: OWrite;
  /** Not a unit: the path a write named when it changed nothing in a record. It only leaves links. */
  readonly pseudo?: boolean;
}
interface OWrite {
  readonly index: number;
  readonly root: number;
  readonly kind: 'entry' | 'known' | 'visitor' | 'invisible' | 'base';
  tx: number;
  state: 'live' | 'dead' | 'cleared';
  readonly seq: number | undefined;
  units: OUnit[];
}

const strongest = (ps: readonly Provenance[]): Provenance =>
  ps.includes('restored')
    ? 'restored'
    : ps.includes('transferred')
      ? 'transferred'
      : 'kept';

export class PathOracle {
  readonly writes: OWrite[] = [];
  readonly valueExempt = new Set<number>();
  readonly provenanceExempt = new Set<number>();
  readonly frozen = new Map<number, unknown>();
  readonly rechecked = new Set<number>();
  private readonly initial = new Map<number, unknown>();
  exemptions = 0;
  readonly stats = {
    unitsRestored: 0,
    unitsTransferred: 0,
    unitsKept: 0,
    handedOn: 0,
    recordUnits: 0,
    mixed: 0,
  };

  private readonly whole = new Set<number>();
  /** `oneValue`: the root is not a store's, so every write to it is one unit of one value. */
  start(root: number, value: unknown, oneValue = false): void {
    this.initial.set(root, value);
    if (oneValue) this.whole.add(root);
  }

  record(
    root: number,
    kind: OWrite['kind'],
    before: unknown,
    after: unknown,
    full: Path,
    tx = 0,
    seq?: number,
  ): OWrite {
    const named = journalPath(before, full);
    const w: OWrite = {
      index: this.writes.length,
      root,
      kind,
      tx,
      state: 'live',
      seq,
      units: [],
    };
    const one = this.whole.has(root);
    const raw = one
      ? [{ path: [], pre: before, mine: after }]
      : unitsOf(before, after, full);
    const leaf = (v: unknown) =>
      new Map<string, Placed>([
        [pathKey([]), { path: [], node: { k: 'leaf', v } }],
      ]);
    const unit = (u: RawUnit, pseudo = false): OUnit => ({
      ...u,
      nodes: pseudo ? new Map() : one ? leaf(u.mine) : nodesOf(u),
      state: 'live',
      origin: w,
      holder: w,
      ...(pseudo ? { pseudo } : {}),
    });
    w.units = raw.map((u) => unit(u));
    if (
      !one &&
      storeLands(after, full) &&
      isRec(at(before, named)) &&
      isRec(at(after, named))
    ) {
      // a record was named: an equal value for every held leaf in it that the write did not change
      const leaves = this.unitsOn(root)
        .filter(
          (u) =>
            !u.pseudo &&
            u.state === 'live' &&
            u.origin.kind === 'entry' &&
            startsWith(u.path, named) &&
            !isRec(at(after, u.path)) &&
            landed(after, u.path),
        )
        .map((u) => u.path)
        .sort((x, y) => x.length - y.length);
      for (const path of leaves)
        if (!w.units.some((u) => overlaps(path, u.path)))
          w.units.push(
            unit({ path, pre: at(before, path), mine: at(after, path) }),
          );
      w.units.push(
        unit(
          { path: named, pre: at(before, named), mine: at(after, named) },
          true,
        ),
      );
    }
    this.writes.push(w);
    return w;
  }

  /** The value the surviving units leave on `root`. */
  ideal(root: number): unknown {
    const nodes = new Map<string, Placed>();
    let from = 0;
    let base = this.initial.get(root);
    for (let i = this.writes.length - 1; i >= 0; i--) {
      const w = this.writes[i];
      if (w.root === root && w.kind === 'base') {
        base = w.units[0].mine;
        from = i + 1;
        break;
      }
    }
    if (this.whole.has(root))
      nodes.set(pathKey([]), { path: [], node: { k: 'leaf', v: base } });
    else flatten([], base, nodes);
    for (let i = from; i < this.writes.length; i++) {
      const w = this.writes[i];
      if (w.root !== root) continue;
      for (const u of w.units) {
        if (u.state === 'dead' || u.pseudo) continue;
        // a unit is one value: nothing of what was beneath its path stays
        for (const [k, p] of nodes)
          if (startsWith(p.path, u.path)) nodes.delete(k);
        for (const [k, p] of u.nodes) nodes.set(k, p);
      }
    }
    return materialize(nodes);
  }

  held(root: number): boolean {
    return this.writes.some(
      (w) => w.root === root && w.kind === 'entry' && w.state === 'live',
    );
  }
  liveOf(tx: number): OWrite[] {
    return this.writes.filter(
      (w) => w.kind === 'entry' && w.state === 'live' && w.tx === tx,
    );
  }
  bySeq(seq: number): OWrite | undefined {
    return this.writes.find((w) => w.kind === 'entry' && w.seq === seq);
  }
  /** The paths of the units live entries answer for. */
  livePaths(root: number): Path[] {
    return this.unitsOn(root)
      .filter(
        (u) => !u.pseudo && u.state === 'live' && u.origin.kind === 'entry',
      )
      .map((u) => u.path);
  }
  /** The value of the newest live unit at exactly `path`, if any. */
  newestLiveAt(root: number, path: Path): OUnit | undefined {
    const key = pathKey(path);
    for (let i = this.writes.length - 1; i >= 0; i--) {
      const w = this.writes[i];
      if (w.root !== root || w.kind !== 'entry' || w.state !== 'live') continue;
      const u = w.units.find((x) => !x.pseudo && pathKey(x.path) === key);
      if (u) return u;
    }
    return undefined;
  }

  /** Why each exemption was taken, for the audit of the domain. */
  readonly reasons: string[] = [];
  exempt(root: number, why: string): void {
    this.reasons.push(why);
    this.exemptions++;
    this.valueExempt.add(root);
    this.provenanceExempt.add(root);
  }

  /**
   * The link the unit `y` leaves in the chain of the unit `u`. At or above `u` it stands for the
   * value there and goes with whoever answers for `y`: a live entry's link, a known one once
   * committed, none once `y` was taken back or stayed behind an undone entry. Beneath `u` (or as the
   * path of a no-change write) it only says that `y`'s own entry wrote inside, for as long as that
   * entry is live or committed. A write outside any transaction leaves its own kind.
   */
  private linkOf(y: OUnit, u: OUnit): 'live' | 'known' | 'visitor' | undefined {
    if (y.origin.kind === 'known' || y.origin.kind === 'visitor')
      return y.origin.kind;
    if (y.origin.kind !== 'entry') return undefined;
    if (!y.pseudo && startsWith(u.path, y.path)) {
      if (y.state === 'committed') return 'known';
      return y.state === 'live' ? 'live' : undefined;
    }
    if (y.origin.state === 'cleared') return 'known';
    return y.origin.state === 'live' ? 'live' : undefined;
  }

  private unitsOn(root: number): OUnit[] {
    return this.writes.flatMap((x) => (x.root === root ? x.units : []));
  }

  /** The units `w` answers for: its own, and the ones handed to it. */
  private heldBy(w: OWrite): OUnit[] {
    return this.unitsOn(w.root).filter(
      (u) => u.holder === w && u.state === 'live' && !u.pseudo,
    );
  }

  /**
   * Undo of the live entry write `w`: judge every unit it answers for, deepest first, and mark
   * what was taken back. Returns the predicted answer.
   */
  judge(w: OWrite): UndoAnswer {
    const units = this.heldBy(w).sort((a, b) => b.path.length - a.path.length);
    const answers: UnitAnswer[] = [];
    w.state = 'dead';
    for (const u of units) {
      const later = this.unitsOn(w.root).filter(
        (y) =>
          y.origin.index > u.origin.index &&
          y.holder !== w &&
          y.origin !== w &&
          overlaps(y.path, u.path) &&
          this.linkOf(y, u) !== undefined,
      );
      let p: Provenance;
      if (later.every((y) => this.linkOf(y, u) === 'visitor')) {
        const now = this.ideal(w.root);
        const parent = u.path.length ? at(now, u.path.slice(0, -1)) : {};
        const mine = this.whole.has(w.root)
          ? Object.is(now, u.mine)
          : sameValue(at(now, u.path), u.mine);
        if (isRec(parent) && mine) {
          p = 'restored';
          u.state = 'dead';
          const unseen = this.writes.some(
            (x) =>
              x.root === w.root &&
              x.index > u.origin.index &&
              (x.kind === 'visitor' || x.kind === 'invisible') &&
              x.units.some((y) => overlaps(y.path, u.path)),
          );
          if (unseen)
            this.exempt(
              w.root,
              'a consult took a unit back over an unseen write',
            );
        } else {
          p = 'kept';
          u.state = 'kept';
        }
      } else if (this.linkOf(later[0], u) === 'live') {
        p = 'transferred';
        // the heir took its `pre` after an invisible write: the hand-over writes over it
        const unseen = this.writes.some(
          (x) =>
            x.root === w.root &&
            x.index > u.origin.index &&
            x.index < later[0].origin.index &&
            x.kind === 'invisible' &&
            x.units.some((y) => overlaps(y.path, u.path)),
        );
        if (unseen)
          this.exempt(w.root, 'a hand-over across an invisible write');
        const next = later[0];
        // a link at or above the unit takes its place; one beneath it only wrote inside it
        if (!next.pseudo && startsWith(u.path, next.path)) u.state = 'dead';
        else {
          u.holder = next.origin;
          this.stats.handedOn++;
        }
      } else {
        p = 'kept';
        u.state = 'kept';
      }
      if (isRec(u.mine) || isRec(u.pre)) this.stats.recordUnits++;
      this.stats[
        p === 'restored'
          ? 'unitsRestored'
          : p === 'transferred'
            ? 'unitsTransferred'
            : 'unitsKept'
      ]++;
      answers.push({ path: pathKey(u.path), provenance: p });
    }
    if (new Set(answers.map((a) => a.provenance)).size > 1) this.stats.mixed++;
    return {
      word: strongest(answers.map((a) => a.provenance)),
      units: answers,
    };
  }

  /** A commit: the write and every unit it answers for stay. */
  commit(w: OWrite): void {
    for (const u of this.heldBy(w)) u.state = 'committed';
    w.state = 'cleared';
  }

  released(root: number, value: unknown): void {
    if (!this.valueExempt.has(root) && !this.provenanceExempt.has(root)) return;
    this.valueExempt.delete(root);
    this.provenanceExempt.delete(root);
    this.rechecked.add(root);
    const w = this.record(root, 'base', GONE, value, []);
    w.units = [
      {
        path: [],
        pre: GONE,
        mine: value,
        nodes: new Map(),
        state: 'kept',
        origin: w,
        holder: w,
      },
    ];
  }

  /** The units of committed entries that no later surviving unit overlaps: the root must hold them. */
  committedLast(root: number): OUnit[] {
    const surviving = this.writes
      .filter((w) => w.root === root)
      .flatMap((w) => w.units.filter((u) => u.state !== 'dead' && !u.pseudo));
    return surviving.filter(
      (u, i) =>
        !u.pseudo &&
        u.state === 'committed' &&
        u.origin.index >= this.baseIndex(root) &&
        !surviving.slice(i + 1).some((x) => overlaps(x.path, u.path)),
    );
  }
  private baseIndex(root: number): number {
    for (let i = this.writes.length - 1; i >= 0; i--)
      if (this.writes[i].root === root && this.writes[i].kind === 'base')
        return i;
    return -1;
  }

  /** Which surviving write a node's value comes from, for the non-vacuity counts. */
  lastKinds(root: number): Set<OWrite['kind'] | 'cleared'> {
    const last = new Map<string, OWrite>();
    for (const w of this.writes) {
      if (w.root !== root) continue;
      if (w.kind === 'base') last.clear();
      for (const u of w.units)
        if (u.state !== 'dead') for (const k of u.nodes.keys()) last.set(k, w);
    }
    const out = new Set<OWrite['kind'] | 'cleared'>();
    for (const w of last.values())
      out.add(w.kind === 'entry' && w.state === 'cleared' ? 'cleared' : w.kind);
    return out;
  }
}

// ─── traces ──────────────────────────────────────────────────────────────────────────────

export const mulberry32 = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** A fresh initial value for a store root: nested records, a `null`, a plain array, a record keyed by id. */
export const initialRoot = (root: number): unknown => ({
  a: `init:${root}`,
  b: { c: `c:${root}`, d: `d:${root}` },
  n: null,
  rows: [`r0:${root}`, `r1:${root}`],
  k: { i1: { n: `n1:${root}`, m: `m1:${root}` } },
});

/** `pick` chooses the path among the ones the root offers now; `shape` chooses what is written there. */
export interface Where {
  readonly root: number;
  readonly pick: number;
  readonly shape: number;
  /** A shaped trace names its path itself, */
  readonly at?: Path;
  /** and may name the value. */
  readonly put?: { readonly value: unknown };
  /** Aim at a held path: its parent, or a key inside it. */
  readonly near?: 'parent' | 'child';
  /** The path of the last write to this root, or a key inside it. */
  readonly last?: 'same' | 'inside';
}
export type PathStep =
  | { readonly e: 'begin'; readonly tx: number; readonly tag?: string }
  | ({ readonly e: 'set'; readonly tx: number; readonly tag?: string } & Where)
  | ({ readonly e: 'known' } & Where)
  | ({ readonly e: 'visit' } & Where)
  | ({ readonly e: 'invisible' } & Where)
  | { readonly e: 'undo'; readonly tx: number; readonly pick: number }
  | { readonly e: 'undo-removed'; readonly pick: number }
  | { readonly e: 'undo-tag'; readonly tx: number; readonly tag: string }
  | { readonly e: 'fold'; readonly inner: number; readonly outer: number }
  | { readonly e: 'clear'; readonly tx: number }
  | { readonly e: 'restore'; readonly tx: number }
  | { readonly e: 'tick' };

export interface PathGenOptions {
  readonly roots: number;
  readonly length: number;
  readonly maxOpen: number;
  readonly known: boolean;
  readonly visitors: boolean;
  readonly invisible: boolean;
  /** Outside writes may write a live unit's value again. */
  readonly aba: boolean;
  readonly folds: boolean;
  /** How many of the shapes a write may take: 3 = scalars only, `SHAPES` = all of them. */
  readonly shapes: number;
  /** The roots are not stores: each is one value. */
  readonly oneValue?: boolean;
  /** The share of writes aimed at the parent of a held path or at a key inside one. */
  readonly bias?: number;
}

export const SHAPES = 15;
/** The first of the shapes that write a value again. */
export const SAME = 12;
/** The shape that writes the value of the newest live unit at the path again. */
export const RELAND = 14;

export const PATHS_FULL: PathGenOptions = {
  roots: 2,
  length: 36,
  maxOpen: 4,
  known: true,
  visitors: true,
  invisible: true,
  aba: false,
  folds: true,
  shapes: RELAND,
};

export function genPathTrace(seed: number, opt: PathGenOptions): PathStep[] {
  const r = mulberry32(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const where = (): Where => {
    const w = {
      root: Math.floor(r() * opt.roots),
      pick: Math.floor(r() * 64),
      shape: Math.floor(r() * opt.shapes),
    };
    if (!opt.bias || r() >= opt.bias) return w;
    // a parent replaced by a non-record, a record or one of its own fields changed; or a key inside
    const parent = r() < 0.6;
    return {
      ...w,
      near: parent ? 'parent' : 'child',
      shape: parent ? [0, 3, 4, 7, 8][w.pick % 5] : w.shape % 5,
    };
  };
  const steps: PathStep[] = [];
  const open: number[] = [];
  let next = 1;
  for (let i = 0; i < opt.length; i++) {
    const x = r();
    const kinds = [
      ...(opt.known ? (['known'] as const) : []),
      ...(opt.visitors ? (['visit'] as const) : []),
      ...(opt.invisible ? (['invisible'] as const) : []),
    ];
    if (opt.bias && open.length > 1 && r() < opt.bias / 4) {
      // a held path's parent replaced by a non-record, made a record again by another transaction,
      // written into by a third writer, and the maker undone: a unit handed on with a field
      const root = Math.floor(r() * opt.roots);
      const at = { root, pick: Math.floor(r() * 64) };
      const maker = pick(open);
      steps.push(
        { e: 'set', tx: pick(open), ...at, shape: 0, near: 'parent' },
        { e: 'set', tx: maker, ...at, shape: 4, last: 'same' },
        { e: 'set', tx: pick(open), ...at, shape: 0, last: 'inside' },
        { e: 'undo', tx: maker, pick: -1 },
      );
      i += 3;
      continue;
    }
    if (open.length === 0 || (x < 0.1 && open.length < opt.maxOpen)) {
      const tag = pick(['p', 'q', undefined]);
      open.push(next);
      steps.push({ e: 'begin', tx: next++, ...(tag ? { tag } : {}) });
    } else if (x < 0.42) {
      const tag = pick(['a', 'b', undefined]);
      const w = where();
      steps.push({
        e: 'set',
        tx: pick(open),
        ...w,
        ...(r() < 0.12 ? { shape: RELAND } : {}),
        ...(tag ? { tag } : {}),
      });
    } else if (x < 0.6 && kinds.length) {
      const e = pick(kinds);
      const w = where();
      const again = e === 'known' ? r() < 0.2 : opt.aba && r() < 0.4;
      // an unseen writer that writes a value again is the stated limit: only when asked for
      const plain = e === 'known' || opt.aba ? w.shape : w.shape % SAME;
      steps.push({ e, ...w, shape: again ? RELAND : plain });
    } else if (x < 0.71) {
      steps.push({ e: 'undo', tx: pick(open), pick: Math.floor(r() * 8) });
    } else if (x < 0.75) {
      steps.push({ e: 'undo-removed', pick: Math.floor(r() * 8) });
    } else if (x < 0.8) {
      steps.push({ e: 'undo-tag', tx: pick(open), tag: pick(['a', 'b']) });
    } else if (x < 0.85 && opt.folds && open.length > 1) {
      const inner = pick(open);
      const outer = pick(open.filter((t) => t !== inner));
      open.splice(open.indexOf(inner), 1);
      steps.push({ e: 'fold', inner, outer });
    } else if (x < 0.96) {
      const tx = pick(open);
      open.splice(open.indexOf(tx), 1);
      steps.push({ e: x < 0.9 ? 'clear' : 'restore', tx });
    } else {
      steps.push({ e: 'tick' });
    }
  }
  for (const tx of open) steps.push({ e: r() < 0.5 ? 'clear' : 'restore', tx });
  return steps;
}

const POOL = ['x', 'y', 'z'];

/** The paths a root offers a write right now: every node under records, one new key per record, slots of plain arrays, one key under each `null`. */
export function offered(value: unknown): Path[] {
  const out: Path[] = [[]];
  const walk = (p: Path, v: unknown) => {
    if (p.length >= 4) return;
    if (isRec(v)) {
      for (const k of Object.keys(v).sort()) {
        out.push([...p, k]);
        walk([...p, k], v[k]);
      }
      const fresh = POOL.find((k) => !has(v, k));
      if (fresh) out.push([...p, fresh]);
    } else if (Array.isArray(v)) {
      // a store hands out a member per index: the first two slots, and the slot past the end
      for (let i = 0; i < Math.min(v.length, 2); i++) {
        out.push([...p, String(i)]);
        walk([...p, String(i)], v[i]);
      }
      out.push([...p, String(v.length)]);
    } else if (v === null) out.push([...p, 'x']);
  };
  walk([], value);
  return out;
}

/** The value a write of `shape` lands at a path that holds `cur` now. */
export function shaped(
  shape: number,
  cur: unknown,
  fresh: () => string,
  top: boolean,
  again: unknown,
): unknown {
  const record = () => ({ x: fresh(), y: fresh() });
  const scalar = () => (top ? record() : fresh());
  const keys = isRec(cur) ? Object.keys(cur).sort() : [];
  switch (shape) {
    case 3:
      return top ? record() : null;
    case 4:
      return record();
    case 5:
      return { x: fresh(), sub: { y: fresh() } };
    case 6:
      return top ? record() : [fresh(), fresh()];
    case 7: // a parent write that changes one field
      return isRec(cur) && keys.length
        ? { ...cur, [keys[0]]: fresh() }
        : scalar();
    case 8: // a parent write that drops one key
      if (!isRec(cur) || !keys.length) return top ? record() : null;
      return Object.fromEntries(
        Object.entries(cur).filter(([k]) => k !== keys[keys.length - 1]),
      );
    case 9: // a row added to a record keyed by id
      return isRec(cur)
        ? { ...cur, [`i${keys.length + 2}`]: { n: fresh(), m: fresh() } }
        : record();
    case 10: // a write through an index: the array with one slot changed
      return Array.isArray(cur) && cur.length
        ? [fresh(), ...cur.slice(1)]
        : scalar();
    case 11: // a reorder of the same length
      return Array.isArray(cur) && cur.length > 1
        ? [cur[1], cur[0], ...cur.slice(2)]
        : scalar();
    case 12: // the same value again
      return cur === GONE ? scalar() : cur;
    case 13: // an equal record, freshly built
      return isRec(cur) ? structuredClone(cur) : scalar();
    case RELAND:
      return again === GONE || (top && !isRec(again)) ? scalar() : again;
    default:
      return scalar();
  }
}

// ─── interpreter ─────────────────────────────────────────────────────────────────────────

export type PathPropertyId =
  | 'J-1'
  | 'J-2'
  | 'J-4'
  | 'J-5'
  | 'J-6'
  | 'J-7'
  | 'J-8';
const IDS: readonly PathPropertyId[] = [
  'J-1',
  'J-2',
  'J-4',
  'J-5',
  'J-6',
  'J-7',
  'J-8',
];
export type PathCounter =
  | UndoWord
  | 'releases'
  | 'exempt'
  | 'invisibleSurvivors'
  | 'visitorSurvivors'
  | 'clearedSurvivors'
  | 'heldWithKnown'
  | 'recheckedAfterRelease'
  | 'folds'
  | 'clears'
  | 'ticks'
  | 'unitsRestored'
  | 'unitsTransferred'
  | 'unitsKept'
  | 'handedOn'
  | 'recordUnits'
  | 'mixed'
  | 'manyUnits'
  | 'peakLinks'
  | 'checkedRootSteps'
  | 'exemptRootSteps'
  | 'patched'
  | 'adoptedFields'
  | 'throughArray';

export interface PathReport {
  readonly violations: Record<PathPropertyId, string[]>;
  readonly counts: Record<PathCounter, number>;
  /** Why each exemption was taken. */
  readonly exemptions: readonly string[];
}

const show = (v: unknown): string =>
  v === GONE ? '<gone>' : (JSON.stringify(v) ?? String(v));
const answerText = (a: UndoAnswer) =>
  `${a.word}[${a.units
    .map((u) => `${u.path}:${u.provenance}`)
    .sort()
    .join(' ')}]`;

export function runPathTrace(
  d: PathDriver,
  steps: readonly PathStep[],
  roots: number,
): PathReport {
  const o = new PathOracle();
  const violations = Object.fromEntries(
    IDS.map((p) => [p, [] as string[]]),
  ) as PathReport['violations'];
  const counts = {} as Record<PathCounter, number>;
  const bump = (k: PathCounter, by = 1) => (counts[k] = (counts[k] ?? 0) + by);
  const fail = (p: PathPropertyId, msg: string) => {
    if (violations[p].length < 5) violations[p].push(msg);
  };
  const all = Array.from({ length: roots }, (_, t) => t);
  for (const t of all) o.start(t, d.read(t), d.oneValue?.(t) ?? false);
  const open = new Set<number>();
  const seen = new Set<number>();
  const minted: number[] = [];
  const knownInSpan = new Set<number>();
  let n = 0;
  const fresh = (kind: string) => () => `${kind}#${++n}`;
  const mint = (s: number, where: string) => {
    if (minted.length && s <= minted[minted.length - 1])
      fail('J-6', `${where}: seq ${s} after ${minted[minted.length - 1]}`);
    minted.push(s);
  };
  let releasing: number[] = [];

  const lastPath = new Map<number, Path>();
  const resolve = (w: Where, kind: string) => {
    const value = d.read(w.root);
    const paths = d.oneValue?.(w.root) ? [[]] : offered(value);
    const heldPaths = w.near ? o.livePaths(w.root) : [];
    const aim = heldPaths.length
      ? heldPaths[w.pick % heldPaths.length]
      : undefined;
    const aimed =
      aim === undefined
        ? undefined
        : w.near === 'parent'
          ? aim.slice(0, Math.max(0, aim.length - 1 - (w.pick % 2)))
          : isRec(at(value, aim))
            ? [...aim, 'x']
            : aim;
    const before = lastPath.get(w.root);
    const repeated =
      w.last && before
        ? w.last === 'same'
          ? before
          : [...before, 'x']
        : undefined;
    const drawn =
      repeated ??
      (aimed && (aimed.length || isRec(value)) ? aimed : undefined) ??
      paths[w.pick % paths.length];
    // an array has members by slot only: a store cannot name any other key of it
    const inArray =
      drawn.length > 0 &&
      Array.isArray(storeAt(value, drawn.slice(0, -1))) &&
      !isIndex(drawn[drawn.length - 1]);
    const path = w.at ?? (inArray ? drawn.slice(0, -1) : drawn);
    lastPath.set(w.root, path);
    if (journalPath(value, path).length < path.length) bump('throughArray');
    const again = o.newestLiveAt(w.root, path);
    if (w.put) return { path, value: w.put.value };
    return {
      path,
      value: shaped(
        w.shape,
        storeAt(value, path),
        fresh(kind),
        path.length === 0,
        again ? again.mine : GONE,
      ),
    };
  };

  const undoOne = (tx: number, seq: number, where: string) => {
    const w = o.bySeq(seq);
    const live = w !== undefined && w.state === 'live';
    const predicted: UndoAnswer = live
      ? o.judge(w)
      : { word: 'removed', units: [] };
    const before = d.writes.length;
    const result = d.undo(tx, seq);
    const made = d.writes.slice(before);
    const root = w?.root ?? 0;
    if (
      !o.provenanceExempt.has(root) &&
      answerText(result) !== answerText(predicted)
    )
      fail(
        'J-2',
        `${where}: undo seq ${seq} gave ${answerText(result)}, predicted ${answerText(predicted)}`,
      );
    const wrote = made.length === 1 && made[0].root === root;
    if (result.word === 'restored' ? !wrote : made.length > 0)
      fail('J-2', `${where}: ${result.word} with ${made.length} writes`);
    if (result.units.length > 1) bump('manyUnits');
    if (live && !o.held(root)) releasing.push(root);
    bump(result.word);
  };

  /**
   * A write lands its value at its path and changes nothing else: the root is the one a store write
   * of that value at that path leaves, and every other root is the object it was.
   */
  const lands = (
    t: number,
    before: readonly unknown[],
    path: Path,
    value: unknown,
    what: string,
  ) => {
    const now = d.read(t);
    if (
      storeLands(before[t], path) &&
      !storeReads(before[t], path, value) &&
      !Object.is(storeAt(now, path), value)
    )
      fail('J-1', `${what}: ${show(value)} did not land at ${pathKey(path)}`);
    if (!sameData(now, storeWrite(before[t], path, value)))
      fail(
        'J-1',
        `${what}: at ${pathKey(path)} left root ${t} = ${show(now)}, a write of only that path leaves ${show(storeWrite(before[t], path, value))}`,
      );
    // a write that cannot land, or of the value already there, leaves the root the object it was
    if (
      path.length &&
      (!storeLands(before[t], path) || storeReads(before[t], path, value)) &&
      !Object.is(now, before[t])
    )
      fail('J-1', `${what}: a write that changes nothing replaced root ${t}`);
    for (const other of all)
      if (other !== t && !Object.is(d.read(other), before[other]))
        fail('J-1', `${what}: a write to root ${t} moved root ${other}`);
  };

  const outside = (kind: 'known' | 'visitor' | 'invisible', st: Where) => {
    const { path, value } = resolve(st, kind[0].toUpperCase());
    const t = st.root;
    const every = all.map((x) => d.read(x));
    const before = every[t];
    if (o.held(t) && kind === 'known') knownInSpan.add(t);
    if (kind === 'known') d.known(t, path, value);
    else if (kind === 'visitor') d.visit(t, path, value);
    else d.invisible(t, path, value);
    lands(t, every, path, value, `a ${kind} write`);
    o.record(t, kind, before, d.read(t), path);
  };

  steps.forEach((st, i) => {
    const where = `step ${i} (${st.e})`;
    const releasesBefore = d.releases.length;
    let ordered = true;
    releasing = [];
    if (st.e === 'begin') {
      d.begin(st.tx, st.tag);
      open.add(st.tx);
    } else if (st.e === 'set') {
      const t = st.root;
      const { path, value } = resolve(st, 'E');
      const every = all.map((x) => d.read(x));
      const before = every[t];
      if (!o.held(t)) o.frozen.set(t, before);
      d.set(st.tx, t, path, value, st.tag);
      lands(t, every, path, value, where);
      const made = d.entries(st.tx).filter((e) => !seen.has(e.seq));
      for (const e of made) {
        seen.add(e.seq);
        mint(e.seq, where);
      }
      o.record(
        t,
        'entry',
        before,
        d.read(t),
        path,
        st.tx,
        made.length === 1 ? made[0].seq : undefined,
      );
    } else if (st.e === 'known') {
      outside('known', st);
    } else if (st.e === 'visit') {
      outside('visitor', st);
    } else if (st.e === 'invisible') {
      outside('invisible', st);
    } else if (st.e === 'undo') {
      const live = d.entries(st.tx);
      // a negative pick is the newest entry
      const which = st.pick < 0 ? live.length - 1 : st.pick % live.length;
      if (live.length) undoOne(st.tx, live[which].seq, where);
    } else if (st.e === 'undo-tag') {
      const seqs = d
        .entries(st.tx)
        .filter((e) => e.tag === st.tag)
        .map((e) => e.seq)
        .reverse();
      for (const s of seqs)
        if (d.entries(st.tx).some((e) => e.seq === s)) undoOne(st.tx, s, where);
    } else if (st.e === 'undo-removed') {
      const gone = o.writes.filter(
        (w) => w.kind === 'entry' && w.state !== 'live' && w.seq !== undefined,
      );
      if (gone.length) {
        const w = gone[st.pick % gone.length];
        const values = all.map((t) => d.read(t));
        const before = d.writes.length;
        const result = d.undo(w.tx, w.seq as number);
        if (result.word !== 'removed')
          fail(
            'J-8',
            `${where}: second undo of seq ${w.seq} gave ${result.word}`,
          );
        if (d.writes.length !== before)
          fail('J-8', `${where}: second undo of seq ${w.seq} wrote`);
        if (all.some((t) => !Object.is(d.read(t), values[t])))
          fail('J-8', `${where}: a value moved`);
        bump('removed');
      }
    } else if (st.e === 'fold') {
      const union = [...d.entries(st.inner), ...d.entries(st.outer)]
        .map((e) => e.seq)
        .sort((a, b) => a - b);
      d.fold(st.inner, st.outer);
      open.delete(st.inner);
      for (const w of o.liveOf(st.inner)) w.tx = st.outer;
      const after = d.entries(st.outer).map((e) => e.seq);
      if (after.join() !== union.join() || d.entries(st.inner).length)
        fail(
          'J-4',
          `${where}: outer seqs ${after.join()} after fold, expected ${union.join()}`,
        );
      bump('folds');
    } else if (st.e === 'clear') {
      ordered = false;
      const ws = o.liveOf(st.tx);
      for (const w of ws) o.commit(w);
      d.clear(st.tx);
      open.delete(st.tx);
      for (const t of new Set(ws.map((w) => w.root)))
        if (o.held(t)) knownInSpan.add(t);
        else releasing.push(t);
      bump('clears');
    } else if (st.e === 'restore') {
      const ws = o.liveOf(st.tx).reverse();
      const predicted = ws.map((w) => {
        const a = o.judge(w);
        if (!o.held(w.root)) releasing.push(w.root);
        return a;
      });
      const before = d.writes.length;
      const res = d.restore(st.tx);
      open.delete(st.tx);
      const made = d.writes.slice(before);
      if (res.length !== ws.length || res.some((x, k) => x.seq !== ws[k].seq))
        fail(
          'J-2',
          `${where}: restore undid ${res.map((x) => x.seq).join()}, expected ${ws.map((w) => w.seq).join()}`,
        );
      res.forEach((x, k) => {
        bump(x.answer.word as PathCounter);
        const w = ws[k];
        if (
          w &&
          !o.provenanceExempt.has(w.root) &&
          answerText(x.answer) !== answerText(predicted[k])
        )
          fail(
            'J-2',
            `${where}: seq ${x.seq} gave ${answerText(x.answer)}, predicted ${answerText(predicted[k])}`,
          );
      });
      for (const t of all) {
        const wrote = made.filter((m) => m.root === t).length;
        const restored = res.filter(
          (x, k) => x.answer.word === 'restored' && ws[k]?.root === t,
        ).length;
        if (wrote !== restored)
          fail(
            'J-2',
            `${where}: root ${t} written ${wrote}×, restored ${restored}×`,
          );
      }
    } else {
      mint(d.tick(), where);
      bump('ticks');
    }

    for (const t of all) {
      const now = d.read(t);
      bump(o.valueExempt.has(t) ? 'exemptRootSteps' : 'checkedRootSteps');
      if (!o.valueExempt.has(t)) {
        const ideal = o.ideal(t);
        if (d.oneValue?.(t) ? !Object.is(now, ideal) : !sameValue(now, ideal))
          fail(
            'J-1',
            `${where}: root ${t} = ${show(now)}, ideal ${show(ideal)}`,
          );
        for (const u of o.committedLast(t))
          if (!sameValue(at(now, u.path), u.mine))
            fail(
              'J-5',
              `${where}: committed ${show(u.mine)} at ${pathKey(u.path)} of root ${t} became ${show(at(now, u.path))}`,
            );
        const kinds = o.lastKinds(t);
        if (kinds.has('invisible')) bump('invisibleSurvivors');
        if (kinds.has('visitor')) bump('visitorSurvivors');
        if (kinds.has('cleared')) bump('clearedSurvivors');
        if (o.rechecked.has(t)) bump('recheckedAfterRelease');
      }
      const held = o.held(t);
      if (d.isHeld(t) !== held)
        fail('J-7', `${where}: isHeld(${t}) = ${d.isHeld(t)}`);
      const committed = d.committedValue(t);
      if (!Object.is(committed, held ? o.frozen.get(t) : now))
        fail('J-7', `${where}: committedValue(${t}) = ${show(committed)}`);
      if (held && knownInSpan.has(t)) bump('heldWithKnown');
    }
    const expected = releasing.map((t) => `${t}:${show(d.read(t))}`);
    for (const t of releasing) {
      knownInSpan.delete(t);
      o.released(t, d.read(t));
    }
    const made = d.releases
      .slice(releasesBefore)
      .map((x) => `${x.root}:${show(x.value)}`);
    bump('releases', made.length);
    const norm = (xs: string[]) => (ordered ? xs : [...xs].sort()).join('|');
    if (norm(made) !== norm(expected))
      fail(
        'J-7',
        `${where}: releases [${made.join('|')}], expected [${expected.join('|')}]`,
      );
    for (const tx of open) {
      const seqs = d.entries(tx).map((e) => e.seq);
      if (seqs.some((s, k) => k > 0 && s <= seqs[k - 1]))
        fail('J-6', `${where}: entries(${tx}) ${seqs.join()}`);
    }
    counts.peakLinks = Math.max(counts.peakLinks ?? 0, d.retained().links);
  });
  bump('exempt', o.exemptions);
  for (const [k, v] of Object.entries(d.stats?.() ?? {}))
    bump(k as PathCounter, v);
  for (const [k, v] of Object.entries(o.stats)) bump(k as PathCounter, v);
  return { violations, counts, exemptions: o.reasons };
}
