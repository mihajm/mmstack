/**
 * PURE MODEL of a transaction journal whose targets are a root and a path: plain values, no
 * Angular, no store. This is the spec the journal transcribes for store members.
 *
 * A root holds a value; a write names a path in it. The write's UNITS are found by walking the old
 * and the new root together: into records, stopping where the two differ and are not both
 * records. Each unit is one line in the chain of its path. A write also leaves a link in every
 * held chain whose path lies above or beneath one of its units: beneath, a FIELD of that unit
 * (the value there before and after); above, a link that says only "this entry wrote inside".
 *
 * Undo of an entry judges each unit it answers for, deepest first, by the rule of the journal
 * without paths, on that unit's own chain: hand its `pre` to the next link when that is a live
 * line; a live line or a known link after it means no write; only visitors or nothing means the
 * value is consulted. When the next link is a live "wrote inside" link, the unit itself passes to
 * that entry. Everything an undo takes back lands in one write of the root.
 *
 * Variants are the killed alternatives and the neuters; `'chosen'` is the rule.
 */
import {
  GONE,
  pathKey,
  type Path,
  type PathDriver,
  type PathEntryView,
  type Provenance,
  type Retained,
  type UndoAnswer,
  type UnitAnswer,
} from './transaction-journal-paths-oracle';

export type PathVariant =
  | 'chosen'
  // the journal's own rule, re-read per unit
  | 'blind' // write `pre` unconditionally
  | 'value-only' // consult the value, ignore the chain
  | 'misreport' // a known next link reported as `restored`
  | 'no-hand-over'
  | 'clear-drops' // clear removes lines without leaving known links
  | 'fold-copy' // fold re-appends copies with fresh seqs
  | 'fold-drops' // fold commits the inner instead of moving it
  | 'release-on-fold'
  | 'seq-per-transaction'
  | 'committed-live' // committed value = the live value
  | 'undo-again' // a removed entry is consulted and restored again
  | 'visitor-blind' // visitor writes leave no link
  | 'coalesce' // a transaction's repeated write to the same units refreshes its last entry
  // the alternatives for paths
  | 'chain-per-member' // a write is one line at the path it named; no link across paths
  | 'root-only' // a write is one line at the root
  | 'whole-at-named' // the rule as first stated: one line at the named path, overlap by prefix
  | 'release-per-path' // a release whenever one path's last line leaves
  | 'array-by-index' // a plain array is walked by position
  | 'fieldwise' // a created record is walked and taken back field by field
  | 'no-named-unit' // a write that changes nothing leaves no line
  | 'no-overlap' // no link across paths
  | 'reference-consult' // a record still holds `mine` only when it is the same object
  | 'no-parent-check' // a unit is written back whatever its parent is now
  | 'no-patch' // a field does not write its `pre` into the unit that is taken back
  | 'deep-fields-first' // the fields of a unit taken back are written deepest first
  | 'no-rebase' // a unit that is handed a `pre` keeps the old values of its fields
  | 'adopt-drops-fields' // a unit handed to an entry that wrote inside it leaves its fields behind
  | 'adopt-keeps-inside' // the heir's own "wrote inside" link stays after it took the unit
  | 'adopt-fields-stay' // the unit changes owner, its fields stay with the entry that is undone
  | 'no-field-hand-over' // a field does not hand its `pre` to the line after it
  | 'shallow-units-first' // an undo judges its units outermost first
  | 'walk-plain' // a root that is not a store is walked like one
  | 'array-member-dropped' // a write through an index of a plain array names nothing
  | 'record-delta' // a write of a record is only its changes: no equal value for the held fields it left alone
  | 'equal-write-copies' // a member write of the value already there copies the root
  | 'proto-is-a-key' // a member write named `__proto__` lands as an own key
  | 'no-merge-on-leave' // visitor links are not merged when the line between them leaves
  | 'keep-visitors' // every visitor write is a link (must change no result)
  | 'visitor-before-firm'; // a visitor link is merged into an earlier one across firm links

