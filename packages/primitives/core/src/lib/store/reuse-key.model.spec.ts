import { computed, signal } from '@angular/core';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { mapArray } from '../mappers';
import { orderedEntries, POS_SEGMENT, posBetween } from './keyed-container';
import { compareSiblings, type ConvergingApply } from './op-sync';
import {
  closedSets,
  deliver,
  explainCollision,
  findCollision,
  isRec,
  replay,
  run,
  searchWorlds,
  SEED,
  sharedShare,
  stepsFor,
  without,
  write,
  type Doc,
  type Read,
  type Rules,
} from './testing/replica-worlds';

// the searches run for seconds; the default limit is too close when the whole suite runs beside them
vi.setConfig({ testTimeout: 60_000 });

// What must a result be compared by, to be reused?
//
// A result computed from one state of a replica (by a worker, or kept in a cache) may be handed to
// another state when a key taken from both agrees. The key is sound when it settles the value:
//
//   key(a) = key(b)  implies  f(a) = f(b)   for every two states a replica can be in
//
// The search below looks for a break of that rule: two states with the same key and different values.
// No hit in a bounded search is evidence, not a proof.
//
// A formula reads the document through `get`, so the paths it read are known. The keys tried are the
// live writes of the registers at those paths, with and without the registers above them. The last
// part takes the paths from an expression instead, by reading it and never running it.
//
// The worlds and what they do not reach: `testing/replica-worlds.ts`. On top of that:
// - a formula reads scalars, and the count in the last part reads which rows exist and two fields of
//   each; a read that returns a whole record is not tried
// - one document shape; a formula addresses its row by a fixed key
// - the expression language is this file's own and holds what the cases need, nothing more
// - whether a key can be merged is another question: `derived-merge.model.spec.ts`

type Get = (path: readonly string[]) => unknown;
type Formula = (get: Get) => unknown;

type Traced = { readonly value: unknown; readonly paths: readonly string[][] };

function trace(replica: ConvergingApply, formula: Formula): Traced {
  const doc = replica.materialize();
  const paths: string[][] = [];
  const value = formula((path) => {
    paths.push([...path]);
    let cur: unknown = doc;
    for (const key of path) cur = isRec(cur) ? cur[key] : undefined;
    return cur;
  });
  return { value, paths };
}

const valueOf =
  (formula: Formula): Read =>
  (replica) =>
    trace(replica, formula).value;

const registers =
  (
    replica: ConvergingApply,
    pick: 'live' | 'winner' = 'live',
  ): ((path: readonly string[]) => unknown) =>
  (path) => {
    const live = replica.liveAt(path);
    if (pick === 'live') return { path, live };
    return {
      path,
      winner: live.length
        ? live.reduce((x, y) => (compareSiblings(x, y) >= 0 ? x : y))
        : null,
    };
  };

const unique = (paths: readonly (readonly string[])[]): string[][] => {
  const seen = new Map<string, string[]>();
  for (const path of paths) seen.set(JSON.stringify(path), [...path]);
  return [...seen.values()];
};

const above = (path: readonly string[], from = 0): string[][] =>
  Array.from({ length: path.length - from }, (_, i) => path.slice(0, from + i));

/** The registers at the paths the formula read in this state. */
const atReads =
  (formula: Formula): Read =>
  (replica) =>
    unique(trace(replica, formula).paths).map(registers(replica));

/** Those, and the registers above each read down to depth `from` (0 is the root). */
const onReadPaths =
  (formula: Formula, from = 0, pick: 'live' | 'winner' = 'live'): Read =>
  (replica) =>
    unique(
      trace(replica, formula).paths.flatMap((path) => [
        ...above(path, from),
        path,
      ]),
    ).map(registers(replica, pick));

const row = (due: number): Doc => ({ done: false, due, title: 0 });

