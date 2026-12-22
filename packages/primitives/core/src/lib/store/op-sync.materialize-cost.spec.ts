import { type StoreOp } from './op-log';
import {
  createConvergingApply,
  OP_PROTO_VERSION,
  type OpEnvelope,
  type RegisterCheckpoint,
} from './op-sync';

// Rebuilding a value from its registers must cost in proportion to what it holds. A record with
// thousands of keys, each its own register (a map keyed by path, say), used to be copied whole for
// every one of them. The rebuild may reuse the containers it made itself; it must never write into
// a value a register holds or into a result it already handed out.

type Path = (string | number)[];

function env(
  ops: StoreOp[],
  stamp: { p: number; origin?: string },
): OpEnvelope {
  return {
    proto: OP_PROTO_VERSION,
    instance: 'g',
    origin: stamp.origin ?? 'o',
    writer: 'w',
    version: 1,
    hlc: { p: stamp.p, l: 0 },
    policyVersion: 0,
    ops: ops.map((o) => ({
      cites: [],
      epoch: 0,
      ...o,
    })) as unknown as OpEnvelope['ops'],
  };
}

const set = (path: Path, next: unknown): StoreOp => ({
  kind: 'set',
  path,
  next,
});

const del = (path: Path, prev: unknown): StoreOp => ({
  kind: 'delete',
  path,
  prev,
});

let stamp = 0;
const reg = (path: Path, value: unknown): RegisterCheckpoint => ({
  path,
  siblings: [
    {
      kind: 'set',
      value,
      writer: 'w',
      origin: 'o',
      hlc: { p: 1, l: ++stamp },
      epoch: 0,
    },
  ],
  water: {},
});

const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

/** A small seeded generator, so a failing case can be run again. */
const seeded = (seed: number): (() => number) => {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

describe('createConvergingApply: the cost of a rebuild', () => {
  const wide = (count: number): RegisterCheckpoint[] => {
    const regs = [reg([], { maps: {} }), reg(['maps'], { a: {}, b: {} })];
    for (let i = 0; i < count; i++) {
      regs.push(reg(['maps', 'a', `key${i}`], `value ${i}`));
      regs.push(reg(['maps', 'b', `key${i}`], { n: i }));
    }
    return regs;
  };

  const spread = (count: number): RegisterCheckpoint[] => {
    const groups = 100;
    const regs = [reg([], { maps: {} }), reg(['maps'], { a: {}, b: {} })];
    for (let g = 0; g < groups; g++) {
      regs.push(reg(['maps', 'a', `group${g}`], {}));
      regs.push(reg(['maps', 'b', `group${g}`], {}));
    }
    for (let i = 0; i < count; i++) {
      regs.push(reg(['maps', 'a', `group${i % groups}`, `key${i}`], `v ${i}`));
      regs.push(reg(['maps', 'b', `group${i % groups}`, `key${i}`], { n: i }));
    }
    return regs;
  };

  const rebuild = (regs: RegisterCheckpoint[]): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run++) {
      const conv = createConvergingApply();
      const from = performance.now();
      conv.load(regs);
      conv.materialize();
      best = Math.min(best, performance.now() - from);
    }
    return best;
  };

  it('CONTROL: both shapes rebuild to every key', () => {
    const count = 300;
    const a = createConvergingApply();
    a.load(wide(count));
    const wideDoc = a.materialize() as {
      maps: { a: Record<string, unknown>; b: Record<string, unknown> };
    };
    expect(Object.keys(wideDoc.maps.a)).toHaveLength(count);
    expect(wideDoc.maps.b['key7']).toEqual({ n: 7 });

    const b = createConvergingApply();
    b.load(spread(count));
    const spreadDoc = b.materialize() as {
      maps: { a: Record<string, Record<string, unknown>> };
    };
    const held = Object.values(spreadDoc.maps.a).reduce(
      (sum, group) => sum + Object.keys(group).length,
      0,
    );
    expect(held).toBe(count);
  });

  it('thousands of keys under one record cost about what the same keys cost spread out', () => {
    const count = 3000;
    rebuild(wide(200));
    rebuild(spread(200));

    const spreadMs = rebuild(spread(count));
    const wideMs = rebuild(wide(count));

    // measured before the fix: wide took more than twenty times the spread shape
    expect(wideMs).toBeLessThan(Math.max(spreadMs * 6, 60));
  }, 120_000);
});

