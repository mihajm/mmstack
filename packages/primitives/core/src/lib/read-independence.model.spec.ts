import {
  computed,
  createEnvironmentInjector,
  effect,
  EnvironmentInjector,
  runInInjectionContext,
  signal,
  type WritableSignal,
} from '@angular/core';
import {
  producerUpdateValueVersion,
  setPostProducerCreatedFn,
  type ReactiveNode,
} from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { debounce, debounced } from './debounced';
import { derived } from './derived';
import { keepPrevious } from './keep-previous';
import { mapArray } from './mappers';
import { mutable } from './mutable';
import { forkStore } from './store/fork-store';
import { store, toStore } from './store/store';
import { throttle, throttled } from './throttled';
import { withHistory } from './with-history';

// Does reading a value change what a later read returns?
//
// A schedule is a run of writes, timer advances, effect flushes and reads over one primitive. Some of
// its reads are kept and some are extra. The schedule is played twice on fresh instances, once with
// the extra reads and once without, and the kept reads are compared. For a value that is a function of
// what was written and how much time passed, the two runs agree. A break is a schedule where an extra
// read changed a later kept read.
//
// The extra reads come in six forms: a plain call, a call through a computed that reads the value,
// a standing effect that reads the value at every flush (the extra read steps then do nothing), a look
// at the fields and links of every node the primitive created with no call to any of them, that look
// after asking each node to bring itself up to date, and a rebuild: running the function of each stale
// computed whose inputs are all fresh, outside the graph.
//
// The same question is asked of two instances over one source: the extra reads are of the one, the kept
// reads of the other. When they change nothing, the order in which two instances are read changes nothing.
//
// No break in a bounded search is evidence, not a proof.
//
// NON-COVERAGE (what this search does not reach):
// - primitives not listed below: chunked, pooled, stored, until, tabSync, the sensors, the pipeable
//   operators, the concurrency primitives and the keyed and index mappers
// - a reader that is itself read by the rig, and readers nested in one another
// - one instance that reads another, two instances of different kinds, and options other than the ones
//   each rig sets
// - schedules above 24 steps

// the searches run for seconds; the default limit is too close when the whole suite runs beside them
vi.setConfig({ testTimeout: 60_000 });

type Rig = {
  readonly acts: readonly ((value: number | undefined) => void)[];
  read(): unknown;
  /** What the extra reads read, when it is not what the kept reads read. */
  other?(): unknown;
};

type Subject = {
  readonly make: () => Rig;
  readonly values?: readonly (number | undefined)[];
  /** Whether two observed values count as the same; exact when absent. */
  readonly same?: (a: unknown, b: unknown) => boolean;
};

type Step =
  | { readonly do: 'act'; readonly which: number; readonly value: number }
  | { readonly do: 'time'; readonly ms: number }
  | { readonly do: 'flush' }
  | { readonly do: 'read'; readonly kept: boolean };

/**
 * How the extra reads are made: a plain call, through a computed, by a standing effect, by looking at
 * every node the primitive created without calling any of them (as Angular's signal graph for
 * developer tools does), or by that look after asking each node to bring itself up to date.
 */
type Reader =
  | 'plain'
  | 'computed'
  | 'effect'
  | 'structure'
  | 'refresh'
  | 'rebuild';

type Looked = { nodes: number; links: number };

function look(nodes: readonly ReactiveNode[], into: Looked): void {
  for (const node of nodes) {
    into.nodes++;
    void (node as { value?: unknown }).value;
    void node.version;
    void node.dirty;
    void node.lastCleanEpoch;
    for (let l = node.producers; l !== undefined; l = l.nextProducer) {
      into.links++;
      void l.lastReadVersion;
      void l.producer.version;
    }
    for (let l = node.consumers; l !== undefined; l = l.nextConsumer) {
      into.links++;
      void l.consumer.dirty;
    }
  }
}

const VALUES = [0, 1, 2, 3];

const frozen = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (_key, v) => (v === undefined ? '(undefined)' : v)),
  );

/** The kept reads of one run, with or without the extra reads, and the read at the end. */
// Angular's scheduler counts notifications until the event loop turns, and a tick leaves it expecting
// one: flushing and then yielding keeps one run from leaking into the next
const flush = async (): Promise<void> => {
  TestBed.tick();
  await Promise.resolve();
};

