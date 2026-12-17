/**
 * Records shared through git, as a small pure model: a world the tool cannot see, a store of lines merged by
 * git's union envelope, and the tool's reader and writer over it. Each rule has a switch; a property that a
 * switch cannot break shows that rule carries no weight.
 */

export type Path = 'a' | 'b' | 'c' | 'd' | 's';
export const PATHS: readonly Path[] = ['a', 'b', 'c', 'd', 's'];
/** The file's facts (its setup): every result depends on them. */
export const SETUP: Path = 's';
/** What decides which tests the file registers. */
export const ROSTER: Path = 'd';
export type Tree = Readonly<Record<Path, number>>;
export type Result = 'pass' | 'fail';
export type Machine = 0 | 1;

export type TestDef = {
  id: string;
  root: Exclude<Path, 's'>;
  next: Exclude<Path, 's'>;
  fn: number;
  flaky: boolean;
  /** Exists only while the roster path is not 0. */
  deletable: boolean;
  /** Sometimes reads `next` though its root is even: what it reads varies at one state. */
  wobbly: boolean;
};

/**
 * `couple`: while that path is odd, the first two tests share state: the second's result depends on whether the
 * first ran before it in the same run. Both always read `couple` (it is their shared module).
 */
export type World = { tests: readonly TestDef[]; couple?: Exclude<Path, 's'> };

export const exists = (t: TestDef, tree: Tree) =>
  !t.deletable || tree[ROSTER] !== 0;
export const opaque = (tree: Tree) => tree[SETUP] === 2;
export const coupled = (w: World, tree: Tree) =>
  w.couple !== undefined && tree[w.couple] % 2 === 1;
const unitOf = (w: World) => w.tests.slice(0, 2).map((t) => t.id);
const inUnit = (w: World, id: string) =>
  w.couple !== undefined && unitOf(w).includes(id);

/** What a test reads in one run; `wobble` is that run's coin for a wobbly test. */
export function reads(
  w: World,
  t: TestDef,
  tree: Tree,
  wobble = false,
): Path[] {
  const out: Path[] = [t.root];
  if ((tree[t.root] % 2 === 1 || (t.wobbly && wobble)) && t.next !== t.root)
    out.push(t.next);
  if (inUnit(w, t.id) && !out.includes(w.couple!)) out.push(w.couple!);
  return out;
}

export const digest = (paths: readonly Path[], tree: Tree) =>
  [...paths]
    .sort()
    .map((p) => `${p}=${tree[p]}`)
    .join(',');

export type Switches = {
  /** R1 off: a result line holds whatever its state. */
  noHolds?: boolean;
  /** R2 off: a flaky mark does not stop reuse. */
  ignoreMark?: boolean;
  /** R2 off: holding results that disagree still reuse the first. */
  noAgree?: boolean;
  /** R2 off: a member of a unit is reused while another member runs. */
  splitUnits?: boolean;
  /** R3 off: a flip adds no mark. */
  noFlip?: boolean;
  /** R4 off: the roster line is read whatever its state. */
  unkeyedRoster?: boolean;
  /** R5 off: results are written in an opaque state too. */
  writeOpaque?: boolean;
  /** R5 off: a run that could not see all reads writes its results, with the reads it saw. */
  writeBlind?: boolean;
  /** R6 off: a result line's state leaves out the file's facts. */
  noFileInDeps?: boolean;
  /** R7 off (A3): the writer never drops a line. */
  keepStale?: boolean;
  /** R7 off (A4): the writer writes only the lines of the tests that ran. */
  onlyRan?: boolean;
  /** R7 off: a flaky test keeps its lines beside the mark. */
  keepFlakyLines?: boolean;
  /** R7 off: the mark of a test that does not exist now is dropped. */
  dropGoneMarks?: boolean;
  /** R7 off (Q2): a run in which nothing ran still rewrites the store. */
  rewriteAlways?: boolean;
  /** R1 off: a result line whose set line is missing still holds. */
  setOptional?: boolean;
  /** R4 off: of two holding roster lines that differ, the last is read. */
  firstRoster?: boolean;
  /** R4 off (S1 a): a collected file runs every test. */
  collectRunsAll?: boolean;
  /** R8 off: `verify` believes every line. */
  trustAll?: boolean;
  /** R8 off: `verify` believes only the marks present at `since`. */
  sinceMarks?: boolean;
  /** R8 off: a line not believed does not stop a reuse it disagrees with. */
  unbelievedBlocksNot?: boolean;
  /** R8 off: `verify` names only a holding line whose test ran with another result. */
  looseVerify?: boolean;
  /** A1a: a store both sides changed is dropped at merge. */
  dropOnConflict?: boolean;
  /** A1b: a store both sides changed takes one side whole at merge. */
  oneSide?: boolean;
};

