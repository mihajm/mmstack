/**
 * ORACLE + generators for journaled transactions. Written from the prose semantics, never from
 * the ledger or the primitive it judges.
 *
 * The oracle keeps its own trace of writes: an ENTRY write (live, dead once undone, cleared once
 * committed out), a KNOWN write (the journal was told), a VISITOR write (a tracked target written
 * outside any transaction), or an INVISIBLE write (the journal never saw it). From that trace alone:
 *  - Ideal value of a target: the value of its last surviving write (dead entry writes do not
 *    survive), else its initial value.
 *  - Provenance of undoing a live entry write w: take the surviving writes after w that leave a link
 *    (live or cleared entries, known and visitor writes). None, or only visitors → the value is
 *    consulted: `restored` when the ideal value is still w's, else `kept`. Otherwise the first of them
 *    is a live entry → `transferred`, anything else → `kept`.
 *  - A target is held while it has a live entry write. Its committed value is its value when the
 *    hold began. Releases happen in walk order (newest first) for undo and restore.
 *
 * ADMITTED DOMAIN — what this oracle establishes, and what it does not:
 *  - It CHOOSES two readings of the prose and judges against them: "last surviving write" as the
 *    right value, and the frozen hold-start value as the committed value. It is a judge of those
 *    readings, not of every sentence of the prose.
 *  - Value (J-1, J-5) and provenance (J-2) checks skip a target, until its next release, once an
 *    invisible write landed inside a hold span and an entry write followed in that span (the
 *    hand-over then overwrites the invisible value: the untracked limit), or an invisible or visitor
 *    write re-landed a live entry's value (ABA: the consult restores over it, and later consults see
 *    the restored value). At the release the oracle takes the live value as a fresh base, so later
 *    spans are checked again.
 *  - The `restored` write is checked against the `pre` the driver lists for the entry just before
 *    the undo; that `pre` is the driver's, not the oracle's. Independently of it, the value after
 *    the undo is checked against the ideal (J-1).
 *  - Agreement of the ledger and the real journal on everything else (chains, entry `pre`s, the
 *    order inside `clear`) is established by the lockstep comparison, not by this oracle.
 */

export type Provenance = 'restored' | 'transferred' | 'kept';
export type UndoResult = Provenance | 'removed';
export interface EntryView {
  readonly seq: number;
  readonly target: number;
  readonly tag: unknown;
  readonly pre: unknown;
}

/** The operations a trace drives. Targets are indices; transactions are numbers. */
export interface JournalDriver {
  read(target: number): unknown;
  /** A write the journal never sees. */
  invisible(target: number, value: unknown): void;
  /** A tracked target written outside any transaction: a visitor link. */
  visit(target: number, value: unknown): void;
  /** `journal.write`: a live write the journal is told of. */
  known(target: number, value: unknown): void;
  begin(tx: number, tag?: string): void;
  set(tx: number, target: number, value: unknown, tag?: string): void;
  /** The live entries of `tx`, as the journal lists them. */
  entries(tx: number): readonly EntryView[];
  undo(tx: number, seq: number): UndoResult;
  restore(
    tx: number,
  ): readonly { readonly seq: number; readonly provenance: Provenance }[];
  clear(tx: number): void;
  fold(inner: number, outer: number): void;
  isHeld(target: number): boolean;
  committedValue(target: number): unknown;
  /** One reading of the clock by an outside caller. */
  tick(): number;
  /** Every release so far, in order. */
  readonly releases: readonly {
    readonly target: number;
    readonly value: unknown;
  }[];
  /** Every write made to a target through the journal or a tracked target, in order. */
  readonly writes: readonly {
    readonly target: number;
    readonly value: unknown;
  }[];
}

export const initialValue = (target: number): string => `init:${target}`;

export const mulberry32 = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// ─── traces ──────────────────────────────────────────────────────────────────────────────