async function observe(
  subject: Subject,
  steps: readonly Step[],
  extraReads: boolean,
  reader: Reader = 'plain',
  looked: Looked = { nodes: 0, links: 0 },
  atEnd?: (nodes: readonly ReactiveNode[]) => void,
): Promise<unknown[]> {
  await flush();
  const injector = createEnvironmentInjector(
    [],
    TestBed.inject(EnvironmentInjector),
  );
  const values = subject.values ?? VALUES;
  const nodes: ReactiveNode[] = [];
  let read: () => unknown = () => undefined;
  const through = computed(() => read());
  const created = setPostProducerCreatedFn((node) => nodes.push(node));
  try {
    const rig = runInInjectionContext(injector, subject.make);
    read = () => (rig.other ? rig.other() : rig.read());
    if (extraReads && reader === 'effect')
      runInInjectionContext(injector, () => effect(() => void read()));
    const seen: unknown[] = [];
    for (const step of steps) {
      if (step.do === 'act')
        rig.acts[step.which % rig.acts.length](
          values[step.value % values.length],
        );
      else if (step.do === 'time') {
        vi.advanceTimersByTime(step.ms);
        // microtasks run after a timer: until they do, a tick on it changes how the next write schedules
        await Promise.resolve();
      } else if (step.do === 'flush') await flush();
      else if (step.kept) seen.push(frozen(rig.read()));
      else if (extraReads && reader === 'plain') read();
      else if (extraReads && reader === 'computed') through();
      else if (extraReads && reader === 'structure') look(nodes, looked);
      else if (extraReads && reader === 'refresh') {
        for (const node of [...nodes]) producerUpdateValueVersion(node);
        look(nodes, looked);
      } else if (extraReads && reader === 'rebuild')
        for (const node of [...nodes])
          if (rebuildable(node)) {
            looked.nodes++;
            node.computation();
          }
    }
    atEnd?.(nodes);
    seen.push(frozen(rig.read()));
    return seen;
  } finally {
    setPostProducerCreatedFn(created);
    injector.destroy();
  }
}

type ComputedNode = ReactiveNode & {
  value: unknown;
  computation: () => unknown;
  equal: (a: unknown, b: unknown) => boolean;
};

const isComputed = (node: ReactiveNode): node is ComputedNode =>
  node.kind === 'computed';

function linksOf(node: ReactiveNode) {
  const out = [];
  for (let l = node.producers; l !== undefined; l = l.nextProducer) out.push(l);
  return out;
}

/** Whether a node holds its present value, told from versions on its links alone. */
function freshByLook(
  node: ReactiveNode,
  seen = new Set<ReactiveNode>(),
): boolean {
  if (seen.has(node)) return true;
  seen.add(node);
  if (typeof (node as { value?: unknown }).value === 'symbol') return false;
  return linksOf(node).every(
    (l) =>
      l.lastReadVersion === l.producer.version && freshByLook(l.producer, seen),
  );
}

/** A stale computed that has run before and whose every input is fresh: its function can run on them. */
function rebuildable(node: ReactiveNode): node is ComputedNode {
  if (!isComputed(node) || node.producers === undefined || freshByLook(node))
    return false;
  if (typeof node.value === 'symbol') return false;
  return linksOf(node).every((l) => freshByLook(l.producer));
}

type Tally = {
  fresh: number;
  freshWrong: number;
  rebuilt: number;
  rebuiltWrong: number;
  rebuiltWrongPastEqual: number;
  staleDeeper: number;
  staleLinked: number;
  shallowFresh: number;
  shallowFreshWrong: number;
};

/** The same question answered from a node's own links only, not from the links above them. */
const freshByDirectLinks = (node: ReactiveNode): boolean =>
  typeof (node as { value?: unknown }).value !== 'symbol' &&
  linksOf(node).every((l) => l.lastReadVersion === l.producer.version);

/**
 * At the end of a run: what a look says against what a pull then returns, node by node. Every node
 * is sorted and every rebuild is run before the first pull, since a pull of one node freshens the
 * inputs of the next.
 */