export type Context = {
  machine: Machine;
  coin: boolean;
  wobble: boolean;
  partnerRan: boolean;
};

/** What the world gives for a test in one run. */
export function truth(w: World, t: TestDef, tree: Tree, c: Context): Result {
  if (t.flaky) return c.coin ? 'pass' : 'fail';
  let h = t.fn;
  for (const p of reads(w, t, tree, c.wobble)) h = (h * 31 + tree[p] + 7) % 101;
  h = (h * 31 + tree[SETUP] + 3) % 101;
  let bit = h % 2;
  if (opaque(tree)) bit ^= c.machine;
  if (coupled(w, tree) && t.id === unitOf(w)[1] && !c.partnerRan) bit ^= 1;
  return bit === 0 ? 'pass' : 'fail';
}

/** Every result a full run of the file can give for a test now, on this machine. */
export function possible(
  w: World,
  t: TestDef,
  tree: Tree,
  machine: Machine,
): Result[] {
  if (t.flaky) return ['pass', 'fail'];
  const out = new Set<Result>();
  for (const wobble of t.wobbly ? [false, true] : [false])
    out.add(
      truth(w, t, tree, { machine, coin: false, wobble, partnerRan: true }),
    );
  return [...out];
}

export type Store = ReadonlySet<string>;

/**
 * Line forms: `res|t|set|values|result|unit`, `set|id|paths`, `roster|state|ids`, `flaky|t`, `pin`. A result's
 * state is the values of the paths of its `set` line, in that order; the set line is named by its content, so
 * losing one only stops the results that name it from holding. `unit` lists the tests that must run together
 * with this one in that state (empty if none). A line whose loss could allow a reuse is part of the line that
 * allows it: a merge may drop any line it does not have to keep.
 */
type Parsed =
  | {
      kind: 'res';
      test: string;
      set: string;
      values: string;
      result: Result;
      unit: string[];
    }
  | { kind: 'set'; id: string; paths: Path[] }
  | { kind: 'roster'; state: string; ids: string[] }
  | { kind: 'flaky'; test: string }
  | { kind: 'pin' };

export const setId = (paths: readonly Path[]) =>
  `k${pick(7, [...paths].sort().join(',')).toString(36)}`;
export const setLine = (paths: readonly Path[]) =>
  `set|${setId(paths)}|${[...paths].sort().join(',')}`;
const valuesOf = (paths: readonly Path[], tree: Tree) =>
  [...paths]
    .sort()
    .map((p) => tree[p])
    .join(',');

export function decode(s: string): Parsed | undefined {
  const [kind, x, y, z, r, u] = s.split('|');
  if (
    kind === 'res' &&
    x &&
    y &&
    z !== undefined &&
    (r === 'pass' || r === 'fail')
  )
    return {
      kind,
      test: x,
      set: y,
      values: z,
      result: r,
      unit: (u ?? '').split(',').filter((i) => i),
    };
  if (kind === 'set' && x && y !== undefined)
    return {
      kind,
      id: x,
      paths: y.split(',').filter((p): p is Path => PATHS.includes(p as Path)),
    };
  if (kind === 'roster' && x !== undefined && y !== undefined)
    return { kind, state: x, ids: y.split(',').filter((i) => i.length > 0) };
  if (kind === 'flaky' && x) return { kind, test: x };
  if (kind === 'pin' && x === undefined) return { kind };
  return undefined;
}

const parsed = (s: Store) =>
  [...s].sort().flatMap((x) => {
    const p = decode(x);
    return p === undefined ? [] : [p];
  });
const rosterLine = (tree: Tree, ids: string[]) =>
  `roster|${digest([ROSTER], tree)}|${ids.join(',')}`;

type Res = Extract<Parsed, { kind: 'res' }>;
const resLine = (r: Res) =>
  `res|${r.test}|${r.set}|${r.values}|${r.result}|${r.unit.join(',')}`;

