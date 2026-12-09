/**
 * The path ledger's generators, twins, pins and memory witnesses played against the real
 * `createTransactionJournal` on a real store over a tracked signal, then ledger and journal compared
 * call by call.
 */
import { signal, untracked, type WritableSignal } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStoreContext, toStore } from '../store/store';
import { chainTextsBy, retainedBy, storeAddressOf } from './journal-seam';
import { PathLedger } from './testing/transaction-journal-paths-model';
import {
  GONE,
  genPathTrace,
  initialRoot,
  runPathTrace,
  storeReads,
  storeLands,
  type Path,
  type PathDriver,
  type PathEntryView,
  type Retained,
  type UndoAnswer,
} from './testing/transaction-journal-paths-oracle';
import {
  PATH_MODES,
  PATH_SEEDS,
  defineGeneratedPathProperties,
  definePathPins,
  defineRetentionProperties,
  defineTwinPathProperties,
  foldPathPrefix,
  handOverPathTrace,
  tagPathTraces,
  type PathMake,
} from './testing/transaction-journal-paths-properties';
import {
  createTransactionJournal,
  type JournaledTransaction,
  type TransactionJournal,
  type TransactionJournalEntry,
} from './transaction-journal';

vi.setConfig({ testTimeout: 180_000 });

const INDEX = /^(0|[1-9]\d*)$/;