function tally(nodes: readonly ReactiveNode[], into: Tally): void {
  const same = (a: unknown, b: unknown): boolean =>
    JSON.stringify(frozen(a)) === JSON.stringify(frozen(b));
  const sorted = [...nodes].filter(isComputed).map((node) => {
    const fresh = freshByLook(node);
    const canRebuild: boolean = rebuildable(node);
    const ran = typeof node.value !== 'symbol';
    return {
      node,
      fresh,
      canRebuild,
      deeper: !fresh && !canRebuild && ran,
      shallow: !fresh && !canRebuild && ran && freshByDirectLinks(node),
      before: node.value,
      rebuilt: undefined as unknown,
    };
  });
  for (const node of nodes)
    if (node.kind === 'linkedSignal' && !freshByLook(node)) into.staleLinked++;
  for (const entry of sorted)
    if (entry.canRebuild) entry.rebuilt = entry.node.computation();
  for (const {
    node,
    fresh,
    canRebuild,
    deeper,
    shallow,
    before,
    rebuilt,
  } of sorted) {
    producerUpdateValueVersion(node);
    if (fresh) {
      into.fresh++;
      if (!same(before, node.value)) into.freshWrong++;
    } else if (canRebuild) {
      into.rebuilt++;
      if (!same(rebuilt, node.value)) {
        into.rebuiltWrong++;
        if (!node.equal(rebuilt, node.value)) into.rebuiltWrongPastEqual++;
      }
    } else if (deeper) {
      into.staleDeeper++;
      if (shallow) {
        into.shallowFresh++;
        if (!same(before, node.value)) into.shallowFreshWrong++;
      }
    }
  }
}

const show = (steps: readonly Step[]): string =>
  steps
    .map((s) =>
      s.do === 'act'
        ? `act${s.which}(${s.value})`
        : s.do === 'time'
          ? `+${s.ms}ms`
          : s.do === 'flush'
            ? 'flush'
            : s.kept
              ? 'READ'
              : 'extra read',
    )
    .join(', ');

/** `null` when the extra reads change no kept read; otherwise what differed. */
async function breakOf(
  subject: Subject,
  steps: readonly Step[],
  reader: Reader = 'plain',
): Promise<string | null> {
  const withExtra = await observe(subject, steps, true, reader);
  const without = await observe(subject, steps, false, reader);
  const same =
    subject.same ??
    ((a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b));
  const at = withExtra.findIndex((v, i) => !same(v, without[i]));
  if (at < 0) return null;
  return [
    `schedule: ${show(steps)}, READ`,
    `kept read ${at + 1} with the extra reads:    ${JSON.stringify(withExtra[at])}`,
    `kept read ${at + 1} without the extra reads: ${JSON.stringify(without[at])}`,
  ].join('\n');
}

const stepsArb: fc.Arbitrary<Step[]> = fc.array(
  fc.oneof(
    {
      weight: 3,
      arbitrary: fc.record({
        do: fc.constant('act' as const),
        which: fc.nat(3),
        value: fc.nat(7),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        do: fc.constant('time' as const),
        ms: fc.constantFrom(1, 5, 10, 20),
      }),
    },
    { weight: 1, arbitrary: fc.constant({ do: 'flush' as const }) },
    {
      weight: 3,
      arbitrary: fc.record({
        do: fc.constant('read' as const),
        kept: fc.boolean(),
      }),
    },
  ),
  { maxLength: 24, size: 'max' },
);

const SEED = 20261218;

/** Searches generated schedules for a break; returns the shrunk one explained, or `null`. */
async function search(
  subject: Subject,
  numRuns = 4000,
  reader: Reader = 'plain',
): Promise<string | null> {
  const out = await fc.check(
    fc.asyncProperty(
      stepsArb,
      async (steps) => (await breakOf(subject, steps, reader)) === null,
    ),
    { numRuns, seed: SEED },
  );
  if (!out.failed) return null;
  const steps = (out.counterexample as [Step[]])[0];
  const again = await breakOf(subject, steps, reader);
  // a run that failed without a break that replays is a fault of this search, never a result
  if (again === null)
    throw new Error(
      `the search stopped on a schedule that does not break when replayed: ${show(steps)}\n${String((out as { errorInstance?: unknown }).errorInstance ?? '')}`,
    );
  return again;
}

const act = (which: number, value: number): Step => ({
  do: 'act',
  which,
  value,
});
const extra: Step = { do: 'read', kept: false };

type Item = { readonly id: number; readonly n: number };

