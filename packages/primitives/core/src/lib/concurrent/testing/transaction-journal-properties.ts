/**
 * The properties, twins and pins of a transaction journal, written against a driver so the pure
 * ledger and the real `createTransactionJournal` are judged by the same generators and oracle.
 *
 * Every property J-n has a neuter: a ledger variant that breaks one rule and is shown to turn it
 * red. Every pin KJ-n is a tempting alternative, shown to violate a named property.
 */
import { expect, it } from 'vitest';
import { JournalLedger, type Variant } from './transaction-journal-model';
import {
  FULL,
  foldPrefix,
  genTrace,
  handOverTrace,
  runTrace,
  tagTraces,
  type Counter,
  type GenOptions,
  type JournalDriver,
  type PropertyId,
  type Step,
} from './transaction-journal-oracle';

export const SEEDS = 600;

/** A driver factory: targets, and the clock it shares with the outside caller. */
export type Make = (targets: number, clock: () => number) => JournalDriver;
export const ledger =
  (variant: Variant = 'chosen'): Make =>
  (targets, clock) =>
    new JournalLedger(targets, variant, clock);

export const clocked = (make: Make, targets: number): JournalDriver => {
  let c = 0;
  return make(targets, () => ++c);
};

export interface Sweep {
  readonly failing: Record<PropertyId, number>;
  readonly first: Partial<Record<PropertyId, string>>;
  readonly counts: Record<Counter, number>;
  readonly crashed: number;
}

export function sweep(make: Make, opt: GenOptions, seeds = SEEDS): Sweep {
  const failing = {
    'J-1': 0,
    'J-2': 0,
    'J-4': 0,
    'J-5': 0,
    'J-6': 0,
    'J-7': 0,
    'J-8': 0,
  };
  const first: Partial<Record<PropertyId, string>> = {};
  const counts = {} as Record<Counter, number>;
  let crashed = 0;
  for (let seed = 1; seed <= seeds; seed++) {
    let r;
    try {
      r = runTrace(
        clocked(make, opt.targets),
        genTrace(seed, opt),
        opt.targets,
      );
    } catch {
      crashed++;
      continue;
    }
    for (const p of Object.keys(failing) as PropertyId[]) {
      if (!r.violations[p].length) continue;
      failing[p]++;
      first[p] ??= `seed ${seed}: ${r.violations[p][0]}`;
    }
    for (const [k, v] of Object.entries(r.counts) as [Counter, number][])
      counts[k] = (counts[k] ?? 0) + v;
  }
  return { failing, first, counts, crashed };
}

export const MODES: readonly (readonly [string, GenOptions])[] = [
  [
    'entries only',
    { ...FULL, known: false, visitors: false, invisible: false },
  ],
  ['with known writes', { ...FULL, visitors: false, invisible: false }],
  ['tracked: known and visitor writes', { ...FULL, invisible: false }],
  ['untracked: known and invisible writes', { ...FULL, visitors: false }],
  ['known, visitor and invisible writes', FULL],
  ['with ABA re-landings', { ...FULL, aba: true }],
  ['five targets, six open', { ...FULL, targets: 5, maxOpen: 6, length: 48 }],
  ['one target, high contention', { ...FULL, targets: 1, length: 40 }],
];

export const memo = <T>(f: () => T) => {
  let v: T | undefined;
  return () => (v ??= f());
};