/** A test's result lines that hold now, each with the set line it names. */
function holding(
  store: Store,
  tree: Tree,
  test: string,
  sw: Switches = {},
): { res: Res; set?: string }[] {
  const ls = parsed(store);
  const sets = new Map(
    ls.flatMap((l) =>
      l.kind === 'set' && setId(l.paths) === l.id
        ? [[l.id, l.paths] as const]
        : [],
    ),
  );
  return ls.flatMap((l) => {
    if (l.kind !== 'res' || l.test !== test) return [];
    const paths = sets.get(l.set);
    if (paths === undefined) return sw.setOptional ? [{ res: l }] : [];
    if (!sw.noHolds && valuesOf(paths, tree) !== l.values) return [];
    return [{ res: l, set: setLine(paths) }];
  });
}

export const holdingLines = (
  store: Store,
  tree: Tree,
  test: string,
  sw: Switches = {},
) =>
  holding(store, tree, test, sw).flatMap((h) =>
    h.set ? [resLine(h.res), h.set] : [resLine(h.res)],
  );

export const holdingResults = (
  store: Store,
  tree: Tree,
  test: string,
  sw: Switches = {},
) => new Set(holding(store, tree, test, sw).map((h) => h.res.result));

export type Decision = {
  /** The tests the tool takes the file to have: from the holding roster line, or collected when none holds. */
  roster: string[];
  collected: boolean;
  reused: Map<string, Result>;
  runs: Set<string>;
  marked: Set<string>;
};

/**
 * `store` holds the lines the run believes; `all`, every line. A line not believed can stop a reuse (a result
 * that disagrees), never make one. With no roster line holding, or two that differ, the file is collected and
 * each test decided as usual.
 */
export function decide(
  w: World,
  store: Store,
  tree: Tree,
  sw: Switches = {},
  all: Store = store,
): Decision {
  const ls = parsed(store);
  const now = digest([ROSTER], tree);
  const rosters = ls.flatMap((l) =>
    l.kind === 'roster' && (sw.unkeyedRoster || l.state === now) ? [l] : [],
  );
  const agreed =
    rosters.length > 0 &&
    (sw.firstRoster ||
      rosters.every((r) => r.ids.join(',') === rosters[0]!.ids.join(',')));
  const collected = !agreed;
  const roster = collected
    ? w.tests.filter((t) => exists(t, tree)).map((t) => t.id)
    : rosters[rosters.length - 1]!.ids;
  const marked = new Set(
    ls.flatMap((l) => (l.kind === 'flaky' ? [l.test] : [])),
  );
  const pinned = ls.some((l) => l.kind === 'pin');
  const reused = new Map<string, Result>();
  const runs = new Set<string>();
  const units = new Map<string, string[]>();
  for (const id of roster) {
    const lines = holding(store, tree, id, sw);
    const held = new Set(lines.map((l) => l.res.result));
    const [first] = [...held].sort();
    const against = sw.unbelievedBlocksNot
      ? held
      : holdingResults(all, tree, id, sw);
    units.set(id, [...new Set(lines.flatMap((l) => l.res.unit))]);
    const ok =
      !(collected && sw.collectRunsAll) &&
      (sw.ignoreMark || !marked.has(id)) &&
      first !== undefined &&
      (sw.noAgree ||
        (held.size === 1 && [...against].every((r) => r === first)));
    if (ok) reused.set(id, first);
    else runs.add(id);
  }
  if (pinned && runs.size > 0)
    for (const [id] of reused) {
      reused.delete(id);
      runs.add(id);
    }
  if (!sw.splitUnits)
    for (let changed = true; changed;) {
      changed = false;
      for (const [id] of reused)
        if ((units.get(id) ?? []).some((u) => u !== id && !reused.has(u))) {
          reused.delete(id);
          runs.add(id);
          changed = true;
        }
    }
  return { roster, collected, reused, runs, marked };
}

export type RunInput = {
  machine: Machine;
  /** One coin per test index: a flaky test's result. */
  coins: number;
  /** One coin per test index: whether a wobbly test reads `next` this run. */
  wobbles?: number;
  /** The run could not see every read (a worker blind to disk accesses): it sees no test's `next`. */
  blind?: boolean;
  /** Under `verify`: the store at the `since` commit. */
  since?: Store;
};