describe('createConvergingApply: a rebuild writes into nothing it was given', () => {
  it('leaves frozen register values alone while writes land inside them', () => {
    const root = deepFreeze({
      cfg: { theme: { tone: 'light', sizes: { s: 1, m: 2 } }, list: [1, 2, 3] },
      keep: { x: 1 },
    });
    const conv = createConvergingApply();
    conv.ingest(env([set([], root)], { p: 1, origin: 'A' }));

    const writes: StoreOp[] = [
      set(['cfg', 'theme', 'tone'], 'dark'),
      set(['cfg', 'theme', 'sizes', 'l'], 3),
      set(['cfg', 'theme', 'sizes', 'm'], deepFreeze({ px: 20 })),
      set(['cfg', 'list', 1], 20),
      del(['keep', 'x'], 1),
      set(['fresh'], deepFreeze({ made: { here: true } })),
      set(['fresh', 'made', 'more'], 1),
    ];
    writes.forEach((op, at) =>
      conv.ingest(env([deepFreeze(op)], { p: 2 + at, origin: 'B' })),
    );

    const expected = {
      cfg: {
        theme: { tone: 'dark', sizes: { s: 1, m: { px: 20 }, l: 3 } },
        list: [1, 20, 3],
      },
      keep: {},
      fresh: { made: { here: true, more: 1 } },
    };
    expect(conv.materialize()).toEqual(expected);
    expect(root).toEqual({
      cfg: { theme: { tone: 'light', sizes: { s: 1, m: 2 } }, list: [1, 2, 3] },
      keep: { x: 1 },
    });

    const restored = createConvergingApply();
    restored.load(deepFreeze(conv.checkpoint()));
    expect(restored.materialize()).toEqual(expected);
  });

  it('leaves an earlier result alone when later writes rebuild the value', () => {
    const conv = createConvergingApply();
    conv.ingest(env([set([], { map: {} })], { p: 1, origin: 'A' }));
    for (let i = 0; i < 20; i++) {
      conv.ingest(env([set(['map', `k${i}`], { n: i })], { p: 2 + i }));
    }

    const first = conv.materialize();
    const firstAsText = JSON.stringify(first);
    const deltas = conv.ingest(
      env([set(['map'], { replaced: true })], { p: 50, origin: 'C' }),
    );
    const deltaAsText = JSON.stringify(deltas);

    conv.ingest(env([set(['map', 'k3', 'n'], 'changed')], { p: 51 }));
    conv.ingest(env([set(['map', 'late'], 1)], { p: 52 }));
    const second = conv.materialize();

    expect(JSON.stringify(first)).toBe(firstAsText);
    expect(JSON.stringify(deltas)).toBe(deltaAsText);
    expect(second).not.toBe(first);
    expect(conv.materialize()).toEqual(second);
    expect(conv.materialize()).not.toBe(second);
  });

  it('copies a result that comes back as a written value before writing inside it', () => {
    const conv = createConvergingApply();
    conv.ingest(env([set([], { map: { held: { deep: 1 } } })], { p: 1 }));
    conv.ingest(env([set(['map', 'a'], 1)], { p: 2 }));
    conv.ingest(env([set(['map', 'held', 'more'], 2)], { p: 3 }));

    // a rebuilt value is the caller's: here it is written back under another key, as a store would
    const built = deepFreeze(conv.materialize()) as {
      map: { held: object };
    };
    conv.ingest(env([set(['again'], built.map)], { p: 4 }));
    conv.ingest(env([set(['again', 'b'], 2)], { p: 5 }));
    conv.ingest(env([set(['again', 'held', 'deep'], 'changed')], { p: 6 }));

    expect(conv.materialize()).toEqual({
      map: { a: 1, held: { deep: 1, more: 2 } },
      again: { a: 1, b: 2, held: { deep: 'changed', more: 2 } },
    });
    expect(built.map).toEqual({ a: 1, held: { deep: 1, more: 2 } });
  });

  it('two rebuilds of the same registers share no container they made', () => {
    const conv = createConvergingApply();
    conv.ingest(env([set([], { map: { held: { deep: 1 } } })], { p: 1 }));
    conv.ingest(env([set(['map', 'a'], 1)], { p: 2 }));
    conv.ingest(env([set(['map', 'held', 'more'], 2)], { p: 3 }));

    const one = conv.materialize() as { map: { held: object } };
    const two = conv.materialize() as { map: { held: object } };

    expect(two).toEqual(one);
    expect(two).not.toBe(one);
    expect(two.map).not.toBe(one.map);
    expect(two.map.held).not.toBe(one.map.held);
  });
});

