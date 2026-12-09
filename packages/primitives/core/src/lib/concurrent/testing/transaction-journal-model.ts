/**
 * PURE MODEL of a journal and its journaled transactions: plain cells, no Angular. This is the spec
 * `createTransactionJournal` transcribes.
 *
 * A journal keeps, per target, a write chain of LIVE entries, KNOWN links (writes it was told of)
 * and VISITOR links (writes to a tracked target outside any transaction), and one seq clock. Undo
 * of one entry, provenance first: remove it; hand its `pre` to the IMMEDIATE successor when that is
 * a live entry; a live entry or a known link anywhere after it → no write (`transferred` when handed
 * over, else `kept`); only visitor links after it, or nothing → consult the value (`restored` when
 * it is still `mine`, else `kept`). Clear turns entries into known links; fold moves entries to an
 * enclosing transaction in place. A target is held while it has a live entry; its committed value
 * is its value when the hold began; the moment its last live entry leaves, it is released once.
 *
 * Variants are the killed alternatives and the neuters; `'chosen'` is the rule.
 */

export type ModelProvenance = 'restored' | 'transferred' | 'kept';

export type Variant =
  | 'chosen'
  | 'blind' // KJ-1: write `pre` unconditionally
  | 'value-only' // KJ-2: consult the value, ignore the chain
  | 'coalesce' // KJ-3: a transaction's repeated write to a target refreshes its last entry
  | 'fold-copy' // KJ-4: fold re-appends copies with fresh seqs
  | 'release-on-fold' // KJ-5: fold releases the moved targets
  | 'misreport' // J-2 neuter: a known next link reported as `restored`
  | 'no-hand-over' // J-3 neuter
  | 'fold-drops' // J-4 neuter: fold commits the inner instead of moving it
  | 'clear-drops' // J-5 neuter: clear removes entries without leaving known links
  | 'seq-per-transaction' // J-6 neuter: every transaction counts its own seqs
  | 'committed-newest' // J-7 neuter: committed value from the newest live entry
  | 'undo-again' // J-8 neuter: a removed entry is consulted and restored again
  | 'visitor-blind' // visitor links ignored (the untracked rule applied to a tracked target)
  | 'visitor-as-known' // a visitor explains the value like a known writer: no consult
  | 'committed-oldest-pre'; // committed value = the oldest live entry's `pre` (moves with a known link)

interface Entry {
  readonly seq: number;
  readonly target: number;
  pre: unknown;
  mine: unknown;
  readonly tag: unknown;
  tx: number;
  live: boolean;
}

type Link =
  | { readonly kind: 'entry'; readonly entry: Entry }
  | { readonly kind: 'known'; readonly seq: number | undefined }
  | { readonly kind: 'visitor'; readonly value: unknown };

interface Tx {
  readonly tag: unknown;
  log: Entry[];
  /** Every entry this transaction ever held, for undo by seq after it left. */
  readonly ever: Entry[];
  closed: boolean;
  count: number;
}

export class JournalLedger {
  readonly cells: { value: unknown }[];
  readonly chains: Link[][];
  readonly releases: { readonly target: number; readonly value: unknown }[] =
    [];
  readonly writes: { readonly target: number; readonly value: unknown }[] = [];
  private readonly txs = new Map<number, Tx>();
  /** The value each held target had when its hold began. */
  private readonly frozen = new Map<number, unknown>();
  private last = 0;

  constructor(
    targets: number,
    readonly variant: Variant = 'chosen',
    private readonly clock?: () => number,
    private readonly equals: (a: unknown, b: unknown) => boolean = Object.is,
  ) {
    this.cells = Array.from({ length: targets }, (_, t) => ({
      value: `init:${t}`,
    }));
    this.chains = Array.from({ length: targets }, () => []);
  }

  read(t: number): unknown {
    return this.cells[t].value;
  }
  invisible(t: number, value: unknown): void {
    this.cells[t].value = value;
  }
  /** A tracked target written outside any transaction: a visitor link while held. */
  visit(t: number, value: unknown): void {
    this.write(t, value);
    if (this.chains[t].length && this.variant !== 'visitor-blind')
      this.chains[t].push({ kind: 'visitor', value });
  }
  known(t: number, value: unknown): void {
    this.write(t, value);
    if (this.chains[t].length)
      this.chains[t].push({ kind: 'known', seq: undefined });
  }
  begin(tx: number, tag?: string): void {
    this.txs.set(tx, { tag, log: [], ever: [], closed: false, count: 0 });
  }
  tick(): number {
    return this.clock ? this.clock() : ++this.last;
  }

  set(tx: number, t: number, value: unknown, tag?: string): void {
    const txo = this.open(tx);
    const pre = this.read(t);
    this.write(t, value);
    const chain = this.chains[t];
    const tail = chain[chain.length - 1];
    if (
      this.variant === 'coalesce' &&
      tail?.kind === 'entry' &&
      tail.entry.tx === tx
    ) {
      tail.entry.mine = value;
      return;
    }
    const e: Entry = {
      seq: this.nextSeq(txo),
      target: t,
      pre,
      mine: value,
      tag: tag ?? txo.tag,
      tx,
      live: true,
    };
    txo.log.push(e);
    txo.ever.push(e);
    if (!chain.length) this.frozen.set(t, pre);
    chain.push({ kind: 'entry', entry: e });
  }