export type RunOutput = {
  decision: Decision;
  ran: Map<string, Result>;
  report: Map<string, Result>;
  /** Under `verify`: every line added since `since` that this run does not itself produce. */
  named: string[];
  store: Store;
  /** The writer wrote nothing. */
  unchanged: boolean;
};

/** Under `verify`: the lines present at `since`, and every flaky mark (a mark can only make a test run). */
export const believed = (
  store: Store,
  input: RunInput,
  sw: Switches = {},
): Store =>
  input.since === undefined || sw.trustAll
    ? store
    : new Set(
        [...store].filter(
          (l) =>
            input.since!.has(l) ||
            (!sw.sinceMarks && (l.startsWith('flaky|') || l === 'pin')),
        ),
      );

export function run(
  w: World,
  store: Store,
  tree: Tree,
  input: RunInput,
  sw: Switches = {},
): RunOutput {
  const trusted = believed(store, input, sw);
  const decision = decide(w, trusted, tree, sw, store);
  const bit = (n: number | undefined, i: number) => (((n ?? 0) >> i) & 1) === 1;
  const ran = new Map<string, Result>();

  const done = new Set<string>();
  w.tests.forEach((t, i) => {
    if (!decision.runs.has(t.id) || !exists(t, tree)) return;
    const wobble = t.wobbly && bit(input.wobbles, i);

    const partnerRan =
      !inUnit(w, t.id) || t.id === unitOf(w)[0] || done.has(unitOf(w)[0]!);
    ran.set(
      t.id,
      truth(w, t, tree, {
        machine: input.machine,
        coin: bit(input.coins, i),
        wobble,
        partnerRan,
      }),
    );
    done.add(t.id);
  });
  const report = new Map<string, Result>([...decision.reused, ...ran]);
  const isOpaque = opaque(tree);

  const flips = new Set<string>();
  if (!sw.noFlip)
    for (const t of w.tests) {
      if (!exists(t, tree)) continue;
      const seen = holdingResults(store, tree, t.id, sw);
      const got = ran.get(t.id);
      if (got !== undefined) seen.add(got);
      if (seen.size > 1) flips.add(t.id);
    }
  const marks = new Set(
    parsed(store).flatMap((l) => (l.kind === 'flaky' ? [l.test] : [])),
  );
  const flaky = new Set(
    w.tests
      .filter(
        (t) =>
          (marks.has(t.id) && (exists(t, tree) || !sw.dropGoneMarks)) ||
          flips.has(t.id),
      )
      .map((t) => t.id),
  );
  const writesResults =
    (!isOpaque || sw.writeOpaque) && (!input.blind || sw.writeBlind);

  /** The writer's form: what a run writes, keeping the lines of `from` that hold. */
  const form = (from: Store): Store => {
    const out = new Set<string>();
    out.add(
      rosterLine(
        tree,
        w.tests.filter((t) => exists(t, tree)).map((t) => t.id),
      ),
    );

    for (const id of flaky) out.add(`flaky|${id}`);
    if (flaky.size > 0 || store.has('pin')) out.add('pin');
    w.tests.forEach((t, i) => {
      if (!exists(t, tree) || (flaky.has(t.id) && !sw.keepFlakyLines)) return;
      const got = ran.get(t.id);
      if (got !== undefined && writesResults) {
        const seen = reads(
          w,
          t,
          tree,
          t.wobbly && bit(input.wobbles, i),
        ).filter((p) => !(input.blind && p === t.next && p !== t.root));
        const deps = sw.noFileInDeps ? seen : [...seen, SETUP];
        const unit =
          coupled(w, tree) && inUnit(w, t.id) ? unitOf(w).join(',') : '';
        out.add(
          `res|${t.id}|${setId(deps)}|${valuesOf(deps, tree)}|${got}|${unit}`,
        );
        out.add(setLine(deps));
      }
      if (sw.onlyRan) return;
      for (const l of holdingLines(from, tree, t.id, sw)) out.add(l);
    });
    if (sw.keepStale) for (const l of from) out.add(l);
    return out;
  };

  if (input.since !== undefined) {
    const since = input.since;
    const named = sw.looseVerify
      ? [...ran].flatMap(([id, r]) =>
          holdingLines(store, tree, id, sw).filter(
            (l) =>
              !trusted.has(l) && l.startsWith('res|') && l.split('|')[4] !== r,
          ),
        )
      : (() => {
          const produced = form(trusted);
          return [...store].filter(
            (l) =>
              !since.has(l) &&
              !l.startsWith('flaky|') &&
              l !== 'pin' &&
              !produced.has(l),
          );
        })();
    return {
      decision,
      ran,
      report,
      named: named.sort(),
      store,
      unchanged: true,
    };
  }
  const roster = rosterLine(
    tree,
    w.tests.filter((t) => exists(t, tree)).map((t) => t.id),
  );
  const quiet = ran.size === 0 && !sw.rewriteAlways;
  const out = quiet
    ? decision.collected && !store.has(roster)
      ? new Set([...store, roster])
      : store
    : form(store);
  const unchanged =
    out.size === store.size && [...out].every((l) => store.has(l));
  return {
    decision,
    ran,
    report,
    named: [],
    store: unchanged ? store : out,
    unchanged,
  };
}