describe('createConvergingApply: a rebuild of nested records, against a plain merge', () => {
  type Node = {
    readonly path: Path;
    readonly value: unknown;
    readonly children: Node[];
  };

  /** How many registers one generated tree may hold, so a seed stays small enough to run 200 of. */
  const TREE_SIZE = 400;

  const grow = (
    next: () => number,
    path: Path,
    depth: number,
    registers: RegisterCheckpoint[],
    from = registers.length,
  ): Node => {
    const full = (): boolean => registers.length - from >= TREE_SIZE;
    const leaf = depth === 0 || full() || next() < 0.25;
    const own: Record<string, unknown> = {};
    const plain = Math.floor(next() * 4);
    for (let i = 0; i < plain; i++) {
      own[`p${i}`] = next() < 0.5 ? i : { inner: { at: i }, list: [i, i + 1] };
    }
    const value = leaf && next() < 0.5 ? `leaf ${path.join('.')}` : own;
    registers.push(reg(path, deepFreeze(value)));
    const node: Node = { path, value, children: [] };
    if (leaf || typeof value === 'string') return node;

    const fan =
      next() < 0.2 ? 40 + Math.floor(next() * 40) : 1 + Math.floor(next() * 3);
    for (let i = 0; i < fan; i++) {
      // a child may take a key its parent's value already holds: the deeper register wins
      const key =
        next() < 0.3 && plain > 0 ? `p${Math.floor(next() * plain)}` : `c${i}`;
      if (full()) break;
      if (
        node.children.some((child) => child.path[child.path.length - 1] === key)
      )
        continue;
      node.children.push(
        grow(next, [...path, key], depth - 1, registers, from),
      );
    }
    return node;
  };

  /** What the registers mean, written without the library: a record's own keys, then its children's. */
  const merged = (node: Node): unknown => {
    if (typeof node.value === 'string') return node.value;
    const out: Record<string, unknown> = structuredClone(
      node.value as Record<string, unknown>,
    );
    for (const child of node.children) {
      out[String(child.path[child.path.length - 1])] = merged(child);
    }
    return out;
  };

  const shuffled = <T>(items: T[], next: () => number): T[] => {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };

  it('CONTROL: the generator reaches wide records, overridden keys and depth', () => {
    const registers: RegisterCheckpoint[] = [];
    let widest = 0;
    let overridden = 0;
    let deepest = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const walk = (node: Node): void => {
        widest = Math.max(widest, node.children.length);
        deepest = Math.max(deepest, node.path.length);
        for (const child of node.children) {
          const key = String(child.path[child.path.length - 1]);
          if (key.startsWith('p')) overridden += 1;
          walk(child);
        }
      };
      walk(grow(seeded(seed), [], 4, registers));
    }
    expect(widest).toBeGreaterThanOrEqual(40);
    expect(overridden).toBeGreaterThan(20);
    expect(deepest).toBeGreaterThanOrEqual(4);
  });

  it('equals the plain merge for every seed, in any load order', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const next = seeded(seed);
      const registers: RegisterCheckpoint[] = [];
      const tree = grow(next, [], 4, registers);
      const expected = merged(tree);

      const conv = createConvergingApply();
      conv.load(shuffled(registers, next));
      const got = conv.materialize();

      if (JSON.stringify(sorted(got)) !== JSON.stringify(sorted(expected))) {
        throw new Error(
          `seed ${seed}: the rebuild differs from the plain merge`,
        );
      }
    }
  });

  const sorted = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sorted);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, sorted(child)]),
    );
  };
});