const editRow =
  (change: (row: Doc, value: number) => Doc) =>
  (doc: Doc, value: number): Doc => {
    const tasks = doc['tasks'];
    if (!isRec(tasks) || !isRec(tasks['r1'])) return doc;
    return { ...doc, tasks: { ...tasks, r1: change(tasks['r1'], value) } };
  };

const editTasks =
  (change: (tasks: Doc, value: number) => Doc) =>
  (doc: Doc, value: number): Doc =>
    isRec(doc['tasks']) ? { ...doc, tasks: change(doc['tasks'], value) } : doc;

const [
  SET_DUE,
  ,
  ,
  ,
  ROW_TO_SCALAR,
  DROP_ROW,
  SET_ROW,
  SET_ROWS,
  CLEAR_ROWS,
  SET_ENABLED,
  SET_FALLBACK,
  ADD_ROW,
] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

const TASKS: Rules = {
  root: {
    asOf: 2,
    enabled: true,
    fallback: false,
    tasks: { r1: row(1), r2: { done: true, due: 3, title: 0 } },
  },
  edits: [
    editRow((r, v) => ({ ...r, due: v })),
    editRow((r, v) => ({ ...r, done: v % 2 === 0 })),
    editRow((r, v) => ({ ...r, title: v })),
    (doc, v) => ({ ...doc, asOf: v }),
    editTasks((tasks) => ({ ...tasks, r1: 'archived' })),
    editTasks((tasks) => without(tasks, 'r1')),
    editTasks((tasks, v) => ({ ...tasks, r1: row(v) })),
    (doc, v) => ({ ...doc, tasks: { r1: row(v) } }),
    (doc) => ({ ...doc, tasks: 'cleared' }),
    (doc, v) => ({ ...doc, enabled: v % 2 === 0 }),
    (doc, v) => ({ ...doc, fallback: v % 2 === 0 }),
    editTasks((tasks, v) => ({ ...tasks, r3: row(v) })),
  ],
};

/** The same document where the record of rows is never replaced whole. */
const ROWS_STAY: Rules = {
  ...TASKS,
  edits: TASKS.edits.map((edit, i) =>
    i === SET_ROWS || i === CLEAR_ROWS ? (doc: Doc) => doc : edit,
  ),
};

const DUE = ['tasks', 'r1', 'due'];

const overdue: Formula = (get) => {
  const done = get(['tasks', 'r1', 'done']);
  const due = get(DUE);
  const asOf = get(['asOf']);
  return done === false && typeof due === 'number' && typeof asOf === 'number'
    ? due < asOf
    : null;
};

const branch: Formula = (get) =>
  get(['enabled']) ? overdue(get) : get(['fallback']);

type Expr =
  | { readonly k: 'at'; readonly name: string }
  | { readonly k: 'get'; readonly of: Expr; readonly prop: string }
  | { readonly k: 'not'; readonly arg: Expr }
  | { readonly k: '<' | 'and'; readonly l: Expr; readonly r: Expr }
  | {
      readonly k: 'if';
      readonly test: Expr;
      readonly then: Expr;
      readonly else: Expr;
    }
  | {
      readonly k: 'count';
      readonly rows: Expr;
      readonly row: string;
      readonly where: Expr;
    }
  | { readonly k: 'call'; readonly name: string };

const at = (name: string): Expr => ({ k: 'at', name });
const get = (of: Expr, prop: string): Expr => ({ k: 'get', of, prop });
const not = (arg: Expr): Expr => ({ k: 'not', arg });
const less = (l: Expr, r: Expr): Expr => ({ k: '<', l, r });
const and = (l: Expr, r: Expr): Expr => ({ k: 'and', l, r });