/** A small hash, for the adversary's choices: stable over runs, unrelated to the store's contents' meaning. */
export function pick(choice: number, key: string): number {
  let h = choice | 0;
  for (let i = 0; i < key.length; i++)
    h = Math.imul(h ^ key.charCodeAt(i), 0x5bd1e995) >>> 0;
  return (h ^ (h >>> 15)) >>> 0;
}

const sameStore = (a: Store, b: Store) =>
  a.size === b.size && [...a].every((l) => b.has(l));

/**
 * git's union merge, stated as the set of results it may give, one of them chosen by `choice`: every line a side
 * added and every line both sides hold, plus any other line of either side. (git takes one side whole when the
 * other is byte for byte the base; a store left as git merged it is not in the writer's order, so equal as a set
 * is not equal as bytes, and the model does not count on that case.)
 */
export function unionMerge(
  base: Store,
  x: Store,
  y: Store,
  choice: number,
): Store {
  const out = new Set<string>();
  for (const l of new Set([...x, ...y])) {
    const required = !base.has(l) || (x.has(l) && y.has(l));
    if (required || pick(choice, l) % 2 === 0) out.add(l);
  }
  return out;
}

export function mergeStore(
  base: Store,
  x: Store,
  y: Store,
  choice: number,
  sw: Switches = {},
): Store {
  if (
    (sw.dropOnConflict || sw.oneSide) &&
    !sameStore(x, base) &&
    !sameStore(y, base) &&
    !sameStore(x, y)
  ) {
    if (sw.dropOnConflict) return new Set();
    return pick(choice, 'side') % 2 === 0 ? x : y;
  }
  return unionMerge(base, x, y, choice);
}

export function mergeTree(
  base: Tree,
  x: Tree,
  y: Tree,
  choice: number,
): { tree: Tree; conflicted: boolean } {
  const out = {} as Record<Path, number>;
  let conflicted = false;
  for (const p of PATHS) {
    if (x[p] === base[p]) out[p] = y[p];
    else if (y[p] === base[p] || x[p] === y[p]) out[p] = x[p];
    else {
      conflicted = true;
      out[p] = [x[p], y[p], base[p]][pick(choice, p) % 3]!;
    }
  }
  return { tree: out, conflicted };
}

export type Commit = {
  id: number;
  parents: Commit[];
  tree: Tree;
  store: Store;
  byRun: boolean;
  /** Made by `alibi clear`. */
  cleared?: true;
};

export function ancestors(c: Commit): Set<Commit> {
  const seen = new Set<Commit>();
  const todo = [c];
  while (todo.length > 0) {
    const x = todo.pop()!;
    if (seen.has(x)) continue;
    seen.add(x);
    todo.push(...x.parents);
  }
  return seen;
}

/**
 * The base git merges against: the one best common ancestor, or, in a criss-cross, the best common ancestors
 * merged into a virtual base one by one, by the same merge (as git's recursive and ort strategies do).
 */
export function mergeBase(x: Commit, y: Commit, choice: number): Commit {
  const ax = ancestors(x);
  const common = [...ancestors(y)].filter((c) => ax.has(c));
  const best = common.filter(
    (c) => !common.some((o) => o !== c && ancestors(o).has(c)),
  );
  best.sort((a, b) => a.id - b.id);
  let v = best[0]!;
  for (const c of best.slice(1)) {
    const b = mergeBase(v, c, choice);
    v = {
      id: -1,
      parents: [v, c],
      tree: mergeTree(b.tree, v.tree, c.tree, choice).tree,
      store: unionMerge(b.store, v.store, c.store, choice),
      byRun: false,
    };
  }
  return v;
}