/** `aba`: write the value of the target's newest live entry again (an equal value, a new write). */
export type Step =
  | { readonly e: 'begin'; readonly tx: number; readonly tag?: string }
  | {
      readonly e: 'set';
      readonly tx: number;
      readonly target: number;
      readonly tag?: string;
      readonly aba?: boolean;
    }
  | { readonly e: 'known'; readonly target: number; readonly aba?: boolean }
  | { readonly e: 'visit'; readonly target: number; readonly aba?: boolean }
  | { readonly e: 'invisible'; readonly target: number; readonly aba?: boolean }
  | { readonly e: 'undo'; readonly tx: number; readonly pick: number }
  | { readonly e: 'undo-removed'; readonly pick: number }
  | { readonly e: 'undo-tag'; readonly tx: number; readonly tag: string }
  | { readonly e: 'fold'; readonly inner: number; readonly outer: number }
  | { readonly e: 'clear'; readonly tx: number }
  | { readonly e: 'restore'; readonly tx: number }
  | { readonly e: 'tick' };

export interface GenOptions {
  readonly targets: number;
  readonly length: number;
  readonly maxOpen: number;
  readonly known: boolean;
  readonly visitors: boolean;
  readonly invisible: boolean;
  /** Visitor and invisible writes may re-land a live entry's value. */
  readonly aba: boolean;
  readonly folds: boolean;
}

export const FULL: GenOptions = {
  targets: 3,
  length: 32,
  maxOpen: 4,
  known: true,
  visitors: true,
  invisible: true,
  aba: false,
  folds: true,
};

/** Writes from outside any transaction: known, visitor, invisible, each when enabled. */
function outsideWrite(
  r: () => number,
  opt: GenOptions,
  target: number,
): Step | undefined {
  const kinds = [
    ...(opt.known ? (['known'] as const) : []),
    ...(opt.visitors ? (['visit'] as const) : []),
    ...(opt.invisible ? (['invisible'] as const) : []),
  ];
  if (!kinds.length) return undefined;
  const e = kinds[Math.floor(r() * kinds.length)];
  const aba = e === 'known' ? r() < 0.25 : opt.aba && r() < 0.5;
  return { e, target, ...(aba ? { aba } : {}) };
}