  entries(
    tx: number,
  ): readonly { seq: number; target: number; tag: unknown; pre: unknown }[] {
    return (this.txs.get(tx)?.log ?? []).map(({ seq, target, tag, pre }) => ({
      seq,
      target,
      tag,
      pre,
    }));
  }

  undo(tx: number, seq: number): ModelProvenance | 'removed' {
    const txo = this.txs.get(tx);
    const e = txo?.ever.filter((x) => x.seq === seq).pop();
    if (!e) throw new Error('journal model: unknown entry');
    if (!e.live) {
      if (
        this.variant !== 'undo-again' ||
        !this.equals(this.read(e.target), e.mine)
      )
        return 'removed';
      this.write(e.target, e.pre);
      return 'restored';
    }
    if (e.tx !== tx)
      throw new Error(
        'journal model: the entry belongs to another transaction',
      );
    return this.undoEntry(e);
  }

  restore(tx: number): readonly { seq: number; provenance: ModelProvenance }[] {
    if (this.txs.get(tx)?.closed) return []; // closing twice is a no-op
    const txo = this.open(tx);
    txo.closed = true; // closing: writes through it throw from here on
    const out = [...txo.log]
      .reverse()
      .map((e) => ({ seq: e.seq, provenance: this.undoEntry(e) }));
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
      const chain = this.chains[e.target];
      const i = this.indexOf(e);
      if (this.variant === 'clear-drops') chain.splice(i, 1);
      else chain[i] = { kind: 'known', seq: e.seq };
      touched.add(e.target);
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
        const chain = this.chains[e.target];
        chain.splice(this.indexOf(e), 1);
        e.live = false;
        const copy: Entry = {
          ...e,
          seq: this.nextSeq(into),
          tx: outer,
          live: true,
        };
        chain.push({ kind: 'entry', entry: copy });
        into.log.push(copy);
        into.ever.push(copy);
        continue;
      }
      e.tx = outer;
      into.log.push(e);
      into.ever.push(e);
    }
    into.log.sort((a, b) => a.seq - b.seq);
    if (this.variant === 'release-on-fold')
      for (const t of new Set(from.log.map((e) => e.target)))
        this.releases.push({ target: t, value: this.read(t) });
    from.log = [];
  }

  isHeld(t: number): boolean {
    return this.liveLinks(t).length > 0;
  }
  committedValue(t: number): unknown {
    const live = this.liveLinks(t);
    if (!live.length) return this.read(t);
    if (this.variant === 'committed-newest') return live[live.length - 1].pre;
    if (this.variant === 'committed-oldest-pre') return live[0].pre;
    return this.frozen.get(t);
  }

  /** The chain of `t` as text (`e<seq>` for an entry, `k<seq>` for a known link), for comparison. */
  chain(t: number): string {
    return this.chains[t]
      .map((l) =>
        l.kind === 'entry'
          ? `e${l.entry.seq}`
          : l.kind === 'known'
            ? `k${l.seq ?? ''}`
            : 'v',
      )
      .join();
  }

  // ─── the undo rule ───────────────────────────────────────────────────────────────────

  private undoEntry(e: Entry): ModelProvenance {
    const chain = this.chains[e.target];
    const index = this.indexOf(e);
    const next = chain[index + 1];
    const after = chain.slice(index + 1);
    const current = this.read(e.target);
    const consult = (): ModelProvenance => {
      if (!this.equals(current, e.mine)) return 'kept';
      this.write(e.target, e.pre);
      return 'restored';
    };
    let p: ModelProvenance;
    if (this.variant === 'blind') {
      this.write(e.target, e.pre);
      p = 'restored';
    } else if (this.variant === 'value-only') {
      p = consult();
    } else {
      const handOver = next?.kind === 'entry';
      if (handOver && this.variant !== 'no-hand-over') next.entry.pre = e.pre;
      const onlyVisitors = after.every((l) => l.kind === 'visitor');
      if (
        onlyVisitors &&
        !(after.length && this.variant === 'visitor-as-known')
      )
        p = consult();
      else if (handOver) p = 'transferred';
      else p = this.variant === 'misreport' ? 'restored' : 'kept';
    }
    e.live = false;
    chain.splice(this.indexOf(e), 1);
    const txo = this.txs.get(e.tx);
    if (txo) txo.log = txo.log.filter((x) => x !== e);
    this.settle(e.target);
    return p;
  }

  /** Drop links older than the oldest live entry; release when none is left. */
  private settle(t: number): void {
    const chain = this.chains[t];
    if (!chain.some((l) => l.kind === 'entry')) {
      this.chains[t] = [];
      this.frozen.delete(t);
      this.releases.push({ target: t, value: this.read(t) });
      return;
    }
    while (chain[0].kind !== 'entry') chain.shift();
  }

  private liveLinks(t: number): Entry[] {
    return this.chains[t].flatMap((l) => (l.kind === 'entry' ? [l.entry] : []));
  }
  private indexOf(e: Entry): number {
    return this.chains[e.target].findIndex(
      (l) => l.kind === 'entry' && l.entry === e,
    );
  }
  private write(t: number, value: unknown): void {
    this.cells[t].value = value;
    this.writes.push({ target: t, value });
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
