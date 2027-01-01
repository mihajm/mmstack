import { signal, untracked, type WritableSignal } from '@angular/core';
import { createWatch } from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { derived } from '../derived';
import { compareHlc, createHlcClock, type Hlc } from './hlc';
import {
  defaultFold,
  OP_PROTO_VERSION,
  opSync,
  type FoldPolicyEntry,
  type OpEnvelope,
  type OpSyncCheckpoint,
  type SyncOp,
} from './op-sync';

// What code that is only asked may do to the real `opSync`: the clock (`observe`, `next`), the
// emission floor, a fold, the document's comparator, whoever watches the document or `behind`, the
// caller's rule for an added record (`emit.added`), and a getter on a record the store copies. Each
// is called for an answer. A call it makes that writes is refused by name, a flush it makes does
// nothing, a read answers, and a write it makes to the document is an own write, stamped before
// anything of the envelope or the checkpoint is written. A write a fold or a getter makes once the
// registers are being written ends the call with an error: the envelope or the checkpoint has not
// happened, and the write goes out as a write of its own. Told code (a subscriber, the gap
// callback, `onReject`) may call back.
//
// A set that raised may leave another object shown than the one from before. Nothing of it is sent,
// and it is set back as the call ends. A document that does not take that is set back by the next
// call that can: until then `settled` is `false`, and a scope and an emission raise.
//
// A scenario listed in `RED` is one the code does not meet yet: it runs under `it.fails`, so the
// file is green while the defect stands and turns red when the defect is fixed. Fixing one means
// removing its name from `RED`.
//
// A refusal raised while the replica stamps its own pending write is compared with a twin whose
// own stamping raised at the same place: what that write is owed is not decided here.
//
// The last block holds what an origin gets that goes on from an earlier life without `restore`.
// Nothing promises those yet.
//
// NON-COVERAGE: a checkpoint taken after the document's set raised, a tick entered again from
// inside a tick, asked code that writes and ticks every time it is asked, any call but `receive`
// made from `emit.added`, a getter run by a fold, what a write is owed whose diff a getter ended, a
// write made inside `commitScope`, a write under a frontier that the document refuses, a getter on
// a register of a checkpoint, `captureFrontier` called from asked code, arrays, deletes, nested paths, merge
// policies and every transport.

type Doc = { n: number; k: number; m: number };
type Mode = 'driver' | 'effect';
type Outer = 'receive' | 'hydrate';

const BOTH: readonly Mode[] = ['driver', 'effect'];
const OUTER: readonly Outer[] = ['receive', 'hydrate'];

type Place =
  | 'observe'
  | 'next'
  | 'floor'
  | 'own-fold'
  | 'fold'
  | 'equal'
  | 'document-watcher'
  | 'behind-watcher';

const PLACES: readonly (readonly [Place, string])[] = [
  ['observe', 'the clock as it observes'],
  ['next', 'the clock as it stamps'],
  ['floor', 'the emission floor'],
  ['fold', 'a fold'],
  ['equal', "the document's comparator"],
  ['document-watcher', 'a watcher of the document'],
  ['behind-watcher', 'a watcher of behind'],
];
const WATCHERS: ReadonlySet<Place> = new Set<Place>([
  'document-watcher',
  'behind-watcher',
]);
/** Asked only while the replica's own pending write is stamped or folded. */
const OWN_PHASE: ReadonlySet<Place> = new Set<Place>([
  'next',
  'floor',
  'own-fold',
]);

const stamp = (origin: string, p: number) => ({ origin, hlc: { p, l: 0 } });

const envelope = (
  origin: string,
  version: number,
  p: number,
  writes: readonly {
    readonly key: keyof Doc;
    readonly next: number;
    readonly cites?: SyncOp['cites'];
  }[],
): OpEnvelope => ({
  proto: OP_PROTO_VERSION,
  instance: 'g',
  origin,
  writer: `${origin}-writer`,
  version,
  hlc: { p, l: 0 },
  policyVersion: 0,
  ops: writes.map((w) => ({
    kind: 'set',
    path: [w.key],
    next: w.next,
    cites: w.cites ?? [],
    epoch: 0,
  })),
});