const parity = (a: unknown, b: unknown): boolean =>
  (a as number) % 2 === (b as number) % 2;

const SUBJECTS = {
  computed: {
    make: () => {
      const s = signal(0);
      const double = computed(() => s() * 2);
      return { acts: [(v) => s.set(v ?? 0)], read: double };
    },
  },
  chain: {
    make: () => {
      const s = signal(0);
      const t = signal(0);
      const a = computed(() => s() + 1);
      const b = computed(() => a() * 2);
      const c = computed(() => b() + t());
      return {
        acts: [(v) => s.set(v ?? 0), (v) => t.set(v ?? 0)],
        read: c,
      };
    },
  },
  effectCopy: {
    make: () => {
      const s = signal(0);
      const copy = signal(0);
      effect(() => copy.set(s()));
      return { acts: [(v) => s.set(v ?? 0)], read: copy };
    },
  },
  derived: {
    make: () => {
      const s = signal({ a: 0, b: 0 });
      const a = derived(s, 'a');
      return {
        acts: [(v) => a.set(v ?? 0), (v) => s.set({ a: v ?? 0, b: v ?? 0 })],
        read: () => [a(), s().b],
      };
    },
  },
  mutable: {
    make: () => {
      const m = mutable({ n: 0 });
      return {
        acts: [
          (v) =>
            m.mutate((x) => {
              x.n = v ?? 0;
              return x;
            }),
        ],
        read: () => m().n,
      };
    },
  },
  withHistory: {
    make: () => {
      const h = withHistory(0);
      return {
        acts: [(v) => h.set(v ?? 0), () => h.undo(), () => h.redo()],
        read: () => ({ value: h(), history: [...h.history()] }),
      };
    },
  },
  store: {
    make: () => {
      const s = store({ a: { b: 0 }, c: 0 });
      return {
        acts: [
          (v) => s.a.b.set(v ?? 0),
          (v) => s.c.set(v ?? 0),
          (v) => s.set({ a: { b: v ?? 0 }, c: v ?? 0 }),
        ],
        read: () => [s.a.b(), s.c(), s()],
      };
    },
  },
  mapArray: {
    make: () => {
      const s = signal<Item[]>([
        { id: 0, n: 0 },
        { id: 1, n: 0 },
        { id: 2, n: 0 },
      ]);
      const rows = mapArray(s, (item) => computed(() => item().n), {
        key: (x) => x.id,
      });
      return {
        acts: [
          () => s.update((list) => [...list].reverse()),
          (v) =>
            s.update((list) => [
              ...list,
              {
                id: list.reduce((m, x) => Math.max(m, x.id), 0) + 1,
                n: v ?? 0,
              },
            ]),
          () => s.update((list) => list.slice(1)),
          (v) =>
            s.update((list) =>
              list.map((x, i) => (i === 0 ? { ...x, n: v ?? 0 } : x)),
            ),
        ],
        read: () => rows().map((row) => row()),
      };
    },
  },
  equalByParity: {
    values: [0, 1, 2, 3, 5],
    make: () => {
      const s = signal(0);
      const coarse = computed(() => s(), { equal: parity });
      return { acts: [(v) => s.set(v ?? 0)], read: coarse };
    },
  },
  debounced: {
    make: () => {
      const d = debounced(0, { ms: 10 });
      return { acts: [(v) => d.set(v ?? 0)], read: d };
    },
  },
  throttled: {
    make: () => {
      const t = throttled(0, { ms: 10 });
      return { acts: [(v) => t.set(v ?? 0)], read: t };
    },
  },
  keepPrevious: {
    values: [undefined, 1, 2],
    make: () => {
      const s = signal<number | undefined>(0);
      const kept = keepPrevious(s);
      return { acts: [(v) => s.set(v)], read: kept };
    },
  },
  mapArrayReorders: {
    make: () => {
      const s = signal<Item[]>([
        { id: 0, n: 0 },
        { id: 1, n: 0 },
        { id: 2, n: 0 },
      ]);
      const rows = mapArray(s, (item) => computed(() => item().n), {
        key: (x) => x.id,
      });
      return {
        acts: [() => s.update((list) => [...list].reverse())],
        read: () => rows.reorders() !== null,
      };
    },
  },
  forkStore: {
    make: () => {
      const base = store({ x: 0 });
      const fork = forkStore(base);
      return {
        acts: [(v) => base.x.set(v ?? 0), (v) => fork.store.x.set(v ?? 0)],
        read: () => fork.store().x,
      };
    },
  },
  storeVivify: {
    make: () => {
      const s = store<{ a: Record<string, number> }>(
        { a: { 0: 0 } },
        { vivify: 'auto' },
      );
      return {
        acts: [() => s.a.set(null as never), (v) => s.a['0'].set(v ?? 0)],
        read: () => [s.a['0'](), s()],
      };
    },
  },
} satisfies Record<string, Subject>;

