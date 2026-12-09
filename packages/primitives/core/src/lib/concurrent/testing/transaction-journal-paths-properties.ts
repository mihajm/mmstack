/**
 * The properties, twins, pins and memory witnesses of a transaction journal over paths, written
 * against a driver so the pure ledger and the real journal on a real store are judged alike.
 *
 * Every property has a neuter: a ledger variant that breaks one rule and is shown to turn it red.
 * Every pin is a tempting alternative, shown to violate a named property.
 */
import { expect, it } from 'vitest';
import {
  PathLedger,
  type PathVariant,
} from './transaction-journal-paths-model';
import {
  GONE,
  PATHS_FULL,
  genPathTrace,
  initialRoot,
  mulberry32,
  runPathTrace,
  type Path,
  type PathCounter,
  type PathDriver,
  type PathGenOptions,
  type PathPropertyId,
  type PathStep,
  type UndoAnswer,
  type Where,
} from './transaction-journal-paths-oracle';

export const PATH_SEEDS = 600;

/** A driver factory: how many roots, the clock shared with the outside caller, each root's first value. */
export type PathMake = (
  roots: number,
  clock: () => number,
  initial?: (root: number) => unknown,
  /** The roots are not stores: each is one value. */
  oneValue?: boolean,
) => PathDriver;

export const pathLedger =
  (variant: PathVariant = 'chosen'): PathMake =>
  (roots, clock, initial = initialRoot, oneValue = false) =>
    new PathLedger(roots, initial, variant, clock, Object.is, () => oneValue);

export const clockedPaths = (
  make: PathMake,
  roots: number,
  initial?: (root: number) => unknown,
  oneValue?: boolean,
): PathDriver => {
  let c = 0;
  return make(roots, () => ++c, initial, oneValue);
};

const IDS: readonly PathPropertyId[] = [
  'J-1',
  'J-2',
  'J-4',
  'J-5',
  'J-6',
  'J-7',
  'J-8',
];

export interface PathSweep {
  readonly failing: Record<PathPropertyId, number>;
  readonly first: Partial<Record<PathPropertyId, string>>;
  readonly counts: Partial<Record<PathCounter, number>>;
  readonly crashed: number;
  readonly firstCrash?: string;
  /** Traces after which the journal still retained something. */
  readonly leftovers: number;
}

export function sweepPaths(
  make: PathMake,
  opt: PathGenOptions,
  seeds = PATH_SEEDS,
): PathSweep {
  const failing = Object.fromEntries(IDS.map((p) => [p, 0])) as Record<
    PathPropertyId,
    number
  >;
  const first: Partial<Record<PathPropertyId, string>> = {};
  const counts: Partial<Record<PathCounter, number>> = {};
  let crashed = 0;
  let firstCrash: string | undefined;
  let leftovers = 0;
  for (let seed = 1; seed <= seeds; seed++) {
    const d = clockedPaths(make, opt.roots, undefined, opt.oneValue);
    let r;
    try {
      r = runPathTrace(d, genPathTrace(seed, opt), opt.roots);
    } catch (e) {
      crashed++;
      firstCrash ??= `seed ${seed}: ${String((e as Error)?.stack ?? e)}`;
      continue;
    }
    for (const p of IDS) {
      if (!r.violations[p].length) continue;
      failing[p]++;
      first[p] ??= `seed ${seed}: ${r.violations[p][0]}`;
    }
    for (const [k, v] of Object.entries(r.counts) as [PathCounter, number][])
      counts[k] =
        k === 'peakLinks' ? Math.max(counts[k] ?? 0, v) : (counts[k] ?? 0) + v;
    const left = d.retained();
    if (left.chains || left.links || left.frozen || left.entries) leftovers++;
  }
  return { failing, first, counts, crashed, firstCrash, leftovers };
}

const off = { known: false, visitors: false, invisible: false };
export const PATH_MODES: readonly (readonly [string, PathGenOptions])[] = [
  ['entries only', { ...PATHS_FULL, ...off }],
  ['with known writes', { ...PATHS_FULL, ...off, known: true }],
  ['tracked: known and visitor writes', { ...PATHS_FULL, invisible: false }],
  ['untracked: known and invisible writes', { ...PATHS_FULL, visitors: false }],
  ['known, visitor and invisible writes', PATHS_FULL],
  ['with values written again', { ...PATHS_FULL, aba: true }],
  [
    'three roots, six open',
    { ...PATHS_FULL, roots: 3, maxOpen: 6, length: 52 },
  ],
  ['one root, high contention', { ...PATHS_FULL, roots: 1, length: 44 }],
  ['leaves only', { ...PATHS_FULL, invisible: false, shapes: 3 }],
  [
    'parents and children of held paths',
    { ...PATHS_FULL, invisible: false, bias: 0.45 },
  ],
  ['roots that are not stores', { ...PATHS_FULL, oneValue: true }],
];
/** The index of the tracked mode in `PATH_MODES`. */
const TRACKED = 2;
const UNTRACKED = 3;

export const memoize = <T>(f: () => T) => {
  let v: T | undefined;
  return () => (v ??= f());
};

