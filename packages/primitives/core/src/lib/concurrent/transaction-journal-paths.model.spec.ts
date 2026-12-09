/**
 * Property proofs for a transaction journal over paths (store members): the pure ledger, judged
 * by an oracle written from the prose. With every path empty the ledger is the ledger without paths.
 */
import { describe, expect, it, vi } from 'vitest';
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
  PathLedger,
  type PathVariant,
} from './testing/transaction-journal-paths-model';
import {
  genPathTrace,
  runPathTrace,
  type PathPropertyId,
} from './testing/transaction-journal-paths-oracle';
import {
  PATH_MODES,
  PATH_SEEDS,
  clockedPaths,
  defineGeneratedPathProperties,
  definePathPins,
  defineRetentionProperties,
  defineTwinPathProperties,
  foldPathPrefix,
  foldTwinPaths,
  handOverPaths,
  observed,
  pathLedger,
  sweepPaths,
  tagPathTraces,
  tagTwinPaths,
} from './testing/transaction-journal-paths-properties';
import {
  MODES,
  SEEDS,
  defineGeneratedProperties,
  definePins,
  defineTwinProperties,
  type Make,
} from './testing/transaction-journal-properties';

// whole sweeps per test: on a loaded machine they pass the default five seconds
vi.setConfig({ testTimeout: 180_000 });

describe('transaction journal over paths, model: generated properties', () => {
  defineGeneratedPathProperties(pathLedger());
});

/** Neuters the generator reaches in a few traces per thousand: they get every seed. */
const RARE = new Set<PathVariant>([
  'visitor-before-firm',
  'no-rebase',
  'adopt-drops-fields',
  'adopt-keeps-inside',
  'adopt-fields-stay',
  'no-field-hand-over',
  'shallow-units-first',
]);

describe('transaction journal over paths, model: every neuter turns its property red', () => {
  const neuters: readonly (readonly [PathPropertyId, PathVariant])[] = [
    ['J-1', 'blind'],
    ['J-1', 'value-only'],
    ['J-2', 'misreport'],
    ['J-1', 'no-hand-over'],
    ['J-4', 'fold-copy'],
    ['J-5', 'clear-drops'],
    ['J-6', 'seq-per-transaction'],
    ['J-7', 'committed-live'],
    ['J-7', 'release-on-fold'],
    ['J-7', 'release-per-path'],
    ['J-8', 'undo-again'],
    ['J-1', 'visitor-blind'],
    ['J-2', 'visitor-before-firm'],
    ['J-1', 'chain-per-member'],
    ['J-1', 'root-only'],
    ['J-1', 'whole-at-named'],
    ['J-1', 'fieldwise'],
    ['J-1', 'no-named-unit'],
    ['J-1', 'no-overlap'],
    ['J-1', 'reference-consult'],
    ['J-1', 'no-parent-check'],
    ['J-1', 'no-patch'],
    ['J-1', 'array-by-index'],
    ['J-1', 'deep-fields-first'],
    ['J-1', 'adopt-drops-fields'],
    ['J-1', 'no-rebase'],
    ['J-1', 'adopt-keeps-inside'],
    ['J-1', 'no-field-hand-over'],
    ['J-1', 'shallow-units-first'],
    ['J-1', 'walk-plain'],
    ['J-1', 'array-member-dropped'],
    ['J-1', 'record-delta'],
    ['J-1', 'equal-write-copies'],
  ];
  for (const [p, v] of neuters) {
    it(`${p} neuter: ${v}`, () => {
      const red = PATH_MODES.reduce(
        (n, [, opt]) =>
          n +
          sweepPaths(pathLedger(v), opt, RARE.has(v) ? 2400 : 200).failing[p],
        0,
      );
      expect(red).toBeGreaterThan(0);
    });
  }
});

describe('transaction journal over paths, model: a neuter that only leaks', () => {
  it('M-1 neuter: adopt-fields-stay (the fields of a unit that changed owner are never committed with it)', () => {
    const left = PATH_MODES.reduce(
      (n, [, opt]) =>
        n + sweepPaths(pathLedger('adopt-fields-stay'), opt, 600).leftovers,
      0,
    );
    expect(left).toBeGreaterThan(0);
  });
});

