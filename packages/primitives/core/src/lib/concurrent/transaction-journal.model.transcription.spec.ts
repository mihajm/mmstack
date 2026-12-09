/**
 * The ledger's generators, twins and pins played against the real `createTransactionJournal` on
 * real signals, then ledger and journal compared call by call.
 */
import { signal, untracked, type WritableSignal } from '@angular/core';
import { describe, expect, it } from 'vitest';
import { JournalLedger } from './testing/transaction-journal-model';
import {
  foldPrefix,
  genTrace,
  handOverTrace,
  runTrace,
  tagTraces,
  type JournalDriver,
} from './testing/transaction-journal-oracle';
import {
  MODES,
  SEEDS,
  defineGeneratedProperties,
  definePins,
  defineTwinProperties,
  type Make,
} from './testing/transaction-journal-properties';
import {
  createTransactionJournal,
  type JournaledTransaction,
  type TransactionJournal,
  type TransactionJournalEntry,
} from './transaction-journal';

// ─── the real journal on real signals ────────────────────────────────────────────────────

/**
 * Drives `createTransactionJournal` over one plain `signal()` per target, tracked by the journal; every `set`
 * on the signal is logged. Transactions write through the tracked form or the signal itself
 * (alternating, both name the same target); visitor writes go through the tracked form, invisible
 * writes around the log and the journal.
 */
class RealDriver implements JournalDriver {
  readonly releases: { target: number; value: unknown }[] = [];
  readonly writes: { target: number; value: unknown }[] = [];
  readonly sigs: WritableSignal<unknown>[];
  readonly tracked: WritableSignal<unknown>[];
  private readonly raw: ((v: unknown) => void)[];
  private readonly journal: TransactionJournal;
  private readonly txs = new Map<number, JournaledTransaction>();
  private readonly bySeq = new Map<number, TransactionJournalEntry>();

  constructor(
    targets: number,
    private readonly clock: () => number,
  ) {
    this.sigs = Array.from({ length: targets }, (_, t) =>
      signal<unknown>(`init:${t}`),
    );
    this.raw = this.sigs.map((s) => s.set.bind(s));
    this.sigs.forEach((s, t) => {
      s.set = (value: unknown) => {
        this.writes.push({ target: t, value });
        this.raw[t](value);
      };
    });
    this.journal = createTransactionJournal({
      seq: clock,
      onRelease: (target, value) =>
        this.releases.push({ target: this.tracked.indexOf(target), value }),
    });
    this.tracked = this.sigs.map((s) => this.journal.track(s));
  }
  read = (t: number) => untracked(this.sigs[t]);
  invisible = (t: number, v: unknown) => this.raw[t](v);
  visit = (t: number, v: unknown) => this.tracked[t].set(v);
  known = (t: number, v: unknown) => this.journal.write(this.sigs[t], v);
  begin = (tx: number, tag?: string) =>
    void this.txs.set(tx, this.journal.begin(tag));
  set = (tx: number, t: number, v: unknown, tag?: string) =>
    this.tx(tx).set(((tx + t) % 2 ? this.sigs : this.tracked)[t], v, tag);
  entries = (tx: number) =>
    this.tx(tx)
      .entries()
      .map((e) => {
        this.bySeq.set(e.seq, e);
        return {
          seq: e.seq,
          target: this.tracked.indexOf(e.target),
          tag: e.tag,
          pre: e.pre,
        };
      });
  undo = (tx: number, seq: number) =>
    this.tx(tx).undo(this.bySeq.get(seq) as TransactionJournalEntry);
  restore = (tx: number) =>
    this.tx(tx)
      .restore()
      .map((r) => ({ seq: r.entry.seq, provenance: r.provenance }));
  clear = (tx: number) => this.tx(tx).clear();
  fold = (inner: number, outer: number) => this.tx(inner).fold(this.tx(outer));
  isHeld = (t: number) => this.journal.isHeld(this.sigs[t]);
  committedValue = (t: number) => this.journal.committedValue(this.sigs[t]);
  tick = () => this.clock();
  chain = (t: number) =>
    this.journal
      .chainOf(this.sigs[t])
      .map((l) =>
        l.kind === 'entry'
          ? `e${l.entry.seq}`
          : l.kind === 'known'
            ? `k${l.seq ?? ''}`
            : 'v',
      )
      .join();
  private tx(tx: number): JournaledTransaction {
    return this.txs.get(tx) as JournaledTransaction;
  }
}