/** Every generated property, for one driver factory. */
export function defineGeneratedPathProperties(make: PathMake) {
  const runs = memoize(() =>
    PATH_MODES.map(([name, opt]) => [name, sweepPaths(make, opt)] as const),
  );
  const clean = (p: PathPropertyId) => {
    for (const [name, s] of runs()) {
      expect(s.firstCrash, name).toBeUndefined();
      expect(s.first[p], name).toBeUndefined();
    }
  };
  const total = (k: PathCounter) =>
    runs().reduce((n, [, s]) => n + (s.counts[k] ?? 0), 0);

  it('J-1 [PROVEN] every root holds, at every node, its last surviving write, at every step', () => {
    clean('J-1');
    expect(total('restored')).toBeGreaterThan(PATH_SEEDS);
    expect(total('transferred')).toBeGreaterThan(PATH_SEEDS / 2);
    expect(total('kept')).toBeGreaterThan(PATH_SEEDS / 2);
    expect(total('invisibleSurvivors')).toBeGreaterThan(PATH_SEEDS);
    expect(total('visitorSurvivors')).toBeGreaterThan(PATH_SEEDS);
    expect(total('recheckedAfterRelease')).toBeGreaterThan(PATH_SEEDS);
  });
  it('a root that is not a store is one value: every undo of such a root judges one unit', () => {
    const [, plain] = runs()[runs().length - 1];
    expect(plain.counts.manyUnits ?? 0).toBe(0);
    expect(plain.counts.handedOn ?? 0).toBe(0);
    expect(plain.counts.restored ?? 0).toBeGreaterThan(PATH_SEEDS);
  });
  it('J-1 reaches the rare machinery: fields written into a unit taken back, units handed on with their fields', () => {
    expect(total('patched')).toBeGreaterThan(PATH_SEEDS / 4);
    expect(total('adoptedFields')).toBeGreaterThan(PATH_SEEDS / 20);
  });
  it('J-1 reaches what paths add: entries of several units, units that are records, units handed on, undos whose units differ, writes through an index of a plain array', () => {
    expect(total('manyUnits')).toBeGreaterThan(PATH_SEEDS / 2);
    expect(total('recordUnits')).toBeGreaterThan(PATH_SEEDS);
    expect(total('handedOn')).toBeGreaterThan(PATH_SEEDS / 4);
    expect(total('mixed')).toBeGreaterThan(PATH_SEEDS / 10);
    expect(total('throughArray')).toBeGreaterThan(PATH_SEEDS);
    expect(total('unitsRestored')).toBeGreaterThan(PATH_SEEDS);
    expect(total('unitsTransferred')).toBeGreaterThan(PATH_SEEDS / 2);
    expect(total('unitsKept')).toBeGreaterThan(PATH_SEEDS / 2);
  });
  it('J-2 [PROVEN] provenance is sound, unit by unit and as one word', () =>
    clean('J-2'));
  it('J-4 [PROVEN] fold keeps every seq and the order of the merged log', () => {
    clean('J-4');
    expect(total('folds')).toBeGreaterThan(PATH_SEEDS);
  });
  it('J-5 [PROVEN] clear is commit', () => {
    clean('J-5');
    expect(total('clears')).toBeGreaterThan(PATH_SEEDS);
    expect(total('clearedSurvivors')).toBeGreaterThan(PATH_SEEDS);
  });
  it('J-6 [PROVEN] seq is one monotone clock', () => {
    clean('J-6');
    expect(total('ticks')).toBeGreaterThan(PATH_SEEDS / 2);
  });
  it('J-7 [PROVEN] one release per hold span of a root; committed value', () => {
    clean('J-7');
    expect(total('releases')).toBeGreaterThan(PATH_SEEDS * 2);
    expect(total('heldWithKnown')).toBeGreaterThan(PATH_SEEDS);
  });
  it('J-8 [PROVEN] undo of a removed entry is a no-op', () => {
    clean('J-8');
    expect(total('removed')).toBeGreaterThan(PATH_SEEDS);
  });
  it('tracked roots are in the domain but for a consult over a value written again; invisible writes leave most of it', () => {
    const share = (s: PathSweep) =>
      (s.counts.exemptRootSteps ?? 0) /
      ((s.counts.checkedRootSteps ?? 0) + (s.counts.exemptRootSteps ?? 0));
    const [, tracked] = runs()[TRACKED];
    const [, unseen] = runs()[UNTRACKED];
    expect(share(tracked)).toBeLessThan(0.005);
    expect(unseen.counts.exempt ?? 0).toBeGreaterThan(0);
    for (const [name, s] of runs()) expect(share(s), name).toBeLessThan(0.03);
  });
  it('M-1 [PROVEN] nothing is retained once nothing is held', () => {
    for (const [name, s] of runs()) expect(s.leftovers, name).toBe(0);
  });
}

// ─── twin properties: J-3, J-4 (savepoint), J-9 ──────────────────────────────────────────

/** A value as text, records with their keys in order: an undo restores values, not the order of keys. */
const show = (v: unknown): string =>
  v === GONE
    ? '<gone>'
    : (JSON.stringify(v, (_, x: unknown) =>
        x !== null && typeof x === 'object' && !Array.isArray(x)
          ? Object.fromEntries(
              Object.entries(x).sort(([a], [b]) => a.localeCompare(b)),
            )
          : x,
      ) ?? String(v));
export const rootValues = (d: PathDriver, roots: number) =>
  Array.from({ length: roots }, (_, t) => d.read(t));
export const releaseTexts = (d: PathDriver) =>
  d.releases.map((r) => `${r.root}:${show(r.value)}`);
export const quietPaths = (r: ReturnType<typeof runPathTrace>) =>
  Object.values(r.violations).every((v) => !v.length);
/** Two drivers hold their own objects: compared as text, arrays included. */
const sameRoots = (a: PathDriver, b: PathDriver, roots: number) =>
  rootValues(a, roots).every((v, t) => show(v) === show(b.read(t)));
const anywhere = (r: () => number, roots: number): Where => ({
  root: Math.floor(r() * roots),
  pick: Math.floor(r() * 64),
  shape: Math.floor(r() * PATHS_FULL.shapes),
});

const HANDED: Path = ['b', 'c'];
/**
 * J-3: writers 1..k (k = 3..5) each write `b.c` of root 0 (tag `a`) in order, with noise on paths
 * that do not overlap it; then every writer but the last undoes its entry, in a seeded order.
 */
export function handOverPathTrace(seed: number): {
  readonly steps: PathStep[];
  readonly last: number;
} {
  const r = mulberry32(seed);
  const k = 3 + Math.floor(r() * 3);
  const writers = Array.from({ length: k }, (_, i) => i + 1);
  const steps: PathStep[] = writers.map((tx) => ({ e: 'begin', tx }));
  const aside: readonly Path[] = [
    ['a'],
    ['k', 'i1', 'n'],
    ['rows'],
    ['b', 'd'],
  ];
  for (const tx of writers) {
    steps.push({
      e: 'set',
      tx,
      root: 0,
      pick: 0,
      shape: 0,
      at: HANDED,
      tag: 'a',
    });
    const x = r();
    const where: Where = {
      root: 0,
      pick: 0,
      shape: Math.floor(r() * 3),
      at: aside[Math.floor(r() * aside.length)],
    };
    if (x < 0.4)
      steps.push({ e: 'set', tx: 1 + Math.floor(r() * k), ...where, tag: 'b' });
    else if (x < 0.6) steps.push({ e: 'visit', ...where });
    else if (x < 0.8) steps.push({ e: 'known', ...where });
  }
  const order = writers.slice(0, -1);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  for (const tx of order) steps.push({ e: 'undo-tag', tx, tag: 'a' });
  return { steps, last: k };
}