type Instance = { readonly acts?: Rig['acts']; readonly read: () => unknown };

/** Two instances over one source. The extra reads are of the one, the kept reads of the other. */
const beside = <S>(
  source: () => { readonly on: S; readonly acts: Rig['acts'] },
  over: (on: S) => Instance,
): Subject => ({
  make: () => {
    const { on, acts } = source();
    const looked = over(on);
    const kept = over(on);
    return {
      acts: [...acts, ...(kept.acts ?? [])],
      read: kept.read,
      other: looked.read,
    };
  },
});

const numberSource = () => {
  const s = signal<number | undefined>(0);
  return { on: s, acts: [(v: number | undefined) => s.set(v)] };
};

const listSource = () => {
  const s = signal<Item[]>([0, 1, 2].map((id) => ({ id, n: 0 })));
  return {
    on: s,
    acts: [
      () => s.update((list) => [...list].reverse()),
      () => s.update((list) => list.slice(1)),
      (v: number | undefined) =>
        s.update((list) => [
          ...list.map((x) => ({ ...x, n: v ?? 0 })),
          { id: Math.max(0, ...list.map((x) => x.id)) + 1, n: 0 },
        ]),
    ],
  };
};

const rowsOf = (list: WritableSignal<Item[]>) =>
  mapArray(list, (item) => computed(() => item().n), { key: (x) => x.id });

const BESIDE: [string, Subject][] = [
  ['a computed', beside(numberSource, (s) => ({ read: computed(s) }))],
  [
    'a computed with a coarser equal',
    beside(numberSource, (s) => ({ read: computed(s, { equal: parity }) })),
  ],
  [
    'a signal an effect copies into',
    beside(numberSource, (s) => {
      const copy = signal(s());
      effect(() => copy.set(s()));
      return { read: copy };
    }),
  ],
  [
    'derived',
    beside(
      () => {
        const s = signal({ a: 0, b: 0 });
        return {
          on: s,
          acts: [(v) => s.set({ a: v ?? 0, b: v ?? 0 })],
        };
      },
      (s) => {
        const a = derived(s, 'a');
        return { acts: [(v) => a.set(v ?? 0)], read: () => [a(), s().b] };
      },
    ),
  ],
  [
    'withHistory',
    beside(numberSource, (s) => {
      const h = withHistory(s);
      return {
        acts: [(v) => h.set(v), () => h.undo(), () => h.redo()],
        read: () => ({ value: h(), history: [...h.history()] }),
      };
    }),
  ],
  [
    'a store',
    beside(
      () => {
        const s = signal({ a: { b: 0 }, c: 0 });
        return {
          on: s,
          acts: [(v) => s.set({ a: { b: v ?? 0 }, c: v ?? 0 })],
        };
      },
      (s) => {
        const view = toStore(s);
        return {
          acts: [(v) => view.a.b.set(v ?? 0), (v) => view.c.set(v ?? 0)],
          read: () => [view.a.b(), view.c(), view()],
        };
      },
    ),
  ],
  [
    'the rows of mapArray',
    beside(listSource, (list) => {
      const rows = rowsOf(list);
      return { read: () => rows().map((row) => row()) };
    }),
  ],
  [
    'the reorders of mapArray',
    beside(listSource, (list) => ({ read: rowsOf(list).reorders })),
  ],
  [
    'debounced',
    beside(numberSource, (s) => {
      const d = debounce(s, { ms: 10 });
      return { acts: [(v) => d.set(v)], read: d };
    }),
  ],
  [
    'throttled',
    beside(numberSource, (s) => {
      const t = throttle(s, { ms: 10 });
      return { acts: [(v) => t.set(v)], read: t };
    }),
  ],
  ['keepPrevious', beside(numberSource, (s) => ({ read: keepPrevious(s) }))],
  [
    'a fork of a store',
    beside(
      () => {
        const base = store({ x: 0 });
        return { on: base, acts: [(v) => base.x.set(v ?? 0)] };
      },
      (base) => {
        const fork = forkStore(base);
        return {
          acts: [(v) => fork.store.x.set(v ?? 0)],
          read: () => fork.store().x,
        };
      },
    ),
  ],
];