interface Line {
  /** `unit`: a unit of a write. `field`: the value at a held path beneath a unit. `inside`: its entry wrote beneath this path. */
  kind: 'unit' | 'field' | 'inside';
  /** The entry that answers for it now. */
  entry: Entry;
  readonly path: Path;
  readonly key: string;
  pre: unknown;
  mine: unknown;
  /** A unit's fields. */
  readonly fields: Line[];
}

type Link =
  | { readonly kind: 'line'; readonly line: Line }
  | { readonly kind: 'known'; readonly seq: number | undefined }
  | { readonly kind: 'visitor' };

interface Chain {
  readonly path: Path;
  links: Link[];
}

interface Entry {
  readonly seq: number;
  readonly root: number;
  readonly path: Path;
  readonly tag: unknown;
  tx: number;
  live: boolean;
  lines: Line[];
  /** Its first unit as written, for the neuter that undoes a removed entry again. */
  first?: Unit;
}

interface Tx {
  readonly tag: unknown;
  log: Entry[];
  readonly ever: Entry[];
  closed: boolean;
  count: number;
}

interface Unit {
  readonly path: Path;
  readonly pre: unknown;
  readonly mine: unknown;
}

/** A slot of an array as a store key: digits in canonical form. */
const INDEX = /^(0|[1-9]\d*)$/;

const startsWith = (p: Path, prefix: Path) =>
  prefix.length <= p.length && prefix.every((k, i) => p[i] === k);

export class PathLedger implements PathDriver {
  readonly cells: { value: unknown }[];
  readonly chains: Map<string, Chain>[];
  readonly releases: { readonly root: number; readonly value: unknown }[] = [];
  readonly writes: { readonly root: number; readonly value: unknown }[] = [];
  /** Fields written into a unit that was taken back. */
  patched = 0;
  /** Fields that passed, with their unit, to an entry that wrote inside it. */
  adoptedFields = 0;
  private readonly txs = new Map<number, Tx>();
  private readonly frozen = new Map<number, unknown>();
  private readonly liveEntries: number[];
  private last = 0;

  constructor(
    roots: number,
    initial: (root: number) => unknown,
    readonly variant: PathVariant = 'chosen',
    private readonly clock?: () => number,
    private readonly equals: (a: unknown, b: unknown) => boolean = Object.is,
    /** Roots that are not a store's: one value each, never walked. */
    private readonly plain: (root: number) => boolean = () => false,
  ) {
    this.cells = Array.from({ length: roots }, (_, t) => ({
      value: initial(t),
    }));
    this.chains = Array.from({ length: roots }, () => new Map());
    this.liveEntries = Array.from({ length: roots }, () => 0);
  }

  // ─── values ──────────────────────────────────────────────────────────────────────────