/** Every generated property, for one driver factory; the real journal reuses it. */
export function defineGeneratedProperties(make: Make) {
  const runs = memo(() =>
    MODES.map(([name, opt]) => [name, sweep(make, opt)] as const),
  );
  const clean = (p: PropertyId) => {
    for (const [name, s] of runs()) {
      expect(s.crashed, name).toBe(0);
      expect(s.first[p], name).toBeUndefined();
    }
  };
  const total = (k: Counter) =>
    runs().reduce((n, [, s]) => n + (s.counts[k] ?? 0), 0);

  it('J-1 [PROVEN] every target holds its last surviving write, at every step', () => {
    clean('J-1');
    // non-vacuous: undo restores, hands over and keeps; invisible writers survive in the domain
    expect(total('restored')).toBeGreaterThan(SEEDS);
    expect(total('transferred')).toBeGreaterThan(SEEDS / 2);
    expect(total('kept')).toBeGreaterThan(SEEDS / 2);
    expect(total('invisibleSurvivors')).toBeGreaterThan(SEEDS);
    expect(total('visitorSurvivors')).toBeGreaterThan(SEEDS);
    // exemptions end at the release: those targets are checked again in later spans
    expect(total('recheckedAfterRelease')).toBeGreaterThan(SEEDS);
  });
  it('J-2 [PROVEN] provenance is sound', () => clean('J-2'));
  it('J-4 [PROVEN] fold keeps every seq and the order of the merged log', () => {
    clean('J-4');
    expect(total('folds')).toBeGreaterThan(SEEDS);
  });
  it('J-5 [PROVEN] clear is commit', () => {
    clean('J-5');
    expect(total('clears')).toBeGreaterThan(SEEDS);
  });
  it('J-6 [PROVEN] seq is one monotone clock', () => {
    clean('J-6');
    expect(total('ticks')).toBeGreaterThan(SEEDS / 2);
  });
  it('J-7 [PROVEN] one release per hold span; committed value', () => {
    clean('J-7');
    expect(total('releases')).toBeGreaterThan(SEEDS * 2);
    // committed values are checked through spans in which a known write landed
    expect(total('heldWithKnown')).toBeGreaterThan(SEEDS);
  });
  it('J-8 [PROVEN] undo of a removed entry is a no-op', () => {
    clean('J-8');
    expect(total('removed')).toBeGreaterThan(SEEDS);
  });
  it('tracked targets without ABA are the whole domain; invisible writes leave most of it', () => {
    const [, tracked] = runs()[2];
    const [, unseen] = runs()[3];
    expect(tracked.counts.exempt).toBe(0);
    expect(unseen.counts.exempt).toBeGreaterThan(0);
    expect(unseen.counts.exempt).toBeLessThan(SEEDS * FULL.targets * 0.25);
  });
}
// ─── twin properties: J-3, J-4 (savepoint), J-9 ──────────────────────────────────────────

export const values = (d: JournalDriver, targets: number) =>
  Array.from({ length: targets }, (_, t) => d.read(t));
export const releaseList = (d: JournalDriver) =>
  d.releases.map((r) => `${r.target}:${String(r.value)}`);
export const quiet = (r: ReturnType<typeof runTrace>) =>
  Object.values(r.violations).every((v) => !v.length);

export function handOver(make: Make, seed: number) {
  const { steps, last } = handOverTrace(seed);
  const d = clocked(make, 2);
  const clean = quiet(runTrace(d, steps, 2));
  const ev = d.entries(last).find((e) => e.target === 0);
  if (!ev) return { clean, landsFirstPre: false };
  const pre = ev.pre;
  const p = d.undo(last, ev.seq);
  return {
    clean,
    landsFirstPre:
      pre === 'init:0' && p === 'restored' && d.read(0) === 'init:0',
  };
}

export function foldTwin(make: Make, prefix: readonly Step[]) {
  const a = clocked(make, 3);
  const b = clocked(make, 3);
  const clean = [runTrace(a, prefix, 3), runTrace(b, prefix, 3)].every(quiet);
  a.fold(2, 1);
  const pa = a.restore(1).map((r) => r.provenance);
  const pb = [...b.restore(2), ...b.restore(1)].map((r) => r.provenance);
  return {
    clean,
    values: values(a, 3).join() === values(b, 3).join(),
    releases: releaseList(a).sort().join() === releaseList(b).sort().join(),
    releaseOrder: releaseList(a).join() === releaseList(b).join(),
    /** As SEQUENCES, in walk order (not sorted). */
    provenances: pa.join() === pb.join(),
    pa,
    pb,
    a,
  };
}

export function tagTwin(
  make: Make,
  single: readonly Step[],
  split: readonly Step[],
) {
  const a = clocked(make, 3);
  const b = clocked(make, 3);
  const clean = [runTrace(a, single, 3), runTrace(b, split, 3)].every(quiet);
  const seqs = a
    .entries(1)
    .filter((e) => e.tag === 'a')
    .map((e) => e.seq)
    .reverse();
  const pa = seqs.map((s) => a.undo(1, s));
  const pb = b.restore(101).map((r) => r.provenance);
  return {
    clean,
    same:
      values(a, 3).join() === values(b, 3).join() &&
      pa.join() === pb.join() &&
      releaseList(a).join() === releaseList(b).join(),
    a,
    b,
  };
}