export function handOverPaths(make: PathMake, seed: number) {
  const { steps, last } = handOverPathTrace(seed);
  const d = clockedPaths(make, 1);
  const first = (d.read(0) as { b: { c: unknown } }).b.c;
  const clean = quietPaths(runPathTrace(d, steps, 1));
  const ev = d.entries(last).find((e) => e.path.join() === HANDED.join());
  if (!ev) return { clean, landsFirstPre: false };
  const answer = d.undo(last, ev.seq);
  return {
    clean,
    landsFirstPre:
      answer.word === 'restored' &&
      (d.read(0) as { b: { c: unknown } }).b.c === first,
  };
}

/**
 * J-4: outer = 1 opens first, a bystander 3 writes throughout, inner = 2 opens later. Known and
 * visitor writes everywhere; invisible writes only when `invisible`. `nested`: the outer writes
 * nothing once the inner is open. Both stay open; the caller performs the ending.
 */
export function foldPathPrefix(
  seed: number,
  nested: boolean,
  invisible = false,
  roots = 2,
): PathStep[] {
  const r = mulberry32(seed);
  const w = () => anywhere(r, roots);
  const steps: PathStep[] = [
    { e: 'begin', tx: 1 },
    { e: 'begin', tx: 3 },
  ];
  const noise = () => {
    const x = r();
    if (x < 0.12) steps.push({ e: 'known', ...w() });
    else if (x < 0.27) steps.push({ e: 'visit', ...w() });
    else if (x < 0.35 && invisible) steps.push({ e: 'invisible', ...w() });
    else if (x < 0.45)
      steps.push({ e: 'undo', tx: 3, pick: Math.floor(r() * 4) });
    else if (x < 0.5) steps.push({ e: 'tick' });
    else steps.push({ e: 'set', tx: 3, ...w() });
  };
  for (let i = 0; i < 6; i++) {
    if (r() < 0.6) steps.push({ e: 'set', tx: 1, ...w() });
    else noise();
  }
  steps.push({ e: 'begin', tx: 2 });
  for (let i = 0; i < 10; i++) {
    const x = r();
    if (x < 0.4) steps.push({ e: 'set', tx: 2, ...w() });
    else if (x < 0.6 && !nested) steps.push({ e: 'set', tx: 1, ...w() });
    else noise();
  }
  return steps;
}

const words = (
  xs: readonly { readonly answer: UndoAnswer }[],
): readonly string[] => xs.map((x) => x.answer.word);