export type Op =
  | { k: 'edit'; b: number; p: Path; v: number }
  | {
      k: 'run';
      b: number;
      machine: Machine;
      coins: number;
      wobbles?: number;
      blind?: boolean;
      verify?: number;
    }
  | { k: 'fork'; from: number; to: number }
  | { k: 'merge'; from: number; into: number; choice: number }
  | { k: 'forge'; b: number; line: string }
  /** An outsider's commit that turns one result line of the branch to the other result. */
  | { k: 'forgeFlip'; b: number; at: number }
  /** `alibi clear` on a branch: every line dropped, the flaky marks too (Miha, Q3 b). */
  | { k: 'clear'; b: number };

export type Event =
  | { k: 'forge'; line: string }
  | { k: 'run'; before: Commit; input: RunInput; out: RunOutput; after: Commit }
  | {
      k: 'merge';
      base: Commit;
      ours: Commit;
      theirs: Commit;
      conflicted: boolean;
      after: Commit;
    };

export const BRANCHES = 3;

export function play(
  w: World,
  start: Tree,
  ops: readonly Op[],
  sw: Switches = {},
  on: (e: Event) => void = () => undefined,
): Commit[] {
  let next = 0;
  const root: Commit = {
    id: next++,
    parents: [],
    tree: start,
    store: new Set(),
    byRun: false,
  };
  const heads: Commit[] = Array.from({ length: BRANCHES }, () => root);
  const commit = (
    h: Commit,
    tree: Tree,
    store: Store,
    byRun: boolean,
  ): Commit => ({
    id: next++,
    parents: [h],
    tree,
    store,
    byRun,
  });
  for (const op of ops) {
    if (op.k === 'edit') {
      const h = heads[op.b]!;
      if (h.tree[op.p] === op.v) continue;
      heads[op.b] = commit(h, { ...h.tree, [op.p]: op.v }, h.store, false);
    } else if (op.k === 'run') {
      const h = heads[op.b]!;
      const anc = [...ancestors(h)].sort((a, b) => a.id - b.id);
      const input: RunInput = {
        machine: op.machine,
        coins: op.coins,
        wobbles: op.wobbles,
        blind: op.blind,
        since:
          op.verify === undefined
            ? undefined
            : anc[op.verify % anc.length]!.store,
      };
      const out = run(w, h.store, h.tree, input, sw);
      const after = commit(h, h.tree, out.store, true);
      heads[op.b] = after;
      on({ k: 'run', before: h, input, out, after });
    } else if (op.k === 'fork') {
      heads[op.to] = heads[op.from]!;
    } else if (op.k === 'merge') {
      const ours = heads[op.into]!;
      const theirs = heads[op.from]!;
      if (ancestors(ours).has(theirs)) continue;
      if (ancestors(theirs).has(ours)) {
        heads[op.into] = theirs;
        continue;
      }
      const base = mergeBase(ours, theirs, op.choice);
      const t = mergeTree(base.tree, ours.tree, theirs.tree, op.choice);
      const store = mergeStore(
        base.store,
        ours.store,
        theirs.store,
        op.choice,
        sw,
      );
      const after: Commit = {
        id: next++,
        parents: [ours, theirs],
        tree: t.tree,
        store,
        byRun: false,
      };
      heads[op.into] = after;
      on({ k: 'merge', base, ours, theirs, conflicted: t.conflicted, after });
    } else if (op.k === 'clear') {
      const h = heads[op.b]!;
      if (h.store.size === 0) continue;
      heads[op.b] = { ...commit(h, h.tree, new Set(), false), cleared: true };
    } else {
      const h = heads[op.b]!;
      let line = op.k === 'forge' ? op.line : undefined;
      if (op.k === 'forgeFlip') {
        const res = [...h.store].filter((l) => l.startsWith('res|')).sort();
        const l = res[op.at % Math.max(res.length, 1)];
        if (l !== undefined) {
          const f = l.split('|');
          f[4] = f[4] === 'pass' ? 'fail' : 'pass';
          line = f.join('|');
        }
      }
      if (line === undefined || h.store.has(line)) continue;
      heads[op.b] = commit(h, h.tree, new Set([...h.store, line]), false);
      on({ k: 'forge', line });
    }
  }
  return heads;
}