function evaluate(expr: Expr, scope: Doc): unknown {
  switch (expr.k) {
    case 'at':
      return scope[expr.name];
    case 'get': {
      const of = evaluate(expr.of, scope);
      return isRec(of) ? of[expr.prop] : undefined;
    }
    case 'not':
      return !evaluate(expr.arg, scope);
    case '<':
      return (
        (evaluate(expr.l, scope) as number) <
        (evaluate(expr.r, scope) as number)
      );
    case 'and':
      return evaluate(expr.l, scope) && evaluate(expr.r, scope);
    case 'if':
      return evaluate(expr.test, scope)
        ? evaluate(expr.then, scope)
        : evaluate(expr.else, scope);
    case 'count': {
      const rows = evaluate(expr.rows, scope);
      if (!isRec(rows)) return null;
      return Object.values(rows).filter((each) =>
        evaluate(expr.where, { ...scope, [expr.row]: each }),
      ).length;
    }
    case 'call':
      return 0;
  }
}

const valueOfExpr =
  (expr: Expr): Read =>
  (replica) =>
    evaluate(expr, (replica.materialize() ?? {}) as Doc);

/**
 * The paths an expression may read, `*` standing for every key of the record there; `null` when it
 * holds a call this reading cannot see into. `followRows: false` leaves the row of a count unbound.
 */
function pathsOf(expr: Expr, followRows = true): string[][] | null {
  const out: string[][] = [];
  let blind = false;
  const pathOf = (
    e: Expr,
    bound: ReadonlyMap<string, readonly string[]>,
  ): string[] | null => {
    if (e.k === 'at') return [...(bound.get(e.name) ?? [e.name])];
    if (e.k !== 'get') return null;
    const of = pathOf(e.of, bound);
    return of && [...of, e.prop];
  };
  const walk = (e: Expr, bound: ReadonlyMap<string, readonly string[]>) => {
    const path = pathOf(e, bound);
    if (path) {
      out.push(path);
      return;
    }
    switch (e.k) {
      case 'get':
        walk(e.of, bound);
        return;
      case 'not':
        walk(e.arg, bound);
        return;
      case '<':
      case 'and':
        walk(e.l, bound);
        walk(e.r, bound);
        return;
      case 'if':
        walk(e.test, bound);
        walk(e.then, bound);
        walk(e.else, bound);
        return;
      case 'count': {
        const rows = pathOf(e.rows, bound);
        if (!rows) {
          blind = true;
          return;
        }
        out.push(rows);
        walk(
          e.where,
          followRows ? new Map(bound).set(e.row, [...rows, '*']) : bound,
        );
        return;
      }
      case 'call':
        blind = true;
        return;
    }
  };
  walk(expr, new Map());
  return blind ? null : unique(out);
}

/** The registers at the paths of this state the patterns stand for, and above them down to depth `from`. */
const onPatterns =
  (patterns: readonly (readonly string[])[], from = 0): Read =>
  (replica) => {
    const doc = replica.materialize();
    const paths: string[][] = [];
    const expand = (
      pattern: readonly string[],
      i: number,
      path: string[],
      cur: unknown,
    ) => {
      if (i === pattern.length) {
        paths.push(...above(path, Math.min(from, path.length)), path);
        return;
      }
      const keys =
        pattern[i] !== '*'
          ? [pattern[i]]
          : isRec(cur)
            ? Object.keys(cur).sort()
            : [];
      for (const key of keys)
        expand(
          pattern,
          i + 1,
          [...path, key],
          isRec(cur) ? cur[key] : undefined,
        );
    };
    for (const pattern of patterns) expand(pattern, 0, [], doc);
    return unique(paths).map(registers(replica));
  };

const overdueOf = (task: Expr): Expr =>
  and(not(get(task, 'done')), less(get(task, 'due'), at('asOf')));

const overdueCount: Expr = {
  k: 'count',
  rows: at('tasks'),
  row: 'task',
  where: overdueOf(at('task')),
};

const eitherBranch: Expr = {
  k: 'if',
  test: at('enabled'),
  then: overdueOf(get(at('tasks'), 'r1')),
  else: at('fallback'),
};