/** A driver that remembers the words of its restores, in order. */
function remembering(d: PathDriver): {
  readonly driver: PathDriver;
  readonly said: string[];
} {
  const said: string[] = [];
  const driver = new Proxy(d, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (prop === 'restore')
        return (tx: number) => {
          const out = target.restore(tx);
          said.push(...out.map((x) => x.answer.word));
          return out;
        };
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { driver, said };
}

/**
 * Fold the inner into the outer and restore the outer, against restoring the inner and then the
 * outer. `limit`: one of the two runs left the checked domain (a consult over a value an unseen
 * writer wrote again), where the two paths may end apart.
 */
export function foldTwinPaths(
  make: PathMake,
  prefix: readonly PathStep[],
  roots = 2,
  initial?: (root: number) => unknown,
) {
  const a = remembering(clockedPaths(make, roots, initial));
  const b = remembering(clockedPaths(make, roots, initial));
  const ra = runPathTrace(
    a.driver,
    [...prefix, { e: 'fold', inner: 2, outer: 1 }, { e: 'restore', tx: 1 }],
    roots,
  );
  const rb = runPathTrace(
    b.driver,
    [...prefix, { e: 'restore', tx: 2 }, { e: 'restore', tx: 1 }],
    roots,
  );
  return {
    clean: quietPaths(ra) && quietPaths(rb),
    limit: ra.exemptions.length + rb.exemptions.length > 0,
    values: sameRoots(a.driver, b.driver, roots),
    releases:
      releaseTexts(a.driver).sort().join('|') ===
      releaseTexts(b.driver).sort().join('|'),
    releaseOrder:
      releaseTexts(a.driver).join('|') === releaseTexts(b.driver).join('|'),
    provenances: a.said.join() === b.said.join(),
    pa: a.said,
    pb: b.said,
    a: a.driver,
    b: b.driver,
  };
}

/**
 * J-9: the same trace twice. In `single`, transaction 1 writes with tags `a` and `b`; in `split`,
 * those writes go to 101 (`a`) and 102 (`b`). Bystanders 2 and 3 write, undo and commit alike;
 * known and visitor writes land alike.
 */
export function tagPathTraces(
  seed: number,
  roots = 2,
): { readonly single: PathStep[]; readonly split: PathStep[] } {
  const r = mulberry32(seed);
  const w = () => anywhere(r, roots);
  const single: PathStep[] = [{ e: 'begin', tx: 1 }];
  const split: PathStep[] = [
    { e: 'begin', tx: 101 },
    { e: 'begin', tx: 102 },
  ];
  const both = (s: PathStep) => {
    single.push(s);
    split.push(s);
  };
  both({ e: 'begin', tx: 2 });
  both({ e: 'begin', tx: 3 });
  for (let i = 0; i < 18; i++) {
    const x = r();
    if (x < 0.4) {
      const tag = r() < 0.5 ? 'a' : 'b';
      const where = w();
      single.push({ e: 'set', tx: 1, ...where, tag });
      split.push({ e: 'set', tx: tag === 'a' ? 101 : 102, ...where, tag });
    } else if (x < 0.66)
      both({ e: 'set', tx: 2 + Math.floor(r() * 2), ...w() });
    else if (x < 0.74) both({ e: 'known', ...w() });
    else if (x < 0.84) both({ e: 'visit', ...w() });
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

export function tagTwinPaths(
  make: PathMake,
  single: readonly PathStep[],
  split: readonly PathStep[],
  roots = 2,
) {
  const a = clockedPaths(make, roots);
  const b = clockedPaths(make, roots);
  const clean = [
    runPathTrace(a, single, roots),
    runPathTrace(b, split, roots),
  ].every(quietPaths);
  const seqs = a
    .entries(1)
    .filter((e) => e.tag === 'a')
    .map((e) => e.seq)
    .reverse();
  const pa = seqs.map((s) => a.undo(1, s).word);
  const pb = words(b.restore(101));
  return {
    clean,
    same:
      sameRoots(a, b, roots) &&
      pa.join() === pb.join() &&
      releaseTexts(a).join('|') === releaseTexts(b).join('|'),
    a,
    b,
  };
}

export function defineTwinPathProperties(make: PathMake) {
  it('J-3 [PROVEN] hand-over carries the first pre to the last writer of a path', () => {
    for (let seed = 1; seed <= PATH_SEEDS; seed++)
      expect(handOverPaths(make, seed), `seed ${seed}`).toEqual({
        clean: true,
        landsFirstPre: true,
      });
  });

  it('J-4 [PROVEN] fold is a savepoint on tracked roots: values, releases, release order', () => {
    let compared = 0;
    for (let seed = 1; seed <= PATH_SEEDS; seed++) {
      const nested = foldTwinPaths(make, foldPathPrefix(seed, true));
      expect(nested.clean, `seed ${seed}`).toBe(true);
      if (!nested.limit) {
        compared++;
        expect(
          [nested.values, nested.releaseOrder, nested.provenances],
          `seed ${seed}`,
        ).toEqual([true, true, true]);
      }
      const crossed = foldTwinPaths(make, foldPathPrefix(seed, false));
      expect(crossed.clean, `seed ${seed}`).toBe(true);
      if (!crossed.limit) {
        compared++;
        expect([crossed.values, crossed.releases], `seed ${seed}`).toEqual([
          true,
          true,
        ]);
      }
    }
    // the limit (an unseen writer wrote a value again) leaves most traces in
    expect(compared).toBeGreaterThan(PATH_SEEDS * 2 * 0.85);
  });

  it('J-9 [PROVEN] undo by tag equals restoring a transaction of that tag', () => {
    for (let seed = 1; seed <= PATH_SEEDS; seed++) {
      const { single, split } = tagPathTraces(seed);
      const t = tagTwinPaths(make, single, split);
      expect([t.clean, t.same], `seed ${seed}`).toEqual([true, true]);
    }
  });
}

// ─── pins ────────────────────────────────────────────────────────────────────────────────

/** One transaction-less write at a named path with a named value. */
const at = (path: Path, value: unknown): Where => ({
  root: 0,
  pick: 0,
  shape: 0,
  at: path,
  put: { value },
});
const set = (
  tx: number,
  path: Path,
  value: unknown,
  tag?: string,
): PathStep => ({
  e: 'set',
  tx,
  ...at(path, value),
  ...(tag ? { tag } : {}),
});
const begin = (tx: number): PathStep => ({ e: 'begin', tx });

export function drivePaths(
  make: PathMake,
  first: unknown,
  steps: readonly PathStep[],
) {
  const d = clockedPaths(make, 1, () => structuredClone(first));
  return { d, r: runPathTrace(d, steps, 1) };
}

/** Run `steps`, then undo the entries of each listed transaction, oldest transaction first. */
function undoing(
  make: PathMake,
  first: unknown,
  steps: readonly PathStep[],
  txs: readonly number[],
) {
  const full: PathStep[] = [
    ...steps,
    ...txs.map((tx): PathStep => ({ e: 'restore', tx })),
  ];
  const { d, r } = drivePaths(make, first, full);
  return { value: d.read(0), red: r.violations['J-1'].length > 0, r };
}

/** The pins, parameterised by the driver under test; alternatives always go through the ledger. */
export function definePathPins(make: PathMake) {
  it('a parent write is a write to each leaf it changes: undo hands one leaf on and takes the other back', () => {
    const steps = [
      begin(1),
      begin(2),
      set(1, [], { x: 1, y: 1 }),
      set(2, ['x'], 2),
    ];
    const { d } = drivePaths(make, { x: 0, y: 0 }, steps);
    const answer = d.undo(1, d.entries(1)[0].seq);
    expect(answer.word).toBe('restored');
    expect(
      [...answer.units].sort((a, b) => a.path.localeCompare(b.path)),
    ).toEqual([
      { path: '["x"]', provenance: 'transferred' },
      { path: '["y"]', provenance: 'restored' },
    ]);
    expect(d.read(0)).toEqual({ x: 2, y: 0 });
    // the rule as first stated: one line at the named path, the later child write takes it over whole
    const whole = undoing(
      pathLedger('whole-at-named'),
      { x: 0, y: 0 },
      steps,
      [1],
    );
    expect([whole.value, whole.red]).toEqual([{ x: 2, y: 1 }, true]);
    expect(undoing(make, { x: 0, y: 0 }, steps, [1]).red).toBe(false);
  });

  it('a chain per member: a parent write brings back what a member undo took away', () => {
    const first = { addr: { city: 'a', zip: '1' } };
    const steps = [
      begin(1),
      begin(2),
      set(1, ['addr', 'city'], 'b'),
      set(2, ['addr'], { city: 'x', zip: '9' }),
    ];
    const chosen = undoing(make, first, steps, [1, 2]);
    const member = undoing(
      pathLedger('chain-per-member'),
      first,
      steps,
      [1, 2],
    );
    expect([chosen.value, chosen.red]).toEqual([first, false]);
    expect([member.value, member.red]).toEqual([
      { addr: { city: 'b', zip: '1' } },
      true,
    ]);
  });

  it('the whole root as one target: a field edit of zip keeps the undone write of city', () => {
    const first = { city: 'a', zip: '1' };
    const steps: PathStep[] = [
      begin(1),
      set(1, ['city'], 'b'),
      { e: 'visit', ...at(['zip'], '2') },
    ];
    const chosen = undoing(make, first, steps, [1]);
    const whole = undoing(pathLedger('root-only'), first, steps, [1]);
    expect([chosen.value, chosen.red]).toEqual([
      { city: 'a', zip: '2' },
      false,
    ]);
    expect([whole.value, whole.red]).toEqual([{ city: 'b', zip: '2' }, true]);
  });

  it('a release per path fires while the root is still held', () => {
    const steps: PathStep[] = [
      begin(1),
      set(1, ['a'], 1),
      set(1, ['b', 'c'], 2),
      { e: 'undo', tx: 1, pick: 0 },
    ];
    const first = { a: 0, b: { c: 0 } };
    const chosen = drivePaths(make, first, steps);
    const perPath = drivePaths(pathLedger('release-per-path'), first, steps);
    expect([chosen.d.releases.length, chosen.r.violations['J-7']]).toEqual([
      0,
      [],
    ]);
    expect(perPath.d.releases.length).toBe(1);
    expect(perPath.r.violations['J-7']).not.toEqual([]);
  });

  it('a plain array is one value; walked by position, an undo lands in the row that moved in', () => {
    const one = { id: 1, n: 'X' };
    const two = { id: 2, n: 'b' };
    const edited = { id: 2, n: 'X' };
    const first = () => ({ rows: [one, two] });
    const steps: PathStep[] = [
      begin(1),
      set(1, ['rows'], [one, edited]),
      { e: 'visit', ...at(['rows'], [edited, one]) },
      { e: 'restore', tx: 1 },
    ];
    const run = (m: PathMake) => {
      const d = clockedPaths(m, 1, first);
      const r = runPathTrace(d, steps, 1);
      return [d.read(0), r.violations['J-1'].length > 0];
    };
    expect(run(make)).toEqual([{ rows: [edited, one] }, false]);
    expect(run(pathLedger('array-by-index'))).toEqual([
      { rows: [edited, { id: 1, n: 'b' }] },
      true,
    ]);
  });

  it('cost of one value: another writer in any row of a plain array keeps this row', () => {
    const steps: PathStep[] = [
      begin(1),
      set(1, ['rows'], ['mine', 'r1']),
      { e: 'visit', ...at(['rows'], ['mine', 'theirs']) },
    ];
    const { d } = drivePaths(make, { rows: ['r0', 'r1'] }, steps);
    expect(d.restore(1).map((x) => x.answer.word)).toEqual(['kept']);
    expect(d.read(0)).toEqual({ rows: ['mine', 'theirs'] });
  });

  it('a visitor link between two entries is needed: merged into an earlier one, the hand-over erases a visitor write', () => {
    const steps: PathStep[] = [
      begin(1),
      begin(2),
      begin(3),
      set(1, ['a'], 1),
      { e: 'visit', ...at(['a'], 2) },
      set(2, ['a'], 3),
      { e: 'visit', ...at(['a'], 4) },
      set(3, ['a'], 5),
    ];
    const chosen = undoing(make, { a: 0 }, steps, [2, 3]);
    const merged = undoing(
      pathLedger('visitor-before-firm'),
      { a: 0 },
      steps,
      [2, 3],
    );
    expect([chosen.value, chosen.red]).toEqual([{ a: 4 }, false]);
    expect([merged.value, merged.red]).toEqual([{ a: 2 }, true]);
  });

  it('a created object is one unit: handed to the entry that wrote inside it, taken back whole with it', () => {
    const first = { draft: null };
    const steps = [
      begin(1),
      begin(2),
      set(1, ['draft'], { name: '', dose: 5 }),
      set(2, ['draft', 'name'], 'n'),
    ];
    const { d } = drivePaths(make, first, steps);
    expect(d.undo(1, d.entries(1)[0].seq).word).toBe('transferred');
    expect(d.read(0)).toEqual({ draft: { name: 'n', dose: 5 } });
    expect(d.restore(2).map((x) => x.answer.word)).toEqual(['restored']);
    expect(d.read(0)).toEqual(first);
    // walked field by field, the creator's undo leaves a record no writer wrote
    const fieldwise = undoing(pathLedger('fieldwise'), first, steps, [1]);
    expect([fieldwise.value, fieldwise.red]).toEqual([
      { draft: { name: 'n' } },
      true,
    ]);
  });

  it('consequence: a visitor edit inside a created object keeps the whole object', () => {
    const steps: PathStep[] = [
      begin(1),
      set(1, ['draft'], { name: '', dose: 5 }),
      { e: 'visit', ...at(['draft', 'name'], 'typed') },
    ];
    const { d, r } = drivePaths(make, { draft: null }, steps);
    expect(d.restore(1).map((x) => x.answer.word)).toEqual(['kept']);
    expect(d.read(0)).toEqual({ draft: { name: 'typed', dose: 5 } });
    expect(quietPaths(r)).toBe(true);
  });

  it('a row added to a record keyed by id: untouched it is taken back, edited it stays whole', () => {
    const first = { k: { i1: { n: 'a', m: 'b' } } };
    const add = set(1, ['k', 'i2'], { n: 'c', m: 'd' });
    const plain = drivePaths(make, first, [begin(1), add]);
    expect(plain.d.restore(1).map((x) => x.answer.word)).toEqual(['restored']);
    expect(plain.d.read(0)).toEqual(first);
    const edited = drivePaths(make, first, [
      begin(1),
      add,
      { e: 'visit', ...at(['k', 'i2', 'n'], 'typed') },
    ]);
    expect(edited.d.restore(1).map((x) => x.answer.word)).toEqual(['kept']);
    expect(edited.d.read(0)).toEqual({
      k: { i1: { n: 'a', m: 'b' }, i2: { n: 'typed', m: 'd' } },
    });
  });

  it('a write of an equal value is still a link: a known one keeps the undo from writing', () => {
    const steps: PathStep[] = [
      begin(1),
      set(1, ['x'], 'v1'),
      { e: 'known', ...at(['x'], 'v1') },
    ];
    const chosen = undoing(make, { x: 'v0' }, steps, [1]);
    const silent = undoing(
      pathLedger('no-named-unit'),
      { x: 'v0' },
      steps,
      [1],
    );
    expect([chosen.value, chosen.red]).toEqual([{ x: 'v1' }, false]);
    expect([silent.value, silent.red]).toEqual([{ x: 'v0' }, true]);
  });

  it('without links across paths the creator of an object is never undone', () => {
    const first = { q: null };
    const steps = [
      begin(1),
      begin(2),
      set(1, ['q'], { x: 1, y: 2 }),
      set(2, ['q', 'x'], 5),
    ];
    const chosen = undoing(make, first, steps, [1, 2]);
    const apart = undoing(pathLedger('no-overlap'), first, steps, [1, 2]);
    expect([chosen.value, chosen.red]).toEqual([first, false]);
    expect([apart.value, apart.red]).toEqual([{ q: { x: 1, y: 2 } }, true]);
  });

  it('by reference, a field taken back inside an object keeps the object forever', () => {
    const first = { q: null };
    const steps = [
      begin(1),
      begin(2),
      set(1, ['q'], { x: 1, y: 2 }),
      set(2, ['q', 'x'], 5),
    ];
    const byReference = undoing(
      pathLedger('reference-consult'),
      first,
      steps,
      [1, 2],
    );
    expect([byReference.value, byReference.red]).toEqual([
      { q: { x: 1, y: 2 } },
      true,
    ]);
  });

  it('a unit is written back only under a record', () => {
    const first = { q: { x: 1, z: 0 } };
    const steps: PathStep[] = [
      begin(1),
      set(1, ['q'], { z: 0 }),
      { e: 'visit', ...at(['q'], 'S') },
    ];
    const chosen = undoing(make, first, steps, [1]);
    const anyway = undoing(pathLedger('no-parent-check'), first, steps, [1]);
    expect([chosen.value, chosen.red]).toEqual([{ q: 'S' }, false]);
    expect(anyway.red).toBe(true);
  });

  it('a field beneath a unit that is taken back writes the pre it was handed into it', () => {
    const first = { q: { x: 0 } };
    const steps = [
      begin(1),
      begin(2),
      set(1, ['q', 'x'], 1),
      set(2, ['q'], null),
    ];
    const chosen = undoing(make, first, steps, [1, 2]);
    const unpatched = undoing(pathLedger('no-patch'), first, steps, [1, 2]);
    expect([chosen.value, chosen.red]).toEqual([first, false]);
    expect([unpatched.value, unpatched.red]).toEqual([{ q: { x: 1 } }, true]);
  });

  it('a signal that is not a store root keeps the reference rule and gets its old object back', () => {
    const first = { a: 0 };
    const mine = { a: 1 };
    const run = (oneValue: boolean, visitor: unknown) => {
      const d = clockedPaths(make, 1, () => first, oneValue);
      d.begin(1);
      d.set(1, 0, [], mine);
      if (visitor) d.visit(0, [], visitor);
      return [d.restore(1).map((x) => x.answer.word), d.read(0)] as const;
    };
    const alone = run(true, undefined);
    expect(alone[0]).toEqual(['restored']);
    expect(alone[1]).toBe(first);
    // an equal object from another writer is another value: kept, as the journal without paths keeps it
    const other = { a: 1 };
    const plain = run(true, other);
    expect(plain[0]).toEqual(['kept']);
    expect(plain[1]).toBe(other);
    // a store root is walked: the same trace is the limit of a value written again
    expect(run(false, { a: 1 })).toEqual([['restored'], { a: 0 }]);
  });

  it('the fields of a unit taken back are written outer first (found in review)', () => {
    const first = { a: { x: { y: 0 } } };
    const steps = [
      begin(1),
      begin(2),
      begin(3),
      set(1, ['a', 'x', 'y'], 1),
      set(2, ['a', 'x'], 's'),
      set(3, ['a'], 't'),
    ];
    const chosen = undoing(make, first, steps, [1, 2, 3]);
    const deepFirst = undoing(
      pathLedger('deep-fields-first'),
      first,
      steps,
      [1, 2, 3],
    );
    expect([chosen.value, chosen.red]).toEqual([first, false]);
    expect([deepFirst.value, deepFirst.red]).toEqual([
      { a: { x: { y: 1 } } },
      true,
    ]);
  });

  it('a write to a record is a write of an equal value to each held field it did not change (found in review)', () => {
    const first = { a: { x: 0, y: 0 } };
    const run = (m: PathMake, written: unknown) =>
      undoing(
        m,
        first,
        [
          begin(1),
          set(1, ['a', 'x'], 1),
          { e: 'known', ...at(['a'], written) },
        ],
        [1],
      );
    // the known write changed y and wrote x as it stood: x is its write too
    const sibling = run(make, { x: 1, y: 5 });
    expect([sibling.value, sibling.red]).toEqual([
      { a: { x: 1, y: 5 } },
      false,
    ]);
    const equal = run(make, { x: 1, y: 0 });
    expect([equal.value, equal.red]).toEqual([{ a: { x: 1, y: 0 } }, false]);
    const silent = run(pathLedger('no-named-unit'), { x: 1, y: 5 });
    expect([silent.value, silent.red]).toEqual([{ a: { x: 0, y: 5 } }, true]);
    // the record half alone: explicit equal writes kept, a record write read as only its changes
    const delta = run(pathLedger('record-delta'), { x: 1, y: 5 });
    expect([delta.value, delta.red]).toEqual([{ a: { x: 0, y: 5 } }, true]);
  });

  it('a unit handed to an entry that wrote inside it takes its fields along, whether the heir is undone or commits', () => {
    const first = { q: { x: 0 } };
    const prefix: PathStep[] = [
      begin(1),
      begin(2),
      begin(3),
      begin(4),
      set(1, ['q', 'x'], 1),
      set(4, ['q'], 'S'),
      set(2, ['q'], { x: 5 }),
      set(3, ['q', 'x'], 7),
      { e: 'restore', tx: 2 },
      { e: 'restore', tx: 4 },
    ];
    const ending = (m: PathMake, heir: 'restore' | 'clear') => {
      const { d, r } = drivePaths(m, first, [
        ...prefix,
        { e: heir, tx: 3 },
        { e: 'restore', tx: 1 },
      ]);
      return [d.read(0), quietPaths(r), d.retained().links] as const;
    };
    expect(ending(make, 'restore')).toEqual([first, true, 0]);
    expect(ending(make, 'clear')).toEqual([{ q: { x: 7 } }, true, 0]);
    const dropped = ending(pathLedger('adopt-drops-fields'), 'restore');
    expect(dropped[1]).toBe(false);
    // the fields change owner with their unit: left with the undone entry, the heir's commit misses them
    const stayed = ending(pathLedger('adopt-fields-stay'), 'clear');
    expect([stayed[1], stayed[2]]).toEqual([false, 2]);
  });

  it('a unit that is handed a pre reads its fields from that pre again (found by the generator, once it made handed units with fields)', () => {
    const first = { k: { i: 0 } };
    const steps = [
      begin(1),
      begin(2),
      begin(3),
      set(1, ['k'], 'S'),
      set(2, ['k'], { x: 1 }),
      set(1, ['k', 'x'], 2),
      { e: 'restore', tx: 2 } as PathStep,
      set(3, ['k'], null),
    ];
    const chosen = undoing(make, first, steps, [1, 3]);
    const stale = undoing(pathLedger('no-rebase'), first, steps, [1, 3]);
    expect([chosen.value, chosen.red]).toEqual([first, false]);
    expect([stale.value, stale.red]).toEqual([{ k: { i: 0, x: 1 } }, true]);
  });

  it('an entry undone in a transaction that was then folded is removed for the outer one too', () => {
    const d = clockedPaths(make, 1, () => ({ a: 0 }));
    d.begin(1);
    d.begin(2);
    d.set(2, 0, ['a'], 1);
    const seq = d.entries(2)[0].seq;
    expect(d.undo(2, seq).word).toBe('restored');
    d.fold(2, 1);
    expect(d.undo(1, seq).word).toBe('removed');
  });

  it('a write under something that is not a record is dropped; its entry answers kept', () => {
    const { d, r } = drivePaths(make, { n: null }, [
      begin(1),
      set(1, ['n', 'x'], 'v'),
    ]);
    expect(d.read(0)).toEqual({ n: null });
    expect(d.entries(1).length).toBe(1);
    expect(d.restore(1).map((x) => x.answer.word)).toEqual(['kept']);
    expect(quietPaths(r)).toBe(true);
  });

  it('a record written whole may hold an own __proto__ key and gets it back; a member write named __proto__ is dropped', () => {
    const own = (v: unknown) => Object.hasOwn(v as object, '__proto__');
    const plain = (v: unknown) => Object.getPrototypeOf(v) === Object.prototype;
    const first = JSON.parse('{"__proto__":{"x":0},"a":0}') as unknown;
    const removed = drivePaths(make, first, [begin(1), set(1, [], { a: 0 })]);
    expect(own(removed.d.read(0))).toBe(false);
    expect(removed.d.restore(1).map((x) => x.answer.word)).toEqual([
      'restored',
    ]);
    const back = removed.d.read(0) as Record<string, unknown>;
    expect([own(back), plain(back), back['__proto__']]).toEqual([
      true,
      true,
      { x: 0 },
    ]);
    expect(quietPaths(removed.r)).toBe(true);
    const made = drivePaths(make, { a: 0 }, [
      begin(1),
      set(1, ['__proto__'], { x: 1 }),
    ]);
    const unmade = made.d.read(0);
    expect([own(unmade), plain(unmade), unmade]).toEqual([
      false,
      true,
      { a: 0 },
    ]);
    expect(made.d.entries(1).length).toBe(1);
    expect(made.d.restore(1).map((x) => x.answer.word)).toEqual(['kept']);
    expect(made.d.read(0)).toBe(unmade);
    expect(quietPaths(made.r)).toBe(true);
    const under = drivePaths(make, first, [
      begin(1),
      set(1, ['__proto__', 'x'], 1),
    ]);
    const held = under.d.read(0) as Record<string, unknown>;
    expect([own(held), held['__proto__']]).toEqual([true, { x: 0 }]);
    expect(under.d.restore(1).map((x) => x.answer.word)).toEqual(['kept']);
    expect(under.d.read(0)).toBe(held);
    expect(quietPaths(under.r)).toBe(true);
  });

  it('the runner sees a write that changes more than it was asked to (found in review)', () => {
    const steps = [begin(1), set(1, ['x'], 1)];
    const honest = clockedPaths(make, 1, () => ({ x: 0, y: 0 }));
    expect(runPathTrace(honest, steps, 1).violations['J-1']).toEqual([]);
    const inner = clockedPaths(make, 1, () => ({ x: 0, y: 0 }));
    const collateral = new Proxy(inner, {
      get(target, key) {
        if (key === 'set')
          return (tx: number, root: number, path: Path, value: unknown) =>
            target.set(tx, root, [], {
              ...(target.read(root) as object),
              [path[0]]: value,
              y: 99,
            });
        const member = Reflect.get(target, key) as unknown;
        return typeof member === 'function'
          ? (member.bind(target) as unknown)
          : member;
      },
    });
    expect(runPathTrace(collateral, steps, 1).violations['J-1']).not.toEqual(
      [],
    );
  });

  it('a member inside a plain array is addressed as the array', () => {
    const first = { rows: ['r0', 'r1'] };
    const word = (xs: readonly { answer: UndoAnswer }[]) =>
      xs.map((x) => x.answer.word);
    const one = drivePaths(make, first, [begin(1), set(1, ['rows', '1'], 'b')]);
    expect(one.d.read(0)).toEqual({ rows: ['r0', 'b'] });
    expect(one.d.restore(1).map((x) => x.answer.units)).toEqual([
      [{ path: '["rows"]', provenance: 'restored' }],
    ]);
    expect([one.d.read(0), quietPaths(one.r)]).toEqual([first, true]);
    // the same value written again by another transaction is still a write of the array
    const steps = [
      begin(1),
      begin(2),
      set(1, ['rows', '1'], 'b'),
      set(2, ['rows', '1'], 'b'),
    ];
    const two = drivePaths(make, first, steps);
    expect(two.d.undo(1, two.d.entries(1)[0].seq).word).toBe('transferred');
    expect(two.d.read(0)).toEqual({ rows: ['r0', 'b'] });
    expect(word(two.d.restore(2))).toEqual(['restored']);
    expect(two.d.read(0)).toEqual(first);
    expect(undoing(make, first, steps, [1, 2]).red).toBe(false);
    const dropped = undoing(
      pathLedger('array-member-dropped'),
      first,
      steps,
      [1],
    );
    expect([dropped.value, dropped.red]).toEqual([first, true]);
    // another writer in another row: the array is one value
    const other = drivePaths(make, first, [
      begin(1),
      set(1, ['rows', '1'], 'b'),
      { e: 'visit', ...at(['rows', '0'], 'theirs') },
    ]);
    expect(word(other.d.restore(1))).toEqual(['kept']);
    expect(other.d.read(0)).toEqual({ rows: ['theirs', 'b'] });
    // the slot past the end is a member; a member of a slot that is not there is not
    const grown = drivePaths(make, first, [
      begin(1),
      set(1, ['rows', '2'], 'r2'),
      set(1, ['rows', '5', 'name'], 'x'),
    ]);
    expect(grown.d.read(0)).toEqual({ rows: ['r0', 'r1', 'r2'] });
    expect(word(grown.d.restore(1))).toEqual(['kept', 'restored']);
    expect([grown.d.read(0), quietPaths(grown.r)]).toEqual([first, true]);
  });

  it('a key that holds undefined is not a missing key', () => {
    const has = (v: unknown) => Object.hasOwn(v as object, 'x');
    // through the member, `undefined` is what a missing key already reads: nothing is written
    const read = drivePaths(make, { a: 0 }, [
      begin(1),
      set(1, ['x'], undefined),
    ]);
    expect([has(read.d.read(0)), quietPaths(read.r)]).toEqual([false, true]);
    // still a write of an equal value: its undo answers as one, and no key appears
    expect(read.d.restore(1).map((x) => x.answer.word)).toEqual(['restored']);
    expect(has(read.d.read(0))).toBe(false);
    // through the record, the key is made and taken back
    const made = drivePaths(make, { a: 0 }, [
      begin(1),
      set(1, [], { a: 0, x: undefined }),
    ]);
    expect(has(made.d.read(0))).toBe(true);
    expect(made.d.restore(1).map((x) => x.answer.word)).toEqual(['restored']);
    expect([has(made.d.read(0)), quietPaths(made.r)]).toEqual([false, true]);
    const removed = drivePaths(make, { a: 0, x: undefined }, [
      begin(1),
      set(1, [], { a: 0 }),
    ]);
    expect(has(removed.d.read(0))).toBe(false);
    expect(removed.d.restore(1).map((x) => x.answer.word)).toEqual([
      'restored',
    ]);
    expect([has(removed.d.read(0)), quietPaths(removed.r)]).toEqual([
      true,
      true,
    ]);
  });

  it('a store root that becomes null, an array or a string is one unit at the root each time', () => {
    const first = { a: 0 };
    const steps = [
      begin(1),
      begin(2),
      set(1, [], null),
      set(2, [], ['r']),
      set(1, [], 's'),
    ];
    for (const order of [
      [1, 2],
      [2, 1],
    ]) {
      const run = undoing(make, first, steps, order);
      expect([run.value, run.red], order.join()).toEqual([first, false]);
    }
  });

  it('an invisible write after the heir took its pre is not crossed by the hand-over: the root stays checked (found in review)', () => {
    const { d, r } = drivePaths(make, { x: 0 }, [
      begin(1),
      begin(2),
      set(1, ['x'], 1),
      set(2, ['x'], 2),
      { e: 'invisible', ...at(['x'], 3) },
      { e: 'undo', tx: 1, pick: 0 },
    ]);
    expect([d.read(0), r.exemptions, quietPaths(r)]).toEqual([
      { x: 3 },
      [],
      true,
    ]);
  });

  it('limit: a visitor that writes the value of a unit again is restored over', () => {
    const { d } = drivePaths(make, { q: null }, [
      begin(1),
      set(1, ['q'], { x: 1 }),
      { e: 'visit', ...at(['q', 'x'], 2) },
      { e: 'visit', ...at(['q', 'x'], 1) },
    ]);
    expect(d.restore(1).map((x) => x.answer.word)).toEqual(['restored']);
    expect(d.read(0)).toEqual({ q: null });
  });
}

// ─── what is retained ────────────────────────────────────────────────────────────────────

export function defineRetentionProperties(make: PathMake) {
  /** One entry holds `a` and creates `draft`; then `writes` visitor writes over `paths` distinct member paths. */
  const hold = (m: PathMake, writes: number, paths: number) => {
    const d = clockedPaths(m, 1, () => ({ a: 0, draft: null, wide: {} }));
    d.begin(1);
    d.set(1, 0, ['a'], 1);
    d.set(1, 0, ['draft'], { name: '', dose: 5 });
    for (let i = 0; i < writes; i++) {
      d.visit(0, ['wide', `p${i % paths}`], i);
      d.visit(0, ['a'], `a${i}`);
      d.visit(0, ['draft', 'name'], `n${i}`);
    }
    return d;
  };

  it('M-2 [PROVEN] during one hold the links are bounded by the held lines, not by the visitor writes', () => {
    const few = hold(make, 4, 2).retained();
    const many = hold(make, 4000, 400).retained();
    expect(many).toEqual(few);
    expect(few.visitorLinks).toBeLessThanOrEqual(few.links - few.visitorLinks);
    // the witness can fail: with every visitor write kept as a link it grows with the writes
    const kept = hold(pathLedger('keep-visitors'), 4000, 400).retained();
    expect(kept.links).toBeGreaterThan(4000);
  });

  it('M-2 visitor links left in a row by an entry that leaves are one (found in review)', () => {
    const run = (m: PathMake, cycles: number) => {
      const d = clockedPaths(m, 1, () => ({ a: 0 }));
      d.begin(1);
      d.set(1, 0, ['a'], 1);
      d.visit(0, ['a'], 'v');
      for (let i = 0; i < cycles; i++) {
        d.begin(100 + i);
        d.set(100 + i, 0, ['a'], `e${i}`);
        d.visit(0, ['a'], `v${i}`);
        d.restore(100 + i);
      }
      return d.retained();
    };
    expect(run(make, 1000)).toEqual(run(make, 10));
    expect(run(pathLedger('no-merge-on-leave'), 1000).links).toBeGreaterThan(
      1000,
    );
  });

  it('M-1 after a long history over many paths with nothing held, nothing is retained', () => {
    const d = clockedPaths(make, 1, () => ({ wide: {} }));
    for (let i = 0; i < 300; i++) {
      d.begin(i + 1);
      d.set(i + 1, 0, ['wide', `p${i}`], { n: i });
      d.visit(0, ['wide', `p${i}`, 'n'], -i);
      d.known(0, ['wide', `q${i}`], i);
      if (i % 2) d.clear(i + 1);
      else d.restore(i + 1);
      expect(d.retained()).toEqual({
        chains: 0,
        links: 0,
        visitorLinks: 0,
        frozen: 0,
        entries: 0,
      });
    }
  });
}

/**
 * A driver that writes down everything a caller can observe of each call: results, values,
 * releases, the count of writes. Two runs of one trace are the same to a caller when these agree.
 */
export function observed(
  d: PathDriver,
  roots: number,
): { readonly driver: PathDriver; readonly log: string[] } {
  const log: string[] = [];
  const sorted = (a: UndoAnswer) => ({
    word: a.word,
    units: [...a.units].sort((x, y) => x.path.localeCompare(y.path)),
  });
  const note = <R>(what: string, result: R): R => {
    log.push(
      `${what} -> ${show(result)} | ${rootValues(d, roots).map(show).join(' ')} | ${releaseTexts(d).join(' ')} | ${d.writes.length}`,
    );
    return result;
  };
  const driver: PathDriver = {
    get releases() {
      return d.releases;
    },
    get writes() {
      return d.writes;
    },
    read: (t) => d.read(t),
    invisible: (t, p, v) => note('invisible', d.invisible(t, p, v)),
    visit: (t, p, v) => note('visit', d.visit(t, p, v)),
    known: (t, p, v) => note('known', d.known(t, p, v)),
    begin: (tx, tag) => note('begin', d.begin(tx, tag)),
    set: (tx, t, p, v, tag) => note('set', d.set(tx, t, p, v, tag)),
    entries: (tx) => d.entries(tx),
    undo: (tx, seq) => {
      const a = d.undo(tx, seq);
      note(`undo ${seq}`, sorted(a));
      return a;
    },
    restore: (tx) => {
      const out = d.restore(tx);
      note(
        `restore ${tx}`,
        out.map((x) => ({ seq: x.seq, answer: sorted(x.answer) })),
      );
      return out;
    },
    clear: (tx) => note(`clear ${tx}`, d.clear(tx)),
    fold: (inner, outer) => note('fold', d.fold(inner, outer)),
    isHeld: (t) => d.isHeld(t),
    committedValue: (t) => d.committedValue(t),
    tick: () => note('tick', d.tick()),
    retained: () => d.retained(),
  };
  return { driver, log };
}