describe('transaction journal over paths, model: a neuter no generated run can name', () => {
  it('J-1 neuter: proto-is-a-key (a member write named __proto__ lands as an own key)', () => {
    const run = (variant?: PathVariant) =>
      runPathTrace(
        clockedPaths(pathLedger(variant), 1, () => ({ a: 0 })),
        [
          { e: 'begin', tx: 1 },
          {
            e: 'set',
            tx: 1,
            root: 0,
            pick: 0,
            shape: 0,
            at: ['__proto__'],
            put: { value: { x: 1 } },
          },
        ],
        1,
      ).violations['J-1'];
    expect(run()).toEqual([]);
    expect(run('proto-is-a-key')).not.toEqual([]);
  });
});

describe('transaction journal over paths, model: twin properties', () => {
  defineTwinPathProperties(pathLedger());

  it('J-3 neuter: no-hand-over', () => {
    let red = 0;
    for (let seed = 1; seed <= PATH_SEEDS; seed++)
      if (!handOverPaths(pathLedger('no-hand-over'), seed).landsFirstPre) red++;
    expect(red).toBeGreaterThan(0);
  });
  it('J-4 neuter: fold-drops', () => {
    let red = 0;
    for (let seed = 1; seed <= PATH_SEEDS; seed++)
      if (
        !foldTwinPaths(pathLedger('fold-drops'), foldPathPrefix(seed, true))
          .values
      )
        red++;
    expect(red).toBeGreaterThan(0);
  });
  it('J-9 neuter: coalesce', () => {
    let red = 0;
    for (let seed = 1; seed <= PATH_SEEDS; seed++) {
      const { single, split } = tagPathTraces(seed);
      if (!tagTwinPaths(pathLedger('coalesce'), single, split).same) red++;
    }
    expect(red).toBeGreaterThan(0);
  });
});

describe('transaction journal over paths, model: pins', () => {
  definePathPins(pathLedger());

  // the ledger's own domain: a real store reads `rows['00']` as slot 0, so no caller can name this path
  it('a key of an array that is not a slot in canonical form is no member: the write is dropped', () => {
    const first = { rows: ['r0', 'r1'] };
    const d = clockedPaths(pathLedger(), 1, () => structuredClone(first));
    const r = runPathTrace(
      d,
      [
        { e: 'begin', tx: 1 },
        {
          e: 'set',
          tx: 1,
          root: 0,
          pick: 0,
          shape: 0,
          at: ['rows', '00'],
          put: { value: 9 },
        },
      ],
      1,
    );
    expect(d.read(0)).toEqual(first);
    expect(Object.keys((d.read(0) as typeof first).rows)).toEqual(['0', '1']);
    expect(r.violations['J-1']).toEqual([]);
    expect(d.restore(1).map((x) => x.answer.word)).toEqual(['kept']);
  });
});

describe('transaction journal over paths, model: what is retained', () => {
  defineRetentionProperties(pathLedger());

  it('keeping every visitor link changes no result', () => {
    for (const [name, opt] of PATH_MODES) {
      for (let seed = 1; seed <= 200; seed++) {
        const run = (variant: PathVariant) => {
          const o = observed(
            clockedPaths(pathLedger(variant), opt.roots),
            opt.roots,
          );
          runPathTrace(o.driver, genPathTrace(seed, opt), opt.roots);
          return o.log;
        };
        expect(run('keep-visitors'), `${name}, seed ${seed}`).toEqual(
          run('chosen'),
        );
      }
    }
  });
});

// ─── with every path empty, the ledger without paths ─────────────────────────────────────