const collides = (rules: Rules, key: Read, value: Read, numRuns: number) =>
  searchWorlds(rules, (world) => findCollision(world, key, value), numRuns);

const patterns = (expr: Expr, followRows = true): string[][] => {
  const paths = pathsOf(expr, followRows);
  if (!paths) throw new Error('the expression holds a call');
  return paths;
};

const reused = (rules: Rules, key: Read, formula: Formula, numRuns = 3000) => {
  const found = searchWorlds(
    rules,
    (world) => findCollision(world, key, valueOf(formula)),
    numRuns,
  );
  expect(found && explainCollision(found.world, found.witness)).toBeNull();
};

const breaks = (rules: Rules, key: Read, formula: Formula) =>
  searchWorlds(
    rules,
    (world) => findCollision(world, key, valueOf(formula)),
    1500,
  );

const live = (replica: ConvergingApply, path: readonly string[]): string[] =>
  replica.liveAt(path).map((s) => `${s.kind} ${JSON.stringify(s.value)}`);

describe('the key a result is reused by', () => {
  describe('the search reaches what it must', () => {
    it('builds worlds with states of equal value, rows replaced and removed, and the record of rows replaced', () => {
      let worlds = 0;
      let equal = 0;
      let differ = 0;
      let rowGone = 0;
      let rowsReplaced = 0;
      const value = valueOf(overdue);
      fc.assert(
        fc.property(stepsFor(TASKS), (steps) => {
          const world = run(steps, TASKS);
          worlds++;
          const values = closedSets(world).map((m) =>
            JSON.stringify(value(replay(world, m)) ?? null),
          );
          if (new Set(values).size < values.length) equal++;
          if (new Set(values).size > 1) differ++;
          const paths = world.envs.flatMap((e) =>
            e.ops
              .filter((op) => op.kind !== 'clear')
              .map((op) => op.path.join('.')),
          );
          if (paths.includes('tasks.r1')) rowGone++;
          if (paths.includes('tasks')) rowsReplaced++;
        }),
        { numRuns: 400, seed: SEED },
      );
      expect(equal / worlds).toBeGreaterThan(0.8);
      expect(differ / worlds).toBeGreaterThan(0.6);
      expect(rowGone / worlds).toBeGreaterThan(0.5);
      expect(rowsReplaced / worlds).toBeGreaterThan(0.3);
    });
  });

  describe('a formula over one row', () => {
    it('the registers at the paths it read do not settle its value', () => {
      const found = breaks(ROWS_STAY, atReads(overdue), overdue);
      expect(found).not.toBeNull();
    });

    it('pinned: a row written whole leaves the registers of its fields empty, so replacing it shows at none of them', () => {
      const world = run([write(0, ROW_TO_SCALAR, 0)], TASKS);
      expect(world.envs[0].ops.map((op) => op.kind)).toEqual(['set']);
      const [before, after] = [replay(world, 0b0), replay(world, 0b1)];
      expect(live(before, DUE)).toEqual([]);
      expect(live(after, DUE)).toEqual([]);
      expect(valueOf(overdue)(before)).toBe(true);
      expect(valueOf(overdue)(after)).toBeNull();
    });

    it('pinned: the same for a row a write put there and a write removed', () => {
      const world = run([write(0, SET_ROW, 1), write(0, DROP_ROW, 0)], {
        ...TASKS,
        root: { ...TASKS.root, tasks: {} },
      });
      expect(world.envs.map((e) => e.ops.map((op) => op.kind))).toEqual([
        ['set'],
        ['delete'],
      ]);
      const states = [0b00, 0b01, 0b11].map((m) => replay(world, m));
      expect(states.map((s) => live(s, DUE))).toEqual([[], [], []]);
      expect(states.map(valueOf(overdue))).toEqual([null, true, null]);
    });

    it('pinned: once a field was written by itself, replacing the row clears it there', () => {
      const world = run(
        [write(0, SET_DUE, 3), write(0, ROW_TO_SCALAR, 0)],
        TASKS,
      );
      expect(world.envs[1].ops.map((op) => op.kind)).toEqual(['set', 'clear']);
      expect(live(replay(world, 0b01), DUE)).toEqual(['set 3']);
      expect(live(replay(world, 0b11), DUE)).toEqual(['clear undefined']);
    });

    it('with the register of the row they do, while the record of rows is never replaced', () => {
      reused(ROWS_STAY, onReadPaths(overdue, 2), overdue);
    });

    it('but not once it can be', () => {
      expect(breaks(TASKS, onReadPaths(overdue, 2), overdue)).not.toBeNull();
    });

    it('pinned: the record of rows is replaced by a scalar, and no register of the row shows it', () => {
      const world = run([write(0, CLEAR_ROWS, 0)], TASKS);
      expect(world.envs[0].ops.map((op) => op.path.join('.'))).toEqual([
        'tasks',
      ]);
      const [before, after] = [replay(world, 0b0), replay(world, 0b1)];
      const key = onReadPaths(overdue, 2);
      expect(JSON.stringify(key(before))).toBe(JSON.stringify(key(after)));
      expect(valueOf(overdue)(before)).toBe(true);
      expect(valueOf(overdue)(after)).toBeNull();
    });

    it('with every register above each read they do', () => {
      reused(TASKS, onReadPaths(overdue), overdue);
    });

    it('also when a delivery can skip what a write was written over: no watermark is needed to reuse', () => {
      reused({ ...TASKS, gaps: true }, onReadPaths(overdue), overdue, 1500);
    });

    it('the winning write of each of those registers is enough', () => {
      reused(TASKS, onReadPaths(overdue, 0, 'winner'), overdue);
    });
  });

  describe('a formula that reads one of two branches', () => {
    it('the registers on the paths it read, and above, settle its value', () => {
      reused(TASKS, onReadPaths(branch), branch);
    });

    it('pinned: a write on the branch not taken leaves the key as it was', () => {
      const world = run(
        [write(0, SET_FALLBACK, 2), write(0, SET_ENABLED, 1)],
        TASKS,
      );
      const key = (mask: number): string =>
        JSON.stringify(onReadPaths(branch)(replay(world, mask)));
      expect(key(0b01)).toBe(key(0b00));
      expect(key(0b11)).not.toBe(key(0b01));
    });

    it('a key over both branches is sound too, and shares less', () => {
      const both: Formula = (get) => [get(['fallback']), overdue(get)];
      const wide = onReadPaths((get) => [get(['enabled']), both(get)]);
      reused(TASKS, wide, branch, 1500);
      const narrow = sharedShare(
        TASKS,
        onReadPaths(branch),
        valueOf(branch),
        300,
      );
      const all = sharedShare(TASKS, wide, valueOf(branch), 300);
      expect(narrow).toBeGreaterThan(all);
    });
  });

  describe('how much is shared', () => {
    it('states that agree on the value agree on the key in a part of the cases, and on everything they hold in none', () => {
      const value = valueOf(overdue);
      const byLive = sharedShare(TASKS, onReadPaths(overdue), value, 300);
      const byWinner = sharedShare(
        TASKS,
        onReadPaths(overdue, 0, 'winner'),
        value,
        300,
      );
      expect(byLive).toBeGreaterThan(0.05);
      expect(byWinner).toBeGreaterThanOrEqual(byLive);
      expect(byWinner).toBeLessThan(1);
    });
  });

  describe('a key worked out from an expression, without running it', () => {
    it('reads a count over the rows as the record of rows and two fields of every row', () => {
      expect(pathsOf(overdueCount)).toEqual([
        ['tasks'],
        ['tasks', '*', 'done'],
        ['tasks', '*', 'due'],
        ['asOf'],
      ]);
    });

    it('a count over the rows: those registers, and above, settle its value', () => {
      const found = collides(
        TASKS,
        onPatterns(patterns(overdueCount)),
        valueOfExpr(overdueCount),
        3000,
      );
      expect(found && explainCollision(found.world, found.witness)).toBeNull();
    });

    it('pinned: a row that is added shows in the key', () => {
      const world = run([write(0, ADD_ROW, 1)], TASKS);
      const key = onPatterns(patterns(overdueCount));
      const [before, after] = [replay(world, 0b0), replay(world, 0b1)];
      expect(JSON.stringify(key(after))).not.toBe(JSON.stringify(key(before)));
      expect(valueOfExpr(overdueCount)(before)).toBe(1);
      expect(valueOfExpr(overdueCount)(after)).toBe(2);
    });

    it('a reading that does not follow the row into the condition misses the fields, and its key does not', () => {
      expect(pathsOf(overdueCount, false)).toEqual([
        ['tasks'],
        ['task', 'done'],
        ['task', 'due'],
        ['asOf'],
      ]);
      expect(
        collides(
          TASKS,
          onPatterns(patterns(overdueCount, false)),
          valueOfExpr(overdueCount),
          1500,
        ),
      ).not.toBeNull();
    });

    it('nor does the full reading without the registers above', () => {
      expect(
        collides(
          TASKS,
          onPatterns(patterns(overdueCount), Infinity),
          valueOfExpr(overdueCount),
          1500,
        ),
      ).not.toBeNull();
    });

    it('a choice between two branches is read as both, and that key settles its value', () => {
      const found = collides(
        TASKS,
        onPatterns(patterns(eitherBranch)),
        valueOfExpr(eitherBranch),
        1500,
      );
      expect(found && explainCollision(found.world, found.witness)).toBeNull();
    });

    it('an expression with a call it cannot see into gets no key', () => {
      const now: Expr = { k: 'call', name: 'now' };
      expect(
        pathsOf({
          ...overdueCount,
          where: less(get(at('task'), 'due'), now),
        }),
      ).toBeNull();
    });
  });

  describe('a row that moves while its result is on the way', () => {
    it('pinned: the result still fits its row by key, and would land on the other row by position', () => {
      const first = posBetween();
      const second = posBetween(first);
      const moved: Rules = {
        root: {
          asOf: 2,
          tasks: {
            r1: { ...row(1), [POS_SEGMENT]: first },
            r2: { ...row(1), [POS_SEGMENT]: second },
          },
        },
        edits: [
          editRow((r) => ({ ...r, [POS_SEGMENT]: posBetween(second) })),
          editRow((r, v) => ({ ...r, title: v })),
        ],
      };
      const world = run([write(0, 0, 0), write(0, 1, 4), deliver(1, 1)], moved);
      const sent = replay(world, 0b00);
      const back = replay(world, 0b11);

      const doc = signal(sent.materialize() as Doc);
      let built = 0;
      const rows = mapArray(
        computed(() => orderedEntries(doc()['tasks'] as Doc)),
        (entry, index) => ({ id: ++built, key: entry().key, index }),
        { key: (entry) => entry.key },
      );
      const at = rows().findIndex((r) => r.key === 'r1');
      expect(rows().map((r) => [r.key, r.id])).toEqual([
        ['r1', 1],
        ['r2', 2],
      ]);

      doc.set(back.materialize() as Doc);
      expect(rows().map((r) => [r.key, r.id, r.index()])).toEqual([
        ['r2', 2, 0],
        ['r1', 1, 1],
      ]);
      expect(rows()[at].key).toBe('r2');

      const key = onReadPaths(overdue);
      expect(JSON.stringify(key(back))).toBe(JSON.stringify(key(sent)));
      expect(valueOf(overdue)(back)).toBe(valueOf(overdue)(sent));
      expect(back.appliedFrontier()).not.toEqual(sent.appliedFrontier());
    });
  });
});