export function genTrace(seed: number, opt: GenOptions): Step[] {
  const r = mulberry32(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const target = () => Math.floor(r() * opt.targets);
  const steps: Step[] = [];
  const open: number[] = [];
  let next = 1;
  for (let i = 0; i < opt.length; i++) {
    const x = r();
    const outside =
      x >= 0.42 && x < 0.6 ? outsideWrite(r, opt, target()) : undefined;
    if (open.length === 0 || (x < 0.1 && open.length < opt.maxOpen)) {
      const tag = pick(['p', 'q', undefined]);
      open.push(next);
      steps.push({ e: 'begin', tx: next++, ...(tag ? { tag } : {}) });
    } else if (x < 0.42) {
      const tag = pick(['a', 'b', undefined]);
      const aba = r() < 0.15;
      steps.push({
        e: 'set',
        tx: pick(open),
        target: target(),
        ...(tag ? { tag } : {}),
        ...(aba ? { aba } : {}),
      });
    } else if (outside) {
      steps.push(outside);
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

// ─── the oracle's own trace ──────────────────────────────────────────────────────────────

interface Write {
  readonly target: number;
  readonly value: unknown;
  /** `base`: the live value taken as given when an exempt target is released. */
  readonly kind: 'entry' | 'known' | 'visitor' | 'invisible' | 'base';
  /** Entry writes: the transaction that owns it now (a fold moves it). */
  tx: number;
  state: 'live' | 'dead' | 'cleared';
  /** Entry writes: the seq the journal listed for it, if it listed a fresh one. */
  readonly seq: number | undefined;
}

export class TraceOracle {
  readonly writes: Write[] = [];
  /** Out of the value checks until released (untracked limit, ABA). */
  readonly valueExempt = new Set<number>();
  /** Out of the provenance checks until released (untracked limit, ABA). */
  readonly provenanceExempt = new Set<number>();
  readonly invisibleInSpan = new Set<number>();
  readonly frozen = new Map<number, unknown>();
  exemptions = 0;

  private surviving = (w: Write) => w.kind !== 'entry' || w.state !== 'dead';

  lastSurviving(t: number): Write | undefined {
    for (let i = this.writes.length - 1; i >= 0; i--) {
      const w = this.writes[i];
      if (w.target === t && this.surviving(w)) return w;
    }
    return undefined;
  }
  ideal(t: number): unknown {
    const w = this.lastSurviving(t);
    return w ? w.value : initialValue(t);
  }
  held(t: number): boolean {
    return this.writes.some(
      (w) => w.target === t && w.kind === 'entry' && w.state === 'live',
    );
  }
  newestLive(t: number): Write | undefined {
    return [...this.writes]
      .reverse()
      .find((w) => w.target === t && w.kind === 'entry' && w.state === 'live');
  }
  liveOf(tx: number): Write[] {
    return this.writes.filter(
      (w) => w.kind === 'entry' && w.state === 'live' && w.tx === tx,
    );
  }
  bySeq(seq: number): Write | undefined {
    return this.writes.find((w) => w.kind === 'entry' && w.seq === seq);
  }
  /** Targets that were exempt earlier and have been released since: checked again. */
  readonly rechecked = new Set<number>();
  exempt(t: number): void {
    this.exemptions++;
    this.valueExempt.add(t);
    this.provenanceExempt.add(t);
  }
  provenanceOf(w: Write): Provenance {
    const after = this.writes
      .slice(this.writes.indexOf(w) + 1)
      .filter(
        (x) =>
          x.target === w.target &&
          this.surviving(x) &&
          x.kind !== 'invisible' &&
          x.kind !== 'base',
      );
    if (after.every((x) => x.kind === 'visitor'))
      return Object.is(this.ideal(w.target), w.value) ? 'restored' : 'kept';
    return after[0].kind === 'entry' && after[0].state === 'live'
      ? 'transferred'
      : 'kept';
  }
  /** A target released: its exemptions end, the live value becomes the base of what follows. */
  released(t: number, value: unknown): void {
    this.invisibleInSpan.delete(t);
    if (!this.valueExempt.has(t) && !this.provenanceExempt.has(t)) return;
    this.valueExempt.delete(t);
    this.provenanceExempt.delete(t);
    this.rechecked.add(t);
    this.writes.push({
      target: t,
      value,
      kind: 'base',
      tx: 0,
      state: 'live',
      seq: undefined,
    });
  }
}

// ─── interpreter ─────────────────────────────────────────────────────────────────────────

export type PropertyId = 'J-1' | 'J-2' | 'J-4' | 'J-5' | 'J-6' | 'J-7' | 'J-8';
const IDS: readonly PropertyId[] = [
  'J-1',
  'J-2',
  'J-4',
  'J-5',
  'J-6',
  'J-7',
  'J-8',
];
export type Counter =
  | UndoResult
  | 'releases'
  | 'exempt'
  | 'invisibleSurvivors'
  | 'visitorSurvivors'
  | 'heldWithKnown'
  | 'recheckedAfterRelease'
  | 'folds'
  | 'clears'
  | 'ticks';

export interface Report {
  readonly violations: Record<PropertyId, string[]>;
  readonly counts: Record<Counter, number>;
}

export function runTrace(
  d: JournalDriver,
  steps: readonly Step[],
  targets: number,
): Report {
  const o = new TraceOracle();
  const violations = Object.fromEntries(
    IDS.map((p) => [p, [] as string[]]),
  ) as Report['violations'];
  const counts = Object.fromEntries(
    [
      ...['restored', 'transferred', 'kept', 'removed', 'releases', 'exempt'],
      ...[
        'invisibleSurvivors',
        'visitorSurvivors',
        'heldWithKnown',
        'recheckedAfterRelease',
        'folds',
        'clears',
        'ticks',
      ],
    ].map((k) => [k, 0]),
  ) as Record<Counter, number>;
  const fail = (p: PropertyId, msg: string) => {
    if (violations[p].length < 5) violations[p].push(msg);
  };
  const all = Array.from({ length: targets }, (_, t) => t);
  const open = new Set<number>();
  const seen = new Set<number>();
  const minted: number[] = [];
  const knownInSpan = new Set<number>();
  let n = 0;
  const mint = (s: number, where: string) => {
    if (minted.length && s <= minted[minted.length - 1])
      fail('J-6', `${where}: seq ${s} after ${minted[minted.length - 1]}`);
    minted.push(s);
  };
  /** Targets released by this step, in the order the oracle expects. */
  let releasing: number[] = [];

  const undoOne = (tx: number, ev: EntryView, where: string) => {
    const w = o.bySeq(ev.seq);
    const predicted: UndoResult =
      w && w.state === 'live' ? o.provenanceOf(w) : 'removed';
    const before = d.writes.length;
    const result = d.undo(tx, ev.seq);
    const made = d.writes.slice(before);
    if (!o.provenanceExempt.has(ev.target) && result !== predicted)
      fail(
        'J-2',
        `${where}: undo seq ${ev.seq} gave ${result}, predicted ${predicted}`,
      );
    const wrotePre =
      made.length === 1 &&
      made[0].target === ev.target &&
      Object.is(made[0].value, ev.pre);
    if (result === 'restored' ? !wrotePre : made.length > 0)
      fail(
        'J-2',
        `${where}: ${result} with writes ${JSON.stringify(made)} (pre ${String(ev.pre)})`,
      );
    if (w && w.state === 'live') {
      w.state = 'dead';
      if (!o.held(w.target)) releasing.push(w.target);
    }
    counts[result]++;
  };

  const outside = (
    kind: 'known' | 'visitor' | 'invisible',
    t: number,
    aba?: boolean,
  ) => {
    const relanded = aba ? o.newestLive(t) : undefined;
    const value = relanded ? relanded.value : `${kind[0].toUpperCase()}#${++n}`;
    if (relanded && kind !== 'known') o.exempt(t);
    if (o.held(t) && kind === 'invisible') o.invisibleInSpan.add(t);
    if (o.held(t) && kind === 'known') knownInSpan.add(t);
    if (kind === 'known') d.known(t, value);
    else if (kind === 'visitor') d.visit(t, value);
    else d.invisible(t, value);
    o.writes.push({
      target: t,
      value,
      kind,
      tx: 0,
      state: 'live',
      seq: undefined,
    });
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
      const t = st.target;
      const before = d.read(t);
      if (o.held(t) && o.invisibleInSpan.has(t)) o.exempt(t);
      if (!o.held(t)) o.frozen.set(t, before);
      const value = (st.aba && o.newestLive(t)?.value) || `E#${++n}`;
      d.set(st.tx, t, value, st.tag);
      const fresh = d.entries(st.tx).filter((e) => !seen.has(e.seq));
      for (const e of fresh) {
        seen.add(e.seq);
        mint(e.seq, where);
      }
      const seq = fresh.length === 1 ? fresh[0].seq : undefined;
      o.writes.push({
        target: t,
        value,
        kind: 'entry',
        tx: st.tx,
        state: 'live',
        seq,
      });
    } else if (st.e === 'known') {
      outside('known', st.target, st.aba);
    } else if (st.e === 'visit') {
      outside('visitor', st.target, st.aba);
    } else if (st.e === 'invisible') {
      outside('invisible', st.target, st.aba);
    } else if (st.e === 'undo') {
      const live = d.entries(st.tx);
      if (live.length) undoOne(st.tx, live[st.pick % live.length], where);
    } else if (st.e === 'undo-tag') {
      const seqs = d
        .entries(st.tx)
        .filter((e) => e.tag === st.tag)
        .map((e) => e.seq)
        .reverse();
      for (const s of seqs) {
        const ev = d.entries(st.tx).find((e) => e.seq === s);
        if (ev) undoOne(st.tx, ev, where);
      }
    } else if (st.e === 'undo-removed') {
      const gone = o.writes.filter(
        (w) => w.kind === 'entry' && w.state !== 'live' && w.seq !== undefined,
      );
      if (gone.length) {
        const w = gone[st.pick % gone.length];
        const values = all.map((t) => d.read(t));
        const before = d.writes.length;
        const result = d.undo(w.tx, w.seq as number);
        if (result !== 'removed')
          fail('J-8', `${where}: second undo of seq ${w.seq} gave ${result}`);
        if (d.writes.length !== before)
          fail('J-8', `${where}: second undo of seq ${w.seq} wrote`);
        if (all.some((t) => !Object.is(d.read(t), values[t])))
          fail('J-8', `${where}: a value moved`);
        counts.removed++;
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
      counts.folds++;
    } else if (st.e === 'clear') {
      ordered = false; // the order of releases inside one clear is not specified
      const ws = o.liveOf(st.tx);
      for (const w of ws) w.state = 'cleared';
      d.clear(st.tx);
      open.delete(st.tx);
      for (const t of new Set(ws.map((w) => w.target)))
        if (o.held(t)) knownInSpan.add(t);
        else releasing.push(t);
      counts.clears++;
    } else if (st.e === 'restore') {
      const ws = o.liveOf(st.tx).reverse();
      const predicted = ws.map((w) => {
        const p = o.provenanceOf(w);
        w.state = 'dead';
        if (!o.held(w.target)) releasing.push(w.target);
        return p;
      });
      const before = d.writes.length;
      const res = d.restore(st.tx);
      open.delete(st.tx);
      const undoWrites = d.writes.slice(before);
      if (res.length !== ws.length || res.some((r, k) => r.seq !== ws[k].seq))
        fail(
          'J-2',
          `${where}: restore undid ${res.map((r) => r.seq).join()}, expected ${ws.map((w) => w.seq).join()}`,
        );
      res.forEach((r, k) => {
        counts[r.provenance]++;
        const w = ws[k];
        if (
          w &&
          !o.provenanceExempt.has(w.target) &&
          r.provenance !== predicted[k]
        )
          fail(
            'J-2',
            `${where}: seq ${r.seq} gave ${r.provenance}, predicted ${predicted[k]}`,
          );
      });
      for (const t of all) {
        const wrote = undoWrites.filter((m) => m.target === t).length;
        const restored = res.filter(
          (r, k) => r.provenance === 'restored' && ws[k]?.target === t,
        ).length;
        if (wrote !== restored)
          fail(
            'J-2',
            `${where}: target ${t} written ${wrote}×, restored ${restored}×`,
          );
      }
    } else {
      mint(d.tick(), where);
      counts.ticks++;
    }

    for (const t of all) {
      const now = d.read(t);
      const last = o.lastSurviving(t);
      if (!o.valueExempt.has(t)) {
        if (!Object.is(now, o.ideal(t)))
          fail(
            'J-1',
            `${where}: target ${t} = ${String(now)}, ideal ${String(o.ideal(t))}`,
          );
        if (last?.kind === 'invisible') counts.invisibleSurvivors++;
        if (last?.kind === 'visitor') counts.visitorSurvivors++;
        if (o.rechecked.has(t)) counts.recheckedAfterRelease++;
        if (last?.state === 'cleared' && !Object.is(now, last.value))
          fail(
            'J-5',
            `${where}: cleared ${String(last.value)} on ${t} became ${String(now)}`,
          );
      }
      const held = o.held(t);
      if (d.isHeld(t) !== held)
        fail('J-7', `${where}: isHeld(${t}) = ${d.isHeld(t)}`);
      const committed = d.committedValue(t);
      if (!Object.is(committed, held ? o.frozen.get(t) : now))
        fail('J-7', `${where}: committedValue(${t}) = ${String(committed)}`);
      if (held && knownInSpan.has(t)) counts.heldWithKnown++;
    }
    const expected = releasing.map((t) => `${t}:${String(d.read(t))}`);
    for (const t of releasing) {
      knownInSpan.delete(t);
      o.released(t, d.read(t));
    }
    const made = d.releases
      .slice(releasesBefore)
      .map((r) => `${r.target}:${String(r.value)}`);
    counts.releases += made.length;
    const norm = (xs: string[]) => (ordered ? xs : [...xs].sort()).join();
    if (norm(made) !== norm(expected))
      fail(
        'J-7',
        `${where}: releases [${made.join()}], expected [${expected.join()}]`,
      );
    for (const tx of open) {
      const seqs = d.entries(tx).map((e) => e.seq);
      if (seqs.some((s, k) => k > 0 && s <= seqs[k - 1]))
        fail('J-6', `${where}: entries(${tx}) ${seqs.join()}`);
    }
  });
  counts.exempt = o.exemptions;
  return { violations, counts };
}

// ─── shaped traces for the twin properties ───────────────────────────────────────────────

/**
 * J-3: writers 1..k (k = 3..5) each write target 0 (tag `a`) in order, with noise on target 1 (tag
 * `b` entries, visitor and invisible writes); then every writer but the last undoes its target-0
 * entry, in a seeded order.
 */
export function handOverTrace(seed: number): {
  readonly steps: Step[];
  readonly last: number;
} {
  const r = mulberry32(seed);
  const k = 3 + Math.floor(r() * 3);
  const writers = Array.from({ length: k }, (_, i) => i + 1);
  const steps: Step[] = writers.map((tx) => ({ e: 'begin', tx }));
  for (const tx of writers) {
    steps.push({ e: 'set', tx, target: 0, tag: 'a' });
    const x = r();
    if (x < 0.4)
      steps.push({
        e: 'set',
        tx: 1 + Math.floor(r() * k),
        target: 1,
        tag: 'b',
      });
    else if (x < 0.6) steps.push({ e: 'visit', target: 1 });
    else if (x < 0.8) steps.push({ e: 'invisible', target: 1 });
  }
  const order = writers.slice(0, -1);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  for (const tx of order) steps.push({ e: 'undo-tag', tx, tag: 'a' });
  return { steps, last: k };
}

/**
 * J-4: outer = 1 opens first, a bystander 3 writes throughout, inner = 2 opens later. Known and
 * visitor writes everywhere; invisible writes only when `invisible`. `nested`: the outer writes
 * nothing once the inner is open. Both stay open; the caller performs the ending.
 */
export function foldPrefix(
  seed: number,
  nested: boolean,
  invisible = false,
  targets = 3,
): Step[] {
  const r = mulberry32(seed);
  const t = () => Math.floor(r() * targets);
  const steps: Step[] = [
    { e: 'begin', tx: 1 },
    { e: 'begin', tx: 3 },
  ];
  const noise = () => {
    const x = r();
    if (x < 0.12) steps.push({ e: 'known', target: t(), aba: r() < 0.3 });
    else if (x < 0.27) steps.push({ e: 'visit', target: t() });
    else if (x < 0.35 && invisible) steps.push({ e: 'invisible', target: t() });
    else if (x < 0.45)
      steps.push({ e: 'undo', tx: 3, pick: Math.floor(r() * 4) });
    else if (x < 0.5) steps.push({ e: 'tick' });
    else steps.push({ e: 'set', tx: 3, target: t() });
  };
  for (let i = 0; i < 6; i++) {
    if (r() < 0.6) steps.push({ e: 'set', tx: 1, target: t() });
    else noise();
  }
  steps.push({ e: 'begin', tx: 2 });
  for (let i = 0; i < 10; i++) {
    const x = r();
    if (x < 0.4) steps.push({ e: 'set', tx: 2, target: t() });
    else if (x < 0.6 && !nested) steps.push({ e: 'set', tx: 1, target: t() });
    else noise();
  }
  return steps;
}

/**
 * J-9: the same trace twice. In `single`, transaction 1 writes with tags `a` and `b`; in `split`,
 * those writes go to 101 (`a`) and 102 (`b`). Bystanders 2 and 3 write, undo and commit alike;
 * known, visitor and invisible writes land alike.
 */
export function tagTraces(
  seed: number,
  targets = 3,
): { readonly single: Step[]; readonly split: Step[] } {
  const r = mulberry32(seed);
  const t = () => Math.floor(r() * targets);
  const single: Step[] = [{ e: 'begin', tx: 1 }];
  const split: Step[] = [
    { e: 'begin', tx: 101 },
    { e: 'begin', tx: 102 },
  ];
  const both = (s: Step) => {
    single.push(s);
    split.push(s);
  };
  both({ e: 'begin', tx: 2 });
  both({ e: 'begin', tx: 3 });
  for (let i = 0; i < 18; i++) {
    const x = r();
    if (x < 0.4) {
      const tag = r() < 0.5 ? 'a' : 'b';
      const target = t();
      single.push({ e: 'set', tx: 1, target, tag });
      split.push({ e: 'set', tx: tag === 'a' ? 101 : 102, target, tag });
    } else if (x < 0.66)
      both({ e: 'set', tx: 2 + Math.floor(r() * 2), target: t() });
    else if (x < 0.72) both({ e: 'known', target: t(), aba: r() < 0.3 });
    else if (x < 0.78) both({ e: 'visit', target: t() });
    else if (x < 0.84) both({ e: 'invisible', target: t() });
    else if (x < 0.94)
      both({
        e: 'undo',
        tx: 2 + Math.floor(r() * 2),
        pick: Math.floor(r() * 4),
      });
    else both({ e: 'tick' });
  }
  return { single, split };
}