/** The path ledger over one plain value per target, every write at the empty path. */
class AsTargets implements JournalDriver {
  readonly ledger: PathLedger;
  constructor(targets: number, clock: () => number) {
    this.ledger = new PathLedger(
      targets,
      (t) => `init:${t}`,
      'chosen',
      clock,
      Object.is,
      () => true,
    );
  }
  get releases() {
    return this.ledger.releases.map((r) => ({
      target: r.root,
      value: r.value,
    }));
  }
  get writes() {
    return this.ledger.writes.map((w) => ({ target: w.root, value: w.value }));
  }
  read = (t: number) => this.ledger.read(t);
  invisible = (t: number, v: unknown) => this.ledger.invisible(t, [], v);
  visit = (t: number, v: unknown) => this.ledger.visit(t, [], v);
  known = (t: number, v: unknown) => this.ledger.known(t, [], v);
  begin = (tx: number, tag?: string) => this.ledger.begin(tx, tag);
  set = (tx: number, t: number, v: unknown, tag?: string) =>
    this.ledger.set(tx, t, [], v, tag);
  entries = (tx: number) =>
    this.ledger.entries(tx).map((e) => ({
      seq: e.seq,
      target: e.root,
      tag: e.tag,
      pre: this.ledger.preOf(tx, e.seq),
    }));
  undo = (tx: number, seq: number) => this.ledger.undo(tx, seq).word;
  restore = (tx: number) =>
    this.ledger.restore(tx).map((r) => ({
      seq: r.seq,
      provenance: r.answer.word as 'restored' | 'transferred' | 'kept',
    }));
  clear = (tx: number) => this.ledger.clear(tx);
  fold = (inner: number, outer: number) => this.ledger.fold(inner, outer);
  isHeld = (t: number) => this.ledger.isHeld(t);
  committedValue = (t: number) => this.ledger.committedValue(t);
  tick = () => this.ledger.tick();
  chain = (t: number) => this.ledger.chain(t, []);
}

const asTargets: Make = (targets, clock) => new AsTargets(targets, clock);

describe('transaction journal over paths, model: with empty paths it passes the properties of the journal without paths', () => {
  defineGeneratedProperties(asTargets);
  defineTwinProperties(asTargets);
  definePins(asTargets);
});

/** Forwards every call to the ledger without paths and to the path ledger, and records any difference. */
class BothLedgers implements JournalDriver {
  readonly mismatches: string[] = [];
  constructor(
    private readonly old: JournalLedger,
    private readonly paths: AsTargets,
    private readonly targets: number,
  ) {}
  private both<R>(what: string, f: (d: JournalLedger | AsTargets) => R): R {
    const a = f(this.old);
    const b = f(this.paths);
    const say = (k: string, x: unknown, y: unknown) => {
      if (JSON.stringify(x) !== JSON.stringify(y) && this.mismatches.length < 5)
        this.mismatches.push(
          `${what} ${k}: without paths ${JSON.stringify(x)}, with ${JSON.stringify(y)}`,
        );
    };
    say('result', a, b);
    say('releases', this.old.releases, this.paths.releases);
    say('writes', this.old.writes, this.paths.writes);
    // the path ledger keeps one link for visitor writes in a row
    for (let t = 0; t < this.targets; t++)
      say(
        `chain ${t}`,
        this.old.chain(t).replace(/v(,v)+/g, 'v'),
        this.paths.chain(t),
      );
    return a;
  }
  get releases() {
    return this.old.releases;
  }
  get writes() {
    return this.old.writes;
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

const bothLedgers = (targets: number) => {
  let m = 0;
  let p = 0;
  return new BothLedgers(
    new JournalLedger(targets, 'chosen', () => ++m),
    new AsTargets(targets, () => ++p),
    targets,
  );
};

describe('transaction journal over paths, model: with empty paths it agrees with the ledger without paths, call by call', () => {
  for (const [name, opt] of MODES) {
    it(`${name}: results, entries, chains, releases, writes, committed values (${SEEDS} seeds)`, () => {
      let calls = 0;
      for (let seed = 1; seed <= SEEDS; seed++) {
        const d = bothLedgers(opt.targets);
        runTrace(d, genTrace(seed, opt), opt.targets);
        expect(d.mismatches, `seed ${seed}`).toEqual([]);
        calls += d.writes.length;
      }
      expect(calls).toBeGreaterThan(SEEDS * 5);
    });
  }
  it('shaped traces (hand-over, fold twins, tag twins) agree too', () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const shapedTraces = [
        [handOverTrace(seed).steps, 2],
        [foldPrefix(seed, true), 3],
        [foldPrefix(seed, false), 3],
        [tagTraces(seed).single, 3],
        [tagTraces(seed).split, 3],
      ] as const;
      for (const [steps, targets] of shapedTraces) {
        const d = bothLedgers(targets);
        runTrace(d, steps, targets);
        expect(d.mismatches, `seed ${seed}`).toEqual([]);
      }
    }
  });
});