describe('a read and the reads after it', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('builds schedules where an extra read sits between two writes before a kept read', async () => {
    let schedules = 0;
    let reached = 0;
    fc.assert(
      fc.property(stepsArb, (steps) => {
        schedules++;
        const firstAct = steps.findIndex((s) => s.do === 'act');
        const gap = steps.findIndex(
          (s, i) => i > firstAct && s.do === 'read' && !s.kept,
        );
        if (
          firstAct >= 0 &&
          gap >= 0 &&
          steps.some((s, i) => i > gap && s.do === 'act')
        )
          reached++;
      }),
      { numRuns: 400, seed: SEED },
    );
    expect(reached / schedules).toBeGreaterThan(0.4);
  });

  describe('a read changes nothing', () => {
    it('a computed', async () => {
      expect(await search(SUBJECTS.computed)).toBeNull();
    });

    it('a chain of three computeds', async () => {
      expect(await search(SUBJECTS.chain)).toBeNull();
    });

    it('a signal an effect copies into: it lags until the flush, with or without reads', async () => {
      expect(await search(SUBJECTS.effectCopy)).toBeNull();
    });

    it('derived', async () => {
      expect(await search(SUBJECTS.derived)).toBeNull();
    });

    it('mutable', async () => {
      expect(await search(SUBJECTS.mutable)).toBeNull();
    });

    it('withHistory, its value and its history', async () => {
      expect(await search(SUBJECTS.withHistory)).toBeNull();
    });

    it('a store, its leaves and its root', async () => {
      expect(await search(SUBJECTS.store)).toBeNull();
    });

    it('a fork of a store', async () => {
      expect(await search(SUBJECTS.forkStore)).toBeNull();
    });

    it('pinned: a fork read between two changes of its base keeps the staged edit', async () => {
      expect(
        await breakOf(SUBJECTS.forkStore, [
          act(1, 1),
          act(0, 1),
          extra,
          act(0, 0),
        ]),
      ).toBeNull();
    });

    it('the rows of mapArray', async () => {
      expect(await search(SUBJECTS.mapArray)).toBeNull();
    });

    it('a computed with a coarser equal, up to that equal', async () => {
      expect(
        await search({ ...SUBJECTS.equalByParity, same: parity }),
      ).toBeNull();
    });
  });

  describe('a read changes a later read', () => {
    it('a computed with a coarser equal, compared exactly', async () => {
      expect(await search(SUBJECTS.equalByParity)).not.toBeNull();
    });

    it('pinned: an extra read keeps the first of two values the equal calls the same', async () => {
      expect(
        await breakOf(SUBJECTS.equalByParity, [act(0, 1), extra, act(0, 3)]),
      ).not.toBeNull();
    });

    it('debounced', async () => {
      expect(await search(SUBJECTS.debounced)).not.toBeNull();
    });

    it('pinned: debounced shows a write at once unless it was read before', async () => {
      expect(
        await breakOf(SUBJECTS.debounced, [extra, act(0, 1)]),
      ).not.toBeNull();
    });

    it('a store with vivify, as its documentation says', async () => {
      expect(await search(SUBJECTS.storeVivify)).not.toBeNull();
    });

    it('pinned: a level read before it is set to null comes back as it was, one never read takes its shape from the key', async () => {
      const found = await breakOf(SUBJECTS.storeVivify, [
        extra,
        act(0, 0),
        act(1, 1),
      ]);
      expect(found).toContain('with the extra reads:    [1,{"a":{"0":1}}]');
      expect(found).toContain('without the extra reads: [1,{"a":[1]}]');
    });

    it('throttled', async () => {
      expect(await search(SUBJECTS.throttled)).not.toBeNull();
    });

    it('keepPrevious', async () => {
      expect(await search(SUBJECTS.keepPrevious)).not.toBeNull();
    });

    it('pinned: keepPrevious keeps the last value that was read, not the last one written', async () => {
      expect(
        await breakOf(SUBJECTS.keepPrevious, [
          act(0, 1),
          extra,
          act(0, 2),
          act(0, 0),
        ]),
      ).not.toBeNull();
    });

    it('the reorders of mapArray, as its documentation says', async () => {
      expect(await search(SUBJECTS.mapArrayReorders)).not.toBeNull();
    });
  });
  const UNCHANGED: [string, Subject][] = [
    ['a computed', SUBJECTS.computed],
    ['a signal an effect copies into', SUBJECTS.effectCopy],
    ['derived', SUBJECTS.derived],
    ['mutable', SUBJECTS.mutable],
    ['withHistory', SUBJECTS.withHistory],
    ['a store', SUBJECTS.store],
    ['a fork of a store', SUBJECTS.forkStore],
    ['the rows of mapArray', SUBJECTS.mapArray],
    [
      'a computed with a coarser equal, up to that equal',
      { ...SUBJECTS.equalByParity, same: parity },
    ],
  ];
  const CHANGED: [string, Subject][] = [
    [
      'a computed with a coarser equal, compared exactly',
      SUBJECTS.equalByParity,
    ],
    ['debounced', SUBJECTS.debounced],
    ['a store with vivify', SUBJECTS.storeVivify],
    ['throttled', SUBJECTS.throttled],
    ['keepPrevious', SUBJECTS.keepPrevious],
    ['the reorders of mapArray', SUBJECTS.mapArrayReorders],
  ];

  // the same sorting holds when the reader is itself reactive: looking through a computed, or
  // watching from an effect, is no gentler than a plain call
  describe.each(['computed', 'effect'] as const)(
    'when the extra reads are made by a standing %s',
    (reader) => {
      it.each(UNCHANGED)('%s: nothing changes', async (_name, subject) => {
        expect(await search(subject, 2000, reader)).toBeNull();
      });

      it.each(CHANGED)('%s: a later read changes', async (_name, subject) => {
        expect(await search(subject, 1500, reader)).not.toBeNull();
      });
    },
  );

  // several values above change what they show later when they are read; another instance over the same
  // source does not see it
  describe('a read of one instance and the reads of another over the same source', () => {
    it.each(BESIDE)('%s: nothing changes', async (_name, subject) => {
      const over = { values: [undefined, 0, 1, 2, 3], ...subject };
      expect(await search(over, 4000)).toBeNull();
      expect(await search(over, 2000, 'effect')).toBeNull();
    });

    // the mapper writes the item of a row when the list is read, as its documentation says
    it('a row that was kept shows the change once its list is read', async () => {
      const held: Subject = {
        make: () => {
          const { on, acts } = listSource();
          const rows = rowsOf(on);
          const [row] = rows();
          return { acts, read: row, other: rows };
        },
      };
      expect(await search(held, 1000)).not.toBeNull();
      expect(await breakOf(held, [act(2, 1), extra])).not.toBeNull();
    });

    it('planted: instances that share a count of their reads are found', async () => {
      let reads = 0;
      const counted = beside(
        () => {
          reads = 0;
          return numberSource();
        },
        (s) => ({ read: () => [s(), ++reads] }),
      );
      expect(await search(counted, 1000)).not.toBeNull();
      expect(await search(counted, 500, 'effect')).not.toBeNull();
    });
  });

  // a tool that looks at the graph without calling anything changes nothing, for all fifteen; a tool
  // that first asks each node for its present value is a reader like any other
  describe('when the extra reads look at every node and link and call nothing', () => {
    it.each([...UNCHANGED, ...CHANGED])(
      '%s: nothing changes',
      async (_name, subject) => {
        expect(await search(subject, 2000, 'structure')).toBeNull();
      },
    );

    it.each([...UNCHANGED, ...CHANGED])(
      '%s: the look reaches its nodes, and its links after a read and a flush',
      async (name, subject) => {
        const looked: Looked = { nodes: 0, links: 0 };
        await observe(
          subject,
          [{ do: 'read', kept: true }, { do: 'flush' }, act(0, 1), extra],
          true,
          'structure',
          looked,
        );
        expect(looked.nodes).toBeGreaterThan(0);
        if (name !== 'mutable') expect(looked.links).toBeGreaterThan(0);
      },
    );
  });

  describe('when each node is asked to bring itself up to date before the look', () => {
    it.each(UNCHANGED)('%s: nothing changes', async (_name, subject) => {
      expect(await search(subject, 2000, 'refresh')).toBeNull();
    });

    const vivifies = (name: string) => name === 'a store with vivify';

    it.each(CHANGED.filter(([name]) => !vivifies(name)))(
      '%s: a later read changes',
      async (_name, subject) => {
        expect(await search(subject, 1500, 'refresh')).not.toBeNull();
      },
    );

    it('a store with vivify: nothing changes, since a level nobody asked for has no node yet', async () => {
      expect(await search(SUBJECTS.storeVivify, 2000, 'refresh')).toBeNull();
    });
  });

  // the value of a stale computed can be had without a pull: find by a look the inputs that hold
  // their present value, and run the computed's own function on them, outside the graph. Here that
  // is done one level deep, which is as far as calling the function reaches: one level further it
  // would call a stale input, and that call is a pull
  describe('when stale computeds are rebuilt by running their own function on fresh inputs', () => {
    const ALL: [string, Subject][] = [
      ...UNCHANGED,
      ['a chain of three computeds', SUBJECTS.chain],
      ...CHANGED,
    ];

    const tallyOf = async (subject: Subject): Promise<Tally> => {
      const into: Tally = {
        fresh: 0,
        freshWrong: 0,
        rebuilt: 0,
        rebuiltWrong: 0,
        rebuiltWrongPastEqual: 0,
        staleDeeper: 0,
        staleLinked: 0,
        shallowFresh: 0,
        shallowFreshWrong: 0,
      };
      await fc.assert(
        fc.asyncProperty(stepsArb, async (steps) => {
          await observe(subject, steps, true, 'rebuild', undefined, (nodes) =>
            tally(nodes, into),
          );
        }),
        { numRuns: 1500, seed: SEED },
      );
      return into;
    };

    it.each(ALL)('%s: nothing changes', async (_name, subject) => {
      expect(await search(subject, 1500, 'rebuild')).toBeNull();
    });

    it.each(ALL.filter(([name]) => name !== 'the rows of mapArray'))(
      '%s: a computed the look calls fresh holds what a pull returns, and a rebuilt value is the pulled one up to the equal of the node',
      async (_name, subject) => {
        const t = await tallyOf(subject);
        expect(t.freshWrong).toBe(0);
        expect(t.rebuiltWrongPastEqual).toBe(0);
      },
    );

    it('reach: every subject that holds a computed has fresh ones and rebuilt ones; three hold none', async () => {
      for (const [name, subject] of ALL) {
        const t = await tallyOf(subject);
        const none = [
          'a signal an effect copies into',
          'mutable',
          'keepPrevious',
        ].includes(name);
        expect(t.fresh > 0, name).toBe(!none);
        expect(t.rebuilt > 0, name).toBe(!none);
      }
    });

    // the mapper's computed sets the item and index signals of its rows when it recomputes, so a row
    // whose own links are all up to date still waits on a write the links do not show
    it('the rows of mapArray: a row the look calls fresh can be stale, since the mapper writes the signals of its rows when it recomputes', async () => {
      const t = await tallyOf(SUBJECTS.mapArray);
      expect(t.freshWrong).toBeGreaterThan(0);
      expect(t.rebuiltWrongPastEqual).toBe(0);
    });

    it('under a coarser equal the rebuilt value is the newer one and the memo keeps the older', async () => {
      const t = await tallyOf(SUBJECTS.equalByParity);
      expect(t.rebuiltWrong).toBeGreaterThan(0);
    });

    it('a look that stops at the links of the node itself calls a stale node fresh', async () => {
      const t = await tallyOf(SUBJECTS.chain);
      expect(t.shallowFreshWrong).toBeGreaterThan(0);
    });

    it('one level is not the whole graph: the chain and the fork hold stale computeds whose inputs are stale too', async () => {
      expect((await tallyOf(SUBJECTS.chain)).staleDeeper).toBeGreaterThan(0);
      expect((await tallyOf(SUBJECTS.forkStore)).staleDeeper).toBeGreaterThan(
        0,
      );
    });
  });
});