export function defineTwinProperties(make: Make) {
  it('J-3 [PROVEN] hand-over carries the first pre to the last writer', () => {
    for (let seed = 1; seed <= SEEDS; seed++)
      expect(handOver(make, seed), `seed ${seed}`).toEqual({
        clean: true,
        landsFirstPre: true,
      });
  });

  it('J-4 [PROVEN] fold is a savepoint on tracked targets: values, releases, release order', () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const nested = foldTwin(make, foldPrefix(seed, true));
      expect(
        [nested.clean, nested.values, nested.releaseOrder, nested.provenances],
        `seed ${seed}`,
      ).toEqual([true, true, true, true]);
      const crossed = foldTwin(make, foldPrefix(seed, false));
      expect(
        [crossed.clean, crossed.values, crossed.releases],
        `seed ${seed}`,
      ).toEqual([true, true, true]);
    }
  });

  it('open: interleaved inner and outer can release in another order (same releases)', () => {
    let differ = 0;
    for (let seed = 1; seed <= SEEDS; seed++)
      if (!foldTwin(make, foldPrefix(seed, false)).releaseOrder) differ++;
    expect(differ).toBeGreaterThan(0);
    const t = foldTwin(make, [
      { e: 'begin', tx: 1 },
      { e: 'begin', tx: 2 },
      { e: 'set', tx: 1, target: 1 },
      { e: 'set', tx: 2, target: 0 },
      { e: 'set', tx: 1, target: 2 },
    ]);
    expect([t.values, t.releases, t.releaseOrder]).toEqual([true, true, false]);
    expect(releaseList(t.a).map((r) => r.split(':')[0])).toEqual([
      '2',
      '0',
      '1',
    ]); // fold: one walk
  });

  it('limit: invisible writes break fold equivalence (untracked targets)', () => {
    let differ = 0;
    for (let seed = 1; seed <= SEEDS; seed++)
      if (!foldTwin(make, foldPrefix(seed, false, true)).values) differ++;
    expect(differ).toBeGreaterThan(0);
  });

  it('fold provenance follows the walk: interleaved inner and outer can differ (never in values)', () => {
    let differ = 0;
    for (let seed = 1; seed <= SEEDS; seed++)
      if (!foldTwin(make, foldPrefix(seed, false)).provenances) differ++;
    expect(differ).toBeGreaterThan(0);
  });

  it('J-9 [PROVEN] undo by tag equals restoring a transaction of that tag', () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { single, split } = tagTraces(seed);
      const t = tagTwin(make, single, split);
      expect([t.clean, t.same], `seed ${seed}`).toEqual([true, true]);
    }
  });
}
// ─── pinned counterexamples and limits ───────────────────────────────────────────────────

export function drive(make: Make, steps: readonly Step[], targets = 2) {
  const d = clocked(make, targets);
  return { d, r: runTrace(d, steps, targets) };
}