/** `v` with `value` at the store path `p`, copied along the way, as an own key whatever it is called. */
function put(v: unknown, p: Path, value: unknown): unknown {
  if (!p.length) return value;
  const [k, ...rest] = p;
  const copy = (Array.isArray(v) ? [...v] : { ...(v as object) }) as Record<
    string,
    unknown
  >;
  const inner = Array.isArray(v)
    ? INDEX.test(k) && +k < v.length
      ? v[+k]
      : GONE
    : v !== null && typeof v === 'object' && Object.hasOwn(v, k)
      ? (v as Record<string, unknown>)[k]
      : GONE;
  Object.defineProperty(copy, k, {
    value: put(inner, rest, value),
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return copy;
}

/**
 * Drives the real journal: one `signal()` per root holding `initial(root)`, tracked by one journal,
 * and a store on the tracked form. Transactions, visitor and known writes name the store node at
 * the path; invisible writes go around the store, the journal and the log. A root given as one
 * value has no store: the tracked signal is written directly.
 */
class RealPathDriver implements PathDriver {
  readonly releases: { root: number; value: unknown }[] = [];
  readonly writes: { root: number; value: unknown }[] = [];
  readonly journal: TransactionJournal;
  private readonly sigs: WritableSignal<unknown>[];
  private readonly raw: ((v: unknown) => void)[];
  private readonly tracked: WritableSignal<unknown>[];
  private readonly stores: unknown[];
  private readonly txs = new Map<number, JournaledTransaction>();
  private readonly bySeq = new Map<number, TransactionJournalEntry>();

  constructor(
    roots: number,
    private readonly clock: () => number,
    initial: (root: number) => unknown,
    private readonly single: boolean,
  ) {
    this.sigs = Array.from({ length: roots }, (_, t) =>
      signal<unknown>(initial(t)),
    );
    this.raw = this.sigs.map((s) => s.set.bind(s));
    this.sigs.forEach((s, t) => {
      const set = s.set.bind(s);
      s.set = (value: unknown) => {
        this.writes.push({ root: t, value });
        set(value);
      };
      s.update = (fn: (v: unknown) => unknown) => {
        const value = fn(untracked(s));
        this.writes.push({ root: t, value });
        set(value);
      };
    });
    this.journal = createTransactionJournal({
      seq: clock,
      onRelease: (target, value) =>
        this.releases.push({ root: this.tracked.indexOf(target), value }),
    });
    this.tracked = this.sigs.map((s) => this.journal.track(s));
    const ctx = createStoreContext();
    this.stores = this.tracked.map((t) =>
      single ? undefined : toStore(t as WritableSignal<object>, ctx),
    );
  }
  private node(root: number, path: Path): WritableSignal<unknown> {
    if (this.single) return this.tracked[root];
    return path.reduce<any>((n, k) => n[k], this.stores[root]);
  }
  private tx(tx: number): JournaledTransaction {
    return this.txs.get(tx) as JournaledTransaction;
  }
  private rootOf(e: TransactionJournalEntry): number {
    const a = storeAddressOf(e.target);
    return a
      ? this.sigs.indexOf(a.root)
      : this.tracked.indexOf(e.target as WritableSignal<unknown>);
  }
  private answer(e: TransactionJournalEntry, word: string): UndoAnswer {
    return {
      word: word as UndoAnswer['word'],
      units:
        word === 'removed'
          ? []
          : e.undone.map((u) => ({
              path: JSON.stringify(u.path),
              provenance: u.provenance,
            })),
    };
  }

  read = (t: number) => untracked(this.sigs[t]);
  oneValue = () => this.single;
  invisible = (t: number, path: Path, value: unknown) => {
    const v = this.read(t);
    if (path.length && !storeLands(v, path)) return;
    if (path.length && storeReads(v, path, value)) return;
    this.raw[t](put(v, path, value));
  };
  visit = (t: number, path: Path, value: unknown) =>
    this.node(t, path).set(value);
  known = (t: number, path: Path, value: unknown) =>
    this.journal.write(this.node(t, path), value);
  begin = (tx: number, tag?: string) =>
    void this.txs.set(tx, this.journal.begin(tag));
  set = (tx: number, t: number, path: Path, value: unknown, tag?: string) => {
    this.tx(tx).set(this.node(t, path), value, tag);
    for (const e of this.tx(tx).entries()) this.bySeq.set(e.seq, e);
  };
  entries = (tx: number): PathEntryView[] =>
    this.tx(tx)
      .entries()
      .map((e) => {
        this.bySeq.set(e.seq, e);
        return {
          seq: e.seq,
          root: this.rootOf(e),
          path: (storeAddressOf(e.target)?.path ?? []).map(String),
          tag: e.tag,
        };
      });
  undo = (tx: number, seq: number) => {
    const e = this.bySeq.get(seq) as TransactionJournalEntry;
    return this.answer(e, this.tx(tx).undo(e));
  };
  restore = (tx: number) =>
    this.tx(tx)
      .restore()
      .map((r) => ({
        seq: r.entry.seq,
        answer: this.answer(r.entry, r.provenance),
      }));
  clear = (tx: number) => this.tx(tx).clear();
  fold = (inner: number, outer: number) => this.tx(inner).fold(this.tx(outer));
  isHeld = (t: number) => this.journal.isHeld(this.tracked[t]);
  committedValue = (t: number) => this.journal.committedValue(this.tracked[t]);
  tick = () => this.clock();
  retained = (): Retained => {
    const { chains, links, visitorLinks, frozen, entries } = retainedBy(
      this.journal,
    );
    return { chains, links, visitorLinks, frozen, entries };
  };
  stats = () => {
    const { patched, adoptedFields } = retainedBy(this.journal);
    return { patched, adoptedFields };
  };
  chains = (t: number) => chainTextsBy(this.journal, this.sigs[t]);
}

const real: PathMake = (
  roots,
  clock,
  initial = initialRoot,
  oneValue = false,
) => new RealPathDriver(roots, clock, initial, oneValue);

/**
 * Pins where the store itself writes otherwise than the model's `setIn` (not the journal): each is
 * skipped for the real driver and restated below with that one assertion pinned to the store.
 */
const STORE_DIFFERS = new Set<string>([]);

describe('createTransactionJournal over paths: the generated properties hold on a real store', () => {
  defineGeneratedPathProperties(real);
  defineTwinPathProperties(real);
});

describe('createTransactionJournal over paths: pins on a real store', () => {
  beforeEach((ctx) => {
    if (STORE_DIFFERS.has(ctx.task.name)) ctx.skip();
  });
  definePathPins(real);
});

describe('createTransactionJournal over paths: what a real journal retains', () => {
  defineRetentionProperties(real);
});

// ─── model and real agree, call by call ──────────────────────────────────────────────────

/** A value as text, records with their keys in order. */
const show = (v: unknown): string =>
  v === GONE
    ? '<gone>'
    : (JSON.stringify(v, (_, x: unknown) =>
        x !== null && typeof x === 'object' && !Array.isArray(x)
          ? Object.fromEntries(
              Object.entries(x).sort(([a], [b]) => a.localeCompare(b)),
            )
          : x === undefined
            ? '<undefined>'
            : x,
      ) ?? String(v));

/** Forwards every call to the ledger and the real journal and records any difference. */
class PathLockstep implements PathDriver {
  readonly mismatches: string[] = [];
  constructor(
    private readonly model: PathLedger,
    private readonly actual: RealPathDriver,
    private readonly roots: number,
  ) {
    for (let t = 0; t < roots; t++) this.pair(model.read(t), actual.read(t));
  }
  /** Each model object to the real object in its place, so each side writes its own objects. */
  private readonly twin = new WeakMap<object, unknown>();
  private pair(m: unknown, r: unknown): void {
    if (
      m === null ||
      typeof m !== 'object' ||
      r === null ||
      typeof r !== 'object'
    )
      return;
    this.twin.set(m, r);
    for (const k of Object.keys(m))
      if (Object.hasOwn(r, k))
        this.pair(
          (m as Record<string, unknown>)[k],
          (r as Record<string, unknown>)[k],
        );
  }
  /** A value the model is given, as the real journal is given it: its own objects where it has them. */
  private translate(v: unknown): unknown {
    if (v === null || typeof v !== 'object') return v;
    if (this.twin.has(v)) return this.twin.get(v);
    const copy: Record<string, unknown> = (Array.isArray(v) ? [] : {}) as never;
    for (const k of Object.keys(v))
      Object.defineProperty(copy, k, {
        value: this.translate((v as Record<string, unknown>)[k]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    this.twin.set(v, copy);
    return copy;
  }
  private both<R>(
    what: string,
    f: (d: PathLedger | RealPathDriver) => R,
    g: (d: RealPathDriver) => R = f,
  ): R {
    const a = f(this.model);
    const b = g(this.actual);
    for (let t = 0; t < this.roots; t++)
      this.pair(this.model.read(t), this.actual.read(t));
    const say = (k: string, x: string, y: string) => {
      if (x !== y && this.mismatches.length < 5)
        this.mismatches.push(`${what} ${k}: model ${x}, real ${y}`);
    };
    say('result', show(a), show(b));
    say(
      'releases',
      this.model.releases.map((r) => `${r.root}:${show(r.value)}`).join('|'),
      this.actual.releases.map((r) => `${r.root}:${show(r.value)}`).join('|'),
    );
    say(
      'writes',
      String(this.model.writes.length),
      String(this.actual.writes.length),
    );
    for (let t = 0; t < this.roots; t++) {
      say(`root ${t}`, show(this.model.read(t)), show(this.actual.read(t)));
      const mine = this.actual.chains(t);
      const paths = new Set([...this.model.chainPaths(t), ...mine.keys()]);
      for (const p of [...paths].sort())
        say(
          `chain ${t} ${p}`,
          this.model.chain(t, JSON.parse(p) as Path),
          mine.get(p) ?? '',
        );
    }
    return a;
  }
  get releases() {
    return this.model.releases;
  }
  get writes() {
    return this.model.writes;
  }
  read = (t: number) => this.model.read(t);
  oneValue = (t: number) => this.model.oneValue(t);
  retained = () => this.model.retained();
  invisible = (t: number, p: Path, v: unknown) =>
    this.both(
      'invisible',
      (d) => d.invisible(t, p, v),
      (d) => d.invisible(t, p, this.translate(v)),
    );
  visit = (t: number, p: Path, v: unknown) =>
    this.both(
      'visit',
      (d) => d.visit(t, p, v),
      (d) => d.visit(t, p, this.translate(v)),
    );
  known = (t: number, p: Path, v: unknown) =>
    this.both(
      'known',
      (d) => d.known(t, p, v),
      (d) => d.known(t, p, this.translate(v)),
    );
  begin = (tx: number, tag?: string) =>
    this.both('begin', (d) => d.begin(tx, tag));
  set = (tx: number, t: number, p: Path, v: unknown, tag?: string) =>
    this.both(
      `set ${JSON.stringify(p)} ${show(v)}`,
      (d) => d.set(tx, t, p, v, tag),
      (d) => d.set(tx, t, p, this.translate(v), tag),
    );
  entries = (tx: number) => this.both(`entries(${tx})`, (d) => d.entries(tx));
  undo = (tx: number, seq: number) =>
    this.both(`undo(${seq})`, (d) => d.undo(tx, seq));
  restore = (tx: number) => this.both(`restore(${tx})`, (d) => d.restore(tx));
  clear = (tx: number) => this.both(`clear(${tx})`, (d) => d.clear(tx));
  fold = (inner: number, outer: number) =>
    this.both('fold', (d) => d.fold(inner, outer));
  isHeld = (t: number) => this.both(`isHeld(${t})`, (d) => d.isHeld(t));
  committedValue = (t: number) =>
    this.both(`committedValue(${t})`, (d) => d.committedValue(t));
  tick = () => this.both('tick', (d) => d.tick());
}

const lockstep = (roots: number, oneValue = false) => {
  let m = 0;
  let r = 0;
  return new PathLockstep(
    new PathLedger(
      roots,
      initialRoot,
      'chosen',
      () => ++m,
      Object.is,
      () => oneValue,
    ),
    new RealPathDriver(roots, () => ++r, initialRoot, oneValue),
    roots,
  );
};

describe('createTransactionJournal over paths: model and real agree', () => {
  for (const [name, opt] of PATH_MODES) {
    it(`${name}: results, releases, writes, roots and chains agree at every call (${PATH_SEEDS} seeds)`, () => {
      let calls = 0;
      for (let seed = 1; seed <= PATH_SEEDS; seed++) {
        const d = lockstep(opt.roots, opt.oneValue);
        runPathTrace(d, genPathTrace(seed, opt), opt.roots);
        expect(d.mismatches, `seed ${seed}`).toEqual([]);
        calls += d.writes.length;
      }
      expect(calls).toBeGreaterThan(PATH_SEEDS * 5);
    });
  }
  it('shaped traces (hand-over, fold prefixes, tag twins) agree too', () => {
    for (let seed = 1; seed <= PATH_SEEDS; seed++) {
      const shaped = [
        [handOverPathTrace(seed).steps, 1],
        [[...foldPathPrefix(seed, true), { e: 'restore', tx: 2 }], 2],
        [
          [
            ...foldPathPrefix(seed, false, true),
            { e: 'fold', inner: 2, outer: 1 },
            { e: 'restore', tx: 1 },
          ],
          2,
        ],
        [tagPathTraces(seed).single, 2],
        [tagPathTraces(seed).split, 2],
      ] as const;
      for (const [steps, roots] of shaped) {
        const d = lockstep(roots);
        runPathTrace(d, steps, roots);
        expect(d.mismatches, `seed ${seed}`).toEqual([]);
      }
    }
  });
});