const real: Make = (targets, clock) => new RealDriver(targets, clock);

describe('createTransactionJournal: the generated properties hold on real signals', () => {
  defineGeneratedProperties(real);
  defineTwinProperties(real);
});

describe('createTransactionJournal: pins on real signals', () => {
  definePins(real);
});

// ─── model and real agree, call by call ──────────────────────────────────────────────────

/** Forwards every call to the ledger and the real journal and records any difference. */
class Lockstep implements JournalDriver {
  readonly mismatches: string[] = [];
  constructor(
    private readonly model: JournalLedger,
    private readonly actual: RealDriver,
    private readonly targets: number,
  ) {}
  private both<R>(what: string, f: (d: JournalLedger | RealDriver) => R): R {
    const a = f(this.model);
    const b = f(this.actual);
    const say = (k: string, x: unknown, y: unknown) => {
      if (JSON.stringify(x) !== JSON.stringify(y) && this.mismatches.length < 5)
        this.mismatches.push(
          `${what} ${k}: model ${JSON.stringify(x)}, real ${JSON.stringify(y)}`,
        );
    };
    say('result', a, b);
    say('releases', this.model.releases, this.actual.releases);
    say('writes', this.model.writes, this.actual.writes);
    // the real journal keeps visitor writes in a row as one link
    const collapsed = (text: string) =>
      text
        .split(',')
        .filter((l, i, all) => !(l === 'v' && all[i - 1] === 'v'))
        .join();
    for (let t = 0; t < this.targets; t++)
      say(`chain ${t}`, collapsed(this.model.chain(t)), this.actual.chain(t));
    return a;
  }
  get releases() {
    return this.model.releases;
  }
  get writes() {
    return this.model.writes;
  }
  read = (t: number) => this.both(`read(${t})`, (d) => d.read(t));
  invisible = (t: number, v: unknown) =>
    this.both('invisible', (d) => d.invisible(t, v));
  visit = (t: number, v: unknown) => this.both('visit', (d) => d.visit(t, v));
  known = (t: number, v: unknown) => this.both('known', (d) => d.known(t, v));
  begin = (tx: number, tag?: string) =>
    this.both('begin', (d) => d.begin(tx, tag));
  set = (tx: number, t: number, v: unknown, tag?: string) =>
    this.both('set', (d) => d.set(tx, t, v, tag));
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

const lockstep = (targets: number) => {
  let m = 0;
  let r = 0;
  return new Lockstep(
    new JournalLedger(targets, 'chosen', () => ++m),
    new RealDriver(targets, () => ++r),
    targets,
  );
};

describe('createTransactionJournal: model and real agree', () => {
  for (const [name, opt] of MODES) {
    it(`${name}: values, results, entries, chains, releases, committed values agree at every call (${SEEDS} seeds)`, () => {
      let calls = 0;
      for (let seed = 1; seed <= SEEDS; seed++) {
        const d = lockstep(opt.targets);
        runTrace(d, genTrace(seed, opt), opt.targets);
        expect(d.mismatches, `seed ${seed}`).toEqual([]);
        calls += d.writes.length;
      }
      expect(calls).toBeGreaterThan(SEEDS * 5);
    });
  }
  it('shaped traces (hand-over, fold twins, tag twins) agree too', () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const shaped = [
        [handOverTrace(seed).steps, 2],
        [foldPrefix(seed, true), 3],
        [foldPrefix(seed, false), 3],
        [tagTraces(seed).single, 3],
        [tagTraces(seed).split, 3],
      ] as const;
      for (const [steps, targets] of shaped) {
        const d = lockstep(targets);
        runTrace(d, steps, targets);
        expect(d.mismatches, `seed ${seed}`).toEqual([]);
      }
    }
  });
});