/** The pins, parameterised by the driver under test; alternatives always go through the ledger. */
export function definePins(make: Make) {
  it('KJ-1 blind restore erases a later writer', () => {
    const steps: Step[] = [
      { e: 'begin', tx: 1 },
      { e: 'set', tx: 1, target: 0 },
      { e: 'begin', tx: 2 },
      { e: 'set', tx: 2, target: 0 },
      { e: 'clear', tx: 2 },
      { e: 'restore', tx: 1 },
    ];
    const chosen = drive(make, steps);
    const blind = drive(ledger('blind'), steps);
    expect([chosen.d.read(0), chosen.r.violations['J-1']]).toEqual(['E#2', []]);
    expect(blind.d.read(0)).toBe('init:0');
    expect(blind.r.violations['J-1']).not.toEqual([]);
  });

  it('KJ-2 value compare alone cannot see a known write of an equal value', () => {
    const steps: Step[] = [
      { e: 'begin', tx: 1 },
      { e: 'set', tx: 1, target: 0 },
      { e: 'known', target: 0, aba: true }, // the journal is told of a write of the same value
    ];
    const chosen = drive(make, steps);
    const alone = drive(ledger('value-only'), steps);
    expect(chosen.d.restore(1).map((x) => x.provenance)).toEqual(['kept']);
    expect(alone.d.restore(1).map((x) => x.provenance)).toEqual(['restored']);
    expect([chosen.d.read(0), alone.d.read(0)]).toEqual(['E#1', 'init:0']); // ideal: E#1, the known write
    const full: Step[] = [...steps, { e: 'restore', tx: 1 }];
    expect(drive(make, full).r.violations['J-1']).toEqual([]);
    expect(drive(ledger('value-only'), full).r.violations['J-1']).not.toEqual(
      [],
    );
  });

  it('KJ-3 coalescing makes a tag undo take the other tag with it', () => {
    const single: Step[] = [
      { e: 'begin', tx: 1 },
      { e: 'set', tx: 1, target: 0, tag: 'a' },
      { e: 'set', tx: 1, target: 0, tag: 'b' },
    ];
    const split: Step[] = [
      { e: 'begin', tx: 101 },
      { e: 'begin', tx: 102 },
      { e: 'set', tx: 101, target: 0, tag: 'a' },
      { e: 'set', tx: 102, target: 0, tag: 'b' },
    ];
    const chosen = tagTwin(make, single, split);
    const coalesced = tagTwin(ledger('coalesce'), single, split);
    expect([chosen.same, chosen.a.read(0)]).toEqual([true, 'E#2']);
    expect([coalesced.same, coalesced.a.read(0)]).toEqual([false, 'init:0']); // J-9 violated
  });

  it('KJ-4 fold by copy breaks the order against the external clock', () => {
    const steps: Step[] = [
      { e: 'begin', tx: 1 },
      { e: 'begin', tx: 2 },
      { e: 'set', tx: 2, target: 0 }, // seq 1
      { e: 'tick' }, // the caller's own row: 2
      { e: 'set', tx: 1, target: 1 }, // seq 3
      { e: 'fold', inner: 2, outer: 1 },
    ];
    const chosen = drive(make, steps);
    const copied = drive(ledger('fold-copy'), steps);
    expect(chosen.d.entries(1).map((x) => x.seq)).toEqual([1, 3]);
    expect(chosen.r.violations['J-4']).toEqual([]);
    expect(copied.d.entries(1).map((x) => x.seq)).toEqual([3, 4]); // now after the caller's row 2
    expect(copied.r.violations['J-4']).not.toEqual([]);
  });

  it('KJ-5 release on fold publishes twice per hold span', () => {
    const steps: Step[] = [
      { e: 'begin', tx: 1 },
      { e: 'begin', tx: 2 },
      { e: 'set', tx: 2, target: 0 },
      { e: 'fold', inner: 2, outer: 1 },
      { e: 'restore', tx: 1 },
    ];
    const chosen = drive(make, steps);
    const early = drive(ledger('release-on-fold'), steps);
    expect([releaseList(chosen.d), chosen.r.violations['J-7']]).toEqual([
      ['0:init:0'],
      [],
    ]);
    expect(releaseList(early.d)).toEqual(['0:E#1', '0:init:0']);
    expect(early.r.violations['J-7']).not.toEqual([]);
  });

  it('limit: ABA — an invisible writer re-landing mine is restored over', () => {
    const { d } = drive(make, [
      { e: 'begin', tx: 1 },
      { e: 'set', tx: 1, target: 0 },
      { e: 'invisible', target: 0, aba: true },
    ]);
    expect(d.restore(1).map((x) => x.provenance)).toEqual(['restored']);
    expect(d.read(0)).toBe('init:0'); // the invisible writer's (equal) value is gone
  });

  it('limit: an untracked invisible write between two links is lost to the hand-over', () => {
    const { d } = drive(make, [
      { e: 'begin', tx: 1 },
      { e: 'set', tx: 1, target: 0 }, // E#1
      { e: 'invisible', target: 0, aba: false }, // I#2, no link
      { e: 'begin', tx: 2 },
      { e: 'set', tx: 2, target: 0 }, // E#3, pre I#2
    ]);
    expect(d.restore(1).map((x) => x.provenance)).toEqual(['transferred']);
    expect(d.restore(2).map((x) => x.provenance)).toEqual(['restored']);
    expect(d.read(0)).toBe('init:0'); // a reading that keeps invisible writes as links ends at I#2
  });

  it('committed value is frozen at hold start; a known write mid-span does not move it', () => {
    const steps: Step[] = [
      { e: 'begin', tx: 1 },
      { e: 'set', tx: 1, target: 0 }, // E#1
      { e: 'known', target: 0 }, // K#2
      { e: 'begin', tx: 3 },
      { e: 'set', tx: 3, target: 0 }, // E#3
    ];
    const { d } = drive(make, steps);
    const old = drive(ledger('committed-oldest-pre'), steps).d;
    expect(d.restore(1).map((x) => x.provenance)).toEqual(['kept']);
    expect(old.restore(1).map((x) => x.provenance)).toEqual(['kept']);
    expect([d.isHeld(0), d.committedValue(0)]).toEqual([true, 'init:0']);
    expect(old.committedValue(0)).toBe('K#2'); // the oldest live pre moved with the known link
    d.restore(3);
    expect([d.isHeld(0), d.committedValue(0), d.read(0)]).toEqual([
      false,
      'K#2',
      'K#2',
    ]);
  });

  it('a tracked visitor between two entries: the earlier undo keeps, the later lands the visitor', () => {
    const steps: Step[] = [
      { e: 'begin', tx: 1 },
      { e: 'set', tx: 1, target: 0 }, // A: E#1
      { e: 'visit', target: 0 }, // V#2, a visitor link
      { e: 'begin', tx: 2 },
      { e: 'set', tx: 2, target: 0 }, // B: E#3, pre V#2
    ];
    const walk = (m: Make) => {
      const { d } = drive(m, steps);
      const a = d.undo(1, d.entries(1)[0].seq);
      const b = d.undo(2, d.entries(2)[0].seq);
      return [a, b, d.read(0)];
    };
    expect(walk(make)).toEqual(['kept', 'restored', 'V#2']);
    expect(walk(ledger('visitor-blind'))).toEqual([
      'transferred',
      'restored',
      'init:0',
    ]);
  });

  it('fold over a tracked visitor: inner 1, visitor 2, outer 3 — both paths end at 2', () => {
    const t = foldTwin(make, [
      { e: 'begin', tx: 1 },
      { e: 'begin', tx: 2 },
      { e: 'set', tx: 2, target: 0 }, // inner: E#1
      { e: 'visit', target: 0 }, // V#2
      { e: 'set', tx: 1, target: 0 }, // outer: E#3
    ]);
    expect([t.values, t.releaseOrder, t.a.read(0)]).toEqual([
      true,
      true,
      'V#2',
    ]);
    expect([t.pa, t.pb]).toEqual([
      ['restored', 'kept'],
      ['kept', 'restored'],
    ]); // provenance follows the walk
  });

  it('limit: the same fold over an invisible write (untracked) ends apart', () => {
    const t = foldTwin(make, [
      { e: 'begin', tx: 1 },
      { e: 'begin', tx: 2 },
      { e: 'set', tx: 2, target: 0 },
      { e: 'invisible', target: 0 }, // I#2, no link
      { e: 'set', tx: 1, target: 0 },
    ]);
    expect(t.values).toBe(false);
    expect(t.a.read(0)).toBe('I#2'); // fold, then restore the outer
  });

  it('limit: ABA through a tracked visitor — restored over (a visitor treated as known would keep)', () => {
    const steps: Step[] = [
      { e: 'begin', tx: 1 },
      { e: 'set', tx: 1, target: 0 },
      { e: 'visit', target: 0, aba: true },
    ];
    expect(
      drive(make, steps)
        .d.restore(1)
        .map((x) => x.provenance),
    ).toEqual(['restored']);
    const known = drive(ledger('visitor-as-known'), steps).d;
    expect(known.restore(1).map((x) => x.provenance)).toEqual(['kept']);
  });

  it('fold provenance follows the walk: inner and outer interleaved on one target', () => {
    const t = foldTwin(make, [
      { e: 'begin', tx: 1 },
      { e: 'begin', tx: 2 },
      { e: 'set', tx: 2, target: 0 },
      { e: 'set', tx: 1, target: 0 },
    ]);
    expect([t.values, t.releases]).toEqual([true, true]);
    expect(t.pa).toEqual(['restored', 'restored']); // fold, then restore the outer
    expect(t.pb).toEqual(['transferred', 'restored']); // restore the inner, then the outer
  });
}