/** What `f` raised, as a message, or null. */
const attempt = (f: () => void): string | null => {
  try {
    f();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
};

/** A refusal names the method that was called and says who may not call it. */
const expectRefusal = (raised: string | null, method: string): void => {
  expect(raised ?? 'nothing was raised').toContain(method);
  expect(raised).toContain('only asked for an answer');
};

const EMPTY = (): Doc => ({ n: 0, k: 0, m: 0 });

type Built = {
  readonly source: WritableSignal<Doc>;
  /** Called with the document already set, inside the replica's own `set`. */
  onSet?: () => void;
};

function replica(
  mode: Mode,
  opt: {
    readonly origin?: string;
    /** The wall clock, 100 unless given. */
    readonly now?: number;
    readonly onReject?: () => void;
    /** Runs at every stamp the clock observes, with that stamp. */
    readonly onObserve?: (seen: Hlc) => void;
    /** Another document than a plain signal. */
    readonly document?: () => WritableSignal<Doc>;
    /** Runs each time the fold of `n` is asked, with the values it is handed. */
    readonly onFold?: (values: readonly unknown[]) => void;
  } = {},
) {
  let due: {
    place: Place;
    skip: number;
    times: number;
    act: () => void;
  } | null = null;
  const reach = (place: Place): void => {
    if (due?.place !== place) return;
    if (due.skip-- > 0) return;
    const act = due.act;
    if (--due.times <= 0) due = null;
    act();
  };
  const built: Built = {
    source:
      opt.document?.() ??
      signal<Doc>(EMPTY(), {
        equal: (a, b) => {
          reach('equal');
          return Object.is(a, b);
        },
      }),
  };
  const source = built.source;
  const plainSet = source.set.bind(source);
  source.set = (value) => {
    plainSet(value);
    built.onSet?.();
  };
  let now = opt.now ?? 100;
  const clock = createHlcClock(() => now);
  const foldAs =
    (place: Place): FoldPolicyEntry['fold'] =>
    (siblings, ctx) => {
      if (place === 'fold') opt.onFold?.(siblings.map((s) => s.value));
      reach(place);
      return defaultFold(siblings, ctx);
    };
  const make = () =>
    opSync(source, {
      writer: opt.origin ?? 'me',
      origin: opt.origin ?? 'me',
      instance: 'g',
      clock: {
        next: () => {
          reach('next');
          return clock.next();
        },
        observe: (remote) => {
          opt.onObserve?.(remote);
          reach('observe');
          clock.observe(remote);
        },
      },
      ...(mode === 'driver'
        ? { driver: () => ({ destroy: () => undefined }) }
        : {}),
      folds: [
        { path: 'n', fold: foldAs('fold') },
        { path: 'm', fold: foldAs('own-fold') },
      ],
      emissionFloor: () => {
        reach('floor');
        return 0;
      },
      onReject: () => opt.onReject?.(),
    });
  const sync = mode === 'driver' ? make() : TestBed.runInInjectionContext(make);
  if (mode === 'effect') TestBed.tick();
  const sent: OpEnvelope[] = [];
  sync.subscribe((env) => {
    sent.push(env);
  });

  const registers = () =>
    [...sync.liveUnder([])]
      .map((reg) => ({
        path: reg.path.join('.'),
        siblings: reg.siblings.map((s) => [s.origin, s.hlc, s.kind, s.value]),
      }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));

  /** What can be read without flushing. */
  const held = () => ({
    root: { ...untracked(source) },
    numbers: sync.watermark(),
    applied: sync.appliedFrontier(),
    registers: registers(),
    stamped: sync.lastStamp(),
    sent: [...sent],
  });

  return {
    source,
    sync,
    sent,
    registers,
    held,
    write: (part: Partial<Doc>): void =>
      source.update((d) => ({ ...d, ...part })),
    /**
     * `act` runs the next time the replica asks at `place`. A watcher is told once until it has
     * looked again, so it looks here; one of `behind` looks once more as the document is set, and
     * so is told by the baseline at the end of a step (`takeUp`: by the first move of the baseline).
     */
    arm: (
      place: Place,
      act: () => void,
      more: {
        readonly skip?: number;
        readonly times?: number;
        readonly takeUp?: boolean;
      } = {},
    ): void => {
      const { skip = 0, times = 1, takeUp = false } = more;
      const start = (): void => {
        due = { place, act, skip, times };
      };
      if (place === 'document-watcher')
        createWatch(
          () => void source(),
          () => reach(place),
          true,
        ).run();
      if (place === 'behind-watcher') {
        const watch = createWatch(
          () => void sync.behind(),
          () => reach(place),
          true,
        );
        watch.run();
        if (!takeUp) {
          built.onSet = () => {
            built.onSet = undefined;
            watch.run();
            start();
          };
          return;
        }
      }
      start();
    },
    disarm: (): void => {
      due = null;
      built.onSet = undefined;
    },
    /**
     * The wall clock moves on: a later write is stamped alike by a clock that has observed an
     * envelope once and by one that has observed it twice.
     */
    later: (): void => {
      now += 1000;
    },
    /** Path and value of every write sent, in the order they were told. */
    writes: () =>
      sent.flatMap((env) =>
        env.ops.map((op) => [
          op.path.join('.'),
          op.kind === 'set' ? op.next : undefined,
        ]),
      ),
    live: (...path: string[]) =>
      sync.liveAt(path).map((s) => stamp(s.origin, s.hlc.p)),
    /** Everything, once pending writes went out. */
    settled: () => {
      sync.flush();
      const snap = sync.snapshot();
      return {
        ...held(),
        shown: { ...snap.root },
        checkpoint: [...snap.registers].sort((a, b) =>
          a.path.join('.') < b.path.join('.') ? -1 : 1,
        ),
        behind: sync.behind(),
      };
    },
  };
}

type Replica = ReturnType<typeof replica>;

/** What a peer that took these envelopes would hand over. */
function checkpoint(...envs: readonly OpEnvelope[]): OpSyncCheckpoint<Doc> {
  return peerWith(...envs).sync.snapshot() as OpSyncCheckpoint<Doc>;
}

const peerWith = (...envs: readonly OpEnvelope[]): Replica => {
  const peer = replica('driver', { origin: 'peer' });
  for (const env of envs) peer.sync.receive(env);
  return peer;
};

const C1 = envelope('c', 1, 2, [{ key: 'k', next: 3 }]);
const R1 = envelope('r', 1, 10, [{ key: 'n', next: 5 }]);
const Q1 = envelope('q', 1, 15, [
  { key: 'k', next: 6, cites: [stamp('c', 2)] },
]);

/** The call under test: it brings R1, as an envelope or inside a checkpoint. */
const bring = (
  outer: Outer,
  r: Replica,
  tail?: readonly OpEnvelope[],
): void => {
  if (outer === 'receive') r.sync.receive(R1);
  else r.sync.hydrate(checkpoint(C1, R1), tail);
};
const noun = (outer: Outer): string =>
  outer === 'receive' ? 'the envelope' : 'the checkpoint';

type Grown = { n: number; extra?: { a: number } };
/**
 * A replica with a caller's rule for an added record. The rule is asked while the write is diffed,
 * before anything of the write is kept: a raise from it leaves the write pending.
 */
const grown = (rule: () => 'whole', mode: Mode = 'effect') => {
  const source = signal<Grown>({ n: 0 });
  const make = () =>
    opSync(source, {
      origin: 'me',
      writer: 'me',
      instance: 'g',
      emit: { added: rule },
      ...(mode === 'driver'
        ? { driver: () => ({ destroy: () => undefined }) }
        : {}),
    });
  const sync = mode === 'driver' ? make() : TestBed.runInInjectionContext(make);
  if (mode === 'effect') TestBed.tick();
  const sent: OpEnvelope[] = [];
  sync.subscribe((env) => {
    sent.push(env);
  });
  const paths = () =>
    sent.flatMap((env) => env.ops.map((op) => op.path.join('.'))).sort();
  return { source, sync, sent, paths };
};

type Method = {
  readonly calls: string;
  /** The method the refusal must name. */
  readonly named: string;
  readonly call: (r: Replica, state: OpSyncCheckpoint<Doc>) => void;
};
const METHODS: readonly Method[] = [
  {
    calls: 'receive with a new envelope',
    named: 'receive',
    call: (r) => r.sync.receive(Q1),
  },
  {
    calls: 'receive with an envelope already held',
    named: 'receive',
    call: (r) => r.sync.receive(C1),
  },
  {
    calls: 'hydrate',
    named: 'hydrate',
    call: (r, state) => r.sync.hydrate(state),
  },
  {
    calls: 'emitOps',
    named: 'emitOps',
    call: (r) => r.sync.emitOps([{ kind: 'set', path: ['k'], next: 4 }]),
  },
  {
    calls: 'override',
    named: 'override',
    call: (r) => r.sync.override(() => r.write({ k: 4 })),
  },
  {
    calls: 'commitScope',
    named: 'commitScope',
    call: (r) => r.sync.commitScope({ seq: 0 }, () => r.write({ k: 4 })),
  },
  {
    calls: 'restore',
    named: 'restore',
    call: (r) =>
      r.sync.restore([envelope('me', 7, 90, [{ key: 'k', next: 4 }])], 8),
  },
  { calls: 'seed', named: 'seed', call: (r) => r.sync.seed() },
  {
    calls: 'settle',
    named: 'settle',
    call: (r) => r.sync.settle({ c: { p: 50, l: 0 }, r: { p: 50, l: 0 } }),
  },
  { calls: 'adopt', named: 'adopt', call: (r) => r.sync.adopt('another') },
  { calls: 'destroy', named: 'destroy', call: (r) => r.sync.destroy() },
  {
    calls: 'snapshot',
    named: 'snapshot',
    call: (r) => void r.sync.snapshot(),
  },
];

const keptName = (m: Method, by: string, outer: Outer): string =>
  `a call to ${m.calls} made by ${by} during a ${outer} is refused by name, and the ${outer} ends as it does without it`;
const heardName = (m: Method, by: string, place: Place, outer: Outer): string =>
  `a call to ${m.calls} made by ${by} during a ${outer} and not caught is what the caller hears, and ${noun(outer)} ${
    WATCHERS.has(place) ? 'is held' : 'has not happened'
  }`;
const outsideName = (by: string): string =>
  `a call to snapshot made by ${by} outside a receive and a hydrate is refused by name`;
const flushName = (by: string, outer: Outer): string =>
  `a flush made by ${by} during a ${outer} does nothing, and own writes leave in the order they were stamped`;

const illFormedName = (by: string, outer: Outer): string =>
  `emitOps called with an ill-formed batch by ${by} during a ${outer} is refused as a call, before the batch is looked at`;
const getterName = (calls: string, outer: Outer): string =>
  `a call to ${calls} made by a getter on a record that a ${outer} copies is refused by name, and ${noun(outer)} has not happened until it is brought again`;
const getterFlushName = (outer: Outer): string =>
  `a flush made by a getter on a record that a ${outer} copies does nothing and raises nothing`;
const diffGetterName = (calls: string): string =>
  `a call to ${calls} made by a getter on a record that a flush compares is refused by name, and a later write goes out`;
const FOLD_WRITES: readonly (readonly [string, keyof Doc])[] = [
  ['the path the fold is asked for', 'n'],
  ['another path', 'm'],
];
/** How the error starts that a write made while an envelope or a checkpoint is taken ends the call with. */
const WROTE = 'code that is only asked wrote the document';
const wroteName = (where: string, outer: Outer): string =>
  `a write a fold makes to ${where} ends a ${outer} with an error, ${noun(outer)} has not happened, and the write is sent once as a write of its own`;
const againName = (where: string, outer: Outer): string =>
  `a ${outer} made again after a write a fold made to ${where} ended it is held, and a peer that gets the same shows the same document`;
const everyName = (outer: Outer): string =>
  `a fold that writes the document each time it is asked keeps ${noun(outer)} out with an error each time, each write is sent, and ${noun(outer)} is held once it stops`;
const sameValueName = (outer: Outer): string =>
  `a fold that sets the document to an equal value in a new object ends a ${outer} with an error, and nothing is sent`;
const getterWroteName = (outer: Outer): string =>
  `a write made by a getter on a record that a ${outer} copies ends the call with an error, ${noun(outer)} has not happened, and the write is sent once`;
const lateName = (outer: Outer, what: string): string =>
  `a getter on ${what} that raises once the document shows what a ${outer} brings leaves ${noun(outer)} held or not happened, and nothing is sent`;
const REPLAY_ORDER =
  'a hydrate handed its own writes out of order replays them in the order they were made';

const OUTSIDE: readonly (readonly [Place, string])[] = PLACES.filter(
  ([place]) => place !== 'observe',
);
const FLUSHERS: readonly (readonly [Place, string])[] = [
  ...PLACES,
  ['own-fold', 'the fold of the own write'],
];

const RED: ReadonlySet<string> = new Set<string>([
  'driver \u00b7 a write pending when a hydrate brings the earlier life in the checkpoint is numbered above it',
  'effect \u00b7 a write pending when a hydrate brings the earlier life in the checkpoint is numbered above it',
  'driver \u00b7 no two envelopes of the origin carry one version when the earlier life comes in the checkpoint',
  'effect \u00b7 no two envelopes of the origin carry one version when the earlier life comes in the checkpoint',
  'driver \u00b7 after a hydrate that raised, the next own write is numbered above the earlier life it brought in the checkpoint',
  'effect \u00b7 after a hydrate that raised, the next own write is numbered above the earlier life it brought in the checkpoint',
  "driver \u00b7 a write pending when a hydrate brings the earlier life in the caller's tail is numbered above it",
  "effect \u00b7 a write pending when a hydrate brings the earlier life in the caller's tail is numbered above it",
  "driver \u00b7 no two envelopes of the origin carry one version when the earlier life comes in the caller's tail",
  "effect \u00b7 no two envelopes of the origin carry one version when the earlier life comes in the caller's tail",
  "driver \u00b7 after a hydrate that raised, the next own write is numbered above the earlier life it brought in the caller's tail",
  "effect \u00b7 after a hydrate that raised, the next own write is numbered above the earlier life it brought in the caller's tail",
  'driver \u00b7 a write pending when a hydrate brings the earlier life in both is numbered above it',
  'effect \u00b7 a write pending when a hydrate brings the earlier life in both is numbered above it',
  'driver \u00b7 no two envelopes of the origin carry one version when the earlier life comes in both',
  'effect \u00b7 no two envelopes of the origin carry one version when the earlier life comes in both',
  'driver \u00b7 after a hydrate that raised, the next own write is numbered above the earlier life it brought in both',
  'effect \u00b7 after a hydrate that raised, the next own write is numbered above the earlier life it brought in both',
]);

function scenario(
  name: string,
  modes: readonly Mode[],
  body: (mode: Mode) => void,
): void {
  for (const mode of modes) {
    const full = `${mode} · ${name}`;
    (RED.has(full) ? it.fails : it)(full, () => body(mode));
  }
}

/**
 * Two replicas that hold C1, with an own write pending where the place is asked only for one.
 * Both are built before either is written to: building one ticks, and the tick sends for all.
 */
const prepared = (mode: Mode, place: Place): readonly [Replica, Replica] => {
  const pair = [replica(mode), replica(mode)] as const;
  for (const r of pair) {
    r.sync.receive(C1);
    r.sync.flush();
    if (OWN_PHASE.has(place)) r.write({ m: 1 });
  }
  return pair;
};

describe('a call that writes, made by code that is only asked: the real opSync', () => {
  for (const outer of OUTER)
    for (const [place, by] of PLACES)
      for (const m of METHODS) {
        scenario(keptName(m, by, outer), BOTH, (mode) => {
          const state = checkpoint(C1);
          const [run, twin] = prepared(mode, place);
          let reached = 0;
          let raised: string | null = null;
          run.arm(place, () => {
            reached++;
            raised = attempt(() => m.call(run, state));
          });
          twin.arm(place, () => undefined);
          bring(outer, run);
          bring(outer, twin);
          expect(reached).toBe(1);
          expectRefusal(raised, m.named);
          expect(run.held()).toEqual(twin.held());
          expect(run.sync.watermark()['r']).toBe(1);
          for (const r of [run, twin]) {
            r.sync.flush();
            r.later();
            r.write({ k: 50 });
          }
          expect(run.settled()).toEqual(twin.settled());
        });

        scenario(heardName(m, by, place, outer), BOTH, (mode) => {
          const state = checkpoint(C1);
          const [run, twin] = prepared(mode, place);
          run.arm(place, () => m.call(run, state));
          const raised = attempt(() => bring(outer, run));
          expectRefusal(raised, m.named);
          if (OWN_PHASE.has(place)) {
            twin.arm(place, () => {
              throw new Error('stamping raised');
            });
            expect(attempt(() => twin.sync.flush())).toBe('stamping raised');
          }
          const held = WATCHERS.has(place);
          if (held) bring(outer, twin);
          expect(run.sync.watermark()['r']).toBe(held ? 1 : undefined);
          expect(run.held()).toEqual(twin.held());
          run.sync.flush();
          twin.sync.flush();
          expect(run.held()).toEqual(twin.held());
          for (const r of [run, twin]) {
            bring(outer, r);
            r.later();
            r.write({ k: 50 });
          }
          expect(run.settled()).toEqual(twin.settled());
        });
      }

  for (const [place, by] of OUTSIDE)
    scenario(outsideName(by), BOTH, (mode) => {
      const inSet = place === 'equal' || place === 'document-watcher';
      const act = (r: Replica): void => {
        if (inSet) r.sync.emitOps([{ kind: 'set', path: ['m'], next: 4 }]);
        else r.sync.flush();
      };
      const run = replica(mode);
      const twin = replica(mode);
      for (const r of [run, twin]) {
        r.sync.receive(C1);
        r.sync.flush();
        if (!inSet) r.write(place === 'fold' ? { n: 1 } : { m: 1 });
      }
      let reached = 0;
      let raised: string | null = null;
      run.arm(
        place,
        () => {
          reached++;
          raised = attempt(() => void run.sync.snapshot());
        },
        { takeUp: true },
      );
      act(run);
      act(twin);
      expect(reached).toBe(1);
      expectRefusal(raised, 'snapshot');
      expect(run.settled()).toEqual(twin.settled());
    });

  for (const outer of OUTER)
    for (const [place, by] of PLACES)
      scenario(illFormedName(by, outer), BOTH, (mode) => {
        const [run, twin] = prepared(mode, place);
        let raised: string | null = null;
        run.arm(place, () => {
          raised = attempt(() =>
            run.sync.emitOps([{ kind: 'delete', path: [], prev: undefined }]),
          );
        });
        bring(outer, run);
        bring(outer, twin);
        expectRefusal(raised, 'emitOps');
        expect(raised).not.toContain('ill-formed');
        expect(run.settled()).toEqual(twin.settled());
      });

  scenario(
    'a call to receive made by the rule for an added record is refused by name, and the write goes out as it does without it',
    BOTH,
    (mode) => {
      let asked = 0;
      let raised: string | null = null;
      const r = grown(() => {
        if (asked++ === 0) raised = attempt(() => r.sync.receive(R1));
        return 'whole';
      }, mode);
      r.source.update((d) => ({ ...d, extra: { a: 1 } }));
      r.sync.flush();
      expectRefusal(raised, 'receive');
      expect(asked).toBe(1);
      expect(r.sync.watermark()).toEqual({ me: 1 });
      expect(r.sync.liveAt(['n'])).toEqual([]);
      expect(r.source()).toEqual({ n: 0, extra: { a: 1 } });
      expect(r.paths()).toEqual(['extra']);
      r.sync.receive(R1);
      expect(r.sync.watermark()).toEqual({ me: 1, r: 1 });
      expect(r.source()).toEqual({ n: 5, extra: { a: 1 } });
    },
  );

  for (const inside of ['override', 'commitScope'] as const)
    scenario(
      `a receive and a write made by the function given to ${inside} are not refused`,
      BOTH,
      (mode) => {
        const r = replica(mode);
        const body = (): void => {
          r.sync.receive(R1);
          r.write({ m: 2 });
        };
        if (inside === 'override') r.sync.override(body);
        else r.sync.commitScope(r.sync.captureFrontier(), body);
        r.sync.flush();
        expect(r.sync.watermark()).toEqual({ me: 1, r: 1 });
        expect(r.source()).toEqual({ n: 5, k: 0, m: 2 });
        expect(r.writes()).toEqual([['m', 2]]);
      },
    );

  scenario(
    'calls made by the callback that hears of a malformed envelope are not refused',
    BOTH,
    (mode) => {
      const r = replica(mode, {
        onReject: () => {
          r.sync.receive(R1);
          r.sync.emitOps([{ kind: 'set', path: ['m'], next: 4 }]);
        },
      });
      r.sync.receive({ ...Q1, version: Number.NaN });
      r.sync.flush();
      expect(r.sync.watermark()).toEqual({ me: 1, r: 1 });
      expect(r.source()).toEqual({ n: 5, k: 0, m: 4 });
      expect(r.writes()).toEqual([['m', 4]]);
    },
  );
});

describe('a flush and a read made by code that is only asked: the real opSync', () => {
  for (const outer of OUTER) {
    for (const [place, by] of FLUSHERS)
      scenario(flushName(by, outer), BOTH, (mode) => {
        const [run, twin] = prepared(mode, place);
        let raised: string | null = 'not reached';
        const numbers: (number | undefined)[] = [];
        const heard: number[] = [];
        const see = (r: Replica): void => {
          numbers.push(r.sync.watermark()['me']);
          heard.push(r.sent.length);
        };
        // a watcher may not read the document, so it has nothing to write
        const writes = (r: Replica): void => {
          if (!WATCHERS.has(place)) r.write({ k: 77 });
        };
        run.arm(place, () => {
          writes(run);
          see(run);
          raised = attempt(() => run.sync.flush());
          see(run);
        });
        twin.arm(place, () => writes(twin));
        // a write a fold makes ends the call, after the flush it made did nothing
        for (const r of [run, twin]) {
          const ended = attempt(() => bring(outer, r));
          if (place === 'fold') expect(ended).toContain(WROTE);
          else expect(ended).toBe(null);
        }
        expect(raised).toBe(null);
        expect(numbers[1]).toBe(numbers[0]);
        expect(heard[1]).toBe(heard[0]);
        run.sync.flush();
        expect(run.sent.map((env) => env.version)).toEqual(
          run.sent.map((_, i) => i + 1),
        );
        expect(run.settled()).toEqual(twin.settled());
      });

    for (const [place, by] of PLACES)
      scenario(
        `the numbers can be read by ${by} during a ${outer}${WATCHERS.has(place) ? '' : ', and so can behind'}`,
        BOTH,
        (mode) => {
          const [run, twin] = prepared(mode, place);
          let raised: string | null = 'not reached';
          let c: number | undefined;
          run.arm(place, () => {
            raised = attempt(() => {
              c = run.sync.watermark()['c'];
              if (!WATCHERS.has(place)) run.sync.behind();
            });
          });
          bring(outer, run);
          bring(outer, twin);
          expect(raised).toBe(null);
          expect(c).toBe(1);
          expect(run.settled()).toEqual(twin.settled());
        },
      );
  }

  scenario(
    'a flush made by the fold of the own write does not put a write made as it was stamped out before it',
    BOTH,
    (mode) => {
      const r = replica(mode);
      r.write({ m: 1 });
      r.arm('floor', () => {
        r.write({ k: 2 });
        r.arm('own-fold', () => r.sync.flush());
      });
      r.sync.flush();
      r.sync.flush();
      expect(r.writes()).toEqual([
        ['m', 1],
        ['k', 2],
      ]);
      expect(r.sent.map((env) => env.version)).toEqual([1, 2]);
    },
  );

  scenario(
    'a write made by the emission floor inside a flush is left pending, and the next flush sends it',
    BOTH,
    (mode) => {
      const r = replica(mode);
      r.write({ m: 1 });
      r.arm('floor', () => r.write({ k: 2 }));
      r.sync.flush();
      expect(r.writes()).toEqual([['m', 1]]);
      expect(r.sync.watermark()).toEqual({ me: 1 });
      expect(r.sync.behind()).toBe(true);
      r.sync.flush();
      expect(r.writes()).toEqual([
        ['m', 1],
        ['k', 2],
      ]);
      expect(r.sync.behind()).toBe(false);
    },
  );
});

describe('a getter on a record the store copies: the real opSync', () => {
  const Q2 = envelope('q', 1, 15, [{ key: 'k', next: 6 }]);

  const watched = (doc: Doc, look: () => void): Doc =>
    Object.defineProperty({ ...doc }, 'seen', {
      enumerable: true,
      get: () => {
        look();
        return 1;
      },
    });
  /** The getter is on the document for a receive, and on the checkpoint's root for a hydrate. */
  const withGetter = (mode: Mode, outer: Outer) => {
    let due: (() => void) | null = null;
    const look = (): void => {
      const act = due;
      due = null;
      act?.();
    };
    const r = replica(
      mode,
      outer === 'receive'
        ? { document: () => signal(watched(EMPTY(), look)) }
        : {},
    );
    return {
      r,
      /** `act` runs the next time anybody reads the getter. */
      onRead: (act: () => void): void => {
        due = act;
      },
      bring: (): void => {
        if (outer === 'receive') return r.sync.receive(R1);
        const state = checkpoint(C1, R1);
        r.sync.hydrate({ ...state, root: watched(state.root, look) });
      },
    };
  };

  const CALLS: readonly (readonly [string, (r: Replica) => void])[] = [
    ['snapshot', (r) => void r.sync.snapshot()],
    ['receive', (r) => r.sync.receive(Q2)],
  ];
  for (const [named, call] of CALLS)
    scenario(diffGetterName(named), BOTH, (mode) => {
      const { r, onRead } = withGetter(mode, 'receive');
      // the write is a copy without the getter: only the record it is compared with has one
      r.write({ m: 1 });
      let reached = 0;
      onRead(() => {
        reached++;
        call(r);
      });
      const raised = attempt(() => r.sync.flush());
      expect(reached).toBe(1);
      expectRefusal(raised, named);
      r.write({ k: 2 });
      r.sync.flush();
      expect(r.writes()).toContainEqual(['k', 2]);
      expect(r.sync.behind()).toBe(false);
    });

  for (const outer of OUTER) {
    for (const [named, call] of CALLS)
      scenario(getterName(named, outer), BOTH, (mode) => {
        const run = withGetter(mode, outer);
        const twin = withGetter(mode, outer);
        let reached = 0;
        run.onRead(() => {
          reached++;
          call(run.r);
        });
        const raised = attempt(run.bring);
        expect(reached).toBe(1);
        expectRefusal(raised, named);
        expect(run.r.sync.watermark()).toEqual({});
        expect(run.r.registers()).toEqual([]);
        expect(run.r.held()).toEqual(twin.r.held());
        for (const { r, bring: again } of [run, twin]) {
          again();
          r.sync.receive(Q2);
          expect(r.sync.watermark()).toMatchObject({ q: 1, r: 1 });
          expect(r.source()).toMatchObject({ n: 5, k: 6, m: 0 });
          expect(r.sync.behind()).toBe(false);
        }
        expect(run.r.settled()).toEqual(twin.r.settled());
        expect(run.r.sent).toEqual([]);
      });

    scenario(getterFlushName(outer), BOTH, (mode) => {
      const run = withGetter(mode, outer);
      const twin = withGetter(mode, outer);
      const see = () => [
        run.r.sync.watermark(),
        run.r.sent.length,
        run.r.sync.behind(),
      ];
      let raised: string | null = 'not reached';
      let before: unknown;
      let after: unknown;
      // the getter's own write is what a flush would find to send, and it ends both calls
      run.onRead(() => {
        run.r.write({ m: 9 });
        before = see();
        raised = attempt(() => run.r.sync.flush());
        after = see();
      });
      twin.onRead(() => twin.r.write({ m: 9 }));
      expect(attempt(run.bring)).toContain(WROTE);
      expect(attempt(twin.bring)).toContain(WROTE);
      expect(raised).toBe(null);
      expect(after).toEqual(before);
      expect(run.r.held()).toEqual(twin.r.held());
      expect(run.r.settled()).toEqual(twin.r.settled());
    });

    scenario(getterWroteName(outer), BOTH, (mode) => {
      const { r, onRead, bring: again } = withGetter(mode, outer);
      // a write before it moves the getter off the document of a receive: the envelope's copy
      // is then the first to read it
      let reached = 0;
      onRead(() => {
        reached++;
        r.write({ m: 9 });
      });
      const raised = attempt(again);
      expect(reached).toBe(1);
      expect(raised).toContain(WROTE);
      expect(r.sync.watermark()).toEqual({});
      expect(r.registers()).toEqual([]);
      expect(r.source()).toMatchObject({ n: 0, k: 0, m: 9 });
      expect(r.sent).toEqual([]);
      r.sync.flush();
      r.sync.flush();
      expect(r.writes()).toEqual([['m', 9]]);
      expect(r.sent[0].ops[0].cites).toEqual([]);
      expect(attempt(again)).toBe(null);
      expect(r.sync.watermark()).toMatchObject({ me: 1, r: 1 });
      expect(r.source()).toMatchObject({ n: 5, m: 9 });
      expect(r.sync.behind()).toBe(false);
    });
  }

  const lateBody = (
    outer: Outer,
    what: string,
    brings: (
      r: Replica,
      late: <V>(value: V) => V,
    ) => { readonly call: () => void; readonly plain: () => void },
  ): void =>
    scenario(lateName(outer, what), BOTH, (mode) => {
      const r = replica(mode);
      const twin = replica(mode);
      const shown = outer === 'receive' ? { n: 5 } : { n: 5, k: 3 };
      const late = <V>(value: V): V => {
        const doc = untracked(r.source);
        if (doc.n === 5) throw new Error('late getter');
        return value;
      };
      const { call, plain } = brings(r, late);
      const before = r.held();
      const raised = attempt(call);
      if (raised === null) {
        expect(r.sync.watermark()).toMatchObject({ r: 1 });
        expect(r.source()).toMatchObject(shown);
      } else {
        expect(raised).toBe('late getter');
        expect(r.held()).toEqual(before);
      }
      expect(r.sync.behind()).toBe(false);
      r.sync.flush();
      expect(r.sent).toEqual(before.sent);
      plain();
      brings(twin, (value) => value).plain();
      expect(r.sync.watermark()).toMatchObject({ r: 1 });
      expect(r.source()).toMatchObject(shown);
      expect(r.settled()).toMatchObject({
        shown: twin.settled().shown,
        numbers: twin.settled().numbers,
        checkpoint: twin.settled().checkpoint,
        behind: false,
      });
    });
  for (const field of ['version', 'origin'] as const)
    lateBody('receive', `the ${field} of the envelope`, (r, late) => ({
      call: () =>
        r.sync.receive(
          Object.defineProperty({ ...R1 }, field, {
            enumerable: true,
            get: () => late(R1[field]),
          }),
        ),
      plain: () => r.sync.receive(R1),
    }));
  lateBody('hydrate', 'a number of the checkpoint', (r, late) => {
    const state = checkpoint(C1, R1);
    const wm = Object.defineProperties(
      {},
      Object.fromEntries(
        Object.entries(state.wm ?? {}).map(([origin, version]) => [
          origin,
          { enumerable: true, get: () => late(version) },
        ]),
      ),
    );
    return {
      call: () => r.sync.hydrate({ ...state, wm }),
      plain: () => r.sync.hydrate(state),
    };
  });
  lateBody(
    'hydrate',
    "the version of an envelope in the caller's tail",
    (r, late) => {
      const state = checkpoint(C1, R1);
      const mine = envelope('me', 1, 50, [{ key: 'm', next: 4 }]);
      return {
        call: () =>
          r.sync.hydrate(state, [
            Object.defineProperty({ ...mine }, 'version', {
              enumerable: true,
              get: () => late(mine.version),
            }),
          ]),
        plain: () => r.sync.hydrate(state, [mine]),
      };
    },
  );
});

describe('what a checkpoint shows: the real opSync', () => {
  const joined = (snap: OpSyncCheckpoint<Doc>): Replica => {
    const peer = replica('driver', { origin: 'peer' });
    peer.sync.hydrate(snap);
    return peer;
  };
  /** A subscriber writes `k` as it is told of the write that the checkpoint's own flush sends. */
  const taken = (mode: Mode) => {
    const r = replica(mode);
    let first = true;
    r.sync.subscribe(() => {
      if (!first) return;
      first = false;
      r.write({ k: 2 });
    });
    r.write({ m: 1 });
    const snap = r.sync.snapshot() as OpSyncCheckpoint<Doc>;
    expect(first).toBe(false);
    return { r, snap };
  };

  scenario(
    'a write a subscriber makes while a checkpoint is taken is not in it, stays pending, and reaches a peer that loads it',
    BOTH,
    (mode) => {
      const { r, snap } = taken(mode);
      expect(snap.root).toEqual({ n: 0, k: 0, m: 1 });
      expect(snap.registers.map((reg) => reg.path)).toEqual([['m']]);
      expect(r.source().k).toBe(2);
      expect(r.sync.behind()).toBe(true);
      expect(r.writes()).toEqual([['m', 1]]);
      const peer = joined(snap);
      expect(peer.source()).toEqual({ n: 0, k: 0, m: 1 });
      r.sync.flush();
      for (const env of r.sent) peer.sync.receive(env);
      expect(peer.source()).toEqual(r.source());
      expect(peer.registers()).toEqual(r.registers());
    },
  );

  scenario(
    'a write a subscriber makes while a checkpoint is taken, written back before the next flush, is shown by no peer that loads it',
    BOTH,
    (mode) => {
      const { r, snap } = taken(mode);
      r.write({ k: 0 });
      r.sync.flush();
      const peer = joined(snap);
      for (const env of r.sent) peer.sync.receive(env);
      expect(r.source()).toEqual({ n: 0, k: 0, m: 1 });
      expect(peer.source()).toEqual(r.source());
    },
  );

  scenario(
    'a write made before a checkpoint is taken is in its root and in its registers',
    BOTH,
    (mode) => {
      const r = replica(mode);
      r.write({ m: 1 });
      const snap = r.sync.snapshot() as OpSyncCheckpoint<Doc>;
      expect(snap.root).toEqual({ n: 0, k: 0, m: 1 });
      expect(snap.registers.map((reg) => reg.path)).toEqual([['m']]);
      expect(snap.registers[0].siblings.map((s) => s.value)).toEqual([1]);
      expect(snap.wm).toEqual({ me: 1 });
    },
  );
});

const LIMIT = 'code that is only asked keeps writing the document';

describe('a write that code which is only asked makes to the document: the real opSync', () => {
  /** The emission floor writes a new value to `k` each time it is asked, `count` times. */
  const keepsWriting = (r: Replica, count: number): void => {
    let next = 0;
    r.arm('floor', () => r.write({ k: ++next }), { times: count });
  };

  for (const outer of OUTER) {
    scenario(
      `a write the clock makes as a ${outer} observes is stamped before ${noun(outer)} is written and cites nothing of it`,
      BOTH,
      (mode) => {
        const r = replica(mode);
        r.arm('observe', () => r.write({ n: 8 }));
        bring(outer, r);
        expect(r.sync.watermark()).toMatchObject({ me: 1, r: 1 });
        r.sync.flush();
        expect(r.writes()).toEqual([['n', 8]]);
        expect(r.sent[0].ops[0].cites).toEqual([]);
        // two live writes, and the later stamp is shown
        expect(r.live('n')).toHaveLength(2);
        expect(r.source().n).toBe(8);
      },
    );

    scenario(
      `four writes, each made as the one before it is stamped, are all stamped before the clock observes what a ${outer} brings`,
      BOTH,
      (mode) => {
        const stamped: (number | undefined)[] = [];
        const r = replica(mode, {
          onObserve: () => {
            stamped.push(r.sync.watermark()['me']);
          },
        });
        const chain: Partial<Doc>[] = [{ k: 1 }, { k: 2 }, { n: 8 }];
        r.write({ m: 1 });
        const next = (): void => {
          const part = chain.shift();
          if (part) r.write(part);
        };
        r.arm('floor', next, { times: 3 });
        bring(outer, r);
        expect(stamped[0]).toBe(4);
        expect(r.sync.watermark()).toMatchObject({ me: 4, r: 1 });
        r.sync.flush();
        expect(r.writes()).toEqual([
          ['m', 1],
          ['k', 1],
          ['k', 2],
          ['n', 8],
        ]);
        expect(
          r.sent.flatMap((env) =>
            env.ops.flatMap((op) => op.cites.map((c) => c.origin)),
          ),
        ).toEqual(['me']);
        expect(r.source()).toMatchObject({ n: 8, k: 2, m: 1 });
      },
    );

    scenario(
      `a write made as the one the clock made is stamped is stamped too before a ${outer} writes anything, and cites nothing of ${noun(outer)}`,
      BOTH,
      (mode) => {
        const r = replica(mode);
        r.arm('observe', () => {
          r.write({ m: 1 });
          r.arm('floor', () => r.write({ n: 8 }));
        });
        bring(outer, r);
        expect(r.sync.watermark()).toMatchObject({ me: 2, r: 1 });
        r.sync.flush();
        expect(r.writes()).toEqual([
          ['m', 1],
          ['n', 8],
        ]);
        expect(r.sent.flatMap((env) => env.ops[0].cites)).toEqual([]);
        expect(r.live('n')).toHaveLength(2);
        expect(r.source()).toMatchObject({ n: 8, m: 1 });
      },
    );

    scenario(
      `ninety-nine writes made one after another as own writes are stamped are all stamped by a ${outer}, and ${noun(outer)} is held`,
      BOTH,
      (mode) => {
        const r = replica(mode);
        r.write({ m: 1 });
        keepsWriting(r, 99);
        bring(outer, r);
        expect(r.sync.watermark()).toMatchObject({ me: 100, r: 1 });
        expect(r.live('n')).toEqual([stamp('r', 10)]);
        expect(r.source()).toEqual({ n: 5, k: 99, m: 1 });
        r.sync.flush();
        expect(r.sent.map((env) => env.version)).toEqual(
          Array.from({ length: 100 }, (_, i) => i + 1),
        );
      },
    );

    scenario(
      `a hundred writes made one after another as own writes are stamped end a ${outer} with an error, ${noun(outer)} has not happened, and the call works once they stop`,
      BOTH,
      (mode) => {
        const r = replica(mode);
        r.write({ m: 1 });
        keepsWriting(r, 100);
        const raised = attempt(() => bring(outer, r));
        expect(raised ?? 'nothing was raised').toContain(LIMIT);
        expect(r.sync.watermark()).toEqual({ me: 100 });
        expect(r.live('n')).toEqual([]);
        expect(r.source()).toEqual({ n: 0, k: 100, m: 1 });
        expect(r.sent).toHaveLength(0);
        expect(r.sync.behind()).toBe(true);
        r.sync.flush();
        expect(r.sent.map((env) => env.version)).toEqual(
          Array.from({ length: 101 }, (_, i) => i + 1),
        );
        expect(r.writes()).toEqual([
          ['m', 1],
          ...Array.from({ length: 100 }, (_, i) => ['k', i + 1]),
        ]);
        // the replica's own list of recent writes is shorter than what it sent
        bring(outer, r, [...r.sent]);
        r.sync.flush();
        expect(r.sync.watermark()).toMatchObject({ me: 101, r: 1 });
        expect(r.source()).toEqual({ n: 5, k: 100, m: 1 });
        expect(r.sent).toHaveLength(101);
      },
    );

    /** The clock writes `m` at the first stamp it observes, and `count` writes follow that one. */
    const clockStarts = (r: Replica, count: number): void =>
      r.arm('observe', () => {
        r.write({ m: 1 });
        keepsWriting(r, count);
      });

    scenario(
      `ninety-nine writes that follow one the clock made as a ${outer} observes are all stamped, and ${noun(outer)} is held`,
      BOTH,
      (mode) => {
        const r = replica(mode);
        clockStarts(r, 99);
        expect(attempt(() => bring(outer, r))).toBe(null);
        expect(r.sync.watermark()).toMatchObject({ me: 100, r: 1 });
        expect(r.live('n')).toEqual([stamp('r', 10)]);
        expect(r.source()).toEqual({ n: 5, k: 99, m: 1 });
        r.sync.flush();
        expect(r.sent.map((env) => env.version)).toEqual(
          Array.from({ length: 100 }, (_, i) => i + 1),
        );
      },
    );

    scenario(
      `a hundred writes that follow one the clock made as a ${outer} observes end it with an error, ${noun(outer)} has not happened, and the call works once they stop`,
      BOTH,
      (mode) => {
        const r = replica(mode);
        clockStarts(r, 100);
        const raised = attempt(() => bring(outer, r));
        expect(raised ?? 'nothing was raised').toContain(LIMIT);
        expect(r.sync.watermark()).toEqual({ me: 100 });
        expect(r.live('n')).toEqual([]);
        expect(r.source()).toEqual({ n: 0, k: 100, m: 1 });
        expect(r.sync.behind()).toBe(true);
        r.sync.flush();
        expect(r.sent.map((env) => env.version)).toEqual(
          Array.from({ length: 101 }, (_, i) => i + 1),
        );
        // the replica's own list of recent writes is shorter than what it sent
        bring(outer, r, [...r.sent]);
        r.sync.flush();
        expect(r.sync.watermark()).toMatchObject({ me: 101, r: 1 });
        expect(r.source()).toEqual({ n: 5, k: 100, m: 1 });
        expect(r.sent).toHaveLength(101);
      },
    );

    scenario(
      `writes stamped before the clock observes what a ${outer} brings do not count against those stamped after it`,
      BOTH,
      (mode) => {
        let first = true;
        const r = replica(mode, {
          onObserve: () => {
            if (!first) return;
            first = false;
            r.write({ m: 2 });
            keepsWriting(r, 99);
          },
        });
        r.write({ m: 1 });
        keepsWriting(r, 99);
        expect(attempt(() => bring(outer, r))).toBe(null);
        expect(r.sync.watermark()).toMatchObject({ me: 200, r: 1 });
        expect(r.source()).toEqual({ n: 5, k: 99, m: 2 });
      },
    );

    scenario(
      `a write the document's comparator makes during a ${outer} is written over on every path, and nothing is sent`,
      BOTH,
      (mode) => {
        const r = replica(mode);
        r.arm('equal', () => r.source.set({ n: 8, k: 9, m: 9 }));
        const twin = replica(mode);
        bring(outer, r);
        bring(outer, twin);
        expect(r.source()).toEqual(twin.source());
        expect(r.sync.behind()).toBe(false);
        expect(r.settled()).toEqual(twin.settled());
        expect(r.sent).toEqual([]);
      },
    );
  }

  for (const [whose, given] of [
    ["the caller's tail", true],
    ['the own writes it remembers, when it is given no tail', false],
  ] as const)
    scenario(
      `the clock observes, once, a stamp as high as every envelope a hydrate replays from ${whose}`,
      BOTH,
      (mode) => {
        const seen: Hlc[] = [];
        const r = replica(mode, { onObserve: (hlc) => seen.push(hlc) });
        for (const m of [4, 5]) {
          r.write({ m });
          r.sync.flush();
          r.later();
        }
        expect(seen).toEqual([]);
        bring('hydrate', r, given ? [...r.sent] : undefined);
        expect(r.sent).toHaveLength(2);
        expect(seen).toHaveLength(1);
        for (const env of r.sent)
          expect(compareHlc(seen[0], env.hlc)).toBeGreaterThanOrEqual(0);
      },
    );

  scenario(
    "a write the clock makes as a hydrate observes the stamp of the caller's tail is stamped before the checkpoint is written and cites nothing of it",
    BOTH,
    (mode) => {
      let tail: Hlc | undefined;
      let reached = 0;
      const r = replica(mode, {
        onObserve: (seen) => {
          if (seen.p !== tail?.p || seen.l !== tail.l) return;
          if (reached++ === 0) r.write({ n: 8 });
        },
      });
      r.write({ m: 4 });
      r.sync.flush();
      tail = r.sent[0].hlc;
      bring('hydrate', r, [...r.sent]);
      expect(reached).toBeGreaterThan(0);
      expect(r.sync.watermark()['me']).toBe(2);
      r.sync.flush();
      expect(r.writes()).toEqual([
        ['m', 4],
        ['n', 8],
      ]);
      expect(r.sent[1].ops[0].cites).toEqual([]);
      expect(r.live('n')).toHaveLength(2);
      expect(r.source()).toEqual({ n: 8, k: 3, m: 4 });
    },
  );

  scenario(
    'a write the fold of the own write makes during emitOps ends the call with an error, the emission has not happened, and the write is sent once',
    BOTH,
    (mode) => {
      const r = replica(mode);
      r.arm('own-fold', () => r.write({ k: 9 }));
      expect(
        attempt(() => r.sync.emitOps([{ kind: 'set', path: ['m'], next: 4 }])),
      ).toContain(WROTE);
      expect(r.sync.watermark()).toEqual({});
      expect(r.registers()).toEqual([]);
      expect(r.source()).toEqual({ n: 0, k: 9, m: 0 });
      expect(r.sent).toEqual([]);
      r.sync.flush();
      r.sync.flush();
      expect(r.writes()).toEqual([['k', 9]]);
      expect(r.sync.watermark()).toEqual({ me: 1 });
      expect(r.sync.behind()).toBe(false);
    },
  );

  scenario(
    "when the document's comparator raises as emitOps sets the document, the emission has not happened, its version is used by the next one, and the last stamp is as before",
    BOTH,
    (mode) => {
      const r = replica(mode);
      r.arm('equal', () => {
        throw new Error('comparator raised');
      });
      expect(
        attempt(() => r.sync.emitOps([{ kind: 'set', path: ['k'], next: 4 }])),
      ).toBe('comparator raised');
      expect(r.sync.watermark()).toEqual({});
      expect(r.registers()).toEqual([]);
      expect(r.source()).toEqual(EMPTY());
      expect(r.sync.lastStamp()).toBeUndefined();
      expect(r.sync.behind()).toBe(false);
      r.sync.emitOps([{ kind: 'set', path: ['k'], next: 5 }]);
      r.sync.flush();
      expect(r.sent.map((env) => env.version)).toEqual([1]);
      expect(r.writes()).toEqual([['k', 5]]);
      expect(r.source()).toEqual({ n: 0, k: 5, m: 0 });
    },
  );

  scenario(
    'when a watcher of the document raises after it took a write of emitOps, the write is held, the caller hears the raise, and the write is told later',
    BOTH,
    (mode) => {
      const r = replica(mode);
      r.arm('document-watcher', () => {
        throw new Error('watcher raised');
      });
      expect(
        attempt(() => r.sync.emitOps([{ kind: 'set', path: ['k'], next: 4 }])),
      ).toBe('watcher raised');
      expect(r.source()).toEqual({ n: 0, k: 4, m: 0 });
      expect(r.sync.watermark()).toEqual({ me: 1 });
      expect(r.live('k')).toHaveLength(1);
      expect(r.sent).toEqual([]);
      expect(r.sync.behind()).toBe(true);
      if (mode === 'effect') TestBed.tick();
      else r.sync.flush();
      expect(r.writes()).toEqual([['k', 4]]);
      expect(r.sync.behind()).toBe(false);
    },
  );

  for (const outer of OUTER) {
    const brought = outer === 'receive' ? [R1] : [C1, R1];
    for (const [where, key] of FOLD_WRITES) {
      /** The call a fold's write ended, and the write sent. */
      const ended = (mode: Mode): Replica => {
        const r = replica(mode);
        r.arm('fold', () => r.write({ [key]: 77 }));
        expect(attempt(() => bring(outer, r))).toContain(WROTE);
        expect(r.sync.watermark()).toEqual({});
        expect(r.registers()).toEqual([]);
        expect(r.source()).toEqual({ ...EMPTY(), [key]: 77 });
        expect(r.sent).toEqual([]);
        r.sync.flush();
        r.sync.flush();
        return r;
      };
      scenario(wroteName(where, outer), BOTH, (mode) => {
        const r = ended(mode);
        expect(r.writes()).toEqual([[key, 77]]);
        expect(r.sent[0].ops[0].cites).toEqual([]);
        expect(r.sync.watermark()).toEqual({ me: 1 });
        expect(r.live(key)).toEqual([stamp('me', r.sent[0].hlc.p)]);
        expect(r.sync.behind()).toBe(false);
      });
      scenario(againName(where, outer), BOTH, (mode) => {
        const r = ended(mode);
        expect(attempt(() => bring(outer, r))).toBe(null);
        expect(r.sync.watermark()).toMatchObject({ me: 1, r: 1 });
        expect(r.live('n')).toContainEqual(stamp('r', 10));
        expect(r.sent).toHaveLength(1);
        expect(r.sync.behind()).toBe(false);
        expect(peerWith(...brought, ...r.sent).source()).toEqual(r.source());
      });
    }

    scenario(everyName(outer), BOTH, (mode) => {
      const r = replica(mode);
      let m = 0;
      r.arm('fold', () => r.write({ m: ++m }), { times: 3 });
      for (let i = 0; i < 3; i++) {
        expect(attempt(() => bring(outer, r))).toContain(WROTE);
        expect(r.sync.watermark()['r']).toBe(undefined);
        expect(r.live('n')).toEqual([]);
      }
      expect(attempt(() => bring(outer, r))).toBe(null);
      r.sync.flush();
      expect(r.writes()).toEqual([
        ['m', 1],
        ['m', 2],
        ['m', 3],
      ]);
      expect(r.sync.watermark()).toMatchObject({ me: 3, r: 1 });
      expect(r.source()).toMatchObject({ n: 5, m: 3 });
      expect(r.sync.behind()).toBe(false);
      expect(peerWith(...brought, ...r.sent).source()).toEqual(r.source());
    });

    scenario(sameValueName(outer), BOTH, (mode) => {
      const r = replica(mode);
      r.arm('fold', () => r.source.set({ ...untracked(r.source) }));
      expect(attempt(() => bring(outer, r))).toContain(WROTE);
      expect(r.sync.watermark()).toEqual({});
      expect(r.registers()).toEqual([]);
      expect(r.source()).toEqual(EMPTY());
      r.sync.flush();
      expect(r.sent).toEqual([]);
      expect(r.sync.behind()).toBe(false);
      expect(attempt(() => bring(outer, r))).toBe(null);
      expect(r.sync.watermark()).toMatchObject({ r: 1 });
      expect(r.source()).toMatchObject({ n: 5 });
    });
  }
});

describe('own writes a call leaves for the next tick: the real opSync', () => {
  const EFFECT: readonly Mode[] = ['effect'];

  scenario(
    'without a driver, a tick a subscriber makes while it is told ends, and the write is told once',
    EFFECT,
    (mode) => {
      // a tick that went round without end would read the document without end
      let reads = 0;
      const plain = signal<Doc>(EMPTY());
      const counted = Object.assign(() => {
        if (++reads > 10_000) throw new Error('the tick does not end');
        return plain();
      }, plain) as WritableSignal<Doc>;
      const r = replica(mode, { document: () => counted });
      let ticked = false;
      r.sync.subscribe(() => {
        if (ticked) return;
        ticked = true;
        TestBed.tick();
      });
      r.write({ m: 1 });
      r.sync.flush();
      TestBed.tick();
      expect(ticked).toBe(true);
      expect(r.writes()).toEqual([['m', 1]]);
      expect(r.sync.behind()).toBe(false);
    },
  );
  const heardBy = (r: Replica) =>
    r.sent.map((env) => [env.version, env.ops.map((op) => op.path.join('.'))]);

  for (const outer of OUTER) {
    scenario(
      `without a driver, one tick after a ${outer} that raised tells the own write it had taken up, once`,
      EFFECT,
      (mode) => {
        const r = replica(mode);
        r.write({ m: 1 });
        r.arm('fold', () => {
          throw new Error('fold raised');
        });
        expect(attempt(() => bring(outer, r))).toBe('fold raised');
        expect(r.sent).toEqual([]);
        TestBed.tick();
        expect(heardBy(r)).toEqual([[1, ['m']]]);
        TestBed.tick();
        expect(r.sent).toHaveLength(1);
        expect(r.sync.behind()).toBe(false);
      },
    );

    scenario(
      `without a driver, one tick after a ${outer} that raised sends the write a fold had made and ticked for inside it, once`,
      EFFECT,
      (mode) => {
        const r = replica(mode);
        r.arm('fold', () => {
          r.write({ m: 9 });
          // the replica's effect runs here, where it may tell nobody
          TestBed.tick();
          throw new Error('fold raised');
        });
        expect(attempt(() => bring(outer, r))).toBe('fold raised');
        expect(r.sent).toEqual([]);
        TestBed.tick();
        expect(r.writes()).toEqual([['m', 9]]);
        TestBed.tick();
        expect(r.sent).toHaveLength(1);
        expect(r.sync.behind()).toBe(false);
      },
    );
  }

  const CALLS: readonly (readonly [string, (r: Replica) => void])[] = [
    ['a flush', (r) => r.sync.flush()],
    ['a snapshot', (r) => void r.sync.snapshot()],
    ['a tick', () => TestBed.tick()],
  ];
  for (const [what, call] of CALLS) {
    scenario(
      `without a driver, one tick after ${what} whose subscriber wrote and raised sends that write, once`,
      EFFECT,
      (mode) => {
        const r = replica(mode);
        let raises = true;
        r.sync.subscribe(() => {
          if (!raises) return;
          raises = false;
          r.write({ k: 2 });
          throw new Error('subscriber raised');
        });
        r.write({ m: 1 });
        expect(attempt(() => call(r))).toBe('subscriber raised');
        expect(r.writes()).toEqual([['m', 1]]);
        TestBed.tick();
        expect(r.writes()).toEqual([
          ['m', 1],
          ['k', 2],
        ]);
        TestBed.tick();
        expect(r.sent).toHaveLength(2);
        expect(r.sync.behind()).toBe(false);
      },
    );

    scenario(
      `without a driver, ${what} tells the older of two waiting writes, and when its subscriber raises, one tick later the newer is told, once`,
      EFFECT,
      (mode) => {
        const r = replica(mode);
        // two envelopes: a second delivery of one is refused by a store that numbers on arrival
        for (const env of [R1, envelope('q', 1, 15, [{ key: 'n', next: 6 }])]) {
          r.write({ m: r.source().m + 1 });
          r.arm('fold', () => {
            throw new Error('fold raised');
          });
          expect(attempt(() => r.sync.receive(env))).toBe('fold raised');
        }
        expect(r.sent).toEqual([]);
        let raises = true;
        r.sync.subscribe(() => {
          if (!raises) return;
          raises = false;
          throw new Error('subscriber raised');
        });
        expect(attempt(() => call(r))).toBe('subscriber raised');
        expect(r.writes()).toEqual([['m', 1]]);
        TestBed.tick();
        expect(r.writes()).toEqual([
          ['m', 1],
          ['m', 2],
        ]);
        TestBed.tick();
        expect(r.sent).toHaveLength(2);
        expect(r.sync.behind()).toBe(false);
      },
    );
  }

  scenario(
    'without a driver, captureFrontier takes a pending write up and tells nothing while an older one waits, and one tick later both are told, in order, once',
    EFFECT,
    (mode) => {
      const r = replica(mode);
      r.write({ m: 1 });
      r.sync.receive(R1);
      r.write({ k: 2 });
      expect(r.sync.watermark()).toEqual({ me: 1, r: 1 });
      r.sync.captureFrontier();
      expect(r.sync.watermark()).toEqual({ me: 2, r: 1 });
      expect(r.live('k')).toHaveLength(1);
      expect(r.sent).toEqual([]);
      expect(r.sync.behind()).toBe(true);
      TestBed.tick();
      expect(heardBy(r)).toEqual([
        [1, ['m']],
        [2, ['k']],
      ]);
      expect(r.sync.behind()).toBe(false);
      TestBed.tick();
      expect(r.sent).toHaveLength(2);
    },
  );

  scenario(
    'without a driver, a write whose rule for an added record raises is tried by one tick, and the ticks after it leave it alone',
    EFFECT,
    () => {
      let asked = 0;
      const r = grown(() => {
        asked++;
        throw new Error('rule raised');
      });
      r.source.update((d) => ({ ...d, extra: { a: 1 } }));
      expect(attempt(() => TestBed.tick())).toBe('rule raised');
      expect(attempt(() => TestBed.tick())).toBe(null);
      expect(attempt(() => TestBed.tick())).toBe(null);
      expect(asked).toBe(1);
      expect(r.sent).toEqual([]);
      expect(r.sync.behind()).toBe(true);
    },
  );

  scenario(
    'without a driver, a write whose rule for an added record raised goes out with the next write, once the rule answers',
    EFFECT,
    () => {
      let raises = true;
      const r = grown(() => {
        if (raises) throw new Error('rule raised');
        return 'whole';
      });
      r.source.update((d) => ({ ...d, extra: { a: 1 } }));
      expect(attempt(() => TestBed.tick())).toBe('rule raised');
      raises = false;
      TestBed.tick();
      expect(r.sent).toEqual([]);
      r.source.update((d) => ({ ...d, n: 1 }));
      TestBed.tick();
      expect(r.paths()).toEqual(['extra', 'n']);
      expect(r.sync.behind()).toBe(false);
      TestBed.tick();
      expect(r.paths()).toEqual(['extra', 'n']);
    },
  );

  scenario(
    'without a driver, a write that rule made and ticked for before it raised is sent by the next tick, once',
    EFFECT,
    () => {
      let first = true;
      const r = grown(() => {
        if (!first) return 'whole';
        first = false;
        r.source.update((d) => ({ ...d, n: 5 }));
        // the replica's effect runs here, where it may take nothing up
        TestBed.tick();
        throw new Error('rule raised');
      });
      r.source.update((d) => ({ ...d, extra: { a: 1 } }));
      expect(attempt(() => r.sync.flush())).toBe('rule raised');
      TestBed.tick();
      expect(r.paths()).toEqual(['extra', 'n']);
      expect(r.sync.behind()).toBe(false);
      TestBed.tick();
      expect(r.paths()).toEqual(['extra', 'n']);
    },
  );

  scenario(
    'a hydrate tells the own write it took up before it returns, when the document already shows the checkpoint',
    BOTH,
    (mode) => {
      const r = replica(mode);
      const shown: number[] = [];
      r.sync.subscribe(() => {
        shown.push(untracked(r.source).n);
      });
      r.write({ m: 1 });
      bring('hydrate', r);
      expect(r.writes()).toEqual([['m', 1]]);
      expect(shown).toEqual([5]);
      expect(r.source()).toEqual({ n: 5, k: 3, m: 1 });
      expect(r.sync.behind()).toBe(false);
    },
  );

  const settle = (r: Replica, mode: Mode): void => {
    if (mode === 'effect') TestBed.tick();
    else r.sync.flush();
  };
  const emit = (r: Replica): void =>
    r.sync.emitOps([{ kind: 'set', path: ['m'], next: 4 }]);
  scenario(
    'a write the emission floor makes while a write of emitOps is stamped is heard after it, and the document shows both',
    BOTH,
    (mode) => {
      const r = replica(mode);
      r.arm('floor', () => r.write({ k: 2 }));
      emit(r);
      settle(r, mode);
      expect(heardBy(r)).toEqual([
        [1, ['m']],
        [2, ['k']],
      ]);
      expect(r.source()).toEqual({ n: 0, k: 2, m: 4 });
      expect(
        r.registers().map((reg) => [reg.path, reg.siblings[0][3]]),
      ).toEqual([
        ['k', 2],
        ['m', 4],
      ]);
      expect(r.sync.behind()).toBe(false);
    },
  );
  scenario(
    'a write the emission floor makes to the very path that emitOps is writing is written over and is not sent',
    BOTH,
    (mode) => {
      const r = replica(mode);
      r.arm('floor', () => r.write({ m: 99 }));
      emit(r);
      settle(r, mode);
      expect(r.writes()).toEqual([['m', 4]]);
      expect(r.source()).toEqual({ n: 0, k: 0, m: 4 });
      expect(r.sync.behind()).toBe(false);
    },
  );

  const SCOPES: readonly (readonly [string, (r: Replica) => void])[] = [
    [
      'commitScope',
      (r) =>
        r.sync.commitScope(r.sync.captureFrontier(), () => r.write({ m: 4 })),
    ],
    ['override', (r) => r.sync.override(() => r.write({ m: 4 }))],
  ];
  for (const [what, write] of SCOPES)
    for (const [where, values] of [
      ['another path', { k: 2 }],
      ['the very path that is written', { m: 99 }],
    ] as const)
      scenario(
        `a write the emission floor makes to ${where} while a write of ${what} is stamped ends the call with an error, and both go back and are not sent`,
        BOTH,
        (mode) => {
          const r = replica(mode);
          r.arm('floor', () => r.write(values));
          expect(attempt(() => write(r))).toContain(WROTE);
          expect(r.source()).toEqual(EMPTY());
          expect(r.registers()).toEqual([]);
          expect(r.sync.behind()).toBe(false);
          settle(r, mode);
          expect(r.sent).toEqual([]);
        },
      );
});

describe('a receive or a hydrate made by a subscriber: the real opSync', () => {
  for (const outer of OUTER)
    scenario(
      `a ${outer} made by a subscriber takes ${noun(outer)} first and tells after, in order`,
      BOTH,
      (mode) => {
        const r = replica(mode);
        let first = true;
        let heldOnReturn: unknown;
        r.sync.subscribe(() => {
          if (!first) return;
          first = false;
          r.write({ m: 2 });
          bring(outer, r);
          heldOnReturn = [r.sync.watermark()['r'], untracked(r.source).n];
        });
        const heard: [number, number][] = [];
        r.sync.subscribe((env) => {
          heard.push([env.version, untracked(r.source).n]);
        });
        r.write({ m: 1 });
        r.sync.flush();
        r.sync.flush();
        expect(heldOnReturn).toEqual([1, 5]);
        expect(heard).toEqual([
          [1, 5],
          [2, 5],
        ]);
        expect(r.source()).toMatchObject({ n: 5, m: 2 });
        expect(r.live('m')).toHaveLength(1);
      },
    );

  scenario(REPLAY_ORDER, BOTH, (mode) => {
    const heard: unknown[] = [];
    let replaying = false;
    const r = replica(mode, {
      onFold: (values) => {
        if (replaying) heard.push(values[0]);
      },
    });
    r.write({ n: 1 });
    r.sync.flush();
    r.write({ n: 2 });
    r.sync.flush();
    replaying = true;
    r.sync.hydrate(checkpoint(), [r.sent[1], r.sent[0]]);
    expect(heard).toEqual([1, 2]);
    expect(r.source().n).toBe(2);
    expect(r.live('n')).toEqual([stamp('me', r.sent[1].hlc.p)]);
  });

  scenario(
    'a hydrate given no tail replays the own writes the replica remembers',
    BOTH,
    (mode) => {
      const r = replica(mode);
      r.write({ m: 1 });
      r.sync.flush();
      r.write({ m: 2 });
      r.sync.flush();
      bring('hydrate', r);
      expect(r.source()).toEqual({ n: 5, k: 3, m: 2 });
      expect(r.sync.liveAt(['m']).map((s) => s.hlc)).toEqual([r.sent[1].hlc]);
      expect(r.sent).toHaveLength(2);
    },
  );
});

describe('the own number after a hydrate that raised: the real opSync', () => {
  const MINE = envelope('me', 3, 20, [{ key: 'm', next: 7 }]);
  const BROUGHT: readonly (readonly [string, (r: Replica) => void])[] = [
    ['the checkpoint', (r) => r.sync.hydrate(checkpoint(R1, MINE))],
    ["the caller's tail", (r) => r.sync.hydrate(checkpoint(R1), [MINE])],
  ];
  for (const [what, hydrate] of BROUGHT)
    for (const [place, raises] of [
      ['fold', 'a fold'],
      ['equal', "the document's comparator"],
    ] as const)
      scenario(
        `a hydrate that ${raises} ends with an error leaves the own number where it was, for a version ${what} brought`,
        BOTH,
        (mode) => {
          const r = replica(mode);
          r.write({ k: 1 });
          r.sync.flush();
          r.arm(place, () => {
            throw new Error('raised inside');
          });
          expect(attempt(() => hydrate(r))).toBe('raised inside');
          expect(r.sync.watermark()).toEqual({ me: 1 });
          hydrate(r);
          expect(r.sync.watermark()).toEqual({ me: 3, r: 1 });
        },
      );
});

describe('a document that is not a plain signal, or that is set again from inside its set: the real opSync', () => {
  type After = 'before' | 'copy' | 'unreadable';
  /** A document computed from another signal, whose setter raises once when told to. */
  const computedDocument = () => {
    const base = signal<{ readonly doc: Doc }>({ doc: EMPTY() });
    const broken = signal(false);
    let after: After | null = null;
    let takesNoMore = false;
    let takesNone = false;
    const document = derived(base, {
      from: (b) => {
        if (broken()) throw new Error('the document cannot be read');
        return b.doc;
      },
      onChange: (next) => {
        if (takesNone) return;
        const how = after;
        after = null;
        if (how === 'before') throw new Error('the set raised');
        base.set({ doc: how === 'copy' ? { ...next } : next });
        if (how === 'unreadable') broken.set(true);
        takesNone = takesNoMore;
        if (how) throw new Error('the set raised');
      },
    });
    return {
      document,
      raiseOnce: (how: After): void => {
        after = how;
      },
      /** The set that raises is the last one it takes, until `takesAgain`. */
      raiseLast: (how: After): void => {
        after = how;
        takesNoMore = true;
      },
      takesAgain: (): void => {
        takesNoMore = takesNone = false;
      },
      mend: (): void => broken.set(false),
    };
  };
  const SHOWS: readonly (readonly [After, string])[] = [
    ['before', 'shows the object from before'],
    ['copy', 'shows a new object'],
    ['unreadable', 'cannot be read'],
  ];

  for (const outer of OUTER) {
    for (const [how, shows] of SHOWS)
      scenario(
        `when the set of a computed document raises in a ${outer} and the document then ${shows}, ${noun(outer)} has not happened and the caller hears the set`,
        BOTH,
        (mode) => {
          const doc = computedDocument();
          // the effect of a replica whose document cannot be read raises in every later tick
          const bringMended = (r: Replica): string | null => {
            try {
              return attempt(() => bring(outer, r));
            } finally {
              seen = [
                r.sync.watermark(),
                r.registers(),
                r.sync.appliedFrontier(),
              ];
              doc.mend();
            }
          };
          let seen: readonly unknown[] = [];
          const run = replica(mode, { document: () => doc.document });
          const none = replica(mode, {
            document: () => computedDocument().document,
          });
          const whole = replica(mode, {
            document: () => computedDocument().document,
          });
          for (const r of [run, none, whole]) {
            r.write({ m: 1 });
            r.sync.flush();
          }
          doc.raiseOnce(how);
          expect(bringMended(run)).toBe('the set raised');
          expect(seen).toEqual([
            { me: 1 },
            none.registers(),
            none.sync.appliedFrontier(),
          ]);
          // what it showed goes back as the call ends, or once it can be read
          expect(run.sync.settled()).toBe(how !== 'unreadable');
          if (how !== 'unreadable') expect(run.source().n).toBe(0);
          run.sync.flush();
          expect(run.source().n).toBe(0);
          expect(run.sync.settled()).toBe(true);
          expect(run.writes()).toEqual([['m', 1]]);
          bring(outer, run);
          bring(outer, whole);
          expect(run.settled()).toEqual(whole.settled());
        },
      );

    scenario(
      `when the set of a computed document raises in a ${outer}, the document then shows a new object and takes no set, that is shown and not sent, and once it takes one the next call sets it right`,
      BOTH,
      (mode) => {
        const doc = computedDocument();
        const r = replica(mode, { document: () => doc.document });
        r.write({ m: 1 });
        r.sync.flush();
        doc.raiseLast('copy');
        expect(attempt(() => bring(outer, r))).toBe('the set raised');
        r.sync.flush();
        expect(r.source().n).toBe(5);
        expect(r.sync.settled()).toBe(false);
        expect(r.sync.watermark()).toEqual({ me: 1 });
        let ran = false;
        for (const call of [
          () => r.sync.override(() => (ran = true)),
          () => r.sync.emitOps([{ kind: 'set', path: ['k'], next: 3 }]),
        ])
          expect(attempt(call)).toContain('could not take back');
        expect(ran).toBe(false);
        expect(r.writes()).toEqual([['m', 1]]);
        doc.takesAgain();
        r.sync.flush();
        expect(r.source()).toMatchObject({ n: 0, m: 1 });
        expect(r.sync.settled()).toBe(true);
        bring(outer, r);
        r.sync.flush();
        expect(r.source()).toMatchObject({ n: 5, m: 1 });
        expect(r.writes()).toEqual([['m', 1]]);
      },
    );

    for (const [place, by] of [
      ['equal', "the document's comparator"],
      ['document-watcher', 'a watcher of the document'],
    ] as const)
      scenario(
        `when ${by} sets the document again in a ${outer} and raises, ${noun(outer)} has not happened, that write goes back as the call ends and is not sent, and a second delivery is held`,
        BOTH,
        (mode) => {
          const r = replica(mode);
          r.write({ m: 1 });
          r.sync.flush();
          const other = { n: 8, k: 66, m: 1 };
          r.arm(place, () => {
            r.source.set(other);
            throw new Error('raised inside');
          });
          expect(attempt(() => bring(outer, r))).toBe('raised inside');
          expect(untracked(r.source)).toEqual({ ...EMPTY(), m: 1 });
          expect(r.sync.settled()).toBe(true);
          expect(r.sync.watermark()).toEqual({ me: 1 });
          expect(r.live('n')).toEqual([]);
          r.sync.flush();
          expect(r.writes()).toEqual([['m', 1]]);
          bring(outer, r);
          r.sync.flush();
          expect(r.sync.watermark()).toMatchObject({ me: 1, r: 1 });
          expect(r.live('n')).toEqual([stamp('r', 10)]);
          expect(r.source()).toMatchObject({ n: 5, m: 1 });
          expect(r.writes()).toEqual([['m', 1]]);
        },
      );
  }
});

describe('an origin that goes on from an earlier life without restore: the real opSync', () => {
  const earlierLife = (): readonly OpEnvelope[] => {
    const earlier = replica('driver');
    earlier.write({ m: 1 });
    earlier.sync.flush();
    earlier.write({ k: 2 });
    earlier.sync.flush();
    return [...earlier.sent];
  };
  type Load = {
    readonly state: OpSyncCheckpoint<Doc>;
    readonly tail?: readonly OpEnvelope[];
  };
  const BROUGHT: readonly (readonly [
    string,
    (earlier: readonly OpEnvelope[]) => Load,
  ])[] = [
    ['in the checkpoint', (e) => ({ state: checkpoint(R1, ...e) })],
    ["in the caller's tail", (e) => ({ state: checkpoint(R1), tail: e })],
    ['in both', (e) => ({ state: checkpoint(R1, e[0]), tail: e })],
  ];

  for (const [where, load] of BROUGHT) {
    /** A later replica of the origin: one write is pending as the earlier life comes in, one follows. */
    const goesOn = (mode: Mode) => {
      const earlier = earlierLife();
      const { state, tail } = load(earlier);
      const r = replica(mode, { now: 200 });
      r.write({ m: 9 });
      r.sync.hydrate(state, tail);
      r.sync.flush();
      r.write({ n: 6 });
      r.sync.flush();
      return { earlier, r };
    };

    scenario(
      `a write pending when a hydrate brings the earlier life ${where} is numbered above it`,
      BOTH,
      (mode) => {
        const { r } = goesOn(mode);
        expect(r.writes()[0]).toEqual(['m', 9]);
        expect(r.sent[0].version).toBeGreaterThan(2);
      },
    );

    scenario(
      `no two envelopes of the origin carry one version when the earlier life comes ${where}`,
      BOTH,
      (mode) => {
        const { earlier, r } = goesOn(mode);
        const versions = [...earlier, ...r.sent].map((env) => env.version);
        expect(versions).toHaveLength(4);
        expect(new Set(versions).size).toBe(4);
      },
    );

    scenario(
      `after a hydrate that raised, the next own write is numbered above the earlier life it brought ${where}`,
      BOTH,
      (mode) => {
        const { state, tail } = load(earlierLife());
        const r = replica(mode, { now: 200 });
        r.arm('equal', () => {
          throw new Error('raised inside');
        });
        expect(attempt(() => r.sync.hydrate(state, tail))).toBe(
          'raised inside',
        );
        r.write({ m: 9 });
        r.sync.flush();
        expect(r.sent[0].version).toBeGreaterThan(2);
      },
    );

    scenario(
      `a peer that has the earlier life and hears the new writes ends with the registers of the replica that got it ${where}`,
      BOTH,
      (mode) => {
        const { earlier, r } = goesOn(mode);
        const peer = replica('driver', { origin: 'peer' });
        for (const env of [R1, ...earlier, ...r.sent]) peer.sync.receive(env);
        expect(peer.source().n).toBe(6);
        expect(peer.registers()).toEqual(r.registers());
      },
    );
  }
});