  /** What the walk goes into: a plain record (and, for the killed alternative, a plain array). */
  private isBranch(v: unknown): v is Record<string, unknown> {
    if (v === null || typeof v !== 'object') return false;
    if (Array.isArray(v)) return this.variant === 'array-by-index';
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  }
  private child(v: unknown, k: string): unknown {
    return this.isBranch(v) && Object.hasOwn(v, k) ? v[k] : GONE;
  }
  private at(v: unknown, p: Path): unknown {
    return p.reduce<unknown>((x, k) => this.child(x, k), v);
  }
  /** The value held at `k`: a record's key, or a slot of a plain array. */
  private slot(v: unknown, k: string): unknown {
    if (Array.isArray(v) && !this.isBranch(v))
      return INDEX.test(k) && +k < v.length ? v[+k] : GONE;
    return this.child(v, k);
  }
  /** What a store reads at `k`: `__proto__` is no store key, so it reads nothing there. */
  private member(v: unknown, k: string): unknown {
    if (k === '__proto__' && this.variant !== 'proto-is-a-key') return GONE;
    return this.slot(v, k);
  }
  private rawAt(v: unknown, p: Path): unknown {
    return p.reduce<unknown>((x, k) => this.member(x, k), v);
  }
  /** Whether a store can write `k` of `parent`: a key of a record other than `__proto__`, a slot of a plain array up to its end. */
  private accepts(parent: unknown, k: string): boolean {
    if (k === '__proto__' && this.variant !== 'proto-is-a-key') return false;
    if (this.isBranch(parent)) return true;
    return Array.isArray(parent) && INDEX.test(k) && +k <= parent.length;
  }
  /**
   * The path the journal keeps for a store path: it stops at the first plain array on the way. A
   * member inside a plain array is addressed as the array.
   */
  private cut(v: unknown, p: Path): Path {
    if (this.variant === 'array-by-index') return p;
    if (Array.isArray(v)) return [];
    let x = v;
    for (let i = 0; i < p.length; i++) {
      x = this.member(x, p[i]);
      if (Array.isArray(x)) return p.slice(0, i + 1);
    }
    return p;
  }
  /** `v` with `value` at `p`, copied along the way; `GONE` removes the key. */
  private put(v: unknown, p: Path, value: unknown): unknown {
    if (!p.length) return value;
    const [k, ...rest] = p;
    const copy = (Array.isArray(v) ? [...v] : { ...(v as object) }) as Record<
      string,
      unknown
    >;
    const next = this.put(this.slot(v, k), rest, value);
    if (next === GONE) delete copy[k];
    // an own data property whatever the key is called: a record written whole may hold `__proto__`
    else
      Object.defineProperty(copy, k, {
        value: next,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    return copy;
  }
  /** The write a store makes: dropped when the parent of the path is neither a record nor a plain array. */
  private setIn(v: unknown, p: Path, value: unknown): unknown {
    if (!p.length) return value;
    if (!this.accepts(this.rawAt(v, p.slice(0, -1)), p[p.length - 1])) return v;
    // a member's signal does not notify for the value it reads (`undefined` where the key is
    // missing): the root stays the object it was
    const reads = this.rawAt(v, p);
    if (
      Object.is(reads === GONE ? undefined : reads, value) &&
      this.variant !== 'equal-write-copies'
    )
      return v;
    return this.put(v, p, value);
  }
  /** Whether the root still holds `mine`: records by structure, anything else by `equals`. */
  private same(a: unknown, b: unknown): boolean {
    if (a === GONE || b === GONE) return a === b;
    if (this.variant === 'reference-consult') return this.equals(a, b);
    if (!this.isBranch(a) || !this.isBranch(b)) return this.equals(a, b);
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((k) => Object.hasOwn(b, k) && this.same(a[k], b[k]))
    );
  }

  /**
   * The units of a write that turned `before` into `after`, having named `named`. `inside` is
   * true for a write that changed nothing in a record: it wrote an equal value to each held leaf at
   * or beneath the path it named, and only "wrote inside" everywhere else it reaches.
   */
  private plan(
    root: number,
    before: unknown,
    after: unknown,
    full: Path,
  ): { units: Unit[]; inside: boolean } {
    const named = this.cut(before, full);
    const whole = (path: Path): Unit => ({
      path,
      pre: this.at(before, path),
      mine: this.at(after, path),
    });
    if (
      this.variant === 'chain-per-member' ||
      this.variant === 'whole-at-named'
    )
      return { units: [whole(named)], inside: false };
    if (
      this.variant === 'root-only' ||
      (this.plain(root) && this.variant !== 'walk-plain')
    )
      return { units: [whole([])], inside: false };
    const units: Unit[] = [];
    const walk = (path: Path, b: unknown, a: unknown) => {
      if (Object.is(b, a)) return;
      const into =
        this.variant === 'fieldwise'
          ? this.isBranch(b) || this.isBranch(a)
          : this.isBranch(b) && this.isBranch(a);
      if (!into) return void units.push({ path, pre: b, mine: a });
      const keys = new Set([
        ...(this.isBranch(b) ? Object.keys(b) : []),
        ...(this.isBranch(a) ? Object.keys(a) : []),
      ]);
      for (const k of keys)
        walk([...path, k], this.child(b, k), this.child(a, k));
    };
    walk([], before, after);
    if (this.variant === 'no-named-unit') return { units, inside: false };
    // a write under something that holds no members was dropped: it names no value
    if (
      full.length &&
      !this.accepts(this.rawAt(after, full.slice(0, -1)), full[full.length - 1])
    )
      return { units, inside: false };
    if (this.variant === 'array-member-dropped' && named.length < full.length)
      return { units, inside: false };
    const overlap = (p: Path) =>
      units.some((u) => startsWith(u.path, p) || startsWith(p, u.path));
    const here = whole(named);
    if (!this.isBranch(here.pre) || !this.isBranch(here.mine)) {
      // not a record on both sides: the walk stopped at or above it, or nothing changed there
      if (!overlap(named)) units.push(here);
      return { units, inside: false };
    }
    // a record was named: an equal value for every held leaf in it that the write did not change
    const leaves = [...this.chains[root].values()]
      .filter(
        (c) =>
          startsWith(c.path, named) &&
          c.links.some((l) => l.kind === 'line' && l.line.kind === 'unit') &&
          !this.isBranch(this.at(after, c.path)) &&
          // only where a value can stand: a held path under something that is no record now is not written
          this.isBranch(this.at(after, c.path.slice(0, -1))),
      )
      .sort((x, y) => x.path.length - y.path.length);
    if (this.variant === 'record-delta') return { units, inside: false };
    for (const c of leaves) if (!overlap(c.path)) units.push(whole(c.path));
    return { units, inside: true };
  }

  // ─── writes ──────────────────────────────────────────────────────────────────────────

  read(root: number): unknown {
    return this.cells[root].value;
  }
  invisible(root: number, path: Path, value: unknown): void {
    this.cells[root].value = this.setIn(this.read(root), path, value);
  }
  visit(root: number, path: Path, value: unknown): void {
    this.land(root, path, value, { kind: 'visitor' });
  }
  known(root: number, path: Path, value: unknown): void {
    this.land(root, path, value, { kind: 'known', seq: undefined });
  }
  begin(tx: number, tag?: string): void {
    if (this.txs.get(tx)?.closed === false)
      throw new Error('journal model: the transaction is open');
    this.txs.set(tx, { tag, log: [], ever: [], closed: false, count: 0 });
  }
  tick(): number {
    return this.clock ? this.clock() : ++this.last;
  }

  set(
    tx: number,
    root: number,
    path: Path,
    value: unknown,
    tag?: string,
  ): void {
    const txo = this.open(tx);
    const before = this.read(root);
    const after = this.setIn(before, path, value);
    const { units, inside } = this.plan(root, before, after, path);
    const chains = this.chains[root];
    if (this.variant === 'coalesce' && units.length) {
      const tails = units.map((u) => {
        const links = chains.get(pathKey(u.path))?.links ?? [];
        const tail = links[links.length - 1];
        return tail?.kind === 'line' &&
          tail.line.kind === 'unit' &&
          tail.line.entry.tx === tx
          ? tail.line
          : undefined;
      });
      if (tails.every((t) => t !== undefined)) {
        this.write(root, after);
        units.forEach((u, i) => ((tails[i] as Line).mine = u.mine));
        return;
      }
    }
    const e: Entry = {
      seq: this.nextSeq(txo),
      root,
      path,
      tag: tag ?? txo.tag,
      tx,
      live: true,
      lines: [],
    };
    e.first = units[0];
    this.write(root, after);
    txo.log.push(e);
    txo.ever.push(e);
    if (!this.liveEntries[root]++) this.frozen.set(root, before);
    const held = [...chains.values()];
    const mine = units.map((u) => {
      const line: Line = {
        kind: 'unit',
        entry: e,
        path: u.path,
        key: pathKey(u.path),
        pre: u.pre,
        mine: u.mine,
        fields: [],
      };
      e.lines.push(line);
      return line;
    });
    for (const chain of this.overlapped(
      held,
      units,
      inside ? path : undefined,
    )) {
      const above = mine.find((u) => startsWith(chain.path, u.path));
      const line: Line = {
        kind: above ? 'field' : 'inside',
        entry: e,
        path: chain.path,
        key: pathKey(chain.path),
        pre: above ? this.at(before, chain.path) : undefined,
        mine: above ? this.at(after, chain.path) : undefined,
        fields: [],
      };
      above?.fields.push(line);
      e.lines.push(line);
      chain.links.push({ kind: 'line', line });
    }
    for (const line of mine)
      this.chainAt(root, line.path).links.push({ kind: 'line', line });
  }

  /** A write outside any transaction that the journal sees: a link in every held chain it overlaps. */
  private land(
    root: number,
    path: Path,
    value: unknown,
    link: Link & { kind: 'known' | 'visitor' },
  ): void {
    const before = this.read(root);
    const after = this.setIn(before, path, value);
    this.write(root, after);
    if (link.kind === 'visitor' && this.variant === 'visitor-blind') return;
    const { units, inside } = this.plan(root, before, after, path);
    const held = [...this.chains[root].values()];
    const reached = [
      ...held.filter((c) =>
        units.some((u) => pathKey(u.path) === pathKey(c.path)),
      ),
      ...this.overlapped(held, units, inside ? path : undefined),
    ];
    for (const chain of reached) {
      const tail = chain.links[chain.links.length - 1];
      if (link.kind !== 'visitor' || this.variant === 'keep-visitors') {
        chain.links.push(link);
      } else if (this.variant === 'visitor-before-firm') {
        if (!chain.links.some((l) => l.kind === 'visitor'))
          chain.links.push(link);
      } else if (tail.kind !== 'visitor') chain.links.push(link);
    }
  }

  /** The held chains above or beneath a unit (or the path a no-change write named), not at a unit. */
  private overlapped(
    held: readonly Chain[],
    units: readonly Unit[],
    named?: Path,
  ): Chain[] {
    if (this.variant === 'no-overlap' || this.variant === 'chain-per-member')
      return [];
    const reach = named
      ? [...units.map((u) => u.path), named]
      : units.map((u) => u.path);
    return held.filter(
      (c) =>
        !units.some((u) => pathKey(u.path) === pathKey(c.path)) &&
        reach.some((p) => startsWith(p, c.path) || startsWith(c.path, p)),
    );
  }

  // ─── reading the journal ─────────────────────────────────────────────────────────────

  entries(tx: number): readonly PathEntryView[] {
    return (this.txs.get(tx)?.log ?? []).map(({ seq, root, path, tag }) => ({
      seq,
      root,
      path,
      tag,
    }));
  }
  /** The `pre` of the entry's unit at the path it named, when it has one there. */
  preOf(tx: number, seq: number): unknown {
    const e = this.txs.get(tx)?.log.find((x) => x.seq === seq);
    return e?.lines.find((l) => l.kind === 'unit' && l.key === pathKey(e.path))
      ?.pre;
  }
  oneValue(root: number): boolean {
    return this.plain(root);
  }
  isHeld(root: number): boolean {
    return this.liveEntries[root] > 0;
  }
  committedValue(root: number): unknown {
    if (!this.isHeld(root) || this.variant === 'committed-live')
      return this.read(root);
    return this.frozen.get(root);
  }
  /** One chain as text: `e` a unit, `f` a field, `i` a wrote-inside link, `k` known, `v` visitor. */
  chain(root: number, path: Path): string {
    return (this.chains[root].get(pathKey(path))?.links ?? [])
      .map((l) =>
        l.kind === 'line'
          ? `${l.line.kind === 'unit' ? 'e' : l.line.kind[0]}${l.line.entry.seq}`
          : l.kind === 'known'
            ? `k${l.seq ?? ''}`
            : 'v',
      )
      .join();
  }
  chainPaths(root: number): string[] {
    return [...this.chains[root].keys()].sort();
  }
  stats(): { patched: number; adoptedFields: number } {
    return { patched: this.patched, adoptedFields: this.adoptedFields };
  }
  retained(): Retained {
    const all = this.chains.flatMap((m) => [...m.values()]);
    const links = all.flatMap((c) => c.links);
    return {
      chains: all.length,
      links: links.length,
      visitorLinks: links.filter((l) => l.kind === 'visitor').length,
      frozen: this.frozen.size,
      entries: this.liveEntries.reduce((a, b) => a + b, 0),
    };
  }

  // ─── undo, restore, clear, fold ──────────────────────────────────────────────────────

  undo(tx: number, seq: number): UndoAnswer {
    const txo = this.txs.get(tx);
    const e = txo?.ever.filter((x) => x.seq === seq).pop();
    if (!e) throw new Error('journal model: unknown entry');
    if (!e.live) {
      const u = e.first;
      if (
        this.variant !== 'undo-again' ||
        !u ||
        !this.same(this.at(this.read(e.root), u.path), u.mine)
      )
        return { word: 'removed', units: [] };
      this.write(e.root, this.put(this.read(e.root), u.path, u.pre));
      return { word: 'restored', units: [] };
    }
    if (e.tx !== tx)
      throw new Error(
        'journal model: the entry belongs to another transaction',
      );
    return this.undoEntry(e);
  }

  restore(tx: number): readonly { seq: number; answer: UndoAnswer }[] {
    if (this.txs.get(tx)?.closed) return [];
    const txo = this.open(tx);
    txo.closed = true;
    const out = [...txo.log]
      .reverse()
      .map((e) => ({ seq: e.seq, answer: this.undoEntry(e) }));
    txo.log = [];
    return out;
  }

  clear(tx: number): void {
    if (this.txs.get(tx)?.closed) return;
    const txo = this.open(tx);
    txo.closed = true;
    const touched = new Set<number>();
    for (const e of txo.log) {
      e.live = false;
      for (const line of e.lines) {
        const chain = this.chains[e.root].get(line.key) as Chain;
        const i = chain.links.findIndex(
          (l) => l.kind === 'line' && l.line === line,
        );
        if (this.variant === 'clear-drops') chain.links.splice(i, 1);
        else chain.links[i] = { kind: 'known', seq: e.seq };
      }
      e.lines = [];
      this.liveEntries[e.root]--;
      touched.add(e.root);
    }
    txo.log = [];
    for (const t of touched) this.settle(t);
  }

  fold(inner: number, outer: number): void {
    const from = this.open(inner);
    const into = this.open(outer);
    if (from === into) throw new Error('journal model: fold into itself');
    if (this.variant === 'fold-drops') return this.clear(inner);
    from.closed = true;
    for (const e of from.log) {
      if (this.variant === 'fold-copy') {
        const copy: Entry = { ...e, seq: this.nextSeq(into), tx: outer };
        e.live = false;
        for (const line of e.lines) {
          const links = (this.chains[e.root].get(line.key) as Chain).links;
          links.push(
            ...links.splice(
              links.findIndex((l) => l.kind === 'line' && l.line === line),
              1,
            ),
          );
          line.entry = copy;
        }
        into.log.push(copy);
        into.ever.push(copy);
        continue;
      }
      e.tx = outer;
      into.log.push(e);
      into.ever.push(e);
    }
    // the outer answers for every entry the inner ever held: one already undone is `removed` there too
    for (const e of from.ever) if (!into.ever.includes(e)) into.ever.push(e);
    into.log.sort((a, b) => a.seq - b.seq);
    if (this.variant === 'release-on-fold')
      for (const t of new Set(from.log.map((e) => e.root)))
        this.releases.push({ root: t, value: this.read(t) });
    from.log = [];
  }

  // ─── the undo rule ───────────────────────────────────────────────────────────────────

  private undoEntry(e: Entry): UndoAnswer {
    const chains = this.chains[e.root];
    let value = this.read(e.root);
    let wrote = false;
    const answers: UnitAnswer[] = [];
    const leave = (line: Line) => {
      const links = (chains.get(line.key) as Chain).links;
      const i = links.findIndex((l) => l.kind === 'line' && l.line === line);
      links.splice(i, 1);
      // two visitor links that now stand in a row are one
      if (
        links[i - 1]?.kind === 'visitor' &&
        links[i]?.kind === 'visitor' &&
        this.variant !== 'keep-visitors' &&
        this.variant !== 'no-merge-on-leave'
      )
        links.splice(i, 1);
    };
    const after = (line: Line): Link[] => {
      const links = (chains.get(line.key) as Chain).links;
      return links.slice(
        links.findIndex((l) => l.kind === 'line' && l.line === line) + 1,
      );
    };
    /** Write `u.pre` back, and into it the `pre` of each of its fields. */
    const takeBack = (u: Line) => {
      value = this.put(value, u.path, u.pre);
      if (this.variant === 'no-patch') return;
      // outer fields first: an inner one needs its parent back before it can be written
      const by = this.variant === 'deep-fields-first' ? -1 : 1;
      const fields = [...u.fields].sort(
        (x, y) => by * (x.path.length - y.path.length),
      );
      for (const f of fields) {
        if (!this.isBranch(this.at(value, f.path.slice(0, -1)))) continue;
        if (this.same(this.at(value, f.path), f.pre)) continue;
        value = this.put(value, f.path, f.pre);
        this.patched++;
      }
    };
    /**
     * Hand `pre` to the line `to`. What its entry holds beneath that path was read from the value
     * `to` had before: it is read from the handed value again (a finer `pre` then comes from the
     * fields of the line that hands over, right after).
     */
    const handOver = (to: Line, pre: unknown) => {
      to.pre = pre;
      if (this.variant === 'no-rebase') return;
      const unit =
        to.kind === 'unit'
          ? to
          : to.entry.lines.find((l) => l.fields.includes(to));
      for (const f of unit?.fields ?? [])
        if (f !== to && startsWith(f.path, to.path))
          f.pre = this.at(pre, f.path.slice(to.path.length));
    };
    const consult = (u: Line): Provenance => {
      const under =
        !u.path.length ||
        this.variant === 'no-parent-check' ||
        this.isBranch(this.at(value, u.path.slice(0, -1)));
      const mine =
        this.plain(e.root) && this.variant !== 'walk-plain'
          ? this.equals(value, u.mine)
          : this.same(this.at(value, u.path), u.mine);
      if (!under || !mine) return 'kept';
      takeBack(u);
      wrote = true;
      return 'restored';
    };

    const units = e.lines
      .filter((l) => l.kind === 'unit')
      .sort(
        (a, b) =>
          (this.variant === 'shallow-units-first' ? -1 : 1) *
          (b.path.length - a.path.length),
      );
    for (const u of units) {
      const rest = after(u);
      const next = rest[0];
      const heir = next?.kind === 'line' ? next.line : undefined;
      let p: Provenance;
      if (this.variant === 'blind') {
        takeBack(u);
        wrote = true;
        p = 'restored';
      } else if (this.variant === 'value-only') {
        p = consult(u);
      } else if (rest.every((l) => l.kind === 'visitor')) {
        p = consult(u);
      } else if (heir) {
        p = 'transferred';
        if (this.variant === 'no-hand-over') {
          // the next line keeps its own `pre`
        } else if (heir.kind === 'inside') {
          // the entry that wrote inside this unit answers for it from now on
          if (this.variant !== 'adopt-keeps-inside') {
            const links = (chains.get(u.key) as Chain).links;
            links.splice(links.indexOf(next), 1);
            heir.entry.lines = heir.entry.lines.filter((l) => l !== heir);
          }
          if (this.variant === 'adopt-drops-fields') {
            for (const f of u.fields) leave(f);
            u.fields.length = 0;
          } else this.adoptedFields += u.fields.length;
          const moved =
            this.variant === 'adopt-fields-stay' ? [u] : [u, ...u.fields];
          for (const line of moved) {
            line.entry = heir.entry;
            heir.entry.lines.push(line);
          }
          answers.push({ path: u.key, provenance: p });
          continue;
        } else handOver(heir, u.pre);
      } else p = this.variant === 'misreport' ? 'restored' : 'kept';
      // a field hands its `pre` on like any line; it is never consulted by itself
      for (const f of u.fields) {
        const n = after(f)[0];
        if (
          n?.kind === 'line' &&
          n.line.kind !== 'inside' &&
          this.variant !== 'no-hand-over' &&
          this.variant !== 'no-field-hand-over'
        )
          handOver(n.line, f.pre);
        leave(f);
      }
      leave(u);
      answers.push({ path: u.key, provenance: p });
    }
    for (const line of e.lines) if (line.kind === 'inside') leave(line);
    e.lines = [];
    e.live = false;
    const txo = this.txs.get(e.tx);
    if (txo) txo.log = txo.log.filter((x) => x !== e);
    if (wrote) this.write(e.root, value);
    this.liveEntries[e.root]--;
    this.settle(e.root);
    const ps = answers.map((a) => a.provenance);
    return {
      word: ps.includes('restored')
        ? 'restored'
        : ps.includes('transferred')
          ? 'transferred'
          : 'kept',
      units: answers,
    };
  }

  /** Drop what lies before each chain's oldest unit or field; release the root when no entry is left. */
  private settle(root: number): void {
    const chains = this.chains[root];
    for (const [key, chain] of chains) {
      const first = chain.links.findIndex(
        (l) => l.kind === 'line' && l.line.kind !== 'inside',
      );
      if (first < 0) {
        for (const l of chain.links)
          if (l.kind === 'line')
            l.line.entry.lines = l.line.entry.lines.filter((x) => x !== l.line);
        chains.delete(key);
        if (this.variant === 'release-per-path')
          this.releases.push({ root, value: this.read(root) });
      } else {
        for (const l of chain.links.slice(0, first))
          if (l.kind === 'line')
            l.line.entry.lines = l.line.entry.lines.filter((x) => x !== l.line);
        chain.links = chain.links.slice(first);
      }
    }
    if (this.liveEntries[root] > 0) return;
    this.frozen.delete(root);
    if (this.variant !== 'release-per-path')
      this.releases.push({ root, value: this.read(root) });
  }

  private chainAt(root: number, path: Path): Chain {
    const key = pathKey(path);
    let chain = this.chains[root].get(key);
    if (!chain) this.chains[root].set(key, (chain = { path, links: [] }));
    return chain;
  }
  private write(root: number, value: unknown): void {
    this.cells[root].value = value;
    this.writes.push({ root, value });
  }
  private open(tx: number): Tx {
    const txo = this.txs.get(tx);
    if (!txo) throw new Error('journal model: unknown transaction');
    if (txo.closed) throw new Error('journal model: the transaction is closed');
    return txo;
  }
  private nextSeq(txo: Tx): number {
    if (this.variant === 'seq-per-transaction') return ++txo.count;
    const s = this.clock ? this.clock() : this.last + 1;
    if (s <= this.last)
      throw new Error('journal model: the clock went backwards');
    return (this.last = s);
  }
}
